# Using ds9

This assumes the hub is set up ([setup.md](setup.md)). Snippets are for fish.

A **worker** is a Docker sandbox for one repo. It is on your tailnet as
`https://<host>.<tailnet>.ts.net`, runs its own T3 server, and is linked to the
hub's T3. `<host>` is the name ds9 gives it, like `ds9-myrepo-k3x9`. Every
command takes the host.

## From an orchestrator thread

Open a thread on the hub (from the desktop app, or from your phone) and ask for
sandboxes in plain words. The `ds9-subagents` skill does the rest. For example:

> Take the next three tasks from the board and work each in its own sandbox.

> Run this review in a cloud sandbox so it keeps going while my laptop sleeps.

> I'm leaving. Move the running workers to cloud.

> Remove the finished workers.

For each worker the orchestrator:

1. runs `ds9 create <owner/repo> --json` (add `--cloud` for cloud). That makes
   the sandbox, logs it into the tailnet, links it to the hub's T3, clones the
   repo and registers it as a T3 project. It takes about a minute locally and
   about three in cloud;
2. calls `delegate_task` with the `environmentId` and `projectId` from that
   JSON, with the task written as for any subagent;
3. follows the result through T3's task notifications, then reads the worker's
   thread to confirm the task is really finished;
4. afterwards removes the worker (`ds9 rm`), keeps it for follow-ups, or moves
   it to cloud.

DS9 doesn't define the workflow. The orchestrator follows your instructions or
the project's skills, and calls the board "the board". Workbook is one board
that works.

A local create refuses when three ds9 workers are already running
(`max_local_workers`). The orchestrator tells you, and you choose `--cloud`, or
stop a worker. It doesn't remove anything to make room.

### Stopped or moved mid-task

When a worker is stopped or moved, the hub's delegation status stays
"running", because T3 can't see it. The orchestrator reads the worker's thread
and `ds9 ls` instead. After a restart or a move, T3 normally restarts the
interrupted turn and the worker carries on. If the thread failed, the
orchestrator starts a new delegation to the same worker, with the task and what
was already done.

A worker's reply can also arrive as an interim message ("waiting for the
background task") before its final answer. That is why the orchestrator reads
the thread after a completion.

### Opening a worker yourself

Ask the orchestrator for a link, or run `ds9 pair <host>` (below). Scan the QR
code with T3 on your phone, or open the https URL. The link is a credential:
it is single use and expires in 10 minutes. Don't paste it anywhere but your own
thread.

## From a terminal

Each command also takes `--json`. Progress and warnings go to stderr.

### `ds9 create <owner/repo>`

```fish
ds9 create dgoings/workbook
ds9 create dgoings/workbook --cloud --task-id <id> --task-title "Fix the sync" --board workbook
ds9 create dgoings/workbook --branch feature/x --json
```

- `--local` (the default) runs on this machine. `--cloud` runs in Docker's
  cloud, with a TTL of `cloud_ttl` (default 8h) and `--on-timeout stop`.
- `--branch` is the branch to work on. Without it the worker gets a new
  `ds9/<host>` branch from the default branch, so a backup never pushes to the
  default branch.
- `--task-id`, `--task-title` and `--board` are recorded in the worker's
  metadata (`/home/agent/.ds9/worker.json`), for `ds9 ls` to show.
- `--host <host>` finishes a worker that failed partway, or names a new one.
  Names look like `ds9-<repo>-<4 letters or digits>`.

It prints `host`, `side`, `url`, `environmentId`, `projectId`, `repo` and
`branch` (JSON adds `sbx_name`). Re-running it for an existing worker only does
what is missing.

### `ds9 link <host>`

Links the worker to the hub's T3. `create` already does this. Run it again to
renew a link: T3 links expire 30 days after linking (`ds9 ls` shows `expired`),
and `ds9 sweep` renews any with under 7 days left.

### `ds9 ls`

```fish
ds9 ls
```

```
HOST             SIDE   STATUS   REPO@BRANCH                         TASK  AGE  LINKED
ds9-myrepo-k3x9  local  running  dgoings/myrepo@ds9/ds9-myrepo-k3x9  -     12m  yes
```

