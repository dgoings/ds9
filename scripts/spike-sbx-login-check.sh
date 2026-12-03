#!/bin/sh
# The daily check for the spike "sbx's own Claude login" (docs/spikes.md, "sbx's own Claude login").
# Makes one cloud sandbox with no --t3 and only sbx's own Claude sign-in attached, asks Claude for "pong" with no
# token of DS9's, and prints one line:
#   <UTC time> type=<TYPE> updated=<time> pong=<ok|fail: short reason>
# TYPE is the secret type `sbx --cloud secret ls` gives sbx's `anthropic` sign-in. updated is when the Docker API says
# the sign-in's material last changed: a later time than the day before means the cloud renewed it.
# The sandbox is removed by name in every case. Nothing here prints a secret: the listings keep their names, types and
# times only, and Claude's reply is read for the word pong alone.
# Run from the repo: scripts/spike-sbx-login-check.sh
set -u
cd "$(dirname "$0")/.." || exit 1
newest=$(ls -d "$HOME"/.local/share/nvm/v26.*/bin 2>/dev/null | sort -V | tail -n 1)
[ -n "$newest" ] && PATH="$newest:$PATH" && export PATH

NAME="ds9-spike-sxd$(date -u +%m%d%H%M)"
case "$NAME" in ds9-spike-sxd[0-9]*) ;; *) echo "bad sandbox name" >&2; exit 1 ;; esac
TMP=$(mktemp -d) || exit 1

cleanup() {
  ./bin/ds9 rm --force "$NAME" >/dev/null 2>&1 || ./bin/ds9 rm --force "$NAME" --cloud >/dev/null 2>&1
  rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
type=$(sbx --cloud secret ls --json 2>/dev/null | jq -r '[.secrets[] | select(.name == "anthropic") | .secret_type] | first // "none"')
[ -n "$type" ] || type=unknown
updated=$(node --input-type=module -e '
  const { dockerCredentials } = await import(process.cwd() + "/src/cli/credentials.ts");
  const { spawnRunner } = await import(process.cwd() + "/src/proc.ts");
  const { sdkApi } = await import(process.cwd() + "/src/cloud/sdk.ts");
  const docker = await dockerCredentials(process.env, spawnRunner);
  if (docker === undefined) { console.log("unknown"); process.exit(0); }
  const s = (await sdkApi(docker).secrets()).find(x => x.displayName === "docker-sbx:anthropic");
  console.log(s?.updatedAt ?? "none");
' 2>/dev/null) || updated=unknown
[ -n "$updated" ] || updated=unknown

pong() {
  [ "$type" != none ] || { echo "fail: sbx has no anthropic sign-in in the cloud"; return; }
  if ! ./bin/ds9 create --cloud --ttl 1h --name "$NAME" --secret docker-sbx:anthropic >"$TMP/create" 2>&1; then
    echo "fail: create: $(tail -n 1 "$TMP/create" | cut -c1-120)"; return
  fi
  # No CLAUDE_CODE_OAUTH_TOKEN: Docker's proxy adds sbx's sign-in to the request. The reply is kept in the sandbox;
  # only whether it holds pong comes back.
  ./bin/ds9 exec "$NAME" --cloud --timeout 4m -- sh -c \
    'out=$(claude -p "Reply with the single word: pong" --model claude-haiku-5-5 --output-format json </dev/null 2>&1); if printf %s "$out" | grep -qi "\"result\":\"pong"; then echo PONG_OK; else printf %s "$out" | grep -o "\"result\":\"[^\"]*\"" | head -n 1 | cut -c1-120; printf %s "$out" | grep -v "^{" | tail -n 1 | cut -c1-120; fi' \
    >"$TMP/exec" 2>&1
  if grep -q PONG_OK "$TMP/exec"; then echo ok; else echo "fail: $(tr '\n' ' ' <"$TMP/exec" | sed 's/sk-ant-[A-Za-z0-9_-]*/[token]/g' | cut -c1-160)"; fi
}

result=$(pong)
echo "$now type=$type updated=$updated pong=$result"
