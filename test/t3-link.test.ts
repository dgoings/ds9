import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Box } from "../src/box.ts";
import { Ds9Error } from "../src/errors.ts";
import { T3, type T3Environment } from "../src/t3/t3.ts";
import { answering, checkDevice, checkName, environmentsAt, hasT3, link, mintToken, NO_T3_CLI, nodeAddress, pair, T3_PORT, workerUrl } from "../src/t3/link.ts";
import type { BoxInfo, ExecResult } from "../src/types.ts";
import { FakeBackend, FakeRunner } from "./fakes.ts";

const CLI = "/h/.t3/bin/t3";
const ok = (stdout = "", stderr = ""): ExecResult => ({ exitCode: 0, stdout, stderr });
const status = (o: object) => ({ stdout: JSON.stringify(o) });
const minted = ok("QR QR QR\nToken: tok123\n");

let backend: FakeBackend;
let box: Box;
const make = (patch: Partial<BoxInfo> = {}): Box => {
  const info: BoxInfo = { name: "ds9-a", where: "local", id: "ds9-a", status: "running", ...patch };
  backend.boxes = [info];
  return new Box(info, backend, undefined);
};
const ROUTES = "/home/agent/.ds9/tailnet-serve";
const routes = (text: string) => backend.files.set(ROUTES, new TextEncoder().encode(text));
// Both of T3's routes are saved unless a test says otherwise, so nothing is served.
beforeEach(() => { backend = new FakeBackend("local"); box = make(); routes("http 80 3773\nhttps 443 3773\n"); });
const argvs = () => backend.calls.filter(c => c[0] === "exec").map(c => c[2] as string[]);
const SUFFIX = status({ MagicDNSSuffix: "tail1.ts.net", BackendState: "Running", Self: { DNSName: "lap.tail1.ts.net." } });

test("T3_PORT is 3773", () => { assert.equal(T3_PORT, 3773); });
test("NO_T3_CLI names the path", () => {
  assert.equal(NO_T3_CLI("/p/t3"), "no T3 CLI at /p/t3. Install T3 Code, or set DS9_T3_CLI.");
});

test("checkName and checkDevice use the rules", () => {
  checkName("ds9-a");
  for (const bad of ["", "-a", "A", "a", "a b", "a".repeat(40)]) assert.throws(() => checkName(bad), (e: Ds9Error) => e.step === "t3");
  checkDevice("My phone-2");
  for (const bad of ["-x", "", "a\nb", "a".repeat(41)]) assert.throws(() => checkDevice(bad), (e: Ds9Error) => e.step === "t3");
});

test("workerUrl is http on the tailnet suffix, falls back to the laptop's own name, and gives https when asked", async () => {
  const r = new FakeRunner([[["tailscale"], SUFFIX]]);
  assert.equal(await workerUrl(r.run, "ds9-a"), "http://ds9-a.tail1.ts.net");
  assert.deepEqual(r.calls[0]!.argv, ["tailscale", "status", "--json"]);
  const r2 = new FakeRunner([[["tailscale"], status({ Self: { DNSName: "lap.tail2.ts.net." } })]]);
  assert.equal(await workerUrl(r2.run, "ds9-a"), "http://ds9-a.tail2.ts.net");
  const r3 = new FakeRunner([[["tailscale"], SUFFIX]]);
  assert.equal(await workerUrl(r3.run, "ds9-a", "https"), "https://ds9-a.tail1.ts.net");
});

test("workerUrl never gives a 100.x address", async () => {
  const withIps = status({ MagicDNSSuffix: "tail1.ts.net", TailscaleIPs: ["100.64.0.9"], Self: { DNSName: "lap.tail1.ts.net.", TailscaleIPs: ["100.64.0.9"] },
    Peer: { k: { DNSName: "ds9-a.tail1.ts.net.", HostName: "ds9-a", TailscaleIPs: ["100.101.102.103"] } } });
  for (const scheme of ["http", "https"] as const) {
    const url = await workerUrl(new FakeRunner([[["tailscale"], withIps]]).run, "ds9-a", scheme);
    assert.equal(new URL(url).hostname, "ds9-a.tail1.ts.net");
    assert.equal(/\b100\./.test(url), false);
  }
});

test("workerUrl with no node says so", async () => {
  const r = new FakeRunner([[["tailscale"], status({ BackendState: "Stopped" })]]);
  await assert.rejects(workerUrl(r.run, "ds9-a"), (e: Ds9Error) => e.step === "t3" && e.message === "tailscale has no node on this laptop (state Stopped)");
});

