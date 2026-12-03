"""Offline checks on the malachi stack (apps/server/proto/malachi/).

The compose and nginx rules live as functions that return violations, so every rule is run
against planted defects below as well as the real file: a rule that cannot fail reads as
coverage. Each defect is the real file with one change, and each legitimate variant must
stay clean. The shell halves run the real scripts against a local stub and a fake ``curl``,
so nothing here reaches the network. ``make malachi-rehearsal`` brings the stack up.
"""

from __future__ import annotations

import copy
import http.server
import io
import ipaddress
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
import yaml

from tests._bash import find_bash

SERVER = Path(__file__).resolve().parents[1]
ROOT = SERVER.parents[1]
MALACHI = SERVER / "proto" / "malachi"
COMPOSE = MALACHI / "compose.yml"
NGINX = MALACHI / "nginx.conf"
TEMPLATE = MALACHI / "env.template"
SCRIPT = MALACHI / "malachi.sh"
TAILSCALE = ROOT / "scripts" / "tailscale-services.sh"
ALERT_KEYS = ("ALERT_SMTP_URL", "ALERT_SMTP_USER", "ALERT_SMTP_PASSWORD", "ALERT_TO")

SERVICES = {"postgres", "minio", "minio-init", "migrate", "web", "tools", "edge"}
LONG_RUNNING = {"postgres", "minio", "web", "tools", "edge"}
SECRET_NAME = re.compile(r"PASSWORD|SECRET|_KEY$|TOKEN")
REQUIRED_VALUE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*):\?[^}]*\}")
DSN_PASSWORD = re.compile(r"://[^:/@\s]+:([^@\s]*)@")
INTERPOLATION_DEFAULT = re.compile(r"\$\{[A-Za-z_][A-Za-z0-9_]*:-([^}]*)\}")
PORT_SHORT = re.compile(r"^(?:(\[[^\]]+\]|[^:\[\]]*):)?(?:(\d+):)?(\d+)(?:/\w+)?$")

BASH = find_bash()
needs_bash = pytest.mark.skipif(BASH is None or os.name == "nt" or shutil.which("curl") is None,
                                reason="runs a POSIX shell script with curl")


# ── the compose rules ────────────────────────────────────────────────────────


def _env(service: dict) -> dict[str, str]:
    raw = service.get("environment") or {}
    if isinstance(raw, dict):
        return {k: "" if v is None else str(v).lower() if isinstance(v, bool) else str(v) for k, v in raw.items()}
    pairs = [str(item).split("=", 1) for item in raw]
    return {pair[0]: pair[1] if len(pair) > 1 else "" for pair in pairs}


def _publishes(service: dict) -> list[tuple[str | None, str | None, str]]:
    """Each entry of ``ports:`` as ``(host, published, target)``, with ``${X:-d}`` read as d."""
    out = []
    for entry in service.get("ports") or []:
        if isinstance(entry, dict):
            host = entry.get("host_ip")
            published = entry.get("published")
            published = INTERPOLATION_DEFAULT.sub(r"\1", str(published)) if published is not None else None
            out.append((host, published, str(entry.get("target"))))
            continue
        text = INTERPOLATION_DEFAULT.sub(r"\1", str(entry))
        match = PORT_SHORT.match(text)
        out.append((match.group(1), match.group(2), match.group(3)) if match else ("?", "?", text))
    return out


def publish_violations(doc: dict) -> list[str]:
    out = []
    for name, service in doc["services"].items():
        if service.get("network_mode") == "host":
            out.append(f"publish: {name} uses the host network")
        for host, published, target in _publishes(service):
            if name != "edge":
                out.append(f"publish: {name} publishes {host}:{published}:{target}")
            elif (host, published, target) != ("127.0.0.1", "8006", "8006"):
                out.append(f"publish: edge publishes {host}:{published}:{target}, not 127.0.0.1:8006:8006")
    if [p for p in _publishes(doc["services"].get("edge", {}))] == []:
        out.append("publish: edge publishes nothing")
    return out


def _required_as_name(text: str) -> str:
    """``${X:?message}`` as ``<X>``, so the colons inside it cannot split a value."""
    return REQUIRED_VALUE.sub(r"<\1>", text)


def _mounts(service: dict) -> list[str]:
    return [str(v.get("source", "")) if isinstance(v, dict) else _required_as_name(str(v)).split(":", 1)[0]
            for v in service.get("volumes") or []]


def docker_sock_violations(doc: dict) -> list[str]:
    out = []
    for name, service in doc["services"].items():
        for source in _mounts(service):
            if "docker.sock" in source:
                out.append(f"docker.sock: {name} mounts {source}")
        for key, value in _env(service).items():
            if "docker.sock" in value:
                out.append(f"docker.sock: {name} points {key} at it")
    return out


def _argv(service: dict) -> str:
    parts: list[str] = []
    for field in ("command", "entrypoint"):
        value = service.get(field) or []
        parts.extend(value if isinstance(value, list) else [value])
    return " ".join(str(p) for p in parts)


# A secret whose blank is its off state, so it cannot be a required ${VAR:?}. The shape rule
# pins where it may sit and what it may be; the web tier refuses seeding on with no key.
BLANK_WHEN_OFF = {"OPENROUTER_SEED_KEY"}


def password_violations(doc: dict) -> list[str]:
    out = []
    for name, service in doc["services"].items():
        for key, value in _env(service).items():
            if SECRET_NAME.search(key) and key not in BLANK_WHEN_OFF and not REQUIRED_VALUE.fullmatch(value):
                out.append(f"default password: {name} {key} is not a bare ${{VAR:?}}")
            match = DSN_PASSWORD.search(_required_as_name(value))
            if match and not re.fullmatch(r"<\w+>", match.group(1)):
                out.append(f"default password: {name} {key} carries a password in its DSN")
        argv = _argv(service)
        if re.search(r"\bmc\s+alias\s+set\b", argv) or DSN_PASSWORD.search(argv):
            out.append(f"default password: {name} has credentials in argv")
    return out


def dev_login_violations(doc: dict) -> list[str]:
    out = []
    for name, service in doc["services"].items():
        for key in _env(service):
            if key in ("DEV_LOGIN", "DEV_PATHS"):
                out.append(f"dev-login: {name} sets {key}")
        if "env_file" in service:
            out.append(f"dev-login: {name} has an env_file, which can set anything")
    return out


def chat_violations(doc: dict) -> list[str]:
    value = _env(doc["services"]["web"]).get("GENEALOGY_CHAT")
    return [] if value == "false" else [f"chat: web's GENEALOGY_CHAT is {value!r}, not false"]


def _is_public_address(text: Any) -> bool:
    try:
        return ipaddress.ip_address(str(text)).is_global
    except ValueError:
        return False


def shape_violations(doc: dict) -> list[str]:
    out = []
    services = doc["services"]
    if set(services) != SERVICES:
        out.append(f"services: {sorted(set(services) ^ SERVICES)}")
    web, tools = _env(services["web"]), _env(services["tools"])
    resolvers = services["tools"].get("dns") or []
    resolvers = [resolvers] if isinstance(resolvers, str) else resolvers
    if not resolvers or not all(_is_public_address(r) for r in resolvers):
        out.append("dns: tools needs public resolvers, or the public name gives the tailnet address and is refused")
    if web.get("WEB_DIST_DIR") != "":
        out.append("spa: web must set WEB_DIST_DIR to a literal blank")
    if "--no-access-log" not in _argv(services["web"]):
        out.append("logs: uvicorn's access log prints query strings")
    if web.get("OPENROUTER_LINKING_ENABLED") != "false":
        out.append("openrouter: web must set OPENROUTER_LINKING_ENABLED to a literal false")
    for name, env in (("web", web), ("tools", tools)):
        if env.get("UPLOADS_ENABLED") != "${UPLOADS_ENABLED:-false}":
            out.append(f"uploads: {name}'s UPLOADS_ENABLED comes from the env file and defaults to false")
    if tools.get("GENEALOGY_SHARED_COLLECTIONS_CACHE") != "true":
        out.append("collections: tools must share one catalog cache across patrons")
    for key in ("GENEALOGY_FS_CALLS_PER_MINUTE", "GENEALOGY_MAX_TRANSCRIPTIONS"):
        if tools.get(key) != f"${{{key}:-}}":
            out.append(f"limits: tools' {key} comes from the env file")
    if tools.get("WEB_PUBLIC_URL", "").split(":")[0] != "${PUBLIC_URL":
        out.append("links: tools' WEB_PUBLIC_URL must be PUBLIC_URL, so it cannot differ from the issuer")
    for key in ("FS_REDIRECT_URI", "GENEALOGY_SIGNIN_CALLS_PER_MINUTE"):
        if web.get(key) != f"${{{key}:-}}":
            out.append(f"sign-in: web's {key} comes from the env file")
    # The tool server's build id is the commit this clone deploys, told to its image.
    build_args = (services["tools"].get("build") or {}).get("args") or {}
    for key in ("GIT_SHA", "GIT_DIRTY"):
        if build_args.get(key) != f"${{{key}:-}}":
            out.append(f"build id: tools' build must take {key} from malachi.sh")
    # Seeding at first connect is the lead's switch, off unless the env file says true.
    for key in ("OPENROUTER_SEED_AT_CONNECT", "OPENROUTER_SEED_KEY"):
        if web.get(key) != f"${{{key}:-}}":
            out.append(f"seeding: web's {key} comes from the env file, blank by default")
        for name, service in services.items():
            if name != "web" and key in _env(service):
                out.append(f"seeding: only web holds {key}, not {name}")
    # Both tiers print the issuer, and a client compares the two; the web tier's is also
    # what registers Claude's sign-in routes at all (#3997).
    for name, env in (("tools", tools), ("web", web)):
        if env.get("OAUTH_ISSUER", "").split(":")[0] != "${PUBLIC_URL":
            out.append(f"issuer: {name}'s OAUTH_ISSUER must be PUBLIC_URL")
    if services["tools"].get("read_only") is not True or services["edge"].get("read_only") is not True:
        out.append("read_only: tools and edge run read-only")
    if not any("dml_role.py" in m for m in _mounts(services["migrate"])):
        out.append("migrate: dml_role.py is not in the image, so it needs the bind")
    if "dml_role.py" not in _argv(services["migrate"]):
        out.append("migrate: dml_role.py never runs")
    for name, service in services.items():
        if "container_name" in service:
            out.append(f"container_name: {name}")
        env = _env(service)
        if "QUEUE_URL" in env:
            out.append(f"queue: {name} sets QUEUE_URL")
        if "MIGRATE_PG_DSN" in env and name != "migrate":
            out.append(f"owner dsn: {name} holds it")
        for key in ("PG_DSN", "GENEALOGY_PG_DSN"):
            if key in env and "genealogy_dml:" not in env[key]:
                out.append(f"dml: {name} {key} is not the DML role")
        wanted = "unless-stopped" if name in LONG_RUNNING else "no"
        if service.get("restart") != wanted:
            out.append(f"restart: {name} is {service.get('restart')!r}, want {wanted}")
        logging = service.get("logging") or {}
        if logging.get("driver") != "json-file" or not (logging.get("options") or {}).get("max-size"):
            out.append(f"logging: {name} has no rotation")
    for name in ("postgres", "minio"):
        if not any(m.startswith("<DATA_DIR>/") for m in _mounts(services[name])):
            out.append(f"data: {name} is not under DATA_DIR")
    for name in ("postgres", "minio", "web", "tools"):
        if not services[name].get("mem_limit"):
            out.append(f"memory: {name} has no mem_limit")
    if "-h 127.0.0.1" not in " ".join(services["postgres"]["healthcheck"]["test"]):
        out.append("postgres: the health check must use TCP; the first-run init server answers the socket")
    wait = services["edge"].get("depends_on") or {}
    for name in ("web", "tools"):
        if (wait.get(name) or {}).get("condition") != "service_healthy":
            out.append(f"edge: must wait for {name} to be healthy")
        bucket = (services[name].get("depends_on") or {}).get("minio-init") or {}
        if bucket.get("condition") != "service_completed_successfully":
            out.append(f"{name}: must wait for minio-init to make the bucket")
    if "genealogy.edge-conf" not in (services["edge"].get("labels") or {}):
        out.append("edge: no label ties it to nginx.conf")
    return out


RULES: dict[str, Callable[[dict], list[str]]] = {
    "publish": publish_violations,
    "docker.sock": docker_sock_violations,
    "default password": password_violations,
    "dev-login": dev_login_violations,
    "chat": chat_violations,
    "shape": shape_violations,
}


def _load() -> dict:
    return yaml.safe_load(COMPOSE.read_text(encoding="utf-8"))


def _set_ports(*entries: Any, service: str = "edge") -> Callable[[dict], None]:
    def plant(doc: dict) -> None:
        doc["services"][service]["ports"] = list(entries)
    return plant


def _set_env(service: str, key: str, value: Any) -> Callable[[dict], None]:
    def plant(doc: dict) -> None:
        doc["services"][service].setdefault("environment", {})[key] = value
    return plant


def _add_volume(service: str, volume: Any) -> Callable[[dict], None]:
    def plant(doc: dict) -> None:
        doc["services"][service].setdefault("volumes", []).append(volume)
    return plant


def _env_as_list(service: str, *extra: str) -> Callable[[dict], None]:
    def plant(doc: dict) -> None:
        env = doc["services"][service]["environment"]
        doc["services"][service]["environment"] = [f"{k}={v}" for k, v in env.items()] + list(extra)
    return plant


