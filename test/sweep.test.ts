import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Box } from "../src/box.ts";
import { makeDs9, type Ds9, type Layer } from "../src/core.ts";
import { Ds9Error } from "../src/errors.ts";
import { LIMITS, makeSweeper, planSweep, type SweepState } from "../src/local/sweep.ts";
import type { Template } from "../src/local/templates.ts";
import type { BoxInfo, ExecResult, Where } from "../src/types.ts";

const now = new Date("2026-11-27T12:00:00Z");
const HOUR = 3_600_000;
const at = (h: number): string => new Date(now.getTime() - h * HOUR).toISOString();
const ahead = (h: number): string => new Date(now.getTime() + h * HOUR).toISOString();

const local = (name: string, status: BoxInfo["status"], usedHoursAgo?: number, madeHoursAgo?: number): BoxInfo =>
  ({ name, where: "local", id: name, status, ...(usedHoursAgo === undefined ? {} : { lastUsedAt: at(usedHoursAgo) }), ...(madeHoursAgo === undefined ? {} : { createdAt: at(madeHoursAgo) }) });
const cloudBox = (name: string, status: BoxInfo["status"], opts: { made?: number; expires?: number } = {}): BoxInfo =>
  ({ name, where: "cloud", id: `sandboxes/${name}`, status, ...(opts.made === undefined ? {} : { createdAt: at(opts.made) }), ...(opts.expires === undefined ? {} : { expiresAt: ahead(opts.expires) }) });
const template = (where: Where, name: string, hoursAgo?: number): Template =>
  ({ where, id: `id-${name}`, name, ...(hoursAgo === undefined ? {} : { createdAt: at(hoursAgo) }) });
const state = (over: Partial<SweepState> = {}): SweepState => ({ local: [], cloud: [], activity: {}, templates: [], ...over });
const plan = (over: Partial<SweepState>) => planSweep(state(over), now);

// ---- the plan

