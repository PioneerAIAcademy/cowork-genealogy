# The engine: tools and skills

The rules for `packages/engine/`: the MCP server (`mcp-server/`) and the skills-only plugin
(`plugin/`). The root [CLAUDE.md](../../CLAUDE.md) holds the rules that apply everywhere. A
path below that starts with `src/`, `dev/`, `tests/` or `config/` is under `mcp-server/`.

`mcp-server/` is not a pnpm workspace member: both shipped artifacts install from its
`package-lock.json` with `npm ci --omit=dev`, so that lockfile stays npm's. Internal and
developer scripts go in `packages/engine/mcp-server/dev/`, never in
`packages/engine/mcp-server/scripts/`; `probe-*` and `explore-*` there record the live-API
evidence behind a spec.

## Tools

Tool implementations live in `src/tools/`. Their schemas are
listed in `src/tool-schemas.ts`: `everyToolSchema` holds every tool, and `allToolSchemas`
is it minus `HIDDEN_TOOLS`, the list every surface advertises and `manifest.json` must
equal. `src/server.ts` (`createServer(principal)`) imports that list, refuses a hidden
tool as unknown, and dispatches every other call. The entrypoints only connect a transport:

- `src/index.ts` — stdio, the `.mcpb`. Binds the `LOCAL` principal.
- `src/http.ts` — Streamable HTTP, the connector. Each request's bearer token is looked up
  by its sha256 in Postgres's `connector_tokens`; the principal carries the user's id and
  decrypted FamilySearch token. A refusal is a 401 with `WWW-Authenticate`. Never `LOCAL`.

Per-tool contracts are `docs/specs/<tool>-tool-spec.md`. No tool takes a project, keeps
one or writes one.

### Adding or hiding a tool

To add a tool: write it in `src/tools/`, add its schema to `everyToolSchema`, its dispatch
to `src/server.ts`, its name to `manifest.json`'s `tools`, and a row to
`dev/smoke-calls.ts`. `tests/packaging/manifest.test.ts` fails when the manifest and the
registry drift, and `smoke-plan-coverage.test.ts` when a tool has no smoke row. A new
tool's dispatch goes in `server.ts`, never in an entrypoint. The full site list:
[DEVELOPMENT.md](../../DEVELOPMENT.md), "How to add a new feature".

To hide a tool without deleting it, add its name to `HIDDEN_TOOLS` and take it out of
`manifest.json`, `docs/catalog.md`'s tables and count, and the lists pinned in
`manifest.test.ts` and `read-only-tools.test.ts`. Its code, tests, spec, dispatch arm,
`READ_ONLY` entry and smoke row stay. Restoring it is the same edits in reverse.

Use generic tool names with provider parameters when scaling, not one tool per provider:
`search({ provider: "familysearch", ... })`, not `familysearch_search`. This keeps the tool
count low and Claude's context window lean.

### Identifier casing

**A tool parameter is camelCase** (`birthPlace`, `personId`, `collectionId`), and so are
`config.json` keys and the upstream full GedcomX FamilySearch returns. The simplified
GedcomX a tool returns is snake_case (`standard_date`, `couple_relationship`);
`src/utils/gedcomx-convert.ts` does that rename once, in tested code behind
`docs/specs/simplified-gedcomx-spec.md`. A camelCase field on a flat tool response with no
snake_case neighbours is correct and stays (`imageRef` on `image_read`). The thing to
avoid is mixing both conventions within one object.

## Skills

