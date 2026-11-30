"""The host posts each new search link (issue #4660, lead ruling 2026-11-23, "link site").

An external-site search is a link the researcher has to open. It used to reach the chat
only if the main thread relayed the agent's report, while `project_context`'s
`awaitingUser` treated it as handed over regardless; in one alpha session 11 logged links
never reached the chat. Both hosted planes now post every hand-off a turn opened as its own
paragraph of the reply. These drive the alpha through `RealAgent.handle_turn` with real SDK
message objects, as `test_completion_halt.py` does; the worker's arm is in
`test_proto_worker.py`.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from app.agent import continue_policy as cp
from app.agent import real_agent

URL_A = "https://www.findagrave.com/memorial/search?firstname=Thomas&lastname=Hagell_x"
URL_B = "https://www.ancestry.com/search/?name=Thomas_Hagell&death=1882_utah-usa"
URL_C = "https://billiongraves.com/search/results?given_names=Thomas&family_names=Hagell"


def _hand_off(log_id: str, url: str, outcome: str = "partial", captured: bool = False,
              site: str = "findagrave") -> dict:
    return {"id": log_id, "tool": "external_site", "outcome": outcome, "plan_item_id": "pli_001",
            "external_site": {"site": site, "url_generated": url, "capture_received": captured}}


def _write_log(project_dir: Path, *entries: dict) -> None:
    (project_dir / "research.json").write_text(
        json.dumps({"project": {"status": "active"}, "log": list(entries)}), encoding="utf-8")


# ── the paragraph ─────────────────────────────────────────────────────────────────────


def test_the_paragraph_names_the_site_and_autolinks_the_url():
    text = cp.hand_off_link_text(URL_A)
    assert text.startswith("Search to run on findagrave.com:")
    assert text.endswith(f"<{URL_A}>"), "an autolink, so `_` in the URL is not read as markup"
    assert "log_" not in text and "pli_" not in text, "no internal ids reach the researcher"


def test_a_url_with_no_host_still_reads():
    """No scheme and no host: `<not-a-url>` would parse as an HTML tag and be dropped, so it
    is shown as code."""
    assert cp.hand_off_link_text("not-a-url") == (
        "Search to run: open this link, then send back what you find there.\n`not-a-url`")


def test_a_url_with_no_scheme_gets_https():
    """An autolink needs a scheme; `<www.ancestry.com/...>` renders as literal text."""
    text = cp.hand_off_link_text("www.ancestry.com/search/?name=Thomas_Hagell")
    assert text.startswith("Search to run on ancestry.com:")
    assert text.endswith("<https://www.ancestry.com/search/?name=Thomas_Hagell>")


@pytest.mark.parametrize(
    ("logged", "link"),
    [("www.findagrave.com:443/memorial/search?x=1", "https://www.findagrave.com:443/memorial/search?x=1"),
     ("//billiongraves.com/search", "https://billiongraves.com/search"),
     ("HTTPS://www.ancestry.com/search", "HTTPS://www.ancestry.com/search"),
     ("ancestry.com", "https://ancestry.com"),
     ("familysearch.org/search/record/results?q.surname=Hagell",
      "https://familysearch.org/search/record/results?q.surname=Hagell"),
     ("www.genealogy.example/search", "https://www.genealogy.example/search"),
     ("trove.nla.gov.au/search", "https://trove.nla.gov.au/search")],
)
def test_a_host_name_is_a_web_link(logged, link):
    """/code-review round 3: `www.findagrave.com:443/...` used to read as the scheme
    `www.findagrave.com:` and get no `https://`, a link the browser cannot open."""
    assert cp.hand_off_link_text(logged).endswith(f"<{link}>")


@pytest.mark.parametrize(
    "logged", ["no results found.", "javascript:alert(1)", "data:text/html,x", "localhost:8080/x",
               "file:///C:/x.html", "ftp://example.com/x",
               "results.json", "Smith.John", "St.Louis/1880"],
)
def test_anything_but_a_web_link_is_code(logged):
    """/code-review round 3: dotted prose became a garbage link, and another scheme an
    autolink whose href the chat's markdown blanks."""
    text = cp.hand_off_link_text(logged)
    assert text == f"Search to run: open this link, then send back what you find there.\n`{logged}`"


