// The T3 layer: runs a T3 Code server in a sandbox, serves it on the tailnet over plain HTTP, and links it to the
// laptop's T3 Code.
import type { Box } from "../box.ts";
import type { Layer } from "../core.ts";
import { Ds9Error, usageDoc } from "../errors.ts";
import type { Runner } from "../proc.ts";
import { ensureService, serve, startService } from "../tailnet/layer.ts";
import type { ExecResult } from "../types.ts";
import { SERVICE } from "../runs.ts";
import { CLAUDE_SECRET, hasSbxSignIn } from "../signin.ts";
import { timed } from "../timing.ts";
import { answering, environmentsAt, hasT3, link, LINK_LABEL, mintToken, NO_T3_CLI, nodeAddress, servedT3, SHORT_PROBE, T3_PORT, T3_ROUTE, workerUrl } from "./link.ts";
import type { T3 } from "./t3.ts";

export const T3_FILE = "/home/agent/.ds9/t3.json"; // { "projectId": "<uuid>" }
export const resumeMessage = (where: "local" | "cloud"): string =>
  `This sandbox just moved to ${where === "cloud" ? "the cloud" : "the laptop"}. Running processes were stopped; `
  + "restart anything you need (dev servers, watchers) and carry on where you left off.";
export const RENEW_WITHIN_DAYS = 7;

// The hosts kits/base and kits/t3 allow. A cloud create puts them in its policy.
export const T3_HOSTS = ["github.com:443", "api.github.com:443", "downloads.claude.ai:443",
  "release-assets.githubusercontent.com:443", "objects.githubusercontent.com:443"];
export const T3_SETTINGS_FILE = "/home/agent/.t3/userdata/settings.json";
// The kit's `files` entry, word for word. A sandbox made from an image gets no kit files.
export const T3_SETTINGS = '{\n  "linkedEnvironmentsEnabled": true,\n  "guestSharingEnabled": true\n}\n';

const WORKSPACE = "/home/agent/workspace";
const BASE_DIR = "/home/agent/.t3";
const SERVER = ["/usr/local/bin/ds9-t3-serve"];
const ANSWERS = ["curl", "-s", "-o", "/dev/null", "--max-time", "3", `http://127.0.0.1:${T3_PORT}/`];
const SERVER_ENV = { T3CODE_TELEMETRY_ENABLED: "false" };
// The T3 server is the process that holds its port, whatever its command line says: a thread's `grep "t3 serve"` is not
// it. Read from /proc, as the image has neither awk nor pgrep. "$1" is the port. inodes: the inodes of the TCP sockets
// listening on it. pids: the processes that hold one of them.
const PORT_FNS = 'inodes() { h=$(printf ":%04X" "$1"); for f in /proc/net/tcp /proc/net/tcp6; do [ -r "$f" ] || continue; while read -r _ l _ s _ _ _ _ _ i _; do [ "$s" = 0A ] && case "$l" in *"$h") echo "$i" ;; esac; done < "$f"; done; }; '
  + 'pids() { n=$(inodes "$1"); [ -n "$n" ] || return 0; for fd in /proc/[0-9]*/fd/*; do k=$(readlink "$fd" 2>/dev/null) || continue; for i in $n; do [ "$k" = "socket:[$i]" ] && { p=${fd#/proc/}; echo "${p%%/*}"; }; done; done | sort -u; }';
// "$1" is the port. Exit 0: the process listening on it holds a Claude token in its environment. 1: it doesn't. 2: nothing
// listens. 3: something listens, and its process can't be found. Prints nothing: only whether the variable is set is
// read, never its value.
export const SERVER_HAS_TOKEN = `${PORT_FNS}; [ -n "$(inodes "$1")" ] || exit 2; p=$(pids "$1"); [ -n "$p" ] || exit 3; for x in $p; do tr '\\0' '\\n' < /proc/$x/environ 2>/dev/null | grep -q '^CLAUDE_CODE_OAUTH_TOKEN=.' || exit 1; done; exit 0`;
// "$1" is the port. Stops the process listening on it, and waits up to 10 seconds for the port to be free.
export const SERVER_STOP = `${PORT_FNS}; p=$(pids "$1"); [ -n "$(inodes "$1")" ] || exit 0; [ -n "$p" ] || { echo "no process found on port $1" >&2; exit 1; }; kill $p; for i in $(seq 1 50); do [ -n "$(inodes "$1")" ] || exit 0; sleep 0.2; done; kill -9 $p 2>/dev/null; sleep 0.5; [ -z "$(inodes "$1")" ] || { echo "port $1 is still held" >&2; exit 1; }`;
const NO_TOKEN = (name: string): string =>
  `T3 threads in ${name} can't sign in to Claude: sbx has no stored Claude sign-in on this laptop, and there is no Claude token (see ${usageDoc("the-claude-sign-in")}). `
  + `Sign in: ds9 claude login, then run ds9 stop ${name} and ds9 start ${name}`;
