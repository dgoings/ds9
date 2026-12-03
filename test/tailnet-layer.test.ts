import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Box } from "../src/box.ts";
import type { Layer } from "../src/core.ts";
import { Ds9Error } from "../src/errors.ts";
import type { TailscaleApi } from "../src/tailnet/api.ts";
import { DAEMON, ensureService, savedRoutes, serve, startService, TAILNET_HOSTS, tailnetLayer } from "../src/tailnet/layer.ts";
import type { BoxInfo, ExecOptions, ExecResult } from "../src/types.ts";
import { FakeBackend } from "./fakes.ts";

const KEY = "tskey-auth-one";
const ok: ExecResult = { exitCode: 0, stdout: "", stderr: "" };
const status = (state: string): ExecResult => ({ exitCode: 0, stdout: JSON.stringify({ BackendState: state }), stderr: "" });
const NO_CLIENT = "no Tailscale OAuth client. Set DS9_TAILSCALE_OAUTH_ID and DS9_TAILSCALE_OAUTH_SECRET, or add the keychain items ds9-tailscale-oauth-id and ds9-tailscale-oauth-secret. The client needs the devices:core and auth_keys scopes and the tag tag:sbx.";
const PORT_FILE = "/home/agent/.ds9/tailnet-serve";
// The routes serve wrote, each time, in order.
const writes = (): string[] => backend.calls.filter(c => c[0] === "writeFile" && c[2] === PORT_FILE).map(c => new TextDecoder().decode(c[3] as Uint8Array));
const SELF_DNS: ExecResult = { exitCode: 0, stdout: '{"Self":{"DNSName":"ds9-a.tail1234.ts.net."}}', stderr: "" };

let backend: FakeBackend;
let box: Box;
let apiCalls: string[];
let fail: { free?: Error; mintKey?: Error; deleteKey?: Error };
let credentials: boolean;
let slept: number[];
let layer: Layer;
let clock: number;
let mints: number;
// Called inside the fake sleep and the fake free, to stop a create at that point.
let hooks: { sleep?: () => void; free?: () => void };
const info: BoxInfo = { name: "ds9-a", where: "local", id: "ds9-a", status: "running" };

beforeEach(() => {
  backend = new FakeBackend("local");
  backend.boxes = [info];
  box = new Box(info, backend, undefined);
  apiCalls = [];
  fail = {};
  credentials = true;
  slept = [];
  clock = 0;
  mints = 0;
  hooks = {};
  const api = {
    free: async (host: string) => { apiCalls.push(`free ${host}`); hooks.free?.(); if (fail.free) throw fail.free; return []; },
    mintKey: async () => {
      apiCalls.push("mintKey");
      if (fail.mintKey) throw fail.mintKey;
      mints++;
      return mints === 1 ? { id: "k1", key: KEY } : { id: `k${mints}`, key: `tskey-auth-${mints}` };
    },
    deleteKey: async (id: string) => { apiCalls.push(`deleteKey ${id}`); if (fail.deleteKey) throw fail.deleteKey; },
  } as unknown as TailscaleApi;
  layer = tailnetLayer({ api: async () => (credentials ? api : undefined), kit: "/kits/tailnet", sleep: async ms => { slept.push(ms); hooks.sleep?.(); }, now: () => clock });
  // An empty routes file, so serve reads it without asking whether it exists.
  backend.files.set(PORT_FILE, new Uint8Array());
});

const execs = () => backend.calls.filter(c => c[0] === "exec");
const argvs = () => execs().map(c => c[2] as string[]);

test("the layer adds its kit", () => {
  assert.deepEqual(layer.kits, ["/kits/tailnet"]);
});

test("created waits for tailscaled, frees the name, and logs in with the key on stdin only", async () => {
  backend.execAnswers = [status("NoState"), status("NeedsLogin"), ok];
  await layer.created!(box);
  assert.deepEqual(apiCalls, ["free ds9-a", "mintKey"]);
  const login = backend.calls.filter(c => c[0] === "exec").at(-1)!;
  assert.deepEqual(login[2], ["ds9-tailscale-login", "ds9-a"]); assert.equal((login[3] as ExecOptions).input, "tskey-auth-one");
  assert.equal(JSON.stringify(backend.calls.map(c => c[2])).includes("tskey-auth-one"), false);
  assert.deepEqual(login[3], { cwd: "/", input: KEY, timeoutMs: 120_000 });
  assert.deepEqual(argvs().slice(0, 2), [["tailscale", "status", "--json"], ["tailscale", "status", "--json"]]);
  assert.deepEqual(slept, [3000]);
  for (const c of execs()) assert.equal(((c[3] ?? {}) as ExecOptions).env, undefined);
});

