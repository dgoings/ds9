// ds9 login, and setup's Claude sign-in step, run the same code: src/cli/login.ts. On fakes only: no real sbx,
// no real terminal. A Ctrl-C is process.emit("SIGINT"), which reaches the listeners a real one would.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentLogin, loginArgv, type LoginDeps } from "../src/cli/login.ts";
import { main, type Io } from "../src/cli/main.ts";
import type { ProcOptions, Runner } from "../src/proc.ts";

// sbx, as the runner sees it: whether it has a Claude sign-in on each side, and what each login run does.
interface Sbx {
  laptop: boolean | "fails"; cloud: boolean | "fails"; // Claude's
  openai: { laptop: boolean | "fails"; cloud: boolean | "fails" }; // Codex's
  // What `sbx run claude` and `sbx --cloud secret set anthropic --oauth` do: sign in (or not), exit with a code, throw,
  // or take a Ctrl-C.
  run: { signs: boolean; code: number; throws?: string; interrupt?: boolean | "SIGTERM" | "SIGHUP" };
  rmFails?: string;
}
let sbx: Sbx;
let calls: { argv: string[]; opts?: ProcOptions }[];
let tmp: string;
let printed: string;

const runner: Runner = async (argv, opts) => {
  calls.push(opts === undefined ? { argv } : { argv, opts });
  const a = argv.join(" ");
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const listing = (v: boolean | "fails") => v === "fails" ? { code: 1, stdout: "", stderr: "daemon not running" } : ok(v ? "anthropic\n" : "");
  if (a === "sbx secret ls --service anthropic -q") return listing(sbx.laptop);
  if (a === "sbx --cloud secret ls --service anthropic -q") return listing(sbx.cloud);
  if (a === "sbx secret ls --service openai -q") return listing(sbx.openai.laptop);
  if (a === "sbx --cloud secret ls --service openai -q") return listing(sbx.openai.cloud);
  const login = (side: "laptop" | "cloud", codex = false) => {
    if (sbx.run.interrupt !== undefined && sbx.run.interrupt !== false) process.emit(sbx.run.interrupt === true ? "SIGINT" : sbx.run.interrupt);
    if (sbx.run.throws !== undefined) throw new Error(sbx.run.throws);
    if (sbx.run.signs) { if (codex) sbx.openai[side] = true; else sbx[side] = true; }
    return { code: sbx.run.code, stdout: "", stderr: "" };
  };
  if (argv[0] === "sbx" && argv[1] === "run") return login("laptop", argv[2] === "codex");
  if (a === "sbx --cloud secret set anthropic --oauth") return login("cloud");
  if (a === "sbx --cloud secret set openai --oauth") return login("cloud", true);
  if (argv[0] === "sbx" && argv[1] === "rm") return sbx.rmFails === undefined ? ok() : { code: 1, stdout: "", stderr: sbx.rmFails };
  return { code: 2, stdout: "", stderr: `unexpected ${a}` };
};

const deps = (over: Partial<LoginDeps> = {}): LoginDeps => ({ runner, out: s => { printed += s; }, terminal: true, tmp, tag: () => "abc123", ...over });
const runOf = () => calls.find(c => c.argv[0] === "sbx" && c.argv[1] === "run");
const rmOf = () => calls.filter(c => c.argv[0] === "sbx" && c.argv[1] === "rm");

beforeEach(() => {
  sbx = { laptop: false, cloud: false, openai: { laptop: false, cloud: false }, run: { signs: true, code: 0 } };
  calls = [];
  tmp = mkdtempSync(join(tmpdir(), "ds9-login-test-"));
  printed = "";
});
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

test("the commands it runs: Claude in a throwaway laptop sandbox, and sbx's own cloud OAuth sign-in", () => {
  assert.deepEqual(loginArgv("claude", false, "ds9-login-abc123", "/tmp/x"), ["sbx", "run", "claude", "--name", "ds9-login-abc123", "/tmp/x"]);
  assert.deepEqual(loginArgv("claude", true), ["sbx", "--cloud", "secret", "set", "anthropic", "--oauth"]);
  assert.deepEqual(loginArgv("codex", false, "ds9-login-abc123", "/tmp/x"), ["sbx", "run", "codex", "--name", "ds9-login-abc123", "/tmp/x"]);
  assert.deepEqual(loginArgv("codex", true), ["sbx", "--cloud", "secret", "set", "openai", "--oauth"]);
});

