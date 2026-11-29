import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { movedTemplates, removeTemplate, sandboxOf } from "../src/local/templates.ts";
import { FakeRunner } from "./fakes.ts";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("moved templates are found on both sides and removed by the id sbx takes", async () => {
  const local = new FakeRunner([[["sbx", "template", "ls"], { stdout: fixture("sbx-template-ls.json") }]]);
  const found = await movedTemplates(local.run, "local");
  assert.deepEqual(found, [{ where: "local", id: "docker.io/library/moved-ds9-s9-93e532cc:latest", name: "moved-ds9-s9-93e532cc", createdAt: "2026-11-28T21:40:02Z" }]);
  assert.deepEqual(local.calls[0]!.argv, ["sbx", "template", "ls", "--json"]);
  await removeTemplate(local.run, found[0]!);
  assert.deepEqual(local.calls[1]!.argv, ["sbx", "template", "rm", "--force", "docker.io/library/moved-ds9-s9-93e532cc:latest"]);

  const cloud = new FakeRunner([[["sbx", "--cloud", "template", "ls"], { stdout: fixture("sbx-cloud-template-ls.json") }]]);
  const there = await movedTemplates(cloud.run, "cloud");
  assert.deepEqual(there, [{ where: "cloud", id: "tmpl_7d3e1a9c4b2f", name: "moved-ds9-s9-576b9d4c", createdAt: "2026-11-28T21:00:10.674932Z" }]);
  assert.deepEqual(cloud.calls[0]!.argv, ["sbx", "--cloud", "template", "ls", "--json"]);
  await removeTemplate(cloud.run, there[0]!);
  assert.deepEqual(cloud.calls[1]!.argv, ["sbx", "--cloud", "template", "rm", "--force", "tmpl_7d3e1a9c4b2f"]);

  // No templates prints nothing; a failed listing or removal rejects.
  assert.deepEqual(await movedTemplates(new FakeRunner().run, "local"), []);
  await assert.rejects(movedTemplates(new FakeRunner([[["sbx"], { code: 1, stderr: "not signed in" }]]).run, "cloud"), /not signed in/);
  await assert.rejects(removeTemplate(new FakeRunner([[["sbx"], { code: 1, stderr: "in use" }]]).run, found[0]!), /in use/);
});

test("sandboxOf", () => {
  assert.equal(sandboxOf("moved-ds9-my-app-x7k2p-93e532cc"), "ds9-my-app-x7k2p");
  assert.equal(sandboxOf("moved-ds9-s9-576b9d4c"), "ds9-s9");
  assert.equal(sandboxOf("claude-code-docker"), undefined);
});