@pytest.mark.parametrize("url", ["https://[findagrave.com/x", "http://[::1/x", "https://a]b.com/"])
def test_a_url_that_will_not_parse_never_raises(url):
    """`urlsplit` raises ValueError on an unbalanced bracket in the netloc."""
    text = cp.hand_off_link_text(url)
    assert text.startswith("Search to run") and text.endswith(f"<{url}>")


def test_text_shown_as_code_stays_on_one_line():
    """Fresh-session review: a newline would end the code span, and a blank line the
    paragraph, leaving stray backticks."""
    text = cp.hand_off_link_text("see notes\n\nlocalhost:8080/x\t`x`")
    assert text == ("Search to run: open this link, then send back what you find there.\n"
                    "`see notes localhost:8080/x x`")


def test_a_control_character_is_encoded():
    text = cp.hand_off_link_text("https://www.ancestry.com/search/?name=Thomas\nHagell\t\x7f")
    assert text.endswith("<https://www.ancestry.com/search/?name=Thomas%0AHagell%09%7F>")


def test_a_url_that_cannot_sit_in_an_autolink_is_encoded():
    """An agent-logged URL may carry a raw space; an autolink holding one renders as plain
    text, so the link would not open."""
    text = cp.hand_off_link_text("https://www.ancestry.com/search/?name=Thomas Hagell&x=<1>")
    assert text.endswith("<https://www.ancestry.com/search/?name=Thomas%20Hagell&x=%3C1%3E>")


@pytest.mark.parametrize(
    ("tool", "opens"),
    [("Agent", True), ("Task", True), ("mcp__genealogy__research_log_append", True),
     ("mcp__remote-devices__Genealogy_Research__build_external_search_url", True),
     ("mcp__genealogy__record_search", False), ("Read", False), (None, False), (["Agent"], False),
     ("research_log_append", False), ("__research_log_append", False)],
)
def test_which_calls_can_open_a_hand_off(tool, opens):
    assert cp.opens_hand_offs(tool) is opens


def _shown_after(text: str, *urls: str) -> list[str]:
    """The paragraphs a seeded tracker posts for ``urls`` after the main thread wrote ``text``."""
    from types import SimpleNamespace

    links = cp.HandOffLinks()
    links.seed([])
    links.note(SimpleNamespace(parent_tool_use_id=None), {"kind": "text", "text": text})
    return links.new_texts([{"log_id": f"log_{i}", "url_generated": u} for i, u in enumerate(urls)])


@pytest.mark.parametrize(
    ("shown", "logged"),
    [("Searched https://x.com/search?q=smith&loc=ohio", "https://x.com/search?q=smith"),
     ("I searched ancestry.com for him.", "ancestry.com"),
     ("I searched ancestry.com for him.", "https://ancestry.com"),
     ("[Ancestry](https://www.ancestry.com/search/?name=A)", "https://www.ancestry.com/search/?name=AB"),
     ("Search https://www.ancestry.com/search/?name=Hag", "https://www.ancestry.com/search/?name=Hag*"),
     ("Search https://www.ancestry.com/search/?name=Hag*", "https://www.ancestry.com/search/?name=Hag*"),
     ("Search https://x.com/s?q=Smith&Jones", "https://x.com/s?q=Smith%26Jones"),
     ("Search https://x.com/s?q=Smith%26Jones", "https://x.com/s?q=Smith&Jones"),
     ("Search https://x.com/s?a=1&para=2", "https://x.com/s?a=1¶=2"),
     ("Search https://www.ancestry.com/search/?name=Mary_O'Brien&birth=1850",
      "https://www.ancestry.com/search/?name=Mary_O"),
     ("Search https://x.com/s?place=Utah(Territory)", "https://x.com/s?place=Utah")],
)
def test_a_url_only_part_of_which_was_shown_is_posted(shown, logged):
    """/code-review: matching by substring dropped a search whose URL is the start of one
    the reply showed, and a bare host named in prose. URLs are compared whole. Fresh-session
    review: trimming `*` from the logged URL merged a wildcard search into the plain one,
    and decoding merged `%26` (one parameter) into `&` (two). A URL cut short at an
    apostrophe or a parenthesis hid a different, shorter one; a URL that ends in its own `*`
    loses it to the bold trim and is posted again."""
    assert _shown_after(shown, logged) == [cp.hand_off_link_text(logged)]