const WITHOUT_TOKEN = (name: string): string =>
  `T3 threads in ${name} can't sign in to Claude: its T3 server runs without the Claude token, as after a restart DS9 didn't do. `
  + `Run ds9 stop ${name}, then ds9 start ${name}`;
const NOT_OURS = (name: string): string =>
  `T3 threads in ${name} can't sign in to Claude: the T3 server DS9 started with the Claude token did not get the port (another server took the port first). `
  + `Run ds9 stop ${name}, then ds9 start ${name}`;
const NO_SIGN_IN = "T3 threads in this sandbox can't sign in to Claude: the Docker cloud account has no Claude sign-in from sbx or DS9. "
  + "Sign in: ds9 claude login --cloud; cloud sandboxes made after that can sign in";
const LIST_LIMIT_MS = 30_000;
const ANSWER_WAIT_MS = 30_000;
const ANSWER_EVERY_MS = 500;
const START_TRIES = 3;
// The laptop's processes, to find the sbx exec that holds a server DS9 started with the token (see SbxCli.spawn).
const PS = ["ps", "-A", "-o", "args="];
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const ID = /^[0-9a-f-]{36}$/;
const ADDED = /^Added project ([0-9a-f-]{36}) \(/m;
// Fixed text: the JSON comes on stdin.
const SAVE = `mkdir -p /home/agent/.ds9 && cat > ${T3_FILE}.tmp && mv ${T3_FILE}.tmp ${T3_FILE}`;

type Row = Record<string, unknown>;
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const detail = (r: ExecResult): string => r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`;
const hostOf = (url: string): string => { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } };
const span = (ms: number): string => {
  const hours = Math.floor(ms / HOUR_MS);
  return hours >= 24 ? `${Math.floor(hours / 24)}d` : `${hours}h`;
};

const portCheck = (box: Box, script: string): Promise<ExecResult> => box.exec(["sh", "-c", script, "sh", String(T3_PORT)]);
// Starts the T3 server as a run when nothing answers on its port.
const keep = (box: Box): Promise<boolean> => ensureService(box, "t3", SERVER, ANSWERS, SERVER_ENV);

// stopped: true once the wait for the server is no longer wanted, as after the create failed.
interface Wait { sleep?: (ms: number) => Promise<void>; now?: () => Date; stopped?: () => boolean }
// sbxSignIn: whether sbx stores a Claude sign-in on the laptop, undefined when it can't tell. Left out, none is assumed.
export interface ServerTokenDeps extends Wait {
  claudeToken: () => Promise<string | undefined>;
  sbxSignIn?: () => Promise<boolean | undefined>;
}

// A Claude sign-in sbx stores on the laptop reaches every laptop sandbox through Docker's proxy, in place of a token.
// One that can't be checked counts as none, so the token is still given.
async function sbxSignedIn(check: (() => Promise<boolean | undefined>) | undefined): Promise<boolean> {
  if (check === undefined) return false;
  try { return await check() === true; } catch { return false; }
}

// Whether the T3 server answers on its port in the sandbox, asked every half second for up to 30 seconds, or until
// the wait is stopped.
async function answers(box: Box, deps: Wait): Promise<boolean> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const now = deps.now ?? (() => new Date());
  const end = now().getTime() + ANSWER_WAIT_MS;
  while ((await box.exec(ANSWERS)).exitCode !== 0) {
    if (now().getTime() >= end || deps.stopped?.() === true) return false;
    await sleep(ANSWER_EVERY_MS);
  }
  return true;
}

// Starts the T3 server with the token, then waits for its port to answer and checks the process on it is the one with
// the token. `was`: what SERVER_HAS_TOKEN said, 1 (a server without it, stopped first) or 2 (none). Its strings are warnings.
// On a start the kit's startup command starts a server without the token at the same time, and either can take the
// port; DS9's run exits when it loses. So a server without the token on the port then is stopped, and DS9's started
// again, up to START_TRIES times. The kit's command runs once per start, so a second try is enough.
async function restartWithToken(box: Box, deps: ServerTokenDeps, token: string, was: number): Promise<string[]> {
  const name = box.info.name;
  for (let tries = 1; ; tries++) {
    if (was === 1) {
      const stopped = await portCheck(box, SERVER_STOP);
      if (stopped.exitCode !== 0) return [`could not stop the T3 server in ${name} to give it the Claude token (${detail(stopped)}), so T3 threads there can't sign in to Claude. Run ds9 stop ${name}, then ds9 start ${name}`];
    }
    await box.start(SERVER, { label: SERVICE + "t3", env: { ...SERVER_ENV, CLAUDE_CODE_OAUTH_TOKEN: token } });
    if (!(await answers(box, deps))) return [`the T3 server DS9 started in ${name} with the Claude token did not answer on port ${T3_PORT} within ${ANSWER_WAIT_MS / 1000}s`];
    was = (await portCheck(box, SERVER_HAS_TOKEN)).exitCode;
    if (was === 0) return [];
    if (was !== 1 || tries >= START_TRIES || deps.stopped?.() === true) return [NOT_OURS(name)];
  }
}

