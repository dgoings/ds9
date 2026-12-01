import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoProject } from "../src/local/repokits.ts";
import { Ds9Error } from "../src/errors.ts";
import type { ProcOptions, Runner } from "../src/proc.ts";
import { FakeRunner, type FakeAnswer } from "./fakes.ts";

const REPO = "dgoings/ds9";
const SHA = "a".repeat(40);
const FILE = ["gh", "api", `repos/${REPO}/contents/.ds9/sandbox.json`];
const fileAt = (ref: string): string[] => ["gh", "api", `${FILE[2]}?ref=${ref}`];
const commitAt = (ref: string): string[] => ["gh", "api", `repos/${REPO}/commits/${ref}`];

// What gh api answers for a file: its content in base64, wrapped as gh wraps it.
const body = (text: string): FakeAnswer => ({ stdout: JSON.stringify({ sha: "blob1", encoding: "base64", content: Buffer.from(text).toString("base64").replace(/(.{60})/g, "$1\n") }) });
const declaring = (kits: string[]): FakeAnswer => body(JSON.stringify({ kits }));

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "ds9-repokits-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const cacheDir = (path = ".ds9/kit", sha = SHA): string => join(home, "cache", "kits", `dgoings-ds9-${sha}`, path);

// A runner whose `git checkout` makes the sparse folders it was asked for, or does `onCheckout` instead.
function kitRunner(answers: [string[], FakeAnswer][], folders: string[] = [".ds9/kit"], onCheckout?: (clone: string) => void) {
  const fake = new FakeRunner(answers);
  const sparse = new Map<string, string[]>();
  const run: Runner = async (argv, opts) => {
    const r = await fake.run(argv, opts);
    if (argv[0] === "git" && argv[1] === "-C") {
      const clone = argv[2]!;
      let sub = argv.slice(3);
      while (sub[0] === "-c") sub = sub.slice(2);
      if (sub[0] === "sparse-checkout" && sub[1] === "set") sparse.set(clone, sub.slice(2));
      if (sub[0] === "checkout") {
        if (onCheckout !== undefined) onCheckout(clone);
        else for (const path of sparse.get(clone) ?? []) {
          if (!folders.includes(path)) continue;
          mkdirSync(join(clone, path), { recursive: true });
          writeFileSync(join(clone, path, "kit.yaml"), "schemaVersion: '3'\n");
        }
      }
    }
    return r;
  };
  const gitCalls = (): { argv: string[]; opts?: ProcOptions }[] => fake.calls.filter(c => c.argv[0] === "git");
  return { fake, run, gitCalls };
}

const refused = (pattern: RegExp | string) => (e: unknown): boolean => {
  assert.ok(e instanceof Ds9Error);
  if (typeof pattern === "string") assert.ok(e.message.includes(pattern), e.message);
  else assert.match(e.message, pattern);
  return true;
};