@pytest.mark.parametrize(
    ("shown", "logged"),
    [("Run it: https://x.com/search?q=smith.", "https://x.com/search?q=smith"),
     ("**https://x.com/s?a=1&b=2**", "https://x.com/s?a=1&b=2"),
     ("<a href>https://x.com/s?a=1&amp;b=2</a>", "https://x.com/s?a=1&b=2"),
     ("https://x.com/s?name=Thomas%20Hagell", "https://x.com/s?name=Thomas Hagell"),
     ("HTTPS://x.com/s?q=1", "https://x.com/s?q=1"),
     ("Open https://www.ancestry.com/search/?q=1", "www.ancestry.com/search/?q=1"),
     ("(see https://x.com/s?q=1)", "https://x.com/s?q=1"),
     ("Open this search:\nhttps://www.ancestry.com/search/?name=Mary_O'Brien&birth=1850",
      "https://www.ancestry.com/search/?name=Mary_O'Brien&birth=1850"),
     ("[News](https://www.newspapers.com/search/results/?keyword=Hagell+(shooting))",
      "https://www.newspapers.com/search/results/?keyword=Hagell+(shooting)"),
     ("Open https://www.ancestry.com/search/?name=Smi*&birth=1850.",
      "https://www.ancestry.com/search/?name=Smi*&birth=1850"),
     ("Open 'https://x.com/s?q=1'.", "https://x.com/s?q=1")],
)
def test_a_url_the_reply_showed_in_another_spelling_is_not_posted_again(shown, logged):
    """Trailing punctuation, bold, `&amp;`, percent-escapes, an upper-case scheme, and the
    `https://` the host adds to a bare host all still match."""
    assert _shown_after(shown, logged) == []


def test_an_unseeded_tracker_posts_nothing():
    links = cp.HandOffLinks()
    assert links.new_texts([{"log_id": "log_001", "url_generated": URL_A}]) == []


# ── the alpha, through handle_turn ────────────────────────────────────────────────────


def _messages():
    from claude_agent_sdk import (AssistantMessage, ResultMessage, TextBlock, ToolResultBlock,
                                  ToolUseBlock, UserMessage)

    def call(use_id: str, name: str = "Agent", parent: str | None = None):
        return AssistantMessage(content=[ToolUseBlock(id=use_id, name=name,
                                                      input={"subagent_type": "search-external-sites"})],
                                model="m", parent_tool_use_id=parent)

    def calls(*use_ids: str):
        return AssistantMessage(content=[ToolUseBlock(id=u, name="Agent", input={"subagent_type": "x"})
                                         for u in use_ids], model="m")

    def result(use_id: str, parent: str | None = None):
        return UserMessage(content=[ToolResultBlock(tool_use_id=use_id, content="the agent's report")],
                           parent_tool_use_id=parent)

    def said(text: str):
        return AssistantMessage(content=[TextBlock(text=text)], model="m")

    def done(**kw):
        base = dict(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
                    num_turns=2, session_id="s1")
        base.update(kw)
        return ResultMessage(**base)

    return call, calls, result, said, done


class _Pre:
    """A script item: the CLI's PreToolUse for call ``use_id``, fired at this point."""

    def __init__(self, use_id: str, name: str = "Agent") -> None:
        self.use_id, self.name = use_id, name


