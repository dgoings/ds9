// ds9 claude login: the Claude sign-in sbx stores, made the way sbx makes it. DS9 never sees the sign-in: the user signs
// in to sbx's own Claude, or to sbx's own cloud OAuth flow, in their terminal (docs/spikes.md, "sbx's own Claude login").
//
// Laptop: sbx keeps the sign-in Claude makes with /login in any laptop sandbox as its global secret `anthropic`, which
// reaches every laptop sandbox. So DS9 runs Claude in a throwaway sandbox on an empty folder, the user signs in and
// leaves, and DS9 removes that sandbox by its name. Cloud: `sbx --cloud secret set anthropic --oauth` runs a browser
// sign-in and stores it in the Docker cloud account. Setup's Claude step runs the same code.
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner } from "../proc.ts";

export interface Held { interrupted(): boolean; release(): void }
export interface LoginDeps {
  runner: Runner;
  // What the user reads before and after the sign-in.
  out: (text: string) => void;
  // stdin and stdout are a terminal. Without one, nothing runs past the check.
  terminal: boolean;
  // The folder the throwaway folder goes in. The system's temporary folder unless given.
  tmp?: string;
  // The throwaway sandbox's name ends in this. Random unless given.
  tag?: () => string;
  // Keeps Ctrl-C from ending DS9 while the sign-in runs, so its sandbox is always removed. Process-wide unless given.
  hold?: () => Held;
}
// already: sbx had a sign-in on that side, and nothing ran. no-terminal: it had none, and there is no terminal to sign
// in from. Otherwise the sign-in ran, and the check after it found one or didn't.
export type LoginOutcome =
  | { state: "already" } | { state: "no-terminal" } | { state: "signed-in" }
  | { state: "not-signed-in"; interrupted: boolean; why: string };

const LIST_MS = 30_000;
const REMOVE_MS = 120_000;
export const place = (cloud: boolean): string => (cloud ? "in the cloud" : "on the laptop");
export const loginFix = (cloud: boolean): string => (cloud ? "ds9 claude login --cloud" : "ds9 claude login");
export function loginArgv(cloud: true): string[];
export function loginArgv(cloud: false, name: string, folder: string): string[];
export function loginArgv(cloud: boolean, name?: string, folder?: string): string[] {
  return cloud ? ["sbx", "--cloud", "secret", "set", "anthropic", "--oauth"] : ["sbx", "run", "claude", "--name", name!, folder!];
}

// Whether sbx stores a Claude sign-in on that side, from `sbx [--cloud] secret ls --service anthropic -q`, which prints
// only names. Throws, with sbx's words, when it can't list them.
export async function sbxHasClaude(runner: Runner, cloud: boolean): Promise<boolean> {
  let r;
  try { r = await runner(["sbx", ...(cloud ? ["--cloud"] : []), "secret", "ls", "--service", "anthropic", "-q"], { timeoutMs: LIST_MS }); } catch (e) {
    throw new Error(`DS9 couldn't check sbx for a Claude sign-in ${place(cloud)}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (r.code !== 0) throw new Error(`DS9 couldn't check sbx for a Claude sign-in ${place(cloud)}: ${r.stderr.trim() || `sbx secret ls exited ${r.code}`}`);
  return r.stdout.split("\n").some(l => l.trim() !== "");
}

export async function claudeLogin(deps: LoginDeps, cloud: boolean): Promise<LoginOutcome> {
  if (await sbxHasClaude(deps.runner, cloud)) return { state: "already" };
  if (!deps.terminal) return { state: "no-terminal" };
  const held = (deps.hold ?? holdInterrupts)();
  let why: string | undefined;
  try {
    why = cloud ? await cloudSignIn(deps) : await laptopSignIn(deps);
  } finally {
    held.release();
  }
  let there: boolean;
  try { there = await sbxHasClaude(deps.runner, cloud); } catch (e) {
    return { state: "not-signed-in", interrupted: held.interrupted(), why: e instanceof Error ? e.message : String(e) };
  }
  if (there) return { state: "signed-in" };
  return { state: "not-signed-in", interrupted: held.interrupted(), why: why ?? "no sign-in was made" };
}

// What went wrong in the run, if anything: sbx's exit code, or why it couldn't start.
async function attached(runner: Runner, argv: string[]): Promise<string | undefined> {
  try {
    const r = await runner(argv, { terminal: true });
    return r.code === 0 ? undefined : `sbx exited ${r.code}`;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

async function cloudSignIn(deps: LoginDeps): Promise<string | undefined> {
  deps.out("sbx opens a Claude sign-in in your browser. Sign in there, and come back here.\n");
  return attached(deps.runner, loginArgv(true));
}

async function laptopSignIn(deps: LoginDeps): Promise<string | undefined> {
  const name = `ds9-login-${(deps.tag ?? (() => randomBytes(4).toString("hex")))()}`;
  // An empty folder, so the sandbox can see nothing of the user's. realpath: sbx mounts it at the same path inside.
  const folder = realpathSync(mkdtempSync(join(deps.tmp ?? tmpdir(), "ds9-login-")));
  try {
    deps.out("Claude opens in a throwaway sandbox. DS9 removes it when you leave.\n"
      + "In Claude, type /login, open the link it prints, and paste the code back. Then type /exit.\n");
    return await attached(deps.runner, loginArgv(false, name, folder));
  } finally {
    await remove(deps, name);
    rmSync(folder, { recursive: true, force: true });
  }
}

// By its exact name. One sbx never made (the run failed first) is already gone, which is fine.
async function remove(deps: LoginDeps, name: string): Promise<void> {
  let said: string;
  try {
    const r = await deps.runner(["sbx", "rm", "--force", name], { timeoutMs: REMOVE_MS });
    if (r.code === 0) return;
    said = (r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`).split("\n").at(-1)!;
  } catch (e) {
    said = e instanceof Error ? e.message : String(e);
  }
  if (/not found|no such sandbox|does not exist/i.test(said)) return;
  deps.out(`Could not remove the sandbox ${name} (${said}). Remove it: sbx rm --force ${name}\n`);
}

// While the sign-in runs, Ctrl-C is the user's way out of Claude or the browser flow: it reaches sbx, which is in the
// same process group, and DS9 notes it and goes on to remove the sandbox, instead of ending first.
function holdInterrupts(): Held {
  let seen = false;
  const on = (): void => { seen = true; };
  process.on("SIGINT", on);
  return { interrupted: () => seen, release: () => { process.removeListener("SIGINT", on); } };
}
