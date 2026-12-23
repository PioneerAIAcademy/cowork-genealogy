"""Lite runs (spec §17): Opus with the MCP-lite server and the plugin's skills, no project.

A lite run asks the fixture's research question, with the subject's FamilySearch ID,
of a model holding the genealogy server's tools and the skills of the skills-only plugin
(``packages/engine/plugin``), unless the run switches them off: no agents, no plugin
hooks, no research.json, no tree.gedcomx.json. The server is ``build/index.js`` as for
every run; once it serves only the lite list (issue #4960) that is all the model sees.
The run is graded from its final reply, not from a tree.

This module holds what the runner, its tests and the grading path read, so they cannot
disagree:

- ``ANSWER_HIDING_DENIALS``: tools refused by bare name in every lite run. Each reads
  live Family Tree, where the answer the fixture stripped was never removed.
- The ``user_tree_*`` tools are not refused: each run writes to a user tree of its own,
  named in the run's settings folder (``userTreeName``) and deleted when the run ends
  (``run_lite.run_settings``), never the operator's ``AI Research`` tree.
- ``person_ancestors`` and every tool that reads a tree person through ``readPerson``
  (``person_read``, ``person_warnings``) but ``user_tree_read`` are not refused: the
  engine answers them from the fixture's starting tree, which the runner writes into the
  run's own settings folder.
- ``DENY=`` adds more, per run, by bare name; the run log records the whole list.
- The skills: which ones a run asks for (``folder_skills``), the copy of the plugin it
  loads (``stage_plugin``), and what the session offered and Claude loaded.
- The run log: ``eval/runlogs/e2e-lite/<slug>/run-<ts>.json`` beside
  ``run-<ts>.final-reply.md`` (the reply, which a grader reads) and ``run-<ts>.ann.json``.
  Never under ``eval/runlogs/e2e/``, which about twenty readers walk as old-stack runs.
"""
from __future__ import annotations

import json
import re
import shutil
from pathlib import Path
from typing import Any

#: Not imported from another module: this module stays importable on its own.
REPO_ROOT = Path(__file__).resolve().parents[3]

LITE_SCHEMA_VERSION = 1

DEFAULT_LITE_MODEL = "claude-opus-5-5"

DEFAULT_LITE_RUNLOGS = REPO_ROOT / "eval" / "runlogs" / "e2e-lite"

MCP_PREFIX = "mcp__genealogy__"

#: Refused in every lite run (lead, 2026-12-01). Each reads live Family Tree, where the
#: answer the fixture stripped was never removed: `person_search` finds the parents by
#: name, `person_record_matches` hands over the subject's attached records, and
#: `record_person_matches` and `source_attachments` name the tree persons a record
#: matches or is attached to, which for a parent's record are the real parents.
ANSWER_HIDING_DENIALS: tuple[str, ...] = (
    "person_search",
    "person_record_matches",
    "person_person_matches",
    "record_person_matches",
    "source_attachments",
    "person_quality",
    "tree_gaps",
)

#: The record tools an answer-hiding refusal points the model to, less any the run refuses.
RECORD_TOOLS: tuple[str, ...] = (
    "record_search", "record_read", "fulltext_search", "image_search", "image_read",
)

#: Calls that reach no research data. The FamilySearch sign-in error sends the model to
#: `login`, whose plain reply would otherwise make a run with no working research call
#: look like research.
NON_RESEARCH_TOOLS: tuple[str, ...] = ("auth_status", "login", "logout")

#: Served only by the old stack; the lite server dropped it. A server that still has it
#: could let a lite run create a project, snapshot live Family Tree with the stripped
#: answer, and read it back through the project tools.
OLD_STACK_SENTINEL = "project_create"

#: Built-in Claude Code tools refused by name as well as dropped with ``tools=[]``, so
#: a CLI that ignores one setting is still held by the other.
BUILTIN_BACKSTOP: tuple[str, ...] = (
    "Agent", "Task", "Bash", "BashOutput", "KillShell", "WebFetch", "WebSearch",
    "NotebookEdit", "TodoWrite", "Skill", "Read", "Write", "Edit", "MultiEdit",
    "Glob", "Grep", "ToolSearch", "ExitPlanMode", "SlashCommand",
)

