import type { ProcOptions, RunResult, Runner } from "../src/proc.ts";
import type { Attached, AttachedSecret, CloudApi, CloudCreate, CloudSandbox, CloudSecret, OAuthSecretInput } from "../src/cloud/api.ts";
import { SandboxGone } from "../src/errors.ts";
import type { Backend, BoxInfo, CreateSpec, ExecOptions, ExecResult, Network, NetworkLog, Rules, SpawnOptions, Where } from "../src/types.ts";

export type FakeAnswer = Partial<RunResult> | ((argv: string[], opts?: ProcOptions) => Partial<RunResult>);

export class FakeRunner {
  calls: { argv: string[]; opts?: ProcOptions }[] = [];
  private answers: [string[], FakeAnswer][];

  constructor(answers: [prefix: string[], answer: FakeAnswer][] = []) {
    this.answers = [...answers];
  }

  run: Runner = async (argv, opts) => {
    this.calls.push(opts === undefined ? { argv } : { argv, opts });
    const i = this.answers.findIndex(([prefix]) => prefix.every((p, n) => argv[n] === p));
    let partial: Partial<RunResult> = {};
    if (i >= 0) {
      const [, answer] = this.answers.splice(i, 1)[0]!;
      partial = typeof answer === "function" ? answer(argv, opts) : answer;
    }
    return { code: 0, stdout: "", stderr: "", ...partial };
  };
}

export class FakeCloudApi implements CloudApi {
  sandboxes: CloudSandbox[] = [];
  calls: [method: string, ...args: unknown[]][] = [];
  fail: Partial<Record<keyof CloudApi, Error>> = {};
  runAnswer: Partial<ExecResult> = {};
  modes: Record<string, string> = {};
  defaultMode = "allowAll";
  log: { resource: string; decision: string; count: number; reason?: string }[] = [];
  secretList: CloudSecret[] = [];
  attached: Record<string, AttachedSecret[]> = {}; // each sandbox's attached secrets, by sandbox id: none when missing
  kitServices: Record<string, string[]> = {}; // the credential services each sandbox's kits name, by sandbox id: none when missing
  policy: { policyId: string; hosts: string[] } | undefined = undefined;
  allowedHosts: string[] | undefined = [];
  images: Record<string, string> = {};
  gone = new Set<string>(); // ids a call rejects with SandboxGone, as the SDK's get by id does for a sandbox no longer there

  // networkMode and waitRunning are steps create makes on every sandbox: they are answered but not recorded,
  // so `calls` shows what a test did, not what the backend checked afterwards.
  private note(method: keyof CloudApi, ...args: unknown[]): void {
    this.calls.push([method, ...args]);
    if (typeof args[0] === "string" && this.gone.has(args[0]) && method !== "setPolicyHosts") throw new SandboxGone(args[0]);
    const err = this.fail[method];
    if (err !== undefined) throw err;
  }