test("a sandbox whose tailscaled is already running is not logged in again", async () => {
  backend.execAnswers = [status("Starting"), status("Running")];
  credentials = false;
  assert.deepEqual(await layer.created!(box), []);
  assert.deepEqual(apiCalls, []);
  assert.equal(execs().length, 2);
});

test("tailscaled that never answers is an error before any Tailscale call", async () => {
  backend.execAnswers = Array.from({ length: 100 }, () => ({ exitCode: 1, stdout: "", stderr: "no daemon" }));
  await assert.rejects(layer.created!(box), (e: Ds9Error) => e.step === "tailnet" && /ds9-a/.test(e.message) && /180 seconds/.test(e.message));
  assert.deepEqual(apiCalls, []);
  assert.equal(slept.reduce((a, b) => a + b, 0), 180_000);
  assert.ok(slept.every(ms => ms === 3000));
});

test("a failed login names the sandbox and never the key", async () => {
  backend.execAnswers = [status("NeedsLogin"), { exitCode: 1, stdout: "", stderr: `bad key tskey-auth-one given\n` }];
  await assert.rejects(layer.created!(box), (e: Ds9Error) => {
    assert.equal(e.step, "tailnet");
    assert.equal(e.message, "the tailnet login failed in ds9-a: bad key <redacted> given");
    return true;
  });
  backend.execAnswers = [status("NeedsLogin"), new Error("exec broke on tskey-other-9")];
  await assert.rejects(layer.created!(box), (e: Ds9Error) => e.message === "the tailnet login failed in ds9-a: exec broke on <redacted>");
});

test("no credentials is an error that says how to add them", async () => {
  credentials = false;
  backend.execAnswers = [status("NeedsLogin")];
  await assert.rejects(layer.created!(box), (e: Ds9Error) => e.step === "tailnet" && e.message === NO_CLIENT);
  assert.equal(execs().length, 1);
});

test("moved does nothing in a sandbox without tailscale, and logs in and serves every saved route in one with it", async () => {
  backend.execAnswers = [{ exitCode: 1, stdout: "", stderr: "" }];
  assert.deepEqual(await layer.moved!(box), []);
  assert.deepEqual(argvs(), [["sh", "-c", "command -v tailscale >/dev/null"]]);
  assert.deepEqual(apiCalls, []);

  backend.calls = [];
  backend.files.set(PORT_FILE, new TextEncoder().encode("http 80 3773\nhttps 443 3000\n"));
  backend.execAnswers = [ok, ok, status("NeedsLogin"), ok, ok, SELF_DNS, ok, SELF_DNS];
  assert.deepEqual(await layer.moved!(box), []);
  assert.deepEqual(apiCalls, ["free ds9-a", "mintKey"]);
  const run = argvs();
  assert.deepEqual(run[3], ["ds9-tailscale-login", "ds9-a"]);
  assert.deepEqual(run.filter(a => a[1] === "serve"), [
    ["tailscale", "serve", "--bg", "--tcp=80", "tcp://127.0.0.1:3773"],
    ["tailscale", "serve", "--bg", "--https=443", "http://127.0.0.1:3000"],
  ]);
  // Serving them again saves the file as it was, and reads it only once.
  assert.deepEqual(writes(), ["http 80 3773\nhttps 443 3000\n", "http 80 3773\nhttps 443 3000\n"]);
  assert.equal(backend.calls.filter(c => c[0] === "readFile").length, 2); // the moved step's own read, then serve's first
});

test("moved serves a file in the old form, a bare port, on https 443", async () => {
  backend.files.set(PORT_FILE, new TextEncoder().encode("3773\n"));
  backend.execAnswers = [ok, ok, status("Running"), ok, SELF_DNS];
  assert.deepEqual(await layer.moved!(box), []);
  assert.deepEqual(argvs().filter(a => a[1] === "serve"), [["tailscale", "serve", "--bg", "--https=443", "http://127.0.0.1:3773"]]);
  assert.deepEqual(writes(), ["https 443 3773\n"]);
});

