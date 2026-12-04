import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentArgv, getAgent, startAgent, type AgentRun } from "../src/agent.ts";
import { Box } from "../src/box.ts";
import { startProc, type Target } from "../src/runs.ts";
import { spawnDetached, spawnRunner } from "../src/proc.ts";
import { Ds9Error, NoClaudeToken } from "../src/errors.ts";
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
const go = async (o: Partial<Parameters<typeof startAgent>[1]> = {}, target: Target = t): Promise<AgentRun> => {
  const run = await startAgent(target, { prompt: "ping", model: "m", token: "tok", cwd: root, ...o });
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
  assert.deepEqual(agentArgv({ prompt: "fix it", token: "tok" }),
    ["claude", "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--", "fix it"]);
});
test("the command names the model, closes on the prompt, and holds no token", () => {
  assert.deepEqual(agentArgv({ prompt: "fix it", model: "claude-sonnet-5-5", token: "tok" }),
    ["claude", "-p", "--model", "claude-sonnet-5-5", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--", "fix it"]);
  assert.deepEqual(agentArgv({ prompt: "- go", model: "m", token: "tok", effort: "low", resume: "abc", permissionMode: "plan" }).slice(-7),
    ["plan", "--resume", "abc", "--effort", "low", "--", "- go"]);
  assert.equal(agentArgv({ prompt: "p", token: "tok-secret" }).some(a => a.includes("tok-secret")), false);
});
test("a run gives its messages, its result and its session id", async () => {
  fakeClaude(printing([INIT, '{"type":"assistant","message":{"content":[{"type":"text","text":"pong"}]}}', RESULT]));
  const run = await go();
  assert.deepEqual(await run.wait({ pollMs: 20 }), { run: run.id, state: "exited", exitCode: 0, sessionId: "s-1", result: "pong", isError: false });
  const types: string[] = []; for await (const m of run.messages({ pollMs: 20 })) types.push(m.type);
  assert.deepEqual(types, ["system", "assistant", "result"]);
});
test("status names the model the CLI reported", async () => {
  fakeClaude(printing(['{"type":"system","subtype":"init","session_id":"s-1","model":"claude-sonnet-5-5"}', RESULT]));
  const run = await startAgent(t, { prompt: "ping", token: "tok", cwd: root }); started.push(run);
  assert.equal((await run.wait({ pollMs: 20 })).model, "claude-sonnet-5-5");
});
test("the token is in the process's environment and in no file of the run", async () => {
  fakeClaude(`printf '{"type":"result","result":"%s","is_error":false}\\n' "$CLAUDE_CODE_OAUTH_TOKEN"`);
  const run = await go({ token: "tok-123" });
  assert.equal((await run.wait({ pollMs: 20 })).result, "tok-123");
  const found = await spawnRunner(["grep", "-rl", "tok-123", join(t.runs, run.id)]);
  assert.deepEqual(found.stdout.trim().split("\n"), [join(t.runs, run.id, "stdout")]);
  assert.equal((await readFile(join(t.runs, run.id, "meta.json"), "utf8")).includes("tok-123"), false);
});
test("status while it runs has the session id and no result", async () => {
  fakeClaude(printing([INIT], "exec sleep 30"));
  const run = await go();
  for (let i = 0; i < 100 && (await run.status()).sessionId === undefined; i++) await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(await run.status(), { run: run.id, state: "running", sessionId: "s-1" });
  await run.proc.signal("KILL");
});
test("a CLI that exits without a result is an error with the end of stderr", async () => {
  fakeClaude(`${printing([INIT])}\necho boom >&2\nexit 1`);
  const run = await go();
  assert.deepEqual(await run.wait({ pollMs: 20 }), { run: run.id, state: "exited", exitCode: 1, sessionId: "s-1", isError: true, error: "boom\n" });
});
test("a result marked is_error is an error", async () => {
  fakeClaude(printing(['{"type":"result","result":"no","session_id":"s-1","is_error":true}']));
  const run = await go();
  assert.deepEqual(await run.wait({ pollMs: 20 }), { run: run.id, state: "exited", exitCode: 0, sessionId: "s-1", result: "no", isError: true });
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
  assert.deepEqual(await run.wait({ pollMs: 20 }), { run: run.id, state: "exited", exitCode: 0, sessionId: "s-1", result: "pong", isError: false, model: "m-1" });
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

for (const bad of [{ prompt: "" }, { model: "" }, { token: "" }, { model: "-x" }, { effort: "-x" }, { resume: "-x" }, { permissionMode: "-x" }, { prompt: "x".repeat(100_001) }] as Partial<Parameters<typeof startAgent>[1]>[]) {
  test(`refused before anything runs: ${Object.keys(bad)[0]}`, async () => {
    for (const where of ["local", "cloud"] as const) {
      const { box, backend } = fakeBox(where);
      await assert.rejects(box.agent({ prompt: "p", token: "tok-secret", ...bad }), (e: Ds9Error) => e.step === "agent" && !e.message.includes("tok-secret"));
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
  const run = await f.box.agent({ prompt: "p", token: "tok" });
  assert.deepEqual(run.warnings, []);
  assert.deepEqual(f.backend.calls.filter(c => c[0] === "renew"), [["renew", "ds9-a", 28_800_000]]);
  assert.ok(names(f.backend).indexOf("renew") < names(f.backend).indexOf("spawn"));
  f = fakeBox("cloud", { expiresAt: hoursAway(9) });
  await f.box.agent({ prompt: "p", token: "tok" });
  assert.deepEqual(names(f.backend).includes("renew"), false); assert.ok(names(f.backend).includes("spawn"));
  f = fakeBox("cloud", { expiresAt: hoursAway(9) });
  await f.box.agent({ prompt: "p", token: "tok", ttl: "12h" });
  assert.deepEqual(f.backend.calls.filter(c => c[0] === "renew"), [["renew", "ds9-a", 43_200_000]]);
  f = fakeBox("cloud");
  await f.box.agent({ prompt: "p", token: "tok" });
  assert.deepEqual(f.backend.calls.filter(c => c[0] === "renew"), [["renew", "ds9-a", 28_800_000]]);
});
test("a refused renewal is a warning, and the run still starts", async () => {
  let f = fakeBox("cloud", { expiresAt: "2026-11-27T13:00:00Z" });
  f.backend.fail.renew = new Error("must not exceed 86400 seconds");
  let run = await f.box.agent({ prompt: "p", token: "tok-secret" });
  assert.deepEqual(run.warnings, ["could not make ds9-a's time limit 8h: must not exceed 86400 seconds. The run stops when the sandbox does, at 2026-11-27T13:00:00Z"]);
  assert.ok(names(f.backend).includes("spawn"));
  f = fakeBox("cloud");
  f.backend.fail.renew = new Error("no");
  run = await f.box.agent({ prompt: "p", token: "tok-secret", ttl: "30h" });
  assert.deepEqual(run.warnings, ["could not make ds9-a's time limit 30h: no."]);
});
test("a local run renews nothing, and a ttl on one is refused", async () => {
  const f = fakeBox("local");
  await f.box.agent({ prompt: "p", token: "tok" });
  assert.equal(names(f.backend).includes("renew"), false); assert.ok(names(f.backend).includes("spawn"));
  const g = fakeBox("local");
  await assert.rejects(g.box.agent({ prompt: "p", token: "tok", ttl: "8h" }), (e: Ds9Error) => e.step === "agent" && /a local sandbox has no time limit/.test(e.message));
  assert.deepEqual(g.backend.calls, []);
});
test("a stopped cloud sandbox is refused with no renewal and no run", async () => {
  const f = fakeBox("cloud", { status: "stopped" });
  await assert.rejects(f.box.agent({ prompt: "p", token: "tok" }), (e: Ds9Error) => /ds9 start ds9-a --cloud/.test(e.message));
  await assert.rejects(f.box.agentRun(), (e: Ds9Error) => /ds9 start ds9-a --cloud/.test(e.message));
  assert.deepEqual(f.backend.calls, []);
});
test("the sign-in check is asked with the side, the token and the sandbox, and its refusal stops the run before anything runs", async () => {
  const asked: [string, string | undefined, { name: string; id: string }][] = [];
  const claudeSignIn = async (where: string, token: string | undefined, box: { name: string; id: string }): Promise<string | undefined> => { asked.push([where, token, box]); return "refused: a stored sign-in"; };
  const f = fakeBox("local", {}, { claudeSignIn });
  await assert.rejects(f.box.agent({ prompt: "p", token: "tok-secret" }), (e: Ds9Error) => e.step === "agent" && e.message === "refused: a stored sign-in");
  assert.deepEqual(f.backend.calls, []);
  const c = fakeBox("cloud", { expiresAt: hoursAway(9) }, { claudeSignIn });
  await assert.rejects(c.box.agent({ prompt: "p", token: "tok" }), /refused/);
  assert.deepEqual(c.backend.calls, []);
  assert.deepEqual(asked, [["local", "tok-secret", { name: "ds9-a", id: "ds9-a" }], ["cloud", "tok", { name: "ds9-a", id: "ds9-a" }]]);
});
test("a run goes on when the sign-in check lets it", async () => {
  const pass = async (): Promise<string | undefined> => undefined;
  const none = fakeBox("local", {}, { claudeSignIn: pass });
  await none.box.agent({ prompt: "p", token: "tok" });
  assert.ok(names(none.backend).includes("spawn"));
  const c = fakeBox("cloud", { expiresAt: hoursAway(9) }, { claudeSignIn: pass });
  await c.box.agent({ prompt: "p", token: "tok" });
  assert.ok(names(c.backend).includes("spawn"));
});
test("a sign-in check that couldn't tell lets the run go on, with its warning on the run", async () => {
  const unsure = async (): Promise<{ warning: string }> => ({ warning: "couldn't check for a stored Claude sign-in" });
  const c = fakeBox("cloud", { expiresAt: hoursAway(9) }, { claudeSignIn: unsure });
  const run = await c.box.agent({ prompt: "p", token: "tok" });
  assert.ok(names(c.backend).includes("spawn"));
  assert.deepEqual(run.warnings, ["couldn't check for a stored Claude sign-in"]);
});
// A Claude sign-in sbx stores reaches the sandbox through Docker's proxy, so a run that uses it gets no token at all.
test("a run the sign-in check gives sbx's sign-in gets no token, needs none, and says it uses sbx's", async () => {
  const sbx = async (): Promise<{ use: "sbx" }> => ({ use: "sbx" });
  for (const where of ["local", "cloud"] as const) {
    const withToken = fakeBox(where, { expiresAt: hoursAway(9) }, { claudeSignIn: sbx });
    const run = await withToken.box.agent({ prompt: "p", token: "tok-secret" });
    const spawn = withToken.backend.calls.find(c => c[0] === "spawn")!;
    assert.equal("env" in (spawn[3] as object), false, where);
    assert.equal(JSON.stringify(withToken.backend.calls).includes("tok-secret"), false, where);
    assert.equal(run.signIn, "sbx");
    const without = fakeBox(where, { expiresAt: hoursAway(9) }, { claudeSignIn: sbx });
    const bare = await without.box.agent({ prompt: "p" });
    assert.ok(names(without.backend).includes("spawn"));
    assert.equal(bare.signIn, "sbx");
  }
});
test("a run with the token says so", async () => {
  const f = fakeBox("local", {}, { claudeSignIn: async () => undefined });
  assert.equal((await f.box.agent({ prompt: "p", token: "tok" })).signIn, "token");
});
test("a run with no token and no sbx sign-in is refused before anything runs", async () => {
  const none = async (): Promise<undefined> => undefined;
  for (const [where, tools] of [["local", {}], ["local", { claudeSignIn: none }], ["cloud", { claudeSignIn: none }]] as const) {
    const f = fakeBox(where, { expiresAt: hoursAway(9) }, tools);
    await assert.rejects(f.box.agent({ prompt: "p" }), (e: Ds9Error) => e instanceof NoClaudeToken && e.step === "agent" && e.message.startsWith("no Claude token"));
    assert.deepEqual(f.backend.calls, [], where);
  }
  // The check's own reason stands.
  const why = async (): Promise<never> => { throw new NoClaudeToken(", and sbx has no stored Claude sign-in on this laptop"); };
  const f = fakeBox("local", {}, { claudeSignIn: why });
  await assert.rejects(f.box.agent({ prompt: "p" }), { message: "no Claude token, and sbx has no stored Claude sign-in on this laptop" });
});
test("an empty token is still refused", async () => {
  await assert.rejects(fakeBox("local").box.agent({ prompt: "p", token: "" }), /give a Claude token/);
});
test("the run Box.agent starts has the token in its environment only", async () => {
  const f = fakeBox("local");
  await f.box.agent({ prompt: "p", token: "tok-secret", label: "x" });
  const spawn = f.backend.calls.find(c => c[0] === "spawn")!;
  assert.deepEqual((spawn[3] as { env: unknown }).env, { CLAUDE_CODE_OAUTH_TOKEN: "tok-secret" });
  assert.equal(JSON.stringify([spawn[2], f.backend.calls.filter(c => c[0] === "exec")]).includes("tok-secret"), false);
});
