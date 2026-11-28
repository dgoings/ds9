// A sandbox moved to the other side with `sbx move`: its work backed up first, its sessions and its network
// rules put back on the arrival, and the source and its leftover templates removed last.
import { backUp } from "../backup.ts";
import { Box, type MoveOptions, type MoveReport } from "../box.ts";
import type { Deps } from "../core.ts";
import { Ds9Error } from "../errors.ts";
import type { Runner } from "../proc.ts";
import type { Backend, BoxInfo, Rules, Where } from "../types.ts";
import { parseDuration } from "../units.ts";
import { CARRY, pack, settle, transcripts } from "./carry.ts";
import { movedTemplates, removeTemplate, sandboxOf } from "./templates.ts";

export interface MoveParts {
  backUp: typeof backUp; pack: typeof pack; transcripts: typeof transcripts; settle: typeof settle;
  running: (box: Box) => Promise<MoveReport["interrupted"]>;
}

const DEFAULT_TTL = "8h";
const MOVE_LIMIT_MS = 30 * 60_000;
const FIND_EVERY_MS = 5_000;
const FIND_FOR_MS = 120_000;

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const trim = (text: string): string => text.replace(/[.\s]+$/, "");
const at = (w: Where): string => (w === "cloud" ? "in the cloud" : "on the laptop");
const flag = (w: Where): string => (w === "cloud" ? "--cloud" : "--local");
// True when a was made before b, both times known. A sandbox that arrives by a move is made then.
function olderThan(a: BoxInfo, b: BoxInfo): boolean {
  const [x, y] = [a.createdAt, b.createdAt].map(t => (t === undefined ? NaN : Date.parse(t)));
  return !Number.isNaN(x!) && !Number.isNaN(y!) && x! < y!;
}

// The runs that are running now, with the session of each agent run.
async function running(box: Box): Promise<MoveReport["interrupted"]> {
  const found: MoveReport["interrupted"] = [];
  for (const p of await box.processes()) {
    if (p.kind === "agent") {
      const s = await (await box.agentRun(p.id)).status();
      if (s.state === "running") found.push({ run: p.id, kind: "agent", ...(s.sessionId === undefined ? {} : { sessionId: s.sessionId }) });
    } else if ((await (await box.process(p.id)).state()).state === "running") {
      found.push({ run: p.id, kind: "process" });
    }
  }
  return found;
}

