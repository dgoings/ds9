import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ds9Error } from "../src/errors.ts";
import {
  CLAUDE_CLIENT_ID, CLAUDE_SECRET, NO_REFRESH, RECORD_FILE, SIGN_IN_DAYS,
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
    expiresAt: new Date(NOW.getTime() + 300 * DAY).toISOString(), laptop: "environment",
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

test("store refuses when the account holds a Claude sign-in DS9 didn't store, and changes nothing", async () => {
  api.secretList = [{ id: "secrets/x", displayName: "docker-sbx:anthropic", serviceType: "anthropic" }, { id: "secrets/g", displayName: "docker-sbx:github", serviceType: "github" }];
  await assert.rejects(signIns().store(TOKEN), (e: Ds9Error) => e.step === "claude" && /docker-sbx:anthropic/.test(e.message) && /sbx --cloud secret rm anthropic/.test(e.message) && !holds(e.message));
  assert.equal(api.calls.some(c => c[0] === "saveSecret" || c[0] === "removeSecret"), false);
  assert.equal(readRecord(home), undefined);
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
  await assert.rejects(s.store(TOKEN), (e: Ds9Error) => e.step === "claude" && /Docker token/.test(e.message));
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
    cloud: { names: [CLAUDE_SECRET], ds9: true, fromHere: true },
    record: { storedAt: NOW.toISOString(), expiresAt: new Date(NOW.getTime() + 300 * DAY).toISOString() },
    token: "matches",
    laptop: { way: "environment", sbxSignIn: false },
  });
  assert.equal(holds(s), false);
  assert.equal((await signIns(new FakeRunner()).status(OTHER)).token, "differs");
  assert.equal((await signIns(new FakeRunner()).status(undefined)).token, "none");
});

// ds9 agent's check, on each side.
test("a laptop run is refused while sbx holds a Claude sign-in: DS9 never stores one there", async () => {
  const runner = new FakeRunner([[["sbx", "secret", "ls"], { stdout: "anthropic\n" }]]);
  const why = await signInRefusal({ api, home, runner: runner.run }, "local", TOKEN);
  assert.equal(why, "sbx has a stored Claude sign-in, and it would be sent in place of your token. Remove it: sbx secret rm anthropic");
  assert.deepEqual(runner.calls.map(c => c.argv), [["sbx", "secret", "ls", "--service", "anthropic", "-q"]]);
  assert.equal(await signInRefusal({ api, home, runner: new FakeRunner().run }, "local", TOKEN), undefined);
});

test("a cloud run goes on with no Claude sign-in in the account, or with the one DS9 stored from this token", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  assert.equal(await signInRefusal(deps, "cloud", TOKEN), undefined);
  await signIns().store(TOKEN);
  api.secretList = [{ id: "secrets/s1", displayName: CLAUDE_SECRET, serviceType: "anthropic" }];
  assert.equal(await signInRefusal(deps, "cloud", TOKEN), undefined);
});

test("a cloud run is refused for a sign-in DS9 stored from another token, one with no record, and one DS9 didn't store", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  api.secretList = [{ id: "secrets/s1", displayName: CLAUDE_SECRET, serviceType: "anthropic" }];
  const none = await signInRefusal(deps, "cloud", TOKEN);
  assert.match(none as string, /no record/); assert.match(none as string, /ds9 claude store/);
  await signIns().store(OTHER);
  const stale = await signInRefusal(deps, "cloud", TOKEN);
  assert.match(stale as string, /another token/); assert.match(stale as string, /ds9 claude store/);
  assert.equal(holds(stale) || holds(stale, OTHER), false);
  api.secretList.push({ id: "secrets/x", displayName: "docker-sbx:anthropic", serviceType: "anthropic" });
  const foreign = await signInRefusal(deps, "cloud", OTHER);
  assert.match(foreign as string, /docker-sbx:anthropic/); assert.match(foreign as string, /sbx --cloud secret rm anthropic/);
});

test("a cloud check that can't list the account's secrets lets the run go on, with a warning", async () => {
  api.fail.secrets = new Error("down");
  const r = await signInRefusal({ api, home, runner: new FakeRunner().run }, "cloud", TOKEN);
  assert.equal(typeof r, "object");
  assert.match((r as { warning: string }).warning, /couldn't check for a stored Claude sign-in/);
  assert.match((r as { warning: string }).warning, /down/);
  // With no cloud set up there is nothing to check.
  assert.equal(await signInRefusal({ home, runner: new FakeRunner().run }, "cloud", TOKEN), undefined);
});

// The record is per laptop and the secret per account: a store from another laptop changes the secret in place.
test("the record keeps when the secret was stored, and a cloud run is refused once another store changed it", async () => {
  const deps = { api, home, runner: new FakeRunner().run };
  await signIns().store(TOKEN);
  const stamp = api.secretList.find(x => x.displayName === CLAUDE_SECRET)!.updatedAt;
  assert.equal(typeof stamp, "string");
  assert.equal(readRecord(home)!.secretUpdatedAt, stamp);
  assert.equal(await signInRefusal(deps, "cloud", TOKEN), undefined);
  // Another laptop stores its own token: same secret, new material, new time. This laptop's record still matches TOKEN.
  api.secretList = api.secretList.map(x => (x.displayName === CLAUDE_SECRET ? { ...x, updatedAt: "2026-12-04T09:00:00.000Z" } : x));
  const why = await signInRefusal(deps, "cloud", TOKEN);
  assert.match(why as string, /changed after this laptop stored it/);
  assert.match(why as string, /ds9 claude store/);
  assert.deepEqual((await signIns().status(TOKEN)).cloud, { names: [CLAUDE_SECRET], ds9: true, fromHere: false });
  // A record made before DS9 kept the time is checked by its hash only.
  const old = readRecord(home)!;
  delete (old as { secretUpdatedAt?: string }).secretUpdatedAt;
  writeFileSync(join(home, RECORD_FILE), JSON.stringify(old));
  assert.equal(await signInRefusal(deps, "cloud", TOKEN), undefined);
});

test("a record in a folder that can't be read counts as none", () => {
  mkdirSync(join(home, RECORD_FILE));
  assert.equal(readRecord(home), undefined);
});
