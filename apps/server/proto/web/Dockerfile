# Prototype web tier (apps/server/proto/web). Build context is the REPO ROOT (as for the
# tools image) so the image carries enqueue.py (the SQS client app.py imports), grants.py
# (the grant custody, U3), pg_credentials.py (U29: the DSN from
# the environment or SAS), migrate.py and sql/ (U9: the start reads the ledger against these
# files and runs no DDL; `python migrate.py` from /app is the one applier), the engine's
# bundled FamilySearch client config, which web/auth.py reads for sign-in -- that file is
# the client id's sole source (CLAUDE.md, auth). No SPA is baked in: WEB_DIST_DIR is unset,
# so web/spa.py serves none. Nothing from apps/server/app is copied: web/auth.py and
# web/spa.py are vendored ports, not imports.

FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1
ENV PIP_NO_CACHE_DIR=1

WORKDIR /app

# uv.lock's proto-web closure (`make proto-requirements`) in hash mode: the versions the
# suite tested, and a wheel whose hash is not the lock's fails the build.
COPY apps/server/proto/web/requirements.txt ./requirements.txt
RUN pip install --require-hashes -r requirements.txt

COPY apps/server/proto/enqueue.py ./
COPY apps/server/proto/grants.py ./
COPY apps/server/proto/turn_message.py ./
COPY apps/server/proto/migrate.py ./
COPY apps/server/proto/pg_credentials.py ./
COPY apps/server/proto/sql ./sql
COPY apps/server/proto/web ./web
COPY packages/engine/mcp-server/config/familysearch.json ./config/familysearch.json

EXPOSE 8085

# Lets `docker compose up --wait` hold until the tier answers; stdlib only, no curl.
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=5 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8085/api/health', timeout=2)"

CMD ["uvicorn", "web.app:app", "--host", "0.0.0.0", "--port", "8085"]
