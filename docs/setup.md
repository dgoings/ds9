# Setting up DS9

DS9 runs on macOS. You need:

- a Docker account that can use Docker Sandboxes. For cloud sandboxes, the
  account needs Cloud Sandboxes turned on;
- a GitHub account;
- a Claude subscription, a ChatGPT plan with Codex, or both: sandboxes run
  Claude or Codex;
- for `--tailnet` and `--t3`: a Tailscale tailnet where you are an admin, so
  you can edit its policy and make an OAuth client;
- for `--t3`: the T3 Code app.

## Quick start

```sh
brew install docker/tap/sbx
brew install dgoings/tap/ds9
ds9 setup
```

`ds9 setup` checks each thing DS9 needs, in order. When one is missing, it
says what to do in a line or two, asks for a value or waits while you do it,
and checks again. While it waits, press Enter to check again. Ctrl-C stops
setup. It is safe to run again: what is in place is left alone.

It checks:

- macOS and Node 26 or newer;
- which agents you will run in sandboxes: Claude, Codex or both. With both,
  it asks which one you prefer. It records them in `~/.ds9/config.json`
  (see step 11). Run again, it shows them and asks whether to change them;
- `sbx`, the Docker CLI with `buildx`, your Git identity, and `gh`, signed
  in;
- that `sbx` is signed in. Run `sbx login` yourself when it asks. DS9 never
  runs it;
- `sbx`'s network policy for the laptop. `sbx` needs it set once, before any
  sandbox. DS9 opens or restricts each sandbox on top of it. When it isn't
  set, setup asks, then runs `sbx policy init balanced`;
- the GitHub token for sandboxes. Sandboxes push with the `github` secret
  that `sbx` keeps, on the laptop and in the cloud. When one is missing and
  `gh` is signed in, setup asks, then stores the token `gh` holds there. A
  secret that is already there is left alone;
- the Docker username and access token, for cloud sandboxes. It says where
  to make the token, then asks for both and stores them in the keychain;
- `sbx`'s sign-in for each agent you chose, on the laptop and in the cloud.
  When one is missing, setup asks, then runs `ds9 login claude` or
  `ds9 login codex` for it (see step 5). The cloud side waits for the Docker
  token;
- the `ds9-subagents` skill, for each agent you chose. It copies it into
  `~/.claude/skills` for Claude and `~/.agents/skills` for Codex, and writes
  your preferred agent into each copy. A copy it made before is updated. A
  symlink or a copy you changed is left alone, as a note.
  `ds9 setup --replace-skill` puts this install's copy in its place.

It ends with what is in place, what is missing, and the next command to try.

Then, for sandboxes on your tailnet and in T3 Code:

```sh
ds9 setup --tailnet
ds9 setup --t3
```

`--tailnet` checks that `tailscale` is signed in, prints the tailnet policy
to apply, and asks for the Tailscale OAuth client. `--t3` does the same, and
checks that the T3 Code app is installed and answers.

Secrets are read without echo and stored in the keychain. DS9 never prints
them. Replacing a keychain item that is already there asks first. Setup
checks that each item is there, not what is in it, so an empty item counts
as in place.

`ds9 setup --check` only reports, and changes nothing. So does a run with no
terminal to ask in, as from an agent. Until you have chosen your agents, it
checks the sign-in and skill of both, and says to run `ds9 setup` in a
terminal to choose. `--json` prints the report as one line
of JSON. Each of these exits 1 while something is missing, and 0 when
nothing is.

The hourly sweep is yours to turn on: see step 12.

Then try a first run: step 13.

## Reference: each step by hand

The rest of this page is what `ds9 setup` does, step by step, with the
commands to do it yourself. Every snippet is for fish. Each step ends with a
check.

### 1. What the laptop needs installed

- **macOS.** The keychain and the hourly job are macOS only.
- **Node 26 or newer.** The DS9 formula depends on Homebrew's `node`, which
  is new enough. With nvm: `nvm install 26`. From a checkout, `bin/ds9` finds
  an nvm Node 26 by itself when the default Node is older.
