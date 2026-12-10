# Hosted Genealogy Workbench — memorable build / run / deploy commands.
# Run `make help` for the menu. The genealogy engine (mcp-server/ + plugin/)
# stays npm-managed; everything else is the pnpm workspace + the FastAPI server.
#
# Running the workbench locally? See DEVELOPMENT.md § "Running the hosted web
# workbench locally" for the server/web target matrix (provider, agent, login,
# port) and the rule that the web target must match the server's port.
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
JS_DEPS       := node_modules/.make-installed

# Root pnpm workspace (web, electron, mcp-viewer, viewer-ui, schema, eval/app). Reinstall when the
# root manifest, the lockfile, the member list, or ANY member's manifest
# changes. A member's package.json is listed because it carries that member's
# lifecycle scripts, which the root two do not see: #1271 added a `postinstall`
# to packages/schema and touched neither, so every existing checkout kept a
# stamp newer than both prerequisites, never reinstalled, and never ran the
# generator that postinstall exists to run.
# eval/app/package.json is named explicitly rather than matched by a glob: it is
# a member (#1488) but sits under eval/, which `packages/*`/`apps/*` do not
# reach. Omitting it reproduces #1271 — every existing checkout keeps a stamp
# newer than its prerequisites, never reinstalls, and never runs the gen-zod
# postinstall the tests import.
$(JS_DEPS): package.json pnpm-lock.yaml pnpm-workspace.yaml eval/app/package.json \
            $(wildcard packages/*/package.json apps/*/package.json)
	@# Before pnpm, not as its preinstall hook: pnpm plans its linking first, so
	@# a tree removed during preinstall leaves eval/app unlinked on that run.
	node scripts/drop-npm-managed-trees.mjs
	pnpm install
	@touch $@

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
install: $(JS_DEPS) server-install $(ENGINE_BUILD) ## Install EVERYTHING: pnpm workspace (incl. eval-ui), server venv, engine build, git hooks
	@# Leading `-`: a clone whose hooks belong to other tooling makes install-hooks
	@# exit 1 by design (it refuses to clobber). That must not fail the whole
	@# install — it just means this clone opts out and uses `make worktree-link`
	@# by hand. Wired in because the hook being absent is silent until it costs a
	@# run: a worktree without eval/.env has no ANTHROPIC_API_KEY, so every
	@# positive test in a harness run fails on a judge error after the suite has
	@# already been paid for.
	-@$(MAKE) --no-print-directory install-hooks
	@echo "✓ install complete (pnpm workspace incl. eval-ui + server venv + engine build + git hooks)"

.PHONY: server-install
server-install: ## Create the server venv and install FastAPI deps (uv)
	cd apps/server && uv sync

# Wipe every node_modules (and the .make-installed stamps inside them) so the
# next install is from scratch. Needed after a Node version change: pnpm/npm
# won't rebuild native modules (vitest/rolldown/esbuild bindings) compiled for
# the old ABI against an unchanged lockfile, so they fail at *test* time. The
# Python venvs are left alone — `uv run` re-syncs them automatically.
.PHONY: clean-deps
clean-deps: ## Remove all node_modules (force a from-scratch install; use after a Node upgrade)
	rm -rf node_modules \
	       packages/*/node_modules \
	       apps/*/node_modules \
	       $(ENGINE_DIR)/node_modules \
	       eval/app/node_modules
	@echo "✓ node_modules removed — run 'make install' (or 'make reinstall')"

# `install` must run as a sub-make AFTER clean-deps, not as a sibling
# prerequisite: make reads the .make-installed stamp timestamps once at startup,
# so a single `reinstall: clean-deps install` would still see the (now-deleted)
# stamps as up-to-date and skip the JS installs. The recursive call re-evaluates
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
# the secrets and the npm-managed engine to the primary worktree's copies, and
# INSTALLS the pnpm workspace locally — linking that one would resolve every
# `@genealogy/*` import to the primary's source. `install-hooks` makes new
# worktrees do this on `git worktree add`; `worktree-link` does it for an
# existing one. Neither builds the engine — `make harness-test` does.
.PHONY: worktree-link
worktree-link: ## Link shared gitignored files (secrets, engine node_modules) from the primary worktree and install the pnpm workspace here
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

# ── Dev (the POC: run a server + a web client in two terminals) ──
# See DEVELOPMENT.md for the full matrix. The web target must match the server's
# port — `web` ↔ :1837 (server / server-e2b, real FamilySearch login), `web-dev`
# ↔ :8000 (server-dev / server-mock, dev-login).
.PHONY: dev
dev: ## Print how to run the full local POC
	@echo "Run these in two terminals (real agent + FamilySearch login; needs keys):"
	@echo "  make server     # FastAPI control plane on :1837"
	@echo "  make web        # Vite web client on :5173"
	@echo "Zero-setup mock path (no keys): make server-mock + make web-dev"

.PHONY: web-dev
web-dev: $(JS_DEPS) ## Web client (dev-login path); proxies /api+WS to :8000 (use with server-dev / server-mock)
	pnpm --filter web dev

.PHONY: server-mock
server-mock: ## MOCK agent, dev-login, local sandboxes, :8000 — zero setup, no keys (web client: make web-dev)
	# Pin the dev-friendly values so a .env kept for server/server-e2b (real FS,
	# SANDBOX_PROVIDER=e2b) doesn't leak into this zero-setup target:
	#  - FAMILYSEARCH_WEB_ENABLED=false → the FS front door is off, so /auth/config
	#    offers dev-login (any email, no allowlist) and the agent runs in mock mode;
	#  - SANDBOX_PROVIDER=local → sessions run locally, no E2B key needed.
	cd apps/server && AGENT_MODE=mock SANDBOX_PROVIDER=local \
	  FAMILYSEARCH_WEB_ENABLED=false \
	  uv run uvicorn app.main:app --reload --port 8000

