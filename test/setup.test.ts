import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcOptions, Runner } from "../src/proc.ts";
import { setup, TAILNET_POLICY, type Prompter, type SetupDeps, type SetupOptions } from "../src/cli/setup.ts";
import { main } from "../src/cli/main.ts";

// A laptop, as the runner sees it. Each answer reads this state, so a check after a fix sees the fix.
interface World {
  sbx: boolean; signedIn: boolean; buildx: boolean; gitName?: string; gitEmail?: string; gh: boolean; ghAuth: boolean;
  keychain: Map<string, string>; tailscale: boolean; tailscaleUp: boolean; t3Answers: boolean;
}
const DOCKER_TOKEN = "dckr_pat_abcdef0123456789";
const CLAUDE_TOKEN = "sk-ant-oat01-secretsecretsecret";
const TS_SECRET = "tskey-client-kxxxxx-secretvalue";

let dir: string;
let home: string;
let source: string;
let t3cli: string;
let world: World;
let calls: { argv: string[]; opts?: ProcOptions }[];
let printed: string;
// Each test changes what it needs. Everything in place, unless a test says otherwise.
const fullWorld = (): World => ({
  sbx: true, signedIn: true, buildx: true, gitName: "Ann Example", gitEmail: "ann@example.com", gh: true, ghAuth: true,
  keychain: new Map([["ds9-docker-username", "ann"], ["ds9-docker-pat", DOCKER_TOKEN], ["ds9-claude-token", CLAUDE_TOKEN]]),
  tailscale: true, tailscaleUp: true, t3Answers: true,
});

const missing = (program: string): never => { throw new Error(`could not start ${program}: spawn ${program} ENOENT`); };
const runner: Runner = async (argv, opts) => {
  calls.push(opts === undefined ? { argv } : { argv, opts });
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const fail = (code = 1, stderr = "") => ({ code, stdout: "", stderr });
  const [program, ...args] = argv;
  const a = args.join(" ");
  switch (program) {
    case "sbx":
      if (!world.sbx) return missing("sbx");
      if (a === "version") return ok("sbx version v0.54.1 abc\n");
      if (a === "diagnose --format json") {
        return ok(JSON.stringify({ checks: [{ id: "daemon", status: "pass" }, { id: "authentication", status: world.signedIn ? "pass" : "fail", message: world.signedIn ? "authenticated" : "not authenticated" }] }));
      }
      return fail(2, `unexpected sbx ${a}`);
    case "docker":
      if (a === "buildx version") return world.buildx ? ok("github.com/docker/buildx v0.20.0\n") : fail(1, "docker: 'buildx' is not a docker command.");
      return fail(2);
    case "git":
      if (a === "config --global user.name") return world.gitName === undefined ? fail(1) : ok(world.gitName + "\n");
      if (a === "config --global user.email") return world.gitEmail === undefined ? fail(1) : ok(world.gitEmail + "\n");
      return fail(2);
    case "gh":
      if (!world.gh) return missing("gh");
      if (a === "--version") return ok("gh version 2.80.0\n");
      if (a === "auth status") return world.ghAuth ? ok() : fail(1, "You are not logged into any GitHub hosts.");
      return fail(2);
    case "security": {
      if (args[0] === "find-generic-password" && args.length === 3) return world.keychain.has(args[2]!) ? ok("attributes\n") : fail(44);
      if (args[0] === "find-generic-password" && args[3] === "-w") return world.keychain.has(args[2]!) ? ok(world.keychain.get(args[2]!) + "\n") : fail(44);
      if (a === "-i") {
        const m = /^add-generic-password -U -s "([^"]+)" -a "([^"]+)" -w "([^"]+)"\n$/.exec(String(opts?.input ?? ""));
        if (m === null) return fail(1, "bad input");
        world.keychain.set(m[1]!, m[3]!);
        return ok();
      }
      return fail(2);
    }
    case "tailscale":
      if (!world.tailscale) return missing("tailscale");
      if (a === "status --json") return ok(JSON.stringify({ BackendState: world.tailscaleUp ? "Running" : "NeedsLogin" }));
      return fail(2);
    default:
      if (program === t3cli && a === "environment list --json") return world.t3Answers ? ok("[]\n") : fail(1, "could not reach the T3 server");
      return missing(program!);
  }
};

// Answers to give, in order. A test that runs out of answers fails, so every question asked is one the test expected.
class Answers implements Prompter {
  asked: { question: string; secret: boolean }[] = [];
  private answers: string[];
  constructor(answers: string[]) { this.answers = answers; }
  private next(question: string, secret: boolean): Promise<string | undefined> {
    this.asked.push({ question, secret });
    if (this.answers.length === 0) throw new Error(`no answer left for: ${question}`);
    return Promise.resolve(this.answers.shift());
  }
  line(question: string) { return this.next(question, false); }
  secret(question: string) { return this.next(question, true); }
}

