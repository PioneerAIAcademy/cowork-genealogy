#!/usr/bin/env bash
#
# `make malachi-rehearsal`: every malachi-* target but malachi-prune against a real stack, on a developer's
# Mac or Linux machine, from a temporary plain clone of this branch. Its own compose project, its own loopback port
# and a temporary DATA_DIR, so it touches nothing else: no request leaves this machine, and
# the FamilySearch token it seeds is a fake. It tears everything down, and exits 0 only if
# every step passed. KEEP_REHEARSAL=1 leaves the stack and the folder up after a failure.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SRC=$(git -C "$HERE" rev-parse --show-toplevel)
SHA=$(git -C "$SRC" rev-parse HEAD)
STACK=genealogy-beta-rehearsal
PORT=${REHEARSAL_PORT:-18006}
BASE=http://127.0.0.1:$PORT
SEED_EMAIL=rehearsal@example.test

WORK=''
OTHER_IMAGE=''
PASSED=0
STEP='start'

say() {
  STEP=$*
  printf '\n== %s\n' "$*"
}
pass() {
  printf '  PASS  %s\n' "$*"
  PASSED=$((PASSED + 1))
}
fail() {
  printf '  FAIL  %s\n' "$*"
  exit 1
}
note() { printf '  note  %s\n' "$*"; }

host_make() { make -C "$WORK/host" --no-print-directory MALACHI_ENV="$ENV_FILE" MALACHI_PROJECT="$STACK" "$@"; }

# A target that must succeed, and one that must refuse with the given text.
must_pass() { # label target...
  local label=$1
  shift
  host_make "$@" >"$WORK/last.log" 2>&1 || {
    tail -n 30 "$WORK/last.log"
    fail "$label"
  }
  pass "$label"
}
must_refuse() { # label text target...
  local label=$1 text=$2
  shift 2
  if host_make "$@" >"$WORK/last.log" 2>&1; then
    tail -n 30 "$WORK/last.log"
    fail "$label: exit 0, want a refusal"
  fi
  grep -q -- "$text" "$WORK/last.log" || {
    tail -n 30 "$WORK/last.log"
    fail "$label: no line naming '$text'"
  }
  pass "$label"
}

rcompose() { docker compose -p "$STACK" --env-file "$ENV_FILE" -f "$WORK/host/apps/server/proto/malachi/compose.yml" "$@"; }

code_of() { curl -s -o /dev/null -w '%{http_code}' --max-time 60 "$@" || true; }

signed_in() { # prints the account page the seeded cookie gets
  curl -s --max-time 30 -H "Cookie: wb_session=$COOKIE" "$BASE/" || true
}

mcp() { # json body; prints the response
  curl -s --max-time 60 -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' -d "$1" "$BASE/mcp"
}

started_at() { docker inspect -f '{{.State.StartedAt}}' "$(rcompose ps -q "$1")"; }

container_id() { rcompose ps -q "$1"; }

proto_state() {
  docker ps -a --filter label=com.docker.compose.project=proto --format '{{.ID}} {{.Names}} {{.CreatedAt}}' | sort
}

teardown() {
  local status=$?
  if [ -n "$WORK" ] && [ -d "$WORK" ] && [ "$status" != 0 ] && [ -n "${KEEP_REHEARSAL:-}" ]; then
    printf '\nleft up for inspection: %s (project %s)\n' "$WORK" "$STACK"
    exit "$status"
  fi
  # The verdict comes first, so that no cleanup below can keep it from being printed.
  if [ "$status" = 0 ]; then
    printf '\nmalachi rehearsal passed: %s checks\n' "$PASSED"
  else
    printf '\nmalachi rehearsal FAILED at: %s\n' "$STEP"
  fi
  if [ -n "$WORK" ] && [ -d "$WORK" ]; then
    # On Linux, root and uid 70 own what the containers wrote under data/, so rm cannot delete it.
    # malachi-wipe deletes it as root in a container. When every file there is the user's own, this is skipped.
    if [ -n "$(find "$DATA" ! -user "$(id -u)" 2>/dev/null | head -n 1)" ]; then
      host_make malachi-wipe CONFIRM=yes >/dev/null 2>&1 || true
    fi
    rcompose down --remove-orphans --rmi local >/dev/null 2>&1 || true
    [ -z "$OTHER_IMAGE" ] || docker rmi "$OTHER_IMAGE" >/dev/null 2>&1 || true
    rm -rf "$WORK" || note "could not remove $WORK"
  fi
}

