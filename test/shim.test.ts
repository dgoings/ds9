import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// bin/ds9 is the shell shim that finds a Node 26 and runs src/cli/main.ts. These run it against fake node programs.
const shim = new URL("../bin/ds9", import.meta.url).pathname;
let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "ds9-shim-"))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

// A node that reports `version` and otherwise prints who it is and what it was given.
function fakeNode(binDir: string, version: string, name: string): void {
  mkdirSync(binDir, { recursive: true });
  const file = join(binDir, "node");
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\necho "${name} $*"\n`);
  chmodSync(file, 0o755);
}
// The layout brew leaves: the shim in the keg's libexec, linked from the keg's bin, which <prefix>/bin links to, and
// <prefix>/opt/ds9 a link to the keg.
function brewLayout(): { prefix: string; libexec: string } {
  const prefix = join(dir, "homebrew");
  const keg = join(prefix, "Cellar", "ds9", "0.1.0");
  const libexec = join(keg, "libexec");
  mkdirSync(join(libexec, "bin"), { recursive: true });
  copyFileSync(shim, join(libexec, "bin", "ds9"));
  mkdirSync(join(keg, "bin"), { recursive: true });
  symlinkSync("../libexec/bin/ds9", join(keg, "bin", "ds9"));
  mkdirSync(join(prefix, "bin"), { recursive: true });
  symlinkSync("../Cellar/ds9/0.1.0/bin/ds9", join(prefix, "bin", "ds9"));
  mkdirSync(join(prefix, "opt"), { recursive: true });
  symlinkSync("../Cellar/ds9/0.1.0", join(prefix, "opt", "ds9"));
  return { prefix, libexec };
}
const run = (program: string, path: string) =>
  spawnSync(program, ["version"], { env: { PATH: path, HOME: join(dir, "home") }, encoding: "utf8" });

test("installed by brew, the shim runs Homebrew's node even when an older one comes first on PATH", () => {
  const { prefix, libexec } = brewLayout();
  fakeNode(join(prefix, "opt", "node", "bin"), "v26.1.0", "brew-node");
  fakeNode(join(dir, "old"), "v22.3.0", "old-node");
  for (const entry of [join(prefix, "bin", "ds9"), join(prefix, "opt", "ds9", "bin", "ds9")]) {
    const r = run(entry, `${join(dir, "old")}:/usr/bin:/bin`);
    assert.equal(r.stderr, "", entry);
    assert.equal(r.stdout, `brew-node ${join(libexec, "src", "cli", "main.ts")} version\n`, entry);
  }
});
test("in a checkout, a Node 26 on PATH runs the checkout's main.ts", () => {
  const root = join(dir, "checkout");
  mkdirSync(join(root, "bin"), { recursive: true });
  copyFileSync(shim, join(root, "bin", "ds9"));
  fakeNode(join(dir, "n26"), "v26.0.0", "path-node");
  const r = run(join(root, "bin", "ds9"), `${join(dir, "n26")}:/usr/bin:/bin`);
  assert.equal(r.stdout, `path-node ${join(root, "src", "cli", "main.ts")} version\n`);
});
test("in a checkout without Node 26, the shim falls back to nvm's newest 26", () => {
  const root = join(dir, "checkout");
  mkdirSync(join(root, "bin"), { recursive: true });
  copyFileSync(shim, join(root, "bin", "ds9"));
  fakeNode(join(dir, "old"), "v22.3.0", "old-node");
  fakeNode(join(dir, "home", ".local", "share", "nvm", "v26.2.0", "bin"), "v26.2.0", "nvm-node");
  const r = run(join(root, "bin", "ds9"), `${join(dir, "old")}:/usr/bin:/bin`);
  assert.equal(r.stdout, `nvm-node ${join(root, "src", "cli", "main.ts")} version\n`);
});
test("with no Node 26 anywhere, the shim says so and exits 1", () => {
  const root = join(dir, "checkout");
  mkdirSync(join(root, "bin"), { recursive: true });
  copyFileSync(shim, join(root, "bin", "ds9"));
  fakeNode(join(dir, "old"), "v22.3.0", "old-node");
  const r = run(join(root, "bin", "ds9"), `${join(dir, "old")}:/usr/bin:/bin`);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ds9 needs Node 26 or newer; this is v22\.3\.0/);
});
