# DS9 as a sandbox library, and the assistant app

Written 2026-11-25. Dylan approved it on 2026-11-26 with comments, and
this version has them applied ("Changes from Dylan's review" lists
them). Not committed. It replaces the 2026-11-10 sessions and portal
design, which was never approved.

This document covers two projects:

- **DS9** (this repo): designed here in enough detail to plan and build.
- **The assistant app** (its own repo, https://github.com/dgoings/deckard,
  called "the assistant" below): designed here only as far as its parts
  and how they use DS9. Its screens get their own design later.

Words used below:

- **Control layer:** the Convex deployment that holds the app's data and
  runs its crons and webhooks.
- **Runner:** a small program that drives the Claude Code CLI for one or
  more threads and reports to the control layer.
- **Thread:** one agent conversation, with its messages and tool calls.
- **Trigger:** a rule that starts a thread without Dylan typing.
- **Present:** the desktop app on the laptop is running and has reported
  to the control layer in the last minute.

## Why

Dylan uses Claude Duet and finds the idea right and the control too
small. It can't be triggered by a webhook. It can't hold two Google
accounts (he has a work one and a personal one). He wants his own
assistant: tasks and triggers start agents, the state lives in a database,
and the same state shows on the desktop, the phone and the web. It is not
only for code and not only a chat window. In time, changing a task's
status should be enough to start an agent on it. That trigger is left
for its own design (see "Later").

Separately, whatever he uses for coding or for tasks, he wants to run
agent work and plain commands in Docker sandboxes, local or cloud, and
move a local one to the cloud. That is DS9. It should be a standalone
tool that any project can call, the assistant included.

## Goals

1. DS9 is a TypeScript library with a thin CLI. It creates a sandbox, runs
   a command or a headless agent in it, reads the output back, moves it
   between the laptop and the cloud, and removes it.
2. DS9's cloud half works from serverless code with the laptop off.
3. DS9 can run a command with no agent: start a sandbox, run a test
   suite, return stdout and the exit code.
4. The assistant runs a scheduled or webhook-triggered job when the
   laptop is off.
5. When the laptop is present, the same job runs on the laptop.
6. A running thread on the laptop can be moved to the cloud by hand.
7. Agents run on the Claude subscription by default. A task can name
   OpenRouter or a local Ollama model instead.
8. The laptop can raise local events (a file was downloaded, another app
   sent a message) as triggers.

## Non-goals

- Replacing the coding app. Coding stays in T3 Code or ThreadBear.
- An agent loop inside the control layer. Every agent runs on a runner.
- The 11-10 design's sessions, hub service, thread API, Go portal, and
  personal kit. They are dropped. The assistant covers what the portal
  was for.
- Durable Objects for threads (see "Approaches").

## Later

Wanted, and not in the first version. Nothing in this design should
block them.

- **Sharing threads or sandboxes with other people.** A long-term goal.
  The first version has one owner.
- **An always-on machine.** A small, cheap server that runs a simple
  agent loop would give finer control than crons and triggers. The first
  version has no always-on server.
- **A task-status trigger.** Changing a task's status starts an agent on
  it. It is one kind of event trigger inside the assistant, and it needs
  its own design.
- **A direct path from a client to a runner,** over the tailnet, as
  ThreadBear has. It would give live typing, the full record of a tool
  call at any time, and a way to read a private thread's text without it
  passing through Convex.

## Anti-goals

These would make it a failure even if it works:

- A trigger that carries outside content (an email, a webhook body)
  starts an agent that has the whole laptop.
- A token is written into a sandbox's files. A move saves the sandbox's
  filesystem as an image, so the token would travel and be stored.
- A job that should have run with the laptop off silently doesn't.
- DS9 depends on the assistant, on T3 Code, or on Tailscale to do its
  basic job.

## Constraints and findings

Checked on 2026-11-25. Each is from Docker's or Anthropic's docs unless
marked "tested".

- **Docker has a web API for cloud sandboxes**, with a TypeScript SDK,
  `@docker/sandboxes` (0.53.0, first published 2026-09-24). It needs a
  Docker access token with the `sandbox:use` scope and no `sbx` CLI. The
  API reference calls it experimental. Not yet called by us.
- **The API creates a sandbox from an image or a named agent plus kits.**
  A custom kit must be sent inline; the API doesn't pull a kit reference.
  There are no templates in the API. It has images and snapshots.
- **The API can run a command and return stdout, stderr and the exit
  code,** start a long process and page its output, read and write files,
  publish a port as an HTTPS URL, and hold secrets. A stored secret can
  be injected into a request header for named hosts as the request
  leaves the sandbox, so the sandbox itself only sees a placeholder.
