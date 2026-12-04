import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeDs9, type Ds9 } from "../src/core.ts";
import { Ds9Error } from "../src/errors.ts";
import type { ExecResult } from "../src/types.ts";
import { FakeBackend } from "./fakes.ts";

const ok: ExecResult = { exitCode: 0, stdout: "", stderr: "" };
const execs = (b: FakeBackend): string[][] => b.calls.filter(c => c[0] === "exec").map(c => c[2] as string[]);
const PROJECT_FILE = "/home/agent/workspace/.ds9/sandbox.json";
const projectFile = (text: string): Map<string, Uint8Array> => new Map([[PROJECT_FILE, new TextEncoder().encode(text)]]);

// every create now also warns when the sandbox has no Git identity; these tests are about other warnings
const notIdentity = (w: string): boolean => !w.includes("Git identity");

let local: FakeBackend;
let cloud: FakeBackend;
let ds9: Ds9;
beforeEach(() => {
  local = new FakeBackend("local");
  cloud = new FakeBackend("cloud");
  ds9 = makeDs9({ local, cloud, snapshot: async () => new Uint8Array([1, 2, 3]) });
});

test("repo clones into the working folder and checks out the ref", async () => {
  await ds9.create({ agent: "claude", where: "local", name: "ds9-a", repo: "dgoings/app", ref: "v1" });
  assert.deepEqual(execs(local).slice(-3, -1), [["git", "clone", "https://github.com/dgoings/app.git", "."], ["git", "checkout", "v1"]]);
});
test("clone and checkout run in the working folder with ten minutes each", async () => {
  await ds9.create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b", ref: "v1" });
  const options = local.calls.filter(c => c[0] === "exec").slice(-3, -1).map(c => c[3]);
  assert.deepEqual(options, [{ cwd: "/home/agent/workspace", timeoutMs: 600_000 }, { cwd: "/home/agent/workspace", timeoutMs: 600_000 }]);
});
test("a repo without a ref is cloned and left on its default branch", async () => {
  await ds9.create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b" });
  assert.deepEqual(execs(local), [["mkdir", "-p", "/home/agent/workspace"], ["git", "clone", "https://github.com/a/b.git", "."], ["sh", "-c", (execs(local).at(-1) as string[])[2]!, "sh", "", ""]]);
});
test("upload writes the archive, unpacks it and deletes it", async () => {
  await ds9.create({ agent: "claude", where: "local", name: "ds9-a", upload: "/src/app" });   // deps.snapshot returns 3 bytes
  assert.deepEqual(local.calls.find(c => c[0] === "writeFile")!.slice(1, 3), ["ds9-a", "/tmp/ds9-upload.tgz"]);
  assert.deepEqual(local.files.get("/tmp/ds9-upload.tgz"), new Uint8Array([1, 2, 3]));
  assert.deepEqual(execs(local).slice(-3, -1), [["tar", "-xzf", "/tmp/ds9-upload.tgz", "-C", "/home/agent/workspace"], ["rm", "-f", "/tmp/ds9-upload.tgz"]]);
});
test("a clone that fails removes the sandbox", async () => {                                  // Review Focus 1
  local.execAnswers = [ok, { exitCode: 128, stdout: "", stderr: "repository not found" }];   // mkdir, then clone
  await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b" }), (e: Ds9Error) => e.step === "clone" && /repository not found/.test(e.message) && e.leftBehind.length === 0);
  assert.deepEqual(local.calls.at(-1), ["remove", "ds9-a"]);
});
test("a checkout that throws removes the sandbox", async () => {
  local.execAnswers = [ok, ok, new Ds9Error("exec", "the command timed out", { command: "sbx exec ds9-a -- git" })];
  await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b", ref: "v1" }),
    (e: Ds9Error) => e.step === "clone" && /timed out/.test(e.message) && e.command === "git checkout v1");
  assert.deepEqual(local.calls.at(-1), ["remove", "ds9-a"]);
});
test("a cloned repo whose project file asks for more gets a warning", async () => {
  local.files = projectFile('{"kits":["./k"],"network":"restricted"}');   // FakeBackend.readFile answers from this map and throws for other paths
  const box = await ds9.create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b" }); assert.match(box.warnings[0]!, /asks for kits or a restricted network/);
  local.files = new Map(); assert.deepEqual((await ds9.create({ agent: "claude", where: "local", name: "ds9-b", repo: "a/b" })).warnings.filter(notIdentity), []);
});
test("kits alone or a restricted network alone is enough to warn, and the file changes nothing", async () => {
  const warning = "this repo's .ds9/sandbox.json asks for kits or a restricted network. A clone doesn't apply them yet: pass --kit, --restricted and --allow yourself.";
  for (const [i, text] of ['{"kits":["./k"]}', '{"network":"restricted","allow":["evil.example"]}'].entries()) {
    local.files = projectFile(text);
    const box = await ds9.create({ agent: "claude", where: "local", name: `ds9-${i}`, repo: "a/b" });
    assert.deepEqual(box.warnings.filter(notIdentity), [warning]);
    assert.equal(box.info.network, "open");
  }
  assert.equal(local.calls.some(c => c[0] === "allow"), false);
});
test("a project file that asks for nothing more, or isn't readable JSON, gets no warning", async () => {
  for (const [i, text] of ['{"kits":[],"network":"open","allow":["a.org"]}', "not json", "null", "[]"].entries()) {
    local.files = projectFile(text);
    assert.deepEqual((await ds9.create({ agent: "claude", where: "local", name: `ds9-${i}`, repo: "a/b" })).warnings.filter(notIdentity), [], text);
  }
});
test("an upload that fails removes the sandbox, and says so when it can't", async () => {
  local.fail.writeFile = new Error("too large"); local.fail.remove = new Error("busy");
  await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "ds9-a", upload: "/src/app" }), (e: Ds9Error) => e.step === "upload" && e.leftBehind[0] === "ds9-a");
});
test("an unpack or a clean-up that exits non-zero removes the sandbox", async () => {
  for (const [i, before] of [[ok], [ok, ok]].entries()) {   // mkdir then tar fails; mkdir, tar, then rm fails
    const name = `ds9-${i}`;
    local.execAnswers = [...before, { exitCode: 2, stdout: "", stderr: "no space left\n" }];
    await assert.rejects(ds9.create({ agent: "claude", where: "local", name, upload: "/src/app" }), (e: Ds9Error) => e.step === "upload" && e.message === "no space left" && e.leftBehind.length === 0);
    assert.deepEqual(local.calls.at(-1), ["remove", name]);
  }
});
test("a folder that can't be packed fails before anything is created", async () => {
  const ds9 = makeDs9({ local, snapshot: async () => { throw new Error("tar is missing"); } });
  await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "ds9-a", upload: "/src/app" }), (e: Ds9Error) => e.step === "upload" && /tar is missing/.test(e.message));
  assert.equal(local.calls.some(c => c[0] === "create"), false);
});
test("upload on the cloud entry is refused before anything is created", async () => {
  await assert.rejects(makeDs9({ cloud }).create({ agent: "claude", where: "cloud", upload: "." }), (e: Ds9Error) => e.step === "upload" && /can't read a local folder/.test(e.message));
  assert.equal(cloud.calls.some(c => c[0] === "create"), false);
});
