# Using the TypeScript ds9

This is the TypeScript library and command line. It makes Docker sandboxes
on the laptop (through the `sbx` CLI) and in Docker's cloud (through the
`@docker/sandboxes` SDK). Until the Python code is removed, the command is
`bin/ds9t`; this page writes it as `ds9`. Snippets are for fish.

A sandbox is named `ds9-<something>`. DS9 keeps no database: the sandboxes
themselves are the record, and the only file it ever writes on the laptop is
`.ds9/sandbox.json`, on `ds9 net save`. It never mounts a laptop folder into a
sandbox; `--upload` copies one in.

## What works in this version

- Create, run, exec, list, stop, start and remove, on the laptop and in the
  cloud, with open or restricted networks.
- Upload a folder (the files Git would list), or clone `owner/name` from
  GitHub.
- See the hosts a sandbox reached or was refused, allow more, and save the
  hosts a sandbox used into the project's `.ds9/sandbox.json`.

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

## Commands

Every command takes `--json`, which prints exactly one line of JSON on stdout.
That holds for a failure too: `{"ok":false,"error":{...}}` with the step and
the message. A usage error (an unknown command, a bad or missing flag value)
exits 2 with the usage on stderr, and with `--json` also prints that line,
with step `usage`. Warnings go to stderr. There is no progress output: `ds9 run` and `ds9 exec`
print nothing until the command ends. `--cloud` picks the cloud for commands
that name an existing sandbox; without it DS9 looks on the laptop first, then
in the cloud. `create` and `run` are on the laptop unless you give `--cloud`.

### `ds9 create`

```fish
ds9 create --name ds9-demo
ds9 create --cloud --ttl 4h --restricted --allow example.com --repo octocat/Hello-World
ds9 create --upload ./my-project --json
```

Flags: `--cloud`, `--name`, `--base` (default `claude`), `--kit`, `--repo`,
`--ref`, `--upload DIR`, `--cpus`, `--memory GB`, `--ttl`,
`--on-timeout stop|delete`, `--secret`, `--restricted`, `--allow HOST`,
`--arch arm64|amd64`. Without `--name` the name is `ds9-<repo or folder>-<5
letters or digits>`. A cloud sandbox always has a time limit: `8h` unless you
say, and `stop` when it runs out. `--repo` and `--upload` are exclusive, and
`--ref` needs `--repo`. A failed create removes the sandbox it made, and so
does Ctrl-C (see "Ctrl-C" under `ds9 run`).

`--upload DIR` reads the project file, `.ds9/sandbox.json`, from `DIR` or from
the nearest folder above it, up to the top of the checkout (the folder with
`.git`). A `./` kit in it is found from the folder that holds `.ds9`. Outside a
checkout only `DIR` is looked at.

`--secret NAME` attaches a secret already stored in the Docker account, by its
name; DS9 never sees its value. A secret can only be attached at create. In the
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
removes it (`ds9 rm <name> --force`); so does the line when the removal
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

`start` on a laptop sandbox first checks that it wasn't moved to the cloud.

### `ds9 rm <box>`

```fish
ds9 rm ds9-demo
ds9 rm ds9-demo --force
```

Removes the sandbox after a backup (below). `--force` skips the backup.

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

## Beside the Python `ds9`

Use the Python `ds9` for the workers it made. Its `rm` also frees the tailnet
node, unlinks the T3 environment and removes the move template, which
`ds9t rm` doesn't.

The Python `ds9 sweep` acts on any sandbox named
`ds9-<name>-<4 letters or digits>`. Names `ds9t` generates end in five, so the
sweep leaves them alone, but a name you choose with that shape (`ds9-demo-test`,
say) is not left alone: run `ds9 sweep --dry-run` first. Running `ds9t`
sandboxes count against the Python CLI's local capacity.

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
there, because the allow rule would need `sbx`.

## Checking it against the real services

`npm test` runs the unit tests with fakes; the eight live tests are listed as
skipped. `npm run test:live` runs them for real: it makes sandboxes named
`ds9-live-<4 random>` on the laptop and in the cloud, takes a few minutes, and
needs `sbx` signed in and the Docker token.
