// ds9 setup: the steps of docs/setup.md, as one guided command that is safe to run again. Each step checks; when
// something is missing, it says what to do in a line or two, asks for a value or waits for the user, and checks again.
// With --check, --json or no terminal to ask in, it only reports. Secrets are read without echo, go to the keychain
// on stdin through src/keychain.ts, and are never printed.
import { createHash } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Runner } from "../proc.ts";
import { hasItem, storable, storeItem } from "../keychain.ts";
import { T3, t3Cli } from "../t3/t3.ts";
import { TAILSCALE_ITEMS } from "../tailnet/credentials.ts";
import { CLAUDE_ITEM, DOCKER_ITEMS } from "./credentials.ts";

export interface Prompter {
  // A line the user types, shown as typed. Undefined at the end of input.
  line(question: string): Promise<string | undefined>;
  // A line read without echo, for a secret.
  secret(question: string): Promise<string | undefined>;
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
  out: (text: string) => void;
}
export interface SetupOptions { tailnet: boolean; t3: boolean; check: boolean }

// ok: in place. missing: something to do. note: DS9 can't check it, or the user chose to keep what is there.
export type StepState = "ok" | "missing" | "note";
export interface StepReport { id: string; title: string; state: StepState; detail: string; fix?: string }
export interface SetupReport { ok: boolean; steps: StepReport[]; next: string }

// What a check found. `act`, when interactive: asks for a value or offers a change, then the step is checked again.
// A missing step with no act prints its fix and waits for the user to do it.
// `wait: false`: nothing the user can do now, so a missing step isn't waited for.
interface Found { state: StepState; detail: string; fix?: string; next?: string; act?: () => Promise<void>; wait?: false }
interface Step { id: string; title: string; check: () => Promise<Found> }

const SKILL = "ds9-subagents";
const MARKER = ".ds9-install.json";
const SBX_INSTALL = "brew install docker/tap/sbx";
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
  const interactive = deps.prompt !== undefined && !opts.check;
  const say = deps.out;
  const steps = plan(deps, opts, interactive);
  const reports: StepReport[] = [];
  let next: string | undefined;
  say(interactive ? "DS9 setup. Each step checks first; nothing that is in place is changed.\n\n" : "DS9 setup: checking only, nothing is changed.\n\n");
  for (const step of steps) {
    let found = await step.check();
    // Interactive, a missing step is fixed or waited for, and a note that offers a change offers it, once.
    const acted = interactive && found.state !== "ok" && (found.act !== undefined || (found.state === "missing" && found.wait !== false));
    if (acted) {
      say(line(step.title, found));
      if (found.fix !== undefined) say(indent(found.fix));
      if (found.act !== undefined) await found.act();
      else await waitFor(deps.prompt!);
      found = await step.check();
    }
    say(line(step.title, found));
    if (found.state !== "ok" && found.fix !== undefined && !acted) say(indent(found.fix));
    const report: StepReport = { id: step.id, title: step.title, state: found.state, detail: found.detail };
    if (found.fix !== undefined) report.fix = found.fix;
    reports.push(report);
    if (found.state === "missing" && next === undefined) next = found.next ?? (found.fix === undefined ? undefined : "ds9 setup");
    // Nothing else works off macOS.
    if (step.id === "macos" && found.state === "missing") break;
  }
  const ok = reports.every(r => r.state !== "missing");
  next ??= opts.t3 ? "ds9 create --t3 --repo <owner/name>" : opts.tailnet ? "ds9 create --tailnet" : "ds9 run -- uname -a";
  say("\n" + summary(reports, ok, next));
  return { ok, steps: reports, next };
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

// Waits while the user does what the fix says. Either way the step is checked again: a skip leaves it missing.
async function waitFor(prompt: Prompter): Promise<void> {
  await prompt.line("Press Enter when it's done, or type skip: ");
}

const yes = (answer: string | undefined): boolean => answer !== undefined && /^\s*y(es)?\s*$/i.test(answer);

// The program answers at all: a missing program makes the runner throw.
async function answers(runner: Runner, argv: string[]): Promise<{ code: number; stdout: string; stderr: string } | undefined> {
  try { return await runner(argv, { timeoutMs: 30_000 }); } catch { return undefined; }
}