- **Moves exist only in the `sbx` CLI.** A move needs the laptop.
- **Tested: a move to the cloud and back works on sbx 0.51.0** for a
  sandbox made from the built-in `claude` name, with and without DS9's
  harness kit on top. It still fails moving back for one made from
  `docker.io/docker/sbx-kit-claude:latest`, which is what DS9 uses
  today. So DS9 switches to the built-in name. The tailnet kit and a
  project kit are untested in a move back (`docs/spikes.md`).
- **Volumes don't travel in a move.** The Claude session folders are
  volumes, so DS9 carries them, as it does today. Dylan asked whether the
  Convex thread data could do this job instead. Not for DS9, which must
  work for callers that have no Convex. For the assistant it could help
  in one case, described under "When the laptop goes away".
- **`sbx` reports and changes network rules on a running sandbox** (from
  its help text on 0.51.0, not yet run by us). `sbx policy log <box>`
  lists the hosts the sandbox's proxy allowed and blocked. `sbx policy
  approval` lists and answers pending approvals. `sbx policy allow
  network --sandbox <box> <hosts>` adds a rule for one sandbox, and the
  same command takes `--cloud`. The pattern `**` allows every host.
- **Convex Node actions run on Node 22, 24 or 26**, chosen in
  `convex.json` (Convex docs, read 2026-11-26).
- **Cloud limits:** 10 running and 50 stored sandboxes by default. The
  CLI enforces 24 hours from creation. A stopped sandbox can be started
  again (spike of 11-02).
- **The Claude subscription works only through the Claude Code CLI.**
  `claude setup-token` makes a one-year token for "CI pipelines and
  scripts". It is set as `CLAUDE_CODE_OAUTH_TOKEN`. It must be made on a
  machine with a browser.
- **The Agent SDK runs that same CLI as a child process.** Its docs say
  third-party developers may not offer claude.ai login in their products
  without approval. They don't address one person's own tool. Dylan
  accepted this on 2026-11-26.
- **The CLI can be pointed at other model servers** with
  `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`. OpenRouter and Ollama
  each document this. Anthropic doesn't support non-Claude models this
  way, so quality is unknown until tried.
- **A session resumes by ID** (`--resume <id>`), from a transcript file
  under `~/.claude/projects/`. Resuming on another machine after copying
  that folder is undocumented. DS9 does it today for T3 threads and it
  works there.

## Approaches

### DS9

1. **Keep the Python CLI and add commands.** Least work now. But the
   control layer can't run a CLI, so the cloud half would be written a
   second time inside the assistant.
2. **A TypeScript library with a thin CLI (chosen).** Cloud calls go
   through Docker's API, so a Convex action can make them. Local calls
   and moves go through `sbx`. One implementation serves the CLI, the
   desktop app and the control layer.

Dylan chose 2.

### The assistant

1. **Fork ThreadBear.** It already has a Convex backend, runners that
   dial out, schedules, thread moves, and Mac, iPhone, Android and web
   clients. But its clients are chat clients for coding, the desktop one
   is 258k lines of Rust, and a fork merges upstream every five days.
   The UI Dylan wants is the part he'd fight hardest to change.
2. **Build it on Convex, borrowing ThreadBear's design (chosen).** A
   small runner, one web UI used in three places, DS9 for sandboxes.
   Rougher for a while, and the thread view is his to build.
3. **Flue on Cloudflare.** Its value is an agent loop on API keys inside
   the control layer. Dropped when Dylan chose to run laptop-off jobs on
   the subscription in a cloud sandbox.
4. **Pine.** A daemon that needs an always-on machine. Dropped.

Dylan chose 2.

### Durable Objects for threads

Considered at Dylan's request and left out for now. In this design the
agent runs in a sandbox, so a Durable Object would only hold a thread's
event log and relay it. Convex already orders writes and pushes them to
every client. Adding Cloudflare would mean two backends and two logins.
The one thing a Durable Object does better is streaming many small text
updates. The assistant keeps that door open: the thread log sits behind
a small interface (append events, read from a position), so it can move
later without touching the runner or the UI.

## DS9

### Shape

One npm package in this repo. It exports a library and installs a `ds9`
command. Node 26 or newer: older versions aren't worth supporting, and
the assistant's Convex actions can run on 26. TypeScript. Dependencies:
`@docker/sandboxes` and nothing else at runtime unless the builder finds
a need.

Two backends sit behind one interface:

| Backend | Talks to | Runs where |
|---|---|---|
| local | the `sbx` CLI | a machine with `sbx` installed and signed in |
| cloud | Docker's API through the SDK | anywhere, including a Convex action |

The cloud backend must not import anything that needs a local binary or
the filesystem, so it can be bundled into serverless code. The package
exposes it as a separate entry point (`ds9/cloud`).

DS9 keeps no database. A sandbox's name starts with `ds9-`, and its
labels (cloud) record who made it and why. `ls` reads from `sbx` and the
API each time.

### Library

Names are a sketch. The builder may change them.

```ts
const ds9 = createDs9({
  docker: { username, token },   // for cloud; omit for local only
})

