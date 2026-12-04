import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcOptions, Runner } from "../src/proc.ts";
import { setup, SetupInterrupted, TAILNET_POLICY, type Prompter, type SetupDeps, type SetupOptions, type StepReport } from "../src/cli/setup.ts";
import { main } from "../src/cli/main.ts";
import { createDs9 } from "../src/index.ts";
import { FakeCloudApi } from "./fakes.ts";

// A laptop, as the runner sees it. Each answer reads this state, so a check after a fix sees the fix.
interface World {
  sbx: boolean; signedIn: boolean; buildx: boolean; gitName?: string; gitEmail?: string; gh: boolean; ghAuth: boolean;
  keychain: Map<string, string>; tailscale: boolean; tailscaleUp: boolean; t3Answers: boolean;
  // Each keychain item's account, when it isn't the default.
  accounts: Map<string, string>;
  // sbx's github secret, on the laptop and in the cloud. `undefined`: listing it fails.
  localGithub: boolean | undefined; cloudGithub: boolean | undefined;
  // sbx's stored Claude sign-in, on the laptop and in the cloud. `undefined`: listing it fails.
  localClaude: boolean | undefined; cloudClaude: boolean | undefined;
  // The same for Codex's.
  localCodex: boolean | undefined; cloudCodex: boolean | undefined;
  // What `sbx version` prints after "sbx version ".
  sbxVersion: string;
  // What sbx says when storing a secret fails. Undefined: it succeeds.
  secretSetFails?: string;
  // Whether the user finishes a Claude sign-in that setup starts, and whether they press Ctrl-C in it.
  loginSigns: boolean; loginInterrupt?: boolean;
  // sbx's laptop network policy, as `sbx policy ls --format json` answers. set: local-policy has its balanced rules.
  // unset: sbx says it isn't initialized. empty: the listing has no local network rule. fails: the listing fails for
  // another reason. garbled: it isn't JSON.
  policy: "set" | "unset" | "empty" | "fails" | "garbled";
  // What sbx says when `sbx policy init balanced` fails. Undefined: it succeeds.
  policyInitFails?: string;
}
const DOCKER_TOKEN = "dckr_pat_abcdef0123456789";
const CLAUDE_TOKEN = "sk-ant-oat01-secretsecretsecret";
const TS_SECRET = "tskey-client-kxxxxx-secretvalue";
const GH_TOKEN = "gho_fakeGithubToken0123456789";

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
  keychain: new Map([["ds9-docker-username", "ann"], ["ds9-docker-pat", DOCKER_TOKEN]]),
  tailscale: true, tailscaleUp: true, t3Answers: true, accounts: new Map(), localGithub: true, cloudGithub: true, localClaude: true, cloudClaude: true, localCodex: true, cloudCodex: true, sbxVersion: "v0.55.0",
  loginSigns: true, policy: "set",
});

// Rules as sbx 0.55 lists them: the implicit fallback, which is there before init, and the filesystem defaults.
const FALLBACK = { id: "default-deny-all", name: "default-deny-all", policy_name: "default-deny-all", scope: "global", applies_to: "all", resource_type: "network", decision: "deny", resources: ["**"], origin: "local", reason: "Implicit fallback when no applicable policy decides the request." };
const FS_READ = { id: "default-fs-read-allow-all", policy_id: "local-policy", scope: "global", applies_to: "all", resource_type: "filesystem:read", decision: "allow", resources: ["**"], origin: "local", provenance: { created_via: "default" } };
const BALANCED = { id: "default-ai-services", policy_id: "local-policy", scope: "global", applies_to: "all", resource_type: "network", decision: "allow", resources: ["api.anthropic.com:443"], origin: "local", provenance: { created_via: "default" } };
const policyListing = (w: World): { code: number; stdout: string; stderr: string } => {
  switch (w.policy) {
    case "set": return { code: 0, stdout: JSON.stringify({ rules: [BALANCED, FS_READ, FALLBACK] }), stderr: "" };
    case "empty": return { code: 0, stdout: JSON.stringify({ rules: [FS_READ, FALLBACK] }), stderr: "" };
    case "unset": return { code: 1, stdout: "", stderr: "error: the global network policy is not initialized\n  try: sbx policy init <allow-all|balanced|deny-all>\n" };
    case "fails": return { code: 1, stdout: "", stderr: "error: cannot connect to sandboxd\n" };
    case "garbled": return { code: 0, stdout: "POLICY  SOURCE\n", stderr: "" };
  }
};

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
      if (a === "version") return ok(`sbx version ${world.sbxVersion} abc (build 1.1)\n`);
      if (a === "secret ls --service github -q") return world.localGithub === undefined ? fail(1, "cannot list secrets") : ok(world.localGithub ? "github\n" : "");
      if (a === "--cloud secret ls --service github -q") return world.cloudGithub === undefined ? fail(1, "cannot list secrets") : ok(world.cloudGithub ? "github\n" : "");
      if (a === "secret ls --service anthropic -q") return world.localClaude === undefined ? fail(1, "cannot list secrets") : ok(world.localClaude ? "anthropic\n" : "");
      if (a === "--cloud secret ls --service anthropic -q") return world.cloudClaude === undefined ? fail(1, "cannot list secrets") : ok(world.cloudClaude ? "anthropic\n" : "");
      if (a === "secret ls --service openai -q") return world.localCodex === undefined ? fail(1, "cannot list secrets") : ok(world.localCodex ? "openai\n" : "");
      if (a === "--cloud secret ls --service openai -q") return world.cloudCodex === undefined ? fail(1, "cannot list secrets") : ok(world.cloudCodex ? "openai\n" : "");
      if (a === "secret set github" || a === "--cloud secret set github") {
        if (world.secretSetFails !== undefined) return fail(1, world.secretSetFails);
        if (String(opts?.input ?? "") !== GH_TOKEN + "\n") return fail(1, "no token on stdin");
        if (a.startsWith("--cloud")) world.cloudGithub = true; else world.localGithub = true;
        return ok("Secret stored\n");
      }
      // The Claude sign-in runs ds9 login claude makes: the user signs in unless the world says they don't.
      if (args[0] === "run" && args[1] === "claude") {
        if (world.loginInterrupt === true) { process.emit("SIGINT"); return fail(130, ""); }
        if (world.loginSigns) world.localClaude = true;
        return ok();
      }
      if (a === "--cloud secret set anthropic --oauth") {
        if (world.loginSigns) world.cloudClaude = true;
        return ok();
      }
      if (args[0] === "run" && args[1] === "codex") {
        if (world.loginSigns) world.localCodex = true;
        return ok();
      }
      if (a === "--cloud secret set openai --oauth") {
        if (world.loginSigns) world.cloudCodex = true;
        return ok();
      }
      if (args[0] === "rm" && args[1] === "--force") return ok();
      if (a === "policy ls --format json") return policyListing(world);
      if (a === "policy init balanced") {
        if (world.policyInitFails !== undefined) return fail(1, world.policyInitFails);
        world.policy = "set";
        return ok("Global network policy initialized: balanced\n");
      }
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
      if (a === "auth token") return world.ghAuth ? ok(GH_TOKEN + "\n") : fail(1, "no oauth token found");
      return fail(2);
    case "security": {
      if (args[0] === "find-generic-password" && args.length === 3) {
        return world.keychain.has(args[2]!) ? ok(`attributes:\n    "acct"<blob>="${world.accounts.get(args[2]!) ?? "ann"}"\n    "svce"<blob>="${args[2]}"\n`) : fail(44);
      }
      if (args[0] === "find-generic-password" && args[3] === "-w") return world.keychain.has(args[2]!) ? ok(world.keychain.get(args[2]!) + "\n") : fail(44);
      if (a === "-i") {
        const m = /^add-generic-password -U -s "([^"]+)" -a "([^"]+)" -w "([^"]+)"\n$/.exec(String(opts?.input ?? ""));
        if (m === null) return fail(1, "bad input");
        world.keychain.set(m[1]!, m[3]!);
        world.accounts.set(m[1]!, m[2]!);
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
  setup(deps(prompt, over), { tailnet: false, t3: false, check: false, replaceSkill: false, ...opts });
