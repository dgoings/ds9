// The live suite: real sandboxes, real services. It runs only when DS9_LIVE=1 (npm run test:live).
// Every sandbox is named ds9-live-<5 random> and is removed in a finally. DS9_LIVE_PREFIX replaces "ds9-live-", so
// runs side by side can tell their sandboxes apart: it must start with "ds9-" and end in "-".
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { dockerCredentials } from "../../src/cli/credentials.ts";
import { createDs9, Ds9Error, type Agent, type AgentOptions, type AgentRun, type BoxInfo, type CreateOptions, type Ds9, type MoveReport, type Proc, type SweepResult, type Where } from "../../src/index.ts";
import { createCloud } from "../../src/cloud/index.ts";
import { buildName } from "../../src/local/kitset.ts";
import { LIMITS, makeSweeper } from "../../src/local/sweep.ts";
import { movedTemplates, removeTemplate, sandboxOf, type Template } from "../../src/local/templates.ts";
import { spawnRunner, type Runner } from "../../src/proc.ts";
import { RUNS } from "../../src/runs.ts";
import { TailscaleApi } from "../../src/tailnet/api.ts";
import { tailscaleCredentials } from "../../src/tailnet/credentials.ts";
import { environmentsAt } from "../../src/t3/link.ts";
import { T3, t3Cli } from "../../src/t3/t3.ts";
import type { Box } from "../../src/box.ts";

const live = process.env.DS9_LIVE === "1";
const MINUTE = 60_000;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const LIVE_PREFIX = /^ds9-[a-z0-9-]{0,20}-$/.test(process.env.DS9_LIVE_PREFIX ?? "") ? process.env.DS9_LIVE_PREFIX! : "ds9-live-";
const liveName = (): string => LIVE_PREFIX + Array.from({ length: 5 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join("");
const sh = promisify(execFile);

// The same lookups the CLI makes: the environment variables, then the keychain items. None of them is ever printed.
const credentials = live ? await dockerCredentials(process.env, spawnRunner) : undefined;
const tailnet = live ? await tailscaleCredentials(process.env, spawnRunner) : undefined;
const NO_CREDENTIALS = "no Docker credentials: set DS9_DOCKER_USERNAME and DS9_DOCKER_TOKEN, or the ds9-docker-username and ds9-docker-pat keychain items";
const NO_TAILNET = "no Tailscale OAuth client: set DS9_TAILSCALE_OAUTH_ID and DS9_TAILSCALE_OAUTH_SECRET, or the ds9-tailscale-oauth-id and ds9-tailscale-oauth-secret keychain items";
const NO_LAPTOP_TAILSCALE = "Tailscale is not running on the laptop: `tailscale status --json` does not say Running";

// Is the laptop on a tailnet? Its output is only read, never printed.
async function laptopOnTailnet(): Promise<boolean> {
  try {
    const r = await spawnRunner(["tailscale", "status", "--json"], { timeoutMs: 15_000 });
    return r.code === 0 && (JSON.parse(r.stdout) as { BackendState?: unknown }).BackendState === "Running";
  } catch { return false; }
}
const laptopTailscale = live ? await laptopOnTailnet() : false;

// Is the T3 CLI on the laptop, and does `t3 environment list --json` work? Its output is only read.
const t3 = new T3(spawnRunner, t3Cli(process.env, homedir()));
const laptopT3 = live ? await (async (): Promise<boolean> => {
  try { return existsSync(t3.cli) && (await t3.environments(), true); } catch { return false; }
})() : false;
const NO_T3 = "T3 is not usable on the laptop: no T3 CLI file, or `t3 environment list --json` fails";

// Thrown to skip the test that meets it, with the reason.
class Skip extends Error {}

interface Needs { cloud?: true; claude?: true; codex?: true; tailnet?: true; t3?: true }
function skipReason(needs: Needs): string | false {
  if (!live) return "set DS9_LIVE=1";
  if (needs.cloud === true && credentials === undefined) return NO_CREDENTIALS;
  if (needs.claude === true && !laptopClaude) return NO_LAPTOP_CLAUDE;
  if (needs.claude === true && needs.cloud === true && !cloudClaude) return NO_CLOUD_CLAUDE;
  if (needs.codex === true && !laptopCodex) return NO_LAPTOP_CODEX;
  if (needs.codex === true && needs.cloud === true && !cloudCodex) return NO_CLOUD_CODEX;
  if (needs.tailnet === true && tailnet === undefined) return NO_TAILNET;
  if (needs.tailnet === true && !laptopTailscale) return NO_LAPTOP_TAILSCALE;
  if (needs.t3 === true && !laptopT3) return NO_T3;
  return false;
}
const liveTest = (name: string, needs: Needs, run: (t: TestContext) => Promise<void>, timeout = 15 * MINUTE) =>
  test(name, { skip: skipReason(needs), timeout }, async t => {
    try { await run(t); } catch (e) {
      if (!(e instanceof Skip)) throw e;
      t.skip(e.message);
    }
  });
const cloudTest = (name: string, run: (t: TestContext) => Promise<void>, timeout = 15 * MINUTE) => liveTest(name, { cloud: true }, run, timeout);
const localTest = (name: string, run: (t: TestContext) => Promise<void>, timeout = 15 * MINUTE) => liveTest(name, {}, run, timeout);

const full = (): Ds9 => createDs9(credentials === undefined ? {} : { docker: credentials });
// sbx's sign-ins, the only ones agent runs and T3 threads use (src/signin.ts): read as ds9 login status reads them,
// and never changed. A test that runs an agent needs that agent's on its side.
const signIns = live ? await full().signIns?.status() : undefined;
const onLaptop = (a: Agent): boolean => signIns !== undefined && "names" in signIns[a].laptop && signIns[a].laptop.names.length > 0;
const inCloud = (a: Agent): boolean => signIns !== undefined && "sbx" in signIns[a].cloud && signIns[a].cloud.sbx;
const laptopClaude = onLaptop("claude");
const cloudClaude = inCloud("claude");
const laptopCodex = onLaptop("codex");
const cloudCodex = inCloud("codex");
const NO_LAPTOP_CLAUDE = "sbx has no Claude sign-in on this laptop: run ds9 login claude";
const NO_CLOUD_CLAUDE = "sbx has no Claude sign-in in the cloud: run ds9 login claude --cloud";
const NO_LAPTOP_CODEX = "sbx has no Codex sign-in on this laptop: run ds9 login codex";
const NO_CLOUD_CODEX = "sbx has no Codex sign-in in the cloud: run ds9 login codex --cloud";
const cloudOnly = (): Ds9 => createCloud({ docker: credentials! });

// Make a sandbox named ds9-live-xxxxx, hand it to the test, and remove it afterwards, whatever happened. It runs
// Claude unless the options say otherwise.
async function withBox(ds9: Ds9, options: Omit<CreateOptions, "agent"> & { agent?: Agent }, body: (box: Box) => Promise<void>, name: string = liveName()): Promise<void> {
  let made: Box | undefined;
  try {
    made = await ds9.create({ agent: "claude", ...options, name });
    await body(made);
  } finally {
    if (made !== undefined) await made.remove({ force: true }).catch(e => console.error(`could not remove ${name}: ${(e as Error).message}`));
  }
}

// The HTTP status curl gets for a URL, or "000" when it couldn't connect. Output is only the code.
async function status(box: Box, url: string): Promise<string> {
  const r = await box.exec(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "30", url]);
  return r.stdout.trim();
}
async function out(box: Box, argv: string[], env?: Record<string, string>): Promise<string> {
  const r = await box.exec(argv, env === undefined ? {} : { env });
  assert.equal(r.exitCode, 0, `${argv.join(" ")} exited ${r.exitCode}: ${r.stderr.slice(-300)}`);
  return r.stdout;
}
// What list() says the sandbox's network is, found by name in the cloud listing.
async function listedNetwork(ds9: Ds9, name: string): Promise<string | undefined> {
  return (await ds9.list({ where: "cloud" })).boxes.find(b => b.name === name)?.network;
}
const hosts = (entries: { host: string }[]): string[] => entries.map(e => e.host);
const reaches = (entries: { host: string }[], host: string): boolean => hosts(entries).some(h => h === host || h.startsWith(host + ":"));

async function helloFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ds9-live-folder-"));
  await writeFile(join(dir, "hello.txt"), "hello from the laptop\n");
  await sh("git", ["init", "-q"], { cwd: dir });
  await sh("git", ["add", "hello.txt"], { cwd: dir });
  await sh("git", ["-c", "user.name=live", "-c", "user.email=live@example.com", "commit", "-q", "-m", "hello"], { cwd: dir });
  return dir;
}

