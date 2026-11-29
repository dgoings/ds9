# DS9

DS9 runs subagents in Docker sandboxes.

An orchestrator thread in T3 Code hands a task to a worker. The worker is a
Docker sandbox (`sbx`), local or in Docker's cloud, built from the project's
kit, with the repo cloned. The result comes back the way any subagent's
result does. DS9 doesn't define a workflow: the orchestrator follows yours.
DS9 only supplies the sandboxes.

The machine that runs the orchestrator is the **hub**. T3 Code, `sbx`, `gh`,
Tailscale and `ds9` live there. Each worker runs its own T3 server on your
tailnet and is linked to the hub's T3, so you can also open a worker's thread
from a phone or another laptop.

`ds9` is a Python CLI (`bin/ds9`, standard library only, Python 3.9 or
newer). Every command works from a terminal and has `--json` for agents. An
orchestrator uses it through the `ds9-subagents` skill in `skills/`.

| Command | What it does |
|---|---|
| `ds9 create <owner/repo>` | Make a worker: sandbox, tailnet login, T3 link, cloned repo. |
| `ds9 link <host>` | Link a worker to the hub's T3, or renew its link. |
| `ds9 ls` | List workers, local and cloud. |
| `ds9 pair <host>` | Print a pairing link and QR code to open a worker's thread. |
| `ds9 move <host> --to cloud` | Move a worker to Docker's cloud. |
| `ds9 stop <host>` | Stop a worker. Its disk is kept. |
| `ds9 rm <host>` | Back up and remove a worker. |
| `ds9 sweep` | Stop idle workers and remove finished ones. |
| `ds9 install-sweep` | Run `sweep` every hour from launchd. |

## Quick start

1. Set up the hub: [docs/setup.md](docs/setup.md). The first time takes a
   while: accounts, the Tailscale OAuth client, and one tailnet policy edit.
2. Use it: [docs/usage.md](docs/usage.md). The short version, from a hub
   thread:

   > Work these tasks in sandboxes, one worker each.

   Or from a terminal:

   ```fish
   ds9 create <owner/repo> --json
   ds9 ls
   ```

## The TypeScript version

A TypeScript library and command line (`src/`, `bin/ds9t`) makes sandboxes
on the laptop and in Docker's cloud without the hub: `create` (with
`--tailnet`), `run`, `exec`, `ls`, `stop`, `start`, `rm`, `net` (with `allow`
and `save`), `agent` (with `status` and `attach`), `move`, `sweep` (with
`install` and `uninstall`) and `serve`. A command that names an existing
sandbox takes `--cloud` or `--local` to pick the copy when both sides have
the name, and `move` takes `--no-backup`. See [docs/usage-ts.md](docs/usage-ts.md).
Tests: `npm test`; against the real services: `npm run test:live`.

## Layout

- `bin/ds9` and `ds9/`: the CLI.
- `kits/harness` and `kits/tailnet`: the base sandbox kits (the T3 runtime
  and GitHub egress; tailscaled and Tailscale Serve).
- `.ds9/`: this repo's own project kit (the `workbook` CLI).
- `skills/ds9-subagents/`: the orchestrator skill.
- `launchd/`: the template for the hourly sweep job.
- `docs/spikes.md`: what was tried and what it showed.
  `docs/superpowers/specs/`: the design.

Tests: `python3 -m unittest discover -s tests -t .`

## Known limits

- **`ds9 move --to local` isn't built.** `ds9 move` only goes to cloud. To
  bring work back, push the branch and create a new local worker on it.
- **`sbx move --to local` fails in sbx 0.50.1** for a sandbox built on a v3
  kit workload. That is why DS9 doesn't use it.
- **The cloud 24-hour ceiling.** A cloud sandbox lives at most 24 hours from
  its creation, and sbx refuses a TTL over 24h. A move starts a fresh 24
  hours. `ds9 sweep` removes cloud workers past the ceiling, after backing
  them up. Push work before then.
- **Workers can reach each other on the tailnet** until you restrict the
  tailnet policy to the ports DS9 uses (setup.md, "Tailnet policy"). Today
  they are your own agents on your own repos. That isn't enough for sharing
  workers with other people.
- **`t3code://` app links don't open the app from a phone.** Use the QR code
  or the https URL that `ds9 pair` prints.
- **A stop or a move stops the worker's running turn,** and the hub's
  delegation status stays "running". Read the worker's thread instead
  (usage.md, "Stopped or moved mid-task").
- **A move doesn't carry running processes.** Dev servers and watchers stop
  and must be restarted. The files, the Git identity and T3's data travel;
  the Claude folders and the tailnet login are carried by ds9.
