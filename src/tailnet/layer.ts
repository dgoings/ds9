// The tailnet layer: puts a sandbox on the user's Tailscale network, through the kit in kits/tailnet.
import type { Box } from "../box.ts";
import type { Layer } from "../core.ts";
import { Ds9Error } from "../errors.ts";
import { SERVICE } from "../runs.ts";
import { timed } from "../timing.ts";
import type { BoxInfo, ExecResult } from "../types.ts";
import type { TailscaleApi } from "./api.ts";

export const DAEMON = ["sudo", "-n", "/usr/local/bin/ds9-tailscaled"];
// The hosts kits/tailnet allows. A cloud create puts them in its policy.
export const TAILNET_HOSTS = ["tailscale.com:443", "*.tailscale.com:443", "acme-v02.api.letsencrypt.org:443"];
const POLL_EVERY_MS = 3_000;
const POLL_FOR_MS = 180_000;
const STATUS_LIMIT_MS = 15_000;
const LOGIN_LIMIT_MS = 120_000;
// States that settle whether a login is needed. Others ("NoState", "Starting") mean tailscaled is still coming up.
const SETTLED = new Set(["Running", "NeedsLogin", "NeedsMachineAuth", "Stopped"]);
const KEY_SHAPE = /tskey-[A-Za-z0-9_-]+/g;
const SERVE_FILE = "/home/agent/.ds9/tailnet-serve";
const SAVE_PORT = `mkdir -p /home/agent/.ds9 && printf '%s\\n' "$1" > ${SERVE_FILE}`;
const NO_CLIENT = "no Tailscale OAuth client. Set DS9_TAILSCALE_OAUTH_ID and DS9_TAILSCALE_OAUTH_SECRET, or add the keychain items ds9-tailscale-oauth-id and ds9-tailscale-oauth-secret. The client needs the devices:core and auth_keys scopes and the tag tag:sbx.";

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const redact = (text: string): string => text.replace(KEY_SHAPE, "<redacted>");
const detail = (r: ExecResult): string => r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`;
const isPort = (port: number): boolean => Number.isInteger(port) && port >= 1 && port <= 65535;

function parse(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

export function tailnetLayer(deps: { api: () => Promise<TailscaleApi | undefined>; kit: string; sleep?: (ms: number) => Promise<void> }): Layer {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));

  // The settled state of tailscaled, asked every 3 seconds. A failed or unreadable answer means wait.
  async function settled(box: Box): Promise<string> {
    const name = box.info.name;
    for (let waited = 0; ; waited += POLL_EVERY_MS) {
      let state: unknown;
      try {
        const r = await box.exec(["tailscale", "status", "--json"], { timeoutMs: STATUS_LIMIT_MS });
        if (r.exitCode === 0) state = parse(r.stdout)?.["BackendState"];
      } catch { state = undefined; }
      if (typeof state === "string" && SETTLED.has(state)) return state;
      if (waited >= POLL_FOR_MS) throw new Ds9Error("tailnet", `tailscaled in ${name} did not answer within ${POLL_FOR_MS / 1000} seconds`);
      await sleep(POLL_EVERY_MS);
    }
  }

  // A sandbox already on the tailnet needs nothing, not even credentials. Otherwise any old node of that name
  // is deleted and a fresh one-use key logs it in. The key goes on stdin, and is never in a message.
  async function login(box: Box): Promise<void> {
    const name = box.info.name;
    if (await timed("tailnet wait daemon", () => settled(box)) === "Running") return;
    const api = await timed("tailnet credentials", () => deps.api());
    if (api === undefined) throw new Ds9Error("tailnet", NO_CLIENT);
    await timed("tailnet free node", () => api.free(name));
    const key = await timed("tailnet mint key", () => api.mintKey());
    const failed = (why: string): Ds9Error =>
      new Ds9Error("tailnet", `the tailnet login failed in ${name}: ${redact(why.split(key).join("<redacted>"))}`);
    let r: ExecResult;
    try { r = await timed("tailnet login", () => box.exec(["ds9-tailscale-login", name], { input: key, timeoutMs: LOGIN_LIMIT_MS, cwd: "/" })); } catch (e) {
      throw failed(reason(e));
    }
    if (r.exitCode !== 0) throw failed(detail(r));
  }

  // The port `serve` saved, if the file holds one.
  async function savedPort(box: Box): Promise<number | undefined> {
    let text: string;
    try { text = new TextDecoder().decode(await box.files.read(SERVE_FILE)).trim(); } catch { return undefined; }
    if (!/^[0-9]+$/.test(text)) return undefined;
    const port = Number(text);
    return isPort(port) ? port : undefined;
  }

  return {
    kits: [deps.kit],
    hosts: TAILNET_HOSTS,

    // A sandbox made from an image runs no kit startup commands, so in the cloud the daemon is started as a run.
    // On the laptop the kit's startup command starts it, and a second start would race it.
    async created(box) {
      if (box.info.where === "cloud") await timed("tailnet start daemon", () => ensureService(box, "tailnet", DAEMON, ["pgrep", "-x", "tailscaled"]));
      await login(box);
      return [];
    },

    // The login state is a volume and does not travel, so the arrival logs in again. The move itself worked,
    // so every failure here is a warning.
    async moved(box) {
      const name = box.info.name;
      try {
        const has = await box.exec(["sh", "-c", "command -v tailscale >/dev/null"]);
        if (has.exitCode !== 0) return [];
        await ensureService(box, "tailnet", DAEMON, ["pgrep", "-x", "tailscaled"]);
        await login(box);
      } catch (e) {
        return [redact(`${name} is not on the tailnet: ${reason(e)}`)];
      }
      const port = await savedPort(box);
      if (port === undefined) return [];
      try { await serve(box, port); } catch (e) {
        return [redact(`${name} is on the tailnet, but port ${port} is not served again: ${reason(e)}`)];
      }
      return [];
    },

    // A sandbox that was moved to the laptop and started again runs no startup commands, so the daemon is started as a run.
    // It does not log in and does not wait.
    async started(box) {
      try {
        const has = await box.exec(["sh", "-c", "command -v tailscale >/dev/null"]);
        if (has.exitCode !== 0) return [];
        await ensureService(box, "tailnet", DAEMON, ["pgrep", "-x", "tailscaled"]);
      } catch (e) {
        return [redact(`the tailnet daemon in ${box.info.name} was not started: ${reason(e)}`)];
      }
      return [];
    },

    async removed(info: BoxInfo, twin: boolean) {
      if (twin) return [];
      try {
        const api = await deps.api();
        if (api === undefined) return [];
        await api.free(info.name);
      } catch (e) {
        return [redact(`the tailnet node for ${info.name} was not removed: ${reason(e)}`)];
      }
      return [];
    },
  };
}

// Keeps a daemon of the sandbox going as a run. `running` exits 0 when it is already there. True when a run was started.
export async function ensureService(box: Box, name: string, argv: string[], running: string[], env?: Record<string, string>): Promise<boolean> {
  if ((await box.exec(running)).exitCode === 0) return false;
  await box.start(argv, { label: SERVICE + name, ...(env === undefined ? {} : { env }) });
  return true;
}

// Serves a port of the sandbox over HTTPS on the tailnet, and saves it so a move serves it again. The URL.
export async function serve(box: Box, port: number): Promise<string> {
  const name = box.info.name;
  if (!isPort(port)) throw new Ds9Error("serve", `the port is a whole number from 1 to 65535, not ${port}`);
  const run = async (argv: string[], what: string): Promise<ExecResult> => {
    let r: ExecResult;
    const command = argv.join(" ");
    try { r = await box.exec(argv); } catch (e) {
      throw new Ds9Error("serve", `${what} failed in ${name}: ${reason(e)}`, { command, cause: e });
    }
    if (r.exitCode !== 0) throw new Ds9Error("serve", `${what} failed in ${name}: ${detail(r)}`, { command });
    return r;
  };
  await run(["tailscale", "serve", "--bg", "--https=443", `http://127.0.0.1:${port}`], "tailscale serve");
  await run(["sh", "-c", SAVE_PORT, "sh", String(port)], `saving the port to ${SERVE_FILE}`);
  const status = parse((await run(["tailscale", "status", "--json"], "tailscale status")).stdout);
  const self = status?.["Self"];
  const dns = typeof self === "object" && self !== null ? (self as Record<string, unknown>)["DNSName"] : undefined;
  if (typeof dns !== "string" || dns === "") throw new Ds9Error("serve", `${name} has no name on the tailnet yet`);
  return `https://${dns.replace(/\.$/, "")}`;
}
