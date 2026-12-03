// The sweep: renew cloud sandboxes that are working, stop local ones that are idle, and remove finished ones and
// what a move leaves behind. `planSweep` decides and does nothing; `makeSweeper` reads the state, takes a lock and acts.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Ds9 } from "../core.ts";
import { Ds9Error } from "../errors.ts";
import type { Runner } from "../proc.ts";
import { activity, RUNS } from "../runs.ts";
import type { BoxInfo, SweepAction, Where } from "../types.ts";
import { movedTemplates, removeTemplate, sandboxOf, type Template } from "./templates.ts";

export const LIMITS = { idleStopHours: 4, stoppedMaxAgeHours: 72, leftoverMinAgeHours: 1, renewUnderHours: 2, renewToHours: 8 };

type Activity = { running: boolean; last?: string } | { unknown: string };
export interface SweepState {
  local: BoxInfo[]; cloud: BoxInfo[] | undefined;                        // cloud undefined: the cloud isn't set up
  activity: Record<string, Activity>;   // by name: for local running sandboxes idle past the limit by sbx's clock, and for cloud running sandboxes under 2 hours from their time limit
  templates: Template[];
}

const HOUR = 3_600_000;
const MINUTE = 60_000;
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const inScope = (name: string): boolean => name.startsWith("ds9-");
const hours = (ms: number): number => Math.floor(ms / HOUR);
const other = (where: Where): Where => (where === "local" ? "cloud" : "local");

// How long ago a time was, or undefined when there is none.
function since(time: string | undefined, now: Date): number | undefined {
  const t = time === undefined ? NaN : Date.parse(time);
  return Number.isNaN(t) ? undefined : now.getTime() - t;
}
const at = (where: Where): string => (where === "cloud" ? "in the cloud" : "on the laptop");
// True when a was made before b. A copy that arrives by a move is made then, so of two copies the older one is the source.
// Undefined when either time is missing.
function olderThan(a: BoxInfo, b: BoxInfo): boolean | undefined {
  const [x, y] = [a.createdAt, b.createdAt].map(t => (t === undefined ? NaN : Date.parse(t)));
  return Number.isNaN(x!) || Number.isNaN(y!) ? undefined : x! < y!;
}
// A stopped sandbox has the one clock its side gives: sbx's last use on the laptop, the creation time in the cloud.
const stoppedClock = (b: BoxInfo): string | undefined => (b.where === "local" ? b.lastUsedAt : b.createdAt);

// Which running sandboxes need their runs read before the plan can say anything about them.
function idleLocal(b: BoxInfo, now: Date, limits: typeof LIMITS): boolean {
  const used = since(b.lastUsedAt, now);
  return b.where === "local" && b.status === "running" && used !== undefined && used >= limits.idleStopHours * HOUR;
}
function nearLimit(b: BoxInfo, now: Date, limits: typeof LIMITS): boolean {
  const left = since(b.expiresAt, now);
  return b.where === "cloud" && b.status === "running" && left !== undefined && -left < limits.renewUnderHours * HOUR;
}

