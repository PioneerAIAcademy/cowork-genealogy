"""Lite e2e runs (docs/specs/e2e-test-spec.md §17).

Asks an autonomous fixture's research question, with the subject's FamilySearch ID,
of Opus holding the genealogy server's tools and the skills of the skills-only plugin
(``packages/engine/plugin``): no agents, no plugin hooks, no project, an empty
workspace, one turn. ``--no-skills`` runs the same test without the skills. Grades the final reply against the fixture's expected findings
and writes the run to ``eval/runlogs/e2e-lite/<slug>/``.

    uv run python -m e2e.run_lite --test kenneth-quass-parents --dry-run
    uv run python -m e2e.run_lite --test kenneth-quass-parents --deny wiki_search,wiki_read
    uv run python -m e2e.run_lite --test kenneth-quass-parents --no-skills
    uv run python -m e2e.run_lite --grade-run <old-stack run-<ts>.json>

``--dry-run`` builds the run and prints what it would send, then stops: no session, no
model call, no cost. A real run is live and billed. ``--grade-run`` grades an old-stack
run from its final reply (one judge call) into the lite folder, so the two compare on
the same footing.

A runner of its own, not a path in the old e2e orchestrator (lead, 2026-12-01): its
fixture loading and run-log helpers are in ``e2e/lite_support.py``, kept from that
orchestrator when it was deleted.

Exit codes: 0 every run graded; 1 a run ended ungraded (no reply, the host slept, the
judge failed); 2 a run never happened (a missing fixture, no Claude sign-in, no judge
key, no FamilySearch sign-in, the old-stack server, the server, the tool surface or the
run's skills failing at session start, or every call to an allowed tool failing).

The skills are loaded from a copy of the plugin made for the run, holding only what
``make plugin`` ships, and named one by one, so nothing of the operator's own (their
settings, a plugin synced from their account) loads. The only built-in tool the model
then holds is ``Skill``. A plugin with no skill is not loaded at all.

The genealogy server reads its settings from a folder of the run's own
(``run_settings``): a copy of the operator's ``config.json`` and ``tokens.json``, with
``treeFixture`` set to the fixture's starting tree, so ``person_ancestors`` and every tool
reading a tree person through ``readPerson`` but ``user_tree_read`` answer from that tree,
and ``userTreeName`` set to a user tree of the run's own, which the ``user_tree_*`` tools
write to instead of the operator's ``AI Research`` tree and which is deleted when the run
ends. The operator's own ``~/.familysearch-mcp`` is never written, except a refreshed
sign-in copied back.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from claude_agent_sdk import (
    AssistantMessage,
    ClaudeAgentOptions,
    HookMatcher,
    ResultMessage,
    SystemMessage,
    TextBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
)

from e2e import judge as judge_module
from e2e import provenance
from e2e.env import load_env_file
from e2e.lite import (
    DEFAULT_LITE_MODEL,
    DEFAULT_LITE_RUNLOGS,
    LITE_SCHEMA_VERSION,
    MCP_PREFIX,
    SKILL_TOOL,
    TOOL_SEARCH_TOOL,
    TREE_TOOLS,
    backstop,
    bare_tool_name,
    denied_tools,
    every_usable_call_failed,
    final_reply,
    folder_skills,
    foreign_person_ids,
    is_lite_log,
    lite_log_paths,
    lite_prompt,
    loaded_skills,
    manifest_tool_names,
    offered_skills,
    old_run_reply,
    old_stack_grade_path,
    off_surface_tools,
    old_stack_server,
    parse_deny,
    plugin_name,
    real_pid,
    refusal,
    search_reminder_on,
    server_lacks_tree_fixture,
    server_lacks_user_tree_name,
    skill_call_name,
    skills_problem,
    stage_plugin,
    subject_pid,
    unknown_tools,
)
from e2e.mcp_health import (
    backstop_fired,
    classify_server_status,
    genealogy_mcp_config,
    should_abort_at_init,
    tool_search_miss_streak,
)
from e2e.lite_support import (
    DEFAULT_MCP_SERVER_ENTRY,
    REPO_ROOT,
    Fixture,
    SleepDetector,
    _accumulate_usage,
    _fallback_usage,
    _summarize_tool_response,
    apply_tool_result,
    is_fixture_blocked_tool,
    is_turn_cap_error,
    load_fixture,
    message_thread,
    run_with_heartbeat,
    sleep_relabel,
    sleep_usage_fields,
)
from e2e.result import timestamp_slug
from harness.auth import AuthError, env_for_sdk, resolve_auth, verify_judge_key
from harness.sdk_query import close_query, open_query

DEFAULT_FIXTURES = REPO_ROOT / "eval" / "tests" / "e2e"

#: A run that never happened: nothing to grade or keep.
#: ``tree_fixture_ignored``: a person tool answered with someone the starting tree does
#: not hold, so the server read live Family Tree; the run is discarded.
#: ``skills_unavailable``: a run that should hold the plugin's skills started without
#: them, so it would be a "with skills" run with no skills in it.
NEVER_HAPPENED = frozenset({
    "mcp_unavailable", "lite_tool_surface", "tree_fixture_ignored", "skills_unavailable",
})

#: Stops a reply is not graded after (e2e-test-spec.md §17.2).
UNGRADED_STOPS = frozenset({"host_slept"})

#: The operator's FamilySearch settings, which their Claude Desktop also reads. A lite run
#: copies them into a folder of its own and never writes here, but for a refreshed sign-in.
REAL_SETTINGS_DIR = Path.home() / ".familysearch-mcp"

STARTING_TREE = "starting-tree.gedcomx.json"

#: A run's settings folder older than this, whose lock no run holds, was left by a run
#: that was killed: removed.
STALE_SETTINGS_SECONDS = 24 * 3600
#: The file a run holds locked in its settings folder for as long as it runs.
LOCK_FILE = "run.lock"
#: The settings folder of a run with the user-tree tools on (an e2e run, not a skill
#: case). The name marks it before its lock is taken, so a skill case never misses it.
TREE_HOME_PREFIX = "lite-home-tree-"
#: Every lite e2e run's own user tree is named this, then this host's tag, then the run's
#: settings folder. The script refuses any other name, ``AI Research`` above all.
LITE_TREE_PREFIX = "AI Research lite "
ENGINE_DIR = REPO_ROOT / "packages" / "engine" / "mcp-server"
#: Lists and deletes a lite run's tree group, with the run's own sign-in.
TREE_GROUPS_SCRIPT = Path("dev") / "lite-tree-groups.ts"
TREE_GROUPS_TIMEOUT_SECONDS = 180

#: Stand-in for the per-run folder in a dry run's report, which builds no folder.
DRY_RUN_HOME = "<the run's own settings folder>"
#: Stand-in for the run's copy of the plugin in a dry run's report, which copies nothing.
DRY_RUN_PLUGIN = "<the run's own copy of the plugin>"

#: Messages read after the tool-call cap fires, waiting for the turn's ResultMessage
#: (the run's cost); past this the run ends without it.
_CAP_DRAIN_MESSAGES = 20


def build_lite_options(
    *,
    workspace: Path,
    mcp_server_entry: Path,
    model: str,
    effort: str | None,
    max_turns: int,
    max_budget_usd: float | None,
    pretool_hook: Any = None,
    server_env: dict[str, str] | None = None,
    skills: tuple[str, ...] = (),
    plugin_dir: Path | str | None = None,
    tool_search: bool = False,
) -> ClaudeAgentOptions:
    """The SDK options of a lite run (spec §17.3), one builder for the run and the dry run.

    ``setting_sources=[]`` loads nothing from the empty workspace; ``tools=[]`` drops
    every built-in tool and ``disallowed_tools`` names them again. Tool search is off by
    default, so the server's schemas load up front; ``tool_search`` turns it on, as in
    Claude Desktop, and the model then holds ``ToolSearch`` to find the deferred tools. The genealogy server is the one every run
    spawns, and once it serves only the lite list that is all the model sees.
    ``max_budget_usd`` is the CLI's own spend cap, ``None`` (the default) for none: the
    fixture's cost cap is then a label, as in e2e-test-spec.md §17.2. ``effort`` passes through; ``None``
    is the CLI's own default, not the plugin's main-thread setting. The only hook is the
    run's PreToolUse hook: no relay, routing or sources note. ``server_env`` points the
    server at the run's own settings folder (``run_settings``).

    ``skills`` are the run's skills by their full names (``lite.folder_skills``) and
    ``plugin_dir`` the run's copy of the plugin. With none, the options are those of a
    run with no plugin: no ``plugins``, no ``skills``, no ``Skill`` tool. With some, the
    model holds ``Skill`` and nothing else built in, and ``Skill`` leaves the refused
    list (a disallow outranks ``tools=``). The skills are named one by one, never
    ``"all"``: the CLI hides and refuses every skill off the list, which keeps out a
    plugin synced from the operator's account. ``setting_sources`` stays an explicit
    ``[]``: left unset, ``skills=`` makes the SDK load the operator's settings.
    """
    if skills and plugin_dir is None:
        raise ValueError("a run with skills needs the run's copy of the plugin (plugin_dir)")
    with_skills: dict[str, Any] = (
        {"plugins": [{"type": "local", "path": str(plugin_dir)}], "skills": list(skills)} if skills else {}
    )
    return ClaudeAgentOptions(
        cwd=str(workspace),
        setting_sources=[],
        tools=[*([SKILL_TOOL] if skills else []), *([TOOL_SEARCH_TOOL] if tool_search else [])],
        mcp_servers=genealogy_mcp_config(mcp_server_entry, server_env),
        strict_mcp_config=True,
        allowed_tools=["mcp__genealogy"],
        disallowed_tools=list(backstop(bool(skills), tool_search)),
        **with_skills,
        permission_mode="dontAsk",
        env=env_for_sdk(resolve_auth(), tool_search=tool_search),
        model=model,
        effort=effort,
        max_turns=max_turns,
        max_budget_usd=max_budget_usd,
        max_buffer_size=96 * 1024 * 1024,
        hooks=(
            {"PreToolUse": [HookMatcher(matcher=None, hooks=[pretool_hook])]}
            if pretool_hook is not None
            else {}
        ),
    )


def sign_in_problem(real_dir: Path | None = None) -> str | None:
    """Why a live run cannot start for want of a FamilySearch sign-in, or None."""
    real_dir = real_dir or REAL_SETTINGS_DIR
    if (real_dir / "tokens.json").is_file():
        return None
    return (
        f"no FamilySearch sign-in: {real_dir / 'tokens.json'} does not exist. "
        "Run `make e2e-login` (eval\\Login.bat on Windows) first."
    )


class RunsAloneRefusal(RuntimeError):
    """A run that would share the FamilySearch sign-in's selected tree with another."""


