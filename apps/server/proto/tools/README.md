# Prototype tool server (D16)

The genealogy engine (`packages/engine/mcp-server`) on **Streamable HTTP** for the
search-agent prototype (`docs/plan/search-agent-prototype.md`, Week 4, D16). It is a
second entrypoint over the one `createServer(principal)` in `src/server.ts`, never a
replacement: `build/index.js` keeps stdio and the `.mcpb` is unchanged, and
`build/http.js` runs the same tools over `node:http`. One process serves every patron's
turns, so the store is bound **per request**: a `PgS3ProjectStore` on the compose
Postgres/S3, selected by the `X-Genealogy-Project-Id` header. A caller on the connector
door alone also gets `show_project`, `read_project_view` and the page they draw, which the
image carries (`docs/specs/project-view-tools-spec.md`).

## The contract

| Route | What |
|---|---|
| `POST /mcp` | Stateless Streamable HTTP, JSON responses (`sessionIdGenerator: undefined`, `enableJsonResponse: true`). One `Server` + transport per request, closed after the response. |
| `GET` / `DELETE` / anything else on `/mcp` | `405`, `Allow: POST`, `{"jsonrpc":"2.0","error":{"code":-32000,"message":"Method not allowed."},"id":null}` — answered by the entrypoint before any transport exists, so a client's post-initialize `GET` never gets a held-open SSE stream. The SDK client and the Claude Code CLI treat that 405 as "no server-push stream" and continue. |
| `GET /healthz` | Readiness: a fresh Postgres connection that sees the store tables (`documents`, `blobs`, `staging`, `projects`, and `turns`, which the claim fence and the project check read, with its `bearer_sha256` column from `012_turn_bearer.sql`) and `HeadBucket` on the bucket, under one 1.5 s deadline. `200` when both pass, `503` when either fails, same body either way: `{"ok":<bool>,"tools":<allToolSchemas.length>,"checks":{"postgres":{"ok":<bool>,"error"?:<label>},"s3":{…}}}`. `error` is a label only (an error code such as `ECONNREFUSED`, a name such as `TimeoutError`, `schema: missing <tables>`, or `schema: missing turns.bearer_sha256` on a database without 012), never a message; the message goes to stderr once per state change. A probe that rejects or outlives 2 s is `503` with no `checks`. A failing store never exits the process. The compose healthcheck and `make engine-smoke-http`'s readiness wait. |
| `GET /img?t=<token>` | One page image on a signed token, with no bearer. `read_project_view` signs the link on the connector door and this route verifies it with the same per-process key, so a restart voids every link; each lasts 10 minutes. It reads through a store bound from the token's project id. `200` with the bytes and `Content-Type: image/jpeg`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: cross-origin` and `Cache-Control: private, max-age=<seconds left>`. `404 {"error":"Not found"}`, the body of an unknown path, for no `t`, a bad or expired token, any other method, or an image the project does not hold (`ENOENT`, `ENOTDIR`). Any other store failure → `503 {"jsonrpc":"2.0","error":{"code":-32603,"message":"The page image is unavailable."},"id":null}` and one stderr line `ev=image_failed error=<label>`, never the message. The door never logs a token. |
| `X-Genealogy-Project-Id` (request header) | The project the request's tools run against, matched against `PROJECT_ID_RE` (`src/store/project-id.ts`). Exactly one value; malformed or duplicated → `400 {"jsonrpc":"2.0","error":{"code":-32600,"message":"Invalid X-Genealogy-Project-Id header."},"id":null}` before any transport exists. |
| `X-Genealogy-Turn-Id` + `X-Genealogy-Claim-Epoch` (request headers; required with a project, U4) | The claim fence (U6): the worker attempt's turn id (the `PROJECT_ID_RE` shape) and its `claim_epoch` (`[1-9][0-9]{0,17}`), both or neither. Exactly one of the two, a duplicated value, one that misses its pattern after trimming, or a fence without `X-Genealogy-Project-Id` → `400 {"jsonrpc":"2.0","error":{"code":-32600,"message":"Invalid claim fence: send X-Genealogy-Turn-Id and X-Genealogy-Claim-Epoch together, once each, with X-Genealogy-Project-Id."},"id":null}` before any transport exists. A project request without the pair passes the 400 checks and is refused `403` below: the turn id is the project check's key. |
| Project check (U4, every request with `X-Genealogy-Project-Id`) | After the `400` checks and before any store or transport, `authorizeAttempt` (`src/store/pg-s3-project-store.ts`) admits the request only if an **open** `turns` row with this turn id and project carries `bearer_sha256` equal to the sha256 (hex) of the request's bearer: `SELECT 1 FROM turns WHERE turn_id = $1 AND project_id = $2 AND bearer_sha256 = $3 AND completed_at IS NULL`. It does not test `claim_epoch`; supersession stays with the fence's in-band `StaleClaimError`. Refused (no fence, an empty bearer, or no such row) → `403 {"jsonrpc":"2.0","error":{"code":-32600,"message":"This bearer is not the grant of an open attempt on this project."},"id":null}`, the same body for every reason, and one stderr line `ev=tool_refused reason=<no_fence\|empty_bearer\|no_match> project_id=… turn_id=…` that never carries the bearer or its hash. The check itself failing (Postgres down) → `503 {"jsonrpc":"2.0","error":{"code":-32603,"message":"Project authorization is unavailable."},"id":null}` and `ev=tool_authorize_failed error=<code> project_id=…`, never an admission. A request with no project header takes the connector door: its bearer's sha256 must match a `connector_tokens` row that is unexpired and not ended, for a user who is not blocked and has a FamilySearch token that decrypts, else `401` with `WWW-Authenticate` and one body for every reason. |
| any other path | `404` JSON. |

