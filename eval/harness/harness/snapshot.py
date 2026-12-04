"""Run-log snapshot building and content normalization.

A snapshot is a `{repo-relative-path: normalized-content}` mapping that
captures everything needed to reproduce a run on the skill side: the
skill folder, the test definitions + rubric, the referenced
scenarios + MCP fixtures, and the plugin agents (`agent_embed_forms`: the
full file for an agent the run executes, `<path>#frontmatter` holding only
`frontmatter_fingerprint_text` for every other staged agent of a routing suite).
The judge prompt is tracked separately via `judge_prompt_hash` (it's global
and not part of skill-side state).

The `normalize(path, content) → str` contract is shared with the
TypeScript CRUD UI (eval/app/lib/snapshot.ts). Both sides must produce
byte-identical canonical text for the active-state check to work
across Windows + macOS + Linux developer machines. Test vectors in
`tests/test_snapshot.py` + `eval/app/tests/unit/snapshot.test.ts` are
the shared contract.

See eval/CLAUDE.md, "Snapshot model".
"""

from __future__ import annotations

import copy
import hashlib
import json
import os
import re
from pathlib import Path
from typing import Any, Iterable


# MCP source is no longer embedded in new snapshots (see build_snapshot),
# but run logs written before that change embedded the whole tree. The diff
# ignores keys under this prefix so those legacy run logs re-validate without
# a re-run rather than staying inactive forever on unrelated MCP-source churn.
_MCP_SRC_PREFIX = "packages/engine/mcp-server/src/"

# Plugin-agent delegation references in a SKILL.md body: `@plugin:<name>`.
# A suite whose SKILL.md names at least one is a ROUTER suite (`router_suites`):
# its main thread sees every staged agent's frontmatter when it picks one, so
# its snapshot fingerprints every agent (`agent_embed_forms`). Mirrored by
# AGENT_REF_RE / agentRefsInText in eval/app/lib/snapshot.ts — the two must
# match (shared test vectors in tests/unit/test_snapshot.py +
# eval/app/tests/unit/snapshot.test.ts).
_AGENT_REF_RE = re.compile(r"@plugin:([a-z0-9-]+)")

# The key suffix of an agent fingerprinted by its frontmatter only: an agent no
# included test runs live (`execution.run_agents`) is denied at its spawn, so
# only the frontmatter a router reads can change the run (#3568). The suffix
# keeps a reduced digest from colliding with the full-body key of the same
# file, which an older run log may hold. Mirrored by AGENT_FRONTMATTER_SUFFIX in
# eval/app/lib/snapshot.ts.
AGENT_FRONTMATTER_SUFFIX = "#frontmatter"

# The frontmatter keys a router reads: what it can delegate to and when. Kept in
# this fixed order, so reordering keys in a file changes nothing. Shared with
# FRONTMATTER_KEYS in eval/app/lib/snapshot.ts.
_FRONTMATTER_KEYS = ("name", "description", "tools", "disallowedTools")
_FRONTMATTER_KEY_LINE_RE = re.compile(r"^([A-Za-z][A-Za-z0-9_-]*):")
# What a line inside a key's block may start with: indentation, a comment, or a
# list item (YAML accepts `- Read` at column 0 under `tools:`). Any other
# column-0 line is a key this parser does not read — `"tools":`, `tools :` —
# so the fingerprint falls back to the whole text. Space and tab only, so the
# two sides cannot disagree on what counts as whitespace (U+0085, U+2028).
_FRONTMATTER_CONTINUATION_STARTS = (" ", "\t", "#", "-")

_AGENTS_REL = "packages/engine/plugin/agents"

# A snapshot value in `schema_version` >= 3 — sha256 hex. Shared shape with
# `HASH_RE` in eval/app/lib/snapshot.ts.
_HASH_RE = re.compile(r"^[a-f0-9]{64}$")

