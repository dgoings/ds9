import { makeDs9, type Ds9 } from "../core.ts";
import { CloudBackend } from "./backend.ts";
import type { CloudApi } from "./api.ts";
import { sdkApi } from "./sdk.ts";

export function createCloud(options: { docker: { username: string; token: string } } | { api: CloudApi }): Ds9 {
  const api = "api" in options ? options.api : sdkApi(options.docker);
  return makeDs9({ cloud: new CloudBackend(api) });
}

export { Ds9Error } from "../errors.ts";
export type { Ds9, CreateOptions, RunOptions, RunOutcome, GitIdentity } from "../core.ts";
export type { Box, BoxTools, RemoveReport } from "../box.ts";
export type { AgentRun, AgentOptions, AgentStatus, AgentMessage } from "../agent.ts";
export type { Proc, ProcState, ProcInfo, OutputPage, Signal, StartOptions } from "../runs.ts";
export type { BoxInfo, ExecOptions, ExecResult, NetworkEntry, NetworkLog, Network, Where, Project } from "../types.ts";
