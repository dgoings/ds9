import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSweep, LABEL, plist, stableProgram, uninstallSweep } from "../src/local/launchd.ts";
import { Ds9Error } from "../src/errors.ts";
import { FakeRunner } from "./fakes.ts";

let home: string;
let runner: FakeRunner;
let sleeps: number[];
const sleep = async (ms: number): Promise<void> => { sleeps.push(ms); };
const uid = 501;
const service = `gui/501/${LABEL}`;
const program = "/src/ds9/bin/ds9";
const deps = () => ({ runner: runner.run, home, uid, program, env: { PATH: "/p" } as Record<string, string | undefined>, sleep });
const plistFile = () => join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
const argvs = () => runner.calls.map(c => c.argv);
const bootstraps = () => argvs().filter(a => a[1] === "bootstrap");

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ds9-launchd-"));
  runner = new FakeRunner();
  sleeps = [];
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

test("the plist runs ds9 sweep every hour and logs to the ds9 log folder", () => {
  const x = plist({ program: "/src/ds9/bin/ds9", path: "/opt/homebrew/bin:/usr/bin", log: "/Users/d/.ds9/log/sweep.log", env: {} });
  for (const part of ["<string>com.ds9.sweep</string>", "<string>/src/ds9/bin/ds9</string>", "<string>sweep</string>", "<integer>3600</integer>", "<key>RunAtLoad</key>", "<false/>", "/Users/d/.ds9/log/sweep.log", "/opt/homebrew/bin:/usr/bin"]) assert.ok(x.includes(part), part);
  assert.equal(x.split("/Users/d/.ds9/log/sweep.log").length - 1, 2);
});
test("values are escaped for XML", () => {
  const x = plist({ program: "/a&b/<c>/ds9", path: "/p&q:/x<y>", log: "/l&<>.log", env: { DS9_HOME: "/h&<>" } });
  for (const part of ["/a&amp;b/&lt;c&gt;/ds9", "/p&amp;q:/x&lt;y&gt;", "/l&amp;&lt;&gt;.log", "/h&amp;&lt;&gt;"]) assert.ok(x.includes(part), part);
  assert.equal(/&(?!amp;|lt;|gt;)/.test(x), false);
  assert.equal(x.includes("<c>"), false);
});
test("install copies PATH and DS9_HOME and no secret", async () => {
  const job = await installSweep({ ...deps(), env: { PATH: "/p", DS9_HOME: "/h", DS9_DOCKER_TOKEN: "dckr_pat_x", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x", DS9_TAILSCALE_OAUTH_SECRET: "tskey-client-x" } });
  for (const secret of ["dckr_pat_x", "sk-ant-oat01-x", "tskey-client-x", "DS9_DOCKER_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) assert.equal(job.plist.includes(secret), false);
  assert.ok(job.plist.includes("<key>DS9_HOME</key>"));
  assert.ok(job.plist.includes("<key>PATH</key>"));
  assert.equal(readFileSync(plistFile(), "utf8"), job.plist);
});
test("install leaves DS9_HOME out when it is not set", async () => {
  const job = await installSweep(deps());
  assert.equal(job.plist.includes("DS9_HOME"), false);
});
test("install writes the plist, makes the log folder, and bootstraps", async () => {
  runner = new FakeRunner([[["launchctl", "print"], { code: 113 }]]);
  const job = await installSweep(deps());
  assert.equal(job.plistPath, plistFile());
  assert.ok(existsSync(join(home, ".ds9", "log")));
  assert.deepEqual(readdirSync(join(home, "Library", "LaunchAgents")), [`${LABEL}.plist`]);
  assert.ok(readFileSync(plistFile(), "utf8").includes(join(home, ".ds9", "log", "sweep.log")));
  assert.deepEqual(argvs(), [["launchctl", "print", service], ["launchctl", "bootstrap", "gui/501", plistFile()]]);
  assert.deepEqual(job.commands.at(-1), ["launchctl", "bootstrap", "gui/501", plistFile()]);
});
test("a loaded job is booted out first", async () => {
  await installSweep(deps());
  assert.deepEqual(argvs(), [["launchctl", "print", service], ["launchctl", "bootout", service], ["launchctl", "bootstrap", "gui/501", plistFile()]]);
});
test("bootstrap is retried when it exits 5, gives up after three tries, and is not retried on another code", async () => {
  runner = new FakeRunner([[["launchctl", "print"], { code: 1 }], [["launchctl", "bootstrap"], { code: 5 }], [["launchctl", "bootstrap"], { code: 5 }]]);
  await installSweep(deps());
  assert.equal(bootstraps().length, 3);
  assert.deepEqual(sleeps, [1000, 1000]);

  runner = new FakeRunner([[["launchctl", "print"], { code: 1 }], ...[1, 2, 3].map((): [string[], { code: number; stderr: string }] => [["launchctl", "bootstrap"], { code: 5, stderr: "Input/output error" }])]);
  sleeps = [];
  await assert.rejects(installSweep(deps()), (e: unknown) => e instanceof Ds9Error && e.step === "install" && e.message.includes("Input/output error"));
  assert.equal(bootstraps().length, 3);
  assert.deepEqual(sleeps, [1000, 1000]);

  runner = new FakeRunner([[["launchctl", "print"], { code: 1 }], [["launchctl", "bootstrap"], { code: 1, stderr: "nope" }]]);
  sleeps = [];
  await assert.rejects(installSweep(deps()), (e: unknown) => e instanceof Ds9Error && e.step === "install");
  assert.equal(bootstraps().length, 1);
  assert.deepEqual(sleeps, []);
});
test("a dry run writes and runs nothing", async () => {
  const fresh = join(home, "fresh");
  const job = await installSweep({ ...deps(), home: fresh, env: { PATH: "/p" } }, { dryRun: true });
  assert.equal(existsSync(fresh), false);
  assert.deepEqual(runner.calls, []);
  assert.ok(job.plist.includes("<string>com.ds9.sweep</string>"));
  assert.deepEqual(job.commands.at(-1), ["launchctl", "bootstrap", "gui/501", join(fresh, "Library", "LaunchAgents", `${LABEL}.plist`)]);
  const gone = await uninstallSweep({ runner: runner.run, home: fresh, uid }, { dryRun: true });
  assert.deepEqual(runner.calls, []);
  assert.ok(gone.commands.length > 0);
});
test("install needs a PATH to give the job", async () => {
  await assert.rejects(installSweep({ ...deps(), env: {} }), (e: unknown) => e instanceof Ds9Error && e.step === "install");
  assert.deepEqual(runner.calls, []);
});
test("uninstall boots out and removes the file, and a job that isn't loaded is not an error", async () => {
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plistFile(), "x");
  const job = await uninstallSweep({ runner: runner.run, home, uid });
  assert.equal(existsSync(plistFile()), false);
  assert.deepEqual(argvs(), [["launchctl", "print", service], ["launchctl", "bootout", service]]);
  assert.equal(job.plistPath, plistFile());

  runner = new FakeRunner([[["launchctl", "print"], { code: 113 }]]);
  await uninstallSweep({ runner: runner.run, home, uid });
  assert.deepEqual(argvs(), [["launchctl", "print", service]]);
});

// brew upgrade removes the old Cellar folder, so a job pointed into it would stop. opt/ds9 always names the installed version.
test("a program inside a Homebrew Cellar is pointed at the prefix's opt link, which survives brew upgrade", () => {
  assert.equal(stableProgram("/opt/homebrew/Cellar/ds9/0.1.0/libexec/bin/ds9"), "/opt/homebrew/opt/ds9/bin/ds9");
  assert.equal(stableProgram("/usr/local/Cellar/ds9/0.2.1_1/libexec/bin/ds9"), "/usr/local/opt/ds9/bin/ds9");
  assert.equal(stableProgram("/Users/d/src/ds9/bin/ds9"), "/Users/d/src/ds9/bin/ds9");
  assert.equal(stableProgram("/opt/homebrew/Cellar/other/1.0/libexec/bin/ds9"), "/opt/homebrew/Cellar/other/1.0/libexec/bin/ds9");
});
test("install from a Homebrew Cellar writes the stable path into the plist", async () => {
  const job = await installSweep({ ...deps(), program: "/opt/homebrew/Cellar/ds9/0.1.0/libexec/bin/ds9" }, { dryRun: true });
  assert.ok(job.plist.includes("<string>/opt/homebrew/opt/ds9/bin/ds9</string>"));
  assert.equal(job.plist.includes("Cellar"), false);
  assert.deepEqual(argvs(), []);
});
