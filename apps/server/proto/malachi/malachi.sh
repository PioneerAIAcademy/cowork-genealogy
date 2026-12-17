#!/usr/bin/env bash
#
# Operator commands for the malachi stack. The root Makefile's malachi-* targets call this;
# README.md gives the order. Needs bash, curl, git and docker, nothing from the repo's
# toolchains, so it runs from a plain clone. Inputs arrive as environment: Make hands its
# command-line variables down (EDGE=off, BASE_URL=, SERVICE=, EMAIL=, CONFIRM=yes, ...).
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../../../.." && pwd)
TEMPLATE=$HERE/env.template
ENV_FILE=${MALACHI_ENV:-$HOME/.config/genealogy-beta/env}
STACK=${MALACHI_PROJECT:-genealogy-beta}
MARKER=.genealogy-beta
SECRET_KEYS="POSTGRES_PASSWORD DML_PASSWORD SESSION_SECRET FS_TOKEN_ENC_KEY"
REQUIRED_KEYS="PUBLIC_URL DATA_DIR $SECRET_KEYS"
# web/auth.py's DEV_SESSION_SECRET and grants.py's DEV_FS_TOKEN_ENC_KEY.
DEV_VALUES="dev-insecure-secret-change-me dev-insecure-fs-token-key-change-me"
DEFAULT_WIKI_URL=https://malachi.taild68f1b.ts.net/wiki
DEFAULT_POP_STATS_URL=https://malachi.taild68f1b.ts.net/pop-stats
DEFAULT_KEEP=14
# The service whose log is copied under DATA_DIR/logs: a deploy replaces its container.
LOGGED_SERVICES="tools"
LOG_KEEP_DAYS=14

FAILED=0

die() {
  printf 'malachi: %s\n' "$*" >&2
  exit 1
}

ok() { printf '  ok    %s\n' "$*"; }
skip() { printf '  skip  %s\n' "$*"; }
bad() {
  printf '  FAIL  %s\n' "$*"
  FAILED=1
}

# A whole number, or die: a typo must not read as zero and pass a floor.
whole_number() { # name value
  case $2 in
    '' | *[!0-9]*) die "$1 must be a whole number, got '$2'" ;;
  esac
  printf '%s' "$2"
}

# A hung daemon must not hold up a deploy. timeout is coreutils, which a Mac may lack: there
# the command runs unbounded.
bounded() { # seconds command...
  local seconds=$1
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$seconds" "$@"
  else
    "$@"
  fi
}

# ── the env file ─────────────────────────────────────────────────────────────

env_get() { # key [file]
  sed -n "s/^$1=//p" "${2:-$ENV_FILE}" | tail -n 1
}

env_keys() { # file
  sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' "$1"
}

file_mode() {
  stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"
}

random_secret() {
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
}

is_secret() {
  case " $SECRET_KEYS " in
    *" $1 "*) return 0 ;;
  esac
  return 1
}

# What a key gets the one time it is written: a secret is generated, and the two settings
# a first bring-up names come from the environment.
new_value() { # key template_value
  if is_secret "$1"; then
    random_secret
    return
  fi
  case $1 in
    PUBLIC_URL | DATA_DIR) printf '%s' "${!1:-$2}" ;;
    *) printf '%s' "$2" ;;
  esac
}

create_env() {
  local data_dir=${DATA_DIR:-$(env_get DATA_DIR "$TEMPLATE")}
  [ ! -e "$data_dir/$MARKER" ] ||
    die "$data_dir already holds a stack but $ENV_FILE is missing. Restore that file: new secrets lock out the data."
  mkdir -p "$(dirname "$ENV_FILE")"
  local tmp line key
  tmp=$(mktemp "$ENV_FILE.XXXXXX")
  chmod 600 "$tmp"
  while IFS= read -r line; do
    case $line in
      [A-Z]*=*)
        key=${line%%=*}
        printf '%s=%s\n' "$key" "$(new_value "$key" "${line#*=}")" >>"$tmp"
        ;;
      *) printf '%s\n' "$line" >>"$tmp" ;;
    esac
  done <"$TEMPLATE"
  mv "$tmp" "$ENV_FILE"
  printf 'malachi: wrote %s\n' "$ENV_FILE"
}

