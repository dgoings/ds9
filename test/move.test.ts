import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Box } from "../src/box.ts";
import type { MoveOptions, MoveReport } from "../src/box.ts";
import type { BackupReport } from "../src/backup.ts";
import { Ds9Error } from "../src/errors.ts";
import { makeMover, type MoveParts } from "../src/local/move.ts";
import type { Runner } from "../src/proc.ts";
import type { Backend, BoxInfo, Network, Where } from "../src/types.ts";
import { FakeBackend, FakeRunner } from "./fakes.ts";

const both = ["local sandbox ds9-a", "cloud sandbox ds9-a"];
// When each copy was made. An arrival gets a new creation time, so the copy an earlier move left is the older one.
const MADE = "2026-11-28T10:00:00Z";
const EARLIER = "2026-11-28T09:00:00Z";
const ARRIVED = "2026-11-28T12:00:00Z";
const CLEARED = "An older copy of ds9-a in the cloud, left by an earlier move, was removed first.";

let local: FakeBackend;
let cloud: FakeBackend;
let runner: FakeRunner;
let order: string[];
let arrivesAs: Network | undefined; // undefined: the arrival is listed without a network
let arrivesStatus: BoxInfo["status"];
let moveAnswer: { code: number; stderr: string } | undefined;
let parts: Partial<MoveParts>;
let backedUpFor: unknown[];
let settled: [string, string[], boolean][];
let runs: MoveReport["interrupted"];
let arrivesWith: Pick<BoxInfo, "agent" | "agentNamed">; // the agent sbx records for the arrival

// Every call to a backend method, by side and name.
function recorded(b: FakeBackend): Backend {
  return new Proxy(b, {
    get(target, key, receiver) {
      const v = Reflect.get(target, key, receiver);
      if (typeof v !== "function" || key === "constructor") return v;
      return (...args: unknown[]) => { order.push(`${target.where}.${String(key)}`); return (v as (...a: unknown[]) => unknown).apply(target, args); };
    },
  });
}

// The runner's calls by name: "sbx move", "sbx template ls", "sbx template rm".
const label = (argv: string[]): string => {
  const words = argv.filter(a => a !== "--cloud");
  return words[1] === "move" ? "sbx move" : words.slice(0, 3).join(" ");
};

// What `sbx move` does: the sandbox arrives on the far side, and the near one stops.
function fakeMove(argv: string[]): { code: number; stdout: string; stderr: string } {
  if (moveAnswer !== undefined) return { stdout: "", ...moveAnswer };
  const to = argv[4] as Where;
  const [near, far] = to === "cloud" ? [local, cloud] : [cloud, local];
  far.boxes.push({ name: argv[2]!, where: to, id: argv[2]!, status: arrivesStatus, createdAt: ARRIVED, ...arrivesWith, ...(arrivesAs === undefined ? {} : { network: arrivesAs }) });
  for (const b of near.boxes) if (b.name === argv[2]) b.status = "stopped";
  return { code: 0, stdout: "", stderr: "" };
}

// New backends with open rules on both sides, a runner whose sbx move works, and an empty order.
function fresh(): void {
  local = new FakeBackend("local");
  cloud = new FakeBackend("cloud");
  local.ruleSet = { open: true, hosts: [] };
  cloud.ruleSet = { open: true, hosts: [] };
  order = [];
  runner = new FakeRunner([[["sbx", "move"], argv => fakeMove(argv)]]);
}

beforeEach(() => {
  fresh();
  arrivesAs = "restricted";
  arrivesStatus = "running";
  arrivesWith = {};
  moveAnswer = undefined;
  backedUpFor = [];
  settled = [];
  runs = [];
  parts = {
    backUp: async (_box: Box, why?: { move: Where }): Promise<BackupReport> => { order.push("backUp"); backedUpFor.push(why); return { backedUp: ["/home/agent/workspace"], skipped: [] }; },
    transcripts: async () => { order.push("transcripts"); return ["projects/w/s-1.jsonl"]; },
    pack: async () => { order.push("pack"); return true; },
    settle: async (b, before, packed) => { order.push("settle"); settled.push([b.info.name, before, packed]); return { missing: [], unpacked: false }; },
    running: async () => { order.push("running"); return runs; },
  };
});

const run: Runner = (argv, opts) => { order.push(label(argv)); return runner.run(argv, opts); };
const info = (where: Where, status: BoxInfo["status"] = "running", createdAt: string | undefined = MADE): BoxInfo =>
  ({ name: "ds9-a", where, id: "ds9-a", status, ...(createdAt === undefined ? {} : { createdAt }) });

// A mover over the recorded backends, and the sandbox ds9-a on `where`.
function setUp(where: Where = "local", extra: { cloud?: Backend | undefined; after?: (box: Box) => Promise<string[]>; status?: BoxInfo["status"] } = {}) {
  const near = where === "local" ? local : cloud;
  near.boxes.push(info(where, extra.status));
  const box = new Box(near.boxes[0]!, near, cloud);
  const move = makeMover({
    runner: run, local: recorded(local), cloud: "cloud" in extra ? extra.cloud : recorded(cloud),
    sleep: async () => { order.push("sleep"); }, parts,
    ...(extra.after === undefined ? {} : { after: extra.after }),
  });
  return { box, move: (o: MoveOptions) => move(box, o) };
}

