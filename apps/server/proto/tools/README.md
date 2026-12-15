# The tool server

The genealogy engine (`packages/engine/mcp-server`) on **Streamable HTTP**: `build/http.js`,
the connector's tool server. It is a second entrypoint over the one
`createServer(principal)` in `src/server.ts`: `build/index.js` keeps stdio for the `.mcpb`,
and `build/http.js` runs the same tools over `node:http`. One process serves every
connector caller. It keeps no research state; Postgres tells it only who a connector token
belongs to and that user's encrypted FamilySearch token. Nothing it does writes to Postgres.

| Route | What |
|---|---|
| `POST /mcp` | The tools, through the connector door (below). Stateless: one `Server` and one transport per request, JSON responses. Any other method is `405` with `Allow: POST`. |
| `GET /healthz` | Readiness: a fresh Postgres connection that sees `connector_tokens`, `users` and `familysearch_tokens`, under one 1.5 s deadline. `200` or `503`, the same body either way: `{"ok":<bool>,"tools":<count>,"checks":{"postgres":{"ok":<bool>,"error"?:<label>}}}`. `error` is a label only (an error code such as `ECONNREFUSED`, a name such as `TimeoutError`, or `schema: missing <tables>`), never a message. A probe that rejects or outlives 2 s is `503` with no `checks`. A failing database never exits the process. The image's `HEALTHCHECK` and `make engine-smoke-http`'s readiness wait read it. |
| `GET /livez` | `200 {"ok":true,"tools":<count>}`, touching nothing. |
| `GET /.well-known/oauth-protected-resource/mcp` | With `OAUTH_ISSUER` set: `{"resource":"<issuer>/mcp","authorization_servers":["<issuer>"],"scopes_supported":["genealogy"],"bearer_methods_supported":["header"]}`. Unset: `404`. |
| any other path | `404 {"error":"Not found"}`. |

## The connector door

**The body.** The door reads each request body once, capped at **1 MiB**, and answers `413`
past it; a body that is not JSON is `400`, and a JSON-RPC batch is `400` before any tool
runs. The cap is sized from the largest tool-call arguments in the run-log corpus, 53,329
bytes across 46,249 calls in 927 logs, so it is ~20x the largest real body.

**The token.** `Authorization: Bearer <token>` is looked up by its sha256 (lowercase hex) in
`connector_tokens`, joined to `users` and `familysearch_tokens`. It is admitted only if the
token is unexpired and not ended, the user is not blocked, and their FamilySearch token
decrypts under `FS_TOKEN_ENC_KEY`. The FamilySearch token's own expiry is not checked:
FamilySearch's 401 is what tells the user to sign in again. A refusal is `401` with
`WWW-Authenticate` and one body for every reason. With `OAUTH_ISSUER` set the challenge is
`Bearer resource_metadata="<issuer>/.well-known/oauth-protected-resource/mcp", scope="genealogy"`,
with `error="invalid_token", ` after `Bearer` when a token was sent and refused; unset, it is
a bare `Bearer`. A lookup that throws (Postgres down) is never an admission: a `tools/call`
gets a `200` `isError` result telling the model the call did not run and to send it again,
and any other request gets `503`.

**The principal.** An admitted request runs under a connector principal built for that
request alone: the user's id and decrypted FamilySearch token, and a config holding only
the deployment's settings (`WIKI_API_URL`, `POP_STATS_URL`, `WEB_PUBLIC_URL`, the matcher),
never another user's. The server never binds `LOCAL`. A bearer never refreshes and never
touches `~/.familysearch-mcp/tokens.json`.

**The log.** One stderr line per call, `ev=tool_call surface=connector user_id=… tool=…
fs_status=…`, never the token or its hash. A refusal logs
`ev=tool_refused reason=no_connector_token`, a failed lookup
`ev=tool_authorize_failed error=<label>`, and a call whose client hung up while it waited
`ev=tool_abandoned`. A call's `fs_status` is its first failing FamilySearch status, or its
first status when none failed. A request that timed out, waiting for the answer or reading
its body, records `timeout`, which counts as a failure; `-` means no FamilySearch request
was made.

**The auth tools.** `login` and `logout` answer a connector caller with where to sign in or
out (the web tier) without touching `tokens.json`; `auth_status` asks FamilySearch whether
the user's token is still accepted.

## Limits

- **Four calls at a time per user.** A connector user's `tools/call` holds one of 4 slots
  until it ends, even after its client hangs up. A call over the cap waits in arrival order
  and is never refused; one that waited has its token looked up again before it runs, and
  one whose client hangs up while waiting never runs. `initialize`, `tools/list` and
  notifications never wait. The cap bounds tool work only: every waiting call has already
  had its token looked up and its body read, and how many may wait is not bounded.
- **The 429 pause.** When FamilySearch answers a connector user 429, that user's
  authenticated FamilySearch calls pause for its `Retry-After`, at most 15 minutes, or 30 s
  without one. A pause that ends while the call still has time for it is waited out: the
  wait stays inside the call's retry budget (10 s by default) and leaves the request at
  least 2 s, or half the time it has when that is shorter, and a request never runs longer
  than its own timeout (`pauseWaitAllowance` in `src/utils/http.ts`). A longer pause refuses
  at once with `FamilySearch asked this account to wait; try again in about N seconds.`
  Anonymous FamilySearch calls (place lookups, public memory artifacts and story text) are
  not paused, and neither is switching a session's current tree back after a call that
  switched it.