async function hasGitEmail(box: Box): Promise<void> {
  const email = (await out(box, ["git", "config", "--global", "user.email"])).trim();
  assert.notEqual(email, "", "the new sandbox has no Git user.email");
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const other = (where: Where): Where => (where === "local" ? "cloud" : "local");
const MODEL = "claude-haiku-5-5";
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DS9 = join(ROOT, "bin", "ds9");

interface CliOptions { env?: Record<string, string | undefined>; timeoutMs?: number }
// bin/ds9 with --json, as a child process: the one line of JSON it prints. A failure fails the test with its step and message.
async function ds9cli<T = Record<string, unknown>>(args: string[], opts: CliOptions = {}): Promise<T> {
  const env: Record<string, string | undefined> = { ...(opts.env ?? process.env) };
  const what = `ds9 ${args.slice(0, 2).join(" ")}`;
  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>(done => {
    // --json goes before a "--": what follows that is the command for the sandbox.
    const cut = args.indexOf("--");
    const argv = cut < 0 ? [...args, "--json"] : [...args.slice(0, cut), "--json", ...args.slice(cut)];
    execFile(DS9, argv, { cwd: ROOT, env, timeout: opts.timeoutMs ?? 10 * MINUTE, maxBuffer: 64 * 1024 * 1024 },
      (_e, out, err) => done({ stdout: String(out), stderr: String(err) }));
  });
  const lines = stdout.split("\n").filter(l => l.trim() !== "");
  assert.equal(lines.length, 1, `${what} printed ${lines.length} lines of JSON, not one. Its stderr ends: ${stderr.trim().slice(-500)}`);
  let parsed: unknown;
  try { parsed = JSON.parse(lines[0]!); } catch { assert.fail(`${what} printed a line that is not JSON. Its stderr ends: ${stderr.trim().slice(-500)}`); }
  const failed = parsed as { ok?: unknown; error?: { step?: unknown; message?: unknown } };
  if (failed.ok === false) {
    const message = String(failed.error?.message ?? "");
    assert.fail(`${what} failed at step ${String(failed.error?.step)}: ${message}`);
  }
  return parsed as T;
}

// What `ds9 agent --json` prints for a run it followed, and what `agent status --json` prints.
interface AgentJson { run: string; agent?: string; state: string; sessionId?: string; result?: string; isError?: boolean; error?: string; model?: string }
const ended = (a: AgentJson, what: string): void => {
  assert.equal(a.state, "exited", `${what}: the run is ${a.state}`);
  assert.equal(a.isError, false, `${what}: ${a.error ?? a.result ?? "no result"}`);
  assert.equal(typeof a.sessionId, "string", `${what}: no session id`);
};

// An agent run through the library. Claude signs in with sbx's sign-in on the sandbox's side.
async function agent(box: Box, o: AgentOptions): Promise<AgentRun> {
  return box.agent(o);
}

// The rows of `ds9 ls --json` with this name, on either side, and the listing's warnings.
async function rowsNamed(name: string): Promise<{ rows: BoxInfo[]; warnings: string[] }> {
  const { boxes, warnings } = await ds9cli<{ boxes: BoxInfo[]; warnings: string[] }>(["ls"]);
  return { rows: boxes.filter(b => b.name === name), warnings };
}

// Waits until the name is listed once, on the side given. After a move the source can read "stopping" for about 45 seconds.
async function settleOn(name: string, where: Where, limitMs = 3 * MINUTE): Promise<BoxInfo> {
  let rows: BoxInfo[] = [];
  for (const until = Date.now() + limitMs; ;) {
    rows = (await rowsNamed(name)).rows;
    if (rows.length === 1 && rows[0]!.where === where) return rows[0]!;
    if (Date.now() >= until) break;
    await sleep(10_000);
  }
  assert.fail(`after ${limitMs / 1000}s ${name} is listed as [${rows.map(r => `${r.where} ${r.status}`).join(", ")}], not once ${where === "cloud" ? "in the cloud" : "on the laptop"}`);
}

// Removes every sandbox of this name, on either side, through the CLI, so a layer's removal runs too. A side that has none is
// not asked. It tries for about two minutes, since a cloud source can read "stopping" after a move.
async function removeEverywhere(name: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let sides: Where[];
    try {
      const { rows, warnings } = await rowsNamed(name);
      sides = warnings.length > 0 ? ["local", "cloud"] : rows.map(r => r.where);
    } catch { sides = ["local", "cloud"]; }
    if (sides.length === 0) return;
    const failures: string[] = [];
    for (const where of sides) {
      try { await ds9cli(["rm", name, "--force", where === "cloud" ? "--cloud" : "--local"]); } catch (e) {
        failures.push(`${where}: ${(e as Error).message}`);
      }
    }
    if (failures.length === 0) return;
    if (attempt >= 6) {
      if (failures.length > 0) console.error(`could not remove ${name}: ${failures.join("; ")}`);
      return;
    }
    await sleep(20_000);
  }
}

// The move templates named for this sandbox, through the code's own listing.
async function templatesOf(name: string, sides: Where[] = ["local", "cloud"]): Promise<Template[]> {
  const found: Template[] = [];
  for (const where of sides) found.push(...(await movedTemplates(spawnRunner, where)).filter(t => sandboxOf(t.name) === name));
  return found;
}

// Removes what is left of the sandbox after a move test: every copy, then its move templates. The names of the templates it had
// to remove are logged, so the controller can see what a move leaves.
async function cleanUpMove(name: string): Promise<void> {
  await removeEverywhere(name);
  let left: Template[] = [];
  try { left = await templatesOf(name); } catch (e) { console.error(`could not list the templates of ${name}: ${(e as Error).message}`); }
  for (const t of left) {
    console.error(`removing move template ${t.where} ${t.name}`);
    await removeTemplate(spawnRunner, t).catch(e => console.error(`could not remove template ${t.id}: ${(e as Error).message}`));
  }
}

// A move through the CLI. Afterwards the side it left has no template of the sandbox.
async function moveTo(name: string, to: Where): Promise<MoveReport> {
  const report = await ds9cli<MoveReport>(["move", name, "--to", to, ...(to === "cloud" ? ["--ttl", "1h"] : [])], { timeoutMs: 20 * MINUTE });
  assert.equal(report.from, other(to));
  assert.equal(report.to, to);
  assert.deepEqual(await templatesOf(name, [other(to)]), [], `the move left a template of ${name} on the side it left`);
  return report;
}

// The output of a run, read in pages of maxBytes.
async function pages(proc: Proc, maxBytes: number): Promise<string[]> {
  const found: string[] = [];
  for (let from = 0; ;) {
    const page = await proc.output({ from, maxBytes });
    if (page.data.length > 0) found.push(new TextDecoder().decode(page.data));
    from = page.next;
    if (page.end || page.data.length === 0) return found;
  }
}

// A process started from one client, found and followed from another, and a second one stopped with a signal.
async function longProcess(first: Box, again: () => Promise<Box>): Promise<void> {
  const started = await first.start(["sh", "-c", "echo a; sleep 20; echo b"]);
  // The run's record is a file in the sandbox, and it is not empty.
  const record = JSON.parse(await out(first, ["cat", `${RUNS}/${started.id}/meta.json`])) as { id?: unknown };
  assert.equal(record.id, started.id, "the run's record doesn't name the run");

  const box = await again();
  const proc = await box.process(started.id);
  assert.deepEqual(proc.info, started.info);
  let early: string[] = [];
  for (let i = 0; i < 30 && early.length === 0; i++) {
    early = await pages(proc, 2);
    if (early.length === 0) await sleep(500);
  }
  assert.deepEqual(early, ["a\n"], "the first line didn't come while the run was going");
  assert.deepEqual(await proc.state(), { state: "running" });
  assert.deepEqual(await proc.wait({ timeoutMs: 2 * MINUTE }), { state: "exited", exitCode: 0 });
  assert.deepEqual(await pages(proc, 2), ["a\n", "b\n"]);

  const long = await box.start(["sleep", "300"]);
  await long.signal("TERM");
  assert.deepEqual(await long.wait({ timeoutMs: MINUTE }), { state: "exited", exitCode: 143 });
}

// Milliseconds from now to the cloud sandbox's time limit, as `ds9 ls --json` shows it.
async function timeLeft(name: string): Promise<number> {
  const row = (await rowsNamed(name)).rows.find(b => b.where === "cloud");
  assert.ok(row !== undefined && row.expiresAt !== undefined, `${name} is not listed in the cloud with an expiresAt`);
  return Date.parse(row.expiresAt) - Date.now();
}

// A sweep that sees only this sandbox and no templates, so a live sweep can't touch anything else.
function sweepOnly(name: string, home: string): () => Promise<SweepResult> {
  const ds9 = full();
  const only: Ds9 = { ...ds9, list: async o => { const r = await ds9.list(o); return { ...r, boxes: r.boxes.filter(b => b.name === name) }; } };
  const noTemplates: Runner = async argv => (argv.includes("template") && argv.includes("ls")
    ? { code: 0, stdout: "[]", stderr: "" }
    : { code: 1, stdout: "", stderr: `the live sweep runs only template ls, not ${argv.slice(0, 3).join(" ")}` });
  return makeSweeper({ ds9: only, runner: noTemplates, home });
}

localTest("local: create open, run, reach any host, remove", async () => {
  const ds9 = full();
  const laptop = createServer((_req, res) => res.end("laptop"));
  await new Promise<void>(done => laptop.listen(0, "127.0.0.1", done));
  const port = (laptop.address() as { port: number }).port;
  try {
    await withBox(ds9, { where: "local" }, async box => {
      assert.equal(box.info.network, "open");
      await hasGitEmail(box);
      assert.equal((await out(box, ["echo", "hi"])).trim(), "hi");
      assert.equal((await out(box, ["sh", "-c", "printf %s \"$DS9_T\""], { DS9_T: "v" })), "v");
      assert.equal(await status(box, "https://example.org"), "200");
      assert.ok(reaches(await box.network.reached(), "example.org"), "example.org is not in the reached list");

      const listed = (await ds9.list({ where: "local" })).boxes.find(b => b.name === box.info.name);
      assert.equal(listed?.network, "open");

      await box.stop();
      await box.resume();
      assert.equal(await status(box, "https://example.org"), "200", "example.org after stop and resume");

      // The sandbox's own localhost works although the deny rule names localhost.
      await out(box, ["sh", "-c", "nohup python3 -m http.server 8000 >/dev/null 2>&1 &"]);
      let own = "000";
      for (let i = 0; i < 20 && own !== "200"; i++) {
        own = await status(box, "http://localhost:8000");
        if (own !== "200") await new Promise(r => setTimeout(r, 500));
      }
      assert.equal(own, "200", "a server in the sandbox didn't answer on the sandbox's own localhost");

      // The laptop's service is refused.
      assert.equal(await status(box, `http://host.docker.internal:${port}`), "403", "the laptop's listener should be refused");
    });
  } finally {
    laptop.close();
  }
});

localTest("local: a restricted sandbox refuses, reports, and allows", async () => {
  const ds9 = full();
  await withBox(ds9, { where: "local", network: "restricted", allow: ["example.com", "example.net"] }, async box => {
    assert.equal(await status(box, "https://example.com"), "200");
    assert.equal(await status(box, "https://example.net"), "200");
    assert.equal(await status(box, "https://example.org"), "403");
    const listed = (await ds9.list({ where: "local" })).boxes.find(b => b.name === box.info.name);
    assert.equal(listed?.network, "restricted");
    assert.ok(reaches(await box.network.blocked(), "example.org"), "example.org is not in the blocked list");
    await box.network.allow(["example.org", "www.iana.org"]);
    assert.equal(await status(box, "https://example.org"), "200");
    assert.equal(await status(box, "https://www.iana.org"), "200");
  });
});