#: The skills-only plugin a lite run loads its skills from.
SKILLS_PLUGIN = REPO_ROOT / "packages" / "engine" / "plugin"

#: What a run copies out of the plugin folder: what ``make plugin`` ships (``INCLUDE`` in
#: ``scripts/package-plugin.mjs``; a test pins the two together). A ``hooks/`` or
#: ``agents/`` folder left in a checkout is not copied, so it cannot load.
PLUGIN_INCLUDE: tuple[str, ...] = (".claude-plugin", "skills")

#: The one built-in tool a run with skills holds. Not ``Read``: it takes absolute paths,
#: so it could open the fixture's expected findings (spec §17.3).
SKILL_TOOL = "Skill"

#: The built-in tool a run with tool search on holds: the model finds the server's
#: deferred tools with it, as in Claude Desktop (spec §17.3).
TOOL_SEARCH_TOOL = "ToolSearch"

_BARE = re.compile(r"^[a-z][a-z0-9_]*$")


def plugin_name(plugin_dir: Path | None = None) -> str | None:
    """The plugin's own name (``.claude-plugin/plugin.json``), which prefixes each of its
    skills in a session; None when the folder has no readable manifest."""
    manifest = (plugin_dir or SKILLS_PLUGIN) / ".claude-plugin" / "plugin.json"
    try:
        name = json.loads(manifest.read_text(encoding="utf-8")).get("name")
    except (OSError, ValueError, AttributeError):
        return None
    return name.strip() if isinstance(name, str) and name.strip() else None


def folder_skills(plugin_dir: Path | None = None) -> tuple[str, ...]:
    """The skills a run asks for, as the session names them (``<plugin>:<skill folder>``):
    every folder under the plugin's ``skills/`` that holds a ``SKILL.md``. Empty for a
    plugin with no skill, which a run then does not load at all."""
    root = plugin_dir or SKILLS_PLUGIN
    name = plugin_name(root)
    skills = root / "skills"
    if name is None or not skills.is_dir():
        return ()
    return tuple(
        f"{name}:{d.name}" for d in sorted(skills.iterdir()) if d.is_dir() and (d / "SKILL.md").is_file()
    )


def stage_plugin(dest: Path, plugin_dir: Path | None = None) -> Path:
    """Copy what the plugin ships (``PLUGIN_INCLUDE``) into ``dest`` and return it. The run
    loads this copy, never the repo folder."""
    root = plugin_dir or SKILLS_PLUGIN
    dest.mkdir(parents=True, exist_ok=True)
    for part in PLUGIN_INCLUDE:
        if (root / part).is_dir():
            shutil.copytree(root / part, dest / part, ignore=shutil.ignore_patterns(".gitkeep", "__pycache__"))
    return dest


def backstop(skills_on: bool = False, tool_search_on: bool = False) -> tuple[str, ...]:
    """The built-ins a run refuses by name: all of ``BUILTIN_BACKSTOP``, less ``Skill``
    when the run loads skills and less ``ToolSearch`` when tool search is on (a disallow
    outranks ``tools=``)."""
    return tuple(
        t for t in BUILTIN_BACKSTOP
        if not (skills_on and t == SKILL_TOOL) and not (tool_search_on and t == TOOL_SEARCH_TOOL)
    )


def skill_call_name(tool_input: Any, run_skills: tuple[str, ...]) -> str | None:
    """The run's skill a ``Skill`` call names, as the session names it, or None. The CLI
    loads a plugin skill by its full name or its folder name alone, so both count."""
    asked = tool_input.get("skill") if isinstance(tool_input, dict) else None
    if not isinstance(asked, str) or not asked.strip():
        return None
    asked = asked.strip()
    for skill in run_skills:
        if asked in (skill, skill.partition(":")[2]):
            return skill
    return None


