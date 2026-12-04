import { Ds9Error } from "./errors.ts";
import type { Agent } from "./agents.ts";
import { getProc, listProcs, startProc, type Proc, type ProcInfo, type Target } from "./runs.ts";

// An agent signs in with sbx's stored sign-in (src/signin.ts): a run takes no token.
export interface AgentOptions {
  prompt: string;
  model?: string;
  effort?: string; resume?: string; permissionMode?: string; // permissionMode: Claude's only
  cwd?: string; label?: string;
  ttl?: string;
}
export interface AgentMessage { type: string; [key: string]: unknown }
export interface AgentStatus {
  run: string; agent: Agent; state: "running" | "exited" | "lost";
  exitCode?: number; sessionId?: string; result?: string; isError?: boolean; error?: string;
  model?: string;
}

const MAX_PROMPT_BYTES = 100_000;
const HEAD_BYTES = 65_536;
const TAIL_BYTES = 524_288;
const PAGE_BYTES = 4_194_304;
const STDERR_BYTES = 8_192;
const STDERR_CHARS = 2_000;
const LOST = "the sandbox stopped or moved while this ran";
const SIZE = 'f="$1/$2"; if [ -f "$f" ]; then wc -c < "$f"; else echo 0; fi';
// The model of a Codex session, from the last turn_context of its rollout file ("$1" is the session id), or nothing.
// Codex keeps one file per session, ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl (docs/spikes.md, "Codex as a
// second agent", 1 and 4). Its stream never names the model.
const CODEX_MODEL = 'f=$(find "${CODEX_HOME:-/home/agent/.codex}/sessions" -type f -name "rollout-*-$1.jsonl" 2>/dev/null | head -n 1); [ -n "$f" ] || exit 0; grep -o \'"model":"[^"]*"\' "$f" | tail -n 1 | cut -d \'"\' -f 4';

// What a run's output says: its session, its model, and, once it has ended, its result.
// done: the CLI said the run ended (Claude's result event; Codex's turn.completed or turn.failed).
interface Facts { model?: string; sessionId?: string; done: boolean; result?: string; isError?: boolean; error?: string }

// How DS9 runs each agent: its command, how it reads the output, and what a follower shows of a message.
interface Runner {
  argv(o: AgentOptions): string[];
  read(lines: string[]): Facts;
  shown(m: AgentMessage): Iterable<{ text: string } | { tool: string }>;
  check(o: AgentOptions): void; // what only this agent refuses
}

function parseLine(line: string): AgentMessage | undefined {
  if (line.trim() === "") return undefined;
  try {
    const v: unknown = JSON.parse(line);
    if (typeof v === "object" && v !== null && !Array.isArray(v) && typeof (v as { type?: unknown }).type === "string") return v as AgentMessage;
  } catch { /* not JSON */ }
  return undefined;
}

const each = function* (lines: string[]): Iterable<AgentMessage> {
  for (const line of lines) { const m = parseLine(line); if (m !== undefined) yield m; }
};

