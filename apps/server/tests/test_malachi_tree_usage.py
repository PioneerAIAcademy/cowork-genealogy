"""``make malachi-tree-usage``'s count (``proto/malachi/tree_usage.py``) on planted log lines.

``today`` is fixed, so no result depends on when the suite runs. The two guards at the end read
the tool server's own source: a renamed tool or a changed log line would otherwise count as 0
without a word. The shell half is in ``test_malachi_stack.py``.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from datetime import date, datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "apps/server/proto/malachi/tree_usage.py"
ENGINE = ROOT / "packages/engine/mcp-server"
sys.path.insert(0, str(SCRIPT.parent))

import tree_usage  # noqa: E402

TODAY = date(2026, 12, 16)
ZERO = (0, 0, 0, 0, 0, 0, 0)


def line(at: str, tool: str, user: str = "usr_a", status: str = "200") -> str:
    """One saved line; ``at`` is ``HH:MM[:SS]`` today, or a whole ``YYYY-MM-DDTHH:MM``."""
    day, clock = at.split("T") if "T" in at else (str(TODAY), at)
    clock = clock if clock.count(":") == 2 else f"{clock}:00"
    return f"{day}T{clock}.000000001Z ev=tool_call surface=connector user_id={user} tool={tool} fs_status={status}"


def rows(*lines: str, days: int = 7) -> dict[str, tuple[int, ...]]:
    return dict(tree_usage.tally(tree_usage.parse(lines), TODAY, days))


def total(*lines: str, days: int = 7) -> tuple[int, ...]:
    return rows(*lines, days=days)["total"]


def test_a_gap_over_thirty_minutes_starts_a_session_and_thirty_or_less_does_not():
    assert total(line("10:00", "record_search"), line("10:31", "record_read"))[0] == 2
    assert total(line("10:00", "record_search"), line("10:30", "record_read"))[0] == 1
    assert total(line("10:00", "record_search"), line("10:29", "record_read"))[0] == 1


def test_a_request_that_calls_no_tool_does_not_join_two_sessions():
    for method in ("initialize", "ping", "-", "tools/list", "notifications/initialized"):
        assert total(line("10:00", "record_search"), line("10:25", method), line("10:50", "record_read"))[0] == 2, method


def test_a_tool_that_is_not_research_joins_two_sessions():
    assert total(line("10:00", "record_search"), line("10:25", "auth_status"), line("10:50", "record_read"))[0] == 1


def test_two_users_at_the_same_time_are_two_sessions():
    assert total(line("10:00", "record_search"), line("10:01", "record_search", user="usr_b"))[:2] == (2, 2)


def test_a_session_with_no_research_counts_nowhere_and_neither_does_its_save():
    assert total(line("10:00", "auth_status"), line("10:01", "convert_calendar")) == ZERO
    assert total(line("10:00", "user_tree_save", status="500"), line("10:01", "user_tree_note")) == ZERO


def test_every_research_tool_makes_a_research_session():
    for tool in ("record_search", "fulltext_search", "person_search", "image_search", "record_read", "image_read"):
        assert total(line("10:00", tool))[0] == 1, tool


def test_a_line_saved_twice_is_one_call_and_two_calls_to_one_tool_are_two():
    research, save = line("10:00", "record_search"), line("10:01", "user_tree_save")
    assert total(research, save, research, save)[5] == 1
    assert total(research, save, line("10:01:01", "user_tree_save"))[5] == 2


def test_a_session_that_saved_and_noted_is_one_under_either():
    both = [line("10:00", "record_search"), line("10:01", "user_tree_save"), line("10:02", "user_tree_note")]
    noted = [line("12:00", "record_search"), line("12:01", "user_tree_note")]
    neither = [line("14:00", "record_search"), line("14:01", "user_tree_copy")]
    assert total(*both) == (1, 1, 1, 1, 1, 1, 0)
    assert total(*both, *noted, *neither) == (3, 1, 1, 2, 2, 1, 0)


def test_a_session_across_midnight_belongs_to_the_day_of_its_first_call():
    got = rows(line("2026-12-15T23:50", "record_search"), line("00:05", "user_tree_save"))
    assert got == {"2026-12-15": (1, 1, 1, 0, 1, 1, 0), "2026-12-16 (so far)": ZERO, "total": (1, 1, 1, 0, 1, 1, 0)}


def test_a_session_that_began_before_the_window_is_left_out_whole():
    before = [line("2026-12-15T23:50", "record_search"), line("00:05", "record_search"), line("00:06", "user_tree_save")]
    assert total(*before, days=1) == ZERO
    assert total(*before, days=2)[0] == 1


def test_a_user_on_two_days_is_one_user_in_the_total():
    got = rows(line("2026-12-15T10:00", "record_search"), line("10:00", "record_search"))
    assert [counts[:2] for counts in got.values()] == [(1, 1), (1, 1), (2, 1)]


def test_the_window_is_the_last_days_with_today_and_starts_no_earlier_than_the_log():
    old = line("2026-12-01T10:00", "record_search")
    assert list(rows(old, days=2)) == ["2026-12-15", "2026-12-16 (so far)", "total"]
    # Any saved line shows that the log covers its day, a server's start-up line included.
    started = "2026-12-14T09:00:00.000000001Z fs budget: off"
    assert list(rows(started, line("10:00", "record_search"))) == [
        "2026-12-14", "2026-12-15", "2026-12-16 (so far)", "total"]
    assert list(rows()) == ["2026-12-16 (so far)", "total"]


def test_a_save_with_a_failing_status_is_counted():
    for status, failing in (("400", 1), ("429", 1), ("500", 1), ("timeout", 1), ("200", 0), ("399", 0), ("-", 0)):
        got = total(line("10:00", "record_search", status="500"), line("10:01", "user_tree_save", status=status))
        assert got[5:] == (1, failing), status


def test_a_tool_call_line_with_no_time_or_a_field_missing_is_skipped_and_counted():
    good = line("10:00", "record_search")
    bare = good.split(" ", 1)[1]
    short = line("10:01", "user_tree_save").replace(" user_id=usr_a", "")
    log = tree_usage.parse([good, bare, bare, short, short, "2026-12-16T10:00:00Z fs budget: off", "no stamp here"])
    assert len(log.calls) == 1
    assert log.skipped == 3, "each line with no time, and the repeated short one once"
    assert "not counted, with no time or a field missing: 3" in tree_usage.report(log, TODAY, 7)
    assert "not counted" not in tree_usage.report(tree_usage.parse([good]), TODAY, 7)


def test_calls_that_never_ran_are_not_calls():
    other = line("10:01", "user_tree_save").replace("ev=tool_call", "ev=tool_abandoned")
    assert total(line("10:00", "record_search"), other)[5] == 0


def test_the_script_prints_counts_and_no_user_id():
    now = datetime.now(timezone.utc)
    text = "\n".join(line(f"{now:%Y-%m-%dT%H:%M:%S}", tool, user="usr_secret") for tool in ("record_search", "user_tree_save"))
    result = subprocess.run([sys.executable, str(SCRIPT), "--days", "2"], input=text, capture_output=True, text=True,
                            encoding="utf-8", timeout=60)
    assert result.returncode == 0, result.stderr
    assert re.search(r"^total +1 +1 +1 +0 +1 +1 +0$", result.stdout, re.M), result.stdout
    assert "usr_secret" not in result.stdout + result.stderr
    assert "not that it succeeded" in result.stdout and "failed" not in result.stdout


def test_every_tool_the_count_names_is_one_the_server_has():
    tools = {tool["name"] for tool in json.loads((ENGINE / "manifest.json").read_text(encoding="utf-8"))["tools"]}
    assert tree_usage.RESEARCH_TOOLS | {tree_usage.SAVE_TOOL, tree_usage.NOTE_TOOL} <= tools


def test_the_line_the_tool_server_writes_is_one_the_count_reads():
    source = (ENGINE / "src/http-server.ts").read_text(encoding="utf-8")
    [written] = re.findall(r"process\.stderr\.write\(([^;]*?ev=tool_call [^;]*?),?\s*\);", source)
    text = "".join(re.findall(r"`([^`]*)`", written)).removesuffix("\\n")
    for value in ("usr_a", "record_search", "200"):
        text = re.sub(r"\$\{.*?\}", value, text, count=1)
    assert "${" not in text
    [call] = tree_usage.parse([f"2026-12-16T10:00:00.000000001Z {text}"]).calls
    assert (call.user, call.tool, call.status) == ("usr_a", "record_search", "200")