[ -z "$(git -C "$SRC" status --porcelain)" ] || {
  printf 'rehearsal: commit first; it clones HEAD, and a dirty tree proves nothing\n' >&2
  exit 1
}
[ "$(code_of --max-time 2 "$BASE/livez")" = 000 ] || {
  printf 'rehearsal: something already answers on %s\n' "$BASE" >&2
  exit 1
}

trap teardown EXIT
WORK=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/malachi-rehearsal.XXXXXX")" && pwd -P)
ENV_FILE=$WORK/env
DATA=$WORK/data
MALACHI_DIR=apps/server/proto/malachi
export MIN_FREE_GB=1 MIN_DOCKER_FREE_GB=1

say "1. plain clone of $SHA"
git clone -q --bare "$SRC" "$WORK/origin.git"
git clone -q "$WORK/origin.git" "$WORK/host"
git -C "$WORK/host" checkout -q --detach "$SHA"
git clone -q "$WORK/origin.git" "$WORK/dev"
git -C "$WORK/dev" checkout -q --detach "$SHA"
PROTO_BEFORE=$(proto_state)
pass "cloned; recorded $(printf '%s\n' "$PROTO_BEFORE" | grep -c . || true) proto containers"

say "2. first bring-up with the edge off"
PUBLIC_URL=$BASE DATA_DIR=$DATA MALACHI_ENV=$ENV_FILE "$WORK/host/$MALACHI_DIR/malachi.sh" env-init
{
  printf 'EDGE_PORT=%s\n' "$PORT"
  printf 'WIKI_API_URL=http://edge:8006\nPOP_STATS_URL=http://edge:8006\n'
} >>"$ENV_FILE"
ENV_SUM=$(shasum "$ENV_FILE")
must_pass "malachi-up EDGE=off" malachi-up EDGE=off
[ "$(code_of --max-time 3 "$BASE/livez")" = 000 ] || fail "port $PORT answers with EDGE=off"
pass "port $PORT refuses with EDGE=off"
must_pass "malachi-check EDGE=off" malachi-check EDGE=off
must_refuse "malachi-check with the edge stopped and no EDGE=off" "edge is not running" malachi-check
must_refuse "EDGE=typo is refused" "EDGE must be on or off" malachi-up EDGE=of

say "3. the edge last"
must_pass "malachi-up" malachi-up
must_pass "malachi-check" malachi-check

say "4. what the tiers came up as"
[ "$(code_of "$BASE/")" = 200 ] || fail "/ does not answer 200"
[ "$(code_of "$BASE/index.html")" = 404 ] || fail "/index.html does not answer 404"
pass "web serves its own landing and no SPA: / answers 200 and /index.html 404"
[ "$(code_of "$BASE/connect")" = 400 ] || fail "/connect with no request does not answer 400"
pass "Claude's sign-in is served: the consent page refuses a visit with no request"
rcompose exec -T web python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8085/api/health').read().decode())" >"$WORK/health.json"
grep -q '"ok":true' "$WORK/health.json" || fail "/api/health is not ok: $(cat "$WORK/health.json")"
pass "web is healthy: $(cat "$WORK/health.json")"
for service in web tools; do
  if docker inspect -f '{{json .Config.Env}}' "$(container_id "$service")" | grep -q 'DEV_LOGIN'; then
    fail "$service carries DEV_LOGIN"
  fi
done
pass "neither tier carries DEV_LOGIN"
host_make malachi-logs SERVICE=tools TAIL=500 >"$WORK/tools.log" 2>&1
grep -q 'collections cache: shared' "$WORK/tools.log" || fail "the tool server does not share the collections cache"
pass "the tool server shares the collections cache"
want=$(find "$WORK/host/apps/server/proto/sql" -name '*.sql' | wc -l | tr -d ' ')
got=$(rcompose exec -T postgres psql -U postgres -d genealogy -Atc 'SELECT count(*) FROM schema_migrations')
[ "$got" = "$want" ] || fail "ledger holds $got rows, the repo ships $want files"
pass "migrations applied: $got of $want"

