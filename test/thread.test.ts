import { test } from "node:test";
import assert from "node:assert/strict";
import type { Box } from "../src/box.ts";
import type { ExecOptions, ExecResult } from "../src/types.ts";
import { Ds9Error } from "../src/errors.ts";
import { sendThread, startThread, threadState, THREAD_MODEL } from "../src/thread.ts";

// A box that answers each exec with the next result, and records the commands.
function fakeBox(results: ExecResult[]): Box & { execed: [string[], ExecOptions][] } {
  const execed: [string[], ExecOptions][] = [];
  return {
    info: { name: "ds9-a", where: "local", id: "1", status: "running" },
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
  assert.deepEqual(r, { thread: T, run: "run:1", exitCode: 0 });
});

test("startThread passes the title, model, effort and wait", async () => {
  const b = fakeBox([ok({ threadId: T, runId: "run:1", status: "completed", reply: "pong", error: null })]);
  const r = await startThread(b, { prompt: "p", title: "Fix", model: "claude-haiku-5-5", effort: "low", wait: true });
  assert.deepEqual(b.execed[0]![0], ["t3", "thread", "start", "--title", "Fix", "--provider", "claudeAgent", "--model", "claude-haiku-5-5",
    "--option", "effort=low", "--wait", "--json", "--", "/home/agent/workspace", "p"]);
  assert.deepEqual(r, { thread: T, run: "run:1", status: "completed", reply: "pong", exitCode: 0 });
});

test("a run that failed or waits for an answer keeps T3's result and exit code", async () => {
  const b = fakeBox([{ exitCode: 1, stdout: JSON.stringify({ threadId: T, runId: "run:1", status: "failed", reply: null, error: "boom" }), stderr: "" }]);
  assert.deepEqual(await startThread(b, { prompt: "p", wait: true }), { thread: T, run: "run:1", status: "failed", error: "boom", exitCode: 1 });
});

test("a box without T3 says how to make one", async () => {
  const b = fakeBox([{ exitCode: 127, stdout: "", stderr: "sh: t3: not found" }]);
  await assert.rejects(startThread(b, { prompt: "p" }), (e: Ds9Error) => e.step === "thread" && /ds9-a has no T3 server\. Make one with ds9 create --t3/.test(e.message));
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
