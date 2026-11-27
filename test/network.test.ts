import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Box } from "../src/box.ts";
import type { CloudSandbox } from "../src/cloud/api.ts";
import { makeDs9, type Ds9 } from "../src/core.ts";
import { Ds9Error } from "../src/errors.ts";
import { createDs9 } from "../src/index.ts";
import type { BoxInfo, Network } from "../src/types.ts";
import { FakeBackend, FakeCloudApi, FakeRunner } from "./fakes.ts";

const info = (name: string, network: Network): BoxInfo => ({ name, where: "local", id: name, status: "running", network });
const sb = (name: string, status: string): CloudSandbox => ({ id: `sandboxes/${name}`, displayName: name, status });

let local: FakeBackend;
let cloud: FakeBackend;
let ds9: Ds9;
let box: Box;
let saved: unknown[];
beforeEach(async () => {
  local = new FakeBackend("local");
  cloud = new FakeBackend("cloud");
  local.boxes = [info("ds9-a", "open"), info("ds9-r", "restricted")];
  saved = [];
  ds9 = makeDs9({
    local, cloud,
    saveAllow: async (dir, hosts) => {
      saved.push([dir, hosts]);
      return { added: hosts, project: { kits: [], network: "restricted", allow: hosts } };
    },
  });
  box = await ds9.get("ds9-a");
});

test("reached and blocked come from the backend's log", async () => {
  local.log = { reached: [{ host: "a.io:443", count: 2 }], blocked: [{ host: "b.io:443", count: 1, reason: "deny" }] };
  assert.deepEqual(await box.network.reached(), [{ host: "a.io:443", count: 2 }]); assert.deepEqual(await box.network.blocked(), [{ host: "b.io:443", count: 1, reason: "deny" }]);
});
test("allow normalizes and adds the rule, and runs nothing in the sandbox", async () => {
  await box.network.allow(["PyPI.org", "h.io:8080"]);
  assert.deepEqual(local.calls.at(-1), ["allow", "ds9-a", ["pypi.org:443", "h.io:8080"]]); assert.equal(local.calls.some(c => c[0] === "exec"), false);
});
test("a bad host is refused before any rule is added", async () => {
  await assert.rejects(box.network.allow(["https://x.io"]), (e: Ds9Error) => e.step === "host");
  assert.equal(local.calls.some(c => c[0] === "allow"), false);
});
test("a laptop port is refused on an open local sandbox and allowed on a restricted one", async () => {
  await assert.rejects(box.network.allow(["host.docker.internal:5432"]), (e: Ds9Error) => e.step === "allow" && e.message ===
    "host.docker.internal:5432 is on the laptop, and ds9-a is open, so it can't reach the laptop. Create a restricted sandbox for this: --restricted --allow host.docker.internal:5432");
  assert.equal(local.calls.some(c => c[0] === "allow"), false);
  await (await ds9.get("ds9-r")).network.allow(["localhost:5432"]);
  assert.deepEqual(local.calls.at(-1), ["allow", "ds9-r", ["localhost:5432"]]);
});
test("allowing every host is refused", async () => {
  const restricted = await ds9.get("ds9-r");
  for (const host of ["**", "*"]) {
    await assert.rejects(restricted.network.allow([host]), (e: Ds9Error) =>
      e.step === "host" && e.message === '"**" allows every host. Leave off --restricted for an open sandbox');
  }
  assert.equal(local.calls.some(c => c[0] === "allow"), false);
});
test("allowing no hosts does nothing", async () => {
  await box.network.allow([]);
  assert.equal(local.calls.some(c => c[0] === "allow"), false);
});
test("restart is passed through", async () => {
  await box.network.allow(["x.io"], { restart: true });
  assert.deepEqual(local.calls.find(c => c[0] === "allow")![3], { restart: true });
});
test("saveNetwork saves what was reached", async () => {
  local.log = { reached: [{ host: "a.io:443", count: 2 }, { host: "b.io:443", count: 1 }], blocked: [{ host: "c.io:443", count: 1 }] };
  assert.deepEqual(await ds9.saveNetwork(box, "/src/app"), { added: ["a.io:443", "b.io:443"] });
  assert.deepEqual(saved, [["/src/app", ["a.io:443", "b.io:443"]]]);
});
test("createDs9 wires sbx for a cloud allow", async () => {
  const fake = new FakeRunner(); const api = new FakeCloudApi(); api.sandboxes = [sb("ds9-a", "running")];
  api.allowedHosts = ["example.com:443"];
  await (await createDs9({ runner: fake.run, cloudApi: api }).get("ds9-a", "cloud")).network.allow(["pypi.org", "x.io"]);
  assert.equal(fake.calls[0]!.argv.join(" "), "sbx --cloud policy allow network --sandbox ds9-a example.com:443,pypi.org:443,x.io:443");
});
test("saveNetwork on the cloud entry says why it can't", async () => {
  await assert.rejects(makeDs9({ cloud }).saveNetwork(box, "."), (e: Ds9Error) => e.step === "save" && /can't write a project file/.test(e.message));
});
