import { Box, WORKDIR } from "./box.ts";
import { Ds9Error } from "./errors.ts";
import { generateName, validateName } from "./names.ts";
import { allowHost, hostName, LAPTOP, parseDuration } from "./units.ts";
import { newlyBlocked } from "./netlog.ts";
import type { Backend, BoxInfo, CreateSpec, ExecOptions, ExecResult, Network, NetworkEntry, Project, Where } from "./types.ts";

export { WORKDIR };

export interface GitIdentity { name?: string; email: string }
export interface CreateOptions {
  where: Where; name?: string; base?: string; kits?: string[];
  size?: { cpus?: number; memoryGb?: number }; ttl?: string; onTimeout?: "stop" | "delete"; arch?: "arm64" | "amd64";
  repo?: string; ref?: string; upload?: string; secrets?: string[]; network?: Network; allow?: string[]; labels?: Record<string, string>;
  git?: GitIdentity;
}
export interface RunOptions extends CreateOptions { command: string[]; cwd?: string; env?: Record<string, string>; timeoutMs?: number; keep?: boolean }
export interface RunOutcome {
  exitCode: number; stdout: string; stderr: string; truncated?: true;
  box: string; kept: boolean; blocked: NetworkEntry[]; warnings: string[];
}

export interface Deps {
  local?: Backend; cloud?: Backend;
  // The project file for an upload folder, and the folder that holds its `.ds9`, which `./` kits are resolved against.
  project?: (dir: string) => Promise<{ dir: string; project: Project }>;
  snapshot?: (dir: string) => Promise<Uint8Array>;
  kitPath?: (dir: string, entry: string) => string;
  gitIdentity?: () => Promise<GitIdentity | undefined>;
  saveAllow?: (dir: string, hosts: string[]) => Promise<{ added: string[]; project: Project }>;
}
export interface Ds9 {
  create(options: CreateOptions): Promise<Box>;
  get(name: string, where?: Where): Promise<Box>;
  list(options?: { where?: Where }): Promise<{ boxes: BoxInfo[]; warnings: string[] }>;
  run(options: RunOptions): Promise<RunOutcome>;
  saveNetwork(box: Box, dir: string): Promise<{ added: string[] }>;
}

const REPO = /^[\w.-]+\/[\w.-]+$/;
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const byName = (a: BoxInfo, b: BoxInfo): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const other = (where: Where): Where => (where === "local" ? "cloud" : "local");
const UPLOAD = "/tmp/ds9-upload.tgz";
const CLONE_TIMEOUT_MS = 10 * 60_000;

