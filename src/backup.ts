// Push a sandbox's unsaved Git work before something destroys it. Every Git command runs inside the sandbox.
import type { Box } from "./box.ts";
import { Ds9Error } from "./errors.ts";
import type { ExecResult, Where } from "./types.ts";

export interface BackupReport { backedUp: string[]; skipped: string[] } // checkout paths

const HOME = "/home/agent";
const MESSAGE = "ds9: WIP before removal";
const WORKDIR = `${HOME}/workspace`;
// The folders directly under the working folder, then those directly under HOME (which include the
// working folder itself), that have a `.git` (a directory, or a file for a linked worktree). Then every
// name in the working folder, hidden ones too, each as `entry:<name>`.
// It always exits 0: a folder that isn't a repo, an empty HOME, or no working folder, isn't an error.
const FIND_REPOS = `for d in ${WORKDIR}/*/ ${HOME}/*/; do if [ -e "$d.git" ]; then echo "\${d%/}"; fi; done; ` +
  `for f in ${WORKDIR}/* ${WORKDIR}/.[!.]* ${WORKDIR}/..?*; do if [ -e "$f" ] || [ -L "$f" ]; then echo "entry:\${f##*/}"; fi; done; true`;
const ENTRY = "entry:";

interface Checkout { path: string; branch?: string } // no branch: a detached HEAD

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const commandOf = (e: unknown): { command?: string } => (e instanceof Ds9Error && e.command !== undefined ? { command: e.command } : {});

// For a move, files outside a checkout are no refusal: they travel with the sandbox.
export async function backUp(box: Box, why?: { move: Where }): Promise<BackupReport> {
  const name = box.info.name;
  const message = why === undefined ? MESSAGE : `ds9: WIP before moving to ${why.move === "cloud" ? "the cloud" : "the laptop"}`;
  try {
    if (box.info.status === "stopped" || box.info.status === "stopping") await start(box);
    const report: BackupReport = { backedUp: [], skipped: [] };
    for (const checkout of await checkouts(box, why === undefined)) {
      const pushed = await backUpCheckout(box, checkout, message);
      (pushed ? report.backedUp : report.skipped).push(checkout.path);
    }
    return report;
  } catch (e) {
    const what = e instanceof Ds9Error && e.step === "backup" ? e.message : `could not back up ${name}: ${reason(e)}`;
    const next = why === undefined
      ? `Nothing was removed. Fix that and retry, or run \`ds9 rm ${name} --force ${box.info.where === "cloud" ? "--cloud" : "--local"}\`, which loses unsaved work.`
      : (box.info.where === "cloud" ? "A cloud sandbox can push only when the Docker cloud account has a GitHub secret (gh auth token | sbx --cloud secret set github). " : "")
        + "Nothing was moved. Fix that and retry, or run the move with --no-backup: the files travel with the sandbox.";
    throw new Ds9Error("backup", `${what.replace(/[.\s]+$/, "")}. ${next}`, { ...commandOf(e), cause: e });
  }
}

// The caller chose this copy, so a copy of the name on the other side is no refusal. The sandbox is started only to back
// it up, before a removal or a move, so the layers are not told.
async function start(box: Box): Promise<void> {
  try { await box.resume({ chosen: true, layers: false }); } catch (e) {
    throw new Ds9Error("backup", `could not start stopped sandbox ${box.info.name} to back it up: ${reason(e)}`, { ...commandOf(e), cause: e });
  }
}

// Not in the working folder, which a sandbox may not have: Git is told its folder with -C.
const exec = (box: Box, argv: string[]): Promise<ExecResult> => box.exec(argv, { cwd: HOME });

