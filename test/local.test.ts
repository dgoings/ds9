import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SbxBackend, parseCloudRules } from "../src/local/sbx.ts";
import { spawnRunner } from "../src/proc.ts";
import { Ds9Error } from "../src/errors.ts";
import type { CreateSpec } from "../src/types.ts";
import { FakeRunner, type FakeAnswer } from "./fakes.ts";

const fixture = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");
const spec = (over: Partial<CreateSpec>): CreateSpec => ({
  name: "ds9-a", agent: "claude", base: "claude", kits: [], cpus: 4, memoryGb: 8, ttlMs: 0, onTimeout: "stop", arch: "arm64",
  secrets: [], network: "open", allow: [], labels: {}, ...over,
});
const argvs = (f: FakeRunner) => f.calls.map(c => c.argv.join(" "));

let fake: FakeRunner;
let backend: SbxBackend;
let sleeps: number;
function setup(answers: [string[], FakeAnswer][] = []) {
  fake = new FakeRunner(answers);
  sleeps = 0;
  backend = new SbxBackend(fake.run, { sleep: async () => { sleeps++; } });
}
beforeEach(() => setup());

test("create runs sbx create with the built-in name, closes the tailnet, and opens the network", async () => {
  await new SbxBackend(fake.run).create(spec({}));
  assert.deepEqual(argvs(fake), ["sbx create --name ds9-a --cpus 4 --memory 8g claude", "tailscale status --json", "sbx policy deny network --sandbox ds9-a **.ts.net,100.64.0.0/10,fd7a:115c:a1e0::/48", "sbx policy allow network --sandbox ds9-a **", "sbx policy deny network --sandbox ds9-a localhost,host.docker.internal", "sbx ls --json"]);
  assert.equal(fake.calls[0].opts!.env!.BUILDX_BUILDER, "ds9-builder");
});
test("a restricted create closes the tailnet and adds only its hosts", async () => {
  await backend.create(spec({ network: "restricted", allow: ["example.org:443", "pypi.org:443"] }));
  assert.deepEqual(argvs(fake).slice(2), ["sbx policy deny network --sandbox ds9-a **.ts.net,100.64.0.0/10,fd7a:115c:a1e0::/48", "sbx policy allow network --sandbox ds9-a example.org:443,pypi.org:443", "sbx ls --json"]);
});
test("a restricted create with no hosts only closes the tailnet", async () => {
  await backend.create(spec({ network: "restricted" }));
  assert.deepEqual(argvs(fake).slice(2), ["sbx policy deny network --sandbox ds9-a **.ts.net,100.64.0.0/10,fd7a:115c:a1e0::/48", "sbx ls --json"]);
});
test("when closing the tailnet fails, the new sandbox is removed and nothing is opened", async () => {
  setup([[["sbx", "policy", "deny", "network", "--sandbox", "ds9-a", "**.ts.net,100.64.0.0/10,fd7a:115c:a1e0::/48"], { code: 1, stderr: "no" }]]);
  await assert.rejects(backend.create(spec({})), (e: Ds9Error) => e.step === "network" && e.leftBehind.length === 0);
  assert.deepEqual(argvs(fake).slice(3), ["sbx rm --force ds9-a"]);
});
test("kits make the builder first", async () => {
  setup([[["docker", "buildx", "inspect"], { code: 1 }]]);
  await backend.create(spec({ kits: ["./kits/base"] }));
  assert.deepEqual(argvs(fake).slice(0, 3), ["docker buildx inspect ds9-builder", "docker buildx create --name ds9-builder --driver docker-container", "sbx create --name ds9-a --cpus 4 --memory 8g claude --kit ./kits/base"]);
});
test("a failed create throws with step create and leaves nothing", async () => {
  setup([[["sbx", "create"], { code: 1, stderr: "no space" }]]);
  await assert.rejects(backend.create(spec({})), (e: Ds9Error) => e.step === "create" && e.leftBehind.length === 0 && e.message.includes("no space"));
});
test("a create sbx refuses for an unset network policy keeps sbx's words and says to run ds9 setup or sbx policy init balanced", async () => {
  setup([[["sbx", "create"], { code: 1, stderr: "error: global network policy has not been initialized\n  try: sbx policy init <allow-all|balanced|deny-all>\n" }]]);
  await assert.rejects(backend.create(spec({})), (e: Ds9Error) => {
    assert.equal(e.step, "create");
    assert.equal(e.leftBehind.length, 0);
    assert.match(e.message, /global network policy has not been initialized/);
    assert.match(e.message, /try: sbx policy init <allow-all\|balanced\|deny-all>/);
    assert.match(e.message, /ds9 setup/);
    assert.match(e.message, /sbx policy init balanced/);
    return true;
  });
  assert.deepEqual(argvs(fake), ["sbx create --name ds9-a --cpus 4 --memory 8g claude"]);
});
test("other create failures don't mention the network policy", async () => {
  setup([[["sbx", "create"], { code: 1, stderr: "no space" }]]);
  await assert.rejects(backend.create(spec({})), (e: Ds9Error) => !e.message.includes("policy init") && !e.message.includes("ds9 setup"));
});
test("when the network rule fails, the new sandbox is removed", async () => {
  setup([[["sbx", "policy", "allow"], { code: 1, stderr: "denied" }]]);
  await assert.rejects(backend.create(spec({})), (e: Ds9Error) => e.step === "network" && e.leftBehind.length === 0);
  assert.equal(argvs(fake).at(-1), "sbx rm --force ds9-a");
});
test("when the deny rule fails, the new sandbox is removed too", async () => {
  setup([[["sbx", "policy", "deny"], { code: 1 }]]);
  await assert.rejects(backend.create(spec({})), (e: Ds9Error) => e.step === "network");
  assert.equal(argvs(fake).at(-1), "sbx rm --force ds9-a");
});
test("when the removal also fails, the error names what is left", async () => {
  setup([[["sbx", "policy", "allow"], { code: 1 }], [["sbx", "rm"], { code: 1 }]]);
  await assert.rejects(backend.create(spec({})), (e: Ds9Error) => e.step === "network" && e.leftBehind[0] === "ds9-a");
});
test("list keeps ds9- names and marks open and restricted", async () => {
  setup([[["sbx", "ls"], { stdout: fixture("sbx-ls-local.json") }], [["sbx", "policy", "ls"], { stdout: fixture("sbx-policy-ls.json") }]]);
  assert.deepEqual((await backend.list()).map(b => [b.name, b.status, b.network]), [["ds9-open-aaaa", "running", "open"], ["ds9-closed-bbbb", "stopped", "restricted"]]);
});
test("list carries last_used_at as lastUsedAt, and leaves it out when sbx gives none", async () => {
  setup([[["sbx", "ls"], { stdout: fixture("sbx-ls-local.json") }], [["sbx", "policy", "ls"], { stdout: fixture("sbx-policy-ls.json") }]]);
  assert.deepEqual((await backend.list()).map(b => b.lastUsedAt), ["2026-11-01T22:38:48.146535Z", "2026-10-30T18:25:34.05401Z"]);
  setup([[["sbx", "ls"], { stdout: '[{"name":"ds9-x-aaaaa","id":"1","status":"running"}]' }]]);
  assert.equal("lastUsedAt" in (await backend.list())[0]!, false);
});
test("list survives a failing policy listing", async () => {
  setup([[["sbx", "ls"], { stdout: fixture("sbx-ls-local.json") }], [["sbx", "policy", "ls"], { code: 1 }]]);
  const boxes = await backend.list();
  assert.equal(boxes.length, 2);
  assert.equal("network" in boxes[0]!, false);
});
test("list with empty output is empty", async () => assert.deepEqual(await backend.list(), []));
test("exec passes cwd, and env by name only", async () => {
  setup([[["sbx", "exec"], { code: 2, stdout: "o", stderr: "e" }]]);
  const r = await backend.exec("ds9-a", ["npm", "test"], { cwd: "/w", env: { TOKEN: "s3cret" } });
  assert.deepEqual(r, { exitCode: 2, stdout: "o", stderr: "e" });
  assert.equal(argvs(fake)[0], "sbx exec -w /w -e TOKEN ds9-a -- npm test");
  assert.equal(fake.calls[0].opts!.env!.TOKEN, "s3cret");
  assert.equal(argvs(fake)[0]!.includes("s3cret"), false);
});
test("exec that cannot run is a Ds9Error", async () => {
  setup([[["sbx", "exec"], { code: 125, stderr: "no such sandbox" }]]);
  await assert.rejects(backend.exec("ds9-a", ["x"]), (e: Ds9Error) => e.step === "exec");
});
test("exec with a timeout that lapses is a Ds9Error", async () => {
  setup([[["sbx", "exec"], { code: 124, stderr: "timed out after 0.005s" }]]);
  await assert.rejects(backend.exec("ds9-a", ["x"], { timeoutMs: 5 }), (e: Ds9Error) => e.step === "exec" && /timed out/.test(e.message));
});
// `timeout 60 npm test` exits 124 by itself: that is the command's result, with its output.
test("exit 124 with no timeout set is the command's result", async () => {
  setup([[["sbx", "exec"], { code: 124, stdout: "tests ran\n", stderr: "hung\n" }]]);
  assert.deepEqual(await backend.exec("ds9-a", ["timeout", "60", "npm", "test"]), { exitCode: 124, stdout: "tests ran\n", stderr: "hung\n" });
});
test("exit 124 with a timeout set but no timeout marker is the command's result", async () => {
  setup([[["sbx", "exec"], { code: 124, stdout: "o", stderr: "e" }]]);
  assert.deepEqual(await backend.exec("ds9-a", ["x"], { timeoutMs: 60_000 }), { exitCode: 124, stdout: "o", stderr: "e" });
});
// The marker is the one spawnRunner writes: a real process that outlives its timeout.
test("a real runner's timeout is recognised as one", async () => {
  const slow = new SbxBackend((_argv, opts) => spawnRunner(["sleep", "5"], opts));
  await assert.rejects(slow.exec("ds9-a", ["x"], { timeoutMs: 50 }), (e: Ds9Error) => e.step === "exec" && /timed out after 0.05s/.test(e.message));
});
test("exit 125 is a Ds9Error that keeps the tail of the command's stdout", async () => {
  setup([[["sbx", "exec"], { code: 125, stdout: "bisect found it\n", stderr: "no such sandbox\n" }]]);
  await assert.rejects(backend.exec("ds9-a", ["x"]), (e: Ds9Error) =>
    e.step === "exec" && /no such sandbox/.test(e.message) && /bisect found it/.test(e.message));
});
test("writeFile sends the bytes on stdin and readFile decodes base64", async () => {
  await backend.writeFile("ds9-a", "/x/y z", new TextEncoder().encode("hi"));
  assert.deepEqual(fake.calls[0].argv.slice(0, 6), ["sbx", "exec", "-i", "ds9-a", "--", "sh"]);
  assert.equal(fake.calls[0].argv.at(-1), "/x/y z");
  assert.deepEqual(fake.calls[0].opts!.input, new TextEncoder().encode("hi"));
  setup([[["sbx", "exec"], { stdout: "aGk=\n" }]]);
  assert.equal(new TextDecoder().decode(await backend.readFile("ds9-a", "/x")), "hi");
  assert.equal(argvs(fake)[0], "sbx exec ds9-a -- base64 /x");
});
test("start waits while the sandbox is stopping", async () => {
  const row = (status: string) => JSON.stringify([{ name: "ds9-a", id: "i", status }]);
  setup([listed(fullDeny("ds9-a")), [["sbx", "ls"], { stdout: row("stopping") }], [["sbx", "ls"], { stdout: row("stopped") }]]);
  await backend.start("ds9-a");
  assert.equal(sleeps, 1);
  assert.equal(argvs(fake).at(-1), "sbx exec ds9-a -- true");
  assert.equal(fake.calls.at(-1)!.opts!.timeoutMs, 120000);
});
test("networkLog reads reached and blocked", async () => {
  setup([[["sbx", "policy", "log"], { stdout: fixture("sbx-policy-log.json") }]]);
  assert.deepEqual(await backend.networkLog("ds9-a"), { reached: [{ host: "api.anthropic.com:443", count: 4 }, { host: "example.com:443", count: 1 }], blocked: [{ host: "example.org:443", count: 2, reason: "No matching allow rule (default deny)" }] });
});
test("allow with no hosts runs nothing", async () => {
  await backend.allow("ds9-a", []);
  assert.deepEqual(fake.calls, []);
});
test("allow, stop, remove and renew", async () => {
  await backend.allow("ds9-a", ["pypi.org:443", "x.io:443"]); await backend.stop("ds9-a"); await backend.remove("ds9-a");
  assert.deepEqual(argvs(fake), ["sbx policy allow network --sandbox ds9-a pypi.org:443,x.io:443", "sbx stop ds9-a", "sbx rm --force ds9-a"]);
  await assert.rejects(backend.renew("ds9-a", 1), (e: Ds9Error) => e.step === "renew");
});
test("spawn starts a detached sbx exec on the laptop and passes env by name", async () => {
  const calls: { argv: string[]; opts?: { env?: Record<string, string> } }[] = [];
  const b = new SbxBackend(fake.run, { detach: async (argv, opts) => { calls.push(opts === undefined ? { argv } : { argv, opts }); } });
  await b.spawn("ds9-a", ["sleep", "9"], { cwd: "/w", env: { TOKEN: "s3cret" } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.argv, ["sbx", "exec", "-w", "/w", "-e", "TOKEN", "ds9-a", "--", "sleep", "9"]);
  assert.deepEqual(calls[0]!.opts, { env: { TOKEN: "s3cret" } });
  assert.equal(fake.calls.length, 0);
});
test("a failed spawn names the sandbox and not the env value", async () => {
  const b = new SbxBackend(fake.run, { detach: async () => { throw new Ds9Error("spawn", "could not start sbx: ENOENT", { command: "sbx exec -e TOKEN ds9-a -- sleep" }); } });
  await assert.rejects(b.spawn("ds9-a", ["sleep", "9"], { env: { TOKEN: "s3cret" } }), (e: Ds9Error) =>
    e.step === "start" && e.message.includes("ds9-a") && !e.message.includes("s3cret") && !e.command!.includes("s3cret"));
});

test("local rules are the sandbox's own allow rows, open when one is **", async () => {
  const policy = [["sbx", "policy", "ls"], { stdout: fixture("sbx-policy-ls.json") }] as [string[], FakeAnswer];
  setup([policy]);
  assert.deepEqual(await backend.rules("ds9-open-aaaa"), { open: true, hosts: [] });
  setup([policy]);
  assert.deepEqual(await backend.rules("ds9-closed-bbbb"), { open: false, hosts: ["example.org:443"] });
  setup([policy]);
  assert.deepEqual(await backend.rules("ds9-kit-cccc"), { open: false, hosts: ["api.anthropic.com:443", "example.org:443", "registry.npmjs.org:443"] });
  assert.deepEqual(argvs(fake), ["sbx policy ls --format json"]);
});
test("a policy listing that fails rejects, and is never read as no rules", async () => {
  setup([[["sbx", "policy", "ls"], { code: 1, stderr: "daemon down" }]]);
  await assert.rejects(backend.rules("ds9-a"), (e: Ds9Error) => e.step === "rules");
  setup([[["sbx", "policy", "ls"], { stdout: "not json" }]]);
  await assert.rejects(backend.rules("ds9-a"), (e: Ds9Error) => e.step === "rules");
});
test("restore on the laptop closes the tailnet, opens with the two rules create uses, then allows the hosts in one argument", async () => {
  await backend.restore("ds9-a", { open: true, hosts: ["a.io:443", "b.io:443"] });
  assert.deepEqual(fake.calls.filter(c => c.argv[0] === "sbx").map(c => c.argv.slice(2)), [["deny", "network", "--sandbox", "ds9-a", "**.ts.net,100.64.0.0/10,fd7a:115c:a1e0::/48"], ["allow", "network", "--sandbox", "ds9-a", "**"], ["deny", "network", "--sandbox", "ds9-a", "localhost,host.docker.internal"], ["allow", "network", "--sandbox", "ds9-a", "a.io:443,b.io:443"]]);
});
test("restore of a restricted sandbox with no hosts only closes the tailnet", async () => {
  await backend.restore("ds9-a", { open: false, hosts: [] });
  assert.deepEqual(argvs(fake), ["tailscale status --json", "sbx policy deny network --sandbox ds9-a **.ts.net,100.64.0.0/10,fd7a:115c:a1e0::/48"]);
});
test("restore of a restricted sandbox closes the tailnet and allows its hosts only", async () => {
  await backend.restore("ds9-a", { open: false, hosts: ["a.io:443"] });
  assert.deepEqual(argvs(fake), ["tailscale status --json", "sbx policy deny network --sandbox ds9-a **.ts.net,100.64.0.0/10,fd7a:115c:a1e0::/48", "sbx policy allow network --sandbox ds9-a a.io:443"]);
});
test("restore fails with step restore", async () => {
  setup([[["sbx", "policy", "allow"], { code: 1, stderr: "no" }]]);
  await assert.rejects(backend.restore("ds9-a", { open: false, hosts: ["a.io:443"] }), (e: Ds9Error) => e.step === "restore");
});
test("the cloud listing of sbx is read as rules", () => {
  assert.deepEqual(parseCloudRules(fixture("sbx-cloud-policy-ls.json")), { open: false, hosts: ["api.anthropic.com:443", "example.org:443", "registry.npmjs.org:443"] });
  assert.deepEqual(parseCloudRules('{"mode":"allow-all","allow_networks":["**","a.io:443","a.io:443"],"deny_networks":[]}'), { open: true, hosts: ["a.io:443"] });
  assert.throws(() => parseCloudRules("nope"), (e: Ds9Error) => e.step === "rules");
});

// The tailnet deny: Tailscale's ranges, and the subnets other devices route into the tailnet.
const DENY = "**.ts.net,100.64.0.0/10,fd7a:115c:a1e0::/48";
const STATUS = ["tailscale", "status", "--json"];
const routed = (...routes: (string[] | null)[]): [string[], FakeAnswer] =>
  [STATUS, { stdout: JSON.stringify({ Self: { PrimaryRoutes: ["198.51.100.0/24"] }, Peer: Object.fromEntries(routes.map((r, i) => [`k${i}`, r === null ? {} : { PrimaryRoutes: r }])) }) }];
// sbx policy ls: each deny entry is its own row.
const listed = (rows: [name: string, decision: string, resource: string][]): [string[], FakeAnswer] =>
  [["sbx", "policy", "ls"], { stdout: JSON.stringify({ rules: rows.map(([n, d, r]) => ({ applies_to: `sandbox:${n}`, decision: d, resources: [r] })) }) }];
const fullDeny = (name: string): [string, string, string][] => DENY.split(",").map(r => [name, "deny", r]);

test("create also denies the subnets other devices route into the tailnet, but never a default route", async () => {
  setup([routed(["192.0.2.0/24", "0.0.0.0/0", "::/0"], null, ["192.0.2.0/24", "2001:db8::/32"])]);
  await backend.create(spec({}));
  assert.deepEqual(argvs(fake).slice(1, 3), ["tailscale status --json", `sbx policy deny network --sandbox ds9-a ${DENY},192.0.2.0/24,2001:db8::/32`]);
});
test("a tailscale that can't be read adds no routes, and the ranges are still denied", async () => {
  setup([[STATUS, { code: 1, stderr: "not running" }]]);
  await backend.restore("ds9-a", { open: false, hosts: [] });
  assert.deepEqual(argvs(fake), ["tailscale status --json", `sbx policy deny network --sandbox ds9-a ${DENY}`]);
  const b = new SbxBackend(async argv => { if (argv[0] === "tailscale") throw new Error("ENOENT"); return { code: 0, stdout: "", stderr: "" }; });
  await b.restore("ds9-a", { open: false, hosts: [] });
});
test("restore fails with step restore when the deny fails, and allows nothing", async () => {
  setup([[["sbx", "policy", "deny"], { code: 1, stderr: "no" }]]);
  await assert.rejects(backend.restore("ds9-a", { open: true, hosts: ["a.io:443"] }), (e: Ds9Error) => e.step === "restore");
  assert.equal(argvs(fake).some(a => a.startsWith("sbx policy allow")), false);
});
test("closeTailnet reads the rules once and denies only what each sandbox lacks", async () => {
  setup([routed(["192.0.2.0/24"]), listed([...fullDeny("ds9-a"), ["ds9-a", "deny", "192.0.2.0/24"], ["ds9-b", "allow", "**"], ["ds9-c", "deny", "**.ts.net"], ["ds9-c", "deny", "100.64.0.0/10"]])]);
  const r = await backend.closeTailnet(["ds9-a", "ds9-b", "ds9-c"]);
  assert.deepEqual(r, { closed: ["ds9-b", "ds9-c"], failed: [] });
  assert.deepEqual(argvs(fake), [
    "tailscale status --json", "sbx policy ls --format json",
    `sbx policy deny network --sandbox ds9-b ${DENY},192.0.2.0/24`,
    "sbx policy deny network --sandbox ds9-c fd7a:115c:a1e0::/48,192.0.2.0/24",
  ]);
});
test("a dry closeTailnet says which sandboxes lack the deny and changes nothing", async () => {
  setup([listed(fullDeny("ds9-a"))]);
  assert.deepEqual(await backend.closeTailnet(["ds9-a", "ds9-b"], { dryRun: true }), { closed: ["ds9-b"], failed: [] });
  assert.equal(argvs(fake).some(a => a.startsWith("sbx policy deny")), false);
});
test("a deny that fails is one sandbox's failure, and the rest are still closed", async () => {
  setup([listed([]), [["sbx", "policy", "deny", "network", "--sandbox", "ds9-a"], { code: 1, stderr: "no such sandbox" }]]);
  const r = await backend.closeTailnet(["ds9-a", "ds9-b"]);
  assert.deepEqual(r.closed, ["ds9-b"]);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0]![0], "ds9-a");
  assert.match(r.failed[0]![1], /no such sandbox/);
});
test("closeTailnet rejects when the rules can't be read, and never reads that as no deny", async () => {
  setup([[["sbx", "policy", "ls"], { code: 1, stderr: "daemon down" }]]);
  await assert.rejects(backend.closeTailnet(["ds9-a"]), (e: Ds9Error) => e.step === "tailnet");
  setup([[["sbx", "policy", "ls"], { stdout: "not json" }]]);
  await assert.rejects(backend.closeTailnet(["ds9-a"]), (e: Ds9Error) => e.step === "tailnet");
  assert.equal(argvs(fake).some(a => a.startsWith("sbx policy deny")), false);
});
test("start denies the tailnet to a sandbox that lacks it, before starting it", async () => {
  setup([listed([])]);
  await backend.start("ds9-a");
  const a = argvs(fake);
  assert.ok(a.indexOf(`sbx policy deny network --sandbox ds9-a ${DENY}`) >= 0);
  assert.ok(a.indexOf(`sbx policy deny network --sandbox ds9-a ${DENY}`) < a.indexOf("sbx exec ds9-a -- true"));
});
test("start adds nothing to a sandbox that has the deny", async () => {
  setup([listed(fullDeny("ds9-a"))]);
  await backend.start("ds9-a");
  assert.equal(argvs(fake).some(a => a.startsWith("sbx policy deny")), false);
  assert.equal(argvs(fake).at(-1), "sbx exec ds9-a -- true");
});
test("start does not start a sandbox whose tailnet it could not close", async () => {
  setup([listed([]), [["sbx", "policy", "deny"], { code: 1, stderr: "no" }]]);
  await assert.rejects(backend.start("ds9-a"), (e: Ds9Error) => e.step === "start" && e.message.includes("ds9-a"));
  assert.equal(argvs(fake).includes("sbx exec ds9-a -- true"), false);
  setup([[["sbx", "policy", "ls"], { code: 1, stderr: "daemon down" }]]);
  await assert.rejects(backend.start("ds9-a"), (e: Ds9Error) => e.step === "start");
  assert.equal(argvs(fake).includes("sbx exec ds9-a -- true"), false);
});

