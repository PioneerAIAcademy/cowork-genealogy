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
SECRET_KEYS="POSTGRES_PASSWORD DML_PASSWORD MINIO_ROOT_PASSWORD SESSION_SECRET FS_TOKEN_ENC_KEY"
REQUIRED_KEYS="PUBLIC_URL DATA_DIR MINIO_ROOT_USER $SECRET_KEYS"
# web/auth.py's DEV_SESSION_SECRET and grants.py's DEV_FS_TOKEN_ENC_KEY.
DEV_VALUES="dev-insecure-secret-change-me dev-insecure-fs-token-key-change-me"
DEFAULT_WIKI_URL=https://malachi.taild68f1b.ts.net/wiki
DEFAULT_POP_STATS_URL=https://malachi.taild68f1b.ts.net/pop-stats
DEFAULT_KEEP=14
# The two services a deploy replaces, so the two whose logs are copied under DATA_DIR/logs.
LOGGED_SERVICES="web tools"
# A full malachi-check with everything hung takes about ten minutes; the timer allows fifteen.
WATCH_CHECK_SECONDS=600
WATCH_UNIT=genealogy-beta-watch
UNIT_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user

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

# A hung daemon must not hang a tick. timeout is coreutils, which a Mac may lack: there the
# command runs unbounded.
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

# What a key gets the one time it is written: a secret is generated, and the three settings
# a first bring-up names come from the environment.
new_value() { # key template_value
  if is_secret "$1"; then
    random_secret
    return
  fi
  case $1 in
    PUBLIC_URL | DATA_DIR | ALLOWED_EMAILS) printf '%s' "${!1:-$2}" ;;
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
  (umask 077 && mkdir -p "$DATA/postgres" "$DATA/minio" "$DATA/backups" "$DATA/exports" "$DATA/logs" \
    "$DATA/monitor")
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
  # Bounded, unlike the compose wrapper: a hung daemon must not hold the tick before its check.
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
  find "$DATA/logs" -type f -name '*.log' -mtime +"$DEFAULT_KEEP" -exec rm -f {} + 2>/dev/null || true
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
  # migrate builds from an entry of its own, and a build of named services skips what they need.
  compose build migrate web tools
  # After the build, which takes minutes, and just before the old containers and their logs go.
  save_logs
  compose up -d web tools
  # --wait fails the moment a one-shot exits, so it names the long-running services only.
  compose up -d --wait postgres minio web tools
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
  # Stopped first, so the copy holds their last lines.
  compose stop web tools
  save_logs
  compose down --remove-orphans
  printf 'malachi: stack stopped; data kept in %s\n' "$DATA"
}

