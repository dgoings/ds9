// ds9 setup: the steps of docs/setup.md, as one guided command that is safe to run again. Each step checks; when
// something is missing, it says what to do in a line or two, asks for a value or waits for the user, and checks again.
// With --check, --json or no terminal to ask in, it only reports. Secrets are read without echo, go to the keychain
// on stdin through src/keychain.ts, and are never printed.
import { createHash } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Runner } from "../proc.ts";
import { hasItem, itemAccount, storable, storeItem } from "../keychain.ts";
import { T3, t3Cli } from "../t3/t3.ts";
import { TAILSCALE_ITEMS } from "../tailnet/credentials.ts";
import { DOCKER_ITEMS } from "./credentials.ts";
import { agentLogin, place as side, sbxHas } from "./login.ts";
import { AGENT, AGENTS, isAgent, loginCommand, type Agent } from "../agents.ts";
import { OLD_CLAUDE_SECRET } from "../claude.ts";
import { POLICY_INIT, POLICY_WHY, policyUnset } from "../local/sbx.ts";

export interface Prompter {
  // A line the user types, shown as typed. Undefined at the end of input.
  line(question: string): Promise<string | undefined>;
  // A line read without echo, for a secret.
  secret(question: string): Promise<string | undefined>;
  // Ends the session: the terminal goes back to how it was. Setup calls it once, at the end.
  close?(): void;
  // Gives the terminal back until the next question, for a program the user works in (ds9 login's sign-in).
  pause?(): void;
}

// Ctrl-C at a prompt. ds9 setup stops with exit 130.
export class SetupInterrupted extends Error {
  constructor() { super("setup was interrupted"); this.name = "SetupInterrupted"; }
}

export interface SetupDeps {
  runner: Runner;
  env: Record<string, string | undefined>;
  home: string;
  platform: string;
  // process.versions.node.
  nodeVersion: string;
  // skills/ds9-subagents in this install.
  skillSource: string;
  // Absent: nothing to ask in, so setup only reports.
  prompt?: Prompter;
  // The Docker cloud account's Claude sign-ins that aren't sbx's, for the one an older DS9 stored. Asked once the Docker
  // token is in; absent, or failing, nothing is said about it.
  cloudClaude?: () => Promise<string[]>;
  out: (text: string) => void;
}
// replaceSkill: put this install's copy of the skill in place of a symlink or a copy DS9 didn't make (not with check).
export interface SetupOptions { tailnet: boolean; t3: boolean; check: boolean; replaceSkill: boolean }

// ok: in place. missing: something to do. note: DS9 can't check it, or the user chose to keep what is there.
export type StepState = "ok" | "missing" | "note";
export interface StepReport { id: string; title: string; state: StepState; detail: string; fix?: string }
// agents, preferredAgent: what config.json records, once the user has chosen.
export interface SetupReport { ok: boolean; steps: StepReport[]; next: string; agents?: Agent[]; preferredAgent?: Agent }

// What a check found. `act`, when interactive: asks for a value or offers a change, then the step is checked again.
// A missing step with no act prints its fix and, when interactive, waits for the user to do it.
// `wait: false`: nothing the user can do now, so a missing step isn't waited for.
interface Found { state: StepState; detail: string; fix?: string; next?: string; act?: () => Promise<void>; wait?: false }
// A check that gives undefined doesn't apply to this user (the sign-in or skill of an agent they don't run): it is
// neither printed nor reported.
interface Step { id: string; title: string; check: () => Promise<Found | undefined> }

const SKILL = "ds9-subagents";
// The keychain item of the Claude token an older DS9 read. DS9 never reads or removes it now.
const OLD_CLAUDE_ITEM = "ds9-claude-token";
const MARKER = ".ds9-install.json";
const SBX_INSTALL = "brew install docker/tap/sbx";
// The oldest sbx DS9 is checked against. 0.55 changed how rm, host folders and secret headers behave.
const SBX_MIN = "0.55.0";
const SBX_UPGRADE = "brew upgrade --cask docker/tap/sbx";
// Whether a version such as "v0.54.1" or "v0.55.1-nightly.3" is older than min ("0.55.0"), by its first three numbers.
// One DS9 can't read is not called old.
function olderThan(version: string, min: string): boolean {
  const parts = (v: string): number[] | undefined => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v);
    return m === null ? undefined : [Number(m[1]), Number(m[2]), Number(m[3])];
  };
  const a = parts(version), b = parts(min)!;
  if (a === undefined) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}
const DOCKER_TOKENS_URL = "https://app.docker.com/settings/personal-access-tokens";

// The policy docs/setup.md gives in "The tailnet policy". Keep the two the same.
export const TAILNET_POLICY = `{
  "tagOwners": {
    "tag:sbx": ["autogroup:admin"]
  },

  "grants": [
    // Your own devices reach each other on every port.
    {"src": ["autogroup:member"], "dst": ["autogroup:self"], "ip": ["*"]},
    // Your devices reach sandboxes on every port: T3's link and pairing (80),
    // \`ds9 pair --https\` and \`ds9 serve\` (443), and dev servers such as :3000.
    {"src": ["autogroup:member"], "dst": ["tag:sbx"], "ip": ["*"]},
    // A sandbox reaches another sandbox only on the ports DS9 serves.
    {"src": ["tag:sbx"], "dst": ["tag:sbx"], "ip": ["tcp:80", "tcp:443"]}
    // No rule lets a sandbox reach your devices.
  ],

  "nodeAttrs": [
    // Stops tailscaled's captive-portal check, which makes a stream of
    // approval requests in the sandbox proxy.
    {"target": ["tag:sbx"], "attr": ["disable-captive-portal-detection"]}
  ],

  "tests": [
    {"src": "tag:sbx", "accept": ["tag:sbx:80", "tag:sbx:443"],
     "deny": ["tag:sbx:3773", "tag:sbx:3000", "tag:sbx:22"]},
    // Use the email you log in to Tailscale with.
    {"src": "you@example.com",
     "accept": ["tag:sbx:80", "tag:sbx:443", "tag:sbx:3000", "tag:sbx:3773"]}
  ]
}`;

export async function setup(deps: SetupDeps, opts: SetupOptions): Promise<SetupReport> {
  try { return await steps(deps, opts); } finally { deps.prompt?.close?.(); }
}