export function planSweep(state: SweepState, now: Date, limits: typeof LIMITS = LIMITS): { actions: SweepAction[]; warnings: string[] } {
  const warnings: string[] = [];
  if (state.cloud === undefined) warnings.push("the cloud isn't set up, so cloud sandboxes and templates were not swept");
  const sides: Record<Where, BoxInfo[]> = { local: state.local, cloud: state.cloud ?? [] };
  const renews: SweepAction[] = [];
  const stops: SweepAction[] = [];
  const removes: SweepAction[] = [];
  const sources: SweepAction[] = [];
  const leftovers: SweepAction[] = [];

  for (const where of ["local", "cloud"] as const) {
    for (const b of sides[where].filter(x => inScope(x.name))) {
      const twin = sides[other(where)].find(x => x.name === b.name);
      if (b.status === "running" && twin?.status === "running") {
        if (where === "local") warnings.push(`${b.name} is running on both sides; leaving both`);
        continue;
      }
      const seen = state.activity[b.name];
      if (nearLimit(b, now, limits) && seen !== undefined) {
        if ("unknown" in seen) warnings.push(`${b.name}: not renewing it: could not read its runs (${seen.unknown})`);
        else if (seen.running) {
          const left = -since(b.expiresAt, now)!;
          renews.push({ kind: "renew", name: b.name, where, reason: `a run is going, ${Math.max(0, Math.floor(left / MINUTE))}m left` });
        }
      } else if (idleLocal(b, now, limits) && seen !== undefined) {
        if ("unknown" in seen) warnings.push(`${b.name}: not stopping it: could not read its runs (${seen.unknown})`);
        else {
          const lastRun = since(seen.last, now);
          if (!seen.running && (lastRun === undefined || lastRun >= limits.idleStopHours * HOUR)) {
            stops.push({ kind: "stop", name: b.name, where, reason: `idle ${hours(since(b.lastUsedAt, now)!)}h (limit ${limits.idleStopHours}h)` });
          }
        }
      } else if (b.status === "stopped") {
        const age = since(stoppedClock(b), now);
        if (twin === undefined) {
          if (age === undefined) warnings.push(`${b.name}: stopped, but its time is missing; not removing it`);
          else if (age >= limits.stoppedMaxAgeHours * HOUR) {
            removes.push({ kind: "remove", name: b.name, where, reason: `stopped ${hours(age)}h (limit ${limits.stoppedMaxAgeHours}h)` });
          }
        } else if (twin.status === "running" && age !== undefined && age >= limits.leftoverMinAgeHours * HOUR && (since(twin.createdAt, now) ?? Infinity) >= limits.leftoverMinAgeHours * HOUR) {
          // the running copy is itself an hour old: a move still going has a young one. Only the older copy is a move's source:
          // a laptop copy reads stopped whenever it is idle, so the stopped one may be the arrival.
          const older = olderThan(b, twin);
          const both = `Remove the one you don't want: ds9 rm ${b.name} --local, or ds9 rm ${b.name} --cloud`;
          if (older === true) sources.push({ kind: "remove-source", name: b.name, where, reason: "left by a move" });
          else if (older === false) warnings.push(`${b.name} is on both sides, and the stopped copy ${at(where)} is the newer one; leaving both. ${both}`);
          else warnings.push(`${b.name} is on both sides, and ds9 can't tell which copy is newer; leaving both. ${both}`);
        }
      }
    }
  }

  for (const t of state.templates) {
    if (t.where === "cloud" && state.cloud === undefined) continue;
    const of = sandboxOf(t.name);
    const age = since(t.createdAt, now);
    if (of === undefined || !inScope(of) || age === undefined || age < limits.leftoverMinAgeHours * HOUR) continue;
    if (sides[t.where].some(b => b.name === of)) continue;
    leftovers.push({ kind: "remove-template", name: t.name, where: t.where, reason: "left by a move" });
  }

  return { actions: [...renews, ...stops, ...removes, ...sources, ...leftovers], warnings };
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

// A file made with the exclusive-create flag, holding this process's number. A file whose process is gone is replaced.
// Returns false when another sweep holds it.
function takeLock(path: string, pid: number, alive: (pid: number) => boolean): boolean {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try { writeFileSync(path, String(pid), { flag: "wx" }); return true; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let held: number;
    try { held = Number.parseInt(readFileSync(path, "utf8"), 10); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;   // removed since: try again
      throw e;
    }
    if (Number.isInteger(held) && held > 0 && alive(held)) return false;
    rmSync(path, { force: true });
  }
  return false;
}

// closeTailnet: the laptop backend's, which denies the tailnet through Docker's proxy to sandboxes that lack the deny.
export function makeSweeper(deps: {
  ds9: Ds9; runner: Runner; home: string; now?: () => Date; pid?: number; alive?: (pid: number) => boolean;
  closeTailnet?: (names: string[], opts: { dryRun: boolean }) => Promise<{ closed: string[]; failed: [string, string][] }>;
}): Ds9["sweep"] {
  const clock = deps.now ?? (() => new Date());
  const lockPath = join(deps.home, "sweep.lock");

  // Both sides, listed now. A cloud that is set up and can't be listed stops the sweep: without it a move source can't be told
  // from a finished sandbox.
  async function sides(): Promise<{ local: BoxInfo[]; cloud: BoxInfo[] | undefined }> {
    const local = (await deps.ds9.list({ where: "local" })).boxes;
    try { return { local, cloud: (await deps.ds9.list({ where: "cloud" })).boxes }; } catch (e) {
      if (e instanceof Ds9Error && e.step === "list" && e.message.includes("isn't set up")) return { local, cloud: undefined };
      throw new Ds9Error("sweep", `can't list cloud sandboxes (${reason(e)}), so nothing was swept`, { cause: e });
    }
  }

  // DS9's own runs, and what each layer says is going on. Running if any says so, and the latest time of them all.
  async function runsOf(b: BoxInfo): Promise<Activity> {
    try {
      const box = await deps.ds9.get(b.name, b.where);
      const seen = [await activity({ exec: (argv, opts) => box.exec(argv, opts), runs: RUNS })];
      for (const [x, layer] of Object.entries(deps.ds9.layers)) {
        if (layer.activity === undefined) continue;
        try {
          const a = await layer.activity(box);
          if (a !== undefined) seen.push(a);
        } catch (e) { return { unknown: `the ${x} layer: ${reason(e)}` }; }
      }
      const times = seen.flatMap(a => (a.last === undefined ? [] : [a.last])).filter(t => !Number.isNaN(Date.parse(t)));
      const last = times.sort((p, q) => Date.parse(q) - Date.parse(p))[0];
      return { running: seen.some(a => a.running), ...(last === undefined ? {} : { last }) };
    } catch (e) { return { unknown: reason(e) }; }
  }

  // Each layer's upkeep for the running sandboxes the actions did not stop or remove.
  async function upkeep(running: BoxInfo[], done: SweepAction[], now: Date, dryRun: boolean): Promise<{ actions: SweepAction[]; warnings: string[] }> {
    const actions: SweepAction[] = [];
    const warnings: string[] = [];
    const layers = Object.entries(deps.ds9.layers).filter(([, l]) => l.upkeep !== undefined);
    if (layers.length === 0) return { actions, warnings };
    const gone = (b: BoxInfo): boolean => done.some(a => a.name === b.name && a.where === b.where && ["stop", "remove", "remove-source"].includes(a.kind) && a.done !== false);
    for (const b of running.filter(x => inScope(x.name) && x.status === "running" && !gone(x))) {
      try {
        const box = await deps.ds9.get(b.name, b.where);
        for (const [x, layer] of layers) {
          try {
            for (const s of await layer.upkeep!(box, { now, dryRun, warn: w => warnings.push(`${b.name}: ${w}`) })) {
              actions.push({ kind: "upkeep", name: b.name, where: b.where, reason: s, ...(dryRun ? {} : { done: true }) });
            }
          } catch (e) { warnings.push(`${b.name}: the ${x} layer's upkeep failed: ${reason(e)}`); }
        }
      } catch (e) { warnings.push(`${b.name}: no upkeep: ${reason(e)}`); }
    }
    return { actions, warnings };
  }

  // The tailnet deny on DS9's laptop sandboxes, stopped ones too: one rule listing for them all. A sandbox made before
  // the deny, or before a device routed a new subnet, gets it here.
  async function tailnet(local: BoxInfo[], dryRun: boolean): Promise<{ actions: SweepAction[]; warnings: string[] }> {
    const names = local.filter(b => inScope(b.name)).map(b => b.name);
    if (deps.closeTailnet === undefined || names.length === 0) return { actions: [], warnings: [] };
    try {
      const { closed, failed } = await deps.closeTailnet(names, { dryRun });
      return {
        actions: closed.map(name => (dryRun
          ? { kind: "upkeep", name, where: "local", reason: "the tailnet is open to it through Docker's proxy" }
          : { kind: "upkeep", name, where: "local", reason: "closed the tailnet to it through Docker's proxy", done: true })),
        warnings: failed.map(([name, why]) => `${name}: could not close the tailnet to it: ${why}`),
      };
    } catch (e) {
      return { actions: [], warnings: [`could not read the laptop's network rules (${reason(e)}), so the tailnet deny was not checked`] };
    }
  }

  async function gather(now: Date): Promise<{ plan: ReturnType<typeof planSweep>; templates: Template[]; warnings: string[]; boxes: BoxInfo[]; local: BoxInfo[] }> {
    const { local, cloud } = await sides();
    const twinRunning = (b: BoxInfo): boolean => (b.where === "local" ? cloud ?? [] : local).some(x => x.name === b.name && x.status === "running");
    const seen: SweepState["activity"] = {};
    for (const b of [...local, ...(cloud ?? [])]) {
      if (inScope(b.name) && (idleLocal(b, now, LIMITS) || nearLimit(b, now, LIMITS)) && !twinRunning(b)) seen[b.name] = await runsOf(b);
    }
    const templates: Template[] = [];
    const warnings: string[] = [];
    for (const where of (cloud === undefined ? ["local"] : ["local", "cloud"]) as Where[]) {
      try { templates.push(...await movedTemplates(deps.runner, where)); } catch (e) {
        warnings.push(`could not list ${where} templates (${reason(e)}); move templates there were not swept`);
      }
    }
    return { plan: planSweep({ local, cloud, activity: seen, templates }, now), templates, warnings, boxes: [...local, ...(cloud ?? [])], local };
  }

  // One action, after listing again: a sandbox that is gone, or whose status is not the one that was planned for, is skipped.
  // A removal's warnings go to `warnings`, each with the sandbox's name.
  async function perform(a: SweepAction, templates: Template[], warnings: string[]): Promise<SweepAction> {
    const skip = (error: string): SweepAction => ({ ...a, done: false, error });
    try {
      const now = await sides();
      const side = a.where === "local" ? now.local : now.cloud;
      if (a.kind === "remove-template") {
        const of = sandboxOf(a.name);
        if (of !== undefined && side?.some(b => b.name === of)) return skip(`${of} is now there, so ${a.name} is kept`);
        const found = templates.find(t => t.where === a.where && t.name === a.name);
        if (found === undefined) return skip(`${a.name} is not in the template listing`);
        await removeTemplate(deps.runner, found);
        return { ...a, done: true };
      }
      const info = side?.find(b => b.name === a.name);
      if (info === undefined) return skip(`${a.name} is gone`);
      const planned = a.kind === "remove" || a.kind === "remove-source" ? "stopped" : "running";
      if (info.status !== planned) return skip(`${a.name} is now ${info.status}, not ${planned}`);
      if (a.kind === "remove-source") {
        const there = other(a.where);
        const twin = (there === "local" ? now.local : now.cloud)?.find(b => b.name === a.name && b.status === "running");
        if (twin === undefined) return skip(`${a.name} is no longer running ${at(there)}`);
        if (olderThan(info, twin) !== true) return skip(`${a.name} ${at(a.where)} is no longer the older copy`);
      }
      const box = await deps.ds9.get(a.name, a.where);
      if (a.kind === "renew") await box.renew(`${LIMITS.renewToHours}h`);
      else if (a.kind === "stop") await box.stop();
      else {
        const report = a.kind === "remove" ? await box.remove() : await box.remove({ force: true });   // a source: the live copy on the other side has the work
        for (const w of report.warnings ?? []) warnings.push(`${a.name}: ${w}`);
      }
      return { ...a, done: true };
    } catch (e) { return skip(reason(e)); }
  }

  return async (opts = {}) => {
    if (opts.dryRun === true) {
      const g = await gather(clock());
      const closed = await tailnet(g.local, true);
      const care = await upkeep(g.boxes, g.plan.actions, clock(), true);
      return { actions: [...closed.actions, ...g.plan.actions, ...care.actions], warnings: [...g.warnings, ...g.plan.warnings, ...closed.warnings, ...care.warnings] };
    }
    if (!takeLock(lockPath, deps.pid ?? process.pid, deps.alive ?? isAlive)) return { actions: [], warnings: ["another sweep is running"], locked: true };
    try {
      const g = await gather(clock());
      const closed = await tailnet(g.local, false);
      const actions: SweepAction[] = [];
      const removals: string[] = [];
      for (const a of g.plan.actions) actions.push(await perform(a, g.templates, removals));
      const care = await upkeep(g.boxes, actions, clock(), false);
      return { actions: [...closed.actions, ...actions, ...care.actions], warnings: [...g.warnings, ...g.plan.warnings, ...closed.warnings, ...removals, ...care.warnings] };
    } finally {
      rmSync(lockPath, { force: true });
    }
  };
}