say "5. the DML role"
DML_PW=$(sed -n 's/^DML_PASSWORD=//p' "$ENV_FILE")
as_dml() { rcompose exec -T -e PGPASSWORD="$DML_PW" postgres psql -h 127.0.0.1 -U genealogy_dml -d genealogy -v ON_ERROR_STOP=1 -Atc "$1" 2>&1; }
for statement in 'CREATE TABLE intruder (i int)' 'DROP TABLE users' "UPDATE schema_migrations SET sha256 = 'x'"; do
  if out=$(as_dml "$statement"); then
    fail "the role ran: $statement"
  fi
  printf '%s' "$out" | grep -q 'permission denied\|must be owner' || fail "$statement: $out"
done
pass "the role cannot run DDL or touch the ledger"
[ "$(as_dml 'SELECT count(*) > 0 FROM schema_migrations')" = t ] || fail "the role cannot read the ledger"
pass "the role reads the ledger"

say "6. only the edge publishes"
docker ps --filter label=com.docker.compose.project="$STACK" --format '{{.Names}} {{.Ports}}' | tee "$WORK/ps.txt"
published=$(grep -c -- '->' "$WORK/ps.txt" || true)
[ "$published" = 1 ] || fail "$published containers publish"
grep -q "edge.*127\.0\.0\.1:$PORT->8006/tcp" "$WORK/ps.txt" || fail "the edge does not publish 127.0.0.1:$PORT"
lsof -nP -iTCP:"$PORT" -sTCP:LISTEN | tee "$WORK/lsof.txt" || true
if [ ! -s "$WORK/lsof.txt" ] && command -v ss >/dev/null 2>&1; then
  # lsof printed nothing: it is not installed, or it cannot see the root-owned docker-proxy (a Linux host).
  # ss lists every user's listening sockets. With no match it still prints a header and exits 0, so look for
  # a LISTEN line. It writes every interface as 0.0.0.0 or [::], besides the * the check below looks for.
  ss -ltn "sport = :$PORT" | tee "$WORK/lsof.txt"
  grep -q LISTEN "$WORK/lsof.txt" || fail "ss shows nothing listening on $PORT"
  if grep -Eq "(0\.0\.0\.0|\[::\]):$PORT" "$WORK/lsof.txt"; then fail "ss shows $PORT on every interface"; fi
fi
grep -q "127\.0\.0\.1:$PORT" "$WORK/lsof.txt" || fail "lsof does not show loopback $PORT"
if grep -q "\*:$PORT" "$WORK/lsof.txt"; then fail "lsof shows $PORT on every interface"; fi
pass "one publish, 127.0.0.1:$PORT"

say "7. seed a user and a connector token as the DML role"
cat >"$WORK/seed.py" <<'PY'
import hashlib
import os
import secrets

import psycopg

from web import auth

user = "rehearsal-user"
token = "rehearsal-" + secrets.token_hex(32)
with psycopg.connect(os.environ["PG_DSN"]) as conn:
    conn.execute("INSERT INTO users (id, email) VALUES (%s, %s)", (user, os.environ["SEED_EMAIL"]))
    conn.execute("INSERT INTO familysearch_tokens (user_id, access_token_enc, expires_at, granted_at) "
                 "VALUES (%s, %s, now() + interval '1 day', now())", (user, auth.encrypt("fake-familysearch-token")))
    conn.execute("INSERT INTO connector_tokens (token_sha256, user_id, client_id, scopes, expires_at) "
                 "VALUES (%s, %s, 'rehearsal', '{}', now() + interval '1 day')",
                 (hashlib.sha256(token.encode("utf-8")).hexdigest(), user))
print(f"TOKEN={token}")
print(f"COOKIE={auth.session_cookie_value(user)}")
PY
rcompose exec -T -e SEED_EMAIL="$SEED_EMAIL" web python - <"$WORK/seed.py" >"$WORK/seed.out"
TOKEN=$(sed -n 's/^TOKEN=//p' "$WORK/seed.out")
COOKIE=$(sed -n 's/^COOKIE=//p' "$WORK/seed.out")
[ -n "$TOKEN" ] && [ -n "$COOKIE" ] || fail "the seed printed nothing"
pass "seeded $SEED_EMAIL"
signed_in | grep -q "$SEED_EMAIL" || fail "the signed-in page does not show the account"
pass "the signed-in page shows the account through the edge"

