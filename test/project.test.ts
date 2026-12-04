import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findProject, parseProject, readProject, saveAllow } from "../src/project.ts";
import { makeDs9 } from "../src/core.ts";
import { Ds9Error } from "../src/errors.ts";
import type { CreateSpec } from "../src/types.ts";
import { FakeBackend } from "./fakes.ts";

let dir = "";
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "ds9-project-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

test("no file is the empty project", async () => assert.deepEqual(await readProject(dir), { kits: [], network: "open", allow: [] }));
test("undefined is the empty project", () => assert.deepEqual(parseProject(undefined), { kits: [], network: "open", allow: [] }));
test("reads kits, network and allow", () =>
  assert.deepEqual(parseProject('{"kits":["./.ds9/kit"],"network":"restricted","allow":["pypi.org"]}'), { kits: ["./.ds9/kit"], network: "restricted", allow: ["pypi.org:443"] }));
test("the Python-era file still reads", () =>
  assert.deepEqual(parseProject('{"kits":["./.ds9/kit"]}'), { kits: ["./.ds9/kit"], network: "open", allow: [] }));
for (const bad of ['[]', '{"kits":"x"}', '{"kits":[""]}', '{"network":"closed"}', '{"allow":[1]}', '{"other":1}', 'not json'])
  test(`parseProject rejects ${bad}`, () => assert.throws(() => parseProject(bad), (e: Ds9Error) => e.step === "project"));
test("a project file whose allow names every host is refused", () => {
  for (const host of ["**", "*"]) {
    assert.throws(() => parseProject(`{"network":"restricted","allow":["${host}"]}`), (e: Ds9Error) =>
      e.step === "project" && e.message === '.ds9/sandbox.json: "**" allows every host. Leave off --restricted for an open sandbox');
  }
});
test("readProject reads the file in .ds9", async () => {
  await mkdir(join(dir, ".ds9"));
  await writeFile(join(dir, ".ds9/sandbox.json"), '{"network":"restricted"}');
  assert.deepEqual(await readProject(dir), { kits: [], network: "restricted", allow: [] });
});
test("saveAllow merges, sorts, restricts and keeps kits", async () => {
  await mkdir(join(dir, ".ds9"));
  await writeFile(join(dir, ".ds9/sandbox.json"), '{"kits":["./k"],"allow":["b.io"]}');
  const out = await saveAllow(dir, ["a.io", "b.io:443", "**"]);
  assert.deepEqual(out.added, ["a.io:443"]);
  assert.deepEqual(out.project, { kits: ["./k"], network: "restricted", allow: ["a.io:443", "b.io:443"] });
  assert.equal(await readFile(join(dir, ".ds9/sandbox.json"), "utf8"),
    '{\n  "kits": [\n    "./k"\n  ],\n  "network": "restricted",\n  "allow": [\n    "a.io:443",\n    "b.io:443"\n  ]\n}\n');
});
test("saveAllow creates the folder and the file", async () => {
  await saveAllow(dir, ["a.io"]);
  assert.deepEqual((await readProject(dir)).allow, ["a.io:443"]);
});

// A project file is looked for in the folder, then in each folder above it, up to the top of the checkout.
const projectFile = async (folder: string, text: string): Promise<void> => {
  await mkdir(join(folder, ".ds9"), { recursive: true });
  await writeFile(join(folder, ".ds9/sandbox.json"), text);
};
test("a project file two folders up, at the top of the checkout, is found", async () => {
  await mkdir(join(dir, ".git")); await mkdir(join(dir, "packages/a"), { recursive: true });
  await projectFile(dir, '{"network":"restricted","allow":["pypi.org"]}');
  assert.deepEqual(await readProject(join(dir, "packages/a")), { kits: [], network: "restricted", allow: ["pypi.org:443"] });
  assert.deepEqual(await findProject(join(dir, "packages/a")), { dir, project: { kits: [], network: "restricted", allow: ["pypi.org:443"] } });
});
test("a project file above the folder with .git is not looked for", async () => {
  const repo = join(dir, "repo");
  await mkdir(join(repo, "sub"), { recursive: true }); await writeFile(join(repo, ".git"), "gitdir: /elsewhere\n");
  await projectFile(dir, '{"network":"restricted"}');
  assert.deepEqual(await readProject(join(repo, "sub")), { kits: [], network: "open", allow: [] });
});
test("with no .git above it, only the folder itself is looked at", async () => {
  await mkdir(join(dir, "sub"));
  await projectFile(dir, '{"network":"restricted"}');
  assert.deepEqual(await readProject(join(dir, "sub")), { kits: [], network: "open", allow: [] });
});
test("the nearest project file wins", async () => {
  await mkdir(join(dir, ".git")); await mkdir(join(dir, "a/b"), { recursive: true });
  await projectFile(dir, '{"network":"restricted"}');
  await projectFile(join(dir, "a"), '{"allow":["near.io"]}');
  assert.deepEqual(await findProject(join(dir, "a/b")), { dir: join(dir, "a"), project: { kits: [], network: "open", allow: ["near.io:443"] } });
});
test("a ./ kit resolves against the folder that holds the project file", async () => {
  await mkdir(join(dir, ".git")); await mkdir(join(dir, "packages/a"), { recursive: true });
  await projectFile(dir, '{"kits":["./.ds9/kit"]}');
  const local = new FakeBackend("local");
  const ds9 = makeDs9({ local, project: findProject, kitPath: (d, e) => resolve(d, e), snapshot: async () => new Uint8Array() });
  await ds9.create({ agent: "claude", where: "local", name: "ds9-a", upload: join(dir, "packages/a") });
  const spec = local.calls.find(c => c[0] === "create")![1] as CreateSpec;
  assert.deepEqual(spec.kits, [join(dir, ".ds9/kit")]);
});
test("saveAllow from a subfolder updates the project's file and makes no second one", async () => {
  await mkdir(join(dir, ".git")); await mkdir(join(dir, "packages/a"), { recursive: true });
  await projectFile(dir, '{"allow":["b.io"]}');
  await saveAllow(join(dir, "packages/a"), ["a.io"]);
  assert.deepEqual((await readProject(dir)).allow, ["a.io:443", "b.io:443"]);
  await assert.rejects(readFile(join(dir, "packages/a/.ds9/sandbox.json"), "utf8"), { code: "ENOENT" });
});
