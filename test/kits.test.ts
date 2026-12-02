import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("../", import.meta.url).pathname;
const KITS = ["kits/base/base.yaml", "kits/tailnet/tailnet.yaml", "kits/t3/t3.yaml", ".ds9/kit/workbook.yaml"];

test("every DS9 kit declares its agent context as @2 only", () => {
  for (const file of KITS) {
    const text = readFileSync(join(root, file), "utf8");
    assert.equal(text.includes("agent-context@1"), false, file);
    assert.equal(text.includes("agent-context@2"), true, file);
  }
});