say "8. the connector door through the edge"
mcp '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' >"$WORK/list.json"
grep -q '"record_search"' "$WORK/list.json" || fail "tools/list: $(head -c 300 "$WORK/list.json")"
pass "tools/list answers through the edge"
mcp '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"convert_calendar","arguments":{"date":{"year":1750,"month":2,"day":10},"corrections":{"osNsYear":true}}}}' >"$WORK/convert.json"
if grep -q '"isError":true' "$WORK/convert.json"; then fail "convert_calendar: $(head -c 400 "$WORK/convert.json")"; fi
# The answer is JSON inside a JSON string, so its quotes arrive escaped.
grep -qF '\"ok\":true' "$WORK/convert.json" || fail "convert_calendar did not answer ok: $(head -c 400 "$WORK/convert.json")"
pass "convert_calendar answers through the edge"
rcompose exec -T web python -c "import urllib.request; print(urllib.request.urlopen('http://tools:8787/healthz').read().decode())" >"$WORK/tools.json"
grep -q '"ok":true' "$WORK/tools.json" || fail "tools /healthz: $(cat "$WORK/tools.json")"
pass "tools /healthz is ok under the DML role"

say "9. the edge refuses a large body"
head -c 2000000 /dev/urandom >"$WORK/too-big.bin"
got=$(curl -s -o "$WORK/413.txt" -w '%{http_code}' --max-time 60 -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data-binary "@$WORK/too-big.bin" "$BASE/mcp" || true)
[ "$got" = 413 ] || fail "a 2 MB body to /mcp answered $got"
grep -qi 'too large' "$WORK/413.txt" || fail "the 413 body is not nginx's: $(head -c 200 "$WORK/413.txt")"
pass "a 2 MB body stopped at the edge with nginx's 413"

say "10. no sign-in code reaches a log"
got=$(code_of "$BASE/callback?code=SECRETCODE&state=SECRETSTATE")
[ "$got" = 400 ] || fail "/callback answered $got, want 400"
sleep 1
host_make malachi-logs SERVICE=edge TAIL=500 >"$WORK/edge.log" 2>&1
host_make malachi-logs SERVICE=web TAIL=500 >"$WORK/web.log" 2>&1
grep -q '"path":"/callback","status":400' "$WORK/edge.log" || fail "the edge log has no /callback line, so the read proves nothing"
if grep -q 'SECRET' "$WORK/edge.log" "$WORK/web.log"; then fail "a secret reached a log"; fi
pass "edge log shows /callback 400, and neither log holds the code or state"

say "11. backup and restore check"
must_refuse "KEEP=x is refused" "must be a whole number" malachi-backup KEEP=x
must_pass "malachi-backup" malachi-backup
must_pass "malachi-restore-check" malachi-restore-check
GOOD=$(basename "$(find "$DATA/backups" -mindepth 1 -maxdepth 1 -type d | sort | tail -n 1)")
[ "$(rcompose exec -T postgres psql -U postgres -d postgres -Atc "SELECT count(*) FROM pg_database WHERE datname LIKE 'restore_check_%'")" = 0 ] || fail "a scratch database was left behind"
pass "the scratch database is gone"

cp -R "$DATA/backups/$GOOD" "$DATA/backups/planted-short"
dump=$DATA/backups/planted-short/postgres.dump
head -c "$(($(wc -c <"$dump") / 2))" "$dump" >"$dump.short"
mv "$dump.short" "$dump"
must_refuse "restore check with a truncated dump" "does not restore" malachi-restore-check BACKUP=planted-short
rm -rf "$DATA/backups/planted-short"
[ "$(rcompose exec -T postgres psql -U postgres -d postgres -Atc "SELECT count(*) FROM pg_database WHERE datname LIKE 'restore_check_%'")" = 0 ] || fail "a failed check left its scratch database"
pass "failed checks left no scratch database"

