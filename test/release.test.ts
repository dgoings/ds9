import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const render = new URL("../scripts/render-formula", import.meta.url).pathname;
const tarballScript = new URL("../scripts/release-tarball", import.meta.url).pathname;
const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

test("render-formula fills in the release URL and the tarball's sha256", () => {
  const dir = mkdtempSync(join(tmpdir(), "ds9-formula-"));
  const tarball = join(dir, "ds9-1.2.3.tar.gz");
  writeFileSync(tarball, "not really a tarball");
  const out = join(dir, "Formula", "ds9.rb");
  const r = spawnSync(render, ["1.2.3", tarball, out], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const formula = readFileSync(out, "utf8");
  const sha = createHash("sha256").update("not really a tarball").digest("hex");
  assert.match(formula, /^class Ds9 < Formula$/m);
  assert.ok(formula.includes(`url "https://github.com/dgoings/ds9/releases/download/v1.2.3/ds9-1.2.3.tar.gz"`));
  assert.ok(formula.includes(`sha256 "${sha}"`));
  assert.equal(formula.includes("@"), false);
  for (const part of ['depends_on "node"', 'libexec.install Dir["*"]', 'bin.install_symlink libexec/"bin/ds9"', "brew install docker/tap/sbx", "ds9 setup", 'shell_output("#{bin}/ds9 version")'])
    assert.ok(formula.includes(part), part);
  rmSync(dir, { recursive: true, force: true });
});
for (const bad of [["v1.2.3", "t", "o"], ["1.2.3", "/no/such/tarball", "o"], ["1.2.3"]])
  test(`render-formula refuses ${bad.join(" ")}`, () => {
    const r = spawnSync(render, bad, { encoding: "utf8" });
    assert.equal(r.status, 2);
    assert.notEqual(r.stderr, "");
  });

// A brew install has no docs/, so a message names the doc by its GitHub URL, not by its path in the repo.
test("no message in src points at docs/ by path", () => {
  const src = new URL("../src/", import.meta.url).pathname;
  const files = (readdirSync(src, { recursive: true }) as string[]).filter(f => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  const bad = files.flatMap(f => readFileSync(join(src, f), "utf8").split("\n")
    .map((line, i) => ({ where: `${f}:${i + 1}`, line }))
    .filter(({ line }) => !/^\s*\/\//.test(line) && /(?<!blob\/main\/)docs\/\w+\.md/.test(line)));
  assert.deepEqual(bad, []);
});

// The tarball is built from the committed tree, with the production dependencies from npm's cache.
test("release-tarball packs bin, src without tests, kits beside src, skills and node_modules, and nothing else", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ds9-tarball-")));
  const r = spawnSync(tarballScript, [dir], { encoding: "utf8", env: { ...process.env, npm_config_offline: "true" } });
  assert.equal(r.status, 0, r.stderr);
  const tarball = join(dir, `ds9-${version}.tar.gz`);
  assert.equal(r.stdout.trim(), tarball);
  const listing = spawnSync("tar", ["-tvzf", tarball], { encoding: "utf8" });
  assert.equal(listing.status, 0, listing.stderr);
  const files = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8" }).stdout.split("\n").filter(f => f !== "");
  const top = `ds9-${version}/`;
  assert.ok(files.every(f => f.startsWith(top)), "everything is under one folder");
  const inside = new Set(files.map(f => f.slice(top.length).split("/")[0]));
  for (const part of ["bin", "src", "kits", "skills", "node_modules", "package.json", "package-lock.json", "README.md"])
    assert.ok(inside.has(part), part);
  for (const part of inside)
    assert.ok(["", "bin", "src", "kits", "skills", "node_modules", "package.json", "package-lock.json", "README.md", "LICENSE"].includes(part), `unexpected ${part}`);
  for (const f of [`${top}bin/ds9`, `${top}src/index.ts`, `${top}src/cli/main.ts`, `${top}kits/t3/t3.yaml`, `${top}skills/ds9-subagents/SKILL.md`, `${top}node_modules/@docker/sandboxes/package.json`])
    assert.ok(files.includes(f), f);
  assert.deepEqual(files.filter(f => f.endsWith(".test.ts") && !f.startsWith(`${top}node_modules/`)), []);
  // The kits' scripts keep their mode, so the kit builds can run them.
  const scripts = listing.stdout.split("\n").filter(l => / ds9-[^ ]+\/kits\/[^ ]+\/scripts\/[^ ]+[^/]$/.test(l));
  assert.notEqual(scripts.length, 0);
  for (const l of scripts) assert.match(l, /^-rwx/, l);
  rmSync(dir, { recursive: true, force: true });
});

test("release-tarball packs what is committed, not edits in the working tree", () => {
  const root = new URL("..", import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), "ds9-tarball-head-"));
  const repo = join(dir, "repo");
  const git = (...args: string[]): string => {
    const r = spawnSync("git", args, { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("clone", "-q", "--no-checkout", root, repo);
  git("-C", repo, "checkout", "-q", git("-C", root, "rev-parse", "HEAD"));
  // This script, as it is now, run in the clone.
  writeFileSync(join(repo, "scripts", "release-tarball"), readFileSync(tarballScript), { mode: 0o755 });
  writeFileSync(join(repo, "src", "index.ts"), readFileSync(join(repo, "src", "index.ts"), "utf8") + "// not committed\n");
  writeFileSync(join(repo, "src", "untracked.ts"), "// not committed\n");
  rmSync(join(repo, "README.md"));
  const r = spawnSync(join(repo, "scripts", "release-tarball"), [join(dir, "out")], { encoding: "utf8", env: { ...process.env, npm_config_offline: "true" } });
  assert.equal(r.status, 0, r.stderr);
  const top = `ds9-${version}`;
  const x = spawnSync("tar", ["-xzf", r.stdout.trim(), "-C", dir, `${top}/src`, `${top}/README.md`], { encoding: "utf8" });
  assert.equal(x.status, 0, x.stderr);
  assert.equal(readFileSync(join(dir, top, "src", "index.ts"), "utf8").includes("not committed"), false);
  assert.equal(readdirSync(join(dir, top, "src")).includes("untracked.ts"), false);
  rmSync(dir, { recursive: true, force: true });
});