cmd_wipe() {
  [ "${CONFIRM:-}" = yes ] || die "this deletes every project: pass CONFIRM=yes"
  load_env
  [ -e "$DATA/$MARKER" ] || die "$DATA holds no $MARKER: not this stack's. Refusing to delete from it."
  compose stop web tools
  save_logs
  compose down --remove-orphans
  # Root and uid 70 own these on Linux, so the delete runs as root in a container.
  compose run --rm --no-deps -T --entrypoint rm -v "$DATA:/wipe" postgres -rf /wipe/postgres /wipe/minio
  compose down --remove-orphans
  printf 'malachi: removed %s/postgres and %s/minio; kept %s/backups, %s/exports, %s/logs and %s\n' \
    "$DATA" "$DATA" "$DATA" "$DATA" "$DATA" "$ENV_FILE"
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
  expect_code "/api/sessions (chat off)" 404 "$base/api/sessions"

  out=$(curl -s --max-time 15 "$base/auth/config" || true)
  if printf '%s' "$out" | grep -Eq '"familysearch" *: *true' && printf '%s' "$out" | grep -Eq '"devLogin" *: *false' &&
    printf '%s' "$out" | grep -Eq '"openrouter" *: *false'; then
    ok "/auth/config: familysearch on, dev-login and OpenRouter linking off"
  else
    bad "/auth/config: want familysearch true, devLogin false and openrouter false, got: $out"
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

mirror_objects() { # backup dir
  compose run --rm --no-deps -T --user "$(id -u):$(id -g)" -e MC_CONFIG_DIR=/tmp/mc \
    -v "$1:/backup" --entrypoint mc minio-init mirror --quiet beta/projects /backup/objects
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
  (umask 077 && mkdir -p "$partial/objects")
  trap 'rm -rf "$partial"' EXIT

  # The stack stays up, so the dump sits between two mirrors. The first takes the bulk, which
  # a write replacing a blob could otherwise delete during a long copy after the dump. The
  # second is short, and takes whatever rows in the dump were written during the first.
  mirror_objects "$partial"
  compose exec -T postgres pg_dump -U postgres -d genealogy -Fc >"$partial/postgres.dump"
  mirror_objects "$partial"
  ledger=$(psql_exec genealogy "SELECT count(*) FROM schema_migrations")
  printf 'git_sha=%s\nledger_rows=%s\n' "$GIT_SHA" "$ledger" >"$partial/manifest.txt"
  mv "$partial" "$final"
  trap - EXIT
  prune_backups "$keep"
  printf 'malachi: backup at %s\n' "$final"
}

check_blobs() { # database objects_dir
  local key bytes file got listing rows=0 missing=0
  # Into a variable first: a failed read must fail here, not read as zero rows.
  listing=$(compose exec -T postgres psql -U postgres -d "$1" -v ON_ERROR_STOP=1 -At -F $'\t' -c "SELECT s3_key, bytes FROM blobs")
  while IFS=$'\t' read -r key bytes; do
    [ -n "$key" ] || continue
    rows=$((rows + 1))
    file=$2/$key
    if [ ! -f "$file" ]; then
      printf '  FAIL  object missing from the mirror: %s\n' "$key"
      missing=$((missing + 1))
      continue
    fi
    got=$(wc -c <"$file" | tr -d ' ')
    if [ "$got" != "$bytes" ]; then
      printf '  FAIL  object is %s bytes, the row says %s: %s\n' "$got" "$bytes" "$key"
      missing=$((missing + 1))
    fi
  done <<<"$listing"
  [ "$missing" = 0 ] || FAILED=1
  printf '  %s blob rows checked, %s bad\n' "$rows" "$missing"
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
  check_blobs "$SCRATCH_DB" "$dir/objects"
  [ "$FAILED" = 0 ] || die "restore check failed"
  printf 'malachi: restore check passed\n'
}

cmd_restore() {
  [ "${CONFIRM:-}" = yes ] || die "this loads a backup into the stack: pass CONFIRM=yes"
  load_env
  local dir tables
  dir=$(backup_dir)
  prepare_data_dir
  compose up -d --wait postgres minio
  tables=$(psql_exec genealogy "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")
  [ "$tables" = 0 ] || die "the database holds $tables tables. A restore goes into an empty stack: make malachi-wipe CONFIRM=yes first."
  compose run --rm --no-deps -T minio-init
  compose exec -T postgres pg_restore -U postgres -d genealogy --no-owner --no-acl --exit-on-error \
    <"$dir/postgres.dump"
  compose run --rm --no-deps -T -e MC_CONFIG_DIR=/tmp/mc -v "$dir:/backup:ro" --entrypoint mc minio-init \
    mirror --quiet --overwrite /backup/objects beta/projects
  printf 'malachi: restored %s. make malachi-up re-grants the role and starts the rest.\n' "$dir"
}

# ── OpenRouter ───────────────────────────────────────────────────────────────

# printf is a builtin, so the key reaches stdin with no argv in between.
cmd_openrouter() {
  [ -n "${EMAIL:-}" ] || die "EMAIL= is required"
  load_env
  local key
  key=$(env_get OPENROUTER_SEED_KEY)
  [ -n "$key" ] || die "OPENROUTER_SEED_KEY is blank in $ENV_FILE"
  printf '%s' "$key" | compose run --rm --no-deps -T -e PYTHONPATH=/app \
    -v "$HERE/openrouter_seed.py:/opt/malachi/openrouter_seed.py:ro" \
    web python /opt/malachi/openrouter_seed.py --email "$EMAIL"
}

# ── export ───────────────────────────────────────────────────────────────────

cmd_export() {
  local selector
  if [ -n "${EMAIL:-}" ] && [ -z "${PROJECT:-}" ]; then
    selector=(--email "$EMAIL")
  elif [ -n "${PROJECT:-}" ] && [ -z "${EMAIL:-}" ]; then
    selector=(--project "$PROJECT")
  else
    die "name exactly one of EMAIL= and PROJECT="
  fi
  load_env
  (umask 077 && mkdir -p "$DATA/exports")
  compose run --rm --no-deps -T --user "$(id -u):$(id -g)" -e PYTHONPATH=/app \
    -v "$HERE/project_export.py:/opt/malachi/project_export.py:ro" -v "$DATA/exports:/out" \
    web python /opt/malachi/project_export.py "${selector[@]}" --out /out
  printf 'malachi: exported under %s/exports\n' "$DATA"
}

# ── one user ─────────────────────────────────────────────────────────────────

user_admin() { # args...; stdin passes through
  compose run --rm --no-deps -T --user "$(id -u):$(id -g)" -e PYTHONPATH=/app \
    -v "$HERE/user_admin.py:/opt/malachi/user_admin.py:ro" ${REPORT_MOUNT[@]+"${REPORT_MOUNT[@]}"} \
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
  local code=$CODE confirm=() id status=0
  # No child inherits it: make also copies its command-line variables into MAKEFLAGS.
  unset CODE MAKEFLAGS MAKEOVERRIDES MFLAGS
  [ "${CONFIRM:-}" != yes ] || confirm=(--confirm)
  load_env
  # A global, not a local: the EXIT trap runs after this function has returned.
  REPORT_DIR=$(mktemp -d)
  trap 'rm -rf "$REPORT_DIR"' EXIT
  REPORT_MOUNT=(-v "$REPORT_DIR:/report")
  printf '%s' "$code" | user_admin delete "--account=$ACCOUNT" ${confirm[@]+"${confirm[@]}"} --report /report/projects ||
    status=$?
  # 3: the rows are gone and objects may remain. A rerun finds no user, so the exports go now.
  [ "$status" = 0 ] || [ "$status" = 3 ] || exit "$status"
  [ -n "${confirm[*]-}" ] && [ -f "$REPORT_DIR/projects" ] || return 0
  # The container cannot see the host's exports, so they go here.
  while IFS= read -r id; do
    case $id in
      '' | . | .. | */*) die "refusing to remove an export named '$id'" ;;
    esac
    if [ -e "$DATA/exports/$id" ]; then
      rm -rf "${DATA:?}/exports/$id"
      printf 'malachi: removed %s/exports/%s\n' "$DATA" "$id"
    fi
  done <"$REPORT_DIR/projects"
  [ "$status" = 0 ] || die "the rows are deleted, but objects may remain: see the message above"
}

# ── watching ─────────────────────────────────────────────────────────────────

# State is four lines under DATA_DIR/monitor: fails (failing ticks in a row), alerted (the
# failing message went out), pending (a tick started and has not finished) and unsent (the
# failing message went to the outbox, not the mailbox).
state_get() { # key default
  local value
  value=$(sed -n "s/^$1=//p" "$MONITOR/state" 2>/dev/null | tail -n 1)
  printf '%s' "${value:-$2}"
}

write_state() { # fails alerted pending unsent
  printf 'fails=%s\nalerted=%s\npending=%s\nunsent=%s\n' "$@" >"$MONITOR/state.tmp"
  mv "$MONITOR/state.tmp" "$MONITOR/state"
}

# A researcher's address must not reach a mailbox or a file: CHECK_EMAIL's literal value first
# (it may have no dot, a@localhost), then anything shaped like an address, then bearer tokens.
redact() { # text
  local text=$1 email
  email=$(env_get CHECK_EMAIL)
  [ -z "$email" ] || text=${text//"$email"/<email>}
  printf '%s\n' "$text" | sed -E \
    -e 's/[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}/<email>/g' \
    -e 's/(Bearer )[^[:space:]]+/\1<token>/g'
}

alert_body() { # lines...
  printf '%s\n' "$PUBLIC_URL_VALUE" "$(date -u '+%Y-%m-%d %H:%M:%S UTC')" "clone at $GIT_SHA" ""
  printf '%s\n' "$@"
}

# Escapes for curl's config syntax, read from stdin so the value is never an argument.
curl_quote() {
  sed 's/[\\"]/\\&/g'
}

# Sends the message, or writes it to the outbox when the settings are blank or curl fails.
# Returns 1 when it went to the outbox. The password reaches curl on stdin: printf is a
# builtin, so no argv carries it.
send_alert() { # failing|passing body
  local kind=$1 subject url user password to file reason
  case $kind in
    failing) subject='check failing' ;;
    *) subject='check passing again' ;;
  esac
  url=$(env_get ALERT_SMTP_URL)
  user=$(env_get ALERT_SMTP_USER)
  password=$(env_get ALERT_SMTP_PASSWORD)
  to=$(env_get ALERT_TO)
  file=$MONITOR/sending.eml
  {
    printf 'From: %s\nTo: %s\nSubject: [genealogy-beta] %s\n' "$user" "$to" "$subject"
    printf 'Date: %s\n\n' "$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S +0000')"
    redact "$2"
  } >"$file"
  if [ -z "$url" ] || [ -z "$user" ] || [ -z "$password" ] || [ -z "$to" ]; then
    reason='mail settings blank'
  elif printf 'user = "%s:%s"\n' "$(printf '%s' "$user" | curl_quote)" "$(printf '%s' "$password" | curl_quote)" |
    curl -sS --ssl-reqd --crlf --max-time 60 --url "$url" --mail-from "$user" --mail-rcpt "$to" \
      --upload-file "$file" -K -; then
    rm -f "$file"
    printf 'malachi: watch: mailed "%s"\n' "$subject"
    return 0
  else
    reason='curl could not send it'
  fi
  local kept
  kept=$MONITOR/outbox/$(date -u +%Y%m%dT%H%M%SZ)-$$-$kind.eml
  mv "$file" "$kept"
  printf 'malachi: watch: %s; sent nothing, wrote %s\n' "$reason" "$kept" >&2
  return 1
}

# alerted=yes is on disk before curl starts, so a tick killed during the send cannot mail it
# twice. unsent stays yes until the send is known to have worked.
failing_alert() { # body; sets alerted and unsent
  alerted=yes
  unsent=yes
  (umask 077 && write_state "$fails" yes yes yes)
  if send_alert failing "$1"; then unsent=no; fi
}

# One tick. It counts itself failing before it runs anything, so a tick killed part-way (the
# unit's timeout, a reboot) still counts, and the next tick reads pending=yes and applies the
# rule for it. Exits 0 whatever the check said; non-zero only when it could not do its job.
cmd_watch() {
  export GIT_OPTIONAL_LOCKS=0
  load_env
  [ -e "$DATA/$MARKER" ] || die "$DATA holds no $MARKER: there is no stack to watch"
  MONITOR=$DATA/monitor
  (umask 077 && mkdir -p "$MONITOR/outbox")
  local fails pending out status=0
  fails=$(state_get fails 0)
  case $fails in
    '' | *[!0-9]*) fails=0 ;;
  esac
  alerted=$(state_get alerted no)
  unsent=$(state_get unsent no)
  pending=$(state_get pending no)
  if false && [ "$pending" = yes ] && [ "$fails" -ge 2 ] && [ "$alerted" != yes ]; then
    failing_alert "$(alert_body "The last check was stopped before it finished, after $((fails - 1)) failing before it.")"
  fi
  fails=$((fails + 1))
  (umask 077 && write_state "$fails" "$alerted" yes "$unsent")

  save_logs
  out=$(bounded "$WATCH_CHECK_SECONDS" "$BASH" "$HERE/malachi.sh" check 2>&1) || status=$?
  printf '%s\n' "$out"

  if [ "$status" = 0 ]; then
    if [ "$alerted" = yes ]; then
      local note="Passing again after $((fails - 1)) failing checks in a row."
      [ "$unsent" != yes ] ||
        note="$note The failing notice may not have been mailed; look in $MONITOR/outbox."
      send_alert passing "$(alert_body "$note")" || true
    fi
    (umask 077 && write_state 0 no no no)
    printf 'malachi: watch: passing\n'
    return 0
  fi
  if [ "$fails" -ge 1 ] && [ "$alerted" != yes ]; then
    local lines
    lines=$(printf '%s\n' "$out" | grep -E '^  FAIL |^malachi:' | head -n 40 || true)
    [ "$status" != 124 ] || lines="The check did not finish within $WATCH_CHECK_SECONDS seconds.
$lines"
    failing_alert "$(alert_body "Failing $fails checks in a row:" "$lines")"
  fi
  (umask 077 && write_state "$fails" "$alerted" no "$unsent")
  printf 'malachi: watch: check failing (%s in a row)\n' "$fails"
}

# systemd's own syntax: % is expanded everywhere and $ only in ExecStart=, so env skips the $.
unit_quote() { # value [env]
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//%/%%}
  [ "${2:-}" = env ] || s=${s//\$/\$\$}
  printf '"%s"' "$s"
}

linux_only() {
  [ "$(uname -s)" = Linux ] || die "the timer is a systemd user unit, Linux only. Elsewhere run make malachi-watch by hand."
}

# A user unit, so it needs lingering to run with nobody logged in. Turning that on takes root,
# which this never asks for: it prints the line and stops.
cmd_watch_install() {
  linux_only
  local who linger make_bin
  who=${USER:-$(id -un)}
  [ -f "$ENV_FILE" ] || die "no env file at $ENV_FILE: run make malachi-up first"
  linger=$(loginctl show-user "$who" -p Linger 2>/dev/null || true)
  if [ "$linger" != Linger=yes ]; then
    printf 'malachi: %s has no lingering, so the timer would stop at logout. Run this once, then retry:\n' "$who" >&2
    printf '  sudo loginctl enable-linger %s\n' "$who" >&2
    exit 1
  fi
  make_bin=$(command -v make) || die "no make on PATH"
  mkdir -p "$UNIT_DIR"
  cat >"$UNIT_DIR/$WATCH_UNIT.service" <<EOF
[Unit]
Description=genealogy-beta: one malachi-check tick; mails on the second failure in a row

[Service]
Type=oneshot
Environment=$(unit_quote "PATH=$PATH" env)
ExecStart=$(unit_quote "$make_bin") -C $(unit_quote "$ROOT") --no-print-directory malachi-watch PUBLIC=1 $(unit_quote "MALACHI_ENV=$ENV_FILE") $(unit_quote "MALACHI_PROJECT=$STACK")
TimeoutStartSec=15min
EOF
  cat >"$UNIT_DIR/$WATCH_UNIT.timer" <<EOF
[Unit]
Description=genealogy-beta: malachi-check every five minutes

[Timer]
OnBootSec=5min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now "$WATCH_UNIT.timer"
  printf 'malachi: the watch runs every five minutes; journalctl --user -u %s shows each tick\n' "$WATCH_UNIT"
}

cmd_watch_remove() {
  linux_only
  systemctl --user disable --now "$WATCH_UNIT.timer" 2>/dev/null || true
  rm -f "$UNIT_DIR/$WATCH_UNIT.service" "$UNIT_DIR/$WATCH_UNIT.timer"
  systemctl --user daemon-reload
  printf 'malachi: the watch is removed\n'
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
  export) cmd_export ;;
  openrouter) cmd_openrouter ;;
  block-user) cmd_block_user ;;
  delete-user) cmd_delete_user ;;
  prune) cmd_prune ;;
  down) cmd_down ;;
  wipe) cmd_wipe ;;
  watch) cmd_watch ;;
  watch-install) cmd_watch_install ;;
  watch-remove) cmd_watch_remove ;;
  *) die "usage: malachi.sh env-init|up|check|check-http <url>|check-public|check-signed-in|logs|backup|restore-check|restore|export|openrouter|block-user|delete-user|prune|down|wipe|watch|watch-install|watch-remove" ;;
esac