- **`sbx`** (Docker Sandboxes) 0.55 or newer: `brew install docker/tap/sbx`,
  or `brew upgrade --cask docker/tap/sbx` for an older one. And the Docker
  CLI with `buildx`. Kits are built on the laptop with a builder named
  `ds9-builder`, which `ds9 create` makes when it is missing.
- **`gh`**, the GitHub CLI: `brew install gh`.
- **`git`**, with your global identity set. A new sandbox gets this identity
  when it has none, so commits work there:

  ```fish
  git config --global user.name "Your Name"
  git config --global user.email you@example.com
  ```

- **Tailscale**, signed in to your tailnet, with the `tailscale` CLI on
  PATH. Only for `--tailnet` and `--t3`.

Check:

```fish
node --version
sbx version
docker buildx version
gh --version
git config --global user.email
tailscale version
```

`node --version` prints `v26` or newer, and `git config` prints an address.

### 2. Install DS9

```fish
brew install dgoings/tap/ds9
```

Or run it from a checkout. Clone it somewhere it can stay, since the hourly
job in step 12 runs from the install that set it up:

```fish
git clone https://github.com/dgoings/ds9.git ~/source/ds9
cd ~/source/ds9
npm install
fish_add_path ~/source/ds9/bin
```

`npm install` fetches the one dependency, `@docker/sandboxes`. `bin/ds9`
follows symlinks to find its checkout, so a link to it from a folder on PATH
works too. An agent thread has the PATH of the app it runs in, which may not
include a folder you added in fish. If a thread can't find `ds9`, give it the
full path.

Check, from any folder:

```fish
ds9
```

It prints the usage, which starts `Usage: ds9 <command> [flags]`, and exits 2.

### 3. Sign in to sbx and GitHub

```fish
sbx login
gh auth login
```

For `gh`, choose GitHub.com and HTTPS. The token needs the `repo` scope, and
`workflow` if agents will push workflow files. `ds9` reads a repo's project
file with `gh`.

Sandboxes on the laptop push with the GitHub token that `sbx` keeps on the
laptop, in its `github` secret. `ds9 setup` stores it from `gh` when it is
missing. By hand:

```fish
gh auth token | sbx secret set github
```

`sbx` needs its network policy for the laptop set once, before any sandbox.
Without it, `sbx create` fails with `global network policy has not been
initialized`. DS9 opens or restricts each sandbox on top of this policy, and
is built and tested with `balanced`. `ds9 setup` sets it when it isn't set.
By hand:

```fish
sbx policy init balanced
```

`sbx policy init --help` explains the three choices. To start over later:
`sbx policy reset`.

Check:

```fish
sbx ls
sbx policy ls
gh auth status
ds9 ls
```

`sbx policy ls` lists `local-policy`. `ds9 ls` prints `No sandboxes.` or a
table.

### 4. The Docker token

Cloud sandboxes need a Docker username and a personal access token. Make a
personal access token that can use Docker Sandboxes, at
<https://app.docker.com/settings/personal-access-tokens>. `ds9 setup` asks
for both. By
hand, store them in the two keychain items DS9 reads, `ds9-docker-username`
and `ds9-docker-pat`:

```fish
security add-generic-password -s ds9-docker-username -a $USER -w <username>
security add-generic-password -s ds9-docker-pat -a $USER -w
```

The second command prompts for the token, so it stays out of your shell
history. To replace a value later, add `-U`. The environment variables
`DS9_DOCKER_USERNAME` and `DS9_DOCKER_TOKEN` take the place of both items
when they are set.

If macOS asks whether `security` may use an item, choose **Always Allow**.
Otherwise the hourly job can wait on a prompt nobody sees. DS9 gives up on
the keychain after 15 seconds.

Check:

```fish
ds9 sweep --dry-run
```

It must not print `the cloud isn't set up`.

### 5. The agent sign-ins