def skills_problem(init_data: dict[str, Any] | None, run_skills: tuple[str, ...]) -> str | None:
    """Why a session that should hold the run's skills does not, or None: a plugin failed
    to load, or the session lists no such skill. A session that does not list its skills
    at all counts as holding none."""
    data = init_data or {}
    if errors := data.get("plugin_errors"):
        return "a plugin failed to load: " + "; ".join(
            str(e.get("message") or e) if isinstance(e, dict) else str(e) for e in errors
        )
    listed = data.get("skills")
    listed = set(listed) if isinstance(listed, list) else set()
    if missing := [s for s in run_skills if s not in listed]:
        return "the session does not offer the run's skill(s): " + ", ".join(missing)
    return None


def offered_skills(init_data: dict[str, Any] | None, plugin: str | None) -> list[str]:
    """The plugin's skills a session lists at its start. Read from the session, not the
    folder: a folder listing says nothing about what bound. The CLI's own bundled skills
    are listed there too and are not the plugin's."""
    listed = (init_data or {}).get("skills")
    if plugin is None or not isinstance(listed, list):
        return []
    return sorted({s for s in listed if isinstance(s, str) and s.startswith(f"{plugin}:")})


def loaded_skills(tool_calls: list[dict[str, Any]] | None, run_skills: tuple[str, ...]) -> list[str]:
    """The run's skills Claude loaded: each ``Skill`` call naming one whose result came
    back and was no error, once each, in the order first loaded."""
    out: list[str] = []
    for call in tool_calls or []:
        if call.get("tool") != SKILL_TOOL or call.get("is_error") or call.get("response_summary") is None:
            continue
        skill = skill_call_name(call.get("args"), run_skills)
        if skill is not None and skill not in out:
            out.append(skill)
    return out


def parse_deny(raw: str | None) -> tuple[str, ...]:
    """``DENY=a,b`` as bare tool names, in order, once each. A name that is not a bare
    tool name (``mcp__…``, a space, an upper-case letter) is refused rather than
    silently matching nothing."""
    names: list[str] = []
    for part in (raw or "").split(","):
        name = part.strip()
        if not name:
            continue
        if not _BARE.match(name) or "__" in name:
            raise ValueError(f"DENY takes bare tool names (e.g. person_read), not {name!r}")
        if name not in names:
            names.append(name)
    return tuple(names)


MANIFEST = REPO_ROOT / "packages" / "engine" / "mcp-server" / "manifest.json"


def manifest_tool_names() -> frozenset[str]:
    """Every tool the genealogy server serves (``manifest.json`` equals the server's
    tool list, pinned by the engine's packaging test)."""
    return frozenset(t["name"] for t in json.loads(MANIFEST.read_text(encoding="utf-8"))["tools"])


def unknown_tools(names: tuple[str, ...], served: frozenset[str] | None = None) -> list[str]:
    """``DENY=`` names the server does not serve. A misspelt name would deny nothing
    while the run log said it was denied, so the runner refuses it before starting."""
    known = manifest_tool_names() if served is None else served
    return [n for n in names if n not in known]


def old_stack_server(served: frozenset[str] | None = None) -> bool:
    """True when the genealogy server is still the old stack: a live lite run then would
    leak the answer, so the runner refuses to start one."""
    return OLD_STACK_SENTINEL in (manifest_tool_names() if served is None else served)


#: The tools the engine answers from the run's starting tree (``treeFixture``).
TREE_TOOLS: tuple[str, ...] = ("person_read", "person_ancestors", "person_warnings")

#: The build file that holds the engine's starting-tree switch, beside the server entry,
#: and the tool builds that must import it: tsc never deletes an old output, so the
#: switch file can outlive a rebuild of the tools from a branch without it.
TREE_FIXTURE_BUILD = Path("utils") / "tree-fixture.js"
TREE_FIXTURE_IMPORTERS = (Path("tools") / "person-read.js", Path("tools") / "person-ancestors.js")


