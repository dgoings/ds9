// The T3 layer: runs a T3 Code server in a sandbox, serves it on the tailnet over plain HTTP, and links it to the
// laptop's T3 Code.
import type { Box } from "../box.ts";
import type { Layer } from "../core.ts";
import { Ds9Error } from "../errors.ts";
import type { Runner } from "../proc.ts";
import { ensureService, serve } from "../tailnet/layer.ts";
import type { ExecResult } from "../types.ts";
import { SERVICE } from "../runs.ts";
import { CLAUDE_SECRET } from "../signin.ts";
import { timed } from "../timing.ts";
import { answering, environmentsAt, hasT3, link, NO_T3_CLI, servedT3, T3_PORT, T3_ROUTE, workerUrl } from "./link.ts";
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
// The T3 server's processes. The brackets keep the pattern from matching the shell that runs it.
const SERVER_PROCS = "pgrep -f '[t]3 serve'";
// Exit 0: a T3 server holds a Claude token in its environment. 1: one runs without it. 2: none runs. Prints nothing:
// only whether the variable is set is read, never its value.
export const SERVER_HAS_TOKEN = `found=2; for p in $(${SERVER_PROCS}); do if tr '\\0' '\\n' < /proc/$p/environ 2>/dev/null | grep -q '^CLAUDE_CODE_OAUTH_TOKEN=.'; then exit 0; fi; found=1; done; exit $found`;
// Stops the T3 server, and waits up to 10 seconds for it to go.
export const SERVER_STOP = `pkill -f '[t]3 serve'; for i in $(seq 1 50); do ${SERVER_PROCS} >/dev/null || exit 0; sleep 0.2; done; pkill -9 -f '[t]3 serve'; sleep 0.5; ! ${SERVER_PROCS} >/dev/null`;
const NO_TOKEN = (name: string): string =>
  `T3 threads in ${name} can't sign in to Claude: there is no Claude token on this laptop (see The Claude token in docs/usage.md). `
  + `Store one, then run ds9 stop ${name} and ds9 start ${name}`;
const NO_SIGN_IN = "T3 threads in this sandbox can't sign in to Claude: the Docker cloud account has no Claude sign-in stored by DS9. "
  + "Run ds9 claude store; cloud sandboxes made after that can sign in";
