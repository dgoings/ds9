# Setting up a ds9 hub

A hub is the machine that runs your orchestrator threads. This sets one up
from nothing. Every snippet is for fish. Do the steps in order; each ends with
a check.

Setup needs a Tailscale admin account (to edit the tailnet policy and make an
OAuth client) and a Docker account that can use Docker Sandboxes.

## 1. What the hub needs installed

- macOS, with the **T3 Code** app. Its CLI must be at `~/.t3/bin/t3`. The app
  has to be running when you create or link a worker, because that is the T3
  the workers link to.
- **`sbx`** (Docker Sandboxes) and the Docker CLI with `buildx`.
- **`gh`**, the GitHub CLI.
- **Tailscale**, signed in to your tailnet, with the `tailscale` CLI on PATH.
- **`git`**, with your global identity set. Cloud workers have none, so ds9
  copies yours into them:

  ```fish
  git config --global user.name
  git config --global user.email
  ```

- **`python3` 3.9 or newer** on PATH. ds9 uses only the standard library. (The
  hourly job in step 11 uses `/usr/bin/python3`, which is 3.9.6.)

Check:

```fish
sbx version
docker buildx version
gh --version
tailscale version
~/.t3/bin/t3 --version
python3 --version
```

## 2. Get the repo and put `bin/ds9` on PATH

Clone ds9 somewhere it can stay. The hourly job in step 11 runs from this
checkout, so don't move it afterwards.

```fish
git clone https://github.com/dgoings/ds9.git ~/source/ds9
```

Put `bin/ds9` on PATH. Either add the folder:

```fish
fish_add_path ~/source/ds9/bin
```

or link it into a folder that is already on PATH:

```fish
mkdir -p ~/.local/bin
ln -s ~/source/ds9/bin/ds9 ~/.local/bin/ds9
fish_add_path ~/.local/bin
```

`bin/ds9` follows symlinks to find its repo, so both work.

An orchestrator thread has the PATH of the T3 app, which may not include a
folder you added in fish. If a thread can't find `ds9`, give it the full path:
`~/source/ds9/bin/ds9`.

Check, from any folder:

```fish
ds9 --help
```

It prints the list of commands. (`ds9 ls` needs the later steps; step 12
runs it.)

## 3. Sign in to sbx and GitHub

```fish
sbx login
gh auth login
```

For `gh`, choose GitHub.com and HTTPS. The token needs the `repo` scope, and
`workflow` if workers will push workflow files.

Check:

```fish
sbx ls
gh auth status
```

## 4. Secrets for the sandboxes

Workers never hold your tokens. sbx keeps them and its proxy adds them to
requests. The local and cloud stores are separate, so set both. Each command
reads the value from a pipe or a prompt, never from the command line.

Local:

```fish
gh auth token | sbx secret set github
sbx secret set anthropic --oauth
sbx secret ls
```

Cloud:

```fish
gh auth token | sbx --cloud secret set github
sbx --cloud secret set anthropic --oauth
sbx --cloud secret ls
```

`--oauth` opens a browser sign-in. Both lists should show `github` and
`anthropic`.

Cloud sandboxes also start with a deny-all network policy. Give the account
the `balanced` default, which is deny-all plus Docker's standard allow list.
The kits add their own rules for GitHub, Tailscale and Let's Encrypt, and
those apply in cloud too:

```fish
sbx --cloud policy init balanced
sbx --cloud policy ls
```

Check: `sbx --cloud policy ls` shows `Default: deny-all` followed by allow
rules, such as `api.anthropic.com:443` (the agent needs it).

## 5. Tailnet policy: `tag:sbx`

Workers join your tailnet as nodes tagged `tag:sbx`. In the admin console, go
to **Access controls** and edit the policy file. Add these three parts to what
is already there. Don't replace your existing rules: a policy with only the
rule below would cut your other devices off from each other. If your policy
uses `grants` instead of `acls`, add the same rule as a grant
(`{"src": ["autogroup:member"], "dst": ["tag:sbx"], "ip": ["443"]}`).

```json
{
  "tagOwners": {
    "tag:sbx": ["autogroup:admin"]
  },

  "acls": [
    // Your own devices open workers over HTTPS.
    {"action": "accept", "src": ["autogroup:member"], "dst": ["tag:sbx:443"]}
  ],

  "nodeAttrs": [
    // Stops tailscaled's captive-portal check, which makes a stream of
    // approval requests in the sandbox proxy.
    {"target": ["tag:sbx"], "attr": ["disable-captive-portal-detection"]}
  ]
}
```

