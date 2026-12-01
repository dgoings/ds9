# Using the TypeScript ds9

This is the TypeScript library and command line. It makes Docker sandboxes
on the laptop (through the `sbx` CLI) and in Docker's cloud (through the
`@docker/sandboxes` SDK). Until the Python code is removed, the command is
`bin/ds9t`; this page writes it as `ds9`. Snippets are for fish.

A sandbox is named `ds9-<something>`. DS9 keeps no database: the sandboxes
themselves are the record, and a run's record is files inside its sandbox.
On the laptop DS9 writes `.ds9/sandbox.json`, on `ds9 net save`, and for the
sweep a lock file, a log and a launchd job (see `ds9 sweep`). It never mounts
a laptop folder into a sandbox; `--upload` copies one in.

## What works in this version

- Create, run, exec, list, stop, start and remove, on the laptop and in the
  cloud, with open or restricted networks.
- Upload a folder (the files Git would list), or clone `owner/name` from
  GitHub.
- See the hosts a sandbox reached or was refused, allow more, and save the
  hosts a sandbox used into the project's `.ds9/sandbox.json`.
- Run a headless Claude session in a sandbox, leave it, and pick it up later
  (`ds9 agent`). Long processes in the library (`box.start`).
- Move a sandbox between the laptop and the cloud, both ways, with its
  sessions and its network rules (`ds9 move`).
- Sweep idle and finished sandboxes, by hand or every hour (`ds9 sweep`).
- Put a laptop sandbox on the tailnet and serve a port from it
  (`ds9 create --tailnet`, `ds9 serve`).

What waits for the next plan, and what to know until then:

- **A project with kits can't be created in the cloud yet.** The cloud can't
  build a kit, and this version has no command that builds a template from
  one to pass as `--base`. That comes with the next plan.
- **Allowing a host in the cloud needs `sbx` signed in to the token's Docker
  account,** or `--restart`. With `sbx`, the rule takes effect at once. With
  `--restart` the sandbox is stopped and started again (about a minute), which
  interrupts what is running.
- **The cloud's network log can be two minutes old.** A short cloud command
  rarely reports the hosts it was refused; run `ds9 net <box> --cloud` a few
  minutes later.
- **A cloned repo's `.ds9/sandbox.json` isn't applied.** A file from inside a
  sandbox could have been written by a program there, so DS9 only warns when
  it asks for kits or a restricted network. Pass `--kit`, `--restricted` and
  `--allow` yourself.
- **Open means TCP to the internet.** Not UDP, and not the laptop's own
  `localhost`: an open laptop sandbox is denied `localhost` and
  `host.docker.internal`, and a deny beats an allow. A sandbox that needs one
  service on the laptop is created with
  `--restricted --allow localhost:<port>`. `ds9 create` and
  `ds9 net allow` refuse a `localhost` host on an open laptop sandbox and say
  so.
- **A run on the laptop is kept going by a process on the laptop.** If that
  process is killed, or the laptop sleeps, the sandbox stops about 30 seconds
  later and the run reads `lost`. A cloud run goes on with the laptop closed.
  See "Runs".
- **A cloud sandbox can push when the Docker cloud account has a GitHub
  secret.** A sandbox moved to the cloud takes the secret from the account
  by itself. A sandbox made there needs `--secret github`. With no GitHub
  secret in the account, neither can push. See "The GitHub secret".
- **The tailnet layer is for a sandbox made on the laptop.** A cloud create
  can't take its kit yet. Make the sandbox on the laptop and move it.
- **No command starts a long process.** `ds9 agent` starts an agent run.
  A long process, such as a server for `ds9 serve`, is a library call for now:
  `box.start`.
- **A cloud run stops at the cloud's 24-hour ceiling.** See "The time limit of
  a cloud run".

## Installing

DS9 needs Node 26 or newer. With nvm:

```fish
nvm install 26
```

`bin/ds9t` runs the source directly and finds an nvm Node 26 when the default
Node is older. Put it on your `PATH` or symlink it:

```fish
ln -s (pwd)/bin/ds9t ~/.local/bin/ds9t
ds9t ls
```

`npm install` fetches the one dependency, `@docker/sandboxes`. `npm run build`
writes `dist/`, where `node dist/cli/main.js` is the built command.

## The Docker token

Laptop sandboxes need only `sbx`, signed in. Cloud sandboxes need a Docker
username and a personal access token. DS9 looks for them in this order:

1. the environment variables `DS9_DOCKER_USERNAME` and `DS9_DOCKER_TOKEN`;
2. on macOS, the keychain items `ds9-docker-username` and `ds9-docker-pat`.

```fish
security add-generic-password -s ds9-docker-username -a $USER -w <username>
security add-generic-password -s ds9-docker-pat -a $USER -w
```

(The second command prompts for the token.) With neither, the cloud isn't set
up: `--cloud` fails with a message that says so, and the laptop still works.
The token is never printed, logged or put on a command line. To allow a host
in a cloud sandbox with the laptop on, `sbx` must be signed in to the same
Docker account as the token.

## The Claude token

`ds9 agent` needs a Claude token from `claude setup-token`. DS9 looks for it
in this order:

1. the environment variable `CLAUDE_CODE_OAUTH_TOKEN`;
2. on macOS, the keychain item `ds9-claude-token`, read with a 15 second
   limit.

```fish
security add-generic-password -s ds9-claude-token -a $USER -w
```

With neither, `ds9 agent <box> "<prompt>"` fails, exit 1:

```
ds9 agent: no Claude token. Run `claude setup-token`, then set CLAUDE_CODE_OAUTH_TOKEN or store it in the keychain item ds9-claude-token
```

`agent status` and `agent attach` need no token. The token reaches one
process, the Claude CLI in the sandbox, as `CLAUDE_CODE_OAUTH_TOKEN` in its
environment. It is never in a file, a command line, a message or `--json`
output. The same token works on the laptop and in the cloud.

**A stored sign-in in `sbx` is refused.** `sbx`'s proxy would send a Claude
sign-in stored in `sbx` in place of your token. Before a run on the laptop,
DS9 runs `sbx secret ls --service anthropic -q`, and if that prints a name it
stops:

```
ds9 agent: sbx has a stored Claude sign-in, and it would be sent in place of your token. Remove it: sbx secret rm anthropic
```

Run that `sbx secret rm anthropic` yourself if you want the token used; DS9
never changes `sbx`'s secrets. A cloud run is not checked.

