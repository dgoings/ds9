import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Box } from "../src/box.ts";
import type { Layer } from "../src/core.ts";
import { Ds9Error } from "../src/errors.ts";
import { createDs9 } from "../src/index.ts";
import type { RunResult } from "../src/proc.ts";
import { RENEW_WITHIN_DAYS, resumeMessage, T3_FILE, T3_HOSTS, T3_SETTINGS, T3_SETTINGS_FILE, t3Layer } from "../src/t3/layer.ts";
import { T3 } from "../src/t3/t3.ts";
import type { BoxInfo, ExecOptions, ExecResult } from "../src/types.ts";
import { FakeBackend, FakeRunner } from "./fakes.ts";

const CLI = "/h/.t3/bin/t3";
const URL_A = "http://ds9-a.tail1.ts.net";
const OLD_A = "https://ds9-a.tail1.ts.net";
const ID = "24eb58fc-19f7-4fda-aa00-a46549616d04";
const NOW = new Date("2026-11-30T12:00:00Z");
const ok = (stdout = "", stderr = ""): ExecResult => ({ exitCode: 0, stdout, stderr });
const no = (stderr = ""): ExecResult => ({ exitCode: 1, stdout: "", stderr });
const json = (o: unknown): Partial<RunResult> => ({ stdout: JSON.stringify(o) });
const SUFFIX = json({ MagicDNSSuffix: "tail1.ts.net", BackendState: "Running", Self: { DNSName: "lap.tail1.ts.net." } });
const SELF = ok(JSON.stringify({ Self: { DNSName: "ds9-a.tail1.ts.net.", TailscaleIPs: ["100.101.102.103", "fd7a:115c:a1e0::1"] } }));
const MINTED = ok("QR QR\nToken: tok123\n");
const ADDED = ok(`Added project ${ID} (ds9) at /home/agent/workspace.\n`);
const env = (id: string, url: string, expiresAt: string) => ({ environmentId: id, urls: [url], expiresAt });
const CURL = ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "2", `${URL_A}/`];
// A create asks the URL by the sandbox's address, from the sandbox's own tailscale status.
const CURL_BY_IP = ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "2", "--resolve", "ds9-a.tail1.ts.net:80:100.101.102.103", `${URL_A}/`];
const ROUTES = "/home/agent/.ds9/tailnet-serve";
const ANSWERS = ["curl", "-s", "-o", "/dev/null", "--max-time", "3", "http://127.0.0.1:3773/"];
const THREADS = ["t3", "thread", "list", "--project", ID, "--json"];
const fixture = JSON.parse(readFileSync(new URL("./fixtures/t3_thread_list.json", import.meta.url), "utf8"))[0];
const thread = (patch: object) => ({ ...fixture, ...patch });

let backend: FakeBackend;
let box: Box;
let starts: unknown[][];
let slept: number[];
let installed: boolean;
const info: BoxInfo = { name: "ds9-a", where: "local", id: "ds9-a", status: "running" };

beforeEach(() => {
  order = [];
  backend = new FakeBackend("local");
  backend.boxes = [info];
  box = new Box(info, backend, undefined);
  starts = [];
  box.start = (async (argv: string[], opts?: unknown) => { starts.push([argv, opts]); return {}; }) as unknown as Box["start"];
  slept = [];
  installed = true;
  sbxSays = SIGNED_IN;
  sbxAsked = 0;
  // The route the create saves. The fake's exec writes no file, so it is put here.
  backend.files.set(ROUTES, new TextEncoder().encode("http 80 3773\n"));
});

// sbx's answer to `sbx secret ls --service anthropic -q` on the laptop: by default it has a Claude sign-in.
const SIGNED_IN: Partial<RunResult> = { stdout: "anthropic\n" };
let sbxSays: Partial<RunResult>;
// How often the layer asked sbx for its sign-ins. Kept apart from the runner's calls, which other tests count.
let sbxAsked: number;
// A clock starts at NOW and moves forward by each sleep, and by `curlMs` per curl.
function setup(answers: [string[], Partial<RunResult>][] = [], curlMs?: number): { runner: FakeRunner; layer: Layer } {
  const runner = new FakeRunner(answers);
  let t = NOW.getTime();
  const run: typeof runner.run = async (argv, opts) => {
    if (curlMs !== undefined && argv[0] === "curl") t += curlMs;
    if (argv.join(" ") === "sbx secret ls --service anthropic -q") {
      sbxAsked++;
      return { code: 0, stdout: "", stderr: "", ...sbxSays };
    }
    return runner.run(argv, opts);
  };
  const layer = t3Layer({
    t3: new T3(run, CLI, () => installed), runner: run, kits: ["/k/base", "/k/t3"],
    sleep: async ms => { slept.push(ms); t += ms; }, now: () => new Date(t),
  });
  return { runner, layer };
}
const execs = () => backend.calls.filter(c => c[0] === "exec");
const argvs = () => execs().map(c => c[2] as string[]);
const withProject = () => backend.files.set(T3_FILE, new TextEncoder().encode(JSON.stringify({ projectId: ID })));
// ---- created. The mint and the laptop's list run beside serve and the probe, so the sandbox's commands are answered
// by what they are, not by their order.

type Kind = "hasT3" | "serve" | "status" | "answers" | "mint" | "isRepo" | "origin" | "add" | "saveProject"
  | "settings" | "other";