A sandbox runs Claude or Codex. Each signs in with a sign-in `sbx` stores.
This is Docker's own way. Docker's proxy adds it to each request, so the
sandbox never holds it. DS9 uses no token or API key. Sign in once on each
side, for each agent you use:

```fish
ds9 login claude
ds9 login claude --cloud
ds9 login codex
ds9 login codex --cloud
```

`ds9 login claude` opens Claude in a throwaway sandbox. In Claude, type
`/login`, open the link it prints, and paste the code back. Then type
`/exit`.

`ds9 login codex` opens Codex in a throwaway sandbox. `sbx` asks "Sign in to
ChatGPT now?": answer y, open the link it prints in a browser on this Mac,
and sign in. The browser comes back to `localhost:1455`, where `sbx` waits.
When Codex starts, type `/quit`.

`sbx` keeps each sign-in on the Mac, and every laptop sandbox uses it. DS9
removes the throwaway sandbox.

With `--cloud`, the command opens a sign-in in your browser. `sbx` stores it
in the Docker cloud account. DS9 attaches the sandbox's agent's sign-in to
each cloud sandbox it makes. A cloud sandbox made before it was stored has
none: make a new one.

`ds9 setup` asks for the ones you need. Each command says so and stops when
its side already has a sign-in.

An older DS9 may have left a Claude token in the keychain item
`ds9-claude-token`, or a sign-in named `ds9-claude` in the cloud account.
DS9 no longer uses either, and `ds9 setup` notes them. Remove them with:

```fish
security delete-generic-password -s ds9-claude-token
sbx --cloud secret rm ds9-claude
```

Check:

```fish
ds9 login status
```

Under each agent you use, it says `sbx has a ... sign-in` on both lines.

### 6. The GitHub secret in the cloud account

A cloud sandbox pushes with a GitHub secret stored in the Docker cloud
account. `ds9 setup` stores it from `gh` when it is missing. By hand:

```fish
gh auth token | sbx --cloud secret set github
```

A sandbox moved to the cloud takes it by itself. A sandbox made in the cloud
takes it with `ds9 create --agent claude --cloud --secret github`.

**The agent sign-ins in the cloud** are `sbx`'s, made with
`ds9 login claude --cloud` and `ds9 login codex --cloud` (see step 5). An
API key you store with `sbx secret set anthropic` also counts as `sbx`'s
Claude sign-in. For Codex, only the ChatGPT sign-in `ds9 login codex` makes
is supported.

Check:

```fish
sbx --cloud secret ls
```

The list has a secret for `github`.

### 7. The tailnet policy: `tag:sbx`

A sandbox made with `--tailnet` or `--t3` joins your tailnet as a node
tagged `tag:sbx`. In the Tailscale admin console, go to **Access controls**
and edit the policy file. This is the policy DS9 is tested with. It
replaces an allow-all rule; if your policy has other rules you need, keep
them beside these.

```json
{
  "tagOwners": {
    "tag:sbx": ["autogroup:admin"]
  },

  "grants": [
    // Your own devices reach each other on every port.
    {"src": ["autogroup:member"], "dst": ["autogroup:self"], "ip": ["*"]},
    // Your devices reach sandboxes on every port: T3's link and pairing (80),
    // `ds9 pair --https` and `ds9 serve` (443), and dev servers such as :3000.
    {"src": ["autogroup:member"], "dst": ["tag:sbx"], "ip": ["*"]},
    // A sandbox reaches another sandbox only on the ports DS9 serves.
    {"src": ["tag:sbx"], "dst": ["tag:sbx"], "ip": ["tcp:80", "tcp:443"]}
    // No rule lets a sandbox reach your devices.
  ],

  "nodeAttrs": [
    // Stops tailscaled's captive-portal check, which makes a stream of
    // approval requests in the sandbox proxy.
    {"target": ["tag:sbx"], "attr": ["disable-captive-portal-detection"]}
  ],

  "tests": [
    {"src": "tag:sbx", "accept": ["tag:sbx:80", "tag:sbx:443"],
     "deny": ["tag:sbx:3773", "tag:sbx:3000", "tag:sbx:22"]},
    // Use the email you log in to Tailscale with.
    {"src": "you@example.com",
     "accept": ["tag:sbx:80", "tag:sbx:443", "tag:sbx:3000", "tag:sbx:3773"]}
  ]
}
```

