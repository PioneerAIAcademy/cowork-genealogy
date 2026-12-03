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
.PHONY: viewer
viewer: mcp-viewer-build $(ENGINE_DEPS) ## Open the MCP App viewer in a browser tab: make viewer PROJECT=<folder> [PORT=8090]
	@test -n "$(PROJECT)" || { echo "usage: make viewer PROJECT=<folder> [PORT=8090]"; exit 2; }
	@test -d "$(PROJECT)" || { echo "make viewer: no such folder: $(PROJECT)"; exit 2; }
	root="$$(cd "$(PROJECT)" && pwd)" && cd $(ENGINE_DIR) && \
	  npx tsx viewer/cli.ts --local --root "$$root" $(if $(PORT),--port $(PORT))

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

.PHONY: agent-smoke
agent-smoke: $(ENGINE_BUILD) ## Live agent-registration check (issue #939) + dead-stub MCP abort check (issue #1743)
	# Arm 1 — agent registration (issue #939). Reads the SDK init
	# handshake's agent list — no query, no model call, and no credential:
	# the bare names come from a filesystem staging nothing authenticates
	# (issue #1142, measured 2026-08-23). AGENT_SMOKE=1 turns the live test's
	# skips into hard errors. This arm now also runs in CI (server-tests.yml);
	# it stays here for a quick local re-check.
	#
	# Arm 2 — dead-stub e2e abort (issue #1743). A real run_e2e against a
	# server that dies at startup; asserts the init-message abort text and
	# the retention rule (no files written). Bills one session start (~8s),
	# so it stays hand-run — not in CI.
	cd apps/server && \
	  AGENT_SMOKE=1 \
	  uv run pytest tests/test_plugin_agents.py -q -rs
	# Arm 2 — dead-stub e2e abort (issue #1743).
	cd eval/harness && \
	  SMOKE_RUNLOG=$$(mktemp -d) && SMOKE_OUT=$$(mktemp -d) && \
	  uv run --frozen python -m e2e.run_e2e \
	    --test kenneth-quass-death \
	    --mcp-server-entry "$(CURDIR)/eval/harness/tests/fixtures/dead-stub.js" \
	    --runlog-root "$$SMOKE_RUNLOG" \
	    --skip-judge > "$$SMOKE_OUT/capture.txt" 2>&1; rc=$$?; \
	  [ "$$rc" = 2 ] || \
	    { echo "FAIL: expected exit 2, got $$rc" >&2; rm -rf "$$SMOKE_RUNLOG" "$$SMOKE_OUT"; exit 1; }; \
	  echo "--- Asserting dead-stub arm ---"; \
	  grep -q "MCP UNAVAILABLE" "$$SMOKE_OUT/capture.txt" || \
	    { echo "FAIL: output missing 'MCP UNAVAILABLE'" >&2; rm -rf "$$SMOKE_RUNLOG" "$$SMOKE_OUT"; exit 1; }; \
	  grep -q "the 'genealogy' MCP server reported 'failed'" "$$SMOKE_OUT/capture.txt" || \
	    { echo "FAIL: output missing server-reported-failed text" >&2; rm -rf "$$SMOKE_RUNLOG" "$$SMOKE_OUT"; exit 1; }; \
	  grep -q "STUB-MARKER" "$$SMOKE_OUT/capture.txt" || \
	    { echo "FAIL: output missing stub stderr (STUB-MARKER)" >&2; rm -rf "$$SMOKE_RUNLOG" "$$SMOKE_OUT"; exit 1; }; \
	  [ -z "$$(find "$$SMOKE_RUNLOG" -type f 2>/dev/null | head -1)" ] || \
	    { echo "FAIL: runlog-root should hold no files but found:" >&2; find "$$SMOKE_RUNLOG" -type f >&2; rm -rf "$$SMOKE_RUNLOG" "$$SMOKE_OUT"; exit 1; }; \
	  rm -rf "$$SMOKE_RUNLOG" "$$SMOKE_OUT"; \
	  echo "Dead-stub arm: PASS"

.PHONY: probe-agent-binding
probe-agent-binding: $(ENGINE_BUILD) ## Live probe: do an agent's tools:/disallowedTools: actually bind under bypassPermissions? (12 short sessions, hosted + prototype, ~$3.60)
	# agent-smoke above reads what the runtime RESOLVED; this reads what it
	# BOUND, which is the gap issue #1084 names. Six arms — granted, granted
	# AND denied, omitted — each with tool search off and on, spawn a probe
	# agent and check whether a harmless tool call actually landed, read off
	# the tool_result rather than the agent's own prose.
	#
	# Answered 2026-08-30 (Claude Code 2.1.220, SDK 0.2.128): BOTH bind, so a
	# deny is redundant with omitting the tool. Re-run when the CLI or the SDK
	# moves, or before adding a deny on the strength of it binding.
	# Re-run 2026-10-20 (Claude Code 2.1.294, SDK 0.2.165): BOTH bind, all 12 arms.
	# Re-run 2026-10-22 (Claude Code 2.1.308, SDK 0.2.172): BOTH bind, all 12 arms, twice
	# (the second with the plugin hook also matching Agent|Task).
	# Bills ~$3.60 (hosted and prototype option sets, 6 arms each).
	cd apps/server && \
	  ANTHROPIC_API_KEY="$${ANTHROPIC_API_KEY:-$$(grep -E '^ANTHROPIC_API_KEY=' $(EVAL_ENV) | cut -d= -f2-)}" \
	  uv run python dev/probe_agent_binding.py

.PHONY: probe-auto-memory
probe-auto-memory: $(ENGINE_BUILD) ## Live probe: does CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 actually stop a memory write? (issue #4778; 2 short sessions)
	# test_auto_memory_off.py proves the CLI offers no memory block; this runs
	# the real agent twice and proves no memory file lands.
	#
	# Control arm is "0" (forced_on), not unset: per the bundled CLI's Nm()/Z8(),
	# a falsy value returns before swt() and the autoMemoryEnabled setting, so it
	# is the stronger control and it tests the polarity live.
	#
	# An EMPTY control arm is reported VOID, not PASS: the model must choose to
	# persist a memory, so an empty control and a working fix look identical.
	# Both arms redirect HOME and CLAUDE_CONFIG_DIR into a tempdir, and the probe
	# fails if the operator's own ~/.claude/projects changed.
	cd apps/server && \
	  ANTHROPIC_API_KEY="$${ANTHROPIC_API_KEY:-$$(grep -E '^ANTHROPIC_API_KEY=' $(EVAL_ENV) | cut -d= -f2-)}" \
	  uv run python dev/probe_auto_memory.py

.PHONY: probe-agent-nesting
probe-agent-nesting: $(ENGINE_BUILD) ## Live probe: can a plugin agent spawn another in the hosted loader, and under Task or Agent? (issue #2817; 6 sessions, ~$5)
	# Main thread -> probe-driver-<arm> -> probe-leaf. Four arms grant the driver
	# Task, Agent, both, or neither; the neither arm is the control and must not
	# spawn. The verdict is read off the message stream, never the agents' prose.
	#
	# Answered 2026-09-23 (Claude Code 2.1.220, SDK 0.2.128): yes, at depth 2, and
	# the tool is Agent -- a Task grant resolves to it. The SDK streams no depth-2
	# messages. A driver spawning three real record-extractors (since retired; the
	# extractor arms now spawn record-structurer) in parallel ran
	# them concurrently: 694 s wall against ~1,419 s back to back, every write
	# landed. Re-run when the CLI or the SDK moves.
	cd apps/server && \
	  ANTHROPIC_API_KEY="$${ANTHROPIC_API_KEY:-$$(grep -E '^ANTHROPIC_API_KEY=' $(EVAL_ENV) | cut -d= -f2-)}" \
	  uv run python dev/probe_agent_nesting.py

.PHONY: hook-smoke
hook-smoke: $(ENGINE_BUILD) ## Live probe: does the plugin's PreToolUse hook actually BIND in the hosted SDK loader? Owner routing, the fork deny and the agent-only deny (issues #1160, #3528; 6 short sessions)
	# plugin-hooks.test.ts covers the guard script's DECISIONS. This covers its
	# BINDING -- whether a runtime reads hooks/hooks.json, matches a real tool
	# call, shells the command and blocks. Nothing else checks that, in any
	# tier, and the failure is silent: the script's contract is "never raise,
	# fall through to allowing the call", so a hook that stops binding looks
	# exactly like a hook with no opinion.
	#
	# Provokes a main-thread research_append on proof_summaries -- the arm with
	# no redundant copy in the hosted path -- clears the SDK-side hook so the
	# deny is attributable, and requires the guard script's own reason text.
	# Arm B re-runs the turn with hooks/ removed; if that denies too, the run is
	# VOID rather than green.
	#
	# Answered 2026-09-09 (Claude Code 2.1.258, SDK 0.2.128): the hosted
	# loader DOES bind it -- arm A denied with the guard's own reason text,
	# arm B (hooks/ removed) did not. Re-run when the CLI or the SDK moves.
	# Re-run 2026-10-20 (Claude Code 2.1.294, SDK 0.2.165): BOUND, same verdict.
	# Re-run 2026-10-22 (Claude Code 2.1.308, SDK 0.2.172): BOUND on both cases. The
	# fork case runs with CLAUDE_CODE_FORK_SUBAGENT unset, as Cowork does: arm A was
	# denied with FORK_REASON, and arm B (hooks/ removed) ran a real fork.
	# The agent-only case (issue #3528) provokes a main-thread convert_calendar,
	# which reaches the script only through the matcher's AGENT_ONLY_TOOLS
	# alternative, and requires agent_only_reason's text. First run 2026-10-29
	# (Claude Code 2.1.308, SDK 0.2.172): BOUND on all three cases.
	# The read case (issue #3836) provokes a built-in Read of research.json and requires
	# READ_REASON's text. First run 2026-11-05 (Claude Code 2.1.308, SDK 0.2.172, macOS): BOUND.
	# The relay case spawns a plugin agent on a hosted plane and requires agent_relay_note.py's
	# PostToolUse note in the session transcript. First run 2026-11-24 (SDK 0.2.172, macOS): BOUND
	# on all five cases. A VOID arm (the Haiku main thread made no call) runs again, three times at most.
	#
	# A pass proves the HOSTED loader binds. Cowork is a different loader,
	# reachable only by a human in a live session, so the Cowork gap (docs/architecture.md
	# §9.4 gap 1) stays on the nothing-checks register either way. A person saw the
	# read case bind in Cowork on 2026-11-05 (one session, Windows); nothing re-runs it.
	# Hard-errors without a key rather than
	# skipping -- agent-smoke's exit-0 skip is how an unrunnable check reads as
	# a passing one.
	cd apps/server && \
	  ANTHROPIC_API_KEY="$${ANTHROPIC_API_KEY:-$$(grep -E '^ANTHROPIC_API_KEY=' $(EVAL_ENV) | cut -d= -f2-)}" \
	  uv run python dev/probe_hook_binding.py