// Claude: `claude -p --output-format stream-json`. The first line names the model, every line the session, and the
// result event ends the run.
const claude: Runner = {
  argv: o => [
    "claude", "-p", ...(o.model === undefined ? [] : ["--model", o.model]),
    "--output-format", "stream-json", "--verbose", "--permission-mode", o.permissionMode ?? "bypassPermissions",
    ...(o.resume === undefined ? [] : ["--resume", o.resume]), ...(o.effort === undefined ? [] : ["--effort", o.effort]),
    "--", o.prompt,
  ],
  read(lines) {
    const facts: Facts = { done: false };
    let first = true;
    for (const m of each(lines)) {
      if (first) { first = false; if (typeof m.model === "string") facts.model = m.model; }
      if (typeof m.session_id === "string") facts.sessionId = m.session_id;
      if (m.type === "result") {
        facts.done = true;
        facts.isError = m.is_error === true;
        if (typeof m.result === "string") facts.result = m.result; else delete facts.result;
      }
    }
    return facts;
  },
  *shown(m) {
    if (m.type !== "assistant") return;
    const content = (m.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return;
    for (const c of content as { type?: unknown; text?: unknown; name?: unknown }[]) {
      if (c.type === "text" && typeof c.text === "string") yield { text: c.text };
      else if (c.type === "tool_use" && typeof c.name === "string") yield { tool: c.name };
    }
  },
  check() {},
};

// Codex: `codex exec --json`, with its own approvals and sandbox off, since the sandbox is the boundary. thread.started
// names the session, the last agent_message is the result, and turn.completed or turn.failed ends the run. A resume is
// `codex exec resume <id>` (docs/spikes.md, "Codex as a second agent", 4 and 5).
const EFFORT = /^[A-Za-z0-9_-]+$/;
// A Codex session id is a UUID. It is matched against rollout file names, so a "*" or "[" must not reach them.
const SESSION = /^[A-Za-z0-9-]+$/;
const codex: Runner = {
  argv: o => [
    "codex", "exec", ...(o.resume === undefined ? [] : ["resume"]), "--json", "--dangerously-bypass-approvals-and-sandbox",
    ...(o.model === undefined ? [] : ["-m", o.model]), ...(o.effort === undefined ? [] : ["-c", `model_reasoning_effort=${o.effort}`]),
    "--", ...(o.resume === undefined ? [] : [o.resume]), o.prompt,
  ],
  read(lines) {
    const facts: Facts = { done: false };
    let lastError: string | undefined;
    for (const m of each(lines)) {
      const item = m.item as { type?: unknown; text?: unknown } | undefined;
      if (m.type === "thread.started" && typeof m.thread_id === "string") facts.sessionId = m.thread_id;
      else if (m.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string") facts.result = item.text;
      else if (m.type === "error" && typeof m.message === "string") lastError = m.message;
      else if (m.type === "turn.completed") { facts.done = true; facts.isError = false; delete facts.error; }
      else if (m.type === "turn.failed") {
        facts.done = true;
        facts.isError = true;
        const message = (m.error as { message?: unknown } | undefined)?.message;
        const error = typeof message === "string" ? message : lastError;
        if (error !== undefined) facts.error = error;
      }
    }
    return facts;
  },
  *shown(m) {
    // Each item shows once, when it completes: not every kind of item has a start event.
    const item = m.item as { type?: unknown; text?: unknown } | undefined;
    if (m.type !== "item.completed" || typeof item?.type !== "string" || item.type === "reasoning") return;
    if (item.type !== "agent_message") yield { tool: item.type };
    else if (typeof item.text === "string") yield { text: item.text };
  },
  check(o) {
    if (o.permissionMode !== undefined) {
      throw new Ds9Error("agent", "--permission-mode is Claude's: Codex always runs with its own checks off, since the sandbox is the boundary");
    }
    if (o.effort !== undefined && !EFFORT.test(o.effort)) throw new Ds9Error("agent", `the effort is one word, such as low or high, not ${JSON.stringify(o.effort)}`);
    if (o.resume !== undefined && !SESSION.test(o.resume)) {
      throw new Ds9Error("agent", `a Codex session id is letters, digits and dashes, such as the one ds9 agent printed, not ${JSON.stringify(o.resume)}`);
    }
  },
};
const RUNNERS: Record<Agent, Runner> = { claude, codex };

// What a follower shows of one message: the text, and the tools used.
export function shown(agent: Agent, m: AgentMessage): Iterable<{ text: string } | { tool: string }> {
  return RUNNERS[agent].shown(m);
}

// The agent of a run: its record's, else the CLI it ran (a record made before DS9 noted the agent).
export function runAgent(info: Pick<ProcInfo, "agent" | "argv">): Agent {
  return info.agent ?? (info.argv[0] === "codex" ? "codex" : "claude");
}

// Everything that can be refused without knowing where the sandbox is. With the agent, what only it refuses too.
export function checkAgent(o: AgentOptions, agent?: Agent): void {
  if (o.prompt === "") throw new Ds9Error("agent", "give a prompt");
  if (o.model === "") throw new Ds9Error("agent", "the model is empty: leave it out to let the agent's CLI pick");
  const bytes = new TextEncoder().encode(o.prompt).length;
  if (bytes > MAX_PROMPT_BYTES) {
    throw new Ds9Error("agent", `the prompt is ${bytes} bytes, and a command line takes about 128 KB. Write the task to a file in the sandbox and name the file in the prompt`);
  }
  for (const [name, value] of [["model", o.model], ["effort", o.effort], ["resume", o.resume], ["permissionMode", o.permissionMode]] as const) {
    if (value !== undefined && value.startsWith("-")) throw new Ds9Error("agent", `${name} can't start with "-": ${JSON.stringify(value)}`);
  }
  if (agent !== undefined) RUNNERS[agent].check(o);
}

export function agentArgv(agent: Agent, o: AgentOptions): string[] {
  return RUNNERS[agent].argv(o);
}

const decode = (b: Uint8Array): string => new TextDecoder().decode(b);
const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

// The model of a Codex session in this sandbox, or undefined when its rollout isn't there or names none.
async function codexModel(target: Target, session: string): Promise<string | undefined> {
  try {
    const r = await target.exec(["sh", "-c", CODEX_MODEL, "ds9-run", session], { cwd: "/" });
    const model = r.stdout.trim();
    return r.exitCode === 0 && model !== "" && !model.includes("\n") ? model : undefined;
  } catch { return undefined; }
}

// The value of a flag in a command, such as the model a run was given.
function flagValue(argv: string[], name: string): string | undefined {
  const end = argv.indexOf("--");
  const i = argv.indexOf(name);
  return i >= 0 && (end < 0 || i < end) ? argv[i + 1] : undefined;
}

export class AgentRun {
  readonly proc: Proc;
  readonly warnings: string[];
  readonly agent: Agent;
  private target: Target;

  constructor(target: Target, proc: Proc, warnings: string[] = []) {
    this.target = target;
    this.proc = proc;
    this.warnings = warnings;
    this.agent = runAgent(proc.info);
  }

  get id(): string { return this.proc.id; }

  // What a follower shows of one of this run's messages.
  shown(m: AgentMessage): Iterable<{ text: string } | { tool: string }> { return shown(this.agent, m); }

  // The model the run was given, when it was: Codex names none in its stream, and a follower says it at the start.
  get givenModel(): string | undefined { return flagValue(this.proc.info.argv, this.agent === "codex" ? "-m" : "--model"); }

  async *messages(opts: { pollMs?: number; signal?: AbortSignal } = {}): AsyncIterable<AgentMessage> {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of this.proc.follow({ ...(opts.pollMs === undefined ? {} : { pollMs: opts.pollMs }), ...(opts.signal === undefined ? {} : { signal: opts.signal }) })) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) { const m = parseLine(line); if (m !== undefined) yield m; }
    }
    pending += decoder.decode();
    const last = parseLine(pending);
    if (last !== undefined) yield last;
  }

  private async size(stream: "stdout" | "stderr"): Promise<number> {
    const r = await this.target.exec(["sh", "-c", SIZE, "ds9-run", `${this.target.runs}/${this.id}`, stream], { cwd: "/" });
    const n = Number(r.stdout.trim());
    if (r.exitCode !== 0 || !Number.isInteger(n)) throw new Ds9Error("agent", `could not read the size of ${stream} of ${this.id} in ${this.target.name}`);
    return n;
  }

  private async whole(): Promise<string[]> {
    const parts: Uint8Array[] = [];
    for (let from = 0;;) {
      const page = await this.proc.output({ from, maxBytes: PAGE_BYTES });
      parts.push(page.data);
      from = page.next;
      if (page.end || page.data.length === 0) break;
    }
    return decode(concat(parts)).split("\n");
  }

  // The lines of the first 64 KB and the last 512 KB, or all of them when that is the whole file.
  private async ends(): Promise<string[]> {
    const head = await this.proc.output({ from: 0, maxBytes: HEAD_BYTES });
    if (head.end) return decode(head.data).split("\n");
    const size = await this.size("stdout");
    if (size <= HEAD_BYTES + TAIL_BYTES) return decode((await this.proc.output({ from: 0, maxBytes: size })).data).split("\n");
    const tail = await this.proc.output({ from: size - TAIL_BYTES, maxBytes: TAIL_BYTES });
    const headLines = decode(head.data).split("\n").slice(0, -1);    // the last one may be cut
    const tailLines = decode(tail.data).split("\n").slice(1);        // the first one may be cut
    return [...headLines, ...tailLines];
  }

  private async stderrEnd(): Promise<string> {
    const size = await this.size("stderr");
    if (size === 0) return "";
    const from = Math.max(0, size - STDERR_BYTES);
    return decode((await this.proc.output({ stream: "stderr", from, maxBytes: STDERR_BYTES })).data).slice(-STDERR_CHARS);
  }

  async status(): Promise<AgentStatus> {
    const state = await this.proc.state();   // read before the output, so output read after an end is the last
    const { read } = RUNNERS[this.agent];
    let facts = read(await this.ends());
    if (state.state === "exited" && !facts.done) facts = read(await this.whole());
    const out: AgentStatus = { run: this.id, agent: this.agent, state: state.state };
    if (state.state === "exited") out.exitCode = state.exitCode;
    if (facts.sessionId !== undefined) out.sessionId = facts.sessionId;
    if (facts.result !== undefined) out.result = facts.result;
    // Codex's stream never names the model: it is the one the run was given, else its session's.
    const model = facts.model ?? this.givenModel ?? (this.agent === "codex" && facts.sessionId !== undefined ? await codexModel(this.target, facts.sessionId) : undefined);
    if (model !== undefined) out.model = model;
    if (state.state === "running") return out;
    if (state.state === "lost") { out.isError = true; out.error = LOST; return out; }
    out.isError = !facts.done || facts.isError === true || state.exitCode !== 0;
    if (facts.error !== undefined) out.error = facts.error;
    else if (!facts.done) {
      const error = await this.stderrEnd();
      if (error !== "") out.error = error;
    }
    return out;
  }

  async wait(opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<AgentStatus> {
    await this.proc.wait(opts);
    return this.status();
  }
}

