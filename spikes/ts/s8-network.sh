#!/bin/sh
# Spike S8: network rules on a running sandbox. Plan Task 7.
# One stage per call; each prints what it saw.
#
#   s8-network.sh refused local|cloud <host>   time a request, show the log
#                                              and the pending approvals
#   s8-network.sh allow local|cloud <host>     allow the host for this one
#                                              sandbox, then request again
#   s8-network.sh log local|cloud              blocked and allowed hosts
#   s8-network.sh open                         make ds9-s8-open with kit-open
set -u
export BUILDX_BUILDER=ds9-builder
cd "$(dirname "$0")/../.." || exit 1
NAME=${NAME:-ds9-s8}
on() { if [ "$1" = cloud ]; then shift; sbx --cloud "$@"; else shift; sbx "$@"; fi; }

# One request, with the time it took. Never waits longer than 60 s.
get() {
  start=$(date +%s)
  printf '%s: ' "$2"
  on "$1" exec "$NAME" curl -sS -m 60 -o /dev/null -w '%{http_code}\n' "https://$2" 2>&1 | tail -1
  echo "  took $(( $(date +%s) - start )) s"
}

# The log as "decision host count" lines, whatever shape the JSON has.
log() {
  on "$1" policy log "$NAME" --format json 2>&1 | python3 -c '
import json, sys
text = sys.stdin.read()
try:
    data = json.loads(text)
except ValueError:
    print("  log is not JSON:", text[:300]); sys.exit()
def rows(node, label=""):
    if isinstance(node, list):
        for item in node:
            yield from rows(item, label)
    elif isinstance(node, dict):
        if any(k in node for k in ("host", "resource", "target", "destination")):
            yield label, node
        else:
            for key, value in node.items():
                yield from rows(value, key)
for label, row in rows(data):
    print(" ", label, json.dumps(row)[:260])
'
}

case ${1:-} in
  refused)
    get "$2" "$3"
    log "$2"
    echo "pending approvals:"; on "$2" policy approval ls 2>&1 | head -10
    ;;
  allow)
    on "$2" policy allow network --sandbox "$NAME" "$3:443" 2>&1 | tail -3
    get "$2" "$3"
    ;;
  log) log "$2" ;;
  open)
    NAME=ds9-s8-open
    sbx create --name ds9-s8-open claude --kit ./spikes/ts/kit-open 2>&1 | grep -E 'Created|error|warning' 
    get local example.org
    get local example.net
    log local
    ;;
  *) sed -n '2,11p' "$0"; exit 2 ;;
esac