test("an idle running local sandbox is stopped, exactly at the limit too", () => {
  const s = state({ local: [local("ds9-a-aaaaa", "running", 4)], activity: { "ds9-a-aaaaa": { running: false } } });
  assert.deepEqual(planSweep(s, now).actions, [{ kind: "stop", name: "ds9-a-aaaaa", where: "local", reason: "idle 4h (limit 4h)" }]);
});
test("hours are rounded down", () => {
  const s = state({ local: [local("ds9-a-aaaaa", "running", 4.9)], activity: { "ds9-a-aaaaa": { running: false } } });
  assert.equal(planSweep(s, now).actions[0]!.reason, "idle 4h (limit 4h)");
});
test("a recent use, a running run, a recent run, and unknown activity all keep it running", () => {
  const name = "ds9-a-aaaaa";
  assert.deepEqual(plan({ local: [local(name, "running", 3.9)], activity: { [name]: { running: false } } }), { actions: [], warnings: [] });
  assert.deepEqual(plan({ local: [local(name, "running", 5)], activity: { [name]: { running: true } } }), { actions: [], warnings: [] });
  assert.deepEqual(plan({ local: [local(name, "running", 5)], activity: { [name]: { running: false, last: at(3.9) } } }), { actions: [], warnings: [] });
  assert.deepEqual(plan({ local: [local(name, "running", 5)], activity: { [name]: { unknown: "boom" } } }),
    { actions: [], warnings: [`${name}: not stopping it: could not read its runs (boom)`] });
  // a run that last changed at the limit is not newer than it
  assert.equal(plan({ local: [local(name, "running", 5)], activity: { [name]: { running: false, last: at(4) } } }).actions.length, 1);
  // no use time at all: nothing to go on
  assert.deepEqual(plan({ local: [local(name, "running")], activity: { [name]: { running: false } } }), { actions: [], warnings: [] });
});
test("a cloud sandbox is never stopped", () => {
  const c = cloudBox("ds9-c-ccccc", "running", { made: 100, expires: 5 });
  assert.deepEqual(plan({ cloud: [c], activity: { "ds9-c-ccccc": { running: false } } }), { actions: [], warnings: [] });
});
test("a cloud sandbox with a run going and under 2 hours left is renewed", () => {
  const s = state({ cloud: [{ name: "ds9-c-ccccc", where: "cloud", id: "sandboxes/sbx_1", status: "running", expiresAt: ahead(1.5) }], activity: { "ds9-c-ccccc": { running: true } } });
  assert.deepEqual(planSweep(s, now).actions, [{ kind: "renew", name: "ds9-c-ccccc", where: "cloud", reason: "a run is going, 90m left" }]);
});
test("no run going, 2 hours or more left, a stopped sandbox, and unknown activity are not renewed", () => {
  const name = "ds9-c-ccccc";
  const none = { actions: [], warnings: [] };
  assert.deepEqual(plan({ cloud: [cloudBox(name, "running", { expires: 1 })], activity: { [name]: { running: false } } }), none);
  assert.deepEqual(plan({ cloud: [cloudBox(name, "running", { expires: 2 })], activity: { [name]: { running: true } } }), none);
  assert.deepEqual(plan({ cloud: [cloudBox(name, "stopped", { made: 1, expires: 1 })], activity: { [name]: { running: true } } }), none);
  assert.deepEqual(plan({ cloud: [cloudBox(name, "running", { expires: 1 })], activity: { [name]: { unknown: "boom" } } }),
    { actions: [], warnings: [`${name}: not renewing it: could not read its runs (boom)`] });
});
test("a sandbox stopped 72 hours is removed, 71 is kept, and a missing time is kept with a warning", () => {
  const name = "ds9-a-aaaaa";
  assert.deepEqual(plan({ local: [local(name, "stopped", 72)] }).actions, [{ kind: "remove", name, where: "local", reason: "stopped 72h (limit 72h)" }]);
  assert.equal(plan({ local: [local(name, "stopped", 73.5)] }).actions[0]!.reason, "stopped 73h (limit 72h)");
  assert.deepEqual(plan({ local: [local(name, "stopped", 71)] }), { actions: [], warnings: [] });
  assert.deepEqual(plan({ local: [local(name, "stopped")] }), { actions: [], warnings: [`${name}: stopped, but its time is missing; not removing it`] });
});
test("a stopped cloud sandbox is removed 72 hours after it was made", () => {
  const name = "ds9-c-ccccc";
  assert.deepEqual(plan({ cloud: [cloudBox(name, "stopped", { made: 72 })] }).actions, [{ kind: "remove", name, where: "cloud", reason: "stopped 72h (limit 72h)" }]);
  assert.deepEqual(plan({ cloud: [cloudBox(name, "stopped", { made: 71 })] }), { actions: [], warnings: [] });
  assert.equal(plan({ cloud: [cloudBox(name, "stopped")] }).warnings.length, 1);
});
test("only the status stopped is removable", () => {
  const s = state({ local: [local("ds9-a-aaaaa", "stopping", 200), local("ds9-b-bbbbb", "other", 200)], cloud: [cloudBox("ds9-c-ccccc", "other", { made: 200 })] });
  assert.deepEqual(planSweep(s, now), { actions: [], warnings: [] });
});
test("a running sandbox is never removed, however old", () => {
  const s = state({ local: [local("ds9-a-aaaaa", "running", 500)], cloud: [cloudBox("ds9-c-ccccc", "running", { made: 500, expires: 5 })] });
  assert.deepEqual(planSweep(s, now), { actions: [], warnings: [] });
});
test("a stopped copy of a sandbox that runs on the other side is a move source after an hour, when it is the older copy", () => {
  const name = "ds9-a-aaaaa";
  const running = cloudBox(name, "running", { made: 1, expires: 5 });
  assert.deepEqual(plan({ local: [local(name, "stopped", 1, 2)], cloud: [running] }).actions, [{ kind: "remove-source", name, where: "local", reason: "left by a move" }]);
  assert.deepEqual(plan({ local: [local(name, "stopped", 100, 101)], cloud: [running] }).actions.map(a => a.kind), ["remove-source"]);
  assert.deepEqual(plan({ local: [local(name, "stopped", 0.9, 2)], cloud: [running] }), { actions: [], warnings: [] });
  // the other way: a stopped cloud copy, a running local one
  assert.deepEqual(plan({ local: [local(name, "running", 0.5, 2)], cloud: [cloudBox(name, "stopped", { made: 3 })] }).actions,
    [{ kind: "remove-source", name, where: "cloud", reason: "left by a move" }]);
  // the other copy is not running: nothing is removed
  assert.deepEqual(plan({ local: [local(name, "stopped", 100, 100)], cloud: [cloudBox(name, "stopped", { made: 100 })] }), { actions: [], warnings: [] });
});
test("a move source is kept while the running copy is under an hour old", () => {
  const name = "ds9-a-aaaaa";
  const stopped = local(name, "stopped", 100, 101);
  assert.deepEqual(plan({ local: [stopped], cloud: [cloudBox(name, "running", { made: 0.5, expires: 5 })] }), { actions: [], warnings: [] });
  assert.deepEqual(plan({ local: [stopped], cloud: [cloudBox(name, "running", { made: 1, expires: 5 })] }).actions.map(a => a.kind), ["remove-source"]);
  assert.deepEqual(plan({ local: [local(name, "running", 0, 0.5)], cloud: [cloudBox(name, "stopped", { made: 100 })] }), { actions: [], warnings: [] });
});
// After a move to the laptop that left its cloud source running (C6, C7), the laptop arrival reads stopped as soon as it is
// idle. It is the newer copy, and is never taken for the source.
test("a stopped copy that is the newer one is kept, with a warning naming both copies", () => {
  const name = "ds9-a-aaaaa";
  const both = `Remove the one you don't want: ds9 rm ${name} --local, or ds9 rm ${name} --cloud`;
  assert.deepEqual(plan({ local: [local(name, "stopped", 2, 3)], cloud: [cloudBox(name, "running", { made: 5, expires: 5 })] }), {
    actions: [], warnings: [`${name} is on both sides, and the stopped copy on the laptop is the newer one; leaving both. ${both}`],
  });
  assert.deepEqual(plan({ local: [local(name, "running", 0.5, 5)], cloud: [cloudBox(name, "stopped", { made: 3 })] }), {
    actions: [], warnings: [`${name} is on both sides, and the stopped copy in the cloud is the newer one; leaving both. ${both}`],
  });
  // copies made at the same time: neither is older
  assert.deepEqual(plan({ local: [local(name, "stopped", 2, 3)], cloud: [cloudBox(name, "running", { made: 3, expires: 5 })] }).actions, []);
});
test("a stopped copy is kept, with a warning, when either copy has no creation time", () => {
  const name = "ds9-a-aaaaa";
  const cantTell = `${name} is on both sides, and ds9 can't tell which copy is newer; leaving both. Remove the one you don't want: ds9 rm ${name} --local, or ds9 rm ${name} --cloud`;
  assert.deepEqual(plan({ local: [local(name, "stopped", 2)], cloud: [cloudBox(name, "running", { made: 1, expires: 5 })] }), { actions: [], warnings: [cantTell] });
  assert.deepEqual(plan({ local: [local(name, "stopped", 100, 101)], cloud: [cloudBox(name, "running", { expires: 5 })] }), { actions: [], warnings: [cantTell] });
});
test("the same name running on both sides is left alone with a warning", () => {
  const name = "ds9-a-aaaaa";
  assert.deepEqual(plan({ local: [local(name, "running", 1)], cloud: [cloudBox(name, "running", { expires: 5 })] }),
    { actions: [], warnings: [`${name} is running on both sides; leaving both`] });
  // not even an idle copy or one near its limit is touched
  assert.deepEqual(plan({ local: [local(name, "running", 9)], cloud: [cloudBox(name, "running", { expires: 1 })], activity: { [name]: { running: true } } }).actions, []);
  assert.deepEqual(plan({ local: [local(name, "running", 9)], cloud: [cloudBox(name, "running", { expires: 1 })], activity: { [name]: { running: false } } }).actions, []);
});
test("a moved template with no sandbox is removed after an hour; one in use, a young one and an undated one are kept", () => {
  const t = template("local", "moved-ds9-a-aaaaa-93e532cc", 2);
  assert.deepEqual(plan({ templates: [t] }).actions, [{ kind: "remove-template", name: t.name, where: "local", reason: "left by a move" }]);
  assert.deepEqual(plan({ templates: [template("local", t.name, 1)] }).actions.length, 1);
  assert.deepEqual(plan({ templates: [template("local", t.name, 0.9)] }), { actions: [], warnings: [] });
  assert.deepEqual(plan({ templates: [template("local", t.name)] }), { actions: [], warnings: [] });
  // a sandbox of its name on its side, in any state, keeps it
  assert.deepEqual(plan({ local: [local("ds9-a-aaaaa", "stopped", 0.5)], templates: [t] }), { actions: [], warnings: [] });
  // on the other side the sandbox does not count
  assert.equal(plan({ cloud: [cloudBox("ds9-a-aaaaa", "running", { expires: 5 })], templates: [t] }).actions.length, 1);
  assert.deepEqual(plan({ templates: [template("cloud", t.name, 2)] }).actions.map(a => [a.name, a.where]), [[t.name, "cloud"]]);
});
test("every ds9- name is swept, and names that are not ds9's get no action", () => {
  const s = state({
    local: [local("ds9-fix-auth", "stopped", 500), local("other-thing", "stopped", 500)],
    templates: [template("local", "moved-other-thing-93e532cc", 5)],
  });
  assert.deepEqual(planSweep(s, now).actions.map(a => [a.kind, a.name]), [["remove", "ds9-fix-auth"]]);
});
test("the order is renewals, stops, removes, sources, templates", () => {
  const s = state({
    local: [local("ds9-e-eeeee", "stopped", 2, 4), local("ds9-d-ddddd", "stopped", 100), local("ds9-b-bbbbb", "running", 5)],
    cloud: [cloudBox("ds9-e-eeeee", "running", { made: 3, expires: 5 }), cloudBox("ds9-a-aaaaa", "running", { expires: 1 })],
    activity: { "ds9-a-aaaaa": { running: true }, "ds9-b-bbbbb": { running: false } },
    templates: [template("local", "moved-ds9-f-fffff-1a2b", 3)],
  });
  assert.deepEqual(planSweep(s, now).actions.map(a => [a.kind, a.name]), [
    ["renew", "ds9-a-aaaaa"], ["stop", "ds9-b-bbbbb"], ["remove", "ds9-d-ddddd"], ["remove-source", "ds9-e-eeeee"], ["remove-template", "moved-ds9-f-fffff-1a2b"],
  ]);
});
test("with no cloud set up the plan is local only and says so", () => {
  const s = state({ cloud: undefined, local: [local("ds9-a-aaaaa", "stopped", 100)], templates: [template("cloud", "moved-ds9-b-bbbbb-1a2b", 5), template("local", "moved-ds9-b-bbbbb-1a2b", 5)] });
  assert.deepEqual(planSweep(s, now), {
    actions: [{ kind: "remove", name: "ds9-a-aaaaa", where: "local", reason: "stopped 100h (limit 72h)" }, { kind: "remove-template", name: "moved-ds9-b-bbbbb-1a2b", where: "local", reason: "left by a move" }],
    warnings: ["the cloud isn't set up, so cloud sandboxes and templates were not swept"],
  });
});
test("the limits are the brief's", () => {
  assert.deepEqual(LIMITS, { idleStopHours: 4, stoppedMaxAgeHours: 72, leftoverMinAgeHours: 1, renewUnderHours: 2, renewToHours: 8 });
});