test("a move to the cloud runs its steps in order and removes the source last", async () => {
  const { move } = setUp("local");
  const { info, report } = await move({ to: "cloud" });
  assert.deepEqual(order, ["cloud.list", "running", "backUp", "local.rules", "transcripts", "pack", "sbx move", "cloud.list", "settle", "cloud.restore", "cloud.list", "local.remove", "sbx template ls"]);
  const moved = runner.calls.find(c => c.argv[1] === "move")!;
  assert.deepEqual(moved.argv, ["sbx", "move", "ds9-a", "--to", "cloud", "-f", "--name", "ds9-a", "--ttl", "8h", "--on-timeout", "stop"]);
  assert.deepEqual(moved.opts, { input: "", timeoutMs: 1_800_000 });
  assert.equal(info.where, "cloud");
  assert.deepEqual(report, { name: "ds9-a", from: "local", to: "cloud", backedUp: ["/home/agent/workspace"], skipped: [], interrupted: [], warnings: [] });
  assert.deepEqual(backedUpFor, [{ move: "cloud" }]);
  assert.deepEqual(settled, [["ds9-a", ["projects/w/s-1.jsonl"], true]]);
  assert.deepEqual(cloud.calls.find(c => c[0] === "restore"), ["restore", "ds9-a", { open: true, hosts: [] }]);
  assert.deepEqual(runner.calls.at(-1)!.argv, ["sbx", "template", "ls", "--json"]);
  assert.deepEqual(local.boxes, []);
});

test("a move whose rules went back with a restart of the arrival says so in the report", async () => {
  cloud.restoreRestarts = true;
  const { move } = setUp("local");
  const { report } = await move({ to: "cloud" });
  assert.deepEqual(report.warnings, ["ds9-a was restarted once in the cloud to put its network rules back: under Docker governance a cloud sandbox's rules can't be changed and applied at once while it runs. Nothing had started in it since the move"]);
});

test("a move to the laptop passes no ttl and removes the cloud source", async () => {
  arrivesStatus = "stopped";   // as C6 found it
  const { move } = setUp("cloud");
  const { info, report } = await move({ to: "local" });
  assert.deepEqual(order, ["local.list", "running", "backUp", "cloud.rules", "transcripts", "pack", "sbx move", "local.list", "local.closeTailnet", "local.start", "settle", "local.restore", "local.list", "cloud.remove", "sbx template ls"]);
  assert.deepEqual(runner.calls.find(c => c.argv[1] === "move")!.argv, ["sbx", "move", "ds9-a", "--to", "local", "-f", "--name", "ds9-a"]);
  assert.deepEqual(runner.calls.at(-1)!.argv, ["sbx", "--cloud", "template", "ls", "--json"]);
  assert.deepEqual(info, { name: "ds9-a", where: "local", id: "ds9-a", status: "running", createdAt: ARRIVED, network: "open" });
  assert.equal(report.from, "cloud"); assert.equal(report.to, "local");
  assert.deepEqual(backedUpFor, [{ move: "local" }]);
  assert.deepEqual(cloud.boxes, []);
});

test("a custom ttl goes to sbx move", async () => {
  const { move } = setUp("local");
  await move({ to: "cloud", ttl: "2h30m" });
  assert.deepEqual(runner.calls.find(c => c.argv[1] === "move")!.argv.slice(-4), ["--ttl", "2h30m", "--on-timeout", "stop"]);
});

test("already there, no cloud, an unlistable far side, and a running twin are refused before anything changes", async () => {
  const cases: [string, () => Promise<unknown>, string][] = [
    ["already", () => setUp("local").move({ to: "local" }), "ds9-a is already on the laptop"],
    ["already", () => setUp("cloud").move({ to: "cloud" }), "ds9-a is already in the cloud"],
    ["no cloud", () => setUp("local", { cloud: undefined }).move({ to: "cloud" }), "the cloud isn't set up, and a move needs the Docker token"],
    ["unlistable", () => { cloud.fail.list = new Error("401 unauthorized"); return setUp("local").move({ to: "cloud" }); }, "can't list cloud sandboxes (401 unauthorized), so nothing was moved"],
    ["running twin", () => { cloud.boxes = [info("cloud")]; return setUp("local").move({ to: "cloud" }); }, "ds9-a also exists in the cloud and is running. Remove the one you don't want first: ds9 rm ds9-a --local, or ds9 rm ds9-a --cloud"],
    ["running twin", () => { local.boxes = [info("local")]; return setUp("cloud").move({ to: "local" }); }, "ds9-a also exists on the laptop and is running. Remove the one you don't want first: ds9 rm ds9-a --local, or ds9 rm ds9-a --cloud"],
    ["ttl", () => setUp("cloud").move({ to: "local", ttl: "2h" }), "--ttl is for a move to the cloud"],
    ["bad ttl", () => setUp("local").move({ to: "cloud", ttl: "8x" }), `"8x" is not a duration: use forms like 90s, 30m, 2h or 1h30m`],
  ];
  for (const [what, attempt, message] of cases) {
    fresh();
    await assert.rejects(attempt(), (e: Ds9Error) => e.step === "move" && e.message === message && e.leftBehind.length === 0, what);
    assert.equal(order.includes("backUp"), false, what);
    assert.equal(order.includes("sbx move"), false, what);
    assert.equal(order.some(o => o.endsWith(".remove")), false, what);
  }
});

