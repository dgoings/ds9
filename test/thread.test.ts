import { test } from "node:test";
import assert from "node:assert/strict";
import type { Box } from "../src/box.ts";
import type { ExecOptions, ExecResult } from "../src/types.ts";
import { Ds9Error } from "../src/errors.ts";
import { sendThread, startThread, threadState, THREAD_MODEL } from "../src/thread.ts";

// A box that answers each exec with the next result, and records the commands.
function fakeBox(results: ExecResult[], info: Partial<Box["info"]> = {}): Box & { execed: [string[], ExecOptions][] } {
  const execed: [string[], ExecOptions][] = [];
  return {
    info: { name: "ds9-a", where: "local", id: "1", status: "running", ...info },
    warnings: [],
    execed,
    exec: async (argv: string[], opts: ExecOptions = {}) => { execed.push([argv, opts]); return results.shift() ?? { exitCode: 0, stdout: "", stderr: "" }; },
  } as unknown as Box & { execed: [string[], ExecOptions][] };
}
const ok = (data: unknown): ExecResult => ({ exitCode: 0, stdout: JSON.stringify(data) + "\n", stderr: "" });
const T = "mcp:2d29";

test("startThread runs t3 thread start in the workspace project, with Claude and the default model", async () => {
  const b = fakeBox([ok({ threadId: T, projectId: "p1", runId: "run:1" })]);
  const r = await startThread(b, { prompt: "-fix it" });
  assert.deepEqual(b.execed[0]![0], ["t3", "thread", "start", "--provider", "claudeAgent", "--model", THREAD_MODEL, "--json", "--", "/home/agent/workspace", "-fix it"]);
  assert.deepEqual(r, { thread: T, run: "run:1", agent: "claude", model: THREAD_MODEL, exitCode: 0 });
});

test("startThread passes the title, model, effort and wait", async () => {
  const b = fakeBox([ok({ threadId: T, runId: "run:1", status: "completed", reply: "pong", error: null })]);
  const r = await startThread(b, { prompt: "p", title: "Fix", model: "claude-haiku-5-5", effort: "low", wait: true });
  assert.deepEqual(b.execed[0]![0], ["t3", "thread", "start", "--title=Fix", "--provider", "claudeAgent", "--model", "claude-haiku-5-5",
    "--option", "effort=low", "--wait", "--json", "--", "/home/agent/workspace", "p"]);
  assert.deepEqual(r, { thread: T, run: "run:1", agent: "claude", model: "claude-haiku-5-5", status: "completed", reply: "pong", exitCode: 0 });
});

test("a run that failed or waits for an answer keeps T3's result and exit code", async () => {
  const b = fakeBox([{ exitCode: 1, stdout: JSON.stringify({ threadId: T, runId: "run:1", status: "failed", reply: null, error: "boom" }), stderr: "" }]);
  assert.deepEqual(await startThread(b, { prompt: "p", wait: true }), { thread: T, run: "run:1", agent: "claude", model: THREAD_MODEL, status: "failed", error: "boom", exitCode: 1 });
});

test("a box without T3 says how to make one", async () => {
  const b = fakeBox([{ exitCode: 127, stdout: "", stderr: "sh: t3: not found" }]);
  await assert.rejects(startThread(b, { prompt: "p" }), (e: Ds9Error) => e.step === "thread" && /ds9-a has no T3 server\. Make one with ds9 create --agent claude --t3/.test(e.message));
});

test("a failure without JSON is an error with T3's message", async () => {
  const b = fakeBox([{ exitCode: 1, stdout: "", stderr: "Pass modelSelection: the project has no default model.\n" }]);
  await assert.rejects(startThread(b, { prompt: "p" }), (e: Ds9Error) => e.step === "thread" && e.message === "t3 thread start exited 1 in ds9-a: Pass modelSelection: the project has no default model.");
});