async function steps(deps: SetupDeps, opts: SetupOptions): Promise<SetupReport> {
  const interactive = deps.prompt !== undefined && !opts.check;
  const say = deps.out;
  const { steps, chosen } = plan(deps, opts, interactive);
  const reports: StepReport[] = [];
  let next: string | undefined;
  say(interactive ? "DS9 setup. Each step checks first; nothing that is in place is changed.\n\n" : "DS9 setup: checking only, nothing is changed.\n\n");
  for (const step of steps) {
    let found = await step.check();
    if (found === undefined) continue;
    // A step in place with an act offers a change (the agents). It is printed once, and again only if it changed.
    if (found.state === "ok" && found.act !== undefined) {
      say(line(step.title, found));
      const was = found.detail;
      await found.act();
      found = (await step.check())!;
      if (found.detail !== was || found.state !== "ok") say(line(step.title, found));
      if (found.state !== "ok" && found.fix !== undefined) say(indent(found.fix));
      reports.push(report(step, found));
      if (found.state === "missing" && next === undefined) next = found.next ?? (found.fix === undefined ? undefined : "ds9 setup");
      continue;
    }
    // A step with an act does it, once: steps only have one when interactive, or with --replace-skill. Interactive, a
    // missing step with none is waited for.
    const acted = found.state !== "ok" && (found.act !== undefined || (interactive && found.state === "missing" && found.wait !== false));
    if (acted) {
      say(line(step.title, found));
      if (found.fix !== undefined) say(indent(found.fix));
      if (found.act !== undefined) await found.act();
      else await waitFor(deps.prompt!);
      found = (await step.check())!;
    }
    say(line(step.title, found));
    if (found.state !== "ok" && found.fix !== undefined && !acted) say(indent(found.fix));
    reports.push(report(step, found));
    if (found.state === "missing" && next === undefined) next = found.next ?? (found.fix === undefined ? undefined : "ds9 setup");
    // Nothing else works off macOS.
    if (step.id === "macos" && found.state === "missing") break;
  }
  const ok = reports.every(r => r.state !== "missing");
  const agent = chosen()?.preferred ?? "claude";
  next ??= opts.t3 ? `ds9 create --agent ${agent} --t3 --repo <owner/name>` : opts.tailnet ? `ds9 create --agent ${agent} --tailnet` : `ds9 run --agent ${agent} -- uname -a`;
  say("\n" + summary(reports, ok, next));
  const c = chosen();
  return { ok, steps: reports, next, ...(c === undefined ? {} : { agents: c.agents, preferredAgent: c.preferred }) };
}

function report(step: Step, found: Found): StepReport {
  const r: StepReport = { id: step.id, title: step.title, state: found.state, detail: found.detail };
  if (found.fix !== undefined) r.fix = found.fix;
  return r;
}

// The lines a step prints.
const mark = (s: StepState): string => (s === "ok" ? "✓" : s === "missing" ? "✗" : "-");
const line = (title: string, f: Found): string => `${mark(f.state)} ${title}: ${f.detail}\n`;
const indent = (text: string): string => text.split("\n").map(l => `    ${l}\n`).join("");

function summary(reports: StepReport[], ok: boolean, next: string): string {
  const titles = (s: StepState) => reports.filter(r => r.state === s).map(r => r.title).join(", ");
  const lines: string[] = [];
  if (ok) lines.push("Everything DS9 needs is in place.");
  else {
    if (titles("ok") !== "") lines.push(`In place: ${titles("ok")}.`);
    lines.push(`Missing: ${titles("missing")}.`);
  }
  if (titles("note") !== "") lines.push(`To look at: ${titles("note")}.`);
  lines.push(`Next: ${next}`);
  return lines.join("\n") + "\n";
}

// Waits while the user does what the fix says. Then the step is checked again: if it is still missing, setup goes on.
async function waitFor(prompt: Prompter): Promise<void> {
  await prompt.line("Press Enter to check again: ");
}

const yes = (answer: string | undefined): boolean => answer !== undefined && /^\s*y(es)?\s*$/i.test(answer);

// The program answers at all: a missing program makes the runner throw.
async function answers(runner: Runner, argv: string[]): Promise<{ code: number; stdout: string; stderr: string } | undefined> {
  try { return await runner(argv, { timeoutMs: 30_000 }); } catch { return undefined; }
}

