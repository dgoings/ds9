# DS9 spike findings

Each section records what was run, what happened, and the decision that
follows. The design (`docs/superpowers/specs/2026-10-31-ds9-design.md`) is
updated to match.

## sbx move (2026-10-31)

Workbook task: "Spike: round-trip a DS9 sandbox through sbx move".

### Setup

- A local sandbox, `ds9-move-spike`:
  - `docker.io/docker/sbx-kit-claude:latest` with `--kit ./kits/harness --kit ./kits/tailnet`;
  - no workspace;
  - sbx 0.50.1.
- Logged in with `ds9-tailscale-login ds9-move-spike`.
- Inside it:
  - a clone of `dgoings/workbook` (25 MB);
  - `t3 project add`;
  - a thread "move spike" (reply: "pineapple");
  - an uncommitted `MOVE_SPIKE.txt`.
- Paired from the desktop app and the phone.

### Local → cloud with `sbx move` works, with two gaps

Run: `sbx move ds9-move-spike --to cloud --ttl 4h --on-timeout stop -f --name ds9-move-spike`.

**Timing and naming:**
- It took 1m58s.
- The destination kept the name: `sbx --cloud ls` shows
  `sbx-kit-claude/ds9-move-spike`, with a new ID.
- The local source was left stopped.

**What travelled:**
- `~/.t3` (projects, threads, paired sessions);
- the repo with the uncommitted file;
- `~/.gitconfig`, so the identity `<user>@<domain>` came with it;
- the Claude CLI at 2.1.314.

**Hooks and egress:**
- The startup hooks reran. `tailscaled` started, and `ds9-t3-serve` waited
  for a login, then started `t3 serve`.
- Kit network rules applied in cloud. Claude, ACME and Tailscale all worked.
  That includes `downloads.claude.ai`, now a harness kit rule.

**Sizing:**
- The source had no CPU or memory limits, so the cloud copy got the "small"
  shape (2 vCPU / 4 GiB).
- The move rounds recorded limits up to a cloud shape.

**Leftovers:**
- Each move to cloud leaves a cloud template (`moved-<name>-<hash>`) that
  backs the sandbox.
- It has to be removed after the sandbox:
  `sbx --cloud template rm --force <tmpl id>`.

**Gap 1: volumes don't travel.** The claude workload mounts these as
volumes:
- `~/.claude/projects`
- `~/.claude/sessions`
- `~/.claude/todos`
- `~/.claude/shell-snapshots`
- `~/.claude/statsig`

The tailnet kit mounts `/var/lib/tailscale`, and `/var/lib/docker` is also
a volume. All of them arrived empty.

- Without `~/.claude/projects`, T3 reconnected, but the thread failed with
  the provider error "No conversation found with session ID …". T3 resumes
  the Claude session by ID, and the transcript was missing.
- Copying those five folders across by hand fixed it: the thread replied
  and kept its history.

**Gap 2: the tailnet node doesn't come back.** `/var/lib/tailscale` arrived
empty, so the copy was logged out.
- Logging it in with the same hostname, while the old node still existed,
  gave `ds9-move-spike-1`.
- `sudo tailscale logout` doesn't remove a tagged node. It only goes
  offline, and keeps the name.
- After the old nodes were deleted in the admin console, a fresh login got
  exactly `ds9-move-spike`.
- Already-paired devices then reconnected to the same URL without
  re-pairing.
- The Serve config lives in tailscaled state, so a logout clears it.
  `t3 serve --tailscale-serve` sets up Serve only once, at startup. In the
  normal flow that's fine: the hook starts `t3 serve` after the first
  login. A re-login after a logout needs `t3 serve` restarted.

### Cloud → local with `sbx move` fails (sbx 0.50.1)

Run: `sbx move <id> --to local --name …`.

**First attempt:** with `--name ds9-move-spike` while the old local source
still existed, it failed: `sandbox 'ds9-move-spike' already exists`. An
explicit `--name` that's taken fails the move rather than getting a suffix.

**With a free name:** it fails after downloading, every time:

```
warning: template "moved-…" was built for the "claude" agent but you are using "sbx-kit-claude"
error: create local sandbox: load agent artifact for "sbx-kit-claude": … open agents/sbx-kit-claude/spec.yml: file does not exist
```

- `sbx -D` adds nothing.
- 0.50.1 is the latest release.
- It looks like an sbx bug: moving a sandbox built on a v3 kit workload down
  to local.
- Each failed move restored the cloud copy, still running, and removed its
  download.

### Copy-and-recreate to local works

Instead of `sbx move --to local`:

1. Create a fresh local sandbox with the same image and kits (3s with cached
   kits).
2. Stop `t3 serve` in the cloud copy.
3. Pack the home folder there:
   `tar czf /tmp/home.tgz --exclude=./.cache --exclude=./.local .` in
   `/home/agent`. It came to 19 MB from 326 MB.
4. Copy it out with `sbx --cloud cp <id>:/tmp/home.tgz <host path>`, then in
   with `sbx cp <host path> <local>:/tmp/home.tgz`.
5. Extract it in `/home/agent`, excluding `./.claude/skills`, which is a
   read-only host mount in local sandboxes.

Steps 3–5 took about 40 seconds.

The repo, the uncommitted file, the Claude transcripts, the Git identity and
T3's database all arrived. With `t3 serve` started, the thread answered
"Pineapple." to "what single word did you reply with earlier?".

- Piping a large archive through `sbx --cloud exec` stdout failed partway,
  with `requested output no longer retained`. Use `sbx cp` for anything
  big.
- `.local` is excluded because the destination installs its own Claude CLI.
  This also avoids an architecture mismatch, since the cloud copy here was
  linux-arm64.

### Other findings

- `sbx exec` on a stopped local sandbox starts it.
- `t3 thread start` fails with "the project has no default model" unless
  given `--provider claudeAgent --model <slug>`. Bootstrap has to pass both.
- The `t3code://` app link didn't open the app from the phone. Pasting the
  https pairing URL worked, and T3 can also scan a QR code. The pairing page
  and `ds9 pair` should show a QR code.

### Decision

Reviewed and accepted by Dylan on 2026-11-01:
- keeping the same tailnet URL is worth the node deletion and re-login,
  because re-pairing after every move isn't acceptable;
- copy-and-recreate is acceptable for moving to local, but moving to local
  is rarely needed, so it's built later, at low priority;
- reporting the `sbx move --to local` bug is a backlog task, which first
  checks whether a newer sbx has fixed it.

**Tailnet:** ds9 deletes the old node through the Tailscale API, then logs
the new copy in under the same hostname, using a one-time key minted by the
same API client. A Tailscale OAuth client on the home laptop does both. The
setup is in `docs/setup.md`. No secret enters a sandbox except a
single-use, 10-minute key.

**Moving to cloud (`ds9 move <host> --to cloud`), with the sandbox running:**
1. Back up: WIP commit and push.
2. Pack the volume-backed Claude folders into
   `/home/agent/.ds9/carry/claude.tgz`.
3. `sbx move <sbx name> --to cloud --ttl <cloud_ttl> --on-timeout stop -f`.
   The cloud name never collides, because sbx adds a suffix.
4. Delete the old node through the API.
5. Mint a key, then `ds9-tailscale-login <host>` in the destination.
6. Unpack the Claude folders in the destination.
7. Wait for HTTPS 200 at the same URL.
8. Send the resume message to the thread.
9. Record the move template ID for cleanup.

**Moving to local (`ds9 move <host> --to local`), while `sbx move --to local`
is broken:**
1. Back up: WIP commit and push.
2. Create a local sandbox with the same kits. If `<host>` is taken as an sbx
   name, use `<host>-<n>`.
3. Stop `t3 serve` in the cloud copy.
4. Pack `/home/agent` there, without `.cache` or `.local`.
5. Copy it out with `sbx --cloud cp`, then in with `sbx cp`.
6. Extract it as `agent`, without `.claude/skills`.
7. Delete the old node, mint a key, and log the local copy in.
8. Restart `t3 serve`, then wait for HTTPS 200.
9. Send the resume message.
10. Stop the cloud copy.

The copy-and-recreate route doesn't carry anything outside `/home/agent`,
such as packages installed with apt. Project kits should declare those.

**Local sandboxes** are created with `--cpus 4 --memory 8g`, so a move to
cloud gets the same shape a direct cloud create does.

**Upstream:** the `sbx move --to local` failure is worth reporting to
Docker. When it's fixed, moving to local can switch to `sbx move` and keep
the copy-and-recreate route as a fallback.

## Tailscale Serve identity (2026-11-01)

Workbook task: "Spike: check Tailscale Serve passes the owner's identity".

### Setup

- The existing `ds9-tail` sandbox:
  - tailscaled 1.104.4 in userspace-networking mode;
  - T3 already served on 443.
- A header-echo listener (Python `http.server`) behind
  `tailscale serve --bg --https=<port>`, in three variants:
  - **8443:** `http://127.0.0.1:3780`;
  - **8444:** `unix:/tmp/ds9-hdr.sock`;
  - **8445:** `http://127.0.0.2:3781`.
