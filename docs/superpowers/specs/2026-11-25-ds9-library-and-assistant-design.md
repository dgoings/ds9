# DS9 as a sandbox library, and the assistant app

Written 2026-11-25. Dylan approved it on 2026-11-26 with comments, and
this version has them applied ("Changes from Dylan's review" lists
them). Later that day the spikes were run and Dylan changed the network
default; "Changes after the spikes" at the end lists what moved. It
replaces the 2026-11-10 sessions and portal design, which was never
approved.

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

Checked on 2026-11-25 and 2026-11-26. Each is from Docker's or
Anthropic's docs unless marked "tested". The tested ones are written up
in `docs/spikes.md`, under the section named in "Spikes first". They
were run on `sbx` 0.54.1 and `@docker/sandboxes` 0.53.0.

- **Docker has a web API for cloud sandboxes**, with a TypeScript SDK,
  `@docker/sandboxes` (0.53.0, first published 2026-09-24). It needs a
  Docker access token with the `sandbox:use` scope and no `sbx` CLI. The
  API reference calls it experimental.
- **Tested: a Convex Node action drives it** (S1). The SDK bundles
  unchanged on Node 26. Create takes about 4 s, a command under a
  second, delete under a second.
- **`sbx` and the API must be signed in to the same Docker account.**
  Tested: with two accounts, neither sees the other's sandboxes.
- **The API creates a sandbox from an image or a named agent plus kits.**
  A kit must be sent inline; the API has no way to name one in a
  registry.
- **Tested: the inline kit format is version 2 only** (S3). It is one
  JSON document with no Dockerfile. DS9's kits are version 3 and the API
  refuses them. `sbx --cloud create --kit <folder>` builds version 3
  kits into a cloud template, private to the account, which the API
  lists as an image and can create from in 2 to 3 s.
- **Tested: the API makes x86_64 sandboxes unless asked** (S7). It makes
  arm64 when the create call names that platform, or when the image is
  arm64.
- **The API can run a command and return stdout, stderr and the exit
  code,** start a long process and page its output, read and write files,
  publish a port as an HTTPS URL, and hold secrets. A stored secret can
  be injected into a request header for named hosts as the request
  leaves the sandbox, so the sandbox itself only sees a placeholder.
- **Moves exist only in the `sbx` CLI.** A move needs the laptop.
- **Tested: `sbx` and the API see the same sandboxes** (S7). A sandbox
  `sbx` moved to the cloud is listed by the API under its `sbx` name as
  the display name, and the API can run in it, renew, stop, start and
  delete it. A sandbox the API made is listed by `sbx` and moves to the
  laptop if it is arm64. It arrives as a `shell` sandbox, not a `claude`
  one, and the cloud copy keeps running until someone deletes it.
- **Tested: a move to the cloud and back works** for a sandbox made from
  the built-in `claude` name with the harness kit, the tailnet kit and a
  project kit on top (S4). It failed moving back for one made from
  `docker.io/docker/sbx-kit-claude:latest`, which is what the Python DS9
  uses (tested on `sbx` 0.51.0, not repeated on 0.54.1). So DS9 switches
  to the built-in name.
- **Tested: a kit's files survive every move; network rules don't**
  (S4, S8). The rules of added kits reach the cloud and are lost coming
  back. A rule added to one sandbox while it runs is lost going out.
- **Tested: the Claude session folders travel with the sandbox** (S5).
  On 0.54.1 they arrived in all four moves with nothing carried by
  hand. Earlier versions left them behind, which is why the Python DS9
  packs them. Dylan asked whether the Convex thread data could do this
  job instead. Not for DS9, which must work for callers that have no
  Convex. For the assistant it could help in one case, described under
  "When the laptop goes away".
- **Tested: `sbx` reports and changes network rules on a running
  sandbox** (S8). `sbx policy log <box> --format json` lists the hosts
  the sandbox was allowed and refused, with a count and a reason. A
  refused request fails at once. `sbx policy allow network --sandbox
  <box> <hosts>` adds a rule for one sandbox, takes effect with no
  restart, and works with `--cloud`. Several hosts go in one
  comma-separated argument. The pattern `**` allows every host over
  TCP, and the rule survives a stop and a start. `sbx` never lets a
  sandbox send UDP directly.
- **Tested: an open sandbox on the laptop reaches the laptop's own
  services** (follow-up checks). With `**` allowed, a request to
  `host.docker.internal` reached a listener bound to the laptop's
  `127.0.0.1`. A deny rule for `localhost,host.docker.internal` stops
  that and leaves the internet open. Other machines on the home network
  are reachable too; a deny rule for those is not tested.
- **Tested: a deny beats an allow in the same sandbox** (checks of
  2026-11-27). With `localhost` denied, allowing `localhost:<port>`
  changes nothing, so an open sandbox can't be given one laptop port
  back. A restricted sandbox that allows `localhost:<port>` reaches
  that one port on the laptop and no other. `sbx` refuses a pattern
  that would mean "every host except `localhost`".
- **Tested: `sbx`'s allow replaces the rules of a sandbox the API
  made** (follow-up checks). After `sbx --cloud policy allow` on such a
  sandbox, the hosts it was created with stopped working, the Claude
  hosts among them. Reading the rules through the API first and giving
  `sbx` the old and new hosts together keeps them all.
