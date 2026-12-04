import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kitSetKey, kitTemplates, RECORD_FILE, TEMPLATE_PLATFORM } from "../src/local/kitrecord.ts";

// A temp DS9 home, and two kit folders in it: never the real ~/.ds9.
function setup() {
  const root = mkdtempSync(join(tmpdir(), "ds9-kitrecord-"));
  const home = join(root, "home");
  const base = join(root, "kits", "base");
  const t3 = join(root, "kits", "t3");
  mkdirSync(join(base, "files"), { recursive: true });
  mkdirSync(t3, { recursive: true });
  writeFileSync(join(base, "spec.yaml"), "name: base\n");
  writeFileSync(join(base, "files", "a.sh"), "echo a\n");
  writeFileSync(join(t3, "spec.yaml"), "name: t3\n");
  return { root, home, base, t3, file: join(home, RECORD_FILE) };
}
const parts = (kits: string[], over: Partial<{ account: string; cpus: number; memoryGb: number; platform: string }> = {}) =>
  ({ account: "acct-a", base: "claude", kits, cpus: 2, memoryGb: 4, platform: "linux/arm64", ...over });

test("the key is the same for the same kits, account, size and platform, and differs when any of them changes", async () => {
  const { base, t3 } = setup();
  const key = await kitSetKey(parts([base, t3]));
  assert.match(key!, /^[0-9a-f]{64}$/);
  assert.equal(await kitSetKey(parts([base, t3])), key);
  assert.notEqual(await kitSetKey(parts([base, t3], { account: "acct-b" })), key);
  assert.notEqual(await kitSetKey(parts([base, t3], { cpus: 4 })), key);
  assert.notEqual(await kitSetKey(parts([base, t3], { memoryGb: 8 })), key);
  assert.notEqual(await kitSetKey(parts([base, t3], { platform: "linux/amd64" })), key);
  assert.notEqual(await kitSetKey(parts([base])), key);
  // A changed file, a new file, or a renamed one is another kit set.
  writeFileSync(join(base, "files", "a.sh"), "echo b\n");
  const changed = await kitSetKey(parts([base, t3]));
  assert.notEqual(changed, key);
  writeFileSync(join(base, "files", "b.sh"), "");
  const added = await kitSetKey(parts([base, t3]));
  assert.notEqual(added, changed);
  // A file moved from one kit to the other is another kit set too.
  writeFileSync(join(t3, "b.sh"), "");
  const { rmSync } = await import("node:fs");
  rmSync(join(base, "files", "b.sh"));
  assert.notEqual(await kitSetKey(parts([base, t3])), added);
});

test("a kit that isn't a folder on this laptop has no key", async () => {
  const { base, root } = setup();
  assert.equal(await kitSetKey(parts([base, "org/kit:1"])), undefined);
  assert.equal(await kitSetKey(parts([join(root, "missing")])), undefined);
  writeFileSync(join(root, "file"), "x");
  assert.equal(await kitSetKey(parts([join(root, "file")])), undefined);
});

test("a template saved is found again; forgotten, it is gone; the file is written whole and nothing is left beside it", async () => {
  const { home, base, t3, file } = setup();
  const record = kitTemplates({ home, account: "acct-a" });
  assert.equal(await record.find("claude", [base, t3], {}), undefined);
  await record.save("claude", [base, t3], {}, "images/tmpl_abc");
  assert.equal(await record.find("claude", [base, t3], {}), "images/tmpl_abc");
  // The default size is the build's: 2 CPUs and 4 GB.
  assert.equal(await record.find("claude", [base, t3], { cpus: 2, memoryGb: 4 }), "images/tmpl_abc");
  assert.equal(await record.find("claude", [base, t3], { cpus: 4, memoryGb: 8 }), undefined);
  // A Codex template of the same kits is another one.
  assert.equal(await record.find("codex", [base, t3], {}), undefined);
  await record.save("codex", [base, t3], {}, "images/tmpl_cdx");
  assert.equal(await record.find("codex", [base, t3], {}), "images/tmpl_cdx");
  assert.equal(await record.find("claude", [base, t3], {}), "images/tmpl_abc");
  await record.forget("codex", [base, t3], {});
  // Another account on the same laptop has its own templates.
  assert.equal(await kitTemplates({ home, account: "acct-b" }).find("claude", [base, t3], {}), undefined);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.version, 1);
  const entries = Object.values(saved.templates) as { template: string; kits: string[]; savedAt: string }[];
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0]!.template, entries[0]!.kits], ["images/tmpl_abc", [base, t3]]);
  assert.equal(JSON.stringify(saved).includes("acct-a"), false);
  // The key names the template's platform, linux/arm64, whatever this laptop is.
  assert.equal(TEMPLATE_PLATFORM, "linux/arm64");
  assert.deepEqual(Object.keys(saved.templates), [await kitSetKey(parts([base, t3]))]);
  await record.save("claude", [base], { cpus: 4, memoryGb: 8 }, "images/tmpl_big");
  await record.forget("claude", [base, t3], {});
  assert.equal(await record.find("claude", [base, t3], {}), undefined);
  assert.equal(await record.find("claude", [base], { cpus: 4, memoryGb: 8 }), "images/tmpl_big");
  assert.deepEqual(readdirSync(home), [RECORD_FILE]);
});

test("a missing, unreadable or malformed record file is treated as empty", async () => {
  const { home, base, file } = setup();
  const record = kitTemplates({ home, account: "acct-a" });
  assert.equal(await record.find("claude", [base], {}), undefined); // no home folder at all
  mkdirSync(home, { recursive: true });
  for (const text of ["", "{", "null", "[]", '{"version":1}', '{"version":1,"templates":[]}', '{"version":2,"templates":{}}']) {
    writeFileSync(file, text);
    assert.equal(await record.find("claude", [base], {}), undefined, text);
    await record.save("claude", [base], {}, "images/tmpl_abc");
    assert.equal(await record.find("claude", [base], {}), "images/tmpl_abc", text);
    await record.forget("claude", [base], {});
  }
  // An entry that isn't a template is no entry.
  const key = await kitSetKey(parts([base]));
  writeFileSync(file, JSON.stringify({ version: 1, templates: { [key!]: { template: "docker.io/x:1", kits: [base] } } }));
  assert.equal(await record.find("claude", [base], {}), undefined);
  // A record that is a folder can't be read or written: a find misses, and a save says why.
  const { rmSync } = await import("node:fs");
  rmSync(file);
  mkdirSync(file);
  assert.equal(await record.find("claude", [base], {}), undefined);
  await assert.rejects(record.save("claude", [base], {}, "images/tmpl_abc"));
});

test("kits with no key are neither found nor saved", async () => {
  const { home, base } = setup();
  const record = kitTemplates({ home, account: "acct-a" });
  await record.save("claude", [base, "org/kit:1"], {}, "images/tmpl_abc");
  assert.equal(await record.find("claude", [base, "org/kit:1"], {}), undefined);
  assert.throws(() => readFileSync(join(home, RECORD_FILE)));
});
