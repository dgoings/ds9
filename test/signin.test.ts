import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ds9Error, NoClaudeToken } from "../src/errors.ts";
import {
  CLAUDE_CLIENT_ID, CLAUDE_SECRET, NO_REFRESH, RECORD_FILE, SBX_CLAUDE_SECRET, SIGN_IN_DAYS,
  claudeSecret, claudeSignIns, matches, readRecord, signInRefusal,
} from "../src/signin.ts";
import { FakeCloudApi, FakeRunner } from "./fakes.ts";

const TOKEN = "sk-ant-oat01-" + "A".repeat(90);
const OTHER = "sk-ant-oat01-" + "B".repeat(90);
const NOW = new Date("2026-12-03T15:00:00.000Z");
const DAY = 24 * 3600 * 1000;

let home: string;
let api: FakeCloudApi;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "ds9-signin-")); api = new FakeCloudApi(); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const signIns = (runner = new FakeRunner()) => claudeSignIns({ api, home, runner: runner.run, now: () => NOW });
const holds = (x: unknown, token = TOKEN): boolean => JSON.stringify(x).includes(token) || JSON.stringify(x).includes(token.slice(13, 40));

test("the secret is the OAuth kind: the token as the first access token, a placeholder refresh token, Claude Code's client id, 300 days", () => {
  const s = claudeSecret(TOKEN, NOW);
  assert.equal(s.displayName, CLAUDE_SECRET);
  assert.equal(s.displayName, "ds9-claude");
  assert.equal(s.serviceType, "anthropic");
  assert.equal(s.oauth.initialAccessToken, TOKEN);
  assert.equal(s.oauth.refreshToken, NO_REFRESH);
  assert.notEqual(s.oauth.refreshToken, TOKEN);
  assert.equal(s.oauth.clientId, CLAUDE_CLIENT_ID);
  assert.equal(s.oauth.clientId, "9d1c250a-e61b-44d9-88ed-5944d1962f5e");
  assert.equal(SIGN_IN_DAYS, 300);
  assert.equal(s.oauth.expiresAt, new Date(NOW.getTime() + 300 * DAY).toISOString());
  assert.equal("token" in s, false);
});

test("store creates the secret through the API, writes a record with a salted hash, and reports no token", async () => {
  const runner = new FakeRunner();
  const report = await signIns(runner).store(TOKEN);
  const saved = api.calls.filter(c => c[0] === "saveSecret");
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0]![1], claudeSecret(TOKEN, NOW));
  assert.equal(saved[0]![2], undefined);
  assert.deepEqual(report, {
    secret: CLAUDE_SECRET, replaced: false, storedAt: NOW.toISOString(),
    expiresAt: new Date(NOW.getTime() + 300 * DAY).toISOString(), laptop: "environment", others: [], sbx: false,
  });
  assert.equal(holds(report), false);
  // Nothing ran on the laptop: sbx on the laptop takes no OAuth kind, and no argv held the token.
  assert.equal(holds(runner.calls), false);
  assert.deepEqual(runner.calls.map(c => c.argv.slice(0, 3)).filter(a => a[0] === "sbx" && a[2] === "set"), []);

  const file = join(home, RECORD_FILE);
  const text = readFileSync(file, "utf8");
  assert.equal(text.includes(TOKEN), false);
  assert.equal(holds(text), false);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const record = JSON.parse(text);
  assert.equal(record.storedAt, NOW.toISOString());
  assert.equal(typeof record.salt, "string"); assert.ok(record.salt.length >= 32);
  assert.match(record.hash, /^[0-9a-f]{64}$/);
});

test("a second store updates DS9's own secret in place", async () => {
  api.secretList = [{ id: "secrets/s1", displayName: CLAUDE_SECRET, serviceType: "anthropic" }];
  const report = await signIns().store(TOKEN);
  const saved = api.calls.filter(c => c[0] === "saveSecret");
  assert.equal(saved[0]![2], "secrets/s1");
  assert.equal(report.replaced, true);
});

