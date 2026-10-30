# ds9

Kits and scripts for running T3 Code threads inside Docker Sandboxes (sbx),
driven from a planning thread on the laptop's T3 environment.

## Kits

| Kit | What it adds |
|---|---|
| `kits/harness` | `workbook` CLI (release binary, checksum-verified), github egress, agent context for the Workbook flow |
| `kits/tailnet` | `tailscaled` (userspace networking), `t3 serve --tailscale-serve` startup hook, `ds9-tailscale-login`, a state volume, `*.tailscale.com` egress. Opt-in. |

Both are v3 mixins layered with Docker's `t3code-kit`, which installs `t3` and `libatomic1`.

```sh
# Local kit builds need a buildx builder that can export OCI.
docker buildx create --name ds9-builder --driver docker-container
export BUILDX_BUILDER=ds9-builder

# Use the v3 claude workload. The `claude` shortcut is v2 and silently
# drops v3 mixin layers.
sbx create --name <name> docker.io/docker/sbx-kit-claude:2.1.267 <repo> \
  --kit docker.io/sbx/t3code-kit:latest --kit ./kits/harness [--kit ./kits/tailnet]

# tailnet only: log the node in once. The key is read from stdin.
op read op://…/tailscale-authkey | sbx exec -i <name> ds9-tailscale-login <name>
```

## Findings (2026-10-29)

- **The arm64 segfault is fixed upstream.** Stock t3 v0.1.5 linux-arm64 runs
  on the sbx VM's 16 KiB-page kernel, so nothing needs pre-staging. (The old
  workaround was also tied to the desktop's version and broke on every update.)
- **Workbook ships linux binaries** as of v0.6.1, so there's no source build.
- **sbx has no custom secret services** (only a fixed list), so the
  Tailscale auth key is piped in via `sbx exec -i` instead of a credential.
- **Credential ownership:** the base sandbox already owns `github`/runtime,
  and a second kit declaring it is a composition conflict.
- **Lifecycle hooks see only the env vars they declare**, so the
  `ds9-t3-serve` hook lists the proxy, CA, and sentinel variables that
  agent sessions need.

## Status

- [x] Both kits build and pass `sbx kit validate`.
- [x] On the v2 `claude` shortcut: gh, git push auth, and t3 work with zero
      manual steps. The harness layer did not apply there.
- [ ] v3 workload + t3code-kit + harness: `sbx create` hung after the image
      pull (more than 30 min, no pending approval). Next, check whether
      t3code-kit (v2) composes with a v3 workload, or fold the t3 install
      into `harness`.
- [ ] Tailscale behind the sandbox's TLS-terminating egress proxy is
      unverified. Runbook: [docs/tailscale-test.md](docs/tailscale-test.md).