## The GitHub secret

A cloud sandbox is signed in to GitHub by a secret stored in the Docker
cloud account. One command stores it:

```fish
gh auth token | sbx --cloud secret set github
```

You run it once. DS9 never stores a secret and never reads its value. The
secret shows in the account as `docker-sbx:github`. The token is the one
`gh` holds, so it reaches every repo you can reach.

A sandbox moved to the cloud takes the secret by itself. A sandbox made in
the cloud takes it only with `ds9 create --cloud --secret github`. With no
GitHub secret in the account, no cloud sandbox can push.

**Do not store a Claude sign-in the same way.** Do not run `sbx secret set
anthropic` or `sbx --cloud secret set anthropic`. A stored Claude sign-in is
sent in place of the token (see "The Claude token").

## The Tailscale client

`ds9 create --tailnet` needs a Tailscale OAuth client. DS9 looks for it in
this order, and only when a sandbox needs it:

1. the environment variables `DS9_TAILSCALE_OAUTH_ID` and
   `DS9_TAILSCALE_OAUTH_SECRET`;
2. on macOS, the keychain items `ds9-tailscale-oauth-id` and
   `ds9-tailscale-oauth-secret`, each read with a 15 second limit.

These are the same client and the same keychain items the Python `ds9`
uses. Make them as `docs/setup.md` says in "6. The Tailscale OAuth client":
the scopes Devices Core (write) and Auth Keys (write), each with the tag
`tag:sbx`. The tailnet policy needs what "5. Tailnet policy: `tag:sbx`" there
adds: `tag:sbx` in `tagOwners`, a rule that lets your devices reach
`tag:sbx` on port 443, and the `disable-captive-portal-detection` node
attribute for `tag:sbx`. The secret stays on the laptop. A sandbox only sees
a one-use login key.

## Commands

Every command takes `--json`, which prints exactly one line of JSON on stdout.
That holds for a failure too: `{"ok":false,"error":{...}}` with the step and
the message. A usage error (an unknown command, a bad or missing flag value)
exits 2 with the usage on stderr, and with `--json` also prints that line,
with step `usage`. Warnings go to stderr. There is no progress output: `ds9 run` and `ds9 exec`
print nothing until the command ends. In the commands that name an existing
sandbox (`exec`, `stop`, `start`, `rm`, `net`, `agent`, `serve`), `--cloud`
picks the copy in the cloud and `--local` the copy on the laptop. Giving both
is a usage error: `give --cloud or --local, not both`. With neither, DS9
takes the laptop copy when it is not stopped, else a cloud copy of that name,
else the stopped laptop copy. A laptop sandbox reads `stopped` whenever it is
idle, so when both sides may have the name, as after a move that did not
finish cleanly, give the flag. Every command DS9 prints that names a copy
gives its flag. `create` and `run` are on the laptop unless you give
`--cloud`. `ds9 move`, `ds9 ls` and `ds9 sweep` take neither: a move finds
the sandbox on the other side from `--to`, and the other two look at both
sides.

### `ds9 create`

```fish
ds9 create --name ds9-demo
ds9 create --cloud --ttl 4h --restricted --allow example.com --repo octocat/Hello-World
ds9 create --upload ./my-project --json
```

Flags: `--cloud`, `--name`, `--base` (default `claude`), `--kit`, `--repo`,
`--ref`, `--upload DIR`, `--cpus`, `--memory GB`, `--ttl`,
`--on-timeout stop|delete`, `--secret`, `--restricted`, `--allow HOST`,
`--arch arm64|amd64`, `--tailnet` (see `ds9 serve`). Without `--name` the name is `ds9-<repo or folder>-<5
letters or digits>`. A cloud sandbox always has a time limit: `8h` unless you
say, and `stop` when it runs out. `--repo` and `--upload` are exclusive, and
`--ref` needs `--repo`. A failed create removes the sandbox it made, and so
does Ctrl-C (see "Ctrl-C" under `ds9 run`).

`--upload DIR` reads the project file, `.ds9/sandbox.json`, from `DIR` or from
the nearest folder above it, up to the top of the checkout (the folder with
`.git`). A `./` kit in it is found from the folder that holds `.ds9`. Outside a
checkout only `DIR` is looked at.

