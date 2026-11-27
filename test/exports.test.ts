import { test } from "node:test";
import assert from "node:assert/strict";
import { Ds9Error, createDs9 } from "../src/index.ts";
import { createCloud, Ds9Error as CloudDs9Error } from "../src/cloud/index.ts";

test("both entry points export their functions and the same Ds9Error", () => {
  assert.notEqual(createDs9, undefined);
  assert.notEqual(createCloud, undefined);
  assert.notEqual(Ds9Error, undefined);
  assert.notEqual(CloudDs9Error, undefined);
  assert.equal(Ds9Error, CloudDs9Error);
});
