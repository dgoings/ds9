#!/bin/sh
# Live checks for the agent and move plan, the sbx half.
# docs/superpowers/plans/2026-11-27-ds9-agent-and-move.md, Task 1.
# One stage per call. Sandboxes are named ds9-live-c<n> and are removed
# by hand afterwards, each by its explicit name.
#
#   s10-step3.sh c1              a process started through sbx exec, backgrounded inside
#   s10-step3.sh c1-check        100 seconds later: did it finish with no sbx exec left
#   s10-step3.sh c3 local|cloud <box>   the Claude CLI's stream-json output, four ways
#   s10-step3.sh c4              sbx secret ls --service anthropic -q
#   s10-step3.sh c6-create       an open sandbox, and its rules on the laptop
#   s10-step3.sh c6-to-cloud     move it to the cloud
#   s10-step3.sh c6-state local|cloud   list rows, policy rows, a request
#   s10-step3.sh c6-allow-cloud  allow ** in the cloud, then a request
#   s10-step3.sh c6-to-local     move it back
#   s10-step3.sh c6-templates    moved- templates on both sides
#   s10-step3.sh c7-to-local     move the API-made sandbox ds9-live-c7 to the laptop
#
# The Claude token is read from the keychain into one command's
# environment and passed to the one exec by name. It is never printed.
set -u
cd "$(dirname "$0")/../.." || exit 1
DS9=bin/ds9t

on() { if [ "$1" = cloud ]; then shift; sbx --cloud "$@"; else shift; sbx "$@"; fi; }

get() { # $1 side, $2 box, $3 url
  printf '%s: ' "$3"
  on "$1" exec "$2" -- curl -sS -m 20 -o /dev/null -w '%{http_code}\n' "$3" 2>&1 | tail -1
}

# Summarize stream-json lines on stdin: each line's type, the field names
# of the first line and of the result line, and the few values the plan reads.
SUMMARY='
import json, sys
first = True
for n, raw in enumerate(sys.stdin, 1):
    raw = raw.strip()
    if not raw:
        continue
    try:
        m = json.loads(raw)
    except ValueError:
        print(f"line {n}: not JSON: {raw[:120]}")
        continue
    kind = m.get("type")
    sub = m.get("subtype")
    print(f"line {n}: type={kind}" + (f" subtype={sub}" if sub else "") + (" has session_id" if "session_id" in m else ""))
    if first:
        first = False
        print("  first line fields:", sorted(m))
        print("  first line model:", m.get("model"))
    if kind == "result":
        print("  result line fields:", sorted(m))
        print("  result:", repr(m.get("result")), "is_error:", m.get("is_error"), "models:", sorted((m.get("modelUsage") or {})))
'

claude_run() { # $1 side, $2 box, then the claude arguments
  side=$1; box=$2; shift 2
  CLAUDE_CODE_OAUTH_TOKEN=$(security find-generic-password -s ds9-claude-token -w) \
    on "$side" exec -e CLAUDE_CODE_OAUTH_TOKEN "$box" -- "$@" < /dev/null 2> /tmp/ds9-c3-stderr | python3 -I -c "$SUMMARY"
  echo "  exit of the pipe: $?; stderr lines: $(wc -l < /tmp/ds9-c3-stderr | tr -d ' ')"
  grep -v -E 'sk-ant-' /tmp/ds9-c3-stderr | head -5
}