def host_tree_prefix() -> str:
    """The start of every tree name this host's lite runs make: the prefix, then a tag
    from the hostname (which never reaches the account), then a space."""
    tag = hashlib.sha256(socket.gethostname().encode("utf-8")).hexdigest()[:8]
    return f"{LITE_TREE_PREFIX}{tag} "


def user_tree_name(home: Path) -> str:
    """The name of the user tree a lite e2e run writes to: its settings folder's."""
    return host_tree_prefix() + home.name


def tree_groups(home: Path, *args: str) -> Any:
    """Run ``dev/lite-tree-groups.ts`` with the run's settings folder as its home, so it
    signs in with the run's copy of the tokens. Its JSON answer, or None (stderr says why)."""
    command = [
        shutil.which("node") or "node",
        str(ENGINE_DIR / "node_modules" / "tsx" / "dist" / "cli.mjs"),
        str(TREE_GROUPS_SCRIPT),
        *args,
    ]
    env = {**os.environ, "HOME": str(home), "USERPROFILE": str(home)}
    try:
        done = subprocess.run(
            command, cwd=ENGINE_DIR, env=env, capture_output=True, text=True, encoding="utf-8",
            timeout=TREE_GROUPS_TIMEOUT_SECONDS,
        )
    except (OSError, subprocess.TimeoutExpired) as e:
        print(f"lite run: the user-tree cleanup ({args[0]}) did not run: {e}", file=sys.stderr)
        return None
    if done.returncode not in (0, 1):
        print(f"lite run: the user-tree cleanup ({args[0]}) failed: {done.stderr.strip()}", file=sys.stderr)
        return None
    try:
        return json.loads(done.stdout)
    except json.JSONDecodeError:
        print(f"lite run: the user-tree cleanup ({args[0]}) answered {done.stdout!r}", file=sys.stderr)
        return None


def runs_alone_problem(home: Path, user_tree: bool) -> str | None:
    """Why this run cannot start beside the runs going now, or None. FamilySearch's
    selected tree is per sign-in, and every lite run copies the same one: an e2e run,
    whose user-tree tools select its tree, runs alone; a skill case runs beside other
    skill cases, never beside an e2e run."""
    for other in Path(tempfile.gettempdir()).glob("lite-home-*"):
        if other == home or not other.is_dir():
            continue
        if not user_tree and not other.name.startswith(TREE_HOME_PREFIX):
            continue
        if _held(other / LOCK_FILE):
            what = "lite run" if user_tree else "lite e2e run"
            return (
                f"another {what} is going ({other}). Runs that share a FamilySearch sign-in "
                "share its selected tree, so an e2e run runs alone: wait for it to end."
            )
    return None


def remove_stale_trees(home: Path, own: str) -> None:
    """Delete this host's lite trees whose run is over: its settings folder is gone, or
    no run holds its lock. Never the run's own, never another host's, never a name of
    another shape."""
    prefix = host_tree_prefix()
    names = tree_groups(home, "list", prefix)
    if not isinstance(names, list):
        return
    stale = []
    for name in names:
        folder = name.removeprefix(prefix) if isinstance(name, str) else ""
        if name == own or not folder.startswith(TREE_HOME_PREFIX) or "/" in folder or "\\" in folder:
            continue
        path = Path(tempfile.gettempdir()) / folder
        if path.is_dir() and _held(path / LOCK_FILE):
            continue
        stale.append(name)
    if stale:
        result = tree_groups(home, "delete", *stale)
        print(f"lite run: deleted the user trees killed runs left behind: {result}", file=sys.stderr)


