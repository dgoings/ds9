import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("the repo has no Python", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = execFileSync("git", ["ls-files", "*.py", "pyproject.toml", "setup.cfg", ".python-version"], { cwd: root, encoding: "utf8" });
  assert.equal(files, "");
});
