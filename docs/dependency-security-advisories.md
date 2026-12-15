# Dependency security advisories

Tracking note for `npm audit` findings in the repo's JS dependency tree
(`packages/engine/mcp-server`, npm) and for the Dependabot alerts on the Python trees.
Re-run the audits after any dependency bump and update this file.

Last reviewed: **2026-12-15**, when `pdf-lib` 1.17.1 joined the engine's dependencies.
`npm audit --omit=dev` reported 1 (`cross-spawn`, under Open) and `npm audit` 8, the
same counts as `main`'s lockfile before the change: `pdf-lib` and its four dependencies
add none.

> **This file is the mechanism, by decision.** @DallanQ ruled on 2026-09-09 (#2352)
> that no CI job will audit any dependency tree: failing the build, warning without
> failing, and a scheduled run that files an issue were each considered and rejected.
> The gap stays on the `nothing-checks` register as an **accepted** one, which makes
> re-running the audits after any dependency bump and updating this file the only thing
> standing between a new advisory and a shipped artifact.

**Reachability, once, up front.** The engine's production tree
(`packages/engine/mcp-server`) has one finding on `npm audit --omit=dev`, `cross-spawn`,
in code the server never loads (under Open). Everything else open lives in
**devDependencies**, in `@anthropic-ai/mcpb`'s chain. The `.mcpb` is built with `npm ci --omit=dev`
(`scripts/build-mcpb.mjs`), so dev-tree findings never reach **that** artifact.
Weigh fix churn against that before treating a dev-only HIGH as urgent.

**Scope widened 2026-09-21.** The Dependabot backlog at the end counts the two Python
`uv.lock` trees (`apps/server`, `eval/harness`) as well, and their runtime findings are
recorded under Deferred or Fixed. Since 2026-11-04 it also counts the
`requirements.txt` files exported from `apps/server/uv.lock`, now two (`sandbox/`,
`proto/web/`; the worker's export went with the worker). The audits above reach none
of the four Python manifests: Dependabot alerts are their signal, and without alert access the public
advisory database answers the same question (the backlog section has the command).

## Fixed

- **certifi** (CRITICAL, GHSA-6q48-6c7w-9gw2) and **PyJWT** (every advisory the database
  lists for 2.13.0, up to CRITICAL: GHSA-ffc3-869f-jxw9) — both Python trees and the three
  `requirements.txt` files exported from `apps/server/uv.lock`, runtime. **Fixed
  2026-11-05.** certifi is patched at 2026.10.18. PyJWT needs 2.15.0: most of its
  advisories are patched at 2.14.0, but GHSA-x33g-cr3x-6449 and GHSA-42vr-xj54-vc7v cover
  2.14.0 as well. Both locks now resolve certifi 2026.10.23 and PyJWT 2.15.1 (`apps/server`
  and its exports took both in #4207's pin bump, `eval/harness` in a full
  `uv lock --upgrade`). Severities as the public advisory database gives them.

- **cryptography** (HIGH, GHSA-g6cj-pr64-35w5) — **Fixed 2026-11-05.** Patched at 50.0.0.
  `apps/server` was already on 50.0.2; `eval/harness` moved 49.0.0 → 50.0.2 in a full
  `uv lock --upgrade`. Under Deferred from 2026-09-21 until then.

- **h2** (MEDIUM, GHSA-6hr6-w5qg-qmwg) — `apps/server/uv.lock`. **Fixed 2026-11-05.** Patched at
  4.4.1, which a full `uv lock --upgrade` took (from 4.3.0). Under Deferred from 2026-09-21 until then.

- **mcp** (MEDIUM: GHSA-w4fh-qvv9-3v23, GHSA-5h93-6whr-6q8j, GHSA-rwrf-2pqf-9j8j and
  GHSA-84m7-p3x7-pcfv) — both Python trees and the `sandbox/` and `proto/worker/` exports.
  **Fixed 2026-11-05** by the same `uv lock --upgrade`: 1.28.1 / 1.29.0 → 1.30.0, the 1.x
  patch for all four, so the `<2` cap that keeps `claude-agent-sdk` working stays.

- **hpack** (MEDIUM, GHSA-8v8h-hg4w-mvq2) and **opentelemetry-api** (MEDIUM,
  GHSA-xcq7-p3pf-p88h) — `apps/server/uv.lock` only. **Fixed 2026-11-05** by the same
  `uv lock --upgrade`: hpack 4.1.0 → 4.2.0 (patched at 4.2.0) and opentelemetry-api
  1.44.0 → 1.45.2 (patched at 1.45.1).

- **The engine's production tree, a second time** — `packages/engine/mcp-server`.
  **Fixed 2026-11-03.** It had regressed to **8 advisories on `npm audit --omit=dev`
  (3 HIGH, 5 MODERATE)**, all transitive under `@modelcontextprotocol/sdk`: `zod`
  (`<4.6.6`, HIGH), `body-parser`, `@hono/node-server`, `hono`, `fast-uri`,
  `ip-address` and `qs`. Two moves cleared it:

  - **`npx npm@11.12.1 update`** bumped the SDK `^1.30.0` → 1.32.2, which carried
    `body-parser` → 2.4.0 (via `express` 5.3.0), `hono` → 4.13.16,
    `@hono/node-server` → 2.1.6, `fast-uri` → 3.1.9, `ip-address` → 10.7.6 and
    `qs` → 6.17.1 forward. It also cleared every dev-only finding except `tmp`:
    `node-forge` → 1.4.2 (past alert 240 / `GHSA-86w9-cpqp-85rv`, whose range is
    `<=1.4.0` — so despite a null `first_patched_version` in Dependabot, 1.4.2 is
    out of range), plus `vite`, `source-map-js`, `vitest` and `@vitest/mocker`.
  - **A nested `overrides` for `zod`.** `npm update` alone did **not** clear it:
    the dev-only `@anthropic-ai/mcpb` chain anchors a zod 3.x (mcpb depends on
    `zod@^3.25.67` directly) and every `zod-to-json-schema` peer tolerates 3.x, so
    npm deduped the SDK's zod *down* to a shared `3.25.76` — still inside the
    `<4.6.6` range, which has no 3.x patch. A nested override pins just the SDK's
    zod to `^4.6.6` (→ 4.6.7), leaving mcpb's dev-only 3.25.76 untouched:

        "overrides": { "@modelcontextprotocol/sdk": { "zod": "^4.6.6" } }

  Verified: `npm audit --omit=dev` → `found 0 vulnerabilities`; `npm ls --omit=dev`
  shows zod 4.6.7 / sdk 1.32.2 / body-parser 2.4.0; the lockfile is idempotent
  under the pinned `npm@11.12.1` (`check-engine-lockfile`); `make engine-test`
  (11123 tests) and the workspace typecheck green. Two small majors rode along:
  `@types/node` 20 → 22 (to match the Node 22 runtime) and `open` 10 → 11 — its
  one caller, the `open(authUrl)` call in `performLogin` (`src/auth/login.ts`),
  keeps the unchanged default import, open 11's `engines` is `node>=20`, and a
  desktop `dev/try-login.ts` launched a browser tab (CI cannot catch an `open`
  launch regression: the call is `.catch(() => {})` and nothing mocks it). What remains in the **full** `npm audit` is dev-only and
  Deferred (`tmp`, and mcpb's zod 3 copy).

- **The engine's entire production tree** — `packages/engine/mcp-server`.
  **Fixed 2026-09-08.** Went from **5 packages carrying 17 advisories** (npm's summary
  line says "5 vulnerabilities" because it counts *packages* and reports each one's
  worst severity) to `found 0 vulnerabilities` on `npm audit --omit=dev`. The five were
  `fast-uri` (4, all HIGH), `hono` (4), `undici` (5), `ip-address` (3) and
  `@hono/node-server` (1). Two moves did it:

  - **Dropped `cheerio`**, an unused production dependency. It was the sole root of
    `undici`, so removing it cleared five advisories permanently rather than rebasing
    them onto a newer version, and took 22 lockfile entries out of the shipped tree
    (128 → 106 non-dev packages). The `.mcpb` went 6,786,824 → 5,484,516 bytes, a
    19.19% reduction, both measured at base `07f1fd31d`.
    *Provenance, since a path-scoped `git log -S` gets this wrong:* `cheerio` was added
    **and used** by `20261a61b` (PR #67, wiki page fetching) — `wikiFetchPage.ts`
    imported `load` from it. It was orphaned by `44f40d6cf`, which switched the wiki
    tools to the pre-crawled markdown corpus. `371e5db55` (PR #293) only renamed
    `mcp-server/` → `packages/engine/mcp-server/` with 0 insertions and 0 deletions,
    which is why a `git log -S` scoped to the current path fingers it. Use
    `git log --follow -S` here.
  - **`npm audit fix --package-lock-only`** for the rest. Lockfile only, no
    `package.json` change beyond the `cheerio` line. `fast-uri` 3.1.5 → 3.1.7,
    `hono` 4.12.27 → 4.13.7, `ip-address` 10.2.0 → 10.7.0, `@hono/node-server`
    1.19.14 → 2.1.1, plus `qs` and `nanoid`. `es-object-atoms` and `hasown` moved as
    incidental re-resolution.

  **On the `@hono/node-server` major, and the deferral it replaces.** The entry removed
  from Deferred said "The patch is 2.0.5, i.e. a **major** bump". That was wrong when
  written: 1.19.15 shipped 2026-07-24 and 1.19.17 on 2026-07-27, both before the
  2026-07-31 deferral, and the advisory range is `<1.19.15`, so the fix existed inside
  the 1.x line. **@DallanQ ruled 2026-09-08** to take 2.1.1 anyway rather than pin 1.x,
  noting he had originally avoided the major because it broke something he no longer
  recalls, and asking that it be verified working. Verified on 2.1.1: production tree
  installs clean under `engine-strict=true`, `tsc` clean, 123 files / 2986 tests pass,
  the real `build/index.js` boots over stdio and serves all 48 tools then advertised with empty stderr (re-measured 2026-09-16 on this branch merged with `main`: `make mcpb` + `scripts/verify-mcpb.sh` boot the packed server and `tools/list` returns all 50, `build_external_search_url` and `sidecar_read` included),
  and `make mcpb` produces a working artifact. At the time hono was unreachable —
  `src/index.ts` constructed only `StdioServerTransport`, and hono is imported solely by
  the SDK's `streamableHttp` transport — and this entry said to revisit when the server
  grew an HTTP transport.
  **Revisited 2026-09-18 (search-agent prototype, D16):** it has one. `build/http.js`
  (`src/http.ts` → `src/http-server.ts`) constructs the SDK's
  `StreamableHTTPServerTransport`, so hono and `@hono/node-server` are reachable **via
  that entrypoint only**. The `.mcpb`'s `build/index.js` still constructs only
  `StdioServerTransport`, so the desktop path is as unreachable as before even though
  `build/http.js` rides along inside the pack. Installed and locked on that date: `hono`
  4.13.7 and `@hono/node-server` 2.1.1 (read from `node_modules/*/package.json`), both
  outside their advisory ranges — the node-server range is `<1.19.15`, and 4.13.7 is the
  version `npm audit fix` moved hono to (4.12.27 →) to clear its four — and
  `npm audit --omit=dev` is still `found 0 vulnerabilities`. **Revisit when** a hono or
  `@hono/node-server` advisory lands: today's exposure is one loopback-bound compose
  service (`apps/server/proto/tools/`), not a public listener.

- **fast-uri** (HIGH ×2) and **postcss** (HIGH) —
  `packages/engine/mcp-server`. Fixed 2026-07-31 by
  `npm update --package-lock-only fast-uri postcss` (npm 11.12.1, the
  `packageManager` pin). Four lockfile entries, no `package.json` change;
  `check-engine-lockfile` verified idempotent. **`fast-uri` ships** — it is a prod dep
  via `@modelcontextprotocol/sdk` → `ajv` and is bundled into the `.mcpb`. It was never
  the *only* one: the `@hono/node-server` entry that used to sit under Deferred said of
  itself "a prod dep that ships in the `.mcpb`", so the phrasing this entry carried —
  "the one finding in this file that ships" — was wrong when written.
  **Moved again 2026-09-08: 3.1.5 → 3.1.7.** Its advisory count is **four, all HIGH**,
  not the two recorded above: two SSRF (`GHSA-f65p-4m7j-42xc` malformed IPv6
  normalization, `GHSA-fph4-wmhf-6fwf` repeated hostname percent-decoding) and two host
  confusion (`GHSA-5jgf-p345-68v8` skipped IDN canonicalization, `GHSA-jqff-g426-hqxp`
  percent-encoded scheme normalization). Exploitability is still low, and the reason
  covers all four rather than only the SSRF pair: `ajv` uses it only to resolve
  `$id`/`$ref` in our own static tool schemas, never an attacker-supplied URL.

## Open

- **cross-spawn** (CRITICAL GHSA-ghv9-86vm-4v8m, HIGH GHSA-m6qr-m48x-3xhh and
  GHSA-w3gc-668g-rf8f, command and argument injection on Windows) —
  `packages/engine/mcp-server`, production: `cross-spawn@7.0.6` under
  `@modelcontextprotocol/sdk@1.32.2`, which asks for `^7.0.5`. Patched at 7.1.1
  (published 2026-11-28); 7.1.2 is inside the SDK's range, so the fix is a lockfile
  update. The SDK loads it only in `client/stdio.js`, the stdio *client* transport, and
  nothing in `src/` imports that, so neither shipped artifact runs it.

- **node-forge** (MODERATE GHSA-w4xr-hqv8-ch44, GHSA-j8rw-jp99-435v and
  GHSA-6cv4-p8m7-4r25; LOW GHSA-6889-vf6x-f3g5 and GHSA-w73w-hhm4-q25p) — dev-only,
  `node-forge@1.4.2` under `@anthropic-ai/mcpb@2.1.2`. `npm audit` reports a fix
  available.

## Deferred / no clean fix

**Check a deferral against publish dates.** A deferral can be wrong the day it is
written: compare the dependency's patched release date with the entry's own commit
date before trusting one (applied to every Deferred entry 2026-09-21, #2352).

- **zod** (HIGH GHSA-mrhx-c7xc-m3w5, memory exhaustion validating oversized
  constrained collections) — `packages/engine/mcp-server` only, the dev-only
  `zod@3.25.76` under `@anthropic-ai/mcpb`. **No clean fix available.** The
  advisory range is `<4.6.6` with no 3.x patch, and `@anthropic-ai/mcpb@2.1.2`
  depends on `zod@^3.25.67` directly, hard-pinning the 3.x line in its subtree.
  **The production copy is clear** — a nested `overrides` pins the SDK's zod to
  4.6.7 (see the engine-tree re-fix under Fixed); this remaining copy is reached only through
  `@anthropic-ai/mcpb`, a devDependency used solely to build the `.mcpb`, so
  `npm ci --omit=dev` never ships it. **Revisit when** `@anthropic-ai/mcpb` drops
  its direct `zod@^3.25.67` or bumps it past 4.6.6.

- **tmp** (HIGH GHSA-ph9p-34f9-6g65 + LOW GHSA-52f5-9888-hmc6, symlink /
  path-traversal write) — `packages/engine/mcp-server` only, via
  `@anthropic-ai/mcpb` → `@inquirer/prompts` → `@inquirer/editor` →
  `external-editor` → `tmp@0.0.33`. **No clean fix available.** We are already on
  the newest `@anthropic-ai/mcpb` (2.1.2), which pins `@inquirer/prompts@^6.0.1`;
  `external-editor@3.1.0` in turn requires `tmp@^0.0.33`, hard-pinning the 0.0.x
  line. Newer `@inquirer/editor` dropped `external-editor` for
  `@inquirer/external-editor` (no `tmp` at all), but the `^6.0.1` pin cannot reach
  it. An `overrides: {"tmp": "^0.2.7"}` would probably work — `fileSync` and
  `setGracefulCleanup` both survive into 0.2.x — but it is an untested API gamble
  across a package we only invoke to pack the extension.
  `@anthropic-ai/mcpb` is a devDependency used only to build the `.mcpb` desktop
  extension — `npm ci --omit=dev` means it is not shipped in the MCP server runtime
  or any deployed artifact.
  **Revisit when** `@anthropic-ai/mcpb` publishes a release that bumps the
  `@inquirer`/`tmp` chain.

## Automated dependency updates

`.github/dependabot.yml` was added 2026-07-31, in the same PR as the fixes above.
Until then GitHub raised security *alerts* from the dependency graph but nothing
opened routine version-update PRs — which is how 24 open alerts accumulated, most
of them a plain lockfile refresh that no upstream constraint was blocking. The
config covers **four ecosystems in five update blocks** — `npm` (the engine's
`package.json`), `github-actions` (`.github/workflows`), `docker` (both
Dockerfiles), and `uv` twice (`apps/server` and `eval/harness`, split so the
harness can carry its own `ignore` rules). Monthly, with minor/patch grouped into
one PR per ecosystem so majors are the ones that arrive individually.

That grouping *is* the safety mechanism, and it is worth stating why. Dependabot
has no semantic knowledge of this codebase — it reads version ranges, so it will
propose a major that typechecks and still breaks behavior (`mcp` 2.0.0 removing
`Server.list_tools` is exactly that shape). Grouping minor/patch means every
**major arrives as its own individual PR**, never buried in a batch. Read those,
especially for the engine's production dependencies, which ship inside the
`.mcpb`, and hardest of all for `@modelcontextprotocol/sdk` — same failure class
as the mcp break, and it ships.

The `docker` entry is deliberately narrow. Both Dockerfiles pin *floating* tags,
not digests, so it catches tag moves (`python:3.12` → `3.13`) and nothing else —
patch-level base-image CVEs land when upstream rebuilds the same tag, which a
rebuild picks up and Dependabot never sees. Pin by digest if that ever matters.

Three `ignore` rules protect load-bearing Python pins. Both uv trees cap mcp below 2
(`mcp>=1.29,<2` in `eval/harness/pyproject.toml`, `mcp>=1.28.1,<2` in
`apps/server/pyproject.toml`; PR #932: mcp 2.0.0 removed `Server.list_tools`, which
`claude_agent_sdk.create_sdk_mcp_server` calls), and each tree's entry ignores mcp
majors. The third is the exact `claude-agent-sdk==` pin in `eval/harness`, whose wheel
bundles the Claude Code CLI the lite runner drives; it is moved by hand, so every
version update to it is ignored. All three are scoped to `version-update:*`, so a genuine security
advisory on either package still opens a PR.

One known rough edge: `packages/engine/mcp-server` pins `npm@11.12.1` and
`check-engine-lockfile.yml` fails any PR whose lockfile that exact npm would
rewrite. Dependabot resolves with its own npm, so an engine PR can trip the gate
through no fault of the bump — check the branch out, run `npm install` under
11.12.1, commit the re-normalized lockfile. See the header comment in
`dependabot.yml`.

### Dependabot alert backlog

**`npm audit --omit=dev` and the Dependabot alert count answer different
questions, and this doc reconciles against the audits, with `.dependency.scope` as
the bridge.** `npm audit --omit=dev` can report zero for a tree while Dependabot
still lists `scope: development` alerts against it; both are correct — they measure
different things. The command to reconcile:

    gh api "/repos/PioneerAIAcademy/cowork-genealogy/dependabot/alerts?state=open&per_page=100" \
      --paginate -q '.[] | [.security_advisory.severity, .dependency.scope, .dependency.manifest_path, .dependency.package.name] | @tsv'

**Measured 2026-11-12 — 55 open alerts** (57 on 2026-11-09; 126 on 2026-11-05; 164
on 2026-11-03). 48 of them were on manifests since deleted: `pnpm-lock.yaml` (16),
the Research Viewer's `package.json` (12) and the worker's `requirements.txt` (20).
The manifests that remain carried:

| Manifest | Scope | Count | Packages |
|---|---|---|---|
| `packages/engine/mcp-server/package-lock.json` | development | 2 | tmp ×2 |
| `apps/server/proto/web/requirements.txt` | runtime | 1 | certifi (CRITICAL) |
| `apps/server/sandbox/requirements.txt` | runtime | 4 | mcp ×4 |

Ownership: the engine npm tree is `tmp ×2` (dev-only, Deferred); the two
`requirements.txt` exports are covered by the #4187 note below. Recount with the `gh`
command above rather than hand-merging.

**#4187 (the Python trees), 2026-11-05.** `uv lock --upgrade` in both trees, and the
three exports regenerated from `apps/server/uv.lock`, leave no locked version inside any
advisory range the public advisory database lists, and OSV's `querybatch` finds none
either. The reliable query lists every advisory for each package and leaves the version
test to you, against each `vulnerabilities[].vulnerable_version_range`:

    gh api --paginate "/advisories?ecosystem=pip&affects=<package>,<package>&per_page=100"

Do not add `@<version>` to `affects`: that form matches the advisory's recorded package
name case-sensitively. On 2026-11-05, `pyjwt@2.13.0` returned 4 of the 15 advisories
whose ranges cover 2.13.0, and missed every one recorded as `PyJWT` or `pyJWT`.

Against the table above, this clears the `sandbox/` row. `proto/web/`'s certifi
alert is on a version that export already left in #4207 (certifi 2026.10.23), so it
closes on the same rescan either way.
Alerts close when Dependabot rescans `main`. This is a per-version check, not the
recount the paragraph above asks for: the alert list needs repository security access,
which the triage role lacks (HTTP 403), so the next recount needs someone who has it.

*Previous measurements: 164 on 2026-11-03; 14 on 2026-09-21; 75 on 2026-09-10;
53 on 2026-08-23 (issue #1036); 24 before PR #1030.*
