import { Ds9Error, isSandboxGone } from "../errors.ts";
import { mergeEntries } from "../netlog.ts";
import { timed } from "../timing.ts";
import type { AllowOptions, Backend, BoxInfo, CreateSpec, ExecOptions, ExecResult, Network, NetworkLog, Rules, SpawnOptions } from "../types.ts";
import type { CloudApi, CloudCreate, CloudSandbox, CloudSecret } from "./api.ts";
import { AGENT, AGENT_RECORD, isAgent, recordedAgent, SHELL } from "../agents.ts";

// The label that records a cloud sandbox's agent, beside ds9: "1" (docs/superpowers/specs/2026-12-04-ds9-codex-design.md).
export const AGENT_LABEL = "ds9-agent";

// sbx 0.55 refuses any change to one cloud sandbox's rules once the account's network policy is in Docker governance. The
// API can still edit the sandbox's own governance policy: the cloud puts the edit in force within 0.5 to 5 minutes, or at
// once on a restart (docs/spikes.md, "Cloud network rules under Docker governance").
const GOVERNED = /network policy is in Docker governance/i;
const IN_FORCE_EVERY_MS = 10_000;
const IN_FORCE_WITHIN_MS = 8 * 60_000;

const status = (s: string): BoxInfo["status"] => (s === "running" || s === "stopped" || s === "stopping" ? s : "other");
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function call<T>(step: string, what: string, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    if (e instanceof Ds9Error) throw e;
    throw new Ds9Error(step, `${what} failed: ${message(e)}`, { cause: e });
  }
}

// The stored secret a name stands for: the one with that display name, or else the one for that service.
// `sbx --cloud secret set github` stores "docker-sbx:github" with the service type "github" (docs/spikes.md, 2026-11-29).
export function pickSecret(known: CloudSecret[], name: string): { id: string; displayName: string } {
  const named = known.find(s => s.displayName === name);
  const hits = named !== undefined ? [named] : known.filter(s => s.serviceType === name);
  if (hits.length > 1) {
    throw new Ds9Error("create", `${hits.length} secrets in the Docker account are for ${name}: ${hits.map(s => s.displayName).join(", ")}. Give one by its name.`);
  }
  const found = hits[0];
  if (found === undefined) {
    throw new Ds9Error("create", name === "github"
      ? `no secret named ${name} in the Docker account. Store one: gh auth token | sbx --cloud secret set github`
      : `no secret named ${name} in the Docker account`);
  }
  return { id: found.id, displayName: found.displayName };
}

// An exec with stdin, through sbx: the API's run takes none.
export type CliExec = (name: string, argv: string[], opts: { cwd?: string; timeoutMs?: number; input: string | Uint8Array }) => Promise<ExecResult>;

export class CloudBackend implements Backend {
  readonly where = "cloud" as const;
  private api: CloudApi;
  private cliAllow: ((name: string, hosts: string[]) => Promise<void>) | undefined;

  private cliRules: ((name: string) => Promise<Rules | undefined>) | undefined;

  private cliExec: CliExec | undefined;

  private sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private now: () => number;

  // Each sandbox's id by name, for this process only: a name is looked up by listing the whole account, so it is
  // looked up once (docs/spikes.md, "Where create spends its time"). create and list fill it. rm, stop, forget and
  // a call that finds the id gone clear a name.
  private ids = new Map<string, string>();

  constructor(api: CloudApi, opts: {
    cliAllow?: (name: string, hosts: string[]) => Promise<void>; cliRules?: (name: string) => Promise<Rules | undefined>; cliExec?: CliExec;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; now?: () => number;
  } = {}) {
    this.api = api;
    this.cliAllow = opts.cliAllow;
    this.cliRules = opts.cliRules;
    this.cliExec = opts.cliExec;
    // Ends early when the signal fires, and clears its timer then, so an interrupted wait doesn't hold the process.
    this.sleep = opts.sleep ?? ((ms, signal) => new Promise<void>(r => {
      if (signal?.aborted === true) { r(); return; }
      const done = () => { clearTimeout(t); r(); };
      const t = setTimeout(() => { signal?.removeEventListener("abort", done); r(); }, ms);
      signal?.addEventListener("abort", done, { once: true });
    }));
    this.now = opts.now ?? Date.now;
  }

