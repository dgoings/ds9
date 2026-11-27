import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { interruptHandler, interruptible, main, type Io } from "../src/cli/main.ts";
import { dockerCredentials } from "../src/cli/credentials.ts";
import { Ds9Error } from "../src/errors.ts";
import type { Box } from "../src/box.ts";
import type { CreateOptions, Ds9, RunOptions, RunOutcome } from "../src/core.ts";
import type { BoxInfo, ExecOptions, ExecResult, NetworkEntry, Where } from "../src/types.ts";
import { makeDs9 } from "../src/core.ts";
import { FakeBackend, FakeRunner } from "./fakes.ts";
import { USAGE } from "../src/cli/output.ts";

class FakeDs9 {
  created: CreateOptions[] = [];
  ran: RunOptions[] = [];
  got: [string, Where | undefined][] = [];
  execed: [string[], ExecOptions][] = [];
  removed: ({ force?: boolean } | undefined)[] = [];
  allowed: [string[], { restart?: boolean } | undefined][] = [];
  saved: string[] = [];
  stopped: string[] = [];
  started: string[] = [];
  warnings: string[] = [];
  fail: Error | undefined;
  status: BoxInfo["status"] = "running";
  runOutcome: RunOutcome = { exitCode: 0, stdout: "", stderr: "", box: "ds9-x", kept: false, blocked: [], warnings: [] };
  execResult: ExecResult = { exitCode: 0, stdout: "", stderr: "" };
  blockedAnswers: NetworkEntry[][] = [];
  blockedFails = false;
  reachedAnswer: NetworkEntry[] = [];
  listed: { boxes: BoxInfo[]; warnings: string[] } = { boxes: [], warnings: [] };

  private box(info: BoxInfo): Box {
    const self = this;
    return {
      info, warnings: this.warnings,
      exec: async (argv: string[], opts: ExecOptions = {}) => { self.execed.push([argv, opts]); return self.execResult; },
      network: {
        reached: async () => self.reachedAnswer,
        blocked: async () => { if (self.blockedFails) throw new Error("log unreadable"); return self.blockedAnswers.shift() ?? []; },
        allow: async (hosts: string[], opts?: { restart?: boolean }) => { self.allowed.push([hosts, opts]); },
      },
      stop: async () => { self.stopped.push(info.name); self.status = "stopped"; },
      resume: async () => { self.started.push(info.name); self.status = "running"; },
      remove: async (opts?: { force?: boolean }) => { self.removed.push(opts); return { name: info.name, removed: true, backedUp: ["/w"], skipped: [] }; },
    } as unknown as Box;
  }
  create = async (o: CreateOptions): Promise<Box> => {
    if (this.fail) throw this.fail;
    this.created.push(o);
    return this.box({ name: o.name ?? "ds9-new", where: o.where, id: "1", status: "running", network: o.network ?? "open" });
  };
  get = async (name: string, where?: Where): Promise<Box> => {
    if (this.fail) throw this.fail;
    this.got.push([name, where]);
    return this.box({ name, where: where ?? "local", id: "1", status: this.status });
  };
  list = async () => this.listed;
  run = async (o: RunOptions): Promise<RunOutcome> => { if (this.fail) throw this.fail; this.ran.push(o); return this.runOutcome; };
  saveNetwork = async (_box: Box, dir: string) => { this.saved.push(dir); return { added: ["pypi.org:443"] }; };
}

interface T extends Io { ds9: FakeDs9 & Ds9; out: string; err: string }
let t: T;
let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "ds9-cli-"));
  const fake = new FakeDs9();
  const state = { out: "", err: "" };
  t = {
    ds9: fake as unknown as FakeDs9 & Ds9, cwd, env: {}, now: () => new Date("2026-11-26T13:00:00Z"),
    stdout: s => { state.out += s; }, stderr: s => { state.err += s; },
    get out() { return state.out; }, get err() { return state.err; },
  };
});

