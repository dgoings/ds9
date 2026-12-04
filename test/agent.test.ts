import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentArgv, getAgent, shown, startAgent, type AgentRun } from "../src/agent.ts";
import { Box } from "../src/box.ts";
import { startProc, type Target } from "../src/runs.ts";
import { spawnDetached, spawnRunner } from "../src/proc.ts";
import { Ds9Error, NoSignIn } from "../src/errors.ts";
import type { BoxInfo, ExecResult, Where } from "../src/types.ts";
import { FakeBackend } from "./fakes.ts";

let root: string;
let bin: string;
let t: Target;
let oldPath: string | undefined;
const started: AgentRun[] = [];

// A Target over this machine's sh: the run folders live in a temp folder.
function hostTarget(sub = "runs"): Target {
  return {
    name: "host", runs: join(root, sub),
    exec: (argv, opts) => spawnRunner(argv, opts?.input === undefined ? {} : { input: opts.input }).then(r => ({ exitCode: r.code, stdout: r.stdout, stderr: r.stderr })),
    spawn: (argv, opts) => spawnDetached(argv, opts?.env === undefined ? undefined : { env: opts.env }),
    write: (path, data) => writeFile(path, data),
  };
}
// A `claude` on the temp PATH. `body` is the shell script after the first line.
const fakeClaude = (body: string): void => { writeFileSync(join(bin, "claude"), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, "claude"), 0o755); };
const printing = (lines: string[], tail = ""): string => `${lines.map(l => `printf '%s\\n' '${l}'`).join("\n")}\n${tail}`;
const go = async (o: Partial<Parameters<typeof startAgent>[2]> = {}, target: Target = t): Promise<AgentRun> => {
  const run = await startAgent(target, "claude", { prompt: "ping", model: "m", cwd: root, ...o });
  started.push(run);
  return run;
};