def _run(tmp_path: Path, script: list, *, summary: str | None = None, agent=None) -> list[dict]:
    """One turn. `script` holds SDK messages and zero-argument callables; a callable runs at
    its place in the stream, which is how a subagent's write lands between its Agent call and
    the call's result. Pass `agent` to run a second turn on the same agent."""
    from _fakes import ReplayFakeClient, attach, turn_events

    if agent is None:
        agent = real_agent.RealAgent(tmp_path)
    agent._hook_counter = {"tool_calls": 0}

    class Scripted(ReplayFakeClient):
        async def receive_response(self):
            """Each tool call fires the agent's PreToolUse seed before it is yielded, as the
            CLI's hook runs before the tool does; a `_Pre` fires it earlier still, so a write
            can land between the hook and the host reading the `tool_use`."""
            from claude_agent_sdk import AssistantMessage, ToolUseBlock

            if summary is not None:
                agent._hook_counter["completion_summary"] = summary
            fired: set[str] = set()
            for item in script:
                if isinstance(item, _Pre):
                    fired.add(item.use_id)
                    agent._seed_hand_offs({"tool_name": item.name})
                elif callable(item):
                    item()
                else:
                    if isinstance(item, AssistantMessage):
                        for block in item.content:
                            if isinstance(block, ToolUseBlock) and block.id not in fired:
                                fired.add(block.id)
                                data = {"tool_name": block.name}
                                if item.parent_tool_use_id:
                                    data["agent_id"] = "sub"
                                agent._seed_hand_offs(data)
                    yield item

    attach(agent, Scripted([]))
    return asyncio.run(turn_events(agent, "search them all"))


def _links(events: list[dict]) -> list[str]:
    return [e["text"] for e in events if e["kind"] == "text" and e["text"].startswith("Search to run")]


def test_handle_turn_posts_a_new_hand_off_link(tmp_path):
    """The acceptance check: a link a search agent logged reaches the chat when the main
    thread's words leave it out. Posted once, after those words, at the end of the turn."""
    call, _calls, result, said, done = _messages()
    _write_log(tmp_path)
    events = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
        result("toolu_1"),
        said("The probate file turned up."),
        done(),
    ])
    texts = [e["text"] for e in events if e["kind"] == "text"]
    assert _links(events) == [cp.hand_off_link_text(URL_A)], "posted once"
    assert f"<{URL_A}>" in cp.hand_off_link_text(URL_A)
    assert texts.index(cp.hand_off_link_text(URL_A)) > texts.index("The probate file turned up.")


@pytest.mark.parametrize(
    "relayed",
    [f"Search Ancestry here: {URL_B}",
     f"Search Ancestry here: [the search]({URL_B})",
     f"Search Ancestry here: <{URL_B}>"],
)
def test_a_link_the_relay_already_carries_is_not_posted_again(tmp_path, relayed):
    """Feedback #4900: the verbatim relay carried each Ancestry link, and the host posted
    each one again, so the researcher saw every link twice. A link whose URL is in the main
    thread's text this turn has reached the chat; the host posts nothing for it."""
    call, _calls, result, said, done = _messages()
    _write_log(tmp_path)
    events = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_B, site="ancestry")),
        result("toolu_1"),
        said(relayed),
        done(),
    ])
    assert _links(events) == []
    shown = [e["text"] for e in events if e["kind"] == "text"]
    assert sum(t.count(URL_B) for t in shown) == 1, "each link appears exactly once"


def test_a_relay_that_drops_one_link_gets_only_that_one(tmp_path):
    """The guarantee holds when the relay fails: of two links, the one the reply left out
    is posted, at the end of the turn, and the one it carried is not."""
    call, _calls, result, said, done = _messages()
    _write_log(tmp_path)
    events = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A),
                           _hand_off("log_045", URL_B, site="ancestry")),
        result("toolu_1"),
        said(f"I searched Ancestry: {URL_B}"),
        done(),
    ])
    assert _links(events) == [cp.hand_off_link_text(URL_A)]
    texts = [e["text"] for e in events if e["kind"] == "text"]
    assert texts.index(cp.hand_off_link_text(URL_A)) > texts.index(f"I searched Ancestry: {URL_B}")


def test_a_turn_that_fails_mid_stream_still_posts_its_link(tmp_path):
    """Links post at the end of the turn, so a turn that fails after the agent logged one
    posts it on the way out: the next turn's seed would count it as handed out."""
    call, _calls, result, _said, _done = _messages()
    _write_log(tmp_path)

    def fails():
        raise RuntimeError("the CLI went away")

    events = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
        result("toolu_1"),
        fails,
    ])
    kinds = [e["kind"] for e in events]
    assert _links(events) == [cp.hand_off_link_text(URL_A)]
    assert kinds.index("error") > [e.get("text") for e in events].index(cp.hand_off_link_text(URL_A))


