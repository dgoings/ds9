import type { ExecResult, SpawnOptions } from "../types.ts";

// id is "sandboxes/sbx_...". labels: the sandbox's labels, such as ds9 and ds9-agent; left out when it has none. agent: the
// cloud's own record of the agent it runs (core.agent), which sbx sets on a sandbox it moves there and carries back.
export interface CloudSandbox { id: string; displayName: string; status: string; createdAt?: string; expiresAt?: string; labels?: Record<string, string>; agent?: string }
export interface CloudCreate {
  displayName: string; kit?: string; image?: string; imageRef?: string; cpus: number; memoryMib: number;
  timeoutMs: number; onTimeout: "stop" | "delete"; arch: "arm64" | "amd64"; secretIds: string[]; allowNetworks?: string[]; labels: Record<string, string>;
  open?: true; // ask for every host by rule ("**"), not by the account's default policy
  withKit?: string; // the bundled kit a create from a template gets inline: the sandbox's agent's. Claude's when left out
  agent?: string; // the agent the cloud records for the sandbox, which sbx carries across a move. None sent when left out
}
// serviceType: what the secret is for, such as "github". updatedAt: when its material last changed, as the API says it.
export interface CloudSecret { id: string; displayName: string; serviceType?: string; updatedAt?: string }
// A secret attached to a sandbox. id is the secret's ("secrets/…"), as CloudSecret's, and missing when the sandbox gave
// none DS9 can use; serviceType as the sandbox reports it.
export interface AttachedSecret { id?: string; serviceType?: string }
// What a sandbox has attached, and the credential services its kits name (the claude kit names "anthropic" only when a
// Claude sign-in is attached).
export interface Attached { secrets: AttachedSecret[]; kitServices: string[] }
export interface CloudApi {
  create(input: CloudCreate): Promise<CloudSandbox>; // resolves when the sandbox exists, not when it runs
  waitRunning(id: string): Promise<CloudSandbox>; // resolves when the sandbox is running, rejects if it fails to start
  list(): Promise<CloudSandbox[]>;
  image(id: string): Promise<string | undefined>; // the image the sandbox runs from: "images/tmpl_…" for a cloud template. Undefined: none named.
  run(id: string, argv: string[], opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }): Promise<ExecResult>; // truncated when the API cut the output
  spawn(id: string, argv: string[], opts: SpawnOptions): Promise<void>; // starts argv and returns without waiting
  allowed(id: string): Promise<string[] | undefined>; // the hosts in force now. undefined means the API can't read this sandbox's rules because sbx changed them, and nothing else. Any other failure rejects.
  read(id: string, path: string): Promise<Uint8Array>;
  write(id: string, path: string, data: Uint8Array): Promise<void>;
  stop(id: string): Promise<void>; // resolves when stopped
  start(id: string): Promise<void>; // resolves when running, rejects if it ends in another state
  renew(id: string, timeoutMs: number): Promise<void>;
  remove(id: string, opts?: { wait?: boolean }): Promise<void>; // resolves when gone. wait: false resolves once the deletion is accepted
  networkMode(id: string): Promise<string>; // "allowAll" or "denyAll"
  policyLog(id: string): Promise<{ resource: string; decision: string; count: number; reason?: string }[]>;
  secrets(): Promise<CloudSecret[]>;
  attachedSecrets(id: string): Promise<Attached>; // the account's secrets this sandbox has attached. Rejects when it can't tell
  sandboxPolicy(id: string): Promise<{ policyId: string; hosts: string[] } | undefined>;
  setPolicyHosts(policyId: string, hosts: string[]): Promise<void>;
  templateName?(template: string): Promise<string | undefined>; // the name of a cloud template ("images/tmpl_…"), as sbx gave it. Undefined: it has none
  forget?(id: string): void; // drops what this process keeps of the sandbox; the next call gets it afresh. An API that keeps nothing leaves it out
}