.PHONY: server-dev
server-dev: $(ENGINE_BUILD) ## REAL agent, dev-login (no FamilySearch), :8000 — needs ANTHROPIC_API_KEY (web client: make web-dev)
	# engine-build prereq: the real agent forks `node <packages/engine/mcp-server/build/index.js>`.
	# Key is sourced from $$ANTHROPIC_API_KEY, else this repo's eval/.env (EVAL_ENV).
	# Pin the same dev-friendly values as `server-mock` (local provider, dev-login,
	# FS front door off) so .env kept for the server/e2b targets doesn't leak in here.
	cd apps/server && AGENT_MODE=real SANDBOX_PROVIDER=local \
	  FAMILYSEARCH_WEB_ENABLED=false \
	  ANTHROPIC_API_KEY="$${ANTHROPIC_API_KEY:-$$(grep -E '^ANTHROPIC_API_KEY=' $(EVAL_ENV) | cut -d= -f2-)}" \
	  uv run uvicorn app.main:app --reload --port 8000

.PHONY: server
server: $(ENGINE_BUILD) ## REAL agent + FamilySearch login, local sandboxes, :1837 — the default (web client: make web)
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

.PHONY: web
web: $(JS_DEPS) ## Web client (FamilySearch path); proxies /api+WS to :1837 (use with server / server-e2b)
	VITE_API_TARGET=http://127.0.0.1:1837 pnpm --filter web dev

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
server-e2b: e2b-preflight ## E2B sandboxes + REAL agent + FamilySearch login, :1837 (web client: make web)
	# Full live-test path: SANDBOX_PROVIDER=e2b boots the genealogy-agent image's
	# in-sandbox WS server per session; the browser connects to it directly via
	# /connect's {wssUrl, token}. AGENT_MODE/ANTHROPIC_API_KEY are injected into the
	# sandbox. Use `make web` for the client, open http://127.0.0.1:5173.
	# No local engine build needed — the image bakes the engine. Unlike `make
	# deploy`, this target does NOT rebuild the image: it runs whatever is baked
	# into the template it resolves, so after changing in-sandbox code build a dev
	# template first (E2B_TEMPLATE_NAME=genealogy-agent-dev make sandbox-image) and
	# point at it with E2B_TEMPLATE=genealogy-agent-dev.
	cd apps/server && \
	  PUBLIC_URL=http://127.0.0.1:1837 WEB_ORIGIN=http://127.0.0.1:5173 \
	  SANDBOX_PROVIDER=e2b AGENT_MODE=real REALTIME=local_ws FAMILYSEARCH_WEB_ENABLED=true \
	  uv run uvicorn app.main:app --reload --host 127.0.0.1 --port 1837

.PHONY: electron
electron: $(JS_DEPS) ## Run the Electron viewer (consumes the shared viewer-ui)
	pnpm --filter @genealogy/electron dev

.PHONY: mcp-viewer-build
mcp-viewer-build: $(JS_DEPS) ## Build the MCP App page and copy it to the viewer server
	pnpm --filter mcp-viewer build
	mkdir -p $(ENGINE_DIR)/viewer/page
	cp apps/mcp-viewer/dist/index.html $(ENGINE_DIR)/viewer/page/viewer.html

# Local, not CI: it reads teammates' committed e2e runs, which must never red someone's PR.
.PHONY: mcp-viewer-sweep
MCP_VIEWER_SWEEP_DIR := $(CURDIR)/releases/mcp-viewer-sweep
# Exported rather than an inline `VAR=… cmd` prefix, which cmd.exe cannot parse.
mcp-viewer-sweep: export SWEEP_DIR := $(MCP_VIEWER_SWEEP_DIR)
mcp-viewer-sweep: $(JS_DEPS) $(ENGINE_DEPS) ## Render the MCP App page's cards and text over the McAndrew capture and every committed e2e end state
	cd $(ENGINE_DIR) && npx tsx dev/sweep-stage.ts --out "$(MCP_VIEWER_SWEEP_DIR)"
	pnpm --filter mcp-viewer exec vitest run --config vitest.sweep.config.ts

# `cd … && pwd` rather than abspath: Cowork project folders often hold spaces.

# ── Quality / tests ──────────────────────────────────────────────
.PHONY: typecheck
typecheck: $(JS_DEPS) ## Typecheck the whole JS workspace (turbo)
	pnpm typecheck

.PHONY: lint
lint: $(JS_DEPS) ## ESLint — the two workspaces that have a config (apps/electron, eval/app)
	# Not `pnpm -r lint`: only these two declare a lint script, and `-r` would
	# report success for every workspace that simply has none. Named explicitly
	# so adding a third config is a visible edit here rather than a silent
	# no-op.
	pnpm --filter @genealogy/electron lint
	pnpm --filter cowork-genealogy-eval-app lint

.PHONY: test-all
test-all: ## Run EVERY check before a PR: typecheck + JS (incl. CRUD UI) + server + engine + eval harness. Alias for scripts/test.sh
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
test: ## Quick loop: JS workspace + server tests (a subset of test-all)
	$(MAKE) test-js
	$(MAKE) server-test

.PHONY: test-js
test-js: $(JS_DEPS) ## JS workspace tests — web, electron, mcp-viewer, viewer-ui, schema, eval/app (turbo)
	pnpm test

.PHONY: server-test
server-test: ## Control-plane tests — apps/server (FastAPI, pytest; uv auto-syncs the venv)
	cd apps/server && uv run pytest -q

.PHONY: hooks-test
hooks-test: ## Repo-tooling hooks — scripts/claude-hooks (stdlib python3, no venv, no install)
	# The issue-filing gate fails open by design, so a broken regex stops the
	# prompt without stopping anything else: the filing goes through ungated and
	# nothing looks wrong. This is the only thing that notices.
	python3 scripts/claude-hooks/test-gate-issue-create.py

