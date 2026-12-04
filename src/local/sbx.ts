import { Ds9Error } from "../errors.ts";
import { AGENT_RECORD, isAgent, recordedAgent, SHELL } from "../agents.ts";
import { check, spawnDetached, type Detacher, type RunResult, type Runner } from "../proc.ts";
import { mergeEntries } from "../netlog.ts";
import { timed } from "../timing.ts";
import { denyTailnet, lacking, TAILNET, tailnetRoutes } from "./tailnet-deny.ts";
import type { AllowOptions, Backend, BoxInfo, CreateSpec, ExecOptions, ExecResult, Network, NetworkLog, Rules, SpawnOptions } from "../types.ts";

export const BUILDER = "ds9-builder";
const MINUTE = 60_000;

// agent: the agent sbx made the sandbox for ("claude", "codex"). A sandbox that came from the cloud by a move has the
// agent the cloud recorded for its source, or "shell" when the cloud recorded none (docs/spikes.md, C7, and "Codex 2: the
// agent across a move").
interface SbxRow { name: string; id: string; status: string; created_at?: string; last_used_at?: string; agent?: string }

// What sbx's agent says. None reads claude: every laptop sandbox DS9 made before it recorded the agent ran Claude. Any
// other is one DS9 doesn't know, "shell" too: it came back from a cloud sandbox that kept no agent, which an older DS9
// made. The listing then reads DS9's own record of it (AGENT_RECORD), which a move writes in.
function agentFields(agent: string | undefined): Pick<BoxInfo, "agent" | "agentNamed"> {
  if (isAgent(agent)) return { agent };
  if (agent === undefined || agent === "") return { agent: "claude" };
  return { agentNamed: agent };
}
interface PolicyRule { applies_to?: string; decision?: string; resources?: string[] }
interface LogRow { host: string; count: number; reason?: string }

// sbx's laptop ("global") network policy is set once, before any sandbox; `sbx create` refuses until it is. DS9 opens or
// restricts each sandbox on top of it, and is built and tested against balanced. ds9 setup sets it.
export const POLICY_INIT = "sbx policy init balanced";
export const POLICY_WHY = "DS9 opens or restricts each sandbox on top of it";
// What sbx 0.55 says when it isn't set: create says "has not been initialized", and the daemon "is not initialized".
export const policyUnset = (text: string): boolean => /global network policy (has not been|is not) initialized/i.test(text);

const rulesOf = (open: boolean, hosts: Iterable<string>): Rules => ({ open, hosts: [...new Set(hosts)].filter(h => h !== "**").sort() });

// What `sbx --cloud policy ls <box> --format json` prints: {mode, allow_networks, deny_networks}.
export function parseCloudRules(stdout: string): Rules {
  let allow: unknown;
  try { allow = (JSON.parse(stdout) as { allow_networks?: unknown }).allow_networks; } catch (e) {
    throw new Ds9Error("rules", "the cloud rule listing is not JSON", { cause: e });
  }
  if (!Array.isArray(allow)) throw new Ds9Error("rules", "the cloud rule listing has no allow_networks");
  const hosts = allow.filter((h): h is string => typeof h === "string");
  return rulesOf(hosts.includes("**"), hosts);
}

const status = (s: string): BoxInfo["status"] => (s === "running" || s === "stopped" || s === "stopping" ? s : "other");

// What an `sbx exec` (local, or `sbx --cloud exec`) gave, as an ExecResult.
export function execResult(r: RunResult, name: string, argv: string[], timeoutMs: number | undefined, command = `sbx exec ${name} -- ${argv[0]}`): ExecResult {
  // 124 is a timeout only when DS9 set one and the runner marked it; otherwise it is the command's own exit code.
  if (r.code === 124 && timeoutMs !== undefined && r.stderr.endsWith(`timed out after ${timeoutMs / 1000}s`)) {
    throw new Ds9Error("exec", `the command timed out after ${timeoutMs / 1000}s in ${name}`, { command });
  }
  // 125 may be sbx's or the command's: DS9 can't tell, so it is an error that keeps the tail of both outputs.
  if (r.code === 125) {
    const tail = (text: string): string => text.trim().slice(-2000);
    const output = [r.stderr.trim() === "" ? "" : tail(r.stderr), r.stdout.trim() === "" ? "" : `stdout: ${tail(r.stdout)}`].filter(s => s !== "").join("\n");
    throw new Ds9Error("exec", `sbx could not run the command in ${name}: ${output || "exit 125"}`, { command });
  }
  return { exitCode: r.code, stdout: r.stdout, stderr: r.stderr };
}