@contextmanager
def run_settings(
    fixture_dir: Path | None, *, real_dir: Path | None = None, outcome: dict[str, Any] | None = None,
) -> Iterator[dict[str, str]]:
    """A settings folder of the run's own; yields the server environment that points at it.

    It holds the operator's ``config.json`` (plus ``treeFixture`` = the fixture's
    starting tree, and ``userTreeName`` = a user tree of the run's own; with no fixture,
    as in a skill-case run, neither, so the person tools read Family Tree) and a copy of
    their ``tokens.json``. The operator's folder is read, never written, except one case:
    when FamilySearch refreshed the sign-in during the run and nothing else changed the
    real file meanwhile, the refreshed one is copied back. A sign-in the run deleted
    (``logout``) deletes nothing of theirs. The folder is removed on exit; if it cannot be,
    stderr names it.

    An e2e run refuses to start (``RunsAloneRefusal``) while any other lite run holds its
    lock, and a skill case while an e2e run does. An e2e run clears this host's trees left
    by killed runs once its sign-in is in place, and deletes its own tree first thing on
    exit, while it still holds its lock. ``outcome`` gets ``user_tree_name`` and
    ``user_tree_cleanup``.
    """
    real_dir = real_dir or REAL_SETTINGS_DIR
    if problem := sign_in_problem(real_dir):
        raise RuntimeError(problem)
    real_tokens = real_dir / "tokens.json"
    snapshot = real_tokens.read_bytes()
    config: dict[str, Any] = {}
    real_config = real_dir / "config.json"
    if real_config.is_file():
        try:
            parsed = json.loads(real_config.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                config = parsed
        except (OSError, json.JSONDecodeError, UnicodeDecodeError):
            config = {}
    config.pop("treeFixture", None)
    config.pop("userTreeName", None)
    user_tree = fixture_dir is not None
    if user_tree:
        config["treeFixture"] = run_tree(fixture_dir)[0]

    remove_stale_settings()
    home = Path(tempfile.mkdtemp(prefix=TREE_HOME_PREFIX if user_tree else "lite-home-"))
    settings = home / ".familysearch-mcp"
    run_tokens = settings / "tokens.json"
    lock = None
    tree_name: str | None = None
    try:
        lock = open(home / LOCK_FILE, "w+b")
        lock.write(b"\0")
        lock.flush()
        _lock(lock)
        if problem := runs_alone_problem(home, user_tree):
            raise RunsAloneRefusal(problem)
        settings.mkdir(mode=0o700)
        if user_tree:
            config["userTreeName"] = user_tree_name(home)
        (settings / "config.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
        run_tokens.write_bytes(snapshot)
        if user_tree:
            tree_name = config["userTreeName"]
            if outcome is not None:
                outcome["user_tree_name"] = tree_name
            remove_stale_trees(home, tree_name)
        yield {"HOME": str(home), "USERPROFILE": str(home)}
    finally:
        if tree_name is not None:
            result = tree_groups(home, "delete", tree_name)
            cleanup = result.get(tree_name) if isinstance(result, dict) else None
            if outcome is not None:
                outcome["user_tree_cleanup"] = cleanup or "not run"
            if cleanup not in ("deleted", "absent"):
                print(
                    f"lite run: the run's user tree {tree_name!r} was not deleted ({cleanup or 'not run'}); "
                    "the next lite e2e run on this machine deletes it, or delete the group by hand",
                    file=sys.stderr,
                )
        try:
            if run_tokens.is_file():
                refreshed = run_tokens.read_bytes()
                if refreshed != snapshot and real_tokens.is_file() and real_tokens.read_bytes() == snapshot:
                    staged = real_tokens.with_name("tokens.json.lite-run")
                    try:
                        staged.write_bytes(refreshed)
                        os.chmod(staged, 0o600)
                        os.replace(staged, real_tokens)
                    finally:
                        staged.unlink(missing_ok=True)
        except OSError as e:
            print(f"lite run: could not copy a refreshed FamilySearch sign-in back: {e}", file=sys.stderr)
        if lock is not None:
            try:
                _unlock(lock)
            except OSError:
                pass
            lock.close()
        try:
            shutil.rmtree(home)
        except OSError as e:
            print(
                f"lite run: could not remove {home}, which holds a copy of the FamilySearch "
                f"sign-in; delete it by hand ({e})",
                file=sys.stderr,
            )


def _lock(handle: Any) -> None:
    """Lock the handle's first byte for this handle alone; OSError when another holds it."""
    handle.seek(0)
    if os.name == "nt":
        import msvcrt

        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl

        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)


def _unlock(handle: Any) -> None:
    handle.seek(0)
    if os.name == "nt":
        import msvcrt

        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
    else:
        import fcntl

        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def _held(lock_path: Path) -> bool:
    """True when a run still holds the lock in its settings folder."""
    if not lock_path.is_file():
        return False
    try:
        with open(lock_path, "r+b") as handle:
            _lock(handle)
            _unlock(handle)
    except OSError:
        return True
    return False


def remove_stale_settings(now: float | None = None) -> None:
    """Remove the settings folders of runs killed before they could (each holds a copy of
    the sign-in): older than ``STALE_SETTINGS_SECONDS`` and locked by no run, so a run
    still going, a laptop's sleep included, keeps its folder. Say so on stderr."""
    now = time.time() if now is None else now
    for old in Path(tempfile.gettempdir()).glob("lite-home-*"):
        try:
            if not old.is_dir() or now - old.stat().st_mtime < STALE_SETTINGS_SECONDS:
                continue
            if _held(old / LOCK_FILE):
                continue
            shutil.rmtree(old)
            print(f"lite run: removed {old}, a settings folder a killed run left behind", file=sys.stderr)
        except OSError as e:
            print(f"lite run: could not remove the stale settings folder {old} ({e})", file=sys.stderr)


def _deny(reason: str) -> dict[str, Any]:
    return {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }
    }


