// The project file of a GitHub repo, read with gh, and the `./` kit folders it names, fetched into the cache.
// A port of ds9/kits.py. The file comes from the repo, so it is untrusted: every entry is checked before any is
// fetched, a path stays inside the repo and never reaches git as an option, and a fetched folder that is a
// symlink, or sits under one, is refused.
import { lstat, mkdir, mkdtemp, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, join, posix, sep } from "node:path";
import { Ds9Error } from "../errors.ts";
import { parseProject } from "../project.ts";
import type { ProcOptions, RunResult, Runner } from "../proc.ts";
import type { Project } from "../types.ts";

const FILE = ".ds9/sandbox.json";
const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const HELPER = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

// An entry as Python's %r shows it, with control characters escaped so a hostile entry can't write to the terminal.
const q = (s: string): string =>
  `'${s.replace(/[\x00-\x1f\x7f]/g, c => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`)}'`;
const detail = (r: RunResult): string => (r.stderr + r.stdout).trim() || "gh failed";
const firstOf = (r: RunResult): string => (r.stderr || r.stdout).trim() || "gh failed";
// A ref in a URL path, keeping its slashes, as Python's quote(ref, safe="/").
const quoteRef = (ref: string): string => encodeURIComponent(ref).replace(/%2F/g, "/");

type Entry = { entry: string; kind: "reference" } | { entry: string; kind: "path"; folder: string };

function classify(repo: string, entry: string): Entry {
  if (entry.startsWith("./")) {
    const folder = posix.normalize(entry).replace(/\/+$/, "");
    if (folder === "" || folder === "." || folder === ".." || folder.startsWith("../") || folder.startsWith("/")) {
      throw new Ds9Error("kits", `${repo}: kit entry ${q(entry)}: a path must stay inside the repo`);
    }
    // It would reach git as an option.
    if (folder.split("/").some(part => part.startsWith("-"))) {
      throw new Ds9Error("kits", `${repo}: kit entry ${q(entry)}: path parts can't start with '-'`);
    }
    return { entry, kind: "path", folder };
  }
  // A reference never looks like a host path or an option to sbx.
  if (entry.includes("/") && (entry.includes(":") || entry.includes("@")) && !"./~-".includes(entry[0]!)) {
    return { entry, kind: "reference" };
  }
  throw new Ds9Error("kits", `${repo}: kit entry ${q(entry)} is neither a kit reference (registry/name:tag) nor a ./path in the repo`);
}

async function readFile(runner: Runner, repo: string, ref: string | undefined): Promise<string | undefined> {
  const argv = ["gh", "api", `repos/${repo}/contents/${FILE}${ref === undefined ? "" : `?ref=${quoteRef(ref)}`}`];
  const r = await runner(argv);
  if (r.code !== 0) {
    const why = detail(r);
    if (why.includes("Not Found") || why.includes("HTTP 404")) return undefined;
    throw new Ds9Error("project", `${repo}: could not read ${FILE}: ${why}`, { command: argv.join(" ") });
  }
  try {
    const content = (JSON.parse(r.stdout) as { content?: unknown }).content;
    if (typeof content !== "string") throw new Error("no file content");
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(content, "base64"));
  } catch (e) {
    throw new Ds9Error("project", `${repo}: ${FILE} is not readable JSON (${e instanceof Error ? e.message : String(e)})`, { cause: e });
  }
}

async function commitSha(runner: Runner, repo: string, ref: string | undefined): Promise<string> {
  const argv = ["gh", "api", `repos/${repo}/commits/${ref === undefined ? "HEAD" : quoteRef(ref)}`, "--jq", ".sha"];
  const r = await runner(argv);
  const sha = r.stdout.trim();
  if (r.code !== 0 || !SHA.test(sha)) {
    throw new Ds9Error("kits", `${repo}: could not find the commit for ${ref ?? "the default branch"}: ${firstOf(r)}`, { command: argv.join(" ") });
  }
  return sha;
}

const isDir = (path: string): Promise<boolean> => stat(path).then(s => s.isDirectory(), () => false);

