// The T3 layer: runs a T3 Code server in a sandbox, serves it on the tailnet over plain HTTP, and links it to the
// laptop's T3 Code.
import type { Box } from "../box.ts";
import type { Layer } from "../core.ts";
import { Ds9Error } from "../errors.ts";
import type { Runner } from "../proc.ts";
import { ensureService, serve, startService } from "../tailnet/layer.ts";
import type { ExecResult } from "../types.ts";
import { signInProblem } from "../signin.ts";
import { AGENT, agentOf, unknownAgent, type Agent } from "../agents.ts";
import { timed } from "../timing.ts";
import { answering, environmentsAt, hasT3, link, LINK_LABEL, mintToken, NO_T3_CLI, nodeAddress, servedT3, SHORT_PROBE, T3_PORT, T3_ROUTE, workerUrl } from "./link.ts";
import type { T3 } from "./t3.ts";

export const T3_FILE = "/home/agent/.ds9/t3.json"; // { "projectId": "<uuid>" }
export const resumeMessage = (where: "local" | "cloud"): string =>
  `This sandbox just moved to ${where === "cloud" ? "the cloud" : "the laptop"}. Running processes were stopped; `
  + "restart anything you need (dev servers, watchers) and carry on where you left off.";
export const RENEW_WITHIN_DAYS = 7;

// The hosts kits/base and kits/t3 allow. A cloud create puts them in its policy. downloads.claude.ai is Claude's updates;
// Codex needs none here, since the codex kit allows OpenAI's hosts, releases.openai.com among them (docs/spikes.md,
// "Codex 2: T3 threads").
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
const LIST_LIMIT_MS = 30_000;
const ANSWER_WAIT_MS = 30_000;
const ANSWER_EVERY_MS = 500;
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

// Starts the T3 server as a run when nothing answers on its port.
const keep = (box: Box): Promise<boolean> => ensureService(box, "t3", SERVER, ANSWERS, SERVER_ENV);

// stopped: true once the wait for the server is no longer wanted, as after the create failed.
interface Wait { sleep?: (ms: number) => Promise<void>; now?: () => Date; stopped?: () => boolean }
// T3 threads run the sandbox's agent and sign in with sbx's sign-in for it, as agent runs do (src/signin.ts): the T3
// server holds no token. A warning when a sandbox's threads have no sign-in they may use. Nothing is changed. In the cloud
// it needs the API, so only the laptop is checked here; ds9 link, pair and thread check both sides through ds9.signIns.
export async function laptopSignIn(box: Box, runner: Runner): Promise<string[]> {
  if (box.info.where === "cloud") return [];
  const agent = agentOf(box.info);
  if (agent === undefined) return [`T3 threads in ${box.info.name} may not run: ${unknownAgent(box.info)}`];
  const problem = await signInProblem({ runner }, agent, "local", box.info);
  return problem === undefined ? [] : [threadsWarning(box.info.name, agent, problem)];
}
export const threadsWarning = (name: string, agent: Agent, problem: string): string => `T3 threads in ${name} can't sign in to ${AGENT[agent].title}: ${problem}`;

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

  // The T3 server of a started or moved sandbox, started when nothing answers on its port, and on the laptop a warning
  // when sbx has no sign-in there for the sandbox's agent. Its strings are warnings.
  async function server(box: Box): Promise<string[]> {
    await keep(box);
    return laptopSignIn(box, deps.runner);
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
  // on the laptop sbx's sign-in for the sandbox's agent is checked; once the server answers (`t3 pair` needs it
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
      if (box.info.where === "local") warnings.push(...await timed("t3 laptop sign-in", () => laptopSignIn(box, deps.runner)));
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
      return renew(box, linked, at, dryRun);
    },
  };
}