async def run_lite_turn(
    *,
    fixture: Fixture,
    prompt: str,
    workspace: Path,
    mcp_server_entry: Path = DEFAULT_MCP_SERVER_ENTRY,
    agent_model: str = DEFAULT_LITE_MODEL,
    effort: str | None = None,
    max_budget_usd: float | None = None,
    denied: tuple[str, ...] = (),
    server_env: dict[str, str] | None = None,
    tree_ids: frozenset[str] | None = None,
    skills: tuple[str, ...] = (),
    plugin_dir: Path | None = None,
    tool_search: bool = False,
) -> dict[str, Any]:
    """Ask the run's one question and return its record: ``tool_calls`` (the shape
    every e2e log uses), ``narration``, ``usage``, ``aborted_reason``, ``error``,
    ``blocked_tree_reads``, ``blocked_context_calls``, and ``skills_offered`` (the
    plugin's skills the session listed at its start) and ``skills_loaded`` (those a
    ``Skill`` call loaded). One turn, no resume, no nudges. ``skills`` are the run's
    skills and ``plugin_dir`` its copy of the plugin; with none the run holds no skill.
    ``tool_search`` on, the run holds ``ToolSearch``, and three no-match searches before
    any genealogy call end it ``mcp_unavailable`` (``mcp_health.tool_search_miss_streak``)."""
    tool_calls: list[dict[str, Any]] = []
    narration: list[dict[str, Any]] = []
    pending: dict[str, dict[str, Any]] = {}
    blocked_tree_reads: list[dict[str, Any]] = []
    blocked_context_calls: list[dict[str, Any]] = []
    usage: dict[str, Any] = {}
    streamed: dict[str, dict[str, int]] = {}
    state: dict[str, Any] = {"aborted": None, "error": None, "calls": 0, "mcp_calls": 0, "misses": 0, "drained": 0}
    offered: list[str] = []
    plugin = skills[0].partition(":")[0] if skills else plugin_name()
    denied_set = frozenset(denied)
    # The lite list, read from manifest.json, which equals the server's own list: a
    # running server that offers anything else is not the lite server.
    served = manifest_tool_names()

    async def pretool(input_data, _tool_use_id, _ctx):
        tool_name = input_data.get("tool_name", "")
        tool_input = dict(input_data.get("tool_input") or {})
        bare = bare_tool_name(tool_name)
        # The one call off the server a run lets through: `Skill`, for a skill of this
        # run. It counts toward the tool-call cap, as the old stack counts every call.
        run_skill = tool_name == SKILL_TOOL and skill_call_name(tool_input, skills) is not None
        # With tool search on, `ToolSearch` is let through too, and counted the same way.
        run_skill = run_skill or (tool_search and tool_name == TOOL_SEARCH_TOOL)
        if not tool_name.startswith(MCP_PREFIX) and not run_skill:
            blocked_context_calls.append({"tool": tool_name, "args": tool_input, "blocked_by": "lite_surface"})
            return _deny(f"{tool_name} is not available in this run.")
        if not run_skill and bare not in served:
            blocked_context_calls.append({"tool": tool_name, "args": tool_input, "blocked_by": "lite_surface"})
            state["aborted"] = "lite_tool_surface"
            state["error"] = f"the server offered {bare}, which the lite tool list does not hold"
            out = _deny(f"{bare} is not available in this run.")
            out["continue_"] = False
            out["stopReason"] = "lite_tool_surface"
            return out
        blocked_by = None
        reason = None
        if run_skill:
            pass
        elif bare in denied_set:
            blocked_by, reason = refusal(bare, denied)
        elif is_fixture_blocked_tool(tool_name, fixture.blocked_tools):
            blocked_by, reason = "fixture", (
                f"{bare} is disabled for this benchmark fixture: its ground truth derives "
                "from a source this tool can surface directly. Recover the answer through records."
            )
        if reason is not None:
            blocked_tree_reads.append({"tool": bare, "args": tool_input, "blocked_by": blocked_by})
            narration.append({"tool_calls_before": len(tool_calls), "kind": "blocked", "text": f"`{bare}` denied — {reason}"})
            return _deny(reason)
        state["calls"] += 1
        if tool_name.startswith(MCP_PREFIX):
            state["mcp_calls"] += 1
        if state["calls"] > fixture.caps.tool_calls:
            out = _deny(f"tool_calls cap ({fixture.caps.tool_calls}) exceeded")
            out["continue_"] = False
            out["stopReason"] = "max_tool_calls"
            return out
        return {}

    options = build_lite_options(
        workspace=workspace,
        mcp_server_entry=mcp_server_entry,
        model=agent_model,
        effort=effort,
        max_turns=fixture.caps.max_turns,
        max_budget_usd=max_budget_usd,
        pretool_hook=pretool,
        server_env=server_env,
        skills=skills,
        plugin_dir=plugin_dir,
        tool_search=tool_search,
    )

    last_progress = {"t": time.monotonic()}

    async def consume(stream) -> None:
        iterator = stream.__aiter__()
        while True:
            try:
                message = await asyncio.wait_for(iterator.__anext__(), timeout=fixture.caps.inactivity_seconds)
            except StopAsyncIteration:
                return
            except asyncio.TimeoutError:
                state["aborted"] = state["aborted"] or "sdk_stream_silence"
                state["error"] = state["error"] or (
                    f"no SDK message within {fixture.caps.inactivity_seconds}s (inactivity)"
                )
                return
            progressed = False
            if isinstance(message, SystemMessage) and message.subtype == "init":
                data = message.data or {}
                extras = off_surface_tools(data.get("tools"), served, skills_on=bool(skills), tool_search_on=tool_search)
                if extras:
                    state["aborted"] = "lite_tool_surface"
                    state["error"] = "the session offered tools outside the lite tool list: " + ", ".join(extras)
                    return
                offered[:] = sorted({*offered, *offered_skills(data, plugin)})
                if skills and (problem := skills_problem(data, skills)):
                    state["aborted"] = "skills_unavailable"
                    state["error"] = f"the run's skills did not load: {problem}"
                    return
                health = classify_server_status(data.get("mcp_servers"))
                if should_abort_at_init(health, mcp_call_count=state["calls"]):
                    state["aborted"] = "mcp_unavailable"
                    state["error"] = "the genealogy MCP server was unavailable at session start"
                    return
            elif isinstance(message, AssistantMessage):
                # Kept for a run no ResultMessage closes (a cap or the clock):
                # its tokens are then all the usage the run has.
                _accumulate_usage(streamed, message)
                thread = message_thread(message)
                # The CLI reports an API failure (overload, usage limit, sign-in) as
                # an assistant message carrying `error`; its text is not the model's.
                api_error = getattr(message, "error", None)
                for block in message.content:
                    if isinstance(block, TextBlock):
                        narration.append({
                            "tool_calls_before": len(tool_calls),
                            "kind": "api_error" if api_error else "assistant",
                            "thread": thread,
                            "text": block.text,
                        })
                        progressed = progressed or not api_error
                    elif isinstance(block, ToolUseBlock):
                        entry = {"tool": block.name, "args": dict(block.input or {}), "response_summary": None, "thread": thread}
                        tool_calls.append(entry)
                        pending[block.id] = entry
                        progressed = True
            elif isinstance(message, UserMessage) and isinstance(message.content, list):
                for block in message.content:
                    if isinstance(block, ToolResultBlock):
                        entry = pending.pop(block.tool_use_id, None)
                        summary = _summarize_tool_response(block.content, tool_name=entry["tool"] if entry else None)
                        if entry is not None:
                            apply_tool_result(entry, block, summary)
                            if tool_search:
                                state["misses"] = tool_search_miss_streak(
                                    state["misses"], tool=entry["tool"], response_summary=summary,
                                    mcp_call_count=state["mcp_calls"],
                                )
                                if backstop_fired(state["misses"]):
                                    state["aborted"] = "mcp_unavailable"
                                    state["error"] = (
                                        f"{state['misses']} ToolSearch calls in a row found no tool before "
                                        "any genealogy call: the server's tools never loaded"
                                    )
                                    return
                            if tree_ids is not None and bare_tool_name(entry["tool"]) in TREE_TOOLS:
                                if foreign := foreign_person_ids(block.content, tree_ids):
                                    state["aborted"] = "tree_fixture_ignored"
                                    state["error"] = (
                                        f"{bare_tool_name(entry['tool'])} answered with person(s) the starting "
                                        f"tree does not hold ({', '.join(foreign)}): the server read live "
                                        "Family Tree, not the run's treeFixture"
                                    )
                                    return
                        progressed = True
            elif isinstance(message, ResultMessage):
                usage.update({
                    "duration_ms": message.duration_ms,
                    "duration_api_ms": message.duration_api_ms,
                    "num_turns": message.num_turns,
                    "is_error": message.is_error,
                    "stop_reason": message.stop_reason,
                    "total_cost_usd": message.total_cost_usd,
                    "usage": message.usage,
                    "result_subtype": getattr(message, "subtype", None),
                    "terminal_reason": getattr(message, "terminal_reason", None),
                })
                if isinstance(getattr(message, "model_usage", None), dict):
                    usage["model_usage"] = message.model_usage
                if message.is_error and state["aborted"] is None:
                    subtype = getattr(message, "subtype", None)
                    errors = "; ".join(getattr(message, "errors", None) or [])
                    detail = message.result or errors or message.stop_reason or ""
                    if subtype == "error_max_budget_usd":
                        state["aborted"], state["error"] = "cost_cap", errors or "reached max_budget_usd"
                    elif (
                        subtype == "error_max_turns"
                        or getattr(message, "terminal_reason", None) == "max_turns"
                        or is_turn_cap_error(detail)
                    ):
                        state["aborted"], state["error"] = "max_turns", str(detail)
                    else:
                        state["aborted"], state["error"] = "error", str(detail)
                # The fixture's cost cap is a label unless --max-budget-usd made it a
                # stop (e2e-test-spec.md §17.2): the run is still graded.
                if (
                    state["aborted"] is None
                    and message.total_cost_usd is not None
                    and message.total_cost_usd > fixture.caps.max_cost_usd
                ):
                    state["aborted"] = "cost_cap"
                if state["aborted"] is None and message.stop_reason == "max_turns":
                    state["aborted"] = "max_turns"
                return
            if state["aborted"] in NEVER_HAPPENED:
                # The hook ended a run that never was a lite run: nothing to wait for.
                return
            if progressed:
                last_progress["t"] = time.monotonic()
            elif state["aborted"] is None and time.monotonic() - last_progress["t"] > fixture.caps.progress_stall_seconds:
                state["aborted"] = "no_progress_stall"
                state["error"] = (
                    f"no progress (assistant text / tool call) for {fixture.caps.progress_stall_seconds}s"
                )
                return
            if state["calls"] > fixture.caps.tool_calls and state["aborted"] is None:
                # The hook's `continue_: False` ends the turn; drain to its
                # ResultMessage (for the run's cost and tokens), within a bound.
                state["aborted"] = "max_tool_calls"
                state["error"] = f"tool_calls cap ({fixture.caps.tool_calls}) exceeded"
            if state["aborted"] == "max_tool_calls":
                state["drained"] += 1
                if state["drained"] > _CAP_DRAIN_MESSAGES:
                    return

    sleep_detector = SleepDetector()
    started = time.monotonic()
    started_real = time.time()
    stream = open_query(prompt=prompt, options=options)
    try:
        await asyncio.wait_for(
            run_with_heartbeat(consume(stream), sleep_detector),
            timeout=fixture.caps.wall_clock_seconds,
        )
    except asyncio.TimeoutError:
        state["aborted"] = state["aborted"] or "max_wall_clock_seconds"
        state["error"] = state["error"] or f"wall-clock cap ({fixture.caps.wall_clock_seconds}s) reached"
    except Exception as e:  # noqa: BLE001 - recorded, so the run is kept and labelled
        detail = f"{type(e).__name__}: {e}"
        if getattr(e, "subtype", None) == "error_max_budget_usd" or state["aborted"] == "cost_cap":
            state["aborted"] = "cost_cap"
            state["error"] = state["error"] or detail
        elif getattr(e, "subtype", None) == "error_max_turns" or is_turn_cap_error(detail):
            # The CLI exits non-zero after a turn-cap result and the SDK raises
            # for it; that names the stop, so it overrides a plain "error".
            if state["aborted"] in (None, "error"):
                state["aborted"], state["error"] = "max_turns", detail
        else:
            state["aborted"] = state["aborted"] or "error"
            state["error"] = state["error"] or detail
    finally:
        consume_ended = time.monotonic()
        consume_ended_real = time.time()
        await close_query(stream)
    # A Windows host sleep runs the monotonic clock on, so a cap or watchdog it set off
    # is relabelled and the run left ungraded (e2e-test-spec.md §17.2).
    relabelled = sleep_relabel(state["aborted"], sleep_detector.counted_sleep_seconds, fixture.caps.inactivity_seconds)
    if relabelled == "host_slept" and state["aborted"] != "host_slept":
        state["error"] = (
            f"host slept {sleep_detector.counted_sleep_seconds:.0f}s >= inactivity cap "
            f"{fixture.caps.inactivity_seconds}s (was: {state['error']})"
        )
        state["aborted"] = "host_slept"
    result_message_seen = "num_turns" in usage
    if not result_message_seen:
        # No ResultMessage: a cap, the clock or an error cut the stream. Use what
        # the stream itself reported, as the old orchestrator did.
        usage.update(_fallback_usage(streamed, int((consume_ended - started) * 1000)))
    # Which block this is: a streamed fallback has tokens but no CLI cost.
    usage["usage_source"] = "result_message" if result_message_seen else "streamed_fallback"
    usage.update({
        k: round(v, 1)
        for k, v in sleep_usage_fields(
            consume_ended - started, consume_ended_real - started_real, sleep_detector.counted_sleep_seconds,
        ).items()
    })
    # Cost is the CLI's own `total_cost_usd`, at the run's model, as on the old stack's
    # side of the comparison (Richard, 2026-12-02); a run without it is unpriced. No
    # `whole_run_cost_usd_estimated`: it prices every token at Sonnet 4.6's rate.
    return {
        "prompt": prompt,
        "tool_calls": tool_calls,
        "narration": narration,
        "usage": usage,
        "aborted_reason": state["aborted"],
        "error": state["error"],
        "blocked_tree_reads": blocked_tree_reads,
        "blocked_context_calls": blocked_context_calls,
        "skills_offered": offered,
        "skills_loaded": loaded_skills(tool_calls, skills),
    }