// ---- the sweeper, over a double of the library

const NAME = "ds9-a-aaaaa";
let base: string;
let home: string;
let lock: string;
let w: World;
beforeEach(() => { base = home = mkdtempSync(join(tmpdir(), "ds9-sweep-")); lock = join(home, "sweep.lock"); w = new World(); });
afterEach(() => rmSync(base, { recursive: true, force: true }));

class World {
  local: BoxInfo[] = [];
  cloud: BoxInfo[] | undefined = [];
  cloudListError: Error | undefined;
  templates: Record<Where, Template[]> = { local: [], cloud: [] };
  templateListError: Error | undefined;
  activity: Record<string, string | Error | { exitCode: number; stderr: string }> = {};   // by name: what the activity script prints
  removeFails: Record<string, Error> = {};
  removeWarnings: Record<string, string[]> = {};
  renewFails: Record<string, Error> = {};
  calls: string[] = [];
  execed: [string, string[], { cwd?: string } | undefined][] = [];
  layers: Record<string, Layer> = {};
  afterPlan: (() => void) | undefined;
  duringList: (() => void) | undefined;

  private side(where: Where): BoxInfo[] {
    if (where === "local") return this.local;
    if (this.cloud === undefined) throw new Ds9Error("list", "the cloud isn't set up: give createDs9 a Docker username and token");
    if (this.cloudListError !== undefined) throw this.cloudListError;
    return this.cloud;
  }