def _drop_env(service: str, key: str) -> Callable[[dict], None]:
    def plant(doc: dict) -> None:
        del doc["services"][service]["environment"][key]
    return plant


def _all(*plants: Callable[[dict], None]) -> Callable[[dict], None]:
    def plant(doc: dict) -> None:
        for one in plants:
            one(doc)
    return plant


def _set(service: str, key: str, value: Any) -> Callable[[dict], None]:
    def plant(doc: dict) -> None:
        doc["services"][service][key] = value
    return plant


def _unset(service: str, key: str) -> Callable[[dict], None]:
    def plant(doc: dict) -> None:
        del doc["services"][service][key]
    return plant


DEFECTS: list[tuple[str, str, Callable[[dict], None]]] = [
    ("publish", "no host", _set_ports("8006:8006")),
    ("publish", "every interface", _set_ports("0.0.0.0:8006:8006")),
    ("publish", "long form, no host_ip", _set_ports({"target": 8006, "published": "8006"})),
    ("publish", "ipv6 loopback", _set_ports("[::1]:8006:8006")),
    ("publish", "wrong port", _set_ports("127.0.0.1:8007:8006")),
    ("publish", "default moved", _set_ports("127.0.0.1:${EDGE_PORT:-8007}:8006")),
    ("publish", "a port on web", _set_ports("127.0.0.1:8085:8085", service="web")),
    ("publish", "random host port", _set_ports("8006")),
    ("publish", "second publish on the edge", _set_ports("127.0.0.1:8006:8006", "127.0.0.1:9000:9000")),
    ("publish", "host network", _set("tools", "network_mode", "host")),
    ("publish", "edge publishes nothing", _unset("edge", "ports")),
    ("docker.sock", "short bind", _add_volume("web", "/var/run/docker.sock:/var/run/docker.sock")),
    ("docker.sock", "long form", _add_volume("tools", {"type": "bind", "source": "/run/docker.sock",
                                                       "target": "/s"})),
    ("docker.sock", "read-only", _add_volume("edge", "/var/run/docker.sock:/s:ro")),
    ("docker.sock", "DOCKER_HOST", _set_env("web", "DOCKER_HOST", "unix:///var/run/docker.sock")),
    ("default password", "literal", _set_env("postgres", "POSTGRES_PASSWORD", "proto")),
    ("default password", "default in interpolation", _set_env("postgres", "POSTGRES_PASSWORD",
                                                              "${POSTGRES_PASSWORD:-proto}")),
    ("default password", "empty default", _set_env("web", "SESSION_SECRET", "${SESSION_SECRET:-}")),
    ("default password", "unchecked", _set_env("web", "FS_TOKEN_ENC_KEY", "${FS_TOKEN_ENC_KEY}")),
    ("default password", "literal in a DSN", _set_env("web", "PG_DSN",
                                                      "postgresql://genealogy_dml:proto@postgres:5432/genealogy")),
    ("default password", "default in a DSN", _set_env("web", "PG_DSN",
                                                      "postgresql://genealogy_dml:${DML:-x}@postgres:5432/genealogy")),
    ("default password", "list form", _env_as_list("minio", "MINIO_ROOT_PASSWORD=protoproto")),
    ("default password", "mc alias in argv", _set("minio-init", "command",
                                                  ["mc alias set beta http://minio:9000 u protoproto"])),
    ("default password", "DSN in argv", _set("migrate", "command",
                                             ["psql", "postgresql://postgres:proto@postgres:5432/genealogy"])),
    ("dev-login", "map form", _set_env("web", "DEV_LOGIN", "true")),
    ("dev-login", "list form", _env_as_list("web", "DEV_LOGIN=true")),
    ("dev-login", "false still counts", _set_env("web", "DEV_LOGIN", "false")),
    ("dev-login", "on tools", _set_env("tools", "DEV_LOGIN", "true")),
    ("dev-login", "DEV_PATHS", _set_env("tools", "DEV_PATHS", "true")),
    ("dev-login", "env_file", _set("web", "env_file", ["./secrets.env"])),
    ("chat", "omitted", _drop_env("web", "GENEALOGY_CHAT")),
    ("chat", "on", _set_env("web", "GENEALOGY_CHAT", "true")),
    ("chat", "from the shell", _set_env("web", "GENEALOGY_CHAT", "${GENEALOGY_CHAT:-false}")),
    ("chat", "only on tools", _all(_drop_env("web", "GENEALOGY_CHAT"), _set_env("tools", "GENEALOGY_CHAT", "false"))),
    ("shape", "SPA left on", _drop_env("web", "WEB_DIST_DIR")),
    ("shape", "a queue", _set_env("web", "QUEUE_URL", "http://elasticmq:9324/000000000000/turns")),
    ("shape", "a container_name", _set("web", "container_name", "x")),
    ("shape", "access log on", _set("web", "command", ["uvicorn", "web.app:app", "--port", "8085"])),
    ("shape", "tools writable", _set("tools", "read_only", False)),
    ("shape", "edge writable", _unset("edge", "read_only")),
    ("shape", "dml_role.py not mounted", _unset("migrate", "volumes")),
    ("shape", "OpenRouter linking on", _set_env("web", "OPENROUTER_LINKING_ENABLED", "true")),
    ("shape", "OpenRouter linking left out", _drop_env("web", "OPENROUTER_LINKING_ENABLED")),
    ("shape", "OpenRouter linking from the env file", _set_env("web", "OPENROUTER_LINKING_ENABLED",
                                                               "${OPENROUTER_LINKING_ENABLED:-false}")),
    ("shape", "uploads on in web", _set_env("web", "UPLOADS_ENABLED", "true")),
    ("shape", "uploads on in tools", _set_env("tools", "UPLOADS_ENABLED", "true")),
    ("shape", "uploads default to on", _set_env("web", "UPLOADS_ENABLED", "${UPLOADS_ENABLED:-true}")),
    ("shape", "uploads off in tools alone", _drop_env("tools", "UPLOADS_ENABLED")),
    ("shape", "collections cache per token", _drop_env("tools", "GENEALOGY_SHARED_COLLECTIONS_CACHE")),
    ("shape", "a limit the env file cannot reach", _drop_env("tools", "GENEALOGY_MAX_TRANSCRIPTIONS")),
    ("shape", "links from a second setting", _set_env("tools", "WEB_PUBLIC_URL", "${WEB_PUBLIC_URL:-}")),
    ("shape", "no links", _drop_env("tools", "WEB_PUBLIC_URL")),
    ("shape", "no sign-in routes on web", _drop_env("web", "OAUTH_ISSUER")),
    ("shape", "web's issuer from a second setting", _set_env("web", "OAUTH_ISSUER", "${OAUTH_ISSUER:-}")),
    ("shape", "no issuer on tools", _drop_env("tools", "OAUTH_ISSUER")),
    ("shape", "tools' issuer from a second setting", _set_env("tools", "OAUTH_ISSUER", "${OAUTH_ISSUER:-}")),
    ("shape", "a redirect the env file cannot reach", _drop_env("web", "FS_REDIRECT_URI")),
    ("shape", "a sign-in budget the env file cannot reach", _drop_env("web", "GENEALOGY_SIGNIN_CALLS_PER_MINUTE")),
    ("shape", "a tool server that cannot say which commit it is", _set("tools", "build", {
        "context": "../../../..", "dockerfile": "apps/server/proto/tools/Dockerfile"})),
    ("shape", "a build id fixed in the file", _set("tools", "build", {
        "context": "../../../..", "dockerfile": "apps/server/proto/tools/Dockerfile",
        "args": {"GIT_SHA": "abc1234", "GIT_DIRTY": "${GIT_DIRTY:-}"}})),
    ("shape", "seeding the env file cannot turn on", _drop_env("web", "OPENROUTER_SEED_AT_CONNECT")),
    ("shape", "seeding on for everyone", _set_env("web", "OPENROUTER_SEED_AT_CONNECT", "true")),
    ("shape", "seeding with no key to give", _drop_env("web", "OPENROUTER_SEED_KEY")),
    ("shape", "the seed key on the tool server", _set_env("tools", "OPENROUTER_SEED_KEY", "${OPENROUTER_SEED_KEY:-}")),
    ("shape", "the seed key on the edge", _set_env("edge", "OPENROUTER_SEED_KEY", "${OPENROUTER_SEED_KEY:-}")),
    ("shape", "a seed key written into the file", _set_env("web", "OPENROUTER_SEED_KEY", "sk-or-v1-x")),
    ("shape", "a required seed key, which would refuse a stack that seeds nobody",
     _set_env("web", "OPENROUTER_SEED_KEY", "${OPENROUTER_SEED_KEY:?set in the env file}")),
    ("shape", "owner DSN on web", _set_env("web", "MIGRATE_PG_DSN", "x")),
    ("shape", "owner on tools", _set_env("tools", "GENEALOGY_PG_DSN",
                                         "postgresql://postgres:${POSTGRES_PASSWORD:?x}@postgres:5432/genealogy")),
    ("shape", "edge does not wait", _unset("edge", "depends_on")),
    ("shape", "tools does not wait for the bucket", _set("tools", "depends_on", {
        "postgres": {"condition": "service_healthy"},
        "migrate": {"condition": "service_completed_successfully"},
        "minio": {"condition": "service_healthy"},
    })),
    ("shape", "health check on the socket", _set("postgres", "healthcheck", {"test": ["CMD-SHELL", "pg_isready -U postgres"]})),
    ("shape", "no memory cap", _unset("tools", "mem_limit")),
    ("shape", "no rotation", _unset("minio", "logging")),
    ("shape", "one-shot restarts", _set("migrate", "restart", "unless-stopped")),
    ("shape", "tools on the host's resolver", _unset("tools", "dns")),
    ("shape", "no resolvers", _set("tools", "dns", [])),
    ("shape", "the tailnet's resolver", _set("tools", "dns", ["100.100.100.100"])),
    ("shape", "the host's stub resolver", _set("tools", "dns", ["127.0.0.53"])),
    ("shape", "a private resolver as a string", _set("tools", "dns", "192.168.1.1")),
    ("shape", "one public, one tailnet", _set("tools", "dns", ["1.1.1.1", "100.100.100.100"])),
    ("shape", "a resolver from the shell", _set("tools", "dns", ["${DNS:-}"])),
]

LEGITIMATE: list[tuple[str, str, Callable[[dict], None]]] = [
    ("publish", "long form on loopback", _set_ports({"target": 8006, "published": "8006", "host_ip": "127.0.0.1"})),
    ("publish", "long form, variable port", _set_ports({"target": 8006, "published": "${EDGE_PORT:-8006}",
                                                        "host_ip": "127.0.0.1"})),
    ("publish", "literal short form", _set_ports("127.0.0.1:8006:8006")),
    ("docker.sock", "a neighbour", _add_volume("web", "/var/run/dockerish:/x")),
    ("default password", "required value", _set_env("web", "ANOTHER_SECRET", "${ANOTHER_SECRET:?set it}")),
    ("default password", "required in a DSN", _set_env("web", "PG_DSN",
                                                       "postgresql://genealogy_dml:${DML_PASSWORD:?x}@postgres/g")),
    ("default password", "a harmless blank", _set_env("tools", "WIKI_API_URL", "${WIKI_API_URL:-}")),
    ("default password", "a plain setting", _set_env("web", "GENEALOGY_S3_BUCKET", "projects")),
    ("dev-login", "a key that merely contains DEV", _set_env("web", "DEVICE_NAME", "x")),
    ("chat", "list form", _all(_drop_env("web", "GENEALOGY_CHAT"), _env_as_list("web", "GENEALOGY_CHAT=false"))),
    ("chat", "unquoted", _set_env("web", "GENEALOGY_CHAT", False)),
    ("shape", "linking off, unquoted", _set_env("web", "OPENROUTER_LINKING_ENABLED", False)),
    ("shape", "list form", _env_as_list("web")),
    ("shape", "one resolver as a string", _set("tools", "dns", "9.9.9.9")),
    ("shape", "an IPv6 resolver", _set("tools", "dns", ["2606:4700:4700::1111"])),
]


def test_the_real_file_breaks_no_rule():
    doc = _load()
    assert [v for rule in RULES.values() for v in rule(doc)] == []


@pytest.mark.parametrize(("rule", "name", "plant"), DEFECTS, ids=[f"{r}-{n}" for r, n, _ in DEFECTS])
def test_compose_rule_fails_on_a_planted_defect(rule, name, plant):
    doc = copy.deepcopy(_load())
    plant(doc)
    assert RULES[rule](doc), f"{rule} passed {name}"


@pytest.mark.parametrize(("rule", "name", "plant"), LEGITIMATE, ids=[f"{r}-{n}" for r, n, _ in LEGITIMATE])
def test_compose_rule_passes_a_legitimate_variant(rule, name, plant):
    doc = copy.deepcopy(_load())
    plant(doc)
    assert RULES[rule](doc) == [], name


def test_compose_rule_ignores_a_comment():
    doc = yaml.safe_load(COMPOSE.read_text(encoding="utf-8") + "\n# DEV_LOGIN docker.sock 0.0.0.0:8006:8006\n")
    assert [v for rule in RULES.values() for v in rule(doc)] == []


def test_a_listed_service_outside_the_seven_fails():
    doc = copy.deepcopy(_load())
    doc["services"]["worker"] = {"restart": "unless-stopped"}
    assert any(v.startswith("services:") for v in shape_violations(doc))


