import type { Agent } from "./agents.ts";
import { Ds9Error } from "./errors.ts";
import type { ExecOptions, ExecResult, SpawnOptions } from "./types.ts";

export const SERVICE = "ds9 service: "; // a run's label starts with this when a layer keeps it going for the sandbox itself
export const isService = (info: { label?: string }): boolean => info.label?.startsWith(SERVICE) === true;
export const RUNS = "/home/agent/.ds9/runs";
const DEFAULT_CWD = "/home/agent/workspace";
const DEFAULT_PAGE = 262_144;
const MAX_PAGE = 4_194_304;

export type ProcState = { state: "running" } | { state: "exited"; exitCode: number } | { state: "lost" };
export type Signal = "TERM" | "KILL" | "INT" | "HUP";
// agent: an agent run's agent. A record made before DS9 noted it has none (src/agent.ts, runAgent).
export interface ProcInfo { id: string; kind: "process" | "agent"; agent?: Agent; label?: string; argv: string[]; cwd: string; startedAt: string }
export interface OutputPage { data: Uint8Array; next: number; end: boolean }
export interface StartOptions { label?: string; cwd?: string; env?: Record<string, string> }
export interface Target {
  name: string; runs: string;
  exec(argv: string[], opts?: ExecOptions): Promise<ExecResult>;
  spawn(argv: string[], opts?: SpawnOptions): Promise<void>;
  write(path: string, data: Uint8Array): Promise<void>;
}

// "$1" is the run folder. They are fixed strings: every value reaches them as a positional argument.
const PREPARE = 'umask 077; mkdir -p "$1"';
const RUNNER = 'd="$1"; shift; cat /proc/sys/kernel/random/boot_id > "$d/boot" 2>/dev/null; "$@" > "$d/stdout" 2> "$d/stderr" < /dev/null & echo $! > "$d/pid.tmp"; mv "$d/pid.tmp" "$d/pid"; wait $!; echo $? > "$d/exit.tmp"; mv "$d/exit.tmp" "$d/exit"';
const STATE = 'd="$1"; if [ ! -d "$d" ]; then echo none; elif [ -f "$d/exit" ]; then echo "exited $(cat "$d/exit")"; elif [ ! -f "$d/pid" ]; then if [ -f "$d/boot" ] && [ "$(cat "$d/boot")" != "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)" ]; then echo lost; else echo starting; fi; elif [ "$(cat "$d/boot" 2>/dev/null)" = "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)" ] && kill -0 "$(cat "$d/pid")" 2>/dev/null; then echo running; else echo lost; fi';
const PAGE = 'f="$1/$2"; [ -f "$f" ] || { echo 0; exit 0; }; wc -c < "$f"; tail -c "+$3" "$f" | head -c "$4" | base64';
const SIGNAL = 'kill -"$2" "$(cat "$1/pid")"';
const REMOVE = 'rm -rf "$1"';
// "$1" is the runs folder and "$2" the STATE script. Prints "yes" when a run is running or starting, else "no", then the newest
// time any file under the runs folder changed, in seconds. A service run (see SERVICE) counts for neither. stat -c is GNU's and stat -f is BSD's: the sandbox has the first.
const ACTIVITY = 'o=$(for d in "$1"/*/; do [ -d "$d" ] || continue; grep -q \'"label":"ds9 service: \' "${d}meta.json" 2>/dev/null && continue; s=$(sh -c "$2" ds9-run "${d%/}"); if [ "$s" = running ] || [ "$s" = starting ]; then echo yes; fi; find "$d" -type f -exec sh -c \'for f; do stat -c %Y "$f" 2>/dev/null || stat -f %m "$f"; done\' ds9-run {} + 2>/dev/null; done); if echo "$o" | grep -q yes; then echo yes; else echo no; fi; echo "$o" | grep -v yes | sort -n | tail -1; true';
const LIST = 'for m in "$1"/*/meta.json; do [ -f "$m" ] && { cat "$m"; echo; }; done; true';
// PREPARE for a service run. "$2" is the service's label as its record's JSON reads, and "$3" the STATE script. First
// removes the folder of each run of that service that was lost, as a run whose folder came back with a move is. Its
// exited runs are kept: their logs say why they ended. The clean-up can't fail the start: the mkdir's status is the script's.
const PREPARE_SERVICE = 'umask 077; for d in "${1%/*}"/*/; do [ -f "${d}meta.json" ] || continue; grep -qF -- "$2" "${d}meta.json" || continue; [ "$(sh -c "$3" ds9-run "${d%/}")" = lost ] && rm -rf "${d%/}"; done; mkdir -p "$1"';

const ACTIVITY_LIMIT_MS = 60_000;
const ID = /^[a-z0-9-]{1,64}$/;
const CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
const randomChars = (): string => Array.from({ length: 4 }, () => CHARS[Math.floor(Math.random() * CHARS.length)]).join("");
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

