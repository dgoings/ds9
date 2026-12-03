import { existsSync } from "node:fs";
import { join } from "node:path";
import { Ds9Error } from "../errors.ts";
import type { Runner } from "../proc.ts";

export interface T3Environment { environmentId: string; urls: string[]; expiresAt?: string; status?: string }

export function t3Cli(env: Record<string, string | undefined>, home: string): string {
  const set = env["DS9_T3_CLI"];
  return set !== undefined && set !== "" ? set : join(home, ".t3", "bin", "t3");
}

// T3 0.1.13's line on a link: "Linked <name> (<environment id>) with full-access access, until <date>." Human-readable
// text that a later T3 may change, so a caller that finds no id lists the environments instead.
const LINKED = /^Linked .+ \(([A-Za-z0-9._:-]+)\) with /m;
// T3 0.1.13's list gives each link 3 s to answer, all at once, and prints, then stays up until a connection to a link
// that doesn't answer gives up, about 10 s from its start. So the list is taken once it is whole, and the CLI is stopped.
// The bound is for a list that never prints. With 3 stopped links it still printed at 3.2 s, so 30 s leaves plenty of
// room. A list that hits it is code 124, and environments() throws: a create's link step fails, and `ds9 rm` warns.
const LIST_LIMIT_MS = 30_000;
const wholeList = (stdout: string): boolean => {
  try { return Array.isArray(JSON.parse(stdout)); } catch { return false; }
};

// The T3 Code CLI on the laptop.
export class T3 {
  private runner: Runner;
  readonly cli: string;
  private exists: (path: string) => boolean;

  constructor(runner: Runner, cli: string, exists: (path: string) => boolean = existsSync) {
    this.runner = runner;
    this.cli = cli;
    this.exists = exists;
  }

  installed(): boolean { return this.exists(this.cli); }

  // The T3 CLI takes the pairing code only as an argument. A failure has the code replaced in its command and its output.
  // The environment id, read from the output, or undefined when the output has none. The output is never shown.
  async link(url: string, code: string): Promise<string | undefined> {
    const argv = [this.cli, "environment", "link", url, "--pairing-code", code, "--access", "full-access"];
    const scrub = (text: string): string => text.split(code).join("<redacted>");
    const command = scrub(argv.join(" "));
    let r;
    try { r = await this.runner(argv); } catch (e) {
      throw new Ds9Error("t3", `t3 environment link failed: ${scrub(e instanceof Error ? e.message : String(e))}`, { command });
    }
    if (r.code !== 0) {
      const detail = scrub((r.stderr.trim() !== "" ? r.stderr : r.stdout).trim()).slice(-2000);
      throw new Ds9Error("t3", `t3 environment link exited ${r.code}: ${detail}`, { command });
    }
    return LINKED.exec(r.stdout)?.[1];
  }

  async environments(): Promise<T3Environment[]> {
    const argv = [this.cli, "environment", "list", "--json"];
    const r = await this.runner(argv, { doneWhen: wholeList, timeoutMs: LIST_LIMIT_MS });
    if (r.code !== 0) {
      throw new Ds9Error("t3", `t3 environment list exited ${r.code}: ${(r.stderr.trim() !== "" ? r.stderr : r.stdout).trim().slice(-2000)}`, { command: argv.join(" ") });
    }
    let parsed: unknown;
    try { parsed = JSON.parse(r.stdout); } catch {
      throw new Ds9Error("t3", "t3 environment list --json did not print JSON", { command: argv.join(" ") });
    }
    if (!Array.isArray(parsed)) throw new Ds9Error("t3", "t3 environment list --json did not print a list", { command: argv.join(" ") });
    const out: T3Environment[] = [];
    for (const item of parsed as unknown[]) {
      if (typeof item !== "object" || item === null) continue;
      const o = item as Record<string, unknown>;
      if (typeof o["environmentId"] !== "string") continue;
      const env: T3Environment = {
        environmentId: o["environmentId"],
        urls: Array.isArray(o["urls"]) ? o["urls"].filter((u): u is string => typeof u === "string") : [],
      };
      if (typeof o["expiresAt"] === "string") env.expiresAt = o["expiresAt"];
      if (typeof o["status"] === "string") env.status = o["status"];
      out.push(env);
    }
    return out;
  }

  async unlink(environmentId: string): Promise<void> {
    const argv = [this.cli, "environment", "unlink", environmentId];
    const r = await this.runner(argv);
    if (r.code !== 0) {
      throw new Ds9Error("t3", `t3 environment unlink exited ${r.code}: ${(r.stderr.trim() !== "" ? r.stderr : r.stdout).trim().slice(-2000)}`, { command: argv.join(" ") });
    }
  }
}