`tagOwners` has to be in place before step 6, because the OAuth client can
only be given tags that exist.

If your policy already has an allow-all rule, such as
`{"action": "accept", "src": ["*"], "dst": ["*:*"]}`, workers can reach each
other and every other node on any port. That is the "workers can reach each
other" limit in the README. Narrowing it is up to you: DS9 doesn't ship or
test a restricted policy yet. If you narrow it, keep one thing: your devices,
the hub included, must reach `tag:sbx` on 443.

Check: the policy saves in the admin console without errors.

## 6. The Tailscale OAuth client

ds9 uses an OAuth client to:

- **delete a sandbox's old node** before a moved or re-created copy logs in,
  so the copy gets the same name and paired devices keep working. Logging out
  doesn't remove a tagged node, and a node that still exists makes the new
  login come up as `<host>-1`;
- **mint a single-use login key** for each sandbox login: pre-approved, tagged
  `tag:sbx`, expiring in 10 minutes. ds9 pipes it to `ds9-tailscale-login` in
  the sandbox;
- **remove the nodes** of sandboxes that `rm` and `sweep` delete.

The client secret stays in your keychain and never enters a sandbox. A
sandbox only ever sees the one-time key, which is useless after the login.

1. In the admin console, go to **Settings → OAuth clients** (newer consoles
   call the page **Trust credentials**). Choose **Generate OAuth client**.
2. Give it a description, such as `ds9 hub`.
3. Grant two scopes. Each asks for tags; give both `tag:sbx`:
   - **Devices → Core: Write**, to find and delete sandbox nodes;
   - **Keys → Auth Keys: Write**, to mint the login keys.
4. Generate it. Copy the **client ID** and **client secret**. The secret is
   shown once.
5. Store both in the login keychain. Each command prompts for the value, so it
   stays out of your shell history and `ps`:

   ```fish
   security add-generic-password -s ds9-tailscale-oauth-id -a $USER -w
   security add-generic-password -s ds9-tailscale-oauth-secret -a $USER -w
   ```

   Paste the client ID at the first prompt and the secret at the second. To
   replace a value later, add `-U`.

Check that both are stored, without printing them:

```fish
for item in ds9-tailscale-oauth-id ds9-tailscale-oauth-secret
    security find-generic-password -s $item >/dev/null; and echo "$item stored"
end
```

Then check they work. This gets a token, lists your `tag:sbx` nodes, and mints
one real login key without printing it. The key is single use and expires
unused in 10 minutes.

```fish
env PYTHONPATH=$HOME/source/ds9 python3 -c '
from ds9.run import Runner
from ds9.tailscale_api import TailscaleAPI
api = TailscaleAPI.from_keychain(Runner())
print("nodes:", [n["hostname"] for n in api.list_sbx_nodes()])
api.mint_login_key()
print("minted a login key")
'
```

If macOS asks whether `security` may use the keychain items, choose
**Always Allow**. Otherwise the hourly job in step 11 can wait on a prompt
nobody sees; ds9 gives up on the keychain after 15 seconds.

If you made a reusable auth key for an earlier version of ds9 (keychain item
`ds9-tailscale-authkey`), nothing uses it now. Delete the key in the admin
console under **Settings → Keys**, and then the item:

```fish
security delete-generic-password -s ds9-tailscale-authkey
```

## 7. T3 on the hub

In the T3 app, turn on **Settings → Labs → Linked environments**. T3 refuses
linked-environment work unless it is on at both ends. The workers' T3 servers
have it on already (the tailnet kit seeds it).

Check, with the app running:

```fish
~/.t3/bin/t3 environment list --json
```

It prints a JSON list (empty if nothing is linked yet).

## 8. The builder

Local kit folders are built on this machine and need a `docker-container`
builder named `ds9-builder`. `ds9 create` makes it if it's missing, so this
step is optional. To make it now:

```fish
docker buildx create --name ds9-builder --driver docker-container
```

Check:

```fish
docker buildx ls
```

The list has a `ds9-builder` row.

## 9. Settings: `~/.ds9/config.json`

Optional. Without the file, every setting has a default. If the file exists it
must be a JSON object, and an unknown key is an error. Example:

```fish
mkdir -p ~/.ds9
test -e ~/.ds9/config.json; or echo '{"cloud_ttl": "8h", "max_local_workers": 3}' > ~/.ds9/config.json
```

