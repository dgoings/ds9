#!/bin/bash
# Creates a sandbox running T3 Code on the tailnet, links it to this
# laptop's T3 environment, and mints one pairing link per client device.
#
#   scripts/provision.sh [--name NAME] [--local] [--ttl 4h] [--clients "desktop phone"]
#
# Progress goes to stderr. The result is one JSON object on stdout:
#
#   {"name": ..., "mode": "cloud", "url": "https://NAME.<tailnet>.ts.net",
#    "environmentId": ..., "pairing": [{"client": "desktop", "appLink": ...,
#    "pairingUrl": ..., "ttl": "30m"}, ...]}
#
# The project and the first thread are not created here: the calling agent
# does that with T3's own tools against environmentId (see
# skills/ds9-sandbox/SKILL.md), because T3 registers a project as part of
# cloning it.
#
# One-time setup: store a reusable, tagged, pre-approved Tailscale auth key
# in the login keychain (it's read without a prompt after "Always Allow"):
#
#   security add-generic-password -s ds9-tailscale-authkey -a "$USER" -w
set -euo pipefail

repo_dir="$(cd "$(dirname "$0")/.." && pwd)"

name="ds9-$(date +%m%d)-$(LC_ALL=C tr -dc 'a-z0-9' </dev/urandom | head -c 4)"
mode=cloud
ttl=4h
clients="desktop phone"
# One place to pin Claude Code if a release breaks something.
claude_image="${DS9_CLAUDE_IMAGE:-docker.io/docker/sbx-kit-claude:latest}"
t3_cli="${DS9_T3_CLI:-$HOME/.t3/bin/t3}"
pair_ttl=30m

while [ $# -gt 0 ]; do
  case "$1" in
    --name) name="$2"; shift 2 ;;
    --local) mode=local; shift ;;
    --cloud) mode=cloud; shift ;;
    --ttl) ttl="$2"; shift 2 ;;
    --clients) clients="$2"; shift 2 ;;
    -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