function kind(argv: string[]): Kind {
  const line = argv.join(" ");
  if (line === "sh -c command -v t3") return "hasT3";
  if (argv[0] === "tailscale" && argv[1] === "serve") return "serve";
  if (argv[0] === "tailscale" && argv[1] === "status") return "status";
  if (line === ANSWERS.join(" ")) return "answers";
  if (argv[0] === "t3" && argv[1] === "pair") return "mint";
  if (argv[0] === "test" && argv[2] === "/home/agent/workspace/.git") return "isRepo";
  if (argv[0] === "git" && argv.includes("get-url")) return "origin";
  if (argv[0] === "t3" && argv[1] === "project") return "add";
  if (argv[0] === "sh" && String(argv[2]).includes("t3.json")) return "saveProject";
  if (argv[0] === "sh" && argv[4] === T3_SETTINGS_FILE) return "settings";
  return "other";
}
type Answer = ExecResult | Error;
const CREATE: Partial<Record<Kind, Answer>> = {
  hasT3: ok(), serve: ok(), status: SELF, answers: ok(), mint: MINTED,
  isRepo: ok(), origin: ok("git@github.com:o/my-repo.git\n"), add: ADDED, saveProject: ok(), settings: ok(),
};
// Each kind answers with its next answer, and keeps the last. The sandbox's and the laptop's commands go in `order`.
let order: string[];
function respond(over: Partial<Record<Kind, Answer | Answer[]>> = {}): void {
  const queues = new Map<Kind, Answer[]>();
  for (const [k, a] of Object.entries({ ...CREATE, ...over })) queues.set(k as Kind, Array.isArray(a) ? [...a] : [a!]);
  backend.execBy = argv => {
    const k = kind(argv);
    order.push(`box ${k}`);
    const q = queues.get(k);
    if (q === undefined) return ok();
    return q.length > 1 ? q.shift() : q[0];
  };
}
const LINKED = { stdout: "Linked ds9-a (e1) with full-access access, until 2026-12-30.\n" };
// The runner's answers for a create's link: the laptop's tailnet, the listing (no link), and the link.
const LINK: [string[], Partial<RunResult>][] = [[["tailscale"], SUFFIX], [[CLI, "environment", "list"], json([])], [[CLI, "environment", "link"], LINKED]];
const at = (what: string): number => { const i = order.indexOf(what); assert.ok(i >= 0, `${what} in ${order.join(", ")}`); return i; };
const flush = () => new Promise<void>(r => setImmediate(r));

