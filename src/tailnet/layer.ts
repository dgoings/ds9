// The tailnet layer: puts a sandbox on the user's Tailscale network, through the kit in kits/tailnet.
import type { Box } from "../box.ts";
import type { Layer } from "../core.ts";
import { Ds9Error } from "../errors.ts";
import { SERVICE } from "../runs.ts";
import { timed } from "../timing.ts";
import type { BoxInfo, ExecResult } from "../types.ts";
import type { MintedKey, TailscaleApi } from "./api.ts";

// A create's early tailnet work: a key minted while the sandbox is made. ready: the credentials, once the first key is
// minted. key: a key young enough to log in with; left is what deleting an old one left. used: a login took the key.
// dropped: drop was called, so no login may start.
interface Early {
  ready(): Promise<TailscaleApi>;
  key(): Promise<{ minted: MintedKey; left: string[] }>;
  used(): void;
  dropped(): boolean;
  drop(): Promise<string[]>;
}

export const DAEMON = ["sudo", "-n", "/usr/local/bin/ds9-tailscaled"];
// The hosts kits/tailnet allows. A cloud create puts them in its policy.
export const TAILNET_HOSTS = ["tailscale.com:443", "*.tailscale.com:443", "acme-v02.api.letsencrypt.org:443"];
const POLL_EVERY_MS = 3_000;
const POLL_FOR_MS = 180_000;
const STATUS_LIMIT_MS = 15_000;
const LOGIN_LIMIT_MS = 120_000;
// A key lasts 10 minutes. One older than this at the login is replaced, so a slow create (a kit build inside it, or a
// template built again) never logs in with a key about to expire.
const KEY_FRESH_MS = 8 * 60_000;
// States that settle whether a login is needed. Others ("NoState", "Starting") mean tailscaled is still coming up.
const SETTLED = new Set(["Running", "NeedsLogin", "NeedsMachineAuth", "Stopped"]);
const KEY_SHAPE = /tskey-[A-Za-z0-9_-]+/g;
const SERVE_DIR = "/home/agent/.ds9";
const SERVE_FILE = `${SERVE_DIR}/tailnet-serve`;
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

// What this process knows a sandbox's routes file holds, by Box: none for a sandbox the layer has just created, and
// after a serve what it wrote. serve then needs no read. A Box is one process's handle, so nothing else writes there
// meanwhile but another DS9 call on the same sandbox, the race serve already accepts.
const knownRoutes = new WeakMap<Box, Route[]>();

// The saved routes, for `serve` to write back with its own. None only when there is no file: a read that fails for
// another reason would lose them all. missing: the file was looked for and isn't there, so its folder may not be either.
async function routesToKeep(box: Box): Promise<{ routes: Route[]; missing: boolean }> {
  const known = knownRoutes.get(box);
  if (known !== undefined) return { routes: [...known], missing: false };
  try { return { routes: routesIn(new TextDecoder().decode(await box.files.read(SERVE_FILE))), missing: false }; } catch (e) {
    let missing = false;
    try { missing = (await box.exec(["test", "-e", SERVE_FILE])).exitCode !== 0; } catch { missing = false; }
    if (missing) return { routes: [], missing: true };
    throw new Ds9Error("serve", `could not read ${SERVE_FILE} in ${box.info.name}, so its saved routes would be lost: ${reason(e)}`);
  }
}