def test_the_template_carries_no_secret_and_no_port():
    values = dict(line.split("=", 1) for line in TEMPLATE.read_text(encoding="utf-8").splitlines()
                  if line and not line.startswith("#"))
    for key in ("POSTGRES_PASSWORD", "DML_PASSWORD", "MINIO_ROOT_PASSWORD", "SESSION_SECRET", "FS_TOKEN_ENC_KEY",
                "ALLOWED_EMAILS", "WIKI_API_URL", "POP_STATS_URL", "FS_REDIRECT_URI",
                "GENEALOGY_SIGNIN_CALLS_PER_MINUTE", "OPENROUTER_SEED_KEY", "OPENROUTER_SEED_AT_CONNECT",
                "CHECK_EMAIL", *ALERT_KEYS,
                "GENEALOGY_FS_CALLS_PER_MINUTE", "GENEALOGY_MAX_TRANSCRIPTIONS"):
        assert values[key] == "", key
    assert values["UPLOADS_ENABLED"] == "false"
    assert values["DATA_DIR"] == "/home/data/genealogy-beta"
    assert values["PUBLIC_URL"] == "https://malachi.taild68f1b.ts.net"
    assert "EDGE_PORT" not in values


def test_the_alert_settings_are_not_secrets_the_stack_refuses_blank():
    """Blank mail settings write to the outbox; were they secrets, malachi-up would generate a
    password for them, and refuse to start once one was blanked."""
    source = SCRIPT.read_text(encoding="utf-8")
    secrets = re.search(r'^SECRET_KEYS="([^"]*)"', source, re.M).group(1).split()
    required = re.search(r'^REQUIRED_KEYS="([^"]*)"', source, re.M).group(1).split()
    assert not set(ALERT_KEYS) & set(secrets + required)


def test_only_the_web_tier_holds_the_seed_key_and_only_from_the_env_file():
    """The web tier encrypts it onto a user its consent creates, when the env file turns
    that on. It already holds FS_TOKEN_ENC_KEY, which decrypts every stored copy."""
    services = _load()["services"]
    holders = {name: _env(s)["OPENROUTER_SEED_KEY"] for name, s in services.items() if "OPENROUTER_SEED_KEY" in _env(s)}
    assert holders == {"web": "${OPENROUTER_SEED_KEY:-}"}


def test_malachi_sh_knows_the_development_keys():
    """A dev key in the env file must be refused, so the list follows the code."""
    source = SCRIPT.read_text(encoding="utf-8")
    dev = re.search(r'^DEV_VALUES="([^"]*)"', source, re.M).group(1).split()
    auth = (SERVER / "proto" / "web" / "auth.py").read_text(encoding="utf-8")
    grants = (SERVER / "proto" / "grants.py").read_text(encoding="utf-8")
    assert re.search(r'^DEV_SESSION_SECRET = "([^"]*)"', auth, re.M).group(1) in dev
    assert re.search(r'^DEV_FS_TOKEN_ENC_KEY = "([^"]*)"', grants, re.M).group(1) in dev


# ── the nginx rules ──────────────────────────────────────────────────────────


def _strip_comments(text: str) -> str:
    return "\n".join(line.split("#", 1)[0] for line in text.splitlines())


def _location(text: str, match: str) -> str:
    found = re.search(r"location\s+" + re.escape(match) + r"\s*\{(.*?)\}", text, re.S)
    return found.group(1) if found else ""


def nginx_violations(raw: str) -> list[str]:
    text = _strip_comments(raw)
    out = []
    log_format = re.search(r"log_format\s.*?;", text, re.S)
    leaks = re.findall(r"\$(request\b(?!_)|request_uri|args|arg_\w+|query_string|is_args|http_referer)",
                       log_format.group(0) if log_format else "")
    if not log_format or leaks:
        out.append(f"log-query: {leaks or 'no log_format'}")
    if re.search(r"^\s*access_log\b(?!.*\bedge;)", text, re.M):
        out.append("log-query: access_log does not use the edge format")
    errors = re.findall(r"^\s*error_log\s+(.*?);", text, re.M)
    if errors != ["stderr crit"]:
        out.append(f"error-level: {errors}")
    for path in ("/healthz", "/api/health"):
        if "return 404" not in _location(text, f"= {path}"):
            out.append(f"deep-check: {path} is not an exact-match 404")
    if re.search(r"location\s+(/healthz|/api/health)\b", text):
        out.append("deep-check: a prefix location")
    if re.search(r"proxy_pass\s+https?://", text):
        out.append("upstream: a literal proxy_pass resolves once at start")
    if not re.search(r"resolver\s+127\.0\.0\.11\b", text):
        out.append("upstream: no resolver")
    if not re.search(r"^\s*client_max_body_size\s+26m;", text, re.M):
        out.append("body-size: client_max_body_size must be 26m")
    if not re.search(r"proxy_buffering\s+off;", text):
        out.append("buffering: proxy_buffering must be off")
    if not re.search(r"proxy_request_buffering\s+off;", text):
        out.append("buffering: proxy_request_buffering must be off")
    if not re.search(r"proxy_http_version\s+1\.1;", text):
        out.append("http: proxy_http_version must be 1.1")
    for path in ("/mcp", "/.well-known/oauth-protected-resource/mcp"):
        if "$tools_upstream" not in _location(text, f"= {path}"):
            out.append(f"routing: {path} does not reach tools")
    if "$web_upstream" not in _location(text, "/"):
        out.append("routing: everything else must reach web")
    return out


NGINX_DEFECTS = [
    ("log-query", '"path":"$uri"', '"path":"$request_uri"'),
    ("log-query", '"path":"$uri"', '"path":"$request"'),
    ("log-query", '"path":"$uri"', '"path":"$uri?$args"'),
    ("log-query", '"path":"$uri"', '"path":"$arg_code"'),
    ("log-query", '"path":"$uri"', '"path":"$uri","ref":"$http_referer"'),
    ("log-query", "access_log /dev/stdout edge;", "access_log /dev/stdout combined;"),
    ("error-level", "error_log stderr crit;", "error_log stderr error;"),
    ("error-level", "error_log stderr crit;", ""),
    ("deep-check", "location = /healthz {", "location /healthz {"),
    ("deep-check", "location = /api/health { return 404; }", ""),
    ("upstream", "proxy_pass $web_upstream;", "proxy_pass http://web:8085;"),
    ("upstream", "resolver 127.0.0.11 valid=10s ipv6=off;", ""),
    ("body-size", "client_max_body_size 26m;", "client_max_body_size 100m;"),
    ("body-size", "client_max_body_size 26m;", "# client_max_body_size 26m;"),
    ("buffering", "proxy_buffering off;", "proxy_buffering on;"),
    ("buffering", "proxy_request_buffering off;", ""),
    ("routing", "location = /mcp {", "location = /mcp-off {"),
    ("routing", "proxy_pass $tools_upstream;", "proxy_pass $web_upstream;"),
]

NGINX_LEGITIMATE = [
    ("reflowed format", "'\"status\":$status,\"bytes\":$body_bytes_sent,\"seconds\":$request_time}';",
     "'\"status\":$status,'\n        '\"bytes\":$body_bytes_sent,\"seconds\":$request_time}';"),
    ("changed timeout", "proxy_read_timeout 1800s;", "proxy_read_timeout 900s;"),
    ("a comment naming a banned variable", "http {", "# never $request_uri here\nhttp {"),
]


def test_the_real_nginx_file_breaks_no_rule():
    assert nginx_violations(NGINX.read_text(encoding="utf-8")) == []


@pytest.mark.parametrize(("rule", "old", "new"), NGINX_DEFECTS, ids=[f"{r}-{i}" for i, (r, _, _) in enumerate(NGINX_DEFECTS)])
def test_nginx_rule_fails_on_a_planted_defect(rule, old, new):
    text = NGINX.read_text(encoding="utf-8")
    assert old in text, old
    assert any(v.startswith(rule) for v in nginx_violations(text.replace(old, new)))


@pytest.mark.parametrize(("name", "old", "new"), NGINX_LEGITIMATE, ids=[n for n, _, _ in NGINX_LEGITIMATE])
def test_nginx_rule_passes_a_legitimate_variant(name, old, new):
    text = NGINX.read_text(encoding="utf-8")
    assert old in text, old
    assert nginx_violations(text.replace(old, new)) == [], name


# ── the env file ─────────────────────────────────────────────────────────────


def _script_env(tmp_path: Path, **extra: str) -> dict[str, str]:
    # MIN_FREE_MEM_GB=0: `up` reads the host's real MemAvailable, so on a box with under 4 GB free
    # every `up` test failed on the floor. The floor's own tests set it explicitly.
    env = {"PATH": os.environ["PATH"], "HOME": str(tmp_path), "MALACHI_ENV": str(tmp_path / "cfg" / "env"),
           "MIN_FREE_MEM_GB": "0"}
    return {**env, **extra}


