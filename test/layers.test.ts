import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeDs9, movedHook, type Ds9, type Layer } from "../src/core.ts";
import { Box } from "../src/box.ts";
import { Ds9Error } from "../src/errors.ts";
import type { BoxInfo, CreateSpec, KitSet, Where } from "../src/types.ts";
import { FakeBackend } from "./fakes.ts";

const info = (name: string, where: Where): BoxInfo => ({ name, where, id: name, status: "running" });
const createSpec = (b: FakeBackend): CreateSpec => b.calls.find(c => c[0] === "create")![1] as CreateSpec;

let local: FakeBackend;
let cloud: FakeBackend;
let heard: string[];
let ds9: Ds9;
const layers = (extra: Record<string, Layer> = {}): Record<string, Layer> => ({
  net: {
    kits: ["/kits/net"],
    created: async box => { heard.push(`created ${box.info.name} after ${local.calls.at(-1)![0]}`); return ["net warning"]; },
    removed: async (i, twin) => { heard.push(`removed ${i.name} ${twin}`); return []; },
  },
  plain: { removed: async (i, twin) => { heard.push(`plain removed ${i.name} ${twin}`); return []; } },
  ...extra,
});
beforeEach(() => {
  local = new FakeBackend("local");
  cloud = new FakeBackend("cloud");
  heard = [];
  ds9 = makeDs9({ local, cloud, layers: layers() });
});

test("a layer's kits are added, and its created step runs last", async () => {
  const box = await ds9.create({ where: "local", name: "ds9-a", kits: ["user/kit:1"], layers: ["net"] });
  assert.deepEqual(createSpec(local).kits, ["user/kit:1", "/kits/net"]);
  // The last step before the layer is the Git identity probe.
  assert.deepEqual(heard, ["created ds9-a after exec"]);
  assert.deepEqual(box.warnings.at(-1), "net warning");
  const plain = await ds9.create({ where: "local", name: "ds9-b" });
  assert.deepEqual((local.calls.filter(c => c[0] === "create").at(-1)![1] as CreateSpec).kits, []);
  assert.equal(plain.warnings.includes("net warning"), false);
});

test("an unknown layer is refused before anything is made", async () => {
  await assert.rejects(ds9.create({ where: "local", name: "ds9-a", layers: ["nope"] }), (e: Ds9Error) => e.step === "create" && e.message === "no layer named nope");
  await assert.rejects(ds9.create({ where: "cloud", name: "ds9-a", layers: ["nope"] }), (e: Ds9Error) => e.step === "create" && e.message === "no layer named nope");
  assert.deepEqual(local.calls, []);
  assert.deepEqual(cloud.calls, []);
  await ds9.create({ where: "cloud", name: "ds9-c", layers: ["plain"] });
  assert.equal(cloud.calls.some(c => c[0] === "create"), true);
  const bare = makeDs9({ local });
  await assert.rejects(bare.create({ where: "local", name: "ds9-a", layers: ["net"] }), /no layer named net/);
});

// ---- layers in the cloud: their kits are built into a template, and their hosts go in the policy

const built: [string[], { name: string }][] = [];
const buildKits = async (kits: string[], o: { name: string }): Promise<KitSet> => { built.push([kits, o]); return { template: "images/tmpl_x", warnings: [] }; };
const cloudLayers = (told: string[] = [], fail = false): Record<string, Layer> => ({
  net: { kits: ["/k/net"], hosts: ["relay.example"], removed: async i => { told.push(`net ${i.name}`); return []; } },
  app: {
    needs: ["net"], kits: ["/k/app"], hosts: ["app.example:443"],
    created: async () => { if (fail) throw new Ds9Error("app", "app broke"); return []; },
    removed: async i => { told.push(`app ${i.name}`); return []; },
  },
});

test("a cloud create with a layer builds the layers' kits in order", async () => {
  built.length = 0;
  const d = makeDs9({ local, cloud, layers: cloudLayers(), buildKits });
  const box = await d.create({ where: "cloud", name: "ds9-a", layers: ["app"] });
  assert.deepEqual(built, [[["/k/net", "/k/app"], { name: "ds9-a" }]]);
  const spec = createSpec(cloud);
  assert.deepEqual([spec.base, spec.kits], ["images/tmpl_x", []]);
  assert.equal(box.warnings.some(w => w.includes("network rules")), false);
});