test("moved turns its failures into warnings that name the sandbox and never the key", async () => {
  backend.execAnswers = [ok, ok, status("NeedsLogin"), { exitCode: 1, stdout: "", stderr: "refused tskey-auth-one" }];
  const [w] = await layer.moved!(box);
  assert.match(w!, /ds9-a/);
  assert.equal(w!.includes("tskey-"), false);

  credentials = false;
  backend.execAnswers = [ok, ok, status("NeedsLogin")];
  const [none] = await layer.moved!(box);
  assert.match(none!, /ds9-a/);
  assert.match(none!, /no Tailscale OAuth client/);

  credentials = true;
  backend.files.set(PORT_FILE, new TextEncoder().encode("8080"));
  backend.execAnswers = [ok, ok, status("Running"), { exitCode: 1, stdout: "", stderr: "serve refused" }];
  const [served] = await layer.moved!(box);
  assert.match(served!, /ds9-a/);
  assert.match(served!, /serve refused/);

  backend.files.set(PORT_FILE, new TextEncoder().encode("not a port\nftp 21 22\nhttp 80\n"));
  backend.calls = [];
  backend.execAnswers = [ok, ok, status("Running")];
  assert.deepEqual(await layer.moved!(box), []);
  assert.equal(execs().length, 3);
});

test("removed frees the node, skips a twin, is silent without credentials, and warns when the delete fails", async () => {
  assert.deepEqual(await layer.removed!(info, false), []);
  assert.deepEqual(apiCalls, ["free ds9-a"]);
  assert.deepEqual(await layer.removed!(info, true), []);
  assert.deepEqual(apiCalls, ["free ds9-a"]);
  credentials = false;
  assert.deepEqual(await layer.removed!(info, false), []);
  assert.deepEqual(apiCalls, ["free ds9-a"]);
  credentials = true;
  fail.free = new Ds9Error("tailnet", "DELETE /api/v2/device/n1 answered 500");
  assert.deepEqual(await layer.removed!(info, false), ["the tailnet node for ds9-a was not removed: DELETE /api/v2/device/n1 answered 500"]);
});

test("serve checks the port, serves it on https 443, saves the route with a file write, and returns the https URL", async () => {
  backend.execAnswers = [ok, SELF_DNS];
  assert.equal(await serve(box, 3000), "https://ds9-a.tail1234.ts.net");
  assert.deepEqual(argvs(), [["tailscale", "serve", "--bg", "--https=443", "http://127.0.0.1:3000"], ["tailscale", "status", "--json"]]);
  assert.deepEqual(writes(), ["https 443 3000\n"]);
  for (const bad of [0, 65536, 1.5, NaN]) await assert.rejects(serve(box, bad), (e: Ds9Error) => e.step === "serve");
  assert.equal(execs().length, 2);
});

test("serve takes a scheme and a listen port, and returns a URL with the port only when it isn't the scheme's own", async () => {
  backend.execAnswers = [ok, SELF_DNS];
  assert.equal(await serve(box, 3773, { scheme: "http", listen: 80 }), "http://ds9-a.tail1234.ts.net");
  // Plain http is a TCP forward, not `--http`: Tailscale 1.104 fetches a certificate for any web entry, http ones too.
  assert.deepEqual(argvs()[0], ["tailscale", "serve", "--bg", "--tcp=80", "tcp://127.0.0.1:3773"]);
  backend.execAnswers = [ok, SELF_DNS];
  assert.equal(await serve(box, 3000, { scheme: "https", listen: 8443 }), "https://ds9-a.tail1234.ts.net:8443");
  assert.deepEqual(argvs()[2], ["tailscale", "serve", "--bg", "--https=8443", "http://127.0.0.1:3000"]);
  backend.calls = [];
  for (const bad of [{ scheme: "ftp", listen: 21 }, { scheme: "http", listen: 0 }, { scheme: "https", listen: 70000 }]) {
    await assert.rejects(serve(box, 3000, bad as { scheme: "http"; listen: number }), (e: Ds9Error) => e.step === "serve");
  }
  assert.deepEqual(execs(), []);
});

