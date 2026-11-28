import { makeDs9, type Ds9, type GitIdentity } from "./core.ts";
import { CloudBackend } from "./cloud/backend.ts";
import type { CloudApi } from "./cloud/api.ts";
import { sdkApi } from "./cloud/sdk.ts";
import { makeMover } from "./local/move.ts";
import { SbxBackend, parseCloudRules } from "./local/sbx.ts";
import { check, spawnRunner, type Runner } from "./proc.ts";
import { findProject, saveAllow } from "./project.ts";
import { snapshot } from "./snapshot.ts";
import { makeSweeper } from "./local/sweep.ts";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface Ds9Options { docker?: { username: string; token: string }; runner?: Runner; cloudApi?: CloudApi }

// The laptop's Git identity, read through the runner. A non-zero exit means "not set", so it is not checked.
export async function machineGitIdentity(runner: Runner): Promise<GitIdentity | undefined> {
  const read = async (key: string): Promise<string> => {
    const r = await runner(["git", "config", "--global", key]);
    return r.code === 0 ? r.stdout.trim() : "";
  };
  const email = await read("user.email");
  if (email === "") return undefined;
  const name = await read("user.name");
  return name === "" ? { email } : { name, email };
}

export function createDs9(options: Ds9Options = {}): Ds9 {
  const runner = options.runner ?? spawnRunner;
  const api = options.cloudApi ?? (options.docker !== undefined ? sdkApi(options.docker) : undefined);
  const local = new SbxBackend(runner);
  const cloud = api === undefined ? undefined : new CloudBackend(api, {
    cliAllow: async (name, hosts) => {
      await check(runner, "allow", ["sbx", "--cloud", "policy", "allow", "network", "--sandbox", name, hosts.join(",")]);
    },
    cliRules: async name => {
      const r = await check(runner, "rules", ["sbx", "--cloud", "policy", "ls", name, "--format", "json"]);
      return parseCloudRules(r.stdout);
    },
  });
  const ds9 = makeDs9({
    local,
    ...(cloud === undefined ? {} : { cloud }),
    project: findProject,
    saveAllow,
    gitIdentity: () => machineGitIdentity(runner),
    claudeSignIn: async () => {
      const r = await runner(["sbx", "secret", "ls", "--service", "anthropic", "-q"]);
      return r.code === 0 && r.stdout.trim() !== "";
    },
    kitPath: (dir, entry) => resolve(dir, entry),
    snapshot: dir => snapshot(dir, runner),
    move: makeMover({ runner, local, cloud }),
  });
  return { ...ds9, sweep: makeSweeper({ ds9, runner, home: process.env.DS9_HOME ?? join(homedir(), ".ds9") }) };
}

export { Ds9Error } from "./errors.ts";
export type { Ds9, CreateOptions, RunOptions, RunOutcome, GitIdentity } from "./core.ts";
export type { Box, BoxTools, MoveOptions, MoveReport, RemoveReport } from "./box.ts";
export type { AgentRun, AgentOptions, AgentStatus, AgentMessage } from "./agent.ts";
export type { Proc, ProcState, ProcInfo, OutputPage, Signal, StartOptions } from "./runs.ts";
export type { BoxInfo, SweepAction, SweepResult, ExecOptions, ExecResult, NetworkEntry, NetworkLog, Network, Where, Project } from "./types.ts";