// sbx's own login (docker-sbx:anthropic) reaches only a sandbox made with it, and the cloud refuses a sandbox with both
// sign-ins attached (docs/spikes.md, "The secrets a cloud sandbox has attached"). DS9 attaches one, never both, so the
// store goes on. The report says sbx's is there, and names any other.
test("store goes on when the account also holds sbx's Claude sign-in or another, says so, and names the other", async () => {
  api.secretList = [{ id: "secrets/x", displayName: "docker-sbx:anthropic", serviceType: "anthropic" }, { id: "secrets/g", displayName: "docker-sbx:github", serviceType: "github" }];
  const report = await signIns().store(TOKEN);
  assert.equal(SBX_CLAUDE_SECRET, "docker-sbx:anthropic");
  assert.equal(report.sbx, true);
  assert.deepEqual(report.others, []);
  assert.equal(report.replaced, false);
  assert.equal(api.calls.filter(c => c[0] === "saveSecret").length, 1);
  assert.equal(api.calls.some(c => c[0] === "removeSecret"), false);
  assert.deepEqual(api.secretList.map(x => x.displayName).sort(), ["docker-sbx:anthropic", "docker-sbx:github", CLAUDE_SECRET]);
  assert.notEqual(readRecord(home), undefined);
  api.secretList.push({ id: "secrets/o", displayName: "my-claude", serviceType: "anthropic" });
  const again = await signIns().store(TOKEN);
  assert.deepEqual([again.sbx, again.others], [true, ["my-claude"]]);
  api.secretList = api.secretList.filter(x => x.displayName !== "docker-sbx:anthropic");
  assert.equal((await signIns().store(TOKEN)).sbx, false);
});

test("an API failure is an error with no token in it, and no record is written", async () => {
  api.fail.saveSecret = new Error(`bad request: oauth.initialAccessToken ${TOKEN} rejected`);
  await assert.rejects(signIns().store(TOKEN), (e: Ds9Error) => {
    assert.equal(e.step, "claude");
    assert.equal(holds(e.message), false);
    assert.equal(e.cause, undefined);
    assert.equal(holds(JSON.stringify({ message: e.message, command: e.command, left: e.leftBehind })), false);
    return /storing the Claude sign-in failed/.test(e.message);
  });
  assert.equal(readRecord(home), undefined);
});

test("store without the cloud says the cloud isn't set up", async () => {
  const s = claudeSignIns({ home, runner: new FakeRunner().run, now: () => NOW });
  await assert.rejects(s.store(TOKEN), (e: Ds9Error) => e.step === "claude" && /Docker token/.test(e.message)
    && e.message.includes("https://github.com/dgoings/ds9/blob/main/docs/usage.md#the-docker-token"));
});

test("the record: a match, another token, none, and a corrupt one that counts as none", async () => {
  assert.equal(readRecord(home), undefined);
  await signIns().store(TOKEN);
  const record = readRecord(home)!;
  assert.equal(matches(record, TOKEN), true);
  assert.equal(matches(record, OTHER), false);
  writeFileSync(join(home, RECORD_FILE), "{not json");
  assert.equal(readRecord(home), undefined);
  writeFileSync(join(home, RECORD_FILE), JSON.stringify({ version: 1, salt: 5, hash: "x" }));
  assert.equal(readRecord(home), undefined);
});

test("the record is kept in a new DS9 home made 0700", async () => {
  const nested = join(home, "deeper");
  await claudeSignIns({ api, home: nested, runner: new FakeRunner().run, now: () => NOW }).store(TOKEN);
  assert.equal(statSync(nested).mode & 0o777, 0o700);
});

test("rm removes only DS9's secret and the record", async () => {
  api.secretList = [
    { id: "secrets/s1", displayName: CLAUDE_SECRET, serviceType: "anthropic" },
    { id: "secrets/d", displayName: "docker", serviceType: "docker" },
  ];
  await signIns().store(TOKEN);
  const r = await signIns().remove();
  assert.deepEqual(r, { removed: [CLAUDE_SECRET], record: true });
  assert.deepEqual(api.calls.filter(c => c[0] === "removeSecret"), [["removeSecret", "secrets/s1"]]);
  assert.equal(readRecord(home), undefined);
});