// A Codex resume with no model takes its session's: the laptop and cloud kits ship different Codex versions with
// different default models, and a moved session resumes on the other side (docs/spikes.md, "Codex as a second agent", 6).
export async function startAgent(target: Target, agent: Agent, o: AgentOptions): Promise<AgentRun> {
  checkAgent(o, agent);
  let options = o;
  if (agent === "codex" && o.resume !== undefined && o.model === undefined) {
    const model = await codexModel(target, o.resume);
    if (model !== undefined) options = { ...o, model };
  }
  const proc = await startProc(target, agentArgv(agent, options), {
    kind: "agent", agent,
    ...(o.label === undefined ? {} : { label: o.label }),
    ...(o.cwd === undefined ? {} : { cwd: o.cwd }),
  });
  return new AgentRun(target, proc);
}

export async function getAgent(target: Target, id?: string): Promise<AgentRun> {
  if (id !== undefined) {
    const proc = await getProc(target, id);
    if (proc.info.kind !== "agent") throw new Ds9Error("agent", `${id} in ${target.name} is a process, not an agent run`);
    return new AgentRun(target, proc);
  }
  const newest = (await listProcs(target)).filter(p => p.kind === "agent").at(-1);
  if (newest === undefined) throw new Ds9Error("agent", `no agent run in ${target.name}`);
  return new AgentRun(target, await getProc(target, newest.id));
}
