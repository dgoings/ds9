// sbx's sign-ins, the only ones DS9 uses (src/signin.ts): the check before an agent run or a T3 thread, by the
// sandbox's agent and on each side, and ds9 login status.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { NoSignIn } from "../src/errors.ts";
import { OLD_CLAUDE_SECRET, SBX_CLAUDE_SECRET, signIns, signInCheck, signInProblem } from "../src/signin.ts";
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
const NO_CLOUD = "no Claude sign-in: ds9-c has none from sbx attached. A cloud sandbox gets sbx's sign-in when it is made, so run ds9 login claude --cloud if you haven't, then make a new sandbox";

test("a laptop run uses sbx's stored Claude sign-in, and is refused without one, with the command to sign in", async () => {
  const runner = has();
  assert.equal(await signInProblem({ api, runner: runner.run }, "claude", "local", BOX), undefined);
  assert.deepEqual(runner.calls.map(c => c.argv), [["sbx", "secret", "ls", "--service", "anthropic", "-q"]]);
  await signInCheck({ api, runner: has().run }, "claude", "local", BOX);
  assert.equal(await signInProblem({ api, runner: none().run }, "claude", "local", BOX), "no Claude sign-in: sbx has none on this laptop. Run: ds9 login claude");
  await assert.rejects(signInCheck({ api, runner: none().run }, "claude", "local", BOX), (e: unknown) =>
    e instanceof NoSignIn && e.step === "agent" && e.message === "no Claude sign-in: sbx has none on this laptop. Run: ds9 login claude");
});

test("a laptop run is refused when sbx's sign-ins can't be listed, with sbx's words and no token route", async () => {
  await assert.rejects(signInCheck({ api, runner: down().run }, "claude", "local", BOX), (e: unknown) =>
    e instanceof NoSignIn && e.message === "DS9 couldn't check sbx for a Claude sign-in on this laptop: daemon not running");
  const missing = async (): Promise<never> => { throw new Error("could not start sbx"); };
  assert.match(await signInProblem({ api, runner: missing }, "claude", "local", BOX) ?? "", /couldn't check sbx.*could not start sbx/);
});

test("a cloud run uses sbx's Claude sign-in when the sandbox has it attached", async () => {
  const deps = { api, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN];
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }];
  assert.equal(await signInProblem(deps, "claude", "cloud", BOX), undefined);
  // Looked up in the account when the sandbox gives no service type.
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id }];
  assert.equal(await signInProblem(deps, "claude", "cloud", BOX), undefined);
});

test("a cloud sandbox with no Claude sign-in attached is refused, with what to do: sign in, then make a new sandbox", async () => {
  const deps = { api, runner: new FakeRunner().run };
  assert.equal(await signInProblem(deps, "claude", "cloud", BOX), NO_CLOUD);
  // sbx's own login stored in the account but not attached: made before the sign-in.
  api.secretList = [SBX_LOGIN, { id: "secrets/g", displayName: "docker-sbx:github", serviceType: "github" }];
  api.attached[BOX.id] = [{ id: "secrets/g", serviceType: "github" }];
  await assert.rejects(signInCheck(deps, "claude", "cloud", BOX), (e: unknown) => e instanceof NoSignIn && e.message === NO_CLOUD);
  // Nothing Claude is attached, so the account's secrets aren't asked for.
  assert.equal(api.calls.some(c => c[0] === "secrets"), false);
});

test("a cloud run is refused in a sandbox with a Claude sign-in attached that isn't sbx's, DS9's old one among them", async () => {
  const deps = { api, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN, OTHER_LOGIN, OLD_LOGIN];
  for (const login of [OTHER_LOGIN, OLD_LOGIN]) {
    api.attached[BOX.id] = [{ id: login.id, serviceType: "anthropic" }];
    assert.equal(await signInProblem(deps, "claude", "cloud", BOX),
      `ds9-c has a Claude sign-in sbx didn't store attached (${login.displayName}), which Claude would run on. Use a cloud sandbox made without it`);
  }
  // Beside sbx's: the other is still refused.
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }, { id: OTHER_LOGIN.id, serviceType: "anthropic" }];
  assert.match(await signInProblem(deps, "claude", "cloud", BOX) ?? "", /didn't store attached \(my-claude\)/);
  // One the account no longer lists.
  api.secretList = [SBX_LOGIN];
  api.attached[BOX.id] = [{ id: "secrets/gone", serviceType: "anthropic" }];
  assert.match(await signInProblem(deps, "claude", "cloud", BOX) ?? "", /no longer lists \(secrets\/gone\)/);
});