test("rm without the cloud says the cloud isn't set up, and keeps the record", async () => {
  await signIns().store(TOKEN);
  const s = claudeSignIns({ home, runner: new FakeRunner().run, now: () => NOW });
  await assert.rejects(s.remove(), (e: Ds9Error) => e.step === "claude" && /the cloud isn't set up/.test(e.message));
  // The record goes with the secret: without it, a cloud run would be refused for a sign-in still stored.
  assert.notEqual(readRecord(home), undefined);
});

test("status says what is stored where, and whether it matches the token, with no token in it", async () => {
  api.secretList = [{ id: "secrets/s1", displayName: CLAUDE_SECRET, serviceType: "anthropic" }];
  await signIns().store(TOKEN);
  const runner = new FakeRunner([[["sbx", "secret", "ls"], { stdout: "" }]]);
  const s = await signIns(runner).status(TOKEN);
  assert.deepEqual(s, {
    cloud: { names: [CLAUDE_SECRET], ds9: true, sbx: false, others: [], fromHere: true },
    record: { storedAt: NOW.toISOString(), expiresAt: new Date(NOW.getTime() + 300 * DAY).toISOString() },
    token: "matches",
    laptop: { way: "environment", sbxSignIn: false, names: [] },
  });
  assert.equal(holds(s), false);
  assert.equal((await signIns(new FakeRunner()).status(OTHER)).token, "differs");
  assert.equal((await signIns(new FakeRunner()).status(undefined)).token, "none");
  // sbx's own cloud login is said apart, and is used in place of DS9's; another is named apart.
  api.secretList.push({ id: "secrets/x", displayName: "docker-sbx:anthropic", serviceType: "anthropic" });
  assert.deepEqual((await signIns(new FakeRunner()).status(TOKEN)).cloud, { names: [CLAUDE_SECRET, "docker-sbx:anthropic"], ds9: true, sbx: true, others: [], fromHere: true });
  api.secretList.push({ id: "secrets/o", displayName: "my-claude", serviceType: "anthropic" });
  assert.deepEqual((await signIns(new FakeRunner()).status(TOKEN)).cloud, { names: [CLAUDE_SECRET, "docker-sbx:anthropic", "my-claude"], ds9: true, sbx: true, others: ["my-claude"], fromHere: true });
});

test("status names sbx's stored Claude sign-in on the laptop, and says laptop runs use it", async () => {
  const has = new FakeRunner([[["sbx", "secret", "ls"], { stdout: "anthropic\n" }]]);
  assert.deepEqual((await signIns(has).status(undefined)).laptop, { way: "sbx", sbxSignIn: true, names: ["anthropic"] });
  assert.deepEqual(has.calls.map(c => c.argv), [["sbx", "secret", "ls", "--service", "anthropic", "-q"]]);
  const down = new FakeRunner([[["sbx", "secret", "ls"], { code: 1, stderr: "daemon not running\n" }]]);
  assert.deepEqual((await signIns(down).status(undefined)).laptop, { way: "environment", sbxSignIn: false, names: [], error: "daemon not running" });
});

// ds9 agent's check, on each side.
test("a laptop run uses sbx's stored Claude sign-in when there is one, with or without a token", async () => {
  const runner = new FakeRunner([[["sbx", "secret", "ls"], { stdout: "anthropic\n" }]]);
  assert.deepEqual(await signInRefusal({ api, home, runner: runner.run }, "local", TOKEN, BOX), { use: "sbx" });
  assert.deepEqual(runner.calls.map(c => c.argv), [["sbx", "secret", "ls", "--service", "anthropic", "-q"]]);
  const again = new FakeRunner([[["sbx", "secret", "ls"], { stdout: "anthropic\n" }]]);
  assert.deepEqual(await signInRefusal({ api, home, runner: again.run }, "local", undefined, BOX), { use: "sbx" });
});

test("a laptop run with no sbx sign-in uses the token, and without one says what is missing", async () => {
  assert.equal(await signInRefusal({ api, home, runner: new FakeRunner().run }, "local", TOKEN, BOX), undefined);
  await assert.rejects(signInRefusal({ api, home, runner: new FakeRunner().run }, "local", undefined, BOX), (e: Ds9Error) =>
    e instanceof NoClaudeToken && e.step === "agent" && e.message === "no Claude token, and sbx has no stored Claude sign-in on this laptop");
});

test("a laptop run goes on with the token when sbx's sign-ins can't be listed, and says DS9 couldn't check", async () => {
  const down = (): FakeRunner => new FakeRunner([[["sbx", "secret", "ls"], { code: 1, stderr: "daemon not running\n" }]]);
  assert.deepEqual(await signInRefusal({ api, home, runner: down().run }, "local", TOKEN, BOX),
    { warning: "DS9 couldn't check sbx for a stored Claude sign-in (daemon not running), so this run passes your token. If sbx has one, it is used in its place" });
  await assert.rejects(signInRefusal({ api, home, runner: down().run }, "local", undefined, BOX), (e: Ds9Error) =>
    e instanceof NoClaudeToken && e.message === "no Claude token, and DS9 couldn't check sbx for a stored Claude sign-in (daemon not running)");
  const missing = async (): Promise<never> => { throw new Error("could not start sbx"); };
  assert.match((await signInRefusal({ api, home, runner: missing }, "local", TOKEN, BOX) as { warning: string }).warning, /could not start sbx/);
});

// In the cloud the check reads what the sandbox has attached: a sign-in in the account reaches only a sandbox it is
// attached to (docs/spikes.md, "The secrets a cloud sandbox has attached").
const BOX = { name: "ds9-c", id: "sandboxes/sbx_c" };
const SBX_LOGIN = { id: "secrets/x", displayName: "docker-sbx:anthropic", serviceType: "anthropic" };
const OTHER_LOGIN = { id: "secrets/o", displayName: "my-claude", serviceType: "anthropic" };
const DS9_SIGN_IN = { id: "secrets/s1", displayName: CLAUDE_SECRET, serviceType: "anthropic" };

test("a cloud run goes on in a sandbox with no Claude sign-in attached, whatever the account holds", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  assert.equal(await signInRefusal(deps, "cloud", TOKEN, BOX), undefined);
  // sbx's own login and DS9's, stored but not attached; no record on this laptop.
  api.secretList = [SBX_LOGIN, DS9_SIGN_IN, { id: "secrets/g", displayName: "docker-sbx:github", serviceType: "github" }];
  api.attached[BOX.id] = [{ id: "secrets/g", serviceType: "github" }];
  assert.equal(await signInRefusal(deps, "cloud", TOKEN, BOX), undefined);
  assert.deepEqual(api.calls.filter(c => c[0] === "attachedSecrets"), [["attachedSecrets", BOX.id], ["attachedSecrets", BOX.id]]);
  // Nothing Claude is attached, so the account's secrets aren't asked for.
  assert.equal(api.calls.some(c => c[0] === "secrets"), false);
});

