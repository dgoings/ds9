import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeDs9, type Ds9 } from "../src/core.ts";
import { Ds9Error } from "../src/errors.ts";
import type { ExecResult } from "../src/types.ts";
import { FakeBackend } from "./fakes.ts";

const ok: ExecResult = { exitCode: 0, stdout: "", stderr: "" };
const hasIdentity: ExecResult = { exitCode: 0, stdout: "a@b.c\n", stderr: "" };
const tick = (): Promise<void> => new Promise(r => setImmediate(r));
const isClone = (args: unknown[]): boolean => (args[1] as string[])[1] === "clone";
const isCommand = (args: unknown[]): boolean => (args[1] as string[])[0] === "npm";

let local: FakeBackend;
let ds9: Ds9;
let ctl: AbortController;
beforeEach(() => {
  local = new FakeBackend("local");
  ds9 = makeDs9({ local });
  local.execAnswers = [ok, hasIdentity];
  ctl = new AbortController();
});

const removes = (): number => local.calls.filter(c => c[0] === "remove").length;
const interrupted = (message: string, leftBehind: string[]) => (e: unknown): boolean => {
  assert.ok(e instanceof Ds9Error, String(e));
  assert.deepEqual([e.step, e.message, e.leftBehind], ["interrupted", message, leftBehind]);
  return true;
};
const removed = interrupted("interrupted: ds9-a was removed", []);
const stillThere = interrupted("interrupted: ds9-a is still there", ["ds9-a"]);

test("create aborted before it is called makes nothing", async () => {
  ctl.abort();
  await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "ds9-a", signal: ctl.signal }), interrupted("interrupted before a sandbox was made", []));
  await assert.rejects(ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["npm", "test"], signal: ctl.signal }), interrupted("interrupted before a sandbox was made", []));
  assert.deepEqual(local.calls, []);
});

test("create aborted while the backend's create is in flight waits for it, then removes once", async () => {
  const h = local.hold("create");
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", signal: ctl.signal });
  await h.reached;
  ctl.abort();
  await tick();
  assert.equal(removes(), 0);   // not before the sandbox exists
  h.release();
  await assert.rejects(p, removed);
  assert.equal(removes(), 1);
  assert.deepEqual(local.calls.at(-1), ["remove", "ds9-a"]);
});

const notMade = interrupted("interrupted before a sandbox was made", []);
const createdName = (): string => (local.calls.find(c => c[0] === "create")![1] as { name: string }).name;
const box = (name: string) => ({ name, where: "local" as const, id: name, status: "running" as const, network: "open" as const });

test("a backend create that rejects after the abort, with no sandbox listed, made nothing and removes nothing", async () => {
  const h = local.hold("create");
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", signal: ctl.signal });
  await h.reached;
  ctl.abort();
  h.release(new Error("sbx create exited 130"));
  await assert.rejects(p, notMade);
  assert.equal(removes(), 0);
});

test("the same with keep: made nothing, and nothing is named", async () => {
  const h = local.hold("create");
  const p = ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["npm", "test"], keep: true, signal: ctl.signal });
  await h.reached;
  ctl.abort();
  h.release(new Error("sbx create exited 130"));
  await assert.rejects(p, notMade);
  assert.equal(removes(), 0);
});

test("a given name whose create rejects after the abort, while a sandbox of that name is listed, is not removed", async () => {
  const h = local.hold("create");
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", signal: ctl.signal });
  await h.reached;
  local.boxes.push(box("ds9-a"));   // another call made it
  ctl.abort();
  h.release(new Error("ds9-a already exists"));
  await assert.rejects(p, interrupted(
    "interrupted: creating ds9-a failed, and a sandbox named ds9-a exists. It was not removed, because another call may have made it", ["ds9-a"]));
  assert.equal(removes(), 0);
});

test("a generated name whose create rejects after the abort, while that name is listed, is removed", async () => {
  const h = local.hold("create");
  const p = ds9.create({ agent: "claude", where: "local", signal: ctl.signal });
  await h.reached;
  const name = createdName();
  local.boxes.push(box(name));   // half made by this call
  ctl.abort();
  h.release(new Error("sbx create exited 130"));
  await assert.rejects(p, interrupted(`interrupted: ${name} was removed`, []));
  assert.deepEqual(local.calls.filter(c => c[0] === "remove"), [["remove", name]]);
});

test("a given name whose create rejects after the abort, when the list can't be read, is not removed", async () => {
  const h = local.hold("create");
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", signal: ctl.signal });
  await h.reached;
  local.fail.list = new Error("sbx ls failed");
  ctl.abort();
  h.release(new Error("sbx create exited 130"));
  await assert.rejects(p, interrupted(
    "interrupted: creating ds9-a failed, and DS9 couldn't check whether a sandbox named ds9-a exists", ["ds9-a"]));
  assert.equal(removes(), 0);
});