// The buildx builder that sbx builds kits with: made on first use.
export async function ensureBuilder(runner: Runner, step: string): Promise<void> {
  const inspect = await runner(["docker", "buildx", "inspect", BUILDER]);
  if (inspect.code !== 0) await check(runner, step, ["docker", "buildx", "create", "--name", BUILDER, "--driver", "docker-container"]);
}

export class SbxBackend implements Backend {
  readonly where = "local" as const;
  private runner: Runner;
  private sleep: (ms: number) => Promise<void>;
  private detach: Detacher;
  private denyList: Promise<string[]> | undefined;

  constructor(runner: Runner, opts: { sleep?: (ms: number) => Promise<void>; detach?: Detacher } = {}) {
    this.runner = runner;
    this.detach = opts.detach ?? spawnDetached;
    this.sleep = opts.sleep ?? ((ms) => new Promise(r => setTimeout(r, ms)));
  }

  async create(spec: CreateSpec): Promise<BoxInfo> {
    if (spec.kits.length > 0) await timed("sbx buildx builder", () => ensureBuilder(this.runner, "create"));
    const argv = ["sbx", "create", "--name", spec.name, "--cpus", String(spec.cpus), "--memory", `${spec.memoryGb}g`, spec.base];
    for (const kit of spec.kits) argv.push("--kit", kit);
    try {
      await timed("sbx create", () => check(this.runner, "create", argv, { env: { BUILDX_BUILDER: BUILDER }, input: "", timeoutMs: 30 * MINUTE }));
    } catch (e) {
      if (!(e instanceof Ds9Error) || !policyUnset(e.message)) throw e;
      throw new Ds9Error("create", `${e.message}\nsbx's laptop network policy isn't set. Run ds9 setup, or set it by hand: ${POLICY_INIT}`, {
        ...(e.command === undefined ? {} : { command: e.command }),
        cause: e,
      });
    }
    try {
      await timed("sbx network rules", async () => {
        await denyTailnet(this.runner, "network", spec.name, await this.tailnet());
        if (spec.network === "open") {
          await this.openUp("network", spec.name);
        } else if (spec.allow.length > 0) {
          await check(this.runner, "network", ["sbx", "policy", "allow", "network", "--sandbox", spec.name, spec.allow.join(",")]);
        }
      });
    } catch (e) {
      const rm = await this.runner(["sbx", "rm", "--force", spec.name]);
      const err = e as Ds9Error;
      throw new Ds9Error("network", err.message, {
        ...(err.command === undefined ? {} : { command: err.command }),
        leftBehind: rm.code === 0 ? [] : [spec.name],
        cause: e,
      });
    }
    return { name: spec.name, where: "local", id: spec.name, status: "running", network: spec.network, ...await this.recordedAgent(spec) };
  }

  // The agent sbx recorded for a sandbox just made: a base from a folder or a kit reference may be another agent's
  // than the one asked for. When sbx can't say, the create stands with the one asked for.
  private async recordedAgent(spec: CreateSpec): Promise<Pick<BoxInfo, "agent" | "agentNamed">> {
    try {
      const row = (await this.rows("create")).find(r => r.name === spec.name);
      if (row !== undefined) return agentFields(row.agent);
    } catch { /* below */ }
    return { agent: spec.agent };
  }

  // What the tailnet deny holds: the ranges, and the routes other devices give. Read once per backend.
  private tailnet(): Promise<string[]> {
    this.denyList ??= tailnetRoutes(this.runner).then(routes => [...TAILNET, ...routes.filter(r => !TAILNET.includes(r))]);
    return this.denyList;
  }