function plan(deps: SetupDeps, opts: SetupOptions, interactive: boolean): { steps: Step[]; chosen: () => AgentChoice | undefined } {
  const { runner, env } = deps;
  const account = env.USER ?? "ds9";
  const set = (name: string): boolean => env[name] !== undefined && env[name] !== "";

  // Asks for each missing item, and before replacing one that is there. An empty answer stores nothing.
  const fill = async (items: { item: string; ask: string; secret: boolean }[]): Promise<void> => {
    const prompt = deps.prompt!;
    for (const { item, ask, secret } of items) {
      // A replace names the item's own account, so the item is updated, not joined by a second one.
      const there = await itemAccount(runner, item);
      if (there !== undefined) {
        if (!yes(await prompt.line(`The keychain item ${item} is already there. Replace it? [y/N] `))) continue;
      }
      const raw = secret ? await prompt.secret(ask) : await prompt.line(ask);
      const value = (raw ?? "").trim();
      if (value === "") { deps.out(`    Nothing stored in ${item}.\n`); continue; }
      if (!storable(value)) { deps.out(`    DS9 can't store that value safely: it has a space, a quote or a backslash. Nothing stored in ${item}.\n`); continue; }
      try {
        await storeItem(runner, item, there !== undefined && there !== "" ? there : account, value);
        deps.out(`    Stored ${item} in the keychain.\n`);
      } catch (e) {
        deps.out(`    ${e instanceof Error ? e.message : String(e)}\n`);
      }
    }
  };
  // A pair of keychain items, or the two variables that take their place.
  const items = async (names: string[], vars: string[]): Promise<{ from: "env" | "keychain" } | { lacking: string[] }> => {
    if (vars.every(set)) return { from: "env" };
    const lacking: string[] = [];
    for (const n of names) if (!(await hasItem(runner, n))) lacking.push(n);
    return lacking.length === 0 ? { from: "keychain" } : { lacking };
  };
  const where = (r: { from: "env" | "keychain" }, vars: string[], names: string[]): string =>
    r.from === "env" ? `from ${vars.join(" and ")}` : `in the keychain (${names.join(", ")})`;

  // What an older DS9 left: the keychain item of its Claude token, and its Claude sign-in in the cloud account.
  const leftovers = async (): Promise<string[]> => {
    const notes: string[] = [];
    if (await hasItem(runner, OLD_CLAUDE_ITEM)) {
      notes.push(`The keychain item ${OLD_CLAUDE_ITEM} holds the Claude token an older DS9 used. DS9 no longer reads it. To remove it: security delete-generic-password -s ${OLD_CLAUDE_ITEM}`);
    }
    if (dockerOk && deps.cloudClaude !== undefined) {
      let others: string[] = [];
      try { others = await deps.cloudClaude(); } catch { others = []; }
      if (others.includes(OLD_CLAUDE_SECRET)) {
        notes.push(`The Docker cloud account has ${OLD_CLAUDE_SECRET}, the Claude sign-in an older DS9 stored. DS9 no longer uses it. To remove it: sbx --cloud secret rm ${OLD_CLAUDE_SECRET}`);
      }
    }
    return notes;
  };
  // The agents the user chose, once the agents step has read them. Undefined: none chosen, so every agent is checked.
  let choice: AgentChoice | undefined;
  const runs = (agent: Agent): boolean => choice === undefined || choice.agents.includes(agent);

  // sbx's own sign-in for an agent, which ds9 login <agent> makes, and the only one DS9 uses. For Claude, an older DS9
  // used a Claude token; what is left of it is named, with the command to remove it, and never removed. Signs in only
  // once the agents are chosen.
  const signInStep = (agent: Agent): Step => ({
    id: `${agent}-signin`, title: `${AGENT[agent].title} sign-in`,
    check: async () => {
      if (!runs(agent)) return undefined;
      const title = AGENT[agent].title;
      if (!sbxThere) return { state: "missing", detail: "sbx isn't installed", fix: `Install sbx first: ${SBX_INSTALL}`, next: SBX_INSTALL, wait: false };
      const sides = await Promise.all([false, true].map(async cloud => {
        try { return { cloud, has: await sbxHas(runner, agent, cloud) }; } catch { return { cloud, has: undefined }; }
      }));
      const lacking = sides.filter(x => x.has !== true).map(x => x.cloud);
      const old = agent === "claude" ? await leftovers() : [];
      if (lacking.length === 0) {
        const detail = `sbx has a ${title} sign-in on the laptop and in the cloud`;
        return old.length === 0 ? { state: "ok", detail } : { state: "note", detail: `${detail}. An older DS9 left Claude credentials it no longer uses`, fix: old.join("\n") };
      }
      const unread = sides.filter(x => x.has === undefined).map(x => x.cloud);
      const detail = `sbx has no ${title} sign-in ${lacking.map(side).join(" or ")}${unread.length === 0 ? "" : ` (DS9 couldn't list sbx's secrets ${unread.map(side).join(" or ")})`}`;
      // A side can be signed in now once sbx is signed in, and the cloud once the Docker token is in.
      const blocked = (cloud: boolean): string | undefined => !sbxIn ? "Sign sbx in first: sbx login"
        : cloud && !dockerOk ? "Cloud sandboxes need the Docker token first (the step above)" : undefined;
      const lines = lacking.map(cloud => blocked(cloud) === undefined ? loginCommand(agent, cloud) : `${loginCommand(agent, cloud)}  (${blocked(cloud)})`);
      const ready = lacking.filter(cloud => blocked(cloud) === undefined);
      return {
        state: "missing", detail, next: loginCommand(agent, lacking[0]!),
        fix: `To sign in ${lacking.map(side).join(" and ")}, run:\n${lines.join("\n")}${old.map(l => `\n${l}`).join("")}`,
        ...(interactive && choice !== undefined && ready.length > 0 ? {
          act: async () => {
            for (const cloud of ready) {
              const answer = await deps.prompt!.line(`Sign in to ${title} ${side(cloud)} now? [Y/n] `);
              if (answer === undefined || !/^\s*(y(es)?)?\s*$/i.test(answer)) continue;
              deps.prompt!.pause?.();
              // Ctrl-C during the sign-in ends setup, as it does at a prompt.
              if (await signIn(deps, agent, cloud) === "interrupted") throw new SetupInterrupted();
            }
          },
        } : { wait: false as const }),
      };
    },
  });

  let sbxThere = true;
  let sbxIn = false;
  let ghSignedIn = false;
  let dockerOk = false;
  const steps: Step[] = [
    {
      id: "macos", title: "macOS",
      check: async () => deps.platform === "darwin" ? { state: "ok", detail: "yes" }
        : { state: "missing", detail: `this is ${deps.platform}`, fix: "DS9 runs on macOS only: it uses the keychain and launchd.", wait: false },
    },
    {
      id: "node", title: "Node 26",
      check: async () => Number(deps.nodeVersion.split(".")[0]) >= 26 ? { state: "ok", detail: `v${deps.nodeVersion}` }
        : { state: "missing", detail: `v${deps.nodeVersion} is too old`, fix: "DS9 needs Node 26 or newer: brew install node", next: "brew install node" },
    },
    {
      // Which agents the user runs in sandboxes, and the one they prefer. The sign-in and skill steps below are for
      // those only; with none chosen they report on every agent and change nothing.
      id: "agents", title: "Agents",
      check: async () => {
        const path = configPath(deps);
        const read = readConfig(path);
        if (read === "unreadable") {
          choice = undefined;
          // Setup never writes it, so the next command is the one that can: removing it.
          return { state: "missing", detail: `DS9 can't read ${path}`, fix: `It isn't a JSON object. Fix or remove ${path}, then run ds9 setup.`, next: `rm ${path}`, wait: false };
        }
        choice = choiceOf(read);
        const record = async (): Promise<void> => {
          const c = await askAgents(deps.prompt!);
          if (typeof c === "string") { deps.out(`    Nothing recorded (${c}).\n`); return; }
          try { writeConfig(path, { ...read, agents: c.agents, preferredAgent: c.preferred }); } catch (e) {
            deps.out(`    Nothing recorded (${e instanceof Error ? e.message : String(e)}).\n`);
            return;
          }
          deps.out(`    Recorded in ${path}.\n`);
        };
        if (choice !== undefined) {
          return {
            state: "ok", detail: shownChoice(choice),
            ...(interactive ? { act: async () => { if (yes(await deps.prompt!.line("Change the agents you use? [y/N] "))) await record(); } } : {}),
          };
        }
        return {
          state: "missing", detail: "not chosen yet", next: "ds9 setup",
          fix: interactive ? "Choose the agents you will run in sandboxes: Claude, Codex or both."
            : "Run ds9 setup in a terminal to choose the agents you will run in sandboxes: Claude, Codex or both.",
          ...(interactive ? { act: record } : {}),
        };
      },
    },
    {
      id: "sbx", title: "sbx (Docker Sandboxes)",
      check: async () => {
        const r = await answers(runner, ["sbx", "version"]);
        sbxThere = r !== undefined && r.code === 0;
        if (!sbxThere) return { state: "missing", detail: "not installed", fix: `Install it: ${SBX_INSTALL}`, next: SBX_INSTALL };
        const version = r!.stdout.trim().split("\n")[0]!.replace(/^sbx version /, "").split(" ")[0]!;
        if (olderThan(version, SBX_MIN)) {
          return { state: "missing", detail: `${version.replace(/^v/, "")} is too old: DS9 needs ${SBX_MIN} or newer`, fix: `Upgrade it: ${SBX_UPGRADE}`, next: SBX_UPGRADE };
        }
        return { state: "ok", detail: version };
      },
    },
    {
      id: "buildx", title: "Docker CLI with buildx",
      check: async () => {
        const r = await answers(runner, ["docker", "buildx", "version"]);
        return r !== undefined && r.code === 0 ? { state: "ok", detail: r.stdout.trim().split("\n")[0]! }
          : { state: "missing", detail: "not found", fix: "DS9 builds sandbox kits with docker buildx. Install the Docker CLI with buildx:\nbrew install docker docker-buildx (or Docker Desktop, which has both).", next: "brew install docker docker-buildx" };
      },
    },
    {
      id: "git", title: "Git identity",
      check: async () => {
        const name = (await answers(runner, ["git", "config", "--global", "user.name"]));
        const email = (await answers(runner, ["git", "config", "--global", "user.email"]));
        const n = name?.code === 0 ? name.stdout.trim() : "";
        const e = email?.code === 0 ? email.stdout.trim() : "";
        if (n !== "" && e !== "") return { state: "ok", detail: `${n} <${e}>` };
        const fix = [n === "" ? 'git config --global user.name "Your Name"' : undefined, e === "" ? "git config --global user.email you@example.com" : undefined]
          .filter(x => x !== undefined).join("\n");
        return { state: "missing", detail: "not set (a new sandbox gets it, so commits work there)", fix, next: fix.split("\n")[0]! };
      },
    },
    {
      id: "gh", title: "GitHub CLI",
      check: async () => {
        const v = await answers(runner, ["gh", "--version"]);
        if (v === undefined || v.code !== 0) return { state: "missing", detail: "not installed", fix: "Install it, then sign in:\nbrew install gh\ngh auth login", next: "brew install gh" };
        const a = await answers(runner, ["gh", "auth", "status"]);
        ghSignedIn = a !== undefined && a.code === 0;
        return ghSignedIn ? { state: "ok", detail: "signed in" }
          : { state: "missing", detail: "not signed in", fix: "Sign in, with GitHub.com and HTTPS: gh auth login", next: "gh auth login" };
      },
    },
    {
      id: "sbx-login", title: "sbx signed in",
      check: async () => {
        if (!sbxThere) return { state: "missing", detail: "sbx isn't installed", fix: `Install sbx first: ${SBX_INSTALL}`, next: SBX_INSTALL };
        sbxIn = await sbxSignedIn(runner);
        return sbxIn ? { state: "ok", detail: "yes" }
          : { state: "missing", detail: "no", fix: "In another terminal, sign in to your Docker account: sbx login\nDS9 never runs it for you.", next: "sbx login" };
      },
    },
    {
      // sbx's laptop network policy, set once before any sandbox: sbx create refuses until it is.
      id: "sbx-policy", title: "sbx network policy",
      check: async () => {
        if (!sbxThere) return { state: "missing", detail: "sbx isn't installed", fix: `Install sbx first: ${SBX_INSTALL}`, next: SBX_INSTALL, wait: false };
        const policy = await globalPolicy(runner);
        if (policy === "set") return { state: "ok", detail: "set" };
        if (policy !== "unset") {
          return {
            state: "note", detail: `DS9 couldn't read sbx's network policy (${policy.unread})`,
            fix: `Check by hand: sbx policy ls. If sbx says the global network policy isn't initialized, set it: ${POLICY_INIT}`,
          };
        }
        const why = `sbx needs its laptop network policy set once, before any sandbox.\n${POLICY_WHY}.`;
        return {
          state: "missing", detail: "not set, so sbx can't create a sandbox", next: POLICY_INIT,
          fix: interactive ? `${why}\nDS9 can set it to balanced: ${POLICY_INIT}` : `${why}\nRun ds9 setup to set it, or by hand: ${POLICY_INIT}`,
          ...(interactive ? {
            act: async () => {
              const answer = await deps.prompt!.line("Set sbx's network policy to balanced now? [Y/n] ");
              if (answer === undefined || !/^\s*(y(es)?)?\s*$/i.test(answer)) return;
              await initPolicy(runner, deps.out);
            },
          } : {}),
        };
      },
    },
    {
      id: "github-secret", title: "GitHub token for sandboxes",
      check: async () => {
        if (!sbxThere) return { state: "missing", detail: "sbx isn't installed", fix: `Install sbx first: ${SBX_INSTALL}`, next: SBX_INSTALL, wait: false };
        const sides = await Promise.all([false, true].map(async cloud => ({ cloud, has: await githubSecret(runner, cloud) })));
        const lacking = sides.filter(s => s.has === false).map(s => s.cloud);
        const unknown = sides.filter(s => s.has === undefined).map(s => s.cloud);
        const commands = lacking.map(cloud => `gh auth token | ${setGithub(cloud).join(" ")}`).join("\n");
        const unread = unknown.length === 0 ? "" : ` DS9 couldn't list sbx's secrets ${unknown.map(place).join(" or ")}.`;
        if (lacking.length === 0 && unknown.length === 0) return { state: "ok", detail: "sbx has a github secret on the laptop and in the cloud" };
        if (lacking.length === 0) {
          return { state: "note", detail: `DS9 couldn't list sbx's secrets ${unknown.map(place).join(" or ")}`, fix: "Check by hand: sbx secret ls and sbx --cloud secret ls each list a secret for github." };
        }
        const detail = `sbx has no github secret ${lacking.map(place).join(" or ")}, so ${lacking.length === 2 ? "" : lacking[0] ? "cloud " : "laptop "}sandboxes can't push.${unread}`;
        if (!ghSignedIn) {
          return { state: "missing", detail, fix: `Sign in to gh first (gh auth login), then run ds9 setup. Or by hand, once gh is signed in:\n${commands}`, next: "gh auth login", wait: false };
        }
        return {
          state: "missing", detail, next: "ds9 setup",
          fix: interactive ? "Sandboxes push to GitHub with sbx's github secret. DS9 can store the token gh holds in it."
            : `Sandboxes push to GitHub with sbx's github secret. Run ds9 setup in a terminal to store the token gh holds in it, or by hand:\n${commands}`,
          ...(interactive ? {
            act: async () => {
              const answer = await deps.prompt!.line("Store your GitHub token for sandboxes? [Y/n] ");
              if (answer === undefined || !/^\s*(y(es)?)?\s*$/i.test(answer)) return;
              await storeGithub(runner, lacking, deps.out);
            },
          } : {}),
        };
      },
    },
    {
      id: "docker-token", title: "Docker token",
      check: async () => {
        const names = [DOCKER_ITEMS.username, DOCKER_ITEMS.token];
        const vars = ["DS9_DOCKER_USERNAME", "DS9_DOCKER_TOKEN"];
        const r = await items(names, vars);
        dockerOk = "from" in r;
        if ("from" in r) return { state: "ok", detail: where(r, vars, names) };
        return {
          state: "missing", detail: `cloud sandboxes need it: ${r.lacking.join(" and ")} not in the keychain`,
          fix: `Make a Docker personal access token that can use Docker Sandboxes:\n${DOCKER_TOKENS_URL}\nYour Docker account needs Cloud Sandboxes turned on.`
            + (interactive ? "" : "\nThen run ds9 setup to store it."),
          next: "ds9 setup",
          ...(interactive ? { act: () => fill([
            { item: DOCKER_ITEMS.username, ask: "Docker username (not your email): ", secret: false },
            { item: DOCKER_ITEMS.token, ask: "Docker access token (not shown): ", secret: true },
          ]) } : {}),
        };
      },
    },
    ...AGENTS.map(signInStep),
    ...AGENTS.map((agent): Step => ({
      id: agent === "claude" ? "skill" : `skill-${agent}`, title: `ds9-subagents skill for ${AGENT[agent].title}`,
      check: async () => {
        if (!runs(agent)) return undefined;
        const found = skillStep(deps, agent, choice?.preferred, interactive && choice !== undefined, opts.replaceSkill && !opts.check && choice !== undefined);
        if (choice !== undefined) return found;
        // With no agents chosen, nothing is installed or updated, so there is nothing to wait for, and a copy to put in
        // place waits for the choice.
        return found.state === "missing" && found.next === "ds9 setup"
          ? { ...found, fix: `Choose your agents first: run ds9 setup in a terminal. It then puts the skill in ${dirname(join(deps.home, ...SKILL_FOLDER[agent], SKILL))}.`, wait: false }
          : { ...found, wait: false };
      },
    })),
  ];

  if (opts.tailnet || opts.t3) {
    steps.push(
      {
        id: "tailscale", title: "Tailscale signed in",
        check: async () => {
          const r = await answers(runner, ["tailscale", "status", "--json"]);
          if (r === undefined) return { state: "missing", detail: "the tailscale CLI isn't on PATH", fix: "Install Tailscale and sign in to your tailnet: brew install --cask tailscale", next: "brew install --cask tailscale" };
          let backend: unknown;
          try { backend = (JSON.parse(r.stdout) as { BackendState?: unknown }).BackendState; } catch { backend = undefined; }
          return backend === "Running" ? { state: "ok", detail: "yes" }
            : { state: "missing", detail: `no (${typeof backend === "string" ? backend : "no answer"})`, fix: "Sign in to your tailnet: tailscale up, or the Tailscale app.", next: "tailscale up" };
        },
      },
      {
        id: "tailnet-policy", title: "Tailnet policy",
        // Printed while the OAuth client is still to make, since the client needs the policy's tag. A re-run after that
        // doesn't print it again.
        check: async () => interactive && !("from" in await items([TAILSCALE_ITEMS.id, TAILSCALE_ITEMS.secret], ["DS9_TAILSCALE_OAUTH_ID", "DS9_TAILSCALE_OAUTH_SECRET"]))
          ? { state: "note", detail: "DS9 can't check it", act: async () => policyAct(deps) }
          : { state: "note", detail: "DS9 can't check it. https://github.com/dgoings/ds9/blob/main/docs/setup.md has the policy, and ds9 setup --tailnet prints it while the OAuth client is missing", fix: "Its tests run when you save it in the admin console." },
      },
      {
        id: "tailscale-oauth", title: "Tailscale OAuth client",
        check: async () => {
          const names = [TAILSCALE_ITEMS.id, TAILSCALE_ITEMS.secret];
          const vars = ["DS9_TAILSCALE_OAUTH_ID", "DS9_TAILSCALE_OAUTH_SECRET"];
          const r = await items(names, vars);
          if ("from" in r) return { state: "ok", detail: where(r, vars, names) };
          return {
            state: "missing", detail: `${r.lacking.join(" and ")} not in the keychain`,
            fix: "In the Tailscale admin console, Settings, OAuth clients (or Trust credentials): generate a client.\n"
              + "Grant Devices, Core: Write and Keys, Auth Keys: Write, each with the tag tag:sbx.\n"
              + (interactive ? "Then paste its client ID and secret here. The secret is shown once." : "Then run ds9 setup --tailnet to store its client ID and secret."),
            next: "ds9 setup --tailnet",
            ...(interactive ? { act: () => fill([
              { item: TAILSCALE_ITEMS.id, ask: "OAuth client ID: ", secret: false },
              { item: TAILSCALE_ITEMS.secret, ask: "OAuth client secret (not shown): ", secret: true },
            ]) } : {}),
          };
        },
      },
    );
  }

  if (opts.t3) {
    const cli = t3Cli(env, deps.home);
    const t3 = new T3(runner, cli);
    steps.push(
      {
        id: "t3-cli", title: "T3 Code",
        check: async () => t3.installed() ? { state: "ok", detail: cli }
          : { state: "missing", detail: `no CLI at ${cli}`, fix: "Install the T3 Code app. DS9 looks for its CLI at ~/.t3/bin/t3, or at DS9_T3_CLI when it is set." },
      },
      {
        id: "t3-app", title: "T3 Code answers",
        check: async () => {
          if (!t3.installed()) return { state: "missing", detail: "no T3 CLI", fix: "Install the T3 Code app first." };
          try {
            const linked = await t3.environments();
            return { state: "ok", detail: `${linked.length} linked environment${linked.length === 1 ? "" : "s"}` };
          } catch {
            return { state: "missing", detail: `${cli} environment list failed`, fix: "Open the T3 Code app, then check again." };
          }
        },
      },
      {
        id: "t3-labs", title: "T3 linked environments",
        check: async () => ({
          state: "note", detail: "DS9 can't check this setting",
          fix: "In the T3 Code app, turn on Settings, Labs, Linked environments.\n"
            + `T3 threads in cloud sandboxes use sbx's cloud sign-in for the sandbox's agent: ${(choice?.agents ?? AGENTS).map(a => loginCommand(a, true)).join(" or ")}.`,
        }),
      },
    );
  }
  return { steps, chosen: () => choice };
}

