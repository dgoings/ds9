import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeDs9, movedHook, type Ds9, type Layer } from "../src/core.ts";
import { Box } from "../src/box.ts";
import { Ds9Error } from "../src/errors.ts";
import type { BoxInfo, CreateSpec, Where } from "../src/types.ts";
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

test("an unknown layer, and a kit layer in the cloud, are refused before anything is made", async () => {
  await assert.rejects(ds9.create({ where: "local", name: "ds9-a", layers: ["nope"] }), (e: Ds9Error) => e.step === "create" && e.message === "no layer named nope");
  await assert.rejects(ds9.create({ where: "cloud", name: "ds9-a", layers: ["net"] }), (e: Ds9Error) =>
    e.step === "create" && e.message === "the net layer needs a kit, and a cloud create can't take kits yet. Create it on the laptop and move it: ds9 move ds9-a --to cloud");
  assert.deepEqual(local.calls, []);
  assert.deepEqual(cloud.calls, []);
  await ds9.create({ where: "cloud", name: "ds9-c", layers: ["plain"] });
  assert.equal(cloud.calls.some(c => c[0] === "create"), true);
  const bare = makeDs9({ local });
  await assert.rejects(bare.create({ where: "local", name: "ds9-a", layers: ["net"] }), /no layer named net/);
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
