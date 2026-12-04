import { spawn } from "node:child_process";
import { Ds9Error } from "./errors.ts";

// `doneWhen`: the command has said all it has to once its stdout so far passes. It then gets DONE_GRACE_MS to exit by
// itself, and its own exit code counts if it does. If it doesn't, it is taken as done with code 0, and stopped: for a
// command that answers, then stays up waiting on something else. Such a command's exit code is never seen.
// `terminal`: the command gets this process's stdin, stdout and stderr, for a command the user works in (ds9
// login). Nothing is captured: stdout and stderr come back empty, and `input` and `doneWhen` don't apply.
export interface ProcOptions { input?: string | Uint8Array; cwd?: string; env?: Record<string, string>; timeoutMs?: number; doneWhen?: (stdout: string) => boolean; terminal?: boolean }
export interface RunResult { code: number; stdout: string; stderr: string }
export type Runner = (argv: string[], opts?: ProcOptions) => Promise<RunResult>;

// DS9's only agent sign-ins are sbx's (src/signin.ts). A Claude token or an OpenAI key in DS9's own environment is never
// passed on: no command DS9 runs gets one, from DS9's environment or from the env it is given. sbx would otherwise fall
// back to a host OPENAI_API_KEY for Codex.
const NEVER_PASSED = ["CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY"];
function childEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const name of NEVER_PASSED) delete env[name];
  return env;
}

const DONE_GRACE_MS = 200;
// A command is stopped with SIGTERM, then SIGKILL if it is still up this long after.
const KILL_GRACE_MS = 2_000;

export const spawnRunner: Runner = (argv, opts = {}) =>
  new Promise((resolve, reject) => {
    const [program, ...args] = argv;
    const child = spawn(program!, args, {
      cwd: opts.cwd,
      env: childEnv(opts.env),
      stdio: opts.terminal === true ? "inherit" : ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const stdout = (): string => Buffer.concat(out).toString("utf8");
    const stderr = (): string => Buffer.concat(err).toString("utf8");
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    let kill: NodeJS.Timeout | undefined;
    // SIGTERM, then SIGKILL if the command is still up KILL_GRACE_MS later. That timer never keeps this process up.
    const stop = (): void => {
      child.kill("SIGTERM");
      kill = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
      kill.unref();
    };
    if (opts.timeoutMs !== undefined) {
      timer = setTimeout(() => { timedOut = true; stop(); }, opts.timeoutMs);
    }
    let done = false;
    child.stdout?.on("data", (d: Buffer) => {
      out.push(d);
      if (done || opts.doneWhen === undefined) return;
      if (!opts.doneWhen(stdout())) return;
      done = true;
      clearTimeout(timer);
      grace = setTimeout(() => {
        settled = true;
        resolve({ code: 0, stdout: stdout(), stderr: stderr() });
        stop();
      }, DONE_GRACE_MS);
    });
    child.stderr?.on("data", (d: Buffer) => err.push(d));
    child.stdin?.on("error", () => {}); // the child may exit before reading its input
    child.on("error", (e) => {
      clearTimeout(timer); clearTimeout(grace);
      settled = true;
      reject(new Ds9Error("spawn", `could not start ${program}: ${e.message}`, { command: argv.join(" "), cause: e }));
    });
    child.on("close", (code) => {
      clearTimeout(timer); clearTimeout(grace); clearTimeout(kill);
      if (settled) return;
      settled = true;
      let text = stderr();
      if (timedOut) {
        text += `${text && !text.endsWith("\n") ? "\n" : ""}timed out after ${opts.timeoutMs! / 1000}s`;
        resolve({ code: 124, stdout: stdout(), stderr: text });
      } else {
        resolve({ code: code ?? 1, stdout: stdout(), stderr: text });
      }
    });
    if (opts.terminal === true) return;
    if (opts.input !== undefined) child.stdin!.end(opts.input);
    else child.stdin!.end();
  });

export type Detacher = (argv: string[], opts?: { env?: Record<string, string> }) => Promise<void>;

// Starts argv as a host process that outlives this one, and resolves once it has started.
export const spawnDetached: Detacher = (argv, opts = {}) =>
  new Promise((resolve, reject) => {
    const [program, ...args] = argv;
    const child = spawn(program!, args, {
      detached: true,
      stdio: "ignore",
      env: childEnv(opts.env),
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