test("created serves the port on http 80, waits for 200, links, and adds the project", async () => {
  const { runner, layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond();
  assert.deepEqual(await layer.created!(box), []);
  const kinds = argvs().map(kind);
  for (const k of ["serve", "answers", "mint", "isRepo", "origin", "add", "saveProject"] as const) {
    assert.equal(kinds.filter(x => x === k).length, 1, k);
  }
  // serve's status, and the one that gives the probe the sandbox's address.
  assert.equal(kinds.filter(x => x === "status").length, 2);
  assert.equal(kinds.length, 9);
  assert.deepEqual(argvs().find(a => kind(a) === "serve"), ["tailscale", "serve", "--bg", "--tcp=80", "tcp://127.0.0.1:3773"]);
  assert.deepEqual(argvs().find(a => kind(a) === "mint"), ["t3", "pair", "--label", "hub-link", "--ttl", "10m"]);
  assert.deepEqual(argvs().find(a => kind(a) === "add"), ["t3", "project", "add", "--base-dir", "/home/agent/.t3", "--title", "my-repo", "/home/agent/workspace"]);
  const write = execs().find(c => kind(c[2] as string[]) === "saveProject")![3] as ExecOptions;
  assert.deepEqual(JSON.parse(write.input as string), { projectId: ID });
  // The caller names the sandbox by the link's id: it is kept on the box, so the caller lists no environments again.
  assert.equal(box.t3Environment, "e1");
  // One list, before the link: the id is read from the link's own output.
  assert.deepEqual(runner.calls.map(c => c.argv.slice(0, 3)).sort(), [
    CURL.slice(0, 3), ["tailscale", "status", "--json"], [CLI, "environment", "link"], [CLI, "environment", "list"],
  ].sort());
  assert.deepEqual(runner.calls.find(c => c.argv[0] === "curl")!.argv, CURL_BY_IP);
  assert.deepEqual(slept, []);
  assert.equal(T3_FILE, "/home/agent/.ds9/t3.json");
  // No https route: a create waits for no certificate.
  assert.equal(argvs().some(a => a.includes("--https=443")), false);
});

test("a create's link skips the checks the layer just made: no command -v t3, and the routes are read once, by serve", async () => {
  const { layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond();
  await layer.created!(box);
  assert.equal(argvs().some(a => kind(a) === "hasT3"), false);
  assert.equal(backend.calls.filter(c => c[0] === "readFile" && c[2] === ROUTES).length, 1);
});

test("the mint and the laptop's list run while serve is still going, and the mint waits for the T3 server", async () => {
  const { runner, layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond();
  const held = backend.hold("exec", args => kind(args[1] as string[]) === "serve");
  const done = layer.created!(box);
  await held.reached;
  for (let i = 0; i < 20; i++) await flush();
  assert.ok(order.includes("box mint"), order.join(", "));
  assert.ok(at("box answers") < at("box mint"));
  assert.ok(runner.calls.some(c => c.argv[1] === "environment" && c.argv[2] === "list"));
  assert.equal(runner.calls.some(c => c.argv[0] === "curl"), false);
  held.release();
  assert.deepEqual(await done, []);
});

// The link URL stays the name: only the laptop's probe goes by the address.
test("created probes by the sandbox's address and links by its name; with no address it probes by name", async () => {
  let { runner, layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond();
  await layer.created!(box);
  assert.deepEqual(runner.calls.find(c => c.argv[0] === "curl")!.argv, CURL_BY_IP);
  const linked = runner.calls.find(c => c.argv[2] === "link")!.argv;
  assert.equal(linked[3], URL_A);
  assert.equal(linked.some(a => a.includes("100.101.102.103")), false);

  ({ runner, layer } = setup([[["curl"], { stdout: "200" }], ...LINK]));
  let statuses = 0;
  respond();
  const answer = backend.execBy!;
  // serve's status has the name; the address read gets a status without one.
  backend.execBy = (argv, opts) => (kind(argv) === "status" && ++statuses === 1 ? ok("{}") : answer(argv, opts));
  const held = backend.hold("exec", args => kind(args[1] as string[]) === "serve");
  const done = layer.created!(box);
  await held.reached;
  held.release();
  await done;
  assert.deepEqual(runner.calls.find(c => c.argv[0] === "curl")!.argv, CURL);
});

// On the laptop sbx's Claude sign-in is checked while serve and the probe run, and the project is added once the code
// is minted, before the link.
test("on the laptop the sign-in check, the mint and the project run while serve is still going", async () => {
  const { layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond();
  const held = backend.hold("exec", args => kind(args[1] as string[]) === "serve");
  const done = layer.created!(box);
  await held.reached;
  for (let i = 0; i < 40; i++) await flush();
  for (const k of ["box mint", "box add", "box saveProject"]) assert.ok(order.includes(k), `${k} in ${order.join(", ")}`);
  assert.equal(sbxAsked, 1);
  assert.ok(at("box mint") < at("box add"));
  assert.deepEqual(starts, []);
  held.release();
  assert.deepEqual(await done, []);
});

test("a failed project add fails the create", async () => {
  const { layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond({ add: no("no base dir") });
  await assert.rejects(layer.created!(box), (e: Ds9Error) => e.step === "t3" && /t3 project add failed in ds9-a: no base dir/.test(e.message));
});

test("the mint waits until the T3 server answers on its port", async () => {
  const { layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond({ answers: [no(), no(), ok()] });
  await layer.created!(box);
  assert.equal(argvs().filter(a => kind(a) === "answers").length, 3);
  assert.deepEqual(slept, [500, 500]);
  assert.ok(order.lastIndexOf("box answers") < at("box mint"));
});

test("a T3 server that never answers fails the create after 30 seconds, and mints nothing", async () => {
  const { layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond({ answers: no() });
  await assert.rejects(layer.created!(box), (e: Ds9Error) =>
    e.step === "t3" && e.message === "the T3 server in ds9-a did not answer on port 3773 within 30s");
  assert.equal(order.includes("box mint"), false);
});

// A create that fails waits for the steps beside it, so a wait for the T3 server ends soon after the failure, not after
// its 30 seconds (61 asks).
test("a failed serve ends the wait for the T3 server soon after, in the cloud and on the laptop", async () => {
  toCloud();
  let { layer } = setup([[[CLI, "environment", "list"], json([])]]);
  respond({ answers: no(), serve: no("serve refused") });
  await assert.rejects(layer.created!(box), (e: Ds9Error) => e.step === "t3" && /serve refused/.test(e.message));
  assert.ok(order.filter(o => o === "box answers").length < 10, `${order.filter(o => o === "box answers").length} answers`);
  assert.equal(order.includes("box mint"), false);

  box = new Box(info, backend, undefined);
  box.start = (async (argv: string[], opts?: unknown) => { starts.push([argv, opts]); return {}; }) as unknown as Box["start"];
  order = [];
  ({ layer } = setup([[[CLI, "environment", "list"], json([])]]));
  respond({ answers: no(), serve: no("serve refused") });
  await assert.rejects(layer.created!(box), (e: Ds9Error) => e.step === "t3" && /serve refused/.test(e.message));
  assert.deepEqual(starts, []);
  assert.ok(order.filter(o => o === "box answers").length < 10, `${order.filter(o => o === "box answers").length} answers`);
  assert.equal(order.includes("box mint"), false);
});

test("an interrupt ends the wait for the T3 server soon after", async () => {
  toCloud();
  const { layer } = setup([[[CLI, "environment", "list"], json([])]]);
  const ctl = new AbortController();
  const serve = backend.hold("exec", args => kind(args[1] as string[]) === "serve");
  respond({ answers: no() });
  const done = layer.created!(box, ctl.signal);
  done.catch(() => {});
  await serve.reached;
  ctl.abort();
  for (let i = 0; i < 5; i++) await flush();
  const asked = order.filter(o => o === "box answers").length;
  serve.release(new Error("gone"));
  await assert.rejects(done);
  assert.ok(asked < 10, `${asked} answers`);
  assert.equal(order.includes("box mint"), false);
});

// A create interrupted before or during the T3 steps removes the sandbox: a link made after that would point at nothing.
test("a create interrupted before its T3 steps serves nothing and links nothing", async () => {
  const { runner, layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond();
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(layer.created!(box, ctl.signal), (e: Ds9Error) => e.step === "t3" && /stopped/.test(e.message));
  assert.equal(order.includes("box serve"), false);
  assert.equal(runner.calls.some(c => c.argv[1] === "environment" && c.argv[2] === "link"), false);
});

test("a create interrupted while serve runs links nothing", async () => {
  const { runner, layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  const ctl = new AbortController();
  const serve = backend.hold("exec", args => kind(args[1] as string[]) === "serve");
  respond();
  const done = layer.created!(box, ctl.signal);
  done.catch(() => {});
  await serve.reached;
  ctl.abort();
  serve.release();
  await assert.rejects(done, (e: Ds9Error) => e.step === "t3" && /stopped/.test(e.message));
  assert.equal(runner.calls.some(c => c.argv[1] === "environment" && c.argv[2] === "link"), false);
  assert.equal(box.t3Environment, undefined);
});

test("created lists again when the link's output has no id", async () => {
  const { runner, layer } = setup([[["curl"], { stdout: "200" }], [["tailscale"], SUFFIX], [[CLI, "environment", "list"], json([])],
    [[CLI, "environment", "link"], { stdout: "ok\n" }], [[CLI, "environment", "list"], json([env("e1", URL_A, "2026-12-30T00:00:00Z")])]]);
  respond();
  assert.deepEqual(await layer.created!(box), []);
  assert.equal(runner.calls.filter(c => c.argv[2] === "list").length, 2);
});

test("created titles the project with the sandbox's name when the clone has no origin", async () => {
  const { layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond({ origin: no("no origin") });
  await layer.created!(box);
  assert.deepEqual(argvs().find(a => kind(a) === "add"), ["t3", "project", "add", "--base-dir", "/home/agent/.t3", "--title", "ds9-a", "/home/agent/workspace"]);
});

test("created waits through 000 and 502 until 200", async () => {
  const { runner, layer } = setup([[["curl"], { stdout: "000", code: 28 }], [["curl"], { stdout: "502" }], [["curl"], { stdout: "200" }], ...LINK]);
  respond({ isRepo: no() });
  await layer.created!(box);
  assert.equal(runner.calls.filter(c => c.argv[0] === "curl").length, 3);
  assert.deepEqual(slept, [500, 500]);
});

// The code minted beside the probe lives in the sandbox's T3 server. A failed create removes the sandbox, and the code
// with it; if that removal fails too, the code expires on its own after 10 minutes.
test("created gives up after 180 seconds, links nothing, and fails only once the mint and the list are done", async () => {
  const { runner, layer } = setup([[[CLI, "environment", "list"], json([])]]);
  respond();
  const mint = backend.hold("exec", args => kind(args[1] as string[]) === "mint");
  let settled = false;
  const done = layer.created!(box).finally(() => { settled = true; });
  done.catch(() => {});
  await mint.reached;
  for (let i = 0; i < 20; i++) await flush();
  assert.equal(settled, false);
  mint.release();
  await assert.rejects(done, (e: Ds9Error) => e.step === "t3" && e.message === `timed out after 180s waiting for T3 at ${URL_A}`);
  assert.equal(slept.filter(ms => ms === 500).length * 500, 180_000);
  assert.equal(runner.calls.some(c => c.argv[2] === "link"), false);
  assert.equal(order.includes("box add"), false);
});

test("created counts the time curl takes toward the 180 seconds", async () => {
  const { runner, layer } = setup([], 2_000);
  respond();
  await assert.rejects(layer.created!(box), (e: Ds9Error) =>
    e.step === "t3" && e.message === `timed out after 180s waiting for T3 at ${URL_A}`);
  // 2.5 s a round (2 s curl, 0.5 s sleep): the 73rd curl ends at 182 s.
  assert.equal(runner.calls.filter(c => c.argv[0] === "curl").length, 73);
});

test("a failed mint fails the create, and hides the command's output", async () => {
  const { runner, layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond({ mint: { exitCode: 1, stdout: "Token: leaked", stderr: "" } });
  await assert.rejects(layer.created!(box), (e: Ds9Error) =>
    e.step === "t3" && e.message === "could not mint a pairing code in ds9-a. Is T3 running there?" && !e.message.includes("leaked"));
  assert.equal(runner.calls.some(c => c.argv[2] === "link"), false);
});

test("a failed list fails the create, and links nothing", async () => {
  const { runner, layer } = setup([[["curl"], { stdout: "200" }], [["tailscale"], SUFFIX], [[CLI, "environment", "list"], { code: 1, stderr: "list broke" }]]);
  respond();
  await assert.rejects(layer.created!(box), (e: Ds9Error) => e.step === "t3" && /list broke/.test(e.message));
  assert.equal(runner.calls.some(c => c.argv[2] === "link"), false);
});

test("created adds no project when the workspace is not a checkout", async () => {
  const { layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond({ isRepo: no() });
  assert.deepEqual(await layer.created!(box), []);
  assert.equal(argvs().some(a => kind(a) === "add"), false);
});

test("created does not add the project twice", async () => {
  withProject();
  const { layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond();
  assert.deepEqual(await layer.created!(box), []);
  assert.equal(argvs().some(a => a[1] === "project"), false);
});

test("created fails when the project id can't be read", async () => {
  const { layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond({ origin: ok("https://github.com/o/r\n"), add: ok("something else\n") });
  await assert.rejects(layer.created!(box), (e: Ds9Error) => e.step === "t3" && e.message === "could not read the project id from t3 project add");
  assert.equal(argvs().some(a => kind(a) === "saveProject"), false);
});

test("created refuses when the laptop has no T3 CLI", async () => {
  installed = false;
  const { runner, layer } = setup();
  await assert.rejects(layer.created!(box), (e: Ds9Error) =>
    e.step === "t3" && e.message === `no T3 CLI at ${CLI}. Install T3 Code, or set DS9_T3_CLI.`);
  assert.deepEqual(backend.calls, []);
  assert.deepEqual(runner.calls, []);
});

test("a failed serve fails the create at the t3 step", async () => {
  const { layer } = setup([[[CLI, "environment", "list"], json([])]]);
  respond({ serve: no("serve refused") });
  await assert.rejects(layer.created!(box), (e: Ds9Error) => e.step === "t3" && /serve refused/.test(e.message));
});

test("moved does nothing in a sandbox with no t3", async () => {
  const { runner, layer } = setup();
  backend.execAnswers = [no()];
  assert.deepEqual(await layer.moved!(box), []);
  assert.deepEqual(argvs(), [["sh", "-c", "command -v t3"]]);
  assert.deepEqual(runner.calls, []);
  assert.deepEqual(starts, []);
});

test("moved messages only fresh, unarchived threads", async () => {
  withProject();
  const { runner, layer } = setup([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);
  const threads = [
    thread({ threadId: "t-fresh", updatedAt: "2026-11-30T10:00:00.000Z" }),
    thread({ threadId: "t-archived", updatedAt: "2026-11-30T10:00:00.000Z", archived: true }),
    thread({ threadId: "t-stale", updatedAt: "2026-11-28T10:00:00.000Z" }),
    thread({ threadId: "t-recent", updatedAt: "2026-11-29T13:00:00Z", status: "idle" }),
  ];
  backend.execAnswers = [ok(), ok(), ok(JSON.stringify(threads)), ok(), ok()];
  assert.deepEqual(await layer.moved!(box), []);
  assert.deepEqual(runner.calls.map(c => c.argv[0]), ["tailscale", "curl"]);
  assert.deepEqual(argvs(), [
    ["sh", "-c", "command -v t3"], ANSWERS, THREADS,
    ["t3", "thread", "send", "t-fresh", "-"], ["t3", "thread", "send", "t-recent", "-"],
  ]);
  for (const c of execs().slice(3)) assert.equal((c[3] as ExecOptions).input, resumeMessage("local"));
  assert.equal(resumeMessage("local"), "This sandbox just moved to the laptop. Running processes were stopped; restart anything you need (dev servers, watchers) and carry on where you left off.");
  assert.equal(resumeMessage("cloud"), "This sandbox just moved to the cloud. Running processes were stopped; restart anything you need (dev servers, watchers) and carry on where you left off.");
});

test("moved serves T3 on http 80 when only the old https route is saved, then waits for the http URL", async () => {
  backend.files.set(ROUTES, new TextEncoder().encode("3773\n"));
  const { runner, layer } = setup([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);
  backend.execAnswers = [ok(), ok(), ok(), SELF];
  assert.deepEqual(await layer.moved!(box), []);
  assert.deepEqual(argvs().slice(0, 4), [["sh", "-c", "command -v t3"], ANSWERS, ["tailscale", "serve", "--bg", "--tcp=80", "tcp://127.0.0.1:3773"], ["tailscale", "status", "--json"]]);
  assert.equal(new TextDecoder().decode(backend.files.get(ROUTES)), "https 443 3773\nhttp 80 3773\n");
  assert.deepEqual(runner.calls.map(c => c.argv), [["tailscale", "status", "--json"], CURL]);
});

test("moved with no project sends nothing", async () => {
  const { layer } = setup([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);
  backend.execAnswers = [ok(), ok()];
  assert.deepEqual(await layer.moved!(box), []);
  assert.equal(argvs().some(a => a[1] === "thread"), false);
});

test("moved turns every failure into a warning", async () => {
  withProject();
  let { layer } = setup([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]);
  backend.execAnswers = [ok(), ok(), no("list broke")];
  const listed = await layer.moved!(box);
  assert.equal(listed.length, 1);
  assert.match(listed[0]!, /ds9-a/);
  assert.match(listed[0]!, /list broke/);

  ({ layer } = setup([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]));
  const fresh = [thread({ threadId: "t1", updatedAt: "2026-11-30T11:00:00Z" }), thread({ threadId: "t2", updatedAt: "2026-11-30T11:00:00Z" })];
  backend.execAnswers = [ok(), ok(), ok(JSON.stringify(fresh)), new Error("send broke"), ok()];
  const sent = await layer.moved!(box);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /t1/);
  assert.match(sent[0]!, /send broke/);

  ({ layer } = setup([[["tailscale"], { code: 1 }]]));
  backend.execAnswers = [ok(), ok()];
  const lost = await layer.moved!(box);
  assert.equal(lost.length, 1);
  assert.match(lost[0]!, /ds9-a/);

  ({ layer } = setup());
  backend.execAnswers = [new Error("exec broke")];
  assert.equal((await layer.moved!(box)).length, 1);
});

test("removed unlinks every environment at the sandbox's host, http or https, and no other", async () => {
  const list = [env("a1", `${URL_A}/`, "2026-12-01T00:00:00Z"), env("b1", "https://ds9-b.tail1.ts.net", "2026-12-01T00:00:00Z"), env("a2", OLD_A, "2026-12-02T00:00:00Z"),
    env("ab", "http://ds9-ab.tail1.ts.net", "2026-12-02T00:00:00Z")];
  const { runner, layer } = setup([[["tailscale"], SUFFIX], [[CLI, "environment", "list"], json(list)]]);
  assert.deepEqual(await layer.removed!(info, false), []);
  assert.deepEqual(runner.calls.map(c => c.argv), [
    ["tailscale", "status", "--json"], [CLI, "environment", "list", "--json"],
    [CLI, "environment", "unlink", "a1"], [CLI, "environment", "unlink", "a2"],
  ]);
  assert.deepEqual(backend.calls, []);
});

test("removed does nothing with a twin, or with no T3 CLI", async () => {
  const { runner, layer } = setup();
  assert.deepEqual(await layer.removed!(info, true), []);
  installed = false;
  assert.deepEqual(await layer.removed!(info, false), []);
  assert.deepEqual(runner.calls, []);
});

test("a failed unlink is a warning with the command to run", async () => {
  const list = [env("a1", URL_A, "2026-12-01T00:00:00Z"), env("a2", URL_A, "2026-12-01T00:00:00Z")];
  let { layer } = setup([[["tailscale"], SUFFIX], [[CLI, "environment", "list"], json(list)], [[CLI, "environment", "unlink", "a1"], { code: 1, stderr: "busy" }]]);
  assert.deepEqual(await layer.removed!(info, false), [
    `couldn't unlink ds9-a from T3 (t3 environment unlink exited 1: busy). Unlink it: ${CLI} environment unlink a1`,
  ]);
});

// The list may fail or time out (a list that never prints is stopped after a bound). The sandbox may still have a link,
// and a stale link slows every later list, so a failed list is a warning with the steps to unlink by hand.
test("a list that fails or times out in removed is a warning with the steps to unlink", async () => {
  const steps = `If it has a link, find its id with ${CLI} environment list, then unlink it: ${CLI} environment unlink <id>`;
  let { runner, layer } = setup([[["tailscale"], SUFFIX], [[CLI, "environment", "list"], { code: 2, stderr: "down" }]]);
  assert.deepEqual(await layer.removed!(info, false), [`couldn't check T3 for a link to ds9-a (t3 environment list exited 2: down). ${steps}`]);
  assert.equal(runner.calls.some(c => c.argv[2] === "unlink"), false);
  ({ layer } = setup([[["tailscale"], SUFFIX], [[CLI, "environment", "list"], { code: 124, stderr: "timed out after 30s" }]]));
  assert.deepEqual(await layer.removed!(info, false), [`couldn't check T3 for a link to ds9-a (t3 environment list exited 124: timed out after 30s). ${steps}`]);
});

test("removed without the tailnet URL unlinks only an environment of the sandbox's name", async () => {
  const NO_TAILSCALE: [string[], Partial<RunResult>] = [["tailscale"], { code: 1, stderr: "not logged in" }];
  // No environment of this name: nothing to say.
  let { runner, layer } = setup([NO_TAILSCALE, [[CLI, "environment", "list"], json([env("b1", "https://ds9-b.tail1.ts.net", "2026-12-01T00:00:00Z"), env("x", "https://ds9-ab.tail1.ts.net", "2026-12-01T00:00:00Z")])]]);
  assert.deepEqual(await layer.removed!(info, false), []);
  assert.equal(runner.calls.some(c => c.argv[2] === "unlink"), false);
  // One whose host starts with the name and a dot is unlinked by its id.
  ({ runner, layer } = setup([NO_TAILSCALE, [[CLI, "environment", "list"], json([env("a1", "https://ds9-a.tail9.ts.net/", "2026-12-01T00:00:00Z"), env("b1", "https://ds9-b.tail1.ts.net", "2026-12-01T00:00:00Z")])]]));
  assert.deepEqual(await layer.removed!(info, false), []);
  assert.deepEqual(runner.calls.filter(c => c.argv[2] === "unlink").map(c => c.argv), [[CLI, "environment", "unlink", "a1"]]);
  // A failed unlink names the environment.
  ({ layer } = setup([NO_TAILSCALE, [[CLI, "environment", "list"], json([env("a1", "https://ds9-a.tail9.ts.net", "2026-12-01T00:00:00Z")])], [[CLI, "environment", "unlink", "a1"], { code: 1, stderr: "busy" }]]));
  assert.deepEqual(await layer.removed!(info, false), [
    `couldn't unlink ds9-a from T3 (t3 environment unlink exited 1: busy). Unlink it: ${CLI} environment unlink a1`,
  ]);
  // A listing that fails too: a warning.
  ({ layer } = setup([NO_TAILSCALE, [[CLI, "environment", "list"], { code: 2, stderr: "down" }]]));
  assert.match((await layer.removed!(info, false)).join("|"), /^couldn't check T3 for a link to ds9-a \(t3 environment list exited 2: down\)\. /);
});

test("activity reads running and last from the threads", async () => {
  withProject();
  const { layer } = setup();
  const threads = [
    thread({ status: "idle", updatedAt: "2026-11-29T10:00:00Z" }),
    thread({ status: "running", updatedAt: "2026-11-30T09:00:00.000Z" }),
    thread({ status: "idle", updatedAt: "2026-11-28T10:00:00Z" }),
  ];
  backend.execAnswers = [ok(), ok(JSON.stringify(threads))];
  assert.deepEqual(await layer.activity!(box), { running: true, last: "2026-11-30T09:00:00.000Z" });
  assert.deepEqual(argvs()[1], THREADS);
  assert.equal((execs()[1]![3] as ExecOptions).timeoutMs, 30_000);

  backend.execAnswers = [ok(), ok(JSON.stringify([thread({ status: "idle", updatedAt: "2026-11-29T10:00:00Z" })]))];
  assert.deepEqual(await layer.activity!(box), { running: false, last: "2026-11-29T10:00:00Z" });
  backend.execAnswers = [ok(), ok("[]")];
  assert.deepEqual(await layer.activity!(box), { running: false });
  backend.execAnswers = [ok(), no("broke")];
  await assert.rejects(layer.activity!(box), /broke/);
});

test("started and moved start the T3 server when the port does not answer, and not when it does", async () => {
  const want = [["/usr/local/bin/ds9-t3-serve"], { label: "ds9 service: t3", cwd: "/", env: { T3CODE_TELEMETRY_ENABLED: "false" } }];
  let { layer } = setup();
  backend.execAnswers = [ok(), no()];
  assert.deepEqual(await layer.started!(box), []);
  assert.deepEqual(starts, [want]);
  assert.deepEqual(argvs(), [["sh", "-c", "command -v t3"], ANSWERS]);

  starts.length = 0;
  backend.execAnswers = [ok(), ok()];
  assert.deepEqual(await layer.started!(box), []);
  assert.deepEqual(starts, []);

  backend.execAnswers = [no()];
  assert.deepEqual(await layer.started!(box), []);
  assert.deepEqual(starts, []);

  ({ layer } = setup([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]));
  backend.execAnswers = [ok(), no()];
  assert.deepEqual(await layer.moved!(box), []);
  assert.deepEqual(starts, [want]);

  starts.length = 0;
  ({ layer } = setup([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]));
  backend.execAnswers = [ok(), ok()];
  assert.deepEqual(await layer.moved!(box), []);
  assert.deepEqual(starts, []);
});

test("a server that won't start is a warning", async () => {
  const { layer } = setup();
  box.start = (async () => { throw new Error("no runs"); }) as unknown as Box["start"];
  backend.execAnswers = [ok(), no()];
  const [w] = await layer.started!(box);
  assert.match(w!, /ds9-a/);
  assert.match(w!, /no runs/);
});

test("activity is undefined with no t3 or no project", async () => {
  const { layer } = setup();
  backend.execAnswers = [no()];
  assert.equal(await layer.activity!(box), undefined);
  backend.execAnswers = [ok()];
  assert.equal(await layer.activity!(box), undefined);
  backend.files.set(T3_FILE, new TextEncoder().encode("{}"));
  backend.execAnswers = [ok()];
  assert.equal(await layer.activity!(box), undefined);
  assert.equal(argvs().some(a => a[1] === "thread"), false);
});

const upkeepRunner = (expiresAt: string, relink: boolean): [string[], Partial<RunResult>][] => [
  [["tailscale"], SUFFIX], [[CLI, "environment", "list"], json([env("e1", URL_A, expiresAt), env("x", "https://other", "2026-11-01T00:00:00Z")])],
  ...(relink ? LINK : []),
];

test("upkeep renews a link within 7 days and one that expired", async () => {
  assert.equal(RENEW_WITHIN_DAYS, 7);
  let { runner, layer } = setup(upkeepRunner("2026-12-05T13:00:00Z", true));
  backend.execAnswers = [ok(), MINTED];
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false }), ["renewed the T3 link of ds9-a (it expires in 5d)"]);
  assert.equal(runner.calls.filter(c => c.argv[2] === "link").length, 1);

  ({ runner, layer } = setup(upkeepRunner("2026-11-28T11:00:00Z", true)));
  backend.execAnswers = [ok(), MINTED];
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false }), ["renewed the T3 link of ds9-a (it expired 2d ago)"]);
  assert.equal(runner.calls.filter(c => c.argv[2] === "link").length, 1);

  ({ runner, layer } = setup(upkeepRunner("2026-11-30T07:00:00Z", true)));
  backend.execAnswers = [ok(), MINTED];
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false }), ["renewed the T3 link of ds9-a (it expired 5h ago)"]);
});

test("upkeep renews an https link over http: the old link is unlinked once the http URL answers, then linked again", async () => {
  const before = json([env("old", OLD_A, "2026-12-05T13:00:00Z"), env("x", "https://other", "2026-11-01T00:00:00Z")]);
  const { runner, layer } = setup([
    [["tailscale"], SUFFIX], [[CLI, "environment", "list"], before],
    [["tailscale"], SUFFIX], [[CLI, "environment", "list"], before], [["curl"], { stdout: "200" }], [[CLI, "environment", "unlink", "old"], {}],
    [[CLI, "environment", "link"], {}], [[CLI, "environment", "list"], json([env("old", URL_A, "2027-01-01T00:00:00Z")])],
  ]);
  backend.execAnswers = [ok(), MINTED];
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false }), [
    "renewed the T3 link of ds9-a (it expires in 5d)", `unlinked the old T3 link of ds9-a at ${OLD_A}`,
  ]);
  const order = runner.calls.map(c => c.argv[0] === CLI ? c.argv[2] : c.argv[0]);
  assert.deepEqual(order, ["list", "tailscale", "tailscale", "list", "curl", "unlink", "link", "list"]);
  assert.equal(runner.calls.find(c => c.argv[2] === "link")!.argv.includes(URL_A), true);
});

test("upkeep unlinks nothing when the link already has the http URL", async () => {
  const both = json([{ environmentId: "e1", urls: [URL_A, OLD_A], expiresAt: "2026-12-05T13:00:00Z" }]);
  let { runner, layer } = setup([
    [["tailscale"], SUFFIX], [[CLI, "environment", "list"], both],
    [["tailscale"], SUFFIX], [[CLI, "environment", "list"], both], [[CLI, "environment", "link"], {}], [[CLI, "environment", "list"], both],
  ]);
  backend.execAnswers = [ok(), MINTED];
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false }), ["renewed the T3 link of ds9-a (it expires in 5d)"]);
  assert.equal(runner.calls.some(c => c.argv[2] === "unlink" || c.argv[0] === "curl"), false);

  ({ runner, layer } = setup(upkeepRunner("2026-12-05T13:00:00Z", true)));
  backend.execAnswers = [ok(), MINTED];
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false }), ["renewed the T3 link of ds9-a (it expires in 5d)"]);
  assert.equal(runner.calls.some(c => c.argv[2] === "unlink"), false);
});