function plan(deps: SetupDeps, opts: SetupOptions, interactive: boolean): Step[] {
  const { runner, env } = deps;
  const account = env.USER ?? "ds9";
  const set = (name: string): boolean => env[name] !== undefined && env[name] !== "";

  // Asks for each missing item, and before replacing one that is there. An empty answer stores nothing.
  const fill = async (items: { item: string; ask: string; secret: boolean }[]): Promise<void> => {
    const prompt = deps.prompt!;
    for (const { item, ask, secret } of items) {
      if (await hasItem(runner, item)) {
        if (!yes(await prompt.line(`The keychain item ${item} is already there. Replace it? [y/N] `))) continue;
      }
      const raw = secret ? await prompt.secret(ask) : await prompt.line(ask);
      const value = (raw ?? "").trim();
      if (value === "") { deps.out(`    Nothing stored in ${item}.\n`); continue; }
      if (!storable(value)) { deps.out(`    DS9 can't store that value safely: it has a space, a quote or a backslash. Nothing stored in ${item}.\n`); continue; }
      try {
        await storeItem(runner, item, account, value);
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

  let sbxThere = true;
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
      id: "sbx", title: "sbx (Docker Sandboxes)",
      check: async () => {
        const r = await answers(runner, ["sbx", "version"]);
        sbxThere = r !== undefined && r.code === 0;
        return sbxThere ? { state: "ok", detail: r!.stdout.trim().split("\n")[0]!.replace(/^sbx version /, "").split(" ")[0]! }
          : { state: "missing", detail: "not installed", fix: `Install it: ${SBX_INSTALL}`, next: SBX_INSTALL };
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
        return a !== undefined && a.code === 0 ? { state: "ok", detail: "signed in" }
          : { state: "missing", detail: "not signed in", fix: "Sign in, with GitHub.com and HTTPS: gh auth login", next: "gh auth login" };
      },
    },
    {
      id: "sbx-login", title: "sbx signed in",
      check: async () => {
        if (!sbxThere) return { state: "missing", detail: "sbx isn't installed", fix: `Install sbx first: ${SBX_INSTALL}`, next: SBX_INSTALL };
        return await sbxSignedIn(runner) ? { state: "ok", detail: "yes" }
          : { state: "missing", detail: "no", fix: "In another terminal, sign in to your Docker account: sbx login\nDS9 never runs it for you.", next: "sbx login" };
      },
    },
    {
      id: "docker-token", title: "Docker token",
      check: async () => {
        const names = [DOCKER_ITEMS.username, DOCKER_ITEMS.token];
        const vars = ["DS9_DOCKER_USERNAME", "DS9_DOCKER_TOKEN"];
        const r = await items(names, vars);
        if ("from" in r) return { state: "ok", detail: where(r, vars, names) };
        return {
          state: "missing", detail: `cloud sandboxes need it: ${r.lacking.join(" and ")} not in the keychain`,
          fix: `Make a Docker personal access token with access to Sandboxes (the sandbox:use scope):\n${DOCKER_TOKENS_URL}\nYour Docker account needs Cloud Sandboxes turned on.`
            + (interactive ? "" : "\nThen run ds9 setup to store it."),
          next: "ds9 setup",
          ...(interactive ? { act: () => fill([
            { item: DOCKER_ITEMS.username, ask: "Docker username (not your email): ", secret: false },
            { item: DOCKER_ITEMS.token, ask: "Docker access token (not shown): ", secret: true },
          ]) } : {}),
        };
      },
    },
    {
      id: "claude-token", title: "Claude token",
      check: async () => {
        if (set("CLAUDE_CODE_OAUTH_TOKEN")) return { state: "ok", detail: "from CLAUDE_CODE_OAUTH_TOKEN" };
        if (await hasItem(runner, CLAUDE_ITEM)) return { state: "ok", detail: `in the keychain (${CLAUDE_ITEM})` };
        return {
          state: "missing", detail: `ds9 agent needs it: ${CLAUDE_ITEM} not in the keychain`,
          fix: "In another terminal, run: claude setup-token\nIt prints a token that lasts a year. "
            + (interactive ? "Paste it here." : "Then run ds9 setup to store it."),
          next: "claude setup-token",
          ...(interactive ? { act: () => fill([{ item: CLAUDE_ITEM, ask: "Claude token (not shown): ", secret: true }]) } : {}),
        };
      },
    },
    { id: "skill", title: "ds9-subagents skill", check: async () => skillStep(deps, interactive) },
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
          : { state: "note", detail: "DS9 can't check it. docs/setup.md has the policy, and ds9 setup --tailnet prints it while the OAuth client is missing", fix: "Its tests run when you save it in the admin console." },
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
          fix: "In the T3 Code app, turn on Settings, Labs, Linked environments.\nFor T3 threads in cloud sandboxes, run ds9 claude store once the Docker and Claude tokens are in.",
        }),
      },
    );
  }
  return steps;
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
// it, so DS9 may update it. Anything else in its place (a symlink, a copy changed by hand) is replaced only on a yes.
function skillStep(deps: SetupDeps, interactive: boolean): Found {
  const dest = join(deps.home, ".claude", "skills", SKILL);
  const want = hashes(deps.skillSource);
  const install = (verb: string) => async (): Promise<void> => {
    copySkill(deps.skillSource, dest, want);
    deps.out(`    ${verb} ${dest}.\n`);
  };
  const offer = (what: string): Found => ({
    state: "note", detail: `${what} is there; DS9 leaves it`,
    fix: `To use this install's copy, remove ${dest} and run ds9 setup again.`,
    ...(interactive ? {
      act: async () => {
        if (yes(await deps.prompt!.line(`${what} is at ${dest}. Replace it with this install's copy? [y/N] `))) await install("Replaced")();
      },
    } : {}),
  });
  let stat;
  try { stat = lstatSync(dest); } catch { stat = undefined; }
  if (stat === undefined) {
    return { state: "missing", detail: "not installed", fix: `ds9 setup copies it to ${dest}.`, next: "ds9 setup", ...(interactive ? { act: install("Installed") } : {}) };
  }
  if (stat.isSymbolicLink()) {
    let target: string | undefined;
    try { target = realpathSync(dest); } catch { target = undefined; }
    if (target !== undefined && target === realpathSync(deps.skillSource)) return { state: "ok", detail: `a symlink to this install's copy` };
    return offer(`A symlink to ${target ?? "a missing folder"}`);
  }
  if (!stat.isDirectory()) return offer("A file");
  const have = hashes(dest);
  if (same(have, want)) return { state: "ok", detail: dest };
  let marked: Record<string, string> | undefined;
  try { marked = (JSON.parse(readFileSync(join(dest, MARKER), "utf8")) as { files?: Record<string, string> }).files; } catch { marked = undefined; }
  if (marked !== undefined && same(have, marked)) {
    return { state: "missing", detail: "an older copy", fix: "ds9 setup updates it.", next: "ds9 setup", ...(interactive ? { act: install("Updated") } : {}) };
  }
  return offer("A different copy");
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

// Copies beside the old one, then swaps it in. A symlink is removed as a link: its target is never touched.
function copySkill(source: string, dest: string, files: Record<string, string>): void {
  mkdirSync(dirname(dest), { recursive: true });
  const fresh = `${dest}.ds9-new`;
  rmSync(fresh, { recursive: true, force: true });
  cpSync(source, fresh, { recursive: true, dereference: true });
  writeFileSync(join(fresh, MARKER), JSON.stringify({ files }, null, 2) + "\n");
  let stat;
  try { stat = lstatSync(dest); } catch { stat = undefined; }
  if (stat?.isSymbolicLink() === true || stat?.isFile() === true) unlinkSync(dest);
  else if (stat !== undefined) rmSync(dest, { recursive: true, force: true });
  renameSync(fresh, dest);
}


// The terminal: a line with readline, a secret with the echo off.
export function terminalPrompter(stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream): Prompter {
  const line = async (question: string): Promise<string | undefined> => {
    const { createInterface } = await import("node:readline");
    const rl = createInterface({ input: stdin, output: stdout, terminal: true });
    return new Promise(done => {
      let answered = false;
      rl.question(question, a => { answered = true; rl.close(); done(a); });
      rl.on("close", () => { if (!answered) { stdout.write("\n"); done(undefined); } });
    });
  };
  const secret = (question: string): Promise<string | undefined> => new Promise(done => {
    stdout.write(question);
    let typed = "";
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    const finish = (value: string | undefined): void => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      stdout.write("\n");
      done(value);
    };
    const onData = (chunk: Buffer): void => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return finish(typed);
        if (ch === "\u0004") return finish(typed === "" ? undefined : typed);
        if (ch === "\u0003") { finish(undefined); process.kill(process.pid, "SIGINT"); return; }
        if (ch === "\u007f" || ch === "\b") typed = typed.slice(0, -1);
        else if (ch >= " ") typed += ch;
      }
    };
    stdin.on("data", onData);
  });
  return { line, secret };
}