# ── Search-agent prototype: D3 compose skeleton (apps/server/proto/) ─────
# postgres :5434 (5433 is the P1 probe's p1-postgres), minio :9000/:9001,
# elasticmq :9324, plus the worker (D9–10; built from the repo root, see the compose
# file) and the sqsd shim built from ./shim. Plan: the search-agent prototype plan
# (deleted from main; see docs/old-server.md), "Week 1" D3 and "Week 2" D9–10.
# proto-up waits in a second call that names the long-running services only:
# `up --wait` on the whole stack exits 1 the moment the minio-init one-shot
# exits 0 (Compose v5.1.4) and abandons the wait before the worker is healthy.
PROTO_COMPOSE := docker compose -f apps/server/proto/docker-compose.yml

# apps/server/proto/env.sh, sourced first, exports the model key only (ANTHROPIC_API_KEY:
# the caller's, else eval/.env), never echoed; a changed key
# recreates the worker. The FamilySearch grant is the dev-login patron's: `make
# proto-grant` once per stack (U3), after which the web tier keeps it fresh.
.PHONY: proto-up
proto-up: $(ENGINE_DEPS) ## Prototype stack: build + start postgres/minio/elasticmq/worker/shim/web/tools with the model keys, and wait for health (then `make proto-grant` once per stack)
	. apps/server/proto/env.sh && $(PROTO_COMPOSE) up -d --build && \
	  $(PROTO_COMPOSE) up -d --wait postgres minio elasticmq worker shim web tools

# The D3 services only. proto-smoke never touches the web tier, so it must not be gated
# on the web image building (a network pip install) or its healthcheck.
.PHONY: proto-up-core
proto-up-core: ## Prototype stack without the web tier: postgres/minio/elasticmq/worker/shim
	$(PROTO_COMPOSE) up -d --build postgres minio minio-init elasticmq worker shim
	$(PROTO_COMPOSE) up -d --wait postgres minio elasticmq worker shim

.PHONY: proto-down
proto-down: ## D3 prototype: stop the stack and drop its volumes (the next up's migrate one-shot re-applies the schema)
	$(PROTO_COMPOSE) down -v --remove-orphans

# U9: proto/migrate.py, the schema's one applier, from the host venv against the compose
# postgres -- what the stack's `migrate` one-shot runs at every up. ARGS=--status reports
# the ledger's level and runs no DDL (exit 3 when it is not current).
.PHONY: proto-migrate
proto-migrate: ## U9: apply the pending apps/server/proto/sql/*.sql to the compose postgres (ARGS=--status: report only, no DDL)
	$(PROTO_COMPOSE) up -d --wait postgres
	cd apps/server && MIGRATE_PG_DSN=$(PROTO_PG_DSN) uv run python proto/migrate.py $(ARGS)

.PHONY: proto-logs
proto-logs: ## D3 prototype: follow the stack's logs (SERVICE=shim to narrow)
	$(PROTO_COMPOSE) logs -f $(SERVICE)

# U7: proto/enqueue.py signs SigV4. These host-venv recipes sign with a dummy static pair
# (elasticmq ignores signatures), so they never read ~/.aws or probe IMDS.
PROTO_SQS_ENV := GENEALOGY_SQS_ACCESS_KEY=x GENEALOGY_SQS_SECRET_KEY=x

.PHONY: proto-send
proto-send: ## D3 prototype: enqueue one turn on elasticmq: make proto-send ARGS="--behaviour ok"
	cd apps/server && $(PROTO_SQS_ENV) uv run python proto/enqueue.py $(ARGS)

.PHONY: proto-smoke
proto-smoke: proto-up-core ## D3 acceptance, no model cost: ok / fail / crash / ceiling turns through the shim
	cd apps/server && $(PROTO_SQS_ENV) uv run python proto/smoke.py $(ARGS)

.PHONY: proto-test
proto-test: ## Prototype offline tests: compose/conf/schema shape, the shim's decide(), the web tier, the worker
	cd apps/server && uv run pytest -q tests/test_proto_config.py tests/test_proto_decide.py tests/test_proto_enqueue.py tests/test_proto_web.py tests/test_proto_feedback.py tests/test_proto_worker.py tests/test_proto_worker_start.py tests/test_proto_shutdown.py tests/test_proto_d17.py tests/test_proto_demo.py tests/test_proto_kill.py tests/test_proto_d18.py tests/test_proto_auth.py tests/test_proto_admission.py tests/test_proto_admission_pg.py tests/test_proto_pages.py tests/test_proto_pool.py tests/test_proto_pool_pg.py tests/test_proto_bundles.py tests/test_eb_bundles.py tests/test_proto_grants.py tests/test_proto_grants_pg.py tests/test_proto_turn_users.py tests/test_proto_migrate.py tests/test_proto_migrate_pg.py tests/test_proto_bounds.py tests/test_proto_queue_pg.py tests/test_proto_fencing_pg.py tests/test_proto_session_store_pg.py tests/test_proto_projects_pg.py tests/test_proto_delete_pg.py tests/test_proto_alarms.py tests/test_proto_alarms_pg.py tests/test_proto_feedback_pg.py tests/test_proto_retention_pg.py tests/test_proto_rehearsal.py tests/test_proto_target.py tests/test_proto_blob_routes_aws.py tests/test_proto_job_state_pg.py tests/test_proto_project_blobs.py tests/test_proto_writer_record_pg.py tests/test_proto_blobs_pg.py tests/test_proto_steps_pg.py tests/test_proto_pg_credentials.py tests/test_proto_pg_credentials_pg.py tests/test_proto_openrouter.py tests/test_proto_openrouter_pg.py tests/test_proto_connector_auth.py tests/test_proto_connector_auth_pg.py tests/test_malachi_user_admin_pg.py