export function newRunId(now: Date = new Date(), random: () => string = randomChars): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "z").toLowerCase();
  return `${stamp}-${random()}`;
}

type RawState = "none" | "starting" | ProcState;

function checkId(id: string): void {
  if (!ID.test(id)) throw new Ds9Error("process", `${JSON.stringify(id)} is not a run id`);
}

async function rawState(target: Target, id: string): Promise<RawState> {
  const r = await target.exec(["sh", "-c", STATE, "ds9-run", `${target.runs}/${id}`], { cwd: "/" });
  if (r.exitCode !== 0) throw new Ds9Error("process", `could not read the state of ${id} in ${target.name}: ${(r.stderr || r.stdout).trim().slice(-500)}`);
  const out = r.stdout.trim();
  if (out === "none" || out === "starting") return out;
  if (out === "running") return { state: "running" };
  if (out === "lost") return { state: "lost" };
  const m = /^exited (\d+)$/.exec(out);
  if (m !== null) return { state: "exited", exitCode: Number(m[1]) };
  throw new Ds9Error("process", `could not read the state of ${id} in ${target.name}: unexpected "${out.slice(0, 100)}"`);
}

function decode(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class Proc {
  readonly info: ProcInfo;
  private target: Target;

  constructor(target: Target, info: ProcInfo) {
    this.target = target;
    this.info = info;
  }

  get id(): string { return this.info.id; }

  async state(): Promise<ProcState> {
    const s = await rawState(this.target, this.id);
    if (s === "none") throw new Ds9Error("process", `no run ${this.id} in ${this.target.name}`);
    return s === "starting" ? { state: "running" } : s;
  }

  async output(opts: { stream?: "stdout" | "stderr"; from?: number; maxBytes?: number } = {}): Promise<OutputPage> {
    const from = opts.from ?? 0;
    const maxBytes = opts.maxBytes ?? DEFAULT_PAGE;
    if (!Number.isInteger(from) || from < 0) throw new Ds9Error("output", `from must be a whole number of bytes, not ${from}`);
    if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Ds9Error("output", `maxBytes must be a positive whole number, not ${maxBytes}`);
    if (maxBytes > MAX_PAGE) throw new Ds9Error("output", `maxBytes is at most ${MAX_PAGE}, not ${maxBytes}`);
    const stream = opts.stream ?? "stdout";
    const r = await this.target.exec(
      ["sh", "-c", PAGE, "ds9-run", `${this.target.runs}/${this.id}`, stream, String(from + 1), String(maxBytes)], { cwd: "/" });
    if (r.exitCode !== 0) throw new Ds9Error("output", `could not read ${stream} of ${this.id} in ${this.target.name}: ${(r.stderr || r.stdout).trim().slice(-500)}`);
    const nl = r.stdout.indexOf("\n");
    const size = Number((nl < 0 ? r.stdout : r.stdout.slice(0, nl)).trim());
    const data = nl < 0 ? new Uint8Array() : decode(r.stdout.slice(nl + 1));
    const next = from + data.length;
    return { data, next, end: next >= size };
  }

  async *follow(opts: { stream?: "stdout" | "stderr"; from?: number; pollMs?: number; signal?: AbortSignal } = {}): AsyncIterable<Uint8Array> {
    const pollMs = opts.pollMs ?? 500;
    let from = opts.from ?? 0;
    while (opts.signal?.aborted !== true) {
      const s = await this.state();   // read before the page, so a page read after an end is the last
      const page = await this.output({ ...(opts.stream === undefined ? {} : { stream: opts.stream }), from });
      if (page.data.length > 0) yield page.data;
      from = page.next;
      if (!page.end) continue;
      if (s.state !== "running") return;
      await sleep(pollMs);
    }
  }

  async wait(opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<ProcState> {
    const pollMs = opts.pollMs ?? 500;
    const started = Date.now();
    for (;;) {
      const s = await this.state();
      if (s.state !== "running") return s;
      if (opts.timeoutMs !== undefined && Date.now() - started >= opts.timeoutMs) {
        throw new Ds9Error("wait", `${this.id} was still running in ${this.target.name} after ${opts.timeoutMs / 1000}s. It goes on.`);
      }
      await sleep(pollMs);
    }
  }

  async signal(sig: Signal): Promise<void> {
    if ((await this.state()).state !== "running") throw new Ds9Error("signal", `${this.id} is not running in ${this.target.name}`);
    const r = await this.target.exec(["sh", "-c", SIGNAL, "ds9-run", `${this.target.runs}/${this.id}`, sig], { cwd: "/" });
    if (r.exitCode !== 0) throw new Ds9Error("signal", `could not send ${sig} to ${this.id} in ${this.target.name}: ${(r.stderr || r.stdout).trim().slice(-500)}`);
  }
}

export async function startProc(target: Target, argv: string[], opts: StartOptions & { kind?: "process" | "agent"; agent?: Agent; startWaitMs?: number } = {}): Promise<Proc> {
  const id = newRunId();
  const info: ProcInfo = {
    id, kind: opts.kind ?? "process", ...(opts.agent === undefined ? {} : { agent: opts.agent }),
    ...(opts.label === undefined ? {} : { label: opts.label }),
    argv, cwd: opts.cwd ?? DEFAULT_CWD, startedAt: new Date().toISOString(),
  };
  const dir = `${target.runs}/${id}`;
  // A run's folder travels with a move and its process does not, so starting a service again removes the records of its
  // runs that were lost, in the same command that makes the folder.
  const prepare = opts.label !== undefined && isService(opts)
    ? ["sh", "-c", PREPARE_SERVICE, "ds9-run", dir, JSON.stringify({ label: opts.label }).slice(1, -1), STATE]
    : ["sh", "-c", PREPARE, "ds9-run", dir];
  const made = await target.exec(prepare, { cwd: "/" });
  if (made.exitCode !== 0) throw new Ds9Error("start", `could not make the run folder in ${target.name}: ${(made.stderr || made.stdout).trim().slice(-500)}`);
  const giveUp = async (err: Ds9Error): Promise<never> => {
    let left: string[] = [];
    try {
      const r = await target.exec(["sh", "-c", REMOVE, "ds9-run", dir], { cwd: "/" });
      if (r.exitCode !== 0) left = [`run folder ${dir} in ${target.name}`];
    } catch { left = [`run folder ${dir} in ${target.name}`]; }
    if (left.length === 0) throw err;
    throw new Ds9Error(err.step, err.message, { ...(err.command === undefined ? {} : { command: err.command }), leftBehind: left, cause: err });
  };
  // Written as a file, not through stdin: a cloud exec can't take stdin.
  try { await target.write(`${dir}/meta.json`, new TextEncoder().encode(JSON.stringify(info))); } catch (e) {
    return giveUp(new Ds9Error("start", `could not write the run's record in ${target.name}: ${e instanceof Error ? e.message : String(e)}`, { cause: e }));
  }
  try {
    await target.spawn(["sh", "-c", RUNNER, "ds9-run", dir, ...argv], { cwd: info.cwd, label: `ds9-${id}`, ...(opts.env === undefined ? {} : { env: opts.env }) });
  } catch (e) {
    return giveUp(e instanceof Ds9Error ? e : new Ds9Error("start", `could not start the process in ${target.name}`, { cause: e }));
  }
  const proc = new Proc(target, info);
  for (let waited = 0; waited <= (opts.startWaitMs ?? 10_000); waited += 200) {
    const s = await rawState(target, id);
    if (s !== "none" && s !== "starting") return proc;
    await sleep(200);
  }
  return giveUp(new Ds9Error("start", `the process did not start in ${target.name}`));
}

export async function getProc(target: Target, id: string): Promise<Proc> {
  checkId(id);
  const r = await target.exec(["cat", `${target.runs}/${id}/meta.json`], { cwd: "/" });
  if (r.exitCode !== 0) throw new Ds9Error("process", `no run ${id} in ${target.name}`);
  try {
    return new Proc(target, JSON.parse(r.stdout) as ProcInfo);
  } catch (e) {
    throw new Ds9Error("process", `the record of ${id} in ${target.name} can't be read`, { cause: e });
  }
}

// Is any run running, and when did a run's files last change? Only a way to run a command is needed.
export async function activity(target: Pick<Target, "exec" | "runs">): Promise<{ running: boolean; last?: string }> {
  const r = await target.exec(["sh", "-c", ACTIVITY, "ds9-run", target.runs, STATE], { cwd: "/", timeoutMs: ACTIVITY_LIMIT_MS });
  if (r.exitCode !== 0) throw new Ds9Error("activity", `could not read the runs: ${(r.stderr || r.stdout).trim().slice(-500)}`);
  const [answer, seconds] = r.stdout.split("\n");
  if (answer !== "yes" && answer !== "no") throw new Ds9Error("activity", `could not read the runs: unexpected "${r.stdout.trim().slice(0, 100)}"`);
  const last = Number(seconds);
  return { running: answer === "yes", ...(seconds !== undefined && seconds.trim() !== "" && Number.isFinite(last) ? { last: new Date(last * 1000).toISOString() } : {}) };
}

export async function listProcs(target: Target): Promise<ProcInfo[]> {
  const r = await target.exec(["sh", "-c", LIST, "ds9-run", target.runs], { cwd: "/" });
  if (r.exitCode !== 0) throw new Ds9Error("process", `could not list the runs in ${target.name}: ${(r.stderr || r.stdout).trim().slice(-500)}`);
  const out: ProcInfo[] = [];
  for (const line of r.stdout.split("\n")) {
    if (line.trim() === "") continue;
    try { out.push(JSON.parse(line) as ProcInfo); } catch { /* a half-written record is skipped */ }
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