# A secret missing from a stack that has data was deleted, not newly invented: a generated one
# would lock the data out. Add a new secret by hand on a live stack.
append_new_keys() {
  local key data_dir
  data_dir=$(env_get DATA_DIR)
  for key in $(env_keys "$TEMPLATE"); do
    if ! grep -q "^$key=" "$ENV_FILE"; then
      if is_secret "$key" && [ -e "$data_dir/$MARKER" ]; then
        die "$key is missing from $ENV_FILE and $data_dir holds a stack. Put it back; a new one would lock out the data."
      fi
      [ -z "$(tail -c 1 "$ENV_FILE")" ] || printf '\n' >>"$ENV_FILE"
      printf '%s=%s\n' "$key" "$(new_value "$key" "$(env_get "$key" "$TEMPLATE")")" >>"$ENV_FILE"
      printf 'malachi: added %s to %s\n' "$key" "$ENV_FILE"
    fi
  done
}

check_env_mode() {
  [ "$(file_mode "$ENV_FILE")" = 600 ] || die "$ENV_FILE must be mode 600: chmod 600 it"
}

check_env_values() {
  local key value dev
  for key in $REQUIRED_KEYS; do
    value=$(env_get "$key")
    [ -n "$value" ] || die "$key is blank in $ENV_FILE. Put the value back; a new secret would lock out the data."
    for dev in $DEV_VALUES; do
      [ "$value" != "$dev" ] || die "$key in $ENV_FILE is a development default"
    done
  done
}

cmd_env_init() {
  if [ -e "$ENV_FILE" ]; then
    check_env_mode
    append_new_keys
  else
    create_env
  fi
  check_env_values
}

# Shell variables beat --env-file, so a stray exported FS_TOKEN_ENC_KEY would replace the
# real key without a word. Everything the env file names, and EDGE_PORT, comes from the file.
load_env() {
  [ -f "$ENV_FILE" ] || die "no env file at $ENV_FILE: run make malachi-up"
  check_env_mode
  check_env_values
  DATA=$(env_get DATA_DIR)
  case $DATA in
    /*) ;;
    *) die "DATA_DIR must be an absolute path, got '$DATA'" ;;
  esac
  EDGE_PORT_VALUE=$(env_get EDGE_PORT)
  EDGE_PORT_VALUE=${EDGE_PORT_VALUE:-8006}
  PUBLIC_URL_VALUE=$(env_get PUBLIC_URL)
  # It is also both tiers' OAUTH_ISSUER, which the web tier requires to equal its own
  # PUBLIC_URL without a trailing slash; refused here, before a running stack is replaced.
  case $PUBLIC_URL_VALUE in
    */) die "PUBLIC_URL in $ENV_FILE must not end in '/'" ;;
  esac
  local key
  for key in $(env_keys "$ENV_FILE") EDGE_PORT; do
    unset "$key"
  done
  GIT_SHA=$(git -C "$ROOT" rev-parse HEAD)
  # The tool server's build id says so when it was built from uncommitted changes.
  GIT_DIRTY=false
  [ -z "$(git -C "$ROOT" status --porcelain)" ] || GIT_DIRTY=true
  EDGE_CONF_SHA=$(git -C "$ROOT" hash-object "$HERE/nginx.conf")
  export GIT_SHA GIT_DIRTY EDGE_CONF_SHA
}

compose() {
  docker compose -p "$STACK" --env-file "$ENV_FILE" -f "$HERE/compose.yml" "$@"
}

psql_exec() { # database sql
  compose exec -T postgres psql -U postgres -d "$1" -v ON_ERROR_STOP=1 -Atc "$2"
}

# ── up, down, logs ───────────────────────────────────────────────────────────

check_memory() {
  local floor available
  floor=$(whole_number MIN_FREE_MEM_GB "${MIN_FREE_MEM_GB:-4}")
  if [ ! -r /proc/meminfo ]; then
    skip "free memory: no /proc/meminfo here"
    return
  fi
  available=$(($(sed -n 's/^MemAvailable: *\([0-9]*\) kB/\1/p' /proc/meminfo) / 1048576))
  [ "$available" -ge "$floor" ] ||
    die "$available GB of memory free, under the ${floor} GB floor: a build here can get wiki-query-api killed. MIN_FREE_MEM_GB= overrides."
}