.PHONY: probe-p1-resume
probe-p1-resume: $(ENGINE_BUILD) ## P1 cross-process resume probe (docker postgres + 2 billed turns): make probe-p1-resume VARIANT=clean|mid-delegation|mid-model-call|forced
	docker start p1-postgres >/dev/null 2>&1 || docker run -d --name p1-postgres -e POSTGRES_PASSWORD=p1 -e POSTGRES_DB=p1 -p 5433:5432 postgres:16-alpine >/dev/null
	@for i in $$(seq 1 60); do docker exec p1-postgres pg_isready -U postgres >/dev/null 2>&1 && break; sleep 0.5; done
	@docker exec p1-postgres pg_isready -U postgres >/dev/null 2>&1 || { echo "p1-postgres is not accepting connections after 30s"; exit 1; }
	cd apps/server && \
	  ANTHROPIC_API_KEY="$${ANTHROPIC_API_KEY:-$$(grep -E '^ANTHROPIC_API_KEY=' $(EVAL_ENV) | cut -d= -f2-)}" \
	  uv run python -m dev.p1.kill_resume --variant $(or $(VARIANT),clean)

.PHONY: probe-bash-deny
probe-bash-deny: $(ENGINE_BUILD) ## D1–2 probe: is disallowed_tools=["Bash",…] a pool removal or a call-time refusal under the prototype option set? (3 short billed sessions)
	cd apps/server && \
	  ANTHROPIC_API_KEY="$${ANTHROPIC_API_KEY:-$$(grep -E '^ANTHROPIC_API_KEY=' $(EVAL_ENV) | cut -d= -f2-)}" \
	  uv run python -m dev.p1.probe_bash_deny

.PHONY: probe-registration
probe-registration: $(ENGINE_BUILD) ## D1–2 probe: do the plugin agents register under bare names via agents=, and does the CLI spawn convert-dates by that name? (1 billed session + 1 subagent turn)
	cd apps/server && \
	  ANTHROPIC_API_KEY="$${ANTHROPIC_API_KEY:-$$(grep -E '^ANTHROPIC_API_KEY=' $(EVAL_ENV) | cut -d= -f2-)}" \
	  uv run python -m dev.p1.probe_registration

.PHONY: probe-bedrock-parity
probe-bedrock-parity: $(ENGINE_BUILD) ## P3 probe: tool search, 1h cache TTL, interleaved thinking, 1M beta and context_management on Bedrock direct vs first-party (4 billed sessions, ~8 min; SKIP_WAIT=1 for a smoke): make probe-bedrock-parity [OUT=dir]
	cd apps/server && \
	  ANTHROPIC_API_KEY="$${ANTHROPIC_API_KEY:-$$(grep -E '^ANTHROPIC_API_KEY=' $(EVAL_ENV) | cut -d= -f2-)}" \
	  uv run python -m dev.p1.probe_bedrock_parity $(if $(OUT),--out $(OUT)) $(if $(filter 1 true yes on,$(SKIP_WAIT)),--skip-wait,)

.PHONY: probe-gateway-path
probe-gateway-path: $(ENGINE_BUILD) ## P3b probe: the CLI behind a non-anthropic ANTHROPIC_BASE_URL (a logging pass-through to api.anthropic.com) vs first-party — tool-search gate, eager tool load, cache_control ttls and betas on the wire (5 short billed sessions, cents): make probe-gateway-path [OUT=dir] [ARMS=a,b]
	cd apps/server && \
	  ANTHROPIC_API_KEY="$${ANTHROPIC_API_KEY:-$$(grep -E '^ANTHROPIC_API_KEY=' $(EVAL_ENV) | cut -d= -f2-)}" \
	  uv run python -m dev.p1.probe_gateway_path $(if $(OUT),--out $(OUT)) $(if $(ARMS),--arms $(ARMS))

# ── Search-agent prototype: D3 compose skeleton (apps/server/proto/) ─────
# postgres :5434 (5433 is the P1 probe's p1-postgres), minio :9000/:9001,
# elasticmq :9324, plus the worker (D9–10; built from the repo root, see the compose
# file) and the sqsd shim built from ./shim. Plan: docs/plan/search-agent-prototype.md,
# "Week 1" D3 and "Week 2" D9–10.
# proto-up waits in a second call that names the long-running services only:
# `up --wait` on the whole stack exits 1 the moment the minio-init one-shot
# exits 0 (Compose v5.1.4) and abandons the wait before the worker is healthy.
PROTO_COMPOSE := docker compose -f apps/server/proto/docker-compose.yml

# apps/server/proto/env.sh, sourced first, exports the model keys only (ANTHROPIC_API_KEY
# and OPENROUTER_API_KEY: the caller's, else eval/.env), never echoed; a changed key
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
# failing on any skipped test, then the harness's --store pg cases, then
# proto-store-test's keyless arm. CI's twin is engine-tests.yml's vitest-pg job.
# Static keys, with exported AWS_* unset as above.
.PHONY: engine-test-pg
engine-test-pg: proto-up-store $(ENGINE_DEPS) ## U15: engine vitest suite on the Postgres/S3 store (compose postgres/minio), nothing may skip
	cd $(ENGINE_DIR) && env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY PROTO_STORE=pg \
	  PROTO_PG_DSN=$(PROTO_PG_DSN) PROTO_S3_ENDPOINT=http://localhost:9000 \
	  PROTO_S3_BUCKET=projects PROTO_S3_ACCESS_KEY=proto PROTO_S3_SECRET_KEY=protoproto \
	  npm test
	cd eval/harness && env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY \
	  PROTO_PG_DSN=$(PROTO_PG_DSN) PROTO_S3_ENDPOINT=http://localhost:9000 \
	  PROTO_S3_BUCKET=projects PROTO_S3_ACCESS_KEY=proto PROTO_S3_SECRET_KEY=protoproto \
	  uv run --frozen pytest -q -rs tests/unit/test_pg_store_switch.py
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
# GENEALOGY_* values; its base config is this host's config.json, hence
# --host-config. BASE=http://127.0.0.1:8787 runs the same smoke against the compose `tools`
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
	  npx tsx dev/smoke-http.ts --base "http://127.0.0.1:$$port" --project-id "$$id" --project-path /project --host-config $(smoke_offline_flag) $(smoke_connector_flag) --pg-dsn '$(PROTO_PG_DSN)' || status=$$?; \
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

.PHONY: replay-check
replay-check: ## Acceptance check for the write-replay engine: reconstruct every committed e2e run and compare against its final-state sidecar
	# Offline and free — no API key, no live calls. Reports reconstruction
	# fidelity per section; it is a REPORT, not a gate (the corpus grows weekly
	# and the rate moves with it). Measured 2026-08-23: 21/157 (13%) exact id
	# match on all 12 sections, down from 136/154 (88%) recorded 2026-08-15.
	# CAUSE: the e2e capture strip, not harness/replay.py, which is
	# byte-identical across the drop — the strip dropped the response_summary
	# this engine reads its ids out of. Fixed forward, so the strip now keeps a
	# remnant; the runs already stripped are not recoverable, so the rate returns
	# only as new runs age in. Read the current number from a run, not from this
	# comment. Run after any change to harness/replay.py.
	cd eval/harness && uv run python scripts/check_replay_fidelity.py

.PHONY: unit-relay-fidelity
unit-relay-fidelity: ## How much of an agent's return survives the main thread's relay — offline report over committed unit run logs, never a gate
	# NOT replay-check above, which is one letter away and replays e2e runs.
	# Report only: the direct block measures the HARNESS DISPATCHER, not
	# production, so nothing here gates a build or reaches the judge (#3188).
	cd eval/harness && uv run python scripts/relay_fidelity_report.py

.PHONY: e2e-relay-fidelity
e2e-relay-fidelity: ## How much of a subagent's return survives the relay on a REAL route, scored to the end of its turn, plus search-external-sites link survival — offline report over committed e2e run logs: make e2e-relay-fidelity [TEST=<slug>] [SINCE=14|all|YYYY-MM-DD]
	# The production counterpart of unit-relay-fidelity above, which measures
	# the harness dispatcher. A return is scored against the main thread's words
	# up to the end of its turn, and search-external-sites links are counted
	# whole. Windowed to 14 days like every aggregating e2e
	# reader; SINCE=all opts out. Reports its denominators: a log below
	# harness_schema_version 8 records an Agent return cut at 500 chars and a
	# narration with no `thread` tag, so it is unscorable rather than clean.
	# Exits 2 when nothing was scored: a prose warning beside a success exit
	# just relocates the silent zero to the exit code.
	cd eval/harness && uv run python scripts/relay_fidelity_report.py --production $(if $(SINCE),--since $(SINCE),) $(if $(TEST),--test $(TEST),)

