import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDs9, NO_BUILDER, type Ds9 } from "../src/core.ts";
import { createCloud } from "../src/cloud/index.ts";
import { createDs9 } from "../src/index.ts";
import { SbxBackend } from "../src/local/sbx.ts";
import { signInCheck } from "../src/signin.ts";
import { Ds9Error, NoSignIn, TemplateGone } from "../src/errors.ts";
import { Box, type MoveOptions, type MoveReport } from "../src/box.ts";
import type { BoxInfo, CreateSpec, ExecOptions, KitSet, Where } from "../src/types.ts";
import type { Agent } from "../src/agents.ts";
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
  await ds9.create({ agent: "claude", where: "local", name: "ds9-a" }); await ds9.create({ agent: "claude", where: "cloud", name: "ds9-b" });
  assert.deepEqual(local.calls[1], ["create", { name: "ds9-a", agent: "claude", base: "claude", kits: [], cpus: 4, memoryGb: 8, ttlMs: 28_800_000, onTimeout: "stop", arch: "arm64", secrets: [], network: "open", allow: [], labels: {} }]);
  const spec = createSpec(cloud); assert.equal(spec.cpus, 2); assert.equal(spec.memoryGb, 4);
});
test("a size with one field keeps the default for the other", async () => {
  await ds9.create({ agent: "claude", where: "cloud", name: "ds9-a", size: { cpus: 8 } });
  const spec = createSpec(cloud); assert.equal(spec.cpus, 8); assert.equal(spec.memoryGb, 4);
});
test("create makes the working folder", async () => { await ds9.create({ agent: "claude", where: "local", name: "ds9-a" }); assert.deepEqual(local.calls.at(-2), ["exec", "ds9-a", ["mkdir", "-p", "/home/agent/workspace"], undefined]); });
test("a failed working folder removes the sandbox and throws", async () => {
  local.execAnswers = [{ exitCode: 1, stdout: "", stderr: "denied" }];
  await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "ds9-a" }), (e: Ds9Error) => e.step === "create" && /denied/.test(e.message));
  assert.deepEqual(local.calls.at(-1), ["remove", "ds9-a"]);
});
test("a generated name comes from the repo and avoids both sides", async () => {
  const box = await ds9.create({ agent: "claude", where: "local", repo: "dgoings/My-App" }); assert.match(box.info.name, /^ds9-my-app-[a-z0-9]{5}$/);
});
test("a bad name is refused before anything is created", async () => { await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "tests" }), (e: Ds9Error) => e.step === "name"); assert.equal(local.calls.some(c => c[0] === "create"), false); });
test("a name in use on the same side is refused", async () => { local.boxes = [info("ds9-a", "local", "stopped")]; await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "ds9-a" }), /ds9-a already exists and is stopped/); });
test("a name in use on the other side is refused, and says which side", async () => {
  cloud.boxes = [info("ds9-a", "cloud", "running")];
  await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "ds9-a" }), /ds9-a is a cloud sandbox, not a local one/);
  assert.equal(local.calls.some(c => c[0] === "create"), false);
  local.boxes = [info("ds9-b", "local", "running")];
  await assert.rejects(ds9.create({ agent: "claude", where: "cloud", name: "ds9-b" }), /ds9-b is a local sandbox, not a cloud one/);
});
test("a local create goes on when the cloud can't be listed, with a warning", async () => {
  cloud.fail.list = new Error("401"); const box = await ds9.create({ agent: "claude", where: "local", name: "ds9-a" });
  assert.match(box.warnings[0]!, /can't list cloud sandboxes \(401\)/);
});
test("a cloud create goes on when the local side can't be listed, with a warning", async () => {
  local.fail.list = new Error("no sbx"); const box = await ds9.create({ agent: "claude", where: "cloud", name: "ds9-a" });
  assert.equal(box.warnings[0], "can't list local sandboxes (no sbx), so the name was only checked in the cloud");
});
test("the project file sets network, allow and kits; options win and add", async () => {
  const ds9 = makeDs9(projectDeps());
  await ds9.create({ agent: "claude", where: "local", name: "ds9-a", upload: "/src/app", allow: ["Example.org"], kits: ["./extra"] });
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
    await createDs9({ runner: fake.run }).create({ agent: "claude", where: "local", name: "ds9-a", upload: join(repo, "packages/a") });
    const sbx = fake.calls.map(c => c.argv.join(" ")).filter(a => a.startsWith("sbx policy"));
    assert.deepEqual(sbx, ["sbx policy deny network --sandbox ds9-a **.ts.net,100.64.0.0/10,fd7a:115c:a1e0::/48", "sbx policy allow network --sandbox ds9-a pypi.org:443"]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
// A repo's project file as repoProject gives it: a `./` kit already fetched into the cache.
const repoDeps = (found: { project: { kits: string[]; network: "open" | "restricted"; allow: string[] }; kits: string[] } | undefined, asked: unknown[][] = []) => ({
  local, cloud,
  repoProject: async (repo: string, ref?: string, opts?: { fetch?: boolean }) => { asked.push(opts === undefined ? [repo, ref] : [repo, ref, opts]); return found; },
  layers: { extra: { kits: ["/layer/kit"] } },
});
const restrictedRepo = { project: { kits: ["./.ds9/kit", "org/kit:1"], network: "restricted" as const, allow: ["pypi.org:443"] }, kits: ["/home/.ds9/cache/kits/a-b-sha/.ds9/kit", "org/kit:1"] };
// A kit build that records what it was asked, and answers with a template, or as `answer` says.
const builder = (answer: () => Promise<KitSet> = async () => ({ template: "images/tmpl_x", warnings: [] })) => {
  const calls: [string[], { name: string; cpus?: number; memoryGb?: number }][] = [];
  return { calls, buildKits: (kits: string[], o: { name: string; cpus?: number; memoryGb?: number }) => { calls.push([kits, o]); return answer(); } };
};

test("a local clone applies the repo's kits, network and allow", async () => {
  const asked: unknown[][] = [];
  const box = await makeDs9(repoDeps(restrictedRepo, asked)).create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b", ref: "v1", kits: ["./mine"], layers: ["extra"] });
  const spec = createSpec(local);
  assert.deepEqual(asked, [["a/b", "v1", { fetch: true }]]);
  assert.deepEqual(spec.kits, ["/home/.ds9/cache/kits/a-b-sha/.ds9/kit", "org/kit:1", "./mine", "/layer/kit"]);
  assert.equal(spec.network, "restricted");
  assert.deepEqual(spec.allow, ["pypi.org:443", "github.com:443"]);
  assert.equal(box.warnings.some(w => w.includes("sandbox.json")), false);
});
test("a caller's --restricted and --allow win over the repo's", async () => {
  await makeDs9(repoDeps(restrictedRepo)).create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b", network: "open" });
  assert.equal(createSpec(local).network, "open");
  local.calls = [];
  const open = { project: { kits: [], network: "open" as const, allow: [] }, kits: [] };
  await makeDs9(repoDeps(open)).create({ agent: "claude", where: "local", name: "ds9-b", repo: "a/b", network: "restricted", allow: ["Example.org"] });
  const spec = createSpec(local);
  assert.equal(spec.network, "restricted"); assert.deepEqual(spec.allow, ["example.org:443", "github.com:443"]);
});
test("a cloud clone applies the network and creates from the kits' template", async () => {
  const b = builder();
  await makeDs9({ ...repoDeps(restrictedRepo), buildKits: b.buildKits }).create({ agent: "claude", where: "cloud", name: "ds9-a", repo: "a/b" });
  const spec = createSpec(cloud);
  assert.deepEqual(spec.kits, []); assert.equal(spec.base, "images/tmpl_x");
  assert.equal(spec.network, "restricted"); assert.deepEqual(spec.allow, ["pypi.org:443", "github.com:443"]);
  const plain = { project: { kits: [], network: "restricted" as const, allow: [] }, kits: [] };
  assert.equal((await makeDs9({ ...repoDeps(plain), buildKits: b.buildKits }).create({ agent: "claude", where: "cloud", name: "ds9-b", repo: "a/b" })).warnings.some(w => w.includes("sandbox.json")), false);
  // A repo with no kits builds nothing.
  assert.equal(b.calls.length, 1);
});
test("a clone with no project file is as before, with no warning", async () => {
  // A file in the sandbox that asks for more is not read when the entry reads the repo's file itself.
  local.files = new Map([["/home/agent/workspace/.ds9/sandbox.json", new TextEncoder().encode('{"kits":["./k"]}')]]);
  const box = await makeDs9(repoDeps(undefined)).create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b" });
  const spec = createSpec(local);
  assert.deepEqual(spec.kits, []); assert.equal(spec.network, "open"); assert.deepEqual(spec.allow, []);
  assert.equal(box.warnings.some(w => w.includes("sandbox.json")), false);
});
test("a project file with ** in allow stops the create", async () => {
  const deps = { local, repoProject: async () => { throw new Ds9Error("project", 'a/b: .ds9/sandbox.json: "**" allows every host. Leave off --restricted for an open sandbox'); } };
  await assert.rejects(makeDs9(deps).create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b" }), (e: Ds9Error) => e.step === "project" && /\*\*/.test(e.message) && e.leftBehind.length === 0);
  assert.equal(local.calls.some(c => c[0] === "create"), false);
});
test("createDs9 reads a cloned repo's file with gh", async () => {
  const fake = new FakeRunner([[["gh", "api", "repos/a/b/contents/.ds9/sandbox.json?ref=v1"],
    { stdout: JSON.stringify({ content: Buffer.from('{"allow":["**"]}').toString("base64") }) }]]);
  await assert.rejects(createDs9({ runner: fake.run }).create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b", ref: "v1" }), /a\/b: .ds9\/sandbox.json: "\*\*" allows every host/);
  assert.equal(fake.calls.some(c => c.argv[0] === "sbx" && c.argv[1] === "create"), false);
});
test("a repo's file can't allow the laptop: the host is left out, with a warning", async () => {
  const laptop = { project: { kits: [], network: "restricted" as const, allow: ["host.docker.internal:5432", "example.com:443"] }, kits: [] };
  const box = await makeDs9(repoDeps(laptop)).create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b" });
  assert.deepEqual(createSpec(local).allow, ["example.com:443", "github.com:443"]);
  assert.deepEqual(box.warnings.filter(w => w.includes("sandbox.json")),
    ["this repo's .ds9/sandbox.json allows host.docker.internal:5432, which is this laptop. It was left out. To allow it: --allow host.docker.internal:5432"]);
  // Two laptop hosts in an open file: both left out, and the create goes on.
  local.calls = [];
  const two = { project: { kits: [], network: "open" as const, allow: ["localhost:3000", "example.com:443", "host.docker.internal:5432"] }, kits: [] };
  const open = await makeDs9(repoDeps(two)).create({ agent: "claude", where: "local", name: "ds9-b", repo: "a/b" });
  assert.deepEqual(createSpec(local).allow, ["example.com:443"]);
  assert.deepEqual(open.warnings.filter(w => w.includes("sandbox.json")),
    ["this repo's .ds9/sandbox.json allows localhost:3000, host.docker.internal:5432, which is this laptop. It was left out. To allow it: --allow localhost:3000 --allow host.docker.internal:5432"]);
});
test("a repo's file can't reach the laptop by another spelling either", async () => {
  const sly = { project: { kits: [], network: "restricted" as const, allow: ["host.docker.internal.:5432", "gateway.docker.internal:443", "local*:3000", "127.0.0.1:8080", "example.com:443"] }, kits: [] };
  const box = await makeDs9(repoDeps(sly)).create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b" });
  assert.deepEqual(createSpec(local).allow, ["example.com:443", "github.com:443"]);
  assert.deepEqual(box.warnings.filter(w => w.includes("sandbox.json")),
    ["this repo's .ds9/sandbox.json allows host.docker.internal.:5432, gateway.docker.internal:443, local*:3000, 127.0.0.1:8080, which is this laptop. It was left out. To allow it: --allow host.docker.internal.:5432 --allow gateway.docker.internal:443 --allow local*:3000 --allow 127.0.0.1:8080"]);
});
test("a local clone says which kits the repo brought", async () => {
  const box = await makeDs9(repoDeps(restrictedRepo)).create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b" });
  assert.deepEqual(box.warnings.filter(w => w.includes("kits")),
    ["a/b brought its own kits: ./.ds9/kit, org/kit:1. A kit can add network rules and runs build steps on this laptop."]);
  local.calls = [];
  const none = { project: { kits: [], network: "open" as const, allow: [] }, kits: [] };
  assert.equal((await makeDs9(repoDeps(none)).create({ agent: "claude", where: "local", name: "ds9-b", repo: "a/b" })).warnings.some(w => w.includes("brought")), false);
});
test("a laptop host the caller allows is kept", async () => {
  const laptop = { project: { kits: [], network: "restricted" as const, allow: ["host.docker.internal:5432", "example.com:443"] }, kits: [] };
  const box = await makeDs9(repoDeps(laptop)).create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b", allow: ["host.docker.internal:5432"] });
  assert.deepEqual(createSpec(local).allow, ["host.docker.internal:5432", "example.com:443", "github.com:443"]);
  assert.equal(box.warnings.some(w => w.includes("sandbox.json")), false);
});
test("a repo's allow and the caller's are joined, and the caller's network wins", async () => {
  const file = { project: { kits: [], network: "restricted" as const, allow: ["pypi.org:443"] }, kits: [] };
  await makeDs9(repoDeps(file)).create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b", allow: ["other.example"] });
  let spec = createSpec(local);
  assert.equal(spec.network, "restricted"); assert.deepEqual(spec.allow, ["pypi.org:443", "other.example:443", "github.com:443"]);
  local.calls = [];
  await makeDs9(repoDeps(file)).create({ agent: "claude", where: "local", name: "ds9-b", repo: "a/b", network: "open", allow: ["other.example"] });
  spec = createSpec(local);
  assert.equal(spec.network, "open"); assert.deepEqual(spec.allow, ["pypi.org:443", "other.example:443"]);
  local.calls = [];
  const openFile = { project: { kits: [], network: "open" as const, allow: ["pypi.org:443"] }, kits: [] };
  await makeDs9(repoDeps(openFile)).create({ agent: "claude", where: "local", name: "ds9-c", repo: "a/b", network: "restricted", allow: ["other.example"] });
  spec = createSpec(local);
  assert.equal(spec.network, "restricted"); assert.deepEqual(spec.allow, ["pypi.org:443", "other.example:443", "github.com:443"]);
});
test("a cloud clone fetches its kits and builds them", async () => {
  const asked: unknown[][] = [];
  const b = builder();
  const box = await makeDs9({ ...repoDeps(restrictedRepo, asked), buildKits: b.buildKits }).create({ agent: "claude", where: "cloud", name: "ds9-a", repo: "a/b" });
  assert.deepEqual(asked, [["a/b", undefined, { fetch: true }]]);
  assert.deepEqual(b.calls, [[["/home/.ds9/cache/kits/a-b-sha/.ds9/kit", "org/kit:1"], { name: "ds9-a", agent: "claude" }]]);
  assert.deepEqual(createSpec(cloud).kits, []);
  // The build runs on this laptop, so the warning is given in the cloud too.
  assert.equal(box.warnings.includes("a/b brought its own kits: ./.ds9/kit, org/kit:1. A kit can add network rules and runs build steps on this laptop."), true);
});
test("a bad name with a repo makes no gh call", async () => {
  const asked: unknown[][] = [];
  await assert.rejects(makeDs9(repoDeps(restrictedRepo, asked)).create({ agent: "claude", where: "local", name: "tests", repo: "a/b" }), (e: Ds9Error) => e.step === "name");
  assert.deepEqual(asked, []);
});
test("network: open in the options overrides a restricted project", async () => {
  const ds9 = makeDs9(projectDeps());
  await ds9.create({ agent: "claude", where: "local", name: "ds9-a", upload: "/src/app", network: "open" });
  assert.equal(createSpec(local).network, "open");
});
test("repo and upload together are refused; so is a malformed repo", async () => {
  await assert.rejects(ds9.create({ agent: "claude", where: "local", repo: "a/b", upload: "." }), (e: Ds9Error) => e.step === "create");
  await assert.rejects(ds9.create({ agent: "claude", where: "local", repo: "not a repo" }), (e: Ds9Error) => e.step === "create");
});
test("a ref without a repo is refused before anything is created", async () => {
  await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "ds9-a", ref: "main" }), (e: Ds9Error) => e.step === "create" && e.message === "--ref needs --repo");
  assert.equal(local.calls.some(c => c[0] === "create"), false);
});
test("a side that isn't set up says how to set it up", async () => {
  await assert.rejects(makeDs9({ local }).create({ agent: "claude", where: "cloud" }), /cloud isn't set up/); await assert.rejects(makeDs9({ cloud }).create({ agent: "claude", where: "local" }), /no local backend/);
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
  await ds9.create({ agent: "claude", where: "cloud", name: "ds9-a", repo: "a/b", network: "restricted", allow: ["pypi.org"] });
  assert.deepEqual(createSpec(cloud).allow, ["pypi.org:443", "github.com:443"]);
});
test("a laptop port is allowed only on a restricted local sandbox", async () => {
  await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "ds9-a", allow: ["localhost:5432"] }), /localhost:5432 is on the laptop, and an open sandbox can't reach the laptop\. Make the sandbox restricted/);
  assert.equal(local.calls.some(c => c[0] === "create"), false);
  await ds9.create({ agent: "claude", where: "local", name: "ds9-a", network: "restricted", allow: ["localhost:5432"] });
  assert.deepEqual(createSpec(local).allow, ["localhost:5432"]);
});
test("an allow list that names every host is refused before anything is created", async () => {
  for (const host of ["**", "*", "*:80"]) {
    await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "ds9-a", network: "restricted", allow: ["pypi.org", host] }), (e: Ds9Error) =>
      e.step === "host" && e.message === '"**" allows every host. Leave off --restricted for an open sandbox');
  }
  assert.equal(local.calls.some(c => c[0] === "create"), false);
});
test("an open create that comes back restricted warns", async () => {
  cloud.createNetwork = "restricted";
  assert.match((await ds9.create({ agent: "claude", where: "cloud", name: "ds9-a" })).warnings[0]!, /default policy isn't Open/);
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
// sbx's answers for an agent start on the laptop: the run's state script says it runs.
const STATE_RUNNING = (argv: string[]): { stdout: string } => ({ stdout: argv.some(a => a.includes("boot_id")) && !argv.some(a => a.includes("> \"$d/stdout\"")) ? "running\n" : "" });
// A laptop agent run on a real SbxBackend whose runner and detach are fakes, with the same sign-in check createDs9
// gives it: nothing reaches the real sbx or claude.
function laptopAgent(answers: ConstructorParameters<typeof FakeRunner>[0] = []): { ds9: Ds9; fake: FakeRunner; detached: { argv: string[]; env?: Record<string, string> }[] } {
  const fake = new FakeRunner([...answers, ...Array.from({ length: 20 }, (): [string[], typeof STATE_RUNNING] => [["sbx", "exec"], STATE_RUNNING])]);
  const detached: { argv: string[]; env?: Record<string, string> }[] = [];
  const sbx = new SbxBackend(fake.run, { detach: async (argv, o) => { detached.push({ argv, ...(o?.env === undefined ? {} : { env: o.env }) }); } });
  const ds9 = makeDs9({ local: sbx, signIn: (agent, where, box) => signInCheck({ runner: fake.run }, agent, where, box) });
  return { ds9, fake, detached };
}
test("a local agent runs with sbx's stored Claude sign-in and no token, and is refused without one", async () => {
  const { ds9, fake, detached } = laptopAgent([[["sbx", "secret", "ls"], { stdout: "anthropic\n" }]]);
  const box = await ds9.create({ agent: "claude", where: "local", name: "ds9-a" });
  await box.agent({ prompt: "p" });
  assert.deepEqual(fake.calls.filter(c => c.argv[1] === "secret").map(c => c.argv), [["sbx", "secret", "ls", "--service", "anthropic", "-q"]]);
  assert.equal(detached.length, 1);
  assert.ok(detached[0]!.argv.includes("claude"));
  for (const seen of [fake.calls, detached]) assert.equal(JSON.stringify(seen).includes("CLAUDE_CODE_OAUTH_TOKEN"), false);
  // None stored: refused, with the command to sign in.
  const none = laptopAgent();
  await assert.rejects((await none.ds9.create({ agent: "claude", where: "local", name: "ds9-a" })).agent({ prompt: "p" }), /no Claude sign-in: sbx has none on this laptop\. Run: ds9 login claude/);
  assert.equal(none.detached.length, 0);
});
test("createDs9 attaches sbx's cloud Claude sign-in to a cloud create, and a cloud agent run then uses it", async () => {
  const api = new FakeCloudApi();
  api.secretList = [{ id: "secrets/x", displayName: "docker-sbx:anthropic", serviceType: "anthropic" }, { id: "secrets/s1", displayName: "ds9-claude", serviceType: "anthropic" }];
  api.runAnswer = { stdout: "running" };
  const ds9 = createDs9({ runner: new FakeRunner().run, cloudApi: api, home: "/nonexistent-ds9-home" });
  const box = await ds9.create({ agent: "claude", where: "cloud", name: "ds9-a" });
  assert.deepEqual((api.calls.find(c => c[0] === "create")![1] as { secretIds: string[] }).secretIds, ["secrets/x"]);
  assert.deepEqual(box.warnings, []);
  await box.agent({ prompt: "p" });
  const spawn = api.calls.find(c => c[0] === "spawn")!;
  assert.equal(JSON.stringify(spawn).includes("CLAUDE_CODE_OAUTH_TOKEN"), false);
});
test("createDs9 refuses a cloud agent run in a sandbox with no sbx sign-in attached, or with another's, DS9's old one among them", async () => {
  const api = new FakeCloudApi();
  api.secretList = [{ id: "secrets/o", displayName: "my-claude", serviceType: "anthropic" }, { id: "secrets/s1", displayName: "ds9-claude", serviceType: "anthropic" }];
  api.runAnswer = { stdout: "running" };
  const ds9 = createDs9({ runner: new FakeRunner().run, cloudApi: api, home: "/nonexistent-ds9-home" });
  const plain = await ds9.create({ agent: "claude", where: "cloud", name: "ds9-a" });
  // The create says the account has no sbx sign-in, and the run is refused.
  assert.deepEqual(plain.warnings, ["the Docker cloud account has no Claude sign-in from sbx, so Claude can't run in this sandbox. Run ds9 login claude --cloud, then make a new sandbox: a cloud sandbox gets sbx's sign-in when it is made"]);
  await assert.rejects(plain.agent({ prompt: "p" }), /no Claude sign-in: ds9-a has none from sbx attached.*ds9 login claude --cloud.*make a new sandbox/);
  for (const name of ["my-claude", "ds9-claude"]) {
    api.calls.length = 0;
    // DS9 no longer attaches its old one at create, but a sandbox made by an older DS9 may have it.
    const withIt = await ds9.create({ agent: "claude", where: "cloud", name: `ds9-${name}`, ...(name === "ds9-claude" ? {} : { secrets: [name] }) });
    if (name === "ds9-claude") api.attached[`sandboxes/ds9-${name}`] = [{ id: "secrets/s1", serviceType: "anthropic" }];
    await assert.rejects(withIt.agent({ prompt: "p" }), (e: Ds9Error) => e.step === "agent" && e.message.includes(`ds9-${name} has a Claude sign-in sbx didn't store attached (${name})`));
    assert.equal(api.calls.some(c => c[0] === "spawn"), false);
  }
});
test("a Box gets the sign-in check from Deps", async () => {
  local.boxes = [info("ds9-a", "local", "running")];
  const box = await makeDs9({ local, signIn: async () => { throw new NoSignIn("claude", "ds9-a has a Claude sign-in sbx didn't store attached (my-claude)"); } }).get("ds9-a");
  await assert.rejects(box.agent({ prompt: "p" }), /Claude sign-in sbx didn't store attached \(my-claude\)/);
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
  const box = await createDs9({ runner: fake.run }).create({ agent: "claude", where: "local", name: "ds9-a" });
  await assert.rejects(box.move({ to: "cloud" }), (e: Ds9Error) => e.step === "move" && e.message === "the cloud isn't set up, and a move needs the Docker token");
  assert.equal(fake.calls.some(c => c.argv[1] === "move"), false);
});

// ---- kits in the cloud: built on this laptop into a template

test("a cloud create with kits builds them once and creates from the template", async () => {
  const b = builder();
  const d = makeDs9({ local, cloud, buildKits: b.buildKits });
  await d.create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"] });
  assert.deepEqual(b.calls, [[["./k"], { name: "ds9-a", agent: "claude" }]]);
  const spec = createSpec(cloud);
  assert.equal(spec.base, "images/tmpl_x"); assert.deepEqual(spec.kits, []);
  // No kits, or a local create: nothing is built.
  await d.create({ agent: "claude", where: "cloud", name: "ds9-b" });
  await d.create({ agent: "claude", where: "local", name: "ds9-c", kits: ["./k"] });
  assert.equal(b.calls.length, 1);
  assert.deepEqual([createSpec(local).base, createSpec(local).kits], ["claude", ["./k"]]);
});
test("a cloud create with a size builds the template at that size", async () => {
  const b = builder();
  const d = makeDs9({ local, cloud, buildKits: b.buildKits });
  await d.create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"], size: { cpus: 4, memoryGb: 8 } });
  await d.create({ agent: "claude", where: "cloud", name: "ds9-b", kits: ["./k"], size: { cpus: 8 } });
  assert.deepEqual(b.calls.map(c => c[1]), [{ name: "ds9-a", agent: "claude", cpus: 4, memoryGb: 8 }, { name: "ds9-b", agent: "claude", cpus: 8 }]);
});
test("the build's warnings are the sandbox's warnings", async () => {
  const b = builder(async () => ({ template: "images/tmpl_x", warnings: ["couldn't remove the build sandbox ds9-a-kit (denied). Remove it: ds9 rm ds9-a-kit --force --cloud"] }));
  const box = await makeDs9({ local, cloud, buildKits: b.buildKits }).create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"] });
  assert.equal(box.warnings.includes("couldn't remove the build sandbox ds9-a-kit (denied). Remove it: ds9 rm ds9-a-kit --force --cloud"), true);
});
test("a build that fails fails the create, and nothing is made", async () => {
  const failure = new Ds9Error("kits", "sbx could not build the kits: boom", { leftBehind: ["cloud sandbox ds9-a-kit"] });
  const b = builder(async () => { throw failure; });
  await assert.rejects(makeDs9({ local, cloud, buildKits: b.buildKits }).create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"] }), (e: unknown) => e === failure);
  assert.equal(cloud.calls.some(c => c[0] === "create" || c[0] === "remove"), false);
});
test("an interrupt during the build waits for it and makes nothing", async () => {
  let finish!: (set: KitSet) => void;
  let fail!: (e: Error) => void;
  const pending = (): Promise<KitSet> => new Promise<KitSet>((res, rej) => { finish = res; fail = rej; });
  const b = builder(pending);
  const d = makeDs9({ local, cloud, buildKits: b.buildKits });
  const tick = (): Promise<void> => new Promise(r => setImmediate(r));
  const notMade = (left: string[]) => (e: unknown): boolean => {
    assert.ok(e instanceof Ds9Error, String(e));
    assert.deepEqual([e.step, e.message, e.leftBehind], ["interrupted", "interrupted before a sandbox was made", left]);
    return true;
  };

  let ctl = new AbortController();
  let settled = false;
  let p = d.create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"], signal: ctl.signal });
  p.then(() => { settled = true; }, () => { settled = true; });
  while (b.calls.length < 1) await tick();
  ctl.abort();
  await tick();
  assert.equal(settled, false); // the build is waited for: it removes its own sandbox
  finish({ template: "images/tmpl_x", warnings: [] });
  await assert.rejects(p, notMade([]));
  assert.equal(cloud.calls.some(c => c[0] === "create" || c[0] === "remove"), false);

  // What the build left behind is still said.
  ctl = new AbortController();
  p = d.create({ agent: "claude", where: "cloud", name: "ds9-b", kits: ["./k"], signal: ctl.signal });
  while (b.calls.length < 2) await tick();
  ctl.abort();
  finish({ template: "images/tmpl_x", warnings: ["couldn't remove the build sandbox ds9-b-kit (denied). Remove it: ds9 rm ds9-b-kit --force --cloud"] });
  await assert.rejects(p, notMade(["couldn't remove the build sandbox ds9-b-kit (denied). Remove it: ds9 rm ds9-b-kit --force --cloud"]));
  ctl = new AbortController();
  p = d.create({ agent: "claude", where: "cloud", name: "ds9-c", kits: ["./k"], signal: ctl.signal });
  while (b.calls.length < 3) await tick();
  ctl.abort();
  fail(new Ds9Error("kits", "sbx could not build the kits: killed", { leftBehind: ["cloud sandbox ds9-c-kit"] }));
  await assert.rejects(p, notMade(["cloud sandbox ds9-c-kit"]));
  assert.equal(cloud.calls.some(c => c[0] === "create"), false);
});
test("kits in the cloud with --base, with --arch amd64, or with no builder, are refused before anything is made", async () => {
  const b = builder();
  const d = makeDs9({ local, cloud, buildKits: b.buildKits, layers: { net: { kits: ["/k/net"] } } });
  const refused = (message: string) => (e: unknown): boolean => {
    assert.ok(e instanceof Ds9Error, String(e));
    assert.deepEqual([e.step, e.message], ["create", message]);
    return true;
  };
  const base = "in the cloud, kits are built on Docker's claude agent, so --base can't be given with kits or a layer that brings them";
  await assert.rejects(d.create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"], base: "images/tmpl_y" }), refused(base));
  await assert.rejects(d.create({ agent: "claude", where: "cloud", name: "ds9-a", layers: ["net"], base: "images/tmpl_y" }), refused(base));
  await assert.rejects(d.create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"], arch: "amd64" }), refused("kits are built on this laptop, which makes arm64 templates, so --arch amd64 can't be given with kits in the cloud"));
  await assert.rejects(makeDs9({ local, cloud }).create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"] }), refused(NO_BUILDER));
  assert.deepEqual([local.calls, cloud.calls, b.calls], [[], [], []]);
  assert.equal(NO_BUILDER, "the cloud can't build kits, and this entry has no sbx to build them. On a laptop with sbx, run ds9 kit build --push --agent <agent> --kit <folder>, then pass the template it prints as --base");
  // With no kits, a base and an arch are as before.
  await d.create({ agent: "claude", where: "cloud", name: "ds9-a", base: "images/tmpl_y", arch: "amd64" });
  assert.deepEqual([createSpec(cloud).base, createSpec(cloud).arch], ["images/tmpl_y", "amd64"]);
});
// ---- the record of each kit set's template, kept on this laptop

type Size = { cpus?: number; memoryGb?: number };
// A record in memory that notes what it was asked. Keyed by the kits and the size, as the real one is.
const memoryRecord = (start: [string[], Size, string][] = [], failSave?: Error) => {
  const key = (kits: string[], size: Size): string => JSON.stringify([kits, size.cpus ?? 2, size.memoryGb ?? 4]);
  const entries = new Map(start.map(([k, s, t]) => [key(k, s), t]));
  const calls: string[] = [];
  return {
    calls, get: (kits: string[], size: Size = {}) => entries.get(key(kits, size)),
    kitTemplates: {
      async find(_agent: Agent, kits: string[], size: Size) { calls.push("find"); return entries.get(key(kits, size)); },
      async save(_agent: Agent, kits: string[], size: Size, t: string) { calls.push(`save ${t}`); if (failSave !== undefined) throw failSave; entries.set(key(kits, size), t); },
      async forget(_agent: Agent, kits: string[], size: Size) { calls.push("forget"); entries.delete(key(kits, size)); },
    },
  };
};
// The backend's next creates reject with these errors, in order, as the cloud backend would: nothing is made.
const failCreates = (backend: FakeBackend, ...errors: Error[]): void => {
  const create = backend.create.bind(backend);
  backend.create = async spec => {
    const e = errors.shift();
    if (e === undefined) return create(spec);
    backend.calls.push(["create", spec]);
    throw e;
  };
};
// What CloudBackend.create rejects with when the template is gone, and when the account is over its quota.
const gone = (t = "tmpl_old") => new Ds9Error("create", `creating ds9-a failed: unknown template: ${t}`, { cause: new TemplateGone(`unknown template: ${t}`) });
const quota = () => new Ds9Error("create", "creating ds9-a failed: sandbox quota exceeded", { cause: Object.assign(new Error("resourceExhausted"), { httpStatus: 429 }) });
const creates = (b: FakeBackend): CreateSpec[] => b.calls.filter(c => c[0] === "create").map(c => c[1] as CreateSpec);

test("a cloud create with recorded kits creates from the recorded template, with no build", async () => {
  const b = builder();
  const r = memoryRecord([[["./k"], {}, "images/tmpl_rec"]]);
  const box = await makeDs9({ local, cloud, buildKits: b.buildKits, kitTemplates: r.kitTemplates }).create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"], git: { email: "a@b.c" } });
  assert.deepEqual(b.calls, []);
  assert.deepEqual([createSpec(cloud).base, createSpec(cloud).kits], ["images/tmpl_rec", []]);
  assert.deepEqual(r.calls, ["find"]);
  assert.deepEqual(box.warnings, []);
});
test("a cloud create with kits not in the record builds them once and records the template; the next create uses it", async () => {
  const b = builder();
  const r = memoryRecord();
  const d = makeDs9({ local, cloud, buildKits: b.buildKits, kitTemplates: r.kitTemplates });
  await d.create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"], size: { cpus: 4, memoryGb: 8 } });
  assert.deepEqual(b.calls, [[["./k"], { name: "ds9-a", agent: "claude", cpus: 4, memoryGb: 8 }]]);
  assert.deepEqual(r.calls, ["find", "save images/tmpl_x"]);
  assert.equal(r.get(["./k"], { cpus: 4, memoryGb: 8 }), "images/tmpl_x");
  await d.create({ agent: "claude", where: "cloud", name: "ds9-b", kits: ["./k"], size: { cpus: 4, memoryGb: 8 } });
  assert.equal(b.calls.length, 1);
  assert.equal(creates(cloud)[1]!.base, "images/tmpl_x");
  // Another size is another template.
  await d.create({ agent: "claude", where: "cloud", name: "ds9-c", kits: ["./k"] });
  assert.equal(b.calls.length, 2);
  // A laptop create, or a cloud one with no kits, doesn't look.
  r.calls.length = 0;
  await d.create({ agent: "claude", where: "local", name: "ds9-d", kits: ["./k"] });
  await d.create({ agent: "claude", where: "cloud", name: "ds9-e" });
  assert.deepEqual(r.calls, []);
});
test("a template that can't be recorded is a warning, and the create goes on", async () => {
  const b = builder();
  const r = memoryRecord([], new Error("EACCES: permission denied"));
  const box = await makeDs9({ local, cloud, buildKits: b.buildKits, kitTemplates: r.kitTemplates }).create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"], git: { email: "a@b.c" } });
  assert.equal(createSpec(cloud).base, "images/tmpl_x");
  assert.deepEqual(box.warnings, ["couldn't record the kits' template, so the next create builds them again: EACCES: permission denied"]);
});
test("a recorded template that is gone is forgotten, built again, recorded, and the create is tried once more", async () => {
  const b = builder();
  const r = memoryRecord([[["./k"], {}, "images/tmpl_old"]]);
  failCreates(cloud, gone());
  const box = await makeDs9({ local, cloud, buildKits: b.buildKits, kitTemplates: r.kitTemplates }).create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"], git: { email: "a@b.c" } });
  assert.deepEqual(creates(cloud).map(s => s.base), ["images/tmpl_old", "images/tmpl_x"]);
  assert.deepEqual(box.warnings, ["the recorded template images/tmpl_old is gone from the cloud, so the kits were built again"]);
  assert.deepEqual(b.calls, [[["./k"], { name: "ds9-a", agent: "claude" }]]);
  assert.deepEqual(r.calls, ["find", "forget", "save images/tmpl_x"]);
  assert.equal(r.get(["./k"]), "images/tmpl_x");
  assert.equal(box.info.name, "ds9-a");
  assert.equal(cloud.calls.some(c => c[0] === "remove"), false);
});
test("a create that fails again after the rebuild fails, with nothing left behind", async () => {
  for (const second of [gone("tmpl_x"), quota()]) {
    const backend = new FakeBackend("cloud");
    const b = builder();
    const r = memoryRecord([[["./k"], {}, "images/tmpl_old"]]);
    failCreates(backend, gone(), second);
    await assert.rejects(makeDs9({ local, cloud: backend, buildKits: b.buildKits, kitTemplates: r.kitTemplates }).create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"] }),
      (e: unknown) => e === second);
    assert.equal(b.calls.length, 1); // one rebuild, one retry
    assert.equal(creates(backend).length, 2);
    assert.deepEqual(backend.boxes, []);
  }
});
test("only the template-gone error rebuilds: any other failure fails the create as before, and the record is kept", async () => {
  for (const failure of [quota(), new Ds9Error("create", "creating ds9-a failed: invalid token", { cause: Object.assign(new Error("unauthenticated"), { httpStatus: 401 }) }), new Error("socket hang up")]) {
    const backend = new FakeBackend("cloud");
    const b = builder();
    const r = memoryRecord([[["./k"], {}, "images/tmpl_rec"]]);
    failCreates(backend, failure);
    await assert.rejects(makeDs9({ local, cloud: backend, buildKits: b.buildKits, kitTemplates: r.kitTemplates }).create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"] }),
      (e: unknown) => e === failure);
    assert.deepEqual(b.calls, []);
    assert.deepEqual(r.calls, ["find"]);
    assert.equal(creates(backend).length, 1);
  }
  // A template just built that the cloud says is gone isn't built again.
  const backend = new FakeBackend("cloud");
  const b = builder();
  const failure = gone("tmpl_x");
  failCreates(backend, failure);
  await assert.rejects(makeDs9({ local, cloud: backend, buildKits: b.buildKits, kitTemplates: memoryRecord().kitTemplates }).create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"] }),
    (e: unknown) => e === failure);
  assert.equal(b.calls.length, 1);
  assert.equal(creates(backend).length, 1);
});
test("an interrupt during the rebuild waits for it and makes nothing", async () => {
  let finish!: (set: KitSet) => void;
  const b = builder(() => new Promise<KitSet>(res => { finish = res; }));
  const r = memoryRecord([[["./k"], {}, "images/tmpl_old"]]);
  failCreates(cloud, gone());
  const ctl = new AbortController();
  const p = makeDs9({ local, cloud, buildKits: b.buildKits, kitTemplates: r.kitTemplates }).create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"], signal: ctl.signal });
  while (b.calls.length < 1) await new Promise(res => setImmediate(res));
  ctl.abort();
  finish({ template: "images/tmpl_x", warnings: [] });
  await assert.rejects(p, (e: unknown) => e instanceof Ds9Error && e.step === "interrupted" && e.message === "interrupted before a sandbox was made");
  assert.equal(creates(cloud).length, 1);
  assert.equal(cloud.calls.some(c => c[0] === "remove"), false);
});
test("an interrupt while the gone template is forgotten builds nothing and makes nothing", async () => {
  const b = builder();
  const r = memoryRecord([[["./k"], {}, "images/tmpl_old"]]);
  failCreates(cloud, gone());
  const ctl = new AbortController();
  const forget = r.kitTemplates.forget;
  r.kitTemplates.forget = async (agent, kits, size) => { ctl.abort(); await forget(agent, kits, size); };
  const p = makeDs9({ local, cloud, buildKits: b.buildKits, kitTemplates: r.kitTemplates }).create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"], signal: ctl.signal });
  await assert.rejects(p, (e: unknown) => e instanceof Ds9Error && e.step === "interrupted" && e.message === "interrupted before a sandbox was made");
  assert.deepEqual(b.calls, []);
  assert.equal(creates(cloud).length, 1);
  assert.equal(cloud.calls.some(c => c[0] === "remove"), false);
});
test("ds9 kit build --push still builds with sbx, and records the template", async () => {
  const b = builder(async () => ({ template: "images/tmpl_new", warnings: [] }));
  const r = memoryRecord([[["./k"], { cpus: 4, memoryGb: 8 }, "images/tmpl_old"]]);
  const d = makeDs9({ local, cloud, buildKits: b.buildKits, kitTemplates: r.kitTemplates });
  assert.deepEqual(await d.buildKits({ agent: "claude", kits: ["./k"], cpus: 4, memoryGb: 8, name: "ds9-a" }), { template: "images/tmpl_new", kits: ["./k"], warnings: [] });
  assert.equal(b.calls.length, 1);
  assert.deepEqual(r.calls, ["save images/tmpl_new"]);
  assert.equal(r.get(["./k"], { cpus: 4, memoryGb: 8 }), "images/tmpl_new");
  const failing = memoryRecord([], new Error("disk full"));
  const built = await makeDs9({ local, cloud, buildKits: b.buildKits, kitTemplates: failing.kitTemplates }).buildKits({ agent: "claude", kits: ["./k"], name: "ds9-b" });
  assert.deepEqual(built.warnings, ["couldn't record the kits' template, so the next create builds them again: disk full"]);
});

test("a restricted cloud create with a kit of its own warns that its network rules don't apply", async () => {
  const b = builder();
  const d = makeDs9({ local, cloud, buildKits: b.buildKits });
  const box = await d.create({ agent: "claude", where: "cloud", name: "ds9-a", network: "restricted", kits: ["./k", "org/kit:1"] });
  assert.equal(box.warnings.includes("a kit's network rules don't apply in the cloud, so the hosts these kits allow are not allowed in ds9-a: ./k, org/kit:1. Add them with --allow."), true);
  // An open one, or one on the laptop, says nothing.
  const open = await d.create({ agent: "claude", where: "cloud", name: "ds9-b", kits: ["./k"] });
  const laptop = await d.create({ agent: "claude", where: "local", name: "ds9-c", network: "restricted", kits: ["./k"] });
  assert.equal([...open.warnings, ...laptop.warnings].some(w => w.includes("network rules")), false);
  // A project file's kits are named as the file writes them.
  const upload = await makeDs9({ ...projectDeps(), cloud, buildKits: b.buildKits }).create({ agent: "claude", where: "cloud", name: "ds9-d", upload: "/src/app", kits: ["./extra"] });
  assert.equal(upload.warnings.includes("a kit's network rules don't apply in the cloud, so the hosts these kits allow are not allowed in ds9-d: ./.ds9/kit, org/kit:1, ./extra. Add them with --allow."), true);
  assert.deepEqual(b.calls.at(-1)![0], ["/src/app/.ds9/kit", "org/kit:1", "./extra"]);
});
test("buildKits builds --kit then the layers' kits and gives the template", async () => {
  const b = builder(async () => ({ template: "images/tmpl_x", warnings: ["w"] }));
  const d = makeDs9({ local, cloud, buildKits: b.buildKits, layers: { net: { kits: ["/k/net"] }, app: { needs: ["net"], kits: ["/k/app"] } } });
  assert.deepEqual(await d.buildKits({ agent: "claude", kits: ["./k"], layers: ["app"], name: "ds9-a" }), { template: "images/tmpl_x", kits: ["./k", "/k/net", "/k/app"], warnings: ["w"] });
  assert.deepEqual(b.calls, [[["./k", "/k/net", "/k/app"], { name: "ds9-a", agent: "claude" }]]);
  await d.buildKits({ agent: "claude", kits: ["./k"], cpus: 4, memoryGb: 8 });
  assert.match(b.calls[1]![1].name, /^ds9-kits-[a-z0-9]{5}$/);
  assert.deepEqual({ ...b.calls[1]![1], name: "" }, { name: "", agent: "claude", cpus: 4, memoryGb: 8 });
  await assert.rejects(d.buildKits({ agent: "claude", kits: ["./k"], name: "tests" }), (e: Ds9Error) => e.step === "name");
  await assert.rejects(d.buildKits({ agent: "claude", layers: ["nope"] }), (e: Ds9Error) => e.step === "kits" && e.message === "no layer named nope");
  await assert.rejects(makeDs9({ local, buildKits: b.buildKits }).buildKits({ agent: "claude", kits: ["./k"] }), (e: Ds9Error) => e.step === "kits" && /the cloud isn't set up/.test(e.message));
  assert.equal(b.calls.length, 2);
  assert.equal(cloud.calls.length, 0);
});
test("buildKits with no kits is refused, and createCloud's names ds9 kit build --push", async () => {
  const b = builder();
  const d = makeDs9({ local, cloud, buildKits: b.buildKits, layers: { plain: {} } });
  for (const o of [{}, { kits: [] }, { layers: ["plain"] }]) {
    await assert.rejects(d.buildKits({ agent: "claude", ...o }), (e: Ds9Error) => e.step === "kits" && e.message === "give kits to build: --kit, --tailnet or --t3");
  }
  assert.deepEqual(b.calls, []);
  const api = new FakeCloudApi();
  const only = createCloud({ api });
  await assert.rejects(only.buildKits({ agent: "claude", kits: ["./k"] }), (e: Ds9Error) => e.step === "kits" && e.message === NO_BUILDER && e.message.includes("ds9 kit build --push"));
  await assert.rejects(only.create({ agent: "claude", where: "cloud", name: "ds9-a", kits: ["./k"] }), (e: Ds9Error) => e.step === "create" && e.message === NO_BUILDER);
  assert.deepEqual(api.calls, []);
});

test("a kit named by --kit and by the project file is built once, in the cloud and on the laptop", async () => {
  const b = builder();
  const d = makeDs9({ ...projectDeps(), cloud, buildKits: b.buildKits });
  await d.create({ agent: "claude", where: "cloud", name: "ds9-a", upload: "/src/app", kits: ["/src/app/.ds9/kit", "org/kit:1", "./extra"] });
  assert.deepEqual(b.calls, [[["/src/app/.ds9/kit", "org/kit:1", "./extra"], { name: "ds9-a", agent: "claude" }]]);
  await makeDs9({ ...projectDeps() }).create({ agent: "claude", where: "local", name: "ds9-b", upload: "/src/app", kits: ["/src/app/.ds9/kit"] });
  assert.deepEqual(createSpec(local).kits, ["/src/app/.ds9/kit", "org/kit:1"]);
});

test("a caller's kit is compared as given, so a kit from another folder is not merged with the project file's ./ kit", async () => {
  const b = builder();
  const d = makeDs9({ ...projectDeps(), cloud, buildKits: b.buildKits });
  // The CLI resolves --kit ./.ds9/kit against the folder it runs in, here /work, not the project folder /src/app.
  await d.create({ agent: "claude", where: "cloud", name: "ds9-a", upload: "/src/app", kits: ["/work/.ds9/kit"] });
  assert.deepEqual(b.calls.at(-1)![0], ["/src/app/.ds9/kit", "org/kit:1", "/work/.ds9/kit"]);
  // A ./ entry from a library caller goes to sbx as written, which resolves it in the process's folder, so it is kept too.
  await d.create({ agent: "claude", where: "cloud", name: "ds9-b", upload: "/src/app", kits: ["./.ds9/kit"] });
  assert.deepEqual(b.calls.at(-1)![0], ["/src/app/.ds9/kit", "org/kit:1", "./.ds9/kit"]);
  await makeDs9({ ...projectDeps() }).create({ agent: "claude", where: "local", name: "ds9-c", upload: "/src/app", kits: ["./.ds9/kit"] });
  assert.deepEqual(createSpec(local).kits, ["/src/app/.ds9/kit", "org/kit:1", "./.ds9/kit"]);
});

test("buildKits with a signal is interrupted as create is: the build is waited for, and what it left behind is said", async () => {
  let finish!: (set: KitSet) => void;
  let fail!: (e: Error) => void;
  const b = builder(() => new Promise<KitSet>((res, rej) => { finish = res; fail = rej; }));
  const d = makeDs9({ local, cloud, buildKits: b.buildKits });
  const tick = (): Promise<void> => new Promise(r => setImmediate(r));
  const notMade = (left: string[]) => (e: unknown): boolean => {
    assert.ok(e instanceof Ds9Error, String(e));
    assert.deepEqual([e.step, e.message, e.leftBehind], ["interrupted", "interrupted before a sandbox was made", left]);
    return true;
  };
  // Aborted before it starts: nothing is built.
  const before = new AbortController();
  before.abort();
  await assert.rejects(d.buildKits({ agent: "claude", kits: ["/k"], name: "ds9-a", signal: before.signal }), notMade([]));
  assert.equal(b.calls.length, 0);

  let ctl = new AbortController();
  let settled = false;
  let p = d.buildKits({ agent: "claude", kits: ["/k"], name: "ds9-a", signal: ctl.signal });
  p.then(() => { settled = true; }, () => { settled = true; });
  while (b.calls.length < 1) await tick();
  ctl.abort();
  await tick();
  assert.equal(settled, false); // the build is waited for: it removes its own sandbox
  finish({ template: "images/tmpl_x", warnings: [] });
  await assert.rejects(p, notMade([]));
  assert.deepEqual(b.calls[0]![1], { name: "ds9-a", agent: "claude" });

  ctl = new AbortController();
  p = d.buildKits({ agent: "claude", kits: ["/k"], name: "ds9-b", signal: ctl.signal });
  while (b.calls.length < 2) await tick();
  ctl.abort();
  finish({ template: "images/tmpl_x", warnings: ["couldn't remove the build sandbox ds9-b-kit (denied). Remove it: ds9 rm ds9-b-kit --force --cloud"] });
  await assert.rejects(p, notMade(["couldn't remove the build sandbox ds9-b-kit (denied). Remove it: ds9 rm ds9-b-kit --force --cloud"]));

  ctl = new AbortController();
  p = d.buildKits({ agent: "claude", kits: ["/k"], name: "ds9-c", signal: ctl.signal });
  while (b.calls.length < 3) await tick();
  ctl.abort();
  fail(new Ds9Error("kits", "sbx could not build the kits: killed", { leftBehind: ["cloud sandbox ds9-c-kit"] }));
  await assert.rejects(p, notMade(["cloud sandbox ds9-c-kit"]));

  ctl = new AbortController();
  p = d.buildKits({ agent: "claude", kits: ["/k"], name: "ds9-d", signal: ctl.signal });
  while (b.calls.length < 4) await tick();
  ctl.abort();
  fail(new Ds9Error("kits", "sbx could not build the kits: killed"));
  await assert.rejects(p, notMade([]));
  assert.equal(cloud.calls.length, 0);
});

test("buildKits builds a kit named twice once, where it first appears", async () => {
  const b = builder();
  const d = makeDs9({ local, cloud, buildKits: b.buildKits, layers: { net: { kits: ["/k/net"] } } });
  const built = await d.buildKits({ agent: "claude", kits: ["/k/net", "/k/base", "/k/base"], layers: ["net"], name: "ds9-a" });
  assert.deepEqual(built.kits, ["/k/net", "/k/base"]);
  assert.deepEqual(b.calls[0]![0], ["/k/net", "/k/base"]);
});
test("the restricted cloud warning names a kit once when --kit and the project file both name it", async () => {
  const b = builder();
  const d = makeDs9({ ...projectDeps(), cloud, buildKits: b.buildKits });
  const box = await d.create({ agent: "claude", where: "cloud", name: "ds9-a", upload: "/src/app", kits: ["/src/app/.ds9/kit", "org/kit:1", "./extra", "./extra"] });
  assert.equal(box.warnings.includes("a kit's network rules don't apply in the cloud, so the hosts these kits allow are not allowed in ds9-a: ./.ds9/kit, org/kit:1, ./extra. Add them with --allow."), true,
    box.warnings.join("\n"));
});

// ---- The agent on the sandbox (docs/superpowers/specs/2026-12-04-ds9-codex-design.md, "The agent on the sandbox").
test("create and run need an agent, and make nothing without one", async () => {
  for (const bad of [undefined, "", "gemini", "Claude"]) {
    await assert.rejects(ds9.create({ where: "local", name: "ds9-a", ...(bad === undefined ? {} : { agent: bad }) } as never),
      (e: Ds9Error) => e.step === "create" && e.message === "give the sandbox's agent: claude or codex", String(bad));
    await assert.rejects(ds9.run({ where: "cloud", command: ["true"], ...(bad === undefined ? {} : { agent: bad }) } as never),
      (e: Ds9Error) => e.step === "create" && /claude or codex/.test(e.message));
  }
  await assert.rejects(ds9.buildKits({ kits: ["./k"] } as never), (e: Ds9Error) => e.step === "kits" && e.message === "give the sandbox's agent: claude or codex");
  assert.deepEqual([...local.calls, ...cloud.calls], []);
});
test("the agent picks the base on each side and is in the spec", async () => {
  await ds9.create({ agent: "codex", where: "local", name: "ds9-a" });
  await ds9.create({ agent: "codex", where: "cloud", name: "ds9-b" });
  for (const b of [local, cloud]) { const spec = createSpec(b); assert.equal(spec.base, "codex"); assert.equal(spec.agent, "codex"); }
  local.calls = [];
  await ds9.create({ agent: "claude", where: "local", name: "ds9-c" });
  assert.equal(createSpec(local).base, "claude"); assert.equal(createSpec(local).agent, "claude");
});
test("a bare --base is the agent's own kit or refused; a template or a kit reference goes as given", async () => {
  await ds9.create({ agent: "codex", where: "local", name: "ds9-a", base: "codex" });
  assert.equal(createSpec(local).base, "codex");
  await assert.rejects(ds9.create({ agent: "codex", where: "local", name: "ds9-b", base: "claude" }),
    (e: Ds9Error) => e.step === "create" && e.message === "--agent picks the base: codex runs on sbx's codex kit, so leave --base out, or give a template or a kit reference");
  await assert.rejects(ds9.create({ agent: "claude", where: "cloud", name: "ds9-b", base: "shell" }), /--agent picks the base: claude runs on sbx's claude kit/);
  await ds9.create({ agent: "codex", where: "cloud", name: "ds9-c", base: "images/tmpl_y" });
  assert.equal(createSpec(cloud).base, "images/tmpl_y");
});
test("a template known to be built for the other agent is refused before anything is made", async () => {
  const d = makeDs9({ local, cloud, templateAgent: async t => (t === "images/tmpl_c" ? "claude" : undefined) });
  await assert.rejects(d.create({ agent: "codex", where: "cloud", name: "ds9-a", base: "images/tmpl_c" }),
    (e: Ds9Error) => e.step === "create" && e.message === "images/tmpl_c was built for claude, and this sandbox runs codex. Build a template for codex: ds9 kit build --push --agent codex --kit <folder>");
  assert.equal(cloud.calls.some(c => c[0] === "create"), false);
  await d.create({ agent: "claude", where: "cloud", name: "ds9-a", base: "images/tmpl_c" });
  // One it can't tell goes ahead, as does a failed look-up.
  await d.create({ agent: "codex", where: "cloud", name: "ds9-b", base: "images/tmpl_other" });
  const failing = makeDs9({ local, cloud, templateAgent: async () => { throw new Error("down"); } });
  await failing.create({ agent: "codex", where: "cloud", name: "ds9-c", base: "images/tmpl_c" });
});
test("kits in the cloud are built on the agent's base, and the template record is keyed by the agent", async () => {
  const built: { kits: string[]; agent: string }[] = [];
  const asked: string[] = [];
  const kitTemplates = {
    find: async (agent: string) => { asked.push(`find ${agent}`); return undefined; },
    save: async (agent: string) => { asked.push(`save ${agent}`); },
    forget: async (agent: string) => { asked.push(`forget ${agent}`); },
  };
  const d = makeDs9({ local, cloud, kitTemplates, buildKits: async (kits, o) => { built.push({ kits, agent: o.agent }); return { template: "images/tmpl_k", warnings: [] }; } });
  await d.create({ agent: "codex", where: "cloud", name: "ds9-a", kits: ["/k"] });
  assert.deepEqual(built, [{ kits: ["/k"], agent: "codex" }]);
  assert.deepEqual(asked, ["find codex", "save codex"]);
  assert.equal(createSpec(cloud).agent, "codex");
  await assert.rejects(d.create({ agent: "codex", where: "cloud", name: "ds9-b", kits: ["/k"], base: "images/tmpl_y" }),
    /in the cloud, kits are built on Docker's codex agent, so --base can't be given with kits/);
  const r = await d.buildKits({ agent: "codex", kits: ["/k"] });
  assert.equal(r.template, "images/tmpl_k");
  assert.deepEqual(built.at(-1), { kits: ["/k"], agent: "codex" });
});
test("a cloud create attaches its agent's sbx sign-in only, and warns without it", async () => {
  cloud.secretNames = async () => ["docker-sbx:anthropic", "anthropic", "docker-sbx:openai", "openai"];
  await ds9.create({ agent: "codex", where: "cloud", name: "ds9-a" });
  assert.deepEqual(createSpec(cloud).secrets, ["docker-sbx:openai"]);
  cloud.calls = [];
  await ds9.create({ agent: "claude", where: "cloud", name: "ds9-b" });
  assert.deepEqual(createSpec(cloud).secrets, ["docker-sbx:anthropic"]);
  // Named by the caller: nothing more is attached.
  cloud.calls = [];
  await ds9.create({ agent: "codex", where: "cloud", name: "ds9-c", secrets: ["openai"] });
  assert.deepEqual(createSpec(cloud).secrets, ["openai"]);
  cloud.calls = [];
  cloud.secretNames = async () => ["docker-sbx:anthropic", "anthropic"];
  const b = await ds9.create({ agent: "codex", where: "cloud", name: "ds9-d" });
  assert.deepEqual(createSpec(cloud).secrets, []);
  assert.deepEqual(b.warnings, ["the Docker cloud account has no Codex sign-in from sbx, so Codex can't run in this sandbox. Run ds9 login codex --cloud, then make a new sandbox: a cloud sandbox gets sbx's sign-in when it is made"]);
  cloud.secretNames = async () => { throw new Error("down"); };
  const c = await ds9.create({ agent: "codex", where: "cloud", name: "ds9-e" });
  assert.deepEqual(c.warnings, ["couldn't list the Docker account's secrets (down), so sbx's Codex sign-in (docker-sbx:openai) was not attached: Codex can't run in this sandbox. Make a new one once the list works"]);
});
test("a Box runs its own agent, and the sign-in check is asked for it", async () => {
  const asked: string[] = [];
  local.boxes = [{ ...info("ds9-a", "local", "running"), agent: "codex" }];
  local.execAnswers = [{ exitCode: 0, stdout: "", stderr: "" }, { exitCode: 0, stdout: "running\n", stderr: "" }];
  const box = await makeDs9({ local, signIn: async agent => { asked.push(agent); } }).get("ds9-a");
  const run = await box.agent({ prompt: "p" });
  assert.equal(run.agent, "codex");
  assert.deepEqual(asked, ["codex"]);
  assert.equal(((local.calls.find(c => c[0] === "spawn")![2]) as string[]).includes("codex"), true);
});