// What ds9 setup records in DS9's folder (DS9_HOME, else ~/.ds9), in config.json: the agents the user runs, and the
// one they prefer. src/cli/commands.ts names preferredAgent when a command is given no --agent; no command uses it.
export interface AgentChoice { agents: Agent[]; preferred: Agent }
const configPath = (deps: SetupDeps): string => join(deps.env.DS9_HOME ?? join(deps.home, ".ds9"), "config.json");

// The file's keys, empty when there is none. "unreadable": it is there but isn't a JSON object, so DS9 won't write it.
function readConfig(path: string): Record<string, unknown> | "unreadable" {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? {} : "unreadable";
  }
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : "unreadable";
  } catch { return "unreadable"; }
}

// The choice in the file: agents DS9 knows, at least one, and a preferred one among them (the only one, when there is
// one). Anything else is no choice.
function choiceOf(config: Record<string, unknown>): AgentChoice | undefined {
  const list = config.agents;
  if (!Array.isArray(list) || list.length === 0 || !list.every(isAgent)) return undefined;
  const agents = AGENTS.filter(a => list.includes(a));
  const p = config.preferredAgent;
  const preferred = isAgent(p) && agents.includes(p) ? p : p === undefined && agents.length === 1 ? agents[0] : undefined;
  return preferred === undefined ? undefined : { agents, preferred };
}