.PHONY: replay-sizes
replay-sizes: $(ENGINE_BUILD) ## Replay committed e2e tool calls against a base and a candidate engine build and diff answer sizes — zero model calls, zero network: make replay-sizes [BASE=<ref>] [TEST=<slug>] [TOOLS=a,b] [SECTION=a,b] [TRACKED_ONLY=1] [JSON=<path>]
	# T1.4 of docs/plan/cost-latency-10x.md. Re-asks every recorded call to the
	# local-state read tools (research_query, project_context, person_warnings,
	# merge_warnings, validate_research_schema — ~36% of recorded answer chars)
	# to the BASE build (default: merge-base with origin/main, built once into a
	# cached sparse worktree under $$TMPDIR/genealogy-replay-builds/; remove with
	# `git worktree remove <dir>`) and to the working-tree build, over
	# research.json rebuilt as of each call (harness/replay.py) and the run's
	# FINAL tree (approximate). The headline is candidate - base, never vs the
	# recorded size. FamilySearch/wiki tools are listed as NOT REPLAYED (T1.4c).
	# Exit 2: selection, usage or build error. Exit 3: the replay is not
	# measuring what it claims (rebase broke, state errors over the margin, a
	# read wrote files, a network call) — it refuses to print a misleading 0%.
	cd eval/harness && uv run python -m e2e.replay_sizes $(if $(BASE),--base $(BASE),) $(if $(TEST),--test $(TEST),) $(if $(TOOLS),--tools $(TOOLS),) $(if $(SECTION),--section $(SECTION),) $(if $(TRACKED_ONLY),--tracked-only,) $(if $(JSON),--json $(abspath $(JSON)),)

.PHONY: replay-collapse
replay-collapse: $(ENGINE_BUILD) ## Replay recorded research_query walks against the one call that replaces each — rule plan-log (log×planItemId walk -> log×questionId, T2.1) and rule plural-id (one-id walks -> one call with a list of ids, T2.3) — zero model calls: make replay-collapse [RULE=plan-log|plural-id] [BASE=<ref>] [TEST=<slug>] [TRACKED_ONLY=1] [JSON=<path>]
	# Proves the replacement returns EXACTLY what the walk read (plan-log: an
	# oracle computed from the rebuilt notes; plural-id: the base build's own
	# singular pages, unioned in document order, with count and countById right
	# on every page), and that the walk it is compared against is the real one:
	# each replayed walk call's count must equal the count the run recorded,
	# else exit 3 (plural-id classifies a miss: source-id-unstamped is allowed,
	# ledger-missing-writes only for its pinned groups). Reports N walk calls ->
	# M replacement calls. Exit 1 = the candidate lacks the filter (plan-log), or
	# answered a list wrong or past the 50,000-char spill (plural-id: wrong /
	# spill); exit 2 = nothing comparable (e.g. every group unverifiable after a
	# capture strip); exit 3 = integrity.
	cd eval/harness && uv run python -m e2e.replay_collapse $(if $(RULE),--rule $(RULE),) $(if $(BASE),--base $(BASE),) $(if $(TEST),--test $(TEST),) $(if $(TRACKED_ONLY),--tracked-only,) $(if $(JSON),--json $(abspath $(JSON)),)

