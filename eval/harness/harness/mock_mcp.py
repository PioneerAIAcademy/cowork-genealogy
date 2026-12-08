"""In-process mock MCP server for unit-test harness per spec §15.

Builds a claude_agent_sdk SDK MCP server from a fixture manifest. The server's
tools dispatch via `args` predicate matching (every fixture declares its
expected args); calls that match no fixture return a structured
`fixture_not_found` error so the run log can flag missing coverage.

Tool responses are JSON-encoded into a single text content block — the SDK's
contract for tool results.

## Live tools

Some MCP tools are deterministic functions of local workspace state — their
return value depends on what the skill just wrote. `project_create` retries,
through the anonymous Places API, any place its read left without a
`standard_place`; the mock gives the compiled resolver an empty table, so it
stays offline and every such place resolves to null. Canning their response as
a fixture would be dishonest: a fixture can't reflect the actual file content
the skill produced.

LIVE_TOOLS lists these by bare tool name. Each entry in LIVE_TOOLS is
registered unconditionally (not gated on fixture presence) and its handler
invokes the real implementation rather than fixture-matching. Its call-log
entry uses `matched.kind = "live"` so the covered-call gate and warning
logic treat it the same as a fixture-matched call.

Current live tools:
- validate_research_schema: calls the compiled TS validator against the
  workspace path, so the result reflects the actual files the skill wrote.
- research_append: calls the compiled TS tool to append/update an entry in a
  research.json section (the post-migration write path for skills like
  record-extraction, person-evidence, hypothesis-tracking). It
  validates-before-persist and enforces supersede-not-delete, so its result
  reflects the actual file the skill produced — a fixture cannot. Without it
  registered live, the migrated skills' write calls return `fixture_not_found`
  and the model silently fails to persist (it analyzes in text but never
  writes), which the validators and judge then grade as a write failure.
- tree_edit: calls the compiled TS tool to ADD facts, names, persons,
  relationships, and sources on tree.gedcomx.json (single op or a batched
  `ops` array; additive ops only — the correction/removal ops live in
  tree_correct). Like research_append it validates-before-persist against the
  actual workspace files, so its result reflects what the skill wrote — a
  fixture cannot. Without it registered live, record-extraction (and any skill
  that writes tree stubs/sources) gets `fixture_not_found` on every tree_edit
  call and either fails to persist or thrashes retrying an unavailable tool
  until it hits the wall-clock cap.
- tree_correct: the correction/removal half of the tree_edit split — calls the
  compiled TS tool to update facts/names/persons/sources in place or remove a
  fact/relationship (update_fact, update_name, update_person, update_source,
  remove). Same batched-op / validate-before-persist semantics as tree_edit;
  same live-registration rationale. Kept as a separate tool so a skill's
  allowed-tools can grant additions without granting identity rewrites (the
  record-extractor authority split).
- person_quality: runs the compiled tool's no-network resolution step against
  the workspace tree. A person with no FamilySearch link gets the tool's real
  answer; one that resolves to a FamilySearch id gets the test's fixture keyed on
  that id, or a refusal naming the missing fixture.
- project_context: calls the compiled TS tool to project the workspace's
  research.json + tree.gedcomx.json into the compact read-only shape the
  record-extractor agent consumes instead of reading project files. A
  deterministic function of workspace state — a canned fixture cannot
  honestly reflect what the skill just wrote.
- research_query: same rationale as project_context — a read-only projection
  over the workspace's own research.json, so a fixture could only drift from
  what the skill just wrote. Registered live when search-records and the
  research orchestrator were pointed at it in place of whole-file Reads;
  without it, a skill that follows that instruction hits an uncovered tool
  call and grades badly for doing the right thing.
- sidecar_read: a paged read of one sidecar text file under the workspace's
  own `evaluations/`, `uploads/` or `results/` — deterministic in workspace
  state like research_query, so a fixture could only drift from what was
  actually written. gps-mentor reads a prior verdict body through it, and a
  full-text caller one hit's transcript from a `fulltext_search` sidecar via
  `results/<file>#<hit id>` (or the hit list via `results/<file>#hits`).
- timeline_build: runs the compiled tool against the workspace, so the person
  timeline it writes is computed from the links the run actually made. Its
  Places lookups are answered from the test's own `place_search` fixtures
  (`_make_timeline_build_handler`); a place no fixture matches resolves to null,
  and the handler never makes a request.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import warnings
from pathlib import Path
from typing import Any

from claude_agent_sdk import create_sdk_mcp_server, tool

from harness.fixtures import build_manifest, load_fixtures, matches
from harness.instrument import LIVE_TOOLS, CatalogUnavailable, load_tool_catalog, node_module_url

# Bare tool names that are always registered as live handlers rather than
# fixture-backed mocks. Declared in `harness.instrument`, which the stdlib-only
# `check_runlogs.py` fingerprints them from; see this module's docstring for why.

# Path to the compiled MCP server build output, used by live tool handlers.
_REPO_ROOT = Path(__file__).resolve().parents[3]
_MCP_BUILD = _REPO_ROOT / "packages" / "engine" / "mcp-server" / "build"

# Tools whose returned `{"ok": false}` means the call could not do what was asked.
#
# The production dispatch (`src/server.ts`, shared by the stdio and HTTP
# entrypoints) marks these `isError` via
# `writerToolResult`; this harness shells out to the compiled tools directly and
# never goes through that dispatch, so without this mirror a failed write would
# read as an error in production and a SUCCESS in every unit eval run.
#
# This is `OK_FALSE_IS_FAILURE` from `src/tool-result.ts` intersected with
# LIVE_TOOLS — the ones that are not live here have no handler to mirror. The
# drift lint in tests/unit/test_mock_mcp.py pins that intersection, so a new
# tool added on the TypeScript side fails here rather than silently going
# unmirrored. The project writers left the server, and with them this set's
# other members; their live handlers here are no longer marked.
#
# `merge_warnings` is deliberately absent: its `ok: false` is a dry-run verdict
# about a merge, not the tool failing. Marking it would tell the agent a working
# preview had crashed.
OK_FALSE_IS_FAILURE_LIVE: set[str] = {
    # Its `ok: false` means the requested correction could not be applied (an
    # impossible date, a doubleYear inconsistent with the year, a quakerMonth
    # ordinal out of range, or julianToGregorianDay before 1582-10-15) - a real
    # failure the agent must see as one, not a verdict like merge_warnings' dry run.
    "convert_calendar",
    # Its `ok: false` means malformed input (a bad count, year or date). Impossible
    # counts are an `ok: true` answer carrying `conflicts`, not a failure.
    "census_children_gap",
    # Its `ok: false` means the requested URL could not be built (an unsupported
    # site, a missing baseUrl on digital_newspaper_archive, or no attributes at
    # all) - a real failure, not a verdict about the search's subject.
    "build_external_search_url",
}


def _tool_envelope(tool_name: str, response: dict[str, Any]) -> dict[str, Any]:
    """The MCP content envelope, with `is_error` set on a returned failure.

    The SDK maps an `"is_error"` key to the `isError` the model sees. Gated on
    BOTH the tool name and `ok is False`: gating on the name alone would flag
    successes (every one of these returns `ok: true` when it works), and gating
    on `ok` alone would flip `merge_warnings`, which shares the compiled-tool
    builder and whose `ok: false` is a legitimate answer.

    `reason == "no_project"` is exempt, mirroring `writerToolResult` in
    `src/tool-result.ts`: the user is not in a research project, so nothing was
    asked of a project that exists. Without this mirror the unit tier would show
    an error where production shows an answer.
    """
    envelope: dict[str, Any] = {
        "content": [{"type": "text", "text": json.dumps(response)}]
    }
    if (
        tool_name in OK_FALSE_IS_FAILURE_LIVE
        and response.get("ok") is False
        and response.get("reason") != "no_project"
    ):
        envelope["is_error"] = True
    return envelope


# Last-resort input schema for a tool that is neither in the compiled build
# nor given an explicit fixture-provided input_schema (e.g. an aspirational
# tool that has fixtures but no .ts source yet). Lets the LLM pass any args.
# Read-only — the SDK treats an advertised inputSchema as a validation
# descriptor and never mutates it.
_PERMISSIVE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {},
    "additionalProperties": True,
}


# Node-subprocess timeout budgets (seconds). The default is the fast/graceful
# path used by the catalog probe, which degrades to permissive schemas on a
# trip rather than misleading anyone. The LONG budget covers every path that
# does real workspace file I/O — the live writer/validator tools and the
# search-staging bridge — where a trip is indistinguishable from a rejected
# write and gets graded down (#2025).
#
# Sizing: 2x the observed trip point (30s under 8-way concurrency; 0 trips in
# the 839 later calls at 30s, so the margin over a legitimate slow call is
# small — 41-op batches finished under 30s). NOT sized against a per-skill
# floor: this raise is global, and the tightest unit test caps wall-clock at
# 120s (tree-edit's match tests), with a 300s default when omitted. 60s keeps
# >=60s of recovery headroom on even that tightest test, so a genuinely hung
# call still fails-and-lets-the-model-recover inside the budget rather than
# consuming all of it — which a 120s node cap on a 120s test would not.
NODE_EVAL_TIMEOUT_DEFAULT = 30
NODE_EVAL_TIMEOUT_LONG = 60

#: Matches ``subprocess.TimeoutExpired.__str__`` ("Command '...' timed out after
#: N seconds") and ONLY that. A tripped node subprocess in a live tool lands in
#: that tool's ``{ok: false, errors: [...]}`` via the handler's
#: ``except Exception``, so ``orchestrator._build_warnings`` scans a recorded
#: live-tool response for this pattern to surface the flake as a warning (#2025).
#: The ``seconds`` anchor is load-bearing: the engine's ``fetchWithTimeout``
#: throws ``Request to <url> timed out after 30000ms.`` on a real upstream
#: timeout, which a network-calling live tool would fold into the same
#: ``{ok: false}`` shape — a bare ``"timed out after"`` marker would then excuse
#: a genuine FamilySearch failure as a harness flake. Python says seconds, JS
#: says ms; the anchor separates them.
NODE_EVAL_TIMEOUT_PATTERN = re.compile(r"timed out after [\d.]+ seconds")


#: Preloaded into every node subprocess under ``run_tests.py --store pg`` (U15):
#: it installs a PgS3ProjectStore-backed store, so the live tools read and write
#: Postgres + S3 instead of the workspace directory.
PG_STORE_PRELUDE = Path(__file__).resolve().parent / "pg_store_prelude.mjs"


def _store_import_args() -> list[str]:
    """``["--import", <prelude>]`` when the run is on the Postgres store, else ``[]``.

    Keyed on ``PROTO_STORE=pg``, which ``run_tests.py --store pg`` sets in the
    harness process (and its node children) after checking the stack's
    variables. A file URL, so a Windows drive-letter path loads too.
    """
    if os.environ.get("PROTO_STORE") != "pg":
        return []
    return ["--import", PG_STORE_PRELUDE.as_uri()]


def seed_pg_workspace(workspace: Path) -> None:
    """Under ``--store pg``, write a freshly built workspace into its Postgres
    project before the agent runs; a no-op on the file store.

    The prelude seeds a workspace on its first store call, so this is that call,
    made at a known moment: every file the harness staged is in the project, and
    nothing the agent writes later with its own Write tool is (on the hosted path
    no such file reaches the store either). Raises with node's stderr on failure,
    because a run whose seed failed would grade a store that holds nothing.
    """
    if os.environ.get("PROTO_STORE") != "pg":
        return
    ps_js = _MCP_BUILD / "store" / "project-store.js"
    posix = str(ps_js).replace("\\", "/").replace("'", "\\'")
    url = ("file:///" + posix) if sys.platform == "win32" else posix
    ws = str(workspace).replace("\\", "/").replace("'", "\\'")
    script = (
        f"import {{ getProjectStore }} from '{url}';"
        f" const c = await getProjectStore().classifyProject('{ws}');"
        " process.stdout.write(JSON.stringify({ c }));"
    )
    proc = _run_node_eval(script, timeout=NODE_EVAL_TIMEOUT_LONG)
    if proc.returncode != 0 or not proc.stdout.strip():
        raise RuntimeError(
            f"--store pg: seeding the workspace into Postgres failed: "
            f"{(proc.stderr or 'no output').strip()[:1000]}"
        )


def pg_store_faults(workspace: Path) -> list[dict[str, str]]:
    """The store faults the prelude recorded for `workspace` under
    ``--store pg`` (``HARNESS_PG_FAULT_LOG``, one JSON line each); [] on the
    file store or when there were none.

    Read from every node process the test spawned — the live tools and the
    mock-side staging and scoring pipelines alike, which swallow their own
    failures — so a fault there reaches the run log instead of surfacing a step
    later as "nothing staged" read as model wobble.
    """
    log = os.environ.get("HARNESS_PG_FAULT_LOG")
    if os.environ.get("PROTO_STORE") != "pg" or not log:
        return []
    try:
        lines = Path(log).read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    want = os.path.realpath(workspace)
    out: list[dict[str, str]] = []
    for line in lines:
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(entry, dict) and os.path.realpath(str(entry.get("dir", ""))) == want:
            out.append({"op": str(entry.get("op", "")), "message": str(entry.get("message", ""))})
    return out


def _run_node_eval(
    script: str,
    input_str: str | None = None,
    timeout: int = NODE_EVAL_TIMEOUT_DEFAULT,
    *,
    store: bool = True,
) -> subprocess.CompletedProcess[str]:
    """Run a Node ESM ``--eval`` script and return the completed process.

    The single choke point for every ``node --input-type=module --eval``
    invocation in this file (every call site but the catalog probe raises its
    timeout to ``NODE_EVAL_TIMEOUT_LONG``; three
    separate code-review passes flagged the hand-duplicated ``subprocess.run(...,
    capture_output=True, text=True, encoding="utf-8", timeout=...)`` shape).
    ``encoding="utf-8"`` is load-bearing, not cosmetic: without it, ``text=True``
    decodes with the platform default -- cp1252 on Windows -- and crashes on
    any non-ASCII byte Node writes to stdout (issue #1399 follow-on). Callers
    keep their own try/except and response-shaping, which differ per tool;
    only the subprocess invocation itself is shared.

    ``store=False`` omits the ``--import`` store prelude. A script that touches
    no project state does not need it, and under ``--store pg`` loading it means
    building a Postgres pool and an S3 client per invocation
    (``pg_store_prelude.mjs`` calls ``createPgS3Backend``). Worse, that prelude
    THROWS when ``HARNESS_PG_RUN`` or the ``PROTO_*`` env is incomplete, which
    would turn a pure check into a per-call failure. Pure checks pass
    ``store=False``; anything that reads or writes the workspace must not.
    """
    return subprocess.run(
        ["node", *(_store_import_args() if store else []),
         "--input-type=module", "--eval", script],
        input=input_str,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=timeout,
    )


def _node_module_url(p: Path | str) -> str:
    """A compiled module's path as a Node ESM import specifier; the one copy
    lives in `harness.instrument`."""
    return node_module_url(p)


_build_tool_catalog_cache: dict[str, dict[str, Any]] | None = None


def _load_build_tool_catalog() -> dict[str, dict[str, Any]]:
    """Load ``{tool_name: {"description", "inputSchema"}}`` from the compiled
    MCP server build (``allToolSchemas`` in ``build/tool-schemas.js``) — the
    single source of truth for the tool list production advertises.

    This is what both the fixture-backed and live mock tools use to advertise
    production-identical descriptions and input schemas, replacing two
    hand-maintained mirrors that had drifted: the per-live-tool input schemas
    (``research_append`` once lacked ``ops``) and the fixture fallback that
    left tools with no schema at all (the match-tool fixtures, so the model
    probed with ``{}`` and was graded down for the harness-induced retries —
    rx_007/008).

    Importing the aggregate resolves the engine's ``node_modules``, which is a
    guaranteed prerequisite of every eval run (the Makefile's ``$(ENGINE_BUILD)``
    depends on ``$(ENGINE_DEPS)``, and ``run_tests.py``'s build-fresh gate aborts
    a stale/missing build). Returns ``{}`` on any failure so the mock degrades
    to permissive schemas / stub descriptions rather than aborting the run.

    Cached at module level so ``node`` is spawned once per process, not once
    per test — but only a successful catalog is cached. A transient failure
    (a slow disk tripping the timeout, a stray decode error) must not poison
    every remaining test in the process with permissive schemas; it retries
    node on the next call instead. The returned structures are treated as
    read-only.
    """
    global _build_tool_catalog_cache
    if _build_tool_catalog_cache is not None:
        return _build_tool_catalog_cache
    catalog = _load_build_tool_catalog_uncached()
    if catalog:
        _build_tool_catalog_cache = catalog
    return catalog


def _load_build_tool_catalog_uncached() -> dict[str, dict[str, Any]]:
    """The shared strict loader, mapped back to this module's `{}`-on-failure
    contract. A stale build still loads here; only the CI gate requires fresh."""
    try:
        return load_tool_catalog(_MCP_BUILD, run=_run_node_eval)
    except CatalogUnavailable:
        return {}

# The search tools whose production response carries `query: echoQuery(input)`
# (record-search.ts, fulltext-search.ts). person_search echoes too but is
# served live, never from a fixture here.
ECHOING_SEARCH_TOOLS: frozenset[str] = frozenset({"record_search", "fulltext_search"})


def echo_query(args: dict[str, Any]) -> dict[str, Any]:
    """Every argument the call sent — `echoQuery`'s semantics
    (`src/utils/search-helpers.ts`). It drops only `undefined`, which a JSON
    call cannot carry: an omitted argument is absent here, and one sent as
    `null` is kept, exactly as production keeps it."""
    return dict(args)


# Verbatim copy of RANKING_SKIPPED_NOTE in
# packages/engine/mcp-server/src/tools/record-search.ts. The two cannot share a
# definition — one is TypeScript on the host, the other Python in the harness —
# so grep RANKING_SKIPPED_NOTE to find both copies when editing either.
RANKING_SKIPPED_NOTE = (
    "No `subjectId`, so match-score ranking and marriage jurisdiction hints did "
    "not run. Pass the searched tree person as `subjectId`. Omit it only for a "
    "broad survey or a person not yet in the tree."
)

#: Verbatim copy of START_PROJECT_RULE and NO_PROJECT_REFUSAL in
#: packages/engine/mcp-server/src/utils/project-io.ts. tests/unit/test_mock_mcp.py pins
#: the words. The gate below is still the old stack's, which refused a call with no
#: project at all; the engine's gate now refuses only a projectPath that holds none.
START_PROJECT_RULE = (
    "This server keeps no research project and cannot start one, so nothing from this call "
    "was saved. A tool whose projectPath is optional runs without it."
)
NO_PROJECT_REFUSAL = f"No project: {START_PROJECT_RULE}"

#: A harness unit test of one handler's own behaviour turns the gate off; nothing else does.
PROJECT_GATE_ENABLED = True

#: Mirrors PROJECT_EXEMPT_TOOLS in src/utils/project-gate.ts: the tools that run with no project.
PROJECT_EXEMPT_TOOLS = frozenset(
    {"project_create", "project_list", "project_context", "project_exists", "login", "logout", "auth_status", "tree_gaps"}
)

def _is_project(workspace: Path | None) -> bool:
    """Production's `classifyProjectPath`: a folder holding either project file."""
    return workspace is not None and (
        (workspace / "research.json").exists() or (workspace / "tree.gedcomx.json").exists()
    )

def _fixture_is_nil(response: dict[str, Any]) -> bool:
    """Whether a fixture response represents a genuinely nil search.

    Mirrors the production gate: an empty `results` AND a zero upstream total.
    `record_search` reports that total as `totalMatches` and `fulltext_search` as
    `totalResults`; a fixture that
    omits its total is treated as 0, since a canned response with no total claims
    no matches. Keyed on the total because `results` is the post-`mapEntry` set in
    production, and a page that fails mapping empties it while the total does not.
    """
    if response.get("results"):
        return False
    for key in ("totalMatches", "totalResults"):
        total = response.get(key)
        if isinstance(total, (int, float)) and total > 0:
            return False
    return True


# `surnameVariantHints` (issue #3054): the abbreviated forms of a -datter/-dotter
# patronymic, which the real record_search adds to a search that did not find
# its subject. The whole rule — trigger, field list and content — is the
# engine's `surnameVariantHints`, run out of the compiled build inside a node
# process this file already spawns for the call, so the agent sees what
# production would send for the arguments it actually used, and no fixture
# carries a hand-written copy to drift. One case gates in Python: a nil search
# with no projectPath, which spawns no process today, spawns one only when
# `_fixture_is_nil` holds. That predicate treats a fixture with no
# `totalMatches` as nil where production (whose total is always a number) would
# not; the compiled function re-checks `totalMatches === 0` itself, so such a
# fixture simply gets no hint.
SURNAME_VARIANT_HINTS_KEY = "surnameVariantHints"
_SURNAME_HINTS_JS = _MCP_BUILD / "utils" / "surname-variant-hints.js"

# What record_search adds to an answer to say how to search next:
# `patronymicSearch`, `childSurname`, `childrenSearch` and `census`. Computed by the compiled
# `searchAdvice` from the call's own arguments and the answer's counts, so no
# fixture carries a copy.
_SEARCH_ADVICE_JS = _MCP_BUILD / "utils" / "search-advice.js"

_UNKNOWN_ARGS_JS = _MCP_BUILD / "utils" / "unknown-args.js"

#: Compiled modules already warned about, so a missing build says so once per
#: process rather than once per call. Keyed on the path, so a second module
#: still gets its own warning.
_warned_missing_modules: set[Path] = set()


def _compiled_module_present(path: Path, consequence: str) -> bool:
    """Whether the build carries `path`. Warns ONCE per module when it does not,
    naming what the caller will do instead, and returns False.

    Shared by every compiled-module bridge in this file (CLAUDE.md "Code reuse":
    two near-duplicates is the signal to consolidate). Each bridge used to carry
    its own `_warned_no_*_module` global and its own copy of this exists/warn/
    return-False shape, so a change to the build path — the `--import` store
    prelude, say — had to be made in every copy.

    `consequence` completes "…; <consequence>", and is what makes the warning
    actionable: a harness fault must never read as the model behaving.
    """
    if path.exists():
        return True
    if path not in _warned_missing_modules:
        _warned_missing_modules.add(path)
        warnings.warn(
            f"{path} is missing — rebuild packages/engine/mcp-server; {consequence}",
            stacklevel=2,
        )
    return False


def _surname_hints_module_present() -> bool:
    """A build older than #3054 serves every nil with no hint, which reads as the
    model ignoring one."""
    return _compiled_module_present(
        _SURNAME_HINTS_JS,
        "record_search responses will carry no surnameVariantHints",
    )


def _unknown_args_module_present() -> bool:
    """Fails OPEN by decision (#3947, review-ready 2026-10-30): one broken node
    install would otherwise abort every suite. `run_tests.py`'s build-fresh gate
    already refuses a stale build for real runs, so this path is reached only by
    a developer running pytest against an unbuilt tree."""
    return _compiled_module_present(
        _UNKNOWN_ARGS_JS,
        "mock tool calls will NOT be checked for non-parameter arguments",
    )


def _reject_unknown_args(tool_name: str, args: Any) -> str | None:
    """production's refusal for `args` keys that are not parameters of
    `tool_name`, or None when every key is one.

    Calls the COMPILED `rejectUnknownArgs` (`build/utils/unknown-args.js`), the
    same function `server.ts` runs at dispatch. The key check is never
    re-implemented in Python and `ACCEPTED_ALIASES` is never copied here — the
    lead's 2026-10-29 ruling bars both, because a second implementation is a
    second thing to drift.

    One node call per MCP call (~0.23 s, measured 2026-10-30). A Python
    pre-filter on key membership would cut that, and is the re-implementation
    the ruling bars.

    Node failure fails OPEN with a warning, for the reason in
    `_unknown_args_module_present`.
    """
    if not _unknown_args_module_present():
        return None
    script = (
        f"import {{ rejectUnknownArgs }} from '{_node_module_url(_UNKNOWN_ARGS_JS)}';"
        " import { readFileSync } from 'node:fs';"
        " const input = JSON.parse(readFileSync(0, 'utf-8'));"
        " process.stdout.write(JSON.stringify("
        " { refusal: rejectUnknownArgs(input.tool, input.args) ?? null }));"
    )
    try:
        # DEFAULT, not LONG: `rejectUnknownArgs` is a pure function over two
        # arguments — no network, no file I/O, no store. LONG (60s) exists for
        # writers that may wait on a real backend; using it here would make a
        # hung node cost 60s on EVERY call rather than 30.
        proc = _run_node_eval(
            script,
            json.dumps({"tool": tool_name, "args": args}),
            timeout=NODE_EVAL_TIMEOUT_DEFAULT,
            # `rejectUnknownArgs` reads no project state, so the store prelude is
            # pure cost here — and under `--store pg` it is a Postgres pool and an
            # S3 client per argument check, on a prelude that throws when the
            # PROTO_* env is incomplete.
            store=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(proc.stderr.strip() or f"exit {proc.returncode}")
        return json.loads(proc.stdout).get("refusal")
    except (subprocess.SubprocessError, OSError, ValueError, RuntimeError) as e:
        warnings.warn(
            f"unknown-argument guard failed for {tool_name} ({e}); the call was "
            "NOT checked. A harness fault must not read as the model behaving.",
            stacklevel=2,
        )
        return None


def _guard_unknown_args(
    tool_name: str, handler, call_log: list[dict[str, Any]], workspace: Path | None = None
):
    """Wrap `handler` so a non-parameter argument is refused before it runs.

    WHY AT REGISTRATION, NOT INSIDE THE HANDLER. `tools_by_name[name].handler(...)`
    is what the pytest suite calls directly, so a check placed inside a fixture
    handler leaves that whole path unguarded — and the harness's own tests are
    exactly where a stray key is most likely to be written.

    WHY THE MODEL'S OWN `args`, NEVER THE POST-INJECTION COPY. The compiled-tool
    handlers add `projectPath` themselves (`_make_compiled_tool_handler` does
    `input_obj = dict(args)` and injects into the copy). `project_list` and
    `convert_calendar` do not declare `projectPath`, so a check run after that
    injection would refuse every call to those two.

    On a refusal the handler does NOT run, and the envelope is the one
    `server.ts` returns for the same refusal.
    """

    async def guarded(args, _name=tool_name, _handler=handler, _log=call_log):
        refusal = _reject_unknown_args(_name, args)
        # The project gate runs after the argument check, as in server.ts: every tool
        # outside PROJECT_EXEMPT_TOOLS refuses a call that names no project, or whose
        # folder holds none. The model's own `projectPath` is what counts.
        if (
            refusal is None
            and PROJECT_GATE_ENABLED
            and _name not in PROJECT_EXEMPT_TOOLS
            and workspace is not None
            and not (isinstance(args, dict) and str(args.get("projectPath") or "").strip() and _is_project(workspace))
        ):
            refusal = NO_PROJECT_REFUSAL
        if refusal is None:
            return await _handler(args)
        response = {"error": refusal}
        _log.append(
            {
                "tool": f"mcp__genealogy__{_name}",
                "args": dict(args) if isinstance(args, dict) else args,
                "expected_args": None,
                "matched": {"kind": "unknown_args_refused", "index": None},
                "response_fixture": None,
                "response": response,
            }
        )
        return {
            "content": [{"type": "text", "text": json.dumps(response)}],
            "is_error": True,
        }

    return guarded


def _surname_variant_hints(args: dict[str, Any], response: dict[str, Any]) -> dict[str, Any] | None:
    """The hint for a nil `record_search` with no projectPath — the one path that
    spawns no node process of its own. None when it does not apply or node fails
    (with a warning: a harness fault must not look like the model ignoring it)."""
    if not _surname_hints_module_present():
        return None
    script = (
        f"import {{ surnameVariantHints }} from '{_node_module_url(_SURNAME_HINTS_JS)}';"
        " import { readFileSync } from 'node:fs';"
        " const input = JSON.parse(readFileSync(0, 'utf-8'));"
        " process.stdout.write(JSON.stringify("
        " { hint: surnameVariantHints(input.args, input.response) ?? null }));"
    )
    try:
        proc = _run_node_eval(
            script,
            json.dumps({"args": args, "response": response}),
            timeout=NODE_EVAL_TIMEOUT_LONG,
        )
        return json.loads(proc.stdout.strip()).get("hint")
    except Exception as exc:  # noqa: BLE001 — advisory, never fails the call
        warnings.warn(f"mock record_search could not compute surnameVariantHints ({exc})", stacklevel=2)
        return None


#: `FULLTEXT_ADVICE_KEYS` in `utils/fulltext-advice.ts`, in serialization order.
FULLTEXT_ADVICE_KEYS: tuple[str, ...] = ("nameFieldRetry", "tooManyResults", "wordListRead")


def _search_advice(args: dict[str, Any], response: dict[str, Any]) -> list[tuple[str, Any]]:
    """Production's `searchAdvice` for a `record_search` call, as (key, value)
    pairs in the order production serializes them before `results`. Empty when
    nothing applies, the build predates it, or node fails (with a warning: a
    harness fault must not look like the model ignoring the advice)."""
    if not _compiled_module_present(_SEARCH_ADVICE_JS, "record_search responses will carry no search advice"):
        return []
    script = (
        f"import {{ searchAdvice, SEARCH_ADVICE_KEYS }} from '{_node_module_url(_SEARCH_ADVICE_JS)}';"
        " import { readFileSync } from 'node:fs';"
        " const input = JSON.parse(readFileSync(0, 'utf-8'));"
        " const advice = searchAdvice(input.args, input.counts);"
        " process.stdout.write(JSON.stringify("
        " SEARCH_ADVICE_KEYS.filter((k) => advice[k]).map((k) => [k, advice[k]])));"
    )
    try:
        counts = {"totalMatches": response.get("totalMatches"), "ranked": response.get("ranked")}
        proc = _run_node_eval(
            script, json.dumps({"args": args, "counts": counts}), timeout=NODE_EVAL_TIMEOUT_DEFAULT, store=False
        )
        if proc.returncode != 0:
            raise RuntimeError(proc.stderr.strip() or f"exit {proc.returncode}")
        return [(k, v) for k, v in json.loads(proc.stdout.strip())]
    except (subprocess.SubprocessError, OSError, ValueError, RuntimeError) as exc:
        warnings.warn(f"mock record_search could not compute its search advice ({exc})", stacklevel=2)
        return []


def _call_compiled_pure(
    module: str, export: str, args: list[Any], *, consequence: str, fallback: Any
) -> Any:
    """`export(...args)` from the compiled `<_MCP_BUILD>/<module>`, for a pure
    function of its arguments: no network, no file I/O, no store, so DEFAULT
    timeout and no store prelude, same reasoning as `_reject_unknown_args`.

    The shared bridge for a canned fixture that production would have passed
    through a pure exported function (CLAUDE.md, "Code reuse"): the rule runs
    out of the build, never as a Python restatement. `module` resolves against
    `_MCP_BUILD` at call time. Returns `fallback`, with a warning naming
    `consequence`, when the build lacks the module or node fails — a harness
    fault must not read as the model behaving.
    """
    js = _MCP_BUILD / module
    if not _compiled_module_present(js, consequence):
        return fallback
    script = (
        f"import {{ {export} }} from '{_node_module_url(js)}';"
        " import { readFileSync } from 'node:fs';"
        " const args = JSON.parse(readFileSync(0, 'utf-8'));"
        f" process.stdout.write(JSON.stringify({export}(...args)));"
    )
    try:
        proc = _run_node_eval(
            script,
            json.dumps(args),
            timeout=NODE_EVAL_TIMEOUT_DEFAULT,
            store=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(proc.stderr.strip() or f"exit {proc.returncode}")
        return json.loads(proc.stdout)
    except (subprocess.SubprocessError, OSError, ValueError, RuntimeError) as e:
        warnings.warn(f"compiled {export} failed in node ({e}); {consequence}", stacklevel=3)
        return fallback


def _rank_external_links(
    args: dict[str, Any], response: dict[str, Any], stored_rows: list[dict[str, Any]] | None
) -> dict[str, Any]:
    """Production's `recordType` ranking of `external_links_search`'s inline
    `results[]`, through the compiled `rankExternalLinks`. Reorders the served
    rows only: none is added or dropped, and `stored_rows` is read only for each
    row's upstream `record_type`, by url. A call with no `recordType` is served
    exactly as the fixture holds it, with no node call. A fixture with no
    `stored_rows` has no upstream record types, so it ranks on `linkText` alone.
    A build predating the ranking, or a node failure, serves fixture order, with
    a warning."""
    record_type = args.get("recordType")
    results = response.get("results")
    if not isinstance(record_type, str) or not record_type.strip() or not isinstance(results, list):
        return response
    def url_key(url: Any) -> str:
        # A stored row and a served row name one collection with or without a trailing slash.
        return url.rstrip("/") if isinstance(url, str) else ""

    types_by_url: dict[str, list[str]] = {}
    for row in stored_rows or []:
        if isinstance(row, dict) and isinstance(row.get("url"), str) and isinstance(row.get("record_type"), str):
            types_by_url.setdefault(url_key(row["url"]), []).append(row["record_type"])
    view = [
        {
            "linkText": r.get("linkText", "") if isinstance(r, dict) else "",
            "recordTypes": types_by_url.get(url_key(r.get("url")), []) if isinstance(r, dict) else [],
            "startYear": r.get("startYear") if isinstance(r, dict) else None,
            "endYear": r.get("endYear") if isinstance(r, dict) else None,
        }
        for r in results
    ]
    opts: dict[str, Any] = {"recordType": record_type}
    for key in ("startYear", "endYear"):
        try:
            if args.get(key) is not None:
                opts[key] = int(args[key])
        except (TypeError, ValueError):
            pass
    order = _call_compiled_pure(
        "utils/external-links-rank.js",
        "rankExternalLinks",
        [view, opts],
        consequence="external_links_search results are served in fixture order, unranked",
        fallback=None,
    )
    if not isinstance(order, list) or sorted(order) != list(range(len(results))):
        return response
    return {**response, "results": [results[i] for i in order]}


def _filter_searchable_volumes(response: dict[str, Any]) -> dict[str, Any]:
    """Production's `omitSearchable` post-processing (#4414), applied to a
    canned `volume_search` fixture exactly as `volumeSearchTool` applies it to
    its own computed page — before `fitToBudget` — through the compiled
    `filterSearchableVolumes`. A build predating #4414, or a node failure,
    serves the fixture unfiltered, with a warning."""
    return _call_compiled_pure(
        "tools/volume-search.js",
        "filterSearchableVolumes",
        [response],
        consequence="volume_search responses will NOT have omitSearchable applied",
        fallback=response,
    )


def _compact_wiki_search(response: dict[str, Any], include_text: Any) -> dict[str, Any]:
    """Production's wiki_search answer (#4417) from a canned fixture in the
    server's shape: references by default, cleaned and capped text with
    `includeText`, through the compiled `compactWikiSearchAnswer`, keyed on the
    call's own `includeText` exactly as the tool reads it (`=== true`). Fails
    OPEN: no build, or a node failure, serves the fixture unchanged with a
    warning."""
    return _call_compiled_pure(
        "tools/wiki-search.js",
        "compactWikiSearchAnswer",
        [response, include_text is True],
        consequence="wiki_search fixtures are served unchanged, with chunk_text and rank",
        fallback=response,
    )


def _attach_film_for_year(response: dict[str, Any], film_year: Any) -> dict[str, Any]:
    """Production's `filmForYear` (#4721) on a canned `catalog_search` answer,
    through the compiled `attachFilmForYear`. Fails OPEN: no build, or a node
    failure, serves the fixture unchanged with a warning."""
    return _call_compiled_pure(
        "tools/catalog-search.js",
        "attachFilmForYear",
        [response, film_year],
        consequence="catalog_search fixtures are served without filmForYear",
        fallback=response,
    )


def _place_before_results(response: dict[str, Any], key: str) -> dict[str, Any]:
    """`response` with `key` moved immediately before `results` — where the real
    record_search serializes `surnameVariantHints`, after the pre-`results` notes."""
    value = response[key]
    reordered: dict[str, Any] = {}
    for k, v in response.items():
        if k == key:
            continue
        if k == "results":
            reordered[key] = value
        reordered[k] = v
    reordered.setdefault(key, value)
    return reordered


# Compaction the real search tool applies to its INLINE results, per tool: on
# every answer for a tool in COMPACTS_UNSTAGED, otherwise only once its results
# are staged. Both are exported from the compiled build so this harness
# runs the production function rather than a Python restatement of it: a mock
# that hands the agent a field production strips grades tool-usage and triage
# against a shape production never sends (#1826, #2009 — both now covered by
# the compactors below, not by a Python mirror).
_STAGED_COMPACTORS: dict[str, str] = {
    "record_search": "compactStagedRecordSearch",
    "fulltext_search": "compactStagedFulltextSearch",
}

#: Search tools whose compactor production runs on every answer, staged or not
#: (record-search.ts, fulltext-search.ts), so an answer with no `projectPath` is
#: compacted too.
COMPACTS_UNSTAGED: frozenset[str] = frozenset({"record_search", "fulltext_search"})


def _compact_unstaged_search(tool_name: str, response: dict[str, Any]) -> dict[str, Any]:
    """Run the tool's compiled compactor on an answer that staged nothing.

    Returns the response untouched, with a warning, when the build is absent or
    node fails: the agent then sees the full fixture, which is a harness fault,
    not a failed call.
    """
    compactor = _STAGED_COMPACTORS[tool_name]
    compactor_js = _MCP_BUILD / "utils" / "staged-compaction.js"
    if not compactor_js.exists():
        warnings.warn(f"mock {tool_name} compaction skipped: no engine build at {_MCP_BUILD}", stacklevel=2)
        return response
    script = (
        f"import {{ {compactor} }} from '{_node_module_url(compactor_js)}';"
        " import { readFileSync } from 'node:fs';"
        " const response = JSON.parse(readFileSync(0, 'utf-8'));"
        f" {compactor}(response);"
        " process.stdout.write(JSON.stringify(response));"
    )
    try:
        proc = _run_node_eval(script, json.dumps(response), timeout=NODE_EVAL_TIMEOUT_LONG, store=False)
        out = proc.stdout.strip()
        if proc.returncode != 0 or not out:
            warnings.warn(f"mock {tool_name} compaction printed nothing: {proc.stderr[:300]}", stacklevel=2)
            return response
        return json.loads(out)
    except Exception as exc:  # noqa: BLE001 — a harness fault degrades, never fails the call
        warnings.warn(f"mock {tool_name} compaction failed in node ({exc})", stacklevel=2)
        return response


BIRTH_RANGES_KEY = "birthRanges"

_RECORD_EXTRACT_JS = _MCP_BUILD / "utils" / "record-extract.js"


def _record_birth_ranges(response: dict[str, Any]) -> dict[str, str] | None:
    """`birthRanges` for a canned record_read: persona id -> the birth range its
    indexed age implies, from the compiled `birthRangesFor` (#4127) so the mock
    cannot drift from production. None when no persona has one, the fixture
    carries no `indexFields`, or node fails (with a warning)."""
    index_fields = response.get("indexFields")
    if not (isinstance(index_fields, dict) and index_fields) or not _RECORD_EXTRACT_JS.exists():
        return None
    gedcomx = {k: v for k, v in response.items() if k not in ("indexFields", "staged", "imageArk", BIRTH_RANGES_KEY)}
    script = (
        f"import {{ birthRangesFor }} from '{_node_module_url(_RECORD_EXTRACT_JS)}';"
        " import { readFileSync } from 'node:fs';"
        " const input = JSON.parse(readFileSync(0, 'utf-8'));"
        " process.stdout.write(JSON.stringify({ r: birthRangesFor(input.gedcomx, input.indexFields) ?? null }));"
    )
    try:
        proc = _run_node_eval(
            script,
            json.dumps({"gedcomx": gedcomx, "indexFields": index_fields}),
            timeout=NODE_EVAL_TIMEOUT_LONG,
        )
        return json.loads(proc.stdout.strip()).get("r")
    except Exception as exc:  # noqa: BLE001 — a harness fault must not look like the model ignoring it
        warnings.warn(f"mock record_read could not compute birthRanges ({exc})", stacklevel=2)
        return None


#: The compiled function production's server applies to every `record_read`
#: answer at the MCP boundary (#4415).
_RECORD_READ_COMPACTOR = "compactRecordReadAnswer"


def _compact_record_read(response: dict[str, Any], record_id: str) -> dict[str, Any]:
    """Run the compiled `compactRecordReadAnswer` on a served `record_read`.

    `record_id` is the agent's call `recordId`, never the fixture's
    `args.recordId`, which carries the `~` predicate prefix. Applied after
    staging, so the staged sidecar keeps the full document, as production's
    does. Returns the response untouched, with a warning, when the build is
    absent or node fails.
    """
    compactor_js = _MCP_BUILD / "utils" / "staged-compaction.js"
    if not compactor_js.exists():
        warnings.warn(f"mock record_read compaction skipped: no engine build at {_MCP_BUILD}", stacklevel=2)
        return response
    script = (
        f"import {{ {_RECORD_READ_COMPACTOR} }} from '{_node_module_url(compactor_js)}';"
        " import { readFileSync } from 'node:fs';"
        " const input = JSON.parse(readFileSync(0, 'utf-8'));"
        f" process.stdout.write(JSON.stringify({_RECORD_READ_COMPACTOR}(input.response, input.recordId)));"
    )
    try:
        proc = _run_node_eval(
            script,
            json.dumps({"response": response, "recordId": record_id}),
            timeout=NODE_EVAL_TIMEOUT_LONG,
            store=False,
        )
        out = proc.stdout.strip()
        if proc.returncode != 0 or not out:
            warnings.warn(f"mock record_read compaction printed nothing: {proc.stderr[:300]}", stacklevel=2)
            return response
        return json.loads(out)
    except Exception as exc:  # noqa: BLE001 — a harness fault degrades, never fails the call
        warnings.warn(f"mock record_read compaction failed in node ({exc})", stacklevel=2)
        return response


def _trim_person_read(response: dict[str, Any]) -> dict[str, Any]:
    """Trim a canned full `person_read` to the model-facing answer (#4384).

    Runs the COMPILED `trimPersonReadForModel`, so every fixture is cut exactly
    as production cuts its answer. Returns the response untrimmed, with a
    warning, when node or the build is unavailable: a harness fault, never a
    production shape.
    """
    person_read_js = _MCP_BUILD / "tools" / "person-read.js"
    if not person_read_js.exists():
        _warn_untrimmed(f"no engine build at {person_read_js}")
        return response
    url = _node_module_url(person_read_js)
    script = (
        f"import {{ trimPersonReadForModel }} from '{url}';"
        " import { readFileSync } from 'node:fs';"
        " const r = JSON.parse(readFileSync(0, 'utf-8'));"
        " process.stdout.write(JSON.stringify(trimPersonReadForModel(r)));"
    )
    try:
        proc = _run_node_eval(script, json.dumps(response), timeout=NODE_EVAL_TIMEOUT_LONG)
        out = proc.stdout.strip()
        if proc.returncode != 0 or not out:
            _warn_untrimmed(f"node exited {proc.returncode}: {proc.stderr.strip()[:200]}")
            return response
        parsed = json.loads(out)
        if not isinstance(parsed, dict) or not isinstance(parsed.get("persons"), list):
            _warn_untrimmed("the trim returned no `persons`")
            return response
        return parsed
    except Exception as e:
        _warn_untrimmed(f"{type(e).__name__}: {e}")
        return response


def _label_collection_rows(response: dict[str, Any]) -> dict[str, Any]:
    """Mark each canned `collections_search` row browse-only where production
    would, from the COMPILED `collectionAvailability` (a name-searchable row
    carries no `availability`, as in production). A fixture row carries no
    image count, so the person count alone decides, as for a stored row with no
    label. A row that already has one keeps it. On a harness fault the response
    goes back unlabelled, with a warning."""
    js = _MCP_BUILD / "utils" / "collection-availability.js"
    if not js.exists():
        warnings.warn(f"mock collections_search rows unlabelled: no engine build at {js}", stacklevel=2)
        return response
    url = _node_module_url(js)
    script = (
        f"import {{ collectionAvailability }} from '{url}';"
        " import { readFileSync } from 'node:fs';"
        " const r = JSON.parse(readFileSync(0, 'utf-8'));"
        " for (const row of r.results ?? []) {"
        "   if (row && typeof row === 'object' && row.availability === undefined) {"
        "     if (collectionAvailability(row.personCount, row.imageCount) === 'browse-only') row.availability = 'browse-only';"
        "   }"
        " }"
        " process.stdout.write(JSON.stringify(r));"
    )
    try:
        proc = _run_node_eval(script, json.dumps(response), timeout=NODE_EVAL_TIMEOUT_LONG, store=False)
        out = proc.stdout.strip()
        if proc.returncode != 0 or not out:
            warnings.warn(f"mock collections_search rows unlabelled: node exited {proc.returncode}", stacklevel=2)
            return response
        parsed = json.loads(out)
        return parsed if isinstance(parsed, dict) else response
    except Exception as e:
        warnings.warn(f"mock collections_search rows unlabelled: {type(e).__name__}: {e}", stacklevel=2)
        return response


def _warn_untrimmed(why: str) -> None:
    warnings.warn(
        f"mock person_read could not be trimmed ({why}); the response goes back in the "
        "full shape production no longer returns, so results for this call are not "
        "comparable to production",
        stacklevel=2,
    )


def create_mock_server(
    fixture_names: list[str],
    fixtures_dir: Path,
    *,
    workspace: Path | None = None,
    tool_descriptions: dict[str, str] | None = None,
):
    """Build the in-process MCP server and return (server_config, call_log, tools_by_name).

    Call log accumulates {"tool", "args", "expected_args", "matched",
    "response_fixture", "response"} dicts as the SDK invokes the mock
    tools. `expected_args` is the matched fixture's declared `args`
    block (null when no fixture matched). The caller is responsible
    for assembling tool_calls into the run log.

    tools_by_name maps the bare tool name (e.g. "wikipedia_search") to the
    SdkMcpTool object. Tests can invoke `tools_by_name[name].handler(args)`
    directly without going through the SDK transport.

    `workspace` is the per-test tempdir. Required for live tools that need
    to read workspace files (e.g. validate_research_schema). When None,
    live tools are still registered but return an error response.
    """
    fixtures = load_fixtures(fixture_names, fixtures_dir)
    manifest = build_manifest(fixtures)
    # Production tool metadata (descriptions + input schemas) pulled from the
    # compiled build — the single source of truth (eval/production parity).
    build_catalog = _load_build_tool_catalog()
    # Real production descriptions when available; fall back to a generic stub
    # per-tool below. Callers may pass an explicit map (e.g., tests) to
    # override the catalog lookup.
    if tool_descriptions is None:
        tool_descriptions = {
            name: meta["description"]
            for name, meta in build_catalog.items()
            if meta.get("description")
        }
    call_log: list[dict[str, Any]] = []

    # `record_search` now ranks host-side when given a `subjectId`, returning the
    # result inline as `ranked` — the model makes no separate rank call in the
    # normal flow. The corpus already carries per-test `rank-search-matches-*`
    # fixtures, tuned to each test's intent, so the mock composes the two rather
    # than requiring every record-search fixture to be rewritten with a `ranked`
    # block. Composition (not duplication) is also the only shape that works:
    # one record-search fixture is shared by tests that want DIFFERENT rankings
    # (record-search-1850-census-flynn pairs with both -flynn-census and
    # -flynn-collection-mismatch), which an inline block could not express.
    # Fixtures are loaded per test, so the right ranking is the one this test
    # declared. Same class of simulation as the staging block below: mirror what
    # the real tool does internally.
    rank_predicated = list((manifest.get("rank_search_matches") or {}).get("predicated") or [])

    tools = []
    for tool_name, bucket in manifest.items():
        if tool_name == "person_quality":
            continue  # served by _make_person_quality_handler below
        predicated = list(bucket["predicated"])
        is_error_flags = list(bucket.get("is_error") or [False] * len(predicated))
        # Input schema precedence: the compiled production schema wins (the
        # single source of truth), so fixture-backed tools advertise exactly
        # what production does. A fixture-provided input_schema is honored only
        # for tools absent from the build (aspirational tools with fixtures but
        # no .ts source yet); a permissive shape is the last resort.
        input_schema = (
            (build_catalog.get(tool_name) or {}).get("inputSchema")
            or bucket.get("input_schema")
            or _PERMISSIVE_SCHEMA
        )

        stored_rows_by_source = dict(bucket.get("stored_rows") or {})

        # Capture loop variables via default args so closures bind by value.
        async def handler(
            args,
            _predicated=predicated,
            _is_error=is_error_flags,
            _name=tool_name,
            _workspace=workspace,
            _rank_predicated=rank_predicated,
            _stored_rows=stored_rows_by_source,
        ):
            entry: dict[str, Any] = {
                "tool": f"mcp__genealogy__{_name}",
                "args": dict(args),
                "expected_args": None,
                "matched": {"kind": "none", "index": None},
                "response_fixture": None,
            }

            response: dict[str, Any] | None = None
            source_name: str | None = None
            for i, (predicate, resp, src) in enumerate(_predicated):
                if matches(predicate, args):
                    entry["matched"] = {"kind": "predicate", "index": i}
                    entry["expected_args"] = dict(predicate)
                    response = resp
                    source_name = src
                    break

            if response is None:
                response = {
                    "error": "fixture_not_found",
                    "tool": _name,
                    "message": (
                        f"No fixture matched call to {_name}. "
                        "Add a fixture for this argument shape."
                    ),
                }

            # Production ranks the served rows for a known `recordType`.
            if _name == "external_links_search" and "error" not in response:
                response = _rank_external_links(args, response, _stored_rows.get(source_name))

            # Production's collections_search labels every row's availability.
            if (
                _name == "collections_search"
                and "error" not in response
                and isinstance(response.get("results"), list)
            ):
                response = _label_collection_rows(response)

            # Production's person_read answers, and stages, the model-facing trim
            # of the full read (#4384). A fixture holds the full read, which
            # project_create's stand-in keeps reading from the manifest.
            if (
                _name == "person_read"
                and "error" not in response
                and isinstance(response.get("persons"), list)
            ):
                response = _trim_person_read(response)

            # Production's fulltext_search adds `facets` only when the call sent
            # `includeFacets` (`if (input.includeFacets && data.facets)`,
            # fulltext-search.ts), and stages after, so neither the reply nor the
            # sidecar carries them otherwise. A fixture's canned `facets` served to
            # a call that never asked handed the agent partition ids it could not
            # have seen, and it scoped to one (#3973).
            if (
                _name == "fulltext_search"
                and isinstance(response, dict)
                and "facets" in response
                and not args.get("includeFacets")
            ):
                response = {k: v for k, v in response.items() if k != "facets"}

            # Production's volume_search applies `omitSearchable` to its own
            # computed page before fitToBudget (#4414); call the same compiled
            # filter on a canned fixture, keyed on the call's OWN args, never
            # the fixture's recorded predicate -- the fixture itself stays
            # unfiltered for a call that doesn't ask.
            if (
                _name == "volume_search"
                and isinstance(response, dict)
                and "error" not in response
                and args.get("omitSearchable")
            ):
                response = _filter_searchable_volumes(response)

            # Production's wiki_search returns references unless the call asks for
            # text (#4417); the fixture carries the server's answer, so the compiled
            # compactor shapes it, keyed on the call's own `includeText`.
            if (
                _name == "wiki_search"
                and isinstance(response, dict)
                and "error" not in response
            ):
                response = _compact_wiki_search(response, args.get("includeText"))

            # Production's catalog_search adds `filmForYear` to each hit when the
            # call names a `filmYear`; the compiled function adds it here.
            if (
                _name == "catalog_search"
                and isinstance(response, dict)
                and "error" not in response
                and args.get("filmYear") is not None
            ):
                response = _attach_film_for_year(response, args.get("filmYear"))

            # Production's record_search and fulltext_search return (and stage)
            # `query: echoQuery(input)` — every argument the call sent — while a
            # fixture carries whatever query it was recorded with, and a
            # predicate matches only a subset of the args. Echo the args, so the
            # staged payload is the ground truth research_log_append checks an
            # explicit query against, and the query it defaults from.
            if (
                _name in ECHOING_SEARCH_TOOLS
                and isinstance(response, dict)
                and "error" not in response
            ):
                response = {**response, "query": echo_query(args)}

            # Production compacts every search answer with results and adds
            # `surnameVariantHints` to a nil record_search, both by calling the
            # compiled build, so the agent is graded on the shape production sends.
            if (
                _name in COMPACTS_UNSTAGED
                and isinstance(response, dict)
                and "error" not in response
                and isinstance(response.get("results"), list)
                and response.get("results")
            ):
                response = _compact_unstaged_search(_name, response)
            if (
                _name == "record_search"
                and isinstance(response, dict)
                and "error" not in response
                and _fixture_is_nil(response)
            ):
                _surname_hint = _surname_variant_hints(dict(args), response)
                if _surname_hint:
                    response = {**response, SURNAME_VARIANT_HINTS_KEY: _surname_hint}

            # Production returns `birthRanges` on every record_read (#4127). Computed
            # by the compiled helper from the fixture's `indexFields`, never written
            # into a fixture, and added before staging so the staged gedcomx stays
            # without it.
            if _name == "record_read" and "error" not in response and isinstance(response.get("persons"), list):
                _ranges = _record_birth_ranges(response)
                if _ranges:
                    response = {**response, BIRTH_RANGES_KEY: _ranges}

            # Production never returns `indexFields` inline. Stripped after
            # `_record_birth_ranges`, which reads them (#4127).
            if _name == "record_read" and isinstance(response, dict) and "indexFields" in response:
                response = {k: v for k, v in response.items() if k != "indexFields"}

            # Production's server compacts every record_read answer at the MCP
            # boundary (#4415): after staging, so the sidecar stays full, and with
            # the agent's own `recordId`. The extraction_append records map below
            # is in-process in production and stays full.
            if (
                _name == "record_read"
                and isinstance(response, dict)
                and "error" not in response
                and isinstance(response.get("persons"), list)
            ):
                response = _compact_record_read(response, str(args.get("recordId") or ""))

            # When the caller gave a
            # projectPath but named no subject, the real record_search says so
            # instead of silently doing nothing. Mirrored here for the same
            # reason `ranked` is — a skill graded against the mock has to see
            # the response production would send it, or the nudge is untestable.
            #
            # `"projectPath" in args` (not truthiness) and `not subjectId`
            # (truthiness) reproduce the real gate exactly; the two differ on
            # purpose. Inserted BEFORE `results`, which is load-bearing: results
            # is the largest field, so a trailing one is what a size bound drops
            # first. Both the text and the ordering are pinned by
            # tests/tools/record-search.test.ts.
            if (
                _name == "record_search"
                and "projectPath" in args
                and not args.get("subjectId")
                and "error" not in response
            ):
                reordered = {}
                for _key, _value in response.items():
                    if _key == "results":
                        reordered["rankingSkipped"] = RANKING_SKIPPED_NOTE
                    reordered[_key] = _value
                reordered.setdefault("rankingSkipped", RANKING_SKIPPED_NOTE)
                response = reordered

            # The search advice, as production adds it: each key before `results`.
            if _name == "record_search" and isinstance(response, dict) and "error" not in response:
                for _advice_key, _advice in _search_advice(dict(args), response):
                    response = _place_before_results({**response, _advice_key: _advice}, _advice_key)

            # `fulltext_search`'s advice, from the same compiled function the tool
            # runs. Gated here on the totals and the spelling it can fire on, so
            # most calls spawn no node process.
            if _name == "fulltext_search" and isinstance(response, dict) and "error" not in response:
                _total = response.get("totalResults", 0)
                _spelled = any(
                    isinstance(args.get(_k), str) and not args[_k].isascii()
                    for _k in ("keywords", "name")
                )
                if _spelled or (isinstance(_total, (int, float)) and (_total == 0 or _total > 500)):
                    _ft_advice = _call_compiled_pure(
                        "utils/fulltext-advice.js",
                        "fulltextAdvice",
                        [dict(args), _total],
                        consequence="fulltext_search responses will carry no search advice",
                        fallback={},
                    )
                    for _advice_key in FULLTEXT_ADVICE_KEYS:
                        if _ft_advice.get(_advice_key):
                            response = _place_before_results(
                                {**response, _advice_key: _ft_advice[_advice_key]}, _advice_key
                            )

            # tree_gaps sets each hole's `question` with the compiled
            # `withQuestions`, so a canned hole carries the question production
            # would send and no fixture holds a copy.
            if (
                _name == "tree_gaps"
                and isinstance(response, dict)
                and "error" not in response
                and isinstance(response.get("gaps"), list)
                and response["gaps"]
            ):
                response = {
                    **response,
                    "gaps": _call_compiled_pure(
                        "utils/tree-gap-question.js",
                        "withQuestions",
                        [response["gaps"]],
                        consequence="tree_gaps holes will carry no `question`",
                        fallback=response["gaps"],
                    ),
                }

            # Production serializes surnameVariantHints immediately before
            # `results`, after the pre-`results` notes and the advice above —
            # placed last so the order matches.
            if isinstance(response, dict) and SURNAME_VARIANT_HINTS_KEY in response:
                response = _place_before_results(response, SURNAME_VARIANT_HINTS_KEY)

            entry["response"] = response
            entry["response_fixture"] = source_name
            call_log.append(entry)
            envelope: dict[str, Any] = {
                "content": [
                    {"type": "text", "text": json.dumps(response)},
                ],
            }
            # A fixture marked `is_error` stands for a THROWN tool error, which
            # production's catch arms return with `isError: true` beside `{error}`.
            if entry["matched"]["kind"] == "predicate" and _is_error[entry["matched"]["index"]]:
                envelope["is_error"] = True
            return envelope

        # Prefer the production description; fall back to a generic stub
        # if the tool is not in the catalog (e.g., aspirational tools
        # like `fulltext_search` that have fixtures but no .ts source yet).
        description = tool_descriptions.get(
            tool_name, f"Mock {tool_name} — fixture-backed."
        )
        decorated = tool(tool_name, description, input_schema)(
            _guard_unknown_args(tool_name, handler, call_log, workspace)
        )
        tools.append(decorated)

    # --- Live tools ---------------------------------------------------------
    # Each live tool calls the real implementation rather than matching a
    # fixture predicate.
    #
    # A tool the TEST declared a fixture for keeps its canned response and is
    # skipped here. Registering both would define the same tool name twice and
    # the second would shadow the first. Two tools are in both sets today:
    # `person_warnings`, which the check-warnings suite drives from tuned
    # fixtures covering specific tag combinations while every other suite wants
    # the real computation over its own workspace tree, and `project_list`, whose
    # hosted answers the research suite serves from fixtures. Ordering matters and is the
    # reason this is a skip rather than a precedence rule -- fixtures are
    # registered above, so the test's own declaration wins.
    fixture_backed = set(manifest.keys())
    for live_tool_name in sorted(LIVE_TOOLS - fixture_backed - {"person_quality"}):
        live_handler = _make_live_handler(
            live_tool_name, workspace, call_log, manifest,
            place_predicated=list((manifest.get("place_search") or {}).get("predicated") or []),
        )
        description = tool_descriptions.get(
            live_tool_name, f"Live {live_tool_name} — calls real implementation."
        )
        # Same source as fixture tools: the compiled production schema. Every
        # live tool has a .ts source, so it is always in the build; the
        # permissive fallback only guards a missing/failed build.
        input_schema = (
            (build_catalog.get(live_tool_name) or {}).get("inputSchema")
            or _PERMISSIVE_SCHEMA
        )
        decorated = tool(live_tool_name, description, input_schema)(
            _guard_unknown_args(live_tool_name, live_handler, call_log, workspace)
        )
        tools.append(decorated)

    # person_quality: one handler whether or not the test declared fixtures — it
    # needs both the real resolution step and the test's fixtures keyed on the
    # FamilySearch id that step finds.
    pq_handler = _make_person_quality_handler(
        workspace,
        call_log,
        list((manifest.get("person_quality") or {}).get("predicated") or []),
    )
    tools.append(
        tool(
            "person_quality",
            tool_descriptions.get("person_quality", "person_quality — resolves then scores."),
            (build_catalog.get("person_quality") or {}).get("inputSchema") or _PERMISSIVE_SCHEMA,
        )(_guard_unknown_args("person_quality", pq_handler, call_log, workspace))
    )

    # show_project: production adds it for a connector caller only, so only a hosted
    # test advertises it.
    hosted_paths = _hosted_store(manifest or {})
    show_schema = _load_show_project_schema() if hosted_paths is not None else None
    if show_schema is not None and hosted_paths is not None:
        tools.append(
            tool("show_project", show_schema["description"], show_schema["inputSchema"])(
                _make_show_project_handler(show_schema["inputSchema"], set(hosted_paths), call_log)
            )
        )

    server = create_sdk_mcp_server(name="genealogy", version="1.0.0", tools=tools)
    tools_by_name = {t.name: t for t in tools}
    return server, call_log, tools_by_name


_show_project_schema_cache: dict[str, Any] | None = None


def _load_show_project_schema() -> dict[str, Any] | None:
    """`show_project`'s description and input schema from the compiled
    `connectorProjectViewSchemas` (`build/tools/project-view.js`), or None when the
    build cannot be read. Cached once it loads."""
    global _show_project_schema_cache
    if _show_project_schema_cache is not None:
        return _show_project_schema_cache
    module = _MCP_BUILD / "tools" / "project-view.js"
    script = (
        f"import {{ connectorProjectViewSchemas }} from '{_node_module_url(module)}';"
        " const s = connectorProjectViewSchemas.find((x) => x.name === 'show_project');"
        " process.stdout.write(JSON.stringify(s ? { description: s.description, inputSchema: s.inputSchema } : null));"
    )
    try:
        loaded = json.loads(_run_node_eval(script, store=False).stdout or "null")
    except Exception:
        return None
    if isinstance(loaded, dict) and isinstance(loaded.get("inputSchema"), dict):
        _show_project_schema_cache = loaded
        return loaded
    return None


_PICK_FROM_PROJECT_LIST = "Call project_list and pass one of its projectPath values."


def show_project_answer(schema: dict[str, Any], args: dict[str, Any], paths: set[str]) -> tuple[str, bool]:
    """`showProject`'s text and whether it is an error, for the checks it makes before
    it draws (`src/tools/project-view.ts`, `connectorProjectView`): an unknown argument,
    `show` and `page` outside their lists, an id argument that is not a string, and a
    `projectPath` that is missing or not one the hosted store answers for."""
    props = schema.get("properties") or {}
    unknown = [k for k in args if k not in props]
    if unknown:
        return f"show_project has no argument {', '.join(unknown)}. It takes: {', '.join(props)}.", True
    for name in ("show", "page"):
        allowed = (props.get(name) or {}).get("enum") or []
        if (name == "show" or name in args) and args.get(name) not in allowed:
            return f"{name} must be one of: {', '.join(allowed)}.", True
    for name in ("questionId", "logId", "personId", "planItemId", "sourceId"):
        if name in args and not isinstance(args[name], str):
            return f"{name} must be a string.", True
    if "projectPath" not in args:
        return f"This call named no project. {_PICK_FROM_PROJECT_LIST}", True
    if args["projectPath"] not in paths:
        return f"No project is saved at this projectPath. {_PICK_FROM_PROJECT_LIST}", True
    return f"The researcher sees the {args['show']} card; do not restate it.", False


def _make_show_project_handler(schema: dict[str, Any], paths: set[str], call_log: list[dict[str, Any]]):
    async def handler(args: dict[str, Any]) -> dict[str, Any]:
        text, is_error = show_project_answer(schema, dict(args), paths)
        call_log.append({
            "tool": "mcp__genealogy__show_project",
            "args": dict(args),
            "expected_args": None,
            "matched": {"kind": "live", "index": None},
            "response_fixture": "live:show_project",
            "response": {"text": text, "isError": is_error},
        })
        envelope: dict[str, Any] = {"content": [{"type": "text", "text": text}]}
        if is_error:
            envelope["is_error"] = True
        return envelope

    return handler


#: Tools served by `_make_compiled_tool_handler`: tool name -> (compiled file
#: under build/tools/, exported function). The generic handler injects the
#: workspace as `projectPath`; a tool that reads no projectPath
#: (convert_calendar) ignores the inert extra key. A tool whose projectPath is
#: OPTIONAL is in `_OPTIONAL_PROJECT_PATH_TOOLS` instead and is only rebased.
#: extraction_append's lane restriction (issue #695) lives inside its export,
#: so calling it directly here — bypassing index.ts — still enforces the lane.
_COMPILED_TOOLS: dict[str, tuple[str, str]] = {
    "tree_edit": ("tree-edit.js", "treeEdit"),
    "tree_correct": ("tree-correct.js", "treeCorrect"),
    "materialize_facts": ("materialize-facts.js", "materializeFacts"),
    "merge_warnings": ("merge-warnings.js", "mergeWarnings"),
    "merge_tree_persons": ("merge-tree-persons.js", "mergeTreePersons"),
    "person_warnings": ("person-warnings.js", "personWarningsTool"),
    "project_context": ("project-context.js", "projectContext"),
    "project_exists": ("project-exists.js", "projectExists"),
    "research_query": ("research-query.js", "researchQuery"),
    "tree_query": ("tree-query.js", "treeQuery"),
    "convert_calendar": ("convert-calendar.js", "convertCalendar"),
    "census_children_gap": ("census-children-gap.js", "censusChildrenGapTool"),
    "build_external_search_url": ("build-external-search-url.js", "buildExternalSearchUrlTool"),
    "sidecar_read": ("sidecar-read.js", "sidecarRead"),
    "get_name_variants": ("name-variants.js", "getNameVariants"),
    # Takes no input: called as `projectList()` (`_COMPILED_TOOLS_WITHOUT_INPUT`).
    "project_list": ("project-list.js", "projectList"),
}

#: Compiled tools whose `projectPath` the harness never adds for the model:
#: given one, `build_external_search_url` also writes the in-flight hand-off
#: log entry (unless `awaitingCapture: false`), and the project gate refuses a
#: call without one. Injecting it here would hide that refusal. These get the `person_quality` treatment: a projectPath the agent sent
#: is rebased onto the workspace, and none is added.
_OPTIONAL_PROJECT_PATH_TOOLS: frozenset[str] = frozenset({"build_external_search_url"})

#: Compiled tools whose exported function takes a `Principal` as its last
#: argument. CLAUDE.md requires every credential read to take one explicitly, so
#: a tool that gains a network path gains this parameter — and because the
#: handler script below is built from a Python f-string, no typechecker catches
#: the mismatch. A tool missing from this set calls with one argument and its
#: `principal` arrives `undefined`.
_COMPILED_TOOLS_WITH_PRINCIPAL: frozenset[str] = frozenset({"project_context", "person_warnings"})

#: Compiled tools that take no input, so a principal would be their only argument.
_COMPILED_TOOLS_WITHOUT_INPUT: frozenset[str] = frozenset({"project_list"})

#: Extra JS arguments appended after `input` (and LOCAL) for a compiled tool.
#: `person_warnings` gets a place resolver that resolves nothing, so its
#: birthplace-distance check never makes a network call and never fires here
#: (lead ruling on issue #1962, 2026-09-27).
_COMPILED_TOOL_EXTRA_ARGS: dict[str, str] = {
    "person_warnings": "{ placeCoords: async () => null }",
}


def _make_live_handler(
    tool_name: str,
    workspace: Path | None,
    call_log: list[dict[str, Any]],
    manifest: dict[str, Any] | None = None,
    place_predicated: list | None = None,
):
    """Return an async handler for a live tool."""
    if tool_name == "extraction_append":
        return _make_extraction_append_handler(workspace, call_log, manifest or {})
    if tool_name == "project_create":
        return _make_project_create_handler(workspace, call_log, manifest or {})
    if tool_name == "validate_research_schema":
        return _make_validate_handler(workspace, call_log)
    if tool_name == "research_append":
        return _make_research_append_handler(workspace, call_log)
    if tool_name == "evaluation_append":
        return _make_evaluation_append_handler(workspace, call_log)
    if tool_name == "timeline_build":
        return _make_timeline_build_handler(workspace, call_log, place_predicated or [])
    if tool_name == "locality_survey":
        return _make_locality_survey_handler(workspace, call_log, manifest or {})
    compiled = _COMPILED_TOOLS.get(tool_name)
    if compiled is not None:
        js_file, export_name = compiled
        return _make_compiled_tool_handler(
            tool_name, js_file, export_name, workspace, call_log, hosted=_hosted_store(manifest or {}),
        )
    raise ValueError(f"No live handler defined for {tool_name!r}")


def _hosted_store(manifest: dict[str, Any]) -> dict[str, dict[str, str | None]] | None:
    """The paths a hosted store answers for, each with its `uploadUrl` (or None), when
    the test serves a hosted `project_list` answer; None for every other test.

    A hosted store has no folder: it is bound to the projects it lists, refuses any
    other `projectPath` (`PgS3ProjectStore`, "is not this store's project"), and its
    `project_context` carries the bound project's `uploadUrl` (`utils/project-links.ts`).
    The file store this harness runs does neither, so a hosted test emulates both,
    taking the link from the listed project.
    """
    paths: dict[str, dict[str, str | None]] = {}
    for _args, listing, _src in (manifest.get("project_list") or {}).get("predicated") or []:
        if not isinstance(listing, dict) or listing.get("mode") != "hosted":
            continue
        for project in listing.get("projects") or []:
            if isinstance(project, dict) and isinstance(project.get("projectPath"), str):
                paths[project["projectPath"]] = {"uploadUrl": project.get("uploadUrl")}
        if isinstance(listing.get("newProjectPath"), str):
            paths.setdefault(listing["newProjectPath"], {"uploadUrl": None})
    return paths or None


def _timeline_place_tables(
    workspace: Path, place_predicated: list
) -> tuple[dict[str, str | None], dict[str, dict[str, float] | None]]:
    """`timeline_build`'s Places answers, from the test's own `place_search`
    fixtures: each assertion `place` matched as a `placeName` (the first
    result's `standardPlace`), and coordinates for every standard place a
    fixture result names."""
    research_path = workspace / "research.json"
    try:
        research = json.loads(research_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        research = {}
    places: set[str] = set()
    for a in research.get("assertions") or []:
        if isinstance(a, dict) and isinstance(a.get("place"), str) and a["place"].strip():
            places.add(a["place"])
    coords: dict[str, dict[str, float] | None] = {}
    for (_pred, resp, _src) in place_predicated:
        for result in (resp or {}).get("results") or []:
            if not isinstance(result, dict) or not isinstance(result.get("standardPlace"), str):
                continue
            lat, lon = result.get("latitude"), result.get("longitude")
            if isinstance(lat, (int, float)) and isinstance(lon, (int, float)):
                coords.setdefault(result["standardPlace"], {"latitude": lat, "longitude": lon})
    table: dict[str, str | None] = {}
    for place in places:
        hit = next(
            (resp for (pred, resp, _src) in place_predicated if matches(pred, {"placeName": place})),
            None,
        )
        results = (hit or {}).get("results") or []
        first = results[0] if results and isinstance(results[0], dict) else {}
        table[place] = first.get("standardPlace") if isinstance(first.get("standardPlace"), str) else None
    return table, coords


def _make_timeline_build_handler(
    workspace: Path | None,
    call_log: list[dict[str, Any]],
    place_predicated: list,
):
    """Build the live handler for timeline_build.

    Calls the compiled `timelineBuild` against the workspace with its Places
    lookups injected from the test's `place_search` fixtures
    (`_timeline_place_tables`), so the run stays offline. Census years come from
    the compiled census table, as in production. Everything else — events,
    conflicts, gaps, the write — is production's compiled code.
    """
    tool_js = _MCP_BUILD / "tools" / "timeline-build.js"

    async def handler(args, _ws=workspace, _tjs=tool_js):
        if _ws is None or not _tjs.exists():
            reason = "workspace not provided" if _ws is None else f"build not found: {_tjs}"
            response: dict[str, Any] = {"ok": False, "errors": [f"timeline_build: {reason}"]}
        else:
            input_obj = dict(args)
            input_obj["projectPath"] = str(_ws).replace("\\", "/")
            places, coords = _timeline_place_tables(_ws, place_predicated)
            script = (
                f"import {{ timelineBuild }} from '{_node_module_url(_tjs)}';"
                " import { readFileSync } from 'node:fs';"
                " const payload = JSON.parse(readFileSync(0, 'utf-8'));"
                " const deps = {"
                " resolvePlace: async (t) => payload.places[t] ?? null,"
                " placeCoords: async (s) => payload.coords[s] ?? null };"
                " const r = await timelineBuild(payload.input, deps);"
                " process.stdout.write(JSON.stringify(r));"
            )
            stdin_obj = {"input": input_obj, "places": places, "coords": coords}
            try:
                proc = _run_node_eval(script, json.dumps(stdin_obj), timeout=NODE_EVAL_TIMEOUT_LONG)
                if proc.stdout.strip():
                    response = json.loads(proc.stdout)
                else:
                    stderr_msg = proc.stderr.strip()[:500] if proc.stderr else "no output"
                    response = {
                        "ok": False,
                        "errors": [f"timeline_build: node produced no output (exit {proc.returncode}): {stderr_msg}"],
                    }
            except Exception as e:
                response = {"ok": False, "errors": [f"timeline_build: {e}"]}

        call_log.append({
            "tool": "mcp__genealogy__timeline_build",
            "args": dict(args),
            "expected_args": None,
            "matched": {"kind": "live", "index": None},
            "response_fixture": "live:timeline_build",
            "response": response,
        })
        return _tool_envelope("timeline_build", response)

    return handler


def _make_validate_handler(workspace: Path | None, call_log: list[dict[str, Any]]):
    """Build the live handler for validate_research_schema.

    Calls the compiled TS validator via `node --input-type=module` against
    the workspace path. The skill passes its own projectPath arg, but we
    always use workspace (the harness tempdir) because that is always correct
    and avoids any path drift between what the skill computed and what the
    harness actually populated.
    """
    validator_js = _MCP_BUILD / "tools" / "validate-research-schema.js"

    async def handler(args, _ws=workspace, _vjs=validator_js):
        if _ws is None or not _vjs.exists():
            reason = "workspace not provided" if _ws is None else f"build not found: {_vjs}"
            response: dict[str, Any] = {
                "valid": False,
                "errors": [f"validate_research_schema: {reason}"],
                "warnings": [],
                "message": f"Live validator unavailable: {reason}",
            }
        else:
            project_path = str(_ws).replace("\\", "/").replace("'", "\\'")
            validator_url = _node_module_url(_vjs)
            script = (
                f"import {{ validateResearchSchema }} from '{validator_url}';"
                f" const r = await validateResearchSchema({{ projectPath: '{project_path}' }});"
                " process.stdout.write(JSON.stringify(r));"
            )
            try:
                proc = _run_node_eval(script, timeout=NODE_EVAL_TIMEOUT_LONG)
                if proc.stdout.strip():
                    response = json.loads(proc.stdout)
                else:
                    stderr_msg = proc.stderr.strip()[:500] if proc.stderr else "no output"
                    response = {
                        "valid": False,
                        "errors": [f"validate_research_schema: node produced no output (exit {proc.returncode}): {stderr_msg}"],
                        "warnings": [],
                        "message": f"Validator subprocess failed: {stderr_msg}",
                    }
            except Exception as e:
                response = {
                    "valid": False,
                    "errors": [f"validate_research_schema: {e}"],
                    "warnings": [],
                    "message": str(e),
                }

        entry: dict[str, Any] = {
            "tool": "mcp__genealogy__validate_research_schema",
            "args": dict(args),
            "expected_args": None,
            "matched": {"kind": "live", "index": None},
            "response_fixture": "live:validate_research_schema",
            "response": response,
        }
        call_log.append(entry)
        return {"content": [{"type": "text", "text": json.dumps(response)}]}

    return handler


def _make_live_append_handler(
    workspace: Path | None,
    call_log: list[dict[str, Any]],
    *,
    tool: str,
    module_file: str,
    export: str,
    call_args: str = "input",
):
    """Build a live handler that runs a compiled research-writer tool.

    Calls `export` from `build/tools/<module_file>` via `node --input-type=module`
    against the workspace path. The skill passes its own projectPath arg, but we
    always override it with workspace (the harness tempdir) to avoid path drift.

    Input is piped via stdin (as JSON) to avoid shell/JS string escaping
    issues with values that may contain quotes, backslashes, or newlines.
    """
    append_js = _MCP_BUILD / "tools" / module_file

    async def handler(args, _ws=workspace, _ajs=append_js):
        if _ws is None or not _ajs.exists():
            reason = "workspace not provided" if _ws is None else f"build not found: {_ajs}"
            response: dict[str, Any] = {
                "ok": False,
                "errors": [f"{tool}: {reason}"],
            }
        else:
            append_url = _node_module_url(_ajs)

            # Override projectPath with workspace; pipe the full input via
            # stdin so no value needs JS-string escaping.
            input_obj = dict(args)
            input_obj["projectPath"] = str(_ws).replace("\\", "/")

            script = (
                f"import {{ {export} as run }} from '{append_url}';"
                " import { readFileSync } from 'node:fs';"
                " const input = JSON.parse(readFileSync(0, 'utf-8'));"
                f" const r = await run({call_args});"
                " process.stdout.write(JSON.stringify(r));"
            )
            try:
                proc = _run_node_eval(script, json.dumps(input_obj), timeout=NODE_EVAL_TIMEOUT_LONG)
                if proc.stdout.strip():
                    response = json.loads(proc.stdout)
                else:
                    stderr_msg = proc.stderr.strip()[:500] if proc.stderr else "no output"
                    response = {
                        "ok": False,
                        "errors": [f"{tool}: node produced no output (exit {proc.returncode}): {stderr_msg}"],
                    }
            except Exception as e:
                response = {
                    "ok": False,
                    "errors": [f"{tool}: {e}"],
                }

        entry: dict[str, Any] = {
            "tool": f"mcp__genealogy__{tool}",
            "args": dict(args),
            "expected_args": None,
            "matched": {"kind": "live", "index": None},
            "response_fixture": f"live:{tool}",
            "response": response,
        }
        call_log.append(entry)
        return _tool_envelope(tool, response)

    return handler


#: `researchAppendFromCaller(input, loadCatalog)` with a null catalog loader, so
#: the locality collection-count stamp (#4385) never contacts FamilySearch here —
#: the `person_warnings` precedent (#1962).
RESEARCH_APPEND_CALL_ARGS = "input, null"


def _make_research_append_handler(workspace: Path | None, call_log: list[dict[str, Any]]):
    """The live handler for research_append."""
    return _make_live_append_handler(
        workspace, call_log,
        tool="research_append", module_file="research-append.js", export="researchAppendFromCaller",
        call_args=RESEARCH_APPEND_CALL_ARGS,
    )


def _make_evaluation_append_handler(workspace: Path | None, call_log: list[dict[str, Any]]):
    """The live handler for evaluation_append. It imports the lane-scoped
    `evaluationAppend` export, so the mock enforces the same `allowedSections`
    restriction the server does: a write to any section but `evaluations` is
    refused."""
    return _make_live_append_handler(
        workspace, call_log,
        tool="evaluation_append", module_file="evaluation-append.js", export="evaluationAppend",
    )


PERSON_QUALITY_REFUSAL = (
    "person_quality: this person resolves to a FamilySearch id ({fsid}), and the "
    "unit harness does not contact FamilySearch. Declare a person-quality fixture "
    "keyed on that id."
)


def _make_person_quality_handler(
    workspace: Path | None,
    call_log: list[dict[str, Any]],
    predicated: list,
):
    """Build person_quality's handler.

    (a) Run the compiled tool's `resolvePersonQualityTarget` against the
    workspace tree — no network, no token, no principal. (b) A person with no
    FamilySearch link gets that real answer. (c) A person who resolves to a
    FamilySearch id is answered from the test's person_quality fixtures matched
    on `{...args without projectPath, personId: <resolved id>}`, so a fixture
    answers for a FamilySearch person whatever local id reached it; with no match
    the call is refused.

    Every answer is logged `matched.kind = "live"` with `expected_args = None`:
    the judge is shown `args` beside `expected_args` and fails a wrong
    identifier, so a fixture keyed `LZNY-BRF` answering a call made with `I1`
    must not be presented as an expected-argument mismatch. A refusal is logged
    `kind = "none"` so the uncovered-call warning names the missing fixture.
    """
    pq_js = _MCP_BUILD / "tools" / "person-quality.js"

    async def handler(args, _ws=workspace, _js=pq_js, _pred=predicated):
        entry: dict[str, Any] = {
            "tool": "mcp__genealogy__person_quality",
            "args": dict(args),
            "expected_args": None,
            "matched": {"kind": "live", "index": None},
            "response_fixture": "live:person_quality",
        }
        response: dict[str, Any]
        if not _js.exists():
            response = {"ok": False, "errors": [f"person_quality: build not found: {_js}"]}
        else:
            js_url = _node_module_url(_js)
            input_obj = dict(args)
            # Rebase only a projectPath the skill actually sent: filling one in
            # would hide a skill that drops it, which in production quietly
            # reverts every imported person to the neutral sentence.
            if _ws is not None and "projectPath" in args:
                input_obj["projectPath"] = str(_ws).replace("\\", "/")
            script = (
                f"import {{ resolvePersonQualityTarget }} from '{js_url}';"
                " import { readFileSync } from 'node:fs';"
                " const input = JSON.parse(readFileSync(0, 'utf-8'));"
                " const r = await resolvePersonQualityTarget(input);"
                " process.stdout.write(JSON.stringify(r));"
            )
            failure: str | None = None
            target: Any = None
            try:
                proc = _run_node_eval(script, json.dumps(input_obj), timeout=NODE_EVAL_TIMEOUT_LONG)
                if proc.stdout.strip():
                    target = json.loads(proc.stdout)
                else:
                    failure = (proc.stderr or "").strip()[:500] or f"no output (exit {proc.returncode})"
            except Exception as e:  # surfaced to the run as an error response
                failure = str(e)
            if not isinstance(target, dict):
                response = {
                    "ok": False,
                    "errors": [f"person_quality: resolution failed: {failure or 'unrecognised output'}"],
                }
            elif target.get("kind") == "answer":
                response = target["result"]
            else:
                fsid = target.get("familySearchId", "")
                query = {k: v for k, v in args.items() if k != "projectPath"}
                query["personId"] = fsid
                hit = next(((resp, src) for (pred, resp, src) in _pred if matches(pred, query)), None)
                if hit is not None:
                    response, entry["response_fixture"] = hit
                else:
                    entry["matched"] = {"kind": "none", "index": None}
                    entry["response_fixture"] = None
                    response = {"ok": False, "errors": [PERSON_QUALITY_REFUSAL.format(fsid=fsid)]}
        entry["response"] = response
        call_log.append(entry)
        return _tool_envelope("person_quality", response)

    return handler


def _make_compiled_tool_handler(
    tool_name: str,
    js_filename: str,
    export_symbol: str,
    workspace: Path | None,
    call_log: list[dict[str, Any]],
    place_table=None,
    hosted: dict[str, dict[str, str | None]] | None = None,
):
    """Build the live handler for a compiled single-export tool — the tree
    writers (tree_edit / tree_correct) and the read-only project_context all
    share this builder (one exported async function taking the input object).

    Calls the compiled TS tool via `node --input-type=module` against the
    workspace path. The skill passes its own projectPath arg, but we override
    it with workspace (the harness tempdir) to avoid path drift — always,
    except for `_OPTIONAL_PROJECT_PATH_TOOLS`, where only a projectPath the
    agent actually sent is rebased.

    Input is piped via stdin (as JSON) to avoid shell/JS string escaping
    issues with values that may contain quotes, backslashes, or newlines.
    """
    tool_js = _MCP_BUILD / "tools" / js_filename

    async def handler(args, _ws=workspace, _tjs=tool_js):
        sent_path = args.get("projectPath") if isinstance(args, dict) else None
        if hosted is not None and isinstance(sent_path, str) and sent_path not in hosted:
            response = {
                "ok": False,
                "errors": [f"projectPath '{sent_path}' is not this store's project"],
            }
        elif _ws is None or not _tjs.exists():
            reason = "workspace not provided" if _ws is None else f"build not found: {_tjs}"
            response = {
                "ok": False,
                "errors": [f"{tool_name}: {reason}"],
            }
        else:
            tool_url = _node_module_url(_tjs)

            # Override projectPath with workspace; pipe the full input via
            # stdin so no value needs JS-string escaping.
            # An optional projectPath is rebased only when the agent sent one.
            input_obj = dict(args)
            if tool_name not in _OPTIONAL_PROJECT_PATH_TOOLS or "projectPath" in args:
                input_obj["projectPath"] = str(_ws).replace("\\", "/")

            # Tools whose entry point takes a Principal as its last argument. The
            # harness is one user per process, so LOCAL is the right one — the same
            # binding the stdio dispatcher makes. Nothing typechecks this script, so
            # a signature change here surfaces only at harness runtime.
            principal_url = _node_module_url(_MCP_BUILD / "auth" / "principal.js")
            takes_principal = tool_name in _COMPILED_TOOLS_WITH_PRINCIPAL
            principal_import = (
                f" import {{ LOCAL }} from '{principal_url}';" if takes_principal else ""
            )
            call_args = "input, LOCAL" if takes_principal else "input"
            if tool_name in _COMPILED_TOOLS_WITHOUT_INPUT:
                call_args = "LOCAL" if takes_principal else ""
            if tool_name in _COMPILED_TOOL_EXTRA_ARGS:
                call_args += ", " + _COMPILED_TOOL_EXTRA_ARGS[tool_name]
            # Production passes the bound project's links (`projectLinks`) so the
            # capture steps name the upload page; a hosted test's link is the one
            # its project_context serves.
            if tool_name == "build_external_search_url":
                hosted_links = hosted.get(sent_path) if hosted is not None and isinstance(sent_path, str) else None
                upload_url = (hosted_links or {}).get("uploadUrl")
                call_args += ", " + json.dumps({"uploadUrl": upload_url} if upload_url else {})

            # A tool that resolves places gets the test's own answers and no
            # network: the table is installed in the resolver module the tool
            # itself imports (same build path, so the same module instance).
            stdin_obj: Any = input_obj
            table_import = ""
            if place_table is not None:
                resolver_url = _node_module_url(_MCP_BUILD / "utils" / "place-resolver.js")
                table_import = (
                    f" import {{ __usePlaceTableForTests }} from '{resolver_url}';"
                    " __usePlaceTableForTests(payload.placeTable);"
                )
                stdin_obj = {"input": input_obj, "placeTable": place_table(args)}
            read_input = (
                " const payload = JSON.parse(readFileSync(0, 'utf-8'));"
                " const input = payload.input;"
                if place_table is not None
                else " const input = JSON.parse(readFileSync(0, 'utf-8'));"
            )
            script = (
                f"import {{ {export_symbol} }} from '{tool_url}';"
                f"{principal_import}"
                " import { readFileSync } from 'node:fs';"
                f"{read_input}"
                f"{table_import}"
                f" const r = await {export_symbol}({call_args});"
                " process.stdout.write(JSON.stringify(r));"
            )
            try:
                proc = _run_node_eval(script, json.dumps(stdin_obj), timeout=NODE_EVAL_TIMEOUT_LONG)
                if proc.stdout.strip():
                    response = json.loads(proc.stdout)
                else:
                    stderr_msg = proc.stderr.strip()[:500] if proc.stderr else "no output"
                    response = {
                        "ok": False,
                        "errors": [f"{tool_name}: node produced no output (exit {proc.returncode}): {stderr_msg}"],
                    }
            except Exception as e:
                response = {
                    "ok": False,
                    "errors": [f"{tool_name}: {e}"],
                }
            links = hosted.get(sent_path) if hosted is not None and isinstance(sent_path, str) else None
            if tool_name == "project_context" and links and isinstance(response, dict):
                # Production spreads `uploadUrl` onto every answer that read the project,
                # and returns an `ok: false` one before it.
                if links["uploadUrl"] and response.get("ok") is True:
                    response = {**response, "uploadUrl": links["uploadUrl"]}

        entry: dict[str, Any] = {
            "tool": f"mcp__genealogy__{tool_name}",
            "args": dict(args),
            "expected_args": None,
            "matched": {"kind": "live", "index": None},
            "response_fixture": f"live:{tool_name}",
            "response": response,
        }
        call_log.append(entry)
        return _tool_envelope(tool_name, response)

    return handler


_RECORD_TOKEN = re.compile(r"1:1:([A-Z0-9]+(?:-[A-Z0-9]+)+)", re.IGNORECASE)


def _attached_record_ids(workspace: Path, person_id: str) -> list[str]:
    """The bare `1:1:` ids attached to a tree person (by tree id, or by a
    FamilySearch id their `ark` names), from the person's own, name and fact
    refs and the `sources` of every relationship the person is an endpoint of:
    the set `extraction_append({ personId })` reads. Mirrors `findAnchor`,
    `collectSourceRefs` and `personIdMode`'s relationship read closely enough
    to stage fixtures."""
    try:
        tree = json.loads((workspace / "tree.gedcomx.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    persons = [p for p in tree.get("persons") or [] if isinstance(p, dict)]
    pid = person_id.strip()
    person = next((p for p in persons if p.get("id") == pid), None) or next(
        (p for p in persons if isinstance(p.get("ark"), str) and p["ark"].upper().endswith(pid.upper())), None
    )
    if person is None:
        return []
    url = {s.get("id"): s.get("url") or "" for s in tree.get("sources") or [] if isinstance(s, dict)}
    own_id = person.get("id")
    relationships = [
        r for r in tree.get("relationships") or []
        if isinstance(r, dict) and isinstance(own_id, str)
        and own_id in (r.get("person1"), r.get("person2"), r.get("parent"), r.get("child"))
    ]
    out: list[str] = []
    for holder in [person, *(person.get("names") or []), *(person.get("facts") or []), *relationships]:
        for ref in (holder.get("sources") or []) if isinstance(holder, dict) else []:
            sid = (ref.get("ref") or "").lstrip("#") if isinstance(ref, dict) else ""
            m = _RECORD_TOKEN.search(url.get(sid, ""))
            if m and m.group(1).upper() not in out:
                out.append(m.group(1).upper())
    return out


def _make_extraction_append_handler(
    workspace: Path | None,
    call_log: list[dict[str, Any]],
    manifest: dict[str, Any],
):
    """The live `extraction_append`, reading FamilySearch records from the test's
    `record_read` fixtures instead of the network (lead, 2026-09-30).

    `recordIds` makes the tool read each record live. Here each id is matched
    against the loaded `record_read` fixtures, the canned response is staged
    through `_stage_record_read` (the compiled stager, so `staged` is real), and
    the staged responses cross into the node script as a JSON map keyed by the
    id exactly as the call sent it. `runExtractionAppend`'s injected `readRecord`
    serves from that map, so every other step (the resend skip, the log batch,
    the per-record writes, the summary) is the compiled production code. A call
    with no `recordIds` goes through the same script with an empty map.
    Principal is `LOCAL`: the harness is one user per process.
    """
    tool_js = _MCP_BUILD / "tools" / "extraction-append.js"
    principal_js = _MCP_BUILD / "auth" / "principal.js"

    def _url(p: Path) -> str:
        posix = str(p).replace("\\", "/").replace("'", "\\'")
        return ("file:///" + posix) if sys.platform == "win32" else posix

    async def handler(args, _ws=workspace):
        if _ws is None or not tool_js.exists():
            reason = "workspace not provided" if _ws is None else f"build not found: {tool_js}"
            response: dict[str, Any] = {"ok": False, "errors": [f"extraction_append: {reason}"]}
        else:
            input_obj = dict(args)
            input_obj["projectPath"] = str(_ws).replace("\\", "/")
            records: dict[str, Any] = {}
            predicated = (manifest.get("record_read") or {}).get("predicated") or []
            wanted = [r for r in (input_obj.get("recordIds") or []) if isinstance(r, str)]
            if isinstance(input_obj.get("personId"), str):
                # personId mode reads the person's attached records itself, as
                # `ark:/61903/1:1:<id>`. Stage the fixtures for exactly those ids.
                wanted += [f"ark:/61903/1:1:{b}" for b in _attached_record_ids(_ws, input_obj["personId"])]
            if input_obj.get("attachWaitingPages") is True and input_obj.get("pageReadings") is not None:
                # A page pass (#4286) re-reads a held record whose log entry keeps
                # no index, to classify what its page says. Stage the records the
                # readings name, by the id their assertions carry.
                wanted += _page_reading_record_ids(_ws, input_obj["pageReadings"])
            for rid in wanted:
                key = rid.strip()
                bare = key.rsplit("1:1:", 1)[-1].rsplit("/", 1)[-1]
                canned = next(
                    (
                        resp
                        for pred, resp, *_ in predicated
                        if matches(pred, {"recordId": key}) or matches(pred, {"recordId": bare})
                    ),
                    None,
                )
                if canned is None:
                    records[key] = {"__error": f"no record_read fixture matches {key}"}
                else:
                    records[key] = canned
            input_obj["__records"] = records
            script = (
                f"import {{ runExtractionAppend }} from '{_url(tool_js)}';"
                f" import {{ LOCAL }} from '{_url(principal_js)}';"
                " import { readFileSync } from 'node:fs';"
                " const input = JSON.parse(readFileSync(0, 'utf-8'));"
                " const records = input.__records; delete input.__records;"
                " const deps = { readRecord: async ({ recordId }) => {"
                "   const r = records[String(recordId).trim()];"
                "   if (!r) throw new Error(`no record_read fixture for ${recordId}`);"
                "   if (r.__error) throw new Error(r.__error);"
                "   return r;"
                " } };"
                " const r = await runExtractionAppend(input, deps, LOCAL);"
                " process.stdout.write(JSON.stringify(r));"
            )
            try:
                proc = _run_node_eval(script, json.dumps(input_obj), timeout=NODE_EVAL_TIMEOUT_LONG)
                if proc.stdout.strip():
                    response = json.loads(proc.stdout)
                else:
                    stderr_msg = proc.stderr.strip()[:500] if proc.stderr else "no output"
                    response = {
                        "ok": False,
                        "errors": [f"extraction_append: node produced no output (exit {proc.returncode}): {stderr_msg}"],
                    }
            except Exception as e:
                response = {"ok": False, "errors": [f"extraction_append: {e}"]}
        call_log.append(
            {
                "tool": "mcp__genealogy__extraction_append",
                "args": dict(args),
                "expected_args": None,
                "matched": {"kind": "live", "index": None},
                "response_fixture": "live:extraction_append",
                "response": response,
            }
        )
        return _tool_envelope("extraction_append", response)

    return handler


#: The survey's wiki sub-calls: a page the test serves no fixture for is a missing page.
_SURVEY_WIKI_TOOLS = frozenset({"wiki_place_page", "wiki_read"})
#: `COLLECTION_PAGE_LINK` in utils/wiki-page-fetch.ts: a wiki page's links to collection pages.
_COLLECTION_PAGE_LINK = re.compile(
    r"https://www\.familysearch\.org/en/wiki/([^\s()\"#?]+?_-_FamilySearch_Historical_Records)(?=[\s()\"#?]|$)"
)
_WIKI_BASE = "https://www.familysearch.org/en/wiki/"
#: `WIKI_LINK` and `SEARCH_HELP_TITLE` in tools/wiki-place-page.ts: a titled wiki link, and
#: the titles that make it the page on searching a place's records.
_TITLED_WIKI_LINK = re.compile(r"\]\(https://www\.familysearch\.org/en/wiki/([^)\s\"]+)\s+\"([^\"]+)\"\)")
_SEARCH_HELP_TITLE = re.compile(r"\b(search results|search tips|searching)\b", re.IGNORECASE)


def _survey_search_help(manifest: dict[str, Any], answers: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The search-tips page each research-tips answer links (production's `searchHelpLink`),
    answered from the test's own `wiki_read` fixtures, as extra planned answers."""
    extra = []
    for a in answers:
        if a["tool"] != "wiki_place_page" or a["args"].get("section") != "research_tips":
            continue
        value = (a.get("answer") or {}).get("value")
        content = value.get("content") if isinstance(value, dict) else None
        if not isinstance(content, str):
            continue
        for slug_, title in _TITLED_WIKI_LINK.findall(content):
            if _SEARCH_HELP_TITLE.search(title):
                url = _WIKI_BASE + slug_
                answer, matched = _survey_answer(manifest, "wiki_read", {"url": url})
                extra.append({"tool": "wiki_read", "args": {"url": url}, "answer": answer, "matched": matched})
                break
    return extra


def _survey_collection_pages(manifest: dict[str, Any], answers: list[dict[str, Any]]) -> dict[str, str]:
    """The collection pages the survey's wiki pages link, answered from the test's own
    `wiki_read` fixtures (never the bare catch-all), keyed by slug, so the compiled survey
    reads their Legacy notices as production's `collectionNoticesFor` does."""
    from urllib.parse import unquote

    pages: dict[str, str] = {}
    for a in answers:
        value = (a.get("answer") or {}).get("value")
        content = value.get("content") if isinstance(value, dict) else None
        if not isinstance(content, str):
            continue
        for match in _COLLECTION_PAGE_LINK.finditer(content):
            slug_ = unquote(match.group(1))
            if slug_ in pages:
                continue
            answer, matched = _survey_answer(manifest, "wiki_read", {"url": _WIKI_BASE + slug_})
            page = answer.get("value")
            if isinstance(page, dict) and isinstance(page.get("content"), str):
                pages[slug_] = page["content"]
    return pages


def _survey_answer(manifest: dict[str, Any], tool_name: str, args: dict[str, Any]) -> tuple[dict[str, Any], str]:
    """One planned `locality_survey` sub-call answered from the test's own per-tool
    fixtures, as `{"value": ...}`, `{"missing": True}` (a page that does not exist)
    or `{"error": ...}`, with the fixture that answered it (or why none did).

    A by-url `wiki_read` matched only by a bare `"~"` catch-all is a missing page, so a
    vital-records ladder climbs past `{State}_Vital_Records` to the test's own
    `_Civil_Registration` fixture. A wiki call with no fixture is a missing page; a data
    call with none is an error the survey reports as a gap."""
    bucket = manifest.get(tool_name) or {}
    hit = None
    for predicate, resp, src in bucket.get("predicated") or []:
        if matches(predicate, args):
            hit = (predicate, resp, src)
            break
    if hit is None:
        if tool_name in _SURVEY_WIKI_TOOLS:
            return {"missing": True}, "fixture_not_found"
        return {"error": f"No fixture matched call to {tool_name}."}, "fixture_not_found"
    predicate, resp, src = hit
    if tool_name == "wiki_read" and predicate == {"url": "~"}:
        return {"missing": True}, f"{src} (catch-all read as no page)"
    if not isinstance(resp, dict) or "error" in resp:
        if tool_name in _SURVEY_WIKI_TOOLS:
            return {"missing": True}, src
        message = resp.get("message") or resp.get("error") if isinstance(resp, dict) else "error"
        return {"error": str(message)}, src
    if tool_name in _SURVEY_WIKI_TOOLS:
        if not isinstance(resp.get("content"), str):
            return {"missing": True}, src
        page = {"url": resp.get("url") or args.get("url"), "content": resp["content"]}
        if resp.get("collectionNotices"):
            page["collectionNotices"] = resp["collectionNotices"]
        return {"value": page}, src
    if tool_name == "external_links_search":
        stored = (bucket.get("stored_rows") or {}).get(src)
        rows = stored if stored is not None else [
            {"url": r.get("url"), "linkText": r.get("linkText", "")}
            for r in resp.get("results") or []
            if isinstance(r, dict) and isinstance(r.get("url"), str)
        ]
        return {"value": {"rows": rows}}, src
    return {"value": resp}, src


def _make_locality_survey_handler(
    workspace: Path | None,
    call_log: list[dict[str, Any]],
    manifest: dict[str, Any],
):
    """The live `locality_survey`, its sub-calls answered from the test's own per-tool
    fixtures (`place_population`, `collections_search`, `volume_search`,
    `catalog_search`, `external_links_search`, `wiki_place_page`, `wiki_read`), so no
    test needs a fixture of its own for it.

    The compiled `surveyCallPlan` lists every sub-call the survey could make, climbs
    included; each is answered by `_survey_answer`; the compiled `runLocalitySurvey`
    then runs with deps serving that map, so the ladders, the deadline, the ranking and
    the fit are production's. Logged once: `response` is the answer the agent got,
    `survey_parts` each sub-call with the fixture that answered it.
    """
    survey_js = _MCP_BUILD / "tools" / "locality-survey.js"
    store_js = _MCP_BUILD / "utils" / "external-collections-store.js"
    fetch_js = _MCP_BUILD / "utils" / "wiki-page-fetch.js"

    async def handler(args, _ws=workspace):
        input_obj = dict(args) if isinstance(args, dict) else {}
        if "projectPath" in input_obj and _ws is not None:
            input_obj["projectPath"] = str(_ws).replace("\\", "/")
        parts: list[dict[str, Any]] = []
        if not survey_js.exists():
            response: dict[str, Any] = {"error": f"locality_survey: build not found: {survey_js}"}
        else:
            try:
                plan_script = (
                    f"import {{ surveyCallPlan }} from '{_node_module_url(survey_js)}';"
                    " import { readFileSync } from 'node:fs';"
                    " process.stdout.write(JSON.stringify(surveyCallPlan(JSON.parse(readFileSync(0, 'utf-8')))));"
                )
                proc = _run_node_eval(plan_script, json.dumps(input_obj), timeout=NODE_EVAL_TIMEOUT_LONG)
                plan = json.loads(proc.stdout) if proc.stdout.strip() else []
                answers = []
                for call in plan:
                    answer, matched = _survey_answer(manifest, call["tool"], call["args"])
                    answers.append({"tool": call["tool"], "args": call["args"], "answer": answer})
                    parts.append({"tool": call["tool"], "args": call["args"], "matched": matched})
                for extra in _survey_search_help(manifest, answers):
                    parts.append({"tool": "wiki_read", "args": extra["args"], "matched": extra.pop("matched")})
                    answers.append(extra)
                run_script = (
                    f"import {{ runLocalitySurvey }} from '{_node_module_url(survey_js)}';"
                    f" import {{ dedupeCollections }} from '{_node_module_url(store_js)}';"
                    f" import {{ collectionPageSlugs, legacyNotice, FS_WIKI_BASE }} from '{_node_module_url(fetch_js)}';"
                    " import { readFileSync } from 'node:fs';"
                    " const p = JSON.parse(readFileSync(0, 'utf-8'));"
                    " const key = (tool, a) => tool + JSON.stringify(Object.keys(a).sort().map((k) => [k, a[k]]));"
                    " const map = new Map(p.answers.map((a) => [key(a.tool, a.args), a.answer]));"
                    " const get = (tool, a) => { const r = map.get(key(tool, a));"
                    "   if (!r) throw new Error(`no planned answer for ${tool} ${JSON.stringify(a)}`);"
                    "   if (r.error) throw new Error(r.error); return r.missing ? null : r.value; };"
                    " const noticed = (v) => { if (!v || (v.collectionNotices && v.collectionNotices.length)) return v;"
                    "   const notices = collectionPageSlugs(v.content).slice(0, 10).flatMap((s) => {"
                    "     const c = p.collectionPages[s]; const n = c ? legacyNotice(c) : null;"
                    "     return n ? [{ title: s.replace(/_/g, ' '), url: `${FS_WIKI_BASE}/${s}`, notice: n }] : []; });"
                    "   return notices.length ? { ...v, collectionNotices: notices } : v; };"
                    " const deps = {"
                    "   population: async (a) => get('place_population', a),"
                    "   collections: async (a) => get('collections_search', a),"
                    "   volumes: async (a) => get('volume_search', a),"
                    "   catalog: async (a) => get('catalog_search', a),"
                    "   linkRows: async (place) => ({ rows: dedupeCollections("
                    "     get('external_links_search', { standardPlace: place }).rows.filter((r) => typeof r.url === 'string'), place) }),"
                    "   placePage: async (place, section) => noticed(get('wiki_place_page', { standardPlace: place, section })),"
                    "   page: async (url) => noticed(get('wiki_read', { url })),"
                    "   search: async (query) => get('wiki_search', { query, includeText: true }),"
                    "   placeType: async () => null,"
                    " };"
                    " process.stdout.write(JSON.stringify(await runLocalitySurvey(p.input, deps)));"
                )
                proc = _run_node_eval(
                    run_script,
                    json.dumps({
                        "input": input_obj,
                        "answers": answers,
                        "collectionPages": _survey_collection_pages(manifest, answers),
                    }),
                    timeout=NODE_EVAL_TIMEOUT_LONG,
                )
                if proc.stdout.strip():
                    response = json.loads(proc.stdout)
                else:
                    message = proc.stderr.strip()[:500] if proc.stderr else "no output"
                    m = re.search(r"Error: ([^\n]+)", message)
                    response = {"error": m.group(1) if m else f"locality_survey: {message}"}
            except Exception as e:
                response = {"error": f"locality_survey: {e}"}
        misses = [p_ for p_ in parts if p_["matched"] == "fixture_not_found" and p_["tool"] not in _SURVEY_WIKI_TOOLS]
        if misses:
            warnings.warn(
                "locality_survey sub-calls no fixture answered (add an mcp_fixture): "
                + "; ".join(f"{m['tool']} {json.dumps(m['args'], ensure_ascii=False)}" for m in misses),
                stacklevel=2,
            )
        call_log.append(
            {
                "tool": "mcp__genealogy__locality_survey",
                "args": dict(args) if isinstance(args, dict) else args,
                "expected_args": None,
                "matched": {"kind": "live", "index": None},
                "response_fixture": "live:locality_survey",
                "response": response,
                "survey_parts": parts,
            }
        )
        return _tool_envelope("locality_survey", response)

    return handler


def _page_reading_record_ids(workspace: Path, page_readings: Any) -> list[str]:
    """The record ids of the assertions a `pageReadings` call names, read from the
    workspace's research.json. Unreadable input stages nothing: the tool refuses
    it on its own terms."""
    try:
        research = json.loads((Path(workspace) / "research.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    record_of = {
        a.get("id"): a.get("record_id")
        for a in research.get("assertions") or []
        if isinstance(a, dict) and isinstance(a.get("record_id"), str)
    }
    ids: list[str] = []
    for entry in page_readings if isinstance(page_readings, list) else []:
        for r in (entry or {}).get("readings") or [] if isinstance(entry, dict) else []:
            if not isinstance(r, dict):
                continue
            rid = record_of.get(r.get("disputesAssertionId") or r.get("personAssertionId"))
            if rid and rid not in ids:
                ids.append(rid)
    return ids


def _mock_memory_kinds(read: dict[str, Any]) -> dict[str, str]:
    """Which of a canned read's sources are memories, and what kind, for
    `project_create`'s memory sources (#3384).

    Production knows each memory's media type; a canned `person_read` does not
    carry it (the response has no memory discriminator, and
    `mcp-fixture.schema.json` is closed). So the mock reads it off the shape: a
    source carrying `artifact_url` is a memory, a story when it came back with
    `text` and no retained scan (`image_ref`), a document otherwise. A
    transcribed PDF document is therefore mislabelled a story here: production
    retains no scan for a PDF either.
    """
    kinds: dict[str, str] = {}
    for src in read.get("sources") or []:
        if not isinstance(src, dict) or not isinstance(src.get("id"), str) or "artifact_url" not in src:
            continue
        story = isinstance(src.get("text"), str) and src["text"].strip() != "" and not src.get("image_ref")
        kinds[src["id"]] = "story" if story else "document"
    return kinds


def _make_project_create_handler(
    workspace: Path | None,
    call_log: list[dict[str, Any]],
    manifest: dict[str, Any],
):
    """The live `project_create`, reading the person from the test's
    `person_read` fixtures instead of FamilySearch (#3384).

    With `personId` the tool reads the person itself. Here the id is matched
    against the loaded `person_read` fixtures, and `runProjectCreate`'s injected
    `readPerson` serves the canned response, resolved to its first person (the
    subject, as `readPerson` guarantees), with `_mock_memory_kinds`. Every other
    step (the refusals, the build, the profile, the memory sources, the summary)
    is the compiled production code. An id with no fixture is a failed read,
    never a request. An empty place table is installed, so no place lookup
    reaches the network. The call-log entry records the canned read as
    `served_read`, so a validator can grade what reached the project against
    what the read held. Principal is `LOCAL`: the harness is one user per process.
    """
    tool_js = _MCP_BUILD / "tools" / "project-create.js"

    async def handler(args, _ws=workspace):
        served: dict[str, Any] | None = None
        if _ws is None or not tool_js.exists():
            reason = "workspace not provided" if _ws is None else f"build not found: {tool_js}"
            response: dict[str, Any] = {"ok": False, "errors": [f"project_create: {reason}"]}
        else:
            input_obj = dict(args)
            input_obj["projectPath"] = str(_ws).replace("\\", "/")
            pid = args.get("personId")
            read = None
            if isinstance(pid, str) and pid.strip():
                predicated = (manifest.get("person_read") or {}).get("predicated") or []
                hit = next(
                    ((resp, src) for pred, resp, src in predicated if matches(pred, {"personId": pid.strip()})),
                    None,
                )
                if hit is not None:
                    read = hit[0]
                    served = {"fixture": hit[1], "response": hit[0]}
            payload = {
                "input": input_obj,
                "placeTable": {},
                "read": read,
                "kinds": _mock_memory_kinds(read) if isinstance(read, dict) else {},
            }
            script = (
                f"import {{ runProjectCreate }} from '{_node_module_url(tool_js)}';"
                f" import {{ LOCAL }} from '{_node_module_url(_MCP_BUILD / 'auth' / 'principal.js')}';"
                f" import {{ __usePlaceTableForTests }} from '{_node_module_url(_MCP_BUILD / 'utils' / 'place-resolver.js')}';"
                " import { readFileSync } from 'node:fs';"
                " const payload = JSON.parse(readFileSync(0, 'utf-8'));"
                " __usePlaceTableForTests(payload.placeTable);"
                " const deps = { readPerson: async (personId) => {"
                "   if (!payload.read) throw new Error(`no person_read fixture for ${personId}`);"
                "   const first = (payload.read.persons || [])[0];"
                "   return { result: structuredClone(payload.read),"
                "     resolvedId: first && typeof first.id === 'string' ? first.id : personId,"
                "     memoryKinds: payload.kinds };"
                " } };"
                " const r = await runProjectCreate(payload.input, deps, LOCAL);"
                " process.stdout.write(JSON.stringify(r));"
            )
            try:
                proc = _run_node_eval(script, json.dumps(payload), timeout=NODE_EVAL_TIMEOUT_LONG)
                if proc.stdout.strip():
                    response = json.loads(proc.stdout)
                else:
                    stderr_msg = proc.stderr.strip()[:500] if proc.stderr else "no output"
                    response = {
                        "ok": False,
                        "errors": [f"project_create: node produced no output (exit {proc.returncode}): {stderr_msg}"],
                    }
            except Exception as e:
                response = {"ok": False, "errors": [f"project_create: {e}"]}
        entry: dict[str, Any] = {
            "tool": "mcp__genealogy__project_create",
            "args": dict(args),
            "expected_args": None,
            "matched": {"kind": "live", "index": None},
            "response_fixture": "live:project_create",
            "response": response,
        }
        if served is not None:
            entry["served_read"] = served
        call_log.append(entry)
        return _tool_envelope("project_create", response)

    return handler


def expected_tool_names(call_log: list[dict[str, Any]]) -> list[str]:
    """Return tool names recorded in the call log, in invocation order."""
    return [c["tool"] for c in call_log]