test("the layers' hosts go in a restricted cloud create's policy, and not in an open one or on the laptop", async () => {
  const d = makeDs9({ local, cloud, layers: cloudLayers(), buildKits });
  const box = await d.create({ where: "cloud", name: "ds9-a", layers: ["app"], network: "restricted", allow: ["pypi.org", "relay.example"] });
  assert.deepEqual(createSpec(cloud).allow, ["pypi.org:443", "relay.example:443", "app.example:443"]);
  // A layer's own kits need no warning: its hosts are sent.
  assert.equal(box.warnings.some(w => w.includes("network rules")), false);
  cloud.calls = [];
  await d.create({ where: "cloud", name: "ds9-b", layers: ["app"], network: "restricted" });
  assert.deepEqual(createSpec(cloud).allow.slice(-2), ["relay.example:443", "app.example:443"]);
  cloud.calls = [];
  await d.create({ where: "cloud", name: "ds9-c", layers: ["app"] });
  assert.deepEqual(createSpec(cloud).allow, []);
  await d.create({ where: "local", name: "ds9-d", layers: ["app"], network: "restricted" });
  assert.deepEqual(createSpec(local).allow, []);
});

test("a failed layer step on a cloud create removes the sandbox and tells the layers", async () => {
  const told: string[] = [];
  const d = makeDs9({ local, cloud, layers: cloudLayers(told, true), buildKits });
  await assert.rejects(d.create({ where: "cloud", name: "ds9-a", layers: ["app"] }), (e: Ds9Error) => e.step === "app" && /app broke/.test(e.message) && e.leftBehind.length === 0);
  assert.deepEqual(cloud.calls.filter(c => c[0] === "remove"), [["remove", "ds9-a"]]);
  assert.deepEqual(told, ["net ds9-a", "app ds9-a"]);
});

test("a layer whose created step throws removes the sandbox", async () => {
  const failing = makeDs9({ local, layers: layers({ bad: { created: async () => { throw new Ds9Error("tailnet", "the tailnet login failed in ds9-a: nope"); } } }) });
  await assert.rejects(failing.create({ where: "local", name: "ds9-a", layers: ["bad"] }), (e: Ds9Error) =>
    e.step === "bad" && /the tailnet login failed in ds9-a: nope/.test(e.message) && e.leftBehind.length === 0);
  assert.deepEqual(local.calls.at(-1), ["remove", "ds9-a"]);
  assert.deepEqual(local.boxes, []);

  local.fail.remove = new Error("busy");
  await assert.rejects(failing.create({ where: "local", name: "ds9-b", layers: ["bad"] }), (e: Ds9Error) => e.step === "bad" && e.leftBehind.join() === "ds9-b");
});

test("remove tells each layer, with twin true when the name is still on the other side or the other side can't be listed", async () => {
  local.boxes = [info("ds9-a", "local")];
  await (await ds9.get("ds9-a", "local")).remove({ force: true });
  assert.deepEqual(heard, ["removed ds9-a false", "plain removed ds9-a false"]);
  assert.deepEqual(local.calls.filter(c => c[0] === "remove"), [["remove", "ds9-a"]]);

  heard = [];
  local.boxes = [info("ds9-a", "local")];
  cloud.boxes = [info("ds9-a", "cloud")];
  await (await ds9.get("ds9-a", "local")).remove({ force: true });
  assert.deepEqual(heard, ["removed ds9-a true", "plain removed ds9-a true"]);

  heard = [];
  local.boxes = [info("ds9-a", "local")];
  cloud.boxes = [];
  cloud.fail.list = new Error("signed out");
  await (await ds9.get("ds9-a", "local")).remove({ force: true });
  assert.deepEqual(heard, ["removed ds9-a true", "plain removed ds9-a true"]);

  heard = [];
  const noCloud = makeDs9({ local, layers: layers() });
  local.boxes = [info("ds9-a", "local")];
  await (await noCloud.get("ds9-a", "local")).remove({ force: true });
  // No other side set up: nothing can be there.
  assert.deepEqual(heard, ["removed ds9-a false", "plain removed ds9-a false"]);
});

test("a layer's warnings on removal are in the report, and the field is left out when there are none", async () => {
  local.boxes = [info("ds9-a", "local")];
  const report = await (await ds9.get("ds9-a", "local")).remove({ force: true });
  assert.deepEqual(report, { name: "ds9-a", removed: true, backedUp: [], skipped: [] });

  const warns = makeDs9({ local, cloud, layers: { w: { removed: async i => [`the tailnet node for ${i.name} was not removed: 500`] } } });
  local.boxes = [info("ds9-a", "local")];
  assert.deepEqual(await (await warns.get("ds9-a", "local")).remove({ force: true }),
    { name: "ds9-a", removed: true, backedUp: [], skipped: [], warnings: ["the tailnet node for ds9-a was not removed: 500"] });
});