test("a cloud run uses sbx's Claude sign-in when the sandbox has it attached, with or without a token", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN, DS9_SIGN_IN];
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }];
  assert.deepEqual(await signInRefusal(deps, "cloud", TOKEN, BOX), { use: "sbx" });
  assert.deepEqual(await signInRefusal(deps, "cloud", undefined, BOX), { use: "sbx" });
  // Looked up in the account when the sandbox gives no service type.
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id }];
  assert.deepEqual(await signInRefusal(deps, "cloud", undefined, BOX), { use: "sbx" });
  // sbx's beside another DS9 didn't store: the other is refused.
  api.secretList = [SBX_LOGIN, OTHER_LOGIN];
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }, { id: OTHER_LOGIN.id, serviceType: "anthropic" }];
  assert.match(await signInRefusal(deps, "cloud", TOKEN, BOX) as string, /didn't store attached \(my-claude\)/);
});

test("a cloud run with no token needs sbx's sign-in attached, and says what is missing", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  const missing = (e: unknown): boolean => e instanceof NoClaudeToken && e.message === "no Claude token, and ds9-c has no Claude sign-in from sbx attached";
  await assert.rejects(signInRefusal(deps, "cloud", undefined, BOX), missing);
  // DS9's own attached: it needs the token it was stored from.
  await signIns().store(TOKEN);
  const ours = api.secretList.find(x => x.displayName === CLAUDE_SECRET)!;
  api.attached[BOX.id] = [{ id: ours.id, serviceType: "anthropic" }];
  await assert.rejects(signInRefusal(deps, "cloud", undefined, BOX), missing);
  // A sign-in DS9 didn't store is still refused for itself.
  api.secretList.push(OTHER_LOGIN);
  api.attached[BOX.id] = [{ id: OTHER_LOGIN.id, serviceType: "anthropic" }];
  assert.match(await signInRefusal(deps, "cloud", undefined, BOX) as string, /didn't store attached \(my-claude\)/);
  // The sandbox's secrets can't be read.
  api.fail.attachedSecrets = new Error("down");
  await assert.rejects(signInRefusal(deps, "cloud", undefined, BOX), (e: unknown) =>
    e instanceof NoClaudeToken && e.message === "no Claude token, and DS9 couldn't tell whether ds9-c has sbx's Claude sign-in attached");
});

