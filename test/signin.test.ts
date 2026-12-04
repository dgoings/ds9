// sbx's Claude sign-ins, the only ones DS9 uses (src/signin.ts): the check before an agent run or a T3 thread, on each
// side, and ds9 claude status.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { NoClaudeSignIn } from "../src/errors.ts";
import { OLD_CLAUDE_SECRET, SBX_CLAUDE_SECRET, claudeSignIns, signInCheck, signInProblem } from "../src/signin.ts";
import { FakeCloudApi, FakeRunner } from "./fakes.ts";

let api: FakeCloudApi;
beforeEach(() => { api = new FakeCloudApi(); });

const has = (): FakeRunner => new FakeRunner([[["sbx", "secret", "ls"], { stdout: "anthropic\n" }]]);
const none = (): FakeRunner => new FakeRunner([[["sbx", "secret", "ls"], { stdout: "" }]]);
const down = (): FakeRunner => new FakeRunner([[["sbx", "secret", "ls"], { code: 1, stderr: "daemon not running\n" }]]);

// In the cloud the check reads what the sandbox has attached: a sign-in in the account reaches only a sandbox it is
// attached to (docs/spikes.md, "The secrets a cloud sandbox has attached").
const BOX = { name: "ds9-c", id: "sandboxes/sbx_c" };
const SBX_LOGIN = { id: "secrets/x", displayName: SBX_CLAUDE_SECRET, serviceType: "anthropic" };
const OTHER_LOGIN = { id: "secrets/o", displayName: "my-claude", serviceType: "anthropic" };
const OLD_LOGIN = { id: "secrets/s1", displayName: OLD_CLAUDE_SECRET, serviceType: "anthropic" };
const NO_CLOUD = "no Claude sign-in: ds9-c has none from sbx attached. A cloud sandbox gets sbx's sign-in when it is made, so run ds9 claude login --cloud if you haven't, then make a new sandbox";

test("a laptop run uses sbx's stored Claude sign-in, and is refused without one, with the command to sign in", async () => {
  const runner = has();
  assert.equal(await signInProblem({ api, runner: runner.run }, "local", BOX), undefined);
  assert.deepEqual(runner.calls.map(c => c.argv), [["sbx", "secret", "ls", "--service", "anthropic", "-q"]]);
  await signInCheck({ api, runner: has().run }, "local", BOX);
  assert.equal(await signInProblem({ api, runner: none().run }, "local", BOX), "no Claude sign-in: sbx has none on this laptop. Run: ds9 claude login");
  await assert.rejects(signInCheck({ api, runner: none().run }, "local", BOX), (e: unknown) =>
    e instanceof NoClaudeSignIn && e.step === "agent" && e.message === "no Claude sign-in: sbx has none on this laptop. Run: ds9 claude login");
});

test("a laptop run is refused when sbx's sign-ins can't be listed, with sbx's words and no token route", async () => {
  await assert.rejects(signInCheck({ api, runner: down().run }, "local", BOX), (e: unknown) =>
    e instanceof NoClaudeSignIn && e.message === "DS9 couldn't check sbx for a Claude sign-in on this laptop: daemon not running");
  const missing = async (): Promise<never> => { throw new Error("could not start sbx"); };
  assert.match(await signInProblem({ api, runner: missing }, "local", BOX) ?? "", /couldn't check sbx.*could not start sbx/);
});

test("a cloud run uses sbx's Claude sign-in when the sandbox has it attached", async () => {
  const deps = { api, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN];
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }];
  assert.equal(await signInProblem(deps, "cloud", BOX), undefined);
  // Looked up in the account when the sandbox gives no service type.
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id }];
  assert.equal(await signInProblem(deps, "cloud", BOX), undefined);
});

test("a cloud sandbox with no Claude sign-in attached is refused, with what to do: sign in, then make a new sandbox", async () => {
  const deps = { api, runner: new FakeRunner().run };
  assert.equal(await signInProblem(deps, "cloud", BOX), NO_CLOUD);
  // sbx's own login stored in the account but not attached: made before the sign-in.
  api.secretList = [SBX_LOGIN, { id: "secrets/g", displayName: "docker-sbx:github", serviceType: "github" }];
  api.attached[BOX.id] = [{ id: "secrets/g", serviceType: "github" }];
  await assert.rejects(signInCheck(deps, "cloud", BOX), (e: unknown) => e instanceof NoClaudeSignIn && e.message === NO_CLOUD);
  // Nothing Claude is attached, so the account's secrets aren't asked for.
  assert.equal(api.calls.some(c => c[0] === "secrets"), false);
});