- **Tested: the API reads a cloud sandbox's rules and its policy log.
  The SDK has no call that changes the rules while it runs** (S8). The
  log lags by a minute or two. Rules are given at create. A sandbox
  created with rules gets its own policy in the account; editing that
  policy takes effect after a stop and a start, about a minute, as long
  as `sbx` has never changed that sandbox's rules. `sbx` changes rules
  at once with a call named `UpdateNetworkPolicy`, which the SDK
  doesn't have. Calling it directly is not tried.
- **Tested: a cloud sandbox created with no rules has an open network**
  (S3, S8). The Docker account's default policy, "Open", allows every
  host. Naming a policy at create makes the sandbox deny-all plus that
  list.
- **Convex Node actions run on Node 22, 24 or 26**, chosen in
  `convex.json` (Convex docs, read 2026-11-26).
- **Cloud limits:** 10 running and 50 stored sandboxes by default. The
  CLI enforces 24 hours from creation. A stopped sandbox can be started
  again (spike of 11-02).
- **The Claude subscription works only through the Claude Code CLI.**
  `claude setup-token` makes a one-year token for "CI pipelines and
  scripts". It is set as `CLAUDE_CODE_OAUTH_TOKEN`. It must be made on a
  machine with a browser.
- **Tested: the CLI runs headless in an API-made sandbox on that token**
  (S2). Two ways work. The token in the one process's environment works,
  and then the agent's process holds it. Stored as a Docker secret of
  the OAuth kind, it also works, and then the sandbox never holds it:
  Docker's proxy adds it outside. That second way isn't one Docker
  documents for this token, and it leans on a refresh token that can't
  work. A plain token secret and a custom header secret both fail.
  Dylan chose the environment route only (2026-11-27).
- **Tested: in a local sandbox, `sbx`'s own stored Claude sign-in
  wins** (S5). While `sbx` has one, its proxy puts it on every request
  to Anthropic, whatever the sandbox sent, so a token passed by DS9 has
  no effect. On 2026-11-26 the stored sign-in on Dylan's laptop had
  expired and could not be renewed, so Claude could not run in a local
  sandbox at all.
- **Tested: with no stored sign-in, the token works in a local
  sandbox** (checks of 2026-11-27). Dylan had the stored sign-in removed
  (`sbx secret rm anthropic`). A new sandbox then gets
  `SBX_CRED_ANTHROPIC_MODE=none`, and the `setup-token` token in the
  one process's environment works: first reply in about a second.
- **Tested: the CLI's default model depends on how the token arrives,**
  and `claude -p` waits three seconds for stdin (S2).
- **The Agent SDK runs that same CLI as a child process.** Its docs say
  third-party developers may not offer claude.ai login in their products
  without approval. They don't address one person's own tool. Dylan
  accepted this on 2026-11-26.
- **The CLI can be pointed at other model servers** with
  `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`. OpenRouter and Ollama
  each document this. Anthropic doesn't support non-Claude models this
  way, so quality is unknown until tried.
- **A session resumes by ID** (`--resume <id>`), from a transcript file
  under `~/.claude/projects/`. Resuming on another machine is
  undocumented. Tested: a session started in a cloud sandbox resumed
  there after a move to the laptop and back, twice (S5). Tested on
  2026-11-27: a session started in a local sandbox resumed in the cloud
  after a move, and again on the laptop after the move back, on the
  same token.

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
  network: "open" | "restricted", // optional: "open" unless the project says otherwise
  allow: ["registry.npmjs.org"], // optional: the hosts a restricted sandbox may reach
  arch: "arm64",                 // cloud only: the default, so it can move to the laptop
  labels: { purpose: "tests" },
})

const r = await box.exec(["npm", "test"], { cwd, env, timeoutMs })
// r.exitCode, r.stdout, r.stderr

const p = await box.start(["npm", "run", "dev"], { label: "dev" })
await p.output({ from })         // page through retained output
await p.wait(); await p.signal("TERM")

await box.files.write(path, data); await box.files.read(path)
const url = await box.publish(3000)   // cloud: HTTPS URL

await box.network.reached()      // hosts the sandbox reached, with counts
await box.network.blocked()      // hosts a restricted sandbox was refused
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
  level, and both are passed to the CLI as given. The model is
  optional (Dylan, 2026-11-27): `ds9 agent` uses `--model`, then the
  environment variable `DS9_AGENT_MODEL`, and with neither the CLI
  picks its own default, which changes with how the token arrives. The
  run's status names the model that ran. On a cloud sandbox it first
  makes sure the time limit is far enough away, and `ds9 sweep` renews
  the limit while a run is going, up to the cloud's 24-hour ceiling. It closes the CLI's stdin. It can resume a session ID. It runs with the CLI's permission checks off, because the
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

An upload never takes a file from outside the folder: a file reached
through a linked parent folder is left out. A checkout nested inside the
folder follows the ignore rules of the checkouts around it. A folder
that is not a Git checkout is uploaded whole.

