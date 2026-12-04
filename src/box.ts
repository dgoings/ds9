import { AgentRun, checkAgent, getAgent, startAgent, type AgentOptions } from "./agent.ts";
import { backUp } from "./backup.ts";
import { Ds9Error, NoClaudeToken } from "./errors.ts";
import { allowHost, hostName, LAPTOP, parseDuration } from "./units.ts";
import { getProc, listProcs, RUNS, startProc, type Proc, type ProcInfo, type StartOptions, type Target } from "./runs.ts";
import type { AllowOptions, Backend, BoxInfo, ExecOptions, ExecResult, NetworkEntry, SignInCheck, Where } from "./types.ts";

export const WORKDIR = "/home/agent/workspace";

// ttl: the cloud time limit, "8h" unless given. Only for a move to the cloud. backup: false skips the backup before the move.
export interface MoveOptions { to: Where; ttl?: string; backup?: boolean }
export interface MoveReport {
  name: string; from: Where; to: Where;
  backedUp: string[]; skipped: string[];
  interrupted: { run: string; kind: "process" | "agent"; sessionId?: string }[]; // the runs the move stopped
  warnings: string[];
}

// What a Box can ask of the laptop. Each is left out where the entry has no laptop to ask.
export interface BoxTools {
  // Which Claude sign-in an agent run uses on this side, or why it must not start (see SignInCheck). Given no token,
  // it may throw NoClaudeToken with the reason none was found.
  claudeSignIn?: (where: Where, token: string | undefined, box: { name: string; id: string }) => Promise<SignInCheck>;
  move?: (box: Box, opts: MoveOptions) => Promise<{ box: Box; report: MoveReport }>;
  // Tells the layers a sandbox was removed; their warnings.
  removed?: (info: BoxInfo) => Promise<string[]>;
  // Tells the layers a stopped sandbox was started; their warnings.
  started?: (box: Box) => Promise<string[]>;
}

const DEFAULT_TTL = "8h";

export interface RemoveReport { name: string; removed: boolean; backedUp: string[]; skipped: string[]; warnings?: string[] } // warnings: left out when there are none

export class Box {
  readonly info: BoxInfo;
  readonly warnings: string[];
  // The id the laptop's T3 gave this sandbox's link, when the t3 layer linked it in this create. A T3 thread names the
  // sandbox by it (delegate_task's target). Left out otherwise.
  t3Environment?: string;
  private backend: Backend;
  private cloud: Backend | undefined;
  private tools: BoxTools;

  constructor(info: BoxInfo, backend: Backend, cloud: Backend | undefined, warnings: string[] = [], tools: BoxTools = {}) {
    this.info = info;
    this.backend = backend;
    this.cloud = cloud;
    this.warnings = warnings;
    this.tools = tools;
  }

  exec(argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.backend.exec(this.info.name, argv, { cwd: WORKDIR, ...opts });
  }

  // A cloud sandbox that is not running is refused, so a run never starts one as a side effect.
  // A local sandbox is stopped whenever it is idle, and sbx starts it on the next exec.
  private target(): Target {
    const { name, where, status } = this.info;
    if (where === "cloud" && status !== "running") {
      throw new Ds9Error("process", `${name} is ${status}. Start it first: ds9 start ${name} --cloud`);
    }
    return {
      name, runs: RUNS,
      exec: (argv, opts) => this.backend.exec(name, argv, opts),
      spawn: (argv, opts) => this.backend.spawn(name, argv, opts),
      write: (path, data) => this.backend.writeFile(name, path, data),
    };
  }

  async start(argv: string[], opts: StartOptions = {}): Promise<Proc> { return startProc(this.target(), argv, opts); }
  async process(id: string): Promise<Proc> { return getProc(this.target(), id); }
  async processes(): Promise<ProcInfo[]> { return listProcs(this.target()); }

