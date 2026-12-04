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

// One exec sets the identity only when the sandbox has none: "$1" is the name, "$2" the email, each "" when not given.
const IDENTITY = 'e=$(git config --global user.email) && [ -n "$e" ] && exit 0; [ -n "$2" ] || exit 3; if [ -n "$1" ]; then git config --global user.name "$1" || exit 1; fi; git config --global user.email "$2"';
const identity = (name: string, email: string) => ["sh", "-c", IDENTITY, "sh", name, email].join(" ");
const none: ExecResult = { exitCode: 3, stdout: "", stderr: "" };

test("create gives a new sandbox the caller's Git identity in one exec", async () => {
  const box = await build().create({ agent: "claude", where: "local", name: "ds9-a", git: { name: "A B", email: "a@b.c" } });
  assert.deepEqual(execs(), ["mkdir -p /home/agent/workspace", identity("A B", "a@b.c")]);
  assert.deepEqual(box.warnings, []);
});
test("an identity without a name passes an empty name", async () => {
  const box = await build().create({ agent: "claude", where: "local", name: "ds9-a", git: { email: "a@b.c" } });
  assert.equal(execs().at(-1), identity("", "a@b.c"));
  assert.deepEqual(box.warnings, []);
});
test("the script keeps an identity that is there, and sets one only when given", async () => {
  // The script's own logic, run in a real shell against a stand-in git.
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "ds9-identity-"));
  const log = join(dir, "log");
  const git = join(dir, "git");
  // A git whose user.email read prints $EMAIL, and whose writes are logged.
  writeFileSync(git, `#!/bin/sh\nif [ "$#" -eq 3 ]; then printf '%s' "$EMAIL"; [ -n "$EMAIL" ]; exit; fi\necho "$@" >> "${log}"\n`);
  chmodSync(git, 0o755);
  const run = (email: string, args: string[]): number => {
    try { execFileSync("sh", ["-c", IDENTITY, "sh", ...args], { env: { PATH: `${dir}:/usr/bin:/bin`, EMAIL: email } }); return 0; } catch (e) { return (e as { status: number }).status; }
  };
  const logged = (): string => { try { return readFileSync(log, "utf8"); } catch { return ""; } };
  assert.equal(run("x@y.z", ["A B", "a@b.c"]), 0);
  assert.equal(logged(), "");
  assert.equal(run("", ["", ""]), 3);
  assert.equal(logged(), "");
  assert.equal(run("", ["A B", "a@b.c"]), 0);
  assert.equal(logged(), "config --global user.name A B\nconfig --global user.email a@b.c\n");
  writeFileSync(log, "");
  assert.equal(run("", ["", "a@b.c"]), 0);
  assert.equal(logged(), "config --global user.email a@b.c\n");
});
test("the machine's identity is used when the caller gives none", async () => {
  const box = await build({ gitIdentity: async () => ({ email: "m@n.o" }) }).create({ agent: "claude", where: "local", name: "ds9-a" });
  assert.equal(execs().at(-1), identity("", "m@n.o"));
  assert.deepEqual(box.warnings, []);
});
test("the caller's identity wins over the machine's, which is then not read", async () => {
  let read = 0;
  await build({ gitIdentity: async () => { read++; return { email: "m@n.o" }; } }).create({ agent: "claude", where: "local", name: "ds9-a", git: { email: "a@b.c" } });
  assert.equal(execs().at(-1), identity("", "a@b.c"));
  assert.equal(read, 0);
});
test("with no identity anywhere, and none in the sandbox, create warns", async () => {
  local.execAnswers = [ok(), none];
  const box = await build().create({ agent: "claude", where: "local", name: "ds9-a" });
  assert.deepEqual(box.warnings, [NONE]);
  assert.deepEqual(execs(), ["mkdir -p /home/agent/workspace", identity("", "")]);
});
test("with no identity anywhere, a sandbox that has one gives no warning", async () => {
  local.execAnswers = [ok(), ok()];
  const box = await build().create({ agent: "claude", where: "local", name: "ds9-a" });
  assert.deepEqual(box.warnings, []);
});
test("a machine lookup that rejects counts as none", async () => {
  local.execAnswers = [ok(), none];
  const box = await build({ gitIdentity: async () => { throw new Error("boom"); } }).create({ agent: "claude", where: "local", name: "ds9-a" });
  assert.deepEqual(box.warnings, [NONE]);
});
test("a failed write warns and keeps the sandbox", async () => {
  local.execAnswers = [ok(), fail("locked")];
  const box = await build().create({ agent: "claude", where: "local", name: "ds9-a", git: { name: "A B", email: "a@b.c" } });
  assert.equal(box.warnings.length, 1);
  assert.match(box.warnings[0]!, /couldn't set a Git identity in ds9-a \(.*locked.*\)/);
  assert.doesNotMatch(box.warnings[0]!, /a@b\.c|A B/);
  assert.equal(local.calls.filter(c => c[0] === "remove").length, 0);
  assert.equal(local.boxes.length, 1);
});
test("an exec that throws warns and keeps the sandbox", async () => {
  local.execAnswers = [ok(), new Error("gone")];
  const box = await build().create({ agent: "claude", where: "local", name: "ds9-a", git: { email: "a@b.c" } });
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
  await createDs9({ runner: runner.run, cloudApi: api }).create({ agent: "claude", where: "cloud", name: "ds9-a" });
  const ran = api.calls.filter(c => c[0] === "run").map(c => (c[2] as string[]).join(" "));
  assert.deepEqual(ran.filter(r => r.includes("user.email")), [identity("M N", "m@n.o")]);
});