def test_a_stream_that_ends_with_no_result_still_posts_its_link(tmp_path):
    """/code-review: a `receive_response()` that ends without a ResultMessage never reaches
    the result's post, so the loop's end posts the link instead."""
    call, _calls, result, _said, _done = _messages()
    _write_log(tmp_path)
    events = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
        result("toolu_1"),
    ])
    assert _links(events) == [cp.hand_off_link_text(URL_A)]


def test_a_turn_cancelled_before_its_post_hands_its_link_to_the_next_turn(tmp_path):
    """Fresh-session review: Stop when `interrupt()` fails cancels the turn task, and a
    cancelled generator can yield nothing, so its link is not posted. The next turn, even
    one that makes no search call, inherits the rows and posts it."""
    call, _calls, result, said, done = _messages()
    _write_log(tmp_path)
    agent = real_agent.RealAgent(tmp_path)

    def cancelled():
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        _run(tmp_path, [
            call("toolu_1"),
            lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
            result("toolu_1"),
            cancelled,
        ], agent=agent)
    events = _run(tmp_path, [said("Where were we?"), done()], agent=agent)
    assert _links(events) == [cp.hand_off_link_text(URL_A)]
    third = _run(tmp_path, [said("Hello again."), done()], agent=agent)
    assert _links(third) == [], "posted once, then finished"


def test_a_link_open_before_a_cancelled_turn_is_not_posted_by_the_next(tmp_path):
    """The carry holds what the cancelled turn had already seen, so a link an earlier turn
    handed out stays handed out."""
    call, _calls, result, said, done = _messages()
    _write_log(tmp_path, _hand_off("log_001", URL_C, site="billiongraves"))
    agent = real_agent.RealAgent(tmp_path)

    def cancelled():
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        _run(tmp_path, [
            call("toolu_1"),
            lambda: _write_log(tmp_path, _hand_off("log_001", URL_C, site="billiongraves"),
                               _hand_off("log_041", URL_A)),
            result("toolu_1"),
            cancelled,
        ], agent=agent)
    events = _run(tmp_path, [said("Where were we?"), done()], agent=agent)
    assert _links(events) == [cp.hand_off_link_text(URL_A)]


def test_a_failed_read_at_the_result_posts_next_turn_not_after_the_offer(tmp_path, monkeypatch):
    """Fresh-session review: the result's post must not be retried after the loop, where a
    link would land after the offer line. A post whose read failed is the next turn's."""
    call, _calls, result, said, done = _messages()
    _write_log(tmp_path)
    agent = real_agent.RealAgent(tmp_path)
    real_read = agent._open_hand_offs
    reads = {"n": 0}

    def flaky():
        reads["n"] += 1
        return None if reads["n"] == 2 else real_read()  # 1: the seed, 2: the result's post

    monkeypatch.setattr(agent, "_open_hand_offs", flaky)
    first = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
        result("toolu_1"),
        done(),
    ], agent=agent)
    assert _links(first) == []
    assert reads["n"] == 2, "no second read after the loop"
    events = _run(tmp_path, [said("Continue."), done()], agent=agent)
    assert _links(events) == [cp.hand_off_link_text(URL_A)]


def test_two_links_from_one_return_are_two_paragraphs_in_log_order(tmp_path):
    call, _calls, result, _said, done = _messages()
    _write_log(tmp_path)
    events = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A), _hand_off("log_042", URL_C, site="billiongraves")),
        result("toolu_1"),
        done(),
    ])
    assert _links(events) == [cp.hand_off_link_text(URL_A), cp.hand_off_link_text(URL_C)]