test("a cloud run is refused in a sandbox with a Claude sign-in attached that is neither DS9's nor sbx's, and says to use another sandbox", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN, DS9_SIGN_IN, OTHER_LOGIN];
  api.attached[BOX.id] = [{ id: OTHER_LOGIN.id, serviceType: "anthropic" }];
  const why = await signInRefusal(deps, "cloud", TOKEN, BOX);
  assert.equal(why, "ds9-c has a Claude sign-in DS9 didn't store attached (my-claude), and it would be sent in place of your token. Run ds9 agent in a cloud sandbox made without it");
  // An attached sign-in with no service type is looked up in the account.
  api.attached[BOX.id] = [{ id: OTHER_LOGIN.id }];
  assert.match(await signInRefusal(deps, "cloud", TOKEN, BOX) as string, /\(my-claude\)/);
  // One the account no longer lists, such as DS9's own from before a ds9 claude rm and store, is named by id, and not
  // said to be one DS9 didn't store.
  api.attached[BOX.id] = [{ id: "secrets/gone", serviceType: "anthropic" }];
  assert.equal(await signInRefusal(deps, "cloud", TOKEN, BOX),
    "ds9-c has a Claude sign-in attached that this account no longer lists (secrets/gone), and it would be sent in place of your token. Run ds9 agent in a cloud sandbox made without it");
  // An attached secret the account says is for another service is not a Claude sign-in.
  api.secretList = [{ id: "secrets/g", displayName: "docker-sbx:github", serviceType: "github" }];
  api.attached[BOX.id] = [{ id: "secrets/g" }];
  assert.equal(await signInRefusal(deps, "cloud", TOKEN, BOX), undefined);
});

test("a cloud run goes on in a sandbox with DS9's sign-in attached when this laptop stored it from this token", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN];
  await signIns().store(TOKEN);
  const ours = api.secretList.find(x => x.displayName === CLAUDE_SECRET)!;
  api.attached[BOX.id] = [{ id: ours.id, serviceType: "anthropic" }];
  assert.equal(await signInRefusal(deps, "cloud", TOKEN, BOX), undefined);
});

