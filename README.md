# ds9

Kits and scripts for running T3 Code threads inside Docker Sandboxes (sbx),
driven from a planning thread on the laptop's T3 environment.

## Kits

| Kit | What it adds |
|---|---|
| `kits/harness` | `t3` runtime at `/opt/t3` (release archive, checksum-verified), system `libatomic1`, GitHub egress, Git identity, agent context for T3 |
| `kits/tailnet` | `tailscaled` (userspace networking), `t3 serve --tailscale-serve` startup hook, `ds9-tailscale-login`, a state volume, `*.tailscale.com` egress. Opt-in. |

A repo adds its own tools with a project kit, declared in `.ds9/sandbox.json`
in the repo: `{"kits": ["./.ds9/kit", "registry/name:tag"]}`. An entry is a kit
reference (passed to sbx as is) or a `./` folder inside the repo, which `ds9`
fetches at the worker's ref into `~/.ds9/cache/kits/`. With no file, a worker
gets the base kits alone. This repo's `.ds9/kit` installs the `workbook` CLI
(release archive, checksum-verified) and its agent context.

All three are v3 mixins for the v3 claude workload. Don't add Docker's `t3code-kit`: it's a v2 mixin, and with it every install step fails ("exec failed").

```fish
# Local kit builds need a buildx builder that can export OCI.
docker buildx create --name ds9-builder --driver docker-container
set -gx BUILDX_BUILDER ds9-builder

# Use the v3 claude workload. The `claude` shortcut is v2 and silently
# drops v3 mixin layers.
sbx create --name <name> docker.io/docker/sbx-kit-claude:latest <repo> \
  --kit ./kits/harness [--kit ./kits/tailnet]

# tailnet only: log the node in once. The key is read from stdin.
op read op://…/tailscale-authkey | sbx exec -i <name> ds9-tailscale-login <name>
```

## Findings (2026-10-29 to 31)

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
  agent sessions need. They also get the image's bare `PATH`, without
  `~/.local/bin` where `claude` lives, so the hook sets `PATH` itself.
- **`t3 pair --tailscale` can't work in a sandbox.** It probes the node's
  own `ts.net` URL, which the egress proxy refuses. `ds9-t3-pair` mints a
  token with plain `t3 pair` and prints it against the tailnet URL.
- **Tailscale Serve needs Let's Encrypt egress** for its HTTPS certificate.
- **No Git identity by default.** Workbook refuses to record changes without
  one. Locally it only worked because the mounted repo's `.git/config` set
  `a@example.com`; the cloud clone had none. `harness` now requests
  `git-identity@1` (unverified in cloud).
- **Claude CLI version.** The workload image sets the CLI version at create;
  `2.1.267` only offered the previous model generation (current models need
  `2.1.293`+). We use `docker/sbx-kit-claude:latest`, republished with each
  release. The native CLI also updates itself in the background
  (`ds9-tail` went from 2.1.267 to 2.1.316 on its own) as long as egress
  to `downloads.claude.ai` is allowed; the cloud policy needs it explicitly.

## Status

- [x] Both kits build and pass `sbx kit validate`.
- [x] On the v2 `claude` shortcut: gh, git push auth, and t3 work with zero
      manual steps. The harness layer did not apply there.
- [x] v3 workload + harness + tailnet creates cleanly with no manual steps:
      `t3` 0.1.5, `workbook` 0.6.1, tailscaled running and waiting for a login.
- [x] Tailscale control plane is reachable through the egress proxy.
- [x] Local tailnet test: login, Tailscale Serve over DERP, pairing from
      desktop and phone, and a delegated thread all work.
      Runbook: [docs/tailscale-test.md](docs/tailscale-test.md).
- [x] Cloud tailnet test: create from local kit folders, login, linking, and
      starting a thread work. Runbook: [docs/cloud-test.md](docs/cloud-test.md).
- [ ] Cloud rerun with `git-identity@1` and the `latest` workload: confirm
      Workbook changes record and current models are offered.
- [ ] SSH route on the v3 workload + harness (desktop's launcher downloads
      its own runtime) still needs a run from the desktop app.

## Notes for the provision script

- Don't clone the repo into the sandbox. Add the project through T3 (its
  GitHub repository source, or its project-clone API from a linked
  environment); T3 registers the project as part of the clone.
- Use the `latest` claude workload tag, in one variable so it can be pinned
  if a release breaks something.
- Generate or fetch the Tailscale auth key from 1Password and pipe it to
  `ds9-tailscale-login`; then mint tokens with `ds9-t3-pair`.
