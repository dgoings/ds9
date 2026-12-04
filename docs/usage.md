# Using ds9

`ds9` is a TypeScript library and command line (`bin/ds9`). It makes Docker
sandboxes on the laptop (through the `sbx` CLI) and in Docker's cloud
(through the `@docker/sandboxes` SDK). Snippets are for fish. Setting up a
laptop from nothing is in [setup.md](setup.md).

A sandbox is named `ds9-<something>`. DS9 keeps no database: the sandboxes
themselves are the record, and a run's record is files inside its sandbox.
On the laptop DS9 writes `.ds9/sandbox.json` on `ds9 net save`, a cache of
kits fetched from a cloned repo, and for the sweep a lock file, a log and a
launchd job (see `ds9 sweep`). It never mounts a laptop folder into a
sandbox. `--upload` copies one in.

## What works in this version

- Create, run, exec, list, stop, start and remove, on the laptop and in the
  cloud, with open or restricted networks.
- Upload a folder (the files Git would list), or clone `owner/name` from
  GitHub. A clone applies the repo's own `.ds9/sandbox.json`.
- See the hosts a sandbox reached or was refused, allow more, and save the
  hosts a sandbox used into the project's `.ds9/sandbox.json`.
- Run a headless Claude or Codex session in a sandbox, leave it, and pick it
  up later (`ds9 agent`). Each sandbox is made for one agent (`--agent`).
- Start a long process, read its output, and stop it (`ds9 exec --detach`,
  `ds9 runs`, `ds9 logs`, `ds9 kill`).
- Move a sandbox between the laptop and the cloud, both ways, with its
  sessions and its network rules (`ds9 move`).
- Sweep idle and finished sandboxes, by hand or every hour (`ds9 sweep`).
- Put a laptop sandbox on the tailnet and serve a port from it
  (`ds9 create --tailnet`, `ds9 serve`).
- Run T3 Code in a sandbox, linked to the T3 Code on the laptop, and pair a
  phone with it (`ds9 create --t3`, `ds9 link`, `ds9 pair`). Its threads run
  the sandbox's agent, Claude or Codex: see "The agent in T3 threads".
- Run sandbox work as a T3 thread you can watch: from a T3 thread with
  `delegate_task`, or from a terminal with `ds9 thread`. See "Sandbox work
  as a T3 thread".
- Make a cloud sandbox with kits, `--tailnet` or `--t3`, and build the kits
  into a template once (`ds9 kit build --push`). See "Kits in the cloud".

What waits for a later plan, and what to know until then:

- **A cloud sandbox signs in to its agent only if it was made after `ds9
  login <agent> --cloud`.** The sign-in is attached when the sandbox is made.
  See "Agent sign-ins".

- **Allowing a host in the cloud needs `sbx` signed in to the token's Docker
  account,** or `--restart`. With `--restart` the sandbox is stopped and
  started again (about a minute), which interrupts what is running. Without
  it, how long the allow takes depends on the account (see "The network"):
  at once where `sbx` still manages the cloud rules, and 0.5 to 5 minutes
  under Docker governance, which `sbx` 0.55 moves every account to.
- **The cloud's network log can be two minutes old.** A short cloud command
  rarely reports the hosts it was refused; run `ds9 net <box> --cloud` a few
  minutes later.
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
- **A cloud run stops at the cloud's 24-hour ceiling.** See "The time limit of
  a cloud run".

## Installing

```sh
brew install docker/tap/sbx
brew install dgoings/tap/ds9
ds9 setup
```

`ds9 setup` checks what DS9 needs and walks you through what is missing (see
`ds9 setup` under Commands). The whole setup, and each step by hand, is in
[setup.md](setup.md).

From a checkout, DS9 needs Node 26 or newer. `bin/ds9` runs the source
directly and finds an nvm Node 26 when the default Node is older. Put it on
your `PATH` or symlink it:

```fish
npm install
ln -s (pwd)/bin/ds9 ~/.local/bin/ds9
ds9 ls
```

`npm install` fetches the one dependency, `@docker/sandboxes`. `npm run build`
writes `dist/`, where `node dist/cli/main.js` is the built command.

## The Docker token

Laptop sandboxes need only `sbx`, signed in. Cloud sandboxes need a Docker
username and a personal access token. DS9 looks for them in this order:

1. the environment variables `DS9_DOCKER_USERNAME` and `DS9_DOCKER_TOKEN`;
2. on macOS, the keychain items `ds9-docker-username` and `ds9-docker-pat`.

`ds9 setup` asks for both and stores them. By hand:

```fish
security add-generic-password -s ds9-docker-username -a $USER -w <username>
security add-generic-password -s ds9-docker-pat -a $USER -w
```

(The second command prompts for the token.) With neither, the cloud isn't set
up: `--cloud` fails with a message that says so, and the laptop still works.
The token is never printed, logged or put on a command line. To allow a host
in a cloud sandbox with the laptop on, `sbx` must be signed in to the same
Docker account as the token.

## Agent sign-ins

A sandbox runs one agent: Claude or Codex. Each signs in with a sign-in
`sbx` stores. That is Docker's own way, and the only one DS9 uses. Docker's
proxy adds the sign-in to each request to the agent's service, so the
sandbox never holds it. DS9 holds no agent token, and passes none to a
sandbox, an agent run or a T3 server. Not even one it finds in its own
environment: DS9 drops `CLAUDE_CODE_OAUTH_TOKEN` and `OPENAI_API_KEY` from
every command it runs.

| Agent | Service | Cloud sign-in name |
| --- | --- | --- |
| Claude | `anthropic` | `docker-sbx:anthropic` |
| Codex (ChatGPT sign-in) | `openai` | `docker-sbx:openai` |

There is one sign-in per agent per side:

- **On the laptop:** the one `sbx secret ls --service <service> -q` lists.
  It reaches every laptop sandbox.
- **In the cloud:** the one `sbx --cloud secret set <service> --oauth`
  stores. It reaches only a sandbox it is attached to. A cloud create
  attaches the one for the sandbox's agent, and no other.

Make them with `ds9 login claude`, `ds9 login codex`, and the same with
`--cloud` (see "`ds9 login`"). `ds9 setup` asks for those of the agents you
chose. `ds9 login status` shows them all.

The rest of this section reads the same for Codex, with `openai` and
`docker-sbx:openai` in place of `anthropic` and `docker-sbx:anthropic`.

**DS9 checks before each run.** On the laptop, DS9 runs
`sbx secret ls --service anthropic -q`. With a name listed, the run goes on.
With none, `ds9 agent <box> "<prompt>"` fails, exit 1:

```
ds9 agent: no Claude sign-in: sbx has none on this laptop. Run: ds9 login claude
```

When `sbx` can't list them, the run fails too, with `sbx`'s words:

```
ds9 agent: DS9 couldn't check sbx for a Claude sign-in on this laptop: <why>
```

In the cloud, a sign-in reaches only a sandbox it is attached to. So DS9
reads the secrets attached to the sandbox:

- `docker-sbx:anthropic` attached: the run goes on.
- No Claude sign-in attached: the run fails. A sandbox made while the
  account had no `sbx` sign-in has none, and never gets one:

```
ds9 agent: no Claude sign-in: ds9-x has none from sbx attached. A cloud sandbox gets sbx's sign-in when it is made, so run ds9 login claude --cloud if you haven't, then make a new sandbox
```

- Another Claude sign-in attached, DS9's old `ds9-claude` among them: the
  run fails. Claude would use that one. A secret can't be taken off a
  sandbox, so use another sandbox:

```
ds9 agent: ds9-x has a Claude sign-in sbx didn't store attached (my-claude), which Claude would run on. Use a cloud sandbox made without it
```

- A Claude sign-in the account no longer lists: the run fails, and names it
  by id.
- A secret DS9 can't tell apart from a Claude sign-in: the run fails. That
  is one with no service type that the account doesn't list, or one the
  sandbox reports with no id.

When the sandbox's secrets, or the account's, can't be read, the run fails
and says why. So does a sandbox whose claude kit says a Claude sign-in is
attached when DS9 found none. When the sandbox DS9 looked up is gone by the
time it reads its secrets, the run fails and says to run it again: one made
again under that name may have another sign-in.

`agent status` and `agent attach` need no sign-in.

**Teammates.** Each person signs in with their own account, through `sbx`.
Nobody shares a sign-in.

**A sign-in an older DS9 left.** Older DS9 versions used a Claude token. Two
things may be left from that. DS9 no longer reads either, and never removes
them:

- the keychain item `ds9-claude-token`. Remove it with
  `security delete-generic-password -s ds9-claude-token`.
- `ds9-claude` in the Docker cloud account. Remove it with
  `sbx --cloud secret rm ds9-claude`. Until then, `ds9 login status` names
  it. DS9 never attaches it. A sandbox that has it attached can't run
  `ds9 agent`.

`ds9 setup` notes both, with these commands.

## The agent in T3 threads

A T3 thread runs the sandbox's agent, as T3's server starts it: Claude in a
Claude sandbox, Codex in a Codex one. `ds9 thread` and the model in
`create --t3 --json` follow the sandbox's agent:

| Agent | T3 provider | Model when none is given | Effort option |
| --- | --- | --- | --- |
| Claude | `claudeAgent` | `claude-opus-5-5` | `effort=<e>` |
| Codex | `codex` | the first model Codex lists in the sandbox | `reasoningEffort=<e>` |

T3 takes a provider only with a model, and the sandbox's project has no
default. For Codex, DS9 reads the model from `codex debug models` in the
sandbox, as Codex would pick it. On 2026-12-04 that was `gpt-6.2-sol` in a
laptop sandbox and in a cloud `--t3` sandbox. The cloud template is built on
`sbx`'s codex base, so it has the laptop's Codex version, not the cloud
kit's older one.

`create --t3 --json` and `ds9 link --json` give the `provider` and `model`
for a `delegate_task` into the sandbox. A `delegate_task` from a real T3
thread into a Codex sandbox has not been run yet (2026-12-04). `ds9 thread`
has, on the laptop and in the cloud.

A thread uses the same sign-in as `ds9 agent`: `sbx`'s, for the sandbox's
agent, on the sandbox's side. The T3 server holds no token. DS9 never
restarts it to give it one.

- **On the laptop,** `sbx`'s stored sign-in reaches every sandbox. A laptop
  `ds9 create --t3`, `ds9 start` or move to the laptop warns when `sbx` has
  none for the sandbox's agent. The warning names the agent:

```
ds9: warning: T3 threads in ds9-x can't sign in to Claude: no Claude sign-in: sbx has none on this laptop. Run: ds9 login claude
ds9: warning: T3 threads in ds9-y can't sign in to Codex: no Codex sign-in: sbx has none on this laptop. Run: ds9 login codex
```

- **In the cloud,** a sandbox made while the account has
  `docker-sbx:anthropic` has it attached, `--t3` or not. Threads then work
  with the laptop off. It stays across `ds9 stop` and `ds9 start`. With no
  `sbx` sign-in in the account, `ds9 create --cloud` still works, and warns:

```
ds9: warning: the Docker cloud account has no Claude sign-in from sbx, so Claude can't run in this sandbox. Run ds9 login claude --cloud, then make a new sandbox: a cloud sandbox gets sbx's sign-in when it is made
```

A Codex sandbox warns the same way about `docker-sbx:openai`, with
`ds9 login codex --cloud`.

`ds9 link`, `ds9 pair` and `ds9 thread` check the sandbox's side the same
way, and warn with the same words when its threads can't sign in. They
change nothing.

