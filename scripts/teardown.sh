#!/bin/bash
# Removes a sandbox made by provision.sh: unlinks it from this laptop's T3
# environment, takes its node off the tailnet, and deletes the sandbox.
#
#   scripts/teardown.sh NAME [--local]
#
# Each step is best-effort, so a half-provisioned sandbox still cleans up.
set -uo pipefail

[ $# -ge 1 ] || { sed -n '2,7p' "$0"; exit 2; }
name="$1"; shift
mode=cloud
[ "${1:-}" = --local ] && mode=local
t3_cli="${DS9_T3_CLI:-$HOME/.t3/bin/t3}"

log() { printf '[teardown %s] %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
sbxm() {
  if [ "$mode" = cloud ]; then sbx --cloud "$@"; else sbx "$@"; fi
}

# Linked environments are matched by URL: https://NAME.<tailnet>.ts.net
env_ids="$("$t3_cli" environment list --json 2>/dev/null | python3 -c '
import json, sys
name = sys.argv[1]
for e in json.load(sys.stdin):
    if any(u.split("//", 1)[-1].split(".", 1)[0] == name for u in e.get("urls", [])):
        print(e["environmentId"])
' "$name" 2>/dev/null)"
for id in $env_ids; do
  log "unlinking $id"
  "$t3_cli" environment unlink "$id" >&2 || log "unlink failed for $id"
done

# Logging out deletes the node from the tailnet; a removed sandbox can't.
log "logging $name out of the tailnet"
sbxm exec "$name" -- sudo tailscale logout >&2 || log "tailscale logout failed (remove the node in the admin console)"

log "removing sandbox $name"
sbxm rm --force "$name" >&2 || log "sbx rm failed"

log "done. Devices that paired with $name keep a stale entry; remove it in Settings → Environments."
