import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { makeDs9 } from "../src/core.ts";
import { timed } from "../src/timing.ts";
import { FakeBackend } from "./fakes.ts";

// What the call writes to stderr, with DS9_TIMING set to `value` (undefined: unset) while it runs.
async function stderrOf(t: TestContext, value: string | undefined, fn: () => Promise<unknown>): Promise<string> {
  const before = process.env.DS9_TIMING;
  if (value === undefined) delete process.env.DS9_TIMING; else process.env.DS9_TIMING = value;
  let text = "";
  const write = t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { text += String(chunk); return true; });
  try { await fn(); } finally {
    write.mock.restore();
    if (before === undefined) delete process.env.DS9_TIMING; else process.env.DS9_TIMING = before;
  }
  return text;
}

const lines = (text: string): string[] => text.split("\n").filter(l => l !== "");

test("a create writes no timing without DS9_TIMING", async t => {
  const ds9 = makeDs9({ local: new FakeBackend("local") });
  assert.equal(await stderrOf(t, undefined, () => ds9.create({ where: "local", name: "ds9-a" })), "");
});

test("a create writes no timing when DS9_TIMING is not 1", async t => {
  const ds9 = makeDs9({ local: new FakeBackend("local") });
  assert.equal(await stderrOf(t, "0", () => ds9.create({ where: "local", name: "ds9-a" })), "");
});

test("with DS9_TIMING=1 a create writes one line per step, the whole create last", async t => {
  const ds9 = makeDs9({ local: new FakeBackend("local"), layers: { extra: { created: async () => [] } } });
  const text = await stderrOf(t, "1", () => ds9.create({ where: "local", name: "ds9-a", layers: ["extra"], git: { email: "a@b.c" } }));
  const got = lines(text);
  for (const l of got) assert.match(l, /^ds9 timing: .+ \d+ms$/);
  assert.deepEqual(got.map(l => l.replace(/^ds9 timing: /, "").replace(/ \d+ms$/, "")),
    ["list local", "backend create", "create mkdir -p", "identity", "extra layer", "create"]);
});

test("a timed step that fails still writes its line, and rethrows", async t => {
  const text = await stderrOf(t, "1", () => assert.rejects(timed("boom", async () => { throw new Error("no"); }), /no/));
  assert.match(text, /^ds9 timing: boom \d+ms\n$/);
});
