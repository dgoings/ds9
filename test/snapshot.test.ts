import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot } from "../src/snapshot.ts";
import type { Runner } from "../src/proc.ts";
import { Ds9Error } from "../src/errors.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ds9-snapshot-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const names = (bytes: Uint8Array): string[] =>
  execFileSync("tar", ["-tzf", "-"], { input: bytes }).toString("utf8").split("\n").filter(n => n !== "");
// The machine's own Git settings (a global excludes file, commit signing, hooks) stay out of the test.
const git = (...args: string[]): void => {
  execFileSync("git", ["-C", dir, "-c", "user.name=ds9", "-c", "user.email=ds9@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
};
const write = (name: string, text = name): void => writeFileSync(join(dir, name), text);

test("takes tracked and untracked files, not ignored ones", async () => {                    // Review Focus 4
  git("init", "-q");
  write("a.txt"); write("e.txt"); write(".gitignore", "*.log\n");
  git("add", "a.txt", "e.txt");
  git("commit", "-q", "-m", "Add files");
  write("b.txt"); write("c d.txt"); write("ignored.log");
  unlinkSync(join(dir, "e.txt"));
  assert.deepEqual(names(await snapshot(dir)).sort(), [".gitignore", "a.txt", "b.txt", "c d.txt"]);
});
// Git lists a submodule, or another repo inside the checkout, as one folder. tar would take everything in it.
test("a repo inside the checkout keeps its ignored files to itself", async () => {
  git("init", "-q");
  for (const [repo, tracked] of [["untracked", false], ["linked", true]] as const) {
    git("init", "-q", repo);
    write(`${repo}/.gitignore`, "*.env\n"); write(`${repo}/n.txt`); write(`${repo}/secret.env`);
    if (!tracked) continue;   // "linked" is committed and added, as a submodule is
    git("-C", repo, "add", ".");
    git("-C", repo, "commit", "-q", "-m", "Add files");
    git("add", repo);
  }
  assert.deepEqual(names(await snapshot(dir)).sort(), ["linked/.gitignore", "linked/n.txt", "untracked/.gitignore", "untracked/n.txt"]);
});
test("a submodule that isn't checked out adds nothing", async () => {
  git("init", "-q");
  write("a.txt");
  git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sm`);
  mkdirSync(join(dir, "sm"));
  assert.deepEqual(names(await snapshot(dir)), ["a.txt"]);
});
test("a tracked file that is now a folder is listed file by file", async () => {
  git("init", "-q");
  write("x"); write(".gitignore", "*.env\n");
  git("add", "."); git("commit", "-q", "-m", "Add files");
  unlinkSync(join(dir, "x")); mkdirSync(join(dir, "x")); write("x/y.txt"); write("x/secret.env");
  assert.deepEqual(names(await snapshot(dir)).sort(), [".gitignore", "x/y.txt"]);
});
test("a file in a merge conflict is taken once, and a link to nowhere is taken as a link", async () => {
  git("init", "-q");
  write("f", "base"); git("add", "f"); git("commit", "-q", "-m", "Add f");
  git("checkout", "-q", "-b", "other"); write("f", "theirs"); git("commit", "-q", "-a", "-m", "Change f");
  git("checkout", "-q", "-"); write("f", "ours"); git("commit", "-q", "-a", "-m", "Change f too");
  assert.throws(() => git("merge", "other"));
  symlinkSync("/no/such/file", join(dir, "link"));
  assert.deepEqual(names(await snapshot(dir)).sort(), ["f", "link"]);
});
test("a folder that isn't a Git checkout is taken whole", async () => {
  write("x.txt"); mkdirSync(join(dir, "sub")); write("sub/y.txt");
  assert.deepEqual(names(await snapshot(dir)).filter(n => !n.endsWith("/")).sort(), ["sub/y.txt", "x.txt"]);
});
test("an empty Git checkout gives an empty archive, not an error", async () => {
  git("init", "-q");
  assert.deepEqual(names(await snapshot(dir)), []);
});
test("a folder that doesn't exist is a Ds9Error", async () => {
  await assert.rejects(snapshot("/no/such/folder"), (e: Ds9Error) => e instanceof Ds9Error && e.step === "upload");
});
test("a checkout Git can't list is refused, not uploaded whole", async () => {
  git("init", "-q");
  write(".gitignore", "*.env\n"); write("a.txt"); write("secret.env");
  git("add", "a.txt", ".gitignore"); git("commit", "-q", "-m", "Add files");
  writeFileSync(join(dir, ".git", "index"), "junk");
  await assert.rejects(snapshot(dir), (e: Ds9Error) =>
    e instanceof Ds9Error && e.step === "upload" && /can't list the files of .* with Git/.test(e.message) && /Nothing was uploaded/.test(e.message));
});
test("a missing git is an error, not a whole-folder upload", async () => {
  write("x.txt");
  const noGit: Runner = async argv => { throw new Ds9Error("spawn", `could not start ${argv[0]}: spawn ${argv[0]} ENOENT`, { command: argv.join(" ") }); };
  await assert.rejects(snapshot(dir, noGit), (e: Ds9Error) => e instanceof Ds9Error && e.step === "upload" && /can't list the files of .* with Git/.test(e.message));
});
// A listed name is only safe when nothing on the way to it is a link: tar opens the path through the link.
test("a file behind a linked folder is not uploaded", async () => {
  const outside = `${dir}-outside`;
  try {
    git("init", "-q");
    mkdirSync(join(dir, "conf")); write("conf/settings.json", "tracked"); write("a.txt");
    git("add", "."); git("commit", "-q", "-m", "Add files");
    mkdirSync(outside); writeFileSync(join(outside, "settings.json"), "OUTSIDE");
    rmSync(join(dir, "conf"), { recursive: true }); symlinkSync(outside, join(dir, "conf"));
    const got = names(await snapshot(dir));
    assert.ok(!got.includes("conf/settings.json"), got.join(","));
    assert.ok(got.includes("a.txt"));
  } finally { rmSync(outside, { recursive: true, force: true }); }
});
test("a nested repo behind a linked folder is not listed", async () => {
  const outside = `${dir}-outside`;
  try {
    git("init", "-q");
    write("a.txt");
    mkdirSync(join(outside, "sub"), { recursive: true });
    execFileSync("git", ["init", "-q", join(outside, "sub")], { stdio: "pipe" });
    writeFileSync(join(outside, "sub", "other.txt"), "OUTSIDE");
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},conf/sub`);
    symlinkSync(outside, join(dir, "conf"));
    const got = names(await snapshot(dir));
    assert.deepEqual(got.filter(n => n.startsWith("conf/")), []);
    assert.ok(got.includes("a.txt"));
  } finally { rmSync(outside, { recursive: true, force: true }); }
});
test("a nested repo's files obey the outer ignore rules", async () => {
  git("init", "-q");
  write(".gitignore", "*.env\n");
  git("init", "-q", "inner");
  write("inner/secret.env"); write("inner/n.txt");
  assert.deepEqual(names(await snapshot(dir)).sort(), [".gitignore", "inner/n.txt"]);
});
test("a checkout with a broken .git pointer is refused", async () => {
  write(".git", "gitdir: /no/such/dir\n"); write("a.txt"); write("secret.env");
  await assert.rejects(snapshot(dir), (e: Ds9Error) =>
    e instanceof Ds9Error && e.step === "upload" && /can't list the files of .* with Git/.test(e.message));
});
// An interrupted clone, or a backup restored without HEAD: Git says "not a git repository", but it is a checkout.
test("a checkout whose .git folder Git won't accept is refused, not uploaded whole", async () => {
  mkdirSync(join(dir, ".git")); write(".gitignore", ".env\nnode_modules/\n"); write("a.txt"); write(".env", "SECRET=1");
  await assert.rejects(snapshot(dir), (e: Ds9Error) =>
    e instanceof Ds9Error && e.step === "upload" && /can't list the files of .* with Git/.test(e.message) && /Nothing was uploaded/.test(e.message));
  // A folder below it is refused too: the .git is above it.
  mkdirSync(join(dir, "sub")); write("sub/b.txt");
  await assert.rejects(snapshot(join(dir, "sub")), (e: Ds9Error) => e instanceof Ds9Error && e.step === "upload" && /Nothing was uploaded/.test(e.message));
});
test("odd file names are archived as they are", async () => {
  git("init", "-q");
  const odd = ["-dash", " sp", "new\nline"];
  for (const n of odd) write(n);
  const out = mkdtempSync(join(tmpdir(), "ds9-snapshot-out-"));
  try {
    execFileSync("tar", ["-xzf", "-", "-C", out], { input: await snapshot(dir) });
    assert.deepEqual(readdirSync(out).sort(), [...odd].sort());
  } finally { rmSync(out, { recursive: true, force: true }); }
});
