import { Ds9Error } from "./errors.ts";
import { getProc, listProcs, startProc, type Proc, type Target } from "./runs.ts";

// token: the Claude token. Left out, the run needs a Claude sign-in sbx stores (see SignInCheck).
export interface AgentOptions {
  prompt: string; token?: string;
  model?: string;
  effort?: string; resume?: string; permissionMode?: string;
  cwd?: string; label?: string;
  ttl?: string;
}
export interface AgentMessage { type: string; [key: string]: unknown }
export interface AgentStatus {
  run: string; state: "running" | "exited" | "lost";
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

// Everything that can be refused without knowing where the sandbox is. Nothing here holds the token.
export function checkAgent(o: AgentOptions): void {
  if (o.prompt === "") throw new Ds9Error("agent", "give a prompt");
  if (o.token === "") throw new Ds9Error("agent", "give a Claude token");
  if (o.model === "") throw new Ds9Error("agent", "the model is empty: leave it out to let the Claude CLI pick");
  const bytes = new TextEncoder().encode(o.prompt).length;
  if (bytes > MAX_PROMPT_BYTES) {
    throw new Ds9Error("agent", `the prompt is ${bytes} bytes, and a command line takes about 128 KB. Write the task to a file in the sandbox and name the file in the prompt`);
  }
  for (const [name, value] of [["model", o.model], ["effort", o.effort], ["resume", o.resume], ["permissionMode", o.permissionMode]] as const) {
    if (value !== undefined && value.startsWith("-")) throw new Ds9Error("agent", `${name} can't start with "-": ${JSON.stringify(value)}`);
  }
}

export function agentArgv(o: AgentOptions): string[] {
  return [
    "claude", "-p", ...(o.model === undefined ? [] : ["--model", o.model]),
    "--output-format", "stream-json", "--verbose", "--permission-mode", o.permissionMode ?? "bypassPermissions",
    ...(o.resume === undefined ? [] : ["--resume", o.resume]), ...(o.effort === undefined ? [] : ["--effort", o.effort]),
    "--", o.prompt,
  ];
}

function parseLine(line: string): AgentMessage | undefined {
  if (line.trim() === "") return undefined;
  try {
    const v: unknown = JSON.parse(line);
    if (typeof v === "object" && v !== null && !Array.isArray(v) && typeof (v as { type?: unknown }).type === "string") return v as AgentMessage;
  } catch { /* not JSON */ }
  return undefined;
}

const decode = (b: Uint8Array): string => new TextDecoder().decode(b);
const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

interface Facts { model?: string; sessionId?: string; result?: AgentMessage }
function read(lines: string[]): Facts {
  const facts: Facts = {};
  let first = true;
  for (const line of lines) {
    const m = parseLine(line);
    if (m === undefined) continue;
    if (first) { first = false; if (typeof m.model === "string") facts.model = m.model; }
    if (typeof m.session_id === "string") facts.sessionId = m.session_id;
    if (m.type === "result") facts.result = m;
  }
  return facts;
}

export class AgentRun {
  readonly proc: Proc;
  readonly warnings: string[];
  // The Claude sign-in the run uses: sbx's stored one, or the token. Known for a run this Box.agent started.
  signIn?: "sbx" | "token";
  private target: Target;

  constructor(target: Target, proc: Proc, warnings: string[] = []) {
    this.target = target;
    this.proc = proc;
    this.warnings = warnings;
  }

  get id(): string { return this.proc.id; }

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
    let facts = read(await this.ends());
    if (state.state === "exited" && facts.result === undefined) facts = read(await this.whole());
    const out: AgentStatus = { run: this.id, state: state.state };
    if (state.state === "exited") out.exitCode = state.exitCode;
    if (facts.sessionId !== undefined) out.sessionId = facts.sessionId;
    if (typeof facts.result?.result === "string") out.result = facts.result.result;
    if (facts.model !== undefined) out.model = facts.model;
    if (state.state === "running") return out;
    if (state.state === "lost") { out.isError = true; out.error = LOST; return out; }
    out.isError = facts.result === undefined || facts.result.is_error === true || state.exitCode !== 0;
    if (facts.result === undefined) {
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

export async function startAgent(target: Target, o: AgentOptions): Promise<AgentRun> {
  checkAgent(o);
  const proc = await startProc(target, agentArgv(o), {
    kind: "agent",
    ...(o.label === undefined ? {} : { label: o.label }),
    ...(o.cwd === undefined ? {} : { cwd: o.cwd }),
    ...(o.token === undefined ? {} : { env: { CLAUDE_CODE_OAUTH_TOKEN: o.token } }),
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