That writes the file only if it doesn't exist; edit an existing one instead.

| Key | Default | Meaning |
|---|---|---|
| `t3_cli` | `~/.t3/bin/t3` | The T3 CLI. `DS9_T3_CLI` overrides it. |
| `claude_image` | `docker.io/docker/sbx-kit-claude:latest` | The sandbox's base image. `DS9_CLAUDE_IMAGE` overrides it. Keep it a v3 workload. |
| `owner_login` | your tailnet login | Recorded as the worker's owner. Unset means ds9 asks `tailscale`. |
| `default_model` | `claude-sonnet-5-5` | Reserved. No command reads it yet. |
| `cloud_ttl` | `8h` | How long a cloud worker lives before it stops (also used by `ds9 move`). At most `24h`. |
| `max_local_workers` | `3` | `ds9 create --local` refuses when this many ds9 workers are running. |
| `idle_stop_hours` | `4` | `sweep` stops a running local worker with no turn for this long. |
| `stopped_max_age_hours` | `72` | `sweep` removes a worker stopped this long. |
| `cloud_max_age_hours` | `24` | `sweep` removes a stopped cloud worker this old. |

`DS9_HOME` moves the whole `~/.ds9` folder.

## 10. Install the `ds9-subagents` skill

The skill teaches an orchestrator thread to create, use, move and clean up
workers. Link it into Claude's skills folder:

```fish
mkdir -p ~/.claude/skills
ln -s ~/source/ds9/skills/ds9-subagents ~/.claude/skills/ds9-subagents
```

Check: `ls ~/.claude/skills/ds9-subagents/SKILL.md` finds the file. New threads
see the skill; an already-open thread may need restarting.

## 11. Install the hourly sweep

This is the last step. Run it from the checkout that should stay where it is:
the job's `PYTHONPATH` is that checkout, so moving or deleting the folder
breaks the job.

Preview first. This prints the job file and the commands, and changes nothing:

```fish
ds9 install-sweep --dry-run
```

Then install it:

```fish
ds9 install-sweep
```

It writes `~/Library/LaunchAgents/com.ds9.sweep.plist` and loads it. The job
runs `ds9 sweep` every hour, using `/usr/bin/python3`, with the `PATH` of the
shell that installed it (so `sbx`, `tailscale` and `gh` are found) and any of
`DS9_HOME`, `DS9_T3_CLI` and `DS9_CLAUDE_IMAGE` that were set. The log is
`~/.ds9/log/sweep.log`. Run `ds9 install-sweep` again after you move the
checkout, change one of those variables, or install a new `sbx`.

What sweep does, with the default thresholds from step 9:

- **stops** a running local worker whose thread has had no turn for 4 hours
  (`idle_stop_hours`). Stopping keeps the disk;
- **renews** a worker's T3 link when it expires within 7 days;
- **removes** a worker that has been stopped for 72 hours
  (`stopped_max_age_hours`), and a stopped cloud worker created 24 hours ago
  or more (`cloud_max_age_hours`);
- **removes** leftovers of moves: stopped local sources of a worker that is
  now live in cloud, and unused `moved-*` cloud templates;
- **never** removes a running worker.

Before each removal it backs the worker up (pushes its branches), and skips
the worker with a warning if that fails. It only touches workers ds9 named
(`ds9-<repo>-<4 letters or digits>`), never a sandbox you made by hand. To see
what it would do now:

```fish
ds9 sweep --dry-run
```

To remove the job:

```fish
ds9 uninstall-sweep
```

(`ds9 uninstall-sweep --dry-run` shows the commands first.)

Check: `launchctl print gui/(id -u)/com.ds9.sweep` prints the job.

## 12. Optional: a first run

```fish
ds9 create <owner/repo> --json
ds9 ls
ds9 rm <host>
```

A local create takes about a minute once the kits are cached, and longer the
first time (a cloud one, `--cloud`, about three minutes). It prints one line
of JSON with `host`, `url`, `environmentId` and `projectId`. `rm` backs the
worker up and removes it. The orchestrator flow is in [usage.md](usage.md).

## If something fails

- **`ds9 create` stops partway.** The error names the worker. Run the same
  command with `--host <host>` to finish it, or `ds9 rm <host>` to remove it.
- **A keychain error** names the missing item and the command to add it.
- **Why a worker won't come up:** the logs inside it are listed in
  [usage.md](usage.md), "When something goes wrong".
