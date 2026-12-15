"""Offline shape checks on the compose stack under apps/server/proto/.

These pin the decisions the topology exists to make, so a well-meaning edit cannot
quietly undo one:

- after every sql/*.sql has run, the schema holds the accounts and the connector's
  sign-in, and nothing else;
- the tool server runs read-only with /tmp its only tmpfs, publishes on loopback only,
  waits on postgres and the migration, and reads a closed set of GENEALOGY_ variables;
- U9: the `migrate` one-shot is the only schema applier;
- U13: the base web tier, and no other service in any compose file, sets DEV_LOGIN=true.

No Docker needed: the compose files parse as YAML, and the SQL is read as text with its
comments stripped first, so a comment that *mentions* a table is not an offence.
"""

from __future__ import annotations

import ast
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[3]
PROTO = Path(__file__).resolve().parents[1] / "proto"
REPO = Path(__file__).resolve().parents[3]
COMPOSE = PROTO / "docker-compose.yml"
FS_SIGNIN_OVERLAY = PROTO / "docker-compose.fs-signin.yml"
SQL_DIR = PROTO / "sql"
MAKEFILE = Path(__file__).resolve().parents[3] / "Makefile"

# What the schema holds once every sql/*.sql has run: the accounts and the connector's
# sign-in. The server keeps no research state, so a new table here is a decision.
FINAL_TABLES = frozenset({
    "users",
    "familysearch_tokens",
    "signin_states",
    "connector_tokens",
    "authorization_codes",
})

_CREATE_TABLE = re.compile(r"^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?\"?(\w+)\"?", re.IGNORECASE)
_DROP_TABLE = re.compile(r"^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(.+?)(?:\s+(?:CASCADE|RESTRICT))?$", re.IGNORECASE)


def _load(path: Path) -> dict:
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def _service(compose: dict, name: str) -> dict:
    return compose["services"][name]


def _env(service: dict) -> dict[str, str]:
    """Compose accepts `environment` as a mapping or a list of KEY=VALUE strings."""
    raw = service.get("environment") or {}
    if isinstance(raw, dict):
        return {str(k): str(v) for k, v in raw.items()}
    out: dict[str, str] = {}
    for item in raw:
        key, _, value = str(item).partition("=")
        out[key] = value
    return out


def _volumes(service: dict) -> list[str]:
    """Normalise short ("src:dst[:mode]") and long ({source, target}) volume syntax."""
    out: list[str] = []
    for entry in service.get("volumes") or []:
        if isinstance(entry, str):
            out.append(entry)
        else:
            out.append(f"{entry.get('source')}:{entry.get('target')}")
    return out


def _ports(service: dict) -> list[str]:
    """Normalise short ("host:container") and long ({published, target}) port syntax to
    the short string, so a loopback check can read the host side."""
    out: list[str] = []
    for entry in service.get("ports") or []:
        if isinstance(entry, (str, int)):
            out.append(str(entry))
        else:
            out.append(f"{entry.get('host_ip', '')}:{entry.get('published')}:{entry.get('target')}".lstrip(":"))
    return out


def _recipe(target: str) -> list[str]:
    """The recipe of a root-Makefile target as make sees it: the tab-indented lines after
    its rule line, up to the next non-indented line, with backslash-continued lines joined
    into one logical line (so a reflowed `--wait` list is still one line)."""
    lines = MAKEFILE.read_text(encoding="utf-8").splitlines()
    rule = re.compile(rf"^{re.escape(target)}\s*:")
    for i, line in enumerate(lines):
        if rule.match(line):
            body: list[str] = []
            for follow in lines[i + 1:]:
                if follow.startswith("\t"):
                    if body and body[-1].endswith("\\"):
                        body[-1] = body[-1][:-1] + " " + follow.strip()
                    else:
                        body.append(follow)
                elif follow.strip() == "" or follow.startswith("#"):
                    continue
                else:
                    break
            return body
    raise AssertionError(f"Makefile has no target {target!r}")


def _strip_line_comments(text: str, markers: tuple[str, ...]) -> str:
    pattern = re.compile("(" + "|".join(re.escape(m) for m in markers) + r").*$")
    return "\n".join(pattern.sub("", line) for line in text.splitlines())


