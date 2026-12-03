import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { sdkApiOn } from "../src/cloud/sdk.ts";
import { isSandboxGone, SandboxGone } from "../src/errors.ts";
import type { CloudApi } from "../src/cloud/api.ts";

// A stand-in for the SDK's client and its Sandbox objects: it counts the gets by id, and each object remembers the
// etag it was fetched with, as the SDK's does (docs/spikes.md, "The SDK's sandbox object across a stop and a start").
// Exec and files refuse in the process, sending nothing, unless the object's own status is running, as the SDK's do.
const sdkError = (name: string, httpStatus: number, code: string): Error => Object.assign(new Error(code), { name, httpStatus });
const ID = "sandboxes/sbx_1";

class FakeClient {
  gets = 0;
  etag = 1;
  status = "running";
  exists = true;
  getFail: Error | undefined;
  runFail: Error | undefined;
  waitFail: Error | undefined;
  hold: Promise<void> | undefined; // the next get answers, then waits on this before it returns
  objects: FakeSandbox[] = [];
  async get(id: string): Promise<FakeSandbox> {
    this.gets++;
    if (this.getFail !== undefined) throw this.getFail;
    if (!this.exists) throw sdkError("NotFoundError", 404, "notFound");
    const s = this.object(id, this.status);
    const hold = this.hold;
    this.hold = undefined;
    if (hold !== undefined) await hold;
    return s;
  }
  object(id: string, status: string): FakeSandbox {
    const s = new FakeSandbox(this, id, status, this.etag);
    this.objects.push(s);
    return s;
  }
  async create(): Promise<FakeSandbox> { return this.object(ID, "creating"); }
}

class FakeSandbox {
  runs = 0;
  private c: FakeClient;
  readonly name: string;
  readonly status: string;
  readonly etag: number;
  constructor(c: FakeClient, name: string, status: string, etag: number) {
    this.c = c; this.name = name; this.status = status; this.etag = etag;
  }
  displayName = "ds9-a";
  core = { image: "images/tmpl_1" };
  effectiveFeatures = {};
  private check(): void {
    if (!this.c.exists) throw sdkError("PermissionError", 403, "permissionDenied"); // a gone sandbox's endpoint refuses a credential
  }
  private ready(): void {
    if (this.status !== "running") throw Object.assign(new Error("The endpoint is not ready"), { name: "ResourceWaitError" });
  }
  private fresh(): void {
    if (this.etag !== this.c.etag) throw sdkError("PreconditionError", 412, "failedPrecondition"); // stop, start and delete send If-Match
  }
  processes = {
    run: async () => { this.ready(); this.check(); this.runs++; if (this.c.runFail !== undefined) throw this.c.runFail; return { exitCode: 0, stdout: "", stderr: "", incomplete: false }; },
    start: async () => { this.ready(); this.check(); },
  };
  files = {
    read: async () => { this.ready(); this.check(); return new Uint8Array(); },
    write: async () => { this.ready(); this.check(); },
  };
  networkPolicies = {
    get: async () => { if (!this.c.exists) throw sdkError("NotFoundError", 404, "notFound"); return { effective: { mode: "denyAll", allowNetworks: [] } }; },
    logs: { all: async function* () { /* none */ } },
  };
  async stop() { this.fresh(); this.c.etag++; this.c.status = "stopped"; }
  async start() { this.fresh(); this.c.etag++; this.c.status = "running"; }
  async waitUntilStopped() { return this.c.object(this.name, "stopped"); }
  async waitUntilRunning() { if (this.c.waitFail !== undefined) throw this.c.waitFail; this.c.status = "running"; return this.c.object(this.name, "running"); }
  async renewTimeout() { this.check(); }
  async delete() { this.fresh(); this.c.exists = false; return undefined; }
}

let client: FakeClient;
let api: CloudApi;
beforeEach(() => {
  client = new FakeClient();
  api = sdkApiOn(client as never);
});

const run = () => api.run(ID, ["true"], {});

test("a create keeps the sandbox it made, so the calls after it get nothing by id", async () => {
  await api.create({ displayName: "ds9-a", image: "images/tmpl_1", cpus: 2, memoryMib: 4096, timeoutMs: 1000, onTimeout: "stop", arch: "arm64", secretIds: [], labels: {} });
  await api.waitRunning(ID);
  await run(); await api.read(ID, "/a"); await api.write(ID, "/a", new Uint8Array());
  await api.spawn(ID, ["sleep"], {}); await api.allowed(ID); await api.networkMode(ID); await api.policyLog(ID);
  await api.renew(ID, 1000); await api.image(ID);
  assert.equal(client.gets, 0);
});

test("a sandbox this process didn't make is got once, then kept", async () => {
  await run(); await run(); await api.read(ID, "/a"); await api.allowed(ID);
  assert.equal(client.gets, 1);
});