log() { printf '[provision %s] %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
die() { log "error: $*"; exit 1; }

sbxm() {
  if [ "$mode" = cloud ]; then sbx --cloud "$@"; else sbx "$@"; fi
}

# Polls a command until it succeeds or the timeout (seconds) passes.
wait_for() {
  local what="$1" timeout="$2"; shift 2
  local start=$SECONDS
  until "$@" >/dev/null 2>&1; do
    [ $((SECONDS - start)) -lt "$timeout" ] || die "timed out after ${timeout}s waiting for $what"
    sleep 3
  done
}

# --- Preflight -------------------------------------------------------------

command -v sbx >/dev/null || die "sbx is not installed"
[ -x "$t3_cli" ] || die "T3 CLI not found at $t3_cli (open the T3 desktop app once)"
authkey="$(security find-generic-password -s ds9-tailscale-authkey -w 2>/dev/null)" \
  || die "no Tailscale auth key in the keychain (see the setup note at the top of this script)"
[[ "$name" =~ ^[a-z0-9][a-z0-9-]+$ ]] || die "name must be lowercase letters, digits and hyphens"

# Local kit folders are built on this machine and need an OCI-capable builder.
export BUILDX_BUILDER="${BUILDX_BUILDER:-ds9-builder}"
docker buildx inspect "$BUILDX_BUILDER" >/dev/null 2>&1 \
  || docker buildx create --name "$BUILDX_BUILDER" --driver docker-container >/dev/null

# --- Create ----------------------------------------------------------------

log "creating $mode sandbox $name from $claude_image"
create_args=(create --name "$name")
if [ "$mode" = cloud ]; then
  # Cloud policy is separate from the host's and may not apply kit network
  # policies, so the hosts this setup depends on are allowed explicitly.
  create_args+=(--cpus 4 --memory 8g --ttl "$ttl" --on-timeout stop --no-progress
    --allow-network 'tailscale.com,*.tailscale.com,acme-v02.api.letsencrypt.org,downloads.claude.ai')
fi
create_args+=("$claude_image" --kit "$repo_dir/kits/harness" --kit "$repo_dir/kits/tailnet")
# No workspace: T3 clones the project itself. stdin is closed so a prompt
# fails fast instead of hanging.
sbxm "${create_args[@]}" </dev/null >&2 || die "sbx create failed"

# --- Tailnet ---------------------------------------------------------------

log "waiting for tailscaled"
wait_for "tailscaled" 180 sbxm exec "$name" -- tailscale status --json

log "logging $name into the tailnet"
printf '%s' "$authkey" | sbxm exec -i "$name" ds9-tailscale-login "$name" >&2 \
  || die "tailscale login failed"
unset authkey

log "waiting for Tailscale Serve"
base=""
start=$SECONDS
while [ -z "$base" ]; do
  base="$(sbxm exec "$name" -- tailscale serve status 2>/dev/null | awk 'NR==1 && $1 ~ /^https:\/\// {print $1}')" || true
  [ -n "$base" ] && break
  [ $((SECONDS - start)) -lt 180 ] || die "Tailscale Serve never published t3 (see ~/.t3/ds9-t3-serve.log in the sandbox)"
  sleep 3
done

# The first request makes the sandbox fetch its certificate from Let's Encrypt.
log "waiting for HTTPS at $base"
wait_for "HTTPS at $base" 180 curl -fsS -m 10 -o /dev/null "$base/"

# --- Link to this laptop ---------------------------------------------------

mint() { # client ttl -> prints "token<TAB>appLink<TAB>pairingUrl"
  local out token app url
  out="$(sbxm exec "$name" -- ds9-t3-pair "$1" "$2")" || return 1
  token="$(printf '%s\n' "$out" | sed -n 's/^Token: *\([^ ]*\).*/\1/p')"
  url="$(printf '%s\n' "$out" | sed -n 's/^Pairing URL: *//p')"
  app="$(printf '%s\n' "$out" | sed -n 's/^App link: *//p')"
  printf '%s\t%s\t%s\n' "$token" "$app" "$url"
}

log "linking $name to this laptop's T3 environment"
IFS=$'\t' read -r link_token _ _ < <(mint laptop-link 10m)
[ -n "$link_token" ] || die "could not mint a pairing code for the link"
"$t3_cli" environment link "$base" --pairing-code "$link_token" --access full-access >&2 \
  || die "t3 environment link failed"

environment_id="$("$t3_cli" environment list --json | python3 -c '
import json, sys
url = sys.argv[1].rstrip("/")
for e in json.load(sys.stdin):
    if any(u.rstrip("/") == url for u in e.get("urls", [])):
        print(e["environmentId"]); break
' "$base")"
[ -n "$environment_id" ] || die "linked, but $base is not in t3 environment list"

# --- Pairing links for each client -----------------------------------------

pairing_tsv=""
for client in $clients; do
  log "minting pairing link for $client"
  IFS=$'\t' read -r token app url < <(mint "$client" "$pair_ttl")
  [ -n "$token" ] || die "could not mint a pairing link for $client"
  pairing_tsv+="$client"$'\t'"$app"$'\t'"$url"$'\n'
done

python3 - "$name" "$mode" "$base" "$environment_id" "$pair_ttl" "$pairing_tsv" <<'EOF'
import json, sys
name, mode, base, env_id, ttl, tsv = sys.argv[1:7]
pairing = []
for line in tsv.splitlines():
    if line.strip():
        client, app, url = line.split("\t")
        pairing.append({"client": client, "appLink": app, "pairingUrl": url, "ttl": ttl})
print(json.dumps({"name": name, "mode": mode, "url": base,
                  "environmentId": env_id, "pairing": pairing}, indent=2))
EOF
log "done: $name is linked as $environment_id"