def _final_tables(sql_dir: Path = SQL_DIR) -> set[str]:
    """The tables left once every file has run in migrate.py's order: each CREATE TABLE
    adds its table and each DROP TABLE takes away every table it lists."""
    names: set[str] = set()
    for sql in sorted(sql_dir.glob("*.sql")):
        for stmt in _statements(sql):
            if created := _CREATE_TABLE.match(stmt):
                names.add(created.group(1).lower())
            elif dropped := _DROP_TABLE.match(stmt):
                names -= {n.strip().strip('"').lower() for n in dropped.group(1).split(",")}
    return names


def _statements(path: Path) -> list[str]:
    """Comment-stripped, whitespace-normalised statements, so a statement reflowed across
    lines is still the same statement and a comment that says NOT NULL is not one."""
    body = _strip_line_comments(path.read_text(encoding="utf-8"), ("--",))
    return [re.sub(r"\s+", " ", s).strip() for s in body.split(";") if s.strip()]


# ── tool server (D16) ───────────────────────────────────────────────────────────


def test_tools_runs_read_only_with_no_project_root():
    tools = _service(_load(COMPOSE), "tools")
    assert tools.get("read_only") is True, "the server keeps no research state; nothing writes to the rootfs"
    tmpfs = [str(t).split(":", 1)[0] for t in (tools.get("tmpfs") or [])]
    assert "/projects" not in tmpfs, "no file root: a tool writes no project"
    assert "/tmp" in tmpfs, "/tmp stays writable on the read-only rootfs"


def test_tools_is_published_on_loopback_only():
    ports = _ports(_service(_load(COMPOSE), "tools"))
    assert ports, "the host smoke (make engine-smoke-http BASE=...) reaches the server from the host"
    assert all(p.startswith("127.0.0.1:") for p in ports), "no auth beyond header -> principal: publish on loopback only"


def test_tools_depends_on_postgres_and_the_migration_only():
    depends = _depends_on(_service(_load(COMPOSE), "tools"))
    assert set(depends) == {"postgres", "migrate"}, f"the connector door needs Postgres and nothing else: {depends}"
    assert depends["postgres"] == {"condition": "service_healthy"}


def test_tools_reads_a_closed_set_of_genealogy_variables():
    compose = _load(COMPOSE)
    tools = {k: v for k, v in _env(_service(compose, "tools")).items() if k.startswith("GENEALOGY_")}
    assert set(tools) == {
        # The connector door's tables.
        "GENEALOGY_PG_DSN",
        # The process-wide settings (self-hosted beta E4, issues #3979 and #4048). Passed
        # through from the shell and EMPTY by default, which readLimitsEnv reads
        # as off -- so compose behaves as it always has unless an operator sets
        # one. They are listed here rather than exempted from the set: the set stays
        # closed, so a store or project variable coming back fails here.
        "GENEALOGY_FS_CALLS_PER_MINUTE",
        "GENEALOGY_SHARED_COLLECTIONS_CACHE",
    }, "the door's DSN and the two E4 settings: no store, bucket or project variable"


def test_compose_opts_the_web_tier_into_dev_login_and_nothing_else():
    """U13: dev-login is opt-in (web/auth.py dev_login_enabled). Compose's web tier opts in
    with a literal, so no host variable at `up` time switches it; no other service or
    overlay sets it."""
    files = sorted(PROTO.glob("docker-compose*.yml"))
    assert COMPOSE in files and FS_SIGNIN_OVERLAY in files
    assert _env(_service(_load(COMPOSE), "web")).get("DEV_LOGIN") == "true"
    for path in files:
        for name, service in (_load(path).get("services") or {}).items():
            if (path, name) != (COMPOSE, "web"):
                assert "DEV_LOGIN" not in _env(service or {}), f"{path.name}: {name} sets DEV_LOGIN"


# ── compose interpolation ───────────────────────────────────────────────────────


# A compose interpolation: `${VAR:-default}` / `${VAR-default}` -> (VAR, default); a literal
# -> (None, literal).
_INTERPOLATION = re.compile(r"^\$\{(\w+):?-([^}]*)\}$")


def _compose_default(value: str) -> tuple[str | None, str]:
    match = _INTERPOLATION.match(value.strip())
    return (match.group(1), match.group(2)) if match else (None, value.strip())