def server_lacks_tree_fixture(entry: Path) -> bool:
    """True when the server build has no starting-tree switch: it would answer the person
    tools from live Family Tree, which still holds the stripped answer."""
    build = Path(entry).parent
    if not (build / TREE_FIXTURE_BUILD).is_file():
        return True
    for tool in TREE_FIXTURE_IMPORTERS:
        try:
            if "tree-fixture.js" not in (build / tool).read_text(encoding="utf-8"):
                return True
        except (OSError, UnicodeDecodeError):
            return True
    return False


#: The builds that must read the run's own tree name (``userTreeName``): without it the
#: ``user_tree_*`` tools would write to the operator's own ``AI Research`` tree.
USER_TREE_NAME_BUILDS: tuple[tuple[Path, str], ...] = (
    (Path("auth") / "config.js", "userTreeName"),
    (Path("utils") / "user-tree.js", "getUserTreeName"),
    (Path("utils") / "user-tree-write.js", "getUserTreeName"),
)


_SEARCH_REMINDER = re.compile(r"\bSEARCH_REMINDER_ON\s*=\s*(true|false)\b")


def search_reminder_on(entry: Path) -> bool | None:
    """Whether the server build next to ``entry`` puts the note reminder on a search's
    answer (``SEARCH_REMINDER_ON`` in ``utils/note-reminder.js``), read from the build the
    run serves, not the source. None when the file or the constant is not found: the run
    is then unclassified, never taken as off."""
    try:
        text = (Path(entry).parent / "utils" / "note-reminder.js").read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None
    found = _SEARCH_REMINDER.findall(text)
    return found[0] == "true" if len(found) == 1 else None


def server_lacks_user_tree_name(entry: Path) -> bool:
    """True when the server build does not read ``userTreeName``: a run on it would read
    and write the operator's own tree."""
    build = Path(entry).parent
    for path, needle in USER_TREE_NAME_BUILDS:
        try:
            if needle not in (build / path).read_text(encoding="utf-8"):
                return True
        except (OSError, UnicodeDecodeError):
            return True
    return False


#: Text the CLI sends in place of a tool result too large to pass on whole.
OVERSIZED_MARKERS = (
    "<persisted-output>",
    "<truncated-output>",
    "exceeds maximum allowed tokens",
    "Output too large (",
)
_SAVED_TO = re.compile(r"saved to:?[ \t]*(\S[^\n]*)")
_ID_PAIR = re.compile(r'\\?"(?:id|personId|relatedPersonId)\\?"\s*:\s*\\?"([^"\\]+)')


def _texts(content: Any) -> list[str]:
    if isinstance(content, str):
        return [content]
    return [b.get("text", "") for b in (content or []) if isinstance(b, dict) and b.get("type") == "text"]


