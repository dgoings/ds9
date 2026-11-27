import { backUp } from "./backup.ts";
import { Ds9Error } from "./errors.ts";
import { allowHost, hostName, LAPTOP, parseDuration } from "./units.ts";
import type { Backend, BoxInfo, ExecOptions, ExecResult, NetworkEntry } from "./types.ts";

export const WORKDIR = "/home/agent/workspace";

export interface RemoveReport { name: string; removed: boolean; backedUp: string[]; skipped: string[] }

export class Box {
  readonly info: BoxInfo;
  readonly warnings: string[];
  private backend: Backend;
  private cloud: Backend | undefined;

  constructor(info: BoxInfo, backend: Backend, cloud: Backend | undefined, warnings: string[] = []) {
    this.info = info;
    this.backend = backend;
    this.cloud = cloud;
    this.warnings = warnings;
  }

  exec(argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.backend.exec(this.info.name, argv, { cwd: WORKDIR, ...opts });
  }

  readonly files = {
    read: (path: string): Promise<Uint8Array> => this.backend.readFile(this.info.name, path),
    write: (path: string, data: string | Uint8Array): Promise<void> =>
      this.backend.writeFile(this.info.name, path, typeof data === "string" ? new TextEncoder().encode(data) : data),
  };

  readonly network = {
    reached: async (): Promise<NetworkEntry[]> => (await this.backend.networkLog(this.info.name)).reached,
    blocked: async (): Promise<NetworkEntry[]> => (await this.backend.networkLog(this.info.name)).blocked,
    allow: async (hosts: string[], opts?: { restart?: boolean }): Promise<void> => {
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

  async resume(): Promise<void> {
    const name = this.info.name;
    if (this.info.where === "local" && this.cloud !== undefined) {
      let twins: BoxInfo[];
      try { twins = await this.cloud.list(); } catch (e) {
        throw new Ds9Error("start", `can't list cloud sandboxes (${(e as Error).message}), so ds9 can't tell whether local ${name} was moved to cloud. It isn't started: fix the cloud sign-in and run \`ds9 start ${name}\` again.`, { cause: e });
      }
      if (twins.some(b => b.name === name)) {
        throw new Ds9Error("start", `${name} was moved to the cloud. Start that one: ds9 start ${name} --cloud`);
      }
    }
    await this.backend.start(name);
  }

  renew(ttl: string): Promise<void> { return this.backend.renew(this.info.name, parseDuration(ttl)); }

  // Unsaved Git work is pushed first, and a failed backup removes nothing. `force` skips the backup.
  async remove(opts: { force?: boolean } = {}): Promise<RemoveReport> {
    const saved = opts.force === true ? { backedUp: [], skipped: [] } : await backUp(this);
    await this.backend.remove(this.info.name);
    return { name: this.info.name, removed: true, ...saved };
  }
}