It works out its answer from live state (`sbx`, the tailnet, T3's links, each
running worker's `worker.json`). A stopped worker's repo shows `?`, because
reading it would start the worker. Below the table it lists leftovers: stopped
move sources and unused `moved-*` cloud templates.

### `ds9 pair <host>`

```fish
ds9 pair ds9-myrepo-k3x9
ds9 pair ds9-myrepo-k3x9 --device laptop
```

Prints a pairing URL, an app link and a QR code of the URL. `--device` is the
label for the paired device (default `phone`). The worker must be running. The
app link (`t3code://…`) doesn't open the app from a phone: use the QR code or
the URL. The QR code has colour codes only when the output is a terminal.
`--json` prints `{url, appLink, qr}`, where `qr` is the QR code as plain text
(for a code block in a chat).

### `ds9 move <host> --to cloud`

```fish
ds9 move ds9-myrepo-k3x9 --to cloud
```

Moves a local worker to Docker's cloud, keeping its thread, history and
tailnet address, so the hub's link and paired devices keep working. It:

1. backs up (below);
2. packs the Claude folders (`projects`, `sessions`, `todos`, `shell-snapshots`,
   `statsig`), which sbx doesn't carry;
3. runs `sbx move --to cloud --ttl <cloud_ttl> --on-timeout stop`;
4. deletes the old tailnet node and logs the copy in under the same name;
5. unpacks the Claude folders;
6. waits for HTTPS at the same URL;
7. sends the worker's thread a short resume message.

It takes about two minutes. The move stops the worker's running turn, and
running processes don't travel. The local source is left stopped; `ds9 sweep`
removes it, or `ds9 rm <host>` does. `--to local` isn't built: it prints
"Moving to local isn't built yet." and exits 2.

If a step after the move fails, the error says the worker is now in cloud and
what to run to finish.

### `ds9 start <host>`

```fish
ds9 start ds9-myrepo-k3x9
```

Starts a stopped worker (one you stopped, or the sweep stopped for idling) and
waits until it is back on the tailnet and answering over HTTPS. Its threads
keep their history. A cloud worker's time limit starts again at the full
`cloud_ttl`. A worker that is still stopping is waited for, up to two minutes.
If it is already running, it says so and exits 0. `--json` prints
`{host, sbx_name, side, url}`.

Starting doesn't count as activity. If the worker's last turn is older than
`idle_stop_hours`, the next hourly sweep stops it again unless a turn has
started by then, so delegate to it soon after starting it. A local start
refuses when the cloud listing can't be read, since the local copy could be
one a move left behind.

If tailscaled comes back needing a login, `ds9 start` doesn't log in: it prints
the `ds9 create <repo> --host <host>` that finishes the worker.
`ds9 create --host <host>` on a stopped worker refuses and points here.

### `ds9 stop <host>`

Stops the worker and keeps its disk. `ds9 start <host>` starts it again.
`ds9 rm` and `ds9 move` start a stopped worker themselves, to back it up.

### `ds9 rm <host>`

```fish
ds9 rm ds9-myrepo-k3x9
ds9 rm ds9-myrepo-k3x9 --force
```

Backs the worker up, then removes its sandbox, its tailnet node and its T3
link (and, for a cloud worker, its move sources). It works on a running
worker. If the backup fails it removes nothing and says why. `--force` skips
the backup and loses unsaved work.

**The backup** covers every checkout in the worker. A dirty checkout gets a
commit, `ds9: WIP before removal` (`before moving to cloud` for a move). Then
its branch is pushed. A checkout on the default branch is never committed to
or pushed; its changes go to a new `ds9/<host>-wip` branch. A worker with
nothing to push needs no backup.

### `ds9 sweep`

```fish
ds9 sweep --dry-run
ds9 sweep
```

Stops idle local workers, removes finished ones and renews links, backing each
worker up first. The thresholds are in setup.md, step 11. The hourly job runs
it; `--dry-run` lists what it would do. Another sweep running at the same time
makes this one do nothing.

### `ds9 install-sweep` and `ds9 uninstall-sweep`

Install or remove the hourly launchd job. See setup.md, step 11.

## Adding a project kit

The base kits (`kits/harness`, `kits/tailnet`) give every worker the T3
runtime, `git`, GitHub egress and the tailnet. A repo adds its own tools, and
the network hosts it needs, with a project kit.

Declare it in a file in the repo, `.ds9/sandbox.json`:

```json
{"kits": ["./.ds9/kit", "docker.io/acme/shared-kit:1.2"]}
```

Each entry is one of:

- **a folder in the repo** (starts with `./`, like `./.ds9/kit`). ds9 fetches
  it from GitHub at the commit the worker is created from, and keeps a copy in
  `~/.ds9/cache/kits/`. The path must stay inside the repo;
- **a kit reference** (`registry/name:tag` or `registry/name@digest`), passed
  to sbx as is.

Kits are applied after the base kits, in order. With no file, a worker gets the
base kits alone. ds9 reads the file with `gh` from the branch the worker is
created on (the default branch if you gave none), so it has to be pushed to
GitHub, and your `gh` login must be able to read the repo.

A kit folder holds a manifest and, if needed, a Dockerfile. Copy
`.ds9/kit/workbook.yaml` and `workbook.dockerfile` in this repo (the `workbook`
CLI and its agent context) as a starting point. Rules that matter:

- Write it as a **v3 mixin**: `# syntax=docker/sandbox-kit:3`,
  `schemaVersion: "3"`, `kind: mixin`. ds9 builds on the v3 claude workload.
  Don't add Docker's `t3code-kit`; it is a v2 mixin, and with it every install
  step fails.
- Put every host the sandbox needs in the kit's `network-policy@1` rules.
  Kit rules survive a move to cloud; `--allow-network` rules don't, and ds9
  doesn't use them.
- Put system packages in the kit. The base image runs `apt-get update` in the
  background at each start, so an install step that uses apt can hit its lock;
  retry it in the Dockerfile.
- Don't put secrets in a kit. Workers get GitHub and Anthropic access through
  the sbx secrets from setup step 4.

Local kit folders are built on the hub with the `ds9-builder` builder. A cloud
create uploads them, which is most of its three minutes.

### Notes for kit authors

Found while building the base kits (2026-10-29 to 31):
- **Hooks see only the env vars they declare.** A lifecycle hook that needs
  the proxy, the CA or other sandbox variables has to list them. Hooks also
  get the image's bare `PATH`, without `~/.local/bin` (where `claude` lives),
  so set `PATH` in the hook.
- **A credential belongs to one kit.** The base sandbox already owns
  `github`; a second kit that declares it is a composition conflict.
- **`t3 pair --tailscale` doesn't work in a sandbox.** It probes the node's
  own `ts.net` URL, which the egress proxy refuses. The tailnet kit's
  `ds9-t3-pair` uses plain `t3 pair` and builds the tailnet URL itself.
- **Tailscale Serve needs Let's Encrypt egress** for its HTTPS certificate;
  the tailnet kit allows it.
- **The Claude CLI version is set at create.** Current models need `2.1.293`
  or later. `docker/sbx-kit-claude:latest` is republished with each release,
  and the CLI updates itself in the background as long as
  `downloads.claude.ai` is allowed (the harness kit allows it).
- **Git identity.** A worker has none unless something sets it. If it has
  none, `ds9 create` copies the hub's global `user.name` and `user.email`
  (and warns when the hub has no `user.email`).

## When something goes wrong

- **A create stops partway.** The error names the host. Re-run with
  `--host <host>` to finish it, or `ds9 rm <host>`.
- **`ds9 rm` refuses.** The backup failed: fix the push (for example a branch
  protection rule) and run it again. Use `--force` only to give up unsaved work.
- **`ds9 ls` shows the link as `no` or `expired`.** Run `ds9 link <host>`.
  `unreachable` usually means the worker is stopped or its tailnet node is
  offline.
- **Logs in a worker,** read with `sbx exec <host> -- …` (`sbx --cloud exec`
  for a cloud worker; both reject `--user`, so use `sudo` inside):
  `/var/log/sbx-kit-startup.log` (the kits' startup steps),
  `/var/log/ds9-tailscaled.log` (tailscaled; needs `sudo`), and
  `/home/agent/.t3/ds9-t3-serve.log` (T3).
- **The sweep job's log:** `~/.ds9/log/sweep.log`.