test("an old link that can't be unlinked fails the upkeep with the command to run", async () => {
  const before = json([env("old", OLD_A, "2026-12-05T13:00:00Z")]);
  const { runner, layer } = setup([
    [["tailscale"], SUFFIX], [[CLI, "environment", "list"], before],
    [["tailscale"], SUFFIX], [[CLI, "environment", "list"], before], [["curl"], { stdout: "200" }],
    [[CLI, "environment", "unlink", "old"], { code: 1, stderr: "busy" }],
  ]);
  backend.execAnswers = [ok()];
  await assert.rejects(layer.upkeep!(box, { now: NOW, dryRun: false }), (e: Ds9Error) =>
    e.message === `couldn't unlink the old link of ds9-a at ${OLD_A} (t3 environment unlink exited 1: busy), so it can't be linked over http. Unlink it: ${CLI} environment unlink old`);
  assert.equal(runner.calls.some(c => c.argv[2] === "link"), false);
});

test("upkeep says hours when less than a day is left", async () => {
  const { layer } = setup(upkeepRunner("2026-12-01T08:00:00Z", true));
  backend.execAnswers = [ok(), MINTED];
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false }), ["renewed the T3 link of ds9-a (it expires in 20h)"]);
});

test("upkeep leaves a link with 8 days left, and a sandbox with no link", async () => {
  let { runner, layer } = setup(upkeepRunner("2026-12-08T12:00:00Z", false));
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false }), []);
  assert.equal(runner.calls.some(c => c.argv[2] === "link"), false);

  ({ runner, layer } = setup([[["tailscale"], SUFFIX], [[CLI, "environment", "list"], json([env("x", "https://other", "2026-11-01T00:00:00Z")])]]));
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false }), []);
  assert.equal(runner.calls.some(c => c.argv[2] === "link"), false);

  installed = false;
  backend.calls = [];
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false }), []);
  assert.deepEqual(backend.calls, []);
});