# Stripped from a test JSON before hashing: prose a human reads, which cannot
# change how the test is graded. `expected_outcome` is deliberately NOT here and
# must not be added (issue #2684) — it decides whether check_runlogs.py's rule 6
# suppresses a failing test, so changing it changes grading, and a skill whose
# marker moved owes a re-run. Only the marker's PROSE (`xfail_reason`) is a
# candidate for this tuple; that is a separate card.
# `tags` was removed from this tuple for the same reason (issue #2694): it
# selects validators and changes outcome computation, so it is grading input,
# not decoration.
_COSMETIC_TEST_FIELDS = ("name", "description")
_JSON_EXTS = {".json"}
_TEXT_EXTS = {
    ".md",
    ".txt",
    ".yaml",
    ".yml",
    ".py",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".css",
    ".html",
    ".sh",
    ".toml",
}


def normalize(repo_relative_path: str, content: bytes) -> str:
    """Return canonical text for `content` interpreted as the named file.

    Rules:
      - `.json`: parse and re-emit with `sort_keys=True, indent=2`, trailing
        newline. Test JSONs (under `eval/tests/unit/`) also strip the
        cosmetic top-level `test.{name,description}` fields so typo
        fixes there don't invalidate the active-state check.
      - Text-ish extensions: CRLF -> LF, ensure trailing newline.
      - Other extensions: best-effort UTF-8 decode; falls back to hex.
    """
    ext = _ext_of(repo_relative_path)

    if ext in _JSON_EXTS:
        try:
            obj = json.loads(content.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return _normalize_text(content)
        if _is_test_json_path(repo_relative_path) and isinstance(obj, dict):
            obj = _strip_cosmetic_test_fields(obj)
        text = json.dumps(obj, sort_keys=True, indent=2, ensure_ascii=False)
        if not text.endswith("\n"):
            text += "\n"
        return text

    if ext in _TEXT_EXTS:
        return _normalize_text(content)

    try:
        return content.decode("utf-8")
    except UnicodeDecodeError:
        return content.hex()


def agent_refs_in_text(text: str) -> list[str]:
    """Sorted unique plugin-agent names referenced as `@plugin:<name>`.

    Shared contract with `agentRefsInText` in eval/app/lib/snapshot.ts —
    both sides must return the same names for the same input.
    """
    return sorted(set(_AGENT_REF_RE.findall(text)))


def frontmatter_fingerprint_text(normalized: str) -> str:
    """The part of an agent file a router reads, as canonical text.

    Input is already-normalized text (`normalize(rel, bytes)`). The frontmatter
    is the lines after a first line exactly `---` up to the next line exactly
    `---`. A key line matches `^[A-Za-z][A-Za-z0-9_-]*:` at column 0 and its
    block runs to the next key line. Output is the raw blocks of `name`,
    `description`, `tools` and `disallowedTools`, in that fixed order, each
    key's occurrences in file order, joined with `\\n` plus a final `\\n`.
    Comment lines inside a kept block stay in: over-fingerprinting is the safe
    error. With no well-formed frontmatter (no first-line `---`, no closing
    `---`, or a leading BOM) the whole text is returned, so nothing is dropped;
    likewise when a column-0 line is neither a key line nor a continuation
    (`_FRONTMATTER_CONTINUATION_STARTS`), such as a quoted or spaced key.

    Splits on `\\n` only, never `splitlines()`, which also breaks on U+2028,
    U+0085 and U+000C and would disagree with the TypeScript twin
    (`frontmatterFingerprintText`). Shared vectors:
    docs/specs/schemas/agent-frontmatter-vectors.json.
    """
    lines = normalized.split("\n")
    if not lines or lines[0] != "---":
        return normalized
    try:
        end = lines.index("---", 1)
    except ValueError:
        return normalized
    blocks: dict[str, list[str]] = {key: [] for key in _FRONTMATTER_KEYS}
    current: str | None = None
    for line in lines[1:end]:
        match = _FRONTMATTER_KEY_LINE_RE.match(line)
        if match:
            current = match.group(1)
        elif line and line[0] not in _FRONTMATTER_CONTINUATION_STARTS:
            return normalized
        if current in blocks:
            blocks[current].append(line)
    kept = [line for key in _FRONTMATTER_KEYS for line in blocks[key]]
    return "\n".join(kept) + "\n"


def router_suites(skills_dirs: Iterable[Path], tests_root: Path) -> set[str]:
    """Suites whose main thread routes to agents.

    A suite is a router when it has a unit-test directory under `tests_root`
    and its body is a SKILL.md (the first `skills_dirs` entry holding one)
    naming at least one `@plugin:` agent. Today that is `research` only:
    `forget-and-rederive` names agents but has no suite, and the test-only
    `extraction-append` names none. Every agent is staged for every suite
    (harness/workspace.py), so a router reads every agent's frontmatter, not
    only the ones its SKILL.md names.
    """
    out: set[str] = set()
    if not tests_root.is_dir():
        return out
    for suite_dir in sorted(tests_root.iterdir()):
        if not suite_dir.is_dir():
            continue
        for skills_dir in skills_dirs:
            skill_md = skills_dir / suite_dir.name / "SKILL.md"
            if skill_md.is_file():
                if agent_refs_in_text(skill_md.read_text(encoding="utf-8")):
                    out.add(suite_dir.name)
                break
    return out


def agent_embed_forms(
    skill: str,
    repo_root: Path,
    test_ids: Iterable[str] | None = None,
) -> dict[str, str]:
    """`{agent: "full" | "reduced"}` — how the suite's snapshot embeds each agent
    (#3568). `build_snapshot` is its only caller:
      - the suite's own agent, if `agents/<skill>.md` exists: "full";
      - every agent an included test names in `execution.run_agents`: "full"
        (it runs live, so its body is part of the run);
      - in a router suite (`router_suites`), every other agent: "reduced"
        (denied at its spawn, so only its frontmatter can reach the run).
    An agent suite embeds no other agent: its dispatcher spawns only its own.

    The gate and slot tools do not call this. They map an agent edit to suites
    through `check_runlogs.skills_gated_by_agent`, a superset built from the same
    arms, then narrow it by the key form the suite's graded log holds.
    `test_every_embedded_agent_reaches_its_suite_through_the_superset` is what
    keeps that superset from falling behind this function.
    """
    agents_dir = repo_root / _AGENTS_REL
    tests_root = repo_root / "eval" / "tests" / "unit"
    skills_dirs = (
        repo_root / "packages" / "engine" / "plugin" / "skills",
        repo_root / "eval" / "skills",
    )

    forms: dict[str, str] = {}
    if (agents_dir / f"{skill}.md").is_file():
        forms[skill] = "full"
    run_agents = collect_refs(tests_root / skill, test_ids)["run_agents"]
    for name in sorted(run_agents):
        if (agents_dir / f"{name}.md").is_file():
            forms[name] = "full"
    if skill in router_suites(skills_dirs, tests_root) and agents_dir.is_dir():
        for path in sorted(agents_dir.glob("*.md")):
            forms.setdefault(path.stem, "reduced")
    return forms


def hash_content(text: str) -> str:
    """SHA-256 hex digest of normalized text. Inputs come from `normalize()`."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def hash_file(repo_relative_path: str, abs_path: Path) -> str:
    """Hash a file's contents after normalization. Empty hash if missing."""
    if not abs_path.exists():
        return ""
    return hash_content(normalize(repo_relative_path, abs_path.read_bytes()))


# Files outside the skill tree that reach every run and are what a tag-gated
# validator grades. The harnesses add `no_project_route.SOURCES_NOTE` to every
# message (issue #4011); fingerprinting it in every suite would stale every
# committed log on a rewording, so it is tracked where it is graded.
# A key ending in `:` matches every tag with that prefix: the relay note's text is what
# `relays-each:<agent>` grades (issue #4660).
TAG_INPUTS = {
    "names-collections-only-from-search": "packages/engine/old-stack-runtime/hooks/no_project_route.py",
    "relays-each:": "packages/engine/old-stack-runtime/hooks/agent_relay_note.py",
}


def tag_input_applies(key: str, tags) -> bool:
    """Whether a `TAG_INPUTS` key names one of `tags`: exactly, or as a `:` prefix."""
    if key.endswith(":"):
        return any(isinstance(t, str) and t.startswith(key) for t in tags)
    return key in tags


def build_snapshot(
    *,
    skill: str,
    repo_root: Path,
    test_ids: Iterable[str] | None = None,
) -> dict[str, str]:
    """Build a `{path: sha256(normalized content)}` snapshot for a skill run.

    Values are hashes, not content (run-log `schema_version` 3). Git already
    holds every byte of every tracked path listed here; the snapshot's job is
    to answer "does this run still match the working tree", which a digest
    answers identically for a fraction of the size — the content form was 43%
    of every unit run log. Anything needing the bytes reads the file.

    Covers:
      - `packages/engine/plugin/skills/<skill>/**`
      - agents, per `agent_embed_forms` (#3568):
        - `packages/engine/plugin/agents/<name>.md` (full body) for the suite's
          own agent — an agent-keyed suite whose `test.skill` names an agent
          rather than a skill directory (issue #1253) — and for every agent an
          included test runs live through `execution.run_agents`;
        - `packages/engine/plugin/agents/<name>.md#frontmatter` (the digest of
          `frontmatter_fingerprint_text`) for every other agent in a router
          suite: denied at its spawn, so only its frontmatter reaches the run,
          and a body-only edit to it leaves the run log active
      - `eval/tests/unit/<skill>/**` (rubric + test files)
      - `eval/fixtures/scenarios/<name>/**` for each scenario referenced
        by an included test
      - `eval/fixtures/mcp/<name>.json` for each MCP fixture referenced
      - each `TAG_INPUTS` file whose tag an included test carries

    MCP tool source (`packages/engine/mcp-server/src/**`) is deliberately
    NOT embedded. The harness serves every tool call from a mock fixture
    (`mock_mcp.py`); the only exception is the LIVE_TOOLS path, which runs
    the *compiled* `build/**` output, not `src/`. So MCP source is not a
    dependency of a run and tracking it produced churn with no eval signal
    — a `src/` edit flipped every skill's run log inactive even though the
    run never executed that code. Tool-code correctness is Vitest's job
    (`packages/engine/mcp-server/tests/`), not this framework's. What the
    model is *advertised* is tracked separately, in the envelope's
    `instrument` field (`harness.instrument`, check_runlogs rule 2c).

    When `test_ids` is given, only those tests' scenarios + fixtures are
    embedded. When None, every test in the skill contributes.
    """
    snapshot: dict[str, str] = {}

    skill_dir = repo_root / "packages" / "engine" / "plugin" / "skills" / skill
    if not skill_dir.is_dir() and (repo_root / "eval" / "skills" / skill).is_dir():
        # A test-only skill (lead, 2026-09-30): its body is what the suite runs,
        # so editing it must flip the run log inactive, as for a plugin skill.
        skill_dir = repo_root / "eval" / "skills" / skill
    _embed_tree(snapshot, skill_dir, repo_root)

    # Agents (#3568). The suite's OWN agent is always full (issue #1253: an
    # agent-keyed suite reaches it through `test.skill`, and without it the
    # snapshot omits the very body the suite grades). So is every agent an
    # included test runs live. In a router suite every other agent is denied at
    # its spawn, so it is fingerprinted by its frontmatter only, under a suffixed
    # key, and never under both keys.
    test_ids = list(test_ids) if test_ids is not None else None
    for agent, form in sorted(agent_embed_forms(skill, repo_root, test_ids).items()):
        rel = f"{_AGENTS_REL}/{agent}.md"
        text = normalize(rel, (repo_root / rel).read_bytes())
        if form == "full":
            snapshot[rel] = text
        else:
            snapshot[rel + AGENT_FRONTMATTER_SUFFIX] = frontmatter_fingerprint_text(text)

    tests_dir = repo_root / "eval" / "tests" / "unit" / skill
    _embed_tree(snapshot, tests_dir, repo_root)

    refs = collect_refs(tests_dir, test_ids)

    for scenario in sorted(refs["scenarios"]):
        scenario_dir = repo_root / "eval" / "fixtures" / "scenarios" / scenario
        _embed_tree(snapshot, scenario_dir, repo_root)

    for fixture in sorted(refs["fixtures"]):
        fixture_path = repo_root / "eval" / "fixtures" / "mcp" / f"{fixture}.json"
        if fixture_path.is_file():
            rel = f"eval/fixtures/mcp/{fixture}.json"
            snapshot[rel] = normalize(rel, fixture_path.read_bytes())

    for tag, rel in sorted(TAG_INPUTS.items()):
        if tag_input_applies(tag, refs["tags"]):
            snapshot[rel] = normalize(rel, (repo_root / rel).read_bytes())

    return hash_snapshot(snapshot)


def hash_snapshot(snapshot: dict[str, str]) -> dict[str, str]:
    """Return a `{path: sha256(normalized)}` mapping. Useful for the GH
    Action's snapshot-vs-working-tree diff."""
    return {p: hash_content(c) for p, c in snapshot.items()}


def is_hashed_snapshot(snapshot: dict[str, str]) -> bool:
    """True when every value is a sha256 hex digest (schema_version >= 3).

    Detected by shape rather than by `schema_version` because the two callers
    that hold the envelope (`check_runlogs.py`, `eval/app/lib/fs/runlogs.ts`)
    pass only the map. Requiring *every* value to match — not any — keeps a
    legacy content snapshot from being misread: it would take a run whose
    every tracked file normalized to a bare 64-char hex string.
    """
    return bool(snapshot) and all(_HASH_RE.match(v) for v in snapshot.values())


def diff_snapshot_vs_disk(snapshot: dict[str, str], repo_root: Path) -> dict[str, str]:
    """Compare each snapshot entry to disk; return paths where they differ.

    Value is one of:
      - "missing-on-disk" — snapshot has it, working tree doesn't
      - "content-differs" — file exists but normalized bytes differ
    Paths present on disk but absent from the snapshot are NOT flagged —
    the snapshot is the authority on what's tracked.

    Accepts both snapshot shapes. `schema_version` 3 stores sha256 digests, so
    the disk bytes are hashed before comparing; pre-3 run logs stored the
    normalized content itself and are compared directly, which keeps every
    in-flight branch and unmigrated worktree evaluating correctly. Drop the
    content arm once no pre-3 run log remains.

    Keys under `packages/engine/mcp-server/src/` are skipped: MCP source is
    no longer a tracked dependency (see `_MCP_SRC_PREFIX` and
    `build_snapshot`), so legacy run logs that embedded it stay active
    through unrelated MCP-source churn instead of needing a re-run.

    A key ending in `AGENT_FRONTMATTER_SUFFIX` names the file without the
    suffix and compares only `frontmatter_fingerprint_text` of it, so a
    body-only edit to that agent reports nothing.
    """
    hashed = is_hashed_snapshot(snapshot)
    out: dict[str, str] = {}
    for rel, expected in snapshot.items():
        if rel.startswith(_MCP_SRC_PREFIX):
            continue
        reduced = rel.endswith(AGENT_FRONTMATTER_SUFFIX)
        file_rel = rel[: -len(AGENT_FRONTMATTER_SUFFIX)] if reduced else rel
        # `rel` is a snapshot KEY — an arbitrary string per the schema, arriving
        # from a run log another contributor committed. Contained before the read,
        # and skipped rather than raised so one bad key cannot discard the rest of
        # the comparison. The TypeScript twin does exactly this; without it the
        # two disagreed on a traversing key (it returned "missing-on-disk", this
        # read the outside file and returned "content-differs") and no vector on
        # either side had one.
        abs_path = _contained_abs_path(repo_root, file_rel)
        if abs_path is None or not abs_path.is_file():
            out[rel] = "missing-on-disk"
            continue
        actual = normalize(file_rel, abs_path.read_bytes())
        if reduced:
            actual = frontmatter_fingerprint_text(actual)
        if hashed:
            actual = hash_content(actual)
        if actual != expected:
            out[rel] = "content-differs"
    return out


# ---- internal helpers ----------------------------------------------------


def _contained_abs_path(repo_root: Path, rel: str) -> Path | None:
    """`rel` resolved under `repo_root`, or None if it escapes.

    Mirrors `resolveWithin` in eval/app/lib/fs/safe-path.ts, which the twin of
    this module has to agree with.

    Deliberately LEXICAL. `os.path.abspath` normalizes `..` without following
    symlinks, which is what `path.resolve` does on the TypeScript side.
    `Path.resolve()` would follow them, so a symlink inside the base pointing
    out would be refused here and allowed there — trading the traversal
    divergence for a symlink one, in exactly the case the TypeScript helper
    documents as its accepted gap. Both sides share that gap; closing it means
    realpath at every sink on both, and is not this change.
    """
    if not rel or "\0" in rel:
        return None
    base = os.path.abspath(repo_root)
    abs_path = os.path.abspath(os.path.join(base, rel))
    if abs_path != base and not abs_path.startswith(base + os.sep):
        return None
    return Path(abs_path)


def _ext_of(path: str) -> str:
    if "." not in path:
        return ""
    return "." + path.rsplit(".", 1)[-1].lower()


def _is_test_json_path(repo_rel: str) -> bool:
    return repo_rel.startswith("eval/tests/unit/") and repo_rel.endswith(".json")


def _strip_cosmetic_test_fields(test_raw: dict[str, Any]) -> dict[str, Any]:
    out = copy.deepcopy(test_raw)
    test_block = out.get("test")
    if isinstance(test_block, dict):
        for field in _COSMETIC_TEST_FIELDS:
            test_block.pop(field, None)
    return out


def _normalize_text(content: bytes) -> str:
    text = content.decode("utf-8", errors="replace")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if text and not text.endswith("\n"):
        text += "\n"
    return text


def _embed_tree(snapshot: dict[str, str], directory: Path, repo_root: Path) -> None:
    if not directory.is_dir():
        return
    for path in sorted(directory.rglob("*")):
        if not path.is_file():
            continue
        rel_parts = path.relative_to(directory).parts
        if any(p.startswith(".") or p == "__pycache__" for p in rel_parts):
            continue
        rel = path.relative_to(repo_root).as_posix()
        snapshot[rel] = normalize(rel, path.read_bytes())


def collect_refs(
    tests_dir: Path, test_ids: Iterable[str] | None
) -> dict[str, set[str]]:
    """What the included tests reference: scenarios, MCP fixtures, and the
    agents they run live (`execution.run_agents`, #3568), and their tags."""
    scenarios: set[str] = set()
    fixtures: set[str] = set()
    run_agents: set[str] = set()
    tags: set[str] = set()
    ids_filter = set(test_ids) if test_ids is not None else None

    if not tests_dir.is_dir():
        return {"scenarios": scenarios, "fixtures": fixtures, "run_agents": run_agents, "tags": tags}

    for path in tests_dir.rglob("*.json"):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            continue
        test_block = data.get("test") if isinstance(data, dict) else None
        if not isinstance(test_block, dict):
            continue
        test_id = test_block.get("id", "")
        if ids_filter is not None and test_id not in ids_filter:
            continue
        tags.update(t for t in test_block.get("tags") or [] if isinstance(t, str))
        scenario = (data.get("input") or {}).get("scenario")
        if scenario:
            scenarios.add(scenario)
        for fix in data.get("mcp_fixtures") or []:
            fixtures.add(fix)
        execution = data.get("execution")
        if isinstance(execution, dict):
            for name in execution.get("run_agents") or []:
                if isinstance(name, str) and name:
                    run_agents.add(name)
    return {"scenarios": scenarios, "fixtures": fixtures, "run_agents": run_agents, "tags": tags}
