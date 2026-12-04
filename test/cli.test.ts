import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { interruptHandler, interruptible, main, type Io } from "../src/cli/main.ts";
import { dockerCredentials } from "../src/cli/credentials.ts";
import { shown, type AgentMessage, type AgentOptions, type AgentStatus } from "../src/agent.ts";
import { Ds9Error, NoSignIn } from "../src/errors.ts";
import type { Box, MoveOptions, MoveReport, RemoveReport } from "../src/box.ts";
import type { BuildOptions, CreateOptions, Ds9, RunOptions, RunOutcome } from "../src/core.ts";
import type { AllowOptions, BoxInfo, SignIns, ExecOptions, ExecResult, NetworkEntry, SweepResult, Where } from "../src/types.ts";
import { makeDs9 } from "../src/core.ts";
import { makeMover } from "../src/local/move.ts";
import { FakeBackend, FakeCloudApi, FakeRunner } from "./fakes.ts";
import { createDs9 } from "../src/index.ts";
import { USAGE } from "../src/cli/output.ts";
import { encode, render } from "../src/t3/qr.ts";

// The agent run a fake box hands out. `lines` are what messages() yields; with `hang`, it then waits for the signal.
class FakeAgentRun {
  id = "r1";
  lines: AgentMessage[] = [];
  warnings: string[] = [];
  ended: AgentStatus = { run: "r1", agent: "claude", state: "exited", exitCode: 0, sessionId: "s-1", result: "Done.", isError: false };
  hang = false;
  agent: "claude" | "codex" = "claude";
  givenModel: string | undefined = undefined;
  shown = (m: AgentMessage) => shown(this.agent, m);
  signals: (AbortSignal | undefined)[] = [];
  async *messages(opts: { signal?: AbortSignal } = {}): AsyncIterable<AgentMessage> {
    this.signals.push(opts.signal);
    for (const l of this.lines) yield l;
    if (this.hang && opts.signal !== undefined) {
      await new Promise<void>(done => { if (opts.signal!.aborted) done(); else opts.signal!.addEventListener("abort", () => done(), { once: true }); });
    }
  }
  status = async (): Promise<AgentStatus> => this.ended;
}

// A long process a fake box hands out. `pages` are what output() returns in order, per stream.
class FakeProc {
  signals: string[] = [];
  outputs: { stream?: string; from?: number }[] = [];
  followed: { stream?: string; signal?: AbortSignal }[] = [];
  stateNow: { state: "running" } | { state: "exited"; exitCode: number } | { state: "lost" } = { state: "running" };
  pages: Record<string, Uint8Array[]> = { stdout: [], stderr: [] };
  chunks: Uint8Array[] = [];
  hang = false;
  info: { id: string; kind: "process" | "agent"; label?: string; argv: string[]; cwd: string; startedAt: string };
  constructor(id: string, argv: string[] = ["true"], kind: "process" | "agent" = "process") {
    this.info = { id, kind, argv, cwd: "/w", startedAt: "2026-11-29T10:15:00.000Z" };
  }
  get id(): string { return this.info.id; }
  state = async () => this.stateNow;
  output = async (o: { stream?: string; from?: number } = {}) => {
    this.outputs.push(o);
    const pages = this.pages[o.stream ?? "stdout"]!;
    const i = this.outputs.filter(x => (x.stream ?? "stdout") === (o.stream ?? "stdout")).length - 1;
    const data = pages[i] ?? new Uint8Array();
    return { data, next: (o.from ?? 0) + data.length, end: i >= pages.length - 1 };
  };
  async *follow(o: { stream?: string; signal?: AbortSignal } = {}): AsyncIterable<Uint8Array> {
    this.followed.push(o);
    for (const c of this.chunks) yield c;
    if (this.hang && o.signal !== undefined) {
      await new Promise<void>(done => { if (o.signal!.aborted) done(); else o.signal!.addEventListener("abort", () => done(), { once: true }); });
    }
  }
  signal = async (sig: string) => { this.signals.push(sig); };
}

class FakeDs9 {
  // The sign-in check T3 commands ask (src/signin.ts). Undefined: this entry can't check.
  signIns: SignIns | undefined = undefined;
  procs: FakeProc[] = [];
  startedProcs: [string[], { cwd?: string } | undefined][] = [];
  agents: AgentOptions[] = [];
  agentFails: Error | undefined = undefined;
  agentRunIds: (string | undefined)[] = [];
  fakeRun = new FakeAgentRun();
  created: CreateOptions[] = [];
  ran: RunOptions[] = [];
  got: [string, Where | undefined][] = [];
  execed: [string[], ExecOptions][] = [];
  removed: ({ force?: boolean } | undefined)[] = [];
  allowed: [string[], AllowOptions | undefined][] = [];
  saved: string[] = [];
  stopped: string[] = [];
  started: string[] = [];
  resumeWarnings: string[] = [];
  warnings: string[] = [];
  fail: Error | undefined;
  status: BoxInfo["status"] = "running";
  // The agent the sandbox get finds was made for. Undefined: an older record, which reads claude.
  boxAgent: BoxInfo["agent"] = undefined;
  boxAgentNamed: string | undefined = undefined; // what the record names in place of an agent DS9 knows
  runOutcome: RunOutcome = { exitCode: 0, stdout: "", stderr: "", box: "ds9-x", kept: false, blocked: [], warnings: [] };
  execResult: ExecResult = { exitCode: 0, stdout: "", stderr: "" };
  execResults: ExecResult[] = [];
  removeReport: RemoveReport = { name: "ds9-x", removed: true, backedUp: ["/w"], skipped: [] };
  blockedAnswers: NetworkEntry[][] = [];
  blockedFails = false;
  reachedAnswer: NetworkEntry[] = [];
  listed: { boxes: BoxInfo[]; warnings: string[] } = { boxes: [], warnings: [] };
  moved: MoveReport = { name: "ds9-x", from: "local", to: "cloud", backedUp: [], skipped: [], interrupted: [], warnings: [] };
  moves: MoveOptions[] = [];
  moveFails: Error | undefined;
  // The id the t3 layer's link gave the sandbox, as a real create sets it on the box.
  t3Environment: string | undefined;
  swept: SweepResult = { actions: [], warnings: [] };
  sweeps: ({ dryRun?: boolean } | undefined)[] = [];
  // Files in the sandbox. T3's two routes are saved, so link and pair serve nothing.
  reads: string[] = [];
  files: Map<string, string> = new Map([["/home/agent/.ds9/tailnet-serve", "http 80 3773\nhttps 443 3773\n"]]);

  private box(info: BoxInfo): Box {
    const self = this;
    return {
      info, warnings: this.warnings, ...(this.t3Environment === undefined ? {} : { t3Environment: this.t3Environment }),
      exec: async (argv: string[], opts: ExecOptions = {}) => { self.execed.push([argv, opts]); return self.execResults.shift() ?? self.execResult; },
      files: {
        read: async (path: string) => {
          self.reads.push(path);
          const text = self.files.get(path);
          if (text === undefined) throw new Error(`no such file: ${path}`);
          return new TextEncoder().encode(text);
        },
        write: async (path: string, data: string | Uint8Array) => { self.files.set(path, typeof data === "string" ? data : new TextDecoder().decode(data)); },
      },
      network: {
        reached: async () => self.reachedAnswer,
        blocked: async () => { if (self.blockedFails) throw new Error("log unreadable"); return self.blockedAnswers.shift() ?? []; },
        allow: async (hosts: string[], opts?: AllowOptions) => { self.allowed.push([hosts, opts]); },
      },
      start: async (argv: string[], o?: { cwd?: string }) => {
        self.startedProcs.push([argv, o]);
        const p = new FakeProc("20261129t101500z-ab12", argv);
        self.procs.push(p);
        return p;
      },
      process: async (id: string) => {
        const p = self.procs.find(x => x.id === id);
        if (p === undefined) throw new Ds9Error("process", `no run ${id} in ${info.name}`);
        return p;
      },
      processes: async () => self.procs.map(p => p.info),
      agent: async (o: AgentOptions) => { self.agents.push(o); if (self.agentFails !== undefined) throw self.agentFails; return self.fakeRun; },
      agentRun: async (id?: string) => { self.agentRunIds.push(id); return self.fakeRun; },
      stop: async () => { self.stopped.push(info.name); self.status = "stopped"; },
      resume: async () => { self.started.push(info.name); self.status = "running"; return self.resumeWarnings; },
      move: async (o: MoveOptions) => {
        if (self.moveFails) throw self.moveFails;
        self.moves.push(o);
        return { box: self.box({ ...info, where: o.to }), report: self.moved };
      },
      remove: async (opts?: { force?: boolean }) => { self.removed.push(opts); return { ...self.removeReport, name: info.name }; },
    } as unknown as Box;
  }
  create = async (o: CreateOptions): Promise<Box> => {
    if (this.fail) throw this.fail;
    this.created.push(o);
    return this.box({ name: o.name ?? "ds9-new", where: o.where, id: "1", status: "running", network: o.network ?? "open", agent: o.agent });
  };
  get = async (name: string, where?: Where): Promise<Box> => {
    if (this.fail) throw this.fail;
    this.got.push([name, where]);
    return this.box({ name, where: where ?? "local", id: "1", status: this.status, ...(this.boxAgent === undefined ? {} : { agent: this.boxAgent }), ...(this.boxAgentNamed === undefined ? {} : { agentNamed: this.boxAgentNamed }) });
  };
  list = async () => this.listed;
  built: BuildOptions[] = [];
  buildKits = async (o: BuildOptions) => { if (this.fail) throw this.fail; this.built.push(o); return { template: "images/tmpl_x", kits: ["/k"], warnings: [] as string[] }; };
  sweep = async (o?: { dryRun?: boolean }): Promise<SweepResult> => { if (this.fail) throw this.fail; this.sweeps.push(o); return this.swept; };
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
    // No test reaches a real program on this laptop: a command no test answers is not found.
    runner: async () => ({ code: 127, stdout: "", stderr: "not found" }),
    stdout: s => { state.out += s; }, stderr: s => { state.err += s; },
    get out() { return state.out; }, set out(v: string) { state.out = v; }, get err() { return state.err; }, set err(v: string) { state.err = v; },
  };
});