const skillDir = () => join(home, ".claude", "skills", "ds9-subagents");
const codexSkillDir = () => join(home, ".agents", "skills", "ds9-subagents");
// The answer to "Change the agents you use?", which an interactive run asks once the agents are chosen: keep them.
const KEEP = "";
const CHANGE = "Change the agents you use? [y/N] ";
// What a run asked, past the question about the agents.
const others = (p: { asked: { question: string; secret: boolean }[] }) => p.asked.filter(q => q.question !== CHANGE);
const writes = () => calls.filter(c => c.argv[0] === "security" && c.argv[1] === "-i");
const ran = (...argv: string[]) => calls.some(c => argv.every((x, i) => c.argv[i] === x));
const installSkill = () => run(new Answers([KEEP]));
// DS9's own folder in the test home, where setup records the agents.
const configFile = () => join(home, ".ds9", "config.json");
const choose = (config: unknown) => { mkdirSync(join(home, ".ds9"), { recursive: true }); writeFileSync(configFile(), JSON.stringify(config)); };
const config = () => JSON.parse(readFileSync(configFile(), "utf8"));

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
  // Most tests are of a Claude user who has chosen already.
  choose({ agents: ["claude"], preferredAgent: "claude" });
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

test("with everything in place but the skill, setup installs the skill and asks nothing", async () => {
  const prompt = new Answers([KEEP]);
  const report = await run(prompt);
  assert.equal(report.ok, true);
  assert.deepEqual(others(prompt), []);
  assert.equal(readFileSync(join(skillDir(), "SKILL.md"), "utf8"), "---\nname: ds9-subagents\n---\nversion one\n");
  assert.equal(readFileSync(join(skillDir(), "references", "flags.md"), "utf8"), "flags\n");
  assert.deepEqual(writes(), []);
  assert.match(printed, /ds9 run --agent claude -- uname -a/);
});

test("a re-run with nothing missing only reports and changes nothing", async () => {
  await installSkill();
  calls = []; printed = "";
  const prompt = new Answers([KEEP]);
  const report = await run(prompt);
  assert.equal(report.ok, true);
  assert.deepEqual(others(prompt), []);
  assert.deepEqual(writes(), []);
  assert.ok(report.steps.every(s => s.state !== "missing"), JSON.stringify(report.steps));
  assert.match(printed, /Everything DS9 needs is in place/);
});

test("--check reports what is missing, asks nothing and changes nothing", async () => {
  world.signedIn = false;
  world.localClaude = false;
  const prompt = new Answers([KEEP]);
  const report = await run(prompt, { check: true });
  assert.equal(report.ok, false);
  assert.deepEqual(others(prompt), []);
  assert.deepEqual(writes(), []);
  assert.equal(existsSync(skillDir()), false);
  const state = (id: string) => report.steps.find(s => s.id === id)?.state;
  assert.equal(state("sbx-login"), "missing");
  assert.equal(state("claude-signin"), "missing");
  assert.equal(state("skill"), "missing");
  assert.equal(state("docker-token"), "ok");
  assert.match(printed, /sbx login/);
  assert.match(printed, /ds9 login claude/);
  assert.doesNotMatch(printed, /setup-token/);
  assert.equal(ran("sbx", "login"), false);
  assert.equal(ran("sbx", "run"), false);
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
  const report = await run(new Answers([KEEP]), {}, { platform: "linux" });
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
  const prompt = new Answers([KEEP, ""]);
  const origLine = prompt.line.bind(prompt);
  // The user signs in while setup waits.
  prompt.line = (q: string) => { if (q !== CHANGE) world.signedIn = true; return origLine(q); };
  const report = await run(prompt);
  assert.equal(report.steps.find(s => s.id === "sbx-login")?.state, "ok");
  assert.equal(ran("sbx", "login"), false);
  assert.match(printed, /sbx login/);
  assert.match(others(prompt)[0]!.question, /Press Enter to check again/);
  assert.equal(report.ok, true);
});

test("a step the user skips stays missing and setup goes on to the next", async () => {
  world.signedIn = false;
  world.localClaude = false;
  const prompt = new Answers([KEEP, "", ""]);
  const report = await run(prompt);
  assert.equal(report.ok, false);
  assert.equal(report.steps.find(s => s.id === "sbx-login")?.state, "missing");
  assert.equal(report.steps.find(s => s.id === "claude-signin")?.state, "missing");
  assert.match(printed, /Missing: .*sbx/);
});

test("the Docker username and token are read, the token without echo, and stored in the items DS9 reads", async () => {
  world.keychain.delete("ds9-docker-username");
  world.keychain.delete("ds9-docker-pat");
  const prompt = new Answers([KEEP, "ann", DOCKER_TOKEN]);
  const report = await run(prompt);
  assert.equal(report.steps.find(s => s.id === "docker-token")?.state, "ok");
  assert.deepEqual(others(prompt).map(q => q.secret), [false, true]);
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
  const prompt = new Answers([KEEP, "n", DOCKER_TOKEN]);
  await run(prompt);
  assert.match(others(prompt)[0]!.question, /ds9-docker-username.*Replace/);
  assert.equal(world.keychain.get("ds9-docker-username"), "old");
  assert.equal(world.keychain.get("ds9-docker-pat"), DOCKER_TOKEN);
  assert.equal(writes().length, 1);
});

test("a yes replaces the existing item", async () => {
  world.keychain.delete("ds9-docker-pat");
  world.keychain.set("ds9-docker-username", "old");
  await run(new Answers([KEEP, "y", "ann", DOCKER_TOKEN]));
  assert.equal(world.keychain.get("ds9-docker-username"), "ann");
});

test("a replace keeps the account the item was made with, so it updates that item", async () => {
  world.keychain.delete("ds9-docker-pat");
  world.keychain.set("ds9-docker-username", "old");
  world.accounts.set("ds9-docker-username", "someone-else");
  await run(new Answers([KEEP, "y", "ann", DOCKER_TOKEN]));
  const input = String(writes()[0]?.opts?.input ?? "");
  assert.match(input, /-s "ds9-docker-username" -a "someone-else"/);
  // A new item takes the user's name.
  assert.match(String(writes()[1]?.opts?.input ?? ""), /-s "ds9-docker-pat" -a "ann"/);
});

test("a failed keychain write prints only the redacted message, never the value", async () => {
  world.keychain.delete("ds9-docker-pat");
  const failing: Runner = async (argv, opts) => {
    if (argv[0] === "security" && argv[1] === "-i") { calls.push({ argv }); return { code: 1, stdout: "", stderr: `could not add ${DOCKER_TOKEN}` }; }
    return runner(argv, opts);
  };
  const report = await run(new Answers([KEEP, "n", DOCKER_TOKEN]), {}, { runner: failing });
  assert.equal(printed.includes(DOCKER_TOKEN), false);
  assert.match(printed, /security exited 1 storing ds9-docker-pat: could not add <redacted>/);
  assert.equal(report.steps.find(s => s.id === "docker-token")?.state, "missing");
});

