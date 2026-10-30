# ds9

Kits and scripts for running T3 Code threads inside Docker Sandboxes (sbx),
driven from a planning thread on the laptop's T3 environment.

## Kits

| Kit | What it adds |
|---|---|
| `kits/harness` | `t3` runtime at `/opt/t3`, `workbook` CLI (both release archives, checksum-verified), system `libatomic1`, GitHub egress, agent context for the Workbook flow |
| `kits/tailnet` | `tailscaled` (userspace networking), `t3 serve --tailscale-serve` startup hook, `ds9-tailscale-login`, a state volume, `*.tailscale.com` egress. Opt-in. |

Both are v3 mixins for the v3 claude workload. Don't add Docker's `t3code-kit`: it's a v2 mixin, and with it every install step fails ("exec failed").

```fish
# Local kit builds need a buildx builder that can export OCI.
docker buildx create --name ds9-builder --driver docker-container
set -gx BUILDX_BUILDER ds9-builder

# Use the v3 claude workload. The `claude` shortcut is v2 and silently
# drops v3 mixin layers.
sbx create --name <name> docker.io/docker/sbx-kit-claude:2.1.267 <repo> \
  --kit ./kits/harness [--kit ./kits/tailnet]

# tailnet only: log the node in once. The key is read from stdin.
op read op://…/tailscale-authkey | sbx exec -i <name> ds9-tailscale-login <name>
```

## Findings (2026-10-29/30)

- **The arm64 segfault is fixed upstream.** Stock t3 v0.1.5 linux-arm64 runs
  on the sbx VM's 16 KiB-page kernel, so nothing needs pre-staging. (The old
  workaround was also tied to the desktop's version and broke on every update.)
- **Workbook ships linux binaries** as of v0.6.1, so there's no source build.
- **sbx has no custom secret services** (only a fixed list), so the
  Tailscale auth key is piped in via `sbx exec -i` instead of a credential.
- **Credential ownership:** the base sandbox already owns `github`/runtime,
  and a second kit declaring it is a composition conflict.
- **v2 and v3 kits don't mix.** The `claude` shortcut (v2) drops v3 mixin
  layers silently, and the v2 `t3code-kit` on the v3 workload makes every
  install hook fail. The v3 base also runs `apt-get update` in the
  background at every start, so install hooks that use apt can hit its lock.
- **Tailscale gets through the egress proxy.** In userspace mode, tailscaled
  completed the control-plane handshake (ts2021) to `controlplane.tailscale.com`
  via `HTTPS_PROXY` and was issued a login URL.
- **Lifecycle hooks see only the env vars they declare**, so the
  `ds9-t3-serve` hook lists the proxy, CA, and sentinel variables that
  agent sessions need.

## Status

- [x] Both kits build and pass `sbx kit validate`.
- [x] On the v2 `claude` shortcut: gh, git push auth, and t3 work with zero
      manual steps. The harness layer did not apply there.
- [x] v3 workload + harness + tailnet creates cleanly with no manual steps:
      `t3` 0.1.5, `workbook` 0.6.1, tailscaled running and waiting for a login.
- [x] Tailscale control plane is reachable through the egress proxy.
- [ ] Log in with an auth key, then check Tailscale Serve, the DERP data
      path, pairing (desktop and phone), and a delegated thread.
      Runbook: [docs/tailscale-test.md](docs/tailscale-test.md).
- [ ] SSH route on the v3 workload + harness (desktop's launcher downloads
      its own runtime) still needs a run from the desktop app.
