import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Ds9, BuildOptions, CreateOptions, RunOptions } from "../core.ts";
import type { AgentMessage, AgentOptions, AgentRun } from "../agent.ts";
import type { Box } from "../box.ts";
import type { Proc, Signal } from "../runs.ts";
import { Ds9Error, NoClaudeToken } from "../errors.ts";
import { newlyBlocked } from "../netlog.ts";
import type { ExecOptions, NetworkEntry, Where } from "../types.ts";
import { spawnRunner } from "../proc.ts";
import { installSweep, uninstallSweep } from "../local/launchd.ts";
import { serve as serveIt } from "../tailnet/layer.ts";
import { checkDevice, hasT3, link as linkIt, NO_T3_CLI, pair as pairIt, T3_PORT, workerUrl } from "../t3/link.ts";
import { checkServerToken, giveServerToken, projectOf } from "../t3/layer.ts";
import { T3, t3Cli } from "../t3/t3.ts";
import { encode, render } from "../t3/qr.ts";
import { parseDuration } from "../units.ts";
import { sendThread, startThread, threadState, type ThreadRun, type ThreadStartOptions } from "../thread.ts";
import { CLAUDE_SECRET, SBX_CLAUDE_SECRET, hasSbxSignIn } from "../signin.ts";
import { claudeToken } from "./credentials.ts";
import { ds9Version } from "./version.ts";
import { setup as runSetup, SetupInterrupted } from "./setup.ts";
import { claudeLogin, loginFix, place } from "./login.ts";
import type { Io } from "./main.ts";
import { boxTable, entryList, errorJson, lineBreak, moved, refusedLine, removed, runTable, stoppedLine, sweepJobText, sweepText, TRUNCATED, warningLine } from "./output.ts";

export class UsageError extends Error {}

type Option = { type: "boolean" | "string"; multiple?: boolean };
export type Options = Record<string, Option>;
export type Values = Record<string, string | boolean | (string | boolean)[] | undefined>;
export interface Parsed { positionals: string[]; values: Values; rest: string[] | undefined; io: Io }
// A command is checked first (a UsageError means nothing is called), then run against the library.
export type Job = (ds9: Ds9) => Promise<number>;
export interface Standalone { standalone: () => Promise<number> }
export interface Command { options: Options; plan: (p: Parsed) => Job | Standalone }

const json = { json: { type: "boolean" } } as const satisfies Options;
const cloud = { cloud: { type: "boolean" } } as const satisfies Options;
// Picks the copy of an existing sandbox: the one in the cloud, or the one on the laptop.
const side = { ...cloud, local: { type: "boolean" } } as const satisfies Options;
const createFlags = {
  ...cloud, name: { type: "string" }, base: { type: "string" }, kit: { type: "string", multiple: true }, repo: { type: "string" },
  ref: { type: "string" }, upload: { type: "string" }, cpus: { type: "string" }, memory: { type: "string" }, ttl: { type: "string" },
  "on-timeout": { type: "string" }, secret: { type: "string", multiple: true }, restricted: { type: "boolean" },
  allow: { type: "string", multiple: true }, arch: { type: "string" },
} as const satisfies Options;

const str = (v: Values, k: string): string | undefined => (typeof v[k] === "string" ? (v[k] as string) : undefined);
const flag = (v: Values, k: string): boolean => v[k] === true;
const many = (v: Values, k: string): string[] | undefined => (Array.isArray(v[k]) ? (v[k] as string[]) : undefined);
// Neither flag leaves the choice to ds9.get.
function where(v: Values): Where | undefined {
  if (flag(v, "cloud") && flag(v, "local")) throw new UsageError("give --cloud or --local, not both");
  return flag(v, "cloud") ? "cloud" : flag(v, "local") ? "local" : undefined;
}
// The flag that names a copy, for a command to print.
export const sideFlag = (w: Where): string => (w === "cloud" ? "--cloud" : "--local");

function number(v: Values, k: string): number | undefined {
  const text = str(v, k);
  if (text === undefined) return undefined;
  const n = Number(text);
  if (text.trim() === "" || !Number.isFinite(n) || n <= 0) throw new UsageError(`--${k} takes a number above 0, not "${text}"`);
  return n;
}
function oneOf<T extends string>(v: Values, k: string, allowed: readonly T[]): T | undefined {
  const text = str(v, k);
  if (text === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(text)) throw new UsageError(`--${k} is one of ${allowed.join(", ")}, not "${text}"`);
  return text as T;
}
function box(p: Parsed): string {
  const name = p.positionals[0];
  if (name === undefined || p.positionals.length > 1) throw new UsageError("give a sandbox name");
  return name;
}
function command(p: Parsed): string[] {
  if (p.rest === undefined || p.rest.length === 0) throw new UsageError("give a command after --");
  return p.rest;
}

// --kit values, with a ./ or ../ folder resolved against the folder ds9 runs in, as sbx would: the library then gets the
// folder sbx builds, and can tell it from a project file's ./ kit. A reference or an absolute path is passed as written.
function kitFlags(p: Parsed): string[] | undefined {
  return many(p.values, "kit")?.map(k => k.startsWith("./") || k.startsWith("../") ? resolve(p.io.cwd, k) : k);
}

// A flag that isn't given leaves its option out.
function createOptions(p: Parsed): CreateOptions {
  const v = p.values;
  const o: CreateOptions = { where: flag(v, "cloud") ? "cloud" : "local" };
  const name = str(v, "name"); if (name !== undefined) o.name = name;
  const base = str(v, "base"); if (base !== undefined) o.base = base;
  const kits = kitFlags(p); if (kits !== undefined) o.kits = kits;
  const repo = str(v, "repo"); if (repo !== undefined) o.repo = repo;
  const ref = str(v, "ref"); if (ref !== undefined) o.ref = ref;
  const upload = str(v, "upload"); if (upload !== undefined) o.upload = resolve(p.io.cwd, upload);
  const cpus = number(v, "cpus");
  const memoryGb = number(v, "memory");
  if (cpus !== undefined || memoryGb !== undefined) {
    o.size = {};
    if (cpus !== undefined) o.size.cpus = cpus;
    if (memoryGb !== undefined) o.size.memoryGb = memoryGb;
  }
  const ttl = str(v, "ttl"); if (ttl !== undefined) o.ttl = ttl;
  const onTimeout = oneOf(v, "on-timeout", ["stop", "delete"]); if (onTimeout !== undefined) o.onTimeout = onTimeout;
  const secrets = many(v, "secret"); if (secrets !== undefined) o.secrets = secrets;
  if (flag(v, "restricted")) o.network = "restricted";
  const layers = [...(flag(v, "tailnet") ? ["tailnet"] : []), ...(flag(v, "t3") ? ["t3"] : [])];
  if (layers.length > 0) o.layers = layers;
  const allow = many(v, "allow"); if (allow !== undefined) o.allow = allow;
  const arch = oneOf(v, "arch", ["arm64", "amd64"]); if (arch !== undefined) o.arch = arch;
  if (p.io.signal !== undefined) o.signal = p.io.signal;
  return o;
}