def test_tools_carries_the_connector_door_settings():
    """E1's two settings reach the tools tier, passed through from the shell.

    Deliberately NOT in test_tools_reads_a_closed_set_of_genealogy_variables's closed set: that
    set is built from the GENEALOGY_-prefixed keys only, so these two can never
    appear on its left-hand side and adding them to the expected literal would
    make the equality FAIL. (#3979's two limits ARE prefixed, which is why that
    precedent does not carry.) Nothing else asserts they are present, so without
    this test their absence would be invisible.
    """
    compose = _load(COMPOSE)
    tools = _env(_service(compose, "tools"))
    # Empty by default: every tier falls back to grants.py's development key,
    # so an unset value has to work on all of them or none.
    assert tools["FS_TOKEN_ENC_KEY"] == "${FS_TOKEN_ENC_KEY:-}"
    assert tools["OAUTH_ISSUER"] == "${OAUTH_ISSUER:-}"


def test_the_tiers_share_one_fs_token_encryption_key():
    """web and tools must read the SAME variable: a tier on a different key reads the
    other's tokens as undecryptable, which looks exactly like an expired session with
    nothing naming the cause."""
    compose = _load(COMPOSE)
    for service in ("web", "tools"):
        env = _env(_service(compose, service))
        assert env.get("FS_TOKEN_ENC_KEY") == "${FS_TOKEN_ENC_KEY:-}", service


def test_tools_carries_the_per_user_config_the_engine_reads():
    """The shared service is where the per-user config has to be: the two headers it
    reads carry no config. The engine's PER_USER_ENV names the keys http.js reads from its
    environment, and a key there that compose does not pass makes that tool fail on the
    prototype only, so the service's environment is held to the engine's list rather than
    spelled out a second time. Passed through, never a literal."""
    engine = re.search(r"export const PER_USER_ENV = \[([^\]]*)\]",
                       (ROOT / "packages/engine/mcp-server/src/hosted-config-env.ts").read_text(encoding="utf-8"))
    assert engine, "hosted-config-env.ts no longer exports PER_USER_ENV as a literal list"
    names = re.findall(r'"(\w+)"', engine.group(1))
    assert names, "PER_USER_ENV names no keys"
    env = _env(_service(_load(COMPOSE), "tools"))
    for name in names:
        assert name in env, f"the tools service does not pass {name}"
        var, default = _compose_default(env[name])
        assert var == name and default == "", f"{name} must pass the caller's value through, empty when unset"


def test_compose_default_reads_the_interpolation_or_the_literal():
    assert _compose_default("${READ_TIMEOUT_S:-1800}") == ("READ_TIMEOUT_S", "1800")
    assert _compose_default("${READ_TIMEOUT_S-1800}") == ("READ_TIMEOUT_S", "1800")
    assert _compose_default("1800") == (None, "1800")
    assert _compose_default("${READ_TIMEOUT_S}") == (None, "${READ_TIMEOUT_S}"), "no default: not a pinned ceiling"


# ── schema ──────────────────────────────────────────────────────────────────────


def test_the_schema_ends_with_the_accounts_and_the_sign_in_only():
    final = _final_tables()
    assert final == FINAL_TABLES, (
        f"after sql/*.sql the schema holds {sorted(final - FINAL_TABLES)} it should not, "
        f"and lacks {sorted(FINAL_TABLES - final)}"
    )


def test_the_final_table_reader_follows_creates_and_drops(tmp_path):
    (tmp_path / "001_a.sql").write_text(
        "-- CREATE TABLE commented_out (id text);\n"
        "CREATE TABLE IF NOT EXISTS kept (id text);\n"
        "CREATE TABLE \"gone\" (id text);\n"
        "create table also_gone (id text);\n"
        "CREATE TABLE IF NOT EXISTS later_back (id text);\n",
        encoding="utf-8",
    )
    (tmp_path / "002_b.sql").write_text(
        "DROP TABLE IF EXISTS\n    gone,\n    also_gone, later_back CASCADE;\n"
        "CREATE INDEX IF NOT EXISTS kept_idx ON kept (id);\n",
        encoding="utf-8",
    )
    assert _final_tables(tmp_path) == {"kept"}
    (tmp_path / "003_c.sql").write_text("CREATE TABLE IF NOT EXISTS later_back (id text);\n", encoding="utf-8")
    assert _final_tables(tmp_path) == {"kept", "later_back"}, "a table created after its drop is back"