  ds9: Ds9 = {
    layers: undefined as never,
    list: async (o?: { where?: Where }) => { this.duringList?.(); return { boxes: this.side(o!.where!).map(b => ({ ...b })), warnings: [] }; },
    get: async (name: string, where?: Where) => {
      const info = this.side(where!).find(b => b.name === name);
      if (info === undefined) throw new Ds9Error("get", `no ${where} sandbox named ${name}`);
      return this.box({ ...info });
    },
  } as unknown as Ds9;

  constructor() { Object.defineProperty(this.ds9, "layers", { get: () => this.layers }); }

  private box(info: BoxInfo): Box {
    const set = (status: BoxInfo["status"]): void => { for (const b of this.side(info.where)) if (b.name === info.name) b.status = status; };
    return {
      info,
      exec: async (argv: string[], opts?: { cwd?: string }): Promise<ExecResult> => {
        this.execed.push([info.name, argv, opts]);
        const a = this.activity[info.name] ?? "no\n";
        if (a instanceof Error) throw a;
        if (typeof a === "object") return { exitCode: a.exitCode, stdout: "", stderr: a.stderr };
        return { exitCode: 0, stdout: a, stderr: "" };
      },
      stop: async () => { this.calls.push(`stop ${info.name}`); set("stopped"); },
      renew: async (ttl: string) => {
        this.calls.push(`renew ${info.name} ${ttl}`);
        const err = this.renewFails[info.name]; if (err !== undefined) throw err;
      },
      remove: async (opts?: { force?: boolean }) => {
        this.calls.push(`remove ${info.name} ${info.where}${opts?.force === true ? " force" : ""}`);
        const err = this.removeFails[info.name]; if (err !== undefined) throw err;
        const side = this.side(info.where); side.splice(side.findIndex(b => b.name === info.name), 1);
        const warnings = this.removeWarnings[info.name];
        return { name: info.name, removed: true, backedUp: [], skipped: [], ...(warnings === undefined ? {} : { warnings }) };
      },
    } as unknown as Box;
  }

  runner = async (argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
    const where: Where = argv[1] === "--cloud" ? "cloud" : "local";
    const words = argv.filter(a => a !== "--cloud");
    if (words[1] === "template" && words[2] === "ls") {
      this.calls.push(`templates ${where}`);
      if (where === "local") this.afterPlan?.();
      if (this.templateListError !== undefined && where === "local") return { code: 1, stdout: "", stderr: this.templateListError.message };
      const rows = this.templates[where].map(t => where === "local" ? { id: "x", repository: t.name, tag: "latest", created_at: t.createdAt } : { id: t.id, name: t.name, created_at: t.createdAt });
      return { code: 0, stdout: JSON.stringify(rows), stderr: "" };
    }
    if (words[1] === "template" && words[2] === "rm") { this.calls.push(`template rm ${where} ${words.at(-1)}`); return { code: 0, stdout: "", stderr: "" }; }
    throw new Error(`unexpected command: ${argv.join(" ")}`);
  };
}

const sweeper = (extra: { pid?: number; alive?: (pid: number) => boolean } = {}) => makeSweeper({ ds9: w.ds9, runner: w.runner, home, now: () => now, ...extra });
const stripped = (r: { actions: object[] }): object[] => r.actions.map(a => { const { done: _d, error: _e, ...rest } = a as Record<string, unknown>; return rest; });
const calls = (...prefixes: string[]): string[] => w.calls.filter(c => prefixes.some(p => c.startsWith(p)));