const deps = (prompt?: Prompter, over: Partial<SetupDeps> = {}): SetupDeps => ({
  runner, env: { USER: "ann", DS9_T3_CLI: t3cli }, home, platform: "darwin", nodeVersion: "26.1.0", skillSource: source,
  out: (s: string) => { printed += s; }, ...(prompt === undefined ? {} : { prompt }), ...over,
});
const run = (prompt?: Prompter, opts: Partial<SetupOptions> = {}, over: Partial<SetupDeps> = {}) =>
  setup(deps(prompt, over), { tailnet: false, t3: false, check: false, ...opts });
const skillDir = () => join(home, ".claude", "skills", "ds9-subagents");
const writes = () => calls.filter(c => c.argv[0] === "security" && c.argv[1] === "-i");
const ran = (...argv: string[]) => calls.some(c => argv.every((x, i) => c.argv[i] === x));
const installSkill = () => run(new Answers([]));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ds9-setup-"));
  home = join(dir, "home");
  mkdirSync(home);
  source = join(dir, "install", "skills", "ds9-subagents");
  mkdirSync(join(source, "references"), { recursive: true });
  writeFileSync(join(source, "SKILL.md"), "---\nname: ds9-subagents\n---\nversion one\n");
  writeFileSync(join(source, "references", "flags.md"), "flags\n");
  t3cli = join(dir, "t3");
  writeFileSync(t3cli, "#!/bin/sh\n");
  world = fullWorld();
  calls = [];
  printed = "";
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

test("with everything in place but the skill, setup installs the skill and asks nothing", async () => {
  const prompt = new Answers([]);
  const report = await run(prompt);
  assert.equal(report.ok, true);
  assert.deepEqual(prompt.asked, []);
  assert.equal(readFileSync(join(skillDir(), "SKILL.md"), "utf8"), "---\nname: ds9-subagents\n---\nversion one\n");
  assert.equal(readFileSync(join(skillDir(), "references", "flags.md"), "utf8"), "flags\n");
  assert.deepEqual(writes(), []);
  assert.match(printed, /ds9 run -- uname -a/);
});

test("a re-run with nothing missing only reports and changes nothing", async () => {
  await installSkill();
  calls = []; printed = "";
  const prompt = new Answers([]);
  const report = await run(prompt);
  assert.equal(report.ok, true);
  assert.deepEqual(prompt.asked, []);
  assert.deepEqual(writes(), []);
  assert.ok(report.steps.every(s => s.state !== "missing"), JSON.stringify(report.steps));
  assert.match(printed, /Everything DS9 needs is in place/);
});

test("--check reports what is missing, asks nothing and changes nothing", async () => {
  world.signedIn = false;
  world.keychain.delete("ds9-claude-token");
  const prompt = new Answers([]);
  const report = await run(prompt, { check: true });
  assert.equal(report.ok, false);
  assert.deepEqual(prompt.asked, []);
  assert.deepEqual(writes(), []);
  assert.equal(existsSync(skillDir()), false);
  const state = (id: string) => report.steps.find(s => s.id === id)?.state;
  assert.equal(state("sbx-login"), "missing");
  assert.equal(state("claude-token"), "missing");
  assert.equal(state("skill"), "missing");
  assert.equal(state("docker-token"), "ok");
  assert.match(printed, /sbx login/);
  assert.match(printed, /claude setup-token/);
  assert.equal(ran("sbx", "login"), false);
});

test("with no terminal to ask in, setup asks nothing, changes nothing and reports what is missing", async () => {
  world.keychain.clear();
  const report = await run(undefined);
  assert.equal(report.ok, false);
  assert.deepEqual(writes(), []);
  assert.equal(existsSync(skillDir()), false);
  assert.equal(report.steps.find(s => s.id === "docker-token")?.state, "missing");
});

test("not on macOS, setup stops at the first step", async () => {
  const report = await run(new Answers([]), {}, { platform: "linux" });
  assert.equal(report.ok, false);
  assert.deepEqual(report.steps.map(s => [s.id, s.state]), [["macos", "missing"]]);
  assert.deepEqual(calls, []);
});

