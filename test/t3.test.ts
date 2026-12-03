import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ds9Error } from "../src/errors.ts";
import { T3, t3Cli } from "../src/t3/t3.ts";
import { FakeRunner } from "./fakes.ts";

const CLI = "/h/.t3/bin/t3";
const fixture = readFileSync(new URL("./fixtures/t3_environment_list.json", import.meta.url), "utf8");

test("t3Cli reads DS9_T3_CLI, then the home folder", () => {
  assert.equal(t3Cli({ DS9_T3_CLI: "/x/t3" }, "/h"), "/x/t3");
  assert.equal(t3Cli({}, "/h"), CLI);
  assert.equal(t3Cli({ DS9_T3_CLI: "" }, "/h"), CLI);
});

test("link runs environment link with the code and full access", async () => {
  const r = new FakeRunner();
  await new T3(r.run, CLI).link("https://a.ts.net", "code-1");
  assert.deepEqual(r.calls.map(c => c.argv), [[CLI, "environment", "link", "https://a.ts.net", "--pairing-code", "code-1", "--access", "full-access"]]);
});

// T3 0.1.13 prints one line on a link. The id is read from it; any other output gives none, and the caller lists.
test("link gives the environment id from T3's Linked line, and none from any other output", async () => {
  const linked = (stdout: string) => new T3(new FakeRunner([[[CLI], { stdout }]]).run, CLI).link("http://a.ts.net", "code-1");
  assert.equal(await linked("Linked ds9-a (3f2a9c1e-0b7d-4c5e-9a1f-2b3c4d5e6f70) with full-access access, until 2027-03-03.\n"), "3f2a9c1e-0b7d-4c5e-9a1f-2b3c4d5e6f70");
  assert.equal(await linked("warming up\nLinked My (old) box (env_7) with full-access access, until 2027-03-03.\n"), "env_7");
  for (const other of ["", "Linked.\n", "Linked ds9-a with full-access access\n", "Linked ds9-a (two words) with full-access access\n", "Done (e1) with x\n"]) {
    assert.equal(await linked(other), undefined, other);
  }
});

test("a failed link redacts the code", async () => {
  const r = new FakeRunner([[[CLI], { code: 1, stderr: "bad code code-1 given\n", stdout: "code-1" }]]);
  await assert.rejects(new T3(r.run, CLI).link("https://a.ts.net", "code-1"), (e: Ds9Error) => {
    assert.equal(e.step, "t3");
    assert.match(e.message, /<redacted>/);
    assert.equal(e.message.includes("code-1"), false);
    assert.ok(e.command?.includes("<redacted>"));
    assert.equal(e.command?.includes("code-1"), false);
    return true;
  });
});

test("a failed link redacts a code that lies across the 2000 character cut", async () => {
  const code = "QWXZVKPJHGFD";
  const total = 2500;
  const start = total - 2000 - 6;
  const stderr = ".".repeat(start) + code + ".".repeat(total - start - code.length);
  const r = new FakeRunner([[[CLI], { code: 1, stderr, stdout: "" }]]);
  await assert.rejects(new T3(r.run, CLI).link("https://a.ts.net", code), (e: Ds9Error) => {
    for (let i = 0; i + 4 <= code.length; i++) {
      for (let j = i + 4; j <= code.length; j++) {
        const part = code.slice(i, j);
        assert.equal(e.message.includes(part), false, `message has ${part}`);
        assert.equal(e.command?.includes(part), false, `command has ${part}`);
      }
    }
    return true;
  });
});

test("a link that cannot start redacts the code too", async () => {
  const run = async (argv: string[]): Promise<never> => { throw new Ds9Error("spawn", "could not start t3", { command: argv.join(" ") }); };
  await assert.rejects(new T3(run, CLI).link("https://a.ts.net", "code-1"), (e: Ds9Error) => {
    assert.equal(e.step, "t3");
    assert.equal(e.command?.includes("code-1"), false);
    assert.equal(e.message.includes("code-1"), false);
    return true;
  });
});

test("environments parses the fixture", async () => {
  const r = new FakeRunner([[[CLI], { stdout: fixture }]]);
  const all = await new T3(r.run, CLI).environments();
  assert.deepEqual(r.calls.map(c => c.argv), [[CLI, "environment", "list", "--json"]]);
  assert.equal(all.length, 3);
  assert.deepEqual(all[0], { environmentId: "bf2cbac3-b606-4538-a047-437b69690d71", urls: ["https://ds9-sp1-local.tailxxxxxx.ts.net"], expiresAt: "2026-12-01T22:37:39.229Z", status: "reachable" });
});

// T3 0.1.13 prints the list within about 3 s, then stays up until a connection to a link that doesn't answer gives up,
// about 10 s from its start. So the list is read once it is whole, with a bound on the whole wait.
test("environments takes the list once it is whole, and bounds the wait", async () => {
  const r = new FakeRunner([[[CLI], { stdout: "[]" }]]);
  await new T3(r.run, CLI).environments();
  const opts = r.calls[0]!.opts!;
  // T3 checks its links side by side: 3 stopped links still print at 3.2 s. The bound leaves plenty of room above that.
  assert.ok(opts.timeoutMs !== undefined && opts.timeoutMs >= 30_000, `bound ${opts.timeoutMs}`);
  const done = opts.doneWhen!;
  assert.equal(done(fixture), true);
  assert.equal(done("[]\n"), true);
  assert.equal(done(fixture.slice(0, -10)), false);
  assert.equal(done(""), false);
  assert.equal(done("{}"), false);
});

test("a list that times out says so", async () => {
  const r = new FakeRunner([[[CLI], { code: 124, stderr: "timed out after 30s" }]]);
  await assert.rejects(new T3(r.run, CLI).environments(), (e: Ds9Error) => e.step === "t3" && /exited 124: timed out/.test(e.message));
});

test("environments leaves out missing fields and skips entries with no id", async () => {
  const r = new FakeRunner([[[CLI], { stdout: JSON.stringify([{ environmentId: "e1", urls: [] }, { urls: ["x"] }, "junk"]) }]]);
  assert.deepEqual(await new T3(r.run, CLI).environments(), [{ environmentId: "e1", urls: [] }]);
});

test("environments says so on bad output", async () => {
  const r = new FakeRunner([[[CLI], { stdout: "not json" }]]);
  await assert.rejects(new T3(r.run, CLI).environments(), (e: Ds9Error) => e.step === "t3");
});

test("unlink runs environment unlink", async () => {
  const r = new FakeRunner();
  await new T3(r.run, CLI).unlink("e1");
  assert.deepEqual(r.calls.map(c => c.argv), [[CLI, "environment", "unlink", "e1"]]);
});

test("installed is false when the CLI file is missing", () => {
  const r = new FakeRunner();
  const seen: string[] = [];
  assert.equal(new T3(r.run, CLI, p => { seen.push(p); return false; }).installed(), false);
  assert.equal(new T3(r.run, CLI, () => true).installed(), true);
  assert.deepEqual(seen, [CLI]);
});
