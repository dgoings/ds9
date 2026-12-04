import { homedir } from "node:os";
import { parseArgs } from "node:util";
import type { Ds9 } from "../core.ts";
import { Ds9Error } from "../errors.ts";
import { createDs9 } from "../index.ts";
import { spawnRunner, type Runner } from "../proc.ts";
import type { TailscaleCredentials } from "../tailnet/api.ts";
import { tailscaleCredentials } from "../tailnet/credentials.ts";
import { t3Cli } from "../t3/t3.ts";
import { commands, PROMPT_AFTER, THREAD_PROMPT_AFTER, UsageError, type Values } from "./commands.ts";
import { claudeToken, dockerCredentials } from "./credentials.ts";
import { timed } from "../timing.ts";
import { errorJson, USAGE } from "./output.ts";
import { terminalPrompter, type Prompter } from "./setup.ts";

export interface Io {
  stdout: (text: string) => void;
  // Bytes written as they are; a command falls back to decoding them into stdout when it is absent.
  stdoutBytes?: (data: Uint8Array) => void;
  stderr: (text: string) => void; cwd: string; env: Record<string, string | undefined>; ds9?: Ds9; now?: () => Date;
  // Aborted by the first SIGINT or SIGTERM during run, create, agent or logs.
  signal?: AbortSignal;
  // For the keychain; spawnRunner unless given.
  runner?: Runner;
  // True when stdout is a terminal, which is when pair colors its QR.
  isTTY?: boolean;
  // True when stdin and stdout are both a terminal, which ds9 claude login needs to sign in.
  terminal?: boolean;
  // For ds9 sweep install and uninstall; the user's home folder, user id, `bin/ds9` of this checkout and platform unless given.
  home?: string; uid?: number; program?: string; platform?: string;
  // For ds9 setup: where it asks, when stdin is a terminal. Absent, setup only reports.
  prompt?: Prompter;
}

export async function main(argv: string[], io: Io): Promise<number> {
  // Everything after the first `--` is the command to run, untouched.
  const split = argv.indexOf("--");
  let flags = split === -1 ? argv : argv.slice(0, split);
  const rest = split === -1 ? undefined : argv.slice(split + 1);
  // Read from the raw arguments, since the parse may be what failed.
  const wantsJson = flags.includes("--json");
  const usage = (why?: string): number => {
    io.stderr((why === undefined ? "" : `ds9: ${why}\n`) + USAGE);
    if (wantsJson) io.stdout(errorJson(new Ds9Error("usage", why ?? "give a command")));
    return 2;
  };
  // Help and the version take --json anywhere, as every command does.
  const bare = flags.filter(f => f !== "--json");
  if (bare.length === 1 && (bare[0] === "--help" || bare[0] === "-h" || bare[0] === "help")) {
    io.stdout(USAGE);
    return 0;
  }
  if (bare[0] === "--version" || bare[0] === "version") flags = ["version", ...bare.slice(1), ...(wantsJson ? ["--json"] : [])];
  const name = flags[0];
  if (name === undefined || flags.every(f => f === "--json")) return usage();
  const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (command === undefined) return usage(`unknown command "${name}"`);

  let values: Values = {};
  try {
    const parsed = parseArgs({ args: flags.slice(1), options: command.options, allowPositionals: true, strict: true });
    values = parsed.values as Values;
    const job = command.plan({ positionals: parsed.positionals, values, rest, io });
    // A command that needs no sandboxes (the sweep job) builds no Ds9 and reads no Docker credentials.
    if ("standalone" in job) return await job.standalone();
    const runner = io.runner ?? spawnRunner;
    const t3 = { cli: t3Cli(io.env, io.home ?? homedir()), claudeToken: () => claudeToken(io.env, runner) };
    const ds9 = io.ds9 ?? createDs9({ ...await dockerOptions(io), tailnet: tailnetOptions(io), t3 });
    return await job(ds9);
  } catch (e) {
    if (e instanceof UsageError) return usage(e.message);
    const code = (e as { code?: string }).code ?? "";
    if (e instanceof TypeError && /^ERR_PARSE_ARGS/.test(code)) return usage((name === "agent" || name === "thread") && code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? promptHint(e.message, name === "agent" ? PROMPT_AFTER : THREAD_PROMPT_AFTER) : e.message);
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof Ds9Error && e.step === "interrupted") {
      if (values.json === true) io.stdout(errorJson(e));
      else io.stderr(interruptedLine(e, values.cloud === true));
      return 130;
    }
    if (values.json === true) {
      io.stdout(e instanceof Ds9Error ? errorJson(e) : JSON.stringify({ ok: false, error: { step: "unknown", message, leftBehind: [] } }) + "\n");
    } else {
      io.stderr(`ds9 ${name}: ${message}\n`);
      if (e instanceof Ds9Error && e.leftBehind.length > 0) io.stderr(`Left behind: ${e.leftBehind.join(", ")}\n`);
    }
    return 1;
  }
}