// A cache step that failed, as a Ds9Error that names the repo and the folder.
async function caching<T>(repo: string, folder: string, work: Promise<T>): Promise<T> {
  try { return await work; } catch (e) {
    throw new Ds9Error("kits", `${repo}: could not cache the kit ${folder}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
}

// The cached copy of `folder` at `sha`, fetched when it isn't there.
async function fetchFolder(runner: Runner, home: string, repo: string, sha: string, entry: string, folder: string): Promise<string> {
  const root = join(home, "cache", "kits", `${repo.replace("/", "-")}-${sha}`);
  const dest = join(root, ...folder.split("/"));
  if (await isDir(dest)) return dest;
  await caching(repo, folder, mkdir(dirname(root), { recursive: true }));
  // A scratch clone of its own beside the cache entry, so the move into place stays on one filesystem, a half
  // finished fetch is never a cache hit, and two fetches at once never share one.
  const scratch = await caching(repo, folder, mkdtemp(`${root}.fetch-`));
  try {
    await sparseCheckout(runner, repo, sha, entry, folder, scratch);
    const fetched = join(scratch, ...folder.split("/"));
    // The repo controls the checkout, so a symlink anywhere on the path could point outside it: the real path must
    // stay under the scratch clone.
    const inside = await Promise.all([realpath(fetched), realpath(scratch)])
      .then(([f, s]) => f.startsWith(s + sep), () => false);
    const link = await lstat(fetched).then(s => s.isSymbolicLink(), () => true);
    if (!inside || link || !(await isDir(fetched))) {
      throw new Ds9Error("kits", `${repo}: kit entry ${q(entry)} is not a folder at ${sha.slice(0, 12)}`);
    }
    await caching(repo, folder, mkdir(dirname(dest), { recursive: true }));
    // A fetch of the same folder that finished first has put it there already: its copy is kept.
    await caching(repo, folder, rename(fetched, dest).catch(async e => { if (!(await isDir(dest))) throw e; }));
  } finally {
    await caching(repo, folder, rm(scratch, { recursive: true, force: true }));
  }
  return dest;
}

async function sparseCheckout(runner: Runner, repo: string, sha: string, entry: string, folder: string, scratch: string): Promise<void> {
  const git = ["git", "-C", scratch];
  // The laptop's git may have no credential for a private repo, and gh does. `checkout` fetches the blobs the
  // filter left out, so it needs the helper too. Neither waits at a prompt for a missing credential.
  // core.symlinks=false checks a symlink out as a small file, so nothing in the kit can point outside it.
  const network: ProcOptions = { env: { GIT_TERMINAL_PROMPT: "0" } };
  const steps: [string, string[], ProcOptions | undefined][] = [
    ["init", ["git", "init", "--quiet", scratch], undefined],
    ["remote add", [...git, "remote", "add", "origin", `https://github.com/${repo}.git`], undefined],
    ["sparse-checkout", [...git, "sparse-checkout", "set", folder], undefined],
    ["fetch", [...git, ...HELPER, "fetch", "--quiet", "--depth", "1", "--filter=blob:none", "origin", sha], network],
    ["checkout", [...git, ...HELPER, "-c", "core.symlinks=false", "checkout", "--quiet", "FETCH_HEAD"], network],
  ];
  for (const [label, argv, opts] of steps) {
    const r = await (opts === undefined ? runner(argv) : runner(argv, opts));
    if (r.code !== 0) {
      throw new Ds9Error("kits", `${repo}: kit entry ${q(entry)}: git ${label} failed: ${(r.stderr || r.stdout).trim()}`, { command: argv.join(" ") });
    }
  }
}

// The project file of `repo` at `ref` (its default branch when there is none), read with gh, and its kits:
// references unchanged, `./` entries as absolute paths in `<home>/cache/kits`. Undefined: the repo has no file.
// With `fetch: false` every entry is still checked, but no commit is looked up and nothing is cloned: the `./`
// entries come back as written.
export async function repoProject(deps: { runner: Runner; home: string }, repo: string, ref?: string, opts?: { fetch?: boolean }):
  Promise<{ project: Project; kits: string[] } | undefined> {
  if (!REPO.test(repo)) throw new Ds9Error("project", `${q(repo)} is not an owner/name GitHub repo`);
  // Git refuses a ref with a part that starts with a dot, so one can only be a way to walk the API's paths.
  if (ref !== undefined && ref.split("/").some(part => part === "" || part.startsWith("."))) {
    throw new Ds9Error("project", `${repo}: ${q(ref)} is not a ref`);
  }
  const text = await readFile(deps.runner, repo, ref);
  if (text === undefined) return undefined;
  let project: Project;
  try { project = parseProject(text); } catch (e) {
    if (!(e instanceof Ds9Error)) throw e;
    throw new Ds9Error(e.step, `${repo}: ${e.message}`, { cause: e });
  }
  // Every entry is checked before any is fetched.
  const entries = project.kits.map(entry => classify(repo, entry));
  if (opts?.fetch === false) return { project, kits: entries.map(e => e.entry) };
  let sha: string | undefined;
  const kits: string[] = [];
  for (const e of entries) {
    if (e.kind === "reference") { kits.push(e.entry); continue; }
    sha ??= await commitSha(deps.runner, repo, ref);
    kits.push(await fetchFolder(deps.runner, deps.home, repo, sha, e.entry, e.folder));
  }
  return { project, kits };
}