**A Git identity.** A new sandbox gets a Git name and email as the last
step of `create`, so that commits work there, the WIP commit of the
backup before `ds9 rm` included. The identity is the `git` option, or
else this machine's own (`createDs9` reads it; `createCloud` has no
machine to read, so its caller passes one). DS9 never replaces an
identity the sandbox already has. With none to give, `create` succeeds
and warns.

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
- **Claude, on both sides:** the `setup-token` token, passed to
  `box.agent`. DS9 gives it to that one process's environment as
  `CLAUDE_CODE_OAUTH_TOKEN` and never writes it to a file. Dylan chose
  this route only (2026-11-27): it is the documented one, and one token
  serves the laptop and the cloud. DS9 stores no Claude secret with
  Docker, and there is no `ds9.secrets.setClaude`.
- **What that costs:** the agent's own process holds the token, so an
  agent that is tricked can read it and, on an open network, send it
  out. That is one reason webhook threads and sensitive threads start
  restricted.
- **On the laptop `sbx` must have no stored Claude sign-in,** because
  its proxy would put that one on every request instead. Before the
  first local agent run DS9 checks `sbx secret ls`, and if a sign-in is
  there it stops and says to run `sbx secret rm anthropic`.

### Network

**A sandbox has full network access by default.** Dylan set this on
2026-11-26: the sandbox already limits what a downloaded program can do
to the laptop, and a new project shouldn't start with an allow list to
work out. A project becomes restricted when it is ready, through its
own kits and its allow list.

What an open network does not limit: an agent in an open sandbox can
send out anything it can read there. That is the code, and any token
its own process holds. So the other half of this default is that tokens
are injected outside the sandbox wherever the service allows it (see
"Credentials"). The Claude token is the exception: Dylan chose the
environment for it.

Open means the internet, not the laptop. With every host allowed, a
sandbox on the laptop could reach services listening on the laptop's
own `127.0.0.1` (tested), such as a database or a dev server. DS9
closes that with a deny rule. Other machines on the home network stay
reachable from an open sandbox on the laptop: Dylan chose to leave
that open (2026-11-27). Open is also TCP only: `sbx` refuses direct UDP
whatever the rules say.

A sandbox that needs one service on the laptop, such as a database, is
made restricted, with `localhost:<port>` in its allow list. It then
reaches that port on the laptop and no other (tested). An open sandbox
can't have this, because its deny rule beats any allow. So DS9 refuses
a `localhost` or `host.docker.internal` host on an open laptop sandbox
and says to make the sandbox restricted.

**Open.** `network: "open"`, the default. On the laptop DS9 adds two
rules to the new sandbox: one allows every host (`**`), with the same
command it uses to allow a single host, and one denies `localhost` and
`host.docker.internal`. The follow-up checks tested both, and that the
allow rule survives a restart. A kit that allows `**` also works (S8);
the rule is used because it is the mechanism DS9 needs after a move
anyway. In the cloud through the API it names no policy, which leaves
the account's default policy in force. That default is "Open" today
and can be changed on the account, so DS9 reads the new sandbox's mode
back and says so if it is not open. `ds9 ls` shows which sandboxes are
open.

**Restricted.** `network: "restricted"` at create (`--restricted`), or
`"network": "restricted"` in the project's `.ds9/sandbox.json`. The
sandbox reaches the hosts its kits allow, the hosts in the project's
allow list, and any passed as `allow: [...]`, and nothing else. On the
laptop that is `sbx`'s own behaviour with the open rule left off, which
on Dylan's laptop already reaches GitHub. In the cloud through the API,
DS9 creates with a deny-all policy that carries the same list, and adds
`github.com` when the sandbox is to clone a repo.

**Going from open to restricted.** `box.network.reached()` returns every
host the sandbox reached, with a count, read from its policy log.
`ds9 net <box>` prints it. `ds9 net save <box>` writes those hosts to
the project's allow list in `.ds9/sandbox.json`, sets the project to
restricted, and prints the change for Dylan to commit. The next sandbox
for that project starts closed with a list that already fits.

**Feedback in a restricted sandbox.** A refused request fails at once
(S8), so nothing waits. `box.network.blocked()` returns the hosts the
sandbox was refused, with a count and a reason. On the laptop it reads
`sbx policy log`; in the cloud it reads the API's policy log, which can
be a minute or two old. `ds9 run`, `ds9 exec` and `ds9 agent` print the
hosts refused during that command when it ends, and put them in the
`--json` result. A failed `npm install` then says which host to allow.
The cloud's delay means a short cloud command usually ends before its
refusals show; `ds9 net <box>` shows them a minute later.

**Allowing a host while it runs.** `box.network.allow(hosts)` adds a rule
to the running sandbox, and `ds9 net allow <box> <host>` does the same.
From the laptop this is `sbx policy allow network --sandbox`, with
`--cloud` for a cloud sandbox. It takes effect at once on both sides,
and the agent tries the request again. For a cloud sandbox the API
made, `sbx`'s allow would replace the rules it was created with, so DS9
first reads those through the API and sends the old and new hosts
together (tested twice).