test("serve takes an old web entry off its http port when Tailscale won't put a TCP forward over it", async () => {
  const busy: ExecResult = { exitCode: 1, stdout: "", stderr: "error: cannot serve TCP; already serving web on 80" };
  backend.execAnswers = [busy, ok, ok, SELF_DNS];
  assert.equal(await serve(box, 3773, { scheme: "http", listen: 80 }), "http://ds9-a.tail1234.ts.net");
  assert.deepEqual(argvs().slice(0, 3), [
    ["tailscale", "serve", "--bg", "--tcp=80", "tcp://127.0.0.1:3773"],
    ["tailscale", "serve", "--http=80", "off"],
    ["tailscale", "serve", "--bg", "--tcp=80", "tcp://127.0.0.1:3773"],
  ]);
  // Any other failure, or one on https, is the serve's own error, with nothing taken off.
  backend.calls = [];
  backend.execAnswers = [{ exitCode: 1, stdout: "", stderr: "error: something else" }];
  await assert.rejects(serve(box, 3773, { scheme: "http", listen: 80 }), (e: Ds9Error) => e.step === "serve" && /something else/.test(e.message));
  assert.equal(execs().length, 1);
  backend.calls = [];
  backend.execAnswers = [busy];
  await assert.rejects(serve(box, 3000), (e: Ds9Error) => e.step === "serve");
  assert.equal(execs().length, 1);
});

test("serve keeps the other saved routes, one line each, and replaces the one on the same listen port", async () => {
  backend.files.set(PORT_FILE, new TextEncoder().encode("http 80 3773\nhttps 443 3773\n"));
  backend.execAnswers = [ok, SELF_DNS];
  await serve(box, 3000);
  assert.deepEqual(writes(), ["http 80 3773\nhttps 443 3000\n"]);
  // The old form, a bare port, reads as https 443. A new Box, as serve knows what it wrote for this one.
  backend.files.set(PORT_FILE, new TextEncoder().encode("3773\n"));
  backend.calls = [];
  backend.execAnswers = [ok, SELF_DNS];
  await serve(new Box(info, backend, undefined), 3773, { scheme: "http", listen: 80 });
  assert.deepEqual(writes(), ["https 443 3773\nhttp 80 3773\n"]);
});

test("savedRoutes reads one route a line, the old bare port as https 443, and skips the rest", async () => {
  assert.deepEqual(await savedRoutes(box), []);
  backend.files.set(PORT_FILE, new TextEncoder().encode("http 80 3773\n\nhttps 443 3000\nnot one\nftp 21 22\nhttp 0 1\n"));
  assert.deepEqual(await savedRoutes(box), [{ scheme: "http", listen: 80, port: 3773 }, { scheme: "https", listen: 443, port: 3000 }]);
  backend.files.set(PORT_FILE, new TextEncoder().encode("3773\n"));
  assert.deepEqual(await savedRoutes(box), [{ scheme: "https", listen: 443, port: 3773 }]);
});

test("serve with no routes file asks whether it exists, then saves only the new route", async () => {
  backend.files.delete(PORT_FILE);
  backend.execAnswers = [{ exitCode: 1, stdout: "", stderr: "" }, ok, SELF_DNS];
  assert.equal(await serve(box, 3000), "https://ds9-a.tail1234.ts.net");
  assert.deepEqual(argvs().map(a => a.slice(0, 2)), [["test", "-e"], ["tailscale", "serve"], ["tailscale", "status"]]);
  assert.deepEqual(argvs()[0], ["test", "-e", PORT_FILE]);
  assert.deepEqual(writes(), ["https 443 3000\n"]);
});

test("in the cloud, serve with no routes file makes the folder before the file write; on the laptop the write makes it", async () => {
  const cloudInfo: BoxInfo = { ...info, where: "cloud" };
  const cloud = new FakeBackend("cloud");
  cloud.boxes = [cloudInfo];
  cloud.execAnswers = [{ exitCode: 1, stdout: "", stderr: "" }, ok, ok, SELF_DNS];
  await serve(new Box(cloudInfo, cloud, cloud), 3000);
  const cloudArgvs = cloud.calls.filter(c => c[0] === "exec").map(c => c[2] as string[]);
  assert.deepEqual(cloudArgvs.map(a => a.slice(0, 2)), [["test", "-e"], ["tailscale", "serve"], ["mkdir", "-p"], ["tailscale", "status"]]);
  assert.deepEqual(cloudArgvs[2], ["mkdir", "-p", "/home/agent/.ds9"]);
  // A file that was read needs no folder made.
  cloud.calls = [];
  cloud.files.set(PORT_FILE, new TextEncoder().encode("https 443 3000\n"));
  cloud.execAnswers = [ok, SELF_DNS];
  await serve(new Box(cloudInfo, cloud, cloud), 3001, { scheme: "http", listen: 80 });
  assert.equal(cloud.calls.some(c => c[0] === "exec" && (c[2] as string[])[0] === "mkdir"), false);
  // The laptop, as in the test above: no mkdir.
  backend.files.delete(PORT_FILE);
  backend.execAnswers = [{ exitCode: 1, stdout: "", stderr: "" }, ok, SELF_DNS];
  await serve(box, 3000);
  assert.equal(argvs().some(a => a[0] === "mkdir"), false);
});

