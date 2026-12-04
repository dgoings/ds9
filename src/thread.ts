// T3 threads in a sandbox, started and read with the sandbox's own T3 CLI. The laptop's `t3 thread` can't reach a
// linked environment, so this is the way in from a plain terminal. A T3 thread on the laptop uses delegate_task instead.
import type { Box } from "./box.ts";
import { Ds9Error } from "./errors.ts";
import { agentOf, unknownAgent, type Agent } from "./agents.ts";

// The project create --t3 adds: the checkout. A sandbox without one has no project, and T3 refuses the start.
export const THREAD_PROJECT = "/home/agent/workspace";
// A thread runs the sandbox's agent: T3's provider for it, and the option its effort goes in (T3's help: "Codex:
// reasoningEffort=high; Claude: effort=high").
export const THREAD_PROVIDER: Record<Agent, { provider: string; effort: string }> = {
  claude: { provider: "claudeAgent", effort: "effort" },
  codex: { provider: "codex", effort: "reasoningEffort" },
};
// The sandbox's T3 project has no default model, and T3 takes a provider only with a model, so a start names one.
// Claude's is this. Codex's is the one Codex itself would pick there (codexModel), since the laptop and cloud kits ship
// different Codex versions with different models.
export const THREAD_MODEL = "claude-opus-5-5";
const MAX_PROMPT_BYTES = 100_000;
const CATALOG_MS = 60_000;

export interface ThreadStartOptions { prompt: string; model?: string; effort?: string; title?: string; wait?: boolean }
// status, reply and error are there after --wait. exitCode is T3's: 1 when the run failed, 2 when it waits for an answer.
// ds9 thread exits 0 for both and lets status say it, so its exit 1 always means DS9 failed.
// agent and model: what a start ran the thread on.
export interface ThreadRun { thread: string; run?: string; agent?: Agent; model?: string; status?: string; reply?: string; error?: string; exitCode: number }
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

// An exec starts a stopped laptop sandbox, but not its T3 server, and a cloud one is refused: say what starts both.
function checkRunning(box: Box): void {
  const { name, where, status } = box.info;
  if (status !== "running") throw new Ds9Error("thread", `${name} is ${status}. Start it first: ds9 start ${name} ${where === "cloud" ? "--cloud" : "--local"}`);
}

// Runs a t3 thread command in the sandbox and reads its JSON. A result T3 printed is kept with its exit code;
// anything else that exits non-zero is an error with T3's own message, and `after`, when given.
async function t3(box: Box, sub: string, argv: string[], after?: string): Promise<{ data: Row; exitCode: number }> {
  checkRunning(box);
  const name = box.info.name;
  const fail = (why: string): Ds9Error => new Ds9Error("thread", after === undefined ? why : `${why.replace(/[.\s]+$/, "")}. ${after}`);
  let r: Awaited<ReturnType<Box["exec"]>>;
  try { r = await box.exec(["t3", "thread", sub, ...argv]); } catch (e) {
    if (after === undefined) throw e;
    throw new Ds9Error("thread", `${(e instanceof Error ? e.message : String(e)).replace(/[.\s]+$/, "")}. ${after}`, { cause: e });
  }
  if (r.exitCode === 127) throw new Ds9Error("thread", `${name} has no T3 server. Make one with ds9 create --agent ${agentOf(box.info) ?? "<agent>"} --t3`);
  let data: Row | undefined;
  try { data = object(JSON.parse(r.stdout)); } catch { /* not JSON */ }
  if (data === undefined || r.exitCode !== 0 && data["threadId"] === undefined && data["thread"] === undefined) {
    const why = (r.stderr.trim() !== "" ? r.stderr : r.stdout).trim().slice(-2000);
    throw fail(r.exitCode === 0 ? `t3 thread ${sub} in ${name} did not print JSON` : `t3 thread ${sub} exited ${r.exitCode} in ${name}: ${why}`);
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

// The model Codex runs in the sandbox when given none: the first one its catalog lists (`codex debug models`, lowest
// priority among the listed ones), which is what Codex picks (docs/spikes.md, "Codex 2: T3 threads").
async function codexModel(box: Box, hint: string): Promise<string> {
  const name = box.info.name;
  const fail = (why: string): Ds9Error => new Ds9Error("thread", `DS9 couldn't tell which model Codex runs in ${name} (${why}). ${hint}`);
  let r: Awaited<ReturnType<Box["exec"]>>;
  try { r = await box.exec(["codex", "debug", "models"], { timeoutMs: CATALOG_MS }); } catch (e) { throw fail(e instanceof Error ? e.message : String(e)); }
  if (r.exitCode !== 0) throw fail(`codex debug models exited ${r.exitCode}: ${(r.stderr.trim() || r.stdout.trim()).slice(-300)}`);
  let models: unknown;
  try { models = object(JSON.parse(r.stdout))?.["models"]; } catch { throw fail("codex debug models did not print JSON"); }
  const listed = (Array.isArray(models) ? models.map(object) : [])
    .filter((m): m is Row => m !== undefined && m["visibility"] === "list" && text(m["slug"]) !== undefined && typeof m["priority"] === "number")
    .sort((a, b) => (a["priority"] as number) - (b["priority"] as number));
  const slug = listed[0]?.["slug"];
  if (typeof slug !== "string" || slug.startsWith("-")) throw fail("its catalog lists no model");
  return slug;
}

// The model a thread in the sandbox runs on when none is given: Claude's default, or the one Codex picks there. `hint`
// ends the error when Codex's can't be read: where the caller can name one.
export async function threadModel(box: Box, hint = "Give one with --model"): Promise<string> {
  const agent = agentOf(box.info);
  if (agent === undefined) throw new Ds9Error("thread", unknownAgent(box.info));
  return agent === "codex" ? codexModel(box, hint) : THREAD_MODEL;
}

// Starts a thread in the sandbox's project, on the sandbox's agent, and returns its id. With wait, the reply too.
export async function startThread(box: Box, o: ThreadStartOptions): Promise<ThreadRun> {
  checkMessage(o.prompt);
  for (const [k, v] of [["model", o.model], ["effort", o.effort]] as const) {
    if (v !== undefined && (v === "" || v.startsWith("-"))) throw new Ds9Error("thread", `${k} can't start with "-" or be empty: ${JSON.stringify(v)}`);
  }
  const agent = agentOf(box.info);
  if (agent === undefined) throw new Ds9Error("thread", unknownAgent(box.info));
  checkRunning(box);
  const model = o.model ?? await threadModel(box);
  const { provider, effort } = THREAD_PROVIDER[agent];
  const argv = [
    // One argument, so a title that starts with "-" is not read as a flag.
    ...(o.title === undefined ? [] : [`--title=${o.title}`]),
    "--provider", provider, "--model", model,
    ...(o.effort === undefined ? [] : ["--option", `${effort}=${o.effort}`]),
    ...(o.wait === true ? ["--wait"] : []), "--json", "--", THREAD_PROJECT, o.prompt,
  ];
  // T3 prints the id only when a waited run ends. A wait cut short by a timeout or a dropped connection may leave a
  // thread running that nobody has the id of, so the error says where to find it.
  const { name, where } = box.info;
  const after = o.wait === true
    ? `The thread may have started: list the threads with ds9 exec ${name} ${where === "cloud" ? "--cloud" : "--local"} -- t3 thread list --project ${THREAD_PROJECT} --json`
    : undefined;
  const { data, exitCode } = await t3(box, "start", argv, after);
  const { thread, run: id, ...rest } = run(data, exitCode, "start");
  return { thread, ...(id === undefined ? {} : { run: id }), agent, model, ...rest };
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