test("a missing sbx, an old Node, no buildx, no git identity and no gh are each named with the fix", async () => {
  world.sbx = false; world.buildx = false; world.gitEmail = undefined; world.gh = false;
  const report = await run(undefined, {}, { nodeVersion: "24.3.0" });
  const step = (id: string) => report.steps.find(s => s.id === id)!;
  assert.equal(step("node").state, "missing");
  assert.match(step("node").fix ?? "", /26/);
  assert.equal(step("sbx").state, "missing");
  assert.match(step("sbx").fix ?? "", /brew install docker\/tap\/sbx/);
  assert.equal(step("buildx").state, "missing");
  assert.equal(step("git").state, "missing");
  assert.match(step("git").fix ?? "", /git config --global user.email/);
  assert.equal(step("gh").state, "missing");
  assert.match(step("gh").fix ?? "", /brew install gh/);
  // With no sbx, its sign-in can't be checked, and isn't asked for twice.
  assert.equal(step("sbx-login").state, "missing");
  // The next command is the first missing step's.
  assert.match(printed, /Next: brew install node/);
});

test("gh that isn't signed in says gh auth login", async () => {
  world.ghAuth = false;
  const report = await run(undefined);
  const gh = report.steps.find(s => s.id === "gh")!;
  assert.equal(gh.state, "missing");
  assert.match(gh.fix ?? "", /gh auth login/);
});

test("sbx not signed in: setup tells the user to run sbx login, waits, then checks again", async () => {
  world.signedIn = false;
  const prompt = new Answers([""]);
  const origLine = prompt.line.bind(prompt);
  // The user signs in while setup waits.
  prompt.line = (q: string) => { world.signedIn = true; return origLine(q); };
  const report = await run(prompt);
  assert.equal(report.steps.find(s => s.id === "sbx-login")?.state, "ok");
  assert.equal(ran("sbx", "login"), false);
  assert.match(printed, /sbx login/);
  assert.match(prompt.asked[0]!.question, /Enter/);
  assert.equal(report.ok, true);
});

test("a step the user skips stays missing and setup goes on to the next", async () => {
  world.signedIn = false;
  world.keychain.delete("ds9-claude-token");
  const prompt = new Answers(["skip", ""]);
  const report = await run(prompt);
  assert.equal(report.ok, false);
  assert.equal(report.steps.find(s => s.id === "sbx-login")?.state, "missing");
  assert.equal(report.steps.find(s => s.id === "claude-token")?.state, "missing");
  assert.match(printed, /Missing: .*sbx/);
});

test("the Docker username and token are read, the token without echo, and stored in the items DS9 reads", async () => {
  world.keychain.delete("ds9-docker-username");
  world.keychain.delete("ds9-docker-pat");
  const prompt = new Answers(["ann", DOCKER_TOKEN]);
  const report = await run(prompt);
  assert.equal(report.steps.find(s => s.id === "docker-token")?.state, "ok");
  assert.deepEqual(prompt.asked.map(q => q.secret), [false, true]);
  assert.equal(world.keychain.get("ds9-docker-username"), "ann");
  assert.equal(world.keychain.get("ds9-docker-pat"), DOCKER_TOKEN);
  assert.match(printed, /personal access token/);
  assert.match(printed, /app\.docker\.com/);
  // The token goes on stdin to security, never on a command line, and is never printed.
  for (const c of calls) assert.ok(!c.argv.some(x => x.includes(DOCKER_TOKEN)), c.argv.join(" "));
  assert.equal(printed.includes(DOCKER_TOKEN), false);
});

test("replacing an existing keychain item asks first, and a no keeps it", async () => {
  world.keychain.delete("ds9-docker-pat");
  world.keychain.set("ds9-docker-username", "old");
  const prompt = new Answers(["n", DOCKER_TOKEN]);
  await run(prompt);
  assert.match(prompt.asked[0]!.question, /ds9-docker-username.*Replace/);
  assert.equal(world.keychain.get("ds9-docker-username"), "old");
  assert.equal(world.keychain.get("ds9-docker-pat"), DOCKER_TOKEN);
  assert.equal(writes().length, 1);
});

test("a yes replaces the existing item", async () => {
  world.keychain.delete("ds9-docker-pat");
  world.keychain.set("ds9-docker-username", "old");
  await run(new Answers(["y", "ann", DOCKER_TOKEN]));
  assert.equal(world.keychain.get("ds9-docker-username"), "ann");
});