// ---- needs, and a failed create

const order = (): { heard: string[]; layers: Record<string, Layer> } => {
  const seen: string[] = [];
  return {
    heard: seen,
    layers: {
      a: { needs: ["b"], kits: ["/kits/a"], created: async () => { seen.push("created a"); return []; } },
      b: { kits: ["/kits/b"], created: async () => { seen.push("created b"); return []; } },
    },
  };
};

test("a layer's needs are set up first, once", async () => {
  for (const chosen of [["a"], ["a", "b"], ["b", "a"]]) {
    const o = order();
    const l = new FakeBackend("local");
    const made = makeDs9({ local: l, layers: o.layers });
    await made.create({ where: "local", name: "ds9-a", layers: chosen });
    assert.deepEqual(o.heard, ["created b", "created a"], chosen.join());
    assert.deepEqual(createSpec(l).kits, ["/kits/b", "/kits/a"], chosen.join());
  }
});

// A layer's begin starts what needs neither the workspace nor another layer, such as a daemon, right after the sandbox
// runs. The chosen layers' begins run at once, whatever they need, and beside the workspace.
test("each layer's begin runs right after the sandbox is made, all at once, before the workspace's first step and every created", async () => {
  const steps: string[] = [];
  const l = new FakeBackend("local");
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const made = makeDs9({ local: l, layers: {
    b: { begin: async box => { steps.push(`begin b ${box.info.name} after ${l.calls.at(-1)![0]}`); await gate; steps.push("begin b done"); return ["b began"]; },
      created: async () => { steps.push("created b"); return []; } },
    a: { needs: ["b"], begin: async () => { steps.push("begin a"); release(); return []; }, created: async () => { steps.push("created a"); return []; } },
    c: { created: async () => { steps.push("created c"); return []; } },
  } });
  const box = await made.create({ where: "local", name: "ds9-a", layers: ["a", "c"] });
  // b's begin waits on a's: they run at once. Nothing runs in the sandbox before them.
  assert.deepEqual(steps, ["begin b ds9-a after create", "begin a", "begin b done", "created b", "created a", "created c"]);
  assert.ok(box.warnings.includes("b began"));
  const firstExec = l.calls.findIndex(c => c[0] === "exec");
  assert.ok(firstExec > l.calls.findIndex(c => c[0] === "create"));
});

test("the workspace runs while a begin is under way, and a beside layer waits for every begin", async () => {
  const l = new FakeBackend("local");
  const steps: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const held = l.hold("exec", args => (args[1] as string[])[0] === "mkdir");
  const made = makeDs9({ local: l, layers: {
    slow: { begin: async () => { await gate; steps.push("slow begun"); return []; } },
    net: { beside: true, begin: async () => { steps.push("net begun"); return []; }, created: async () => { steps.push("net created"); return []; } },
  } });
  const done = made.create({ where: "local", name: "ds9-a", layers: ["slow", "net"] });
  await held.reached;
  for (let i = 0; i < 5; i++) await new Promise<void>(r => setImmediate(r));
  // mkdir is in flight while the slow begin waits, and the beside layer hasn't run.
  assert.deepEqual(steps, ["net begun"]);
  release();
  for (let i = 0; i < 5; i++) await new Promise<void>(r => setImmediate(r));
  assert.deepEqual(steps, ["net begun", "slow begun", "net created"]);
  held.release();
  await done;
});

test("a failed begin removes the sandbox once every begin and the workspace have ended, and names the layer", async () => {
  const l = new FakeBackend("local");
  const ended: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const made = makeDs9({ local: l, layers: {
    slow: { begin: async () => { await gate; ended.push(`slow ended, removed: ${l.calls.some(c => c[0] === "remove")}`); return []; } },
    bad: { begin: async () => { setImmediate(release); throw new Error("daemon broke"); }, created: async () => { ended.push("created"); return []; } },
  } });
  await assert.rejects(made.create({ where: "local", name: "ds9-a", layers: ["slow", "bad"] }), (e: Ds9Error) =>
    e.step === "bad" && /daemon broke/.test(e.message) && e.leftBehind.length === 0);
  assert.deepEqual(ended, ["slow ended, removed: false"]);
  assert.deepEqual(l.calls.filter(c => c[0] === "remove"), [["remove", "ds9-a"]]);
  // The workspace ran beside the begins, and ended before the removal.
  const lastExec = l.calls.findLastIndex(c => c[0] === "exec");
  assert.ok(lastExec >= 0 && lastExec < l.calls.findIndex(c => c[0] === "remove"));
});