def _starting_research(fixture_dir: Path) -> dict[str, Any] | None:
    path = fixture_dir / "starting-research.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else None


def run_tree(fixture_dir: Path) -> tuple[dict[str, Any], list[str]]:
    """The starting tree the run's person tools answer from, and what was changed in it.

    The person the fixture was snapshotted from (``source_pid``) goes first: the engine
    gives the first person the sources nothing in the tree cites. A tree keyed by local
    ids (``I1``) that does not hold the prompt's FamilySearch ID gives it to the question's
    subject, so the person tools find the person the prompt names."""
    tree = json.loads((fixture_dir / STARTING_TREE).read_text(encoding="utf-8"))
    persons = [p for p in tree.get("persons") or [] if isinstance(p, dict) and isinstance(p.get("id"), str)]
    if not persons:
        return tree, []
    changes: list[str] = []
    ids = {p["id"] for p in persons}
    raw = json.loads((fixture_dir / "fixture.json").read_text(encoding="utf-8"))
    source = real_pid(raw.get("source_pid"))
    pid = fixture_pid(fixture_dir)
    if pid is not None and pid not in ids and pid == source:
        subjects = ((_starting_research(fixture_dir) or {}).get("project") or {}).get("subject_person_ids") or []
        local = next((sid for sid in subjects if sid in ids), persons[0]["id"])
        for person in persons:
            if person["id"] == local:
                person["id"] = pid
        for rel in tree.get("relationships") or []:
            for end in ("parent", "child", "person1", "person2"):
                if isinstance(rel, dict) and rel.get(end) == local:
                    rel[end] = pid
        changes.append(f"{local} is {pid}, the prompt's FamilySearch ID")
    if source is not None and persons[0]["id"] != source and any(p["id"] == source for p in persons):
        tree["persons"] = sorted(tree["persons"], key=lambda p: not (isinstance(p, dict) and p.get("id") == source))
        changes.append(f"{source}, the person the tree was snapshotted from, first")
    return tree, changes


