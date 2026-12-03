// A layer marked beside runs its created step next to the workspace steps (mkdir, clone or upload, the Git identity),
// and a layer's ahead work starts once the name is checked, next to the sandbox's create.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeDs9, type Layer } from "../src/core.ts";
import type { Box } from "../src/box.ts";
import { Ds9Error } from "../src/errors.ts";
import type { ExecResult } from "../src/types.ts";
import { FakeBackend } from "./fakes.ts";

const ok: ExecResult = { exitCode: 0, stdout: "", stderr: "" };
const tick = (): Promise<void> => new Promise(r => setImmediate(r));
const isMkdir = (args: unknown[]): boolean => (args[1] as string[])[0] === "mkdir";
const isClone = (args: unknown[]): boolean => (args[1] as string[])[1] === "clone";

// A promise and the functions that settle it.
function gate(): { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void } {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((a, b) => { resolve = () => a(); reject = b; });
  return { promise, resolve, reject };
}

let local: FakeBackend;
let heard: string[];
let dropped: number;
let net: { started: ReturnType<typeof gate>; finish: ReturnType<typeof gate>; fail?: unknown; left: string[] };
const removes = (): number => local.calls.filter(c => c[0] === "remove").length;

// net is beside, with ahead work; app needs it and runs after both branches.
const layers = (): Record<string, Layer> => ({
  net: {
    beside: true,
    ahead: name => {
      heard.push(`ahead ${name} after ${local.calls.map(c => c[0]).join(",")}`);
      return {
        created: async (box: Box) => {
          heard.push(`net created ${box.info.name}`);
          net.started.resolve();
          await net.finish.promise;
          if (net.fail !== undefined) throw net.fail;
          return ["net warning"];
        },
        drop: async () => { dropped++; return net.left; },
      };
    },
    removed: async i => { heard.push(`net removed ${i.name}`); return []; },
  },
  app: { needs: ["net"], created: async box => { heard.push(`app created ${box.info.name}`); return []; } },
});

beforeEach(() => {
  local = new FakeBackend("local");
  local.execAnswers = [ok, ok];
  heard = [];
  dropped = 0;
  net = { started: gate(), finish: gate(), left: [] };
});

test("a beside layer runs while the workspace steps run, and a layer that needs it runs after both", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  const mkdir = local.hold("exec", isMkdir);
  const p = ds9.create({ where: "local", name: "ds9-a", layers: ["app"] });
  await mkdir.reached;
  await net.started.promise; // the layer started while mkdir is still held
  assert.deepEqual(heard.slice(1), ["net created ds9-a"]);
  mkdir.release();
  await tick(); await tick();
  assert.equal(heard.includes("app created ds9-a"), false); // still waits for net
  net.finish.resolve();
  const box = await p;
  assert.deepEqual(heard.slice(1), ["net created ds9-a", "app created ds9-a"]);
  assert.ok(box.warnings.includes("net warning"));
  assert.equal(dropped, 0);
});

test("ahead work starts after the name check and before the sandbox's create ends", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  const create = local.hold("create");
  const p = ds9.create({ where: "local", name: "ds9-a", layers: ["app"] });
  await create.reached;
  assert.deepEqual(heard, ["ahead ds9-a after list"]); // the name check, then the create, which is still held
  create.release();
  net.finish.resolve();
  await p;
});

test("a generated name is the one ahead work gets", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  net.finish.resolve();
  const box = await ds9.create({ where: "local", layers: ["net"] });
  assert.match(heard[0]!, new RegExp(`^ahead ${box.info.name} after `));
});

test("a failed workspace step waits for the beside layer before the sandbox is removed", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  local.execAnswers = [{ exitCode: 1, stdout: "", stderr: "no space" }];
  const p = ds9.create({ where: "local", name: "ds9-a", layers: ["app"] });
  await net.started.promise;
  await tick(); await tick();
  assert.equal(removes(), 0); // the layer is still running
  net.finish.resolve();
  await assert.rejects(p, (e: Ds9Error) => e.step === "create" && /no space/.test(e.message) && e.leftBehind.length === 0);
  assert.equal(removes(), 1);
  assert.equal(dropped, 1);
  assert.ok(heard.includes("net removed ds9-a"));
  assert.equal(heard.includes("app created ds9-a"), false);
});

test("a failed beside layer waits for the workspace steps, and its error is thrown", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  net.fail = new Ds9Error("tailnet", "the tailnet login failed in ds9-a: nope");
  const mkdir = local.hold("exec", isMkdir);
  const p = ds9.create({ where: "local", name: "ds9-a", layers: ["app"] });
  await net.started.promise;
  net.finish.resolve();
  await tick(); await tick();
  assert.equal(removes(), 0); // mkdir is still held
  mkdir.release();
  await assert.rejects(p, (e: Ds9Error) => e.step === "net" && /the tailnet login failed in ds9-a: nope/.test(e.message) && e.leftBehind.length === 0);
  assert.equal(removes(), 1);
  assert.equal(dropped, 1);
});

