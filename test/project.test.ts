import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseProject, readProject, saveAllow } from "../src/project.ts";
import { Ds9Error } from "../src/errors.ts";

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
