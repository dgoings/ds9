// A layer marked beside runs its created step next to the workspace steps (mkdir, clone or upload, the Git identity),
// and a layer's ahead work starts once the name is checked, next to the sandbox's create.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeDs9, type Layer } from "../src/core.ts";
import type { Box } from "../src/box.ts";
import { Ds9Error, TemplateGone } from "../src/errors.ts";
import type { TailscaleApi } from "../src/tailnet/api.ts";
import { tailnetLayer } from "../src/tailnet/layer.ts";
import { T3_SETTINGS_FILE, t3Layer } from "../src/t3/layer.ts";
import { T3 } from "../src/t3/t3.ts";
import type { CreateSpec, ExecOptions, ExecResult } from "../src/types.ts";
import { FakeBackend, FakeRunner } from "./fakes.ts";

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
let net: { started: ReturnType<typeof gate>; finish: ReturnType<typeof gate>; fail?: unknown; left: string[]; signal?: AbortSignal };
const removes = (): number => local.calls.filter(c => c[0] === "remove").length;

// net is beside, with ahead work; app needs it and runs after both branches.
const layers = (): Record<string, Layer> => ({
  net: {
    beside: true,
    ahead: name => {
      heard.push(`ahead ${name} after ${local.calls.map(c => c[0]).join(",")}`);
      return {
        created: async (box: Box, signal?: AbortSignal) => {
          heard.push(`net created ${box.info.name}`);
          net.signal = signal;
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
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["app"] });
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
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["app"] });
  await create.reached;
  assert.deepEqual(heard, ["ahead ds9-a after list"]); // the name check, then the create, which is still held
  create.release();
  net.finish.resolve();
  await p;
});

test("a generated name is the one ahead work gets", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  net.finish.resolve();
  const box = await ds9.create({ agent: "claude", where: "local", layers: ["net"] });
  assert.match(heard[0]!, new RegExp(`^ahead ${box.info.name} after `));
});

test("a failed workspace step waits for the beside layer before the sandbox is removed", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  local.execAnswers = [{ exitCode: 1, stdout: "", stderr: "no space" }];
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["app"] });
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
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["app"] });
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
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["app"] });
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
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", repo: "o/r", layers: ["app"] });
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
  const p2 = ds9.create({ agent: "claude", where: "local", name: "ds9-b", repo: "o/r", layers: ["app"] });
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
  await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["app"] }), (e: Ds9Error) =>
    /sbx create failed/.test(e.message) && e.leftBehind.join() === "an unused tailnet auth key");
  assert.equal(dropped, 1);
});

test("a failed later layer drops the ahead work too", async () => {
  const l = layers();
  l.app!.created = async () => { throw new Ds9Error("t3", "link failed"); };
  const ds9 = makeDs9({ local, layers: l });
  net.finish.resolve();
  await assert.rejects(ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["app"] }), (e: Ds9Error) => e.step === "app" && /link failed/.test(e.message));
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
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", repo: "o/r", layers: ["app"], signal: ctl.signal });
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
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["app"], signal: ctl.signal });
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
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["app"], signal: ctl.signal });
  await create.reached;
  ctl.abort();
  create.release();
  await assert.rejects(p, interrupted);
  assert.equal(dropped, 1);
});

test("without a beside layer the workspace steps and the layers run in order, as before", async () => {
  const order: string[] = [];
  const ds9 = makeDs9({ local, layers: { plain: { created: async () => { order.push(`layer after ${local.calls.filter(c => c[0] === "exec").length} execs`); return []; } } } });
  await ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["plain"] });
  assert.deepEqual(order, ["layer after 2 execs"]);
});

// ---- the beside branch's signal

test("a failed workspace step fires the beside branch's signal, and the create still waits for it", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  local.execAnswers = [{ exitCode: 1, stdout: "", stderr: "no space" }];
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["app"] });
  await net.started.promise;
  await tick(); await tick();
  assert.equal(net.signal?.aborted, true);
  assert.equal(removes(), 0);
  net.finish.resolve();
  await assert.rejects(p, (e: Ds9Error) => /no space/.test(e.message));
  assert.equal(removes(), 1);
});

test("the beside branch's signal is quiet on a good create, and fires on an interrupt", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  net.finish.resolve();
  await ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["app"] });
  assert.equal(net.signal?.aborted, false);
  net = { started: gate(), finish: gate(), left: [] };
  const ctl = new AbortController();
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-b", layers: ["app"], signal: ctl.signal });
  await net.started.promise;
  ctl.abort();
  await assert.rejects(p);
  assert.equal(net.signal?.aborted, true);
});