test("when both branches fail, the first error is thrown with what the other left behind", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  net.fail = new Ds9Error("tailnet", "late failure", { leftBehind: ["tailnet node ds9-a"] });
  local.execAnswers = [{ exitCode: 1, stdout: "", stderr: "no space" }];
  const p = ds9.create({ where: "local", name: "ds9-a", layers: ["app"] });
  await net.started.promise;
  await tick();
  net.finish.resolve();
  await assert.rejects(p, (e: Ds9Error) => {
    assert.equal(e.step, "create");
    assert.match(e.message, /no space/);
    assert.deepEqual(e.leftBehind, ["tailnet node ds9-a"]);
    return true;
  });
  assert.equal(removes(), 1);
});

test("the same, the other way round: the layer failed first", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  net.fail = new Ds9Error("tailnet", "early failure", { leftBehind: ["tailnet node ds9-a"] });
  const clone = local.hold("exec", isClone);
  local.execAnswers = [ok, { exitCode: 128, stdout: "", stderr: "repo not found" }];
  const p = ds9.create({ where: "local", name: "ds9-a", repo: "o/r", layers: ["app"] });
  await clone.reached;
  net.finish.resolve();
  await tick(); await tick();
  clone.release();
  await assert.rejects(p, (e: Ds9Error) => e.step === "net" && /early failure/.test(e.message) && e.leftBehind.join() === "tailnet node ds9-a");
  // The clone's error leaves nothing behind. A failed removal adds the name after the layer's own.
  local.fail.remove = new Error("busy");
  net = { started: gate(), finish: gate(), left: [], fail: new Ds9Error("tailnet", "early failure", { leftBehind: ["tailnet node ds9-b"] }) };
  local.execAnswers = [ok, { exitCode: 128, stdout: "", stderr: "repo not found" }];
  const clone2 = local.hold("exec", isClone);
  const p2 = ds9.create({ where: "local", name: "ds9-b", repo: "o/r", layers: ["app"] });
  await clone2.reached;
  net.finish.resolve();
  await tick(); await tick();
  clone2.release();
  await assert.rejects(p2, (e: Ds9Error) => e.step === "net" && e.leftBehind.join() === "tailnet node ds9-b,ds9-b");
});

test("a failed backend create drops the ahead work, and what it left is said", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  net.left = ["an unused tailnet auth key"];
  local.fail.create = new Error("sbx create failed");
  await assert.rejects(ds9.create({ where: "local", name: "ds9-a", layers: ["app"] }), (e: Ds9Error) =>
    /sbx create failed/.test(e.message) && e.leftBehind.join() === "an unused tailnet auth key");
  assert.equal(dropped, 1);
});

test("a failed later layer drops the ahead work too", async () => {
  const l = layers();
  l.app!.created = async () => { throw new Ds9Error("t3", "link failed"); };
  const ds9 = makeDs9({ local, layers: l });
  net.finish.resolve();
  await assert.rejects(ds9.create({ where: "local", name: "ds9-a", layers: ["app"] }), (e: Ds9Error) => e.step === "app" && /link failed/.test(e.message));
  assert.equal(dropped, 1);
  assert.equal(removes(), 1);
});

const interrupted = (e: unknown): boolean => {
  assert.ok(e instanceof Ds9Error, String(e));
  assert.deepEqual([e.step, e.message], ["interrupted", "interrupted: ds9-a was removed"]);
  return true;
};

test("an interrupt during the workspace steps removes the sandbox and drops the ahead work", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  const ctl = new AbortController();
  const clone = local.hold("exec", isClone);
  const p = ds9.create({ where: "local", name: "ds9-a", repo: "o/r", layers: ["app"], signal: ctl.signal });
  await clone.reached;
  await net.started.promise;
  ctl.abort();
  await assert.rejects(p, interrupted);
  assert.equal(removes(), 1);
  assert.equal(dropped, 1);
  assert.equal(heard.includes("app created ds9-a"), false);
  // The held clone ends after the removal: no later workspace step starts.
  const before = local.calls.length;
  clone.release();
  net.finish.resolve();
  await tick(); await tick();
  assert.deepEqual(local.calls.slice(before).filter(c => c[0] === "exec"), []);
});

test("an interrupt during the beside layer removes the sandbox and drops the ahead work", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  const ctl = new AbortController();
  const p = ds9.create({ where: "local", name: "ds9-a", layers: ["app"], signal: ctl.signal });
  await net.started.promise;
  await tick(); await tick(); // the workspace steps are done; the layer still runs
  ctl.abort();
  await assert.rejects(p, interrupted);
  assert.equal(removes(), 1);
  assert.equal(dropped, 1);
  net.finish.resolve();
  await tick();
  assert.equal(heard.includes("app created ds9-a"), false);
});

test("an interrupt while the backend's create is in flight drops the ahead work", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  const ctl = new AbortController();
  const create = local.hold("create");
  const p = ds9.create({ where: "local", name: "ds9-a", layers: ["app"], signal: ctl.signal });
  await create.reached;
  ctl.abort();
  create.release();
  await assert.rejects(p, interrupted);
  assert.equal(dropped, 1);
});

test("without a beside layer the workspace steps and the layers run in order, as before", async () => {
  const order: string[] = [];
  const ds9 = makeDs9({ local, layers: { plain: { created: async () => { order.push(`layer after ${local.calls.filter(c => c[0] === "exec").length} execs`); return []; } } } });
  await ds9.create({ where: "local", name: "ds9-a", layers: ["plain"] });
  assert.deepEqual(order, ["layer after 2 execs"]);
});
