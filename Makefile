# Hosted Genealogy Workbench — memorable build / run / deploy commands.
# Run `make help` for the menu. The genealogy engine (mcp-server/ + plugin/)
# stays npm-managed; the rest is the FastAPI server and its prototype tiers.
#
# On Windows without Git Bash or WSL: scripts/windows/README.md maps the
# developer targets to .bat wrappers. Change a recipe there too — the wrappers
# reimplement it rather than shelling out to make.

.DEFAULT_GOAL := help
SHELL := /bin/bash

# Source the Anthropic key (operator key) from this repo's eval/.env if present,
# so `make server-dev` / real-agent runs work without exporting it. Absolute
# ($(CURDIR)) so the grep still resolves after the `cd apps/server` below.
# Override by exporting ANTHROPIC_API_KEY yourself.
EVAL_ENV := $(CURDIR)/eval/.env

# ── Dependency stamps (make implicit prerequisites explicit) ─────
# Each run/test target depends on a stamp below instead of silently assuming the
# install/build was done by hand. A stamp rebuilds ONLY when its inputs change,
# so the steady state is a no-op — not a reinstall on every run. The stamps live
# under gitignored build output (node_modules / build), so they regenerate after
# a clean checkout. Python deps are NOT listed here: `uv run` auto-syncs the venv
# on every invocation, so the server/harness targets are already self-healing.
ENGINE_DIR    := packages/engine/mcp-server
ENGINE_BUILD  := $(ENGINE_DIR)/build/index.js
ENGINE_DEPS   := $(ENGINE_DIR)/node_modules/.make-installed

# Genealogy engine deps. Reinstall when the engine manifest/lockfile changes.
# Use `npm ci`: it installs exactly from the lockfile and never rewrites it, so
# builds can't dirty package-lock.json (some npm versions re-normalize the `libc`
# tags on rolldown's optional binaries). It hard-fails if package.json and the
# lockfile drift out of sync — run `npm install` in $(ENGINE_DIR) to re-sync.
#
# The symlink guard: in a linked worktree, node_modules is a symlink to the
# primary checkout's copy (scripts/link-worktree.sh), and `npm ci` deletes the
# existing install THROUGH that symlink before repopulating — gutting the
# shared copy for every other worktree at once (verified 2026-08-02: an
# interrupted run left the primary missing `open`, which disarmed the two
# packaging guard suites while everything else stayed green). A fresh worktree
# always trips this rule, too: checkout stamps package.json with the current
# time, which is newer than the shared stamp. Dropping the symlink first keeps
# the reinstall local — this worktree forks its own node_modules and the
# primary is never touched.
$(ENGINE_DEPS): $(ENGINE_DIR)/package.json $(ENGINE_DIR)/package-lock.json
	@if [ -L $(ENGINE_DIR)/node_modules ]; then \
	  echo "engine deps: node_modules is a symlink (linked worktree) — unlinking so npm ci installs locally instead of gutting the shared copy"; \
	  rm $(ENGINE_DIR)/node_modules; \
	fi
	cd $(ENGINE_DIR) && npm ci
	@touch $@

# Genealogy engine build. Real-agent LOCAL runs fork this compiled entrypoint
# (`node <ENGINE_BUILD>`); without it the agent loses every genealogy tool.
# Rebuild when the engine TypeScript source or its deps change. (E2B does NOT
# need this — the genealogy-agent image bakes its own engine; see server-e2b.)
$(ENGINE_BUILD): $(ENGINE_DEPS) $(shell find $(ENGINE_DIR)/src -type f 2>/dev/null)
	cd $(ENGINE_DIR) && npm run build

.PHONY: engine-build
engine-build: $(ENGINE_BUILD) ## Build the genealogy engine (mcp-server) — real-agent local runs need it