# U3: the grant-lock tests against real Postgres -- the lock semantics are the point, and no
# fake can prove pg_try_advisory_lock. U9's migration runner the same way: its lock, its
# ledger and its races. U23's held-message claim the same way: the worker's release against
# admit_message on one session. U6's claim fence the same way: a superseded attempt's
# worker writes, transcript append and tool-server commit (two `build/http.js` processes,
# hence the build first) are no-ops, and its transcript append dedupes a retried batch by
# uuid. U19's delete_session the same way: the SDK-keyed transcript, its busy refusal under
# the queue lock; its retention, keyed on session inactivity, against admit and delete. A
# fresh database per test or module, dropped at teardown.
# CI runs the same files against a postgres:16 container (server-tests.yml).
.PHONY: proto-grants-test
proto-grants-test: ## U3 + U6 + U9 + U23: the grant-lock interleavings, the claim fence, the migration runner and the held-message claim against the compose postgres (real advisory locks)
	npm --prefix packages/engine/mcp-server run build
	$(PROTO_COMPOSE) up -d --wait postgres
	cd apps/server && PROTO_TEST_PG_DSN=postgresql://postgres:proto@localhost:5434/postgres uv run pytest -q tests/test_proto_grants_pg.py tests/test_proto_admission_pg.py tests/test_proto_pool_pg.py tests/test_proto_migrate_pg.py tests/test_proto_queue_pg.py tests/test_proto_fencing_pg.py tests/test_proto_session_store_pg.py tests/test_proto_projects_pg.py tests/test_proto_delete_pg.py tests/test_proto_alarms_pg.py tests/test_proto_feedback_pg.py tests/test_proto_retention_pg.py tests/test_proto_writer_record_pg.py tests/test_proto_blobs_pg.py tests/test_proto_steps_pg.py tests/test_proto_pg_credentials_pg.py tests/test_proto_openrouter_pg.py tests/test_proto_connector_auth_pg.py tests/test_malachi_user_admin_pg.py

# U3: store an encrypted FamilySearch grant for the dev-login patron (EMAIL, default
# dev@localhost, who owns every seeded project): a PKCE sign-in on the dev key through a
# loopback listener on 127.0.0.1:1837, the dev key's only registered redirect. A second
# sign-in, so it does not revoke the desktop login. Prints no token. After `make proto-up`
# (its migrate one-shot applies 009), and again after a `proto-down -v`.
.PHONY: proto-grant
proto-grant: ## U3: sign in on the dev key and store the dev-login patron's grant (EMAIL=…); once per stack, after proto-up
	cd apps/server && uv run python proto/grant.py $(if $(EMAIL),--email '$(EMAIL)',) --pg-dsn $(PROTO_PG_DSN)

# D9–10 acceptance, billed (two short Sonnet turns). Same `up` as proto-up (env.sh);
# refuses to run without a model key.
.PHONY: proto-turn
proto-turn: $(ENGINE_DEPS) ## D9–10 acceptance: two real turns through web tier → queue → shim → worker, the second resuming the first (needs ANTHROPIC_API_KEY or eval/.env)
	. apps/server/proto/env.sh && \
	  if [ -z "$$ANTHROPIC_API_KEY" ]; then echo "proto-turn: no ANTHROPIC_API_KEY in the environment or eval/.env" >&2; exit 2; fi; \
	  $(PROTO_COMPOSE) up -d --build && \
	  $(PROTO_COMPOSE) up -d --wait postgres minio elasticmq worker shim web tools && \
	  cd apps/server && uv run python proto/turn.py $(ARGS)

# U28: the SPA and web tier under a path prefix, behind an nginx edge that strips it the way
# the FamilySearch edge does (apps/server/proto/prefix/README.md). Billed, one one-line turn;
# exits 2 before it without a model key or the dev patron's grant (`make proto-grant`). It
# recreates web with the prefixed PUBLIC_URL, so the unprefixed check needs a fresh proto-up.
# The edge is recreated after web (nginx resolves web once, at start) and removed at the end.
.PHONY: proto-prefix-check
proto-prefix-check: $(ENGINE_DEPS) ## U28: sign-in, a turn and a 60 s idle stream through a path-prefix edge on 127.0.0.1:8090 (needs proto-grant; billed, one short turn)
	pnpm --filter cowork-genealogy-eval-app exec playwright install chromium
	. apps/server/proto/env.sh && \
	  if [ -z "$$ANTHROPIC_API_KEY" ]; then echo "proto-prefix-check: no ANTHROPIC_API_KEY in the environment or eval/.env" >&2; exit 2; fi; \
	  $(PROTO_COMPOSE) -f apps/server/proto/docker-compose.prefix.yml up -d --build && \
	  $(PROTO_COMPOSE) -f apps/server/proto/docker-compose.prefix.yml up -d --wait postgres minio elasticmq worker shim web tools && \
	  $(PROTO_COMPOSE) -f apps/server/proto/docker-compose.prefix.yml up -d --wait --force-recreate edge && \
	  (cd apps/server && uv run python -c 'import sys; from proto import turn; p = turn.require_grant("$(PROTO_PG_DSN)", turn.DEV_LOGIN_EMAIL); p and print(p, file=sys.stderr); sys.exit(2 if p else 0)') && \
	  node apps/server/proto/prefix/check.mjs; \
	  rc=$$?; $(PROTO_COMPOSE) -f apps/server/proto/docker-compose.prefix.yml rm -sf edge; \
	  echo "proto-prefix-check: web now runs with the prefixed PUBLIC_URL; run \`make proto-up\` before the unprefixed check (BASE=http://127.0.0.1:8085 node apps/server/proto/prefix/check.mjs) or proto-turn"; exit $$rc