test("a stopped, older copy on the far side is listed again and removed before the move, after the backup", async () => {
  cloud.boxes = [info("cloud", "stopped", EARLIER)];
  const { move } = setUp("local");
  const { report } = await move({ to: "cloud" });
  assert.deepEqual(order.slice(0, 9), ["cloud.list", "running", "backUp", "local.rules", "transcripts", "pack", "cloud.list", "cloud.remove", "sbx move"]);
  assert.deepEqual(report.warnings, ["removed an older copy of ds9-a in the cloud, left by an earlier move"]);
});
test("a far copy that is not stopped and older is refused before anything changes, and names both copies", async () => {
  const cantTell = (status: string, side: string): string =>
    `ds9-a also exists ${side} (${status}), and ds9 can't tell that it is an older copy, so it is not removed. Remove the one you don't want first: ds9 rm ds9-a --local, or ds9 rm ds9-a --cloud`;
  const cases: [string, () => void, Where, string][] = [
    ["stopped and newer", () => { cloud.boxes = [info("cloud", "stopped", ARRIVED)]; }, "local", cantTell("stopped", "in the cloud")],
    ["stopped, made at the same time", () => { cloud.boxes = [info("cloud", "stopped", MADE)]; }, "local", cantTell("stopped", "in the cloud")],
    ["stopped with no time", () => { cloud.boxes = [info("cloud", "stopped", undefined)]; }, "local", cantTell("stopped", "in the cloud")],
    ["stopping", () => { cloud.boxes = [info("cloud", "stopping", EARLIER)]; }, "local", cantTell("stopping", "in the cloud")],
    ["other", () => { cloud.boxes = [info("cloud", "other", EARLIER)]; }, "local", cantTell("other", "in the cloud")],
    // the idle laptop arrival of a move to the laptop that left its cloud source
    ["the idle laptop arrival", () => { local.boxes = [info("local", "stopped", ARRIVED)]; }, "cloud", cantTell("stopped", "on the laptop")],
  ];
  for (const [what, arrange, from, message] of cases) {
    fresh(); arrange();
    await assert.rejects(setUp(from).move({ to: from === "local" ? "cloud" : "local" }), (e: Ds9Error) => e.step === "move" && e.message === message && e.leftBehind.length === 0, what);
    assert.equal(order.includes("backUp"), false, what);
    assert.equal(order.includes("sbx move"), false, what);
    assert.equal(order.some(o => o.endsWith(".remove")), false, what);
  }
});
test("listed again just before the removal, a far copy that is gone is no matter, and one that changed stops the move", async () => {
  cloud.boxes = [info("cloud", "stopped", EARLIER)];
  parts.pack = async () => { order.push("pack"); cloud.boxes = []; return true; };
  const { report } = await setUp("local").move({ to: "cloud" });
  assert.deepEqual(order.slice(5, 8), ["pack", "cloud.list", "sbx move"]);
  assert.deepEqual(report.warnings, []);

  const turns: [string, BoxInfo, string][] = [
    ["running", info("cloud", "running", EARLIER), "ds9-a also exists in the cloud and is running. Remove the one you don't want first: ds9 rm ds9-a --local, or ds9 rm ds9-a --cloud. Nothing was moved."],
    ["newer", info("cloud", "stopped", ARRIVED), "ds9-a also exists in the cloud (stopped), and ds9 can't tell that it is an older copy, so it is not removed. Remove the one you don't want first: ds9 rm ds9-a --local, or ds9 rm ds9-a --cloud. Nothing was moved."],
  ];
  for (const [what, now, message] of turns) {
    fresh();
    cloud.boxes = [info("cloud", "stopped", EARLIER)];
    parts.pack = async () => { order.push("pack"); cloud.boxes = [now]; return true; };
    await assert.rejects(setUp("local").move({ to: "cloud" }), (e: Ds9Error) => e.step === "move" && e.message === message && e.leftBehind.length === 0, what);
    assert.equal(order.includes("sbx move"), false, what);
    assert.equal(order.some(o => o.endsWith(".remove")), false, what);
  }
});
test("once an older far copy is removed, every later failure says so", async () => {
  const failures: [string, () => void, RegExp][] = [
    ["sbx could not move", () => { moveAnswer = { code: 1, stderr: "no capacity" }; }, /^sbx could not move ds9-a: no capacity\. Nothing was moved\. /],
    ["did not finish cleanly", () => { moveAnswer = { code: 124, stderr: "timed out after 1800s" }; }, /^sbx move did not finish cleanly: timed out after 1800s\. The move may have happened\. Check: ds9 ls /],
    ["a step after the move", () => { cloud.fail.restore = new Error("sbx: 500"); }, /^ds9-a is now in the cloud, but putting its network rules back failed: sbx: 500\. The new copy was stopped, .* and run the move again\. /],
    ["arrived open", () => { local.ruleSet = { open: false, hosts: ["a.io:443"] }; arrivesAs = "open"; }, /^ds9-a was restricted and arrived open in the cloud\. .* and run the move again\. /],
  ];
  for (const [what, arrange, start] of failures) {
    fresh(); moveAnswer = undefined; arrivesAs = "restricted";
    cloud.boxes = [info("cloud", "stopped", EARLIER)];
    arrange();
    await assert.rejects(setUp("local").move({ to: "cloud" }), (e: Ds9Error) => e.step === "move" && start.test(e.message) && e.message.endsWith(` ${CLEARED}`), what);
    assert.ok(order.includes("cloud.remove"), what);
  }
  // With nothing removed first, the same failure does not say it.
  fresh(); moveAnswer = { code: 1, stderr: "no capacity" };
  await assert.rejects(setUp("local").move({ to: "cloud" }), (e: Ds9Error) => e.message === "sbx could not move ds9-a: no capacity. Nothing was moved.");
});
// The state the fakes never built: a stopped laptop sandbox, and a stopped cloud copy an earlier move left. The backup starts
// the laptop copy it was given, though the cloud has one of that name.
test("a stopped laptop sandbox with a stopped, older cloud copy is backed up, and the cloud copy is cleared", async () => {
  delete parts.backUp;   // the real one
  cloud.boxes = [info("cloud", "stopped", EARLIER)];
  const { report } = await setUp("local", { status: "stopped" }).move({ to: "cloud" });
  assert.deepEqual(local.calls.slice(0, 2).map(c => c[0]), ["start", "exec"]);
  assert.ok(order.indexOf("cloud.remove") < order.indexOf("sbx move"));
  assert.deepEqual(report.warnings, ["removed an older copy of ds9-a in the cloud, left by an earlier move"]);
  assert.deepEqual(cloud.boxes.map(b => [b.status, b.createdAt]), [["running", ARRIVED]]);
});
test("--no-backup skips the backup and says so", async () => {
  const { report } = await setUp("local").move({ to: "cloud", backup: false });
  assert.equal(order.includes("backUp"), false);
  assert.deepEqual([report.backedUp, report.skipped, report.warnings], [[], [], ["not backed up before the move, as asked"]]);
  assert.ok(order.includes("sbx move"));
});

test("a stopped sandbox has no runs to note, and is backed up all the same", async () => {
  const { move } = setUp("local", { status: "stopped" });
  await move({ to: "cloud" });
  assert.deepEqual(order.slice(0, 2), ["cloud.list", "backUp"]);
});

