import { test } from "node:test";
import assert from "node:assert/strict";
import { buildKitSet, buildName, BUILD_LIMIT_MS, templateAgent } from "../src/local/kitset.ts";
import { validateName } from "../src/names.ts";
import { Ds9Error } from "../src/errors.ts";
import { createDs9 } from "../src/index.ts";
import { FakeCloudApi, FakeRunner, type FakeAnswer } from "./fakes.ts";

const BUILD = ["sbx", "--cloud", "create"];

// The fake sbx "makes" the build sandbox in the fake API, as the real one does.
function setup(answers: [string[], FakeAnswer][] = [], make = true) {
  const api = new FakeCloudApi();
  const runner = new FakeRunner([
    ...answers,
    [BUILD, (argv) => {
      if (make) api.sandboxes.push({ id: "sandboxes/s1", displayName: argv[argv.indexOf("--name") + 1]!, status: "running" });
      return {};
    }],
  ]);
  return { api, runner, deps: { runner: runner.run, api } };
}
const removes = (api: FakeCloudApi) => api.calls.filter(c => c[0] === "remove");
const sbxCall = (r: FakeRunner) => r.calls.find(c => c.argv[0] === "sbx")!;

test("a build creates with sbx in the cloud on the claude agent with each kit, reads the template and removes the sandbox", async () => {
  const { api, runner, deps } = setup();
  api.images["sandboxes/s1"] = "images/tmpl_abc";
  const set = await buildKitSet(deps, ["/k/base", "/k/t3"], { name: "ds9-a", agent: "claude" });
  assert.deepEqual(set, { template: "images/tmpl_abc", warnings: [] });
  const call = sbxCall(runner);
  assert.deepEqual(call.argv, ["sbx", "--cloud", "create", "--name", "ds9-a-kit", "--cpus", "2", "--memory", "4g",
    "--ttl", "30m", "--on-timeout", "delete", "claude", "--kit", "/k/base", "--kit", "/k/t3"]);
  assert.deepEqual(call.opts, { env: { BUILDX_BUILDER: "ds9-builder" }, input: "", timeoutMs: 1_800_000 });
  assert.equal(BUILD_LIMIT_MS, 1_800_000);
  // A good build asks for the removal and doesn't wait for the sandbox to be gone.
  assert.deepEqual(removes(api), [["remove", "sandboxes/s1", { wait: false }]]);
});

test("a build asked for 4 CPUs and 8 GB passes --cpus 4 --memory 8g", async () => {
  const { api, runner, deps } = setup();
  api.images["sandboxes/s1"] = "images/tmpl_abc";
  await buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude", cpus: 4, memoryGb: 8 });
  const argv = sbxCall(runner).argv;
  assert.equal(argv.slice(argv.indexOf("--cpus"), argv.indexOf("--cpus") + 4).join(" "), "--cpus 4 --memory 8g");
});

test("the builder is made when it is missing, and not when it is there", async () => {
  const missing = setup([[["docker", "buildx", "inspect"], { code: 1 }]]);
  missing.api.images["sandboxes/s1"] = "images/tmpl_abc";
  await buildKitSet(missing.deps, ["/k/base"], { name: "ds9-a", agent: "claude" });
  assert.deepEqual(missing.runner.calls.slice(0, 2).map(c => c.argv.join(" ")),
    ["docker buildx inspect ds9-builder", "docker buildx create --name ds9-builder --driver docker-container"]);
  const there = setup();
  there.api.images["sandboxes/s1"] = "images/tmpl_abc";
  await buildKitSet(there.deps, ["/k/base"], { name: "ds9-a", agent: "claude" });
  assert.deepEqual(there.runner.calls.map(c => c.argv[0] + " " + c.argv[1]), ["docker buildx", "sbx --cloud"]);
});

test("a failed sbx create removes the sandbox it made", async () => {
  const api = new FakeCloudApi();
  const runner = new FakeRunner([[BUILD, (argv) => {
    api.sandboxes.push({ id: "sandboxes/s1", displayName: argv[argv.indexOf("--name") + 1]!, status: "running" });
    return { code: 1, stderr: "boom" };
  }]]);
  await assert.rejects(buildKitSet({ runner: runner.run, api }, ["/k/base"], { name: "ds9-a", agent: "claude" }), (e: Ds9Error) => {
    assert.equal(e.step, "kits");
    assert.equal(e.message, "sbx could not build the kits: boom");
    assert.deepEqual(e.leftBehind, []);
    assert.match(e.command!, /^sbx --cloud create --name ds9-a-kit /);
    return true;
  });
  assert.deepEqual(removes(api), [["remove", "sandboxes/s1"]]);
});