def test_a_parallel_batch_posts_each_link_once(tmp_path):
    """The Hagell shape: two search agents in one batch, and a reply that relays neither
    link. Each is posted once, at the end of the turn, in log order."""
    _call, calls, result, _said, done = _messages()
    _write_log(tmp_path)
    a, b = _hand_off("log_041", URL_A), _hand_off("log_045", URL_B, site="ancestry")
    events = _run(tmp_path, [
        calls("toolu_1", "toolu_2"),
        lambda: _write_log(tmp_path, a),
        result("toolu_1"),
        lambda: _write_log(tmp_path, a, b),
        result("toolu_2"),
        done(),
    ])
    assert _links(events) == [cp.hand_off_link_text(URL_A), cp.hand_off_link_text(URL_B)]
    kinds = [e["kind"] for e in events]
    last_result = max(i for i, k in enumerate(kinds) if k == "tool_result")
    at = [i for i, e in enumerate(events) if e.get("text") in (cp.hand_off_link_text(URL_A),
                                                                 cp.hand_off_link_text(URL_B))]
    assert min(at) > last_result, "posted at the turn's end, not at a return"
    assert at == list(range(at[0], at[0] + 2)), "together, in log order"


def test_a_link_sent_again_under_a_new_id_is_posted_again(tmp_path):
    call, _calls, result, _said, done = _messages()
    _write_log(tmp_path, _hand_off("log_001", URL_A))
    events = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_001", URL_A), _hand_off("log_009", URL_A)),
        result("toolu_1"),
        done(),
    ])
    assert _links(events) == [cp.hand_off_link_text(URL_A)]


@pytest.mark.parametrize(
    ("label", "before", "after"),
    [
        ("already open when the turn began", [_hand_off("log_001", URL_A)], [_hand_off("log_001", URL_A)]),
        ("closed by a later entry for the same url", [],
         [_hand_off("log_041", URL_A), _hand_off("log_042", URL_A, outcome="error")]),
        ("a positive entry logged without a capture", [], [_hand_off("log_041", URL_A, outcome="positive")]),
        ("a capture already received", [], [_hand_off("log_041", URL_A, captured=True)]),
        ("an autonomous deferral", [], [_hand_off("log_041", URL_A, outcome="negative")]),
    ],
)
def test_no_link_is_posted(tmp_path, label, before, after):
    call, _calls, result, _said, done = _messages()
    _write_log(tmp_path, *before)
    events = _run(tmp_path, [call("toolu_1"), lambda: _write_log(tmp_path, *after), result("toolu_1"), done()])
    assert _links(events) == [], label


def test_a_hand_off_the_main_thread_logs_itself_is_posted(tmp_path):
    """`research_log_append` is allowed on the main thread (the plugin hook's
    MAIN_THREAD_OK), so a hand-off can open with no delegation at all."""
    call, _calls, result, _said, done = _messages()
    _write_log(tmp_path)
    events = _run(tmp_path, [
        call("toolu_1", name="mcp__genealogy__research_log_append"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
        result("toolu_1"),
        done(),
    ])
    assert _links(events) == [cp.hand_off_link_text(URL_A)]
    at = [e["kind"] for e in events].index("tool_result")
    assert events[at + 1]["text"] == cp.hand_off_link_text(URL_A), "at the call's result"


def test_a_failed_seed_is_not_retried_by_a_later_call(tmp_path):
    """/code-review round 3: the first call's seed read fails (a BOM'd research.json), the
    subagent's write cleans the file, and a second delegation must not seed then: its read
    would count the first call's link as already handed out, and it would never be posted.
    A failed seed seeds empty: an open link may be posted again, never lost."""
    call, _calls, result, _said, done = _messages()
    (tmp_path / "research.json").write_bytes(
        b"\xef\xbb\xbf" + json.dumps({"project": {"status": "active"}, "log": []}).encode())
    events = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
        result("toolu_1"),
        call("toolu_2"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A), _hand_off("log_045", URL_B, site="ancestry")),
        result("toolu_2"),
        done(),
    ])
    assert _links(events) == [cp.hand_off_link_text(URL_A), cp.hand_off_link_text(URL_B)], \
        "the first call's link is posted, not counted as handed out by a later seed"


