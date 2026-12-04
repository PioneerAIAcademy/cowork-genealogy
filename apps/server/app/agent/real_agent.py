"""Real agent: drives the genealogy skills + stdio MCP server via the Claude
Agent SDK (claude-agent-sdk). Loaded only when AGENT_MODE=real.

Runs inside the agent_runner — a long-lived, clean `asyncio.run` stdio loop (one
per session). So it holds a PERSISTENT ClaudeSDKClient: connect once, query per
turn. That gives **cross-turn conversation memory** for free (the SDK keeps the
session across queries), which the conversational flows need — notably the
multi-turn init-project onboarding and follow-ups ("explain that").
The research work itself is state-driven (the skills re-read research.json), so
project state never depended on conversation memory; this adds the conversation.

Durability across a sandbox pause/resume (or any agent_runner restart): the
ResultMessage's session_id is persisted to /project/.agent_session, and a
relaunched RealAgent passes it as resume= so the SDK reloads the prior
conversation from the on-disk transcript (which survives the E2B pause). See
docs/realtime-architecture.md is unrelated; the resume contract is
sandbox-provider-spec.md decision #1.

Config (build_options) — four load-bearing choices: do NOT set skills="all" (the
SDK turns it into `--allowedTools Skill`, restricting to only the Skill tool);
append the project path via system_prompt so the agent reads research.json from
cwd, not HOME; stage the plugin's agents into the project rather than letting
plugin discovery name them (see stage_plugin_agents — plugin loading registers
them ONLY as `genealogy-research:<agent>`, which no SKILL.md asks for); and pass
the PreToolUse hook, which is the session's ONLY restraint given
permission_mode="bypassPermissions" with no allowlist (see _pretool_hook).

The Anthropic key comes from the per-connect secrets file, NOT from this
process's env (see current_api_key + app/agent_secrets.py). A sandbox's env is
fixed at create() and can never be updated, so an env-sourced key goes stale the
moment the operator rotates it — the persistent client above then holds the dead
key for the sandbox's whole life. Hence _ensure_client re-reads the file each
turn and rebuilds the client when it changes.
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import sys
import urllib.request
from collections.abc import AsyncIterator
from pathlib import Path

from .build_info import BUILD_INFO_PATH, build_label
from .continue_policy import (
    DELEGATION_TOOLS,
    HAND_OFF_LOG_TOOLS,
    HandOffLinks,
    foreground_rewrite,
    seed_hand_offs,
    NO_PROJECT_NOTE,
    ROUTING_GUIDANCE,
    SOURCES_GUIDANCE,
    HOSTED_PLANE_ENV,
    completion_halt_summary,
    status_before_call,
    read_research_json,
    wants_status_before,
)
from .errors import UNEXPECTED, classify, log_operator
from .main_thread import EFFORT_LEVELS, load_main_thread  # noqa: F401 - EFFORT_LEVELS re-exported
from .plugin_lib import load_step_boundary
from .mcp_health import (
    GENEALOGY_TOOL_PREFIX,
    classify_server_status,
    find_server_entry,
    should_warn_at_init,
    unavailable_message,
)

# real_agent.py -> agent -> app -> server -> apps -> <repo root>
_REPO_ROOT = Path(__file__).resolve().parents[4]
_MCP_BUILD = os.environ.get("ENGINE_MCP_BUILD", str(_REPO_ROOT / "packages" / "engine" / "mcp-server" / "build" / "index.js"))
_PLUGIN_DIR = os.environ.get("ENGINE_PLUGIN_DIR", str(_REPO_ROOT / "packages" / "engine" / "plugin"))
_RUNTIME_DIR = os.environ.get("ENGINE_PLUGIN_DIR", str(_REPO_ROOT / "packages" / "engine" / "old-stack-runtime"))
# Per-connect secrets, rewritten by the control plane on every connect (see
# app/agent_secrets.py). Must equal sandbox.base.SECRETS_PATH — asserted by
# tests/test_agent_secrets.py, since this module cannot import from the control
# plane package (it also runs as a loose script in the baked E2B image).
# AGENT_SECRETS_PATH overrides it for LocalProvider, whose sandbox-absolute
# paths are mapped under a per-sandbox dir on the dev host.
_SECRETS_PATH = os.environ.get("AGENT_SECRETS_PATH", "/run/secrets/session.json")


def _event(kind: str, **kw) -> dict:
    return {"kind": kind, **kw}


def _log(msg: str) -> None:
    """Diagnostics go to STDERR — stdout is the runner's JSON-lines protocol and
    a stray line there desynchronizes the pump. Lands in /tmp/agent.log."""
    print(msg, file=sys.stderr, flush=True)


def stage_plugin_agents(project_dir: Path) -> list[str]:
    """Copy the plugin's agent definitions into ``<project>/.claude/agents/``.

    Returns the bare agent names now registered (one per staged file).

    ``plugins=[{"type": "local", …}]`` below **does** discover
    ``packages/engine/plugin/agents/*.md`` — but it registers each one under the
    plugin-NAMESPACED name ``genealogy-research:<agent>``, and nothing under the
    bare name. Every SKILL.md delegates by the bare name
    (``@plugin:record-structurer``), so on the plugin path the Task call
    hard-errors — "Agent type 'record-structurer' not found" — and the model then
    improvises: guess the namespaced spelling, fall back to ``general-purpose``,
    or do the work inline. The fallback is the dangerous one, because a
    general-purpose stand-in holds the session's whole tool set instead of the
    agent's ``tools:`` allow-list — the allow-list being the only thing keeping
    an agent such as ``record-structurer`` off the broad ``research_append``
    under ``bypassPermissions`` (issue #695).

    Staging into ``.claude/agents/`` is exactly what both eval harnesses do
    (``eval/harness/harness/workspace.py``, ``eval/harness/e2e/orchestrator.py``)
    and ``setting_sources=["project"]`` is what loads them, so after this the
    bare name resolves in every environment we run. The plugin stays loaded for
    its skills; the namespaced agent names remain registered too and resolve to
    these same definitions, so either spelling is now correct.

    Verified live against CLI 2.1.220 and again on 2.1.294 (``make agent-smoke``,
    2026-10-20), and guarded by ``tests/test_plugin_agents.py``. Issue #939.
    """
    src = Path(_PLUGIN_DIR) / "agents"
    if not src.is_dir():
        _log(f"[agent] no plugin agents at {src} — subagent delegation will miss")
        return []
    dest = project_dir / ".claude" / "agents"
    staged: list[str] = []
    try:
        dest.mkdir(parents=True, exist_ok=True)
        for agent_file in sorted(src.glob("*.md")):
            shutil.copy(agent_file, dest / agent_file.name)
            staged.append(agent_file.stem)
    except OSError as exc:
        # Loud, not silent: an unstaged agent degrades to a general-purpose
        # stand-in, which is precisely the failure this function exists to stop.
        _log(f"[agent] FAILED to stage plugin agents into {dest}: {exc}")
    return staged


# ── Raw-write lockdown (guardrail-enforcement-spec §6, issue #940) ──

# The two project files no raw Write/Edit may touch. Every write to them goes
# through the MCP writer tools (research_append, research_log_append, tree_edit,
# tree_correct), which validate before persisting; a direct file write never
# validates. research/SKILL.md already forbids it in prose and no skill's
# allowed-tools lists bare Write/Edit — this makes it a denial instead of a
# convention.
#
# This matters MORE here than in e2e, not less. The e2e harness runs
# permission_mode="dontAsk", which by itself denies Write/Edit on CLI >=2.1
# (see eval/harness/harness/skill_runner.py's note); this path runs
# bypassPermissions with no allowlist, so nothing stops a raw write today.
#
# Duplicated from eval/harness/e2e/orchestrator.py rather than shared: this
# module also runs as a loose script in the baked E2B image and cannot import
# from eval/ or from the control-plane package (see the module docstring).
# starting-tree.gedcomx.json is the write-once baseline the tree-encoding gate
# diffs against (issue #1490); overwriting it would defeat that gate.
# Lowercase, and matched through `_protected_name`, which folds a name the way
# Windows and macOS hosts resolve it. This sandbox is Linux, where `Research.JSON`
# is another file; the fold is kept so the three copies stay identical
# (`test_write_lockdown_parity.py`).
PROTECTED_PROJECT_FILES = ("research.json", "tree.gedcomx.json", "starting-tree.gedcomx.json", "external-collections.json")

# Tools that write a file directly, by `file_path`. Bash is deliberately NOT
# here: the skills run their stdlib-only scripts through it, and the only way to
# catch a shell write would be pattern-matching command text — which would deny
# a legitimate `python script.py research.json > out` while still missing
# `python -c` with the path built from a variable. A false deny is the worse
# failure mode, so the shell route is left open and recorded in
# docs/specs/guardrail-enforcement-spec.md §6 ("Deliberate gaps") instead —
# close it only if a bypass appears in a runlog or a feedback case.
_FILE_WRITE_TOOLS = ("Write", "Edit", "NotebookEdit")
# The device-bridge writer, matched on the BARE TAIL because Cowork namespaces it
# (`mcp__remote-devices__device_commit_files`) and the plugin cannot control the
# prefix. This is the route that actually mattered: measured live 2026-08-15,
# `init-project` created both protected files through it in a run where
# Write/Edit/NotebookEdit appear nowhere, while `Write` could not reach the
# user's disk at all. `device_bash` is deliberately absent — its input is a
# command string where `cat research.json` and `cat > research.json` are
# indistinguishable without parsing a shell, and 37 of 40 shell touches of a
# protected file in the committed corpus are reads.
#
# Mirrored in all three lockdown copies even though only the plugin one ever
# sees the bridge; the parity test holds them to one vector set.
DEVICE_WRITE_TOOLS = ("device_commit_files",)

# The third arm's tool. `_pretool_hook` denies a Bash command that combines a
# credential marker with a network egress tool (the exfiltration speed bump from
# issue #1018 Task 3), so `Bash` has to reach the hook for that arm to run at
# all — which means it belongs in the matcher below.
#
# A CONSTANT RATHER THAN A LITERAL, and the arm reads it too, because the two
# diverging is the whole failure mode `_PRETOOL_MATCHER` is derived to avoid.
# This is not hypothetical: that arm landed while the matcher was still `None`,
# so it bound by accident, and narrowing the matcher without this line left a
# shipped security guard inert with the suite green.
_EXFIL_GUARD_TOOLS = ("Bash",)

# The credential-read arm's directory marker, the tools it inspects, and the
# tuple the matcher unpacks. A path that has `.familysearch-mcp` as a SEGMENT
# (not a substring) is a credential read — `~/.familysearch-mcp/tokens.json`,
# `~/.familysearch-mcp/config.json`, etc. No `os`/`posixpath`/`re` inside the
# predicate: the parity test's `_load` lifts only literal assignments and
# `_`-prefixed functions with no imports, so a call to `os.path.realpath`
# would raise `NameError` there.
_CREDENTIAL_DIR = ".familysearch-mcp"
_CREDENTIAL_READ_TOOLS = {
    "Read": ("file_path",),
    "Grep": ("path", "glob"),
    "Glob": ("path", "pattern"),
}
_CREDENTIAL_READ_GUARD_TOOLS = tuple(_CREDENTIAL_READ_TOOLS)

# The PreToolUse matcher, DERIVED from the deny arms above rather than restated.
# `matcher=None` fired the hook for EVERY tool, which is how one unanswered hook
# callback took down `ToolSearch` — a purely local call with nothing to deny
# (issue #1915). Narrowing it means a starved callback can only ever fail the
# calls this hook could actually refuse — and THAT CLAIM NEEDED THE ANCHORS
# BELOW to be true. Raised in review: the bundled CLI applies a matcher that does
# not fit its own charset as `new RegExp(t).test(e)`, an unanchored SEARCH. Read out
# of the 2.1.220 binary (2.1.294 keeps the same two charsets and the same fallthrough,
# renamed `Nrn`/`t9`; re-read 2026-10-20):
#
#     function IF_(e,t,r,n){ if(!t||t==="*")return!0;
#       if((r?/^[a-zA-Z0-9_|, -]+$/:/^[a-zA-Z0-9_|]+$/).test(t))
#           return t.split(...).map(...).flatMap(...).includes(e);   // EXACT LIST
#       try{ let i=new RegExp(t); if(i.test(e))return!0; ... }catch{...} }
#
# So an unanchored `Write|Edit|...|Bash` also bound `TodoWrite`, `MultiEdit`,
# `BashOutput`, `KillBash` and `EditNotebook` — every one of which this hook
# denies nothing about. `TodoWrite` is precisely the "purely local call with
# nothing to deny" class that `ToolSearch` died in, so the over-match reopened
# the failure this narrowing exists to close. The bare names are anchored with
# `^(...)$` for that reason; the device-bridge arm stays a search because it must
# match a prefix it cannot predict.
#
# THE PATTERN MUST KEEP A CHARACTER OUTSIDE BOTH CHARSETS ABOVE (`.` and `*` do
# it). If a future edit ever makes it fit — someone dropping `.*` on the
# reasoning that a search matches anyway — the CLI silently switches to EXACT
# STRING LIST membership and every namespaced spelling stops binding. The CLI's
# own warning text a few bytes earlier says "it is compared as an exact string".
# `test_the_matcher_stays_in_the_clis_regex_branch` pins this.
#
# Derived, not written out, because a restated list is exactly what let the
# plugin's matcher and its predicate diverge with every test green
# (docs/specs/guardrail-enforcement-spec.md, "Closed 2026-08-17/18"; ADR-0005,
# "The matcher is part of the guardrail").
#
# The device-bridge name takes a `.*` prefix: Cowork namespaces it
# (`mcp__remote-devices__device_commit_files`) and `_device_bridge_target`
# matches on the BARE TAIL, so the prefix is what makes this bind under an
# anchored full match as well as a substring search. A bare
# `device_commit_files` is the form that shipped inert once. `research_append`
# is deliberately absent, unlike the plugin's matcher: this hook returns `{}`
# for it (see `direct_project_file_write`), so matching it would only widen the
# blast radius of a starved callback.
#
# IF YOU ADD A DENY ARM TO `_pretool_hook`, ADD ITS TOOLS HERE IN THE SAME
# COMMIT. `test_the_matcher_covers_every_tool_the_hook_can_deny` fails when the
# hook denies something this string does not match, because a matcher narrower
# than its predicate is a guard that is inert with the whole suite green.
_PRETOOL_MATCHER = "|".join(
    (
        # Anchored, so a search cannot bind a tool that merely CONTAINS one of
        # these names. FIVE constants: DELEGATION_TOOLS joined with the four deny arms.
        "^("
        + "|".join((*_FILE_WRITE_TOOLS, *_EXFIL_GUARD_TOOLS, *_CREDENTIAL_READ_GUARD_TOOLS, *sorted(DELEGATION_TOOLS)))
        + ")$",
        # Trailing `$`: the tail is compared WHOLE. Without it the pattern also
        # bound `*device_commit_files_v2` spellings, which this hook can deny
        # nothing about - the last 8 over-matches of the 136 spellings measured
        # in review. The parity suite already declares `_v2` a name that must not
        # match. `.`, `*` and `$` all keep the pattern outside the CLI's
        # literal-list charsets, so the regex branch still applies.
        *(f".*{t}$" for t in DEVICE_WRITE_TOOLS),
    )
)

# The completion halt's matcher, on both its arms: only the delegation tools, anchored like
# `_PRETOOL_MATCHER`, so its research.json reads never run on any other call.
_DELEGATION_MATCHER = "^(" + "|".join(sorted(DELEGATION_TOOLS)) + ")$"

# The step boundary's matcher: every tool that can start a step, which is the plugin's
# `step_boundary.STEP_TOOLS`. Wider than `_DELEGATION_MATCHER`, since a skill such as
# question-selection is a step too. Pinned to STEP_TOOLS by test_alpha_turn_hooks.py.
_STEP_MATCHER = "^(Agent|Skill|Task)$"

# The hand-off seed's matcher (issue #4660): every call `opens_hand_offs` accepts, so the
# turn is seeded before such a call runs and its research.json read runs on no other call.
_HAND_OFF_MATCHER = _DELEGATION_MATCHER + "|" + "|".join(f".*__{t}$" for t in sorted(HAND_OFF_LOG_TOOLS))

# How long the CLI waits for a PreToolUse callback before giving up on it.
#
# Unset, the effective value is the CLI's own default, and that default IS
# findable — an earlier version of this comment said it was not, named the wrong
# CLI (2.1.258, when the SDK pinned in uv.lock bundled 2.1.220) and cited two literals
# that are not hook timeouts. Corrected in review by reading the PreToolUse executor
# itself out of the 2.1.220 binary (2.1.294 carries the same pair, `var rd=600000,
# bVe=30000`):
#
#     var Hm=600000, frd=30000;
#     async function*VOt(e,t,r,n,o,i,s=Hm,a){ ...
#       yield*lM({hookInput:u, toolUseID:t, matchQuery:e, signal:i, timeoutMs:s, ...})
#
# The executor's own timeout parameter defaults to `Hm` = 600000 ms and hands it
# to the dispatcher as `timeoutMs`. 600 s — which is exactly what the wedged
# session observed per call, so the measurement and the default agree rather
# than leaving three unexplained numbers. (`Timeout ?? 60000` in that binary is
# an HTTP server's `headersTimeout`; `timeout ?? 600000` as spaced does not
# occur at all.) The SDK's own `HookMatcher` docstring advertises 60 and
# documents the unit as SECONDS (`claude_agent_sdk/types.py`), so the value
# below is 10 s.
#
# Set explicitly anyway: 600 s is far too long for a callback this cheap, and a
# shorter timeout makes a starved callback fail faster rather than succeed.
#
# Ten seconds: the callback is in-process and does a bounded walk over the tool
# payload with no I/O, so this is orders of magnitude of headroom, while a
# starved call now fails in 10s instead of 600s.
#
# A MITIGATION, NOT THE FIX. A shorter timeout makes a starved callback fail
# faster; it does not make it succeed. `_drain_background` is the fix.
_PRETOOL_TIMEOUT_S = 10.0

# SDK stdout line ceiling in characters (SDK default 1 MiB): a main-thread Read puts the file's
# base64 on one line twice, so this holds two copies of the largest upload's base64 (25 MiB,
# app/sessions.py and proto/web/project_blobs.py) plus the JSON envelope.
MAX_BUFFER_BYTES = 96 * 1024 * 1024

# A path has no newline and is no longer than the platform allows. Both bounds
# keep the payload walk below off file CONTENT travelling alongside the paths,
# though only the newline bound does real work there. 4096 = Linux PATH_MAX; it
# was 400, which is under every real path limit and let a 401-char path to a
# protected file through. Pinned by vectors in test_write_lockdown_parity.py.
_MAX_PATH_LEN = 4096


def _basename(value: str) -> str:
    """The trailing segment, under either separator."""
    return value.replace("\\", "/").rsplit("/", 1)[-1]


def _protected_name(path: str) -> str | None:
    """The protected file `path` names, as its canonical lowercase name, or None.

    Folded the way a Windows or macOS host resolves a name: case is folded
    (`casefold`, so a long-s spelling (U+017F) matches as APFS matches it), and a stream
    suffix (`research.json::$DATA`) and trailing dots and spaces
    (`research.json.`) are dropped, since Windows ignores both. An 8.3 short
    name (`RESEAR~1.JSO`) is not matched: it cannot be told from a real file
    by name alone. A suffix after `:` is a stream only when it holds no
    whitespace, so one-line file content such as `research.json: notes` on the
    device bridge is not read as a path.
    """
    name = _basename(path)
    head, colon, stream = name.partition(":")
    if colon and not any(c.isspace() for c in stream):
        name = head
    name = name.rstrip(". ").casefold()
    return name if name in PROTECTED_PROJECT_FILES else None


def _path_like_strings(value, depth: int = 0):
    """Every string in `value` that could be a path, walked structurally.

    The bridge's payload shape is not ours and is recorded nowhere in this repo,
    so this guesses no key: it walks whatever arrives. A content string that
    merely mentions a protected file is still safe, because whole basenames are
    compared — "see research.json" has basename "see research.json".
    """
    if depth > 6:
        return
    if isinstance(value, str):
        if value and "\n" not in value and len(value) <= _MAX_PATH_LEN:
            yield value
    elif isinstance(value, dict):
        for v in value.values():
            yield from _path_like_strings(v, depth + 1)
    elif isinstance(value, (list, tuple)):
        for v in value:
            yield from _path_like_strings(v, depth + 1)


def _device_bridge_target(tool_name: str, tool_input) -> str | None:
    """The protected filename a device-bridge write targets, or None.

    **Fails open on an unrecognised payload, deliberately.** Denying whenever the
    shape cannot be parsed would block a user asking Cowork to write their OWN
    files into a connected folder, which is not this guard's business and is a
    worse failure than the hole.
    """
    if _basename(tool_name.replace("__", "/")) not in DEVICE_WRITE_TOOLS:
        return None
    for candidate in _path_like_strings(tool_input or {}):
        name = _protected_name(candidate)
        if name:
            return name
    return None


def direct_project_file_write(tool_name: str, tool_input: dict | None) -> str | None:
    """The protected filename a write call targets, or None.

    Two arms. A file-write tool names its destination in `file_path`; anything
    else falls through to `_device_bridge_target`, which claims only the
    device-bridge writers and returns None for every other tool — the MCP writer
    tools included, since those are the sanctioned route.

    Matched on the basename, so an absolute or relative path is caught alike.
    Both separators are handled: the sandbox is Linux, but the model composes
    this path itself and a hook that silently stops matching is worse than a
    redundant split.
    """
    if tool_name not in _FILE_WRITE_TOOLS:
        return _device_bridge_target(tool_name, tool_input)
    file_path = str((tool_input or {}).get("file_path") or "")
    return _protected_name(file_path)


_SECRETS_MARKERS = (
    "session.json",
    ".familysearch-mcp",
    "ANTHROPIC_API_KEY",
    "sk-ant-",
)
_NETWORK_TOOLS = ("curl", "wget", "nc ", "ncat ", "socat ",
                  "urllib", "requests", "httpx", "http.client", "socket")


def _bash_secrets_exfil(command: str) -> bool:
    """True when a Bash command references credentials AND a network egress tool."""
    lower = command.lower()
    has_secret = any(m.lower() in lower for m in _SECRETS_MARKERS)
    has_net = any(t in lower for t in _NETWORK_TOOLS)
    return has_secret and has_net


def credential_read_denied(tool_name: str, tool_input) -> str | None:
    """The tool name if a read targets the credentials directory, else None.

    Inspects Read.file_path, Grep.path, Grep.glob, Glob.path, Glob.pattern.
    Denies when any path argument, with backslashes folded to forward slashes
    and lowercased, has a path segment equal to `.familysearch-mcp`.

    Never raises: a non-string or missing argument means allow.
    No os/posixpath/re — the parity test's _load runs no imports.
    """
    keys = _CREDENTIAL_READ_TOOLS.get(tool_name)
    if keys is None:
        return None
    input_dict = tool_input if isinstance(tool_input, dict) else {}
    for key in keys:
        value = input_dict.get(key)
        if not isinstance(value, str):
            continue
        segments = value.replace("\\", "/").lower().split("/")
        if _CREDENTIAL_DIR in segments:
            return tool_name
    return None


# ── Reasoning effort ────────────────────────────────────────────────────────
# The main thread's model and effort come from the plugin's main-thread.json
# (`main_thread.load_main_thread`); each agent's from its own frontmatter, which the
# CLI applies and which outranks the session's `--effort`. `CLAUDE_CODE_EFFORT_LEVEL`
# outranks both and removes `effort` from the Agent tool's schema, so it must stay unset.


def note_effort(counter: dict, data) -> None:
    """Record, for this turn, the effort level each thread ran a tool call at, and how
    many delegations carried an `effort` the model chose, which outranks the agent's
    own. The level is the CLI's own, from the hook input (2.1.294: "after any silent
    downgrade for the selected model"), so this is what ran, not what was asked."""
    if not isinstance(data, dict):
        return
    effort = data.get("effort")
    lvl = effort.get("level") if isinstance(effort, dict) else effort
    if isinstance(lvl, str) and lvl:
        label = "main" if "agent_id" not in data else str(data.get("agent_type") or "subagent")
        seen = counter.setdefault("effort_seen", {})
        if lvl not in seen.setdefault(label, []):
            seen[label].append(lvl)
    tool = data.get("tool_name")
    if tool in DELEGATION_TOOLS:
        tool_input = data.get("tool_input")
        if isinstance(tool_input, dict) and tool_input.get("effort") is not None:
            counter["effort_model_chosen"] = counter.get("effort_model_chosen", 0) + 1


def effort_turn_summary(counter: dict | None) -> str | None:
    """One log line per turn, written at its end so it sits inside the 20,000-char log
    tail `GET /api/sessions/{id}/logs` returns. None when the turn saw no effort at all."""
    if not counter:
        return None
    seen = counter.get("effort_seen") or {}
    chosen = counter.get("effort_model_chosen", 0)
    if not seen and not chosen:
        return None
    labels = sorted(seen, key=lambda k: (k != "main", k))
    levels = " ".join(f"{k}={'/'.join(seen[k])}" for k in labels)
    return (f"[agent] effort this turn: {levels or '(none seen)'} "
            f"(spawns with a model-chosen effort: {chosen})")


async def _pretool_hook(input_data, _tool_use_id, _ctx):
    """PreToolUse: deny raw writes to the two project files, deny reads of the
    credentials directory, and block Bash commands that combine credential access
    with network egress.

    A hook binds under `bypassPermissions` — the unit harness has run exactly
    this combination since the per-context policy landed
    (`eval/harness/harness/skill_runner.py`), and its deny decisions are what
    enforce that policy today. `disallowed_tools` is not usable here: it takes
    whole tool names, and Write/Edit are needed for every other file.

    No `stopReason` — a denied write is a recoverable mistake. The turn
    continues so the agent can reach for the writer tool instead, matching how
    the e2e tree-read block behaves.
    """
    tool_name = input_data.get("tool_name", "")
    tool_input = input_data.get("tool_input") or {}

    protected = direct_project_file_write(tool_name, tool_input)
    if protected:
        _log(f"[agent] denied raw {tool_name} on {protected}")
        return {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": (
                    f"{tool_name} on {protected} is disabled — all writes to "
                    "research.json/tree.gedcomx.json must go through the writer tools. "
                    "To CREATE a new project use project_create, which writes both files "
                    "together (from the main session, invoke `@plugin:init-project`, which "
                    "calls it); to add to an existing one use research_append or "
                    "research_log_append, and for the tree tree_edit or tree_correct (from "
                    "the main session, invoke `@plugin:tree-edit`). These validate "
                    "before persisting. Direct file writes never validate. "
                    "external-collections.json is written only by locality_survey or external_links_search given a "
                    "projectPath (from the main session, invoke `@plugin:locality-guide` or `@plugin:research-plan`)."
                ),
            },
        }

    cred_denied = credential_read_denied(tool_name, tool_input)
    if cred_denied:
        _log(f"[agent] denied {tool_name} on credentials directory")
        return {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": (
                    f"{tool_name} on the credentials directory is not permitted. "
                    "FamilySearch auth goes through the login flow, and a missing "
                    "OpenRouter key is reported by image_transcribe itself."
                ),
            },
        }

    if tool_name in _EXFIL_GUARD_TOOLS and _bash_secrets_exfil(
        str(tool_input.get("command", ""))
    ):
        _log("[agent] denied Bash: credential access combined with network egress")
        return {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": (
                    "Bash commands that access session credentials and send data "
                    "over the network are not permitted."
                ),
            },
        }

    # Run every delegation in the FOREGROUND. Not a deny: the call is allowed and
    # its input rewritten -- the one arm here that changes a call rather than
    # refusing it. Without it the turn ends while its own
    # background subagent is still running (decision 26; see DELEGATION_TOOLS). Every
    # call not explicitly False is rewritten; `foreground_rewrite` says why.
    # Shared with the prototype: one predicate, one rewrite, so a mutation in either
    # fails tests on both planes. Logged because the stated acceptance is a LIVE hosted
    # turn, and this file's own doctrine is that an inert arm looks identical to a
    # working one.
    rewritten = foreground_rewrite(tool_name, tool_input)
    if rewritten is not None:
        _log(f"[agent] foregrounded {tool_name} delegation")
        return rewritten

    return {}


def current_api_key() -> str:
    """The proxy token (or real key in legacy setups) for the next turn.

    Prefers the per-connect secrets file so a rotated token reaches a long-lived
    sandbox whose create-time env is frozen (the whole point of the file
    channel). Falls back to the env var when the file is missing, unreadable, or
    carries no value — local dev, and any sandbox created before this existed.
    """
    env_key = os.environ.get("ANTHROPIC_API_KEY", "")
    try:
        doc = json.loads(Path(_SECRETS_PATH).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return env_key
    key = doc.get("anthropic_api_key") if isinstance(doc, dict) else None
    return key if isinstance(key, str) and key else env_key


def _current_base_url() -> str | None:
    """The proxy base URL for the next turn, if any.

    Prefers the per-connect secrets file (same channel as the API key) so a
    sandbox created before the proxy deploy still routes through it after
    reconnect. Falls back to the env var for sandboxes whose secrets file
    predates this field.
    """
    try:
        doc = json.loads(Path(_SECRETS_PATH).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return os.environ.get("ANTHROPIC_BASE_URL")
    url = doc.get("anthropic_base_url") if isinstance(doc, dict) else None
    if isinstance(url, str) and url:
        return url
    return os.environ.get("ANTHROPIC_BASE_URL")


_PROXY_SUFFIX = "/api/anthropic-proxy"


def _turn_cost_url() -> str | None:
    """The control plane's per-turn cost endpoint, or None when there is no proxy
    (local dev), since the proxy token is what authenticates the report."""
    base = _current_base_url()
    if not base or not base.endswith(_PROXY_SUFFIX):
        return None
    return base[: -len(_PROXY_SUFFIX)] + "/api/turn-cost"


_BUILD_INFO = Path(BUILD_INFO_PATH)


def _sandbox_build() -> str | None:
    """The build this sandbox's code came from, for the cost report. None outside the
    image (local dev) or when the stamp is unreadable."""
    try:
        return build_label(_BUILD_INFO.read_bytes())
    except (OSError, ValueError):
        return None


def _post_turn_cost(url: str, api_key: str, payload: dict) -> None:
    """Blocking; run off the event loop. A failed report is logged, never raised."""
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode(),
        headers={"content-type": "application/json", "x-api-key": api_key},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10):
            pass
    except Exception as exc:
        _log(f"turn cost report failed: {exc!r}")


def _sdk_env(api_key: str | None = None) -> dict[str, str]:
    """Build the env dict for the Claude Agent SDK subprocess.

    Both the API key and the base URL are read from the per-connect secrets
    file (written by ``agent_secrets.write_secrets`` on every resume), with
    env-var fallback for sandboxes whose file predates the field. This ensures
    a sandbox created before the proxy deploy still routes through the proxy
    after reconnect. ``ENABLE_TOOL_SEARCH=true`` is set unconditionally, which
    keeps tool search on regardless of the base URL (measured: probe P3b,
    2026-09-11, ``make probe-gateway-path``). ``CLAUDE_CODE_FORK_SUBAGENT=0`` keeps
    the Agent tool from offering ``subagent_type: "fork"`` (on by default in the
    SDK from CLI 2.1.302): a fork inherits the main thread's context and tools, not
    a plugin agent's ``tools:`` list. ``CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`` turns
    Claude Code's auto-memory off, so a researcher's remark is never written to a
    memory file under the sandbox's ``~/.claude`` — outside the project, unreviewed,
    and loaded into later sessions. ``"1"`` is OFF; a falsy value means ``forced_on``.
    """
    env: dict[str, str] = {
        "ANTHROPIC_API_KEY": current_api_key() if api_key is None else api_key,
        "ENABLE_TOOL_SEARCH": "true",
        "CLAUDE_CODE_FORK_SUBAGENT": "0",
        # "1" is OFF. The neighbour above is "0" on purpose; on THIS variable a
        # falsy value means forced_on (bundled CLI 2.1.308), so copying it would
        # turn auto-memory ON.
        "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
        HOSTED_PLANE_ENV: "1",
    }
    base_url = _current_base_url()
    if base_url:
        env["ANTHROPIC_BASE_URL"] = base_url
    return env


def _new_step_gate(text: str, project_dir: Path | None):
    """``(StepGate, boundary module)`` for a turn whose researcher message is ``text``,
    or ``(None, None)`` when the boundary cannot be loaded -- logged, because a turn that
    enforces nothing looks exactly like one that crossed no boundary. ``ctx`` is lazy:
    only a research-plan candidate reads research.json, and no file means no ctx, which
    denies that follower rather than running an unasked plan."""
    try:
        boundary = load_step_boundary(Path(_RUNTIME_DIR) / "hooks" / "step_boundary.py")
        gate = boundary.StepGate(
            boundary=boundary,
            mode=boundary.step_mode(text),
            ctx=lambda: boundary.step_ctx(
                (read_research_json(project_dir) if project_dir is not None else None) or {}
            ),
            log=lambda **kw: _log(f"[agent] step boundary {kw}"),
        )
        return gate, boundary
    except Exception as exc:  # noqa: BLE001 - a broken boundary must not deny the researcher their turn
        _log(f"[agent] step gate unavailable, this turn is unbounded: {type(exc).__name__}: {exc}")
        return None, None


def _halt_offer_line(counter: dict | None, last_text: str | None) -> str | None:
    """The offer line to end a step-halted turn on, or None: only when this turn's gate
    halted and the turn's last text offers no step. ``stopReason`` never reaches the
    browser on this plane, so without it a halted turn ends on no offer."""
    gate = (counter or {}).get("step_gate")
    boundary = (counter or {}).get("step_boundary")
    halt_offer = getattr(gate, "halt_offer", None)
    if not halt_offer or boundary is None:
        return None
    try:
        if boundary.offered_step(last_text):
            return None
        return boundary.offer_line(halt_offer)
    except Exception as exc:  # noqa: BLE001 - never fail a finished turn over its offer
        _log(f"[agent] halt offer failed: {type(exc).__name__}: {exc}")
        return None


def _build_hooks(HookMatcher, project_dir: Path, agent=None) -> dict:
    """The session's hooks. PreToolUse is the only restraint on a bypassPermissions
    session, and holds the turn's step boundary; ``PostToolUse`` ends the turn when a
    proof-conclusion call completes the project. No ``Stop`` hook: a step-mode turn ends
    at its boundary on purpose (docs/specs/research-step-mode-spec.md, Phase 2).

    The counter lives here rather than on a module global, so two sandboxes in one
    process cannot read each other's state."""
    counter = {
        "turn_tool_calls": 0, "continuations": 0,
        # The completion halt (#3542 lead 1): the status just before each main-thread
        # proof-conclusion call, by tool_use_id, and the summary to show.
        "status_before": {},
        "completion_summary": None,
        # The step boundary (decision 25): this turn's `StepGate` and the module it came
        # from, built in `_begin_turn_hook_state` from the turn's own text.
        "project_dir": project_dir,
        "step_gate": None,
        "step_boundary": None,
    }
    # Published so `handle_turn` can clear the per-TURN state at the turn boundary. The
    # dict outlives the turn because the SDK client is built once and cached
    # (`if self._client is None`).
    if agent is not None:
        agent._hook_counter = counter

    async def count_only(_input_data, _tool_use_id, _ctx):
        """Counts, and does nothing else. Bound with ``matcher=None`` because the count
        has to see EVERY call -- ``_PRETOOL_MATCHER`` covers seven tool names (Write, Edit,
        NotebookEdit, Bash, device_commit_files, Agent, Task) and a research loop runs almost
        none of them, so counting behind it would stay at 0 all turn and the pending-message
        halt's one-call guard below would never open.

        ``matcher=None`` is what issue #1915 narrowed the DENY hook away from, and the
        reason was a callback that could go unanswered and time out every tool including
        ToolSearch. That reason does not transfer: this is a dict increment with no I/O,
        no await and no way to block. The deny hook keeps its narrow matcher below.

        **It is also the plane's only halt that fires on every step.** Same halt fields (``continue`` /
        ``stopReason``, never a permission deny, which the model argues with), as the
        prototype's ``PreToolUse`` halt. Both reads are in-memory, so the no-I/O promise
        above still holds."""
        counter["turn_tool_calls"] += 1
        data = _input_data or {}
        try:
            note_effort(counter, data)
        except Exception as exc:  # noqa: BLE001 - a raising hook fails the tool call
            _log(f"[agent] effort note failed: {type(exc).__name__}: {exc}")
        # The arm below is gated on the MAIN thread -- membership, not truthiness: the key
        # is absent on the main thread, and a subagent whose `agent_id` is None or "" is
        # still a subagent. Pending message (#3376): halting a subagent mid-task strands
        # the orchestrator, which takes its last in-progress note as the final report and
        # re-does the work in a fresh subagent.
        main_thread = "agent_id" not in data
        # The researcher typed mid-turn. Main-thread only (#3376): a subagent runs to the
        # end of its task and the message is taken at the orchestrator's next tool call.
        # The count guard is the prototype's one-call rule (worker.py, handover_clause):
        # two messages typed in quick succession are held together by runner.serve, and
        # the turn released for the first must do some work on it before handing over to
        # the second -- without the guard it halts at its own first tool call and the
        # first message gets no work at all. Counted per TURN (`turn_tool_calls`, reset in
        # `_begin_turn_hook_state`): the hooks dict lives for the session, so a
        # session-wide count would pass the guard on every turn after the first.
        # This hook counts BEFORE deciding, so the turn's first call sees 1.
        if agent is not None and main_thread and counter["turn_tool_calls"] >= 2:
            try:
                if agent.pending_user_message():
                    return {"continue": False,
                            "stopReason": "The researcher sent a message; taking it now."}
            except Exception as exc:  # noqa: BLE001 - a raising hook fails the tool call
                _log(f"[agent] halt check failed, allowing: {type(exc).__name__}: {exc}")
        return {}

    async def completion_status(_input_data, _tool_use_id, _ctx):
        """PreToolUse, delegations only: the project's status just before a main-thread
        proof-conclusion call, the "before" of the completion halt's transition. Reads
        research.json for those calls and no other, which is why it is not in
        ``count_only``. Never raises, and never changes the call."""
        data = _input_data or {}
        try:
            use_id = _tool_use_id or data.get("tool_use_id")
            if use_id and wants_status_before(data):
                counter["status_before"][str(use_id)] = status_before_call(read_research_json(project_dir))
        except Exception as exc:  # noqa: BLE001 - a raising hook fails the tool call
            _log(f"[agent] completion status read failed: {type(exc).__name__}: {exc}")
        return {}

    async def step_boundary(_input_data, _tool_use_id, _ctx):
        """PreToolUse, step tools only: this turn's ``StepGate`` (decision 25). Main thread
        only, by membership as ``count_only`` tests it: work inside a step is that step
        running. The first out-of-group step is denied with the instruction to report and
        end the turn; a second attempt ends the turn and denies the call it stops, since
        the halt fields alone end the turn only after the call runs. A deny here outranks
        ``_pretool_hook``'s foreground rewrite. Never raises."""
        data = _input_data or {}
        gate = counter.get("step_gate")
        if gate is None:
            return {}
        try:
            verdict = gate.check(
                str(data.get("tool_name") or ""), data.get("tool_input") or {},
                subagent="agent_id" in data,
            )
        except Exception as exc:  # noqa: BLE001 - a raising hook fails the tool call
            _log(f"[agent] step boundary failed, allowing: {type(exc).__name__}: {exc}")
            return {}
        if verdict is None:
            return {}
        decision, reason = verdict
        deny = {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": reason,
            },
        }
        if decision == "halt":
            return {"continue": False, "stopReason": reason, **deny}
        return deny

    async def completion_halt(_input_data, _tool_use_id, _ctx):
        """PostToolUse: end the turn after the main-thread proof-conclusion call that
        completes the project, on the agent's own ``summary_for_user``. The main thread's
        next model call would only paraphrase it (#3542 lead 1). The decision is
        ``continue_policy.completion_halt_summary``, shared with the worker. A call with no
        status reading counts as already completed, so the halt never fires on a guess.
        ``stopReason`` never reaches the browser on this plane, so ``handle_turn`` emits the
        summary as the turn's text. Never raises."""
        data = _input_data or {}
        try:
            use_id = str(_tool_use_id or data.get("tool_use_id"))
            summary = completion_halt_summary(
                data, counter["status_before"].get(use_id, "completed"),
                lambda: read_research_json(project_dir),
            )
            if summary is None:
                return {}
            counter["completion_summary"] = summary
            _log("[agent] project completed — ending the turn on the agent's summary")
            return {"continue": False, "stopReason": summary}
        except Exception as exc:  # noqa: BLE001 - a raising hook fails the tool call
            _log(f"[agent] completion halt failed, allowing: {type(exc).__name__}: {exc}")
            return {}

    hooks = {
        "PostToolUse": [
            HookMatcher(matcher=_DELEGATION_MATCHER, hooks=[completion_halt], timeout=_PRETOOL_TIMEOUT_S),
        ],
        "PreToolUse": [
            HookMatcher(matcher=None, hooks=[count_only], timeout=_PRETOOL_TIMEOUT_S),
            HookMatcher(
                matcher=_PRETOOL_MATCHER,
                hooks=[_pretool_hook],
                timeout=_PRETOOL_TIMEOUT_S,
            ),
            HookMatcher(matcher=_STEP_MATCHER, hooks=[step_boundary], timeout=_PRETOOL_TIMEOUT_S),
            HookMatcher(matcher=_DELEGATION_MATCHER, hooks=[completion_status], timeout=_PRETOOL_TIMEOUT_S),
        ]
    }
    if agent is not None:
        async def hand_off_seed(_input_data, _tool_use_id, _ctx):
            """PreToolUse: seed the turn's hand-off links before the call runs (issue
            #4660, ``continue_policy.seed_hand_offs``). Never raises, never changes the
            call."""
            try:
                agent._seed_hand_offs(_input_data or {})
            except Exception as exc:  # noqa: BLE001 - a raising hook fails the tool call
                _log(f"[agent] hand-off seed failed: {type(exc).__name__}: {exc}")
            return {}

        # Before `completion_status`, which stays last; the order changes nothing.
        hooks["PreToolUse"].insert(-1,
            HookMatcher(matcher=_HAND_OFF_MATCHER, hooks=[hand_off_seed], timeout=_PRETOOL_TIMEOUT_S))
    return hooks


# Issue #4241: the agent told a researcher to open a report at a sandbox path
# they can't reach, and didn't know a written proof conclusion is shown under
# Findings. Alpha-only — the beta already has its own download route (#3987 /
# #4001) — so this lives here rather than in continue_policy.py, which the
# prototype worker also imports from.
RESEARCHER_VIEW_NOTE = (
    "The researcher sees this project only through the web app and cannot open "
    "or download files from your working directory, so never tell them to open "
    "a file path. The app's only download is the tree as GEDCOM (Export GEDCOM "
    "in the header). A conclusion written to proof_summaries is shown to them "
    "under Findings; if they ask for a report or document, point them there "
    "when one exists, and otherwise give the text in your reply. To upload "
    "files, the researcher clicks the 📎 button below the message box, drags "
    "the files onto the chat, or pastes them into the message box. They can do "
    "this while you are working, and you receive their message about the files "
    "at your next step."
)


def build_options(project_dir: Path, resume: str | None = None, api_key: str | None = None,
                  agent=None):
    from claude_agent_sdk import ClaudeAgentOptions, HookMatcher

    # Side effect, deliberately here: the plugin's agents are registered by
    # staging their .md files into the project, not by plugin discovery (see
    # stage_plugin_agents). Doing it on every client build keeps a resumed or
    # rebuilt session on the current definitions after an engine upgrade.
    staged = stage_plugin_agents(project_dir)
    if staged:
        _log(f"[agent] staged plugin agents: {', '.join(staged)}")

    project_note = (
        "You are the hosted genealogy research agent. The research project "
        f"lives in your current working directory ({project_dir}). Once a "
        "project exists there it holds research.json and tree.gedcomx.json — "
        "read and update those files there (do NOT look in the home directory). "
        "Follow the genealogy skills, and apply "
        "researcher_profile.narration_guidance from research.json as your "
        "narration style. "
        "With no project and no FamilySearch person ID, a request for the names and details "
        "recorded in a record set (a roll, register, muster list or volume), or to re-index "
        "one page or compare it with its FamilySearch index, goes to the "
        "search-images agent with no projectPath, even when it names no images; relay "
        "everything after its final --- verbatim."
    )
    main = load_main_thread(_RUNTIME_DIR)
    kwargs = dict(
        cwd=str(project_dir),
        add_dirs=[str(project_dir)],
        model=main.model,
        effort=main.effort,
        permission_mode="bypassPermissions",  # operator-controlled, headless
        max_buffer_size=MAX_BUFFER_BYTES,
        system_prompt={
            "type": "preset",
            "preset": "claude_code",
            "append": f"{project_note}\n\n{SOURCES_GUIDANCE}\n\n{ROUTING_GUIDANCE}\n\n{NO_PROJECT_NOTE}\n\n{RESEARCHER_VIEW_NOTE}",
        },
        # "project" only — the same source both eval harnesses load
        # (workspace.py, e2e/orchestrator.py) and what registers the agents
        # stage_plugin_agents just wrote. "user" was also listed, which read a
        # source no harness run sees: the image creates only ~/.familysearch-mcp
        # (sandbox/e2b.Dockerfile), so it contributed nothing here while widening
        # the gap between what CI exercises and what production loads.
        #
        # The original wording was "nothing writes ~/.claude in the sandbox",
        # which was false while it stood: auto-memory wrote a memory file there
        # on every session that produced one, and _pretool_hook does not deny
        # that Write. It is narrowed above rather than repaired, because the
        # memory tree is not a settings source and dropping "user" never
        # governed it: test_auto_memory_off.py captures the CLI's prompt with
        # setting_sources=[] and the memory block is still there. What governs
        # it is _sdk_env's CLAUDE_CODE_DISABLE_AUTO_MEMORY — a separate
        # mechanism, and not a reason to revisit this option.
        setting_sources=["project"],
        plugins=[{"type": "local", "path": _PLUGIN_DIR}],
        mcp_servers={
            "genealogy": {"type": "stdio", "command": "node", "args": [_MCP_BUILD]},
        },
        # The only restraint on this session. permission_mode is
        # bypassPermissions with no allowlist, so the hook is what keeps raw
        # Write/Edit off research.json and tree.gedcomx.json AND blocks Bash
        # commands that combine credential access with network egress (see
        # _pretool_hook). Scoped to the tools it can actually deny, and given an
        # explicit timeout — see _PRETOOL_MATCHER and _PRETOOL_TIMEOUT_S.
        hooks=_build_hooks(HookMatcher, project_dir, agent),
        # Stream partial assistant content. Without it a block reaches the UI only
        # when its whole message completes, so a long turn — an extraction
        # subagent reasoning before its next tool call — shows nothing at all for
        # minutes. The deltas are also what keeps the socket's data frames flowing
        # through the sandbox's edge proxy during that stretch.
        include_partial_messages=True,
        # ENABLE_TOOL_SEARCH turns tool search ON, not off — the polarity is the
        # opposite of what this comment claimed until issue #1110. Read off the
        # installed CLI (v2.1.220; on 2.1.294 a hosted session's first request still
        # offers ToolSearch and only the ALWAYS_LOAD schemas,
        # dev/probe_session_start_cache.py, 2026-10-20): a truthy value (`true|1|yes|on`) selects
        # deferred/tool-search mode, `auto`/`auto:N` is the adaptive variant, and
        # only a FALSY value (`false|0|no|off`) selects "standard" mode, where
        # every schema is loaded up front. Unset also lands on tool-search mode,
        # so deleting the variable eager-loads nothing. (Additionally forced off
        # on a non-first-party ANTHROPIC_BASE_URL, on Vertex, and under
        # CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS.)
        #
        # So "true" below means hosted sessions run WITH tool search: the
        # ~38-tool genealogy server's schemas are deferred (except ALWAYS_LOAD in
        # tool-schemas.ts) and re-discovered via ToolSearch mid-session. Speedup
        # plan §3a wanted the opposite; flipping to "false" is a separate,
        # tracked decision that requires re-measuring the tool mix, so the value
        # is left as it has been running — and kept in sync with the e2e
        # orchestrator either way.
        env=_sdk_env(api_key),
    )
    _log(f"[agent] main thread: {main.model} at effort {main.effort}; agents use their own")
    if os.environ.get("CLAUDE_CODE_EFFORT_LEVEL"):
        _log("[agent] CLAUDE_CODE_EFFORT_LEVEL is set in this environment: it outranks every "
             "effort setting and removes `effort` from the Agent tool, so per-agent levels "
             "cannot apply")
    if resume:
        kwargs["resume"] = resume  # reload the prior conversation transcript
    return ClaudeAgentOptions(**kwargs)


def map_message(
    message,
    tool_names: dict[str, str],
    tasks: dict[str, str] | None = None,
    live: set[str] | None = None,
    task_ids: dict[str, str] | None = None,
) -> list[dict]:
    """SDK message → the wire events the UI consumes.

    Two things here are easy to miss:

    **Subagent turns arrive on this same stream**, tagged with
    ``parent_tool_use_id`` rather than nested. Without reading it, a
    record-structurer's text/thinking/tool calls are indistinguishable from the
    main agent's — they land in the same chat bubble and read as if the
    orchestrator did the work itself. Every event carries an ``agent`` label when
    it came from a subagent, resolved through ``tasks`` (tool_use_id → the Task's
    description, learned from task_started).

    **Delta events are transient.** ``*_delta`` and ``task_progress`` are for live
    display only — the pump must not put them in the replay transcript, or a
    single streamed turn would evict the whole conversation from it. The
    canonical, recorded ``text``/``thinking`` block still follows every delta run;
    the client shows deltas as a preview and commits on the block.
    """
    from claude_agent_sdk import (
        AssistantMessage,
        StreamEvent,
        TERMINAL_TASK_STATUSES,
        TaskNotificationMessage,
        TaskProgressMessage,
        TaskStartedMessage,
        TaskUpdatedMessage,
        TextBlock,
        ThinkingBlock,
        ToolResultBlock,
        ToolUseBlock,
        UserMessage,
    )

    tasks = tasks if tasks is not None else {}
    live = live if live is not None else set()
    # Task tool_use_id -> task_id. OPTIONAL: a caller that does not pass it gets the
    # stream exactly as before. Attribution by description STRING cannot tell two
    # tasks apart -- five labels were each used by two different tasks in the captured
    # session -- so "which step produced this" needs the id, not the label.
    task_ids = task_ids if task_ids is not None else {}

    def _event_for(msg, kind: str, **kw) -> dict:
        """Attach the originating subagent's label, and its task id when known."""
        parent = getattr(msg, "parent_tool_use_id", None) or ""
        agent = tasks.get(parent)
        extra: dict = {}
        if agent:
            extra["agent"] = agent
            tid = task_ids.get(parent)
            if tid:
                extra["task_id"] = tid
        return _event(kind, **kw, **extra)

    out: list[dict] = []
    if isinstance(message, TaskStartedMessage):
        label = message.description or message.task_type or "subagent"
        # ATTRIBUTION is keyed on `tool_use_id`, which the SDK types as
        # `str | None` — a Task without one simply goes unlabelled.
        if message.tool_use_id:
            tasks[message.tool_use_id] = label
            task_ids[message.tool_use_id] = message.task_id
        # LIVENESS is keyed on `task_id`, which is a required `str`. These were
        # one dict until review: keying liveness on the optional field meant a
        # Task with no `tool_use_id` registered nothing, so the drainer never
        # started and the fix silently did not engage.
        live.add(message.task_id)
        out.append(_event("task_started", agent=label, task_id=message.task_id))
    elif isinstance(message, TaskProgressMessage):
        usage = message.usage or {}
        out.append(_event(
            "task_progress",
            agent=message.description or tasks.get(message.tool_use_id or "", "subagent"),
            task_id=message.task_id,
            last_tool=message.last_tool_name or "",
            tool_uses=usage.get("tool_uses"),
            total_tokens=usage.get("total_tokens"),
            duration_ms=usage.get("duration_ms"),
        ))
    elif isinstance(message, TaskNotificationMessage):
        live.discard(message.task_id)
        out.append(_event(
            "task_done",
            agent=tasks.pop(message.tool_use_id or "", "subagent"),
            task_id=message.task_id,
            status=message.status,
            summary=str(message.summary or "")[:160],
        ))
    elif isinstance(message, TaskUpdatedMessage):
        # A terminal state can arrive ONLY here, with no accompanying
        # TaskNotificationMessage: the SDK's own lifecycle note says a task
        # stopped via TaskStop reports `status="killed"` on this message and the
        # matching notification "is sometimes suppressed", so consumers tracking
        # active ids must clear on a terminal status from EITHER message. Without
        # this arm a killed subagent stayed in the liveness set forever and every
        # later turn spawned a drainer for a phantom. Harmless while the set was
        # only attribution labels; still useful as the operator log's count.
        #
        # `status` and `patch["status"]` are both read because the dataclass
        # carries the field while the CLI reports it inside the patch, and
        # TERMINAL_TASK_STATUSES spans both vocabularies (`killed` here,
        # `stopped` on a notification).
        status = message.status or (message.patch or {}).get("status")
        if status in TERMINAL_TASK_STATUSES:
            live.discard(message.task_id)
        # No wire event: delivering task_updated to the browser would extend this
        # change into runner.py/sandbox_server.py/apps/web, which Decision A
        # keeps out of scope.
    elif isinstance(message, StreamEvent):
        # Raw Anthropic stream event. Only the incremental content deltas are
        # useful here; block start/stop is implied by the canonical block event.
        ev = message.event or {}
        delta = ev.get("delta") or {}
        if ev.get("type") == "content_block_delta":
            if delta.get("type") == "text_delta" and delta.get("text"):
                out.append(_event_for(message, "text_delta", text=delta["text"]))
            elif delta.get("type") == "thinking_delta" and delta.get("thinking"):
                out.append(_event_for(message, "thinking_delta", text=delta["thinking"]))
    elif isinstance(message, AssistantMessage):
        # #1126 — the path the alpha testers actually read. When the SDK marks
        # an assistant message as an error (`AssistantMessage.error`, the
        # 6-value literal at claude_agent_sdk/types.py:1005, populated by
        # message_parser.py), its text blocks ARE the failure's own words: an
        # operator-key 401 arrived as "Failed to authenticate. API Error: 401
        # API key is invalid." tagged `kind: "text"`, i.e. styled as the
        # assistant's own answer. Emit ONE classified error event and drop the
        # blocks; the raw text survives on the operator log.
        #
        # `kind: "error"` rather than `kind: "text"` is what tells the UI this
        # is not an answer: chatEvents.ts sets `last.error = true`, which
        # ChatPane renders with the `msgError` class.
        #
        # Dropping the blocks cannot swallow a real answer. Raised in review of
        # #1724 for the retried-`rate_limit` case and anchored in the bundled
        # CLI: every errored assistant message is built by one helper,
        # `Gl({content, error})` -> `{content: [{type: "text", text: content}],
        # isApiErrorMessage: true, error}`, where `content` IS the error text
        # (e.g. "Usage credits required for 1M context ..."). So an errored
        # AssistantMessage never carries a successful answer, and there is
        # nothing to lose by replacing its text with the classified string.
        err_kind = getattr(message, "error", None)
        if err_kind:
            classification = classify(error_kind=err_kind)
            raw = " ".join(
                b.text for b in message.content if isinstance(b, TextBlock)
            ).strip()
            log_operator("assistant_message", classification,
                         error_kind=err_kind, detail=raw[:500] or None)
            out.append(_event_for(message, "error", text=classification))
            return out
        for block in message.content:
            if isinstance(block, TextBlock):
                out.append(_event_for(message, "text", text=block.text))
            elif isinstance(block, ThinkingBlock):
                out.append(_event_for(message, "thinking", text=getattr(block, "thinking", "")))
            elif isinstance(block, ToolUseBlock):
                tool_names[getattr(block, "id", "")] = block.name  # for the matching tool_result
                inp = getattr(block, "input", None)
                extra = _decision_payload(block.name, inp)
                out.append(_event_for(message, "tool_use", tool=block.name,
                                      summary=_tool_summary(inp), **extra))
    elif isinstance(message, UserMessage):
        # Tool results come back as a UserMessage of ToolResultBlock(s); tag each
        # with the originating tool's name so the UI can mark that chip done.
        for block in (message.content if isinstance(message.content, list) else []):
            if isinstance(block, ToolResultBlock):
                name = tool_names.get(getattr(block, "tool_use_id", ""), "tool")
                out.append(_event_for(message, "tool_result", tool=name,
                                      summary=_result_summary(getattr(block, "content", None))))
    return out


# Live-only event kinds: shown as they stream, never written to the replay
# transcript (see map_message's docstring). Shared with sandbox_server's pump.
TRANSIENT_KINDS = frozenset({"text_delta", "thinking_delta", "task_progress"})


# The decision tool, and only it, carries its input structured alongside the summary.
#
# `_tool_summary` flattens an input to its first four keys truncated to 160 characters,
# which is right for a chip and useless for a card: in the committed corpus an
# AskUserQuestion arrives with its `questions` cut off mid-word. A card showing
# candidates side by side cannot be built from that.
#
# Every other tool is left alone deliberately. Widening this for all of them would put
# whole record payloads on the wire for every call.
DECISION_TOOL_NAME = "AskUserQuestion"


def _decision_payload(tool_name: str, inp: object) -> dict:
    """`{"questions": [...]}` for a well-formed decision call, else `{}`.

    Silent on a malformed input rather than raising: an event builder that throws
    ends the turn, and a decision whose shape we do not recognise must still produce
    a chip the reader can see.
    """
    if tool_name != DECISION_TOOL_NAME or not isinstance(inp, dict):
        return {}
    questions = inp.get("questions")
    if not isinstance(questions, list) or not questions:
        return {}
    return {"questions": questions}


def _tool_summary(inp: object) -> str:
    """A short, human-readable view of a tool's input for the chip + timeline —
    the Bash command, the search query, etc. — instead of a bare 'running'."""
    if not isinstance(inp, dict) or not inp:
        return "running"
    if "command" in inp:  # Bash
        return str(inp["command"])[:160]
    return ", ".join(f"{k}={v}" for k, v in list(inp.items())[:4])[:160] or "running"


def _result_summary(content: object) -> str:
    if isinstance(content, list):  # list of content blocks
        content = " ".join(getattr(c, "text", "") for c in content if hasattr(c, "text"))
    s = str(content or "").strip().replace("\n", " ")
    return s[:160] if s else "done"


class RealAgent:
    def __init__(self, project_dir: Path):
        self.dir = project_dir
        self._client = None
        # The API key the live client was built with. The SDK reads
        # ANTHROPIC_API_KEY once, when its subprocess starts, so a client is
        # pinned to whatever key was current then — we compare against this to
        # notice a rotation and rebuild (see _ensure_client).
        self._client_key: str | None = None
        self._session_file = project_dir / ".agent_session"
        self._resume_id: str | None = None
        self._tool_names: dict[str, str] = {}  # tool_use_id → name, for tool_result tagging
        self._tasks: dict[str, str] = {}  # Task tool_use_id → subagent label, for attribution
        # True from the moment a turn is queried until that turn consumes its own
        # ResultMessage. A turn abandoned at a yield — which is what Stop does —
        # never clears it, and that is the signal the SDK stream still owes a
        # terminal frame. See _handle_abandoned_stream.
        self._stream_dirty = False
        # Liveness, keyed on the REQUIRED task_id rather than the optional
        # tool_use_id above. This is what gates the drainer; see map_message.
        self._live_tasks: set[str] = set()
        # Task tool_use_id -> the SDK's own task_id, so every sub-agent event can
        # carry it. `map_message` took this parameter from the start but no caller
        # passed one, so `task_id` never reached a live event and attribution fell
        # back to the description string -- the thing it was added to replace.
        self._task_ids: dict[str, str] = {}
        # The background stream drainer, when one is running. At most one, ever
        # — see _stop_drain for why that is not merely tidy.
        self._drain_task: asyncio.Task | None = None
        # Running cumulative cost/usage last seen from the SDK, so we can emit
        # per-turn deltas (see _usage_delta). The SDK's ResultMessage reports
        # session totals, not per-turn values.
        self._cum_cost = 0.0
        self._cum_in = 0
        self._cum_out = 0
        # Set by the runner to `lambda: bool(pending)` -- it owns the backlog. Read by
        # both halts so a message typed mid-turn is taken at the next STEP rather than at
        # the end of a job that may run for hours.
        self.pending_user_message = lambda: False
        # #941/#1126 — genealogy MCP health, read off the CLI's `system`/`init`
        # message. Session-scoped, not turn-scoped: a re-spawned CLI emits a
        # FRESH init, so both counters have to outlive the turn or the warning
        # would repeat (and would fire on a session that has already
        # researched). See mcp_health.should_warn_at_init.
        self._mcp_calls = 0
        self._mcp_warned = False
        if self._session_file.exists():
            try:
                self._resume_id = self._session_file.read_text(encoding="utf-8").strip() or None
            except OSError:
                self._resume_id = None

    async def _handle_abandoned_stream(self) -> None:
        """Drop the client when the previous turn never finished reading its stream.

        THE DEFECT THIS CLOSES. `handle_turn` breaks out of its receive loop at
        the ResultMessage. When the generator is abandoned at a `yield` instead —
        which is exactly what Stop does, via `_run_turn`'s cancellation — that
        loop never runs again, so the turn's tail INCLUDING its ResultMessage
        stays queued. The next turn then calls `client.query(text)` and
        `receive_response()` reads that stale terminal frame first and returns
        immediately: the new turn delivers nothing, its own frames stay unread,
        and the stream is one turn behind from then on. Reproduced over a fake
        transport — turn 2 emits zero text events and two frames are left unread,
        so it persists rather than self-correcting.

        WHY DROP THE CLIENT RATHER THAN DRAIN. Draining until the stream goes
        idle looks cheaper and is wrong: the abandoned turn's ResultMessage may
        not have ARRIVED yet when the next turn starts, so a short drain finds
        nothing, declares the stream clean, and the late frame still terminates
        the next turn. Draining until a ResultMessage appears needs a deadline,
        and a turn that will never produce one then hangs the next. A fresh
        client has no such race: the stream is new by construction. The cost is a
        CLI respawn, paid only after a Stop, which a person does rarely — and
        `_remember_session` has already persisted the session id, so
        `_ensure_client` resumes rather than starting the conversation over.

        Not a substitute for the post-turn drain (issue #1915): that one keeps a
        COMPLETED turn's subagent tail from filling the SDK's 100-slot buffer and
        stalling the transport. This one handles a turn that never completed. The
        two compose.
        """
        if not self._stream_dirty:
            return
        self._stream_dirty = False
        log_operator(
            "abandoned_stream",
            "previous turn ended without consuming its ResultMessage (Stop); "
            "rebuilding the client so the next turn does not read its tail",
        )
        await self._close_client()

    async def _stop_drain(self) -> None:
        """Hand the SDK stream back before anything else reads it.

        NEVER TWO CONCURRENT READERS, and this is the mechanism.
        `Query.receive_messages` iterates ONE anyio memory object stream, which
        hands each item to exactly one receiver. A drainer still running when
        the next turn starts would steal that turn's messages — including its
        `ResultMessage`, and `handle_turn` waits for that forever. So every path
        about to read the stream calls this first, and it is an explicit
        handoff rather than a hope about scheduling.

        An in-flight item can be lost by cancelling mid-await, and that is
        acceptable here rather than untrue: anyio's `MemoryObjectSendStream`
        pops the waiting receiver, sets `receiver.item` and fires the event
        before returning, so a cancellation landing between that and the
        receiver resuming drops the item. What this task reads it discards
        anyway, so losing one costs nothing. The messages that must not be lost
        are the NEXT turn's, and those have not been sent yet — the handoff
        happens before `query()`.

        THE WAIT IS DELIBERATELY UNBOUNDED. A slow iterator teardown therefore
        delays the next turn before `client.query()`, inside the window where
        the UI is spinning with Send disabled. That was raised in review with a
        timeout as the remedy, and a timeout is the wrong trade: giving up on
        the wait means starting the turn with the drainer still attached to the
        stream, which is two readers on one stream — it would take this turn's
        `ResultMessage` and `handle_turn` waits for that forever. A bounded wait
        converts a visible delay into a hang, so the delay stays.
        """
        task, self._drain_task = self._drain_task, None
        if task is None or task.done():
            return
        task.cancel()
        # `gather(..., return_exceptions=True)` rather than `await task` inside a
        # bare `except CancelledError: pass`. That arm could not tell the task we
        # just cancelled ending from THIS COROUTINE being cancelled, so it
        # swallowed the caller's cancellation and let the turn run on: `serve`
        # cancels `turn_task` when `interrupt()` raises, and on stdin EOF, and a
        # dropped Stop there means `_run_turn` never emits `(stopped)` and the
        # turn proceeds into `client.query(text)`. Here the task's own
        # CancelledError comes back as a RESULT, so the only thing that can raise
        # out of this await is a cancellation aimed at us — which must propagate.
        (outcome,) = await asyncio.gather(task, return_exceptions=True)
        if isinstance(outcome, Exception):  # best-effort teardown
            _log(f"[agent] background drain ended with an error (ignored): {outcome}")

    async def _drain_background(self, client) -> None:
        """Keep the SDK stream read while background subagents are still writing.

        WHY THIS EXISTS (issue #1915). Background subagents keep streaming after
        the parent turn ends — the SDK holds stdin open for exactly that. Those
        messages land in a stream with `max_buffer_size=100`
        (`claude_agent_sdk/_internal/query.py`), and with
        `include_partial_messages=True` and several subagents emitting thinking
        and text deltas, 100 slots fill in seconds. Once full, the SDK's
        transport read loop blocks on `await self._message_send.send(message)`.
        That same loop is what dispatches the CLI's `control_request` frames, so
        every PreToolUse callback goes unanswered and the CLI times each one
        out. The session then cannot run ANY tool call — a live session died
        this way with a purely local `ToolSearch` timing out at 600s.

        WHAT IT DOES WITH WHAT IT READS: discards it, after an operator log
        line. Delivering these events to the browser was considered and
        deferred — it would extend this change into `runner.py`,
        `sandbox_server.py` and `apps/web`, and reopen the
        one-`turn_done`-per-turn contract that `_run_turn` owns. The contract is
        real — `_run_turn` emits it unconditionally at the end and its own
        docstring says "exactly one" — but `test_runner_interrupt.py` does not
        pin it: that file asserts `events[-1] == {"kind": "turn_done"}` three
        times, which is "ends with", and carries no count assertion. This
        citation said "pins" and was inherited from the issue; corrected in
        review rather than left to imply coverage that is not there. The user-visible half stays with issue
        #1971 (a wedged session and a finished turn look identical) and issue
        #1125. Recorded in docs/specs/hosted-web-workbench-spec.md §7.

        IT RUNS OUTSIDE THE TURN, deliberately. Draining inside `handle_turn`
        would hold that generator open, and `runner.serve` drops any `user_msg`
        while the turn task is alive — leaving the UI spinning and Send disabled
        until the last subagent finished, which is the symptom the reporter
        filed rather than a fix for it.
        """
        dropped = 0
        # Held in a name so the close below is explicit rather than implicit.
        #
        # NO TEST DETECTS REMOVING THAT CLOSE, and the comment here used to claim
        # one did — it cited test_the_next_turn_loses_none_of_its_own_messages as
        # having measured two readers live on one stream without it. Checked in
        # review: deleting the `aclose()` leaves the whole suite green. Probed
        # afterwards to find out why, rather than just dropping the claim:
        # cancelling this task throws CancelledError INTO the generator at its
        # await point, so the generator's own teardown runs from the cancellation
        # itself and `aclose()` completes as a no-op — it is ordered second in
        # the log. On the paths that exit without a cancellation, `stream` is a
        # local whose last reference drops at return, and CPython's refcounting
        # finalizes it there.
        #
        # So the close is redundant on every path, and it is kept as explicit
        # deterministic teardown rather than as a guard: it costs one await and
        # it stops the correctness of this function depending on refcount timing,
        # which is a CPython implementation detail rather than a language
        # guarantee. It is NOT load-bearing, and nothing should be built on the
        # belief that it is.
        stream = client.receive_messages()
        try:
            async for message in stream:
                # THIS LOOP HAS NO SELF-EXIT, AND THAT IS THE POINT.
                #
                # It used to `break` on `not self._tasks`. That reads a signal
                # which is legitimately zero *between* subagents: t1's terminal
                # message can arrive before t2's TaskStartedMessage, and the
                # drainer stopped on that zero and left the producer to stall at
                # the 100-slot bound — the pre-fix wedge exactly, while the
                # operator line read "0 subagent(s) still running" and looked
                # like success. Caught in review; the original fixture could not
                # see it because it emitted its only task_done last, which made
                # the zero terminal there.
                #
                # There is no reliable "nothing more is coming" signal to read:
                # the buffer's own emptiness is not observable from here. So the
                # lifetime belongs to `_stop_drain`, which every path that is
                # about to read the stream calls, and which is what the handoff
                # test pins.
                try:
                    map_message(message, self._tool_names, self._tasks, self._live_tasks,
                                task_ids=self._task_ids)
                except Exception as exc:
                    # One unmappable message must not end draining. This arm used
                    # to sit outside the loop, so a single failure stopped the
                    # drainer until the next turn ended — which is precisely the
                    # window the wedge lived in.
                    log_operator("background_drain", f"skipped an unmappable message: {exc}")
                dropped += 1
        except asyncio.CancelledError:
            raise  # the handoff in _stop_drain; not an error
        except Exception as exc:
            # A dead STREAM (not a bad message) must not take the session with
            # it: the next turn rebuilds or reuses the client on its own terms.
            log_operator("background_drain", classify(exc), exc=exc)
        finally:
            try:
                await stream.aclose()
            except (asyncio.CancelledError, Exception):
                # Teardown of an iterator we are discarding. Both are swallowed
                # so a close failure cannot mask the reason we are unwinding,
                # and CancelledError is listed because it is a BaseException.
                pass
            if dropped:
                log_operator(
                    "background_drain",
                    f"discarded {dropped} post-turn message(s) from background "
                    f"subagents; {len(self._live_tasks)} subagent(s) still running",
                )

    async def _close_client(self) -> None:
        """Drop the live client. State is cleared FIRST so a disconnect that
        throws can't leave a half-dead client cached for the next turn."""
        # Before the client goes: the drainer is reading its stream.
        await self._stop_drain()
        # And the task state goes with it. The old client's subagents can never
        # emit on the new client's stream, so a surviving id is a phantom that
        # no terminal message will ever clear - the exact failure the
        # TaskUpdatedMessage arm was added to prevent, on a path that arm cannot
        # reach. Raised in review round 2 (item 5).
        self._tasks.clear()
        self._live_tasks.clear()
        # The respawn flag goes with the client. Left set, a close from any path
        # other than the abandoned-stream one costs the NEXT turn a redundant
        # rebuild, which makes the flag mean "maybe dirty" rather than "dirty".
        # Harmless but untrue; raised in review.
        self._stream_dirty = False
        client, self._client, self._client_key = self._client, None, None
        if client is None:
            return
        try:
            await client.disconnect()
        except Exception as exc:  # best-effort teardown; we're replacing it anyway
            _log(f"[agent] client disconnect failed (ignored): {exc}")

    async def _ensure_client(self):
        key = current_api_key()
        if self._client is not None and key != self._client_key:
            # The proxy token (or legacy raw key) changed — rebuild. Under the
            # credential proxy this fires only when anthropic_proxy_signing_key
            # rotates; Anthropic API key rotation is transparent (the proxy reads
            # the current key from config on every request).
            _log("[agent] API credential rotated — rebuilding the SDK client")
            await self._close_client()
        if self._client is None:
            from claude_agent_sdk import ClaudeSDKClient

            client = ClaudeSDKClient(
                options=build_options(self.dir, resume=self._resume_id, api_key=key, agent=self)
            )
            # Assign only after a successful connect, so a failed start is
            # retried next turn instead of caching a client that never opened.
            await client.connect()
            self._client = client
            self._client_key = key
        return self._client

    def _begin_turn_hook_state(self, text: str | None = None) -> None:
        """Clear the per-TURN half of the hook counter, and build the turn's ``StepGate``
        from its own ``text``. Called at the turn boundary, BEFORE the turn's query, so no
        hook of the turn can fire against the previous turn's gate.

        The hooks dict is built once per SESSION, because the SDK client is cached
        (`if self._client is None`), so per-turn state must be cleared here. A method
        rather than inline lines so it can be driven by a test. `continuations` is the
        cost report's count of overridden
        stops, always 0 since the Stop hook was deleted (step mode phase 2). `turn_tool_calls`
        is the pending-message halt's one-call guard. With no ``text`` the turn has no gate.
        """
        counter = getattr(self, "_hook_counter", None)
        if counter is not None:
            counter["turn_tool_calls"] = 0
            counter["continuations"] = 0
            counter["effort_seen"] = {}
            counter["effort_model_chosen"] = 0
            # The completion halt's per-turn state: the summary to show, and the statuses
            # read before this turn's proof-conclusion calls.
            counter["completion_summary"] = None
            counter["status_before"] = {}
            counter["step_gate"], counter["step_boundary"] = (
                (None, None) if text is None else _new_step_gate(text, counter.get("project_dir"))
            )

    def _usage_delta(self, cost, in_tok, out_tok):
        """Convert the SDK's cumulative session totals into per-turn increments.

        ``ResultMessage.total_cost_usd`` and ``.usage`` are cumulative across
        the whole session — they grow every turn. The client sums the usage
        events it receives (and gets genuine per-turn values from the mock
        agent), so it must be handed the increment, not the running total;
        summing running totals over-counts the session cost by ~(turns+1)/2.
        A ``None`` field passes through as ``None`` without advancing its
        baseline, and each delta is floored at 0 so a lower snapshot (e.g. a
        cumulative counter that reset on resume) can't emit a negative."""

        def step(prev, cur):
            if cur is None:
                return prev, None
            return cur, max(cur - prev, 0)

        self._cum_cost, d_cost = step(self._cum_cost, cost)
        self._cum_in, d_in = step(self._cum_in, in_tok)
        self._cum_out, d_out = step(self._cum_out, out_tok)
        return d_cost, d_in, d_out

    def _remember_session(self, message) -> None:
        sid = getattr(message, "session_id", None)
        if sid and sid != self._resume_id:
            self._resume_id = sid
            try:
                self._session_file.write_text(sid, encoding="utf-8")
            except OSError:
                pass

    async def interrupt(self) -> bool:
        """Abort the in-flight turn via the SDK's control channel. The current
        receive_response() stream then ends on its own, so handle_turn completes
        and the runner emits turn_done — no task cancellation needed (returning
        True tells the runner not to cancel). The persistent client stays
        connected and is reused for the next turn. No live client → nothing to
        stop, and returning False lets the runner cancel as a fallback."""
        if self._client is None:
            return False
        await self._client.interrupt()
        return True

    def _compaction_events(self, message) -> list[dict]:
        """Zero or one notice that the agent is compacting its context.

        Measured on the committed corpus: every long run compacts, a median THREE
        times at roughly two minutes each — about six minutes per run during which
        the screen showed nothing at all. A researcher watching that cannot tell
        "busy tidying up" from "crashed", which is the single most likely way a
        working run reads as a broken one.

        The CLI announces it as `system`/`compact_boundary`
        (`compactMetadata: {trigger, preTokens, postTokens}`), the same record the
        eval harness counts in `summarize_transcript`. Defensive throughout, like
        the init reader beside it: this parses another process's payload, and a
        detector that raises would break the sessions it exists to inform.
        """
        if getattr(message, "subtype", None) != "compact_boundary":
            return []
        data = getattr(message, "data", None)
        meta = data.get("compactMetadata") if isinstance(data, dict) else None
        trigger = meta.get("trigger") if isinstance(meta, dict) else None
        # `manual` means the researcher asked for it and already knows; only the
        # automatic one arrives unexplained.
        return [_event("compaction", trigger=trigger or "auto")]

    def _mcp_health_events(self, message) -> list[dict]:
        """Zero or one warning that this session has no genealogy tools.

        Reads the CLI's `system`/`init` payload. Silent on every arm except a
        genealogy server that is listed unhealthy — or not listed at all — in a
        session that has made no genealogy call yet. `pending` is the NORMAL
        healthy reading at init (it settles ~14s later), so it must not warn;
        that is what `classify_server_status`'s three-way split is for.

        Defensive throughout: this reads another process's payload, and a
        detector that raises would break the sessions it exists to protect.
        """
        if self._mcp_warned:
            return []
        # Gate on the subtype the harness gates on (`orchestrator.py`'s
        # `if message.subtype == "init"`). `SystemMessage` also carries config
        # and hint subtypes; reading `mcp_servers` off any of them is safe only
        # because none of the others happens to use that key today, which also
        # made `test_a_non_init_system_message_is_ignored` pass for the wrong
        # reason. Matching the source this is copied from removes both.
        if getattr(message, "subtype", None) != "init":
            return []
        data = getattr(message, "data", None)
        if not isinstance(data, dict):
            return []
        entries = data.get("mcp_servers")
        health = classify_server_status(entries)
        if not should_warn_at_init(health, mcp_call_count=self._mcp_calls):
            return []
        self._mcp_warned = True
        entry = find_server_entry(entries)
        text = unavailable_message(entry)
        log_operator("mcp_init", text, detail=f"health={health} entry={entry!r}")
        return [_event("error", text=text)]

    def _open_hand_offs(self) -> list[dict] | None:
        """The project's open external-site hand-offs (``step_boundary.awaiting_hand_offs``,
        the Python mirror of ``awaitingUser``), or None when they cannot be read. Never
        raises: a link the host fails to post is logged, not a failed turn."""
        try:
            boundary = getattr(self, "_step_boundary", None)
            if boundary is None:
                boundary = load_step_boundary(Path(_RUNTIME_DIR) / "hooks" / "step_boundary.py")
                self._step_boundary = boundary
            research = read_research_json(self.dir)
            if research is None:
                if (Path(self.dir) / "research.json").exists():
                    # Unparseable (a hand edit, a BOM): "could not read", not "nothing open",
                    # so it is logged; the seed then seeds empty (`seed_hand_offs`).
                    _log("[agent] hand-off read failed, posting no links: research.json is unreadable")
                    return None
                research = {}
            return boundary.awaiting_hand_offs(research)
        except Exception as exc:  # noqa: BLE001 - never fail a turn over a link
            _log(f"[agent] hand-off read failed, posting no links: {type(exc).__name__}: {exc}")
            return None

    def _seed_hand_offs(self, data: dict) -> None:
        """The PreToolUse half of issue #4660 (``continue_policy.seed_hand_offs``)."""
        links = getattr(self, "_hand_off_links", None)
        if links is not None:
            seed_hand_offs(links, data, self._open_hand_offs)

    def _hand_off_events(self, links: HandOffLinks) -> list[dict]:
        """Issue #4660: the end-of-turn post of each search link a main-thread call opened
        that the main thread's own text did not already carry (``HandOffLinks.new_texts``,
        shared with the worker). Only in a turn that made a call able to open one, or that
        inherits rows an earlier turn never posted (``HandOffLinks.carry``), so any other
        turn reads nothing. A read that fails leaves the post unfinished, and the next turn
        inherits it. Never raises."""
        if not links.seeded and links.carry is None:
            return []
        try:
            rows = self._open_hand_offs()
            if rows is None:
                return []
            links.seed(rows)  # a no-op once seeded; an inheriting turn seeds here
            texts = links.new_texts(rows)
            links.finished = True
        except Exception as exc:  # noqa: BLE001 - never fail a turn over a link
            _log(f"[agent] hand-off post failed: {type(exc).__name__}: {exc}")
            return []
        return [_event("text", text=t) for t in texts]

    async def handle_turn(self, text: str) -> AsyncIterator[dict]:
        try:
            from claude_agent_sdk import ResultMessage, SystemMessage
        except ImportError as exc:
            # Developer text ("use AGENT_MODE=mock") in front of a paying user
            # is the same defect as the raw 401 — it reads as something they
            # misconfigured. The detail stays on the operator log.
            log_operator("import_sdk", UNEXPECTED, exc=exc)
            yield _event("error", text=UNEXPECTED)
            return
        # The handoff, and it is FIRST rather than after `_ensure_client`. A
        # drainer from the previous turn is reading this stream and would take
        # this turn's ResultMessage if left running. It used to sit below the
        # block that follows, whose `except` arm ends in a bare `return`, so the
        # `_ensure_client` failure path never reached the handoff at all —
        # against `_stop_drain`'s own contract that every path about to read the
        # stream calls it first. Latent, because that path issues no `query()`;
        # moved rather than argued, since the ordering costs nothing.
        # `_ensure_client` may itself replace the client, and `_close_client`
        # calls `_stop_drain` too — it is idempotent, so calling it here first is
        # strictly safe.
        await self._stop_drain()
        # BEFORE acquiring the client, not after: a turn abandoned mid-flight left
        # its tail in the stream, and this may drop the client so the next
        # `receive_response()` cannot read that instead of this turn's reply.
        await self._handle_abandoned_stream()
        try:
            client = await self._ensure_client()
        except Exception as exc:
            classification = classify(exc)
            log_operator("ensure_client", classification, exc=exc)
            yield _event("error", text=classification)
            return
        links: HandOffLinks | None = None
        result_posted = False
        try:
            # The per-turn hook state, BEFORE the query: the SDK's reader can run this
            # turn's first PreToolUse while `client.query` is still awaited, and its writes
            # (the step gate, `status_before`, the hand-off seed) must land in this turn's
            # state, not be cleared after or go to the previous turn's tracker.
            self._begin_turn_hook_state(text)
            # Per turn; the PreToolUse seed (`_seed_hand_offs`) reads it off the agent. A
            # previous turn cancelled before its end-of-turn post (Stop when `interrupt()`
            # failed: no event can be yielded then) hands its rows on, so this turn posts
            # them. In memory only, never a stored flag (the ruling rejected one).
            previous = getattr(self, "_hand_off_links", None)
            links = self._hand_off_links = HandOffLinks(
                carry=previous.carry_for_next() if previous is not None else None)
            await client.query(text)
            self._stream_dirty = True
            # Whether an errored AssistantMessage has already told the user about
            # this turn. Turn-scoped, not session-scoped: a later turn's failure
            # is a new fact the user needs.
            error_emitted = False
            # The main thread's last text this turn, which a step halt's offer stands in
            # for when it offers nothing.
            last_text = None
            async for message in client.receive_response():
                for ev in map_message(
                    message, self._tool_names, self._tasks, self._live_tasks,
                    task_ids=self._task_ids,
                ):
                    if ev.get("kind") == "tool_use" and str(
                        ev.get("tool") or ""
                    ).startswith(GENEALOGY_TOOL_PREFIX):
                        self._mcp_calls += 1
                    if ev.get("kind") == "error":
                        error_emitted = True
                    # The completion halt's summary is for a turn that ENDED at the halt. A
                    # main-thread message after it means the turn went on, so the model's own
                    # words are the turn's last, and the summary is not added after them. The
                    # message's parent, not the event's label, which a subagent's text lacks
                    # once its task is popped.
                    if ev.get("kind") == "text" and not getattr(message, "parent_tool_use_id", None):
                        last_text = ev.get("text")
                        counter_now = getattr(self, "_hook_counter", None)
                        if counter_now and counter_now.get("completion_summary"):
                            counter_now["completion_summary"] = None
                    yield ev
                    # Issue #4660: the main thread's text, so the end-of-turn post skips a
                    # link the verbatim relay already carried (feedback #4900).
                    links.note(message, ev)
                if isinstance(message, SystemMessage):
                    # #941 ported from the e2e harness (issue #1126). The CLI's
                    # init message lists every MCP server it tried to connect
                    # (`mcp_servers: [{name, status}]`, a required field of its
                    # own init schema). A hosted session whose genealogy server
                    # never connected still RUNS — the model just has no
                    # genealogy tools — so the user pays a full session for
                    # research that could not have happened, with nothing to
                    # distinguish it from a genuine dead end. The harness aborts
                    # such a run; there is no run to abort here, so we warn once
                    # and let the turn proceed.
                    for ev in self._mcp_health_events(message):
                        yield ev
                    for ev in self._compaction_events(message):
                        yield ev
                if isinstance(message, ResultMessage):
                    # #1126 — the silent path. `receive_response()` YIELDS the
                    # ResultMessage and terminates; it does not raise on
                    # `is_error`, and nothing in this package read that field,
                    # so an in-turn API 401 produced no error event at all: the
                    # turn ended with `usage` + `turn_done` and the user watched
                    # ~90s of nothing, then silence. That retry latency is the
                    # signature of this path, not of a fail-fast connect().
                    # Two ways this must NOT fire, both found in review of #1724.
                    #
                    # 1. The user pressed Stop. The CLI sets `is_error` with
                    #    `terminal_reason` in ("aborted_streaming",
                    #    "aborted_tools") and NO `api_error_status`, so the
                    #    default classification would tell the person who just
                    #    cancelled that something went wrong and to report it —
                    #    a new false alarm, since this field was read nowhere
                    #    before. The SDK's own docstring defines those two
                    #    values as "the turn was cancelled" (types.py:1249), and
                    #    the bundled CLI skips its own error render on the same
                    #    test.
                    # 2. The assistant-message path already reported this turn.
                    #    The SDK sets `AssistantMessage.error` and
                    #    `ResultMessage.is_error` independently, from two CLI
                    #    messages, so both can land in one turn — and an
                    #    `is_error` with no status would then read
                    #    "please report it" followed by "please try again" for
                    #    one failure. That contradiction is this PR's own defect
                    #    pointed at itself. The assistant path wins because it
                    #    carries the real `error_kind`.
                    #
                    # The MCP-health warning is deliberately NOT counted here:
                    # it reports a different fact (this session has no genealogy
                    # tools), not a second opinion about this failure.
                    aborted = getattr(message, "terminal_reason", None) in (
                        "aborted_streaming",
                        "aborted_tools",
                    )
                    if getattr(message, "is_error", False) and not aborted and not error_emitted:
                        status = getattr(message, "api_error_status", None)
                        classification = classify(status=status)
                        log_operator("result_message", classification, status=status)
                        yield _event("error", text=classification)
                    # This turn read its own terminal frame, so the stream owes
                    # nothing and the next turn can reuse the client.
                    self._stream_dirty = False
                    self._remember_session(message)  # persist for resume on relaunch
                    # Per-turn cost/usage for the operator cost meter (alpha
                    # mode, web only). The SDK's ResultMessage carries
                    # total_cost_usd + a usage dict that was otherwise discarded,
                    # both as CUMULATIVE session totals — so emit the per-turn
                    # delta the client sums (see _usage_delta). Defensive: fields
                    # may be absent on older SDKs or partial results.
                    usage = getattr(message, "usage", None)
                    if isinstance(usage, dict):
                        in_tok, out_tok = usage.get("input_tokens"), usage.get("output_tokens")
                    else:
                        in_tok = getattr(usage, "input_tokens", None)
                        out_tok = getattr(usage, "output_tokens", None)
                    d_cost, d_in, d_out = self._usage_delta(
                        getattr(message, "total_cost_usd", None), in_tok, out_tok
                    )
                    url = _turn_cost_url()
                    if url and d_cost is not None:
                        counter = getattr(self, "_hook_counter", None)
                        asyncio.get_running_loop().run_in_executor(
                            None, _post_turn_cost, url, current_api_key(), {
                                "cost_usd": d_cost,
                                "model": load_main_thread(_RUNTIME_DIR).model,
                                "input_tokens": d_in,
                                "output_tokens": d_out,
                                "build": _sandbox_build(),
                                "continuations": counter.get("continuations") if counter else None,
                            },
                        )
                    # Issue #4660: every link the turn opened is posted here, once, and
                    # only if the main thread's text did not carry it: also one whose call
                    # never returned (the researcher pressed Stop mid-search). Before the
                    # completion summary and the offer line, so the turn still ends on them.
                    hook_counter = getattr(self, "_hook_counter", None)
                    if hook_counter:
                        links.will_show(hook_counter.get("completion_summary"))
                    result_posted = True
                    for link_ev in self._hand_off_events(links):
                        yield link_ev
                    # A completion halt ended the turn on the agent's summary, which the
                    # browser never receives as `stopReason`: show it as the turn's text.
                    if hook_counter and hook_counter.get("completion_summary"):
                        yield _event("text", text=hook_counter["completion_summary"])
                    # A step halt ends the turn before the model writes its offer, so when
                    # the turn's last line offers nothing, the offer the halt named is shown
                    # as that line, as the prototype worker does.
                    elif (offer := _halt_offer_line(hook_counter, last_text)) is not None:
                        yield _event("text", text=offer)
                    yield _event(
                        "usage",
                        cost_usd=d_cost,
                        input_tokens=d_in,
                        output_tokens=d_out,
                    )
                    break  # turn complete; the runner emits turn_done
            # Issue #4660: a stream that ended with no ResultMessage posts the turn's links
            # here. Never after the result's own post: a link must not land after the offer
            # line, and a post whose read failed there is the next turn's to finish.
            if not result_posted:
                for link_ev in self._hand_off_events(links):
                    yield link_ev
        except Exception as exc:
            classification = classify(exc)
            log_operator("receive_loop", classification, exc=exc)
            # Issue #4660: links post at the turn's end, so a turn that fails mid-stream
            # posts the ones it opened here; the next turn's seed would count them as shown.
            if links is not None and not result_posted:
                for link_ev in self._hand_off_events(links):
                    yield link_ev
            yield _event("error", text=classification)

        if (summary := effort_turn_summary(getattr(self, "_hook_counter", None))):
            _log(summary)

        # Subagents outlive the turn. Hand the stream to a background drainer so
        # the SDK's 100-slot buffer cannot fill and stall the transport read loop
        # that answers hook callbacks — see _drain_background.
        #
        # AFTER the loop, never inside it: this generator has to finish so the
        # runner emits its single `turn_done` and the UI stops being busy.
        #
        # What happens on Stop, corrected in review — the previous comment here
        # was wrong in both halves. `serve` cancels `turn_task` only when
        # `agent.interrupt()` returns falsy or raises; on the ordinary Stop it
        # returns True, nothing is cancelled, this generator completes normally,
        # and a drainer DOES start. That is the right outcome rather than an
        # accident: Stop ends the parent turn, and background subagents keep
        # streaming regardless, which is the whole reason this drainer exists.
        # And on the path that genuinely does abandon the generator, nothing
        # closes the client — `_close_client` has exactly one production caller,
        # the key-rotation rebuild in `_ensure_client`.
        # NOT gated on `self._live_tasks`, and that is the round-2 fix.
        #
        # Sampling liveness ONCE to decide whether to start is the last remnant
        # of the pattern removed from the loop above, and it fails in both
        # orderings. A terminal `task_updated` arriving INSIDE the turn clears
        # the set before this line runs, so no drainer starts while that
        # subagent's notification and deltas are still queued; measured on the
        # bounded fake, `produced=103 of 154` against `154 of 154` once the
        # condition is dropped. A `TaskStartedMessage` arriving AFTER the
        # `ResultMessage` has the same shape from the other side: `101 of 152`.
        # Both are the #1915 wedge, and what they strand is the completion prose
        # the issue is about.
        #
        # So the lifetime belongs entirely to `_stop_drain`: start unconditionally
        # while a client exists, and let the handoff end it. A drainer with
        # nothing to read costs one idle task awaiting a stream, and every path
        # that reads the stream hands it off first. The property to assert is
        # that the drainer is always handed off, never that it is sometimes not
        # started.
        if self._client is not None:
            self._drain_task = asyncio.create_task(self._drain_background(self._client))
