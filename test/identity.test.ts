import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeDs9, type Deps } from "../src/core.ts";
import { createDs9, machineGitIdentity } from "../src/index.ts";
import type { ExecResult } from "../src/types.ts";
import { FakeBackend, FakeCloudApi, FakeRunner } from "./fakes.ts";

const ok = (stdout = ""): ExecResult => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr = ""): ExecResult => ({ exitCode: 1, stdout: "", stderr });
const NONE = "ds9-a has no Git identity, so commits there will fail. Pass git: { name, email }, or set one on this machine with git config --global.";

let local: FakeBackend;
const build = (extra: Partial<Deps> = {}) => makeDs9({ local, ...extra });
const execs = () => local.calls.filter(c => c[0] === "exec").map(c => (c[2] as string[]).join(" "));

beforeEach(() => { local = new FakeBackend("local"); });

test("create gives a new sandbox the caller's Git identity", async () => {
  local.execAnswers = [ok(), fail()]; // mkdir, then the probe
  const box = await build().create({ where: "local", name: "ds9-a", git: { name: "A B", email: "a@b.c" } });
  assert.deepEqual(execs().slice(-3), [
    "git config --global user.email",
    "git config --global user.name A B",
    "git config --global user.email a@b.c",
  ]);
  assert.deepEqual(box.warnings, []);
});
test("an identity without a name sets only the email", async () => {
  local.execAnswers = [ok(), fail()];
  const box = await build().create({ where: "local", name: "ds9-a", git: { email: "a@b.c" } });
  assert.deepEqual(execs().slice(-2), ["git config --global user.email", "git config --global user.email a@b.c"]);
  assert.equal(execs().filter(c => c.includes("user.name")).length, 0);
  assert.deepEqual(box.warnings, []);
});
test("a sandbox that has an identity keeps it", async () => {
  local.execAnswers = [ok(), ok("x@y.z\n")];
  const box = await build().create({ where: "local", name: "ds9-a", git: { name: "A B", email: "a@b.c" } });
  assert.equal(execs().at(-1), "git config --global user.email");
  assert.equal(execs().length, 2);
  assert.deepEqual(box.warnings, []);
});
test("the machine's identity is used when the caller gives none", async () => {
  local.execAnswers = [ok(), fail()];
  const box = await build({ gitIdentity: async () => ({ email: "m@n.o" }) }).create({ where: "local", name: "ds9-a" });
  assert.equal(execs().at(-1), "git config --global user.email m@n.o");
  assert.deepEqual(box.warnings, []);
});
test("the caller's identity wins over the machine's", async () => {
  local.execAnswers = [ok(), fail()];
  await build({ gitIdentity: async () => ({ email: "m@n.o" }) }).create({ where: "local", name: "ds9-a", git: { email: "a@b.c" } });
  assert.equal(execs().at(-1), "git config --global user.email a@b.c");
  assert.equal(execs().filter(c => c.includes("m@n.o")).length, 0);
});
test("with no identity anywhere, create warns", async () => {
  local.execAnswers = [ok(), fail()];
  const box = await build().create({ where: "local", name: "ds9-a" });
  assert.deepEqual(box.warnings, [NONE]);
  assert.equal(execs().length, 2);
});
test("a machine lookup that rejects counts as none", async () => {
  local.execAnswers = [ok(), fail()];
  const box = await build({ gitIdentity: async () => { throw new Error("boom"); } }).create({ where: "local", name: "ds9-a" });
  assert.deepEqual(box.warnings, [NONE]);
});
test("a failed write warns and keeps the sandbox", async () => {
  local.execAnswers = [ok(), fail(), ok(), fail("locked")]; // mkdir, probe, user.name, user.email
  const box = await build().create({ where: "local", name: "ds9-a", git: { name: "A B", email: "a@b.c" } });
  assert.equal(box.warnings.length, 1);
  assert.match(box.warnings[0]!, /couldn't set a Git identity in ds9-a \(.*locked.*\)/);
  assert.doesNotMatch(box.warnings[0]!, /a@b\.c|A B/);
  assert.equal(local.calls.filter(c => c[0] === "remove").length, 0);
  assert.equal(local.boxes.length, 1);
});
test("a probe that throws warns and keeps the sandbox", async () => {
  local.execAnswers = [ok(), new Error("gone")];
  const box = await build().create({ where: "local", name: "ds9-a", git: { email: "a@b.c" } });
  assert.match(box.warnings[0]!, /couldn't set a Git identity in ds9-a \(.*gone.*\)/);
  assert.equal(local.calls.filter(c => c[0] === "remove").length, 0);
});

test("machineGitIdentity reads the machine's Git config", async () => {
  const runner = new FakeRunner([
    [["git", "config", "--global", "user.email"], { stdout: " m@n.o\n" }],
    [["git", "config", "--global", "user.name"], { stdout: "M N\n" }],
  ]);
  assert.deepEqual(await machineGitIdentity(runner.run), { name: "M N", email: "m@n.o" });
});
test("machineGitIdentity is none without an email, and leaves out an empty name", async () => {
  assert.equal(await machineGitIdentity(new FakeRunner([[["git", "config", "--global", "user.email"], { code: 1 }]]).run), undefined);
  const runner = new FakeRunner([[["git", "config", "--global", "user.email"], { stdout: "m@n.o\n" }], [["git", "config", "--global", "user.name"], { code: 1 }]]);
  assert.deepEqual(await machineGitIdentity(runner.run), { email: "m@n.o" });
});
test("createDs9 gives a new sandbox the machine's identity", async () => {
  const runner = new FakeRunner([
    [["git", "config", "--global", "user.email"], { stdout: "m@n.o\n" }],
    [["git", "config", "--global", "user.name"], { stdout: "M N\n" }],
  ]);
  const api = new FakeCloudApi();
  const run = api.run.bind(api);
  api.run = async (id, argv, opts) => {
    const r = await run(id, argv, opts);
    return argv.join(" ") === "git config --global user.email" ? { ...r, exitCode: 1 } : r;
  };
  await createDs9({ runner: runner.run, cloudApi: api }).create({ where: "cloud", name: "ds9-a" });
  const ran = api.calls.filter(c => c[0] === "run").map(c => (c[2] as string[]).join(" "));
  assert.deepEqual(ran.slice(-3), [
    "git config --global user.email",
    "git config --global user.name M N",
    "git config --global user.email m@n.o",
  ]);
});