  async create(input: CloudCreate): Promise<CloudSandbox> {
    this.note("create", input);
    const sandbox: CloudSandbox = { id: `sandboxes/${input.displayName}`, displayName: input.displayName, status: "running" };
    this.sandboxes.push(sandbox);
    // The cloud attaches the secrets named at create, and reports each with its service type.
    if (input.secretIds.length > 0) {
      this.attached[sandbox.id] = input.secretIds.map(id => {
        const serviceType = this.secretList.find(s => s.id === id)?.serviceType;
        return serviceType === undefined ? { id } : { id, serviceType };
      });
    }
    return sandbox;
  }
  async waitRunning(id: string): Promise<CloudSandbox> {
    const err = this.fail.waitRunning;
    if (err !== undefined) throw err;
    return this.sandboxes.find(s => s.id === id) ?? { id, displayName: id, status: "running" };
  }
  async list(): Promise<CloudSandbox[]> { this.note("list"); return [...this.sandboxes]; }
  async image(id: string): Promise<string | undefined> { this.note("image", id); return this.images[id]; }
  async run(id: string, argv: string[], opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }): Promise<ExecResult> {
    this.note("run", id, argv, opts);
    return { exitCode: 0, stdout: "", stderr: "", ...this.runAnswer };
  }
  async spawn(id: string, argv: string[], opts: SpawnOptions): Promise<void> { this.note("spawn", id, argv, opts); }
  async allowed(id: string): Promise<string[] | undefined> { this.note("allowed", id); return this.allowedHosts === undefined ? undefined : [...this.allowedHosts]; }
  async read(id: string, path: string): Promise<Uint8Array> { this.note("read", id, path); return new Uint8Array(); }
  async write(id: string, path: string, data: Uint8Array): Promise<void> { this.note("write", id, path, data); }
  async stop(id: string): Promise<void> { this.note("stop", id); this.setStatus(id, "stopped"); }
  async start(id: string): Promise<void> { this.note("start", id); this.setStatus(id, "running"); }
  async renew(id: string, timeoutMs: number): Promise<void> { this.note("renew", id, timeoutMs); }
  async remove(id: string, opts?: { wait?: boolean }): Promise<void> {
    if (this.gone.has(id)) { this.calls.push(["remove", id]); return; } // as the SDK's remove: an id that names nothing counts as removed
    if (opts === undefined) this.note("remove", id); else this.note("remove", id, opts);
    this.sandboxes = this.sandboxes.filter(s => s.id !== id);
  }
  async networkMode(id: string): Promise<string> {
    const err = this.fail.networkMode;
    if (err !== undefined) throw err;
    return this.modes[id] ?? this.defaultMode;
  }
  async policyLog(id: string): Promise<{ resource: string; decision: string; count: number; reason?: string }[]> { this.note("policyLog", id); return [...this.log]; }
  private saves = 0;
  async secrets(): Promise<CloudSecret[]> { this.note("secrets"); return [...this.secretList]; }
  async attachedSecrets(id: string): Promise<Attached> {
    this.note("attachedSecrets", id);
    return { secrets: [...(this.attached[id] ?? [])], kitServices: [...(this.kitServices[id] ?? [])] };
  }
  async saveSecret(input: OAuthSecretInput, id?: string): Promise<CloudSecret> {
    this.note("saveSecret", input, id);
    // The API stamps each save: the time the secret's material changed.
    const row: CloudSecret = { id: id ?? `secrets/${input.displayName}`, displayName: input.displayName, serviceType: input.serviceType, updatedAt: new Date(Date.UTC(2026, 11, 3, 0, 0, ++this.saves)).toISOString() };
    this.secretList = [...this.secretList.filter(s => s.id !== row.id), row];
    return row;
  }
  async removeSecret(id: string): Promise<void> { this.note("removeSecret", id); this.secretList = this.secretList.filter(s => s.id !== id); }
  async sandboxPolicy(id: string): Promise<{ policyId: string; hosts: string[] } | undefined> { this.note("sandboxPolicy", id); return this.policy; }
  async setPolicyHosts(policyId: string, hosts: string[]): Promise<void> { this.note("setPolicyHosts", policyId, hosts); }
  forgotten: string[] = []; // ids forget was called with: kept apart from calls, which is what a test did
  forget(id: string): void { this.forgotten.push(id); }

  private setStatus(id: string, status: string): void {
    for (const s of this.sandboxes) if (s.id === id) s.status = status;
  }
}

export class FakeBackend implements Backend {
  readonly where: Where;
  boxes: BoxInfo[] = [];
  calls: [method: string, ...args: unknown[]][] = [];
  fail: Partial<Record<keyof Backend, Error>> = {};
  log: NetworkLog = { reached: [], blocked: [] };
  logs: NetworkLog[] = [];
  files: Map<string, Uint8Array> = new Map();
  createNetwork: Network | undefined = undefined;
  execAnswers: (ExecResult | Error)[] = [];
  // Answers an exec by its command, for steps that run at once and so in no fixed order. Undefined: the next of execAnswers.
  execBy: ((argv: string[], opts?: ExecOptions) => ExecResult | Error | undefined) | undefined = undefined;
  ruleSet: Rules | undefined = undefined;
  restoreRestarts = false; // restore says it restarted the sandbox, as the cloud's does under Docker governance
  secretNames?: () => Promise<string[]>; // set by a test: only the cloud's real backend has it
  secrets?: () => Promise<{ displayName: string; serviceType?: string }[]>; // set by a test: only the cloud's real backend has it
  closeTailnet?: (names: string[], opts?: { dryRun?: boolean }) => Promise<{ closed: string[]; failed: [string, string][] }>; // the laptop's only
  tailnetFailed: [string, string][] = []; // what closeTailnet reports as failed