  // Through sbx: true when sbx changed the rules, false when sbx refused because the account is in Docker governance.
  private async bySbx(step: string, what: string, name: string, hosts: string[]): Promise<boolean> {
    try { await this.cliAllow!(name, hosts); return true; } catch (e) {
      if (GOVERNED.test(message(e))) return false;
      if (e instanceof Ds9Error) throw e;
      throw new Ds9Error(step, `${what} failed: ${message(e)}`, { cause: e });
    }
  }

  // Adds hosts to the sandbox's own governance policy. Nothing is in force until the cloud applies it, or a restart.
  private async addToOwnPolicy(step: string, name: string, id: string, hosts: string[]): Promise<void> {
    const policy = await call(step, `reading the rules of ${name}`, () => this.api.sandboxPolicy(id));
    if (policy === undefined) {
      throw new Ds9Error(step, `${name} has no rules of its own in the Docker account to change (an open sandbox has none), so nothing was changed`);
    }
    // Read, then write the whole list: two allows on one sandbox at the same moment can lose one's hosts. Accepted, as
    // DS9 runs one command per sandbox at a time in practice; the loser's wait then times out and says to try again.
    await call(step, `changing the rules of ${name}`, () => this.api.setPolicyHosts(policy.policyId, [...new Set([...policy.hosts, ...hosts])]));
  }

  async create(spec: CreateSpec): Promise<BoxInfo> {
    if (spec.kits.length > 0) {
      throw new Ds9Error("create", `the cloud can't build kits. On a laptop with sbx, build them into a template with ds9 kit build --push --agent ${spec.agent}, then pass its name as the base`);
    }
    let secretIds: string[] = [];
    if (spec.secrets.length > 0) {
      const known = await call("create", "listing secrets", () => this.api.secrets());
      secretIds = spec.secrets.map(name => pickSecret(known, name).id);
    }
    const input: CloudCreate = {
      displayName: spec.name, cpus: spec.cpus, memoryMib: spec.memoryGb * 1024,
      timeoutMs: spec.ttlMs, onTimeout: spec.onTimeout, arch: spec.arch, secretIds,
      labels: { ...spec.labels, ds9: "1", [AGENT_LABEL]: spec.agent }, agent: spec.agent, withKit: AGENT[spec.agent].base,
    };
    if (!spec.base.includes("/")) input.kit = spec.base;
    else if (spec.base.startsWith("images/")) input.image = spec.base;
    else input.imageRef = spec.base;
    if (spec.network === "restricted") input.allowNetworks = spec.allow;
    else input.open = true;

    const created = await timed("cloud api create", () => call("create", `creating ${spec.name}`, () => this.api.create(input)));
    let made: CloudSandbox;
    try {
      made = await timed("cloud wait running", () => this.api.waitRunning(created.id));
    } catch (e) {
      let leftBehind: string[] | undefined;
      try { await this.api.remove(created.id); } catch { leftBehind = [`cloud sandbox ${spec.name}`]; }
      throw new Ds9Error("create", `${spec.name} was created but didn't start: ${message(e)}`, { ...(leftBehind === undefined ? {} : { leftBehind }), cause: e });
    }
    this.ids.set(spec.name, made.id);
    const box: BoxInfo = { name: spec.name, where: "cloud", id: made.id, status: status(made.status), agent: spec.agent };
    if (made.createdAt !== undefined) box.createdAt = made.createdAt;
    if (made.expiresAt !== undefined) box.expiresAt = made.expiresAt;
    if (spec.network === "restricted") box.network = "restricted";
    else {
      // The account's default policy may not be "Open": report what is in force, so the caller can warn.
      const mode = await timed("cloud network mode", () => this.mode(made.id));
      if (mode !== undefined) box.network = mode;
    }
    return box;
  }

  // What the account's stored secrets are called and what they are for. A sandbox that arrives by a move takes these.
  async secretNames(): Promise<string[]> {
    const known = await call("secrets", "listing secrets", () => this.api.secrets());
    return [...new Set(known.flatMap(s => [s.displayName, s.serviceType]).filter((n): n is string => n !== undefined && n !== ""))];
  }

  async secrets(): Promise<{ displayName: string; serviceType?: string }[]> {
    return (await call("secrets", "listing secrets", () => this.api.secrets())).map(s => ({ displayName: s.displayName, ...(s.serviceType === undefined ? {} : { serviceType: s.serviceType }) }));
  }