const box = await ds9.create({
  where: "local" | "cloud",
  name: "ds9-tests-1",
  base: "claude",                // built-in agent name, or an image
  kits: ["./kits/harness"],      // optional
  size: { cpus: 2, memoryGb: 4 },
  ttl: "1h",                     // cloud only
  onTimeout: "stop" | "delete",  // cloud only
  repo: "owner/name", ref: "main",   // optional: clone it
  upload: "./",                  // optional: copy a folder snapshot in
  secrets: ["github"],           // optional: stored secrets, by name
  allow: ["registry.npmjs.org"], // optional: extra network hosts
  network: "open",               // optional: allow every host
  labels: { purpose: "tests" },
})

const r = await box.exec(["npm", "test"], { cwd, env, timeoutMs })
// r.exitCode, r.stdout, r.stderr

const p = await box.start(["npm", "run", "dev"], { label: "dev" })
await p.output({ from })         // page through retained output
await p.wait(); await p.signal("TERM")

await box.files.write(path, data); await box.files.read(path)
const url = await box.publish(3000)   // cloud: HTTPS URL

await box.network.blocked()      // hosts the sandbox was refused
await box.network.allow(["pypi.org"])   // add a rule while it runs

await box.stop(); await box.resume(); await box.renew("2h")
const moved = await box.move({ to: "cloud" | "local" })
await box.remove()

