import { Box, WORKDIR, type BoxTools, type MoveOptions, type MoveReport } from "./box.ts";
import { Ds9Error, isTemplateGone } from "./errors.ts";
import { generateName, validateName } from "./names.ts";
import { allowHost, hostName, isLaptop, LAPTOP, parseDuration } from "./units.ts";
import { newlyBlocked } from "./netlog.ts";
import { timed } from "./timing.ts";
import type { Backend, BoxInfo, SignIns, CreateSpec, ExecOptions, ExecResult, Network, NetworkEntry, KitSet, KitTemplates, Project, SweepResult, Where } from "./types.ts";
import { OLD_CLAUDE_SECRET } from "./claude.ts";
import { AGENT, AGENTS, isAgent, loginCommand, type Agent } from "./agents.ts";

export { WORKDIR };

export interface GitIdentity { name?: string; email: string }
export interface CreateOptions {
  // The agent the sandbox runs: it picks the base, and is recorded on the sandbox. There is no default.
  agent: Agent;
  where: Where; name?: string; base?: string; kits?: string[];
  size?: { cpus?: number; memoryGb?: number }; ttl?: string; onTimeout?: "stop" | "delete"; arch?: "arm64" | "amd64";
  repo?: string; ref?: string; upload?: string; secrets?: string[]; network?: Network; allow?: string[]; labels?: Record<string, string>;
  git?: GitIdentity;
  // Names in Deps.layers. Each one's kits are added, and its created step runs last.
  layers?: string[];
  // Aborting removes the sandbox (none is left half made) and rejects with step "interrupted".
  signal?: AbortSignal;
}
export interface RunOptions extends CreateOptions { command: string[]; cwd?: string; env?: Record<string, string>; timeoutMs?: number; keep?: boolean }
export interface RunOutcome {
  exitCode: number; stdout: string; stderr: string; truncated?: true;
  box: string; kept: boolean; blocked: NetworkEntry[]; warnings: string[];
}

// An optional add-on to a sandbox. Each layer decides for itself whether a sandbox is its own: DS9 keeps no record of it.
export interface Layer {
  kits?: string[];                                              // kit folders a create adds. In the cloud they are built on this laptop into a template.
  // The hosts its kits allow. A restricted cloud create sends them in its policy: a kit's rules don't reach a sandbox the API makes.
  hosts?: string[];
  needs?: string[];                                             // layers chosen with this one, and set up before it
  // Stored secrets of the Docker cloud account a cloud create attaches when the account has them. `missing` is the
  // warning when it hasn't. A sandbox made by the API gets only the secrets attached at create. The Claude sign-in is
  // sbx's, which every cloud create attaches: a layer brings none.
  secrets?: { name: string; missing: string }[];
  // The first step of create, right after the sandbox runs and beside its workspace: for what needs neither, such as a
  // daemon. Every chosen layer's begin runs at once, whatever it needs, and the beside layers wait for them. Its strings
  // are warnings. A throw fails the create, once the begins and the workspace have ended, which removes the sandbox.
  // stop fires when the create no longer wants it (an interrupt, or a failed workspace step): it then starts no further
  // call, so it outlives an interrupt by at most the call in flight.
  begin?(box: Box, stop?: AbortSignal): Promise<string[]>;
  // The last step of create. Its strings are warnings. A throw fails the create, which removes the sandbox. stop fires
  // on an interrupt, and for a beside layer also once the workspace steps failed: it then starts no further wait.
  created?(box: Box, stop?: AbortSignal): Promise<string[]>;
  // Its created step needs nothing the workspace steps make (the folder, the clone or upload, the Git identity), so it
  // runs beside them as soon as the sandbox runs. A layer that needs it, or that isn't beside, runs after both.
  beside?: boolean;
  // Work a create needs only the sandbox's name for. It starts once the name is checked, beside the sandbox's create,
  // and the Ahead's created is then the layer's created step for that create.
  ahead?(name: string): Ahead;
  moved?(box: Box): Promise<string[]>;                          // on the arrival of a move
  started?(box: Box): Promise<string[]>;                        // after a stopped sandbox was started. The strings are warnings.
  removed?(info: BoxInfo, twin: boolean): Promise<string[]>;    // after a removal. twin: a sandbox of that name may still be on the other side.
  // What is going on in a sandbox that DS9's own runs don't show. Undefined: nothing of this layer's is in it.
  activity?(box: Box): Promise<{ running: boolean; last?: string } | undefined>;
  // Hourly care of a running sandbox. The strings say what was done, or with dryRun what would be. warn: something it
  // found and left as it is, for the sweep's warnings.
  upkeep?(box: Box, opts: { now: Date; dryRun: boolean; warn?: (text: string) => void }): Promise<string[]>;
}

// A layer's early work for one create. drop undoes what is left unused: a create that fails or is interrupted calls it
// once it was started, whether or not created ran. Its strings are what it left behind. It never rejects.
// created's signal fires when the create no longer wants it: on an interrupt, or when the workspace steps beside it
// failed. created should then start no further call.
export interface Ahead { created(box: Box, signal?: AbortSignal): Promise<string[]>; drop(): Promise<string[]> }