test("a layer that runs after both branches gets the create's signal, and a begin gets a signal", async () => {
  const signals: Record<string, AbortSignal | undefined> = {};
  const started = gate();
  const ds9 = makeDs9({ local, layers: {
    late: {
      begin: async (_box, stop) => { signals["begin"] = stop; return []; },
      created: async (_box, stop) => { signals["created"] = stop; started.resolve(); await new Promise(() => {}); return []; },
    },
  } });
  const ctl = new AbortController();
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["late"], signal: ctl.signal });
  await started.promise;
  assert.equal(signals["begin"]?.aborted, false);
  assert.equal(signals["created"]?.aborted, false);
  ctl.abort();
  await assert.rejects(p, interrupted);
  assert.equal(signals["created"]?.aborted, true);
});

test("an interrupt after one branch failed, while the other still runs, removes once and drops once", async () => {
  const ds9 = makeDs9({ local, layers: layers() });
  const ctl = new AbortController();
  local.execAnswers = [{ exitCode: 1, stdout: "", stderr: "no space" }];
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["app"], signal: ctl.signal });
  await net.started.promise;
  await tick(); await tick(); // mkdir has failed; the layer still runs
  assert.equal(removes(), 0);
  ctl.abort();
  await assert.rejects(p, interrupted);
  net.finish.resolve();
  await tick(); await tick();
  assert.equal(removes(), 1);
  assert.equal(dropped, 1);
});

// ---- with the real tailnet layer

const status = (state: string): ExecResult => ({ exitCode: 0, stdout: JSON.stringify({ BackendState: state }), stderr: "" });
const isStatus = (args: unknown[]): boolean => (args[1] as string[])[0] === "tailscale";
// A recorded call that is the login.
const isLogin = (call: unknown[]): boolean => call[0] === "exec" && (call[2] as string[])[0] === "ds9-tailscale-login";

// A tailnet layer on a fake Tailscale API with a clock, and a backend whose execs answer by command:
// `tailscale status` says NeedsLogin (or what states gives), a run's state is running (the cloud's begin starts the
// daemon as a run), and everything else succeeds.
function tailnet(backend: FakeBackend, states: string[] = []) {
  const api: string[] = [];
  let mints = 0;
  const clock = { now: 0 };
  const fake = {
    free: async (host: string) => { api.push(`free ${host}`); return []; },
    mintKey: async () => { mints++; api.push("mintKey"); return { id: `k${mints}`, key: `tskey-auth-${mints}` }; },
    deleteKey: async (id: string) => { api.push(`deleteKey ${id}`); },
  } as unknown as TailscaleApi;
  backend.execBy = argv => (argv[0] === "tailscale" ? status(states.shift() ?? "NeedsLogin") : argv[3] === "ds9-run" ? { ...ok, stdout: "running\n" } : ok);
  const layer = tailnetLayer({ api: async () => fake, kit: "/kits/tailnet", sleep: async () => {}, now: () => clock.now });
  return { api, clock, layer };
}
const execsAfter = (backend: FakeBackend, from: number): string[] =>
  backend.calls.slice(from).filter(c => c[0] === "exec").map(c => (c[2] as string[]).join(" "));

test("tailnet: no exec is issued after an interrupt rejects, beyond the one in flight", async () => {
  const t = tailnet(local, ["Starting", "Starting"]);
  const ds9 = makeDs9({ local, layers: { tailnet: t.layer } });
  const ctl = new AbortController();
  const wait = local.hold("exec", isStatus);
  const removal = local.hold("remove");
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["tailnet"], signal: ctl.signal });
  await wait.reached;
  ctl.abort();
  // The status call in flight ends while the removal still runs, before the ahead work is dropped: the signal alone
  // stops the wait.
  await removal.reached;
  const atAbort = local.calls.length;
  wait.release();
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(execsAfter(local, atAbort), []);
  removal.release();
  await assert.rejects(p, interrupted);
  const after = local.calls.length;
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(execsAfter(local, after), []);
  // The one free is the removal's (the layer's removed). The login freed nothing, and the unused key is deleted.
  assert.deepEqual(t.api, ["mintKey", "free ds9-a", "deleteKey k1"]);
});

