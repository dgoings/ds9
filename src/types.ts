import type { Agent } from "./agents.ts";

export type Network = "open" | "restricted";
export interface Project { kits: string[]; network: Network; allow: string[] }

export type Where = "local" | "cloud";
export interface BoxInfo {
  name: string; where: Where; id: string; status: "running" | "stopped" | "stopping" | "other";
  createdAt?: string; expiresAt?: string; network?: Network;
  lastUsedAt?: string; // local only: sbx's last_used_at
  // The agent it runs: sbx's record on the laptop, the ds9-agent label in the cloud. Left out reads as claude (agentOf):
  // a sandbox DS9 made before it recorded the agent ran Claude.
  agent?: Agent;
  // What the record names in place of an agent DS9 knows, such as a newer DS9's. agent is then left out, and the
  // sandbox runs no agent run (agentOf is undefined).
  agentNamed?: string;
  // Cloud only: false when the cloud keeps no agent of its own for it (an older DS9 made it). sbx would bring it to the
  // laptop as "shell", where no agent signs in, so a move there is refused.
  agentKept?: false;
}
export interface SweepAction {
  kind: "renew" | "stop" | "remove" | "remove-source" | "remove-template" | "upkeep"; name: string; where: Where; reason: string;
  done?: boolean; error?: string;
}
export interface SweepResult { actions: SweepAction[]; warnings: string[]; locked?: true }
export interface CreateSpec {
  name: string; agent: Agent; base: string; kits: string[]; cpus: number; memoryGb: number;
  ttlMs: number; onTimeout: "stop" | "delete"; arch: "arm64" | "amd64"; secrets: string[];
  network: Network; allow: string[]; labels: Record<string, string>;
}
export interface ExecOptions { cwd?: string; env?: Record<string, string>; timeoutMs?: number; input?: string | Uint8Array }
export interface SpawnOptions { cwd?: string; env?: Record<string, string>; label?: string } // label: cloud only (a process label is single-use per sandbox); the laptop ignores it
export interface ExecResult { exitCode: number; stdout: string; stderr: string; truncated?: true } // truncated: the output was cut at a size limit
export interface NetworkEntry { host: string; count: number; reason?: string }
export interface NetworkLog { reached: NetworkEntry[]; blocked: NetworkEntry[] }
export interface Rules { open: boolean; hosts: string[] } // hosts: every host the sandbox's own rules allow, without "**", sorted, none twice
export interface Backend {
  readonly where: Where;
  create(spec: CreateSpec): Promise<BoxInfo>;
  list(): Promise<BoxInfo[]>; // every sandbox on this side whose name starts with "ds9-"
  exec(name: string, argv: string[], opts?: ExecOptions): Promise<ExecResult>; // a non-zero exit is a result, not an error
  readFile(name: string, path: string): Promise<Uint8Array>;
  writeFile(name: string, path: string, data: Uint8Array): Promise<void>;
  spawn(name: string, argv: string[], opts?: SpawnOptions): Promise<void>; // starts argv and returns without waiting. The process outlives this call and its caller.
  stop(name: string): Promise<void>;
  start(name: string): Promise<void>;
  renew(name: string, ttlMs: number): Promise<void>;
  remove(name: string): Promise<void>;
  networkLog(name: string): Promise<NetworkLog>;
  allow(name: string, hosts: string[], opts?: AllowOptions): Promise<void>;
  rules(name: string): Promise<Rules | undefined>; // undefined: this side can't read them now. Any other failure rejects.
  restore(name: string, rules: Rules): Promise<{ restarted: true } | undefined>; // makes the rules hold on a sandbox that has just arrived. restarted: it took a restart
  secretNames?(): Promise<string[]>; // cloud only: the display names and service types of the account's stored secrets, each once
  secrets?(): Promise<{ displayName: string; serviceType?: string }[]>; // cloud only: the account's stored secrets
  // laptop only: denies the tailnet through Docker's proxy to each named sandbox whose rules lack it (src/local/tailnet-deny.ts)
  closeTailnet?(names: string[], opts?: { dryRun?: boolean }): Promise<{ closed: string[]; failed: [name: string, reason: string][] }>;
  forget?(name: string): void; // cloud only: drop the id remembered for this name, as after sbx moved the sandbox behind this backend's back
}

export interface KitSet { template: string; warnings: string[] } // template: "images/tmpl_…"
// The cloud template each kit set was built into, kept on this laptop. find never rejects: a record it can't read is empty.
// A kit set it can't key (a kit that isn't a folder here) is never found, and saving or forgetting it does nothing.
// agent: the base the kits were built on, which is part of the key.
export interface KitTemplates {
  find(agent: Agent, kits: string[], size: { cpus?: number; memoryGb?: number }): Promise<string | undefined>;
  save(agent: Agent, kits: string[], size: { cpus?: number; memoryGb?: number }, template: string): Promise<void>;
  forget(agent: Agent, kits: string[], size: { cpus?: number; memoryGb?: number }): Promise<void>;
}

// sbx's sign-ins for one agent, the only ones DS9 uses (src/signin.ts, ds9 login status).
export interface AgentSignIns {
  // names: sbx's stored sign-ins for the agent on the laptop. error: they could not be listed.
  laptop: { names: string[] } | { error: string };
  // sbx: the account has sbx's own cloud sign-in for the agent (docker-sbx:anthropic or docker-sbx:openai). others: its
  // sign-ins for the agent's service that aren't sbx's. old (Claude only): one of them is ds9-claude, which an older DS9
  // stored.
  cloud: { sbx: boolean; others: string[]; old?: boolean } | { error: string } | { none: "no Docker token" };
}
export type SignInStatus = Record<Agent, AgentSignIns>;
export interface SignIns {
  status(): Promise<SignInStatus>;
  // Why the agent in this sandbox has no sign-in DS9 lets it use; undefined when it has sbx's.
  problem(agent: Agent, where: Where, box: { name: string; id: string }): Promise<string | undefined>;
}

// restart: may restart the sandbox to put the hosts in force. signal: stops a wait for the cloud to put them in force.
// waiting: told once, when allow starts such a wait.
export interface AllowOptions { restart?: boolean; signal?: AbortSignal; waiting?: (text: string) => void }