  // Every rule sbx has on the laptop. A listing that can't be read rejects: it is never read as no rules.
  private async policy(step: string, what: string): Promise<PolicyRule[]> {
    const r = await check(this.runner, step, ["sbx", "policy", "ls", "--format", "json"]);
    try { return (JSON.parse(r.stdout) as { rules?: PolicyRule[] }).rules ?? []; } catch (e) {
      throw new Ds9Error(step, `${what} is not JSON`, { command: "sbx policy ls --format json", cause: e });
    }
  }

  // Denies the tailnet to each of these sandboxes whose own rules lack any of the deny, from one rule listing. A sandbox
  // made before the deny, or before a device routed a new subnet, gets it here. `closed` is the sandboxes that lacked
  // it (with dryRun, nothing is changed). One sandbox's failed deny is in `failed`; the listing failing rejects.
  async closeTailnet(names: string[], opts: { dryRun?: boolean; step?: string } = {}): Promise<{ closed: string[]; failed: [string, string][] }> {
    const step = opts.step ?? "tailnet";
    const entries = await this.tailnet();
    const rows = await this.policy(step, "the rule listing");
    const closed: string[] = [];
    const failed: [string, string][] = [];
    for (const name of names) {
      const missing = lacking(rows, name, entries);
      if (missing.length === 0) continue;
      if (opts.dryRun !== true) {
        try { await denyTailnet(this.runner, step, name, missing); } catch (e) {
          failed.push([name, e instanceof Error ? e.message : String(e)]);
          continue;
        }
      }
      closed.push(name);
    }
    return { closed, failed };
  }

  private async rows(step: string): Promise<SbxRow[]> {
    const r = await check(this.runner, step, ["sbx", "ls", "--json"]);
    return r.stdout.trim() === "" ? [] : (JSON.parse(r.stdout) as SbxRow[]);
  }

  private async openUp(step: string, name: string): Promise<void> {
    await check(this.runner, step, ["sbx", "policy", "allow", "network", "--sandbox", name, "**"]);
    await check(this.runner, step, ["sbx", "policy", "deny", "network", "--sandbox", name, "localhost,host.docker.internal"]);
  }

  async list(): Promise<BoxInfo[]> {
    const rows = (await this.rows("list")).filter(r => r.name.startsWith("ds9-"));
    let rules: PolicyRule[] | undefined;
    if (rows.length > 0) {
      const p = await this.runner(["sbx", "policy", "ls", "--source", "local", "--format", "json"]);
      if (p.code === 0) {
        try { rules = (JSON.parse(p.stdout) as { rules?: PolicyRule[] }).rules ?? []; } catch { rules = undefined; }
      }
    }
    return Promise.all(rows.map(async (r): Promise<BoxInfo> => {
      const box: BoxInfo = { name: r.name, where: "local", id: r.id, status: status(r.status), ...agentFields(r.agent) };
      if (box.agentNamed === SHELL) {
        const agent = await this.exec(r.name, ["cat", AGENT_RECORD]).then(recordedAgent, () => undefined);
        if (agent !== undefined) { box.agent = agent; delete box.agentNamed; }
      }
      if (r.created_at !== undefined) box.createdAt = r.created_at;
      if (r.last_used_at !== undefined) box.lastUsedAt = r.last_used_at;
      if (rules !== undefined) {
        const open = rules.some(x => x.applies_to === `sandbox:${r.name}` && x.decision === "allow" && (x.resources ?? []).includes("**"));
        box.network = (open ? "open" : "restricted") satisfies Network;
      }
      return box;
    }));
  }

  async exec(name: string, argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const cmd = ["sbx", "exec"];
    if (opts.input !== undefined) cmd.push("-i");
    if (opts.cwd !== undefined) cmd.push("-w", opts.cwd);
    for (const key of Object.keys(opts.env ?? {})) cmd.push("-e", key);
    cmd.push(name, "--", ...argv);
    const r = await this.runner(cmd, {
      ...(opts.env === undefined ? {} : { env: opts.env }),
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      ...(opts.input === undefined ? {} : { input: opts.input }),
    });
    return execResult(r, name, argv, opts.timeoutMs);
  }