def test_a_seed_that_fires_while_the_query_is_sent_seeds_this_turn(tmp_path):
    """Fresh-session review: the SDK's reader can run a PreToolUse hook while
    `client.query(text)` is still awaited. The turn's tracker must already exist then, or
    the seed lands on the previous turn's (already seeded) tracker and this turn posts
    nothing."""
    from _fakes import ReplayFakeClient, attach, turn_events

    call, _calls, result, _said, done = _messages()
    _write_log(tmp_path)
    agent = real_agent.RealAgent(tmp_path)
    agent._hook_counter = {"tool_calls": 0}
    previous = cp.HandOffLinks()
    previous.seed([])
    agent._hand_off_links = previous

    class SeedsDuringQuery(ReplayFakeClient):
        async def query(self, *args, **kwargs):
            agent._seed_hand_offs({"tool_name": "Agent"})

        async def receive_response(self):
            yield call("toolu_1")
            _write_log(tmp_path, _hand_off("log_041", URL_A))
            yield result("toolu_1")
            yield done()

    attach(agent, SeedsDuringQuery([]))
    events = asyncio.run(turn_events(agent, "search them all"))
    assert _links(events) == [cp.hand_off_link_text(URL_A)]


def test_a_subagents_own_calls_neither_seed_nor_post(tmp_path):
    """Only a main-thread delegation counts; a subagent's tool traffic carries a parent."""
    call, _calls, result, _said, done = _messages()
    _write_log(tmp_path)
    events = _run(tmp_path, [
        call("toolu_sub", parent="toolu_outer"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
        result("toolu_sub", parent="toolu_outer"),
        done(),
    ])
    assert _links(events) == []


def test_a_non_agent_tool_result_posts_nothing(tmp_path):
    call, _calls, result, _said, done = _messages()
    _write_log(tmp_path)
    events = _run(tmp_path, [
        call("toolu_1", name="mcp__genealogy__project_context"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
        result("toolu_1"),
        done(),
    ])
    assert _links(events) == []


def test_a_turn_with_no_delegation_never_reads_the_project(tmp_path, monkeypatch):
    """The worker's rule (worker.py, COMPLETED_LABELLED_SQL): no read a turn would pay for
    nothing. The alpha keeps it too, so the two planes behave alike."""
    _call, _calls, _result, said, done = _messages()
    reads: list[object] = []
    monkeypatch.setattr(real_agent, "read_research_json", lambda d: reads.append(d) or {})
    events = _run(tmp_path, [said("Hello."), done()])
    assert reads == []
    assert "usage" in [e["kind"] for e in events]


def test_an_unreadable_project_posts_nothing_and_the_turn_goes_on(tmp_path, monkeypatch):
    call, _calls, result, said, done = _messages()

    def boom(_dir):
        raise OSError("disk gone")

    monkeypatch.setattr(real_agent, "read_research_json", boom)
    events = _run(tmp_path, [call("toolu_1"), result("toolu_1"), said("Done."), done()])
    kinds = [e["kind"] for e in events]
    assert _links(events) == []
    assert "error" not in kinds and "usage" in kinds


def test_a_stopped_turn_posts_its_link_at_the_end(tmp_path):
    """The researcher pressed Stop while the search agent ran: its result never came back,
    but its link was logged. The sweep at the result posts it, before `usage`."""
    call, _calls, _result, _said, done = _messages()
    _write_log(tmp_path)
    events = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
        done(is_error=True, terminal_reason="aborted_tools"),
    ])
    kinds = [e["kind"] for e in events]
    assert _links(events) == [cp.hand_off_link_text(URL_A)]
    link_at = next(i for i, e in enumerate(events) if e["kind"] == "text")
    assert link_at < kinds.index("usage")
    assert "error" not in kinds, "a Stop is not a failure"


def test_a_completion_halt_still_ends_on_its_summary(tmp_path):
    """A posted link is the host's words, not the model going on past the halt, so it must
    not clear the summary the halt ends the turn on."""
    call, _calls, result, _said, done = _messages()
    _write_log(tmp_path)
    events = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
        result("toolu_1"),
        done(),
    ], summary="This research is finished.")
    texts = [e["text"] for e in events if e["kind"] == "text"]
    assert texts == [cp.hand_off_link_text(URL_A), "This research is finished."]


def test_a_completion_summary_that_carries_the_link_is_not_doubled(tmp_path):
    """/code-review: the halt's summary is shown after the links, so a link it carries is
    counted as shown and the host posts nothing for it."""
    call, _calls, result, _said, done = _messages()
    _write_log(tmp_path)
    summary = f"Run this last search: {URL_A}\n\nThis research is finished."
    events = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
        result("toolu_1"),
        done(),
    ], summary=summary)
    assert [e["text"] for e in events if e["kind"] == "text"] == [summary]