**`sbx`'s own Claude login in the cloud.** `sbx --cloud secret set anthropic
--oauth` stores a Claude sign-in of `sbx`'s own in the account, as
`docker-sbx:anthropic`. It is a real OAuth sign-in, with a refresh token, and
Docker's cloud renews it. Measured on 2026-12-03, with the `sbx` CLI 0.54.1
(docs/spikes.md, "The secrets a cloud sandbox has attached" and "sbx's own
Claude login"):

- Of sandboxes made by a create, it reaches only one made with it attached.
  With it attached, `claude -p` in the sandbox works with no token.
- DS9 attaches it at each cloud create for Claude when the account has it,
  `--t3` or not. A create for Codex attaches `docker-sbx:openai` the same
  way, and never Claude's. A create that names a Claude sign-in with `--secret` (`anthropic` or
  `docker-sbx:anthropic`) gets only that one. When DS9 can't list the
  account's secrets, it attaches none, and warns that no Claude sign-in
  was attached.
- A sandbox moved to the cloud takes the account's secrets, so it may take
  another Claude sign-in there (not measured). `ds9 move --to cloud` warns
  about any Claude sign-in in the account that isn't `sbx`'s.
- DS9 never changes or removes it.

### `ds9 login`

```fish
ds9 login claude
ds9 login claude --cloud
ds9 login codex
ds9 login codex --cloud
ds9 login status
```

`ds9 login <agent>` makes `sbx`'s sign-in for that agent on one side. It
asks you to sign in, so it runs in a terminal, and takes no `--json`. First
it checks `sbx secret ls --service <service> -q` (with `--cloud`,
`sbx --cloud secret ls`). When that side has a sign-in, it says so and
stops, exit 0:

```
sbx already has a Codex sign-in on the laptop. Nothing to do.
```

- **Claude on the laptop:** Claude opens in a throwaway sandbox. In Claude,
  type `/login`, open the link it prints, and paste the code back. Then type
  `/exit`.
- **Codex on the laptop:** Codex opens in a throwaway sandbox. `sbx` asks
  `Sign in to ChatGPT now? (y/N)`. Answer `y`, open the link it prints in a
  browser on this laptop, and sign in. The browser comes back to
  `localhost:1455`, where `sbx` is waiting. When Codex starts, type `/quit`.
- **With `--cloud`:** `sbx --cloud secret set <service> --oauth` runs the
  sign-in in your browser (for Codex it prints the link, and the browser
  comes back to `localhost:1455`). Sign in there, and come back. `sbx`
  stores it in the Docker account it is signed in to. Cloud sandboxes DS9
  makes use the Docker account of DS9's Docker token, so keep the two the
  same account.

On the laptop, `sbx` keeps the sign-in for every laptop sandbox. DS9 removes
the throwaway sandbox and its empty folder when you leave, also after
Ctrl-C, a closed terminal or a failed run.

Then it checks again. It exits 0 when the sign-in is there, and 1 with what
to try when it is not. Ctrl-C exits 130.

`ds9 login status` shows `sbx`'s sign-in for each agent on each side, by
name, never its value:

```
Claude
  Laptop: sbx has a Claude sign-in (anthropic). Laptop sandboxes use it.
  Cloud: sbx has a Claude sign-in (docker-sbx:anthropic). Cloud sandboxes DS9 makes for Claude use it.
Codex
  Laptop: sbx has a Codex sign-in (openai). Laptop sandboxes use it.
  Cloud: sbx has no Codex sign-in. Sign in: ds9 login codex --cloud
```

A side without one says how to sign in. A side it can't check says why.
Without the Docker token the cloud line is `Cloud: not set up (no Docker
token).` It also names any other sign-in for the agent's service in the
cloud account, and `ds9-claude` with the command to remove it. It takes no
`--cloud`, and changes nothing.

With `--json`, one key per agent:

```json
{"claude":{"laptop":{"names":["anthropic"]},"cloud":{"sbx":true,"others":[],"old":false}},
 "codex":{"laptop":{"names":["openai"]},"cloud":{"sbx":false,"others":[]}}}
```

A side it can't check has `"error"`. `"others"` are the account's sign-ins
for that agent's service that aren't `sbx`'s. `"old"` (Claude only) is
whether `ds9-claude` is among them.

`ds9 claude login` and `ds9 claude status` are gone: use `ds9 login claude`
and `ds9 login status`.

## Sandbox work as a T3 thread

A T3 sandbox runs its own T3 server, so work in it can be a T3 thread. You
can watch each step live and write in its chat. `ds9 agent` leaves nothing
to watch; use it for work nobody watches, or for a caller outside T3.

**From a T3 thread on the laptop.** Make the sandbox and keep the two ids:

```fish
ds9 create --agent claude --t3 --repo owner/name --json
ds9 create --agent claude --cloud --t3 --secret github --repo owner/name --json
```

The output has `environmentId` and `projectId` beside `url`. `ds9 link
<box> --json` prints them again. The calling thread then starts the work
with `delegate_task`, `target: {environmentId, projectId}`, and a model
(name one: the sandbox's project has no default). The thread runs in the
sandbox. The result's `remoteChild.threadId` is its id; `childThreadId` is
null. The calling thread gets a sub-agent card
with the status, a link that opens the sandbox's thread, and the reply when
it ends. `t3_thread_send` to that thread sends a follow-up, and
`t3_thread_read` with the `environmentId` reads it. Checked on 2026-12-03:
the card's link opened the sandbox's thread, the steps showed live, and the
chat took a message.

The thread runs in the calling thread's runtime mode, unless
`delegate_task` names another. On 2026-12-03 that was `auto`, and the agent
ran a shell command without asking. A question the agent asks with a
question card (`AskUserQuestion`) holds its run open, and the calling
thread gets no completion until someone answers it, in the sandbox's
thread or with `t3_pending_request`. So the task text says not to ask
(see the skill's task recipe).

The laptop's T3 server doesn't list a sandbox's threads in its own thread
list. The card in the calling thread is the way in.

**From a terminal.** `ds9 thread <box> "<prompt>"` starts a thread with the
sandbox's own T3 CLI, prints its id and its link, and returns. `ds9 thread
status` reads it, and `ds9 thread send` sends a follow-up. See `ds9 thread`.
The laptop's own `t3 thread start` can't do this: it has no flag for a
linked environment.

**The record.** Removing a sandbox removes its T3 server, and the threads in
it. DS9 keeps no copy. What stays:

- From a T3 thread: the calling thread keeps the sub-agent card and the
  final reply. Put the result in the calling thread's own reply before the
  removal.
- Turns written in the sandbox's thread itself, such as a follow-up typed
  in its chat, and the replies to them, are only in the sandbox. `ds9 rm`
  removes them, and stops a run that is going. Read the thread before the
  removal.
- From a terminal: what `ds9 thread status` or `--wait` printed. Read the
  result before `ds9 rm`.

`ds9 rm` of a T3 sandbox also unlinks it from the laptop's T3 Code.

**In the cloud** the thread goes on with the laptop closed: the T3 server is
in the sandbox, and Claude signs in through Docker's proxy (see "Claude in
T3 threads"). A laptop sandbox stops when the laptop sleeps, and its thread
with it.

## The GitHub secret

A cloud sandbox is signed in to GitHub by a secret stored in the Docker
cloud account. A laptop sandbox is signed in by the `github` secret that
`sbx` keeps on the laptop. The two are separate. `ds9 setup` stores each
from `gh` when it is missing. By hand:

```fish
gh auth token | sbx secret set github
gh auth token | sbx --cloud secret set github
```

You do it once. DS9 never reads the secret's value, and setup never
replaces one that is there. The cloud secret shows in the
account as `docker-sbx:github`. The token is the one
`gh` holds, so it reaches every repo you can reach.

A sandbox moved to the cloud takes the secret by itself. A sandbox made in
the cloud takes it only with `ds9 create --agent <agent> --cloud --secret github`. With no
GitHub secret in the account, no cloud sandbox can push.

**An agent sign-in for `sbx`.** `ds9 login claude --cloud` and
`ds9 login codex --cloud` sign `sbx` in to Claude or Codex in the cloud, in
the browser. DS9 uses that sign-in for cloud sandboxes of that agent (see
"Agent sign-ins"). An API key you store with `sbx secret set anthropic` also
counts as `sbx`'s Claude sign-in. For Codex, only the ChatGPT sign-in
`ds9 login codex` makes is supported.

## The Tailscale client

`ds9 create --tailnet` and `ds9 create --t3` need a Tailscale OAuth client.
DS9 looks for it in this order, and only when a sandbox needs it:

1. the environment variables `DS9_TAILSCALE_OAUTH_ID` and
   `DS9_TAILSCALE_OAUTH_SECRET`;
2. on macOS, the keychain items `ds9-tailscale-oauth-id` and
   `ds9-tailscale-oauth-secret`, each read with a 15 second limit.

`ds9 setup --tailnet` asks for both and stores them. Make them as
[setup.md](setup.md) says in "The Tailscale OAuth client": the
scopes Devices Core (write) and Auth Keys (write), each with the tag
`tag:sbx`. The tailnet policy needs what "The tailnet policy" there adds:
`tag:sbx` in `tagOwners`, a grant that lets your devices reach `tag:sbx`
(on every port, or at least 80 and 443), one that lets sandboxes reach each
other on 80 and 443 only, and the `disable-captive-portal-detection` node
attribute for `tag:sbx`. The secret stays on the laptop. A sandbox only sees a one-use
login key.

## The T3 CLI

`ds9 create --t3`, `ds9 link` and `ds9 rm` of a T3 sandbox use the T3 Code
CLI on the laptop: `DS9_T3_CLI` when it is set, else `~/.t3/bin/t3`. With no
CLI there, `create --t3` and `link` fail before they do anything:
`no T3 CLI at <path>. Install T3 Code, or set DS9_T3_CLI.` The T3 Code app
must be running, with **Settings, Labs, Linked environments** on (see
[setup.md](setup.md)).

## Commands

Every command takes `--json`, which prints exactly one line of JSON on stdout.
That holds for a failure too: `{"ok":false,"error":{...}}` with the step and
the message. A usage error (an unknown command, a bad or missing flag value)
exits 2 with the usage on stderr, and with `--json` also prints that line,
with step `usage`. Warnings go to stderr. There is no progress output: `ds9 run` and `ds9 exec`
print nothing until the command ends. In the commands that name an existing
sandbox (`exec`, `runs`, `logs`, `kill`, `stop`, `start`, `rm`, `net`,
`agent`, `serve`, `link`, `pair`), `--cloud`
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

`ds9 version` (or `ds9 --version`) prints `ds9 <version>`, the version in
`package.json`; with `--json`, `{"version":"<version>"}`. `ds9 --help` prints
the usage on stdout and exits 0.

### `ds9 setup`

```fish
ds9 setup [--tailnet] [--t3] [--check] [--replace-skill] [--json]
```

Checks what DS9 needs on this laptop, in order, and in a terminal walks you
through what is missing. Each step checks first. A missing one says what to
do in a line or two, then asks for a value or waits while you do it (press
Enter to check again), and checks again. If it is still missing, setup goes
on to the next step. Ctrl-C at any prompt stops setup, with exit code 130. What is in place is left alone, so it is
safe to run again.

The steps: macOS; Node 26; the agents you use; `sbx`; the Docker CLI with `buildx`; the Git
identity; `gh`, signed in; `sbx` signed in; `sbx`'s network policy; the GitHub token for sandboxes;
the Docker username and token; `sbx`'s sign-in for each agent you use, on the laptop and in
the cloud (see "Agent sign-ins"); the `ds9-subagents` skill for each agent you use. `--tailnet` adds `tailscale`
signed in, the tailnet policy and the Tailscale OAuth client. `--t3` adds
those, the T3 CLI, the T3 app answering, and a note on the Labs setting.

- **The agents** are the ones you run in sandboxes: Claude, Codex or both.
  Setup asks, and with both asks which one you prefer. It records them in
  `config.json` in DS9's folder (`DS9_HOME`, else `~/.ds9`):
  `{"agents": ["claude", "codex"], "preferredAgent": "codex"}`, keeping the
  file's other keys. Run again, it shows them and asks whether to change
  them. A `config.json` it can't read is never written. Until they are
  chosen, setup checks the sign-in and skill of every agent and changes
  neither. The preferred agent is a hint for the agent that calls DS9:
  a command that makes a sandbox still needs `--agent`, and its usage error
  only names the preferred one.
- **`sbx login`, `gh auth login`:** setup says to run them, in another
  terminal. It never runs them.
- **`sbx`'s network policy** for the laptop is set once, before any
  sandbox: `sbx create` fails until it is. DS9 opens or restricts each
  sandbox on top of it. Setup reads `sbx policy ls --format json`. When the
  policy isn't set, it asks, then runs `sbx policy init balanced`. A listing
  it can't read is a note. `--check` only reports, and names the command.
- **The agent sign-ins** are `sbx`'s, for each agent you use, on each side.
  Setup reads only the names `sbx [--cloud] secret ls --service <service> -q`
  lists (`anthropic` for Claude, `openai` for Codex). When a side has none,
  it asks, then runs `ds9 login claude` or `ds9 login codex` for it
  (`--cloud` for the cloud). The cloud side waits for the Docker token, and
  both wait for `sbx login`. `--check` only reports, and names the command.
  For Claude, setup also notes a Claude token or sign-in an older DS9 left,
  with the command to remove it (see "A sign-in an older DS9 left"). It
  never removes one.
- **The GitHub token for sandboxes** is the `github` secret `sbx` keeps, on
  the laptop and in the cloud (see "The GitHub secret"). Setup reads only the
  names `sbx [--cloud] secret ls --service github -q` lists. When one is
  missing and `gh` is signed in, it asks, then pipes `gh auth token` into
  `sbx secret set github` or `sbx --cloud secret set github`. The token goes
  through stdin only. A secret that is there is never replaced.
- **Secrets** are read without echo and stored in the keychain items DS9
  reads, through `security` on stdin, so never on a command line. They are
  never printed. A keychain item that is already there is replaced only on a
  yes, and the replace keeps the item's account. Setup checks that an item
  is there, not what is in it. An environment variable that takes an item's
  place counts as in place.
- **The skill** is copied from the install into
  `~/.claude/skills/ds9-subagents` for Claude and
  `~/.agents/skills/ds9-subagents` for Codex, with a file `.ds9-install.json`
  that records what it copied. In each copy, setup writes the preferred agent
  into the skill's marked line (the one ending `<!-- ds9:preferred-agent -->`).
  A copy that still matches that record is updated without asking, so a new
  preferred agent reaches it. A symlink, or a copy changed since, is a note:
  setup leaves it and asks nothing. `--replace-skill` puts the install's copy
  in its place; a symlink's target is never touched. An install with no
  skill to copy reports the step missing. A copy for an agent you no longer
  use is left where it is.
- **The tailnet policy** can't be checked from the laptop. While the OAuth
  client is missing, setup prints the policy from [setup.md](setup.md) and
  waits while you apply it.

With `--check`, with `--json`, or with no terminal to ask in, setup only
reports: it asks nothing and changes nothing. It ends with what is in place,
what is missing, and the next command to try. It exits 1 while something is
missing and 0 when nothing is; a note (something DS9 can't check, or a skill
you kept) doesn't count as missing.

Unlike other commands, setup prints as it goes. `--json` prints one line at
the end: `{"ok", "steps": [{"id", "title", "state", "detail", "fix"}], "next", "agents", "preferredAgent"}`,
where `state` is `ok`, `missing` or `note`, and `agents` and
`preferredAgent` are there once the agents are chosen. The step ids of the
sign-ins are `claude-signin` and `codex-signin`, and of the skill `skill`
(Claude) and `skill-codex`.

### `ds9 create`

```fish
ds9 create --agent claude --name ds9-demo
ds9 create --agent codex --cloud --ttl 4h --restricted --allow example.com --repo octocat/Hello-World
ds9 create --agent claude --upload ./my-project --json
```

`--agent claude|codex` is required: the sandbox runs that agent, and only
that one, for its life. There is no default. Without it the create is a
usage error that names both choices, and the preferred agent `ds9 setup`
recorded in `~/.ds9/config.json`, if there is one:

```
ds9: give the sandbox's agent: --agent claude or --agent codex (your preferred agent is codex)
```

The agent picks the base: `sbx`'s `claude` or `codex` kit on the laptop, and
the SDK's bundled kit of that name in the cloud. A cloud create attaches only
that agent's sign-in (see "Agent sign-ins"). `--base` can still name a
template or a kit reference. A bare kit name must be the agent's own:

```
ds9 create: --agent picks the base: codex runs on sbx's codex kit, so leave --base out, or give a template or a kit reference
```

A cloud template built for the other agent is refused, when DS9 can tell
(from the name `sbx` gave it):

```
ds9 create: images/tmpl_x was built for claude, and this sandbox runs codex. Build a template for codex: ds9 kit build --push --agent codex --kit <folder>
```

DS9 records the agent: on the laptop it is `sbx`'s own record of the
sandbox, read back after the create, so a `--base` folder or kit reference
for another agent shows as that agent; in the cloud it is the label
`ds9-agent`. A cloud sandbox with no label was made before DS9 recorded one,
and reads `claude`. `ds9 ls` and `--json` show it.

Flags: `--agent`, `--cloud`, `--name`, `--base`, `--kit`, `--repo`,
`--ref`, `--upload DIR`, `--cpus`, `--memory GB`, `--ttl`,
`--on-timeout stop|delete`, `--secret`, `--restricted`, `--allow HOST`,
`--arch arm64|amd64`, `--tailnet` (see `ds9 serve`) and `--t3` (see
`ds9 create --t3`). Without `--name` the name is `ds9-<repo or folder>-<5
letters or digits>`. A cloud sandbox always has a time limit: `8h` unless you
say, and `stop` when it runs out. `--repo` and `--upload` are exclusive, and
`--ref` needs `--repo`. A failed create removes the sandbox it made, and so
does Ctrl-C (see "Ctrl-C" under `ds9 run`). On the laptop, `sbx create`
fails until `sbx`'s network policy is set. Then the error keeps `sbx`'s words
and says to run `ds9 setup`, or `sbx policy init balanced`.

`--upload DIR` and `--repo` each read a project file, `.ds9/sandbox.json`:
the folder's own, or the repo's. See "The project file".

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
{"name":"ds9-demo","where":"local","agent":"claude","network":"open","warnings":[]}
```