// A read that fails for another reason would lose every saved route when the file is written again.
test("serve refuses, serving nothing, when the routes file is there but can't be read", async () => {
  backend.files.set(PORT_FILE, new TextEncoder().encode("http 80 3773\n"));
  backend.fail.readFile = new Error("timed out");
  backend.execAnswers = [ok];
  await assert.rejects(serve(box, 3000), (e: Ds9Error) => e.step === "serve"
    && e.message === "could not read /home/agent/.ds9/tailnet-serve in ds9-a, so its saved routes would be lost: timed out");
  assert.deepEqual(argvs(), [["test", "-e", PORT_FILE]]);
});

test("serve's URL is the sandbox's tailnet name, never its 100.x address", async () => {
  const withIps = { exitCode: 0, stdout: JSON.stringify({ Self: { DNSName: "ds9-a.tail1234.ts.net.", TailscaleIPs: ["100.101.102.103", "fd7a::1"] }, TailscaleIPs: ["100.101.102.103"] }), stderr: "" };
  backend.execAnswers = [ok, withIps];
  const url = await serve(box, 3773, { scheme: "http", listen: 80 });
  assert.equal(url, "http://ds9-a.tail1234.ts.net");
  assert.equal(/\b100\./.test(url), false);
});

test("serve fails as a serve step when tailscale serve fails or the sandbox has no tailnet name", async () => {
  backend.execAnswers = [{ exitCode: 1, stdout: "", stderr: "not logged in" }];
  await assert.rejects(serve(box, 3000), (e: Ds9Error) => e.step === "serve" && /not logged in/.test(e.message) && /ds9-a/.test(e.message));
  backend.execAnswers = [ok, { exitCode: 0, stdout: '{"Self":{}}', stderr: "" }];
  await assert.rejects(serve(box, 3000), (e: Ds9Error) => e.step === "serve");
});

// A box whose own start is recorded, so the daemon's run needs no sandbox.
const watched = (): { box: Box; starts: unknown[][] } => {
  const starts: unknown[][] = [];
  const b = new Box(info, backend, undefined);
  b.start = (async (argv: string[], opts?: unknown) => { starts.push([argv, opts]); return {}; }) as unknown as Box["start"];
  return { box: b, starts };
};
const pgrep = (code: number): ExecResult => ({ exitCode: code, stdout: "", stderr: "" });

test("the tailnet layer starts its daemon when none runs", async () => {
  const { box: b, starts } = watched();
  backend.execAnswers = [pgrep(0), pgrep(1)];
  assert.equal(await ensureService(b, "tailnet", DAEMON, ["pgrep", "-x", "tailscaled"]), false);
  assert.deepEqual(starts, []);
  assert.equal(await ensureService(b, "tailnet", DAEMON, ["pgrep", "-x", "tailscaled"], { A: "1" }), true);
  assert.deepEqual(starts, [[DAEMON, { label: "ds9 service: tailnet", cwd: "/", env: { A: "1" } }]]);
  assert.deepEqual(DAEMON, ["sudo", "-n", "/usr/local/bin/ds9-tailscaled"]);
  backend.execAnswers = [pgrep(1)];
  starts.length = 0;
  await ensureService(b, "tailnet", DAEMON, ["pgrep", "-x", "tailscaled"]);
  assert.deepEqual(starts, [[DAEMON, { label: "ds9 service: tailnet", cwd: "/" }]]);
});

test("started starts the daemon only where tailscale is and no daemon runs, and does nothing else", async () => {
  const { box: b, starts } = watched();
  backend.execAnswers = [pgrep(1)];
  assert.deepEqual(await layer.started!(b), []);
  assert.deepEqual(argvs(), [["sh", "-c", "command -v tailscale >/dev/null"]]);
  assert.deepEqual(starts, []);

  backend.calls = [];
  backend.execAnswers = [ok, pgrep(1)];
  assert.deepEqual(await layer.started!(b), []);
  assert.deepEqual(starts, [[DAEMON, { label: "ds9 service: tailnet", cwd: "/" }]]);
  assert.deepEqual(argvs(), [["sh", "-c", "command -v tailscale >/dev/null"], ["pgrep", "-x", "tailscaled"]]);
  assert.deepEqual(apiCalls, []);

  starts.length = 0;
  backend.execAnswers = [ok, pgrep(0)];
  assert.deepEqual(await layer.started!(b), []);
  assert.deepEqual(starts, []);
});