# D14 kill-resume on a real turn: the worker container is killed as the turn's first
# place_search call starts, started again, and the shim's redelivery resumes the SDK
# session. SESSION=<id> runs it on a seeded session (proto-seed). ARGS reaches turn.py:
# `--kill-on Agent --kill-after-s 15 --text-file <path>` times the kill inside a
# delegation (the D18 resume probe); an evidence block follows turn_done either way.
# Billed, one turn.
.PHONY: proto-kill
proto-kill: ## D14: one real turn killed at its first place_search call (docker kill + start), redelivered and resumed; SESSION=<id> to use a seeded session, ARGS="--kill-on <tool> --kill-after-s <n> --text-file <path>" to time it inside a delegation
	$(MAKE) proto-turn ARGS="--kill $(if $(SESSION),--session $(SESSION),) $(ARGS)"

# PR #2870 item 0a: the resume probe the guard was gated on, now proto-bounds' probe_resume
# case (U23). The worker foregrounds every delegation, so a selector on the model's
# `run_in_background` input can no longer pick a background one; the case kills the worker
# KILL_AFTER_S (5-20, default 10) after the turn's first SUBAGENT tool_calls row
# (agent_id IS NOT NULL) and records whether session_entries still holds the model's
# original Agent input. It needs a delegation, so a seeded project (proto-seed first), the
# message that provokes two (proto/probes/background-delegation.txt, named in bounds.py).
# Its long turn comes from that open-ended message: probe_resume resumed with the nudge arm
# off (U13, 2026-10-10), and the Stop veto is gone (step mode phase 2).
# Billed, roughly an hour a try.
.PHONY: proto-probe-resume
proto-probe-resume: ## 0a probe: kill a real turn inside a delegation and watch the resume (proto-bounds CASE=probe_resume) — SESSION=<id> (proto-seed first); billed, ~1 h
	@test -n "$(SESSION)" || { echo "proto-probe-resume: SESSION=<id> is required (make proto-seed FIXTURE=... first)" >&2; exit 2; }
	$(MAKE) proto-bounds CASE=probe_resume SESSION="$(SESSION)" \
	  ARGS="--kill-after-s $${KILL_AFTER_S-10} --deadline-s $${DEADLINE_S-2400} $(ARGS)"

# U23: one live bound on compose per run -- Stop, the held-message release, the spend cap,
# each mid-delegation and under a store outage, and the resume probe; the case list is
# proto/bounds.py's docstring. Same `up` as proto-turn; refuses without a model key or a
# CASE. SESSION_SPEND_CAP_USD reaches the
# worker through compose (`:-35`, its default; CASE=cap_main_real wants it lowered, e.g.
# 1). Every case POSTs /interrupt before it gives up on a turn. Billed, except CASE=precli.
.PHONY: proto-bounds
proto-bounds: $(ENGINE_DEPS) ## U23: record one live bound on compose — CASE=<case> [SESSION=<id>] [ARGS=…]; billed except CASE=precli (cases: proto/bounds.py)
	@test -n "$(CASE)" || { echo "proto-bounds: CASE=<case> is required (cases: apps/server/proto/bounds.py)" >&2; exit 2; }
	export SESSION_SPEND_CAP_USD="$${SESSION_SPEND_CAP_USD:-35}"; \
	  . apps/server/proto/env.sh && \
	  if [ -z "$$ANTHROPIC_API_KEY" ]; then echo "proto-bounds: no ANTHROPIC_API_KEY in the environment or eval/.env" >&2; exit 2; fi; \
	  $(PROTO_COMPOSE) up -d --build && \
	  $(PROTO_COMPOSE) up -d --wait postgres minio elasticmq worker shim web tools && \
	  cd apps/server && PROTO_COMPOSE="$(PROTO_COMPOSE)" uv run python proto/bounds.py --case '$(CASE)' $(if $(SESSION),--session '$(SESSION)',) $(ARGS)

# U13: the drivers against the rehearsal (apps/server/proto/eb-rehearsal) instead of
# compose: no env.sh, no compose up, no tree-read block (the worker refuses BLOCKED_TOOLS
# without DEV_PATHS, which a template never sets; put the block in --prompt instead).
# BASE is the web tier (the 1837 forward or the ALB); PG_DSN the psycopg DSN through the
# bastion's RDS forward, `host=<rds endpoint> hostaddr=127.0.0.1 port=15432 dbname=… user=…`
# with the password only in PGPASSFILE (the DSN may hold no password and no sslmode); RDS_CA the bundle's certs/rds-global-bundle.pem; BUCKET
# the data bucket; COOKIE_FILE the operator's signed-in wb_session (0600, never argv).
# The seed's node-postgres takes NODE_PG_DSN, `postgresql://<user>@<rds endpoint>:15432/<db>`
# (no password: it reads PGPASSFILE too), and needs a `127.0.0.1 <rds endpoint>` line in /etc/hosts and
# `npm ci` in the engine (the optional pg and S3 packages). seed.py overwrites
# PROTO_S3_ENDPOINT from --s3-endpoint, so both are set; the empty key pair sends the
# store to the operator's default AWS credential chain.
AWS_S3_ENDPOINT := https://s3.us-east-1.amazonaws.com
PROTO_AWS_ENV = export PROTO_S3_ENDPOINT='$(AWS_S3_ENDPOINT)' PROTO_S3_BUCKET='$(BUCKET)' PROTO_S3_ACCESS_KEY= \
	  PROTO_S3_SECRET_KEY= PROTO_SESSION_COOKIE_FILE='$(COOKIE_FILE)' PGSSLMODE=verify-full \
	  PGSSLROOTCERT='$(RDS_CA)' NODE_EXTRA_CA_CERTS='$(RDS_CA)' PGPASSFILE='$(PGPASSFILE)' \
	  PROTO_NODE_PG_DSN='$(NODE_PG_DSN)'