// Written beside it, then renamed over it, so a reader never sees half a file.
// Throws when it can't, with nothing left beside it.
function writeConfig(path: string, config: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  const fresh = `${path}.ds9-new`;
  try {
    writeFileSync(fresh, JSON.stringify(config, null, 2) + "\n");
    renameSync(fresh, path);
  } catch (e) {
    rmSync(fresh, { force: true });
    throw e;
  }
}

const shownChoice = (c: AgentChoice): string =>
  c.agents.length === 1 ? AGENT[c.preferred].title : `${c.agents.map(a => AGENT[a].title).join(" and ")}, ${AGENT[c.preferred].title} preferred`;

// The user's answer, or why there is none.
async function askAgents(prompt: Prompter): Promise<AgentChoice | string> {
  const word = (a: string | undefined): string => (a ?? "").trim().toLowerCase();
  const which = word(await prompt.line(`Which agents will you use: ${AGENTS.join(", ")} or both? `));
  if (which === "") return "no answer";
  const agents = which === "both" ? [...AGENTS] : isAgent(which) ? [which] : undefined;
  // What was typed isn't printed back: it may be something pasted at the wrong prompt.
  if (agents === undefined) return `answer with ${AGENTS.join(", ")} or both`;
  if (agents.length === 1) return { agents, preferred: agents[0]! };
  const preferred = word(await prompt.line(`Which one do you prefer: ${AGENTS.join(" or ")}? `));
  if (preferred === "") return "no answer";
  if (!isAgent(preferred)) return `answer with ${AGENTS.join(" or ")}`;
  return { agents, preferred };
}