With `DS9_TIMING=1` set, `create` and `run` write one line to stderr for each
step as it ends, such as `ds9 timing: backend create 3553ms`. Nothing goes to
stdout, so `--json` is the same.

### `ds9 run`

```fish
ds9 run --agent claude -- uname -a
ds9 run --agent codex --cloud --ttl 1h -- npm test
ds9 run --agent claude --keep --restricted --allow registry.npmjs.org -- npm ci
```

Makes a sandbox, runs one command, removes it. It takes `create`'s flags,
`--agent` among them. The command's output and exit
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

### `ds9 exec <box> --detach -- <cmd>`

```fish
ds9 exec ds9-demo --detach -- npm run dev
ds9 exec ds9-cloud --cloud --detach --cwd /tmp -- node server.js
```

Starts the command as a run (see "Runs") and returns at once. It prints the
run id and the command that reads its output:

```
Started 20261128t101500z-ab12 in ds9-demo. Read it: ds9 logs ds9-demo 20261128t101500z-ab12 --local
```

With `--json`: `{"run":"20261128t101500z-ab12","box":"ds9-demo","where":"local"}`.
The command runs in `/home/agent/workspace` unless `--cwd`. `--timeout` is
a usage error here (`--timeout is for a command ds9 waits for`). Use this
for a dev server, a watcher, or anything `ds9 serve` should publish.

On the laptop the run is held by a process on the laptop, as an agent run
is. A cloud run goes on with the laptop closed. Starting a long process
renews nothing. While it runs, the hourly sweep renews a cloud sandbox's
time limit, as for any run going (see `ds9 sweep`). So a cloud dev server
keeps costing money until you kill it or the 24-hour ceiling is reached.

### `ds9 runs <box>`

```fish
ds9 runs ds9-demo
```

Lists every run in the sandbox, oldest first: agent runs, long processes
and service runs (see "Runs").

```
RUN                    KIND     STATE       STARTED                   COMMAND
20261128t101500z-ab12  process  running     2026-11-28T10:15:00.000Z  npm run dev
20261128t103000z-cd34  agent    exited (0)  2026-11-28T10:30:00.000Z  claude -p --output-format stream-json --verbose --permission
```

The command is cut at 60 characters. An agent run's command holds its
prompt after `--`. With no runs it prints
`No runs in ds9-demo.` With `--json`:

```json
{"runs":[{"run":"20261128t101500z-ab12","kind":"process","state":"running","startedAt":"2026-11-28T10:15:00.000Z","argv":["npm","run","dev"]}]}
```

`exitCode` appears for an exited run, and `label` for a run that has one.

### `ds9 logs <box> <run>`

```fish
ds9 logs ds9-demo 20261128t101500z-ab12
ds9 logs ds9-demo 20261128t101500z-ab12 --stderr
ds9 logs ds9-cloud 20261128t101500z-ab12 --cloud --follow
```

Prints the run's stdout as it is so far, or its stderr with `--stderr`.
`--follow` keeps printing as the output comes, until the run ends. Ctrl-C
stops the following, not the run, and exits 130 with
`ds9: stopped following. <run> is still running in <box>: ds9 logs <box> <run> --follow --local`
(or `--cloud`).

With `--json` nothing is printed until the end, then one line:

```json
{"run":"20261128t101500z-ab12","box":"ds9-demo","where":"local","stream":"stdout","state":"running","output":"ready on :3000\n"}
```

`exitCode` appears once the run has exited. A run id that is not in the
sandbox fails with `no run <run> in <box>`.

### `ds9 kill <box> <run>`

```fish
ds9 kill ds9-demo 20261128t101500z-ab12
ds9 kill ds9-demo 20261128t101500z-ab12 --signal KILL
```

Sends a signal to the run's process: `TERM` unless `--signal` says
`KILL`, `INT` or `HUP`. It prints `Sent TERM to <run> in <box>.` With
`--json`: `{"run":"...","box":"ds9-demo","where":"local","signal":"TERM"}`.
A run that is not running is refused: `<run> is not running in <box>`.
`kill` does not wait for the run to end. Read `ds9 runs` to see it exit.

### `ds9 ls`

```fish
ds9 ls
```

```
NAME              SIDE   AGENT   STATUS   NETWORK     AGE
ds9-demo          local  claude  running  open        12m
ds9-clone-k3x9q   cloud  codex   running  restricted  3h
```

```json
{"boxes":[{"name":"ds9-demo","where":"local","id":"ds9-demo","status":"running","network":"open","createdAt":"2026-11-27T15:00:00.000Z","agent":"claude"}],"warnings":[]}
```