before(() => {
  root = mkdtempSync(join(tmpdir(), "ds9-agent-"));
  bin = join(root, "bin");
  mkdirSync(bin);
  oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath ?? ""}`;
  t = hostTarget();
});
after(async () => {
  for (const r of started) { try { if ((await r.proc.state()).state === "running") await r.proc.signal("KILL"); } catch { /* already gone */ } }
  if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
  rmSync(root, { recursive: true, force: true });
});

const INIT = '{"type":"system","subtype":"init","session_id":"s-1"}';
const RESULT = '{"type":"result","result":"pong","session_id":"s-1","is_error":false}';

test("the command with no model leaves the choice to the CLI", () => {
  assert.deepEqual(agentArgv("claude", { prompt: "fix it" }),
    ["claude", "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--", "fix it"]);
});
test("the command names the model and closes on the prompt", () => {
  assert.deepEqual(agentArgv("claude", { prompt: "fix it", model: "claude-sonnet-5-5" }),
    ["claude", "-p", "--model", "claude-sonnet-5-5", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--", "fix it"]);
  assert.deepEqual(agentArgv("claude", { prompt: "- go", model: "m", effort: "low", resume: "abc", permissionMode: "plan" }).slice(-7),
    ["plan", "--resume", "abc", "--effort", "low", "--", "- go"]);
  assert.equal(agentArgv("claude", { prompt: "p" }).some(a => a.includes("tok-secret")), false);
});
test("a run gives its messages, its result and its session id", async () => {
  fakeClaude(printing([INIT, '{"type":"assistant","message":{"content":[{"type":"text","text":"pong"}]}}', RESULT]));
  const run = await go();
  assert.deepEqual(await run.wait({ pollMs: 20 }), { run: run.id, agent: "claude", state: "exited", exitCode: 0, sessionId: "s-1", result: "pong", isError: false, model: "m" });
  const types: string[] = []; for await (const m of run.messages({ pollMs: 20 })) types.push(m.type);
  assert.deepEqual(types, ["system", "assistant", "result"]);
});
// The model the CLI reports, else the one the run was given.
test("status names the model the CLI reported", async () => {
  fakeClaude(printing(['{"type":"system","subtype":"init","session_id":"s-1","model":"claude-sonnet-5-5"}', RESULT]));
  const run = await startAgent(t, "claude", { prompt: "ping", cwd: root }); started.push(run);
  assert.equal((await run.wait({ pollMs: 20 })).model, "claude-sonnet-5-5");
});
// DS9's only Claude sign-ins are sbx's: a run gets no Claude token, even with one in DS9's own environment.
test("a run gets no Claude token in its environment, even with one in DS9's", async () => {
  const before = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-indsnine";
  try {
    fakeClaude(`printf '{"type":"result","result":"%s","is_error":false}\\n' "\${CLAUDE_CODE_OAUTH_TOKEN-unset}"`);
    const run = await go();
    assert.equal((await run.wait({ pollMs: 20 })).result, "unset");
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = before;
  }
});
test("status while it runs has the session id and no result", async () => {
  fakeClaude(printing([INIT], "exec sleep 30"));
  const run = await go();
  for (let i = 0; i < 100 && (await run.status()).sessionId === undefined; i++) await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(await run.status(), { run: run.id, agent: "claude", state: "running", sessionId: "s-1", model: "m" });
  await run.proc.signal("KILL");
});
test("a CLI that exits without a result is an error with the end of stderr", async () => {
  fakeClaude(`${printing([INIT])}\necho boom >&2\nexit 1`);
  const run = await go();
  assert.deepEqual(await run.wait({ pollMs: 20 }), { run: run.id, agent: "claude", state: "exited", exitCode: 1, sessionId: "s-1", model: "m", isError: true, error: "boom\n" });
});
test("a result marked is_error is an error", async () => {
  fakeClaude(printing(['{"type":"result","result":"no","session_id":"s-1","is_error":true}']));
  const run = await go();
  assert.deepEqual(await run.wait({ pollMs: 20 }), { run: run.id, agent: "claude", state: "exited", exitCode: 0, sessionId: "s-1", result: "no", model: "m", isError: true });
});
test("a line that is not JSON is skipped", async () => {
  fakeClaude(printing(["not json", "[1,2]", '{"no":"type"}', INIT, "{broken", RESULT]));
  const run = await go();
  assert.equal((await run.wait({ pollMs: 20 })).result, "pong");
  const types: string[] = []; for await (const m of run.messages({ pollMs: 20 })) types.push(m.type);
  assert.deepEqual(types, ["system", "result"]);
});
test("a run whose process is gone is an error that says so", async () => {
  fakeClaude("exec sleep 60");
  const run = await go(); const dir = join(t.runs, run.id);
  await spawnRunner(["kill", "-KILL", (await readFile(join(dir, "pid"), "utf8")).trim()]);
  await run.proc.wait({ pollMs: 20 }); await unlink(join(dir, "exit")).catch(() => {});
  const s = await run.status();
  assert.equal(s.state, "lost"); assert.equal(s.isError, true); assert.match(s.error!, /stopped or moved/);
});
test("a big output still gives the last result and the first model", async () => {
  fakeClaude(`printf '%s\\n' '{"type":"system","subtype":"init","session_id":"s-1","model":"m-1"}'\nyes '{"type":"filler","text":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}' | head -n 20000\nprintf '%s\\n' '${RESULT}'`);
  const run = await go();
  assert.deepEqual(await run.wait({ pollMs: 20 }), { run: run.id, agent: "claude", state: "exited", exitCode: 0, sessionId: "s-1", result: "pong", isError: false, model: "m-1" });
});
test("getAgent with no id is the newest agent run, and a plain process is not one", async () => {
  const own = hostTarget("runs-own");
  await assert.rejects(getAgent(own), (e: Ds9Error) => e.step === "agent" && e.message === "no agent run in host");
  fakeClaude(printing([RESULT]));
  const a = await go({}, own);
  await new Promise(r => setTimeout(r, 1100));
  const b = await go({}, own);
  const plain = await startProc(own, ["sh", "-c", "true"]);
  assert.equal((await getAgent(own)).id, b.id);
  assert.equal((await getAgent(own, a.id)).id, a.id);
  await assert.rejects(getAgent(own, plain.id), (e: Ds9Error) => e.step === "agent");
});

for (const bad of [{ prompt: "" }, { model: "" }, { model: "-x" }, { effort: "-x" }, { resume: "-x" }, { permissionMode: "-x" }, { prompt: "x".repeat(100_001) }] as Partial<Parameters<typeof startAgent>[2]>[]) {
  test(`refused before anything runs: ${Object.keys(bad)[0]}`, async () => {
    for (const where of ["local", "cloud"] as const) {
      const { box, backend } = fakeBox(where);
      await assert.rejects(box.agent({ prompt: "p", ...bad }), (e: Ds9Error) => e.step === "agent");
      assert.deepEqual(backend.calls.map(c => c[0]), []);
    }
  });
}

const ok: ExecResult = { exitCode: 0, stdout: "", stderr: "" };
function fakeBox(where: Where, over: Partial<BoxInfo> = {}, tools: ConstructorParameters<typeof Box>[4] = {}): { box: Box; backend: FakeBackend } {
  const backend = new FakeBackend(where);
  backend.execAnswers = [ok, { ...ok, stdout: "running\n" }];
  const info: BoxInfo = { name: "ds9-a", where, id: "ds9-a", status: "running", network: "open", ...over };
  return { box: new Box(info, backend, undefined, [], tools), backend };
}
const hoursAway = (h: number): string => new Date(Date.now() + h * 3_600_000).toISOString();
const names = (b: FakeBackend): unknown[] => b.calls.map(c => c[0]);

test("a cloud run renews a time limit that ends too soon, and leaves a long one alone", async () => {
  let f = fakeBox("cloud", { expiresAt: hoursAway(1) });
  const run = await f.box.agent({ prompt: "p" });
  assert.deepEqual(run.warnings, []);
  assert.deepEqual(f.backend.calls.filter(c => c[0] === "renew"), [["renew", "ds9-a", 28_800_000]]);
  assert.ok(names(f.backend).indexOf("renew") < names(f.backend).indexOf("spawn"));
  f = fakeBox("cloud", { expiresAt: hoursAway(9) });
  await f.box.agent({ prompt: "p" });
  assert.deepEqual(names(f.backend).includes("renew"), false); assert.ok(names(f.backend).includes("spawn"));
  f = fakeBox("cloud", { expiresAt: hoursAway(9) });
  await f.box.agent({ prompt: "p", ttl: "12h" });
  assert.deepEqual(f.backend.calls.filter(c => c[0] === "renew"), [["renew", "ds9-a", 43_200_000]]);
  f = fakeBox("cloud");
  await f.box.agent({ prompt: "p" });
  assert.deepEqual(f.backend.calls.filter(c => c[0] === "renew"), [["renew", "ds9-a", 28_800_000]]);
});
test("a refused renewal is a warning, and the run still starts", async () => {
  let f = fakeBox("cloud", { expiresAt: "2026-11-27T13:00:00Z" });
  f.backend.fail.renew = new Error("must not exceed 86400 seconds");
  let run = await f.box.agent({ prompt: "p" });
  assert.deepEqual(run.warnings, ["could not make ds9-a's time limit 8h: must not exceed 86400 seconds. The run stops when the sandbox does, at 2026-11-27T13:00:00Z"]);
  assert.ok(names(f.backend).includes("spawn"));
  f = fakeBox("cloud");
  f.backend.fail.renew = new Error("no");
  run = await f.box.agent({ prompt: "p", ttl: "30h" });
  assert.deepEqual(run.warnings, ["could not make ds9-a's time limit 30h: no."]);
});
test("a local run renews nothing, and a ttl on one is refused", async () => {
  const f = fakeBox("local");
  await f.box.agent({ prompt: "p" });
  assert.equal(names(f.backend).includes("renew"), false); assert.ok(names(f.backend).includes("spawn"));
  const g = fakeBox("local");
  await assert.rejects(g.box.agent({ prompt: "p", ttl: "8h" }), (e: Ds9Error) => e.step === "agent" && /a local sandbox has no time limit/.test(e.message));
  assert.deepEqual(g.backend.calls, []);
});
test("a stopped cloud sandbox is refused with no renewal and no run", async () => {
  const f = fakeBox("cloud", { status: "stopped" });
  await assert.rejects(f.box.agent({ prompt: "p" }), (e: Ds9Error) => /ds9 start ds9-a --cloud/.test(e.message));
  await assert.rejects(f.box.agentRun(), (e: Ds9Error) => /ds9 start ds9-a --cloud/.test(e.message));
  assert.deepEqual(f.backend.calls, []);
});
test("the sign-in check is asked with the side and the sandbox, and its refusal stops the run before anything runs", async () => {
  const asked: [string, string, { name: string; id: string }][] = [];
  const signIn = async (agent: string, where: string, box: { name: string; id: string }): Promise<void> => {
    asked.push([agent, where, box]);
    throw new NoSignIn("claude", "no Claude sign-in: sbx has none on this laptop. Run: ds9 login claude");
  };
  const f = fakeBox("local", {}, { signIn });
  await assert.rejects(f.box.agent({ prompt: "p" }), (e: Ds9Error) => e instanceof NoSignIn && e.step === "agent" && e.message === "no Claude sign-in: sbx has none on this laptop. Run: ds9 login claude");
  assert.deepEqual(f.backend.calls, []);
  const c = fakeBox("cloud", { expiresAt: hoursAway(9) }, { signIn });
  await assert.rejects(c.box.agent({ prompt: "p" }), /no Claude sign-in/);
  assert.deepEqual(c.backend.calls, []);
  assert.deepEqual(asked, [["claude", "local", { name: "ds9-a", id: "ds9-a" }], ["claude", "cloud", { name: "ds9-a", id: "ds9-a" }]]);
});
// sbx's sign-in reaches the sandbox through Docker's proxy, so a run gets no token at all.
test("a run the sign-in check lets go on starts with no Claude token in its environment", async () => {
  const pass = async (): Promise<void> => {};
  for (const where of ["local", "cloud"] as const) {
    const f = fakeBox(where, { expiresAt: hoursAway(9) }, { signIn: pass });
    const run = await f.box.agent({ prompt: "p", label: "x" });
    const spawn = f.backend.calls.find(c => c[0] === "spawn")!;
    assert.equal("env" in (spawn[3] as object), false, where);
    assert.deepEqual(run.warnings, []);
  }
});

// Codex: `codex exec --json`, whose events are thread.started, item.* and turn.completed or turn.failed (docs/spikes.md,
// "Codex as a second agent", 4 and 5).
const fakeCodex = (body: string): void => { writeFileSync(join(bin, "codex"), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, "codex"), 0o755); };
const STARTED = '{"type":"thread.started","thread_id":"t-1"}';
const SAID = (text: string): string => `{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"${text}"}}`;
const DONE = '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}';
const goCodex = async (o: Partial<Parameters<typeof startAgent>[2]> = {}): Promise<AgentRun> => {
  const run = await startAgent(t, "codex", { prompt: "ping", cwd: root, ...o });
  started.push(run);
  return run;
};

test("the Codex command: exec --json with its checks off, the model and effort when given, and the prompt after --", () => {
  assert.deepEqual(agentArgv("codex", { prompt: "fix it" }),
    ["codex", "exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "--", "fix it"]);
  assert.deepEqual(agentArgv("codex", { prompt: "- go", model: "gpt-x", effort: "low" }),
    ["codex", "exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "-m", "gpt-x", "-c", "model_reasoning_effort=low", "--", "- go"]);
  assert.deepEqual(agentArgv("codex", { prompt: "again", resume: "t-1", model: "gpt-x" }),
    ["codex", "exec", "resume", "--json", "--dangerously-bypass-approvals-and-sandbox", "-m", "gpt-x", "--", "t-1", "again"]);
});
test("a Codex run gives its session, its last message as the result, and the model it was given", async () => {
  fakeCodex(printing([STARTED, '{"type":"turn.started"}', SAID("on it"), '{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"ls"}}', SAID("done"), DONE]));
  const run = await goCodex({ model: "gpt-x" });
  assert.deepEqual(await run.wait({ pollMs: 20 }), { run: run.id, agent: "codex", state: "exited", exitCode: 0, sessionId: "t-1", result: "done", isError: false, model: "gpt-x" });
  assert.equal(run.proc.info.agent, "codex");
});
test("a failed Codex turn is an error with its message", async () => {
  fakeCodex(`${printing([STARTED, '{"type":"error","message":"Reconnecting... 1/5"}', '{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized"}}'])}\nexit 1`);
  const run = await goCodex();
  assert.deepEqual(await run.wait({ pollMs: 20 }), { run: run.id, agent: "codex", state: "exited", exitCode: 1, sessionId: "t-1", isError: true, error: "unexpected status 401 Unauthorized" });
});
test("a failed Codex turn with no message of its own is an error with the last error event's message", async () => {
  fakeCodex(`${printing([STARTED, '{"type":"error","message":"stream disconnected before completion"}', '{"type":"turn.failed","error":{}}'])}\nexit 1`);
  const run = await goCodex();
  assert.deepEqual(await run.wait({ pollMs: 20 }), { run: run.id, agent: "codex", state: "exited", exitCode: 1, sessionId: "t-1", isError: true, error: "stream disconnected before completion" });
  fakeCodex(`${printing([STARTED, '{"type":"turn.failed"}'])}\nexit 1`);
  const bare = await goCodex();
  const s = await bare.wait({ pollMs: 20 });
  assert.equal(s.isError, true);
  assert.equal(s.sessionId, "t-1");
});
test("a Codex run that ends with no turn event is an error with the end of stderr", async () => {
  fakeCodex("echo 'Error: thread/resume failed: no rollout found' >&2\nexit 1");
  const run = await goCodex();
  assert.deepEqual(await run.wait({ pollMs: 20 }), { run: run.id, agent: "codex", state: "exited", exitCode: 1, isError: true, error: "Error: thread/resume failed: no rollout found\n" });
});
// The model is not in Codex's stream: it is in the session's rollout (docs/spikes.md, "Codex as a second agent", 4).
test("a Codex run's model comes from its session when none was given, and a resume passes it on", async () => {
  const home = join(root, "codex-home");
  mkdirSync(join(home, "sessions", "2026", "12", "04"), { recursive: true });
  writeFileSync(join(home, "sessions", "2026", "12", "04", "rollout-2026-12-04T10-00-00-t-1.jsonl"),
    '{"type":"session_meta","payload":{"id":"t-1"}}\n{"type":"turn_context","payload":{"cwd":"/w","model":"gpt-old"}}\n{"type":"turn_context","payload":{"cwd":"/w","model":"gpt-6.2-sol"}}\n');
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    fakeCodex(printing([STARTED, SAID("hi"), DONE]));
    const run = await goCodex();
    assert.equal((await run.wait({ pollMs: 20 })).model, "gpt-6.2-sol");
    const resumed = await goCodex({ resume: "t-1", prompt: "again" });
    assert.deepEqual(resumed.proc.info.argv.slice(0, 7), ["codex", "exec", "resume", "--json", "--dangerously-bypass-approvals-and-sandbox", "-m", "gpt-6.2-sol"]);
    await resumed.wait({ pollMs: 20 });
    // A model given wins, and a session that isn't there passes none.
    assert.deepEqual((await goCodex({ resume: "t-1", model: "gpt-mine" })).proc.info.argv.slice(5, 7), ["-m", "gpt-mine"]);
    assert.equal((await goCodex({ resume: "t-gone" })).proc.info.argv.includes("-m"), false);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before;
  }
});
test("a Codex run is refused a permission mode, an effort that isn't one word, and a resume that isn't a session id", async () => {
  for (const bad of [{ permissionMode: "plan" }, { effort: "low high" }, { effort: 'low"\nx=1' }, { resume: "*" }, { resume: "01a2[0-9]*" }, { resume: "a?b" }, { resume: "x/y" }]) {
    await assert.rejects(startAgent(t, "codex", { prompt: "p", ...bad }), (e: Ds9Error) => e.step === "agent", JSON.stringify(bad));
  }
  await assert.rejects(startAgent(t, "codex", { prompt: "p", permissionMode: "plan" }), /--permission-mode is Claude's/);
  await assert.rejects(startAgent(t, "codex", { prompt: "p", resume: "*" }), /a Codex session id is letters, digits and dashes/);
});
test("what a follower shows of each agent's messages: the text, and the tools", () => {
  assert.deepEqual([...shown("claude", { type: "assistant", message: { content: [{ type: "text", text: "hi" }, { type: "tool_use", name: "Bash" }] } })],
    [{ text: "hi" }, { tool: "Bash" }]);
  assert.deepEqual([...shown("codex", JSON.parse(SAID("hi")))], [{ text: "hi" }]);
  assert.deepEqual([...shown("codex", { type: "item.started", item: { type: "command_execution", command: "ls -la" } })], []);
  assert.deepEqual([...shown("codex", { type: "item.completed", item: { type: "command_execution", command: "ls -la" } })], [{ tool: "command_execution" }]);
  assert.deepEqual([...shown("codex", { type: "item.completed", item: { type: "reasoning", text: "hmm" } })], []);
  assert.deepEqual([...shown("codex", JSON.parse(DONE))], []);
});
test("a run record without an agent reads as the CLI it ran", async () => {
  const own = hostTarget("runs-old");
  fakeCodex(printing([STARTED, SAID("x"), DONE]));
  const proc = await startProc(own, ["codex", "exec", "--json", "--", "p"], { kind: "agent" });
  await proc.wait({ pollMs: 20 });
  assert.equal((await (await getAgent(own, proc.id)).status()).agent, "codex");
});
test("a sandbox's run uses its recorded agent, and its sign-in check is asked for that agent", async () => {
  const asked: string[] = [];
  const signIn = async (agent: string): Promise<void> => { asked.push(agent); };
  for (const agent of ["codex", "claude", undefined] as const) {
    const f = fakeBox("local", agent === undefined ? {} : { agent }, { signIn });
    const run = await f.box.agent({ prompt: "p" });
    assert.equal(run.proc.info.argv[0], agent ?? "claude");
  }
  assert.deepEqual(asked, ["codex", "claude", "claude"]);
  // A record that names an agent DS9 doesn't know runs nothing, and asks for no sign-in.
  const other = fakeBox("local", { agentNamed: "gemini" }, { signIn });
  await assert.rejects(other.box.agent({ prompt: "p" }), (e: Ds9Error) => e.step === "agent" && /DS9 can't tell which agent ds9-a runs: its record says "gemini"/.test(e.message));
  assert.deepEqual(asked, ["codex", "claude", "claude"]);
  const f = fakeBox("local", { agent: "codex" }, { signIn });
  await assert.rejects(f.box.agent({ prompt: "p", permissionMode: "plan" }), (e: Ds9Error) => e.step === "agent" && /--permission-mode is Claude's/.test(e.message));
  assert.deepEqual(f.backend.calls, []);
});