test("create maps its flags", async () => {
  assert.equal(await main(["create", "--cloud", "--name", "ds9-a", "--kit", "./k1", "--kit", "./k2", "--cpus", "2", "--memory", "4", "--ttl", "2h", "--restricted", "--allow", "pypi.org", "--secret", "github"], t), 0);
  assert.deepEqual(t.ds9.created[0], { where: "cloud", name: "ds9-a", kits: ["./k1", "./k2"], size: { cpus: 2, memoryGb: 4 }, ttl: "2h", network: "restricted", allow: ["pypi.org"], secrets: ["github"] });
  assert.equal(t.out, "ds9-a  cloud  restricted\n");
});
test("create without --restricted leaves network unset, so the project decides", async () => {
  await main(["create"], t);
  assert.deepEqual(t.ds9.created[0], { where: "local" });
});
test("create resolves --upload against the current folder, and passes the rest", async () => {
  await main(["create", "--upload", "app", "--base", "b", "--repo", "a/b", "--ref", "main", "--on-timeout", "delete", "--arch", "amd64"], t);
  assert.deepEqual(t.ds9.created[0], { where: "local", upload: join(cwd, "app"), base: "b", repo: "a/b", ref: "main", onTimeout: "delete", arch: "amd64" });
});
test("create --json prints one line with the warnings", async () => {
  t.ds9.warnings = ["no git identity"];
  await main(["create", "--name", "ds9-a", "--json"], t);
  assert.deepEqual(JSON.parse(t.out), { name: "ds9-a", where: "local", network: "open", warnings: ["no git identity"] });
  assert.equal(t.out.trim().includes("\n"), false);
});
test("create prints its warnings on stderr", async () => {
  t.ds9.warnings = ["no git identity"];
  await main(["create"], t);
  assert.equal(t.err, "ds9: warning: no git identity\n");
});
test("run passes the command after --, and exits with its code", async () => {
  t.ds9.runOutcome = { exitCode: 7, stdout: "o\n", stderr: "e\n", box: "ds9-x", kept: false, blocked: [{ host: "b.io:443", count: 2 }], warnings: ["w"] };
  assert.equal(await main(["run", "--no-upload", "--", "npm", "test", "--", "-x"], t), 7);
  assert.deepEqual(t.ds9.ran[0]!.command, ["npm", "test", "--", "-x"]);
  assert.equal(t.out, "o\n");
  assert.equal(t.err, "e\nds9: refused b.io:443 (2). Allow it next time: --allow b.io:443\nds9: warning: w\n");
});
test("run says how to allow a host while the sandbox is kept", async () => {
  t.ds9.runOutcome = { exitCode: 0, stdout: "", stderr: "", box: "ds9-x", kept: true, blocked: [{ host: "b.io:443", count: 1 }], warnings: [], truncated: true };
  await main(["run", "--no-upload", "--keep", "--cwd", "/w", "--timeout", "1m", "--", "true"], t);
  assert.equal(t.err, "ds9: refused b.io:443 (1). Allow it: ds9 net allow ds9-x b.io:443\nds9: warning: the output was cut at the size limit\n");
  assert.equal(t.ds9.ran[0]!.keep, true);
  assert.equal(t.ds9.ran[0]!.cwd, "/w");
  assert.equal(t.ds9.ran[0]!.timeoutMs, 60_000);
});
test("run uploads the current folder when it is a Git checkout", async () => {
  mkdirSync(join(cwd, ".git"));
  await main(["run", "--", "true"], t);
  assert.equal(t.ds9.ran[0]!.upload, cwd);
});
test("run uploads the current folder when a folder above it is a Git checkout", async () => {
  mkdirSync(join(cwd, ".git"));
  mkdirSync(join(cwd, "sub"));
  await main(["run", "--", "true"], { ...t, cwd: join(cwd, "sub") });
  assert.equal(t.ds9.ran[0]!.upload, join(cwd, "sub"));
});
test("run does not upload with --no-upload, with --repo, or outside a checkout", async () => {
  await main(["run", "--", "true"], t);
  mkdirSync(join(cwd, ".git"));
  await main(["run", "--no-upload", "--", "true"], t);
  await main(["run", "--repo", "a/b", "--", "true"], t);
  assert.deepEqual(t.ds9.ran.map(r => "upload" in r), [false, false, false]);
  await main(["run", "--upload", "x", "--", "true"], t);
  assert.equal(t.ds9.ran[3]!.upload, join(cwd, "x"));
});
test("run --json prints the outcome on one line and nothing else", async () => {
  await main(["run", "--no-upload", "--json", "--", "true"], t);
  assert.deepEqual(JSON.parse(t.out), t.ds9.runOutcome);
  assert.equal(t.out.trim().includes("\n"), false);
  assert.equal(t.err, "");
});
test("exec finds the box and passes cwd and timeout", async () => {
  await main(["exec", "ds9-a", "--cloud", "--cwd", "/w", "--timeout", "90s", "--", "ls"], t);
  assert.deepEqual(t.ds9.got[0], ["ds9-a", "cloud"]);
  assert.deepEqual(t.ds9.execed[0], [["ls"], { cwd: "/w", timeoutMs: 90_000 }]);
});
test("exec lets get decide without --cloud, copies output and exits with the code", async () => {
  t.ds9.execResult = { exitCode: 4, stdout: "o", stderr: "e", truncated: true };
  assert.equal(await main(["exec", "ds9-a", "--", "ls"], t), 4);
  assert.deepEqual(t.ds9.got[0], ["ds9-a", undefined]);
  assert.deepEqual(t.ds9.execed[0], [["ls"], {}]);
  assert.equal(t.out, "o");
  assert.equal(t.err, "e\nds9: warning: the output was cut at the size limit\n");
});
test("exec prints only the hosts refused during this command", async () => {
  t.ds9.blockedAnswers = [[{ host: "old.io:443", count: 3 }], [{ host: "old.io:443", count: 3 }, { host: "b.io:443", count: 1 }]];
  await main(["exec", "ds9-a", "--", "true"], t);
  assert.equal(t.err, "ds9: refused b.io:443 (1). Allow it: ds9 net allow ds9-a b.io:443\n");
});
test("exec --json prints the result and the newly refused hosts", async () => {
  t.ds9.blockedAnswers = [[], [{ host: "b.io:443", count: 1 }]];
  await main(["exec", "ds9-a", "--json", "--", "true"], t);
  assert.deepEqual(JSON.parse(t.out), { exitCode: 0, stdout: "", stderr: "", blocked: [{ host: "b.io:443", count: 1 }] });
});
test("exec keeps the command's result when the network log can't be read", async () => {
  t.ds9.blockedFails = true;
  t.ds9.execResult = { exitCode: 3, stdout: "out", stderr: "", };
  assert.equal(await main(["exec", "ds9-a", "--", "make"], t), 3);
  assert.equal(t.out, "out");
  assert.equal(t.err, "ds9: warning: couldn't read ds9-a's network log, so the refused hosts may be missing\n");
});
test("exec --json keeps the command's result and carries the one warning when the network log can't be read", async () => {
  t.ds9.blockedFails = true;
  t.ds9.execResult = { exitCode: 3, stdout: "out", stderr: "e" };
  assert.equal(await main(["exec", "ds9-a", "--json", "--", "make"], t), 3);
  assert.equal(t.out.split("\n").length, 2);
  assert.deepEqual(JSON.parse(t.out), { exitCode: 3, stdout: "out", stderr: "e", blocked: [], warnings: ["couldn't read ds9-a's network log, so the refused hosts may be missing"] });
  assert.equal(t.err, "");
});
// "exec --json prints the result and the newly refused hosts" above compares the whole object, so it pins that there is no warnings key.
test("a flag missing its value is a usage error", async () => {
  assert.equal(await main(["exec", "ds9-a", "--cwd", "--", "ls"], t), 2);
  assert.match(t.err, /Usage: ds9/);
  assert.deepEqual(t.ds9.execed, []);
});
test("an empty argument and one with a space reach the library unchanged", async () => {
  await main(["exec", "ds9-a", "--", "echo", "", "a b"], t);
  assert.deepEqual(t.ds9.execed[0], [["echo", "", "a b"], {}]);
});
test("ls prints a table with ages and warnings", async () => {
  t.ds9.listed = { boxes: [{ name: "ds9-a", where: "local", id: "1", status: "running", network: "open", createdAt: "2026-11-26T10:00:00Z" }, { name: "ds9-b", where: "cloud", id: "2", status: "stopped" }], warnings: ["can't list cloud sandboxes (401)"] };
  await main(["ls"], t);
  assert.equal(t.out, "NAME   SIDE   STATUS   NETWORK  AGE\nds9-a  local  running  open     3h\nds9-b  cloud  stopped  -        -\n");
  assert.match(t.err, /warning: can't list cloud/);
});
test("ls ages in minutes and days, says when there is nothing, and --json has boxes and warnings", async () => {
  t.ds9.listed = { boxes: [{ name: "ds9-a", where: "local", id: "1", status: "running", createdAt: "2026-11-26T12:55:00Z" }, { name: "ds9-b", where: "local", id: "2", status: "running", createdAt: "2026-11-24T12:00:00Z" }], warnings: [] };
  await main(["ls"], t);
  assert.match(t.out, /ds9-a {2}local {2}running {2}- {8}5m\n/);
  assert.match(t.out, /ds9-b .* 2d\n$/);
});
test("ls with no sandboxes says so", async () => {
  await main(["ls"], t);
  assert.equal(t.out, "No sandboxes.\n");
  let json = "";
  await main(["ls", "--json"], { ...t, stdout: s => { json += s; } });
  assert.deepEqual(JSON.parse(json), { boxes: [], warnings: [] });
});
test("stop and start", async () => {
  assert.equal(await main(["stop", "ds9-a", "--cloud"], t), 0);
  assert.deepEqual(t.ds9.got[0], ["ds9-a", "cloud"]);
  assert.deepEqual(t.ds9.stopped, ["ds9-a"]);
  assert.equal(t.out, "ds9-a  stopped\n");
  let json = "";
  await main(["start", "ds9-a", "--json"], { ...t, stdout: s => { json += s; } });
  assert.deepEqual(t.ds9.started, ["ds9-a"]);
  assert.deepEqual(JSON.parse(json), { name: "ds9-a", where: "local", status: "running" });
});
test("rm passes --force", async () => {
  await main(["rm", "ds9-a", "--force"], t);
  assert.deepEqual(t.ds9.removed[0], { force: true });
  await main(["rm", "ds9-a"], t);
  assert.deepEqual(t.ds9.removed[1], { force: false });
  assert.match(t.out, /Removed ds9-a/);
});
test("net lists reached and refused hosts", async () => {
  t.ds9.reachedAnswer = [{ host: "a.io:443", count: 5 }];
  t.ds9.blockedAnswers = [[{ host: "b.io:443", count: 2 }]];
  await main(["net", "ds9-a"], t);
  assert.equal(t.out, "REACHED (1)\n  a.io:443  5\nREFUSED (1)\n  b.io:443  2\n");
});
test("net, net allow and net save", async () => {
  await main(["net", "allow", "ds9-a", "pypi.org", "x.io", "--restart"], t);
  assert.deepEqual(t.ds9.allowed[0], [["pypi.org", "x.io"], { restart: true }]);
  await main(["net", "save", "ds9-a", "--dir", "/src/app"], t);
  assert.equal(t.ds9.saved[0], "/src/app");
  assert.match(t.out, /pypi\.org:443\nWrote \.ds9\/sandbox\.json \(network: restricted\)\. Commit it\.\n$/);
  await main(["net", "save", "ds9-a"], t);
  assert.equal(t.ds9.saved[1], cwd);
});
test("net allow and net save --json", async () => {
  let out = "";
  const io = { ...t, stdout: (s: string) => { out += s; } };
  await main(["net", "allow", "ds9-a", "x.io", "--json"], io);
  await main(["net", "save", "ds9-a", "--json"], io);
  assert.deepEqual(out.trim().split("\n").map(l => JSON.parse(l)), [{ name: "ds9-a", allowed: ["x.io"] }, { added: ["pypi.org:443"] }]);
});
test("a Ds9Error exits 1 with the message and what was left", async () => {
  t.ds9.fail = new Ds9Error("clone", "repository not found", { leftBehind: ["ds9-a"] });
  assert.equal(await main(["create", "--repo", "a/b"], t), 1);
  assert.equal(t.err, "ds9 create: repository not found\nLeft behind: ds9-a\n");
  assert.equal(t.out, "");
});
test("with --json a Ds9Error is one JSON line on stdout", async () => {
  t.ds9.fail = new Ds9Error("clone", "repository not found", { leftBehind: ["ds9-a"] });
  assert.equal(await main(["create", "--json"], t), 1);
  assert.deepEqual(JSON.parse(t.out), { ok: false, error: { step: "clone", message: "repository not found", leftBehind: ["ds9-a"] } });
});
for (const bad of [[], ["frobnicate"], ["exec"], ["exec", "ds9-a"], ["run", "--no-upload"], ["create", "--nope"], ["net", "allow", "ds9-a"], ["net", "allow"], ["stop"], ["create", "--cpus", "x"], ["create", "ds9-a"], ["run", "extra", "--", "true"]])
  test(`usage error: ds9 ${bad.join(" ")}`, async () => {
    assert.equal(await main(bad, t), 2);
    assert.match(t.err, /Usage: ds9/);
    assert.equal(t.out, "");
    assert.deepEqual([t.ds9.created, t.ds9.ran, t.ds9.got, t.ds9.allowed], [[], [], [], []]);
  });
for (const [bad, why] of [
  [["frobnicate", "--json"], /unknown command "frobnicate"/],
  [["create", "--nope", "--json"], /--nope/],
  [["create", "--cpus", "x", "--json"], /--cpus takes a number/],
  [["exec", "ds9-a", "--json", "--cwd", "--", "ls"], /--cwd/],
  [["net", "allow", "ds9-a", "--json"], /give a sandbox name and at least one host/],
  [["--json"], /^give a command$/],
] as [string[], RegExp][])
  test(`usage error with --json: ds9 ${bad.join(" ")}`, async () => {
    assert.equal(await main(bad, t), 2);
    assert.match(t.err, /Usage: ds9/);
    assert.equal(t.out.split("\n").length, 2);
    const line = JSON.parse(t.out);
    assert.deepEqual(Object.keys(line.error), ["step", "message", "leftBehind"]);
    assert.deepEqual([line.ok, line.error.step, line.error.leftBehind], [false, "usage", []]);
    assert.match(line.error.message, why);
    assert.deepEqual([t.ds9.created, t.ds9.ran, t.ds9.got, t.ds9.execed, t.ds9.allowed], [[], [], [], [], []]);
  });
test("a --json after -- is the command's, not ours", async () => {
  assert.equal(await main(["frobnicate", "--", "--json"], t), 2);
  assert.equal(t.out, "");
});
test("ds9 alone and ds9 --json print the usage without naming a bad command", async () => {
  await main([], t);
  await main(["--json"], t);
  assert.equal(t.err, USAGE + USAGE);
});
test("credentials come from the environment first, then the keychain, then nothing", async () => {
  const none = new FakeRunner();
  assert.deepEqual(await dockerCredentials({ DS9_DOCKER_USERNAME: "u", DS9_DOCKER_TOKEN: "t" }, none.run), { username: "u", token: "t" });
  assert.equal(none.calls.length, 0);
  const keychain = new FakeRunner([
    [["security", "find-generic-password", "-s", "ds9-docker-username"], { stdout: "u\n" }],
    [["security", "find-generic-password", "-s", "ds9-docker-pat"], { stdout: "t\n" }],
  ]);
  assert.deepEqual(await dockerCredentials({}, keychain.run, "darwin"), { username: "u", token: "t" });
  assert.deepEqual(keychain.calls.map(c => c.argv), [
    ["security", "find-generic-password", "-s", "ds9-docker-username", "-w"],
    ["security", "find-generic-password", "-s", "ds9-docker-pat", "-w"],
  ]);
  const missing = new FakeRunner([[["security"], { code: 44 }], [["security"], { code: 44 }]]);
  assert.equal(await dockerCredentials({}, missing.run, "darwin"), undefined);
  const linux = new FakeRunner();
  assert.equal(await dockerCredentials({}, linux.run, "linux"), undefined);
  assert.equal(linux.calls.length, 0);
});
test("run and create pass the signal to the library", async () => {
  const signal = new AbortController().signal;
  await main(["run", "--no-upload", "--", "true"], { ...t, signal });
  await main(["create"], { ...t, signal });
  assert.equal(t.ds9.ran[0]!.signal, signal);
  assert.equal(t.ds9.created[0]!.signal, signal);
});
test("an interrupted run exits 130 with one line saying the sandbox was removed", async () => {
  t.ds9.fail = new Ds9Error("interrupted", "interrupted: ds9-a was removed");
  assert.equal(await main(["run", "--no-upload", "--", "true"], t), 130);
  assert.equal(t.err, "ds9: interrupted. Removed ds9-a\n");
  assert.equal(t.out, "");
});
test("an interrupted run with --json is one JSON line", async () => {
  t.ds9.fail = new Ds9Error("interrupted", "interrupted: ds9-a is still there", { leftBehind: ["ds9-a"] });
  assert.equal(await main(["run", "--no-upload", "--json", "--", "true"], t), 130);
  assert.equal(t.out.trim().includes("\n"), false);
  assert.deepEqual(JSON.parse(t.out), { ok: false, error: { step: "interrupted", message: "interrupted: ds9-a is still there", leftBehind: ["ds9-a"] } });
  assert.equal(t.err, "");
});
test("a sandbox an interrupt left says how to remove it, with --cloud for a cloud one", async () => {
  t.ds9.fail = new Ds9Error("interrupted", "interrupted: ds9-a is still there", { leftBehind: ["ds9-a"] });
  assert.equal(await main(["run", "--no-upload", "--keep", "--", "true"], t), 130);
  assert.equal(await main(["create", "--cloud"], t), 130);
  assert.equal(t.err,
    "ds9: interrupted. ds9-a is still there: remove it with ds9 rm ds9-a --force\n" +
    "ds9: interrupted. ds9-a is still there: remove it with ds9 rm ds9-a --force --cloud\n");
});
test("an interrupt before anything was made says so", async () => {
  t.ds9.fail = new Ds9Error("interrupted", "interrupted before a sandbox was made");
  assert.equal(await main(["create"], t), 130);
  assert.equal(t.err, "ds9: interrupted before a sandbox was made\n");
});
// The library's own messages, not ones built here, so a change in its wording shows up.
// `during` runs while the backend's create is held, just before the abort; `release` is what that create rejects with.
async function interruptedCreate(during: (local: FakeBackend) => void, release?: Error): Promise<{ code: number; err: string; removes: number }> {
  const local = new FakeBackend("local");
  const ctl = new AbortController();
  const h = local.hold("create");
  const p = main(["create", "--name", "ds9-a"], { ...t, ds9: makeDs9({ local }), signal: ctl.signal });
  await h.reached;
  during(local);
  ctl.abort();
  h.release(release);
  const code = await p;
  return { code, err: t.err, removes: local.calls.filter(c => c[0] === "remove").length };
}
test("an interrupted create through the real library prints the removed line", async () => {
  assert.deepEqual(await interruptedCreate(() => {}), { code: 130, err: "ds9: interrupted. Removed ds9-a\n", removes: 1 });
});
test("an interrupted create through the real library whose removal fails prints the still-there line", async () => {
  assert.deepEqual(await interruptedCreate(local => { local.fail.remove = new Error("busy"); }),
    { code: 130, err: "ds9: interrupted. ds9-a is still there: remove it with ds9 rm ds9-a --force\n", removes: 1 });
});
test("an interrupted create through the real library whose create failed and made nothing says so", async () => {
  assert.deepEqual(await interruptedCreate(() => {}, new Error("sbx create exited 130")),
    { code: 130, err: "ds9: interrupted before a sandbox was made\n", removes: 0 });
});
test("an interrupted create of a given name that another call made prints the message and what is left behind", async () => {
  const other = { name: "ds9-a", where: "local", id: "x", status: "running", network: "open" } as const;
  assert.deepEqual(await interruptedCreate(local => { local.boxes.push(other); }, new Error("ds9-a already exists")), {
    code: 130,
    err: "ds9: interrupted: creating ds9-a failed, and a sandbox named ds9-a exists. It was not removed, because another call may have made it\n" +
      "Left behind: ds9-a\n",
    removes: 0,
  });
});
test("an interrupted create of a given name that couldn't be checked prints the message and what is left behind", async () => {
  assert.deepEqual(await interruptedCreate(local => { local.fail.list = new Error("sbx ls failed"); }, new Error("sbx create exited 130")), {
    code: 130,
    err: "ds9: interrupted: creating ds9-a failed, and DS9 couldn't check whether a sandbox named ds9-a exists\nLeft behind: ds9-a\n",
    removes: 0,
  });
});
test("the first signal during run or create only aborts; a second says a sandbox may be left behind and exits 130", () => {
  assert.deepEqual(["run", "create", "exec", "rm", "ls"].map(interruptible), [true, true, false, false, false]);
  const controller = new AbortController();
  let err = "";
  const exits: number[] = [];
  const handle = interruptHandler(controller, s => { err += s; }, code => { exits.push(code); });
  handle();
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual([err, exits], ["", []]);
  handle();
  assert.equal(err, "ds9: interrupted. A sandbox may be left behind: run ds9 ls\n");
  assert.deepEqual(exits, [130]);
  handle();
  assert.deepEqual(exits, [130]);
});
