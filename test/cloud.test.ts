import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { CloudBackend, pickSecret } from "../src/cloud/backend.ts";
import type { CloudCreate, CloudSandbox } from "../src/cloud/api.ts";
import { Ds9Error } from "../src/errors.ts";
import type { CreateSpec } from "../src/types.ts";
import { FakeCloudApi, FakeRunner } from "./fakes.ts";
import { createDs9 } from "../src/index.ts";
import { asSandboxGone, asTemplateGone, attachedOf, bundledKit, claudeKit, createInput, effectiveMode, isoTime, launchOptions, secretRow, serverMessage } from "../src/cloud/sdk.ts";
import { isSandboxGone, isTemplateGone, SandboxGone, TemplateGone } from "../src/errors.ts";

const spec = (over: Partial<CreateSpec>): CreateSpec => ({
  name: "ds9-a", agent: "claude", base: "claude", kits: [], cpus: 4, memoryGb: 8, ttlMs: 28_800_000, onTimeout: "stop", arch: "arm64",
  secrets: [], network: "open", allow: [], labels: {}, ...over,
});
const sb = (name: string, status: string): CloudSandbox => ({ id: `sandboxes/${name}`, displayName: name, status });

let api: FakeCloudApi;
let backend: CloudBackend;
beforeEach(() => {
  api = new FakeCloudApi();
  api.sandboxes = [sb("ds9-a", "running")];
  backend = new CloudBackend(api);
});