// The Claude sign-in: sbx's own, on the laptop and in the cloud. Setup asks for them, never for a token.
const claudeStep = (r: { steps: StepReport[] }) => r.steps.find(s => s.id === "claude-signin")!;
const logins = () => calls.filter(c => c.argv[0] === "sbx" && (c.argv[1] === "run" || c.argv.join(" ") === "sbx --cloud secret set anthropic --oauth"));

test("the Claude sign-in: with sbx's sign-in on both sides the step is in place, and nothing is asked", async () => {
  const prompt = new Answers([KEEP]);
  const report = await run(prompt);
  const step = claudeStep(report);
  assert.deepEqual([step.title, step.state, step.detail], ["Claude sign-in", "ok", "sbx has a Claude sign-in on the laptop and in the cloud"]);
  assert.deepEqual(others(prompt), []);
  assert.deepEqual(logins(), []);
});

test("the Claude sign-in: a missing side asks, runs ds9 login claude's sign-in for it, and checks again", async () => {
  world.localClaude = false;
  let paused = 0;
  const prompt = new Answers([KEEP, "y"]);
  const report = await run(Object.assign(prompt, { pause: () => { paused += 1; } }));
  assert.match(others(prompt)[0]!.question, /Sign in to Claude on the laptop now\? \[Y\/n\] /);
  assert.equal(claudeStep(report).state, "ok");
  assert.equal(report.ok, true);
  const run1 = logins();
  assert.equal(run1.length, 1);
  assert.deepEqual(run1[0]!.argv.slice(0, 4), ["sbx", "run", "claude", "--name"]);
  assert.deepEqual(run1[0]!.opts, { terminal: true });
  const name = run1[0]!.argv[4]!;
  assert.match(name, /^ds9-login-[0-9a-f]{8}$/);
  // The throwaway sandbox is removed by its name, and setup let go of the terminal while Claude had it.
  assert.ok(ran("sbx", "rm", "--force", name));
  assert.equal(paused, 1);
  assert.match(printed, /ds9 login claude/);
  assert.match(printed, /\/login/);
});

test("the Claude sign-in: the cloud side runs sbx's cloud sign-in, and both sides are asked for in turn", async () => {
  world.cloudClaude = false;
  let report = await run(new Answers([KEEP, ""]));
  assert.deepEqual(logins().map(c => c.argv.join(" ")), ["sbx --cloud secret set anthropic --oauth"]);
  assert.equal(claudeStep(report).state, "ok");

  world.localClaude = false; world.cloudClaude = false;
  calls = [];
  const prompt = new Answers([KEEP, "y", "y"]);
  report = await run(prompt);
  assert.deepEqual(others(prompt).map(q => q.question), ["Sign in to Claude on the laptop now? [Y/n] ", "Sign in to Claude in the cloud now? [Y/n] "]);
  assert.equal(logins().length, 2);
  assert.equal(claudeStep(report).state, "ok");
});

test("the Claude sign-in: Ctrl-C during the sign-in ends setup, as it does at a prompt, and the sandbox is still removed", async () => {
  world.localClaude = false; world.loginInterrupt = true;
  await assert.rejects(run(new Answers([KEEP, "y"])), SetupInterrupted);
  const name = logins()[0]!.argv[4]!;
  assert.ok(ran("sbx", "rm", "--force", name));
});

test("the Claude sign-in: a no runs nothing, and a sign-in the user doesn't finish leaves the step missing", async () => {
  world.localClaude = false;
  let report = await run(new Answers([KEEP, "n"]));
  assert.deepEqual(logins(), []);
  assert.equal(claudeStep(report).state, "missing");
  assert.equal(report.ok, false);

  world.loginSigns = false;
  report = await run(new Answers([KEEP, "y"]));
  assert.equal(logins().length, 1);
  assert.equal(claudeStep(report).state, "missing");
  assert.match(printed, /sbx has no Claude sign-in on the laptop/);
});

test("the Claude sign-in: missing, it names ds9 login claude for each side, and --check runs nothing", async () => {
  world.localClaude = false; world.cloudClaude = false;
  const report = await run(new Answers([KEEP]), { check: true });
  const step = claudeStep(report);
  assert.equal(step.state, "missing");
  assert.match(step.detail, /sbx has no Claude sign-in on the laptop or in the cloud/);
  assert.match(step.fix ?? "", /^ds9 login claude$/m);
  assert.match(step.fix ?? "", /^ds9 login claude --cloud$/m);
  assert.equal(report.next, "ds9 login claude");
  assert.deepEqual(logins(), []);

  world.localClaude = true;
  const cloudOnly = await run(undefined);
  assert.equal(cloudOnly.next, "ds9 login claude --cloud");
  assert.deepEqual(logins(), []);
});

// DS9 uses no Claude token. One an older DS9 left is named with the command to remove it, and never read or removed.
const OLD_ITEM_NOTE = "The keychain item ds9-claude-token holds the Claude token an older DS9 used. DS9 no longer reads it. To remove it: security delete-generic-password -s ds9-claude-token";
const OLD_SECRET_NOTE = "The Docker cloud account has ds9-claude, the Claude sign-in an older DS9 stored. DS9 no longer uses it. To remove it: sbx --cloud secret rm ds9-claude";
const tokenRead = () => calls.some(c => c.argv[0] === "security" && (c.argv.includes("-w") || c.argv[1] === "delete-generic-password") && c.argv.includes("ds9-claude-token"));

test("the Claude sign-in: a Claude token doesn't stand in for it, and one an older DS9 left is a note with how to remove it", async () => {
  world.localClaude = false;
  world.keychain.set("ds9-claude-token", CLAUDE_TOKEN);
  let report = await run(new Answers([KEEP]), { check: true }, { env: { USER: "ann", DS9_T3_CLI: t3cli, CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN } });
  assert.equal(claudeStep(report).state, "missing");
  assert.equal(report.next, "ds9 login claude");
  assert.ok((claudeStep(report).fix ?? "").includes(OLD_ITEM_NOTE), claudeStep(report).fix);
  assert.doesNotMatch(claudeStep(report).fix ?? "", /CLAUDE_CODE_OAUTH_TOKEN|setup-token|fallback/);
  assert.equal(printed.includes(CLAUDE_TOKEN), false);
  // Its value is never read, and it is never removed.
  assert.equal(tokenRead(), false);
  assert.equal(world.keychain.has("ds9-claude-token"), true);

  // Both sides signed in: the step is in place, with the note.
  world.localClaude = true;
  report = await run(new Answers([KEEP]), { check: true });
  assert.deepEqual([claudeStep(report).state, claudeStep(report).fix], ["note", OLD_ITEM_NOTE]);
  assert.equal(tokenRead(), false);
});

test("the Claude sign-in: DS9's old ds9-claude in the cloud account is a note with how to remove it, and is never removed", async () => {
  let asked = 0;
  const report = await run(new Answers([KEEP]), { check: true }, { cloudClaude: async () => { asked++; return ["my-claude", "ds9-claude"]; } });
  assert.equal(asked, 1);
  assert.deepEqual([claudeStep(report).state, claudeStep(report).fix], ["note", OLD_SECRET_NOTE]);
  assert.match(claudeStep(report).detail ?? "", /An older DS9 left Claude credentials it no longer uses/);
  assert.equal(calls.some(c => c.argv.includes("rm") && c.argv.includes("ds9-claude")), false);
  // Another sign-in that isn't sbx's is no leftover of DS9's: nothing to say here.
  const other = await run(new Answers([KEEP]), { check: true }, { cloudClaude: async () => ["my-claude"] });
  assert.equal(claudeStep(other).state, "ok");
  // A cloud check that fails says nothing of leftovers.
  const failed = await run(new Answers([KEEP]), { check: true }, { cloudClaude: async () => { throw new Error("down"); } });
  assert.equal(claudeStep(failed).state, "ok");
});