test("a dry run takes no lock, changes nothing, and returns the same plan a real run acts on", async () => {
  home = join(home, "not-made-yet");
  w.local = [local(NAME, "running", 5), local("ds9-b-bbbbb", "stopped", 100)];
  const dry = await sweeper()({ dryRun: true });
  assert.deepEqual(dry.actions, [
    { kind: "stop", name: NAME, where: "local", reason: "idle 5h (limit 4h)" },
    { kind: "remove", name: "ds9-b-bbbbb", where: "local", reason: "stopped 100h (limit 72h)" },
  ]);
  assert.deepEqual(dry.warnings, []);
  assert.equal(existsSync(home), false);
  assert.deepEqual(calls("stop", "remove", "renew", "template rm"), []);
  const real = await sweeper()();
  assert.deepEqual(stripped(real), dry.actions);
  assert.deepEqual(real.actions.map(a => a.done), [true, true]);
  assert.deepEqual(calls("stop", "remove"), [`stop ${NAME}`, "remove ds9-b-bbbbb local"]);
});
test("a real run takes the lock, and a held lock means no action", async () => {
  w.local = [local(NAME, "stopped", 100)];
  w.duringList = () => assert.equal(readFileSync(lock, "utf8"), "4242");
  await sweeper({ pid: 4242 })();
  assert.equal(existsSync(lock), false);
  w.duringList = undefined; w.calls = [];
  w.local = [local(NAME, "stopped", 100)];
  writeFileSync(lock, "777");
  assert.deepEqual(await sweeper({ pid: 4242, alive: p => p === 777 })(), { actions: [], warnings: ["another sweep is running"], locked: true });
  assert.deepEqual(w.calls, []);
  assert.equal(readFileSync(lock, "utf8"), "777");
});
test("the lock's folder is made when it is missing", async () => {
  home = join(home, "a", "b");
  await sweeper()();
  assert.equal(existsSync(home), true);
  assert.equal(existsSync(join(home, "sweep.lock")), false);
});
test("a lock left by a dead process is replaced, and the lock is removed after a failure", async () => {
  w.local = [local(NAME, "stopped", 100)];
  writeFileSync(lock, "888");
  w.duringList = () => assert.equal(readFileSync(lock, "utf8"), "4242");
  const r = await sweeper({ pid: 4242, alive: () => false })();
  assert.deepEqual(r.actions.map(a => a.done), [true]);
  assert.equal(existsSync(lock), false);
  w.cloudListError = new Error("401");
  await assert.rejects(sweeper({ pid: 4242, alive: () => false })(), (e: Ds9Error) => e.step === "sweep");
  assert.equal(existsSync(lock), false);
});
test("a cloud that can't be listed stops the sweep before any action", async () => {
  w.local = [local(NAME, "stopped", 100)];
  w.cloudListError = new Error("401");
  await assert.rejects(sweeper()(), (e: Ds9Error) => e.step === "sweep" && e.message === "can't list cloud sandboxes (401), so nothing was swept");
  await assert.rejects(sweeper()({ dryRun: true }), (e: Ds9Error) => e.step === "sweep");
  assert.deepEqual(calls("stop", "remove"), []);
});
test("with no cloud set up the sweep is local only, and says so", async () => {
  w.cloud = undefined;
  w.local = [local(NAME, "stopped", 100)];
  const r = await sweeper()();
  assert.deepEqual(r.warnings, ["the cloud isn't set up, so cloud sandboxes and templates were not swept"]);
  assert.deepEqual(r.actions.map(a => a.done), [true]);
  assert.deepEqual(calls("templates"), ["templates local"]);
});
test("removal goes through the backup, and a failed backup skips only that sandbox", async () => {
  w.local = [local("ds9-a-aaaaa", "stopped", 100), local("ds9-b-bbbbb", "stopped", 100), local("ds9-s-sssss", "stopped", 5, 6)];
  w.cloud = [cloudBox("ds9-s-sssss", "running", { made: 3, expires: 5 })];
  w.removeFails["ds9-a-aaaaa"] = new Ds9Error("backup", "ds9-a-aaaaa has unsaved work in /w and it could not be pushed");
  const r = await sweeper()();
  assert.deepEqual(r.actions.map(a => [a.kind, a.name, a.done, a.error]), [
    ["remove", "ds9-a-aaaaa", false, "ds9-a-aaaaa has unsaved work in /w and it could not be pushed"],
    ["remove", "ds9-b-bbbbb", true, undefined],
    ["remove-source", "ds9-s-sssss", true, undefined],
  ]);
  assert.deepEqual(calls("remove"), ["remove ds9-a-aaaaa local", "remove ds9-b-bbbbb local", "remove ds9-s-sssss local force"]);
  assert.equal("error" in r.actions[1]!, false);
});
test("a removal's warnings are in the sweep's warnings", async () => {
  w.local = [local("ds9-a-aaaaa", "stopped", 100), local("ds9-s-sssss", "stopped", 5, 6)];
  w.cloud = [cloudBox("ds9-s-sssss", "running", { made: 3, expires: 5 })];
  w.removeWarnings["ds9-a-aaaaa"] = ["couldn't unlink ds9-a-aaaaa from T3 (busy). Unlink it: t3 environment unlink e1"];
  w.removeWarnings["ds9-s-sssss"] = ["the x layer failed after ds9-s-sssss was removed: broke"];
  const r = await sweeper()();
  assert.deepEqual(r.actions.map(a => [a.kind, a.done]), [["remove", true], ["remove-source", true]]);
  assert.deepEqual(r.warnings, [
    "ds9-a-aaaaa: couldn't unlink ds9-a-aaaaa from T3 (busy). Unlink it: t3 environment unlink e1",
    "ds9-s-sssss: the x layer failed after ds9-s-sssss was removed: broke",
  ]);
});
test("a sandbox that started again between the plan and the action is not stopped or removed", async () => {
  w.local = [local("ds9-a-aaaaa", "stopped", 100), local("ds9-b-bbbbb", "running", 5), local("ds9-c-ccccc", "stopped", 100)];
  w.afterPlan = () => {
    w.local.find(b => b.name === "ds9-a-aaaaa")!.status = "running";
    w.local.find(b => b.name === "ds9-b-bbbbb")!.status = "stopped";
    w.local.splice(w.local.findIndex(b => b.name === "ds9-c-ccccc"), 1);
  };
  const r = await sweeper()();
  assert.deepEqual(r.actions.map(a => [a.kind, a.name, a.done]), [["stop", "ds9-b-bbbbb", false], ["remove", "ds9-a-aaaaa", false], ["remove", "ds9-c-ccccc", false]]);
  assert.match(r.actions[0]!.error!, /ds9-b-bbbbb is now stopped, not running/);
  assert.match(r.actions[1]!.error!, /ds9-a-aaaaa is now running, not stopped/);
  assert.match(r.actions[2]!.error!, /ds9-c-ccccc is gone/);
  assert.deepEqual(calls("stop", "remove"), []);
});
test("a move source is kept when the running copy stopped or was removed between the plan and the action", async () => {
  w.local = [local("ds9-s-sssss", "stopped", 5, 6), local("ds9-t-ttttt", "stopped", 5, 6), local("ds9-u-uuuuu", "stopped", 5, 6), local("ds9-z-zzzzz", "stopped", 100)];
  w.cloud = [cloudBox("ds9-s-sssss", "running", { made: 3, expires: 5 }), cloudBox("ds9-t-ttttt", "running", { made: 3, expires: 5 }), cloudBox("ds9-u-uuuuu", "running", { made: 3, expires: 5 })];
  w.afterPlan = () => {
    w.cloud!.find(b => b.name === "ds9-s-sssss")!.status = "stopped";
    w.cloud!.splice(w.cloud!.findIndex(b => b.name === "ds9-t-ttttt"), 1);
  };
  const r = await sweeper()();
  assert.deepEqual(r.actions.map(a => [a.kind, a.name, a.done]), [["remove", "ds9-z-zzzzz", true], ["remove-source", "ds9-s-sssss", false], ["remove-source", "ds9-t-ttttt", false], ["remove-source", "ds9-u-uuuuu", true]]);
  assert.equal(r.actions[1]!.error, "ds9-s-sssss is no longer running in the cloud");
  assert.equal(r.actions[2]!.error, "ds9-t-ttttt is no longer running in the cloud");
  assert.deepEqual(calls("remove"), ["remove ds9-z-zzzzz local", "remove ds9-u-uuuuu local force"]);
});
test("a move source is kept when, listed again before the removal, it is no longer the older copy", async () => {
  w.local = [local("ds9-s-sssss", "stopped", 5, 6), local("ds9-t-ttttt", "stopped", 5, 6)];
  w.cloud = [cloudBox("ds9-s-sssss", "running", { made: 3, expires: 5 }), cloudBox("ds9-t-ttttt", "running", { made: 3, expires: 5 })];
  w.afterPlan = () => {
    w.cloud!.find(b => b.name === "ds9-s-sssss")!.createdAt = at(7);
    delete w.local.find(b => b.name === "ds9-t-ttttt")!.createdAt;
  };
  const r = await sweeper()();
  assert.deepEqual(r.actions.map(a => [a.kind, a.name, a.done, a.error]), [
    ["remove-source", "ds9-s-sssss", false, "ds9-s-sssss on the laptop is no longer the older copy"],
    ["remove-source", "ds9-t-ttttt", false, "ds9-t-ttttt on the laptop is no longer the older copy"],
  ]);
  assert.deepEqual(calls("remove"), []);
});
test("an activity read that exits non-zero is unknown, not no runs", async () => {
  w.local = [local(NAME, "running", 5)];
  w.cloud = [cloudBox("ds9-c-ccccc", "running", { made: 9, expires: 1 })];
  w.activity[NAME] = { exitCode: 124, stderr: "timed out" }; w.activity["ds9-c-ccccc"] = { exitCode: 1, stderr: "no sh" };
  const r = await sweeper()();
  assert.deepEqual(r.actions, []);
  assert.equal(r.warnings.length, 2);
  assert.match(r.warnings[0]!, new RegExp(`^${NAME}: not stopping it: could not read its runs \\(.*timed out.*\\)$`));
  assert.match(r.warnings[1]!, /^ds9-c-ccccc: not renewing it: could not read its runs/);
  assert.deepEqual(calls("stop", "renew"), []);
});
test("a template is kept when a sandbox of its name has appeared", async () => {
  w.templates.local = [template("local", "moved-ds9-a-aaaaa-93e532cc", 5)];
  w.afterPlan = () => { w.local.push(local(NAME, "running", 0)); };
  const r = await sweeper()();
  assert.deepEqual(r.actions.map(a => [a.kind, a.done]), [["remove-template", false]]);
  assert.match(r.actions[0]!.error!, /ds9-a-aaaaa/);
  assert.deepEqual(calls("template rm"), []);
});
test("a moved template is removed by its id on its own side", async () => {
  w.templates.local = [template("local", "moved-ds9-a-aaaaa-93e532cc", 5)];
  w.templates.cloud = [template("cloud", "moved-ds9-b-bbbbb-1a2b", 5)];
  const r = await sweeper()();
  assert.deepEqual(r.actions.map(a => [a.kind, a.where, a.done]), [["remove-template", "local", true], ["remove-template", "cloud", true]]);
  assert.deepEqual(calls("template rm"), ["template rm local moved-ds9-a-aaaaa-93e532cc:latest", "template rm cloud id-moved-ds9-b-bbbbb-1a2b"]);
});
test("a template listing that fails is a warning, and that side has no template actions", async () => {
  w.templateListError = new Error("sbx is busy");
  w.templates.cloud = [template("cloud", "moved-ds9-b-bbbbb-1a2b", 5)];
  const r = await sweeper()();
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0]!, /^could not list local templates \(.*sbx is busy.*\); move templates there were not swept$/);
  assert.deepEqual(r.actions.map(a => [a.kind, a.where]), [["remove-template", "cloud"]]);
});
test("activity is read only for sandboxes past the limit", async () => {
  w.local = [local("ds9-new-aaaaa", "running", 1), local("ds9-old-bbbbb", "running", 5), local("ds9-gone-ccccc", "stopped", 5), local("ds9-none-ddddd", "running")];
  w.cloud = [cloudBox("ds9-far-eeeee", "running", { expires: 5 }), cloudBox("ds9-near-fffff", "running", { expires: 1 }), cloudBox("ds9-off-ggggg", "stopped", { made: 1, expires: 1 })];
  await sweeper()({ dryRun: true });
  assert.deepEqual(w.execed.map(e => e[0]).sort(), ["ds9-near-fffff", "ds9-old-bbbbb"]);
  assert.ok(w.execed.every(([, argv, opts]) => argv[0] === "sh" && opts?.cwd === "/"));
});
test("an activity read that fails keeps that sandbox and the sweep goes on", async () => {
  w.local = [local(NAME, "running", 5), local("ds9-b-bbbbb", "stopped", 100)];
  w.activity[NAME] = new Error("boom");
  const r = await sweeper()();
  assert.deepEqual(r.warnings, [`${NAME}: not stopping it: could not read its runs (boom)`]);
  assert.deepEqual(r.actions.map(a => [a.kind, a.done]), [["remove", true]]);
});
test("the activity read says whether a run is going and when one last changed", async () => {
  w.local = [local(NAME, "running", 9), local("ds9-b-bbbbb", "running", 9), local("ds9-c-ccccc", "running", 9)];
  w.activity[NAME] = "yes\n";
  w.activity["ds9-b-bbbbb"] = `no\n${Math.floor(now.getTime() / 1000) - 3600}\n`;
  w.activity["ds9-c-ccccc"] = "no\n";
  const r = await sweeper()({ dryRun: true });
  assert.deepEqual(r.actions.map(a => a.name), ["ds9-c-ccccc"]);
});
test("a renewal asks for 8 hours, and a refused one fails alone", async () => {
  w.cloud = [cloudBox("ds9-c-ccccc", "running", { expires: 1.5 }), cloudBox("ds9-d-ddddd", "running", { expires: 1 })];
  w.activity["ds9-c-ccccc"] = "yes\n"; w.activity["ds9-d-ddddd"] = "yes\n";
  w.renewFails["ds9-c-ccccc"] = new Ds9Error("renew", "the limit can't be more than 24 hours from now");
  const r = await sweeper()();
  assert.deepEqual(r.actions.map(a => [a.kind, a.name, a.done, a.error]), [
    ["renew", "ds9-c-ccccc", false, "the limit can't be more than 24 hours from now"],
    ["renew", "ds9-d-ddddd", true, undefined],
  ]);
  assert.deepEqual(calls("renew"), ["renew ds9-c-ccccc 8h", "renew ds9-d-ddddd 8h"]);
});
test("a library without a laptop has no sweep", async () => {
  await assert.rejects(makeDs9({}).sweep(), (e: Ds9Error) => e.step === "sweep" && e.message === "a sweep runs on a laptop with sbx");
});