localTest("local: run uploads a folder and returns the command's output", async () => {
  const ds9 = full();
  const dir = await helloFolder();
  try {
    const outcome = await ds9.run({ agent: "claude", where: "local", name: liveName(), upload: dir, command: ["cat", "hello.txt"] });
    assert.equal(outcome.exitCode, 0, outcome.stderr);
    assert.equal(outcome.stdout, "hello from the laptop\n");
    assert.equal(outcome.kept, false);
    const left = (await ds9.list({ where: "local" })).boxes.filter(b => b.name === outcome.box);
    assert.deepEqual(left, [], "run left its sandbox behind");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

cloudTest("cloud: create, run, list, renew, remove", async () => {
  const ds9 = full();
  const name = liveName();
  const box = await ds9.create({ agent: "claude", where: "cloud", ttl: "1h", name });
  try {
    assert.equal(box.info.network, "open");
    await hasGitEmail(box);
    assert.equal(await status(box, "https://example.org"), "200");
    assert.equal((await out(box, ["uname", "-m"])).trim(), "aarch64");

    const MB2 = 2 * 1024 * 1024;
    const big = await box.exec(["sh", "-c", `head -c ${MB2} /dev/zero | tr '\\0' a`]);
    assert.equal(big.stdout.length, MB2, "2 MB of output didn't come back whole");
    assert.equal(big.truncated, undefined);

    const data = new Uint8Array(MB2).map((_, i) => (i * 31 + 7) % 256);
    await box.files.write("/tmp/two-mb.bin", data);
    const back = await box.files.read("/tmp/two-mb.bin");
    assert.equal(back.length, MB2);
    assert.ok(Buffer.from(back).equals(Buffer.from(data)), "the 2 MB file changed on the way back");

    const found = (await ds9.list({ where: "cloud" })).boxes.find(b => b.name === name);
    assert.ok(found, "list() doesn't show the sandbox");
    assert.ok(found.expiresAt !== undefined && found.expiresAt !== "", "the listing has no expiresAt");
    await box.renew("1h");
  } finally {
    await box.remove({ force: true }).catch(e => console.error(`could not remove ${name}: ${(e as Error).message}`));
  }
  assert.equal((await ds9.list({ where: "cloud" })).boxes.some(b => b.name === name), false, "the sandbox is still listed after remove");
});

cloudTest("cloud: a restricted sandbox reaches only its hosts", async () => {
  const ds9 = full();
  await withBox(ds9, { where: "cloud", ttl: "1h", network: "restricted", allow: ["example.com"] }, async box => {
    assert.equal(await status(box, "https://example.com"), "200");
    assert.match(await status(box, "https://example.org"), /^(000|403)$/, "example.org should be refused");
    assert.equal(await listedNetwork(ds9, box.info.name), "restricted", "list() doesn't show the sandbox as restricted");
  });
});

cloudTest("cloud: allow a host on a restricted sandbox while it runs", async () => {
  const ds9 = full();
  await withBox(ds9, { where: "cloud", ttl: "1h", network: "restricted", allow: ["example.com"] }, async box => {
    assert.match(await status(box, "https://example.org"), /^(000|403)$/, "example.org should be refused before the allow");
    await box.network.allow(["example.org"]);
    assert.equal(await status(box, "https://example.org"), "200");
    assert.equal(await status(box, "https://example.com"), "200", "example.com stopped working after the allow");
    // Under Docker governance (sbx 0.55) the allow edits the sandbox's own policy through the API and waits until it is in
    // force, and list() reads the rules as before. On an account sbx still manages, sbx takes the rules over, the API refuses
    // to say what they are (HTTP 409, failedPrecondition), and list() leaves the network blank. Either way, a restricted
    // sandbox is never listed as open.
    const listed = await listedNetwork(ds9, box.info.name);
    assert.ok(listed !== "open", "list() shows a restricted sandbox as open after the allow");
  });
});

cloudTest("cloud: allow with the laptop off restarts the sandbox", async () => {
  const ds9 = cloudOnly();
  await withBox(ds9, { where: "cloud", ttl: "1h", network: "restricted", allow: ["example.com"] }, async box => {
    await assert.rejects(box.network.allow(["example.org"]), /restart/i);
    await box.network.allow(["example.org"], { restart: true });
    assert.equal(await status(box, "https://example.org"), "200");
    assert.equal(await status(box, "https://example.com"), "200");
    assert.equal(await listedNetwork(ds9, box.info.name), "restricted", "list() shows the sandbox as open after the restart");
  });
});

cloudTest("cloud: run uploads a folder, and a restricted clone works", async () => {
  const ds9 = full();
  const dir = await helloFolder();
  try {
    const outcome = await ds9.run({ agent: "claude", where: "cloud", ttl: "1h", name: liveName(), upload: dir, command: ["cat", "hello.txt"] });
    assert.equal(outcome.exitCode, 0, outcome.stderr);
    assert.equal(outcome.stdout, "hello from the laptop\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await withBox(ds9, { where: "cloud", ttl: "1h", network: "restricted", repo: "octocat/Hello-World" }, async box => {
    const listing = await out(box, ["ls"]);
    assert.match(listing, /README/, "the checkout has no README");
  });
});

localTest("local: a long process is found from a second client, paged, waited for and signalled", async () => {
  await withBox(full(), { where: "local" }, box => longProcess(box, () => full().get(box.info.name, "local")));
}, 5 * MINUTE);

cloudTest("cloud: a long process is found from a second client, paged, waited for and signalled", async () => {
  const name = liveName();
  // The first client makes the sandbox and starts the run, and is used for nothing after.
  const box = await cloudOnly().create({ agent: "claude", where: "cloud", ttl: "1h", name });
  try {
    await longProcess(box, () => cloudOnly().get(name, "cloud"));
  } finally {
    await box.remove({ force: true }).catch(e => console.error(`could not remove ${name}: ${(e as Error).message}`));
  }
}, 10 * MINUTE);

liveTest("local: an agent run, and a second one that resumes its session", { claude: true }, async () => {
  await withBox(full(), { where: "local" }, async box => {
    const first = await (await agent(box, { prompt: "Reply with the word pong.", model: MODEL })).wait({ timeoutMs: 5 * MINUTE });
    ended(first, "the first run");
    assert.match(first.result ?? "", /pong/i);
    const second = await (await agent(box, { prompt: "What did you reply?", resume: first.sessionId!, model: MODEL })).wait({ timeoutMs: 5 * MINUTE });
    ended(second, "the resumed run");
    assert.equal(second.sessionId, first.sessionId, "the resumed run has another session");
    assert.match(second.result ?? "", /pong/i, "the resumed run doesn't know what it replied");
  });
}, 12 * MINUTE);

liveTest("cloud: an agent run started detached is picked up by a new process", { cloud: true, claude: true }, async () => {
  await withBox(full(), { where: "cloud", ttl: "1h" }, async box => {
    const name = box.info.name;
    // sbx --cloud exec -i passes stdin.
    assert.equal((await box.exec(["cat"], { input: "from stdin\n" })).stdout, "from stdin\n", "stdin didn't reach the cloud sandbox");

    const started = await ds9cli<{ run: string; box: string; where: string }>(
      ["agent", name, "Reply with the word pong.", "--cloud", "--detach", "--model", MODEL]);
    assert.equal(started.box, name);
    assert.equal(started.where, "cloud");
    assert.match(started.run, /^[a-z0-9-]+$/);
    const attached = await ds9cli<AgentJson>(["agent", "attach", name, started.run, "--cloud"], { timeoutMs: 6 * MINUTE });
    assert.equal(attached.run, started.run);
    ended(attached, "the attached run");
    assert.match(attached.result ?? "", /pong/i);
  });
}, 12 * MINUTE);

// Codex (docs/superpowers/specs/2026-12-04-ds9-codex-design.md): a sandbox made for it records it, runs it with sbx's
// ChatGPT sign-in (in the cloud, the one a create attaches by itself), and a second run resumes the first's session on
// the model it ran on. Codex's own default model, so these need no model name.
async function codexRunAndResume(where: Where, ttl?: string): Promise<void> {
  await withBox(full(), { agent: "codex", where, ...(ttl === undefined ? {} : { ttl }) }, async box => {
    const name = box.info.name;
    const side = where === "cloud" ? "--cloud" : "--local";
    assert.equal(box.info.agent, "codex");
    const { rows } = await rowsNamed(name);
    assert.deepEqual(rows.map(r => [r.where, r.agent]), [[where, "codex"]], "ds9 ls doesn't say the sandbox runs codex");

    const first = await ds9cli<AgentJson>(["agent", name, "Reply with the word pong and nothing else.", side], { timeoutMs: 6 * MINUTE });
    ended(first, "the first Codex run");
    assert.equal(first.agent, "codex");
    assert.match(first.result ?? "", /pong/i);
    assert.ok(typeof first.model === "string" && first.model !== "", "the Codex run names no model");

    const second = await ds9cli<AgentJson>(["agent", name, "What word did you reply with before?", "--resume", first.sessionId!, side], { timeoutMs: 6 * MINUTE });
    ended(second, "the resumed Codex run");
    assert.equal(second.sessionId, first.sessionId, "the resumed Codex run has another session");
    assert.equal(second.model, first.model, "the resumed Codex run ran on another model");
    assert.match(second.result ?? "", /pong/i, "the resumed Codex run doesn't know what it replied");

    // Status reads the same record a later process does.
    const s = await ds9cli<AgentJson>(["agent", "status", name, second.run, side]);
    assert.equal(s.agent, "codex");
    assert.equal(s.sessionId, first.sessionId);
  });
}
liveTest("local codex: a run, and a second one that resumes its session", { codex: true }, () => codexRunAndResume("local"), 15 * MINUTE);
liveTest("cloud codex: a run, and a second one that resumes its session, with sbx's sign-in attached by create", { cloud: true, codex: true },
  () => codexRunAndResume("cloud", "1h"), 20 * MINUTE);

liveTest("move: there and back with a session, open on both sides", { cloud: true, claude: true }, async () => {
  const name = liveName();
  const WORD = "heliotrope";
  try {
    await ds9cli(["create", "--agent", "claude", "--name", name]);
    const told = await ds9cli<AgentJson>(["agent", name, `Remember the word ${WORD}. Reply with ok.`, "--model", MODEL], { timeoutMs: 6 * MINUTE });
    ended(told, "the run told the word");
    const session = told.sessionId!;

    await moveTo(name, "cloud");
    assert.equal((await settleOn(name, "cloud")).network, "open", "ds9 ls doesn't show the sandbox open in the cloud");
    const there = await ds9cli<AgentJson>(["agent", name, "What was the word?", "--cloud", "--resume", session, "--model", MODEL], { timeoutMs: 6 * MINUTE });
    ended(there, "the run resumed in the cloud");
    assert.equal(there.sessionId, session, "the run resumed in the cloud has another session");
    assert.match(there.result ?? "", new RegExp(WORD, "i"), "the session didn't keep the word in the cloud");

    await moveTo(name, "local");
    assert.equal((await settleOn(name, "local")).network, "open", "ds9 ls doesn't show the sandbox open on the laptop");
    const back = await ds9cli<AgentJson>(["agent", name, "What was the word?", "--resume", session, "--model", MODEL], { timeoutMs: 6 * MINUTE });
    ended(back, "the run resumed on the laptop");
    assert.equal(back.sessionId, session, "the run resumed on the laptop has another session");
    assert.match(back.result ?? "", new RegExp(WORD, "i"), "the session didn't keep the word on the laptop");
  } finally {
    await cleanUpMove(name);
  }
  assert.deepEqual(await templatesOf(name), [], `a move template of ${name} is left`);
}, 30 * MINUTE);

// Codex across moves (docs/superpowers/specs/2026-12-04-ds9-codex-design.md, "Moves"): the sandbox keeps its agent on
// both sides, ~/.codex goes along whole, so a session resumes after each move, and the cloud arrival takes sbx's Codex
// sign-in and not DS9's old ds9-claude. `from` is the side the sandbox is made on.
async function codexThereAndBack(from: Where): Promise<void> {
  const name = liveName();
  const WORD = "marigold";
  const side = (w: Where): string => (w === "cloud" ? "--cloud" : "--local");
  const to = other(from);
  try {
    await ds9cli(["create", "--agent", "codex", "--name", name, ...(from === "cloud" ? ["--cloud", "--ttl", "1h"] : [])]);
    const told = await ds9cli<AgentJson>(["agent", name, `Remember the word ${WORD}. Reply with ok.`, side(from)], { timeoutMs: 6 * MINUTE });
    ended(told, "the Codex run told the word");
    assert.equal(told.agent, "codex");
    const session = told.sessionId!;

    for (const [where, what] of [[to, "after the first move"], [from, "after the move back"]] as const) {
      const report = await moveTo(name, where);
      assert.deepEqual(report.warnings.filter(w => /sign-in|records the agent/.test(w)), [], `the move ${what} warned about the agent or a sign-in`);
      assert.equal((await settleOn(name, where)).agent, "codex", `ds9 ls doesn't say ${name} runs codex ${what}`);
      if (where === "cloud") {
        const problem = await full().signIns!.problem("claude", "cloud", (await full().get(name, "cloud")).info);
        assert.doesNotMatch(problem ?? "", /ds9-claude|didn't store/, `the arrival took a Claude sign-in that isn't sbx's: ${problem}`);
      }
      const resumed = await ds9cli<AgentJson>(["agent", name, "What was the word?", side(where), "--resume", session], { timeoutMs: 6 * MINUTE });
      ended(resumed, `the Codex run resumed ${what}`);
      assert.equal(resumed.agent, "codex");
      assert.equal(resumed.sessionId, session, `the Codex run resumed ${what} has another session`);
      assert.match(resumed.result ?? "", new RegExp(WORD, "i"), `the Codex session didn't keep the word ${what}`);
    }
  } finally {
    await cleanUpMove(name);
  }
  assert.deepEqual(await templatesOf(name), [], `a move template of ${name} is left`);
}
liveTest("move codex: a laptop sandbox goes to the cloud and back as codex, and its session resumes each time", { cloud: true, codex: true },
  () => codexThereAndBack("local"), 30 * MINUTE);
liveTest("move codex: a cloud sandbox goes to the laptop and back as codex, and its session resumes each time", { cloud: true, codex: true },
  () => codexThereAndBack("cloud"), 30 * MINUTE);

liveTest("move: a restricted sandbox stays restricted there and back", { cloud: true }, async () => {
  const name = liveName();
  try {
    await ds9cli(["create", "--agent", "claude", "--name", name, "--restricted", "--allow", "example.com"]);
    const local = await full().get(name, "local");
    assert.equal(await status(local, "https://example.com"), "200");
    assert.equal(await status(local, "https://example.org"), "403");

    await moveTo(name, "cloud");
    await settleOn(name, "cloud");
    const there = await full().get(name, "cloud");
    assert.equal(await status(there, "https://example.com"), "200", "example.com in the cloud");
    assert.match(await status(there, "https://example.org"), /^(000|403)$/, "example.org should be refused in the cloud");

    await moveTo(name, "local");
    assert.equal((await settleOn(name, "local")).network, "restricted", "ds9 ls doesn't show the sandbox restricted on the laptop");
    const back = await full().get(name, "local");
    assert.equal(await status(back, "https://example.com"), "200", "example.com back on the laptop");
    assert.equal(await status(back, "https://example.org"), "403", "example.org should be refused back on the laptop");
  } finally {
    await cleanUpMove(name);
  }
  assert.deepEqual(await templatesOf(name), [], `a move template of ${name} is left`);
}, 25 * MINUTE);

cloudTest("move: a run going across a move reads lost, and the report lists it", async () => {
  const ds9 = full();
  const name = liveName();
  try {
    const box = await ds9.create({ agent: "claude", where: "local", name });
    const run = await box.start(["sleep", "300"]);
    assert.deepEqual(await run.state(), { state: "running" });
    const { box: arrived, report } = await box.move({ to: "cloud", ttl: "1h" });
    assert.equal(arrived.info.where, "cloud");
    assert.deepEqual(report.interrupted, [{ run: run.id, kind: "process" }]);
    assert.deepEqual(await (await arrived.process(run.id)).state(), { state: "lost" });
    assert.deepEqual(await (await full().get(name, "cloud")).process(run.id).then(p => p.state()), { state: "lost" });
    await settleOn(name, "cloud");
    // The arrival takes the cloud account's GitHub secret. With none in the account, the move says so. Only the exit code is read.
    const gh = await arrived.exec(["gh", "auth", "status"]);
    const warned = report.warnings.some(w => w.includes("no GitHub secret"));
    assert.equal(gh.exitCode === 0, !warned, `gh auth status exited ${gh.exitCode} in the cloud, and the move ${warned ? "warned" : "did not warn"} about a GitHub secret`);
  } finally {
    await cleanUpMove(name);
  }
  assert.deepEqual(await templatesOf(name), [], `a move template of ${name} is left`);
}, 15 * MINUTE);

cloudTest("cloud: a sandbox made with --secret github is signed in to GitHub", async () => {
  const name = liveName();
  let box: Box | undefined;
  try {
    try {
      box = await full().create({ agent: "claude", where: "cloud", name, ttl: "1h", secrets: ["github"] });
    } catch (e) {
      if (e instanceof Ds9Error && e.message.includes("no secret named github")) throw new Skip("the Docker cloud account has no GitHub secret");
      throw e;
    }
    // Only the exit code is read: the output names the account.
    assert.equal((await box.exec(["gh", "auth", "status"])).exitCode, 0, "gh is not signed in");
  } finally {
    if (box !== undefined) await box.remove({ force: true }).catch(e => console.error(`could not remove ${name}: ${(e as Error).message}`));
  }
}, 10 * MINUTE);

localTest("sweep: a dry run leaves a running sandbox alone", async () => {
  await withBox(full(), { where: "local" }, async box => {
    const name = box.info.name;
    // A run keeps the sandbox running while the sweep reads.
    await box.start(["sleep", "120"]);
    const row = (await rowsNamed(name)).rows.find(b => b.where === "local");
    assert.equal(row?.status, "running", `${name} is not running`);
    const plan = await ds9cli<SweepResult>(["sweep", "--dry-run"]);
    const named = plan.actions.filter(a => a.name === name || sandboxOf(a.name) === name);
    assert.deepEqual(named, [], "the dry run has an action for the live sandbox");
  });
}, 5 * MINUTE);

liveTest("cloud: an agent run renews its sandbox, and a sweep renews it while the run goes", { cloud: true, claude: true }, async () => {
  const name = liveName();
  const home = await mkdtemp(join(tmpdir(), "ds9-live-sweep-"));
  const renewUnder = LIMITS.renewUnderHours;
  try {
    await ds9cli(["create", "--agent", "claude", "--cloud", "--name", name, "--ttl", "30m"]);
    const made = await timeLeft(name);
    assert.ok(made > 20 * MINUTE && made <= 31 * MINUTE, `the new sandbox's time limit is ${Math.round(made / MINUTE)}m away, not about 30m`);

    // The run sleeps, so it is still going when the sweep reads its runs.
    const started = await ds9cli<{ run: string }>(
      ["agent", name, "Run the shell command `sleep 90`, then reply with the word done.", "--cloud", "--detach", "--ttl", "2h", "--model", MODEL]);
    const renewed = await timeLeft(name);
    assert.ok(renewed > 110 * MINUTE && renewed <= 121 * MINUTE, `after the run started the time limit is ${Math.round(renewed / MINUTE)}m away, not about 2h`);
    const going = await ds9cli<AgentJson>(["agent", "status", name, started.run, "--cloud"]);
    assert.equal(going.state, "running", "the run ended before the sweep");

    LIMITS.renewUnderHours = 3;
    const swept = await sweepOnly(name, home)();
    assert.deepEqual(swept.actions.map(a => ({ kind: a.kind, name: a.name, where: a.where, done: a.done })),
      [{ kind: "renew", name, where: "cloud", done: true }], `the sweep did not renew ${name}: ${JSON.stringify(swept)}`);
    const after = await timeLeft(name);
    assert.ok(after > (LIMITS.renewToHours * 60 - 10) * MINUTE, `after the sweep the time limit is ${Math.round(after / MINUTE)}m away, not about ${LIMITS.renewToHours}h`);
  } finally {
    LIMITS.renewUnderHours = renewUnder;
    await removeEverywhere(name);
    await rm(home, { recursive: true, force: true });
  }
}, 15 * MINUTE);

liveTest("cloud: an agent run with no model names the one it ran on", { cloud: true, claude: true }, async () => {
  await withBox(full(), { where: "cloud", ttl: "1h" }, async box => {
    const name = box.info.name;
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.DS9_CLAUDE_MODEL;
    const done = await ds9cli<AgentJson>(["agent", name, "Reply with the word pong.", "--cloud"], { env, timeoutMs: 6 * MINUTE });
    ended(done, "the run with no model");
    assert.ok((done.result ?? "") !== "", "the run gave no result");
    const s = await ds9cli<AgentJson>(["agent", "status", name, done.run, "--cloud"]);
    assert.ok(typeof s.model === "string" && s.model !== "", "status --json names no model");
  });
}, 10 * MINUTE);

liveTest("tailnet: a sandbox on the tailnet is one node, and leaves no node", { tailnet: true }, async () => {
  const name = liveName();
  const api = new TailscaleApi(async () => tailnet!);
  let removed = false;
  try {
    await ds9cli(["create", "--agent", "claude", "--name", name, "--tailnet"], { timeoutMs: 10 * MINUTE });
    const box = await full().get(name, "local");
    const state = JSON.parse(await out(box, ["tailscale", "status", "--json"])) as { BackendState?: unknown };
    assert.equal(state.BackendState, "Running");
    assert.equal((await api.nodes(name)).length, 1, `${name} is not one node on the tailnet`);

    const report = await ds9cli<{ removed: boolean; warnings?: string[] }>(["rm", name, "--force"]);
    removed = true;
    assert.equal(report.removed, true);
    assert.deepEqual(report.warnings ?? [], [], "ds9 rm warned");
    assert.deepEqual(await api.nodes(name), [], `the tailnet still has a node for ${name}`);
  } finally {
    if (!removed) await removeEverywhere(name);
  }
}, 15 * MINUTE);

// What `ds9 runs --json` lists for a sandbox.
interface RunRow { run: string; kind: string; state: string; exitCode?: number; label?: string }
const runsOf = async (name: string, side: string): Promise<RunRow[]> => (await ds9cli<{ runs: RunRow[] }>(["runs", name, side])).runs;

// A detached run, listed, read and killed, each step its own process. `side` is --local or --cloud.
async function longRunFromTheCommandLine(name: string, side: string): Promise<void> {
  const started = await ds9cli<{ run: string; box: string; where: string }>(["exec", name, side, "--detach", "--", "sh", "-c", "echo one; sleep 300"]);
  assert.equal(started.box, name);
  assert.equal(started.where, side === "--cloud" ? "cloud" : "local");
  assert.match(started.run, /^[a-z0-9-]+$/);
  const listed = (await runsOf(name, side)).find(r => r.run === started.run);
  assert.equal(listed?.state, "running", "runs doesn't show the run as running");

  let output = "";
  for (let i = 0; i < 20 && !output.includes("one"); i++) {
    output = String((await ds9cli<{ output?: unknown }>(["logs", name, started.run, side])).output ?? "");
    if (!output.includes("one")) await sleep(1_000);
  }
  assert.match(output, /one/, "logs doesn't have the first line");

  await ds9cli(["kill", name, started.run, side]);
  let state = "running";
  for (let i = 0; i < 30 && state === "running"; i++) {
    state = (await runsOf(name, side)).find(r => r.run === started.run)?.state ?? "missing";
    if (state === "running") await sleep(1_000);
  }
  assert.equal(state, "exited", "runs doesn't show the killed run as exited");
}

localTest("a long process is started, listed, read and killed from the command line", async () => {
  const name = liveName();
  try {
    await ds9cli(["create", "--agent", "claude", "--name", name]);
    await longRunFromTheCommandLine(name, "--local");
  } finally {
    await removeEverywhere(name);
  }
}, 10 * MINUTE);

cloudTest("the same in the cloud, read by a new process", async () => {
  const name = liveName();
  try {
    await ds9cli(["create", "--agent", "claude", "--cloud", "--name", name, "--ttl", "1h"]);
    // Every ds9cli call is its own process, so each step is a new client.
    await longRunFromTheCommandLine(name, "--cloud");
  } finally {
    await removeEverywhere(name);
  }
}, 15 * MINUTE);

// Unlinks every T3 environment at the URL. A failure is logged and does not stop the rest.
async function unlinkAt(url: string | undefined): Promise<void> {
  if (url === undefined) return;
  try {
    for (const e of environmentsAt(await t3.environments(), url)) {
      await t3.unlink(e.environmentId).catch(err => console.error(`could not unlink ${e.environmentId}: ${(err as Error).message}`));
    }
  } catch (e) { console.error(`could not list T3 environments: ${(e as Error).message}`); }
}

// A T3 link URL: plain http on the sandbox's tailnet name, with no port and never a 100.x address.
function isHttpLink(url: string | undefined): asserts url is string {
  assert.ok(typeof url === "string" && url !== "", "create --t3 printed no url");
  assert.match(url, /^http:\/\/[a-z0-9-]+\.[a-z0-9.-]+\.ts\.net$/, `the T3 url ${url} is not http://<name>.<tailnet>.ts.net`);
}

// Links the sandbox over https by hand, as DS9 did before http, after unlinking what is at its host. The pairing code is
// minted in the sandbox and goes only to the T3 CLI: it is never printed, and no message quotes the output it is in.
async function linkOverHttps(name: string, url: string): Promise<void> {
  for (const e of environmentsAt(await t3.environments(), url)) await t3.unlink(e.environmentId);
  const minted = await ds9cli<{ exitCode: number; stdout: string; stderr?: string }>(["exec", name, "--local", "--", "t3", "pair", "--label", "live-https", "--ttl", "10m"]);
  const code = /^Token:\s*(\S+)/m.exec(`${minted.stdout}\n${minted.stderr ?? ""}`)?.[1];
  assert.ok(minted.exitCode === 0 && code !== undefined, "could not mint a pairing code in the sandbox");
  await t3.link(url.replace(/^http:/, "https:"), code);
}

// Whether tailscaled in the sandbox has asked Let's Encrypt for a certificate: it logs the fetch, and registers an ACME
// account the first time (somewhere in its state folder). "fetched" or "none"; anything else, a missing log too, is a
// failed check. The log and the state folder are never
// printed.
async function certificateAsked(name: string): Promise<string> {
  const r = await ds9cli<{ exitCode: number; stdout: string }>(["exec", name, "--local", "--", "sudo", "-n", "sh", "-c",
    "test -f /var/log/ds9-tailscaled.log || exit 3; if grep -q 'certificate via ACME' /var/log/ds9-tailscaled.log || find /var/lib/tailscale -name 'acme-account*' | grep -q .; then echo fetched; else echo none; fi"]);
  return r.exitCode === 0 ? r.stdout.trim() : `exit ${r.exitCode}`;
}

// Every check that needs HTTPS shares this one sandbox. A certificate is fetched once per new name, and Let's Encrypt
// allows 50 a week for the whole tailnet, so each https check on a sandbox of its own would cost one more.
liveTest("a --t3 sandbox is linked and paired over http with no certificate, pairs and serves over https, moves an https link to http, and leaves no link or node (the steps from pair --https on need a free certificate)",
  { tailnet: true, t3: true }, async t => {
  const name = liveName();
  const api = new TailscaleApi(async () => tailnet!);
  let url: string | undefined;
  let removed = false;
  try {
    const made0 = Date.now();
    const made = await ds9cli<{ url?: string }>(["create", "--agent", "claude", "--name", name, "--t3", "--repo", "octocat/Hello-World"], { timeoutMs: 20 * MINUTE });
    t.diagnostic(`create --t3: ${Math.round((Date.now() - made0) / 1000)}s`);
    url = made.url;
    isHttpLink(url);
    const linked = environmentsAt(await t3.environments(), url);
    assert.equal(linked.length, 1, `t3 environment list has ${linked.length} environments at the sandbox's host, not one`);
    assert.ok(linked[0]!.urls.some(u => u.startsWith("http://")), "the T3 link is not over http");
    assert.equal((await api.nodes(name)).length, 1, `${name} is not one node on the tailnet`);

    const again = await ds9cli<{ name: string; url: string; environmentId: string }>(["link", name]);
    assert.equal(again.environmentId, linked[0]!.environmentId, "link returned another environment");
    assert.equal(again.url, url, "link used another URL than create");
    // The create and the link serve only http, so tailscaled has not asked for a certificate.
    assert.equal(await certificateAsked(name), "none", "tailscaled asked for a certificate though only http is served");

    // ds9 pair is over http on the link's route, with no certificate. The token is never printed or kept: only the
    // start of the URL is checked, and the pairing page is fetched without the fragment that holds it.
    const http0 = Date.now();
    const overHttp = await ds9cli<{ url: string }>(["pair", name]);
    t.diagnostic(`pair over http: ${Math.round((Date.now() - http0) / 1000)}s`);
    const httpStart = `${url}/pair#token=`;
    assert.ok(overHttp.url.startsWith(httpStart) && overHttp.url.length > httpStart.length, "pair's url is not the http worker URL, /pair#token= and a token");
    assert.equal(await answers(`${url}/pair`, 30_000), 200, "the http pairing page did not answer 200 from the laptop within 30 seconds");
    assert.equal(await certificateAsked(name), "none", "tailscaled asked for a certificate for a pair over http");

    // The first pair --https serves https on 443 and waits for its certificate. Only the start of the URL is checked.
    const pair0 = Date.now();
    const paired = await ds9cli<{ url: string }>(["pair", name, "--https"]);
    t.diagnostic(`first pair --https: ${Math.round((Date.now() - pair0) / 1000)}s`);
    const start = `${url.replace(/^http:/, "https:")}/pair#token=`;
    assert.ok(paired.url.startsWith(start) && paired.url.length > start.length, "pair --https's url is not the https worker URL, /pair#token= and a token");
    const pair1 = Date.now();
    await ds9cli<{ url: string }>(["pair", name, "--https"]);
    t.diagnostic(`second pair --https: ${Math.round((Date.now() - pair1) / 1000)}s`);

    // A link made over https, as DS9 did before http. T3 refuses a second link to one server at another address, so ds9
    // link unlinks the https one first.
    await linkOverHttps(name, url);
    const old = environmentsAt(await t3.environments(), url);
    assert.equal(old.length, 1, `t3 environment list has ${old.length} environments at the sandbox's host, not one`);
    assert.ok(old[0]!.urls.every(u => u.startsWith("https://")), "the hand-made link is not over https");
    const moved = await ds9cli<{ url: string; environmentId: string; replaced?: string[] }>(["link", name]);
    assert.equal(moved.url, url, "ds9 link did not link the http URL");
    assert.deepEqual(moved.replaced, [url.replace(/^http:/, "https:")], "ds9 link did not report the https link it replaced");
    const now = environmentsAt(await t3.environments(), url);
    assert.equal(now.length, 1, `t3 environment list has ${now.length} environments at the sandbox's host after ds9 link, not one`);
    assert.ok(now[0]!.urls.some(u => u.startsWith("http://")) && !now[0]!.urls.some(u => u.startsWith("https://")), "the link is not over http only");
    assert.equal(now[0]!.environmentId, linked[0]!.environmentId, "the environment changed");

    // ds9 serve takes 443 for a port of the user's, on the certificate pair fetched.
    const box = await full().get(name, "local");
    await box.start(["python3", "-m", "http.server", "3000"]);
    const served = await ds9cli<{ name: string; port: number; url: string }>(["serve", name, "3000"]);
    assert.equal(served.port, 3000);
    assert.equal(served.url, url.replace(/^http:/, "https:"), "ds9 serve did not give the https URL");
    assert.equal(await answers(served.url, 90_000), 200, `${served.url} did not answer 200 from the laptop within 90 seconds`);

    // 443 goes back to T3, and rm finds a link made over https.
    await ds9cli(["serve", name, "3773"]);
    await linkOverHttps(name, url);
    const report = await ds9cli<{ removed: boolean; warnings?: string[] }>(["rm", name, "--force"]);
    removed = true;
    assert.equal(report.removed, true);
    assert.deepEqual(report.warnings ?? [], [], "ds9 rm warned");
    assert.deepEqual(environmentsAt(await t3.environments(), url), [], "t3 environment list still has a link at the sandbox's host after rm");
    assert.deepEqual(await api.nodes(name), [], `the tailnet still has a node for ${name}`);
  } finally {
    if (!removed) await removeEverywhere(name);
    await unlinkAt(url);
  }
}, 20 * MINUTE);

liveTest("an http-linked T3 sandbox keeps its link across a move to the cloud and back", { cloud: true, tailnet: true, t3: true }, async () => {
  const name = liveName();
  let url: string | undefined;
  try {
    const made = await ds9cli<{ url?: string }>(["create", "--agent", "claude", "--name", name, "--t3"], { timeoutMs: 20 * MINUTE });
    url = made.url;
    isHttpLink(url);
    const [before, ...more] = environmentsAt(await t3.environments(), url);
    assert.ok(before !== undefined && more.length === 0, "t3 environment list doesn't have one link at the sandbox's host after the create");
    // The link the create made, read without linking again: a new link of the same server would get the same id.
    let now = [before];
    const kept = (where: string): void => {
      assert.equal(now.length, 1, `t3 environment list has ${now.length} links at the sandbox's host ${where}, not one`);
      assert.equal(now[0]!.environmentId, before.environmentId, `the link's environment changed ${where}`);
      assert.ok(now[0]!.urls.some(u => u.startsWith("http://")), `the link is not over http ${where}`);
      assert.equal(now[0]!.expiresAt, before.expiresAt, `the link was made again ${where}`);
    };

    await moveTo(name, "cloud");
    await settleOn(name, "cloud");
    // In the cloud the http URL answers, and the same link is there.
    assert.equal(await answers(url), 200, "the sandbox's http URL did not answer 200 from the laptop within 3 minutes of the move to the cloud");
    now = environmentsAt(await t3.environments(), url);
    kept("after the move to the cloud");

    await moveTo(name, "local");
    await settleOn(name, "local");

    // The laptop gets an answer from the sandbox's URL: the tailnet daemon and the T3 server came back as runs.
    assert.equal(await answers(url), 200, "the sandbox's URL did not answer 200 from the laptop within 3 minutes of the move back");
    now = environmentsAt(await t3.environments(), url);
    kept("after the move back");

    // A renewal after the moves keeps the environment and the URL.
    const after = await ds9cli<{ environmentId: string; url: string }>(["link", name]);
    assert.equal(after.environmentId, before.environmentId, "ds9 link after the move gave another environment");
    assert.equal(after.url, url, "ds9 link after the move used another URL");

    const services = (await runsOf(name, "--local")).filter(r => r.label?.startsWith("ds9 service: ") === true);
    assert.equal(services.length, 2, `runs lists ${services.length} service runs, not two (tailnet and t3)`);
  } finally {
    await cleanUpMove(name);
    await unlinkAt(url);
  }
}, 30 * MINUTE);

localTest("a clone applies the repo's project file", async () => {
  const name = liveName();
  try {
    const made = await ds9cli<{ warnings?: string[] }>(["create", "--agent", "claude", "--name", name, "--repo", "dgoings/ds9"], { timeoutMs: 14 * MINUTE });
    const unapplied = (made.warnings ?? []).filter(w => w.includes("doesn't apply"));
    assert.deepEqual(unapplied, [], "create warns that the project file isn't applied");
    const found = await ds9cli<{ exitCode: number }>(["exec", name, "--local", "--", "sh", "-c", "command -v workbook"]);
    assert.equal(found.exitCode, 0, "workbook is not in the sandbox: the project file's kit was not applied");
  } finally {
    await removeEverywhere(name);
  }
}, 15 * MINUTE);

// Removes the sandbox, then the build sandbox of a kit set made for it if `ds9 ls` still lists one. The kit set's template is not
// removed: it is sbx's cache, shared with real creates.
async function removeWithKit(name: string): Promise<void> {
  await removeEverywhere(name);
  await removeEverywhere(buildName(name));
}

// Waits until the URL answers 200 from the laptop.
async function answers(url: string, limitMs = 3 * MINUTE): Promise<number> {
  let code = 0;
  for (const until = Date.now() + limitMs; code !== 200 && Date.now() < until;) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      code = res.status;
      await res.body?.cancel();
    } catch { code = 0; }
    if (code !== 200) await sleep(5_000);
  }
  return code;
}

interface BuiltKits { template: string; kits: unknown[]; warnings: string[] }

cloudTest("cloud: kit build --push gives a template, and the same one again", async t => {
  const name = liveName();
  try {
    const args = ["kit", "build", "--push", "--agent", "claude", "--t3", "--name", name];
    const first0 = Date.now();
    const first = await ds9cli<BuiltKits>(args, { timeoutMs: 30 * MINUTE });
    t.diagnostic(`kit build --push: ${Math.round((Date.now() - first0) / 1000)}s`);
    assert.match(first.template, /^images\/tmpl_/, "the template is not an images/tmpl_ name");
    const again0 = Date.now();
    const second = await ds9cli<BuiltKits>(args, { timeoutMs: 30 * MINUTE });
    t.diagnostic(`kit build --push again: ${Math.round((Date.now() - again0) / 1000)}s`);
    assert.equal(second.template, first.template, "the second build made another template");

    const listed = await spawnRunner(["sbx", "--cloud", "template", "ls", "--json"]);
    assert.equal(listed.code, 0, `sbx --cloud template ls failed: ${listed.stderr.trim().slice(-300)}`);
    assert.ok(listed.stdout.includes(first.template.replace(/^images\//, "")), `sbx --cloud template ls does not list ${first.template}`);

    const { rows } = await rowsNamed(buildName(name));
    assert.deepEqual(rows, [], `the build sandbox ${buildName(name)} is left`);
  } finally {
    await removeWithKit(name);
  }
}, 30 * MINUTE);

liveTest("cloud: a restricted --t3 sandbox made in the cloud is linked, pushes, survives a stop and a start, and is unlinked when removed",
  { cloud: true, tailnet: true, t3: true }, async t => {
  const name = liveName();
  let url: string | undefined;
  let removed = false;
  try {
    const made0 = Date.now();
    let made: { url?: string };
    try {
      // DS9_LIVE_REF picks the ref to clone, so a branch whose kits differ from main's can be checked before it merges.
      const ref = process.env.DS9_LIVE_REF;
      made = await ds9cli<{ url?: string }>(["create", "--agent", "claude", "--cloud", "--t3", "--restricted", "--secret", "github", "--repo", "dgoings/ds9",
        ...(ref === undefined || ref === "" ? [] : ["--ref", ref]), "--name", name], { timeoutMs: 30 * MINUTE });
    } catch (e) {
      if ((e as Error).message.includes("no secret named github")) throw new Skip("the Docker cloud account has no GitHub secret");
      throw e;
    }
    t.diagnostic(`create --cloud --t3 --restricted: ${Math.round((Date.now() - made0) / 1000)}s`);
    url = made.url;
    isHttpLink(url);
    const linked = environmentsAt(await t3.environments(), url);
    assert.equal(linked.length, 1, `t3 environment list has ${linked.length} environments at the sandbox's URL, not one`);

    // Only the exit code is read: the output names the account.
    const gh = await ds9cli<{ exitCode: number }>(["exec", name, "--cloud", "--", "gh", "auth", "status"]);
    assert.equal(gh.exitCode, 0, "gh is not signed in");

    await ds9cli(["stop", name, "--cloud"]);
    const start0 = Date.now();
    await ds9cli(["start", name, "--cloud"], { timeoutMs: 20 * MINUTE });
    assert.equal(await answers(url), 200, "the sandbox's URL did not answer 200 within 3 minutes of the start");
    t.diagnostic(`stop then start, until the url answered: ${Math.round((Date.now() - start0) / 1000)}s`);
    const after = await ds9cli<{ environmentId: string }>(["link", name, "--cloud"]);
    assert.equal(after.environmentId, linked[0]!.environmentId, "the link changed across the stop and start");
    const services = (await runsOf(name, "--cloud")).filter(r => r.label?.startsWith("ds9 service: ") === true);
    assert.equal(services.length, 2, `runs lists ${services.length} service runs, not two (tailnet and t3)`);

    await ds9cli(["rm", name, "--cloud", "--force"]);
    removed = true;
    assert.deepEqual(environmentsAt(await t3.environments(), url), [], "t3 environment list still has the sandbox's URL after rm");
    const api = new TailscaleApi(async () => tailnet!);
    assert.deepEqual(await api.nodes(name), [], `the tailnet still has a node for ${name}`);
  } finally {
    if (!removed) await removeWithKit(name);
    else await removeEverywhere(buildName(name));
    await unlinkAt(url);
  }
}, 30 * MINUTE);

liveTest("cloud: a T3 sandbox made in the cloud moves to the laptop and keeps its link",
  { cloud: true, tailnet: true, t3: true }, async t => {
  const name = liveName();
  let url: string | undefined;
  try {
    const made0 = Date.now();
    const made = await ds9cli<{ url?: string }>(["create", "--agent", "claude", "--cloud", "--t3", "--name", name], { timeoutMs: 30 * MINUTE });
    t.diagnostic(`create --cloud --t3: ${Math.round((Date.now() - made0) / 1000)}s`);
    url = made.url;
    isHttpLink(url);
    const before = await ds9cli<{ environmentId: string }>(["link", name, "--cloud"]);

    const move0 = Date.now();
    await moveTo(name, "local");
    // A cloud sandbox DS9 makes records its agent where sbx carries it, so it comes back as claude, not "shell".
    assert.equal((await settleOn(name, "local")).agent, "claude", "the sandbox came back to the laptop with another agent");
    t.diagnostic(`move to the laptop: ${Math.round((Date.now() - move0) / 1000)}s`);
    assert.equal(await answers(url), 200, "the sandbox's URL did not answer 200 from the laptop within 3 minutes of the move");

    const after = await ds9cli<{ environmentId: string }>(["link", name, "--local"]);
    assert.equal(after.environmentId, before.environmentId, "the link changed across the move");
    assert.equal(environmentsAt(await t3.environments(), url).length, 1, "t3 environment list doesn't have the URL once");
  } finally {
    await cleanUpMove(name);
    await removeEverywhere(buildName(name));
    await unlinkAt(url);
  }
}, 30 * MINUTE);

cloudTest("cloud: run with a kit builds it and runs in it", async t => {
  const name = liveName();
  try {
    const run0 = Date.now();
    const ran = await ds9cli<{ exitCode: number; stdout: string; stderr?: string }>(["run", "--agent", "claude", "--cloud", "--kit", "./.ds9/node", "--name", name, "--", "node", "--version"], { timeoutMs: 30 * MINUTE });
    t.diagnostic(`run --cloud --kit ./.ds9/node: ${Math.round((Date.now() - run0) / 1000)}s`);
    assert.equal(ran.exitCode, 0, `run exited ${ran.exitCode}. stdout ends: ${ran.stdout.slice(-300)} stderr ends: ${(ran.stderr ?? "").slice(-300)}`);
    assert.equal(ran.stdout, "v26.13.1\n");
  } finally {
    await removeWithKit(name);
  }
}, 30 * MINUTE);

// ---- Claude in T3 threads (docs/usage.md, "Claude in T3 threads"). A thread is started in the sandbox's own T3 and
// waited for. Only its status and reply are read.

const PONG = "Reply with the single word: pong";
async function threadReplies(name: string, side: "--local" | "--cloud", what: string): Promise<void> {
  const r = await ds9cli<{ exitCode: number; stdout: string; stderr?: string }>(["exec", name, side, "--timeout", "5m", "--",
    "t3", "thread", "start", "--wait", "--json", "--provider", "claudeAgent", "--model", MODEL, ".", PONG], { timeoutMs: 8 * MINUTE });
  assert.equal(r.exitCode, 0, `${what}: t3 thread start exited ${r.exitCode}: ${(r.stderr ?? "").trim().slice(-300) || r.stdout.trim().slice(-300)}`);
  const thread = JSON.parse(r.stdout) as { status?: string; reply?: string; error?: unknown };
  assert.equal(thread.status, "completed", `${what}: the thread ended ${thread.status}: ${JSON.stringify(thread.error)}`);
  assert.match(String(thread.reply), /pong/i, `${what}: the thread did not reply pong`);
}
// "$1" is the port. Exit 0: the process listening on it holds a Claude token in its environment. 1: it doesn't. 2: nothing
// listens. 3: something listens, and its process can't be found. Prints nothing: only whether the variable is set is
// read, never its value. Read from /proc, as the image has neither awk nor pgrep.
const SERVER_HAS_TOKEN = 'inodes() { h=$(printf ":%04X" "$1"); for f in /proc/net/tcp /proc/net/tcp6; do [ -r "$f" ] || continue; while read -r _ l _ s _ _ _ _ _ i _; do [ "$s" = 0A ] && case "$l" in *"$h") echo "$i" ;; esac; done < "$f"; done; }; '
  + 'pids() { n=$(inodes "$1"); [ -n "$n" ] || return 0; for fd in /proc/[0-9]*/fd/*; do k=$(readlink "$fd" 2>/dev/null) || continue; for i in $n; do [ "$k" = "socket:[$i]" ] && { p=${fd#/proc/}; echo "${p%%/*}"; }; done; done | sort -u; }; '
  + `[ -n "$(inodes "$1")" ] || exit 2; p=$(pids "$1"); [ -n "$p" ] || exit 3; for x in $p; do tr '\\0' '\\n' < /proc/$x/environ 2>/dev/null | grep -q '^CLAUDE_CODE_OAUTH_TOKEN=.' || exit 1; done; exit 0`;
// That check on T3's port in the sandbox. DS9 gives the T3 server no token, so a running server answers 1.
async function serverToken(name: string, side: "--local" | "--cloud"): Promise<number> {
  return (await ds9cli<{ exitCode: number }>(["exec", name, side, "--", "sh", "-c", SERVER_HAS_TOKEN, "sh", "3773"])).exitCode;
}
// File names only: any file under /home or /tmp with something shaped like a Claude token in it.
async function tokenFiles(name: string, side: "--local" | "--cloud"): Promise<string> {
  const r = await ds9cli<{ stdout: string }>(["exec", name, side, "--", "sh", "-c",
    "grep -rlE 'sk-ant-oat[0-9]*-[A-Za-z0-9_-]{20,}' /home /tmp 2>/dev/null | head -5; true"]);
  return r.stdout.trim();
}

liveTest("laptop: a T3 thread runs Claude on sbx's sign-in with no token in the T3 server, and still does after a stop and a start",
  { claude: true, tailnet: true, t3: true }, async t => {
  const name = liveName();
  let url: string | undefined;
  try {
    const made = await ds9cli<{ url?: string; warnings: string[] }>(["create", "--agent", "claude", "--name", name, "--t3", "--repo", "octocat/Hello-World"], { timeoutMs: 20 * MINUTE });
    url = made.url;
    isHttpLink(url);
    assert.deepEqual(made.warnings.filter(w => /sign in/.test(w)), [], "create warned that threads can't sign in");
    // Docker's proxy adds sbx's sign-in to each request: the server runs without a token.
    assert.equal(await serverToken(name, "--local"), 1, "the laptop T3 server is not running, or holds a Claude token");
    const first = Date.now();
    await threadReplies(name, "--local", "after create");
    t.diagnostic(`first thread: ${Math.round((Date.now() - first) / 1000)}s`);

    await ds9cli(["stop", name, "--local"]);
    await ds9cli(["start", name, "--local"]);
    assert.equal(await serverToken(name, "--local"), 1, "after the start, the T3 server is not running, or holds a Claude token");
    await threadReplies(name, "--local", "after a stop and a start");
    const relinked = await ds9cli<{ warnings?: string[] }>(["link", name, "--local"]);
    assert.deepEqual(relinked.warnings ?? [], [], "ds9 link warned");
    assert.equal(await tokenFiles(name, "--local"), "", "a file in the sandbox holds a Claude token");
  } finally {
    await removeEverywhere(name);
    await unlinkAt(url);
  }
}, 30 * MINUTE);

liveTest("cloud: a T3 thread runs Claude on sbx's attached sign-in, and still does after a stop and a start",
  { cloud: true, claude: true, tailnet: true, t3: true }, async t => {
  const name = liveName();
  let url: string | undefined;
  try {
    const made0 = Date.now();
    const made = await ds9cli<{ url?: string; warnings: string[] }>(["create", "--agent", "claude", "--cloud", "--t3", "--repo", "octocat/Hello-World", "--name", name], { timeoutMs: 30 * MINUTE });
    t.diagnostic(`create --cloud --t3: ${Math.round((Date.now() - made0) / 1000)}s`);
    url = made.url;
    isHttpLink(url);
    assert.deepEqual(made.warnings.filter(w => /sign in/.test(w)), [], "create warned that threads can't sign in");
    // The sandbox never holds a token: the server runs without one, and Docker's proxy adds the attached sign-in.
    assert.equal(await serverToken(name, "--cloud"), 1, "the cloud T3 server is not running, or holds a Claude token");
    await threadReplies(name, "--cloud", "after create");

    await ds9cli(["stop", name, "--cloud"]);
    await ds9cli(["start", name, "--cloud"], { timeoutMs: 20 * MINUTE });
    assert.equal(await answers(url), 200, "the sandbox's URL did not answer 200 within 3 minutes of the start");
    assert.equal(await serverToken(name, "--cloud"), 1, "after the start, the cloud T3 server is not running, or holds a Claude token");
    await threadReplies(name, "--cloud", "after a stop and a start");
    assert.equal(await tokenFiles(name, "--cloud"), "", "a file in the sandbox holds a Claude token");
  } finally {
    await removeWithKit(name);
    await unlinkAt(url);
  }
}, 30 * MINUTE);

// ---- Codex in T3 threads: a --t3 sandbox made for Codex runs Codex threads through ds9 thread, on sbx's sign-in, on
// the model Codex picks there, and a follow-up keeps the thread's context.
interface ThreadJson { thread: string; agent?: string; model?: string; status?: string; reply?: string; error?: string; warnings?: string[] }
async function codexThread(where: Where, t: TestContext): Promise<void> {
  const name = liveName();
  const side = where === "cloud" ? "--cloud" : "--local";
  const WORD = "tangerine";
  let url: string | undefined;
  try {
    const made0 = Date.now();
    const made = await ds9cli<{ url?: string; agent?: string; model?: string; warnings: string[] }>(["create", "--agent", "codex", "--t3", "--repo", "octocat/Hello-World", "--name", name,
      ...(where === "cloud" ? ["--cloud", "--ttl", "1h"] : [])], { timeoutMs: 30 * MINUTE });
    t.diagnostic(`create --agent codex --t3 ${side}: ${Math.round((Date.now() - made0) / 1000)}s`);
    url = made.url;
    isHttpLink(url);
    assert.equal(made.agent, "codex");
    assert.deepEqual(made.warnings.filter(w => /sign in/.test(w)), [], "create warned that threads can't sign in");
    // The model a delegate_task names: the one ds9 thread runs on below.
    assert.ok(typeof made.model === "string" && made.model.startsWith("gpt-"), `create gave the thread model ${made.model}`);

    const first = await ds9cli<ThreadJson>(["thread", name, side, "--wait", "--effort", "low", "--", `Remember the word ${WORD}. Reply with just ok.`], { timeoutMs: 8 * MINUTE });
    assert.equal(first.agent, "codex");
    assert.equal(first.model, made.model, "the thread ran on another model than create gave");
    assert.equal(first.status, "completed", `the first thread ended ${first.status}: ${first.error}`);
    assert.deepEqual((first.warnings ?? []).filter(w => /sign in/.test(w)), [], "ds9 thread warned that threads can't sign in");

    const again = await ds9cli<ThreadJson>(["thread", "send", name, first.thread, side, "--wait", "--", "What was the word?"], { timeoutMs: 8 * MINUTE });
    assert.equal(again.status, "completed", `the follow-up ended ${again.status}: ${again.error}`);
    assert.match(again.reply ?? "", new RegExp(WORD, "i"), "the follow-up didn't keep the thread's context");
  } finally {
    if (where === "cloud") await removeWithKit(name); else await removeEverywhere(name);
    await unlinkAt(url);
  }
}
liveTest("laptop: a T3 thread in a Codex sandbox runs Codex, and a follow-up keeps its context", { codex: true, tailnet: true, t3: true },
  t => codexThread("local", t), 30 * MINUTE);
liveTest("cloud: a T3 thread in a Codex sandbox runs Codex on a template built on the codex base, and a follow-up keeps its context",
  { cloud: true, codex: true, tailnet: true, t3: true }, t => codexThread("cloud", t), 40 * MINUTE);

// The laptop's own address on the tailnet: an IPv4 address of one of its interfaces in 100.64.0.0/10.
function laptopTailnetIp(): string | undefined {
  const inRange = (ip: string): boolean => { const [a, b] = ip.split(".").map(Number); return a === 100 && b! >= 64 && b! <= 127; };
  return Object.values(networkInterfaces()).flat().find(i => i?.family === "IPv4" && inRange(i.address))?.address;
}
// The HTTP status curl gets in a sandbox, "000" when nothing answered. Only the code is kept, never the URL.
async function codeIn(box: Box, url: string, via: string[] = []): Promise<string> {
  return (await box.exec(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "10", ...via, url])).stdout.trim();
}

liveTest("tailnet: a laptop sandbox reaches another sandbox only on 80 and 443, through its own node, and Docker's proxy reaches no tailnet address",
  { tailnet: true }, async t => {
    const laptopIp = laptopTailnetIp();
    assert.ok(laptopIp !== undefined, "the laptop has no address in 100.64.0.0/10");
    // A listener on the laptop's tailnet address, so a refusal there is the rules', not an empty port. Bound to that address
    // only, for the life of the test.
    const server = createServer((_q, res) => res.end("laptop\n"));
    await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(0, laptopIp, done); });
    const port = (server.address() as { port: number }).port;
    const laptopUrl = `http://${laptopIp}:${port}/`;
    // The same address as an IPv4-mapped IPv6 literal and as one decimal number: no name to resolve, so only the range catches them.
    const decimal = laptopIp.split(".").reduce((n, part) => n * 256 + Number(part), 0);
    const a = liveName(), b = liveName();
    try {
      const own = await fetch(laptopUrl);
      assert.equal(own.status, 200, "the laptop doesn't reach its own listener");
      // Both creates end before anything else, so the finally never removes a sandbox still being made.
      const made = await Promise.allSettled([a, b].map(n => ds9cli(["create", "--agent", "claude", "--name", n, "--tailnet"], { timeoutMs: 15 * MINUTE })));
      for (const m of made) if (m.status === "rejected") throw m.reason;
      const [boxA, boxB] = await Promise.all([full().get(a, "local"), full().get(b, "local")]);

      // In B, 3773 and 3000 answer on loopback; the tailnet forwards 80 to 3773 and 443 to 3000, as plain TCP so no
      // certificate is fetched.
      for (const port of [3773, 3000]) {
        await ds9cli(["exec", b, "--local", "--detach", "--", "python3", "-m", "http.server", String(port), "--bind", "127.0.0.1"]);
      }
      for (let i = 0; i < 30 && (await codeIn(boxB, "http://127.0.0.1:3000/")) !== "200"; i++) await sleep(1_000);
      await out(boxB, ["tailscale", "serve", "--bg", "--tcp=80", "tcp://127.0.0.1:3773"]);
      await out(boxB, ["tailscale", "serve", "--bg", "--tcp=443", "tcp://127.0.0.1:3000"]);
      const self = (JSON.parse(await out(boxB, ["tailscale", "status", "--json"])) as { Self: { DNSName: string; TailscaleIPs: string[] } }).Self;
      const fqdn = self.DNSName.replace(/\.$/, "");
      const bIp = self.TailscaleIPs.find(ip => !ip.includes(":"))!;
      const bIp6 = self.TailscaleIPs.find(ip => ip.includes(":"));
      assert.ok(bIp6 !== undefined, "B has no IPv6 tailnet address");

      // Through A's own node, which the policy governs: B's 80 and 443 answer. A new node may take a little while to see
      // the other, so this waits up to two minutes for the first.
      const node = ["--proxy", "http://127.0.0.1:1055"];
      let first = "";
      for (let i = 0; i < 24 && first !== "200"; i++) { first = await codeIn(boxA, `http://${fqdn}/`, node); if (first !== "200") await sleep(5_000); }
      assert.equal(first, "200", "A can't reach B's port 80 through its own node");
      assert.equal(await codeIn(boxA, `http://${fqdn}:443/`, node), "200", "A can't reach B's port 443 through its own node");
      assert.equal(await codeIn(boxA, `http://${bIp}/`, node), "200", "A can't reach B's address on 80 through its own node");
      // The path an https:// URL takes: a CONNECT tunnel, and SOCKS5.
      assert.equal(await codeIn(boxA, `http://${fqdn}:443/`, [...node, "--proxytunnel"]), "200", "A can't tunnel to B's 443 through its own node");
      assert.equal(await codeIn(boxA, `http://${fqdn}:443/`, ["--proxy", "socks5h://127.0.0.1:1055"]), "200", "A can't reach B's 443 over SOCKS5 through its own node");
      // ...and nothing else: not B's other ports, not the laptop.
      for (const [what, url] of [["B's 3773", `http://${fqdn}:3773/`], ["B's 3000", `http://${fqdn}:3000/`], ["the laptop", laptopUrl]] as const) {
        assert.equal(await codeIn(boxA, url, node), "000", `A reaches ${what} through its own node`);
      }

      // Through Docker's proxy, which is the laptop on the tailnet: every tailnet name and address is refused, a short
      // MagicDNS name too. Skipping the proxy reaches nothing either.
      const proxied: [string, string][] = [
        ["B's 80", `http://${fqdn}/`], ["B's 443", `http://${fqdn}:443/`], ["B's 3773", `http://${fqdn}:3773/`], ["B's 3000", `http://${fqdn}:3000/`],
        ["B's address on 3773", `http://${bIp}:3773/`], ["B's IPv6 address on 3773", `http://[${bIp6}]:3773/`],
        ["B's short name on 3773", `http://${b}:3773/`], ["the laptop", laptopUrl],
        ["the laptop as a mapped IPv6 address", `http://[::ffff:${laptopIp}]:${port}/`], ["the laptop as a decimal address", `http://${decimal}:${port}/`],
      ];
      for (const [what, url] of proxied) assert.equal(await codeIn(boxA, url), "403", `Docker's proxy doesn't refuse ${what}`);
      for (const [what, url] of [["B's address on 3773", `http://${bIp}:3773/`], ["B's IPv6 address on 3773", `http://[${bIp6}]:3773/`], ["the laptop", laptopUrl]] as const) {
        assert.equal(await codeIn(boxA, url, ["--noproxy", "*"]), "000", `A reaches ${what} past the proxy`);
      }
      t.diagnostic("checked: node path 80, 443 open and 3773, 3000, laptop closed; Docker's proxy (IPv4, IPv6, mapped, decimal) and the direct path closed");
    } finally {
      server.close();
      for (const n of [a, b]) await ds9cli(["rm", n, "--force", "--local"]).catch(e => console.error(`could not remove ${n}: ${(e as Error).message}`));
    }
  }, 30 * MINUTE);