test("two failed begins: the first is thrown, with what the other left behind", async () => {
  const l = new FakeBackend("local");
  const made = makeDs9({ local: l, layers: {
    one: { begin: async () => { throw new Ds9Error("one", "one broke", { leftBehind: ["a key"] }); } },
    two: { begin: async () => { await new Promise<void>(r => setImmediate(r)); throw new Ds9Error("two", "two broke", { leftBehind: ["a file"] }); } },
  } });
  await assert.rejects(made.create({ where: "local", name: "ds9-a", layers: ["one", "two"] }), (e: Ds9Error) =>
    e.step === "one" && /one broke/.test(e.message) && e.leftBehind.includes("a key") && e.leftBehind.includes("a file"));
});

test("a needed layer that isn't registered refuses the create", async () => {
  const d = makeDs9({ local, layers: { t3: { needs: ["tailnet"] } } });
  await assert.rejects(d.create({ where: "local", name: "ds9-a", layers: ["t3"] }), (e: Ds9Error) =>
    e.step === "create" && e.message === "the t3 layer needs the tailnet layer, which isn't set up");
  assert.deepEqual(local.calls, []);
});

test("a create that fails after the sandbox was made tells the layers", async () => {
  const told: string[] = [];
  const d = makeDs9({ local, layers: {
    a: { removed: async (i, twin) => { told.push(`a ${i.name} ${twin}`); return ["a left a thing"]; } },
    b: {
      created: async () => { throw new Ds9Error("b", "b broke"); },
      removed: async (i, twin) => { told.push(`b ${i.name} ${twin}`); throw new Error("b could not clean up"); },
    },
  } });
  await assert.rejects(d.create({ where: "local", name: "ds9-a", layers: ["a", "b"] }), (e: Ds9Error) =>
    e.step === "b" && e.leftBehind.join("|") === "a left a thing|the b layer failed after ds9-a was removed: b could not clean up");
  assert.deepEqual(told, ["a ds9-a false", "b ds9-a false"]);
  assert.deepEqual(local.calls.filter(c => c[0] === "remove"), [["remove", "ds9-a"]]);
});

test("a create whose sandbox could not be removed runs no hook", async () => {
  const told: string[] = [];
  const d = makeDs9({ local, layers: {
    b: { created: async () => { throw new Error("b broke"); }, removed: async i => { told.push(i.name); return []; } },
  } });
  local.fail.remove = new Error("busy");
  await assert.rejects(d.create({ where: "local", name: "ds9-a", layers: ["b"] }), (e: Ds9Error) => e.leftBehind.join() === "ds9-a");
  assert.deepEqual(told, []);
});

test("resume runs every layer's started and returns the warnings", async () => {
  local.boxes = [{ ...info("ds9-a", "local"), status: "stopped" }];
  const order: string[] = [];
  const started = makeDs9({ local, layers: {
    a: { started: async b => { order.push(`a ${b.info.name} after ${local.calls.at(-1)![0]}`); return ["a warns"]; } },
    plain: {},
    b: { started: async () => { throw new Error("broke"); } },
    c: { started: async () => { order.push("c"); return []; } },
  } });
  const warnings = await (await started.get("ds9-a", "local")).resume();
  assert.deepEqual(order, ["a ds9-a after start", "c"]);
  assert.deepEqual(warnings, ["a warns", "the b layer failed after ds9-a was started: broke"]);
  const none = makeDs9({ local });
  assert.deepEqual(await (await none.get("ds9-a", "local")).resume(), []);
});

test("resume hands the layers a running box, so a layer can start a run in a cloud sandbox", async () => {
  cloud.boxes = [{ ...info("ds9-c", "cloud"), status: "stopped" }];
  // The box keeps the record it was listed with: the fake's start must not change it behind the box's back.
  cloud.start = async name => { cloud.calls.push(["start", name]); };
  const seen: string[] = [];
  const d = makeDs9({ local, cloud, layers: { a: { started: async b => { seen.push(b.info.status); await b.processes(); return []; } } } });
  assert.deepEqual(await (await d.get("ds9-c", "cloud")).resume(), []);
  assert.deepEqual(seen, ["running"]);
});