Keep the `ssh` part your policy already has. The visual editor shows
`grants` under **General** and `ssh` under **SSH**; the JSON editor shows
them together.

`ds9 setup --tailnet` prints this policy while the OAuth client is still to
make. `tagOwners` has to be in place before step 8, because the OAuth client can
only be given tags that exist.

What this allows and what it doesn't:

- **Your devices reach a sandbox on every port.** A dev server on :3000 is
  at `http://<sandbox>.<tailnet>.ts.net:3000`. T3's own port 3773 is open
  to your devices too, which is fine for your own.
- **A sandbox reaches another sandbox on 80 and 443 only.** That is enough
  for one sandbox to open another's T3 link or a `ds9 serve` URL. Other
  ports stay closed between sandboxes, including the ones a sandbox's
  `tailscaled` hands straight to `127.0.0.1`.
- **A sandbox on the laptop reaches the tailnet only through its own
  node.** Docker's proxy runs on the laptop, so anything sent through it
  would arrive as the laptop and reach every device. DS9 denies the
  tailnet through that proxy for every laptop sandbox: `**.ts.net`,
  `100.64.0.0/10`, `fd7a:115c:a1e0::/48`, and any subnet another device
  routes into the tailnet (read from `tailscale status --json` on the
  laptop). A sandbox on the tailnet goes there through its own node
  instead, which these rules govern:
  `curl --proxy http://127.0.0.1:1055 http://<sandbox>/`.
- **When DS9 adds the deny.** At create, on a move to the laptop (before
  the sandbox starts), on `ds9 start`, and in the hourly sweep. The start
  and the sweep add it to any DS9 laptop sandbox that lacks it, so a
  sandbox made with a DS9 from before 2026-12-03 gets it too. To check one
  by hand: `sbx policy ls` shows a `**.ts.net` deny row for it. A sandbox
  made before then has no node proxy on 1055, so once it has the deny it
  can't reach other sandboxes at all. A restart doesn't add the proxy, and
  neither does a move: both run the kit's old script. Make a new sandbox
  to get it.
- **Subnet routes and exit nodes.** If another device advertises a subnet
  (a home or office network) and the laptop accepts routes, Docker's proxy
  reaches that subnet as the laptop. DS9 denies the routes it sees when it
  makes, moves, starts or sweeps a sandbox. A route added later is denied
  at the next sweep. If `tailscale` isn't on the laptop's `PATH`, only the
  Tailscale ranges are denied. An exit node's default route is left out:
  with the laptop on an exit node, a sandbox's internet traffic leaves
  through that node, as the laptop, as it already does without one.
- **The cloud.** A cloud sandbox's ordinary traffic can't reach the
  tailnet: Docker's cloud network has no route to it and doesn't resolve
  `ts.net` names. Its own node, which the policy governs, is its only way
  in. So DS9 adds no deny to cloud sandboxes.
- **Teammates.** With only your devices on the tailnet, members means you.
  When others join, every member reaches every sandbox. Per-person tags
  would fix that; DS9 doesn't do it yet.

A policy that lets your devices reach `tag:sbx` on 443 only breaks `--t3`.
A `--t3` create waits 180 seconds for T3 at its http URL, fails, and
removes the sandbox.

If approval requests for port 80 still pile up in a sandbox's proxy log,
the node attribute isn't stopping the check. The fallback is a change to
DS9: start `tailscaled` in `kits/tailnet` with
`TS_DISABLE_FEATURE=captiveportal`.

Check: the policy saves in the admin console. Its tests run on save, and a
failing test refuses it.

### 8. The Tailscale OAuth client

