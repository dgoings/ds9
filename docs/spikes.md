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
setup is in `docs/tailscale-oauth.md`. No secret enters a sandbox except a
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
| `ds9-tail` (sandbox) | `ds9-tail.tailxxxxxx.ts.net.` | `["tag:sbx"]` | `tagged-devices` |
| Phone (`<phone>`) | `<phone>.tailxxxxxx.ts.net.` | `null` | `<user>@<domain>` |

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