test("a start for a backup or a move tells no layer", async () => {
  local.boxes = [{ ...info("ds9-a", "local"), status: "stopped" }];
  const told: string[] = [];
  const d = makeDs9({ local, layers: { a: { started: async b => { told.push(b.info.name); return ["a warns"]; } } } });
  assert.deepEqual(await (await d.get("ds9-a", "local")).resume({ chosen: true, layers: false }), []);
  assert.deepEqual(told, []);
  assert.deepEqual(local.calls.filter(c => c[0] === "start"), [["start", "ds9-a"]]);
  // The backup before a removal starts a stopped sandbox the same way.
  local.boxes = [{ ...info("ds9-b", "local"), status: "stopped" }];
  await (await d.get("ds9-b", "local")).remove();
  assert.deepEqual(told, []);
});

test("every layer's moved runs, and one that throws is a warning", async () => {
  const told: string[] = [];
  const hook = movedHook({
    a: { moved: async b => { told.push(`a ${b.info.name}`); return ["a warns"]; } },
    b: { moved: async () => { throw new Error("broke"); } },
    plain: {},
    c: { moved: async () => { told.push("c"); return []; } },
  });
  const b = new Box(info("ds9-a", "cloud"), cloud, cloud);
  assert.deepEqual(await hook(b), ["a warns", "the b layer failed after ds9-a was moved: broke"]);
  assert.deepEqual(told, ["a ds9-a", "c"]);
});

// ---- a layer's stored secrets: attached to a cloud create when the account has them, else a warning

const signedIn = (): Record<string, Layer> => ({
  t3ish: { secrets: [{ name: "ds9-claude", missing: "threads can't sign in to Claude: run ds9 claude store" }] },
});

test("a cloud create attaches a layer's secret the account has, once", async () => {
  cloud.secretNames = async () => ["docker-sbx:github", "github", "ds9-claude", "anthropic"];
  const d = makeDs9({ local, cloud, layers: signedIn() });
  const box = await d.create({ where: "cloud", name: "ds9-a", layers: ["t3ish"], secrets: ["github", "ds9-claude"] });
  assert.deepEqual(createSpec(cloud).secrets, ["github", "ds9-claude"]);
  assert.equal(box.warnings.some(w => /sign in/.test(w)), false);
  await d.create({ where: "cloud", name: "ds9-b", layers: ["t3ish"] });
  assert.deepEqual((cloud.calls.filter(c => c[0] === "create").at(-1)![1] as CreateSpec).secrets, ["ds9-claude"]);
});

test("a cloud create without the layer's secret still works, and warns", async () => {
  cloud.secretNames = async () => ["github"];
  const box = await makeDs9({ local, cloud, layers: signedIn() }).create({ where: "cloud", name: "ds9-a", layers: ["t3ish"] });
  assert.deepEqual(createSpec(cloud).secrets, []);
  assert.ok(box.warnings.includes("threads can't sign in to Claude: run ds9 claude store"));
});

test("a cloud create whose secrets can't be listed attaches none of the layer's, and says why", async () => {
  cloud.secretNames = async () => { throw new Error("down"); };
  const box = await makeDs9({ local, cloud, layers: signedIn() }).create({ where: "cloud", name: "ds9-a", layers: ["t3ish"] });
  assert.deepEqual(createSpec(cloud).secrets, []);
  assert.ok(box.warnings.includes("couldn't list the Docker account's secrets (down), so ds9-claude was not attached: threads can't sign in to Claude: run ds9 claude store"));
});