  private holds: { method: keyof Backend; when: (args: unknown[]) => boolean; arrived: () => void; gate: Promise<Error | undefined> }[] = [];

  constructor(where: Where) {
    this.where = where;
    if (where === "local") {
      this.closeTailnet = async (names, opts) => {
        this.note("closeTailnet", names, ...(opts === undefined ? [] : [opts]));
        return { closed: names.filter(n => !this.tailnetFailed.some(([f]) => f === n)), failed: this.tailnetFailed };
      };
    }
  }

  // The next call to `method` whose arguments match waits until `release`; `reached` resolves when that call arrives.
  // `release(err)` makes the held call reject with err.
  hold(method: keyof Backend, when: (args: unknown[]) => boolean = () => true): { reached: Promise<void>; release: (err?: Error) => void } {
    let arrived!: () => void;
    let release!: (err?: Error) => void;
    const reached = new Promise<void>(r => { arrived = r; });
    const gate = new Promise<Error | undefined>(r => { release = r; });
    this.holds.push({ method, when, arrived, gate });
    return { reached, release };
  }

  private async held(method: keyof Backend, ...args: unknown[]): Promise<void> {
    const i = this.holds.findIndex(h => h.method === method && h.when(args));
    if (i < 0) return;
    const [h] = this.holds.splice(i, 1);
    h!.arrived();
    const err = await h!.gate;
    if (err !== undefined) throw err;
  }

  private note(method: keyof Backend, ...args: unknown[]): void {
    this.calls.push([method, ...args]);
    const err = this.fail[method];
    if (err !== undefined) throw err;
  }

  async create(spec: CreateSpec): Promise<BoxInfo> {
    this.note("create", spec);
    await this.held("create", spec);
    const info: BoxInfo = { name: spec.name, where: this.where, id: spec.name, status: "running", network: this.createNetwork ?? spec.network };
    this.boxes.push(info);
    return info;
  }
  async list(): Promise<BoxInfo[]> { this.note("list"); return [...this.boxes]; }
  async exec(name: string, argv: string[], opts?: ExecOptions): Promise<ExecResult> {
    this.note("exec", name, argv, opts);
    await this.held("exec", name, argv, opts);
    const answer = this.execBy?.(argv, opts) ?? this.execAnswers.shift();
    if (answer instanceof Error) throw answer;
    return answer ?? { exitCode: 0, stdout: "", stderr: "" };
  }
  async rules(name: string): Promise<Rules | undefined> { this.note("rules", name); return this.ruleSet; }
  // Like sbx's allow, putting rules back only ever opens a sandbox: it never closes one.
  async restore(name: string, rules: Rules): Promise<{ restarted: true } | undefined> {
    this.note("restore", name, rules);
    if (rules.open) for (const b of this.boxes) if (b.name === name) b.network = "open";
    return this.restoreRestarts ? { restarted: true } : undefined;
  }
  async spawn(name: string, argv: string[], opts?: SpawnOptions): Promise<void> { this.note("spawn", name, argv, opts); }
  async readFile(name: string, path: string): Promise<Uint8Array> {
    this.note("readFile", name, path);
    const data = this.files.get(path);
    if (data === undefined) throw new Error(`no such file: ${path}`);
    return data;
  }
  async writeFile(name: string, path: string, data: Uint8Array): Promise<void> {
    this.note("writeFile", name, path, data);
    await this.held("writeFile", name, path, data);
    this.files.set(path, data);
  }
  async stop(name: string): Promise<void> { this.note("stop", name); this.setStatus(name, "stopped"); }
  async start(name: string): Promise<void> { this.note("start", name); this.setStatus(name, "running"); }
  async renew(name: string, ttlMs: number): Promise<void> { this.note("renew", name, ttlMs); }
  async remove(name: string): Promise<void> {
    this.note("remove", name);
    await this.held("remove", name);
    this.boxes = this.boxes.filter(b => b.name !== name);
  }
  async networkLog(name: string): Promise<NetworkLog> { this.note("networkLog", name); await this.held("networkLog", name); return this.logs.shift() ?? this.log; }
  async allow(name: string, hosts: string[], opts?: { restart?: boolean }): Promise<void> {
    this.note("allow", name, hosts, ...(opts === undefined ? [] : [opts]));
  }

  private setStatus(name: string, status: BoxInfo["status"]): void {
    for (const b of this.boxes) if (b.name === name) b.status = status;
  }
}