// A secret the check can't name may be a Claude sign-in: it fails closed (review of fa28166, findings 1 and 3).
test("a cloud run is refused in a sandbox with a secret attached that may be a Claude sign-in and can't be named", async () => {
  const deps = { api, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN, { id: "secrets/g", displayName: "docker-sbx:github", serviceType: "github" }];
  for (const row of [{ serviceType: "anthropic" }, { serviceType: "github" }, {}]) {
    api.calls = [];
    api.attached[BOX.id] = [{ id: "secrets/g", serviceType: "github" }, row];
    assert.equal(await signInProblem(deps, "claude", "cloud", BOX),
      "ds9-c has a secret attached that DS9 can't name. It may be a Claude sign-in sbx didn't store, which Claude would run on. Use a cloud sandbox made without it", JSON.stringify(row));
    assert.equal(api.calls.some(c => c[0] === "secrets"), false);
  }
  api.attached[BOX.id] = [{ id: "secrets/q" }];
  assert.equal(await signInProblem(deps, "claude", "cloud", BOX),
    "ds9-c has a secret attached that this account doesn't list (secrets/q). It may be a Claude sign-in sbx didn't store, which Claude would run on. Use a cloud sandbox made without it");
});

// The claude kit's kitLock names the anthropic credential service only when one is attached (measured on 2026-12-03).
test("a cloud run is refused when the sandbox's claude kit says a Claude sign-in is attached but none was found", async () => {
  const deps = { api, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN];
  api.kitServices[BOX.id] = ["anthropic"];
  assert.match(await signInProblem(deps, "claude", "cloud", BOX) ?? "", /^ds9-c's claude kit says a Claude sign-in is attached, but DS9 found none/);
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }];
  assert.equal(await signInProblem(deps, "claude", "cloud", BOX), undefined);
});

test("a cloud check that can't read the sandbox's secrets or the account's is refused, with the words, and never a token", async () => {
  const deps = { api, runner: new FakeRunner().run };
  api.gone.add(BOX.id);
  assert.match(await signInProblem(deps, "claude", "cloud", BOX) ?? "", /ds9-c is gone, or was made again/);
  api.gone.delete(BOX.id);
  api.fail.attachedSecrets = new Error("down sk-ant-oat01-SECRETSECRET");
  const r = await signInProblem(deps, "claude", "cloud", BOX) ?? "";
  assert.match(r, /DS9 couldn't check which Claude sign-in ds9-c has attached: down \[token\]/);
  delete api.fail.attachedSecrets;
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }];
  api.fail.secrets = new Error("list down");
  assert.match(await signInProblem(deps, "claude", "cloud", BOX) ?? "", /ds9-c has a Claude sign-in attached, and listing .* failed: list down/);
  assert.match(await signInProblem({ runner: new FakeRunner().run }, "claude", "cloud", BOX) ?? "", /the cloud isn't set up/);
});

// Answers `sbx secret ls --service <s>` for each service, laptop or cloud: names, or a failure.
const services = (laptop: Record<string, string | Error>): FakeRunner => new FakeRunner(Object.entries(laptop).map(([service, a]) =>
  [["sbx", "secret", "ls", "--service", service], a instanceof Error ? { code: 1, stderr: `${a.message}\n` } : { stdout: a }]));

test("status: sbx's sign-ins for each agent on each side, the others in the account, and DS9's old one", async () => {
  let s = await signIns({ api, runner: services({ anthropic: "anthropic\n", openai: "" }).run }).status();
  assert.deepEqual(s, {
    claude: { laptop: { names: ["anthropic"] }, cloud: { sbx: false, others: [], old: false } },
    codex: { laptop: { names: [] }, cloud: { sbx: false, others: [] } },
  });
  api.secretList = [SBX_LOGIN, OTHER_LOGIN, OLD_LOGIN, { id: "secrets/g", displayName: "docker-sbx:github", serviceType: "github" },
    { id: "secrets/oa", displayName: "docker-sbx:openai", serviceType: "openai" }, { id: "secrets/ok", displayName: "my-openai", serviceType: "openai" }];
  s = await signIns({ api, runner: services({ anthropic: "", openai: "openai\n" }).run }).status();
  assert.deepEqual(s, {
    claude: { laptop: { names: [] }, cloud: { sbx: true, others: ["my-claude", "ds9-claude"], old: true } },
    codex: { laptop: { names: ["openai"] }, cloud: { sbx: true, others: ["my-openai"] } },
  });
  api.fail.secrets = new Error("down");
  s = await signIns({ api, runner: services({ anthropic: new Error("daemon not running"), openai: new Error("daemon not running") }).run }).status();
  assert.deepEqual(s.claude, { laptop: { error: "daemon not running" }, cloud: { error: "down" } });
  assert.deepEqual(s.codex, { laptop: { error: "daemon not running" }, cloud: { error: "down" } });
  s = await signIns({ runner: services({ anthropic: "anthropic\n", openai: "" }).run }).status();
  assert.deepEqual(s.claude.cloud, { none: "no Docker token" });
  assert.deepEqual(s.codex.cloud, { none: "no Docker token" });
  // status never stores or removes anything, and lists the account's secrets once.
  assert.deepEqual(api.calls.map(c => c[0]), ["secrets", "secrets", "secrets"]);
});