await ds9.list({ where }); await ds9.get(idOrName)
```

Two helpers are built on those:

- **`ds9.run(options)`** creates a sandbox, runs one command, returns
  `{ exitCode, stdout, stderr }`, and removes the sandbox unless told to
  keep it. This is goal 3.
- **`box.agent(options)`** runs the Claude Code CLI headless in the
  sandbox with a prompt. The options name the model and the effort
  level, and both are passed to the CLI as given. It can resume a
  session ID. It runs with the CLI's permission checks off, because the
  sandbox is the limit; an option sets another permission mode. This
  replaces handing a task to a T3 thread for the simple case, and it is
  what the `ds9-subagents` skill will call.

**An agent run outlives its caller.** `box.agent` starts the CLI as a
long process in the sandbox (through `box.start`) and returns a run
handle at once. The run's state is the process and its retained output,
both in the sandbox, so DS9 still keeps no database. The handle can
stream messages as they arrive, wait for the final result and session
ID, or be dropped and picked up later with `box.agentRun(id)`. A cloud
run keeps going when the laptop sleeps.

### Getting code in

DS9 never mounts a host folder. A mount lets an agent write host files,
and it doesn't travel in a move. Two ways in:

- **`repo` with an optional `ref`:** clone it in the sandbox. For work
  that is pushed.
- **`upload: <folder>`:** copy a snapshot of a local folder in. It takes
  the files Git tracks plus untracked files that aren't ignored. This is
  how `ds9 run -- npm test` tests uncommitted work. Changes made in the
  sandbox don't come back by themselves: read them with `box.files`, or
  push a branch.

### Credentials

- **Docker:** the access token given to `createDs9`, for the cloud
  backend. The local backend uses the `sbx` login.
- **GitHub and other services:** by name, from the account's stored
  secrets: `secrets: ["github"]` at create. Locally that is `sbx secret`,
  as today. In the cloud it is a Docker stored secret, attached at
  create, which is the only time the API allows. `ds9.secrets.set(name,
  value)` is a thin wrapper over both, so a caller can put one there
  once. A sandbox that will clone a private repo or be backed up before
  removal needs `github` attached.
- **Claude:** `box.agent` takes an optional token. With none, a local
  sandbox uses the Claude credential `sbx` already provides, as today,
  and a cloud sandbox uses the stored secret named `claude` if there is
  one. A token passed in is given to that one process's environment and
  is never written to a file.

### Network

A sandbox reaches only the hosts it has been allowed. The base kit
allows GitHub and the Claude service. `ds9 run` adds nothing by default,
so a test suite that installs packages names its registry.

Working out a project's allow list takes trial and error, so DS9 has to
show what was refused and let a person fix it without starting again.

**Rules at create.** A caller allows more with `allow:
["registry.npmjs.org", ...]`. DS9 turns that list into kit rules, because
kit rules are the only ones that travel in a move.

**Feedback.** `box.network.blocked()` returns the hosts the sandbox was
refused, with a count for each, read from the sandbox's policy log.
`ds9 net <box>` prints the same. `ds9 run`, `ds9 exec` and `ds9 agent`
print the refused hosts when a command ends, and put them in the
`--json` result. A failed `npm install` then says which host to allow.

**Allowing a host while it runs.** `box.network.allow(hosts)` adds a rule
to the running sandbox. `ds9 net allow <box> <host>` does the same. DS9
writes each host allowed this way to a file in the sandbox's home. The
home travels in a move, so after a move DS9 reads the file and adds the
rules again.

**Updating the kit.** `ds9 net save <box>` writes the hosts allowed while
running into the project's own allow list in `.ds9/sandbox.json`, and
prints the change for Dylan to commit. The next sandbox for that project
starts with them. This is the workflow for building a list: run, read
what was refused, allow, save.

**Who approves.** DS9 never waits for an answer by itself. With nobody
answering, a refused request fails as it does today, and DS9 reports it.
A caller that has a person in front of it can ask. `ds9 agent`, followed
from a terminal, prints each refused host and the command that allows
it. The assistant shows refused hosts on the thread in every client,
with "allow for this thread" and "allow and save for this task". Spike
S8 checks whether a refused request can wait for that answer or fails at
once and has to be tried again.

**An open network.** `network: "open"` at create (`--open-network`) adds
a small kit that allows every host. It is for the first runs of a new
project, before its list is known. It is never a default, `ds9 ls` marks
the sandbox as open, and `ds9 net <box>` lists every host it reached, so
the list can be saved and the next sandbox run closed. In the assistant,
a thread started by a schedule or a webhook gets an open network only if
its task says so.

### Kits

- **Local:** as today. A kit can be a folder, and a repo can declare its
  own in `.ds9/sandbox.json`. DS9 resolves and builds them on the
  machine it runs on.
- **Cloud, from the laptop:** the same, since the laptop can build.
- **Cloud, from serverless code (`ds9/cloud`):** nothing can be built
  there. It accepts a built-in name, an image reference, or a kit that
  was built ahead of time. `ds9 kit build --push` on a laptop or in CI
  produces that. Spike S3 decides whether the prebuilt form is an inline
  kit or an image; the default registry is GitHub's, under the repo's
  owner.
- **The harness kit splits in two.** The base kit keeps GitHub egress
  and the agent's context files. The T3 server moves to its own kit in
  the T3 layer.

### CLI

Every command prints text for a person and takes `--json` for an agent,
as today.

| Command | What it does |
|---|---|
| `ds9 create` | Make a sandbox, local or `--cloud`. |
| `ds9 run -- <cmd>` | Make one, run the command, print its output, remove it. |
| `ds9 exec <box> -- <cmd>` | Run a command in an existing sandbox. |
| `ds9 agent <box> "<prompt>"` | Run a headless Claude session in it and follow it. `--detach` returns at once. |
| `ds9 agent status\|attach <box>` | Check on a run, or follow it again. |
| `ds9 net <box>` | List the hosts it was refused and the hosts it reached. `ds9 net allow <box> <host>` allows one while it runs. `ds9 net save <box>` writes the allowed hosts to the project's list. |
| `ds9 kit build --push` | Build a kit ahead of time for serverless callers. |
| `ds9 link`, `ds9 pair` | The T3 layer, as today (see "Optional layers"). |
| `ds9 ls` | List sandboxes, local and cloud. |
| `ds9 move <box> --to cloud\|local` | Move it. |
| `ds9 stop`, `start`, `rm` | As named. `rm` backs up first, as today. |
| `ds9 sweep` | Stop idle local sandboxes and remove finished ones. |

### Moves

A move runs on the laptop only. The steps follow today's `ds9 move`:

1. Back up: commit work in progress and push, if there is a repo.
2. Pack the carry paths into the sandbox's home. The carry paths are the
   volume-backed folders a kit names. For the Claude kit they are the
   five Claude session folders.
3. Run `sbx move`.
4. Unpack the carry paths in the new sandbox.
5. Remove the source and the move's leftover template once the new one
   is confirmed running.

A move stops running processes. The caller restarts what it needs. For
an agent, that means calling `box.agent` again with the session ID.

After a move to the cloud, the cloud backend must be able to see the new
sandbox, so that serverless code can stop, renew or remove it with the
laptop off. Spike S7 checks that. If it can't, a move to the cloud is
done the other way: create the cloud sandbox through the API, then copy
the home folder in. A cloud sandbox also always has a TTL, so one that
nothing can reach still ends.

Moving to local uses `sbx move`. That works for a sandbox made from the
built-in name, which is what DS9 now creates. If a kit turns out to
break it, moving to local falls back to the copy-and-recreate route
written up in `docs/spikes.md`.

### Optional layers

Each is off unless asked for, and the core doesn't import it.

- **Tailnet.** The existing tailnet kit, the one-time login key, and the
  node cleanup on a move, ported from Python. For reaching a sandbox
  directly: a dev server, SSH, a T3 server. Today the kit publishes the
  T3 server. Ported, it publishes nothing by itself: the caller names
  the port to serve.
- **T3 Code.** The T3 server kit, `link` and `pair`. Ported in the first
  version, as the last piece of the DS9 work. Dylan still expects to use
  DS9 from inside T3 for coding, and wants the kit kept until he has
  seen everything working together. Until it is ported, the Python CLI
  keeps doing this.

### What happens to the Python CLI

It stays on `main`, tagged `v1-python`, and keeps working. The
TypeScript version is built beside it in the same repo. When it covers
`create`, `ls`, `stop`, `start`, `rm`, `move`, `sweep`, and the T3
layer's `link` and `pair`, the Python code and its tests are removed in
one commit. The 578 Python tests are the reference for behaviour worth
keeping: name collisions, backup before removal, refusing a local start
when the cloud can't be listed.

### Errors and tests

- Every failure from `sbx` or the API becomes one error type with the
  step that failed, the command or request, and what was left behind.
- A failed `create` or `run` removes what it made.
- Unit tests use a fake `sbx` runner and a fake API client. No test
  needs Docker.
- A separate live suite, off by default, creates one small local and one
  small cloud sandbox and removes them.

### Left to the builder

Package name and layout, the exact option names, how kits are sent to
the API (inline or as a prebuilt image, decided by spike S3), the output
paging details, and how `sweep` decides "idle".

## The assistant

Its own repo, which Dylan has created:
https://github.com/dgoings/deckard. This section fixes the parts and the
rules. It doesn't fix screens, table fields or the look.

### Parts

```
 phone / web / desktop UI ──────────┐
                                    ▼
 webhooks ──► ┌──────────────────────────────┐
 crons ─────► │ control layer (Convex)       │
              │ tasks, triggers, threads,    │
              │ thread log, runners, queue   │
              └──────┬───────────────▲───────┘
        DS9 cloud    │               │ runners dial out
        (Docker API) ▼               │
              cloud sandbox ── runner┤
                                     │
 laptop: desktop app ── host runner ─┤   (local events, Ollama)
            │ DS9 local (sbx)        │
            ▼                        │
         local sandbox ── runner ────┘
