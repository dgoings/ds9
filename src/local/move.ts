// A sandbox moved to the other side with `sbx move`: its work backed up first, its sessions and its network
// rules put back on the arrival, and the source and its leftover templates removed last.
import { backUp } from "../backup.ts";
import { Box, type MoveOptions, type MoveReport } from "../box.ts";
import type { Deps } from "../core.ts";
import { Ds9Error } from "../errors.ts";
import type { Runner } from "../proc.ts";
import type { Backend, BoxInfo, Rules, Where } from "../types.ts";
import { isService } from "../runs.ts";
import { AGENT_RECORD, agentOf } from "../agents.ts";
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

// The runs that are running now, with the agent and session of each agent run.
async function running(box: Box): Promise<MoveReport["interrupted"]> {
  const found: MoveReport["interrupted"] = [];
  for (const p of await box.processes()) {
    if (isService(p)) continue;
    if (p.kind === "agent") {
      const s = await (await box.agentRun(p.id)).status();
      if (s.state === "running") found.push({ run: p.id, kind: "agent", agent: s.agent, ...(s.sessionId === undefined ? {} : { sessionId: s.sessionId }) });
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
    const pick = `Remove the one you don't want first: ds9 rm ${name} --local, or ds9 rm ${name} --cloud`;
    const clearable = (far: BoxInfo): boolean => far.status === "stopped" && olderThan(far, box.info);
    const refusal = (far: BoxInfo): string => far.status === "running"
      ? `${name} also exists ${at(to)} and is running. ${pick}`
      : `${name} also exists ${at(to)} (${far.status}), and ds9 can't tell that it is an older copy, so it is not removed. ${pick}`;
    if (twin !== undefined && !clearable(twin)) throw new Ds9Error("move", refusal(twin));

    // 5. Runs. They are only noted: the move is what stops them.
    let interrupted: MoveReport["interrupted"] = [];
    if (box.info.status === "running") {
      try { interrupted = await parts.running(box); } catch (e) {
        warnings.push(`couldn't read the runs in ${name} (${reason(e)}), so the runs the move stops are not listed`);
      }
    }

    // 6. Back up, unless asked not to. A stopped sandbox is started for it, by the backup or, without one, here: the session
    // steps run commands in it, and the cloud runs none in a stopped sandbox. This copy is chosen, so a twin is no refusal.
    if (opts.backup === false) {
      warnings.push("not backed up before the move, as asked");
      if (box.info.status !== "running") {
        try { await box.resume({ chosen: true, layers: false }); } catch (e) {
          throw new Ds9Error("move", `could not start ${name} to move it: ${trim(reason(e))}. Nothing was moved.`, { cause: e });
        }
      }
    }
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

    // 8b. The agent. sbx carries the agent the cloud keeps for a sandbox. A cloud sandbox an older DS9 made has none,
    // and its arrival would read "shell", so DS9 writes its own record of the agent into it, which the laptop's listing
    // reads. Before anything is removed: a record that can't be written stops the move.
    const was = agentOf(box.info);
    if (from === "cloud" && box.info.agentKept === false && was !== undefined) {
      const write = ["sh", "-c", 'mkdir -p "$(dirname "$1")" && printf "%s\\n" "$2" > "$1"', "sh", AGENT_RECORD, was];
      let why: string | undefined;
      try {
        const r = await here.exec(name, write, { timeoutMs: 60_000 });
        if (r.exitCode !== 0) why = trim(r.stderr.trim() || `exit ${r.exitCode}`);
      } catch (e) { why = trim(reason(e)); }
      if (why !== undefined) throw new Ds9Error("move", `couldn't write DS9's record of ${name}'s agent (${was}) into it (${why}), so nothing was moved`);
    }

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
    deps.cloud.forget?.(name); // the cloud copy sbx made, or took away, has an id the cloud backend has not seen
    if (failure !== undefined) {
      let arrived: boolean | undefined;
      try { arrived = (await there.list()).some(b => b.name === name); } catch { arrived = undefined; }
      if (arrived === false && !failure.timedOut) {
        throw fail(`sbx could not move ${name}: ${trim(failure.detail)}. Nothing was moved.`, { command });
      }
      throw fail(`sbx move did not finish cleanly: ${trim(failure.detail)}. The move may have happened. Check: ds9 ls`,
        { command, leftBehind: both });
    }

    // After the move a failure removes nothing and names both copies. The arrival is stopped, so the sweep, which removes a
    // stopped copy whose twin runs, leaves the source. The advice to remove the arrival asks for a look at the source first.
    const again = `To try again: check with ds9 ls that the copy ${at(from)} is still there, then ds9 rm ${name} --force ${flag(to)}, and run the move again.`;
    const stopArrival = async (): Promise<string> => {
      try { await there.stop(name); return "The new copy was stopped"; } catch (e) { return `The new copy could not be stopped (${trim(reason(e))})`; }
    };
    const after = async <T>(step: string, fn: () => Promise<T>): Promise<T> => {
      try { return await fn(); } catch (e) {
        const stopped = await stopArrival();
        throw fail(`${name} is now ${at(to)}, but ${step} failed: ${trim(reason(e))}. ${stopped}, and the copy ${at(from)} was not removed. ${again}`,
          { leftBehind: both, cause: e });
      }
    };
    const listed = async (): Promise<BoxInfo | undefined> => (await there.list()).find(b => b.name === name);

    // 11. Find it, close the tailnet to it on the laptop, and start it if it is not running. Not found, there is nothing to stop, and DS9 has not seen a copy to remove.
    let found: BoxInfo;
    try {
      for (let waited = 0; ; waited += FIND_EVERY_MS) {
        const row = await listed();
        if (row !== undefined) { found = row; break; }
        if (waited >= FIND_FOR_MS) throw new Error(`it was not listed after ${FIND_FOR_MS / 1000} seconds`);
        await sleep(FIND_EVERY_MS);
      }
    } catch (e) {
      throw fail(`${name} may now be ${at(to)}, but finding it failed: ${trim(reason(e))}. The copy ${at(from)} was not removed. Check: ds9 ls`,
        { leftBehind: both, cause: e });
    }
    // On the laptop the tailnet is closed before the arrival starts or anything runs in it: Docker's proxy would reach the
    // tailnet as the laptop. Restore (step 13) denies it again.
    if (to === "local" && there.closeTailnet !== undefined) {
      const close = there.closeTailnet.bind(there);
      await after("closing the tailnet to it", async () => {
        const { failed } = await close([name]);
        if (failed.length > 0) throw new Error(failed[0]![1]);
      });
    }
    if (found.status !== "running") {
      await after("starting it", () => there.start(name));
      found = { ...found, status: "running" };
    }
    const arrival = new Box(found, there, deps.cloud);

    // A sandbox that arrives in the cloud takes the cloud account's secrets (docs/spikes.md, 2026-11-29). With none for
    // GitHub it can't push. The check is only a warning: a list that can't be read says nothing.
    if (to === "cloud" && deps.cloud.secretNames !== undefined) {
      try {
        const names = await deps.cloud.secretNames();
        if (!names.includes("github") && !names.includes("docker-sbx:github")) {
          warnings.push(`the Docker cloud account has no GitHub secret, so ${name} can't push from the cloud. Store one for the next move: gh auth token | sbx --cloud secret set github`);
        }
      } catch { /* no warning */ }
    }
    // It takes the account's sbx sign-ins for every agent, and not DS9's old ds9-claude or any other sign-in that isn't
    // sbx's (docs/spikes.md, "Codex as a second agent", 6, and "Codex 2: the agent across a move"), so there is no
    // warning for those.

    // 12. Sessions.
    const { missing } = await after("putting its session transcripts back", () => parts.settle(arrival, before, packed));
    if (missing.length > 0) {
      warnings.push(`${missing.length} session transcript(s) did not arrive in ${name}. The packed copy is at ${CARRY} in the sandbox.`);
    }

    // 13. Rules back. A restricted sandbox must not go on open.
    // Rules that couldn't be read still close the tailnet on the laptop: there, restore always does.
    const back = rules ?? (to === "local" ? { open: false, hosts: [] } : undefined);
    if (back !== undefined) {
      const put = await after("putting its network rules back", () => there.restore(name, back));
      if (put?.restarted === true) {
        warnings.push(`${name} was restarted once ${at(to)} to put its network rules back: under Docker governance a cloud sandbox's rules can't be changed and applied at once while it runs. Nothing had started in it since the move`);
      }
    }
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

    // The arrival runs the source's agent: the one sbx carried, or DS9's record (step 8b). One that reads another would
    // be refused by ds9 agent and T3 threads, so it is stopped, and the source stays.
    if (was !== undefined && agentOf(info) !== was) {
      const said = info.agent ?? info.agentNamed ?? "";
      const stopped = await stopArrival();
      throw fail(`${name} arrived ${at(to)} with ${JSON.stringify(said)} as its agent, not ${was}, so ds9 agent and T3 threads would refuse it. ${stopped}, and the copy ${at(from)} was not removed. ${again}`,
        { leftBehind: both });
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