test("no project file gives undefined, from one call", async () => {
  const fake = new FakeRunner([[FILE, { code: 1, stdout: '{"message":"Not Found"}', stderr: "gh: Not Found (HTTP 404)" }]]);
  assert.equal(await repoProject({ runner: fake.run, home }, REPO), undefined);
  assert.equal(fake.calls.length, 1);
});
test("HTTP 404 alone also means no project file", async () => {
  const fake = new FakeRunner([[FILE, { code: 1, stderr: "HTTP 404: Not Found" }]]);
  assert.equal(await repoProject({ runner: fake.run, home }, REPO), undefined);
});
test("another gh failure stops it and names the repo", async () => {
  const fake = new FakeRunner([[FILE, { code: 1, stderr: "gh: HTTP 401: Bad credentials" }]]);
  await assert.rejects(repoProject({ runner: fake.run, home }, REPO),
    refused(`${REPO}: could not read .ds9/sandbox.json: gh: HTTP 401: Bad credentials`));
});
test("the ref is passed only when one is given", async () => {
  let fake = new FakeRunner([[FILE, body("{}")]]);
  assert.deepEqual(await repoProject({ runner: fake.run, home }, REPO), { project: { kits: [], network: "open", allow: [] }, kits: [] });
  assert.deepEqual(fake.calls[0]!.argv, FILE);
  fake = new FakeRunner([[fileAt("feature/x"), body("{}")]]);
  await repoProject({ runner: fake.run, home }, REPO, "feature/x");
  assert.deepEqual(fake.calls[0]!.argv, fileAt("feature/x"));
});
test("a ref with a part that starts with a dot is refused before any call", async () => {
  for (const ref of ["../../other/x", "a/./b", "a//b"]) {
    const fake = new FakeRunner();
    await assert.rejects(repoProject({ runner: fake.run, home }, REPO, ref), refused(REPO));
    assert.equal(fake.calls.length, 0, ref);
  }
});
test("a bad repo, or one with a trailing newline, is refused before any call", async () => {
  for (const repo of ["not-a-repo", REPO + "\n", "a/b/c"]) {
    const fake = new FakeRunner();
    await assert.rejects(repoProject({ runner: fake.run, home }, repo), refused("is not an owner/name GitHub repo"));
    assert.equal(fake.calls.length, 0);
  }
});
test("the file's network and allow come back parsed", async () => {
  const fake = new FakeRunner([[FILE, body('{"network":"restricted","allow":["PyPI.org"]}')]]);
  assert.deepEqual(await repoProject({ runner: fake.run, home }, REPO),
    { project: { kits: [], network: "restricted", allow: ["pypi.org:443"] }, kits: [] });
});
test("a kit reference passes through unchanged, with nothing fetched", async () => {
  const refs = ["docker.io/dgoings/workbook-kit:1.2", "ghcr.io/acme/kit@sha256:abc"];
  const fake = new FakeRunner([[FILE, declaring(refs)]]);
  assert.deepEqual((await repoProject({ runner: fake.run, home }, REPO))!.kits, refs);
  assert.equal(fake.calls.length, 1);
});
test("a path resolves into the cache", async () => {
  const k = kitRunner([[fileAt("main"), declaring(["./.ds9/kit", "org/kit:1"])], [commitAt("main"), { stdout: SHA + "\n" }]]);
  const out = await repoProject({ runner: k.run, home }, REPO, "main");
  assert.deepEqual(out!.kits, [cacheDir(), "org/kit:1"]);
  assert.deepEqual(out!.project.kits, ["./.ds9/kit", "org/kit:1"]);
  assert.ok(existsSync(join(cacheDir(), "kit.yaml")));
  assert.deepEqual(k.fake.calls[1]!.argv.slice(-2), ["--jq", ".sha"]);
  const fetch = k.gitCalls().find(c => c.argv.includes("fetch"))!.argv;
  assert.ok(fetch.includes("--depth"));
  assert.deepEqual(fetch.slice(-2), ["origin", SHA]);
  assert.equal(k.gitCalls().find(c => c.argv.includes("sparse-checkout"))!.argv.at(-1), ".ds9/kit");
  assert.ok(k.gitCalls()[0]!.argv.at(-1)!.startsWith(join(home, "cache", "kits", `dgoings-ds9-${SHA}.fetch-`)));
  // The scratch clone is gone, and so is anything half finished.
  assert.deepEqual(readdirSync(join(home, "cache", "kits")), [`dgoings-ds9-${SHA}`]);
});
test("without a ref the commit is looked up at HEAD", async () => {
  const k = kitRunner([[FILE, declaring(["./.ds9/kit"])], [commitAt("HEAD"), { stdout: SHA }]]);
  assert.deepEqual((await repoProject({ runner: k.run, home }, REPO))!.kits, [cacheDir()]);
});
test("a commit that isn't 40 hex characters stops it", async () => {
  const k = kitRunner([[FILE, declaring(["./.ds9/kit"])], [commitAt("HEAD"), { stdout: "--upload-pack=x" }]]);
  await assert.rejects(repoProject({ runner: k.run, home }, REPO), refused(`${REPO}: could not find the commit for the default branch`));
  assert.deepEqual(k.gitCalls(), []);
});
test("a cache hit makes no fetch", async () => {
  mkdirSync(cacheDir(), { recursive: true });
  const k = kitRunner([[fileAt("main"), declaring(["./.ds9/kit"])], [commitAt("main"), { stdout: SHA }]]);
  assert.deepEqual((await repoProject({ runner: k.run, home }, REPO, "main"))!.kits, [cacheDir()]);
  assert.deepEqual(k.gitCalls(), []);
});
test("a new commit is a new cache entry", async () => {
  mkdirSync(cacheDir(".ds9/kit", "b".repeat(40)), { recursive: true });
  const k = kitRunner([[fileAt("main"), declaring(["./.ds9/kit"])], [commitAt("main"), { stdout: SHA }]]);
  assert.deepEqual((await repoProject({ runner: k.run, home }, REPO, "main"))!.kits, [cacheDir()]);
  assert.ok(k.gitCalls().length > 0);
});
test("a missing folder names the repo and the entry", async () => {
  const k = kitRunner([[FILE, declaring(["./nope"])], [commitAt("HEAD"), { stdout: SHA }]], []);
  await assert.rejects(repoProject({ runner: k.run, home }, REPO), refused(`${REPO}: kit entry './nope' is not a folder at ${SHA.slice(0, 12)}`));
  assert.equal(existsSync(cacheDir("nope")), false);
});
test("a malformed file names the repo", async () => {
  for (const text of ["not json", "[]", '{"kits": "./x"}', '{"kits": [1]}', '{"kits": [""]}', '{"other": 1}', '{"allow": ["**"]}', '{"allow": ["*"]}']) {
    const fake = new FakeRunner([[FILE, body(text)]]);
    await assert.rejects(repoProject({ runner: fake.run, home }, REPO), refused(`${REPO}: .ds9/sandbox.json`), text);
  }
});
test("a response with no file content is malformed", async () => {
  for (const stdout of ["[]", "not json", '{"content": 5}']) {
    const fake = new FakeRunner([[FILE, { stdout }]]);
    await assert.rejects(repoProject({ runner: fake.run, home }, REPO), refused(`${REPO}: .ds9/sandbox.json is not readable JSON`), stdout);
  }
});
test("entries that are neither a reference nor a path are refused before any fetch", async () => {
  for (const entry of ["workbook", "kits/x", "/abs/path", "../x", "name:tag", "./", "./.", ".ds9/kit",
    "../x:1", "~/x:1", "-flag/x:1", "./--stdin", "./a/-b"]) {
    const fake = new FakeRunner([[FILE, declaring(["org/kit:1", entry])]]);
    await assert.rejects(repoProject({ runner: fake.run, home }, REPO), refused(`${REPO}: kit entry '${entry}'`), entry);
    assert.equal(fake.calls.length, 1, entry);
  }
});
test("every entry is checked before any is fetched", async () => {
  const fake = new FakeRunner([[FILE, declaring(["./.ds9/kit", "workbook"])]]);
  await assert.rejects(repoProject({ runner: fake.run, home }, REPO), refused("'workbook' is neither a kit reference (registry/name:tag) nor a ./path in the repo"));
  assert.equal(fake.calls.length, 1);
});
test("paths that escape the repo are refused", async () => {
  for (const entry of ["./../x", "./a/../../x", "./..", "./a/.."]) {
    const fake = new FakeRunner([[FILE, declaring([entry])]]);
    await assert.rejects(repoProject({ runner: fake.run, home }, REPO), refused(`${REPO}: kit entry '${entry}': a path must stay inside the repo`), entry);
    assert.equal(fake.calls.length, 1);
  }
});
test("a path part that starts with a dash is refused", async () => {
  const fake = new FakeRunner([[FILE, declaring(["./a/-b"])]]);
  await assert.rejects(repoProject({ runner: fake.run, home }, REPO), refused(`${REPO}: kit entry './a/-b': path parts can't start with '-'`));
});
test("a failed git step names the repo, the entry and why", async () => {
  const fake = new FakeRunner([
    [FILE, declaring(["./.ds9/kit"])], [commitAt("HEAD"), { stdout: SHA }],
    [["git", "init"], {}], [["git", "-C"], {}], [["git", "-C"], {}], [["git", "-C"], { code: 128, stderr: "fatal: could not read Username" }],
  ]);
  await assert.rejects(repoProject({ runner: fake.run, home }, REPO),
    refused(`${REPO}: kit entry './.ds9/kit': git fetch failed: fatal: could not read Username`));
  assert.deepEqual(readdirSync(join(home, "cache", "kits")).filter(n => n.includes(".fetch-")), []);
});
test("the network steps carry gh's credential helper and never prompt", async () => {
  const k = kitRunner([[FILE, declaring(["./.ds9/kit"])], [commitAt("HEAD"), { stdout: SHA }]]);
  await repoProject({ runner: k.run, home }, REPO);
  for (const step of ["fetch", "checkout"]) {
    const call = k.gitCalls().find(c => c.argv.includes(step))!;
    const at = call.argv.indexOf("credential.helper=!gh auth git-credential");
    assert.deepEqual(call.argv.slice(at - 3, at + 1), ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"], step);
    assert.equal(call.opts?.env?.GIT_TERMINAL_PROMPT, "0", step);
  }
  for (const c of k.gitCalls().filter(c => !c.argv.includes("fetch") && !c.argv.includes("checkout"))) assert.equal(c.opts?.env, undefined);
});
test("a symlinked parent folder is refused, and what it points to stays", async () => {
  const outside = mkdtempSync(join(tmpdir(), "ds9-outside-"));
  try {
    mkdirSync(join(outside, "kit"));
    const k = kitRunner([[FILE, declaring(["./.ds9/kit"])], [commitAt("HEAD"), { stdout: SHA }]], [], clone => {
      mkdirSync(clone, { recursive: true });
      symlinkSync(outside, join(clone, ".ds9"));
    });
    await assert.rejects(repoProject({ runner: k.run, home }, REPO), refused("'./.ds9/kit'"));
    assert.equal(existsSync(cacheDir()), false);
    assert.ok(lstatSync(join(outside, "kit")).isDirectory());
  } finally { rmSync(outside, { recursive: true, force: true }); }
});
test("a symlinked kit folder is refused", async () => {
  const k = kitRunner([[FILE, declaring(["./.ds9/kit"])], [commitAt("HEAD"), { stdout: SHA }]], [], clone => {
    mkdirSync(join(clone, ".ds9"), { recursive: true });
    symlinkSync("/etc", join(clone, ".ds9", "kit"));
  });
  await assert.rejects(repoProject({ runner: k.run, home }, REPO), refused("'./.ds9/kit'"));
  assert.equal(existsSync(cacheDir()), false);
  assert.throws(() => lstatSync(cacheDir()));
});
test("two fetches of the same folder at once share one cache entry and leave no scratch", async () => {
  const answers = (): [string[], FakeAnswer][] => [[fileAt("main"), declaring(["./.ds9/kit"])], [commitAt("main"), { stdout: SHA }]];
  // The second call starts once the first has checked out, and the first goes on once the second has made its
  // scratch clone: with one scratch path, the second would wipe the first's checkout.
  const signal = (): [Promise<void>, () => void] => { let done!: () => void; return [new Promise<void>(r => { done = r; }), () => done()]; };
  const [checkedOut, markCheckedOut] = signal();
  const [started, markStarted] = signal();
  const a = kitRunner(answers());
  const b = kitRunner(answers());
  const first: Runner = async (argv, opts) => {
    const r = await a.run(argv, opts);
    if (argv.includes("checkout")) { markCheckedOut(); await started; }
    return r;
  };
  let waited = false;
  const second: Runner = async (argv, opts) => {
    if (!waited) { waited = true; await checkedOut; }
    const r = await b.run(argv, opts);
    if (argv[0] === "git" && argv[1] === "init") markStarted();
    return r;
  };
  const [x, y] = await Promise.all([repoProject({ runner: first, home }, REPO, "main"), repoProject({ runner: second, home }, REPO, "main")]);
  assert.deepEqual(x!.kits, [cacheDir()]);
  assert.deepEqual(y!.kits, [cacheDir()]);
  assert.ok(existsSync(join(cacheDir(), "kit.yaml")));
  assert.deepEqual(readdirSync(join(home, "cache", "kits")), [`dgoings-ds9-${SHA}`]);
});
test("with fetch off, every entry is checked but nothing is looked up or cloned", async () => {
  const fake = new FakeRunner([[fileAt("main"), declaring(["./.ds9/kit/", "org/kit:1"])]]);
  const out = await repoProject({ runner: fake.run, home }, REPO, "main", { fetch: false });
  assert.deepEqual(out, { project: { kits: ["./.ds9/kit/", "org/kit:1"], network: "open", allow: [] }, kits: ["./.ds9/kit/", "org/kit:1"] });
  assert.deepEqual(fake.calls.map(c => c.argv), [fileAt("main")]);
  assert.equal(existsSync(join(home, "cache")), false);
  for (const entry of ["./../x", "./a/-b", "workbook"]) {
    const f = new FakeRunner([[FILE, declaring([entry])]]);
    await assert.rejects(repoProject({ runner: f.run, home }, REPO, undefined, { fetch: false }), refused(`${REPO}: kit entry '${entry}'`), entry);
    assert.equal(f.calls.length, 1, entry);
  }
});
test("a cache that can't be written names the repo and the folder", async () => {
  writeFileSync(join(home, "cache"), "not a folder");
  const k = kitRunner([[FILE, declaring(["./.ds9/kit"])], [commitAt("HEAD"), { stdout: SHA }]]);
  await assert.rejects(repoProject({ runner: k.run, home }, REPO), (e: unknown) => {
    assert.ok(e instanceof Ds9Error);
    assert.equal(e.step, "kits");
    assert.ok(e.message.startsWith(`${REPO}: could not cache the kit .ds9/kit: `), e.message);
    return true;
  });
  assert.deepEqual(k.gitCalls(), []);
});
