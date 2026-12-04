import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const render = new URL("../scripts/render-formula", import.meta.url).pathname;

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
