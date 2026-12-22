# The web tier

The connector's sign-in. It holds the beta's accounts and nothing else: a user's
FamilySearch email and id, their FamilySearch access token (Fernet-encrypted), and the
tokens Claude's connector spends at the tool server (stored only as sha256). It runs no tool
and keeps no research.

| Route | What |
|---|---|
| `GET /` | Signed out: the onboarding page, with the connector's address and the setup steps. Signed in: the account (email, FamilySearch id, account id and deletion code). A blocked user gets the refusal. |
| `GET /privacy`, `GET /terms` | The policy pages. |
| `GET /api/account` | `{accountId, deletionCode}` for the session cookie's user. `Cache-Control: private, no-store` and `Vary: Cookie` on every answer. |
| `GET /auth/config` | `{familysearch, devLogin}`: which sign-in is on. |
| `GET /auth/familysearch/login`, `GET /callback` (at `FS_REDIRECT_URI`'s path) | FamilySearch sign-in (below). |
| `POST /auth/dev-login {email}` | Local only, below. |
| `POST /auth/logout` | Ends the user's sessions and their connector tokens. |
| `GET /.well-known/oauth-authorization-server`, `GET /authorize`, `GET /connect`, `POST /connect`, `POST /token` | Claude's authorization server for the connector (`web/connector_auth.py`), served only with `OAUTH_ISSUER` set (otherwise 404). `/authorize` admits one client, Claude's, at its one redirect, and sends the browser to the consent page at `/connect`. Agreeing there (a same-origin POST; a missing or `null` `Origin` is 403) starts the FamilySearch sign-in, and the one callback ends it at Claude's redirect with a code that `/token` turns into a token lasting 30 days. Codes and tokens are stored only as sha256. No refresh token is issued, and a refresh request answers `invalid_grant`. |
| `GET /livez` | `200 {"ok": true}`, touching no store. |
| `GET /api/health` | Readiness: 200 or 503, `{ok, tier, base_path, checks}`, with `postgres` and `schema` among the checks. |

`/docs`, `/redoc` and `/openapi.json` are off.

## Sign-in (`web/auth.py`)

- **FamilySearch** (`FAMILYSEARCH_WEB_ENABLED=true`): PKCE, a signed `wb_session` cookie
  that lasts 24 hours (the signature check ends it on the server too), and no
  `offline_access`, so FamilySearch returns no refresh token and none is stored. Each
  sign-in writes a single-use `signin_states` record that the callback consumes, in one
  atomic `UPDATE`, before it calls FamilySearch, so a replayed callback is refused.
- **Who gets an account.** Only the connector's consent creates a user. A plain sign-in by
  a FamilySearch account with no user here is refused and told to connect from Claude; an
  existing user's plain sign-in replaces their FamilySearch token and leaves their
  connector tokens alone. `GENEALOGY_MAX_USERS` caps how many users the consent creates,
  blocked users counted.
- **Users by FamilySearch id.** Sign-in finds the user by FamilySearch id first, so a
  FamilySearch email change keeps the account and updates its stored email; it is refused
  when another user holds the new email.
- **Dev-login** (`POST /auth/dev-login {email}`) is on only with `DEV_LOGIN=true`,
  FamilySearch sign-in off and `PUBLIC_URL` http, which is the default compose stack. Any
  email signs in, so two emails are two users.
- **FamilySearch sign-in on compose**: export `SESSION_SECRET` and `FS_TOKEN_ENC_KEY` (each a
  random value, e.g. `openssl rand -hex 32`), then
  `docker-compose -f docker-compose.yml -f docker-compose.fs-signin.yml up -d web`. The
  overlay refuses to start without them, and the tier refuses a default. Keep the same
  `FS_TOKEN_ENC_KEY` exported for `make proto-up`: the tools tier decrypts with it. The
  overlay publishes the tier on `127.0.0.1:1837`, the dev key's only registered redirect,
  and turns dev-login off. `make e2e-login` needs the same port, so stop the overlay while
  it runs.
- **Path prefix (U28)**: `PUBLIC_URL` may carry a path, the prefix an edge strips before
  the origin. The routes stay at `/…`; the path scopes both cookies, the default OAuth
  `redirect_uri` (`<PUBLIC_URL>/callback`) and the callback's landing (`<prefix>/`). A path
  outside unreserved segments, or any query or fragment, refuses to start. The first request
  whose `X-Orig-Base` differs logs `ev=prefix_mismatch`; `/api/health` reports `base_path`.

On an https `PUBLIC_URL`, or with FamilySearch sign-in on at any scheme, the tier refuses to
start with a default or empty secret.

## Running it

- **Compose** (`make proto-up`): the `web` service on `127.0.0.1:8085`, `PG_DSN` at the
  compose postgres. Startup applies no schema (U9): the one-shot `migrate` service, built
  from this image, runs `migrate.py` first and the tier waits for it; the tier only compares
  the ledger with `sql/` and reports `schema` on `/api/health`.
- **From the venv** (`make proto-web`): the same tier via `python proto/web/app.py` against
  the compose postgres (`:5434`), migrated first (`make proto-migrate`; until then `schema`
  reads `schema: unmigrated`).

Env:

- `PUBLIC_URL` (unset: `http://127.0.0.1:8085`), `SESSION_SECRET`, `FS_TOKEN_ENC_KEY`.
- `FAMILYSEARCH_WEB_ENABLED`, `FAMILYSEARCH_CONFIG`, `FS_REDIRECT_URI` (unset:
  `<PUBLIC_URL>/callback`; the callback is served at its path).
- `GENEALOGY_SIGNIN_CALLS_PER_MINUTE` (unset: no sign-in budget; at least 2, since a sign-in
  takes the code exchange and the identity read).
- `OAUTH_ISSUER` (unset: no connector authorization server; set: it must equal
  `PUBLIC_URL`, which must have no path, with FamilySearch sign-in on).
- `GENEALOGY_MAX_USERS` (a positive integer; unset: no cap; anything else refuses to start).
- `DEV_LOGIN`.
- `PG_DSN`, or `PG_SAS_OBJECT` and `PG_POOL_MAX_SIZE`, below.

`PG_SAS_OBJECT` (U29) names the SAS fchDatabase object to read the Postgres credentials from,
in place of `PG_DSN`. Both set, or `PG_SAS_OBJECT` set without the SAS client installed,
refuses to start; SAS unreachable, or slower than 5 s, leaves the tier listening with
`/api/health` reporting `PgCredentialsUnavailable`. An invalid password (28P01) re-reads the
object, at most once every 30 s, and retries the connect once with the new password. The
start line names `pg_credentials=SAS object <name>` or `environment DSN`, never a credential.

`PG_POOL_MAX_SIZE` (#3980; unset: one connection per query) turns on a `psycopg-pool` pool of
at most that many query connections, checked as each is handed out, so one the server
closed while idle is replaced rather than used; anything but a positive integer refuses to
start. Pooled connects go through the same credentials. The pool never waits at startup, so
the tier listens at once with Postgres down. After that a borrow waits up to 10 s before
failing. Readiness (`postgres`) and the schema step keep connections of their own and name
the real cause.

## Tests

`make proto-test` runs them offline; `make server-test` runs every one.
`tests/test_proto_web.py` (the compose shape, health, the path prefix),
`tests/test_proto_auth.py` (sign-in, over `httpx.ASGITransport` with a fake store, and the
SQL the real store runs against a scripted connection), `tests/test_proto_admission.py`,
`tests/test_proto_pages.py` and `tests/test_proto_connector_auth.py`. The `*_pg.py` modules
run the same paths against real Postgres: they skip without `PROTO_TEST_PG_DSN` outside CI,
and `make proto-grants-test` and CI run them for real.