```

- **Control layer.** Convex, in Dylan's own account. Holds tasks,
  triggers, threads, the thread log, runners and their presence,
  sandboxes, a command queue for runners, approvals, and connections
  (below). Runs crons. Receives webhooks on HTTP actions. Calls DS9's
  cloud backend from Node actions.
- **Runner.** One TypeScript program. It dials out to the control layer,
  takes commands from the queue (start a thread, send a message, stop,
  answer an approval), drives the Claude Code CLI, and writes the
  thread's events back. The same program runs in three places: on the
  laptop host inside the desktop app, inside a local sandbox, and inside
  a cloud sandbox.
- **Desktop app.** The web UI in a desktop shell, plus the host runner.
  It reports presence, raises local events, and calls DS9's local
  backend to create and move sandboxes.
- **Web UI.** One codebase for the browser, the desktop shell and the
  phone. On the phone it is an installable web page at first.
- **DS9.** Imported as a library by the control layer and the desktop
  app.

### Where a thread runs

When a trigger fires or Dylan starts a task:

1. If the task names an Ollama model, it needs the laptop. If the laptop
   isn't present, the thread waits, unless the task names a fallback
   model.
2. Otherwise, if the laptop is present, the thread runs in a local
   sandbox on the laptop.
3. Otherwise it runs in a cloud sandbox.

A task can pin "laptop" or "cloud" to override 2 and 3.

A thread runs **outside a sandbox** only on the laptop, and only when
Dylan starts it by hand or a local trigger he has marked trusted starts
it. Nothing a cron or a webhook starts runs outside a sandbox. An
unsandboxed thread can't move to the cloud.

### Starting a cloud thread

1. The control layer creates a cloud sandbox through DS9, with a TTL.
2. It starts the runner in it, passing a one-time code that is good for
   ten minutes.
3. The runner dials out, exchanges the code for its own key, and takes
   the thread from the queue.
4. When the thread ends, the control layer removes the sandbox, or stops
   it if the task says to keep it.

The Claude token reaches the runner without being written to the
sandbox's disk: as a Docker stored secret if spike S2 shows that works,
otherwise through the code exchange into the runner's memory.

A local sandboxed thread starts the same way, except the desktop app
creates the sandbox through DS9's local backend. Because both kinds run
the same runner in a sandbox, a move is: stop the turn, `box.move`,
start the runner in the new sandbox, resume the session ID.

### When the laptop goes away

- If Dylan moves the thread to the cloud first, it continues there.
- If the laptop sleeps without a move, its threads stall and continue on
  wake. The UI shows them as stalled and offers "restart in cloud", which
  starts the job again from the beginning.

Dylan asked whether Convex could hold the Claude session files, so that
DS9 need not carry them. What `--resume` needs is one transcript file
per session. The runner could save that file to the control layer at the
end of each turn. A stalled thread could then resume in the cloud from
its last finished turn, where today it can only start again. Two limits
keep this out of the first version:

- It saves the conversation only. Files the agent changed in the laptop
  sandbox are still on the laptop, so the resumed agent would remember
  edits that aren't there. It suits threads whose work is outside the
  sandbox (an inbox, a task list) and not code.
- The transcript is the thread's full text, so it can't be saved for a
  private thread (see "Sensitive data and retention").

It is the first thing to add once threads run in both places. A move
that Dylan starts by hand doesn't need it: both ends are reachable, and
DS9 copies the folders across.

### Triggers

| Kind | Fires from | Sandboxed |
|---|---|---|
| Schedule | a Convex cron | always |
| Webhook | an HTTP action, checked against the trigger's secret | always |
| Local event | the desktop app (a watched folder, a local message) | unless marked trusted |
| By hand | any client | Dylan chooses, on the laptop |

Every inbound webhook is stored before anything acts on it.

A task-status trigger was in the first draft. Dylan cut it: it gets its
own design later.

### Models

One agent runtime: the Claude Code CLI. The task's model setting changes
only the environment the runner starts it with.

| Setting | How | Where |
|---|---|---|
| Subscription (default) | `CLAUDE_CODE_OAUTH_TOKEN` | anywhere |
| OpenRouter | base URL and key | anywhere |
| Ollama | base URL of the laptop's Ollama | laptop only |

If non-Claude models work badly through the Claude CLI, a second agent
program can be added behind the runner's same interface. That is not
built until it is needed.

### Connections

A connection is one signed-in outside account: "Google, work", "Google,
personal", and so on. Its tokens are stored encrypted in the control
layer. A task or trigger lists the connections its threads may use, and
a thread gets only those. This is how two Google accounts are handled,
and how a webhook-started thread is kept away from accounts it has no
business with. How a connection is added and which tools it provides is
for the app's own design.

### Approvals

A sandboxed thread runs with the CLI's permission checks off, so it
never asks before a tool call. In Claude Code that is the
`bypassPermissions` permission mode. Dylan asked for "full auto mode, or
whatever that is called today", and I read that as this mode. Claude
Code also has a mode named `auto`, where a classifier still stops some
actions; if he meant that one, it is a one-word change in the runner.
The sandbox and its connection list are the limit. An unsandboxed thread
asks, and the question shows in every client.

A refused network host is the one thing a sandboxed thread does raise
(see "Network" under DS9). It shows on the thread, and Dylan can allow
the host from any client.

### Thread log

This follows ThreadBear, at Dylan's request. ThreadBear was built to fit
a free Convex plan: 0.5 GB of database storage, 1 GB of database reads
and writes a month, and a million function calls a month. Its rule is
that Convex holds a small copy of what a client needs to show, and the
runner holds the full record. Read from its code on 2026-11-26:

- **The full record stays with the runner.** The Claude session
  transcript and the runner's own event log are files in the sandbox, or
  on the laptop for an unsandboxed thread. The control layer never reads
  them back.
- **One row per finished message,** with its text cut at 8,000
  characters, **and one short row per tool call** ("Edited src/x.ts").
  Tool input, tool output and diffs aren't stored.
- **No streaming text.** The runner never writes partial text. While a
  turn runs it updates one short "working" line on the thread, at most
  once every two seconds. Clients show finished messages and that line,
  not live typing.
- **Writes are batched, and compared first,** so an unchanged row is
  never written again.
- **One tool call can be read in full.** A client asks, and the runner
  writes that call's input and output to a separate table, cut at 96 KB.
  It is deleted after a day. This works only while the runner is alive.
- **Clients read a tail.** A client watches the newest 30 rows of an
  open thread and reads older pages once.

Two things differ here:

- ThreadBear's runner is a Mac that stays, so its full record is always
  there. Here a sandbox is removed when its thread ends, and the full
  record goes with it. What remains is the copy in Convex. A task that
  needs more afterwards says to stop its sandbox and not remove it, or
  has the agent write its result somewhere.
- ThreadBear keeps messages for good. Here they are deleted by age (next
  section).

The log sits behind the small interface named under "Durable Objects for
threads".

### Sensitive data and retention

Dylan's rule: there must be a clear way to keep sensitive data out of
the control layer, for any thread and not only work email, and thread
data must not be kept for ever.

**Each thread has a log setting,** taken from its task or trigger:

| Setting | What the control layer stores |
|---|---|
| `standard` (default) | As under "Thread log": finished message text and one line per tool call. |
| `private` | No text. Each row has its kind, its time and the tool's name. The working line is one of a few fixed words. The thread's title is the task's name. |

**A connection can be marked sensitive.** Every thread that uses it is
private, whatever its task says. Marking "Google, work" once covers
every thread that reads work mail.

What `private` doesn't cover, stated plainly:

- A private thread's text can't be read from another device in the
  first version. It exists only in its sandbox. (See "Later" for the
  fix.)
- What the agent saves on purpose is stored like any other data: a task
  it adds to the list, a note it writes. A private task's prompt should
  say what the agent may write down.
- A webhook body is stored before anything acts on it. For a private
  trigger it is deleted when the thread ends.

**Secrets stay out in both settings.** Tokens are injected outside the
sandbox where the service allows it, so the agent never holds them. The
runner also removes the value of any secret it was given from text
before it writes a row.

**Retention.** A cron deletes in batches:

- the message and tool rows of a thread that ended more than 30 days
  ago. A task can set another age, or "keep". The thread's own row
  stays, with its title, status and times.
- stored webhook bodies, at the same age.
- tool calls read in full, after a day.
- finished commands in the runner queue, after a day.
- a sandbox's row, once the sandbox is gone.

Sandboxes themselves end by their TTL and by `ds9 sweep`.

### Left to the app's own design

The screens, the task model (lists, projects, statuses), the desktop
shell (Tauri is my lean, since Dylan already builds with it), sign-in
for the one owner, notifications, and the phone app beyond an
installable page.

## Spikes first

Each is a few hours and answers one question. S1 to S3 need a Docker
access token with the `sandbox:use` scope. S4 was mostly answered on
2026-11-25; what is left of it is below.

| | Question |
|---|---|
| S1 | Can a Convex Node action create a cloud sandbox, run a command, and delete it through the SDK? |
| S2 | Does the Claude CLI run headless in an API-made sandbox on a `setup-token` token? Can the token be a Docker stored secret instead of an environment variable? |
| S3 | Can DS9's kits be sent inline to the API, or does the cloud need a prebuilt image? |
| S4 | Do the tailnet kit and a project kit also survive a move to the cloud and back on the built-in `claude` name? (The harness kit does.) |
| S5 | After a move in each direction, does `--resume <id>` continue the session once the Claude folders are carried? |
| S6 | Does the Claude CLI work against Ollama from inside a local sandbox, and against OpenRouter? |
| S7 | Does a sandbox moved to the cloud by `sbx` show up in the API, so the cloud backend can drive it? And can `sbx` see and move to local a sandbox the API made? |
| S8 | Network rules on a running sandbox, local and cloud. Does the policy log name refused hosts? Does a refused request wait for an approval or fail at once? Does a rule added for one sandbox take effect while it runs, and can the API add one with the laptop off? Does a kit that allows `**` work? |

## Order of work

1. Spikes S1 to S5, S7 and S8.
2. **DS9 core:** both backends, `create`, `exec`, `run`, `ls`, `stop`,
   `start`, `rm`, the CLI, and the network feedback and allow commands.
3. **DS9 agent and move:** `agent`, carry, `move` both ways, `sweep`, the
   tailnet layer, and the `ds9-subagents` skill rewritten on `ds9 agent`.
4. **DS9 T3 layer:** the T3 server kit, `link` and `pair` on the
   TypeScript version. Then remove the Python code.
5. The assistant's UI design, as its own conversation.
6. **Assistant, first slice:** the Convex data, the runner, a web UI with
   tasks and threads, a thread started by hand in a local sandbox, the
   log setting and the retention cron.
7. **Second slice:** schedules, webhooks, presence routing, cloud
   threads, move to cloud, connections, allowing a refused host from a
   client.
8. **Third slice:** the desktop shell with local events, Ollama and
   OpenRouter (after S6), the phone page, notifications.

Steps 2 to 4 don't wait on step 5.

## Calls I made

Dylan checked these on 2026-11-26. Calls 2, 3, 7 and 14 changed with
his comments.

1. DS9 keeps no database of its own.
2. `box.agent` runs the CLI headless and replaces T3 delegation for the
   simple case. The T3 layer is still ported, at the end of the DS9
   work.
3. The Python CLI stays until the TypeScript one covers its core
   commands and the T3 layer, then goes in one commit.
4. The tailnet layer is ported but off by default.
5. One agent runtime, the Claude CLI, for all three model settings.
6. The runner uses the Agent SDK to drive the CLI. Dylan accepted the
   subscription terms question.
7. Sandboxed threads run with permission checks off.
8. An Ollama task waits for the laptop unless it names a fallback.
9. A stalled thread offers "restart in cloud" and doesn't do it by
   itself.
10. Durable Objects are left out, with the thread log kept movable.
11. Convex, not Cloudflare, is the control layer.
12. DS9 never mounts a host folder. Code gets in by clone or by an
    uploaded snapshot, and changes don't come back by themselves.
13. An agent run is detached from its caller and its state lives in the
    sandbox.
14. Extra network hosts are named at create and become kit rules. DS9
    reports refused hosts, can allow one on a running sandbox, and can
    save the allowed hosts to the project's list. It never waits for an
    answer by itself.
15. Serverless callers can't build kits. They use a built-in name, an
    image, or a kit built ahead of time.
16. The tailnet layer serves a port the caller names, not T3.

## Changes from Dylan's review

He approved the design on 2026-11-26 and commented on it. What changed:

| His comment | Change |
|---|---|
| Sharing is still a long-term goal | Moved from "Non-goals" to "Later". |
| An always-on machine with a simple agent loop could come later | Added to "Later". |
| Could Convex or Durable Objects carry the session folders? | Answered under "Constraints and findings" and "When the laptop goes away". DS9 keeps carrying them. Saving transcripts in Convex is the first later addition. |
| Support Node 26 and onward only | Done, in "Shape". Convex's Node actions can run on 26. |
| `box.agent` must take a model and an effort level | Done, in "Library". |
| Feedback for refused requests, an approval flow, a way to update the kit, an "allow all" kit | "Network" is rewritten, with spike S8. |
| Port the T3 layer, towards the end | Done: "Optional layers", "What happens to the Python CLI", step 4 of "Order of work". |
| The assistant's repo is `dgoings/deckard` | Named in the introduction and "The assistant". |
| Cut the task-status trigger | Cut from "Triggers" and the order of work. Listed in "Later". |
| Sandboxed threads run in full auto mode | "Approvals" names the permission mode. |
| Follow ThreadBear's model for the thread log | "Thread log" is rewritten from ThreadBear's code. |
| Keep sensitive data out of the log, not only work email. Clean up thread data by age. | New section, "Sensitive data and retention". |
| Subscription terms: accepted | Recorded in "Constraints and findings" and call 6. |

Calls in these changes that are mine, for Dylan to correct if wrong:

1. "Full auto" means the `bypassPermissions` mode, not the mode named
   `auto`.
2. Hosts allowed on a running sandbox are kept in a file in its home, so
   they survive a move, and `ds9 net save` writes them to
   `.ds9/sandbox.json`.
3. An open network is never a default, and a schedule or webhook thread
   gets one only if its task says so.
4. A thread's log setting is `standard` or `private`. A connection
   marked sensitive makes every thread that uses it private. A private
   thread's text can't be read from another device in the first version.
5. Thread logs are deleted 30 days after the thread ends, unless the
   task sets another age.
6. Saving session transcripts to Convex waits until after the first
   version.
7. Following ThreadBear means no live typing: clients show finished
   messages and a "working" line. The first draft said the text in
   progress would update twice a second.
8. When a sandbox is removed, the thread's tool output goes with it.
   Only the message text and one line per tool call remain.