test("a side that already has a sign-in is left as it is: nothing runs", async () => {
  sbx.laptop = true; sbx.cloud = true;
  for (const cloud of [false, true]) {
    calls = [];
    assert.deepEqual(await agentLogin(deps(), "claude", cloud), { state: "already" });
    assert.deepEqual(calls.map(c => c.argv.join(" ")), [`sbx${cloud ? " --cloud" : ""} secret ls --service anthropic -q`]);
  }
  // Without a terminal too: there is nothing to ask.
  assert.deepEqual(await agentLogin(deps({ terminal: false }), "claude", false), { state: "already" });
});

test("with no terminal, nothing runs past the check", async () => {
  assert.deepEqual(await agentLogin(deps({ terminal: false }), "claude", false), { state: "no-terminal" });
  assert.deepEqual(await agentLogin(deps({ terminal: false }), "claude", true), { state: "no-terminal" });
  assert.equal(calls.every(c => c.argv[2] === "ls" || c.argv[3] === "ls"), true);
  assert.deepEqual(readdirSync(tmp), []);
});

test("a check that fails is an error with sbx's words, and nothing runs", async () => {
  sbx.laptop = "fails";
  await assert.rejects(agentLogin(deps(), "claude", false), /couldn't check sbx for a Claude sign-in on the laptop: daemon not running/);
  assert.equal(runOf(), undefined);
});

test("laptop: says what to do, runs Claude in an empty folder with the terminal attached, then removes the sandbox and the folder", async () => {
  const outcome = await agentLogin(deps(), "claude", false);
  assert.deepEqual(outcome, { state: "signed-in" });
  const run = runOf()!;
  const folder = run.argv[5]!;
  assert.deepEqual(run.argv.slice(0, 5), ["sbx", "run", "claude", "--name", "ds9-login-abc123"]);
  assert.equal(run.argv.length, 6);
  assert.deepEqual(run.opts, { terminal: true });
  assert.ok(folder.includes("ds9-login-"), folder);
  assert.equal(existsSync(folder), false);
  assert.deepEqual(rmOf().map(c => c.argv), [["sbx", "rm", "--force", "ds9-login-abc123"]]);
  // The removal comes after the run, and the check after both.
  const order = calls.map(c => c.argv.slice(0, 3).join(" "));
  assert.deepEqual(order, ["sbx secret ls", "sbx run claude", "sbx rm --force", "sbx secret ls"]);
  assert.match(printed, /throwaway sandbox/);
  assert.match(printed, /\/login/);
  assert.match(printed, /\/exit/);
  assert.equal(readdirSync(tmp).length, 0);
});

test("laptop: a failed run still removes the sandbox and the folder, and reports no sign-in", async () => {
  sbx.run = { signs: false, code: 1 };
  const outcome = await agentLogin(deps(), "claude", false);
  assert.deepEqual(outcome, { state: "not-signed-in", interrupted: false, why: "sbx exited 1" });
  assert.deepEqual(rmOf().map(c => c.argv), [["sbx", "rm", "--force", "ds9-login-abc123"]]);
  assert.equal(existsSync(runOf()!.argv[5]!), false);

  calls = [];
  sbx.run = { signs: false, code: 0, throws: "could not start sbx" };
  const thrown = await agentLogin(deps(), "claude", false);
  assert.deepEqual(thrown, { state: "not-signed-in", interrupted: false, why: "could not start sbx" });
  assert.deepEqual(rmOf().map(c => c.argv), [["sbx", "rm", "--force", "ds9-login-abc123"]]);
  assert.equal(readdirSync(tmp).length, 0);
});

test("laptop: Ctrl-C while Claude runs doesn't end DS9 first: the sandbox and the folder are removed, and it says so", async () => {
  sbx.run = { signs: false, code: 130, interrupt: true };
  const before = process.listenerCount("SIGINT");
  const outcome = await agentLogin(deps(), "claude", false);
  assert.deepEqual(outcome, { state: "not-signed-in", interrupted: true, why: "sbx exited 130" });
  assert.deepEqual(rmOf().map(c => c.argv), [["sbx", "rm", "--force", "ds9-login-abc123"]]);
  assert.equal(existsSync(runOf()!.argv[5]!), false);
  // Ctrl-C is DS9's again afterwards.
  assert.equal(process.listenerCount("SIGINT"), before);
});

for (const signal of ["SIGTERM", "SIGHUP"] as const) {
  test(`laptop: ${signal} while Claude runs is held too, so the sandbox and the folder are still removed`, async () => {
    sbx.run = { signs: false, code: 143, interrupt: signal };
    const before = process.listenerCount(signal);
    const outcome = await agentLogin(deps(), "claude", false);
    assert.deepEqual(outcome, { state: "not-signed-in", interrupted: true, why: "sbx exited 143" });
    assert.deepEqual(rmOf().map(c => c.argv), [["sbx", "rm", "--force", "ds9-login-abc123"]]);
    assert.equal(existsSync(runOf()!.argv[5]!), false);
    assert.equal(process.listenerCount(signal), before);
  });
}

test("laptop: a sign-in made before a Ctrl-C still counts", async () => {
  sbx.run = { signs: true, code: 130, interrupt: true };
  assert.deepEqual(await agentLogin(deps(), "claude", false), { state: "signed-in" });
});

test("laptop: a removal that fails says how to remove the sandbox by hand; one already gone says nothing", async () => {
  sbx.rmFails = "daemon not running";
  await agentLogin(deps(), "claude", false);
  assert.match(printed, /Could not remove the sandbox ds9-login-abc123 \(daemon not running\)\. Remove it: sbx rm --force ds9-login-abc123/);
  printed = "";
  sbx.laptop = false;
  sbx.rmFails = "sandbox ds9-login-abc123 not found";
  await agentLogin(deps(), "claude", false);
  assert.doesNotMatch(printed, /Could not remove/);
});

test("each laptop run gets its own random sandbox name", async () => {
  sbx.run = { signs: false, code: 1 };
  const { tag: _, ...rest } = deps();
  await agentLogin(rest, "claude", false);
  await agentLogin(rest, "claude", false);
  const names = calls.filter(c => c.argv[1] === "run").map(c => c.argv[4]!);
  assert.equal(names.length, 2);
  for (const n of names) assert.match(n, /^ds9-login-[0-9a-f]{8}$/);
  assert.notEqual(names[0], names[1]);
  assert.deepEqual(rmOf().map(c => c.argv[3]), names);
});

test("cloud: runs sbx's OAuth sign-in with the terminal attached, makes no sandbox, and checks after", async () => {
  const outcome = await agentLogin(deps(), "claude", true);
  assert.deepEqual(outcome, { state: "signed-in" });
  assert.deepEqual(calls.map(c => c.argv.join(" ")), [
    "sbx --cloud secret ls --service anthropic -q",
    "sbx --cloud secret set anthropic --oauth",
    "sbx --cloud secret ls --service anthropic -q",
  ]);
  assert.deepEqual(calls[1]!.opts, { terminal: true });
  assert.match(printed, /browser/);
  assert.deepEqual(readdirSync(tmp), []);
});

test("cloud: a sign-in that didn't finish is reported", async () => {
  sbx.run = { signs: false, code: 1 };
  assert.deepEqual(await agentLogin(deps(), "claude", true), { state: "not-signed-in", interrupted: false, why: "sbx exited 1" });
});

test("the check after a run that can't list says why", async () => {
  const r: Runner = async (argv, opts) => {
    const out = await runner(argv, opts);
    if (argv[1] === "run") sbx.laptop = "fails";
    return out;
  };
  sbx.run = { signs: false, code: 0 };
  assert.deepEqual(await agentLogin(deps({ runner: r }), "claude", false),
    { state: "not-signed-in", interrupted: false, why: "DS9 couldn't check sbx for a Claude sign-in on the laptop: daemon not running" });
});

// ---- ds9 login

function io(over: Partial<Io> = {}) {
  const state = { out: "", err: "" };
  const value: Io = { stdout: s => { state.out += s; }, stderr: s => { state.err += s; }, cwd: tmp, env: {}, runner, terminal: true, ...over };
  return { io: value, out: () => state.out, err: () => state.err };
}

test("ds9 login claude with a sign-in already there says so and exits 0, terminal or not", async () => {
  sbx.laptop = true; sbx.cloud = true;
  for (const terminal of [true, false]) {
    const t = io({ terminal });
    assert.equal(await main(["login", "claude"], t.io), 0);
    assert.equal(t.out(), "sbx already has a Claude sign-in on the laptop. Nothing to do.\n");
    const c = io({ terminal });
    assert.equal(await main(["login", "claude", "--cloud"], c.io), 0);
    assert.equal(c.out(), "sbx already has a Claude sign-in in the cloud. Nothing to do.\n");
  }
  assert.equal(runOf(), undefined);
});

test("ds9 login claude needs a terminal: --json, or no terminal, is a usage error", async () => {
  const j = io();
  assert.equal(await main(["login", "claude", "--json"], j.io), 2);
  assert.match(j.err(), /ds9: login claude asks you to sign in: run it in a terminal, without --json/);
  assert.equal(calls.length, 0);
  const t = io({ terminal: false });
  assert.equal(await main(["login", "claude"], t.io), 2);
  assert.match(t.err(), /ds9: login claude asks you to sign in: run it in a terminal/);
  assert.equal(runOf(), undefined);
  const u = io({ terminal: undefined });
  assert.equal(await main(["login", "claude", "--cloud"], u.io), 2);
  assert.equal(calls.some(c => c.argv.includes("set")), false);
});

test("ds9 login claude signs in on the laptop and reports it", async () => {
  const t = io();
  assert.equal(await main(["login", "claude"], t.io), 0);
  assert.match(t.out(), /Claude opens in a throwaway sandbox/);
  assert.match(t.out(), /sbx has a Claude sign-in on the laptop now\./);
  assert.deepEqual(rmOf().map(c => c.argv.slice(0, 3)), [["sbx", "rm", "--force"]]);
});

test("ds9 login claude --cloud signs in in the cloud and reports it", async () => {
  const t = io();
  assert.equal(await main(["login", "claude", "--cloud"], t.io), 0);
  assert.ok(calls.some(c => c.argv.join(" ") === "sbx --cloud secret set anthropic --oauth"));
  assert.match(t.out(), /sbx has a Claude sign-in in the cloud now\./);
});

test("ds9 login claude with no sign-in after exits 1 and says what to try", async () => {
  sbx.run = { signs: false, code: 1 };
  const t = io();
  assert.equal(await main(["login", "claude"], t.io), 1);
  assert.match(t.err(), /ds9 login: sbx has no Claude sign-in on the laptop \(sbx exited 1\)\. Run ds9 login claude again: in Claude, type \/login/);
  const c = io();
  assert.equal(await main(["login", "claude", "--cloud"], c.io), 1);
  assert.match(c.err(), /ds9 login: sbx has no Claude sign-in in the cloud \(sbx exited 1\)\. Run ds9 login claude --cloud again and finish the sign-in in the browser/);
});

test("ds9 login claude stopped with Ctrl-C exits 130 after the removal", async () => {
  sbx.run = { signs: false, code: 130, interrupt: true };
  const t = io();
  assert.equal(await main(["login", "claude"], t.io), 130);
  assert.equal(rmOf().length, 1);
  assert.match(t.err(), /^ds9: interrupted: sbx has no Claude sign-in on the laptop\./m);
});

test("ds9 login status takes no --cloud, login takes one agent, and ds9 claude is gone", async () => {
  const s = io();
  assert.equal(await main(["login", "status", "--cloud"], s.io), 2);
  assert.match(s.err(), /login status takes no --cloud/);
  const l = io();
  assert.equal(await main(["login", "claude", "now"], l.io), 2);
  assert.match(l.err(), /login claude takes no other arguments/);
  for (const args of [["login"], ["login", "gemini"]]) {
    const u = io();
    assert.equal(await main(args, u.io), 2);
    assert.match(u.err(), /ds9: give an agent to sign in to, or status: ds9 login claude\|codex \[--cloud\], or ds9 login status\n/);
  }
  const c = io();
  assert.equal(await main(["claude", "login"], c.io), 2);
  assert.match(c.err(), /unknown command "claude"/);
  assert.equal(calls.length, 0);
});

// Setup's own folder for the throwaway sandbox, so no test writes under the real temp folder's DS9 names.
test("the folder the laptop run mounts is made under the given parent and is empty", async () => {
  const parent = join(tmp, "parent");
  mkdirSync(parent);
  let seen: string[] | undefined;
  const r: Runner = async (argv, opts) => {
    if (argv[1] === "run") seen = readdirSync(argv[5]!);
    return runner(argv, opts);
  };
  await agentLogin(deps({ runner: r, tmp: parent }), "claude", false);
  assert.deepEqual(seen, []);
  assert.deepEqual(readdirSync(parent), []);
});

// ---- Codex: sbx's ChatGPT sign-in (docs/spikes.md, "Codex as a second agent", the start and 3).
test("Codex laptop: runs Codex in a throwaway sandbox, where sbx asks to sign in to ChatGPT, then removes it", async () => {
  assert.deepEqual(await agentLogin(deps(), "codex", false), { state: "signed-in" });
  assert.deepEqual(calls.map(c => c.argv.slice(0, 3).join(" ")), ["sbx secret ls", "sbx run codex", "sbx rm --force", "sbx secret ls"]);
  assert.deepEqual(calls[0]!.argv, ["sbx", "secret", "ls", "--service", "openai", "-q"]);
  assert.deepEqual(runOf()!.opts, { terminal: true });
  assert.match(printed, /Codex opens in a throwaway sandbox/);
  assert.match(printed, /Sign in to ChatGPT now\?/);
  assert.match(printed, /localhost:1455/);
  assert.equal(readdirSync(tmp).length, 0);
});
test("Codex laptop: a failed run or Ctrl-C still removes the sandbox", async () => {
  sbx.run = { signs: false, code: 130, interrupt: true };
  assert.deepEqual(await agentLogin(deps(), "codex", false), { state: "not-signed-in", interrupted: true, why: "sbx exited 130" });
  assert.deepEqual(rmOf().map(c => c.argv), [["sbx", "rm", "--force", "ds9-login-abc123"]]);
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    calls = [];
    sbx.run = { signs: false, code: 143, interrupt: signal };
    assert.deepEqual(await agentLogin(deps(), "codex", false), { state: "not-signed-in", interrupted: true, why: "sbx exited 143" });
    assert.equal(rmOf().length, 1);
  }
});
test("Codex cloud: sbx's own OpenAI OAuth sign-in, and nothing runs when there is one", async () => {
  assert.deepEqual(await agentLogin(deps(), "codex", true), { state: "signed-in" });
  assert.deepEqual(calls.map(c => c.argv.join(" ")), [
    "sbx --cloud secret ls --service openai -q", "sbx --cloud secret set openai --oauth", "sbx --cloud secret ls --service openai -q",
  ]);
  assert.match(printed, /localhost:1455/);
  calls = [];
  assert.deepEqual(await agentLogin(deps(), "codex", true), { state: "already" });
  assert.equal(calls.length, 1);
});
test("ds9 login codex: already signed in on either side says so; a failure says how to try again", async () => {
  sbx.openai = { laptop: true, cloud: true };
  const t = io();
  assert.equal(await main(["login", "codex"], t.io), 0);
  assert.equal(t.out(), "sbx already has a Codex sign-in on the laptop. Nothing to do.\n");
  const c = io({ terminal: false });
  assert.equal(await main(["login", "codex", "--cloud"], c.io), 0);
  assert.equal(c.out(), "sbx already has a Codex sign-in in the cloud. Nothing to do.\n");
  sbx.openai = { laptop: false, cloud: false };
  sbx.run = { signs: false, code: 1 };
  const f = io();
  assert.equal(await main(["login", "codex"], f.io), 1);
  assert.match(f.err(), /ds9 login: sbx has no Codex sign-in on the laptop \(sbx exited 1\)\. Run ds9 login codex again: answer y when sbx asks to sign in to ChatGPT/);
  const g = io();
  assert.equal(await main(["login", "codex", "--cloud"], g.io), 1);
  assert.match(g.err(), /Run ds9 login codex --cloud again and finish the sign-in in the browser/);
  sbx.run = { signs: true, code: 0 };
  const ok = io();
  assert.equal(await main(["login", "codex", "--cloud"], ok.io), 0);
  assert.match(ok.out(), /sbx has a Codex sign-in in the cloud now\. Cloud sandboxes DS9 makes for Codex from now on use it\./);
});