DS9 uses an OAuth client to delete a sandbox's old node before it logs in
again, so the node keeps its name; to make a one-use login key for each
login, tagged `tag:sbx` and good for 10 minutes; and to delete the node of a
sandbox that `ds9 rm` removes. The client secret stays on the laptop. A
sandbox only ever sees the one-use key.

1. In the admin console, go to **Settings, OAuth clients** (newer consoles
   call the page **Trust credentials**). Choose **Generate OAuth client**.
2. Give it a description, such as `ds9 laptop`.
3. Grant two scopes. Each asks for tags. Give both `tag:sbx`:
   - **Devices, Core: Write**, to find and delete sandbox nodes;
   - **Keys, Auth Keys: Write**, to make the login keys.
4. Generate it. Copy the **client ID** and the **client secret**. The secret
   is shown once.
5. `ds9 setup --tailnet` asks for both and stores them. By hand, store
   them in the keychain items `ds9-tailscale-oauth-id` and
   `ds9-tailscale-oauth-secret`. Each command prompts for the value:

   ```fish
   security add-generic-password -s ds9-tailscale-oauth-id -a $USER -w
   security add-generic-password -s ds9-tailscale-oauth-secret -a $USER -w
   ```

   Paste the client ID at the first prompt and the secret at the second.
   `DS9_TAILSCALE_OAUTH_ID` and `DS9_TAILSCALE_OAUTH_SECRET` take the place
   of the items when they are set.

Check: make a sandbox on the tailnet, then remove it. The first time, the
kit build takes a few minutes.

```fish
ds9 create --agent claude --tailnet --name ds9-tailnet-check
ds9 rm ds9-tailnet-check --force
```

The create prints the sandbox's name. With no client it fails with a
message that names the keychain items. The removal also deletes the
node from the tailnet.

### 9. T3 Code on the laptop

Install the T3 Code app. Its CLI must be at `~/.t3/bin/t3`, or set
`DS9_T3_CLI` to its path. In the app, turn on **Settings, Labs, Linked
environments**. T3 refuses linked environments unless the setting is on at
both ends. A sandbox's T3 server has it on already: its kit turns it on.
`ds9 setup --t3` checks the CLI and that the app answers. It can't see the
Labs setting.

Check, with the app running:

```fish
~/.t3/bin/t3 environment list --json
```

If you set `DS9_T3_CLI`, run that path in place of `~/.t3/bin/t3`.

It prints a JSON list, empty when nothing is linked yet.

### 10. The `ds9-subagents` skill

The skill teaches an agent thread when and how to use a sandbox. Claude reads
it from `~/.claude/skills`, and Codex from `~/.agents/skills`. `ds9 setup`
copies it from the install into the folder of each agent you chose, as
`ds9-subagents`, and updates those copies when DS9 has a newer one.

Each copy names your preferred agent, in a line setup writes. The skill tells
the agent to pass that one to `--agent` unless you name another. DS9's
commands never fall back to it: each one that makes a sandbox needs
`--agent`. Run `ds9 setup` again to change it.

From a checkout, you can link it instead, so it follows the checkout:

```fish
mkdir -p ~/.claude/skills
ln -s ~/source/ds9/skills/ds9-subagents ~/.claude/skills/ds9-subagents
```

For Codex, link it into `~/.agents/skills` the same way. `ds9 setup` leaves a
link like this alone, and notes it. A link has no line with your preferred
agent, so the skill reads it from `~/.ds9/config.json`. To use the install's
copy in its place, run `ds9 setup --replace-skill`.

Check: `ls ~/.claude/skills/ds9-subagents/SKILL.md` (or
`~/.agents/skills/ds9-subagents/SKILL.md` for Codex) finds the file. New
threads see the skill. A thread that is already open may need a restart.

### 11. Settings

`ds9 setup` records your agents in `~/.ds9/config.json` (in `DS9_HOME` when
it is set): `agents`, the ones you use, and `preferredAgent`. Change them by
running `ds9 setup` again. When a command that makes a sandbox is given no
`--agent`, its error names your preferred agent; it never uses it in its
place.