check_disk() { # path floor_gb what
  local available
  available=$(($(df -Pk "$1" | awk 'NR == 2 { print $4 }') / 1048576))
  if [ "$available" -ge "$2" ]; then
    ok "$3: $available GB free"
  else
    bad "$3: $available GB free, want at least $2 GB"
  fi
}

prepare_data_dir() {
  if [ ! -d "$DATA" ]; then
    (umask 077 && mkdir -p "$DATA")
    : >"$DATA/$MARKER"
  elif [ ! -e "$DATA/$MARKER" ]; then
    [ -z "$(ls -A "$DATA")" ] || die "$DATA is not empty and holds no $MARKER: not this stack's. Refusing to use it."
    : >"$DATA/$MARKER"
  fi
  (umask 077 && mkdir -p "$DATA/postgres" "$DATA/backups" "$DATA/logs")
}

# ── logs that outlive a container ────────────────────────────────────────────

# Each line as docker gives it, timestamp first, appended to <dir>/<its UTC date>.log. Prints
# the last timestamp written, which the next save passes to --since: that re-reads the line at
# exactly that time, so a line may be saved twice and none is skipped.
append_by_day() { # dir
  awk -v dir="$1" -v today="$(date -u +%Y-%m-%d)" '
    {
      day = substr($1, 1, 10)
      if (day ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/) last = $1
      else day = today
      print >> (dir "/" day ".log")
    }
    END { print last }'
}

save_service_logs() { # service
  local dir=$DATA/logs/$1 id since last
  # Bounded, unlike the compose wrapper: nothing here may hold up the deploy that called it.
  id=$(bounded 60 docker compose -p "$STACK" --env-file "$ENV_FILE" -f "$HERE/compose.yml" ps -a -q "$1") || return 1
  id=${id%%$'\n'*}
  [ -n "$id" ] || return 0
  mkdir -p "$dir" || return 1
  since=$(cat "$dir/.since" 2>/dev/null || true)
  last=$(bounded 60 docker logs --timestamps ${since:+--since "$since"} "$id" 2>&1 | append_by_day "$dir") ||
    return 1
  [ -n "$last" ] || return 0
  printf '%s\n' "$last" >"$dir/.since.tmp" && mv "$dir/.since.tmp" "$dir/.since"
}

# Never fails its caller: a deploy must not stop because a log could not be copied. Writes only
# under a DATA_DIR that holds this stack's marker, so it never makes a folder up refuses.
save_logs() {
  [ -e "$DATA/$MARKER" ] || return 0
  local service
  for service in $LOGGED_SERVICES; do
    (umask 077 && save_service_logs "$service") ||
      printf 'malachi: could not save the %s log under %s/logs\n' "$service" "$DATA" >&2
  done
  # find drops the fraction of a day, so +13 is 14 full days or more since the last write.
  find "$DATA/logs" -type f -name '*.log' -mtime +"$((LOG_KEEP_DAYS - 1))" -exec rm -f {} + 2>/dev/null || true
}

edge_setting() {
  case ${EDGE:-} in
    '' | on) printf on ;;
    off) printf off ;;
    *) die "EDGE must be on or off, got '$EDGE'" ;;
  esac
}

cmd_up() {
  local edge
  edge=$(edge_setting)
  cmd_env_init
  load_env
  check_memory
  check_docker_root
  [ "$FAILED" = 0 ] || die "refusing to build under the floor. make malachi-prune frees space; MIN_DOCKER_FREE_GB= overrides."
  prepare_data_dir
  # The old container, and its log with it, goes in the next command. Calls made while that
  # builds are not saved.
  save_logs
  # --remove-orphans stops a service compose.yml no longer names, which would otherwise keep running.
  compose up -d --build --remove-orphans web tools
  # --wait fails the moment a one-shot exits, so it names the long-running services only.
  compose up -d --wait postgres web tools
  if [ "$edge" = off ]; then
    compose stop edge
    printf 'malachi: edge stopped; nothing of this stack holds port %s\n' "$EDGE_PORT_VALUE"
  else
    compose up -d --wait edge
  fi
  # The stack is up by now, and the daemon refuses a second prune while anyone else runs one.
  prune_images || printf 'malachi: could not remove the replaced images; make malachi-prune later\n' >&2
}

# What a rebuild left behind, this stack's alone: the daemon is shared.
prune_images() {
  docker image prune -f --filter "label=com.docker.compose.project=$STACK"
}