test("stop and start get the sandbox afresh, since they send the etag; start keeps the running sandbox", async () => {
  await run();
  client.etag++; // something else changed the sandbox, a renew for one
  await api.stop(ID);
  assert.equal(client.status, "stopped");
  const afterStop = client.gets;
  await api.start(ID);
  assert.equal(client.status, "running");
  assert.ok(client.gets > afterStop, "start got the sandbox afresh");
  const afterStart = client.gets;
  await run(); await api.read(ID, "/a");
  assert.equal(client.gets, afterStart);
});

test("after a stop, the next call gets the sandbox again", async () => {
  await run(); await api.stop(ID);
  const after = client.gets;
  client.status = "running"; // started by something else
  await run();
  assert.equal(client.gets, after + 1);
});

test("a kept sandbox that is gone becomes SandboxGone, and is dropped", async () => {
  await run();
  client.exists = false;
  for (const call of [run, () => api.read(ID, "/a"), () => api.write(ID, "/a", new Uint8Array()), () => api.spawn(ID, ["x"], {}), () => api.networkMode(ID)]) {
    await assert.rejects(call(), (e: unknown) => isSandboxGone(e));
  }
  client.exists = true;
  const before = client.gets;
  await run();
  assert.equal(client.gets, before + 1);
});

test("a kept sandbox's 403 or 404 from a sandbox that is still there stands as it is, and the sandbox is got afresh", async () => {
  await run();
  client.runFail = sdkError("PermissionError", 403, "permissionDenied");
  await assert.rejects(run(), (e: unknown) => !isSandboxGone(e) && (e as Error).message === "permissionDenied");
  assert.equal(client.gets, 2);
  client.runFail = undefined;
  await run();
  assert.equal(client.gets, 2);
});

test("when the get after a kept sandbox's 403 fails some other way, the 403 stands", async () => {
  await run();
  client.runFail = sdkError("PermissionError", 403, "permissionDenied");
  client.getFail = sdkError("ServerError", 503, "unavailable");
  await assert.rejects(run(), /permissionDenied/);
  client.runFail = undefined; client.getFail = undefined;
  await run();
  assert.equal(client.gets, 3);
});

test("any other failure of a kept sandbox keeps it and gets nothing", async () => {
  await run();
  client.runFail = new Error("timed out");
  await assert.rejects(run(), /timed out/);
  client.runFail = undefined;
  await run();
  assert.equal(client.gets, 1);
});

test("remove gets the sandbox afresh and drops it", async () => {
  await run();
  client.etag++;
  await api.remove(ID);
  assert.equal(client.exists, false);
  client.exists = true;
  const before = client.gets;
  await run();
  assert.equal(client.gets, before + 1);
});

test("forget drops a kept sandbox, and an id never seen is no error", async () => {
  await run();
  api.forget!(ID); api.forget!("sandboxes/never");
  await run();
  assert.equal(client.gets, 2);
});

test("a waitRunning that fails drops the sandbox create kept, and the next call gets it afresh", async () => {
  await api.create({ displayName: "ds9-a", image: "images/tmpl_1", cpus: 2, memoryMib: 4096, timeoutMs: 1000, onTimeout: "stop", arch: "arm64", secretIds: [], labels: {} });
  client.waitFail = new Error("failed");
  await assert.rejects(api.waitRunning(ID), /failed/);
  client.waitFail = undefined;
  await run();
  assert.equal(client.gets, 1);
});

test("a sandbox got while stopped is replaced by start, so an exec after it runs", async () => {
  client.status = "stopped";
  await api.allowed(ID);
  await api.start(ID);
  await run();
});

test("a sandbox got while stopped is not kept, so an exec runs once it is started elsewhere", async () => {
  client.status = "stopped";
  await api.allowed(ID); await api.networkMode(ID); await api.renew(ID, 1000);
  client.status = "running"; // started by something else
  await run(); await api.read(ID, "/a");
  assert.equal(client.gets, 4);
});

test("an exec before waitRunning gets the sandbox, rather than use the one create made", async () => {
  await api.create({ displayName: "ds9-a", image: "images/tmpl_1", cpus: 2, memoryMib: 4096, timeoutMs: 1000, onTimeout: "stop", arch: "arm64", secretIds: [], labels: {} });
  await run();
  assert.equal(client.gets, 1);
});

test("a get that answers after a stop keeps nothing, so a later exec gets the sandbox again", async () => {
  let answer!: () => void;
  client.hold = new Promise(r => { answer = r; });
  const inFlight = run(); // its get answers "running", then waits
  await new Promise(r => setImmediate(r));
  await api.stop(ID);
  answer();
  await inFlight;
  client.status = "running"; // started by something else
  const before = client.gets;
  await run();
  assert.equal(client.gets, before + 1);
});

test("renew on a kept sandbox that is gone throws the SandboxGone itself, as every other call does", async () => {
  await run();
  client.exists = false;
  await assert.rejects(api.renew(ID, 1000), (e: unknown) => e instanceof SandboxGone);
});