test("the Claude sign-in: without the Docker token the cloud account isn't asked for leftovers", async () => {
  world.keychain.delete("ds9-docker-pat");
  let asked = 0;
  await run(new Answers([KEEP]), { check: true }, { cloudClaude: async () => { asked++; return ["ds9-claude"]; } });
  assert.equal(asked, 0);
});

test("the Claude sign-in: the cloud side waits for the Docker token, and the laptop side for sbx login", async () => {
  world.cloudClaude = false;
  world.keychain.delete("ds9-docker-username"); world.keychain.delete("ds9-docker-pat");
  // The two answers are the Docker step's, left empty.
  let prompt = new Answers([KEEP, "", ""]);
  let report = await run(prompt);
  assert.equal(others(prompt).length, 2);
  assert.deepEqual(logins(), []);
  assert.equal(claudeStep(report).state, "missing");
  assert.match(claudeStep(report).fix ?? "", /Docker token/);

  world = fullWorld();
  world.signedIn = false; world.localClaude = false;
  calls = [];
  // The one answer is the sbx login step's wait.
  prompt = new Answers([KEEP, ""]);
  report = await run(prompt);
  assert.equal(others(prompt).length, 1);
  assert.deepEqual(logins(), []);
  assert.match(claudeStep(report).fix ?? "", /sbx login/);
});

