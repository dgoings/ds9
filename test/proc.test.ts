import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, spawnDetached, spawnRunner } from "../src/proc.ts";
import { Ds9Error } from "../src/errors.ts";
import { FakeRunner } from "./fakes.ts";

test("spawnRunner returns stdout, stderr and the exit code", async () => {
  const r = await spawnRunner(["node", "-e", "console.log('out'); console.error('err'); process.exit(3)"]);
  assert.deepEqual(r, { code: 3, stdout: "out\n", stderr: "err\n" });
});
test("spawnRunner passes input and env", async () => {
  const r = await spawnRunner(["node", "-e", "process.stdin.on('data', d => process.stdout.write(d + process.env.DS9_T))"], { input: "in-", env: { DS9_T: "env" } });
  assert.equal(r.stdout, "in-env");
});
test("a timeout is code 124", async () => {
  const r = await spawnRunner(["node", "-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 200 });
  assert.equal(r.code, 124); assert.match(r.stderr, /timed out after/);
});
// Whether the process with this pid has ended within ms.
async function gone(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    try { process.kill(pid, 0); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw e;
    }
    if (Date.now() > end) return false;
    await new Promise(r => setTimeout(r, 50));
  }
}
test("a timeout sends SIGTERM first, then SIGKILL to a command that ignores it", async () => {
  const r = await spawnRunner(["node", "-e", "console.error(process.pid); process.on('SIGTERM', () => console.error('term')); setInterval(() => {}, 1000)"], { timeoutMs: 300 });
  assert.equal(r.code, 124);
  assert.match(r.stderr, /\nterm\n/);
  assert.ok(await gone(Number(r.stderr.split("\n")[0]), 0));
});
// T3's list prints its answer, then can stay up for seconds on a connection to a peer that doesn't answer.
test("doneWhen returns once the output is complete, and stops the command", async () => {
  const start = Date.now();
  const r = await spawnRunner(["node", "-e", "console.error(process.pid); process.stdout.write('[1,'); setTimeout(() => process.stdout.write('2]'), 100); setTimeout(() => process.stdout.write(' late'), 5000)"], {
    doneWhen: out => out.endsWith("]"),
  });
  assert.equal(r.code, 0); assert.equal(r.stdout, "[1,2]");
  assert.ok(Date.now() - start < 3000, `took ${Date.now() - start} ms`);
  assert.ok(await gone(Number(r.stderr.trim()), 1000), "the command is still running");
});
test("doneWhen stops a command that ignores SIGTERM with SIGKILL", async () => {
  const r = await spawnRunner(["node", "-e", "process.on('SIGTERM', () => {}); console.error(process.pid); process.stdout.write('[]'); setInterval(() => {}, 1000)"], {
    doneWhen: out => out.endsWith("]"),
  });
  assert.equal(r.code, 0);
  const pid = Number(r.stderr.trim());
  assert.equal(await gone(pid, 500), false, "SIGTERM was ignored, so it should still run for a moment");
  assert.ok(await gone(pid, 3000), "the command is still running");
});
test("a command that exits right after complete output keeps its exit code", async () => {
  const r = await spawnRunner(["node", "-e", "process.stdout.write('[]'); process.exitCode = 3"], { doneWhen: out => out.endsWith("]") });
  assert.deepEqual(r, { code: 3, stdout: "[]", stderr: "" });
});
test("without complete output, doneWhen waits for the exit as before", async () => {
  const r = await spawnRunner(["node", "-e", "process.stdout.write('[1,'); process.exit(2)"], { doneWhen: out => out.endsWith("]") });
  assert.deepEqual(r, { code: 2, stdout: "[1,", stderr: "" });
});
test("with doneWhen and a timeout, output that never becomes complete is code 124", async () => {
  const r = await spawnRunner(["node", "-e", "process.stdout.write('[1,'); setInterval(() => {}, 1000)"], { doneWhen: out => out.endsWith("]"), timeoutMs: 300 });
  assert.equal(r.code, 124); assert.equal(r.stdout, "[1,"); assert.match(r.stderr, /timed out after/);
});
test("a missing program is a Ds9Error, not a crash", async () => {
  await assert.rejects(spawnRunner(["ds9-no-such-program"]), (e: Ds9Error) => e.step === "spawn");
});
test("check throws with the step and never with env values or stdin", async () => {
  const fake = new FakeRunner([[["sbx", "exec"], { code: 1, stderr: "boom" }]]);
  await assert.rejects(check(fake.run, "exec", ["sbx", "exec", "ds9-a"], { env: { TOKEN: "s3cret" }, input: "s3cret-too" }), (e: Ds9Error) =>
    e.step === "exec" && e.message.includes("exited 1: boom") && !e.message.includes("s3cret") && !e.command!.includes("s3cret"));
});
test("FakeRunner uses each answer once, in order, and records calls", async () => {
  const fake = new FakeRunner([[["a"], { stdout: "1" }], [["a"], { stdout: "2" }]]);
  assert.equal((await fake.run(["a", "x"])).stdout, "1"); assert.equal((await fake.run(["a"])).stdout, "2");
  assert.equal((await fake.run(["a"])).stdout, ""); assert.equal(fake.calls.length, 3);
});
test("spawnDetached starts a command that outlives the call, and a missing program is a spawn error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds9-detach-"));
  try {
    const file = join(dir, "done");
    await spawnDetached(["sh", "-c", `sleep 0.2; echo $DS9_T > "${file}"`], { env: { DS9_T: "late" } });
    assert.equal(existsSync(file), false);
    for (let i = 0; i < 50 && !existsSync(file); i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(readFileSync(file, "utf8"), "late\n");
    await assert.rejects(spawnDetached(["ds9-no-such-program", "x"]), (e: Ds9Error) => e.step === "spawn" && /could not start ds9-no-such-program/.test(e.message));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("with terminal, the command gets this process's stdin, stdout and stderr, and nothing is captured", async () => {
  // Run in a child, so what the command writes lands in that child's stdout and stderr, which this test reads.
  const proc = new URL("../src/proc.ts", import.meta.url).href;
  const script = `import { spawnRunner } from ${JSON.stringify(proc)};
const r = await spawnRunner(["sh", "-c", "read x; echo got-$x; echo err >&2; exit 3"], { terminal: true });
process.stdout.write(JSON.stringify(r) + "\\n");`;
  const r = await spawnRunner([process.execPath, "--input-type=module", "-e", script], { input: "typed\n" });
  assert.equal(r.stdout, 'got-typed\n{"code":3,"stdout":"","stderr":""}\n');
  assert.equal(r.stderr, "err\n");
});

// DS9's only Claude sign-ins are sbx's: a Claude token in DS9's own environment never reaches a command it runs.
test("a CLAUDE_CODE_OAUTH_TOKEN in DS9's environment, or in the env given, never reaches the command", async () => {
  const before = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-fromtheenvironment";
  try {
    const show = ["sh", "-c", "echo ${CLAUDE_CODE_OAUTH_TOKEN-unset} $DS9_T"];
    assert.equal((await spawnRunner(show)).stdout, "unset\n");
    assert.equal((await spawnRunner(show, { env: { DS9_T: "kept", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-given" } })).stdout, "unset kept\n");
    const dir = mkdtempSync(join(tmpdir(), "ds9-proc-env-"));
    const file = join(dir, "env");
    await spawnDetached(["sh", "-c", `echo \${CLAUDE_CODE_OAUTH_TOKEN-unset} > ${file}`]);
    for (let i = 0; i < 100 && !existsSync(file); i++) await new Promise(r => setTimeout(r, 20));
    await new Promise(r => setTimeout(r, 50));
    assert.equal(readFileSync(file, "utf8"), "unset\n");
    rmSync(dir, { recursive: true, force: true });
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = before;
  }
});

// sbx falls back to a host OPENAI_API_KEY when it has no ChatGPT sign-in, so DS9 never passes one on either
// (docs/spikes.md, "Codex as a second agent", Where `src/` assumes Claude).
test("an OPENAI_API_KEY in DS9's environment, or in the env given, never reaches the command", async () => {
  const before = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-fromtheenvironment";
  try {
    const show = ["sh", "-c", "echo ${OPENAI_API_KEY-unset} $DS9_T"];
    assert.equal((await spawnRunner(show)).stdout, "unset\n");
    assert.equal((await spawnRunner(show, { env: { DS9_T: "kept", OPENAI_API_KEY: "sk-given" } })).stdout, "unset kept\n");
    const dir = mkdtempSync(join(tmpdir(), "ds9-proc-env-"));
    const file = join(dir, "env");
    await spawnDetached(["sh", "-c", `echo \${OPENAI_API_KEY-unset} > ${file}`]);
    for (let i = 0; i < 100 && !existsSync(file); i++) await new Promise(r => setTimeout(r, 20));
    await new Promise(r => setTimeout(r, 50));
    assert.equal(readFileSync(file, "utf8"), "unset\n");
    rmSync(dir, { recursive: true, force: true });
  } finally {
    if (before === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = before;
  }
});