sleep 1
must_pass "a second backup" malachi-backup
sleep 1
must_refuse "KEEP=2 with no CONFIRM" "pass CONFIRM=yes" malachi-backup KEEP=2
must_pass "a third backup with KEEP=2" malachi-backup KEEP=2 CONFIRM=yes
got=$(find "$DATA/backups" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')
[ "$got" = 2 ] || fail "KEEP=2 left $got backups"
GOOD=$(basename "$(find "$DATA/backups" -mindepth 1 -maxdepth 1 -type d | sort | tail -n 1)")
pass "KEEP=2 left 2 backups"

say "12. deploy a commit that leaves nginx.conf alone"
EDGE_START=$(started_at edge)
WEB_ID=$(container_id web)
TOOLS_ID=$(container_id tools)
USER_ROWS=$(rcompose exec -T postgres psql -U postgres -d genealogy -Atc "SELECT count(*) FROM users")
git -C "$WORK/dev" -c user.name=rehearsal -c user.email=rehearsal@example.test commit -q --allow-empty -m "rehearsal: a new commit"
git -C "$WORK/dev" push -q origin HEAD:refs/heads/rehearsal-deploy
REF=$(git -C "$WORK/dev" rev-parse HEAD)
# Refused for want of an anchor before anything leaves this machine, and logged all the same.
mcp '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"record_search","arguments":{}}}' >"$WORK/search.json"
grep -q 'needs at least one anchor' "$WORK/search.json" || fail "record_search with no arguments: $(head -c 400 "$WORK/search.json")"
sleep 1
docker logs "$TOOLS_ID" >"$WORK/old-tools.log" 2>&1
grep -q 'ev=tool_call .*tool=record_search ' "$WORK/old-tools.log" || fail "tools logged no record_search, so the count proves nothing"
must_pass "malachi-deploy REF=" malachi-deploy "REF=$REF"
[ "$(container_id web)" != "$WEB_ID" ] || fail "web was not recreated"
[ "$(container_id tools)" != "$TOOLS_ID" ] || fail "tools was not recreated"
pass "web and tools recreated"
if docker inspect "$TOOLS_ID" >/dev/null 2>&1; then fail "the replaced tools container is still here"; fi
must_pass "malachi-tree-usage DAYS=2" malachi-tree-usage DAYS=2
grep -Eq '^total +1 ' "$WORK/last.log" || {
  cat "$WORK/last.log"
  fail "the research session before the deploy is not counted after it"
}
pass "a research session logged by the replaced container is still counted"
[ "$(started_at edge)" = "$EDGE_START" ] || fail "the edge restarted"
pass "the edge did not restart"
[ "$(docker inspect -f '{{index .Config.Labels "genealogy.git-sha"}}' "$(container_id web)")" = "$REF" ] || fail "web's sha label is not the new commit"
[ "$(shasum "$ENV_FILE")" = "$ENV_SUM" ] || fail "the env file changed"
[ "$(rcompose exec -T postgres psql -U postgres -d genealogy -Atc "SELECT count(*) FROM users")" = "$USER_ROWS" ] || fail "users changed"
mcp '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | grep -q '"record_search"' || fail "the connector token stopped working"
pass "secrets, accounts and the connector token survived the redeploy"
must_refuse "malachi-deploy with no REF" "REF=<sha> is required" malachi-deploy
must_refuse "malachi-deploy with a branch name" "REF must be a sha" malachi-deploy REF=main
printf 'dirt\n' >"$WORK/host/dirt.txt"
must_refuse "malachi-deploy on a dirty tree" "the tree is not clean" malachi-deploy "REF=$REF"
rm "$WORK/host/dirt.txt"

say "13. deploy a commit that changes nginx.conf and web's image"
EDGE_ID=$(container_id edge)
WEB_IMAGE=$(docker inspect -f '{{.Image}}' "$(container_id web)")
mkdir "$WORK/other"
printf 'rehearsal\n' >"$WORK/other/marker"
printf 'FROM scratch\nCOPY marker /marker\n' >"$WORK/other/Dockerfile"
OTHER_IMAGE=$(docker build -q --label com.docker.compose.project="$STACK-other" "$WORK/other")
sed -i.bak 's/^        listen 8006;$/        listen 8006; add_header X-Rehearsal deployed always;/' "$WORK/dev/$MALACHI_DIR/nginx.conf"
rm "$WORK/dev/$MALACHI_DIR/nginx.conf.bak"
grep -q 'X-Rehearsal' "$WORK/dev/$MALACHI_DIR/nginx.conf" || fail "the planted line did not land"
printf '\n# rehearsal\n' >>"$WORK/dev/apps/server/proto/web/auth.py"
git -C "$WORK/dev" -c user.name=rehearsal -c user.email=rehearsal@example.test commit -q -am "rehearsal: change the edge"
git -C "$WORK/dev" push -q origin HEAD:refs/heads/rehearsal-deploy
REF=$(git -C "$WORK/dev" rev-parse HEAD)
must_pass "malachi-deploy REF=" malachi-deploy "REF=$REF"
[ "$(container_id edge)" != "$EDGE_ID" ] || fail "the edge was not recreated"
curl -s -D - -o /dev/null --max-time 10 "$BASE/livez" | grep -qi 'x-rehearsal: deployed' || fail "the edge does not serve the new file"
pass "the edge recreated and serves the new file"
[ "$(docker inspect -f '{{.Image}}' "$(container_id web)")" != "$WEB_IMAGE" ] || fail "web's image was not rebuilt"
if docker image inspect "$WEB_IMAGE" >/dev/null 2>&1; then fail "the superseded web image is still here"; fi
pass "the deploy removed the superseded web image"
docker image inspect "$OTHER_IMAGE" >/dev/null 2>&1 || fail "the deploy removed another project's image"
docker rmi "$OTHER_IMAGE" >/dev/null
OTHER_IMAGE=''
pass "another project's untagged image survived the deploy"

say "14. down and up keep the data"
must_pass "malachi-down" malachi-down
[ -z "$(docker ps -q --filter label=com.docker.compose.project="$STACK")" ] || fail "containers survive malachi-down"
must_pass "malachi-up" malachi-up
must_pass "malachi-check" malachi-check
signed_in | grep -q "$SEED_EMAIL" || fail "the account is gone"
mcp '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | grep -q '"record_search"' || fail "the connector token stopped working"
pass "the account and the connector token are still there"
must_refuse "malachi-restore over live data" "A restore goes into an empty stack" malachi-restore CONFIRM=yes "BACKUP=$GOOD"
must_refuse "malachi-restore without CONFIRM" "pass CONFIRM=yes" malachi-restore "BACKUP=$GOOD"

say "15. wipe, restore, and read it back"
must_refuse "malachi-wipe without CONFIRM" "pass CONFIRM=yes" malachi-wipe
[ -d "$DATA/postgres" ] || fail "the refused wipe removed data"
must_pass "malachi-wipe CONFIRM=yes" malachi-wipe CONFIRM=yes
[ ! -e "$DATA/postgres" ] || fail "the data survived the wipe"
[ -d "$DATA/backups/$GOOD" ] || fail "the wipe took the backups"
[ -n "$(find "$DATA/logs/tools" -name '*.log')" ] || fail "the wipe took the saved logs"
[ "$(shasum "$ENV_FILE")" = "$ENV_SUM" ] || fail "the wipe changed the env file"
pass "postgres/ is gone; backups, saved logs and the env file stayed"
must_pass "malachi-restore" malachi-restore CONFIRM=yes "BACKUP=$GOOD"
must_pass "malachi-up" malachi-up
must_pass "malachi-check" malachi-check
signed_in | grep -q "$SEED_EMAIL" || fail "the account did not come back"
pass "the account came back"
mcp '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | grep -q '"record_search"' || fail "the connector token did not come back"
pass "the connector token decrypts its grant after the restore"

say "16. the reach probe reports a real status"
must_refuse "REACH=1 against a path nothing serves" "wiki from inside tools: 404" malachi-check REACH=1

say "17. proto"
PROTO_AFTER=$(proto_state)
if [ "$PROTO_AFTER" = "$PROTO_BEFORE" ]; then
  pass "proto containers unchanged"
else
  note "proto containers differ from the start; another job shares them"
  printf '%s\n' "$PROTO_BEFORE" >"$WORK/proto.before"
  printf '%s\n' "$PROTO_AFTER" >"$WORK/proto.after"
  diff "$WORK/proto.before" "$WORK/proto.after" || true
fi
