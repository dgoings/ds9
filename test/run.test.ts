import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeDs9, type Ds9 } from "../src/core.ts";
import { Ds9Error } from "../src/errors.ts";
import type { ExecResult } from "../src/types.ts";
import { FakeBackend } from "./fakes.ts";

const ok: ExecResult = { exitCode: 0, stdout: "", stderr: "" };
const hasIdentity: ExecResult = { exitCode: 0, stdout: "a@b.c\n", stderr: "" };
// create runs two execs before the command: mkdir, then the Git identity probe
const SETUP: ExecResult[] = [ok, hasIdentity];

let local: FakeBackend;
let ds9: Ds9;
beforeEach(() => {
  local = new FakeBackend("local");
  ds9 = makeDs9({ local });
  local.execAnswers = [...SETUP];
});

test("run creates, runs, reads refused hosts and removes", async () => {
  local.execAnswers = [...SETUP, { exitCode: 3, stdout: "out", stderr: "err" }];
  local.logs = [
    { reached: [], blocked: [{ host: "old.io:443", count: 4 }] },
    { reached: [], blocked: [{ host: "old.io:443", count: 4 }, { host: "b.io:443", count: 1 }] },
  ];
  const out = await ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["npm", "test"], env: { CI: "1" } });
  assert.deepEqual(out, { exitCode: 3, stdout: "out", stderr: "err", box: "ds9-a", kept: false, blocked: [{ host: "b.io:443", count: 1 }], warnings: [] });
  assert.deepEqual(local.calls.map(c => c[0]).filter(m => m !== "list"), ["create", "exec", "exec", "networkLog", "exec", "networkLog", "remove"]);
  assert.deepEqual(local.calls.at(-1), ["remove", "ds9-a"]);   // and no exec for a backup before it
  const command = local.calls.filter(c => c[0] === "exec")[2]!;
  assert.deepEqual(command.slice(2), [["npm", "test"], { cwd: "/home/agent/workspace", env: { CI: "1" } }]);
});
test("cwd and timeout reach the command, and truncated is passed through", async () => {
  local.execAnswers = [...SETUP, { exitCode: 0, stdout: "x", stderr: "", truncated: true }];
  const out = await ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["ls"], cwd: "/tmp", timeoutMs: 5000 });
  assert.equal(out.truncated, true);
  assert.deepEqual(local.calls.filter(c => c[0] === "exec")[2]!.slice(2), [["ls"], { cwd: "/tmp", timeoutMs: 5000 }]);
});
test("the create's warnings are carried into the outcome", async () => {
  local.execAnswers = [ok, { exitCode: 3, stdout: "", stderr: "" }];   // mkdir, then the identity, which finds none and has none to give
  const out = await ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["true"] });
  assert.equal(out.warnings.length, 1);
  assert.match(out.warnings[0]!, /ds9-a has no Git identity/);
});
test("keep leaves the sandbox", async () => {
  const out = await ds9.run({ agent: "claude", where: "local", command: ["true"], keep: true });
  assert.equal(out.kept, true);
  assert.equal(local.calls.some(c => c[0] === "remove"), false);
});
test("an empty command is refused before anything is created", async () => {
  await assert.rejects(ds9.run({ agent: "claude", where: "local", command: [] }), (e: Ds9Error) => e.step === "run");
  assert.equal(local.calls.length, 0);
});
test("when exec throws, the sandbox is removed and the error passed on", async () => {
  local.execAnswers = [...SETUP, new Ds9Error("exec", "timed out")];
  await assert.rejects(ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["x"] }), /timed out/);
  assert.deepEqual(local.calls.at(-1), ["remove", "ds9-a"]);
});
test("when exec throws and keep is set, the sandbox stays", async () => {
  local.execAnswers = [...SETUP, new Ds9Error("exec", "timed out")];
  await assert.rejects(ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["x"], keep: true }), /timed out/);
  assert.equal(local.calls.some(c => c[0] === "remove"), false);
});
test("a run whose command and cleanup both fail names the sandbox", async () => {
  local.execAnswers = [...SETUP, new Ds9Error("exec", "timed out")];
  local.fail.remove = new Error("busy");
  await assert.rejects(ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["x"] }), (e: unknown) =>
    e instanceof Ds9Error && e.step === "run" && /timed out/.test(e.message) && e.cause instanceof Ds9Error && JSON.stringify(e.leftBehind) === '["ds9-a"]');
});
test("a kept run whose command fails names the sandbox", async () => {
  local.execAnswers = [...SETUP, new Ds9Error("exec", "timed out")];
  await assert.rejects(ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["x"], keep: true }), (e: unknown) =>
    e instanceof Ds9Error && e.step === "run" && /timed out/.test(e.message) && JSON.stringify(e.leftBehind) === '["ds9-a"]');
  assert.equal(local.calls.some(c => c[0] === "remove"), false);
});
test("a failed removal still returns the result, marked kept", async () => {
  local.fail.remove = new Error("busy");
  const out = await ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["true"] });
  assert.equal(out.kept, true);
  assert.match(out.warnings[0]!, /ds9-a/);
});
test("a failed log read is one warning, not a failure", async () => {
  local.fail.networkLog = new Error("lag");
  const out = await ds9.run({ agent: "claude", where: "local", command: ["true"] });
  assert.deepEqual(out.blocked, []);
  assert.equal(out.warnings.length, 1);
});
