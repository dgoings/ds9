import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CARRY, pack, settle, transcripts } from "../src/local/carry.ts";
import { Ds9Error } from "../src/errors.ts";
import type { ExecOptions, ExecResult } from "../src/types.ts";

let root: string;
let home: string;
let calls: { argv: string[]; opts: ExecOptions | undefined }[];

// A box whose exec runs the real argv on this machine, with /home/agent standing in as a temp folder.
const box = {
  info: { name: "ds9-x" },
  async exec(argv: string[], opts?: ExecOptions): Promise<ExecResult> {
    calls.push({ argv, opts });
    const r = spawnSync(argv[0]!, argv.slice(1).map(a => (a === "/home/agent" ? home : a)), { encoding: "utf8" });
    return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  },
} as unknown as Parameters<typeof pack>[0];

const claude = (...p: string[]): string => join(home, ".claude", ...p);
const archive = (): string => join(home, ".ds9", "carry", "claude.tgz");
function transcript(rel: string): void { mkdirSync(join(claude(), rel, ".."), { recursive: true }); writeFileSync(claude(rel), "turn\n"); }

before(() => { root = mkdtempSync(join(tmpdir(), "ds9-carry-")); });
after(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => { home = mkdtempSync(join(root, "home-")); calls = []; });

test("the archive lives under the home folder's .ds9", () => { assert.equal(CARRY, "/home/agent/.ds9/carry/claude.tgz"); });

test("no Claude folder packs nothing", async () => { assert.equal(await pack(box), false); });

test("only the folders that exist are packed, over a stale archive, and unpack restores them", async () => {
  transcript("projects/p/t.jsonl");
  mkdirSync(claude("other"));
  mkdirSync(join(home, ".ds9", "carry"), { recursive: true });
  writeFileSync(archive(), "stale");
  assert.equal(await pack(box), true);
  rmSync(claude(), { recursive: true });
  assert.deepEqual(await settle(box, ["projects/p/t.jsonl"], true), { missing: [], unpacked: true });
  assert.deepEqual(readdirSync(claude()), ["projects"]);
  assert.equal(readFileSync(claude("projects/p/t.jsonl"), "utf8"), "turn\n");
  assert.equal(existsSync(archive()), false);
  for (const c of calls) { assert.equal(c.opts?.timeoutMs, 120_000); assert.equal(c.opts?.cwd, "/"); }
});

test("a Claude folder that can't be entered fails the pack", async () => {
  mkdirSync(claude("projects"), { recursive: true });
  chmodSync(claude(), 0);
  try {
    await assert.rejects(pack(box), (e: Ds9Error) => e.step === "carry" && e.message.startsWith("could not pack the Claude folders in ds9-x: "));
  } finally { chmodSync(claude(), 0o700); }
});

test("transcripts lists every .jsonl under projects, sorted", async () => {
  assert.deepEqual(await transcripts(box), []);
  transcript("projects/-w/b.jsonl"); transcript("projects/-w/a.jsonl"); transcript("projects/-v/c.jsonl"); transcript("sessions/x.jsonl");
  assert.deepEqual(await transcripts(box), ["projects/-v/c.jsonl", "projects/-w/a.jsonl", "projects/-w/b.jsonl"]);
});

test("settle with every transcript there removes the archive and unpacks nothing", async () => {
  transcript("projects/-w/s.jsonl");
  assert.equal(await pack(box), true);
  assert.deepEqual(await settle(box, ["projects/-w/s.jsonl"], true), { missing: [], unpacked: false });
  assert.equal(existsSync(archive()), false);
});

test("settle with one missing unpacks, and reports none missing after", async () => {
  transcript("projects/-w/s.jsonl"); transcript("projects/-w/t.jsonl");
  const before = await transcripts(box);
  assert.equal(await pack(box), true);
  rmSync(claude("projects/-w/s.jsonl"));
  assert.deepEqual(await settle(box, before, true), { missing: [], unpacked: true });
  assert.equal(existsSync(claude("projects/-w/s.jsonl")), true);
  assert.equal(existsSync(archive()), false);
});

test("settle with one missing and no archive reports it", async () => {
  assert.deepEqual(await settle(box, ["projects/-w/s.jsonl"], false), { missing: ["projects/-w/s.jsonl"], unpacked: false });
});

test("settle keeps the archive when something is still missing", async () => {
  transcript("projects/-w/s.jsonl");
  assert.equal(await pack(box), true);
  assert.deepEqual(await settle(box, ["projects/-w/s.jsonl", "projects/-w/gone.jsonl"], true), { missing: ["projects/-w/gone.jsonl"], unpacked: true });
  assert.equal(existsSync(archive()), true);
});