test("a cloud run is refused in a sandbox with DS9's sign-in attached when it is from another token or has no record", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  api.secretList = [DS9_SIGN_IN];
  api.attached[BOX.id] = [{ id: DS9_SIGN_IN.id, serviceType: "anthropic" }];
  const none = await signInRefusal(deps, "cloud", TOKEN, BOX);
  assert.match(none as string, /no record/); assert.match(none as string, /ds9 claude store/);
  await signIns().store(OTHER);
  const stale = await signInRefusal(deps, "cloud", TOKEN, BOX);
  assert.match(stale as string, /another token/); assert.match(stale as string, /ds9 claude store/);
  assert.equal(holds(stale) || holds(stale, OTHER), false);
  // The same record and token in a sandbox without it attached: the token is used, so nothing to refuse. But cloud T3
  // threads would use the stale sign-in, so the run says so.
  api.attached[BOX.id] = [];
  const plain = await signInRefusal(deps, "cloud", TOKEN, BOX);
  assert.equal(typeof plain, "object");
  assert.equal((plain as { warning: string }).warning,
    "this run uses your token, but the Claude sign-in DS9 stored in the Docker cloud account was made from another token, so cloud T3 threads won't run on yours. Store yours: ds9 claude store");
  assert.equal(holds(plain) || holds(plain, OTHER), false);
});

// A secret the check can't name may be a Claude sign-in: it fails closed (review of fa28166, findings 1 and 3).
test("a cloud run is refused in a sandbox with a secret attached that may be a Claude sign-in and can't be named", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN, DS9_SIGN_IN, { id: "secrets/g", displayName: "docker-sbx:github", serviceType: "github" }];
  // A row with no id, of any service type: refused without asking the account.
  for (const row of [{ serviceType: "anthropic" }, { serviceType: "github" }, {}]) {
    api.calls = [];
    api.attached[BOX.id] = [{ id: "secrets/g", serviceType: "github" }, row];
    assert.equal(await signInRefusal(deps, "cloud", TOKEN, BOX),
      "ds9-c has a secret attached that DS9 can't name. It may be a Claude sign-in, which would be sent in place of your token. Run ds9 agent in a cloud sandbox made without it", JSON.stringify(row));
    assert.equal(api.calls.some(c => c[0] === "secrets"), false);
  }
  // No service type, and an id the account doesn't list.
  api.attached[BOX.id] = [{ id: "secrets/q" }];
  assert.equal(await signInRefusal(deps, "cloud", TOKEN, BOX),
    "ds9-c has a secret attached that this account doesn't list (secrets/q). It may be a Claude sign-in, which would be sent in place of your token. Run ds9 agent in a cloud sandbox made without it");
});

// The claude kit's kitLock names the anthropic credential service only when one is attached (measured on 2026-12-03).
test("a cloud run warns when the sandbox's claude kit says a Claude sign-in is attached but none was found", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN];
  api.kitServices[BOX.id] = ["anthropic"];
  const r = await signInRefusal(deps, "cloud", TOKEN, BOX);
  assert.equal(typeof r, "object");
  assert.equal((r as { warning: string }).warning,
    "ds9-c's claude kit says a Claude sign-in is attached, but DS9 found none among its attached secrets. If one DS9 didn't store is attached, it is sent in place of your token: see ds9 claude status");
  // An untyped secret the account says is for GitHub is no Claude sign-in either.
  api.secretList = [{ id: "secrets/g", displayName: "docker-sbx:github", serviceType: "github" }];
  api.attached[BOX.id] = [{ id: "secrets/g" }];
  assert.match((await signInRefusal(deps, "cloud", TOKEN, BOX) as { warning: string }).warning, /claude kit says/);
  // With the sign-in found, the kit agrees and nothing is said.
  api.secretList = [SBX_LOGIN];
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }];
  assert.deepEqual(await signInRefusal(deps, "cloud", TOKEN, BOX), { use: "sbx" });
});

test("a cloud run is refused when the sandbox DS9 looked up is gone: one made again under its name may have another sign-in", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  api.gone.add(BOX.id);
  assert.equal(await signInRefusal(deps, "cloud", TOKEN, BOX),
    "ds9-c is gone, or was made again, since DS9 looked it up, so DS9 can't tell which Claude sign-in it has attached. Run ds9 agent again");
});