These environment variables change what DS9 does, and every one is optional:

| Variable | What it does |
|---|---|
| `DS9_HOME` | The folder for `config.json`, the sweep's lock and the kit cache, `~/.ds9` unless set. |
| `DS9_T3_CLI` | The T3 CLI, `~/.t3/bin/t3` unless set. |
| `DS9_CLAUDE_MODEL` | The model for `ds9 agent` in a Claude sandbox when `--model` isn't given. |
| `DS9_CODEX_MODEL` | The model for `ds9 agent` in a Codex sandbox when `--model` isn't given. |
| `DS9_DOCKER_USERNAME`, `DS9_DOCKER_TOKEN` | Used in place of the Docker keychain items. |
| `DS9_TAILSCALE_OAUTH_ID`, `DS9_TAILSCALE_OAUTH_SECRET` | Used in place of the Tailscale keychain items. |

Check: `env | grep '^DS9_'` shows only the ones you meant to set.

### 12. The hourly sweep

This step is for the person who owns the laptop. An agent never runs
`ds9 sweep install`.

The sweep stops idle laptop sandboxes, removes finished ones after a
backup, renews a cloud sandbox's time limit while a run is going, and renews
T3 links before they expire. The rules are in [usage.md](usage.md), under
`ds9 sweep`. It acts on every sandbox whose name starts `ds9-`.

Preview first. This prints the job file and the commands, and changes
nothing:

```fish
ds9 sweep install --dry-run
```

Then install it:

```fish
ds9 sweep install
```

It writes `~/Library/LaunchAgents/com.ds9.sweep.plist` and loads the job,
label `com.ds9.sweep`. The job runs `ds9 sweep` from the install that set it
up, every hour, with the `PATH` of the shell that installed it and
`DS9_HOME` when it is set. It reads the Docker token from the keychain. The
log is `~/.ds9/log/sweep.log`. Run `ds9 sweep install` again after you move
a checkout or install a new `sbx` or Node.

To see what the sweep would do now, and to remove the job:

```fish
ds9 sweep --dry-run
ds9 sweep uninstall
```

Check:

```fish
launchctl print gui/(id -u)/com.ds9.sweep
```

It prints the job, with `sweep` under its arguments.

### 13. A first run

Use `--agent codex` in place of `--agent claude` if you run Codex. A command
in a throwaway sandbox:

```fish
ds9 run --agent claude -- uname -a
```

A T3 sandbox with an agent in it. Use a repo of your own in place of
`<owner/name>`:

```fish
ds9 create --agent claude --t3 --repo <owner/name>
ds9 agent <box> "List the files in this repo and say what it does"
ds9 pair <box>
ds9 rm <box>
```

`create` takes a few minutes the first time, while the kits build. It
prints the sandbox's name, which is `<box>` in the commands after it, and its
T3 address. The sandbox shows up in the T3 Code app. `agent` prints the
agent's answer. `pair` prints a QR: scan it with the T3 app's **Scan QR code** to
open the sandbox's threads on your phone. It pairs over plain http; on an
iPhone or iPad, use `ds9 pair <box> --https`. `rm` backs up the work,
unlinks it from T3 and removes it.

Check: `ds9 ls` no longer lists the sandbox.

To make the same sandbox in the cloud, use this create in place of the first:

```fish
ds9 create --agent claude --cloud --t3 --secret github --repo <owner/name>
```

The first build of the kit set takes about 90 seconds. A repeat takes about
12. Add `--cloud` to the other commands.

## If something fails

- **Start with `ds9 setup --check`.** It says what is missing and the
  command that fixes it.
- **A create fails partway.** It removes what it made. The error says what
  failed, and `Left behind:` names anything it could not remove.
- **A keychain item is missing.** The Tailscale errors name the item. With no Docker items, `--cloud` fails with `the cloud isn't set up`.
- **A move, a sweep or a T3 link fails.** See [usage.md](usage.md), under
  the command.
