import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

const root = new URL("../", import.meta.url).pathname;
const entries = ["src/cloud/backend.ts", "src/cloud/sdk.ts", "src/core.ts", "src/cloud/index.ts"];
const BANNED_MODULES = ["node:child_process", "node:fs", "node:os", "node:path", "child_process", "fs", "os", "path"];
const BANNED_FILES = new Set(["proc.ts", "project.ts", "snapshot.ts"]);
const IMPORT = /(?:^|\n)\s*(?:import|export)\s[^"'`;]*?from\s+["']([^"']+)["']|(?:^|\n)\s*import\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

test("nothing reachable from the cloud entry or the core touches the filesystem or a local binary", () => {
  const seen = new Set<string>();
  const problems: string[] = [];
  const queue = entries.map(e => resolve(root, e)).filter(existsSync);
  assert.ok(queue.length >= 2, "the cloud backend and sdk files exist");
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(IMPORT)) {
      const spec = m[1] ?? m[2] ?? m[3]!;
      if (BANNED_MODULES.includes(spec)) { problems.push(`${file} imports ${spec}`); continue; }
      if (!spec.startsWith(".")) continue;
      const target = resolve(dirname(file), spec);
      const rel = target.slice(root.length);
      if (rel.startsWith("src/local/") || rel.startsWith("src/cli/") || rel.startsWith("src/tailnet/") || rel.startsWith("src/t3/") || BANNED_FILES.has(basename(target))) { problems.push(`${file} imports ${spec}`); continue; }
      queue.push(target);
    }
  }
  assert.deepEqual(problems, []);
});
