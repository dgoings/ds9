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