proto_aws_require = $(foreach v,BASE PG_DSN NODE_PG_DSN BUCKET COOKIE_FILE RDS_CA EMAIL PGPASSFILE,$(if $($(v)),,$(error $(1): $(v)=… is required; see the U13 block above it in the Makefile)))$(if $(findstring password,$(PG_DSN))$(findstring sslmode,$(PG_DSN))$(findstring @,$(PG_DSN))$(findstring sslmode,$(NODE_PG_DSN))$(findstring password,$(NODE_PG_DSN))$(shell printf '%s' '$(NODE_PG_DSN)' | grep -E '://[^/@]*:[^/@]*@'),$(error $(1): PG_DSN or NODE_PG_DSN carries a password or sslmode; the password goes in PGPASSFILE and TLS in PGSSLMODE))

.PHONY: proto-demo-aws
proto-demo-aws: $(ENGINE_DEPS) ## U13: proto-demo against the rehearsal — BASE= PG_DSN= NODE_PG_DSN= BUCKET= COOKIE_FILE= RDS_CA= EMAIL= [FIXTURE=] ARGS=…
	$(call proto_aws_require,proto-demo-aws)
	$(PROTO_AWS_ENV); cd apps/server && uv run python proto/demo.py --base '$(BASE)' --pg-dsn '$(PG_DSN)' \
	  --email '$(EMAIL)' --s3-endpoint '$(AWS_S3_ENDPOINT)' $(if $(FIXTURE),--fixture '$(FIXTURE)',) $(ARGS)

.PHONY: proto-audit-aws
proto-audit-aws: ## U13: proto-audit over the rehearsal's tool_calls — PG_DSN= RDS_CA= PGPASSFILE= SESSION= and/or TURN=
	$(foreach v,PG_DSN RDS_CA PGPASSFILE,$(if $($(v)),,$(error proto-audit-aws: $(v)=… is required; see the U13 block above proto-demo-aws)))
	$(if $(SESSION)$(TURN),,$(error proto-audit-aws: SESSION=<id> or TURN=<id> is required))
	$(if $(findstring password,$(PG_DSN))$(findstring sslmode,$(PG_DSN))$(findstring @,$(PG_DSN)),$(error proto-audit-aws: PG_DSN carries a password or sslmode; the password goes in PGPASSFILE and TLS in PGSSLMODE))
	export PGSSLMODE=verify-full PGSSLROOTCERT='$(abspath $(RDS_CA))' PGPASSFILE='$(abspath $(PGPASSFILE))'; \
	  cd apps/server && uv run python proto/audit.py --pg-dsn '$(PG_DSN)' $(if $(SESSION),--session '$(SESSION)',) \
	  $(if $(TURN),--turn '$(TURN)',)

.PHONY: proto-bounds-aws
proto-bounds-aws: $(ENGINE_DEPS) ## U13: proto-bounds against the rehearsal — CASE= BASE= PG_DSN= NODE_PG_DSN= BUCKET= COOKIE_FILE= RDS_CA= EMAIL= [PROFILE=] [SESSION=] ARGS=…
	@test -n "$(CASE)" || { echo "proto-bounds-aws: CASE=<case> is required (cases: apps/server/proto/bounds.py)" >&2; exit 2; }
	$(call proto_aws_require,proto-bounds-aws)
	$(PROTO_AWS_ENV); cd apps/server && uv run python proto/bounds.py --target deployed \
	  $(if $(PROFILE),--profile '$(PROFILE)',) --case '$(CASE)' --base '$(BASE)' --pg-dsn '$(PG_DSN)' \
	  --email '$(EMAIL)' --s3-endpoint '$(AWS_S3_ENDPOINT)' $(if $(SESSION),--session '$(SESSION)',) $(ARGS)

# D17 prep: a fixture's research.json / tree / sidecars into the Postgres+S3 store
# through PgS3ProjectStore, and a web-tier session on that project. Prints the
# session id and the fixture's research question. Needs the stack up.
.PHONY: proto-seed
proto-seed: $(ENGINE_DEPS) ## D17 prep: load a fixture into the store and open a session on it — FIXTURE=<e2e name | scenario name | dir> [PROJECT=<id>] [TITLE=…]
	@test -n "$(FIXTURE)" || { echo "proto-seed: FIXTURE=<e2e fixture name, scenario name, or a directory> is required" >&2; exit 2; }
	cd apps/server && uv run python proto/seed.py --fixture '$(FIXTURE)' $(if $(PROJECT),--project-id '$(PROJECT)',) $(if $(TITLE),--title '$(TITLE)',)

# Acceptance criteria 3 and 4 off tool_calls: Bash rows that executed, project-file
# reads the hook allowed, denied attempts, and every completed call's duration against
# the step ceiling. Exit 1 when criterion 3 fails.
.PHONY: proto-audit
proto-audit: ## Acceptance criteria 3 and 4 over a session's tool_calls rows — SESSION=<id> (default: every session) [TURN=<id>]
	cd apps/server && uv run python proto/audit.py $(if $(SESSION),--session '$(SESSION)',) $(if $(TURN),--turn '$(TURN)',)

