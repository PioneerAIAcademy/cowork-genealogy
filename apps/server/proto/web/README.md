# Prototype web tier (D11–12)

The stateless tier between the browser and the queue for the search-agent prototype
(`docs/plan/search-agent-prototype.md`, Week 3). It never runs the SDK: it records each
turn and sends it to the queue, and reads `session_events` / `session_activity` rows back
for the browser. Nothing in this repository consumes that queue.

With `WEB_DIST_DIR` set, the tier also serves a built single-page app at `/`
(`web/spa.py`, below). The image does not set it, so it serves none.

| Route | What |
|---|---|
| `POST /api/sessions/{id}/messages` `{text}` | Mints `turn_id` (UUID), writes the `turns` row and a `user_msg` event in one transaction, then `SendMessage` with `{turn_id, session_id, project_id, text, enqueued_at}`. 202 `{turn_id, seq, message_id}`; a failed send marks the turn `enqueue_failed` and answers 502. The `turn_id` is in the **body**, never the SQS `MessageId`. |
| `GET /api/sessions/{id}/events?after=N` | One-shot poll: `{events, activity, turn_active, next_after}`. `Last-Event-ID` beats `after`. |
| `GET /api/sessions/{id}/events/stream?after=N` | `text/event-stream`. `retry: 1000`; the catch-up rows after the cursor; the current documents once; then `status turn_active` if a turn is in flight; then a 1 s poll. `: ping` after 15 s idle. |
| `GET/POST /api/sessions`, `GET/PATCH/DELETE /api/sessions/{id}`, `POST …/resume`, `POST …/continue`, `GET …/state` | Session CRUD in the `SessionSummary` shape; `DELETE` answers 409 while a turn may still be running (its `turn:<id>` backend is connected, or it was claimed in the last 2 min, or queued unclaimed in the last 15) and removes the SDK transcript (S3 objects are left in place); a session marked `retired_at` (U19) reads `status: retired`, answers 410 to a message, and `POST …/continue` opens a new session on its project; `/state` reads `documents` (`research.json`, `tree.gedcomx.json`). |
| `GET /api/projects` | Only the caller's projects: `[{id, label, updated_at}]`, with a research title or objective and an ISO-8601 time (each nullable). |
| `GET /api/projects/{id}/state` | Owner-checked `{label, research, gedcomx, sidecars: [], version}`; `ETag: "rN-tN"` from document versions, or an empty 304 when `If-None-Match` matches. |
| `GET /api/projects/{id}/sidecar/{log_id}` | Owner-checked search-result body, `{raw, mtime}`; 404 when absent. |
| `GET /api/projects/{id}/image?filename=` | Owner-checked persisted source page scan, `image/jpeg`; 404 when absent. |
| `POST /api/projects/{id}/files` | Owner-checked upload (#3987), 404 unless `UPLOADS_ENABLED=true`. Multipart `file` plus an optional plain `text` field, together at most 25 MB; the text is stored as `uploads/<name>.txt`, and a re-upload with no `text` drops the old one. 200 `{path, sizeBytes, textPath, contentType}`, the type sniffed from the bytes. 413 oversize; 415 TIFF or HEIC; 422 a multi-page PDF with no text; 429 `Retry-After: 5` with three in flight. |
| `GET /api/projects/{id}/download` | Owner-checked zip of the project (#3987): every document and blob `feedback.project_files` walks, unredacted, built in a temp file under `/var/tmp` and streamed with `Content-Length`; an unreadable blob is named in `MISSING.txt`. 404 with no blob store; 429 `Retry-After: 5` while another download streams. |
| `GET /auth/config`, `GET /auth/me`, `POST /auth/dev-login`, `POST /auth/logout`, `GET /auth/familysearch/login`, `GET /callback` (at `FS_REDIRECT_URI`'s path) | Patron sign-in (U2, below). Every `/api/sessions` and `/api/projects` route needs the session cookie. Session routes answer 404 for a session on a project the caller does not own. |
| `GET /openrouter`, `GET /openrouter/link`, `GET /openrouter/callback`, `POST /openrouter/unlink` | The patron's own OpenRouter key (#3988), served only with `OPENROUTER_LINKING_ENABLED=true` (otherwise 404), each needing the session cookie (a blocked user gets 403). `GET /openrouter` is `{linked}`, never the key; linked means a stored key that decrypts under the current `FS_TOKEN_ENC_KEY`. `link` sets the `or_oauth` state cookie (uid, PKCE verifier, state; its own salt) and redirects to openrouter.ai with the state inside `callback_url`. The callback answers every outcome with a page and drops the state cookie: a refused session with its 401/403; a missing cookie, another user's cookie, a mismatched state or no code (cancelled) with 400; a failed exchange with 502 (outcome and status or exception class logged, never the body), under one 20 s deadline; a failed write with 503. When the code was spent but no key was stored, the page tells the patron to delete the possibly-created key at OpenRouter. Otherwise the key is stored encrypted under `FS_TOKEN_ENC_KEY` in `users.openrouter_key_enc`. `unlink` is POST only, sets the column to NULL and calls nothing at OpenRouter. |
| `GET /.well-known/oauth-authorization-server`, `GET /authorize`, `GET /connect`, `POST /connect`, `POST /token` | Claude's authorization server for the connector (#3997, `web/connector_auth.py`), served only with `OAUTH_ISSUER` set (otherwise 404). `/authorize` admits one client, Claude's, at its one redirect, and sends the browser to the consent page at `/connect`. Agreeing there (a same-origin POST; a missing or `null` `Origin` is 403) starts the FamilySearch sign-in, and the one callback ends it at Claude's redirect with a code that `/token` turns into a token lasting 30 days. Codes and tokens are stored only as sha256. No refresh token is issued, and a refresh request answers `invalid_grant`. `POST /auth/logout` also ends the user's connector tokens. |
| `GET /api/sessions/{id}/sidecar/{log_id}`, `GET …/image`, `GET …/logs`, `POST …/files` | Sidecars return `{raw, mtime}` and images return the persisted scan (404 when absent); logs answer 501; file uploads are stored and return `{path, sizeBytes}`. |
| `GET /`, each top-level file of the dist, `GET /assets/…` | The app, when `WEB_DIST_DIR` is set (below). `/docs`, `/redoc` and `/openapi.json` are off. |
| `GET /api/feedback/context?sessionId=`, `POST /api/feedback` | Feedback (U20, below): the files and transcript size a report would carry; then the zip, stored in S3 under `feedback/` and sent nowhere. 200 `{ok, filename}`. |
| `POST …/interrupt` → 202 | Stop (PR #2870 item 1c). No control channel reaches the turn, so this raises a flag on a control-plane row (`sessions.stop_requested_at`) for whatever runs the turn to read. |

The project routes give missing, foreign and NULL-owner projects the identical 404
`"Project not found"`, before validating a filename or log id or comparing an ETag.
Every `/api/projects` response a route or FastAPI produces, including errors and 304s,
carries `Cache-Control: private, no-store` and `Vary: Cookie` (merged with existing values).

## Sign-in and ownership (U2)

`web/auth.py` is a vendored port of the alpha's FamilySearch front door (PKCE, a signed
`wb_session` cookie, the email allowlist, Fernet encryption of the grant). Handoff:
U2 in `old-server:docs/plan/familysearch-handoff.md`.

- **Dev-login** (`POST /auth/dev-login {email}`) is opt-in: on only with `DEV_LOGIN=true`,
  FamilySearch sign-in off and `PUBLIC_URL` http, which is the default compose stack. Any
  email signs in, so two emails are two patrons.
- **Ownership** is `projects.owner_id` (`sql/008_auth_owner.sql`). A NULL owner, which is
  what the engine writes, is visible to nobody. Opening a session on a supplied
  `project_id` works only if the caller owns it, or under dev-login if nobody does.
  Deleting a session drops the project's documents only with its last session.
- **FamilySearch sign-in**: export `SESSION_SECRET` and `FS_TOKEN_ENC_KEY` (each a random
  value, e.g. `openssl rand -hex 32`), then
  `docker-compose -f docker-compose.yml -f docker-compose.fs-signin.yml up -d web`; the
  overlay refuses to start without them, and the tier refuses a default. Keep the same
  `FS_TOKEN_ENC_KEY` exported for `make proto-up` (the web and tools tiers decrypt with it)
  and `make proto-grant` (which encrypts with it). The overlay
  publishes the tier on `127.0.0.1:1837`, the dev key's only registered redirect, and
  turns dev-login off. Put your FamilySearch email in `ALLOWED_EMAILS` first.
  `make e2e-login` and `make proto-grant` need the same port, so stop the override while
  either runs.
- **Environment**: `PUBLIC_URL`, `WEB_ORIGIN`, `SESSION_SECRET`, `FS_TOKEN_ENC_KEY`,
  `ALLOWED_EMAILS` (ignored when `GENEALOGY_MAX_USERS` is set), `FAMILYSEARCH_WEB_ENABLED`,
  `FAMILYSEARCH_CONFIG`, `FS_REDIRECT_URI` (unset: `<PUBLIC_URL>/callback`; the callback is
  served at its path), `GENEALOGY_SIGNIN_CALLS_PER_MINUTE` (unset: no sign-in budget; at
  least 2, since a sign-in takes the code exchange and the identity read), `OAUTH_ISSUER`
  (unset: no connector authorization server; set: it must equal `PUBLIC_URL`, which must
  have no path, with FamilySearch sign-in on and the chat off), `OPENROUTER_SEED_AT_CONNECT`
  (unset or `false`: nobody is seeded; `true`: a user the connector's consent creates gets
  `OPENROUTER_SEED_KEY`, encrypted, on their row, and an empty key refuses to start) (see the
  `web/auth.py` docstring). `ALLOWED_EMAILS` is comma- or space-separated. On an https `PUBLIC_URL`, or with
  FamilySearch sign-in on at any scheme, the tier refuses to start with a default or empty
  secret.
- **Chat off (#3992)**: the session cookie lasts 24 hours, not 30 days, and the signature
  check ends it on the server too; sign-in asks FamilySearch for no `offline_access`; and
  each sign-in writes a single-use `signin_states` record that the callback consumes, in one
  atomic `UPDATE`, before it calls FamilySearch, so a replayed callback is refused. A
  plain browser sign-in creates no user (#3997): only the connector's consent does, so a
  new identity is told to connect from Claude first, and an existing user's sign-in
  replaces their FamilySearch token and leaves their connector tokens alone.
- **Users by FamilySearch id (#3992, chat on and off)**: sign-in finds the user by
  FamilySearch id first, so a FamilySearch email change keeps the account and updates its
  stored email; it is refused when another user holds the new email. Dev-login stays keyed
  by email.
- **Path prefix (U28)**: `PUBLIC_URL` may carry a path, the prefix an edge strips before
  the origin (`https://<host>/service/search/agent-tools/<name>`). The routes stay at `/…`;
  the path scopes both cookies, the default OAuth `redirect_uri` (`<PUBLIC_URL>/callback`), the
  callback's landing (`<prefix>/`) and a served app's `<base href>`. A path outside unreserved
  segments, or any query or fragment, refuses to start. The first request whose
  `X-Orig-Base` differs logs `ev=prefix_mismatch`; `/api/health` reports `base_path`.

**Grants (U3).** A patron's FamilySearch grant is stored encrypted in `familysearch_tokens`
(`proto/grants.py`). This tier is the grant's only refresher: `grant_refresh_loop` runs every
`FS_GRANT_REFRESH_INTERVAL_S` (30) and refreshes the grant of each patron with an open turn
once its session is `FS_GRANT_REFRESH_AGE_S` (3600) old, only when it can take the patron's
attempt lock exclusively (a refresh revokes the previous access token at once). A refusal
from FamilySearch is recorded on the grant, and a new sign-in clears it. The sign-in
callback takes only the grant's write lock, and a second sign-in does not revoke the first
token (measured 2026-09-29). On compose, `make proto-grant` stores the dev-login patron's
grant once per stack.

## Feedback (U20)

`web/feedback.py` is the hosted alpha's feedback bundle (its `app/feedback.py`, at the
`old-server` tag) over this tier's stores; `web/blobstore.py` is the S3 client, with the engine's `GENEALOGY_S3_*`
semantics. Handoff: U20 in `old-server:docs/plan/familysearch-handoff.md`; bundle contract:
`docs/specs/feedback-case-spec.md`.

- **Owner first.** Both routes answer 404 for a session the caller does not own, a
  missing `sessionId` included, before the body is validated: a foreign session is never
  a 422. An owned session with a bad body is 422; a field over 10,000 characters, 400.
- **What it bundles.** `documents` rows (as the engine's `readText` renders them) and
  `blobs` bytes from S3, skipping dot segments (`results/.staging/`), stale copies (named)
  and blobs over 25 MiB. The alpha's 35 MiB selection runs on `blobs.bytes` before any
  `GetObject`; a blob that cannot be read is named and the report still lands. The
  transcript comes from `session_entries`, streamed 500 rows at a time under one 20 MiB
  budget. Living people, API keys, bearer tokens and the owner's current FamilySearch
  tokens are redacted.
- **Where it goes.** `feedback/<owner_id>/<project_id>/feedback-<ts>-<8 hex>.zip` in
  `GENEALOGY_S3_BUCKET`, `ContentType: application/zip`, and nowhere else:
  `forward_stored_feedback` is the seam for whatever the lead decides. No bucket: `POST` answers 503 and `/context` still works. A failed `PutObject` is 502.
  One build at a time per process.
- **Environment.** `GENEALOGY_S3_BUCKET` (required for `POST`), `GENEALOGY_S3_REGION`
  (`us-east-1`), `GENEALOGY_S3_ENDPOINT` (unset on AWS; path style when set),
  `GENEALOGY_S3_ACCESS_KEY` + `GENEALOGY_S3_SECRET_KEY` (both, or neither for the instance
  role; one alone refuses to start). Compose and `make proto-web` point it at MinIO's
  `projects` bucket. To read a bundle: `mc alias set proto http://localhost:9000 proto protoproto`,
  `mc cp proto/projects/feedback/<owner>/<project>/<file> .` (or `aws s3 cp` on AWS), then `make feedback-case ZIP=<file>`.

## The row → wire contract (what the tier reads, what it streams)

Only `session_events` frames carry `id: <seq>`, so `Last-Event-ID` is always a seq and
the transient frames below are never replayed — the same split as `TRANSIENT_KINDS` in
the hosted runner.

| Row | Frame |
|---|---|
| `session_events` `kind='user_msg'`, `payload {text, turn_id}` | `id: <seq>` · `{"type":"user_msg","text","turn_id","seq"}` |
| `session_events` `kind=<map_message kind>`, `payload` = the event's fields | `id: <seq>` · `{"type":"agent_event","event":{…payload,"kind":kind},"seq"}` |
| `session_activity.payload` (on `updated_at` change) — the whole transient event, `kind` included (`text_delta`, `thinking_delta`, `task_progress`) | `{"type":"agent_event","event":{"kind":"task_progress",…payload}}` — the payload's own `kind` wins |
| `documents` row (once at open, then on `version` change) | `{"type":"research_updated"\|"gedcomx_updated","name","data":<doc>}`; any other root document (e.g. `external-collections.json`) is `"document_updated"` |
| a `turns` row with `completed_at IS NULL` (at open, after the replay) | `{"type":"status","state":"turn_active"}` |

The `kind` column wins over a `kind` key inside `payload`.

**Why `turn_active` comes after the replay.** A client that clears busy on every
`turn_done` would show idle while the agent works if a replayed one landed after the
status. `sandbox_server.py` orders history → `chat_ready` → `turn_active` for the same reason.

**The `user_msg` echo.** The tier commits the row *before* the queue round trip and the
202, so the client's own message reaches its open stream — possibly before the 202 that
names its `seq`, which is how a client tells that frame from the others.

## Running it

- **Compose** (`make proto-up`): the `web` service on `127.0.0.1:8085`, `QUEUE_URL` pointed
  at elasticmq's `turns` queue, `PG_DSN` at the compose postgres. Startup applies no
  schema (U9): the one-shot `migrate` service, built from this image, runs `migrate.py`
  first and the tier waits for it, so a volume that predates a file gets it without a
  `make proto-down`; the tier only compares the ledger with `sql/` and reports `schema` on
  `/api/health`.
- **From the venv** (`make proto-web`): the same tier via `python proto/web/app.py`
  against the compose postgres (`:5434`), migrated first (`make proto-migrate`; until then
  `schema` reads `schema: unmigrated`), and elasticmq (`:9324`). Compose and the venv
  both sign SendMessage (U7) with dummies elasticmq ignores: compose through the default
  chain's `AWS_*` env, the venv recipe with a static `GENEALOGY_SQS_*` pair, so neither
  reads `~/.aws` or probes IMDS.
- **An app from the tier** (`WEB_DIST_DIR`). `web/spa.py` serves a built single-page
  app's dist at `/`. It mounts no catch-all: `/` serves
  `index.html`, each top-level file of the dist gets its own route and each top-level
  directory a static mount, so every API status (405, the trailing-slash 307, a POST
  404) is what it was without the app. `index.html` and the root files are `no-cache`;
  the content-hashed `/assets/*` are `immutable`. A relative value resolves against the
  tier root (`web/`'s parent). Unset or empty serves nothing, which is what the image, the
  tests and `make proto-web` run. Set to a missing directory, one without `index.html`, or
  a dist with a top-level `api`, `auth` or `callback`, the tier refuses to start.

With the chat on (`GENEALOGY_CHAT` unset or `true`), `QUEUE_URL` unset or empty refuses to
start (a `RuntimeError` from the lifespan, U11): a tier with no queue records a turn and
nothing ever runs it. With `GENEALOGY_CHAT=false` there is no queue, no grant refresher, no
stored refresh token and no `/api/sessions` route; `/api/health` reports `"queue": null`.

Env: `PG_DSN`, `QUEUE_URL` (a full queue URL; required with the chat on),
`GENEALOGY_CHAT` (unset: on; `false`: off; anything else refuses to start),
`GENEALOGY_MAX_USERS` (a positive integer: sign-in admits by user cap, blocked users counted,
and ignores `ALLOWED_EMAILS`; unset: the allowlist; anything else refuses to start),
`UPLOADS_ENABLED` (unset or `false`: `POST /api/projects/{id}/files` answers 404 and
`/auth/config` has no `uploads` key; `true`: uploads on; anything else refuses to start),
`OPENROUTER_LINKING_ENABLED` (unset or `false`: every `/openrouter` route answers 404 and
`/auth/config` says `"openrouter": false`; `true`: linking on; anything else refuses to start), `POLL_S` (1),
`SSE_PING_S` (15, capped at 15), `WEB_DIST_DIR` (unset: no app at `/`), `GENEALOGY_SQS_ACCESS_KEY` +
`GENEALOGY_SQS_SECRET_KEY` (both or neither; neither signs with the default AWS chain, the
instance profile on AWS; one alone refuses to start) and `GENEALOGY_SQS_REGION` (else the
`QUEUE_URL` host's region). The start line names the mode, never a key:
`queue: <url>; sqs credentials: <mode>; region <r>`. `GET /livez` answers `200 {"ok": true}`
touching no store, in both chat modes; `/api/health` stays the readiness check.

`PG_SAS_OBJECT` (U29) names the SAS fchDatabase object to read the Postgres credentials from,
in place of `PG_DSN`. Both set, or `PG_SAS_OBJECT` set without the SAS client installed,
refuses to start; SAS unreachable, or slower than 5 s, leaves the tier listening with `/api/health` reporting
`PgCredentialsUnavailable`. An invalid password (28P01) re-reads the object, at most once
every 30 s, and retries the connect once with the new password. The start line names
`pg_credentials=SAS object <name>` or `environment DSN`, never a credential.

`PG_POOL_MAX_SIZE` (#3980; unset: one connection per query, as before) turns on a
`psycopg-pool` pool of at most that many query connections, checked as each is handed out,
so one the server closed while idle is replaced rather than used; anything but a positive
integer refuses to start. Pooled connects go through the same credentials (a rotation
re-reads SAS as above). The pool opens after the inline startup steps, which connect on
their own as without it, and never waits, so the tier listens at once with Postgres down.
After that a borrow waits up to 10 s before failing: requests during an outage fail after
10 s rather than at once, and the allowlist step's background retries, cut at 5 s, report
`TimeoutError`. Readiness (`postgres`), the schema step and each grant refresh keep
connections of their own and name the real cause. A connection Neon closed is skipped
without the pool's own check backoff: every pooled connection dies together when Neon
suspends an idle compute.

## Tests

`tests/test_proto_web.py` (`make proto-test`, and `make server-test` runs it): pure
helpers, the routes over `httpx.ASGITransport` with a fake store and queue, the stream
generator pulled directly (httpx runs an ASGI app to completion, so an endless stream
cannot be tested through the route), and the compose/schema shape.
`tests/test_proto_projects_pg.py` checks project ownership, labels, document times and
document versions against real Postgres; it skips without `PROTO_TEST_PG_DSN` outside CI.
The grant custody (U3): `tests/test_proto_grants.py` (the pure decisions and the numbers the locks rest on,
offline) and `tests/test_proto_grants_pg.py` (the lock interleavings against real Postgres;
it skips in `make proto-test` without `PROTO_TEST_PG_DSN`, and `make proto-grants-test` and CI
run it for real). Feedback (U20): `tests/test_proto_feedback.py` (the routes over a fake store
and bucket, and parity with the alpha's copy) and `tests/test_proto_feedback_pg.py` (the
transcript reads against real Postgres, run like the grants suite).
