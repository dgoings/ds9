import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { mkdir, readFile, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activity, getProc, isService, listProcs, newRunId, SERVICE, startProc, type Proc, type Target } from "../src/runs.ts";
import { spawnDetached, spawnRunner } from "../src/proc.ts";
import { Ds9Error } from "../src/errors.ts";

let root: string;
let t: Target;
const started: Proc[] = [];

// A Target over this machine's sh: the run folders live in a temp folder.
function hostTarget(): Target {
  return {
    name: "host", runs: join(root, "runs"),
    exec: (argv, opts) => spawnRunner(argv, opts?.input === undefined ? {} : { input: opts.input }).then(r => ({ exitCode: r.code, stdout: r.stdout, stderr: r.stderr })),
    spawn: (argv, opts) => spawnDetached(argv, opts?.env === undefined ? undefined : { env: opts.env }),
    write: (path, data) => writeFile(path, data),
  };
}
const text = (p: { data: Uint8Array }): string => new TextDecoder().decode(p.data);
const start = async (...a: Parameters<typeof startProc> extends [Target, ...infer R] ? R : never): Promise<Proc> => { const p = await startProc(t, ...a); started.push(p); return p; };
const kill = async (pid: number, sig: string): Promise<void> => { await spawnRunner(["kill", `-${sig}`, String(pid)]); };

before(() => { root = mkdtempSync(join(tmpdir(), "ds9-runs-")); t = hostTarget(); });
after(async () => {
  for (const p of started) { try { if ((await p.state()).state === "running") await p.signal("KILL"); } catch { /* already gone */ } }
  rmSync(root, { recursive: true, force: true });
});

test("a run records its output and its exit code", async () => {
  const p = await start(["sh", "-c", "echo out; echo err >&2; exit 3"], { label: "x" });
  assert.deepEqual(await p.wait({ pollMs: 20 }), { state: "exited", exitCode: 3 });
  assert.equal(text(await p.output()), "out\n"); assert.equal(text(await p.output({ stream: "stderr" })), "err\n");
  assert.deepEqual(Object.keys(p.info).sort(), ["argv", "cwd", "id", "kind", "label", "startedAt"]);
});
test("output is paged by byte offset", async () => {
  const p = await start(["sh", "-c", "printf abcdefghij"]); await p.wait({ pollMs: 20 });
  const a = await p.output({ maxBytes: 4 }); assert.equal(text(a), "abcd"); assert.deepEqual([a.next, a.end], [4, false]);
  const b = await p.output({ from: a.next, maxBytes: 100 }); assert.equal(text(b), "efghij"); assert.deepEqual([b.next, b.end], [10, true]);
  await assert.rejects(p.output({ maxBytes: 4_194_305 }), (e: Ds9Error) => e.step === "output");
});
test("a run with no output yet gives an empty page, not an error", async () => {
  const p = await start(["sleep", "5"]);
  const page = await p.output({ stream: "stderr" });
  assert.deepEqual([page.data.length, page.next, page.end], [0, 0, true]);
  await p.signal("KILL");
});
test("follow yields everything and ends when the run ends", async () => {
  const p = await start(["sh", "-c", "echo a; sleep 0.3; echo b"]);
  let all = ""; for await (const chunk of p.follow({ pollMs: 20 })) all += new TextDecoder().decode(chunk);
  assert.equal(all, "a\nb\n");
});
test("signal ends a running run, and its exit code is recorded", async () => {
  const p = await start(["sleep", "60"]); assert.deepEqual(await p.state(), { state: "running" });
  await p.signal("TERM"); assert.deepEqual(await p.wait({ pollMs: 20 }), { state: "exited", exitCode: 143 });
  await assert.rejects(p.signal("TERM"), (e: Ds9Error) => e.step === "signal");
});
test("wait rejects at its timeout and the run goes on", async () => {
  const p = await start(["sleep", "60"]);
  await assert.rejects(p.wait({ timeoutMs: 100, pollMs: 20 }), (e: Ds9Error) => e.step === "wait");
  assert.deepEqual(await p.state(), { state: "running" });
  await p.signal("KILL"); await p.wait({ pollMs: 20 });
});
test("a run whose process is gone reads as lost, and wait ends", async () => {
  const p = await start(["sleep", "60"]); const dir = `${t.runs}/${p.id}`;
  await kill(Number(await readFile(`${dir}/pid`, "utf8")), "KILL");
  // as if the sandbox stopped: the runner died too, so no exit file is written
  await p.wait({ pollMs: 20 }); await unlink(`${dir}/exit`).catch(() => {});
  assert.deepEqual(await p.wait({ pollMs: 20 }), { state: "lost" });
});
test("a run from before a restart reads as lost even when its process number is alive", async () => {
  const p = await start(["sleep", "60"]); const dir = `${t.runs}/${p.id}`; const real = await readFile(`${dir}/pid`, "utf8");
  try {
    await writeFile(`${dir}/boot`, "another-boot\n");
    await writeFile(`${dir}/pid`, String(process.pid));   // a live process that is not the run
    assert.deepEqual(await p.state(), { state: "lost" });
  } finally { await kill(Number(real), "KILL"); }
});
test("the environment reaches the command and is not written down", async () => {
  const p = await start(["sh", "-c", "echo $TOKEN"], { env: { TOKEN: "s3cret" } }); await p.wait({ pollMs: 20 });
  assert.equal(text(await p.output()), "s3cret\n"); assert.equal((await readFile(`${t.runs}/${p.id}/meta.json`, "utf8")).includes("s3cret"), false);
});
test("getProc finds a run by id, refuses an id that is not one, and listProcs is oldest first", async () => {
  const a = await start(["true"]); await new Promise(r => setTimeout(r, 1100)); const b = await start(["true"]);
  assert.deepEqual((await getProc(t, a.id)).info, a.info);
  await assert.rejects(getProc(t, "../etc"), (e: Ds9Error) => e.step === "process"); await assert.rejects(getProc(t, "20260101t000000z-zzzz"), /no run/);
  const ids = (await listProcs(t)).map(i => i.id);
  assert.ok(ids.indexOf(a.id) >= 0 && ids.indexOf(a.id) < ids.indexOf(b.id));
  assert.deepEqual(ids, [...ids].sort());
});
test("each start hands its target a label of its own, ds9-<run id>", async () => {
  const seen: { dir: string | undefined; label: string | undefined }[] = [];
  const own: Target = { ...hostTarget(), runs: join(root, "runs-label"), spawn: async (argv, o) => { seen.push({ dir: argv[4], label: o?.label }); } };
  for (let i = 0; i < 2; i++) await startProc(own, ["true"], { startWaitMs: 0 }).catch(() => undefined); // the fake never runs it: the start gives up, after the spawn
  assert.equal(seen.length, 2); assert.notEqual(seen[0]!.label, seen[1]!.label);
  for (const x of seen) assert.equal(x.label, `ds9-${x.dir!.split("/").pop()}`);
});
test("newRunId sorts by time", () => { assert.equal(newRunId(new Date("2026-11-27T15:30:00Z"), () => "ab12"), "20261127t153000z-ab12"); });