// When sbx stores a Claude sign-in on the laptop, the threads of a laptop T3 server use it, and the server is left to
// its kit. Otherwise the server holds the Claude token in its environment, and its threads inherit it. The token is
// given in memory, each time DS9 starts the server: a server the kit started without it is stopped and started again
// with it. A server that holds a token is left alone, so a running sandbox's threads are not cut off. In the cloud the
// attached sign-in is used instead. Its strings are warnings: it never throws. created: the kit has just started the
// server, so with no token it is left to the kit.
export async function giveServerToken(box: Box, deps: ServerTokenDeps, opts: { created?: boolean } = {}): Promise<string[]> {
  if (box.info.where === "cloud") return [];
  const name = box.info.name;
  try {
    if (await sbxSignedIn(deps.sbxSignIn)) {
      if (opts.created !== true) await keep(box);
      return [];
    }
    const token = await deps.claudeToken();
    if (token === undefined || token === "") {
      if (opts.created !== true) await keep(box);
      return [NO_TOKEN(name)];
    }
    const has = (await portCheck(box, SERVER_HAS_TOKEN)).exitCode;
    if (has === 0) return [];
    if (has !== 1 && has !== 2) return [`couldn't tell whether the T3 server in ${name} has the Claude token (exit ${has}), so it was left as it is`];
    return await restartWithToken(box, deps, token, has);
  } catch (e) {
    return [`the T3 server in ${name} was not given the Claude token: ${reason(e)}`];
  }
}

// For ds9 pair and ds9 thread: a warning when a laptop T3 server runs without the token and sbx stores no Claude
// sign-in on the laptop. Nothing is changed.
export async function checkServerToken(box: Box, deps: { sbxSignIn?: () => Promise<boolean | undefined> } = {}): Promise<string[]> {
  if (box.info.where === "cloud") return [];
  if (await sbxSignedIn(deps.sbxSignIn)) return [];
  try {
    return (await portCheck(box, SERVER_HAS_TOKEN)).exitCode === 1 ? [WITHOUT_TOKEN(box.info.name)] : [];
  } catch { return []; }
}

// Whether the laptop holds the sbx exec of a server DS9 started in this sandbox with the token. Undefined: can't tell.
async function heldOnLaptop(runner: Runner, name: string): Promise<boolean | undefined> {
  try {
    const r = await runner(PS);
    if (r.code !== 0) return undefined;
    return r.stdout.split("\n").some(line => {
      const w = line.trim().split(/\s+/);
      return w.includes("exec") && w.includes("CLAUDE_CODE_OAUTH_TOKEN") && w.includes(name) && w.includes(SERVER[0]!);
    });
  } catch { return undefined; }
}