test("rules that can't be read on a move to the laptop still close the tailnet there", async () => {
  cloud.ruleSet = undefined;
  arrivesAs = "open";
  const { report } = await setUp("cloud").move({ to: "local" });
  assert.deepEqual(report.warnings, ["couldn't read ds9-a's network rules, so they were not put back. Check them: ds9 net ds9-a --local"]);
  assert.deepEqual(local.calls.find(c => c[0] === "restore"), ["restore", "ds9-a", { open: false, hosts: [] }]);
});

test("on a move to the laptop the tailnet is closed as soon as the arrival is listed, before it starts or settles", async () => {
  const { move } = setUp("cloud");
  await move({ to: "local" });
  assert.deepEqual(local.calls.find(c => c[0] === "closeTailnet"), ["closeTailnet", ["ds9-a"]]);
  assert.ok(order.indexOf("local.closeTailnet") < order.indexOf("settle"));
  assert.ok(order.indexOf("local.closeTailnet") > order.indexOf("sbx move"));
  assert.equal(order.includes("cloud.closeTailnet"), false);
});

test("a move to the cloud closes no tailnet", async () => {
  const { move } = setUp("local");
  await move({ to: "cloud" });
  assert.equal(order.some(o => o.endsWith(".closeTailnet")), false);
});

test("a tailnet that can't be closed on arrival stops the move, and the arrival is stopped", async () => {
  for (const breakIt of [
    () => { local.fail.closeTailnet = new Error("sbx: 500"); },
    () => { local.tailnetFailed = [["ds9-a", "sbx: 500"]]; },
  ]) {
    fresh(); breakIt();
    const { move } = setUp("cloud");
    await assert.rejects(move({ to: "local" }), (e: Ds9Error) =>
      e.message.startsWith("ds9-a is now on the laptop, but closing the tailnet to it failed: sbx: 500. The new copy was stopped,") && e.leftBehind.length === 2);
    assert.equal(order.includes("settle"), false);
    assert.equal(order.includes("local.start"), false);
    assert.deepEqual(local.calls.at(-1), ["stop", "ds9-a"]);
  }
});

test("rules that can't be put back on the laptop stop the arrival", async () => {
  local.fail.restore = new Error("sbx: 500");
  const { move } = setUp("cloud");
  await assert.rejects(move({ to: "local" }), (e: Ds9Error) =>
    e.message.startsWith("ds9-a is now on the laptop, but putting its network rules back failed: sbx: 500. The new copy was stopped,"));
  assert.deepEqual(local.calls.at(-1), ["stop", "ds9-a"]);
  assert.equal(order.includes("cloud.remove"), false);
});

test("a failed backup means no move", async () => {
  parts.backUp = async () => { order.push("backUp"); throw new Ds9Error("backup", "could not push /home/agent/workspace: denied. Nothing was moved. Fix that and retry."); };
  const { move } = setUp("local");
  await assert.rejects(move({ to: "cloud" }), (e: Ds9Error) => e.step === "backup" && /Nothing was moved/.test(e.message));
  assert.equal(order.includes("sbx move"), false);
  assert.equal(order.includes("local.rules"), false);
});

test("rules that can't be read are a warning, and rules that fail to read stop the move", async () => {
  local.ruleSet = undefined;
  const { move } = setUp("local");
  const { report } = await move({ to: "cloud" });
  assert.deepEqual(report.warnings, ["couldn't read ds9-a's network rules, so they were not put back. Check them: ds9 net ds9-a --cloud"]);
  assert.equal(order.includes("cloud.restore"), false);

  fresh();
  local.fail.rules = new Error("policy listing broke");
  await assert.rejects(setUp("local").move({ to: "cloud" }), (e: Ds9Error) => e.step === "move"
    && e.message === "couldn't read ds9-a's network rules (policy listing broke), so nothing was moved" && e.leftBehind.length === 0);
  assert.equal(order.includes("sbx move"), false);
});

test("a failed sbx move with nothing on the far side says nothing was moved", async () => {
  moveAnswer = { code: 1, stderr: "not enough capacity.\n" };
  const { move } = setUp("local");
  await assert.rejects(move({ to: "cloud" }), (e: Ds9Error) => e.step === "move"
    && e.message === "sbx could not move ds9-a: not enough capacity. Nothing was moved." && e.leftBehind.length === 0
    && e.command === "sbx move ds9-a --to cloud -f --name ds9-a --ttl 8h --on-timeout stop");
  assert.deepEqual(order.slice(-2), ["sbx move", "cloud.list"]);
  assert.equal(order.some(o => o.endsWith(".remove")), false);
});

test("an sbx move that hits its limit says the move may have happened", async () => {
  moveAnswer = { code: 124, stderr: "timed out after 1800s" };
  const { move } = setUp("local");
  await assert.rejects(move({ to: "cloud" }), (e: Ds9Error) => e.step === "move"
    && e.message === "sbx move did not finish cleanly: timed out after 1800s. The move may have happened. Check: ds9 ls" && e.leftBehind.join() === both.join());
  assert.equal(order.some(o => o.endsWith(".remove")), false);

  // So does a failure that left a sandbox on the far side.
  fresh();
  runner = new FakeRunner([[["sbx", "move"], argv => { moveAnswer = undefined; fakeMove(argv); return { code: 1, stderr: "lost the connection" }; }]]);
  moveAnswer = undefined;
  await assert.rejects(setUp("local").move({ to: "cloud" }), (e: Ds9Error) => /^sbx move did not finish cleanly: lost the connection\. The move may have happened/.test(e.message)
    && e.leftBehind.join() === both.join());
  assert.equal(order.some(o => o.endsWith(".remove")), false);
});

test("a restricted sandbox that arrives open is stopped, and the source is kept", async () => {
  local.ruleSet = { open: false, hosts: ["a.io:443"] }; arrivesAs = "open";
  const { move } = setUp("local");
  await assert.rejects(move({ to: "cloud" }), (e: Ds9Error) => /was restricted and arrived open/.test(e.message) && e.leftBehind.length === 2
    && e.message === "ds9-a was restricted and arrived open in the cloud. It was stopped, and the copy on the laptop was not removed. To try again: check with ds9 ls that the copy on the laptop is still there, then ds9 rm ds9-a --force --cloud, and run the move again.");
  assert.ok(order.includes("cloud.stop")); assert.equal(order.includes("local.remove"), false);
  assert.equal(cloud.boxes[0]!.status, "stopped");
});