const place = side;
const setGithub = (cloud: boolean): string[] => ["sbx", ...(cloud ? ["--cloud"] : []), "secret", "set", "github"];

// ds9 login <agent>'s sign-in, for one side, with what it found said in setup's indented lines.
async function signIn(deps: SetupDeps, agent: Agent, cloud: boolean): Promise<"interrupted" | undefined> {
  const say = (text: string): void => deps.out(indent(text.replace(/\n$/, "")));
  const title = AGENT[agent].title;
  let r;
  try { r = await agentLogin({ runner: deps.runner, out: say, terminal: true }, agent, cloud); } catch (e) {
    say(e instanceof Error ? e.message : String(e));
    return;
  }
  if (r.state === "signed-in" || r.state === "already") say(`sbx has a ${title} sign-in ${side(cloud)} now.`);
  else if (r.state === "not-signed-in") {
    say(`sbx has no ${title} sign-in ${side(cloud)} (${r.interrupted ? "interrupted" : r.why}). To try again later: ${loginCommand(agent, cloud)}`);
    if (r.interrupted) return "interrupted";
  }
  return undefined;
}

// Whether sbx has a secret for github, from names only; undefined when sbx can't list them. `--service github -q` lists
// only the service's name, on the laptop and in the cloud alike (checked 2026-12-04: it prints "github"). What sbx
// prints is read here and never shown.
async function githubSecret(runner: Runner, cloud: boolean): Promise<boolean | undefined> {
  const r = await answers(runner, ["sbx", ...(cloud ? ["--cloud"] : []), "secret", "ls", "--service", "github", "-q"]);
  if (r === undefined || r.code !== 0) return undefined;
  return r.stdout.split("\n").some(l => l.trim() !== "");
}

// Whether sbx's laptop network policy is set, from `sbx policy ls --format json`. sbx 0.55 has no field that says so.
// The listing has a default-deny-all fallback and the filesystem rules even before init, but no network rule of
// local-policy: init writes those (balanced its allow list), and sbx refuses to add one before init. So a network rule of
// local-policy means it is set. sbx saying it isn't initialized, or a listing with no such rule, means it isn't. A
// listing that fails otherwise, or isn't JSON, can't tell.
async function globalPolicy(runner: Runner): Promise<"set" | "unset" | { unread: string }> {
  const r = await answers(runner, ["sbx", "policy", "ls", "--format", "json"]);
  if (r === undefined) return { unread: "sbx didn't answer" };
  if (r.code !== 0) {
    const said = (r.stderr.trim() !== "" ? r.stderr : r.stdout).trim();
    if (policyUnset(said)) return "unset";
    return { unread: `sbx policy ls exited ${r.code}${said === "" ? "" : `: ${said.split("\n")[0]!.slice(0, 200)}`}` };
  }
  let rules: unknown;
  try { rules = (JSON.parse(r.stdout) as { rules?: unknown }).rules; } catch { return { unread: "its listing isn't JSON" }; }
  if (!Array.isArray(rules)) return { unread: "its listing has no rules" };
  const local = rules.some(x => typeof x === "object" && x !== null
    && (x as { policy_id?: unknown }).policy_id === "local-policy" && (x as { resource_type?: unknown }).resource_type === "network");
  return local ? "set" : "unset";
}

