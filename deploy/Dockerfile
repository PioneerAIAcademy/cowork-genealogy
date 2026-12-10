# Multi-stage build for the hosted genealogy workbench (alpha).
#
# ONE always-on container: the FastAPI control plane serves BOTH the
# REST + WebSocket API AND the built static web client (apps/web/dist) from
# the same origin. The Fly deploy plan (deleted from main; see docs/old-server.md) has the design.
#
# Stage 1 builds the web client (pnpm workspace -> apps/web/dist).
# Stage 2 installs the Python server deps with uv.
# Final stage runs uvicorn and serves the web dist via a StaticFiles mount.
#
# NOTE: the E2B sandbox template image is a SEPARATE artifact
# (apps/server/sandbox/build-image.sh). This container does NOT run the agent;
# it spawns sandboxes on E2B (outbound). So neither the genealogy MCP build nor
# the plugin/skills are baked into this image.

# ── Stage 1: build the web client ────────────────────────────────
FROM node:22-bookworm-slim AS web
RUN corepack enable
WORKDIR /repo

# The web client is a pnpm workspace member that depends on
# packages/schema and packages/viewer-ui. Copy the workspace manifests
# first for a cached install, then the sources those three need.
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json .npmrc ./
# The root package.json declares a `preinstall` hook, so its script has to be
# here before the install or every build dies MODULE_NOT_FOUND — the same shape
# as the packages/schema note below. This one IS load-bearing, unlike the member
# manifests; `make deploy-preflight` is what catches it, since no CI job builds
# this image.
COPY scripts/drop-npm-managed-trees.mjs scripts/
# packages/schema goes in WHOLE and BEFORE the install, unlike its siblings: its
# postinstall generates the gitignored src/enums.generated.ts, so with only the
# manifest here the install dies MODULE_NOT_FOUND on scripts/gen-enums.mjs — and
# `pnpm --filter web build` below is not turbo, so nothing else would generate
# it. Costs the install layer's cache on a schema edit; nothing else invalidates
# it. `make deploy` replays this stage (scripts/check-deploy-stage1.mjs).
COPY packages/schema packages/schema
COPY packages/viewer-ui/package.json packages/viewer-ui/
COPY apps/web/package.json apps/web/
# apps/electron is a workspace member but the web build does not need it; a
# frozen install still resolves it from the lockfile without building it.
COPY apps/electron/package.json apps/electron/
# eval/app is a workspace member, so it is listed here alongside the others.
# MEASURED, so nobody re-derives it: this COPY is NOT load-bearing (unlike the
# preinstall script above, which is). pnpm 9.15.9's
# frozen install tolerates a member whose manifest is absent from the context —
# with or without `--filter` — so stage 1 installs with this line removed, and
# with the apps/electron line above removed too. It is here for consistency, and
# because that tolerance is an implementation detail a version bump could
# tighten. Nothing in CI builds this image (js-tests.yml header), so
# `make deploy-preflight` is the only check either way.
COPY eval/app/package.json eval/app/
COPY apps/mcp-viewer/package.json apps/mcp-viewer/
RUN pnpm install --frozen-lockfile --filter web...

COPY packages/viewer-ui packages/viewer-ui
COPY apps/web apps/web
COPY tsconfig.base.json turbo.json ./
RUN pnpm --filter web build   # -> apps/web/dist

# ── Stage 2: Python deps via uv ──────────────────────────────────
FROM python:3.12-slim-bookworm AS pydeps
COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv
WORKDIR /app/server
ENV UV_PROJECT_ENVIRONMENT=/app/server/.venv
# Cache the dependency layer on the lockfile, then sync without dev deps.
COPY apps/server/pyproject.toml apps/server/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

# ── Final image ──────────────────────────────────────────────────
FROM python:3.12-slim-bookworm AS runtime
WORKDIR /app/server
ENV PATH="/app/server/.venv/bin:${PATH}" \
    PYTHONUNBUFFERED=1

# Python venv from stage 2.
COPY --from=pydeps /app/server/.venv /app/server/.venv
# Server source.
COPY apps/server/app /app/server/app
# Built web client, served by the control plane (StaticFiles mount in main.py).
COPY --from=web /repo/apps/web/dist /app/server/web-dist
# Bundled FamilySearch OAuth client id. config.py reads it from
# REPO_ROOT/packages/engine/mcp-server/config/familysearch.json, and REPO_ROOT
# resolves to "/" in this image (the server lives at /app/server/app, so
# config.py's parents[3] is "/"). The file must therefore land at this absolute
# path. Without it familysearch_configured is False → the FS login route 501s
# AND https disables dev-login, i.e. NO login works. (The rest of the engine is
# NOT baked into this control-plane image — only this one config file is.)
COPY packages/engine/mcp-server/config/familysearch.json /packages/engine/mcp-server/config/familysearch.json
# The main thread's model, which create_project records on each new project.
COPY packages/engine/old-stack-runtime/main-thread.json /packages/engine/old-stack-runtime/main-thread.json

# Build identity, stamped into feedback bundles so triage can date a case and
# tie it to an exact checkout. `make deploy` fills these from git; they default
# to "dev" so a plain `docker build` still works.
ARG GIT_SHA=dev
ARG BUILD_DATE=dev
ENV GIT_SHA=${GIT_SHA} \
    BUILD_DATE=${BUILD_DATE}

# Where the StaticFiles mount looks for the built client.
ENV WEB_DIST_DIR=/app/server/web-dist
# get_settings() mkdirs its work dir under DATA_DIR. With the DB on Neon
# (DATABASE_URL secret) and feedback + viewer-mirror already off-disk, nothing
# persistent lives here, so there is NO Fly volume — DATA_DIR just needs to be a
# writable path in the ephemeral container fs.
ENV DATA_DIR=/data

EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
