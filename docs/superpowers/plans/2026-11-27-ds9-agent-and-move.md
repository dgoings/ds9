# DS9 Agent and Move Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run a headless Claude session in a sandbox that keeps going when the caller leaves, move a sandbox between the laptop and the cloud with its session, sweep idle and finished sandboxes, and reach a sandbox over the tailnet.

**Architecture:** A long process is a folder of files inside the sandbox (`/home/agent/.ds9/runs/<id>/`), written by a small fixed shell runner, so DS9 still keeps no database and a run can be read from any machine and after a move. The two backends differ in one new method, `spawn`, that starts a command and returns at once. `box.agent` is a long process that runs the Claude CLI. Move, sweep, the launchd job and the tailnet layer need `sbx` or the keychain, so they live outside the core (`src/local/`, `src/tailnet/`) and reach it as injected helpers, the way `project` and `snapshot` do today.

**Tech Stack:** Node 26, TypeScript run directly by Node, `node:test`, `@docker/sandboxes` 0.53.0, `sbx` 0.54.1, POSIX `sh` inside the sandbox, the Tailscale HTTP API through `fetch`.

**Spec:** `docs/superpowers/specs/2026-11-25-ds9-library-and-assistant-design.md`, section "DS9" (Library, Credentials, Network, CLI, Moves, Optional layers) and "Changes from the build". This is step 3 of its "Order of work". Evidence for every measured fact: `docs/spikes.md`. The Python code being ported: `ds9/move.py`, `ds9/sweep.py`, `ds9/launchd.py`, `ds9/tailscale_api.py`, `kits/tailnet/`, and their tests under `tests/`.

**In this plan:** `box.start` and long processes; `box.agent`, `box.agentRun` and `ds9 agent`; keeping a cloud sandbox's time limit ahead of a run that is going; reading a sandbox's network rules from outside and putting them back; the session carry; `box.move` and `ds9 move` in both directions; `ds9 sweep` and its launchd job; the tailnet layer and `ds9 serve`; the `ds9-subagents` skill on `ds9 agent`.

**Not in this plan** (step 4, "kits and T3 layer"): the harness kit split, `ds9 kit build --push` and cloud templates, kits on a cloud create (so the tailnet layer reaches the cloud only through a move), Docker's `claude` kit sent inline with an image, `box.publish`, `ds9.secrets.set`, the project file of a cloned repo, the T3 layer (`link`, `pair`), removing the Python code. Also left out: starting a cloud sandbox again and resuming its run after the cloud's 24-hour ceiling stopped it (the run reads `lost` and is resumed by hand), and `ds9 agent stop` (the library has `proc.signal`).

**Dylan's answers (2026-11-27), applied below:** the plan is run on one branch, one task at a time. `--model` is optional: `ds9 agent` uses `--model`, then `DS9_AGENT_MODEL`, and with neither the Claude CLI picks its own default. The skill is rewritten in place and today's T3 text is dropped (git keeps it). A cloud agent run must be able to outlive the sandbox's time limit: Task 1 measures renewal (C8), Task 3 renews at the start of a run, and Task 8's sweep renews while a run is going. A restricted sandbox that arrives open is stopped and the move fails. The sweep's rules stand.

**Workbook stories:** Tasks 2 to 4 close "Add box.agent and ds9 agent". Tasks 5 to 7 close "Add carry and ds9 move in both directions". Tasks 8 and 9 close "Port ds9 sweep and the launchd job". Tasks 10 and 11 close "Port the tailnet layer". Task 12 closes "Rewrite the ds9-subagents skill on ds9 agent".

## Global Constraints

- Work on the branch `ds9/agent-move`, cut from `main`. Add files to a commit by name, never `git add -A`: the checkout has unrelated uncommitted files.
- Node 26. Every `node` and `npm` command starts with `export PATH="$(ls -d ~/.local/share/nvm/v26.*/bin | tail -1):$PATH"`. The checks are `npm test` and `npm run typecheck`; both pass at the end of every task.
- Runtime dependency: `@docker/sandboxes` at exactly `0.53.0`, and nothing else.
- `src/cloud/` and `src/core.ts` and everything they import (`box.ts`, `backup.ts`, `names.ts`, `units.ts`, `netlog.ts`, `errors.ts`, `types.ts`, and the new `runs.ts` and `agent.ts`) must not import `node:child_process`, `node:fs`, `node:os`, `node:path`, or any file under `src/local/`, `src/cli/`, `src/tailnet/`, or `src/proc.ts`, `src/project.ts`, `src/snapshot.ts`. `test/cloud-imports.test.ts` enforces this: add `src/tailnet/` to its banned folders in Task 10.
- DS9 keeps no database. A run's record is files inside the sandbox. On the host DS9 writes only `.ds9/sandbox.json` (`ds9 net save`), and, for the sweep, `~/.ds9/sweep-ts.lock`, `~/.ds9/log/sweep-ts.log` and `~/Library/LaunchAgents/com.ds9.sweep-ts.plist`. `DS9_HOME` replaces `~/.ds9`.
- **Secrets.** No token or secret value appears in an error message, a log line, a file, a process's arguments, a plist, or `--json` output. The Claude token reaches one process as the environment variable `CLAUDE_CODE_OAUTH_TOKEN` and nowhere else. The Tailscale login key reaches a sandbox on stdin only. An environment variable reaches `sbx exec` by name (`-e KEY`), with its value in the child process's environment.
- `sbx secret ls` is run only as `sbx secret ls --service anthropic -q`, which prints names. No other `sbx secret` command, no `sbx login`, `sbx logout` or `sbx run claude`: a stored Claude sign-in in `sbx` overrides the token on the laptop.
- Never dump or list the keychain. Read one named item with `security find-generic-password -s <item> -w`, with a 15 second limit. The items: `ds9-docker-username`, `ds9-docker-pat`, `ds9-claude-token`, `ds9-tailscale-oauth-id`, `ds9-tailscale-oauth-secret`.
- Every string that reaches a shell script inside a sandbox is a positional argument (`sh -c SCRIPT name arg...`), never pasted into the script text. The scripts in this plan are fixed strings.
- DS9 never turns a file from inside a sandbox into network rules. Rules are read from outside: `sbx policy ls` on the laptop, the API in the cloud.
- A move, a sweep and the tailnet layer run on a laptop with `sbx`. `createCloud` (the `ds9/cloud` entry) has none of them, and says so in a `Ds9Error`.
- Every failure is thrown as `Ds9Error` with the step, the command or request, and `leftBehind`. An optional field with no value is left out of an object, never set to `undefined`: tests compare whole objects.
- Every CLI command prints text for a person and takes `--json`, which prints exactly one line of JSON on stdout. Success JSON is the bare data object; only errors use `errorJson`.
- A new `Backend` or `CloudApi` method gets a fake in `test/fakes.ts`. A new `Ds9` or `Box` method the CLI calls gets a matching method on `FakeDs9` in `test/cli.test.ts`. A new CLI command is a `Command { options, plan }`, an entry in `commands`, and a line in `USAGE`.
- Unit tests need no Docker, `sbx` or network. Live tests run only with `DS9_LIVE=1`, create only sandboxes named `ds9-live-<4 characters>`, and remove what they made in a `finally`, each by its explicit name.
- The Python CLI keeps working: nothing under `ds9/`, `tests/`, `bin/ds9`, `kits/harness/`, `kits/tailnet/` or `launchd/` changes. The TypeScript CLI is `bin/ds9t`; the docs write it as `ds9`.
- Source files import each other with the `.ts` extension. No `enum`, no `namespace`, no parameter properties.
- User-facing text is plain: short sentences, the same word for the same thing ("sandbox", "the laptop", "the cloud", "run"). Commit messages are one imperative sentence.

## Review Focus

Each line is a condition the spec implies and a person would hit. Each has a test in the task named.

1. **A restricted sandbox that arrives open after a move.** `sbx move` applies the far side's default when it can't resolve the kits, and the Docker account's default is Open. A sandbox that was restricted must not be left running open: the move stops with an error that names it. Task 7, and live in Task 13.
2. **The Claude token in something that is kept or printed:** the run's `meta.json`, a `Ds9Error` from a failed start, `ds9 agent status --json`, the launchd plist. Tasks 2, 3 and 9.
3. **A run whose sandbox was stopped, restarted or moved.** Its process is gone and its process number may belong to another process now. It must read as `lost`, never as `running`, and `wait` and `ds9 agent attach` must end. Task 2.
4. **A move that fails after `sbx move` worked.** Two copies exist. DS9 removes neither, and the error says which is the new one and what failed. Task 7.
5. **A prompt that starts with `-`, or is very long.** The first must not be read as a flag by the Claude CLI. The second fails inside Linux with an unreadable error at about 128 KB, so DS9 refuses it first and says what to do. Task 3.

---

### Task 1: Live checks, and open made explicit in the cloud

Eight facts the later tasks rest on have never been measured. This task measures them, writes them down, and makes one small code change that depends on the fifth. It needs `sbx`, the Docker account and the Claude token, so the session lead runs it, not a subagent without those.

**Files:**
- Create: `spikes/ts/s10-step3.mjs` (SDK checks), `spikes/ts/s10-step3.sh` (`sbx` checks)
- Modify: `docs/spikes.md` (new section "Checks for the agent and move plan (2026-11-27)"), `src/cloud/api.ts`, `src/cloud/sdk.ts`, `src/cloud/backend.ts`, `test/cloud.test.ts`, `test/fakes.ts`

**Interfaces:**
- Produces: a table headed **Decisions for the plan** at the end of the new `docs/spikes.md` section, one row per check id below, with the measured answer. Tasks 2, 3, 5, 7 and 13 read it. Also, when C5 passes:

```ts
// src/cloud/api.ts
export interface CloudCreate { /* as now */ open?: true }   // ask for every host by rule, not by the account's default
```

Rules for the scripts: sandboxes are named `ds9-live-c<n>` and removed at the end by explicit name. Secrets are read from the keychain into a variable and passed in a child's environment; nothing prints them. Before pasting any output into `docs/spikes.md`, search it for `sk-ant-`, `tskey-` and `dckr_pat_` and stop if one is there. Model each script on `spikes/ts/s2-claude.mjs` and `spikes/ts/s4-s5-roundtrip.sh`.

| Id | What to measure | How the plan uses it |
|---|---|---|
| C1 | On the laptop: `sbx exec <box> -- sh -c 'nohup "$@" >/dev/null 2>&1 </dev/null &' ds9-spawn sh -c 'sleep 90; echo done > /tmp/c1'`. Does `sbx exec` return at once? Is `/tmp/c1` there 100 seconds later, with no `sbx exec` running? | Yes: `SbxBackend.spawn` is as Task 2 writes it. No: Task 2 uses the fallback it names. |
| C2 | In the cloud: `sandbox.processes.start({ args: ["sh","-c","sleep 60; echo done > /tmp/c2"] })`. Does it return at once? Exit Node. From a new Node process 75 seconds later, is `/tmp/c2` there? Record `sandbox.effectiveFeatures.outputRetention`. | Yes: `sdkApi.spawn` is as Task 2 writes it. No: stop and tell Dylan; there is no laptop-free route. |
| C3 | In a local and a cloud sandbox: `claude -p --model claude-haiku-5-5 --output-format stream-json --verbose --permission-mode bypassPermissions -- "Reply with the single word: pong"`, stdin closed, token in the environment. Record each line's `type` and the field names of the first line and of the `result` line, and whether the first line names the model. Repeat with the prompt `- say pong`, with `--effort low`, and with no `--model` at all. | Task 3's parser reads only: a line is a JSON object; a line whose `type` is `result` has `result`, `session_id` and `is_error`; any line may carry `session_id`. If that does not hold, write what does. If `--` is refused, Task 3 puts the prompt straight after `-p` and refuses a prompt that starts with `-`. If the first line has no `model` field, `AgentStatus.model` is left out and Task 4 prints no `ds9: model` line. |
| C4 | `sbx secret ls --service anthropic -q` on the laptop: the exit code and what it prints with no Claude sign-in stored. | Task 3's check treats exit 0 with a non-empty output as "a sign-in is stored". |
| C5 | Through the API, create with `network: { policies: [{ mode: "denyAll", allowNetworks: ["**"] }] }`. Is it accepted? Does `curl https://example.org` give 200? Does `ds9 ls` show it as open? Does `ds9 net allow <box> example.com` still succeed, and example.org still answer afterwards? | All four yes: do steps 4 to 7 below. Any no: skip them and record why. |
| C6 | A full round trip of `ds9 create --name ds9-live-c6` (open): `sbx move ds9-live-c6 --to cloud --ttl 1h --on-timeout stop -f --name ds9-live-c6`, then back with `--to local`. At each stop record: `sbx ls --json` and `sbx --cloud ls --json` rows for the name (the status words, and how long the cloud copy stays "hibernating" or "stopping" after the move to local); `sbx policy ls --format json` rows for the sandbox on the laptop; `sbx --cloud policy ls ds9-live-c6 --format json` (the whole shape); whether `curl https://example.org` works on arrival, and after `sbx --cloud policy allow network --sandbox ds9-live-c6 '**'`; `sbx template ls --json` and `sbx --cloud template ls --json` rows whose name starts `moved-`; whether `sbx template rm --force <repository>:<tag>` and `sbx --cloud template rm --force <id>` remove one whose sandbox is gone. | Task 5 parses the two policy listings as recorded. Task 7 uses the status words, the wait, and the two removal commands as recorded. If `'**'` is refused in the cloud, Task 5's cloud `restore` leaves an open sandbox restricted and warns. |
| C7 | Make a cloud sandbox with `createCloud` (arm64, base `claude`), move it to the laptop, and run the C3 command in it. | Works: nothing more. Fails: Task 7's move to the laptop adds the warning it names. |
| C8 | Through the API, on a cloud sandbox made with a 10 minute time limit: call `renew` with 30 minutes and read `expiresAt` before and after. Is the new limit counted from now, or added to the old one? Can a renewal make the limit shorter? Call `renew` with 25 hours and record the error, word for word. Record the account's `defaultTtl` and `maxTtl` if the API gives them. Then make two more with the shortest limit the API takes (try 2 minutes) and a `sleep 600` run in each, one with `onTimeout: "keep"` and one with `"restart"`. After twice the limit, record each one's status and `expiresAt`, and whether the run reads `running`. | Counted from now and never shorter: Tasks 3 and 8 renew as written. Added to the old one: both pass the difference. Able to shorten: both renew only when the limit is sooner than what they want, which is what they do anyway. The refusal's text is what Task 3's warning and Task 8's failed action carry. `keep` and `restart` are recorded and no task uses them: the item for Dylan says what they did, because one of them may be the way to a run that outlives 24 hours with the laptop off. |

- [ ] **Step 1: Write the two scripts and run C1 to C8.** Remove every `ds9-live-c*` sandbox and every `moved-ds9-live-c*` template afterwards, each by explicit name, and check `sbx ls`, `sbx --cloud ls` and both template listings show none.
- [ ] **Step 2: Write the section in `docs/spikes.md`:** what was run, what came back, and the **Decisions for the plan** table. Mark anything that could not be measured as "not measured", with the reason.
- [ ] **Step 3: Commit.** `git add spikes/ts/s10-step3.mjs spikes/ts/s10-step3.sh docs/spikes.md && git commit -m "Record the live checks for the agent and move plan"`
- [ ] **Step 4 (only if C5 passed): Write the failing tests** in `test/cloud.test.ts`.

```ts
test("an open cloud sandbox asks for every host by rule", () => {
  assert.deepEqual(launchOptions({ ...base, open: true }).network, { policies: [{ mode: "denyAll", allowNetworks: ["**"] }] });
  assert.equal("network" in launchOptions(base), false);
});
test("create sends open for an open sandbox and the hosts for a restricted one", async () => {
  await backend.create({ ...spec, network: "open" }); assert.equal((api.calls.at(-1)![1] as CloudCreate).open, true);
  await backend.create({ ...spec, name: "ds9-b", network: "restricted", allow: ["a.io:443"] });
  const sent = api.calls.at(-1)![1] as CloudCreate; assert.equal("open" in sent, false); assert.deepEqual(sent.allowNetworks, ["a.io:443"]);
});
```

- [ ] **Step 5: Run them.** Run: `npm test`. Expected: the two new tests FAIL.
- [ ] **Step 6: Implement.** `CloudBackend.create` sets `open: true` when `spec.network === "open"`. `launchOptions` sends the policy above for `open`. The read-back of the mode after create stays.
- [ ] **Step 7: Run and commit.** Run: `npm test && npm run typecheck`. Expected: all pass. `git add src/cloud/api.ts src/cloud/sdk.ts src/cloud/backend.ts test/cloud.test.ts test/fakes.ts && git commit -m "Ask for an open network by rule in the cloud"`

### Task 2: Long processes

