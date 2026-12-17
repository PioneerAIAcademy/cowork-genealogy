"""How many research sessions on the connector save to the researcher's AI Research tree:
``make malachi-tree-usage``.

Reads the tool server's saved log on stdin, each line starting with Docker's timestamp, and
prints counts only, never a user id. Standard library only: it needs no database and no
settings, so it runs wherever the log can be piped to it. The line it reads is written by
``handleMcpPost`` in ``packages/engine/mcp-server/src/http-server.ts``.
"""

from __future__ import annotations

import argparse
import re
import sys
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone

RESEARCH_TOOLS = frozenset({"record_search", "fulltext_search", "person_search", "image_search",
                            "record_read", "image_read"})
SAVE_TOOL = "user_tree_save"
NOTE_TOOL = "user_tree_note"
# A request that calls no tool logs its JSON-RPC method instead. Every other method holds a "/".
NOT_TOOLS = frozenset({"-", "initialize", "ping"})
FIELDS = ("surface", "user_id", "tool", "fs_status")
# The log carries no conversation id, so a longer silence than this starts a new session.
SESSION_GAP = timedelta(minutes=30)

TIMESTAMP = re.compile(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?Z ")
COLUMNS = ("research sessions", "users", "called save", "called note", "called either",
           "save calls", "save calls with a failing status")


@dataclass(frozen=True)
class Call:
    at: datetime
    user: str
    tool: str
    status: str


@dataclass
class Log:
    calls: list[Call]
    skipped: int
    first_day: date | None


def _timestamp(line: str) -> datetime | None:
    match = TIMESTAMP.match(line)
    if not match:
        return None
    try:
        whole = datetime.strptime(match[1], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
    except ValueError:
        return None
    return whole + timedelta(microseconds=int((match[2] or "0")[:6].ljust(6, "0")))


def parse(lines: Iterable[str]) -> Log:
    """The tool calls in a saved log. A line saved twice is one call; a tool-call line with no
    timestamp or a missing field is only counted, in ``skipped``."""
    log = Log([], 0, None)
    seen: set[str] = set()
    for raw in lines:
        line = raw.rstrip("\r\n")
        at = _timestamp(line)
        if at is not None:
            if line in seen:
                continue
            seen.add(line)
            log.first_day = min(log.first_day or at.date(), at.date())
        tokens = line.split()
        if "ev=tool_call" not in tokens:
            continue
        fields = dict(token.split("=", 1) for token in tokens if "=" in token)
        if at is None or not all(fields.get(name) for name in FIELDS):
            log.skipped += 1
            continue
        if fields["tool"] in NOT_TOOLS or "/" in fields["tool"]:
            continue
        log.calls.append(Call(at, fields["user_id"], fields["tool"], fields["fs_status"]))
    return log


def sessions(calls: Iterable[Call]) -> list[list[Call]]:
    """Each user's calls, cut wherever the gap is over ``SESSION_GAP``."""
    out: list[list[Call]] = []
    for call in sorted(calls, key=lambda c: (c.user, c.at)):
        if out and out[-1][-1].user == call.user and call.at - out[-1][-1].at <= SESSION_GAP:
            out[-1].append(call)
        else:
            out.append([call])
    return out


def is_failing(status: str) -> bool:
    return status == "timeout" or (status.isdecimal() and int(status) >= 400)


def count(group: list[list[Call]]) -> tuple[int, ...]:
    """One row, in the order of ``COLUMNS``."""
    tools = [{call.tool for call in session} for session in group]
    saves = [call for session in group for call in session if call.tool == SAVE_TOOL]
    return (
        len(group),
        len({session[0].user for session in group}),
        sum(SAVE_TOOL in named for named in tools),
        sum(NOTE_TOOL in named for named in tools),
        sum(bool(named & {SAVE_TOOL, NOTE_TOOL}) for named in tools),
        len(saves),
        sum(is_failing(call.status) for call in saves),
    )


def tally(log: Log, today: date, days: int) -> list[tuple[str, tuple[int, ...]]]:
    """A row for each of the last ``days`` UTC days, then the total. A session belongs to the day
    of its first call, so the split comes before the window. Days before the first saved line are
    left out: nothing is known about them."""
    research = [s for s in sessions(log.calls) if any(call.tool in RESEARCH_TOOLS for call in s)]
    first = max(today - timedelta(days=days - 1), min(log.first_day or today, today))
    rows, window = [], []
    for offset in range((today - first).days + 1):
        day = first + timedelta(days=offset)
        group = [s for s in research if s[0].at.date() == day]
        window += group
        rows.append((f"{day}{' (so far)' if day == today else ''}", count(group)))
    return [*rows, ("total", count(window))]


def report(log: Log, today: date, days: int) -> str:
    rows = tally(log, today, days)
    width = max(len(label) for label, _ in rows)
    lines = ["  ".join([f"{'UTC day':<{width}}", *COLUMNS])]
    lines += ["  ".join([f"{label:<{width}}", *(f"{n:>{len(name)}}" for n, name in zip(counts, COLUMNS))])
              for label, counts in rows]
    lines += ["",
              "The log shows that a save was called, not that it succeeded. A save that worked can carry a",
              "failing status: the line keeps the first one FamilySearch gave on the way."]
    if log.skipped:
        lines.append(f"Tool-call lines not counted, with no time or a field missing: {log.skipped}")
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--days", type=int, required=True)
    days = parser.parse_args().days
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    log = parse(sys.stdin)
    # Read after the log, so a call made just before midnight is never later than today.
    print(report(log, datetime.now(timezone.utc).date(), days))


if __name__ == "__main__":
    main()
