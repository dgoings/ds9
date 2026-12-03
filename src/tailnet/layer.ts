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
// Fixed text: the routes come on stdin.
const SAVE_ROUTES = `mkdir -p /home/agent/.ds9 && cat > ${SERVE_FILE}.tmp && mv ${SERVE_FILE}.tmp ${SERVE_FILE}`;
const DEFAULT_PORT = { http: 80, https: 443 } as const;
const NO_CLIENT = "no Tailscale OAuth client. Set DS9_TAILSCALE_OAUTH_ID and DS9_TAILSCALE_OAUTH_SECRET, or add the keychain items ds9-tailscale-oauth-id and ds9-tailscale-oauth-secret. The client needs the devices:core and auth_keys scopes and the tag tag:sbx.";

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const redact = (text: string): string => text.replace(KEY_SHAPE, "<redacted>");
const detail = (r: ExecResult): string => r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`;
const isPort = (port: number): boolean => Number.isInteger(port) && port >= 1 && port <= 65535;

// A route `tailscale serve` keeps: the scheme and port it listens on, and the sandbox's loopback port it hands to.
export type Scheme = "http" | "https";
export interface Route { scheme: Scheme; listen: number; port: number }
const HTTPS_443 = { scheme: "https", listen: 443 } as const;
const line = (r: Route): string => `${r.scheme} ${r.listen} ${r.port}`;
// The `tailscale serve` flags for a route. HTTPS is a web entry that ends TLS with the node's certificate. Plain http is
// a TCP forward, which the client speaks http over: Tailscale 1.104 fetches a certificate for every web entry, http
// ones too (fixed in 1.106.0), and each one counts against Let's Encrypt's weekly limit for the tailnet.
const handler = (r: Route): string[] =>
  r.scheme === "https" ? [`--https=${r.listen}`, `http://127.0.0.1:${r.port}`] : [`--tcp=${r.listen}`, `tcp://127.0.0.1:${r.port}`];

// One route a line, "<scheme> <listen> <port>". The old form, a bare port, is that port on https 443.
function routesIn(text: string): Route[] {
  const routes: Route[] = [];
  for (const raw of text.split("\n")) {
    const words = raw.trim().split(/\s+/);
    const nums = words.map(w => (/^[0-9]+$/.test(w) ? Number(w) : NaN));
    if (words.length === 1 && isPort(nums[0]!)) routes.push({ ...HTTPS_443, port: nums[0]! });
    else if (words.length === 3 && (words[0] === "http" || words[0] === "https") && isPort(nums[1]!) && isPort(nums[2]!)) {
      routes.push({ scheme: words[0], listen: nums[1]!, port: nums[2]! });
    }
  }
  return routes;
}

// The routes `serve` saved in the sandbox. None when there is no file, or it can't be read.
export async function savedRoutes(box: Box): Promise<Route[]> {
  try { return routesIn(new TextDecoder().decode(await box.files.read(SERVE_FILE))); } catch { return []; }
}

// The saved routes, for `serve` to write back with its own. None only when there is no file: a read that fails for
// another reason would lose them all.
async function routesToKeep(box: Box): Promise<Route[]> {
  try { return routesIn(new TextDecoder().decode(await box.files.read(SERVE_FILE))); } catch (e) {
    let missing = false;
    try { missing = (await box.exec(["test", "-e", SERVE_FILE])).exitCode !== 0; } catch { missing = false; }
    if (missing) return [];
    throw new Ds9Error("serve", `could not read ${SERVE_FILE} in ${box.info.name}, so its saved routes would be lost: ${reason(e)}`);
  }
}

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
      const warnings: string[] = [];
      for (const r of await savedRoutes(box)) {
        try { await serve(box, r.port, r); } catch (e) {
          warnings.push(redact(`${name} is on the tailnet, but port ${r.port} is not served again on ${r.scheme} ${r.listen}: ${reason(e)}`));
        }
      }
      return warnings;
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
  if ((await timed(`${name} check running`, () => box.exec(running))).exitCode === 0) return false;
  await timed(`${name} start run`, () => box.start(argv, { label: SERVICE + name, ...(env === undefined ? {} : { env }) }));
  return true;
}

// Serves a loopback port of the sandbox on the tailnet, over HTTPS on 443 unless told otherwise, and saves the route so
// a move serves it again. A route on the same listen port replaces the saved one. The URL uses the sandbox's tailnet
// name, never its address.
export async function serve(box: Box, port: number, on: { scheme: Scheme; listen: number } = HTTPS_443): Promise<string> {
  const name = box.info.name;
  if (!isPort(port)) throw new Ds9Error("serve", `the port is a whole number from 1 to 65535, not ${port}`);
  if (on.scheme !== "http" && on.scheme !== "https") throw new Ds9Error("serve", `the scheme is http or https, not ${String(on.scheme)}`);
  if (!isPort(on.listen)) throw new Ds9Error("serve", `the listen port is a whole number from 1 to 65535, not ${on.listen}`);
  const route: Route = { scheme: on.scheme, listen: on.listen, port };
  const run = async (argv: string[], what: string, input?: string): Promise<ExecResult> => {
    let r: ExecResult;
    const command = argv.join(" ");
    try { r = await box.exec(argv, input === undefined ? undefined : { input }); } catch (e) {
      throw new Ds9Error("serve", `${what} failed in ${name}: ${reason(e)}`, { command, cause: e });
    }
    if (r.exitCode !== 0) throw new Ds9Error("serve", `${what} failed in ${name}: ${detail(r)}`, { command });
    return r;
  };
  // Read, then written whole: two serves at once can lose one's line. That risk is accepted: T3's routes come back
  // through servedT3 at the next link, pair or move, and a user's `ds9 serve` is one command they can run again.
  const saved = await timed("serve read routes", () => routesToKeep(box));
  await timed("serve call", () => run(["tailscale", "serve", "--bg", ...handler(route)], "tailscale serve"));
  const at = saved.findIndex(r => r.listen === route.listen);
  if (at < 0) saved.push(route); else saved[at] = route;
  await timed("serve save routes", () => run(["sh", "-c", SAVE_ROUTES], `saving the route to ${SERVE_FILE}`, saved.map(r => line(r) + "\n").join("")));
  const status = parse((await timed("serve status", () => run(["tailscale", "status", "--json"], "tailscale status"))).stdout);
  const self = status?.["Self"];
  const dns = typeof self === "object" && self !== null ? (self as Record<string, unknown>)["DNSName"] : undefined;
  if (typeof dns !== "string" || dns === "") throw new Ds9Error("serve", `${name} has no name on the tailnet yet`);
  const host = dns.replace(/\.$/, "");
  return `${route.scheme}://${host}${route.listen === DEFAULT_PORT[route.scheme] ? "" : `:${route.listen}`}`;
}