test("a failed sbx create that made nothing removes nothing", async () => {
  const { api, deps } = setup([[BUILD, { code: 1, stdout: "no stderr here" }]]);
  await assert.rejects(buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), /sbx could not build the kits: no stderr here/);
  assert.deepEqual(removes(api), []);
});

test("a build sandbox that can't be removed after a failure is left behind by name", async () => {
  const api = new FakeCloudApi();
  api.fail.remove = new Error("denied");
  const runner = new FakeRunner([[BUILD, () => {
    api.sandboxes.push({ id: "sandboxes/s1", displayName: "ds9-a-kit", status: "running" });
    return { code: 1, stderr: "boom" };
  }]]);
  await assert.rejects(buildKitSet({ runner: runner.run, api }, ["/k/base"], { name: "ds9-a", agent: "claude" }), (e: Ds9Error) => {
    assert.equal(e.step, "kits");
    assert.deepEqual(e.leftBehind, ["cloud sandbox ds9-a-kit"]);
    return true;
  });
});

test("an image that isn't a cloud template is an error, and the sandbox is removed", async () => {
  const { api, deps } = setup();
  api.images["sandboxes/s1"] = "docker/sandbox-templates:claude-code";
  await assert.rejects(buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), (e: Ds9Error) => {
    assert.equal(e.step, "kits");
    assert.equal(e.message, "ds9-a-kit runs from docker/sandbox-templates:claude-code, not a cloud template, so the kits' template is not known");
    return true;
  });
  assert.deepEqual(removes(api), [["remove", "sandboxes/s1"]]);
  const none = setup();
  await assert.rejects(buildKitSet(none.deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), /runs from no image, not a cloud template/);
});

test("a good build whose sandbox can't be removed gives the template and a warning", async () => {
  const { api, deps } = setup();
  api.images["sandboxes/s1"] = "images/tmpl_abc";
  api.fail.remove = new Error("denied");
  const set = await buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude" });
  assert.deepEqual(set, { template: "images/tmpl_abc", warnings: ["couldn't remove the build sandbox ds9-a-kit (denied). Remove it: ds9 rm ds9-a-kit --force --cloud"] });
});

test("buildName keeps a name valid and ending in -kit", () => {
  assert.equal(buildName("ds9-live-abcde"), "ds9-live-abcde-kit");
  const long = "ds9-" + "a".repeat(35);
  assert.equal(long.length, 39);
  const built = buildName(long);
  validateName(built);
  assert.ok(built.length <= 39 && built.endsWith("-kit") && !built.includes("--"));
  const dashy = buildName("ds9-" + "a".repeat(30) + "-" + "b".repeat(4));
  validateName(dashy);
  assert.ok(!dashy.includes("--"));
});

test("a good build with no listed sandbox is an error", async () => {
  const { api, deps } = setup([], false);
  await assert.rejects(buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), (e: Ds9Error) => {
    assert.equal(e.step, "kits");
    assert.match(e.message, /made no sandbox named ds9-a-kit/);
    return true;
  });
  assert.deepEqual(removes(api), []);
});

test("an image that can't be read removes the sandbox and says why", async () => {
  const { api, deps } = setup();
  api.fail.image = new Error("api down");
  await assert.rejects(buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), (e: Ds9Error) => {
    assert.equal(e.step, "kits");
    assert.match(e.message, /api down/);
    assert.deepEqual(e.leftBehind, []);
    return true;
  });
  assert.deepEqual(removes(api), [["remove", "sandboxes/s1"]]);
});

test("an image that can't be read, with a sandbox that can't be removed, leaves it behind by name", async () => {
  const { api, deps } = setup();
  api.fail.image = new Error("api down");
  api.fail.remove = new Error("denied");
  await assert.rejects(buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), (e: Ds9Error) => {
    assert.deepEqual(e.leftBehind, ["cloud sandbox ds9-a-kit"]);
    return true;
  });
});