test("moved starts the daemon before it logs in", async () => {
  const { box: b, starts } = watched();
  const order: string[] = [];
  b.start = (async (argv: string[], opts?: unknown) => { order.push("start"); starts.push([argv, opts]); return {}; }) as unknown as Box["start"];
  backend.execAnswers = [ok, pgrep(1), status("NeedsLogin"), ok];
  assert.deepEqual(await layer.moved!(b), []);
  assert.equal(starts.length, 1);
  assert.deepEqual(argvs().map(a => a[0]), ["sh", "pgrep", "tailscale", "ds9-tailscale-login"]);
  assert.deepEqual(order, ["start"]);
  assert.deepEqual(argvs().indexOf(argvs().find(a => a[0] === "pgrep")!) < argvs().findIndex(a => a[0] === "ds9-tailscale-login"), true);
});

const cloudBox = (): { box: Box; starts: unknown[][] } => {
  const cloud: BoxInfo = { ...info, where: "cloud" };
  const b = new Box(cloud, backend, undefined);
  const starts: unknown[][] = [];
  b.start = (async (argv: string[], opts?: unknown) => { starts.push([argv, opts]); return {}; }) as unknown as Box["start"];
  return { box: b, starts };
};

// A new cloud sandbox is made from an image: it starts nothing, so no daemon runs yet. begin starts it with no check, right
// after the sandbox runs. On the laptop the kit's startup command starts it, and a second start would race it.
test("begin in the cloud starts the daemon with no check, and on the laptop does nothing", async () => {
  const c = cloudBox();
  assert.deepEqual(await layer.begin!(c.box), []);
  assert.deepEqual(argvs(), []);
  assert.deepEqual(c.starts, [[DAEMON, { label: "ds9 service: tailnet", cwd: "/" }]]);
  assert.deepEqual(await layer.begin!(box), []);
  assert.deepEqual(argvs(), []);
  assert.equal(c.starts.length, 1);
});

test("a daemon begin can't start fails, naming the sandbox", async () => {
  const c = cloudBox();
  c.box.start = (async () => { throw new Error("no runs"); }) as unknown as Box["start"];
  await assert.rejects(layer.begin!(c.box), (e: Error) => /no runs/.test(e.message));
});

test("created logs in, and starts no daemon, in the cloud or on the laptop", async () => {
  const c = cloudBox();
  backend.execAnswers = [status("Running")];
  await layer.created!(c.box);
  assert.deepEqual(argvs(), [["tailscale", "status", "--json"]]);
  assert.deepEqual(c.starts, []);
  backend.calls.length = 0;
  backend.execAnswers = [status("Running")];
  await layer.created!(box);
  assert.deepEqual(argvs(), [["tailscale", "status", "--json"]]);
});

test("startService starts a run with no check", async () => {
  const c = cloudBox();
  await startService(c.box, "tailnet", DAEMON, { A: "1" });
  assert.deepEqual(argvs(), []);
  assert.deepEqual(c.starts, [[DAEMON, { label: "ds9 service: tailnet", cwd: "/", env: { A: "1" } }]]);
});

test("the tailnet layer names its kit's hosts", () => {
  assert.deepEqual(layer.hosts, TAILNET_HOSTS);
  assert.deepEqual(TAILNET_HOSTS, ["tailscale.com:443", "*.tailscale.com:443", "acme-v02.api.letsencrypt.org:443"]);
});

// ---- the key minted beside the sandbox's create

test("the tailnet layer runs beside the workspace steps", () => {
  assert.equal(layer.beside, true);
});

test("ahead mints the key at once, and frees the old node only once the daemon answers and isn't Running", async () => {
  const early = layer.ahead!("ds9-a");
  await new Promise(r => setImmediate(r));
  assert.deepEqual(apiCalls, ["mintKey"]);
  assert.deepEqual(execs(), []);
  backend.execAnswers = [status("NeedsLogin"), ok];
  assert.deepEqual(await early.created(box), []);
  assert.deepEqual(apiCalls, ["mintKey", "free ds9-a"]); // not minted again
  const login = execs().at(-1)!;
  assert.deepEqual(login[2], ["ds9-tailscale-login", "ds9-a"]);
  assert.equal((login[3] as ExecOptions).input, KEY);
  // A used key is not deleted.
  assert.deepEqual(await early.drop(), []);
  assert.deepEqual(apiCalls, ["mintKey", "free ds9-a"]);
});