// An exec could count as use and keep a laptop sandbox from ever going idle, so a sandbox with no link sees none.
test("upkeep is quiet when the laptop can't say whether a link exists", async () => {
  // Tailscale is logged out or missing: every running sandbox would warn each hour otherwise.
  let { layer } = setup([[["tailscale"], { code: 1, stderr: "not logged in" }]]);
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false }), []);
  assert.equal(execs().length, 0);
  // The T3 CLI can't list its environments.
  ({ layer } = setup([[["tailscale"], SUFFIX], [[CLI, "environment", "list"], { code: 1, stderr: "broken" }]]));
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false }), []);
  assert.equal(execs().length, 0);
});

test("upkeep runs no command in a sandbox that has no link", async () => {
  const { layer } = setup([[["tailscale"], SUFFIX], [[CLI, "environment", "list"], json([env("x", "https://other", "2026-11-01T00:00:00Z")])]]);
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false }), []);
  assert.deepEqual(execs(), []);
  // With 8 days left there is nothing to renew, and nothing is run either.
  const later = setup(upkeepRunner("2026-12-08T12:00:00Z", false));
  assert.deepEqual(await later.layer.upkeep!(box, { now: NOW, dryRun: true }), []);
  assert.deepEqual(execs(), []);
});

test("a dry-run upkeep links nothing and says would renew", async () => {
  const { runner, layer } = setup(upkeepRunner("2026-12-02T12:00:00Z", false));
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: true }), ["would renew the T3 link of ds9-a (it expires in 2d)"]);
  assert.equal(runner.calls.some(c => c.argv[2] === "link"), false);
  assert.equal(argvs().some(a => a[0] === "t3"), false);
});

