export type Network = "open" | "restricted";
export interface Project { kits: string[]; network: Network; allow: string[] }

export type Where = "local" | "cloud";
export interface BoxInfo {
  name: string; where: Where; id: string; status: "running" | "stopped" | "stopping" | "other";
  createdAt?: string; expiresAt?: string; network?: Network;
  lastUsedAt?: string; // local only: sbx's last_used_at
}
export interface SweepAction {
  kind: "renew" | "stop" | "remove" | "remove-source" | "remove-template" | "upkeep"; name: string; where: Where; reason: string;
  done?: boolean; error?: string;
}
export interface SweepResult { actions: SweepAction[]; warnings: string[]; locked?: true }
export interface CreateSpec {
  name: string; base: string; kits: string[]; cpus: number; memoryGb: number;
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
export interface KitTemplates {
  find(kits: string[], size: { cpus?: number; memoryGb?: number }): Promise<string | undefined>;
  save(kits: string[], size: { cpus?: number; memoryGb?: number }, template: string): Promise<void>;
  forget(kits: string[], size: { cpus?: number; memoryGb?: number }): Promise<void>;
}

// The Claude sign-in DS9 stores in the Docker cloud account for T3 threads (src/signin.ts, ds9 claude).
// others: the account's Claude sign-ins DS9 didn't store, such as sbx's own login. DS9 never attaches them at create; a
// sandbox moved to the cloud may take them (not measured).
// sbx: the account has sbx's own cloud sign-in, which cloud sandboxes DS9 makes use in place of DS9's. others: the
// account's Claude sign-ins that are neither DS9's nor sbx's.
export interface StoreReport { secret: string; replaced: boolean; storedAt: string; expiresAt: string; laptop: "environment"; others: string[]; sbx: boolean }
export interface SignInStatus {
  // names: the account's Claude sign-ins; others: those DS9 didn't store. fromHere: DS9's is the one this laptop stored,
  // when both times are known.
  // sbx: sbx's own cloud sign-in (docker-sbx:anthropic) is there; others: those neither DS9 nor sbx stored.
  cloud: { names: string[]; ds9: boolean; sbx: boolean; others: string[]; fromHere?: boolean } | { error: string } | { none: "no Docker token" };
  record?: { storedAt: string; expiresAt: string };
  token: "matches" | "differs" | "none"; // the token DS9 finds now, against the record
  // way: what laptop sandboxes use, sbx's stored sign-in or the token in the environment. names: sbx's stored sign-ins
  // on the laptop. error: sbx's could not be listed.
  laptop: { way: "sbx" | "environment"; sbxSignIn: boolean; names: string[]; error?: string };
}
// What the sign-in check says before an agent run: a refusal (why it must not run), a warning to go on with the token,
// { use: "sbx" } to run with sbx's stored sign-in and no token, or undefined to go on with the token.
export type SignInCheck = string | { warning: string } | { use: "sbx" } | undefined;
export interface ClaudeSignIns {
  store(token: string): Promise<StoreReport>;
  status(token: string | undefined): Promise<SignInStatus>;
  remove(): Promise<{ removed: string[]; record: boolean }>;
}

// restart: may restart the sandbox to put the hosts in force. signal: stops a wait for the cloud to put them in force.
// waiting: told once, when allow starts such a wait.
export interface AllowOptions { restart?: boolean; signal?: AbortSignal; waiting?: (text: string) => void }