// sbx keeps the agent in the sandbox's spec (`sbx ls --json`'s agent; docs/spikes.md, "Codex as a second agent", 2).
// "shell" is what sbx says of a sandbox that came back from a cloud sandbox with no agent of its own: DS9 can't tell
// which agent it runs, and refuses it as it refuses any other. A cloud sandbox DS9 makes records its agent, and comes back
// as that agent (docs/spikes.md, "Codex 2: the agent across a move").
test("list reads each sandbox's agent from sbx: none as claude, and shell or another it doesn't know as unknown", async () => {
  setup([[["sbx", "ls"], { stdout: '[{"name":"ds9-a","id":"1","status":"stopped","agent":"codex"},{"name":"ds9-b","id":"2","status":"stopped","agent":"claude"},{"name":"ds9-c","id":"3","status":"stopped","agent":"shell"},{"name":"ds9-d","id":"4","status":"stopped"},{"name":"ds9-e","id":"5","status":"stopped","agent":"gemini"}]' }]]);
  assert.deepEqual((await backend.list()).map(b => [b.name, b.agent, b.agentNamed]),
    [["ds9-a", "codex", undefined], ["ds9-b", "claude", undefined], ["ds9-c", undefined, "shell"], ["ds9-d", "claude", undefined], ["ds9-e", undefined, "gemini"]]);
});
// One that came back as "shell" from a cloud sandbox the cloud kept no agent for carries DS9's own record of it,
// written in before the move. The listing reads it, and only for "shell". The read starts a stopped sandbox, as any exec.
test("list reads DS9's own record of the agent in a sandbox sbx calls shell", async () => {
  setup([[["sbx", "ls"], { stdout: '[{"name":"ds9-c","id":"3","status":"stopped","agent":"shell"},{"name":"ds9-f","id":"6","status":"stopped","agent":"shell"},{"name":"ds9-a","id":"1","status":"stopped","agent":"codex"}]' }],
    [["sbx", "exec", "ds9-c"], { stdout: "codex\n" }], [["sbx", "exec", "ds9-f"], { code: 1, stderr: "cat: /home/agent/.ds9/agent: No such file or directory" }]]);
  assert.deepEqual((await backend.list()).map(b => [b.name, b.agent, b.agentNamed]),
    [["ds9-c", "codex", undefined], ["ds9-f", undefined, "shell"], ["ds9-a", "codex", undefined]]);
  assert.deepEqual(argvs(fake).filter(a => a.startsWith("sbx exec")), ["sbx exec ds9-c -- cat /home/agent/.ds9/agent", "sbx exec ds9-f -- cat /home/agent/.ds9/agent"]);
});
test("create gives the agent sbx recorded for the sandbox, read back after the create", async () => {
  const runner = new FakeRunner([[["sbx", "ls", "--json"], { stdout: '[{"name":"ds9-a","id":"1","status":"running","agent":"codex"}]' }]]);
  const box = await new SbxBackend(runner.run).create(spec({ agent: "codex", base: "codex" }));
  assert.equal(box.agent, "codex");
  assert.equal(runner.calls[0]!.argv.at(-1), "codex");
  // A base from a folder or a kit reference may be another agent's: sbx's record wins.
  const other = new FakeRunner([[["sbx", "ls", "--json"], { stdout: '[{"name":"ds9-a","id":"1","status":"running","agent":"claude"}]' }]]);
  assert.equal((await new SbxBackend(other.run).create(spec({ agent: "codex", base: "./my-kit" }))).agent, "claude");
  const unknown = new FakeRunner([[["sbx", "ls", "--json"], { stdout: '[{"name":"ds9-a","id":"1","status":"running","agent":"gemini"}]' }]]);
  const u = await new SbxBackend(unknown.run).create(spec({ agent: "codex", base: "./my-kit" }));
  assert.deepEqual([u.agent, u.agentNamed], [undefined, "gemini"]);
  // When sbx can't say, the create still stands, with the agent it was asked for.
  const silent = new FakeRunner([[["sbx", "ls", "--json"], { code: 1, stderr: "daemon busy" }]]);
  assert.equal((await new SbxBackend(silent.run).create(spec({ agent: "codex", base: "codex" }))).agent, "codex");
});
