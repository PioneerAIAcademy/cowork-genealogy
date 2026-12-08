"""Tests for harness.workspace — per-test temp dirs and file snapshots."""

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from harness.workspace import (
    InvalidScenarioError,
    build_workspace,
    snapshot_files,
    workspace_parent,
)


REPO_ROOT = Path(__file__).resolve().parents[4]
PLUGIN_SKILLS = REPO_ROOT / "packages/engine/plugin/skills"
SCENARIOS = REPO_ROOT / "eval/fixtures/scenarios"


def test_missing_scenario_raises(tmp_path):
    with pytest.raises(InvalidScenarioError):
        build_workspace(
            scenario_name="does-not-exist",
            scenarios_dir=SCENARIOS,
            skills_dir=PLUGIN_SKILLS,
            target_dir=tmp_path,
        )


def test_snapshot_captures_json_files(tmp_path):
    (tmp_path / "research.json").write_text(json.dumps({"x": 1}), encoding="utf-8")
    (tmp_path / "tree.gedcomx.json").write_text(json.dumps({"persons": []}), encoding="utf-8")
    (tmp_path / "other.txt").write_text("hello", encoding="utf-8")

    snap = snapshot_files(tmp_path)
    assert snap["research_json"] == {"x": 1}
    assert snap["tree_gedcomx_json"] == {"persons": []}
    # other files captured as raw
    assert "other.txt" in snap["files"]
    assert snap["files"]["other.txt"] == "hello"


def test_snapshot_returns_none_for_missing_json(tmp_path):
    snap = snapshot_files(tmp_path)
    assert snap["research_json"] is None
    assert snap["tree_gedcomx_json"] is None
    assert snap["files"] == {}


def test_snapshot_ignores_dot_claude_directory(tmp_path):
    (tmp_path / ".claude").mkdir()
    (tmp_path / ".claude" / "skills").mkdir()
    (tmp_path / ".claude" / "skills" / "foo.md").write_text("skill content", encoding="utf-8")
    (tmp_path / "notes.md").write_text("notes content", encoding="utf-8")

    snap = snapshot_files(tmp_path)
    # .claude/ is the harness's own scaffolding — must not pollute the diff
    assert all(not p.startswith(".claude") for p in snap["files"])
    assert snap["files"]["notes.md"] == "notes content"


def test_snapshot_handles_subdirectories(tmp_path):
    nested = tmp_path / "subdir"
    nested.mkdir()
    (nested / "file.md").write_text("nested content", encoding="utf-8")
    snap = snapshot_files(tmp_path)
    assert snap["files"]["subdir/file.md"] == "nested content"


def test_cleanup_session_store_removes_matching_entry(tmp_path, monkeypatch):
    from harness import workspace as ws

    fake_session_root = tmp_path / "sessions"
    fake_session_root.mkdir()
    monkeypatch.setattr(ws, "_SESSION_STORE_ROOT", fake_session_root)

    # Drop a stub session entry that matches the SDK's key for our workspace.
    from claude_agent_sdk import project_key_for_directory
    workspace = tmp_path / "ws"
    workspace.mkdir()
    key = project_key_for_directory(str(workspace))
    target = fake_session_root / key
    target.mkdir()
    (target / "session.json").write_text("{}", encoding="utf-8")

    ws.cleanup_session_store(workspace)
    assert not target.exists()


def test_cleanup_session_store_noop_when_missing(tmp_path, monkeypatch):
    from harness import workspace as ws
    fake_session_root = tmp_path / "sessions"
    fake_session_root.mkdir()
    monkeypatch.setattr(ws, "_SESSION_STORE_ROOT", fake_session_root)
    # No matching entry — must not raise.
    ws.cleanup_session_store(tmp_path / "nonexistent")


# --- Where workspaces are created -----------------------------------


def test_workspace_parent_is_the_resolved_short_tmp_on_posix(tmp_path):
    link = tmp_path / "tmp-link"
    real = tmp_path / "real"
    real.mkdir()
    link.symlink_to(real, target_is_directory=True)
    # Resolved: the SDK reports its cwd with symlinks followed, and the relay
    # check compares the path character for character.
    assert workspace_parent("posix", str(link)) == str(real.resolve())


def test_workspace_parent_keeps_the_platform_default_off_posix(tmp_path):
    assert workspace_parent("nt", str(tmp_path)) is None


def test_workspace_parent_falls_back_when_the_short_tmp_is_unusable(tmp_path):
    a_file = tmp_path / "not-a-dir"
    a_file.write_text("x", encoding="utf-8")
    assert workspace_parent("posix", str(tmp_path / "missing")) is None
    assert workspace_parent("posix", str(a_file)) is None


def test_workspace_parent_falls_back_when_the_short_tmp_is_read_only(tmp_path):
    locked = tmp_path / "locked"
    locked.mkdir()
    locked.chmod(0o500)
    try:
        assert workspace_parent("posix", str(locked)) is None
    finally:
        locked.chmod(0o700)


def test_the_default_workspace_parent_has_no_long_random_component():
    """The defect this exists for: a 30-character random folder name in the
    path a model has to type back."""
    parent = workspace_parent()
    if parent is None:
        pytest.skip("no short temp directory on this platform")
    assert max(len(part) for part in Path(parent).parts) <= 12, parent