test("environmentsAt matches without a trailing slash and whatever the case", () => {
  const all: T3Environment[] = [
    { environmentId: "1", urls: ["https://DS9-A.Tail1.ts.net/"] },
    { environmentId: "2", urls: ["https://other.ts.net"] },
    { environmentId: "3", urls: ["https://x.ts.net", "https://ds9-a.tail1.ts.net"] },
  ];
  assert.deepEqual(environmentsAt(all, "https://ds9-a.tail1.ts.net").map(e => e.environmentId), ["1", "3"]);
});

test("environmentsAt matches by host: http or https, on the default port or 3773", () => {
  const at = (u: string): T3Environment => ({ environmentId: u, urls: [u] });
  const yes = ["http://ds9-a.tail1.ts.net", "https://ds9-a.tail1.ts.net/", "http://ds9-a.tail1.ts.net:80", "https://ds9-a.tail1.ts.net:443",
    "http://ds9-a.tail1.ts.net:3773", "https://ds9-a.tail1.ts.net:3773/", "http://ds9-a.tail1.ts.net./", "https://DS9-A.tail1.ts.net.:443"];
  const no = [
    "http://ds9-b.tail1.ts.net", // another sandbox
    "http://ds9-ab.tail1.ts.net", "http://ds9-a.tail1.ts.net.evil.com", "http://x.ds9-a.tail1.ts.net", "http://ds9-a.tail1.ts", // a shared prefix or suffix only
    "http://ds9-a.tail9.ts.net", // the same name on another tailnet
    "http://ds9-a.tail1.ts.net:8080", "http://ds9-a.tail1.ts.net:443", "https://ds9-a.tail1.ts.net:80", // another port
    "ws://ds9-a.tail1.ts.net", "not a url",
  ];
  const all = [...yes, ...no].map(at);
  for (const url of ["http://ds9-a.tail1.ts.net", "https://ds9-a.tail1.ts.net"]) {
    assert.deepEqual(environmentsAt(all, url).map(e => e.environmentId), yes);
  }
});

test("hasT3 runs command -v t3", async () => {
  backend.execAnswers = [ok(), { exitCode: 1, stdout: "", stderr: "" }];
  assert.equal(await hasT3(box), true);
  assert.equal(await hasT3(box), false);
  assert.deepEqual(argvs()[0], ["sh", "-c", "command -v t3"]);
});

test("mintToken reads the Token line from stdout or stderr", async () => {
  backend.execAnswers = [minted, ok("", "x\nToken:   abc9\n")];
  assert.equal(await mintToken(box, "hub-link"), "tok123");
  assert.equal(await mintToken(box, "hub-link"), "abc9");
  assert.deepEqual(argvs()[0], ["t3", "pair", "--label", "hub-link", "--ttl", "10m"]);
  const o = backend.calls.find(c => c[0] === "exec")![3] as { timeoutMs?: number };
  assert.equal(o.timeoutMs, 60_000);
});

test("a failed mint hides the command's output", async () => {
  for (const r of [{ exitCode: 1, stdout: "secret-ish Token: zzz", stderr: "secret-ish" }, ok("secret-ish only")]) {
    backend.execAnswers = [r];
    await assert.rejects(mintToken(box, "x"), (e: Ds9Error) => {
      assert.equal(e.step, "t3");
      assert.equal(e.message, "could not mint a pairing code in ds9-a. Is T3 running there?");
      assert.equal(JSON.stringify(e).includes("secret-ish"), false);
      assert.equal((e.command ?? "").includes("secret-ish"), false);
      return true;
    });
  }
});

const env = (id: string, expiresAt: string): T3Environment => ({ environmentId: id, urls: ["http://ds9-a.tail1.ts.net/"], expiresAt });
// Each listing answers with the next list, and the last one after that.
function deps(...lists: T3Environment[][]) {
  const runner = new FakeRunner([[["tailscale"], SUFFIX], [["tailscale"], SUFFIX]]);
  const calls: string[] = [];
  const unlinkFails = new Set<string>();
  const linkFails = new Map<string, Error>();
  const t3 = {
    cli: CLI,
    link: async (url: string, code: string) => { calls.push(`link ${url} ${code}`); const e = linkFails.get(url); if (e !== undefined) throw e; },
    environments: async () => { calls.push("environments"); return (lists.length > 1 ? lists.shift() : lists[0]) ?? []; },
    unlink: async (id: string) => { calls.push(`unlink ${id}`); if (unlinkFails.has(id)) throw new Ds9Error("t3", "t3 environment unlink exited 1: busy"); },
  } as unknown as T3;
  return { runner, t3, calls, unlinkFails, linkFails };
}

