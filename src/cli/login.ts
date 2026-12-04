// ds9 login <agent>: the sign-in sbx stores for an agent, made the way sbx makes it. DS9 never sees the sign-in: the user
// signs in to sbx's own agent, or to sbx's own cloud OAuth flow, in their terminal (docs/spikes.md, "sbx's own Claude
// login", and "Codex as a second agent").
//
// Laptop: sbx keeps the sign-in made in any laptop sandbox as its global secret for the agent's service (anthropic or
// openai), which reaches every laptop sandbox. So DS9 runs the agent in a throwaway sandbox on an empty folder, the user
// signs in and leaves, and DS9 removes that sandbox by its name. For Claude the user types /login in Claude; for Codex,
// sbx asks "Sign in to ChatGPT now?" itself and runs ChatGPT's browser sign-in, which comes back to localhost:1455 on this
// laptop. Cloud: `sbx --cloud secret set <service> --oauth` runs a browser sign-in and stores it in the Docker cloud
// account. Setup's Claude step runs the same code.
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner } from "../proc.ts";
import { sbxSignIns } from "../signin.ts";
import { AGENT, type Agent } from "../agents.ts";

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

const REMOVE_MS = 120_000;
export const place = (cloud: boolean): string => (cloud ? "in the cloud" : "on the laptop");
export function loginArgv(agent: Agent, cloud: true): string[];
export function loginArgv(agent: Agent, cloud: false, name: string, folder: string): string[];
export function loginArgv(agent: Agent, cloud: boolean, name?: string, folder?: string): string[] {
  return cloud ? ["sbx", "--cloud", "secret", "set", AGENT[agent].service, "--oauth"] : ["sbx", "run", AGENT[agent].base, "--name", name!, folder!];
}

// What the user does in the sign-in, and the advice when it didn't take: by agent and side.
const SAY: Record<Agent, { laptop: string; cloud: string; again: string }> = {
  claude: {
    laptop: "Claude opens in a throwaway sandbox. DS9 removes it when you leave.\n"
      + "In Claude, type /login, open the link it prints, and paste the code back. Then type /exit.\n",
    cloud: "sbx opens a Claude sign-in in your browser. Sign in there, and come back here.\n",
    again: "in Claude, type /login, open the link it prints, and paste the code back.",
  },
  codex: {
    laptop: "Codex opens in a throwaway sandbox. DS9 removes it when you leave.\n"
      + "sbx asks \"Sign in to ChatGPT now?\": answer y, open the link it prints in a browser on this laptop, and sign in. "
      + "The browser comes back to localhost:1455, where sbx is waiting. When Codex starts, type /quit.\n",
    cloud: "sbx prints a ChatGPT sign-in link. Open it in a browser on this laptop and sign in: the browser comes back to "
      + "localhost:1455, where sbx is waiting. Then come back here.\n",
    again: "answer y when sbx asks to sign in to ChatGPT, and finish the sign-in in the browser.",
  },
};
// The advice after a laptop sign-in that didn't take.
export const laptopAgain = (agent: Agent): string => SAY[agent].again;

// Whether sbx stores a sign-in for the agent on that side, from `sbx [--cloud] secret ls --service <service> -q`, which
// prints only names. Throws, with sbx's words, when it can't list them.
export async function sbxHas(runner: Runner, agent: Agent, cloud: boolean): Promise<boolean> {
  try { return (await sbxSignIns(runner, agent, cloud)).length > 0; } catch (e) {
    throw new Error(`DS9 couldn't check sbx for a ${AGENT[agent].title} sign-in ${place(cloud)}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function agentLogin(deps: LoginDeps, agent: Agent, cloud: boolean): Promise<LoginOutcome> {
  if (await sbxHas(deps.runner, agent, cloud)) return { state: "already" };
  if (!deps.terminal) return { state: "no-terminal" };
  const held = (deps.hold ?? holdInterrupts)();
  let why: string | undefined;
  try {
    why = cloud ? await cloudSignIn(deps, agent) : await laptopSignIn(deps, agent);
  } finally {
    held.release();
  }
  let there: boolean;
  try { there = await sbxHas(deps.runner, agent, cloud); } catch (e) {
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

async function cloudSignIn(deps: LoginDeps, agent: Agent): Promise<string | undefined> {
  deps.out(SAY[agent].cloud);
  return attached(deps.runner, loginArgv(agent, true));
}

async function laptopSignIn(deps: LoginDeps, agent: Agent): Promise<string | undefined> {
  const name = `ds9-login-${(deps.tag ?? (() => randomBytes(4).toString("hex")))()}`;
  // An empty folder, so the sandbox can see nothing of the user's. realpath: sbx mounts it at the same path inside.
  const folder = realpathSync(mkdtempSync(join(deps.tmp ?? tmpdir(), "ds9-login-")));
  try {
    deps.out(SAY[agent].laptop);
    return await attached(deps.runner, loginArgv(agent, false, name, folder));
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

// While the sign-in runs, Ctrl-C is the user's way out of the agent or the browser flow: it reaches sbx, which is in the
// same process group, and DS9 notes it and goes on to remove the sandbox, instead of ending first. A closed terminal
// (SIGHUP) or SIGTERM is held the same way, so the sandbox is still removed.
const HELD_SIGNALS = ["SIGINT", "SIGHUP", "SIGTERM"] as const;
export function holdInterrupts(): Held {
  let seen = false;
  const on = (): void => { seen = true; };
  for (const s of HELD_SIGNALS) process.on(s, on);
  return { interrupted: () => seen, release: () => { for (const s of HELD_SIGNALS) process.removeListener(s, on); } };
}