// sbx's own cloud login, made with sbx --cloud secret set anthropic --oauth, is Docker's way to sign Claude in. The
// cloud refuses a sandbox with two Claude sign-ins attached (docs/spikes.md, "sbx's own Claude login").
const signedInClaude = (): Record<string, Layer> => ({
  t3ish: { secrets: [{ name: "ds9-claude", missing: "threads can't sign in to Claude: run ds9 claude store", claude: true }] },
});
test("a cloud create attaches sbx's Claude sign-in when the account has it, in place of a layer's Claude one", async () => {
  cloud.secretNames = async () => ["docker-sbx:anthropic", "anthropic", "ds9-claude", "github"];
  const d = makeDs9({ local, cloud, layers: signedInClaude() });
  const box = await d.create({ where: "cloud", name: "ds9-a", layers: ["t3ish"], secrets: ["github"] });
  assert.deepEqual(createSpec(cloud).secrets, ["github", "docker-sbx:anthropic"]);
  assert.deepEqual(box.warnings, []);
  await d.create({ where: "cloud", name: "ds9-b" });
  assert.deepEqual((cloud.calls.filter(c => c[0] === "create").at(-1)![1] as CreateSpec).secrets, ["docker-sbx:anthropic"]);
  // Without it, the layer's own, as before.
  cloud.secretNames = async () => ["ds9-claude", "anthropic"];
  await d.create({ where: "cloud", name: "ds9-c", layers: ["t3ish"] });
  assert.deepEqual((cloud.calls.filter(c => c[0] === "create").at(-1)![1] as CreateSpec).secrets, ["ds9-claude"]);
  await d.create({ where: "cloud", name: "ds9-d" });
  assert.deepEqual((cloud.calls.filter(c => c[0] === "create").at(-1)![1] as CreateSpec).secrets, []);
});
test("a cloud create given a Claude sign-in by name attaches only that one", async () => {
  cloud.secretNames = async () => ["docker-sbx:anthropic", "anthropic", "ds9-claude"];
  const d = makeDs9({ local, cloud, layers: signedInClaude() });
  for (const named of ["ds9-claude", "anthropic", "docker-sbx:anthropic"]) {
    await d.create({ where: "cloud", name: `ds9-${named.replace(/\W/g, "")}`, layers: ["t3ish"], secrets: [named] });
    assert.deepEqual((cloud.calls.filter(c => c[0] === "create").at(-1)![1] as CreateSpec).secrets, [named], named);
  }
});
test("a cloud create whose secrets can't be listed attaches no Claude sign-in, and says so", async () => {
  cloud.secretNames = async () => { throw new Error("down"); };
  const d = makeDs9({ local, cloud, layers: { ...signedInClaude(), other: { secrets: [{ name: "x", missing: "no x" }] } } });
  const box = await d.create({ where: "cloud", name: "ds9-a" });
  assert.deepEqual(createSpec(cloud).secrets, []);
  assert.deepEqual(box.warnings, ["couldn't list the Docker account's secrets (down), so no Claude sign-in from sbx was attached (docker-sbx:anthropic)"]);
  // With a layer that brings a Claude sign-in, the one warning names both.
  const t3 = await d.create({ where: "cloud", name: "ds9-b", layers: ["t3ish", "other"] });
  assert.deepEqual(t3.warnings, [
    "couldn't list the Docker account's secrets (down), so no Claude sign-in from sbx or DS9 was attached (docker-sbx:anthropic, ds9-claude)",
    "couldn't list the Docker account's secrets (down), so x was not attached: no x",
  ]);
  // A create that names its Claude sign-in gets no word about one.
  const named = await d.create({ where: "cloud", name: "ds9-c", layers: ["t3ish", "other"], secrets: ["ds9-claude"] });
  assert.deepEqual(named.warnings, ["couldn't list the Docker account's secrets (down), so x was not attached: no x"]);
});
test("a cloud create that names two Claude sign-ins is refused before anything is made", async () => {
  cloud.secretNames = async () => ["docker-sbx:anthropic", "anthropic", "ds9-claude"];
  const d = makeDs9({ local, cloud });
  for (const two of [["ds9-claude", "docker-sbx:anthropic"], ["docker-sbx:anthropic", "github", "ds9-claude"]]) {
    await assert.rejects(d.create({ where: "cloud", name: "ds9-a", secrets: two }),
      (e: Ds9Error) => e.step === "create" && e.message.includes("one Claude sign-in") && e.message.includes(two.filter(n => n !== "github").join(", ")));
  }
  assert.equal(cloud.calls.some(c => c[0] === "create"), false);
  // The same name twice is one sign-in, and the service name may be either, so it is left to the cloud.
  await d.create({ where: "cloud", name: "ds9-b", secrets: ["ds9-claude", "ds9-claude"] });
  await d.create({ where: "cloud", name: "ds9-c", secrets: ["anthropic", "ds9-claude"] });
});

test("a laptop create asks for no secrets", async () => {
  let asked = 0;
  cloud.secretNames = async () => { asked++; return ["ds9-claude"]; };
  const box = await makeDs9({ local, cloud, layers: signedIn() }).create({ where: "local", name: "ds9-a", layers: ["t3ish"] });
  assert.equal(asked, 0);
  assert.deepEqual(createSpec(local).secrets, []);
  assert.deepEqual(box.warnings.filter(w => /sign in/.test(w)), []);
});