test("a list that fails after a failed build keeps the sbx error and leaves the sandbox behind by name", async () => {
  const api = new FakeCloudApi();
  const runner = new FakeRunner([[BUILD, () => { api.fail.list = new Error("api down"); return { code: 1, stderr: "boom" }; }]]);
  const deps = { runner: runner.run, api };
  await assert.rejects(buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), (e: Ds9Error) => {
    assert.equal(e.step, "kits");
    assert.equal(e.message, "sbx could not build the kits: boom");
    assert.deepEqual(e.leftBehind, ["cloud sandbox ds9-a-kit"]);
    return true;
  });
});

test("a list that fails after a good build is an error that leaves the sandbox behind by name", async () => {
  const api = new FakeCloudApi();
  const runner = new FakeRunner([[BUILD, () => { api.fail.list = new Error("api down"); return {}; }]]);
  const deps = { runner: runner.run, api };
  await assert.rejects(buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), (e: Ds9Error) => {
    assert.equal(e.step, "kits");
    assert.equal(e.message, "could not list cloud sandboxes to find ds9-a-kit: api down");
    assert.deepEqual(e.leftBehind, ["cloud sandbox ds9-a-kit"]);
    return true;
  });
});

test("a failed build with no output says the exit code", async () => {
  const { deps } = setup([[BUILD, { code: 3 }]]);
  await assert.rejects(buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), /sbx could not build the kits: exit 3/);
});

test("the Docker token never reaches sbx or a build error", async () => {
  const api = new FakeCloudApi();
  const runner = new FakeRunner([[BUILD, { code: 1, stderr: "boom" }]]);
  const ds9 = createDs9({ docker: { username: "u", token: "dckr_pat_SECRET" }, cloudApi: api, runner: runner.run });
  let error: unknown;
  await assert.rejects(ds9.buildKits({ agent: "claude", kits: ["/k/base"], name: "ds9-a" }), (e: unknown) => { error = e; return e instanceof Ds9Error && e.step === "kits"; });
  assert.equal(runner.calls.some(c => c.argv[0] === "sbx"), true);
  assert.equal(JSON.stringify(runner.calls).includes("dckr_pat_SECRET"), false);
  const e = error as Ds9Error;
  assert.equal([e.message, e.command ?? "", ...e.leftBehind, String(e.stack)].join("\n").includes("dckr_pat_SECRET"), false);
});

test("a build name that is already taken in the cloud is refused before sbx runs, and nothing is removed", async () => {
  const { api, runner, deps } = setup();
  api.sandboxes.push({ id: "sandboxes/users-own", displayName: "ds9-a-kit", status: "running" });
  await assert.rejects(buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), (e: Ds9Error) => {
    assert.equal(e.step, "kits");
    assert.equal(e.message, "a cloud sandbox named ds9-a-kit already exists, and a kit build needs that name. Remove it or give another --name");
    assert.deepEqual(e.leftBehind, []);
    return true;
  });
  assert.deepEqual(runner.calls, []);
  assert.deepEqual(removes(api), []);
  assert.deepEqual(api.sandboxes.map(s => s.id), ["sandboxes/users-own"]);
});

test("a list that fails before the build is refused before sbx runs", async () => {
  const { api, runner, deps } = setup();
  api.fail.list = new Error("api down");
  await assert.rejects(buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), (e: Ds9Error) => {
    assert.equal(e.step, "kits");
    assert.equal(e.message, "could not list cloud sandboxes to check that ds9-a-kit is free: api down");
    assert.deepEqual(e.leftBehind, []);
    return true;
  });
  assert.deepEqual(runner.calls, []);
});

// A row that was there before the build, under another name, that has the build name by the time the build ends.
function renamedDuringBuild(code: number, make: boolean) {
  const api = new FakeCloudApi();
  api.sandboxes.push({ id: "sandboxes/users-own", displayName: "mine", status: "running" });
  const runner = new FakeRunner([[BUILD, () => {
    api.sandboxes[0]!.displayName = "ds9-a-kit";
    if (make) api.sandboxes.push({ id: "sandboxes/s1", displayName: "ds9-a-kit", status: "running" });
    return code === 0 ? {} : { code, stderr: "boom" };
  }]]);
  api.images["sandboxes/users-own"] = "images/tmpl_theirs";
  api.images["sandboxes/s1"] = "images/tmpl_abc";
  return { api, deps: { runner: runner.run, api } };
}