A skill is `packages/engine/plugin/skills/<name>/SKILL.md`: frontmatter with `name` (the
folder's name) and `description`, then the instructions. The `description` decides when
Claude loads the skill, so say there when it applies. It stays under 1024 characters with
no `<` or `>`; `check_skill_frontmatter.py` fails the build otherwise, and over the cap
the skill fails to load silently.

- **A new capability is a skill, never an agent** (lead, 2026-12-09). What an old agent
  did comes back as a skill or a tool, by `docs/comparison-testing-guide.md`, "Adding or
  improving a skill". A tool change comes first; a skill is for method no tool can supply.
- **Write it for any family.** It names no person, place, date, ID or collection from a
  test, and never states an answer.
- **No explanatory prose in a `SKILL.md`.** Every line is a billed prompt token on every
  load. No comments, no rationale, no note of what was tried before. Write the
  instruction; the reasoning goes in the PR or the issue.
- **Any change to a skill runs that skill's cases.** A case is one research question
  with checks on what the run did: `eval/tests/skills/<skill>/<case>/`, outside the
  plugin, which ships skills only. `make skill-cases SKILL=<skill>` (Windows:
  `eval\RunSkillCases.bat`) runs each case three times with the plugin's skills and three
  times without them, on live FamilySearch, billed, and prints a table. Put the table in
  the PR body and commit none of the run's files. Every case must end in `PASS`: `FAIL`
  means the skill did not load or a check failed, and `NO LIFT` means the runs without
  the skills passed too, so the case does not measure the skill. A new skill ships with
  at least one case, made from the test that showed the need for it
  (`tests/packaging/skills-plugin.test.ts` fails a skill with none). A changed
  `description` runs every skill's cases. How to write a case:
  `docs/comparison-testing-guide.md`, "Adding or improving a skill". The contract:
  `docs/specs/e2e-test-spec.md` §18.
- **A skill change is also verified by the comparison runs** in
  `docs/comparison-testing-guide.md`, and by lite runs with and without the skill
  (`make e2e-lite-run TEST=<slug>` and `SKILLS=0`, per `eval/CLAUDE.md`).
- **Backticks in a skill are for the server's own names**: a tool, a parameter or a
  value, spelled as the server spells it. `tests/packaging/skill-names.test.ts` fails on
  any other backticked word, which is how a renamed tool or parameter is caught.
- **Prose is the last resort.** Before writing a rule into a skill, ask whether a tool can
  enforce it: a tool contract binds everywhere and cannot be argued with; a rule the model
  reads is not a rule the model follows.

## External service dependencies

Several tools call hosted services rather than public APIs:

- `wiki_search`, `wiki_read` and `wiki_place_page` call the hosted `wiki-query-api` (a
  FastAPI server in a sibling repo): `POST /search` for retrieval, `GET /page/{title}` for
  one page. The crawled wiki corpus lives on that server.
- `place_population` calls the hosted Pop Stats API.
- `same_person` and `source_screen` call the matcher service when `config.json`'s
  `matcher` is `service`, and FamilySearch's matcher otherwise
  (`docs/specs/matcher-shim-spec.md`).

The tool code is HTTP-only for all of these and imports no Python from them.

**The defaults are a developer's personal host, and it is publicly reachable.**
`DEFAULT_WIKI_API_URL` in `src/auth/config.ts` and `DEFAULT_POP_STATS_URL` in
`src/tools/place-population.ts` both point at a `*.ts.net` host served to the public
internet through Tailscale Funnel, so every install reaches it. Never describe it as
private, undeployed or unreachable, in a README, a known-limits list or a review. The
ingress is recorded in `scripts/tailscale-services.sh`: the Funnel mappings, the loopback
ports and systemd units behind them, and `check` to probe all of it. The mappings
themselves live in tailscaled's state on that one host, so that script is the only copy
in source. A `dig` returning a `100.64.0.0/10` address is the tailnet-internal answer and
says nothing about public reach. The connector's tool server can be pointed elsewhere with
`WIKI_API_URL` and `POP_STATS_URL`; every installed `.mcpb` uses the compiled-in
defaults. When one of those calls fails, the model gets an actionable error and then
quietly gives a thinner answer. That is ordinary intermittent availability.

## Auth architecture (`src/auth/`)

Every tool that calls a FamilySearch endpoint gets its token through this module. Do not
re-implement token plumbing. To see which tools those are,
`grep -rl getValidToken src/tools/ src/utils/`.

- **`getValidToken(principal)` (`refresh.ts`) is the single entry point.** It loads
  tokens, refreshes if expired, and throws an LLM-instruction error ("Call the login tool
  to authenticate.") when there is no valid session. **Every credential and per-user
  config read takes a `Principal`** (`src/auth/principal.ts`): `LOCAL` for the
  one-user-per-process `.mcpb`, a bearer for a connector request. A tool entry point that
  needs one takes it as its last parameter. Never route around this with a module-level or
  async-local default: that is the cross-user impersonation the parameter exists to
  prevent. A bearer never refreshes and never touches `~/.familysearch-mcp`
  (`tests/auth/principal.test.ts`).
- **The bundled `config/familysearch.json` is the sole source of the FamilySearch client
  ID.** No env-var fallback, no per-user override. A missing or corrupt file throws an
  installation-framed error.
- **Token file operations return `null` rather than throwing** on missing or corrupt input
  (`tokenManager.ts`), and `login.ts` returns a `LoginResult` rather than throwing. Keep
  new code in this module to that shape.
- **Stdlib `crypto` only** in `pkce.ts`.

### Secrets/config convention

1. **Bundled, shipped with the server:** `packages/engine/mcp-server/config/familysearch.json`
   holds the OAuth `clientId`. Committed, packaged into the `.mcpb`, read by
   `getClientId()`. To rotate, edit the file and re-ship.
2. **Per-user, on the user's machine:** `~/.familysearch-mcp/`, mode `0o600`.
   `tokens.json` holds the OAuth tokens from `login`; `config.json` holds per-user
   settings, read by `loadConfig(principal)`. Nothing in the server writes `config.json`:
   the user or the lite runner does. **Do not** add env-var fallbacks. New keys go on `AppConfig` in `src/types/auth.ts`. The `.mcpb` asks nothing
   at install (no `user_config` in `manifest.json`); do not add one without the lead's say.

The connector's tool server builds each request's config from its own environment
(`src/hosted-config-env.ts`): `WIKI_API_URL`, `POP_STATS_URL`, `WEB_PUBLIC_URL`,
`MATCHER_URL` and `MATCHER_API_KEY`.

| Field | Used by | Notes |
|-------|---------|-------|
| `wikiApiUrl` | `wiki_search`, `wiki_read`, `wiki_place_page` | Base URL of the `wiki-query-api`. Local dev: `"http://localhost:8000"`. Read by `getWikiApiUrl(principal)`; trailing slash stripped; defaults to `DEFAULT_WIKI_API_URL`. |
| `popStatsUrl` | `place_population` | Base URL of the Pop Stats API; defaults to `DEFAULT_POP_STATS_URL`. |
| `webPublicUrl` | `src/http.ts` start-up | The web tier's public origin, from `WEB_PUBLIC_URL`. Set to a non-loopback URL, the tool server refuses to start on the development token-encryption key. One that is not a plain http(s) URL with no `#`, `?`, credentials, backslash, space or control character refuses start-up. |
| `matcher` | `same_person`, `source_screen` | `"familysearch"` (the default) or `"service"`. Read by `getMatcherSettings(principal)`. Any other value throws; there is no fallback between them. |
| `matcherUrl` | as `matcher` | Required when `matcher` is `"service"`. Base URL of the matcher service (`POST /v1/score`). No default. |
| `matcherApiKey` | as `matcher` | Required when `matcher` is `"service"`. Never echoed; the run-log redactor (`eval/harness/harness/redact.py`) drops its value. |
| `treeFixture` | `person_ancestors`, `person_read`, `person_warnings` | Set by the lite runner only: a starting tree, inline, that those tools answer from instead of Family Tree. Read by `getTreeFixtureSetting(principal)`. The runner writes it into a settings folder of the run's own (`e2e-test-spec.md` §17.3). Ignored for a bearer. |

Each `get*` helper throws an LLM-instruction error when a required field is missing,
telling Claude what to put in the file.

## Code reuse

Where to look first (paths under `src/`):

- **`auth/`** — `getValidToken(principal)` is the only way to read a FamilySearch token.
  The same goes for PKCE, config loading and token storage.
- **`auth/config.ts`** — `loadConfig(principal)` and `getClientId()` are the single
  source for config. New keys go on `AppConfig` in `types/auth.ts`.
- **`types/`** — shared API response and tool I/O types. When a second tool touches the
  same upstream API, put the response shape here.
- **`constants.ts`** — `BROWSER_USER_AGENT`, the browser UA every FamilySearch call sends.
  FamilySearch sits behind Imperva, which 403s non-browser user agents. Import it; never
  hardcode the string.
- **`utils/http.ts`** — `fetchWithRetry()` is the standard external call: it retries 429,
  5xx, network errors and timeouts under a 10s budget with backoff and jitter, and returns
  the last response on exhaustion so the caller's `!response.ok` path still runs.
  `fetchWithTimeout()` is for the few sites that manage their own retry or need a longer
  timeout (`fs-image-fetch`, `match-engine`). Node's `fetch` never times out on its own.
  This file is the only one allowed to call the global `fetch`
  (`tests/packaging/no-bare-fetch.test.ts`). The default timeout is 30s; the budget covers
  headers **and** body, so size a raise for the whole transfer, from measured runs, not by
  guessing.
- **`utils/fs-fetch.ts`** — `fsFetch()` and `fsFetchWithTimeout()` call an authenticated
  FamilySearch endpoint: they call `getValidToken(principal)`, set the bearer, and
  delegate to the two above. On a 401 under `LOCAL` they re-read `tokens.json` once and
  retry if the token changed. They never refresh on a 401.
- **`utils/place-resolver.ts`** — between a `standardPlace` name and FamilySearch IDs:
  `resolveStandardPlace`, `standardPlaceToRepId`, `repIdToStandardPlace`,
  `standardPlaceToPlaceId`, `placeIdToRepIds`, `standardPlaceToCoords`, plus `withRetry`
  and `mapWithConcurrency`. A tool that takes a `standardPlace` resolves through it.
- **`utils/place-api.ts`** — the raw Places API fetchers: `searchPlace`, `getPlaceById`,
  `getPlaceByPrimaryId`, `getPlaceReps`, `getPlaceRepIds`, `getPlaceCandidateNames`,
  `getPlaceWikipediaUrl`, `extractPrimaryId`. A new tool needing one imports it here.
- **`utils/gedcomx-convert.ts`** — full GedcomX to simplified and back
  (`docs/specs/gedcomx-convert-spec.md`). Don't hand-map between the two.
- **`utils/search-helpers.ts`** — shared validators, output shaping and error parsing for
  the search tools; `parseUpstreamErrorBody` and `formatYearRange` among them.
  `collections-search.ts` exports `fetchAllCollections` and `filterByQuery`.

**No module outside `auth/` and the bundled-data and build-info readers imports `fs`**
(`tests/packaging/no-fs-outside-store.test.ts`): a tool that starts writing files again
fails it.