test("a start whose spawn fails leaves no run behind", async () => {
  const own: Target = { ...hostTarget(), runs: join(root, "runs-fail"), spawn: async () => { throw new Ds9Error("start", "no way"); } };
  await assert.rejects(startProc(own, ["true"]), (e: Ds9Error) => e.step === "start" && e.leftBehind.length === 0);
  assert.deepEqual(readdirSync(own.runs), []); assert.deepEqual(await listProcs(own), []);
});
test("a start that never begins is given up on and leaves no run behind", async () => {
  const own: Target = { ...hostTarget(), runs: join(root, "runs-idle"), spawn: async () => {} };
  await assert.rejects(startProc(own, ["true"], { startWaitMs: 300 }), (e: Ds9Error) =>
    e.step === "start" && e.message === "the process did not start in host" && e.leftBehind.length === 0);
  assert.deepEqual(readdirSync(own.runs), []);
});
test("a run that never got its pid reads as lost after a restart", async () => {
  const dir = `${t.runs}/20260101t000000z-hand`; mkdirSync(t.runs, { recursive: true }); await mkdir(dir, { recursive: true });
  await writeFile(`${dir}/meta.json`, JSON.stringify({ id: "20260101t000000z-hand", kind: "process", argv: ["x"], cwd: "/", startedAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(`${dir}/boot`, "another-boot\n");
  const p = await getProc(t, "20260101t000000z-hand");
  assert.deepEqual(await p.state(), { state: "lost" }); assert.deepEqual(await p.wait({ pollMs: 20 }), { state: "lost" });
});
test("activity says whether a run is running and when one last changed", async () => {
  const own: Target = { ...hostTarget(), runs: join(root, "runs-activity") };
  assert.deepEqual(await activity(own), { running: false });   // no runs folder at all
  const p = await startProc(own, ["sleep", "60"]); started.push(p);
  const busy = await activity(own);
  assert.equal(busy.running, true);
  assert.ok(Math.abs(Date.parse(busy.last!) - Date.now()) < 60_000);
  await p.signal("KILL"); await p.wait({ pollMs: 20 });
  const when = new Date("2020-01-01T00:00:00Z");
  for (const f of readdirSync(`${own.runs}/${p.id}`)) await utimes(`${own.runs}/${p.id}/${f}`, when, when);
  assert.deepEqual(await activity(own), { running: false, last: "2020-01-01T00:00:00.000Z" });
  const seen: (number | undefined)[] = [];
  await activity({ runs: own.runs, exec: async (_argv, opts) => { seen.push(opts?.timeoutMs); return { exitCode: 0, stdout: "no\n", stderr: "" }; } });
  assert.deepEqual(seen, [60_000]);
  await assert.rejects(activity({ runs: own.runs, exec: async () => ({ exitCode: 1, stdout: "", stderr: "no sh" }) }), (e: Ds9Error) => e.step === "activity");
});

test("a run's record is written as a file, never through stdin", async () => {
  const inputs: unknown[] = [];
  const base = hostTarget();
  const own: Target = { ...base, runs: join(root, "runs-record"), exec: (argv, opts) => { inputs.push(opts?.input); return base.exec(argv, opts); } };
  const p = await startProc(own, ["true"], { label: "rec" });
  started.push(p);
  assert.deepEqual(inputs.filter(i => i !== undefined), []);
  assert.deepEqual(JSON.parse(await readFile(join(own.runs, p.id, "meta.json"), "utf8")), p.info);
});
test("a record that can't be written removes the run folder and fails the start", async () => {
  const own: Target = { ...hostTarget(), runs: join(root, "runs-nowrite"), write: async () => { throw new Error("disk full"); } };
  await assert.rejects(startProc(own, ["true"]), (e: Ds9Error) =>
    e.step === "start" && e.message === "could not write the run's record in host: disk full" && e.leftBehind.length === 0);
  assert.deepEqual(readdirSync(own.runs), []);
});

test("isService knows a service label", () => {
  assert.equal(SERVICE, "ds9 service: ");
  assert.equal(isService({ label: "ds9 service: tailnet" }), true);
  assert.equal(isService({ label: "tailnet" }), false);
  assert.equal(isService({}), false);
});
// A run's folder travels with a move, but its process does not: a service started again after a move left a record of
// the run that was lost. Starting a service removes the records of its runs that were lost, and keeps the ones that
// exited, whose logs say why. It costs no more commands than any other start.
test("a service run removes the records of its lost runs, keeps its exited ones, and takes no extra command", async () => {
  // The commands before the process is spawned: after it, a start polls the run's state a varying number of times.
  let execs = 0;
  let before = 0;
  const host = hostTarget();
  const own: Target = {
    ...host, runs: join(root, "runs-replace"),
    exec: (argv, opts) => { execs++; return host.exec(argv, opts); },
    spawn: (argv, opts) => { before = execs; return host.spawn(argv, opts); },
  };
  const ended = await startProc(own, ["true"], { label: SERVICE + "t3" }); await ended.wait({ pollMs: 20 });
  // A run whose process is gone without an exit code, as after a move: its pid names no process.
  const lost = newRunId(new Date("2020-01-01T00:00:00Z"));
  await mkdir(`${own.runs}/${lost}`, { recursive: true });
  await writeFile(`${own.runs}/${lost}/meta.json`, JSON.stringify({ id: lost, kind: "process", label: SERVICE + "t3", argv: ["t3"], cwd: "/", startedAt: "2020-01-01T00:00:00.000Z" }));
  await writeFile(`${own.runs}/${lost}/pid`, "999999\n");
  assert.deepEqual(await (await getProc(own, lost)).state(), { state: "lost" });
  // Another service's lost run, and an ordinary one, are kept.
  const otherLost = newRunId(new Date("2020-01-01T00:00:01Z"));
  await mkdir(`${own.runs}/${otherLost}`, { recursive: true });
  await writeFile(`${own.runs}/${otherLost}/meta.json`, JSON.stringify({ id: otherLost, kind: "process", label: SERVICE + "tailnet", argv: ["t"], cwd: "/", startedAt: "2020-01-01T00:00:01.000Z" }));
  await writeFile(`${own.runs}/${otherLost}/pid`, "999999\n");
  const work = await startProc(own, ["true"], { label: "t3" }); await work.wait({ pollMs: 20 });
  const alive = await startProc(own, ["sleep", "60"], { label: SERVICE + "t3" }); started.push(alive);
  execs = 0;
  const plain = await startProc(own, ["sleep", "60"], { label: "x" }); started.push(plain);
  const plainExecs = before;
  execs = 0;
  const again = await startProc(own, ["sleep", "60"], { label: SERVICE + "t3" }); started.push(again);
  assert.equal(before, plainExecs);
  assert.deepEqual((await listProcs(own)).map(p => p.id).sort(), [ended.id, otherLost, work.id, alive.id, plain.id, again.id].sort());
});
test("a service run is neither running nor a last activity", async () => {
  const own: Target = { ...hostTarget(), runs: join(root, "runs-service") };
  const svc = await startProc(own, ["sleep", "60"], { label: SERVICE + "tailnet" }); started.push(svc);
  assert.deepEqual(await activity(own), { running: false });
  const work = await startProc(own, ["sleep", "60"], { label: "build" }); started.push(work);
  const busy = await activity(own);
  assert.equal(busy.running, true);
  await work.signal("KILL"); await work.wait({ pollMs: 20 });
  const when = new Date("2020-01-01T00:00:00Z");
  for (const f of readdirSync(`${own.runs}/${work.id}`)) await utimes(`${own.runs}/${work.id}/${f}`, when, when);
  assert.deepEqual(await activity(own), { running: false, last: "2020-01-01T00:00:00.000Z" });
});
