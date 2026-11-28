import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeDs9, type Ds9, type Layer } from "../src/core.ts";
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