**With the laptop off, allowing a host needs a restart.** The SDK has
no call that changes a running sandbox's rules. For a sandbox the API
created as restricted, DS9 edits the sandbox's policy, stops it and
starts it, which takes about a minute and ends what was running; the
agent then resumes its session (tested twice). That works only while
`sbx` has never changed the sandbox's rules. For a restricted sandbox
that `sbx` moved to the cloud, or one whose rules `sbx` has changed,
there is no laptop-off route with this SDK. Calling the API's
`UpdateNetworkPolicy` directly, as `sbx` does, might give one and is
not tried. Open sandboxes never need any of this, so with the new
default it matters only for projects that chose to be restricted.

**After a move, DS9 puts the rules back.** No rule travels reliably
(S4, S8). Before a move DS9 reads the sandbox's rules from outside it:
`sbx policy ls` on the laptop, the API's rule listing in the cloud.
After the move it applies them again: the open rules for an open one,
and the same hosts for a restricted one. DS9 keeps no list of hosts
inside the sandbox. An earlier draft kept one in
`~/.ds9/allowed-hosts`; a program in the sandbox could write to that
file and so widen its own rules.

**Who approves.** DS9 never waits for an answer by itself. A caller that
has a person in front of it can ask. `ds9 agent`, followed from a
terminal, prints each refused host and the command that allows it. The
assistant shows refused hosts on a restricted thread in every client,
with "allow for this thread" and "allow and save for this task".

**In the assistant,** a thread is open unless its task or its project
says restricted. Two kinds start restricted until Dylan says
otherwise: a thread started by a webhook, and one that uses a
connection marked sensitive (see "Changes after the spikes"). Guessing
wrong costs one extra "allow" in one direction and private data sent
out in the other.

### Kits

- **Local:** as today. A kit can be a folder, and a repo can declare its
  own in `.ds9/sandbox.json`. DS9 resolves and builds them on the
  machine it runs on.
- **Cloud, from the laptop:** the same, since the laptop can build.
- **Cloud, from serverless code (`ds9/cloud`):** nothing can be built
  there, and the API refuses DS9's version 3 kits sent inline (S3). So
  in the cloud a project's kit set is an image. `ds9 kit build --push`
  on a laptop builds the kits into a cloud template in the Docker
  account and prints its name. `ds9/cloud` creates from that name, a
  built-in name, or a public image reference, and sends Docker's own
  `claude` kit inline with it so the agent's settings and credential
  handling are in place. The SDK has no public call that returns that
  kit's bytes: S3 read them out of the SDK's own source file, which
  serverless code can't do. The next plan has to find a route, such as
  copying the bytes into DS9 at build time. It also accepts a small version 2 kit inline,
  for a caller that only needs a file or a setting added. No registry
  outside Docker is needed.
- **Only the named kit's own hosts apply to a sandbox the API makes.**
  With a deny-all policy the `claude` kit's hosts held (S8). Hosts from
  DS9's kits can't arrive that way, because those kits aren't sent, so
  DS9 passes them in the create call's policy (see "Network").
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
| `ds9 net <box>` | List the hosts it reached and the hosts it was refused. `ds9 net allow <box> <host>` allows one while it runs. `ds9 net save <box>` writes the hosts it reached to the project's list and sets the project to restricted. |
| `ds9 kit build --push` | Build a project's kits into a cloud template for serverless callers. |
| `ds9 link`, `ds9 pair` | The T3 layer, as today (see "Optional layers"). |
| `ds9 ls` | List sandboxes, local and cloud. |
| `ds9 move <box> --to cloud\|local` | Move it. |
| `ds9 stop`, `start`, `rm` | As named. `rm` backs up first, as today. |
| `ds9 sweep` | Stop idle local sandboxes and remove finished ones. |

### Moves

A move runs on the laptop only, and it is `sbx move` in both directions
(S4, S7). The steps:

1. Back up: commit work in progress and push, if there is a repo.
2. Pack the Claude session folders into the sandbox's home, as today's
   `ds9 move` does. On `sbx` 0.54.1 they travel anyway (S5), so this is
   a safety copy.
3. Remove any old copy with the same name on the far side. `sbx move`
   refuses while one exists.
4. Run `sbx move`.
5. Check that each session's transcript arrived. Unpack the safety copy
   only if one is missing.
6. Put the network rules back (see "Network").
7. Remove the source and the move's leftover template once the new one
   is confirmed running. After a move to local the cloud copy is still
   there: one the API made keeps running (S7), and one `sbx` made is
   "hibernating" for up to a minute (S4). DS9 waits and then deletes
   it.

A move stops running processes. The caller restarts what it needs. For
an agent, that means calling `box.agent` again with the session ID.

After a move to the cloud, the cloud backend finds the sandbox by its
display name, which is its `sbx` name, and can stop, renew or remove it
with the laptop off (S7). A cloud sandbox also always has a TTL, so one
that nothing can reach still ends.

A sandbox the API made can move to the laptop only if it is arm64, which
is why `ds9/cloud` asks for that by default. It arrives as a `shell`
sandbox. Whether Claude then runs in that one on the laptop is not
tested. For a sandbox the laptop made, the round trip is tested
(2026-11-27): a Claude session started on the laptop resumed in the
cloud and again back on the laptop.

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

Package name and layout, the exact option names, how `ds9 kit build
--push` makes a cloud template (today by creating a sandbox with
`sbx --cloud create --kit` and removing it; `sbx --cloud template load`
may avoid the sandbox), the output paging details, and how `sweep`
decides "idle".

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