def test_008_is_idempotent_and_keys_the_grant_by_user():
    """An unledgered database re-runs every sql/*.sql once (migrate.py's baseline, U9), so
    008 must be a no-op the second time."""
    statements = _statements(SQL_DIR / "008_auth_owner.sql")
    assert statements, "008_auth_owner.sql has no statements"
    for stmt in statements:
        assert re.match(r"(CREATE TABLE IF NOT EXISTS|CREATE INDEX IF NOT EXISTS|ALTER TABLE \w+ ADD COLUMN IF NOT EXISTS) ",
                        stmt, re.I), f"not idempotent: {stmt}"
    [tokens] = [s for s in statements if re.search(r"CREATE TABLE IF NOT EXISTS familysearch_tokens\b", s, re.I)]
    assert re.search(r"\buser_id text PRIMARY KEY\b", tokens), "one grant row per patron"
    assert re.search(r"\bgranted_at timestamptz NOT NULL\b", tokens), "the sign-in time"


def test_016_is_idempotent_and_its_columns_are_nullable():
    """An unledgered database re-runs every sql/*.sql once (migrate.py's baseline, U9), so
    016 must be a no-op the second time. S1 adds nullable user columns without a backfill
    and makes FamilySearch ids unique while leaving dev-login users with NULL ids alone."""
    statements = _statements(SQL_DIR / "016_users_beta.sql")
    assert statements, "016_users_beta.sql has no statements"
    for stmt in statements:
        assert re.match(r"(CREATE TABLE IF NOT EXISTS|CREATE UNIQUE INDEX IF NOT EXISTS|CREATE INDEX IF NOT EXISTS|"
                        r"ALTER TABLE \w+ ADD COLUMN IF NOT EXISTS) ", stmt, re.I), f"not idempotent: {stmt}"
    assert "CREATE UNIQUE INDEX IF NOT EXISTS users_familysearch_id_key ON users (familysearch_id)" in statements
    for name in ("terms_accepted_at", "blocked_at", "openrouter_key_enc"):
        [column] = [s for s in statements if re.search(rf"ADD COLUMN IF NOT EXISTS {name}\b", s, re.I)]
        assert column.upper().startswith("ALTER TABLE USERS "), column
        assert "NOT NULL" not in column.upper(), f"users.{name} must be nullable: {column}"


def test_017_is_idempotent_and_keyed_by_hash():
    """An unledgered database re-runs every sql/*.sql once (migrate.py's baseline, U9), so
    017 must be a no-op the second time. S1 stores hashes of tokens, codes and sign-in
    state; tokens and codes belong to a user and expire by Postgres's clock."""
    statements = _statements(SQL_DIR / "017_connector_auth.sql")
    assert statements, "017_connector_auth.sql has no statements"
    for stmt in statements:
        assert re.match(r"(CREATE TABLE IF NOT EXISTS|CREATE UNIQUE INDEX IF NOT EXISTS|CREATE INDEX IF NOT EXISTS|"
                        r"ALTER TABLE \w+ ADD COLUMN IF NOT EXISTS) ", stmt, re.I), f"not idempotent: {stmt}"
    for name, key in (("connector_tokens", "token"), ("authorization_codes", "code"), ("signin_states", "state")):
        [table] = [s for s in statements if re.search(rf"CREATE TABLE IF NOT EXISTS {name}\b", s, re.I)]
        assert re.search(rf"\b{key}_sha256 text PRIMARY KEY\b", table), table
        if name != "signin_states":
            assert re.search(r"\buser_id text NOT NULL REFERENCES users\(id\) ON DELETE CASCADE\b", table), table
            assert re.search(r"\bscopes text\[\] NOT NULL\b", table), table
            assert re.search(r"\bexpires_at timestamptz NOT NULL\b", table), table
    assert "CREATE INDEX IF NOT EXISTS connector_tokens_user_idx ON connector_tokens (user_id)" in statements


def test_019_adds_an_idempotent_index_for_the_signin_state_cleanup():
    """#3992: each chat-off login deletes the expired signin_states rows by created_at, from an
    unauthenticated route, so that DELETE needs an index rather than a scan."""
    assert _statements(SQL_DIR / "019_signin_states_created_at.sql") == [
        "CREATE INDEX IF NOT EXISTS signin_states_created_at_idx ON signin_states (created_at)",
    ]