// The T3 project of /home/agent/workspace, as create --t3 added it. None when the sandbox had no checkout.
export async function projectOf(box: Box): Promise<string | undefined> {
  try {
    const file: unknown = JSON.parse(new TextDecoder().decode(await box.files.read(T3_FILE)));
    const id = typeof file === "object" && file !== null ? (file as Row)["projectId"] : undefined;
    return typeof id === "string" && ID.test(id) ? id : undefined;
  } catch { return undefined; }
}

export function t3Layer(deps: {
  t3: T3; runner: Runner; kits: string[];
  sleep?: (ms: number) => Promise<void>; now?: () => Date;
  // The Claude token, for the T3 server of a laptop sandbox. Without it the server runs as the kit starts it.
  claudeToken?: () => Promise<string | undefined>;
}): Layer {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const now = deps.now ?? (() => new Date());

  const probe = { runner: deps.runner, sleep, now };

  // The last part of the clone's origin, without .git. The sandbox's name when there is none.
  async function title(box: Box): Promise<string> {
    try {
      const r = await box.exec(["git", "-C", WORKSPACE, "remote", "get-url", "origin"]);
      if (r.exitCode === 0) {
        const last = (r.stdout.trim().replace(/\/+$/, "").split(/[/:]/).pop() ?? "").replace(/\.git$/, "");
        if (last !== "") return last;
      }
    } catch { /* no origin */ }
    return box.info.name;
  }

  async function addProject(box: Box): Promise<void> {
    const name = box.info.name;
    if ((await box.exec(["test", "-e", `${WORKSPACE}/.git`])).exitCode !== 0) return;
    if (await projectOf(box) !== undefined) return;
    const argv = ["t3", "project", "add", "--base-dir", BASE_DIR, "--title", await title(box), WORKSPACE];
    const command = argv.join(" ");
    const r = await box.exec(argv);
    if (r.exitCode !== 0) throw new Ds9Error("t3", `t3 project add failed in ${name}: ${detail(r)}`, { command });
    const id = ADDED.exec(r.stdout)?.[1];
    if (id === undefined) throw new Ds9Error("t3", "could not read the project id from t3 project add", { command });
    const w = await box.exec(["sh", "-c", SAVE], { input: JSON.stringify({ projectId: id }) + "\n" });
    if (w.exitCode !== 0) throw new Ds9Error("t3", `could not write ${T3_FILE} in ${name}: ${detail(w)}`);
  }

  async function threads(box: Box, id: string): Promise<Row[]> {
    const argv = ["t3", "thread", "list", "--project", id, "--json"];
    const command = argv.join(" ");
    const r = await box.exec(argv, { timeoutMs: LIST_LIMIT_MS });
    if (r.exitCode !== 0) throw new Ds9Error("t3", `t3 thread list failed in ${box.info.name}: ${detail(r)}`, { command });
    let parsed: unknown;
    try { parsed = JSON.parse(r.stdout); } catch { parsed = undefined; }
    if (!Array.isArray(parsed)) throw new Ds9Error("t3", "t3 thread list --json did not print a list", { command });
    return parsed.filter((t): t is Row => typeof t === "object" && t !== null);
  }

  const sbxSignIn = (): Promise<boolean | undefined> => hasSbxSignIn(deps.runner);
  const tokenDeps = (claudeToken: () => Promise<string | undefined>, stopped?: () => boolean): ServerTokenDeps =>
    ({ claudeToken, sbxSignIn, sleep, now, ...(stopped === undefined ? {} : { stopped }) });
  // The T3 server of a started or moved sandbox: on the laptop with the token when DS9 has one. Its strings are warnings.
  // stopped ends the wait for a restarted server early.
  async function server(box: Box, created = false, stopped?: () => boolean): Promise<string[]> {
    if (box.info.where === "cloud" || deps.claudeToken === undefined) { if (!created) await keep(box); return []; }
    return giveServerToken(box, tokenDeps(deps.claudeToken, stopped), { created });
  }

  // A laptop server that runs without the token, as after a restart DS9 didn't do, is restarted with it when DS9 can
  // read the token and no thread runs. Otherwise a warning says so. An exec in the sandbox refreshes sbx's last use, so
  // the laptop is asked first: while it holds the sbx exec of DS9's token server, nothing runs in the sandbox.
  async function tokenUpkeep(box: Box, dryRun: boolean, warn: (text: string) => void): Promise<string[]> {
    const name = box.info.name;
    if (await sbxSignedIn(sbxSignIn)) return [];
    if (await heldOnLaptop(deps.runner, name) === true) return [];
    const has = (await portCheck(box, SERVER_HAS_TOKEN)).exitCode;
    if (has === 0) return [];
    if (has !== 1 && has !== 2) { warn(`couldn't tell whether the T3 server has the Claude token (exit ${has})`); return []; }
    const fix = `Run ds9 stop ${name}, then ds9 start ${name}`;
    let token: string | undefined;
    try { token = await deps.claudeToken!(); } catch { token = undefined; }
    if (token === undefined || token === "") {
      warn(`the T3 server runs without the Claude token, sbx has no stored Claude sign-in on this laptop, and DS9 can't read the Claude token on this laptop, so T3 threads can't sign in to Claude (see ${usageDoc("the-claude-sign-in")}). Sign in: ds9 claude login, then ${fix.charAt(0).toLowerCase()}${fix.slice(1)}`);
      return [];
    }
    let running: boolean | undefined;
    try {
      const id = await projectOf(box);
      running = id === undefined ? false : (await threads(box, id)).some(r => r["status"] === "running");
    } catch { running = undefined; }
    if (running !== false) {
      warn(`the T3 server runs without the Claude token, so T3 threads can't sign in to Claude, and ${running === true ? "a thread is running" : "its threads can't be listed"}, so it was not restarted. A later sweep restarts it once no thread runs. ${fix}`);
      return [];
    }
    if (dryRun) return [`would restart the T3 server of ${name} with the Claude token`];
    const warnings = await giveServerToken(box, tokenDeps(deps.claudeToken!));
    for (const w of warnings) warn(w);
    return warnings.length === 0 ? [`restarted the T3 server of ${name} with the Claude token`] : [];
  }

  // Renews a link that expires within RENEW_WITHIN_DAYS.
  async function renew(box: Box, linked: Awaited<ReturnType<typeof environmentsAt>>, at: Date, dryRun: boolean): Promise<string[]> {
    const name = box.info.name;
    let expires = -Infinity;
    for (const e of linked) {
      const t = e.expiresAt === undefined ? NaN : Date.parse(e.expiresAt);
      if (!Number.isNaN(t) && t > expires) expires = t;
    }
    if (expires === -Infinity) return [];
    const left = expires - at.getTime();
    if (left > RENEW_WITHIN_DAYS * DAY_MS) return [];
    const when = left > 0 ? `it expires in ${span(left)}` : `it expired ${span(-left)} ago`;
    if (dryRun) return [`would renew the T3 link of ${name} (${when})`];
    // A link made over https before is unlinked by link() and made again over http.
    const renewed = await link({ ...probe, t3: deps.t3 }, box);
    return [`renewed the T3 link of ${name} (${when})`, ...(renewed.replaced ?? []).map(u => `unlinked the old T3 link of ${name} at ${u}`)];
  }

  // A create's T3 steps, once the sandbox is on the tailnet. Only the link needs serve and the probe, so beside them:
  // on the laptop the T3 server is started again with the Claude token; once the server answers (`t3 pair` needs it
  // up) the code is minted, then the project added; and the laptop lists its environments and reads the URL, and the
  // sandbox gives its address for the probe. A failure waits for the rest to end, so nothing runs on after the create
  // has failed; a wait for the server there ends on its next pass. A code minted for a link that then doesn't happen lives in the sandbox's T3 server, which the failed
  // create removes; if that removal fails too, the code expires on its own after 10 minutes. Its strings are warnings.
  async function setUpCreated(box: Box, stop?: AbortSignal): Promise<string[]> {
    const name = box.info.name;
    const warnings: string[] = [];
    let failed = false;
    const stopped = (): boolean => failed || stop?.aborted === true;
    const code = (async () => {
      // In the cloud begin has written the settings and started the server. On the laptop the kit did both.
      if (box.info.where === "local") warnings.push(...await timed("t3 server token", () => server(box, true, stopped)));
      return timed("t3 mint code", async () => {
        if (!(await answers(box, { sleep, now, stopped }))) throw new Ds9Error("t3", `the T3 server in ${name} did not answer on port ${T3_PORT} within ${ANSWER_WAIT_MS / 1000}s`);
        return mintToken(box, LINK_LABEL);
      });
    })();
    const project = code.then(() => (failed ? undefined : timed("t3 project add", () => addProject(box))));
    const listed = timed("t3 list", () => deps.t3.environments());
    const laptopUrl = timed("t3 laptop url", () => workerUrl(deps.runner, name));
    const at = timed("t3 node address", () => nodeAddress(box));
    const beside: Promise<unknown>[] = [code, project, listed, laptopUrl, at];
    // Handled here, so one that fails while serve or the probe runs is not an unhandled rejection. Each is awaited below.
    for (const p of beside) p.catch(() => {});
    // An interrupted create removes the sandbox: nothing is served or linked once stop fires.
    const go = (what: string): void => { if (stop?.aborted === true) throw new Ds9Error("t3", `the T3 ${what} of ${name} was stopped`); };
    try {
      go("serve");
      const url = await timed("t3 tailscale serve", () => serve(box, T3_PORT, T3_ROUTE));
      await timed("t3 wait http 200", async () => answering(probe, url, SHORT_PROBE, await at));
      box.t3Environment = (await timed("t3 link", async () => {
        // The code is awaited before link() unlinks anything, so a failed mint leaves old links alone. link() checks
        // the stop again right before its link call, after any unlink.
        const laptop = await laptopUrl;
        await listed;
        await code;
        go("link");
        return link({ ...probe, t3: deps.t3 }, box, { url: laptop, code, listed, stopped: () => stop?.aborted === true });
      })).environmentId;
      await timed("t3 project", () => project);
    } catch (e) {
      failed = true;
      await Promise.allSettled(beside);
      throw e;
    }
    return warnings;
  }

  return {
    kits: deps.kits,
    needs: ["tailnet"],
    hosts: T3_HOSTS,
    secrets: [{ name: CLAUDE_SECRET, missing: NO_SIGN_IN, claude: true }],

    // A cloud sandbox is made from an image: it has no kit files and starts no kit command, so in a new one nothing runs
    // yet. The settings are written first, through the file API (the server reads them when it starts), then the server
    // is started with no check. On the laptop the kit does both. Once stop fires, the server is not started.
    async begin(box, stop) {
      if (!deps.t3.installed()) throw new Ds9Error("t3", NO_T3_CLI(deps.t3.cli));
      if (box.info.where !== "cloud") return [];
      const go = (): void => { if (stop?.aborted === true) throw new Ds9Error("t3", `the T3 server start in ${box.info.name} was stopped`); };
      go();
      try { await timed("t3 settings", () => box.files.write(T3_SETTINGS_FILE, T3_SETTINGS)); } catch (e) {
        throw new Ds9Error("t3", `could not write ${T3_SETTINGS_FILE} in ${box.info.name}: ${reason(e)}`, { cause: e });
      }
      go();
      await timed("t3 start server", () => startService(box, "t3", SERVER, SERVER_ENV));
      return [];
    },

    async created(box, stop) {
      if (!deps.t3.installed()) throw new Ds9Error("t3", NO_T3_CLI(deps.t3.cli));
      try {
        return await setUpCreated(box, stop);
      } catch (e) {
        if (e instanceof Ds9Error && e.step === "t3") throw e;
        const command = e instanceof Ds9Error ? e.command : undefined;
        throw new Ds9Error("t3", reason(e), { ...(command === undefined ? {} : { command }), cause: e });
      }
    },

    async started(box) {
      try {
        if (!(await hasT3(box))) return [];
        return await server(box);
      } catch (e) {
        return [`the T3 server in ${box.info.name} was not started: ${reason(e)}`];
      }
    },

    // The move itself worked, so every failure here is a warning.
    async moved(box) {
      const name = box.info.name;
      const warnings: string[] = [];
      try {
        if (!(await hasT3(box))) return [];
        warnings.push(...await server(box));
        // A sandbox made before http has only the https route saved: it gets the http one here.
        await servedT3(box, T3_ROUTE);
        await answering(probe, await workerUrl(deps.runner, name));
      } catch (e) {
        return [`T3 in ${name} did not come back: ${reason(e)}`];
      }
      const id = await projectOf(box);
      if (id === undefined) return warnings;
      let rows: Row[];
      try { rows = await threads(box, id); } catch (e) {
        return [...warnings, `could not list the threads in ${name} to send the resume message: ${reason(e)}`];
      }
      const since = now().getTime() - DAY_MS;
      for (const row of rows) {
        const threadId = row["threadId"];
        const updated = typeof row["updatedAt"] === "string" ? Date.parse(row["updatedAt"]) : NaN;
        if (typeof threadId !== "string" || threadId === "" || row["archived"] || Number.isNaN(updated) || updated < since) continue;
        try {
          const r = await box.exec(["t3", "thread", "send", threadId, "-"], { input: resumeMessage(box.info.where) });
          if (r.exitCode !== 0) throw new Error(detail(r));
        } catch (e) {
          warnings.push(`could not send the resume message to thread ${threadId} in ${name}: ${reason(e)}`);
        }
      }
      return warnings;
    },

    // Runs for every sandbox, most with no T3, so a missing tailnet URL is no warning. A failed list is one.
    async removed(info, twin) {
      if (twin || !deps.t3.installed()) return [];
      const failed = (why: unknown, id: string): string =>
        `couldn't unlink ${info.name} from T3 (${reason(why)}). Unlink it: ${deps.t3.cli} environment unlink ${id}`;
      let url: string | undefined;
      try { url = await workerUrl(deps.runner, info.name); } catch { url = undefined; }
      // A list that fails or times out says nothing either way. The sandbox may still have a link, and a stale link
      // slows every later list, so that is a warning with the steps.
      let all;
      try { all = await deps.t3.environments(); } catch (why) {
        return [`couldn't check T3 for a link to ${info.name} (${reason(why)}). If it has a link, find its id with ${deps.t3.cli} environment list, then unlink it: ${deps.t3.cli} environment unlink <id>`];
      }
      // Without the tailnet's name, a link is one whose host is this sandbox's name on some tailnet.
      const at = url !== undefined ? environmentsAt(all, url) : all.filter(e => e.urls.some(u => hostOf(u).startsWith(`${info.name}.`)));
      const warnings: string[] = [];
      for (const e of at) {
        try { await deps.t3.unlink(e.environmentId); } catch (why) { warnings.push(failed(why, e.environmentId)); }
      }
      return warnings;
    },

    async activity(box) {
      if (!(await hasT3(box))) return undefined;
      const id = await projectOf(box);
      if (id === undefined) return undefined;
      const rows = await threads(box, id);
      let last: string | undefined;
      let latest = -Infinity;
      for (const row of rows) {
        const at = row["updatedAt"];
        const t = typeof at === "string" ? Date.parse(at) : NaN;
        if (typeof at === "string" && !Number.isNaN(t) && t > latest) { latest = t; last = at; }
      }
      return { running: rows.some(r => r["status"] === "running"), ...(last === undefined ? {} : { last }) };
    },

    // Only the laptop is asked until a link is found: a command in the sandbox could count as use, and keep a laptop
    // sandbox from ever going idle. link() checks the sandbox has T3.
    async upkeep(box, { now: at, dryRun, warn = () => {} }) {
      if (!deps.t3.installed()) return [];
      const name = box.info.name;
      // A laptop that can't say whether a link exists is quiet: this runs for every running sandbox, T3 or not, each hour.
      let linked: Awaited<ReturnType<typeof environmentsAt>>;
      try {
        linked = environmentsAt(await deps.t3.environments(), await workerUrl(deps.runner, name));
      } catch {
        return [];
      }
      // A failed token check does not keep the link from being renewed.
      let done: string[] = [];
      if (linked.length > 0 && box.info.where === "local" && deps.claudeToken !== undefined) {
        try { done = await tokenUpkeep(box, dryRun, warn); } catch (e) { warn(`couldn't check the T3 server's Claude token: ${reason(e)}`); }
      }
      return [...done, ...await renew(box, linked, at, dryRun)];
    },
  };
}