def _saved_answer(text: str) -> Any:
    """The full answer the CLI saved to a file when it replaced one as too large, or None."""
    for match in _SAVED_TO.finditer(text):
        rest = match.group(1).strip()
        first = rest.split()[0] if rest.split() else rest
        for candidate in dict.fromkeys((rest, rest.rstrip("."), first, first.rstrip("."))):
            try:
                saved = json.loads(Path(candidate).read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            blocks = _texts(saved) if isinstance(saved, list) else []
            if blocks and len(blocks) == len(saved):
                try:
                    return [json.loads(b) for b in blocks]
                except ValueError:
                    continue
            return saved
    return None


def foreign_person_ids(content: Any, tree_ids: frozenset[str]) -> list[str]:
    """Ids a person tool's answer names that the starting tree does not hold: the ``id`` of
    each ``persons`` entry, and every ``personId``/``relatedPersonId`` outside an entry
    carrying ``error`` (an id ``person_warnings`` could not read, echoed back as asked).
    Any is proof the server read live Family Tree. ``tree_ids`` is every id the starting
    tree holds. An answer the CLI replaced as too large is checked from the file it saved,
    or failing that from every id in the part it shows. A not-found reply or an error
    names none."""
    found: list[str] = []

    def walk(node: Any, in_persons: bool = False) -> None:
        if isinstance(node, dict):
            if "error" in node:
                return
            if in_persons and isinstance(node.get("id"), str):
                found.append(node["id"])
            for key, value in node.items():
                if key in ("personId", "relatedPersonId") and isinstance(value, str):
                    found.append(value)
                walk(value, key == "persons")
        elif isinstance(node, list):
            for item in node:
                walk(item, in_persons)

    for text in _texts(content):
        try:
            walk(json.loads(text))
            continue
        except (TypeError, ValueError):
            pass
        if not any(marker in text for marker in OVERSIZED_MARKERS):
            continue
        saved = _saved_answer(text)
        if saved is not None:
            walk(saved)
        else:
            found.extend(_ID_PAIR.findall(text))
    return sorted({i.strip() for i in found} - tree_ids)


def refusal(bare: str, denied: tuple[str, ...]) -> tuple[str, str]:
    """``(blocked_by, reason)`` for a tool the run refuses by name. An answer-hiding
    tool says why and names the record tools the run still allows; a ``DENY=`` tool
    says only that it is not available, which is all the model needs to know of it."""
    if bare in ANSWER_HIDING_DENIALS:
        open_tools = [t for t in RECORD_TOOLS if t not in denied]
        hint = f" ({', '.join(open_tools)})" if open_tools else ""
        return "lite", (
            f"{bare} is disabled in this benchmark run: it reads live Family Tree, which "
            f"still holds the answer this benchmark stripped; recover it from records instead{hint}."
        )
    return "deny", f"{bare} is not available in this run."


def denied_tools(extra: tuple[str, ...] = ()) -> tuple[str, ...]:
    """Every tool a lite run refuses by bare name: the answer-hiding set, then the run's
    ``DENY=``."""
    out: list[str] = []
    for name in (*ANSWER_HIDING_DENIALS, *extra):
        if name not in out:
            out.append(name)
    return tuple(out)


def bare_tool_name(name: str) -> str:
    return name.removeprefix(MCP_PREFIX)


def lite_prompt(researcher_question: str, subject_pid: str | None) -> str:
    """The fixture's question verbatim, and the subject's FamilySearch ID when the
    fixture has a real one. Nothing else: no method, no project, no tool hint."""
    question = researcher_question.strip()
    if subject_pid:
        return f"{question}\n\nThe subject's FamilySearch ID is {subject_pid}."
    return question


def real_pid(pid: str | None) -> str | None:
    """``source_pid`` unless it is missing or a placeholder (``PID-TODO``)."""
    if not isinstance(pid, str) or not pid.strip() or pid.strip().upper().startswith("PID-TODO"):
        return None
    return pid.strip()


_FS_PID = re.compile(r"[A-Z0-9]{4}-[A-Z0-9]{3,4}")


def subject_pid(fixture: dict[str, Any], starting_research: dict[str, Any] | None) -> str | None:
    """The FamilySearch ID of the person the question is about: the first subject in the
    starting research that is a FamilySearch ID, else ``source_pid``. A fixture can snapshot
    a relative (``broyles-siblings`` snapshots the father to ask about his son), and a tree
    ID such as ``I1`` is never a FamilySearch ID."""
    project = (starting_research or {}).get("project") or {}
    for sid in project.get("subject_person_ids") or []:
        if isinstance(sid, str) and _FS_PID.fullmatch(sid.strip()):
            return sid.strip()
    return real_pid(fixture.get("source_pid"))


def off_surface_tools(
    listed: list[str] | None,
    served: frozenset[str] | None = None,
    *,
    skills_on: bool = False,
    tool_search_on: bool = False,
) -> list[str]:
    """Tools a session lists that a lite run must not have: anything that is not a
    genealogy server tool and, given ``served``, a genealogy tool the lite list does not
    hold (a stale build, or a server entry pointed at the old stack). ``Skill`` is no
    extra in a run that loads skills, and ``ToolSearch`` none in a run with tool search
    on, and only there. The first init may list few or none of the server's own tools,
    since a healthy server is often still connecting then, so only extras count."""
    return sorted(
        t for t in listed or []
        if not (skills_on and t == SKILL_TOOL)
        and not (tool_search_on and t == TOOL_SEARCH_TOOL)
        and (not t.startswith(MCP_PREFIX) or (served is not None and bare_tool_name(t) not in served))
    )


def final_reply(narration: list[dict[str, Any]] | None, tool_call_count: int) -> str | None:
    """Every main-thread assistant text after the run's last tool call, joined: the
    reply. Not only the last block, which would drop an answer followed by a sign-off."""
    parts = [
        str(e.get("text") or "")
        for e in narration or []
        if e.get("kind") == "assistant"
        and e.get("thread") == "main"
        and e.get("tool_calls_before") == tool_call_count
    ]
    text = "\n\n".join(p for p in parts if p.strip())
    return text or None


def every_usable_call_failed(tool_calls: list[dict[str, Any]] | None, denied: tuple[str, ...]) -> bool:
    """True when the run called tools it was allowed and not one call succeeded: the
    server or its sign-in failed, so the reply is the model's memory, not research. A
    run that called no allowed tool at all is graded: the model chose not to. Sign-in
    tools (``NON_RESEARCH_TOOLS``) are not research calls and count neither way."""
    attempts = [
        c for c in tool_calls or []
        if str(c.get("tool") or "").startswith(MCP_PREFIX)
        and bare_tool_name(str(c.get("tool"))) not in denied
        and bare_tool_name(str(c.get("tool"))) not in NON_RESEARCH_TOOLS
    ]
    return bool(attempts) and all(c.get("is_error") for c in attempts)


def lite_log_paths(runlog_root: Path, slug: str, ts: str) -> dict[str, Path]:
    """The lite run's files, named alike so a reader finds the set from any one. The
    ``.final-`` infix keeps every run-log reader from taking the reply for a run."""
    base = runlog_root / slug / f"run-{ts}"
    return {
        "log": Path(f"{base}.json"),
        "reply": Path(f"{base}.final-reply.md"),
        "ann": Path(f"{base}.ann.json"),
    }


_RUN_LOG_NAME = re.compile(r"^run-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.json$")


def is_lite_log(path: Path) -> bool:
    """A lite run's main log (``run-<timestamp>.json``), never one of its siblings."""
    return bool(_RUN_LOG_NAME.match(path.name))


def old_stack_grade_path(runlog_root: Path, slug: str, run_name: str) -> Path:
    """Where an old-stack run's reply grade goes: the lite folder, never beside the old
    run, named so no reader takes it for a run (``old-stack-run-<ts>.reply-grade.json``)."""
    return runlog_root / slug / f"old-stack-{Path(run_name).stem}.reply-grade.json"


#: How the CLI's own API-failure text opens. A lite run reads the message's ``error``
#: flag instead; an old-stack log kept only the text.
OLD_STACK_API_ERROR = "API Error"


def old_run_reply(log: dict[str, Any]) -> str | None:
    """An old-stack run's final reply: its main-thread text after the last call streamed
    on the main stream. A background subagent's calls are appended after the stream
    from its transcript and carry no ``thread``, so they are not counted. A log before
    ``harness_schema_version`` 8 tags no thread, so its reply cannot be told from a
    subagent's, and it is refused, as is a later log whose calls carry no thread tag
    (six runs of 2026-10-19 to 10-21). The old stack recorded the CLI's API failure as
    ordinary assistant text, so text opening ``API Error`` is never the reply."""
    version = log.get("harness_schema_version")
    if not isinstance(version, int) or version < 8:
        raise ValueError(
            f"harness_schema_version {version!r} predates thread tags (8), so the run's "
            "final reply cannot be told from a subagent's"
        )
    calls = log.get("tool_calls") or []
    if calls and not any("thread" in c for c in calls):
        raise ValueError(
            "no tool call carries a thread tag, so the run's final reply cannot be told "
            "from a subagent's"
        )
    narration = [
        e for e in log.get("narration") or []
        if not str(e.get("text") or "").startswith(OLD_STACK_API_ERROR)
    ]
    streamed = sum(1 for c in calls if "thread" in c)
    return final_reply(narration, streamed)