**Files:**
- Create: `src/runs.ts`, `test/runs.test.ts`
- Modify: `src/types.ts`, `src/local/sbx.ts`, `src/cloud/api.ts`, `src/cloud/sdk.ts`, `src/cloud/backend.ts`, `src/box.ts`, `src/index.ts`, `src/cloud/index.ts`, `test/fakes.ts`, `test/local.test.ts`, `test/cloud.test.ts`

**Interfaces:**
- Consumes: the C1 and C2 rows of Task 1's decisions table.
- Produces:

```ts
// src/types.ts
export interface SpawnOptions { cwd?: string; env?: Record<string, string> }
export interface Backend { /* as now, plus */
  spawn(name: string, argv: string[], opts?: SpawnOptions): Promise<void>;   // starts argv and returns without waiting. The process outlives this call and its caller.
}
// src/cloud/api.ts
export interface CloudApi { /* as now, plus */ spawn(id: string, argv: string[], opts: SpawnOptions): Promise<void> }

// src/runs.ts
export const RUNS = "/home/agent/.ds9/runs";
export type ProcState = { state: "running" } | { state: "exited"; exitCode: number } | { state: "lost" };
export type Signal = "TERM" | "KILL" | "INT" | "HUP";
export interface ProcInfo { id: string; kind: "process" | "agent"; label?: string; argv: string[]; cwd: string; startedAt: string }
export interface OutputPage { data: Uint8Array; next: number; end: boolean }   // next: the offset to pass as `from`. end: the file had no more at this read.
export interface StartOptions { label?: string; cwd?: string; env?: Record<string, string> }
export interface Target {                       // what a run needs from a sandbox. Box makes one; tests make one over the host's sh.
  name: string; runs: string;                   // runs: the folder that holds the run folders
  exec(argv: string[], opts?: ExecOptions): Promise<ExecResult>;
  spawn(argv: string[], opts?: SpawnOptions): Promise<void>;
}
export function newRunId(now?: Date, random?: () => string): string;   // "20261127t153000z-ab12": UTC time, then four random characters, so ids sort by time
export class Proc {
  readonly info: ProcInfo;
  get id(): string;
  state(): Promise<ProcState>;
  output(opts?: { stream?: "stdout" | "stderr"; from?: number; maxBytes?: number }): Promise<OutputPage>;   // from 0, at most 262144 bytes, unless given. maxBytes over 4194304 is refused.
  follow(opts?: { stream?: "stdout" | "stderr"; from?: number; pollMs?: number; signal?: AbortSignal }): AsyncIterable<Uint8Array>;   // pages until the run has ended and the output is read
  wait(opts?: { timeoutMs?: number; pollMs?: number }): Promise<ProcState>;   // resolves on exited or lost. Rejects Ds9Error("wait") at the timeout; the run goes on.
  signal(sig: Signal): Promise<void>;
}
export function startProc(target: Target, argv: string[], opts?: StartOptions & { kind?: "process" | "agent" }): Promise<Proc>;
export function getProc(target: Target, id: string): Promise<Proc>;      // Ds9Error("process", "no run <id> in <name>") when there is none
export function listProcs(target: Target): Promise<ProcInfo[]>;          // oldest first

// src/box.ts, on Box
start(argv: string[], opts?: StartOptions): Promise<Proc>;
process(id: string): Promise<Proc>;
processes(): Promise<ProcInfo[]>;
```

`Proc`, `ProcState`, `ProcInfo`, `OutputPage`, `Signal` and `StartOptions` are exported as types from `src/index.ts` and `src/cloud/index.ts`.