test("a cloud run is refused in a sandbox with a Claude sign-in attached that isn't sbx's, DS9's old one among them", async () => {
  const deps = { api, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN, OTHER_LOGIN, OLD_LOGIN];
  for (const login of [OTHER_LOGIN, OLD_LOGIN]) {
    api.attached[BOX.id] = [{ id: login.id, serviceType: "anthropic" }];
    assert.equal(await signInProblem(deps, "cloud", BOX),
      `ds9-c has a Claude sign-in sbx didn't store attached (${login.displayName}), which Claude would run on. Use a cloud sandbox made without it`);
  }
  // Beside sbx's: the other is still refused.
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }, { id: OTHER_LOGIN.id, serviceType: "anthropic" }];
  assert.match(await signInProblem(deps, "cloud", BOX) ?? "", /didn't store attached \(my-claude\)/);
  // One the account no longer lists.
  api.secretList = [SBX_LOGIN];
  api.attached[BOX.id] = [{ id: "secrets/gone", serviceType: "anthropic" }];
  assert.match(await signInProblem(deps, "cloud", BOX) ?? "", /no longer lists \(secrets\/gone\)/);
});

// A secret the check can't name may be a Claude sign-in: it fails closed (review of fa28166, findings 1 and 3).
test("a cloud run is refused in a sandbox with a secret attached that may be a Claude sign-in and can't be named", async () => {
  const deps = { api, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN, { id: "secrets/g", displayName: "docker-sbx:github", serviceType: "github" }];
  for (const row of [{ serviceType: "anthropic" }, { serviceType: "github" }, {}]) {
    api.calls = [];
    api.attached[BOX.id] = [{ id: "secrets/g", serviceType: "github" }, row];
    assert.equal(await signInProblem(deps, "cloud", BOX),
      "ds9-c has a secret attached that DS9 can't name. It may be a Claude sign-in sbx didn't store, which Claude would run on. Use a cloud sandbox made without it", JSON.stringify(row));
    assert.equal(api.calls.some(c => c[0] === "secrets"), false);
  }
  api.attached[BOX.id] = [{ id: "secrets/q" }];
  assert.equal(await signInProblem(deps, "cloud", BOX),
    "ds9-c has a secret attached that this account doesn't list (secrets/q). It may be a Claude sign-in sbx didn't store, which Claude would run on. Use a cloud sandbox made without it");
});

// The claude kit's kitLock names the anthropic credential service only when one is attached (measured on 2026-12-03).
test("a cloud run is refused when the sandbox's claude kit says a Claude sign-in is attached but none was found", async () => {
  const deps = { api, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN];
  api.kitServices[BOX.id] = ["anthropic"];
  assert.match(await signInProblem(deps, "cloud", BOX) ?? "", /^ds9-c's claude kit says a Claude sign-in is attached, but DS9 found none/);
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }];
  assert.equal(await signInProblem(deps, "cloud", BOX), undefined);
});

test("a cloud check that can't read the sandbox's secrets or the account's is refused, with the words, and never a token", async () => {
  const deps = { api, runner: new FakeRunner().run };
  api.gone.add(BOX.id);
  assert.match(await signInProblem(deps, "cloud", BOX) ?? "", /ds9-c is gone, or was made again/);
  api.gone.delete(BOX.id);
  api.fail.attachedSecrets = new Error("down sk-ant-oat01-SECRETSECRET");
  const r = await signInProblem(deps, "cloud", BOX) ?? "";
  assert.match(r, /DS9 couldn't check which Claude sign-in ds9-c has attached: down \[token\]/);
  delete api.fail.attachedSecrets;
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }];
  api.fail.secrets = new Error("list down");
  assert.match(await signInProblem(deps, "cloud", BOX) ?? "", /ds9-c has a Claude sign-in attached, and listing .* failed: list down/);
  assert.match(await signInProblem({ runner: new FakeRunner().run }, "cloud", BOX) ?? "", /the cloud isn't set up/);
});

test("status: sbx's sign-ins on each side, the others in the account, and DS9's old one", async () => {
  let s = await claudeSignIns({ api, runner: has().run }).status();
  assert.deepEqual(s, { laptop: { names: ["anthropic"] }, cloud: { sbx: false, others: [], old: false } });
  api.secretList = [SBX_LOGIN, OTHER_LOGIN, OLD_LOGIN, { id: "secrets/g", displayName: "docker-sbx:github", serviceType: "github" }];
  s = await claudeSignIns({ api, runner: none().run }).status();
  assert.deepEqual(s, { laptop: { names: [] }, cloud: { sbx: true, others: ["my-claude", "ds9-claude"], old: true } });
  api.fail.secrets = new Error("down");
  s = await claudeSignIns({ api, runner: down().run }).status();
  assert.deepEqual(s, { laptop: { error: "daemon not running" }, cloud: { error: "down" } });
  s = await claudeSignIns({ runner: has().run }).status();
  assert.deepEqual(s.cloud, { none: "no Docker token" });
  // status never stores or removes anything.
  assert.deepEqual(api.calls.map(c => c[0]).filter(n => n !== "secrets"), []);
});

test("problem is the same check, for T3 threads", async () => {
  assert.equal(await claudeSignIns({ api, runner: none().run }).problem("local", BOX), "no Claude sign-in: sbx has none on this laptop. Run: ds9 claude login");
  assert.equal(await claudeSignIns({ api, runner: none().run }).problem("cloud", BOX), NO_CLOUD);
});