# D19: the D17 commands as one -- seed a fixture, post the harness's message for its
# research question (`/research --autonomous …`), run to turn_done, print the acceptance
# queries (SQL + rows) and the criterion 3/4 audit. No browser, no kill. Billed, one real
# research turn. Same `up` as proto-turn; refuses without a model key. The worker gets
# the harness's tree-read block (BLOCKED_TOOLS; `BLOCKED_TOOLS= make proto-demo` lifts it),
# since every e2e fixture's answer still sits in the live tree. On a docker-compose-only
# machine: make proto-demo PROTO_COMPOSE="docker-compose -f apps/server/proto/docker-compose.yml"
.PHONY: proto-demo
proto-demo: $(ENGINE_DEPS) ## D19 demo: seed FIXTURE (default bagley-father-1884), run one real research turn to turn_done with the tree-read block, print the acceptance queries; ARGS="--prompt '…' | --session <id>"
	export BLOCKED_TOOLS="$${BLOCKED_TOOLS-person_read,person_search,person_ancestors,person_record_matches,person_person_matches,person_quality,project_create}"; \
	  . apps/server/proto/env.sh && \
	  if [ -z "$$ANTHROPIC_API_KEY" ]; then echo "proto-demo: no ANTHROPIC_API_KEY in the environment or eval/.env" >&2; exit 2; fi; \
	  $(PROTO_COMPOSE) up -d --build && \
	  $(PROTO_COMPOSE) up -d --wait postgres minio elasticmq worker shim web tools && \
	  cd apps/server && uv run python proto/demo.py $(if $(FIXTURE),--fixture '$(FIXTURE)',) $(ARGS)

# D18: a session's project out of the store into files -- research.json, tree.gedcomx.json,
# results/ and images/ under OUT/<project_id>/ (OUT default apps/server/proto/exports,
# gitignored) -- for the quality eyeball and the e2e judge. Needs the stack up.
.PHONY: proto-export
proto-export: $(ENGINE_DEPS) ## D18: export SESSION=<id>'s project (research.json, tree, results/, images/) to OUT/<project_id>/ (default apps/server/proto/exports)
	@test -n "$(SESSION)" || { echo "proto-export: SESSION=<id> is required" >&2; exit 2; }
	cd apps/server && uv run python proto/export.py --session '$(SESSION)' $(if $(OUT),--out '$(abspath $(OUT))',)

# D18: grade a prototype session's exported project with the e2e harness's own judge --
# export.py's export, then eval/harness/e2e/grade_files.py (run_judge + apply_avoid_guard,
# the orchestrator's own order) in the HARNESS's venv, since apps/server and eval/harness
# are separate environments. FIXTURE is derived from the project id (proto-seed names
# projects proj_<fixture>_<6 hex>) unless given. Billed: one judge call. Needs the stack up.
.PHONY: proto-grade
proto-grade: $(ENGINE_DEPS) ## D18: grade SESSION=<id>'s exported project against its e2e fixture with the harness judge — [FIXTURE=<slug>] [OUT=<dir>]
	@test -n "$(SESSION)" || { echo "proto-grade: SESSION=<id> is required" >&2; exit 2; }
	cd apps/server && uv run python proto/grade.py --session '$(SESSION)' $(if $(FIXTURE),--fixture '$(FIXTURE)',) $(if $(OUT),--out '$(abspath $(OUT))',)

# D18's artifact: the fixture graded on both sides by one instrument, now. The harness
# side is a COMMITTED run under eval/runlogs/e2e/<fixture>/ -- the latest by name unless
# RUNLOG names one -- and its tree is re-graded here rather than read out of its log, so
# both verdicts come from the same judge call conditions. Billed: two judge calls.
.PHONY: proto-compare
proto-compare: $(ENGINE_DEPS) ## D18: one table — FIXTURE=<slug> SESSION=<id> graded on both sides (harness committed run vs prototype), [RUNLOG=<path>] [OUT=<dir>]
	@test -n "$(FIXTURE)" || { echo "proto-compare: FIXTURE=<e2e fixture slug> is required" >&2; exit 2; }
	@test -n "$(SESSION)" || { echo "proto-compare: SESSION=<id> is required" >&2; exit 2; }
	cd apps/server && uv run python proto/compare.py --fixture '$(FIXTURE)' --session '$(SESSION)' $(if $(RUNLOG),--runlog '$(abspath $(RUNLOG))',) $(if $(OUT),--out '$(abspath $(OUT))',)

# ── Search-agent prototype: D11–13 web tier (apps/server/proto/web/) ─────
# The tier runs in compose as `web` (:8085). proto-web runs it from the venv against
# the compose postgres/elasticmq instead; proto-drive is the D13 acceptance driver,
# self-contained by default (embedded Postgres via the `proto` dependency group, the
# tier in-process, no queue, the seeder standing in for the worker). BASE=… points it
# at a running stack in --worker mode — a stack has a worker (which since D9–10 runs a
# real, billed turn), and a worker racing the seeder is exactly what --seed refuses. PG_DSN defaults to the
# compose postgres. web-proto is the SPA on the SSE transport against :8085.
PROTO_PG_DSN ?= postgresql://postgres:proto@localhost:5434/proto

.PHONY: proto-web
proto-web: ## D11–12 web tier from the venv on :8085, against the compose postgres + elasticmq (a migrated database: make proto-migrate)
	cd apps/server && PG_DSN=$(PROTO_PG_DSN) QUEUE_URL=http://localhost:9324/000000000000/turns DEV_LOGIN=true \
	  GENEALOGY_S3_ENDPOINT=http://localhost:9000 GENEALOGY_S3_BUCKET=projects \
	  GENEALOGY_S3_ACCESS_KEY=proto GENEALOGY_S3_SECRET_KEY=protoproto \
	  $(PROTO_SQS_ENV) uv run python proto/web/app.py

.PHONY: proto-drive
proto-drive: ## D13 acceptance: post, stream, drop mid-turn, resume on Last-Event-ID, miss nothing (embedded Postgres + seeder; BASE=http://localhost:8085 runs --worker against a stack)
	cd apps/server && uv run --group proto python proto/drive.py $(if $(BASE),--base $(BASE) --pg-dsn $(or $(PG_DSN),$(PROTO_PG_DSN)) --worker,--embedded-pg) $(ARGS)