  private async mode(id: string): Promise<Network | undefined> {
    try {
      const m = await this.api.networkMode(id);
      return m === "allowAll" ? "open" : m === "denyAll" ? "restricted" : undefined;
    } catch { return undefined; }
  }

  async list(): Promise<BoxInfo[]> {
    const all = await call("list", "listing sandboxes", () => this.api.list());
    this.learn(all);
    return Promise.all(all.filter(s => s.displayName.startsWith("ds9-")).map(async (s): Promise<BoxInfo> => {
      const box: BoxInfo = { name: s.displayName, where: "cloud", id: s.id, status: status(s.status) };
      // The label DS9 gave it, else the cloud's own record: a sandbox sbx moved here has no labels, and sbx records the
      // agent it ran on the laptop. One with neither was made before DS9 recorded the agent, for Claude. One DS9 doesn't
      // know is left out.
      const named = s.labels?.[AGENT_LABEL] ?? s.agent;
      if (named === undefined) box.agent = "claude";
      else if (isAgent(named)) box.agent = named;
      else box.agentNamed = named;
      if (s.agent === undefined) box.agentKept = false;
      // "shell": it went to the laptop from a cloud sandbox that kept no agent, and came back. DS9's own record of it
      // is read in a running one; a stopped one isn't started for it.
      if (box.agentNamed === SHELL && box.status === "running") {
        const agent = await this.api.run(s.id, ["cat", AGENT_RECORD], { timeoutMs: 30_000 }).then(recordedAgent, () => undefined);
        if (agent !== undefined) { box.agent = agent; delete box.agentNamed; }
      }
      if (s.createdAt !== undefined) box.createdAt = s.createdAt;
      if (s.expiresAt !== undefined) box.expiresAt = s.expiresAt;
      if (box.status === "running") {
        const mode = await this.mode(s.id);
        if (mode !== undefined) box.network = mode;
      }
      return box;
    }));
  }

  // A listing is the whole account, so it replaces every id: a name it shows once gets that id, and any other is dropped.
  // The API drops what it keeps of an id that leaves, as forget does.
  private learn(all: CloudSandbox[]): void {
    const seen = new Map<string, number>();
    for (const s of all) seen.set(s.displayName, (seen.get(s.displayName) ?? 0) + 1);
    const before = [...this.ids.values()];
    this.ids.clear();
    for (const s of all) if (seen.get(s.displayName) === 1) this.ids.set(s.displayName, s.id);
    const now = new Set(this.ids.values());
    for (const id of before) if (!now.has(id)) this.api.forget?.(id);
  }

  // Drops what this backend knows of a name's id, and what the API keeps of that sandbox. A move calls it: sbx moves
  // a sandbox without this backend.
  forget(name: string): void {
    const id = this.ids.get(name);
    if (id !== undefined) this.api.forget?.(id);
    this.ids.delete(name);
  }

  private async find(step: string, name: string): Promise<string> {
    const all = await call(step, "listing sandboxes", () => this.api.list());
    this.learn(all);
    const hits = all.filter(s => s.displayName === name);
    if (hits.length === 0) throw new Ds9Error(step, `no cloud sandbox named ${name}`);
    if (hits.length > 1) throw new Ds9Error(step, `two cloud sandboxes are named ${name}`);
    return hits[0]!.id;
  }

  // Runs fn with the sandbox's id: the one known, else one found by listing. When a known id turns out gone, the
  // name is looked up once more and fn runs again: a gone sandbox ran nothing.
  private async withId<T>(step: string, name: string, fn: (id: string) => Promise<T>): Promise<T> {
    const known = this.ids.get(name);
    if (known !== undefined) {
      try { return await fn(known); } catch (e) {
        if (!isSandboxGone(e)) throw e;
        this.ids.delete(name);
      }
    }
    const id = await this.find(step, name);
    try { return await fn(id); } catch (e) {
      if (isSandboxGone(e)) this.ids.delete(name);
      throw e;
    }
  }