const LIST_LIMIT_MS = 30_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const ID = /^[0-9a-f-]{36}$/;
const ADDED = /^Added project ([0-9a-f-]{36}) \(/m;
const WRITE_SETTINGS = 'test -e "$1" || { mkdir -p "$(dirname "$1")" && cat > "$1"; }';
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

export function t3Layer(deps: {
  t3: T3; runner: Runner; kits: string[];
  sleep?: (ms: number) => Promise<void>; now?: () => Date;
  // The Claude token, for the T3 server of a laptop sandbox. Without it the server runs as the kit starts it.
  claudeToken?: () => Promise<string | undefined>;
}): Layer {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const now = deps.now ?? (() => new Date());

  const probe = { runner: deps.runner, sleep, now };

  async function projectId(box: Box): Promise<string | undefined> {
    try {
      const file: unknown = JSON.parse(new TextDecoder().decode(await box.files.read(T3_FILE)));
      const id = typeof file === "object" && file !== null ? (file as Row)["projectId"] : undefined;
      return typeof id === "string" && ID.test(id) ? id : undefined;
    } catch { return undefined; }
  }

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
    if (await projectId(box) !== undefined) return;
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

  // Starts the T3 server as a run when nothing answers on its port.
  const keep = (box: Box): Promise<boolean> => ensureService(box, "t3", SERVER, ANSWERS, SERVER_ENV);

  // sbx on the laptop takes no OAuth sign-in, so a laptop T3 server holds the Claude token in its environment, and its
  // threads inherit it. The token is given in memory, each time DS9 starts the server: a server the kit started
  // without it is stopped and started again with it. A server that holds a token is left alone, so a running
  // sandbox's threads are not cut off. In the cloud the stored sign-in is used instead. Its strings are warnings.
  // created: the kit has just started the server, so with no token it is left to the kit.
  async function server(box: Box, created = false): Promise<string[]> {
    if (box.info.where === "cloud" || deps.claudeToken === undefined) { await keep(box); return []; }
    const token = await deps.claudeToken();
    if (token === undefined || token === "") {
      if (!created) await keep(box);
      return [NO_TOKEN(box.info.name)];
    }
    const has = await box.exec(["sh", "-c", SERVER_HAS_TOKEN]);
    if (has.exitCode === 0) return [];
    if (has.exitCode === 1) {
      const stopped = await box.exec(["sh", "-c", SERVER_STOP]);
      if (stopped.exitCode !== 0) throw new Ds9Error("t3", `could not stop the T3 server in ${box.info.name} to give it the Claude token: ${detail(stopped)}`);
    } else if (has.exitCode !== 2) {
      throw new Ds9Error("t3", `could not tell whether the T3 server in ${box.info.name} has the Claude token: ${detail(has)}`);
    }
    await box.start(SERVER, { label: SERVICE + "t3", env: { ...SERVER_ENV, CLAUDE_CODE_OAUTH_TOKEN: token } });
    return [];
  }

  return {
    kits: deps.kits,
    needs: ["tailnet"],
    hosts: T3_HOSTS,
    secrets: [{ name: CLAUDE_SECRET, missing: NO_SIGN_IN }],

    async created(box) {
      if (!deps.t3.installed()) throw new Ds9Error("t3", NO_T3_CLI(deps.t3.cli));
      const warnings: string[] = [];
      try {
        // A sandbox made from an image has no kit files and starts no kit command. On the laptop the kit does both,
        // and the server is started again with the Claude token when DS9 has one.
        if (box.info.where === "cloud") {
          const w = await timed("t3 settings", () => box.exec(["sh", "-c", WRITE_SETTINGS, "sh", T3_SETTINGS_FILE], { input: T3_SETTINGS }));
          if (w.exitCode !== 0) throw new Ds9Error("t3", `could not write ${T3_SETTINGS_FILE} in ${box.info.name}: ${detail(w)}`);
          await timed("t3 start server", () => keep(box));
        } else if (deps.claudeToken !== undefined) {
          warnings.push(...await timed("t3 server token", () => server(box, true)));
        }
        const url = await timed("t3 tailscale serve", () => serve(box, T3_PORT, T3_ROUTE));
        await timed("t3 wait http 200", () => answering(probe, url));
        await timed("t3 link", () => link({ ...probe, t3: deps.t3 }, box));
        await timed("t3 project add", () => addProject(box));
      } catch (e) {
        if (e instanceof Ds9Error && e.step === "t3") throw e;
        const command = e instanceof Ds9Error ? e.command : undefined;
        throw new Ds9Error("t3", reason(e), { ...(command === undefined ? {} : { command }), cause: e });
      }
      return warnings;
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
      const id = await projectId(box);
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

    // Runs for every sandbox, most with no T3, so nothing that goes wrong before a link is found is a warning.
    async removed(info, twin) {
      if (twin || !deps.t3.installed()) return [];
      const failed = (why: unknown, id: string): string =>
        `couldn't unlink ${info.name} from T3 (${reason(why)}). Unlink it: ${deps.t3.cli} environment unlink ${id}`;
      let url: string | undefined;
      try { url = await workerUrl(deps.runner, info.name); } catch { url = undefined; }
      let all;
      try { all = await deps.t3.environments(); } catch { return []; }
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
      const id = await projectId(box);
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
    async upkeep(box, { now: at, dryRun }) {
      if (!deps.t3.installed()) return [];
      const name = box.info.name;
      // A laptop that can't say whether a link exists is quiet: this runs for every running sandbox, T3 or not, each hour.
      let linked: Awaited<ReturnType<typeof environmentsAt>>;
      try {
        linked = environmentsAt(await deps.t3.environments(), await workerUrl(deps.runner, name));
      } catch {
        return [];
      }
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
    },
  };
}