test("the Claude token: setup says to run claude setup-token, reads it without echo and stores ds9-claude-token", async () => {
  world.keychain.delete("ds9-claude-token");
  const prompt = new Answers([CLAUDE_TOKEN]);
  const report = await run(prompt);
  assert.equal(report.steps.find(s => s.id === "claude-token")?.state, "ok");
  assert.deepEqual(prompt.asked.map(q => q.secret), [true]);
  assert.equal(world.keychain.get("ds9-claude-token"), CLAUDE_TOKEN);
  assert.match(printed, /claude setup-token/);
  assert.equal(printed.includes(CLAUDE_TOKEN), false);
  assert.equal(ran("claude"), false);
});

test("an empty answer stores nothing and leaves the step missing", async () => {
  world.keychain.delete("ds9-claude-token");
  const report = await run(new Answers([""]));
  assert.deepEqual(writes(), []);
  assert.equal(report.steps.find(s => s.id === "claude-token")?.state, "missing");
});

test("a value with a quote or a space is refused, and never printed", async () => {
  world.keychain.delete("ds9-claude-token");
  const bad = "sk-ant \"oops\"";
  const report = await run(new Answers([bad]));
  assert.deepEqual(writes(), []);
  assert.equal(report.steps.find(s => s.id === "claude-token")?.state, "missing");
  assert.equal(printed.includes(bad), false);
  assert.match(printed, /can't store/);
});

test("environment variables count in place of the keychain items", async () => {
  world.keychain.clear();
  const report = await run(undefined, {}, { env: { DS9_T3_CLI: t3cli, DS9_DOCKER_USERNAME: "ann", DS9_DOCKER_TOKEN: "x", CLAUDE_CODE_OAUTH_TOKEN: "y" } });
  assert.equal(report.steps.find(s => s.id === "docker-token")?.state, "ok");
  assert.equal(report.steps.find(s => s.id === "claude-token")?.state, "ok");
});

test("an older copy of the skill that DS9 installed is updated without asking", async () => {
  await installSkill();
  writeFileSync(join(source, "SKILL.md"), "version two\n");
  printed = "";
  const prompt = new Answers([]);
  const report = await run(prompt);
  assert.deepEqual(prompt.asked, []);
  assert.equal(readFileSync(join(skillDir(), "SKILL.md"), "utf8"), "version two\n");
  assert.equal(report.steps.find(s => s.id === "skill")?.state, "ok");
  assert.match(printed, /[Uu]pdated/);
});

test("--check calls an older copy of the skill missing and leaves it", async () => {
  await installSkill();
  writeFileSync(join(source, "SKILL.md"), "version two\n");
  const report = await run(undefined, { check: true });
  assert.equal(report.steps.find(s => s.id === "skill")?.state, "missing");
  assert.match(readFileSync(join(skillDir(), "SKILL.md"), "utf8"), /version one/);
});

test("a copy of the skill changed by hand is named, and replaced only on a yes", async () => {
  await installSkill();
  writeFileSync(join(skillDir(), "SKILL.md"), "my own edits\n");
  printed = "";
  const no = new Answers(["n"]);
  const kept = await run(no);
  assert.match(no.asked[0]!.question, /Replace/);
  assert.equal(readFileSync(join(skillDir(), "SKILL.md"), "utf8"), "my own edits\n");
  assert.equal(kept.steps.find(s => s.id === "skill")?.state, "note");
  assert.equal(kept.ok, true);
  await run(new Answers(["y"]));
  assert.match(readFileSync(join(skillDir(), "SKILL.md"), "utf8"), /version one/);
});

test("a symlink in the skill's place is named, left on a no, and replaced on a yes without touching its target", async () => {
  const other = join(dir, "checkout", "skills", "ds9-subagents");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "SKILL.md"), "checkout copy\n");
  mkdirSync(join(home, ".claude", "skills"), { recursive: true });
  symlinkSync(other, skillDir());
  const no = new Answers(["n"]);
  await run(no);
  assert.match(printed, /symlink/);
  assert.match(no.asked[0]!.question, /Replace/);
  assert.equal(readlinkSync(skillDir()), other);
  await run(new Answers(["y"]));
  assert.equal(lstatSync(skillDir()).isSymbolicLink(), false);
  assert.match(readFileSync(join(skillDir(), "SKILL.md"), "utf8"), /version one/);
  assert.equal(readFileSync(join(other, "SKILL.md"), "utf8"), "checkout copy\n");
});

test("a symlink to this install's own skill is in place", async () => {
  mkdirSync(join(home, ".claude", "skills"), { recursive: true });
  symlinkSync(source, skillDir());
  const report = await run(new Answers([]));
  assert.equal(report.steps.find(s => s.id === "skill")?.state, "ok");
});