**The record.** A run is the folder `<runs>/<id>/` with these files: `meta.json` (the `ProcInfo`, one line, never the environment), `boot` (the machine's boot id), `pid`, `stdout`, `stderr`, and, once it has ended, `exit`. `startProc` makes the folder and `meta.json` with one `exec` (the JSON on stdin), then calls `target.spawn` with the runner, then reads the state every 200 ms for up to 10 seconds until it is no longer `starting`, and throws `Ds9Error("start", "the process did not start in <name>")` if it never is. An id is checked against `/^[a-z0-9-]{1,64}$/` before it is used in a path. The scripts, as fixed strings (`"$1"` is the run folder):

```sh
# PREPARE: sh -c PREPARE ds9-run <dir>          (meta.json on stdin)
umask 077; mkdir -p "$1" && cat > "$1/meta.json"
# RUNNER: sh -c RUNNER ds9-run <dir> <argv...>  (started by spawn, in the run's cwd, with the run's env)
d="$1"; shift; cat /proc/sys/kernel/random/boot_id > "$d/boot" 2>/dev/null; "$@" > "$d/stdout" 2> "$d/stderr" < /dev/null & echo $! > "$d/pid"; wait $!; echo $? > "$d/exit.tmp"; mv "$d/exit.tmp" "$d/exit"
# STATE: prints none | starting | running | lost | exited <code>
d="$1"; if [ ! -d "$d" ]; then echo none; elif [ -f "$d/exit" ]; then echo "exited $(cat "$d/exit")"; elif [ ! -f "$d/pid" ]; then echo starting; elif [ "$(cat "$d/boot" 2>/dev/null)" = "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)" ] && kill -0 "$(cat "$d/pid")" 2>/dev/null; then echo running; else echo lost; fi
# PAGE: sh -c PAGE ds9-run <dir> <stdout|stderr> <from + 1> <maxBytes>   prints the file's size, then base64
f="$1/$2"; [ -f "$f" ] || { echo 0; exit 0; }; wc -c < "$f"; tail -c "+$3" "$f" | head -c "$4" | base64
# SIGNAL: sh -c SIGNAL ds9-run <dir> <TERM|KILL|INT|HUP>
kill -"$2" "$(cat "$1/pid")"
# LIST: sh -c LIST ds9-run <runs>
for m in "$1"/*/meta.json; do [ -f "$m" ] && { cat "$m"; echo; }; done; true
```

`state()` reports `starting` as `running`. The boot id is what makes a run read as `lost` after the sandbox restarts or moves, even if another process has taken its number. Every record `exec` uses `cwd: "/"`. The command itself runs in `opts.cwd`, or the working folder. `signal` on a run that is not running throws `Ds9Error("signal", "<id> is not running in <name>")`. Base64 is decoded with `atob`, after removing whitespace.

**The backends.** `SbxBackend.spawn` runs `["sbx", "exec", ...("-w", cwd), ...("-e", KEY for each env key), name, "--", "sh", "-c", 'nohup "$@" >/dev/null 2>&1 </dev/null &', "ds9-spawn", ...argv]` with the env values in the runner's environment, `input: ""` and a 60 second limit; a non-zero exit is `Ds9Error("start", "sbx could not start the process in <name>: <detail>")`. If C1 failed, it starts that same `sbx exec` without the `nohup` wrapper as a detached host process that DS9 does not wait for (a `spawnDetached` beside `spawnRunner` in `src/proc.ts`), and `docs/usage-ts.md` says a local run then ends if that process is killed. `sdkApi.spawn` calls `sandbox.processes.start({ args, env, workingDir, label: "ds9" })` and drops the result. `CloudBackend.spawn` finds the sandbox by name and calls it through `call("start", ...)`.

**A sandbox that is not running.** `box.start`, `box.process` and `box.processes` throw `Ds9Error("process", "<name> is <status>. Start it first: ds9 start <name>")` when `box.info.status` is not `running`. They never start a stopped sandbox as a side effect.

- [ ] **Step 1: Write the failing tests.** `test/runs.test.ts` runs the real scripts on this machine: `hostTarget()` returns a `Target` whose `runs` is a new temp folder, whose `exec` runs the argv with `spawnRunner` (passing `input`), and whose `spawn` starts the argv as a detached child. `test/local.test.ts` and `test/cloud.test.ts` pin the argv and the SDK call.

```ts
test("a run records its output and its exit code", async () => {
  const p = await startProc(t, ["sh", "-c", "echo out; echo err >&2; exit 3"], { label: "x" });
  assert.deepEqual(await p.wait({ pollMs: 20 }), { state: "exited", exitCode: 3 });
  assert.equal(text(await p.output()), "out\n"); assert.equal(text(await p.output({ stream: "stderr" })), "err\n");
  assert.deepEqual(Object.keys(p.info).sort(), ["argv", "cwd", "id", "kind", "label", "startedAt"]);
});
test("output is paged by byte offset", async () => {
  const p = await startProc(t, ["sh", "-c", "printf abcdefghij"]); await p.wait({ pollMs: 20 });
  const a = await p.output({ maxBytes: 4 }); assert.equal(text(a), "abcd"); assert.deepEqual([a.next, a.end], [4, false]);
  const b = await p.output({ from: a.next, maxBytes: 100 }); assert.equal(text(b), "efghij"); assert.deepEqual([b.next, b.end], [10, true]);
});
test("a run with no output yet gives an empty page, not an error", async () => { /* sleep 5: output() is { data: empty, next: 0, end: true } */ });
test("follow yields everything and ends when the run ends", async () => { /* sh -c 'echo a; sleep 0.3; echo b' -> "a\nb\n" */ });
test("signal ends a running run, and its exit code is recorded", async () => {
  const p = await startProc(t, ["sleep", "60"]); assert.deepEqual(await p.state(), { state: "running" });
  await p.signal("TERM"); assert.deepEqual(await p.wait({ pollMs: 20 }), { state: "exited", exitCode: 143 });
  await assert.rejects(p.signal("TERM"), (e: Ds9Error) => e.step === "signal");
});
test("wait rejects at its timeout and the run goes on", async () => { /* sleep 60, wait({ timeoutMs: 100 }) rejects step "wait"; state is still running; then KILL */ });
test("a run whose process is gone reads as lost, and wait ends", async () => {      // Review Focus 3
  const p = await startProc(t, ["sleep", "60"]); const dir = `${t.runs}/${p.id}`;
  await kill(Number(await readFile(`${dir}/pid`, "utf8")), "KILL"); await unlinkWhenThere(`${dir}/exit`);   // as if the sandbox stopped: no exit file
  assert.deepEqual(await p.wait({ pollMs: 20 }), { state: "lost" });
});
test("a run from before a restart reads as lost even when its process number is alive", async () => {   // Review Focus 3
  const p = await startProc(t, ["sleep", "60"]); await writeFile(`${t.runs}/${p.id}/boot`, "another-boot\n");
  await writeFile(`${t.runs}/${p.id}/pid`, String(process.pid));   // a live process that is not the run
  assert.deepEqual(await p.state(), { state: "lost" });
});
test("the environment reaches the command and is not written down", async () => {    // Review Focus 2
  const p = await startProc(t, ["sh", "-c", "echo $TOKEN"], { env: { TOKEN: "s3cret" } }); await p.wait({ pollMs: 20 });
  assert.equal(text(await p.output()), "s3cret\n"); assert.equal((await readFile(`${t.runs}/${p.id}/meta.json`, "utf8")).includes("s3cret"), false);
});
test("getProc finds a run by id, refuses an id that is not one, and listProcs is oldest first", async () => {
  await assert.rejects(getProc(t, "../etc"), (e: Ds9Error) => e.step === "process"); await assert.rejects(getProc(t, "20260101t000000z-zzzz"), /no run/);
});
test("newRunId sorts by time", () => { assert.equal(newRunId(new Date("2026-11-27T15:30:00Z"), () => "ab12"), "20261127t153000z-ab12"); });
// test/local.test.ts
test("spawn backgrounds the command inside the sandbox and passes env by name", async () => {
  await sbx.spawn("ds9-a", ["sleep", "9"], { cwd: "/w", env: { TOKEN: "s3cret" } });
  assert.deepEqual(runner.calls[0]!.argv, ["sbx", "exec", "-w", "/w", "-e", "TOKEN", "ds9-a", "--", "sh", "-c", 'nohup "$@" >/dev/null 2>&1 </dev/null &', "ds9-spawn", "sleep", "9"]);
  assert.deepEqual(runner.calls[0]!.opts!.env, { TOKEN: "s3cret" });
});
test("a failed spawn names the sandbox and not the env value", async () => { /* code 125 -> Ds9Error step "start"; message and command lack "s3cret" */ });
// test/cloud.test.ts
test("spawn finds the sandbox by name and starts the process without waiting", async () => { /* api.calls: ["list"], ["spawn", "sandboxes/ds9-a", ["sleep","9"], { cwd: "/w" }] */ });
// test/core.test.ts
test("start on a stopped sandbox is refused and nothing is run", async () => { /* status "stopped": rejects step "process", message has "ds9 start ds9-a"; no exec, no spawn */ });
```

- [ ] **Step 2: Run them.** Run: `npm test`. Expected: the new tests FAIL (no `src/runs.ts`).
- [ ] **Step 3: Implement** `src/runs.ts`, the three `spawn` methods, the fakes (`FakeBackend.spawn` and `FakeCloudApi.spawn` record the call), and the three `Box` methods. `Box` builds its `Target` from its backend with `runs: RUNS`.
- [ ] **Step 4: Run them.** Run: `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit.** `git add src/runs.ts src/types.ts src/local/sbx.ts src/cloud/api.ts src/cloud/sdk.ts src/cloud/backend.ts src/box.ts src/index.ts src/cloud/index.ts src/proc.ts test/runs.test.ts test/fakes.ts test/local.test.ts test/cloud.test.ts test/core.test.ts && git commit -m "Add long processes: box.start, with the record kept in the sandbox"`

### Task 3: `box.agent`

**Files:**
- Create: `src/agent.ts`, `test/agent.test.ts`
- Modify: `src/box.ts`, `src/core.ts`, `src/index.ts`, `src/cloud/index.ts`

**Interfaces:**
- Consumes: `Target`, `Proc`, `startProc`, `getProc`, `listProcs` from Task 2; `Backend.renew` and `parseDuration` as `Box.renew` uses them today; the C3, C4 and C8 rows of Task 1's table.
- Produces:

```ts
// src/agent.ts
export interface AgentOptions {
  prompt: string; token: string;                                // both required
  model?: string;                                               // left out: the Claude CLI picks its own default, which changes with how the token arrives
  effort?: string; resume?: string; permissionMode?: string;    // permissionMode: "bypassPermissions" unless given
  cwd?: string; label?: string;
  ttl?: string;                                                 // cloud only: the least time the sandbox must have left when the run starts. "8h" unless given
}
export interface AgentMessage { type: string; [key: string]: unknown }   // one line of the CLI's stream-json output
export interface AgentStatus {
  run: string; state: "running" | "exited" | "lost";
  exitCode?: number; sessionId?: string; result?: string; isError?: boolean; error?: string;   // isError and error: only once it has ended
  model?: string;                                                                               // the model the CLI's first line names, when it names one
}
export class AgentRun {
  readonly proc: Proc;
  readonly warnings: string[];   // what went wrong before the run started and did not stop it. Box.agent adds to it.
  get id(): string;
  messages(opts?: { pollMs?: number; signal?: AbortSignal }): AsyncIterable<AgentMessage>;   // from the first line; ends when the run has ended and its output is read
  status(): Promise<AgentStatus>;
  wait(opts?: { timeoutMs?: number; pollMs?: number }): Promise<AgentStatus>;
}
export function agentArgv(o: AgentOptions): string[];
export function startAgent(target: Target, o: AgentOptions): Promise<AgentRun>;
export function getAgent(target: Target, id?: string): Promise<AgentRun>;   // no id: the newest agent run. Ds9Error("agent", "no agent run in <name>") when there is none.

// src/box.ts
export interface BoxTools { claudeSignIn?: () => Promise<boolean> }   // true: sbx has a stored Claude sign-in. Tasks 7 and 11 add fields.
// Box's constructor gains a last parameter: tools: BoxTools = {}
agent(o: AgentOptions): Promise<AgentRun>;
agentRun(id?: string): Promise<AgentRun>;

// src/core.ts
export interface Deps { /* as now, plus */ claudeSignIn?: () => Promise<boolean> }
```

`AgentRun`, `AgentOptions`, `AgentStatus` and `AgentMessage` are exported as types from both entry points.

**The command.** `agentArgv` gives `["claude", "-p", ...(model ? ["--model", model] : []), "--output-format", "stream-json", "--verbose", "--permission-mode", permissionMode ?? "bypassPermissions", ...(resume ? ["--resume", resume] : []), ...(effort ? ["--effort", effort] : []), "--", prompt]`. The token is not in it. The run is `startProc(target, argv, { kind: "agent", label, cwd, env: { CLAUDE_CODE_OAUTH_TOKEN: token } })`; the runner already closes stdin. The working folder is the default `cwd`, and a session resumes only from the folder it started in.

**Refused before anything runs,** each as `Ds9Error("agent", ...)`: an empty prompt or token; a `model` that is given and empty; on a local sandbox, a `ttl` (`a local sandbox has no time limit`); a prompt over 100,000 bytes (`the prompt is <n> bytes, and a command line takes about 128 KB. Write the task to a file in the sandbox and name the file in the prompt`); a `model`, `effort`, `resume` or `permissionMode` that starts with `-`; on a local sandbox, a stored sign-in (`sbx has a stored Claude sign-in, and it would be sent in place of your token. Remove it: sbx secret rm anthropic`). The sign-in check runs only when `box.info.where` is `local` and `tools.claudeSignIn` exists. `createDs9` wires it as: run `["sbx", "secret", "ls", "--service", "anthropic", "-q"]`; true when the exit code is 0 and the output is not empty.

**The time limit.** A cloud sandbox stops at its time limit, and every run in it stops too. So on a cloud sandbox `Box.agent` first makes sure the limit is at least `ttl` away, 8 hours unless given: when `info.expiresAt` is missing or sooner than that, it calls `backend.renew(name, parseDuration(ttl))`. A refused renewal does not stop the run. It becomes the warning `could not make <name>'s time limit <ttl>: <why>. The run stops when the sandbox does, at <expiresAt>` (the last sentence only when the time is known), and the warning holds no token. The cloud allows at most 24 hours from when a sandbox was made (measured 2026-11-01). Past that the sandbox is stopped, not removed: the run reads `lost`, and its session is resumed by hand after `ds9 start <box> --cloud`, which gives the sandbox a new limit.

**Reading the output.** Each line of the run's stdout is parsed as JSON; a line that doesn't parse, or isn't an object with a string `type`, is skipped. `sessionId` is the `session_id` of the last line that has one. The last line whose `type` is `result` gives `result` and `is_error`. `model` is the string `model` field of the first line, when it has one. `status()` reads the first 65,536 bytes and the last 524,288 bytes of stdout, and the whole of it only when the run has exited and neither part holds a `result` line. Once the run has ended, `isError` is true when there is no `result` line, or its `is_error` is true, or the exit code is not 0; with no `result` line, `error` is the last 2,000 characters of stderr. A `lost` run has `isError: true` and `error: "the sandbox stopped or moved while this ran"`.

- [ ] **Step 1: Write the failing tests.** They use `hostTarget()` from Task 2 with a fake `claude`: a shell script on a temp `PATH` that prints given stream-json lines.

```ts
test("the command with no model leaves the choice to the CLI", () => {
  assert.deepEqual(agentArgv({ prompt: "fix it", token: "tok" }),
    ["claude", "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--", "fix it"]);
});
test("status names the model the CLI reported", async () => { /* first line {"type":"system","subtype":"init","session_id":"s-1","model":"claude-sonnet-5-5"}, run started with no model: status().model is "claude-sonnet-5-5" */ });
test("a cloud run renews a time limit that ends too soon, and leaves a long one alone", async () => {
  /* Box over FakeBackend("cloud"). expiresAt 1 hour away: renews deepEqual [["ds9-a", 28_800_000]] before the spawn. expiresAt 9 hours away: no renew. ttl "12h" with 9 hours left: [["ds9-a", 43_200_000]]. */
});
test("a refused renewal is a warning, and the run still starts", async () => {
  /* backend.renew rejects "must not exceed 86400 seconds": the run starts; run.warnings is ["could not make ds9-a's time limit 8h: must not exceed 86400 seconds. The run stops when the sandbox does, at 2026-11-27T13:00:00Z"] */
});
test("a local run renews nothing, and a ttl on one is refused", async () => { /* no renew call; { ttl: "8h" } rejects /a local sandbox has no time limit/, no spawn */ });
test("the command names the model, closes on the prompt, and holds no token", () => {
  assert.deepEqual(agentArgv({ prompt: "fix it", model: "claude-sonnet-5-5", token: "tok" }),
    ["claude", "-p", "--model", "claude-sonnet-5-5", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--", "fix it"]);
  assert.deepEqual(agentArgv({ prompt: "- go", model: "m", token: "tok", effort: "low", resume: "abc", permissionMode: "plan" }).slice(-7),
    ["plan", "--resume", "abc", "--effort", "low", "--", "- go"]);                       // Review Focus 5
});
test("a run gives its messages, its result and its session id", async () => {
  fakeClaude(['{"type":"system","subtype":"init","session_id":"s-1"}', '{"type":"assistant","message":{"content":[{"type":"text","text":"pong"}]}}', '{"type":"result","result":"pong","session_id":"s-1","is_error":false}']);
  const run = await startAgent(t, { prompt: "ping", model: "m", token: "tok" });
  assert.deepEqual(await run.wait({ pollMs: 20 }), { run: run.id, state: "exited", exitCode: 0, sessionId: "s-1", result: "pong", isError: false });
  const types: string[] = []; for await (const m of run.messages({ pollMs: 20 })) types.push(m.type); assert.deepEqual(types, ["system", "assistant", "result"]);
});
test("the token is in the process's environment and in no file of the run", async () => {   // Review Focus 2
  /* fake claude prints {"type":"result","result":"$CLAUDE_CODE_OAUTH_TOKEN",...}: result is "tok-123". grep -r tok-123 over the run folder finds only stdout. */
});
test("status while it runs has the session id and no result", async () => { /* init line, then sleep: { run, state: "running", sessionId: "s-1" } */ });
test("a CLI that exits without a result is an error with the end of stderr", async () => { /* exit 1, stderr "boom": isError true, error "boom\n", no result */ });
test("a result marked is_error is an error", async () => {});
test("a line that is not JSON is skipped", async () => {});
test("a run whose process is gone is an error that says so", async () => { /* lost -> isError true, error /stopped or moved/ */ });
test("getAgent with no id is the newest agent run, and a plain process is not one", async () => {});
for (const bad of [{ prompt: "" }, { model: "" }, { token: "" }, { model: "-x" }, { effort: "-x" }, { resume: "-x" }, { permissionMode: "-x" }, { prompt: "x".repeat(100_001) }])
  test(`refused before anything runs: ${Object.keys(bad)[0]}`, async () => { /* rejects step "agent"; no exec, no spawn; the message never holds the token */ });
test("a stored sign-in stops a local run and not a cloud one", async () => {
  /* Box over FakeBackend("local") with tools.claudeSignIn = async () => true: rejects /sbx secret rm anthropic/, no spawn. where "cloud": claudeSignIn is not called. */
});
```

- [ ] **Step 2: Run them.** Run: `npm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** `src/agent.ts`, `Box.agent` and `Box.agentRun` (both refuse a sandbox that is not running, as Task 2's methods do), the renewal in `Box.agent` (the fake backend in `test/fakes.ts` records `renews` and can be told to refuse), the `tools` parameter, `Deps.claudeSignIn` passed into each `Box`, and its wiring in `createDs9`.
- [ ] **Step 4: Run them.** Run: `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit.** `git add src/agent.ts src/box.ts src/core.ts src/index.ts src/cloud/index.ts test/agent.test.ts test/core.test.ts test/fakes.ts && git commit -m "Add box.agent: a headless Claude run that outlives its caller"`

### Task 4: `ds9 agent`

**Files:**
- Modify: `src/cli/commands.ts`, `src/cli/main.ts`, `src/cli/output.ts`, `src/cli/credentials.ts`, `test/cli.test.ts`

**Interfaces:**
- Consumes: `Box.agent`, `Box.agentRun`, `AgentRun`, `AgentStatus` from Task 3; `box.network.blocked` and `newlyBlocked` as `ds9 exec` uses them.
- Produces:

```ts
// src/cli/credentials.ts
export function claudeToken(env: Record<string, string | undefined>, runner: Runner, platform?: string): Promise<string | undefined>;
// CLAUDE_CODE_OAUTH_TOKEN; else, on macOS, the keychain item ds9-claude-token (15 second limit); else undefined.
// src/cli/main.ts
export interface Io { /* as now, plus */ runner?: Runner }   // for the keychain; spawnRunner unless given
```

```
  ds9 agent <box> "<prompt>" [--model M] [--effort E] [--resume ID] [--permission-mode P] [--cwd DIR] [--ttl 8h] [--detach] [--cloud]
  ds9 agent status <box> [run] [--cloud]
  ds9 agent attach <box> [run] [--cloud]
```

Rules:

- A sandbox name starts with `ds9-`, so a first argument of `status` or `attach` is never a sandbox. A missing box or prompt, a second prompt, or a flag that doesn't belong to the form, is a usage error.
- **The model** is `--model`, else the environment variable `DS9_AGENT_MODEL` when it is set and not empty, else none: `model` is left out of the options and the Claude CLI picks its own default. While following, the first message that names a model prints `ds9: model <model>` on stderr, so a person sees which one ran.
- **`--ttl`** is passed on as `ttl`. The run's `warnings` go to stderr as `ds9: warning: <text>` as soon as the run has started, in every mode, and `--json` output carries them as `warnings` when there are any.
- With no token, `ds9 agent <box> "<prompt>"` fails with `ds9 agent: no Claude token. Run \`claude setup-token\`, then set CLAUDE_CODE_OAUTH_TOKEN or store it in the keychain item ds9-claude-token`, exit 1. `status` and `attach` need no token.
- **Following** (the default, and `attach`): each text block of an `assistant` message goes to stdout with a newline after it. Each tool use goes to stderr as `ds9: tool <name>`. When the run ends: `ds9: session <id>` on stderr, then one line per host refused during the run, in the form `ds9 exec` prints, then any warning. The exit code is 0 when `isError` is false, else 1, and then `ds9 agent: <error>` is on stderr when there is one.
- **`--json` while following** prints nothing until the end, then one line: `{ run, box, where, state, exitCode?, sessionId?, result?, isError, error?, blocked }`.
- **`--detach`** starts the run and returns: text `Started <run> in <box>. Follow it: ds9 agent attach <box> <run>` (with `--cloud` in the command for a cloud sandbox); JSON `{ run, box, where }`.
- **`status`** prints `<run>  <state>  session <id or ->`, with ` (exit <n>)` after `exited`, and the result on the next lines once it has ended. JSON is the `AgentStatus`. It exits 0 whatever the run's state.
- **Ctrl-C while following** stops the following and not the run: stderr gets `ds9: detached. <run> is still running in <box>: ds9 agent attach <box> <run>`, exit 130. `agent` joins `run` and `create` in the interrupt handler, and passes the signal to `messages`.

- [ ] **Step 1: Write the failing tests.** `FakeDs9`'s box gains `agent` and `agentRun`, which record their arguments and return a fake run with settable `messages` and `status`.

```ts
test("agent starts a run with the flags and the token from the environment", async () => {
  t.env.CLAUDE_CODE_OAUTH_TOKEN = "tok";
  assert.equal(await main(["agent", "ds9-a", "fix the test", "--model", "claude-sonnet-5-5", "--effort", "high", "--resume", "s-0", "--cwd", "/w", "--cloud"], t), 0);
  assert.deepEqual(t.ds9.got[0], ["ds9-a", "cloud"]);
  assert.deepEqual(t.ds9.agents[0], { prompt: "fix the test", model: "claude-sonnet-5-5", effort: "high", resume: "s-0", cwd: "/w", token: "tok" });
});
test("the model is --model, then DS9_AGENT_MODEL, then left to the CLI", async () => {
  t.env.CLAUDE_CODE_OAUTH_TOKEN = "tok"; t.env.DS9_AGENT_MODEL = "claude-haiku-5-5";
  await main(["agent", "ds9-a", "go", "--model", "m"], t); assert.equal(t.ds9.agents[0].model, "m");
  await main(["agent", "ds9-a", "go"], t); assert.equal(t.ds9.agents[1].model, "claude-haiku-5-5");
  t.env.DS9_AGENT_MODEL = ""; assert.equal(await main(["agent", "ds9-a", "go"], t), 0); assert.equal("model" in t.ds9.agents[2], false);
});
test("following says which model ran", async () => { /* first line { type: "system", subtype: "init", model: "claude-sonnet-5-5" }: stderr starts "ds9: model claude-sonnet-5-5\n" */ });
test("--ttl is passed on, and a start warning is printed and is in the JSON", async () => {
  /* ["agent", "ds9-a", "go", "--ttl", "12h", "--cloud", "--detach"]: agents[0].ttl is "12h". With t.ds9.run.warnings = ["w"]: stderr has "ds9: warning: w\n"; --json out is { run, box, where, warnings: ["w"] } */
});
test("following prints the text, the tools, the session and the refused hosts", async () => {
  t.ds9.run.lines = [{ type: "assistant", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use", name: "Bash" }] } }, { type: "assistant", message: { content: [{ type: "text", text: "Done." }] } }];
  t.ds9.run.ended = { run: "r1", state: "exited", exitCode: 0, sessionId: "s-1", result: "Done.", isError: false };
  t.ds9.blockedAnswers = [[], [{ host: "b.io:443", count: 1 }]];
  assert.equal(await main(["agent", "ds9-a", "go", "--model", "m"], t), 0);
  assert.equal(t.out, "Looking.\nDone.\n");
  assert.equal(t.err, "ds9: tool Bash\nds9: session s-1\nds9: refused b.io:443 (1). Allow it: ds9 net allow ds9-a b.io:443\n");
});
test("--json prints one line at the end and no token", async () => {
  /* JSON.parse(t.out) deepEqual { run: "r1", box: "ds9-a", where: "local", state: "exited", exitCode: 0, sessionId: "s-1", result: "Done.", isError: false, blocked: [...] }; t.out has one line and no "tok" */
});
test("a run that ends in an error exits 1 and says why", async () => { /* isError true, error "boom" -> 1, stderr ends "ds9 agent: boom\n" */ });
test("--detach returns the run id and reads no messages", async () => { /* out "Started r1 in ds9-a. Follow it: ds9 agent attach ds9-a r1\n"; --json { run, box, where } */ });
test("status prints the run, and with no run id asks for the newest", async () => { /* agentRun called with undefined; out "r1  exited (exit 0)  session s-1\nDone.\n"; status ds9-a r7 --json -> agentRun("r7"), the AgentStatus */ });
test("attach follows a run that is already there and needs no token", async () => {});
test("an interrupt while following detaches and leaves the run", async () => { /* io.signal aborts mid-stream: exit 130, stderr "ds9: detached. r1 is still running in ds9-a: ds9 agent attach ds9-a r1\n" */ });
test("no token is an error that says how to get one", async () => { /* env empty, keychain answers code 44: exit 1, /claude setup-token/, no agent call */ });
for (const bad of [["agent"], ["agent", "ds9-a"], ["agent", "ds9-a", "go", "again", "--model", "m"], ["agent", "status"], ["agent", "status", "ds9-a", "--model", "m"]])
  test(`usage error: ds9 ${bad.join(" ")}`, async () => { assert.equal(await main(bad, t), 2); });
test("the Claude token comes from the environment, then the keychain, then nothing", async () => { /* as dockerCredentials' test; the keychain call has timeoutMs 15000 */ });
```

- [ ] **Step 2: Run them.** Run: `npm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** the `agent` command, `claudeToken`, `Io.runner`, and the three `USAGE` lines above.
- [ ] **Step 4: Run them.** Run: `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit.** `git add src/cli/commands.ts src/cli/main.ts src/cli/output.ts src/cli/credentials.ts test/cli.test.ts && git commit -m "Add ds9 agent, with status and attach"`

### Task 5: A sandbox's network rules, read from outside and put back

**Files:**
- Modify: `src/types.ts`, `src/local/sbx.ts`, `src/cloud/backend.ts`, `src/index.ts`, `test/fakes.ts`, `test/local.test.ts`, `test/cloud.test.ts`, `test/fixtures/sbx-policy-ls.json`
- Create: `test/fixtures/sbx-cloud-policy-ls.json` (the listing Task 1 recorded for C6)

**Interfaces:**
- Consumes: the C6 row of Task 1's table: the shape of `sbx policy ls --format json` with kit rules in it, the shape of `sbx --cloud policy ls <box> --format json`, and whether the cloud takes `'**'`.
- Produces:

```ts
// src/types.ts
export interface Rules { open: boolean; hosts: string[] }   // hosts: every host the sandbox's own rules allow, without "**", sorted, none twice
export interface Backend { /* as now, plus */
  rules(name: string): Promise<Rules | undefined>;    // undefined: this side can't read them now. Any other failure rejects.
  restore(name: string, rules: Rules): Promise<void>; // makes the rules hold on a sandbox that has just arrived
}
// src/cloud/backend.ts: the constructor's options gain
cliRules?: (name: string) => Promise<Rules | undefined>;   // sbx --cloud policy ls, for a sandbox whose rules the API can't read
```

Rules:

- **`SbxBackend.rules`** runs `["sbx", "policy", "ls", "--format", "json"]` and takes the rows whose `applies_to` is `sandbox:<name>` and whose `decision` is `allow`. `open` is whether any of their `resources` is `**`. A listing that fails or doesn't parse rejects with `Ds9Error("rules", ...)`.
- **`SbxBackend.restore`**: for `open`, the two commands `create` runs for an open sandbox (move them into one private method both use). Then, when there are hosts, one `sbx policy allow network --sandbox <name> <hosts joined by commas>`.
- **`CloudBackend.rules`**: `api.allowed(id)`; when that is `undefined` (the API refuses once `sbx` has changed the rules) it asks `cliRules`, and gives `undefined` when there is none.
- **`CloudBackend.restore`** needs `cliAllow`; without it, `Ds9Error("restore", "putting rules back on a cloud sandbox needs sbx")`. It sends one allow that holds the hosts in force now (when the API can read them), `**` when `open`, and the hosts. With nothing to send it makes no call. If C6 found the cloud refuses `'**'`, it leaves `**` out and the caller's warning is `<name> was open and is restricted to its kits' hosts in the cloud. Allow what it needs: ds9 net allow <name> <host> --cloud`.
- `createDs9` wires `cliRules` to `sbx --cloud policy ls <name> --format json`, parsed as recorded.

- [ ] **Step 1: Write the failing tests.**

```ts
test("local rules are the sandbox's own allow rows, open when one is **", async () => {
  /* fixture: ds9-open-aaaa -> { open: true, hosts: [] }; ds9-closed-bbbb -> { open: false, hosts: ["example.org:443"] }; a sandbox with a kit row and a local row -> both hosts, sorted, once each; the global "all" rule is in none */
});
test("a policy listing that fails rejects, and is never read as no rules", async () => { /* code 1 -> Ds9Error step "rules" */ });
test("restore on the laptop opens with the two rules create uses, then allows the hosts in one argument", async () => {
  await sbx.restore("ds9-a", { open: true, hosts: ["a.io:443", "b.io:443"] });
  assert.deepEqual(runner.calls.map(c => c.argv.slice(2)), [["allow", "network", "--sandbox", "ds9-a", "**"], ["deny", "network", "--sandbox", "ds9-a", "localhost,host.docker.internal"], ["allow", "network", "--sandbox", "ds9-a", "a.io:443,b.io:443"]]);
});
test("restore of a restricted sandbox with no hosts runs nothing", async () => {});
test("cloud rules come from the API, and from sbx when the API can't read them", async () => { /* allowedHosts ["**", "a.io:443"] -> { open: true, hosts: ["a.io:443"] }; allowedHosts undefined + cliRules -> its answer; undefined + no cliRules -> undefined */ });
test("cloud restore sends the hosts in force with the new ones, once", async () => { /* in force ["k.io:443"], restore { open: false, hosts: ["a.io:443"] } -> cliAllow("ds9-a", ["k.io:443", "a.io:443"]) */ });
test("cloud restore without sbx is refused", async () => {});
```

- [ ] **Step 2: Run them.** Run: `npm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement,** with `FakeBackend.ruleSet: Rules | undefined` answering `rules` and `restore` recording its call.
- [ ] **Step 4: Run them.** Run: `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit.** `git add src/types.ts src/local/sbx.ts src/cloud/backend.ts src/index.ts test/fakes.ts test/local.test.ts test/cloud.test.ts test/fixtures/sbx-policy-ls.json test/fixtures/sbx-cloud-policy-ls.json && git commit -m "Read a sandbox's network rules from outside and put them back"`

### Task 6: The session carry

**Files:**
- Create: `src/local/carry.ts`, `test/carry.test.ts`

**Interfaces:**
- Consumes: `Box.exec`.
- Produces:

```ts
// src/local/carry.ts
export const CARRY = "/home/agent/.ds9/carry/claude.tgz";
export function pack(box: Pick<Box, "exec" | "info">): Promise<boolean>;          // true: an archive was made. false: there was nothing to pack.
export function transcripts(box: Pick<Box, "exec" | "info">): Promise<string[]>;  // every *.jsonl under ~/.claude/projects, as a path from ~/.claude, sorted
export function settle(box: Pick<Box, "exec" | "info">, before: string[], packed: boolean): Promise<{ missing: string[]; unpacked: boolean }>;
```

The pack script is the Python one (`ds9/move.py`, `PACK_SCRIPT`), unchanged: it packs the folders `projects sessions todos shell-snapshots statsig` that exist under `/home/agent/.claude`, prints `packed` or `none`, accepts tar's exit code 1 (a file changed while it was read) and fails on 2 or more. A failed pack throws `Ds9Error("carry", "could not pack the Claude folders in <name>: <detail>")`. `transcripts` runs `cd /home/agent/.claude 2>/dev/null && find projects -name '*.jsonl' 2>/dev/null | sort; true`. `settle` lists the arrival's transcripts. With none of `before` missing it removes the archive and returns. With some missing and `packed`, it runs the Python unpack script (`mkdir -p /home/agent/.claude && tar xzf <CARRY> -C /home/agent/.claude && rm -f <CARRY>`), lists again, and returns what is still missing. The archive stays when anything is still missing. Each `exec` has a 120 second limit and `cwd: "/"`.

- [ ] **Step 1: Write the failing tests.** Like the Python `ScriptTests`, the script tests run the real scripts on this machine against a temp folder standing in for `/home/agent` (the scripts take the home folder as `"$1"`; the constant passes `/home/agent`).

```ts
test("no Claude folder packs nothing", async () => { assert.equal(await pack(box), false); });
test("only the folders that exist are packed, over a stale archive, and unpack restores them", async () => {});
test("a Claude folder that can't be entered fails the pack", async () => { /* rejects step "carry" */ });
test("settle with every transcript there removes the archive and unpacks nothing", async () => {});
test("settle with one missing unpacks, and reports none missing after", async () => { /* delete one .jsonl after the pack: { missing: [], unpacked: true }, and the file is back */ });
test("settle with one missing and no archive reports it", async () => { /* packed false -> { missing: ["projects/-w/s.jsonl"], unpacked: false } */ });
```

- [ ] **Step 2: Run them.** Run: `npm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** `src/local/carry.ts`.
- [ ] **Step 4: Run them.** Run: `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit.** `git add src/local/carry.ts test/carry.test.ts && git commit -m "Port the session carry: pack, check and unpack the Claude folders"`

### Task 7: `box.move` and `ds9 move`

**Files:**
- Create: `src/local/templates.ts`, `src/local/move.ts`, `test/templates.test.ts`, `test/move.test.ts`, `test/fixtures/sbx-template-ls.json`, `test/fixtures/sbx-cloud-template-ls.json` (both as Task 1 recorded them)
- Modify: `src/box.ts`, `src/backup.ts`, `src/core.ts`, `src/index.ts`, `src/cli/commands.ts`, `src/cli/output.ts`, `test/backup.test.ts`, `test/core.test.ts`, `test/cli.test.ts`

**Interfaces:**
- Consumes: `Backend.rules` and `Backend.restore` (Task 5); `pack`, `transcripts`, `settle` (Task 6); `listProcs`, `getProc`, `getAgent` (Tasks 2 and 3); the C6 and C7 rows of Task 1's table.
- Produces:

```ts
// src/box.ts
export interface MoveOptions { to: Where; ttl?: string }   // ttl: the cloud time limit, "8h" unless given. Only for a move to the cloud.
export interface MoveReport {
  name: string; from: Where; to: Where;
  backedUp: string[]; skipped: string[];
  interrupted: { run: string; kind: "process" | "agent"; sessionId?: string }[];   // the runs the move stopped
  warnings: string[];
}
export interface BoxTools { /* as Task 3, plus */ move?: (box: Box, opts: MoveOptions) => Promise<{ box: Box; report: MoveReport }> }
// on Box
move(opts: MoveOptions): Promise<{ box: Box; report: MoveReport }>;   // without tools.move: Ds9Error("move", "a move runs on a laptop with sbx")

// src/core.ts
export interface Deps { /* plus */ move?: (box: Box, opts: MoveOptions) => Promise<{ info: BoxInfo; report: MoveReport }> }   // makeDs9 turns info into a Box

// src/backup.ts
export function backUp(box: Box, why?: { move: Where }): Promise<BackupReport>;

// src/local/templates.ts
export interface Template { where: Where; id: string; name: string; createdAt?: string }   // name: "moved-ds9-x-93e532cc". id: what `sbx template rm` takes.
export function movedTemplates(runner: Runner, where: Where): Promise<Template[]>;         // only names that start "moved-"
export function removeTemplate(runner: Runner, t: Template): Promise<void>;
export function sandboxOf(templateName: string): string | undefined;                       // "moved-ds9-x-93e532cc" -> "ds9-x"

// src/local/move.ts
export interface MoveParts { backUp: typeof backUp; pack: typeof pack; transcripts: typeof transcripts; settle: typeof settle; running: (box: Box) => Promise<MoveReport["interrupted"]> }
export function makeMover(deps: {
  runner: Runner; local: Backend; cloud: Backend | undefined;
  after?: (box: Box) => Promise<string[]>;     // run on the arrival, once its rules are back. Task 11 uses it.
  sleep?: (ms: number) => Promise<void>; parts?: Partial<MoveParts>;   // parts: the real ones unless a test gives its own
}): NonNullable<Deps["move"]>;
```

**Templates.** On the laptop a row of `sbx template ls --json` is `{ id, repository: "docker.io/library/moved-ds9-s9-93e532cc", tag: "latest", created_at }`: the name is the last part of `repository`, and the id to remove is `<repository>:<tag>` (two rows can share an `id`). The cloud row is as Task 1 recorded it, with a `tmpl_` id. Removal is `sbx template rm --force <id>`, with `--cloud` before `template` for a cloud one. `sandboxOf` takes off `moved-` and the last `-<hash>`.

**`backUp` for a move.** With `why.move`, the WIP commit message is `ds9: WIP before moving to the cloud` or `... to the laptop`; the refusal for files outside a Git checkout does not apply (they travel with the sandbox); and a failure's last sentence is `Nothing was moved. Fix that and retry.` in place of the `ds9 rm --force` advice. Without `why` it is unchanged.

**The steps.** "Here" is the side the sandbox is on, "there" is `opts.to`.

Refused before anything changes, each as `Ds9Error("move", ...)`:

1. `opts.to` is where it already is: `<name> is already in the cloud` / `on the laptop`.
2. No cloud backend: `the cloud isn't set up, and a move needs the Docker token`.
3. The far side can't be listed: `can't list <cloud|local> sandboxes (<why>), so nothing was moved`.
4. A sandbox of that name is running there: `<name> also exists <in the cloud|on the laptop> and is running. Remove one of them first: ds9 rm <name>` (with `--cloud` for a cloud one).

Then, in this order:

5. **Runs.** When the sandbox is running, note its runs that are `running`, with the session id of each agent run. A failure to read them is a warning.
6. **Back up:** `backUp(box, { move: to })`. It starts a stopped sandbox, as it does for `rm`.
7. **Rules:** `here.rules(name)`. `undefined` is the warning `couldn't read <name>'s network rules, so they were not put back. Check them: ds9 net <name>`. A rejection stops the move: `... so nothing was moved`.
8. **Sessions:** `transcripts(box)`, then `pack(box)`.
9. **Clear the far side:** a sandbox of that name there that is not running is what an earlier move left. Remove it with `there.remove(name)`.
10. **Move:** `["sbx", "move", name, "--to", to, "-f", "--name", name]`, with `"--ttl", <ttl>, "--on-timeout", "stop"` for the cloud, `input: ""`, a 30 minute limit. On a non-zero exit, list the far side again. Not there: `sbx could not move <name>: <detail>. Nothing was moved.` There, or the limit was hit: `sbx move did not finish cleanly: <detail>. The move may have happened. Check: ds9 ls`, with both copies in `leftBehind`.

Everything after this is "after the move". A failure there is `Ds9Error("move", "<name> is now <in the cloud|on the laptop>, but <step> failed: <detail>. The copy <on the laptop|in the cloud> was not removed.", { leftBehind: ["local sandbox <name>", "cloud sandbox <name>"] })`, and nothing is removed.

11. **Find it:** the far side's list, every 5 seconds for up to 120 seconds, until the name is there. Start it if it is not running.
12. **Sessions:** `settle(arrival, before, packed)`. Anything still missing is the warning `<n> session transcript(s) did not arrive in <name>. The packed copy is at /home/agent/.ds9/carry/claude.tgz in the sandbox.`
13. **Rules back:** `there.restore(name, rules)` when step 7 read them. Then read the far side's list once more. **If the rules were restricted and the arrival's network reads `open`, stop the arrival (`there.stop(name)`) and fail** with `<name> was restricted and arrived open <in the cloud|on the laptop>. It was stopped, and the copy <here> was not removed.`
14. **Layers:** `deps.after(arrival)`; its strings are warnings.
15. **Remove the source:** `here.remove(name)`. The cloud backend already waits out "hibernating". A failure is a warning that ends `Remove it: ds9 rm <name> --force` (with `--cloud` for a cloud one), not an error: the arrival is good.
16. **Templates:** every `movedTemplates(runner, from)` whose `sandboxOf` is this name, removed. Failures are warnings. The template the move just made on the arrival side backs the new sandbox and stays; Task 8's sweep takes it once that sandbox is gone.
17. Only if C7 failed, after a move to the laptop: read `sbx ls --json`, and when the arrival's `agent` is `shell` add the warning `<name> was made through the API, so sbx sees no agent in it. Claude did not run in such a sandbox when this was checked.`

**`ds9 move <box> --to cloud|local [--ttl 8h]`.** The source is on the other side from `--to`, so the command calls `ds9.get(name, <the other side>)`. Text: `Moved <name> to the cloud.` (or `to the laptop.`), then `Backed up: <path>` per checkout, then for each interrupted agent run on stderr `ds9: stopped agent run <run>. Resume it: ds9 agent <name> --resume <session> "<what to do next>"` (with `--cloud` after a move to the cloud; without a session id, `ds9: stopped run <run>`), then the warnings. `--json` prints the `MoveReport`. A missing or wrong `--to` is a usage error. Add the `USAGE` line `ds9 move <box> --to cloud|local [--ttl 8h]`.

- [ ] **Step 1: Write the failing tests.** `test/move.test.ts` uses two `FakeBackend`s, a `FakeRunner` whose answer to `["sbx", "move"]` adds the sandbox to the far fake and marks the near one stopped, and recording `parts`. `order` is the list of every part call, backend call and runner call, by name.

```ts
test("a move to the cloud runs its steps in order and removes the source last", async () => {
  const { info, report } = await move(box, { to: "cloud" });
  assert.deepEqual(order, ["cloud.list", "running", "backUp", "local.rules", "transcripts", "pack", "sbx move", "cloud.list", "settle", "cloud.restore", "cloud.list", "local.remove", "sbx template ls"]);
  assert.deepEqual(runner.calls.find(c => c.argv[1] === "move")!.argv, ["sbx", "move", "ds9-a", "--to", "cloud", "-f", "--name", "ds9-a", "--ttl", "8h", "--on-timeout", "stop"]);
  assert.equal(info.where, "cloud"); assert.deepEqual(report, { name: "ds9-a", from: "local", to: "cloud", backedUp: ["/home/agent/workspace"], skipped: [], interrupted: [], warnings: [] });
});
test("a move to the laptop passes no ttl and removes the cloud source", async () => {});
test("already there, no cloud, an unlistable far side, and a running twin are refused before anything changes", async () => { /* four cases: step "move"; order holds no backUp, no "sbx move" */ });
test("a stopped twin on the far side is removed before the move, after the backup", async () => { /* order: ... "backUp", ..., "cloud.remove", "sbx move" ... */ });
test("a failed backup means no move", async () => { /* parts.backUp rejects: rejects; no "sbx move" */ });
test("rules that can't be read are a warning, and rules that fail to read stop the move", async () => {});
test("a failed sbx move with nothing on the far side says nothing was moved", async () => { /* code 1: /Nothing was moved/, leftBehind [] */ });
test("an sbx move that hits its limit says the move may have happened", async () => { /* code 124: /may have happened/, both copies in leftBehind; no remove */ });
test("a restricted sandbox that arrives open is stopped, and the source is kept", async () => {     // Review Focus 1
  local.ruleSet = { open: false, hosts: ["a.io:443"] }; arrivesAs = "open";   // the fake sbx move adds the arrival with network "open"
  await assert.rejects(move(box, { to: "cloud" }), (e: Ds9Error) => /was restricted and arrived open/.test(e.message) && e.leftBehind.length === 2);
  assert.ok(order.includes("cloud.stop")); assert.equal(order.includes("local.remove"), false);
});
test("a failure after the move removes neither copy and names both", async () => {                 // Review Focus 4
  cloud.fail.restore = new Error("sbx: 500");
  await assert.rejects(move(box, { to: "cloud" }), (e: Ds9Error) => /ds9-a is now in the cloud, but putting its network rules back failed: sbx: 500/.test(e.message)
    && e.message.endsWith("The copy on the laptop was not removed.") && e.leftBehind.join() === "local sandbox ds9-a,cloud sandbox ds9-a");
  assert.equal(order.includes("local.remove"), false); assert.equal(order.includes("cloud.remove"), false);
});
test("missing transcripts, a source that won't go, and a template that won't go are warnings", async () => {});
test("the runs the move stopped are reported with their session ids", async () => {});
test("the after hook runs on the arrival, after the rules and before the source goes", async () => {});
// test/templates.test.ts
test("moved templates are found on both sides and removed by the id sbx takes", async () => { /* local fixture: one, id "docker.io/library/moved-ds9-s9-93e532cc:latest", name "moved-ds9-s9-93e532cc"; rm argv ["sbx","template","rm","--force",id]; cloud: ["sbx","--cloud","template","rm","--force","tmpl_..."] */ });
test("sandboxOf", () => { assert.equal(sandboxOf("moved-ds9-my-app-x7k2p-93e532cc"), "ds9-my-app-x7k2p"); assert.equal(sandboxOf("claude-code-docker"), undefined); });
// test/backup.test.ts
test("a backup for a move names the move, takes loose files in its stride, and says nothing was moved when it fails", async () => {});
// test/core.test.ts
test("box.move without a mover is refused, and with one returns a Box on the other side", async () => {});
// test/cli.test.ts
test("move finds the sandbox on the other side from --to and prints how to resume", async () => {
  t.ds9.moved = { name: "ds9-a", from: "local", to: "cloud", backedUp: ["/home/agent/workspace"], skipped: [], interrupted: [{ run: "r1", kind: "agent", sessionId: "s-1" }], warnings: ["w"] };
  assert.equal(await main(["move", "ds9-a", "--to", "cloud"], t), 0); assert.deepEqual(t.ds9.got[0], ["ds9-a", "local"]);
  assert.equal(t.out, "Moved ds9-a to the cloud.\nBacked up: /home/agent/workspace\n");
  assert.equal(t.err, 'ds9: stopped agent run r1. Resume it: ds9 agent ds9-a --cloud --resume s-1 "<what to do next>"\nds9: warning: w\n');
});
for (const bad of [["move"], ["move", "ds9-a"], ["move", "ds9-a", "--to", "mars"]]) test(`usage error: ds9 ${bad.join(" ")}`, async () => { assert.equal(await main(bad, t), 2); });
```

- [ ] **Step 2: Run them.** Run: `npm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** `createDs9` builds the mover with `makeMover({ runner, local, cloud })` and passes it as `Deps.move`. `FakeBackend` gains the `stop`/`restore` behaviour the tests use.
- [ ] **Step 4: Run them.** Run: `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit.** `git add src/local/templates.ts src/local/move.ts src/box.ts src/backup.ts src/core.ts src/index.ts src/cli/commands.ts src/cli/output.ts test/templates.test.ts test/move.test.ts test/backup.test.ts test/core.test.ts test/cli.test.ts test/fakes.ts test/fixtures/sbx-template-ls.json test/fixtures/sbx-cloud-template-ls.json && git commit -m "Add box.move and ds9 move, in both directions"`

### Task 8: `ds9 sweep`

**Files:**
- Create: `src/local/sweep.ts`, `test/sweep.test.ts`
- Modify: `src/types.ts`, `src/runs.ts`, `src/local/sbx.ts`, `src/core.ts`, `src/index.ts`, `src/cli/commands.ts`, `src/cli/output.ts`, `test/runs.test.ts`, `test/local.test.ts`, `test/cli.test.ts`

**Interfaces:**
- Consumes: `Template`, `movedTemplates`, `removeTemplate`, `sandboxOf` (Task 7); `Target` (Task 2); `Ds9.get`, `Box.stop`, `Box.remove`, `Box.renew`; the C8 row of Task 1's table.
- Produces:

```ts
// src/types.ts
export interface BoxInfo { /* as now, plus */ lastUsedAt?: string }   // local only: sbx's last_used_at
export interface SweepAction { kind: "renew" | "stop" | "remove" | "remove-source" | "remove-template"; name: string; where: Where; reason: string; done?: boolean; error?: string }
export interface SweepResult { actions: SweepAction[]; warnings: string[]; locked?: true }

// src/runs.ts
export function activity(target: Target): Promise<{ running: boolean; last?: string }>;   // is any run running, and when a run's files last changed (ISO time)

// src/core.ts
export interface Ds9 { /* as now, plus */ sweep(opts?: { dryRun?: boolean }): Promise<SweepResult> }   // makeDs9's own: Ds9Error("sweep", "a sweep runs on a laptop with sbx")

// src/local/sweep.ts
export const LIMITS = { idleStopHours: 4, stoppedMaxAgeHours: 72, leftoverMinAgeHours: 1, renewUnderHours: 2, renewToHours: 8 };
export const PYTHON_WORKER = /^ds9-[a-z0-9-]+-[a-z0-9]{4}$/;
export interface SweepState {
  local: BoxInfo[]; cloud: BoxInfo[] | undefined;                        // cloud undefined: the cloud isn't set up
  activity: Record<string, { running: boolean; last?: string } | { unknown: string }>;   // by name: for local running sandboxes idle past the limit by sbx's clock, and for cloud running sandboxes under 2 hours from their time limit
  templates: Template[];
}
export function planSweep(state: SweepState, now: Date, limits?: typeof LIMITS): { actions: SweepAction[]; warnings: string[] };
export function makeSweeper(deps: { ds9: Ds9; runner: Runner; home: string; now?: () => Date; pid?: number; alive?: (pid: number) => boolean }): Ds9["sweep"];
```

**Which sandboxes.** The sweep acts on a sandbox whose name starts with `ds9-` and does not match `PYTHON_WORKER`. The Python `ds9 sweep` owns that shape until the Python code is removed, and DS9's generated names end in five characters to stay out of it. A template is in scope when `sandboxOf` its name is.

**The plan** (`planSweep`, pure). Hours are whole hours, rounded down. "At the limit" counts.

- **renew:** a cloud sandbox that is `running`, whose `expiresAt` is under 2 hours away, and whose `activity` shows a run running. Reason: `a run is going, <N>m left`. Unknown activity is the warning `<name>: not renewing it: could not read its runs (<why>)`. A cloud sandbox with no run going is left to reach its limit. The job runs hourly, so each sandbox gets two tries before its limit.
- **stop:** a local sandbox that is `running`, whose `lastUsedAt` is at least 4 hours old, whose `activity` is known, has no run running, and has no `last` newer than 4 hours. Reason: `idle <N>h (limit 4h)`. Unknown activity is the warning `<name>: not stopping it: could not read its runs (<why>)`. A cloud sandbox is never stopped: its time limit does that.
- **remove:** a sandbox whose status is exactly `stopped`, with no sandbox of the same name on the other side, stopped for at least 72 hours: by `lastUsedAt` on the laptop, by `createdAt` in the cloud (a stopped cloud sandbox has no other clock, and it can't have run for more than 24 hours). Reason: `stopped <N>h (limit 72h)`. A missing time keeps it, with the warning `<name>: stopped, but its time is missing; not removing it`.
- **remove-source:** a stopped sandbox whose name is running on the other side, at least 1 hour old by the same clocks. Reason: `left by a move`. The same name running on both sides is the warning `<name> is running on both sides; leaving both`.
- **remove-template:** a `moved-` template at least 1 hour old with no sandbox of its name on its side. Reason: `left by a move`. An unknown age keeps it.
- Order: renewals, stops, removes, sources, templates. With `cloud` undefined, the plan is local only and warns `the cloud isn't set up, so cloud sandboxes and templates were not swept`.

**The run** (`makeSweeper`). It lists both sides with `ds9.list()`. If the cloud is set up and can't be listed, it throws `Ds9Error("sweep", "can't list cloud sandboxes (<why>), so nothing was swept")`: a move source can't be told from a finished sandbox without it. It reads `activity` (one `exec`) only for the local running sandboxes that are past the limit by `lastUsedAt` and the cloud running sandboxes under 2 hours from their time limit, so it never touches any other sandbox that is in use, and it reads the templates on both sides. A dry run stops there and returns the plan. A real run takes the lock `<home>/sweep-ts.lock` first: a file made with the exclusive-create flag, holding this process's number. If it exists and that process is alive, the result is `{ actions: [], warnings: ["another sweep is running"], locked: true }`; if that process is gone, the file is replaced. The lock is removed in a `finally`. Before each action the sweeper lists again and skips the action, with `error` set, when the sandbox is gone or its status has changed. `renew` is `box.renew("8h")`; a refusal, which is what the cloud's 24-hour ceiling gives, is that action's `error`, and the run then stops with the sandbox and reads `lost`. `stop` is `box.stop()`. `remove` is `box.remove()`, so the backup runs first and a failed backup skips that sandbox only. `remove-source` is `box.remove({ force: true })`: the live copy on the other side has the work. One failed action never stops the rest.

**`ds9 sweep [--dry-run]`.** One line per action: `stop ds9-x: idle 5h (limit 4h)`, with `renew`, `remove`, `remove move source` and `remove move template` for the other kinds; `[dry run] ` in front for a dry run; ` FAILED: <error>` after a failed one. Then `warning: <text>` lines. With nothing to do: `nothing to sweep`. `--json` prints the `SweepResult`. The exit code is 0 unless the sweep could not run. Add the `USAGE` line `ds9 sweep [--dry-run]`.

- [ ] **Step 1: Write the failing tests.** `at(h)` is an ISO time `h` hours before `now`, and `ahead(h)` one `h` hours after it. These carry over the cases of `tests/test_sweep.py` that still apply. Its cases about T3 threads, link renewal and tailnet nodes have no counterpart: idleness is read from runs, DS9 has no links, and Task 11 removes nodes on `rm`.

```ts
const now = new Date("2026-11-27T12:00:00Z");
const local = (name: string, status: BoxInfo["status"], usedHoursAgo?: number): BoxInfo => ({ name, where: "local", id: name, status, ...(usedHoursAgo === undefined ? {} : { lastUsedAt: at(usedHoursAgo) }) });
test("an idle running local sandbox is stopped, exactly at the limit too", () => {
  const s = state({ local: [local("ds9-a-aaaaa", "running", 4)], activity: { "ds9-a-aaaaa": { running: false } } });
  assert.deepEqual(planSweep(s, now).actions, [{ kind: "stop", name: "ds9-a-aaaaa", where: "local", reason: "idle 4h (limit 4h)" }]);
});
test("a recent use, a running run, a recent run, and unknown activity all keep it running", () => { /* four states; the last adds a warning */ });
test("a cloud sandbox is never stopped", () => {});
test("a cloud sandbox with a run going and under 2 hours left is renewed", () => {
  const s = state({ cloud: [{ name: "ds9-c-ccccc", where: "cloud", id: "sandboxes/sbx_1", status: "running", expiresAt: ahead(1.5) }], activity: { "ds9-c-ccccc": { running: true } } });
  assert.deepEqual(planSweep(s, now).actions, [{ kind: "renew", name: "ds9-c-ccccc", where: "cloud", reason: "a run is going, 90m left" }]);
});
test("no run going, 2 hours or more left, a stopped sandbox, and unknown activity are not renewed", () => { /* four states; the last adds a warning */ });
test("a sandbox stopped 72 hours is removed, 71 is kept, and a missing time is kept with a warning", () => {});
test("a stopped cloud sandbox is removed 72 hours after it was made", () => {});
test("only the status stopped is removable", () => { /* "stopping" and "other" get no action */ });
test("a running sandbox is never removed, however old", () => {});
test("a stopped copy of a sandbox that runs on the other side is a move source after an hour", () => { /* remove-source, not remove; under an hour: nothing */ });
test("the same name running on both sides is left alone with a warning", () => {});
test("a moved template with no sandbox is removed after an hour; one in use, a young one and an undated one are kept", () => {});
test("names in the Python worker shape, and names that are not ds9's, get no action", () => { /* ds9-app-ab12, other-thing, moved-ds9-app-ab12-93e532cc */ });
test("the order is renewals, stops, removes, sources, templates", () => {});
test("with no cloud set up the plan is local only and says so", () => {});
// the sweeper, over a FakeDs9-like double
test("a dry run takes no lock, changes nothing, and returns the same plan a real run acts on", async () => {});
test("a real run takes the lock, and a held lock means no action", async () => { /* lock file with a live pid -> { actions: [], warnings: ["another sweep is running"], locked: true } */ });
test("a lock left by a dead process is replaced, and the lock is removed after a failure", async () => {});
test("a cloud that can't be listed stops the sweep before any action", async () => { /* rejects step "sweep" */ });
test("removal goes through the backup, and a failed backup skips only that sandbox", async () => {});
test("a sandbox that started again between the plan and the action is not stopped or removed", async () => {});
test("activity is read only for sandboxes past the limit", async () => { /* a local sandbox used an hour ago and a cloud sandbox with 5 hours left get no exec */ });
test("a renewal asks for 8 hours, and a refused one fails alone", async () => { /* box.renew called with "8h"; when it rejects, that action has done false and the error, and the next action still runs */ });
// test/runs.test.ts
test("activity says whether a run is running and when one last changed", async () => {});
// test/local.test.ts
test("list carries last_used_at as lastUsedAt", async () => {});
// test/cli.test.ts
test("sweep prints one line per action, the failures and the warnings", async () => {
  t.ds9.swept = { actions: [{ kind: "stop", name: "ds9-a-aaaaa", where: "local", reason: "idle 5h (limit 4h)", done: true }, { kind: "remove-source", name: "ds9-b-bbbbb", where: "local", reason: "left by a move", done: false, error: "busy" }], warnings: ["w"] };
  assert.equal(await main(["sweep"], t), 0);
  assert.equal(t.out, "stop ds9-a-aaaaa: idle 5h (limit 4h)\nremove move source ds9-b-bbbbb: left by a move FAILED: busy\nwarning: w\n");
});
test("sweep --dry-run marks each line, and an empty sweep says so", async () => { /* "[dry run] stop ..."; "nothing to sweep\n" */ });
```

- [ ] **Step 2: Run them.** Run: `npm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** `createDs9` returns `{ ...ds9, sweep: makeSweeper({ ds9, runner, home }) }`, with `home` from `DS9_HOME` or `~/.ds9`. The `activity` script reads each run folder's state as Task 2's STATE does and the newest file time under the runs folder.
- [ ] **Step 4: Run them.** Run: `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit.** `git add src/local/sweep.ts src/types.ts src/runs.ts src/local/sbx.ts src/core.ts src/index.ts src/cli/commands.ts src/cli/output.ts test/sweep.test.ts test/runs.test.ts test/local.test.ts test/cli.test.ts && git commit -m "Add ds9 sweep: renew working cloud sandboxes, stop idle ones, remove finished ones and move leftovers"`

### Task 9: The hourly sweep job

**Files:**
- Create: `src/local/launchd.ts`, `test/launchd.test.ts`
- Modify: `src/cli/commands.ts`, `src/cli/output.ts`, `test/cli.test.ts`

**Interfaces:**
- Consumes: `Runner`; the `sweep` command from Task 8.
- Produces:

```ts
// src/local/launchd.ts
export const LABEL = "com.ds9.sweep-ts";     // the Python job keeps com.ds9.sweep
export function plist(o: { program: string; path: string; log: string; env: Record<string, string> }): string;
export interface Job { plistPath: string; plist: string; commands: string[][] }
export function installSweep(deps: { runner: Runner; home: string; uid: number; program: string; env: Record<string, string | undefined>; sleep?: (ms: number) => Promise<void> }, opts?: { dryRun?: boolean }): Promise<Job>;
export function uninstallSweep(deps: { runner: Runner; home: string; uid: number }, opts?: { dryRun?: boolean }): Promise<Job>;
```

Rules, ported from `ds9/launchd.py`:

- The plist: `Label` `com.ds9.sweep-ts`; `ProgramArguments` `[<program>, "sweep"]`, where `program` is the absolute path of this checkout's `bin/ds9t`; `StartInterval` 3600; `RunAtLoad` false; `StandardOutPath` and `StandardErrorPath` both `<home>/.ds9/log/sweep-ts.log`; `EnvironmentVariables` holds `PATH` (the installing shell's, because launchd's own has no `sbx` or Node 26) and `DS9_HOME` when it is set. **No other variable is copied:** not `DS9_DOCKER_TOKEN`, `DS9_DOCKER_USERNAME`, `CLAUDE_CODE_OAUTH_TOKEN` or the Tailscale ones. The job reads its credentials from the keychain. Every value is escaped for XML.
- Install: make `<home>/.ds9/log`, write the plist to `<home>/Library/LaunchAgents/com.ds9.sweep-ts.plist` through a temp file and a rename; if `launchctl print gui/<uid>/com.ds9.sweep-ts` exits 0, run `launchctl bootout gui/<uid>/com.ds9.sweep-ts`; then `launchctl bootstrap gui/<uid> <plist>`, tried up to 3 times, 1 second apart, only when it exits 5. Any other failure is `Ds9Error("install", ...)`.
- Uninstall: `bootout` if it is loaded, then delete the plist. A missing plist is fine.
- A dry run writes nothing and runs nothing, and returns what it would do.
- `ds9 sweep install [--dry-run]` prints `Installed and loaded <plist>. It runs ds9 sweep every hour. The log is ~/.ds9/log/sweep-ts.log`. `ds9 sweep uninstall [--dry-run]` prints `Removed <plist>`. A dry run prints the plist and each command. Anywhere but macOS both fail with `the sweep job is a macOS launchd job`. Add both to `USAGE`.

- [ ] **Step 1: Write the failing tests.** They use a temp folder as `home` and a `FakeRunner`.

```ts
test("the plist runs ds9 sweep every hour and logs to the ds9 log folder", () => {
  const x = plist({ program: "/src/ds9/bin/ds9t", path: "/opt/homebrew/bin:/usr/bin", log: "/Users/d/.ds9/log/sweep-ts.log", env: {} });
  for (const part of ["<string>com.ds9.sweep-ts</string>", "<string>/src/ds9/bin/ds9t</string>", "<string>sweep</string>", "<integer>3600</integer>", "<key>RunAtLoad</key>", "<false/>", "/Users/d/.ds9/log/sweep-ts.log", "/opt/homebrew/bin:/usr/bin"]) assert.ok(x.includes(part), part);
});
test("values are escaped for XML", () => { /* a path with & and < */ });
test("install copies PATH and DS9_HOME and no secret", async () => {                     // Review Focus 2
  const job = await installSweep({ ...deps, env: { PATH: "/p", DS9_HOME: "/h", DS9_DOCKER_TOKEN: "dckr_pat_x", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x", DS9_TAILSCALE_OAUTH_SECRET: "tskey-client-x" } });
  for (const secret of ["dckr_pat_x", "sk-ant-oat01-x", "tskey-client-x"]) assert.equal(job.plist.includes(secret), false);
  assert.ok(job.plist.includes("<key>DS9_HOME</key>"));
});
test("install writes the plist, makes the log folder, and bootstraps", async () => {});
test("a loaded job is booted out first", async () => {});
test("bootstrap is retried when it exits 5, gives up after three tries, and is not retried on another code", async () => {});
test("a dry run writes and runs nothing", async () => {});
test("uninstall boots out and removes the file, and a job that isn't loaded is not an error", async () => {});
test("ds9 sweep install and uninstall reach the job, and --dry-run prints what would happen", async () => {});
```

- [ ] **Step 2: Run them.** Run: `npm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** `src/local/launchd.ts` and the two sub-commands of `sweep`.
- [ ] **Step 4: Run them.** Run: `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit.** `git add src/local/launchd.ts src/cli/commands.ts src/cli/output.ts test/launchd.test.ts test/cli.test.ts && git commit -m "Add the hourly sweep job for the TypeScript ds9"`

### Task 10: The Tailscale client and the tailnet kit

**Files:**
- Create: `src/tailnet/api.ts`, `src/tailnet/credentials.ts`, `test/tailnet-api.test.ts`, `kits/ts/tailnet/tailnet.yaml`, `kits/ts/tailnet/tailnet.dockerfile`, `kits/ts/tailnet/scripts/ds9-tailscaled`, `kits/ts/tailnet/scripts/ds9-tailscale-login`, `test/tailnet-kit.test.ts`
- Modify: `test/cloud-imports.test.ts` (ban `src/tailnet/` from the core's imports)

**Interfaces:**
- Produces:

```ts
// src/tailnet/api.ts
export interface TailscaleCredentials { id: string; secret: string }
export interface TailnetNode { id: string; hostname: string; name: string }   // name: the full DNS name, no trailing dot
export class TailscaleApi {
  constructor(credentials: () => Promise<TailscaleCredentials>, fetchFn?: typeof fetch, now?: () => number);
  mintKey(): Promise<string>;                  // one use, good for 10 minutes, already approved, tagged tag:sbx
  nodes(host: string): Promise<TailnetNode[]>; // the tag:sbx devices that are this host
  free(host: string): Promise<string[]>;       // deletes each of them; the ids it deleted
}
// src/tailnet/credentials.ts
export function tailscaleCredentials(env: Record<string, string | undefined>, runner: Runner, platform?: string): Promise<TailscaleCredentials | undefined>;
// DS9_TAILSCALE_OAUTH_ID and DS9_TAILSCALE_OAUTH_SECRET; else, on macOS, the keychain items ds9-tailscale-oauth-id and ds9-tailscale-oauth-secret, each read with a 15 second limit; else undefined.
```

The client is `ds9/tailscale_api.py` ported, and `tests/test_tailscale_api.py` is the list of cases:

- Base `https://api.tailscale.com`. The token: `POST /api/v2/oauth/token`, form-encoded `client_id` and `client_secret`; kept until 60 seconds before `expires_in`. Requests carry it as a bearer token. The credentials are read on the first request, not before.
- `mintKey`: `POST /api/v2/tailnet/-/keys` with exactly `{"capabilities":{"devices":{"create":{"reusable":false,"ephemeral":false,"preauthorized":true,"tags":["tag:sbx"]}}},"expirySeconds":600}`; the answer's `key`. An answer with no key is an error that does not repeat the body.
- `nodes`: `GET /api/v2/tailnet/-/devices`; only devices whose `tags` hold `tag:sbx`; a match is `hostname === host`, or the first label of `name` matching `^<host, escaped>(-[0-9]+)?$` (a clash shows as `-1`).
- `free`: `DELETE /api/v2/device/<id, URL-encoded>` for each; 200, 202, 204 and 404 are success.
- Every failure is `Ds9Error("tailnet", "<METHOD> <path> answered <status>")`. Anything matching `tskey-[A-Za-z0-9_-]+`, the client secret, or the token is replaced by `<redacted>` in every message.

**The kit** is `kits/tailnet/` copied to `kits/ts/tailnet/` with the T3 parts taken out, so it publishes nothing by itself. It keeps: the Tailscale install and its version argument, the `ds9-tailscaled` startup hook, `ds9-tailscale-login`, the `/var/lib/tailscale` volume, `long-running@1`, the "Tailnet" agent-context text, and the network rules `tailscale.com`, `*.tailscale.com` and `acme-v02.api.letsencrypt.org`. It drops: the `servePort` argument and `DS9_T3_PORT`, the `ds9-t3-serve` hook, `ds9-t3-pair`, and the `settings.json` seed. `displayName` is `DS9 tailnet (no T3)`.

- [ ] **Step 1: Write the failing tests.** `test/tailnet-api.test.ts` gives the client a fake `fetch` that records each request.

```ts
test("the token request is form-encoded, and the token is kept until near its expiry", async () => {});
test("the key request has exactly the body Tailscale needs for a one-use tagged key", async () => {
  assert.deepEqual(JSON.parse(sent.at(-1)!.body), { capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: ["tag:sbx"] } } }, expirySeconds: 600 });
});
test("an answer with no key is an error that does not repeat the body", async () => {});
test("nodes match the host and its numbered clashes, and nothing that only looks like it", async () => { /* ds9-a, ds9-a-1 match; ds9-ab, ds9-a-b, an untagged ds9-a, and a host with regex characters do not */ });
test("free deletes every match, and a 404 is success", async () => {});
test("another status is an error with the method, the path and the status", async () => {});
test("no key, secret or token is in any error", async () => { /* a 500 whose body holds tskey-auth-abc, the secret and the token: none is in e.message */ });
test("credentials come from the environment, then the keychain, then nothing; each keychain read has a limit", async () => {});
// test/tailnet-kit.test.ts
test("the kit keeps tailscale and its three hosts, and has nothing of T3 in it", () => {
  const yaml = read("kits/ts/tailnet/tailnet.yaml");
  for (const part of ["tailscale.com", "*.tailscale.com", "acme-v02.api.letsencrypt.org", "ds9-tailscaled", "/var/lib/tailscale"]) assert.ok(yaml.includes(part), part);
  for (const file of ["tailnet.yaml", "tailnet.dockerfile", "scripts/ds9-tailscaled", "scripts/ds9-tailscale-login"]) assert.equal(/t3/i.test(read(`kits/ts/tailnet/${file}`)), false, file);
});
```

- [ ] **Step 2: Run them.** Run: `npm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** the client, the credentials reader and the kit.
- [ ] **Step 4: Run them.** Run: `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit.** `git add src/tailnet/api.ts src/tailnet/credentials.ts kits/ts/tailnet test/tailnet-api.test.ts test/tailnet-kit.test.ts test/cloud-imports.test.ts && git commit -m "Port the Tailscale client, and add a tailnet kit that publishes nothing by itself"`

### Task 11: Layers, the tailnet layer, and `ds9 serve`

**Files:**
- Create: `src/tailnet/layer.ts`, `src/tailnet/index.ts`, `test/tailnet-layer.test.ts`, `test/layers.test.ts`
- Modify: `src/core.ts`, `src/box.ts`, `src/index.ts`, `src/cli/commands.ts`, `src/cli/main.ts`, `src/cli/output.ts`, `package.json` (add the export `"./tailnet": "./dist/tailnet/index.js"`), `test/cli.test.ts`, `test/exports.test.ts`

**Interfaces:**
- Consumes: `TailscaleApi`, `tailscaleCredentials` (Task 10); `makeMover`'s `after` (Task 7).
- Produces:

```ts
// src/core.ts
export interface Layer {
  kits?: string[];                                              // kit folders a local create adds
  created?(box: Box): Promise<string[]>;                        // the last step of create. Its strings are warnings. A throw fails the create, which removes the sandbox.
  moved?(box: Box): Promise<string[]>;                          // on the arrival of a move
  removed?(info: BoxInfo, twin: boolean): Promise<string[]>;    // after a removal. twin: a sandbox of that name may still be on the other side.
}
export interface Deps { /* plus */ layers?: Record<string, Layer> }
export interface CreateOptions { /* plus */ layers?: string[] }
// src/box.ts
export interface RemoveReport { /* plus */ warnings?: string[] }       // left out when there are none
export interface BoxTools { /* plus */ removed?: (info: BoxInfo) => Promise<string[]> }
// src/tailnet/layer.ts
export function tailnetLayer(deps: { api: () => Promise<TailscaleApi | undefined>; kit: string; sleep?: (ms: number) => Promise<void> }): Layer;
export function serve(box: Box, port: number): Promise<string>;         // serves the port over HTTPS on the tailnet; the URL
// src/index.ts
export interface Ds9Options { /* plus */ tailnet?: { credentials: () => Promise<TailscaleCredentials | undefined>; fetch?: typeof fetch } }
```

**Layers in the core.** `create` refuses a layer it doesn't have: `no layer named <x>`. A layer's `kits` go after the caller's. In the cloud a layer with kits is refused: `the <x> layer needs a kit, and a cloud create can't take kits yet. Create it on the laptop and move it: ds9 move <name> --to cloud`. After `create`'s own last step each asked-for layer's `created` runs, inside the same clean-up as the other steps. `box.remove` calls `tools.removed` after the backend's removal; `makeDs9` builds it to list the other side (an unlistable or missing other side counts as a twin) and call every layer's `removed`. `createDs9` passes `after: box => <every layer's moved>` to `makeMover`. Each layer decides for itself whether a sandbox is its own: DS9 keeps no record of which layers a sandbox has.

**The tailnet layer.**

- `created(box)`: wait for `tailscaled` (run `tailscale status --json` every 3 seconds for up to 180 seconds until `BackendState` is one of `Running`, `NeedsLogin`, `NeedsMachineAuth`, `Stopped`; `NoState` and `Starting` mean wait). If it is `Running`, stop there. Otherwise `api.free(name)`, then `api.mintKey()`, then `box.exec(["ds9-tailscale-login", name], { input: key, timeoutMs: 120_000, cwd: "/" })`. The key is on stdin and nowhere else. A failure throws `Ds9Error("tailnet", "the tailnet login failed in <name>: <detail>")`, with any `tskey-` text replaced by `<redacted>`. With no credentials it throws `no Tailscale OAuth client. Set DS9_TAILSCALE_OAUTH_ID and DS9_TAILSCALE_OAUTH_SECRET, or add the keychain items ds9-tailscale-oauth-id and ds9-tailscale-oauth-secret. The client needs the devices:core and auth_keys scopes and the tag tag:sbx.`
- `moved(box)`: `sh -c 'command -v tailscale >/dev/null'`; a non-zero exit means the sandbox has no tailnet, and it returns nothing. Otherwise the same login as `created` (the login state is a volume and does not travel), and then, when `/home/agent/.ds9/tailnet-serve` holds a port number from 1 to 65535, it serves that port again. Its failures are warnings, since the move itself worked.
- `removed(info, twin)`: nothing when `twin` is true or there are no credentials. Otherwise `api.free(info.name)`; a failure is the warning `the tailnet node for <name> was not removed: <why>`.
- `serve(box, port)`: the port must be a whole number from 1 to 65535. It runs `tailscale serve --bg --https=443 http://127.0.0.1:<port>`, writes the port to `/home/agent/.ds9/tailnet-serve`, reads `Self.DNSName` from `tailscale status --json`, and returns `https://<that name without its last dot>`.

**The CLI.** `ds9 create --tailnet` passes `layers: ["tailnet"]`. `ds9 serve <box> <port> [--cloud]` prints the URL, or `{ name, port, url }`. `main` always gives `createDs9` a `tailnet` option whose credentials come from `tailscaleCredentials(io.env, runner)`, read only when a layer needs them. Add `[--tailnet]` to the create line of `USAGE` and the line `ds9 serve <box> <port> [--cloud]`.

- [ ] **Step 1: Write the failing tests.**

```ts
// test/layers.test.ts
test("a layer's kits are added, and its created step runs last", async () => {});
test("an unknown layer, and a kit layer in the cloud, are refused before anything is made", async () => {});
test("a layer whose created step throws removes the sandbox", async () => {});
test("remove tells each layer, with twin true when the name is still on the other side or the other side can't be listed", async () => {});
test("a layer's warnings on removal are in the report, and the field is left out when there are none", async () => {});
// test/tailnet-layer.test.ts
test("created waits for tailscaled, frees the name, and logs in with the key on stdin only", async () => {
  backend.execAnswers = [status("NoState"), status("NeedsLogin"), ok];
  await layer.created!(box);
  assert.deepEqual(apiCalls, ["free ds9-a", "mintKey"]);
  const login = backend.calls.filter(c => c[0] === "exec").at(-1)!;
  assert.deepEqual(login[2], ["ds9-tailscale-login", "ds9-a"]); assert.equal((login[3] as ExecOptions).input, "tskey-auth-one");
  assert.equal(JSON.stringify(backend.calls.map(c => c[2])).includes("tskey-auth-one"), false);
});
test("a sandbox whose tailscaled is already running is not logged in again", async () => { /* no free, no mintKey */ });
test("tailscaled that never answers is an error before any Tailscale call", async () => {});
test("a failed login names the sandbox and never the key", async () => { /* stderr holds the key: message has <redacted> */ });
test("no credentials is an error that says how to add them", async () => {});
test("moved does nothing in a sandbox without tailscale, and logs in and serves the saved port in one with it", async () => {});
test("removed frees the node, skips a twin, is silent without credentials, and warns when the delete fails", async () => {});
test("serve checks the port, serves it, saves it, and returns the https URL", async () => {
  backend.execAnswers = [ok, ok, { exitCode: 0, stdout: '{"Self":{"DNSName":"ds9-a.tail1234.ts.net."}}', stderr: "" }];
  assert.equal(await serve(box, 3000), "https://ds9-a.tail1234.ts.net");
  assert.deepEqual(backend.calls[0]![2], ["tailscale", "serve", "--bg", "--https=443", "http://127.0.0.1:3000"]);
  for (const bad of [0, 65536, 1.5, NaN]) await assert.rejects(serve(box, bad), (e: Ds9Error) => e.step === "serve");
});
// test/cli.test.ts
test("create --tailnet asks for the layer, and serve prints the URL", async () => {});
```

- [ ] **Step 2: Run them.** Run: `npm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** `createDs9` builds `layers: { tailnet: tailnetLayer({ api, kit: <this package's kits/ts/tailnet> }) }` when `options.tailnet` is given. `src/tailnet/index.ts` exports `serve`, `tailnetLayer`, `TailscaleApi` and `tailscaleCredentials`.
- [ ] **Step 4: Run them.** Run: `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 5: Commit.** `git add src/tailnet/layer.ts src/tailnet/index.ts src/core.ts src/box.ts src/index.ts src/cli/commands.ts src/cli/main.ts src/cli/output.ts package.json test/layers.test.ts test/tailnet-layer.test.ts test/cli.test.ts test/exports.test.ts && git commit -m "Add layers, the tailnet layer and ds9 serve"`

### Task 12: The `ds9-subagents` skill on `ds9 agent`

**Files:**
- Modify: `skills/ds9-subagents/SKILL.md` (rewritten in place. Today's T3 text is dropped, as Dylan chose; git keeps it.)

**Interfaces:**
- Consumes: the commands of Tasks 4, 7, 8 and 11, as `docs/usage-ts.md` and `bin/ds9t --help` show them.

Use the `superpowers:writing-skills` skill for this task: run its baseline scenario before writing, and the same scenario after. Nothing outside the checkout is touched: Dylan's installed skill is a link to `skills/ds9-subagents`, so the new text is live for him when this branch merges.

What the new skill must say, in its own words:

- **When.** A task that needs the project's environment or isolation, must go on when the laptop sleeps, or that Dylan asked to run in a sandbox. Otherwise use ordinary subagents.
- **The commands,** each with `--json`: `ds9t create [--cloud] --repo owner/name` (or `--upload`), `ds9t agent <box> "<task>" --detach` (with `--model <model>` only when the task or Dylan names one, and `--ttl` for a cloud run expected to take more than 8 hours), `ds9t agent status <box>`, `ds9t agent attach <box>`, `ds9t move <box> --to cloud`, `ds9t ls`, `ds9t rm <box>`. What each prints, and that the run id and the session id from `agent` are what to keep.
- **One sandbox per task.** Reuse one only for a follow-up on the same task, with `--resume <session id>`.
- **The task text:** run long commands in the foreground with a timeout; finish with the final answer, never with "waiting for"; push work on a branch and open a pull request; never put a secret in a task.
- **A long cloud run.** The cloud stops a sandbox at its time limit, 24 hours after it was made at the most. The run then reads `lost`: `ds9t start <box> --cloud`, then resume the session.
- **Checking.** Don't poll in a loop. Start detached, do other work, and read `agent status` when there is a reason to. A run that reads `lost` was stopped by a stop or a move: resume the session, do not start the task again.
- **Before re-running a task,** check `agent status` for a run that is still going, so a task is not run twice.
- **When Dylan is leaving, or the laptop will sleep:** `ds9t move <box> --to cloud`, then resume each stopped agent run with the line the move prints.
- **Afterwards:** `ds9t rm <box>` once the work has landed. It pushes unsaved work first. If that fails it removes nothing: report why and leave the sandbox. Never pass `--force` unless Dylan says the work can be lost.
- **Never:** remove a sandbox to make room, run `ds9t sweep` without `--dry-run` unless asked, or invent a workflow the project doesn't have.

- [ ] **Step 1: Run the baseline.** With no `ds9-subagents` skill loaded, give a fresh subagent this scenario and record what it does: "Run the test suite of owner/name in a DS9 sandbox with a Claude agent, then tell me when it is done. I'm closing the laptop in ten minutes." It may only print the commands it would run.
- [ ] **Step 2: Write the new skill over the old one.**
- [ ] **Step 3: Run the scenario again with the new skill.** Expected: it creates one sandbox, starts the agent with `--detach`, moves the sandbox to the cloud before the laptop closes and resumes the session, never passes `--force`, and puts no token in the task. Fix the skill until it does.
- [ ] **Step 4: Commit.** `git add skills/ds9-subagents/SKILL.md && git commit -m "Rewrite the ds9-subagents skill on ds9 agent"`

### Task 13: The live suite and the docs

**Files:**
- Modify: `test/live/live.test.ts`, `docs/usage-ts.md`, `README.md`, `docs/spikes.md`, `docs/superpowers/specs/2026-11-25-ds9-library-and-assistant-design.md` (rows in "Changes from the build"), this plan (a closing section "Changes made while building")

**Interfaces:**
- Consumes: everything above. Needs `sbx`, the Docker account, the Claude token, and for the last test the Tailscale OAuth client.

Each test follows the file's rules: a sandbox named by `liveName()`, removed in a `finally` by that name, skipped with a reason when a credential is missing. The Claude token comes from `claudeToken(process.env, spawnRunner)` and is never printed. Agent tests use `claude-haiku-5-5` and a one-word prompt.

- [ ] **Step 1: Add the live tests.**

| Test | What it proves |
|---|---|
| a long process, local | `box.start(["sh","-c","echo a; sleep 20; echo b"])`; a second `createDs9()` finds it with `box.process(id)`, pages its output, and `wait` gives exit 0. A `sleep 300` ends with `signal("TERM")` and exit 143. |
| a long process, cloud | the same through `createCloud`, with the first client dropped before the second reads. |
| an agent run, local | `box.agent` with a prompt to reply `pong`; `wait` gives `result` matching `/pong/i` and a session id; a second run with `resume` and "What did you reply?" gives the same session id. Skipped when `sbx` has a stored sign-in. |
| an agent run, cloud, picked up later | `ds9 agent --detach --cloud --json`, then `ds9 agent attach --cloud --json` from a new process: the result and the session id. This is the story's check, short of closing the laptop. |
| a move there and back with a session | local sandbox, an agent session that is told a word; `ds9 move --to cloud`; resume the session there and get the word back; `ds9 move --to local`; resume again. After each move: one sandbox of that name, on the right side, and `ds9 ls` shows it open. |
| a restricted sandbox stays restricted through a move | `--restricted --allow example.com`; after the move to the cloud, `curl https://example.org` is refused and `https://example.com` answers; the same after the move back. (Review Focus 1) |
| a run across a move | a `sleep 300` run reads `lost` after the move, and the move's report lists it. (Review Focus 3) |
| a sweep dry run | `ds9 sweep --dry-run --json` with a live sandbox running: no action names it. |
| a cloud run keeps its sandbox alive | a cloud sandbox made with `--ttl 30m`; `ds9 agent --cloud --detach --ttl 2h` moves its `expiresAt` to about 2 hours away. With that run still going and the sweep's limits set to renew under 3 hours, a sweep renews it. |
| an agent run with no model | `ds9 agent` with no `--model` and no `DS9_AGENT_MODEL` gives a result, and `status --json` names a model. |
| the tailnet layer | `ds9 create --tailnet`; `tailscale status` in it is `Running`; start `python3 -m http.server 3000` as a run, `ds9 serve <box> 3000`; the URL answers 200 from the laptop within 90 seconds; after `ds9 rm`, `TailscaleApi.nodes(name)` is empty. Skipped without the OAuth client or without Tailscale on the laptop. |

- [ ] **Step 2: Run the unit suite.** Run: `npm test && npm run typecheck`. Expected: all pass, the live tests skipped.
- [ ] **Step 3: Run the live suite.** Run: `npm run test:live`. Expected: every live test passes or is skipped with its stated reason. Fix what fails in the code, with a unit test first where one can show it. Afterwards `sbx ls`, `sbx --cloud ls` and both template listings show no `ds9-live-` name.
- [ ] **Step 4: Run the closing-the-laptop check by hand, once.** Start a cloud agent run with `--detach` on a task that takes about three minutes, sleep the laptop for five, wake it, and run `ds9 agent attach`. Expected: the result and the session id. Write the outcome in `docs/spikes.md`. If Dylan has to do the sleeping, say so and leave this step for him.
- [ ] **Step 5: Write the docs.** `docs/usage-ts.md`: sections for `ds9 agent` (the token, the three ways the model is chosen, detach, status, attach, what `lost` means, and the time limit of a cloud run: what renews it, the 24-hour ceiling, and how to resume after it), `ds9 move` (what travels, what stops, how to resume), `ds9 sweep` and the job (what it stops and removes, the names it leaves to the Python sweep, the log), `ds9 create --tailnet` and `ds9 serve` (the keychain items, the policy the tailnet needs, that it is local-create only for now), and the library calls for each. `README.md`: the command list. `docs/spikes.md`: what the live suite measured that was not known. The spec's "Changes from the build": one row for each thing this plan did that the spec's text does not say (the run record as files, `lost`, the sweep's rules and its renewals, the renewal at the start of a cloud run, layers, the stop-on-open rule of a move). This plan: "Changes made while building", listing every difference between the plan and the code.
- [ ] **Step 6: Commit.** `git add test/live/live.test.ts docs/usage-ts.md README.md docs/spikes.md docs/superpowers/specs/2026-11-25-ds9-library-and-assistant-design.md docs/superpowers/plans/2026-11-27-ds9-agent-and-move.md && git commit -m "Add the live checks for agent, move, sweep and tailnet, and document them"`

## Changes made while building

Every place the code differs from the text above, by task. Each entry says
what the plan said, what was built, why, and what it costs if the call is
wrong. Items marked "for Dylan" are calls he has not yet seen.

### Across tasks

- **The fake's failure switch.** The plan left it to the implementer. Built:
  `FakeBackend` has a `fail` map from a method name to an `Error`, which
  Task 7's tests use as `cloud.fail.restore`. Cost if wrong: one test helper.

### Task 1

- **C1 failed, so `SbxBackend.spawn` is the fallback.** The plan: an
  `sbx exec` that backgrounds the command with `nohup` inside the sandbox.
  Built: `sbx exec [-w cwd] [-e KEY]... <name> -- <argv>` started as a
  detached process on the laptop (`spawnDetached` in `src/proc.ts`). It
  resolves once the child has started and rejects when it can't start. Why:
  a laptop sandbox stops about 30 seconds after its last `sbx exec` ends, and
  the process inside dies with it. Cost: a laptop run ends when that laptop
  process is killed or the laptop sleeps. `docs/usage-ts.md` says so.
- **The "Start it first" refusal is for cloud sandboxes only.** The plan:
  `box.start`, `process`, `processes`, `agent` and `agentRun` refuse any
  sandbox that is not running, with `ds9 start <name>`. Built: only a cloud
  one, and the command in the message has `--cloud`. Why: a stopped laptop
  sandbox is its idle state, and `sbx exec` starts it, as `ds9 exec` already
  does. Cost: reading a run's status starts a stopped laptop sandbox, which
  stops again by itself 30 seconds later.
- **`sdkApi.renew` carries the server's words.** The plan said nothing. Built:
  the error holds `error.decoded.raw.message`. Why: the SDK's own message is
  only `failedPrecondition`. Cost: none.
- **C8's `keep` and `restart` were measured with a 60 minute limit,** not 2
  minutes. Why: the cloud refuses those words under its minimum. Cost: none;
  no task uses them. For Dylan: at the limit they kept the sandbox running
  and moved the limit a day ahead, which may be the way to a run that
  outlives 24 hours with the laptop off.

### Task 2

- **A failed start does not read `running` forever.** The plan's STATE
  printed `starting` whenever there was no `pid`. Built: STATE prints `lost`
  when there is no `pid` and `boot` is there and differs from the machine's.
  `startProc` removes the run folder when the spawn rejects or the start
  wait gives up, and names in `leftBehind` what it couldn't remove. Why: the
  spec wants a run that is gone to read `lost`, and `wait` to end. Cost: one
  script line.
- **The runner writes `pid` through a rename.** The plan wrote it in place.
  Built: `pid.tmp`, then `mv`, as for `exit`. Why: STATE could read an empty
  `pid`. Cost: none.
- **`meta.json` is written as a file, not through stdin** (found in Task 11).
  The plan: PREPARE makes the folder and `cat > meta.json` from stdin. Built:
  PREPARE only makes the folder, and the record goes through a new
  `Target.write`, which `Box` wires to the backend's `writeFile`. Why: the
  cloud's exec takes no stdin, so every cloud run's record was empty; the
  fakes hid it. Cost: none seen; `writeFile` is measured on both sides.
- **The start wait is an internal option,** `startWaitMs` (10,000 unless
  given). It counts tries, not elapsed time (see "Left for later").
- `sdkApi.spawn` has no unit test. The SDK call was measured live in C2,
  and the live suite's cloud process test covers it.

### Task 3

- `src/agent.ts` also exports `checkAgent`, which `Box.agent` runs before it
  looks at the sandbox, and `src/cloud/sdk.ts` has `serverMessage`.
- The refusal of a `ttl` on a laptop sandbox reads `a local sandbox has no
  time limit: --ttl is for a cloud sandbox`; the plan had only the first half.

### Task 4

- **Start warnings are in the JSON while following.** The plan's JSON for a
  followed run had no `warnings`. Built: `warnings` when there are any, as
  for `--detach`. Why: review found a refused renewal vanished under
  `--json`. Cost: none.
- `agent attach` lists only the hosts refused since the attach began.
- `agent status` in text shows no error for a failed or lost run; only
  `--json` has it.
- `--` after `agent` is a usage error. So is a flag given with an empty value
  (seen in the code: `--model is empty: give it a value or leave it out`).
- `Io.runner` also reads the Docker credentials, not only the Claude token.
- With `--json`, Ctrl-C while following prints the error object with step
  `interrupted`.

### Task 5

- A cloud `restore` of a restricted sandbox with no hosts makes no call at
  all, not even the read of the hosts in force.
- `createDs9`'s `cliRules` rejects with step `rules` when `sbx` fails.
- `parseCloudRules` is exported from `src/local/sbx.ts`. `SbxBackend` has a
  private `openUp` that `create` and `restore` share.
- C6 found the cloud takes `**`, so the warning for an open sandbox left
  restricted was not built.

### Task 6

- **The unpack does not remove the archive.** The plan's unpack script ended
  with the Python's `rm -f <CARRY>`. Built: `settle` removes the archive only
  when no transcript is missing. Why: the plan's own rule keeps the archive
  while anything is missing, and Task 7's warning points at it. Cost: an
  archive left in a sandbox after an unpack that still misses a transcript,
  which is the intent.
- **The carry scripts take the home folder as `"$1"`.** The functions pass
  `/home/agent`. Why: so tests can run them against a temp folder. Cost:
  none at run time.
- An unpack that exits non-zero throws `Ds9Error("carry", "could not unpack
  the Claude folders in <name>: ...")` with the archive in `leftBehind`.

### Task 7

- **A ttl on a move to the laptop is refused** before anything changes
  (`--ttl is for a move to the cloud`; a usage error in the CLI). A ttl that
  is not a duration is refused there too. Why: the plan says ttl is only for
  a move to the cloud. Cost: a harmless flag is refused.
- **Step 5 only records the runs.** Nothing signals them. `sbx move --to
  cloud` stops the laptop source at once. `sbx move --to local` does not
  stop a cloud source the API made (C6, C7): its runs go on until step 15
  removes it. (Corrected after the whole-branch review; this entry first
  said `sbx move` stops the sandbox in both directions.) Cost: a run in a
  cloud source works on for the minutes the move takes, in a copy that is
  then removed.
- **Step 17 was not built.** C7 passed.
- **A restricted arrival whose network the listing can't tell.** The plan:
  fail when the listing reads `open`. Built: when the source was restricted
  and the listing reads `open`, stop and fail; when it reads nothing, ask
  `there.rules(name)`: open is the same failure, restricted goes on, and
  unreadable rules are a failure after the move, "checking its network",
  with both copies kept. Why: the cloud API can't read the mode once `sbx`
  has changed the rules, so requiring `restricted` would fail every
  restricted move to the cloud that has hosts. Cost: a move fails after the
  fact, both copies kept, when the far side's rules can't be read.
- **Step 9 says when it removes an older copy.** The plan removed a stopped
  far-side copy silently. Built: the same removal, with no backup, and the
  warning `removed an older copy of <name> <in the cloud|on the laptop>,
  left by an earlier move`. Replaced after the whole-branch review (F3
  below): it removed any far copy that was not `running`, and a laptop copy
  reads `stopped` whenever it is idle.
- Removing a cloud source that is still `stopping` relies on `sdkApi.remove`
  retrying for up to 90 seconds (measured: about 45). Not proven live until
  the live suite's move test runs.
- Measured while building: `sbx template ls --json` on the laptop is a
  top-level list, `created_at` is an ISO string, and it holds rows that are
  not `moved-` templates (`sandbox-templates`, `sandbox-kit-assembled`,
  `sbx-kit-src`).

### Task 8

- **A move source is removed only when the running copy is an hour old.**
  The plan: a stopped copy whose name runs on the other side, stopped an
  hour, is removed with `force`. Built: the same, and the running copy must
  itself be at least an hour old by `createdAt` (an unknown age keeps the
  source); just before the removal the sweeper checks again that the other
  copy is running. Replaced after the whole-branch review (F2 below): the
  stopped copy must also be the older one, since after a move to the laptop
  that left its cloud source the stopped copy was the idle arrival. Why: a move still going has a young arrival, and the
  forced removal stays because the work is in the arrival (the home folder,
  the carry archive and the pushed branch travel). Cost: after a move that
  failed in steps 11 to 14, the sweep removes the source an hour later, and
  what only it held (its network rules, anything `sbx move` failed to copy)
  is lost. For Dylan.
- **The activity read has a 60 second limit.** The plan gave none.
- **No Docker credentials means a laptop-only sweep.** Under launchd a locked
  keychain reads as no credentials, so the job sweeps the laptop only, with
  the warning. Local removals still back up first; a stopped laptop move
  source older than 72 hours would be removed, with a backup. For Dylan.
- `activity` takes only `exec` and `runs` (`Pick<Target, "exec" | "runs">`).
- The sweeper tells "not set up" from the listing's fixed message
  `isn't set up`.
- A real run takes the lock before it lists anything.
- A name running on both sides gets no action, and its runs are not read.

### Task 9

- `Command.plan` may return `{ standalone }`, which `main` runs before any
  `Ds9` is built, so `sweep install` and `uninstall` read no Docker
  credentials.
- `Io` gained optional `home`, `uid`, `program` and `platform`.
- An unset `PATH` fails the install: `PATH is not set, so the job could not
  find sbx or node`.
- **The log does not follow `DS9_HOME`** (found while writing the docs). The
  global constraints say `DS9_HOME` replaces `~/.ds9`. Built: the lock is
  under `DS9_HOME`, but the plist's log is always
  `<home folder>/.ds9/log/sweep-ts.log`, as this task's own text says. Cost:
  with `DS9_HOME` set, the log is not beside the lock.

### Task 10

- **The kit's `displayName` is `DS9 tailnet`,** not `DS9 tailnet (no T3)`.
  Why: the task's own test forbids `t3` anywhere in `tailnet.yaml`. Cost: a
  label.
- **Every Tailscale request has a 30 second limit.** The plan gave none; the
  Python had 30 seconds.
- **The literal secret and token are redacted before the key pattern,** and
  that branch is tested.
- `Runner` lives in `src/proc.ts`; `src/tailnet/credentials.ts` imports it as
  a type.
- `tailscaleCredentials` can give `undefined`; the layer turns that into the
  `no Tailscale OAuth client` error.

### Task 11

- **Input to a cloud exec goes through `sbx`.** The plan said nothing, and
  `CloudBackend.exec` dropped `input` without a word, so a tailnet sandbox
  moved to the cloud would have freed its node, made a key and failed the
  login. Built: a constructor option `cliExec`, which `createDs9` wires to
  `sbx --cloud exec -i [-w cwd] <name> -- <argv>`; without it
  `Ds9Error("exec", "passing input to a cloud sandbox needs sbx")`. Input with
  `env` is refused, so no secret reaches a command line. Cost: with the laptop
  off nothing can pass stdin to a cloud sandbox; stdin through the SDK
  (`processes.start` and a connection) is later work. For Dylan.
- **A side that is not set up holds no twin.** The plan: a missing or
  unlistable other side counts as a twin on removal. Built: a side that is
  not set up counts as no twin; one that is set up and can't be listed still
  counts as one. Why: otherwise no laptop with no cloud would ever free a
  tailnet node. Cost: with the Docker credentials missing and a cloud copy
  alive, removing the laptop copy frees the node the cloud copy uses.
- A failing `created` step fails the create with the layer's name as the
  step.
- Another layer's `removed` that throws becomes a warning.
- Each `tailscale status` poll has a 15 second limit.
- `ds9 rm` prints the report's warnings.
- `--tailnet` is on `create` only, not `run`.

### Task 12

- `agent --detach --json` prints no session id: the skill reads it from
  `agent status`. `move --json` has no resume lines: the skill builds them
  from `interrupted[].sessionId`.
- The skill adds `--secret github` to a cloud create, as `docs/usage-ts.md`
  says.
- The skill says more than the plan asked, from its review: an `--upload`
  sandbox has no `.git`, so `rm` refuses it and `--force` needs Dylan's yes;
  a stored `sbx` sign-in means stop and tell Dylan, never run `sbx`; a lost
  run with no session id is started again in the same sandbox; when `gh`
  can't open a pull request, give the branch; a cloud create's limit is 8
  hours, and the sandbox is then stopped, not removed.
- `gh` in a sandbox on the laptop is installed and signed in (measured
  2026-11-28, exit codes only). In a cloud sandbox made with
  `--secret github` it is not measured. The skill's recipe holds either way.

### Task 13

- The live tests are 19 in all. The cloud renewal test runs the sweep in the
  test's own process, with `LIMITS.renewUnderHours` set to 3 for it. The
  laptop agent test skips itself when the run is refused for a stored `sbx`
  sign-in.
- `docs/usage-ts.md` also had lines that the new commands made untrue (what
  DS9 writes on the laptop, what works, the Python `rm` and sweep, the number
  of live tests). They were changed with the new sections.
- **Each cloud run has its own process label.** The plan's Task 2 gave every
  cloud process the label `ds9`. The first live run showed the cloud accepts
  a label once per sandbox, even after its process has ended, so only the
  first run in a cloud sandbox could start. Built: the label is
  `ds9-<run id>` (`SpawnOptions.label`). Cost if wrong: none seen; the live
  suite starts two runs in one cloud sandbox.
- **The two sweep tests use names of their own.** The live names end in four
  characters, which is the shape the `ds9t` sweep leaves to the Python sweep.
  The sweep tests use `ds9-live-` and five characters.
- **Step 4, the closing-the-laptop check, is left for Dylan.** The session
  that built this runs on the laptop, so it can't sleep it. What is checked:
  a cloud run started detached is picked up by a new process, and a cloud
  process started by one client is followed by another.

### After the whole-branch review

The review of the whole branch found that two copies of a sandbox, one on
each side after a move that did not finish cleanly, were handled wrongly in
several places. These rest on four facts measured on 2026-11-28 (see
`docs/spikes.md`): an arrival gets a new creation time; a laptop sandbox
reads `stopped` whenever it is idle; `sbx move --to local` leaves a cloud
source the API made running; a secret does not travel with a move.

- **F1. `--local`.** Before: a command could say `--cloud` or nothing, and
  with nothing a stopped laptop copy gave way to a cloud one, so `ds9 rm
  <name> --force`, the advice after a move whose source would not go,
  removed the cloud arrival. Now: `exec`, `start`, `stop`, `rm`, `net`,
  `agent` (and `status`, `attach`) and `serve` take `--local`; both flags is
  a usage error; every command DS9 prints that names a copy gives its flag.
  Why: the advice must remove the copy it names. Cost if wrong: one more
  flag, and longer advice lines.
- **F2. The sweep's move source is the older copy.** Before: a stopped copy
  with a running copy on the other side, both an hour old, was removed with
  `force`. Now: only when the stopped copy was made before the running one;
  a newer stopped copy, or a missing time, gets a warning that names both
  `ds9 rm` lines, and the check is made again just before the removal. Why:
  the idle laptop arrival of a move to the laptop reads `stopped`. Cost if
  wrong: a real source whose times can't be read is left for Dylan.
- **F3. A move clears only an older, stopped far copy.** Before: steps 4 and
  9 removed any far copy not `running`, minutes after listing it, and the
  notice was lost when the move then failed. Now: step 4 refuses unless the
  far copy is `stopped` and older, both times known; step 9 lists again and
  refuses if that changed; once it removed a copy, every later error says
  so. Why: "not running" did not mean "left behind". Cost if wrong: a move
  refuses where the old one went ahead, and Dylan removes a copy by hand.
- **F4. After a failed move, the errors say what to run, and a retry gets
  through.** Before: a failure after the move said only that the source was
  kept, and the backup's start refused a stopped laptop copy when the cloud
  had the name, so neither `rm --local` nor a second move could get past
  it. Now: the error names `ds9 rm <name> --force <flag of the new copy>`
  and to run the move again, and the backup starts the copy it was given
  (`resume({ chosen: true })`; `ds9 start` keeps its refusal). Cost if
  wrong: the backup starts a laptop copy whose cloud twin holds newer work;
  only the person's own `rm --local` or move asks for that.
- **F5. `ds9 move --no-backup`.** Before: none. A sandbox moved to the cloud
  has no GitHub secret, so the backup before the move back failed and the
  sandbox was stuck there. Now: `--no-backup` (`backup: false`) skips step 6
  with a warning; a failed backup names the flag, and from the cloud says why
  it can't push. The backup stays the default. Cost if wrong: unpushed work
  travels only inside the sandbox.
- **F6. A tailnet node is matched by its hostname alone.** Before: a device
  whose name's first label was `<host>-<digits>` matched too, so removing
  `ds9-web` freed the node of `ds9-web-2`. Now: the hostname, in lower case.
  Cost if wrong: a node whose hostname Tailscale changed is not freed.
- **F7. A prompt after `--`.** Before: `agent` refused `--`, and a prompt
  that starts with `-` failed in the parser, though the docs said it may.
  Now: `ds9 agent <box> [flags] -- "<prompt>"`, exactly one argument after
  `--`; the parser's error for an unknown flag to `agent` says to put the
  prompt there. Cost if wrong: none seen.
- **F8. The Docker keychain read has a 15 second limit,** as the Claude
  token's has; a read that times out is a missing item. Before: no limit,
  so a keychain that asks would hang the hourly sweep. Cost if wrong: a slow
  keychain reads as no cloud, and the sweep is laptop-only that hour.
- **F9. The skill.** The name rule now has the whole shape and warns off
  the four-character ending the sweep skips; it says `--local` names the
  laptop copy; and it says a sandbox moved to the cloud can't push, so its
  resumed agent commits only, and the push happens after `ds9t move --to
  local --no-backup`. Its example now tells that story. Cost if wrong: an
  assistant follows a longer path when the laptop closes.

Then the re-review of that fix found four things in the mover:

- **R1. A failed move stops the new copy, and its advice looks first.**
  Before: an error after the move said the source "is whole" and gave
  `ds9 rm <name> --force <new copy>`, while the sweep would remove the
  stopped source an hour later because its twin ran. Now: every step after
  "finding it" stops the arrival before it throws (a failed stop is said,
  and the step's failure stays the error), so the sweep leaves both; the
  advice says to check with `ds9 ls` that the source is still there first.
  A failure to find the arrival stops nothing and gives no `--force`, only
  `Check: ds9 ls`. Cost if wrong: an arrival that had nothing wrong with it
  but a failed layer is stopped, and is started again by hand.
- **R2. `--no-backup` starts a stopped source.** Before: only the backup
  started one, so with `--no-backup` a stopped cloud source, the usual state
  of the sandbox the flag is for, failed at the session steps. Now: the move
  starts it as the backup would (`resume({ chosen: true })`); a failed start
  moves nothing. Cost if wrong: none seen.
- **R3. `ds9 start <name> --local` starts the laptop copy** though the cloud
  has one of its name. With no flag nothing changed. Cost if wrong: Dylan
  can start a laptop copy whose cloud twin holds newer work, by naming it.
- **R4. Step 4's running refusal names both copies,** since on a retry the
  far copy is the newer one. Cost if wrong: none.

### Left for later

The smaller findings of each review, kept as they are.

Task 2:
- The start wait counts 51 tries, not 10 seconds of elapsed time (`startProc`).
- A laptop start that fails after the detached `sbx exec` launches says only
  "the process did not start".
- The default working folder is defined twice (`DEFAULT_CWD` in `runs.ts`,
  `WORKDIR` in `box.ts`).
- `output()` can report `end: true` while more data waits (`wc` runs before
  `tail`).
- `follow` checks its abort signal only at the top of its loop.
- `listProcs` sorts by id, which has one-second resolution.
- No test pins `cwd: "/"` on the record execs; the failed-spawn test's error
  holds no secret to begin with.
- A start wait that times out while the runner is only slow removes the
  folder under a runner that may still begin.
- The `leftBehind` path of a failed run-folder removal has no test.

Task 3:
- An empty `effort` or `resume` is passed on as `--resume ""` by the library
  (`agentArgv`, `checkAgent`). The CLI refuses an empty flag.
- An `expiresAt` that does not parse means no renewal and no warning
  (`Box.agent`).
- Through the real `CloudBackend` the renewal warning reads
  "...: renewing <name> failed: <server words>." (wordy; possibly "..").
- `test/agent.test.ts` waits 1.1 seconds so two run ids sort; "newest" is
  ambiguous within one second.
- `status()` reads the whole stdout of a long run that exited with no result.

Task 4:
- A second Ctrl-C during `ds9 agent` prints "A sandbox may be left behind:
  run ds9 ls", which is false for `agent` (`interruptHandler`).
- `claudeToken` swallows a keychain failure (a timeout, `security` that
  won't start) and reports "no Claude token"; `dockerCredentials` does not
  catch one. (`dockerCredentials` now does, with a time limit: F8 below.)
- If the "before" read of the network log fails and the "after" read
  works, every host refused in the past is reported as new.

Task 5:
- `SbxBackend.rules`: valid JSON whose `rules` is not a list throws a bare
  `TypeError`, not `Ds9Error("rules")`.
- No test for a cloud `restore` where `api.allowed` is `undefined`.
- `test/local.test.ts` checks the argvs only after the third setup; non-null
  assertions on `cliRules` and `cliAllow` in `src/cloud/backend.ts`.

Task 6:
- An unpack exec that throws (a timeout) in `settle` is not wrapped in
  `Ds9Error("carry")` with the archive in `leftBehind`; only a non-zero exit
  is.
- The archive removal in `settle` ignores its exit code; `transcripts`
  ignores a failed exec (it reads as all missing, the safe direction); the
  `chmod 0` test means nothing when run as root.

Task 7:
- A stopped laptop source with a stopped cloud copy can't be moved: the
  backup's start refuses ("was moved to the cloud. Start that one"). It fails
  safe, and the advice points at the cloud copy. (Fixed after the
  whole-branch review, F4.)
- Step 16 (templates) runs even when step 15 (removing the source) failed,
  and the template may back the source that is still there.
- A `transcripts` or `pack` failure stops the move without the "nothing was
  moved" wording.
- One failed listing inside the step 11 poll ends the move at once instead of
  polling on (safe: both copies kept).
- Step 4 refuses only a far-side copy that is `running`; one that reads
  `other` (starting) reaches step 9 and is removed. (Fixed after the
  whole-branch review, F3.)

Task 8:
- The lock can be deleted by a reader that sees it before its holder wrote
  its process number.
- A stopped cloud sandbox's clock is `createdAt`, so one started again and
  stopped recently is removed 72 hours after it was made (with the backup).
- A name stopped on both sides, or with one copy `stopping` or `other`, gets
  no action and no warning.
- Each action lists both sides again (one cloud listing per action).

Task 9:
- A `bootout` that fails during install throws with no `leftBehind`, though
  the new plist is already written.
- A failed write or rename leaves the `.tmp` plist; the dry-run text lists
  the `bootout` line whether or not the job is loaded; uninstall's
  `Job.plist` is `""`.

Task 10:
- A device with no string hostname is skipped rather than matched by its name
  (`TailscaleApi.nodes`).
- A stale `tailscale serve` comment in
  `kits/ts/tailnet/scripts/ds9-tailscale-login`.

Task 11:
- The sweep discards `box.remove()`'s report, so a swept sandbox's
  "tailnet node was not removed" warning is never seen.
- `createDs9`'s wiring of the mover's `after` to the layers' `moved` has no
  test.
- A layer name given twice adds its kit twice and runs `created` twice.

Task 12:
- The skill's name rule leaves out "a letter or digit right after `ds9-`, no
  `-` at the end", and a chosen name ending in `-` and four letters or digits
  matches the Python sweep's shape, so the `ds9t` sweep skips it. (Fixed
  after the whole-branch review, F9.)

Task 13:
- The cloud renewal live test needs the model to really run `sleep 90`. A
  `box.start` sleep beside it would make it independent of the model.
- `sdkApi.spawn` sending the label to the SDK has no unit test. The live
  suite covers it.

From the whole-branch review, not fixed:
- Reading a run's record has no time limit. When a cloud sandbox stops while
  `wait` or `attach` is going, they end with `The endpoint is not ready`
  rather than `lost`.
- Cloud polling is heavy. Each cloud command lists every sandbox first, and
  following a run makes two commands every half second.
- `Box.info` is never refreshed. In the library, `box.resume()` then
  `box.agent()` on the same cloud `Box` is refused as stopped.
- The stored-sign-in check treats a failing `sbx secret ls` as "no sign-in".
- The sweep says nothing about a name of the Python shape. `ds9 sweep
  --dry-run` prints `nothing to sweep` for `ds9-fix-auth`, which is then
  never renewed.
- A sweep that can't read the Docker credentials sweeps the laptop only. The
  reviewer would have it skip removals too.
- A stopped cloud sandbox's 72 hours count from its creation. One made more
  than 72 hours ago is removed, after a backup, the hour after it stops.
- One failed listing while a move looks for the arrival ends the move with a
  copy on each side. The arrival may then be running with its rules not put
  back, and the sweep removes the laptop source an hour later. The files are
  in the arrival.
- When starting the arrival fails, stopping it can fail too, and the text
  then says the new copy "could not be stopped" though it is stopped.
- The arrived-open refusal carries no cause. `olderThan` is written twice
  (`move.ts`, `sweep.ts`).
- The tailnet layer across a move to the cloud has no test, live or unit.
- A run that reaches the 24-hour ceiling was not tested.

Checked live on 2026-11-28, and all three held: a cloud `box.start` writes
`meta.json` into the run folder, whose mode is 0700; `sbx --cloud exec -i`
passes stdin; after a move to the laptop the cloud source is gone within
three minutes.

### After Dylan's answers of 2026-11-29

Nothing in the code changed. The branch was merged to `main` and pushed.
Dylan checked by hand that a cloud run goes on while the laptop sleeps. The
sweep's rule for a move's source, the far-copy rule of a move and the calls
listed above all stand. A run stays within 24 hours. Two things are open:
a way to give a sandbox moved to the cloud a GitHub token, which is the
next piece of work, and whether the command line gets a command that starts
a long process. The hourly sweep job is not installed. The spec's "Changes
from the build" has the same list.