// Is this folder, or one above it, a Git checkout?
function inCheckout(dir: string): boolean {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return true;
    if (dirname(d) === d) return false;
  }
}

const out = (io: Io, v: Values, data: unknown, text: string): void => io.stdout(flag(v, "json") ? JSON.stringify(data) + "\n" : text);
const warn = (io: Io, v: Values, warnings: string[]): void => {
  if (!flag(v, "json")) for (const w of warnings) io.stderr(warningLine(w));
};

// What a command wrote to stderr, then our own lines after it.
function report(io: Io, v: Values, stderr: string, lines: string[]): void {
  if (flag(v, "json")) return;
  if (stderr !== "") io.stderr(stderr);
  if (lines.length > 0) io.stderr(lineBreak(stderr) + lines.join(""));
}

// The laptop's T3 CLI, from the environment and the home folder.
const t3Of = (io: Io): T3 => new T3(io.runner ?? spawnRunner, t3Cli(io.env, io.home ?? homedir()));

const create: Command = {
  options: { ...createFlags, tailnet: { type: "boolean" }, t3: { type: "boolean" }, ...json },
  plan: p => {
    if (p.positionals.length > 0) throw new UsageError("create takes no arguments: name the sandbox with --name");
    const options = createOptions(p);
    const t3 = flag(p.values, "t3");
    return async ds9 => {
      // A laptop with no T3 CLI is refused before anything is made.
      if (t3) {
        const t = t3Of(p.io);
        if (!t.installed()) throw new Ds9Error("create", NO_T3_CLI(t.cli));
      }
      const b = await ds9.create(options);
      const { name, where, network } = b.info;
      let url: string | undefined;
      // What a T3 thread names the sandbox by to start a thread there (delegate_task's target). Only in --json, which
      // is where a caller reads them. The environment id is the one the layer's link found. No project: no checkout.
      let ids: { environmentId?: string; projectId?: string } = {};
      if (t3) {
        try { url = await workerUrl(p.io.runner ?? spawnRunner, name); } catch (e) {
          throw new Ds9Error("t3", `${name} was created, but its T3 address is not known: ${e instanceof Error ? e.message : String(e)}`, { leftBehind: [name] });
        }
        if (flag(p.values, "json")) {
          const environmentId = b.t3Environment;
          if (environmentId === undefined) b.warnings.push(`the T3 environment id of ${name} is not known. Run ds9 link ${name} --json to get it`);
          const projectId = await projectOf(b);
          ids = { ...(environmentId === undefined ? {} : { environmentId }), ...(projectId === undefined ? {} : { projectId }) };
        }
      }
      out(p.io, p.values, { name, where, ...(network === undefined ? {} : { network }), warnings: b.warnings, ...(url === undefined ? {} : { url }), ...ids },
        `${name}  ${where}  ${network ?? "-"}\n` + (url === undefined ? "" : `T3: ${url}\n`));
      warn(p.io, p.values, b.warnings);
      return 0;
    };
  },
};

const kit: Command = {
  options: { kit: { type: "string", multiple: true }, tailnet: { type: "boolean" }, t3: { type: "boolean" }, name: { type: "string" },
    cpus: { type: "string" }, memory: { type: "string" }, push: { type: "boolean" }, ...json },
  plan: p => {
    if (p.positionals.length !== 1 || p.positionals[0] !== "build") throw new UsageError("give a kit command: ds9 kit build --push");
    if (!flag(p.values, "push")) throw new UsageError("kit build needs --push: a create on the laptop builds its kits itself");
    const v = p.values;
    const options: BuildOptions = {};
    const kits = kitFlags(p); if (kits !== undefined) options.kits = kits;
    const layers = [...(flag(v, "tailnet") ? ["tailnet"] : []), ...(flag(v, "t3") ? ["t3"] : [])];
    if (layers.length > 0) options.layers = layers;
    const name = str(v, "name"); if (name !== undefined) options.name = name;
    const cpus = number(v, "cpus"); if (cpus !== undefined) options.cpus = cpus;
    const memoryGb = number(v, "memory"); if (memoryGb !== undefined) options.memoryGb = memoryGb;
    if (p.io.signal !== undefined) options.signal = p.io.signal;
    return async ds9 => {
      const built = await ds9.buildKits(options);
      out(p.io, v, { template: built.template, kits: built.kits, warnings: built.warnings }, `${built.template}\n`);
      warn(p.io, v, built.warnings);
      return 0;
    };
  },
};

const run: Command = {
  options: { ...createFlags, keep: { type: "boolean" }, cwd: { type: "string" }, timeout: { type: "string" }, "no-upload": { type: "boolean" }, ...json },
  plan: p => {
    if (p.positionals.length > 0) throw new UsageError("run takes no arguments before --");
    const cmd = command(p);
    const options: RunOptions = { ...createOptions(p), command: cmd };
    if (options.repo === undefined && options.upload === undefined && !flag(p.values, "no-upload") && inCheckout(p.io.cwd)) options.upload = p.io.cwd;
    const cwd = str(p.values, "cwd"); if (cwd !== undefined) options.cwd = cwd;
    const timeout = str(p.values, "timeout"); if (timeout !== undefined) options.timeoutMs = parseDuration(timeout);
    if (flag(p.values, "keep")) options.keep = true;
    return async ds9 => {
      const o = await ds9.run(options);
      if (flag(p.values, "json")) { p.io.stdout(JSON.stringify(o) + "\n"); return o.exitCode; }
      p.io.stdout(o.stdout);
      report(p.io, p.values, o.stderr, [
        ...o.blocked.map(e => refusedLine(e, o.box, o.kept, options.where)),
        ...(o.truncated === true ? [warningLine(TRUNCATED)] : []),
        ...o.warnings.map(warningLine),
      ]);
      return o.exitCode;
    };
  },
};

const logsCommand = (name: string, run: string, w: Where): string => `ds9 logs ${name} ${run} ${sideFlag(w)}`;

