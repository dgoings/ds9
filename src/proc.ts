import { spawn } from "node:child_process";
import { Ds9Error } from "./errors.ts";

// `doneWhen`: the command has said all it has to once its stdout so far passes. It is then taken as done with code 0, and
// stopped (SIGTERM): for a command that answers, then stays up waiting on something else.
export interface ProcOptions { input?: string | Uint8Array; cwd?: string; env?: Record<string, string>; timeoutMs?: number; doneWhen?: (stdout: string) => boolean }
export interface RunResult { code: number; stdout: string; stderr: string }
export type Runner = (argv: string[], opts?: ProcOptions) => Promise<RunResult>;

export const spawnRunner: Runner = (argv, opts = {}) =>
  new Promise((resolve, reject) => {
    const [program, ...args] = argv;
    const child = spawn(program!, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs !== undefined) {
      timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, opts.timeoutMs);
    }
    let done = false;
    child.stdout.on("data", (d: Buffer) => {
      out.push(d);
      if (done || opts.doneWhen === undefined) return;
      const stdout = Buffer.concat(out).toString("utf8");
      if (!opts.doneWhen(stdout)) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGTERM");
      resolve({ code: 0, stdout, stderr: Buffer.concat(err).toString("utf8") });
    });
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.stdin.on("error", () => {}); // the child may exit before reading its input
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Ds9Error("spawn", `could not start ${program}: ${e.message}`, { command: argv.join(" "), cause: e }));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (done) return;
      const stdout = Buffer.concat(out).toString("utf8");
      let stderr = Buffer.concat(err).toString("utf8");
      if (timedOut) {
        stderr += `${stderr && !stderr.endsWith("\n") ? "\n" : ""}timed out after ${opts.timeoutMs! / 1000}s`;
        resolve({ code: 124, stdout, stderr });
      } else {
        resolve({ code: code ?? 1, stdout, stderr });
      }
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });

export type Detacher = (argv: string[], opts?: { env?: Record<string, string> }) => Promise<void>;

// Starts argv as a host process that outlives this one, and resolves once it has started.
export const spawnDetached: Detacher = (argv, opts = {}) =>
  new Promise((resolve, reject) => {
    const [program, ...args] = argv;
    const child = spawn(program!, args, {
      detached: true,
      stdio: "ignore",
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
    });
    child.on("error", (e) => {
      reject(new Ds9Error("spawn", `could not start ${program}: ${e.message}`, { command: argv.join(" "), cause: e }));
    });
    child.on("spawn", () => { child.unref(); resolve(); });
  });

export async function check(runner: Runner, step: string, argv: string[], opts?: ProcOptions): Promise<RunResult> {
  const r = await runner(argv, opts);
  if (r.code !== 0) {
    const detail = (r.stderr.trim() ? r.stderr : r.stdout).trim().slice(-2000);
    throw new Ds9Error(step, `${argv[0]} ${argv[1]} exited ${r.code}: ${detail}`, { command: argv.join(" ") });
  }
  return r;
}