test("link mints, links, and returns the environment at the URL", async () => {
  backend.execAnswers = [ok(), minted];
  const d = deps([env("old", "2026-12-01T00:00:00Z"), env("new", "2026-12-30T00:00:00Z"), { environmentId: "z", urls: ["https://z"], expiresAt: "2027-01-01T00:00:00Z" }]);
  const got = await link({ t3: d.t3, runner: d.runner.run }, box);
  assert.deepEqual(got, { name: "ds9-a", url: "http://ds9-a.tail1.ts.net", environmentId: "new" });
  assert.deepEqual(argvs(), [["sh", "-c", "command -v t3"], ["t3", "pair", "--label", "hub-link", "--ttl", "10m"]]);
  assert.deepEqual(d.calls, ["environments", "link http://ds9-a.tail1.ts.net tok123", "environments"]);
});

// T3 refuses a second link to the same server at another address, so the old link goes first.
test("link unlinks the sandbox's link at another address once the http URL answers, then links over http", async () => {
  backend.execAnswers = [ok(), minted];
  const old = { environmentId: "e1", urls: ["https://ds9-a.tail1.ts.net"], expiresAt: "2026-12-05T00:00:00Z" };
  const spike = { environmentId: "e2", urls: ["http://ds9-a.tail1.ts.net:3773"], expiresAt: "2026-12-05T00:00:00Z" };
  const other = { environmentId: "b", urls: ["https://ds9-b.tail1.ts.net"], expiresAt: "2026-12-05T00:00:00Z" };
  const d = deps([old, spike, other], [{ ...old, urls: ["http://ds9-a.tail1.ts.net"], expiresAt: "2027-01-01T00:00:00Z" }, other]);
  const runner = new FakeRunner([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);
  const got = await link({ t3: d.t3, runner: runner.run, sleep: async () => {} }, box);
  assert.deepEqual(got, { name: "ds9-a", url: "http://ds9-a.tail1.ts.net", environmentId: "e1", replaced: ["https://ds9-a.tail1.ts.net", "http://ds9-a.tail1.ts.net:3773"] });
  assert.deepEqual(d.calls, ["environments", "unlink e1", "unlink e2", "link http://ds9-a.tail1.ts.net tok123", "environments"]);
  assert.deepEqual(runner.calls.map(c => c.argv), [["tailscale", "status", "--json"], ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "2", "http://ds9-a.tail1.ts.net/"]]);
});

test("link keeps the old link when the http URL doesn't answer", async () => {
  backend.execAnswers = [ok()];
  const old = { environmentId: "e1", urls: ["https://ds9-a.tail1.ts.net"], expiresAt: "2026-12-05T00:00:00Z" };
  const d = deps([old]);
  let t = 0;
  const runner = new FakeRunner([[["tailscale"], SUFFIX]]);
  await assert.rejects(link({ t3: d.t3, runner: runner.run, sleep: async ms => { t += ms; }, now: () => new Date(t) }, box),
    (e: Ds9Error) => e.step === "t3" && e.message === "timed out after 180s waiting for T3 at http://ds9-a.tail1.ts.net");
  assert.deepEqual(d.calls, ["environments"]);
  assert.equal(argvs().some(a => a[1] === "pair"), false);
});