def starting_tree_ids(fixture_dir: Path) -> frozenset[str]:
    """Every id the run's starting tree holds (persons, names, facts, relationships,
    sources): all a person tool answering from it can name."""
    ids: set[str] = set()

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            if isinstance(node.get("id"), str):
                ids.add(node["id"].strip())
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(run_tree(fixture_dir)[0])
    return frozenset(ids)


def tree_fixture_path(slug: str) -> str:
    """The starting tree the person tools answer from, as the run log names it."""
    return f"eval/tests/e2e/{slug}/{STARTING_TREE}"


def fixture_pid(fixture_dir: Path) -> str | None:
    """The question's subject as a FamilySearch ID (``lite.subject_pid``), or None."""
    raw = json.loads((fixture_dir / "fixture.json").read_text(encoding="utf-8"))
    return subject_pid(raw, _starting_research(fixture_dir))


def run_skills(skills_enabled: bool, plugin_source: Path | None = None) -> tuple[str, ...]:
    """The skills a run asks for: the plugin folder's, or none with the switch off."""
    return folder_skills(plugin_source) if skills_enabled else ()


def dry_run_report(
    fixture: Fixture,
    prompt: str,
    *,
    workspace: Path,
    mcp_server_entry: Path,
    agent_model: str,
    effort: str | None,
    max_budget_usd: float | None,
    denied: tuple[str, ...],
    skills_enabled: bool = True,
    skills: tuple[str, ...] = (),
    tool_search: bool = False,
) -> dict[str, Any]:
    """What a real run would send, from the same builder. The environment is not
    printed: it can carry the operator's API key; only the tool-search switch is.
    ``skills_would_offer`` is the plugin folder's skills, since a dry run starts no
    session to ask; ``skills_enabled`` is the switch."""

    async def _stand_in_hook(_input, _id, _ctx):  # the run's own hook is built in run_lite_turn
        return {}

    options = build_lite_options(
        workspace=workspace,
        mcp_server_entry=mcp_server_entry,
        model=agent_model,
        effort=effort,
        max_turns=fixture.caps.max_turns,
        max_budget_usd=max_budget_usd,
        pretool_hook=_stand_in_hook,
        server_env={"HOME": DRY_RUN_HOME, "USERPROFILE": DRY_RUN_HOME},
        skills=skills,
        plugin_dir=DRY_RUN_PLUGIN if skills else None,
        tool_search=tool_search,
    )
    return {
        "test_id": fixture.id,
        "model": options.model,
        "effort": options.effort,
        "builtin_tools": options.tools,
        "skills_enabled": skills_enabled,
        "skills_would_offer": list(skills),
        "plugins": list(options.plugins),
        "skills": options.skills,
        "setting_sources": options.setting_sources,
        "permission_mode": options.permission_mode,
        "allowed_tools": list(options.allowed_tools),
        "disallowed_tools": list(options.disallowed_tools),
        "denied_tools": list(denied),
        "fixture_blocked_tools": sorted(fixture.blocked_tools),
        "tree_tools_answer_from": tree_fixture_path(fixture.id),
        "server_settings": (
            "a folder of the run's own: a copy of config.json and tokens.json, with "
            "treeFixture set to the starting tree and userTreeName to a user tree of the "
            "run's own, deleted when the run ends; the operator's is not written"
        ),
        "server_env": options.mcp_servers["genealogy"].get("env"),
        "tool_search": (options.env or {}).get("ENABLE_TOOL_SEARCH"),
        "search_reminder": search_reminder_on(mcp_server_entry),
        "max_turns": options.max_turns,
        "max_budget_usd": options.max_budget_usd,
        "cost_cap_label_usd": fixture.caps.max_cost_usd,
        "tool_call_cap": fixture.caps.tool_calls,
        "wall_clock_cap_seconds": fixture.caps.wall_clock_seconds,
        "inactivity_cap_seconds": fixture.caps.inactivity_seconds,
        "progress_stall_cap_seconds": fixture.caps.progress_stall_seconds,
        "hooks": sorted((options.hooks or {}).keys()),
        "workspace": sorted(p.name for p in workspace.iterdir()),
        "prompt": prompt,
    }