  // Input is never dropped: without sbx it is refused. It never travels with env, so no value can reach an argv.
  async exec(name: string, argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    if (opts.input !== undefined) {
      const cliExec = this.cliExec;
      if (cliExec === undefined) throw new Ds9Error("exec", "passing input to a cloud sandbox needs sbx");
      if (opts.env !== undefined) throw new Ds9Error("exec", "a cloud exec can't take both input and env");
      if (!this.ids.has(name)) await this.find("exec", name);
      const piped: { cwd?: string; timeoutMs?: number; input: string | Uint8Array } = { input: opts.input };
      if (opts.cwd !== undefined) piped.cwd = opts.cwd;
      if (opts.timeoutMs !== undefined) piped.timeoutMs = opts.timeoutMs;
      return call("exec", `running ${argv[0] ?? "the command"} in ${name}`, () => cliExec(name, argv, piped));
    }
    const run: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {};
    if (opts.cwd !== undefined) run.cwd = opts.cwd;
    if (opts.env !== undefined) run.env = opts.env;
    if (opts.timeoutMs !== undefined) run.timeoutMs = opts.timeoutMs;
    return this.withId("exec", name, id => call("exec", `running ${argv[0] ?? "the command"} in ${name}`, () => this.api.run(id, argv, run)));
  }

  async spawn(name: string, argv: string[], opts: SpawnOptions = {}): Promise<void> {
    const run: SpawnOptions = {};
    if (opts.cwd !== undefined) run.cwd = opts.cwd;
    if (opts.env !== undefined) run.env = opts.env;
    if (opts.label !== undefined) run.label = opts.label;
    await this.withId("start", name, id => call("start", `starting ${argv[0] ?? "the process"} in ${name}`, () => this.api.spawn(id, argv, run)));
  }

  async readFile(name: string, path: string): Promise<Uint8Array> {
    return this.withId("readFile", name, id => call("readFile", `reading ${path} in ${name}`, () => this.api.read(id, path)));
  }

  async writeFile(name: string, path: string, data: Uint8Array): Promise<void> {
    await this.withId("writeFile", name, id => call("writeFile", `writing ${path} in ${name}`, () => this.api.write(id, path, data)));
  }

  async stop(name: string): Promise<void> {
    try {
      await this.withId("stop", name, id => call("stop", `stopping ${name}`, () => this.api.stop(id)));
    } finally { this.ids.delete(name); }
  }

  async start(name: string): Promise<void> {
    await this.withId("start", name, id => call("start", `starting ${name}`, () => this.api.start(id)));
  }

  async renew(name: string, ttlMs: number): Promise<void> {
    await this.withId("renew", name, id => call("renew", `renewing ${name}`, () => this.api.renew(id, ttlMs)));
  }

  async remove(name: string): Promise<void> {
    // Always looked up: the API's remove counts an id that names nothing as removed, so a stale id would hide a sandbox.
    try {
      const id = await this.find("remove", name);
      await call("remove", `removing ${name}`, () => this.api.remove(id));
    } finally { this.ids.delete(name); }
  }

  async networkLog(name: string): Promise<NetworkLog> {
    const rows = await this.withId("networkLog", name, id => call("networkLog", `reading the network log of ${name}`, () => this.api.policyLog(id)));
    const entries = (decision: string) => mergeEntries(rows.filter(r => r.decision === decision).map(r => ({
      host: r.resource, count: r.count, ...(r.reason === undefined ? {} : { reason: r.reason }),
    })));
    return { reached: entries("allowed"), blocked: entries("blocked") };
  }