test("create maps its flags", async () => {
  assert.equal(await main(["create", "--agent", "claude", "--cloud", "--name", "ds9-a", "--kit", "./k1", "--kit", "./k2", "--cpus", "2", "--memory", "4", "--ttl", "2h", "--restricted", "--allow", "pypi.org", "--secret", "github"], t), 0);
  assert.deepEqual(t.ds9.created[0], { agent: "claude", where: "cloud", name: "ds9-a", kits: [join(cwd, "k1"), join(cwd, "k2")], size: { cpus: 2, memoryGb: 4 }, ttl: "2h", network: "restricted", allow: ["pypi.org"], secrets: ["github"] });
  assert.equal(t.out, "ds9-a  cloud  restricted\n");
});
test("create without --restricted leaves network unset, so the project decides", async () => {
  await main(["create", "--agent", "claude"], t);
  assert.deepEqual(t.ds9.created[0], { agent: "claude", where: "local" });
});
test("create resolves --upload against the current folder, and passes the rest", async () => {
  await main(["create", "--agent", "claude", "--upload", "app", "--base", "b", "--repo", "a/b", "--ref", "main", "--on-timeout", "delete", "--arch", "amd64"], t);
  assert.deepEqual(t.ds9.created[0], { agent: "claude", where: "local", upload: join(cwd, "app"), base: "b", repo: "a/b", ref: "main", onTimeout: "delete", arch: "amd64" });
});
test("create --json prints one line with the warnings", async () => {
  t.ds9.warnings = ["no git identity"];
  await main(["create", "--agent", "claude", "--name", "ds9-a", "--json"], t);
  assert.deepEqual(JSON.parse(t.out), { name: "ds9-a", where: "local", agent: "claude", network: "open", warnings: ["no git identity"] });
  assert.equal(t.out.trim().includes("\n"), false);
});
test("create prints its warnings on stderr", async () => {
  t.ds9.warnings = ["no git identity"];
  await main(["create", "--agent", "claude"], t);
  assert.equal(t.err, "ds9: warning: no git identity\n");
});
test("run passes the command after --, and exits with its code", async () => {
  t.ds9.runOutcome = { exitCode: 7, stdout: "o\n", stderr: "e\n", box: "ds9-x", kept: false, blocked: [{ host: "b.io:443", count: 2 }], warnings: ["w"] };
  assert.equal(await main(["run", "--agent", "claude", "--no-upload", "--", "npm", "test", "--", "-x"], t), 7);
  assert.deepEqual(t.ds9.ran[0]!.command, ["npm", "test", "--", "-x"]);
  assert.equal(t.out, "o\n");
  assert.equal(t.err, "e\nds9: refused b.io:443 (2). Allow it next time: --allow b.io:443\nds9: warning: w\n");
});
test("run says how to allow a host while the sandbox is kept", async () => {
  t.ds9.runOutcome = { exitCode: 0, stdout: "", stderr: "", box: "ds9-x", kept: true, blocked: [{ host: "b.io:443", count: 1 }], warnings: [], truncated: true };
  await main(["run", "--agent", "claude", "--no-upload", "--keep", "--cwd", "/w", "--timeout", "1m", "--", "true"], t);
  assert.equal(t.err, "ds9: refused b.io:443 (1). Allow it: ds9 net allow ds9-x b.io:443 --local\nds9: warning: the output was cut at the size limit\n");
  assert.equal(t.ds9.ran[0]!.keep, true);
  assert.equal(t.ds9.ran[0]!.cwd, "/w");
  assert.equal(t.ds9.ran[0]!.timeoutMs, 60_000);
});
test("run uploads the current folder when it is a Git checkout", async () => {
  mkdirSync(join(cwd, ".git"));
  await main(["run", "--agent", "claude", "--", "true"], t);
  assert.equal(t.ds9.ran[0]!.upload, cwd);
});
test("run uploads the current folder when a folder above it is a Git checkout", async () => {
  mkdirSync(join(cwd, ".git"));
  mkdirSync(join(cwd, "sub"));
  await main(["run", "--agent", "claude", "--", "true"], { ...t, cwd: join(cwd, "sub") });
  assert.equal(t.ds9.ran[0]!.upload, join(cwd, "sub"));
});
test("run does not upload with --no-upload, with --repo, or outside a checkout", async () => {
  await main(["run", "--agent", "claude", "--", "true"], t);
  mkdirSync(join(cwd, ".git"));
  await main(["run", "--agent", "claude", "--no-upload", "--", "true"], t);
  await main(["run", "--agent", "claude", "--repo", "a/b", "--", "true"], t);
  assert.deepEqual(t.ds9.ran.map(r => "upload" in r), [false, false, false]);
  await main(["run", "--agent", "claude", "--upload", "x", "--", "true"], t);
  assert.equal(t.ds9.ran[3]!.upload, join(cwd, "x"));
});
test("run --json prints the outcome on one line and nothing else", async () => {
  await main(["run", "--agent", "claude", "--no-upload", "--json", "--", "true"], t);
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
  assert.equal(t.err, "ds9: refused b.io:443 (1). Allow it: ds9 net allow ds9-a b.io:443 --local\n");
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
  t.ds9.listed = { boxes: [{ name: "ds9-a", where: "local", id: "1", status: "running", network: "open", createdAt: "2026-11-26T10:00:00Z" }, { name: "ds9-b", where: "cloud", id: "2", status: "stopped", agent: "codex" }], warnings: ["can't list cloud sandboxes (401)"] };
  await main(["ls"], t);
  assert.equal(t.out, "NAME   SIDE   AGENT   STATUS   NETWORK  AGE\nds9-a  local  claude  running  open     3h\nds9-b  cloud  codex   stopped  -        -\n");
  assert.match(t.err, /warning: can't list cloud/);
});
test("ls ages in minutes and days, says when there is nothing, and --json has boxes and warnings", async () => {
  t.ds9.listed = { boxes: [{ name: "ds9-a", where: "local", id: "1", status: "running", createdAt: "2026-11-26T12:55:00Z" }, { name: "ds9-b", where: "local", id: "2", status: "running", createdAt: "2026-11-24T12:00:00Z" }], warnings: [] };
  await main(["ls"], t);
  assert.match(t.out, /ds9-a {2}local {2}claude {2}running {2}- {8}5m\n/);
  assert.match(t.out, /ds9-b .* 2d\n$/);
});
test("ls --json gives each sandbox's agent, and one with no record reads claude in the table", async () => {
  t.ds9.listed = { boxes: [{ name: "ds9-a", where: "local", id: "1", status: "running" }, { name: "ds9-b", where: "cloud", id: "2", status: "running", agent: "codex", agentKept: false }], warnings: [] };
  await main(["ls"], t);
  assert.match(t.out, /^ds9-a {2}local {2}claude /m);
  assert.match(t.out, /^ds9-b {2}cloud {2}codex /m);
  t.out = "";
  await main(["ls", "--json"], t);
  assert.deepEqual(JSON.parse(t.out).boxes.map((b: BoxInfo) => b.agent), [undefined, "codex"]);
  // Whether the cloud keeps the agent itself is the move's business, not the listing's.
  assert.equal(JSON.parse(t.out).boxes[1].agentKept, undefined);
});
// ---- --agent: every command that makes a sandbox needs one, and there is no default.
for (const argv of [["create"], ["run", "--", "true"], ["kit", "build", "--push"]])
  test(`ds9 ${argv.join(" ")} without --agent is a usage error that names both`, async () => {
    assert.equal(await main(argv, t), 2);
    assert.match(t.err, /^ds9: give the sandbox's agent: --agent claude or --agent codex\n/);
    assert.deepEqual([t.ds9.created, t.ds9.ran, t.ds9.built], [[], [], []]);
  });
test("without --agent, the usage error names the preferred agent setup recorded, and doesn't use it", async () => {
  const home = mkdtempSync(join(tmpdir(), "ds9-cli-pref-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ preferredAgent: "codex" }));
  assert.equal(await main(["create"], { ...t, env: { DS9_HOME: home } }), 2);
  assert.match(t.err, /^ds9: give the sandbox's agent: --agent claude or --agent codex \(your preferred agent is codex\)\n/);
  assert.deepEqual(t.ds9.created, []);
  // One DS9 doesn't know isn't named.
  writeFileSync(join(home, "config.json"), JSON.stringify({ preferredAgent: "gemini" }));
  t.err = "";
  assert.equal(await main(["create"], { ...t, env: { DS9_HOME: home } }), 2);
  assert.match(t.err, /^ds9: give the sandbox's agent: --agent claude or --agent codex\n/);
  rmSync(home, { recursive: true, force: true });
});
test("an agent DS9 doesn't know is a usage error", async () => {
  assert.equal(await main(["create", "--agent", "gemini"], t), 2);
  assert.match(t.err, /^ds9: --agent is one of claude, codex, not "gemini"\n/);
});
test("--agent codex reaches create, run and kit build", async () => {
  await main(["create", "--agent", "codex"], t);
  await main(["run", "--agent", "codex", "--", "true"], t);
  await main(["kit", "build", "--agent", "codex", "--push"], t);
  assert.deepEqual([t.ds9.created[0]!.agent, t.ds9.ran[0]!.agent, t.ds9.built[0]!.agent], ["codex", "codex", "codex"]);
  t.out = "";
  await main(["create", "--agent", "codex", "--json"], t);
  assert.equal(JSON.parse(t.out).agent, "codex");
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
test("ds9 start prints a layer's warning", async () => {
  t.ds9.resumeWarnings = ["the tailnet layer failed after ds9-a was started: boom"];
  assert.equal(await main(["start", "ds9-a"], t), 0);
  assert.equal(t.err, "ds9: warning: the tailnet layer failed after ds9-a was started: boom\n");
  let json = "";
  await main(["start", "ds9-a", "--json"], { ...t, stdout: s => { json += s; } });
  assert.deepEqual(JSON.parse(json), { name: "ds9-a", where: "local", status: "running", warnings: ["the tailnet layer failed after ds9-a was started: boom"] });
});
test("rm passes --force", async () => {
  await main(["rm", "ds9-a", "--force"], t);
  assert.deepEqual(t.ds9.removed[0], { force: true });
  await main(["rm", "ds9-a"], t);
  assert.deepEqual(t.ds9.removed[1], { force: false });
  assert.match(t.out, /Removed ds9-a/);
});
test("a refused host's allow line names the copy the command ran in", async () => {
  t.ds9.blockedAnswers = [[], [{ host: "b.io:443", count: 1 }]];
  await main(["exec", "ds9-a", "--cloud", "--", "true"], t);
  assert.equal(t.err, "ds9: refused b.io:443 (1). Allow it: ds9 net allow ds9-a b.io:443 --cloud\n");
  t.err = "";
  t.ds9.runOutcome = { exitCode: 0, stdout: "", stderr: "", box: "ds9-x", kept: true, blocked: [{ host: "b.io:443", count: 1 }], warnings: [] };
  await main(["run", "--agent", "claude", "--cloud", "--keep", "--no-upload", "--", "true"], t);
  assert.equal(t.err, "ds9: refused b.io:443 (1). Allow it: ds9 net allow ds9-x b.io:443 --cloud\n");
});
// The state the fakes never built: a stopped laptop copy and a cloud copy of one name. --local names the laptop one, so it starts.
test("start --local starts the laptop copy though the cloud has one of its name; with no flag nothing changes", async () => {
  const local = new FakeBackend("local");
  const cloud = new FakeBackend("cloud");
  local.boxes = [{ name: "ds9-a", where: "local", id: "ds9-a", status: "stopped", createdAt: "2026-11-28T12:00:00Z" }];
  cloud.boxes = [{ name: "ds9-a", where: "cloud", id: "sandboxes/ds9-a", status: "stopped", createdAt: "2026-11-28T10:00:00Z" }];
  const io = { ...t, ds9: makeDs9({ local, cloud }) } as unknown as Io;
  assert.equal(await main(["start", "ds9-a", "--local"], io), 0);
  assert.deepEqual(local.calls.filter(c => c[0] === "start"), [["start", "ds9-a"]]);
  assert.equal(cloud.calls.some(c => c[0] === "start"), false);
  // With no flag, get takes the cloud copy, as before.
  local.boxes[0]!.status = "stopped"; local.calls = [];
  assert.equal(await main(["start", "ds9-a"], io), 0);
  assert.deepEqual(cloud.calls.filter(c => c[0] === "start"), [["start", "ds9-a"]]);
  assert.equal(local.calls.some(c => c[0] === "start"), false);
});
test("rm --force --local asks for the laptop copy", async () => {
  await main(["rm", "ds9-a", "--force", "--local"], t);
  assert.deepEqual(t.ds9.got[0], ["ds9-a", "local"]);
  assert.deepEqual(t.ds9.removed[0], { force: true });
});
test("--local names the laptop copy in every command that picks a sandbox", async () => {
  t.ds9.execResults = [t.ds9.execResult, { exitCode: 0, stdout: '{"Self":{"DNSName":"ds9-a.t.ts.net."}}', stderr: "" }];
  const lines = [
    ["serve", "ds9-a", "3000", "--local"], ["exec", "ds9-a", "--local", "--", "ls"], ["stop", "ds9-a", "--local"], ["start", "ds9-a", "--local"], ["rm", "ds9-a", "--local"],
    ["net", "ds9-a", "--local"], ["net", "allow", "ds9-a", "x.io", "--local"], ["net", "save", "ds9-a", "--local"],
    ["agent", "ds9-a", "go", "--local"], ["agent", "status", "ds9-a", "--local"], ["agent", "attach", "ds9-a", "--local"],
  ];
  for (const line of lines) assert.equal(await main(line, t), 0, line.join(" "));
  assert.deepEqual(t.ds9.got, lines.map(() => ["ds9-a", "local"]));
});
for (const bad of [
  ["exec", "ds9-a", "--cloud", "--local", "--", "ls"], ["stop", "ds9-a", "--cloud", "--local"], ["rm", "ds9-a", "--local", "--cloud"],
  ["net", "allow", "ds9-a", "x.io", "--cloud", "--local"], ["agent", "ds9-a", "go", "--cloud", "--local"], ["serve", "ds9-a", "80", "--cloud", "--local"],
])
  test(`usage error: ds9 ${bad.join(" ")}`, async () => {
      assert.equal(await main(bad, t), 2);
    assert.match(t.err, /^ds9: give --cloud or --local, not both\n/);
    assert.deepEqual(t.ds9.got, []);
  });
for (const bad of [["create", "--local"], ["move", "ds9-a", "--to", "cloud", "--local"], ["ls", "--local"], ["sweep", "--local"]])
  test(`--local is not a flag of ${bad[0]}`, async () => {
    assert.equal(await main(bad, t), 2);
    assert.deepEqual([t.ds9.created, t.ds9.got, t.ds9.sweeps], [[], [], []]);
  });
// The state the fakes never built: after a move to the cloud whose last step failed, the laptop copy reads stopped, as an idle
// one does, and the cloud copy runs. The command the move prints removes the laptop copy and leaves the cloud one.
test("the command a move prints when its source won't go removes the laptop copy, not the cloud one", async () => {
  const local = new FakeBackend("local");
  const cloud = new FakeBackend("cloud");
  local.boxes = [{ name: "ds9-a", where: "local", id: "ds9-a", status: "running", createdAt: "2026-11-28T10:00:00Z" }];
  const runner = new FakeRunner([[["sbx", "move"], () => {
    cloud.boxes.push({ name: "ds9-a", where: "cloud", id: "sandboxes/ds9-a", status: "running", createdAt: "2026-11-28T12:00:00Z" });
    local.boxes[0]!.status = "stopped";
    return { code: 0 };
  }]]);
  local.fail.remove = new Error("busy");
  const ds9 = makeDs9({ local, cloud, move: makeMover({ runner: runner.run, local, cloud }) });
  const io = { ...t, ds9 } as unknown as Io;
  assert.equal(await main(["move", "ds9-a", "--to", "cloud", "--json"], io), 0);
  const warning = (JSON.parse(t.out) as MoveReport).warnings.find(w => w.includes("Remove it: "))!;
  const printed = warning.slice(warning.indexOf("Remove it: ") + "Remove it: ".length).split(" ");
  assert.deepEqual(printed, ["ds9", "rm", "ds9-a", "--force", "--local"]);
  delete local.fail.remove;
  t.out = "";
  assert.equal(await main(printed.slice(1), io), 0);
  assert.deepEqual(local.boxes, []);
  assert.deepEqual(cloud.boxes.map(b => [b.name, b.status]), [["ds9-a", "running"]]);
});
test("net lists reached and refused hosts", async () => {
  t.ds9.reachedAnswer = [{ host: "a.io:443", count: 5 }];
  t.ds9.blockedAnswers = [[{ host: "b.io:443", count: 2 }]];
  await main(["net", "ds9-a"], t);
  assert.equal(t.out, "REACHED (1)\n  a.io:443  5\nREFUSED (1)\n  b.io:443  2\n");
});
test("net, net allow and net save", async () => {
  await main(["net", "allow", "ds9-a", "pypi.org", "x.io", "--restart"], t);
  const [hosts, opts] = t.ds9.allowed[0]!;
  assert.deepEqual(hosts, ["pypi.org", "x.io"]);
  assert.equal(opts?.restart, true);
  // A wait for the cloud is said on stderr, and the command's signal can stop it.
  opts?.waiting?.("waiting for the cloud");
  assert.equal(t.err, "ds9: waiting for the cloud\n");
  t.err = "";
  const controller = new AbortController();
  await main(["net", "allow", "ds9-a", "y.io"], { ...t, signal: controller.signal });
  assert.equal(t.ds9.allowed[1]![1]?.signal, controller.signal);
  assert.equal(t.ds9.allowed[1]![1]?.restart, undefined);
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
  assert.equal(await main(["create", "--agent", "claude", "--repo", "a/b"], t), 1);
  assert.equal(t.err, "ds9 create: repository not found\nLeft behind: ds9-a\n");
  assert.equal(t.out, "");
});
test("with --json a Ds9Error is one JSON line on stdout", async () => {
  t.ds9.fail = new Ds9Error("clone", "repository not found", { leftBehind: ["ds9-a"] });
  assert.equal(await main(["create", "--agent", "claude", "--json"], t), 1);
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
  [["create", "--agent", "claude", "--cpus", "x", "--json"], /--cpus takes a number/],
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
  assert.deepEqual(keychain.calls, [
    { argv: ["security", "find-generic-password", "-s", "ds9-docker-username", "-w"], opts: { timeoutMs: 15_000 } },
    { argv: ["security", "find-generic-password", "-s", "ds9-docker-pat", "-w"], opts: { timeoutMs: 15_000 } },
  ]);
  // A read that times out, or can't be run, is a missing item.
  const slow = new FakeRunner([[["security"], { code: 124, stderr: "timed out after 15s" }]]);
  assert.equal(await dockerCredentials({}, slow.run, "darwin"), undefined);
  assert.equal(await dockerCredentials({}, async () => { throw new Error("no security"); }, "darwin"), undefined);
  const missing = new FakeRunner([[["security"], { code: 44 }], [["security"], { code: 44 }]]);
  assert.equal(await dockerCredentials({}, missing.run, "darwin"), undefined);
  const linux = new FakeRunner();
  assert.equal(await dockerCredentials({}, linux.run, "linux"), undefined);
  assert.equal(linux.calls.length, 0);
});
test("run and create pass the signal to the library", async () => {
  const signal = new AbortController().signal;
  await main(["run", "--agent", "claude", "--no-upload", "--", "true"], { ...t, signal });
  await main(["create", "--agent", "claude"], { ...t, signal });
  assert.equal(t.ds9.ran[0]!.signal, signal);
  assert.equal(t.ds9.created[0]!.signal, signal);
});
test("an interrupted run exits 130 with one line saying the sandbox was removed", async () => {
  t.ds9.fail = new Ds9Error("interrupted", "interrupted: ds9-a was removed");
  assert.equal(await main(["run", "--agent", "claude", "--no-upload", "--", "true"], t), 130);
  assert.equal(t.err, "ds9: interrupted. Removed ds9-a\n");
  assert.equal(t.out, "");
});
test("an interrupted run with --json is one JSON line", async () => {
  t.ds9.fail = new Ds9Error("interrupted", "interrupted: ds9-a is still there", { leftBehind: ["ds9-a"] });
  assert.equal(await main(["run", "--agent", "claude", "--no-upload", "--json", "--", "true"], t), 130);
  assert.equal(t.out.trim().includes("\n"), false);
  assert.deepEqual(JSON.parse(t.out), { ok: false, error: { step: "interrupted", message: "interrupted: ds9-a is still there", leftBehind: ["ds9-a"] } });
  assert.equal(t.err, "");
});
test("a sandbox an interrupt left says how to remove it, with the flag for its side", async () => {
  t.ds9.fail = new Ds9Error("interrupted", "interrupted: ds9-a is still there", { leftBehind: ["ds9-a"] });
  assert.equal(await main(["run", "--agent", "claude", "--no-upload", "--keep", "--", "true"], t), 130);
  assert.equal(await main(["create", "--agent", "claude", "--cloud"], t), 130);
  assert.equal(t.err,
    "ds9: interrupted. ds9-a is still there: remove it with ds9 rm ds9-a --force --local\n" +
    "ds9: interrupted. ds9-a is still there: remove it with ds9 rm ds9-a --force --cloud\n");
});
test("an interrupt before anything was made says so", async () => {
  t.ds9.fail = new Ds9Error("interrupted", "interrupted before a sandbox was made");
  assert.equal(await main(["create", "--agent", "claude"], t), 130);
  assert.equal(t.err, "ds9: interrupted before a sandbox was made\n");
});
// The library's own messages, not ones built here, so a change in its wording shows up.
// `during` runs while the backend's create is held, just before the abort; `release` is what that create rejects with.
async function interruptedCreate(during: (local: FakeBackend) => void, release?: Error): Promise<{ code: number; err: string; removes: number }> {
  const local = new FakeBackend("local");
  const ctl = new AbortController();
  const h = local.hold("create");
  const p = main(["create", "--agent", "claude", "--name", "ds9-a"], { ...t, ds9: makeDs9({ local }), signal: ctl.signal });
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
    { code: 130, err: "ds9: interrupted. ds9-a is still there: remove it with ds9 rm ds9-a --force --local\n", removes: 1 });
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
  assert.deepEqual(["run", "create", "kit", "exec", "rm", "ls"].map(interruptible), [true, true, true, false, false, false]);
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

const said = (text: string): AgentMessage => ({ type: "assistant", message: { content: [{ type: "text", text }] } });

test("agent starts a run with the flags, and no Claude token: one in DS9's environment is ignored", async () => {
  t.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-ignored";
  const runner = new FakeRunner();
  assert.equal(await main(["agent", "ds9-a", "fix the test", "--model", "claude-sonnet-5-5", "--effort", "high", "--resume", "s-0", "--cwd", "/w", "--cloud"], { ...t, runner: runner.run }), 0);
  assert.deepEqual(t.ds9.got[0], ["ds9-a", "cloud"]);
  assert.deepEqual(t.ds9.agents[0], { prompt: "fix the test", model: "claude-sonnet-5-5", effort: "high", resume: "s-0", cwd: "/w" });
  // Nor is the keychain read.
  assert.deepEqual(runner.calls, []);
});
test("--permission-mode is passed on", async () => {
  await main(["agent", "ds9-a", "go", "--permission-mode", "plan"], t);
  assert.deepEqual(t.ds9.agents[0], { prompt: "go", permissionMode: "plan" });
});
test("the model is --model, then the agent's own variable, DS9_CLAUDE_MODEL or DS9_CODEX_MODEL, then left to the agent", async () => {
  t.env.DS9_CLAUDE_MODEL = "claude-haiku-5-5";
  t.env.DS9_CODEX_MODEL = "gpt-6.2-sol";
  await main(["agent", "ds9-a", "go", "--model", "m"], t); assert.equal(t.ds9.agents[0]!.model, "m");
  await main(["agent", "ds9-a", "go"], t); assert.equal(t.ds9.agents[1]!.model, "claude-haiku-5-5");
  t.ds9.boxAgent = "codex";
  await main(["agent", "ds9-a", "go"], t); assert.equal(t.ds9.agents[2]!.model, "gpt-6.2-sol");
  await main(["agent", "ds9-a", "go", "--model", "gpt-x"], t); assert.equal(t.ds9.agents[3]!.model, "gpt-x");
  // Empty is unset.
  t.env.DS9_CODEX_MODEL = ""; await main(["agent", "ds9-a", "go"], t); assert.equal("model" in t.ds9.agents[4]!, false);
  t.ds9.boxAgent = "claude";
  t.env.DS9_CLAUDE_MODEL = ""; assert.equal(await main(["agent", "ds9-a", "go"], t), 0); assert.equal("model" in t.ds9.agents[5]!, false);
});
test("each agent's variable reaches only its own sandboxes, and DS9_AGENT_MODEL is gone", async () => {
  t.env.DS9_CLAUDE_MODEL = "claude-haiku-5-5";
  t.env.DS9_AGENT_MODEL = "claude-opus-5-5";
  t.ds9.boxAgent = "codex";
  // With no model, a Codex resume keeps its session's.
  await main(["agent", "ds9-a", "go"], t); assert.equal("model" in t.ds9.agents[0]!, false);
  await main(["agent", "ds9-a", "go", "--resume", "t-1"], t); assert.equal("model" in t.ds9.agents[1]!, false);
  t.ds9.boxAgent = "claude";
  t.env.DS9_CODEX_MODEL = "gpt-6.2-sol";
  await main(["agent", "ds9-a", "go"], t); assert.equal(t.ds9.agents[2]!.model, "claude-haiku-5-5");
  delete t.env.DS9_CLAUDE_MODEL;
  await main(["agent", "ds9-a", "go"], t); assert.equal("model" in t.ds9.agents[3]!, false);
});
test("ls shows what the record says for an agent DS9 doesn't know", async () => {
  t.ds9.listed = { boxes: [{ name: "ds9-a", where: "cloud", id: "1", status: "running", agentNamed: "gemini" }], warnings: [] };
  await main(["ls"], t);
  assert.match(t.out, /^ds9-a {2}cloud {2}gemini /m);
});
test("following says which model ran", async () => {
  t.ds9.fakeRun.lines = [{ type: "system", subtype: "init", model: "claude-sonnet-5-5" }, said("hi")];
  await main(["agent", "ds9-a", "go"], t);
  assert.ok(t.err.startsWith("ds9: model claude-sonnet-5-5\n"));
  assert.equal(t.err.split("ds9: model").length, 2);
});
test("--ttl is passed on, and a start warning is printed and is in the JSON", async () => {
  t.ds9.fakeRun.warnings = ["w"];
  assert.equal(await main(["agent", "ds9-a", "go", "--ttl", "12h", "--cloud", "--detach"], t), 0);
  assert.equal(t.ds9.agents[0]!.ttl, "12h");
  assert.equal(t.err, "ds9: warning: w\n");
  t.err = "";
  await main(["agent", "ds9-a", "go", "--cloud", "--detach", "--json"], t);
  assert.deepEqual(JSON.parse(t.out.trim().split("\n").at(-1)!), { run: "r1", box: "ds9-a", where: "cloud", warnings: ["w"] });
});
test("--json while following carries the start warnings, before the network log warning", async () => {
  t.ds9.fakeRun.warnings = ["w"];
  assert.equal(await main(["agent", "ds9-a", "go", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { run: "r1", agent: "claude", box: "ds9-a", where: "local", state: "exited", exitCode: 0, sessionId: "s-1", result: "Done.", isError: false, blocked: [], warnings: ["w"] });
  assert.equal(t.err, "");
  t.out = "";
  t.ds9.blockedFails = true;
  await main(["agent", "ds9-a", "go", "--json"], t);
  assert.deepEqual(JSON.parse(t.out).warnings, ["w", "couldn't read ds9-a's network log, so the refused hosts may be missing"]);
});
test("a start warning is printed before the run is followed", async () => {
  t.ds9.fakeRun.warnings = ["w"];
  t.ds9.fakeRun.lines = [said("hi")];
  await main(["agent", "ds9-a", "go"], t);
  assert.equal(t.err, "ds9: warning: w\nds9: session s-1\n");
});
test("following prints the text, the tools, the session and the refused hosts", async () => {
  t.ds9.fakeRun.lines = [{ type: "assistant", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use", name: "Bash" }] } }, said("Done.")];
  t.ds9.fakeRun.ended = { run: "r1", agent: "claude", state: "exited", exitCode: 0, sessionId: "s-1", result: "Done.", isError: false };
  t.ds9.blockedAnswers = [[], [{ host: "b.io:443", count: 1 }]];
  assert.equal(await main(["agent", "ds9-a", "go", "--model", "m"], t), 0);
  assert.equal(t.out, "Looking.\nDone.\n");
  assert.equal(t.err, "ds9: tool Bash\nds9: session s-1\nds9: refused b.io:443 (1). Allow it: ds9 net allow ds9-a b.io:443 --local\n");
});
test("--json prints one line at the end and no token", async () => {
  t.ds9.fakeRun.lines = [said("Done.")];
  t.ds9.blockedAnswers = [[], [{ host: "b.io:443", count: 1 }]];
  assert.equal(await main(["agent", "ds9-a", "go", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { run: "r1", agent: "claude", box: "ds9-a", where: "local", state: "exited", exitCode: 0, sessionId: "s-1", result: "Done.", isError: false, blocked: [{ host: "b.io:443", count: 1 }] });
  assert.equal(t.out.trim().includes("\n"), false);
  assert.equal(t.out.includes("tok"), false);
  assert.equal(t.err, "");
});
test("a run that ends in an error exits 1 and says why", async () => {
  t.ds9.fakeRun.ended = { run: "r1", agent: "claude", state: "exited", exitCode: 1, isError: true, error: "boom" };
  assert.equal(await main(["agent", "ds9-a", "go"], t), 1);
  assert.ok(t.err.endsWith("ds9 agent: boom\n"));
  t.ds9.fakeRun.ended = { run: "r1", agent: "claude", state: "exited", exitCode: 0, sessionId: "s-1", result: "no", isError: true };
  assert.equal(await main(["agent", "ds9-a", "go"], t), 1);
});
test("a run that ends in an error has its error in the JSON", async () => {
  t.ds9.fakeRun.ended = { run: "r1", agent: "claude", state: "lost", isError: true, error: "gone" };
  assert.equal(await main(["agent", "ds9-a", "go", "--json"], t), 1);
  assert.deepEqual(JSON.parse(t.out), { run: "r1", agent: "claude", box: "ds9-a", where: "local", state: "lost", isError: true, error: "gone", blocked: [] });
});
test("a Codex run follows with Codex's messages, names the model it was given, and its JSON says codex", async () => {
  t.ds9.boxAgent = "codex";
  t.ds9.fakeRun.agent = "codex";
  t.ds9.fakeRun.givenModel = "gpt-5.5";
  t.ds9.fakeRun.lines = [
    { type: "thread.started", thread_id: "th-1" },
    { type: "item.completed", item: { id: "i0", type: "reasoning", text: "thinking" } },
    { type: "item.completed", item: { id: "i1", type: "command_execution", command: "ls" } },
    { type: "item.completed", item: { id: "i2", type: "agent_message", text: "Done." } },
    { type: "turn.completed", usage: {} },
  ];
  t.ds9.fakeRun.ended = { run: "r1", agent: "codex", state: "exited", exitCode: 0, sessionId: "th-1", result: "Done.", isError: false, model: "gpt-5.5" };
  assert.equal(await main(["agent", "ds9-a", "go", "--model", "gpt-5.5"], t), 0);
  assert.equal(t.out, "Done.\n");
  assert.equal(t.err, "ds9: model gpt-5.5\nds9: tool command_execution\nds9: session th-1\n");
  t.out = ""; t.err = "";
  assert.equal(await main(["agent", "ds9-a", "go", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { run: "r1", agent: "codex", box: "ds9-a", where: "local", state: "exited", exitCode: 0, sessionId: "th-1", result: "Done.", isError: false, model: "gpt-5.5", blocked: [] });
});
test("--permission-mode with a Codex sandbox is a usage error, and starts nothing", async () => {
  t.ds9.boxAgent = "codex";
  assert.equal(await main(["agent", "ds9-a", "go", "--permission-mode", "plan"], t), 2);
  assert.match(t.err, /^ds9: --permission-mode is Claude's, and ds9-a runs codex: leave it out\n/);
  assert.deepEqual(t.ds9.agents, []);
});
test("a run that does not follow warns when the network log can't be read", async () => {
  t.ds9.blockedFails = true;
  assert.equal(await main(["agent", "ds9-a", "go"], t), 0);
  assert.equal(t.err, "ds9: session s-1\nds9: warning: couldn't read ds9-a's network log, so the refused hosts may be missing\n");
});
test("--detach returns the run id and reads no messages", async () => {
  assert.equal(await main(["agent", "ds9-a", "go", "--detach"], t), 0);
  assert.equal(t.out, "Started r1 in ds9-a. Follow it: ds9 agent attach ds9-a r1 --local\n");
  assert.deepEqual(t.ds9.fakeRun.signals, []);
  await main(["agent", "ds9-a", "go", "--detach", "--cloud"], t);
  assert.ok(t.out.endsWith("Started r1 in ds9-a. Follow it: ds9 agent attach ds9-a r1 --cloud\n"));
  t.out = "";
  await main(["agent", "ds9-a", "go", "--detach", "--json"], t);
  assert.deepEqual(JSON.parse(t.out), { run: "r1", box: "ds9-a", where: "local" });
});
test("status prints the run, and with no run id asks for the newest", async () => {
  assert.equal(await main(["agent", "status", "ds9-a"], t), 0);
  assert.deepEqual(t.ds9.agentRunIds, [undefined]);
  assert.equal(t.out, "r1  exited (exit 0)  session s-1\nDone.\n");
  t.out = "";
  await main(["agent", "status", "ds9-a", "r7", "--json"], t);
  assert.deepEqual(t.ds9.agentRunIds, [undefined, "r7"]);
  assert.deepEqual(JSON.parse(t.out), t.ds9.fakeRun.ended);
});
test("status of a running run has no exit and no result, and exits 0 whatever the state", async () => {
  t.ds9.fakeRun.ended = { run: "r1", agent: "claude", state: "running" };
  assert.equal(await main(["agent", "status", "ds9-a", "--cloud"], t), 0);
  assert.equal(t.out, "r1  running  session -\n");
  assert.deepEqual(t.ds9.got[0], ["ds9-a", "cloud"]);
  t.ds9.fakeRun.ended = { run: "r1", agent: "claude", state: "lost", isError: true, error: "gone" };
  assert.equal(await main(["agent", "status", "ds9-a"], t), 0);
});
test("attach follows a run that is already there and needs no token", async () => {
  t.ds9.fakeRun.lines = [said("again")];
  assert.equal(await main(["agent", "attach", "ds9-a", "r1"], t), 0);
  assert.deepEqual(t.ds9.agentRunIds, ["r1"]);
  assert.deepEqual(t.ds9.agents, []);
  assert.equal(t.out, "again\n");
  assert.equal(t.err, "ds9: session s-1\n");
});
test("an interrupt while following detaches and leaves the run", async () => {
  t.ds9.fakeRun.hang = true;
  t.ds9.fakeRun.lines = [said("working")];
  const controller = new AbortController();
  const done = main(["agent", "ds9-a", "go"], { ...t, signal: controller.signal });
  await new Promise(r => setImmediate(r));
  controller.abort();
  assert.equal(await done, 130);
  assert.equal(t.err, "ds9: detached. r1 is still running in ds9-a: ds9 agent attach ds9-a r1 --local\n");
  assert.equal(t.ds9.fakeRun.signals[0], controller.signal);
});
test("an interrupt of a cloud run says --cloud", async () => {
  t.ds9.fakeRun.hang = true;
  const controller = new AbortController();
  const done = main(["agent", "attach", "ds9-a", "--cloud"], { ...t, signal: controller.signal });
  await new Promise(r => setImmediate(r));
  controller.abort();
  assert.equal(await done, 130);
  assert.equal(t.err, "ds9: detached. r1 is still running in ds9-a: ds9 agent attach ds9-a r1 --cloud\n");
});
test("agent joins run and create in the interrupt handler", () => {
  assert.equal(interruptible("agent"), true);
});
test("with no sbx sign-in, the library's refusal is the error: it says to run ds9 login claude", async () => {
  t.ds9.agentFails = new NoSignIn("claude", "no Claude sign-in: sbx has none on this laptop. Run: ds9 login claude");
  assert.equal(await main(["agent", "ds9-a", "go"], t), 1);
  assert.equal(t.err, "ds9 agent: no Claude sign-in: sbx has none on this laptop. Run: ds9 login claude\n");
  assert.deepEqual(t.ds9.agents, [{ prompt: "go" }]);
});
test("in the cloud, the refusal says to sign in there and make a new sandbox", async () => {
  t.ds9.agentFails = new NoSignIn("claude", "no Claude sign-in: ds9-a has none from sbx attached. A cloud sandbox gets sbx's sign-in when it is made, so run ds9 login claude --cloud if you haven't, then make a new sandbox");
  assert.equal(await main(["agent", "ds9-a", "go", "--cloud"], t), 1);
  assert.match(t.err, /^ds9 agent: no Claude sign-in: ds9-a has none from sbx attached\. .*ds9 login claude --cloud.*make a new sandbox\n$/);
});
test("a run says nothing of the sign-in, in text or JSON", async () => {
  t.ds9.fakeRun.lines = [said("Done.")];
  assert.equal(await main(["agent", "ds9-a", "go"], t), 0);
  assert.equal(t.err, "ds9: session s-1\n");
  t.out = ""; t.err = "";
  assert.equal(await main(["agent", "ds9-a", "go", "--detach", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { run: "r1", box: "ds9-a", where: "local" });
});
for (const bad of [
  ["agent"], ["agent", "ds9-a"], ["agent", "ds9-a", "go", "again", "--model", "m"], ["agent", "status"], ["agent", "status", "ds9-a", "--model", "m"],
  ["agent", "attach"], ["agent", "attach", "ds9-a", "r1", "extra"], ["agent", "attach", "ds9-a", "--detach"], ["agent", "ds9-a", "go", "--", "x"],
  ["agent", "ds9-a", "go", "--resume", ""], ["agent", "ds9-a", "go", "--effort", ""], ["agent", "ds9-a", "go", "--model", ""],
  ["agent", "ds9-a", "go", "--permission-mode", ""], ["agent", "ds9-a", "go", "--cwd", ""], ["agent", "ds9-a", "go", "--ttl", ""],
])
  test(`usage error: ds9 ${bad.join(" ")}`, async () => {
      assert.equal(await main(bad, t), 2);
    assert.deepEqual([t.ds9.agents, t.ds9.got, t.ds9.agentRunIds], [[], [], []]);
  });
test("a prompt that starts with - goes after --", async () => {
  assert.equal(await main(["agent", "ds9-a", "--model", "m", "--local", "--", "- fix it"], t), 0);
  assert.deepEqual(t.ds9.agents[0], { prompt: "- fix it", model: "m" });
  assert.deepEqual(t.ds9.got[0], ["ds9-a", "local"]);
  assert.equal(await main(["agent", "ds9-a", "--detach", "--json", "--", "--json"], t), 0);
  assert.equal(t.ds9.agents[1]!.prompt, "--json");
});
for (const [bad, why] of [
  [["agent", "ds9-a", "go", "--", "x"], /^ds9: give the prompt before -- or after it, not both\n/],
  [["agent", "ds9-a", "--", "fix", "it"], /^ds9: give one prompt after --, in quotes: ds9 agent <box> \[flags\] -- "<prompt>"\n/],
  [["agent", "ds9-a", "--"], /^ds9: give one prompt after --, in quotes/],
  [["agent", "status", "ds9-a", "--", "x"], /^ds9: agent status takes no --\n/],
  [["agent", "attach", "ds9-a", "--", "x"], /^ds9: agent attach takes no --\n/],
  [["agent", "ds9-a", "- fix it"], /^ds9: Unknown option '- '\. A prompt that starts with "-" goes after --: ds9 agent <box> \[flags\] -- "<prompt>"\n/],
] as [string[], RegExp][])
  test(`usage error: ds9 ${bad.join(" ")}`, async () => {
      assert.equal(await main(bad, t), 2);
    assert.match(t.err, why);
    assert.deepEqual([t.ds9.agents, t.ds9.got], [[], []]);
  });
test("an unknown flag elsewhere keeps the parser's own words", async () => {
  assert.equal(await main(["exec", "ds9-a", "-x", "--", "ls"], t), 2);
  assert.match(t.err, /^ds9: Unknown option '-x'\. To specify a positional argument/);
});
test("the usage names a prompt after --", () => { assert.match(USAGE, /\n {2}ds9 agent <box> \[flags\] -- "<prompt>"\n/); });
test("move finds the sandbox on the other side from --to and prints how to resume", async () => {
  t.ds9.moved = { name: "ds9-a", from: "local", to: "cloud", backedUp: ["/home/agent/workspace"], skipped: [], interrupted: [{ run: "r1", kind: "agent", sessionId: "s-1" }], warnings: ["w"] };
  assert.equal(await main(["move", "ds9-a", "--to", "cloud"], t), 0); assert.deepEqual(t.ds9.got[0], ["ds9-a", "local"]);
  assert.equal(t.out, "Moved ds9-a to the cloud.\nBacked up: /home/agent/workspace\n");
  assert.equal(t.err, 'ds9: stopped agent run r1. Resume it: ds9 agent ds9-a --cloud --resume s-1 "<what to do next>"\nds9: warning: w\n');
  assert.deepEqual(t.ds9.moves, [{ to: "cloud" }]);
});
test("move to the laptop says --local, and a run without a session says it was stopped", async () => {
  t.ds9.moved = { name: "ds9-a", from: "cloud", to: "local", backedUp: [], skipped: ["/home/agent/workspace"], interrupted: [{ run: "p1", kind: "process" }, { run: "r2", kind: "agent", sessionId: "s-2" }, { run: "r3", kind: "agent" }], warnings: [] };
  assert.equal(await main(["move", "ds9-a", "--to", "local"], t), 0); assert.deepEqual(t.ds9.got[0], ["ds9-a", "cloud"]);
  assert.equal(t.out, "Moved ds9-a to the laptop.\n");
  assert.equal(t.err, 'ds9: stopped run p1\nds9: stopped agent run r2. Resume it: ds9 agent ds9-a --local --resume s-2 "<what to do next>"\nds9: stopped run r3\n');
});
test("move names the agent of each agent run it stopped", async () => {
  t.ds9.moved = { name: "ds9-a", from: "local", to: "cloud", backedUp: [], skipped: [], interrupted: [{ run: "r1", kind: "agent", agent: "codex", sessionId: "t-1" }, { run: "r2", kind: "agent", agent: "claude", sessionId: "s-2" }], warnings: [] };
  assert.equal(await main(["move", "ds9-a", "--to", "cloud"], t), 0);
  assert.equal(t.err, 'ds9: stopped Codex run r1. Resume it: ds9 agent ds9-a --cloud --resume t-1 "<what to do next>"\n'
    + 'ds9: stopped Claude run r2. Resume it: ds9 agent ds9-a --cloud --resume s-2 "<what to do next>"\n');
});
test("move --ttl is passed on, and --json prints the report", async () => {
  t.ds9.moved = { name: "ds9-a", from: "local", to: "cloud", backedUp: [], skipped: [], interrupted: [{ run: "r1", kind: "agent", sessionId: "s-1" }], warnings: ["w"] };
  assert.equal(await main(["move", "ds9-a", "--to", "cloud", "--ttl", "2h", "--json"], t), 0);
  assert.deepEqual(t.ds9.moves, [{ to: "cloud", ttl: "2h" }]);
  assert.deepEqual(JSON.parse(t.out), t.ds9.moved);
  assert.equal(t.out.trim().includes("\n"), false);
  assert.equal(t.err, "");
});
test("a failed move prints what it left behind", async () => {
  t.ds9.moveFails = new Ds9Error("move", "ds9-a is now in the cloud, but putting its network rules back failed: 500. The copy on the laptop was not removed.", { leftBehind: ["local sandbox ds9-a", "cloud sandbox ds9-a"] });
  assert.equal(await main(["move", "ds9-a", "--to", "cloud"], t), 1);
  assert.equal(t.err, "ds9 move: ds9-a is now in the cloud, but putting its network rules back failed: 500. The copy on the laptop was not removed.\nLeft behind: local sandbox ds9-a, cloud sandbox ds9-a\n");
});
for (const bad of [["move"], ["move", "ds9-a"], ["move", "ds9-a", "--to", "mars"], ["move", "ds9-a", "--to", "local", "--ttl", "2h"], ["move", "ds9-a", "b", "--to", "cloud"]])
  test(`usage error: ds9 ${bad.join(" ")}`, async () => {
    assert.equal(await main(bad, t), 2);
    assert.deepEqual([t.ds9.got, t.ds9.moves], [[], []]);
  });
test("move --no-backup asks for no backup", async () => {
  assert.equal(await main(["move", "ds9-a", "--to", "local", "--no-backup"], t), 0);
  assert.deepEqual(t.ds9.moves, [{ to: "local", backup: false }]);
});
test("the usage names move", () => { assert.match(USAGE, /\n {2}ds9 move <box> --to cloud\|local \[--ttl 8h\] \[--no-backup\]\n/); });

test("sweep prints one line per action, the failures and the warnings", async () => {
  t.ds9.swept = { actions: [{ kind: "stop", name: "ds9-a-aaaaa", where: "local", reason: "idle 5h (limit 4h)", done: true }, { kind: "remove-source", name: "ds9-b-bbbbb", where: "local", reason: "left by a move", done: false, error: "busy" }], warnings: ["w"] };
  assert.equal(await main(["sweep"], t), 0);
  assert.equal(t.out, "stop ds9-a-aaaaa: idle 5h (limit 4h)\nremove move source ds9-b-bbbbb: left by a move FAILED: busy\nwarning: w\n");
  assert.deepEqual(t.ds9.sweeps, [{}]);
});
test("sweep names every kind of action", async () => {
  const kinds = ["renew", "stop", "remove", "remove-source", "remove-template", "upkeep"] as const;
  t.ds9.swept = { actions: kinds.map(kind => ({ kind, name: "ds9-a-aaaaa", where: "cloud" as const, reason: "r", done: true })), warnings: [] };
  await main(["sweep"], t);
  assert.equal(t.out, "renew ds9-a-aaaaa: r\nstop ds9-a-aaaaa: r\nremove ds9-a-aaaaa: r\nremove move source ds9-a-aaaaa: r\nremove move template ds9-a-aaaaa: r\nr\n");
});
test("sweep --dry-run marks each line, and an empty sweep says so", async () => {
  t.ds9.swept = { actions: [{ kind: "stop", name: "ds9-a-aaaaa", where: "local", reason: "idle 5h (limit 4h)" }], warnings: [] };
  assert.equal(await main(["sweep", "--dry-run"], t), 0);
  assert.equal(t.out, "[dry run] stop ds9-a-aaaaa: idle 5h (limit 4h)\n");
  assert.deepEqual(t.ds9.sweeps, [{ dryRun: true }]);
  t.out = ""; t.ds9.swept = { actions: [], warnings: [] };
  assert.equal(await main(["sweep"], t), 0);
  assert.equal(t.out, "nothing to sweep\n");
});
test("sweep --json prints the result on one line", async () => {
  t.ds9.swept = { actions: [{ kind: "remove", name: "ds9-a-aaaaa", where: "cloud", reason: "stopped 80h (limit 72h)", done: true }], warnings: ["w"], locked: true };
  assert.equal(await main(["sweep", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), t.ds9.swept);
  assert.equal(t.out.trim().includes("\n"), false);
});
test("a sweep that can't run fails with exit 1", async () => {
  t.ds9.fail = new Ds9Error("sweep", "can't list cloud sandboxes (401), so nothing was swept");
  assert.equal(await main(["sweep"], t), 1);
  assert.equal(t.err, "ds9 sweep: can't list cloud sandboxes (401), so nothing was swept\n");
});
for (const bad of [["sweep", "ds9-a"], ["sweep", "install", "now"], ["sweep", "uninstall", "x"]])
  test(`usage error: ds9 ${bad.join(" ")}`, async () => {
    assert.equal(await main(bad, t), 2);
    assert.deepEqual(t.ds9.sweeps, []);
  });
test("the usage names sweep", () => { assert.match(USAGE, /\n {2}ds9 sweep \[--dry-run\]\n/); });

// The sweep job: no Ds9 is built and no credential is read, so the runner sees only launchctl.
function jobIo(platform = "darwin"): { io: Io; out: () => string; err: () => string; runner: FakeRunner; home: string } {
  const home = mkdtempSync(join(tmpdir(), "ds9-cli-home-"));
  const runner = new FakeRunner([[["launchctl", "print"], { code: 113 }]]);
  const state = { out: "", err: "" };
  const io: Io = { stdout: s => { state.out += s; }, stderr: s => { state.err += s; }, cwd, env: { PATH: "/p" }, runner: runner.run, home, uid: 501, program: "/src/ds9/bin/ds9", platform };
  return { io, out: () => state.out, err: () => state.err, runner, home };
}
test("ds9 sweep install and uninstall reach the job, and --dry-run prints what would happen", async () => {
  const j = jobIo();
  const file = join(j.home, "Library", "LaunchAgents", "com.ds9.sweep.plist");
  assert.equal(await main(["sweep", "install", "--dry-run"], j.io), 0);
  assert.equal(existsSync(file), false);
  assert.deepEqual(j.runner.calls, []);
  assert.match(j.out(), /<string>com\.ds9\.sweep<\/string>/);
  assert.match(j.out(), /launchctl bootstrap gui\/501 /);

  const real = jobIo();
  assert.equal(await main(["sweep", "install"], real.io), 0);
  const plistPath = join(real.home, "Library", "LaunchAgents", "com.ds9.sweep.plist");
  assert.equal(real.out(), `Installed and loaded ${plistPath}. It runs ds9 sweep every hour. The log is ~/.ds9/log/sweep.log\n`);
  assert.ok(existsSync(plistPath));
  assert.ok(real.runner.calls.every(c => c.argv[0] === "launchctl"));

  const gone = jobIo();
  mkdirSync(join(gone.home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(join(gone.home, "Library", "LaunchAgents", "com.ds9.sweep.plist"), "x");
  assert.equal(await main(["sweep", "uninstall"], gone.io), 0);
  assert.equal(gone.out(), `Removed ${join(gone.home, "Library", "LaunchAgents", "com.ds9.sweep.plist")}\n`);
  assert.equal(existsSync(join(gone.home, "Library", "LaunchAgents", "com.ds9.sweep.plist")), false);

  const dry = jobIo();
  assert.equal(await main(["sweep", "uninstall", "--dry-run"], dry.io), 0);
  assert.deepEqual(dry.runner.calls, []);
  assert.match(dry.out(), /launchctl bootout gui\/501\/com\.ds9\.sweep/);
  for (const x of [j, real, gone, dry]) rmSync(x.home, { recursive: true, force: true });
});
test("ds9 sweep install and uninstall --json print the job on one line", async () => {
  const j = jobIo();
  assert.equal(await main(["sweep", "install", "--dry-run", "--json"], j.io), 0);
  const job = JSON.parse(j.out());
  assert.deepEqual(Object.keys(job).sort(), ["commands", "plist", "plistPath"]);
  assert.equal(j.out().trim().includes("\n"), false);
  rmSync(j.home, { recursive: true, force: true });
});
for (const verb of ["install", "uninstall"])
  test(`ds9 sweep ${verb} fails anywhere but macOS`, async () => {
    const j = jobIo("linux");
    assert.equal(await main(["sweep", verb], j.io), 1);
    assert.equal(j.err(), "ds9 sweep: the sweep job is a macOS launchd job\n");
    assert.deepEqual(j.runner.calls, []);
    rmSync(j.home, { recursive: true, force: true });
  });
test("the usage names sweep install and uninstall", () => {
  assert.match(USAGE, /\n {2}ds9 sweep install \[--dry-run\]\n/);
  assert.match(USAGE, /\n {2}ds9 sweep uninstall \[--dry-run\]\n/);
});

test("create --tailnet asks for the layer, and serve prints the URL", async () => {
  assert.equal(await main(["create", "--agent", "claude", "--name", "ds9-a", "--tailnet"], t), 0);
  assert.deepEqual(t.ds9.created[0], { agent: "claude", where: "local", name: "ds9-a", layers: ["tailnet"] });

  const dns = { exitCode: 0, stdout: '{"Self":{"DNSName":"ds9-a.tail1234.ts.net."}}', stderr: "" };
  const noT3 = { exitCode: 1, stdout: "", stderr: "" };
  t.ds9.execResults = [t.ds9.execResult, dns, noT3];
  t.out = "";
  assert.equal(await main(["serve", "ds9-a", "3000", "--cloud"], t), 0);
  assert.deepEqual(t.ds9.got.at(-1), ["ds9-a", "cloud"]);
  assert.deepEqual(t.ds9.execed[0]![0], ["tailscale", "serve", "--bg", "--https=443", "http://127.0.0.1:3000"]);
  assert.equal(t.out, "https://ds9-a.tail1234.ts.net\n");

  t.ds9.execResults = [t.ds9.execResult, dns, noT3];
  t.out = "";
  assert.equal(await main(["serve", "ds9-a", "3000", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { name: "ds9-a", port: 3000, url: "https://ds9-a.tail1234.ts.net" });
  assert.equal(t.out.trim().includes("\n"), false);
  assert.equal(t.err, "");
});

test("serve on a T3 sandbox warns that ds9 pair --https needs 443, unless it serves T3's own port", async () => {
  const dns = { exitCode: 0, stdout: '{"Self":{"DNSName":"ds9-a.tail1234.ts.net."}}', stderr: "" };
  const WARNING = "ds9-a runs T3, and ds9 pair --https needs 443 for it: pair --https refuses while 443 serves port 3000. Give 443 back to T3 with: ds9 serve ds9-a 3773";
  t.ds9.execResults = [OK, dns, OK];
  assert.equal(await main(["serve", "ds9-a", "3000"], t), 0);
  assert.deepEqual(t.ds9.execed[2]![0], ["sh", "-c", "command -v t3"]);
  assert.equal(t.err, `ds9: warning: ${WARNING}\n`);
  t.out = ""; t.err = "";
  t.ds9.execResults = [OK, dns, OK];
  assert.equal(await main(["serve", "ds9-a", "3000", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { name: "ds9-a", port: 3000, url: "https://ds9-a.tail1234.ts.net", warnings: [WARNING] });
  t.out = ""; t.err = ""; t.ds9.execed = [];
  t.ds9.execResults = [OK, dns];
  assert.equal(await main(["serve", "ds9-a", "3773"], t), 0);
  assert.equal(t.err, "");
  assert.equal(t.ds9.execed.length, 2);
});
test("serve takes a box and a port from 1 to 65535, and checks them before anything is called", async () => {
  for (const args of [["ds9-a"], ["ds9-a", "0"], ["ds9-a", "65536"], ["ds9-a", "1.5"], ["ds9-a", "http"], ["ds9-a", "80", "x"]]) {
    assert.equal(await main(["serve", ...args], t), 2);
  }
  assert.deepEqual(t.ds9.got, []);
});
test("rm prints the layers' warnings, and --json keeps them in the report", async () => {
  t.ds9.removeReport = { name: "ds9-a", removed: true, backedUp: [], skipped: [], warnings: ["the tailnet node for ds9-a was not removed: 500"] };
  await main(["rm", "ds9-a", "--force"], t);
  assert.equal(t.err, "ds9: warning: the tailnet node for ds9-a was not removed: 500\n");
  t.out = ""; t.err = "";
  await main(["rm", "ds9-a", "--force", "--json"], t);
  assert.deepEqual(JSON.parse(t.out).warnings, ["the tailnet node for ds9-a was not removed: 500"]);
  assert.equal(t.err, "");
});
test("the usage names create --tailnet and serve", () => {
  assert.match(USAGE, /\[--tailnet\]/);
  assert.match(USAGE, /\n {2}ds9 serve <box> <port> \[--cloud\|--local\]\n/);
});

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const RUN = "20261129t101500z-ab12";
// The bytes a command wrote, as the bin wiring would give them.
function withBytes(): Uint8Array[] {
  const got: Uint8Array[] = [];
  t = { ...t, stdoutBytes: d => { got.push(d); } };
  return got;
}
test("exec --detach starts a run and prints how to read it", async () => {
  assert.equal(await main(["exec", "ds9-a", "--detach", "--cwd", "/srv", "--", "npm", "run", "dev"], t), 0);
  assert.deepEqual(t.ds9.startedProcs, [[["npm", "run", "dev"], { cwd: "/srv" }]]);
  assert.deepEqual(t.ds9.execed, []);
  assert.equal(t.out, `Started ${RUN} in ds9-a. Read it: ds9 logs ds9-a ${RUN} --local\n`);
});
test("exec --detach --json prints the run", async () => {
  await main(["exec", "ds9-a", "--detach", "--cloud", "--json", "--", "sleep", "9"], t);
  assert.deepEqual(JSON.parse(t.out), { run: RUN, box: "ds9-a", where: "cloud" });
  assert.deepEqual(t.ds9.startedProcs[0], [["sleep", "9"], {}]);
});
test("exec --detach with --timeout is a usage error", async () => {
  assert.equal(await main(["exec", "ds9-a", "--detach", "--timeout", "5s", "--", "true"], t), 2);
  assert.match(t.err, /^ds9: --timeout is for a command ds9 waits for\n/);
  assert.deepEqual(t.ds9.startedProcs, []);
});
test("runs lists each run with its state", async () => {
  const a = new FakeProc("20261129t100000z-aaaa", ["npm", "run", "dev"]); a.stateNow = { state: "running" };
  const b = new FakeProc("20261129t100100z-bbbb", ["false"]); b.stateNow = { state: "exited", exitCode: 3 };
  const c = new FakeProc("20261129t100200z-cccc", ["x".repeat(70)]); c.stateNow = { state: "lost" };
  t.ds9.procs = [a, b, c];
  assert.equal(await main(["runs", "ds9-a", "--cloud"], t), 0);
  assert.deepEqual(t.ds9.got[0], ["ds9-a", "cloud"]);
  assert.deepEqual(t.out.split("\n").map(l => l.split(/\s{2,}/)), [
    ["RUN", "KIND", "STATE", "STARTED", "COMMAND"],
    ["20261129t100000z-aaaa", "process", "running", "2026-11-29T10:15:00.000Z", "npm run dev"],
    ["20261129t100100z-bbbb", "process", "exited (3)", "2026-11-29T10:15:00.000Z", "false"],
    ["20261129t100200z-cccc", "process", "lost", "2026-11-29T10:15:00.000Z", "x".repeat(60)],
    [""],
  ]);
  t.out = "";
  await main(["runs", "ds9-a", "--json"], t);
  assert.deepEqual(JSON.parse(t.out), { runs: [
    { run: "20261129t100000z-aaaa", kind: "process", state: "running", startedAt: "2026-11-29T10:15:00.000Z", argv: ["npm", "run", "dev"] },
    { run: "20261129t100100z-bbbb", kind: "process", state: "exited", exitCode: 3, startedAt: "2026-11-29T10:15:00.000Z", argv: ["false"] },
    { run: "20261129t100200z-cccc", kind: "process", state: "lost", startedAt: "2026-11-29T10:15:00.000Z", argv: ["x".repeat(70)] },
  ] });
});
test("runs with none says so", async () => {
  await main(["runs", "ds9-a"], t);
  assert.equal(t.out, "No runs in ds9-a.\n");
  t.out = "";
  await main(["runs", "ds9-a", "--json"], t);
  assert.deepEqual(JSON.parse(t.out), { runs: [] });
});
test("logs prints every page in order", async () => {
  const p = new FakeProc(RUN); p.pages.stdout = [bytes("one "), bytes("two "), bytes("three\n")];
  t.ds9.procs = [p];
  assert.equal(await main(["logs", "ds9-a", RUN], t), 0);
  assert.equal(t.out, "one two three\n");
  assert.deepEqual(p.outputs, [{ stream: "stdout", from: 0 }, { stream: "stdout", from: 4 }, { stream: "stdout", from: 8 }]);
});
test("logs passes bytes through unchanged", async () => {
  const p = new FakeProc(RUN); p.pages.stdout = [new Uint8Array([0xff, 0xfe])];
  t.ds9.procs = [p];
  const got = withBytes();
  await main(["logs", "ds9-a", RUN], t);
  assert.deepEqual(got, [new Uint8Array([0xff, 0xfe])]);
  assert.equal(t.out, "");
});
test("logs --stderr reads the other stream", async () => {
  const p = new FakeProc(RUN); p.pages.stderr = [bytes("bad\n")]; p.pages.stdout = [bytes("good\n")];
  t.ds9.procs = [p];
  await main(["logs", "ds9-a", RUN, "--stderr"], t);
  assert.equal(t.out, "bad\n");
  assert.equal(p.outputs[0]!.stream, "stderr");
});
test("logs --follow ends when the run does, and --json prints one line", async () => {
  const p = new FakeProc(RUN); p.chunks = [bytes("a"), bytes("b\n")]; p.stateNow = { state: "exited", exitCode: 5 };
  t.ds9.procs = [p];
  assert.equal(await main(["logs", "ds9-a", RUN, "--follow"], t), 0);
  assert.equal(t.out, "ab\n");
  t.out = "";
  assert.equal(await main(["logs", "ds9-a", RUN, "--follow", "--json", "--cloud"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { run: RUN, box: "ds9-a", where: "cloud", stream: "stdout", state: "exited", exitCode: 5, output: "ab\n" });
  assert.equal(t.out.trim().includes("\n"), false);
  t.out = "";
  p.pages.stdout = [bytes("plain\n")]; p.stateNow = { state: "running" };
  await main(["logs", "ds9-a", RUN, "--json"], t);
  assert.deepEqual(JSON.parse(t.out), { run: RUN, box: "ds9-a", where: "local", stream: "stdout", state: "running", output: "plain\n" });
});
test("logs --follow on Ctrl-C exits 130 and leaves the run", async () => {
  const p = new FakeProc(RUN); p.hang = true; p.chunks = [bytes("x")];
  t.ds9.procs = [p];
  const controller = new AbortController();
  const done = main(["logs", "ds9-a", RUN, "--follow"], { ...t, signal: controller.signal });
  await new Promise(r => setImmediate(r));
  controller.abort();
  assert.equal(await done, 130);
  assert.equal(t.err, `ds9: stopped following. ${RUN} is still running in ds9-a: ds9 logs ds9-a ${RUN} --follow --local\n`);
  assert.deepEqual(p.signals, []);
  assert.equal(p.followed[0]!.signal, controller.signal);
});
test("kill sends TERM by default and the signal given", async () => {
  const p = new FakeProc(RUN); t.ds9.procs = [p];
  assert.equal(await main(["kill", "ds9-a", RUN], t), 0);
  assert.equal(t.out, `Sent TERM to ${RUN} in ds9-a.\n`);
  t.out = "";
  assert.equal(await main(["kill", "ds9-a", RUN, "--signal", "KILL", "--json", "--cloud"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { run: RUN, box: "ds9-a", where: "cloud", signal: "KILL" });
  assert.deepEqual(p.signals, ["TERM", "KILL"]);
  assert.equal(await main(["kill", "ds9-a", RUN, "--signal", "NOPE"], t), 2);
  assert.deepEqual(p.signals, ["TERM", "KILL"]);
});
test("logs joins the interrupt handler", () => { assert.equal(interruptible("logs"), true); });
test("usage lists the four forms", () => {
  assert.match(USAGE, /\n {2}ds9 exec <box> --detach \[--cloud\|--local\] \[--cwd DIR\] -- <cmd>\.\.\.\n/);
  assert.match(USAGE, /\n {2}ds9 runs <box> \[--cloud\|--local\]\n/);
  assert.match(USAGE, /\n {2}ds9 logs <box> <run> \[--cloud\|--local\] \[--stderr\] \[--follow\]\n/);
  assert.match(USAGE, /\n {2}ds9 kill <box> <run> \[--cloud\|--local\] \[--signal TERM\|KILL\|INT\|HUP\]\n/);
});

// The T3 commands: the laptop's tailscale and T3 CLI are a FakeRunner, and the T3 CLI file is a real empty file unless dropped.
const STATUS = JSON.stringify({ Self: { DNSName: "ds9-a.tail1234.ts.net." }, MagicDNSSuffix: "tail1234.ts.net" });
const URL_A = "http://ds9-a.tail1234.ts.net";
const PAIR_A = "https://ds9-a.tail1234.ts.net";
function t3Io(installed = true): { runner: FakeRunner; cli: string } {
  const home = mkdtempSync(join(tmpdir(), "ds9-cli-t3-"));
  const cli = join(home, "t3");
  if (installed) writeFileSync(cli, "");
  const runner = new FakeRunner([
    [["tailscale", "status", "--json"], { stdout: STATUS }],
    [[cli, "environment", "list"], { stdout: JSON.stringify([{ environmentId: "env-1", urls: [URL_A] }]) }],
    [[cli, "environment", "list"], { stdout: JSON.stringify([{ environmentId: "env-1", urls: [URL_A] }]) }],
    [["curl"], { stdout: "200" }],
  ]);
  t.runner = runner.run;
  t.home = home;
  t.env = { DS9_T3_CLI: cli };
  return { runner, cli };
}
const MINT = { exitCode: 0, stdout: "Token: tok123\n", stderr: "" };
const OK = { exitCode: 0, stdout: "", stderr: "" };

test("create --t3 asks for the t3 layer and prints the URL", async () => {
  t3Io();
  assert.equal(await main(["create", "--agent", "claude", "--name", "ds9-a", "--t3"], t), 0);
  assert.deepEqual(t.ds9.created[0], { agent: "claude", where: "local", name: "ds9-a", layers: ["t3"] });
  assert.equal(t.out, `ds9-a  local  open\nT3: ${URL_A}\n`);
  t.out = "";
  t3Io();
  t.ds9.t3Environment = "env-1";
  assert.equal(await main(["create", "--agent", "claude", "--name", "ds9-a", "--t3", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { name: "ds9-a", where: "local", agent: "claude", network: "open", warnings: [], url: URL_A, environmentId: "env-1" });
  assert.equal(t.out.trim().includes("\n"), false);
});
// A T3 thread that starts a thread in the sandbox (delegate_task) names it by these two ids. A cloud sandbox's link is
// labelled with its sbx id, not its name, so the caller can't find the environment by name.
const PROJECT = "34f105b4-6926-46fb-bc3c-53c983899923";
test("create --t3 --json gives the T3 environment id from the layer's link, and the project id", async () => {
  const { runner } = t3Io();
  t.ds9.t3Environment = "env-1";
  t.ds9.files.set("/home/agent/.ds9/t3.json", JSON.stringify({ projectId: PROJECT }) + "\n");
  assert.equal(await main(["create", "--agent", "claude", "--cloud", "--name", "ds9-a", "--t3", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { name: "ds9-a", where: "cloud", agent: "claude", network: "open", warnings: [], url: URL_A, environmentId: "env-1", projectId: PROJECT, provider: "claudeAgent", model: "claude-opus-5-5" });
  // The layer's link already found the id: no second list.
  assert.equal(runner.calls.some(c => c.argv[1] === "environment"), false);
});
// A thread needs a model with its provider, and the caller's delegate_task names one: the JSON gives the one ds9 thread
// would use. For Codex, the first model Codex lists in the sandbox.
test("create --t3 --json of a Codex sandbox gives the model Codex lists first there", async () => {
  t3Io();
  t.ds9.t3Environment = "env-1";
  t.ds9.files.set("/home/agent/.ds9/t3.json", JSON.stringify({ projectId: PROJECT }) + "\n");
  t.ds9.execResults = [jsonOut({ models: [{ slug: "gpt-6.1-sol", priority: 5, visibility: "list" }, { slug: "gpt-6.2-sol", priority: 1, visibility: "list" }] })];
  assert.equal(await main(["create", "--agent", "codex", "--name", "ds9-a", "--t3", "--json"], t), 0);
  const o = JSON.parse(t.out);
  assert.deepEqual([o.agent, o.projectId, o.provider, o.model], ["codex", PROJECT, "codex", "gpt-6.2-sol"]);
  assert.deepEqual(t.ds9.execed[0]![0], ["codex", "debug", "models"]);

  // A catalog that can't be read leaves the model out, and says where to name one: create has no --model.
  t3Io();
  t.out = "";
  t.ds9.t3Environment = "env-1";
  t.ds9.files.set("/home/agent/.ds9/t3.json", JSON.stringify({ projectId: PROJECT }) + "\n");
  t.ds9.execResults = [{ exitCode: 1, stdout: "", stderr: "codex: not found" }];
  assert.equal(await main(["create", "--agent", "codex", "--name", "ds9-a", "--t3", "--json"], t), 0);
  const p2 = JSON.parse(t.out);
  assert.equal("model" in p2, false);
  assert.equal(p2.provider, "codex");
  assert.match(p2.warnings[0], /couldn't tell which model Codex runs in ds9-a \(.*\)\. Name one in delegate_task, or with ds9 thread --model$/);
});
test("create --t3 --json warns when the environment id is missing, and still gives the project id", async () => {
  t3Io();
  t.ds9.files.set("/home/agent/.ds9/t3.json", JSON.stringify({ projectId: PROJECT }) + "\n");
  assert.equal(await main(["create", "--agent", "claude", "--name", "ds9-a", "--t3", "--json"], t), 0);
  const o = JSON.parse(t.out);
  assert.equal(o.projectId, PROJECT);
  assert.equal("environmentId" in o, false);
  assert.match(o.warnings[0], /T3 environment id of ds9-a is not known.*ds9 link ds9-a --json/);
});
test("create --t3 --json leaves out the project id of a sandbox with no checkout, with no warning", async () => {
  t3Io();
  t.ds9.t3Environment = "env-1";
  assert.equal(await main(["create", "--agent", "claude", "--name", "ds9-a", "--t3", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { name: "ds9-a", where: "local", agent: "claude", network: "open", warnings: [], url: URL_A, environmentId: "env-1" });
});
test("create --t3 without --json looks up no ids and warns of none", async () => {
  t3Io();
  assert.equal(await main(["create", "--agent", "claude", "--name", "ds9-a", "--t3"], t), 0);
  assert.equal(t.out, `ds9-a  local  open\nT3: ${URL_A}\n`);
  assert.equal(t.err, "");
  assert.deepEqual(t.ds9.reads, []);
});
test("create --cloud --t3 --json carries the warning that threads can't sign in, on its one line", async () => {
  t3Io();
  t.ds9.warnings = ["the Docker cloud account has no Claude sign-in from sbx, so Claude can't run in this sandbox. Run ds9 login claude --cloud, then make a new sandbox: a cloud sandbox gets sbx's sign-in when it is made"];
  assert.equal(await main(["create", "--agent", "claude", "--cloud", "--name", "ds9-a", "--t3", "--json"], t), 0);
  assert.equal(t.out.trim().includes("\n"), false);
  assert.match(JSON.parse(t.out).warnings[0], /no Claude sign-in from sbx.*ds9 login claude --cloud/);
  assert.equal(t.err, "");
});
test("create --t3 without a T3 CLI is refused before the create", async () => {
  const { cli } = t3Io(false);
  assert.equal(await main(["create", "--agent", "claude", "--name", "ds9-a", "--t3"], t), 1);
  assert.equal(t.err, `ds9 create: no T3 CLI at ${cli}. Install T3 Code, or set DS9_T3_CLI.\n`);
  assert.deepEqual(t.ds9.created, []);
});
const EXIT = (code: number) => ({ exitCode: code, stdout: "", stderr: "" });
// The sign-in check T3 commands ask: undefined when the sandbox's threads have sbx's.
const signIns = (problem?: string): SignIns => ({
  problem: async () => problem,
  status: async () => ({
    claude: { laptop: { names: [] }, cloud: { none: "no Docker token" } },
    codex: { laptop: { names: [] }, cloud: { none: "no Docker token" } },
  }),
});
test("link prints the environment", async () => {
  t3Io();
  t.ds9.signIns = signIns();
  t.ds9.execResults = [OK, MINT];
  assert.equal(await main(["link", "ds9-a"], t), 0, t.err);
  assert.equal(t.out, `Linked ds9-a to T3 as env-1.\n`);
  assert.deepEqual(t.ds9.got[0], ["ds9-a", undefined]);

  t3Io();
  t.out = "";
  t.ds9.execResults = [OK, MINT];
  assert.equal(await main(["link", "ds9-a", "--cloud", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { name: "ds9-a", url: URL_A, environmentId: "env-1" });
  assert.equal(t.out.trim().includes("\n"), false);
  assert.deepEqual(t.ds9.got[1], ["ds9-a", "cloud"]);
});
test("link --json gives the project id too, so a caller can find both ids after create", async () => {
  t3Io();
  t.ds9.execResults = [OK, MINT];
  t.ds9.files.set("/home/agent/.ds9/t3.json", JSON.stringify({ projectId: PROJECT }) + "\n");
  assert.equal(await main(["link", "ds9-a", "--cloud", "--json"], t), 0, t.err + t.out);
  assert.deepEqual(JSON.parse(t.out), { name: "ds9-a", url: URL_A, environmentId: "env-1", projectId: PROJECT, provider: "claudeAgent", model: "claude-opus-5-5" });
});
test("link --json of a Codex sandbox gives Codex's provider and the model Codex lists first there", async () => {
  t3Io();
  t.ds9.boxAgent = "codex";
  t.ds9.execResults = [OK, MINT, jsonOut({ models: [{ slug: "gpt-6.2-sol", priority: 1, visibility: "list" }] })];
  t.ds9.files.set("/home/agent/.ds9/t3.json", JSON.stringify({ projectId: PROJECT }) + "\n");
  assert.equal(await main(["link", "ds9-a", "--cloud", "--json"], t), 0, t.err + t.out);
  assert.deepEqual(JSON.parse(t.out), { name: "ds9-a", url: URL_A, environmentId: "env-1", projectId: PROJECT, provider: "codex", model: "gpt-6.2-sol" });
});
test("link --json of a sandbox whose agent DS9 doesn't know gives no model, and says why once", async () => {
  t3Io();
  t.ds9.boxAgentNamed = "shell";
  t.ds9.signIns = signIns();
  t.ds9.execResults = [OK, MINT];
  t.ds9.files.set("/home/agent/.ds9/t3.json", JSON.stringify({ projectId: PROJECT }) + "\n");
  assert.equal(await main(["link", "ds9-a", "--cloud", "--json"], t), 0, t.err + t.out);
  const o = JSON.parse(t.out);
  assert.equal("model" in o || "provider" in o, false);
  assert.equal(o.warnings.filter((w: string) => w.includes("DS9 can't tell which agent ds9-a runs")).length, 1);
});
// T3 threads use sbx's sign-in: link and pair warn when the sandbox's threads have none, and change nothing.
test("link and pair warn when the threads have no Claude sign-in, and start no server", async () => {
  const NONE = "no Claude sign-in: sbx has none on this laptop. Run: ds9 login claude";
  t3Io();
  t.ds9.signIns = signIns(NONE);
  t.ds9.execResults = [OK, MINT];
  assert.equal(await main(["link", "ds9-a"], t), 0, t.err);
  assert.equal(t.err, `ds9: warning: T3 threads in ds9-a can't sign in to Claude: ${NONE}\n`);
  assert.deepEqual(t.ds9.startedProcs, []);

  t3Io();
  t.out = ""; t.err = "";
  t.ds9.signIns = signIns(NONE);
  t.ds9.execResults = [OK, OK, MINT];
  assert.equal(await main(["pair", "ds9-a", "--json"], t), 0, t.out);
  assert.deepEqual(JSON.parse(t.out).warnings, [`T3 threads in ds9-a can't sign in to Claude: ${NONE}`]);
  assert.deepEqual(t.ds9.startedProcs, []);
  assert.doesNotMatch(JSON.stringify(JSON.parse(t.out).warnings), /token/i);
});
test("link without a T3 CLI is refused", async () => {
  const { cli } = t3Io(false);
  assert.equal(await main(["link", "ds9-a"], t), 1);
  assert.equal(t.err, `ds9 link: no T3 CLI at ${cli}. Install T3 Code, or set DS9_T3_CLI.\n`);
});
const URL_TOKEN = `${URL_A}/pair#token=tok123`;
const APP_LINK = "t3code://pair?pairingUrl=" + encodeURIComponent(URL_TOKEN);
const qrOf = (color: boolean): string => render(encode(new TextEncoder().encode(URL_TOKEN)), color);
test("pair prints the URL, the app link and a QR", async () => {
  t3Io();
  t.ds9.execResults = [OK, OK, MINT];
  assert.equal(await main(["pair", "ds9-a"], t), 0);
  assert.equal(t.out, `Pairing URL (single use, expires in 10 minutes):\n  ${URL_TOKEN}\n\nApp link:\n  ${APP_LINK}\n\n${qrOf(false)}\n`);
  assert.deepEqual(t.ds9.execed[2]![0], ["t3", "pair", "--label", "phone", "--ttl", "10m"]);
  const first = t.out.split("\n")[6]!;
  assert.match(first, /^ +$/);
});
test("pair --json has a plain QR on one line of JSON", async () => {
  t3Io();
  t.ds9.execResults = [OK, OK, MINT];
  assert.equal(await main(["pair", "ds9-a", "--json"], t), 0);
  assert.equal(t.out.trim().includes("\n"), false);
  const data = JSON.parse(t.out);
  assert.deepEqual(data, { url: URL_TOKEN, appLink: APP_LINK, qr: qrOf(false) });
  assert.equal(data.qr.includes("\x1b"), false);
});
test("pair colors the QR only on a terminal", async () => {
  t3Io();
  t.ds9.execResults = [OK, OK, MINT];
  await main(["pair", "ds9-a"], t);
  assert.equal(t.out.includes("\x1b"), false);
  t.out = "";
  t3Io();
  t.isTTY = true;
  t.ds9.execResults = [OK, OK, MINT];
  await main(["pair", "ds9-a"], t);
  assert.ok(t.out.endsWith(qrOf(true) + "\n"));
  t.out = "";
  t3Io();
  t.ds9.execResults = [OK, OK, MINT];
  await main(["pair", "ds9-a", "--json"], t);
  assert.equal(JSON.parse(t.out).qr.includes("\x1b"), false);
});
test("pair --device is passed on, and a bad one is a usage error", async () => {
  t3Io();
  t.ds9.execResults = [OK, OK, MINT];
  assert.equal(await main(["pair", "ds9-a", "--device", "Work iPad"], t), 0);
  assert.deepEqual(t.ds9.execed[2]![0], ["t3", "pair", "--label", "Work iPad", "--ttl", "10m"]);
  t.ds9.got = [];
  assert.equal(await main(["pair", "ds9-a", "--device", "bad/name"], t), 2);
  assert.match(t.err, /not a valid device name/);
  assert.deepEqual(t.ds9.got, []);
});
test("the pairing token is on two lines and in the QR, nowhere else", async () => {
  const { runner } = t3Io();
  t.ds9.execResults = [OK, OK, MINT];
  assert.equal(await main(["pair", "ds9-a"], t), 0);
  assert.equal(t.out.split("\n").filter(l => l.includes("tok123")).length, 2);
  assert.equal(t.err, "");
  assert.equal(JSON.stringify(runner.calls).includes("tok123"), false);
  // A failed mint says nothing of it either.
  t3Io();
  t.ds9.execResults = [OK, { exitCode: 1, stdout: "Token: tok123\n", stderr: "tok123" }];
  t.out = "";
  assert.equal(await main(["pair", "ds9-a"], t), 1);
  assert.equal((t.out + t.err).includes("tok123"), false);
});
test("pair is over http unless --https asks for the certificate route", async () => {
  const { runner } = t3Io();
  t.ds9.execResults = [OK, OK, MINT];
  assert.equal(await main(["pair", "ds9-a", "--json"], t), 0);
  assert.equal(JSON.parse(t.out).url, URL_TOKEN);
  assert.equal(runner.calls.find(c => c.argv[0] === "curl")!.argv.at(-1), `${URL_A}/`);
  t.out = "";
  const again = t3Io();
  t.ds9.execResults = [OK, OK, MINT];
  assert.equal(await main(["pair", "ds9-a", "--https", "--json"], t), 0);
  const https = `${PAIR_A}/pair#token=tok123`;
  assert.deepEqual(JSON.parse(t.out), { url: https, appLink: "t3code://pair?pairingUrl=" + encodeURIComponent(https), qr: render(encode(new TextEncoder().encode(https)), false) });
  assert.equal(again.runner.calls.find(c => c.argv[0] === "curl")!.argv.at(-1), `${PAIR_A}/`);
});
test("usage lists link, pair and --t3", () => {
  assert.match(USAGE, /\[--tailnet\] \[--t3\]\n/);
  assert.match(USAGE, /\n {2}ds9 link <box> \[--cloud\|--local\]\n/);
  assert.match(USAGE, /\n {2}ds9 pair <box> \[--device D\] \[--https\] \[--cloud\|--local\]\n/);
});

test("kit build --push prints the template, and with --json one line", async () => {
  assert.equal(await main(["kit", "build", "--agent", "claude", "--push"], t), 0);
  assert.equal(t.out, "images/tmpl_x\n");
  assert.deepEqual(t.ds9.built[0], { agent: "claude" });
  t.out = "";
  assert.equal(await main(["kit", "build", "--agent", "claude", "--push", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { template: "images/tmpl_x", kits: ["/k"], warnings: [] });
  assert.equal(t.out.trim().includes("\n"), false);
});
test("kit build passes --kit, --tailnet, --t3 and --name", async () => {
  assert.equal(await main(["kit", "build", "--agent", "claude", "--push", "--kit", "./k", "--tailnet", "--t3", "--name", "ds9-x"], t), 0);
  assert.deepEqual(t.ds9.built[0], { agent: "claude", kits: [join(cwd, "k")], layers: ["tailnet", "t3"], name: "ds9-x" });
});
test("kit build passes --cpus and --memory", async () => {
  assert.equal(await main(["kit", "build", "--agent", "claude", "--push", "--kit", "./k", "--cpus", "4", "--memory", "8"], t), 0);
  assert.deepEqual(t.ds9.built[0], { agent: "claude", kits: [join(cwd, "k")], cpus: 4, memoryGb: 8 });
  assert.equal(await main(["kit", "build", "--agent", "claude", "--push", "--cpus", "0"], t), 2);
});
test("kit build without --push, or with another word than build, is a usage error", async () => {
  assert.equal(await main(["kit", "build"], t), 2);
  assert.match(t.err, /kit build needs --push: a create on the laptop builds its kits itself/);
  t.err = "";
  assert.equal(await main(["kit", "other", "--push"], t), 2);
  assert.match(t.err, /give a kit command: ds9 kit build --push --agent claude\|codex/);
  assert.equal(await main(["kit", "--push"], t), 2);
  assert.deepEqual(t.ds9.built, []);
});
test("create --cloud --t3 is refused before anything is made when the laptop has no T3 CLI", async () => {
  const { cli } = t3Io(false);
  assert.equal(await main(["create", "--agent", "claude", "--cloud", "--name", "ds9-a", "--t3"], t), 1);
  assert.equal(t.err, `ds9 create: no T3 CLI at ${cli}. Install T3 Code, or set DS9_T3_CLI.\n`);
  assert.deepEqual(t.ds9.created, []);
});
test("run --cloud --kit passes the kits", async () => {
  assert.equal(await main(["run", "--agent", "claude", "--cloud", "--kit", "./k", "--", "true"], t), 0);
  assert.equal(t.ds9.ran[0]!.where, "cloud");
  assert.deepEqual(t.ds9.ran[0]!.kits, [join(cwd, "k")]);
});
test("the usage lists kit build", () => {
  assert.match(USAGE, /\n {2}ds9 kit build --push --agent claude\|codex \[--kit K\]\.\.\. \[--tailnet\] \[--t3\] \[--name N\] \[--cpus N\] \[--memory GB\]\n/);
});

test("a ./ or ../ --kit is resolved against the current folder for create, run and kit build, and a reference is passed as written", async () => {
  const sub = join(cwd, "sub");
  const io = { ...t, cwd: sub };
  const flags = ["--kit", "./kit", "--kit", "../shared", "--kit", "org/kit:1", "--kit", "/abs/kit"];
  const want = [join(sub, "kit"), join(cwd, "shared"), "org/kit:1", "/abs/kit"];
  assert.equal(await main(["create", "--agent", "claude", "--upload", "..", ...flags], io), 0);
  assert.deepEqual([t.ds9.created[0]!.upload, t.ds9.created[0]!.kits], [cwd, want]);
  assert.equal(await main(["run", "--agent", "claude", "--no-upload", ...flags, "--", "true"], io), 0);
  assert.deepEqual(t.ds9.ran[0]!.kits, want);
  assert.equal(await main(["kit", "build", "--agent", "claude", "--push", ...flags], io), 0);
  assert.deepEqual(t.ds9.built[0]!.kits, want);
});

// A kit build through the real library, held until the signal fires, then ended with `end`.
async function interruptedKitBuild(end: (finish: (warnings: string[]) => void, fail: (e: Error) => void) => void, json = false): Promise<{ code: number; out: string; err: string }> {
  let finish!: (warnings: string[]) => void;
  let fail!: (e: Error) => void;
  let started!: () => void;
  const reached = new Promise<void>(r => { started = r; });
  const buildKits = () => new Promise<{ template: string; warnings: string[] }>((res, rej) => {
    finish = warnings => res({ template: "images/tmpl_x", warnings });
    fail = rej;
    started();
  });
  const ctl = new AbortController();
  const p = main(["kit", "build", "--agent", "claude", "--push", "--kit", "/k", "--name", "ds9-a", ...(json ? ["--json"] : [])],
    { ...t, ds9: makeDs9({ cloud: new FakeBackend("cloud"), buildKits }), signal: ctl.signal });
  await reached;
  ctl.abort();
  end(finish, fail);
  const code = await p;
  return { code, out: t.out, err: t.err };
}
test("an interrupted kit build waits for the build, prints no template and exits 130", async () => {
  assert.deepEqual(await interruptedKitBuild(finish => finish([])), { code: 130, out: "", err: "ds9: interrupted before a sandbox was made\n" });
});
test("an interrupted kit build names what the build left behind", async () => {
  assert.deepEqual(await interruptedKitBuild((_, fail) => fail(new Ds9Error("kits", "sbx could not build the kits: killed", { leftBehind: ["cloud sandbox ds9-a-kit"] }))),
    { code: 130, out: "", err: "ds9: interrupted before a sandbox was made\nLeft behind: cloud sandbox ds9-a-kit\n" });
  t.err = "";
  const json = await interruptedKitBuild((_, fail) => fail(new Ds9Error("kits", "sbx could not build the kits: killed", { leftBehind: ["cloud sandbox ds9-a-kit"] })), true);
  assert.equal(json.code, 130);
  assert.deepEqual(JSON.parse(json.out), { ok: false, error: { step: "interrupted", message: "interrupted before a sandbox was made", leftBehind: ["cloud sandbox ds9-a-kit"] } });
});

// ---- ds9 login status: sbx's sign-ins for each agent on each side (src/signin.ts). ds9 login <agent> is in test/login.test.ts.

function loginIo(answers: ConstructorParameters<typeof FakeRunner>[0] = [], env: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "ds9-cli-login-"));
  const api = new FakeCloudApi();
  const runner = new FakeRunner(answers);
  const ds9 = createDs9({ cloudApi: api, runner: runner.run, home });
  const state = { out: "", err: "" };
  const io: Io = { stdout: s => { state.out += s; }, stderr: s => { state.err += s; }, cwd, env, runner: runner.run, ds9, now: () => new Date("2026-12-03T15:00:00Z") };
  return { io, api, runner, home, out: () => state.out, err: () => state.err };
}
const SBX_HAS: [string[], { stdout: string }] = [["sbx", "secret", "ls", "--service", "anthropic"], { stdout: "anthropic\n" }];
const SBX_HAS_CODEX: [string[], { stdout: string }] = [["sbx", "secret", "ls", "--service", "openai"], { stdout: "openai\n" }];
const SBX_CLOUD = { id: "secrets/x", displayName: "docker-sbx:anthropic", serviceType: "anthropic" };
const SBX_CLOUD_CODEX = { id: "secrets/y", displayName: "docker-sbx:openai", serviceType: "openai" };

test("login status names sbx's sign-in for each agent on each side, and reads no token", async () => {
  const c = loginIo([SBX_HAS, SBX_HAS_CODEX], { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-ignored", OPENAI_API_KEY: "sk-ignored" });
  c.api.secretList = [SBX_CLOUD, SBX_CLOUD_CODEX];
  assert.equal(await main(["login", "status"], c.io), 0);
  assert.equal(c.out(), [
    "Claude",
    "  Laptop: sbx has a Claude sign-in (anthropic). Laptop sandboxes use it.",
    "  Cloud: sbx has a Claude sign-in (docker-sbx:anthropic). Cloud sandboxes DS9 makes for Claude use it.",
    "Codex",
    "  Laptop: sbx has a Codex sign-in (openai). Laptop sandboxes use it.",
    "  Cloud: sbx has a Codex sign-in (docker-sbx:openai). Cloud sandboxes DS9 makes for Codex use it.",
  ].join("\n") + "\n");
  assert.equal(c.runner.calls.some(x => x.argv[0] === "security"), false);
  // The account's secrets are listed once.
  assert.deepEqual(c.api.calls.map(x => x[0]), ["secrets"]);
  assert.doesNotMatch(c.out(), /token/i);
  rmSync(c.home, { recursive: true, force: true });
});

test("login status says to run ds9 login on a side without a sign-in, and what it couldn't check", async () => {
  const c = loginIo([[["sbx", "secret", "ls"], { stdout: "" }], [["sbx", "secret", "ls"], { stdout: "" }]]);
  assert.equal(await main(["login", "status"], c.io), 0);
  assert.equal(c.out(), [
    "Claude",
    "  Laptop: sbx has no Claude sign-in. Sign in: ds9 login claude",
    "  Cloud: sbx has no Claude sign-in. Sign in: ds9 login claude --cloud",
    "Codex",
    "  Laptop: sbx has no Codex sign-in. Sign in: ds9 login codex",
    "  Cloud: sbx has no Codex sign-in. Sign in: ds9 login codex --cloud",
  ].join("\n") + "\n");
  rmSync(c.home, { recursive: true, force: true });

  const d = loginIo([[["sbx", "secret", "ls"], { code: 1, stderr: "daemon not running" }], [["sbx", "secret", "ls"], { code: 1, stderr: "daemon not running" }]]);
  d.api.fail.secrets = new Error("down");
  assert.equal(await main(["login", "status", "--json"], d.io), 0);
  const both = { laptop: { error: "daemon not running" }, cloud: { error: "down" } };
  assert.deepEqual(JSON.parse(d.out()), { claude: both, codex: both });
  assert.doesNotMatch(d.out(), /token/i);
  rmSync(d.home, { recursive: true, force: true });
});

test("login status names a sign-in that isn't sbx's, and DS9's old ds9-claude with how to remove it, and removes nothing", async () => {
  const c = loginIo([SBX_HAS, SBX_HAS_CODEX]);
  c.api.secretList = [SBX_CLOUD, { id: "secrets/o", displayName: "my-claude", serviceType: "anthropic" }, { id: "secrets/s", displayName: "ds9-claude", serviceType: "anthropic" },
    { id: "secrets/k", displayName: "my-openai", serviceType: "openai" }];
  assert.equal(await main(["login", "status"], c.io), 0);
  assert.match(c.out(), /^ {2}Not sbx's: my-claude\. DS9 never attaches one at create/m);
  assert.match(c.out(), /^ {2}Not sbx's: my-openai\. DS9 never attaches one at create/m);
  assert.match(c.out(), /^ {2}Cloud: sbx has no Codex sign-in\. Sign in: ds9 login codex --cloud$/m);
  // ds9-claude is named once, in its own line.
  assert.equal(c.out().split("ds9-claude").length - 1, 2, c.out());
  assert.match(c.out(), /^ds9-claude is the Claude sign-in an older DS9 stored\. DS9 no longer uses it\. To remove it: sbx --cloud secret rm ds9-claude$/m);
  assert.deepEqual(c.api.calls.map(x => x[0]).filter(n => n !== "secrets"), []);
  assert.equal(c.runner.calls.some(x => x.argv.includes("rm")), false);
  rmSync(c.home, { recursive: true, force: true });
});

test("login without an agent or status is a usage error, and ds9 claude is gone", async () => {
  const c = loginIo();
  for (const argv of [["login"], ["login", "gemini"], ["login", "status", "extra"], ["login", "status", "--cloud"], ["login", "codex", "extra"], ["login", "claude", "--json"],
    ["claude", "login"], ["claude", "status"]]) {
    c.io.stderr("");
    assert.equal(await main(argv, c.io), 2, argv.join(" "));
  }
  assert.match(c.err(), /give an agent to sign in to, or status: ds9 login claude\|codex \[--cloud\], or ds9 login status/);
  assert.match(c.err(), /login status takes no --cloud/);
  assert.match(c.err(), /login status takes no arguments/);
  assert.match(c.err(), /login codex takes no other arguments/);
  assert.match(c.err(), /login claude asks you to sign in: run it in a terminal, without --json/);
  assert.match(c.err(), /unknown command "claude"/);
  assert.equal(c.runner.calls.length, 0);
  rmSync(c.home, { recursive: true, force: true });
});

test("the usage names ds9 login, and --agent on create, run and kit build", () => {
  assert.match(USAGE, /\n {2}ds9 login claude\|codex \[--cloud\]\n {2}ds9 login status\n/);
  assert.doesNotMatch(USAGE, /ds9 claude|token/i);
  assert.match(USAGE, /ds9 create --agent claude\|codex /);
  assert.match(USAGE, /ds9 run --agent claude\|codex /);
  assert.match(USAGE, /ds9 kit build --push --agent claude\|codex /);
});

// ds9 thread: a T3 thread in the sandbox, through the sandbox's own T3 CLI.
const threadShown = { thread: { threadId: "mcp:t1", title: "Fix", status: "running", link: "https://app.t3.codes/threads/e1/mcp%3At1" }, messages: [{ role: "user", text: "p" }], error: null };
const jsonOut = (data: unknown): ExecResult => ({ exitCode: 0, stdout: JSON.stringify(data) + "\n", stderr: "" });
test("thread starts a thread in the sandbox and prints its id, link and the command that reads it", async () => {
  t.ds9.execResults = [jsonOut({ threadId: "mcp:t1", projectId: "p1", runId: "run:1" }), jsonOut(threadShown)];
  assert.equal(await main(["thread", "ds9-a", "Fix it", "--model", "claude-haiku-5-5", "--title", "Fix"], t), 0);
  assert.deepEqual(t.ds9.got[0], ["ds9-a", undefined]);
  assert.deepEqual(t.ds9.execed[0]![0], ["t3", "thread", "start", "--title=Fix", "--provider", "claudeAgent", "--model", "claude-haiku-5-5", "--json", "--", "/home/agent/workspace", "Fix it"]);
  assert.equal(t.out, "Started thread mcp:t1 in ds9-a.\nOpen it: https://app.t3.codes/threads/e1/mcp%3At1\nRead it: ds9 thread status ds9-a mcp:t1 --local\n");
});
test("thread --json prints one line with the thread, the box and the link", async () => {
  t.ds9.execResults = [jsonOut({ threadId: "mcp:t1", runId: "run:1" }), jsonOut(threadShown)];
  assert.equal(await main(["thread", "ds9-a", "--cloud", "--effort", "low", "--json", "--", "-x"], t), 0);
  assert.deepEqual(t.ds9.got[0], ["ds9-a", "cloud"]);
  assert.deepEqual(t.ds9.execed[0]![0].slice(3), ["--provider", "claudeAgent", "--model", "claude-opus-5-5", "--option", "effort=low", "--json", "--", "/home/agent/workspace", "-x"]);
  assert.deepEqual(JSON.parse(t.out), { thread: "mcp:t1", box: "ds9-a", where: "cloud", run: "run:1", agent: "claude", model: "claude-opus-5-5", link: "https://app.t3.codes/threads/e1/mcp%3At1" });
});
test("thread keeps the start when the link can't be read, and warns", async () => {
  t.ds9.execResults = [jsonOut({ threadId: "mcp:t1", runId: "run:1" }), { exitCode: 1, stdout: "", stderr: "busy" }];
  assert.equal(await main(["thread", "ds9-a", "p", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { thread: "mcp:t1", box: "ds9-a", where: "local", run: "run:1", agent: "claude", model: "claude-opus-5-5", warnings: ["couldn't read the link of thread mcp:t1: t3 thread show exited 1 in ds9-a: busy"] });
});
test("thread --wait prints the outcome and the error, and exits 0: status carries a failed run", async () => {
  t.ds9.execResults = [{ exitCode: 1, stdout: JSON.stringify({ threadId: "mcp:t1", runId: "run:1", status: "failed", reply: null, error: "boom" }), stderr: "" }, jsonOut(threadShown)];
  assert.equal(await main(["thread", "ds9-a", "p", "--wait"], t), 0);
  assert.equal(t.ds9.execed[0]![0].includes("--wait"), true);
  assert.equal(t.out, "Thread mcp:t1 in ds9-a: failed.\nOpen it: https://app.t3.codes/threads/e1/mcp%3At1\n");
  assert.equal(t.err, "ds9 thread: boom\n");
});
test("thread send sends a follow-up and prints the reply", async () => {
  t.ds9.execResults = [jsonOut({ threadId: "mcp:t1", runId: "run:2", status: "completed", reply: "pong again", error: null })];
  assert.equal(await main(["thread", "send", "ds9-a", "mcp:t1", "again", "--wait", "--local"], t), 0);
  assert.deepEqual(t.ds9.got[0], ["ds9-a", "local"]);
  assert.deepEqual(t.ds9.execed[0]![0], ["t3", "thread", "send", "--wait", "--json", "--", "mcp:t1", "again"]);
  assert.equal(t.out, "Thread mcp:t1 in ds9-a: completed.\n\npong again\n");
});
test("thread status reads the thread", async () => {
  t.ds9.execResults = [jsonOut({ ...threadShown, thread: { ...threadShown.thread, status: "completed" }, messages: [{ role: "assistant", text: "done" }] })];
  assert.equal(await main(["thread", "status", "ds9-a", "mcp:t1", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { box: "ds9-a", where: "local", thread: "mcp:t1", title: "Fix", status: "completed", link: "https://app.t3.codes/threads/e1/mcp%3At1", reply: "done" });
});
test("thread status prints the status, the link and the reply", async () => {
  t.ds9.execResults = [jsonOut({ ...threadShown, thread: { ...threadShown.thread, status: "completed" }, messages: [{ role: "assistant", text: "done" }] })];
  await main(["thread", "status", "ds9-a", "mcp:t1"], t);
  assert.equal(t.out, "Thread mcp:t1 in ds9-a: completed.\nOpen it: https://app.t3.codes/threads/e1/mcp%3At1\n\ndone\n");
});
test("thread usage errors", async () => {
  for (const argv of [["thread"], ["thread", "ds9-a"], ["thread", "ds9-a", "a", "b"], ["thread", "status", "ds9-a"], ["thread", "send", "ds9-a", "mcp:t1"],
    ["thread", "status", "ds9-a", "mcp:t1", "--wait"], ["thread", "send", "ds9-a", "mcp:t1", "m", "--model", "x"], ["thread", "ds9-a", "p", "--cloud", "--local"]]) {
    t.err = "";
    assert.equal(await main(argv, t), 2, argv.join(" "));
  }
  assert.deepEqual(t.ds9.execed, []);
});
test("thread --wait on a run that waits for an answer exits 0, with the status and the question in the JSON", async () => {
  t.ds9.execResults = [{ exitCode: 2, stdout: JSON.stringify({ threadId: "mcp:t1", runId: "run:1", status: "waiting", reply: "Should I force-push?", error: null }), stderr: "" }, jsonOut(threadShown)];
  assert.equal(await main(["thread", "ds9-a", "p", "--wait", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { thread: "mcp:t1", box: "ds9-a", where: "local", run: "run:1", agent: "claude", model: "claude-opus-5-5", status: "waiting", reply: "Should I force-push?", link: "https://app.t3.codes/threads/e1/mcp%3At1" });
});
test("thread send without --wait says it was sent and how to read it", async () => {
  t.ds9.execResults = [jsonOut({ threadId: "mcp:t1", runId: "run:2" })];
  assert.equal(await main(["thread", "send", "ds9-a", "mcp:t1", "again"], t), 0);
  assert.equal(t.out, "Thread mcp:t1 in ds9-a: sent.\nRead it: ds9 thread status ds9-a mcp:t1 --local\n");
});
test("thread status prints the thread's error", async () => {
  t.ds9.execResults = [jsonOut({ ...threadShown, thread: { ...threadShown.thread, status: "failed", error: "sign-in failed" } })];
  assert.equal(await main(["thread", "status", "ds9-a", "mcp:t1"], t), 0);
  assert.equal(t.out, "Thread mcp:t1 in ds9-a: failed.\nOpen it: https://app.t3.codes/threads/e1/mcp%3At1\n");
  assert.equal(t.err, "ds9 thread: sign-in failed\n");
});
test("thread in a sandbox without T3 fails with the --json failure shape", async () => {
  t.ds9.execResults = [{ exitCode: 127, stdout: "", stderr: "sh: t3: not found" }];
  assert.equal(await main(["thread", "ds9-a", "p", "--json"], t), 1);
  const r = JSON.parse(t.out);
  assert.equal(r.ok, false);
  assert.equal(r.error.step, "thread");
  assert.match(r.error.message, /ds9-a has no T3 server\. Make one with ds9 create --agent claude --t3/);
});
test("thread in a stopped sandbox says to start it", async () => {
  t.ds9.status = "stopped";
  assert.equal(await main(["thread", "ds9-a", "p"], t), 1);
  assert.equal(t.err, "ds9 thread: ds9-a is stopped. Start it first: ds9 start ds9-a --local\n");
  assert.deepEqual(t.ds9.execed, []);
});
test("thread start and send warn when the sandbox's threads have no Claude sign-in", async () => {
  t.ds9.signIns = signIns("no Claude sign-in: sbx has none on this laptop. Run: ds9 login claude");
  t.ds9.execResults = [jsonOut({ threadId: "mcp:t1", runId: "run:1" }), jsonOut(threadShown)];
  assert.equal(await main(["thread", "ds9-a", "p", "--json"], t), 0);
  assert.equal(JSON.parse(t.out).warnings[0], "T3 threads in ds9-a can't sign in to Claude: no Claude sign-in: sbx has none on this laptop. Run: ds9 login claude");
  t.out = ""; t.err = "";
  t.ds9.execResults = [jsonOut({ threadId: "mcp:t1", runId: "run:2" })];
  assert.equal(await main(["thread", "send", "ds9-a", "mcp:t1", "again"], t), 0);
  assert.match(t.err, /warning: T3 threads in ds9-a can't sign in to Claude/);
});
// A Codex sandbox's threads run Codex, on its sign-in: the warning names it, and the JSON says what the thread ran on.
test("thread in a Codex sandbox starts a Codex thread, and its warning names the Codex sign-in", async () => {
  t.ds9.boxAgent = "codex";
  t.ds9.signIns = signIns("no Codex sign-in: sbx has none on this laptop. Run: ds9 login codex");
  t.ds9.execResults = [jsonOut({ threadId: "mcp:t1", runId: "run:1" }), jsonOut(threadShown)];
  assert.equal(await main(["thread", "ds9-a", "p", "--model", "gpt-6.2-sol", "--effort", "low", "--json"], t), 0);
  const j = JSON.parse(t.out);
  assert.deepEqual([j.agent, j.model], ["codex", "gpt-6.2-sol"]);
  assert.deepEqual(t.ds9.execed[0]![0].slice(0, 9), ["t3", "thread", "start", "--provider", "codex", "--model", "gpt-6.2-sol", "--option", "reasoningEffort=low"]);
  assert.equal(j.warnings[0], "T3 threads in ds9-a can't sign in to Codex: no Codex sign-in: sbx has none on this laptop. Run: ds9 login codex");
});
test("thread with a prompt that starts with - says to put it after --", async () => {
  assert.equal(await main(["thread", "ds9-a", "-x"], t), 2);
  assert.match(t.err, /A prompt that starts with "-" goes after --/);
});

// The version is package.json's, so a release tag and the program it installs agree.
const packageVersion = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
for (const argv of [["version"], ["--version"]])
  test(`ds9 ${argv[0]} prints package.json's version and builds no Ds9`, async () => {
    const io: Io = { ...t, ds9: undefined };
    assert.equal(await main(argv, io), 0);
    assert.equal(t.out, `ds9 ${packageVersion}\n`);
    assert.equal(t.err, "");
  });
test("ds9 version --json prints the version on one line", async () => {
  assert.equal(await main(["version", "--json"], t), 0);
  assert.deepEqual(JSON.parse(t.out), { version: packageVersion });
});
test("ds9 version takes no arguments", async () => {
  assert.equal(await main(["version", "x"], t), 2);
  assert.match(t.err, /version takes no arguments/);
});
for (const argv of [["--help"], ["-h"], ["help"]])
  test(`ds9 ${argv[0]} prints the usage to stdout and succeeds`, async () => {
    assert.equal(await main(argv, t), 0);
    assert.equal(t.out, USAGE);
    assert.equal(t.err, "");
  });
test("the usage names version", () => { assert.match(USAGE, /\n {2}ds9 version\n/); });
// --json may come anywhere, as it does for every other command.
for (const argv of [["--json", "--version"], ["--version", "--json"], ["--json", "version"]])
  test(`ds9 ${argv.join(" ")} prints the version as JSON`, async () => {
    assert.equal(await main(argv, t), 0);
    assert.deepEqual(JSON.parse(t.out), { version: packageVersion });
    assert.equal(t.err, "");
  });
for (const argv of [["-h", "--json"], ["--json", "--help"], ["--json", "help"]])
  test(`ds9 ${argv.join(" ")} prints the usage and succeeds`, async () => {
    assert.equal(await main(argv, t), 0);
    assert.equal(t.out, USAGE);
    assert.equal(t.err, "");
  });