test("create launches the named kit as arm64 with a time limit, open by rule", async () => {
  api.sandboxes = [];
  const box = await backend.create(spec({ cpus: 2, memoryGb: 4, ttlMs: 28_800_000, labels: { purpose: "tests" } }));
  assert.deepEqual(api.calls[0], ["create", { displayName: "ds9-a", kit: "claude", cpus: 2, memoryMib: 4096, timeoutMs: 28_800_000, onTimeout: "stop", arch: "arm64", secretIds: [], labels: { purpose: "tests", ds9: "1", "ds9-agent": "claude" }, agent: "claude", withKit: "claude", open: true }]);
  assert.equal(box.where, "cloud"); assert.equal(box.name, "ds9-a"); assert.equal(box.network, "open");
  assert.equal(api.calls.some(c => c[0] === "list" || c[0] === "secrets"), false);
});
test("a restricted create sends its hosts, even none", async () => {
  await backend.create(spec({ network: "restricted" })); assert.deepEqual((api.calls[0][1] as CloudCreate).allowNetworks, []);
  await backend.create(spec({ name: "ds9-b", network: "restricted", allow: ["x.io:443"] }));
  assert.deepEqual((api.calls[1][1] as CloudCreate).allowNetworks, ["x.io:443"]);
});
test("base picks kit, image or imageRef", async () => {
  await backend.create(spec({ name: "ds9-b", base: "images/tmpl_1" })); await backend.create(spec({ name: "ds9-c", base: "docker.io/x/y:1" }));
  const first = api.calls[0][1] as CloudCreate; const second = api.calls[1][1] as CloudCreate;
  assert.equal(first.image, "images/tmpl_1"); assert.equal("kit" in first, false); assert.equal("imageRef" in first, false);
  assert.equal(second.imageRef, "docker.io/x/y:1"); assert.equal("kit" in second, false); assert.equal("image" in second, false);
});
test("kits are refused with the command that builds them", async () => {
  await assert.rejects(backend.create(spec({ kits: ["./k"] })), (e: Ds9Error) => e.step === "create" && /can't build kits/.test(e.message) && /ds9 kit build --push --agent claude,/.test(e.message));
  await assert.rejects(backend.create(spec({ agent: "codex", base: "codex", kits: ["./k"] })), /ds9 kit build --push --agent codex,/);
  assert.equal(api.calls.length, 0);
});
test("secrets resolve by display name, and a missing one stops the create", async () => {
  api.secretList = [{ id: "secrets/s1", displayName: "github" }];
  await backend.create(spec({ secrets: ["github"] })); assert.deepEqual((api.calls.at(-1)![1] as CloudCreate).secretIds, ["secrets/s1"]);
  const before = api.calls.length;
  await assert.rejects(backend.create(spec({ name: "ds9-b", secrets: ["nope"] })), (e: Ds9Error) => e.step === "create" && /nope/.test(e.message));
  assert.deepEqual(api.calls.slice(before).map(c => c[0]), ["secrets"]);
});
test("a secret is found by its service type when no display name matches", async () => {
  api.secretList = [{ id: "secrets/s0", displayName: "docker" }, { id: "secrets/s1", displayName: "docker-sbx:github", serviceType: "github" }];
  await backend.create(spec({ secrets: ["github"] }));
  assert.deepEqual((api.calls.at(-1)![1] as CloudCreate).secretIds, ["secrets/s1"]);
});
test("a display name wins over another secret's service type", async () => {
  api.secretList = [{ id: "secrets/s1", displayName: "docker-sbx:github", serviceType: "github" }, { id: "secrets/s2", displayName: "github", serviceType: "other" }];
  await backend.create(spec({ secrets: ["github"] }));
  assert.deepEqual((api.calls.at(-1)![1] as CloudCreate).secretIds, ["secrets/s2"]);
});
test("two secrets for one service are refused with both names", async () => {
  api.secretList = [{ id: "secrets/s1", displayName: "docker-sbx:github", serviceType: "github" }, { id: "secrets/s2", displayName: "work", serviceType: "github" }];
  await assert.rejects(backend.create(spec({ secrets: ["github"] })), (e: Ds9Error) => e.step === "create" &&
    e.message === "2 secrets in the Docker account are for github: docker-sbx:github, work. Give one by its name.");
  assert.equal(api.calls.some(c => c[0] === "create"), false);
  await backend.create(spec({ secrets: ["work"] }));
  assert.deepEqual((api.calls.at(-1)![1] as CloudCreate).secretIds, ["secrets/s2"]);
});
test("no secret for github gives the command that stores one, and any other name the plain text", async () => {
  api.secretList = [{ id: "secrets/s0", displayName: "docker" }];
  await assert.rejects(backend.create(spec({ secrets: ["github"] })), (e: Ds9Error) => e.step === "create" &&
    e.message === "no secret named github in the Docker account. Store one: gh auth token | sbx --cloud secret set github");
  await assert.rejects(backend.create(spec({ secrets: ["nope"] })), (e: Ds9Error) => e.step === "create" &&
    e.message === "no secret named nope in the Docker account");
  assert.equal(api.calls.some(c => c[0] === "create"), false);
});
test("pickSecret gives the id and the display name of the one it matched", () => {
  const known = [{ id: "secrets/s0", displayName: "docker" }, { id: "secrets/s1", displayName: "docker-sbx:github", serviceType: "github" }];
  assert.deepEqual(pickSecret(known, "github"), { id: "secrets/s1", displayName: "docker-sbx:github" });
  assert.deepEqual(pickSecret(known, "docker"), { id: "secrets/s0", displayName: "docker" });
});
test("secretNames gives the service types and display names of the stored secrets, each once", async () => {
  assert.deepEqual(await backend.secretNames(), []);
  api.secretList = [
    { id: "secrets/s0", displayName: "docker" }, { id: "secrets/s1", displayName: "docker-sbx:github", serviceType: "github" },
    { id: "secrets/s2", displayName: "github", serviceType: "github" },
  ];
  assert.deepEqual(await backend.secretNames(), ["docker", "docker-sbx:github", "github"]);
  api.fail.secrets = new Error("401 unauthorized");
  await assert.rejects(backend.secretNames(), (e: Ds9Error) => e instanceof Ds9Error && e.step === "secrets" && /401 unauthorized/.test(e.message));
});
test("an API failure in create is a Ds9Error with step create", async () => {
  api.fail.create = new Error("NOT_ENTITLED");
  await assert.rejects(backend.create(spec({})), (e: Ds9Error) => e instanceof Ds9Error && e.step === "create" && /NOT_ENTITLED/.test(e.message));
});
test("a sandbox that doesn't start is removed", async () => {
  api.sandboxes = []; api.fail.waitRunning = new Error("FAILED");
  await assert.rejects(backend.create(spec({})), (e: Ds9Error) => e.step === "create" && /was created but didn't start: FAILED/.test(e.message) && e.leftBehind.length === 0);
  assert.deepEqual(api.sandboxes, []);
});
test("a sandbox that doesn't start and can't be removed is named", async () => {
  api.sandboxes = []; api.fail.waitRunning = new Error("FAILED"); api.fail.remove = new Error("503");
  await assert.rejects(backend.create(spec({})), (e: Ds9Error) => e.step === "create" && /didn't start: FAILED/.test(e.message) && e.leftBehind.length === 1 && e.leftBehind[0] === "cloud sandbox ds9-a");
});
test("an open create that comes back deny-all is reported as restricted", async () => {
  api.defaultMode = "denyAll"; assert.equal((await backend.create(spec({ name: "ds9-b" }))).network, "restricted");
});
test("a failed mode read leaves network out", async () => {
  api.fail.networkMode = new Error("nope"); const box = await backend.create(spec({ name: "ds9-b" }));
  assert.equal("network" in box, false);
});
test("list keeps ds9- names and reads each running one's mode", async () => {
  api.sandboxes = [sb("ds9-a", "running"), sb("ds9-b", "stopped"), sb("other", "running")]; api.modes = { "sandboxes/ds9-a": "denyAll" };
  assert.deepEqual((await backend.list()).map(b => [b.name, b.status, b.network]), [["ds9-a", "running", "restricted"], ["ds9-b", "stopped", undefined]]);
});
test("a name is the display name; none and two are errors", async () => {
  api.sandboxes = [sb("ds9-a", "running"), sb("ds9-a", "running")];
  await assert.rejects(backend.stop("ds9-a"), /two cloud sandboxes are named ds9-a/); await assert.rejects(backend.stop("ds9-z"), /no cloud sandbox named ds9-z/);
});
test("exec returns the exit code and wraps a thrown error", async () => {
  api.runAnswer = { exitCode: 1, stdout: "", stderr: "bad" };
  assert.equal((await backend.exec("ds9-a", ["false"], { cwd: "/w" })).exitCode, 1);
  assert.deepEqual(api.calls.at(-1), ["run", "sandboxes/ds9-a", ["false"], { cwd: "/w" }]);
  api.fail.run = new Error("gone"); await assert.rejects(backend.exec("ds9-a", ["x"]), (e: Ds9Error) => e.step === "exec" && /gone/.test(e.message));
});
test("stop, start, renew and remove address the sandbox by id", async () => {
  await backend.stop("ds9-a"); await backend.start("ds9-a"); await backend.renew("ds9-a", 5000); await backend.remove("ds9-a");
  assert.deepEqual(api.calls.filter(c => c[0] !== "list"), [["stop", "sandboxes/ds9-a"], ["start", "sandboxes/ds9-a"], ["renew", "sandboxes/ds9-a", 5000], ["remove", "sandboxes/ds9-a"]]);
});
test("networkLog splits and merges the entries", async () => {
  api.log = [{ resource: "example.org", decision: "blocked", count: 8, reason: "deny" }, { resource: "example.com:443", decision: "allowed", count: 1 }, { resource: "example.com", decision: "allowed", count: 2 }];
  assert.deepEqual(await backend.networkLog("ds9-a"), { reached: [{ host: "example.com:443", count: 3 }], blocked: [{ host: "example.org", count: 8, reason: "deny" }] });
});
test("allow through the CLI hook sends the hosts already in force with the new ones", async () => {
  const seen: unknown[] = []; const b = new CloudBackend(api, { cliAllow: async (n, h) => { seen.push([n, h]); } });
  api.allowedHosts = ["api.anthropic.com:443", "example.com:443"];
  await b.allow("ds9-a", ["pypi.org:443", "example.com:443"]);
  assert.deepEqual(seen, [["ds9-a", ["api.anthropic.com:443", "example.com:443", "pypi.org:443"]]]); assert.equal(api.calls.some(c => c[0] === "stop"), false);
});
test("when the rules can't be read, sbx owns them: the hook gets the new hosts only, and the restart route is refused", async () => {
  const seen: unknown[] = []; const b = new CloudBackend(api, { cliAllow: async (_n, h) => { seen.push(h); } });
  api.allowedHosts = undefined;
  await b.allow("ds9-a", ["pypi.org:443"]); assert.deepEqual(seen, [["pypi.org:443"]]);
  await assert.rejects(backend.allow("ds9-a", ["pypi.org:443"], { restart: true }), /only sbx can change them/);
});
test("an unreadable rule list changes nothing", async () => {
  const seen: unknown[] = []; const b = new CloudBackend(api, { cliAllow: async (_n, h) => { seen.push(h); } });
  api.fail.allowed = new Error("503");
  await assert.rejects(b.allow("ds9-a", ["pypi.org:443"]), (e: Ds9Error) => e.step === "allow" && /can't read ds9-a's network rules \(503\), so nothing was changed/.test(e.message));
  assert.deepEqual(seen, []);
});
test("an unreadable rule list changes nothing on the restart route either", async () => {
  api.fail.allowed = new Error("503");
  await assert.rejects(backend.allow("ds9-a", ["pypi.org:443"], { restart: true }), (e: Ds9Error) => e.step === "allow" && /can't read ds9-a's network rules \(503\), so nothing was changed/.test(e.message));
  assert.equal(api.calls.some(c => ["setPolicyHosts", "stop", "start"].includes(c[0])), false);
});
// Measured on 2026-12-03: a sandbox made with --secret ds9-claude reads back effectiveFeatures.storedSecrets so, and its
// claude kit's kitLock names the anthropic credential service; one made with no secret has neither.
const CLAUDE_KIT_LOCK = { kits: [{ name: "claude", ref: "claude", surface: { credentialServices: ["anthropic"], installAllow: ["api.anthropic.com:443"] } }] };
test("attachedOf reads a sandbox's attached secrets and its kits' credential services, and none when there are none", () => {
  const measured = { name: "sandboxes/sbx_b", effectiveFeatures: { lifecycle: {}, storedSecrets: { secrets: [{ secret: "secrets/28bf", secretUid: "28bf", serviceType: "anthropic", type: "oauthRefresh" }] }, timeouts: {} }, kitLock: CLAUDE_KIT_LOCK };
  assert.deepEqual(attachedOf(measured), { secrets: [{ id: "secrets/28bf", serviceType: "anthropic" }], kitServices: ["anthropic"] });
  assert.deepEqual(attachedOf({ effectiveFeatures: { lifecycle: {}, timeouts: {} }, kitLock: { kits: [{ name: "claude", surface: { installAllow: [] } }] } }), { secrets: [], kitServices: [] });
  assert.deepEqual(attachedOf({ effectiveFeatures: {} }), { secrets: [], kitServices: [] });
});
// A change to the API's shape must not read as "nothing attached": that would let a foreign sign-in through unchecked.
test("attachedOf throws when the sandbox has no effective features or a storedSecrets it can't read, and keeps rows it can't name", () => {
  assert.throws(() => attachedOf(undefined), /effective features/);
  assert.throws(() => attachedOf({ name: "sandboxes/sbx_b" }), /effective features/);
  assert.throws(() => attachedOf({ effectiveFeatures: { storedSecrets: {} } }), /attached secrets/);
  assert.throws(() => attachedOf({ effectiveFeatures: { storedSecrets: { secrets: "secrets/x" } } }), /attached secrets/);
  // A row with no usable id is kept, with no id: the check counts it as maybe a Claude sign-in.
  assert.deepEqual(attachedOf({ effectiveFeatures: { storedSecrets: { secrets: [{ secret: "secrets/g" }, { serviceType: "x" }, { secret: "secrets/e", serviceType: "" }, { secret: "", serviceType: "anthropic" }, null] } } }).secrets,
    [{ id: "secrets/g" }, { serviceType: "x" }, { id: "secrets/e" }, { serviceType: "anthropic" }, {}]);
});

test("secretRow keeps a secret's service type, and leaves it out when it is missing or empty", () => {
  assert.deepEqual(secretRow({ name: "secrets/s1", displayName: "docker-sbx:github", serviceType: "github" }), { id: "secrets/s1", displayName: "docker-sbx:github", serviceType: "github" });
  assert.deepEqual(secretRow({ name: "secrets/s0", displayName: "docker" }), { id: "secrets/s0", displayName: "docker" });
  assert.deepEqual(secretRow({ name: "secrets/s2", serviceType: "" }), { id: "secrets/s2", displayName: "" });
  // The time its material last changed, in each form the SDK may give a protobuf Timestamp.
  assert.equal(secretRow({ name: "s", updatedAt: "2026-12-03T14:51:09.446Z" }).updatedAt, "2026-12-03T14:51:09.446Z");
  assert.equal(secretRow({ name: "s", updatedAt: new Date("2026-12-03T14:51:09.446Z") }).updatedAt, "2026-12-03T14:51:09.446Z");
  assert.equal(secretRow({ name: "s", updatedAt: { seconds: "5", nanos: 1 } }).updatedAt, '{"seconds":"5","nanos":1}');
  assert.equal("updatedAt" in secretRow({ name: "s", updatedAt: "" }), false);
});
test("isoTime writes a Date as ISO text and anything else as a string", () => {
  assert.equal(isoTime(new Date("2026-11-27T15:00:00Z")), "2026-11-27T15:00:00.000Z");
  assert.equal(isoTime("2026-11-27T15:00:00Z"), "2026-11-27T15:00:00Z");
});
test("allow without the hook needs restart, then edits the policy and restarts", async () => {
  await assert.rejects(backend.allow("ds9-a", ["pypi.org:443"]), (e: Ds9Error) => e.step === "allow" && /restart/.test(e.message));
  api.policy = { policyId: "pol_1", hosts: ["example.com:443"] };
  await backend.allow("ds9-a", ["pypi.org:443"], { restart: true });
  assert.deepEqual(api.calls.slice(-3).map(c => c[0]), ["setPolicyHosts", "stop", "start"]);
  assert.deepEqual(api.calls.at(-3)!.slice(1), ["pol_1", ["example.com:443", "pypi.org:443"]]);
});
test("restart takes the restart route even when the sbx route is there", async () => {
  const seen: unknown[] = []; const b = new CloudBackend(api, { cliAllow: async (n, h) => { seen.push([n, h]); } });
  api.policy = { policyId: "pol_1", hosts: ["example.com:443"] };
  await b.allow("ds9-a", ["pypi.org:443"], { restart: true });
  assert.deepEqual(seen, []);
  assert.deepEqual(api.calls.filter(c => c[0] !== "list"), [
    ["allowed", "sandboxes/ds9-a"], ["sandboxPolicy", "sandboxes/ds9-a"],
    ["setPolicyHosts", "pol_1", ["example.com:443", "pypi.org:443"]], ["stop", "sandboxes/ds9-a"], ["start", "sandboxes/ds9-a"],
  ]);
});
test("allow with no hosts calls neither sbx nor the API", async () => {
  const seen: unknown[] = []; const b = new CloudBackend(api, { cliAllow: async (n, h) => { seen.push([n, h]); } });
  await b.allow("ds9-a", []); await backend.allow("ds9-a", [], { restart: true });
  assert.deepEqual(seen, []); assert.deepEqual(api.calls, []);
});
test("create sends open for an open sandbox and the hosts for a restricted one", async () => {
  await backend.create(spec({ network: "open" })); assert.equal((api.calls.at(-1)![1] as CloudCreate).open, true);
  assert.equal("allowNetworks" in (api.calls.at(-1)![1] as CloudCreate), false);
  await backend.create(spec({ name: "ds9-b", network: "restricted", allow: ["a.io:443"] }));
  const sent = api.calls.findLast(c => c[0] === "create")![1] as CloudCreate; assert.equal("open" in sent, false); assert.deepEqual(sent.allowNetworks, ["a.io:443"]);
});
test("allow on a sandbox with no policy of its own says why", async () => { api.policy = undefined; await assert.rejects(backend.allow("ds9-a", ["x.io:443"], { restart: true }), /no rules of its own/); });

test("launchOptions sends no storage block without secrets, because the cloud refuses an empty list", () => {
  const input: CloudCreate = { displayName: "ds9-a", kit: "claude", cpus: 2, memoryMib: 4096, timeoutMs: 1000, onTimeout: "stop", arch: "arm64", secretIds: [], labels: {} };
  assert.equal("storage" in launchOptions(input), false);
  assert.deepEqual(launchOptions({ ...input, secretIds: ["secrets/s1"] }).storage, { secrets: ["secrets/s1"] });
});
test("claudeKit is the bundled claude kit as kits.launch sends it", () => {
  const kit = claudeKit();
  assert.deepEqual(kit.artifact?.ref, { ref: "claude", kind: "sandbox" });
  const inline = kit.artifact?.inline;
  assert.ok(inline instanceof Uint8Array && inline.length > 0);
  assert.equal((JSON.parse(new TextDecoder().decode(inline)) as { manifest: { name: string } }).manifest.name, "claude");
  assert.equal(claudeKit(), kit);
});
test("a create from a cloud template sends the claude kit inline with the image, and no size", () => {
  const base: CloudCreate = { displayName: "ds9-a", cpus: 2, memoryMib: 4096, timeoutMs: 1000, onTimeout: "stop", arch: "arm64", secretIds: [], labels: { ds9: "1" }, open: true };
  const sent = createInput({ ...base, image: "images/tmpl_x" }) as Record<string, unknown>;
  const opts = launchOptions(base);
  assert.equal(sent.image, "images/tmpl_x");
  assert.deepEqual(sent.kits, [claudeKit()]);
  assert.equal("resources" in sent, false); // the API refuses cpus with a template: the template carries its own shape
  assert.equal("imageRef" in sent, false);
  assert.deepEqual(sent.platform, opts.platform); assert.deepEqual(sent.lifecycle, opts.lifecycle);
  assert.deepEqual(sent.labels, opts.labels); assert.deepEqual(sent.network, opts.network);
  assert.equal(sent.displayName, "ds9-a");
  assert.deepEqual((createInput({ ...base, image: "images/tmpl_x", secretIds: ["secrets/s1"] }) as Record<string, unknown>).storage, { secrets: ["secrets/s1"] });
});
test("a create from a public image sends no kit", () => {
  const base: CloudCreate = { displayName: "ds9-a", cpus: 2, memoryMib: 4096, timeoutMs: 1000, onTimeout: "stop", arch: "arm64", secretIds: [], labels: {} };
  const sent = createInput({ ...base, imageRef: "docker.io/x/y:1" }) as Record<string, unknown>;
  assert.equal(sent.imageRef, "docker.io/x/y:1");
  assert.equal("kits" in sent, false); assert.equal("image" in sent, false);
  assert.deepEqual(sent.resources, { cpus: 2, memoryMib: 4096 });
});
test("an open cloud sandbox asks for every host by rule", () => {
  const input: CloudCreate = { displayName: "ds9-a", kit: "claude", cpus: 2, memoryMib: 4096, timeoutMs: 1000, onTimeout: "stop", arch: "arm64", secretIds: [], labels: {} };
  assert.deepEqual(launchOptions({ ...input, open: true }).network, { policies: [{ mode: "denyAll", allowNetworks: ["**"] }] });
  assert.equal("network" in launchOptions(input), false);
});

test("effectiveMode calls a sandbox open when a ** rule is among the allowed networks, whatever its mode says", () => {
  const rule = (network: string) => ({ network });
  const mode = (allowNetworks?: { network: string }[]): string => effectiveMode({ mode: "denyAll", ...(allowNetworks === undefined ? {} : { allowNetworks }) });
  assert.equal(mode([rule("**"), rule("claude.com:443")]), "allowAll");
  assert.equal(mode([rule("claude.com:443"), rule("example.com:443")]), "denyAll");
  assert.equal(mode(), "denyAll");
  assert.equal(effectiveMode(undefined), "undefined");
});
test("spawn finds the sandbox by name and starts the process without waiting", async () => {
  await backend.spawn("ds9-a", ["sleep", "9"], { cwd: "/w" });
  assert.deepEqual(api.calls, [["list"], ["spawn", "sandboxes/ds9-a", ["sleep", "9"], { cwd: "/w" }]]);
  api.calls.length = 0; await backend.spawn("ds9-a", ["sleep", "9"], { label: "ds9-run1" });
  assert.deepEqual(api.calls, [["spawn", "sandboxes/ds9-a", ["sleep", "9"], { label: "ds9-run1" }]]); // the id is known now
  api.fail.spawn = new Error("gone"); await assert.rejects(backend.spawn("ds9-a", ["x"]), (e: Ds9Error) => e.step === "start" && /gone/.test(e.message));
});

test("serverMessage gives the server's words, else the error's own message", () => {
  const sdk = { message: "failedPrecondition", decoded: { raw: { code: "failedPrecondition", message: "timeout must not exceed 86400 seconds" } } };
  assert.equal(serverMessage(sdk), "timeout must not exceed 86400 seconds");
  assert.equal(serverMessage(new Error("plain")), "plain");
  assert.equal(serverMessage({ message: "failedPrecondition", decoded: { raw: { message: "" } } }), "failedPrecondition");
  assert.equal(serverMessage("text"), "text");
});

test("cloud rules come from the API, and from sbx when the API can't read them", async () => {
  api.allowedHosts = ["**", "a.io:443"];
  assert.deepEqual(await backend.rules("ds9-a"), { open: true, hosts: ["a.io:443"] });
  api.allowedHosts = ["b.io:443", "a.io:443", "a.io:443"];
  assert.deepEqual(await backend.rules("ds9-a"), { open: false, hosts: ["a.io:443", "b.io:443"] });
  api.allowedHosts = undefined;
  const viaSbx = new CloudBackend(api, { cliRules: async n => ({ open: false, hosts: [n] }) });
  assert.deepEqual(await viaSbx.rules("ds9-a"), { open: false, hosts: ["ds9-a"] });
  assert.equal(await backend.rules("ds9-a"), undefined);
});
test("cloud rules fail with step rules when the API errors", async () => {
  api.fail.allowed = new Error("503");
  await assert.rejects(backend.rules("ds9-a"), (e: Ds9Error) => e.step === "rules");
});
test("cloud restore sends the hosts in force with the new ones, once", async () => {
  const seen: unknown[] = []; const b = new CloudBackend(api, { cliAllow: async (n, h) => { seen.push([n, h]); } });
  api.allowedHosts = ["k.io:443"];
  await b.restore("ds9-a", { open: false, hosts: ["a.io:443"] });
  assert.deepEqual(seen, [["ds9-a", ["k.io:443", "a.io:443"]]]);
  await b.restore("ds9-a", { open: true, hosts: [] });
  assert.deepEqual(seen[1], ["ds9-a", ["k.io:443", "**"]]);
});
test("cloud restore with nothing to send makes no call", async () => {
  const seen: unknown[] = []; const b = new CloudBackend(api, { cliAllow: async (n, h) => { seen.push([n, h]); } });
  api.allowedHosts = ["k.io:443"];
  await b.restore("ds9-a", { open: false, hosts: [] });
  assert.deepEqual(seen, []);
});
// What sbx 0.55 prints for any change to one cloud sandbox's rules once the account's network policy is in Docker governance
// (docs/spikes.md, "Cloud network rules under Docker governance").
const GOVERNED = new Ds9Error("allow", "sbx --cloud exited 1: error: this account's network policy is in Docker governance, where a sandbox's own rules are set when it is created\n  try: sbx --cloud create --help");
const refusedBySbx = (seen: unknown[] = []) => new CloudBackend(api, { cliAllow: async (n, h) => { seen.push([n, h]); throw GOVERNED; } });

test("under Docker governance, cloud restore edits the sandbox's own policy, restarts it, and says so", async () => {
  const seen: unknown[] = []; const b = refusedBySbx(seen);
  api.allowedHosts = ["k.io:443"]; api.policy = { policyId: "pol_1", hosts: ["k.io:443"] };
  assert.deepEqual(await b.restore("ds9-a", { open: false, hosts: ["a.io:443"] }), { restarted: true });
  assert.equal(seen.length, 1); // sbx was asked first
  assert.deepEqual(api.calls.filter(c => !["list", "allowed"].includes(c[0])), [
    ["sandboxPolicy", "sandboxes/ds9-a"], ["setPolicyHosts", "pol_1", ["k.io:443", "a.io:443"]], ["stop", "sandboxes/ds9-a"], ["start", "sandboxes/ds9-a"],
  ]);
  api.calls.length = 0;
  await b.restore("ds9-a", { open: true, hosts: [] });
  assert.deepEqual(api.calls.find(c => c[0] === "setPolicyHosts"), ["setPolicyHosts", "pol_1", ["k.io:443", "**"]]);
});
test("cloud restore through sbx restarts nothing and says nothing", async () => {
  const b = new CloudBackend(api, { cliAllow: async () => {} });
  api.allowedHosts = ["k.io:443"];
  assert.equal(await b.restore("ds9-a", { open: true, hosts: [] }), undefined);
  assert.equal(api.calls.some(c => ["stop", "start", "setPolicyHosts"].includes(c[0])), false);
});
test("under Docker governance, cloud restore on a sandbox with no policy of its own says why and changes nothing", async () => {
  const b = refusedBySbx(); api.policy = undefined;
  await assert.rejects(b.restore("ds9-a", { open: true, hosts: [] }), (e: Ds9Error) => e.step === "restore" && /no rules of its own/.test(e.message));
  assert.equal(api.calls.some(c => ["stop", "start", "setPolicyHosts"].includes(c[0])), false);
});
test("an sbx failure that is not the governance refusal still fails restore and allow, and the API is not touched", async () => {
  const b = new CloudBackend(api, { cliAllow: async () => { throw new Ds9Error("allow", "sbx --cloud exited 1: error: 503"); } });
  api.policy = { policyId: "pol_1", hosts: [] };
  await assert.rejects(b.restore("ds9-a", { open: true, hosts: [] }), /503/);
  await assert.rejects(b.allow("ds9-a", ["a.io:443"]), /503/);
  assert.equal(api.calls.some(c => ["sandboxPolicy", "setPolicyHosts", "stop", "start"].includes(c[0])), false);
});
test("under Docker governance, allow edits the sandbox's own policy and waits, without a restart, until the hosts are in force", async () => {
  const waits: number[] = [];
  let reads = 0;
  const b = new CloudBackend(api, {
    cliAllow: async () => { throw GOVERNED; },
    sleep: async ms => { waits.push(ms); },
  });
  api.policy = { policyId: "pol_1", hosts: ["example.com:443"] };
  // The rules in force: the old ones for the first reads after the edit, then the new ones.
  api.allowed = async id => { api.calls.push(["allowed", id]); reads++; return reads < 4 ? ["example.com:443"] : ["example.com:443", "pypi.org:443"]; };
  await b.allow("ds9-a", ["pypi.org:443"]);
  assert.deepEqual(api.calls.filter(c => !["list", "allowed"].includes(c[0])), [["sandboxPolicy", "sandboxes/ds9-a"], ["setPolicyHosts", "pol_1", ["example.com:443", "pypi.org:443"]]]);
  assert.equal(api.calls.some(c => c[0] === "stop" || c[0] === "start"), false);
  assert.equal(reads, 4); // one before the edit, then until the new host showed
  assert.deepEqual(waits, [10_000, 10_000]);
});
test("under Docker governance, an allow the cloud has not put in force in time says so, and how to apply it now", async () => {
  let waited = 0;
  // The clock moves with the waits only; the reads take no time.
  const b = new CloudBackend(api, { cliAllow: async () => { throw GOVERNED; }, sleep: async ms => { waited += ms; }, now: () => waited });
  api.policy = { policyId: "pol_1", hosts: ["example.com:443"] }; api.allowedHosts = ["example.com:443"];
  await assert.rejects(b.allow("ds9-a", ["pypi.org:443"]), (e: Ds9Error) => e.step === "allow" &&
    /added pypi\.org:443 to ds9-a's rules, but the cloud had not put them in force after 8 minutes/.test(e.message) &&
    /ds9 net allow ds9-a pypi\.org:443 --cloud --restart/.test(e.message));
  assert.equal(waited, 8 * 60_000);
  assert.equal(api.calls.some(c => c[0] === "stop"), false);
});
test("under Docker governance, the 8 minutes count the reads too, and a read that fails keeps the wait going and is named at the end", async () => {
  let clock = 0;
  let reads = 0;
  const b = new CloudBackend(api, { cliAllow: async () => { throw GOVERNED; }, sleep: async ms => { clock += ms; }, now: () => clock });
  api.policy = { policyId: "pol_1", hosts: ["example.com:443"] };
  // Each read takes a minute; after the first, every one fails.
  api.allowed = async () => { clock += 60_000; reads++; if (reads > 1) throw new Error("503 from the API"); return ["example.com:443"]; };
  await assert.rejects(b.allow("ds9-a", ["pypi.org:443"]), (e: Ds9Error) => e.step === "allow" &&
    /added pypi\.org:443 to ds9-a's rules, but the cloud had not put them in force after 8 minutes \(reading its rules failed: 503 from the API\)/.test(e.message));
  assert.ok(clock >= 8 * 60_000 && clock < 9 * 60_000 + 10_000, `waited ${clock} ms`);
});
test("under Docker governance, allow says once that it waits, and the signal stops the wait with the hosts kept", async () => {
  const controller = new AbortController();
  const told: string[] = [];
  let sleeps = 0;
  const b = new CloudBackend(api, {
    cliAllow: async () => { throw GOVERNED; },
    sleep: async (_ms, signal) => { sleeps++; if (sleeps === 2) controller.abort(); assert.equal(signal, controller.signal); },
  });
  api.policy = { policyId: "pol_1", hosts: ["example.com:443"] }; api.allowedHosts = ["example.com:443"];
  await assert.rejects(b.allow("ds9-a", ["pypi.org:443"], { signal: controller.signal, waiting: t => told.push(t) }), (e: Ds9Error) =>
    e.step === "allow" && /^stopped waiting: added pypi\.org:443 to ds9-a's rules/.test(e.message) && /--cloud --restart/.test(e.message));
  assert.equal(told.length, 1);
  assert.match(told[0]!, /Waiting for the cloud to put them in force.*Ctrl-C stops the wait, not the change/);
  assert.equal(sleeps, 2);
  assert.ok(api.calls.some(c => c[0] === "setPolicyHosts"));
});
test("the default wait ends early, with its timer cleared, when the signal fires", async () => {
  const controller = new AbortController();
  const b = new CloudBackend(api, { cliAllow: async () => { throw GOVERNED; } });
  api.policy = { policyId: "pol_1", hosts: [] }; api.allowedHosts = [];
  const started = Date.now();
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(b.allow("ds9-a", ["pypi.org:443"], { signal: controller.signal }), /stopped waiting/);
  assert.ok(Date.now() - started < 5_000);
});
test("under Docker governance, a restore whose restart fails after the policy edit fails as restore", async () => {
  const b = refusedBySbx();
  api.policy = { policyId: "pol_1", hosts: [] };
  api.fail.start = new Error("start refused");
  await assert.rejects(b.restore("ds9-a", { open: false, hosts: ["a.io:443"] }), (e: Ds9Error) => e.step === "restore" && /start refused/.test(e.message));
  assert.deepEqual(api.calls.find(c => c[0] === "setPolicyHosts"), ["setPolicyHosts", "pol_1", ["a.io:443"]]);
});
test("under Docker governance, allow on a sandbox with no policy of its own says why", async () => {
  const b = refusedBySbx(); api.policy = undefined;
  await assert.rejects(b.allow("ds9-a", ["x.io:443"]), (e: Ds9Error) => e.step === "allow" && /no rules of its own/.test(e.message));
});

test("cloud restore without sbx is refused", async () => {
  await assert.rejects(backend.restore("ds9-a", { open: false, hosts: ["a.io:443"] }), (e: Ds9Error) => e.step === "restore" && /needs sbx/.test(e.message));
});

test("input goes to sbx through cliExec, with the name, argv, cwd, timeout and input, and not to the API", async () => {
  const seen: unknown[] = [];
  const b = new CloudBackend(api, { cliExec: async (n, argv, o) => { seen.push([n, argv, o]); return { exitCode: 0, stdout: "ok", stderr: "" }; } });
  assert.deepEqual(await b.exec("ds9-a", ["cat"], { cwd: "/", timeoutMs: 5000, input: "key" }), { exitCode: 0, stdout: "ok", stderr: "" });
  assert.deepEqual(seen, [["ds9-a", ["cat"], { cwd: "/", timeoutMs: 5000, input: "key" }]]);
  assert.equal(api.calls.some(c => c[0] === "run"), false);
});
test("input without cliExec, or with env, is refused and nothing is run", async () => {
  await assert.rejects(backend.exec("ds9-a", ["cat"], { input: "key" }), (e: Ds9Error) => e.step === "exec" && e.message === "passing input to a cloud sandbox needs sbx");
  const b = new CloudBackend(api, { cliExec: async () => { throw new Error("not to be called"); } });
  await assert.rejects(b.exec("ds9-a", ["cat"], { input: "key", env: { A: "b" } }), (e: Ds9Error) => e.step === "exec" && e.message === "a cloud exec can't take both input and env");
  assert.equal(api.calls.some(c => c[0] === "run"), false);
});
test("an exec without input still goes to the API", async () => {
  const b = new CloudBackend(api, { cliExec: async () => { throw new Error("not to be called"); } });
  await b.exec("ds9-a", ["ls"], { cwd: "/w" });
  assert.deepEqual(api.calls.find(c => c[0] === "run"), ["run", "sandboxes/ds9-a", ["ls"], { cwd: "/w" }]);
});
test("createDs9 wires cliExec to sbx --cloud exec -i, with the input on stdin", async () => {
  const fake = new FakeRunner([[["sbx", "--cloud", "exec"], { code: 3, stdout: "o", stderr: "e" }]]);
  const box = await createDs9({ runner: fake.run, cloudApi: api }).get("ds9-a", "cloud");
  assert.deepEqual(await box.exec(["ds9-tailscale-login", "ds9-a"], { cwd: "/", input: "tskey-auth-test", timeoutMs: 120_000 }), { exitCode: 3, stdout: "o", stderr: "e" });
  assert.deepEqual(fake.calls[0], { argv: ["sbx", "--cloud", "exec", "-i", "-w", "/", "ds9-a", "--", "ds9-tailscale-login", "ds9-a"], opts: { input: "tskey-auth-test", timeoutMs: 120_000 } });
  assert.equal(fake.calls[0]!.argv.join(" ").includes("tskey-"), false);
  const late = new FakeRunner([[["sbx", "--cloud", "exec"], { code: 124, stdout: "", stderr: "timed out after 2s" }]]);
  const slow = await createDs9({ runner: late.run, cloudApi: api }).get("ds9-a", "cloud");
  await assert.rejects(slow.exec(["cat"], { input: "x", timeoutMs: 2000 }), (e: Ds9Error) => e.step === "exec" && /timed out after 2s in ds9-a/.test(e.message));
  assert.equal(api.calls.some(c => c[0] === "run"), false);
});

// ---- a create from a template that is gone

// An error as the SDK throws it: the code as its message, the server's words in decoded.raw (docs/spikes.md,
// "A create from a missing template").
const sdkError = (name: string, httpStatus: number, code: string, message: string): Error =>
  Object.assign(new Error(code), { name, httpStatus, decoded: { raw: { code, message }, httpStatus, details: [] } });

test("the API's unknown template error becomes TemplateGone, and no other error does", () => {
  const gone = asTemplateGone(sdkError("ValidationError", 400, "invalidArgument", "unknown template: tmpl_001mzzzz"));
  assert.ok(gone instanceof TemplateGone);
  assert.equal((gone as Error).message, "unknown template: tmpl_001mzzzz");
  assert.equal(isTemplateGone(gone), true);
  const others = [
    sdkError("ValidationError", 400, "invalidArgument", "'cpus' can only be specified with 'imageRef' (inline mode), not with 'template'"),
    sdkError("RateLimitError", 429, "resourceExhausted", "sandbox quota exceeded"),
    sdkError("AuthenticationError", 401, "unauthenticated", "invalid token"),
    sdkError("PermissionDeniedError", 403, "permissionDenied", "unknown template: tmpl_001mzzzz"),
    new Error("unknown template: tmpl_001mzzzz"),
    "unknown template",
  ];
  for (const e of others) {
    assert.equal(asTemplateGone(e), e);
    assert.equal(isTemplateGone(e), false);
  }
});

test("a cloud create from a template that is gone fails with the server's words, and is known as gone", async () => {
  api.sandboxes = [];
  api.fail.create = asTemplateGone(sdkError("ValidationError", 400, "invalidArgument", "unknown template: tmpl_x")) as Error;
  await assert.rejects(backend.create(spec({ base: "images/tmpl_x" })), (e: unknown) => {
    assert.ok(e instanceof Ds9Error);
    assert.deepEqual([e.step, e.message, e.leftBehind], ["create", "creating ds9-a failed: unknown template: tmpl_x", []]);
    assert.equal(isTemplateGone(e), true);
    return true;
  });
  api.fail.create = sdkError("RateLimitError", 429, "resourceExhausted", "sandbox quota exceeded");
  await assert.rejects(backend.create(spec({ base: "images/tmpl_x" })), (e: unknown) => e instanceof Ds9Error && !isTemplateGone(e));
});


// A sandbox is found by name once per process, then reached by its id (docs/spikes.md, "Where create spends its time").
const lists = () => api.calls.filter(c => c[0] === "list").length;

test("a sandbox is listed once by name, then every call reaches it by its id", async () => {
  const b = new CloudBackend(api, { cliExec: async () => ({ exitCode: 0, stdout: "", stderr: "" }) });
  await b.exec("ds9-a", ["true"]); await b.exec("ds9-a", ["true"]); await b.exec("ds9-a", ["cat"], { input: "x" });
  await b.spawn("ds9-a", ["sleep", "9"]); await b.readFile("ds9-a", "/f"); await b.writeFile("ds9-a", "/f", new Uint8Array());
  await b.renew("ds9-a", 5000); await b.networkLog("ds9-a"); await b.rules("ds9-a");
  assert.equal(lists(), 1);
});

test("create remembers the id it made, so the calls after it list nothing", async () => {
  api.sandboxes = [];
  await backend.create(spec({}));
  await backend.exec("ds9-a", ["true"]); await backend.writeFile("ds9-a", "/f", new Uint8Array());
  assert.equal(lists(), 0);
  assert.deepEqual(api.calls.at(-1)?.slice(0, 2), ["write", "sandboxes/ds9-a"]);
});

test("a list fills the ids, and a name two sandboxes share is still refused", async () => {
  api.sandboxes = [sb("ds9-a", "running"), sb("ds9-b", "stopped")];
  await backend.list(); await backend.exec("ds9-a", ["true"]); await backend.start("ds9-b");
  assert.equal(lists(), 1);
  api.sandboxes = [sb("ds9-a", "running"), { ...sb("ds9-a", "running"), id: "sandboxes/other" }];
  await backend.list();
  await assert.rejects(backend.exec("ds9-a", ["true"]), /two cloud sandboxes are named ds9-a/);
});

test("rm and stop forget the id, so the next call looks the name up again", async () => {
  await backend.exec("ds9-a", ["true"]); await backend.remove("ds9-a");
  api.sandboxes = [{ ...sb("ds9-a", "running"), id: "sandboxes/new" }];
  await backend.exec("ds9-a", ["true"]);
  assert.deepEqual(api.calls.at(-1)?.slice(0, 2), ["run", "sandboxes/new"]);
  assert.equal(lists(), 3);
  await backend.stop("ds9-a"); await backend.start("ds9-a");
  assert.equal(lists(), 4);
});

test("rm always looks the name up, so an id it knew that is gone never stands for the sandbox", async () => {
  await backend.exec("ds9-a", ["true"]);
  api.gone.add("sandboxes/ds9-a"); api.sandboxes = [{ ...sb("ds9-a", "running"), id: "sandboxes/new" }];
  await backend.remove("ds9-a");
  assert.deepEqual(api.calls.at(-1), ["remove", "sandboxes/new"]);
  await assert.rejects(backend.remove("ds9-a"), /no cloud sandbox named ds9-a/);
});

test("allow looks a gone id up again before it reads the rules", async () => {
  const seen: unknown[] = []; const b = new CloudBackend(api, { cliAllow: async (n, h) => { seen.push([n, h]); } });
  api.allowedHosts = ["a.io"];
  await b.exec("ds9-a", ["true"]);
  api.gone.add("sandboxes/ds9-a"); api.sandboxes = [{ ...sb("ds9-a", "running"), id: "sandboxes/new" }];
  await b.allow("ds9-a", ["x.io"]);
  assert.deepEqual(api.calls.filter(c => c[0] === "allowed").map(c => c[1]), ["sandboxes/ds9-a", "sandboxes/new"]);
  assert.deepEqual(seen, [["ds9-a", ["a.io", "x.io"]]]);
});

test("forget drops a name's id, and a name never seen is no error", async () => {
  await backend.exec("ds9-a", ["true"]); backend.forget("ds9-a"); backend.forget("ds9-zzz");
  await backend.exec("ds9-a", ["true"]);
  assert.equal(lists(), 2);
});

test("forget also drops what the API keeps of the sandbox, by its id", async () => {
  await backend.exec("ds9-a", ["true"]); backend.forget("ds9-a"); backend.forget("ds9-zzz");
  assert.deepEqual(api.forgotten, ["sandboxes/ds9-a"]);
});

test("a listing that no longer shows a name drops what the API keeps of its old id", async () => {
  api.sandboxes = [sb("ds9-a", "running"), sb("ds9-b", "running")];
  await backend.exec("ds9-a", ["true"]);
  api.sandboxes = [sb("ds9-b", "running")];
  await backend.list();
  assert.deepEqual(api.forgotten, ["sandboxes/ds9-a"]);
});

test("forget works with a cloud API that keeps nothing and has no forget", async () => {
  const bare = new FakeCloudApi();
  Object.assign(bare, { forget: undefined });
  bare.sandboxes = [sb("ds9-a", "running"), sb("ds9-b", "running")];
  const b = new CloudBackend(bare);
  await b.exec("ds9-a", ["true"]);
  bare.sandboxes = [sb("ds9-a", "running")];
  await b.list();
  b.forget("ds9-a");
});

test("an id that is gone is forgotten and the name looked up once more", async () => {
  await backend.exec("ds9-a", ["true"]);
  api.gone.add("sandboxes/ds9-a"); api.sandboxes = [{ ...sb("ds9-a", "running"), id: "sandboxes/new" }];
  api.calls.length = 0;
  assert.equal((await backend.exec("ds9-a", ["true"])).exitCode, 0);
  assert.deepEqual(api.calls.map(c => c.slice(0, 2)), [["run", "sandboxes/ds9-a"], ["list"], ["run", "sandboxes/new"]]);
});

test("an id that is gone, with no sandbox of that name left, says so", async () => {
  await backend.exec("ds9-a", ["true"]);
  api.gone.add("sandboxes/ds9-a"); api.sandboxes = [];
  await assert.rejects(backend.readFile("ds9-a", "/f"), /no cloud sandbox named ds9-a/);
});

test("a gone id just looked up is not looked up again", async () => {
  api.gone.add("sandboxes/ds9-a");
  await assert.rejects(backend.exec("ds9-a", ["true"]), (e: Ds9Error) => e.step === "exec");
  assert.equal(lists(), 1);
  api.gone.clear(); await backend.exec("ds9-a", ["true"]);
  assert.equal(lists(), 2); // the failed id was not kept
});

test("any other failure keeps the id", async () => {
  await backend.exec("ds9-a", ["true"]);
  api.fail.read = new Error("404 no such file");
  await assert.rejects(backend.readFile("ds9-a", "/nope"), /no such file/);
  await backend.exec("ds9-a", ["true"]);
  assert.equal(lists(), 1);
});

test("the SDK's 404 on a get by id becomes SandboxGone, and no other error does", () => {
  const notFound = sdkError("NotFoundError", 404, "notFound", "sandbox not found");
  const gone = asSandboxGone(notFound, "sandboxes/sbx_1");
  assert.ok(gone instanceof SandboxGone);
  assert.equal((gone as Error).cause, notFound);
  assert.match((gone as Error).message, /sandboxes\/sbx_1 not found/);
  assert.equal(isSandboxGone(new Ds9Error("exec", "x", { cause: gone })), true);
  for (const e of [sdkError("PermissionError", 403, "permissionDenied", "not found"), sdkError("ServerError", 503, "unavailable", "x"), new Error("404"), "gone"]) {
    assert.equal(asSandboxGone(e, "sandboxes/sbx_1"), e);
    assert.equal(isSandboxGone(e), false);
  }
});

// The agent on a cloud sandbox: the ds9-agent label beside ds9 (docs/superpowers/specs/2026-12-04-ds9-codex-design.md).
test("create labels the sandbox with its agent and launches the agent's kit", async () => {
  api.sandboxes = [];
  const made = await backend.create(spec({ agent: "codex", base: "codex" }));
  // The box a create gives back says its agent, as a listing of it does.
  assert.equal(made.agent, "codex");
  const sent = api.calls[0]![1] as CloudCreate;
  assert.equal(sent.kit, "codex");
  assert.deepEqual(sent.labels, { ds9: "1", "ds9-agent": "codex" });
  // The cloud's own record of the agent too, which sbx carries across a move.
  assert.equal(sent.agent, "codex");
  // A template gets the agent's kit inline.
  await backend.create(spec({ name: "ds9-b", agent: "codex", base: "images/tmpl_1" }));
  assert.equal((api.calls[1]![1] as CloudCreate).withKit, "codex");
});
test("list reads each sandbox's agent from its label, one with none as claude, and one it doesn't know as unknown", async () => {
  api.sandboxes = [{ ...sb("ds9-a", "running"), labels: { ds9: "1", "ds9-agent": "codex" } }, { ...sb("ds9-b", "stopped"), labels: { ds9: "1" } },
    sb("ds9-c", "stopped"), { ...sb("ds9-d", "stopped"), labels: { "ds9-agent": "gemini" } }];
  assert.deepEqual((await backend.list()).map(b => [b.name, b.agent, b.agentNamed]),
    [["ds9-a", "codex", undefined], ["ds9-b", "claude", undefined], ["ds9-c", "claude", undefined], ["ds9-d", undefined, "gemini"]]);
});
// A sandbox that arrives in the cloud by sbx move has no labels: sbx made it. Its agent is the cloud's own record of it,
// which sbx sets from the laptop sandbox's. The label wins when both are there.
test("list reads the agent of a sandbox with no label from the cloud's record of it", async () => {
  api.sandboxes = [{ ...sb("ds9-a", "running"), agent: "codex" }, { ...sb("ds9-b", "running"), agent: "claude" },
    { ...sb("ds9-c", "running"), agent: "shell" }, { ...sb("ds9-d", "running"), agent: "claude", labels: { ds9: "1", "ds9-agent": "codex" } }];
  assert.deepEqual((await backend.list()).map(b => [b.name, b.agent, b.agentNamed]),
    [["ds9-a", "codex", undefined], ["ds9-b", "claude", undefined], ["ds9-c", undefined, "shell"], ["ds9-d", "codex", undefined]]);
});
// One that went to the laptop as "shell" and came back carries DS9's own record of the agent. A running one's is read;
// a stopped one isn't started for it.
test("list reads DS9's own record of the agent in a running sandbox the cloud records as shell", async () => {
  api.sandboxes = [{ ...sb("ds9-c", "running"), agent: "shell" }];
  api.runAnswer = { stdout: "codex\n" };
  assert.deepEqual((await backend.list()).map(b => [b.name, b.agent, b.agentNamed]), [["ds9-c", "codex", undefined]]);
  assert.deepEqual(api.calls.find(c => c[0] === "run")!.slice(1, 3), ["sandboxes/ds9-c", ["cat", "/home/agent/.ds9/agent"]]);
  api.calls.length = 0;
  api.sandboxes = [{ ...sb("ds9-c", "stopped"), agent: "shell" }];
  assert.deepEqual((await backend.list()).map(b => [b.name, b.agent, b.agentNamed]), [["ds9-c", undefined, "shell"]]);
  assert.equal(api.calls.some(c => c[0] === "run"), false);
});
// A cloud sandbox the cloud keeps no agent for (an older DS9 made it) is marked, so a move to the laptop carries DS9's
// own record of it.
test("list marks a sandbox the cloud keeps no agent for", async () => {
  api.sandboxes = [{ ...sb("ds9-a", "running"), labels: { ds9: "1", "ds9-agent": "codex" } }, { ...sb("ds9-b", "running"), agent: "codex", labels: { ds9: "1", "ds9-agent": "codex" } }];
  assert.deepEqual((await backend.list()).map(b => [b.name, b.agent, b.agentKept]), [["ds9-a", "codex", false], ["ds9-b", "codex", undefined]]);
});
test("a create from a cloud template sends the codex kit inline for a codex sandbox", () => {
  const base: CloudCreate = { displayName: "ds9-a", cpus: 2, memoryMib: 4096, timeoutMs: 1000, onTimeout: "stop", arch: "arm64", secretIds: [], labels: {}, withKit: "codex" };
  const sent = createInput({ ...base, image: "images/tmpl_x" }) as Record<string, unknown>;
  assert.deepEqual(sent.kits, [bundledKit("codex")]);
  assert.deepEqual(bundledKit("codex").artifact?.ref, { ref: "codex", kind: "sandbox" });
  assert.equal(bundledKit("claude"), claudeKit());
  // No kit named: claude's, as before DS9 had a second agent.
  const { withKit: _w, ...plain } = base;
  assert.deepEqual((createInput({ ...plain, image: "images/tmpl_x" }) as Record<string, unknown>).kits, [claudeKit()]);
});
