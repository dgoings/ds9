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
  const seq = ["aaaa", "bbbb"]; let i = 0;
  assert.equal(generateName("My Repo", new Set(["ds9-my-repo-aaaa"]), () => seq[i++]!), "ds9-my-repo-bbbb");
});
test("generateName gives up after 50 tries", () =>
  assert.throws(() => generateName("x", new Set(["ds9-x-aaaa"]), () => "aaaa"), (e: Ds9Error) => e.step === "name"));
test("a generated name is valid", () => validateName(generateName("a".repeat(60), new Set())));