def test_021_is_idempotent():
    """021 drops the earlier beta's tables and columns. An unledgered database re-runs it
    (U9), so every statement is an IF EXISTS drop."""
    statements = _statements(SQL_DIR / "021_drop_earlier_beta.sql")
    assert statements, "021_drop_earlier_beta.sql has no statements"
    for stmt in statements:
        assert re.match(r"(DROP TABLE IF EXISTS \w+(, \w+)*"
                        r"|DROP FUNCTION IF EXISTS \w+\([\w, ]*\)"
                        r"|ALTER TABLE \w+ DROP COLUMN IF EXISTS \w+(, DROP COLUMN IF EXISTS \w+)*)$",
                        stmt), f"not idempotent: {stmt}"


def _depends_on(service: dict) -> dict[str, dict]:
    """Compose accepts `depends_on` as a list (each `service_started`) or a mapping."""
    raw = service.get("depends_on") or {}
    if isinstance(raw, list):
        return {str(name): {"condition": "service_started"} for name in raw}
    return {str(k): dict(v or {}) for k, v in raw.items()}


def test_migrate_is_the_only_schema_applier():
    """U9: the `migrate` one-shot is the stack's one schema applier and nothing that runs DDL
    at start remains. Postgres's initdb would be a second applier with no ledger, and a tier
    that started before the one-shot exited would report `schema: unmigrated` until it did.
    MIGRATE_PG_DSN is the owner's DSN: on any other service it is a DDL credential nothing
    there needs."""
    files = sorted(PROTO.glob("docker-compose*.yml"))
    assert COMPOSE in files and FS_SIGNIN_OVERLAY in files, files
    for path in files:
        for name, service in (_load(path).get("services") or {}).items():
            initdb = [v for v in _volumes(service) if ":/docker-entrypoint-initdb.d" in v]
            assert not initdb, f"{path.name}: {name} mounts {initdb}; migrate.py is the one applier"
            if name != "migrate" or path != COMPOSE:
                assert "MIGRATE_PG_DSN" not in _env(service), f"{path.name}: {name} carries MIGRATE_PG_DSN"
    compose = _load(COMPOSE)
    migrate, web = _service(compose, "migrate"), _service(compose, "web")
    assert migrate.get("restart") == "no", "a one-shot: a restart would re-run it on every exit"
    assert migrate.get("command") == ["python", "migrate.py"], migrate.get("command")
    assert migrate.get("build") == web.get("build") and migrate.get("build"), \
        "migrate builds the web image (migrate.py, sql/ and psycopg at WORKDIR /app)"
    assert "image" not in migrate and "image" not in web, \
        "an `image:` on migrate alone is pulled by an `up` naming tools; one shared by both fails the parallel build"
    assert _env(migrate).get("MIGRATE_PG_DSN", "").startswith("postgresql://"), _env(migrate)
    assert _depends_on(migrate).get("postgres", {}).get("condition") == "service_healthy"
    for name in ("web", "tools"):
        condition = _depends_on(_service(compose, name)).get("migrate", {}).get("condition")
        assert condition == "service_completed_successfully", f"{name} must wait for the migration, not {condition}"


# Each image that installs a uv group's export: tier -> (Dockerfile, committed export, uv group).
TIERS = {
    "web": (PROTO / "web" / "Dockerfile", PROTO / "web" / "requirements.txt", "proto-web"),
}
REQUIREMENTS = {tier: requirements for tier, (_, requirements, _) in TIERS.items()}
REGENERATE = (
    "run `make proto-requirements` and commit "
    "apps/server/proto/web/requirements.txt"
)


def _locked_version(package: str, group: str) -> str:
    """``package``'s version as uv.lock resolves it for ``group``, read from a fresh export."""
    reqs, _ = _requirements(_uv_export(group))
    assert package in reqs, f"{package} is not in uv.lock's {group} resolution"
    return reqs[package][0]


def _requirements(text: str) -> tuple[dict[str, tuple[str, str, frozenset[str]]], list[str]]:
    """A hash-mode requirements file by meaning: ``{name: (version, marker, hashes)}``
    plus any option lines. Continuations are joined and comments dropped, so uv's header
    and ``# via`` annotations, quoting and wrapping never count."""
    reqs: dict[str, tuple[str, str, frozenset[str]]] = {}
    options: list[str] = []
    for line in text.replace("\\\n", " ").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("-"):
            options.append(line)
            continue
        spec, *hashes = line.split("--hash=")
        m = re.fullmatch(r"([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?==(\S+)\s*(?:;\s*(.+?))?\s*", spec)
        assert m, f"not an exact pin: {spec!r}"
        name = re.sub(r"[-_.]+", "-", m.group(1)).lower()
        marker = " ".join((m.group(4) or "").replace('"', "'").split())
        assert name not in reqs, f"{name} is listed twice"
        reqs[name] = (m.group(3), marker, frozenset(h.strip() for h in hashes))
    return reqs, options