case ${1:-} in
  c1)
    $DS9 create --name ds9-live-c1 || exit 1
    t0=$(date +%s)
    sbx exec ds9-live-c1 -- sh -c 'nohup "$@" >/dev/null 2>&1 </dev/null &' ds9-spawn sh -c 'sleep 90; echo done > /tmp/c1'
    echo "sbx exec exit $?, returned after $(( $(date +%s) - t0 )) s"
    pgrep -fl 'sbx exec ds9-live-c1' || echo 'no sbx exec process on the laptop'
    sbx exec ds9-live-c1 -- sh -c 'ps -eo pid,ppid,args | grep "sleep 90" | grep -v grep'
    ;;
  c1-check)
    pgrep -fl 'sbx exec ds9-live-c1' || echo 'no sbx exec process on the laptop'
    sbx exec ds9-live-c1 -- sh -c 'printf "/tmp/c1: "; cat /tmp/c1 2>&1'
    ;;
  c3)
    side=$2; box=$3
    BASE="claude -p --output-format stream-json --verbose --permission-mode bypassPermissions"
    echo "== with --model, -- before the prompt"
    claude_run "$side" "$box" $BASE --model claude-haiku-5-5 -- "Reply with the single word: pong"
    echo "== a prompt that starts with a dash"
    claude_run "$side" "$box" $BASE --model claude-haiku-5-5 -- "- say pong"
    echo "== with --effort low"
    claude_run "$side" "$box" $BASE --model claude-haiku-5-5 --effort low -- "Reply with the single word: pong"
    echo "== with no --model"
    claude_run "$side" "$box" $BASE -- "Reply with the single word: pong"
    ;;
  c4)
    out=$(sbx secret ls --service anthropic -q 2>/tmp/ds9-c4-stderr); code=$?
    echo "exit $code; stdout lines: $(printf '%s' "$out" | grep -c .); stdout: [$out]"
    echo "stderr: $(cat /tmp/ds9-c4-stderr)"
    ;;
  c6-create)
    $DS9 create --name ds9-live-c6 || exit 1
    sbx exec ds9-live-c6 -- sh -c 'echo marker > /home/agent/c6-marker'
    ;;
  c6-to-cloud)
    t0=$(date +%s)
    sbx move ds9-live-c6 --to cloud --ttl 1h --on-timeout stop -f --name ds9-live-c6 < /dev/null 2>&1 | tail -15
    echo "sbx move took $(( $(date +%s) - t0 )) s"
    ;;
  c6-to-local)
    t0=$(date +%s)
    sbx move ds9-live-c6 --to local -f --name ds9-live-c6 < /dev/null 2>&1 | tail -15
    echo "sbx move took $(( $(date +%s) - t0 )) s"
    ;;
  c6-state)
    side=$2
    echo "== sbx ls --json rows for ds9-live-c6, local then cloud"
    sbx ls --json | python3 -I -c 'import json,sys; d=json.load(sys.stdin); rows=d if isinstance(d,list) else d.get("sandboxes", d); print([r for r in rows if "ds9-live-c6" in json.dumps(r)])'
    sbx --cloud ls --json | python3 -I -c 'import json,sys; d=json.load(sys.stdin); rows=d if isinstance(d,list) else d.get("sandboxes", d); print([r for r in rows if "ds9-live-c6" in json.dumps(r)])'
    echo "== policy rows"
    if [ "$side" = local ]; then
      sbx policy ls --format json | python3 -I -c '
import json, sys
data = json.load(sys.stdin)
print("top level:", type(data).__name__, "of", len(data))
for policy in data:
    print("policy fields:", sorted(k for k in policy if k != "rules"), {k: policy[k] for k in policy if k != "rules"})
    for rule in policy.get("rules", []):
        if "ds9-live-c6" in json.dumps(rule):
            print(json.dumps(rule))
'
    else
      sbx --cloud policy ls ds9-live-c6 --format json; echo "exit $?"
    fi
    echo "== requests and the marker"
    get "$side" ds9-live-c6 https://example.org
    get "$side" ds9-live-c6 https://github.com
    on "$side" exec ds9-live-c6 -- sh -c 'cat /home/agent/c6-marker; cat /proc/sys/kernel/random/boot_id'
    ;;
  c6-allow-cloud)
    sbx --cloud policy allow network --sandbox ds9-live-c6 '**' 2>&1 | tail -3; echo "exit $?"
    get cloud ds9-live-c6 https://example.org
    ;;
  c6-templates)
    echo "== local"; sbx template ls --json
    echo "== cloud"; sbx --cloud template ls --json
    ;;
  c7-to-local)
    t0=$(date +%s)
    sbx move ds9-live-c7 --to local -f --name ds9-live-c7 < /dev/null 2>&1 | tail -15
    echo "sbx move took $(( $(date +%s) - t0 )) s"
    sbx ls --json | python3 -I -c 'import json,sys; d=json.load(sys.stdin); rows=d if isinstance(d,list) else d.get("sandboxes", d); print([r for r in rows if "ds9-live-c7" in json.dumps(r)])'
    ;;
  *) sed -n '2,20p' "$0"; exit 2 ;;
esac