The Claude token never reaches the sandbox's disk. It goes through the
code exchange into the runner's memory, and the runner gives it to the
agent process's environment. Dylan chose this route only (2026-11-27);
the stored-secret route of S2 is not used.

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

A refused network host is the one thing a sandboxed thread does raise,
and only a restricted thread can have one (see "Network" under DS9). It
shows on the thread, and Dylan can allow the host from any client. If
the thread is in the cloud and the laptop is off, allowing it restarts
the sandbox, which takes about a minute, and the client says so before
he confirms.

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

Each answers one question. All but S6 were run on 2026-11-26. The last
column names the section of `docs/spikes.md` with the method and the
results.

| | Question | Answer | Section |
|---|---|---|---|
| S1 | Can a Convex Node action create a cloud sandbox, run a command, and delete it through the SDK? | Yes. | "A Convex action drives a cloud sandbox" |
| S2 | Does the Claude CLI run headless in an API-made sandbox on a `setup-token` token? Can the token be a Docker stored secret instead of an environment variable? | Yes to both. The stored secret has to be the OAuth kind, which is not a documented route for this token. | "Claude headless in an API-made sandbox" |
| S3 | Can DS9's kits be sent inline to the API, or does the cloud need a prebuilt image? | A prebuilt image. The API takes only version 2 kits inline and DS9's are version 3. | "Kits through the API" |
| S4 | Do the tailnet kit and a project kit also survive a move to the cloud and back on the built-in `claude` name? | Their files do. Their network rules are lost coming back and have to be put back. | "Kits and a session through a round trip" |
| S5 | After a move in each direction, does `--resume <id>` continue the session once the Claude folders are carried? | Yes into the cloud, and the folders travel without being carried. **Open on the laptop:** Claude couldn't sign in there. | "Kits and a session through a round trip" |
| S6 | Does the Claude CLI work against Ollama from inside a local sandbox, and against OpenRouter? | Not run. It waits for the assistant's third slice. | |
| S7 | Does a sandbox moved to the cloud by `sbx` show up in the API, so the cloud backend can drive it? And can `sbx` see and move to local a sandbox the API made? | Yes to both. The API-made one must be arm64. | "sbx and the API see the same sandboxes" |
| S8 | Network rules on a running sandbox, local and cloud. Does the policy log name refused hosts? Does a refused request wait for an approval or fail at once? Does a rule added for one sandbox take effect while it runs, and can the API add one with the laptop off? Does a kit that allows `**` work? | The log names them. A refused request fails at once. A rule added through `sbx` takes effect at once on both sides. The API can't add one to a running sandbox; with the laptop off it takes a restart. The open kit works. | "Network rules on a running sandbox" |

## Order of work

1. Spikes S1 to S5, S7 and S8. Done on 2026-11-26, except the laptop
   half of S5.