.PHONY: eval-skill
eval-skill: $(ENGINE_BUILD) ## Run the skill eval harness, rebuilding first: make eval-skill SKILL=tree-edit [CONCURRENCY=8] [STORE=pg]; SKILL="a b c" runs several in one pool
	# $(ENGINE_BUILD) rebuilds packages/engine/mcp-server/build/ only when its
	# source/deps changed, so the harness's "mcp-server build is stale" check
	# (exit 2) passes. A bare --skill run is releasable: writes a v{N}_<ts>.json
	# candidate. uv auto-syncs the harness venv on invocation.
	#
	# SKILL may name several skills (quote them): make eval-skill SKILL="tree-edit timeline".
	# They share one bounded pool — the safe way to cover multiple skills — and
	# each writes its own releasable run log. Do NOT instead launch several
	# `make eval-skill` processes at once; concurrent SDK subprocesses SIGKILL.
	#
	# CONCURRENCY is optional: how many tests run in parallel. Omit it to let
	# the harness pick a RAM-aware default (~1 per 2 GiB of RAM the OS reports,
	# floor 1, cap 8 — the kernel always reports under the nominal figure, so a
	# nominal 8 GiB box reports about 7.7 and resolves to 3, a 16 GiB one about
	# 15.4 and resolves to 7). Override for a bigger box or tighter API rate
	# limits, e.g. CONCURRENCY=8 — or CONCURRENCY=1 on a small box, where the
	# RAM-derived default still SIGKILLs.
	# The floor is 1, not 4: it exists only to forbid 0 and must not override
	# the RAM measurement upward (#1026, `_MIN_AUTO_CONCURRENCY` in
	# run_tests.py). This comment said "floor 4" until 2026-09-07 and sent a
	# plan out with the wrong number.
	#
	# TOOL_SEARCH=0 loads every tool schema up front (default on, as the corpus
	# runs). Experiment-only: the run log is a scratch_<ts>.json, never a candidate.
	#
	# STORE=pg (U15) runs every live tool on PgS3ProjectStore against the compose
	# Postgres + MinIO, started here: non-releasable, logged to eval/runlogs/unit-pg/.
	@test -n "$(SKILL)" || { echo "ERROR: set SKILL, e.g. make eval-skill SKILL=tree-edit" >&2; exit 1; }
	$(if $(filter pg,$(STORE)),$(MAKE) proto-up-store,@true)
	cd eval/harness && $(if $(filter pg,$(STORE)),env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY PROTO_PG_DSN=$(PROTO_PG_DSN) PROTO_S3_ENDPOINT=http://localhost:9000 PROTO_S3_BUCKET=projects PROTO_S3_ACCESS_KEY=proto PROTO_S3_SECRET_KEY=protoproto,) uv run python run_tests.py --skill $(SKILL) $(if $(CONCURRENCY),--concurrency $(CONCURRENCY),) $(if $(filter 0 false no off,$(TOOL_SEARCH)),--no-tool-search,) $(if $(filter pg,$(STORE)),--store pg,)

.PHONY: gate-skill
gate-skill: $(ENGINE_BUILD) ## Gate a candidate SKILL.md edit vs its step-4 run-log baseline on the mined test (advisory; writes no run-logs): make gate-skill SKILL=tree-edit TEST=ut_tree_edit_007 [DIMENSION="Correctness"]
	# The verify step of the skill-improvement loop (docs/skill-lifecycle.md §6).
	# Runs the mined motivating test on your working-tree
	# candidate (one side, mock-backed) and compares to the incumbent scores from the
	# skill's most recent run-log — the pre-edit `make eval-skill` run you did at
	# step 4, with human .ann corrections overlaid. Prints a per-dimension comparison
	# + a LOOKS GOOD / NEEDS YOUR EYES / INCONCLUSIVE signal. Measurement only — a
	# person adopts. Writes no run-logs, needs no git, never mutates the tree. Apply
	# the improver's edits to the working-tree SKILL.md FIRST, then gate; DIMENSION
	# names the failing dimension the edit targets (optional).
	@test -n "$(SKILL)" || { echo "ERROR: set SKILL, e.g. make gate-skill SKILL=tree-edit TEST=ut_tree_edit_007" >&2; exit 1; }
	@test -n "$(TEST)" || { echo "ERROR: set TEST (the mined test id), e.g. make gate-skill SKILL=tree-edit TEST=ut_tree_edit_007" >&2; exit 1; }
	cd eval/harness && uv run python skill_gate.py --skill $(SKILL) --test $(TEST) $(if $(DIMENSION),--dimension "$(DIMENSION)",)

.PHONY: eval-timings
eval-timings: ## Weekly timing review: scan the latest run log per skill, rank the slowest tests + flag why (LONG/RETRY/LOCAL?). Read-only. [TOP=20] [SINCE=all|N|YYYY-MM-DD]
	# Reads the timing instrumentation already in the run logs — does NOT
	# re-run anything. Use it to spot makespan long poles and the stall tax
	# week over week. TOP overrides how many slowest tests to list.
	# Shows every skill and MARKS the stale ones (newest run log >14d), sorted
	# last, with a named summary. It does not filter: this is one row per
	# skill, so a date cut would delete the skill rather than narrow a sample —
	# hiding the very thing to act on, that it needs a re-run. SINCE=N filters
	# when you want it.
	cd eval/harness && uv run python -m scripts.timing_report $(if $(TOP),--top $(TOP),) $(if $(SINCE),--since $(SINCE),)

.PHONY: prune-runlogs
prune-runlogs: ## Maintenance sweep over the committed run logs: make prune-runlogs [REHASH=1] [PRUNE=1|K] [STRIP=1|DAYS] [DRY=1]
	# Read-modify-write over eval/runlogs/. Commit the result.
	#
	# You should not normally need PRUNE: the harness prunes to the newest 5
	# candidates per skill on every write (harness/runlog.py), so the cap holds
	# on its own. This is the catch-up sweep and the escape hatch for a
	# different K.
	#
	# REHASH=1 migrates pre-v3 logs (snapshot content -> sha256 digests,
	# dropping dead mcp-server/src keys). Idempotent, and exact — the stored
	# value is the same normalized string build_snapshot hashes, so no re-run
	# is needed and no skill's active state changes.
	#
	# STRIP=1 reduces response_summary to its replay remnant in e2e run logs
	# older than 14 days (STRIP=N for a different window), keeping tool / args /
	# is_error plus the ids harness/replay.py reads back. Unlike the unit corpus
	# this is keyed on age and strips rather than deletes — e2e has no per-skill
	# run-log invariant to protect. It is NOT a field nothing reads: replay.py
	# takes entryIds out of it, did_not_land reads the no-project marker, and
	# test_e2e_mcp_health replays four exempt runs through it. Believing
	# otherwise is what cost the replay engine 88% of its fidelity. The
	# .ann.json / .final-tree / .final-research calibration triple is never
	# touched at any age.
	cd eval/harness && uv run python -m scripts.prune_runlogs \
	  $(if $(REHASH),--rehash,) \
	  $(if $(PRUNE),--prune-unit $(if $(filter-out 1,$(PRUNE)),$(PRUNE),),) \
	  $(if $(STRIP),--strip-e2e-captures $(if $(filter-out 1,$(STRIP)),$(STRIP),),) \
	  $(if $(DRY),--dry-run,)

.PHONY: optimize-skill
optimize-skill: ## Tune a skill's SKILL.md description from its tests' trigger queries (on-demand; needs claude CLI + network): make optimize-skill SKILL=research
	# Builds a [{query,should_trigger}] set from the unit-test corpus, then runs the
	# vendored skill-creator run_loop (real `claude -p`, blinded train/test split,
	# best-by-held-out-score). Tunes the DESCRIPTION only — never runs the skill or
	# any MCP tool. NOT in CI (incurs model cost). Apply best_description as a
	# human-reviewed SKILL.md edit. Output (results.json + report.html) lands in
	# eval/runlogs/optimizer/<ts>/. Override the model with MODEL=<id>.
	@test -n "$(SKILL)" || { echo "ERROR: set SKILL, e.g. make optimize-skill SKILL=research" >&2; exit 1; }
	cd eval/triggering && uv run python build_eval_set.py --skill $(SKILL)
	cd eval/triggering && uv run python -m scripts.run_loop \
	  --eval-set eval_sets/$(SKILL).json \
	  --skill-path ../../packages/engine/plugin/skills/$(SKILL) \
	  --model "$(if $(MODEL),$(MODEL),claude-sonnet-4-6)" --results-dir ../runlogs/optimizer --verbose

.PHONY: e2e-preflight
e2e-preflight: ## Check a machine is ready to run e2e tests (FS login, built server, API key, deps, live MCP connection, OpenRouter key, live FS search ~60s)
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
malachi-wipe: ## Delete Postgres and MinIO data: CONFIRM=yes. Keeps backups, logs and the env file
	$(MALACHI) wipe

.PHONY: malachi-watch
malachi-watch: ## One watch tick: save web and tools logs, run malachi-check, mail on the 2nd failure in a row and on recovery [PUBLIC=1]
	$(MALACHI) watch

.PHONY: malachi-watch-install
malachi-watch-install: ## Run malachi-watch PUBLIC=1 every 5 minutes from a systemd user timer (Linux; needs lingering, which it never turns on)
	$(MALACHI) watch-install

.PHONY: malachi-watch-remove
malachi-watch-remove: ## Stop and delete the watch timer
	$(MALACHI) watch-remove

.PHONY: malachi-rehearsal
malachi-rehearsal: ## Bring the whole stack up, through every target but malachi-prune, on this Mac under its own name; cleans up after itself
	apps/server/proto/malachi/rehearsal.sh

# ── Source screen (issue #3408) ──
# Every path is outside the repo: the truth set is restricted. Report counts only.
.PHONY: source-screen-snapshot source-screen-attachments source-screen-tree-sources source-screen-baseline source-screen-plant source-screen-screen source-screen-judge source-screen-score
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

source-screen-judge: $(ENGINE_BUILD) ## Run the source-evaluation agent over a snapshot, on your Claude subscription: make source-screen-judge SNAPSHOT=<dir>
	@test -n "$(SNAPSHOT)" || { echo "ERROR: set SNAPSHOT" >&2; exit 1; }
	cd eval/harness && uv run python source_screen_judge.py --snapshot "$(abspath $(SNAPSHOT))"

source-screen-score: $(ENGINE_DEPS) ## Score findings against the fixture spec: make source-screen-score FINDINGS="<dir>/baseline.jsonl <dir>/judge.jsonl <dir>/screen.jsonl"
	@test -n "$(FINDINGS)" || { echo "ERROR: set FINDINGS" >&2; exit 1; }
	cd $(ENGINE_DIR) && npx tsx dev/source-screen.ts score --spec dev/source-screen-fixtures.json $(foreach f,$(FINDINGS),--findings "$(abspath $(f))")

# ── Matcher accuracy (issue #3553; docs/specs/e2e-test-spec.md §3.6.2) ──
# Live and unbilled, but needs a FamilySearch session, so no CI job runs it.
.PHONY: matcher-accuracy
matcher-accuracy: $(ENGINE_DEPS) ## Score the matcher on the record-hint fixtures' same/different hints (needs a FamilySearch login: make e2e-login); fails when AUC < MIN_AUC (default 0.65) — [MIN_AUC=0.7] [REFRESH=1] [CSV=<path>]
	cd $(ENGINE_DIR) && MIN_AUC='$(MIN_AUC)' npx tsx dev/matcher-accuracy.ts $(if $(filter 1 true yes on,$(REFRESH)),--refresh,) $(if $(CSV),--csv "$(abspath $(CSV))")

.PHONY: e2e-run
e2e-run: $(ENGINE_BUILD) ## Run ONE e2e benchmark fixture against live FamilySearch (expensive): make e2e-run TEST=kenneth-quass-death
	# Changed this recipe? Keep eval/RunE2E.bat in sync — it is the Windows
	# entry point and reimplements this rather than shelling out to make.
	# $(ENGINE_BUILD) rebuilds the MCP server only when stale. The run hits
	# live FamilySearch (needs `login` first) and the judge needs an
	# ANTHROPIC_API_KEY (shell or eval/.env). Expensive: about an hour and
	# single-digit dollars, with a long tail.
	# Keep the machine awake for the whole run — see eval/README.md "Keep the
	# machine awake" (a sleep inflates real-clock time; the harness flags it).
	# Reasoning is pinned so runs are reproducible (see the runlog's usage block:
	# agent_model / subagent_model_override / effort_level / max_output_tokens / cli_version).
	# Override:
	#   EFFORT_LEVEL       low|medium|high|xhigh|max   (main thread; default = packages/engine/plugin/main-thread.json)
	#   MAX_OUTPUT_TOKENS  e.g. 16000                  (default = CLI default, 32000)
	#   AGENT_MODEL        e.g. claude-sonnet-4-6       (parent + all subagents; default = each agent's pin)
	#   DENY_SHELL         1                             (default off; P2 — deny Bash/PowerShell)
	#   DENY_PROJECT_READS 1                             (default off; P2 — deny Read/Grep/Glob of the project folder)
	#   CONTEXT_1M         1                             (default off; ask for the 1M context window)
	#                                                    NOT corpus-comparable: a 1M window changes the compaction count and
	#                                                    cache-gap structure. Do NOT commit the run under eval/runlogs/e2e/ —
	#                                                    CI rejects it (check_e2e_fixtures.py). Keep it in a sibling directory.
	#   TOOL_SEARCH        0                             (default on; 0 loads every tool schema up front — experiment-only, refused
	#                                                    without RUNLOG_ROOT outside eval/runlogs/e2e/, and silences the #941 backstop)
	#   RUNLOG_ROOT        e.g. ../cost-latency-data/runs (default eval/runlogs/e2e/; where the run log is written)
	# A/B these to find what clears a runaway-thinking subagent freeze
	# (check subagents[].runaway_thinking; if it is empty, read
	# subagent_capture_status before reading that as 'no runaway').
	# e.g. make e2e-run TEST=... AGENT_MODEL=claude-sonnet-4-6
	@test -n "$(TEST)" || { echo "ERROR: set TEST, e.g. make e2e-run TEST=kenneth-quass-death" >&2; exit 1; }
	@test -z "$(RESUME_ON_STALL)" || { echo "ERROR: RESUME_ON_STALL was removed: every e2e run is a step-mode run, which ends on a stall rather than resuming." >&2; exit 1; }
	cd eval/harness && uv run python -m e2e.run_e2e --test $(TEST) $(if $(EFFORT_LEVEL),--effort-level $(EFFORT_LEVEL),) $(if $(MAX_OUTPUT_TOKENS),--max-output-tokens $(MAX_OUTPUT_TOKENS),) $(if $(AGENT_MODEL),--agent-model $(AGENT_MODEL),) $(if $(filter 1 true yes on,$(DENY_SHELL)),--deny-shell,) $(if $(filter 1 true yes on,$(DENY_PROJECT_READS)),--deny-project-reads,) $(if $(filter 1 true yes on,$(CONTEXT_1M)),--context-1m,) $(if $(filter 0 false no off,$(TOOL_SEARCH)),--no-tool-search,) $(if $(RUNLOG_ROOT),--runlog-root $(abspath $(RUNLOG_ROOT)),)

.PHONY: e2e-single-ask
e2e-single-ask: $(ENGINE_BUILD) ## Run the single-ask e2e panel — one ordinary turn per fixture, graded on which unit ran and what was saved (live, billed): make e2e-single-ask [TEST=<slug>]
	# Fixtures: eval/tests/e2e-single-ask/<slug>/. Run logs: eval/runlogs/e2e-single-ask/<slug>/
	# (siblings of the autonomous trees on purpose — docs/specs/e2e-test-spec.md §16).
	# No judge and no ANTHROPIC_API_KEY check: the grade is deterministic.
	# Override: EFFORT_LEVEL (main thread; default = main-thread.json), AGENT_MODEL (parent + all subagents).
	cd eval/harness && uv run python -m e2e.run_single_ask $(if $(TEST),--test $(TEST),) $(if $(EFFORT_LEVEL),--effort-level $(EFFORT_LEVEL),) $(if $(AGENT_MODEL),--agent-model $(AGENT_MODEL),)

.PHONY: e2e-lite-run
e2e-lite-run: $(ENGINE_BUILD) ## Run one lite e2e run: Opus 5.5 with the genealogy server, no plugin, graded from its reply (live, billed; DRY_RUN=1 sends nothing): make e2e-lite-run TEST=<slug> [DENY=<tool>,<tool>] [DRY_RUN=1]
	# Fixtures: the autonomous ones, eval/tests/e2e/<slug>/, read only. Run logs:
	# eval/runlogs/e2e-lite/<slug>/ (docs/specs/e2e-test-spec.md §17).
	# DENY: bare tool names refused on top of the answer-hiding set; the run log records the list.
	# Override: AGENT_MODEL (default claude-opus-5-5), EFFORT_LEVEL (default: the CLI's own),
	# MAX_BUDGET_USD (a hard stop; default none: the fixture's max_cost_usd only labels the
	# run cost_cap, as e2e-test-spec.md §6). The judge is the fixture's own. Live runs are
	# refused while the server is still the old stack (issue #4960); DRY_RUN=1 runs then too,
	# needing only a Claude sign-in.
	@test -n "$(TEST)" || (echo "TEST=<slug> is required" >&2; exit 2)
	cd eval/harness && uv run python -m e2e.run_lite --test $(TEST) $(if $(DENY),--deny $(DENY),) $(if $(DRY_RUN),--dry-run,) $(if $(AGENT_MODEL),--agent-model $(AGENT_MODEL),) $(if $(EFFORT_LEVEL),--effort-level $(EFFORT_LEVEL),) $(if $(MAX_BUDGET_USD),--max-budget-usd $(MAX_BUDGET_USD),)

.PHONY: e2e-lite-grade
e2e-lite-grade: ## Grade an old-stack run from its final reply (one judge call, billed): make e2e-lite-grade RUN=<run-<ts>.json>
	# Writes eval/runlogs/e2e-lite/<slug>/old-stack-run-<ts>.reply-grade.json; never touches
	# the old run's files or its tree-based .ann.json (docs/specs/e2e-test-spec.md §17).
	@test -n "$(RUN)" || (echo "RUN=<old-stack run-<ts>.json> is required" >&2; exit 2)
	cd eval/harness && uv run python -m e2e.run_lite --grade-run $(abspath $(RUN))

.PHONY: e2e-view
e2e-view: ## Load the latest e2e run into the Research Viewer (eval/e2e-view): make e2e-view TEST=kenneth-quass-death
	# Copies the newest run's final tree + research.json into eval/e2e-view/
	# (the shape the viewer opens + live-watches). Open that folder once in
	# the viewer (its Open Project button, or `make electron`); later runs
	# refresh it in place. Cheap + instant — and it picks the newest run, so
	# a failing scratch_ run (what you usually want to inspect) works too.
	@test -n "$(TEST)" || { echo "ERROR: set TEST, e.g. make e2e-view TEST=kenneth-quass-death" >&2; exit 1; }
	cd eval/harness && uv run python -m e2e.view --test $(TEST)

.PHONY: e2e-project
e2e-project: ## Seed an editable Cowork project from a fixture's STARTING state to debug /research live: make e2e-project TEST=kenneth-quass-death
	# Copies the fixture's starting-research.json + starting-tree.gedcomx.json
	# into eval/e2e-project/<slug>/ as research.json + tree.gedcomx.json — a
	# fresh, editable project you open in Claude Cowork to run /research
	# step-by-step (init-project auto-skipped) while watching it live in the
	# Research Viewer. For DEBUGGING the process, NOT scoring: a live run does
	# not block the tree-read tools the headless `make e2e-run` blocks, so the
	# agent can read the answer off the live tree. Re-seed (wiping work) with FORCE=1.
	@test -n "$(TEST)" || { echo "ERROR: set TEST, e.g. make e2e-project TEST=kenneth-quass-death" >&2; exit 1; }
	cd eval/harness && uv run python -m e2e.project --test $(TEST) $(if $(FORCE),--force,)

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

.PHONY: judge-report
judge-report: ## Non-discrimination scan of the UNIT judge over committed run logs: make judge-report | SKILL=<name>. Reads committed JSON only — no API calls, no cost.
	# A rubric dimension whose score never varies grades nothing, whatever it is
	# nominally measuring. Pairs with /audit-rubric, which checks one skill at a
	# time by LLM judgment; this is the mechanical corpus-wide half.
	cd eval/harness && uv run python -m judge_report $(if $(SKILL),--skill $(SKILL),) $(if $(SINCE),--since $(SINCE),)

.PHONY: eval-health
eval-health: ## Weekly: unit tests below the 95% pass bar, and consistently-partial tests, from committed run logs: make eval-health [SKILL=<name>] [WINDOW=20]. No API calls.
	cd eval/harness && uv run python -m eval_health_report $(if $(SKILL),--skill $(SKILL),) $(if $(WINDOW),--window $(WINDOW),)

.PHONY: judge-regrade
judge-regrade: ## Regrade committed unit run logs against the current judge prompt AND render code (satisfies rule 2b, both halves): make judge-regrade | SKILL=<name> | DRY=1 | SCRATCH=<dir> [SCENARIO="a b"] [SLOT=readme]
	# Issue #2479 PR 1. Rule 2b blocks on a judge-prompt-only PR; this target
	# is the cheap satisfaction path (~$30 of judge-only spend for every suite's
	# latest log, ~$1 a suite on the Sonnet 4.6 judge, measured 2026-11-16).
	# DRY=1 renders + hashes every eligible prompt with NO model call — used by
	# `make harness-test` to prove the renderer reads from disk on every call.
	# A log that is already skill-side stale (rule 2) is REFUSED, not regraded.
	# SCRATCH=<dir> regrades COPIES of the latest logs into <dir> and never writes
	# a committed one; it waives both refusals, so a judge-input change that
	# stales the snapshot (a scenario brief, #2478) can be A/B'd. One fresh dir
	# per pass, given as an absolute path (the recipe runs from eval/harness).
	# SCENARIO and SLOT=readme require SCRATCH.
	cd eval/harness && uv run python -m judge_regrade $(if $(SKILL),--skill $(SKILL),) $(if $(DRY),--dry-run,) $(if $(SCRATCH),--runlogs-root "$(SCRATCH)",) $(foreach s,$(SCENARIO),--scenario $(s)) $(if $(SLOT),--slot $(SLOT),)

.PHONY: e2e-calibrate
e2e-calibrate: ## Run judge calibration against committed run annotations (maintainer step; needs an API key)
	cd eval/harness && uv run python -m e2e.calibrate_judge

.PHONY: e2e-corpus
e2e-corpus: ## Three axes + violation detail over recent committed e2e runs: make e2e-corpus | TEST=<slug> | SINCE=all|N|YYYY-MM-DD | RECOMPUTE=1 | CALIBRATE=1
	# Pure analysis over committed run JSONs — no live run, no API.
	#
	# Defaults to the last 14 days and prints the window it used: the repo
	# moves fast enough that older runs often describe behaviour already
	# fixed, so a whole-corpus average silently mixes eras. SINCE=all opts
	# back in for a retroactive integrity scan (issues #913, #1145).
	#
	# Also counts violations per arm and per fixture, and refuses to print a
	# percentage whose denominator would be doing the work (issue #1176).
	#
	# The cross-run aggregate the per-invocation roll-up can't give (run_e2e runs
	# one fixture at a time). Reads every log through e2e.result.axes_from_runlog,
	# so pre-#972 runs whose verdict was overwritten by a guardrail bypass show
	# their real genealogical verdict. Runs with unknown compliance are reported
	# as `not_checked` and never counted as clean.
	#
	# RECOMPUTE=1 also re-derives violations from tool_calls + committed sidecars
	# (the stored field is a floor; pre-detector runs record none) and prints a
	# spend line (recorded / estimated / unrecoverable, never blended). CALIBRATE=1
	# reports the estimate's measured accuracy over runs carrying both, less the
	# multi-query runs, whose tokens cover their last query only, or on a step-mode run the
	# sum of its turns (#1484, #3128).
	cd eval/harness && uv run python -m e2e.corpus_report $(if $(TEST),--test $(TEST),) $(if $(SINCE),--since $(SINCE),) $(if $(RECOMPUTE),--recompute,) $(if $(CALIBRATE),--calibrate-cost,)

.PHONY: e2e-panel
e2e-panel: ## Standing e2e panel — each fixture's last run and its run count in the window: make e2e-panel | TEST=<slug> | SINCE=all|N|YYYY-MM-DD
	# Pure analysis over committed run JSONs — no live run, no API.
	#
	# The scoreboard for the standing panel that /file-e2e-panel files. Per
	# fixture: its last run and how many days ago, plus its count over SINCE,
	# which defaults to 28 days rather than the usual 14 because the panel's
	# unit of comparison is the month. No other reader prints runs per fixture
	# per window — e2e-corpus's concentration block counts violations, not runs
	# — which is why the panel's own acceptance check needs this one.
	#
	# Deliberately not anchored to a calendar week: the panel is filed whenever
	# the lead runs the skill, so "did it run this ISO week" would answer a
	# question the cadence does not ask.
	#
	# Every fixture at zero is a legitimate report (nobody ran the panel in a
	# while) and exits 0; only an unknown TEST= slug exits 1.
	cd eval/harness && uv run python -m e2e.panel_report $(if $(TEST),--test $(TEST),) $(if $(SINCE),--since $(SINCE),)

.PHONY: eval-inventory
eval-inventory: ## Six corpus counts (unit tests/suites, e2e fixtures/runs/costed, specs), each by its predicate: make eval-inventory
	# Pure analysis over committed files — no live run, no API. Reproduces the
	# counts that drift in docs/architecture.md §9.1/§9.3, each defined by a
	# printed predicate rather than a hand count (issue #1484 c).
	cd eval/harness && uv run python -m e2e.inventory

.PHONY: e2e-provided-docs-coverage
e2e-provided-docs-coverage: ## External-repo capture-coverage gap report (issue #2083): which fixtures skip non-FS primary items but ship no bundled capture
	# Pure analysis over committed .final-research.json sidecars — no live run,
	# no API.  Re-derives the skip table from the issue and lists every fixture
	# where the provided-documents/ mechanism could close the gap but hasn't.
	#
	# Exit code:  0 = no gap fixtures (all external-skip fixtures have captures)
	#             1 = at least one fixture has external skips and zero captures
	#
	# A capture must be a real page saved from the real site by a human in a
	# credentialed browser — never synthesized (issue #2083 "The failure mode
	# this task is exposed to").  This report flags the gap; closing it is
	# manual capture-authoring work.
	cd eval/harness && uv run python -m e2e.provided_docs_coverage

.PHONY: e2e-agent-tools
e2e-agent-tools: ## Declared-but-never-called tools per plugin agent over committed e2e runs (issue #1085): make e2e-agent-tools | TEST=<slug> | SINCE=all|N|YYYY-MM-DD
	# Pure analysis over committed run JSONs — no live run, no API.
	#
	# For each plugin agent that declares tool X and appears in a run, did it
	# ever actually call X? Unions two per-agent sources already in the runlog —
	# `subagents[].turns[].blocks` (empty? check `subagent_capture_status`)
	# and (since #1027) `tool_calls[].agent_type` —
	# and diffs the union against each agent's `tools:` frontmatter, bare-named.
	# `gps-mentor`'s never-called tools are the candidates for #1084's live
	# binding probe. Windowed to 14 days like every reader; SINCE=all for the
	# whole corpus. A report, not a gate (see its own "Limits" footer).
	cd eval/harness && uv run python -m e2e.agent_tool_usage_report $(if $(TEST),--test $(TEST),) $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-rule-adherence
e2e-rule-adherence: ## Per-instruction adherence over committed e2e runs (issue #2483): make e2e-rule-adherence | RULE=<id> | TEST=<slug> | SINCE=all|N|YYYY-MM-DD
	# Pure analysis over committed run JSONs — no live run, no API.
	#
	# For each registered rule (an instruction in a shipped agent body), how
	# many episodes obeyed it? Reports counts with denominators, never a rate.
	# Seeded with two gps-mentor rules (project_context open, no research.json
	# Read). Windowed to 14 days like every reader; SINCE=all for the whole
	# corpus. A report, not a gate.
	cd eval/harness && uv run python -m e2e.rule_adherence_report $(if $(RULE),--rule $(RULE),) $(if $(TEST),--test $(TEST),) $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-writer-attribution
e2e-writer-attribution: ## Which subagent wrote a project document, and whether an ownership row says it may (issue #2575): make e2e-writer-attribution | TEST=<slug> | SINCE=all|N|YYYY-MM-DD
	# Pure analysis over committed run JSONs -- no live run, no API.
	#
	# The observed half of the actual-writer-is-listed direction. The BLOCKING
	# half is static and lives in the vitest packaging suite
	# (ownership-manifest.test.ts, "names every plugin holder of a writer tool");
	# this one reads what the corpus records a subagent actually calling, which is
	# what found the original instance and is the only half that can catch an
	# agent body calling a tool its `tools:` never declared. (A skill's own calls
	# carry no agent_type; an undeclared skill call is test_tool_allowlist's job.)
	#
	# Three classes: listed, UNLISTED (a manifest gap), and UNBOUND DELEGATION --
	# an agent_type that is neither a shipped skill nor a shipped agent, can never
	# be listed in any row, and is therefore its own finding rather than a
	# manifest gap or a waiver. `general-purpose` is the #939 stand-in; any other
	# name there was renamed, retired, or never shipped.
	#
	# Defaults to the WHOLE corpus, unlike every other e2e reader: a manifest gap
	# is not a freshness question, and a window reads a strict subset of the same
	# pairs as "fewer gaps". SINCE=14 for the house window.
	cd eval/harness && uv run python -m e2e.writer_attribution_report $(if $(TEST),--test $(TEST),) $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-guardrail-shadow
e2e-guardrail-shadow: ## Replay the §7 shadow window + the §8/§7.5 post-hoc + §11 unnamed-delegate shadow families over committed runs, stored and recomputed: make e2e-guardrail-shadow | TEST=<slug> | WINDOWS=10,40 | SINCE=all|N|YYYY-MM-DD | REPLAY=1 | FEEDBACK_DIR=~/feedback PLATFORMS=<dir>=web,<dir>=darwin
	# Also pure analysis, no API. Windowed to 14 days like every other reader;
	# FEEDBACK_DIR= is the exception -- it scans hosted feedback bundles outside
	# the repo, is NOT windowed, and ignores TEST/WINDOWS/SINCE/REPLAY (#1558).
	# SINCE=all for a maximum-sample replay.
	# NOT a calibration tool: §7 is shadow-only permanently (its success gate
	# cannot see completion on either the Skill or the typed-spawn route — see
	# guardrail-enforcement-spec.md §7 and `make e2e-skill-episodes`), so
	# WINDOWS= compares are for reading the
	# signal, not for choosing a value to ship.
	# REPLAY=1 additionally RECOMPUTES the shadow families instead of only reading
	# what runs stored: the six §7/§7.5 post-hoc families from each run's committed
	# final-research / final-tree sidecars, and the §11 unnamed-delegate check (issue #980) from tool_calls,
	# which is the only half that reflects a later detector change such as the
	# namespaced-agent_type tolerance. The §11 count always prints its attribution
	# denominator — how many runs carry any caller attribution to fire on at all.
	# READ THE REPLAY BEFORE CONCLUDING A CHECK NEVER FIRES. The stored counts
	# above only cover runs made after each check shipped -- the first three
	# post-hoc checks landed in August against a corpus that was 84% July, so their
	# zeros measured the corpus's age, not the behaviour, and replaying turned two
	# of those three into real counts. Every check added since starts from the same
	# place. Counts, never rates: this is behaviour presence over the corpus, not a
	# per-run compliance score.
	cd eval/harness && uv run python -m e2e.guardrail_shadow_report $(if $(FEEDBACK_DIR),--feedback-dir $(FEEDBACK_DIR),) $(if $(PLATFORMS),--platforms $(PLATFORMS),) $(if $(TEST),--test $(TEST),) $(if $(WINDOWS),--windows $(WINDOWS),) $(if $(SINCE),--since $(SINCE),) $(if $(REPLAY),--replay,)

.PHONY: e2e-skill-episodes
e2e-skill-episodes: ## Per-skill episode fingerprint over committed runs (issue #1463): make e2e-skill-episodes | TEST=<slug> | ALL_SKILLS=1 | SINCE=all|N|YYYY-MM-DD
	# Pure analysis, no API. Answers whether a skill's LAUNCH can be told from
	# its COMPLETION in the ledger — i.e. whether §7's success gate is fixable.
	# It cannot: the highest-recall in-episode tool is the protected write
	# itself. SINCE=all for the maximum-sample replay; absolute counts are a
	# point-in-time record, the shape is what reproduces.
	cd eval/harness && uv run python -m e2e.skill_episode_report $(if $(TEST),--test $(TEST),) $(if $(ALL_SKILLS),--all-skills,) $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-nudges
e2e-nudges: ## How /research hands back at a step boundary, over committed e2e runs (issues #1104, #2328): make e2e-nudges | TEST=<slug> | SINCE=all|N|YYYY-MM-DD
	# Pure analysis, no API: reads committed run JSONs. Reports each
	# continue-nudge with the seam it sits on and its hand-back class --
	# step / silent / completion_claim, per classify_hand_back.
	#
	# Reads runs made before step mode phase 2, when every yield before
	# project.status == completed was vetoed with one continue text (handoff
	# U17), so every class is a stall. A step-mode run records no nudge
	# counter and is left out, and the report says how many. `step`
	# is the hand-back line issue #2292 retired (PR #2870, 2026-09-27): runs
	# since then should read 0, and earlier runs carry it from init-project
	# and question-selection (PR #2649).
	# `narration` replaced transcripts in #1238; committed .transcript.md files
	# were removed in PR #2204 (zombie re-lands from stale-base merges).
	# The transcript fallback code path is retained for local copies only.
	cd eval/harness && uv run python -m e2e.nudge_report \
	  $(if $(TEST),--test $(TEST),) \
	  $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-routing-agreement
e2e-routing-agreement: ## How often project_context's nextStep names the unit run next, over committed e2e runs (issue #3523): make e2e-routing-agreement | TEST=<slug> | SINCE=all|N|YYYY-MM-DD
	# Pure analysis, no API: reads committed run JSONs. A decision is a
	# project_context call carrying a nextStep, paired with the next spawn,
	# Skill call or extraction_append before the next project_context. Router
	# and subagent decisions print separately, then the same per run git_sha.
	# It reads response_summary, which is stripped from runs older than 14
	# days, so SINCE=all mostly adds unreadable calls; the report counts them.
	cd eval/harness && uv run python -m e2e.routing_agreement_report \
	  $(if $(TEST),--test $(TEST),) \
	  $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-advisories
e2e-advisories: ## Do the 4 advisory return-fields fire, and does the agent act? Over committed e2e runs (issue #3199): make e2e-advisories | TEST=<slug> | SINCE=all|N|YYYY-MM-DD
	# Pure analysis, no API: reads committed run JSONs. For each advisory
	# (unloggedSearches, nilSearchNeedsLog, sources-without-assertions,
	# log-without-persistence) prints fired / acted / ignored /
	# condition-never-held / not-observable, split by agent_type, with run and
	# call denominators. Turns no advisory into a refusal -- it only measures;
	# whether a note becomes a deny is the lead's call, made on these numbers.
	cd eval/harness && uv run python -m e2e.advisory_report \
	  $(if $(TEST),--test $(TEST),) \
	  $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-transcribe-failures
e2e-transcribe-failures: ## How often image_transcribe fails to REACH OpenRouter, over committed e2e runs (issue #1594): make e2e-transcribe-failures | TEST=<slug> | SINCE=all|N|YYYY-MM-DD
	# Pure analysis, no API: reads committed run JSONs. Replaces the shell snippet
	# in issue #1594, which counted stripped calls in its denominator and could
	# never match them in its numerator — so re-running it made a 9.7% rate print
	# as 7.6% and read as the problem receding. Every rate here carries the
	# denominator it was taken over, the stripped tally is a first-class line, and
	# the by-author split states in words whether the corpus can actually separate
	# a bad machine from a bad service (today it cannot). Same 14-day horizon as
	# e2e-wiki-failures and for the same reason: it reads response_summary.
	cd eval/harness && uv run python -m e2e.image_transcribe_report \
	  $(if $(TEST),--test $(TEST),) \
	  $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-transcription-join
e2e-transcription-join: ## Join image_transcribe to extraction_append assertions over committed e2e runs (issue #2561): make e2e-transcription-join | TEST=<slug> | SINCE=all|N|YYYY-MM-DD
	# Pure analysis, no API: reads committed run JSONs. Walks tool_calls[] to join
	# each image_transcribe call to the extraction_append assertions that follow it,
	# producing the denominator for extraction-accuracy audits. Same 14-day horizon
	# as e2e-transcribe-failures: it reads response_summary.
	cd eval/harness && uv run python -m e2e.transcription_join_report \
	  $(if $(TEST),--test $(TEST),) \
	  $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-wiki-failures
e2e-wiki-failures: ## Why wiki/pop-stats calls fail, over committed e2e runs (issue #1552): make e2e-wiki-failures | TEST=<slug> | SINCE=all|N|YYYY-MM-DD
	# Pure analysis, no API: reads committed run JSONs. Splits every wiki_search/
	# wiki_read/wiki_place_page/place_population call into a fixed taxonomy and
	# reports it by cause, by day, and by the run log's committing author, so the
	# blended failure headline separates into service reach, corpus data
	# gaps, and client-side. The 14-day default IS the useful horizon: it reads
	# response_summary, which the e2e capture strip drops past 14 days, so older
	# runs report only as a stripped-and-unclassifiable count. SINCE=all shows
	# that count; it does not recover more causes.
	cd eval/harness && uv run python -m e2e.wiki_failure_report \
	  $(if $(TEST),--test $(TEST),) \
	  $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-detector-diff
e2e-detector-diff: ## Old-vs-new replay of a detector correction over committed e2e runs (issue #1569): make e2e-detector-diff DETECTOR=lane-check|proof-conclusion-arm|person-evidence-arm|direct-spawn-credit | TEST=<slug> | SINCE=all|N|YYYY-MM-DD
	# Pure analysis, no API. Reusable across detector corrections: runs a locally-
	# defined pre-fix replica and the real, current implementation over every
	# applicable committed run, and reports every run where the two disagree.
	cd eval/harness && uv run python -m e2e.detector_before_after_report --detector $(DETECTOR) $(if $(TEST),--test $(TEST),) $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-narration-figures
e2e-narration-figures: ## Derive the plan's narration figures (R7): make e2e-narration-figures
	# Pure analysis over committed run JSONs — no live run, no API. Derives the
	# three load-bearing narration figures in docs/plan/research-as-a-job-later.md
	# so they cannot drift unnoticed as the corpus grows, which is how PR #2870's
	# corpus figures drifted. Exits 2 on a zero-paragraph scan rather than
	# reporting a cheerful 0%.
	cd eval/harness && uv run python -m e2e.narration_figures_report ../runlogs/e2e

.PHONY: e2e-latency
e2e-latency: ## Phase-0 latency breakdown of committed e2e runs: make e2e-latency (all) | TEST=<slug> | MD=1 for a Markdown table | BY_SKILL=1 for a per-skill phase breakdown | BY_STEP=1 for per-step wait+spend | SINCE=all|N|YYYY-MM-DD
	# Pure analysis over committed run JSONs — no live run, no API. Answers
	# "how much of wall-clock is model generation vs tool execution?" (the
	# Phase 0 gate). See docs/plan/research-latency-reduction-plan.md.
	# BY_SKILL needs a run committed after 2026-07-26 (timeline tool-name tagging);
	# older runs report "no skill-phase data" rather than crashing.
	# BY_STEP reads usage.per_turn, which only a step-mode run has; every other
	# run reports "no per-step data" rather than a table of zeroes.
	cd eval/harness && uv run python -m e2e.latency_report $(if $(TEST),--test $(TEST),--all) $(if $(MD),--markdown,) $(if $(BY_SKILL),--by-skill,) $(if $(BY_STEP),--by-step,) $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-cache-window
e2e-cache-window: ## Corpus cost of a 5-minute prompt-cache TTL over committed e2e runs: make e2e-cache-window | TEST=<slug> | MD=1 for a Markdown table | SINCE=all|N|YYYY-MM-DD
	# Pure analysis over committed run JSONs — no live run, no API. Production
	# writes 5-minute cache entries (API key, no ENABLE_PROMPT_CACHING_1H; the
	# gateway can offer nothing longer), but this corpus ran on the operator's
	# subscription under the 1-hour TTL, so its > 300 s same-thread gaps were
	# hits that a 5-minute TTL would turn into WRITES: each such model call is
	# re-priced and the delta is reported per run and over the corpus. Per-call
	# cache figures are not in the run log, so the run's cache-read total is
	# distributed over its calls two stated ways (see the module docstring).
	cd eval/harness && uv run python -m e2e.cache_window $(if $(TEST),--test $(TEST),) $(if $(MD),--markdown,) $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-report
e2e-report: ## Readable .txt per e2e run, into eval/runlogs/e2e/<slug>/reports/: make e2e-report [TEST=<slug>] [FORCE=1]
	# Every run already writes its own; this backfills the newest five runs per
	# fixture (older reports are deleted; run logs are all kept). Pure
	# formatting, no API. The judge's verdict, recall and findings stay HIDDEN
	# until the run's .ann.json exists (spec §7.4 — runs are graded blind); a
	# hidden report is re-rendered here once its run is graded. Gitignored.
	cd eval/harness && uv run python -m e2e.run_report $(if $(TEST),--test $(TEST),) $(if $(FORCE),--force,)

.PHONY: e2e-compare
e2e-compare: ## Two runs of one e2e fixture side by side, saved as comparison/NN_comparison.txt: make e2e-compare TEST=<slug> | BEFORE=<run.json> AFTER=<run.json>
	# Default: the fixture's two newest runs. Printed, and saved as the next
	# numbered file in eval/runlogs/e2e/<slug>/comparison/ (newest five kept,
	# gitignored). Verdict/recall only when BOTH runs are graded (spec §7.4).
	cd eval/harness && uv run python -m e2e.run_compare $(if $(and $(BEFORE),$(AFTER)),--before $(abspath $(BEFORE)) --after $(abspath $(AFTER)),--test $(TEST))

.PHONY: e2e-agent-spend
e2e-agent-spend: ## What each subagent costs, from subagents[].usage (#2582): make e2e-agent-spend | TEST=<slug>
	# Pure analysis, no API: reads committed run JSONs' subagents[].usage.
	# Per agent: what it spends, the models it ran on, whether it is in
	# trouble, and its busiest moment (peak window) and compaction count --
	# which is what Wave 4 of docs/plan/cost-latency-10x.md needs to decide
	# which agent gets which model rung. A spawn from before a field existed
	# is counted as not measured for that column, never as zero. Cost is per
	# model (T1.11): each spawn at its recorded model's rate; a spawn with no
	# model recorded at the flat Sonnet table, labelled; a model with no rate
	# is listed as unpriced, never $0. Corpus basis (1-hour cache writes).
	#
	# Runs committed before #2582 carry no subagents[].usage. They are counted
	# as UNCOVERED, never as zero: a $0.00 row would read as "this agent is
	# free". A corpus with no priced spawn at all says so and prints no table.
	#
	# Guardrail violations are NOT joined in. `make e2e-corpus` tallies those by
	# rule, not by agent; some rule names merely coincide with an agent name.
	cd eval/harness && uv run python -m e2e.agent_spend_report $(if $(TEST),--test $(TEST),)

.PHONY: e2e-compaction
e2e-compaction: ## record_search subjectId supply by compaction segment, over committed e2e runs (issue #1155): make e2e-compaction | TEST=<slug> | SINCE=all|N|YYYY-MM-DD
	# Pure analysis, no API: reads committed run JSONs' usage.timeline +
	# tool_calls. A run is segmentable only from a run committed after
	# 2026-07-26 (#895, timeline tool-name tagging) -- older runs are excluded
	# and the count is reported, not silently dropped. Segments 0-2 are
	# "early", 3+ is "late" (issue #1155's split). The bare command's 14-day
	# SINCE default is too narrow for this report's own question: both windows
	# issue #1155 asks to compare are already past it as of writing --
	# SINCE=2026-07-27 (the ranking fold) and SINCE=2026-08-04 (the
	# rankingSkipped note) are the two invocations that answer it.
	cd eval/harness && uv run python -m e2e.compaction_report \
	  $(if $(TEST),--test $(TEST),) \
	  $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-ranked-reads
e2e-ranked-reads: ## Were the main thread's record reads inside the ranker's visible top 3, over committed e2e runs (issue #1156): make e2e-ranked-reads | TEST=<slug> | SINCE=all|N|YYYY-MM-DD
	# Pure analysis, no API: joins each main-thread record_read against the
	# ranked block of the search that supplied it. Only the VISIBLE top 3 is
	# measurable -- judge.py truncates ranked.matches past three entries and
	# the full list is never committed, so a read at rank 7 reads the same as
	# an unranked one. Subagent reads are reported separately: they never saw
	# the ranked block. Prints counts, not a rate (architecture.md 9.4 gap 3).
	# The bare command's 14-day SINCE default is too narrow for this report's
	# own question -- roughly half the ranked calls sit outside it. Pass
	# SINCE=2026-08-04 (the day the capture fix landed; nothing before it
	# carries a ranked block at all) to answer the issue.
	cd eval/harness && uv run python -m e2e.ranked_read_report \
	  $(if $(TEST),--test $(TEST),) \
	  $(if $(SINCE),--since $(SINCE),)

.PHONY: e2e-branch-only
e2e-branch-only: ## Graded e2e runs that exist on another ref but not HEAD (issue #1444): make e2e-branch-only
	# On-demand crawl, not embedded in any reader (measured 2026-08-25: 23
	# stale-branch hits against 0 in-flight runs that day -- a reader-embedded
	# version would add that noise to every invocation; see the module
	# docstring for why that count is a dated snapshot, not a standing
	# property). The module itself makes no network call; this recipe fetches
	# first (--prune, so a deleted remote branch doesn't linger as a stale
	# local ref either) so a branch nobody has locally yet isn't invisible to
	# it -- an in-flight graded run was once missed by the crawl only because
	# it had never been fetched here. Does not distinguish in-flight work
	# from abandoned; triage by hand.
	git fetch --prune origin
	cd eval/harness && uv run python -m scripts.branch_only_runlogs

.PHONY: provenance-report
provenance-report: ## Identifiers a skill persisted that no input supplied: make provenance-report [SKILL=<name>]
	# Offline, no API calls. Seven skill bodies carry a don't-fabricate rule in
	# prose and nothing checked any of them; this is the mechanical half.
	# Triage the hits before acting — a derived value and a punctuation-carrying
	# ARK both land here. See issue #1667.
	cd eval/harness && uv run python -m provenance_report $(if $(SKILL),--skill $(SKILL),)

.PHONY: conflict-verdicts
conflict-verdicts: ## Run logs whose own tests reach opposite verdicts on one conflict: make conflict-verdicts [SKILL=<name>]
	# Offline, no API calls. Two tests writing one conflict cannot both be right:
	# the evidence on file is identical in each. Which verdict is correct is a
	# genealogist's call, so this reports and never gates. Issue #1972 V7.
	#
	# Reads the EFFECTIVE post-run state (changed_fields, else the scenario's
	# starting value). A changed_fields-only scan reports zero on a corpus that
	# does contradict itself — that gap is the finding, and is why this exists.
	cd eval/harness && uv run python -m conflict_verdict_report $(if $(SKILL),--skill $(SKILL),)

.PHONY: skill-latency
skill-latency: ## Per-skill output-token profile from unit runlogs: make skill-latency (all) | SKILL=<name> [VS_PREV=1] | BEFORE=a.json AFTER=b.json [SINCE=all|N|YYYY-MM-DD]
	# The cheap 2a feedback loop: a SKILL.md edit's effect on generated output
	# tokens, read from the unit re-run the edit already forces — no e2e run.
	# Diff leads with "concision" (both-active tests); tests going to 0 output
	# are activation/abort changes, not concision, and are excluded.
	cd eval/harness && uv run python -m skill_latency_report \
		$(if $(and $(BEFORE),$(AFTER)),--before $(BEFORE) --after $(AFTER),) \
		$(if $(SKILL),--skill $(SKILL) $(if $(VS_PREV),--vs-prev,),) \
		$(if $(or $(SKILL),$(and $(BEFORE),$(AFTER))),,--all $(if $(MD),--markdown,)) \
		$(if $(SINCE),--since $(SINCE),)

.PHONY: unit-report
unit-report: ## Readable .txt per unit run log, into eval/runlogs/unit/<skill>/reports/: make unit-report [SKILL=<name>] [FORCE=1]
	# Every harness run already writes its own report; this backfills older logs.
	# Pure formatting, no API. Per test: result, turns, cost by model (the SDK's
	# own per-model figure), judge cost, agent / judge / wall-clock time, and each
	# thread's busiest moment. Removes reports whose run log was pruned (same
	# keep-newest-5 retention). Skips logs that already have a report; FORCE=1
	# rewrites them (needed after a log is rehashed).
	# The reports/ folders are gitignored — regenerate, don't commit.
	cd eval/harness && uv run python -m unit_run_report $(if $(SKILL),--skill $(SKILL),) $(if $(FORCE),--force,)

.PHONY: unit-pg-parity
unit-pg-parity: ## U15: each skill's newest --store pg unit run vs its newest file-store run — flips, store faults: make unit-pg-parity [SKILL=<name>]
	# Pure formatting, no API. Exit 1 when a live tool response reads as a store
	# fault (Postgres, S3, the prelude, a ref the Postgres store refused).
	cd eval/harness && uv run python -m unit_pg_parity $(if $(SKILL),--skill $(SKILL),)

.PHONY: unit-compare
unit-compare: ## Compare a skill's newest unit run with the one before it, printed: make unit-compare SKILL=<name> | BEFORE=a.json AFTER=b.json
	# Pure formatting, no API. Per test in BOTH runs: result, cost, change %,
	# turns, seconds, busiest moment; plus which files the runs depended on
	# changed between them. Totals cover only tests present in both runs.
	cd eval/harness && uv run python -m unit_run_compare $(if $(and $(BEFORE),$(AFTER)),--before $(abspath $(BEFORE)) --after $(abspath $(AFTER)),--skill $(SKILL))

.PHONY: e2e-scratch
e2e-scratch: $(ENGINE_BUILD) ## Set up a throwaway dir (outside the repo) to run /research by hand against a fixture: make e2e-scratch TEST=kenneth-quass-death
	# Seeds the fixture's starting state + plugin skills into a sibling dir
	# of the repo (reusing the harness's build_workspace, so it matches a
	# real run byte-for-byte). Prints the /research command to paste in an
	# interactive `claude` session — the way to debug WHY the agent stops.
	# Builds the engine first: the scratch .mcp.json forks the COMPILED server,
	# so without it /research loads with no genealogy tools and degrades to
	# guessing ("validate_research_schema isn't available") instead of failing.
	@test -n "$(TEST)" || { echo "ERROR: set TEST, e.g. make e2e-scratch TEST=kenneth-quass-death" >&2; exit 1; }
	cd eval/harness && uv run python -m e2e.scratch --test $(TEST) --launch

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
	# Wraps scripts/setup-feedback-case.sh (contract: docs/specs/feedback-case-spec.md
	# §3). Unzips the bundle, git-inits it, writes .feedback-repo-root back to this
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
plugin: ## Build the Cowork plugin .zip
	node scripts/package-plugin.mjs

.PHONY: plugin-connector
plugin-connector: ## Build the one-install connector plugin (its .mcp.json names the tool server) into releases/plugin-marketplace/ and releases/genealogy-plugin-connector.zip: make plugin-connector VERSION=x.y.z MARKETPLACE=<name> SERVER_URL=https://<host>/mcp
	node scripts/package-plugin.mjs --connector --version '$(VERSION)' --marketplace '$(MARKETPLACE)' --server-url '$(SERVER_URL)'

.PHONY: cowork-install
cowork-install: mcpb plugin ## Build BOTH artifacts and print the install click-path (Windows: eval\CoworkInstall.bat)
	# One target because installing only one of the two is the most common way
	# to spend an hour debugging a `/research` that is really just stale. The
	# click-path is printed rather than automated: both installs are Claude
	# Desktop UI actions with no CLI.
	@printf '\n=== Built. Now install BOTH, then fully quit and reopen Claude Desktop ===\n\n'
	@printf '1. MCP server (.mcpb):  Claude Desktop -> Settings (Cmd+, or Ctrl+,) ->\n'
	@printf '   Desktop app -> Extensions: Manage -> Advanced settings ->\n'
	@printf '   Install extension -> pick this file:\n'
	@printf '     %s\n' '$(CURDIR)/releases/genealogy-mcp.mcpb'
	@printf '   -> Install, then Install again. Old copy installed? The window\n'
	@printf '   offers only Uninstall: click it, confirm, then Install. That clears\n'
	@printf '   a key saved under Configure (a key in ~/.familysearch-mcp/config.json\n'
	@printf '   stays); paste it again there.\n\n'
	@printf '2. Plugin (.zip):  Claude Desktop -> Customize -> Plugins -> Yours ->\n'
	@printf '   REMOVE any existing Genealogy Research plugin (... -> Remove),\n'
	@printf '   then + Add -> Upload plugin -> pick this file:\n'
	@printf '     %s\n' '$(CURDIR)/releases/genealogy-plugin.zip'
	@printf '   -> Upload\n\n'
	@printf '3. Fully QUIT Claude Desktop (Cmd+Q on a Mac, Ctrl+Q on Linux), then\n'
	@printf '   reopen it.\n\n'
	@ls -l releases/genealogy-mcp.mcpb releases/genealogy-plugin.zip 2>/dev/null || true

# The prototype's three Elastic Beanstalk source bundles (U12, docs/plan/familysearch-handoff.md),
# every dependency vendored: releases/eb-{web,worker,tools}.zip + releases/eb-bundles.json. The
# builder stages outside the repo and needs node >= 22 with the engine's npm, the pnpm workspace
# installed (which takes Node 22.22.2+ on 22, 24.15+ on 24, or 26+), and the network (PyPI, npm,
# the RDS truststore). pip is the version the AL2023 Python 3.12 platform ships; pyyaml is
# apps/server/uv.lock's (test_eb_bundles checks it).
# ARGS passes through to the builder only (make eb-bundles ARGS="--arch x86_64 --rds-ca FILE"); the
# verifier always dry-runs both arches, so a single-arch build fails it.
EB_PIP    := 26.2.1
EB_PYYAML := 6.0.3
EB_PLATFORM ?= linux/amd64
EB_ZIPS   := releases/eb-web.zip releases/eb-worker.zip releases/eb-tools.zip

.PHONY: eb-bundles
eb-bundles: ## Build the three Beanstalk bundles (web, worker, tools) into releases/: make eb-bundles [ARGS="--arch x86_64"]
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