test("a restricted sandbox whose arrival lists no network has its rules read: open is stopped, restricted goes on", async () => {
  local.ruleSet = { open: false, hosts: ["a.io:443"] }; arrivesAs = undefined; cloud.ruleSet = { open: true, hosts: [] };
  await assert.rejects(setUp("local").move({ to: "cloud" }), (e: Ds9Error) => e.step === "move"
    && e.message === "ds9-a was restricted and arrived open in the cloud. It was stopped, and the copy on the laptop was not removed. To try again: check with ds9 ls that the copy on the laptop is still there, then ds9 rm ds9-a --force --cloud, and run the move again." && e.leftBehind.join() === both.join());
  assert.ok(order.includes("cloud.stop")); assert.equal(order.includes("local.remove"), false);

  fresh(); local.ruleSet = { open: false, hosts: ["a.io:443"] }; arrivesAs = undefined; cloud.ruleSet = { open: false, hosts: ["a.io:443"] };
  await setUp("local").move({ to: "cloud" });
  assert.deepEqual(order.slice(order.lastIndexOf("cloud.list")), ["cloud.list", "cloud.rules", "local.remove", "sbx template ls"]);
  assert.equal(order.includes("cloud.stop"), false);
});

test("a restricted sandbox whose arrival's network can't be read at all is a failure after the move", async () => {
  for (const unreadable of [() => { cloud.ruleSet = undefined; }, () => { cloud.fail.rules = new Error("policy listing broke"); }]) {
    fresh(); local.ruleSet = { open: false, hosts: ["a.io:443"] }; arrivesAs = undefined; unreadable();
    await assert.rejects(setUp("local").move({ to: "cloud" }), (e: Ds9Error) => e.step === "move"
      && /^ds9-a is now in the cloud, but checking its network failed: (its rules can't be read|policy listing broke)\. The new copy was stopped, and the copy on the laptop was not removed\. To try again: check with ds9 ls that the copy on the laptop is still there, then ds9 rm ds9-a --force --cloud, and run the move again\.$/.test(e.message)
      && e.leftBehind.join() === both.join());
    assert.equal(order.some(o => o.endsWith(".remove")), false);
    assert.ok(order.includes("cloud.stop"));
  }
});

test("a restricted sandbox that arrives restricted keeps its hosts and goes on", async () => {
  local.ruleSet = { open: false, hosts: ["a.io:443"] };
  const { move } = setUp("local");
  await move({ to: "cloud" });
  assert.deepEqual(cloud.calls.find(c => c[0] === "restore"), ["restore", "ds9-a", { open: false, hosts: ["a.io:443"] }]);
  assert.equal(order.includes("cloud.stop"), false);
  assert.ok(order.includes("local.remove"));
});

test("a failure after the move removes neither copy and names both", async () => {
  cloud.fail.restore = new Error("sbx: 500");
  const { move } = setUp("local");
  await assert.rejects(move({ to: "cloud" }), (e: Ds9Error) => /ds9-a is now in the cloud, but putting its network rules back failed: sbx: 500/.test(e.message)
    && e.message.endsWith("The new copy was stopped, and the copy on the laptop was not removed. To try again: check with ds9 ls that the copy on the laptop is still there, then ds9 rm ds9-a --force --cloud, and run the move again.") && e.leftBehind.join() === "local sandbox ds9-a,cloud sandbox ds9-a");
  assert.equal(order.includes("local.remove"), false); assert.equal(order.includes("cloud.remove"), false);

  // An unpack that fails is one too.
  fresh();
  parts.settle = async () => { throw new Ds9Error("carry", "could not unpack the Claude folders in ds9-a: tar: bad", { leftBehind: ["/home/agent/.ds9/carry/claude.tgz"] }); };
  await assert.rejects(setUp("cloud").move({ to: "local" }), (e: Ds9Error) => e.step === "move"
    && e.message === "ds9-a is now on the laptop, but putting its session transcripts back failed: could not unpack the Claude folders in ds9-a: tar: bad. The new copy was stopped, and the copy in the cloud was not removed. To try again: check with ds9 ls that the copy in the cloud is still there, then ds9 rm ds9-a --force --local, and run the move again."
    && e.leftBehind.join() === both.join());
  assert.equal(order.some(o => o.endsWith(".remove")), false);
});

test("an arrival that is not listed in 120 seconds is a failure after the move", async () => {
  runner = new FakeRunner([[["sbx", "move"], { code: 0 }]]);
  const { move } = setUp("local");
  await assert.rejects(move({ to: "cloud" }), (e: Ds9Error) => e.message === "ds9-a may now be in the cloud, but finding it failed: it was not listed after 120 seconds. The copy on the laptop was not removed. Check: ds9 ls"
    && e.leftBehind.join() === both.join());
  assert.equal(order.filter(o => o === "cloud.list").length, 1 + 25);
  assert.equal(order.filter(o => o === "sleep").length, 24);
  assert.equal(order.some(o => o.endsWith(".remove")), false);
});

test("missing transcripts, a source that won't go, and a template that won't go are warnings", async () => {
  parts.settle = async () => ({ missing: ["projects/w/s-1.jsonl", "projects/w/s-2.jsonl"], unpacked: true });
  local.fail.remove = new Error("sbx rm exited 1: busy");
  const rows = [
    { id: "sha256:1", repository: "docker.io/library/moved-ds9-a-93e532cc", tag: "latest" },
    { id: "sha256:2", repository: "docker.io/library/moved-ds9-a-1b2c3d4e", tag: "latest" },
    { id: "sha256:3", repository: "docker.io/library/moved-ds9-ab-93e532cc", tag: "latest" },
    { id: "sha256:4", repository: "docker.io/library/claude-code-docker", tag: "latest" },
  ];
  runner = new FakeRunner([
    [["sbx", "move"], argv => fakeMove(argv)],
    [["sbx", "template", "ls"], { stdout: JSON.stringify(rows) }],
    [["sbx", "template", "rm"], { code: 1, stderr: "image is in use" }],
  ]);
  const { move } = setUp("local");
  const { report } = await move({ to: "cloud" });
  assert.deepEqual(report.warnings, [
    "2 session transcript(s) did not arrive in ds9-a. The packed copy is at /home/agent/.ds9/carry/claude.tgz in the sandbox.",
    "couldn't remove ds9-a on the laptop (sbx rm exited 1: busy). Remove it: ds9 rm ds9-a --force --local",
    "couldn't remove move template docker.io/library/moved-ds9-a-93e532cc:latest (sbx template rm exited 1: image is in use)",
  ]);
  // Only this sandbox's templates, each tried.
  assert.deepEqual(runner.calls.filter(c => c.argv[2] === "rm").map(c => c.argv.at(-1)), [
    "docker.io/library/moved-ds9-a-93e532cc:latest", "docker.io/library/moved-ds9-a-1b2c3d4e:latest",
  ]);

  // A template listing that fails is a warning too, and so is a cloud source that won't go.
  fresh();
  cloud.fail.remove = new Error("removing ds9-a failed: busy");
  parts.settle = async () => ({ missing: [], unpacked: false });
  runner = new FakeRunner([[["sbx", "move"], argv => fakeMove(argv)], [["sbx", "--cloud", "template", "ls"], { code: 1, stderr: "not signed in" }]]);
  const back = await setUp("cloud").move({ to: "local" });
  assert.deepEqual(back.report.warnings, [
    "couldn't remove ds9-a in the cloud (removing ds9-a failed: busy). Remove it: ds9 rm ds9-a --force --cloud",
    "couldn't list the move templates in the cloud (sbx template ls exited 1: not signed in), so none were removed",
  ]);
});

test("the runs the move stopped are reported with their session ids", async () => {
  delete parts.running;   // the real one, reading the run records in the sandbox
  const meta = (id: string, kind: string): string => JSON.stringify({ id, kind, argv: ["x"], cwd: "/home/agent/workspace", startedAt: "2026-11-28T10:00:00Z" });
  const out = '{"type":"system","subtype":"init","session_id":"s-1"}\n';
  const page = `${out.length}\n${Buffer.from(out).toString("base64")}`;
  const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
  const codexMeta = JSON.stringify({ id: "r2", kind: "agent", agent: "codex", argv: ["codex", "exec"], cwd: "/home/agent/workspace", startedAt: "2026-11-28T10:00:00Z" });
  const codexOut = '{"type":"thread.started","thread_id":"t-2"}\n';
  const codexPage = `${codexOut.length}\n${Buffer.from(codexOut).toString("base64")}`;
  local.execAnswers = [
    ok([meta("p1", "process"), meta("p2", "process"), meta("r1", "agent"), codexMeta].join("\n") + "\n"),
    ok(meta("p1", "process")), ok("exited 0\n"),       // p1 has ended
    ok(meta("p2", "process")), ok("running\n"),        // p2 runs
    ok(meta("r1", "agent")), ok("running\n"), ok(page), // r1 runs, in session s-1
    ok(codexMeta), ok("running\n"), ok(codexPage),     // r2 runs Codex, in session t-2
  ];
  const { move } = setUp("local");
  const { report } = await move({ to: "cloud" });
  assert.deepEqual(report.interrupted, [{ run: "p2", kind: "process" }, { run: "r1", kind: "agent", agent: "claude", sessionId: "s-1" },
    { run: "r2", kind: "agent", agent: "codex", sessionId: "t-2" }]);
  assert.deepEqual(report.warnings, []);

  // Runs that can't be read are a warning, and the move goes on.
  fresh();
  local.execAnswers = [new Error("exec broke")];
  const again = await setUp("local").move({ to: "cloud" });
  assert.deepEqual(again.report.interrupted, []);
  assert.deepEqual(again.report.warnings, ["couldn't read the runs in ds9-a (exec broke), so the runs the move stops are not listed"]);
  assert.ok(order.includes("local.remove"));
});

test("the after hook runs on the arrival, after the rules and before the source goes", async () => {
  const seen: BoxInfo[] = [];
  const after = async (b: Box): Promise<string[]> => { order.push("after"); seen.push(b.info); return ["the tailnet layer is not set up"]; };
  const { move } = setUp("local", { after });
  const { report } = await move({ to: "cloud" });
  assert.deepEqual(order.slice(-5), ["cloud.restore", "cloud.list", "after", "local.remove", "sbx template ls"]);
  assert.equal(seen[0]!.where, "cloud");
  assert.deepEqual(report.warnings, ["the tailnet layer is not set up"]);

  // A hook that fails is a failure after the move.
  fresh();
  await assert.rejects(setUp("local", { after: async () => { throw new Error("no key"); } }).move({ to: "cloud" }),
    (e: Ds9Error) => e.message === "ds9-a is now in the cloud, but setting up its layers failed: no key. The new copy was stopped, and the copy on the laptop was not removed. To try again: check with ds9 ls that the copy on the laptop is still there, then ds9 rm ds9-a --force --cloud, and run the move again." && e.leftBehind.length === 2);
  assert.equal(order.includes("local.remove"), false);
});

const NO_GITHUB = "the Docker cloud account has no GitHub secret, so ds9-a can't push from the cloud. Store one for the next move: gh auth token | sbx --cloud secret set github";
test("a move to the cloud reads the account's secrets once the arrival runs, and warns when none is for GitHub", async () => {
  cloud.secretNames = async () => ["docker", "github", "docker-sbx:github"];
  let moved = await setUp("local").move({ to: "cloud" });
  assert.deepEqual(order.slice(6, 10), ["sbx move", "cloud.list", "cloud.secretNames", "settle"]);
  assert.deepEqual(moved.report.warnings, []);

  for (const names of [["github"], ["docker-sbx:github"]]) {
    fresh();
    cloud.secretNames = async () => names;
    moved = await setUp("local").move({ to: "cloud" });
    assert.deepEqual(moved.report.warnings, [], names.join());
  }

  for (const names of [[], ["docker"]]) {
    fresh();
    cloud.secretNames = async () => names;
    moved = await setUp("local").move({ to: "cloud" });
    assert.deepEqual(moved.report.warnings, [NO_GITHUB], names.join());
    assert.equal(moved.info.where, "cloud");
    assert.deepEqual(local.boxes, []);
  }
});
test("secrets that can't be read add no warning and never fail the move", async () => {
  cloud.secretNames = async () => { throw new Error("401 unauthorized"); };
  const { info, report } = await setUp("local").move({ to: "cloud" });
  assert.ok(order.includes("cloud.secretNames"));
  assert.deepEqual(report.warnings, []);
  assert.equal(info.where, "cloud");
  assert.deepEqual(local.boxes, []);
  assert.equal(cloud.calls.some(c => c[0] === "stop"), false);
});
// A sandbox that arrives in the cloud takes the account's sbx sign-ins, and not DS9's old ds9-claude or another sign-in
// that isn't sbx's (docs/spikes.md, "Codex as a second agent", 6, and "Codex 2"): the move says nothing of them.
test("a move to the cloud doesn't warn about the account's Claude sign-ins that aren't sbx's", async () => {
  cloud.secretNames = async () => ["github"];
  cloud.secrets = async () => [{ displayName: "github", serviceType: "github" }, { displayName: "ds9-claude", serviceType: "anthropic" }, { displayName: "docker-sbx:anthropic", serviceType: "anthropic" }];
  const moved = await setUp("local").move({ to: "cloud" });
  assert.deepEqual(moved.report.warnings, []);
  assert.equal(order.includes("cloud.secrets"), false);
});
// The arrival is the source's agent: sbx carries the agent the cloud keeps for a sandbox, and DS9's own record of it,
// written in before the move, stands in where the cloud keeps none. An arrival that reads another agent all the same
// would be refused by ds9 agent and T3 threads, so the move stops before it removes the source.
test("a move whose arrival reads another agent than its source stops it, and keeps the source", async () => {
  arrivesWith = { agentNamed: "shell" };
  await assert.rejects(setUp("cloud").move({ to: "local" }), (e: Ds9Error) => {
    assert.equal(e.message, `ds9-a arrived on the laptop with "shell" as its agent, not claude, so ds9 agent and T3 threads would refuse it. The new copy was stopped, and the copy in the cloud was not removed. To try again: check with ds9 ls that the copy in the cloud is still there, then ds9 rm ds9-a --force --local, and run the move again.`);
    assert.deepEqual(e.leftBehind, both);
    return true;
  });
  assert.equal(order.includes("cloud.remove"), false);
  assert.ok(order.includes("local.stop"));

  // The other way, the same: the cloud's record is sbx's, and no older DS9 is to blame.
  fresh();
  arrivesWith = { agent: "claude" };
  const codex = setUp("local");
  codex.box.info.agent = "codex";
  await assert.rejects(codex.move({ to: "cloud" }), (e: Ds9Error) =>
    e.message.startsWith(`ds9-a arrived in the cloud with "claude" as its agent, not codex, so ds9 agent and T3 threads would refuse it. The new copy was stopped, and the copy on the laptop was not removed.`));
  assert.equal(order.includes("local.remove"), false);

  fresh();
  arrivesWith = { agent: "codex" };
  const back = setUp("cloud");
  back.box.info.agent = "codex";
  const same = await back.move({ to: "local" });
  assert.deepEqual(same.report.warnings, []);
  assert.equal(same.info.agent, "codex");
});
// A cloud sandbox an older DS9 made has no agent the cloud keeps, and sbx gives its arrival "shell". DS9 writes its own
// record of the agent into it before the move, and the laptop's listing reads that (test/local.test.ts).
test("a cloud sandbox the cloud keeps no agent for gets DS9's record of it before the move", async () => {
  arrivesWith = { agent: "codex" };
  const old = setUp("cloud");
  old.box.info.agent = "codex";
  old.box.info.agentKept = false;
  const { report } = await old.move({ to: "local" });
  assert.deepEqual(report.warnings, []);
  const wrote = cloud.calls.find(c => c[0] === "exec")!;
  assert.deepEqual(wrote.slice(1, 3), ["ds9-a", ["sh", "-c", 'mkdir -p "$(dirname "$1")" && printf "%s\\n" "$2" > "$1"', "sh", "/home/agent/.ds9/agent", "codex"]]);
  assert.ok(order.indexOf("cloud.exec") < order.indexOf("sbx move"));

  // One the cloud keeps an agent for gets none: sbx carries it.
  fresh();
  arrivesWith = { agent: "codex" };
  const kept = setUp("cloud");
  kept.box.info.agent = "codex";
  await kept.move({ to: "local" });
  assert.equal(cloud.calls.some(c => c[0] === "exec"), false);
});
test("a record of the agent that can't be written stops the move before anything is removed", async () => {
  local.boxes.push({ ...info("local", "stopped", EARLIER) }); // an older copy an earlier move left on the laptop
  cloud.execAnswers = [{ exitCode: 1, stdout: "", stderr: "Read-only file system" }];
  const old = setUp("cloud");
  old.box.info.agentKept = false;
  await assert.rejects(old.move({ to: "local" }), (e: Ds9Error) =>
    e.message === "couldn't write DS9's record of ds9-a's agent (claude) into it (Read-only file system), so nothing was moved");
  assert.equal(order.includes("sbx move"), false);
  assert.equal(order.some(o => o.endsWith(".remove")), false);
});
test("a cloud that can't name its secrets gives no warning, and a move to the laptop never asks", async () => {
  assert.equal(cloud.secretNames, undefined);
  const there = await setUp("local").move({ to: "cloud" });
  assert.deepEqual(there.report.warnings, []);

  fresh();
  const asked: string[] = [];
  cloud.secretNames = async () => { asked.push("cloud"); return []; };
  local.secretNames = async () => { asked.push("local"); return []; };
  const back = await setUp("cloud").move({ to: "local" });
  assert.deepEqual(asked, []);
  assert.deepEqual(back.report.warnings, []);
  assert.equal(back.info.where, "local");
});

// The sweep removes a stopped, older copy whose twin runs. After a failed step the source is that copy, so the arrival is
// stopped too, and the sweep leaves both.
test("a step that fails after the arrival was found stops the arrival, and the error keeps its cause", async () => {
  const steps: [string, () => void, Partial<{ after: (b: Box) => Promise<string[]> }>, string][] = [
    ["rules", () => { cloud.fail.restore = new Error("sbx: 500"); }, {}, "putting its network rules back failed: sbx: 500"],
    ["layers", () => {}, { after: async () => { throw new Error("no key"); } }, "setting up its layers failed: no key"],
  ];
  for (const [what, arrange, extra, failed] of steps) {
    fresh(); arrange();
    await assert.rejects(setUp("local", extra).move({ to: "cloud" }), (e: Ds9Error) => e.message ===
      `ds9-a is now in the cloud, but ${failed}. The new copy was stopped, and the copy on the laptop was not removed. ` +
      "To try again: check with ds9 ls that the copy on the laptop is still there, then ds9 rm ds9-a --force --cloud, and run the move again.", what);
    assert.deepEqual(cloud.calls.filter(c => c[0] === "stop"), [["stop", "ds9-a"]], what);
    assert.equal(cloud.boxes[0]!.status, "stopped", what);
  }
  // A stop that fails is said, and the step's failure is still the error.
  fresh(); cloud.fail.restore = new Error("sbx: 500"); cloud.fail.stop = new Error("busy");
  await assert.rejects(setUp("local").move({ to: "cloud" }), (e: Ds9Error) =>
    e.message.startsWith("ds9-a is now in the cloud, but putting its network rules back failed: sbx: 500. The new copy could not be stopped (busy), and the copy on the laptop was not removed. ")
    && (e.cause as Error).message === "sbx: 500");
});
test("a failure to find the arrival stops nothing and gives no --force", async () => {
  runner = new FakeRunner([[["sbx", "move"], { code: 0 }]]);
  await assert.rejects(setUp("local").move({ to: "cloud" }), (e: Ds9Error) => !e.message.includes("--force") && e.message.endsWith("Check: ds9 ls"));
  assert.equal(order.some(o => o.endsWith(".stop")), false);
});
test("--no-backup starts a stopped source, as the backup would, and then moves", async () => {
  // The API runs no command in a stopped cloud sandbox: the session steps fail on one.
  const running = (): void => { if (cloud.boxes.some(b => b.name === "ds9-a" && b.status !== "running")) throw new Error("the sandbox is stopped"); };
  parts.transcripts = async () => { running(); order.push("transcripts"); return []; };
  parts.pack = async () => { running(); order.push("pack"); return false; };
  const { report } = await setUp("cloud", { status: "stopped" }).move({ to: "local", backup: false });
  assert.deepEqual(cloud.calls.filter(c => c[0] === "start"), [["start", "ds9-a"]]);
  assert.ok(order.includes("sbx move"));
  assert.deepEqual(report.warnings, ["not backed up before the move, as asked"]);

  // A start that fails moves nothing.
  fresh(); cloud.fail.start = new Error("no capacity");
  await assert.rejects(setUp("cloud", { status: "stopped" }).move({ to: "local", backup: false }),
    (e: Ds9Error) => e.step === "move" && e.message === "could not start ds9-a to move it: no capacity. Nothing was moved.");
  assert.equal(order.includes("sbx move"), false);

  // A stopped laptop source is started though the cloud has an older copy of its name: the move chose this copy.
  fresh(); cloud.boxes = [info("cloud", "stopped", EARLIER)]; parts.transcripts = async () => []; parts.pack = async () => false;
  await setUp("local", { status: "stopped" }).move({ to: "cloud", backup: false });
  assert.deepEqual(local.calls.filter(c => c[0] === "start"), [["start", "ds9-a"]]);

  // With the backup on, the backup does the start (here a fake that starts nothing), and the mover does not.
  fresh(); parts.transcripts = async () => []; parts.pack = async () => false;
  await setUp("cloud", { status: "stopped" }).move({ to: "local" });
  assert.equal(cloud.calls.some(c => c[0] === "start"), false);
});

test("a move does not list a service run as interrupted", async () => {
  delete parts.running;
  const meta = (id: string, label?: string): string => JSON.stringify({ id, kind: "process", ...(label === undefined ? {} : { label }), argv: ["x"], cwd: "/home/agent/workspace", startedAt: "2026-11-28T10:00:00Z" });
  const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
  local.execAnswers = [
    ok([meta("s1", "ds9 service: tailnet"), meta("p2")].join("\n") + "\n"),
    ok(meta("p2")), ok("running\n"),
  ];
  const { report } = await setUp("local").move({ to: "cloud" });
  assert.deepEqual(report.interrupted, [{ run: "p2", kind: "process" }]);
});

// sbx moves the sandbox without the cloud backend, so the backend is told to forget the name's id, whatever sbx did.
test("a move tells the cloud backend to forget the name, right after sbx move, even when sbx fails", async () => {
  const forgot: string[] = [];
  for (const [where, to] of [["local", "cloud"], ["cloud", "local"]] as const) {
    fresh();
    Object.assign(cloud, { forget: (n: string) => { forgot.push(n); } });
    const { move } = setUp(where);
    await move({ to });
    assert.equal(order[order.indexOf("sbx move") + 1], "cloud.forget");
  }
  fresh(); moveAnswer = { code: 1, stderr: "no capacity" };
  Object.assign(cloud, { forget: (n: string) => { forgot.push(n); } });
  const { move } = setUp("local");
  await assert.rejects(move({ to: "cloud" }), /sbx could not move/);
  assert.deepEqual(forgot, ["ds9-a", "ds9-a", "ds9-a"]);
});