- Owner requests came from `ao-laptop` (Dylan's login).
- Tagged requests came from a temporary second tailscaled in `ds9-tail`:
  - logged in as `ds9-probe` with an ephemeral, single-use `tag:sbx` key minted through the OAuth client;
  - started with `--outbound-http-proxy-listen=127.0.0.1:1055`;
  - curl went through that proxy.

### Owner requests get the identity headers

Through Serve, from `ao-laptop` (curl) and from the phone (`<phone>`, Firefox on Android), every variant tried received:

```
Tailscale-User-Login: <user>@<domain>
Tailscale-User-Name: Dylan Goings
Tailscale-User-Profile-Pic: https://…
Tailscale-Headers-Info: https://tailscale.com/s/serve-headers
X-Forwarded-For: 100.89.136.66
X-Forwarded-Host: ds9-tail.<tailnet>.ts.net:<port>
X-Forwarded-Proto: https
```

- The phone's request to 8443 had the same login and name, with its own
  tailnet IP in `X-Forwarded-For`.
- A forged `Tailscale-User-Login` sent by the client was replaced with the
  real one.
- Userspace mode makes no difference.
- With a unix-socket backend, `Host` is `localhost`, but `X-Forwarded-Host`
  still has the public name.

### Tagged requests get none

From the `tag:sbx` probe, through Serve:
- no `Tailscale-User-*` headers at all, only `X-Forwarded-*`;
- `X-Forwarded-For` was the probe's tailnet IP.

A header check therefore refuses other sandboxes. To identify a tagged
caller, the backend can run `tailscale whois <X-Forwarded-For>`, which
returned `ds9-probe.<tailnet>.ts.net` and `Tags: tag:sbx`. For a user device
it returns the login.

### Serve can be bypassed on 127.0.0.1

In userspace mode, tailscaled forwards a tailnet connection to the node's
IP and port straight to `127.0.0.1:<port>`.
- From `ao-laptop`, plain HTTP to `100.115.19.5:3780` reached the listener
  without Serve. A forged `Tailscale-User-Login` went through untouched, and
  the listener saw `127.0.0.1` as the client, the same as a Serve request.
- The same worked from the tagged probe, so **any sandbox** can reach any
  other sandbox's loopback ports, given the current tailnet policy.
- T3's own port, `100.115.19.5:3773`, answered 200 the same way. T3 still
  requires pairing, but a listener that trusts the header doesn't.

Two backends close the bypass:
- **127.0.0.2 listener:** a direct connection to `100.115.19.5:3781` was
  refused, because tailscaled forwards only to 127.0.0.1. `tailscale serve`
  to it works as the operator user.
- **Unix socket:** unreachable from the network by construction. Serving one
  needs root (`sudo tailscale serve … unix:<path>`), even for the operator.

Other results:
- T3 on 443 kept working with 8443–8445 added, from both the owner and the
  tagged probe.
- A curl to 127.0.0.2 inside the sandbox goes to the egress proxy (and
  raises an approval request) unless given `--noproxy`, because `NO_PROXY`
  covers only localhost and 127.0.0.1.
- A sandbox can reach the tailnet through a second tailscaled's
  `--outbound-http-proxy-listen`. That's a lead for "Spike: reach the home
  daemon from a sandbox".

### A unix-socket entry locks the operator out of Serve

`ds9-tailscale-login` makes `agent` the tailscaled operator, so T3's
`--tailscale-serve` can configure 443 without sudo. With a unix-socket entry
added by root:
- `agent` could neither add nor remove any Serve entry, not even a TCP one.
  Both failed with `401 Unauthorized: must be root, or be an operator and
  able to run 'sudo tailscale' to serve a path or Unix socket`.
- But `tailscale serve reset` as `agent` succeeded, and wiped every entry,
  including T3's 443. It had to be restored by hand.

So T3 can't manage its own Serve entry once the pairing socket is served:
after a move, T3 would start, try to configure 443 as `agent`, and get the
401.

### Decision

**The pairing endpoint's owner check uses `Tailscale-User-Login`,** compared
with the owner recorded at bootstrap. Tagged callers have no header, so they
get 403.

**The endpoint listens on a unix socket, never on TCP.** The header is
trustworthy only because nothing but Serve can reach the backend. The socket
is `/home/agent/.ds9/pairing.sock`.

**Root owns all of the sandbox's Serve config:**
- A new root script, `ds9-tailscale-serve`, applies the whole config,
  idempotently:
  - 443 → `http://127.0.0.1:3773` (T3);
  - 8443 → `unix:/home/agent/.ds9/pairing.sock`.
- `ds9-tailscale-login` runs it after `tailscale up`. The login is where
  Serve config is lost and regained, so a moved copy gets it back on its next
  login.
- If something wipes it, `sudo ds9-tailscale-serve` restores it.
- T3 runs without `--tailscale-serve`, so it never touches Serve.
- `--operator=agent` comes off the login, so a stray `tailscale serve reset`
  from the agent fails instead of wiping the config. `agent` still has sudo,
  so this guards against accidents, not against a hostile agent.

The rejected alternative was a TCP listener on 127.0.0.2, which tailscaled
didn't forward to and which needs no root. It relies on tailscaled only ever
forwarding to 127.0.0.1, which was observed but isn't documented.

The pairing URL's host comes from `X-Forwarded-Host`, without its port, not
from `Host`.

**Defense in depth, in the tailnet policy:**
- Dylan's devices may reach `tag:sbx` on 443 and 8443 only;
- `tag:sbx` may reach the home laptop's daemon port only;
- `tag:sbx` may not reach other `tag:sbx` nodes.

That also closes direct access to T3's 3773.

**Approval noise:** tailscaled's captive-portal check makes plain HTTP
requests on port 80 to DERP servers. Behind the sandbox proxy, each one
raises an approval request: 145 had piled up on `ds9-tail`, and new ones
arrived within minutes of dismissing them. The tailnet policy task adds the
`disable-captive-portal-detection` node attribute for `tag:sbx`.

## Reaching the home daemon from a sandbox (2026-11-01)

Workbook task: "Spike: reach the home daemon from a sandbox over the
tailnet".

### Setup

- The home laptop was offline, so `ao-laptop` stood in for it. It's also a
  macOS node logged in as Dylan, running the Tailscale app, with the
  Homebrew `tailscale` CLI 1.104.2 against tailscaled 1.102.3.
- A stand-in daemon on `ao-laptop`:
  - a Python `ThreadingHTTPServer` bound to the tailnet IPv4
    (`100.89.136.66`) on 7373;
  - it runs `tailscale whois --json <peer>` for each request and returns
    the result.
- `ds9-tail`'s main tailscaled, restarted by hand with
  `--outbound-http-proxy-listen=127.0.0.1:1055 --socks5-server=127.0.0.1:1080`.

### The route works through tailscaled's outbound proxy

- Restarting the main tailscaled with the extra flags kept the node, its
  name and its Serve config. T3 on 443 answered 200 afterwards.
- From the sandbox, `urllib` with
  `ProxyHandler({"http": "http://127.0.0.1:1055"})` reached the daemon by
  full MagicDNS name (`ao-laptop.<tailnet>.ts.net`), by short name
  (`ao-laptop`) and by IP. The proxy resolves MagicDNS names itself.
- `curl --socks5-hostname 127.0.0.1:1080` worked too.
- The explicit `ProxyHandler` leaves the sandbox's `HTTPS_PROXY` egress
  alone: `https://api.github.com/` still answered 200 from the same shell.
- Without the tailnet proxy, a request goes to the sandbox egress proxy and
  raises an `sbx policy approval` request. Clients must always name the
  tailnet proxy explicitly.
- The current tailnet policy already lets `tag:sbx` reach the laptop on
  7373, so no policy change is needed. "Restrict the tailnet policy to the
  ports DS9 uses" narrows it to just that port.

### The macOS firewall blocked the first attempt

- The application firewall is on. It had **Block incoming connections**
  set for Homebrew's `Python.app` (and a uv-managed Python).
- Requests through the proxy got 502, with `connection reset by peer` in
  the sandbox's tailscaled log. `tailscale ping` still worked, because it
  doesn't open a TCP connection.
- `/usr/bin/python3` (3.9.6, from the Command Line Tools) is allowed.
  Running the same listener under it worked at once.
- A request from `ao-laptop` to its own tailnet IP failed with "Socket is
  not connected". That's a quirk of the Tailscale app, and the daemon never
  calls itself.

### whois identifies both kinds of caller

On the laptop, `tailscale whois --json <peer IP>`. The CLI prints a
version-mismatch warning on stderr, so read only stdout.

| Caller | `Node.Name` | `Node.Tags` | `UserProfile.LoginName` |
|---|---|---|---|
| `ds9-tail` (sandbox) | `ds9-tail.<tailnet>.ts.net.` | `["tag:sbx"]` | `tagged-devices` |
| Phone (`<phone>`) | `<phone>.<tailnet>.ts.net.` | `null` | `<user>@<domain>` |

### Decision

**Yes: the home daemon authenticates callers with `tailscale whois`** on
the connection's peer address:
- **Owner:** `UserProfile.LoginName` is the owner's login and `Node.Tags`
  is empty. For untagged nodes it's `null`, not `[]`, so treat a missing
  value as no tags.
- **Sandbox `<host>`:** `Node.Tags` contains `tag:sbx`, and the first label
  of `Node.Name` (with the trailing dot dropped) is a registry host.
- Anything else gets 403.

**Route:** the tailnet kit's `ds9-tailscaled` adds
`--outbound-http-proxy-listen=127.0.0.1:1055`. Sandbox scripts such as
`ds9-move-request` reach `http://<home>.<tailnet>.ts.net:7373` through an
explicit proxy handler, never through environment variables. SOCKS5 isn't
needed.

**Daemon:**
- It binds the home laptop's tailnet IPv4 on 7373.
- Its launchd job runs `/usr/bin/python3`, which the macOS firewall
  already allows, and which meets the Python ≥3.9 constraint. With another
  Python, Dylan has to allow incoming connections for it in System Settings
  → Network → Firewall.
- The setup docs say so. At startup the daemon runs
  `/usr/libexec/ApplicationFirewall/socketfilterfw --getappblocked
  <sys.executable>`, which prints "is permitted" or "is blocked", and logs a
  clear error if it's blocked.

## Cloning into a linked worker (2026-11-01)

Workbook task: "Spike: clone a repo into a linked worker".

### Setup

- `ao-laptop` was the hub, in a T3 thread in runtime mode "auto".
- Workers were built with `scripts/provision.sh` (a patched temp copy;
  see the bug below):
  - `ds9-sp1-local`, local, with kits cached;
  - `ds9-sp1-cloud`, cloud, with `--ttl 2h`.
- The repo was `dgoings/workbook`.

### Worker timings

| Step | Local | Cloud |
|---|---|---|
| sandbox create (cloud: kit upload, template, create) | ~6s | 2m06s |
| tailscaled up | 1s | 2s |
| tailnet login | 7s | 8s |
| Serve published | 7s | 6s |
| first HTTPS 200 (Let's Encrypt cert) | 31s | 34s |
| link and environment lookup | 13s | 15s |
| **total** | **65s** | **3m11s** |

The HTTPS wait is the largest fixed cost, about 30s for each new hostname.
Cloud creation is dominated by uploading the kits.

In cloud, the create warned that:
- kit storage (`/var/lib/tailscale`, `~/.claude/projects` and so on)
  isn't provisioned, so those paths live on the sandbox's own disk;
- Anthropic credentials aren't routed for uploaded kit images.

A delegated task in the cloud worker still ran normally; the cloud secret
store supplies the auth. The cloud worker has no Git identity
(`user.email` is empty), so ds9 has to set one.

### `t3_project_clone` from the hub is refused in auto mode

From the hub thread, `t3_project_clone` on the worker's environment
returned `capability_denied`: "Changing projects or environment settings
needs a live full-access/default calling thread or a full-access client."
The tool also only clones; registering is a separate `t3_project_create`.

### The CLI route works and registers the project fully

Inside the worker:

```sh
git clone https://github.com/dgoings/workbook.git /home/agent/workbook
t3 project add --base-dir /home/agent/.t3 --title workbook /home/agent/workbook
# Added project <uuid> (workbook) at /home/agent/workbook.
```

- Each step takes about 1s locally; both together take 3.5s in cloud,
  through one `sbx --cloud exec`.
- The hub's `t3_project_list` on the worker's environment then shows the
  project with `repositoryIdentity` `github.com/dgoings/workbook`
  (provider github, remote origin). That's the same registration a T3
  clone produces.
- The earlier "half-registered" result most likely came from
  `project add` without `--base-dir`, which writes to a different data
  directory than the running server reads.
- There's no `t3 project list` subcommand. The project ID comes from the
  `project add` output line, or from the hub's project list tool.
- `git switch -c ds9/<host>` from outside T3, before any thread starts,
  is clean.

### Delegating to the cloned project works

`delegate_task` with `target: {environmentId, projectId}` from the
auto-mode hub thread is allowed. It returns `remoteChild {environmentId,
threadId}`, and the result arrives as a normal completion. This held for
both workers. One call failed with `ECONNRESET` and created no thread;
a retry worked.

### provision.sh bug

The default-name line, `tr -dc … </dev/urandom | head -c 4`, dies with
SIGPIPE (exit 141) under `set -o pipefail`. It runs before arguments are
parsed, so `--name` doesn't avoid it. ds9 generates names in Python.

### Decision

**`ds9 create` clones and registers the project itself.** After linking,
it:
1. runs `git clone`;
2. runs `t3 project add --base-dir /home/agent/.t3 --title <repo> <path>`;
3. switches to the worker branch;
4. records the project ID from the `project add` output in
   `/home/agent/.ds9/worker.json`.

All of this goes through `sbx exec`. The orchestrator doesn't need a
full-access thread, and `ds9 adopt` folds into create. The JSON output
gains `projectId`, so the orchestrator can delegate straight away.

Create also sets the worker's Git identity, which cloud doesn't supply.

## Delegating to linked workers (2026-11-01)

Workbook task: "Spike: delegate a task from a hub thread to a linked
worker".

### Setup

- `ao-laptop` was the hub, in an auto-mode T3 thread.
- The workers came from the clone spike: `ds9-sp1-local` (local, then
  moved to cloud) and `ds9-sp1-cloud`.
- Each test task was small and read-only.

### Delegation works, local and cloud

- `delegate_task` with `target: {environmentId, projectId}` runs in the
  worker. Its result comes back as an ordinary completion notification.
- The child ran as `agent`, on the worker's branch, with `workbook` on PATH.
- In cloud, Claude authenticated through the cloud secret store, despite
  sbx's warning that kit credentials aren't routed for uploaded kit images.
- One call failed with `ECONNRESET` and created no thread. A retry worked.
  The orchestrator should check `t3_thread_list` for the worker's project
  before retrying, so it doesn't start a duplicate.

### Follow-ups run in the same thread

`t3_thread_send` to a finished worker thread starts a new run there (3s)
in the same checkout and branch. It returns no task ID and sends no
notification, so the orchestrator reads the thread for the reply.

### A completion isn't always the final answer

- The worker's Claude Code blocks a foreground `sleep`, so the child ran it
  in the background and ended its turn to wait.
- Each background completion then woke a new run. The task finished over 4
  runs.
- The hub got one completion notification, carrying an interim "waiting
  for the background task" message. It arrived only after the final run,
  and the final answer wasn't in it.

So a completion means the worker's turn ended, not that its task is done.
After a completion the orchestrator reads the worker thread. It needs
`activeRunId` to be null and the last assistant message to be a final
answer, not an interim "waiting" one. Task text should ask workers to run
long commands in the foreground, with a timeout, and to end only with the
final answer.

### Stopping a worker mid-task

- `sbx stop` returned at once. The hub's delegation status stayed `running`
  with no error, so the hub can't see a stopped worker through T3. Live sbx
  state (`ds9 ls`) shows it.
- `sbx start` took 2s, and HTTPS was back 12s later. Tailscale login, Serve
  and the hub's link all survived without re-pairing.
- After the restart, T3 started a new run in the thread by itself. The
  agent noticed its background command had been killed, restarted it, and
  finished the task.

### Moving a worker mid-task

This used a raw `sbx move --to cloud`, without ds9's steps:
- The move took 1m37s.
- The copy arrived logged out of the tailnet, because `/var/lib/tailscale`
  is a volume and volumes don't travel (as the move spike found).
- After the old node was deleted and the copy logged in again with a minted
  key (Task 3's API client, used live), Serve came back by itself.
  `ds9-t3-serve` waits for a login, then starts `t3 serve`. HTTPS answered
  about 40s after login.
- The hub's link showed `reachable`, with the same `environmentId`, without
  re-linking. **A link survives a move.**

What happened to the thread:
- The in-flight run was marked `cancelled` when `t3 serve` restarted in
  cloud.
- T3 started a new run, which failed in 1.5s. A follow-up failed too.
- `~/.claude/projects` was empty, the same "No conversation found" cause as
  in the move spike.
- The hub's delegation status still said `running`. Its failure
  notification ("No conversation found with session ID …") arrived only
  after the follow-up failed.
- A **new** delegation to the moved worker worked at once, on the same
  branch.

### Re-linking renews a link

Running `t3 environment link` again on a linked worker, with a fresh code:
- exits 0;
- keeps the `environmentId`;
- renews the expiry to 30 days from then.

So `ds9 link` is idempotent and is also how a link is renewed before it
expires. The link label defaults to the worker server's own name (the sbx
ID for cloud workers), so ds9 reports the host itself.

### Decision

- **Delegation to sandboxes is ordinary `delegate_task`.** The
  `ds9-subagents` skill teaches the extra checks:
  - after a completion, read the worker thread and check it's really
    finished;
  - after a stop or a move, don't trust the delegation's status; read the
    thread;
  - if the thread failed after a move, delegate again in a new thread,
    with the task and what was already done;
  - after a transport error, check for an existing thread before retrying.
- **`ds9 move` must carry the Claude folders.** That's already in the move
  design (pack before, unpack after), and it's what lets a thread continue
  after a move. Without it, re-delegating is the fallback.
- **`ds9 link` renews links.** `ds9 ls` shows each link's expiry, and sweep
  renews any link with under 7 days left (my call).

## Pairing with the hub doesn't show its workers (2026-11-02)

Workbook task: "Spike: check whether pairing with the hub reaches its
linked workers".

### What was run

- The hub's T3 was published on the tailnet with Tailscale Serve.
- Dylan paired his phone with the hub's T3.
- `ds9-workbook-mukw` was running, reachable and linked on the hub at the
  time.

### What happened

- The phone showed the hub's environment only. No worker environment
  appeared.
- `t3 environment link` describes a link as "so agents here can work
  there". Links serve the hub's agents. T3 doesn't pass them on to apps
  paired with the hub.

Not checked:
- whether a hub thread's delegated results can be read from the phone;
- pairing the phone straight to a worker with `ds9 pair`. Direct pairing
  did work from the desktop and the phone in the 10-31 tests.

### Decision

A device paired with the hub doesn't reach the hub's workers. Seeing every
thread from one place is the portal's job (the 2026-11-10 design). The
unchecked items are dropped, because nothing depends on them now.

## The cloud 24-hour ceiling (2026-11-01 to 11-10)

Workbook task: "Spike: measure the cloud 24h ceiling and TTL after a
move".

### Setup

`ds9-s5-ceiling`: a cloud sandbox created on 2026-11-01 at 23:56Z with
`--ttl 1h --on-timeout stop`, 4 vCPU and 8 GiB. sbx 0.50.1.

### Before the ceiling (11-01)

- `sbx --cloud ttl` calls the ceiling "24h-from-creation".
- `sbx --cloud ttl +D <sandbox>` extends the TTL and can't shorten it. An
  extension past 24 hours from creation is refused ("must not exceed 86400
  seconds").
- A move to cloud starts a fresh 24 hours, because the cloud copy is a new
  sandbox.

### At the ceiling and after (11-05 to 11-10)

- **The sandbox was stopped, not deleted.** It was still listed, stopped,
  4 days and 9 days after creation. So were three other cloud sandboxes
  from 10-31 and 11-01.
- **A stopped sandbox reports no TTL:** "Sandbox is stopped; its TTL
  restarts when it does."
- **It restarted 9 days after creation.** There's no `sbx --cloud start`;
  `sbx --cloud exec` starts a stopped sandbox, as `attach` does. The start
  took 1 to 2 seconds. Its files were intact, and `uptime` read one hour,
  the time it had run before stopping.
- **A restart gives a fresh TTL equal to the create-time TTL.** After the
  restart: "Expires in 59m (MAX remaining: 0s)", and `ls --json` showed
  `expires_at` one hour after the restart.
- **An extension was accepted after the restart,** despite the reported
  maximum of 0s: `ttl +10m` answered "Extended TTL" and "Expires in 1h9m
  (MAX remaining: 0s)".

Not tested:
- a sandbox created with a longer TTL;
- how far a restarted sandbox can be extended;
- whether a thread's turn starts again by itself after a TTL stop. It did
  after a manual stop and start of a local sandbox (see "Stopping a worker
  mid-task").

### Decision

- **A cloud sandbox past its ceiling isn't lost,** and ds9 doesn't remove
  one for its age. `cloud_max_age_hours` stops being a removal threshold.
- **`cloud_ttl` stays at 8h.**
- **`sweep` keeps cloud work alive** instead: it extends the TTL of a
  sandbox whose thread is working, and restarts one that stopped at its
  TTL with work unfinished (the 2026-11-10 design, Component F).
- The untested items are a follow-up spike, to run before `sweep` changes.
- The spike sandbox was removed on 2026-11-10.

## Moving back to local on sbx 0.51.0 (2026-11-25)

**Question:** does `sbx move --to local` work now? It failed on 0.50.1 for
a sandbox built on the v3 kit workload.

**Method:** three throwaway sandboxes with no workspace, 2 CPUs and 4 GB.
Each got a marker file, was moved to the cloud with a 1h TTL, and was moved
back under a new name. sbx was v0.51.0. The release notes for 0.51.0 to
0.54.1 don't mention a fix.

| Created from | To cloud | Back to local |
|---|---|---|
| `docker.io/docker/sbx-kit-claude:latest` | worked | failed, same error as 0.50.1 |
| built-in `claude` | worked | worked |
| built-in `claude` with `--kit ./kits/harness` | worked | worked |

- **The failure** is unchanged: `load agent artifact for "sbx-kit-claude":
  … open agents/sbx-kit-claude/spec.yml: file does not exist`. The failed
  move left the cloud copy in place.
- **The built-in name** resolves to a published v3 kit since 0.51.0
  (`docker.io/sbx/claude:latest`). The harness mixin layers applied on it:
  `/opt/t3` was present locally, in the cloud, and after the move back.
- **The marker file** survived both directions in the two working cases.
- **A cloud sandbox that was just moved to local** is "stopping" for up to
  a minute. `sbx --cloud rm` fails with `failed_precondition` until it
  settles, so a caller has to retry.
- **Each move leaves a template** on the side it arrived at:
  `moved-<name>-<hash>` in the cloud, and
  `docker.io/library/moved-<name>-<hash>` locally. Both have to be removed
  after the sandbox.

**Not tested:** the tailnet kit, a project kit, a running T3 thread, the
Claude session folders (volumes, which don't travel), and sbx 0.54.1.

### Decision

- **DS9 can use `sbx move` in both directions** if it creates sandboxes
  from the built-in `claude` name instead of the kit reference.
  `config.claude_image` and the harness kit's header comment still name
  the old reference; neither is changed yet.
- All test sandboxes and templates were removed the same day.

## A Convex action drives a cloud sandbox (2026-11-26)

Spike S1 of `docs/superpowers/plans/2026-11-26-ds9-spikes.md`. Run with
`@docker/sandboxes` 0.53.0, `convex` 1.51.0 and sbx 0.54.1.

**Question:** can a Convex Node action create a cloud sandbox, run a
command in it, and delete it through the SDK?

**Method:** a throwaway Convex project (`ds9-spike`, in the personal
team) with one Node action, `spike:roundTrip`
(`spikes/ts/s1-convex/convex/spike.ts`). The action signs in with a Docker
access token held in the deployment's environment variables, launches the
bundled `shell` kit at `micro` size with a one-hour timeout and
`onTimeout: "stop"`, runs `sh -c "echo hello && uname -m"`, and deletes
the sandbox. `convex.json` sets `node.nodeVersion` to `"26"`. Run twice
with `npx convex run spike:roundTrip`.

**Results:** yes, both times.

| Run | Create to running | Run the command | Delete | Exit code | Output |
|---|---|---|---|---|---|
| 1 | 4.3 s | 0.7 s | 0.9 s | 0 | `hello`, `x86_64` |
| 2 | 4.2 s | 0.7 s | 0.7 s | 0 | `hello`, `x86_64` |

- **The SDK bundled as it is.** No `externalPackages` entry and no change
  to the import. The action ran on Node v26.13.1.
- **The whole round trip took about 6 seconds,** far inside Convex's
  ten-minute limit for an action.
- **No sandbox was left** in the account after either run.
- **The account needs Cloud Sandboxes turned on.** A token with the
  `sandbox:use` scope on an account without it signs in, and every call
  then answers 403 with the cause `NOT_ENTITLED`. Access started working
  about a minute after Dylan signed the account up.
- **The token exchange takes the Docker username, not an email,** and
  answers 401 for a token that belongs to another account.
- **Cloud sandboxes are x86_64.** The laptop is arm64.

**Not tested:** the `claude` kit (S2), a custom kit (S3), a long process
with paged output, files, and a sandbox larger than `micro`.

### Decision

- **The cloud backend uses the SDK as designed,** with no workaround.
  `ds9/cloud` can be imported into a Convex Node action.
- **DS9's error for a 403 with `NOT_ENTITLED`** should say the account
  hasn't turned on Cloud Sandboxes, since the scope looks right and the
  message from the API is only "Forbidden".

## Claude headless in an API-made sandbox (2026-11-26)

Spike S2 of `docs/superpowers/plans/2026-11-26-ds9-spikes.md`. Run with
`@docker/sandboxes` 0.53.0. The bundled `claude` kit had Claude Code
2.1.306. Script: `spikes/ts/s2-claude.mjs`.

**Questions:** does the Claude CLI run headless in an API-made sandbox on
a `claude setup-token` token? Can the token be a Docker stored secret, so
the sandbox never holds it?

**Method:** each part launches the bundled `claude` kit through the API
and runs, as the kit's `agent` user:

```
claude -p "Reply with the single word: pong" --output-format json --permission-mode bypassPermissions
```

Afterwards it greps the sandbox's `/home`, `/root` and `/tmp` for
anything shaped like an OAuth token, and deletes the sandbox and the
secret.

**Results:**

| Part | How the token got there | Result |
|---|---|---|
| A | `CLAUDE_CODE_OAUTH_TOKEN` in that one process's environment | Worked twice. `pong`, a `session_id`, first reply in about 6 s. |
| B1 | Stored secret, `serviceType: "anthropic"`, `token` material | Failed. The sandbox gets `SBX_CRED_ANTHROPIC_MODE=apikey`, the token is sent as an API key, and Anthropic answers 401 "Invalid API key". Claude retried for over four minutes before giving up. |
| B2 | Custom stored secret with header injection for `api.anthropic.com` | Refused at create: `host "api.anthropic.com" is served by a managed integration; use that service's secret instead`. |
| B3 | Stored secret, `serviceType: "anthropic"`, `oauth` material: the token as `initialAccessToken`, an `expiresAt` 300 days out, a made-up `refreshToken`, and Claude Code's public OAuth client id | Worked twice. The sandbox gets `SBX_CRED_ANTHROPIC_MODE=oauth`. `pong`, first reply in about 6 s. |

- **No token on disk** in any part: the scan found nothing.
- **In B3 the sandbox never holds the token.** No environment variable
  in the sandbox contained it. Docker's proxy adds it to the request
  outside the sandbox.
- **In A the agent's own process holds the token,** in its environment.
  An agent that is tricked can read it.
- **The default model differed:** `claude-sonnet-5-5` in A and
  `claude-opus-5-5` in B3. Neither run named a model.
- **`claude -p` waits 3 seconds for stdin** and warns when nothing is
  piped. A caller should close stdin.
- **An `oauth` secret needs a `clientId`.** Without one the API answers
  `clientId is required for oauth_refresh secrets`.

**Not tested:** what Docker's proxy does when it decides to refresh the
B3 secret. The refresh token is made up, so a refresh must fail. The
access token is good for a year and `expiresAt` was set 300 days out, so
no refresh happened in these runs. B3 is not a route Docker documents for
a `setup-token` token. Also not tested: a long session, tool calls, and
`--resume` (S5).

### Decision

- **The laptop-off case works as designed.** A cloud sandbox made by the
  API runs the Claude CLI on the subscription token.
- **`box.agent` and the runner must always name the model,** since the
  default changes with how the token arrives.
- **`box.agent` closes stdin** when it starts the CLI.
- **For the Claude token in a cloud sandbox, use B3 where it holds up,
  and A otherwise.** B3 keeps the token away from the agent, which
  matters most for a thread started by a webhook. Because B3 leans on a
  made-up refresh token, DS9 must fall back to A (the token in the one
  process's environment, passed in memory) if creating the secret or the
  first reply fails. This is a call for Dylan to confirm.
- **B1 and B2 are dead ends** for a subscription token.

## Kits through the API (2026-11-26)

Spike S3 of `docs/superpowers/plans/2026-11-26-ds9-spikes.md`. Run with
`@docker/sandboxes` 0.53.0 and `sbx` 0.54.1, both signed in to the same
Docker account. Scripts: `spikes/ts/s3-kits.mjs` and
`spikes/ts/s3-images.mjs`. Kit: `spikes/ts/kit-marker`.

**Question:** can DS9's kits be sent inline to the API, or does the cloud
need a prebuilt image?

**Method:** the marker kit is a version 3 mixin, like DS9's own kits. Its
Dockerfile writes `marker-1` to `/opt/ds9-marker` and its network policy
allows `example.com:443`. Each route makes a sandbox with Claude and the
marker, then checks the marker file, `https://example.com` (allowed by
the kit) and `https://example.org` (allowed by nothing).

**Results:**

| Route | Accepted | Marker | `example.com` | `example.org` | Time to running |
|---|---|---|---|---|---|
| Local: `sbx create … claude --kit ./kit-marker` | yes | yes | 200 | refused (403) | about 40 s the first time |
| API, version 2 mixin sent inline on top of the bundled `claude` kit | yes, twice | yes | 200 | **200** | 4 to 5 s |
| API, the same mixin with `schemaVersion: "3"` | **no**: `unsupported schemaVersion "3" (supported: [1 2])` | | | | |
| `sbx --cloud create … claude --kit ./kit-marker` | yes, twice | yes | 200 | refused | 85 s, then 47 s |
| API, `image:` naming the cloud template the row above built | yes, twice | yes | 200 | **200** | 2 to 3 s |
| API, `imageRef:` naming a public image on Docker Hub | yes, twice | (image has none) | 200 | **200** | 3 to 4 s |

- **The API takes kits inline only, in the version 2 format.** The
  create call's kit type requires the `inline` bytes; there is no way to
  name a kit in a registry. The version 2 format is one JSON document
  with a manifest, network rules, environment, install and startup
  commands, and files. It has no Dockerfile. `sbx kit pack` and
  `sbx kit push` make version 3 artifacts, which the API refuses.
- **A version 2 mixin's install commands do run** at create, as the user
  the kit names. That is how the marker file got there on the inline
  route.
- **`sbx --cloud create --kit <folder>` builds the kit set into a cloud
  template** and creates the sandbox from it. The template is private to
  the account, and the API lists it with `client.images.all()` as
  `images/tmpl_…`. The API can then create from it by name in 2 to 3
  seconds, without `sbx`.
- **A sandbox made from an image alone has no kit applied.** Claude is
  on the path, because it is in the image, but `SBX_CRED_ANTHROPIC_MODE`
  is unset and the `claude` kit's volumes and credential handling are
  missing. Sending the bundled `claude` kit inline with the image puts
  them back, and costs about one second.
- **The architecture follows the image.** A sandbox the API makes from
  its own bundled kits is x86_64. One made from the template built on
  this laptop is aarch64.
- **An API-made sandbox has an open network.** In every API row it
  reached `example.org`, which no kit allows. The kit's network rules
  are accepted and then make no difference. A sandbox `sbx --cloud`
  made refused the same request. So through the API, a network limit has
  to come from a policy attached at create (`network.policies`), which
  S8 tests.
- **`sbx` and the API must be signed in to the same Docker account.**
  At first they were not, and the sandbox `sbx` made was invisible to
  the API.

**Not tested:** an image in a private registry outside Docker
(`ghcr.io`). It was in the plan and I left it out: the account's own
template store already gives a private image, and a public image works
by reference, so nothing in DS9 needs a third place. Also not tested:
building a template without creating a sandbox
(`sbx --cloud template load` exists and may do it), startup commands in
an inline kit, and a kit's `files` section.

### Decision

- **In the cloud, a DS9 kit set is an image.** `ds9 kit build --push`
  builds the version 3 kits into a cloud template in the Docker
  account, and prints the template's name (`images/tmpl_…`). Today the
  way to build one is `sbx --cloud create --kit …` followed by removing
  the sandbox; the core plan should try `sbx --cloud template load`
  first, since it may skip the sandbox.
- **`ds9/cloud` accepts an image name, plus the bundled `claude` kit
  sent inline.** It never sends DS9's own kits inline, because they are
  version 3 and need a Dockerfile.
- **`ds9/cloud` also accepts small version 2 mixins inline,** for a
  caller with no laptop that needs a file or a setting added at create.
  This is an extra, not the main route.
- **A kit's network rules don't reach an API-made sandbox.** Until S8
  shows a policy that holds, the design's "no open network by default"
  is not true for sandboxes the runner makes through the API. This
  changes something Dylan approved, so it goes on the review page.
- **Build templates on the architecture they will run on, or accept
  arm64 in the cloud.** A template built on this laptop runs as arm64
  there, and it worked.

## sbx and the API see the same sandboxes (2026-11-26)

Spike S7 of `docs/superpowers/plans/2026-11-26-ds9-spikes.md`. Run with
`sbx` 0.54.1 and `@docker/sandboxes` 0.53.0, both signed in to the same
Docker account. Script: `spikes/ts/s7-visibility.mjs`.

**Questions:** does a sandbox that `sbx` moved to the cloud show up in
the API, so the cloud backend can drive it? Can `sbx` see, and move to
this laptop, a sandbox the API made?

**`sbx` to the API** (run twice, the same both times):

```
sbx create --name ds9-s7a claude
sbx move ds9-s7a --to cloud --ttl 1h --on-timeout stop -f --name ds9-s7a
```

The move took 53 s. The API then listed the sandbox, and every call on
it worked:

| Call through the API | Result |
|---|---|
| Run `echo from-api` | exit 0, 1.2 to 1.4 s |
| Renew the timeout | worked, 0.2 s, the expiry moved forward |
| Stop | worked, 53 to 55 s until `stopped` |
| Start | worked, 3 to 4 s until `running` |
| Run again after the start | exit 0 |
| Delete | worked, 0.4 s |

- **Names:** the `sbx` name is the API's `displayName`. The API's own
  `name` is `sandboxes/<id>`, where `<id>` is the `sbx_…` id that
  `sbx move` prints.
- **The moved sandbox has no kits applied** as the API sees it, and runs
  from the template the move made (`images/tmpl_…`, arm64).
- **The move leaves things behind:** the local sandbox, stopped, and a
  cloud template `moved-<name>-…` that outlives the cloud sandbox.

**The API to `sbx`** (run three times):

| Run | How the API made it | Result |
|---|---|---|
| 1 | bundled `claude` kit, no platform named | `sbx --cloud ls` lists it. **The move to local is refused:** `image platform mismatch: cloud sandbox … is linux/amd64, but this host runs sandboxes on linux/arm64 (sandboxes has no CPU emulation)`. |
| 2 | the same, with `platform: { os: "linux", architecture: "arm64" }` | Listed. Moved in 35 s. `/home/agent/s7.txt` reads `from-api`. |
| 3 | as run 2 | The same, 37 s. |

- **The API makes x86_64 sandboxes unless asked,** and one of those can
  never move to an Apple-silicon laptop. Asking for arm64 at create
  works with the bundled kit.
- **`sbx` shows an API-made sandbox with no agent.** After the move the
  local sandbox is a `shell` sandbox, not a `claude` one. Claude is
  still on the path, but the local sandbox has none of `sbx`'s Claude
  credential handling (no `SBX_CRED_…` variable is set). Naming an agent
  at create is refused for a named kit: `A named kit supplies its image
  and agent`.
- **The cloud sandbox keeps running after a move to local.** `sbx` says
  it has no agent and so can't be resumed once it sleeps, and leaves it
  until its timeout. Whoever moves it has to delete it.
- **A move to local also leaves a local template** `moved-<name>-…`.

**Not tested:** whether Claude can sign in and run in the `shell`
sandbox a move to local produces (S5 covers Claude sessions across a
move). A move to local of a sandbox made from a template image rather
than the bundled kit.

### Decision

- **A move to the cloud is `sbx move`, as designed.** The cloud backend
  finds the moved sandbox by its display name and drives it in full.
- **`ds9/cloud` asks for the laptop's architecture at create,** arm64 by
  default. Otherwise a thread started with the laptop off can never
  come home.
- **A move to local is `sbx move`, then DS9 deletes the cloud
  sandbox,** since `sbx` leaves it running.
- **After a move in either direction DS9 removes the `moved-…`
  template** once the sandbox it backs is gone.
- **A sandbox that came from the API arrives on the laptop as a `shell`
  sandbox.** DS9 has to start Claude there itself, with the token in
  the process's environment (S2 part A), since `sbx`'s own Claude
  sign-in handling isn't attached. S5 checks that this holds.

## Kits and a session through a round trip (2026-11-26)

Spikes S4 and S5 of `docs/superpowers/plans/2026-11-26-ds9-spikes.md`.
Run with `sbx` 0.54.1. Script: `spikes/ts/s4-s5-roundtrip.sh`.

**Questions:** do the tailnet kit and a project kit survive a move to
the cloud and back on the built-in `claude` name? After a move, does
`claude --resume <id>` continue the session?

**Method:** a sandbox with three kits on the built-in `claude` name:

```
sbx create --name ds9-s5 claude --kit ./kits/harness --kit ./kits/tailnet --kit ./spikes/ts/kit-marker
```

The marker kit stands in for a project kit. The tailnet kit was not
signed in to the tailnet. The sandbox was moved to the cloud, back to
the laptop, and to the cloud again, with the same checks after each
move. A Claude session was told to remember the word "heliotrope" and
later asked for it with `--resume`. All of it was run twice.

**The 11-25 baseline holds on 0.54.1:** a sandbox with the harness kit
moved to the cloud and back in 1 min 49 s, and `/opt/t3` was there each
time.

**Kits (S4),** the same in both runs:

| | Made locally | After the move to the cloud | After the move back to local | After a second move to the cloud |
|---|---|---|---|---|
| Harness kit: `/opt/t3` | there | there | there | there |
| Tailnet kit: `tailscaled` on the path | there | there | there | there |
| Marker kit: `/opt/ds9-marker` | `marker-1` | `marker-1` | `marker-1` | `marker-1` |
| Marker kit's rule: `example.com` | 200 | 200 | **refused (403)** | **refused** |
| Tailnet kit's rule: `controlplane.tailscale.com` | 302 | 302 | **refused (403)** | not checked |
| A host no kit allows: `example.org` | refused | refused | refused | refused |
| Kit network rules on the sandbox | 16 | | **8** | |

- **A kit's files survive every move.**
- **The network rules of the added kits survive the move to the cloud
  and are lost on the move back to local.** The sandbox comes back with
  only the `claude` agent's own 8 hosts. A later move to the cloud
  carries that smaller set.
- **Putting a rule back works on both sides without a prompt:**
  `sbx policy allow network --sandbox ds9-s5 example.com:443` locally,
  and the same with `--cloud`. `example.com` answered 200 straight
  after.
- **`sbx kit add` is no use for this.** It sees the lost rules as "new
  permissions beyond what this sandbox was granted" and asks a person
  at a terminal to approve. There is no flag to skip the question. It
  also listed the tailnet kit's storage (`/var/lib/tailscale`) as lost.
- **A move to local leaves the cloud sandbox "hibernating"** for up to
  a minute, during which it can't be deleted and the name can't be
  reused. This is the same as on 11-25.
- **`sbx move` refuses when the name is taken on the other side.** The
  copy left behind by the last move has to be removed first.

**The session (S5),** the same in both runs:

| Step | Result |
|---|---|
| Start the session in the cloud sandbox | `ok`, with a `session_id` |
| Move to local, nothing carried by hand | The transcript is there: `~/.claude/projects/-home-agent-workspace/<session id>.jsonl`, 29 lines |
| Move to the cloud again, nothing carried by hand | The transcript is there |
| `claude -p "What word did I ask you to remember?" --resume <id>` in the cloud | `Heliotrope`, the same `session_id` |

- **The Claude folders travel with the sandbox.** On 0.54.1, with the
  built-in `claude` name, `~/.claude/projects` and `~/.claude/sessions`
  arrived on the other side in all four moves without the pack and
  unpack step from `ds9/move.py`. In the first run I packed them as
  well, and they were already there before the unpack.
- **The working folder is the same on both sides**
  (`/home/agent/workspace`), which `--resume` needs, since Claude files
  a session under its working folder.
- **Resume was proven in the cloud only.** On the laptop, Claude could
  not sign in at all, for a reason that has nothing to do with the
  move. See the next part.

**Claude's sign-in in a local sandbox:**

- `sbx` has a stored Anthropic sign-in on this laptop (`sbx secret ls`
  shows `anthropic`, "oauth configured"). It has expired, and Claude
  says it "reached its time limit and cannot be renewed".
- **While that stored sign-in exists, `sbx`'s proxy puts it on every
  request to `api.anthropic.com`,** whatever the sandbox sent. A request
  with a made-up bearer token got the answer "OAuth access token has
  expired", which is the answer for the stored one. So passing the
  `setup-token` token as `CLAUDE_CODE_OAUTH_TOKEN` has no effect
  locally: 401 each time.
- A custom secret scoped to the one sandbox, for `api.anthropic.com`,
  was accepted and made no difference: the stored sign-in still won.
- An `anthropic` service secret scoped to the one sandbox is sent as an
  API key, and Anthropic answers "invalid x-api-key". This is the same
  dead end as part B1 of S2.
- In the cloud there is no stored sign-in, and the token in the
  process's environment works, as in S2 part A.

**Not tested:** `--resume` on the laptop after a move back, because of
the sign-in. Whether the token in the environment works locally once
`sbx` has no stored Anthropic sign-in. The `todos`, `shell-snapshots`
and `statsig` folders, which this short session never made. A session
with tool calls or one that was mid-reply when the move began. The
tailnet kit signed in to the tailnet.

### Decision

- **S4: all three kinds of kit can sit on a sandbox that moves.** Their
  files travel. Their network rules don't come back from the cloud, so
  **after every move DS9 re-applies the rules of each kit it added,
  with `sbx policy allow network --sandbox`** (with `--cloud` on the
  cloud side). DS9 reads the hosts from the kit's own file. It does not
  use `sbx kit add` and it does not need the copy-and-recreate route.
- **S5: an agent continues after a move with `--resume <id>`.** Proven
  into the cloud, twice. The folders travel by themselves on this `sbx`,
  so the pack and unpack step can go. I would keep it as a check
  instead: after a move DS9 looks for the session's transcript, and
  only if it is missing falls back to the carried copy. That costs one
  command and covers an `sbx` that stops carrying them.
- **Before a move DS9 removes the copy on the far side,** and after a
  move to local it waits for the cloud copy to settle and deletes it.
- **Claude in a local sandbox signs in through `sbx`'s stored
  Anthropic sign-in, not through DS9's token.** The two can't be mixed
  while the stored one exists. This is new and it changes "box.agent
  passes the token" for the local backend. It needs Dylan: either he
  signs `sbx` in to Claude again, or the stored sign-in is removed so
  the token route can be tested locally. Until one of those, the local
  half of S5 is open. Closed on 2026-11-27: see "Checks after Dylan's
  answers".

## Network rules on a running sandbox (2026-11-26)

Spike S8 of `docs/superpowers/plans/2026-11-26-ds9-spikes.md`. Run with
`sbx` 0.54.1 and `@docker/sandboxes` 0.53.0, the newest of each.
Scripts: `spikes/ts/s8-network.sh` and `spikes/ts/s8-network.mjs`. Kit:
`spikes/ts/kit-open`.

**Questions:** does the policy log name refused hosts? Does a refused
request wait for an answer or fail at once? Does a rule added for one
sandbox take effect while it runs, and can the API add one with the
laptop off? Does a kit that allows `**` work?

**On the laptop** (run twice on two sandboxes, the same both times):

| Step | Result |
|---|---|
| Request `https://example.org`, which nothing allows | 403, in under a second. It does not wait. `--no-input` makes no difference. |
| `sbx policy log <sandbox> --format json` | Two lists, `allowed` and `blocked`. The blocked entry has `host` (`example.org:443`), `count`, `reason` ("No matching allow rule (default deny)"), `first_seen` and `last_seen`. It is there straight away. |
| `sbx policy approval ls` | The refused request also made a pending approval for `example.org:443` on that sandbox, with the options `allow` and `dismiss`. |
| `sbx policy allow network --sandbox <sandbox> example.org:443` | A rule scoped to that one sandbox. The next request answered 200. No restart. |
| `sbx policy approval respond <id> --option allow`, for a second host | The same effect: a rule scoped to that sandbox, marked as made by an approval. The next request answered 200. |

- **A refused request fails at once.** The approval is a record a person
  can answer afterwards. Nothing holds the request open.
- **Rules added this way go when the sandbox is removed.** So do its
  pending approvals. Nothing was left to clean up.
- **The log is kept by sandbox name.** A new sandbox under a name used
  before starts with the old one's counts.

**Does the rule travel:** no. After `sbx move` to the cloud, the
`example.org` rule added on the laptop was gone and the request was
refused. A file written to `~/.ds9/allowed-hosts` before the move was
there after it.

**In the cloud, through `sbx`** (on the moved sandbox):

| Step | Result |
|---|---|
| Request to a host nothing allows | Refused in about a second. The name doesn't resolve (`curl: (6) Could not resolve host`), where the laptop gives a 403. |
| `sbx --cloud policy log <sandbox> --format json` | The same two lists, but **late**. Empty for the first minute or two, then it showed `example.org` as blocked with a count. |
| `sbx --cloud policy approval ls` | Not supported in the cloud. |
| `sbx --cloud policy allow network --sandbox <sandbox> example.org:443` | Worked. The next request answered 200. No restart. |

**In the cloud, through the API:**

| Question | Answer |
|---|---|
| Can the API read one sandbox's refused hosts? | Yes: `sandbox.networkPolicies.logs.all()`. Each entry has `resource`, `decision` (`allowed` or `blocked`), `count` and `reason`. It lags by a minute or two, like `sbx`'s view. `sandbox.networkPolicies.get()` gives the rules in force and where each came from (kit, attached, and so on). |
| Do rules given at create hold? | Yes. `network: { policies: [{ mode: "denyAll", allowNetworks: [...] }] }` made a sandbox that reached the listed hosts and the `claude` kit's own, and nothing else. |
| Why were API-made sandboxes open in S3? | The Docker account has two default policies, "Balanced" and "Open". "Open" allows `**` and applies to every sandbox that names no policy of its own. A sandbox created with a policy is deny-all. |
| Can the API change the rules of a running sandbox? | **Not while it runs.** `sbx` does it with a call named `UpdateNetworkPolicy`, which the SDK does not have. The SDK's own update call changes the display name only. |
| Is there any API route with the laptop off? | Yes, with a restart. A sandbox created with rules gets its own policy in the account ("sandbox sbx_… network policy 1"). `client.governance.policies.update` on it was accepted in 0.1 s. The running sandbox did not pick it up in two minutes. After a stop and a start through the API (51 s and 14 s) the new host answered 200. |
| Does that work for a sandbox `sbx` moved to the cloud? | No. A moved sandbox has no policy of its own in the account. Its rules are "attached" and only `sbx` can change them. |

- **The sandbox's own policies are removed with the sandbox.**

**The open kit** (run twice): `kit-open` is a mixin whose network policy
allows `**`. A sandbox made with it reached `example.org` and
`example.net`, both 200. `sbx policy log` listed both as allowed, with
counts, which is what `ds9 net save` would read.

**Not tested:** the open kit in the cloud. Launching a new sandbox from a
snapshot with different rules, which the API's types allow and which
would be another laptop-off route. Calling `UpdateNetworkPolicy`
directly. A rule for a port other than 443, and wildcard hosts other
than `**`.

### Decision

- **`box.network.blocked()`** reads `sbx policy log <name> --format json`
  on the laptop and `sandbox.networkPolicies.logs` through the API in
  the cloud. Both give host, count and reason. The cloud answer can be
  a minute or two old, and the docs for it say so.
- **A refused request fails at once, so the agent tries again** after
  the host is allowed. DS9 does not need to expose pending approvals.
  On the laptop DS9 may answer one as a second way to allow a host, but
  `sbx policy allow` does the same and also works in the cloud, so DS9
  uses that one command for both.
- **`box.network.allow()`** on the laptop, and in the cloud while the
  laptop is on, is `sbx policy allow network --sandbox` (with `--cloud`
  there). It takes effect at once on both sides.
- **With the laptop off, allowing a host needs a restart of the
  sandbox,** and only works for a sandbox the API made with rules. The
  runner edits the sandbox's policy, stops it, starts it, and resumes
  the agent with `--resume`. That is about a minute and it interrupts
  whatever was running. **This is a limit on the assistant's "allow
  from any client"**, and it goes to Dylan.
- **`ds9/cloud` always creates with a deny-all policy** that lists the
  hosts from the kits and from `.ds9/sandbox.json`. That closes the
  open network S3 found. `network: "open"` in the cloud is the one case
  that names no policy.
- **Rules don't travel in either direction** (S4 found the kit rules
  lost coming back; this spike found added rules lost going out). After
  every move DS9 re-applies the full list. `~/.ds9/allowed-hosts`
  travels and is where DS9 keeps the hosts added while running, as the
  design says.
- **`kit-open` becomes the open-network kit** for the laptop.
  (Changed the same day: see "Follow-up checks after the review"
  below. DS9 uses one `**` rule, and the last three points here are
  replaced by that section's decisions.)

## Follow-up checks after the review (2026-11-26)

The final review of the spikes found claims with no run behind them.
These checks settle them. `sbx` 0.54.1, SDK 0.53.0, arm64.

### Method

- **Laptop:** `spikes/ts/s9-followup.sh`, on a sandbox made from the
  bare `claude` agent with no kits. A listener bound to `127.0.0.1` on
  the laptop, serving an empty folder, stood in for "a service on the
  laptop".
- **Cloud:** new modes in `spikes/ts/s8-network.mjs` (`allow-restart`,
  `allow-keep`, `restart`, `probe`, `rm`), on sandboxes the API made
  with a deny-all policy that allowed `example.com:443`.

### Results

**Laptop:**

| Check | Result |
|---|---|
| A new sandbox with no rules added | Reached `github.com` and `api.github.com` (200). `example.org` was refused (403). |
| `sbx policy allow network --sandbox <box> a:443 b:443` | **Refused:** "unexpected second argument". Nothing was added. |
| The same with one argument, `a:443,b:443` | Two rules added. Both hosts answered 200. |
| `sbx policy allow network --sandbox <box> '**'` | One rule, `** [tcp]`. Any host answered 200, on port 443 and port 80. |
| Stop the sandbox, start it | The `**` rule was still in force. |
| `sbx policy ls --source local --format json` | An object, `{"rules": [...]}`. A sandbox's rule has `"applies_to": "sandbox:<name>"`, `"scope": "sandbox:<name>"`, `"sandbox_id": "<name>"`, `"decision": "allow"`, `"resources": ["**"]`, `"actions": ["net:connect:tcp"]`. A global rule has `"applies_to": "all"`. |
| The rules after `sbx rm` | Gone. |
| **From the open sandbox, the laptop's own loopback listener** (`http://host.docker.internal:<port>`) | **Reached: 200.** The log lists it as `localhost:<port>`. |
| The laptop's address on the home network, same port | The proxy forwarded the request (it answered 502 only because the listener was loopback-only). The log lists it as allowed. |
| `sbx policy deny network --sandbox <box> localhost,host.docker.internal` | The loopback listener then answered 403, "Denied by local rule". Other hosts still answered 200. |
| A UDP query to `8.8.8.8:53` from the open sandbox | Refused: "Direct UDP connections not allowed". Adding `--protocol tcp,udp '**'` made a `** [udp]` rule and the query was still refused. |

**Cloud:**

| Check | Result |
|---|---|
| `sbx --cloud policy allow network --sandbox <box> a:443,b:443` on a sandbox the API made | Worked at once, for both hosts. (S8 had tried this only on a sandbox `sbx` moved.) |
| **The hosts that sandbox had before** | **Gone.** The host allowed at create and the `claude` kit's own hosts, `api.anthropic.com` among them, stopped resolving straight away. `sbx`'s allow replaces the rules an API-made sandbox was created with. Seen on two sandboxes. |
| A second `sbx` allow | Adds to the first. |
| `sandbox.networkPolicies.get()` after an `sbx` allow | Fails from then on (`failedPrecondition`). The policy log still reads. |
| Read the rules through the API first, then give `sbx` the old hosts and the new one together (`allow-keep`) | Everything kept working: the create-time host, the new host and `api.anthropic.com`. Run twice. Still true after a stop and a start. |
| The laptop-off route, by script: add the host to the sandbox's "network policy 1", stop, start (`allow-restart`) | Worked: the new host and the old one answered 200. Stop took 49 s, start 3 s. With the first run in S8 that is twice. |
| The same on "network policy 2", which holds the kit's hosts | Accepted, and the host was still refused after the restart. |
| The same after `sbx` had changed the sandbox's rules | Did not work, and a create-time host was refused afterwards. |
| `sandbox.files.write` and `read` | Work, for a path with a space and for 3 MiB (0.8 s). `read` throws above 1 MiB unless `maxBytes` is passed. |
| `processes.run` with 2 MB of output | Cut at 1 MiB with `incomplete: true`. With `maxOutputBytes` set higher it was whole. |
| `workingDir`, `resources: {cpus, memoryMib}` and `labels` at create | Accepted, and the labels read back. |
| Leftovers | None: no sandbox, no template, and no per-sandbox policy in the account. |

### Not tested

- A deny rule for the home network's address ranges by CIDR.
- Whether the deny rule for `localhost` gets in the way of a program in
  the sandbox calling its own `localhost`. The core plan's live suite
  checks it.
- Calling `UpdateNetworkPolicy`, the call `sbx` uses, directly.
- Whether `github.com` is reachable from a restricted cloud sandbox. Its
  kit lists only Anthropic's hosts, so it should not be.

### Decision

- **Several hosts go to `sbx policy allow` as one comma-separated
  argument.**
- **An open sandbox on the laptop gets two rules:** allow `**`, and deny
  `localhost,host.docker.internal`. Open means every host on the
  internet over TCP. It does not mean the laptop's own services. This
  replaces "`kit-open` becomes the open-network kit". Other machines on
  the home network stay reachable. Dylan chose to leave that open
  (2026-11-27).
- **"Open" is TCP.** `sbx` does not let a sandbox send UDP directly.
- **Before DS9 allows a host with `sbx` on a cloud sandbox, it reads
  the sandbox's rules through the API and sends them along.** If the
  API can't read them, `sbx` already owns the rules and DS9 sends only
  the new host.
- **The laptop-off route works only on "network policy 1" of a sandbox
  whose rules `sbx` has never changed.** Otherwise DS9 says it can't.
- **DS9 raises the API's output and file limits** and reports output
  that was cut.
- **A restricted sandbox that clones a repo gets `github.com:443`
  added to its list.**
- **`~/.ds9/allowed-hosts` is dropped.** A program in the sandbox can
  write to it, so DS9 can't treat it as rules. Before a move DS9 reads
  the rules from outside the sandbox (`sbx policy ls` on the laptop,
  `networkPolicies.get()` in the cloud) and applies those afterwards.

## Checks after Dylan's answers (2026-11-27)

Dylan answered the eight items on the review page. Two answers needed a
check on the laptop: "remove `sbx`'s Claude sign-in and test the
token", and his question whether one port on the laptop can be opened
to a sandbox while the rest stays closed.

### Method

A local sandbox `ds9-s9` from the bare `claude` agent, 2 CPUs and 4 GB,
made and removed several times. Two test listeners on the laptop's
`127.0.0.1`, ports 18801 and 18802. `spikes/ts/s9-followup.sh` for the
create and open steps, `spikes/ts/s4-s5-roundtrip.sh` with
`NAME=ds9-s9` for the session, pack, move and unpack steps, and plain
`sbx policy` commands for the rules. `sbx` 0.54.1.

### Results

**One laptop port.**

| Sandbox | Rules added | Port 18801 | Port 18802 |
|---|---|---|---|
| Open | allow `**` | 200 | 200 |
| Open | then deny `localhost,host.docker.internal` | 403 | 403 |
| Open | then allow `localhost:18801,host.docker.internal:18801` | 403 | 403 |
| Restricted | none | 403 | not asked |
| Restricted | allow `localhost:18801` | 200 | 403 |

- A deny beats an allow in the same sandbox, whichever is narrower.
  `sbx policy allow network --help` says the same.
- `sbx` refuses the patterns `**.*`, `*.*` and `**.**`, so there is no
  rule that means "every host except `localhost`".
- The request named `host.docker.internal` and the rule named
  `localhost`. The log shows the request as `localhost:<port>`.
- The restricted sandbox still could not reach `example.org`.

**Claude on the token in a local sandbox.**

- `sbx secret rm anthropic -f` removed the stored sign-in. `sbx secret
  ls` then lists only `github`.
- A new sandbox has `SBX_CRED_ANTHROPIC_MODE=none`.
- `claude -p` with the token in `CLAUDE_CODE_OAUTH_TOKEN`, passed with
  `sbx exec -e`, answered `ok` in 1.1 s.

**The laptop half of S5.**

| Step | Result |
|---|---|
| Start a session on the laptop ("remember the word heliotrope") | `ok`; the transcript has 29 lines |
| Pack, `sbx move --to cloud` | 40 s |
| Resume in the cloud with `--resume <id>` | "Heliotrope." |
| Pack, remove the stopped laptop copy, `sbx move --to local` | 38 s |
| Resume on the laptop | "Heliotrope."; the transcript has 43 lines; `aarch64` |

The transcript was already at its path on each side before the unpack
ran, as in S5.

### Not tested

- Claude on the laptop in a sandbox the API made, which arrives as a
  `shell` sandbox.
- A session with tool calls, or one that was mid-reply when the move
  began.
- A deny rule for the home network's address ranges. Dylan chose to
  leave the home network open, so DS9 does not need one.

### Decision

- **The Claude token goes in the agent process's environment on both
  sides.** Dylan chose that route only. DS9 stores no Claude secret
  with Docker.
- **`sbx` must have no stored Claude sign-in on the laptop.** DS9
  checks before the first local agent run and says how to remove one.
- **A sandbox that needs a service on the laptop is restricted, with
  `localhost:<port>` in its allow list.** DS9 refuses a `localhost`
  host on an open laptop sandbox, because the deny rule would silently
  win.
- **S5 is closed for sandboxes the laptop made.**

## Cloud network mode as `list` reads it (2026-11-27)

Checked by the live suite (`ds9-live-` sandboxes, made and removed by the
tests), printing `networkPolicies.get().effective` for each case.

- **Open sandbox.** `mode` is `"denyAll"`, and `allowNetworks` starts with
  `{"layer":"default","network":"**"}` (the account's Open default), then
  the agent's `layer:"kit"` hosts. DS9 reads the `**` entry as open.
- **Restricted sandbox (`--restricted --allow example.com`).** `mode` is
  `"denyAll"`, and `allowNetworks` has `{"layer":"attached","network":"example.com:443"}`
  and the kit hosts. No `**` entry, so `list` shows `restricted`.
- **Restricted, after an allow through the API (restart).** Same, with
  `{"layer":"attached","network":"example.org:443"}` added. `list` shows
  `restricted`.
- **Restricted, after an allow through `sbx`.** The API refuses
  `networkPolicies.get()` with HTTP 409 `failedPrecondition`, and the
  governance policies still show only the hosts the sandbox was made with.
  `list` therefore leaves the network blank. It is never shown as open.
- **An empty `storage.secrets` list is refused on create** (400,
  `features.stored_secrets.secrets: repeated.min_items`), so DS9 leaves
  `storage` out when there are no secrets.

## Interrupts, checked live (2026-11-27)

`ds9t run` and `ds9t create` were started in their own process group
and sent a real signal at a known moment. A signal to the whole group
is what Ctrl-C in a terminal does.

| Case | Result |
|---|---|
| Local `run`, Ctrl-C while the command runs | exit 130, `Removed <name>`, no sandbox left |
| Local `run`, Ctrl-C while `sbx create` runs | exit 130, `Removed <name>`, no sandbox left |
| Local `run`, SIGTERM to `ds9` alone while the command runs | exit 130, `Removed <name>`, no sandbox left |
| Local `create --name`, Ctrl-C while `sbx create` runs | exit 130, `interrupted before a sandbox was made`, no sandbox left |
| Local `run --keep`, Ctrl-C while the command runs | exit 130, `<name> is still there`, and it is |
| Cloud `run`, SIGINT while the command runs | exit 130, `Removed <name>`, no sandbox left |

What `sbx` itself does, which DS9 has to live with:

- `sbx ls` shows a new sandbox as running several seconds before
  `sbx create` returns.
- Ctrl-C in a terminal reaches the `sbx create` child and kills it.
  Killed early, no sandbox is made. Killed late, one can exist.
- **A killed `sbx create` can leave a kit policy behind.** After three
  of these runs, `sbx policy ls` still lists a `kit` policy for a
  sandbox that no longer exists (`sandbox:ds9-box-…`, 8 allow rules
  each). `sbx policy rm` refuses them: "managed by a kit and is
  recreated at sandbox create". `sbx rm` on the name says the sandbox
  is not found. They apply to a name nothing uses, so they do nothing.
  A way to avoid them would be to start `sbx create` in its own process
  group, so that Ctrl-C doesn't reach it, let it finish, and then
  remove the sandbox. Not done.

## Checks for the agent and move plan (2026-11-27)

Run on 2026-11-28 for Task 1 of
`docs/superpowers/plans/2026-11-27-ds9-agent-and-move.md`. `sbx` 0.54.1,
SDK 0.53.0, arm64. The scripts are `spikes/ts/s10-step3.sh` (the `sbx`
half) and `spikes/ts/s10-step3.mjs` (the API half). Every sandbox was
named `ds9-live-c<n>` and removed afterwards by name.

### C1: a process started through `sbx exec` on the laptop

- `sbx exec <box> -- sh -c 'nohup "$@" >/dev/null 2>&1 </dev/null &' ds9-spawn sh -c 'sleep 90; …'`
  returned in under a second, and the process was running inside.
- **It did not finish.** A local sandbox with no `sbx exec` attached
  stops by itself. Timed: the sandbox was `stopped` 32 seconds after the
  last `sbx exec` ended. The process died with it, and its file was
  never written.
- **The fallback works.** A detached `sbx exec` on the laptop
  (`spawn(..., { detached: true, stdio: "ignore" })`, then `unref()`),
  left running after the Node process that started it had exited, kept
  the sandbox running for the whole 150 seconds, and the command
  finished and wrote its file.
- Killing that `sbx exec` on the laptop does not kill the process in the
  sandbox at once: it was still alive a second later. It dies when the
  sandbox stops, about 30 seconds on.
- The boot id (`/proc/sys/kernel/random/boot_id`) changes when a local
  sandbox stops and starts, and after a move.
- `sbx exec` on a stopped local sandbox starts it first.
- The kit capability `com.docker.sandbox/long-running@1` (in
  `kits/tailnet/tailnet.yaml`) is what keeps a local sandbox running
  with nothing attached. A sandbox made without that kit has no such
  thing. Not tested here.

### C2: a process started through the API

`sandbox.processes.start({ args, label: "ds9" })` returned in 879 ms
with the process `running`. The Node process then exited. From a new
process 84 seconds later, the file the command wrote after its
`sleep 60` was there, and the API listed the process as `exited`, exit
code 0. `effectiveFeatures.outputRetention` is
`{"minBytes":"8388608","minDuration":"60s"}`.

### C3: the Claude CLI's stream-json output

Run in a cloud sandbox and in a local one, with the token in the one
process's environment: `claude -p --output-format stream-json --verbose
--permission-mode bypassPermissions [--model claude-haiku-5-5]
[--effort low] -- "<prompt>"`.

- Four lines each time, each a JSON object with `type` and
  `session_id`: `system` (subtype `init`), `assistant`,
  `rate_limit_event`, `result` (subtype `success`).
- **The first line has a `model` field.** Its other fields include
  `session_id`, `cwd`, `permissionMode`, `tools`, `claude_code_version`.
- The `result` line has `result`, `session_id`, `is_error`, and also
  `subtype`, `stop_reason`, `num_turns`, `duration_ms`, `total_cost_usd`,
  `usage`, `modelUsage`, `api_error_status`, `permission_denials`.
- **`--` before the prompt is accepted,** and a prompt of `- say pong`
  after it is read as a prompt (the reply was "pong").
- `--effort low` is accepted.
- **With no `--model`, the run works.** The model was
  `claude-sonnet-5-5` on both sides with the token in the environment.
- With stdin not closed the CLI prints "no stdin data received in 3s"
  on stderr and waits those three seconds. With `< /dev/null` it does
  not.

### C4: `sbx secret ls --service anthropic -q`

With no Claude sign-in stored: exit code 0, nothing on stdout, nothing
on stderr.

### C5: an explicit "open" rule at a cloud create

`network: { policies: [{ mode: "denyAll", allowNetworks: ["**"] }] }`
on a create through the API:

- accepted;
- `curl https://example.org` in the sandbox gave 200;
- `ds9 ls` showed it as open;
- `ds9 net allow <box> example.com --cloud` succeeded, and example.org
  and example.com both gave 200 afterwards.

After that allow, `ds9 ls` shows the network as blank, as it does for
any cloud sandbox whose rules `sbx` has changed (see "Cloud network mode
as `list` reads it"). `sbx --cloud policy ls` still lists `**`.

### C6: a round trip with `sbx move`

An open local sandbox made with `ds9 create --name ds9-live-c6`.

To the cloud (`sbx move ds9-live-c6 --to cloud --ttl 1h --on-timeout
stop -f --name ds9-live-c6`, stdin closed): 44 seconds.

- **The local copy stays, `stopped`.** `sbx` says "Network rules you
  added locally are not copied to the cloud sandbox" and "The sandbox's
  kit network rules will be applied".
- **The open sandbox arrived restricted.** `curl https://example.org`
  and `https://github.com` both failed. It did not take the account's
  Open default.
- `sbx --cloud policy ls ds9-live-c6 --format json` prints one object:
  `{"mode": "deny-all", "allow_networks": ["api.anthropic.com:443", …],
  "deny_networks": []}`. The eight hosts are the `claude` kit's.
- `sbx --cloud policy allow network --sandbox ds9-live-c6 '**'` was
  accepted. example.org then gave 200, the listing gained `"**"`, and
  `ds9 ls` showed the cloud copy as open.
- The cloud row of `sbx --cloud ls --json`: `{name, id: "sbx_…", agent,
  status: "running", cpus, memory_mib, template: "tmpl_…", created_at,
  expires_at}`.
- The move made a cloud template. A row of `sbx --cloud template ls
  --json`: `{"id": "tmpl_…", "name": "moved-ds9-live-c6-576b9d4c",
  "status": "completed", "source": "image", "total_size_bytes": 2361,
  "created_at": "2026-11-28T21:00:10.674932Z"}`. It made no template on
  the laptop.

Back to the laptop (`sbx move ds9-live-c6 --to local -f --name
ds9-live-c6`):

- **With the stopped local copy still there, the move is refused at
  once:** `local sandbox "ds9-live-c6" already exists; choose a
  different --name`. Nothing changed.
- With that copy removed: 36 seconds. The cloud copy was `stopping`
  for about 45 seconds and then `stopped`. It is not removed.
- **The arrival was restricted again,** and `stopped` by the time it
  was listed: example.org gave 403, and github.com, which `sbx` allows
  everywhere, gave 200. Its only rule on the laptop is the kit's row
  (`name: "kit:ds9-live-c6"`, `applies_to: "sandbox:ds9-live-c6"`,
  `decision: "allow"`, `editable: false`). The `**` allowed in the
  cloud did not come back.
- On the laptop `sbx policy ls --format json` is `{"rules": [...]}`.
  An open sandbox made by `ds9 create` has four rows: the kit's allow
  row, an allow row with `resources: ["**"]`, and two deny rows
  (`localhost`, `host.docker.internal`).
- The move made a template on the laptop:
  `{"id": "sha256:…", "repository":
  "docker.io/library/moved-ds9-live-c6-551ae821", "tag": "latest",
  "digest": "sha256:…", "flavor": "claude", "created_at": …, "size": …}`.
- A marker file in `/home/agent` survived both moves.
- Claude ran in the sandbox after the round trip (the C3 command, all
  four ways).

Removing templates whose sandbox is gone:

- `sbx --cloud template rm --force tmpl_…` removed the cloud one.
- `sbx template rm --force docker.io/library/moved-…:latest` removed a
  local one.

### C7: a sandbox the API made, moved to the laptop

`ds9 create --cloud --name ds9-live-c7` (arm64, base `claude`), then
`sbx move ds9-live-c7 --to local -f --name ds9-live-c7`: 40 seconds.

- `sbx ls --json` shows the arrival with `agent: "shell"`.
- **Claude ran in it:** the C3 command gave "pong" with the token in
  the environment.
- `sbx` did not stop the cloud copy: "cloud source sandbox … has no
  agent, so it can't currently be resumed once hibernated; leaving it
  running until its TTL expires". It has to be removed.

### C8: renewing a cloud sandbox's time limit

A cloud sandbox made with a 10 minute limit and `onTimeout: "stop"`.
Its `effectiveFeatures.timeouts` is `{"autoResume": true, "expiresAt":
…, "initialTimeout": "600s", "onTimeout": "stop", "resumeTimeout":
"600s"}`.

- **A renewal is counted from now.** `renewTimeout({ timeoutMs: 30
  minutes })` moved `expiresAt` to 30 minutes from the call, not 40.
- **A renewal can't shorten the limit.** 5 minutes, with 30 left, was
  refused: HTTP 409, `failedPrecondition`.
- 23 hours, a minute after the create, was accepted.
- 24 hours and 25 hours were refused. The SDK's error message is only
  `failedPrecondition`. The server's words are in
  `error.decoded.raw.message`: `timeout must not exceed 86400 seconds`.
- The API gives no account-wide default or maximum limit to read.
- **A stopped cloud sandbox does not start by itself for a run.**
  `processes.run` on it failed with `ResourceWaitError: The endpoint is
  not ready`, whatever `autoResume` says.
- `onTimeout: "keep"` and `"restart"` are refused with a 2 minute or 5
  minute limit (`features.timeouts: timeouts.keep_initial_minimum`).
  Both are accepted with 60 minutes, and a sandbox asked for with
  `"keep"` reads back as `onTimeout: "restart"`. `sbx`'s help says
  restart "keeps it running by stopping and immediately starting it"
  and needs a limit of at least an hour.
- **At the limit, a `keep` or `restart` sandbox is not stopped, and its
  limit moves 24 hours ahead.** Two sandboxes, one asked for with each
  word, both with a 60 minute limit ending near 21:58 UTC. Looked at 3
  minutes and 10 minutes after the limit (`s10-step3.mjs c8-look`):
  - Both were `running`.
  - `expiresAt` had moved to the same time on the next day, 24 hours
    after the first limit. `initialTimeout` still read `3600s` and
    `onTimeout` read `restart`.
  - The boot id was the one recorded at the start, and `uptime` showed
    one unbroken hour and 8 minutes. So nothing was stopped and started
    at the limit, whatever `sbx`'s help says.
- **Not shown: a process alive across the limit.** The test run was a
  20 minute `sleep`, which had ended by itself before the limit. With
  no restart of the machine, a process would have had nothing to end
  it. Whether the sandbox is kept past the second limit, a day later,
  was not tested.
- Both sandboxes were removed after the second look. A sandbox made
  this way does not end by itself, so something has to remove it.

### Decisions for the plan

| Id | Measured | What the plan does |
|---|---|---|
| C1 | **No.** `sbx exec` returns at once, but the sandbox stops about 30 seconds later and the process dies. A detached `sbx exec` on the laptop keeps the sandbox running until the command ends. | Task 2 uses its fallback: `SbxBackend.spawn` starts `sbx exec … -- <argv>` without the `nohup` wrapper as a detached process on the laptop (`spawnDetached` in `src/proc.ts`). A local run ends if that process is killed and the sandbox then stops. Because a stopped sandbox is the idle state of every local sandbox, the "start it first" refusal of `box.start`, `box.process`, `box.processes`, `box.agent` and `box.agentRun` applies to cloud sandboxes only; on the laptop `sbx exec` starts the sandbox, as `ds9 exec` already does. |
| C2 | Yes. | `sdkApi.spawn` is as Task 2 writes it. |
| C3 | The parser's assumptions hold. `--` is accepted. The first line has `model`. No `--model` works. | Task 3 as written. `AgentStatus.model` is the first line's `model`, and Task 4 prints `ds9: model <model>`. |
| C4 | Exit 0 and nothing printed with no sign-in. | Task 3's check as written: exit 0 with a non-empty output means a sign-in is stored. |
| C5 | All four yes. | Steps 4 to 7 of Task 1 are done: an open cloud sandbox asks for `**` by rule. |
| C6 | An open sandbox arrives restricted to its kits' hosts, on both sides. `'**'` is accepted in the cloud. The far side must have no sandbox of that name. The listings and template rows are above. | Task 5 parses `{"rules": [...]}` on the laptop and `{mode, allow_networks, deny_networks}` in the cloud. Task 5's cloud `restore` sends `**` for an open sandbox. Task 7 uses the statuses (`stopped` local source at once; `stopping` for about 45 seconds for an `sbx`-made cloud source; an API-made cloud source left `running`), an arrival that may be `stopped`, and the two removal commands. A restricted sandbox arriving open was not seen; the check for it stays. |
| C7 | Works. | Nothing more: Task 7 adds no warning for a `shell` arrival. |
| C8 | Counted from now, never shorter, at most 86400 seconds, and not past 24 hours from the create. The refusal's words are in `decoded.raw.message`. | Tasks 3 and 8 renew as written, and only when the limit is sooner than what they want. `sdkApi.renew`'s error carries the server's message. `keep` and `restart` are recorded and used by no task: at the limit they keep the sandbox running and move the limit a day ahead, which may be the way to a run that outlives 24 hours with the laptop off. That is a question for Dylan, not part of this plan. |

## What the live suite measured for agent and move (2026-11-28)

`npm run test:live` now has 19 tests. They ran twice against real
sandboxes on the laptop and in the cloud, about 13 minutes each time. The
first run passed 17 and failed 2. The second, after the fixes below,
passed all 19. Afterwards no sandbox and no template named `ds9-live-`
was left on either side.

### What failed, and why

- **A process label can be used once in a cloud sandbox.** The second
  `box.start` in one cloud sandbox failed with HTTP 409 `alreadyExists`.
  Checked alone (`spikes/ts/s10-step3.mjs c9-label`, six starts in one
  sandbox):
  - The first start with the label `ds9` worked.
  - A second with `ds9` was refused, while the first was going and again
    after it had ended.
  - A start with no label worked, twice. The cloud gives it the process's
    own name as its label.
  - Starts with `ds9-a` and `ds9-b` worked.

  DS9 gave every cloud process the label `ds9`, so only the first run in a
  cloud sandbox could start. A second `ds9 agent`, which is what a resume
  is, would have failed. The unit tests could not show it: the fake takes
  any label. Each run's label is now `ds9-<run id>`.
- **The sweep never looked at a live sandbox.** The live names are
  `ds9-live-` and four characters. That is the shape the sweep leaves to
  the Python sweep. The renewal test failed with no actions, and the dry
  run test passed for the wrong reason. Both now use five characters.

### What held

- **A run's record in the cloud.** `box.start` through the API writes
  `meta.json` into the run's folder, whose mode is 0700, and the file names
  the run. This is the record that was empty before it was written as a
  file.
- **Input to a cloud sandbox.** `sbx --cloud exec -i` passes stdin: `cat`
  gave back the line it was sent.
- **A cloud process outlives its client.** One client started it. A second
  client found it by its id, read its output in pages while it ran, and got
  exit 0. A `sleep 300` given `TERM` ended with exit 143. The same on the
  laptop.
- **An agent run.** On the laptop a second run with `resume` kept the
  session id and knew what the first had replied. In the cloud a run
  started with `--detach` was picked up by `ds9 agent attach` in a new
  process, with the result and the session id.
- **A session through two moves.** A session was told a word on the
  laptop. After `ds9 move --to cloud` a resumed run gave the word back,
  with the same session id. After `ds9 move --to local` it did again. After
  each move `ds9 ls` showed one sandbox of the name, on the right side, and
  open. One round trip took about 3 minutes with its four agent runs.
- **A restricted sandbox through two moves.** Made with
  `--restricted --allow example.com`. In the cloud and back on the laptop
  `https://example.com` answered 200 and `https://example.org` was refused.
- **A run across a move.** A `sleep 300` run was listed under
  `interrupted` and read `lost` in the cloud, from the box the move
  returned and from a new client.
- **Renewals.** A cloud sandbox made with `--ttl 30m` had about 2 hours
  left after `ds9 agent --detach --ttl 2h`. With that run going and the
  sweep told to renew under 3 hours, the sweep renewed it to about 8.
- **No model.** `ds9 agent` with no `--model` and no `DS9_AGENT_MODEL`
  gave a result, and `agent status --json` named the model.
- **The tailnet layer.** `ds9 create --tailnet` made a sandbox whose
  `tailscale status` read `Running`, with one node on the tailnet.
  `ds9 serve` gave a URL that answered 200 from the laptop within 90
  seconds. After `ds9 rm` the tailnet had no node of that name, and `rm`
  gave no warning.

### Also seen

- **A move leaves one template on the side the sandbox arrives on.**
  `moved-<name>-<id>` stays there after the move, and removing the sandbox
  does not remove it. The side the sandbox left had none. The tests removed
  theirs. The sweep removes such a template once it is an hour old and no
  sandbox of that name is on that side. So it stays as long as the sandbox
  does.
- **`gh` in a sandbox on the laptop is installed and signed in.**
  `gh auth status` and `gh api user` both exit 0 (only the exit codes were
  read). In a cloud sandbox made with `--secret github` this was not
  measured.

### Checked by Dylan (2026-11-29)

- **Closing the laptop during a cloud run works.** The session that ran the
  checks above runs on the laptop, so it could not sleep it. Dylan did it by
  hand: `ds9 agent <box> "<a task of about three minutes>" --cloud --detach`,
  the laptop asleep for five minutes, then
  `ds9 agent attach <box> <run> --cloud` after waking it. He reported that it
  worked. Only his word was recorded, not the output.

### Not tested

- A run that reaches the 24-hour ceiling, and whether a sandbox started
  after it gets a new limit.

## After the whole-branch review (2026-11-28)

Measured live while checking the review's findings. Each fix after the
review rests on these.

- **An arrival gets a new creation time.** A sandbox made on the laptop at
  23:44:42Z read `createdAt` 23:45:50Z in the cloud after `ds9 move --to
  cloud`, and 23:46:38Z on the laptop after `ds9 move --to local`. So of two
  copies, the one with the later `createdAt` is the one a move made last.
- **A laptop sandbox reads `stopped` whenever nothing is attached to it.**
  After the move back, the laptop arrival read `stopped` within seconds. On
  the laptop `stopped` means idle, not left behind.
- **`sbx move --to local` leaves a cloud source that the API made running**
  (C6, C7). `sbx move --to cloud` stops the laptop source at once.
- **Secrets do not travel with a move.** `sbx move --help` says so, and it
  has no flag to attach one. In a sandbox on the laptop `gh auth status` and
  `gh api user` exit 0. In the same sandbox after a move to the cloud they
  exit 1 and 4. So a sandbox that reached the cloud by a move can't push,
  and neither can the backup that `ds9 rm --cloud` and `ds9 move --to local`
  run in it.

## A secret for a sandbox already in the cloud (2026-11-29)

Dylan asked for a way to give a sandbox that was moved to the cloud a GitHub
token. Script: `spikes/ts/s11-secret-after-move.mjs`. One throwaway sandbox,
`ds9-live-s11ab`, made on the laptop and moved with
`ds9 move --to cloud --ttl 1h --no-backup` (70 seconds).

Read from the API's types (`@docker/sandboxes` 0.53.0):

- **The API's update of a sandbox takes a display name and nothing else.** A
  secret can't be added to a sandbox that exists.
- **A snapshot can be taken of a cloud sandbox, and a new sandbox started
  from it with overrides:** environment, network policies, labels, time limit
  and stored secrets.

Measured:

- **The Docker cloud account has one stored secret, `docker`.** There is no
  `github` secret. So `ds9 create --cloud --secret github` is refused today
  (`no secret named github in the Docker account`), and no cloud sandbox can
  push, moved or not. `docs/setup.md` has the command that stores one:
  `gh auth token | sbx --cloud secret set github`. That is Dylan's to run.
- **A snapshot of the moved sandbox was ready after 25 seconds.** Capture
  mode `disk`, 3.9 MB. The source stayed `running`.
- **A new sandbox from that snapshot, with a stored secret, was running after
  4 seconds.** The secret given was `docker`, the only one there is. The new
  sandbox's features list it under `storedSecrets`. The moved sandbox's
  features have no `storedSecrets` at all.
- **The files are kept.** A marker file written in the moved sandbox was read
  in the new one. The home folder listed the same, `.claude` and `.ds9`
  included.
- **The new sandbox gets its own time limit,** one hour from its start, the
  same length as its source's.
- **`gh` in the new sandbox was still signed out** (`gh auth status` 1,
  `gh api user` 4), as it must be: the secret attached was not a GitHub one.

Not tested:

- `gh` and `git push` in a sandbox started from a snapshot with a `github`
  secret. There is none to attach.
- `gh` in a cloud sandbox made with `--secret github`, for the same reason.
- The network rules of a sandbox started from a snapshot, and whether the API
  can change them (it made the sandbox, so it should have its own policy).
- Giving the new sandbox its source's name. Two cloud sandboxes can't share
  one, so the new one is renamed after the first is removed, or made after
  it. Whether a snapshot outlives its sandbox was not checked.
- A Claude session across the snapshot. The files are there, so it should
  resume as it does after a move.

Left behind and removed: both sandboxes, the snapshot, and the cloud template
`moved-ds9-live-s11ab-efa4edeb`.

### After Dylan stored the secret (2026-11-29, later)

Dylan ran `gh auth token | sbx --cloud secret set github`. The same script,
more stages. Of `gh` and `git` only the exit codes were read.

- **The stored secret's display name is `docker-sbx:github`.** Its service
  type is `github` and its type is `token`. `ds9 create --cloud --secret
  github` looks for a display name equal to `github` (read in
  `src/cloud/backend.ts`), so it would not find it.
- **A sandbox the API makes with that secret is signed in.** `gh auth
  status` 0, `gh api user` 0. Its features list the secret.
- **A sandbox the API makes with no secret is signed out.** 1 and 4.
- **A sandbox moved to the cloud is signed in, with nothing done to it.**
  Two sandboxes, `ds9-live-s11cd` and `ds9-live-s11ef`, each moved with `ds9
  move --to cloud`: `gh auth status` 0 and `gh api user` 0 in both. In the
  second, which held a clone of a private repo: `git ls-remote origin` 0, and
  `git push --dry-run origin <a new branch>` 0. Their features list no stored
  secret. Earlier the same day, before the secret was stored, the same steps
  gave 1 and 4. So `sbx move` gives the arrival the cloud store's secrets, as
  its help says ("the destination picks its own secrets"), and the reason a
  moved sandbox could not push was that the cloud store had no GitHub secret.
- **The snapshot route works with the GitHub secret too.** Snapshot 19
  seconds, new sandbox 3 seconds, `gh` 0 and 0, the one session transcript
  still there. The first arrival was removed in 1 second, and the API renamed
  the new sandbox to the old name. It is not needed, since a move already
  ends signed in.

So nothing is built on snapshots. What changes: `--secret github` has to find
a secret by its service type, the move says when the cloud store has no
GitHub secret, and the docs and the skill stop saying a moved sandbox can't
push.

Not tested: a real push from a moved sandbox (a dry run only, so nothing was
written to GitHub). A moved sandbox's `gh` while the laptop is asleep. A
sandbox started from a snapshot whose own sandbox is gone. A move back to the
laptop from a sandbox started from a snapshot.

Left behind and removed: every `ds9-live-s11*` sandbox, both snapshots, and
the cloud templates `moved-ds9-live-s11cd-e82c4534` and
`moved-ds9-live-s11ef-ee0eea36`.

### The live suite with the two GitHub checks (2026-11-29, 507f5ae)

`npm run test:live` on `ds9/secret-after-move`: 20 tests, 20 pass, 12.6
minutes. Two of them are new:

- After a move to the cloud, `gh auth status` in the arrival exits 0, and the
  move gives no warning about a GitHub secret. The test holds the two
  together: signed in exactly when the move did not warn.
- `ds9 create --cloud --secret github` finds the stored secret
  (`docker-sbx:github`) by its service type, and `gh auth status` in the new
  sandbox exits 0. With no GitHub secret in the account the test is skipped.

Only exit codes are read. No `ds9-live-` sandbox was left on either side.

### A real push from a moved sandbox (2026-11-30)

Dylan approved one real push (review page, item 30). With `bin/ds9t` at
157a33d:

- `ds9t create --name ds9-live-push --repo dgoings/ds9` on the laptop, then
  `ds9t move ds9-live-push --to cloud --ttl 1h`. The move gave no warning.
- In the cloud sandbox: a new branch `ds9-live-push-check`, one empty commit,
  `git push origin ds9-live-push-check`. Exit codes 0, 0, 0.
- From the laptop, `git ls-remote origin ds9-live-push-check` showed the
  branch at the sandbox's commit.
- In the cloud sandbox, `git push origin --delete ds9-live-push-check` exited
  0. From the laptop the branch was gone.

So a sandbox moved to the cloud can push to a private repo, and delete a
branch there. Only exit codes of `git` in the sandbox were read.

Removed: the sandbox (`ds9t rm ds9-live-push --cloud --force`), and the cloud
template the move left, `moved-ds9-live-push-f7dbb3cc`, by hand. The sweep
would have removed that template.

Still not tested: a moved sandbox's `gh` while the laptop is asleep, and
whether a sandbox already in the cloud takes a secret stored later.

## Before the T3 layer (2026-11-30)

Task 1 of the step 4 plan. One sandbox, `ds9-live-t3chk`, made with
`bin/ds9t create --tailnet --kit spikes/ts/kit-t3 --repo dgoings/ds9`. The
kit is a throwaway copy of the T3 kit the plan specifies: T3 started on
`127.0.0.1:3773` with no `--tailscale-serve`. The commands are in
`spikes/ts/s12-t3.sh`. `sbx` 0.54.1, T3 0.1.13 on the laptop and in the kit.

- **The kits build and start together.** `t3 --version` in the sandbox:
  `t3 v0.1.13`. The first build failed once on the release download and
  passed on the retry.
- **T3 answers inside the sandbox** on `127.0.0.1:3773` with 200.
- **`ds9 serve <box> 3773` is enough to publish it.** The laptop got 200 from
  `https://<name>.<suffix>/` about 6 seconds later, and 200 from `/pair`.
- **The link works over that route.** `t3 pair --label hub-link --ttl 10m` in
  the sandbox prints a QR and a `Token:` line. `t3 environment link <url>
  --pairing-code <code> --access full-access` on the laptop exited 0. The
  list then had one entry with the URL, `status: reachable`, and an
  `expiresAt` 30 days on. Its keys: `environmentId`, `label`, `urls`,
  `access`, `linkedAt`, `expiresAt`, `lastReachedAt`, `lastError`, `status`.
- **A stop and a start keep it.** 200 after 4 seconds, the same
  `environmentId`, with no second `serve`.
- **A move to the cloud keeps it.** 200 after 28 seconds, the same
  `environmentId`, and the T3 project was still there.
- **A move back to the laptop does not.** The arrival ran none of its kits'
  startup commands: no `tailscaled`, no T3 server. The move warned
  `tailscaled in ds9-live-t3chk did not answer within 180 seconds`. The
  arrival also stops when nothing is attached, so it has lost the kit's
  long-running capability too. A later start ran no startup command either.
- **Starting the two daemons by hand brings everything back.**
  `sudo -n /usr/local/bin/ds9-tailscaled` and `/usr/local/bin/ds9-t3-serve`,
  each held open by an `sbx exec`. The node came up `Running` with no login,
  because its state travels inside the image on a move to the laptop. The
  served port was still set. The laptop got 200, and the link had the same
  `environmentId`.
- **`sbx kit add` is not a way round it.** It lists the kit's rules and its
  storage as new permissions and asks a person at a terminal. `--no-input`
  and piped input are both refused.
- **The shapes.** `t3 project add --base-dir /home/agent/.t3 --title ds9
  /home/agent/workspace` prints `Added project <uuid> (ds9) at
  /home/agent/workspace.` `t3 thread list --project <id> --json` prints `[]`
  for a project with no thread. `t3 thread send <thread> -` reads the
  message from stdin.
- **The laptop's listings are fast.** `t3 environment list --json` 0.39 s,
  `tailscale status --json` 0.07 s.
- **An exec session in the arrival** has the proxy variables, `GH_TOKEN`,
  `NODE_EXTRA_CA_CERTS` and `WORKSPACE_DIR`. It does not have `DS9_T3_PORT`,
  `T3CODE_TELEMETRY_ENABLED` or `ANTHROPIC_API_KEY`.

So the T3 kit publishes nothing by itself and `ds9 serve` does it, as the
plan has it. The new part: a layer starts its own daemon as a run where no
startup command ran (the plan's Task 3b). This also fixes the tailnet layer
of step 3, which had the same gap after a move back and was never checked
live for it.

Not checked: a Python-made worker, because none exists any more. Whether the
process that holds a run on the laptop keeps Docker's idle clock fresh.

One thing to keep out of every log: the T3 server's own log file holds a
pairing QR, and so does the output of `t3 pair`.

Removed: the link (`t3 environment unlink`), the sandbox, its tailnet node,
and the laptop template `moved-ds9-live-t3chk-02bb6bcb`. No cloud template
was left.

## The live suite with the T3 layer (2026-12-01)

`npm run test:live` on `ds9/t3-layer`, 25 tests. 22 passed on the first run,
in 20 minutes. The three that failed were a mistake in the test helper: it
put `--json` after the `--` of an `exec`, where it is part of the command.
With that fixed, the three pass. The new tests, all real:

- **A long process from the command line,** on the laptop and in the cloud.
  `exec --detach` starts it, `runs` shows it running, `logs` has its first
  line, `kill` ends it. Each step is its own `ds9` process.
- **`create --t3`.** Both kits build, the sandbox joins the tailnet, T3
  answers on the tailnet, and the laptop's T3 lists the link. `link` returns
  the same environment. `pair` returns a URL at the sandbox's own address.
  `rm` unlinks it. About 90 seconds in all.
- **A T3 sandbox across a move to the cloud and back.** The link is the same
  environment on both sides. Back on the laptop, DS9 started the tailnet
  daemon and the T3 server itself, as two runs labelled `ds9 service:`, and
  the laptop got 200 again. About 5 minutes.
- **A clone applies the repo's project file.** `create --repo dgoings/ds9`
  gives no warning, and `workbook`, which the repo's kit provides, is in the
  sandbox.

Nothing named `ds9-live-` was left: no sandbox, no template on either side,
no T3 link, no tailnet node.

Not measured: whether the laptop process that holds a service run keeps
Docker's idle clock fresh. A T3 sandbox moved back to the laptop after the
laptop restarts: the runs are gone then, and `ds9 start` starts them again
(unit-tested only).

## The live suite after the rename and the final review (2026-12-01)

`npm run test:live` on `ds9/t3-layer`, twice. Once after the Python code was
removed and `ds9t` became `ds9` (kits at `kits/`, five-character names). Once
more after the fixes from the whole-branch review. Both runs: 25 of 25 passed,
in about 20 minutes.

Nothing named `ds9-live-` was left after either run: no sandbox, no template
on either side, no T3 link.

The review's fixes are unit-tested, not measured live: `ds9 start --cloud`
starting a layer's daemon, the wider laptop test for a repo's `allow` list,
the warning that names a repo's kits, and the quiet `rm` and upkeep when
Tailscale or the T3 CLI is down.

## The idle clock, and the latest T3 (2026-12-01)

**Does a run keep a laptop sandbox's last-used time fresh? No.** Two plain
sandboxes on the laptop. One had a run going (`ds9 exec --detach -- sleep
6000`). The other had nothing.

- The one with nothing stopped by itself within about a minute. `sbx` stops
  a sandbox that has nothing attached and nothing running.
- The one with the run stayed running. Its `last_used_at` did not move for
  18 minutes.
- A command run in it (`sbx exec <name> true`, and `ds9 runs`) moved
  `last_used_at` to that moment, each time.

So a daemon kept as a `ds9 service:` run does not hide a sandbox from the
sweep's idle test. A command run in the sandbox does count as use. The
hourly job must not run one in every sandbox, and since the final review it
does not: the T3 upkeep asks only the laptop until it finds a link.

Measured with a plain run, not with the tailnet daemon itself. The clock was
watched for 18 minutes, not the sweep's 4 hours.

**The T3 kit with `t3Version: latest`.** `sbx` refuses a kit whose
`provides` line has no version number, or has `latest` as one. The kit has no
`provides` line now. `ds9 create --t3` then built the kit, and the sandbox
had `t3 v0.1.13`, the latest release that day. It linked, and `ds9 rm`
unlinked it.

## Kits in the cloud through `sbx` (2026-12-02)

For the stories "Add ds9 kit build --push" and "Create a sandbox with kits
and layers in the cloud". `sbx` 0.54.1, Docker 29.9.3.

**Question:** can `sbx --cloud create` build DS9's kits into a cloud
template today, and does a second create reuse it?

- **`sbx template load` is not the route.** It uploads an image tar built
  on the laptop (multi-GB, "several minutes") and needs a billable shape.
- **Kits only build with the `ds9-builder` buildx builder.** Without
  `BUILDX_BUILDER=ds9-builder`, both `sbx create --kit <folder>` (laptop
  and cloud) and `sbx kit validate` fail: "OCI exporter is not supported
  for the docker driver". `src/local/sbx.ts` already sets it for laptop
  creates. `sbx kit validate` has no such setting, so it can't check a kit
  on this machine.
- **The cloud refuses DS9's kits as written:** `agent-context: selected @1
  and @2 requests cannot compose; migrate all selected guidance to one
  version`. Each kit declares its agent context as both `@1` and `@2`.
  The laptop accepts that; the cloud doesn't. Copies that declare only
  `@2` worked on both sides, and on the laptop the context still arrived
  (`/home/agent/.claude/kits-agent-context/t3.md`).
- **First cloud create with base, tailnet and T3 (`@2` only): 93 s.** It
  built and uploaded a template named
  `kit3src-sbx-kit-set-claude-<hash>-linux-arm64-2c4096m` (`tmpl_…`). The
  name holds a hash of the kit set, the platform and the shape.
- **A second create with the same kits: 7 s.** "kit set — unchanged and
  already uploaded as template tmpl_…". So `sbx` already caches a kit set
  as a cloud template, keyed by its contents, platform and shape.
- **Two warnings at create:** "kit storage at /var/lib/tailscale is not
  provisioned for cloud sandboxes; those paths live on the sandbox's own
  disk instead", and "kit credentials for anthropic are not routed when
  launching an uploaded or imported kit image; the sandbox starts without
  them". (On 2026-11-01 Claude still signed in through the cloud secret
  store despite the second warning.)
- The sandbox was arm64 and had `tailscaled`.

**Not tested:** creating through the API from the template's id with the
`claude` kit inline; the layers' hooks in such a sandbox; a shape other
than 2 CPUs and 4 GB.

### Decision

- Declare each kit's agent context as `@2` only.
- `sbx --cloud create --kit …` with `BUILDX_BUILDER=ds9-builder` is how a
  kit set reaches the cloud. `sbx`'s own cache makes a repeat fast, so DS9
  needs no naming or caching of its own.
- The test sandboxes were removed. The template was kept for the build.

## Before cloud kits (2026-12-02)

Task 1 of `docs/superpowers/plans/2026-12-02-ds9-cloud-kits.md`. Script:
`spikes/ts/s13-cloud-kits.mjs`. Kits: `spikes/ts/kit-cloud/` (base, tailnet
and T3 with agent context `@2` only). The plan's table "Decisions from
Task 1" has each answer and what the build does with it.

- **`sbx --cloud create` takes `--ttl` and `--on-timeout`.**
- **The API reports the build's template** as `core.image`
  (`images/tmpl_…`), and the template survives deleting the build sandbox
  through the API (1.2 s).
- **A cache-hit build takes 7.6 s.** The whole path, build + delete +
  create from the template, is about 12 s.
- **A template fixes the sandbox's size.** The API refuses `resources`
  with a template: `'cpus' can only be specified with 'imageRef' (inline
  mode), not with 'template'`. Each size is its own template; a 4 CPU /
  8 GB build took 75 s the first time.
- **A sandbox made from the template with the `claude` kit inline** reached
  `running` in 3.3–3.5 s, arm64, with the kit applied.
- **It runs nothing from the kits:** no `tailscaled`, no T3 server, no T3
  `settings.json`, and no kits' agent context. The kits' files are there
  (`/usr/local/bin/ds9-tailscaled`).
- **A deny-all policy that lists `*.tailscale.com:443` works for the
  tailnet:** with `tailscaled` started, the login server and a relay
  answered, and `example.org` was refused.

All test sandboxes were removed. The two templates (2 CPU / 4 GB and
4 CPU / 8 GB) were kept as `sbx`'s cache.

## The live suite with cloud kits (2026-12-02)

`npm run test:live` on the branch `ds9/cloud-kits` at 5c2cd35, with
`DS9_LIVE_REF=ds9/cloud-kits` so the restricted `--t3` test clones this
branch (`main` still had the Workbook kit's doubled agent context). 28 of 29
passed in 30 minutes. Nothing was left behind.

| Step | Time |
|---|---|
| `ds9 kit build --push --t3`, first build of the kit set | 93 s (an earlier run) |
| the same, again (cached) | 9–10 s |
| `ds9 create --cloud --t3`, kits cached | 72 s (to a linked T3) |
| `ds9 create --cloud --t3 --restricted --secret github --repo dgoings/ds9` (the repo's own kits too, built the first time) | 167 s |
| `ds9 stop`, then `ds9 start --cloud`, until T3 answered | 20 s |
| that cloud T3 sandbox moved to the laptop | 60–66 s |
| `ds9 run --cloud --kit ./.ds9/node -- node --version` | 61 s |

**The one failure** was "cloud: an agent run renews its sandbox, and a sweep
renews it while the run goes": the sweep returned no actions. Run alone it
passed once and failed once. Nothing in this branch touches the sweep or
runs, so it is a flake in that test, filed as a Workbook story.

An earlier run found a real bug, since fixed: `ds9 run --cloud --kit
./.ds9/node` from the repo named the kit twice (the project file lists it
too), and `sbx` refused the kit set.

## Where create spends its time (2026-12-02)

For the story "Spike: find ways to speed up sandbox creation, especially in
cloud". Branch `ds9/speed-spike`. `sbx` 0.54.1. Each step was timed with
`DS9_TIMING=1`, which this branch adds: every step of `create` writes
`ds9 timing: <step> <ms>ms` to stderr. Experiments were tried on the branch
behind spike-only switches, measured, and taken out again. The whole unit
suite passes with `DS9_TIMING=1` set (851 pass, 0 fail), so the timing
changes no result, error or cleanup.

### Totals

The `create` step as its own timing line gives it, not wall clock: node
starting, reading the Docker credentials (about 0.03 s) and printing come on
top. For one run of `create --cloud --t3`, wall clock was 74.0 s against
73.7 s for the step. Two runs each, unless said.

| Create | Run 1 | Run 2 |
|---|---|---|
| plain, laptop | 4.6 s | 5.8 s |
| `--t3` (with the tailnet), laptop | 50.5 s | 50.0 s (a third: 56.7 s) |
| plain, `--cloud` | 7.5 s | 8.5 s |
| `--cloud --repo octocat/Hello-World` | 8.9 s | 8.9 s |
| `--cloud --t3`, template already built | 73.7 s | 75.3 s |
| `--cloud --t3`, template missing (a throwaway kit added) | 127.6 s | 137.1 s |
| `--cloud --t3 --secret github --repo dgoings/ds9` (its own kits, template built) | 82.9 s | not run |

Three more runs (two `--cloud --t3` at 103 s and 85 s, one laptop `--t3` at
83 s) are left out: a test poller of the spike's own looked the new name up
too early, which slowed the laptop's resolver (see "The certificate wait").

### The steps of a plain create, and of `--t3` on the laptop

| Step | Laptop, run 1 | Laptop, run 2 | Cloud, run 1 | Cloud, run 2 |
|---|---|---|---|---|
| name check (list local + cloud) | 0.5 s | 0.9 s | 0.4 s | 0.6 s |
| `sbx create` / API create | 3.3 s | 4.0 s | 3.2 s | 3.5 s |
| network rules / wait running + network mode | 0.3 s | 0.3 s | 0.8 s | 0.7 s |
| `mkdir` of the workspace | 0.1 s | 0.2 s | 1.1 s | 1.3 s |
| Git identity | 0.5 s | 0.5 s | 1.9 s | 2.4 s |
| **create** | **4.6 s** | **5.8 s** | **7.5 s** | **8.5 s** |

The laptop's slower second run is spread out: the cloud listing (0.8 s
against 0.3 s) and `sbx create` (4.0 s against 3.3 s).

`create --t3` on the laptop:

| Step | Run 1 | Run 2 |
|---|---|---|
| name check (list local + cloud) | 0.4 s | 0.8 s |
| `sbx create` with the kits (built before), network rules | 5.0 s | 4.3 s |
| `mkdir`, Git identity (the base kit gives it) | 0.3 s | 0.3 s |
| tailnet: wait for `tailscaled`, free the old node, mint a key | 0.9 s | 0.8 s |
| tailnet: `tailscale up` | 6.6 s | 5.8 s |
| T3: `tailscale serve` | 0.5 s | 0.5 s |
| **T3: wait for HTTPS 200 from the laptop** | **34.5 s** | **35.2 s** |
| T3: link | 2.1 s | 2.1 s |
| T3: `t3 project add` | 0.1 s | 0.2 s |
| **create** | **50.5 s** | **50.0 s** |

### The steps of `create --cloud --t3`

Template already built, two runs.

| Step | Run 1 | Run 2 |
|---|---|---|
| name check (list local + cloud) | 0.6 s | 0.4 s |
| kit template check (`sbx --cloud create` of a build sandbox: 7.5 s; list, read image, remove it) | 9.0 s | 9.3 s |
| the sandbox made (API create 3.0 s, running 0.3 s, network mode 0.3 s) | 3.6 s | 3.5 s |
| `mkdir` of the workspace | 1.3 s | 1.3 s |
| Git identity (one probe, two writes) | 2.1 s | 2.2 s |
| tailnet: start `tailscaled` | 2.5 s | 2.5 s |
| tailnet: wait for it, free the old node, mint a key | 1.3 s | 1.2 s |
| tailnet: `tailscale up` | 6.7 s | 6.7 s |
| T3: write settings, start the server | 5.7 s | 4.5 s |
| T3: `tailscale serve` | 1.9 s | 1.7 s |
| **T3: wait for HTTPS 200 from the laptop** | **33.8 s** | **36.6 s** |
| T3: link to the laptop's T3 | 4.5 s | 4.7 s |
| T3: `t3 project add` | 0.7 s | 0.5 s |

With the template missing, the kit template step took 63.5 s and 73.2 s;
everything else was the same. On the laptop, the same layers took 7.5 s
for the tailnet and 37–43 s for T3, of which the HTTPS wait was 34–40 s.
A cloud clone of `dgoings/ds9` took 1.4 s, and reading its project file
and kits with `gh` took 3.7 s.

**Every cloud exec pays about 0.3 s before it runs.** The cloud backend
lists every sandbox in the Docker account to find the one by name
(0.12–0.2 s, and more as the account holds more), then the SDK gets it again
by id (0.12–0.2 s), then runs the command (0.35–0.5 s). A `create --cloud
--t3` makes 17 execs through the SDK, which pay both lookups, and 2 with
input, which pay only the listing and then go through `sbx --cloud exec`
(1.2–1.6 s for a small file). In two runs the listings took 3.2 s and 2.7 s,
and the gets 2.5 s and 2.2 s: 5.0–5.7 s in all.

### The certificate wait

**Yes, a step still waits on a new certificate.** On every `--t3` create,
the laptop's first HTTPS request to the new name waits for it: 32–37 s for a
cloud sandbox, 34–40 s for a laptop one. The T3 server is not the cause: on the laptop it answered on its
own port inside the sandbox within 2 s of the create, before the tailnet
login ended. Asked by its tailnet IP (`curl --resolve`), the name gave 200
about 33 s after `tailscale serve`, as long as DS9's probe waits in a clean
run. Until then DS9's probe timed out (curl exit 28): the TLS handshake
waits for the certificate. Tailscale fetches it from Let's Encrypt on the first
request.

- **Reusing hostnames would not help a create.** The certificate is kept in
  `tailscaled`'s state, which is new in every sandbox. Let's Encrypt also
  allows only 5 certificates a week for the same name. Carrying the state
  would help a move, which keeps the name (not measured).
- **Asking earlier helps only by overlapping other work.** The certificate
  can't be asked for before `tailscale up`, and the link needs it. See
  "Steps in parallel".
- **The probe loses about 4 s.** It gives up after 5 s and then sleeps
  3 s, so it notices the certificate up to 8 s late.
- **A name looked up too early costs another 12–34 s.** A laptop lookup of
  the name before the node joined (a test poller did one) made the system
  resolver fail for 45–67 s after `tailscale serve`, while MagicDNS itself
  answered. The certificate alone takes about 33 s, so that is 12–34 s more.
  DS9 doesn't look the name up early today. A probe by the node's IP would be
  immune.

### Each idea

**Published kits instead of local kit folders: not worth it.** On the
laptop, a create with base, tailnet and T3 kits took 3.2–4.6 s in
`sbx create`, the same as with no kits (3.3–4.0 s). A changed T3 kit took
25 s once, then 3.4 s. So a registry kit could save at most about 21 s, once
per laptop per kit change, and it costs a pull instead. The cloud API can't
name a registry kit. Not published, as the brief said.

**Remembering the template on the laptop: tried, saves about 9 s.** The
kit template check makes a cloud sandbox every time just to learn that the
template exists. A spike-only cache, keyed by a hash of the kit folders and
the size, skipped it: hashing took 2 ms. One run of `create --cloud --t3`
with it took 59.9 s instead of 74–75 s. That was a single run. The 9 s
estimate is the kit template step it removes (9.0 s and 9.3 s); the rest of
the 15 s gap is the HTTPS wait varying between runs. `sbx --cloud template ls` checks a template is
still there in 0.65 s, if that check is wanted. A missing or removed
template must fall back to the build. Note that `t3Version: latest` is
resolved only when the kit set is first built: neither `sbx`'s cache nor
this one notices a new T3 release.

**A pool of ready cloud sandboxes: not now.** A ready member (tailnet up,
certificate fetched, T3 running) would only need a clone (1–2 s), the Git
identity, `t3 project add` (0.5–0.7 s) and the link (4.5 s): about 10 s
instead of 55–75 s, so it saves about 45–65 s. Costs and limits:

- Each member is a running 2 CPU / 4 GB cloud sandbox: a pool of N costs
  24 × N sandbox-hours a day while idle.
- The 24-hour ceiling counts from creation. A member taken at hour 20 stops
  4 hours later, so members must be replaced well before, say every 12
  hours, so a claimed one has at least 12 hours.
- Every replacement is a new tailnet node and a new certificate. Let's
  Encrypt limits certificates per domain per week; whether each tailnet
  counts as its own domain was not checked.
- The name is the member's, not one from the repo or `--name`, since it is
  the tailnet name and the certificate's.
- Only the default shape fits: one size, the open network, the standard
  kits, no extra secrets. A restricted network, `--secret`, a repo's own
  kits or another size each need their own pool.
- Someone must refill it after a claim. The hourly sweep is too slow.

**Steps in parallel: tried in part, saves about 7 s, more is possible.**
Today every step waits for the one before. What could overlap:

- The two name-check listings, next to each other and to the repo's
  project file or the kit template check: about 0.5 s.
- The workspace steps (mkdir, clone, upload, Git identity) next to the
  tailnet login: they don't need each other. About 3 s, more with a big
  clone or upload.
- Freeing the old node and minting the key on the laptop, while
  `tailscaled` starts: about 0.6 s.
- `tailscale serve` right after the login, so the certificate is asked for
  while T3's settings are written, its server starts and `t3 project add`
  runs. Only the link needs the certificate.

The last one was tried, with a probe that waits up to 30 s and sleeps 1 s:
`create --cloud --t3` took 67.3 s and 66.8 s instead of 73.7 s and 75.3 s.
On the laptop it changed nothing (52.7 s and 49.6 s), since only `serve`
runs there between the login and the wait. With the template cache too,
the cloud create took 56.2 s and 55.4 s.

### Recommendation

Items 1 and 2 together were measured: `create --cloud --t3` with a built
template went from 74–75 s to 55–56 s. All five together should bring it to
about 45–50 s, but that is an estimate, added up from the step tables, not a
measurement. The certificate (about 33 s) is then most of what is left.
Ranked by gain for the work:

1. **Remember each kit set's template on the laptop.** Key it by the Docker
   account, the base (`claude`), a hash of the kit folders' contents, the
   size and the platform, and keep it in `~/.ds9`: a template belongs to one
   account. On a hit, create from the template without the build sandbox; if
   the create says the template is gone, build and try once more. What the
   API returns for a missing template, or one of another account, was not
   checked: the story must find out, and test that DS9 tells that error
   apart, before it relies on the retry. This saves about 9 s on every cloud
   create with kits or layers. `ds9 kit build --push` should fill the same
   record.
2. **Serve before starting T3, and probe sooner.** Run `tailscale serve`
   right after the tailnet login, start the HTTPS probe at once, and write
   the settings, start the server and add the project while it waits. Let
   the probe wait longer (up to 30 s) and sleep 1 s. Probe by the node's IP,
   with `curl --resolve <name>:443:<IP>`, taking the IP from the
   `tailscale status --json` that `serve` already reads, so an early lookup
   of the name can't cost 12–34 s. (Running `tailscale cert` in the sandbox
   right after the login would ask for the certificate without the laptop
   at all; not tried.) About 7 s off a cloud `--t3` create.
3. **Find a cloud sandbox once per create.** The cloud backend lists the
   whole account to find the sandbox by name for every exec, read and write,
   and for an SDK exec the SDK gets it again by id. Keep the id from the
   create, and the SDK's handle, for the steps that follow. The `Backend`
   interface takes names, so the story needs either a name-to-id cache that
   `rm`, a move and a stop clear, or a handle that carries the id. In a
   cloud `--t3` create that saves 19 listings (2.7–3.2 s) and 17 gets
   (2.2–2.5 s): about 5 s, and 0.15–0.3 s off every cloud exec elsewhere
   (`exec`, `agent`, `runs`).
   **Built 2026-12-03** as a name-to-id cache in the cloud backend: a cloud
   `--t3` create now lists the account once instead of 27 times, about
   1.7 s faster (29.6 s to 28.0 s, other agents loading the account). The
   SDK still gets the sandbox by id on every call (about 25 per create,
   2.2–2.5 s): left for the story "Cache the SDK's cloud sandbox object per
   id". **Built 2026-12-03** too: see "The SDK's sandbox object across a
   stop and a start" below.
4. **Log into the tailnet next to the workspace steps.** Start the tailnet
   layer's work as soon as the sandbox runs, and the mkdir, clone or upload
   and Git identity beside it. `t3 project add` still waits for the clone.
   A failure needs rules, since two steps can then be running: both branches
   settle before the sandbox is removed, the first error is the one thrown,
   with what the other left behind added to it, and the interrupt tests cover
   an interrupt in either branch. About 3 s, more with a clone or upload.
5. **Fewer round trips for the small steps.** Set the Git identity in one
   exec that writes it only when none is set (about 1.3 s in the cloud).
   Write T3's settings file through the API's file write instead of
   `sbx --cloud exec` (about 1 s). Don't wait for the kit build sandbox's
   deletion to finish (about 0.8 s; moot with item 1 on a hit).

Not recommended now: published kits (no gain on a warm laptop) and a pool
(cost, the ceiling, the certificate limit and fixed names, for about 45 s
more). Worth a later spike: linking T3 over plain HTTP on the tailnet,
which needs no certificate at all, if T3 and the phone accept it; and
carrying the certificate across a move.

**Also seen:** once in about 20 tailnet logins, `tailscale up` hung until the
120 s limit, and the create failed and removed its sandbox. It did not
happen again.

Every sandbox was named `ds9-spike-…` and removed by name (two `ds9 run`
sandboxes removed themselves); no T3 link or tailnet node of theirs was
left. The two templates built for the throwaway
kit were removed with `sbx --cloud template rm`.

## A create from a missing template (2026-12-02)

For the story "Remember each kit set's cloud template on the laptop".
`@docker/sandboxes` 0.53.0, `sbx` 0.54.1.

**Question:** what does the cloud API return when a create names a
template that doesn't exist in the account?

Two creates through DS9's own `sdkApi` (`client.create` with the image,
the `claude` kit inline and no size, as DS9 sends a template), each with a
made-up id: `images/tmpl_ds9probe0000000000000000` and one shaped like a
real id, `images/tmpl_001mzzzzzzzzzzzzzzzzzzzzzzzzzz`.

- **Both were refused at once (191 ms and 202 ms) and made nothing.** No
  sandbox with either name was there after.
- The SDK throws a `ValidationError` with `httpStatus` 400 and message
  `invalidArgument` (the code, not the server's words).
- The server's words are in `decoded.raw`: `{"code": "invalidArgument",
  "message": "unknown template: tmpl_…"}`, with `details: []`.
- So DS9 treats a template as gone only on code `invalidArgument` with a
  message that starts `unknown template`. Other `invalidArgument` errors
  (such as `'cpus' can only be specified with 'imageRef'`) are not that.

**Not tried:** a template of another Docker account. There is no second
account here. The record is keyed by the Docker token's account, and `sbx`
builds under the account it is signed in to. So DS9 never names another
account's template from the record, as long as `sbx` and the Docker token
use the same account (which `docs/usage.md` already requires). If the API answers such a create with
the same `unknown template` error, the create builds again and retries, as
for a missing one. If it answers with another error, the create fails as
before.

Nothing was made, so nothing was removed. No template was removed.

### The record, live

`DS9_TIMING=1 ds9 create --cloud --t3`, on the branch `ds9/template-record`.

| Run | Template | Kit template step | T3 HTTPS wait | create |
|---|---|---|---|---|
| 1, `ds9-live-tr1` | not in the record: built (sbx's cache), recorded | 9.0 s | 40.5 s | 76.1 s |
| 2, `ds9-live-tr1` again | from the record | none (record read: 8 ms) | 49.1 s | 76.5 s |
| 3, `ds9-live-tr2` | from the record | none (4 ms) | 33.3 s | 61.0 s |
| 4, `ds9-live-tr3` | the record pointed at a made-up id | refused in 0.2 s, built again 10.2 s, recorded, created | 35.1 s | 72.7 s |

Up to the T3 layer, run 2 took 17.2 s against run 1's 25.9 s: the 9 s
build step is gone. Its total didn't drop because the certificate wait
grew by 8.6 s. That run reused the name just removed, which may have slowed
the laptop's lookup (see "The certificate wait"); not checked. Run 4 put
the same template back in the record. All four sandboxes were removed by
name.

## Skipping the certificate wait (2026-12-02)

For the story "Spike: skip the Let's Encrypt wait for T3". Branch
`ds9/cert-spike`. `sbx` 0.54.1, T3 0.1.13 on the laptop and in the kit,
Tailscale 1.104.4 in the sandbox and 1.104.2 on the laptop. Every sandbox
was named `ds9-spike-…`.

### Plain HTTP on the tailnet: it works

**The laptop's T3 links over plain HTTP.** `t3 environment link
http://<name>.<tailnet>.ts.net:3773 --pairing-code <code> --access
full-access` exited 0 in 0.5 s. The list showed the link `reachable`, with
the http URL and an expiry 30 days on. The T3 CLI and server have no
HTTPS rule and no flag for it. The link command's help names "Tailscale,
LAN or loopback" addresses.

**Three ways reach T3 with no certificate.** All three answered 200 from
the laptop at once:

- **T3's own port, with nothing served.** In userspace mode, `tailscaled`
  hands a tailnet connection to the node's IP and port straight to
  `127.0.0.1:<port>`. This is the exposure in "Serve can be bypassed on
  127.0.0.1": any peer the policy lets in, other sandboxes included,
  reaches every loopback port of every tailnet sandbox, dev servers too.
  It is true today for every `--t3` sandbox: `http://<name>.<tailnet>.ts.net:3773`
  answers as soon as the node is on the tailnet. T3 still asks for
  pairing; other servers may not.
- **`tailscale serve --bg --http=80 http://127.0.0.1:3773`.** The laptop
  got 200 from `http://<name>.<tailnet>.ts.net` 1.0 s after the `serve`,
  on a sandbox that was already up. A link to that URL, with no port,
  worked too.
- **`tailscale serve --bg --tcp=9090 tcp://127.0.0.1:3773`.** Also 200.

**The tailnet policy decides which of these work.** This tailnet has an
allow-all rule, so the tests passed. A tailnet with only the rule in
`docs/setup.md` (`tag:sbx:443`) would refuse both the spike switch (port
3773) and the recommendation (port 80): the create would wait 180 s and
fail.

**Why plain HTTP is acceptable here.** Inside the tailnet, WireGuard
encrypts the traffic and proves each peer by its node key. Without TLS,
that is the only check on the server: nothing else proves who answers. So
it holds only while the request stays on the tailnet. A `ts.net` name
resolves only through MagicDNS, so with Tailscale off it fails to
resolve, which is safe. A `100.x` address does not: it is in the shared
100.64.0.0/10 range that carriers also use, so off the tailnet (on
cellular, say) a request to it goes in clear to whatever answers, with
the pairing token and the session cookie (not `Secure` over http). So
every URL DS9 gives a client (link, pair) must use the MagicDNS name,
never the IP.

**End to end from the laptop over HTTP: yes.** Read through the laptop's
T3 (its agent tools, given the link's environment id): the sandbox's
environment (label, version 0.1.13, linux/arm64), its project list (the
project made in the sandbox), and its thread list (empty). The same worked
for a cloud sandbox made over HTTP.

**When it answers.** On the laptop, the first request after the tailnet
login failed for 4.5–8 s: the name resolved at once, but the connection
didn't open until the laptop had the new node (connect time 0, then
0.1 s). In the cloud the steps in between (writing settings, starting the
server) cover that time: the connection opened at once, T3 answered 503
for about 2 s while it started, then 200.

**What a browser loses over HTTP.** From T3's own client code and the
served headers:

- Notifications: off. T3 says "Notifications need a supported browser over
  HTTPS, or the desktop app. Sound only is still available."
- Copy buttons: fall back to "Press ⌘C to copy".
- Guest sharing: broken over http. Its cookie is always `Secure`, so a
  browser won't keep it from an http page. The kit turns guest sharing on
  (`T3_SETTINGS`). Not tested: whether a guest link made in a page loaded
  over http carries the http address. Either way, guest sharing needs the
  HTTPS route on 443.
- Sign-in: works. The session cookie is `Secure` only on https requests.
- Web locks: T3 falls back when it isn't a secure context.
- No service worker, no HSTS header. WebSockets are plain `ws://`, which an
  http page may open. The served page sends `frame-ancestors 'none'` and
  `access-control-allow-origin: *`.
- The desktop app is not a browser page. Its links work (shown above).

### Timings

`DS9_TIMING=1`, the create step's own line. The HTTP runs used the spike
switch below, which goes to **T3's bare port with no `serve`**. The
recommended `serve --http=80` was not timed in a create. The cloud runs
had the template in the record.

| Create | Today (HTTPS) | Plain HTTP, bare port |
|---|---|---|
| `--t3`, laptop | 46.8 s, 47.3 s | 22.8 s (today's probe), 17.7 s (short probe) |
| `--cloud --t3` | 59.8 s (n=1) | 27.7 s, 27.2 s |

| Step | Laptop, HTTPS | Laptop, HTTP | Cloud, HTTPS | Cloud, HTTP |
|---|---|---|---|---|
| `tailscale serve` | 0.4–0.5 s | none | 1.6 s | none |
| wait for 200 | 33.7–33.8 s | 8.2 s, 5.3 s | 33.1 s | 2.6 s, 2.4 s |
| link | 1.8–1.9 s | 1.6 s | 3.9 s | 3.2–3.4 s |

Today's probe has a 5 s limit and a 3 s sleep. The short probe, used in
all runs but the first laptop one, has a 2 s limit and a 0.5 s sleep. So
the laptop with the short probe is n=1. The one cloud HTTPS baseline sits
inside the earlier spike's 55–75 s.

Measured, the bare port saved 24–30 s on the laptop and 32 s in the
cloud: 24–32 s in all. With the recommended `serve --http=80`, add the
serve step (0.4–0.5 s laptop, 1.6 s cloud). Expected, not measured: about
18–24 s on the laptop and 29–30 s in the cloud, against 47 s and 55–75 s.

**The spike switch.** `DS9_SPIKE_T3_HTTP=1` makes `workerUrl` give
`http://<name>.<tailnet>.ts.net:3773`, and a `--t3` create skip `serve`
and wait for that URL with the short probe. It is on the branch
`ds9/cert-spike` only, for the phone check, and does not go to main. It is
read from `process.env` at every call, and nothing records it. So every
command that touches the sandbox needs it set: `rm` and upkeep match the
link by its exact URL, and without the switch `rm` leaves the http link
behind and upkeep never renews it. Unit tests fail with it set.

### The phone: a check for Dylan

Not tested: the iPhone could not be used here. iOS's App Transport
Security blocks plain HTTP in an app unless the app allows it, and its
local-network exemption does not cover `.ts.net` names. So the phone
needs its own check, even though Tailscale encrypts the traffic.

From a checkout of the branch `ds9/cert-spike` (the cert-spike worktree),
with Node 26 on the PATH:

0. Make sure the tailnet policy lets the phone and the laptop reach
   `tag:sbx` on port 3773 (an allow-all rule does).
1. `DS9_SPIKE_T3_HTTP=1 ./bin/ds9 create --t3 --name ds9-spike-phone`.
2. Make sure the phone's Tailscale is connected.
3. `DS9_SPIKE_T3_HTTP=1 ./bin/ds9 pair ds9-spike-phone --device iphone`.
   It shows a QR of an `http://…:3773/pair#token=…` URL.
4. In the T3 app on the phone, pair a new environment and scan that QR
   with the app's own scanner (the Camera app would open Safari instead).
5. Write down what happens: does it pair? If not, the exact error.
6. If it pairs: does the environment show? Start a thread, send "say hi",
   and see whether the reply streams in. Close and reopen the app: still
   connected?
7. Optional: run `pair` again and open the URL in Safari on the phone.
   Does T3's web page load and pair? (Notifications and copy buttons are
   expected not to work.)
8. Clean up: remove the environment in the phone's T3 app, then
   `DS9_SPIKE_T3_HTTP=1 ./bin/ds9 rm --force ds9-spike-phone` (the switch
   lets `rm` find the http link).

If the app refuses http, the laptop can still link over HTTP, and the
phone keeps the HTTPS route on 443.

### DS9's own certificate authority

**`tailscale serve` can't use our certificate.** Its flags are `--https`,
`--http`, `--tcp`, `--tls-terminated-tcp` and others; none takes a
certificate or key. `--tls-terminated-tcp` uses Tailscale's own
certificate. `tailscale cert` only fetches one. **T3's server can't
either:** `t3 serve` has no certificate or key flag, and its code serves
only plain HTTP. So TLS would need a proxy in the kit, with `tailscale
serve --tcp=443 tcp://127.0.0.1:<proxy port>`.

**Tried, with a throwaway CA.** Made with `openssl` in a scratch folder:
an EC P-256 CA, constrained to `.<tailnet>.ts.net`. The leaf's key was
made in the sandbox; only its signing request came out and the
certificate went back in. Signing took about 10 ms. A `socat` TLS proxy in
the sandbox forwarded to T3.

- `curl` without the CA failed (exit 60). With `--cacert`: 200.
- Node 26 `fetch`: fails without the CA, 200 with `NODE_EXTRA_CA_CERTS`.
- A leaf for `example.com` signed by that CA failed `openssl verify`
  ("permitted subtree violation"), as it should.
- **T3's Electron (Node 24.22) rejected a CA that also constrained IP
  addresses** ("unsupported name constraint type"). With the DNS
  constraint only, it got 200. So a DS9 CA can constrain names, not IPs.
- **The link failed behind the `socat` proxy:** "This server only issues
  tokens for http://<name>…/mcp". T3 learns that a request came over
  HTTPS only from `X-Forwarded-Proto: https` (read in its code). Inferred,
  not checked with a header echo: `tailscale serve --https` sends it,
  since links work through it today. A raw TLS proxy doesn't, so the proxy
  has to speak HTTP (and pass WebSockets) to add it.
- The T3 CLI with `NODE_EXTRA_CA_CERTS` did reach the sandbox over TLS.
  But the desktop app's own server, which probes links and makes the agent
  calls, runs without that variable. Not tried further: giving it the CA
  means changing how the app starts, or trusting the CA in the keychain
  with T3 reading the system store.

**What trusting a DS9 CA would take:**

- **Mac, desktop app:** add the CA to the login keychain and trust it for
  SSL. The app's web side (Chromium) then trusts it. The app's Node side
  doesn't read the keychain unless T3 turns on Node's system CA store
  (`--use-system-ca`), or the app is started with `NODE_EXTRA_CA_CERTS`
  (a `launchctl setenv` for every app the user starts).
- **Mac, `ds9` and the T3 CLI:** `NODE_EXTRA_CA_CERTS` in their
  environment; `curl --cacert` for DS9's own probe.
- **iPhone:** install the CA as a configuration profile (AirDrop or a
  download), then turn on full trust in Settings → General → About →
  Certificate Trust Settings. Once per device.
- **A teammate:** each of their devices does the same for each CA they
  should trust. A CA per person means trusting each other's; one shared
  CA means sharing its key.
- **The key:** in the laptop's login keychain, as DS9's other secrets
  are. Every create signs a leaf with it, so a create from anywhere else
  (a portal, a second laptop) needs the key there too. It could sign for
  any name in the tailnet's `ts.net` domain, so a leak is serious, and the
  name constraint only helps where the client checks it.
- **Ongoing:** a proxy daemon per sandbox that a move or a start must
  bring back, and leaves to renew.

It would remove the wait as plain HTTP does, but with all of the above.
Not worth it while plain HTTP works for the laptop.

### Carrying the certificate across a move

Not tried. `tailscaled` keeps the certificate and its key in
`/var/lib/tailscale/certs/` (`<name>.<tailnet>.ts.net.crt` and `.key`),
on the state volume that a move to the cloud doesn't carry. Carrying that
folder (or the whole state) should keep the certificate, since a move
keeps the name. A guess: `tailscaled` may fetch the certificate again if
the node key changes, which a fresh login does. Not checked. Over plain
HTTP the question goes away for the link.

### Recommendation

**Link T3 over plain HTTP on the tailnet.** At a `--t3` create, serve T3
with `tailscale serve --bg --http=80` and link the laptop to
`http://<name>.<tailnet>.ts.net`, with no wait for a certificate. Expected
to take a `--t3` create from about 47 s to 18–24 s on the laptop, and
from 55–75 s to 29–30 s in the cloud (see "Timings"). What the story
changes:

- **T3 off 127.0.0.1.** Run T3 on `127.0.0.2:3773` and serve
  `http://127.0.0.2:3773`, which the earlier spike found closes the
  bypass for T3's port: `tailscaled` forwards a direct connection only to
  127.0.0.1. The story checks first that the T3 CLI in the sandbox (`t3
  pair`, `t3 project add`, `t3 thread …`) still finds the server, and
  that DS9's own checks (`ds9-t3-serve`'s port test, the `curl` that
  tests the port) use 127.0.0.2 with `--noproxy`, since `NO_PROXY` covers
  only 127.0.0.1. If the CLI can't find it, T3 stays on 127.0.0.1 and the
  docs say the bypass is kept for T3's port. Other loopback servers stay
  exposed either way; that is a separate story.
- **`serve()` takes a scheme and a port.** Today it runs `--https=443`
  and saves one port in `/home/agent/.ds9/tailnet-serve`. It gains the
  listen scheme and port (`http` 80 or `https` 443). The file saves one
  line per served route, such as `http 80 3773`. A file with a bare port
  (the old form) reads as `https 443 <port>`.
- **`moved()` serves again every saved route,** each with its own
  scheme, then waits for T3's URL as today.
- **`ds9 serve <box> <port>` stays HTTPS on 443,** unchanged: it is for
  ports a person opens in a browser.
- **`ds9 pair` serves 443 on demand.** Create no longer runs `serve
  --https=443`. `pair` runs it (once; it is saved, so a move keeps it),
  then waits for `https://<name>.<tailnet>.ts.net` with today's 180 s
  probe before it prints the QR. The first `pair` of a sandbox waits for
  the certificate (about 33 s); later ones don't. Guest sharing uses the
  same route. When the phone check shows the app pairs over http, `pair`
  can switch to `http://<name>.<tailnet>.ts.net` and skip this.
- **URLs always use the MagicDNS name.** Link, pair and the probe never
  hand out the `100.x` address. The probe uses the short timing (2 s
  limit, 0.5 s sleep).
- **Link matching by host.** `environmentsAt` (used by `link`, `removed`
  and upkeep) matches a link whose host is `<name>.<suffix>`, with scheme
  http or https and port default or 3773, not the exact URL. So `rm` and
  the sweep find links made before the change. After a renewal under the
  new scheme, upkeep unlinks the old-scheme link of the same sandbox, so
  two links don't sit side by side until the old one expires.

  **Note (2026-12-02, the story):** that order can't work. T3 refuses a
  second link to one environment ("already linked at another address"),
  so the two links can't sit side by side. `link()`, used by `ds9 link`
  and by upkeep, unlinks the old link first, once the http URL answers,
  then links over http. If that link fails, it links the old URL back.
- **Tests the story adds:** a live test that moves an http-linked
  sandbox to the cloud and back, and checks the link is the same
  environment and answers (not tested in this spike). Unit tests for the
  saved-file forms, the host matching, and the old link's unlink after a
  renewal.
- **`docs/setup.md`, the policy.** Add 80 alongside 443 in both forms:
  `tag:sbx:80,443` in the `acls` rule, and `"ip": ["80", "443"]` in the
  grants form. The "If you narrow it" sentence says devices must reach
  `tag:sbx` on 80 and 443. Say what happens without the update: a `--t3`
  create waits 180 s for T3 and fails, and `ds9 pair` still works on 443.

### Cleanup

Sandboxes made and removed by name: `ds9-spike-http1`, `ds9-spike-h2`,
`ds9-spike-h3`, `ds9-spike-b1`, `ds9-spike-b2`, `ds9-spike-c1`,
`ds9-spike-c2`, `ds9-spike-cb1` and `ds9-spike-p80`. `ds9 ls` showed none
after. Links: the two made by hand (to `ds9-spike-http1` and
`ds9-spike-p80`) were unlinked by id. `ds9 rm` unlinked the rest. The
laptop's T3 had no link after. The throwaway CAs' private keys were
deleted; nothing was installed or trusted outside the scratch folder.

## A `--t3` create on the http link (2026-12-03)

For the story "Spike: time a --t3 create on the http link, and find what
slows tailscale up and the link". Branch `ds9/t3-timing`, from main
68488f7. `sbx` 0.54.1, Tailscale 1.104.4 in the sandbox and 1.104.2 on the
laptop, T3 0.1.13. Every sandbox was named `ds9-spike-…`.

The branch adds finer timing lines, which stay: `serve` writes one for
reading the saved routes, the serve call, saving the routes and the status;
a daemon start writes one for its check and one for its run; `link` writes
one for each of its seven parts. The unit suite passes with and without
`DS9_TIMING=1` (898 pass, 0 fail, 30 skipped). Two spike-only switches were
tried and taken out again (see "Each idea").

### Totals

The `create` timing line. Wall clock adds about 0.3 s.

| Create | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| `--t3`, laptop | 43.8 s (kit image rebuilt) | 17.8 s | 16.3 s |
| `--cloud --t3`, template in the record | 33.8 s | 33.0 s | 30.6 s |

Laptop run 1 rebuilt the kit image once (`sbx create` 30.4 s), since main's
kits had changed. Without that, a laptop `--t3` create takes 16–18 s and a
cloud one 31–34 s. Before the http link they took about 47 s and 55–75 s.

### The steps on the laptop

| Step | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| name check (list local + cloud) | 1.1 s | 0.9 s | 0.5 s |
| `sbx create` with the kits, network rules | 30.9 s | 4.1 s | 3.8 s |
| `mkdir`, Git identity | 0.4 s | 0.7 s | 0.3 s |
| tailnet: wait for `tailscaled`, free the old node, mint a key | 0.9 s | 0.9 s | 1.0 s |
| **tailnet: `tailscale up`** | **6.8 s** | **6.2 s** | **6.8 s** |
| T3: `tailscale serve` | 1.1 s | 1.5 s | 0.9 s |
| T3: wait for http 200 | 0.3 s | 0.6 s | 0.4 s |
| **T3: link** | **2.1 s** | **2.9 s** | **2.5 s** |
| T3: `t3 project add` | 0.1 s | 0.1 s | 0.1 s |
| **create** | **43.8 s** | **17.8 s** | **16.3 s** |

### The steps in the cloud

| Step | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| name check (list local + cloud) | 0.7 s | 1.5 s | 0.7 s |
| the sandbox made (API create, running, network mode) | 3.8 s | 4.1 s | 4.2 s |
| `mkdir` of the workspace | 1.4 s | 1.4 s | 1.1 s |
| Git identity | 1.9 s | 1.9 s | 1.8 s |
| tailnet: start `tailscaled` (check 0.6 s, run 2.1 s in run 3) | 2.8 s | 2.3 s | 2.7 s |
| tailnet: wait for it, free the old node, mint a key | 1.4 s | 1.0 s | 1.1 s |
| **tailnet: `tailscale up`** | **7.3 s** | **7.4 s** | **6.3 s** |
| T3: write settings | 1.7 s | 1.7 s | 1.3 s |
| T3: start the server (check 0.9 s, run 2.0 s in run 3) | 3.5 s | 3.0 s | 3.0 s |
| T3: `tailscale serve` | 3.5 s | 3.5 s | 3.1 s |
| T3: wait for http 200 | 0.7 s | 0.4 s | 0.4 s |
| **T3: link** | **4.3 s** | **4.2 s** | **4.5 s** |
| T3: `t3 project add` | 0.6 s | 0.6 s | 0.6 s |
| **create** | **33.8 s** | **33.0 s** | **30.6 s** |

In run 3, `serve` split into reading the saved routes 0.87 s (there are
none, so a failed read and a `test -e`), the serve call 0.45 s, saving the
routes 1.29 s (on stdin, so through `sbx --cloud exec`) and the status
0.47 s.

### Why `tailscale up` takes 6–7 s

**It waits for netcheck, which waits on UDP the sandbox blocks.** From the
tailscaled log of four creates (whole seconds):

| | Laptop run 1 | Laptop A | Cloud A | Cloud B |
|---|---|---|---|---|
| login starts | 0 | 0 | 0 | 0 |
| registered with control (Starting) | 1 | 2 | 1 | 2 |
| netcheck gives up on UDP | 4 | 5 | 4 | 5 |
| home DERP chosen | 6 | 6 | 5 | 6 |
| Running (`up` returns) | 7 | 6 | 5 | 6 |
| the `tailscale up` step | 6.8 s | not known | not known | not known |

Only laptop run 1's log was kept. The notes don't say which creates the
other three columns came from, so their step times are not known.

- **Login and the netmap take 1–2 s.** The key is accepted at once
  (`machineAuthorized=true`, no auth URL).
- **Then 4 s of netcheck.** `tailscale up` waits for the state Running,
  which needs a home DERP, which needs a netcheck report. The STUN probes
  (UDP 3478) get no answer: the sandbox's proxy refuses them, and `ds9`
  lists them as refused. netcheck waits about 3 s for them, then measures
  the DERP regions over HTTPS through the proxy (about 1 s), then connects
  to the closest.
- **In the cloud the exec adds 0.3–2.4 s** around the 5–6 s. That is the
  range actually seen: the cloud step took 6.3–7.4 s, the log reached
  Running at 5–6 s, and the runs can't be matched. Against the laptop, the
  cloud step is 0–1.2 s longer (6.3–7.4 s against 6.2–6.8 s). The key goes
  on stdin, so through `sbx --cloud exec`, and the script ends with a
  `tailscale status`. In cloud run 3 a write on stdin took 0.84 s more than
  a plain exec (saving the routes 1.29 s, the serve call 0.45 s).

**What didn't help, or wasn't the cause:**

- **Starting `tailscaled` earlier. Not tried.** On the laptop the kit
  starts it with the sandbox; DS9 waits 0.14–0.25 s for it. The log shows
  netcheck starts only once logged in, so an earlier daemon should gain
  nothing more. That is inferred from the log, not measured.
- **Knobs.** The `TS_…` names in the `tailscaled` binary's strings were
  scanned; none looks like it skips the STUN wait. That is a guess from the
  names; the source was not read. `TS_DEBUG_ALWAYS_USE_DERP=1`, tried by
  restarting `tailscaled` in a sandbox, reached Running in 5.6 s against
  6.1 s without it. With n=1, that is inconclusive, not a no. A tailnet DERP
  map without STUN might help, but that is a tailnet policy change for
  every device, not tried.
- **`--timeout`.** It only bounds the wait and turns a slow login into a
  failure. Not tried in a create.
- **The key.** Freeing the old node and minting the key take 0.6–0.9 s.
  They need only the name, so they could run during `sbx create` or the API
  create. Not tried, in parallel or earlier; about 0.7 s by arithmetic.

**A restart with a saved netmap is Running at once.** `tailscaled` 1.104
keeps the netmap on disk. Restarted with it, the node was Running 0.26 s
after the daemon started. So a stopped and started sandbox doesn't pay the
netcheck wait; a new node always does.

**The hang to the 120 s limit did not come back** in 10 logins.

**A certificate is still fetched.** With only `http 80` served,
`tailscaled` still asks Let's Encrypt for the node's certificate in the
background: it had one 34 s after the serve. It doesn't slow the create.
It means one certificate a create, as before, and a `ds9 pair` more than
about 35 s after the create probably doesn't wait. That last part was not
checked.

### Why the link takes 2–3 s, and 4–5 s in the cloud

| Part | Laptop (3 runs) | Cloud (3 runs) |
|---|---|---|
| ready: `command -v t3` in the sandbox | 0.14–0.34 s | 0.44–0.62 s |
| the laptop's `tailscale status` | 0.07 s | 0.08–0.10 s |
| read the saved routes | 0.13–0.17 s | 0.33–0.45 s |
| `t3 environment list` on the laptop | 0.23–0.75 s | 0.25–0.43 s |
| mint a code: `t3 pair` in the sandbox | 0.48–0.55 s | 1.42–1.99 s |
| the call: `t3 environment link` on the laptop | 0.53–1.12 s | 0.79–0.89 s |
| `t3 environment list` again | 0.33–0.35 s | 0.42–0.51 s |

- **The laptop's T3 CLI starts in 0.17 s** (`--version`, five runs). A list
  with no links took 0.22–0.25 s on its own. So of the three laptop calls,
  0.5 s is starting the CLI. The call itself, less that start, is
  0.4–0.9 s: the pairing exchange over the tailnet and T3's side of it.
- **In a cloud sandbox the T3 CLI takes 0.7 s to start.** `t3 --version`
  took 0.71–0.75 s there and `t3 pair` 0.78–0.81 s. The rest of the 1.4–2.0 s
  mint is the exec.
- **The second list can go.** `t3 environment link` prints `Linked <name>
  (<environment id>) with full-access access, until <date>.` DS9 lists
  again only to find that id: 0.33–0.51 s.
- **Ready and the routes can be skipped in a create.** The layer has just
  checked T3 and served the route. 0.3–1.1 s.
- **The mint and the list don't need each other,** nor the probe. Run
  beside `serve` and the probe, the mint costs nothing in the cloud, where
  `serve` takes 3 s.
- **No cheaper call.** The call is the pairing itself. `--from` links
  several at once, which a create doesn't need.

### Anything else above 1 s

Not covered by the four speed stories:

- **Starting the two daemons in the cloud: 5–6 s.** Each is a check and a
  run start. Only run 3 split them: the checks took 0.56 s (`tailscaled`)
  and 0.94 s (T3), the run starts 2.13 s and 2.02 s. So the numbers below
  are n=1. A run start is at least four round trips: make the run folder,
  write its record, spawn, and ask its state. On a new sandbox nothing is
  running, so both checks can go (about 1.5 s), and the T3 server's run can
  start beside `tailscaled`'s (about 2 s).
- **`serve` in the cloud: 3.1–3.5 s.** On a new sandbox there are no routes
  to read (0.87 s in run 3), and the routes can be written with the file
  API instead of stdin through `sbx --cloud exec` (1.29 s in run 3). The
  file API write was not timed. If it costs what a plain exec does (about
  0.45 s), it saves about 0.8 s; that is a guess. So 0.9–1.7 s in all. On
  the laptop only run 3 split `serve`: the read took 0.41 s, the call
  0.17 s, the save 0.17 s and the status 0.12 s. Skipping the read saves
  about 0.4 s there.
- **The key on stdin in the cloud: 0–1.2 s.** That is how much longer the
  cloud login step is than the laptop's (see "Why `tailscale up` takes
  6–7 s"). Written through the file API to a file and passed by path, the
  key would skip `sbx --cloud exec`. Not tried. The SDK's `files.write`
  takes no file mode, so it is not known whether the file is made 0600
  from the start or only chmodded after. See item 5 of the recommendation
  for what the story must do about the key on disk.
- **A changed kit image: about 27 s once** per laptop per kit change
  (`sbx create` 30.4 s). Known from the speed spike.
- **The cloud listing in the name check: 0.4–1.4 s** on every create,
  laptop ones too. In parallel with the local listing it saves only the
  local one (0.1–0.3 s).

The rest above 1 s is in the stories: the cloud `mkdir` (1.1–1.4 s), the Git
identity (1.8–1.9 s) and the T3 settings (1.3–1.7 s).

### Each idea

**Return from the login once the node is registered: tried, about 1.5–3.5 s
in the cloud, little on the laptop.** A spike-only switch ran the kit's
login with `tailscale up` in the background and returned as soon as the
state was Starting or Running. `tailscaled` carries on to Running alone.

| | Laptop E1 | Laptop E2 | Cloud E1 | Cloud E2 |
|---|---|---|---|---|
| tailnet login | 2.0 s | 1.8 s | 3.2 s | 3.1 s |
| T3 settings, server, `serve` | 0.7 s | 0.8 s | 8.9 s | 8.8 s |
| wait for http 200 | 5.3 s | 5.3 s | 0.6 s | 0.8 s |
| **create** | **15.9 s** | **16.4 s** | **30.1 s** | **31.3 s** |

On the laptop the probe takes up the wait: the laptop reached T3 about
5 s after the login returned, and nothing else was left to run. Login,
serve and probe took 7.9–8.0 s against 8.1–8.3 s. In the cloud, login to
the end of the probe took 12.7 s in both runs, against 14.1–16.7 s. The
totals vary by more than that, so the gain is not confirmed: n=2 a side,
inside the run-to-run spread (plain cloud run 3 took 30.6 s, cloud E1
30.1 s). `serve` took about 1 s longer while the node was still Starting;
not checked why.

The laptop E runs also show the risk. Their probe still went by name, so
the laptop looked up `<name>.<tailnet>.ts.net` before it had the node. That
is the early lookup that can break the laptop's name lookups for about a
minute. The 5.3 s probe includes it. And a login that registers but never
reaches Running would surface as the probe's 180 s timeout, with the
background `tailscale up`'s output and exit code lost. Item 4 of the
recommendation lists what the story needs.

**Print what the link prints: tried.** A spike-only switch printed `t3
environment link`'s stdout (the code scrubbed), which gave the line above.

### Recommendation

Ranked by gain for the work. Together, an estimate, not measured: a cloud
`--t3` create from 31–34 s to about 18–26 s, a laptop one from 16–18 s to
about 12–15.5 s. On the laptop, `sbx create` (3–4 s) and the tailnet's 6–7 s
until the laptop reaches the node are most of what is left.

The arithmetic, in seconds. It counts items 1, 2, 3 and 5 only. Item 4's
gain is not confirmed, and item 6 is not counted; both would add to it.

| Item | Cloud | Laptop |
|---|---|---|
| 1. cheaper link | 2.5–3.6 | 1.3–2.1 |
| 2. daemons with fewer round trips | 1.5–3.5 | none |
| 3. `serve` without the read and the stdin write | 0.9–1.7 | 0.4 |
| 5. login beside the workspace, key during the create | 3.4–4.3 | 0.9–1.5 |
| less: items 1 and 3 overlap | up to 0.5 | up to 0.3 |
| **saved** | **7.8–13.1** | **2.3–4.0** |
| **create, from 30.6–33.8 / 16.3–17.8** | **17.5–26.0** | **12.3–15.5** |

- **Item 1** is the link less the laptop's URL and the call, run by run:
  the cloud runs save 3.3–3.6 s, the laptop runs 1.3–2.1 s. That holds only
  if the mint and the first list hide fully behind `serve` and the probe.
  The cloud's low end keeps the 2.5 s first estimated, as a margin.
- **Items 1 and 3 overlap.** Item 3 makes `serve` shorter, so less of the
  mint hides behind it. In the cloud, `serve` and the probe would still
  take about 1.7–2.3 s against a mint of 1.4–2.0 s.
- **Item 2's low end** is the two checks only. Its high end also takes the
  T3 server's run (2.0 s) off the path. Both rest on run 3 alone.
- **Item 5** hides the workspace (cloud `mkdir` and identity 2.8–3.4 s,
  laptop 0.3–0.7 s) behind the much longer tailnet login, and moves freeing
  the node and minting the key (cloud 0.6–0.9 s, laptop 0.6–0.8 s) into the
  sandbox create.
- **Item 6 overlaps all of the cloud items.** Each of their savings is
  priced at today's cost of a call into a cloud sandbox, which item 6
  lowers. Adding its 5 s on top would count part of it twice.

1. **Cheaper link in a create (new story).** In a create, skip `ready` and
   the routes (the layer just did both). Mint the code beside `serve` and
   the probe, and run the laptop's list beside them too. Read the
   environment id from `t3 environment link`'s output, and list only when
   it can't be read. About 1.3–2.1 s on the laptop and 2.5–3.6 s in the
   cloud (see the arithmetic above). `ds9 link` and upkeep keep today's
   checks.
   - **The fallback list is required.** The `Linked <name> (<id>) …` line
     is T3 0.1.13's human-readable text, and a later T3 may change it.
   - **A failed probe leaves a code.** A code minted beside the probe stays
     live in T3 when the probe fails. It expires on its own after 10
     minutes (`--ttl 10m`). With item 4 the probe fails more often, so
     this happens more.
   - **The mint needs the T3 server up.** If it is not yet, the mint must
     wait or retry.
2. **Start a new cloud sandbox's daemons with fewer round trips (new
   story).** On a new sandbox, skip both "already running" checks, and
   start the T3 server's run beside `tailscaled`'s, right after the
   sandbox runs. 1.5–3.5 s in the cloud. Could share a story with item 3.
   - **Settings first.** The T3 server starts after its settings are
     written. So the settings must be written first, and the T3 layer,
     which needs the tailnet layer, must be ordered differently.
   - **Only where nothing runs yet.** The code warns that a second start
     races the first, and `ensureService` is also used by `moved` and
     `started`. So skip the checks only in `created`, in the cloud, from a
     template that starts nothing.
   - **One run.** The split into checks and run starts comes from cloud
     run 3 alone. The story should time it again.
3. **`serve` without the read and the stdin write (add to "Fewer round
   trips for a create's small steps").** On a new sandbox, don't read the
   saved routes; write them with the file API, not on stdin. 0.9–1.7 s in
   the cloud, about 0.4 s on the laptop, each from run 3 alone, and the
   file API write not timed. That story's other items stand:
   the Git identity (1.8–1.9 s in the cloud now) and the T3 settings
   (1.3–1.7 s).
4. **Return from the login once registered (fold into "Probe T3's http
   link by the node's IP, and add the project while it waits"), with these
   conditions.** That story's reordering saves little today: the probe
   already answers in 0.3–0.7 s, because the node is Running before
   `serve`. Only the early return could make it pay. The story needs:
   - **The probe by IP first. This is a hard prerequisite.** With the
     early return, a probe by name looks up `<name>.<tailnet>.ts.net`
     before the laptop has the node. That can break the laptop's name
     lookups for about a minute. The spike's laptop E runs did this. Don't
     ship the early return without the probe by IP.
   - **A bounded wait for Running before `link`.** If the node never gets
     there, fail with `tailscaled`'s state in the error (from `tailscale
     status --json`), not with the probe's 180 s timeout. Keep the
     background `tailscale up`'s output and exit code for that error.
   - **A key file that outlives `up`'s read of it.** The kit's login
     script deletes the key file when it exits. With `up` in the
     background, the script can exit and delete the file before `up` has
     read it. Delete it only once the state is Starting or later (the key
     was used), or when the login fails.
   - **More runs before the estimate changes.** The gain is not confirmed:
     n=2 a side, inside the run-to-run spread. Run at least 5 creates a
     side, plain and early. Until then the story's estimate is "0 to about
     3 s in the cloud, unconfirmed; little on the laptop".
5. **Log into the tailnet while the workspace is set up (story stands).**
   Its 3 s estimate holds for the cloud (`mkdir` and identity 2.8–3.4 s);
   on the laptop it is 0.3–0.7 s. Add to it: free the old node and mint
   the key during the sandbox create (about 0.7 s). Add these rules too:
   - **Free the old node only after the name check.** If the create then
     fails, that node is gone, though no sandbox DS9 can see has the name.
     The story should say whether that is fine.
   - **A failed create leaves a key.** It is one use, already approved,
     tagged, and expires after 10 minutes. Delete it through the API when
     the create fails, or state that the 10-minute expiry stands.
   - **If the key goes through the file API** (see "Anything else above
     1 s"), write it atomically as 0600 from the start, for example into a
     0700 folder made first, and delete it on every path. If the create
     stops between the write and the login, the key sits on disk until it
     expires, and anyone in the sandbox could add a tagged node with it.
6. **Find a cloud sandbox once per create (story stands, estimate up).**
   A cloud `--t3` create now likely makes more calls into the sandbox than
   the 19 counted on 2026-12-02: the run starts, `serve` and the link
   added some. So it should save more than its 5 s. The calls were not
   counted; that is a guess, and the story should count again.

Not recommended: `tailscaled` knobs, an earlier daemon on the laptop, and
`--timeout` (see "Why `tailscale up` takes 6–7 s"). This rests partly on
reasoning. Not tried: `--timeout`, starting `tailscaled` earlier, and
minting the key earlier or in parallel. Tried once (n=1, inconclusive):
`TS_DEBUG_ALWAYS_USE_DERP`.

### Cleanup

Sandboxes made and removed by name with `ds9 rm --force`: `ds9-spike-l1`,
`ds9-spike-l2`, `ds9-spike-l3`, `ds9-spike-c1`, `ds9-spike-c2`,
`ds9-spike-c3`, `ds9-spike-e1` (twice: the first try of the switch failed
at the login and the create removed it), `ds9-spike-e2`, `ds9-spike-ce1`
and `ds9-spike-ce2`. `ds9 ls` showed none of them after. No link was made
by hand; `ds9 rm` unlinked the rest, and the laptop's T3 had no link after.
No template was built or removed.

## HTTPS on a new sandbox (2026-12-03)

For the story "HTTPS on a new sandbox stopped working: find out why, and
stop fetching a certificate on every create". Branch `ds9/https-cert`, from
main 932866e. `sbx` 0.54.1, Tailscale 1.104.4 in the sandbox and 1.104.2 on
the laptop, T3 0.1.13. Sandboxes were named `ds9-spike-hc…`; the live tests
name theirs `ds9-live-…`.

### The error: Let's Encrypt's weekly limit for the tailnet

A plain `--tailnet` sandbox, then `tailscale serve --bg --http=80` in it.
The `tailscaled` log, names replaced:

```
17:16:22 serve: creating a new proxy handler for http://127.0.0.1:3000
17:16:22 health(warnable=tls-cert-pending): error: Fetching TLS certificate via ACME for: <name>.<tailnet>.ts.net
17:16:22 cert("<name>.<tailnet>.ts.net"): registered ACME account.
17:16:22 cert("<name>.<tailnet>.ts.net"): acme: using dns-01: Funnel is not enabled for <name>.<tailnet>.ts.net:443
17:18:22 cert("<name>.<tailnet>.ts.net"): getCertPEM: 429 urn:ietf:params:acme:error:rateLimited: too many certificates (50) already issued for "<tailnet>.ts.net" in the last 168h0m0s, retry after 2026-12-03 18:25:14 UTC: see https://letsencrypt.org/docs/rate-limits/#new-certificates-per-registered-domain
17:18:22 cert refresh: <name>.<tailnet>.ts.net: 429 urn:ietf:params:acme:error:rateLimited: …
```

- **It is the 50 certificates a week for one registered domain.** The
  error names `<tailnet>.ts.net` as that domain: `ts.net` is on the public
  suffix list, so each tailnet counts as its own. Not the limit on accounts per
  IP: the account registered at once.
- **It clears one certificate at a time.** Let's Encrypt's docs say this
  limit refills one certificate every 202 minutes (3 h 22 min), not all at
  once a week on. So after 18:25 UTC there is one, then one about every
  3 h 22 min, until fewer than 50 were issued in the last 7 days. That is
  from their docs; only the first retry time was seen here.
- **Why `pair` waited 180 s and said nothing.** The ACME client retries a
  429 until its context ends. The refresh loop gives it 2 minutes, then logs
  the error. `ds9 pair` only probes the URL, so it times out at 180 s.
- **Where the 50 went.** Every `--t3` create fetched one (below): each
  new sandbox name is a new certificate. A move keeps the name, and Let's
  Encrypt counts a renewal of the exact same name under its own limit (5 a
  week for one set of names), not the 50, so moves likely used up none;
  that is from Let's Encrypt's rules, not checked here. Asks refused with a
  429 issue nothing, so they use up none either. The spikes this week made
  dozens of `--t3` creates, and a full live run makes several more new
  names.

### Why a create fetched one with only http served

**A bug in Tailscale 1.104's certificate refresh loop.** Read in the
source of v1.104.4, `feature/acme/refresh.go`: the loop runs while the node
is Running and `serveConfigUsesACMECerts` is true. That function returns
true for any web entry, and the loop asks for a certificate for every web
entry's host. `tailscale serve --http=80` makes a web entry, so the loop
fetches a certificate for the node's name at once, and tries again every
hour until it has one. The node's MagicDNS and the tailnet's HTTPS setting
only make the name eligible; the serve entry is the trigger.

- A plain `--tailnet` sandbox with nothing served fetched nothing, and had
  no ACME account, in 40 s.
- Tailscale fixed it upstream on 2026-10-10 ("feature/acme: only refresh
  certs for HTTPS serve entries", #21736): the loop now skips a web entry
  whose port isn't HTTPS. The fix is in 1.106.0 and later. It is not in any
  1.104 release (1.104.7 is the last). 1.106.3 came out 2026-12-02.

### The change: the http link is a TCP forward

`serve()` runs `tailscale serve --bg --tcp=<listen> tcp://127.0.0.1:<port>`
for an http route, in place of `--http=<listen> http://…`. A TCP forward is
not a web entry, so the refresh loop doesn't start. The client still speaks
plain HTTP to it; it is what T3's bare port did in the cert spike, where the
link worked. HTTPS routes are unchanged: `ds9 pair` and `ds9 serve` still
run `--https=443`, and that is now the only thing that fetches a
certificate.

- **The saved route is unchanged,** `http 80 3773`, so a move or an older
  file serves the TCP form.
- **Checked live.** The serve status was `{"TCP":{"80":{"TCPForward":
  "127.0.0.1:3773"}}}` and no web entry. 2.5 minutes after a `--t3` create,
  the log had no certificate line and the state folder had no ACME account.
  The create took 17.2 s, about as before (16–18 s).
- **A node that already has an http web entry on 80** refuses the TCP form:
  `cannot serve TCP; already serving web on 80`. DS9 serves the http route
  only on a new node (a create, or the arrival of a move), so it doesn't
  meet this. A sandbox made before this change keeps its web entry, and its
  refresh loop, until it is removed.
- **Not taken: Tailscale 1.106.** It would fix the loop and keep
  `--http=80`, but it is one day old and would change more than this. The
  TCP form works with either version.

### The live suite

Every check that needs HTTPS now shares one `--t3` sandbox: the http link,
that the create asked for no certificate (the log and the ACME account,
read as root; only a word is printed), the first and second `pair`,
an https link moved to http by `ds9 link`, `ds9 serve` of another port on
443 answering the laptop, 443 given back to T3, `rm` finding an https link,
and no link or node after. The plain `--tailnet` test no longer serves. A
full live run then fetches one certificate, not one for each `--t3`
sandbox it makes.

### Live results

- **Unit suite:** 898 pass, 0 fail, 30 skipped. Typecheck clean.
- **Passed, with the TCP route:** "tailnet: a sandbox on the tailnet is one
  node" (14 s), "an http-linked T3 sandbox keeps its link across a move to
  the cloud and back" (260 s) and "cloud: a T3 sandbox made in the cloud
  moves to the laptop and keeps its link" (132 s). So the TCP form links,
  and a move serves it again on both sides.
- **The https test, while the limit held (17:33 UTC):** the create (22 s),
  the http link, `ds9 link` and "no certificate asked" passed. The first
  `pair` timed out after 180 s, as expected: no certificate could be issued
  before 18:25 UTC.
- **The https test again, just after the slot freed (18:25:44 UTC):** the
  create (19 s) and every step before `pair` passed again. `pair` timed out
  again. A plain `--tailnet` sandbox serving `--https=443` at 18:31 got the
  answer: still `rateLimited`, now `retry after 2026-12-03 21:48:40 UTC`.
  So the one certificate freed at 18:25 went to another sandbox. Other
  worktrees were running `--t3` creates and live suites on main at the
  time, and each still fetches one. 21:48:40 is 202 minutes after 18:25:14,
  which matches the refill in Let's Encrypt's docs.
- **Not checked live: `pair` and `ds9 serve` over HTTPS,** and the rest of
  the https test after `pair`. They need one free certificate that nothing
  else takes first.

### When pair and serve work again

The limit frees one certificate every 202 minutes: the next at
21:48:40 UTC, then about every 3 h 22 min. Whoever asks first gets it. On
main, every `--t3` create, every move of a `--t3` sandbox, and every hour of
a running `--t3` sandbox without a certificate asks for one. Only a new
name uses up one of the 50, but any of them can take a freed slot first. So
until this branch is on main and those sandboxes are gone, `pair` can keep
losing the race. After that, only `ds9 pair` and `ds9 serve` ask. The limit is fully
clear once fewer than 50 certificates were issued in the last 7 days; when
that is depends on when this week's were issued, which wasn't looked up (a
certificate-transparency search would send the tailnet's name out).

### What to do

1. **Merge this change,** so a create and a move fetch nothing.
2. **Remove `--t3` sandboxes made before it.** Their http web entry keeps
   the refresh loop asking every hour.
3. **Run the https live test once a slot is free,** with nothing else
   making sandboxes: `DS9_LIVE=1 node --test --test-name-pattern="pairs
   and serves over https" test/live/live.test.ts`. One run costs one
   certificate.
4. **Later, Tailscale 1.106 in the kit** (once it has been out a few weeks):
   upstream's fix, and a second guard if a later change brings `--http`
   back.

### Cleanup

Sandboxes made and removed by name with `ds9 rm --force`: `ds9-spike-hca`,
`ds9-spike-hct` and `ds9-spike-hcb`. The live tests made and removed theirs
(`ds9-live-…`, five in all). `ds9 ls` showed none of mine after. No link
was made by hand; the laptop's T3 had no link to a sandbox of mine after.
Certificates issued to sandboxes of mine: none (every request was refused).

## An exec counts as use, and the stored sign-in's time stays put (2026-12-03)

Two small measurements for the review of the T3 sign-in story.

**An `sbx exec` sets a laptop sandbox's last use.** A plain laptop sandbox,
`ds9-live-clock`, made at 16:57:05 UTC. `sbx ls --json` gave
`last_used_at` 16:57:08 and `running`. 90 seconds later, with nothing
attached, it read `stopped`, `last_used_at` unchanged. Then `sbx exec
ds9-live-clock sh -c true` printed `sandbox ds9-live-clock — started`, and
`last_used_at` was 16:58:54, the time of the exec. So an exec both starts a
stopped laptop sandbox and refreshes its last use. An hourly check run in
the sandbox would keep the sweep's 4-hour idle stop from ever coming. The T3
upkeep looks on the laptop first for that reason.

The same sandbox has `/proc/net/tcp` and `ss`, but neither `awk` nor
`pgrep`. The T3 layer's port checks use `/proc` and plain `sh`.

**The stored sign-in's `updatedAt` is the store's time.** The Docker API's
`ds9-claude` secret read `updatedAt` 14:51:09.446Z; the laptop's record
says the store was at 14:51:09.139Z. Cloud T3 threads used the sign-in for
hours in between, so use doesn't change it. The record keeps it, to notice a
store from another laptop.

Removed: `ds9-live-clock`, by name. `ds9 ls` showed no `ds9-live-` sandbox.

## A T3 thread in a linked sandbox, and the sidebar (2026-12-03)

Workbook task: "Spike: start a T3 thread in a linked sandbox and see it in
the T3 sidebar". The first pass (12-02) stopped because threads in a sandbox
couldn't sign in to Claude. With the sign-in merged, both sides now offer
Claude to `delegate_task` (`canRunChildTask` true).

### Setup

- The caller was a T3 thread on the laptop, in auto mode, T3 0.1.13 on both
  sides.
- `ds9-spike-sbloc`: `ds9 create --t3 --repo octocat/Hello-World` on the
  laptop, 21 s.
- `ds9-spike-sbcld`: the same with `--cloud`, 37 s, with the stored
  `ds9-claude` sign-in.
- Every thread got "Reply with the single word: pong", then "Reply with:
  pong again", on Claude Haiku 5.5 at low effort.
- "The sidebar" here is what the laptop's T3 server reports: its thread
  list and search, which the sidebar renders. Nobody looked at the window.

### 1. Does the thread show in the laptop's sidebar?

**The laptop's T3 server doesn't list them. Whether the app's sidebar does
is not known until the check below.** The sidebar is drawn by the desktop
app, which already handles linked environments (the card's link names one),
and nobody looked at the window. What the server reports:

- `t3_thread_list` on the laptop, all projects with subagents, didn't list
  it while it ran or after. `t3_thread_search` for its title found nothing.
- The sandbox's own list had it, with `delegatedFrom` naming the laptop
  thread that started it. A delegated thread arrives settled there.
- The calling thread on the laptop got a **subagent item** in its timeline,
  titled as the delegation, with the status and the reply ("pong"), and a
  `t3-thread://v2/<sandbox environment>/<thread>` link. The follow-up got a
  second such item. So the server shows the work as a sub-agent card inside
  the calling thread.
- The laptop's server doesn't list a thread started with the sandbox's CLI.
  Only a read of that environment finds it.

Laptop and cloud behaved the same. Live status: `delegate_task` returned
`running`, and the item turned `completed` with the reply. A pong takes 2 s,
so a read in between never caught it running.

Whether the app itself shows linked environments' threads, or opens the
card's link, can only be seen in the window. See "A check for Dylan".

### 2. Which ways start a thread?

| Way | From | Worked |
| --- | --- | --- |
| `delegate_task`, `target: {environmentId, projectId}` | a laptop T3 thread | yes, laptop and cloud, about 2 s |
| `ds9 exec <box> -- t3 thread start [--title T] [--provider claudeAgent --model M] [--wait --json] /home/agent/workspace "<message>"` | a plain terminal | yes, laptop and cloud, 2.7 s with `--wait` |
| the laptop's `t3 thread start` | a plain terminal | no: it has no environment flag, so it only reaches the laptop's own T3 |

The sandbox's CLI needs no `--base-dir`, and takes the project as its path.
Without `--wait` it prints the thread id and returns.

### 3. What does the caller need?

- **From a terminal: only the sandbox's name.** The project is
  `/home/agent/workspace`.
- **From a T3 thread: the environment id and the project id.** The laptop's
  `t3_environment_links` shows a laptop sandbox's link by its name, but a
  cloud sandbox's by its `sbx` id (`sbx-001m…`). So a thread can't find a
  cloud sandbox by name. `t3_project_list` on the environment gives the
  project, but needs the environment first.

So `ds9 create --t3 --json` now prints `environmentId` and `projectId` (this
branch). The environment id is the one the create's link found, by the
sandbox's URL in `t3 environment list --json`, so there is no second list.
If it is missing, the create warns. The project comes from
`/home/agent/.ds9/t3.json`. `ds9 link --json` gives both too, for a sandbox
made before this or a lost output. A sandbox with no checkout has no project, as
the first pass found, so `projectId` is left out. Checked live on two laptop
sandboxes, with and without a checkout: the ids matched the laptop's links
and the sandbox's project list.

An unlink (`t3 environment unlink`) and a new `ds9 link` kept the
environment id: it is the sandbox server's own id.

### 4. With the laptop closed

Not tested with the laptop closed. What was tested:

- A thread started in the cloud sandbox with the CLI, without `--wait`,
  so nothing watched it. It finished in 1.5 s, and the laptop read it back
  later.
- The laptop's link to the cloud sandbox was removed (`t3 environment
  unlink`). A thread started in the sandbox then still ran and replied.
  After `ds9 link`, 5 s, the laptop listed it under the same environment id.

So a cloud thread of a few seconds doesn't need the laptop's T3: the server
is in the sandbox, and Claude signs in through Docker's proxy. The laptop's
T3 kept running in these tests; an unlink is not the laptop being away. Not
tested: the laptop asleep or closed; a thread of several minutes; whether
the cloud sandbox's time limit or idle stop ends a thread while no laptop
renews it; whether the calling thread gets its completion when the child
ends while the laptop is away; whether the sidebar catches up.

### 5. Results and follow-ups

Yes, from both sides:

- The result came back as a completion notification ("pong"), and
  `task_status` gave it as `summary`.
- `t3_thread_send` to the finished thread ran a second turn in the same
  thread ("pong again"). Unlike 2026-11-01, it now returns a task id and
  sends a completion notification.
- From a terminal, `t3 thread send --wait --json` gives the reply.

One limit: a thread the CLI starts runs in full access. The laptop thread,
in auto mode, could read it but not settle it
(`runtime_mode_escalation_denied`). Sending to it was not tried.

### A check for Dylan (2 minutes)

1. `ds9 create --t3 --repo octocat/Hello-World --json`. Keep the name,
   `environmentId` and `projectId`.
2. In a T3 thread on the laptop: "Delegate 'Reply with the single word:
   pong' to environment `<environmentId>`, project `<projectId>`."
3. Look at the sidebar. Is there a new thread, under any project or
   environment? Then look in the calling thread: is there a sub-agent card,
   and does a click open the sandbox's thread, with its messages?
4. In a terminal: `ds9 exec <name> -- t3 thread start --title "terminal
   pong" /home/agent/workspace "Reply with the single word: pong"`. Does it
   show anywhere in the app?
5. `ds9 rm --force <name>`.

If a new thread shows in the sidebar, nothing is blocked. If not, but the
card opens the thread, the app reaches linked environments, and the gap is
only the sidebar. If nothing opens it, the app shows these threads nowhere.

### Decision

- **A thread is started with `delegate_task`, `target: {environmentId,
  projectId}`,** from a T3 thread. From a terminal it is `ds9 exec <box> --
  t3 thread start … /home/agent/workspace "<message>"`, and `t3 thread
  send` for a follow-up.
- **`ds9 create --t3 --json` prints `environmentId` and `projectId`**
  (done on this branch). The terminal route needs only the name.
- **The laptop's T3 server doesn't list these threads. Whether the app's
  sidebar does is not known until the check above.** The server shows a
  delegated thread only as a sub-agent card in the thread that started it,
  and doesn't list a terminal-started one. If the check finds no thread in
  the sidebar, that blocks "watch sandbox work in the sidebar" as asked. Per
  the story, stop here and ask Dylan before building the other stories in
  this group.
- **Other ways into the sidebar, for Dylan to choose from.** None was tried.
  - A wrapper thread on the laptop (not tried). An ordinary laptop T3 thread
    whose only job is `delegate_task` to the sandbox. That thread is in the
    sidebar today, with its title and status, and holds the sub-agent card
    that links to the sandbox's thread. It needs no new T3 feature, so it is
    the obvious stopgap. `ds9` itself could start it.
  - Adding the sandbox to the desktop app over plain HTTP (not tried).
    `docs/usage.md` says plain HTTP doesn't affect the desktop app's link,
    so the app can likely reach the sandbox's tailnet URL directly. Then the
    HTTPS timeout on new sandboxes doesn't block this route, as it does
    `ds9 pair`.
  - A laptop project that runs in a linked environment (not tried). Check
    whether T3 supports one. If it does, its threads are laptop sidebar
    threads.
  - Asking T3 upstream (not tried) for a sidebar that merges the threads of
    linked environments. `delegatedFrom` and the v2 thread links already
    exist.
- Not covered: Dylan's 12-02 comment, how a phone's T3 app (not its
  browser) pairs from a link sent in a chat.

### Cleanup

Removed by name: `ds9-spike-sbloc`, `ds9-spike-sbcld`, and two sandboxes
made to check the ids, `ds9-spike-sbids` and `ds9-spike-sbnorepo`. `ds9 rm`
unlinked them. The one link removed by hand (the cloud sandbox's, for the
test above) was linked again by `ds9 link`, then removed by `ds9 rm`. `ds9
ls` and the laptop's links showed none of them after. The delegated threads
settled themselves. The four CLI-started threads ended `completed` and went
with their sandboxes, unsettled. That departs from the brief, which said to
settle every thread. The laptop's thread was refused, and T3's CLI (0.1.13)
has no command to settle a thread, so the sandbox's CLI couldn't either.

## The early return from the login, measured (2026-12-03)

For the story "Probe T3's http link by the node's IP, and add the project
while it waits", which builds the early return only if it pays. Branch
`ds9/speed-t3`, with the story's probe by IP and the two other speed stories
in ("Link faster in a create", "Start a new cloud sandbox's daemons with fewer
round trips"). A switch, not committed, ran the login with `tailscale up` in
the background, returned once the state was Starting, and waited for Running
before the link. Ten `create --cloud --t3`, plain and early in turn, each
removed by name.

| | Run 1 | Run 2 | Run 3 | Run 4 | Run 5 | Mean |
|---|---|---|---|---|---|---|
| plain: login to the link's end | 11.7 s | 11.6 s | 11.8 s | 12.7 s | 12.4 s | 12.0 s |
| early: login to the link's end | 14.0 s | 13.4 s | 13.6 s | 13.2 s | 13.2 s | 13.5 s |
| plain: create | 30.2 s | 22.3 s | 22.5 s | 24.7 s | 30.2 s | 26.0 s |
| early: create | 25.9 s | 25.4 s | 25.0 s | 26.4 s | 23.9 s | 25.3 s |

"Login to the link's end" is the login, `serve`, the wait for http 200, the
wait for Running (early only) and the link call.

- **The early return costs about 1.5 s.** The login took 3.0–3.1 s against
  6.9–7.3 s. But the probe then took 5.4–5.5 s in every early run, against
  0.4–0.5 s: two tries that ran into curl's 2 s limit, then the answer. The
  wait for Running took 0.7–1.0 s more. The sandbox's address was known at
  Starting in all five, so every probe went by IP.
- **So it is left out.** Only the probe by IP was built.
- **The create totals mislead here.** In four of the ten runs (plain 1 and 5,
  early 2 and 4) the laptop's `t3 environment list` took 10.8 s. It asks
  each linked environment whether it answers, and one that doesn't (here
  probably another agent's sandbox) costs about 10 s. The list runs beside
  `serve` and the probe now, so the early runs' long probe hid it. Before,
  a create listed twice, one after the other.

## A laptop sandbox on the tailnet through Docker's proxy (2026-12-03)

Story DS9-01M8YK2PE4A6KEG15TFJYMQZT5. Two laptop sandboxes on the tailnet,
A and B (`--tailnet`, sbx 0.54.1, Tailscale 1.104.4), under the policy in
`docs/setup.md` step 7. In B, 3773 and 3000 answered on loopback, and the
tailnet forwarded 80 to 3773 and 443 to 3000. Names and addresses below are
`<tailnet>`, `100.x.y.z` and `tailxxxxxx`.

### 1. Docker's proxy reaches the tailnet as the laptop

From A with plain `curl -m 5`, through Docker's proxy:

- B's name on 80, 3773 and 3000, and B's address: 200 on every port.
- B's short MagicDNS name (`http://<B>:3773/`): 200. The proxy runs on the
  laptop and resolves with the laptop's search domain.
- The laptop's own tailnet address on 3773, where the laptop's T3 server
  listens on every interface: 200. A closed port there gave 502, so the
  proxy did connect.
- Skipping the proxy (`--noproxy '*'`) gave the same: 200 from the laptop.
  Docker's intercept on the direct path is the laptop too.

So a laptop sandbox reached every device on the tailnet as a member, past
the `tag:sbx` rules. No other device was touched.

### 2. What `sbx policy` can deny

`sbx policy deny network` takes exact names, `*.` and `**.` wildcards, IPs
and CIDR prefixes, IPv6 too, with an optional port. A rule is global by
default; `--sandbox` scopes it to one sandbox. A deny beats an allow, `**`
included. A direct connection to a name is also checked against CIDR rules
for the address it resolves to.

A deny scoped to A, `**.ts.net,100.64.0.0/10,fd7a:115c:a1e0::/48`, turned
every check above into 403 from the proxy, the short name too. The direct
path ended with an empty reply (curl exit 52). A public name that resolves
into 100.64.0.0/10 (`100.100.100.100.nip.io`) was refused too, so a DNS
trick doesn't get past the CIDR rule. `*.ts.net` alone would not do: a
node's name is two labels under `ts.net`.

What DS9 needs still works with the deny in place. Tailscale's control plane
(`controlplane.tailscale.com`) and DERP (`derpN.tailscale.com`) are not under
`ts.net` and not in 100.64.0.0/10: A logged in and pinged B over DERP. A
`--t3` sandbox made with the deny was linked as usual, and its proxy log had
no hit on the deny. The T3 link, pairing and `ds9 serve` come in to the
node; they don't go out through the proxy.

No global rule was needed. DS9 now adds the deny to every laptop sandbox it
makes, open or restricted, before any allow. A move to the laptop adds it
again, even when the rules couldn't be read.

### 3. One sandbox to another, through its own node

`tailscale nc` returned nothing because it ends the connection when its
stdin ends. `printf 'GET / ...' | tailscale nc <B> 80` sends the request
and closes before the reply comes back over DERP (77 ms and more here).
With stdin held open, `(printf ...; sleep 4) | tailscale nc <B> 80` got
B's 200. On 3773, 3000 and the laptop it got nothing: the policy drops
them, with no error.

For ordinary HTTP clients, tailscaled can be a proxy itself:
`--outbound-http-proxy-listen=127.0.0.1:1055 --socks5-server=127.0.0.1:1055`
(one port serves both). From A, with the deny in place:

| Through A's own node (`--proxy http://127.0.0.1:1055`, or `socks5h://`) | Result |
| --- | --- |
| B's name on 80, B's short name, B's address | 200 |
| B's name on 443 (a TCP forward, so plain http) | 200 |
| B's name on 3773 and 3000 | nothing (curl timeout) |
| The laptop on 3773 | nothing (curl timeout) |

Short names resolve there, though the node runs with `--accept-dns=false`.
DS9's `ds9-tailscaled` now starts tailscaled with both flags, on loopback
only, and the kit's agent context says how to use it. A sandbox made before
this change keeps the old script, which the kit image copied in when it was
built: a restart runs it again, and a move runs the sandbox from a template
of its own files. Such a sandbox has no node proxy until it is made again.

### 4. A cloud sandbox

Checked 2026-12-03, after the merge, with one cloud `--tailnet` sandbox
(`ds9-spike-pxc`, removed). A cloud sandbox has no `HTTP(S)_PROXY` set;
its traffic goes out through Docker's cloud network. Target: the laptop's
T3 server on port 3773, which listens on every address, by tailnet IP and
by MagicDNS name. `curl -m 8`:

| Path | By IP | By name |
|---|---|---|
| ordinary (Docker's cloud network) | refused (000) | refused (000) |
| `--noproxy '*'` | refused (000) | refused (000) |
| the node's proxy, `127.0.0.1:1055` | refused (000) | refused (000) |
| control: `https://example.com/` | 200 | |

The node's proxy was listening and reached the internet (200), so its
refusal is the policy's (no `tag:sbx` -> members). Docker's cloud network
has no path to the tailnet, so cloud sandboxes need no deny, and DS9 adds
none.

### Review fixes

- **Old sandboxes.** `ds9 start` on the laptop and the hourly sweep read
  `sbx policy ls` once and add the deny to each DS9 laptop sandbox whose
  own rules lack any of it.
- **A move to the laptop** adds the deny as soon as the arrival is listed,
  before it starts or anything runs in it, and again when its rules are put
  back.
- **A deny that is already there.** sbx 0.54.1 answers
  `Already covered in policy local (scope: sandbox:<name>): **.ts.net
  [tcp,udp] (by rule "…")` for each entry and exits 0. A second deny is
  harmless, so DS9 needs no special case.
- **IPv4-mapped IPv6 and numeric forms.** `sbx policy deny` of
  `::ffff:100.64.0.0/106` answers "Already covered … 100.64.0.0/10": sbx
  folds the mapped range into the IPv4 one, so DS9 doesn't add it. From a
  laptop sandbox with the deny, the laptop's tailnet address on 3773 as
  `[::ffff:100.x.y.z]`, as one decimal number and as hex: 403 through
  Docker's proxy ("Denied by local rule"), nothing past it. curl turns the
  decimal and hex forms into the dotted address before the proxy sees them.
- **Subnet routes.** The deny also holds every subnet a peer advertises
  (`PrimaryRoutes` in the laptop's `tailscale status --json`), without a
  default route, which is an exit node's. This tailnet has no subnet routes
  and the laptop doesn't accept routes, so this part is checked only by the
  unit tests. An exit node only changes where a sandbox's internet traffic
  leaves: through the exit node, as the laptop.
- **The live test** now also checks B's IPv6 tailnet address, and the
  laptop as a mapped and as a decimal address, all refused. Through A's own
  node it checks a CONNECT tunnel and SOCKS5 to B's 443, which is the path
  an `https://` URL takes.

### The live test

`tailnet: a laptop sandbox reaches another sandbox only on 80 and 443,
through its own node, and Docker's proxy reaches no tailnet address`. It
listens on the laptop's own tailnet address on a free port, makes A and B,
and checks both paths, the direct one too. It passed in 71 seconds.

## The SDK's sandbox object across a stop and a start (2026-12-03)

The question: can DS9 keep the SDK's `Sandbox` object for a cloud sandbox,
instead of getting it by id before every call? One cloud sandbox,
`ds9-live-sc-obj`, made by `ds9 create --cloud`, and a small script on
`@docker/sandboxes` 0.53.0.

What the object holds. `processes` and `files` go to the endpoint saved in
the object (`core.endpoint`), and refuse to start if the saved status isn't
`running`. `networkPolicies`, `renewTimeout` and `refresh` go by the
sandbox's id. `stop`, `start` and `delete` send the saved etag as
`If-Match`.

Results:

- Two gets with nothing changed between them give the same etag and the
  same endpoint.
- An object got before a stop still works after a start: exec, write,
  read, network rules and renew all succeed. The endpoint is the same
  after the start. The boot id is the same too, so a stop is a pause, not
  a reboot.
- The etag changes on a stop, a start and a renew. An object with an old
  etag gets 412 `failedPrecondition` ("resource version changed; refresh
  the resource") from `stop`. So stop, start and delete need a fresh get.
- An exec through an old object on a stopped sandbox doesn't fail. It
  wakes the sandbox (about 1.9 s) and runs; the sandbox stays `running`.
  An object got while it is stopped refuses instead ("The endpoint is not
  ready").
- When the sandbox is gone, a get answers 404. An old object's exec, read
  and write answer 403 `permissionDenied` ("Endpoint credential acquisition
  failed"), not 404. Its network rules, renew and stop answer 404.

What DS9 does with this (story "Cache the SDK's cloud sandbox object per
id"). The cloud API keeps one object per id for the process. A create
keeps the object it made, and the wait for running keeps the running one.
Exec, files, network rules and renew use the kept object. Stop, start and
rm always get it afresh, since they send the etag. Nothing is kept after a
stop, so a DS9 stop is never undone by a later exec in the same process.
On a 403 or a 404 from a kept object, the object is dropped and the
sandbox got again: a 404 there is `SandboxGone`, so a gone sandbox's name
is still looked up once more. The backend's `forget` (a move) drops the
object too, and so does a listing that no longer shows the name.

Calls use a kept object only if it was got while the sandbox ran. An
object got while it was stopped would refuse exec and files even after a
start from outside this process, so the next call gets the sandbox again.
A call on a stopped sandbox (network rules, renew) still costs one get,
as before. A get that began before a stop, an rm or a `forget` keeps
nothing when it answers.

One thing left as it is: if something outside the process stops the
sandbox (its time limit, or `sbx`), an exec through the kept object wakes
it, where a fresh get would have refused. A DS9 process is short, so the
window is small. A program that uses DS9 as a library keeps the objects as
long as it runs; it can call `forget` to drop one.

### Timings

`DS9_TIMING=1 ds9 create --cloud --t3`, two runs on main (0ca5814) and two
with the kept object, taken in turn:

| Run | Total | `link list` steps over 10 s | Total without them |
| --- | --- | --- | --- |
| main 1 | 40.2 s | 1 | about 29.9 s |
| kept 1 | 36.5 s | 1 | about 26.2 s |
| main 2 | 38.7 s | 1 | about 28.3 s |
| kept 2 | 46.1 s | 2 | about 25.4 s |

A T3 `link list` step (in `t3 link`) took about 10.7 s in five of the
eight listings and about 0.4 s in the rest, on both builds. It hides the
change in the totals, so the last column takes each such step as 0.4 s.
With that, the kept object saves about 2.5–3.5 s per create, as the
earlier count of about 25 gets predicted. The slow `link list` is a
separate matter for `src/t3/`.

### Cleanup

Removed by name with `ds9 rm --force`: `ds9-live-sc-obj` and the four timing
sandboxes `ds9-live-sc-m1`, `ds9-live-sc-n1`, `ds9-live-sc-m2` and
`ds9-live-sc-n2`. `ds9 rm` unlinked the T3 ones.

## The laptop's `t3 environment list` stalls for 10.75 s (2026-12-03)

Story DS9-01M8YH9M2954AYGH7R6D8DQ103. T3 0.1.13 on the laptop, branch
`ds9/t3-stall` (from `ds9/speed-t3`). Laptop sandboxes only.

**The cause: a link whose sandbox is stopped.** Timed with plain
`t3 environment list`, with and without `--json`:

| Links on the laptop | List time |
| --- | --- |
| none | 0.22–0.25 s |
| one or two that answer, also while a `create --t3` links beside it (120 lists) | 0.23–0.38 s |
| one to a stopped laptop sandbox (`ds9 stop`) | 10.75–10.77 s, every time (10 lists) |
| three to stopped laptop sandboxes | printed at 3.23–3.24 s, exit at 10.75–10.77 s (3 lists) |
| one to a sandbox removed with `sbx rm`, outside DS9 | printed at 3.22–3.23 s, exit at 10.74–10.76 s (3 lists) |

- **T3 prints the list after 3.2 s and exits at 10.76 s.** T3's list asks
  each link whether it answers, and gives that 3 s (`LIST_PROBE_TIMEOUT`
  in its installed code). Then the process stays up until its unanswered
  connection to the stopped node gives up. The node's name still resolves
  (an offline node stays on the tailnet), and a connection to it gets no
  answer. Exiting about 10.5 s after the check starts fits Node's 10 s
  connect timeout. That part is inferred, not proved.
- **So it is not several agents linking at once.** Any link that doesn't
  answer slows every list on the laptop: a stopped `--t3` sandbox (stopping
  keeps its link), one mid-move or mid-start, or another agent's. During
  this work another agent's link went unreachable for a while, and a plain
  list took 10.75 s.
- **T3 checks its links all at once, not in turn.** Three stopped links
  print at the same 3.2 s as one.
- **A sandbox removed outside DS9 is the same as a stopped one.** `sbx rm`
  leaves the node on the tailnet, offline, and the link stays. Only DS9's
  `rm` unlinks it and removes the node.
- **Stopping T3 once it has printed is safe.** The list's one write (a
  link's label) happens before it prints. SIGTERM then ends it in 10–20 ms
  (exit 130), and no process is left.

**The fix in DS9.** `T3.environments()` takes the list as soon as the
output is a whole JSON list, then stops the CLI. The runner got a
`doneWhen` check for that. A command that exits within 0.2 s of a whole
list keeps its own exit code; one that stays up is taken as done (code 0)
and stopped: SIGTERM, then SIGKILL 2 s later if it is still up. The list
is also bounded at 30 s, for one that never prints. Since T3 checks links
all at once, a real list prints well inside that. Every list DS9 runs
gains: a create's, `ds9 link`, `ds9 rm` and the hourly sweep.

A list that hits the bound is code 124 and fails. In a create that fails
the link step, and so the create. In `ds9 rm` the sandbox is still
removed, with a warning that names the manual steps: `t3 environment
list`, then `t3 environment unlink <id>`.

`DS9_TIMING=1 ./bin/ds9 create --t3` on the laptop:

| Run | Unanswering link | `t3 list` | `t3 link` | `t3 layer` | create |
| --- | --- | --- | --- | --- | --- |
| before | none | 0.25 s | 0.89 s | 3.69 s | 17.2 s |
| before | my stopped sandbox | 10.78 s | 9.10 s | 11.32 s | 21.8 s |
| after | my stopped sandbox | 3.25 s | 1.19 s | 3.88 s | 14.3 s |
| after | another agent's | 3.25 s | 1.56 s | 3.79 s | 14.4 s |

The list runs beside `serve` and the probe (2.2–2.9 s together), so after
the fix an unanswering link adds about 0.1–0.5 s to the T3 layer, against
about 7.5 s before. The create totals also vary by 2–3 s in the steps
before T3.

**What DS9 can't fix.** T3 still waits its 3 s for each link that doesn't
answer before it prints, and the list has no flag to skip the check. DS9
needs only the ids and URLs, not whether each answers. Asking T3 for a list
without the check would take that 3 s off too.

Not changed: the sweep lists once per running sandbox each hour, so an
unanswering link costs it up to 3.3 s per sandbox. A create still waits
for its list before the link call, since the list finds an old link to
unlink first.

Cleanup: every sandbox was named `ds9-live-sl-…` or `ds9-spike-sl-…` and
removed by name with `ds9 rm --force`, which unlinked it. The one removed
with `sbx rm` was unlinked by its id, and its node removed by a DS9 create
and `rm` of the same name.

## The Android T3 app over plain HTTP (2026-12-03)

**Question:** does the T3 app on an Android phone pair with a sandbox's T3 over
plain HTTP on the tailnet, as the laptop's link does since the TCP forward?
Android blocks cleartext HTTP in apps unless the app allows it, so this needed
a phone.

**Check:** a cloud `--t3` sandbox (`ds9-spike-phone2`, removed after). In the
sandbox, `t3 pair --label phone-android --ttl 10m`; the pairing URL
`http://<name>.<tailnet>.ts.net/pair#token=…` was shown to Dylan as a QR and
never printed. Tailscale on, on the phone; the T3 app's **Scan QR code**.

**Result: it works.** The Android T3 app paired over plain HTTP, and a
thread started from the phone ran in the sandbox and replied. Scanning the same QR with the phone's camera app opens the
pairing page in the browser instead, which is not the app's flow; use the
app's scanner.

**What this means:** on Android, pairing needs no HTTPS, so no certificate
and no Let's Encrypt limit. iOS is still unchecked (App Transport Security
blocks plain HTTP in apps unless allowed, and its local-network exemption
doesn't cover `.ts.net` names); `ds9 pair` stays on HTTPS until it is.

## sbx's own Claude login (2026-12-03, day 0)

Story DS9-01M8Y4D9VGX07J1RMRY6G51RJN. `sbx` 0.54.1, `@docker/sandboxes`
0.53.0. Cloud sandboxes `ds9-spike-sxa` to `ds9-spike-sxe`, each `--ttl 1h`
and removed by name. No secret was changed.

**The start.** Dylan ran `sbx --cloud secret set anthropic --oauth` and
signed in in the browser. On `sbx` 0.54.1 that works only with `--cloud`;
the laptop has no Anthropic OAuth login (`--oauth` is for openai there). The
laptop still has no `anthropic` secret.

### 1. What the login stored

| Seen by | Name | Service | Type | Scopes | Created | Updated |
| --- | --- | --- | --- | --- | --- | --- |
| `sbx --cloud secret ls` | `anthropic`, global | anthropic | `oauth_refresh` | – | 22:03:23Z | – |
| Docker API | `docker-sbx:anthropic` | anthropic | `oauthRefresh` | `user:file_upload`, `user:inference`, `user:mcp_servers`, `user:profile`, `user:sessions:claude_code` | 22:03:23.938Z | 22:03:23.998Z |
| Docker API, DS9's | `ds9-claude` | anthropic | `oauthRefresh` | none | 14:51:09Z | 17:17:15Z |

- **It is a real OAuth sign-in, with a refresh token.** Its token endpoint
  is `https://platform.claude.com/v1/oauth/token`, the same as DS9's, and it
  has a client id. Its scopes are Claude Code's full set. DS9's
  `setup-token` token has only `user:inference`.
- **`sbx` shows only its own.** `sbx --cloud secret ls` lists `github` and
  `anthropic`; it leaves out `docker` and `ds9-claude`. Its `--json` has
  `name`, `scope`, `type`, `secret_type` and `created_at`, nothing more.
- **No expiry can be read.** The API's secret has `createdAt`, `updatedAt`,
  `type`, `scopes` and `oauthConfig` (endpoint and client id). The
  `expiresAt` of the OAuth material can be written but is never given back.
  So the daily check reads `updatedAt`: a later time means the cloud
  renewed the sign-in. The account's `docker` secret, also `oauthRefresh`,
  was made on 11-26 and updated today, so the cloud does move `updatedAt`
  when it refreshes one.
- **It renewed once already, on first use.** Its `updatedAt` went from
  22:03:23.998Z (the login) to 22:09:47.925Z, the minute sxb (below) first
  used it. So the cloud's proxy did a refresh then, and it worked: the
  replies after it were good. `ds9-claude`'s `updatedAt` did not move after
  sxc used it, so the proxy did not try its made-up refresh token.

### 2. Does it work for Claude in a cloud sandbox?

| Sandbox | Sign-in attached | `SBX_CRED_ANTHROPIC_MODE` | `claude -p` pong, no token | OAuth profile call |
| --- | --- | --- | --- | --- |
| sxa: plain | none | unset | "Not logged in · Please run /login" | 401 |
| sxb: plain, `--secret docker-sbx:anthropic` | sbx's | `oauth` | `pong` | 200, an account and organization |
| sxc: `--t3` | `ds9-claude` | `oauth` | `pong` | 403, "does not meet scope requirement any_of(user:profile, user:office)" |
| sxd: `--t3 --secret docker-sbx:anthropic` | both | – | refused at create: `failedPrecondition` | – |
| sxe: plain, `--secret ds9-claude --secret docker-sbx:anthropic` | both | – | refused at create: `failedPrecondition` | – |

- **sbx's login works when it is attached.** In sxb, `claude -p` with no
  token in the sandbox replied `pong`. Docker's proxy adds the sign-in, as it
  does for `ds9-claude`.
- **It is not attached by itself.** A sandbox made through the API gets only
  the secrets named at create. A global `sbx` secret is not one of them:
  sxa had no Claude sign-in at all. Only `--secret docker-sbx:anthropic`
  attaches it. (`--secret anthropic` would match both by service type, and
  DS9 refuses that as ambiguous.) Not tested: `sbx --cloud create`, and a
  sandbox moved to the cloud, which take the account's secrets.
- **`ds9 agent --cloud` now refuses every run, in every cloud sandbox.**
  Both in sxa and in sxb:
  `the Docker cloud account has a stored Claude sign-in DS9 didn't store
  (docker-sbx:anthropic), and it would be sent in place of your token.
  Remove it: sbx --cloud secret rm anthropic`. The check looks at the
  account, not at what the sandbox has attached. In sxa nothing is attached,
  so the token would have been used; the refusal there is wrong. Until the
  login is removed or the check is changed, `ds9 agent` doesn't run in the
  cloud.
- **A cloud T3 thread still works.** In sxc (`--t3`, so `ds9-claude`
  attached) `t3 thread start --wait` replied `pong`, status `completed`.
  The create gave no warning. (The thread needs a T3 project: without
  `--repo` the workspace isn't one, so `t3 project add /home/agent/workspace`
  came first.)

### 4. Which one wins, and can both exist?

- **Both can be stored in the account at once.** They are now: `ds9-claude`
  and `docker-sbx:anthropic`.
- **Both can't be attached to one sandbox.** The cloud refuses a create with
  the two Anthropic secrets, `--t3` or not, with a bare `ConflictError:
  failedPrecondition` and no other detail. Each one alone is accepted. So
  there is no sandbox where one has to win: whichever DS9 attaches is the
  one used.
- **Which one a sandbox uses can be seen without touching either secret.**
  A call to `https://api.anthropic.com/api/oauth/profile` from the sandbox,
  with a made-up bearer token, gets 200 with sbx's login (it has
  `user:profile`) and 403, a scope error, with DS9's `setup-token` token.
  Only the status and the error type were read, never the profile itself.
- **In a `--t3` sandbox DS9 makes, DS9's sign-in is the one used:** sxc
  answered 403. sbx's login isn't attached, since DS9 names `ds9-claude`
  only.

### 3. How long it lasts

Not answered on day 0. The daily check, `scripts/spike-sbx-login-check.sh`,
makes one plain cloud sandbox with `--secret docker-sbx:anthropic` (`--ttl
1h`), runs `claude -p` for `pong` with no token, removes the sandbox by name
in every case, and prints one line:

```
<UTC time> type=<TYPE> updated=<time> pong=<ok|fail: short reason>
```

It uses `ds9 exec`, not `ds9 agent`, because `ds9 agent` refuses while the
login is stored (above), and because `ds9 agent` always sends DS9's token.

Day 0 (17 s, sandbox removed):

```
2026-12-03T22:17:01Z type=oauth_refresh updated=2026-12-03T22:09:47.925Z pong=ok
```

### So far

- sbx's login works in the cloud, but only in a sandbox it is attached to by
  name, and it can't share a sandbox with `ds9-claude`.
- While it is stored, `ds9 agent --cloud` refuses to run. That costs Dylan
  cloud agent runs now. Either remove the login when the spike ends, or
  narrow DS9's check to the sign-ins attached to the sandbox (a sandbox made
  without `--t3` and without `--secret anthropic` has none).
- It renewed itself once, on first use. Whether it keeps renewing over
  days, with no sandbox using it in between, is what the daily check is for.
- No recommendation yet on switching. If it keeps renewing, it would be the
  better sign-in for T3 (a refresh token and no yearly `setup-token`),
  attached with `--secret docker-sbx:anthropic` in place of `ds9-claude`.

### The laptop sign-in (2026-12-04, day 0)

`sbx` 0.55.0. Since 0.55 a laptop sandbox has its own Claude login: run
`/login` inside one (`sbx run claude`) and sbx stores the result on the host
as the global secret `anthropic`, shared with every laptop sandbox.
`sbx secret ls` shows it as "(oauth configured)". Anthropic `--oauth` in
`sbx secret set` is still cloud only.

How the first login went, from away from the laptop: tmux drove
`sbx run claude` on the laptop, `/login` printed a short sbx-brokered
`claude.ai/oauth/authorize` link, Dylan opened it on another machine, and the
code came back through a secret card into the paste box. Claude said "Login
successful". The code file was deleted after use.

What a laptop sandbox sees, checked without printing any value:

- No `CLAUDE_CODE_OAUTH_TOKEN`, and `SBX_CRED_ANTHROPIC_MODE=none`.
- `/home/agent/.claude/.credentials.json` holds an access token and a
  refresh token with the usual `sk-ant-oat` and `sk-ant-ort` prefixes, but
  each is 26 characters and contains "proxy-managed". They are placeholders.
  The real tokens stay on the host, and sbx's proxy puts them on the request.
  So the in-sandbox agent can't read or leak them.

With main's sbx-signin change, `ds9 create` then `ds9 agent ... --json` on
the laptop ran on sbx's sign-in (`"signIn":"sbx"`) and replied pong, with no
token of DS9's. The daily check now runs this too (`laptop=` and `lpong=`
in the log), from 2026-12-04.

Open: does the host renew the laptop login on its own, as the cloud does?
The daily `lpong` answers that over the coming days.

### Decision (2026-12-04)

Dylan chose sbx's sign-ins as DS9's Claude sign-in now, without waiting out
the daily checks. Two days of cloud checks and the laptop day 0 all passed.
He uses it day to day and reports back if it breaks. The Claude token in the
keychain stays as the fallback. The daily check is stopped;
`scripts/spike-sbx-login-check.sh` stays for a check by hand.

## The secrets a cloud sandbox has attached (2026-12-03)

Story DS9-01M8YZSNJFZPD6SAYAZ7SQ25Z0. The SDK, `@docker/sandboxes`, at
0.53.0; the `sbx` CLI at 0.54.1.

**Why:** `sbx`'s own Claude login was stored in the account with
`sbx --cloud secret set anthropic --oauth` (`sbx` CLI 0.54.1). It is the
`anthropic` secret `docker-sbx:anthropic`, a real OAuth sign-in with a
refresh token. On 2026-12-03 five cloud sandboxes, made through the SDK
(0.53.0) and removed by name, showed:

- A sandbox made through the API gets only the secrets named at create. One
  made with no secret had no Claude sign-in: `claude -p` said "Not logged
  in". One made with `--secret docker-sbx:anthropic` replied with no token.
- A `--t3` sandbox, with `ds9-claude` attached, used DS9's sign-in and
  replied.
- The cloud refuses a create with both `ds9-claude` and
  `docker-sbx:anthropic` attached, `--t3` or not (`failedPrecondition`).
  Both can be stored in the account at once.
- Not measured: a sandbox moved to the cloud, which takes the account's
  secrets, and `sbx --cloud create`.

Yet `ds9 agent --cloud` refused every cloud sandbox while the login was
stored, since the check listed the account's secrets. The check should read
the sandbox's.

**Check:** two cloud sandboxes, `--ttl 1h`, removed by name:
`ds9-live-cr-pa` made with no secret, `ds9-live-cr-pb` made with
`--secret ds9-claude`. Each read back through the SDK, by list and by get.
Environment values were not printed.

**Result:** the attached secrets are in `effectiveFeatures.storedSecrets`,
which the SDK's types leave out:

```json
{"secrets":[{"secret":"secrets/28bf…","secretUid":"28bf…","serviceType":"anthropic","type":"oauthRefresh"}]}
```

`secret` is the id the account's secret list gives (`name` there), so it
names the secret. A sandbox with no secret has no `storedSecrets` at all.
List rows and a get both have it. Nothing else differs that names a secret:
`core.environment` held only `IS_SANDBOX` in both. The claude kit's
`kitLock` lists `credentialServices: ["anthropic"]` only for pb, and its
`kitFieldOutcomes` report the OAuth fields `credentialUnavailable` only for
pa; neither names the secret.

**What DS9 does with it:** `ds9 agent` in the cloud reads the sandbox's
attached secrets (`CloudApi.attachedSecrets`, a fresh get). No Claude
sign-in attached: it runs with the token, and warns when `ds9-claude` in
the account is stale for this laptop. `ds9-claude` attached: the record,
token and changed-since checks, as before. Any other Claude sign-in
attached, or a secret it can't tell apart from one: it refuses, and says to
use a sandbox made without it. The field rests on no SDK type, so a record
without `effectiveFeatures`, or with a `storedSecrets` it can't read, counts
as can't be read (a warning), never as none attached. The claude kit's
`credentialServices` is a second signal: when it names `anthropic` and no
Claude sign-in was found, the run warns. `ds9 claude store` no longer
refuses when the account holds another Claude sign-in; it names it. A move
to the cloud warns while the account holds one, since the moved sandbox may
take it.


## Cloud network rules under Docker governance (2026-12-04)

`sbx` 0.55.0 came out with "Cloud network policy is managed through Docker
governance". The full live suite then failed 5 of 32 tests, all at
`sbx --cloud policy allow network --sandbox <box> <hosts>`:

```
error: this account's network policy is in Docker governance, where a sandbox's own rules are set when it is created
  try: sbx --cloud create --help
```

Four were moves to the cloud (DS9 puts the rules back after a move, see S4
and S8), and one was `ds9 net allow` on a running cloud sandbox. Run with
`sbx` 0.55.0 and `@docker/sandboxes` 0.53.0 (0.54.0, two days old, has no
new network call either). Script: `spikes/ts/s15-governance.ts`. Sandboxes:
`ds9-spike-gov-o` (open) and `ds9-spike-gov-r` (restricted, `--allow
example.com`), made on the laptop with `ds9 create`, and `ds9-spike-gov-a`
(restricted, `--allow example.com`), made in the cloud with `ds9 create
--cloud`.

### 1. What `sbx` offers now

- `sbx --cloud create` takes `--allow-network` and `--deny-network`. Its
  help says to list or remove a deny later with `sbx --cloud policy rm
  network --sandbox`, but that is refused too (below).
- `sbx --cloud policy` has `allow`, `deny`, `init`, `log`, `ls`, `reset`
  and `rm`. With `--sandbox`, `allow`, `deny`, `rm` and `init` all give the
  error above. `ls` and `log` still work.
- `sbx move` has no flag for rules. Its help: "Moving to cloud applies the
  kit's network rules when possible."
- The account's own policy (`sbx --cloud policy ls`) reads `mode:
  allow-all` with no rules: the migration kept it open.

### 2. What a sandbox moved to the cloud arrives with

Both moves took 48 s. Both arrived the same, open or restricted:

- `sbx --cloud policy ls <box>`: `mode: deny-all`, and only the claude
  kit's eight hosts (`api.anthropic.com:443` … `dhi.io:80`).
- example.com, example.org and github.com all failed from inside (curl
  exit 56). Not the account's allow-all default, and not the laptop rules.
- The API's `networkPolicies.get()` agrees: `denyAll`, the eight hosts
  with layer `attached`, all from one source policy `pol_…`.
- **New on 0.55: a moved sandbox has a policy of its own in the account.**
  `governance.policies.list()` has `sandbox sbx_… network policy 1`, with
  the kit's hosts in `allowlist.rules[0].resources`, `scope:
  {boundTargetsOnly: true}` and `lifecycleManagedBy:
  POLICY_LIFECYCLE_MANAGER_RESOURCE`. S8 (`sbx` 0.54) found none.

### 3. Setting the rules some other way

| Route | Result |
|---|---|
| A flag on `sbx move` | None. |
| `sbx --cloud policy allow/deny/rm/init --sandbox` | Refused, as above. |
| `governance.policies.update` on the sandbox's own policy, no restart | Accepted in 0.1 s. In force later, with no restart. Five samples: the two moved sandboxes within 60 s (the first check was at 30 s); `ds9-spike-gov-a` after 126 s, about 300 s, and 128 s. |
| The same, then a stop and a start through the API | Stop 56 s, start 8 s. The host answered 200 at once. Files in `/home/agent` were still there. |

- **What the API reads as the rules in force changes at the same time as
  the proxy.** In the third sample `networkPolicies.get()` gained the host in
  the same 12 s window in which the request first answered 200. Before
  that, the governance policy already listed the host. So "the effective
  rules list the host" is a sound sign that an allow is in force.
- After the edit, `sbx --cloud policy ls <box>` shows the new hosts, and
  `ds9 ls` shows an open copy (with `**`) as open and a restricted one as
  restricted.
- The no-restart route keeps what runs. The restart stops it.

### 4. Moving back to the laptop

`ds9 rm --force --local` of the stopped laptop copy, then `sbx move
ds9-spike-gov-r --to local`: 48 s. The arrival has only the kit's rule row
on the laptop, as before: example.com and example.org 403, github.com 200
(`sbx`'s own global list allows it). `sbx policy allow network --sandbox`
works on the laptop as before: example.com then 200. Nothing changed on the
laptop side.

### 5. Is governance an account setting someone could change?

Not by a switch, from what Docker documents
(docs.docker.com/ai/sandboxes/cloud/network-policy/):

- "Cloud commands automatically migrate legacy cloud network policy to
  Docker governance." No way back is documented. Until a migration
  completes, cloud policy commands use the legacy store.
- "Set sandbox-specific rules at creation with --allow-network and
  --deny-network. The CLI rejects later edits with --sandbox."
- Account-level `sbx --cloud policy` commands edit the user's governance
  policy, "which also applies to local sandboxes". It can also be edited at
  app.docker.com. An organization's policy can't be edited with `sbx`.
- `sbx --cloud policy reset` sets the governance rules to allow every
  host; sandbox-specific policies stay.

No account or admin setting was changed.

### Decision

- **A move to the cloud** tries `sbx` first, for accounts `sbx` still
  manages. On the governance refusal it adds the rules (`**` for an open
  sandbox) to the arrival's own policy and restarts the arrival through the
  API. The move has already stopped every run, so the restart costs about a
  minute and stops nothing of the user's. The report says it restarted.
  Waiting instead would take 0.5 to 5 minutes and give no fixed end.
- **`ds9 net allow` in the cloud** tries `sbx` first. On the refusal it adds
  the hosts to the sandbox's own policy and waits, polling the effective
  rules every 10 s, until they list every host. No restart, so a running
  agent keeps running. After 8 minutes it stops waiting with an error that
  says the hosts are saved and that `--restart` applies them at once.
- `--restart` is unchanged: the policy edit, then a stop and a start.
- `createCloud` (no `sbx`) still refuses an allow without `restart`: without
  `sbx` DS9 can't tell a governance account from one `sbx` manages, where
  the API edit would not take. Under governance it could now allow with the
  laptop off and no restart. Left for a later story.

### Cleanup

`ds9-spike-gov-o`, `ds9-spike-gov-r` and `ds9-spike-gov-a` removed by name
on both sides, and the laptop template the move back made. The two cloud
templates the moves to the cloud made (`moved-ds9-spike-gov-o-…` and
`moved-ds9-spike-gov-r-…`) were left for `ds9 sweep`, which removes move
templates whose sandbox is gone.

### The live tests, after the change

`DS9_LIVE=1 node --test --test-name-pattern …`, sandboxes `ds9-live-gov-…`:
the five that failed and the two cloud network tests around them, 7 of 7
passed. `cloud: allow a host on a restricted sandbox while it runs` took
215 s, most of it the wait for the cloud. Each move to the cloud took about
a minute longer for the restart.

## Codex as a second agent (2026-12-04)

Story DS9-01M915X5HQHKPW1TNAGDMTQMMA. `sbx` 0.55.0, `@docker/sandboxes`
0.53.0. Laptop sandboxes `ds9-spike-cx-a`, `-b`, `-e` (moved to the cloud)
and `-f`; cloud sandboxes `ds9-spike-cx-c` and `-d` (`--ttl 1h`). All
removed by name. No secret was changed. No token or key was printed: only
shapes and lengths. Parts 3 and 6 and the T3 hook were finished the same day,
after Dylan stored the cloud sign-in.

**The start (day 0, the controller).** `sbx run codex` asked "No OpenAI
credentials found. Sign in to ChatGPT now?". Yes ran ChatGPT's OAuth with a
`localhost:1455/auth/callback` redirect to a listener sbx runs on the host.
`sbx secret ls` now shows `(global) service openai (oauth configured)`. At
first the cloud account had no OpenAI sign-in.

### 1. The sandbox base

| | Laptop: `sbx create codex` | Cloud: the SDK's bundled `codex` kit |
| --- | --- | --- |
| Image | `docker.io/sbx/codex@sha256:b20891b8…`, Debian 13 (Docker Hardened Images) | `docker/sandbox-templates:codex-docker`, Ubuntu 26.04 |
| Codex | 0.174.0, `~/.local/bin/codex` | 0.165.0, same path |
| Node | none | `/usr/local/bin/node` |
| Claude | none | none |
| Default model | `gpt-6.2-sol` | `gpt-6.1-sol` |
| `CODEX_HOME` | `/home/agent/.codex` | `/home/agent/.codex` |
| `~/.agents/skills` | sbx's agent-skills folder, read-only | absent |
| Volumes | only `/var/lib/docker`; `~/.codex` is on the root overlay | the kit declares none |

- **The SDK bundles a codex kit.** `kits.launch("codex")` works, like
  `"claude"`. The SDK also bundles cursor, devin, docker-agent, gemini,
  opencode and shell. `ds9 create --cloud --base codex` made a cloud codex
  sandbox today, in 8 s, since a base without a `/` goes to
  `kits.launch`.
- **What the kit sets.** It allows OpenAI's hosts (`api.openai.com`,
  `auth.openai.com`, `chatgpt.com`, …). Its `openai` credential has an API
  key form (`OPENAI_API_KEY`, sent as `Authorization: Bearer` to
  `api.openai.com`) and an OAuth form (token endpoint
  `auth.openai.com/oauth/token`, resource host `chatgpt.com`, placeholders
  `oai-oat01-proxy-managed` and `oai-ort01-proxy-managed`). Its install step
  writes `~/.codex/config.toml` from `SBX_CRED_OPENAI_MODE`:
  - always `approval_policy = "never"` and
    `sandbox_mode = "danger-full-access"`;
  - with `oauth` or `apikey`, `forced_login_method = "api"` and an
    `auth.json` holding only `OPENAI_API_KEY: "proxy-managed"`;
  - with `oauth`, a `sandboxd` model provider at
    `https://chatgpt.com/backend-api/codex` whose bearer token is the
    placeholder.
- **Where Codex keeps a session.** One file per thread,
  `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`, plus
  SQLite stores in `~/.codex` (`state_5.sqlite`, `thread_history_1.sqlite`
  and others). The rollout holds the model, the cwd and every turn.
- The laptop config also has a `notify` hook (`/usr/local/bin/sbx-codex-hook`),
  the MCP gateway, and the workspace marked trusted. The laptop workspace
  sits at its host path, as for Claude.

### 2. The laptop sign-in reaches a fresh sandbox

`ds9-spike-cx-a`, made with `sbx create --name … codex <dir>` and no
question asked: "OpenAI — using stored OAuth credentials". Inside:

- `SBX_CRED_OPENAI_MODE=oauth`. `OPENAI_API_KEY` is 13 characters and
  contains "proxy". `~/.codex/auth.json` has one key, `OPENAI_API_KEY`,
  13 characters. Both are the placeholder. No real token is in the sandbox.
- `CODEX_MODEL` and `CODEX_REASONING_EFFORT` are set but empty.
- `sbx inspect` shows `Agent: codex` and `Auth mode: oauth · openai`.
- Codex ran on it: the run in 4 below answered in 4 s.

### 3. The cloud sign-in

Dylan ran `sbx --cloud secret set openai --oauth` later the same day. It
used the same `localhost:1455` callback as the laptop sign-in, and was done
from away from the laptop the same way (below). `sbx --cloud secret ls` then
showed `(global) openai oauth_refresh`.

- **The flow.** `sbx --cloud secret set openai --oauth` stores "OAuth tokens
  … stored only in the cloud (never the local secrets-engine)". OpenAI and
  Anthropic OAuth secrets are account-wide. sbx's binary has one OpenAI
  local flow (`OpenAILocalFlowTokens`) and a `PutCloudOAuthSecret` call, and
  Codex's OAuth client redirects only to
  `http://localhost:1455/auth/callback`. So the cloud sign-in runs like the
  laptop's: a link to open, and a callback to `127.0.0.1:1455` on the
  machine running sbx. It wants a terminal ("stdin is not a terminal; run
  the command in an interactive terminal").
- **Away from the laptop** it works as day 0 did: tmux drives the command,
  Dylan opens the link anywhere, and the address the browser lands on (it
  fails to load) comes back through a secret card and is sent to the
  listener with curl. There is no device code through sbx. sbx's own hint
  says `codex login` inside a sandbox has a device-code flow, but "that
  login is not saved to the host credential store … every new codex sandbox
  starts logged-out again".
- **The secret's name.** The Docker API lists it as `docker-sbx:openai`,
  service type `openai`, beside `docker-sbx:anthropic`, `docker-sbx:github`,
  `docker` and `ds9-claude`. `sbx` shows it as `openai`, type
  `oauth_refresh`. Its `updatedAt` stayed at the sign-in time
  (19:02:15Z) after the runs below.
- **Attaching it.** As for Claude: name it at create. `ds9 create --cloud
  --base codex --secret docker-sbx:openai --ttl 1h` (`ds9-spike-cx-d`)
  worked as the code is today. DS9 also attached `docker-sbx:anthropic`, as
  it does for every cloud create. The sandbox's attached secrets read back
  as `docker-sbx:openai` (openai) and `docker-sbx:anthropic` (anthropic),
  and the codex kit's `credentialServices` named `openai`.
- **It runs, with only a placeholder inside.** In `ds9-spike-cx-d`:
  `SBX_CRED_OPENAI_MODE=oauth`; `OPENAI_API_KEY` empty (on the laptop it is
  the placeholder); `auth.json` one 13-character key containing "proxy";
  `config.toml` with `forced_login_method = "api"` and the `sandboxd`
  provider whose bearer is the placeholder; no JWT-shaped text anywhere in
  `~/.codex`. `codex exec --json --dangerously-bypass-approvals-and-sandbox`
  with no key passed wrote a file and replied `done`, exit 0, in 7.5 s for
  the whole `ds9 exec`. A resume by id there replied `MARIGOLD`, the word
  from the first run.
- **Both sbx sign-ins on one sandbox: accepted.** The cloud refuses two
  `anthropic` secrets on one sandbox (`failedPrecondition`, 2026-12-03), but
  took `docker-sbx:anthropic` and `docker-sbx:openai` together. One per
  service is fine.
- **Without it,** a cloud codex run fails, exit 1, after about 15 s of
  retries:
  `{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses, …"}}`.
  The cloud sandbox had `SBX_CRED_OPENAI_MODE` unset, no `auth.json`, and a
  config without the `sandboxd` provider.
- `ds9 create --cloud --base codex` attaches sbx's Claude sign-in
  (`SBX_CRED_ANTHROPIC_MODE=oauth`), which Codex doesn't use.

### 4. A one-shot run

```
codex exec --json --dangerously-bypass-approvals-and-sandbox \
  [-m <model>] [-c model_reasoning_effort=<effort>] -- "<prompt>"
```

Events on stdout, one JSON object a line (trimmed):

```
{"type":"thread.started","thread_id":"01a24265-2fef-74d0-be50-fc8eeada24bc"}
{"type":"turn.started"}
{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"I’ll create `note.txt` in the current folder."}}
{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"/bin/sh -lc \"printf '%s\\\\n' hello > note.txt && cat note.txt\"","aggregated_output":"","exit_code":null,"status":"in_progress"}}
{"type":"item.completed","item":{"id":"item_1","type":"command_execution",…,"aggregated_output":"hello\n","exit_code":0,"status":"completed"}}
{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"done"}}
{"type":"turn.completed","usage":{"input_tokens":33623,"cached_input_tokens":27392,"cache_write_input_tokens":0,"output_tokens":58,"reasoning_output_tokens":0}}
```

- **Session id:** `thread_id` in `thread.started`, a UUID.
- **Final result:** the text of the last `agent_message` item. There is no
  `result` event as Claude has.
- **Success or failure:** `turn.completed` (exit 0), or `turn.failed` with
  `error.message` (exit 1). `error` events come before it, and retries show
  as `error` events with "Reconnecting... n/5".
- **The model is not in the stream.** It is in the rollout's `turn_context`
  (`"model":"gpt-6.2-sol"`), or it is the one given with `-m`.
- **Model:** `-m`. A bad one: exit 1, `turn.failed` "The 'no-such-model'
  model is not supported when using Codex with a ChatGPT account."
- **Effort:** `-c model_reasoning_effort=<v>`. `low` worked. A bad one:
  exit 1, the API's "Supported values are: 'none', 'minimal', 'low',
  'medium', 'high', 'xhigh', and 'max'." The models cache lists
  low…ultra for `gpt-6.2-sol`, default low.
- **bypassPermissions:** `--dangerously-bypass-approvals-and-sandbox`. The
  kit's config already sets approvals off and full access. With the flag a
  run worked in a folder that is neither a git repo nor trusted, so
  `--skip-git-repo-check` isn't needed.
- **stdin:** Codex reads stdin when it isn't closed ("Reading additional
  input from stdin..."). A cloud `ds9 exec` without `</dev/null` failed
  ("Process output retrieval failed after creation; the process may still
  be running"); with it, the run ended. DS9's runner already gives a run
  `/dev/null`.
- `--` before the prompt works, so a prompt can start with "-".
- Other flags DS9 may want: `-o <file>` writes the last message to a file;
  `--output-schema <file>`; `--ephemeral` keeps no session.

### 5. Resume by id

```
codex exec resume --json --dangerously-bypass-approvals-and-sandbox <thread id> "<prompt>"
```

- Asked "What word did I ask you to remember?", it replied `PERIWINKLE`,
  the word from the first run. Same `thread_id`, exit 0, 1.3 s.
- An unknown id: exit 1, nothing on stdout, and on stderr
  `Error: thread/resume: thread/resume failed: no rollout found for thread id … (code -32600)`.
- Resume takes `-m`, `-c` and the bypass flag too.

### 6. Moves

**A laptop codex sandbox moved to the cloud and resumed there, with today's
`ds9 move`.** `ds9 create --base codex --name ds9-spike-cx-e` (laptop, no
workspace mount), a `codex exec` that was told to remember `SAFFRON`, then
`ds9 move ds9-spike-cx-e --to cloud --ttl 1h`: 1 min 40 s, exit 0, no
interrupted runs. In the cloud:

- It kept the laptop image: Debian 13, Codex 0.174.0, and all of `~/.codex`,
  sessions and SQLite stores included. No carry was needed.
- It took the account's sbx sign-ins: `docker-sbx:github`,
  `docker-sbx:anthropic` and `docker-sbx:openai`, not `ds9-claude`.
  `SBX_CRED_OPENAI_MODE=oauth`. (So the move's warning that it "may have
  taken" `ds9-claude` was wrong here.) The kit's `credentialServices` came
  back empty for a moved sandbox.
- `codex exec resume <id> "What word did I ask you to remember?"` replied
  `SAFFRON`, exit 0.
- The move left the cloud template `moved-ds9-spike-cx-e-…` after the
  sandbox was removed. `ds9 sweep` removes such templates ("left by a
  move"); it was left for that, since this spike doesn't remove templates.

Checked before the cloud sign-in existed:

- **Codex's folder is not a volume.** On the laptop `~/.codex` is on the
  root overlay; only `/var/lib/docker` is a volume. The cloud kit declares
  no volumes. Claude's kit puts `~/.claude/projects` and four more on
  volumes, which is why DS9 carries them (`src/local/carry.ts`). So
  `sbx move` takes `~/.codex` along with the rest of the filesystem, as
  the move above showed.
- **Copying `~/.codex/sessions` alone is enough to resume.** Into a fresh
  laptop sandbox (`ds9-spike-cx-b`, a different workspace, no SQLite stores
  yet), then `codex exec resume <id>`: it replied `PERIWINKLE`.
- **An older Codex reads a newer rollout.** The same folder copied into the
  cloud sandbox: Codex 0.165 found the 0.174 session (same `thread_id`, and
  "This session was recorded with model `gpt-6.2-sol` but is resuming with
  `gpt-6.1-sol`"). It then stopped at the 401, as in 3. So a resume should
  pass the session's model with `-m`.

### 7. T3

**Yes, a sandbox's T3 server runs Codex threads.** Checked live in
`ds9-spike-cx-b`: T3 0.1.13's linux-arm64 release, untarred by hand, ran
on the Debian image (no libatomic needed), `t3 serve` on loopback, then:

```
t3 thread start --provider codex --model gpt-6.2-sol --option reasoningEffort=low --wait --json -- /tmp/proj "What is the secret word in the project instructions? …"
{"threadId":"mcp:e38e…","runId":"run:thread:…:ordinal:1","status":"completed","reply":"TANGERINE","error":null}
```

A `t3 thread send` follow-up kept context (`tangerine`). T3 ran
`codex app-server` on sbx's sign-in, and its sessions went to
`~/.codex/sessions`. No token was given to T3.

What DS9 needs for it:

- `src/thread.ts`: provider `codex` in place of `claudeAgent`, a Codex
  model in place of `claude-opus-5-5`, and `--option reasoningEffort=…` in
  place of `effort=…` (T3's help: "Codex: reasoningEffort=high; Claude:
  effort=high").
- The T3 kit is built on the claude base today (`BUILD_BASE`, the cloud
  template's inline claude kit). A Codex T3 sandbox builds it on `codex`.
- **The kit's hook on a codex base works as it is.** `ds9 create --base
  codex --kit ./kits/t3 --name ds9-spike-cx-f` (laptop, 14 s). The startup
  hook started `t3 serve`; it answered on 3773. After `t3 project add`, a
  `t3 thread start --provider codex --model gpt-6.2-sol --option
  reasoningEffort=low --wait` replied `pong`.
- **The env list needs no `OPENAI_API_KEY`.** On the laptop the server's
  environment had `OPENAI_API_KEY`, `SBX_CRED_OPENAI_MODE` and the `CODEX_*`
  names anyway, though the kit lists none of them. And Codex doesn't need
  the variable: `env -u OPENAI_API_KEY -u SBX_CRED_OPENAI_MODE codex exec …`
  replied `pong`, and in the cloud `OPENAI_API_KEY` is empty and Codex ran.
  `config.toml` and `auth.json` carry the placeholder. Not checked: the hook
  in a cloud template built on codex.

### 8. Skills and instructions

Codex 0.174 in the sandbox listed these skill roots (a probe skill in
each, `HOME` pointed at a test folder):

- `$CODEX_HOME/skills` (`~/.codex/skills`), plus its `.system` skills;
- `$HOME/.agents/skills`, so sbx's mount at `/home/agent/.agents/skills`
  is read;
- the project's `.agents/skills` and `.codex/skills`.

It also read the project's `AGENTS.md` (it answered with the word in it)
and `~/.codex/AGENTS.md`, which the laptop kit fills with sbx's guidance.

On the host, a Codex user's skills live in `~/.agents/skills` or
`~/.codex/skills`. Dylan's laptop has Codex 0.172 and both folders. So
`ds9 setup` can install ds9-subagents to `~/.agents/skills/ds9-subagents`
for a Codex user, beside `~/.claude/skills` for Claude. Codex on the host
was not run.

### Where `src/` assumes Claude

- `src/agent.ts`: `agentArgv` runs `claude -p … --output-format stream-json`,
  and the parser reads `session_id`, a `result` event and the first line's
  `model`. Codex: the command in 4, and a parser for `thread.started`,
  `agent_message`, `turn.completed` and `turn.failed`. The model comes from
  `-m` or the rollout. `--permission-mode` has no Codex match. Today
  `ds9 agent` in a codex sandbox ends with exit 127, "claude: not found".
- `src/claude.ts`: the secret names. Codex: `docker-sbx:openai` (expected).
- `src/signin.ts`: service `anthropic` is fixed, on both sides. Codex: the
  same checks for `openai`, chosen by the sandbox's agent.
- `src/errors.ts`, `src/types.ts`: `NoClaudeSignIn`, `ClaudeSignIns`. Name
  them by agent.
- `src/core.ts`: base defaults to `claude`; a cloud create attaches sbx's
  Claude sign-in; "kits are built on Docker's claude agent". Codex: no
  default (the create names its agent), attach the agent's own sign-in, and
  build kits on its base.
- `src/box.ts`, `src/index.ts`: the Claude sign-in check before a run. Use
  the recorded agent's.
- `src/proc.ts`: strips `CLAUDE_CODE_OAUTH_TOKEN` from what DS9 runs. sbx
  can fall back to a host `OPENAI_API_KEY` ("falling back to API key
  discovery"), so strip that too.
- `src/thread.ts`: provider, model and effort option (see 7).
- `src/t3/layer.ts`: `downloads.claude.ai` in `T3_HOSTS`, and the
  "can't sign in to Claude" warnings. `kits/t3/t3.yaml`: the env list.
- `src/cloud/sdk.ts`: `claudeKit()` goes inline with a template. Codex:
  the bundled `codex` kit the same way.
- `src/cloud/api.ts`, `attachedOf`: reads the claude kit's
  `credentialServices`. Codex's would name `openai`.
- `src/local/kitset.ts`, `src/local/kitrecord.ts`: `BUILD_BASE = "claude"`.
  The kit-set key already includes the base.
- `src/local/carry.ts`, `src/local/move.ts`: pack `~/.claude`'s volume
  folders, and warn about Claude secrets. Codex needs no carry (6); a
  move's interrupted runs read Claude's session ids, and its `ds9-claude`
  warning didn't hold for this move.
- `src/cli/login.ts`, `src/cli/commands.ts`, `src/cli/output.ts`:
  `ds9 claude login|status`. Codex: `sbx secret set openai --oauth` on the
  laptop and `sbx --cloud secret set openai --oauth`, both the 1455 flow.
- `src/cli/setup.ts`: the Claude sign-in step, and the skill only in
  `~/.claude/skills`. Add the agent choice, the OpenAI sign-in, and
  `~/.agents/skills`.
- `kits/base/base.yaml`: layered on the claude workload, allows
  `downloads.claude.ai`.

### What this means for the design

- Codex fits DS9's shape: a kit on both sides, sbx's own sign-in through
  the proxy with only placeholders inside, a one-shot JSONL run, resume by
  id, and T3 threads.
- Record the agent on the sandbox. On the laptop sbx already does
  (`Agent: codex`). In the cloud add a label next to `ds9: "1"`.
- An agent run, a T3 thread and the sign-in check all switch on that
  record: command and parser, provider and options, service `openai` or
  `anthropic`.
- A cloud create attaches the sign-in of its agent only. Today a codex
  sandbox gets Claude's.
- Keep the session's model with the run, and pass it on resume: the two
  sides ship different Codex versions and default models.
- A move needs no carry for Codex: `ds9 move` works today, and the moved
  sandbox takes `docker-sbx:openai` from the account.
- One sandbox can hold sbx's Claude and OpenAI sign-ins together, so a
  sandbox could run both agents. Attaching only the agent's own is still the
  cleaner default.
- `ds9 setup` installs the skill to `~/.agents/skills` for a Codex user.

### Still open

- The T3 kit's hook in a cloud template built on the codex base (needs
  `BUILD_BASE` and the inline kit to follow the agent). Done in Codex 2:
  see "Codex 2: T3 threads".
- Whether `docker-sbx:openai` renews itself over days, as the Claude one
  did on first use. Its `updatedAt` hadn't moved after the first runs.
- The move back, cloud to laptop, for a codex sandbox (not run). Run in
  Codex 2: see "Codex 2: the agent across a move".

## Codex 2: the agent across a move (2026-12-04)

Story DS9-01M918PJRXJ6SK4AWHKFRZ2KQ2. `sbx` 0.55.0, `@docker/sandboxes`
0.53.0. Sandboxes `ds9-spike-cx2a`, `-c`, `-r`, `-t` and `-u`, all removed
by name. The cloud record was read through the SDK; only the agent, the
labels and the image were printed.

- **A laptop sandbox moved to the cloud by `sbx move`** (`-a`, made with
  `ds9 create --agent codex`): its cloud record has `core.agent: "codex"`,
  no labels, and a `moved-…` template as its image. So the `ds9-agent`
  label is missing on every sandbox `sbx` moves to the cloud, and the API
  can't add one later: its update takes a display name and nothing else.
- **Moved back to the laptop, it read `codex`** in `sbx ls --json`, not
  `shell`. `sbx` carries the cloud's `core.agent` to the laptop.
- **A cloud sandbox DS9 made** (`-c`, `kits.launch("codex")`) has the
  labels but no `core.agent`. `kits.launch` refuses an agent ("A named kit
  supplies its image and agent"), and the kit alone doesn't set it. That is
  why a cloud sandbox DS9 made came back as `shell`.
- **The same create with `agent: "codex"`** (`-r`: `client.create` with the
  bundled kit inline, as `kits.launch` sends it, plus `agent`) was accepted
  and ran. `core.agent` read `codex`. `ds9 agent` ran Codex in it. Moved to the laptop, `sbx ls --json` said `codex`, and
  the move template's flavor was `codex-docker`.
- **A `shell` arrival signs no agent in.** Sandboxes `ds9-spike-cx2o`
  (Codex) and `-p` (Claude), made in the cloud by DS9 at `main` 4aa2c93
  (`kits.launch`, so no `core.agent`), moved to the laptop. `sbx ls` said
  `shell` for both, though the move template's flavor was `codex-docker` and
  `claude-code-docker`. With DS9's own record of the agent written in (a
  first fix, since dropped), `ds9 agent` ran each agent: Codex got
  `401 Unauthorized` from `chatgpt.com`, and Claude said `Invalid API key`.
  `sbx` signs an agent in by its own record of the sandbox's agent, which
  nothing can set after the move. So the same was true before Codex 2, when
  DS9 read `shell` as Claude. (C7's Claude ran in a `shell` arrival with
  DS9's old token in the environment. DS9 now uses only `sbx`'s sign-ins.)
- **Decision.** A cloud create with a kit inline sends the agent that way,
  beside the `ds9-agent` label (not a registry-image create, which has no
  kit, and was not tried). The cloud listing reads the label, else
  `core.agent`. A cloud sandbox with no `core.agent` (an older DS9's, or a
  registry image) is not moved to the laptop: the move is refused before
  anything changes, and the cloud copy, where its agent runs, stays. A move
  whose arrival still reads another agent than its source stops the arrival
  and keeps the source.
- **Sign-ins on arrival.** The account holds `ds9-claude` as well as
  `docker-sbx:anthropic` and `docker-sbx:openai`. The live Codex moves check
  that the cloud arrival has no Claude sign-in `sbx` didn't store attached
  (see the live tests); the move's warning about `ds9-claude` is gone.

## Codex 2: T3 threads (2026-12-04)

- **T3 needs a model with a provider.** `t3 thread start --provider codex`
  alone: "--provider and --model go together". `t3 project add` has no
  default-model flag. So DS9 names one.
- **Codex's own default.** `codex debug models` prints the model catalog as
  JSON (about 840 KB; `{models: [{slug, priority, visibility, …}]}`). The
  first `visibility: "list"` model by `priority` is `gpt-6.2-sol` on Codex
  0.174, which is the default the spike measured. DS9 takes that one when no
  `--model` is given.
- **A cloud `--t3` Codex sandbox** (`ds9 create --agent codex --cloud --t3`,
  82 s, first build): the kit set is built on `sbx`'s codex base, so the
  template has Codex 0.174, like the laptop, not the cloud kit's 0.165. Its
  template: `images/tmpl_001m91bqmb5exqrztqden7ccxkr`. In the cloud DS9
  starts the T3 server itself, as for Claude: a sandbox from a template runs
  no kit command. On the laptop the kit's start hook starts it, and it did
  on the codex base. The hook passes `ANTHROPIC_API_KEY` and no OpenAI
  variable; the laptop Codex thread ran with that list, so Codex needs none
  there.
- **Threads.** On the laptop and in the cloud, `--provider codex --model
  gpt-6.2-sol --option reasoningEffort=low` replied, and a `t3 thread send`
  follow-up kept the context (the word from the first turn).
- **Hosts.** In the laptop T3 sandbox, Codex reached `chatgpt.com` and
  `releases.openai.com` (its update check). The codex kit allows both, with
  `api.openai.com`, `auth.openai.com`, `files.openai.com` and `openai.com`.
  So `T3_HOSTS` and `kits/base` need nothing for Codex.