test("the layer needs tailnet and brings the base and T3 kits", () => {
  const { layer } = setup();
  assert.deepEqual(layer.needs, ["tailnet"]);
  assert.deepEqual(layer.kits, ["/k/base", "/k/t3"]);
});

test("createDs9 registers the t3 layer after tailnet, and refuses it without tailnet", () => {
  const runner = new FakeRunner();
  const tailnet = { credentials: async () => undefined };
  const ds9 = createDs9({ runner: runner.run, tailnet, t3: { cli: CLI } });
  assert.deepEqual(Object.keys(ds9.layers), ["tailnet", "t3"]);
  const kits = ds9.layers["t3"]!.kits!;
  assert.equal(kits.length, 2);
  assert.match(kits[0]!, /\/kits\/base$/);
  assert.match(kits[1]!, /\/kits\/t3$/);
  assert.deepEqual(Object.keys(createDs9({ runner: runner.run, tailnet }).layers), ["tailnet"]);
  assert.throws(() => createDs9({ runner: runner.run, t3: { cli: CLI } }),
    (e: Ds9Error) => e instanceof Ds9Error && e.message === "the t3 layer needs tailnet credentials");
  assert.deepEqual(runner.calls, []);
});

const toCloud = () => {
  box = new Box({ ...info, where: "cloud" }, backend, undefined);
  box.start = (async (argv: string[], opts?: unknown) => { starts.push([argv, opts]); return {}; }) as unknown as Box["start"];
};