.PHONY: help
help: ## Show this menu
	@grep -hE '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) \
	  | sort | awk 'BEGIN{FS=":.*?## "}{printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

# ── Setup ────────────────────────────────────────────────────────
.PHONY: install
install: server-install $(ENGINE_BUILD) ## Install EVERYTHING: server venv, engine build, git hooks
	@# Leading `-`: a clone whose hooks belong to other tooling makes install-hooks
	@# exit 1 by design (it refuses to clobber). That must not fail the whole
	@# install — it just means this clone opts out and uses `make worktree-link`
	@# by hand. Wired in because the hook being absent is silent until it costs a
	@# run: a worktree without eval/.env has no ANTHROPIC_API_KEY, so every
	@# positive test in a harness run fails on a judge error after the suite has
	@# already been paid for.
	-@$(MAKE) --no-print-directory install-hooks
	@echo "✓ install complete (server venv + engine build + git hooks)"

.PHONY: server-install
server-install: ## Create the server venv and install FastAPI deps (uv)
	cd apps/server && uv sync

# Wipe every node_modules (and the .make-installed stamps inside them) so the
# next install is from scratch. Needed after a Node version change: npm
# won't rebuild native modules (vitest/rolldown/esbuild bindings) compiled for
# the old ABI against an unchanged lockfile, so they fail at *test* time. The
# Python venvs are left alone — `uv run` re-syncs them automatically.
.PHONY: clean-deps
clean-deps: ## Remove all node_modules (force a from-scratch install; use after a Node upgrade)
	rm -rf $(ENGINE_DIR)/node_modules
	# Leftovers of the trees #4984 Part 1 deleted: untracked installs and build output.
	rm -rf node_modules apps/web apps/electron apps/mcp-viewer packages/schema packages/viewer-ui eval/app .turbo
	@echo "✓ node_modules removed — run 'make install' (or 'make reinstall')"

# `install` must run as a sub-make AFTER clean-deps, not as a sibling
# prerequisite: make reads the .make-installed stamp timestamps once at startup,
# so a single `reinstall: clean-deps install` would still see the (now-deleted)
# stamps as up-to-date and skip the engine install. The recursive call re-evaluates
# them post-clean. The Node and npm check runs first, as its own recipe line, so
# a version the installs would refuse stops this before anything is deleted (a
# prerequisite would be unordered under -j).
.PHONY: reinstall
reinstall: ## Clean every node_modules, then install EVERYTHING from scratch (the safe path after a Node upgrade)
	node scripts/check-node-floor.mjs
	$(MAKE) clean-deps
	$(MAKE) install

# ── Worktrees ────────────────────────────────────────────────────
# Git worktrees don't share gitignored files, so a freshly-added worktree lacks
# the shared secrets (eval/.env) and installed deps (node_modules). This links
# the secrets and the npm-managed engine to the primary worktree's copies.
# `install-hooks` makes new
# worktrees do this on `git worktree add`; `worktree-link` does it for an
# existing one. Neither builds the engine — `make harness-test` does.
.PHONY: worktree-link
worktree-link: ## Link shared gitignored files (secrets, engine node_modules) from the primary worktree
	@bash scripts/link-worktree.sh

# Install our shared git hooks into the shared .git/hooks (covers every worktree
# of this clone): post-checkout auto-links shared files into new worktrees.
# Opt-in and per-clone: it touches only local .git state, never core.hooksPath,
# so it can't disable husky/other hook tooling and is invisible to teammates who
# don't run it. Refuses to clobber a hook that isn't ours.
#
# We copy scripts/git-hooks/shim.sh (a stub that re-execs the tracked hook)
# rather than symlink the hook itself, so InstallHooks.bat can do the identical
# thing on Windows, where file symlinks need admin rights. See shim.sh for why.
# Keep the two installers in step.
#
# The `rm -f` before `cp` is load-bearing, not tidiness: upgrading from the old
# symlink install, `cp` would follow the symlink and write the shim straight into
# the tracked scripts/git-hooks/<hook> it points at.
.PHONY: install-hooks
install-hooks: ## Install shared git hooks (post-checkout) — opt-in, per-clone
	@common=$$(git rev-parse --path-format=absolute --git-common-dir); \
	 main=$$(dirname "$$common"); \
	 shim="$$main/scripts/git-hooks/shim.sh"; \
	 [ -f "$$shim" ] || { echo "install-hooks: $$shim not found — check out a branch that has it." >&2; exit 1; }; \
	 mkdir -p "$$common/hooks"; \
	 for hook in post-checkout; do \
	   dst="$$common/hooks/$$hook"; \
	   if [ -e "$$dst" ] || [ -L "$$dst" ]; then \
	     if [ ! -L "$$dst" ] && ! grep -q 'cowork-genealogy managed hook shim' "$$dst" 2>/dev/null; then \
	       echo "install-hooks: $$dst already exists and is not ours — not overwriting. Merge manually." >&2; exit 1; \
	     fi; \
	     rm -f "$$dst"; \
	   fi; \
	   cp "$$shim" "$$dst"; \
	   chmod +x "$$dst"; \
	   echo "✓ installed $$hook hook -> $$dst"; \
	 done

# ── Dev (the hosted alpha's control plane; its web client was removed) ──
.PHONY: dev
dev: ## Print how to run the full local POC
	@echo "Real agent + FamilySearch login (needs keys): make server   # FastAPI control plane on :1837"
	@echo "Zero-setup mock path (no keys):             make server-mock"

.PHONY: server-mock
server-mock: ## MOCK agent, dev-login, local sandboxes, :8000 — zero setup, no keys
	# Pin the dev-friendly values so a .env kept for server/server-e2b (real FS,
	# SANDBOX_PROVIDER=e2b) doesn't leak into this zero-setup target:
	#  - FAMILYSEARCH_WEB_ENABLED=false → the FS front door is off, so /auth/config
	#    offers dev-login (any email, no allowlist) and the agent runs in mock mode;
	#  - SANDBOX_PROVIDER=local → sessions run locally, no E2B key needed.
	cd apps/server && AGENT_MODE=mock SANDBOX_PROVIDER=local \
	  FAMILYSEARCH_WEB_ENABLED=false \
	  uv run uvicorn app.main:app --reload --port 8000

.PHONY: server-dev
server-dev: $(ENGINE_BUILD) ## REAL agent, dev-login (no FamilySearch), :8000 — needs ANTHROPIC_API_KEY
	# engine-build prereq: the real agent forks `node <packages/engine/mcp-server/build/index.js>`.
	# Key is sourced from $$ANTHROPIC_API_KEY, else this repo's eval/.env (EVAL_ENV).
	# Pin the same dev-friendly values as `server-mock` (local provider, dev-login,
	# FS front door off) so .env kept for the server/e2b targets doesn't leak in here.
	cd apps/server && AGENT_MODE=real SANDBOX_PROVIDER=local \
	  FAMILYSEARCH_WEB_ENABLED=false \
	  ANTHROPIC_API_KEY="$${ANTHROPIC_API_KEY:-$$(grep -E '^ANTHROPIC_API_KEY=' $(EVAL_ENV) | cut -d= -f2-)}" \
	  uv run uvicorn app.main:app --reload --port 8000

.PHONY: server
server: $(ENGINE_BUILD) ## REAL agent + FamilySearch login, local sandboxes, :1837 — the default
	# Forces the local provider + WS relay (E2B has no local runtime; this isolates
	# the OAuth layer). FAMILYSEARCH_WEB_ENABLED is forced on so FamilySearch is the
	# only app login (no dev-login), with the client id from the bundled
	# packages/engine/mcp-server/config/familysearch.json. The token from that one login is injected
	# into every sandbox this user creates. AGENT_MODE comes from .env; engine-build
	# prereq: with AGENT_MODE=real the agent forks the local engine.
	cd apps/server && \
	  PUBLIC_URL=http://127.0.0.1:1837 WEB_ORIGIN=http://127.0.0.1:5173 \
	  SANDBOX_PROVIDER=local REALTIME=local_ws FAMILYSEARCH_WEB_ENABLED=true \
	  uv run uvicorn app.main:app --reload --host 127.0.0.1 --port 1837

.PHONY: db-reset
db-reset: ## Wipe the local SQLite DB + sandbox dirs (POC drop/recreate; schema rebuilds on next server start)
	# After a model/schema change the on-disk SQLite DB drifts — create_all() never
	# ALTERs existing tables, so list/create can 500 with "no such column: …". Wipe
	# the local data and let init_db() rebuild it fresh on the next server start.
	# SAFE: touches only .workbench-data/ (local POC); Neon/prod is unaffected.
	rm -f .workbench-data/workbench.db
	rm -rf .workbench-data/sandboxes/*
	@echo "✓ local DB + sandbox dirs reset — (re)start the server to recreate the schema"

# Internal guard (a server-e2b prerequisite, NOT run directly — so no `## ` help
# line): verifies the required keys are present.
.PHONY: e2b-preflight
e2b-preflight:
	@test -f apps/server/.env || { echo "ERROR: apps/server/.env is missing (needs E2B_API_KEY + ANTHROPIC_API_KEY)." >&2; exit 1; }
	@grep -qE '^E2B_API_KEY=.'       apps/server/.env || { echo "ERROR: E2B_API_KEY is not set in apps/server/.env."       >&2; exit 1; }
	@grep -qE '^ANTHROPIC_API_KEY=.' apps/server/.env || { echo "ERROR: ANTHROPIC_API_KEY is not set in apps/server/.env." >&2; exit 1; }

.PHONY: server-e2b
server-e2b: e2b-preflight ## E2B sandboxes + REAL agent + FamilySearch login, :1837
	# Full live-test path: SANDBOX_PROVIDER=e2b boots the genealogy-agent image's
	# in-sandbox WS server per session; the browser connects to it directly via
	# /connect's {wssUrl, token}. AGENT_MODE/ANTHROPIC_API_KEY are injected into the
	# No local engine build needed — the image bakes the engine. Unlike `make
	# deploy`, this target does NOT rebuild the image: it runs whatever is baked
	# into the template it resolves, so after changing in-sandbox code build a dev
	# template first (E2B_TEMPLATE_NAME=genealogy-agent-dev make sandbox-image) and
	# point at it with E2B_TEMPLATE=genealogy-agent-dev.
	cd apps/server && \
	  PUBLIC_URL=http://127.0.0.1:1837 WEB_ORIGIN=http://127.0.0.1:5173 \
	  SANDBOX_PROVIDER=e2b AGENT_MODE=real REALTIME=local_ws FAMILYSEARCH_WEB_ENABLED=true \
	  uv run uvicorn app.main:app --reload --host 127.0.0.1 --port 1837

# `cd … && pwd` rather than abspath: Cowork project folders often hold spaces.

# ── Quality / tests ──────────────────────────────────────────────
.PHONY: test-all
test-all: ## Run EVERY check before a PR: server + engine + eval harness. Alias for scripts/test.sh
	# One command, one contract. scripts/test.sh owns the implementation
	# because it reports every failure instead of stopping at the first.
	# Everything it runs is offline and deterministic — keep it that way; a
	# gate slow enough to skip is a gate nobody runs.
	#
	# Invoked as `bash scripts/test.sh`, not bare. Relying on the shebang makes
	# make resolve the script itself, which fails on a repo path containing
	# spaces — `bash: C:\Users\RUKN: No such file or directory` — so the
	# documented pre-PR gate was unrunnable for anyone whose checkout sits under
	# a spaced path (a Windows default, e.g. OneDrive\Desktop\New folder).
	bash scripts/test.sh

.PHONY: test
test: ## Quick loop: server tests (a subset of test-all)
	$(MAKE) server-test

.PHONY: server-test
server-test: ## Control-plane tests — apps/server (FastAPI, pytest; uv auto-syncs the venv)
	cd apps/server && uv run pytest -q

.PHONY: hooks-test
hooks-test: ## Repo-tooling hooks — scripts/claude-hooks (stdlib python3, no venv, no install)
	# The issue-filing gate fails open by design, so a broken regex stops the
	# prompt without stopping anything else: the filing goes through ungated and
	# nothing looks wrong. This is the only thing that notices.
	python3 scripts/claude-hooks/test-gate-issue-create.py

# ── Prototype web tier and tool server (apps/server/proto/) ─────
# postgres :5434 (5433 is the P1 probe's p1-postgres), minio :9000/:9001, elasticmq :9324
# (the queue the web tier still enqueues on), the schema one-shot, web :8085 and tools :8787.
# proto-up waits in a second call that names the long-running services only:
# `up --wait` on the whole stack exits 1 the moment the minio-init or migrate one-shot
# exits 0 (Compose v5.1.4).
PROTO_COMPOSE := docker compose -f apps/server/proto/docker-compose.yml
PROTO_PG_DSN ?= postgresql://postgres:proto@localhost:5434/proto

.PHONY: proto-up
proto-up: $(ENGINE_DEPS) ## Prototype stack: build + start postgres/minio/elasticmq/web/tools and wait for health (then `make proto-grant` once per stack)
	$(PROTO_COMPOSE) up -d --build && \
	  $(PROTO_COMPOSE) up -d --wait postgres minio elasticmq web tools

.PHONY: proto-down
proto-down: ## Prototype stack: stop it and drop its volumes (the next up's migrate one-shot re-applies the schema)
	$(PROTO_COMPOSE) down -v --remove-orphans

# U9: proto/migrate.py, the schema's one applier, from the host venv against the compose
# postgres -- what the stack's `migrate` one-shot runs at every up. ARGS=--status reports
# the ledger's level and runs no DDL (exit 3 when it is not current).
.PHONY: proto-migrate
proto-migrate: ## U9: apply the pending apps/server/proto/sql/*.sql to the compose postgres (ARGS=--status: report only, no DDL)
	$(PROTO_COMPOSE) up -d --wait postgres
	cd apps/server && MIGRATE_PG_DSN=$(PROTO_PG_DSN) uv run python proto/migrate.py $(ARGS)

.PHONY: proto-logs
proto-logs: ## Prototype stack: follow the logs (SERVICE=web to narrow)
	$(PROTO_COMPOSE) logs -f $(SERVICE)

# U7: proto/enqueue.py signs SigV4. These host-venv recipes sign with a dummy static pair
# (elasticmq ignores signatures), so they never read ~/.aws or probe IMDS.
PROTO_SQS_ENV := GENEALOGY_SQS_ACCESS_KEY=x GENEALOGY_SQS_SECRET_KEY=x

.PHONY: proto-test
proto-test: ## Prototype offline tests: compose/conf/schema shape, the web tier, grants, migrations
	cd apps/server && uv run pytest -q tests/test_proto_config.py tests/test_proto_enqueue.py tests/test_proto_web.py tests/test_proto_feedback.py tests/test_proto_auth.py tests/test_proto_admission.py tests/test_proto_admission_pg.py tests/test_proto_pages.py tests/test_proto_pool.py tests/test_proto_pool_pg.py tests/test_proto_grants.py tests/test_proto_grants_pg.py tests/test_proto_migrate.py tests/test_proto_migrate_pg.py tests/test_proto_queue_pg.py tests/test_proto_projects_pg.py tests/test_proto_delete_pg.py tests/test_proto_feedback_pg.py tests/test_proto_blob_routes_aws.py tests/test_proto_job_state_pg.py tests/test_proto_project_blobs.py tests/test_proto_blobs_pg.py tests/test_proto_pg_credentials.py tests/test_proto_pg_credentials_pg.py tests/test_proto_openrouter.py tests/test_proto_openrouter_pg.py tests/test_proto_connector_auth.py tests/test_proto_connector_auth_pg.py tests/test_malachi_user_admin_pg.py

# U3: the grant-lock tests against real Postgres -- the lock semantics are the point, and no
# fake can prove pg_try_advisory_lock. U9's migration runner the same way: its lock, its
# ledger and its races. The web tier's queue, delete and retention against real Postgres
# too. A fresh database per test or module, dropped at teardown.
# CI runs the same files against a postgres:16 container (server-tests.yml).
.PHONY: proto-grants-test
proto-grants-test: ## U3 + U9: the grant-lock interleavings, the migration runner and the web tier's Postgres paths against the compose postgres (real advisory locks)
	npm --prefix packages/engine/mcp-server run build
	$(PROTO_COMPOSE) up -d --wait postgres
	cd apps/server && PROTO_TEST_PG_DSN=postgresql://postgres:proto@localhost:5434/postgres uv run pytest -q tests/test_proto_grants_pg.py tests/test_proto_admission_pg.py tests/test_proto_pool_pg.py tests/test_proto_migrate_pg.py tests/test_proto_queue_pg.py tests/test_proto_projects_pg.py tests/test_proto_delete_pg.py tests/test_proto_feedback_pg.py tests/test_proto_blobs_pg.py tests/test_proto_pg_credentials_pg.py tests/test_proto_openrouter_pg.py tests/test_proto_connector_auth_pg.py tests/test_malachi_user_admin_pg.py

# U3: store an encrypted FamilySearch grant for the dev-login patron (EMAIL, default
# dev@localhost): a PKCE sign-in on the dev key through a
# loopback listener on 127.0.0.1:1837, the dev key's only registered redirect. A second
# sign-in, so it does not revoke the desktop login. Prints no token. After `make proto-up`
# (its migrate one-shot applies 009), and again after a `proto-down -v`.
.PHONY: proto-grant
proto-grant: ## U3: sign in on the dev key and store the dev-login patron's grant (EMAIL=…); once per stack, after proto-up
	cd apps/server && uv run python proto/grant.py $(if $(EMAIL),--email '$(EMAIL)',) --pg-dsn $(PROTO_PG_DSN)

# The tier runs in compose as `web` (:8085). proto-web runs it from the venv against the
# compose postgres/elasticmq instead.
.PHONY: proto-web
proto-web: ## D11–12 web tier from the venv on :8085, against the compose postgres + elasticmq (a migrated database: make proto-migrate)
	cd apps/server && PG_DSN=$(PROTO_PG_DSN) QUEUE_URL=http://localhost:9324/000000000000/turns DEV_LOGIN=true \
	  GENEALOGY_S3_ENDPOINT=http://localhost:9000 GENEALOGY_S3_BUCKET=projects \
	  GENEALOGY_S3_ACCESS_KEY=proto GENEALOGY_S3_SECRET_KEY=protoproto \
	  $(PROTO_SQS_ENV) uv run python proto/web/app.py

# ── Search-agent prototype: D6–8 PgS3ProjectStore (packages/engine/mcp-server/src/store/) ─────
# The Postgres+S3 ProjectStore's conformance suite needs only postgres, minio and the
# bucket one-shot — no queue or web tier. Same two-call shape as
# proto-up: `--wait` on the one-shot exits 1 the moment it finishes, so the wait
# names the two long-running services; the suite creates the bucket itself if the
# one-shot has not finished by the time it starts. The schema (U9: no initdb) comes from
# migrate.py run from the host venv, so no image is built for it.
.PHONY: proto-up-store
proto-up-store: ## D6–8 store: start postgres + minio (+ the bucket one-shot), wait for health, and migrate the schema
	$(PROTO_COMPOSE) up -d postgres minio minio-init
	$(PROTO_COMPOSE) up -d --wait postgres minio
	cd apps/server && MIGRATE_PG_DSN=$(PROTO_PG_DSN) uv run python proto/migrate.py

# Two arms. Static: the MinIO keys as GENEALOGY_S3_* (via PROTO_S3_*), with any exported
# AWS_* keys unset so they cannot mask it. Keyless (U8): PROTO_S3_KEYLESS=1, the MinIO keys
# as AWS_* and also as PROTO_S3_* (so a helper that stopped dropping them goes red), and
# ~/.aws, SSO and instance metadata isolated, so the SDK default chain's environment
# provider is the only way the store can sign.
.PHONY: proto-store-test
proto-store-test: proto-up-store ## D6–8 store: PgS3ProjectStore conformance + Postgres-specific cases against the compose postgres/minio
	cd $(ENGINE_DIR) && env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY \
	  PROTO_PG_DSN=$(PROTO_PG_DSN) PROTO_S3_ENDPOINT=http://localhost:9000 \
	  PROTO_S3_BUCKET=projects PROTO_S3_ACCESS_KEY=proto PROTO_S3_SECRET_KEY=protoproto \
	  npx vitest run tests/store/pg-s3-project-store.test.ts tests/http/http-server-pg.test.ts tests/store/pg-routing-store.test.ts tests/store/s3-orphan-sweep.test.ts tests/store/pg-credentials.test.ts
	cd $(ENGINE_DIR) && env -u AWS_PROFILE -u AWS_SESSION_TOKEN \
	  PROTO_PG_DSN=$(PROTO_PG_DSN) PROTO_S3_ENDPOINT=http://localhost:9000 PROTO_S3_BUCKET=projects \
	  PROTO_S3_KEYLESS=1 PROTO_S3_ACCESS_KEY=proto PROTO_S3_SECRET_KEY=protoproto \
	  AWS_ACCESS_KEY_ID=proto AWS_SECRET_ACCESS_KEY=protoproto \
	  AWS_SHARED_CREDENTIALS_FILE=/nonexistent AWS_CONFIG_FILE=/nonexistent AWS_EC2_METADATA_DISABLED=true \
	  npx vitest run tests/store/pg-s3-project-store.test.ts tests/http/http-server-pg.test.ts tests/store/pg-routing-store.test.ts tests/store/s3-orphan-sweep.test.ts

# U15: the whole engine suite with every tool's project I/O on PgS3ProjectStore
# (PROTO_STORE=pg: tests/setup/proto-store.ts installs tests/helpers/pg-routing-store.ts),
# failing on any skipped test, then
# proto-store-test's keyless arm. CI's twin is engine-tests.yml's vitest-pg job.
# Static keys, with exported AWS_* unset as above.
.PHONY: engine-test-pg
engine-test-pg: proto-up-store $(ENGINE_DEPS) ## U15: engine vitest suite on the Postgres/S3 store (compose postgres/minio), nothing may skip
	cd $(ENGINE_DIR) && env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY PROTO_STORE=pg \
	  PROTO_PG_DSN=$(PROTO_PG_DSN) PROTO_S3_ENDPOINT=http://localhost:9000 \
	  PROTO_S3_BUCKET=projects PROTO_S3_ACCESS_KEY=proto PROTO_S3_SECRET_KEY=protoproto \
	  npm test
	$(MAKE) proto-store-test

.PHONY: engine-test
engine-test: $(ENGINE_DEPS) ## Genealogy engine tests — packages/engine/mcp-server (vitest)
	cd $(ENGINE_DIR) && npm test

.PHONY: engine-smoke-stdio
engine-smoke-stdio: $(ENGINE_BUILD) ## Drive the built engine over stdio and call every offline tool once (no FamilySearch login needed)
	cd $(ENGINE_DIR) && npx tsx dev/smoke-stdio.ts

# D16 transport smoke: every advertised tool but the three auth exclusions, over Streamable
# HTTP. build/http.js has no file root: it binds a PgS3ProjectStore per request from the
# X-Genealogy-Project-Id header, so both arms need the compose postgres + minio and the
# smoke passes one fresh project id (SMOKE_PROJECT_ID overrides it) with the anchor
# /project as every call's projectPath. Default: build/http.js on a free loopback port for
# the duration of the run, killed by the trap on every exit path, with the compose store's
# GENEALOGY_* values. BASE=http://127.0.0.1:8787 runs the same smoke against the compose `tools`
# service instead (proto-drive's BASE= switch), whose config.json is {"hosted": true}. The
# tool server admits a project request only for the bearer stamped on an open turn of that
# project (U4), so both arms pass --pg-dsn and the smoke seeds (then deletes) a stamped
# turns row there: PROTO_PG_DSN, or NODE_PG_DSN (URL form, for node-postgres) on the BASE= arm. Both arms print the per-table
# psql counts for the project id, even when the smoke fails; the target's exit status is
# the smoke's.
SMOKE_PROJECT_ID ?=
# A caller that brings its own postgres + minio (the engine-smoke-http CI job,
# which reuses the vitest-pg stack) sets SMOKE_STACK_DEP= to drop the compose
# prerequisite, SMOKE_PG_CONTAINER to its own container name, and
# SMOKE_OFFLINE_ONLY=1 to run just the SmokeStep.offline rows. Defaults keep a
# developer's `make engine-smoke-http` exactly as it was.
SMOKE_STACK_DEP ?= proto-up-store
SMOKE_PG_CONTAINER ?= proto-postgres
SMOKE_OFFLINE_ONLY ?=
smoke_offline_flag = $(if $(filter 1 true yes on,$(SMOKE_OFFLINE_ONLY)),--offline-only,)
# The connector arm (self-hosted beta E1). On by default for a developer run --
# it is what the card's done-when exercises -- and SMOKE_CONNECTOR=0 turns it
# off for a tools tier with no encryption key. Same truthiness idiom.
SMOKE_CONNECTOR ?= 1
smoke_connector_flag = $(if $(filter 1 true yes on,$(SMOKE_CONNECTOR)),--connector,)
# One fresh id per run unless SMOKE_PROJECT_ID names one. Shell, not $(shell): a make-time
# uuid would be fixed for the whole invocation, including `make -n`.
smoke_http_id = id="$(SMOKE_PROJECT_ID)"; [ -n "$$id" ] || id="smoke-$$(node -e 'console.log(crypto.randomUUID())')"; echo "SMOKE_PROJECT_ID=$$id"
# Guarded: these two docker execs sit in a ;-joined recipe that continues to
# `exit $$status`, so a wrong container name would print to stderr and the
# per-table counts would simply vanish from a failing log with nothing saying
# why. Naming the empty case is the point -- SMOKE_PG_CONTAINER= reads like the
# two neighbouring knobs, which genuinely do take empty.
smoke_http_pg_counts = { [ -n "$(SMOKE_PG_CONTAINER)" ] || { echo "engine-smoke-http: SMOKE_PG_CONTAINER is empty; it names a container and has no empty form (the postgres counts were skipped)" >&2; false; }; } && docker exec $(SMOKE_PG_CONTAINER) psql -U postgres proto -c \
	    "SELECT 'projects' AS tbl, count(*) FROM projects WHERE project_id = '$$id' \
	     UNION ALL SELECT 'documents', count(*) FROM documents WHERE project_id = '$$id' \
	     UNION ALL SELECT 'blobs', count(*) FROM blobs WHERE project_id = '$$id' \
	     UNION ALL SELECT 'staging', count(*) FROM staging WHERE project_id = '$$id' \
	     UNION ALL SELECT 'turns (0: seeded row deleted)', count(*) FROM turns WHERE project_id = '$$id'"; \
	  docker exec $(SMOKE_PG_CONTAINER) psql -U postgres proto -c \
	    "SELECT name, version, updated_at FROM documents WHERE project_id = '$$id' ORDER BY name"

.PHONY: engine-smoke-http
engine-smoke-http: $(ENGINE_BUILD) $(SMOKE_STACK_DEP) ## Drive the built engine over Streamable HTTP against the compose postgres + minio and call every tool but the three auth exclusions (BASE=http://127.0.0.1:8787 runs against the compose tools service; SMOKE_PROJECT_ID overrides the fresh id; SMOKE_OFFLINE_ONLY=1 runs only the rows needing no network or credentials, as CI does; SMOKE_STACK_DEP= skips proto-up-store for a caller bringing its own stack; SMOKE_PG_CONTAINER=<name> names that stack's postgres)
ifdef BASE
	@$(smoke_http_id); status=0; \
	  ( cd $(ENGINE_DIR) && npx tsx dev/smoke-http.ts --base '$(BASE)' --project-id "$$id" --project-path /project $(smoke_offline_flag) $(smoke_connector_flag) --pg-dsn '$(or $(NODE_PG_DSN),$(PROTO_PG_DSN))' ) || status=$$?; \
	  $(smoke_http_pg_counts); \
	  exit $$status
else
	@$(smoke_http_id); status=0; \
	  cd $(ENGINE_DIR) || exit 1; \
	  port=$$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'); \
	  GENEALOGY_PG_DSN=$(PROTO_PG_DSN) GENEALOGY_S3_ENDPOINT=http://localhost:9000 \
	    FS_TOKEN_ENC_KEY="$$FS_TOKEN_ENC_KEY" OAUTH_ISSUER="$$OAUTH_ISSUER" \
	    GENEALOGY_S3_BUCKET=projects GENEALOGY_S3_ACCESS_KEY=proto GENEALOGY_S3_SECRET_KEY=protoproto \
	    GENEALOGY_ANCHOR_PATH=/project \
	    node build/http.js --host 127.0.0.1 --port $$port & pid=$$!; \
	  trap 'kill $$pid 2>/dev/null; wait $$pid 2>/dev/null' EXIT; \
	  for i in $$(seq 1 30); do kill -0 $$pid 2>/dev/null || break; curl -sf --max-time 0.5 "http://127.0.0.1:$$port/healthz" >/dev/null && break; sleep 0.5; done; \
	  curl -sf --max-time 2 "http://127.0.0.1:$$port/healthz" >/dev/null || { echo "engine-smoke-http: build/http.js did not answer /healthz on :$$port within 30 s" >&2; exit 1; }; \
	  npx tsx dev/smoke-http.ts --base "http://127.0.0.1:$$port" --project-id "$$id" --project-path /project $(smoke_offline_flag) $(smoke_connector_flag) --pg-dsn '$(PROTO_PG_DSN)' || status=$$?; \
	  $(smoke_http_pg_counts); \
	  exit $$status
endif

# $(ENGINE_BUILD) is a real prerequisite here, not a convenience. The mock MCP
# server (eval/harness/harness/mock_mcp.py) shells out to the COMPILED build/
# for its live tool handlers and for the production tool catalog, so part of
# this suite genuinely executes build/**. CI already builds before running the
# same pytest (.github/workflows/eval-harness-tests.yml); only this target and
# scripts/test.sh were missing it.
#
# build/ is gitignored, so a freshly-added worktree has none — and
# link-worktree.sh deliberately does NOT link it (each worktree must compile its
# own src/, or a branch would silently test another branch's build). Without the
# prereq the run failed inside test_mock_mcp.py on "AssertionError: staging must
# still happen": a missing build wearing the costume of a code regression.
# Python deps still need no stamp — `uv run` auto-syncs the venv.
.PHONY: harness-test
harness-test: $(ENGINE_BUILD) ## Eval harness tests — eval/harness (pytest; uv auto-syncs the venv)
	cd eval/harness && uv run pytest -q

.PHONY: harness-lint
harness-lint: ## Undefined-name check for eval/harness (ruff F821 — catches a dangling reference left by a merge)
	cd eval/harness && uv run ruff check . ../../.claude/skills

.PHONY: e2e-preflight
e2e-preflight: ## Check a machine is ready to run e2e tests (FS login, built server, API key, deps, live MCP connection, live FS search ~60s)
	cd eval/harness && uv run python -m e2e.preflight

.PHONY: e2e-login
e2e-login: $(ENGINE_DEPS) ## Log in to FamilySearch (opens a browser; token lasts ~24h, shared by all e2e runs)
	# Runs the same OAuth flow as the `login` MCP tool using the bundled
	# client ID, so you don't have to open a Claude session to log in.
	# Login is host-global and ~24h-lived — a once-per-day act, not per run.
	cd $(ENGINE_DIR) && npx tsx dev/e2e-login.ts

# ── The malachi stack (apps/server/proto/malachi/) ──
# Run on the host from a plain clone: no prerequisite here touches node or uv. README.md there
# has the bring-up order. Make hands command-line variables to malachi.sh as environment.
MALACHI_ENV ?= $(HOME)/.config/genealogy-beta/env
MALACHI_PROJECT ?= genealogy-beta
MALACHI := MALACHI_ENV="$(MALACHI_ENV)" MALACHI_PROJECT="$(MALACHI_PROJECT)" apps/server/proto/malachi/malachi.sh

.PHONY: malachi-up
malachi-up: ## Build and start the stack, the edge last; EDGE=off leaves port 8006 free
	$(MALACHI) up

.PHONY: malachi-check
malachi-check: ## Health, routes, deployed sha, disk, and tool calls signed in as the env file's CHECK_EMAIL: [BASE_URL=] [EDGE=off] [PUBLIC=1] [REACH=1]
	$(MALACHI) check

.PHONY: malachi-logs
malachi-logs: ## One service's recent log: SERVICE= [TAIL=200] [FOLLOW=1]
	$(MALACHI) logs

# A Make recipe, not a script function: the checkout replaces malachi.sh, and a running bash
# reads its script as it goes. Each $(MAKE) reads the checked-out Makefile.
.PHONY: malachi-deploy
malachi-deploy: ## Deploy a commit: REF=<sha>, a clean tree, then up and check
	@test -n "$(REF)" || { echo "malachi-deploy: REF=<sha> is required" >&2; exit 2; }
	@printf '%s' "$(REF)" | grep -Eq '^[0-9a-f]{7,40}$$' || { echo "malachi-deploy: REF must be a sha; a branch name reads this clone's stale copy" >&2; exit 2; }
	@test -z "$$(git status --porcelain)" || { echo "malachi-deploy: the tree is not clean" >&2; exit 1; }
	git fetch origin
	git checkout --detach "$(REF)"
	$(MAKE) malachi-up
	$(MAKE) malachi-check

.PHONY: malachi-backup
malachi-backup: ## Dump Postgres and mirror MinIO to DATA_DIR/backups/<UTC> [KEEP=14; under 14 needs CONFIRM=yes]
	$(MALACHI) backup

.PHONY: malachi-restore-check
malachi-restore-check: ## Restore the newest backup into a scratch database and check its objects [BACKUP=<name>]
	$(MALACHI) restore-check

.PHONY: malachi-restore
malachi-restore: ## Load a backup into a wiped stack: CONFIRM=yes [BACKUP=<name>], then malachi-up
	$(MALACHI) restore

.PHONY: malachi-export
malachi-export: ## A project's files to DATA_DIR/exports/<id>/: EMAIL= or PROJECT=
	$(MALACHI) export

.PHONY: malachi-openrouter
malachi-openrouter: ## Encrypt the env file's OPENROUTER_SEED_KEY onto one user's row: EMAIL=
	$(MALACHI) openrouter

.PHONY: beta-block-user
beta-block-user: ## Block one beta user: ACCOUNT=<id>. Their cookie and connector token are refused from the next request
	@$(MALACHI) block-user

# @: the recipe never prints the code. It reaches malachi.sh as environment, the container on stdin.
.PHONY: beta-delete-user
beta-delete-user: ## Delete one beta user's rows, objects and exports: ACCOUNT=<id> CODE=<deletion code>; reports only, until CONFIRM=yes
	@$(MALACHI) delete-user

.PHONY: malachi-prune
malachi-prune: ## Free Docker's root: this stack's old images, and everyone's build cache older than a week
	$(MALACHI) prune

.PHONY: malachi-down
malachi-down: ## Stop the stack; the data stays
	$(MALACHI) down

.PHONY: malachi-wipe
malachi-wipe: ## Delete Postgres and MinIO data: CONFIRM=yes. Keeps backups and the env file
	$(MALACHI) wipe

.PHONY: malachi-rehearsal
malachi-rehearsal: ## Bring the whole stack up, through every target but malachi-prune, on this machine under its own name; cleans up after itself
	apps/server/proto/malachi/rehearsal.sh

# ── Source screen (issue #3408) ──
# Every path is outside the repo: the truth set is restricted. Report counts only.
.PHONY: source-screen-snapshot source-screen-attachments source-screen-tree-sources source-screen-baseline source-screen-plant source-screen-screen source-screen-score
source-screen-snapshot: $(ENGINE_DEPS) ## Snapshot tree persons for the source screen: make source-screen-snapshot PIDS=<file> OUT=<dir> [SAMPLE=100] [SEED=1] [TREE=<researcher tree id>]
	@test -n "$(PIDS)" -a -n "$(OUT)" || { echo "ERROR: set PIDS and OUT (both outside the repo)" >&2; exit 1; }
	cd $(ENGINE_DIR) && npx tsx dev/source-screen.ts snapshot --pids "$(abspath $(PIDS))" --out "$(abspath $(OUT))" $(if $(SAMPLE),--sample $(SAMPLE)) $(if $(SEED),--seed $(SEED)) $(if $(TREE),--tree $(TREE))

source-screen-attachments: $(ENGINE_DEPS) ## Re-read a snapshot's attachments from a researcher tree: make source-screen-attachments SNAPSHOT=<dir> TREE=<tree id>
	@test -n "$(SNAPSHOT)" -a -n "$(TREE)" || { echo "ERROR: set SNAPSHOT and TREE" >&2; exit 1; }
	cd $(ENGINE_DIR) && npx tsx dev/source-screen.ts attachments --snapshot "$(abspath $(SNAPSHOT))" --tree $(TREE)

source-screen-tree-sources: $(ENGINE_DEPS) ## Reclassify a snapshot and fetch its 4:1: tree-person and 2:2:/2:3: compiled-tree sources: make source-screen-tree-sources SNAPSHOT=<dir>
	@test -n "$(SNAPSHOT)" || { echo "ERROR: set SNAPSHOT" >&2; exit 1; }
	cd $(ENGINE_DIR) && npx tsx dev/source-screen.ts tree-sources --snapshot "$(abspath $(SNAPSHOT))"

source-screen-baseline: $(ENGINE_DEPS) ## Score a snapshot with the existing checks, offline: make source-screen-baseline SNAPSHOT=<dir> [THRESHOLD=0.5]
	@test -n "$(SNAPSHOT)" || { echo "ERROR: set SNAPSHOT" >&2; exit 1; }
	cd $(ENGINE_DIR) && npx tsx dev/source-screen.ts baseline --snapshot "$(abspath $(SNAPSHOT))" $(if $(THRESHOLD),--threshold $(THRESHOLD))

source-screen-plant: $(ENGINE_DEPS) ## Build the planted-error fixture copies: make source-screen-plant OUT=<dir>
	@test -n "$(OUT)" || { echo "ERROR: set OUT (outside the repo)" >&2; exit 1; }
	cd $(ENGINE_DIR) && npx tsx dev/source-screen.ts plant --spec dev/source-screen-fixtures.json --out "$(abspath $(OUT))"

source-screen-screen: $(ENGINE_DEPS) ## Build each copy's project and run source_screen over it: make source-screen-screen SNAPSHOT=<dir> [WITHOUT="a h"] [IMAGE_READ=1]
	@test -n "$(SNAPSHOT)" || { echo "ERROR: set SNAPSHOT" >&2; exit 1; }
	cd $(ENGINE_DIR) && npx tsx dev/source-screen.ts screen --snapshot "$(abspath $(SNAPSHOT))" $(foreach c,$(WITHOUT),--without $(c)) $(if $(filter 1 true yes on,$(IMAGE_READ)),--image-read)

source-screen-score: $(ENGINE_DEPS) ## Score findings against the fixture spec: make source-screen-score FINDINGS="<dir>/baseline.jsonl <dir>/judge.jsonl <dir>/screen.jsonl"
	@test -n "$(FINDINGS)" || { echo "ERROR: set FINDINGS" >&2; exit 1; }
	cd $(ENGINE_DIR) && npx tsx dev/source-screen.ts score --spec dev/source-screen-fixtures.json $(foreach f,$(FINDINGS),--findings "$(abspath $(f))")

# ── Matcher accuracy (issue #3553; docs/specs/e2e-test-spec.md §3.6.2) ──
# Live and unbilled, but needs a FamilySearch session, so no CI job runs it.
.PHONY: matcher-accuracy
matcher-accuracy: $(ENGINE_DEPS) ## Score the matcher on the record-hint fixtures' same/different hints (needs a FamilySearch login: make e2e-login); fails when AUC < MIN_AUC (default 0.65) — [MIN_AUC=0.7] [REFRESH=1] [CSV=<path>]
	cd $(ENGINE_DIR) && MIN_AUC='$(MIN_AUC)' npx tsx dev/matcher-accuracy.ts $(if $(filter 1 true yes on,$(REFRESH)),--refresh,) $(if $(CSV),--csv "$(abspath $(CSV))")

.PHONY: e2e-lite-run
e2e-lite-run: $(ENGINE_BUILD) ## Run one lite e2e run: Opus 5.5 with the genealogy server and the plugin's skills (SKILLS=0 runs without them), graded from its reply (live, billed; DRY_RUN=1 sends nothing): make e2e-lite-run TEST=<slug> [DENY=<tool>,<tool>] [SKILLS=0] [DRY_RUN=1]
	# Fixtures: the autonomous ones, eval/tests/e2e/<slug>/, read only. Run logs:
	# eval/runlogs/e2e-lite/<slug>/ (docs/specs/e2e-test-spec.md §17).
	# DENY: bare tool names refused on top of the answer-hiding set; the run log records the list.
	# SKILLS: the skills in packages/engine/plugin load by default, from a copy of what
	# `make plugin` ships; SKILLS=0 runs the same test without them. The run log records the
	# switch, the skills the session offered and the ones Claude loaded.
	# Override: AGENT_MODEL (default claude-opus-5-5), EFFORT_LEVEL (default: the CLI's own),
	# MAX_BUDGET_USD (a hard stop; default none: the fixture's max_cost_usd only labels the
	# run cost_cap, as e2e-test-spec.md §6). The judge is the fixture's own. Live runs are
	# refused while the server is still the old stack (issue #4960) or its build has no
	# starting-tree switch; DRY_RUN=1 runs then too,
	# needing only a Claude sign-in.
	@test -n "$(TEST)" || (echo "TEST=<slug> is required" >&2; exit 2)
	cd eval/harness && uv run python -m e2e.run_lite --test $(TEST) $(if $(DENY),--deny $(DENY),) $(if $(filter 0 false no off,$(SKILLS)),--no-skills,) $(if $(DRY_RUN),--dry-run,) $(if $(AGENT_MODEL),--agent-model $(AGENT_MODEL),) $(if $(EFFORT_LEVEL),--effort-level $(EFFORT_LEVEL),) $(if $(MAX_BUDGET_USD),--max-budget-usd $(MAX_BUDGET_USD),)

.PHONY: e2e-lite-grade
e2e-lite-grade: ## Grade an old-stack run from its final reply (one judge call, billed): make e2e-lite-grade RUN=<run-<ts>.json>
	# Writes eval/runlogs/e2e-lite/<slug>/old-stack-run-<ts>.reply-grade.json; never touches
	# the old run's files or its tree-based .ann.json (docs/specs/e2e-test-spec.md §17).
	@test -n "$(RUN)" || (echo "RUN=<old-stack run-<ts>.json> is required" >&2; exit 2)
	cd eval/harness && uv run python -m e2e.run_lite --grade-run $(abspath $(RUN))

.PHONY: e2e-author
e2e-author: ## Fixture-authoring script, for developers: make e2e-author ARGS="snapshot --slug foo --pid ABCD-123"
	# The mechanical half of /author-e2e-fixture — snapshot, strip, scaffold,
	# validate. The skill invokes the module directly (genealogists have no
	# make); this target is a convenience wrapper for developers.
	# `ARGS="--help"` lists the subcommands (bare `ARGS=""` exits 2 with usage).
	cd eval/harness && uv run python -m e2e.author $(ARGS)

.PHONY: e2e-validate
e2e-validate: ## Stripping linter for an e2e fixture (or all): make e2e-validate TEST=kenneth-quass-death  (omit TEST for --all)
	cd eval/harness && uv run python -m e2e.validate_fixture $(if $(TEST),$(TEST),--all)

.PHONY: comparison-import
comparison-import: ## Copy closed comparison-test issues into eval/runlogs/comparison/<test>/<date>/: make comparison-import [ISSUE=<n>] [DRY=1]
	cd eval/harness && uv run python -m scripts.import_comparison_issue $(if $(ISSUE),--issue $(ISSUE),) $(if $(DRY),--dry-run,)

.PHONY: e2e-calibrate
e2e-calibrate: ## Run judge calibration against committed run annotations (maintainer step; needs an API key)
	cd eval/harness && uv run python -m e2e.calibrate_judge

.PHONY: feedback-case
feedback-case: ## Unpack a submitted alpha-feedback zip into a working project dir: make feedback-case ZIP=~/Downloads/feedback-….zip [DEST=~/feedback/<slug>] [FORCE=1]
	# Wraps scripts/setup-feedback-case.sh (contract: the feedback-case spec's §3,
	# deleted from main; see docs/old-server.md). Unzips the bundle, git-inits it, writes .feedback-repo-root back to this
	# checkout, and symlinks the plugin + repo skills in — so the result is a live
	# research project you open in Claude Code and continue, not an archive.
	# Windows: run scripts\setup-feedback-case.bat instead.
	@test -n "$(ZIP)" || { echo "ERROR: set ZIP, e.g. make feedback-case ZIP=~/Downloads/feedback-2026-07-21T09-14-22Z.zip" >&2; exit 1; }
	bash scripts/setup-feedback-case.sh $(ZIP) $(DEST) $(if $(FORCE),--force,)

.PHONY: feedback-reset
feedback-reset: ## Reset a feedback case dir to its imported state between attempts: make feedback-reset CASE=~/feedback/<slug>
	# The agent mutates the case as it works, so every attempt after the first
	# needs the data reset (and a fresh Claude Code session — /clear — for the
	# conversation). This is the only restore command a triager needs; the git
	# baseline underneath is setup-feedback-case.sh's business, not theirs.
	# Windows: run scripts\reset-feedback-case.bat instead.
	@test -n "$(CASE)" || { echo "ERROR: set CASE, e.g. make feedback-reset CASE=~/feedback/feedback-2026-07-21T09-14-22Z" >&2; exit 1; }
	bash scripts/reset-feedback-case.sh $(CASE)

.PHONY: feedback-profile
feedback-profile: ## Time and cost of hosted feedback bundles per session, agent, skill and tool: make feedback-profile ZIP=~/Downloads/feedback-….zip [SINCE=2026-10-01] [JSON=profile.json] (ZIP may name a bundle dir or a folder of them)
	# Pure analysis, no API calls. Each zip is unpacked into its own temporary
	# directory and removed after; nothing in a bundle is imported or run.
	@test -n "$(ZIP)" || { echo "ERROR: set ZIP, e.g. make feedback-profile ZIP=~/Downloads/feedback-2026-10-18T17-59-18-178086Z.zip" >&2; exit 1; }
	cd eval/harness && uv run python -m e2e.feedback_profile $(foreach z,$(ZIP),'$(abspath $(patsubst ~/%,$(HOME)/%,$(z)))') $(if $(SINCE),--since '$(SINCE)',) $(if $(JSON),--json '$(abspath $(patsubst ~/%,$(HOME)/%,$(JSON)))',)

# ── Artifacts (desktop/Cowork deliverables and the Beanstalk bundles) ─────────
# The build scripts are cross-platform Node (no bash / no `zip`, so the Windows
# BuildMcpb.bat / BuildPlugin.bat call them too) and self-install + self-build
# the engine, so these stay thin wrappers (no hidden dep to surface here).
.PHONY: mcpb
mcpb: ## Build the .mcpb desktop extension
	node scripts/build-mcpb.mjs

.PHONY: plugin
plugin: ## Build the skills plugin .zip
	node scripts/package-plugin.mjs

# Run from apps/server so the header uv writes matches the committed files. `--locked`, not
# `--frozen`: a group edited in pyproject.toml without `uv lock` fails here instead of
# exporting the stale lock.
.PHONY: proto-requirements
proto-requirements: ## Export uv.lock's proto-web/sandbox groups to apps/server/{proto/web,sandbox}/requirements.txt (hashes; commit both after any uv.lock change)
	cd apps/server && uv export --quiet --locked --only-group proto-web --no-emit-project --format requirements-txt -o proto/web/requirements.txt
	cd apps/server && uv export --quiet --locked --only-group sandbox --no-emit-project --format requirements-txt -o sandbox/requirements.txt

# Builds and pushes the E2B agent image. `make deploy` runs this too, so the
# control plane and the sandbox ship together; it stays a standalone target for
# building a DEV template without deploying:
#   E2B_TEMPLATE_NAME=genealogy-agent-dev make sandbox-image
# With no override it rebuilds PRODUCTION's template in place, which is why the
# name is a variable rather than a literal in build-image.sh.
.PHONY: sandbox-image
sandbox-image: ## Build + push the E2B agent template (E2B_TEMPLATE_NAME=... for a dev template; make deploy builds the PROD one)
	bash apps/server/sandbox/build-image.sh

# Internal guard (a deploy prerequisite, NOT run directly — so no `## ` help line).
#
# There is no image-staleness check here any more, and that is the fix rather
# than a gap: `make deploy` now BUILDS the E2B agent image (lead, 2026-09-10), so
# the two images ship together and there is nothing left to be stale. The check
# this replaced compared the tree against a gitignored local stamp, so on every
# machine that had never run `make sandbox-image` it printed the same warning
# whether the image was an hour or two months old — no signal, and advisory, so
# nobody had to answer it either way.
.PHONY: deploy-preflight
deploy-preflight:
	# Stage 1 of deploy/Dockerfile, replayed locally in ~10s. BLOCKING: this one
	# is a real build of the thing about to ship, so a failure here is a failure
	# on the Fly builder minutes later. Nothing in CI builds this image —
	# `make deploy` is the only path, so this is the check.
	# SKIP_DEPLOY_STAGE1_CHECK=1 to bypass.
	@node scripts/check-deploy-stage1.mjs

# Both images, one command. The hosted product ships from TWO independent images
# and only the Fly one used to be built here, so a green deploy could leave
# production's microVMs on weeks-old skills and MCP tools.
#
# `sandbox-image` runs first, so the image is built and pushed before the Fly
# deploy. `e2b template create` rebuilds the template IN PLACE by name with no
# versioned tag, so a `fly deploy` failure after that point leaves prod sandboxes
# on the new in-sandbox code against the old control plane. Recover by rebuilding
# the image from the deployed commit:
#   git checkout <previously-deployed-sha> && make sandbox-image
#
# E2B_TEMPLATE_NAME is INHERITED by the prerequisite, so setting it here builds
# THAT template and then deploys production's control plane against an untouched
# production image -- the skew this target exists to prevent, reachable from a
# variable the docs tell you to set. To build a dev template, run
# `make sandbox-image` on its own; never pass the variable to `make deploy`.
#
# Hard dependencies this target carries (accepted by the lead, 2026-09-10):
# E2B_API_KEY, a globally-installed `e2b` CLI, and phase 1's npm build.
.PHONY: deploy
deploy: ## Cannot build until issue #4984 Part 2 lands: deploy/Dockerfile still copies the deleted pnpm workspace
	@echo "make deploy cannot build until issue #4984 Part 2 lands (deploy/Dockerfile copies the deleted pnpm workspace)" >&2; exit 1

# Public host of the deployed control plane — keep in sync with PUBLIC_URL /
# WEB_ORIGIN in deploy/fly.toml. Override for a differently-named app:
#   make deploy-status DEPLOY_URL=https://my-app.fly.dev
DEPLOY_URL := https://genealogy-workbench.fly.dev

.PHONY: deploy-status
deploy-status: ## Health-check the deployed control plane (expect "db":"postgres")
	curl -s $(DEPLOY_URL)/api/health | jq

# Runs on the Fly machine, which holds DATABASE_URL, so no database credential is needed
# here. Reads api_calls and turn_costs (apps/server/app/cost_report.py).
.PHONY: alpha-costs
alpha-costs: ## Claude API cost of the hosted alpha: every call and every turn, per day, agent and session (DAYS=30)
	fly ssh console --app genealogy-workbench -C "sh -c 'cd /app/server && python -m app.cost_report --days $(or $(DAYS),30)'"