test("a key older than 8 minutes at the login is deleted and a new one minted; the node is freed once", async () => {
  const early = layer.ahead!("ds9-a");
  await new Promise(r => setImmediate(r));
  clock = 8 * 60_000 + 1; // a slow create: a kit build, or the template rebuilt
  backend.execAnswers = [status("NeedsLogin"), ok];
  assert.deepEqual(await early.created(box), []);
  assert.deepEqual(apiCalls, ["mintKey", "free ds9-a", "deleteKey k1", "mintKey"]);
  assert.equal((execs().at(-1)![3] as ExecOptions).input, "tskey-auth-2");
  assert.deepEqual(await early.drop(), []); // the new key was used
  assert.equal(apiCalls.length, 4);
});

test("a key of 8 minutes or less is used as it is", async () => {
  const early = layer.ahead!("ds9-a");
  await new Promise(r => setImmediate(r));
  clock = 8 * 60_000;
  backend.execAnswers = [status("NeedsLogin"), ok];
  await early.created(box);
  assert.deepEqual(apiCalls, ["mintKey", "free ds9-a"]);
});

test("an old key that can't be deleted is a warning without the key, and the new key logs in", async () => {
  const early = layer.ahead!("ds9-a");
  await new Promise(r => setImmediate(r));
  clock = 9 * 60_000;
  fail.deleteKey = new Ds9Error("tailnet", `DELETE /api/v2/tailnet/-/keys/k1 answered 500 ${KEY}`);
  backend.execAnswers = [status("NeedsLogin"), ok];
  const [warning, ...rest] = await early.created(box);
  assert.deepEqual(rest, []);
  assert.match(warning!, /unused tailnet auth key for ds9-a/);
  assert.equal(warning!.includes("tskey-"), false);
  assert.equal((execs().at(-1)![3] as ExecOptions).input, "tskey-auth-2");
});

test("a key renewed and then not used is the one drop deletes", async () => {
  const early = layer.ahead!("ds9-a");
  await new Promise(r => setImmediate(r));
  clock = 9 * 60_000;
  backend.execAnswers = [status("NeedsLogin"), { exitCode: 1, stdout: "", stderr: "refused" }];
  await assert.rejects(early.created(box), (e: Ds9Error) => /refused/.test(e.message));
  assert.deepEqual(await early.drop(), []);
  assert.deepEqual(apiCalls, ["mintKey", "free ds9-a", "deleteKey k1", "mintKey", "deleteKey k2"]);
});

test("a stopped create stops the daemon wait before its next status call, and frees and logs in nothing", async () => {
  const early = layer.ahead!("ds9-a");
  const stop = new AbortController();
  hooks.sleep = () => stop.abort();
  backend.execAnswers = [status("Starting"), status("NeedsLogin"), ok];
  await assert.rejects(early.created(box, stop.signal), (e: Ds9Error) => e.step === "tailnet" && /stopped/.test(e.message));
  assert.equal(execs().length, 1);
  assert.deepEqual(apiCalls, ["mintKey"]);
  assert.deepEqual(await early.drop(), []);
  assert.deepEqual(apiCalls, ["mintKey", "deleteKey k1"]);
});

test("a create stopped while the daemon answers frees nothing and issues no login", async () => {
  const early = layer.ahead!("ds9-a");
  const stop = new AbortController();
  backend.execAnswers = [status("NeedsLogin"), ok];
  const p = early.created(box, stop.signal);
  stop.abort();
  await assert.rejects(p, (e: Ds9Error) => /stopped/.test(e.message));
  assert.equal(execs().length, 1); // the status call only
  assert.equal(apiCalls.includes("free ds9-a"), false);
});

test("a create stopped while the old node is freed issues no login", async () => {
  const early = layer.ahead!("ds9-a");
  const stop = new AbortController();
  hooks.free = () => stop.abort();
  backend.execAnswers = [status("NeedsLogin"), ok];
  await assert.rejects(early.created(box, stop.signal), (e: Ds9Error) => /stopped/.test(e.message));
  assert.equal(execs().length, 1);
  assert.deepEqual(apiCalls, ["mintKey", "free ds9-a"]);
});

test("drop while a login is in flight deletes the key; the login ends and nothing more is called", async () => {
  const early = layer.ahead!("ds9-a");
  const login = backend.hold("exec", args => (args[1] as string[])[0] === "ds9-tailscale-login");
  backend.execAnswers = [status("NeedsLogin"), ok];
  const p = early.created(box);
  await login.reached;
  assert.deepEqual(await early.drop(), []);
  assert.equal(apiCalls.at(-1), "deleteKey k1");
  login.release();
  assert.deepEqual(await p, []);
  assert.deepEqual(await early.drop(), []);
  assert.deepEqual(apiCalls, ["mintKey", "free ds9-a", "deleteKey k1"]);
});