test("--tailnet prints the policy, stores the OAuth client and checks tailscale is signed in", async () => {
  await installSkill();
  printed = "";
  world.tailscaleUp = false;
  const prompt = new Answers(["", "", "k123CNTRL", TS_SECRET]);
  const origLine = prompt.line.bind(prompt);
  prompt.line = (q: string) => { world.tailscaleUp = true; return origLine(q); };
  const report = await run(prompt, { tailnet: true });
  assert.match(printed, /"tag:sbx": \["autogroup:admin"\]/);
  assert.match(printed, /disable-captive-portal-detection/);
  assert.equal(world.keychain.get("ds9-tailscale-oauth-id"), "k123CNTRL");
  assert.equal(world.keychain.get("ds9-tailscale-oauth-secret"), TS_SECRET);
  assert.equal(prompt.asked.find(q => q.secret)?.question.includes("secret"), true);
  assert.equal(printed.includes(TS_SECRET), false);
  assert.equal(report.steps.find(s => s.id === "tailscale")?.state, "ok");
  assert.equal(report.steps.find(s => s.id === "tailscale-oauth")?.state, "ok");
  assert.equal(report.ok, true);
});

test("--tailnet --check reports a missing OAuth client and a tailscale that isn't signed in", async () => {
  world.tailscaleUp = false;
  const report = await run(undefined, { tailnet: true, check: true });
  assert.equal(report.steps.find(s => s.id === "tailscale")?.state, "missing");
  assert.equal(report.steps.find(s => s.id === "tailscale-oauth")?.state, "missing");
  assert.match(report.steps.find(s => s.id === "tailscale-oauth")?.fix ?? "", /ds9 setup --tailnet/);
  assert.equal(report.steps.find(s => s.id === "tailnet-policy")?.state, "note");
});

test("--t3 checks the T3 CLI and that the app answers, and includes the tailnet steps", async () => {
  await installSkill();
  world.keychain.set("ds9-tailscale-oauth-id", "k1");
  world.keychain.set("ds9-tailscale-oauth-secret", TS_SECRET);
  const report = await run(undefined, { t3: true });
  assert.equal(report.steps.find(s => s.id === "t3-cli")?.state, "ok");
  assert.equal(report.steps.find(s => s.id === "t3-app")?.state, "ok");
  assert.equal(report.steps.find(s => s.id === "tailscale-oauth")?.state, "ok");
  assert.equal(report.ok, true);
  assert.match(printed, /Linked environments/);
});

test("--t3 with no T3 CLI says where DS9 looks for it", async () => {
  rmSync(t3cli);
  const report = await run(undefined, { t3: true, check: true });
  const step = report.steps.find(s => s.id === "t3-cli")!;
  assert.equal(step.state, "missing");
  assert.match(step.fix ?? "", /DS9_T3_CLI/);
  assert.equal(report.steps.find(s => s.id === "t3-app")?.state, "missing");
});

test("ds9 setup --check --json prints the report and exits 1 when something is missing", async () => {
  world.keychain.delete("ds9-claude-token");
  const out: string[] = [];
  const code = await main(["setup", "--check", "--json"], {
    stdout: s => out.push(s), stderr: () => {}, cwd: dir, env: { USER: "ann", DS9_T3_CLI: t3cli }, runner, home, platform: "darwin",
  });
  assert.equal(code, 1);
  const report = JSON.parse(out.join(""));
  assert.equal(report.ok, false);
  assert.equal(report.steps.find((s: { id: string }) => s.id === "claude-token").state, "missing");
  assert.equal(typeof report.next, "string");
  assert.deepEqual(writes(), []);
});

test("ds9 setup with no terminal asks nothing and exits 1 when something is missing", async () => {
  world.keychain.delete("ds9-claude-token");
  const out: string[] = [];
  const code = await main(["setup"], {
    stdout: s => out.push(s), stderr: () => {}, cwd: dir, env: { USER: "ann", DS9_T3_CLI: t3cli }, runner, home, platform: "darwin",
  });
  assert.equal(code, 1);
  assert.match(out.join(""), /Missing: .*Claude token/);
  assert.deepEqual(writes(), []);
});

test("ds9 setup takes no arguments", async () => {
  const err: string[] = [];
  const code = await main(["setup", "now"], { stdout: () => {}, stderr: s => err.push(s), cwd: dir, env: {}, runner, home, platform: "darwin" });
  assert.equal(code, 2);
  assert.match(err.join(""), /setup takes no arguments/);
});

test("the policy setup prints is the one docs/setup.md gives", () => {
  const docs = readFileSync(new URL("../docs/setup.md", import.meta.url), "utf8");
  assert.ok(docs.includes(TAILNET_POLICY), "docs/setup.md and TAILNET_POLICY differ");
});
