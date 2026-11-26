#!/bin/sh
# Follow-up checks the final review asked for, on a local sandbox named
# ds9-s9 made from the bare `claude` agent. One stage per call. The
# sandbox is removed by hand afterwards: sbx rm --force ds9-s9
#
#   s9-followup.sh create     make it, then: what a restricted one reaches
#   s9-followup.sh two        allow two hosts: separate arguments, then commas
#   s9-followup.sh open       allow ** with sbx policy allow, then request
#   s9-followup.sh rules      this sandbox's rules, as sbx policy ls prints them
#   s9-followup.sh restart    stop, start, request again
#   s9-followup.sh reach <port>   from the open sandbox: the laptop's own
#                             loopback listener on <port>, and a UDP query
set -u
NAME=ds9-s9
get() {
  printf '%s: ' "$1"
  sbx exec "$NAME" curl -sS -m 20 -o /dev/null -w '%{http_code}\n' "$1" 2>&1 | tail -1
}

case ${1:-} in
  create)
    sbx create --name "$NAME" --cpus 2 --memory 4g claude 2>&1 | grep -E 'Created|error|warning'
    get https://github.com
    get https://api.github.com
    get https://example.org
    ;;
  two)
    echo "separate arguments:"
    sbx policy allow network --sandbox "$NAME" example.org:443 example.net:443 2>&1 | tail -3
    get https://example.org; get https://example.net
    echo "one comma-separated argument:"
    sbx policy allow network --sandbox "$NAME" example.org:443,example.net:443 2>&1 | tail -3
    get https://example.org; get https://example.net
    ;;
  open)
    sbx policy allow network --sandbox "$NAME" '**' 2>&1 | tail -3
    get https://www.iana.org
    get http://neverssl.com
    ;;
  rules)
    sbx policy ls --source local --format json | python3 -c '
import json, sys
data = json.load(sys.stdin)
print("top level:", type(data).__name__, "of", len(data))
for policy in data:
    print("policy keys:", sorted(k for k in policy if k != "rules"))
    for rule in policy.get("rules", []):
        if "ds9-s9" in json.dumps(rule):
            print(json.dumps(rule))
'
    ;;
  restart)
    sbx stop "$NAME" 2>&1 | tail -1
    sbx exec "$NAME" true 2>&1 | tail -1
    get https://www.iana.org
    ;;
  reach)
    get "http://host.docker.internal:$2"
    sbx exec "$NAME" sh -c 'getent hosts host.docker.internal || echo "host.docker.internal: no address"'
    sbx exec "$NAME" python3 -c '
import socket
q = bytes.fromhex("123401000001000000000000076578616d706c65036f72670000010001")
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(5)
try:
    s.sendto(q, ("8.8.8.8", 53)); print("udp dns to 8.8.8.8: answered,", len(s.recv(512)), "bytes")
except Exception as e:
    print("udp dns to 8.8.8.8:", type(e).__name__, e)
'
    ;;
  *) sed -n '2,13p' "$0"; exit 2 ;;
esac