`--secret NAME` attaches a secret already stored in the Docker account. DS9
never sees its value. `NAME` matches a stored secret by its name, or by the
service it is for, so `--secret github` finds `docker-sbx:github`. When two
secrets are for the service, name one. When the account has no GitHub secret,
the create fails and gives the command that stores one (see "The GitHub
secret"). A secret can only be attached at create. In the
cloud, a private `--repo` clone needs `--secret github`, and so does the push
`ds9 rm` makes there to back up the work. Without it that push fails, `rm`
stops, and only `--force`, which loses the work, removes the sandbox.

```json
{"name":"ds9-demo","where":"local","network":"open","warnings":[]}
```

### `ds9 run`

```fish
ds9 run -- uname -a
ds9 run --cloud --ttl 1h -- npm test
ds9 run --keep --restricted --allow registry.npmjs.org -- npm ci
```

Makes a sandbox, runs one command, removes it. The command's output and exit
code are the command's own. Inside a Git checkout it uploads the current
folder; `--no-upload` skips that. `--cwd` and `--timeout 90s` shape the
command (`ds9 exec` says what a timeout does); `--keep` leaves the sandbox.
Hosts the sandbox was refused are listed on stderr (`ds9: refused example.org
(2). Allow it next time: --allow example.org`). The sandbox is removed without
a backup.

```json
{"exitCode":0,"stdout":"hello\n","stderr":"","box":"ds9-box-k3x9q","kept":false,"blocked":[{"host":"example.org","count":2}],"warnings":[]}
```

`truncated:true` appears when the output was cut at the size limit.

**Ctrl-C** (or SIGTERM) during `ds9 run` or `ds9 create` removes the sandbox,
without a backup, and exits 130 with `ds9: interrupted. Removed <name>`. With
`--keep` the sandbox is left, and the line names it with the command that
removes it (`ds9 rm <name> --force --local`, or `--cloud`); so does the line when the removal
fails. A Ctrl-C before the sandbox is made, or one that stops `sbx create`
before it made anything, says `ds9: interrupted before a sandbox was made`.
A `--name` you gave is never removed when the create itself failed and a
sandbox of that name exists, since another call may have made it: the line
says so and names it under `Left behind:`. A second Ctrl-C stops
waiting for the removal and exits 130 at once; the sandbox may then be left
(`ds9 ls` shows it). With `--json` the one line is the error object, with
step `interrupted`.

### `ds9 exec <box> -- <cmd>`

```fish
ds9 exec ds9-demo -- git status
ds9 exec ds9-demo --cloud --cwd /tmp -- ls
```

Runs a command in an existing sandbox, in `/home/agent/workspace` unless
`--cwd`. The exit code is the command's own, and is the exit code of `ds9`,
with one exception: on the laptop an exit code of 125 is what `sbx` gives when
it can't run the command, and DS9 can't tell the two apart, so `ds9` reports
it as a failure to run it, with the end of the command's output.

`--timeout 90s` (forms like `90s`, `30m`, `1h30m`) stops waiting for a command
that runs longer than that, and `ds9` fails with a "timed out" error. On the
laptop the `sbx exec` client is killed; in the cloud the command may go on
running in the sandbox. `ds9 run` removes its sandbox either way.

`warnings` appears in the JSON only when there is one.

```json
{"exitCode":0,"stdout":"ok\n","stderr":"","blocked":[]}
```

### `ds9 ls`

```fish
ds9 ls
```

```
NAME              SIDE   STATUS   NETWORK     AGE
ds9-demo          local  running  open        12m
ds9-clone-k3x9q   cloud  running  restricted  3h
```

```json
{"boxes":[{"name":"ds9-demo","where":"local","id":"ds9-demo","status":"running","network":"open","createdAt":"2026-11-27T15:00:00.000Z"}],"warnings":[]}
```

A cloud sandbox also has `expiresAt`. If the cloud can't be listed, the laptop's
list is still shown and the failure is a warning. A `-` under NETWORK means DS9
couldn't read it: a stopped cloud sandbox, or a cloud sandbox whose rules `sbx`
has changed (`ds9 net allow` with the laptop on does that).

### `ds9 stop <box>` and `ds9 start <box>`

```fish
ds9 stop ds9-demo
ds9 start ds9-demo
```

```json
{"name":"ds9-demo","where":"local","status":"stopped"}
```

With no flag, `start` picks the copy the way every command does. When the
laptop copy is stopped and the cloud has a copy of the name, it starts the
cloud copy. When the laptop copy is not stopped and the cloud has a copy too,
it refuses: `ds9-demo was moved to the cloud. Start that one: ds9 start
ds9-demo --cloud`. `start ds9-demo --local` names the laptop copy, and starts
it all the same.

### `ds9 rm <box>`

```fish
ds9 rm ds9-demo
ds9 rm ds9-demo --force
```

Removes the sandbox after a backup (below). `--force` skips the backup.
`--local` or `--cloud` picks the copy when both sides have the name. A
stopped laptop copy is started for its backup even when the cloud has a copy
of its name: `rm --local` chose it.

```json
{"name":"ds9-demo","removed":true,"backedUp":["/home/agent/workspace"],"skipped":[]}
```

**What `rm` backs up.** The Git checkouts directly under `/home/agent` and
`/home/agent/workspace`, and their linked worktrees. For each, the branch that
is checked out: uncommitted changes get a commit, `ds9: WIP before removal`,
and the branch is pushed. On the default branch nothing is committed or pushed
to it: the work goes to a new `ds9/<name>-wip` branch. A checkout with nothing
to push is listed under `skipped`.

What it doesn't back up: stashes, branches that aren't checked out, ignored
files, and a folder that came from `--upload`, which is not a checkout in the
sandbox (an upload carries the files, not `.git`).

`rm` refuses, and removes nothing, when `/home/agent/workspace` has files that
aren't in a checkout (an uploaded folder, say), or a checkout has a worktree
outside `/home/agent`. Copy out what you need first, then remove with
`--force`:

```fish
ds9 exec ds9-demo -- sh -c 'tar -czf - . | base64' | base64 -d > ds9-demo.tgz
ds9 rm ds9-demo --force
```

If any other step of the backup fails, nothing is removed and the error says
why.

### `ds9 net`

```fish
ds9 net ds9-demo
ds9 net allow ds9-demo example.org www.iana.org
ds9 net allow ds9-cloud --cloud example.org --restart
ds9 net save ds9-demo
```

`ds9 net <box>` lists the hosts the sandbox reached and the hosts it was
refused, with counts. `net allow` adds hosts to a running sandbox; in the
cloud it uses `sbx` when that is signed in, and `--restart` takes the restart
route instead (see "What waits for the next plan"). `net save` writes the hosts
the sandbox reached into the project file found from the current folder (or
`--dir`), as `--upload` finds it, or into a new `.ds9/sandbox.json` there when
there is none.

```json
{"reached":[{"host":"example.com:443","count":3}],"blocked":[{"host":"example.org:443","count":1}]}
{"name":"ds9-demo","allowed":["example.org","www.iana.org"]}
{"added":["example.com:443"]}
```

### `ds9 agent <box> "<prompt>"`

```fish
ds9 agent ds9-demo "Run the tests and fix the one that fails"
ds9 agent ds9-cloud --cloud --detach --ttl 12h "Port the parser to TypeScript"
ds9 agent ds9-demo --resume 4f1c2a9e-... "Now open a pull request"
```

Runs the Claude CLI headless in an existing sandbox, as a run (see "Runs"),
and follows it. It needs the Claude token (see "The Claude token"). The
prompt is one argument. A prompt that starts with `-` goes after `--`, the
only argument there, since otherwise it reads as a flag:

```fish
ds9 agent ds9-demo --detach -- "- fix the date test"
```

A prompt both before and after `--`, or more than one argument after it, is
a usage error. So is `--` with `agent status` or `agent attach`.

**The model** is, in order:

1. `--model`;
2. the environment variable `DS9_AGENT_MODEL`, when it is set and not empty;
3. neither: the Claude CLI picks its own default.

While following, the first message that names a model prints
`ds9: model <model>` on stderr, and `agent status --json` has it as `model`.

The other flags:

- `--effort E` and `--resume ID` are passed to the CLI as given. `--resume`
  takes a session id.
- `--permission-mode P`: `bypassPermissions` unless given. The sandbox is
  the limit.
- `--cwd DIR`: where the CLI runs, `/home/agent/workspace` unless given. A
  session resumes only from the folder it started in.
- `--ttl 8h`: for a cloud sandbox, the least time it must have left when the
  run starts (see "The time limit of a cloud run"). On a laptop sandbox it is
  refused: `a local sandbox has no time limit: --ttl is for a cloud sandbox`.
- `--detach`: start the run and return.
- `--cloud` or `--local`: the copy in the cloud, or on the laptop.

A flag given with an empty value is a usage error. A `--model`, `--effort`,
`--resume` or `--permission-mode` that starts with `-` is refused. A prompt
may start with `-` when it comes after `--`; before it, the usage error says
to put it there. A prompt over 100,000 bytes is refused, because a
command line takes about 128 KB: write the task to a file in the sandbox and
name the file in the prompt.

**Following.** The text of each Claude message goes to stdout. Each tool it
uses is `ds9: tool <name>` on stderr. When the run ends, stderr gets
`ds9: session <id>`, a line for each host the sandbox was refused during the
run (as `ds9 exec` prints them), and any warning. The exit code is 0, or 1
when the run ended in an error, and then `ds9 agent: <error>` is the last
line. With `--json` nothing is printed until the end, then one line:

```json
{"run":"20261128t101500z-ab12","box":"ds9-demo","where":"local","state":"exited","exitCode":0,"sessionId":"4f1c2a9e-...","result":"Done.","isError":false,"blocked":[]}
```

`error` and `warnings` appear when there are any.

**Ctrl-C while following** stops the following, not the run. It exits 130
with `ds9: detached. <run> is still running in <box>: ds9 agent attach <box> <run> --local` (or `--cloud`).
With `--json` that line is the error object, with step `interrupted`.

**`--detach`** prints

```
Started 20261128t101500z-ab12 in ds9-cloud. Follow it: ds9 agent attach ds9-cloud 20261128t101500z-ab12 --cloud
```

and with `--json`, `{"run":"...","box":"ds9-cloud","where":"cloud"}`. It
prints no session id: read it with `agent status`. Warnings from the start
(a refused renewal, say) go to stderr as `ds9: warning: <text>`, and into the
JSON as `warnings`.

### `ds9 agent status <box> [run]` and `ds9 agent attach <box> [run]`

```fish
ds9 agent status ds9-demo
ds9 agent attach ds9-cloud 20261128t101500z-ab12 --cloud
```

Without a run id, both take the newest agent run in the sandbox. Neither
needs the token, and neither takes the flags that start a run.

`status` prints the run, its state and its session:

```
20261128t101500z-ab12  exited (exit 0)  session 4f1c2a9e-...
Done.
```

The result follows once the run has ended. With `--json` it prints the
status:

```json
{"run":"20261128t101500z-ab12","state":"exited","exitCode":0,"sessionId":"4f1c2a9e-...","result":"Done.","model":"claude-sonnet-5-5","isError":false}
{"run":"20261128t101500z-ab12","state":"lost","sessionId":"4f1c2a9e-...","isError":true,"error":"the sandbox stopped or moved while this ran"}
```

`status` exits 0 whatever the state. The text form doesn't show the error of
a run that failed or is lost; `--json` does.

`attach` follows the run as `ds9 agent` does, from where its output begins,
and ends as it does. The hosts it lists are the ones refused since the
attach began.

**The states.** `running`: the CLI is going. `exited`: it ended, with an exit
code. `lost`: the run's process is gone and it never wrote an exit code.
That happens when the sandbox stopped (by `ds9 stop`, the time limit, the
laptop process that held it, or a move) while the run was going. A lost run
does not come back. Its session is kept: start a new run with
`--resume <sessionId>`. Do not start the task again from the top.

### `ds9 move <box> --to cloud|local`

```fish
ds9 move ds9-demo --to cloud
ds9 move ds9-demo --to cloud --ttl 12h
ds9 move ds9-demo --to local --no-backup --json
```

Moves a sandbox to the other side with `sbx move`. The sandbox is found on
the other side from `--to`. `--ttl` is the cloud time limit, `8h` unless
given, and the sandbox stops when it runs out. `--ttl` with `--to local` is
a usage error. `--no-backup` skips the backup before the move (below), and
the report warns `not backed up before the move, as asked`. A stopped
sandbox is still started first, as the backup would have done (the cloud
runs no command in a stopped sandbox); if it won't start, nothing is moved.

**What travels.** The files in the sandbox, its home folder included. The
Claude session records: DS9 lists the transcripts first and packs the
folders `projects`, `sessions`, `todos`, `shell-snapshots` and `statsig` of
`/home/agent/.claude` into `/home/agent/.ds9/carry/claude.tgz` inside the
sandbox. After the move it unpacks that copy only if a transcript did not
arrive, and removes it once none is missing. The network rules: DS9 reads
them from outside before the move and puts them back after it, because no
rule travels on its own. An open sandbox arrives restricted, and DS9 opens
it again. A sandbox made with `--tailnet` logs in to the tailnet again and
serves its saved port again.

**What does not travel: the secrets.** `sbx move` carries no secret and has
no flag to attach one. The arrival takes the secrets of the side it lands
on. A sandbox on the laptop has the laptop's GitHub sign-in. A sandbox that
arrives in the cloud takes the secrets stored in the Docker cloud account
(see "The GitHub secret").

With a GitHub secret in the cloud account, a moved sandbox can push. So can
the backup `ds9 rm --cloud` makes, and the backup before `ds9 move --to
local`.

With none, the move warns:

```
the Docker cloud account has no GitHub secret, so ds9-demo can't push from the cloud. Store one for the next move: gh auth token | sbx --cloud secret set github
```

The agent there can then commit but can't push or open a pull request, and
neither backup can push. The way back is `ds9 move <box> --to local
--no-backup`: the files travel with the sandbox, and the laptop copy can
push. If the list of secrets can't be read, the move goes on and says
nothing about it.

Storing the secret after the move may not help that sandbox. Whether a
sandbox already in the cloud takes a secret stored later was not tested. To
be sure, move it back with `--no-backup` and move it to the cloud again.

**What stops.** Every run in the sandbox. The move lists the runs that were
going under `interrupted`, and they read `lost` after the move. For each
stopped agent run, stderr gets the line that resumes it:

```
ds9: stopped agent run 20261128t101500z-ab12. Resume it: ds9 agent ds9-demo --cloud --resume 4f1c2a9e-... "<what to do next>"
```

A run that is not an agent run, or has no session id yet, is
`ds9: stopped run <run>`. Start what you need again on the far side.

**What it prints.** `Moved ds9-demo to the cloud.`, then `Backed up: <path>`
for each checkout it pushed, then the stopped runs and the warnings on
stderr. With `--json`:

```json
{"name":"ds9-demo","from":"local","to":"cloud","backedUp":["/home/agent/workspace"],"skipped":[],"interrupted":[{"run":"20261128t101500z-ab12","kind":"agent","sessionId":"4f1c2a9e-..."}],"warnings":[]}
```

The JSON has no resume lines: build them from `interrupted`.

**The steps, in order.** It backs up first, as `ds9 rm` does, with the
commit message `ds9: WIP before moving to the cloud` (or `to the laptop`). A
stopped sandbox is started for that, even when the far side has a copy of
its name. Files outside a checkout are no refusal here: they travel. A
failed backup moves nothing, and says `Nothing was moved. Fix that and
retry, or run the move with --no-backup: the files travel with the
sandbox.` From the cloud it first says that a cloud sandbox can push only
when the Docker cloud account has a GitHub secret. Then the rules are read,
the sessions packed, `sbx move` run (with a 30 minute limit), the arrival
found and started, the cloud account's secrets checked on a move to the
cloud, the sessions checked, the rules put back. Last, the copy
it left is removed, and so are the templates `moved-<name>-<hash>` that
earlier moves of this sandbox left on that side.

**A copy on the far side.** `sbx move` refuses while a sandbox of that name
is on the far side. DS9 removes it, without a backup, only when it is
`stopped` and was made before the sandbox being moved (an arrival gets a new
creation time, so that copy is what an earlier move left). This is decided
before anything changes, and checked again from a new listing just before
the removal. The move warns: `removed an older copy of ds9-demo in the
cloud, left by an earlier move`. Every error the move gives after that
removal ends with `An older copy of ds9-demo in the cloud, left by an
earlier move, was removed first.` A far copy that is running, starting,
stopping, stopped but newer, or without a creation time, is refused (below).

A sandbox that is already on the `--to` side is not found, since `ds9 move`
looks on the other side: `ds9 move ds9-demo --to cloud` for a cloud sandbox
fails with `no local sandbox named ds9-demo`.

**Refused before anything changes:**

- the cloud isn't set up (`the cloud isn't set up, and a move needs the
  Docker token`);
- the far side can't be listed;
- a sandbox of that name is running on the far side:
  `ds9-demo also exists in the cloud and is running. Remove the one you don't want first: ds9 rm ds9-demo --local, or ds9 rm ds9-demo --cloud`;
- a sandbox of that name on the far side that DS9 can't tell is the older
  copy: `ds9-demo also exists on the laptop (stopped), and ds9 can't tell
  that it is an older copy, so it is not removed. Remove the one you don't
  want first: ds9 rm ds9-demo --local, or ds9 rm ds9-demo --cloud`. A laptop
  arrival reads `stopped` as soon as it is idle, so this is the usual case
  after a move to the laptop that left its cloud copy;
- a `--ttl` that is not a duration.

If `sbx move` fails and nothing arrived, the error says `Nothing was
moved.` If it fails in another way, or hits its limit, the error says `The
move may have happened. Check: ds9 ls`.

**A failure after the move** removes nothing. Both copies are kept, and the
new copy is stopped, so the sweep, which removes a stopped copy whose twin
is running, leaves both. The error names the new copy, the step that failed,
and how to try again:

```
ds9 move: ds9-demo is now in the cloud, but putting its network rules back failed: <why>. The new copy was stopped, and the copy on the laptop was not removed. To try again: check with ds9 ls that the copy on the laptop is still there, then ds9 rm ds9-demo --force --cloud, and run the move again.
Left behind: local sandbox ds9-demo, cloud sandbox ds9-demo
```

If the new copy can't be stopped, the error says `The new copy could not be
stopped (<why>)` in place of `The new copy was stopped`, and the step's
failure is still the error. If the new copy was never found, there is
nothing to stop and no copy DS9 has seen to remove: `ds9-demo may now be in
the cloud, but finding it failed: <why>. The copy on the laptop was not
removed. Check: ds9 ls`.

A restricted sandbox that arrives open is stopped there, and the move fails:
`ds9-demo was restricted and arrived open in the cloud. It was stopped, and
the copy on the laptop was not removed. To try again: check with ds9 ls that
the copy on the laptop is still there, then ds9 rm ds9-demo --force --cloud,
and run the move again.` A source that can't be removed at the end is a
warning that names the command to remove it, with its flag: `Remove it: ds9
rm ds9-demo --force --local`.

A stopped laptop sandbox with a stopped, older cloud copy moves: the backup
(or, with `--no-backup`, the move itself) starts the laptop copy, and the
cloud copy is cleared at its step. That state comes from a move to the
laptop whose cloud source stayed, or from a copy left earlier.

### `ds9 sweep`

```fish
ds9 sweep --dry-run
ds9 sweep
```

Renews, stops and removes sandboxes by these rules. Hours are whole hours,
rounded down, and a sandbox exactly at a limit counts.

- **renew:** a cloud sandbox that is running, has under 2 hours left, and has
  a run going. Its limit is made 8 hours from now. A cloud sandbox with no
  run going is left to reach its limit. A renewal the cloud refuses, as it
  does past the 24-hour ceiling, is that action's failure.
- **stop:** a laptop sandbox that is running, that `sbx` last used 4 hours
  ago or more, with no run going and no run whose files changed in the last
  4 hours. A cloud sandbox is never stopped: its time limit does that.
- **remove:** a sandbox that is `stopped`, has no copy of the same name on
  the other side, and has been stopped 72 hours: by `sbx`'s last use on the
  laptop, by when it was made in the cloud. It goes through `ds9 rm`, so
  the backup runs first, and a failed backup keeps that sandbox. A missing
  time keeps it, with a warning.
- **remove move source:** a stopped sandbox whose name is running on the
  other side, stopped for an hour, while the running copy is itself an hour
  old, and only when the stopped copy was made before the running one. A
  sandbox that arrives by a move is made then, so the older copy is the one
  the move left. It is removed without a backup: the newer copy has the work.
  A laptop sandbox reads `stopped` whenever it is idle, so a stopped copy
  that is the newer one, or a pair whose times can't be read, gets no action
  and a warning: `ds9-demo is on both sides, and the stopped copy on the
  laptop is the newer one; leaving both. Remove the one you don't want: ds9
  rm ds9-demo --local, or ds9 rm ds9-demo --cloud`. Just before the removal
  it lists both sides again and checks the times again.
- **remove move template:** a `moved-` template an hour old whose sandbox is
  not on its side.

A name running on both sides gets no action and a warning. The sweep reads a
sandbox's runs (one command, with a 60 second limit) only when it is past a
limit above; a run that can't be read keeps the sandbox, with a warning.
Before each action it lists both sides again, and skips the action when the
sandbox is gone or its status changed. One failed action does not stop the
rest.

**The names it leaves alone.** Only names that start `ds9-` are swept, and
not the ones the Python `ds9 sweep` owns: `ds9-<name>-<4 letters or digits>`.
Names `ds9t` makes end in five, so they are swept. A name you chose in the
four-character shape (`ds9-demo-test`, say) is left to the Python sweep.

It prints one line per action, then the warnings:

```
stop ds9-demo-k3x9q: idle 5h (limit 4h)
renew ds9-port-x7k2p: a run is going, 90m left
remove move source ds9-api-m4n8q: left by a move FAILED: ds9-api-m4n8q is now running, not stopped
warning: the cloud isn't set up, so cloud sandboxes and templates were not swept
```

`[dry run] ` marks a dry run, and ` FAILED: <why>` a failed action. With
no actions and no warnings it prints `nothing to sweep`; with no actions and
a warning it prints only the warning. With `--json`:

```json
{"actions":[{"kind":"stop","name":"ds9-demo-k3x9q","where":"local","reason":"idle 5h (limit 4h)","done":true}],"warnings":[]}
```

`--dry-run` lists what a real run would do, and does nothing. A real run
takes the lock `~/.ds9/sweep-ts.lock` (under `DS9_HOME` when that is set),
which holds its process number. While another sweep holds it, the sweep does
nothing and warns `another sweep is running` (`"locked":true` in the JSON).
A lock whose process is gone is replaced.

With no Docker credentials the sweep is the laptop's only, and warns. If the
cloud is set up and can't be listed, nothing is swept: `ds9 sweep: can't
list cloud sandboxes (<why>), so nothing was swept`, exit 1. The exit code
is 0 otherwise, failed actions included.

### `ds9 sweep install` and `ds9 sweep uninstall`

```fish
ds9 sweep install --dry-run
ds9 sweep install
ds9 sweep uninstall
```

`install` writes the launchd job `com.ds9.sweep-ts` to
`~/Library/LaunchAgents/com.ds9.sweep-ts.plist` and loads it. It prints
`Installed and loaded <plist>. It runs ds9 sweep every hour. The log is
~/.ds9/log/sweep-ts.log`. The job runs this checkout's `bin/ds9t sweep`
every hour, not at load, so leave the checkout where it is. A loaded job is
unloaded and loaded again. The Python job, `com.ds9.sweep`, is a different
one.

The log is `~/.ds9/log/sweep-ts.log`, stdout and stderr both, in your home
folder even when `DS9_HOME` is set. Only two variables reach the job: the
`PATH` of the shell that installed it, so it finds `sbx` and Node 26, and
`DS9_HOME` when it is set. No token does. The job reads the Docker token from
the keychain (see "The Docker token"). When the keychain can't be read, as
when it is locked, the cloud counts as not set up: the job sweeps the laptop
only and warns in the log. With no `PATH`, `install` fails.

`uninstall` unloads the job and deletes the plist, and prints
`Removed <plist>`. `--dry-run` prints the plist and the commands each would
run, and does neither. Anywhere but macOS both fail with `the sweep job is a
macOS launchd job`. With `--json` both print
`{"plistPath":"...","plist":"...","commands":[[...]]}`.

### `ds9 create --tailnet` and `ds9 serve <box> <port>`

```fish
ds9 create --name ds9-web --tailnet
ds9 serve ds9-web 3000
```

`--tailnet` puts a new sandbox on your tailnet, with its name as its
hostname. It needs the Tailscale client (see "The Tailscale client"). It is
on `create` only, not `run`, and only for a sandbox made on the laptop: with
`--cloud` it is refused, since a cloud create can't take a kit yet. To have
one in the cloud, make it on the laptop and `ds9 move` it.

It adds the kit `kits/ts/tailnet`, which runs `tailscaled` and allows
`tailscale.com`, `*.tailscale.com` and `acme-v02.api.letsencrypt.org`. It
publishes nothing by itself. The create waits up to 180 seconds for
`tailscaled`, deletes any old node of that name on the tailnet, makes a
one-use login key (tagged `tag:sbx`, already approved, good for 10 minutes)
and passes it to `ds9-tailscale-login` in the sandbox on stdin. If that
fails, the create fails and removes the sandbox. With no client it fails
with a message that names the variables and keychain items.

`ds9 serve <box> <port> [--cloud]` serves that port of the sandbox over
HTTPS on the tailnet (`tailscale serve --bg --https=443
http://127.0.0.1:<port>`), and prints the URL:

```
https://ds9-web.tail1234.ts.net
```

With `--json`: `{"name":"ds9-web","port":3000,"url":"https://ds9-web.tail1234.ts.net"}`.
The port is a whole number from 1 to 65535; anything else is a usage error.
Something in the sandbox has to listen on that port. There is no command
that starts a long process yet: `box.start` in the library does (see "Runs"). `serve` saves the port in
`/home/agent/.ds9/tailnet-serve`, so a move serves it again. A move logs the
arrival in again, because the login does not travel; a failure there is a
warning, since the move worked.

`ds9 rm` deletes the sandbox's node from the tailnet, unless a sandbox of
that name is still on the other side, or the other side can't be listed. A
node is a `tag:sbx` device whose hostname is the sandbox's name; its
Tailscale name is not matched, so removing `ds9-web` leaves the node of
`ds9-web-2` alone. A
node that can't be deleted is a warning, and `rm --json` then has
`warnings`.

## The network

The default is **open**: every internet host over TCP. **Restricted** comes from
`--restricted`, `network: "restricted"`, or `"network": "restricted"` in
`.ds9/sandbox.json`; it reaches only the hosts you list (plus the ones the
agent needs to work).

The usual way to a tight list is to start open, then restrict:

1. Run the work in an open sandbox: `ds9 create --name ds9-try`.
2. See what it used: `ds9 net ds9-try`.
3. Save it: `ds9 net save ds9-try` writes `.ds9/sandbox.json` with
   `"network": "restricted"` and the hosts. Commit it.
4. Later creates with `--upload .` read that file and start restricted with
   those hosts. If a restricted sandbox is refused a host it needs, `ds9 net
   allow` it and `ds9 net save` again. Work done in an uploaded sandbox has
   to be copied out, or pushed from a clone, because `ds9 rm` can't back it
   up.

DS9 never turns a file from inside a sandbox into network rules.

## Git identity

A new sandbox gets a Git identity, so commits work. The identity comes from, in
order:

1. the `git` option, which only the library takes: `git: { name, email }`
   (the command line has no flag for it);
2. the laptop's `git config --global user.name` and `user.email`.

A sandbox that already has an identity (a clone or an image that sets one)
keeps it: DS9 never replaces one. If no identity is found anywhere, `create`
still succeeds, with a warning that commits there will fail. A failure setting
it is a warning too, and the sandbox stays.

## Runs

A run is a command that goes on after the call that started it: an agent
run (`ds9 agent`, `box.agent`) or a long process (`box.start`). Its record is
a folder inside the sandbox, `/home/agent/.ds9/runs/<run>/`: `meta.json`
(the command, its folder, its label and when it started; never its
environment), `boot` (the sandbox's boot id), `pid`, `stdout`, `stderr`, and
`exit` once it has ended. So DS9 still keeps no database, and any machine can
read a run, before or after a move. A run id is the UTC time it started and
four random characters, `20261128t101500z-ab12`, so ids sort by time.

A run reads `running`, `exited` with its exit code, or `lost`. It is `lost`
when its process is gone and it wrote no exit code, or when the sandbox's
boot id has changed since it started, which happens whenever the sandbox
stops and starts again and after a move. Then the run is over, whatever
process has its number now.

**On the laptop a run is kept going by a process on the laptop.** A laptop
sandbox stops by itself about 30 seconds after the last `sbx exec` ends. So
DS9 starts a run with an `sbx exec` that stays attached, as a process on the
laptop that DS9 doesn't wait for. It outlives the `ds9` command that started
it. If that process is killed, or the laptop sleeps, the sandbox stops about
30 seconds later and the run reads `lost`. A laptop sandbox that is stopped
is started again by the next command, a run's start included.

**A cloud run goes on with the laptop closed.** It is started through
Docker's API, and nothing on the laptop holds it. A cloud sandbox that is not
running is refused, so a run never starts one by surprise:
`ds9-cloud is stopped. Start it first: ds9 start ds9-cloud --cloud`.

**Input to a cloud sandbox goes through `sbx` on the laptop.** The API can't
pass stdin to a command. A command given input in a cloud sandbox (the
tailnet login after a move is one) runs as `sbx --cloud exec -i` on the
laptop. A client made with `createCloud` alone refuses it:
`passing input to a cloud sandbox needs sbx`. A run's own stdin is closed.
The live suite checked this path: `sbx --cloud exec -i` passes stdin, and a
cloud run's record is written as a file.

### The time limit of a cloud run

A cloud sandbox stops at its time limit, and every run in it stops too. Two
things renew it:

- **Each agent run's start.** Before an agent run starts in a cloud sandbox, DS9
  makes sure the limit is at least `--ttl` away, `8h` unless given. When it is
  sooner, DS9 renews it; a renewal is counted from now. A renewal the cloud
  refuses doesn't stop the run. It is a warning:
  `could not make <name>'s time limit 8h: <why>. The run stops when the sandbox does, at <time>`.
- **The sweep, while a run goes.** `ds9 sweep` renews a running cloud sandbox
  with under 2 hours left and a run going, to 8 hours from then. Installed,
  the job does this every hour, so a sandbox gets two tries before its limit.
  The job needs the laptop awake: with the laptop closed, nothing renews it.

A long process (`box.start`) renews nothing.

**The 24-hour ceiling.** The cloud gives a sandbox at most 24 hours from
when it was made, and refuses a renewal past that. At the ceiling, as at any limit, a sandbox
made with the default `--on-timeout stop` is stopped, not removed, and the run
reads `lost`. `ds9 move` always moves with `stop`. A sandbox made with
`ds9 create --cloud --on-timeout delete` is removed at its limit, and then
there is nothing to resume. For a stopped one, to go on:

```fish
ds9 start ds9-cloud --cloud
ds9 agent status ds9-cloud --cloud --json      # state lost; keep the sessionId
ds9 agent ds9-cloud --cloud --resume <sessionId> "Go on with the task"
```

Whether a sandbox started again after the ceiling gets a new limit was not
measured. If the cloud refuses the renewal at that run's start, the start
says so in a warning.

## Beside the Python `ds9`

Use the Python `ds9` for the workers it made. Its `rm` also unlinks the T3
environment and removes the move template, which `ds9t rm` doesn't (the
`ds9t` sweep removes a move template an hour after its sandbox is gone).

The Python `ds9 sweep` acts on any sandbox named
`ds9-<name>-<4 letters or digits>`, and the `ds9t` sweep leaves that shape
alone. Names `ds9t` generates end in five, so the Python sweep leaves them
alone, but a name you choose with the four-character shape (`ds9-demo-test`,
say) belongs to the Python sweep: run its `ds9 sweep --dry-run` first.
Running `ds9t` sandboxes count against the Python CLI's local capacity.

## The library

```ts
import { createDs9 } from "ds9";

const ds9 = createDs9({ docker: { username, token } }); // docker is only for the cloud
const box = await ds9.create({
  where: "local",
  network: "restricted",
  allow: ["example.com"],
  git: { name: "Ada", email: "ada@example.com" },
});
const r = await box.exec(["curl", "-s", "https://example.com"]);
console.log(r.exitCode, r.stdout);
console.log(await box.network.blocked());
await box.remove(); // backs up first; { force: true } skips that
```

`ds9.run({ where, command, upload, ... })` is create, exec and remove in one.
`ds9.list()`, `ds9.get(name, where?)` and `box.files.read/write`,
`box.stop()`, `box.resume()`, `box.renew("1h")` are the rest. Every failure is
a `Ds9Error` with the step, the command, and what was left behind.
`create` and `run` take `signal`, an `AbortSignal`: aborting it removes the
sandbox (`run` with `keep: true` leaves it) and rejects with step
`interrupted`, whose `leftBehind` names the sandbox when it is still there.

The cloud alone, with no `sbx` and no `node:child_process`, so it runs in a
server or a worker:

```ts
import { createCloud } from "ds9/cloud";

const ds9 = createCloud({ docker: { username, token } });
const out = await ds9.run({ where: "cloud", ttl: "1h", command: ["uname", "-m"] });
console.log(out.stdout); // aarch64
```

`createCloud` has no laptop to ask, so it can't read the laptop's Git identity
(pass `git`), and `box.network.allow` without `{ restart: true }` is refused
there, because the allow rule would need `sbx`. It also has no move, no sweep
and no tailnet layer, and it refuses input to a command (see "Runs"):
`box.move` fails with `a move runs on a laptop with sbx`, and `ds9.sweep` with
`a sweep runs on a laptop with sbx`.

### Long processes

```ts
const box = await ds9.get("ds9-demo");
const p = await box.start(["sh", "-c", "echo started; sleep 300"], { label: "demo", env: { GREETING: "hi" } });
console.log(p.id, await p.state()); // { state: "running" }

// Later, from any client:
const again = await (await ds9.get("ds9-demo")).process(p.id);
const page = await again.output({ from: 0 }); // { data, next, end }
for await (const chunk of again.follow({ from: page.next })) process.stdout.write(chunk);
await again.signal("TERM");
console.log(await again.wait()); // { state: "exited", exitCode: 143 }
console.log(await box.processes()); // every run's record, oldest first
```

`box.start(argv, { label, cwd, env })` returns a handle at once. The command
runs in `/home/agent/workspace` unless `cwd` says. `env` reaches the command
and is never written down. The handle:

- `state()`: `{ state: "running" }`, `{ state: "exited", exitCode }` or
  `{ state: "lost" }`.
- `output({ stream, from, maxBytes })`: a page of `stdout` (or `stderr`),
  from byte `from`, at most 262,144 bytes unless `maxBytes` says, and never
  more than 4,194,304. `next` is the `from` of the next page; `end` says the
  file had no more when it was read. A run with no output yet gives an empty
  page.
- `follow({ stream, from, pollMs, signal })`: the output as it comes, until
  the run has ended and all of it is read. Aborting `signal` stops the
  following, not the run.
- `wait({ timeoutMs, pollMs })`: resolves when the run has exited or is lost.
  At the timeout it rejects with step `wait`, and the run goes on.
- `signal("TERM" | "KILL" | "INT" | "HUP")`: refused when the run is not
  running.

`box.process(id)` finds a run by its id (`no run <id> in <name>` when there
is none). `box.processes()` lists the records, oldest first. A run that
can't start is cleaned up, and the error says what was left behind, if
anything.

### Agent runs

```ts
const run = await box.agent({ prompt: "Fix the failing test", token, model: "claude-sonnet-5-5" });
console.log(run.id, run.warnings);
for await (const m of run.messages()) console.log(m.type); // the CLI's stream-json lines
const s = await run.wait(); // { run, state, exitCode, sessionId, result, model, isError }

// Later, from any client: the newest agent run, or one by id
const later = await (await ds9.get("ds9-demo")).agentRun(run.id);
console.log(await later.status());
const next = await box.agent({ prompt: "Now open a pull request", token, resume: s.sessionId });
```

`box.agent` takes `prompt` and `token` (both required), and `model`,
`effort`, `resume`, `permissionMode`, `cwd`, `label` and `ttl`. With no
`model` the Claude CLI picks. `ttl` is for a cloud sandbox only. It is
refused before anything runs on the grounds `ds9 agent` names (an empty
`effort` or `resume` is not refused here, only by the command), and on the
laptop when `sbx` has a stored Claude sign-in. `run.warnings` holds what went
wrong at the start without stopping it, such as a refused renewal.
`run.proc` is the run's long-process handle.

`status()` reads the run's output: `sessionId` is the last one a line gave,
`result` and `isError` come from the CLI's `result` line, and `model` from
its first line. `isError` and `error` appear once the run has ended. With no
`result` line, `error` is the end of stderr. A lost run has
`isError: true` and `error: "the sandbox stopped or moved while this ran"`.
`wait()` waits, then gives the status.

### Moves

```ts
const { box: there, report } = await box.move({ to: "cloud", ttl: "8h" });
for (const r of report.interrupted) {
  if (r.kind === "agent" && r.sessionId !== undefined) await there.agent({ prompt: "Go on", token, resume: r.sessionId });
}
```

`box.move({ to, ttl, backup })` resolves with the arrival and the report that
`ds9 move --json` prints. `ttl` is for a move to the cloud only. `backup:
false` is `--no-backup`. A box already
on the `to` side is refused: `ds9-demo is already in the cloud`.

### The sweep

```ts
const plan = await ds9.sweep({ dryRun: true }); // { actions, warnings }
const done = await ds9.sweep();                 // each action with done, and error when it failed
```

Only `createDs9` has a sweep. The lock is under `DS9_HOME`, or `~/.ds9`.
The hourly job is a command, `ds9 sweep install`, not a library call.

### The tailnet layer

```ts
import { createDs9 } from "ds9";
import { serve } from "ds9/tailnet";

const ds9 = createDs9({ tailnet: { credentials: async () => ({ id, secret }) } });
const box = await ds9.create({ where: "local", layers: ["tailnet"] });
await box.start(["python3", "-m", "http.server", "3000"]);
console.log(await serve(box, 3000)); // https://<name>.<tailnet>.ts.net
await box.remove(); // also deletes its tailnet node
```

`createDs9` has the tailnet layer only when it is given `tailnet`; without it
`layers: ["tailnet"]` fails with `no layer named tailnet`. `credentials` is
called only when a sandbox needs the client, and may resolve to `undefined`
when there is none. `ds9/tailnet` also exports `tailnetLayer`, `TailscaleApi`
and `tailscaleCredentials(env, runner)`, the reader `ds9` uses.
`box.remove()`'s report has `warnings` when a layer had one.

## Checking it against the real services

`npm test` runs the unit tests with fakes; the 19 live tests are listed as
skipped. `npm run test:live` runs them for real: it makes sandboxes named
`ds9-live-<4 random>` on the laptop and in the cloud, takes a while, and
needs `sbx` signed in and the Docker token. The agent tests also need the
Claude token, and the tailnet test the Tailscale client and Tailscale running
on the laptop; without them those tests are skipped, with the reason.
