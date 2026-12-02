import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { T3_HOSTS, T3_SETTINGS, T3_SETTINGS_FILE } from "../src/t3/layer.ts";
import { TAILNET_HOSTS } from "../src/tailnet/layer.ts";

const root = new URL("../", import.meta.url).pathname;
const KITS = ["kits/base/base.yaml", "kits/tailnet/tailnet.yaml", "kits/t3/t3.yaml", ".ds9/kit/workbook.yaml"];

test("every DS9 kit declares its agent context as @2 only", () => {
  for (const file of KITS) {
    const text = readFileSync(join(root, file), "utf8");
    assert.equal(text.includes("agent-context@1"), false, file);
    assert.equal(text.includes("agent-context@2"), true, file);
  }
});

// The `- host` lines under network-policy's `allow:`; a host with no port gets :443.
function allowed(file: string): string[] {
  const lines = readFileSync(join(root, file), "utf8").split("\n");
  const hosts: string[] = [];
  let state: "no" | "policy" | "allow" = "no";
  for (const line of lines) {
    if (/^ {2}- type:/.test(line)) state = line.includes("network-policy@1") ? "policy" : "no";
    else if (state !== "no" && /^ +allow:\s*$/.test(line)) state = "allow";
    else if (state === "allow") {
      const m = /^ +- +"?([^"#\s]+)"?\s*(#.*)?$/.exec(line);
      if (m) hosts.push(m[1]!.includes(":") ? m[1]! : `${m[1]}:443`);
      else if (!/^\s*(#.*)?$/.test(line)) state = "no";
    }
  }
  return hosts;
}

test("each layer's hosts are the hosts its kits allow", () => {
  assert.deepEqual([...allowed("kits/tailnet/tailnet.yaml")].sort(), [...TAILNET_HOSTS].sort());
  assert.deepEqual([...allowed("kits/base/base.yaml"), ...allowed("kits/t3/t3.yaml")].sort(), [...T3_HOSTS].sort());
});

test("the T3 settings are the T3 kit's settings file, word for word", () => {
  const text = readFileSync(join(root, "kits/t3/t3.yaml"), "utf8");
  assert.ok(text.includes(`- path: ${T3_SETTINGS_FILE}`));
  const body = T3_SETTINGS.trimEnd().split("\n").map(l => `            ${l}`).join("\n");
  assert.ok(text.includes(`content: |\n${body}\n`));
});