// Sets sbx's laptop network policy to balanced. What sbx says, when it fails, is printed.
async function initPolicy(runner: Runner, out: (text: string) => void): Promise<void> {
  const argv = POLICY_INIT.split(" ");
  let r;
  try { r = await runner(argv, { input: "", timeoutMs: 60_000 }); } catch {
    out(`    Could not run ${POLICY_INIT}.\n`);
    return;
  }
  if (r.code !== 0) {
    const said = (r.stderr.trim() !== "" ? r.stderr : r.stdout).trim().slice(-300);
    out(`    ${POLICY_INIT} exited ${r.code}${said === "" ? "" : `: ${said}`}\n`);
    return;
  }
  out("    Set sbx's network policy to balanced.\n");
}

// gh's token, into sbx's github secret on each side that lacks one. The token goes from gh's stdout to sbx's stdin, and
// is taken out of anything sbx says: it never reaches a command line, the output or an error.
async function storeGithub(runner: Runner, sides: boolean[], out: (text: string) => void): Promise<void> {
  const t = await answers(runner, ["gh", "auth", "token"]);
  const token = t?.code === 0 ? t.stdout.trim() : "";
  if (token === "") { out("    gh auth token gave no token. Nothing stored.\n"); return; }
  for (const cloud of sides) {
    const argv = setGithub(cloud);
    let r;
    try { r = await runner(argv, { input: token + "\n", timeoutMs: 60_000 }); } catch {
      out(`    Could not run ${argv.join(" ")}.\n`);
      continue;
    }
    if (r.code !== 0) {
      const said = (r.stderr.trim() !== "" ? r.stderr : r.stdout).split(token).join("<redacted>").trim().slice(-300);
      out(`    ${argv.join(" ")} exited ${r.code}${said === "" ? "" : `: ${said}`}\n`);
      continue;
    }
    out(`    Stored the github secret ${place(cloud)}.\n`);
  }
}

// Prints the policy and waits while the user applies it. The tag has to exist before the OAuth client can be given it.
async function policyAct(deps: SetupDeps): Promise<void> {
  deps.out(indent("In the Tailscale admin console, Access controls, apply this policy. It replaces an allow-all rule;\n"
    + "keep any other rules you need beside it, and keep your ssh part. Put your own login email in its last test.\n"
    + "The tag tag:sbx must exist before the next step."));
  deps.out("\n" + TAILNET_POLICY + "\n\n");
  await deps.prompt!.line("Press Enter once the policy is saved: ");
}

// sbx's own diagnosis has an authentication check. An sbx without it is asked for its sandboxes, which needs a sign-in.
async function sbxSignedIn(runner: Runner): Promise<boolean> {
  const r = await answers(runner, ["sbx", "diagnose", "--format", "json"]);
  if (r !== undefined && r.code === 0) {
    try {
      const checks = (JSON.parse(r.stdout) as { checks?: { id?: string; status?: string }[] }).checks ?? [];
      const auth = checks.find(c => c.id === "authentication");
      if (auth !== undefined) return auth.status === "pass";
    } catch { /* asked below instead */ }
  }
  const ls = await answers(runner, ["sbx", "--no-input", "ls"]);
  return ls !== undefined && ls.code === 0;
}

// The skill. A copy DS9 made has a marker with each file's hash: while the copy still matches its marker, nobody changed
// it, so DS9 may update it. Anything else in its place (a symlink, a copy changed by hand) is a note, and is replaced
// only with --replace-skill. An install with no skill to copy reports it missing. Each agent reads it from its own
// folder: Claude from ~/.claude/skills, Codex from ~/.agents/skills (docs/spikes.md, "Codex as a second agent", 8).
// A copy DS9 makes names the preferred agent in its marked line; one that names another is an older copy.
const SKILL_FOLDER: Record<Agent, string[]> = { claude: [".claude", "skills"], codex: [".agents", "skills"] };

function skillStep(deps: SetupDeps, agent: Agent, preferred: Agent | undefined, interactive: boolean, replace: boolean): Found {
  const dest = join(deps.home, ...SKILL_FOLDER[agent], SKILL);
  let want: Record<string, string>;
  let source: string;
  try { want = wanted(deps.skillSource, preferred); source = realpathSync(deps.skillSource); } catch {
    return {
      state: "missing", detail: "this install has no skills/ds9-subagents to copy",
      fix: "Reinstall DS9: brew reinstall dgoings/tap/ds9. From a checkout: git checkout -- skills", next: "brew reinstall dgoings/tap/ds9", wait: false,
    };
  }
  const install = (verb: string) => async (): Promise<void> => {
    copySkill(deps.skillSource, dest, want, preferred);
    deps.out(`    ${verb} ${dest}.\n`);
  };
  const other = (what: string): Found => ({
    state: "note", detail: `${what} is there; DS9 leaves it`,
    fix: "To put this install's copy in its place: ds9 setup --replace-skill",
    ...(replace ? { act: install("Replaced") } : {}),
  });
  let stat;
  try { stat = lstatSync(dest); } catch { stat = undefined; }
  if (stat === undefined) {
    return { state: "missing", detail: "not installed", fix: `ds9 setup copies it to ${dest}.`, next: "ds9 setup", ...(interactive ? { act: install("Installed") } : {}) };
  }
  if (stat.isSymbolicLink()) {
    let target: string | undefined;
    try { target = realpathSync(dest); } catch { target = undefined; }
    if (target !== undefined && target === source) return { state: "ok", detail: `a symlink to this install's copy` };
    return other(`A symlink to ${target ?? "a missing folder"}`);
  }
  if (!stat.isDirectory()) return other("A file");
  const have = hashes(dest);
  if (same(have, want)) return { state: "ok", detail: dest };
  let marked: Record<string, string> | undefined;
  try { marked = (JSON.parse(readFileSync(join(dest, MARKER), "utf8")) as { files?: Record<string, string> }).files; } catch { marked = undefined; }
  if (marked !== undefined && same(have, marked)) {
    return { state: "missing", detail: "an older copy", fix: "ds9 setup updates it.", next: "ds9 setup", ...(interactive ? { act: install("Updated") } : {}) };
  }
  return other("A different copy");
}

// The line of SKILL.md that names the user's preferred agent, found by its mark. The skill's own copy says none is
// written there; DS9's installed copies name the one setup recorded.
export const PREFERRED_MARK = "<!-- ds9:preferred-agent -->";
const MARKED_LINE = /^.*<!-- ds9:preferred-agent -->[ \t]*$/gm;
export const preferredLine = (agent: Agent): string =>
  `The user's preferred agent is ${AGENT[agent].title}: pass --agent ${agent} unless the user names another. ${PREFERRED_MARK}`;
const render = (text: string, preferred: Agent | undefined): string => preferred === undefined ? text : text.replace(MARKED_LINE, preferredLine(preferred));