AGENT is the agent the sandbox was made for (see `ds9 create`). A sandbox
made before DS9 recorded one reads `claude`. A sandbox keeps its agent
across a move (see `ds9 move`). A laptop sandbox that an older DS9 moved
from a cloud sandbox an older DS9 made shows `shell`: `sbx` signs no agent
in there. A record
that names an agent this DS9 doesn't know shows that name; in `--json` that
row has `agentNamed` in place of `agent`, and `ds9 agent` refuses it:
`DS9 can't tell which agent <box> runs: its record says "<name>"`. A cloud
sandbox also has `expiresAt`. If the cloud can't be listed, the laptop's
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

After a start, a sandbox made with `--tailnet` or `--t3` gets its daemons
back as service runs where none runs (see "Runs"). A sandbox moved to the
laptop runs no kit startup command, so this is how it gets them. A failure
there is a warning.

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
refused, with counts. `net allow` adds hosts to a running sandbox. On the
laptop it is `sbx policy allow`, in force at once. In the cloud it needs
`sbx` signed in, unless you pass `--restart`:

- Under Docker governance (every account `sbx` 0.55 has touched; see "The
  network"), `sbx` refuses to change a cloud sandbox's rules. DS9 then adds
  the hosts to the sandbox's own policy in the Docker account and waits
  until the cloud puts them in force. Nothing is restarted, so a running
  agent keeps running. That took 0.5 to 5 minutes when measured. After 8
  minutes DS9 stops waiting and says so: the hosts are saved and will come
  in force; `--restart` applies them at once. It prints one line when the
  wait starts. Ctrl-C stops the wait, not the change.
- On an account `sbx` still manages, `sbx --cloud policy allow` does it, in
  force at once.
- `--restart` edits the sandbox's own policy, then stops and starts the
  sandbox (about a minute). The hosts are in force when it returns. It
  stops what runs in the sandbox.

`net save` writes the hosts the sandbox reached into the project file found from the current folder (or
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

Runs the sandbox's agent headless in an existing sandbox, as a run (see
"Runs"), and follows it. The agent is the one the sandbox was made for
(`ds9 create --agent`): the Claude CLI (`claude -p`), or Codex (`codex exec
--json --dangerously-bypass-approvals-and-sandbox`). It signs in with
`sbx`'s sign-in for that agent on the sandbox's side, and refuses to run
without one (see "Agent sign-ins"). The
prompt is one argument. A prompt that starts with `-` goes after `--`, the
only argument there, since otherwise it reads as a flag:

```fish
ds9 agent ds9-demo --detach -- "- fix the date test"
```

A prompt both before and after `--`, or more than one argument after it, is
a usage error. So is `--` with `agent status` or `agent attach`.

**The model** is, in order:

1. `--model`;
2. the sandbox's agent's own environment variable, when it is set and not
   empty: `DS9_CLAUDE_MODEL` in a Claude sandbox, `DS9_CODEX_MODEL` in a
   Codex one. Neither reaches the other agent's sandboxes;
3. neither: the agent picks its own default.

`DS9_AGENT_MODEL` is gone: set `DS9_CLAUDE_MODEL` in its place.

While following, `ds9: model <model>` goes to stderr: the model the Claude
CLI names in its first message, or for Codex, which names none, the one it
was given. `agent status --json` has it as `model`. For a Codex run given no
model, DS9 reads it from Codex's session file in the sandbox. A Codex run
that resumes a session with no `--model` runs on that session's model.

The other flags:

- `--effort E` and `--resume ID` are passed to the CLI as given. `--resume`
  takes a session id. For Codex, `--effort` is one word (as
  `model_reasoning_effort=E`), and `--resume` is Codex's thread id: letters,
  digits and dashes only.
- `--permission-mode P` (Claude only): `bypassPermissions` unless given. The
  sandbox is the limit. With a Codex sandbox it is a usage error: Codex
  always runs with its own checks off.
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

**Following.** The text of each agent message goes to stdout. Each tool it
uses is `ds9: tool <name>` on stderr (for Codex, the kind of item, such as
`command_execution`). When the run ends, stderr gets
`ds9: session <id>`, a line for each host the sandbox was refused during the
run (as `ds9 exec` prints them), and any warning. The exit code is 0, or 1
when the run ended in an error, and then `ds9 agent: <error>` is the last
line. With `--json` nothing is printed until the end, then one line:

```json
{"run":"20261128t101500z-ab12","box":"ds9-demo","where":"local","agent":"claude","state":"exited","exitCode":0,"sessionId":"4f1c2a9e-...","model":"claude-sonnet-5-5","result":"Done.","isError":false,"blocked":[]}
```

`model`, `error` and `warnings` appear when there are any.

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
needs a sign-in, and neither takes the flags that start a run.

`status` prints the run, its state and its session:

```
20261128t101500z-ab12  exited (exit 0)  session 4f1c2a9e-...
Done.
```

The result follows once the run has ended. With `--json` it prints the
status:

```json
{"run":"20261128t101500z-ab12","agent":"claude","state":"exited","exitCode":0,"sessionId":"4f1c2a9e-...","result":"Done.","model":"claude-sonnet-5-5","isError":false}
{"run":"20261128t101500z-ab12","agent":"codex","state":"lost","sessionId":"019a...","isError":true,"error":"the sandbox stopped or moved while this ran"}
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
agent: the arrival runs the same agent, and `ds9 ls` shows it. A cloud
sandbox DS9 makes records its agent in the cloud's own field (the API's
`agent`, beside the `ds9-agent` label), and `sbx` carries that field both
ways: to the laptop, and back to the cloud for one that started on the
laptop. A sandbox `sbx` moves to the cloud has no labels, so DS9 reads its
agent from that field.

A cloud sandbox an older DS9 made has no such field. `sbx` would bring it to
the laptop with the agent `shell`, and `sbx` signs no agent in there: on
2026-12-04 Codex got `401 Unauthorized` and Claude `Invalid API key`. So
DS9 doesn't move it, and changes nothing:

```
ds9: ds9-demo can't move to the laptop: the cloud keeps no agent for it (an older DS9 made it), so sbx would bring it as "shell", where Codex can't sign in. Nothing was moved. Its agent runs where it is, in the cloud
```

A cloud sandbox from a registry-image base (`--base docker.io/…`) has no
such field either, and stays in the cloud the same way.

An arrival whose agent reads otherwise all the same would be refused by
`ds9 agent` and T3 threads. So the move stops it, keeps the source, and
fails:

```
ds9: ds9-demo arrived on the laptop with "shell" as its agent, not claude, so ds9 agent and T3 threads would refuse it. The new copy was stopped, and the copy in the cloud was not removed. To try again: check with ds9 ls that the copy in the cloud is still there, then ds9 rm ds9-demo --force --local, and run the move again.
```

Codex's sessions are in `/home/agent/.codex`, which is not a volume, so it
goes along with the rest of the files, both ways; nothing is packed for it.
The Claude session records: DS9 lists the transcripts first and packs the
folders `projects`, `sessions`, `todos`, `shell-snapshots` and `statsig` of
`/home/agent/.claude` into `/home/agent/.ds9/carry/claude.tgz` inside the
sandbox. After the move it unpacks that copy only if a transcript did not
arrive, and removes it once none is missing. The network rules: DS9 reads
them from outside before the move and puts them back after it, because no
rule travels on its own. An open sandbox arrives restricted, and DS9 opens
it again. A sandbox made with `--tailnet` starts its tailnet daemon where
none runs, logs in to the tailnet again, and serves each saved route again. A
sandbox made with `--t3` also starts its T3 server, keeps its T3 link (see
`ds9 create --t3`), and gets a message in each recent thread. A failure in
these steps is a warning, since the move worked.

**What does not travel: the secrets.** `sbx move` carries no secret and has
no flag to attach one. The arrival takes the secrets of the side it lands
on. A sandbox on the laptop has the laptop's GitHub sign-in and `sbx`'s
laptop sign-ins. A sandbox that arrives in the cloud takes the secrets
stored in the Docker cloud account (see "The GitHub secret"), and `sbx`'s
sign-ins for every agent with them: `docker-sbx:anthropic` and
`docker-sbx:openai`. A Codex sandbox moved to the cloud didn't take DS9's
old `ds9-claude`, or another sign-in `sbx` didn't store (checked on
2026-12-04 with the account holding `ds9-claude`). A Claude sandbox's move
was not checked for that.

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
going under `interrupted`, and they read `lost` after the move. Service runs
are not listed: the layers start them again on the far side. For each
stopped agent run, stderr gets the line that resumes it, with the run's
agent:

```
ds9: stopped Claude run 20261128t101500z-ab12. Resume it: ds9 agent ds9-demo --cloud --resume 4f1c2a9e-... "<what to do next>"
ds9: stopped Codex run 20261128t101900z-cd34. Resume it: ds9 agent ds9-demo --cloud --resume 01a242b0-... "<what to do next>"
```

`ds9 agent` runs the sandbox's agent. A Codex resume with no `--model`
passes the session's model on, which matters here: the laptop and cloud
kits ship different Codex versions with different default models.

A run that is not an agent run, or has no session id yet, is
`ds9: stopped run <run>`. Start what you need again on the far side, with
`ds9 exec <box> --detach` and the flag of that side.

**What it prints.** `Moved ds9-demo to the cloud.`, then `Backed up: <path>`
for each checkout it pushed, then the stopped runs and the warnings on
stderr. With `--json`:

```json
{"name":"ds9-demo","from":"local","to":"cloud","backedUp":["/home/agent/workspace"],"skipped":[],"interrupted":[{"run":"20261128t101500z-ab12","kind":"agent","agent":"claude","sessionId":"4f1c2a9e-..."}],"warnings":[]}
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
cloud, the sessions checked, the rules put back (see "Rules after a move"
below). Last, the copy
it left is removed, and so are the templates `moved-<name>-<hash>` that
earlier moves of this sandbox left on that side.

**Rules after a move.** Rules don't travel with `sbx move`: the arrival
has only its kit's hosts, deny-all, even when it was open. DS9 puts the
rules it read before the move back. On the laptop that is `sbx policy
allow`. In the cloud, under Docker governance, `sbx` can't change them, so
DS9 adds them to the sandbox's own policy in the Docker account and
restarts the arrival once (about a minute), which puts them in force at
once. The move already stopped every run, so the restart stops nothing of
yours. The report says so: `ds9-demo was restarted once in the cloud to
put its network rules back: under Docker governance a cloud sandbox's rules
can't be changed and applied at once while it runs. Nothing had started in
it since the move`. A sandbox that was restricted and arrives open is
stopped, and the move fails.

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
- **upkeep:** each layer's care of a running sandbox that no action above
  stopped or removed. The T3 layer renews a sandbox's T3 link when it
  expires within 7 days (see `ds9 create --t3`). It runs nothing in the
  sandbox: an `sbx exec` there counts as use (measured: it sets `sbx`'s last
  use, and starts a stopped sandbox), so an hourly check inside would keep a
  sandbox from ever going idle. A failed upkeep is a warning.

A name running on both sides gets no action and a warning. The sweep reads a
sandbox's runs (one command, with a 60 second limit) only when it is past a
limit above; a run that can't be read keeps the sandbox, with a warning.
Before each action it lists both sides again, and skips the action when the
sandbox is gone or its status changed. One failed action does not stop the
rest.

A service run (see "Runs") is not counted as a run going, so the intent is
that a laptop sandbox that only keeps its daemons is still stopped when idle.
This was not measured: the idle test uses `sbx`'s last-use clock, and nobody
checked whether the process that holds a service run keeps that clock fresh. In a T3
sandbox a thread that is running counts as a run going, and the newest
change to a thread counts as activity.

**The names it sweeps.** Every name that starts `ds9-`, whoever made it.
Other sandboxes are left alone.

It prints one line per action, then the warnings:

```
stop ds9-demo-k3x9q: idle 5h (limit 4h)
renew ds9-port-x7k2p: a run is going, 90m left
renewed the T3 link of ds9-t3-q8w2e (it expires in 6d)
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
takes the lock `~/.ds9/sweep.lock` (under `DS9_HOME` when that is set),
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

`install` writes the launchd job `com.ds9.sweep` to
`~/Library/LaunchAgents/com.ds9.sweep.plist` and loads it. It prints
`Installed and loaded <plist>. It runs ds9 sweep every hour. The log is
~/.ds9/log/sweep.log`. The job runs this checkout's `bin/ds9 sweep` every
hour, not at load, so leave the checkout where it is. A `ds9` installed with
Homebrew writes `<prefix>/opt/ds9/bin/ds9` (such as
`/opt/homebrew/opt/ds9/bin/ds9`) instead of its versioned Cellar folder, so the
job keeps working after `brew upgrade`. A loaded job of that
label, an older one included, is unloaded and loaded again: `install`
replaces it.

`install` is for the person who owns the laptop to run. An agent never runs
it.

The log is `~/.ds9/log/sweep.log`, stdout and stderr both, in your home
folder even when `DS9_HOME` is set. Only two variables reach the job: the
`PATH` of the shell that installed it, so it finds `sbx` and Node 26, and
`DS9_HOME` when it is set. No token does, and neither does `DS9_T3_CLI`: the
job's T3 upkeep uses `~/.t3/bin/t3`. The job reads the Docker token from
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
ds9 create --agent claude --name ds9-web --tailnet
ds9 serve ds9-web 3000
```

`--tailnet` puts a new sandbox on your tailnet, with its name as its
hostname. It needs the Tailscale client (see "The Tailscale client"). It is
on `create` only, not `run`. It works with `--cloud` too: the kits are built
into a cloud template on this laptop, the sandbox is made from that template,
and the layer starts its daemon as it does on the laptop (see "Kits in the
cloud"). A restricted cloud sandbox gets `*.tailscale.com:443` in its
policy.

It adds the kit `kits/tailnet`, which runs `tailscaled` and allows
`tailscale.com`, `*.tailscale.com` and `acme-v02.api.letsencrypt.org`. It
publishes nothing by itself. Once the name is checked, while the sandbox is
made, the create makes a one-use login key (tagged `tag:sbx`, already
approved, good for 10 minutes). As soon as the sandbox runs, the login
starts, beside the workspace steps (the folder, the clone or upload, and the
Git identity). It waits up to 180 seconds for `tailscaled`. A sandbox that
is already on the tailnet keeps its node, and the key is deleted. Otherwise
the login deletes any old node of that name on the tailnet and passes the
key to `ds9-tailscale-login` in the sandbox on stdin. A key more than 8
minutes old by then is deleted and a new one made. That happens when the
create was slow, such as a kit build inside it or a template built again. If
the old key can't be deleted, a warning says so. If the login fails, the
create fails and removes the sandbox. With no client it fails with a
message that names the variables and keychain items.

When the login and a workspace step run at once and one fails, the create
waits for the other to end before it removes the sandbox. A failed
workspace step also tells the login to stop: it makes no further call. The
error is the one that came first, and its `leftBehind` also names what the
other left.

An interrupt doesn't wait for either: it removes the sandbox at once. Each
side stops before its next call, so it can outlive the interrupt by at most
the one call it has in flight. That call may be a login that ends after the
removal and leaves a node for the removed sandbox; the next create of that
name deletes it.

A create that fails or is interrupted deletes a key it didn't use; if that
deletion fails, `leftBehind` says so, and the key stops working 10 minutes
after it was made. On a sandbox already on the tailnet the create succeeds,
so a key that can't be deleted there is a warning, not `leftBehind`.

The old node is deleted only once the sandbox runs and is not on the tailnet
already. A create that fails before that deletes no node; one that fails
after has deleted it. That is fine when the name was checked on both sides:
no sandbox DS9 can see had the name, so that node belonged to a sandbox that
is gone. When the other side can't be listed, the create warns that the name
was only checked on one side, and a sandbox of that name there would lose its
node.

**From one sandbox to another.** Docker's proxy refuses the tailnet (see
"The network"), so a sandbox goes there through its own node. `tailscaled`
is an HTTP and SOCKS5 proxy on `127.0.0.1:1055`, in the sandbox only:

```
curl --proxy http://127.0.0.1:1055 http://<other-sandbox>/
```

What goes through it is the sandbox's `tag:sbx` node, so the tailnet
policy decides. With the policy in `docs/setup.md` step 7, that is another
sandbox's 80 and 443, and nothing else: not its other ports, and not your
devices. An `https://` URL goes the same way, through a tunnel:

```
curl --proxy socks5h://127.0.0.1:1055 https://<other-sandbox>.<tailnet>.ts.net/
```

The sandbox sets both `http_proxy` and `HTTP_PROXY` (and the https ones) to
Docker's proxy, and curl reads the lowercase ones, so to point a program at
the node for one command, set all four:
`http_proxy=http://127.0.0.1:1055 https_proxy=http://127.0.0.1:1055 HTTP_PROXY=http://127.0.0.1:1055 HTTPS_PROXY=http://127.0.0.1:1055 <cmd>`.
That sends all of its traffic through the node, so it reaches only the
tailnet. `tailscale nc <host> 80` works too, but it closes the connection
when its input ends, so keep the input open until the reply comes.

`ds9 serve <box> <port> [--cloud]` serves that port of the sandbox over
HTTPS on the tailnet (`tailscale serve --bg --https=443
http://127.0.0.1:<port>`), and prints the URL:

```
https://ds9-web.tail1234.ts.net
```

With `--json`: `{"name":"ds9-web","port":3000,"url":"https://ds9-web.tail1234.ts.net"}`.
The port is a whole number from 1 to 65535; anything else is a usage error.
Something in the sandbox has to listen on that port: start it with
`ds9 exec <box> --detach`. `serve` saves the route in
`/home/agent/.ds9/tailnet-serve`, so a move serves it again. The file has
one route a line: the scheme, the port it listens on, and the sandbox's
port, such as `https 443 3000`. A route on the same listen port replaces
the old one, so a later `ds9 serve` takes 443 from the one before. A file
from before this form holds a bare port, which reads as `https 443 <port>`.
If the file is there but can't be read, `serve` fails and serves nothing,
rather than lose the routes in it. `serve` writes the file whole, through
the file API. On a sandbox the create has just made, it doesn't read the
file first: there is none yet.

**On a `--t3` sandbox, 443 is for pairing over HTTPS.** `ds9 pair --https`
serves T3 on 443. `ds9 serve <box> <port>` takes 443 for that port and warns:
`<box> runs T3, and ds9 pair --https needs 443 for it: pair --https refuses
while 443 serves port <port>. Give 443 back to T3 with: ds9 serve <box> 3773`.
Until then `ds9 pair --https` refuses with a message that names the port.
`ds9 pair` over http doesn't use 443, so it still works.
`ds9 serve <box> 3773` gives 443 back to T3 and stops serving the other port. With `--json` the warning
is in `warnings`.
After a move
the arrival starts `tailscaled` where it is not running, and logs in again
when it is not on the tailnet. A failure there is a warning, since the move
worked.

`ds9 rm` deletes the sandbox's node from the tailnet, unless a sandbox of
that name is still on the other side, or the other side can't be listed. A
node is a `tag:sbx` device whose hostname is the sandbox's name; its
Tailscale name is not matched, so removing `ds9-web` leaves the node of
`ds9-web-2` alone. A
node that can't be deleted is a warning, and `rm --json` then has
`warnings`.

### `ds9 create --t3`

```fish
ds9 create --agent claude --t3 --repo octocat/Hello-World
```

Makes a sandbox that runs T3 Code and shows up in the T3 Code on the laptop,
where you can watch and steer its threads. From there a phone can pair with
it (`ds9 pair`). It needs the T3 CLI (see "The T3 CLI") and the Tailscale
client, because `--t3` brings the tailnet layer with it.

It adds two kits besides the tailnet kit: `kits/base` (GitHub egress, the
Git identity) and `kits/t3`, which installs the latest T3 Code and starts the
T3 server on port 3773 inside the sandbox. "Latest" is the newest release
when Docker builds the kit. Docker keeps a built kit, so a later T3 release
arrives only when the kit is built again. The server publishes nothing by
itself. Once the sandbox is on the tailnet, the create:

1. serves port 3773 on port 80 as a plain TCP forward (`tailscale serve
   --bg --tcp=80 tcp://127.0.0.1:3773`), which the laptop speaks HTTP over,
   and saves that route as `ds9 serve` does (`http 80 3773`);
2. waits up to 180 seconds for T3 to answer at
   `http://<name>.<tailnet>.ts.net`, asked from the laptop every half
   second with a 2 second limit. The laptop asks by the sandbox's address
   on the tailnet, from the sandbox's own `tailscale status` (`curl
   --resolve <name>.<tailnet>.ts.net:80:<address>`), so it never looks the
   name up before MagicDNS has it: one early lookup can break the laptop's
   name lookups for about a minute. The URL itself stays the name;
3. links it to the laptop's T3 Code at that URL: a pairing code made in the
   sandbox goes to `t3 environment link`, with full access;
4. adds `/home/agent/workspace` as a T3 project, when it is a checkout, and
   keeps the project id in `/home/agent/.ds9/t3.json`.

Only step 3 needs steps 1 and 2. Beside them, on the laptop, `sbx`'s Claude
sign-in is checked, and a warning says when it is missing (see "Claude in
T3 threads"); once the
server answers, the pairing code is made and then the project added (step
4); and the laptop's links are listed. The link's id is read
from what `t3 environment link` prints; when it can't be, the links are
listed again. `ds9 link` and the sweep's renewal check that the sandbox has
T3 and that its route is served first; a create has just done both.

If a step fails, the create fails and removes the sandbox, as any failed
create does. A pairing code made for a link that didn't happen goes with
the sandbox; if the removal fails too, the code expires after 10 minutes.
It prints the sandbox and its T3 address:

```
ds9-hello-world-k3x9q  local  open
T3: http://ds9-hello-world-k3x9q.tail1234.ts.net
```

```json
{"name":"ds9-hello-world-k3x9q","where":"local","network":"open","warnings":[],"url":"http://ds9-hello-world-k3x9q.tail1234.ts.net","environmentId":"<uuid>","projectId":"<uuid>"}
```

`environmentId` is the sandbox's link in the laptop's T3, and `projectId` is
the T3 project of `/home/agent/workspace`. A T3 thread on the laptop starts a
thread in the sandbox with them: `delegate_task` with `target:
{environmentId, projectId, providerInstanceId, model}`, where
`providerInstanceId` is `provider` (the sandbox's project has no default
model, and a thread with no provider takes the caller's). It needs them from DS9, because the laptop's
T3 labels a cloud sandbox's link with its `sbx` id, not its name. `model` is
the one `ds9 thread` would use there: `claude-opus-5-5` in a Claude sandbox,
and in a Codex one the first model Codex lists in it (see "The agent in T3
threads"). `provider` is T3's for the agent: `claudeAgent` or `codex`. If DS9
can't read Codex's model, `model` is left out with a warning that says to
name one in `delegate_task`, or with `ds9 thread --model`. A sandbox with no
checkout has no project, so `projectId`, `provider` and `model` are left
out, as they are for an agent DS9 doesn't know. If the create
can't tell the environment id, it is left out with a warning. The ids are
only in `--json`. To get both later, for an older sandbox or a lost
output, run `ds9 link <box> --json`.

From a terminal, `ds9 thread` starts a thread in the sandbox (see
`ds9 thread`). It runs the sandbox's own T3 CLI, which needs only the
name, and a provider with a model:

```fish
ds9 exec ds9-hello-world-k3x9q -- t3 thread start --title "Fix the tests" --provider claudeAgent --model claude-opus-5-5 --wait --json /home/agent/workspace "Fix the failing tests"
ds9 exec ds9-codex-k3x9q -- t3 thread start --title "Fix the tests" --provider codex --model gpt-6.2-sol --option reasoningEffort=low --wait --json /home/agent/workspace "Fix the failing tests"
ds9 exec ds9-hello-world-k3x9q -- t3 thread send --wait --json <threadId> "Now push it"
```

Without `--wait` it prints the thread id and returns. Such a thread runs in
full access. A thread on the laptop in auto mode can read it, but can't
settle it. T3's CLI (0.1.13) has no command to settle a thread either:
`t3 thread` only lists, starts, sends to and shows. So a thread started
from a terminal stays, `completed`, until the sandbox is removed. The
laptop's `t3 thread` can't start a thread in a linked
sandbox. See `docs/spikes.md`, "A T3 thread in a linked sandbox, and the
sidebar".

**Why plain HTTP.** An HTTPS link waits about 33 seconds for a Let's
Encrypt certificate on every create, and Let's Encrypt allows 50
certificates a week for the whole tailnet. Inside the tailnet, WireGuard already
encrypts the traffic and proves each peer, so the link skips TLS. That holds
only while the request stays on the tailnet, so every URL DS9 gives out uses
the sandbox's MagicDNS name, never its `100.x` address: off the tailnet that
name doesn't resolve, but the address could reach someone else in clear.
Over http, T3's web page has no notifications, its copy buttons fall back to
⌘C, and guest sharing doesn't work; the desktop app's link is not affected.
`ds9 pair` uses this http link too; `ds9 pair --https` uses HTTPS (see
`ds9 pair <box>`).

**Why a TCP forward, not `--http=80`.** Tailscale 1.104 fetches a
certificate for every web route it serves, plain http ones too (fixed in
1.106.0). A TCP forward is not a web route, so a create fetches no
certificate. A sandbox fetches one only when it first serves HTTPS:
`ds9 pair --https`, or `ds9 serve`. A TCP forward passes bytes through, so T3 gets
no `X-Forwarded-*` or `Tailscale-User-*` headers on the http link; nothing in
DS9 or T3 reads them today. A sandbox made before this change still has a
web route on port 80; when DS9 serves T3 there again, it takes that route off
first.

**T3's port is reachable without Serve.** In the sandbox, `tailscaled` hands
a tailnet connection to the sandbox's address and a port straight to
`127.0.0.1` on that port. So a peer the policy lets reach other ports (an
allow-all rule does) reaches T3 on `<name>.<tailnet>.ts.net:3773`, and any
other server that listens on `127.0.0.1`. The rule in setup.md, ports 80
and 443 only, doesn't let it. T3 still asks for pairing. Moving T3 to `127.0.0.2` would close
this for T3's port, but the T3 CLI in the sandbox then fails: its requests to
`127.0.0.2` go to the egress proxy, since `NO_PROXY` covers only
`127.0.0.1`. So T3 stays on `127.0.0.1`, and the bypass is kept for its
port.

**In the cloud.** `ds9 create --agent claude --cloud --t3 --secret github --repo
<owner/name>` works. The kits are built into a cloud template on this
laptop, the sandbox is made from it, and the create links it to the laptop's
T3 Code as it does for a laptop sandbox. A cloud sandbox made from a
template runs no kit command and has no kit files, so right after it runs,
DS9 writes T3's settings file and starts the T3 server as a service run,
beside the start of `tailscaled` and the workspace steps, before the tailnet
login. Nothing runs yet in a new sandbox, so neither start checks first.
The first build of that kit set
takes about 90 seconds (see "Kits in the cloud"). The kit set is built on the
sandbox's agent's base, `claude` or `codex`, so a Codex sandbox has its own
template. The create attaches `sbx`'s cloud sign-in for the sandbox's agent
when the account has it, or warns that there is none (see "The agent in T3
threads").

**The link.** T3 Code holds it. DS9 keeps no record of it, and finds a
sandbox's link in `t3 environment list --json` by its host,
`<name>.<tailnet>.ts.net`: over http or https, on the default port or 3773.
So `rm`, the sweep and upkeep also find a link made over HTTPS before this
version. The link keeps working across a stop and a start, and across a
move either way (measured, see `docs/spikes.md`). A link expires after 30
days. The hourly sweep renews it when it expires within 7 days, for a
running sandbox. For a sandbox that was stopped past that, start it and run
`ds9 link`.

**A sandbox linked over HTTPS** (made before this version) moves to http
when its link is renewed. `ds9 link`, the sweep's renewal and a move each
serve the http route first if it isn't saved. T3 refuses a second link to
one sandbox at another address ("already linked at another address"), so
`ds9 link` and the sweep's renewal unlink the old https link first, but
only once the http URL answers, and then link over http. The environment
keeps its id. The sweep reports `unlinked the old T3 link of <box> at
https://…`. If the http URL never answers (a policy without port 80), the
renewal fails, and the https link is kept until it expires; each sweep
tries again, and waits 180 seconds for the http URL each time. If the http
link fails after the https one was unlinked, DS9 links the https URL back
once. If that fails too, the error says the sandbox has no T3 link: run
`ds9 link <box>`.

**After a move** the T3 server is started where it is not running, the
arrival waits for T3 at its http URL with the short probe, and each
thread changed in the last day gets a message that names the side it
arrived on:

```
This sandbox just moved to the cloud. Running processes were stopped; restart anything you need (dev servers, watchers) and carry on where you left off.
```

(`to the laptop` on a move back.) A failure there is a warning.

**`ds9 rm`** of a T3 sandbox unlinks it from the laptop's T3 Code, unless a
sandbox of that name is still on the other side. A link that can't be
removed is a warning that names the command to remove it.

### `ds9 link <box>`

```fish
ds9 link ds9-hello-world-k3x9q
ds9 link ds9-hello-world-k3x9q --cloud
```

Links a T3 sandbox to the laptop's T3 Code again. That is also how a link
is renewed: a new link expires 30 days on. It warns when the sandbox's T3
threads have no sign-in for its agent (`"warnings"` in `--json`; see "The
agent in T3 threads"). With `--json` it also gives `projectId`, `provider`
and `model`, as `create --t3 --json` does. The sandbox must be running, and made with `--t3`:

```
Linked ds9-hello-world-k3x9q to T3 as <environmentId>.
```

With `--json`: `{"name":"...","url":"http://...","environmentId":"...","projectId":"..."}`,
and `"replaced":["https://..."]` when it unlinked a link of the sandbox at
another address first (see "A sandbox linked over HTTPS"). The two ids are
what a T3 thread names the sandbox by (see `ds9 create --t3`). `projectId`
is left out when the sandbox has no checkout.
A stopped sandbox is refused with `<box> is stopped. Start it first: ds9
start <box> --local` (or `--cloud`). One without T3 is refused with `<box>
has no T3 server. Make one with ds9 create --agent <its agent> --t3`.

### `ds9 pair <box>`

```fish
ds9 pair ds9-hello-world-k3x9q
ds9 pair ds9-hello-world-k3x9q --device "Work iPad" --https --cloud
```

Makes a pairing link for a phone or another device, so it can open the
sandbox's T3 threads. `--device` is the name the device gets in T3,
`phone` unless given: letters, digits, space, `.`, `_` and `-`, up to 40
characters. It prints three things: the pairing URL, an app link, and a QR
code of the URL. The link works once and expires in 10 minutes.

**The pairing URL is plain http**, `http://<name>.<tailnet>.ts.net/pair#token=…`,
on the route the laptop's link uses (port 80). It needs no certificate, so
it never waits for Let's Encrypt. WireGuard encrypts it on the tailnet. The
laptop asks that URL by the sandbox's address until it answers, then mints
the code. A sandbox linked before http gets the route on 80 first, as
`ds9 link` gives it. The Android T3 app pairs over http (checked 2026-12-03:
use the app's **Scan QR code**; the camera app opens the page in the
browser instead).

**`--https` pairs over HTTPS**, `https://<name>.<tailnet>.ts.net/pair#token=…`.
Use it for an iPhone or iPad until iOS is checked over http: its App
Transport Security may refuse plain http in apps. A create doesn't serve
HTTPS, so the first `ds9 pair --https` of a sandbox serves T3 on 443
(`tailscale serve --bg --https=443 http://127.0.0.1:3773`) and waits up to
180 seconds for that URL to answer, which takes about 33 seconds for the
certificate. The laptop asks by the sandbox's address, as a create does. It
saves the route, so a move serves it again, and later pairs don't wait. Guest sharing
uses the same route. Each sandbox name that serves HTTPS costs one
certificate, and the tailnet gets 50 a week. Past that, Let's Encrypt
refuses until a slot frees (about one every 3 hours 22 minutes), and
`ds9 pair --https` times out after 180 seconds. The sandbox's `tailscaled` log
(`/var/log/ds9-tailscaled.log`, as root) then has a `rateLimited` line with
the time to retry.

**If 443 serves another port** (`ds9 serve <box> <port>`, or a file from
before this version), `ds9 pair --https` refuses rather than take it: `443 on <box>
serves port <port> (ds9 serve), and ds9 pair --https needs it for T3. Give it back
to T3, which stops serving port <port>: ds9 serve <box> 3773`. It refuses
because taking 443 would stop serving that port with no word to anyone.

**Pairing a phone is not quick, so keep it for sandboxes that last.**
Checked on Android 2026-12-03:

- Adding an environment in the T3 app sits behind its settings, several
  taps in, before the **Scan QR code** screen.
- The phone keeps the environment after the sandbox is gone. `ds9 rm`
  unlinks it from the laptop's T3, not from the phone, which shows it as
  disconnected until it is removed by hand in the app (a couple of taps).

So for a sandbox that lives a few hours, reach its threads through the
laptop's T3 while the laptop is on, and don't pair the phone with it. Pair
a phone with a cloud sandbox that has to be reached with the laptop off.

**Give the person the QR.** They scan it with the phone. The app link does
not open the app from a phone. The URL and the app link hold the pairing
token, so do not paste them into a chat, an issue or a file. On a terminal
the QR is drawn in color. With `--json`: `{"url":"...","appLink":"...","qr":"..."}`,
where `qr` is the QR as text.

The sandbox must be running, and made with `--t3`, as for `ds9 link`. It
warns when the sandbox's T3 threads have no sign-in for its agent, as
`ds9 link` does (`"warnings"` in `--json`). `ds9 pair` changes nothing in the server.

### `ds9 thread <box> "<prompt>"`

```fish
ds9 thread ds9-hello-world-k3x9q "Run the tests and report"
ds9 thread ds9-hello-world-k3x9q --cloud --model claude-haiku-5-5 --wait -- "-v is broken"
ds9 thread status ds9-hello-world-k3x9q mcp:2d29…
ds9 thread send ds9-hello-world-k3x9q mcp:2d29… "Now fix it" --wait
```

Starts a T3 thread in a T3 sandbox, from a plain terminal. It runs
`t3 thread start` in the sandbox, in the project of `/home/agent/workspace`,
on the sandbox's agent: T3's `claudeAgent` provider for Claude, `codex` for
Codex. Flags: `--model`, `--effort`, `--title`, and `--wait`. The sandbox's
project has no default model, so DS9 names one: `claude-opus-5-5` for
Claude, and for Codex the first model Codex lists in the sandbox.
`--effort` goes to T3 as `effort=<e>` for Claude and `reasoningEffort=<e>`
for Codex. A sandbox whose agent DS9 can't tell is refused (see `ds9 ls`). A prompt that starts with `-` goes after `--`, and a title that
starts with `-` takes `=`: `--title=-wip`.

Without `--wait` it returns as soon as the thread starts:

```
Started thread mcp:2d29… in ds9-hello-world-k3x9q.
Open it: https://app.t3.codes/threads/<environmentId>/mcp%3A2d29…
Read it: ds9 thread status ds9-hello-world-k3x9q mcp:2d29… --local
```

The link is the one the sandbox's T3 gives the thread. Whether the T3 Code
app opens it was not checked. With `--json`:
`{"thread":"mcp:…","box":"…","where":"local","run":"run:…","agent":"codex","model":"gpt-6.2-sol","link":"https://…"}`.
If the link can't be read, the start still counts, and a warning says so.

With `--wait` it waits for the reply and prints it. `--json` adds `status`,
`reply` and `error`. A run that failed, or one that waits for an answer,
still exits 0: `status` says which (`failed`, `waiting`). Without
`--json` the error goes to stderr. Exit 1 is for DS9's own failures, which print
`{"ok":false,...}` with `--json`.

T3 prints the thread id only when a waited run ends. If the wait is cut
short (an interrupt, a dropped connection), the thread may go on without
anyone having its id. The error says so. To find it:

```fish
ds9 exec ds9-hello-world-k3x9q -- t3 thread list --project /home/agent/workspace --json
```

`ds9 thread send <box> <thread> "<message>"` sends a follow-up. A busy
thread gets it as its next turn. It takes `--wait`.

`ds9 thread status <box> <thread>` prints the status, the link, and the
last reply when the last message is the agent's, and the thread's error on
stderr. With `--json`:
`{"box":"…","where":"…","thread":"…","title":"…","status":"completed","link":"…","reply":"…"}`,
plus `error` when there is one.

A stopped sandbox is refused with `<box> is stopped. Start it first: ds9
start <box>`: an exec would start a laptop sandbox, but not its T3 server.
A sandbox without T3 is refused with `<box> has no T3 server. Make one with
ds9 create --agent <its agent> --t3`. A start or a send warns when the sandbox's T3 threads
have no sign-in for its agent, as `ds9 pair` does (see "The agent in T3 threads"). A sandbox without a checkout has no project, and T3
refuses the start with its own message. A thread started this way runs in
full access. The laptop's T3 server doesn't list it; read it with
`ds9 thread status`, or open its link.

### `ds9 kit build --push`

```fish
ds9 kit build --push --agent claude --kit ./my-kit
ds9 kit build --push --agent codex --t3 --name ds9-t3-base --cpus 4 --memory 8
```

Builds kits into a cloud template on this laptop and prints its id. The
template is built on the agent's kit, so it is for that agent only: a create
for the other agent refuses it. Flags: `--agent claude|codex` (required, as
for `ds9 create`), `--kit` (repeatable, a `./` folder found from the folder you run `ds9` in),
`--tailnet`, `--t3`, `--name` (the build sandbox is `<name>-kit`), `--cpus N`
and `--memory GB`. Give at least one of `--kit`,
`--tailnet` or `--t3`. `--push` is required: a create on the laptop builds
its kits itself. A template carries its size, so each kit set at each size
is its own template.

The build runs `sbx --cloud create` with a 30-minute limit, reads the
template, and removes the build sandbox. It asks the cloud to remove it and
goes on without waiting for it to be gone. So a second build with the same
`--name` right after may fail because `<name>-kit` is still being removed:
wait a few seconds and run it again. If the cloud refuses, the command
warns with the `ds9 rm` command that removes it. A Ctrl-C waits
for the build to end and remove its sandbox, as in `ds9 create` (see "Kits in
the cloud"). It prints the
template, and warnings go to stderr:

```
images/tmpl_01hx...
```

```json
{"template":"images/tmpl_01hx...","kits":["/Users/me/my-kit"],"warnings":[]}
```

`--base images/tmpl_...` then works from any entry, `createCloud` included.
The build always runs, even when the template is already there, and it
refreshes DS9's record of the template (see "Kits in the cloud"). To list or
remove a template: `sbx --cloud template ls`, `sbx --cloud template rm <id>`.

### Kits in the cloud: what to know

A cloud create with `--kit`, `--tailnet`, `--t3` or a clone's kits builds
them into a template first (as `ds9 kit build --push` does) and makes the
sandbox from it.

- The first build of a kit set at a size takes about 75 to 95 seconds.
- DS9 remembers each template on this laptop, in
  `~/.ds9/kit-templates.json` (under `DS9_HOME` when that is set). An entry
  is for one Docker account, the kit folders' contents, the size and the
  platform. A create that finds its kit set there makes no build sandbox,
  which saves about 9 seconds. A changed kit file is a new kit set, and is
  built. `ds9 kit build --push` refreshes the entry.
- If a remembered template is gone from the cloud, the create builds the
  kits again, records the new template, and tries once more.
- A published kit (not a folder on this laptop) is never remembered, so a
  create with one always builds.
- A template is arm64, and so is its sandbox, so `--arch amd64` is refused
  with kits. `--base` is refused with kits too.
- The T3 kit takes the newest T3 (`t3Version: latest`) only when its
  template is first built, and keeps it. Neither `sbx` nor DS9's record
  notices a new T3 release. For a newer T3, remove the template
  (`sbx --cloud template ls`, then `sbx --cloud template rm <id>`), then run
  `ds9 kit build --push --agent <agent> --t3`. A change to a kit file also
  gives a new build. A newer `claude` or `codex` base agent or `sbx` is not
  noticed either: remove the template and run `ds9 kit build --push --agent
  <agent>` for those too.
- `sbx` and the Docker token must be signed in to the same Docker account.
- A kit that declares its agent context as both `agent-context@1` and `@2` is
  refused in the cloud (`agent-context: selected @1 and @2 requests cannot
  compose`). A repo's own kits must declare `@2` only. DS9's own kits do.
- A kit's network rules don't apply in the cloud. A restricted sandbox gets
  its layers' hosts and your `--allow` hosts.
- A kit's startup commands and files don't run there. The layers start
  their own daemons.
- A sandbox made from a template gets no kit's agent context
  (`/home/agent/.claude/kits-agent-context/` is empty). This is a known limit
  of kits in the cloud.
- The sweep leaves kit-set templates alone.
- A Ctrl-C during the build, in `ds9 create`, `ds9 run` or `ds9 kit build
  --push`, waits for the build to end and remove its sandbox, then exits 130
  with `ds9: interrupted before a sandbox was made`. A build sandbox that
  couldn't be removed is named under `Left behind:`. A second Ctrl-C exits at
  once, and the build sandbox (`<name>-kit`) may then be left until its
  30-minute limit removes it.

Errors that name this:

- `the cloud can't build kits, and this entry has no sbx to build them. On a
  laptop with sbx, run ds9 kit build --push --agent <agent> --kit <folder>,
  then pass the template it prints as --base`
- `in the cloud, kits are built on Docker's claude agent, so --base can't be
  given with kits or a layer that brings them` (`codex` for a Codex sandbox)
- `kits are built on this laptop, which makes arm64 templates, so --arch
  amd64 can't be given with kits in the cloud`
- `give kits to build: --kit, --tailnet or --t3`
- `a cloud sandbox named <name>-kit already exists, and a kit build needs that
  name. Remove it or give another --name`. The build never removes a sandbox
  that was there before it started.

## The network

The default is **open**: every internet host over TCP. **Restricted** comes from
`--restricted`, `network: "restricted"`, or `"network": "restricted"` in
`.ds9/sandbox.json`; it reaches only the hosts you list (plus the ones the
agent needs to work).

The usual way to a tight list is to start open, then restrict:

1. Run the work in an open sandbox: `ds9 create --agent claude --name ds9-try`.
2. See what it used: `ds9 net ds9-try`.
3. Save it: `ds9 net save ds9-try` writes `.ds9/sandbox.json` with
   `"network": "restricted"` and the hosts. Commit it.
4. Later creates with `--upload .`, and clones of the repo once the file is
   pushed, read that file and start restricted with those hosts. If a
   restricted sandbox is refused a host it needs, `ds9 net allow` it and
   `ds9 net save` again. Work done in an uploaded sandbox has to be copied
   out, or pushed from a clone, because `ds9 rm` can't back it up.

DS9 never turns a file from inside a sandbox into network rules. A clone's
project file is read from GitHub, not from the sandbox.

**Cloud rules and Docker governance.** From `sbx` 0.55 the cloud network
policy lives in Docker governance. The first cloud command `sbx` runs
moves the account there, and Docker documents no way back. Then:

- A cloud sandbox's own rules are set when it is made. DS9 makes its cloud
  sandboxes through the API with their rules, as before.
- `sbx` refuses every later change to one sandbox's rules. DS9 makes the
  change in the sandbox's own policy in the Docker account instead. The
  cloud puts it in force within 0.5 to 5 minutes, or at once on a restart.
  `ds9 net allow` waits (see `ds9 net`); a move restarts the arrival (see
  `ds9 move`).
- `sbx --cloud policy` without `--sandbox` edits the account's rules. Those
  apply to every cloud sandbox, and to laptop sandboxes too. DS9 never
  changes them.

**The tailnet is closed through Docker's proxy.** On the laptop that proxy
would reach the tailnet as the laptop: every device, on every port. So DS9
adds a deny to every laptop sandbox it makes, open or restricted:
`**.ts.net`, `100.64.0.0/10` and `fd7a:115c:a1e0::/48`. A deny beats any
allow, so `ds9 net allow` can't open these. A move to the laptop adds the
deny again. A sandbox on the tailnet reaches it through its own node (see
`ds9 create --tailnet`).

## The project file

A project says what its sandboxes need in `.ds9/sandbox.json`:

```json
{"kits": ["./.ds9/kit"], "network": "restricted", "allow": ["registry.npmjs.org"]}
```

`kits` is a list of kits: a `./` folder in the project, or a kit reference
(`registry/name:tag`). `network` is `open` (the default) or `restricted`.
`allow` is a list of hosts. Any other key is an error. `--restricted` and
`--kit` add to what the file says, and `--allow` is joined with its `allow`
list. A `--kit ./x` or `../x` is found from the folder you run `ds9` in, and
the file's `./` kits from the folder that holds `.ds9`. A kit named twice, by
`--kit` and the file or by a layer, is built once, where it first appears: the
same folder named both ways is one kit, and two folders with the same
relative name are two.

**An uploaded folder.** `--upload DIR` reads the file from `DIR` or from the
nearest folder above it, up to the top of the checkout (the folder with
`.git`). A `./` kit is found from the folder that holds `.ds9`. Outside a
checkout only `DIR` is looked at.

**A clone.** `--repo owner/name` reads the repo's file at `--ref`, or at the
default branch, with `gh` on the laptop, before the sandbox is made. A repo
with no file gets nothing from it. The file comes from the repo, so DS9 does
not trust it:

- Every kit entry is checked before any is fetched. A `./` entry must stay
  inside the repo, and no part of its path may start with `-`. Anything
  else must look like a kit reference. A bad entry fails the create.
- A `./` kit folder is fetched from that commit with a sparse clone into
  `~/.ds9/cache/kits/<owner>-<name>-<commit>/` (under `DS9_HOME` when that is
  set). A folder that is a symlink, or sits under one, is refused.
- A laptop host in its `allow` list is left out, with a warning that gives
  the `--allow` flag to add it yourself. A laptop host is `localhost` or a
  name under it, `docker.internal` or a name under it (such as
  `host.docker.internal`), a loopback address (`127.0.0.1`, `::1`,
  `0.0.0.0`), or a `*` pattern that would match `localhost` or
  `host.docker.internal` (such as `local*` or `*.internal`). Case, a
  trailing dot and the port don't matter. The same host given with
  `--allow` is kept: your own `--allow` is never left out.
- On the laptop, a repo whose file lists kits gets a warning that names
  them. A kit can add network rules, and its build steps run on the
  laptop's Docker when the sandbox is made, so read a repo's kits before
  you clone it.
- In the cloud its kits are fetched and built like `--kit` (see "Kits in the
  cloud"), with the same warning that names them. Its `network` and `allow`
  apply too.

A restricted clone always gets `github.com:443`, so the clone works.

## Git identity

A new sandbox gets a Git identity, so commits work. The identity comes from, in
order:

1. the `git` option, which only the library takes: `git: { name, email }`
   (the command line has no flag for it);
2. the laptop's `git config --global user.name` and `user.email`.

A sandbox that already has an identity (a clone or an image that sets one)
keeps it: DS9 never replaces one. One command in the sandbox checks for an
identity and sets it only when there is none. If no identity is found
anywhere, `create` still succeeds, with a warning that commits there will
fail. A failure setting it is a warning too, and the sandbox stays.

## Runs

A run is a command that goes on after the call that started it: an agent
run (`ds9 agent`, `box.agent`) or a long process (`ds9 exec --detach`,
`box.start`). Its record is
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

**Service runs.** A layer keeps its daemon going as a run of its own,
labelled `ds9 service: <layer>`: `tailscaled` for the tailnet layer, the T3
server for the T3 layer. It starts one when a sandbox is started or arrives
from a move, and only where the daemon is not already running. This is
needed because a sandbox moved to the laptop runs none of its kits' startup
commands. A new cloud sandbox runs none either, so its create starts both
daemons right after the sandbox runs, without that check: nothing runs yet. `ds9 runs` shows service runs. A move does not list them under
`interrupted`, and the sweep does not count them as a run going. A run's
record travels with a move but its process does not, so a new run of a
service removes the records of its runs that were lost. Its runs that exited
are kept, with their logs, which say why they ended.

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

Starting a long process (`ds9 exec --detach`, `box.start`) renews nothing. But
while it runs, it counts as a run going, so the sweep renews the limit every
time it comes under 2 hours, up to the 24-hour ceiling. A forgotten cloud dev
server therefore keeps the sandbox, and its cost, until you kill the process
or the ceiling is reached. Only a service run (see "Runs") does not count.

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

## Coming from the Python `ds9`

The Python CLI is gone. Its code is kept under the git tag `v1-python`.
This `ds9` does most of what it did, with these left out on purpose:

- `worker.json` and the task fields (`--task-id`, `--task-title`,
  `--board`). DS9 keeps no record of a sandbox beyond its name.
- `--branch`, and the `ds9/<host>` branch a Python create made. `--ref`
  checks out an existing ref. T3 makes its own branch for a thread.
- `--host` to finish a half-made worker. A failed create removes what it
  made. `ds9 link <box>` links again.
- The local capacity limit (`max_local_workers`), and `~/.ds9/config.json`
  as a whole. The T3 CLI's path is `DS9_T3_CLI`, else `~/.t3/bin/t3`.
- The `ds9 ls` columns REPO@BRANCH, TASK and LINKED, and its "Leftovers"
  block. `ds9 link <box>` reports a link. The sweep reports leftovers.
- The clone at `/home/agent/<repo>`. A clone is now at
  `/home/agent/workspace`.
- The `ds9-t3-pair` script in the kit. No code called it.

Some commands changed name: `ds9 install-sweep` is `ds9 sweep install`, and
`ds9 uninstall-sweep` is `ds9 sweep uninstall`. `ds9 create <owner/repo>` is
`ds9 create --t3 --repo <owner/repo>`.

**Workers the Python CLI made.** No command treats them apart. The sweep owns
every name that starts `ds9-`, so an old worker is swept like any other
sandbox: stopped when idle, and removed, after its backup, once it has been
stopped 72 hours. `ds9 rm`, `ds9 move` and the rest work on it by its name.
Nothing reads its `worker.json`.

**The hourly job.** The Python job had the label `com.ds9.sweep`, the same
as this one. `ds9 sweep install` replaces it.

If you installed the job of the TypeScript CLI before it was named `ds9`,
remove that job by hand: `launchctl bootout gui/$(id -u)/com.ds9.sweep-ts`,
then delete `~/Library/LaunchAgents/com.ds9.sweep-ts.plist`. `ds9 sweep
uninstall` only knows the label `com.ds9.sweep`.

## The library

```ts
import { createDs9 } from "ds9";

const ds9 = createDs9({ docker: { username, token } }); // docker is only for the cloud
const box = await ds9.create({
  agent: "claude", // or "codex": required, and the sandbox runs only that one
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

`ds9.run({ agent, where, command, upload, ... })` is create, exec and remove
in one. `ds9.buildKits({ agent, kits, ... })` is `ds9 kit build --push`.
`box.info.agent` is the sandbox's agent; it is absent for a sandbox made
before DS9 recorded one, which runs Claude (`agentOf(box.info)` reads it so).
`ds9` also exports `AGENTS`, `AGENT` (each agent's base, service and cloud
sign-in name), `isAgent` and the `Agent` type.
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
there, because DS9 can't tell without `sbx` whether the account is under
Docker governance. It also has no move, no sweep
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
for await (const m of run.messages()) console.log(m.type); // the agent's JSON lines
const s = await run.wait(); // { run, agent, state, exitCode, sessionId, result, model, isError }

// Later, from any client: the newest agent run, or one by id
const later = await (await ds9.get("ds9-demo")).agentRun(run.id);
console.log(await later.status());
const next = await box.agent({ prompt: "Now open a pull request", token, resume: s.sessionId });
```

`box.agent` runs the sandbox's own agent. It takes `prompt` (required), and
`model`, `effort`, `resume`, `permissionMode` (Claude only: refused for
Codex), `cwd`, `label` and `ttl`. With no `model` the agent picks. `ttl` is
for a cloud sandbox only. A run signs in with `sbx`'s sign-in for the agent
on the sandbox's side. Without one it is refused with `NoSignIn` (a
`Ds9Error`, exported from `ds9`, with the `agent`), whose message says what
to run (see "Agent sign-ins"). A run is refused before anything runs on the grounds `ds9 agent`
names (an empty `effort` or `resume` is not refused here, only by the
command). `run.warnings` holds what went wrong at the start without stopping
it, such as a refused renewal. `run.proc` is the run's long-process handle.

`status()` reads the run's output. For Claude, `sessionId` is the last one a
line gave, `result` and `isError` come from the CLI's `result` line, and
`model` from its first line. For Codex, `sessionId` is the thread id of
`thread.started`, `result` the last `agent_message`, and the run ended with
`turn.completed` or `turn.failed`. `model` is the one it was given, else the
one in Codex's session file. `run.shown(m)` turns a message into the text and
tool lines `ds9 agent` prints. `isError` and `error` appear once the run has ended. With no
`result` line, `error` is the end of stderr. A lost run has
`isError: true` and `error: "the sandbox stopped or moved while this ran"`.
`wait()` waits, then gives the status.

### Moves

```ts
const { box: there, report } = await box.move({ to: "cloud", ttl: "8h" });
for (const r of report.interrupted) {
  if (r.kind === "agent" && r.sessionId !== undefined) await there.agent({ prompt: "Go on", resume: r.sessionId });
}
```

`box.move({ to, ttl, backup })` resolves with the arrival and the report that
`ds9 move --json` prints. The arrival runs the same agent, and each agent
run in `interrupted` names its `agent`. `ttl` is for a move to the cloud only. `backup:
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
const box = await ds9.create({ agent: "claude", where: "local", layers: ["tailnet"] });
await box.start(["node", "server.js"]); // listens on 3000
console.log(await serve(box, 3000)); // https://<name>.<tailnet>.ts.net
await box.remove(); // also deletes its tailnet node
```

`createDs9` has the tailnet layer only when it is given `tailnet`; without it
`layers: ["tailnet"]` fails with `no layer named tailnet`. `credentials` is
called only when a sandbox needs the client, and may resolve to `undefined`
when there is none. `ds9/tailnet` also exports `tailnetLayer`, `TailscaleApi`
and `tailscaleCredentials(env, runner)`, the reader `ds9` uses.
`box.remove()`'s report has `warnings` when a layer had one.

### The T3 layer

```ts
import { createDs9 } from "ds9";
import { link, pair } from "ds9/t3";

const ds9 = createDs9({ tailnet: { credentials }, t3: { cli: `${home}/.t3/bin/t3` } });
const box = await ds9.create({ agent: "claude", where: "local", repo: "octocat/Hello-World", layers: ["t3"] });
```

The T3 server gets no token. On the laptop, the layer warns at a create,
start or move when `sbx` has no sign-in for the sandbox's agent (see "The
agent in T3 threads"). `ds9/t3` exports that check as `laptopSignIn(box, runner)`, which
resolves to warnings and never throws. `ds9.signIns.problem(agent, where,
box)` checks either side for an agent, and `ds9.signIns.status()` is what
`ds9 login status` shows. A layer's `upkeep` gets `warn(text)` in its
options for what it finds and leaves.

`createDs9` has the T3 layer only when it is given `t3`, and `t3` needs
`tailnet`: without it `createDs9` throws `the t3 layer needs tailnet
credentials`. `layers: ["t3"]` brings the tailnet layer with it. `ds9/t3`
also exports `link`, `pair`, `workerUrl`, the `T3` CLI wrapper, `t3Cli(env,
home)`, which finds the CLI as `ds9` does, and the QR encoder (`encode`,
`render`). `pair(deps, box, device, scheme)` pairs over `"http"` unless
`scheme` is `"https"`. It returns `{ url, appLink }`, and these hold the pairing
token, so show the person a QR of `url` and keep both out of logs.

## Checking it against the real services

`npm test` runs the unit tests with fakes. The live tests are listed as
skipped. `npm run test:live` runs them for real: it makes sandboxes named
`ds9-live-<5 characters>` on the laptop and in the cloud (`DS9_LIVE_PREFIX`,
such as `ds9-live-ab-`, replaces `ds9-live-`), takes a while, and
needs `sbx` signed in and the Docker token. The agent tests also need
`sbx`'s sign-in for their agent on their side (`ds9 login claude` or `ds9
login codex`, and `--cloud` for the cloud ones). The tailnet and T3 tests need the Tailscale client and
Tailscale running on the laptop. The T3 tests also need the T3 CLI, with
`t3 environment list --json` working. Without
them those tests are skipped, with the reason. Each live test removes what
it made, and unlinks what it linked.