  async allow(name: string, hosts: string[], opts: AllowOptions = {}): Promise<void> {
    if (hosts.length === 0) return;
    // Restart, when asked for, is the route taken even where sbx is there: the person chose it.
    const viaSbx = this.cliAllow !== undefined && opts.restart !== true;
    // Only a gone sandbox fails the read here, so that the name is looked up again; any other failure is judged below.
    const [id, read] = await this.withId("allow", name, async (id): Promise<[string, { hosts: string[] | undefined } | { error: unknown }]> => {
      try { return [id, { hosts: await this.api.allowed(id) }]; } catch (e) {
        if (isSandboxGone(e)) throw e;
        return [id, { error: e }];
      }
    }).catch((e: unknown) => {
      // Gone even after a fresh lookup: say so as this step, as every other method does.
      if (isSandboxGone(e)) throw new Ds9Error("allow", `can't read ${name}'s network rules (${message(e)}), so nothing was changed`, { cause: e });
      throw e;
    });
    let inForce: string[] | undefined;
    if ("hosts" in read) inForce = read.hosts;
    else if (viaSbx || opts.restart === true) {
      throw new Ds9Error("allow", `can't read ${name}'s network rules (${message(read.error)}), so nothing was changed`, { cause: read.error });
    }

    if (viaSbx) {
      // sbx's allow replaces the rules an API-made sandbox was created with, so the old hosts go along.
      // When the API says they can't be read, sbx already owns the rules and adds to them.
      const send = inForce === undefined ? [...new Set(hosts)] : [...new Set([...inForce, ...hosts])];
      if (await this.bySbx("allow", `allowing hosts in ${name}`, name, send)) return;
      // Docker governance: the sandbox's own policy, then a wait until the cloud puts it in force. No restart, so what
      // runs keeps running.
      await this.addToOwnPolicy("allow", name, id, hosts);
      const list = hosts.join(" ");
      const added = `added ${list} to ${name}'s rules`;
      const applyNow = `ds9 net allow ${name} ${list} --cloud --restart, which restarts the sandbox and stops what runs in it`;
      const until = this.now() + IN_FORCE_WITHIN_MS;
      // A failed read doesn't end the wait: the hosts are saved, and the next read may work.
      let lastError: unknown;
      for (let first = true; ; first = false) {
        try {
          const inForceNow = await this.api.allowed(id);
          lastError = undefined;
          if (inForceNow !== undefined && hosts.every(h => inForceNow.includes(h))) return;
        } catch (e) { lastError = e; }
        if (this.now() >= until) {
          throw new Ds9Error("allow", `${added}, but the cloud had not put them in force after ${IN_FORCE_WITHIN_MS / 60_000} minutes`
            + (lastError === undefined ? "" : ` (reading its rules failed: ${message(lastError)})`)
            + `. It usually takes up to 5. Check with ds9 net ${name} --cloud, or apply them now with ${applyNow}`);
        }
        if (first) opts.waiting?.(`${added}. Waiting for the cloud to put them in force, usually under 5 minutes. Ctrl-C stops the wait, not the change.`);
        await this.sleep(IN_FORCE_EVERY_MS, opts.signal);
        if (opts.signal?.aborted === true) {
          throw new Ds9Error("allow", `stopped waiting: ${added}. The cloud puts them in force within minutes by itself, or apply them now with ${applyNow}`);
        }
      }
    }
    if (opts.restart !== true) {
      throw new Ds9Error("allow", "allowing a host here restarts the sandbox, which stops what is running. Pass restart to accept that.");
    }
    if (inForce === undefined) {
      throw new Ds9Error("allow", "sbx has changed this sandbox's rules, so only sbx can change them now. Allow the host from a laptop.");
    }
    await this.addToOwnPolicy("allow", name, id, hosts);
    await call("allow", `stopping ${name}`, () => this.api.stop(id));
    await call("allow", `starting ${name}`, () => this.api.start(id));
  }

  async rules(name: string): Promise<Rules | undefined> {
    const hosts = await this.withId("rules", name, id => call("rules", `reading the rules of ${name}`, () => this.api.allowed(id)));
    if (hosts === undefined) return this.cliRules === undefined ? undefined : call("rules", `reading the rules of ${name} with sbx`, () => this.cliRules!(name));
    return { open: hosts.includes("**"), hosts: [...new Set(hosts)].filter(h => h !== "**").sort() };
  }

  // Under Docker governance the rules go into the sandbox's own policy and the sandbox is restarted, which puts them in force
  // at once; the result says so. A sandbox that has just arrived by a move runs nothing DS9 started yet.
  async restore(name: string, rules: Rules): Promise<{ restarted: true } | undefined> {
    if (this.cliAllow === undefined) throw new Ds9Error("restore", "putting rules back on a cloud sandbox needs sbx");
    if (!rules.open && rules.hosts.length === 0) return undefined;
    // sbx's allow replaces the rules a sandbox was created with, so the hosts in force go along.
    const [id, inForce] = await this.withId("restore", name, async id => [id, await call("restore", `reading the rules of ${name}`, () => this.api.allowed(id))] as const);
    const wanted = [...(rules.open ? ["**"] : []), ...rules.hosts];
    const send = [...new Set([...(inForce ?? []), ...wanted])];
    if (await this.bySbx("restore", `putting rules back on ${name}`, name, send)) return undefined;
    await this.addToOwnPolicy("restore", name, id, wanted);
    await call("restore", `stopping ${name}`, () => this.api.stop(id));
    await call("restore", `starting ${name}`, () => this.api.start(id));
    return { restarted: true };
  }
}