# Build cache carries no project label, so this reaches everyone's on the host. It stays a
# target of its own, never part of a deploy.
cmd_prune() {
  prune_images
  docker builder prune -f --filter until=168h
}

cmd_logs() {
  load_env
  local tail follow=()
  tail=$(whole_number TAIL "${TAIL:-200}")
  [ -z "${FOLLOW:-}" ] || follow=(--follow)
  compose logs --tail "$tail" ${follow[@]+"${follow[@]}"} ${SERVICE:+"$SERVICE"}
}

cmd_down() {
  load_env
  # Stopped first, so the copy holds its last lines.
  compose stop tools
  save_logs
  compose down --remove-orphans
  printf 'malachi: stack stopped; data kept in %s\n' "$DATA"
}

cmd_wipe() {
  [ "${CONFIRM:-}" = yes ] || die "this deletes every account: pass CONFIRM=yes"
  load_env
  [ -e "$DATA/$MARKER" ] || die "$DATA holds no $MARKER: not this stack's. Refusing to delete from it."
  compose down --remove-orphans
  # Root and uid 70 own these on Linux, so the delete runs as root in a container.
  compose run --rm --no-deps -T --entrypoint rm -v "$DATA:/wipe" postgres -rf /wipe/postgres
  compose down --remove-orphans
  printf 'malachi: removed %s/postgres; kept %s/backups, %s/logs and %s\n' "$DATA" "$DATA" "$DATA" "$ENV_FILE"
}

# ── who saves to the AI Research tree ────────────────────────────────────────