test("tailnet: a failed workspace step stops the login before it frees the node or logs in", async () => {
  const t = tailnet(local);
  const ds9 = makeDs9({ local, layers: { tailnet: t.layer } });
  const wait = local.hold("exec", isStatus);
  const exec = local.exec.bind(local);
  // mkdir fails once the login's status call is in flight (the login starts once the begins have ended).
  local.exec = async (name: string, argv: string[], opts?: ExecOptions) => {
    if (argv[0] === "mkdir") { await wait.reached; return { exitCode: 1, stdout: "", stderr: "no space" }; }
    return exec(name, argv, opts);
  };
  const p = ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["tailnet"] });
  p.catch(() => {});
  await wait.reached;
  await tick(); await tick();
  wait.release();
  await assert.rejects(p, (e: Ds9Error) => e.step === "create" && /no space/.test(e.message) && e.leftBehind.length === 0);
  assert.equal(local.calls.some(isLogin), false);
  assert.deepEqual(t.api, ["mintKey", "free ds9-a", "deleteKey k1"]); // the free is the removal's, as above
  assert.equal(removes(), 1);
});

test("tailnet: a recorded template that is gone is built again; the early key is minted once, and renewed if the rebuild was slow", async () => {
  const cloud = new FakeBackend("cloud");
  const t = tailnet(cloud);
  let first = true;
  const create = cloud.create.bind(cloud);
  cloud.create = async (spec: CreateSpec) => {
    if (!first) return create(spec);
    first = false;
    cloud.calls.push(["create", spec]);
    throw new Ds9Error("create", "creating ds9-a failed: unknown template: tmpl_old", { cause: new TemplateGone("unknown template: tmpl_old") });
  };
  const saved: string[] = [];
  const kitTemplates = {
    find: async () => "images/tmpl_old",
    save: async (_a: unknown, _k: string[], _s: unknown, tmpl: string) => { saved.push(tmpl); },
    forget: async () => {},
  };
  // The rebuild takes 20 minutes, longer than the key lasts.
  const buildKits = async () => { await tick(); t.clock.now += 20 * 60_000; return { template: "images/tmpl_new", warnings: [] }; };
  const ds9 = makeDs9({ local, cloud, layers: { tailnet: t.layer }, buildKits, kitTemplates });
  const box = await ds9.create({ agent: "claude", where: "cloud", name: "ds9-a", layers: ["tailnet"], git: { email: "a@b.c" } });
  assert.deepEqual(cloud.calls.filter(c => c[0] === "create").map(c => (c[1] as CreateSpec).base), ["images/tmpl_old", "images/tmpl_new"]);
  assert.deepEqual(t.api, ["mintKey", "free ds9-a", "deleteKey k1", "mintKey"]);
  const login = cloud.calls.find(isLogin)!;
  assert.equal((login[3] as ExecOptions).input, "tskey-auth-2");
  assert.deepEqual(saved, ["images/tmpl_new"]);
  assert.equal(box.info.name, "ds9-a");
});

// The cloud's T3 begin writes the settings, then starts the server. An interrupt during the write stops it there: no
// call of the start (its prepare exec, its meta.json write, its spawn) follows the write in flight.
test("t3: an interrupt during the cloud begin's settings write starts no server", async () => {
  const cloud = new FakeBackend("cloud");
  const t3 = t3Layer({ t3: new T3(new FakeRunner().run, "/h/.t3/bin/t3", () => true), runner: new FakeRunner().run, kits: [] });
  const ds9 = makeDs9({ local, cloud, layers: { tailnet: {}, t3 } });
  const ctl = new AbortController();
  const write = cloud.hold("writeFile", args => args[1] === T3_SETTINGS_FILE);
  const removal = cloud.hold("remove");
  const p = ds9.create({ agent: "claude", where: "cloud", name: "ds9-a", layers: ["t3"], signal: ctl.signal, git: { email: "a@b.c" } });
  await write.reached;
  for (let i = 0; i < 5; i++) await tick(); // the workspace steps beside it end
  ctl.abort();
  await removal.reached;
  const atAbort = cloud.calls.length;
  write.release();
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(cloud.calls.slice(atAbort).map(c => c[0]), []);
  removal.release();
  await assert.rejects(p, interrupted);
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(cloud.calls.some(c => c[0] === "spawn" || (c[0] === "exec" && (c[2] as string[]).includes("ds9-run"))), false);
});