  // A cloud sandbox stops at its time limit and every run in it stops too, so the limit is made at least `ttl`
  // away first. A refused renewal is a warning on the run: it goes on until the sandbox stops.
  async agent(o: AgentOptions): Promise<AgentRun> {
    checkAgent(o);
    const target = this.target();
    const { name, where, expiresAt, id } = this.info;
    const ttl = o.ttl ?? DEFAULT_TTL;
    if (where === "local" && o.ttl !== undefined) throw new Ds9Error("agent", "a local sandbox has no time limit: --ttl is for a cloud sandbox");
    const check = this.tools.claudeSignIn === undefined ? undefined : await this.tools.claudeSignIn(where, o.token, { name, id });
    if (typeof check === "string") throw new Ds9Error("agent", check);
    // A sign-in sbx stores is sent in place of any token, so the run gets none.
    const sbx = check !== undefined && "use" in check;
    if (!sbx && o.token === undefined) throw new NoClaudeToken();
    const warnings: string[] = check !== undefined && "warning" in check ? [check.warning] : [];
    if (where === "cloud") {
      const ttlMs = parseDuration(ttl);
      if (expiresAt === undefined || Date.parse(expiresAt) < Date.now() + ttlMs) {
        try { await this.backend.renew(name, ttlMs); } catch (e) {
          warnings.push(`could not make ${name}'s time limit ${ttl}: ${e instanceof Error ? e.message : String(e)}.`
            + (expiresAt === undefined ? "" : ` The run stops when the sandbox does, at ${expiresAt}`));
        }
      }
    }
    const { token: _, ...rest } = o;
    const run = await startAgent(target, sbx ? rest : o);
    run.warnings.push(...warnings);
    run.signIn = sbx ? "sbx" : "token";
    return run;
  }
  async agentRun(id?: string): Promise<AgentRun> { return getAgent(this.target(), id); }

  readonly files = {
    read: (path: string): Promise<Uint8Array> => this.backend.readFile(this.info.name, path),
    write: (path: string, data: string | Uint8Array): Promise<void> =>
      this.backend.writeFile(this.info.name, path, typeof data === "string" ? new TextEncoder().encode(data) : data),
  };

  readonly network = {
    reached: async (): Promise<NetworkEntry[]> => (await this.backend.networkLog(this.info.name)).reached,
    blocked: async (): Promise<NetworkEntry[]> => (await this.backend.networkLog(this.info.name)).blocked,
    allow: async (hosts: string[], opts?: AllowOptions): Promise<void> => {
      const { name, where, network } = this.info;
      if (hosts.length === 0) return;
      const wanted = hosts.map(allowHost);
      if (where === "local" && network === "open") {
        const laptop = wanted.find(h => LAPTOP.has(hostName(h)));
        if (laptop !== undefined) {
          throw new Ds9Error("allow", `${laptop} is on the laptop, and ${name} is open, so it can't reach the laptop. Create a restricted sandbox for this: --restricted --allow ${laptop}`);
        }
      }
      await this.backend.allow(name, wanted, opts);
    },
  };

  stop(): Promise<void> { return this.backend.stop(this.info.name); }

  // A local sandbox with a cloud copy of its name is refused: that one is the copy to start. `chosen` is for a caller that has
  // already chosen this copy (the backup before a removal or a move), and starts it all the same. `layers: false` starts it
  // without telling the layers: the backup and the move start a sandbox only to work in it, and a move tells them on arrival.
  // The layers get a Box whose status is running, as the sandbox now is, so they can start runs in a cloud sandbox.
  async resume(opts: { chosen?: boolean; layers?: boolean } = {}): Promise<string[]> {
    const name = this.info.name;
    if (this.info.where === "local" && this.cloud !== undefined && opts.chosen !== true) {
      let twins: BoxInfo[];
      try { twins = await this.cloud.list(); } catch (e) {
        throw new Ds9Error("start", `can't list cloud sandboxes (${(e as Error).message}), so ds9 can't tell whether local ${name} was moved to cloud. It isn't started: fix the cloud sign-in and run \`ds9 start ${name} --local\` again.`, { cause: e });
      }
      if (twins.some(b => b.name === name)) {
        throw new Ds9Error("start", `${name} was moved to the cloud. Start that one: ds9 start ${name} --cloud`);
      }
    }
    await this.backend.start(name);
    if (this.tools.started === undefined || opts.layers === false) return [];
    return this.tools.started(new Box({ ...this.info, status: "running" }, this.backend, this.cloud, this.warnings, this.tools));
  }

  // The sandbox goes to the other side, with its work backed up, its sessions and its network rules. See src/local/move.ts.
  async move(opts: MoveOptions): Promise<{ box: Box; report: MoveReport }> {
    if (this.tools.move === undefined) throw new Ds9Error("move", "a move runs on a laptop with sbx");
    return this.tools.move(this, opts);
  }

  renew(ttl: string): Promise<void> { return this.backend.renew(this.info.name, parseDuration(ttl)); }

  // Unsaved Git work is pushed first, and a failed backup removes nothing. `force` skips the backup.
  async remove(opts: { force?: boolean } = {}): Promise<RemoveReport> {
    const saved = opts.force === true ? { backedUp: [], skipped: [] } : await backUp(this);
    await this.backend.remove(this.info.name);
    const warnings = this.tools.removed === undefined ? [] : await this.tools.removed(this.info);
    return { name: this.info.name, removed: true, ...saved, ...(warnings.length > 0 ? { warnings } : {}) };
  }
}