// The hashes a copy for this preferred agent has.
function wanted(source: string, preferred: Agent | undefined): Record<string, string> {
  const out = hashes(source);
  if (preferred !== undefined && out["SKILL.md"] !== undefined) {
    out["SKILL.md"] = createHash("sha256").update(render(readFileSync(join(source, "SKILL.md"), "utf8"), preferred)).digest("hex");
  }
  return out;
}

// Every file under the folder, by its path in it, with its sha256. The marker is left out.
function hashes(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && !(d === root && e.name === MARKER)) out[relative(root, p)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(root);
  return out;
}

function same(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

// Copies to a folder beside the skills folder (~/.claude/skills, ~/.agents/skills), on the same disk, then swaps it in.
// A copy staged in skills/ would be a second skill while it is there, and after an interrupt. A symlink is removed as a
// link: its target is never touched.
function copySkill(source: string, dest: string, files: Record<string, string>, preferred: Agent | undefined): void {
  mkdirSync(dirname(dest), { recursive: true });
  // Where an earlier DS9 staged it.
  rmSync(`${dest}.ds9-new`, { recursive: true, force: true });
  const fresh = join(dirname(dirname(dest)), ".ds9-skill-new");
  rmSync(fresh, { recursive: true, force: true });
  cpSync(source, fresh, { recursive: true, dereference: true });
  const skill = join(fresh, "SKILL.md");
  if (preferred !== undefined && files["SKILL.md"] !== undefined) writeFileSync(skill, render(readFileSync(skill, "utf8"), preferred));
  writeFileSync(join(fresh, MARKER), JSON.stringify({ files }, null, 2) + "\n");
  let stat;
  try { stat = lstatSync(dest); } catch { stat = undefined; }
  if (stat?.isSymbolicLink() === true || stat?.isFile() === true) unlinkSync(dest);
  else if (stat !== undefined) rmSync(dest, { recursive: true, force: true });
  renameSync(fresh, dest);
}


// The terminal, for one setup session. One reader takes what is typed, in raw mode, into a queue of lines that line()
// and secret() both answer from, so answers pasted in one go each reach their own prompt. What is typed is echoed only
// while a line() waits for it; a secret is never echoed. Escape sequences (arrow keys, bracketed-paste markers) are
// dropped. Ctrl-C stops setup: at a prompt it rejects with SetupInterrupted, and between prompts, while a check runs,
// it ends the process as Ctrl-C would. Ctrl-D on an empty line, or the end of input, is no answer.
export interface TtyIn {
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  removeListener(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  removeListener(event: "end", listener: () => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export function terminalPrompter(stdin: TtyIn, stdout: { write(text: string): unknown }, onIdleInterrupt: () => void = () => { process.kill(process.pid, "SIGINT"); }): Prompter {
  const decoder = new StringDecoder("utf8");
  // Whole lines not yet asked for. Undefined: a Ctrl-D on an empty line.
  const lines: (string | undefined)[] = [];
  let typed = "";
  let escape: "" | "esc" | "csi" | "ss3" = "";
  let afterCR = false;
  let ended = false;
  let interrupted = false;
  let reading = false;
  let wasRaw = false;
  let waiter: { secret: boolean; done: (v: string | undefined) => void; fail: (e: Error) => void } | undefined;

  const echoing = (): boolean => waiter !== undefined && !waiter.secret && lines.length === 0;
  const push = (value: string | undefined): void => {
    if (waiter !== undefined && lines.length === 0) {
      const w = waiter;
      waiter = undefined;
      stdout.write("\n");
      w.done(value);
    } else lines.push(value);
  };
  const stop = (): void => {
    if (!reading) return;
    reading = false;
    stdin.removeListener("data", onData);
    stdin.removeListener("end", onEnd);
    stdin.setRawMode?.(wasRaw);
    stdin.pause();
  };
  const interrupt = (): void => {
    interrupted = true;
    typed = "";
    lines.length = 0;
    stop();
    stdout.write("\n");
    const w = waiter;
    waiter = undefined;
    if (w !== undefined) w.fail(new SetupInterrupted());
    else onIdleInterrupt();
  };
  const feed = (text: string): void => {
    for (const ch of text) {
      if (escape === "csi") { if (ch >= "@" && ch <= "~") escape = ""; continue; }
      if (escape === "ss3") { escape = ""; continue; }
      if (escape === "esc") {
        escape = ch === "[" ? "csi" : ch === "O" ? "ss3" : "";
        // Alt and a key: the key is dropped too. A control character after a lone ESC still counts.
        if (escape !== "" || ch >= " ") continue;
      }
      if (ch === "\u001b") { escape = "esc"; continue; }
      if (ch === "\n" && afterCR) { afterCR = false; continue; }
      afterCR = ch === "\r";
      if (ch === "\r" || ch === "\n") { const t = typed; typed = ""; push(t); continue; }
      if (ch === "\u0003") { interrupt(); return; }
      if (ch === "\u0004") { const t = typed; typed = ""; push(t === "" ? undefined : t); continue; }
      if (ch === "\u007f" || ch === "\b") {
        if (typed !== "") {
          typed = Array.from(typed).slice(0, -1).join("");
          if (echoing()) stdout.write("\b \b");
        }
        continue;
      }
      if (ch >= " ") { typed += ch; if (echoing()) stdout.write(ch); }
    }
  };
  const onData = (chunk: Buffer | string): void => { feed(typeof chunk === "string" ? chunk : decoder.write(chunk)); };
  const onEnd = (): void => {
    ended = true;
    if (typed !== "") { const t = typed; typed = ""; push(t); }
    if (waiter !== undefined) push(undefined);
  };
  const start = (): void => {
    if (reading || ended) return;
    reading = true;
    wasRaw = stdin.isRaw === true;
    stdin.setRawMode?.(true);
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.resume();
  };
  const ask = (question: string, secret: boolean): Promise<string | undefined> => new Promise((done, fail) => {
    if (interrupted) { fail(new SetupInterrupted()); return; }
    stdout.write(question);
    if (lines.length > 0) {
      const value = lines.shift();
      stdout.write((secret || value === undefined ? "" : value) + "\n");
      done(value);
      return;
    }
    if (ended) { stdout.write("\n"); done(undefined); return; }
    waiter = { secret, done, fail };
    // Typed before the question was shown: shown now, unless it is a secret.
    if (!secret && typed !== "") stdout.write(typed);
    start();
  });
  return { line: q => ask(q, false), secret: q => ask(q, true), close: stop, pause: stop };
}