// One step in a sandbox that was just made. If it throws or exits non-zero, the sandbox goes with it.
async function setUp(
  backend: Backend, name: string, step: string, command: string, action: () => Promise<ExecResult | void>,
  explain: (why: string) => string = why => why,
): Promise<void> {
  let failure: string;
  let cause: unknown;
  try {
    const r = await action();
    if (r === undefined || r.exitCode === 0) return;
    failure = r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`;
  } catch (e) { failure = reason(e); cause = e; }
  let leftBehind: string[] = [];
  try { await backend.remove(name); } catch { leftBehind = [name]; }
  throw new Ds9Error(step, explain(failure), { command, leftBehind, cause });
}

// A clone's project file comes from inside the sandbox, so nothing in it is applied: it only says whether to warn.
async function asksForMore(backend: Backend, name: string): Promise<boolean> {
  try {
    const file = JSON.parse(new TextDecoder().decode(await backend.readFile(name, `${WORKDIR}/.ds9/sandbox.json`)));
    return (Array.isArray(file.kits) && file.kits.length > 0) || file.network === "restricted";
  } catch { return false; } // no file, or not one that asks for anything
}

export function makeDs9(deps: Deps): Ds9 {
  const side = (where: Where, step: string): Backend => {
    const backend = where === "local" ? deps.local : deps.cloud;
    if (backend === undefined) {
      throw new Ds9Error(step, where === "cloud" ? "the cloud isn't set up: give createDs9 a Docker username and token" : "this entry has no local backend");
    }
    return backend;
  };
  const box = (info: BoxInfo, warnings: string[] = []): Box =>
    new Box(info, info.where === "local" ? deps.local! : deps.cloud!, deps.cloud, warnings);

  async function create(options: CreateOptions): Promise<Box> {
    const { where } = options;
    const backend = side(where, "create");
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

    let project: Project | undefined;
    let projectDir: string | undefined;
    if (options.upload !== undefined && deps.project !== undefined) ({ dir: projectDir, project } = await deps.project(options.upload));
    const network: Network = options.network ?? project?.network ?? "open";
    const allow = [...new Set([...(project?.allow ?? []), ...(options.allow ?? [])].map(allowHost))];
    const kits = [
      ...(project?.kits ?? []).map(entry =>
        entry.startsWith("./") && deps.kitPath !== undefined && projectDir !== undefined ? deps.kitPath(projectDir, entry) : entry),
      ...(options.kits ?? []),
    ];
    if (network === "restricted" && options.repo !== undefined && !allow.includes("github.com:443")) allow.push("github.com:443");
    if (where === "local" && network === "open") {
      const laptop = allow.find(h => LAPTOP.has(hostName(h)));
      if (laptop !== undefined) {
        throw new Ds9Error("create", `${laptop} is on the laptop, and an open sandbox can't reach the laptop. Make the sandbox restricted: --restricted --allow ${laptop}`);
      }
    }

    if (options.name !== undefined) validateName(options.name);
    const warnings: string[] = [];
    const taken = new Set<string>();
    for (const w of ["local", "cloud"] as const) {
      const b = w === "local" ? deps.local : deps.cloud;
      if (b === undefined) continue;
      let rows: BoxInfo[];
      try { rows = await b.list(); } catch (e) {
        if (w === where) throw e;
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

    // Packed before the sandbox exists, so a folder that can't be packed, or is too large, costs nothing.
    let archive: Uint8Array | undefined;
    if (options.upload !== undefined) {
      try { archive = await deps.snapshot!(options.upload); } catch (e) {
        if (e instanceof Ds9Error && e.step === "upload") throw e;
        throw new Ds9Error("upload", reason(e), { cause: e });
      }
    }

    const local = where === "local";
    const spec: CreateSpec = {
      name, base: options.base ?? "claude", kits,
      cpus: options.size?.cpus ?? (local ? 4 : 2), memoryGb: options.size?.memoryGb ?? (local ? 8 : 4),
      ttlMs: parseDuration(options.ttl ?? "8h"), onTimeout: options.onTimeout ?? "stop", arch: options.arch ?? "arm64",
      secrets: options.secrets ?? [], network, allow, labels: options.labels ?? {},
    };
    const info = await backend.create(spec);
    if (network === "open" && info.network === "restricted") {
      warnings.push(`asked for an open network, but the Docker account's default policy isn't Open, so ${name} is restricted`);
    }

    const exec = (step: string, argv: string[], opts?: ExecOptions, explain?: (why: string) => string) =>
      setUp(backend, name, step, argv.join(" "), () => backend.exec(name, argv, opts), explain);
    await exec("create", ["mkdir", "-p", WORKDIR], undefined, why => `could not make ${WORKDIR} in ${name}: ${why}`);
    if (options.repo !== undefined) {
      const inWorkdir = { cwd: WORKDIR, timeoutMs: CLONE_TIMEOUT_MS };
      await exec("clone", ["git", "clone", `https://github.com/${options.repo}.git`, "."], inWorkdir);
      if (options.ref !== undefined) await exec("clone", ["git", "checkout", options.ref], inWorkdir);
      if (await asksForMore(backend, name)) {
        warnings.push("this repo's .ds9/sandbox.json asks for kits or a restricted network. A clone doesn't apply them yet: pass --kit, --restricted and --allow yourself.");
      }
    }
    if (archive !== undefined) {
      await setUp(backend, name, "upload", `writeFile ${UPLOAD}`, () => backend.writeFile(name, UPLOAD, archive));
      await exec("upload", ["tar", "-xzf", UPLOAD, "-C", WORKDIR]);
      await exec("upload", ["rm", "-f", UPLOAD]);
    }
    const identity = await giveIdentity(backend, name, options.git);
    if (identity !== undefined) warnings.push(identity);
    return box(info, warnings);
  }

  // Cloud workers have no Git identity. Give one, but never replace one. A failure here keeps the sandbox.
  async function giveIdentity(backend: Backend, name: string, given: GitIdentity | undefined): Promise<string | undefined> {
    try {
      const probe = await backend.exec(name, ["git", "config", "--global", "user.email"]);
      if (probe.exitCode === 0 && probe.stdout.trim() !== "") return undefined;
      let identity = given;
      if (identity === undefined && deps.gitIdentity !== undefined) {
        try { identity = await deps.gitIdentity(); } catch { identity = undefined; }
      }
      if (identity === undefined) {
        return `${name} has no Git identity, so commits there will fail. Pass git: { name, email }, or set one on this machine with git config --global.`;
      }
      const write = async (key: string, value: string): Promise<void> => {
        const r = await backend.exec(name, ["git", "config", "--global", key, value]);
        if (r.exitCode !== 0) throw new Error(r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`);
      };
      if (identity.name !== undefined) await write("user.name", identity.name);
      await write("user.email", identity.email);
      return undefined;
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
    if (command.length === 0) throw new Ds9Error("run", "give a command to run");
    const sandbox = await create(createOptions);
    const name = sandbox.info.name;
    const warnings = [...sandbox.warnings];
    let logFailed = false;
    const blockedNow = async (): Promise<NetworkEntry[]> => {
      try { return await sandbox.network.blocked(); } catch { logFailed = true; return []; }
    };
    const discard = async (): Promise<boolean> => {
      if (keep === true) return false;
      try { await sandbox.remove({ force: true }); return true; } catch { return false; }
    };

    // Everything after the create sits inside one try, so a throw anywhere still reaches the cleanup.
    let removed = false;
    let result: ExecResult;
    let blocked: NetworkEntry[];
    try {
      const before = await blockedNow();
      const execOptions: ExecOptions = {};
      if (cwd !== undefined) execOptions.cwd = cwd;
      if (env !== undefined) execOptions.env = env;
      if (timeoutMs !== undefined) execOptions.timeoutMs = timeoutMs;
      result = await sandbox.exec(command, execOptions);
      blocked = newlyBlocked(before, await blockedNow());
    } catch (e) {
      removed = await discard();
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
    if (keep !== true && !removed) warnings.push(`couldn't remove ${name}: it is still there`);

    const outcome: RunOutcome = { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, box: name, kept: !removed, blocked, warnings };
    if (result.truncated === true) outcome.truncated = true;
    return outcome;
  }

  return {
    create, get, list, run,
    async saveNetwork(box, dir) {
      if (deps.saveAllow === undefined) throw new Ds9Error("save", "this entry can't write a project file");
      const { added } = await deps.saveAllow(dir, (await box.network.reached()).map(e => e.host));
      return { added };
    },
  };
}
