# Cloud sandbox test (plan step 2, cloud half)

The goal is to repeat the local Tailscale test (`docs/tailscale-test.md`, which
passed) with the sandbox in Docker's cloud: reach its T3 server from desktop
and phone over the tailnet, then delegate a task to it. If this works,
Tailscale replaces SSH entirely.

Commands are for fish. Run them in your own terminal. Cloud sandboxes are
billed while running; the create below caps it at 2 hours.

## How cloud differs from the local test

| | Local | Cloud |
|---|---|---|
| Commands | `sbx …` | `sbx --cloud …` (every command, including `exec`) |
| Repo | your checkout is mounted | no host mount; T3 clones it when you add the project (step 6) |
| Secrets | `sbx secret ls` shows github + anthropic | separate store, currently empty (step 1) |
| Network | host policy + kit policies | separate cloud policy, default **deny-all** (step 1) |
| Lifetime | runs until stopped | runs until `--ttl`, then stops |
| `exec` flags | `-u` works | `-u`/`--user` is rejected; use `sudo` inside |

## 1. One-time cloud setup

Secrets. The cloud store doesn't share your local secrets:

```fish
gh auth token | sbx --cloud secret set github
sbx --cloud secret set anthropic --oauth      # opens a browser sign-in
sbx --cloud secret ls                          # expect github and anthropic
```

Network. Cloud policy defaults to deny-all. Switch the account default to
`balanced` (deny-all plus Docker's standard allow list):

```fish
sbx --cloud policy init balanced
```

The create command below also allows the Tailscale and Let's Encrypt hosts
explicitly, in case the kits' own network policies aren't applied in cloud.

## 2. Auth key

Nothing to do here if you still have your reusable key (tagged `tag:sbx`,
pre-approved, not ephemeral). Just have it ready: it's used once, in
**step 4**, to log the sandbox into the tailnet. It isn't part of the create
command or the kits.

If you don't have one: Settings → Keys → **Generate auth key**, with those
same settings.

## 3. Create the sandbox

```fish
cd ~/source/ds9
set -gx BUILDX_BUILDER ds9-builder
sbx --cloud create --name ds9-cloud \
  --cpus 4 --memory 8g --ttl 2h --on-timeout stop \
  --allow-network 'tailscale.com,*.tailscale.com,acme-v02.api.letsencrypt.org,downloads.claude.ai' \
  docker.io/docker/sbx-kit-claude:latest \
  --kit ./kits/harness --kit ./kits/tailnet
```

- Use the v3 claude image reference, not the `claude` shortcut (that one is
  v2 and drops the kits' files). `:latest` gives the newest Claude Code at
  create time, and the CLI keeps itself updated after that through
  `downloads.claude.ai`, which is why that host is in `--allow-network`.
- `--ttl 2h --on-timeout stop` stops the sandbox after 2 hours instead of
  deleting it. Extend with `sbx --cloud ttl ds9-cloud …`.
- Expect a note that `long-running` was skipped. Cloud can't provide it, and
  the kit marks it optional.

Check it exists and the tools are there:

```fish
sbx --cloud ls
sbx --cloud exec ds9-cloud -- bash -lc 'command -v t3 workbook tailscale; t3 --version'
```

## 4. Log the sandbox into the tailnet (this is where the auth key goes)

First confirm tailscaled is running and waiting:

```fish
sbx --cloud exec ds9-cloud -- tailscale status          # expect "Logged out."
```

Then send the key to `ds9-tailscale-login` inside the sandbox. It reads the
key from **stdin**, so pipe it in. Don't put it on the command line; it would
end up in shell history and process lists. Pick one:

```fish
# Key copied to the clipboard:
pbpaste | sbx --cloud exec -i ds9-cloud ds9-tailscale-login ds9-cloud

# Key stored in 1Password (replace the path with your item's):
op read 'op://<vault>/<item>/credential' | sbx --cloud exec -i ds9-cloud ds9-tailscale-login ds9-cloud
```

- `-i` is required. Without it, stdin isn't passed through and the helper
  exits with its usage message.
- The trailing `ds9-cloud` is the name the node gets on the tailnet, so its
  address becomes `ds9-cloud.tailxxxxxx.ts.net`.
- On success it prints the node's tailnet IP and name. The key is only
  needed this once: the node's login is kept on a volume and survives
  restarts.

Within about 5 seconds the T3 server starts and Tailscale Serve publishes it:

```fish
sbx --cloud exec ds9-cloud -- tailscale serve status    # expect https://ds9-cloud.tailxxxxxx.ts.net
```

## 5. Check HTTPS, then pair

From the laptop (allow a few seconds for the first certificate fetch):

```fish
curl -sS -o /dev/null -w '%{http_code}\n' https://ds9-cloud.tailxxxxxx.ts.net/   # expect 200
sbx --cloud exec ds9-cloud -- ds9-t3-pair laptop
sbx --cloud exec ds9-cloud -- ds9-t3-pair phone
```

Link the desktop (Settings → Labs → Linked environments) and the phone the
same way as for `ds9-tail`.

## 6. Add the project and delegate

Let T3 clone the repo; don't clone it yourself first. In the new
environment, open Add project and pick **GitHub repository**, then enter
`dgoings/workbook`. T3 sets up the project as part of the clone, so a repo
cloned by hand beforehand ends up half-registered.

Check the sandbox has your Git identity. Workbook records every change as a
commit and refuses to run without one:

```fish
sbx --cloud exec ds9-cloud -- git config --global user.email   # expect your email
```

Then delegate a small Workbook task from a laptop thread, as you did for
`ds9-tail`, and check that it claims the task, pushes a branch, and updates
Workbook. In the thread's model picker, confirm the current models (Claude
Opus 5.5 and so on) are offered; older CLIs only list the previous generation.

## What to look for

**Pass:** all of steps 3–6 work. Tailscale can then replace SSH, and the next
step is the provision script.

**Untested in cloud, so these are the likely failure points:**

- **Step 3: the create rejects the local kit folders**, or the kits' files
  are missing afterwards (`command -v t3 workbook` prints nothing). That
  means the kits must be published to Docker Hub first; tell me and I'll
  set that up.
- **Step 4: `tailscale status` errors with a socket error.** That means the
  kits' startup steps didn't run in cloud. Save the output of
  `sbx --cloud exec ds9-cloud -- sudo cat /var/log/sbx-kit-startup.log`.
- **Step 4: the login hangs or times out.** That's an egress block. Check
  `sbx --cloud policy ls` and the tailscaled log
  (`sbx --cloud exec ds9-cloud -- sudo tail -30 /var/log/ds9-tailscaled.log`).
- **Step 4: `sudo` fails.** The cloud image may not give the agent user
  sudo. Save the error.
- **Step 5: HTTPS fails while `tailscale ping ds9-cloud` works.** The
  Let's Encrypt fetch is blocked; look for `acme` in the tailscaled log.

- **Step 6: no Git identity.** The cloud runtime may not supply one for
  `git-identity@1` (the kit marks it optional, so the create still
  succeeds). Workaround inside the sandbox:
  `git config --global user.name 'Dylan Goings'` and
  `git config --global user.email <user>@<domain>`. Tell me if you hit
  this; the provision script can set it.

**Restart check (optional):** `sbx --cloud stop ds9-cloud`, then any
`sbx --cloud exec ds9-cloud -- tailscale status` (exec starts it again). It
should come back logged in without the key, which shows the state volume
works in cloud.

## Cleanup

```fish
sbx --cloud rm ds9-cloud
```

Then remove the `ds9-cloud` node in the Tailscale admin console.