def _uv_export(group: str | None) -> str:
    """uv.lock's export for one dependency group, or for the default environment ([project]
    plus the default groups -- what `uv sync`, CI and every dev probe run on) when None."""
    uv = os.environ.get("UV") or shutil.which("uv")
    if not uv:
        pytest.fail("uv is not on PATH: the requirements drift check needs it, and a skip would hide drift")
    selector = [] if group is None else ["--only-group", group]
    proc = subprocess.run(
        [uv, "export", "--locked", *selector, "--no-emit-project",
         "--format", "requirements-txt", "--no-header"],
        cwd=PROTO.parent, capture_output=True, text=True, encoding="utf-8",
    )
    assert proc.returncode == 0, f"uv export --locked failed (is uv.lock current? run `uv lock`, then {REGENERATE}):\n{proc.stderr}"
    return proc.stdout


# `pip install` however it is spelled: `pip`, `pip3`, `pip3.12`, any case.
_PIP_INSTALL = re.compile(r"\bpip(?:3(?:\.\d+)?)?\s+install\b", re.IGNORECASE)


def _dockerfile_logical_lines(dockerfile: Path) -> list[str]:
    """Logical lines, comments dropped and continuations joined. An exec-form RUN
    (`RUN ["pip", "install", ...]`) is rewritten to its shell spelling so its words can be
    read; a heredoc's body stays as its own lines, which the pip scan below reads too."""
    text = dockerfile.read_text(encoding="utf-8")
    body = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))
    out = []
    for line in body.replace("\\\n", " ").splitlines():
        line = " ".join(line.split())
        if not line:
            continue
        m = re.match(r"(RUN)\s*(\[.*\])$", line, re.IGNORECASE)
        if m:
            try:
                line = "RUN " + " ".join(str(a) for a in json.loads(m.group(2)))
            except ValueError:
                pass
        out.append(line)
    return out


@pytest.mark.parametrize("tier", sorted(REQUIREMENTS))
def test_proto_images_install_their_requirements_in_hash_mode(tier):
    """Each image installs the committed export of its uv group, every pip install in the
    file in hash mode, so the image runs uv.lock's closure (the versions the suite tested)
    and a wheel that does not match the lock's hash fails the build. Every line is scanned,
    not only RUN lines, so an install inside a heredoc counts; exec form is read as words."""
    dockerfile, requirements, _ = TIERS[tier]
    name = dockerfile.relative_to(PROTO.parent)
    lines = _dockerfile_logical_lines(dockerfile)
    source = requirements.relative_to(REPO).as_posix()
    copies = [line.split()[1:] for line in lines if re.match(r"(COPY|ADD)\b", line, re.IGNORECASE)]
    copies = [[w for w in words if not w.startswith("--")] for words in copies]
    dests = [words[-1] for words in copies if source in words[:-1]]
    assert len(dests) == 1, f"{name} must COPY {source} exactly once"
    [dest] = dests
    if dest.endswith("/"):
        dest += "requirements.txt"
    accepted = {dest, dest.removeprefix("./")}
    # Another COPY landing on the same path would replace the export before pip reads it:
    # one naming the path itself, or one into its directory carrying a file of that name.
    folder, _, base = dest.rpartition("/")
    onto = [
        words for words in copies if words and (
            words[-1] in accepted
            or (words[-1].rstrip("/") in {folder, folder.removeprefix("./"), "." if folder == "." else folder}
                and words[-1].endswith("/") and any(w.rsplit("/", 1)[-1] == base for w in words[:-1]))
        )
    ]
    assert len(onto) == 1, f"{name}: something else is copied onto {dest}: {onto}"
    pips = [line for line in lines if _PIP_INSTALL.search(line)]
    assert pips, f"{name} has no pip install"
    for pip in pips:
        # Every command on the line: a second pip chained after the first decides hash
        # mode on its own.
        for seg in re.split(r"\s*(?:&&|\|\||;|\|)\s*", pip):
            parts = _PIP_INSTALL.split(seg, 1)
            if len(parts) < 2:
                continue
            words = parts[1].split()
            assert "--require-hashes" in words, f"not in hash mode: {pip}"
            targets = [b for a, b in zip(words, words[1:]) if a in ("-r", "--requirement")]
            targets += [w.split("=", 1)[1] for w in words if w.startswith("--requirement=")]
            targets += [w[2:] for w in words if w.startswith("-r") and len(w) > 2 and not w.startswith("-r=")]
            assert targets and set(targets) <= accepted, f"pip must install only {source} (copied to {dest}): {pip}"