test("a cloud run in a sandbox with no Claude sign-in attached warns when DS9's stored sign-in changed since this laptop stored it", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  await signIns().store(TOKEN);
  api.calls = [];
  // Stored from this token, unchanged: nothing to say. The record makes the check ask the account once.
  assert.equal(await signInRefusal(deps, "cloud", TOKEN, BOX), undefined);
  assert.equal(api.calls.filter(c => c[0] === "secrets").length, 1);
  api.secretList = api.secretList.map(x => (x.displayName === CLAUDE_SECRET ? { ...x, updatedAt: "2026-12-04T09:00:00.000Z" } : x));
  assert.equal((await signInRefusal(deps, "cloud", TOKEN, BOX) as { warning: string }).warning,
    "this run uses your token, but the Claude sign-in DS9 stored in the Docker cloud account changed after this laptop stored it, so cloud T3 threads may not run on yours. Store yours again: ds9 claude store");
  // A list that fails says nothing: this run uses the token either way.
  api.fail.secrets = new Error("down");
  assert.equal(await signInRefusal(deps, "cloud", TOKEN, BOX), undefined);
  // With no record, the account isn't asked.
  delete api.fail.secrets;
  rmSync(join(home, RECORD_FILE));
  api.calls = [];
  assert.equal(await signInRefusal(deps, "cloud", TOKEN, BOX), undefined);
  assert.equal(api.calls.some(c => c[0] === "secrets"), false);
});

test("a cloud check that can't read the sandbox's secrets, or can't name an attached sign-in, lets the run go on with a warning", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  api.fail.attachedSecrets = new Error(`down ${TOKEN}`);
  const r = await signInRefusal(deps, "cloud", TOKEN, BOX);
  assert.equal(typeof r, "object");
  assert.match((r as { warning: string }).warning, /couldn't check which Claude sign-in ds9-c has attached/);
  assert.match((r as { warning: string }).warning, /down/);
  assert.equal(holds(r), false);
  delete api.fail.attachedSecrets;
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }];
  api.fail.secrets = new Error("list down");
  const s = await signInRefusal(deps, "cloud", TOKEN, BOX);
  assert.match((s as { warning: string }).warning, /ds9-c has a Claude sign-in attached/);
  assert.match((s as { warning: string }).warning, /list down/);
  // With no cloud set up there is nothing to check.
  assert.equal(await signInRefusal({ home, runner: new FakeRunner().run }, "cloud", TOKEN, BOX), undefined);
});

// The record is per laptop and the secret per account: a store from another laptop changes the secret in place.
test("the record keeps when the secret was stored, and a cloud run is refused once another store changed it", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  await signIns().store(TOKEN);
  const stamp = api.secretList.find(x => x.displayName === CLAUDE_SECRET)!.updatedAt;
  assert.equal(typeof stamp, "string");
  assert.equal(readRecord(home)!.secretUpdatedAt, stamp);
  api.attached[BOX.id] = [{ id: `secrets/${CLAUDE_SECRET}`, serviceType: "anthropic" }];
  assert.equal(await signInRefusal(deps, "cloud", TOKEN, BOX), undefined);
  // Another laptop stores its own token: same secret, new material, new time. This laptop's record still matches TOKEN.
  api.secretList = api.secretList.map(x => (x.displayName === CLAUDE_SECRET ? { ...x, updatedAt: "2026-12-04T09:00:00.000Z" } : x));
  const why = await signInRefusal(deps, "cloud", TOKEN, BOX);
  assert.match(why as string, /changed after this laptop stored it/);
  assert.match(why as string, /ds9 claude store/);
  assert.deepEqual((await signIns().status(TOKEN)).cloud, { names: [CLAUDE_SECRET], ds9: true, sbx: false, others: [], fromHere: false });
  // A record made before DS9 kept the time is checked by its hash only.
  const old = readRecord(home)!;
  delete (old as { secretUpdatedAt?: string }).secretUpdatedAt;
  writeFileSync(join(home, RECORD_FILE), JSON.stringify(old));
  assert.equal(await signInRefusal(deps, "cloud", TOKEN, BOX), undefined);
});

test("a record in a folder that can't be read counts as none", () => {
  mkdirSync(join(home, RECORD_FILE));
  assert.equal(readRecord(home), undefined);
});