// ---- layers

test("a layer's activity keeps an idle-looking sandbox running", async () => {
  w.local = [local(NAME, "running", 5)];
  w.layers = { t3: { activity: async () => ({ running: true }) } };
  assert.deepEqual((await sweeper()()).actions, []);
  assert.deepEqual(calls("stop"), []);
});
test("a layer's last activity counts toward idle", async () => {
  w.local = [local(NAME, "running", 5)];
  w.layers = { t3: { activity: async () => ({ running: false, last: at(1) }) } };
  assert.deepEqual((await sweeper()()).actions, []);
  w.layers = { t3: { activity: async () => ({ running: false, last: at(6) }) } };
  assert.deepEqual((await sweeper()()).actions.map(a => a.kind), ["stop"]);
  w.layers = { t3: { activity: async () => undefined } };
  w.local = [local(NAME, "running", 5)];
  assert.deepEqual((await sweeper()()).actions.map(a => a.kind), ["stop"]);
});
test("a layer whose activity throws makes it unknown", async () => {
  w.local = [local(NAME, "running", 5)];
  w.layers = { t3: { activity: async () => { throw new Error("t3 is down"); } } };
  const r = await sweeper()();
  assert.deepEqual(r.actions, []);
  assert.deepEqual(r.warnings, [`${NAME}: not stopping it: could not read its runs (the t3 layer: t3 is down)`]);
  assert.deepEqual(calls("stop"), []);
});
test("upkeep runs for running sandboxes the sweep left alone", async () => {
  const other = "ds9-b-bbbbb";
  w.local = [local(NAME, "running", 5), local(other, "running", 0.5), local("ds9-c-ccccc", "stopped", 1), local("not-ours", "running", 0.5)];
  const seen: string[] = [];
  w.layers = { t3: {
    activity: async () => undefined,
    upkeep: async (box, o) => { seen.push(`${box.info.name} ${o.dryRun} ${o.now.toISOString()}`); return ["restarted the app"]; },
  } };
  const r = await sweeper()();
  assert.deepEqual(seen, [`${other} false ${now.toISOString()}`]);
  assert.deepEqual(r.actions, [
    { kind: "stop", name: NAME, where: "local", reason: "idle 5h (limit 4h)", done: true },
    { kind: "upkeep", name: other, where: "local", reason: "restarted the app", done: true },
  ]);
});
test("a dry run asks what upkeep would do", async () => {
  w.local = [local(NAME, "running", 0.5)];
  const seen: boolean[] = [];
  w.layers = { t3: { upkeep: async (_b, o) => { seen.push(o.dryRun); return ["would restart the app"]; } } };
  const r = await sweeper()({ dryRun: true });
  assert.deepEqual(seen, [true]);
  assert.deepEqual(r.actions, [{ kind: "upkeep", name: NAME, where: "local", reason: "would restart the app" }]);
});
test("an upkeep that throws is a warning", async () => {
  w.local = [local(NAME, "running", 0.5), local("ds9-b-bbbbb", "running", 0.5)];
  const seen: string[] = [];
  w.layers = { t3: { upkeep: async b => { seen.push(b.info.name); if (b.info.name === NAME) throw new Error("no t3"); return ["ok"]; } } };
  const r = await sweeper()();
  assert.deepEqual(seen, [NAME, "ds9-b-bbbbb"]);
  assert.deepEqual(r.actions.map(a => [a.kind, a.name]), [["upkeep", "ds9-b-bbbbb"]]);
  assert.deepEqual(r.warnings, [`${NAME}: the t3 layer's upkeep failed: no t3`]);
});

