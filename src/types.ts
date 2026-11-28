export type Network = "open" | "restricted";
export interface Project { kits: string[]; network: Network; allow: string[] }

export type Where = "local" | "cloud";
export interface BoxInfo {
  name: string; where: Where; id: string; status: "running" | "stopped" | "stopping" | "other";
  createdAt?: string; expiresAt?: string; network?: Network;
}
export interface CreateSpec {
  name: string; base: string; kits: string[]; cpus: number; memoryGb: number;
  ttlMs: number; onTimeout: "stop" | "delete"; arch: "arm64" | "amd64"; secrets: string[];
  network: Network; allow: string[]; labels: Record<string, string>;
}
export interface ExecOptions { cwd?: string; env?: Record<string, string>; timeoutMs?: number; input?: string | Uint8Array }
export interface SpawnOptions { cwd?: string; env?: Record<string, string> }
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
  allow(name: string, hosts: string[], opts?: { restart?: boolean }): Promise<void>;
  rules(name: string): Promise<Rules | undefined>; // undefined: this side can't read them now. Any other failure rejects.
  restore(name: string, rules: Rules): Promise<void>; // makes the rules hold on a sandbox that has just arrived
}
