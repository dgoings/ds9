# DS9 Cloud Kits Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `ds9 create --cloud --t3 --repo owner/name` gives a sandbox in the cloud that Dylan opens in the laptop's T3, in one step and with no `ds9 move`; `--kit`, `--tailnet` and a clone's own kits work on a cloud create and on `ds9 run --cloud`; and `ds9 kit build --push` prints a cloud template that a caller with no `sbx` can create from.

**Architecture:** Route B. A kit set reaches the cloud as an image: on the laptop, `sbx --cloud create … claude --kit …` builds the kits into a cloud template (with `sbx`'s own cache, keyed by content, platform and shape), DS9 reads the template's name from the API and removes that build sandbox at once. The sandbox itself is then made through the API, as every cloud create is today, from `image: images/tmpl_…` with Docker's `claude` kit sent inline, so the time limit, the network policy at create, `--secret`, the labels and the laptop-off allow all stay as they are. The build is a `Deps` hook wired in `src/index.ts` (it needs `sbx`), so `src/core.ts` and `src/cloud/` never import `src/local/`. Since a sandbox made from an image runs no kit startup commands and gets no kit network rules, the layers start their daemons as service runs in a cloud create, and each layer names its kits' hosts, which a restricted cloud create puts in its policy.

**Tech Stack:** Node 26, TypeScript run directly by Node, `node:test`, `@docker/sandboxes` 0.53.0, `sbx` 0.54.1 with the `ds9-builder` buildx builder, the T3 Code CLI and `tailscale` on the laptop.

**Spec:** The Workbook stories `DS9-01M8W7Z36N6NBC9V30Z4Q8QB9D` ("Add ds9 kit build --push") and `DS9-01M8W7Z3E2BK4P6B365YTB30WC` ("Create a sandbox with kits and layers in the cloud"): read them with `workbook show <id> --json`. The design: `docs/superpowers/specs/2026-11-25-ds9-library-and-assistant-design.md` ("Kits", the `ds9 kit build --push` row). The evidence: `docs/spikes.md`, "Kits through the API (2026-11-26)", "sbx and the API see the same sandboxes", "Network rules on a running sandbox" and "Kits in the cloud through `sbx` (2026-12-02)".

## The route, and what changed from the stories

**Route B, not route A.** Route A (make the sandbox itself with `sbx --cloud create` and drive it by name) would be the fastest on a cache hit (7 s), and its kits' startup commands and rules would apply. But the sandbox would have `sbx`'s rules, not a policy of its own, so with the laptop off no host could be allowed (as for a moved sandbox, S8); `--secret`, `--ttl`, `--on-timeout`, the labels and the `denyAll` policy at create would all have to be re-done through `sbx` flags no one has checked; and a caller with no `sbx` would still need route B's image path. Route B keeps the one cloud create path the code and the live suite already trust, and costs one build sandbox per create (about 7 s on a cache hit, measured in Task 1) plus the work the layers must now do themselves.

Decided here, against the stories' text:

- **No naming, hashing or caching of templates by DS9.** `sbx` names the template (`kit3src-sbx-kit-set-claude-<hash>-linux-arm64-2c4096m`) and reuses it when the kit set is unchanged (`docs/spikes.md`, 2026-12-02). DS9 calls the build on every cloud create with kits and lets `sbx` say "unchanged". The story's "name the template after a hash" and "an existing template is reused" become `sbx`'s job; the test for them is the live check that a second build gives the same template.
- **No `sbx --cloud template load`.** It uploads a multi-GB tar and needs a billable shape (2026-12-02).
- **`ds9 kit build --push` stays, small.** It is the only way a caller with no `sbx` (`createCloud`, the assistant with the laptop closed) gets a template to pass as `--base`, and it is the same call a cloud create makes. It prints the template and does nothing else.
- **The sweep leaves kit-set templates alone,** and doesn't report them. They are `sbx`'s cache, shared by every create with the same kits; removing one costs the next create about 90 s. The docs say how to list and remove them with `sbx`.
- **`--base` with kits, and `--arch amd64` with kits, are refused in the cloud.** The build is always Docker's `claude` agent, on this laptop, so arm64.
- **`ds9 run --cloud` takes `--kit` and a clone's kits** (it already has `--kit`). `run` doesn't get `--tailnet` or `--t3`: a throwaway sandbox needs neither.

## Global Constraints

- Work on the branch `ds9/cloud-kits`, in the worktree `.worktrees/cloud-kits`. Add files to a commit by name, never `git add -A`.
- Node 26. Every `node` and `npm` command starts with `export PATH="$(ls -d ~/.local/share/nvm/v26.*/bin | tail -1):$PATH"`. The checks are `npm test` and `npm run typecheck`. Both pass at the end of every task.
- Runtime dependency: `@docker/sandboxes` at exactly `0.53.0`, and nothing else. No YAML parser: tests that read a kit read its text.
- `src/cloud/`, `src/core.ts` and everything they import (`box.ts`, `agent.ts`, `backup.ts`, `runs.ts`, `names.ts`, `units.ts`, `netlog.ts`, `errors.ts`, `types.ts`) must not import `node:child_process`, `node:fs`, `node:os`, `node:path`, or any file under `src/local/`, `src/cli/`, `src/tailnet/`, `src/t3/`, or `src/proc.ts`, `src/project.ts`, `src/snapshot.ts` (`test/cloud-imports.test.ts`). The kit build lives in `src/local/` and reaches the core only as `Deps.buildKits`, wired in `src/index.ts`. `src/local/` may import from `src/cloud/`; never the reverse.
- DS9 keeps no database. No file records a template, a kit set or a hash. `sbx`'s cache is the only cache of templates.
- **Secrets.** No token, pairing code or pairing token appears in an error message, a log line, a file, a warning or `--json` output. The Docker token never reaches `sbx`: the build runs with `sbx`'s own sign-in. A pairing code reaches one process's arguments, `t3 environment link`, and is `<redacted>` in any error from it.
- `sbx secret ls` is run only as `sbx secret ls --service anthropic -q`. No other `sbx secret` command, no `sbx login`, `sbx logout` or `sbx run claude`. The one new `sbx` command in the library is the build: `sbx --cloud create --name <n> --cpus <N> --memory <GB>g --ttl 30m --on-timeout delete claude --kit <k>...` (the create's size, 2 and 4 by default: a template carries its size, Task 1 L4), with `BUILDX_BUILDER=ds9-builder`.
- Every DS9 kit (`kits/base`, `kits/tailnet`, `kits/t3`, `.ds9/kit`) declares its agent context as `com.docker.sandbox/agent-context@2` only. The cloud refuses a kit set that has both `@1` and `@2`.
- Never dump or list the keychain. This plan adds no keychain item.
- Every string that reaches a shell script inside a sandbox is a positional argument (`sh -c SCRIPT name arg...`), never pasted into the script text.
- A sandbox name is checked before any command runs: `^ds9-[a-z0-9]([a-z0-9-]{0,33}[a-z0-9])?$` (`src/names.ts`). The build sandbox's name is checked the same way.
- The tailnet layer, the T3 layer, the mover, the sweep and the kit build run on a laptop. `createCloud` has none of them.
- Every failure is thrown as `Ds9Error` with the step, the command or request, and `leftBehind`. An optional field with no value is left out of an object, never set to `undefined`.
- Every CLI command prints text for a person and takes `--json`, which prints exactly one line of JSON on stdout. Success JSON is the bare data object. Only errors use `errorJson`.
- A new `CloudApi` method gets a fake in `test/fakes.ts`. A new `Ds9` method the CLI calls gets a matching method on `FakeDs9` in `test/cli.test.ts`. A new CLI command is a `Command { options, plan }`, an entry in `commands`, and a line in `USAGE` with a test that matches the line.
- Unit tests need no Docker, `sbx`, T3 or network. Live tests run only with `DS9_LIVE=1`, create only sandboxes whose names start `ds9-live-` (a build sandbox is `<ds9-live name>-kit`), and remove what they made in a `finally`, each by its explicit name. A live test that links to T3 unlinks in the same `finally`.
- Never run `launchctl` or `ds9 sweep install` for real, and never write under the real `~/Library/LaunchAgents` or `~/.ds9` in a test. Tests pass `home`.
- Source files import each other with the `.ts` extension. No `enum`, no `namespace`, no parameter properties.
- User-facing text is plain: short sentences, the same word for the same thing ("sandbox", "the laptop", "the cloud", "kit", "template", "run", "link"). Commit messages are one imperative sentence and end with the trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- **A restricted cloud sandbox with `--t3`.** Its policy must hold the base, tailnet and T3 hosts, or the tailnet login waits 180 s and fails with no word about the network. Tested in Task 5 (the policy) and Task 8 (live, with `--restricted`).
- **The build sandbox left behind.** A failed build removes the sandbox it made, and one it can't remove is named in `leftBehind`; a good build whose sandbox won't go is a warning with the `ds9 rm` command, and the create goes on. Tested in Task 4.
- **An interrupt during the build.** Ctrl-C while `sbx` builds waits for the build to finish and remove its sandbox, then ends `interrupted before a sandbox was made`, with nothing made. Tested in Task 5.
- **Kits in the cloud with what the build can't honour.** `--base`, `--arch amd64`, or an entry with no `sbx` (`createCloud`) is refused before any `sbx` call or create, and the no-`sbx` message names `ds9 kit build --push`. Tested in Task 5.
- **A long sandbox name.** A 39-character name still gives a valid build sandbox name ending in `-kit`. Tested in Task 4.

---

### Task 1: Live check

Done by the controller, not a subagent: it runs `sbx` and the cloud. Implementers don't. The results go in `docs/spikes.md` under a new section "Before cloud kits (2026-12-0x)", and into the table "Decisions from Task 1" below. Tasks 4 to 6 read that table.

**Files:**
- Create: `spikes/ts/s13-cloud-kits.mjs` (API side: create from an image with the `claude` kit inline, read `core.image`, time each step)
- Modify: `docs/spikes.md`, this plan (the table)

Kits: copies of `kits/base`, `kits/tailnet`, `kits/t3` under `spikes/ts/kit-cloud/` with agent context `@2` only (Task 2's change, made early). Sandboxes: `ds9-live-kchk-kit` (the build) and `ds9-live-kchk` (the API one). Every check reads exit codes, status lines and timings only.

| Check | Question | Expected | If not |
|---|---|---|---|
| L1 | Does `sbx --cloud create --help` list `--ttl` and `--on-timeout`? | Yes, as `sbx move` has. | The build passes no time limit; a killed build leaves its sandbox to `sbx`'s default limit, and the docs say so. |
| L2 | After `BUILDX_BUILDER=ds9-builder sbx --cloud create --name ds9-live-kchk-kit --cpus 2 --memory 4g claude --kit <base> --kit <tailnet> --kit <t3>`: does `(await client.get(id)).core.image` read `images/tmpl_…`, the same `tmpl_…` as `sbx`'s "template" line? | Yes. | The build reads the last `tmpl_[A-Za-z0-9]+` in `sbx`'s stdout, then stderr, and prefixes `images/`. |
| L3 | Removing that sandbox through the API: is the template still in `sbx --cloud template ls --json`? Then a second `sbx --cloud create` of the same kits: does it say "unchanged and already uploaded", and how long until it returns? | Yes; about 7 s. | If the template goes with the sandbox, the build removes its sandbox with `sbx --cloud rm --force <name>` and L3 is run again. |
| L4 | `client.create({ image, kits: [claudeKit()], … })` (Task 3's `createInput`), `denyAll` with the base, tailnet and T3 hosts as Task 6 lists them (`*.tailscale.com:443` among them), arm64, 2 CPUs and 4 GB, then again with 4 CPUs and 8 GB: does each reach `running`, is `uname -m` `aarch64`, is `SBX_CRED_ANTHROPIC_MODE` set? | Yes to all. | A shape refused: the build makes the template at the shape asked for, and Task 4 passes `--cpus`/`--memory` from the create. A wildcard refused: see L6. |
| L5 | In the L4 sandbox: does `pgrep -x tailscaled` find one, does `curl http://127.0.0.1:3773/` answer, does `/home/agent/.t3/userdata/settings.json` exist, does `/home/agent/.claude/kits-agent-context/` hold the kits' context? | No, no, no, unknown. | Daemons already running or the file already there: Task 6's steps are no-ops and stay. Context there: the docs drop the limit about it. |
| L6 | In the L4 sandbox, after `sudo -n /usr/local/bin/ds9-tailscaled` as a run: do `curl https://login.tailscale.com` and `curl https://derp1.tailscale.com` answer through the policy? | Yes. | `*.tailscale.com` isn't honoured: a restricted cloud create with the tailnet layer is refused (Task 5) with `a restricted cloud sandbox can't reach the tailnet's relays. Leave out --restricted`. |
| L7 | The whole cache-hit path, timed: build (L3) + API delete until gone + API create until running. | Under 20 s. | Record it; the docs give the real number. |

- [ ] **Step 1:** Make the kit copies and the script. Run L1 to L7 in order.
- [ ] **Step 2:** Remove both sandboxes. Check `bin/ds9 ls` and `sbx --cloud ls` for anything named `ds9-live-kchk`. Keep the template: it is `sbx`'s cache, and Task 8 reuses it.
- [ ] **Step 3:** Record the results in `docs/spikes.md`, fill the table below, and commit: `git add docs/spikes.md docs/superpowers/plans/2026-12-02-ds9-cloud-kits.md spikes/ts/s13-cloud-kits.mjs spikes/ts/kit-cloud`, `git commit -m "Record the live check for cloud kits"`.

**Decisions from Task 1** (the controller fills this in):

| Check | Outcome | What the tasks do |
|---|---|---|
| L1 | Yes: `sbx --cloud create` takes `--ttl` and `--on-timeout`. | The build passes `--ttl 15m --on-timeout delete`, so a killed build's sandbox goes by itself. |
| L2 | Yes: `core.image` reads `images/tmpl_…`, the same id as `sbx`'s "template" line. | The build reads `core.image`. No parsing of `sbx` output. |
| L3 | Yes: the template survives an API delete of the build sandbox (1.2 s). A repeat build said "unchanged and already uploaded" and returned in 7.6 s. | As planned: the build removes its sandbox through the API. |
| L4 | **The API refuses a size with a template:** `'cpus' can only be specified with 'imageRef' (inline mode), not with 'template'`. The template carries its shape (`…-2c4096m`). With no `resources`, both a 2 CPU / 4 GB and a 4 CPU / 8 GB template reached `running` in 3.3–3.5 s, `aarch64`, with the `claude` kit applied and the template's size. `SBX_CRED_ANTHROPIC_MODE` was unset, as expected with no Claude secret in the account. A new shape's first build took 75 s. | Task 4 builds at the create's `--cpus`/`--memory`. Task 3's `createInput` leaves out `resources` when it sends an `image` (it may keep `platform`, which was accepted). |
| L5 | No `tailscaled`, nothing on 3773, no T3 `settings.json`, and no kits' agent context in `/home/agent/.claude/kits-agent-context/`. `/usr/local/bin/ds9-tailscaled` is there. | Task 6 as planned. The docs list the missing agent context as a known limit of a cloud sandbox with kits. |
| L6 | Yes: with `tailscaled` started, `login.tailscale.com` 302, `derp1.tailscale.com` 200, `controlplane.tailscale.com` 302 through the deny-all policy; `example.org` refused. | No refusal for `--restricted --tailnet` in the cloud. `*.tailscale.com:443` goes in the policy. |
| L7 | Cache hit: build 7.6 s + delete 1.2 s + create 3.5 s ≈ 12.3 s. | The docs give about 12 s with the kits built, and about 75–95 s the first time for a kit set and size. |

### Task 2: Kits declare agent context `@2` only

**Files:**
- Modify: `kits/base/base.yaml`, `kits/tailnet/tailnet.yaml`, `kits/t3/t3.yaml`, `.ds9/kit/workbook.yaml`
- Create: `test/kits.test.ts`

**Interfaces:**
- Produces: `test/kits.test.ts` with `const KITS = ["kits/base/base.yaml", "kits/tailnet/tailnet.yaml", "kits/t3/t3.yaml", ".ds9/kit/workbook.yaml"]`, which Task 6 adds a test to.

- [ ] **Step 1: Write the failing test.**

```ts
test("every DS9 kit declares its agent context as @2 only", () => {
  for (const file of KITS) {
    const text = readFileSync(join(root, file), "utf8");
    assert.equal(text.includes("agent-context@1"), false, file);
    assert.equal(text.includes("agent-context@2"), true, file);
  }
});
```

- [ ] **Step 2: Run it.** `node --test test/kits.test.ts`. Expected: FAIL on `kits/base/base.yaml`.
- [ ] **Step 3: Edit each kit.** Remove the `agent-context@1` entry; the `@2` entry keeps `optional: true` and takes the `config:` block inline (no `&agent-context` anchor, no `*agent-context` alias). The content text is unchanged.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.** `git add kits/base/base.yaml kits/tailnet/tailnet.yaml kits/t3/t3.yaml .ds9/kit/workbook.yaml test/kits.test.ts`, `git commit -m "Declare each kit's agent context as @2 only"`.

### Task 3: A cloud create from a template sends the `claude` kit

**Files:**
- Modify: `src/cloud/api.ts`, `src/cloud/sdk.ts`, `src/cloud/backend.ts`, `test/fakes.ts`
- Test: `test/cloud.test.ts`

**Interfaces:**
- Produces:

```ts
// src/cloud/api.ts, on CloudApi
image(id: string): Promise<string | undefined>; // the image the sandbox runs from: "images/tmpl_…" for a cloud template. Undefined: none named.

// src/cloud/sdk.ts
type KitInput = NonNullable<Parameters<Sandboxes["create"]>[0]["kits"]>[number]; // or the SDK's own name for it
export function claudeKit(): KitInput;                        // Docker's bundled claude kit, exactly as kits.launch("claude") sends it
export function createInput(input: CloudCreate): Parameters<Sandboxes["create"]>[0]; // for image or imageRef; not for kit
```

`createInput` is `launchOptions(input)` plus `image` and `kits: [claudeKit()]` when `input.image` is set, or `imageRef` and no kits when `input.imageRef` is set. A sandbox made from an image alone has no kit applied and no Claude credential handling (`docs/spikes.md`, S3). `sdkApi().create` uses `client.kits.launch` for `kit` (as now) and `client.create(createInput(input))` otherwise. `sdkApi().image(id)` is `(await client.get(id)).core?.image`.

`claudeKit` is the one non-obvious body. The SDK keeps the kit's bytes private and `kits.launch` refuses an `image`, so capture what `launch` would send, once:

```ts
let claude: KitInput | undefined;
export function claudeKit(): KitInput {
  claude ??= (ClientKits.prototype.launch.call({ client: { create: (x: unknown) => x } } as never, "claude", {}) as unknown as { kits: KitInput[] }).kits[0]!;
  return claude;
}
```

`CloudBackend.create`'s kit refusal changes its text to: `the cloud can't build kits. On a laptop with sbx, build them into a template with ds9 kit build --push, then pass its name as the base`.

- [ ] **Step 1: Write the failing tests** in `test/cloud.test.ts`, and add `image(id)` to `FakeCloudApi` (an `images: Record<string, string>` map, recorded in `calls`).

```ts
test("claudeKit is the bundled claude kit as kits.launch sends it")         // ref { ref: "claude", kind: "sandbox" }; inline bytes parse as JSON whose manifest.name is "claude"
test("a create from a cloud template sends the claude kit inline with the image") // createInput({ ...base, image: "images/tmpl_x" }): image, kits [claudeKit()], and launchOptions' resources, platform, lifecycle, labels, network
test("a create from a public image sends no kit")                           // imageRef set, no kits key
test("kits are refused with the command that builds them")                  // replaces "kits are refused before anything is created": message names ds9 kit build --push
```

- [ ] **Step 2: Run** `node --test test/cloud.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** as above.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS, the import boundary test among them.
- [ ] **Step 5: Commit.** `git add src/cloud/api.ts src/cloud/sdk.ts src/cloud/backend.ts test/fakes.ts test/cloud.test.ts`, `git commit -m "Send the claude kit with a cloud create from a template"`.

### Task 4: Build a kit set into a cloud template

**Files:**
- Create: `src/local/kitset.ts`, `test/kitset.test.ts`
- Modify: `src/local/sbx.ts` (export the builder check), `src/types.ts` (`KitSet`), `src/core.ts` (`Deps.buildKits` only), `src/index.ts` (wire it)

**Interfaces:**
- Consumes: `CloudApi.list`, `CloudApi.image`, `CloudApi.remove` (Task 3); Task 1's L1, L2, L3, L4.
- Produces:

```ts
// src/types.ts
export interface KitSet { template: string; warnings: string[] } // template: "images/tmpl_…"

// src/local/sbx.ts
export const BUILDER = "ds9-builder";
export async function ensureBuilder(runner: Runner, step: string): Promise<void>; // `docker buildx inspect ds9-builder`, else create it with --driver docker-container. SbxBackend.create uses it too.

// src/local/kitset.ts
export const BUILD_LIMIT_MS = 30 * 60_000;
export const TEMPLATE = /^images\/tmpl_[A-Za-z0-9]+$/;
export function buildName(name: string): string; // `${name.slice(0, 35).replace(/-+$/, "")}-kit`
export async function buildKitSet(deps: { runner: Runner; api: CloudApi }, kits: string[], opts: { name: string }): Promise<KitSet>;

// src/core.ts, on Deps
// Builds the kits into a cloud template with sbx. name: the sandbox the build is for; the build sandbox is named from it.
buildKits?: (kits: string[], opts: { name: string }) => Promise<KitSet>;
```

`buildKitSet`, in order. Every failure is `Ds9Error("kits", …)`.
1. `validateName(buildName(opts.name))`. `ensureBuilder(runner, "kits")`.
2. Run `["sbx", "--cloud", "create", "--name", <build>, "--cpus", "2", "--memory", "4g", …L1's "--ttl", "1h", "--on-timeout", "delete" if L1 says yes, "claude", "--kit", k1, "--kit", k2, …]` with `{ env: { BUILDX_BUILDER: "ds9-builder" }, input: "", timeoutMs: BUILD_LIMIT_MS }`. The shape is fixed, so one kit set has one template whatever size a sandbox asks for (L4).
3. Find the build sandbox: the one row of `api.list()` whose `displayName` is `<build>`.
4. A non-zero exit: remove the sandbox if it is listed, then throw `sbx could not build the kits: <last 2000 characters of stderr, else stdout>` with `command` the argv joined, and `leftBehind: ["cloud sandbox <build>"]` only if a removal failed.
5. The template: `api.image(id)` (or L2's fallback). Not matching `TEMPLATE`: remove the sandbox and throw `<build> runs from <image or "no image">, not a cloud template, so the kits' template is not known`.
6. Remove the sandbox. A failure here is a warning, not a throw: `couldn't remove the build sandbox <build> (<why>). Remove it: ds9 rm <build> --force --cloud`.

`createDs9` passes `buildKits: (kits, o) => buildKitSet({ runner, api }, kits, o)` to `makeDs9` when it has a cloud API, and leaves it out otherwise.

- [ ] **Step 1: Write the failing tests** in `test/kitset.test.ts`, with `FakeRunner` and `FakeCloudApi`.

```ts
test("a build creates with sbx in the cloud on the claude agent with each kit, reads the template and removes the sandbox")
  // argv exactly as step 2 for kits ["/k/base", "/k/t3"] and name "ds9-a"; env BUILDX_BUILDER=ds9-builder; input ""; timeoutMs 1_800_000
  // returns { template: "images/tmpl_abc", warnings: [] }; FakeCloudApi.calls has remove of the build sandbox's id
test("the builder is made when it is missing, and not when it is there")
test("a failed sbx create removes the sandbox it made")       // exit 1, stderr "boom": step "kits", message "sbx could not build the kits: boom", leftBehind []
test("a failed sbx create that made nothing removes nothing") // no remove call
test("a build sandbox that can't be removed after a failure is left behind by name") // leftBehind ["cloud sandbox ds9-a-kit"]
test("an image that isn't a cloud template is an error, and the sandbox is removed")
test("a good build whose sandbox can't be removed gives the template and a warning") // warning text exactly as step 6
test("buildName keeps a name valid and ending in -kit")       // "ds9-live-abcde" -> "ds9-live-abcde-kit"; a 39-character name -> valid, <= 39, ends "-kit", no "--"
```

- [ ] **Step 2: Run** `node --test test/kitset.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** as above. `SbxBackend.create` calls `ensureBuilder(this.runner, "create")` in place of its own check; `test/local.test.ts` stays green unchanged.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.** `git add src/local/kitset.ts src/local/sbx.ts src/types.ts src/core.ts src/index.ts test/kitset.test.ts`, `git commit -m "Build a kit set into a cloud template with sbx"`.

### Task 5: Kits and layers on a cloud create

**Files:**
- Modify: `src/core.ts`, `src/cloud/index.ts` (only if a type export is needed)
- Test: `test/core.test.ts`, `test/layers.test.ts`

**Interfaces:**
- Consumes: `Deps.buildKits`, `KitSet` (Task 4); the backend's `images/` base route (Task 3); L6.
- Produces:

```ts
// src/core.ts
export interface Layer { /* as now, plus */ hosts?: string[] } // the hosts its kits allow. A restricted cloud create sends them in its policy: a kit's rules don't reach a sandbox the API makes.
export interface BuildOptions { kits?: string[]; layers?: string[]; name?: string } // name: the build sandbox is named from it; generated ("ds9-kits-xxxxx") when left out
export interface Ds9 { /* as now, plus */ buildKits(options: BuildOptions): Promise<{ template: string; kits: string[]; warnings: string[] }> }
export const NO_BUILDER = "the cloud can't build kits, and this entry has no sbx to build them. On a laptop with sbx, run ds9 kit build --push --kit <folder>, then pass the template it prints as --base";
function chooseLayers(layers: Record<string, Layer>, names: string[]): [string, Layer][]; // each after the ones it needs, each once; today's `add`, without the cloud refusal
```

Changes to `make`, in the order they happen:
1. The cloud refusal of a kit layer goes.
2. A clone asks `repoProject` to fetch on both sides (`{ fetch: true }`). `skipRepoKits` goes, and the "brought its own kits" warning is given in the cloud too: the build runs on this laptop.
3. With `where === "cloud"` and kits, before any listing: refuse `options.base` (`in the cloud, kits are built on Docker's claude agent, so --base can't be given with kits or a layer that brings them`), `arch === "amd64"` (`kits are built on this laptop, which makes arm64 templates, so --arch amd64 can't be given with kits in the cloud`), and a missing `deps.buildKits` (`NO_BUILDER`). All step `"create"`. Under L6's fallback, also refuse a restricted create whose layers include `tailnet`.
4. With `where === "cloud"` and `network === "restricted"`: each chosen layer's `hosts`, through `allowHost`, join `allow`, none twice. Kits other than the layers' (from `--kit` or the repo) add a warning: `a kit's network rules don't apply in the cloud, so the hosts these kits allow are not allowed in <name>: <kits as written>. Add them with --allow.`
5. After the name is chosen and before the upload is packed: `const built = await deps.buildKits(kits, { name })`, not raced against the signal (the build must remove its own sandbox). Then `if (aborted(signal)) throw notMade()`. The spec gets `base: built.template` and `kits: []`; `built.warnings` join the sandbox's warnings.

`buildKits` (the `Ds9` method): `side("cloud", "kits")` first; kits are `options.kits` then the chosen layers' kits, in `make`'s order; none: `Ds9Error("kits", "give kits to build: --kit, --tailnet or --t3")`; no `deps.buildKits`: `NO_BUILDER` with step `"kits"`; a given name is checked with `validateName`.

- [ ] **Step 1: Write the failing tests.** In `test/core.test.ts`, with a `buildKits` fake that records its calls and returns `{ template: "images/tmpl_x", warnings: [] }`:

```ts
test("a cloud create with kits builds them once and creates from the template") // buildKits called once with (["./k"], { name: "ds9-a" }); cloud spec base "images/tmpl_x", kits []
test("the build's warnings are the sandbox's warnings")
test("a build that fails fails the create, and nothing is made")              // rejects with the build's Ds9Error; no cloud create call
test("an interrupt during the build waits for it and makes nothing")         // abort while buildKits is pending, then resolve it: "interrupted before a sandbox was made"; no cloud create
test("kits in the cloud with --base, with --arch amd64, or with no builder, are refused before anything is made") // the three messages exactly; no list, build or create call
test("a cloud clone fetches its kits and builds them")                        // replaces "a local clone asks for the kits to be fetched, a cloud clone doesn't" and "a cloud clone through createDs9 fetches no kit"; asked [["a/b", undefined, { fetch: true }]]; the "brought its own kits" warning is given
test("a restricted cloud create with a kit of its own warns that its network rules don't apply")
test("buildKits builds --kit then the layers' kits and gives the template")
test("buildKits with no kits is refused, and createCloud's names ds9 kit build --push")

// test/kitset.test.ts
test("the Docker token never reaches sbx or a build error") // createDs9({ docker: { username: "u", token: "dckr_pat_SECRET" }, cloudApi, runner }).buildKits with a failing sbx: no runner argv or env, and no error text, holds it
```

In `test/layers.test.ts`, with layers `net` (kits `["/k/net"]`, hosts `["relay.example"]`) and `app` (needs `net`, kits `["/k/app"]`, hosts `["app.example:443"]`):

```ts
test("a cloud create with a layer builds the layers' kits in order")          // replaces "an unknown layer, and a kit layer in the cloud, are refused…" (keep the unknown-layer half): build kits ["/k/net", "/k/app"]
test("the layers' hosts go in a restricted cloud create's policy, and not in an open one or on the laptop") // allow ends ["relay.example:443", "app.example:443"]
test("a failed layer step on a cloud create removes the sandbox and tells the layers") // created throws: cloud remove called, each layer's removed called once
```

- [ ] **Step 2: Run** `node --test test/core.test.ts test/layers.test.ts test/kitset.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** as above. `makeDs9`'s default `buildKits` exists on every `Ds9`, so `createCloud` gets the `NO_BUILDER` refusal with no change to `src/cloud/index.ts`.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS, the import boundary test among them.
- [ ] **Step 5: Commit.** `git add src/core.ts test/core.test.ts test/layers.test.ts test/kitset.test.ts` (and `src/cloud/index.ts` if changed), `git commit -m "Build kits and layers on a cloud create"`.

### Task 6: Layers in a sandbox made from an image

**Files:**
- Modify: `src/tailnet/layer.ts`, `src/t3/layer.ts`, `src/index.ts`
- Test: `test/tailnet-layer.test.ts`, `test/t3-layer.test.ts`, `test/kits.test.ts`

**Interfaces:**
- Consumes: `Layer.hosts` (Task 5); `ensureService`, `DAEMON` (existing); L4, L5, L6.
- Produces:

```ts
// src/tailnet/layer.ts
export const TAILNET_HOSTS = ["tailscale.com:443", "*.tailscale.com:443", "acme-v02.api.letsencrypt.org:443"];
// src/t3/layer.ts
export const T3_HOSTS = ["github.com:443", "api.github.com:443", "downloads.claude.ai:443",                 // the base kit's
                         "release-assets.githubusercontent.com:443", "objects.githubusercontent.com:443"]; // the T3 kit's
export const T3_SETTINGS_FILE = "/home/agent/.t3/userdata/settings.json";
export const T3_SETTINGS = '{\n  "linkedEnvironmentsEnabled": true,\n  "guestSharingEnabled": true\n}\n'; // the T3 kit's `files` entry, word for word
```

A sandbox made from an image runs no kit startup commands and gets no kit `files` (S3, L5). So, only when `box.info.where === "cloud"` (on the laptop the kit's startup command is already starting the daemon, and a second start would race it):
- **tailnet `created`**: `ensureService(box, "tailnet", DAEMON, ["pgrep", "-x", "tailscaled"])`, then the login as now.
- **t3 `created`**, before `serve`: write `T3_SETTINGS` to `T3_SETTINGS_FILE` only when it is missing, with `sh -c 'test -e "$1" || { mkdir -p "$(dirname "$1")" && cat > "$1"; }' sh <file>` and the JSON on stdin; then `keep(box)`. A failure is a `Ds9Error("t3", …)`, as the other steps.

Both layers get `hosts`: `TAILNET_HOSTS` and `T3_HOSTS`.

- [ ] **Step 1: Write the failing tests.**

```ts
// test/tailnet-layer.test.ts
test("created in the cloud starts the daemon before the login, and on the laptop does not") // cloud: pgrep exit 1, then a run labelled "ds9 service: tailnet" with DAEMON, then tailscale status; local: no pgrep
test("the tailnet layer names its kit's hosts")
// test/t3-layer.test.ts
test("created in the cloud writes the settings when they are missing, and starts the server before serve") // stdin is T3_SETTINGS; a run labelled "ds9 service: t3"; both before `tailscale serve`
test("created in the cloud keeps settings that are there")  // the sh script's `test -e` exits 0: no write; asserted on the argv, the file path a positional
test("created on the laptop writes no settings and starts no server")
// test/kits.test.ts
test("each layer's hosts are the hosts its kits allow")
  // reads the `- host` lines under `network-policy` → `allow:` in kits/tailnet/tailnet.yaml, and in kits/base/base.yaml plus kits/t3/t3.yaml;
  // a host with no port gets ":443"; the sets equal TAILNET_HOSTS and T3_HOSTS
```

- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement** as above.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.** `git add src/tailnet/layer.ts src/t3/layer.ts src/index.ts test/tailnet-layer.test.ts test/t3-layer.test.ts test/kits.test.ts`, `git commit -m "Start the layers' daemons and name their hosts in a cloud create"`.

### Task 7: `ds9 kit build --push`, and `--t3` on `ds9 create --cloud`

**Files:**
- Modify: `src/cli/commands.ts`, `src/cli/output.ts` (`USAGE`)
- Test: `test/cli.test.ts`

**Interfaces:**
- Consumes: `Ds9.buildKits` (Task 5).
- Produces: the `kit` command; `USAGE` gains `  ds9 kit build --push [--kit K]... [--tailnet] [--t3] [--name N]` after the `create` lines.

- `ds9 kit build --push`: options `kit` (multiple), `tailnet`, `t3`, `name`, `push`, `json`. Positionals other than exactly `["build"]`: `UsageError("give a kit command: ds9 kit build --push")`. No `--push`: `UsageError("kit build needs --push: a create on the laptop builds its kits itself")`. It calls `ds9.buildKits({ kits?, layers?, name? })`, leaving out what isn't given. Text: `<template>\n`, warnings on stderr as `warningLine`. JSON: `{"template":"images/tmpl_…","kits":[…],"warnings":[…]}`.
- `create`: the check that the laptop has the T3 CLI runs for `--cloud` too (drop `options.where !== "cloud"` and its comment).

- [ ] **Step 1: Write the failing tests,** and add `buildKits` to `FakeDs9` (records its options, returns `{ template: "images/tmpl_x", kits: ["/k"], warnings: [] }`).

```ts
test("kit build --push prints the template, and with --json one line")
test("kit build passes --kit, --tailnet, --t3 and --name")      // { kits: ["./k"], layers: ["tailnet", "t3"], name: "ds9-x" }
test("kit build without --push, or with another word than build, is a usage error") // exit 2, the two messages
test("create --cloud --t3 is refused before anything is made when the laptop has no T3 CLI")
test("run --cloud --kit passes the kits")                         // RunOptions.where "cloud", kits ["./k"]
test("the usage lists kit build")
```

- [ ] **Step 2: Run** `node --test test/cli.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.** `git add src/cli/commands.ts src/cli/output.ts test/cli.test.ts`, `git commit -m "Add ds9 kit build --push and allow --t3 on a cloud create"`.

### Task 8: The live suite for cloud kits

**Files:**
- Modify: `test/live/live.test.ts`

**Interfaces:**
- Consumes: everything above. The suite's `liveName`, `ds9cli`, `environmentsAt`, `unlinkAt`, `removeEverywhere`, `runsOf`, `moveTo`, `settleOn`, `cleanUpMove`, and the GitHub check of "cloud: a sandbox made with --secret github is signed in to GitHub".

Every test also removes `<name>-kit` in its `finally` if `ds9 ls` lists it. No test removes a kit-set template: it is `sbx`'s cache, shared with real creates. (The story's live check removed its template at the end; with `sbx`'s cache that only makes the next create rebuild, so it is dropped.) The hourly sweep's renewals are not live-tested here: they act only near a limit (2 hours for the time limit, 7 days for a T3 link), and the existing unit tests and the sweep's own live test cover them for any cloud sandbox. Each test logs its timings with `t.diagnostic` so `docs/spikes.md` can record them.

```ts
cloudTest("cloud: kit build --push gives a template, and the same one again")
  // ds9 kit build --push --t3 --name <name> --json, twice: the same template, matching /^images\/tmpl_/, listed in `sbx --cloud template ls --json`; no <name>-kit left
liveTest("cloud: a restricted --t3 sandbox made in the cloud is linked, pushes, survives a stop and a start, and is unlinked when removed",
  { cloud: true, tailnet: true, t3: true },
  // ds9 create --cloud --t3 --restricted --secret github --repo dgoings/ds9 --name <name> --json: url set; one environment at it
  // the GitHub check passes in the sandbox; ds9 stop then ds9 start --cloud: the url answers 200 within 3 minutes, the same environmentId
  // runsOf(name, "--cloud") has two service runs; ds9 rm --cloud --force: no environment at the url, no tailnet node named <name>
  30 * MINUTE)
liveTest("cloud: a T3 sandbox made in the cloud moves to the laptop and keeps its link",
  { cloud: true, tailnet: true, t3: true },
  // create --cloud --t3; moveTo(name, "local"); settleOn(name, "local"); url answers 200 within 3 minutes; the same environmentId
  30 * MINUTE)
cloudTest("cloud: run with a kit builds it and runs in it")
  // ds9 run --cloud --kit ./.ds9/node --name <name> -- node --version: stdout "v26.13.1\n"
```

- [ ] **Step 1: Write the tests.** Run `npm test` (they skip without `DS9_LIVE=1`) and `npm run typecheck`. Expected: PASS.
- [ ] **Step 2: Commit.** `git add test/live/live.test.ts`, `git commit -m "Add live tests for kits and T3 in the cloud"`.
- [ ] **Step 3: The controller runs the suite:** `npm run test:live`. Every test passes. It records the timings (create with the template cached and not) in `docs/spikes.md` under "The live suite with cloud kits", checks `bin/ds9 ls` and `t3 environment list --json` for anything `ds9-live-`, and commits: `git add docs/spikes.md`, `git commit -m "Record the live suite with cloud kits"`.

### Task 9: The docs

**Files:**
- Modify: `docs/usage.md`, `docs/setup.md`, `README.md`, `skills/ds9-subagents/SKILL.md`

- `docs/usage.md`:
  - The "later plan" list (about line 37): drop "A sandbox with kits can't be created in the cloud yet".
  - `--tailnet` (about line 899) and `--t3` (about line 976, "Only on the laptop"): both work with `--cloud`. Say how: the kits are built into a cloud template on this laptop, the sandbox is made from it, and the layer starts its daemon and, for T3, links as on the laptop.
  - The clone section (about line 1107): in the cloud a repo's kits are fetched and built like `--kit`, with the same warning.
  - A new section `ds9 kit build --push`: what it prints (text and JSON), that `--base images/tmpl_…` then works from any entry, `createCloud` included, and that `sbx` caches the template.
  - "Kits in the cloud: what to know": the first build of a kit set takes about 90 s and a repeat about L7's time; a template is arm64, and so is its sandbox (so `--arch amd64` is refused with kits); the T3 kit takes the newest T3 when its template is built and keeps it, so for a newer T3 remove the template (`sbx --cloud template ls`, `sbx --cloud template rm <id>`); `sbx` and the Docker token must be signed in to the same Docker account; a kit's network rules don't apply in the cloud, so a restricted sandbox gets its layers' hosts and `--allow`; kit startup commands and files don't run there (the layers start their own daemons); L5's outcome on agent context; the sweep leaves kit-set templates alone; a Ctrl-C during the build waits for it.
  - The error list: `NO_BUILDER` and the three refusals of Task 5, word for word.
- `docs/setup.md`, section 13: the T3 example also shows `ds9 create --cloud --t3 --secret github --repo <owner/name>`, with the first-build time.
- `README.md`: the sentence on `--t3` says the sandbox can be made on the laptop or in the cloud.
- `skills/ds9-subagents/SKILL.md`, "Watching from T3 or a phone": replace "A T3 sandbox can't be created in the cloud…" with `ds9 create --cloud --t3 --secret github --repo owner/name --json` for a task that must outlast the laptop, and say the first build takes about 90 s.

- [ ] **Step 1:** `grep -n -i "can't take kits\|can't be created in the cloud\|kits are left out\|Only on the laptop" docs/usage.md docs/setup.md README.md skills/ds9-subagents/SKILL.md` lists every line to change. Make the changes.
- [ ] **Step 2:** Run the grep again. Expected: no output. Run `npm test` (the CLI usage test reads `USAGE`, not the docs). Expected: PASS.
- [ ] **Step 3: Commit.** `git add docs/usage.md docs/setup.md README.md skills/ds9-subagents/SKILL.md`, `git commit -m "Document kits and T3 in the cloud"`.