**Header → principal.** `Authorization: Bearer <token>` becomes
`bearerPrincipal(token, baseConfig)` for the duration of that request; a missing or
malformed header becomes a bearer with an **empty** token, so FamilySearch tools answer
`HOSTED_REAUTH_INSTRUCTION` (`isError`). The server **never** binds `LOCAL` — that fallback
is the cross-patron impersonation door the principal seam exists to close. A bearer never
refreshes and never touches `~/.familysearch-mcp/tokens.json`.

**Header → store.** `X-Genealogy-Project-Id: <id>` becomes
`new PgS3ProjectStore(backend, { projectId: id, anchorPath })` for the duration of that
request, bound with `runWithProjectStore` so every `getProjectStore()` call in the tool
body, the utils and the validator resolves to it (`src/store/project-store.ts`). One
`createPgS3Backend` per process, from the `GENEALOGY_*` store variables plus
`GENEALOGY_ANCHOR_PATH` (`readPgS3Env`): `GENEALOGY_PG_DSN` and `GENEALOGY_S3_BUCKET`
required; `GENEALOGY_S3_ACCESS_KEY` + `GENEALOGY_S3_SECRET_KEY` an optional pair — both set
signs with them, neither set leaves the S3 client to the AWS SDK default chain (environment,
`~/.aws` shared config/SSO, web identity, then ECS/EC2 instance metadata — so a host-process
run on a laptop with `~/.aws` signs with the developer's profile); `GENEALOGY_S3_REGION` (default `us-east-1`);
`GENEALOGY_S3_ENDPOINT` (unset on AWS: the regional endpoint); `GENEALOGY_S3_FORCE_PATH_STYLE`
(`true`/`false`, default `true` when an endpoint is set and `false` otherwise). A missing
required variable, exactly one of the two keys, or a path-style value other than
`true`/`false` is one stderr line and exit 2 before `listen`; otherwise one stderr line names
the credential mode (`static keys` or `SDK default chain`), the region and the endpoint. The
process also reads two limits, each off unless set (`readLimitsEnv`, self-hosted beta E4): `GENEALOGY_FS_CALLS_PER_MINUTE`, a sliding-60s FamilySearch request budget for the whole process, and `GENEALOGY_MAX_TRANSCRIPTIONS`, a cap on concurrent transcriptions (set it at 5 or above — `person_read` transcribes five memories at a time). Either set to anything but a whole number above 0 is exit 2 before `listen`, on the same line as the store variables; otherwise one stderr line names each, or says `off`. A third setting, `GENEALOGY_SHARED_COLLECTIONS_CACHE`, takes `true` or `false`: `true` makes `collections_search`'s catalog cache one for the whole process instead of one slot per token, and unset or `false` keeps it per token. Any other value is exit 2 the same way, and the start-up line reads `collections cache: shared` or `per token`.

The connector door (self-hosted beta E1) reads two more, neither
`GENEALOGY_`-prefixed. `FS_TOKEN_ENC_KEY` decrypts the FamilySearch token and
OpenRouter key the web tier wrote; unset or blank it falls back to the same
development default as `apps/server/proto/grants.py`, because compose passes
`${FS_TOKEN_ENC_KEY:-}` to web, worker and tools and **all three must agree byte
for byte** — a tier on a different key reads the others' tokens as
undecryptable, which looks exactly like an expired session. That default is
public in this repository, so an unset key is exit 2 before `listen` whenever
`OAUTH_ISSUER` or `WEB_PUBLIC_URL` names a non-loopback host, http or https. `OAUTH_ISSUER` is the web tier's issuer, printed byte
for byte as the protected-resource metadata's `authorization_servers[0]` and in
the `WWW-Authenticate: resource_metadata=` URL, never derived from the request's
`Host`; unset, that metadata route answers 404 and a 401 carries a bare
`Bearer`. One stderr line names both (`connector door: issuer=… fs-token-key=default|set`)
and never the key itself.

A connector call naming no project binds a store that refuses every project tool and
answers `project_list` with the user's projects plus one fresh `/proj_` path, which reads
as an empty project until its first write claims it.

A connector `tools/call` that names someone else's project, or meets a failed token or
owner lookup, is answered **200 with an `isError` result**, not 403 or 503: Claude
replaces a 403's body and drops a 503's, so neither message reached the model or a card.
The result says the call did not run and what to do next. A request with no tool call
(`initialize`, `tools/list`, a notification) keeps its 403 or 503, a refused token is
always a 401 over HTTP, and the worker path keeps every status it had.

A **refusal** reaches a connector caller as an ordinary result, not an `isError` one: a
write a tool refused with `{ ok: false, errors }`, an argument that is not a parameter, or
a call with no project. Claude draws an `isError` result as a red error box in front of the
user, and a refusal is the tools working. The result's first key is `refused`, a note
saying nothing was written and to fix the call and send it again; the body follows
unchanged (`connectorToolResult`, `src/tool-result.ts`). A fault a tool raises (a
timeout, an unreachable service, an ended FamilySearch session) is still `isError`. A
routine answer a tool raises (`RoutineAnswer`: no wiki page for that place, an image cap
reached) is an ordinary result too, under an `answer` note that says nothing went wrong
and does not ask for the call again. A
failure a tool returns as `{ ok: false }` is not: `project_create` returns a failed
FamilySearch read that way, so the note claims only that nothing was written. The worker
path keeps the mark on all of them.

Each connector user runs at most **4** `tools/call` requests at a time (self-hosted beta
E4, per user; a constant in `src/utils/user-limits.ts`, not a setting). A call over the
cap waits its turn, oldest first, and is never refused; `initialize`, `tools/list`,
notifications and a `tools/call` naming no tool never wait, and the worker path is not
capped. A call that waited has its connector token looked up again before it runs, so a
user blocked meanwhile is refused 401, and it runs with the FamilySearch token that
lookup returns. A waiting call whose client hangs up never runs, and writes
`ev=tool_abandoned surface=connector user_id=<id> tool=<name>` instead of an
`ev=tool_call` line, as does one whose client hangs up during a second lookup that still
admits it; a
running call keeps its slot until it ends, even after its client hangs up. The cap bounds
tool work only: every waiting call has already had its token looked up, its project
checked when it names one, and its body (up to 1 MiB) read, and how many may wait is not
bounded.

When FamilySearch answers a connector user 429, that user's authenticated FamilySearch
calls pause for its `Retry-After`, at most 15 minutes, or 30 s without one. A pause that
ends while the call still has time for it is waited out: the wait stays inside the call's
retry budget (10 s by default) and leaves the request at least 2 s, or half the time it
has when that is shorter, and a request never runs longer than its own timeout
(`pauseWaitAllowance` in `src/utils/http.ts`). A longer pause refuses at once with
`FamilySearch asked this account to wait; try again in about N seconds.` A FamilySearch
call that ends in a throw after a 429 or 5xx answer records that status for the call's
`fs_status`. Anonymous FamilySearch calls (place lookups, public memory artifacts and
story text) are not paused, and neither is switching a session's current tree back after
a call that switched it (a 429 on it still pauses the user).

Record searches have their own per-user budget, on **every** surface, the worker path
and `LOCAL` included: at most **25** requests to `/service/search/hr/v2/personas` in any
rolling 60 s per FamilySearch user, a deep page counting 3 (issue #4707; FamilySearch
slows a user's record searches past about 30 a minute). A request waits in arrival order
for a slot that frees within the same allowance as the 429 pause, and otherwise refuses
with `FamilySearch slows record searches past about 30 a minute per account, and this
account has used its share; try again in about N seconds.` The worker path is keyed by
its bearer token, so its budget restarts when the web tier refreshes the grant. Details:
`docs/specs/record-search-tool-spec-v2.md`, "FamilySearch's per-user record-search limit".

The door reads each request body once, capped at **1 MiB**, and answers 413 past
it. The cap binds the worker's writes too, because the body must be read to
refuse a JSON-RPC batch before any tool runs; it is sized from the largest
tool-call arguments in the run-log corpus, 53,329 bytes across 46,249 calls in
927 logs, so it is ~20x the largest real body.

The
same process runs the S3 orphan sweep (`src/store/s3-orphan-sweep.ts`, U19), which deletes an
object no `blobs` or `staging` row points at once it is older than `GENEALOGY_ORPHAN_GRACE_S`
(default 86400, at least 3600), every `GENEALOGY_ORPHAN_SWEEP_INTERVAL_S` (default 3600, `0` off, at most 2147483: Node's
timer limit); either one not a whole number of seconds, a grace under 3600 or an interval over
2147483 also exits 2. `GENEALOGY_PG_SAS_OBJECT` (U29) names a SAS fchDatabase object to
read the Postgres credentials from in place of `GENEALOGY_PG_DSN`: both set exits 2, as does
`@fs/sas-client` not installed (only FamilySearch's bundle build installs it) or an object
missing a field; SAS unreachable through three tries at start exits 1. The JDBC URL's query
parameters are dropped, so TLS stays with `PGSSLMODE`. A new connection failing 28P01 re-reads
the object (at most once per 30 s) and connects once more; 28000 never does. One stderr line
names the mode (`pg credentials: SAS object <name>` or `environment DSN`). The projectPath every call passes
is the anchor (`/project`). With the header **missing**, the request takes the connector
door, above. The process store is an `unboundProjectStore` whose every method rejects, so no
path — inside a request or outside one — ever reaches `FsProjectStore`. Malformed → `400`,
above.

**Header → fence.** `X-Genealogy-Turn-Id: <turn>` with `X-Genealogy-Claim-Epoch: <n>` adds
`fence: { turnId, claimEpoch }` to that request's store. A fenced store writes only inside a
transaction — `writeJson`, `writeBytes` and `remove` get one of their own instead of
autocommitting — and that transaction runs `CLAIM_PRECHECK_SQL` right after `BEGIN` and
`CLAIM_FENCE_SQL` (the same `turns` lookup on turn, project and epoch, `FOR SHARE`) right
before `COMMIT`. When a newer claim of the turn has moved `claim_epoch` on, the write rolls
back (the objects it put are deleted) and the tool answers `isError` with `StaleClaimError`'s
text: "This turn was taken over by a newer attempt (turn <id>: claim epoch <n> is no longer
current), so this write was rolled back and nothing was saved. Stop working on this turn."
The share lock conflicts with the claim's row lock, so a commit racing an in-flight claim
waits for it and then re-reads the epoch. Reads are never fenced. Without the pair the store
autocommits exactly as before. The worker sends the pair on every call
(`options.tool_server_headers`).

`baseConfig` is `~/.familysearch-mcp/config.json`, read once at startup with
`loadConfig(LOCAL)`, and then the variables `PER_USER_ENV` names from the environment over
it (`src/hosted-config-env.ts`), and only where set, so an absent one leaves the file's
value and then the compiled default. A switch other than `true`/`false`, or a
`WEB_PUBLIC_URL` that is not a plain http(s) URL, exits 2 before listening. In compose the
file is `./config.json` (`{"hosted": true}`) mounted read-only and those come from the
`tools` service's environment: a container receives a secret as environment, not as a file
in an image. One shared process, so these are per-stack rather
than per patron — which is what a one-patron prototype wants; per-patron config would have
to ride the request, as the bearer and the project id do.

**Owner check (U4).** The service has no identity of its own: it checks only that the
bearer is the one the worker stamped on the open turn it names, of the project it names. The
worker writes that stamp (`STAMP_BEARER_SQL`, the sha256 of the grant token it hands the
CLI) after `acquire_grant` and before the CLI exists, and every claim of an open turn clears
it in the same `UPDATE` that mints the epoch, so an older attempt's token stops passing once
a newer claim exists. The turn row is the web tier's and the grant the project owner's (U4's
worker half), so the stamp is the owner's token by construction; a NULL-owner project is
never stamped and matches nobody. There is no opt-out. The service still publishes on
**loopback only** (`127.0.0.1:8787`), the same rule as `../web`. Inside the compose network
it is `tools:8787`.

Not built here (cut with the ledger, 2026-09-10): the `turn_id` header, the HTTP re-run of
the D15 ledger exercise. The three auth tools — `login`, `logout`,
`auth_status` — are advertised but inert over HTTP: every request is a bearer principal, so
`login` and `logout` answer the hosted-mode instructions (`isError` false) without touching
`tokens.json`, and `auth_status` answers from the bearer alone; it is excluded with them so the
smoke names all three.

## Running it

- **Compose** (`make proto-up`, or `docker-compose -f apps/server/proto/docker-compose.yml up -d --build tools`
  on a machine without the compose plugin): service `tools`, container `proto-tools`,
  `read_only: true` with `/tmp` the only tmpfs, the `GENEALOGY_*` store block,
  `depends_on` `postgres` and `minio` `service_healthy` and `migrate`
  `service_completed_successfully`, so `up -d --build tools` also runs the one-shot
  `migrate` service (U9) first; the tools tier itself runs no DDL. The image is built
  from the **repo root** (`Dockerfile` here): the root `.dockerignore` already drops
  `node_modules`/`.claude`/`eval`/`releases`, and `src/` is compiled inside the image — the
  host's `build/` is never copied. `proto-up-core` and `proto-smoke` do not include it.
- **Host process**: `cd packages/engine/mcp-server && GENEALOGY_PG_DSN=… GENEALOGY_S3_ENDPOINT=… GENEALOGY_S3_BUCKET=… [GENEALOGY_S3_ACCESS_KEY=… GENEALOGY_S3_SECRET_KEY=…] node build/http.js [--host 127.0.0.1] [--port 8787]`
  (the keys are an optional pair: omit both to sign through the AWS SDK default chain)
  — `make engine-smoke-http` does this against the compose store (`proto-up-store`,
  localhost:5434 / :9000).
- **Bundle** (`make eb-bundles` → `releases/eb-tools.zip`, U12). The Beanstalk source
  bundle for the Node.js AL2023 platform (24, or 22: npm never runs there because
  `node_modules/` ships). At its root: `build/` from `npm run build` (so
  `build/build-info.json` stamps the real sha), `config/`, a production `node_modules/`
  with the optional `pg` and AWS SDK packages kept, `package.json` (for
  `"type": "module"`), the compiled smoke under `smoke/`
  (`packages/engine/mcp-server/tsconfig.smoke.json`), the RDS CA bundle at
  `certs/rds-global-bundle.pem`, and `../eb-tools/`'s `Procfile`, `.ebextensions/` and
  `.platform/` copied verbatim. The Procfile runs `node build/http.js --host 127.0.0.1
  --port 8080`, equal to the template's `PORT`; the template sets
  `PGSSLMODE=verify-full` and `NODE_EXTRA_CA_CERTS` at the CA's absolute path, so TLS is
  configured without a query string in `GENEALOGY_PG_DSN`. The store variables and the
  config overrides above stay API-level settings. The image (`Dockerfile`) and the
  bundle both run Node 24.
- **The transport smoke** — every advertised tool but the three exclusions, in
  `no-bearer` mode by default (`--bearer <token>`, or an unexpired
  `~/.familysearch-mcp/tokens.json`, switches to `bearer`). It needs the database the
  server reads (`--pg-dsn`, else `GENEALOGY_PG_DSN`; exit 2 without either), because the
  project rows must pass the owner check:

  ```
  make engine-smoke-http                                  # builds, starts build/http.js on the compose store on a free port, kills it after
  BASE=http://127.0.0.1:8787 make engine-smoke-http       # against the compose service
  node smoke/dev/smoke-http.js --base URL --pg-dsn DSN [--project-id ID] [--project-path /project] [--host-config] [--bearer TOKEN]   # from an unzipped eb-tools.zip: Node >= 22, no checkout, npm or registry
  ```

  Two clients. The first presents the connector token under `--connector`, otherwise the
  stamped turn's headers and bearer; it lists the tools. Every plan row but the
  connector-only ones runs through the stamped-turn client, and with `--connector` a
  second pass runs the plan's store rows and those two through the connector door on its
  own `/proj_<16 hex>` project, then seeds the caller's
  second project and another user's and requires `project_list` to name both of the
  caller's, a fresh path, and not the other user's.
  The second runs every row that passes `--project-path` (the anchor,
  `/project`) as its `projectPath`: it sends `X-Genealogy-Project-Id: <--project-id>` — a
  fresh `smoke-<uuid>` by default, `SMOKE_PROJECT_ID=…` to override — and the fence of a
  `turns` row the smoke seeds open at epoch 1 and stamped with a synthetic random bearer's
  sha256, which it deletes on every exit path (SIGINT and SIGTERM included). Both Makefile
  arms pass `--pg-dsn` (`PROTO_PG_DSN`, or `NODE_PG_DSN`, the URL form node-postgres parses, on the `BASE=` arm), and the Makefile
  prints the per-table psql counts under that id after the run, `turns` 0 once the seeded
  row is gone. `--host-config` says the server's `baseConfig` is
  this host's `~/.familysearch-mcp/config.json` (the default arm; not the `BASE=` arm,
  whose compose `config.json` is `{"hosted": true}`). The smoke fails if any advertised
  tool is neither called nor a named exclusion, if a named exclusion is not advertised, or
  if a connector-only tool is advertised anywhere but the connector.

## The D9–10 consumer

The worker registers this service under the key `genealogy` (the same key `.mcp.json`, both
harnesses and the hosted control plane use, so every agent's `mcp__genealogy__…` spelling
resolves):

```python
mcp_servers={"genealogy": {"type": "http", "url": "http://tools:8787/mcp",
                           "headers": {"Authorization": "Bearer <patron token>",
                                       "X-Genealogy-Project-Id": "<project id>"}}}
```

The URL is the worker's `TOOL_SERVER_URL`, required with no default (U11); compose sets
the value above. Both headers are per turn (`proto/worker/options.py`, `tool_server_headers`): the bearer
from the patron's row, the project id from the turn. The project header is always sent; the
bearer only when there is a token. The fence pair (U6) rides with them, and the attempt stamps
its bearer's sha256 on the turn before the CLI starts, so its requests pass the owner check. Nothing on this service caches either. This is the
worker's only tool server; the worker itself carries no Node, no engine and no S3
credentials.

## Tests

`apps/server/tests/test_proto_config.py` (`make proto-test`): the service is read-only with
`/tmp` the only tmpfs (no `/projects`), publishes on loopback only, depends on `postgres`
and `minio` `service_healthy` and on `migrate` completing
(`test_migrate_is_the_only_schema_applier`), reads the Postgres the worker reads
(`GENEALOGY_PG_DSN` is the worker's `PG_DSN`) under the worker's anchor
(`GENEALOGY_ANCHOR_PATH` is its `WORKER_CWD`), and `proto-up` waits on it while
`proto-up-core` does not.
`apps/server/tests/test_proto_worker.py` pins the consumer's two headers.
`packages/engine/mcp-server/tests/http/` covers the server itself (405 guard, `/healthz` 200/503 from the readiness report and the spawned server's 503 with both stores unreachable,
no-`LOCAL`, per-request bearers, per-request stores that cannot read each other, the
missing-header instruction, the malformed-header 400, the owner check's 403 and 503 and its
log line); `http-server-pg.test.ts` runs the isolation case, every owner-check outcome
(another patron's project, turn or bearer, no bearer, no fence, a NULL-owner project, a
completed turn, a re-claim not yet stamped, a refresh between attempts) with the refused
project's rows unchanged, a healthy `/healthz`, and `/healthz` 503 on a database without
`bearer_sha256`, on the real Pg store under `make proto-store-test`.
`apps/server/tests/test_proto_fencing_pg.py` drives the worker's stamp through two real
tool-server processes.
`tests/store/pg-s3-project-store.test.ts` covers the probe itself (deadline, single flight,
no S3 retry, label-only errors, the missing-schema and saturated-pool cases).