function parse(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

export function tailnetLayer(deps: {
  api: () => Promise<TailscaleApi | undefined>; kit: string; sleep?: (ms: number) => Promise<void>; now?: () => number;
}): Layer {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;

  // The settled state of tailscaled, asked every 3 seconds. A failed or unreadable answer means wait. go throws once
  // the create no longer wants the login; it is checked before each call.
  async function settled(box: Box, go: () => void): Promise<string> {
    const name = box.info.name;
    for (let waited = 0; ; waited += POLL_EVERY_MS) {
      go();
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

  async function credentials(): Promise<TailscaleApi> {
    const api = await timed("tailnet credentials", () => deps.api());
    if (api === undefined) throw new Ds9Error("tailnet", NO_CLIENT);
    return api;
  }

  // Any old node of the name deleted, then a fresh one-use key.
  async function freeAndMint(name: string): Promise<{ api: TailscaleApi; minted: MintedKey }> {
    const api = await credentials();
    await timed("tailnet free node", () => api.free(name));
    const minted = await timed("tailnet mint key", () => api.mintKey());
    return { api, minted };
  }

  // Started for a create once its name is checked, so the key is minted while the sandbox is made. The old node is
  // not freed here: only the login knows whether the sandbox already runs on the tailnet. A failure here shows in
  // created. drop deletes the key unless a login used it: a create that fails after the key was minted would otherwise
  // leave it valid until it expires, 10 minutes after it was made.
  function early(name: string): Early {
    type Got = { api: TailscaleApi; minted: MintedKey; at: number; left: string[] };
    const unused = `an unused tailnet auth key for ${name}, valid until 10 minutes after it was made`;
    const remove = async (got: Got): Promise<string[]> => {
      if (got.minted.id === undefined) return [`${unused} (Tailscale gave no id to delete it by)`];
      try { await timed("tailnet delete key", () => got.api.deleteKey(got.minted.id!)); return []; } catch (e) {
        return [redact(`${unused} (deleting it failed: ${reason(e).split(got.minted.key).join("<redacted>")})`)];
      }
    };
    const first = (async (): Promise<Got> => {
      const api = await credentials();
      return { api, minted: await timed("tailnet mint key", () => api.mintKey()), at: now(), left: [] };
    })();
    first.catch(() => {});
    // The key a login would use now, or the renewal under way. drop deletes whichever it is.
    let current: Promise<Got> = first;
    let used = false;
    let dropping: Promise<string[]> | undefined;
    return {
      ready: async () => (await first).api,
      async key() {
        const got = await current;
        if (now() - got.at <= KEY_FRESH_MS) return { minted: got.minted, left: [] };
        // Too old: deleted, and another minted. The node was freed already and isn't freed again.
        const renewing = (async (): Promise<Got> => {
          const left = await remove(got);
          let minted: MintedKey;
          try { minted = await timed("tailnet mint key", () => got.api.mintKey()); } catch (e) {
            throw new Ds9Error("tailnet", redact(`the tailnet key for ${name} got old, and a new one couldn't be made: ${reason(e)}`), { leftBehind: left, cause: e });
          }
          return { api: got.api, minted, at: now(), left };
        })();
        renewing.catch(() => {});
        current = renewing;
        const next = await renewing;
        return { minted: next.minted, left: next.left };
      },
      used: () => { used = true; },
      dropped: () => dropping !== undefined,
      drop: () => (dropping ??= (async () => {
        let got: Got;
        try { got = await current; } catch { return []; }
        return used ? [] : remove(got);
      })()),
    };
  }

  // Throws once the create no longer wants the login: its signal fired, or its early work was dropped.
  const stopper = (name: string, ahead?: Early, signal?: AbortSignal) => (): void => {
    if (signal?.aborted === true || ahead?.dropped() === true) throw new Ds9Error("tailnet", `the tailnet login in ${name} was stopped`);
  };

  // A sandbox already on the tailnet needs nothing, not even credentials, and keeps its node. Otherwise any old node
  // of that name is deleted and a fresh one-use key logs it in. The key goes on stdin, and is never in a message. With
  // early work, its key is the one used (renewed if it got old), and a key that isn't needed is deleted: its strings
  // are what that deletion left. A stopped create (the signal fired, or the early work was dropped) starts no further
  // call: the wait, the free and the login each check first, so at most the one call in flight outlives it.
  async function login(box: Box, ahead?: Early, signal?: AbortSignal): Promise<string[]> {
    const name = box.info.name;
    const go = stopper(name, ahead, signal);
    if (await timed("tailnet wait daemon", () => settled(box, go)) === "Running") return ahead === undefined ? [] : ahead.drop();
    let minted: MintedKey;
    const warnings: string[] = [];
    if (ahead === undefined) ({ minted } = await freeAndMint(name));
    else {
      const api = await ahead.ready();
      go();
      await timed("tailnet free node", () => api.free(name));
      go();
      let left: string[];
      ({ minted, left } = await ahead.key());
      warnings.push(...left);
    }
    go();
    const key = minted.key;
    const failed = (why: string): Ds9Error =>
      new Ds9Error("tailnet", `the tailnet login failed in ${name}: ${redact(why.split(key).join("<redacted>"))}`);
    let r: ExecResult;
    try { r = await timed("tailnet login", () => box.exec(["ds9-tailscale-login", name], { input: key, timeoutMs: LOGIN_LIMIT_MS, cwd: "/" })); } catch (e) {
      throw failed(reason(e));
    }
    if (r.exitCode !== 0) throw failed(detail(r));
    ahead?.used();
    return warnings;
  }

  // begin has started the daemon.
  async function created(box: Box, ahead?: Early, signal?: AbortSignal): Promise<string[]> {
    knownRoutes.set(box, []); // a new sandbox has served nothing
    stopper(box.info.name, ahead, signal)();
    return login(box, ahead, signal);
  }

  return {
    kits: [deps.kit],
    hosts: TAILNET_HOSTS,
    // The login needs nothing from the workspace, and the T3 layer, which needs the workspace, runs after it.
    beside: true,

    // A cloud sandbox is made from an image, which runs no kit startup commands, so in a new one nothing runs yet: the
    // daemon is started as a run, with no check. On the laptop the kit's startup command starts it, and a second start
    // would race it. The login, a beside layer, waits for the begins.
    async begin(box, stop) {
      if (box.info.where !== "cloud") return [];
      if (stop?.aborted === true) throw new Ds9Error("tailnet", `the tailnet daemon start in ${box.info.name} was stopped`);
      await timed("tailnet start daemon", () => startService(box, "tailnet", DAEMON));
      return [];
    },

    created: (box, stop) => created(box, undefined, stop),
    ahead(name) {
      const work = early(name);
      return { created: (box, signal) => created(box, work, signal), drop: work.drop };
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
  await startService(box, name, argv, env);
  return true;
}

// Starts a daemon of the sandbox as a run, with no check: only where it can't be running yet, since a second start
// races the first. It runs in /, which every sandbox has: a create starts it beside the step that makes the workspace.
export async function startService(box: Box, name: string, argv: string[], env?: Record<string, string>): Promise<void> {
  await timed(`${name} start run`, () => box.start(argv, { label: SERVICE + name, cwd: "/", ...(env === undefined ? {} : { env }) }));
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
  const run = async (argv: string[], what: string): Promise<ExecResult> => {
    let r: ExecResult;
    const command = argv.join(" ");
    try { r = await box.exec(argv); } catch (e) {
      throw new Ds9Error("serve", `${what} failed in ${name}: ${reason(e)}`, { command, cause: e });
    }
    if (r.exitCode !== 0) throw new Ds9Error("serve", `${what} failed in ${name}: ${detail(r)}`, { command });
    return r;
  };
  // Read, then written whole: two serves at once can lose one's line. That risk is accepted: T3's routes come back
  // through servedT3 at the next link, pair or move, and a user's `ds9 serve` is one command they can run again.
  const { routes: saved, missing } = await timed("serve read routes", () => routesToKeep(box));
  await timed("serve call", async () => {
    try { await run(["tailscale", "serve", "--bg", ...handler(route)], "tailscale serve"); } catch (e) {
      // A sandbox made before http became a TCP forward can still have a web entry on this port, and Tailscale won't
      // put a TCP forward over it ("already serving web"). Take that entry off and serve again.
      if (route.scheme !== "http" || !(e instanceof Ds9Error) || !/already serving web/.test(e.message)) throw e;
      await run(["tailscale", "serve", `--http=${route.listen}`, "off"], "tailscale serve off");
      await run(["tailscale", "serve", "--bg", ...handler(route)], "tailscale serve");
    }
  });
  const at = saved.findIndex(r => r.listen === route.listen);
  if (at < 0) saved.push(route); else saved[at] = route;
  // Written whole with the file API, not on stdin through an exec: in the cloud that costs about a second more. The
  // write replaces the file in one request; a failed one may leave it short, and a short file reads as fewer routes.
  // The cloud's file write takes only a path and a mode, with no way to make parent folders (only its mkdir has
  // that), so with no file there the folder is made first. On the laptop the write itself runs mkdir -p. On a sandbox
  // the layer has just created, the daemon's run has made the folder already.
  if (missing && box.info.where === "cloud") await timed("serve make folder", () => run(["mkdir", "-p", SERVE_DIR], "making the routes folder"));
  await timed("serve save routes", async () => {
    try { await box.files.write(SERVE_FILE, saved.map(r => line(r) + "\n").join("")); } catch (e) {
      knownRoutes.delete(box);
      throw new Ds9Error("serve", `saving the route to ${SERVE_FILE} failed in ${name}: ${reason(e)}`, { command: `writeFile ${SERVE_FILE}`, cause: e });
    }
  });
  knownRoutes.set(box, [...saved]);
  const status = parse((await timed("serve status", () => run(["tailscale", "status", "--json"], "tailscale status"))).stdout);
  const self = status?.["Self"];
  const dns = typeof self === "object" && self !== null ? (self as Record<string, unknown>)["DNSName"] : undefined;
  if (typeof dns !== "string" || dns === "") throw new Ds9Error("serve", `${name} has no name on the tailnet yet`);
  const host = dns.replace(/\.$/, "");
  return `${route.scheme}://${host}${route.listen === DEFAULT_PORT[route.scheme] ? "" : `:${route.listen}`}`;
}