async def run_one(
    fixture_dir: Path,
    *,
    runlog_root: Path,
    mcp_server_entry: Path,
    agent_model: str,
    effort: str | None,
    max_budget_usd: float | None,
    judge_model: str | None,
    deny: tuple[str, ...] = (),
    settings_dir: Path | None = None,
    skills_enabled: bool = True,
    plugin_source: Path | None = None,
    tool_search: bool = False,
) -> tuple[Path, str | None]:
    """Run, grade and write one fixture. Returns (log path, aborted_reason when ungraded).
    ``settings_dir`` is the operator's FamilySearch settings folder (a test points it away).
    ``skills_enabled`` off runs without the plugin's skills; ``plugin_source`` is the plugin
    folder (a test points it away)."""
    fixture = load_fixture(fixture_dir)
    pid = fixture_pid(fixture_dir)
    prompt = lite_prompt(fixture.researcher_question, pid)
    denied = denied_tools(deny)
    skills = run_skills(skills_enabled, plugin_source)
    user_tree: dict[str, Any] = {}
    with (
        tempfile.TemporaryDirectory(prefix=f"e2e-lite-{fixture.id}-", ignore_cleanup_errors=True) as tmp,
        run_settings(fixture_dir, real_dir=settings_dir, outcome=user_tree) as server_env,
    ):
        workspace = Path(tmp) / "workspace"
        workspace.mkdir()
        # Beside the workspace, which stays empty.
        plugin_dir = stage_plugin(Path(tmp) / "plugin", plugin_source) if skills else None
        record = await run_lite_turn(
            fixture=fixture,
            prompt=prompt,
            workspace=workspace,
            mcp_server_entry=mcp_server_entry,
            agent_model=agent_model,
            effort=effort,
            max_budget_usd=max_budget_usd,
            denied=denied,
            server_env=server_env,
            tree_ids=starting_tree_ids(fixture_dir),
            skills=skills,
            plugin_dir=plugin_dir,
            tool_search=tool_search,
        )

    aborted = record["aborted_reason"]
    if aborted in NEVER_HAPPENED:
        raise RuntimeError(record.get("error") or aborted)
    # A call the fixture's own blocked_tools refused is a denial, not a failure.
    if every_usable_call_failed(record["tool_calls"], denied + tuple(fixture.blocked_tools)):
        raise RuntimeError("every call to an allowed tool failed; nothing to grade")

    reply = final_reply(record["narration"], len(record["tool_calls"]))
    used_judge_model = judge_model or fixture.judge_model
    graded: dict[str, Any] | None = None
    judge_error: str | None = None
    if reply is None:
        judge_error = "no final reply to grade" + (f" (the run stopped: {aborted})" if aborted else "")
    elif aborted in UNGRADED_STOPS:
        judge_error = f"not graded: the run stopped {aborted} ({record.get('error')})"
    else:
        try:
            graded = judge_module.run_reply_judge(
                research_question=fixture.researcher_question,
                expected_findings=fixture.expected_findings,
                final_reply=reply,
                model=used_judge_model,
            )
        except Exception as e:  # noqa: BLE001 - recorded, and the run is kept ungraded
            judge_error = f"{type(e).__name__}: {e}"

    paths = lite_log_paths(runlog_root, fixture.id, timestamp_slug())
    paths["log"].parent.mkdir(parents=True, exist_ok=True)
    log = {
        "mode": "lite",
        "lite_schema_version": LITE_SCHEMA_VERSION,
        "test_id": fixture.id,
        "engine_commit": provenance.git_sha(REPO_ROOT),
        "agent_model": agent_model,
        "effort_level": effort,
        "max_budget_usd": max_budget_usd,
        "denied_tools": list(denied),
        "fixture_blocked_tools": sorted(fixture.blocked_tools),
        "skills_enabled": skills_enabled,
        "tool_search": tool_search,
        "search_reminder": search_reminder_on(mcp_server_entry),
        "tree_fixture": tree_fixture_path(fixture.id),
        "tree_fixture_changes": run_tree(fixture_dir)[1],
        "user_tree_name": user_tree.get("user_tree_name"),
        "user_tree_cleanup": user_tree.get("user_tree_cleanup"),
        "prompt": prompt,
        "subject_pid": pid,
        "final_reply": reply,
        "judge": graded,
        "judge_model": used_judge_model,
        "judge_error": judge_error,
        **record,
    }
    paths["log"].write_text(json.dumps(log, indent=2, ensure_ascii=False, default=str) + "\n", encoding="utf-8")
    # No reply, no reply file: an empty one would hand a grader nothing to grade,
    # and the bundle's missing-file check is what refuses such a run.
    if reply is not None:
        paths["reply"].write_text(reply + "\n", encoding="utf-8")
    return paths["log"], aborted if graded is None else None


def load_old_run(run_path: Path, fixtures_root: Path) -> tuple[dict[str, Any], Fixture]:
    """An old-stack run log and its fixture. Refuses a file that is not a run's main log
    and a lite run, which is graded from its reply already."""
    if not is_lite_log(run_path):
        raise ValueError(f"{run_path.name} is not a run log (run-<timestamp>.json)")
    log = json.loads(run_path.read_text(encoding="utf-8"))
    if log.get("mode") == "lite":
        raise ValueError("this is a lite run; it is graded from its reply already")
    slug = log.get("test_id") or run_path.parent.name
    return log, load_fixture(fixtures_root / slug)


def grade_old_run(run_path: Path, *, fixtures_root: Path, runlog_root: Path) -> Path:
    """Grade an old-stack run from its final reply with the reply judge (spec §17.6), so
    it compares with a lite run on the same footing. Writes only under the lite folder;
    the old run's files are never touched. No reply raises and writes nothing."""
    log, fixture = load_old_run(run_path, fixtures_root)
    reply = old_run_reply(log)
    if reply is None:
        raise ValueError("the run has no final reply to grade")
    graded = judge_module.run_reply_judge(
        research_question=fixture.researcher_question,
        expected_findings=fixture.expected_findings,
        final_reply=reply,
        model=fixture.judge_model,
    )
    out = old_stack_grade_path(runlog_root, fixture.id, run_path.name)
    out.parent.mkdir(parents=True, exist_ok=True)
    resolved = run_path.resolve()
    record = {
        "mode": "old_stack_reply_grade",
        "lite_schema_version": LITE_SCHEMA_VERSION,
        "test_id": fixture.id,
        "source_run": (
            resolved.relative_to(REPO_ROOT).as_posix() if resolved.is_relative_to(REPO_ROOT) else str(resolved)
        ),
        "source_harness_schema_version": log.get("harness_schema_version"),
        "engine_commit": provenance.git_sha(REPO_ROOT),
        "final_reply": reply,
        "judge": graded,
        "judge_model": fixture.judge_model,
    }
    out.write_text(json.dumps(record, indent=2, ensure_ascii=False, default=str) + "\n", encoding="utf-8")
    return out


def judge_key_problem(judge_models: list[str]) -> str | None:
    """Why the judge could not grade a run, checked before a billed run starts: no
    ``ANTHROPIC_API_KEY``, or one the API rejects."""
    api_key = (os.environ.get("ANTHROPIC_API_KEY") or "").strip()
    if not api_key:
        return (
            "Judge preflight failed: no ANTHROPIC_API_KEY is set, so a billed lite run "
            "would end ungraded.\n  Fix: set it in eval/.env or your shell "
            "(in a git worktree: make worktree-link)."
        )
    for model in judge_models:
        status = verify_judge_key(api_key, model)
        if status is not None:
            return (
                f"Judge preflight failed: the API rejected ANTHROPIC_API_KEY ({status}) "
                f"for {model}.\n  Fix: check eval/.env for a duplicated or expired key."
            )
    return None


