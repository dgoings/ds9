import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDs9, type Ds9 } from "../src/core.ts";
import { createDs9 } from "../src/index.ts";
import { Ds9Error } from "../src/errors.ts";
import { Box, type MoveOptions, type MoveReport } from "../src/box.ts";
import type { BoxInfo, CreateSpec, ExecOptions, Where } from "../src/types.ts";
import { FakeBackend, FakeCloudApi, FakeRunner } from "./fakes.ts";

const info = (name: string, where: Where, status: BoxInfo["status"]): BoxInfo => ({ name, where, id: name, status });
const createSpec = (b: FakeBackend): CreateSpec => b.calls.find(c => c[0] === "create")![1] as CreateSpec;

let local: FakeBackend;
let cloud: FakeBackend;
let ds9: Ds9;
beforeEach(() => {
  local = new FakeBackend("local");
  cloud = new FakeBackend("cloud");
  ds9 = makeDs9({ local, cloud });
});

const projectDeps = () => ({
  local,
  project: async (dir: string) => ({ dir, project: { kits: ["./.ds9/kit", "org/kit:1"], network: "restricted" as const, allow: ["pypi.org:443"] } }),
  kitPath: (d: string, e: string) => d + "/" + e.slice(2),
  snapshot: async () => new Uint8Array(),
});

async function running() {
  local.boxes = [info("ds9-a", "local", "running")];
  return ds9.get("ds9-a");
}