const exec: Command = {
  options: { ...side, cwd: { type: "string" }, timeout: { type: "string" }, detach: { type: "boolean" }, ...json },
  plan: p => {
    const name = box(p);
    const cmd = command(p);
    const w = where(p.values);
    if (flag(p.values, "detach")) {
      if (str(p.values, "timeout") !== undefined) throw new UsageError("--timeout is for a command ds9 waits for");
      const cwd = str(p.values, "cwd");
      return async ds9 => {
        const b = await ds9.get(name, w);
        const proc = await b.start(cmd, cwd === undefined ? {} : { cwd });
        const at = b.info.where;
        out(p.io, p.values, { run: proc.id, box: name, where: at }, `Started ${proc.id} in ${name}. Read it: ${logsCommand(name, proc.id, at)}\n`);
        warn(p.io, p.values, b.warnings);
        return 0;
      };
    }
    const options: ExecOptions = {};
    const cwd = str(p.values, "cwd"); if (cwd !== undefined) options.cwd = cwd;
    const timeout = str(p.values, "timeout"); if (timeout !== undefined) options.timeoutMs = parseDuration(timeout);
    return async ds9 => {
      const b = await ds9.get(name, w);
      // As in ds9.run: a log that can't be read counts as empty, and says so once.
      let logFailed = false;
      const blockedNow = async (): Promise<NetworkEntry[]> => {
        try { return await b.network.blocked(); } catch { logFailed = true; return []; }
      };
      const before = await blockedNow();
      const r = await b.exec(cmd, options);
      const blocked = newlyBlocked(before, await blockedNow());
      const warnings = [...b.warnings, ...(logFailed ? [`couldn't read ${name}'s network log, so the refused hosts may be missing`] : [])];
      if (flag(p.values, "json")) {
        p.io.stdout(JSON.stringify({ exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, blocked, ...(warnings.length > 0 ? { warnings } : {}) }) + "\n");
        return r.exitCode;
      }
      p.io.stdout(r.stdout);
      report(p.io, p.values, r.stderr, [
        ...blocked.map(e => refusedLine(e, name, true, b.info.where)),
        ...(r.truncated === true ? [warningLine(TRUNCATED)] : []),
      ]);
      warn(p.io, p.values, warnings);
      return r.exitCode;
    };
  },
};

const ls: Command = {
  options: json,
  plan: p => {
    if (p.positionals.length > 0) throw new UsageError("ls takes no arguments");
    return async ds9 => {
      const { boxes, warnings } = await ds9.list();
      out(p.io, p.values, { boxes, warnings }, boxes.length === 0 ? "No sandboxes.\n" : boxTable(boxes, (p.io.now ?? (() => new Date()))()));
      warn(p.io, p.values, warnings);
      return 0;
    };
  },
};

// `w` is the flag given: undefined when ds9.get chose the copy.
function lifecycle(act: (b: Box, w: Where | undefined) => Promise<string[]>): Command {
  return {
    options: { ...side, ...json },
    plan: p => {
      const name = box(p);
      const w = where(p.values);
      return async ds9 => {
        const b = await ds9.get(name, w);
        const warnings = await act(b, w);
        // The box's own record is from before the change, so the status is what the change makes it.
        const status = act === stopIt ? "stopped" : "running";
        out(p.io, p.values, { name, where: b.info.where, status, ...(warnings.length > 0 ? { warnings } : {}) }, `${name}  ${status}\n`);
        warn(p.io, p.values, [...b.warnings, ...warnings]);
        return 0;
      };
    },
  };
}
const stopIt = async (b: Box): Promise<string[]> => { await b.stop(); return []; };
const stop = lifecycle(stopIt);
// With --local the person named the laptop copy, so a cloud copy of its name is no refusal.
const start = lifecycle((b, w) => b.resume(w === "local" ? { chosen: true } : {}));

const rm: Command = {
  options: { ...side, force: { type: "boolean" }, ...json },
  plan: p => {
    const name = box(p);
    const w = where(p.values);
    return async ds9 => {
      const b = await ds9.get(name, w);
      const report = await b.remove({ force: flag(p.values, "force") });
      out(p.io, p.values, report, removed(report));
      warn(p.io, p.values, [...b.warnings, ...(report.warnings ?? [])]);
      return 0;
    };
  },
};

const net: Command = {
  options: { ...side, restart: { type: "boolean" }, dir: { type: "string" }, ...json },
  plan: p => {
    const [sub, ...args] = p.positionals;
    const w = where(p.values);
    if (sub === "allow") {
      const [name, ...hosts] = args;
      if (name === undefined || hosts.length === 0) throw new UsageError("give a sandbox name and at least one host");
      return async ds9 => {
        const b = await ds9.get(name, w);
        await b.network.allow(hosts, flag(p.values, "restart") ? { restart: true } : undefined);
        out(p.io, p.values, { name, allowed: hosts }, hosts.map(h => `Allowed ${h}\n`).join(""));
        warn(p.io, p.values, b.warnings);
        return 0;
      };
    }
    if (sub === "save") {
      const name = args[0];
      if (name === undefined || args.length > 1) throw new UsageError("give a sandbox name");
      const dir = resolve(p.io.cwd, str(p.values, "dir") ?? ".");
      return async ds9 => {
        const b = await ds9.get(name, w);
        const { added } = await ds9.saveNetwork(b, dir);
        out(p.io, p.values, { added }, added.map(h => `Added ${h}\n`).join("") + "Wrote .ds9/sandbox.json (network: restricted). Commit it.\n");
        warn(p.io, p.values, b.warnings);
        return 0;
      };
    }
    if (sub === undefined || args.length > 0) throw new UsageError("give a sandbox name");
    return async ds9 => {
      const b = await ds9.get(sub, w);
      const reached = await b.network.reached();
      const blocked = await b.network.blocked();
      out(p.io, p.values, { reached, blocked }, entryList("REACHED", reached) + entryList("REFUSED", blocked));
      warn(p.io, p.values, b.warnings);
      return 0;
    };
  },
};

export const PROMPT_AFTER = 'ds9 agent <box> [flags] -- "<prompt>"';
// How to get the Claude sign-in an agent run lacked. A cloud sandbox gets sbx's cloud sign-in when it is made.
const SIGN_IN = (w: Where): string => w === "cloud"
  ? "Sign in: ds9 claude login --cloud, then make the sandbox again: a cloud sandbox gets sbx's sign-in when it is made"
  : "Sign in: ds9 claude login";
// ds9 claude store stores the token, the fallback for sbx's own sign-in.
const NO_TOKEN = "no Claude token: ds9 claude store stores the one in CLAUDE_CODE_OAUTH_TOKEN or the keychain item ds9-claude-token. "
  + "Cloud sandboxes can use sbx's own Claude sign-in instead: ds9 claude login --cloud";