cmd_tree_usage() {
  local days
  days=$(whole_number DAYS "${DAYS:-7}")
  { [ "$days" -ge 1 ] && [ "$days" -le "$LOG_KEEP_DAYS" ]; } 2>/dev/null ||
    die "DAYS must be from 1 to $LOG_KEEP_DAYS, got '$days': older logs are deleted"
  load_env
  save_logs
  set -- "$DATA"/logs/tools/*.log
  if [ ! -e "$1" ]; then
    printf 'malachi: no tool server log is saved under %s/logs/tools yet\n' "$DATA"
    return
  fi
  # awk 1, not cat: a file with no final newline would swallow the next one's first line.
  awk 1 "$@" | compose run --rm --no-deps -T \
    -v "$HERE/tree_usage.py:/opt/malachi/tree_usage.py:ro" \
    web python /opt/malachi/tree_usage.py --days "$days"
}

# ── checks ───────────────────────────────────────────────────────────────────

http_code() {
  curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@" || true
}

expect_code() { # label want url [curl args]
  local label=$1 want=$2 url=$3 got
  shift 3
  got=$(http_code ${1+"$@"} "$url")
  if [ "$got" = "$want" ]; then
    ok "$label: $got"
  else
    bad "$label: got $got, want $want ($url)"
  fi
}

check_http() { # base url
  local base=${1%/} out code headers named issuer
  printf 'checking %s\n' "$base"
  expect_code "/livez" 200 "$base/livez"

  out=$(curl -s -w '\n%{http_code}' --max-time 15 "$base/.well-known/oauth-protected-resource/mcp" || true)
  code=${out##*$'\n'}
  if [ "$code" = 200 ] && printf '%s' "$out" | grep -Eq '"resource" *: *"[^"]*/mcp"'; then
    ok "metadata names /mcp"
  else
    bad "metadata: got $code and no resource ending /mcp"
  fi
  # The web tier's half of sign-in: without it Claude's discovery ends in a 404. Its issuer
  # must be the one the tool server just named, byte for byte (never this base URL, which
  # is the loopback port when the check runs on the host).
  named=$(printf '%s' "$out" | sed -n 's/.*"authorization_servers" *: *\[ *"\([^"]*\)".*/\1/p' | head -n 1)
  out=$(curl -s -w '\n%{http_code}' --max-time 15 "$base/.well-known/oauth-authorization-server" || true)
  code=${out##*$'\n'}
  issuer=$(printf '%s' "$out" | sed -n 's/.*"issuer" *: *"\([^"]*\)".*/\1/p' | head -n 1)
  if [ "$code" = 200 ] && [ -n "$issuer" ] && [ "$issuer" = "$named" ]; then
    ok "authorization server: issuer matches the tool server's"
  else
    bad "authorization server: got $code with issuer '$issuer'; the tool server names '$named'"
  fi

  headers=$(curl -s -D - -o /dev/null --max-time 15 -X POST -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' "$base/mcp" || true)
  if printf '%s' "$headers" | head -n 1 | grep -q ' 401' &&
    printf '%s' "$headers" | grep -Eiq '^www-authenticate: *Bearer resource_metadata='; then
    ok "unauthenticated POST /mcp: 401 with WWW-Authenticate"
  else
    bad "unauthenticated POST /mcp: want 401 with WWW-Authenticate naming the metadata; got: $(printf '%s' "$headers" | head -n 1)"
  fi

  expect_code "/healthz" 404 "$base/healthz"
  expect_code "/api/health" 404 "$base/api/health"
  expect_code "/index.html (no SPA)" 404 "$base/index.html"
  expect_code "/api/sessions" 404 "$base/api/sessions"

  out=$(curl -s --max-time 15 "$base/auth/config" || true)
  if printf '%s' "$out" | grep -Eq '"familysearch" *: *true' && printf '%s' "$out" | grep -Eq '"devLogin" *: *false'; then
    ok "/auth/config: familysearch on, dev-login off"
  else
    bad "/auth/config: want familysearch true and devLogin false, got: $out"
  fi
}

container_state() { # service; prints nothing with no container
  local id
  id=$(compose ps -a -q "$1")
  [ -z "$id" ] || docker inspect -f '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id"
}

check_service() { # service
  local id state sha
  state=$(container_state "$1")
  if [ "$state" = running/healthy ]; then
    ok "$1 healthy"
  else
    bad "$1: ${state:-no container}"
    return
  fi
  id=$(compose ps -q "$1")
  sha=$(docker inspect -f '{{index .Config.Labels "genealogy.git-sha"}}' "$id")
  if [ "$sha" = "$GIT_SHA" ]; then
    ok "$1 deployed sha $sha"
  else
    bad "$1 runs $sha; this clone is $GIT_SHA"
  fi
}

check_reach() { # label url
  local got
  got=$(compose exec -T tools node -e \
    "fetch(process.argv[1]).then((r)=>console.log(r.status),(e)=>console.log('000 '+((e.cause&&e.cause.code)||e.message)))" \
    "$2" || true)
  if [ "$got" = 200 ]; then
    ok "$1 from inside tools: $got"
  else
    bad "$1 from inside tools: $got ($2)"
  fi
}

check_public() {
  local edge=$1
  bash "$ROOT/scripts/tailscale-services.sh" check || FAILED=1
  if [ "$edge" = off ]; then
    expect_code "public slot empty" 502 "$PUBLIC_URL_VALUE/livez"
  else
    check_http "$PUBLIC_URL_VALUE"
  fi
}

check_docker_root() {
  local root floor
  floor=$(whole_number MIN_DOCKER_FREE_GB "${MIN_DOCKER_FREE_GB:-10}")
  root=$(docker info --format '{{.DockerRootDir}}')
  if [ -d "$root" ]; then
    check_disk "$root" "$floor" "docker root"
  else
    skip "docker root $root is not on this host"
  fi
}

cmd_check() {
  local edge state wiki pop floor
  edge=$(edge_setting)
  floor=$(whole_number MIN_FREE_GB "${MIN_FREE_GB:-20}")
  load_env
  check_service web
  check_service tools

  state=$(container_state edge)
  if [ "$edge" = off ]; then
    if [ "${state%%/*}" = running ]; then
      bad "edge is running with EDGE=off"
    else
      ok "edge stopped (EDGE=off)"
    fi
  elif [ "${state%%/*}" != running ]; then
    bad "edge is not running (${state:-no container}): the public slot is closed. EDGE=off if that is meant."
  fi
  if [ -n "${BASE_URL:-}" ]; then
    check_http "$BASE_URL"
  elif [ "$edge" = off ]; then
    skip "HTTP checks: EDGE=off and no BASE_URL"
  elif [ "${state%%/*}" = running ]; then
    check_http "http://127.0.0.1:$EDGE_PORT_VALUE"
  fi

  check_disk "$DATA" "$floor" "DATA_DIR"
  check_docker_root

  if [ -n "${REACH:-}" ]; then
    wiki=$(env_get WIKI_API_URL)
    pop=$(env_get POP_STATS_URL)
    check_reach wiki "${wiki:-$DEFAULT_WIKI_URL}/openapi.json"
    check_reach pop-stats "${pop:-$DEFAULT_POP_STATS_URL}/openapi.json"
  fi
  [ -z "${PUBLIC:-}" ] || check_public "$edge"
  check_signed_in
  [ "$FAILED" = 0 ] || die "check failed"
  printf 'malachi: check passed\n'
}

# Everything above stops at the door. This calls tools through it as CHECK_EMAIL's user,
# on the stack's own network, so a build that answers and refuses correctly but fails a
# signed-in call does not pass (signed_in_check.py).
check_signed_in() {
  local email
  email=$(env_get CHECK_EMAIL)
  if [ -z "$email" ]; then
    skip "signed-in tool calls: CHECK_EMAIL is blank in $ENV_FILE"
    return
  fi
  compose run --rm --no-deps -T -e PYTHONPATH=/app \
    -v "$HERE/signed_in_check.py:/opt/malachi/signed_in_check.py:ro" \
    web python /opt/malachi/signed_in_check.py --email "$email" --url http://tools:8787/mcp \
    --sha "$GIT_SHA" </dev/null ||
    bad "signed-in tool calls: not all passed, see the lines above"
}

cmd_check_http() {
  [ -n "${1:-}" ] || die "usage: malachi.sh check-http <base url>"
  check_http "$1"
  [ "$FAILED" = 0 ] || die "check failed"
}

cmd_check_signed_in() {
  load_env
  check_signed_in
  [ "$FAILED" = 0 ] || die "check failed"
}

cmd_check_public() {
  local edge
  edge=$(edge_setting)
  load_env
  check_public "$edge"
  [ "$FAILED" = 0 ] || die "check failed"
}

# ── backups ──────────────────────────────────────────────────────────────────

# The newest finished backup, or BACKUP= by name. An unfinished one ends in .partial.
backup_dir() {
  local name=${BACKUP:-} newest='' dir
  if [ -n "$name" ]; then
    case $name in
      */* | .* | *.partial) die "BACKUP must be a folder name under $DATA/backups, got '$name'" ;;
    esac
    [ -f "$DATA/backups/$name/manifest.txt" ] || die "no finished backup at $DATA/backups/$name"
    printf '%s' "$DATA/backups/$name"
    return
  fi
  for dir in "$DATA"/backups/*/; do
    [ -f "$dir/manifest.txt" ] && newest=${dir%/}
  done
  [ -n "$newest" ] || die "no finished backup under $DATA/backups"
  printf '%s' "$newest"
}

prune_backups() { # keep
  local dirs=() dir count=0
  for dir in "$DATA"/backups/*/; do
    [ -f "$dir/manifest.txt" ] && dirs+=("${dir%/}")
  done
  local extra=$((${#dirs[@]} - $1))
  for dir in ${dirs[@]+"${dirs[@]}"}; do
    [ "$count" -lt "$extra" ] || break
    rm -rf "$dir"
    printf 'malachi: pruned %s\n' "$dir"
    count=$((count + 1))
  done
}

cmd_backup() {
  local keep floor stamp final partial ledger
  keep=$(whole_number KEEP "${KEEP:-$DEFAULT_KEEP}")
  [ "$keep" -ge 1 ] || die "KEEP must be at least 1"
  # Pruning follows the new backup at once, before any restore check can vouch for it.
  [ "$keep" -ge "$DEFAULT_KEEP" ] || [ "${CONFIRM:-}" = yes ] ||
    die "KEEP=$keep deletes good backups on the strength of this one: pass CONFIRM=yes"
  floor=$(whole_number MIN_FREE_GB "${MIN_FREE_GB:-20}")
  load_env
  check_disk "$DATA" "$floor" "DATA_DIR"
  [ "$FAILED" = 0 ] || die "refusing to back up under the floor"

  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  final=$DATA/backups/$stamp
  partial=$final.partial
  (umask 077 && mkdir -p "$partial")
  trap 'rm -rf "$partial"' EXIT

  compose exec -T postgres pg_dump -U postgres -d genealogy -Fc >"$partial/postgres.dump"
  ledger=$(psql_exec genealogy "SELECT count(*) FROM schema_migrations")
  printf 'git_sha=%s\nledger_rows=%s\n' "$GIT_SHA" "$ledger" >"$partial/manifest.txt"
  mv "$partial" "$final"
  trap - EXIT
  prune_backups "$keep"
  printf 'malachi: backup at %s\n' "$final"
}

drop_scratch() {
  psql_exec postgres "DROP DATABASE IF EXISTS \"$SCRATCH_DB\" WITH (FORCE)" >/dev/null
}

cmd_restore_check() {
  load_env
  local dir want got
  dir=$(backup_dir)
  printf 'checking %s\n' "$dir"
  SCRATCH_DB=restore_check_$$
  trap drop_scratch EXIT
  psql_exec postgres "CREATE DATABASE \"$SCRATCH_DB\"" >/dev/null
  compose exec -T postgres pg_restore -U postgres -d "$SCRATCH_DB" --no-owner --no-acl --exit-on-error \
    <"$dir/postgres.dump" || die "the dump does not restore: $dir/postgres.dump"
  want=$(env_get ledger_rows "$dir/manifest.txt")
  got=$(psql_exec "$SCRATCH_DB" "SELECT count(*) FROM schema_migrations")
  if [ "$got" = "$want" ]; then
    ok "ledger: $got rows, as recorded"
  else
    bad "ledger: $got rows restored, the backup recorded $want"
  fi
  [ "$FAILED" = 0 ] || die "restore check failed"
  printf 'malachi: restore check passed\n'
}

cmd_restore() {
  [ "${CONFIRM:-}" = yes ] || die "this loads a backup into the stack: pass CONFIRM=yes"
  load_env
  local dir tables
  dir=$(backup_dir)
  prepare_data_dir
  compose up -d --wait postgres
  tables=$(psql_exec genealogy "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")
  [ "$tables" = 0 ] || die "the database holds $tables tables. A restore goes into an empty stack: make malachi-wipe CONFIRM=yes first."
  compose exec -T postgres pg_restore -U postgres -d genealogy --no-owner --no-acl --exit-on-error \
    <"$dir/postgres.dump"
  printf 'malachi: restored %s. make malachi-up re-grants the role and starts the rest.\n' "$dir"
}

# ── one user ─────────────────────────────────────────────────────────────────

user_admin() { # args...; stdin passes through
  compose run --rm --no-deps -T --user "$(id -u):$(id -g)" -e PYTHONPATH=/app \
    -v "$HERE/user_admin.py:/opt/malachi/user_admin.py:ro" \
    web python /opt/malachi/user_admin.py "$@"
}

cmd_block_user() {
  [ -n "${ACCOUNT:-}" ] || die "ACCOUNT= is required"
  load_env
  user_admin block "--account=$ACCOUNT" </dev/null
}

# The code reaches the container on stdin: printf is a builtin, so no argv carries it, and
# neither does -e, which docker and compose both log.
cmd_delete_user() {
  [ -n "${ACCOUNT:-}" ] || die "ACCOUNT= is required"
  [ -n "${CODE:-}" ] || die "CODE= is required: the deletion code the user quoted"
  local code=$CODE confirm=()
  # No child inherits it: make also copies its command-line variables into MAKEFLAGS.
  unset CODE MAKEFLAGS MAKEOVERRIDES MFLAGS
  [ "${CONFIRM:-}" != yes ] || confirm=(--confirm)
  load_env
  printf '%s' "$code" | user_admin delete "--account=$ACCOUNT" ${confirm[@]+"${confirm[@]}"}
}

case "${1:-}" in
  env-init) cmd_env_init ;;
  up) cmd_up ;;
  check) cmd_check ;;
  check-http) cmd_check_http "${2:-}" ;;
  check-public) cmd_check_public ;;
  check-signed-in) cmd_check_signed_in ;;
  logs) cmd_logs ;;
  backup) cmd_backup ;;
  restore-check) cmd_restore_check ;;
  restore) cmd_restore ;;
  block-user) cmd_block_user ;;
  delete-user) cmd_delete_user ;;
  tree-usage) cmd_tree_usage ;;
  prune) cmd_prune ;;
  down) cmd_down ;;
  wipe) cmd_wipe ;;
  *) die "usage: malachi.sh env-init|up|check|check-http <url>|check-public|check-signed-in|logs|backup|restore-check|restore|block-user|delete-user|tree-usage|prune|down|wipe" ;;
esac