// A new cloud sandbox is made from an image: it has no kit files and starts no kit command, so nothing runs yet. begin
// writes T3's settings through the file API, then starts the server with no check, right after the sandbox runs.
test("begin in the cloud writes the settings through the file API, then starts the server with no check", async () => {
  toCloud();
  const { runner, layer } = setup();
  let writtenFirst = false;
  box.start = (async (argv: string[], opts?: unknown) => {
    writtenFirst = backend.calls.some(c => c[0] === "writeFile");
    starts.push([argv, opts]); return {};
  }) as unknown as Box["start"];
  assert.deepEqual(await layer.begin!(box), []);
  const writes = backend.calls.filter(c => c[0] === "writeFile");
  assert.deepEqual(writes.map(c => c[2]), [T3_SETTINGS_FILE]);
  assert.equal(new TextDecoder().decode(writes[0]![3] as Uint8Array), T3_SETTINGS);
  assert.ok(writtenFirst);
  assert.deepEqual(starts, [[["/usr/local/bin/ds9-t3-serve"], { label: "ds9 service: t3", cwd: "/", env: { T3CODE_TELEMETRY_ENABLED: "false" } }]]);
  assert.deepEqual(execs(), []);
  assert.deepEqual(runner.calls, []);
});

test("begin on the laptop does nothing: the kit writes the settings and starts the server", async () => {
  const { layer } = setup();
  assert.deepEqual(await layer.begin!(box), []);
  assert.deepEqual(backend.calls, []);
  assert.deepEqual(starts, []);
});

