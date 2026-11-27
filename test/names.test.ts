import { test } from "node:test";
import assert from "node:assert/strict";
import { generateName, slug, validateName } from "../src/names.ts";
import { Ds9Error } from "../src/errors.ts";

for (const good of ["ds9-a", "ds9-tests-1", "ds9-" + "a".repeat(35)]) test(`accepts ${good}`, () => validateName(good));
for (const bad of ["tests-1", "ds9-", "ds9-A", "ds9--", "ds9-a-", "ds9-" + "a".repeat(36), "ds9-a b", "ds9-a.b"])
  test(`rejects ${bad}`, () => assert.throws(() => validateName(bad), (e: Ds9Error) => e.step === "name"));
test("slug", () => {
  assert.equal(slug("My_Repo.js"), "my-repo-js");
  assert.equal(slug("--"), "box");
  assert.equal(slug("a".repeat(40)).length, 28);
});
test("generateName skips taken names", () => {
  const seq = ["aaaaa", "bbbbb"]; let i = 0;
  assert.equal(generateName("My Repo", new Set(["ds9-my-repo-aaaaa"]), () => seq[i++]!), "ds9-my-repo-bbbbb");
});
test("generateName gives up after 50 tries", () =>
  assert.throws(() => generateName("x", new Set(["ds9-x-aaaaa"]), () => "aaaaa"), (e: Ds9Error) => e.step === "name"));
test("a generated name is valid, and the longest is 38 characters", () => {
  const name = generateName("a".repeat(60), new Set());
  validateName(name);
  assert.equal(name.length, 38);
});
// The Python ds9 sweep acts on ds9-<anything>-<4 letters or digits>; a five-character suffix never has that shape.
test("a generated name ends in five letters or digits, which the Python sweep's pattern doesn't match", () => {
  const name = generateName("my-app", new Set());
  assert.match(name, /^ds9-my-app-[a-z0-9]{5}$/);
  assert.doesNotMatch(name, /^ds9-[a-z0-9-]+-[a-z0-9]{4}$/);
});
test("the name message gives the pattern's real limit", () =>
  assert.throws(() => validateName("ds9-" + "a".repeat(36)), (e: Ds9Error) => /at most 39 characters/.test(e.message)));