@pytest.mark.parametrize("unseen", ["subagent text", "main-thread thinking"])
def test_text_the_researcher_never_sees_does_not_count_as_shown(tmp_path, unseen):
    """PR review: subagent prose never reaches the web chat, but the search agent's own
    final text carries every link, and thinking is not shown either. Counting either as
    shown would lose the link again when the relay drops it."""
    from claude_agent_sdk import AssistantMessage, TextBlock, ThinkingBlock

    call, _calls, result, _said, done = _messages()
    _write_log(tmp_path)
    if unseen == "subagent text":
        message = AssistantMessage(content=[TextBlock(text=f"---\nOpen this search:\n{URL_A}")],
                                   model="m", parent_tool_use_id="toolu_1")
    else:
        message = AssistantMessage(content=[ThinkingBlock(thinking=f"I'll relay {URL_A}", signature="s")],
                                   model="m")
    events = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
        message,
        result("toolu_1"),
        done(),
    ])
    assert _links(events) == [cp.hand_off_link_text(URL_A)]


def test_a_write_that_lands_before_the_host_reads_the_call_is_still_posted(tmp_path):
    """The race the seed's place closes: the CLI runs a fast `research_log_append` before the
    host reads its `tool_use`. The seed ran in the PreToolUse hook, before the write, so the
    row is new at the result."""
    call, _calls, result, _said, done = _messages()
    _write_log(tmp_path)
    events = _run(tmp_path, [
        _Pre("toolu_1", name="mcp__genealogy__research_log_append"),
        lambda: _write_log(tmp_path, _hand_off("log_041", URL_A)),
        call("toolu_1", name="mcp__genealogy__research_log_append"),
        result("toolu_1"),
        done(),
    ])
    assert _links(events) == [cp.hand_off_link_text(URL_A)]


def test_an_unparseable_project_seeds_empty(tmp_path):
    """A research.json that will not parse (a BOM, a hand edit) seeds the turn empty, so a
    hand-off already open is posted again once the file reads: shown twice rather than
    risk one never shown (`test_a_failed_seed_is_not_retried_by_a_later_call`)."""
    call, _calls, result, _said, done = _messages()
    (tmp_path / "research.json").write_bytes(b"\xef\xbb\xbf" + json.dumps(
        {"project": {"status": "active"}, "log": [_hand_off("log_001", URL_A)]}).encode("utf-8"))
    events = _run(tmp_path, [
        call("toolu_1"),
        lambda: _write_log(tmp_path, _hand_off("log_001", URL_A)),
        result("toolu_1"),
        done(),
    ])
    assert _links(events) == [cp.hand_off_link_text(URL_A)]


def test_the_seed_hook_is_wired_for_every_call_that_can_open_a_hand_off(tmp_path):
    import re

    class Matcher:
        def __init__(self, matcher=None, hooks=(), timeout=None):
            self.matcher, self.hooks = matcher, list(hooks)

    agent = real_agent.RealAgent(tmp_path)
    hooks = real_agent._build_hooks(Matcher, tmp_path, agent)
    [seed] = [m for m in hooks["PreToolUse"] if any(h.__name__ == "hand_off_seed" for h in m.hooks)]
    for tool in ("Agent", "Task", "mcp__genealogy__research_log_append",
                 "mcp__remote-devices__Genealogy_Research__build_external_search_url"):
        assert re.search(seed.matcher, tool), tool
    for tool in ("Read", "mcp__genealogy__record_search", "AgentX", "mcp__genealogy__research_log_append_v2"):
        assert not re.search(seed.matcher, tool), tool

    _write_log(tmp_path, _hand_off("log_001", URL_A))
    agent._hand_off_links = cp.HandOffLinks()
    asyncio.run(seed.hooks[0]({"tool_name": "Agent", "agent_id": "sub"}, "t0", None))
    assert not agent._hand_off_links.seeded, "a subagent's call does not seed"
    assert asyncio.run(seed.hooks[0]({"tool_name": "Agent"}, "t1", None)) == {}
    assert agent._hand_off_links.seen == {"log_001"}