@pytest.mark.parametrize("tier", sorted(TIERS))
def test_make_proto_requirements_regenerates_every_tier(tier):
    """Every failure above says `make proto-requirements`; that remedy must export each
    tier's group to the file its image installs, or it stops fixing the failure."""
    _, requirements, group = TIERS[tier]
    out = requirements.relative_to(PROTO.parent).as_posix()
    exports = [line for line in _recipe("proto-requirements") if "uv export" in line]
    assert any(
        re.search(rf"--only-group {re.escape(group)}\b", line) and re.search(rf"-o {re.escape(out)}\b", line)
        for line in exports
    ), f"`make proto-requirements` does not export the {group} group to apps/server/{out}"


@pytest.mark.parametrize("tier", sorted(REQUIREMENTS))
def test_committed_requirements_are_the_uv_export(tier):
    """The committed file is `uv export` of the tier's group, compared by meaning: the same
    (name, version, marker) set and the same hashes. A Dependabot bump to uv.lock that moves
    a package in either closure fails here until the files are regenerated."""
    committed, options = _requirements(REQUIREMENTS[tier].read_text(encoding="utf-8"))
    fresh, _ = _requirements(_uv_export(TIERS[tier][2]))
    assert not options, f"{REQUIREMENTS[tier].relative_to(PROTO.parent)} carries options {options}; {REGENERATE}"
    stale = {n: (committed.get(n), fresh.get(n)) for n in committed.keys() | fresh.keys() if committed.get(n) != fresh.get(n)}
    assert not stale, (
        f"{REQUIREMENTS[tier].relative_to(PROTO.parent)} differs from uv.lock's {TIERS[tier][2]} group; {REGENERATE}. "
        f"(committed, uv.lock) per package: " + "; ".join(
            f"{n}: {(c or ('absent',))[:2]} vs {(f or ('absent',))[:2]}" + (" (hashes differ)" if c and f and c[:2] == f[:2] else "")
            for n, (c, f) in sorted(stale.items())
        )
    )
    for name, (_, _, hashes) in committed.items():
        assert hashes, f"{name} has no --hash; pip --require-hashes would refuse the file"


@pytest.mark.parametrize(
    ("tier", "package", "pinned"),
    [
        ("web", "itsdangerous", None),
        ("web", "cryptography", None),
        ("web", "httpx", None),
        ("web", "fastapi", None),
        ("web", "uvicorn", None),
        ("web", "psycopg-binary", None),
        # #3980: imported only with PG_POOL_MAX_SIZE set, so no other test would miss it.
        ("web", "psycopg-pool", None),
        # #3997: imported only with OAUTH_ISSUER set (web/connector_auth.py), so no other test would miss it.
        ("web", "mcp", None),
    ],
)
def test_requirements_carry_what_the_tiers_import_at_the_locked_version(tier, package, pinned):
    """The web tier imports these; the suite runs in a venv that has them all, so a
    missing one passes every other test and fails only when the tier starts."""
    reqs, _ = _requirements(REQUIREMENTS[tier].read_text(encoding="utf-8"))
    where = REQUIREMENTS[tier].relative_to(PROTO.parent)
    assert package in reqs, f"{where} does not carry {package}"
    version = reqs[package][0]
    assert version == _locked_version(package, TIERS[tier][2]), \
        f"{where} {package}=={version} vs uv.lock; {REGENERATE}"
    if pinned:
        assert version == pinned, f"{where} {package}=={version}, not the {pinned} pin"



def test_proto_test_runs_every_test_proto_file():
    """The shared guard: every tests/test_proto_*.py is in make proto-test's list, or it runs
    nowhere a prototype change is checked (the real-Postgres one skips there without a DSN;
    proto-grants-test and CI run it for real)."""
    body = "\n".join(_recipe("proto-test"))
    files = sorted(p.name for p in (PROTO.parent / "tests").glob("test_proto_*.py"))
    assert files and "test_proto_connector_auth_pg.py" in files
    missing = [name for name in files if not re.search(rf"\btests/{re.escape(name)}\b", body)]
    assert not missing, f"make proto-test does not run {missing}"