// An unknown flag to agent or thread may be a prompt that starts with "-". The parser's own advice quotes only part of such a prompt, so
// its first sentence is kept and the advice is ours.
function promptHint(message: string, after: string): string {
  const unknown = /^(Unknown option '.*?')\. To specify/s.exec(message);
  return `${unknown === null ? message.replace(/[.\s]+$/, "") : unknown[1]}. A prompt that starts with "-" goes after --: ${after}`;
}

// Commands that make a sandbox, and the one that follows a run: an interrupt between the create and the end can leave
// a sandbox behind under a name never printed, and an interrupt of agent stops the following and not the run. A kit build
// makes a throwaway cloud sandbox, so it waits for the build to remove it, as create and run do.
export const interruptible = (command: string | undefined): boolean =>
  command === "run" || command === "create" || command === "kit" || command === "agent" || command === "logs";

// The one line an interrupted run or create ends with.
// Any other interrupt (one whose create failed) is its message, and what it left behind.
function interruptedLine(e: Ds9Error, cloud: boolean): string {
  const there = /^interrupted: (\S+) is still there$/.exec(e.message);
  if (there !== null) return `ds9: interrupted. ${there[1]} is still there: remove it with ds9 rm ${there[1]} --force ${cloud ? "--cloud" : "--local"}\n`;
  const gone = /^interrupted: (\S+) was removed$/.exec(e.message);
  if (gone !== null) return `ds9: interrupted. Removed ${gone[1]}\n`;
  return `ds9: ${e.message}\n` + (e.leftBehind.length > 0 ? `Left behind: ${e.leftBehind.join(", ")}\n` : "");
}

// What SIGINT or SIGTERM does during one of those. The first asks the command to stop: it removes its sandbox
// and its own ending prints what happened, so this prints nothing. A second is the way out of a removal that
// hangs: it says a sandbox may be left behind and exits 130 at once.
export function interruptHandler(controller: AbortController, stderr: (text: string) => void, exit: (code: number) => void): () => void {
  let seen = 0;
  return () => {
    seen += 1;
    if (seen === 1) controller.abort();
    else if (seen === 2) {
      stderr("ds9: interrupted. A sandbox may be left behind: run ds9 ls\n");
      exit(130);
    }
  };
}

// Read only when a layer needs them.
function tailnetOptions(io: Io): { credentials: () => Promise<TailscaleCredentials | undefined> } {
  return { credentials: () => tailscaleCredentials(io.env, io.runner ?? spawnRunner) };
}

async function dockerOptions(io: Io): Promise<{ docker?: { username: string; token: string } }> {
  const docker = await timed("docker credentials", () => dockerCredentials(io.env, io.runner ?? spawnRunner));
  return docker === undefined ? {} : { docker };
}

if (import.meta.main) {
  const io: Io = {
    stdout: s => { process.stdout.write(s); },
    stdoutBytes: d => { process.stdout.write(d); },
    stderr: s => { process.stderr.write(s); },
    isTTY: process.stdout.isTTY === true,
    terminal: process.stdin.isTTY === true && process.stdout.isTTY === true,
    cwd: process.cwd(),
    env: process.env,
  };
  if (process.argv[2] === "setup" && process.stdin.isTTY === true) io.prompt = terminalPrompter(process.stdin, process.stdout);
  // Other commands keep the default: a signal ends them.
  if (interruptible(process.argv[2])) {
    const controller = new AbortController();
    const onSignal = interruptHandler(controller, s => { process.stderr.write(s); }, code => { process.stderr.write("", () => process.exit(code)); });
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    io.signal = controller.signal;
  }
  const code = await main(process.argv.slice(2), io);
  // Let what was written reach a pipe before the process ends.
  await Promise.all([process.stdout, process.stderr].map(s => new Promise<void>(done => s.write("", () => done()))));
  process.exit(code);
}