const OLD = { environmentId: "e1", urls: ["https://ds9-a.tail1.ts.net"], expiresAt: "2026-12-05T00:00:00Z" };
const answered = () => new FakeRunner([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);

test("a link that fails after the old link was unlinked links the old URL back, and says so", async () => {
  backend.execAnswers = [ok(), minted, minted];
  const d = deps([OLD]);
  d.linkFails.set("http://ds9-a.tail1.ts.net", new Ds9Error("t3", "t3 environment link exited 1: refused"));
  await assert.rejects(link({ t3: d.t3, runner: answered().run }, box), (e: Ds9Error) => e.step === "t3"
    && e.message === "t3 environment link exited 1: refused. The old link at https://ds9-a.tail1.ts.net was unlinked first, and was linked back");
  assert.deepEqual(d.calls, ["environments", "unlink e1", "link http://ds9-a.tail1.ts.net tok123", "link https://ds9-a.tail1.ts.net tok123"]);
});

test("when linking the old URL back fails too, the error says the sandbox is unlinked and to run ds9 link", async () => {
  backend.execAnswers = [ok(), minted, minted];
  const d = deps([OLD]);
  d.linkFails.set("http://ds9-a.tail1.ts.net", new Ds9Error("t3", "t3 environment link exited 1: refused"));
  d.linkFails.set("https://ds9-a.tail1.ts.net", new Ds9Error("t3", "t3 environment link exited 1: gone"));
  await assert.rejects(link({ t3: d.t3, runner: answered().run }, box), (e: Ds9Error) => e.step === "t3"
    && e.message === "t3 environment link exited 1: refused. The old link at https://ds9-a.tail1.ts.net was unlinked first, and linking it back failed too (t3 environment link exited 1: gone), so ds9-a has no T3 link. Link it: ds9 link ds9-a");
  assert.deepEqual(d.calls.filter(c => c.startsWith("link ")), ["link http://ds9-a.tail1.ts.net tok123", "link https://ds9-a.tail1.ts.net tok123"]);
});

test("a failed mint after the unlink links the old URL back too", async () => {
  backend.execAnswers = [ok(), { exitCode: 1, stdout: "", stderr: "down" }, minted];
  const d = deps([OLD]);
  await assert.rejects(link({ t3: d.t3, runner: answered().run }, box), (e: Ds9Error) =>
    e.message === "could not mint a pairing code in ds9-a. Is T3 running there? The old link at https://ds9-a.tail1.ts.net was unlinked first, and was linked back");
  assert.deepEqual(d.calls, ["environments", "unlink e1", "link https://ds9-a.tail1.ts.net tok123"]);
});

// Two links at once: both list the https link, and the second unlink finds it gone.
test("an unlink that fails because the old link is already gone carries on", async () => {
  backend.execAnswers = [ok(), minted];
  const now = { environmentId: "e1", urls: ["http://ds9-a.tail1.ts.net"], expiresAt: "2027-01-01T00:00:00Z" };
  const d = deps([OLD], [now], [now]);
  d.unlinkFails.add("e1");
  const got = await link({ t3: d.t3, runner: answered().run }, box);
  assert.deepEqual(got, { name: "ds9-a", url: "http://ds9-a.tail1.ts.net", environmentId: "e1", replaced: ["https://ds9-a.tail1.ts.net"] });
  assert.deepEqual(d.calls, ["environments", "unlink e1", "environments", "link http://ds9-a.tail1.ts.net tok123", "environments"]);
});

test("link fails with the command to run when the old link can't be unlinked", async () => {
  backend.execAnswers = [ok()];
  const d = deps([{ environmentId: "e1", urls: ["https://ds9-a.tail1.ts.net"], expiresAt: "2026-12-05T00:00:00Z" }]);
  d.unlinkFails.add("e1");
  const runner = new FakeRunner([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);
  await assert.rejects(link({ t3: d.t3, runner: runner.run }, box), (e: Ds9Error) => e.step === "t3"
    && e.message === `couldn't unlink the old link of ds9-a at https://ds9-a.tail1.ts.net (t3 environment unlink exited 1: busy), so it can't be linked over http. Unlink it: ${CLI} environment unlink e1`);
  // It lists again: the link is still at that address, so it is a failure.
  assert.deepEqual(d.calls, ["environments", "unlink e1", "environments"]);
});

test("link reports a link that is not listed", async () => {
  backend.execAnswers = [ok(), minted];
  const d = deps([]);
  await assert.rejects(link({ t3: d.t3, runner: d.runner.run }, box), (e: Ds9Error) =>
    e.step === "t3" && e.message === "linked http://ds9-a.tail1.ts.net, but it is not in t3 environment list" && !e.message.includes("tok123"));
});

test("link serves T3 on http 80 first when the route isn't saved, and waits for it", async () => {
  routes("3773\n");
  backend.execAnswers = [ok(), ok(), ok(JSON.stringify({ Self: { DNSName: "ds9-a.tail1.ts.net." } })), minted];
  const runner = new FakeRunner([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);
  const d = deps([env("e", "2026-12-30T00:00:00Z")]);
  const got = await link({ t3: d.t3, runner: runner.run, sleep: async () => {} }, box);
  assert.equal(got.environmentId, "e");
  assert.deepEqual(argvs()[1], ["tailscale", "serve", "--bg", "--tcp=80", "tcp://127.0.0.1:3773"]);
  assert.deepEqual(runner.calls.map(c => c.argv[0]), ["tailscale", "curl"]);
  assert.equal(runner.calls[1]!.argv.at(-1), "http://ds9-a.tail1.ts.net/");
  assert.equal(runner.calls.filter(c => c.argv[0] === "curl").length, 1);
});

test("link takes the environment id from the link's own output, and lists only before it", async () => {
  backend.execAnswers = [ok(), minted];
  const d = deps([env("other", "2027-01-01T00:00:00Z")]);
  const t3 = { ...d.t3, cli: CLI, link: async (url: string, code: string) => { d.calls.push(`link ${url} ${code}`); return "e-new"; } } as unknown as T3;
  const got = await link({ t3, runner: d.runner.run }, box);
  assert.deepEqual(got, { name: "ds9-a", url: "http://ds9-a.tail1.ts.net", environmentId: "e-new" });
  assert.deepEqual(d.calls, ["environments", "link http://ds9-a.tail1.ts.net tok123"]);
});

// A create has just checked T3, served its route and probed it, and minted the code and listed beside the probe.
test("a create's link skips the checks, and uses the code and the list it was given", async () => {
  const d = deps([env("x", "2027-01-01T00:00:00Z")]);
  const listed = d.t3.environments();
  d.calls.length = 0;
  const got = await link({ t3: d.t3, runner: d.runner.run }, box, { url: "http://ds9-a.tail1.ts.net", code: Promise.resolve("tok9"), listed });
  assert.deepEqual(got, { name: "ds9-a", url: "http://ds9-a.tail1.ts.net", environmentId: "x" });
  // No `command -v t3`, no routes read, no laptop URL, no mint, no probe: only the call, and the list after it as the fallback.
  assert.deepEqual(argvs(), []);
  assert.equal(backend.calls.some(c => c[0] === "readFile"), false);
  assert.deepEqual(d.runner.calls, []);
  assert.deepEqual(d.calls, ["link http://ds9-a.tail1.ts.net tok9", "environments"]);
});

test("a create's link still unlinks an old link at another address, and links it back on failure", async () => {
  backend.execAnswers = [minted];
  const d = deps([OLD]);
  const listed = d.t3.environments();
  d.calls.length = 0;
  d.linkFails.set("http://ds9-a.tail1.ts.net", new Ds9Error("t3", "t3 environment link exited 1: refused"));
  await assert.rejects(link({ t3: d.t3, runner: d.runner.run }, box, { url: "http://ds9-a.tail1.ts.net", code: Promise.resolve("tok9"), listed }),
    (e: Ds9Error) => e.message === "t3 environment link exited 1: refused. The old link at https://ds9-a.tail1.ts.net was unlinked first, and was linked back");
  assert.deepEqual(d.calls, ["unlink e1", "link http://ds9-a.tail1.ts.net tok9", "link https://ds9-a.tail1.ts.net tok123"]);
});

test("a create stopped while its link unlinks an old link makes no new link, and links the old one back", async () => {
  backend.execAnswers = [minted];
  const d = deps([OLD]);
  const listed = d.t3.environments();
  d.calls.length = 0;
  let stop = false;
  const unlink = d.t3.unlink.bind(d.t3);
  (d.t3 as { unlink: (id: string) => Promise<void> }).unlink = async (id: string) => { await unlink(id); stop = true; };
  await assert.rejects(link({ t3: d.t3, runner: d.runner.run }, box, { url: "http://ds9-a.tail1.ts.net", code: Promise.resolve("tok9"), listed, stopped: () => stop }),
    (e: Ds9Error) => e.message.startsWith("the T3 link of ds9-a was stopped"));
  assert.deepEqual(d.calls, ["unlink e1", "link https://ds9-a.tail1.ts.net tok123"]);
});

test("link links again when a link exists", async () => {
  backend.execAnswers = [ok(), minted, ok(), minted];
  const d = deps([env("e", "2026-12-01T00:00:00Z")]);
  await link({ t3: d.t3, runner: d.runner.run }, box);
  await link({ t3: d.t3, runner: d.runner.run }, box);
  assert.equal(d.calls.filter(c => c.startsWith("link ")).length, 2);
});

test("link refuses a stopped sandbox and one with no T3, minting nothing", async () => {
  const d = deps([]);
  await assert.rejects(link({ t3: d.t3, runner: d.runner.run }, make({ status: "stopped" })),
    (e: Ds9Error) => e.step === "t3" && e.message === "ds9-a is stopped. Start it first: ds9 start ds9-a --local");
  await assert.rejects(link({ t3: d.t3, runner: d.runner.run }, make({ where: "cloud", status: "stopped" })),
    (e: Ds9Error) => e.message === "ds9-a is stopped. Start it first: ds9 start ds9-a --cloud");
  assert.deepEqual(argvs(), []);
  backend.execAnswers = [{ exitCode: 1, stdout: "", stderr: "" }];
  await assert.rejects(link({ t3: d.t3, runner: d.runner.run }, make()),
    (e: Ds9Error) => e.step === "t3" && e.message === "ds9-a has no T3 server. Make one with ds9 create --agent claude --t3");
  assert.deepEqual(argvs(), [["sh", "-c", "command -v t3"]]);
  assert.deepEqual(d.calls, []);
  assert.deepEqual(d.runner.calls, []);
});

// The sandbox's own tailscale status gives its address on the tailnet. The laptop then asks the URL by that address, so
// it never looks the name up before MagicDNS has it: one early lookup can break the laptop's name lookups for a minute.
const NODE = ok(JSON.stringify({ BackendState: "Running", Self: { DNSName: "ds9-a.tail1.ts.net.", TailscaleIPs: ["100.101.102.103", "fd7a:115c:a1e0::1"] } }));

test("nodeAddress reads the sandbox's IPv4 address from its own tailscale status, an IPv6 one in brackets without it, and none when it can't", async () => {
  backend.execAnswers = [NODE];
  assert.equal(await nodeAddress(box), "100.101.102.103");
  assert.deepEqual(argvs(), [["tailscale", "status", "--json"]]);
  backend.execAnswers = [ok(JSON.stringify({ Self: { TailscaleIPs: ["fd7a:115c:a1e0::1"] } }))];
  assert.equal(await nodeAddress(box), "[fd7a:115c:a1e0::1]");
  for (const bad of [ok("{}"), ok("not json"), ok(JSON.stringify({ Self: { TailscaleIPs: [] } })), ok(JSON.stringify({ Self: { TailscaleIPs: ["; rm -rf /"] } })),
    { exitCode: 1, stdout: "", stderr: "down" }, new Error("exec broke")]) {
    backend.execAnswers = [bad];
    assert.equal(await nodeAddress(box), undefined);
  }
});

test("the probe by address resolves the URL's own name to it, on the URL's port, and asks the name's URL", async () => {
  const r = new FakeRunner([[["curl"], { stdout: "200" }], [["curl"], { stdout: "200" }]]);
  await answering({ runner: r.run }, "http://ds9-a.tail1.ts.net", undefined, "100.101.102.103");
  await answering({ runner: r.run }, "https://ds9-a.tail1.ts.net", { limitS: 5, everyMs: 3_000 }, "100.101.102.103");
  assert.deepEqual(r.calls.map(c => c.argv), [
    ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "2", "--resolve", "ds9-a.tail1.ts.net:80:100.101.102.103", "http://ds9-a.tail1.ts.net/"],
    ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5", "--resolve", "ds9-a.tail1.ts.net:443:100.101.102.103", "https://ds9-a.tail1.ts.net/"],
  ]);
});

// curl takes an IPv6 address in --resolve inside brackets, as nodeAddress gives it.
test("the probe by an IPv6 address puts the bracketed address in --resolve", async () => {
  const r = new FakeRunner([[["curl"], { stdout: "200" }]]);
  await answering({ runner: r.run }, "http://ds9-a.tail1.ts.net", undefined, "[fd7a:115c:a1e0::1]");
  assert.deepEqual(r.calls.map(c => c.argv), [
    ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "2", "--resolve", "ds9-a.tail1.ts.net:80:[fd7a:115c:a1e0::1]", "http://ds9-a.tail1.ts.net/"],
  ]);
});

// Plain http is the default: port 80 already forwards to T3 on every --t3 sandbox, so there is no certificate to wait for.
test("pair is over http by default: it asks the http URL by the sandbox's address with the short probe, and serves nothing", async () => {
  backend.execAnswers = [ok(), NODE, minted];
  const r = new FakeRunner([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);
  const got = await pair({ runner: r.run }, box, "My phone");
  assert.equal(got.url, "http://ds9-a.tail1.ts.net/pair#token=tok123");
  assert.equal(got.appLink, "t3code://pair?pairingUrl=http%3A%2F%2Fds9-a.tail1.ts.net%2Fpair%23token%3Dtok123");
  assert.deepEqual(r.calls.map(c => c.argv), [["tailscale", "status", "--json"],
    ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "2", "--resolve", "ds9-a.tail1.ts.net:80:100.101.102.103", "http://ds9-a.tail1.ts.net/"]]);
  assert.deepEqual(argvs(), [["sh", "-c", "command -v t3"], ["tailscale", "status", "--json"], ["t3", "pair", "--label", "My phone", "--ttl", "10m"]]);
  assert.equal(/\b100\./.test(got.url + got.appLink), false);
});

test("pair refuses a scheme other than http or https at once, with nothing run", async () => {
  const r = new FakeRunner([]);
  for (const bad of ["HTTPS", "ftp", ""]) {
    await assert.rejects(pair({ runner: r.run }, box, "My phone", bad as "http"), (e: Ds9Error) => e.step === "t3" && e.message.includes("http or https"));
  }
  assert.deepEqual(r.calls, []);
  assert.deepEqual(argvs(), []);
});

test("pair over http doesn't mind 443 serving another port, and never serves 443", async () => {
  routes("http 80 3773\nhttps 443 3000\n");
  backend.execAnswers = [ok(), NODE, minted];
  const r = new FakeRunner([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);
  const got = await pair({ runner: r.run }, box, "p", "http");
  assert.equal(got.url, "http://ds9-a.tail1.ts.net/pair#token=tok123");
  assert.equal(argvs().some(a => a[1] === "serve"), false);
  assert.equal(new TextDecoder().decode(backend.files.get(ROUTES)), "http 80 3773\nhttps 443 3000\n");
});

// A sandbox linked before http has no route on 80: pair serves it, as ds9 link does.
test("pair over http serves 80 on a sandbox that lacks it, then probes and mints", async () => {
  routes("https 443 3773\n");
  const SELF = ok(JSON.stringify({ Self: { DNSName: "ds9-a.tail1.ts.net." } }));
  backend.execAnswers = [ok(), ok(), SELF, NODE, minted];
  const r = new FakeRunner([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);
  const got = await pair({ runner: r.run }, box, "p");
  assert.equal(got.url, "http://ds9-a.tail1.ts.net/pair#token=tok123");
  assert.deepEqual(argvs().slice(0, 2), [["sh", "-c", "command -v t3"], ["tailscale", "serve", "--bg", "--tcp=80", "tcp://127.0.0.1:3773"]]);
  assert.equal(new TextDecoder().decode(backend.files.get(ROUTES)), "https 443 3773\nhttp 80 3773\n");
});

test("pair --https asks the https URL by the sandbox's address, and the URL it gives keeps the name", async () => {
  backend.execAnswers = [ok(), NODE, minted];
  const r = new FakeRunner([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);
  const got = await pair({ runner: r.run }, box, "p", "https");
  assert.equal(got.url, "https://ds9-a.tail1.ts.net/pair#token=tok123");
  assert.deepEqual(r.calls.find(c => c.argv[0] === "curl")!.argv,
    ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5", "--resolve", "ds9-a.tail1.ts.net:443:100.101.102.103", "https://ds9-a.tail1.ts.net/"]);
  assert.equal(/\b100\./.test(got.url + got.appLink), false);
});

test("pair --https returns the https URL and the encoded app link", async () => {
  backend.execAnswers = [ok(), ok("{}"), minted];
  const r = new FakeRunner([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);
  const got = await pair({ runner: r.run }, box, "My phone", "https");
  assert.equal(got.url, "https://ds9-a.tail1.ts.net/pair#token=tok123");
  assert.equal(got.appLink, "t3code://pair?pairingUrl=" + encodeURIComponent(got.url));
  assert.equal(got.appLink, "t3code://pair?pairingUrl=https%3A%2F%2Fds9-a.tail1.ts.net%2Fpair%23token%3Dtok123");
  assert.deepEqual(argvs()[2], ["t3", "pair", "--label", "My phone", "--ttl", "10m"]);
  // The route is saved, so nothing is served; the https URL is still asked once.
  assert.equal(argvs().some(a => a[1] === "serve"), false);
  assert.deepEqual(r.calls.map(c => c.argv), [["tailscale", "status", "--json"], ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5", "https://ds9-a.tail1.ts.net/"]]);
});

test("pair --https serves 443 once, then waits for the certificate with today's probe before it mints", async () => {
  routes("http 80 3773\n");
  const SELF = ok(JSON.stringify({ Self: { DNSName: "ds9-a.tail1.ts.net." } }));
  backend.execAnswers = [ok(), ok(), SELF, ok("{}"), minted];
  const slept: number[] = [];
  const r = new FakeRunner([[["tailscale"], SUFFIX], [["curl"], { stdout: "000", code: 28 }], [["curl"], { stdout: "502" }], [["curl"], { stdout: "200" }]]);
  const got = await pair({ runner: r.run, sleep: async ms => { slept.push(ms); } }, box, "p", "https");
  assert.equal(got.url, "https://ds9-a.tail1.ts.net/pair#token=tok123");
  assert.deepEqual(argvs(), [
    ["sh", "-c", "command -v t3"],
    ["tailscale", "serve", "--bg", "--https=443", "http://127.0.0.1:3773"],
    ["tailscale", "status", "--json"],
    ["tailscale", "status", "--json"],
    ["t3", "pair", "--label", "p", "--ttl", "10m"],
  ]);
  assert.equal(new TextDecoder().decode(backend.files.get(ROUTES)), "http 80 3773\nhttps 443 3773\n");
  assert.equal(r.calls.filter(c => c.argv[0] === "curl").length, 3);
  assert.deepEqual(slept, [3000, 3000]);
  // The mint comes after the wait: a token is never made for a URL that doesn't answer.
  const order = backend.calls.findIndex(c => c[0] === "exec" && (c[2] as string[])[1] === "pair");
  assert.equal(order, backend.calls.length - 1);
});

test("pair --https refuses when 443 serves another port, and says how to give it back", async () => {
  for (const file of ["http 80 3773\nhttps 443 3000\n", "3000\n"]) {
    routes(file);
    backend.calls = [];
    backend.execAnswers = [ok()];
    const r = new FakeRunner([[["tailscale"], SUFFIX]]);
    await assert.rejects(pair({ runner: r.run }, box, "p", "https"), (e: Ds9Error) => e.step === "t3"
      && e.message === "443 on ds9-a serves port 3000 (ds9 serve), and ds9 pair --https needs it for T3. Give it back to T3, which stops serving port 3000: ds9 serve ds9-a 3773");
    assert.deepEqual(argvs(), [["sh", "-c", "command -v t3"]]);
    assert.deepEqual(r.calls, []);
  }
});

test("pair gives up after 180 seconds and mints nothing, over either scheme", async () => {
  for (const scheme of ["http", "https"] as const) {
    routes("http 80 3773\nhttps 443 3773\n");
    backend.calls = [];
    backend.execAnswers = [ok()];
    let t = 0;
    const r = new FakeRunner([[["tailscale"], SUFFIX]]);
    await assert.rejects(pair({ runner: r.run, sleep: async ms => { t += ms; }, now: () => new Date(t) }, box, "p", scheme),
      (e: Ds9Error) => e.step === "t3" && e.message === `timed out after 180s waiting for T3 at ${scheme}://ds9-a.tail1.ts.net`);
    assert.equal(argvs().some(a => a[1] === "pair"), false);
  }
});

test("the short probe asks with a 2 second limit every half second, and gives up after 180 seconds", async () => {
  let t = 0;
  const slept: number[] = [];
  const r = new FakeRunner([[["curl"], { stdout: "000", code: 7 }], [["curl"], { stdout: "503" }], [["curl"], { stdout: "200" }]]);
  await answering({ runner: r.run, sleep: async ms => { slept.push(ms); t += ms; }, now: () => new Date(t) }, "http://ds9-a.tail1.ts.net");
  assert.deepEqual(r.calls.map(c => c.argv), Array(3).fill(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "2", "http://ds9-a.tail1.ts.net/"]));
  assert.deepEqual(slept, [500, 500]);

  t = 0;
  slept.length = 0;
  const never = new FakeRunner();
  await assert.rejects(answering({ runner: never.run, sleep: async ms => { slept.push(ms); t += ms; }, now: () => new Date(t) }, "http://ds9-a.tail1.ts.net"),
    (e: Ds9Error) => e.step === "t3" && e.message === "timed out after 180s waiting for T3 at http://ds9-a.tail1.ts.net");
  assert.equal(slept.reduce((a, b) => a + b, 0), 180_000);
  assert.ok(slept.every(ms => ms === 500));
});

test("pair refuses a stopped sandbox and one with no T3", async () => {
  const r = new FakeRunner([[["tailscale"], SUFFIX]]);
  await assert.rejects(pair({ runner: r.run }, make({ status: "stopped" }), "p"), (e: Ds9Error) => /is stopped/.test(e.message));
  backend.execAnswers = [{ exitCode: 1, stdout: "", stderr: "" }];
  await assert.rejects(pair({ runner: r.run }, make(), "p"), (e: Ds9Error) => /has no T3 server/.test(e.message));
  assert.deepEqual(r.calls, []);
});

test("pair checks the device label before any command", async () => {
  const r = new FakeRunner();
  for (const bad of ["-x", "", "a\nb"]) {
    await assert.rejects(pair({ runner: r.run }, box, bad), (e: Ds9Error) => e.step === "t3");
  }
  assert.deepEqual(r.calls, []);
  assert.deepEqual(backend.calls.filter(c => c[0] === "exec"), []);
});

test("the token is in no argv and no input", async () => {
  backend.execAnswers = [ok(), NODE, minted];
  const r = new FakeRunner([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);
  await pair({ runner: r.run }, box, "p");
  assert.equal(JSON.stringify(r.calls).includes("tok123"), false);
  assert.equal(JSON.stringify(backend.calls).includes("tok123"), false);
});

test("a failed link in the real T3 never shows the code", async () => {
  backend.execAnswers = [ok(), minted];
  const r = new FakeRunner([[["tailscale"], SUFFIX], [[CLI, "environment", "list"], { stdout: "[]" }], [[CLI, "environment", "link"], { code: 1, stderr: "rejected tok123" }]]);
  await assert.rejects(link({ t3: new T3(r.run, CLI), runner: r.run }, box), (e: Ds9Error) => !e.message.includes("tok123") && !(e.command ?? "").includes("tok123"));
});