def grade_run_main(run_path: Path, *, fixtures_root: Path, runlog_root: Path) -> int:
    """``--grade-run``: 0 graded, 1 nothing to grade or the judge failed, 2 refused before
    the judge was called (not a run log, no fixture, no judge key)."""
    load_env_file()
    try:
        _, fixture = load_old_run(run_path, fixtures_root)
    except (OSError, ValueError) as e:
        print(f"cannot grade {run_path}: {e}", file=sys.stderr)
        return 2
    if problem := judge_key_problem([fixture.judge_model]):
        print(problem, file=sys.stderr)
        return 2
    try:
        out = grade_old_run(run_path, fixtures_root=fixtures_root, runlog_root=runlog_root)
    except Exception as e:  # noqa: BLE001 - reported; nothing was written
        print(f"{run_path.name}: not graded: {type(e).__name__}: {e}", file=sys.stderr)
        return 1
    print(f"{run_path.name}: graded from its reply; {out}")
    return 0


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    which = parser.add_mutually_exclusive_group(required=True)
    which.add_argument("--test", nargs="+", help="fixture slug(s) under eval/tests/e2e/")
    which.add_argument("--grade-run", type=Path,
                       help="grade an old-stack run-<ts>.json from its final reply (one judge call) "
                            "into the lite folder; the old run is not touched")
    parser.add_argument("--fixtures-root", type=Path, default=DEFAULT_FIXTURES)
    parser.add_argument("--runlog-root", type=Path, default=DEFAULT_LITE_RUNLOGS)
    parser.add_argument("--agent-model", default=DEFAULT_LITE_MODEL)
    parser.add_argument("--effort-level", default=None)
    parser.add_argument("--max-budget-usd", type=float, default=None,
                        help="a hard spend cap for the run (the CLI's own); without it the "
                             "fixture's max_cost_usd only labels the run cost_cap, as in e2e-test-spec.md §17.2")
    parser.add_argument("--deny", default="",
                        help="bare tool names to refuse on top of the answer-hiding set, comma-separated")
    parser.add_argument("--no-skills", action="store_true",
                        help="run without the plugin's skills (packages/engine/plugin), which load by default")
    parser.add_argument("--tool-search", action="store_true",
                        help="turn tool search on, as in Claude Desktop: the server's tools are deferred "
                             "and the model finds them with ToolSearch (off by default)")
    parser.add_argument("--mcp-server-entry", type=Path, default=DEFAULT_MCP_SERVER_ENTRY)
    parser.add_argument("--dry-run", action="store_true",
                        help="print what each run would send and stop; no session, no cost")
    args = parser.parse_args(argv)

    if args.grade_run is not None:
        if args.dry_run or args.deny or args.no_skills or args.tool_search:
            parser.error("--grade-run grades a finished run; it takes no --dry-run, --deny, --no-skills or --tool-search")
        return grade_run_main(args.grade_run, fixtures_root=args.fixtures_root, runlog_root=args.runlog_root)

    try:
        deny = parse_deny(args.deny)
    except ValueError as e:
        parser.error(str(e))
    if unknown := unknown_tools(deny):
        parser.error(f"DENY names tools the genealogy server does not serve: {', '.join(unknown)}")
    dirs = [args.fixtures_root / t for t in args.test]
    if missing := [d for d in dirs if not (d / "fixture.json").is_file()]:
        print(f"no fixture at {', '.join(str(d) for d in missing)}", file=sys.stderr)
        return 2
    try:
        env_for_sdk(resolve_auth(), tool_search=args.tool_search)
    except (AuthError, ValueError) as e:
        print(f"cannot start a session: {e}", file=sys.stderr)
        return 2

    if args.dry_run:
        for d in dirs:
            fixture = load_fixture(d)
            with tempfile.TemporaryDirectory(prefix="e2e-lite-dry-", ignore_cleanup_errors=True) as tmp:
                ws = Path(tmp) / "workspace"
                ws.mkdir()
                report = dry_run_report(
                    fixture,
                    lite_prompt(fixture.researcher_question, fixture_pid(d)),
                    workspace=ws,
                    mcp_server_entry=args.mcp_server_entry,
                    agent_model=args.agent_model,
                    effort=args.effort_level,
                    max_budget_usd=args.max_budget_usd,
                    denied=denied_tools(deny),
                    skills_enabled=not args.no_skills,
                    skills=run_skills(not args.no_skills),
                    tool_search=args.tool_search,
                )
            print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0

    load_env_file()
    if problem := sign_in_problem():
        print(problem, file=sys.stderr)
        return 2
    if server_lacks_tree_fixture(args.mcp_server_entry):
        print(
            f"Refusing a live lite run: the server build at {args.mcp_server_entry} has no "
            "starting-tree switch, so the person tools would read live Family Tree. Rebuild "
            "it (npm run build in packages/engine/mcp-server, or make e2e-lite-run).",
            file=sys.stderr,
        )
        return 2
    if server_lacks_user_tree_name(args.mcp_server_entry):
        print(
            f"Refusing a live lite run: the server build at {args.mcp_server_entry} has no "
            "userTreeName switch, so the user_tree_* tools would write to the operator's own "
            "AI Research tree. Rebuild it (npm run build in packages/engine/mcp-server, or "
            "make e2e-lite-run).",
            file=sys.stderr,
        )
        return 2
    if old_stack_server():
        print(
            "Refusing a live lite run: the genealogy server is still the old stack (it serves "
            "project_create, which the lite server dropped). On it a run could snapshot live "
            "Family Tree with the stripped answer. Rebuild the server from main.",
            file=sys.stderr,
        )
        return 2
    if problem := judge_key_problem(sorted({load_fixture(d).judge_model for d in dirs})):
        print(problem, file=sys.stderr)
        return 2
    worst = 0
    for d in dirs:
        try:
            path, _ = asyncio.run(run_one(
                d,
                runlog_root=args.runlog_root,
                mcp_server_entry=args.mcp_server_entry,
                agent_model=args.agent_model,
                effort=args.effort_level,
                max_budget_usd=args.max_budget_usd,
                judge_model=None,
                deny=deny,
                skills_enabled=not args.no_skills,
                tool_search=args.tool_search,
            ))
        except RuntimeError as e:
            print(f"{d.name}: never happened: {e}", file=sys.stderr)
            worst = 2
            continue
        log = json.loads(path.read_text(encoding="utf-8"))
        usage = log.get("usage") or {}
        status = "graded" if log.get("judge") else f"UNGRADED ({log.get('judge_error')})"
        print(
            f"{d.name}: {status}; {len(log.get('tool_calls') or [])} tool calls, "
            f"{usage.get('duration_ms')} ms, cost {usage.get('total_cost_usd')}; "
            f"tool search {'on' if log.get('tool_search') else 'off'}, "
            f"skills {'on' if log.get('skills_enabled') else 'off'}, "
            f"offered {log.get('skills_offered') or 'none'}, loaded {log.get('skills_loaded') or 'none'}; "
            f"log {path}"
        )
        if log.get("judge") is None:
            worst = max(worst, 1)
    return worst


if __name__ == "__main__":
    sys.exit(main())