  // A local sandbox stops about 30 seconds after its last `sbx exec` ends, so the exec that runs the command
  // stays attached, as a host process DS9 does not wait for. If that process is killed, the command ends with it.
  async spawn(name: string, argv: string[], opts: SpawnOptions = {}): Promise<void> {
    const cmd = ["sbx", "exec"];
    if (opts.cwd !== undefined) cmd.push("-w", opts.cwd);
    for (const key of Object.keys(opts.env ?? {})) cmd.push("-e", key);
    cmd.push(name, "--", ...argv);
    try {
      await this.detach(cmd, opts.env === undefined ? undefined : { env: opts.env });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      throw new Ds9Error("start", `sbx could not start the process in ${name}: ${detail}`, { command: `sbx exec ${name} -- ${argv[0]}`, cause: e });
    }
  }

  async readFile(name: string, path: string): Promise<Uint8Array> {
    const r = await check(this.runner, "readFile", ["sbx", "exec", name, "--", "base64", path]);
    return new Uint8Array(Buffer.from(r.stdout.replace(/\s+/g, ""), "base64"));
  }

  async writeFile(name: string, path: string, data: Uint8Array): Promise<void> {
    await check(this.runner, "writeFile",
      ["sbx", "exec", "-i", name, "--", "sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", path], { input: data });
  }

  async stop(name: string): Promise<void> {
    await check(this.runner, "stop", ["sbx", "stop", name]);
  }

  // A sandbox made before the tailnet deny gets it before it starts. One whose deny can't be added is not started.
  async start(name: string): Promise<void> {
    let failed: [string, string][];
    try { ({ failed } = await this.closeTailnet([name], { step: "start" })); } catch (e) {
      throw new Ds9Error("start", `could not check that the tailnet is closed to ${name} (${(e as Error).message}), so it was not started`, { cause: e });
    }
    if (failed.length > 0) throw new Ds9Error("start", `could not close the tailnet to ${name} (${failed[0]![1]}), so it was not started`);
    for (let waited = 0; waited < 120_000; waited += 5000) {
      const row = (await this.rows("start")).find(r => r.name === name);
      if (row?.status !== "stopping") break;
      await this.sleep(5000);
    }
    await check(this.runner, "start", ["sbx", "exec", name, "--", "true"], { timeoutMs: 120_000 });
  }

  async renew(_name: string, _ttlMs: number): Promise<void> {
    throw new Ds9Error("renew", "a local sandbox has no time limit");
  }

  async remove(name: string): Promise<void> {
    await check(this.runner, "remove", ["sbx", "rm", "--force", name]);
  }

  async networkLog(name: string): Promise<NetworkLog> {
    const r = await check(this.runner, "networkLog", ["sbx", "policy", "log", name, "--format", "json"]);
    const j = JSON.parse(r.stdout) as { allowed?: LogRow[]; blocked?: LogRow[] };
    return { reached: mergeEntries(j.allowed ?? []), blocked: mergeEntries(j.blocked ?? []) };
  }

  async allow(name: string, hosts: string[], _opts?: AllowOptions): Promise<void> {
    if (hosts.length === 0) return;
    await check(this.runner, "allow", ["sbx", "policy", "allow", "network", "--sandbox", name, hosts.join(",")]);
  }

  async rules(name: string): Promise<Rules> {
    const rows = await this.policy("rules", `the rule listing for ${name}`);
    const resources = rows.filter(x => x.applies_to === `sandbox:${name}` && x.decision === "allow").flatMap(x => x.resources ?? []);
    return rulesOf(resources.includes("**"), resources);
  }

  async restore(name: string, rules: Rules): Promise<undefined> {
    await denyTailnet(this.runner, "restore", name, await this.tailnet());
    if (rules.open) await this.openUp("restore", name);
    const hosts = rules.hosts.filter(h => h !== "**");
    if (hosts.length > 0) await check(this.runner, "restore", ["sbx", "policy", "allow", "network", "--sandbox", name, hosts.join(",")]);
  }
}