export interface Deps {
  local?: Backend; cloud?: Backend;
  // The project file for an upload folder, and the folder that holds its `.ds9`, which `./` kits are resolved against.
  project?: (dir: string) => Promise<{ dir: string; project: Project }>;
  snapshot?: (dir: string) => Promise<Uint8Array>;
  kitPath?: (dir: string, entry: string) => string;
  // The project file of a GitHub repo at a ref, and its kits: references unchanged, `./` entries fetched to local
  // paths. Undefined: the repo has none. Without it a clone applies nothing from its file, and warns when it asks for more.
  // With `fetch: false` the entries are checked but not fetched, and `./` entries come back as written.
  repoProject?: (repo: string, ref?: string, opts?: { fetch?: boolean }) => Promise<{ project: Project; kits: string[] } | undefined>;
  gitIdentity?: () => Promise<GitIdentity | undefined>;
  saveAllow?: (dir: string, hosts: string[]) => Promise<{ added: string[]; project: Project }>;
  // Throws NoSignIn when the agent on that side has no sign-in it may use. See src/signin.ts.
  signIn?: (agent: Agent, where: Where, box: { name: string; id: string }) => Promise<void>;
  // The agent a cloud template was built for, when it can tell. A create refuses a template built for the other agent.
  templateAgent?: (template: string) => Promise<Agent | undefined>;
  // Moves a sandbox to the other side. makeDs9 turns the arrival's info into a Box.
  move?: (box: Box, opts: MoveOptions) => Promise<{ info: BoxInfo; report: MoveReport }>;
  layers?: Record<string, Layer>;
  // Builds the kits into a cloud template with sbx, on the agent's base. name: the sandbox the build is for; the build
  // sandbox is named from it. cpus and memoryGb: the size the sandbox will have, since a template carries its size.
  buildKits?: (kits: string[], opts: { name: string; agent: Agent; cpus?: number; memoryGb?: number }) => Promise<KitSet>;
  // The template each kit set was built into. A cloud create with kits uses a recorded one with no build, and records
  // what it builds; a kit build records what it builds. Without it every cloud create with kits builds.
  kitTemplates?: KitTemplates;
}
// What to build into a cloud template. name: the build sandbox is named from it; generated ("ds9-kits-xxxxx") when left out.
// cpus and memoryGb: the size of the sandboxes the template is for, since a template carries its size.
// signal: once it fires, the build is waited for (it removes its own sandbox), and the call rejects as an interrupt.
// agent: the base the kits are built on. There is no default.
export interface BuildOptions { agent: Agent; kits?: string[]; layers?: string[]; name?: string; cpus?: number; memoryGb?: number; signal?: AbortSignal }
export interface Ds9 {
  create(options: CreateOptions): Promise<Box>;
  // Builds kits, then the chosen layers' kits, into a cloud template. Only an entry on a laptop with sbx can.
  buildKits(options: BuildOptions): Promise<{ template: string; kits: string[]; warnings: string[] }>;
  get(name: string, where?: Where): Promise<Box>;
  list(options?: { where?: Where }): Promise<{ boxes: BoxInfo[]; warnings: string[] }>;
  run(options: RunOptions): Promise<RunOutcome>;
  saveNetwork(box: Box, dir: string): Promise<{ added: string[] }>;
  // Renews, stops and removes sandboxes by the rules in src/local/sweep.ts. Only an entry on a laptop with sbx has one.
  sweep(opts?: { dryRun?: boolean }): Promise<SweepResult>;
  // The registered layers, for the sweep.
  layers: Record<string, Layer>;
  // sbx's sign-ins for each agent, the only ones DS9 uses (ds9 login status). Only createDs9's entry has it.
  signIns?: SignIns;
}

export const NO_BUILDER = "the cloud can't build kits, and this entry has no sbx to build them. On a laptop with sbx, run ds9 kit build --push --agent <agent> --kit <folder>, then pass the template it prints as --base";

const REPO = /^[\w.-]+\/[\w.-]+$/;
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
// Each entry once, where it first appears.
const once = (entries: string[]): string[] => [...new Set(entries)];
const byName = (a: BoxInfo, b: BoxInfo): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const other = (where: Where): Where => (where === "local" ? "cloud" : "local");
const UPLOAD = "/tmp/ds9-upload.tgz";
const CLONE_TIMEOUT_MS = 10 * 60_000;
// Sets the Git identity only when the sandbox has none. "$1" is the name and "$2" the email, each "" when not known.
// Exit 0: there was one, or it is set now. NO_IDENTITY: there was none, and none was given.
const IDENTITY = 'e=$(git config --global user.email) && [ -n "$e" ] && exit 0; [ -n "$2" ] || exit 3; if [ -n "$1" ]; then git config --global user.name "$1" || exit 1; fi; git config --global user.email "$2"';
const NO_IDENTITY = 3;

