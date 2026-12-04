import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { makeDs9 } from "../src/core.ts";
import { timed } from "../src/timing.ts";
import { Box } from "../src/box.ts";
import { ensureService, serve } from "../src/tailnet/layer.ts";
import { link } from "../src/t3/link.ts";
import type { T3, T3Environment } from "../src/t3/t3.ts";
import type { BoxInfo, ExecResult } from "../src/types.ts";
import { FakeBackend, FakeRunner } from "./fakes.ts";

// What the call writes to stderr, with DS9_TIMING set to `value` (undefined: unset) while it runs.
async function stderrOf(t: TestContext, value: string | undefined, fn: () => Promise<unknown>): Promise<string> {
  const before = process.env.DS9_TIMING;
  if (value === undefined) delete process.env.DS9_TIMING; else process.env.DS9_TIMING = value;
  let text = "";
  const write = t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { text += String(chunk); return true; });
  try { await fn(); } finally {
    write.mock.restore();
    if (before === undefined) delete process.env.DS9_TIMING; else process.env.DS9_TIMING = before;
  }
  return text;
}

const lines = (text: string): string[] => text.split("\n").filter(l => l !== "");

test("a create writes no timing without DS9_TIMING", async t => {
  const ds9 = makeDs9({ local: new FakeBackend("local") });
  assert.equal(await stderrOf(t, undefined, () => ds9.create({ agent: "claude", where: "local", name: "ds9-a" })), "");
});

test("a create writes no timing when DS9_TIMING is not 1", async t => {
  const ds9 = makeDs9({ local: new FakeBackend("local") });
  assert.equal(await stderrOf(t, "0", () => ds9.create({ agent: "claude", where: "local", name: "ds9-a" })), "");
});

test("with DS9_TIMING=1 a create writes one line per step, the whole create last", async t => {
  const ds9 = makeDs9({ local: new FakeBackend("local"), layers: { extra: { created: async () => [] } } });
  const text = await stderrOf(t, "1", () => ds9.create({ agent: "claude", where: "local", name: "ds9-a", layers: ["extra"], git: { email: "a@b.c" } }));
  const got = lines(text);
  for (const l of got) assert.match(l, /^ds9 timing: .+ \d+ms$/);
  assert.deepEqual(got.map(l => l.replace(/^ds9 timing: /, "").replace(/ \d+ms$/, "")),
    ["list local", "backend create", "create mkdir -p", "identity", "workspace", "extra layer", "create"]);
});

test("a timed step that fails still writes its line, and rethrows", async t => {
  const text = await stderrOf(t, "1", () => assert.rejects(timed("boom", async () => { throw new Error("no"); }), /no/));
  assert.match(text, /^ds9 timing: boom \d+ms\n$/);
});

// The finer marks inside serve, a service's start, and the T3 link, for telling their parts apart.
const steps = (text: string): string[] => lines(text).map(l => { assert.match(l, /^ds9 timing: .+ \d+ms$/); return l.replace(/^ds9 timing: /, "").replace(/ \d+ms$/, ""); });
const okExec = (stdout = ""): ExecResult => ({ exitCode: 0, stdout, stderr: "" });
const ROUTES_FILE = "/home/agent/.ds9/tailnet-serve";

function boxWith(routes: string): { backend: FakeBackend; box: Box } {
  const backend = new FakeBackend("local");
  const info: BoxInfo = { name: "ds9-a", where: "local", id: "ds9-a", status: "running" };
  backend.boxes = [info];
  backend.files.set(ROUTES_FILE, new TextEncoder().encode(routes));
  return { backend, box: new Box(info, backend, undefined) };
}

test("with DS9_TIMING=1 serve writes a line for each of its parts", async t => {
  const { backend, box } = boxWith("");
  backend.execAnswers = [okExec(), okExec('{"Self":{"DNSName":"ds9-a.tailxxxxxx.ts.net."}}')];
  let url: string | undefined;
  const text = await stderrOf(t, "1", async () => { url = await serve(box, 3773, { scheme: "http", listen: 80 }); });
  assert.deepEqual(steps(text), ["serve read routes", "serve call", "serve save routes", "serve status"]);
  assert.equal(url, "http://ds9-a.tailxxxxxx.ts.net");
});

test("with DS9_TIMING=1 a service writes its check, and its start only when it starts one", async t => {
  const { backend, box } = boxWith("");
  let started: boolean | undefined;
  backend.execAnswers = [okExec()];
  const already = await stderrOf(t, "1", async () => { started = await ensureService(box, "t3", ["serve"], ["pgrep", "x"]); });
  assert.deepEqual(steps(already), ["t3 check running"]);
  assert.equal(started, false);
  // The check fails; then the run's folder, and its state once spawned.
  backend.execAnswers = [{ exitCode: 1, stdout: "", stderr: "" }, okExec(), okExec("running\n")];
  const text = await stderrOf(t, "1", async () => { started = await ensureService(box, "t3", ["serve"], ["pgrep", "x"]); });
  assert.deepEqual(steps(text), ["t3 check running", "t3 start run"]);
  assert.equal(started, true);
});

// A sandbox whose T3 route is saved, a laptop on the tailnet, and a T3 that links it as e1.
function linkable(): { box: Box; deps: Parameters<typeof link>[0] } {
  const { backend, box } = boxWith("http 80 3773\n");
  backend.execAnswers = [okExec(), okExec("Token: tok123\n")];
  const runner = new FakeRunner([[["tailscale"], { stdout: JSON.stringify({ MagicDNSSuffix: "tailxxxxxx.ts.net", Self: { DNSName: "lap.tailxxxxxx.ts.net." } }) }]]);
  const env: T3Environment = { environmentId: "e1", urls: ["http://ds9-a.tailxxxxxx.ts.net"], expiresAt: "2027-01-01T00:00:00Z" };
  const t3 = { cli: "/h/.t3/bin/t3", environments: async () => [env], link: async () => {}, unlink: async () => {} } as unknown as T3;
  return { box, deps: { t3, runner: runner.run } };
}

test("with DS9_TIMING=1 the T3 link writes a line for each of its parts, in order", async t => {
  const { box, deps } = linkable();
  const text = await stderrOf(t, "1", () => link(deps, box));
  assert.deepEqual(steps(text), ["link ready", "link laptop url", "link routes", "link list", "link mint code", "link call", "link list after"]);
});

test("serve and the T3 link write nothing without DS9_TIMING", async t => {
  const { backend, box } = boxWith("");
  backend.execAnswers = [okExec(), okExec('{"Self":{"DNSName":"ds9-a.tailxxxxxx.ts.net."}}')];
  assert.equal(await stderrOf(t, undefined, () => serve(box, 3773, { scheme: "http", listen: 80 })), "");
  const linked = linkable();
  assert.equal(await stderrOf(t, undefined, () => link(linked.deps, linked.box)), "");
});
