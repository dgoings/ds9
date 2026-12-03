// T3 threads in a sandbox, started and read with the sandbox's own T3 CLI. The laptop's `t3 thread` can't reach a
// linked environment, so this is the way in from a plain terminal. A T3 thread on the laptop uses delegate_task instead.
import type { Box } from "./box.ts";
import { Ds9Error } from "./errors.ts";

// The project create --t3 adds: the checkout. A sandbox without one has no project, and T3 refuses the start.
export const THREAD_PROJECT = "/home/agent/workspace";
// The sandbox's T3 project has no default model, so a start names one.
export const THREAD_PROVIDER = "claudeAgent";
export const THREAD_MODEL = "claude-opus-5-5";
const MAX_PROMPT_BYTES = 100_000;

export interface ThreadStartOptions { prompt: string; model?: string; effort?: string; title?: string; wait?: boolean }
// status, reply and error are there after --wait. exitCode is T3's: 1 when the run failed, 2 when it waits for an answer.
export interface ThreadRun { thread: string; run?: string; status?: string; reply?: string; error?: string; exitCode: number }
// reply: the last message, when it is the agent's.
export interface ThreadState { thread: string; title?: string; status: string; link?: string; reply?: string; error?: string }

type Row = Record<string, unknown>;
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const object = (v: unknown): Row | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? v as Row : undefined);

function checkMessage(message: string): void {
  if (message === "") throw new Ds9Error("thread", "give a prompt");
  const bytes = new TextEncoder().encode(message).length;
  if (bytes > MAX_PROMPT_BYTES) {
    throw new Ds9Error("thread", `the prompt is ${bytes} bytes, and a command line takes about 128 KB. Write the task to a file in the sandbox and name the file in the prompt`);
  }
}

// Runs a t3 thread command in the sandbox and reads its JSON. A result T3 printed is kept with its exit code;
// anything else that exits non-zero is an error with T3's own message.
async function t3(box: Box, sub: string, argv: string[]): Promise<{ data: Row; exitCode: number }> {
  const name = box.info.name;
  const r = await box.exec(["t3", "thread", sub, ...argv]);
  if (r.exitCode === 127) throw new Ds9Error("thread", `${name} has no T3 server. Make one with ds9 create --t3`);
  let data: Row | undefined;
  try { data = object(JSON.parse(r.stdout)); } catch { /* not JSON */ }
  if (data === undefined || r.exitCode !== 0 && data["threadId"] === undefined && data["thread"] === undefined) {
    const why = (r.stderr.trim() !== "" ? r.stderr : r.stdout).trim().slice(-2000);
    throw new Ds9Error("thread", r.exitCode === 0 ? `t3 thread ${sub} in ${name} did not print JSON` : `t3 thread ${sub} exited ${r.exitCode} in ${name}: ${why}`);
  }
  return { data, exitCode: r.exitCode };
}

function run(data: Row, exitCode: number, sub: string): ThreadRun {
  const thread = text(data["threadId"]);
  if (thread === undefined) throw new Ds9Error("thread", `t3 thread ${sub} printed no thread id`);
  const out: ThreadRun = { thread, exitCode };
  const id = text(data["runId"]); if (id !== undefined) out.run = id;
  for (const k of ["status", "reply", "error"] as const) { const v = text(data[k]); if (v !== undefined) out[k] = v; }
  return out;
}

// Starts a thread in the sandbox's project, on Claude, and returns its id. With wait, the reply too.
export async function startThread(box: Box, o: ThreadStartOptions): Promise<ThreadRun> {
  checkMessage(o.prompt);
  for (const [k, v] of [["model", o.model], ["effort", o.effort]] as const) {
    if (v !== undefined && (v === "" || v.startsWith("-"))) throw new Ds9Error("thread", `${k} can't start with "-" or be empty: ${JSON.stringify(v)}`);
  }
  const argv = [
    ...(o.title === undefined ? [] : ["--title", o.title]),
    "--provider", THREAD_PROVIDER, "--model", o.model ?? THREAD_MODEL,
    ...(o.effort === undefined ? [] : ["--option", `effort=${o.effort}`]),
    ...(o.wait === true ? ["--wait"] : []), "--json", "--", THREAD_PROJECT, o.prompt,
  ];
  const { data, exitCode } = await t3(box, "start", argv);
  return run(data, exitCode, "start");
}

// A follow-up. A busy thread gets it as its next turn.
export async function sendThread(box: Box, thread: string, message: string, o: { wait?: boolean } = {}): Promise<ThreadRun> {
  checkMessage(message);
  const { data, exitCode } = await t3(box, "send", [...(o.wait === true ? ["--wait"] : []), "--json", "--", thread, message]);
  return run(data, exitCode, "send");
}

export async function threadState(box: Box, thread: string): Promise<ThreadState> {
  const { data } = await t3(box, "show", ["--messages", "2", "--json", "--", thread]);
  const t = object(data["thread"]) ?? {};
  const out: ThreadState = { thread: text(t["threadId"]) ?? thread, status: "unknown" };
  const title = text(t["title"]); if (title !== undefined) out.title = title;
  out.status = text(t["status"]) ?? "unknown";
  const link = text(t["link"]); if (link !== undefined) out.link = link;
  const messages = Array.isArray(data["messages"]) ? data["messages"].map(object) : [];
  const last = messages[messages.length - 1];
  if (last !== undefined && last["role"] === "assistant") { const reply = text(last["text"]); if (reply !== undefined) out.reply = reply; }
  const error = text(data["error"]) ?? text(t["error"]); if (error !== undefined) out.error = error;
  return out;
}