export function makeMover(deps: {
  runner: Runner; local: Backend; cloud: Backend | undefined;
  after?: (box: Box) => Promise<string[]>; // run on the arrival, once its rules are back
  sleep?: (ms: number) => Promise<void>; parts?: Partial<MoveParts>;
}): NonNullable<Deps["move"]> {
  const parts: MoveParts = { backUp, pack, transcripts, settle, running, ...deps.parts };
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));

  return async (box, opts) => {
    const { name, where: from } = box.info;
    const to = opts.to;
    const warnings: string[] = [];

    // Refused before anything changes.
    // 1. Already there. A ttl is for the cloud, and has to read as a duration.
    if (to === from) throw new Ds9Error("move", `${name} is already ${at(to)}`);
    if (to === "local" && opts.ttl !== undefined) throw new Ds9Error("move", "--ttl is for a move to the cloud");
    const ttl = opts.ttl ?? DEFAULT_TTL;
    try { parseDuration(ttl); } catch (e) { throw new Ds9Error("move", reason(e), { cause: e }); }
    // 2. No cloud.
    if (deps.cloud === undefined) throw new Ds9Error("move", "the cloud isn't set up, and a move needs the Docker token");
    const here = from === "local" ? deps.local : deps.cloud;
    const there = to === "local" ? deps.local : deps.cloud;
    // 3. The far side can't be listed.
    let twin: BoxInfo | undefined;
    try { twin = (await there.list()).find(b => b.name === name); } catch (e) {
      throw new Ds9Error("move", `can't list ${to} sandboxes (${reason(e)}), so nothing was moved`, { cause: e });
    }
    // 4. A sandbox of that name there. Only a stopped copy made before this one is what an earlier move left, and may be
    // cleared: a laptop sandbox reads stopped whenever it is idle, so "not running" alone says nothing.
    const clearable = (far: BoxInfo): boolean => far.status === "stopped" && olderThan(far, box.info);
    const refusal = (far: BoxInfo): string => far.status === "running"
      ? `${name} also exists ${at(to)} and is running. Remove one of them first: ds9 rm ${name} ${flag(to)}`
      : `${name} also exists ${at(to)} (${far.status}), and ds9 can't tell that it is an older copy, so it is not removed. Remove the one you don't want first: ds9 rm ${name} --local, or ds9 rm ${name} --cloud`;
    if (twin !== undefined && !clearable(twin)) throw new Ds9Error("move", refusal(twin));

    // 5. Runs. They are only noted: the move is what stops them.
    let interrupted: MoveReport["interrupted"] = [];
    if (box.info.status === "running") {
      try { interrupted = await parts.running(box); } catch (e) {
        warnings.push(`couldn't read the runs in ${name} (${reason(e)}), so the runs the move stops are not listed`);
      }
    }

    // 6. Back up, unless asked not to. A stopped sandbox is started for it.
    if (opts.backup === false) warnings.push("not backed up before the move, as asked");
    const { backedUp, skipped } = opts.backup === false ? { backedUp: [], skipped: [] } : await parts.backUp(box, { move: to });

    // 7. Rules, read from outside.
    let rules: Rules | undefined;
    try { rules = await here.rules(name); } catch (e) {
      throw new Ds9Error("move", `couldn't read ${name}'s network rules (${reason(e)}), so nothing was moved`, { cause: e });
    }
    if (rules === undefined) warnings.push(`couldn't read ${name}'s network rules, so they were not put back. Check them: ds9 net ${name} ${flag(to)}`);

    // 8. Sessions.
    const before = await parts.transcripts(box);
    const packed = await parts.pack(box);

    // 9. Clear the far side of the older copy step 4 found, listed again first: minutes have passed. From here on every
    // failure says it was removed.
    let cleared = false;
    if (twin !== undefined) {
      let far: BoxInfo | undefined;
      try { far = (await there.list()).find(b => b.name === name); } catch (e) {
        throw new Ds9Error("move", `can't list ${to} sandboxes (${reason(e)}), so nothing was moved`, { cause: e });
      }
      if (far !== undefined) {
        if (!clearable(far)) throw new Ds9Error("move", `${refusal(far)}. Nothing was moved.`);
        try { await there.remove(name); } catch (e) {
          throw new Ds9Error("move", `couldn't remove the ${far.status} ${name} ${at(to)}, which an earlier move left (${reason(e)}), so nothing was moved`, { cause: e });
        }
        cleared = true;
        warnings.push(`removed an older copy of ${name} ${at(to)}, left by an earlier move`);
      }
    }
    const fail = (message: string, o: { command?: string; leftBehind?: string[]; cause?: unknown } = {}): Ds9Error =>
      new Ds9Error("move", cleared ? `${message} An older copy of ${name} ${at(to)}, left by an earlier move, was removed first.` : message, o);

    // 10. Move.
    const argv = ["sbx", "move", name, "--to", to, "-f", "--name", name, ...(to === "cloud" ? ["--ttl", ttl, "--on-timeout", "stop"] : [])];
    const command = argv.join(" ");
    const both = [`local sandbox ${name}`, `cloud sandbox ${name}`];
    let failure: { detail: string; timedOut: boolean } | undefined;
    try {
      const r = await deps.runner(argv, { input: "", timeoutMs: MOVE_LIMIT_MS });
      if (r.code !== 0) {
        failure = {
          detail: (r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`).slice(-2000),
          timedOut: r.code === 124 && r.stderr.endsWith(`timed out after ${MOVE_LIMIT_MS / 1000}s`),
        };
      }
    } catch (e) { failure = { detail: reason(e), timedOut: false }; }
    if (failure !== undefined) {
      let arrived: boolean | undefined;
      try { arrived = (await there.list()).some(b => b.name === name); } catch { arrived = undefined; }
      if (arrived === false && !failure.timedOut) {
        throw fail(`sbx could not move ${name}: ${trim(failure.detail)}. Nothing was moved.`, { command });
      }
      throw fail(`sbx move did not finish cleanly: ${trim(failure.detail)}. The move may have happened. Check: ds9 ls`,
        { command, leftBehind: both });
    }

    // After the move a failure removes nothing, names both copies, and says how to try again.
    const again = `To try again: ds9 rm ${name} --force ${flag(to)}, then run the move again.`;
    const after = async <T>(step: string, fn: () => Promise<T>): Promise<T> => {
      try { return await fn(); } catch (e) {
        throw fail(`${name} is now ${at(to)}, but ${step} failed: ${trim(reason(e))}. The copy ${at(from)} was not removed, and it is whole. ${again}`,
          { leftBehind: both, cause: e });
      }
    };
    const listed = async (): Promise<BoxInfo | undefined> => (await there.list()).find(b => b.name === name);

    // 11. Find it, and start it if it is not running.
    let found = await after("finding it", async () => {
      for (let waited = 0; ; waited += FIND_EVERY_MS) {
        const row = await listed();
        if (row !== undefined) return row;
        if (waited >= FIND_FOR_MS) throw new Error(`it was not listed after ${FIND_FOR_MS / 1000} seconds`);
        await sleep(FIND_EVERY_MS);
      }
    });
    if (found.status !== "running") {
      await after("starting it", () => there.start(name));
      found = { ...found, status: "running" };
    }
    const arrival = new Box(found, there, deps.cloud);

    // 12. Sessions.
    const { missing } = await after("putting its session transcripts back", () => parts.settle(arrival, before, packed));
    if (missing.length > 0) {
      warnings.push(`${missing.length} session transcript(s) did not arrive in ${name}. The packed copy is at ${CARRY} in the sandbox.`);
    }

    // 13. Rules back. A restricted sandbox must not go on open.
    if (rules !== undefined) await after("putting its network rules back", () => there.restore(name, rules));
    const info = await after("checking its network", async () => {
      const row = await listed();
      if (row === undefined) throw new Error(`it is no longer listed ${at(to)}`);
      return row;
    });
    // A listing that can't tell the network (the cloud API can't once sbx has changed the rules) is settled by the rules.
    let arrivedOpen = false;
    if (rules !== undefined && !rules.open) {
      if (info.network !== undefined) arrivedOpen = info.network === "open";
      else {
        arrivedOpen = await after("checking its network", async () => {
          const now = await there.rules(name);
          if (now === undefined) throw new Error("its rules can't be read");
          return now.open;
        });
      }
    }
    if (arrivedOpen) {
      let stopped = "It was stopped";
      try { await there.stop(name); } catch (e) { stopped = `It could not be stopped (${trim(reason(e))})`; }
      throw fail(`${name} was restricted and arrived open ${at(to)}. ${stopped}, and the copy ${at(from)} was not removed. ${again}`, { leftBehind: both });
    }

    // 14. Layers.
    if (deps.after !== undefined) {
      const hook = deps.after;
      warnings.push(...await after("setting up its layers", () => hook(new Box(info, there, deps.cloud))));
    }

    // 15. Remove the source. The arrival is good, so a failure is a warning.
    try { await here.remove(name); } catch (e) {
      warnings.push(`couldn't remove ${name} ${at(from)} (${trim(reason(e))}). Remove it: ds9 rm ${name} --force ${flag(from)}`);
    }

    // 16. Templates of this sandbox on the side it left. The one the move just made backs the arrival, and stays.
    try {
      for (const t of await movedTemplates(deps.runner, from)) {
        if (sandboxOf(t.name) !== name) continue;
        try { await removeTemplate(deps.runner, t); } catch (e) {
          warnings.push(`couldn't remove move template ${t.id} (${trim(reason(e))})`);
        }
      }
    } catch (e) {
      warnings.push(`couldn't list the move templates ${at(from)} (${trim(reason(e))}), so none were removed`);
    }

    return { info, report: { name, from, to, backedUp, skipped, interrupted, warnings } };
  };
}