// One step in a sandbox that was just made. It throws when the step throws or exits non-zero, and removes nothing.
// A Ds9Error the step throws keeps what it left behind.
async function attempt(
  step: string, command: string, action: () => Promise<ExecResult | void>, explain: (why: string) => string = why => why,
): Promise<void> {
  let failure: string;
  let cause: unknown;
  try {
    const r = await action();
    if (r === undefined || r.exitCode === 0) return;
    failure = r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`;
  } catch (e) { failure = reason(e); cause = e; }
  throw new Ds9Error(step, explain(failure), { command, ...(cause instanceof Ds9Error ? { leftBehind: cause.leftBehind } : {}), cause });
}

// The same, and if it fails, the sandbox goes with it. `discard` removes the sandbox and says whether it is gone.
async function setUp(
  discard: () => Promise<boolean>, name: string, step: string, command: string, action: () => Promise<ExecResult | void>,
  explain?: (why: string) => string,
): Promise<void> {
  try { await attempt(step, command, action, explain); } catch (e) {
    const failed = e as Ds9Error;
    if (await discard()) throw failed;
    throw new Ds9Error(failed.step, failed.message, { command, leftBehind: [...failed.leftBehind, name], cause: failed.cause });
  }
}

// Waits for every one to settle. The rejections, in the order they came.
async function settleAll(work: Promise<unknown>[]): Promise<unknown[]> {
  const failures: unknown[] = [];
  await Promise.all(work.map(p => p.catch((e: unknown) => { failures.push(e); })));
  return failures;
}

// Removes a sandbox. A removal that fails because the sandbox isn't there counts as done.
async function removeSure(remove: () => Promise<unknown>, backend: Backend, name: string): Promise<boolean> {
  try { await remove(); return true; } catch {
    try { return !(await backend.list()).some(b => b.name === name); } catch { return false; }
  }
}

// What a step rejects with once the signal has fired. It never leaves create or run.
class Stop extends Error {}

// A step raced against the signal: it rejects with Stop when the signal fires, at once or after the step
// settled, so an abort is never missed because the step finished first. A step left running is still
// handled, so a later rejection from it is not unhandled.
function step<T>(signal: AbortSignal | undefined, p: Promise<T>): Promise<T> {
  if (signal === undefined) return p;
  p.catch(() => {});
  if (signal.aborted) return Promise.reject(new Stop());
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new Stop());
    signal.addEventListener("abort", stop, { once: true });
    const settle = (fn: () => void): void => { signal.removeEventListener("abort", stop); if (signal.aborted) stop(); else fn(); };
    p.then(v => settle(() => resolve(v)), (e: unknown) => settle(() => reject(e)));
  });
}

// The secrets a cloud create attaches beyond the ones it was given. First sbx's own sign-in for the sandbox's agent, when
// the create names none for it: DS9's only way to sign the agent in (docs/spikes.md, "sbx's own Claude login", and
// "Codex as a second agent", 3). Only the agent's own is attached. An account without it is a warning, since the agent
// can't run in the sandbox, and only a sandbox made after the sign-in gets it. Then the chosen layers' secrets the
// account has. Each layer secret the account hasn't, or all when the list can't be read, is a warning.
async function cloudSecrets(backend: Backend, agent: Agent, chosen: [string, Layer][], given: string[], warnings: string[]): Promise<string[]> {
  const { title, sbxSecret, service } = AGENT[agent];
  const wanted = chosen.flatMap(([, layer]) => layer.secrets ?? []);
  const named = given.some(n => n === sbxSecret || n === service);
  if (backend.secretNames === undefined || (wanted.length === 0 && named)) return [];
  let names: string[];
  try { names = await timed("cloud secrets", () => backend.secretNames!()); } catch (e) {
    const failed = `couldn't list the Docker account's secrets (${reason(e)}), so`;
    if (!named) warnings.push(`${failed} sbx's ${title} sign-in (${sbxSecret}) was not attached: ${title} can't run in this sandbox. Make a new one once the list works`);
    for (const w of wanted) warnings.push(`${failed} ${w.name} was not attached: ${w.missing}`);
    return [];
  }
  const sbx = !named && names.includes(sbxSecret);
  const found = sbx ? [sbxSecret] : [];
  if (!named && !sbx) {
    warnings.push(`the Docker cloud account has no ${title} sign-in from sbx, so ${title} can't run in this sandbox. Run ${loginCommand(agent, true)}, then make a new sandbox: a cloud sandbox gets sbx's sign-in when it is made`);
  }
  for (const w of wanted) {
    if (names.includes(w.name)) found.push(w.name);
    else warnings.push(w.missing);
  }
  return found;
}

// The agent a create or a build is for: refused when it is missing or isn't one DS9 knows.
function checkedAgent(step: string, agent: unknown): Agent {
  if (!isAgent(agent)) throw new Ds9Error(step, `give the sandbox's agent: ${AGENTS.join(" or ")}`);
  return agent;
}

// A function, not an inline check, because TypeScript would otherwise keep an earlier check's answer.
const aborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;
const notMade = (leftBehind: string[] = []): Ds9Error => new Ds9Error("interrupted", "interrupted before a sandbox was made", leftBehind.length === 0 ? {} : { leftBehind });
const interrupted = (name: string, removed: boolean): Ds9Error => removed
  ? new Ds9Error("interrupted", `interrupted: ${name} was removed`)
  : new Ds9Error("interrupted", `interrupted: ${name} is still there`, { leftBehind: [name] });

// Tells every layer a move arrived. A layer's throw is a warning, and the others still run.
export function movedHook(layers: Record<string, Layer>): (box: Box) => Promise<string[]> {
  return async b => {
    const warnings: string[] = [];
    for (const [x, layer] of Object.entries(layers)) {
      if (layer.moved === undefined) continue;
      try { warnings.push(...await layer.moved(b)); } catch (e) {
        warnings.push(`the ${x} layer failed after ${b.info.name} was moved: ${reason(e)}`);
      }
    }
    return warnings;
  };
}

// With no Deps.repoProject, a clone's project file comes from inside the sandbox, so nothing in it is applied: it
// only says whether to warn.
async function asksForMore(backend: Backend, name: string): Promise<boolean> {
  try {
    const file = JSON.parse(new TextDecoder().decode(await backend.readFile(name, `${WORKDIR}/.ds9/sandbox.json`)));
    return (Array.isArray(file.kits) && file.kits.length > 0) || file.network === "restricted";
  } catch { return false; } // no file, or not one that asks for anything
}

// Each chosen layer after the ones it needs, each once.
function chooseLayers(layers: Record<string, Layer>, names: string[], step = "create"): [string, Layer][] {
  const chosen: [string, Layer][] = [];
  const seen = new Set<string>();
  const add = (x: string, by?: string): void => {
    if (chosen.some(([y]) => y === x)) return;
    const layer = Object.hasOwn(layers, x) ? layers[x] : undefined;
    if (layer === undefined) throw new Ds9Error(step, by === undefined ? `no layer named ${x}` : `the ${by} layer needs the ${x} layer, which isn't set up`);
    seen.add(x);
    for (const n of layer.needs ?? []) if (!seen.has(n)) add(n, x);
    chosen.push([x, layer]);
  };
  for (const x of names) add(x);
  return chosen;
}

// The size a template is built at: the keys the create gives, and no others.
const buildSize = (size: { cpus?: number; memoryGb?: number } | undefined): { cpus?: number; memoryGb?: number } => ({
  ...(size?.cpus === undefined ? {} : { cpus: size.cpus }),
  ...(size?.memoryGb === undefined ? {} : { memoryGb: size.memoryGb }),
});

// A change to the record of templates. A failure is a warning: the record only saves time.
async function noted(change: () => Promise<void>): Promise<string[]> {
  try { await change(); return []; } catch (e) { return [`couldn't record the kits' template, so the next create builds them again: ${reason(e)}`]; }
}

export function makeDs9(deps: Deps): Ds9 {
  const side = (where: Where, step: string): Backend => {
    const backend = where === "local" ? deps.local : deps.cloud;
    if (backend === undefined) {
      throw new Ds9Error(step, where === "cloud" ? "the cloud isn't set up: give createDs9 a Docker username and token" : "this entry has no local backend");
    }
    return backend;
  };
  const tools: BoxTools = {};
  if (deps.signIn !== undefined) tools.signIn = deps.signIn;
  if (deps.move !== undefined) {
    const move = deps.move;
    tools.move = async (b, opts) => { const { info, report } = await move(b, opts); return { box: box(info), report }; };
  }
  const layers = deps.layers ?? {};
  if (Object.keys(layers).length > 0) {
    // An other side that can't be listed may still hold the name. One that isn't set up holds nothing.
    tools.removed = async info => {
      const there = other(info.where) === "local" ? deps.local : deps.cloud;
      let twin = false;
      if (there !== undefined) {
        try { twin = (await there.list()).some(b => b.name === info.name); } catch { twin = true; }
      }
      const warnings: string[] = [];
      for (const [x, layer] of Object.entries(layers)) {
        if (layer.removed === undefined) continue;
        try { warnings.push(...await layer.removed(info, twin)); } catch (e) {
          warnings.push(`the ${x} layer failed after ${info.name} was removed: ${reason(e)}`);
        }
      }
      return warnings;
    };
    tools.started = async b => {
      const warnings: string[] = [];
      for (const [x, layer] of Object.entries(layers)) {
        if (layer.started === undefined) continue;
        try { warnings.push(...await layer.started(b)); } catch (e) {
          warnings.push(`the ${x} layer failed after ${b.info.name} was started: ${reason(e)}`);
        }
      }
      return warnings;
    };
  }
  const box = (info: BoxInfo, warnings: string[] = []): Box =>
    new Box(info, info.where === "local" ? deps.local! : deps.cloud!, deps.cloud, warnings, tools);

  const create = (options: CreateOptions): Promise<Box> => timed("create", () => make(options, false));

  // `keep` is run's: an interrupt then removes nothing.
  async function make(options: CreateOptions, keep: boolean): Promise<Box> {
    const { where, signal } = options;
    if (aborted(signal)) throw notMade();
    const agent = checkedAgent("create", options.agent);
    const backend = side(where, "create");
    // The agent picks the base: a base without a "/" is a kit of sbx's, which must be the agent's. A template, an image
    // or a kit reference goes as given.
    const ownBase = AGENT[agent].base;
    if (options.base !== undefined && !options.base.includes("/") && !options.base.startsWith(".") && options.base !== ownBase) {
      throw new Ds9Error("create", `--agent picks the base: ${agent} runs on sbx's ${ownBase} kit, so leave --base out, or give a template or a kit reference`);
    }
    if (options.repo !== undefined && options.upload !== undefined) {
      throw new Ds9Error("create", "give either a repo to clone or a folder to upload, not both");
    }
    if (options.ref !== undefined && options.repo === undefined) throw new Ds9Error("create", "--ref needs --repo");
    if (options.repo !== undefined && !REPO.test(options.repo)) {
      throw new Ds9Error("create", `"${options.repo}" is not a repo: use owner/name`);
    }
    if (options.upload !== undefined && deps.snapshot === undefined) {
      throw new Ds9Error("upload", "this entry can't read a local folder");
    }
    const chosen = chooseLayers(layers, options.layers ?? []);

    // Set once the backend is asked to make the sandbox: from then on an interrupt removes it.
    let made: string | undefined;
    // Set when the backend's create rejected: after an interrupt, whether anything is this call's to remove is then checked.
    let createFailed = false;
    // What the backend made, once it did.
    let madeInfo: BoxInfo | undefined;
    // One removal however many paths ask for it: a step's own cleanup and the interrupt's share it.
    let removal: Promise<boolean> | undefined;
    const discard = (): Promise<boolean> => (removal ??= removeSure(() => backend.remove(made!), backend, made!));
    // The chosen layers' early work, by layer, once started.
    const aheads = new Map<string, Ahead>();
    try {
      if (options.name !== undefined) validateName(options.name);
      let project: Project | undefined;
      let projectDir: string | undefined;
      // A repo's kits as repoProject gave them. Set only when the project file came from a repo.
      let repoKits: string[] | undefined;
      if (options.upload !== undefined && deps.project !== undefined) ({ dir: projectDir, project } = await step(signal, deps.project(options.upload)));
      if (options.repo !== undefined && deps.repoProject !== undefined) {
        // Fetched on both sides: in the cloud the kits are built on this laptop.
        const { repo, ref } = options;
        const repoProject = deps.repoProject;
        const found = await step(signal, timed("repo project", () => repoProject(repo, ref, { fetch: true })));
        if (found !== undefined) ({ project, kits: repoKits } = found);
      }
      const network: Network = options.network ?? project?.network ?? "open";
      // A repo's file can't open the laptop: a laptop host in it is left out unless the caller allows it too. A move
      // carries the rules, so this holds in the cloud as well.
      const callerAllow = (options.allow ?? []).map(allowHost);
      const fileAllow = (project?.allow ?? []).map(allowHost);
      const leftOut = repoKits === undefined ? [] : [...new Set(fileAllow.filter(h => isLaptop(h) && !callerAllow.includes(h)))];
      const allow = [...new Set([...fileAllow.filter(h => !leftOut.includes(h)), ...callerAllow])];
      // The project file's kits as the file writes them, not as the paths they were fetched or resolved to.
      const fileKits = repoKits === undefined ? project?.kits ?? [] : project !== undefined && project.kits.length > 0 ? project.kits : repoKits;
      const ownKits = [
        ...(repoKits !== undefined ? repoKits : (project?.kits ?? []).map(entry =>
          entry.startsWith("./") && deps.kitPath !== undefined && projectDir !== undefined ? deps.kitPath(projectDir, entry) : entry)),
        ...(options.kits ?? []),
      ];
      // A kit named twice is built once, the first time it appears. The project file's `./` kits are already resolved against the
      // project folder above; a caller's kits are compared as given, since sbx resolves a `./` one against the process's folder
      // (the CLI resolves `--kit ./x` against the folder it runs in, so `--kit ./.ds9/node` from the project folder is the file's kit).
      const kits = once([...ownKits, ...chosen.flatMap(([, layer]) => layer.kits ?? [])]);
      const cloudKits = where === "cloud" && kits.length > 0;
      // DS9's old Claude sign-in is no longer attached: an agent run would refuse a sandbox that has it.
      if (where === "cloud" && (options.secrets ?? []).includes(OLD_CLAUDE_SECRET)) {
        throw new Ds9Error("create", `${OLD_CLAUDE_SECRET} is the Claude sign-in an older DS9 stored, and DS9 no longer uses it: leave it out, and sbx's sign-in (${AGENT[agent].sbxSecret}) is attached. To remove it from the account: sbx --cloud secret rm ${OLD_CLAUDE_SECRET}`);
      }
      if (cloudKits) {
        if (options.base !== undefined) {
          throw new Ds9Error("create", `in the cloud, kits are built on Docker's ${agent} agent, so --base can't be given with kits or a layer that brings them`);
        }
        if (options.arch === "amd64") {
          throw new Ds9Error("create", "kits are built on this laptop, which makes arm64 templates, so --arch amd64 can't be given with kits in the cloud");
        }
        if (deps.buildKits === undefined) throw new Ds9Error("create", NO_BUILDER);
      }
      // A template built for the other agent has the other agent's CLI and none of this one's. One DS9 can't tell is let go.
      if (where === "cloud" && options.base?.startsWith("images/") === true && deps.templateAgent !== undefined) {
        const base = options.base;
        const lookUp = deps.templateAgent;
        const builtFor = await step(signal, timed("template agent", () => lookUp(base).catch(() => undefined)));
        if (builtFor !== undefined && builtFor !== agent) {
          throw new Ds9Error("create", `${base} was built for ${builtFor}, and this sandbox runs ${agent}. Build a template for ${agent}: ds9 kit build --push --agent ${agent} --kit <folder>`);
        }
      }
      if (network === "restricted" && options.repo !== undefined && !allow.includes("github.com:443")) allow.push("github.com:443");
      // A kit's rules don't reach a sandbox the API makes, so the layers' hosts go in its policy.
      if (where === "cloud" && network === "restricted") {
        for (const host of chosen.flatMap(([, layer]) => layer.hosts ?? []).map(allowHost)) if (!allow.includes(host)) allow.push(host);
      }
      if (where === "local" && network === "open") {
        const laptop = allow.find(h => LAPTOP.has(hostName(h)));
        if (laptop !== undefined) {
          throw new Ds9Error("create", `${laptop} is on the laptop, and an open sandbox can't reach the laptop. Make the sandbox restricted: --restricted --allow ${laptop}`);
        }
      }

      const warnings: string[] = [];
      if (leftOut.length > 0) {
        warnings.push(`this repo's .ds9/sandbox.json allows ${leftOut.join(", ")}, which is this laptop. It was left out. To allow it: ${leftOut.map(h => `--allow ${h}`).join(" ")}`);
      }
      if (repoKits !== undefined && repoKits.length > 0) {
        warnings.push(`${options.repo} brought its own kits: ${fileKits.join(", ")}. A kit can add network rules and runs build steps on this laptop.`);
      }
      const taken = new Set<string>();
      for (const w of ["local", "cloud"] as const) {
        const b = w === "local" ? deps.local : deps.cloud;
        if (b === undefined) continue;
        let rows: BoxInfo[];
        try { rows = await step(signal, timed(`list ${w}`, () => b.list())); } catch (e) {
          if (w === where || e instanceof Stop) throw e;
          warnings.push(`can't list ${w} sandboxes (${reason(e)}), so the name was only checked ${where === "local" ? "locally" : "in the cloud"}`);
          continue;
        }
        for (const row of rows) {
          taken.add(row.name);
          if (row.name === options.name) {
            throw new Ds9Error("create", w === where
              ? `${row.name} already exists and is ${row.status}.`
              : `${row.name} is a ${w} sandbox, not a ${where} one.`);
          }
        }
      }
      const name = options.name ?? generateName(
        options.repo !== undefined ? options.repo.split("/")[1]! : options.upload !== undefined ? (options.upload.split("/").filter(p => p !== "" && p !== "." && p !== "..").at(-1) ?? "box") : "box",
        taken);

      if (where === "cloud" && network === "restricted" && ownKits.length > 0) {
        // Named as the file writes them, each once: a file kit is matched by the path it was resolved or fetched to.
        const fileKeys = ownKits.slice(0, ownKits.length - (options.kits ?? []).length);
        const keyed: [string, string][] = [
          ...fileKits.map((k, i): [string, string] => [k, fileKits.length === fileKeys.length ? fileKeys[i]! : k]),
          ...(options.kits ?? []).map((k): [string, string] => [k, k]),
        ];
        const seen = new Set<string>();
        const named: string[] = [];
        for (const [kit, key] of keyed) if (!seen.has(key)) { seen.add(key); named.push(kit); }
        warnings.push(`a kit's network rules don't apply in the cloud, so the hosts these kits allow are not allowed in ${name}: ${named.join(", ")}. Add them with --allow.`);
      }
      // Not raced against the signal: the build must remove its own sandbox. What it leaves behind is said even after an interrupt.
      const size = buildSize(options.size);
      const record = cloudKits ? deps.kitTemplates : undefined;
      const buildTemplate = async (): Promise<string> => {
        let built: KitSet;
        try { built = await timed("kit template", () => deps.buildKits!(kits, { name, agent, ...size })); } catch (e) {
          if (aborted(signal) && e instanceof Ds9Error && e.leftBehind.length > 0) throw notMade(e.leftBehind);
          throw e;
        }
        if (aborted(signal)) throw notMade(built.warnings);
        warnings.push(...built.warnings);
        if (record !== undefined) warnings.push(...await noted(() => record.save(agent, kits, size, built.template)));
        return built.template;
      };
      // A template from the record is used with no build. If the cloud says it is gone, it is built again below.
      let template: string | undefined;
      if (record !== undefined) template = await step(signal, timed("template record", () => record.find(agent, kits, size).catch(() => undefined)));
      const recorded = template !== undefined;
      if (cloudKits && template === undefined) template = await buildTemplate();

      // Packed before the sandbox exists, so a folder that can't be packed, or is too large, costs nothing.
      let archive: Uint8Array | undefined;
      if (options.upload !== undefined) {
        try { archive = await step(signal, timed("pack upload", () => deps.snapshot!(options.upload!))); } catch (e) {
          if (e instanceof Stop) throw e;
          if (e instanceof Ds9Error && e.step === "upload") throw e;
          throw new Ds9Error("upload", reason(e), { cause: e });
        }
      }

      const given = options.secrets ?? [];
      const secrets = once([...given, ...(where === "cloud" ? await step(signal, cloudSecrets(backend, agent, chosen, given, warnings)) : [])]);
      const local = where === "local";
      const spec: CreateSpec = {
        name, agent, base: template ?? options.base ?? ownBase, kits: template === undefined ? kits : [],
        cpus: options.size?.cpus ?? (local ? 4 : 2), memoryGb: options.size?.memoryGb ?? (local ? 8 : 4),
        ttlMs: parseDuration(options.ttl ?? "8h"), onTimeout: options.onTimeout ?? "stop", arch: options.arch ?? "arm64",
        secrets, network, allow, labels: options.labels ?? {},
      };
      // Each layer's early work starts now that the name is checked, beside the sandbox's create.
      for (const [x, layer] of chosen) if (layer.ahead !== undefined) aheads.set(x, layer.ahead(name));
      // Not raced: the removal must not run before the sandbox exists. A create that rejects may still have made one.
      made = name;
      let info: BoxInfo;
      try { info = await timed("backend create", () => backend.create(spec)); } catch (e) {
        if (!recorded || !isTemplateGone(e) || aborted(signal)) { createFailed = true; throw e; }
        // The recorded template is gone, and the refused create made nothing: forget it, build it again, and try once more.
        made = undefined;
        warnings.push(...await noted(() => record!.forget(agent, kits, size)));
        if (aborted(signal)) throw notMade();
        warnings.push(`the recorded template ${spec.base} is gone from the cloud, so the kits were built again`);
        const again: CreateSpec = { ...spec, base: await buildTemplate() };
        made = name;
        try { info = await timed("backend create", () => backend.create(again)); } catch (e2) { createFailed = true; throw e2; }
      }
      madeInfo = info;
      if (aborted(signal)) throw new Stop();
      if (network === "open" && info.network === "restricted") {
        warnings.push(`asked for an open network, but the Docker account's default policy isn't Open, so ${name} is restricted`);
      }

      const sandbox = box(info, warnings);
      // The workspace steps and the beside layers run as two branches. A failed step removes nothing until both have
      // settled. Each branch stops before its next step once the signal fires.
      const go = (): void => { if (aborted(signal)) throw new Stop(); };
      const exec = async (stepName: string, argv: string[], opts?: ExecOptions, explain?: (why: string) => string): Promise<void> => {
        go();
        await timed(`${stepName} ${argv.slice(0, 2).join(" ")}`, () => attempt(stepName, argv.join(" "), () => backend.exec(name, argv, opts), explain));
      };
      const workspace = async (): Promise<void> => {
        await exec("create", ["mkdir", "-p", WORKDIR], undefined, why => `could not make ${WORKDIR} in ${name}: ${why}`);
        if (options.repo !== undefined) {
          const inWorkdir = { cwd: WORKDIR, timeoutMs: CLONE_TIMEOUT_MS };
          await exec("clone", ["git", "clone", `https://github.com/${options.repo}.git`, "."], inWorkdir);
          if (options.ref !== undefined) await exec("clone", ["git", "checkout", options.ref], inWorkdir);
          go();
          if (deps.repoProject === undefined && await asksForMore(backend, name)) {
            warnings.push("this repo's .ds9/sandbox.json asks for kits or a restricted network. A clone doesn't apply them yet: pass --kit, --restricted and --allow yourself.");
          }
        }
        if (archive !== undefined) {
          go();
          await timed("upload writeFile", () => attempt("upload", `writeFile ${UPLOAD}`, () => backend.writeFile(name, UPLOAD, archive)));
          await exec("upload", ["tar", "-xzf", UPLOAD, "-C", WORKDIR]);
          await exec("upload", ["rm", "-f", UPLOAD]);
        }
        go();
        const identity = await timed("identity", () => giveIdentity(backend, name, options.git));
        if (identity !== undefined) warnings.push(identity);
      };
      // Fires when the beside branch's work is no longer wanted: on an interrupt, or once the workspace branch failed.
      // An ahead's created gets it, so a branch outlives an interrupt by at most the call it has in flight.
      const besideStop = new AbortController();
      const stopBeside = (): void => besideStop.abort();
      const runLayer = (x: string, layer: Layer, stop?: AbortSignal): (() => Promise<string[]>) | undefined => {
        const ahead = aheads.get(x);
        if (ahead !== undefined) return () => ahead.created(sandbox, stop);
        return layer.created === undefined ? undefined : () => layer.created!.call(layer, sandbox, stop);
      };
      const besideNames = new Set<string>();
      for (const [x, layer] of chosen) if (layer.beside === true && (layer.needs ?? []).every(n => besideNames.has(n))) besideNames.add(x);
      // Every chosen layer's begin starts now, before the workspace's first step, and the beside layers wait for them.
      // Each gets the beside branch's signal.
      const begins = chosen.filter(([, layer]) => layer.begin !== undefined)
        .map(([x, layer]) => [x, timed(`${x} begin`, () => attempt(x, `${x} layer`, async () => { warnings.push(...await layer.begin!.call(layer, sandbox, besideStop.signal)); }))] as const);
      const begun = begins.length === 0 ? undefined : timed("layers begin", async () => {
        const failed = await settleAll(begins.map(([, p]) => p));
        if (failed.length > 0) throw withLeft(failed[0], failed.slice(1).flatMap(f => (f instanceof Ds9Error ? f.leftBehind : [])));
      });
      const beside = async (): Promise<void> => {
        if (begun !== undefined) await begun;
        for (const [x, layer] of chosen) {
          const created = besideNames.has(x) ? runLayer(x, layer, besideStop.signal) : undefined;
          if (created === undefined) continue;
          go();
          await timed(`${x} layer`, () => attempt(x, `${x} layer`, async () => { warnings.push(...await created()); }));
        }
      };
      signal?.addEventListener("abort", stopBeside, { once: true });
      if (aborted(signal)) stopBeside();
      let failures: unknown[];
      try {
        const workspaceDone = timed("workspace", workspace).catch((e: unknown) => { stopBeside(); throw e; });
        failures = await step(signal, settleAll([workspaceDone, beside()]));
      } finally { signal?.removeEventListener("abort", stopBeside); }
      if (failures.length > 0) {
        const first = failures[0];
        const others = failures.slice(1).flatMap(f => (f instanceof Ds9Error ? f.leftBehind : []));
        const gone = await discard();
        const left = [...(first instanceof Ds9Error ? first.leftBehind : []), ...(gone ? [] : [name]), ...others];
        if (!(first instanceof Ds9Error)) throw new Ds9Error("create", reason(first), { leftBehind: left, cause: first });
        throw new Ds9Error(first.step, first.message, { ...(first.command === undefined ? {} : { command: first.command }), leftBehind: left, cause: first.cause });
      }
      for (const [x, layer] of chosen) {
        const created = besideNames.has(x) ? undefined : runLayer(x, layer, signal);
        if (created === undefined) continue;
        await step(signal, timed(`${x} layer`, () => setUp(discard, name, x, `${x} layer`, async () => { warnings.push(...await created()); })));
      }
      return sandbox;
    } catch (e) {
      // Whatever went wrong, the layers' early work is undone, and what that left is said.
      let final: unknown;
      try { final = await failed(e); } catch (thrown) { final = thrown; }
      throw withLeft(final, await dropAhead());
    }

    // The error a failed create throws, without the early work's leftovers.
    async function failed(e: unknown): Promise<unknown> {
      if (!aborted(signal)) return withLeft(e, await toldLayers());
      if (made === undefined) return e instanceof Ds9Error && e.step === "interrupted" ? e : notMade();
      if (createFailed) await whoseIsIt(backend, made, options.name !== undefined);
      const gone = keep ? false : await discard();
      const left = await toldLayers();
      const error = interrupted(made, gone);
      return left.length === 0 ? error : new Ds9Error(error.step, error.message, { leftBehind: [...error.leftBehind, ...left] });
    }

    async function dropAhead(): Promise<string[]> {
      return (await Promise.all([...aheads.values()].map(a => a.drop().catch((err: unknown) => [reason(err)])))).flat();
    }

    // Once the sandbox was made and has been removed, each chosen layer hears of it, once.
    // What it returns, or its failure, is what it left behind.
    async function toldLayers(): Promise<string[]> {
      if (madeInfo === undefined || removal === undefined || !(await removal)) return [];
      const left: string[] = [];
      for (const [x, layer] of chosen) {
        if (layer.removed === undefined) continue;
        try { left.push(...await layer.removed(madeInfo, false)); } catch (err) {
          left.push(`the ${x} layer failed after ${madeInfo.name} was removed: ${reason(err)}`);
        }
      }
      return left;
    }
  }

  // The error, with more added to what it left behind.
  function withLeft(e: unknown, more: string[]): unknown {
    if (more.length === 0) return e;
    if (e instanceof Ds9Error) {
      return new Ds9Error(e.step, e.message, { ...(e.command === undefined ? {} : { command: e.command }), leftBehind: [...e.leftBehind, ...more], cause: e.cause });
    }
    return new Ds9Error("create", reason(e), { leftBehind: more, cause: e });
  }

  // After an interrupted create that rejected: returns when the sandbox is this call's to clean up, else throws.
  // A generated name is nobody else's, so a sandbox under it is this call's half-made one. A given name may be
  // another call's, so it is never removed then.
  async function whoseIsIt(backend: Backend, name: string, given: boolean): Promise<void> {
    let listed: boolean | undefined;
    try { listed = (await backend.list()).some(b => b.name === name); } catch { listed = undefined; }
    if (listed === false) throw notMade();
    if (!given) return;
    throw new Ds9Error("interrupted", listed
      ? `interrupted: creating ${name} failed, and a sandbox named ${name} exists. It was not removed, because another call may have made it`
      : `interrupted: creating ${name} failed, and DS9 couldn't check whether a sandbox named ${name} exists`,
    { leftBehind: [name] });
  }

  // Cloud workers have no Git identity. Give one, but never replace one: one exec checks and writes. A failure here
  // keeps the sandbox.
  async function giveIdentity(backend: Backend, name: string, given: GitIdentity | undefined): Promise<string | undefined> {
    let identity = given;
    if (identity === undefined && deps.gitIdentity !== undefined) {
      try { identity = await deps.gitIdentity(); } catch { identity = undefined; }
    }
    try {
      const r = await backend.exec(name, ["sh", "-c", IDENTITY, "sh", identity?.name ?? "", identity?.email ?? ""]);
      if (r.exitCode === 0) return undefined;
      if (r.exitCode === NO_IDENTITY) {
        return `${name} has no Git identity, so commits there will fail. Pass git: { name, email }, or set one on this machine with git config --global.`;
      }
      throw new Error(r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`);
    } catch (e) {
      return `couldn't set a Git identity in ${name} (${reason(e)})`;
    }
  }

  async function get(name: string, where?: Where): Promise<Box> {
    if (where !== undefined) {
      const found = (await side(where, "get").list()).find(b => b.name === name);
      if (found === undefined) throw new Ds9Error("get", `no ${where} sandbox named ${name}`);
      return box(found);
    }
    const mine = deps.local === undefined ? undefined : (await deps.local.list()).find(b => b.name === name);
    if (mine !== undefined && mine.status !== "stopped") return box(mine);
    if (deps.cloud === undefined) {
      if (mine !== undefined) return box(mine);
      throw new Ds9Error("get", `no sandbox named ${name}`);
    }
    let twin: BoxInfo | undefined;
    try { twin = (await deps.cloud.list()).find(b => b.name === name); } catch (e) {
      if (mine !== undefined) return box(mine, [`can't list cloud sandboxes (${reason(e)}), so ds9 can't tell whether ${name} was moved to the cloud`]);
      if (deps.local === undefined) throw e;
      throw new Ds9Error("get", `no local sandbox named ${name}, and can't list cloud sandboxes (${reason(e)})`, { cause: e });
    }
    if (twin !== undefined) return box(twin);
    if (mine !== undefined) return box(mine);
    throw new Ds9Error("get", `no sandbox named ${name}`);
  }

  async function list(options: { where?: Where } = {}): Promise<{ boxes: BoxInfo[]; warnings: string[] }> {
    const wanted = options.where === undefined ? (["local", "cloud"] as const).filter(w => (w === "local" ? deps.local : deps.cloud) !== undefined) : [options.where];
    const boxes: BoxInfo[] = [];
    const warnings: string[] = [];
    for (const w of wanted) {
      const backend = side(w, "list");
      try { boxes.push(...(await backend.list()).sort(byName)); } catch (e) {
        // A failed cloud listing is a warning only when a local listing is there to show.
        if (w === "cloud" && options.where === undefined && deps.local !== undefined) warnings.push(`can't list cloud sandboxes (${reason(e)})`);
        else throw e;
      }
    }
    return { boxes, warnings };
  }

  // One command in a throwaway sandbox. The sandbox is removed without a backup: nothing in it is worth pushing.
  async function run(options: RunOptions): Promise<RunOutcome> {
    const { command, cwd, env, timeoutMs, keep, ...createOptions } = options;
    const { signal } = options;
    if (aborted(signal)) throw notMade();
    if (command.length === 0) throw new Ds9Error("run", "give a command to run");
    const sandbox = await make(createOptions, keep === true);
    const name = sandbox.info.name;
    const warnings = [...sandbox.warnings];
    let logFailed = false;
    const blockedNow = async (): Promise<NetworkEntry[]> => {
      try { return await sandbox.network.blocked(); } catch { logFailed = true; return []; }
    };
    // Never raced: an interrupt waits for the removal (a second signal is the way out of one that hangs).
    const discard = async (): Promise<boolean> => {
      if (keep === true) return false;
      return removeSure(() => sandbox.remove({ force: true }), side(sandbox.info.where, "run"), name);
    };

    // Everything after the create sits inside one try, so a throw anywhere still reaches the cleanup.
    let removed = false;
    let result: ExecResult;
    let blocked: NetworkEntry[];
    try {
      const before = await step(signal, blockedNow());
      const execOptions: ExecOptions = {};
      if (cwd !== undefined) execOptions.cwd = cwd;
      if (env !== undefined) execOptions.env = env;
      if (timeoutMs !== undefined) execOptions.timeoutMs = timeoutMs;
      result = await step(signal, sandbox.exec(command, execOptions));
      blocked = newlyBlocked(before, await step(signal, blockedNow()));
    } catch (e) {
      removed = await discard();
      if (aborted(signal)) throw interrupted(name, removed);
      if (removed) throw e;
      // Still there, because removal failed or keep is set: say which sandbox, since a generated name can't be found otherwise.
      throw new Ds9Error("run", reason(e), {
        cause: e,
        leftBehind: [name],
        ...(e instanceof Ds9Error && e.command !== undefined ? { command: e.command } : {}),
      });
    }
    if (logFailed) warnings.push(`couldn't read ${name}'s network log, so the refused hosts may be missing`);
    removed = await discard();
    // An interrupt that came after the command ended still ends in a rejection.
    if (aborted(signal)) throw interrupted(name, removed);
    if (keep !== true && !removed) warnings.push(`couldn't remove ${name}: it is still there`);

    const outcome: RunOutcome = { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, box: name, kept: !removed, blocked, warnings };
    if (result.truncated === true) outcome.truncated = true;
    return outcome;
  }

  // Kits, then the chosen layers' kits, in make's order, built into a cloud template.
  async function buildKits(options: BuildOptions): Promise<{ template: string; kits: string[]; warnings: string[] }> {
    const agent = checkedAgent("kits", options.agent);
    side("cloud", "kits");
    const kits = once([...(options.kits ?? []), ...chooseLayers(layers, options.layers ?? [], "kits").flatMap(([, layer]) => layer.kits ?? [])]);
    if (kits.length === 0) throw new Ds9Error("kits", "give kits to build: --kit, --tailnet or --t3");
    if (deps.buildKits === undefined) throw new Ds9Error("kits", NO_BUILDER);
    if (options.name !== undefined) validateName(options.name);
    const name = options.name ?? generateName("kits", new Set());
    const { signal } = options;
    if (aborted(signal)) throw notMade();
    // Not raced against the signal, as in create: the build must remove its own sandbox, and what it leaves behind is said.
    let built: KitSet;
    try { built = await deps.buildKits(kits, { name, agent, ...buildSize(options) }); } catch (e) {
      if (aborted(signal)) throw notMade(e instanceof Ds9Error ? e.leftBehind : []);
      throw e;
    }
    if (aborted(signal)) throw notMade(built.warnings);
    const warnings = [...built.warnings];
    const record = deps.kitTemplates;
    if (record !== undefined) warnings.push(...await noted(() => record.save(agent, kits, buildSize(options), built.template)));
    return { template: built.template, kits, warnings };
  }

  return {
    create, get, list, run, buildKits,
    async sweep() { throw new Ds9Error("sweep", "a sweep runs on a laptop with sbx"); },
    layers,
    async saveNetwork(box, dir) {
      if (deps.saveAllow === undefined) throw new Ds9Error("save", "this entry can't write a project file");
      const { added } = await deps.saveAllow(dir, (await box.network.reached()).map(e => e.host));
      return { added };
    },
  };
}