test("a generated name whose create rejects after the abort, when the list can't be read, is still removed", async () => {
  const h = local.hold("create");
  const p = ds9.create({ agent: "claude", where: "local", signal: ctl.signal });
  await h.reached;
  const name = createdName();
  local.fail.list = new Error("sbx ls failed");
  ctl.abort();
  h.release(new Error("sbx create exited 130"));
  await assert.rejects(p, interrupted(`interrupted: ${name} was removed`, []));
  assert.equal(removes(), 1);
});

test("create aborted during the clone removes at once, without waiting for the clone", async () => {
  const h = local.hold("exec", isClone);
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b", signal: ctl.signal });
  await h.reached;
  ctl.abort();
  await assert.rejects(p, removed);   // the clone is still held here
  assert.deepEqual(local.calls.at(-1), ["remove", "ds9-a"]);
  h.release();
  await tick();
  assert.equal(removes(), 1);
});

test("a clone that fails at the same moment as the abort is an interrupt, and the sandbox is removed once", async () => {
  local.execAnswers = [ok, { exitCode: 130, stdout: "", stderr: "killed" }];
  const h = local.hold("exec", isClone);
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b", signal: ctl.signal });
  await h.reached;
  h.release();
  ctl.abort();
  await assert.rejects(p, removed);
  await tick();
  assert.equal(removes(), 1);
});

test("run aborted while the command runs removes the sandbox, even when the command then resolves", async () => {
  const h = local.hold("exec", isCommand);
  const p = ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["npm", "test"], signal: ctl.signal });
  await h.reached;
  ctl.abort();
  h.release();
  await assert.rejects(p, removed);
  assert.equal(removes(), 1);
});

test("run whose command resolves at the moment of the abort is still interrupted", async () => {
  const h = local.hold("exec", isCommand);
  const p = ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["npm", "test"], signal: ctl.signal });
  await h.reached;
  h.release();
  ctl.abort();
  await assert.rejects(p, removed);
  assert.equal(removes(), 1);
});

test("run aborted after the command, while the sandbox is being removed, rejects and removes once", async () => {
  const h = local.hold("remove");
  const p = ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["npm", "test"], signal: ctl.signal });
  await h.reached;
  ctl.abort();
  h.release();
  await assert.rejects(p, removed);
  assert.equal(removes(), 1);
});

test("run with keep aborted removes nothing and names the sandbox", async () => {
  const h = local.hold("exec", isCommand);
  const p = ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["npm", "test"], keep: true, signal: ctl.signal });
  await h.reached;
  ctl.abort();
  await assert.rejects(p, stillThere);
  assert.equal(removes(), 0);
  h.release();
});

test("an interrupted run whose removal fails names the sandbox as still there", async () => {
  local.fail.remove = new Error("busy");
  const h = local.hold("exec", isCommand);
  const p = ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["npm", "test"], signal: ctl.signal });
  await h.reached;
  ctl.abort();
  await assert.rejects(p, stillThere);
  h.release();
});

test("a removal that fails because the sandbox is already gone counts as removed", async () => {
  const h = local.hold("exec", isCommand);
  const p = ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["npm", "test"], signal: ctl.signal });
  await h.reached;
  local.boxes = [];
  local.fail.remove = new Error("no sandbox named ds9-a");
  ctl.abort();
  await assert.rejects(p, removed);
  h.release();
});

test("a step left behind by an interrupt that rejects later is not an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const note = (e: unknown): void => { unhandled.push(e); };
  process.on("unhandledRejection", note);
  try {
    const clone = local.hold("exec", isClone);
    const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", repo: "a/b", signal: ctl.signal });
    await clone.reached;
    ctl.abort();
    await assert.rejects(p, removed);
    clone.release(new Error("sbx exec exited 130"));

    const run = new AbortController();
    local.execAnswers = [ok, hasIdentity];
    const cmd = local.hold("exec", isCommand);
    const q = ds9.run({ agent: "claude", where: "local", name: "ds9-b", command: ["npm", "test"], signal: run.signal });
    await cmd.reached;
    run.abort();
    await assert.rejects(q, interrupted("interrupted: ds9-b was removed", []));
    cmd.release(new Error("sbx exec exited 130"));

    for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual(unhandled, []);
    assert.equal(removes(), 2);   // the failed clone's own cleanup doesn't remove ds9-a a second time
  } finally {
    process.off("unhandledRejection", note);
  }
});

test("without a signal nothing changes", async () => {
  const out = await ds9.run({ agent: "claude", where: "local", name: "ds9-a", command: ["true"] });
  assert.equal(out.kept, false);
});
