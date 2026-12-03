"""`relay_fidelity_report.py`'s production arm over a frozen e2e fixture tree.

Hand-counted from `tests/fixtures/relay_fidelity_e2e/alpha/`:

  10-00-00  v8, relay repeats the agent's tail verbatim        -> exact
  11-00-00  v8, relay says only "Done."                        -> dropped
  12-00-00  v8, the tail appears ONLY in a `thread: "sub"`
            narration entry, main says "Done."                 -> dropped
  13-00-00  v8, the log truncated the return                   -> excluded
  14-00-00  v7                                                 -> unscorable

plus a `.ann.json` and a `.final-tree.gedcomx.json` sibling, which are NOT
run logs and must not be counted.

12-00-00 is the one that matters most: it is the over-fire case. A reader that
selects narration on `kind` alone, or that treats an untagged entry as main,
scores it `exact` -- crediting the relay with words only the subagent said,
which is the defect #3188 exists to catch, measuring itself.
"""

import importlib.util
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
FIXTURES = HERE.parent / "fixtures" / "relay_fidelity_e2e"
SCRIPT = HERE.parent.parent / "scripts" / "relay_fidelity_report.py"


def _load():
    spec = importlib.util.spec_from_file_location("relay_fidelity_report", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


rfr = _load()


AGENTS = HERE.parent / "fixtures" / "relay_fidelity_e2e_agents"


def counts():
    return rfr.compute_production_counts(FIXTURES, cutoff=None, agents_root=AGENTS)


def test_counts_are_exactly_the_hand_count():
    c = counts()
    assert {k: v for k, v in c.items() if k != "window"} == {
        "logs_seen": 10,
        "logs_excluded_by_window": 0,
        "excluded_is_error": 1,
        "excluded_no_agent_type": 0,
        "excluded_non_conforming": 1,
        "no_usable_return": 0,
        "no_tail": 1,
        "no_main_narration_for_call": 0,
        "logs_too_old_schema": 2,
        "logs_no_narration": 0,
        "agent_calls": 9,
        "returns_truncated": 1,
        "eligible": 5,
        "exact": 2,
        "normalized": 2,
        "dropped": 3,
        # The eight v8 logs carry no session-start entry, so each is one turn; the
        # turn cases live in `relay_fidelity_e2e_turns/`.
        "logs_no_turn_marker": 8,
        "logs_turns_mismatch": 0,
        "link_returns": 0,
        "link_returns_no_url": 0,
        "links_total": 0,
        "links_survived": 0,
        "links_outside_tail": 0,
    }


def test_every_agent_call_lands_in_exactly_one_line():
    """The report's headline promise. An uncounted residual is the defect this
    exists to prevent, and the first cut had one: 893 of the corpus's 1,738
    Agent calls fell through `continue` with nothing incremented."""
    c = counts()
    accounted = (
        c["excluded_is_error"] + c["excluded_non_conforming"]
        + c["excluded_no_agent_type"] + c["no_usable_return"]
        + c["returns_truncated"] + c["no_tail"]
        + c["no_main_narration_for_call"] + c["eligible"]
    )
    assert accounted == c["agent_calls"]


def test_a_subagents_own_words_are_not_credited_to_the_relay():
    """The over-fire direction, and the whole point of the `thread` tag.

    In 12-00-00 the agent's tail appears verbatim in narration -- but in a
    `thread: "sub"` entry. Selecting on `kind == "assistant"` alone scores it
    `exact`, crediting the relay with words only the subagent said.
    """
    c = counts()
    assert c["exact"] == 2, "10-00-00, and 19-00-00's first call"
    assert c["dropped"] == 3, "12-00-00 must land here, not in exact"


def test_an_errored_spawn_is_excluded_first():
    """Its text is the harness's denial, not the agent's -- charging the relay
    for a spawn that produced no return measures nothing."""
    assert counts()["excluded_is_error"] == 1


def test_an_agent_with_no_summary_section_is_not_scored():
    """Conformance is read off the AGENT BODY, never off the return text.
    807 of the corpus's Agent calls go to agents with no `summary_for_user`
    (image-reader, gps-mentor, research-exhaustiveness); scoring a
    transcription for verbatim presence measures contract coverage, not
    relay fidelity."""
    assert counts()["excluded_non_conforming"] == 1


def test_a_return_with_no_final_rule_is_not_scored_against_its_whole_body():
    """The unit arm counts a tailless return `conforming` but never scores it
    (`ut_fx_notail`). Falling back to the whole body would make a multi-KB
    return the string that must appear verbatim -- a guaranteed false
    `dropped`."""
    c = counts()
    assert c["no_tail"] == 1
    assert c["eligible"] == 5, "the tailless return is not in the denominator"


def test_a_log_truncated_return_is_excluded_not_scored():
    c = counts()
    assert c["returns_truncated"] == 1
    assert c["eligible"] == 5


def test_a_non_integer_schema_version_does_not_abort_the_run():
    """One malformed log must not cost the other eight -- the same policy the
    parse guard above it states."""
    c = counts()
    assert c["logs_too_old_schema"] == 2, "the v7 log and the 'v8' string one"
    assert c["logs_seen"] == 10


def test_sibling_files_are_not_mistaken_for_run_logs():
    """`run-*.json` also matches `run-<ts>.ann.json` and `run-<ts>.final-*.json`.
    Now delegated to `runlog_selection.is_result_json` rather than re-derived;
    the re-derived version reported 611 logs against the real 203."""
    assert counts()["logs_seen"] == 10


def test_the_window_line_is_reported():
    """eval/CLAUDE.md: aggregating e2e readers "window to 14 days and print the
    window plus how many runs they excluded"."""
    c = rfr.compute_production_counts(
        FIXTURES, cutoff=rfr.filter_since.__globals__["date"].today(), agents_root=AGENTS
    )
    assert "Window:" in c["window"]
    assert c["logs_excluded_by_window"] >= 0


def test_an_empty_result_reports_why_rather_than_a_clean_zero():
    empty = {k: 0 for k in counts() if k != "window"}
    empty["logs_seen"] = 9
    empty["logs_too_old_schema"] = 9
    empty["window"] = "Window: entire corpus (9 run(s))."
    out = rfr.format_production_report(empty)
    assert "Nothing scored" in out
    assert "NOT a clean result" in out
    assert "0%" not in out, "a 0% figure would read as a measured rate"


def test_a_scored_result_says_the_percentages_are_not_a_partition():
    """`normalized` includes `exact`, so the three figures can sum past 100%.
    Without the note a reader totals the columns and concludes the counts are
    inconsistent."""
    c = {k: 0 for k in counts() if k != "window"}
    c.update(agent_calls=2, eligible=2, exact=1, normalized=1, dropped=1)
    out = rfr.format_production_report(c)
    assert "Nothing scored" not in out
    assert "50%" in out
    assert "not" in out and "partition" in out


def test_an_unaccounted_residual_is_surfaced_not_hidden():
    """The other direction on the accounting: if a call ever stops landing in a
    line, the report says so rather than letting it vanish."""
    c = {k: 0 for k in counts() if k != "window"}
    c.update(agent_calls=5, eligible=1, exact=1, normalized=1, dropped=0)
    assert "UNACCOUNTED" in rfr.format_production_report(c)


def test_a_missing_root_raises_rather_than_printing_zeros():
    import pytest

    with pytest.raises(FileNotFoundError):
        rfr.compute_production_counts(FIXTURES / "nope", agents_root=AGENTS)


def test_a_long_return_is_kept_AND_scored_end_to_end():
    """The acceptance check joined rather than proved in halves.

    `test_agent_return_is_not_cut_at_the_500_char_bound` proves the orchestrator
    keeps a long return; this proves one flows all the way through to a score.
    Before the fixture was lengthened, every fixture return was ~200 chars, so
    the two halves were each proven and never met.
    """
    import json

    log = FIXTURES / "alpha" / "run-2026-10-13_10-00-00.json"
    data = json.loads(log.read_text(encoding="utf-8"))
    raw = json.loads(data["tool_calls"][0]["response_summary"])[0]["text"]
    assert len(raw) > 500, "fixture must exercise a return past the old bound"
    assert "[truncated by harness" not in raw

    c = counts()
    assert c["exact"] == 2, "the long return is among those scored verbatim"


def test_a_slug_filter_narrows_the_corpus():
    """`TEST=<slug>` matches the siblings (`e2e-corpus`, `e2e-latency`, …).
    Without it `make e2e-relay-fidelity TEST=x` silently reported everything."""
    assert rfr.compute_production_counts(
        FIXTURES, cutoff=None, agents_root=AGENTS, test_slug="alpha"
    )["logs_seen"] == 10
    assert rfr.compute_production_counts(
        FIXTURES, cutoff=None, agents_root=AGENTS, test_slug="no-such-fixture"
    )["logs_seen"] == 0


def test_each_call_is_scored_against_its_own_window_not_the_whole_run():
    """19-00-00: two Agent calls returning the SAME formulaic tail. The main
    thread relays the first faithfully and says only "All done." after the
    second.

    Pooling the run's narration scores BOTH `exact` -- 100% verbatim fidelity
    where the truth is 50% -- because the first relay's words are still in the
    blob when the second call is scored. Measured at exactly that before the
    fix. The body says a busy run carries 20-30 Agent calls, so this is the
    normal shape, not an edge case, and it fails in the direction that HIDES
    the defect the report exists to find.
    """
    c = counts()
    assert c["agent_calls"] == 9, "the two-call log adds two"
    assert c["exact"] == 2, "one from 10-00-00, one from 19-00-00's first call"
    assert c["dropped"] == 3, "19-00-00's second call must land here"


def test_since_and_test_are_refused_when_they_would_do_nothing():
    """They apply to `--production` only; accepting and ignoring one is the
    "exit 0 having done nothing" shape this report exists to remove.

    Pinned because it was wrong twice. Comparing `args.since` against the RAW
    default errors on every bare invocation (`add_since_arg` converts its
    string default, so a date never equals "14"). Comparing against the
    CONVERTED default misses `--since 14` and `--since=14` — 14 IS the default,
    so they compare equal and the flag is silently ignored at exactly the value
    the Makefile help lists first. Only argv distinguishes supplied-and-equal
    from not-supplied.

    Driven through explicit argv, never a shell loop: a shell loop reported
    `--since 14` as exit 2 while the program exited 0, and that false reading
    reached a commit message.
    """
    import subprocess
    import sys

    script = SCRIPT

    def run(*argv):
        return subprocess.run(
            [sys.executable, str(script), *argv],
            capture_output=True, text=True, encoding="utf-8",
        ).returncode

    assert run() == 0, "the bare unit arm must still work"
    for argv in (
        ("--since", "14"),
        ("--since=14"),
        ("--since", "all"),
        ("--test", "alpha"),
    ):
        argv = (argv,) if isinstance(argv, str) else argv
        assert run(*argv) == 2, f"{argv} should be refused without --production"


def test_the_writer_emits_a_version_this_report_will_score():
    """Reverting the bump while keeping the capture leaves every new run log
    below the floor, and an empty denominator is exactly today's expected
    state, so nothing else notices."""
    from e2e.result import HARNESS_SCHEMA_VERSION

    assert HARNESS_SCHEMA_VERSION >= rfr.MIN_PRODUCTION_SCHEMA_VERSION


def test_an_untagged_assistant_entry_is_not_credited_to_the_relay(tmp_path):
    """Selection is on `thread == "main"`, never on the absence of `thread`."""
    import json

    src = FIXTURES / "alpha" / "run-2026-10-13_10-00-00.json"
    log = json.loads(src.read_text(encoding="utf-8"))
    for n in log["narration"]:
        n.pop("thread")
    (tmp_path / "beta").mkdir()
    (tmp_path / "beta" / src.name).write_text(json.dumps(log), encoding="utf-8")
    c = rfr.compute_production_counts(tmp_path, cutoff=None, agents_root=AGENTS)
    assert c["exact"] == 0 and c["eligible"] == 0, c


# ── the window runs to the end of the turn (issue #4660 item 3) ───────────────────────
#
# `tests/fixtures/relay_fidelity_e2e_turns/<slug>/`, one case per slug, generated with a
# session-start harness entry at each turn's start, as the orchestrator writes one per
# `system:init`. Its own root, because the counts are corpus-wide and a slug under
# `relay_fidelity_e2e/` would move the hand count above.

TURNS = HERE.parent / "fixtures" / "relay_fidelity_e2e_turns"


def turn_counts(slug: str) -> dict:
    return rfr.compute_production_counts(TURNS, cutoff=None, agents_root=AGENTS, test_slug=slug)


def test_a_batch_relayed_at_the_end_of_the_turn_is_credited():
    """Two calls of a parallel batch, relayed together after the second returns. Scored only
    up to the next Agent call, the first saw no relay text at all."""
    c = turn_counts("batch")
    assert (c["eligible"], c["exact"], c["dropped"], c["no_main_narration_for_call"]) == (2, 2, 0, 0), c


def test_a_batch_whose_closing_text_drops_one_return_scores_the_drop():
    c = turn_counts("drop")
    assert (c["eligible"], c["exact"], c["dropped"], c["no_main_narration_for_call"]) == (2, 1, 1, 0), c


def test_words_said_in_the_next_turn_are_not_credited():
    """The tail is said only after the next session start, and no Agent call comes between,
    so a next-Agent window credits it. The turn ended on "Searching."."""
    c = turn_counts("nextturn")
    assert (c["eligible"], c["exact"], c["dropped"]) == (1, 0, 1), c


def test_a_turns_closing_text_belongs_to_that_turn_by_list_order():
    """The closing text and the next session start share `tool_calls_before`; the text comes
    first in the narration, so it is the ending turn's."""
    c = turn_counts("listorder")
    assert (c["eligible"], c["exact"], c["dropped"]) == (1, 1, 0), c


def test_one_relay_does_not_credit_two_calls_with_the_same_tail():
    """Two calls in one turn return byte-identical tails and the turn relays it once: one is
    relayed, one dropped. A turn-sized window alone would credit both."""
    c = turn_counts("sametail")
    assert (c["eligible"], c["exact"], c["normalized"], c["dropped"]) == (2, 1, 1, 1), c


def test_link_survival_scores_the_tail_urls_whole():
    """The tail carries a markdown link, a URL ending a sentence and a URL that is the prefix
    of a longer one; the body above the `---` carries a fourth. The relay shows the first two
    bare and only the LONGER form of the third."""
    c = turn_counts("links")
    assert {k: c[k] for k in ("link_returns", "link_returns_no_url", "links_total",
                              "links_survived", "links_outside_tail")} == {
        "link_returns": 2, "link_returns_no_url": 1, "links_total": 3,
        "links_survived": 2, "links_outside_tail": 1}, c


def test_every_turn_fixture_call_lands_in_exactly_one_line():
    c = rfr.compute_production_counts(TURNS, cutoff=None, agents_root=AGENTS)
    assert c["logs_no_turn_marker"] == 0 and c["logs_turns_mismatch"] == 0, c
    assert "UNACCOUNTED" not in rfr.format_production_report(c)


def test_a_log_whose_turns_disagree_with_usage_per_turn_is_reported(tmp_path):
    """One session start but two `usage.per_turn` rows: the turns would merge silently, so
    the log is counted. A non-step run has no `per_turn` key and is not."""
    import json

    src = TURNS / "batch" / "run-2026-11-30_10-00-00.json"
    log = json.loads(src.read_text(encoding="utf-8"))
    log["usage"] = {"step_mode": "unattended", "per_turn": [{}, {}]}
    (tmp_path / "merged").mkdir()
    (tmp_path / "merged" / src.name).write_text(json.dumps(log), encoding="utf-8")
    c = rfr.compute_production_counts(tmp_path, cutoff=None, agents_root=AGENTS)
    assert c["logs_turns_mismatch"] == 1, c
    assert "starts != per_turn rows     1" in rfr.format_production_report(c)


def test_two_calls_with_the_same_tail_each_relayed_are_both_credited():
    """Relayed once between the calls and once after the second. Scored front to back, the
    first call would use the occurrence only the second's window holds."""
    c = turn_counts("sametail_both")
    assert (c["eligible"], c["exact"], c["dropped"]) == (2, 2, 0), c


def test_a_tail_relayed_across_two_messages_is_credited():
    """The relay is matched against the turn's text joined, not one message at a time."""
    c = turn_counts("split")
    assert (c["eligible"], c["exact"], c["dropped"]) == (1, 1, 0), c


def test_a_non_step_run_is_one_turn_through_a_resume():
    """A second init in a run with no `per_turn` rows is a resume, not a turn the
    researcher saw end, so a relay after it still credits the call before it."""
    c = turn_counts("resume")
    assert (c["eligible"], c["exact"], c["dropped"], c["logs_turns_mismatch"]) == (1, 1, 0, 0), c


def test_one_shown_link_credits_one_return_and_an_escaped_amp_counts():
    """Two returns carry the same URL and the turn shows it once, with `&amp;` for `&`
    (which the chat renders as `&`): one of the two survives."""
    c = turn_counts("linkclaim")
    assert (c["links_total"], c["links_survived"]) == (2, 1), c


# ── planted logs and parity with the code this report restates (PR #4966 review) ──────

REPO = Path(__file__).resolve().parents[4]


def _planted(tmp_path, calls, narration):
    import json

    (tmp_path / "planted").mkdir()
    log = {"harness_schema_version": 8, "tool_calls": calls, "narration": narration}
    (tmp_path / "planted" / "run-2026-11-30_10-00-00.json").write_text(json.dumps(log), encoding="utf-8")
    return rfr.compute_production_counts(tmp_path, cutoff=None, agents_root=AGENTS)


def _ret(text):
    import json

    return json.dumps([{"type": "text", "text": text}, {"type": "text", "text": "agentId: x"}])


def _main(tcb, text):
    return {"kind": "assistant", "thread": "main", "tool_calls_before": tcb, "text": text}


def test_words_said_before_a_call_is_spawned_are_not_its_relay(tmp_path):
    """The tail is said after the first call and before the second, which returns it."""
    tail = "I searched the 1860 census for George Ackerman and found one match in Bucks County."
    c = _planted(
        tmp_path,
        [{"tool": "Agent", "args": {"subagent_type": "good"}, "response_summary": None},
         {"tool": "Agent", "args": {"subagent_type": "good"}, "response_summary": _ret(f"Head\n\n---\n\n{tail}")}],
        [_main(1, tail), _main(2, "All done.")],
    )
    assert (c["no_usable_return"], c["eligible"], c["exact"], c["dropped"]) == (1, 1, 0, 1), c


def test_link_survival_reads_a_bold_upper_case_url_and_skips_errored_and_truncated_returns(tmp_path):
    url = "https://www.findagrave.com/memorial/search?lastname=Ackerman"
    tail = f"Head\n\n---\n\nSearch Find a Grave: {url}"
    sx = {"subagent_type": "search-external-sites"}
    c = _planted(
        tmp_path,
        [{"tool": "Agent", "args": sx, "response_summary": _ret(tail)},
         {"tool": "Agent", "args": sx, "is_error": True, "response_summary": _ret(tail)},
         {"tool": "Agent", "args": sx, "response_summary": _ret(f"{tail} {rfr.TRUNCATION_MARKER} 9 chars]")}],
        [_main(3, f"Open **HTTPS://{url[len('https://'):]}**.")],
    )
    assert (c["link_returns"], c["links_total"], c["links_survived"]) == (1, 1, 1), c


def test_one_relay_does_not_credit_two_calls_whose_tails_differ_only_in_markdown(tmp_path):
    """The earlier tail is the later one without its bold; the turn says the earlier one once."""
    bare = "I searched the 1860 census for George Ackerman and found one match in Bucks County."
    bold = bare.replace("George", "**George**")
    good = {"subagent_type": "good"}
    c = _planted(
        tmp_path,
        [{"tool": "Agent", "args": good, "response_summary": _ret(f"Head\n\n---\n\n{bare}")},
         {"tool": "Agent", "args": good, "response_summary": _ret(f"Head\n\n---\n\n{bold}")}],
        [_main(2, bare)],
    )
    assert (c["eligible"], c["normalized"], c["dropped"]) == (2, 1, 1), c


def _hosted_url_list():
    """`_SHOWN_URL` and `_shown_url_key` lifted from the host, which this venv cannot import."""
    import ast
    import re
    from urllib.parse import quote

    path = REPO / "apps/server/app/agent/continue_policy.py"
    wanted = {"_SHOWN_URL", "_shown_url_key", "_url_canon", "_encode_unsafe"}
    nodes = [
        n for n in ast.parse(path.read_text(encoding="utf-8")).body
        if (isinstance(n, ast.FunctionDef) and n.name in wanted)
        or (isinstance(n, ast.Assign) and any(getattr(t, "id", None) in wanted for t in n.targets))
    ]
    assert {getattr(n, "name", None) or n.targets[0].id for n in nodes} == wanted, path
    ns: dict = {"re": re, "quote": quote}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(path), "exec"), ns)
    return ns["_SHOWN_URL"], lambda text: [ns["_shown_url_key"](u) for u in ns["_SHOWN_URL"].findall(text)]


@pytest.mark.parametrize("text", [
    "See https://example.org/a.",
    "[A](https://example.org/a?x=1&amp;y=2)",
    "**https://example.org/b**",
    "(https://example.org/c)",
    "HTTPS://Example.org/D",
    "<https://example.org/e>",
    "`https://example.org/f`",
    "'https://example.org/g'",
    "https://en.wikipedia.org/wiki/Foo_(bar)",
    "https://example.org/h)!?",
    "|https://example.org/i|",
    "https://example.org/j%26k_",
    "two: https://a.org/1, and https://a.org/2;",
])
def test_the_url_matcher_reads_a_text_as_the_host_does(text):
    pattern, hosted = _hosted_url_list()
    assert (rfr._URL.pattern, rfr._URL.flags) == (pattern.pattern, pattern.flags)
    assert rfr._url_list(text) == hosted(text)


def test_the_session_start_prefix_is_the_text_the_orchestrator_writes():
    src = (REPO / "eval/harness/e2e/orchestrator.py").read_text(encoding="utf-8")
    assert f'f"{rfr.SESSION_START_PREFIX}: {{note}}"' in src