2. **DS9 core:** both backends, `create`, `exec`, `run`, `ls`, `stop`,
   `start`, `rm`, the CLI, and the network commands (`net`, `net allow`,
   `net save`).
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
14. A sandbox is open by default (Dylan's change of 2026-11-26). A
    restricted one names its hosts at create. DS9 reports the hosts a
    sandbox reached and was refused, can allow one on a running
    sandbox, and can save the reached hosts to the project's list. It
    never waits for an answer by itself.
15. Serverless callers can't build kits. They use a built-in name, an
    image, or a cloud template built ahead of time on a laptop.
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
   gets one only if its task says so. (Dylan reversed this the same
   day: open is the default. See "Changes after the spikes".)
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

## Changes after the spikes

Made on 2026-11-26, after Dylan approved the design.

**From Dylan:** the default sandbox has full network access, and a
project gets more restricted as its kits are refined. "Network" is
rewritten around that. The option that was `network: "open"` is now the
default, and `network: "restricted"` is the choice a project makes.

**From the spikes,** where an answer changed what he approved:

| What the design said | What it says now | Why |
|---|---|---|
| A kit for serverless callers is built ahead of time and pushed to GitHub's registry. | It is built into a cloud template in the Docker account. No other registry. | S3: the API refuses DS9's kits inline and can't pull one by reference. |
| Extra hosts become kit rules, "the only ones that travel in a move". | DS9 puts the whole list back after every move. | S4, S8: kit rules are lost coming back, and added rules are lost going out. |
| DS9 carries the Claude session folders across a move. | They travel by themselves. The pack is kept as a safety copy. | S5. |
| A host can be allowed on a running thread from any client. | True while the laptop is on. With it off, a restricted cloud thread is restarted to take the rule, and one whose rules `sbx` has changed can't take it. | S8: the SDK has no call for it. A direct call to the API is not tried. |
| An open sandbox reaches everything. | On the laptop it reaches every internet host over TCP, and DS9 denies the laptop's own `localhost`. | Follow-up checks: an open sandbox reached a service on the laptop's loopback. |
| Hosts added while running are kept in `~/.ds9/allowed-hosts` in the sandbox. | DS9 reads a sandbox's rules from outside it, and keeps no list inside. | Review: a program in the sandbox could write the file and widen its own rules. |
| `sbx` allows a host on any cloud sandbox. | For one the API made, DS9 sends the existing hosts with the new one. | Follow-up checks: `sbx`'s allow replaced the create-time rules, the Claude hosts included. |
| `box.agent` takes an optional Claude token, local or cloud. | It takes the token on both sides and gives it to the one process's environment. No Claude secret is stored, and `sbx` must have no stored Claude sign-in. | S2, S5, and Dylan's answers of 2026-11-27. |
| A host is allowed on any sandbox. | A `localhost` host is allowed only on a restricted laptop sandbox. | Checks of 2026-11-27: a deny beats an allow. |
| A cloud sandbox's size and name are the caller's only choices. | `ds9/cloud` also asks for arm64 by default. | S7: an x86_64 sandbox can never move to this laptop. |

**Answered by Dylan on 2026-11-27:**

1. **Claude in a local sandbox.** He had `sbx`'s expired Claude sign-in
   removed. The `setup-token` token then works locally, and the laptop
   half of S5 passed. One token serves both sides.
2. **Where the Claude token lives.** In the agent process's environment
   only. The undocumented OAuth-kind secret is not used.
3. **Webhook threads and sensitive connections** start restricted, as
   written.
4. **The home network** stays reachable from an open sandbox on the
   laptop. The laptop's own services stay closed. One laptop port can
   be opened for a restricted sandbox.

**Still open:** whether Claude runs on the laptop in a sandbox the API
made, which arrives as a `shell` sandbox. The next plan's first task
checks it.

## Changes from the build

Made on 2026-11-27, while the core plan was built. Each is a call the
build made without Dylan; the final message of that build lists them
with what each costs if it is wrong.

| What the design or plan said | What the code does | Why |
|---|---|---|
| Nothing about a Git identity. | `create` gives a new sandbox one (see "Getting code in"). | A cloud sandbox had none, so `git commit` failed there, and so did the backup before `ds9 rm`. |
| `ds9 rm` backs up the repos in the sandbox's home folder. | It also backs up repos inside `/home/agent/workspace`, inner repos first. | An upload of a folder that holds several checkouts puts them there. |
| An upload falls back to the whole folder when Git fails. | Only when Git says the folder is not a checkout. Any other Git failure stops the create. | A broken checkout would have been uploaded with its ignored files, secrets included. |
| A failed `run` removes its sandbox. | It does, and when the removal fails too, or `keep` is set, the error names the sandbox. | A generated name can't be found by the caller. |
| `ds9 exec` reports the hosts refused during the command. | It still does. When the network log can't be read, the command's result is kept and one warning says so. | The command has already run. |
| A cloud create resolves when the sandbox is running. | The adapter creates, then waits. A sandbox that doesn't start is removed. | A half-made cloud sandbox was left behind and billed. |
| The API says whether a cloud sandbox is open (`allowAll`). | It always says `denyAll`. Open is a `**` row from the account's default in the effective rules. | Measured by the live suite. See `docs/spikes.md`. |
| `ds9 ls` shows every sandbox's network. | For a cloud sandbox whose rules `sbx` has changed it shows none: the API refuses the read. It is never shown as open. | Measured by the live suite. |
| `ds9 create <name>` | A stray argument to `create`, or to `run` before `--`, is a usage error. | `ds9 create ds9-a` made a sandbox under another name. |
| The project file is read from the uploaded folder. | Also from the folders above it, up to the top of its checkout. `ds9 net save` writes to the file it finds. | Final review: `ds9 run` from a subfolder of a restricted project made an open sandbox. |
| `ds9 rm` backs up, then removes. | It refuses when the working folder has files outside a Git checkout, as an uploaded folder does. `--force` is the way through. | Final review: an uploaded sandbox was removed with nothing saved and no word. |
| A generated name ends in four random characters. | Five. | Final review: the Python `ds9 sweep` takes the four-character shape for its own workers and would remove them with its narrower backup. |
| An exit code of 124 from `sbx exec` is a timeout. | Only when DS9 set a timeout and the runner says it fired. Otherwise it is the command's own result. 125 is still "could not run", with the output kept. | Final review: `ds9 run -- timeout 60 npm test` lost its output. |
| A damaged `.git` was not covered. | An upload is refused when Git won't accept the folder's `.git`. | Final review: ignored files went up with the whole folder. |
| `--restart` on a cloud allow. | It restarts even when `sbx` could add the rule. | Final review: the flag did nothing on the laptop. |
| Any host pattern can be allowed. | `**` and `*` are refused in an allow list. | Final review: `--restricted --allow '**'` made an open laptop sandbox with no `localhost` deny. |
| Nothing about an interrupt. | `create` and `run` take a `signal`. When it fires, DS9 removes the sandbox the call made and rejects. `ds9 run` and `ds9 create` do this on Ctrl-C and exit 130. A kept sandbox is left and named. A sandbox under a name the person gave is not removed when the create itself failed, because another call may have made it. | Final review, then Dylan's answer of 2026-11-27. |
| A usage error with `--json` wrote nothing on stdout. | It writes one JSON line with step `usage`, and exits 2. | Dylan's answer of 2026-11-27. |

**Answered by Dylan on 2026-11-27,** after the build:

1. **The three calls of the final review stand:** `ds9 rm` refuses a
   working folder that is not a checkout, generated names end in five
   characters, and the project file is found from a subfolder.
2. **A folder that is in no checkout is uploaded whole.** A checkout
   inside it goes up with its ignored files. That stays.
3. **The backup pushes the branch that is checked out.** Stashes and
   other unpushed branches are not saved. That stays.
4. **A usage error with `--json` writes one JSON line.** Done.
5. **`ds9 ls` shows no network for a cloud sandbox whose rules `sbx`
   has changed.** That stays.
6. **`run` and `create` clean up after an interrupt.** Done.

**Still open, for the next plan:** a cloud sandbox is open because the
Docker account's default is Open. DS9 does not ask for it. The API may
take an explicit rule that allows every host at create. Check that
once, so that open means open on any account.

**From the agent and move build (2026-11-28).** Step 3 of "Order of
work". Each row is something the code does that the text above does not
say. The plan's closing section, "Changes made while building", has the
detail.

| What the design or plan said | What the code does | Why |
|---|---|---|
| An open cloud sandbox is open because the account's default is Open (still open above). | A cloud create for an open sandbox asks for every host by rule (`**`). | Measured: the API takes that rule, and it holds whatever the account's default is. |
| A run's state is the process and its retained output. | A run is a folder of files inside the sandbox, `/home/agent/.ds9/runs/<id>/`: `meta.json`, `boot`, `pid`, `stdout`, `stderr` and `exit`, written by a fixed shell runner. The same on both sides. `meta.json` is written as a file, never through stdin. | One record any machine can read, on either side and after a move, with no database. |
| Nothing about a run whose sandbox went away. | A run reads `running`, `exited` or `lost`. `lost`: no exit code and the process is gone, or the sandbox's boot id has changed since it started. A lost agent run is an error, `the sandbox stopped or moved while this ran`, and its session is resumed by hand. | A stop, a move or the time limit ends the process, and its number may belong to another one later. `wait` and `ds9 agent attach` must end. |
| A cloud run keeps going when the laptop sleeps. Nothing about a laptop run. | A laptop run is held by a process on the laptop: an `sbx exec` that stays attached, which DS9 doesn't wait for. If it is killed or the laptop sleeps, the sandbox stops about 30 seconds later and the run reads `lost`. | Measured: a laptop sandbox stops about 30 seconds after its last `sbx exec` ends, and a process started inside it dies with it. |
| `box.start` and the agent calls work on a sandbox. | On a cloud sandbox that is not running they are refused: `Start it first: ds9 start <name> --cloud`. A laptop sandbox is started by the next `sbx exec`, as `ds9 exec` already does. | A stopped laptop sandbox is its idle state. A cloud sandbox is never started as a side effect. |
| `box.agent` first makes sure the time limit is far enough away. | Far enough is `ttl`, 8 hours unless given. When the limit is sooner, the start renews it, counted from now. A refused renewal is a warning on the run, which starts anyway. | Measured: a renewal is counted from now and can't shorten the limit. |
| `ds9 sweep` stops idle local sandboxes and removes finished ones, and renews a cloud limit while a run is going. | The rules (`LIMITS` in `src/local/sweep.ts`): renew a running cloud sandbox with under 2 hours left and a run going, to 8 hours; stop a laptop sandbox `sbx` last used 4 hours ago with no run going or changed in 4 hours; remove, after the backup, a sandbox stopped 72 hours with no copy on the other side; remove without a backup a stopped copy whose name runs on the other side, both an hour old; remove a `moved-` template an hour old whose sandbox is gone. It skips the Python sweep's names. It takes a lock, lists again before each action, and with no Docker credentials sweeps the laptop only. | The hourly job gives each cloud sandbox two tries at renewal before its limit. Each guard keeps work that a move in progress or a stale listing would otherwise lose. |
| Optional layers are off unless asked for. | A layer is an entry in `layers` given to `createDs9`, asked for by name in `create({ layers })`: its kits are added, and it is told when a sandbox is created, moved and removed. DS9 keeps no record of which sandbox has which layer. A layer with a kit is refused on a cloud create. | The core does not import the tailnet code, and a kit can't reach a cloud create yet. |
| Put the network rules back after a move. | An open sandbox arrives restricted, and is opened again. A restricted sandbox that arrives open is stopped, and the move fails with both copies kept. | Measured: an open sandbox arrives restricted on both sides. Dylan's answer: a restricted sandbox must not go on open. |
| Remove any old copy with the same name on the far side. | Only a copy that is `stopped` and was made before the sandbox being moved is removed, before `sbx move`, without a backup, and the report warns that it did. It is decided before anything changes and checked again from a new listing just before the removal; every later error says it was removed. Any other copy there (running, starting, stopping, stopped but newer, or with no creation time) refuses the move and names both `ds9 rm --local` and `ds9 rm --cloud`. | `sbx move` refuses while one is there. Measured after the whole-branch review: an arrival gets a new creation time, and a laptop sandbox reads `stopped` whenever it is idle, so "not running" did not mean "left behind". |
| A command that names an existing sandbox takes `--cloud` for the cloud. | It also takes `--local` for the laptop copy; both is a usage error. Every command DS9 prints that names a copy gives its flag. | Whole-branch review: `ds9 rm <name> --force`, the advice after a move, removed the cloud arrival, since with no flag a stopped laptop copy gives way to a cloud one. |
| A move backs up first. | It still does by default. `ds9 move --no-backup` (`backup: false`) skips it, with a warning in the report. A backup that fails says so and names the flag. | Measured: a secret does not travel with a move, so a sandbox moved to the cloud can't push, and the backup before the move back fails. Without the flag it was stuck there. |
| The sweep removes a stopped copy whose name runs on the other side. | Only when the stopped copy was made before the running one, and both are an hour old; checked again just before the removal. A stopped copy that is newer, or a pair with a missing time, gets no action and a warning. | Whole-branch review: after a move to the laptop that left its cloud source running, the idle laptop arrival reads `stopped` and was taken for the source. |
| Nothing about input to a cloud sandbox. | A command given stdin in a cloud sandbox runs through `sbx --cloud exec -i` on the laptop. `createCloud` alone refuses it. | The API's run takes no stdin. The tailnet login after a move to the cloud needs it. |
| A move stops running processes. | The move lists the runs that were going, with each agent run's session id, and `ds9 move` prints the command that resumes each. A ttl is refused on a move to the laptop. | The caller needs the session id to go on. |
| Nothing about secrets after a move. | `--secret NAME` on a cloud create matches a stored secret by its name, or else by the service it is for, so `--secret github` finds `docker-sbx:github`. A move to the cloud lists the cloud account's stored secrets once the arrival runs, and warns when none is for GitHub. | Measured on 2026-11-29: the arrival takes the cloud store's secrets, so a moved sandbox can push once the store has a GitHub secret. See `docs/spikes.md`. |

**Answered by Dylan on 2026-11-29,** after the agent and move build:

1. **Step 3 is merged to `main` and pushed.**
2. **Closing the laptop during a cloud run works.** Dylan checked it by
   hand. See `docs/spikes.md`.
3. **A sandbox moved to the cloud can't push. Look for a way to give it a
   GitHub token.** This is the next piece of work. Until it is done,
   `ds9 move --no-backup` and the skill's "commit, don't push" stand.
4. **A run stays within 24 hours for now.** `--on-timeout restart` is not
   used.
5. **The sweep keeps its rule for a move's source:** it removes a stopped
   copy that is older than its running twin, both an hour old.
6. **A move removes a far copy only when it is stopped and older.** That
   stays, with `--local` on every command that takes `--cloud`.
7. **A command that starts a long process:** not decided. Dylan asked for
   more information.
8. **The hourly sweep job is not installed yet.** That is Dylan's to run.
9. **The calls made while building stand,** and so does the list left for
   later.

**From the T3 layer build (2026-12-01).** Step 4 of "Order of work". Each
row is something the code does that the text above does not say. The
plan's closing section, "Changes made while building", has the cost of
each call.

| What the design or plan said | What the code does | Why |
|---|---|---|
| A layer's daemon comes up from its kit's startup command. | A layer also starts its daemon as a run of its own, labelled `ds9 service: <layer>`, when a sandbox is started or arrives from a move and the daemon is not running (the plan's Task 3b). `ds9 runs` shows these runs. A move does not list them as interrupted, and the sweep does not count them as work. | Measured: a sandbox moved back to the laptop runs no kit startup command, so it had no `tailscaled` and no T3 server. |
| A layer is told when a sandbox is created, moved and removed. | It is also told when a stopped sandbox is started (the `started` hook). Its strings are warnings. | `ds9 start` after a move back has to bring the daemons back too. |
| After a move, each recent thread gets the Python CLI's resume message, word for word. | The message names the side the sandbox arrived on: `resumeMessage(where)`. | The Python text says "moved from local to cloud", which is wrong after a move back to the laptop. |
| The T3 kit pins T3 `0.1.9`. | It takes the latest release when the kit is built. A version can still be named with the kit's `t3Version`. | Dylan's call, 2026-12-01. Measured with `0.1.13`, the latest then. |
| A Python-made worker is found by its `worker.json`. | Nothing reads `worker.json`. The sweep owns every name that starts `ds9-`, so a Python-made worker is swept like any other sandbox. | No Python-made worker exists any more, and the Python CLI is removed. |
| A clone's `allow` list applies unless the caller gives `--allow`. | The two lists are joined. | A caller adding one host would otherwise drop every host the project needs. |
| A clone's project file is applied as written. | A laptop host in its `allow` list (`localhost`, `host.docker.internal`) is left out, with a warning that gives the `--allow` flag. The same host from `--allow` is kept. | The file comes from the repo. It must not open the laptop to a sandbox, and a move carries the rules to the cloud. |
| A cloud create with a repo reads its project file. | It reads it with `{ fetch: false }`: the kit entries are checked, nothing is fetched, and the kits are left out with a warning. The file's network and allow list still apply. | A cloud create can't take kits yet, so fetching them only cost time. |
| A failed `t3 environment link` has its output in the error. | The output has the pairing code replaced by `<redacted>` before it is cut to its last 2,000 characters. | Cutting first could leave part of the code where the replacement no longer matched it. |