test("what an upkeep found and left is a warning beside its actions", async () => {
  w.local = [local(NAME, "running", 0.5)];
  w.layers = { t3: { upkeep: async (_b, o) => { o.warn?.("the T3 server runs without the Claude token"); return ["renewed"]; } } };
  const r = await sweeper()();
  assert.deepEqual(r.actions.map(a => a.reason), ["renewed"]);
  assert.deepEqual(r.warnings, [`${NAME}: the T3 server runs without the Claude token`]);
});

test("a service run is not activity: with nothing else going, an idle sandbox is stopped", () => {
  // The sweep reads the sandbox's runs without its service runs, so only a service run going reads as no run and no last time.
  const s = state({ local: [local("ds9-a-aaaaa", "running", 5)], activity: { "ds9-a-aaaaa": { running: false } } });
  assert.deepEqual(planSweep(s, now).actions, [{ kind: "stop", name: "ds9-a-aaaaa", where: "local", reason: "idle 5h (limit 4h)" }]);
});

// The tailnet deny on laptop sandboxes that lack it: one check for all of them.
type CloseTailnet = (names: string[], opts: { dryRun: boolean }) => Promise<{ closed: string[]; failed: [string, string][] }>;
const closing = (fn: CloseTailnet) => makeSweeper({ ds9: w.ds9, runner: w.runner, home, now: () => now, closeTailnet: fn });

