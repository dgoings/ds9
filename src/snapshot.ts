import { spawn } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Ds9Error } from "./errors.ts";
import { spawnRunner, type Runner } from "./proc.ts";

export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

// Git's listing of `dir`, or undefined when Git itself says `dir` is not in a repository. Any other failure
// (dubious ownership, a damaged index, no git) throws: taking the folder whole would upload the ignored files too.
async function lsFiles(dir: string, runner: Runner): Promise<string | undefined> {
  const argv = ["git", "-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard"];
  const refused = (why: string, cause?: unknown) =>
    new Ds9Error("upload", `can't list the files of ${dir} with Git (${why}). Nothing was uploaded.`, { command: argv.join(" "), cause });
  let r;
  try { r = await runner(argv, { env: { LC_ALL: "C" } }); } catch (cause) {
    throw refused((cause as Error).message, cause);
  }
  if (r.code === 0) return r.stdout;
  const why = r.stderr.trim().split("\n").pop() || `git exited with code ${r.code}`;
  // Only Git's message for a folder in no repository at all. A broken .git pointer says "not a git repository: <path>",
  // and a damaged or empty .git folder gives the same message as no repository: a .git in or above `dir` refuses it.
  if (/not a git repository \(or any/i.test(r.stderr) && !await gitAbove(dir)) return undefined;
  throw refused(why);
}

// True when `dir` or a folder above it has a `.git` entry (a folder or a file).
async function gitAbove(dir: string): Promise<boolean> {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (await lstat(join(d, ".git")).then(() => true, () => false)) return true;
    if (dirname(d) === d) return false;
  }
}

// True when a part of `name` above its last component is a symbolic link (or missing): tar would open the path through it.
async function behindLink(dir: string, name: string): Promise<boolean> {
  for (let parent = dirname(name); parent !== "." && parent !== "/"; parent = dirname(parent)) {
    const found = await lstat(join(dir, parent)).catch(() => undefined);
    if (found === undefined || found.isSymbolicLink()) return true;
  }
  return false;
}

// `files` (relative to `dir`) without those that `dir`'s own ignore rules match, even for files Git tracks elsewhere.
async function notIgnoredBy(dir: string, files: string[], runner: Runner): Promise<string[]> {
  if (files.length === 0) return files;
  const argv = ["git", "-C", dir, "check-ignore", "--no-index", "-z", "--stdin"];
  const refused = (why: string, cause?: unknown) =>
    new Ds9Error("upload", `can't list the files of ${dir} with Git (${why}). Nothing was uploaded.`, { command: argv.join(" "), cause });
  let r;
  try { r = await runner(argv, { env: { LC_ALL: "C" }, input: files.map(f => `${f}\0`).join("") }); } catch (cause) {
    throw refused((cause as Error).message, cause);
  }
  if (r.code === 1) return files;
  if (r.code !== 0) throw refused(r.stderr.trim().split("\n").pop() || `git exited with code ${r.code}`);
  const ignored = new Set(r.stdout.split("\0"));
  return files.filter(f => !ignored.has(f));
}

// The files and links behind Git's listing of `dir`. Git names a submodule, or another repo inside the checkout,
// as one folder, and tar would take all of it, ignored files and .git too. So Git lists each such folder itself,
// and `dir`'s own ignore rules are applied to what that listing returns.
async function listedFiles(dir: string, listing: string, runner: Runner): Promise<string[]> {
  const files = new Set<string>();
  for (const name of new Set(listing.split("\0"))) {
    if (name === "" || name === "./") continue; // "./" is how a submodule that isn't checked out lists itself
    if (await behindLink(dir, name)) continue;
    const found = await lstat(join(dir, name)).catch(() => undefined);
    if (found === undefined) continue;
    if (!found.isDirectory()) { files.add(name); continue; }
    const inner = await lsFiles(join(dir, name), runner);
    if (inner === undefined) throw new Ds9Error("upload", `can't list the files of ${join(dir, name)} with Git (not a git repository). Nothing was uploaded.`);
    const nested = (await listedFiles(join(dir, name), inner, runner)).map(file => join(name, file));
    for (const file of await notIgnoredBy(dir, nested, runner)) files.add(file);
  }
  return [...files];
}

async function filesToTake(dir: string, runner: Runner): Promise<string[]> {
  const r = await lsFiles(dir, runner);
  if (r !== undefined) return listedFiles(dir, r, runner);
  // Git says this is in no repository at all: take everything (tar goes down into the folders), but never a .git.
  try { return (await readdir(dir)).filter(name => name !== ".git"); } catch (cause) {
    throw new Ds9Error("upload", `can't read ${dir}: ${(cause as Error).message}`, { cause });
  }
}

// tar's output is binary, so it can't go through the string Runner.
function pack(dir: string, files: string[]): Promise<Uint8Array> {
  const argv = ["tar", "-czf", "-", "-C", dir, "--null", "-T", "-"];
  const failed = (why: string, cause?: unknown) => new Ds9Error("upload", why, { command: argv.join(" "), cause });
  return new Promise((resolve, reject) => {
    // COPYFILE_DISABLE stops macOS tar adding "._" files.
    const child = spawn(argv[0]!, argv.slice(1), { env: { ...process.env, COPYFILE_DISABLE: "1" }, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (d: Buffer) => {
      size += d.length;
      if (size <= MAX_UPLOAD_BYTES) { out.push(d); return; }
      child.kill("SIGKILL");
      reject(failed(`${dir} is more than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB compressed, which is too large to upload`));
    });
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.stdin.on("error", () => {}); // tar may exit before reading the whole list
    child.on("error", e => reject(failed(`could not start tar: ${e.message}`, e)));
    child.on("close", code => {
      if (code === 0) resolve(new Uint8Array(Buffer.concat(out)));
      else reject(failed(`tar could not pack ${dir}: ${Buffer.concat(err).toString("utf8").trim().slice(-2000)}`));
    });
    child.stdin.end(files.map(name => `${name}\0`).join(""));
  });
}

// A gzipped tar of the folder: the files Git tracks plus untracked files that aren't ignored, and only those that exist.
// A folder that isn't a Git checkout is taken whole. Larger than MAX_UPLOAD_BYTES throws.
export async function snapshot(dir: string, runner: Runner = spawnRunner): Promise<Uint8Array> {
  return pack(dir, await filesToTake(dir, runner));
}