test("problem is the same check, for T3 threads", async () => {
  assert.equal(await signIns({ api, runner: none().run }).problem("claude", "local", BOX), "no Claude sign-in: sbx has none on this laptop. Run: ds9 login claude");
  assert.equal(await signIns({ api, runner: none().run }).problem("claude", "cloud", BOX), NO_CLOUD);
});

// Codex's sign-in is sbx's ChatGPT sign-in, service openai: docker-sbx:openai in the cloud (docs/spikes.md, "Codex as a
// second agent", 3).
const SBX_OPENAI = { id: "secrets/oa", displayName: "docker-sbx:openai", serviceType: "openai" };
const OTHER_OPENAI = { id: "secrets/ok", displayName: "my-openai", serviceType: "openai" };

test("a Codex run checks sbx's openai sign-in on the laptop, and says how to sign in without one", async () => {
  const runner = new FakeRunner([[["sbx", "secret", "ls"], { stdout: "openai\n" }]]);
  assert.equal(await signInProblem({ api, runner: runner.run }, "codex", "local", BOX), undefined);
  assert.deepEqual(runner.calls.map(c => c.argv), [["sbx", "secret", "ls", "--service", "openai", "-q"]]);
  await assert.rejects(signInCheck({ api, runner: none().run }, "codex", "local", BOX), (e: unknown) =>
    e instanceof NoSignIn && e.agent === "codex" && e.step === "agent" && e.message === "no Codex sign-in: sbx has none on this laptop. Run: ds9 login codex");
  assert.equal(await signInProblem({ api, runner: down().run }, "codex", "local", BOX), "DS9 couldn't check sbx for a Codex sign-in on this laptop: daemon not running");
});

test("a cloud Codex run uses docker-sbx:openai when attached, and refuses one sbx didn't store or none", async () => {
  const deps = { api, runner: new FakeRunner().run };
  api.secretList = [SBX_LOGIN, SBX_OPENAI, OTHER_OPENAI];
  api.attached[BOX.id] = [{ id: SBX_OPENAI.id, serviceType: "openai" }];
  assert.equal(await signInProblem(deps, "codex", "cloud", BOX), undefined);
  // Claude's sign-in beside it is no matter to Codex.
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }, { id: SBX_OPENAI.id, serviceType: "openai" }];
  assert.equal(await signInProblem(deps, "codex", "cloud", BOX), undefined);
  api.attached[BOX.id] = [{ id: SBX_LOGIN.id, serviceType: "anthropic" }];
  assert.equal(await signInProblem(deps, "codex", "cloud", BOX),
    "no Codex sign-in: ds9-c has none from sbx attached. A cloud sandbox gets sbx's sign-in when it is made, so run ds9 login codex --cloud if you haven't, then make a new sandbox");
  api.attached[BOX.id] = [{ id: OTHER_OPENAI.id, serviceType: "openai" }];
  await assert.rejects(signInCheck(deps, "codex", "cloud", BOX), (e: unknown) => e instanceof NoSignIn && e.agent === "codex"
    && e.message === "ds9-c has a Codex sign-in sbx didn't store attached (my-openai), which Codex would run on. Use a cloud sandbox made without it");
  // The codex kit names openai when a sign-in is attached.
  api.attached[BOX.id] = [];
  api.kitServices[BOX.id] = ["openai"];
  assert.match(await signInProblem(deps, "codex", "cloud", BOX) ?? "", /^ds9-c's codex kit says a Codex sign-in is attached, but DS9 found none/);
});