.PHONY: web-proto
web-proto: $(JS_DEPS) ## Web client on the SSE transport against the prototype web tier (:8085)
	cd apps/web && VITE_API_TARGET=http://localhost:8085 VITE_SESSION_TRANSPORT=sse pnpm dev

# ── Search-agent prototype: D6–8 PgS3ProjectStore (packages/engine/mcp-server/src/store/) ─────
# The Postgres+S3 ProjectStore's conformance suite needs only postgres, minio and the
# bucket one-shot — no worker, shim, queue or web tier. Same two-call shape as
# proto-up-core: `--wait` on the one-shot exits 1 the moment it finishes, so the wait
# names the two long-running services; the suite creates the bucket itself if the
# one-shot has not finished by the time it starts. The schema (U9: no initdb) comes from
# migrate.py run from the host venv, so the worker image is never built for it.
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

.PHONY: eval-ui
eval-ui: $(JS_DEPS) ## Launch the Eval CRUD UI dev server — eval/app (Next.js, :3000)
	pnpm --filter cowork-genealogy-eval-app dev

.PHONY: eval-ui-test
eval-ui-test: $(JS_DEPS) ## Eval CRUD UI tests — eval/app (vitest + tsc)
	# The typecheck is not the #1488 drift guard — `make typecheck` (turbo) now
	# covers eval/app too. It is here so the standalone target compiles the app
	# rather than only running its vitest, which it never did before.
	pnpm --filter cowork-genealogy-eval-app typecheck
	pnpm --filter cowork-genealogy-eval-app test

.PHONY: eval-ui-e2e
eval-ui-e2e: $(JS_DEPS) ## Eval CRUD UI e2e tests — eval/app (Playwright, boots Next.js)
	pnpm --filter cowork-genealogy-eval-app exec playwright install --with-deps chromium
	pnpm --filter cowork-genealogy-eval-app test:e2e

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

# The prototype's three Elastic Beanstalk source bundles (U12, docs/plan/familysearch-handoff.md),
# every dependency vendored: releases/eb-{web,tools}.zip + releases/eb-bundles.json (eb-worker.zip
# only with --tiers worker: it ships no plugin agents since #5041). The
# builder stages outside the repo and needs node >= 22 with the engine's npm, the pnpm workspace
# installed (which takes Node 22.22.2+ on 22, 24.15+ on 24, or 26+), and the network (PyPI, npm,
# the RDS truststore). pip is the version the AL2023 Python 3.12 platform ships; pyyaml is
# apps/server/uv.lock's (test_eb_bundles checks it).
# ARGS passes through to the builder only (make eb-bundles ARGS="--arch x86_64 --rds-ca FILE"); the
# verifier always dry-runs both arches, so a single-arch build fails it.
EB_PIP    := 26.2.1
EB_PYYAML := 6.0.3
EB_PLATFORM ?= linux/amd64
EB_ZIPS   := releases/eb-web.zip releases/eb-tools.zip

.PHONY: eb-bundles
eb-bundles: ## Build the web and tools Beanstalk bundles into releases/ (the worker only with ARGS="--tiers worker"): make eb-bundles [ARGS="--arch x86_64"]
	EB_CALLER_PATH="$$PATH" uv run --no-project --python 3.12 --with pip==$(EB_PIP) python scripts/eb_bundles/build.py $(ARGS)

.PHONY: eb-bundles-verify
eb-bundles-verify: ## Check releases/eb-*.zip: layout, Procfile/PORT, CA path, hook modes, offline pip dry-run per arch
	uv run --no-project --python 3.12 --with pip==$(EB_PIP) --with pyyaml==$(EB_PYYAML) python scripts/eb_bundles/verify.py $(EB_ZIPS)

.PHONY: eb-bundles-smoke
eb-bundles-smoke: ## Boot each bundle offline in Docker (AL2023 / node:24-slim): make eb-bundles-smoke [EB_PLATFORM=linux/arm64]
	uv run --no-project --python 3.12 --with pyyaml==$(EB_PYYAML) python scripts/eb_bundles/smoke.py --platform $(EB_PLATFORM)

# Run from apps/server so the header uv writes matches the committed files. `--locked`, not
# `--frozen`: a group edited in pyproject.toml without `uv lock` fails here instead of
# exporting the stale lock.
.PHONY: proto-requirements
proto-requirements: ## Export uv.lock's proto-web/proto-worker/sandbox groups to apps/server/{proto/web,proto/worker,sandbox}/requirements.txt (hashes; commit all three after any uv.lock change)
	cd apps/server && uv export --quiet --locked --only-group proto-web --no-emit-project --format requirements-txt -o proto/web/requirements.txt
	cd apps/server && uv export --quiet --locked --only-group proto-worker --no-emit-project --format requirements-txt -o proto/worker/requirements.txt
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
deploy: sandbox-image deploy-preflight ## Deploy to Fly AND rebuild the E2B agent image (needs E2B_API_KEY + the e2b CLI; single always-on machine)
	# Build context is the repo ROOT (the Dockerfile copies the pnpm workspace).
	# --ha=false: fly deploy provisions TWO machines by default; stay at count=1
	# until init_db moves to a release_command. Secrets +
	# `fly apps create` are one-time (DEVELOPMENT.md § Deploy to Fly.io).
	# NOTE: apps/web/dist is baked at build time — redeploy to ship UI changes.
	# GIT_SHA/BUILD_DATE are stamped into feedback bundles (apps/server/app/config.py).
	fly deploy --config deploy/fly.toml --dockerfile deploy/Dockerfile . --ha=false \
	  --build-arg GIT_SHA=$$(git rev-parse --short HEAD) \
	  --build-arg BUILD_DATE=$$(date -u +%Y-%m-%d)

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