test("create fills the defaults for each side", async () => {
  await ds9.create({ where: "local", name: "ds9-a" }); await ds9.create({ where: "cloud", name: "ds9-b" });
  assert.deepEqual(local.calls[1], ["create", { name: "ds9-a", base: "claude", kits: [], cpus: 4, memoryGb: 8, ttlMs: 28_800_000, onTimeout: "stop", arch: "arm64", secrets: [], network: "open", allow: [], labels: {} }]);
  const spec = createSpec(cloud); assert.equal(spec.cpus, 2); assert.equal(spec.memoryGb, 4);
});
test("a size with one field keeps the default for the other", async () => {
  await ds9.create({ where: "cloud", name: "ds9-a", size: { cpus: 8 } });
  const spec = createSpec(cloud); assert.equal(spec.cpus, 8); assert.equal(spec.memoryGb, 4);
});
test("create makes the working folder", async () => { await ds9.create({ where: "local", name: "ds9-a" }); assert.deepEqual(local.calls.at(-2), ["exec", "ds9-a", ["mkdir", "-p", "/home/agent/workspace"], undefined]); });
test("a failed working folder removes the sandbox and throws", async () => {
  local.execAnswers = [{ exitCode: 1, stdout: "", stderr: "denied" }];
  await assert.rejects(ds9.create({ where: "local", name: "ds9-a" }), (e: Ds9Error) => e.step === "create" && /denied/.test(e.message));
  assert.deepEqual(local.calls.at(-1), ["remove", "ds9-a"]);
});
test("a generated name comes from the repo and avoids both sides", async () => {
  const box = await ds9.create({ where: "local", repo: "dgoings/My-App" }); assert.match(box.info.name, /^ds9-my-app-[a-z0-9]{5}$/);
});
test("a bad name is refused before anything is created", async () => { await assert.rejects(ds9.create({ where: "local", name: "tests" }), (e: Ds9Error) => e.step === "name"); assert.equal(local.calls.some(c => c[0] === "create"), false); });
test("a name in use on the same side is refused", async () => { local.boxes = [info("ds9-a", "local", "stopped")]; await assert.rejects(ds9.create({ where: "local", name: "ds9-a" }), /ds9-a already exists and is stopped/); });
test("a name in use on the other side is refused, and says which side", async () => {
  cloud.boxes = [info("ds9-a", "cloud", "running")];
  await assert.rejects(ds9.create({ where: "local", name: "ds9-a" }), /ds9-a is a cloud sandbox, not a local one/);
  assert.equal(local.calls.some(c => c[0] === "create"), false);
  local.boxes = [info("ds9-b", "local", "running")];
  await assert.rejects(ds9.create({ where: "cloud", name: "ds9-b" }), /ds9-b is a local sandbox, not a cloud one/);
});
test("a local create goes on when the cloud can't be listed, with a warning", async () => {
  cloud.fail.list = new Error("401"); const box = await ds9.create({ where: "local", name: "ds9-a" });
  assert.match(box.warnings[0]!, /can't list cloud sandboxes \(401\)/);
});
test("a cloud create goes on when the local side can't be listed, with a warning", async () => {
  local.fail.list = new Error("no sbx"); const box = await ds9.create({ where: "cloud", name: "ds9-a" });
  assert.equal(box.warnings[0], "can't list local sandboxes (no sbx), so the name was only checked in the cloud");
});
test("the project file sets network, allow and kits; options win and add", async () => {
  const ds9 = makeDs9(projectDeps());
  await ds9.create({ where: "local", name: "ds9-a", upload: "/src/app", allow: ["Example.org"], kits: ["./extra"] });
  const spec = createSpec(local);
  assert.equal(spec.network, "restricted"); assert.deepEqual(spec.allow, ["pypi.org:443", "example.org:443"]); assert.deepEqual(spec.kits, ["/src/app/.ds9/kit", "org/kit:1", "./extra"]);
});
// The wiring createDs9 makes: a real project file at the top of a checkout, an upload from a folder below it.
test("an upload from a subfolder of a restricted project is restricted with the project's hosts", async () => {
  const repo = mkdtempSync(join(tmpdir(), "ds9-core-"));
  try {
    mkdirSync(join(repo, ".git")); mkdirSync(join(repo, ".ds9")); mkdirSync(join(repo, "packages/a"), { recursive: true });
    writeFileSync(join(repo, ".ds9/sandbox.json"), '{"network":"restricted","allow":["pypi.org"]}');
    const fake = new FakeRunner();
    await createDs9({ runner: fake.run }).create({ where: "local", name: "ds9-a", upload: join(repo, "packages/a") });
    const sbx = fake.calls.map(c => c.argv.join(" ")).filter(a => a.startsWith("sbx policy"));
    assert.deepEqual(sbx, ["sbx policy allow network --sandbox ds9-a pypi.org:443"]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
// A repo's project file as repoProject gives it: a `./` kit already fetched into the cache.
const repoDeps = (found: { project: { kits: string[]; network: "open" | "restricted"; allow: string[] }; kits: string[] } | undefined, asked: unknown[][] = []) => ({
  local, cloud,
  repoProject: async (repo: string, ref?: string, opts?: { fetch?: boolean }) => { asked.push(opts === undefined ? [repo, ref] : [repo, ref, opts]); return found; },
  layers: { extra: { kits: ["/layer/kit"] } },
});
const restrictedRepo = { project: { kits: ["./.ds9/kit", "org/kit:1"], network: "restricted" as const, allow: ["pypi.org:443"] }, kits: ["/home/.ds9/cache/kits/a-b-sha/.ds9/kit", "org/kit:1"] };

test("a local clone applies the repo's kits, network and allow", async () => {
  const asked: unknown[][] = [];
  const box = await makeDs9(repoDeps(restrictedRepo, asked)).create({ where: "local", name: "ds9-a", repo: "a/b", ref: "v1", kits: ["./mine"], layers: ["extra"] });
  const spec = createSpec(local);
  assert.deepEqual(asked, [["a/b", "v1", { fetch: true }]]);
  assert.deepEqual(spec.kits, ["/home/.ds9/cache/kits/a-b-sha/.ds9/kit", "org/kit:1", "./mine", "/layer/kit"]);
  assert.equal(spec.network, "restricted");
  assert.deepEqual(spec.allow, ["pypi.org:443", "github.com:443"]);
  assert.equal(box.warnings.some(w => w.includes("sandbox.json")), false);
});
test("a caller's --restricted and --allow win over the repo's", async () => {
  await makeDs9(repoDeps(restrictedRepo)).create({ where: "local", name: "ds9-a", repo: "a/b", network: "open" });
  assert.equal(createSpec(local).network, "open");
  local.calls = [];
  const open = { project: { kits: [], network: "open" as const, allow: [] }, kits: [] };
  await makeDs9(repoDeps(open)).create({ where: "local", name: "ds9-b", repo: "a/b", network: "restricted", allow: ["Example.org"] });
  const spec = createSpec(local);
  assert.equal(spec.network, "restricted"); assert.deepEqual(spec.allow, ["example.org:443", "github.com:443"]);
});
test("a cloud clone applies the network and warns about the kits", async () => {
  const box = await makeDs9(repoDeps(restrictedRepo)).create({ where: "cloud", name: "ds9-a", repo: "a/b" });
  const spec = createSpec(cloud);
  assert.deepEqual(spec.kits, []);
  assert.equal(spec.network, "restricted"); assert.deepEqual(spec.allow, ["pypi.org:443", "github.com:443"]);
  assert.deepEqual(box.warnings.filter(w => w.includes("sandbox.json")),
    ["this repo's .ds9/sandbox.json asks for kits, and a cloud create can't take kits yet. Create it on the laptop and move it."]);
  const plain = { project: { kits: [], network: "restricted" as const, allow: [] }, kits: [] };
  assert.equal((await makeDs9(repoDeps(plain)).create({ where: "cloud", name: "ds9-b", repo: "a/b" })).warnings.some(w => w.includes("sandbox.json")), false);
});
test("a clone with no project file is as before, with no warning", async () => {
  // A file in the sandbox that asks for more is not read when the entry reads the repo's file itself.
  local.files = new Map([["/home/agent/workspace/.ds9/sandbox.json", new TextEncoder().encode('{"kits":["./k"]}')]]);
  const box = await makeDs9(repoDeps(undefined)).create({ where: "local", name: "ds9-a", repo: "a/b" });
  const spec = createSpec(local);
  assert.deepEqual(spec.kits, []); assert.equal(spec.network, "open"); assert.deepEqual(spec.allow, []);
  assert.equal(box.warnings.some(w => w.includes("sandbox.json")), false);
});
test("a project file with ** in allow stops the create", async () => {
  const deps = { local, repoProject: async () => { throw new Ds9Error("project", 'a/b: .ds9/sandbox.json: "**" allows every host. Leave off --restricted for an open sandbox'); } };
  await assert.rejects(makeDs9(deps).create({ where: "local", name: "ds9-a", repo: "a/b" }), (e: Ds9Error) => e.step === "project" && /\*\*/.test(e.message) && e.leftBehind.length === 0);
  assert.equal(local.calls.some(c => c[0] === "create"), false);
});
test("createDs9 reads a cloned repo's file with gh", async () => {
  const fake = new FakeRunner([[["gh", "api", "repos/a/b/contents/.ds9/sandbox.json?ref=v1"],
    { stdout: JSON.stringify({ content: Buffer.from('{"allow":["**"]}').toString("base64") }) }]]);
  await assert.rejects(createDs9({ runner: fake.run }).create({ where: "local", name: "ds9-a", repo: "a/b", ref: "v1" }), /a\/b: .ds9\/sandbox.json: "\*\*" allows every host/);
  assert.equal(fake.calls.some(c => c.argv[0] === "sbx" && c.argv[1] === "create"), false);
});
test("a repo's file can't allow the laptop: the host is left out, with a warning", async () => {
  const laptop = { project: { kits: [], network: "restricted" as const, allow: ["host.docker.internal:5432", "example.com:443"] }, kits: [] };
  const box = await makeDs9(repoDeps(laptop)).create({ where: "local", name: "ds9-a", repo: "a/b" });
  assert.deepEqual(createSpec(local).allow, ["example.com:443", "github.com:443"]);
  assert.deepEqual(box.warnings.filter(w => w.includes("sandbox.json")),
    ["this repo's .ds9/sandbox.json allows host.docker.internal:5432, which is this laptop. It was left out. To allow it: --allow host.docker.internal:5432"]);
  // Two laptop hosts in an open file: both left out, and the create goes on.
  local.calls = [];
  const two = { project: { kits: [], network: "open" as const, allow: ["localhost:3000", "example.com:443", "host.docker.internal:5432"] }, kits: [] };
  const open = await makeDs9(repoDeps(two)).create({ where: "local", name: "ds9-b", repo: "a/b" });
  assert.deepEqual(createSpec(local).allow, ["example.com:443"]);
  assert.deepEqual(open.warnings.filter(w => w.includes("sandbox.json")),
    ["this repo's .ds9/sandbox.json allows localhost:3000, host.docker.internal:5432, which is this laptop. It was left out. To allow it: --allow localhost:3000 --allow host.docker.internal:5432"]);
});
test("a repo's file can't reach the laptop by another spelling either", async () => {
  const sly = { project: { kits: [], network: "restricted" as const, allow: ["host.docker.internal.:5432", "gateway.docker.internal:443", "local*:3000", "127.0.0.1:8080", "example.com:443"] }, kits: [] };
  const box = await makeDs9(repoDeps(sly)).create({ where: "local", name: "ds9-a", repo: "a/b" });
  assert.deepEqual(createSpec(local).allow, ["example.com:443", "github.com:443"]);
  assert.deepEqual(box.warnings.filter(w => w.includes("sandbox.json")),
    ["this repo's .ds9/sandbox.json allows host.docker.internal.:5432, gateway.docker.internal:443, local*:3000, 127.0.0.1:8080, which is this laptop. It was left out. To allow it: --allow host.docker.internal.:5432 --allow gateway.docker.internal:443 --allow local*:3000 --allow 127.0.0.1:8080"]);
});
test("a local clone says which kits the repo brought", async () => {
  const box = await makeDs9(repoDeps(restrictedRepo)).create({ where: "local", name: "ds9-a", repo: "a/b" });
  assert.deepEqual(box.warnings.filter(w => w.includes("kits")),
    ["a/b brought its own kits: ./.ds9/kit, org/kit:1. A kit can add network rules and runs build steps on this laptop."]);
  local.calls = [];
  const none = { project: { kits: [], network: "open" as const, allow: [] }, kits: [] };
  assert.equal((await makeDs9(repoDeps(none)).create({ where: "local", name: "ds9-b", repo: "a/b" })).warnings.some(w => w.includes("brought")), false);
  // In the cloud the kits are left out, so the warning is the one that says so.
  assert.equal((await makeDs9(repoDeps(restrictedRepo)).create({ where: "cloud", name: "ds9-c", repo: "a/b" })).warnings.some(w => w.includes("brought")), false);
});
test("a laptop host the caller allows is kept", async () => {
  const laptop = { project: { kits: [], network: "restricted" as const, allow: ["host.docker.internal:5432", "example.com:443"] }, kits: [] };
  const box = await makeDs9(repoDeps(laptop)).create({ where: "local", name: "ds9-a", repo: "a/b", allow: ["host.docker.internal:5432"] });
  assert.deepEqual(createSpec(local).allow, ["host.docker.internal:5432", "example.com:443", "github.com:443"]);
  assert.equal(box.warnings.some(w => w.includes("sandbox.json")), false);
});
test("a repo's allow and the caller's are joined, and the caller's network wins", async () => {
  const file = { project: { kits: [], network: "restricted" as const, allow: ["pypi.org:443"] }, kits: [] };
  await makeDs9(repoDeps(file)).create({ where: "local", name: "ds9-a", repo: "a/b", allow: ["other.example"] });
  let spec = createSpec(local);
  assert.equal(spec.network, "restricted"); assert.deepEqual(spec.allow, ["pypi.org:443", "other.example:443", "github.com:443"]);
  local.calls = [];
  await makeDs9(repoDeps(file)).create({ where: "local", name: "ds9-b", repo: "a/b", network: "open", allow: ["other.example"] });
  spec = createSpec(local);
  assert.equal(spec.network, "open"); assert.deepEqual(spec.allow, ["pypi.org:443", "other.example:443"]);
  local.calls = [];
  const openFile = { project: { kits: [], network: "open" as const, allow: ["pypi.org:443"] }, kits: [] };
  await makeDs9(repoDeps(openFile)).create({ where: "local", name: "ds9-c", repo: "a/b", network: "restricted", allow: ["other.example"] });
  spec = createSpec(local);
  assert.equal(spec.network, "restricted"); assert.deepEqual(spec.allow, ["pypi.org:443", "other.example:443", "github.com:443"]);
});
test("a local clone asks for the kits to be fetched, a cloud clone doesn't", async () => {
  const asked: unknown[][] = [];
  await makeDs9(repoDeps(restrictedRepo, asked)).create({ where: "local", name: "ds9-a", repo: "a/b" });
  await makeDs9(repoDeps(restrictedRepo, asked)).create({ where: "cloud", name: "ds9-b", repo: "a/b" });
  assert.deepEqual(asked, [["a/b", undefined, { fetch: true }], ["a/b", undefined, { fetch: false }]]);
});
test("a cloud clone through createDs9 fetches no kit", async () => {
  const home = mkdtempSync(join(tmpdir(), "ds9-core-home-"));
  const before = process.env.DS9_HOME;
  process.env.DS9_HOME = home;
  try {
    const fake = new FakeRunner([[["gh", "api", "repos/a/b/contents/.ds9/sandbox.json"],
      { stdout: JSON.stringify({ content: Buffer.from('{"kits":["./kit"]}').toString("base64") }) }]]);
    const box = await createDs9({ runner: fake.run, cloudApi: new FakeCloudApi() }).create({ where: "cloud", name: "ds9-a", repo: "a/b" });
    assert.equal(fake.calls.some(c => c.argv.join(" ").includes("commits/")), false);
    assert.equal(fake.calls.some(c => c.argv[0] === "git" && (c.argv[1] === "init" || c.argv[1] === "-C")), false);
    assert.ok(box.warnings.some(w => w.includes("asks for kits")));
  } finally {
    if (before === undefined) delete process.env.DS9_HOME; else process.env.DS9_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
});
test("a bad name with a repo makes no gh call", async () => {
  const asked: unknown[][] = [];
  await assert.rejects(makeDs9(repoDeps(restrictedRepo, asked)).create({ where: "local", name: "tests", repo: "a/b" }), (e: Ds9Error) => e.step === "name");
  assert.deepEqual(asked, []);
});
test("network: open in the options overrides a restricted project", async () => {
  const ds9 = makeDs9(projectDeps());
  await ds9.create({ where: "local", name: "ds9-a", upload: "/src/app", network: "open" });
  assert.equal(createSpec(local).network, "open");
});
test("repo and upload together are refused; so is a malformed repo", async () => {
  await assert.rejects(ds9.create({ where: "local", repo: "a/b", upload: "." }), (e: Ds9Error) => e.step === "create");
  await assert.rejects(ds9.create({ where: "local", repo: "not a repo" }), (e: Ds9Error) => e.step === "create");
});
test("a ref without a repo is refused before anything is created", async () => {
  await assert.rejects(ds9.create({ where: "local", name: "ds9-a", ref: "main" }), (e: Ds9Error) => e.step === "create" && e.message === "--ref needs --repo");
  assert.equal(local.calls.some(c => c[0] === "create"), false);
});
test("a side that isn't set up says how to set it up", async () => {
  await assert.rejects(makeDs9({ local }).create({ where: "cloud" }), /cloud isn't set up/); await assert.rejects(makeDs9({ cloud }).create({ where: "local" }), /no local backend/);
});
test("list puts local first and survives a cloud failure", async () => {
  local.boxes = [info("ds9-b", "local", "running"), info("ds9-a", "local", "stopped")]; cloud.fail.list = new Error("timeout");
  const out = await ds9.list(); assert.deepEqual(out.boxes.map(b => b.name), ["ds9-a", "ds9-b"]); assert.deepEqual(out.warnings, ["can't list cloud sandboxes (timeout)"]);
});
test("list fails when the local listing fails", async () => { local.fail.list = new Error("no sbx"); await assert.rejects(ds9.list()); });
test("get prefers local, except a stopped local with a cloud twin", async () => {
  local.boxes = [info("ds9-a", "local", "stopped")]; cloud.boxes = [info("ds9-a", "cloud", "running")];
  assert.equal((await ds9.get("ds9-a")).info.where, "cloud"); assert.equal((await ds9.get("ds9-a", "local")).info.where, "local");
  await assert.rejects(ds9.get("ds9-z"), /no sandbox named ds9-z/);
});
test("get doesn't need the cloud for a running local sandbox, and says so for a stopped one", async () => {
  local.boxes = [info("ds9-a", "local", "running"), info("ds9-b", "local", "stopped")]; cloud.fail.list = new Error("401");
  assert.deepEqual((await ds9.get("ds9-a")).warnings, []); assert.match((await ds9.get("ds9-b")).warnings[0]!, /can't tell whether ds9-b was moved/);
  await assert.rejects(ds9.get("ds9-z"), /no local sandbox named ds9-z, and can't list cloud sandboxes \(401\)/);
});
test("a restricted clone can reach GitHub", async () => {
  await ds9.create({ where: "cloud", name: "ds9-a", repo: "a/b", network: "restricted", allow: ["pypi.org"] });
  assert.deepEqual(createSpec(cloud).allow, ["pypi.org:443", "github.com:443"]);
});
test("a laptop port is allowed only on a restricted local sandbox", async () => {
  await assert.rejects(ds9.create({ where: "local", name: "ds9-a", allow: ["localhost:5432"] }), /localhost:5432 is on the laptop, and an open sandbox can't reach the laptop\. Make the sandbox restricted/);
  assert.equal(local.calls.some(c => c[0] === "create"), false);
  await ds9.create({ where: "local", name: "ds9-a", network: "restricted", allow: ["localhost:5432"] });
  assert.deepEqual(createSpec(local).allow, ["localhost:5432"]);
});
test("an allow list that names every host is refused before anything is created", async () => {
  for (const host of ["**", "*", "*:80"]) {
    await assert.rejects(ds9.create({ where: "local", name: "ds9-a", network: "restricted", allow: ["pypi.org", host] }), (e: Ds9Error) =>
      e.step === "host" && e.message === '"**" allows every host. Leave off --restricted for an open sandbox');
  }
  assert.equal(local.calls.some(c => c[0] === "create"), false);
});
test("an open create that comes back restricted warns", async () => {
  cloud.createNetwork = "restricted";
  assert.match((await ds9.create({ where: "cloud", name: "ds9-a" })).warnings[0]!, /default policy isn't Open/);
});
test("a local start is refused when the cloud can't be listed", async () => {
  local.boxes = [info("ds9-a", "local", "stopped")]; const box = await ds9.get("ds9-a", "local"); cloud.fail.list = new Error("401");
  await assert.rejects(box.resume(), /can't list cloud sandboxes \(401\), so ds9 can't tell whether local ds9-a was moved to cloud\. It isn't started: fix the cloud sign-in and run `ds9 start ds9-a --local` again\./);
  assert.equal(local.calls.some(c => c[0] === "start"), false);
});
test("a local start is refused when a cloud sandbox has the name", async () => {
  local.boxes = [info("ds9-a", "local", "stopped")]; const box = await ds9.get("ds9-a", "local"); cloud.boxes = [info("ds9-a", "cloud", "running")];
  await assert.rejects(box.resume(), /was moved to the cloud/);
  assert.equal(local.calls.some(c => c[0] === "start"), false);
});
test("with no cloud set up, a local start just starts", async () => {
  local.boxes = [info("ds9-a", "local", "stopped")];
  const box = await makeDs9({ local }).get("ds9-a"); await box.resume(); assert.deepEqual(local.calls.at(-1), ["start", "ds9-a"]);
});
test("exec runs in the working folder unless told otherwise", async () => {
  const box = await running();
  await box.exec(["npm", "test"]); assert.deepEqual(local.calls.at(-1), ["exec", "ds9-a", ["npm", "test"], { cwd: "/home/agent/workspace" }]);
  await box.exec(["ls"], { cwd: "/tmp" }); assert.equal((local.calls.at(-1)![3] as ExecOptions).cwd, "/tmp");
});
test("files, stop, renew and remove go to the backend", async () => {
  const box = await running();
  await box.files.write("/x", "hi"); await box.stop(); const report = await box.remove({ force: true });
  assert.deepEqual(local.calls.slice(-3).map(c => c[0]), ["writeFile", "stop", "remove"]);
  assert.deepEqual(report, { name: "ds9-a", removed: true, backedUp: [], skipped: [] });
  cloud.boxes = [info("ds9-c", "cloud", "running")];
  await (await ds9.get("ds9-c", "cloud")).renew("2h"); assert.deepEqual(cloud.calls.at(-1), ["renew", "ds9-c", 7_200_000]);
});
test("files read what the backend holds, and network reads the log", async () => {
  const box = await running();
  local.files.set("/x", new Uint8Array([1])); assert.deepEqual(await box.files.read("/x"), new Uint8Array([1]));
  local.log = { reached: [{ host: "a.org:443", count: 1 }], blocked: [{ host: "b.org:443", count: 2 }] };
  assert.deepEqual(await box.network.reached(), [{ host: "a.org:443", count: 1 }]); assert.deepEqual(await box.network.blocked(), [{ host: "b.org:443", count: 2 }]);
});
test("start on a stopped cloud sandbox is refused and nothing is run", async () => {
  cloud.boxes = [info("ds9-a", "cloud", "stopped")];
  const box = await ds9.get("ds9-a");
  await assert.rejects(box.start(["sleep", "9"]), (e: Ds9Error) => e.step === "process" && e.message.includes("ds9 start ds9-a --cloud"));
  await assert.rejects(box.process("20260101t000000z-abcd"), (e: Ds9Error) => e.step === "process");
  await assert.rejects(box.processes(), (e: Ds9Error) => e.step === "process");
  assert.equal(cloud.calls.some(c => c[0] === "exec" || c[0] === "spawn"), false);
});
test("start on a stopped local sandbox goes ahead", async () => {
  local.boxes = [info("ds9-a", "local", "stopped")];
  const box = await ds9.get("ds9-a");
  local.execAnswers = [{ exitCode: 0, stdout: "", stderr: "" }, { exitCode: 0, stdout: "running\n", stderr: "" }];
  const p = await box.start(["sleep", "9"], { env: { A: "b" } });
  assert.equal(p.info.cwd, "/home/agent/workspace");
  assert.equal(local.calls.some(c => c[0] === "exec"), true);
  const spawned = local.calls.find(c => c[0] === "spawn")!;
  assert.equal(spawned[1], "ds9-a"); assert.deepEqual((spawned[2] as string[]).slice(-3), [`/home/agent/.ds9/runs/${p.id}`, "sleep", "9"]);
  assert.deepEqual(spawned[3], { cwd: "/home/agent/workspace", label: `ds9-${p.id}`, env: { A: "b" } });
  const written = local.calls.find(c => c[0] === "writeFile")!;
  assert.deepEqual(written.slice(1, 3), ["ds9-a", `/home/agent/.ds9/runs/${p.id}/meta.json`]);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(written[3] as Uint8Array)), p.info);
  assert.equal(local.calls.some(c => c[0] === "exec" && (c[3] as ExecOptions | undefined)?.input !== undefined), false);
});
test("createDs9 asks sbx for a stored Claude sign-in before a local agent run", async () => {
  const fake = new FakeRunner([[["sbx", "secret", "ls"], { stdout: "anthropic\n" }]]);
  const box = await createDs9({ runner: fake.run }).create({ where: "local", name: "ds9-a" });
  await assert.rejects(box.agent({ prompt: "p", token: "tok-secret" }), (e: Ds9Error) => e.step === "agent" && /sbx secret rm anthropic/.test(e.message));
  assert.deepEqual(fake.calls.filter(c => c.argv[1] === "secret").map(c => c.argv), [["sbx", "secret", "ls", "--service", "anthropic", "-q"]]);
  assert.equal(JSON.stringify(fake.calls).includes("tok-secret"), false);
});
test("a Box gets the sign-in check from Deps", async () => {
  local.boxes = [info("ds9-a", "local", "running")];
  const box = await makeDs9({ local, claudeSignIn: async () => true }).get("ds9-a");
  await assert.rejects(box.agent({ prompt: "p", token: "t" }), /sbx secret rm anthropic/);
  assert.equal(local.calls.some(c => c[0] === "spawn"), false);
});
test("box.move without a mover is refused, and with one returns a Box on the other side", async () => {
  local.boxes = [info("ds9-a", "local", "running")];
  const box = await ds9.get("ds9-a");
  await assert.rejects(box.move({ to: "cloud" }), (e: Ds9Error) => e.step === "move" && e.message === "a move runs on a laptop with sbx");

  const report: MoveReport = { name: "ds9-a", from: "local", to: "cloud", backedUp: [], skipped: [], interrupted: [], warnings: [] };
  const asked: [string, MoveOptions][] = [];
  const mover = makeDs9({
    local, cloud,
    move: async (b, o) => { asked.push([b.info.name, o]); return { info: info("ds9-a", "cloud", "running"), report }; },
  });
  const moved = await (await mover.get("ds9-a")).move({ to: "cloud", ttl: "2h" });
  assert.deepEqual(asked, [["ds9-a", { to: "cloud", ttl: "2h" }]]);
  assert.equal(moved.report, report);
  assert.ok(moved.box instanceof Box);
  assert.equal(moved.box.info.where, "cloud");
  // The new Box works on the cloud backend, and can move again.
  await moved.box.exec(["true"]);
  assert.deepEqual(cloud.calls.at(-1), ["exec", "ds9-a", ["true"], { cwd: "/home/agent/workspace" }]);
  await moved.box.move({ to: "local" });
  assert.deepEqual(asked[1], ["ds9-a", { to: "local" }]);
});
test("createDs9 gives a Box the mover, which needs the cloud", async () => {
  const fake = new FakeRunner();
  const box = await createDs9({ runner: fake.run }).create({ where: "local", name: "ds9-a" });
  await assert.rejects(box.move({ to: "cloud" }), (e: Ds9Error) => e.step === "move" && e.message === "the cloud isn't set up, and a move needs the Docker token");
  assert.equal(fake.calls.some(c => c.argv[1] === "move"), false);
});