test("after drop, a created that hasn't logged in yet doesn't", async () => {
  const early = layer.ahead!("ds9-a");
  const wait = backend.hold("exec");
  backend.execAnswers = [status("NeedsLogin"), ok];
  const p = early.created(box);
  await wait.reached;
  await early.drop();
  wait.release();
  await assert.rejects(p, (e: Ds9Error) => e.step === "tailnet");
  assert.equal(execs().length, 1);
  assert.equal(apiCalls.includes("free ds9-a"), false);
});

test("drop deletes a key that was never used, once", async () => {
  const early = layer.ahead!("ds9-a");
  assert.deepEqual(await early.drop(), []);
  assert.deepEqual(await early.drop(), []);
  assert.deepEqual(apiCalls, ["mintKey", "deleteKey k1"]);
});

test("drop after a failed login deletes the key", async () => {
  const early = layer.ahead!("ds9-a");
  backend.execAnswers = [status("NeedsLogin"), { exitCode: 1, stdout: "", stderr: "refused" }];
  await assert.rejects(early.created(box), (e: Ds9Error) => e.step === "tailnet" && /refused/.test(e.message));
  assert.deepEqual(await early.drop(), []);
  assert.equal(apiCalls.at(-1), "deleteKey k1");
});

test("a key that can't be deleted is said as left behind, without the key", async () => {
  const early = layer.ahead!("ds9-a");
  fail.deleteKey = new Ds9Error("tailnet", `DELETE /api/v2/tailnet/-/keys/k1 answered 500 ${KEY}`);
  const [left] = await early.drop();
  assert.match(left!, /unused tailnet auth key for ds9-a/);
  assert.match(left!, /10 minutes/);
  assert.equal(left!.includes("tskey-"), false);
});

test("a sandbox already running needs no key, and its node is not freed: the minted key is deleted", async () => {
  const early = layer.ahead!("ds9-a");
  backend.execAnswers = [status("Running")];
  assert.deepEqual(await early.created(box), []);
  assert.deepEqual(apiCalls, ["mintKey", "deleteKey k1"]);
  assert.equal(execs().length, 1);
});

test("ahead with no credentials fails in created, after the daemon answers, and drop has nothing to do", async () => {
  credentials = false;
  const early = layer.ahead!("ds9-a");
  backend.execAnswers = [status("NeedsLogin")];
  await assert.rejects(early.created(box), (e: Ds9Error) => e.step === "tailnet" && e.message === NO_CLIENT);
  assert.deepEqual(await early.drop(), []);
  assert.deepEqual(apiCalls, []);
});

test("a failed mint fails in created, and nothing is deleted", async () => {
  fail.mintKey = new Ds9Error("tailnet", "POST /api/v2/tailnet/-/keys answered 403");
  const early = layer.ahead!("ds9-a");
  backend.execAnswers = [status("NeedsLogin")];
  await assert.rejects(early.created(box), (e: Ds9Error) => e.step === "tailnet" && /answered 403/.test(e.message));
  assert.deepEqual(await early.drop(), []);
  assert.deepEqual(apiCalls, ["mintKey"]);
});

test("serve on a sandbox the layer just created reads no routes, and a second serve on it reads none either", async () => {
  backend.files.delete(PORT_FILE);
  backend.execAnswers = [status("NeedsLogin"), ok, ok, SELF_DNS, ok, SELF_DNS];
  await layer.created!(box);
  backend.calls = [];
  await serve(box, 3773, { scheme: "http", listen: 80 });
  await serve(box, 3000);
  assert.equal(backend.calls.some(c => c[0] === "readFile"), false);
  assert.equal(argvs().some(a => a[0] === "test"), false);
  assert.deepEqual(writes(), ["http 80 3773\n", "http 80 3773\nhttps 443 3000\n"]);
});

test("serve says where a failed routes write left things", async () => {
  backend.execAnswers = [ok, SELF_DNS];
  backend.fail.writeFile = new Error("disk full");
  await assert.rejects(serve(box, 3000), (e: Ds9Error) => e.step === "serve"
    && e.message === "saving the route to /home/agent/.ds9/tailnet-serve failed in ds9-a: disk full");
});