test("startThread refuses an empty prompt, a too-long one, and a flag for a model", async () => {
  const b = fakeBox([]);
  await assert.rejects(startThread(b, { prompt: "" }), /give a prompt/);
  await assert.rejects(startThread(b, { prompt: "x".repeat(100_001) }), /100001 bytes/);
  await assert.rejects(startThread(b, { prompt: "p", model: "--x" }), /model can't start with "-"/);
  await assert.rejects(startThread(b, { prompt: "p", effort: "-x" }), /effort can't start with "-"/);
  assert.equal(b.execed.length, 0);
});

test("sendThread sends a follow-up to the thread", async () => {
  const b = fakeBox([ok({ threadId: T, runId: "run:2", status: "completed", reply: "pong again", error: null })]);
  const r = await sendThread(b, T, "again", { wait: true });
  assert.deepEqual(b.execed[0]![0], ["t3", "thread", "send", "--wait", "--json", "--", T, "again"]);
  assert.deepEqual(r, { thread: T, run: "run:2", status: "completed", reply: "pong again", exitCode: 0 });
});

test("threadState reads the status, the link and the last reply", async () => {
  const b = fakeBox([ok({
    thread: { threadId: T, title: "th probe", status: "completed", link: "https://app.t3.codes/threads/e1/mcp%3A2d29" },
    messages: [{ role: "user", text: "ping" }, { role: "assistant", text: "pong" }], error: null,
  })]);
  const s = await threadState(b, T);
  assert.deepEqual(b.execed[0]![0], ["t3", "thread", "show", "--messages", "2", "--json", "--", T]);
  assert.deepEqual(s, { thread: T, title: "th probe", status: "completed", link: "https://app.t3.codes/threads/e1/mcp%3A2d29", reply: "pong" });
});

test("threadState leaves out a reply while the latest message is the prompt", async () => {
  const b = fakeBox([ok({ thread: { threadId: T, title: "x", status: "running" }, messages: [{ role: "user", text: "ping" }], error: null })]);
  assert.deepEqual(await threadState(b, T), { thread: T, title: "x", status: "running" });
});

test("threadState of an unknown thread fails with T3's message", async () => {
  const b = fakeBox([{ exitCode: 1, stdout: "", stderr: "Thread nosuch is no longer available.\n" }]);
  await assert.rejects(threadState(b, "nosuch"), /t3 thread show exited 1 in ds9-a: Thread nosuch is no longer available\./);
});

// ---- review fixes

test("a title is passed as one --title= argument, so one that starts with - is not read as a flag", async () => {
  const b = fakeBox([ok({ threadId: T, runId: "run:1" })]);
  await startThread(b, { prompt: "p", title: "-wip" });
  assert.deepEqual(b.execed[0]![0].slice(3, 4), ["--title=-wip"]);
});

test("a sandbox that is not running is refused with the command that starts it, before any exec", async () => {
  for (const where of ["local", "cloud"] as const) {
    const b = fakeBox([]);
    Object.assign(b, { info: { ...b.info, where, status: "stopped" } });
    const side = where === "cloud" ? "--cloud" : "--local";
    const refused = (e: Ds9Error) => e.step === "thread" && e.message === `ds9-a is stopped. Start it first: ds9 start ds9-a ${side}`;
    await assert.rejects(startThread(b, { prompt: "p" }), refused);
    await assert.rejects(sendThread(b, T, "m"), refused);
    await assert.rejects(threadState(b, T), refused);
    assert.equal(b.execed.length, 0);
  }
});

test("a waited start that fails without a result says how to find a thread it may have started", async () => {
  const b = fakeBox([{ exitCode: 1, stdout: "", stderr: "socket hang up" }]);
  await assert.rejects(startThread(b, { prompt: "p", wait: true }),
    (e: Ds9Error) => /socket hang up/.test(e.message) && e.message.endsWith("The thread may have started: list the threads with ds9 exec ds9-a --local -- t3 thread list --project /home/agent/workspace --json"));
  const thrown = fakeBox([]);
  thrown.exec = async () => { throw new Error("exec timed out"); };
  await assert.rejects(startThread(thrown, { prompt: "p", wait: true }), (e: Ds9Error) => e.step === "thread" && /exec timed out\. The thread may have started/.test(e.message));
});

test("a start without --wait that fails says nothing about a thread that may have started", async () => {
  const b = fakeBox([{ exitCode: 1, stdout: "", stderr: "Pass modelSelection" }]);
  await assert.rejects(startThread(b, { prompt: "p" }), (e: Ds9Error) => !/may have started/.test(e.message));
});

test("a run that waits for an answer keeps T3's result", async () => {
  const b = fakeBox([{ exitCode: 2, stdout: JSON.stringify({ threadId: T, runId: "run:1", status: "waiting", reply: "Should I force-push?", error: null }), stderr: "" }]);
  assert.deepEqual(await startThread(b, { prompt: "p", wait: true }), { thread: T, run: "run:1", agent: "claude", model: THREAD_MODEL, status: "waiting", reply: "Should I force-push?", exitCode: 2 });
});

test("a start that exits 0 without JSON, such as cut-short cloud output, is an error", async () => {
  const b = fakeBox([{ exitCode: 0, stdout: '{"threadId":"mcp', stderr: "" }]);
  await assert.rejects(startThread(b, { prompt: "p" }), (e: Ds9Error) => e.step === "thread" && e.message === "t3 thread start in ds9-a did not print JSON");
});

test("threadState keeps the thread's error, and reads a missing status as unknown", async () => {
  const b = fakeBox([ok({ thread: { threadId: T, error: "sign-in failed" }, messages: [], error: null })]);
  assert.deepEqual(await threadState(b, T), { thread: T, status: "unknown", error: "sign-in failed" });
});

// A Codex sandbox's threads run Codex: T3's provider "codex", its effort option reasoningEffort (T3's help: "Codex:
// reasoningEffort=high; Claude: effort=high"), and a model, which T3 needs with the provider. With none given, the one
// Codex itself would pick: the first it lists in its catalog. The laptop and cloud kits ship different Codex versions with
// different defaults (docs/spikes.md, "Codex as a second agent", 1).
const CATALOG = ok({ models: [
  { slug: "gpt-6.1-sol", priority: 5, visibility: "list" }, { slug: "gpt-reserve", priority: 0, visibility: "hide" },
  { slug: "gpt-6.2-sol", priority: 1, visibility: "list" }, { slug: "gpt-6.2-astra", priority: 2, visibility: "list" },
] });
test("startThread in a Codex sandbox starts a Codex thread on the first model Codex lists there", async () => {
  const b = fakeBox([CATALOG, ok({ threadId: T, runId: "run:1", status: "completed", reply: "pong" })], { agent: "codex" });
  const r = await startThread(b, { prompt: "p", effort: "low", wait: true });
  assert.deepEqual(b.execed[0]![0], ["codex", "debug", "models"]);
  assert.deepEqual(b.execed[1]![0], ["t3", "thread", "start", "--provider", "codex", "--model", "gpt-6.2-sol",
    "--option", "reasoningEffort=low", "--wait", "--json", "--", "/home/agent/workspace", "p"]);
  assert.deepEqual(r, { thread: T, run: "run:1", agent: "codex", model: "gpt-6.2-sol", status: "completed", reply: "pong", exitCode: 0 });
});
test("startThread in a Codex sandbox takes the model given, and reads no catalog", async () => {
  const b = fakeBox([ok({ threadId: T, runId: "run:1" })], { agent: "codex" });
  const r = await startThread(b, { prompt: "p", model: "gpt-6.1-sol" });
  assert.deepEqual(b.execed.map(([argv]) => argv.slice(0, 7)), [["t3", "thread", "start", "--provider", "codex", "--model", "gpt-6.1-sol"]]);
  assert.equal(r.model, "gpt-6.1-sol");
});
test("a Codex catalog that can't be read or lists nothing asks for --model", async () => {
  for (const catalog of [{ exitCode: 1, stdout: "", stderr: "codex: not found" }, ok({ models: [{ slug: "x", priority: 1, visibility: "hide" }] }), { exitCode: 0, stdout: "{not json", stderr: "" }]) {
    const b = fakeBox([catalog], { agent: "codex" });
    await assert.rejects(startThread(b, { prompt: "p" }),
      (e: Ds9Error) => e.step === "thread" && /couldn't tell which model Codex runs in ds9-a/.test(e.message) && /Give one with --model/.test(e.message));
    assert.equal(b.execed.length, 1);
  }
});
test("startThread refuses a sandbox whose agent DS9 doesn't know, before any exec", async () => {
  const b = fakeBox([], { agentNamed: "shell" });
  await assert.rejects(startThread(b, { prompt: "p" }), (e: Ds9Error) => e.step === "thread" && /DS9 can't tell which agent ds9-a runs: its record says "shell"/.test(e.message));
  assert.equal(b.execed.length, 0);
});
test("a Codex sandbox without T3 says how to make one for Codex", async () => {
  const b = fakeBox([{ exitCode: 127, stdout: "", stderr: "sh: t3: not found" }], { agent: "codex" });
  await assert.rejects(startThread(b, { prompt: "p", model: "gpt-6.2-sol" }), /Make one with ds9 create --agent codex --t3/);
});
// With no --model the catalog is read first (about 840 KB, under a second): the thread start that finds no T3 needs the
// model. The no-T3 message still comes, not one about the model.
test("a Codex sandbox without T3, given no model, reads the catalog and then says how to make one", async () => {
  const b = fakeBox([CATALOG, { exitCode: 127, stdout: "", stderr: "sh: t3: not found" }], { agent: "codex" });
  await assert.rejects(startThread(b, { prompt: "p" }), /ds9-a has no T3 server\. Make one with ds9 create --agent codex --t3/);
  assert.deepEqual(b.execed.map(([argv]) => argv.slice(0, 3)), [["codex", "debug", "models"], ["t3", "thread", "start"]]);
});