test("begin refuses when the laptop has no T3 CLI, and does nothing in the sandbox", async () => {
  toCloud();
  installed = false;
  const { layer } = setup();
  await assert.rejects(layer.begin!(box), (e: Ds9Error) => e.step === "t3" && e.message === `no T3 CLI at ${CLI}. Install T3 Code, or set DS9_T3_CLI.`);
  assert.deepEqual(backend.calls, []);
  assert.deepEqual(starts, []);
});

test("a failed settings write in the cloud is a t3 error, and starts no server", async () => {
  toCloud();
  const { layer } = setup();
  backend.fail.writeFile = new Error("read-only");
  await assert.rejects(layer.begin!(box), (e: Ds9Error) => e.step === "t3" && e.message === `could not write ${T3_SETTINGS_FILE} in ds9-a: read-only`);
  assert.deepEqual(starts, []);
});

test("created in the cloud writes no settings and starts no server: it waits for the server begin started", async () => {
  toCloud();
  const { layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond({ answers: [no(), ok()] });
  assert.deepEqual(await layer.created!(box), []);
  assert.equal(backend.calls.some(c => c[0] === "writeFile" && c[2] === T3_SETTINGS_FILE), false);
  assert.equal(argvs().some(a => kind(a) === "settings"), false);
  assert.deepEqual(starts, []);
  assert.equal(argvs().filter(a => kind(a) === "answers").length, 2);
  assert.ok(order.lastIndexOf("box answers") < at("box mint"));
});

test("created on the laptop writes no settings and starts no server", async () => {
  const { layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond();
  await layer.created!(box);
  assert.equal(argvs().some(a => kind(a) === "settings"), false);
  // The port is asked once, before the mint, and nothing is started.
  assert.equal(argvs().filter(a => kind(a) === "answers").length, 1);
  assert.deepEqual(starts, []);
});

test("the T3 layer names its kits' hosts", () => {
  assert.deepEqual(setup().layer.hosts, T3_HOSTS);
});

// ---- the Claude sign-in of T3 threads: sbx's, as for agent runs (src/signin.ts). The T3 server holds no token, and DS9
// never gives it one or restarts it for one. On the laptop a create, start or move warns when sbx has no sign-in.

const NO_LAPTOP = "T3 threads in ds9-a can't sign in to Claude: no Claude sign-in: sbx has none on this laptop. Run: ds9 login claude";
const noTokenAnywhere = (runner: FakeRunner) => {
  const all = JSON.stringify([backend.calls, starts, runner.calls]);
  assert.equal(/CLAUDE_CODE_OAUTH_TOKEN|sk-ant-/.test(all), false, all);
};

test("a laptop create with sbx's Claude sign-in checks it, starts no server of its own, and doesn't warn", async () => {
  const { runner, layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond();
  assert.deepEqual(await layer.created!(box), []);
  assert.equal(sbxAsked, 1);
  assert.deepEqual(starts, []);
  noTokenAnywhere(runner);
});

test("a laptop create with no sbx sign-in goes on, and warns with the command to sign in", async () => {
  sbxSays = { stdout: "" };
  const { runner, layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond();
  assert.deepEqual(await layer.created!(box), [NO_LAPTOP]);
  // The create went on to the link.
  assert.ok(argvs().some(a => a[0] === "t3" && a[1] === "pair"));
  assert.deepEqual(starts, []);
  noTokenAnywhere(runner);
});

test("a laptop create where sbx's sign-ins can't be listed warns with sbx's words, and offers no token", async () => {
  sbxSays = { code: 1, stderr: "daemon not running\n" };
  const { layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond();
  const [w, ...more] = await layer.created!(box);
  assert.deepEqual(more, []);
  assert.equal(w, "T3 threads in ds9-a can't sign in to Claude: DS9 couldn't check sbx for a Claude sign-in on this laptop: daemon not running");
  assert.doesNotMatch(w!, /token/i);
});

test("a laptop create of a Codex sandbox checks sbx's Codex sign-in, and the warning names Codex", async () => {
  sbxSays = { stdout: "" };
  const { runner, layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond();
  const codex = new Box({ ...box.info, agent: "codex" }, backend, undefined);
  assert.deepEqual(await layer.created!(codex), ["T3 threads in ds9-a can't sign in to Codex: no Codex sign-in: sbx has none on this laptop. Run: ds9 login codex"]);
  assert.ok(runner.calls.some(c => c.argv.join(" ") === "sbx secret ls --service openai -q"));
});

test("started and moved on the laptop keep the server running and warn when sbx has no sign-in", async () => {
  let { runner, layer } = setup();
  backend.execAnswers = [ok(), ok()];
  assert.deepEqual(await layer.started!(box), []);
  assert.deepEqual(starts, []);
  noTokenAnywhere(runner);

  sbxSays = { stdout: "" };
  backend.calls.length = 0;
  ({ runner, layer } = setup());
  backend.execAnswers = [ok(), ok()];
  assert.deepEqual(await layer.started!(box), [NO_LAPTOP]);

  backend.calls.length = 0;
  ({ runner, layer } = setup([[["tailscale"], SUFFIX], [["curl"], { stdout: "200" }]]));
  backend.execAnswers = [ok(), ok()];
  assert.deepEqual(await layer.moved!(box), [NO_LAPTOP]);
  noTokenAnywhere(runner);
});

test("in the cloud the T3 layer doesn't check the laptop's sign-in, and asks a create for no secret", async () => {
  toCloud();
  sbxSays = { stdout: "" };
  let { runner, layer } = setup([[["curl"], { stdout: "200" }], ...LINK]);
  respond({ answers: [no(), ok()] });
  await layer.created!(box);
  ({ runner, layer } = setup());
  backend.execBy = undefined;
  backend.execAnswers = [ok(), ok()];
  await layer.started!(box);
  assert.equal(sbxAsked, 0);
  assert.equal(layer.secrets, undefined);
  noTokenAnywhere(runner);
});

test("upkeep only renews links: it checks no sign-in and runs nothing in the sandbox", async () => {
  sbxSays = { stdout: "" };
  const { runner, layer } = setup([[["tailscale"], SUFFIX], [[CLI, "environment", "list"], json([env("e1", URL_A, "2026-12-20T00:00:00Z")])]]);
  const all: string[] = [];
  assert.deepEqual(await layer.upkeep!(box, { now: NOW, dryRun: false, warn: s => { all.push(s); } }), []);
  assert.deepEqual(all, []);
  assert.deepEqual(execs(), []);
  assert.equal(sbxAsked, 0);
  assert.equal(runner.calls.some(c => c.argv[0] === "ps"), false);
});
