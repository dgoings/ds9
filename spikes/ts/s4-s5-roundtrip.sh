#!/bin/sh
# Spikes S4 and S5: kits and a Claude session through a round trip.
# Plan Task 6. Run from anywhere; one stage per call:
#
#   s4-s5-roundtrip.sh baseline            harness kit: to the cloud and back
#   s4-s5-roundtrip.sh create              the test sandbox, three kits
#   s4-s5-roundtrip.sh session local|cloud start a Claude session, print its id
#   s4-s5-roundtrip.sh files local|cloud <session id>   is the transcript there
#   s4-s5-roundtrip.sh pack local|cloud    pack the Claude session folders
#   s4-s5-roundtrip.sh to-cloud            move the sandbox to the cloud
#   s4-s5-roundtrip.sh to-local            move it back
#   s4-s5-roundtrip.sh unpack local|cloud  unpack the folders
#   s4-s5-roundtrip.sh check local|cloud <session id>
#
# The Claude token is read from the keychain into this shell's environment
# and passed to the one exec by name. It is never printed.
set -u
export BUILDX_BUILDER=ds9-builder
cd "$(dirname "$0")/../.." || exit 1
NAME=${NAME:-ds9-s5}

# The carry path and folders are the ones in ds9/move.py.
CARRY=/home/agent/.ds9/carry/claude.tgz
FOLDERS="projects sessions todos shell-snapshots statsig"
PACK="umask 077; mkdir -p /home/agent/.ds9/carry || exit 1; rm -f $CARRY || exit 1; \
[ -d /home/agent/.claude ] || { echo none; exit 0; }; cd /home/agent/.claude || exit 1; \
set --; for d in $FOLDERS; do [ -e \"\$d\" ] && set -- \"\$@\" \"\$d\"; done; \
if [ \"\$#\" -eq 0 ]; then echo none; else tar czf $CARRY \"\$@\"; rc=\$?; \
if [ \"\$rc\" -le 1 ]; then echo packed \"\$@\"; else exit \"\$rc\"; fi; fi"
UNPACK="mkdir -p /home/agent/.claude && tar xzf $CARRY -C /home/agent/.claude && rm -f $CARRY && echo unpacked"

# sbx for one side: "sbx" or "sbx --cloud".
on() { if [ "$1" = cloud ]; then shift; sbx --cloud "$@"; else shift; sbx "$@"; fi; }

# Run claude -p in the sandbox. $1 side, $2 prompt, the rest extra flags.
# stdin is closed, so the CLI doesn't wait for it.
ask() {
  side=$1; prompt=$2; shift 2
  CLAUDE_CODE_OAUTH_TOKEN=$(security find-generic-password -s ds9-claude-token -w) \
    on "$side" exec -e CLAUDE_CODE_OAUTH_TOKEN "$NAME" \
    claude -p "$prompt" "$@" --model claude-sonnet-5-5 --output-format json \
    --permission-mode bypassPermissions </dev/null
}

# The four checks of plan Steps 4 and 5.
check() {
  side=$1; session=$2
  on "$side" exec "$NAME" sh -c 'cat /opt/ds9-marker; ls /opt/t3 >/dev/null && echo t3-ok; command -v tailscaled; uname -m'
  printf 'example.com: '
  on "$side" exec "$NAME" curl -sS -m 15 -o /dev/null -w '%{http_code}\n' https://example.com
  printf 'example.org: '
  on "$side" exec "$NAME" curl -sS -m 15 -o /dev/null -w '%{http_code}\n' https://example.org
  ask "$side" 'What word did I ask you to remember? One word.' --resume "$session"
  echo
}

case ${1:-} in
  baseline)
    NAME=ds9-s4
    sbx create --name ds9-s4 claude --kit ./kits/base --kit ./kits/t3 || exit 1
    sbx exec ds9-s4 sh -c 'ls /opt/t3 >/dev/null && echo local: t3-ok'
    sbx move ds9-s4 --to cloud --ttl 1h --on-timeout stop -f --name ds9-s4 || exit 1
    sbx --cloud exec ds9-s4 sh -c 'ls /opt/t3 >/dev/null && echo cloud: t3-ok'
    sbx rm -f ds9-s4
    sbx move ds9-s4 --to local -f --name ds9-s4 || exit 1
    sbx exec ds9-s4 sh -c 'ls /opt/t3 >/dev/null && echo back: t3-ok'
    ;;
  create)
    sbx create --name "$NAME" claude --kit ./kits/base --kit ./kits/tailnet --kit ./spikes/ts/kit-marker
    ;;
  session)
    ask "${2:-local}" 'Remember the word heliotrope. Reply with ok.'
    echo
    ;;
  files)
    on "$2" exec "$NAME" sh -c "pwd; find /home/agent/.claude/projects -name '$3.jsonl' -exec wc -l {} +"
    ;;
  pack) on "$2" exec "$NAME" sh -c "$PACK" ;;
  unpack) on "$2" exec "$NAME" sh -c "$UNPACK" ;;
  to-cloud) sbx move "$NAME" --to cloud --ttl 1h --on-timeout stop -f --name "$NAME" ;;
  to-local) sbx move "$NAME" --to local -f --name "$NAME" ;;
  check) check "$2" "$3" ;;
  *) sed -n '2,14p' "$0"; exit 2 ;;
esac