def test_no_recipe_mints_or_mounts_an_operator_token():
    """U3: nothing mints, refreshes or mounts an operator token: each request carries its
    own user's FamilySearch token."""
    text = MAKEFILE.read_text(encoding="utf-8")
    assert not re.search(r"^proto-token\s*:", text, re.M), "the operator-token recipe is gone"
    for target in ("proto-up",):
        assert not any(".fs-token" in line or "fs-token.ts" in line for line in _recipe(target)), target
    assert not (REPO / "packages" / "engine" / "mcp-server" / "dev" / "fs-token.ts").exists()


def _proto_imports(source: str, *, packaged: bool) -> set[str]:
    """The proto/<name>.py modules a source imports. ``packaged`` (the repo's layout):
    ``from proto import X``, ``from proto.X import ...`` and ``import proto.X``; otherwise
    (the web image's flat /app): ``import X`` and ``from X import ...``."""
    names: set[str] = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            for alias in node.names:
                parts = alias.name.split(".")
                if packaged and parts[0] == "proto" and len(parts) > 1:
                    names.add(parts[1])
                elif not packaged:
                    names.add(parts[0])
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            parts = node.module.split(".")
            if packaged and parts[0] == "proto":
                names.update(parts[1:2] or [a.name for a in node.names])
            elif not packaged:
                names.add(parts[0])
    return {n for n in names if (PROTO / f"{n}.py").is_file()}


def _instructions(dockerfile: Path) -> list[list[str]]:
    """A Dockerfile's instructions as word lists (continuation lines joined, comments dropped)."""
    text = dockerfile.read_text(encoding="utf-8").replace("\\\n", " ")
    lines = (line.split("#", 1)[0].split() for line in text.splitlines())
    return [words for words in lines if words]


def _copied(dockerfile: Path) -> set[str]:
    """The repo paths a Dockerfile COPYs (continuation lines joined, flags skipped)."""
    sources: set[str] = set()
    for parts in _instructions(dockerfile):
        if parts[0] == "COPY":
            args = [a for a in parts[1:] if not a.startswith("--")]
            sources.update(a.rstrip("/") for a in args[:-1])
    return sources


def test_the_web_image_carries_every_proto_module_it_imports():
    """The web image copies proto/ SELECTIVELY, so a module not shipped is simply not
    there -- and every test passes, because the suite has the whole tree on its path.
    Without grants.py the tier cannot encrypt a token, without migrate.py (U9) it cannot
    read the ledger it reports `schema` from, and without pg_credentials.py it has no DSN."""
    needed: set[str] = set()
    for source in sorted((PROTO / "web").glob("*.py")):
        needed |= _proto_imports(source.read_text(encoding="utf-8"), packaged=False)
    assert {"grants", "migrate", "pg_credentials"} <= needed, f"web: the guard no longer sees the imports ({needed})"
    shipped = _copied(PROTO / "web" / "Dockerfile")
    missing = sorted(n for n in needed if f"apps/server/proto/{n}.py" not in shipped)
    assert not missing, f"the web image imports proto/{missing} but never ships it"


@pytest.mark.parametrize("source, packaged, expected", [
    ("import grants", False, {"grants"}),
    ("def f():\n    import migrate\n", False, {"migrate"}),
    ("from grants import Ready", False, {"grants"}),
    ("import os, json", False, set()),
    ("from proto import grants, migrate", True, {"grants", "migrate"}),
    ("from proto.grants import Ready", True, {"grants"}),
    ("import proto.grants as g", True, {"grants"}),
    ("from proto.worker.options import x", True, set()),
    ("import grants", True, set()),
])
def test_the_image_import_reader_sees_each_shape(source, packaged, expected):
    assert _proto_imports(source, packaged=packaged) == expected


def test_the_copy_reader_joins_a_reflowed_copy(tmp_path):
    dockerfile = tmp_path / "Dockerfile"
    dockerfile.write_text("FROM x\nCOPY --chown=1:1 \\\n    apps/server/proto/grants.py \\\n    /opt/x/\n"
                          "# COPY apps/server/proto/migrate.py /opt/\n", encoding="utf-8")
    assert _copied(dockerfile) == {"apps/server/proto/grants.py"}