const USES_SBX = "this run uses sbx's stored Claude sign-in";
// Flags only the form that starts a run takes.
const STARTING = ["model", "effort", "resume", "permission-mode", "cwd", "ttl", "detach"] as const;
const STRING_FLAGS = ["model", "effort", "resume", "permission-mode", "cwd", "ttl"] as const;

// Whether the command to follow a run names the sandbox on the laptop or in the cloud.
const attachCommand = (name: string, run: string, w: Where): string => `ds9 agent attach ${name} ${run} ${sideFlag(w)}`;

// Reads the hosts a sandbox has refused. A log that can't be read counts as empty, and says so once.
function blockedWatcher(b: Box): { read: () => Promise<NetworkEntry[]>; failed: () => boolean } {
  let failed = false;
  return {
    read: async () => { try { return await b.network.blocked(); } catch { failed = true; return []; } },
    failed: () => failed,
  };
}

// The text of an assistant message, and the tools it uses, in order.
function* blocks(m: AgentMessage): Iterable<{ text: string } | { tool: string }> {
  const content = (m.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return;
  for (const c of content as { type?: unknown; text?: unknown; name?: unknown }[]) {
    if (c.type === "text" && typeof c.text === "string") yield { text: c.text };
    else if (c.type === "tool_use" && typeof c.name === "string") yield { tool: c.name };
  }
}

// Follows a run to its end (its start warnings are already on stderr, or go in the JSON here): the text on stdout, the tools on stderr, then the session, the refused hosts and the error.
async function follow(p: Parsed, b: Box, run: AgentRun, before: NetworkEntry[], watch: ReturnType<typeof blockedWatcher>): Promise<number> {
  const quiet = flag(p.values, "json");
  const name = b.info.name;
  let named = false;
  const signal = p.io.signal;
  for await (const m of run.messages(signal === undefined ? {} : { signal })) {
    if (quiet) continue;
    if (!named && typeof m.model === "string") { named = true; p.io.stderr(`ds9: model ${m.model}\n`); }
    if (m.type !== "assistant") continue;
    for (const part of blocks(m)) {
      if ("text" in part) p.io.stdout(part.text + "\n");
      else p.io.stderr(`ds9: tool ${part.tool}\n`);
    }
  }
  if (signal?.aborted === true) {
    const why = `detached. ${run.id} is still running in ${name}: ${attachCommand(name, run.id, b.info.where)}`;
    if (quiet) p.io.stdout(errorJson(new Ds9Error("interrupted", why)));
    else p.io.stderr(`ds9: ${why}\n`);
    return 130;
  }
  const status = await run.status();
  const blocked = newlyBlocked(before, await watch.read());
  const warnings = watch.failed() ? [`couldn't read ${name}'s network log, so the refused hosts may be missing`] : [];
  const isError = status.isError === true;
  if (quiet) {
    const { run: id, state, exitCode, sessionId, result, error } = status;
    p.io.stdout(JSON.stringify({
      run: id, box: name, where: b.info.where, ...signInField(run), state,
      ...(exitCode === undefined ? {} : { exitCode }), ...(sessionId === undefined ? {} : { sessionId }),
      ...(result === undefined ? {} : { result }), isError, ...(error === undefined ? {} : { error }),
      blocked, ...(run.warnings.length + warnings.length > 0 ? { warnings: [...run.warnings, ...warnings] } : {}),
    }) + "\n");
    return isError ? 1 : 0;
  }
  if (status.sessionId !== undefined) p.io.stderr(`ds9: session ${status.sessionId}\n`);
  for (const e of blocked) p.io.stderr(refusedLine(e, name, true, b.info.where));
  for (const w of warnings) p.io.stderr(warningLine(w));
  if (isError && status.error !== undefined) p.io.stderr(`ds9 agent: ${status.error}\n`);
  return isError ? 1 : 0;
}

// Which Claude sign-in a run uses, for --json: known for a run this command started.
const signInField = (run: AgentRun): { signIn?: "sbx" | "token" } => (run.signIn === undefined ? {} : { signIn: run.signIn });

// The model is --model, else DS9_AGENT_MODEL when it is not empty, else none.
function agentOptions(p: Parsed, prompt: string): Omit<AgentOptions, "token"> {
  const v = p.values;
  const o: Omit<AgentOptions, "token"> = { prompt };
  const model = str(v, "model") ?? (p.io.env.DS9_AGENT_MODEL === "" ? undefined : p.io.env.DS9_AGENT_MODEL);
  if (model !== undefined) o.model = model;
  const effort = str(v, "effort"); if (effort !== undefined) o.effort = effort;
  const resume = str(v, "resume"); if (resume !== undefined) o.resume = resume;
  const mode = str(v, "permission-mode"); if (mode !== undefined) o.permissionMode = mode;
  const cwd = str(v, "cwd"); if (cwd !== undefined) o.cwd = cwd;
  const ttl = str(v, "ttl"); if (ttl !== undefined) o.ttl = ttl;
  return o;
}

const agent: Command = {
  options: {
    ...side, ...json, detach: { type: "boolean" },
    model: { type: "string" }, effort: { type: "string" }, resume: { type: "string" }, "permission-mode": { type: "string" },
    cwd: { type: "string" }, ttl: { type: "string" },
  },
  plan: p => {
    const [first, ...args] = p.positionals;
    for (const k of STRING_FLAGS) if (str(p.values, k) === "") throw new UsageError(`--${k} is empty: give it a value or leave it out`);
    const w = where(p.values);
    if (first === "status" || first === "attach") {
      if (p.rest !== undefined) throw new UsageError(`agent ${first} takes no --`);
      const used = STARTING.find(k => p.values[k] !== undefined);
      if (used !== undefined) throw new UsageError(`--${used} is for starting a run, not for ${first}`);
      const [name, id, ...extra] = args;
      if (name === undefined || extra.length > 0) throw new UsageError(`give a sandbox name, and at most one run: ds9 agent ${first} <box> [run]`);
      return async ds9 => {
        const b = await ds9.get(name, w);
        const run = await b.agentRun(id);
        if (first === "attach") {
          const watch = blockedWatcher(b);
          return follow(p, b, run, await watch.read(), watch);
        }
        const s = await run.status();
        const exit = s.state === "exited" && s.exitCode !== undefined ? ` (exit ${s.exitCode})` : "";
        const result = s.result === undefined ? "" : s.result + (s.result.endsWith("\n") ? "" : "\n");
        out(p.io, p.values, s, `${s.run}  ${s.state}${exit}  session ${s.sessionId ?? "-"}\n${result}`);
        warn(p.io, p.values, b.warnings);
        return 0;
      };
    }
    // A prompt that starts with "-" goes after --, since the parser would take it for a flag.
    if (p.rest !== undefined && args.length > 0) throw new UsageError("give the prompt before -- or after it, not both");
    if (p.rest !== undefined && p.rest.length !== 1) throw new UsageError(`give one prompt after --, in quotes: ${PROMPT_AFTER}`);
    const prompt = p.rest === undefined ? args[0] : p.rest[0];
    if (first === undefined || prompt === undefined || args.length > 1) throw new UsageError(`give a sandbox name and one prompt: ds9 agent <box> "<prompt>"`);
    const options = agentOptions(p, prompt);
    const detach = flag(p.values, "detach");
    return async ds9 => {
      // With no token the library decides: a sign-in sbx stores needs none.
      const token = await claudeToken(p.io.env, p.io.runner ?? spawnRunner);
      const b = await ds9.get(first, w);
      const watch = blockedWatcher(b);
      const before = detach ? [] : await watch.read();
      let run: AgentRun;
      try { run = await b.agent({ ...options, ...(token === undefined ? {} : { token }) }); } catch (e) {
        if (e instanceof NoClaudeToken) throw new Ds9Error("agent", `${e.message}. ${SIGN_IN(b.info.where)}`);
        throw e;
      }
      if (run.signIn === "sbx" && !flag(p.values, "json")) p.io.stderr(`ds9: ${USES_SBX}\n`);
      warn(p.io, p.values, run.warnings);
      if (detach) {
        const at = b.info.where;
        out(p.io, p.values, { run: run.id, box: first, where: at, ...signInField(run), ...(run.warnings.length > 0 ? { warnings: run.warnings } : {}) },
          `Started ${run.id} in ${first}. Follow it: ${attachCommand(first, run.id, at)}\n`);
        return 0;
      }
      return follow(p, b, run, before, watch);
    };
  },
};

// The sandbox name and the run: ds9 <command> <box> <run>.
function boxAndRun(p: Parsed, form: string): [string, string] {
  const [name, run, ...extra] = p.positionals;
  if (name === undefined || run === undefined || extra.length > 0) throw new UsageError(`give a sandbox name and a run: ds9 ${form}`);
  return [name, run];
}

const runs: Command = {
  options: { ...side, ...json },
  plan: p => {
    const name = box(p);
    const w = where(p.values);
    return async ds9 => {
      const b = await ds9.get(name, w);
      const list = [];
      for (const info of await b.processes()) {
        const s = await (await b.process(info.id)).state();
        list.push({
          run: info.id, kind: info.kind, state: s.state, ...(s.state === "exited" ? { exitCode: s.exitCode } : {}),
          startedAt: info.startedAt, argv: info.argv, ...(info.label === undefined ? {} : { label: info.label }),
        });
      }
      out(p.io, p.values, { runs: list }, list.length === 0 ? `No runs in ${name}.\n` : runTable(list));
      warn(p.io, p.values, b.warnings);
      return 0;
    };
  },
};

const logs: Command = {
  options: { ...side, ...json, stderr: { type: "boolean" }, follow: { type: "boolean" } },
  plan: p => {
    const [name, id] = boxAndRun(p, "logs <box> <run>");
    const w = where(p.values);
    const stream = flag(p.values, "stderr") ? "stderr" : "stdout";
    const follow = flag(p.values, "follow");
    const quiet = flag(p.values, "json");
    return async ds9 => {
      const b = await ds9.get(name, w);
      const proc = await b.process(id);
      const at = b.info.where;
      const kept: Uint8Array[] = [];
      const write = (data: Uint8Array): void => {
        if (quiet) kept.push(data);
        else if (p.io.stdoutBytes !== undefined) p.io.stdoutBytes(data);
        else p.io.stdout(new TextDecoder().decode(data));
      };
      const signal = p.io.signal;
      if (follow) {
        for await (const data of proc.follow({ stream, ...(signal === undefined ? {} : { signal }) })) write(data);
        if (signal?.aborted === true) {
          const why = `stopped following. ${id} is still running in ${name}: ds9 logs ${name} ${id} --follow ${sideFlag(at)}`;
          if (quiet) p.io.stdout(errorJson(new Ds9Error("interrupted", why)));
          else p.io.stderr(`ds9: ${why}\n`);
          return 130;
        }
      } else {
        for (let from = 0; ;) {
          const page = await proc.output({ stream, from });
          if (page.data.length > 0) write(page.data);
          if (page.end || page.data.length === 0) break;
          from = page.next;
        }
      }
      if (quiet) {
        const s = await proc.state();
        const all = new Uint8Array(kept.reduce((n, d) => n + d.length, 0));
        let at0 = 0;
        for (const d of kept) { all.set(d, at0); at0 += d.length; }
        p.io.stdout(JSON.stringify({
          run: id, box: name, where: at, stream, state: s.state, ...(s.state === "exited" ? { exitCode: s.exitCode } : {}),
          output: new TextDecoder().decode(all),
        }) + "\n");
      }
      warn(p.io, p.values, b.warnings);
      return 0;
    };
  },
};

const SIGNALS = ["TERM", "KILL", "INT", "HUP"] as const satisfies readonly Signal[];

const kill: Command = {
  options: { ...side, ...json, signal: { type: "string" } },
  plan: p => {
    const [name, id] = boxAndRun(p, "kill <box> <run>");
    const w = where(p.values);
    const sig = oneOf(p.values, "signal", SIGNALS) ?? "TERM";
    return async ds9 => {
      const b = await ds9.get(name, w);
      const proc: Proc = await b.process(id);
      await proc.signal(sig);
      out(p.io, p.values, { run: id, box: name, where: b.info.where, signal: sig }, `Sent ${sig} to ${id} in ${name}.\n`);
      warn(p.io, p.values, b.warnings);
      return 0;
    };
  },
};

// The sandbox is on the other side from --to.
const move: Command = {
  options: { to: { type: "string" }, ttl: { type: "string" }, "no-backup": { type: "boolean" }, ...json },
  plan: p => {
    const name = box(p);
    const to = oneOf(p.values, "to", ["cloud", "local"] as const);
    if (to === undefined) throw new UsageError("give where to move it: --to cloud or --to local");
    const ttl = str(p.values, "ttl");
    if (ttl !== undefined && to === "local") throw new UsageError("--ttl is for a move to the cloud");
    return async ds9 => {
      const b = await ds9.get(name, to === "cloud" ? "local" : "cloud");
      const { report } = await b.move({ to, ...(ttl === undefined ? {} : { ttl }), ...(flag(p.values, "no-backup") ? { backup: false } : {}) });
      out(p.io, p.values, report, moved(report));
      if (!flag(p.values, "json")) for (const r of report.interrupted) p.io.stderr(stoppedLine(report, r));
      warn(p.io, p.values, report.warnings);
      return 0;
    };
  },
};

// ds9 sweep install and uninstall: the hourly launchd job. It needs only the runner, the environment and the user.
async function sweepJob(p: Parsed, verb: "install" | "uninstall", dryRun: boolean): Promise<number> {
  const { io } = p;
  if ((io.platform ?? process.platform) !== "darwin") throw new Ds9Error(verb, "the sweep job is a macOS launchd job");
  const runner = io.runner ?? spawnRunner;
  const home = io.home ?? homedir();
  const uid = io.uid ?? process.getuid!();
  const opts = dryRun ? { dryRun } : {};
  const job = verb === "install"
    ? await installSweep({ runner, home, uid, program: io.program ?? fileURLToPath(new URL("../../bin/ds9", import.meta.url)), env: io.env }, opts)
    : await uninstallSweep({ runner, home, uid }, opts);
  out(io, p.values, job, sweepJobText(verb, job, dryRun));
  return 0;
}

const sweep: Command = {
  options: { "dry-run": { type: "boolean" }, ...json },
  plan: p => {
    const dryRun = flag(p.values, "dry-run");
    const [verb, ...extra] = p.positionals;
    if (verb === "install" || verb === "uninstall") {
      if (extra.length > 0) throw new UsageError(`sweep ${verb} takes no arguments`);
      return { standalone: () => sweepJob(p, verb, dryRun) };
    }
    if (p.positionals.length > 0) throw new UsageError("sweep takes no arguments");
    return async ds9 => {
      const result = await ds9.sweep(dryRun ? { dryRun } : {});
      out(p.io, p.values, result, sweepText(result, dryRun));
      return 0;
    };
  },
};

// ds9 version (and --version): the version of this program. It builds no Ds9.
const version: Command = {
  options: json,
  plan: p => {
    if (p.positionals.length > 0) throw new UsageError("version takes no arguments");
    return {
      standalone: async () => {
        const v = ds9Version();
        out(p.io, p.values, { version: v }, `ds9 ${v}\n`);
        return 0;
      },
    };
  },
};

// Serves a port of a sandbox on the tailnet over HTTPS. On a T3 sandbox that takes 443 from ds9 pair --https, which says so.
const serve: Command = {
  options: { ...side, ...json },
  plan: p => {
    const [name, text, ...extra] = p.positionals;
    if (name === undefined || text === undefined || extra.length > 0) throw new UsageError("give a sandbox name and a port: ds9 serve <box> <port>");
    const port = /^[0-9]+$/.test(text) ? Number(text) : NaN;
    if (!(port >= 1 && port <= 65535)) throw new UsageError(`the port is a whole number from 1 to 65535, not "${text}"`);
    const w = where(p.values);
    return async ds9 => {
      const b = await ds9.get(name, w);
      const url = await serveIt(b, port);
      const warnings = [...b.warnings];
      if (port !== T3_PORT && await hasT3(b).catch(() => false)) {
        warnings.push(`${name} runs T3, and ds9 pair --https needs 443 for it: pair --https refuses while 443 serves port ${port}. Give 443 back to T3 with: ds9 serve ${name} ${T3_PORT}`);
      }
      out(p.io, p.values, { name, port, url, ...(warnings.length > 0 ? { warnings } : {}) }, `${url}\n`);
      warn(p.io, p.values, warnings);
      return 0;
    };
  },
};


// Whether sbx stores a Claude sign-in on the laptop: then laptop T3 threads use it, and need no token.
const sbxCheck = (p: Parsed): { sbxSignIn: () => Promise<boolean | undefined> } => ({ sbxSignIn: () => hasSbxSignIn(p.io.runner ?? spawnRunner) });

// Links a sandbox's T3 server to the T3 Code on the laptop.
const linkCommand: Command = {
  options: { ...side, ...json },
  plan: p => {
    const name = box(p);
    const w = where(p.values);
    return async ds9 => {
      const t3 = t3Of(p.io);
      if (!t3.installed()) throw new Ds9Error("link", NO_T3_CLI(t3.cli));
      const b = await ds9.get(name, w);
      const runner = p.io.runner ?? spawnRunner;
      // A laptop T3 server that lost the Claude token in a restart DS9 didn't do gets it back before the link.
      const warnings = [...b.warnings];
      if (b.info.where === "local" && await hasT3(b).catch(() => false)) {
        warnings.push(...await giveServerToken(b, { claudeToken: () => claudeToken(p.io.env, runner), sbxSignIn: () => hasSbxSignIn(runner) }));
      }
      const result = await linkIt({ t3, runner }, b);
      // With the environment id, what a T3 thread needs to start a thread in the sandbox. None when it has no checkout.
      const projectId = flag(p.values, "json") ? await projectOf(b) : undefined;
      out(p.io, p.values, { ...result, ...(projectId === undefined ? {} : { projectId }), ...(warnings.length > 0 ? { warnings } : {}) },
        `Linked ${result.name} to T3 as ${result.environmentId}.\n`);
      warn(p.io, p.values, warnings);
      return 0;
    };
  },
};

// Mints a single-use pairing URL for a phone or other device, over plain http unless --https asks for the certificate
// route (for iOS, which is unchecked over http). The token is in the result and nowhere else.
const pairCommand: Command = {
  options: { ...side, device: { type: "string" }, https: { type: "boolean" }, ...json },
  plan: p => {
    const name = box(p);
    const w = where(p.values);
    const device = str(p.values, "device") ?? "phone";
    try { checkDevice(device); } catch (e) { throw new UsageError(e instanceof Error ? e.message : String(e)); }
    return async ds9 => {
      const b = await ds9.get(name, w);
      const { url, appLink } = await pairIt({ runner: p.io.runner ?? spawnRunner }, b, device, flag(p.values, "https") ? "https" : "http");
      // Pairing changes nothing in the server: a laptop server without the Claude token is only a warning.
      const warnings = [...b.warnings, ...await checkServerToken(b, sbxCheck(p))];
      const matrix = encode(new TextEncoder().encode(url));
      out(p.io, p.values, { url, appLink, qr: render(matrix, false), ...(warnings.length > 0 ? { warnings } : {}) },
        `Pairing URL (single use, expires in 10 minutes):\n  ${url}\n\nApp link:\n  ${appLink}\n\n${render(matrix, p.io.isTTY === true)}\n`);
      warn(p.io, p.values, warnings);
      return 0;
    };
  },
};

// A T3 thread in the sandbox, from a plain terminal. A T3 thread on the laptop starts one with delegate_task instead.
export const THREAD_PROMPT_AFTER = 'ds9 thread <box> [flags] -- "<prompt>"';
const threadStatusCommand = (name: string, thread: string, w: Where): string => `ds9 thread status ${name} ${thread} ${sideFlag(w)}`;
function threadText(name: string, r: { thread: string; status?: string; link?: string; reply?: string }, started: boolean, w: Where): string {
  const head = started && r.status === undefined ? `Started thread ${r.thread} in ${name}.\n` : `Thread ${r.thread} in ${name}: ${r.status ?? "sent"}.\n`;
  const open = r.link === undefined ? "" : `Open it: ${r.link}\n`;
  const read = r.status === undefined ? `Read it: ${threadStatusCommand(name, r.thread, w)}\n` : "";
  return head + open + read + (r.reply === undefined ? "" : `\n${r.reply}\n`);
}
// The one message: the last positional, or the one argument after --, never both.
function oneMessage(positionals: string[], rest: string[] | undefined): string | undefined {
  if (rest === undefined) return positionals.length === 1 ? positionals[0] : undefined;
  return positionals.length === 0 && rest.length === 1 ? rest[0] : undefined;
}
const thread: Command = {
  options: { ...side, model: { type: "string" }, effort: { type: "string" }, title: { type: "string" }, wait: { type: "boolean" }, ...json },
  plan: p => {
    const [first, ...args] = p.positionals;
    const v = p.values;
    const w = where(v);
    if (first === "status" || first === "send") {
      if (p.rest !== undefined && first === "status") throw new UsageError("thread status takes no --");
      const [name, id, ...more] = args;
      const message = first === "send" ? oneMessage(more, p.rest) : undefined;
      if (name === undefined || id === undefined || (first === "status" ? more.length > 0 : message === undefined)) {
        throw new UsageError(first === "status" ? "give a sandbox name and a thread: ds9 thread status <box> <thread>" : 'give a sandbox name, a thread and one message: ds9 thread send <box> <thread> "<message>"');
      }
      for (const k of ["model", "effort", "title", ...(first === "status" ? ["wait"] : [])]) if (v[k] !== undefined) throw new UsageError(`--${k} is for ${k === "wait" ? "start or send" : "a new thread"}`);
      return async ds9 => {
        const b = await ds9.get(name, w);
        if (first === "status") {
          const s = await threadState(b, id);
          out(p.io, v, { box: name, where: b.info.where, ...s }, threadText(name, s, false, b.info.where));
          if (!flag(v, "json") && s.error !== undefined) p.io.stderr(`ds9 thread: ${s.error}\n`);
          warn(p.io, v, b.warnings);
          return 0;
        }
        const r = await sendThread(b, id, message!, { wait: flag(v, "wait") });
        return printRun(p, name, b.info.where, r, [...b.warnings, ...await checkServerToken(b, sbxCheck(p))], false);
      };
    }
    const prompt = oneMessage(args, p.rest);
    if (first === undefined || prompt === undefined) throw new UsageError('give a sandbox name and one prompt: ds9 thread <box> "<prompt>"');
    const o: ThreadStartOptions = { prompt, wait: flag(v, "wait") };
    const model = str(v, "model"); if (model !== undefined) o.model = model;
    const effort = str(v, "effort"); if (effort !== undefined) o.effort = effort;
    const title = str(v, "title"); if (title !== undefined) o.title = title;
    return async ds9 => {
      const b = await ds9.get(first, w);
      const r = await startThread(b, o);
      // The link names the sandbox's T3 environment; T3 prints it only in a read.
      const warnings = [...b.warnings];
      let link: string | undefined;
      try { link = (await threadState(b, r.thread)).link; } catch (e) {
        warnings.push(`couldn't read the link of thread ${r.thread}: ${e instanceof Error ? e.message : String(e)}`);
      }
      // A laptop T3 server that lost the Claude token starts the thread, and the thread then can't sign in, unless sbx
      // stores a Claude sign-in on the laptop.
      warnings.push(...await checkServerToken(b, sbxCheck(p)));
      return printRun(p, first, b.info.where, { ...r, ...(link === undefined ? {} : { link }) }, warnings, true);
    };
  },
};
function printRun(p: Parsed, name: string, w: Where, r: ThreadRun & { link?: string }, warnings: string[], started: boolean): number {
  const { exitCode: _, error, thread: id, ...rest } = r;
  out(p.io, p.values, { thread: id, box: name, where: w, ...rest, ...(error === undefined ? {} : { error }), ...(warnings.length > 0 ? { warnings } : {}) },
    threadText(name, r, started, w));
  if (!flag(p.values, "json") && error !== undefined) p.io.stderr(`ds9 thread: ${error}\n`);
  warn(p.io, p.values, warnings);
  // A run that failed or waits for an answer is a result, and status says which. Exit 1 is for DS9's own failures,
  // which print {"ok":false,...} with --json.
  return 0;
}

// The Claude sign-in DS9 stores in the Docker cloud account for T3 threads. See src/signin.ts.
const day = (iso: string): string => iso.slice(0, 10);
// The account's Claude sign-ins neither DS9 nor sbx stored, and what may attach them (docs/spikes.md, "The secrets a
// cloud sandbox has attached"). Empty when there are none.
const notDs9 = (others: string[]): string => others.length === 0 ? ""
  : `Not stored by DS9 or sbx: ${others.join(", ")}. DS9 never attaches one at create, but a sandbox moved to the cloud may take it (not measured). ds9 agent won't run in a sandbox that has it attached.\n`;
// What laptop sandboxes sign in to Claude with.
function laptopLine(l: { way: "sbx" | "environment"; names: string[]; error?: string }): string {
  if (l.way === "sbx") return `Laptop: sandboxes use sbx's stored Claude sign-in (${l.names.join(", ")}). DS9 passes them no token.`;
  return `Laptop: agent runs and T3 threads get the token. ${l.error === undefined ? "sbx has no stored Claude sign-in: ds9 claude login signs it in." : `DS9 couldn't check sbx for a stored Claude sign-in (${l.error}).`}`;
}
const claude: Command = {
  options: { ...json, ...cloud },
  plan: p => {
    const [sub, ...extra] = p.positionals;
    if (sub !== "login" && sub !== "store" && sub !== "status" && sub !== "rm") throw new UsageError("give a claude command: ds9 claude login|store|status|rm");
    if (extra.length > 0) throw new UsageError(`claude ${sub} takes no arguments`);
    if (sub === "login") return loginJob(p);
    if (flag(p.values, "cloud")) throw new UsageError(`claude ${sub} takes no --cloud`);
    const signIns = (ds9: Ds9) => {
      if (ds9.claude === undefined) throw new Ds9Error("claude", "this entry can't store a Claude sign-in");
      return ds9.claude;
    };
    // The token is read here, as ds9 agent reads it, and goes to the library only.
    const token = (): Promise<string | undefined> => claudeToken(p.io.env, p.io.runner ?? spawnRunner);
    if (sub === "store") {
      return async ds9 => {
        const t = await token();
        if (t === undefined) throw new Ds9Error("claude", NO_TOKEN);
        const r = await signIns(ds9).store(t);
        out(p.io, p.values, r,
          `Stored the Claude sign-in ${r.secret} in the Docker cloud account${r.replaced ? ", in place of the one DS9 stored before" : ""}. `
          + `It lasts until ${day(r.expiresAt)}: store the token again when you renew it.\n`
          + (r.sbx ? `Cloud sandboxes DS9 makes use sbx's Claude sign-in (${SBX_CLAUDE_SECRET}) while the account has it: ${r.secret} is the fallback.\n`
            : "Cloud T3 sandboxes made from now on use it.\n")
          + "On the laptop, T3 threads get the token in the T3 server's environment, unless sbx has a stored Claude sign-in there.\n"
          + notDs9(r.others));
        return 0;
      };
    }
    if (sub === "status") {
      return async ds9 => {
        const s = await signIns(ds9).status(await token());
        const cloudLine = "names" in s.cloud
          ? (s.cloud.names.length === 0 ? "Cloud: no Claude sign-in stored." : `Cloud: ${s.cloud.names.join(", ")}${s.cloud.fromHere === false ? ` (${CLAUDE_SECRET} changed after this laptop stored it: run ds9 claude store)` : ""}.`
            + (s.cloud.sbx ? " Cloud sandboxes DS9 makes use sbx's Claude sign-in, so ds9 claude store isn't needed." : ""))
          : "error" in s.cloud ? `Cloud: can't tell (${s.cloud.error}).` : "Cloud: not set up (no Docker token).";
        const recordLine = s.record === undefined ? "Record: DS9 has stored none from this laptop."
          : `Record: stored ${day(s.record.storedAt)}, lasts until ${day(s.record.expiresAt)}. Your token ${s.token === "matches" ? "matches it" : s.token === "differs" ? "differs: run ds9 claude store" : "was not found"}.`;
        out(p.io, p.values, s, `${cloudLine}\n${"names" in s.cloud ? notDs9(s.cloud.others) : ""}${recordLine}\n${laptopLine(s.laptop)}\n`);
        return 0;
      };
    }
    return async ds9 => {
      const r = await signIns(ds9).remove();
      out(p.io, p.values, r, r.removed.length === 0 && !r.record ? "No Claude sign-in stored by DS9.\n"
        : `Removed ${[...r.removed.map(n => `${n} from the Docker cloud account`), ...(r.record ? ["the record"] : [])].join(" and ")}.\n`);
      return 0;
    };
  },
};

// ds9 claude login [--cloud]: sbx's own Claude sign-in on that side (src/cli/login.ts). It asks the user to sign in, so
// it needs a terminal and takes no --json; a side that already has one needs neither.
function loginJob(p: Parsed): Standalone {
  if (flag(p.values, "json")) throw new UsageError("claude login asks you to sign in: run it in a terminal, without --json");
  const side = flag(p.values, "cloud");
  return {
    standalone: async () => {
      const r = await claudeLogin({ runner: p.io.runner ?? spawnRunner, out: p.io.stdout, terminal: p.io.terminal === true }, side);
      if (r.state === "already") { p.io.stdout(`sbx already has a Claude sign-in ${place(side)}. Nothing to do.\n`); return 0; }
      if (r.state === "no-terminal") throw new UsageError("claude login asks you to sign in: run it in a terminal");
      if (r.state === "signed-in") {
        p.io.stdout(`sbx has a Claude sign-in ${place(side)} now. ${side ? "Cloud sandboxes DS9 makes from now on use it." : "Laptop sandboxes use it."}\n`);
        return 0;
      }
      const again = side ? `Run ${loginFix(true)} again and finish the sign-in in the browser.`
        : `Run ${loginFix(false)} again: in Claude, type /login, open the link it prints, and paste the code back.`;
      if (r.interrupted) throw new Ds9Error("interrupted", `interrupted: sbx has no Claude sign-in ${place(side)}. ${again}`);
      throw new Ds9Error("claude", `sbx has no Claude sign-in ${place(side)} (${r.why}). ${again}`);
    },
  };
}

// ds9 setup: checks the laptop and, in a terminal, walks through what is missing. With --check, --json or no terminal
// it only reports. Exits 1 while something is missing.
const setupCommand: Command = {
  options: { tailnet: { type: "boolean" }, t3: { type: "boolean" }, check: { type: "boolean" }, "replace-skill": { type: "boolean" }, ...json },
  plan: p => {
    if (p.positionals.length > 0) throw new UsageError("setup takes no arguments");
    return {
      standalone: async () => {
        const { io, values } = p;
        const asJson = flag(values, "json");
        let report;
        try {
          report = await runSetup({
            runner: io.runner ?? spawnRunner, env: io.env, home: io.home ?? homedir(), platform: io.platform ?? process.platform,
            nodeVersion: process.versions.node, skillSource: fileURLToPath(new URL("../../skills/ds9-subagents", import.meta.url)),
            ...(io.prompt === undefined || asJson ? {} : { prompt: io.prompt }),
            out: asJson ? () => {} : io.stdout,
          }, { tailnet: flag(values, "tailnet"), t3: flag(values, "t3"), check: flag(values, "check") || asJson, replaceSkill: flag(values, "replace-skill") });
        } catch (e) {
          // Ctrl-C at a prompt.
          if (!(e instanceof SetupInterrupted)) throw e;
          io.stderr("ds9 setup: stopped.\n");
          return 130;
        }
        if (asJson) io.stdout(JSON.stringify(report) + "\n");
        return report.ok ? 0 : 1;
      },
    };
  },
};

export const commands: Record<string, Command> = { setup: setupCommand, claude, create, kit, run, exec, runs, logs, kill, ls, stop, start, rm, net, agent, move, sweep, serve, link: linkCommand, pair: pairCommand, thread, version };