test("a row that was there before the build is never removed, when the build fails", async () => {
  const { api, deps } = renamedDuringBuild(1, false);
  await assert.rejects(buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), /sbx could not build the kits: boom/);
  assert.deepEqual(removes(api), []);
  const made = renamedDuringBuild(1, true);
  await assert.rejects(buildKitSet(made.deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), /sbx could not build the kits: boom/);
  assert.deepEqual(removes(made.api), [["remove", "sandboxes/s1"]]);
});

test("a row that was there before the build is never removed, when the build succeeds", async () => {
  const { api, deps } = renamedDuringBuild(0, true);
  assert.deepEqual(await buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), { template: "images/tmpl_abc", warnings: [] });
  assert.deepEqual(removes(api), [["remove", "sandboxes/s1", { wait: false }]]);
  assert.equal(api.calls.some(c => c[0] === "image" && c[1] === "sandboxes/users-own"), false);
  const none = renamedDuringBuild(0, false);
  await assert.rejects(buildKitSet(none.deps, ["/k/base"], { name: "ds9-a", agent: "claude" }), /made no sandbox named ds9-a-kit/);
  assert.deepEqual(removes(none.api), []);
});

test("createDs9 keeps the record in DS9_HOME: kit build --push fills it, and a cloud create then builds nothing", async () => {
  const { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "ds9-record-"));
  const kit = join(root, "kit");
  mkdirSync(kit);
  writeFileSync(join(kit, "spec.yaml"), "name: k\n");
  const home = join(root, "home");
  const saved = process.env.DS9_HOME;
  process.env.DS9_HOME = home;
  try {
    const { api, runner } = setup();
    api.images["sandboxes/s1"] = "images/tmpl_abc";
    // With a cloud API but no Docker account, nothing is recorded.
    await createDs9({ cloudApi: api, runner: runner.run }).buildKits({ agent: "claude", kits: [kit], name: "ds9-a" });
    assert.equal(existsSync(home), false);

    const again = setup();
    again.api.images["sandboxes/s1"] = "images/tmpl_abc";
    const ds9 = createDs9({ docker: { username: "acct-a", token: "t" }, cloudApi: again.api, runner: again.runner.run });
    await ds9.buildKits({ agent: "claude", kits: [kit], name: "ds9-a" });
    const record = JSON.parse(readFileSync(join(home, "kit-templates.json"), "utf8"));
    assert.deepEqual(Object.values(record.templates).map(e => (e as { template: string }).template), ["images/tmpl_abc"]);
    const builds = () => again.runner.calls.filter(c => c.argv.slice(0, 3).join(" ") === "sbx --cloud create").length;
    assert.equal(builds(), 1);
    await ds9.create({ agent: "claude", where: "cloud", name: "ds9-b", kits: [kit], git: { email: "a@b.c" } });
    assert.equal(builds(), 1);
    const create = again.api.calls.find(c => c[0] === "create")![1] as { image?: string };
    assert.equal(create.image, "images/tmpl_abc");
  } finally {
    if (saved === undefined) delete process.env.DS9_HOME; else process.env.DS9_HOME = saved;
  }
});

test("a build for Codex is made on the codex base", async () => {
  const { api, deps, runner } = setup();
  api.images["sandboxes/s1"] = "images/tmpl_abc";
  await buildKitSet(deps, ["/k/base"], { name: "ds9-a", agent: "codex" });
  assert.deepEqual(sbxCall(runner).argv.slice(12, 15), ["delete", "codex", "--kit"]);
});
// sbx names a kit-set template after the base it was built on (sbx --cloud template ls, 2026-12-04).
test("a template's agent is read from the name sbx gave it, when it says", () => {
  assert.equal(templateAgent("kit3src-sbx-kit-set-claude-8a1e80200563-linux-arm64-2c4096m"), "claude");
  assert.equal(templateAgent("t3-sbx-kit-set-codex-70ffb94503ae-linux-arm64-4c8192m"), "codex");
  assert.equal(templateAgent("moved-ds9-a-1234"), undefined);
  assert.equal(templateAgent("x-sbx-kit-set-gemini-70ffb94503ae-linux-arm64-4c8192m"), undefined);
  assert.equal(templateAgent(undefined), undefined);
});
