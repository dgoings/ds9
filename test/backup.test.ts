import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { backUp } from "../src/backup.ts";
import { makeDs9 } from "../src/core.ts";
import { Ds9Error } from "../src/errors.ts";
import type { BoxInfo, ExecOptions, ExecResult } from "../src/types.ts";
import { FakeBackend } from "./fakes.ts";

const REPO = "/home/agent/repo";
const OTHER = "/home/agent/other";
const LINKED = "/home/agent/repo-wt";
const MESSAGE = "ds9: WIP before removal";

// One exec the backup is expected to run, and what the sandbox answers.
type Step = [argv: string[], answer: Partial<ExecResult>];

const ok = (argv: string[], stdout = ""): Step => [argv, { stdout }];
const fail = (argv: string[], stderr = "", exitCode = 1): Step => [argv, { exitCode, stderr }];
const git = (repo: string, ...args: string[]): string[] => ["git", "-C", repo, ...args];

// The listing script is matched by position; its text is checked on its own.
const FIND = ["sh", "-c", "<find repos>"];
const discover = (...repos: string[]): Step => ok(FIND, repos.map(r => r + "\n").join(""));
// The same listing, with the names in the working folder (hidden ones too) after the repos.
const discoverIn = (repos: string[], entries: string[]): Step => ok(FIND, [...repos, ...entries.map(e => `entry:${e}`)].map(l => l + "\n").join(""));
const WORKDIR = "/home/agent/workspace";
const LOOSE = (name: string): string => `${name}'s working folder has files that are not in a Git checkout (an uploaded folder is not one), so they can't be backed up. Copy out what you need. Nothing was removed. Fix that and retry, or run \`ds9 rm ${name} --force --local\`, which loses unsaved work.`;
// `git worktree list --porcelain`; a null branch is a detached HEAD.
const worktrees = (repo: string, ...entries: [path: string, branch: string | null][]): Step =>
  ok(git(repo, "worktree", "list", "--porcelain"),
    entries.map(([path, branch]) => `worktree ${path}\nHEAD abc123\n${branch === null ? "detached" : `branch refs/heads/${branch}`}\n\n`).join(""));