def _run(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess:
    return subprocess.run([BASH, str(SCRIPT), *args], env=env, capture_output=True, text=True, encoding="utf-8",
                          timeout=60)


def _read_env(path: Path) -> dict[str, str]:
    return dict(line.split("=", 1) for line in path.read_text(encoding="utf-8").splitlines()
                if "=" in line and not line.startswith("#"))


FAKE_DOCKER = """#!/bin/sh
if [ "$1" = info ]; then
  printf '%s\\n' "${FAKE_DOCKER_ROOT-}"
  exit 0
fi
if [ "$1" = image ] && [ -n "${FAKE_IMAGE_PRUNE_FAILS-}" ]; then
  exit 1
fi
[ -z "${FAKE_DOCKER_STDIN-}" ] || cat >"$FAKE_DOCKER_STDIN"
printf '%s|%s|%s\\n' "${FS_TOKEN_ENC_KEY-unset}" "${EDGE_PORT-unset}" "$*"
"""


def _with_fake_docker(folder: Path, env: dict[str, str]) -> dict[str, str]:
    """``env`` with a docker first on PATH that prints what reached it and succeeds. ``docker
    info`` answers ``FAKE_DOCKER_ROOT``, and ``FAKE_DOCKER_STDIN`` names a file for its stdin."""
    bin_dir = folder / "docker-bin"
    bin_dir.mkdir(exist_ok=True)
    fake = bin_dir / "docker"
    fake.write_text(FAKE_DOCKER, encoding="utf-8")
    fake.chmod(0o755)
    return {**env, "PATH": f"{bin_dir}{os.pathsep}{env['PATH']}"}


@pytest.fixture
def first_run(tmp_path: Path) -> tuple[Path, dict[str, str]]:
    data = tmp_path / "data"
    env = _script_env(tmp_path, DATA_DIR=str(data), PUBLIC_URL="https://example.test",
                      ALLOWED_EMAILS="a@example.test")
    result = _run(["env-init"], env)
    assert result.returncode == 0, result.stderr
    return tmp_path / "cfg" / "env", env


@needs_bash
def test_env_init_writes_mode_600_with_every_secret_filled(first_run):
    path, _env_vars = first_run
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    values = _read_env(path)
    secrets = [values[k] for k in ("POSTGRES_PASSWORD", "DML_PASSWORD", "MINIO_ROOT_PASSWORD", "SESSION_SECRET",
                                   "FS_TOKEN_ENC_KEY")]
    assert all(re.fullmatch(r"[0-9a-f]{64}", s) for s in secrets)
    assert len(set(secrets)) == 5
    assert values["PUBLIC_URL"] == "https://example.test"
    assert values["ALLOWED_EMAILS"] == "a@example.test"


@needs_bash
def test_env_init_twice_changes_nothing(first_run):
    path, env = first_run
    before = path.read_bytes()
    assert _run(["env-init"], {**env, "PUBLIC_URL": "https://other.test"}).returncode == 0
    assert path.read_bytes() == before


@needs_bash
def test_env_init_adds_a_key_a_newer_template_named(first_run, tmp_path):
    path, env = first_run
    kept = _read_env(path)["FS_TOKEN_ENC_KEY"]
    text = "".join(line + "\n" for line in path.read_text(encoding="utf-8").splitlines()
                   if not line.startswith(("DML_PASSWORD=", "WIKI_API_URL=")))
    path.write_text(text, encoding="utf-8")
    assert _run(["env-init"], env).returncode == 0
    values = _read_env(path)
    assert re.fullmatch(r"[0-9a-f]{64}", values["DML_PASSWORD"])
    assert values["WIKI_API_URL"] == ""
    assert values["FS_TOKEN_ENC_KEY"] == kept


@needs_bash
@pytest.mark.parametrize("key", ["FS_TOKEN_ENC_KEY", "POSTGRES_PASSWORD"])
def test_env_init_refuses_to_replace_a_deleted_secret_over_live_data(first_run, key):
    path, env = first_run
    data = Path(env["DATA_DIR"])
    data.mkdir()
    (data / ".genealogy-beta").touch()
    kept = "".join(line + "\n" for line in path.read_text(encoding="utf-8").splitlines()
                   if not line.startswith(f"{key}="))
    path.write_text(kept, encoding="utf-8")
    result = _run(["env-init"], env)
    assert result.returncode == 1 and f"{key} is missing" in result.stderr
    assert path.read_text(encoding="utf-8") == kept


@needs_bash
def test_env_init_adds_a_key_on_a_line_of_its_own(first_run):
    path, env = first_run
    last = _read_env(path)["FS_TOKEN_ENC_KEY"]
    text = "".join(line + "\n" for line in path.read_text(encoding="utf-8").splitlines()
                   if not line.startswith("WIKI_API_URL="))
    path.write_text(text.rstrip("\n"), encoding="utf-8")
    assert _run(["env-init"], env).returncode == 0
    values = _read_env(path)
    assert values["FS_TOKEN_ENC_KEY"] == last and values["WIKI_API_URL"] == ""


@needs_bash
def test_env_init_refuses_a_loose_mode(first_run):
    path, env = first_run
    path.chmod(0o644)
    result = _run(["env-init"], env)
    assert result.returncode == 1 and "mode 600" in result.stderr


@needs_bash
@pytest.mark.parametrize("value", ["dev-insecure-fs-token-key-change-me", ""])
def test_env_init_refuses_a_development_or_blank_key(first_run, value):
    path, env = first_run
    before = _read_env(path)["FS_TOKEN_ENC_KEY"]
    path.write_text(path.read_text(encoding="utf-8").replace(f"FS_TOKEN_ENC_KEY={before}", f"FS_TOKEN_ENC_KEY={value}"),
                    encoding="utf-8")
    after = path.read_text(encoding="utf-8")
    result = _run(["env-init"], env)
    assert result.returncode == 1 and "FS_TOKEN_ENC_KEY" in result.stderr
    assert path.read_text(encoding="utf-8") == after


@needs_bash
def test_env_init_refuses_to_replace_a_lost_file_over_live_data(first_run):
    path, env = first_run
    data = Path(env["DATA_DIR"])
    data.mkdir()
    (data / ".genealogy-beta").touch()
    path.unlink()
    result = _run(["env-init"], env)
    assert result.returncode == 1 and "Restore that file" in result.stderr
    assert not path.exists()


@needs_bash
def test_a_shell_variable_does_not_replace_the_env_files_value(first_run):
    """Shell variables beat --env-file, so the script must drop them; this reads what the
    wrapper hands docker, through a fake docker first on PATH."""
    path, env = first_run
    result = _run(["logs"], {**_with_fake_docker(path.parent, env), "FS_TOKEN_ENC_KEY": "stray", "EDGE_PORT": "9999"})
    assert result.returncode == 0, result.stderr
    assert result.stdout.startswith("unset|unset|compose -p genealogy-beta --env-file"), result.stdout


@needs_bash
def test_up_creates_data_dir_private_and_marked(first_run):
    path, env = first_run
    result = _run(["up"], {**_with_fake_docker(path.parent, env), "EDGE": "off"})
    assert result.returncode == 0, result.stderr
    data = Path(env["DATA_DIR"])
    assert stat.S_IMODE(data.stat().st_mode) == 0o700
    assert (data / ".genealogy-beta").exists()
    assert all((data / name).is_dir() for name in ("postgres", "minio", "backups", "exports"))


@needs_bash
def test_up_leaves_the_mode_of_a_directory_it_did_not_create(first_run):
    path, env = first_run
    data = Path(env["DATA_DIR"])
    data.mkdir()
    data.chmod(0o755)
    assert _run(["up"], {**_with_fake_docker(path.parent, env), "EDGE": "off"}).returncode == 0
    assert stat.S_IMODE(data.stat().st_mode) == 0o755


@needs_bash
def test_up_refuses_a_populated_directory_it_does_not_own(first_run):
    path, env = first_run
    data = Path(env["DATA_DIR"])
    data.mkdir()
    (data / "someone-elses").touch()
    result = _run(["up"], _with_fake_docker(path.parent, env))
    assert result.returncode == 1 and "not this stack's" in result.stderr
    assert sorted(p.name for p in data.iterdir()) == ["someone-elses"]


@needs_bash
def test_up_refuses_a_public_url_ending_in_a_slash(first_run):
    """It is both tiers' OAUTH_ISSUER, and the web tier refuses one that is not its own
    PUBLIC_URL without the slash: caught here, before compose replaces a running stack."""
    path, env = first_run
    text = path.read_text(encoding="utf-8")
    assert "PUBLIC_URL=https://example.test\n" in text
    path.write_text(text.replace("PUBLIC_URL=https://example.test\n", "PUBLIC_URL=https://example.test/\n"),
                    encoding="utf-8")
    result = _run(["up"], {**_with_fake_docker(path.parent, env), "EDGE": "off"})
    assert result.returncode == 1 and "must not end in '/'" in result.stderr
    assert "compose" not in result.stdout


@needs_bash
@pytest.mark.parametrize("edge", ["of", "OFF", "no"])
def test_up_refuses_an_edge_value_it_does_not_know(first_run, edge):
    """Read before anything starts: a typo must not open the public port."""
    path, env = first_run
    result = _run(["up"], {**_with_fake_docker(path.parent, env), "EDGE": edge})
    assert result.returncode == 1 and "EDGE must be on or off" in result.stderr
    assert "compose" not in result.stdout


@needs_bash
@pytest.mark.skipif(not Path("/proc/meminfo").exists(), reason="reads /proc/meminfo")
def test_up_refuses_under_the_memory_floor(first_run):
    path, env = first_run
    result = _run(["up"], {**_with_fake_docker(path.parent, env), "MIN_FREE_MEM_GB": "999999"})
    assert result.returncode == 1 and "memory free" in result.stderr
    assert "compose" not in result.stdout


@needs_bash
def test_up_refuses_under_the_docker_root_floor_before_it_builds(first_run, tmp_path):
    path, env = first_run
    result = _run(["up"], {**_with_fake_docker(path.parent, env), "FAKE_DOCKER_ROOT": str(tmp_path),
                           "MIN_DOCKER_FREE_GB": "99999999"})
    assert result.returncode == 1 and "under the floor" in result.stderr and "malachi-prune" in result.stderr
    assert "FAIL  docker root" in result.stdout
    assert "compose" not in result.stdout
    assert not Path(env["DATA_DIR"]).exists()


@needs_bash
def test_up_builds_over_the_docker_root_floor(first_run, tmp_path):
    path, env = first_run
    result = _run(["up"], {**_with_fake_docker(path.parent, env), "FAKE_DOCKER_ROOT": str(tmp_path),
                           "MIN_DOCKER_FREE_GB": "0", "EDGE": "off"})
    assert result.returncode == 0, result.stderr
    calls = [row.split("|")[2] for row in result.stdout.splitlines() if row.count("|") >= 2]
    build = next(i for i, c in enumerate(calls) if c.endswith(" build migrate web tools"))
    up = next(i for i, c in enumerate(calls) if c.endswith(" up -d web tools"))
    assert build < up and not any("--build" in c for c in calls)


@needs_bash
def test_up_builds_when_docker_root_is_not_on_this_host(first_run):
    path, env = first_run
    result = _run(["up"], {**_with_fake_docker(path.parent, env), "FAKE_DOCKER_ROOT": "/no/such/root",
                           "MIN_DOCKER_FREE_GB": "99999999", "EDGE": "off"})
    assert result.returncode == 0, result.stderr
    assert "skip  docker root" in result.stdout


@needs_bash
@pytest.mark.parametrize("edge", ["on", "off"])
def test_up_prunes_this_stacks_images_and_no_one_elses(first_run, edge):
    path, env = first_run
    result = _run(["up"], {**_with_fake_docker(path.parent, env), "MALACHI_PROJECT": "own-stack", "EDGE": edge})
    assert result.returncode == 0, result.stderr
    rows = [row.split("|")[2] for row in result.stdout.splitlines() if "prune -f" in row]
    assert rows == ["image prune -f --filter label=com.docker.compose.project=own-stack"]


@needs_bash
def test_up_survives_a_prune_the_daemon_refuses(first_run):
    """The stack is up by then, so a failure here must not stop malachi-deploy's check."""
    path, env = first_run
    result = _run(["up"], {**_with_fake_docker(path.parent, env), "FAKE_IMAGE_PRUNE_FAILS": "1"})
    assert result.returncode == 0, result.stderr
    assert "could not remove the replaced images" in result.stderr


@needs_bash
def test_prune_reaches_the_build_cache_only_when_asked(first_run):
    path, env = first_run
    result = _run(["prune"], {**_with_fake_docker(path.parent, env), "MALACHI_PROJECT": "own-stack"})
    assert result.returncode == 0, result.stderr
    assert [row.split("|")[2] for row in result.stdout.splitlines()] == [
        "image prune -f --filter label=com.docker.compose.project=own-stack",
        "builder prune -f --filter until=168h",
    ]


@needs_bash
@pytest.mark.parametrize(("name", "command"), [("MIN_FREE_MEM_GB", "up"), ("MIN_DOCKER_FREE_GB", "up"),
                                               ("MIN_FREE_GB", "backup"), ("KEEP", "backup"),
                                               ("TAIL", "logs"), ("MIN_FREE_GB", "check")])
@pytest.mark.parametrize("value", ["abc", "1.5", "-1"])
def test_a_number_that_is_not_one_is_refused(first_run, name, command, value):
    path, env = first_run
    Path(env["DATA_DIR"]).mkdir(exist_ok=True)
    result = _run([command], {**_with_fake_docker(path.parent, env), name: value})
    assert result.returncode == 1 and "whole number" in result.stderr


@needs_bash
def test_backup_refuses_under_the_disk_floor(first_run):
    path, env = first_run
    data = Path(env["DATA_DIR"])
    (data / "backups").mkdir(parents=True)
    result = _run(["backup"], {**_with_fake_docker(path.parent, env), "MIN_FREE_GB": "99999999"})
    assert result.returncode == 1 and "under the floor" in result.stderr
    assert list((data / "backups").iterdir()) == []


def _finished_backups(env: dict[str, str], *names: str) -> Path:
    backups = Path(env["DATA_DIR"]) / "backups"
    for name in names:
        (backups / name).mkdir(parents=True)
        (backups / name / "manifest.txt").write_text("git_sha=x\nledger_rows=1\n", encoding="utf-8")
    return backups


def _finished(backups: Path) -> list[str]:
    return sorted(p.name for p in backups.iterdir() if (p / "manifest.txt").exists())


@needs_bash
@pytest.mark.parametrize("keep", ["1", "2", "13"])
def test_backup_under_the_default_keep_asks_first(first_run, keep):
    """KEEP is read from the ambient shell as well, and pruning runs before any restore check."""
    path, env = first_run
    backups = _finished_backups(env, "20260101T000000Z", "20260102T000000Z")
    result = _run(["backup"], {**_with_fake_docker(path.parent, env), "KEEP": keep, "MIN_FREE_GB": "0"})
    assert result.returncode == 1 and "pass CONFIRM=yes" in result.stderr
    assert "compose" not in result.stdout
    assert _finished(backups) == ["20260101T000000Z", "20260102T000000Z"]


@needs_bash
def test_backup_under_the_default_keep_prunes_once_confirmed(first_run):
    path, env = first_run
    backups = _finished_backups(env, "20260101T000000Z", "20260102T000000Z")
    result = _run(["backup"], {**_with_fake_docker(path.parent, env), "KEEP": "2", "CONFIRM": "yes", "MIN_FREE_GB": "0"})
    assert result.returncode == 0, result.stderr
    kept = _finished(backups)
    assert len(kept) == 2 and "20260101T000000Z" not in kept and "20260102T000000Z" in kept


@needs_bash
@pytest.mark.parametrize("given", [{}, {"KEEP": "14"}, {"KEEP": "30"}])
def test_backup_at_or_over_the_default_keep_does_not_ask(first_run, given):
    path, env = first_run
    backups = _finished_backups(env, "20260101T000000Z")
    result = _run(["backup"], {**_with_fake_docker(path.parent, env), **given, "MIN_FREE_GB": "0"})
    assert result.returncode == 0, result.stderr
    assert len(_finished(backups)) == 2


# ── malachi-check's HTTP half ────────────────────────────────────────────────

GOOD_ROUTES: dict[tuple[str, str], tuple[int, dict[str, str], bytes]] = {
    ("GET", "/livez"): (200, {}, b'{"ok":true}'),
    ("GET", "/.well-known/oauth-protected-resource/mcp"): (
        200, {}, b'{"resource":"http://x/mcp","authorization_servers":["http://x"],"scopes_supported":["genealogy"]}'),
    ("GET", "/.well-known/oauth-authorization-server"): (
        200, {}, b'{"issuer":"http://x","authorization_endpoint":"http://x/authorize"}'),
    ("POST", "/mcp"): (401, {"WWW-Authenticate": 'Bearer resource_metadata="http://x/m", scope="genealogy"'}, b"{}"),
    ("GET", "/auth/config"): (200, {}, b'{"familysearch":true,"devLogin":false,"openrouter":false}'),
}


class _Stub(http.server.BaseHTTPRequestHandler):
    routes: dict = GOOD_ROUTES

    def _answer(self) -> None:
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        status, headers, body = self.routes.get((self.command, self.path), (404, {}, b"{}"))
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = _answer

    def log_message(self, *args: Any) -> None:
        pass


@pytest.fixture
def stub() -> Iterator[Callable[[dict], str]]:
    servers = []

    def start(routes: dict) -> str:
        handler = type("Handler", (_Stub,), {"routes": routes})
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        servers.append(server)
        return f"http://127.0.0.1:{server.server_address[1]}"

    yield start
    for server in servers:
        server.shutdown()
        server.server_close()


def _routes(**changes: Any) -> dict:
    keys = {"livez": ("GET", "/livez"), "metadata": ("GET", "/.well-known/oauth-protected-resource/mcp"),
            "signin": ("GET", "/.well-known/oauth-authorization-server"),
            "mcp": ("POST", "/mcp"), "config": ("GET", "/auth/config"), "healthz": ("GET", "/healthz"),
            "health": ("GET", "/api/health"), "index": ("GET", "/index.html"), "sessions": ("GET", "/api/sessions")}
    return {**GOOD_ROUTES, **{keys[k]: v for k, v in changes.items()}}


@needs_bash
def test_check_http_passes_the_right_answers(stub, tmp_path):
    result = _run(["check-http", stub(GOOD_ROUTES)], _script_env(tmp_path))
    assert result.returncode == 0, result.stdout + result.stderr
    assert "FAIL" not in result.stdout


FAULTS = [
    ("/healthz", {"healthz": (200, {}, b"{}")}),
    ("/api/health", {"health": (200, {}, b"{}")}),
    ("/livez", {"livez": (500, {}, b"{}")}),
    ("unauthenticated POST /mcp", {"mcp": (200, {}, b"{}")}),
    ("unauthenticated POST /mcp", {"mcp": (401, {}, b"{}")}),
    ("metadata", {"metadata": (200, {}, b'{"resource":"http://x/other"}')}),
    ("metadata", {"metadata": (404, {}, b"{}")}),
    # The web tier started without OAUTH_ISSUER: Claude's discovery would end in a 404.
    ("authorization server", {"signin": (404, {}, b"{}")}),
    ("authorization server", {"signin": (200, {}, b'{"issuer":"http://other"}')}),
    ("authorization server", {"signin": (200, {}, b'{"issuer":"http://x/"}')}),
    ("authorization server", {"signin": (200, {}, b"{}")}),
    ("authorization server", {"metadata": (200, {}, b'{"resource":"http://x/mcp"}')}),
    ("/index.html", {"index": (200, {}, b"<html>")}),
    ("/api/sessions", {"sessions": (200, {}, b"[]")}),
    ("/auth/config", {"config": (200, {}, b'{"familysearch":true,"devLogin":true,"openrouter":false}')}),
    ("/auth/config", {"config": (200, {}, b'{"familysearch":false,"devLogin":false,"openrouter":false}')}),
    ("/auth/config", {"config": (200, {}, b'{"familysearch":true,"devLogin":false,"openrouter":true}')}),
    ("/auth/config", {"config": (200, {}, b'{"familysearch":true,"devLogin":false}')}),
]


@needs_bash
@pytest.mark.parametrize(("line", "changes"), FAULTS, ids=[f"{i}-{f[0]}" for i, f in enumerate(FAULTS)])
def test_check_http_fails_a_planted_fault_and_names_it(stub, tmp_path, line, changes):
    result = _run(["check-http", stub(_routes(**changes))], _script_env(tmp_path))
    assert result.returncode == 1
    assert any(row.strip().startswith("FAIL") and line in row for row in result.stdout.splitlines()), result.stdout


@needs_bash
def test_check_http_fails_with_nothing_listening(tmp_path):
    result = _run(["check-http", "http://127.0.0.1:9"], _script_env(tmp_path))
    assert result.returncode == 1 and "/livez: got 000" in result.stdout


# ── scripts/tailscale-services.sh ────────────────────────────────────────────

FAKE_CURL = """#!/bin/sh
for arg in "$@"; do url=$arg; done
case $url in
  */wiki/openapi.json) printf %s "$FAKE_WIKI" ;;
  */pop-stats/openapi.json) printf %s "$FAKE_POP" ;;
  */livez) printf %s "$FAKE_SLOT" ;;
  */auth/config) printf %s "${FAKE_CONFIG:-$FAKE_SLOT}" ;;
  *) printf 000; exit 7 ;;
esac
"""


def _fake_curl(tmp_path: Path) -> Path:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    fake = bin_dir / "curl"
    fake.write_text(FAKE_CURL, encoding="utf-8")
    fake.chmod(0o755)
    return bin_dir


def _tailscale_check(tmp_path: Path, wiki: str, pop: str, slot: str, config: str = "") -> subprocess.CompletedProcess:
    env = {"PATH": f"{_fake_curl(tmp_path)}{os.pathsep}{os.environ['PATH']}", "FAKE_WIKI": wiki, "FAKE_POP": pop,
           "FAKE_SLOT": slot, "FAKE_CONFIG": config}
    return subprocess.run([BASH, str(TAILSCALE), "check"], env=env, capture_output=True, text=True, encoding="utf-8",
                          timeout=60)


@needs_bash
@pytest.mark.parametrize("slot", ["502", "200"])
def test_tailscale_check_accepts_an_empty_slot_and_a_live_edge(tmp_path, slot):
    result = _tailscale_check(tmp_path, "200", "200", slot)
    assert result.returncode == 0, result.stdout


@needs_bash
@pytest.mark.parametrize("slot", ["404", "000", "301"])
def test_tailscale_check_fails_anything_else_at_the_slot(tmp_path, slot):
    result = _tailscale_check(tmp_path, "200", "200", slot)
    assert result.returncode == 1 and "FAIL" in result.stdout


@needs_bash
def test_tailscale_check_fails_a_process_that_answers_livez_but_is_not_the_stack(tmp_path):
    """The connector probe and a bare tool server both serve /livez, and neither /auth/config."""
    result = _tailscale_check(tmp_path, "200", "200", "200", "404")
    assert result.returncode == 1
    assert any(row.strip().startswith("FAIL") and "/auth/config" in row for row in result.stdout.splitlines())


@needs_bash
def test_tailscale_check_passes_a_web_tier_gone_behind_a_live_edge(tmp_path):
    assert _tailscale_check(tmp_path, "200", "200", "502", "502").returncode == 0


@needs_bash
def test_tailscale_check_still_needs_wiki_and_pop_stats(tmp_path):
    assert _tailscale_check(tmp_path, "502", "200", "200").returncode == 1


@needs_bash
def test_check_public_runs_the_ingress_check_and_the_http_half(first_run, tmp_path):
    """`malachi-check PUBLIC=1`'s two halves, with curl faked: the live edge answers nothing
    the HTTP half wants, so it must fail even though the script's own check passes."""
    _path, env = first_run
    bin_dir = _fake_curl(tmp_path)
    fake_env = {**env, "PATH": f"{bin_dir}{os.pathsep}{env['PATH']}", "FAKE_WIKI": "200", "FAKE_POP": "200",
                "FAKE_SLOT": "200"}
    result = _run(["check-public"], fake_env)
    assert result.returncode == 1
    assert "reserved /livez" in result.stdout and "checking https://example.test" in result.stdout

    off = _run(["check-public"], {**fake_env, "EDGE": "off", "FAKE_SLOT": "502"})
    assert off.returncode == 0, off.stdout + off.stderr
    assert "checking https://example.test" not in off.stdout

    held = _run(["check-public"], {**fake_env, "EDGE": "off", "FAKE_SLOT": "200"})
    assert held.returncode == 1 and "public slot empty: got 200" in held.stdout


# ── openrouter_seed ──────────────────────────────────────────────────────────


@pytest.fixture
def seed_module():
    sys.path.insert(0, str(SERVER / "proto"))
    sys.path.insert(0, str(MALACHI))
    try:
        import openrouter_seed
        yield openrouter_seed
    finally:
        sys.path.remove(str(MALACHI))
        sys.path.remove(str(SERVER / "proto"))


def _seed_main(module: Any, monkeypatch: pytest.MonkeyPatch, stdin: str, found: bool) -> tuple[int, list[tuple]]:
    calls: list[tuple] = []

    def seed(dsn: str, email: str, key: str) -> bool:
        calls.append((dsn, email, key))
        return found

    monkeypatch.setenv("PG_DSN", "unused")
    monkeypatch.setattr(module, "seed", seed)
    monkeypatch.setattr(sys, "stdin", io.StringIO(stdin))
    return module.main(["--email", "a@example.test"]), calls


def test_seed_takes_the_key_from_stdin_and_never_prints_it(seed_module, monkeypatch, capsys):
    status, calls = _seed_main(seed_module, monkeypatch, "sk-or-secret\n", True)
    assert status == 0 and calls == [("unused", "a@example.test", "sk-or-secret")]
    printed = capsys.readouterr()
    assert "sk-or-secret" not in printed.out + printed.err and "a@example.test" in printed.out


def test_seed_refuses_a_blank_key_without_touching_a_row(seed_module, monkeypatch, capsys):
    status, calls = _seed_main(seed_module, monkeypatch, " \n", True)
    assert status == 2 and calls == []
    assert "no key" in capsys.readouterr().err


def test_seed_says_when_no_such_user_exists(seed_module, monkeypatch, capsys):
    status, _calls = _seed_main(seed_module, monkeypatch, "sk-or-secret", False)
    assert status == 1
    printed = capsys.readouterr()
    assert "no user a@example.test" in printed.err and "sk-or-secret" not in printed.out + printed.err


def test_seed_takes_no_key_on_the_command_line(seed_module):
    with pytest.raises(SystemExit):
        seed_module.main(["--email", "a@example.test", "--key", "sk-or-secret"])


@needs_bash
def test_malachi_openrouter_needs_an_email(first_run):
    path, env = first_run
    result = _run(["openrouter"], _with_fake_docker(path.parent, env))
    assert result.returncode == 1 and "EMAIL= is required" in result.stderr
    assert "compose" not in result.stdout


@needs_bash
def test_malachi_openrouter_refuses_a_blank_key(first_run):
    path, env = first_run
    result = _run(["openrouter"], {**_with_fake_docker(path.parent, env), "EMAIL": "a@example.test"})
    assert result.returncode == 1 and "OPENROUTER_SEED_KEY is blank" in result.stderr
    assert "compose" not in result.stdout


@needs_bash
def test_malachi_openrouter_sends_the_key_on_stdin_and_never_argv(first_run, tmp_path):
    path, env = first_run
    path.write_text(path.read_text(encoding="utf-8").replace("OPENROUTER_SEED_KEY=\n", "OPENROUTER_SEED_KEY=sk-or-secret\n"),
                    encoding="utf-8")
    stdin = tmp_path / "stdin"
    result = _run(["openrouter"], {**_with_fake_docker(path.parent, env), "EMAIL": "a@example.test",
                                   "FAKE_DOCKER_STDIN": str(stdin)})
    assert result.returncode == 0, result.stderr
    assert stdin.read_text(encoding="utf-8") == "sk-or-secret"
    assert "sk-or-secret" not in result.stdout + result.stderr
    assert "openrouter_seed.py --email a@example.test" in result.stdout


@needs_bash
def test_malachi_openrouter_fails_when_the_seed_does(first_run):
    path, env = first_run
    path.write_text(path.read_text(encoding="utf-8").replace("OPENROUTER_SEED_KEY=\n", "OPENROUTER_SEED_KEY=k\n"),
                    encoding="utf-8")
    fake_env = _with_fake_docker(path.parent, env)
    fake = Path(fake_env["PATH"].split(os.pathsep)[0]) / "docker"
    fake.write_text("#!/bin/sh\ncat >/dev/null\nexit 1\n", encoding="utf-8")
    assert _run(["openrouter"], {**fake_env, "EMAIL": "a@example.test"}).returncode != 0


# ── signed-in tool calls (signed_in_check.py; its pg half is test_malachi_signed_in_check_pg.py) ──


@pytest.fixture
def check_module():
    sys.path.insert(0, str(SERVER / "proto"))
    sys.path.insert(0, str(MALACHI))
    try:
        import signed_in_check
        yield signed_in_check
    finally:
        sys.path.remove(str(MALACHI))
        sys.path.remove(str(SERVER / "proto"))


def _check_main(module: Any, monkeypatch: pytest.MonkeyPatch, lines: list[tuple[bool, str]]) -> tuple[int, list[tuple]]:
    calls: list[tuple] = []

    def run(dsn: str, url: str, email: str, sha: str | None = None) -> list[tuple[bool, str]]:
        calls.append((dsn, url, email, sha))
        return lines

    monkeypatch.setenv("PG_DSN", "unused")
    monkeypatch.setattr(module, "run", run)
    return module.main(["--email", "a@example.test", "--url", "http://tools:8787/mcp", "--sha", "abc1234567"]), calls


def test_the_signed_in_check_prints_malachi_shs_lines_and_passes_when_every_call_did(check_module, monkeypatch, capsys):
    status, calls = _check_main(check_module, monkeypatch, [(True, "signed in: project_list (2 projects)"),
                                                           (True, "signed in: auth_status (FamilySearch session live)")])
    assert status == 0 and calls == [("unused", "http://tools:8787/mcp", "a@example.test", "abc1234567")]
    assert capsys.readouterr().out == ("  ok    signed in: project_list (2 projects)\n"
                                       "  ok    signed in: auth_status (FamilySearch session live)\n")


def test_one_failed_signed_in_call_fails_the_check_and_is_named(check_module, monkeypatch, capsys):
    status, _calls = _check_main(check_module, monkeypatch, [(True, "signed in: project_list (2 projects)"),
                                                            (False, "signed in: auth_status answered an error: boom")])
    assert status == 1
    assert "  FAIL  signed in: auth_status answered an error: boom\n" in capsys.readouterr().out


def test_a_tool_error_fails_its_line_and_quotes_what_the_tool_said(check_module):
    class Block:
        def __init__(self, text: str) -> None:
            self.text = text

    class Result:
        def __init__(self, text: str, is_error: bool) -> None:
            self.content, self.isError = [Block(text)], is_error

    failed = check_module.line("project_context", Result('{"error":"The matcher setting must be ..."}', True), "(opens)")
    assert failed == (False, 'signed in: project_context answered an error: {"error":"The matcher setting must be ..."}')
    assert check_module.line("project_list", Result('{"projects":[]}', False), "(0 projects)") == \
        (True, "signed in: project_list (0 projects)")
    long = check_module.line("auth_status", Result("x" * 5000, True), "")
    assert len(long[1]) < 400, "an error is quoted, not dumped"
    # A connector caller's refusal has no error mark: a `refused` note over the body.
    refused = Result('{"refused":"Refused, and nothing was written or changed.","ok":false,"errors":["x"]}', False)
    assert check_module.line("project_context", refused, "(opens)")[0] is False
    assert check_module.line("auth_status", Result('{"refused":"Refused.","error":"bogus is not a parameter"}', False), "")[0] is False
    # And an unmarked ok:false is not a pass either: the no-project answer to a listed project.
    assert check_module.line("project_context", Result('{"ok":false,"reason":"no_project"}', False), "(opens)")[0] is False
    assert check_module.line("auth_status", Result('{"loggedIn":false,"buildId":"0.1.0+dev"}', False), "(ended)")[0] is True


def test_the_build_id_must_name_the_deployed_commit(check_module):
    sha = "0123456789abcdef0123456789abcdef01234567"
    assert check_module.build_line("0.1.0+2026-11-26.01234567", sha) == \
        (True, "signed in: the tools report build 0.1.0+2026-11-26.01234567")
    assert check_module.build_line("0.1.0+2026-11-26.01234567.dirty", sha)[0] is True
    # What every build reported before the image was told its commit.
    assert check_module.build_line("0.1.0+dev", sha) == \
        (False, "signed in: the tools report build 0.1.0+dev, not commit 01234567")
    assert check_module.build_line("0.1.0+2026-11-25.89abcdef", sha)[0] is False, "another commit's build"
    assert check_module.build_line(None, sha) == (False, "signed in: the tools report build nothing, not commit 01234567")


def test_the_signed_in_lines_use_the_scripts_own_prefixes():
    """main() prints what ok() and bad() print, so the check's output reads as one list."""
    script = (MALACHI / "malachi.sh").read_text(encoding="utf-8")
    assert "ok() { printf '  ok    %s\\n' \"$*\"; }" in script
    assert "printf '  FAIL  %s\\n' \"$*\"" in script


def test_the_full_check_ends_with_the_signed_in_calls_and_every_deploy_runs_it():
    script = (MALACHI / "malachi.sh").read_text(encoding="utf-8")
    body = script.split("\ncmd_check() {\n", 1)[1].split("\n}\n", 1)[0]
    assert body.rstrip().splitlines()[-3].strip() == "check_signed_in"
    makefile = (SERVER.parents[1] / "Makefile").read_text(encoding="utf-8")
    deploy = makefile.split("\nmalachi-deploy:", 1)[1].split("\n\n", 1)[0]
    assert "$(MAKE) malachi-check" in deploy


@needs_bash
def test_with_no_check_email_the_signed_in_calls_are_skipped_out_loud(first_run):
    path, env = first_run
    result = _run(["check-signed-in"], _with_fake_docker(path.parent, env))
    assert result.returncode == 0, result.stderr
    assert "skip  signed-in tool calls: CHECK_EMAIL is blank" in result.stdout
    assert "signed_in_check.py" not in result.stdout


@needs_bash
def test_with_a_check_email_the_calls_run_in_the_web_image_against_the_tool_server(first_run):
    path, env = first_run
    path.write_text(path.read_text(encoding="utf-8").replace("CHECK_EMAIL=\n", "CHECK_EMAIL=a@example.test\n"),
                    encoding="utf-8")
    result = _run(["check-signed-in"], _with_fake_docker(path.parent, env))
    assert result.returncode == 0, result.stderr
    assert re.search(r"signed_in_check\.py --email a@example\.test --url http://tools:8787/mcp --sha [0-9a-f]{40}\b",
                     result.stdout), result.stdout
    assert " web python " in result.stdout and "skip" not in result.stdout


@needs_bash
def test_a_signed_in_check_that_fails_fails_the_whole_check(first_run):
    path, env = first_run
    path.write_text(path.read_text(encoding="utf-8").replace("CHECK_EMAIL=\n", "CHECK_EMAIL=a@example.test\n"),
                    encoding="utf-8")
    fake_env = _with_fake_docker(path.parent, env)
    fake = Path(fake_env["PATH"].split(os.pathsep)[0]) / "docker"
    fake.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
    result = _run(["check-signed-in"], fake_env)
    assert result.returncode == 1
    assert "FAIL  signed-in tool calls: not all passed" in result.stdout


# ── the tool server's build id ──────────────────────────────────────────────


def test_the_tool_servers_image_stamps_the_commit_after_the_compile():
    """With no .git in the build context the id read `0.1.0+dev` for every commit, so a
    tester could not say which build they hit. After tsc, so a new commit reruns one cheap
    layer and not the compile."""
    dockerfile = (SERVER / "proto" / "tools" / "Dockerfile").read_text(encoding="utf-8")
    build_stage = dockerfile.split("\nFROM ")[1]  # the first stage, after the header comment
    assert build_stage.startswith("node:") and " AS build" in build_stage.splitlines()[0]
    compile_at = build_stage.index("npx tsc")
    for needed in ("COPY scripts/build-stamp.mjs scripts/write-build-info.mjs /stamp/", "ARG GIT_SHA=", "ARG GIT_DIRTY=",
                   'RUN BUILD_SHA="$GIT_SHA" BUILD_DIRTY="$GIT_DIRTY" node /stamp/write-build-info.mjs --engine /app'):
        assert needed in build_stage and build_stage.index(needed) > compile_at, needed
    assert "COPY --from=build /app/build ./build" in dockerfile


def test_malachi_sh_tells_the_build_the_commit_and_whether_the_tree_was_clean():
    script = (MALACHI / "malachi.sh").read_text(encoding="utf-8")
    assert 'GIT_SHA=$(git -C "$ROOT" rev-parse HEAD)' in script
    assert '[ -z "$(git -C "$ROOT" status --porcelain)" ] || GIT_DIRTY=true' in script
    assert "export GIT_SHA GIT_DIRTY EDGE_CONF_SHA" in script


# ── project_export ───────────────────────────────────────────────────────────


@pytest.fixture
def export_module():
    sys.path.insert(0, str(SERVER / "proto"))
    sys.path.insert(0, str(MALACHI))
    try:
        import project_export
        yield project_export
    finally:
        sys.path.remove(str(MALACHI))
        sys.path.remove(str(SERVER / "proto"))


class _Store:
    def __init__(self, docs: dict, index: list) -> None:
        self.docs, self.index = docs, index

    async def documents(self, project_id: str) -> dict:
        return self.docs

    async def blob_index(self, project_id: str) -> list:
        return self.index


class _Blobs:
    def __init__(self, objects: dict[str, bytes]) -> None:
        self.objects = objects

    def get(self, key: str) -> bytes:
        return self.objects[key]


def _export(module: Any, store: _Store, blobs: _Blobs, out: Path, project: str = "proj_a") -> Path:
    import asyncio

    return asyncio.run(module.export_project(store, blobs, project, out))


def test_export_writes_the_documents_and_the_files(export_module, tmp_path):
    store = _Store({"research.json": (3, {"project": {"id": "x"}})},
                   [("uploads/deed.pdf", "s3/deed", 4), ("images/a.jpg", "s3/a", 3)])
    dest = _export(export_module, store, _Blobs({"s3/deed": b"%PDF", "s3/a": b"jpg"}), tmp_path)
    assert dest == tmp_path / "proj_a"
    assert json.loads((dest / "research.json").read_text(encoding="utf-8"))["project"]["id"] == "x"
    assert (dest / "uploads" / "deed.pdf").read_bytes() == b"%PDF"
    assert not (dest / "MISSING.txt").exists()


def test_export_names_an_unreadable_blob_in_missing(export_module, tmp_path):
    store = _Store({"research.json": (1, {})}, [("uploads/gone.pdf", "s3/gone", 4), ("uploads/ok.pdf", "s3/ok", 2)])
    dest = _export(export_module, store, _Blobs({"s3/ok": b"ok"}), tmp_path)
    assert "uploads/gone.pdf" in (dest / "MISSING.txt").read_text(encoding="utf-8")
    assert (dest / "uploads" / "ok.pdf").read_bytes() == b"ok"


def test_export_keeps_a_climbing_key_inside_the_folder(export_module, tmp_path):
    out = tmp_path / "out"
    out.mkdir()
    store = _Store({"research.json": (1, {})}, [("../../evil.txt", "s3/e", 1), ("uploads/../../evil2.txt", "s3/e", 1)])
    dest = _export(export_module, store, _Blobs({"s3/e": b"x"}), out)
    escaped = [p for p in tmp_path.rglob("evil*") if dest not in p.parents]
    assert escaped == []


def test_export_replaces_an_earlier_export(export_module, tmp_path):
    (tmp_path / "proj_a").mkdir()
    (tmp_path / "proj_a" / "stale.txt").write_text("old", encoding="utf-8")
    dest = _export(export_module, _Store({"research.json": (1, {})}, []), _Blobs({}), tmp_path)
    assert not (dest / "stale.txt").exists()


def test_export_refuses_an_unknown_project(export_module, tmp_path):
    with pytest.raises(LookupError):
        _export(export_module, _Store({}, []), _Blobs({}), tmp_path)


@pytest.mark.parametrize("project", ["../up", "a/b", ".."])
def test_export_refuses_a_project_id_that_is_not_a_folder_name(export_module, tmp_path, project):
    with pytest.raises(ValueError):
        _export(export_module, _Store({"research.json": (1, {})}, []), _Blobs({}), tmp_path, project)


def test_export_of_several_projects_survives_an_empty_one(export_module, tmp_path, monkeypatch, capsys):
    stores = {"proj_a": _Store({}, []), "proj_b": _Store({"research.json": (1, {})}, [])}

    class Store:
        def __init__(self, _dsn: str) -> None:
            pass

        async def documents(self, project_id: str) -> dict:
            return await stores[project_id].documents(project_id)

        async def blob_index(self, project_id: str) -> list:
            return await stores[project_id].blob_index(project_id)

    monkeypatch.setenv("PG_DSN", "unused")
    monkeypatch.setattr(export_module, "projects_of", lambda _dsn, _email: ["proj_a", "proj_b"])
    monkeypatch.setattr(export_module.blobstore, "from_env", lambda _env: _Blobs({}))
    monkeypatch.setattr(export_module.web_app, "PgStore", Store)
    assert export_module.main(["--email", "a@example.test", "--out", str(tmp_path)]) == 1
    assert (tmp_path / "proj_b" / "research.json").exists()
    assert "proj_a has no documents" in capsys.readouterr().err


def test_export_says_when_files_were_left_out(export_module, tmp_path, monkeypatch, capsys):
    store = _Store({"research.json": (1, {})}, [("uploads/gone.pdf", "s3/gone", 4)])
    monkeypatch.setenv("PG_DSN", "unused")
    monkeypatch.setattr(export_module.blobstore, "from_env", lambda _env: _Blobs({}))
    monkeypatch.setattr(export_module.web_app, "PgStore", lambda _dsn: store)
    assert export_module.main(["--project", "proj_a", "--out", str(tmp_path)]) == 0
    assert "MISSING.txt names files left out" in capsys.readouterr().out


@needs_bash
@pytest.mark.parametrize("given", [{}, {"EMAIL": "a@b.c", "PROJECT": "proj_a"}])
def test_malachi_export_needs_exactly_one_selector(first_run, given):
    _path, env = first_run
    result = _run(["export"], {**env, **given})
    assert result.returncode == 1 and "exactly one" in result.stderr


# ── beta-block-user and beta-delete-user (user_admin.py; its pg half is test_malachi_user_admin_pg.py) ──

# A docker that records its argv, stdin and environment, and writes FAKE_REPORT's project ids into
# the folder mounted at /report, confirmed or not, so the shell's own CONFIRM gate is what a test
# sees. FAKE_STATUS is its exit status.
FAKE_ADMIN_DOCKER = """#!/bin/sh
cat >"$FAKE_DIR/stdin"
printf '%s\\n' "$*" >"$FAKE_DIR/argv"
env >"$FAKE_DIR/env"
for arg in "$@"; do
  case $arg in
    *:/report) printf '%s' "${FAKE_REPORT-}" >"${arg%:/report}/projects" ;;
  esac
done
exit "${FAKE_STATUS:-0}"
"""


@pytest.fixture
def admin_run(first_run, tmp_path):
    """``(run, data)``: ``run(command, **env)`` runs malachi.sh with FAKE_ADMIN_DOCKER, and
    ``data`` is DATA_DIR with two exports in it."""
    path, env = first_run
    bin_dir = tmp_path / "admin-bin"
    bin_dir.mkdir()
    fake = bin_dir / "docker"
    fake.write_text(FAKE_ADMIN_DOCKER, encoding="utf-8")
    fake.chmod(0o755)
    data = Path(env["DATA_DIR"])
    for project in ("proj_gone", "proj_kept"):
        (data / "exports" / project).mkdir(parents=True)
        (data / "exports" / project / "research.json").write_text("{}", encoding="utf-8")
    base = {**env, "PATH": f"{bin_dir}{os.pathsep}{env['PATH']}", "FAKE_DIR": str(tmp_path)}

    def run(command: str, **extra: str) -> subprocess.CompletedProcess:
        return _run([command], {**base, **extra})

    return run, data


@needs_bash
@pytest.mark.parametrize(("command", "given", "message"), [
    ("block-user", {}, "ACCOUNT= is required"),
    ("delete-user", {"CODE": "abc"}, "ACCOUNT= is required"),
    ("delete-user", {"ACCOUNT": "usr_a"}, "CODE= is required"),
])
def test_a_user_command_needs_its_inputs(admin_run, tmp_path, command, given, message):
    run, _data = admin_run
    result = run(command, **given)
    assert result.returncode == 1 and message in result.stderr
    assert not (tmp_path / "argv").exists()


@needs_bash
def test_block_user_runs_the_block(admin_run, tmp_path):
    run, _data = admin_run
    assert run("block-user", ACCOUNT="usr_a").returncode == 0
    argv = (tmp_path / "argv").read_text(encoding="utf-8")
    assert "user_admin.py block --account=usr_a" in argv and "--confirm" not in argv


@needs_bash
def test_delete_user_sends_the_code_on_stdin_and_never_argv(admin_run, tmp_path):
    run, data = admin_run
    code = "0123456789abcdef0123"
    result = run("delete-user", ACCOUNT="usr_a", CODE=code)
    assert result.returncode == 0, result.stderr
    assert (tmp_path / "stdin").read_text(encoding="utf-8") == code
    argv = (tmp_path / "argv").read_text(encoding="utf-8")
    assert code not in argv + result.stdout + result.stderr
    assert "user_admin.py delete --account=usr_a --report /report/projects" in argv


@needs_bash
@pytest.mark.parametrize("confirm", [None, "no", "YES"])
def test_delete_user_without_confirm_yes_passes_no_confirm_and_removes_nothing(admin_run, tmp_path, confirm):
    run, data = admin_run
    extra = {"CONFIRM": confirm} if confirm is not None else {}
    assert run("delete-user", ACCOUNT="usr_a", CODE="c", FAKE_REPORT="proj_gone\n", **extra).returncode == 0
    assert "--confirm" not in (tmp_path / "argv").read_text(encoding="utf-8")
    assert sorted(p.name for p in (data / "exports").iterdir()) == ["proj_gone", "proj_kept"]


@needs_bash
def test_a_confirmed_delete_removes_the_reported_exports_and_no_other(admin_run, tmp_path):
    run, data = admin_run
    result = run("delete-user", ACCOUNT="usr_a", CODE="c", CONFIRM="yes", FAKE_REPORT="proj_gone\nproj_none\n")
    assert result.returncode == 0, result.stderr
    assert " --confirm " in f" {(tmp_path / 'argv').read_text(encoding='utf-8')} "
    assert sorted(p.name for p in (data / "exports").iterdir()) == ["proj_kept"]
    assert f"removed {data}/exports/proj_gone" in result.stdout and "proj_none" not in result.stdout


@needs_bash
@pytest.mark.parametrize("climbing", ["..", "../proj_kept", "proj_gone/../proj_kept", "."])
def test_a_confirmed_delete_refuses_a_climbing_export_name(admin_run, climbing):
    run, data = admin_run
    result = run("delete-user", ACCOUNT="usr_a", CODE="c", CONFIRM="yes", FAKE_REPORT=f"{climbing}\n")
    assert result.returncode == 1 and "refusing to remove an export" in result.stderr
    assert sorted(p.name for p in (data / "exports").iterdir()) == ["proj_gone", "proj_kept"]
    assert data.is_dir()


@needs_bash
def test_a_failed_delete_removes_no_export(admin_run):
    run, data = admin_run
    result = run("delete-user", ACCOUNT="usr_a", CODE="c", CONFIRM="yes", FAKE_REPORT="proj_gone\n", FAKE_STATUS="1")
    assert result.returncode != 0
    assert sorted(p.name for p in (data / "exports").iterdir()) == ["proj_gone", "proj_kept"]


@needs_bash
def test_the_code_reaches_no_child_environment_even_through_makeflags(admin_run, tmp_path):
    """make copies its command-line variables into MAKEFLAGS for every recipe."""
    run, _data = admin_run
    code = "0123456789abcdef0123"
    result = run("delete-user", ACCOUNT="usr_a", CODE=code, MAKEFLAGS=f" -- ACCOUNT=usr_a CODE={code}",
                 MAKEOVERRIDES=f"ACCOUNT=usr_a CODE={code}")
    assert result.returncode == 0, result.stderr
    assert code not in (tmp_path / "env").read_text(encoding="utf-8")
    assert (tmp_path / "stdin").read_text(encoding="utf-8") == code


@needs_bash
def test_rows_gone_with_objects_left_still_removes_the_exports_and_fails(admin_run):
    run, data = admin_run
    result = run("delete-user", ACCOUNT="usr_a", CODE="c", CONFIRM="yes", FAKE_REPORT="proj_gone\n", FAKE_STATUS="3")
    assert result.returncode == 1 and "objects may remain" in result.stderr
    assert sorted(p.name for p in (data / "exports").iterdir()) == ["proj_kept"]


# ── the watch: one tick, its mail, and the logs it keeps ────────────────────

# A docker driven by files in FAKE_DIR, enough for a whole malachi-check with EDGE=off. Every call
# is appended to FAKE_DIR/calls. A container's state is running/healthy for web and tools and
# exited for edge, unless FAKE_DIR/state-<service> says otherwise; its sha label is FAKE_SHA.
# `logs` prints FAKE_DIR/logs-<service>. `compose run` (the signed-in calls) prints
# FAKE_DIR/signed-in and exits with FAKE_DIR/signed-in-status. FAKE_SLEEP makes `inspect` hang.
FAKE_WATCH_DOCKER = """#!/bin/sh
d=$FAKE_DIR
printf '%s\\n' "$*" >>"$d/calls"
for last in "$@"; do :; done
if [ "$1" = info ]; then
  printf '/no/such/root\\n'
  exit 0
fi
if [ "$1" = compose ]; then
  shift 7
  case $1 in
    ps) printf 'id-%s\\n' "$last" ;;
    run)
      [ ! -f "$d/signed-in" ] || cat "$d/signed-in"
      exit "$(cat "$d/signed-in-status" 2>/dev/null || echo 0)"
      ;;
  esac
  exit 0
fi
service=${last#id-}
case $1 in
  inspect)
    [ -z "${FAKE_SLEEP-}" ] || sleep "$FAKE_SLEEP"
    case $* in
      *genealogy.git-sha*) printf '%s\\n' "$FAKE_SHA" ;;
      *)
        if [ -f "$d/state-$service" ]; then
          cat "$d/state-$service"
        elif [ "$service" = edge ]; then
          printf 'exited/\\n'
        else
          printf 'running/healthy\\n'
        fi
        ;;
    esac
    ;;
  logs) [ ! -f "$d/logs-$service" ] || cat "$d/logs-$service" ;;
esac
exit 0
"""

# Records argv and stdin, and keeps a copy of the message it delivered: none when
# FAKE_CURL_STATUS makes the send fail.
FAKE_MAIL_CURL = """#!/bin/sh
d=$FAKE_DIR
status=${FAKE_CURL_STATUS:-0}
printf '%s\\n' "$*" >>"$d/curl-argv"
[ -z "${FAKE_CURL_SLEEP-}" ] || sleep "$FAKE_CURL_SLEEP"
cat >>"$d/curl-stdin"
prev=
for arg in "$@"; do
  if [ "$prev" = --upload-file ] && [ "$status" = 0 ]; then
    cp "$arg" "$d/mail-$(ls "$d" | grep -c '^mail-')"
  fi
  prev=$arg
done
exit "$status"
"""

FAKE_SYSTEMD = {
    "uname": "#!/bin/sh\nprintf '%s\\n' \"${FAKE_UNAME:-Linux}\"\n",
    "loginctl": "#!/bin/sh\nprintf 'Linger=%s\\n' \"${FAKE_LINGER:-no}\"\n",
    "systemctl": "#!/bin/sh\nprintf '%s\\n' \"$*\" >>\"$FAKE_DIR/systemctl\"\n",
}

# signed_in_check.py's own line for a user who never connected.
REAL_FAILING_LINE = "  FAIL  signed in: no user {email}: they must connect from Claude once first"


def _set_key(path: Path, key: str, value: str) -> None:
    text = path.read_text(encoding="utf-8")
    assert f"\n{key}=\n" in text, key
    path.write_text(text.replace(f"\n{key}=\n", f"\n{key}={value}\n"), encoding="utf-8")


class Watch:
    def __init__(self, path: Path, env: dict[str, str], tmp_path: Path):
        self.env_file = path
        self.fake = tmp_path / "fake"
        self.fake.mkdir()
        bin_dir = tmp_path / "watch-bin"
        bin_dir.mkdir()
        for name, text in {"docker": FAKE_WATCH_DOCKER, "curl": FAKE_MAIL_CURL, **FAKE_SYSTEMD}.items():
            (bin_dir / name).write_text(text, encoding="utf-8")
            (bin_dir / name).chmod(0o755)
        self.data = Path(env["DATA_DIR"])
        self.data.mkdir()
        (self.data / ".genealogy-beta").touch()
        sha = subprocess.run(["git", "-C", str(ROOT), "rev-parse", "HEAD"], capture_output=True, text=True,
                             encoding="utf-8", check=True).stdout.strip()
        self.base = {**env, "PATH": f"{bin_dir}{os.pathsep}{env['PATH']}", "FAKE_DIR": str(self.fake),
                     "FAKE_SHA": sha, "EDGE": "off", "MIN_FREE_GB": "0", "MIN_DOCKER_FREE_GB": "0",
                     "XDG_CONFIG_HOME": str(tmp_path / "xdg"), "USER": "lead"}

    def run(self, *args: str, **extra: str) -> subprocess.CompletedProcess:
        return _run(list(args), {**self.base, **extra})

    def tick(self, passing: bool = True, **extra: str) -> subprocess.CompletedProcess:
        state = self.fake / "state-tools"
        if passing:
            state.unlink(missing_ok=True)
        else:
            state.write_text("exited/\n", encoding="utf-8")
        result = self.run("watch", **extra)
        assert result.returncode == 0, result.stdout + result.stderr
        return result

    def killed_tick(self, during: str = "check") -> None:
        """A tick stopped part-way, as the unit's timeout or a reboot would: during its check, or
        during the send of its failing notice."""
        if during == "check":
            marker, word, extra = self.fake / "calls", "inspect", {"FAKE_SLEEP": "60"}
            marker.unlink(missing_ok=True)
        else:
            marker, word, extra = self.fake / "curl-argv", "--upload-file", {"FAKE_CURL_SLEEP": "60"}
            (self.fake / "state-tools").write_text("exited/\n", encoding="utf-8")
        proc = subprocess.Popen([BASH, str(SCRIPT), "watch"], env={**self.base, **extra},
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            deadline = time.monotonic() + 30
            while not (marker.exists() and word in marker.read_text(encoding="utf-8")):
                assert time.monotonic() < deadline, "the tick never reached its check"
                time.sleep(0.05)
        finally:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()

    def outbox(self, kind: str = "") -> list[Path]:
        folder = self.data / "monitor" / "outbox"
        return sorted(folder.glob(f"*{kind}.eml")) if folder.exists() else []

    def mail(self) -> list[Path]:
        return sorted(self.fake.glob("mail-*"))

    def calls(self) -> list[str]:
        return (self.fake / "calls").read_text(encoding="utf-8").splitlines()


@pytest.fixture
def watch(first_run, tmp_path) -> Watch:
    path, env = first_run
    return Watch(path, env, tmp_path)


def _mail_settings(watch: Watch, password: str = "secret-pw") -> None:
    for key, value in (("ALERT_SMTP_URL", "smtps://smtp.example.test:465"), ("ALERT_SMTP_USER", "alerts@example.test"),
                       ("ALERT_SMTP_PASSWORD", password), ("ALERT_TO", "lead@example.test")):
        _set_key(watch.env_file, key, value)


@needs_bash
@pytest.mark.parametrize(("ticks", "failing", "passing"), [
    ("F", 0, 0),
    ("FF", 1, 0),
    ("FFF", 1, 0),
    ("FFFP", 1, 1),
    ("PP", 0, 0),
    ("FP", 0, 0),
    ("FPF", 0, 0),
    ("FFPFF", 2, 1),
])
def test_the_watch_mails_on_the_second_failing_tick_and_on_the_first_pass_after(watch, ticks, failing, passing):
    for tick in ticks:
        result = watch.tick(passing=tick == "P")
        assert ("malachi: watch: passing" if tick == "P" else "malachi: watch: check failing") in result.stdout
    assert (len(watch.outbox("failing")), len(watch.outbox("passing"))) == (failing, passing)


@needs_bash
def test_a_failing_message_quotes_the_checks_fail_lines(watch):
    watch.tick(passing=False)
    result = watch.tick(passing=False)
    assert "mail settings blank; sent nothing" in result.stderr
    [message] = watch.outbox("failing")
    text = message.read_text(encoding="utf-8")
    assert "Subject: [genealogy-beta] check failing" in text
    assert "FAIL  tools: exited/" in text and "Failing 2 checks in a row" in text
    assert "malachi: check failed" in text


@needs_bash
def test_two_killed_ticks_send_one_message_from_the_next_and_no_more(watch):
    watch.killed_tick()
    watch.killed_tick()
    assert watch.outbox() == []
    watch.tick(passing=False)
    [message] = watch.outbox("failing")
    assert "stopped before it finished" in message.read_text(encoding="utf-8")
    watch.tick(passing=False)
    watch.tick(passing=False)
    assert len(watch.outbox()) == 1
    watch.tick(passing=True)
    assert len(watch.outbox("passing")) == 1


@needs_bash
def test_a_tick_killed_during_the_send_does_not_mail_twice(watch):
    _mail_settings(watch)
    watch.tick(passing=False)
    watch.killed_tick(during="send")
    watch.tick(passing=False)
    watch.tick(passing=False)
    assert (watch.fake / "curl-argv").read_text(encoding="utf-8").count("--upload-file") == 1
    watch.tick(passing=True)
    [mail] = watch.mail()
    assert "may not have been mailed" in mail.read_text(encoding="utf-8")


@needs_bash
def test_one_killed_tick_then_a_pass_sends_nothing(watch):
    watch.killed_tick()
    watch.tick(passing=True)
    assert watch.outbox() == []
    assert "pending=no" in (watch.data / "monitor" / "state").read_text(encoding="utf-8")


@needs_bash
@pytest.mark.parametrize("email", ["rehearsal@example.test", "a@localhost"])
def test_no_address_reaches_a_message(watch, email):
    _set_key(watch.env_file, "CHECK_EMAIL", email)
    (watch.fake / "signed-in").write_text(REAL_FAILING_LINE.format(email=email) + "\n", encoding="utf-8")
    (watch.fake / "signed-in-status").write_text("1\n", encoding="utf-8")
    watch.tick()
    watch.tick()
    [message] = watch.outbox("failing")
    text = message.read_text(encoding="utf-8")
    assert "no user <email>: they must connect" in text
    assert email not in text and "@" not in text


@needs_bash
@pytest.mark.parametrize("password", ["secret-pw", 'pa"ss\\word'])
def test_the_password_reaches_curl_on_stdin_and_never_argv(watch, password):
    _mail_settings(watch, password)
    watch.tick(passing=False)
    result = watch.tick(passing=False)
    assert 'mailed "check failing"' in result.stdout
    argv = (watch.fake / "curl-argv").read_text(encoding="utf-8")
    assert password not in argv and "secret" not in argv
    assert "--ssl-reqd" in argv.split() and "-K -" in argv
    escaped = password.replace("\\", "\\\\").replace('"', '\\"')
    assert (watch.fake / "curl-stdin").read_text(encoding="utf-8") == f'user = "alerts@example.test:{escaped}"\n'
    [mail] = watch.mail()
    text = mail.read_text(encoding="utf-8")
    assert "To: lead@example.test" in text and "Subject: [genealogy-beta] check failing" in text
    assert re.search(r"^Date: \w{3}, \d\d \w{3} \d{4} \d\d:\d\d:\d\d \+0000$", text, re.M), text
    assert watch.outbox() == [] and not (watch.data / "monitor" / "sending.eml").exists()


@needs_bash
@pytest.mark.parametrize("blank", ALERT_KEYS)
def test_any_blank_mail_setting_writes_the_outbox_and_runs_no_curl(watch, blank):
    _mail_settings(watch)
    text = watch.env_file.read_text(encoding="utf-8")
    watch.env_file.write_text(re.sub(rf"^{blank}=.*$", f"{blank}=", text, flags=re.M), encoding="utf-8")
    watch.tick(passing=False)
    result = watch.tick(passing=False)
    assert "mail settings blank; sent nothing" in result.stderr
    assert len(watch.outbox("failing")) == 1
    assert not (watch.fake / "curl-argv").exists()


@needs_bash
def test_an_address_other_than_check_emails_and_a_bearer_token_are_redacted(watch):
    _set_key(watch.env_file, "CHECK_EMAIL", "rehearsal@example.test")
    (watch.fake / "signed-in").write_text("  FAIL  x: other.person@sub.example.org sent Bearer abc.def-123\n",
                                          encoding="utf-8")
    (watch.fake / "signed-in-status").write_text("1\n", encoding="utf-8")
    watch.tick()
    watch.tick()
    [message] = watch.outbox("failing")
    text = message.read_text(encoding="utf-8")
    assert "x: <email> sent Bearer <token>" in text
    assert "other.person" not in text and "abc.def" not in text


@needs_bash
def test_a_failed_send_goes_to_the_outbox_and_the_recovery_mail_says_so(watch):
    _mail_settings(watch)
    watch.tick(passing=False)
    result = watch.tick(passing=False, FAKE_CURL_STATUS="67")
    assert "curl could not send it" in result.stderr
    assert len(watch.outbox("failing")) == 1
    watch.tick(passing=False)
    assert len(watch.outbox("failing")) == 1
    watch.tick(passing=True)
    [mail] = watch.mail()
    text = mail.read_text(encoding="utf-8")
    assert "check passing again" in text and "may not have been mailed" in text


@needs_bash
def test_a_tick_with_no_stack_does_nothing_and_says_so(first_run):
    path, env = first_run
    result = _run(["watch"], _with_fake_docker(path.parent, env))
    assert result.returncode == 1 and "no stack to watch" in result.stderr
    assert not Path(env["DATA_DIR"]).exists()


@needs_bash
def test_a_tick_writes_nothing_in_the_clone(watch):
    def status() -> str:
        return subprocess.run(["git", "-C", str(ROOT), "status", "--porcelain", "--untracked-files=all"],
                              capture_output=True, text=True, encoding="utf-8", check=True).stdout
    before = status()
    watch.tick(passing=False)
    watch.tick(passing=False)
    assert status() == before


@needs_bash
def test_saved_logs_split_by_utc_day_and_resume_from_the_last_line(watch):
    (watch.fake / "logs-web").write_text("2026-12-01T23:59:59.000000001Z a\n2026-12-02T00:00:01.000000002Z b\n",
                                         encoding="utf-8")
    assert watch.run("down").returncode == 0
    logs = watch.data / "logs" / "web"
    assert (logs / "2026-12-01.log").read_text(encoding="utf-8") == "2026-12-01T23:59:59.000000001Z a\n"
    assert (logs / "2026-12-02.log").read_text(encoding="utf-8") == "2026-12-02T00:00:01.000000002Z b\n"
    assert (logs / ".since").read_text(encoding="utf-8") == "2026-12-02T00:00:01.000000002Z\n"
    assert "logs --timestamps id-web" in watch.calls()
    assert watch.run("down").returncode == 0
    assert "logs --timestamps --since 2026-12-02T00:00:01.000000002Z id-web" in watch.calls()


@needs_bash
def test_a_line_with_no_timestamp_goes_to_todays_file(watch):
    (watch.fake / "logs-tools").write_text("no stamp here\n", encoding="utf-8")
    assert watch.run("down").returncode == 0
    today = time.strftime("%Y-%m-%d", time.gmtime())
    assert (watch.data / "logs" / "tools" / f"{today}.log").read_text(encoding="utf-8") == "no stamp here\n"
    assert not (watch.data / "logs" / "tools" / ".since").exists()


@needs_bash
def test_saved_logs_older_than_fourteen_days_are_deleted(watch):
    logs = watch.data / "logs" / "web"
    logs.mkdir(parents=True)
    old, fresh = logs / "2026-01-01.log", logs / "2026-11-30.log"
    for file, days in ((old, 20), (fresh, 1)):
        file.write_text("x\n", encoding="utf-8")
        stamp = time.time() - days * 86400
        os.utime(file, (stamp, stamp))
    assert watch.run("down").returncode == 0
    assert not old.exists() and fresh.exists()


def _order(calls: list[str], *ends: str) -> list[int]:
    return [next(i for i, c in enumerate(calls) if c.endswith(end)) for end in ends]


@needs_bash
def test_up_saves_the_old_logs_after_the_build_and_before_the_recreate(watch):
    result = watch.run("up")
    assert result.returncode == 0, result.stderr
    build, logs, up = _order(watch.calls(), " build migrate web tools", "logs --timestamps id-web", " up -d web tools")
    assert build < logs < up


@needs_bash
@pytest.mark.parametrize("command", ["down", "wipe"])
def test_down_and_wipe_stop_save_then_remove(watch, command):
    result = watch.run(command, CONFIRM="yes")
    assert result.returncode == 0, result.stderr
    stop, logs, down = _order(watch.calls(), " stop web tools", "logs --timestamps id-tools", " down --remove-orphans")
    assert stop < logs < down
    if command == "wipe":
        assert f"{watch.data}/logs" in result.stdout.splitlines()[-1]


@needs_bash
def test_down_before_any_up_creates_nothing_and_up_still_works(first_run):
    path, env = first_run
    fake_env = _with_fake_docker(path.parent, env)
    assert _run(["down"], fake_env).returncode == 0
    assert not Path(env["DATA_DIR"]).exists()
    result = _run(["up"], {**fake_env, "EDGE": "off"})
    assert result.returncode == 0, result.stderr


@needs_bash
def test_watch_install_refuses_anything_but_linux(watch):
    result = watch.run("watch-install", FAKE_UNAME="Darwin", FAKE_LINGER="yes")
    assert result.returncode == 1 and "Linux only" in result.stderr
    assert not (watch.fake / "systemctl").exists()


@needs_bash
def test_watch_install_without_lingering_prints_the_line_and_installs_nothing(watch, tmp_path):
    result = watch.run("watch-install", FAKE_LINGER="no")
    assert result.returncode == 1
    assert "  sudo loginctl enable-linger lead\n" in result.stderr
    assert not (tmp_path / "xdg").exists() and not (watch.fake / "systemctl").exists()


@needs_bash
def test_watch_install_writes_the_units_and_starts_the_timer_and_remove_undoes_it(watch, tmp_path):
    result = watch.run("watch-install", FAKE_LINGER="yes")
    assert result.returncode == 0, result.stderr
    units = tmp_path / "xdg" / "systemd" / "user"
    service = (units / "genealogy-beta-watch.service").read_text(encoding="utf-8")
    timer = (units / "genealogy-beta-watch.timer").read_text(encoding="utf-8")
    assert f'-C "{ROOT}" --no-print-directory malachi-watch PUBLIC=1' in service
    assert f'"MALACHI_ENV={watch.env_file}" "MALACHI_PROJECT=genealogy-beta"' in service
    assert 'Environment="PATH=' in service and "TimeoutStartSec=15min" in service
    assert "Type=oneshot" in service
    assert "OnUnitActiveSec=5min" in timer and "WantedBy=timers.target" in timer
    systemctl = (watch.fake / "systemctl").read_text(encoding="utf-8").splitlines()
    assert systemctl == ["--user daemon-reload", "--user enable --now genealogy-beta-watch.timer"]

    result = watch.run("watch-remove")
    assert result.returncode == 0, result.stderr
    assert list(units.iterdir()) == []
    assert (watch.fake / "systemctl").read_text(encoding="utf-8").splitlines()[2:] == [
        "--user disable --now genealogy-beta-watch.timer", "--user daemon-reload"]


@needs_bash
def test_a_unit_path_with_systemd_specials_is_escaped(watch, tmp_path):
    odd = tmp_path / "100% $HOME"
    odd.mkdir()
    env_file = odd / "env"
    shutil.copy(watch.env_file, env_file)
    env_file.chmod(0o600)
    result = watch.run("watch-install", FAKE_LINGER="yes", MALACHI_ENV=str(env_file))
    assert result.returncode == 0, result.stderr
    service = (tmp_path / "xdg" / "systemd" / "user" / "genealogy-beta-watch.service").read_text(encoding="utf-8")
    assert f'"MALACHI_ENV={tmp_path}/100%% $$HOME/env"' in service


# Comments and quoted strings out, in one left-to-right pass, so an apostrophe inside double
# quotes does not open a string. What is left is code.
def _shell_code(text: str) -> str:
    out: list[str] = []
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if ch == "\\":
            out.append("  ")
            i += 2
        elif ch == "'":
            end = text.find("'", i + 1)
            end = n if end < 0 else end
            out.append(" " * (end + 1 - i))
            i = end + 1
        elif ch == '"':
            j = i + 1
            while j < n and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
            out.append(" " * (j + 1 - i))
            i = j + 1
        elif ch == "#" and (i == 0 or text[i - 1] in " \t\n;"):
            end = text.find("\n", i)
            i = n if end < 0 else end
        else:
            out.append(ch)
            i += 1
    return "".join(out)


SUDO_COMMAND = re.compile(r"\bsudo\b")


def sudo_violations(text: str) -> list[str]:
    return [m.group(0).strip() for m in SUDO_COMMAND.finditer(_shell_code(text))]


def test_malachi_sh_runs_no_sudo():
    """The installer prints the one root command for the lead; it never runs one."""
    assert sudo_violations(SCRIPT.read_text(encoding="utf-8")) == []


@pytest.mark.parametrize("planted", [
    "  sudo systemctl --user daemon-reload\n",
    "linger=$(sudo loginctl show-user lead)\n",
    "true && sudo loginctl enable-linger lead\n",
    "x=1; sudo true\n",
    "true | sudo tee /etc/x\n",
    "if sudo true; then :; fi\n",
    "x=`sudo true`\n",
    "command sudo true\n",
])
def test_the_sudo_rule_fails_a_planted_command(planted):
    assert sudo_violations(SCRIPT.read_text(encoding="utf-8") + planted), planted


@pytest.mark.parametrize("legitimate", [
    "printf '  sudo loginctl enable-linger %s\\n' \"$who\"\n",
    "# sudo loginctl enable-linger lead\n",
    "echo \"run sudo loginctl, it's yours\"\n",
    "pseudo_thing=1\n",
])
def test_the_sudo_rule_passes_a_mention(legitimate):
    assert sudo_violations(SCRIPT.read_text(encoding="utf-8") + legitimate) == [], legitimate