test("the sweep closes the tailnet to every laptop sandbox of DS9's that lacks the deny, with one check", async () => {
  w.local = [local(NAME, "running", 0.5), local("ds9-b-bbbbb", "stopped", 1), local("other-c", "running", 0.5)];
  w.cloud = [cloudBox("ds9-d-ddddd", "running", { made: 1, expires: 5 })];
  const seen: [string[], boolean][] = [];
  const r = await closing(async (names, o) => { seen.push([names, o.dryRun]); return { closed: ["ds9-b-bbbbb"], failed: [] }; })();
  assert.deepEqual(seen, [[[NAME, "ds9-b-bbbbb"], false]]);
  assert.deepEqual(r.actions, [{ kind: "upkeep", name: "ds9-b-bbbbb", where: "local", reason: "closed the tailnet to it through Docker's proxy", done: true }]);
  assert.deepEqual(r.warnings, []);
});
test("a dry sweep only says which laptop sandboxes the tailnet is open to", async () => {
  w.local = [local(NAME, "running", 0.5)];
  const seen: boolean[] = [];
  const r = await closing(async (names, o) => { seen.push(o.dryRun); return { closed: names, failed: [] }; })({ dryRun: true });
  assert.deepEqual(seen, [true]);
  assert.deepEqual(r.actions, [{ kind: "upkeep", name: NAME, where: "local", reason: "the tailnet is open to it through Docker's proxy" }]);
});
test("a deny that fails, or rules that can't be read, are warnings and the sweep goes on", async () => {
  w.local = [local(NAME, "running", 0.5), local("ds9-b-bbbbb", "stopped", 100)];
  let r = await closing(async () => ({ closed: [], failed: [[NAME, "sbx: 500"]] }))();
  assert.deepEqual(r.warnings, [`${NAME}: could not close the tailnet to it: sbx: 500`]);
  assert.deepEqual(r.actions.map(a => [a.kind, a.name, a.done]), [["remove", "ds9-b-bbbbb", true]]);
  w.local = [local(NAME, "running", 0.5)];
  r = await closing(async () => { throw new Error("daemon down"); })();
  assert.deepEqual(r.warnings, ["could not read the laptop's network rules (daemon down), so the tailnet deny was not checked"]);
});
test("with no laptop sandboxes the tailnet check is not run", async () => {
  let ran = false;
  await closing(async () => { ran = true; return { closed: [], failed: [] }; })();
  assert.equal(ran, false);
});