- **Record searches.** At most **25** requests to `/service/search/hr/v2/personas` in any
  rolling 60 s per FamilySearch user, a deep page counting 3, on every surface. A request
  waits in arrival order for a slot that frees within the same allowance as the 429 pause,
  and otherwise refuses with `FamilySearch slows record searches past about 30 a minute per
  account, and this account has used its share; try again in about N seconds.` Details:
  `docs/specs/record-search-tool-spec-v2.md`, "FamilySearch's per-user record-search limit".
- **The process budget** (`GENEALOGY_FS_CALLS_PER_MINUTE`, below), off unless set.

## Environment

Read once at start; a bad value is one stderr line and exit 2 before `listen`.

- `--host` (default `127.0.0.1`) and `--port` (default `8787`; `0` binds a free port).
- `GENEALOGY_PG_DSN`, or `GENEALOGY_PG_SAS_OBJECT`: exactly one. `GENEALOGY_PG_SAS_OBJECT`
  names a SAS fchDatabase object to read the Postgres credentials from. `@fs/sas-client` not
  installed (only FamilySearch's bundle build installs it) or an unusable object is exit 2;
  SAS unreachable through three tries at start is exit 1. The JDBC URL's query parameters
  are dropped, so TLS stays with `PGSSLMODE`. A new connection failing 28P01 re-reads the
  object (at most once per 30 s) and connects once more; 28000 never does. The start line
  reads `pg credentials: SAS object <name>` or `environment DSN`.
- `GENEALOGY_FS_CALLS_PER_MINUTE`: a sliding-60 s FamilySearch request budget for the whole
  process, a whole number above 0 (at most 100,000); unset is off. The start line reads
  `fs budget: <n> calls/min` or `off`.
- `GENEALOGY_SHARED_COLLECTIONS_CACHE`: `true` makes `collections_search`'s catalog cache one
  for the process instead of one slot per token; unset or `false` keeps it per token. The
  start line reads `collections cache: shared` or `per token`.
- `FS_TOKEN_ENC_KEY` decrypts the FamilySearch token the web tier wrote, and must equal the
  web tier's byte for byte: a different key reads every token as undecryptable, which looks
  exactly like an expired session. Unset or blank, it falls back to the development default
  in `apps/server/proto/grants.py`. That default is public in this repository, so an unset
  key is exit 2 whenever `OAUTH_ISSUER` or `WEB_PUBLIC_URL` names a non-loopback host, http
  or https.
- `OAUTH_ISSUER`: the web tier's issuer, printed byte for byte as the metadata's
  `authorization_servers[0]` and in the `WWW-Authenticate` URL, never derived from the
  request's `Host`. It must be a plain http(s) URL with no credentials, space, backslash,
  `#`, `?` or control character. The start line reads
  `connector door: issuer=<issuer|unset> fs-token-key=default|set`, never the key.
- `WIKI_API_URL`, `POP_STATS_URL`, `WEB_PUBLIC_URL`, and `MATCHER_URL` with `MATCHER_API_KEY`
  (both, or the matcher stays FamilySearch's): the deployment's settings every caller gets,
  layered over `~/.familysearch-mcp/config.json` when one exists. `WEB_PUBLIC_URL` must be a
  plain http(s) URL, as `OAUTH_ISSUER`.

On `SIGINT` or `SIGTERM` the server stops accepting, waits up to 5 s for requests in flight
and the pool, then exits 0.

## Running it

- **Compose** (`make proto-up`): service `tools`, container `proto-tools`, on
  `127.0.0.1:8787` (`tools:8787` inside the compose network), `read_only: true` with `/tmp`
  the only tmpfs, `depends_on` `postgres` healthy and the one-shot `migrate` service
  completed; the tools tier runs no DDL. The image is built from the **repo root**
  (`Dockerfile` here): `src/` is compiled inside the image, never the host's `build/`, and
  it runs Node 24. The build arguments `GIT_SHA` and `GIT_DIRTY` set the build id
  `auth_status` reports.
- **Host process**: `cd packages/engine/mcp-server && GENEALOGY_PG_DSN=… node build/http.js
  [--host 127.0.0.1] [--port 8787]`, against a database `migrate.py` has migrated
  (`make proto-up-store` starts the compose postgres and migrates it).
- **The transport smoke** (`make engine-smoke-http`): builds the engine, starts
  `build/http.js` on a free loopback port against the compose postgres, and runs
  `dev/smoke-http.ts`, which seeds a connector caller (a user, their encrypted FamilySearch
  token and a connector token) in that database, calls every advertised tool but the named
  exclusions in `dev/smoke-calls.ts` through the door, and deletes the user on every exit
  path. `BASE=http://127.0.0.1:8787` runs it against the compose `tools` service instead;
  `SMOKE_OFFLINE_ONLY=1` runs only the rows needing no network or credentials, as CI does.
  It fails if an advertised tool is neither called nor a named exclusion.

## Tests

`packages/engine/mcp-server/tests/http/` covers the server: the routes, the door's refusals,
the body checks, the per-user cap and the entrypoint's exit codes, on doubles.
`http-server-pg.test.ts` runs the door against a real Postgres, and
`tests/store/pg-credentials.test.ts` the SAS credential pool, under `make proto-store-test`
(CI: `engine-tests.yml`). `apps/server/tests/test_proto_config.py` (`make proto-test`) holds
the compose service to the shape above: read-only with `/tmp` the only tmpfs, published on
loopback only, waiting on `postgres` and `migrate` only, and reading a closed set of
variables. `apps/server/tests/test_proto_connector_auth_pg.py` spends a token the web tier
issued at the real `build/http.js`.