// Runs a command that has to succeed, and gives its output.
async function must(box: Box, argv: string[], what: string): Promise<string> {
  const r = await exec(box, argv);
  if (r.exitCode !== 0) {
    const detail = (r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`).slice(-2000);
    throw new Ds9Error("backup", `${what}: ${detail}`, { command: argv.join(" ") });
  }
  return r.stdout;
}

// Git in one checkout. `tryGit` leaves the exit code to the caller.
const tryGit = (box: Box, path: string, ...args: string[]): Promise<ExecResult> => exec(box, ["git", "-C", path, ...args]);
const git = (box: Box, path: string, ...args: string[]): Promise<string> =>
  must(box, ["git", "-C", path, ...args], `git ${args[0]} failed in ${path}`);

// Every checkout under HOME: each repo's worktrees, each one once. Repos are the folders under HOME
// and under the working folder, no deeper. Files in the working folder outside a checkout can't be
// backed up (an upload is not a checkout in the sandbox), so they refuse the backup when `looseRefused`.
async function checkouts(box: Box, looseRefused: boolean): Promise<Checkout[]> {
  const listing = (await must(box, ["sh", "-c", FIND_REPOS], `could not look for checkouts in ${box.info.name}`)).split("\n").filter(line => line !== "");
  const found = new Map<string, Checkout>();
  const repos = listing.filter(line => !line.startsWith(ENTRY));
  const entries = listing.filter(line => line.startsWith(ENTRY)).map(line => line.slice(ENTRY.length));
  // A clone inside the working folder goes before the working folder itself, so its "commit
  // everything" doesn't run while the clone still has unsaved work.
  const inner = (repo: string): boolean => repo.startsWith(`${WORKDIR}/`);
  for (const repo of [...repos.filter(inner), ...repos.filter(repo => !inner(repo))]) {
    for (const checkout of parseWorktrees(await git(box, repo, "worktree", "list", "--porcelain"))) {
      const { path } = checkout;
      if (path !== HOME && !path.startsWith(`${HOME}/`)) {
        throw new Ds9Error("backup", `${path}, a worktree of ${repo}, is outside ${HOME}, so it can't be backed up. Copy out what you need`);
      }
      if (!found.has(path)) found.set(path, checkout);
    }
  }
  if (looseRefused && !found.has(WORKDIR) && entries.some(entry => !found.has(`${WORKDIR}/${entry}`))) {
    throw new Ds9Error("backup", `${box.info.name}'s working folder has files that are not in a Git checkout (an uploaded folder is not one), so they can't be backed up. Copy out what you need`);
  }
  return [...found.values()];
}

function parseWorktrees(porcelain: string): Checkout[] {
  const found: Checkout[] = [];
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) found.push({ path: line.slice("worktree ".length) });
    else if (line.startsWith("branch ")) found.at(-1)!.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
  }
  return found;
}

// True if it pushed the checkout, false if there was nothing to back up.
async function backUpCheckout(box: Box, { path, branch }: Checkout, message: string): Promise<boolean> {
  let target = branch;
  if (target === undefined || target === await defaultBranch(box, path)) {
    // The default branch is never committed to or pushed: changes, and commits
    // that exist only here, go to a new WIP branch.
    if (!await isDirty(box, path) && !await hasCommitsOnlyHere(box, path, target)) return false;
    target = await freeWipName(box, path, branch === undefined);
    await git(box, path, "switch", "-c", target, "HEAD");
  }
  if (await isDirty(box, path)) {
    await git(box, path, "add", "-A");
    await git(box, path, "commit", "-m", message);
  } else if (!await isUnpushed(box, path, target)) {
    return false;
  }
  await must(box, ["git", "-C", path, "push", "-u", "origin", target], `could not push ${path}`);
  return true;
}

const hasRef = async (box: Box, path: string, ref: string): Promise<boolean> =>
  (await tryGit(box, path, "show-ref", "--verify", "--quiet", ref)).exitCode === 0;

const isDirty = async (box: Box, path: string): Promise<boolean> => (await git(box, path, "status", "--porcelain")).trim() !== "";

async function defaultBranch(box: Box, path: string): Promise<string> {
  const head = await tryGit(box, path, "symbolic-ref", "--short", "refs/remotes/origin/HEAD");
  if (head.exitCode === 0 && head.stdout.trim() !== "") return head.stdout.trim().replace(/^origin\//, "");
  for (const name of ["main", "master"]) {
    if (await hasRef(box, path, `refs/remotes/origin/${name}`)) return name;
  }
  throw new Ds9Error("backup", `cannot tell the default branch of ${path}`);
}

// True if `branch` has commits origin lacks. A branch origin doesn't have counts only the commits no
// origin branch has. It reads remote-tracking refs, which a push updates, so it needs no network.
async function isUnpushed(box: Box, path: string, branch: string): Promise<boolean> {
  const remote = await tryGit(box, path, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`);
  const range = remote.exitCode === 0 ? [`origin/${branch}..${branch}`] : [branch, "--not", "--remotes=origin"];
  return (await git(box, path, "rev-list", "--count", ...range)).trim() !== "0";
}

// True if HEAD has commits that would be lost with the sandbox. No branch means a detached HEAD.
async function hasCommitsOnlyHere(box: Box, path: string, branch: string | undefined): Promise<boolean> {
  if (branch !== undefined) return isUnpushed(box, path, branch);
  const remotes = await tryGit(box, path, "branch", "-r", "--contains", "HEAD");
  return remotes.exitCode !== 0 || remotes.stdout.trim() === "";
}

// `ds9/<name>-wip`, else -wip-2, -wip-3 and so on: the first that is free here and on origin.
// A detached HEAD skips the plain name.
async function freeWipName(box: Box, path: string, detached: boolean): Promise<string> {
  const base = `ds9/${box.info.name}-wip`;
  const taken = async (branch: string): Promise<boolean> =>
    await hasRef(box, path, `refs/heads/${branch}`) || await hasRef(box, path, `refs/remotes/origin/${branch}`);
  if (!detached && !await taken(base)) return base;
  let n = 2;
  while (await taken(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}
