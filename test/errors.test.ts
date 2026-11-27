import { test } from "node:test";
import assert from "node:assert/strict";
import { Ds9Error } from "../src/errors.ts";

test("Ds9Error carries the step, the command and what was left", () => {
  const e = new Ds9Error("clone", "git clone exited 128", { command: "sbx exec ds9-a -- git clone", leftBehind: ["ds9-a"] });
  assert.equal(e.step, "clone"); assert.equal(e.command, "sbx exec ds9-a -- git clone");
  assert.deepEqual(e.leftBehind, ["ds9-a"]); assert.ok(e instanceof Error); assert.equal(e.name, "Ds9Error");
});
test("leftBehind defaults to empty", () => assert.deepEqual(new Ds9Error("x", "y").leftBehind, []));