const defaultIsMain = (repo: string): Step => ok(git(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"), "origin/main\n");
const clean = (repo: string): Step => ok(git(repo, "status", "--porcelain"));
const dirty = (repo: string): Step => ok(git(repo, "status", "--porcelain"), " M a.py\n");
const commit = (repo: string): Step[] => [ok(git(repo, "add", "-A")), ok(git(repo, "commit", "-m", MESSAGE))];
const push = (repo: string, branch: string): Step => ok(git(repo, "push", "-u", "origin", branch));
// A branch origin has, with `n` commits it lacks.
const ahead = (repo: string, branch: string, n: number): Step[] => [
  ok(git(repo, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`), "abc123\n"),
  ok(git(repo, "rev-list", "--count", `origin/${branch}..${branch}`), `${n}\n`),
];
// A branch origin doesn't have, with `n` commits no origin branch has.
const neverPushed = (repo: string, branch: string, n: number): Step[] => [
  fail(git(repo, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`)),
  ok(git(repo, "rev-list", "--count", branch, "--not", "--remotes=origin"), `${n}\n`),
];
const localRef = (branch: string): string => `refs/heads/${branch}`;
const originRef = (branch: string): string => `refs/remotes/origin/${branch}`;
const showRef = (repo: string, ref: string): string[] => git(repo, "show-ref", "--verify", "--quiet", ref);
// A WIP branch name that exists neither locally nor on origin.
const nameFree = (repo: string, branch: string): Step[] => [fail(showRef(repo, localRef(branch))), fail(showRef(repo, originRef(branch)))];

let local: FakeBackend;
beforeEach(() => { local = new FakeBackend("local"); });

async function sandbox(status: BoxInfo["status"] = "running") {
  local.boxes = [{ name: "ds9-a", where: "local", id: "ds9-a", status }];
  const box = await makeDs9({ local }).get("ds9-a");
  local.calls = [];
  return box;
}

const script = (steps: Step[]): void => {
  local.execAnswers = steps.map(([, answer]) => ({ exitCode: 0, stdout: "", stderr: "", ...answer }));
};
const argvs = (): string[][] => local.calls.filter(c => c[0] === "exec")
  .map(c => c[2] as string[]).map(argv => (argv[0] === "sh" ? FIND : argv));
// Every exec the backup ran, in order, against the script.
const assertRan = (steps: Step[]): void => assert.deepEqual(argvs(), steps.map(([argv]) => argv));
const removed = (): boolean => local.calls.some(c => c[0] === "remove");

test("a sandbox with no checkout and an empty working folder is removed with nothing backed up", async () => {
  const box = await sandbox();
  const steps = [discover()];
  script(steps);
  assert.deepEqual(await box.remove(), { name: "ds9-a", removed: true, backedUp: [], skipped: [] });
  assertRan(steps);
  const [, , argv, opts] = local.calls[0]!;
  assert.match((argv as string[])[2]!, /\/home\/agent\/\*\/.*\.git/);
  // Not the working folder: a sandbox may not have one, and the exec must still run.
  assert.equal((opts as ExecOptions).cwd, "/home/agent");
  assert.deepEqual(local.calls.map(c => c[0]), ["exec", "remove"]);
});

test("a clean checkout with nothing unpushed is skipped", async () => {
  const box = await sandbox();
  const spaced = "/home/agent/my repo";
  const detached = "/home/agent/detached";
  const steps = [
    discover(REPO, spaced, detached),
    worktrees(REPO, [REPO, "feature"]),
    worktrees(spaced, [spaced, "main"]),
    worktrees(detached, [detached, null]),
    // A pushed work branch.
    defaultIsMain(REPO), clean(REPO), ...ahead(REPO, "feature", 0),
    // The default branch.
    defaultIsMain(spaced), clean(spaced), ...ahead(spaced, "main", 0),
    // A detached HEAD whose commit a remote branch has.
    clean(detached), ok(git(detached, "branch", "-r", "--contains", "HEAD"), "  origin/main\n"),
  ];
  script(steps);
  assert.deepEqual(await box.remove(), { name: "ds9-a", removed: true, backedUp: [], skipped: [REPO, spaced, detached] });
  assertRan(steps);
});

test("changes on a work branch are committed and pushed to that branch", async () => {
  const box = await sandbox();
  const steps = [discover(REPO), worktrees(REPO, [REPO, "feature"]), defaultIsMain(REPO), dirty(REPO), ...commit(REPO), push(REPO, "feature")];
  script(steps);
  const report = await box.remove();
  assertRan(steps);
  assert.deepEqual(argvs().at(-2), ["git", "-C", REPO, "commit", "-m", "ds9: WIP before removal"]);
  assert.deepEqual(argvs().at(-1), ["git", "-C", REPO, "push", "-u", "origin", "feature"]);
  assert.deepEqual(report.backedUp, [REPO]);
  assert.deepEqual(local.calls.at(-1), ["remove", "ds9-a"]);
});

test("changes on the default branch go to a new ds9/<name>-wip branch", async () => {
  const box = await sandbox();
  const wip = "ds9/ds9-a-wip";
  // OTHER has no origin/HEAD, so its default branch is found by name.
  const steps = [
    discover(REPO, OTHER),
    worktrees(REPO, [REPO, "main"]),
    worktrees(OTHER, [OTHER, "master"]),
    defaultIsMain(REPO), dirty(REPO), ...nameFree(REPO, wip),
    ok(git(REPO, "switch", "-c", wip, "HEAD")), dirty(REPO), ...commit(REPO), push(REPO, wip),
    fail(git(OTHER, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")),
    fail(showRef(OTHER, originRef("main"))), ok(showRef(OTHER, originRef("master"))),
    dirty(OTHER), ...nameFree(OTHER, wip),
    ok(git(OTHER, "switch", "-c", wip, "HEAD")), dirty(OTHER), ...commit(OTHER), push(OTHER, wip),
  ];
  script(steps);
  const report = await box.remove();
  assertRan(steps);
  assert.deepEqual(report.backedUp, [REPO, OTHER]);
});

test("a detached HEAD goes to a new ds9/<name>-wip branch", async () => {
  const box = await sandbox();
  // As in the Python backup, a detached HEAD skips the plain name and starts at -wip-2.
  const wip = "ds9/ds9-a-wip-2";
  const steps = [
    discover(REPO, OTHER),
    worktrees(REPO, [REPO, null]),
    worktrees(OTHER, [OTHER, null]),
    // Uncommitted changes.
    dirty(REPO), ...nameFree(REPO, wip),
    ok(git(REPO, "switch", "-c", wip, "HEAD")), dirty(REPO), ...commit(REPO), push(REPO, wip),
    // A clean tree whose commits are on no remote branch.
    clean(OTHER), ok(git(OTHER, "branch", "-r", "--contains", "HEAD")), ...nameFree(OTHER, wip),
    ok(git(OTHER, "switch", "-c", wip, "HEAD")), clean(OTHER), ...neverPushed(OTHER, wip, 2), push(OTHER, wip),
  ];
  script(steps);
  const report = await box.remove();
  assertRan(steps);
  assert.deepEqual(report.backedUp, [REPO, OTHER]);
});

test("a taken wip branch name moves on to -wip-2", async () => {
  const box = await sandbox();
  const steps = [
    discover(REPO), worktrees(REPO, [REPO, "main"]), defaultIsMain(REPO), dirty(REPO),
    ok(showRef(REPO, localRef("ds9/ds9-a-wip"))),
    // Taken only on origin counts too.
    fail(showRef(REPO, localRef("ds9/ds9-a-wip-2"))), ok(showRef(REPO, originRef("ds9/ds9-a-wip-2"))),
    ...nameFree(REPO, "ds9/ds9-a-wip-3"),
    ok(git(REPO, "switch", "-c", "ds9/ds9-a-wip-3", "HEAD")), dirty(REPO), ...commit(REPO), push(REPO, "ds9/ds9-a-wip-3"),
  ];
  script(steps);
  await box.remove();
  assertRan(steps);
});

test("unpushed commits with a clean tree are pushed", async () => {
  const box = await sandbox();
  const wip = "ds9/ds9-a-wip";
  const fresh = "/home/agent/fresh";
  const steps = [
    discover(REPO, fresh, OTHER),
    worktrees(REPO, [REPO, "feature"]),
    worktrees(fresh, [fresh, "topic"]),
    worktrees(OTHER, [OTHER, "main"]),
    // A work branch that origin has.
    defaultIsMain(REPO), clean(REPO), ...ahead(REPO, "feature", 3), push(REPO, "feature"),
    // A work branch that origin has never seen.
    defaultIsMain(fresh), clean(fresh), ...neverPushed(fresh, "topic", 1), push(fresh, "topic"),
    // The default branch: its commits go to a WIP branch.
    defaultIsMain(OTHER), clean(OTHER), ...ahead(OTHER, "main", 2), ...nameFree(OTHER, wip),
    ok(git(OTHER, "switch", "-c", wip, "HEAD")), clean(OTHER), ...neverPushed(OTHER, wip, 2), push(OTHER, wip),
  ];
  script(steps);
  const report = await box.remove();
  assertRan(steps);
  assert.deepEqual(report.backedUp, [REPO, fresh, OTHER]);
  assert.equal(argvs().some(a => a.includes("commit")), false);
});

test("worktrees are backed up too", async () => {
  const box = await sandbox();
  // Both folders list the same worktrees: each is handled once.
  const entries: [string, string][] = [[REPO, "feature"], [LINKED, "other-feature"]];
  const steps = [
    discover(REPO, LINKED),
    worktrees(REPO, ...entries),
    worktrees(LINKED, ...entries),
    defaultIsMain(REPO), dirty(REPO), ...commit(REPO), push(REPO, "feature"),
    defaultIsMain(LINKED), dirty(LINKED), ...commit(LINKED), push(LINKED, "other-feature"),
  ];
  script(steps);
  const report = await box.remove();
  assertRan(steps);
  assert.deepEqual(report.backedUp, [REPO, LINKED]);
});

test("a worktree outside /home/agent stops the removal, and says where it is", async () => {
  const box = await sandbox();
  const steps = [discover(REPO), worktrees(REPO, [REPO, "feature"], ["/tmp/scratch", "scratch"])];
  script(steps);
  await assert.rejects(box.remove(), (e: Ds9Error) => e.step === "backup" && e.message ===
    "/tmp/scratch, a worktree of /home/agent/repo, is outside /home/agent, so it can't be backed up. Copy out what you need. Nothing was removed. Fix that and retry, or run `ds9 rm ds9-a --force --local`, which loses unsaved work.");
  assertRan(steps);
  assert.equal(removed(), false);
});

test("a stopped sandbox is started first, and one that won't start stops the removal", async () => {
  for (const status of ["stopped", "stopping"] as const) {
    local = new FakeBackend("local");
    const box = await sandbox(status);
    await box.remove();
    assert.deepEqual(local.calls.map(c => c[0]), ["start", "exec", "remove"]);
  }
  local = new FakeBackend("local");
  const box = await sandbox("stopped");
  local.fail.start = new Error("no capacity");
  await assert.rejects(box.remove(), (e: Ds9Error) => e.step === "backup"
    && e.message === "could not start stopped sandbox ds9-a to back it up: no capacity. Nothing was removed. Fix that and retry, or run `ds9 rm ds9-a --force --local`, which loses unsaved work.");
  assert.deepEqual(local.calls.map(c => c[0]), ["start"]);
});

test("a failed push stops the removal and says nothing was removed", async () => {
  const box = await sandbox();
  const steps = [
    discover(REPO), worktrees(REPO, [REPO, "feature"], [LINKED, "other-feature"]),
    defaultIsMain(REPO), clean(REPO), ...neverPushed(REPO, "feature", 1),
    fail(git(REPO, "push", "-u", "origin", "feature"), "remote: permission denied\n"),
  ];
  script(steps);
  await assert.rejects(box.remove(), (e: Ds9Error) => e.step === "backup" && /Nothing was removed/.test(e.message) && /--force/.test(e.message)
    && e.message.startsWith(`could not push ${REPO}: remote: permission denied. `) && e.command === `git -C ${REPO} push -u origin feature`);
  assert.equal(local.calls.some(c => c[0] === "remove"), false);
  // The next checkout was never touched.
  assertRan(steps);

  // Any other git command that fails does the same.
  local.calls = [];
  script([discover(REPO), worktrees(REPO, [REPO, "feature"]), defaultIsMain(REPO),
    fail(git(REPO, "status", "--porcelain"), "fatal: index file corrupt", 128)]);
  await assert.rejects(box.remove(), (e: Ds9Error) => e.step === "backup"
    && /fatal: index file corrupt\. Nothing was removed/.test(e.message));
  assert.equal(removed(), false);

  // So does a default branch that can't be told.
  local.calls = [];
  script([discover(REPO), worktrees(REPO, [REPO, "feature"]),
    fail(git(REPO, "symbolic-ref")), fail(git(REPO, "show-ref")), fail(git(REPO, "show-ref"))]);
  await assert.rejects(box.remove(), (e: Ds9Error) => e.step === "backup"
    && e.message.startsWith(`cannot tell the default branch of ${REPO}. Nothing was removed`));
  assert.equal(removed(), false);

  // And a sandbox that can't run a command at all.
  local.calls = [];
  local.execAnswers = [new Ds9Error("exec", "sbx could not run the command in ds9-a: gone")];
  await assert.rejects(box.remove(), (e: Ds9Error) => e.step === "backup"
    && e.message.startsWith("could not back up ds9-a: sbx could not run the command in ds9-a: gone. Nothing was removed"));
  assert.equal(removed(), false);
});

test("--force skips the backup and removes", async () => {
  const box = await sandbox("stopped");
  const report = await box.remove({ force: true });
  assert.equal(local.calls.some(c => c[0] === "exec"), false);
  assert.equal(local.calls.some(c => c[0] === "start"), false);
  assert.deepEqual(local.calls.at(-1), ["remove", "ds9-a"]);
  assert.deepEqual(report, { name: "ds9-a", removed: true, backedUp: [], skipped: [] });
});

test("a clone inside the working folder is backed up", async () => {
  const box = await sandbox();
  const clone = "/home/agent/workspace/x";
  const steps = [discover(clone), worktrees(clone, [clone, "feature"]), defaultIsMain(clone), dirty(clone), ...commit(clone), push(clone, "feature")];
  script(steps);
  const report = await box.remove();
  assertRan(steps);
  // The listing looks one level down in the working folder as well as directly under home.
  const [, , listing] = local.calls[0]!;
  assert.match((listing as string[])[2]!, /\/home\/agent\/workspace\/\*\/.*\.git/);
  assert.match((listing as string[])[2]!, /\/home\/agent\/\*\/.*\.git/);
  assert.deepEqual(report.backedUp, [clone]);
  assert.deepEqual(local.calls.at(-1), ["remove", "ds9-a"]);
});

test("the working folder and a clone inside it are both backed up, the inner one first", async () => {
  const box = await sandbox();
  const outer = "/home/agent/workspace";
  const clone = "/home/agent/workspace/x";
  // The listing may name the outer folder first; the inner one is still handled first.
  const steps = [
    discover(outer, clone),
    worktrees(clone, [clone, "feature"]),
    worktrees(outer, [outer, "topic"]),
    defaultIsMain(clone), dirty(clone), ...commit(clone), push(clone, "feature"),
    defaultIsMain(outer), dirty(outer), ...commit(outer), push(outer, "topic"),
  ];
  script(steps);
  const report = await box.remove();
  assertRan(steps);
  assert.deepEqual(report.backedUp, [clone, outer]);
});

test("the report lists what was backed up and what was skipped", async () => {
  const box = await sandbox();
  const steps = [
    discover(OTHER, REPO),
    worktrees(OTHER, [OTHER, "main"]),
    worktrees(REPO, [REPO, "feature"]),
    defaultIsMain(OTHER), clean(OTHER), ...ahead(OTHER, "main", 0),
    defaultIsMain(REPO), dirty(REPO), ...commit(REPO), push(REPO, "feature"),
  ];
  script(steps);
  assert.deepEqual(await box.remove(), { name: "ds9-a", removed: true, backedUp: [REPO], skipped: [OTHER] });
  assertRan(steps);
});

// An upload carries the files Git lists, not .git, so the working folder in the sandbox is not a checkout.
test("a working folder with files outside a checkout is refused, and nothing is removed", async () => {
  const box = await sandbox();
  const steps = [discoverIn([], ["package.json", ".env", "src"])];
  script(steps);
  await assert.rejects(box.remove(), (e: Ds9Error) => e.step === "backup" && e.message === LOOSE("ds9-a"));
  assertRan(steps);
  assert.equal(removed(), false);
  // The listing names hidden entries in the working folder too.
  const [, , listing] = local.calls[0]!;
  assert.match((listing as string[])[2]!, /\/home\/agent\/workspace\/\.\[!\.\]\*/);
});

test("a working folder that holds only checkouts backs them up and removes", async () => {
  const box = await sandbox();
  const a = `${WORKDIR}/a`;
  const b = `${WORKDIR}/b`;
  const steps = [
    discoverIn([a, b], ["a", "b"]),
    worktrees(a, [a, "feature"]), worktrees(b, [b, "main"]),
    defaultIsMain(a), dirty(a), ...commit(a), push(a, "feature"),
    defaultIsMain(b), clean(b), ...ahead(b, "main", 0),
  ];
  script(steps);
  assert.deepEqual(await box.remove(), { name: "ds9-a", removed: true, backedUp: [a], skipped: [b] });
  assertRan(steps);
});

test("a working folder with one checkout and one loose file is refused before anything is pushed", async () => {
  const box = await sandbox();
  const a = `${WORKDIR}/a`;
  const steps = [discoverIn([a], ["a", "notes.txt"]), worktrees(a, [a, "feature"])];
  script(steps);
  await assert.rejects(box.remove(), (e: Ds9Error) => e.step === "backup" && e.message === LOOSE("ds9-a"));
  assertRan(steps);
  assert.equal(removed(), false);
});

test("a working folder that is itself a checkout keeps its files to its own backup", async () => {
  const box = await sandbox();
  const steps = [discoverIn([WORKDIR], ["README.md", ".gitignore", ".git"]), worktrees(WORKDIR, [WORKDIR, "topic"]), defaultIsMain(WORKDIR), dirty(WORKDIR), ...commit(WORKDIR), push(WORKDIR, "topic")];
  script(steps);
  assert.deepEqual((await box.remove()).backedUp, [WORKDIR]);
  assertRan(steps);
});

test("a backup for a move names the move, takes loose files in its stride, and says nothing was moved when it fails", async () => {
  const box = await sandbox();
  const a = `${WORKDIR}/a`;
  const steps = [
    discoverIn([a], ["a", "notes.txt"]), worktrees(a, [a, "feature"]), defaultIsMain(a), dirty(a),
    ok(git(a, "add", "-A")), ok(git(a, "commit", "-m", "ds9: WIP before moving to the cloud")), push(a, "feature"),
  ];
  script(steps);
  assert.deepEqual(await backUp(box, { move: "cloud" }), { backedUp: [a], skipped: [] });
  assertRan(steps);

  local.calls = [];
  script([discoverIn([], ["notes.txt"])]); // loose files alone: nothing to push, and no refusal
  assert.deepEqual(await backUp(box, { move: "local" }), { backedUp: [], skipped: [] });

  local.calls = [];
  const pushFails = [
    discover(REPO), worktrees(REPO, [REPO, "feature"]), defaultIsMain(REPO), dirty(REPO),
    ok(git(REPO, "add", "-A")), ok(git(REPO, "commit", "-m", "ds9: WIP before moving to the cloud")),
    fail(git(REPO, "push", "-u", "origin", "feature"), "remote: permission denied\n"),
  ];
  script(pushFails);
  await assert.rejects(backUp(box, { move: "cloud" }), (e: Ds9Error) => e.step === "backup"
    && e.message === `could not push ${REPO}: remote: permission denied. Nothing was moved. Fix that and retry, or run the move with --no-backup: the files travel with the sandbox.`);
  assertRan(pushFails);
  assert.equal(removed(), false);
});

test("a backup in the cloud for a move back says a cloud sandbox needs a GitHub secret to push", async () => {
  const cloud = new FakeBackend("cloud");
  cloud.boxes = [{ name: "ds9-a", where: "cloud", id: "sandboxes/ds9-a", status: "running" }];
  const box = await makeDs9({ cloud }).get("ds9-a", "cloud");
  cloud.execAnswers = [{ exitCode: 0, stdout: `${REPO}\n`, stderr: "" }, { exitCode: 1, stdout: "", stderr: "fatal: not a git repository" }];
  await assert.rejects(backUp(box, { move: "local" }), (e: Ds9Error) => e.step === "backup" && e.message ===
    `git worktree failed in ${REPO}: fatal: not a git repository. A cloud sandbox can push only when the Docker cloud account has a GitHub secret (gh auth token | sbx --cloud secret set github). ` +
    "Nothing was moved. Fix that and retry, or run the move with --no-backup: the files travel with the sandbox.");
});
// The state the fakes never built: a stopped laptop copy with a cloud copy of the same name. `ds9 rm --local` chose the laptop
// copy, so the backup starts it, where `ds9 start` would refuse.
test("a stopped laptop copy with a cloud copy of its name is started for its backup, and only it is removed", async () => {
  local.boxes = [{ name: "ds9-a", where: "local", id: "ds9-a", status: "stopped", createdAt: "2026-11-28T12:00:00Z" }];
  const cloud = new FakeBackend("cloud");
  cloud.boxes = [{ name: "ds9-a", where: "cloud", id: "sandboxes/ds9-a", status: "running", createdAt: "2026-11-28T10:00:00Z" }];
  const ds9 = makeDs9({ local, cloud });
  const box = await ds9.get("ds9-a", "local");
  await assert.rejects(box.resume(), /was moved to the cloud/);
  script([discover()]);
  assert.deepEqual(await box.remove(), { name: "ds9-a", removed: true, backedUp: [], skipped: [] });
  assert.deepEqual(local.calls.filter(c => c[0] !== "list").map(c => c[0]), ["start", "exec", "remove"]);
  assert.deepEqual(cloud.boxes.map(b => b.where), ["cloud"]);
  assert.equal(cloud.calls.some(c => c[0] === "remove" || c[0] === "start"), false);
});