test("the Claude sign-in: a listing that fails counts as none", async () => {
  world.localClaude = undefined;
  const report = await run(undefined);
  assert.equal(claudeStep(report).state, "missing");
  assert.match(claudeStep(report).detail, /couldn't list/);
});

test("an empty answer stores nothing and leaves the step missing", async () => {
  world.keychain.delete("ds9-docker-pat");
  const report = await run(new Answers([KEEP, "n", ""]));
  assert.deepEqual(writes(), []);
  assert.equal(report.steps.find(s => s.id === "docker-token")?.state, "missing");
});

test("a value with a quote or a space is refused, and never printed", async () => {
  world.keychain.delete("ds9-docker-pat");
  const bad = "dckr \"oops\"";
  const report = await run(new Answers([KEEP, "n", bad]));
  assert.deepEqual(writes(), []);
  assert.equal(report.steps.find(s => s.id === "docker-token")?.state, "missing");
  assert.equal(printed.includes(bad), false);
  assert.match(printed, /can't store/);
});

test("environment variables count in place of the keychain items", async () => {
  world.keychain.clear();
  const report = await run(undefined, {}, { env: { DS9_T3_CLI: t3cli, DS9_DOCKER_USERNAME: "ann", DS9_DOCKER_TOKEN: "x" } });
  assert.equal(report.steps.find(s => s.id === "docker-token")?.state, "ok");
});

test("an older copy of the skill that DS9 installed is updated without asking", async () => {
  await installSkill();
  writeFileSync(join(source, "SKILL.md"), "version two\n");
  printed = "";
  const prompt = new Answers([KEEP]);
  const report = await run(prompt);
  assert.deepEqual(others(prompt), []);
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

test("a copy of the skill changed by hand is a note, asks nothing, and is replaced only with --replace-skill", async () => {
  await installSkill();
  writeFileSync(join(skillDir(), "SKILL.md"), "my own edits\n");
  printed = "";
  const prompt = new Answers([KEEP]);
  const kept = await run(prompt);
  assert.deepEqual(others(prompt), []);
  assert.equal(readFileSync(join(skillDir(), "SKILL.md"), "utf8"), "my own edits\n");
  assert.equal(kept.steps.find(s => s.id === "skill")?.state, "note");
  assert.match(kept.steps.find(s => s.id === "skill")?.fix ?? "", /ds9 setup --replace-skill/);
  assert.equal(kept.ok, true);
  await run(new Answers([KEEP]), { replaceSkill: true });
  assert.match(readFileSync(join(skillDir(), "SKILL.md"), "utf8"), /version one/);
});

test("a symlink in the skill's place is a note on every run, and --replace-skill replaces it without touching its target", async () => {
  const other = join(dir, "checkout", "skills", "ds9-subagents");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "SKILL.md"), "checkout copy\n");
  mkdirSync(join(home, ".claude", "skills"), { recursive: true });
  symlinkSync(other, skillDir());
  for (let i = 0; i < 2; i++) {
    const prompt = new Answers([KEEP]);
    const report = await run(prompt);
    assert.deepEqual(others(prompt), []);
    assert.equal(report.steps.find(s => s.id === "skill")?.state, "note");
    assert.equal(report.ok, true);
  }
  assert.match(printed, /symlink/);
  assert.equal(readlinkSync(skillDir()), other);
  // --check never replaces, even with the flag.
  await run(undefined, { check: true, replaceSkill: true });
  assert.equal(readlinkSync(skillDir()), other);
  const report = await run(new Answers([KEEP]), { replaceSkill: true });
  assert.equal(report.steps.find(s => s.id === "skill")?.state, "ok");
  assert.equal(lstatSync(skillDir()).isSymbolicLink(), false);
  assert.match(readFileSync(join(skillDir(), "SKILL.md"), "utf8"), /version one/);
  assert.equal(readFileSync(join(other, "SKILL.md"), "utf8"), "checkout copy\n");
});

test("an install with no skill to copy reports the skill missing, and the rest of setup still runs", async () => {
  const gone = join(dir, "nowhere", "ds9-subagents");
  for (const opts of [{ check: true }, {}]) {
    printed = "";
    const report = await run(opts.check ? undefined : new Answers([KEEP]), opts, { skillSource: gone });
    const skill = report.steps.find(s => s.id === "skill")!;
    assert.equal(skill.state, "missing");
    assert.match(skill.detail, /no skills\/ds9-subagents/);
    assert.match(skill.fix ?? "", /[Rr]einstall/);
    assert.equal(existsSync(skillDir()), false);
  }
  // A symlink in place, with no source to compare it to, is the same.
  mkdirSync(join(home, ".claude", "skills"), { recursive: true });
  symlinkSync(join(dir, "elsewhere"), skillDir());
  const report = await run(undefined, { check: true }, { skillSource: gone });
  assert.equal(report.steps.find(s => s.id === "skill")?.state, "missing");
});

test("installing the skill stages the copy outside ~/.claude/skills, and clears a copy an interrupt left there", async () => {
  mkdirSync(join(home, ".claude", "skills", "ds9-subagents.ds9-new"), { recursive: true });
  writeFileSync(join(home, ".claude", "skills", "ds9-subagents.ds9-new", "SKILL.md"), "half a copy\n");
  await installSkill();
  assert.equal(existsSync(join(home, ".claude", "skills", "ds9-subagents.ds9-new")), false);
  assert.deepEqual(readdirSync(join(home, ".claude", "skills")), ["ds9-subagents"]);
});

test("a symlink to this install's own skill is in place", async () => {
  mkdirSync(join(home, ".claude", "skills"), { recursive: true });
  symlinkSync(source, skillDir());
  const report = await run(new Answers([KEEP]));
  assert.equal(report.steps.find(s => s.id === "skill")?.state, "ok");
});

test("--tailnet prints the policy, stores the OAuth client and checks tailscale is signed in", async () => {
  await installSkill();
  printed = "";
  world.tailscaleUp = false;
  const prompt = new Answers([KEEP, "", "", "k123CNTRL", TS_SECRET]);
  const origLine = prompt.line.bind(prompt);
  prompt.line = (q: string) => { if (q !== CHANGE) world.tailscaleUp = true; return origLine(q); };
  const report = await run(prompt, { tailnet: true });
  assert.match(printed, /"tag:sbx": \["autogroup:admin"\]/);
  assert.match(printed, /disable-captive-portal-detection/);
  assert.equal(world.keychain.get("ds9-tailscale-oauth-id"), "k123CNTRL");
  assert.equal(world.keychain.get("ds9-tailscale-oauth-secret"), TS_SECRET);
  assert.equal(others(prompt).find(q => q.secret)?.question.includes("secret"), true);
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
  world.localClaude = false;
  const out: string[] = [];
  const code = await main(["setup", "--check", "--json"], {
    stdout: s => out.push(s), stderr: () => {}, cwd: dir, env: { USER: "ann", DS9_T3_CLI: t3cli }, runner, home, platform: "darwin", ds9: createDs9({ cloudApi: new FakeCloudApi(), runner, home }),
  });
  assert.equal(code, 1);
  const report = JSON.parse(out.join(""));
  assert.equal(report.ok, false);
  assert.equal(report.steps.find((s: { id: string }) => s.id === "claude-signin").state, "missing");
  assert.equal(typeof report.next, "string");
  assert.deepEqual(writes(), []);
});

test("ds9 setup with no terminal asks nothing and exits 1 when something is missing", async () => {
  world.localClaude = false;
  const out: string[] = [];
  const code = await main(["setup"], {
    stdout: s => out.push(s), stderr: () => {}, cwd: dir, env: { USER: "ann", DS9_T3_CLI: t3cli }, runner, home, platform: "darwin", ds9: createDs9({ cloudApi: new FakeCloudApi(), runner, home }),
  });
  assert.equal(code, 1);
  assert.match(out.join(""), /Missing: .*Claude sign-in/);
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

test("Ctrl-C at a prompt stops ds9 setup with exit 130 and one line, and the prompter is closed", async () => {
  world.keychain.delete("ds9-docker-pat");
  let closed = false;
  const prompt: Prompter = {
    line: () => Promise.reject(new SetupInterrupted()),
    secret: () => Promise.reject(new SetupInterrupted()),
    close: () => { closed = true; },
  };
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["setup"], {
    stdout: s => out.push(s), stderr: s => err.push(s), cwd: dir, env: { USER: "ann", DS9_T3_CLI: t3cli }, runner, home, platform: "darwin", ds9: createDs9({ cloudApi: new FakeCloudApi(), runner, home }), prompt,
  });
  assert.equal(code, 130);
  assert.equal(err.join("").trim().split("\n").length, 1);
  assert.match(err.join(""), /stopped/);
  assert.equal(closed, true);
  assert.deepEqual(writes(), []);
});

// The GitHub token for sandboxes: sbx's github secret, on the laptop and in the cloud.
const github = (r: { steps: { id: string; state: string; detail: string; fix?: string }[] }) => r.steps.find(s => s.id === "github-secret")!;
const secretSets = () => calls.filter(c => c.argv[0] === "sbx" && c.argv.includes("set"));

test("with sbx's github secret on the laptop and in the cloud, setup reports it and stores nothing", async () => {
  const report = await run(new Answers([KEEP]));
  assert.equal(github(report).state, "ok");
  assert.deepEqual(secretSets(), []);
  assert.equal(ran("gh", "auth", "token"), false);
});

test("a missing github secret is stored from gh's token on a yes, through stdin only", async () => {
  world.localGithub = false;
  world.cloudGithub = false;
  const prompt = new Answers([KEEP, ""]);
  const report = await run(prompt);
  assert.match(others(prompt)[0]!.question, /Store your GitHub token for sandboxes\? \[Y\/n\]/);
  assert.equal(github(report).state, "ok");
  assert.equal(world.localGithub, true);
  assert.equal(world.cloudGithub, true);
  assert.deepEqual(secretSets().map(c => c.argv.join(" ")), ["sbx secret set github", "sbx --cloud secret set github"]);
  for (const c of calls) assert.ok(!c.argv.some(x => x.includes(GH_TOKEN)), c.argv.join(" "));
  assert.equal(printed.includes(GH_TOKEN), false);
  assert.equal(report.ok, true);
});

test("only the side that lacks the github secret is stored; one that is there is never replaced", async () => {
  world.cloudGithub = false;
  const report = await run(new Answers([KEEP, "y"]));
  assert.deepEqual(secretSets().map(c => c.argv.join(" ")), ["sbx --cloud secret set github"]);
  assert.equal(github(report).state, "ok");
});

test("a no leaves the github secret missing, and nothing is stored", async () => {
  world.localGithub = false;
  const report = await run(new Answers([KEEP, "n"]));
  assert.deepEqual(secretSets(), []);
  assert.equal(ran("gh", "auth", "token"), false);
  assert.equal(github(report).state, "missing");
  assert.equal(report.ok, false);
});

test("--check and a run with no terminal report a missing github secret with the commands, and store nothing", async () => {
  world.localGithub = false;
  world.cloudGithub = false;
  for (const prompt of [undefined, new Answers([KEEP])]) {
    printed = ""; calls = [];
    const report = await run(prompt, { check: prompt !== undefined });
    const step = github(report);
    assert.equal(step.state, "missing");
    assert.match(step.detail, /laptop.*cloud/);
    assert.match(step.fix ?? "", /gh auth token \| sbx secret set github/);
    assert.match(step.fix ?? "", /gh auth token \| sbx --cloud secret set github/);
    assert.deepEqual(secretSets(), []);
    assert.equal(ran("gh", "auth", "token"), false);
  }
});

test("with gh not signed in, setup doesn't offer to store the github secret", async () => {
  world.ghAuth = false;
  world.localGithub = false;
  // The one answer is for the gh step's wait.
  const prompt = new Answers([KEEP, ""]);
  const report = await run(prompt);
  assert.equal(others(prompt).length, 1);
  assert.equal(github(report).state, "missing");
  assert.match(github(report).fix ?? "", /gh auth login/);
  assert.deepEqual(secretSets(), []);
});

test("a failed store of the github secret prints sbx's words with the token taken out", async () => {
  world.localGithub = false;
  world.secretSetFails = `rejected token ${GH_TOKEN}`;
  const report = await run(new Answers([KEEP, ""]));
  assert.equal(printed.includes(GH_TOKEN), false);
  assert.match(printed, /sbx secret set github exited 1: rejected token <redacted>/);
  assert.equal(github(report).state, "missing");
});

test("when sbx can't list its secrets, the github step is a note and nothing is stored", async () => {
  world.cloudGithub = undefined;
  const report = await run(new Answers([KEEP]));
  const step = github(report);
  assert.equal(step.state, "note");
  assert.match(step.detail, /couldn't list/);
  assert.deepEqual(secretSets(), []);
});

test("--json includes the github step", async () => {
  world.cloudGithub = false;
  const out: string[] = [];
  const code = await main(["setup", "--json"], {
    stdout: s => out.push(s), stderr: () => {}, cwd: dir, env: { USER: "ann", DS9_T3_CLI: t3cli }, runner, home, platform: "darwin", ds9: createDs9({ cloudApi: new FakeCloudApi(), runner, home }),
  });
  assert.equal(code, 1);
  const report = JSON.parse(out.join(""));
  assert.equal(report.steps.find((s: { id: string }) => s.id === "github-secret").state, "missing");
  assert.deepEqual(secretSets(), []);
});

test("an sbx older than 0.55 is missing, with the upgrade to run", async () => {
  world.sbxVersion = "v0.54.1";
  const report = await run(new Answers([KEEP]), { check: true });
  const step = report.steps.find(s => s.id === "sbx")!;
  assert.equal(step.state, "missing");
  assert.match(step.detail, /0\.54\.1 is too old: DS9 needs 0\.55\.0 or newer/);
  assert.match(step.fix ?? "", /brew upgrade --cask docker\/tap\/sbx/);
  // The later sbx steps still run against the old sbx.
  assert.equal(report.steps.find(s => s.id === "sbx-login")?.state, "ok");
});

test("sbx 0.55.0 and newer, nightly builds included, are in place", async () => {
  for (const v of ["v0.55.0", "v0.56.2", "v1.0.0", "v0.55.1-nightly.3"]) {
    world.sbxVersion = v;
    const report = await run(new Answers([KEEP]), { check: true });
    const step = report.steps.find(s => s.id === "sbx")!;
    assert.equal(step.state, "ok", v);
    assert.equal(step.detail, v);
  }
});

// sbx's laptop network policy: set once, before any sandbox. DS9 opens or restricts each sandbox on top of it.
const policyStep = (r: { steps: StepReport[] }) => r.steps.find(s => s.id === "sbx-policy")!;
const inits = () => calls.filter(c => c.argv[0] === "sbx" && c.argv[1] === "policy" && c.argv[2] !== "ls");

test("the sbx network policy: set, the step is in place, comes after the sbx sign-in, and nothing is asked or run", async () => {
  const prompt = new Answers([KEEP]);
  const report = await run(prompt);
  const ids = report.steps.map(s => s.id);
  assert.equal(ids.indexOf("sbx-policy"), ids.indexOf("sbx-login") + 1);
  assert.equal(policyStep(report).state, "ok");
  assert.equal(policyStep(report).title, "sbx network policy");
  assert.deepEqual(others(prompt), []);
  assert.deepEqual(inits(), []);
  assert.ok(ran("sbx", "policy", "ls", "--format", "json"));
});

test("the sbx network policy: unset, a yes runs sbx policy init balanced and checks again", async () => {
  world.policy = "unset";
  const prompt = new Answers([KEEP, ""]);
  const report = await run(prompt);
  assert.match(others(prompt)[0]!.question, /network policy.*\[Y\/n\]/);
  assert.deepEqual(inits().map(c => c.argv.join(" ")), ["sbx policy init balanced"]);
  assert.equal(policyStep(report).state, "ok");
  assert.match(printed, /sbx policy init balanced/);
  assert.match(printed, /DS9 opens or restricts each sandbox on top of it/);
  assert.equal(report.ok, true);
});

test("the sbx network policy: a listing with no local network rule counts as unset", async () => {
  world.policy = "empty";
  const report = await run(new Answers([KEEP, "y"]));
  assert.deepEqual(inits().map(c => c.argv.join(" ")), ["sbx policy init balanced"]);
  assert.equal(policyStep(report).state, "ok");
});

test("the sbx network policy: a no runs nothing and leaves the step missing", async () => {
  world.policy = "unset";
  const report = await run(new Answers([KEEP, "n"]));
  assert.deepEqual(inits(), []);
  assert.equal(policyStep(report).state, "missing");
  assert.equal(report.ok, false);
});

test("the sbx network policy: --check and a run with no terminal report it missing with the command, and run nothing", async () => {
  world.policy = "unset";
  for (const prompt of [undefined, new Answers([KEEP])]) {
    printed = ""; calls = [];
    const report = await run(prompt, { check: prompt !== undefined });
    const step = policyStep(report);
    assert.equal(step.state, "missing");
    assert.match(step.fix ?? "", /sbx policy init balanced/);
    assert.match(step.fix ?? "", /DS9 opens or restricts each sandbox on top of it/);
    assert.equal(report.next, "sbx policy init balanced");
    assert.deepEqual(inits(), []);
  }
});

test("the sbx network policy: a failed init prints sbx's words and leaves the step missing", async () => {
  world.policy = "unset";
  world.policyInitFails = "error: sandboxd is not running";
  const report = await run(new Answers([KEEP, ""]));
  assert.match(printed, /sbx policy init balanced exited 1: error: sandboxd is not running/);
  assert.equal(policyStep(report).state, "missing");
});

test("the sbx network policy: a listing that fails or isn't JSON is a note, never missing, and nothing is run", async () => {
  for (const policy of ["fails", "garbled"] as const) {
    world = fullWorld(); world.policy = policy;
    printed = ""; calls = [];
    const prompt = new Answers([KEEP]);
    const report = await run(prompt);
    const step = policyStep(report);
    assert.equal(step.state, "note", policy);
    assert.match(step.detail, /couldn't read/);
    assert.match(step.fix ?? "", /sbx policy ls/);
    assert.deepEqual(others(prompt), []);
    assert.deepEqual(inits(), []);
  }
});

test("the sbx network policy: with no sbx it isn't checked, and isn't waited for", async () => {
  world.sbx = false;
  const report = await run(undefined);
  const step = policyStep(report);
  assert.equal(step.state, "missing");
  assert.match(step.fix ?? "", /brew install docker\/tap\/sbx/);
  assert.equal(ran("sbx", "policy"), false);
});

// ---- The agents: which ones the user runs, and the preferred one. Recorded in DS9's folder, config.json.
const agentsStep = (r: { steps: StepReport[] }) => r.steps.find(s => s.id === "agents")!;
const step = (r: { steps: StepReport[] }, id: string) => r.steps.find(s => s.id === id);
const MARKED = "---\nname: ds9-subagents\n---\nbefore\nNo preferred agent is written here. <!-- ds9:preferred-agent -->\nafter\n";
const codexLogins = () => calls.filter(c => c.argv[0] === "sbx" && ((c.argv[1] === "run" && c.argv[2] === "codex") || c.argv.join(" ") === "sbx --cloud secret set openai --oauth"));

test("agents: with none chosen, setup asks which, then which is preferred, and records both in config.json", async () => {
  rmSync(join(home, ".ds9"), { recursive: true, force: true });
  const prompt = new Answers(["both", "codex"]);
  const report = await run(prompt);
  assert.deepEqual(prompt.asked.map(q => q.question), [
    "Which agents will you use: claude, codex or both? ",
    "Which one do you prefer: claude or codex? ",
  ]);
  assert.deepEqual(config(), { agents: ["claude", "codex"], preferredAgent: "codex" });
  assert.deepEqual([agentsStep(report).state, agentsStep(report).detail], ["ok", "Claude and Codex, Codex preferred"]);
  // Agents is the step after Node, before anything that needs sbx.
  assert.deepEqual(report.steps.slice(0, 3).map(s => s.id), ["macos", "node", "agents"]);
  assert.equal(step(report, "claude-signin")?.state, "ok");
  assert.equal(step(report, "codex-signin")?.state, "ok");
  assert.equal(report.preferredAgent, "codex");
  assert.deepEqual(report.agents, ["claude", "codex"]);
  assert.match(printed, /Next: ds9 run --agent codex -- uname -a/);
});

test("agents: one agent is the preferred one, and only its sign-in and skill are set up", async () => {
  rmSync(join(home, ".ds9"), { recursive: true, force: true });
  world.localClaude = false;
  const prompt = new Answers(["Codex"]);
  const report = await run(prompt);
  assert.equal(prompt.asked.length, 1);
  assert.deepEqual(config(), { agents: ["codex"], preferredAgent: "codex" });
  assert.equal(agentsStep(report).detail, "Codex");
  assert.equal(step(report, "claude-signin"), undefined);
  assert.equal(step(report, "codex-signin")?.state, "ok");
  // Claude's missing sign-in doesn't count: the user doesn't run Claude.
  assert.equal(report.ok, true);
  assert.equal(existsSync(skillDir()), false);
  assert.equal(existsSync(join(codexSkillDir(), "SKILL.md")), true);
  assert.equal(step(report, "skill"), undefined);
  assert.equal(step(report, "skill-codex")?.state, "ok");
});

test("agents: the other keys in config.json are kept, and DS9_HOME is where it lives when set", async () => {
  const ds9Home = join(dir, "elsewhere");
  mkdirSync(ds9Home);
  writeFileSync(join(ds9Home, "config.json"), JSON.stringify({ other: 1 }));
  await run(new Answers(["claude"]), {}, { env: { USER: "ann", DS9_T3_CLI: t3cli, DS9_HOME: ds9Home } });
  assert.deepEqual(JSON.parse(readFileSync(join(ds9Home, "config.json"), "utf8")), { other: 1, agents: ["claude"], preferredAgent: "claude" });
  // The one under home is untouched.
  assert.deepEqual(config(), { agents: ["claude"], preferredAgent: "claude" });
});

test("agents: an answer DS9 doesn't know, or none, records nothing and leaves the step missing", async () => {
  rmSync(join(home, ".ds9"), { recursive: true, force: true });
  for (const answers of [["gemini"], [""], ["both", ""], ["both", "gemini"]]) {
    printed = "";
    // Answers uses up its list, so the words are kept first.
    const typed = answers.join(",");
    const report = await run(new Answers(answers));
    assert.equal(agentsStep(report).state, "missing", typed);
    assert.equal(existsSync(configFile()), false);
    assert.equal(report.ok, false);
    assert.match(printed, /Nothing recorded/);
    // What was typed is never printed back.
    if (typed.includes("gemini")) assert.doesNotMatch(printed, /gemini/);
  }
});

test("agents: a config.json DS9 can't write records nothing, and the rest of setup still runs", async () => {
  rmSync(join(home, ".ds9"), { recursive: true, force: true });
  mkdirSync(join(home, ".ds9"));
  chmodSync(join(home, ".ds9"), 0o500);
  try {
    const report = await run(new Answers(["claude"]));
    assert.equal(agentsStep(report).state, "missing");
    assert.match(printed, /Nothing recorded \(.+\)/);
    assert.equal(existsSync(configFile()), false);
    assert.equal(existsSync(configFile() + ".ds9-new"), false);
    // Later steps were still checked.
    assert.equal(step(report, "docker-token")?.state, "ok");
  } finally { chmodSync(join(home, ".ds9"), 0o700); }
});

test("agents: Ctrl-C at the agents question stops setup with exit 130 and writes nothing", async () => {
  rmSync(join(home, ".ds9"), { recursive: true, force: true });
  const prompt: Prompter = { line: () => Promise.reject(new SetupInterrupted()), secret: () => Promise.reject(new SetupInterrupted()) };
  const err: string[] = [];
  const code = await main(["setup"], {
    stdout: () => {}, stderr: s => err.push(s), cwd: dir, env: { USER: "ann", DS9_T3_CLI: t3cli }, runner, home, platform: "darwin", ds9: createDs9({ cloudApi: new FakeCloudApi(), runner, home }), prompt,
  });
  assert.equal(code, 130);
  assert.match(err.join(""), /stopped/);
  assert.equal(existsSync(join(home, ".ds9")), false);
  assert.equal(existsSync(skillDir()), false);
});

test("agents: a re-run reports them and asks whether to change; a no changes nothing, a yes asks again", async () => {
  choose({ agents: ["claude", "codex"], preferredAgent: "claude" });
  const before = readFileSync(configFile(), "utf8");
  let prompt = new Answers([KEEP]);
  let report = await run(prompt);
  assert.deepEqual(prompt.asked.map(q => q.question), ["Change the agents you use? [y/N] "]);
  assert.equal(agentsStep(report).detail, "Claude and Codex, Claude preferred");
  assert.equal(readFileSync(configFile(), "utf8"), before);
  assert.equal((printed.match(/✓ Agents: /g) ?? []).length, 1);

  printed = "";
  prompt = new Answers(["y", "both", "codex"]);
  report = await run(prompt);
  assert.deepEqual(config(), { agents: ["claude", "codex"], preferredAgent: "codex" });
  assert.equal(agentsStep(report).detail, "Claude and Codex, Codex preferred");
  assert.match(printed, /✓ Agents: Claude and Codex, Codex preferred/);

  // A yes and then no answer keeps what was there.
  report = await run(new Answers(["y", ""]));
  assert.deepEqual(config(), { agents: ["claude", "codex"], preferredAgent: "codex" });
  assert.equal(agentsStep(report).state, "ok");
});

test("agents: --check and a run with no terminal say to run ds9 setup, record nothing, and check both agents' sign-ins", async () => {
  rmSync(join(home, ".ds9"), { recursive: true, force: true });
  world.localCodex = false;
  for (const report of [await run(new Answers([]), { check: true }), await run(undefined)]) {
    assert.deepEqual([agentsStep(report).state, agentsStep(report).detail], ["missing", "not chosen yet"]);
    assert.match(agentsStep(report).fix ?? "", /ds9 setup in a terminal/);
    assert.equal(report.next, "ds9 setup");
    assert.equal(step(report, "claude-signin")?.state, "ok");
    assert.equal(step(report, "codex-signin")?.state, "missing");
    assert.equal(step(report, "skill")?.state, "missing");
    assert.equal(step(report, "skill-codex")?.state, "missing");
  }
  assert.equal(existsSync(configFile()), false);
  assert.deepEqual(codexLogins(), []);
  assert.equal(existsSync(skillDir()), false);
});

test("agents: a config.json DS9 can't read is never overwritten", async () => {
  writeFileSync(configFile(), "{ not json");
  const prompt = new Answers([]);
  const report = await run(prompt);
  assert.equal(agentsStep(report).state, "missing");
  assert.match(agentsStep(report).detail, /can't read/);
  assert.match(agentsStep(report).fix ?? "", /config\.json/);
  // Setup can't fix it, so the next command is the one that can.
  assert.equal(report.next, `rm ${configFile()}`);
  assert.deepEqual(prompt.asked, []);
  assert.equal(readFileSync(configFile(), "utf8"), "{ not json");
});

test("agents: a recorded preferred agent that isn't one of the agents, or an unknown agent, is not chosen", async () => {
  for (const c of [{ agents: ["claude", "codex"] }, { agents: ["claude"], preferredAgent: "codex" }, { agents: ["gemini"], preferredAgent: "gemini" }, { agents: [] }]) {
    choose(c);
    const report = await run(undefined);
    assert.equal(agentsStep(report).state, "missing", JSON.stringify(c));
  }
  // One agent with no preferred one is that one.
  choose({ agents: ["codex"] });
  assert.equal(agentsStep(await run(undefined)).state, "ok");
});

test("the Codex sign-in: a missing side asks, runs ds9 login codex's sign-in for it, and the cloud waits for the Docker token", async () => {
  choose({ agents: ["codex"], preferredAgent: "codex" });
  world.localCodex = false; world.cloudCodex = false;
  const prompt = new Answers([KEEP, "y", "y"]);
  const report = await run(prompt);
  assert.deepEqual(prompt.asked.slice(1).map(q => q.question), ["Sign in to Codex on the laptop now? [Y/n] ", "Sign in to Codex in the cloud now? [Y/n] "]);
  assert.deepEqual(codexLogins().map(c => c.argv.slice(0, c.argv[1] === "run" ? 4 : undefined).join(" ")), ["sbx run codex --name", "sbx --cloud secret set openai --oauth"]);
  assert.deepEqual([step(report, "codex-signin")?.title, step(report, "codex-signin")?.state], ["Codex sign-in", "ok"]);
  assert.match(printed, /ChatGPT/);
  // Claude's sign-in is never run for a Codex user.
  assert.deepEqual(logins().filter(c => c.argv.includes("claude") || c.argv.includes("anthropic")), []);

  world.cloudCodex = false;
  world.keychain.delete("ds9-docker-pat");
  calls = [];
  const check = await run(undefined);
  assert.equal(step(check, "codex-signin")?.state, "missing");
  assert.match(step(check, "codex-signin")?.fix ?? "", /^ds9 login codex --cloud {2}\(Cloud sandboxes need the Docker token first/m);
  assert.deepEqual(codexLogins(), []);
});

test("the skill: setup writes the preferred agent into each copy it installs, in the marked line", async () => {
  writeFileSync(join(source, "SKILL.md"), MARKED);
  choose({ agents: ["claude", "codex"], preferredAgent: "codex" });
  await run(new Answers([KEEP]));
  for (const d of [skillDir(), codexSkillDir()]) {
    const text = readFileSync(join(d, "SKILL.md"), "utf8");
    assert.match(text, /^The user's preferred agent is Codex: pass --agent codex unless the user names another\. <!-- ds9:preferred-agent -->$/m, d);
    assert.equal(text.replace(/^.*<!-- ds9:preferred-agent -->$/m, "X"), MARKED.replace(/^.*<!-- ds9:preferred-agent -->$/m, "X"));
  }
  // A re-run finds them in place.
  const again = await run(new Answers([KEEP]));
  assert.deepEqual([step(again, "skill")?.state, step(again, "skill-codex")?.state], ["ok", "ok"]);

  // A new preference updates DS9's own copies.
  printed = "";
  const changed = await run(new Answers(["y", "both", "claude"]));
  assert.deepEqual([step(changed, "skill")?.state, step(changed, "skill-codex")?.state], ["ok", "ok"]);
  for (const d of [skillDir(), codexSkillDir()]) assert.match(readFileSync(join(d, "SKILL.md"), "utf8"), /preferred agent is Claude: pass --agent claude /);
  assert.match(printed, /Updated .*\.claude\/skills\/ds9-subagents/);
  assert.match(printed, /Updated .*\.agents\/skills\/ds9-subagents/);
});

test("the skill: a copy changed by hand keeps its line, and a symlink is left, whatever the preference", async () => {
  writeFileSync(join(source, "SKILL.md"), MARKED);
  await installSkill();
  writeFileSync(join(skillDir(), "SKILL.md"), "my own edits\n");
  const report = await run(new Answers(["y", "codex"]));
  // Claude isn't chosen now, so its copy isn't looked at at all.
  assert.equal(step(report, "skill"), undefined);
  assert.equal(readFileSync(join(skillDir(), "SKILL.md"), "utf8"), "my own edits\n");
  // And a copy in ~/.agents/skills that is a symlink is a note.
  const other = join(dir, "checkout");
  mkdirSync(other);
  writeFileSync(join(other, "SKILL.md"), "checkout\n");
  rmSync(codexSkillDir(), { recursive: true, force: true });
  symlinkSync(other, codexSkillDir());
  const again = await run(new Answers([KEEP]));
  assert.equal(step(again, "skill-codex")?.state, "note");
  assert.equal(readlinkSync(codexSkillDir()), other);
});

test("the skill: a copy an older DS9 installed, with no preferred line, is updated to name the preferred agent", async () => {
  writeFileSync(join(source, "SKILL.md"), MARKED);
  // As an older DS9 left it: the source as it was, and a marker of its hashes.
  mkdirSync(join(skillDir(), "references"), { recursive: true });
  writeFileSync(join(skillDir(), "SKILL.md"), MARKED);
  writeFileSync(join(skillDir(), "references", "flags.md"), "flags\n");
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  writeFileSync(join(skillDir(), ".ds9-install.json"), JSON.stringify({ files: { "SKILL.md": sha(MARKED), "references/flags.md": sha("flags\n") } }));
  const report = await run(new Answers([KEEP]));
  assert.equal(step(report, "skill")?.state, "ok");
  assert.match(readFileSync(join(skillDir(), "SKILL.md"), "utf8"), /^The user's preferred agent is Claude: pass --agent claude /m);
  assert.match(printed, /Updated .*\.claude\/skills\/ds9-subagents/);
});

test("the skill: with no agents chosen, a copy to install or update says to choose them first", async () => {
  writeFileSync(join(source, "SKILL.md"), MARKED);
  await installSkill();
  rmSync(join(home, ".ds9"), { recursive: true, force: true });
  const report = await run(undefined);
  for (const id of ["skill", "skill-codex"]) {
    assert.equal(step(report, id)?.state, "missing", id);
    assert.match(step(report, id)?.fix ?? "", /[Cc]hoose your agents first/, id);
  }
});

test("the skill in this repo has one marked line for the preferred agent, and passes --agent in every create and run", () => {
  const text = readFileSync(new URL("../skills/ds9-subagents/SKILL.md", import.meta.url), "utf8");
  assert.equal((text.match(/<!-- ds9:preferred-agent -->/g) ?? []).length, 1);
  for (const line of text.split("\n")) {
    if (/\bds9 (create|run)\b/.test(line) && !/ds9 run --agent|ds9 create --agent/.test(line)) assert.fail(`no --agent: ${line}`);
  }
  assert.match(text, /Codex/);
});

test("the README, docs/setup.md and the site pass --agent in every ds9 create and ds9 run, and use ds9 login", () => {
  for (const f of ["../README.md", "../docs/setup.md", "../site/index.html"]) {
    const text = readFileSync(new URL(f, import.meta.url), "utf8");
    for (const m of text.matchAll(/ds9 (create|run) -[^`<\n]*/g)) assert.match(m[0], /--agent( (claude|codex)\b|$)/, `${f}: ${m[0]}`);
    assert.doesNotMatch(text, /ds9 claude (login|status)/, f);
  }
});

test("the docs offer no API key for Codex, and usage.md's cloud GitHub secret create names its agent", () => {
  for (const f of ["../README.md", "../docs/setup.md", "../docs/usage.md", "../site/index.html"]) {
    assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), "utf8"), /secret set openai(?! --oauth)/, f);
  }
  const usage = readFileSync(new URL("../docs/usage.md", import.meta.url), "utf8");
  assert.doesNotMatch(usage, /`ds9 create --cloud --secret github`/);
});

test("what setup records is the preferred agent ds9 create names when --agent is left out", async () => {
  rmSync(join(home, ".ds9"), { recursive: true, force: true });
  const io = { stdout: () => {}, cwd: dir, env: { USER: "ann", DS9_T3_CLI: t3cli }, runner, home, platform: "darwin", ds9: createDs9({ cloudApi: new FakeCloudApi(), runner, home }) };
  await main(["setup"], { ...io, stderr: () => {}, prompt: new Answers(["both", "codex"]) });
  const err: string[] = [];
  assert.equal(await main(["create"], { ...io, stderr: s => err.push(s) }), 2);
  assert.match(err.join(""), /your preferred agent is codex/);
});
