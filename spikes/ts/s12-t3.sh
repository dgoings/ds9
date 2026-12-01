#!/bin/sh
# The live checks before the T3 layer (step 4 plan, Task 1). A record of what was run on 2026-11-30,
# one stage per call. Nothing here prints a pairing code: `t3 pair` output is kept in a variable.
#   s12-t3.sh make | inside | serve | link | restart | to-cloud | to-local | wake | project | clean <environmentId>
set -eu
N=ds9-live-t3chk
DS9="$(cd "$(dirname "$0")/../.." && pwd)/bin/ds9t"
T3="${DS9_T3_CLI:-$HOME/.t3/bin/t3}"
suffix() { tailscale status --json | sed -nE 's/.*"MagicDNSSuffix": *"([^"]+)".*/\1/p' | head -1; }
U="https://$N.$(suffix)"
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 8 "$1" || true; }
wait200() { i=0; while [ "$(code "$U/")" != 200 ] && [ $i -lt 40 ]; do sleep 5; i=$((i+1)); done; echo "$U/ $(code "$U/") after about $((i*5))s"; }
case "${1:-}" in
  make) "$DS9" create --name "$N" --tailnet --kit "$(dirname "$0")/kit-t3" --repo dgoings/ds9 --json ;;
  inside) "$DS9" exec "$N" --timeout 60s -- sh -c 't3 --version; curl -s -o /dev/null -w "%{http_code}\n" --max-time 10 http://127.0.0.1:3773/' ;;
  serve) "$DS9" serve "$N" 3773 --json; wait200; echo "pair page $(code "$U/pair")" ;;
  link)
    out=$("$DS9" exec "$N" --timeout 60s -- t3 pair --label hub-link --ttl 10m 2>&1) || true
    c=$(printf '%s\n' "$out" | sed -nE 's/^Token:[[:space:]]*([^[:space:]]+).*/\1/p' | head -1)
    [ -n "$c" ] || { echo "no Token line"; exit 1; }
    "$T3" environment link "$U" --pairing-code "$c" --access full-access >/dev/null 2>&1; echo "link exit $?"
    "$T3" environment list --json | grep -c "$N" ;;
  restart) "$DS9" stop "$N" --json; "$DS9" start "$N" --json; wait200 ;;
  to-cloud) "$DS9" move "$N" --to cloud --ttl 1h --json; wait200 ;;
  to-local) "$DS9" move "$N" --to local --json; wait200 ;;
  # After a move back the kit's startup commands do not run. These two, held open, bring it back.
  wake) sbx exec "$N" sudo -n /usr/local/bin/ds9-tailscaled & sbx exec "$N" /usr/local/bin/ds9-t3-serve & sleep 20; wait200; kill %1 %2 ;;
  project) "$DS9" exec "$N" --timeout 60s -- t3 project add --base-dir /home/agent/.t3 --title ds9 /home/agent/workspace ;;
  clean) "$T3" environment unlink "$2" >/dev/null 2>&1 || true; "$DS9" rm "$N" --force --json ;;
  *) sed -n 2,4p "$0"; exit 2 ;;
esac
