import { makeDs9, movedHook, type Ds9, type GitIdentity, type Layer } from "./core.ts";
import { CloudBackend } from "./cloud/backend.ts";
import type { CloudApi } from "./cloud/api.ts";
import { sdkApi } from "./cloud/sdk.ts";
import { makeMover } from "./local/move.ts";
import { SbxBackend, execResult, parseCloudRules } from "./local/sbx.ts";
import { check, spawnRunner, type Runner } from "./proc.ts";
import { findProject, saveAllow } from "./project.ts";
import { snapshot } from "./snapshot.ts";
import { makeSweeper } from "./local/sweep.ts";
import { repoProject } from "./local/repokits.ts";
import { buildKitSet, templateAgent } from "./local/kitset.ts";
import { kitTemplates } from "./local/kitrecord.ts";
import { TailscaleApi, type TailscaleCredentials } from "./tailnet/api.ts";
import { tailnetLayer } from "./tailnet/layer.ts";
import { t3Layer } from "./t3/layer.ts";
import { T3 } from "./t3/t3.ts";
import { Ds9Error } from "./errors.ts";
import { signIns, signInCheck } from "./signin.ts";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface Ds9Options {
  docker?: { username: string; token: string }; runner?: Runner; cloudApi?: CloudApi;
  // The tailnet layer. The credentials are read only when a layer needs them.
  tailnet?: { credentials: () => Promise<TailscaleCredentials | undefined>; fetch?: typeof fetch };
  // The T3 layer, with the path of the laptop's T3 CLI. It needs the tailnet layer. Its threads sign in with sbx's
  // sign-in, as agent runs do (see src/signin.ts).
  t3?: { cli: string };
  // More layers, added after the built-in ones in this order.
  layers?: Record<string, Layer>;
  // DS9's own folder: DS9_HOME, else ~/.ds9.
  home?: string;
}

// This package's tailnet kit, from src/ or dist/.
const TAILNET_KIT = fileURLToPath(new URL("../kits/tailnet", import.meta.url));
// The kits of the T3 layer, the same way.
const BASE_KIT = fileURLToPath(new URL("../kits/base", import.meta.url));
const T3_KIT = fileURLToPath(new URL("../kits/t3", import.meta.url));

// One API for the life of the entry, so its token is kept between calls. Undefined while there are no credentials.
function tailnetApi(options: NonNullable<Ds9Options["tailnet"]>): () => Promise<TailscaleApi | undefined> {
  let api: TailscaleApi | undefined;
  return async () => {
    if (api !== undefined) return api;
    const credentials = await options.credentials();
    if (credentials === undefined) return undefined;
    api = new TailscaleApi(async () => credentials, options.fetch);
    return api;
  };
}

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
  if (options.t3 !== undefined && options.tailnet === undefined) throw new Ds9Error("t3", "the t3 layer needs tailnet credentials");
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
    // The API's run takes no stdin, so an exec with input goes through sbx.
    cliExec: async (name, argv, opts) => {
      const r = await runner(["sbx", "--cloud", "exec", "-i", ...(opts.cwd === undefined ? [] : ["-w", opts.cwd]), name, "--", ...argv],
        { input: opts.input, ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) });
      return execResult(r, name, argv, opts.timeoutMs, `sbx --cloud exec ${name} -- ${argv[0]}`);
    },
  });
  const layers: Record<string, Layer> = {
    ...(options.tailnet === undefined ? {} : { tailnet: tailnetLayer({ api: tailnetApi(options.tailnet), kit: TAILNET_KIT }) }),
    ...(options.t3 === undefined ? {} : { t3: t3Layer({ t3: new T3(runner, options.t3.cli), runner, kits: [BASE_KIT, T3_KIT] }) }),
    ...options.layers,
  };
  const home = options.home ?? process.env.DS9_HOME ?? join(homedir(), ".ds9");
  const signIn = { ...(api === undefined ? {} : { api }), runner };
  const ds9 = makeDs9({
    local,
    ...(cloud === undefined ? {} : { cloud }),
    project: findProject,
    saveAllow,
    gitIdentity: () => machineGitIdentity(runner),
    signIn: (agent, where, box) => signInCheck(signIn, agent, where, box),
    ...(api?.templateName === undefined ? {} : { templateAgent: async (template: string) => templateAgent(await api.templateName!(template)) }),
    kitPath: (dir, entry) => resolve(dir, entry),
    repoProject: (repo, ref, opts) => repoProject({ runner, home }, repo, ref, opts),
    snapshot: dir => snapshot(dir, runner),
    move: makeMover({ runner, local, cloud, after: movedHook(layers) }),
    layers,
    ...(api === undefined ? {} : { buildKits: (kits, o) => buildKitSet({ runner, api }, kits, o) }),
    // A template belongs to one Docker account, so the record is kept only when the account is known.
    ...(api === undefined || options.docker === undefined ? {} : { kitTemplates: kitTemplates({ home, account: options.docker.username }) }),
  });
  return { ...ds9, sweep: makeSweeper({ ds9, runner, home, closeTailnet: (names, o) => local.closeTailnet(names, o) }), signIns: signIns(signIn) };
}

export { Ds9Error, NoSignIn } from "./errors.ts";
export { AGENTS, AGENT, agentOf, isAgent, type Agent } from "./agents.ts";
export type { Ds9, CreateOptions, RunOptions, RunOutcome, GitIdentity, Layer } from "./core.ts";
export type { Box, BoxTools, MoveOptions, MoveReport, RemoveReport } from "./box.ts";
export type { SignIns, SignInStatus, AgentSignIns } from "./signin.ts";
export type { AgentRun, AgentOptions, AgentStatus, AgentMessage } from "./agent.ts";
export type { Proc, ProcState, ProcInfo, OutputPage, Signal, StartOptions } from "./runs.ts";
export type { BoxInfo, SweepAction, SweepResult, ExecOptions, ExecResult, NetworkEntry, NetworkLog, Network, Where, Project } from "./types.ts";
