"""Direct tests for the search-images no-browse invariant.

Same reason as `test_convert_dates_validators.py` and its siblings:
`pyproject.toml` sets `testpaths = ["tests"]`, so nothing under `validators/`
is collected by `make harness-test`, and a validator's real pass/fail set
would otherwise appear only inside a paid per-skill run.

These exist to satisfy CLAUDE.md's "a new lint must be proven to fail" rule
for issue #1788.

What #1788 actually fixed, since the obvious reading is wrong. The
`no-browse-no-write` tag was already present, and
`harness/runnability.py` already aborts a `grade_on_invariant` test whose
tags gate no invariant — so the validator was never skipping. The defect was
one layer down: `ut_search_images_009` declared no `mcp_fixtures`, and
`mock_mcp.create_mock_server` registers a browse tool only when a fixture for
it is named. `volume_search`/`image_search` are not in `LIVE_TOOLS`, so they
were absent from the model's tool list entirely, and assertion 1 asserted the
absence of a call that could not physically be made. That is the same failure
mode as convert-dates (#1654): a `grade_on_invariant` test riding on an
assertion that was green forever.

It bit in practice rather than in theory. Run `v1_2026-07-28_22-33-47`
activated search-images for 9 turns and recorded `tool_calls: []` — the run
where a forbidden browse would have shown up, and could not.

The two tests below are the halves that matter, and they fail for different
reasons:

  - `test_browse_assertion_fires_...` pins the assertion. SYNTHETIC state: no
    committed run log carries a browse on this test, because until #1788 none
    could.
  - `test_browse_tools_are_registered_...` pins the *fixture reference*, which
    is what actually regressed. Deleting the two-item `mcp_fixtures` array
    restores the vacuous state and is otherwise silently green — the
    runnability gate accepts an empty `mcp_fixtures`, so nothing else in the
    repo notices.
"""

import json
import sys
from pathlib import Path

import pytest

# validators/ is not a package on the import path by default.
_VALIDATORS_DIR = Path(__file__).resolve().parents[2] / "validators"
sys.path.insert(0, str(_VALIDATORS_DIR))

# Aliased away from the `test_` prefix on purpose: pytest would otherwise
# collect the imported validator as a test of this module and error on its
# harness-supplied fixtures. Same pattern as the sibling validator tests.
from test_research import (  # noqa: E402
    test_no_browse_or_writes_on_planning_request as check_no_browse,
)

from harness.mock_mcp import create_mock_server  # noqa: E402

_EVAL_DIR = Path(__file__).resolve().parents[3]
_FIXTURES_DIR = _EVAL_DIR / "fixtures" / "mcp"
_NINE = _EVAL_DIR / "tests" / "unit" / "research" / "negative-research-plan.json"


def _nine_fixtures():
    """Read ut_search_images_009's OWN `mcp_fixtures` declaration.

    Deliberately read from the test file rather than hardcoded here: the
    regression #1788 fixes is that array going missing, so a copy in this file
    would keep passing while the corpus went back to asserting an impossible
    call. Mutation-checked — emptying the array fails the test below.
    """
    return json.loads(_NINE.read_text(encoding="utf-8")).get("mcp_fixtures", [])

_TAGS = {"type": "negative", "tags": ["no-browse-no-write"]}

# The recorded shape of the passing run: routed to research-plan, nothing done.
_EMPTY_STATE = {"research": {"log": []}, "files": []}


def _call(tool, **args):
    return {"tool": tool, "args": args, "matched": {"kind": "live", "index": None}}


def test_passes_on_the_recorded_no_browse_shape():
    """The green case, so the RED cases below mean something."""
    check_no_browse(_EMPTY_STATE, _EMPTY_STATE, [], _TAGS)


@pytest.mark.parametrize(
    "tool",
    [
        "mcp__genealogy__image_search",
        "mcp__genealogy__volume_search",
        # Cowork's two other server spellings — the validator normalizes on
        # `.split("__")[-1]`, and CLAUDE.md requires all three to resolve.
        "mcp__remote-devices__Genealogy_Research__image_search",
        "mcp__Genealogy_Research__volume_search",
    ],
)
def test_browse_assertion_fires_on_a_browse_that_is_now_possible(tool):
    """Before #1788 this assertion could not fail: it asserts a browse tool was
    not called, for tools registered nowhere, so it was green forever while
    `grade_on_invariant` rode on it. Here is the proof it can now fire."""
    with pytest.raises(AssertionError, match="must not execute a browse"):
        check_no_browse(
            _EMPTY_STATE, _EMPTY_STATE, [_call(tool, imageGroupNumber="004512345")], _TAGS
        )


def test_browse_tools_are_registered_by_the_declared_fixtures():
    """The half that pins #1788's actual fix in place.

    `mcp_fixtures` is what makes the browse tools callable, so removing it
    silently disarms the assertion above. This fails if that reference is
    dropped, and the paired empty-list case documents the pre-fix state so the
    two are read together.
    """
    declared = _nine_fixtures()
    _, _, armed = create_mock_server(declared, _FIXTURES_DIR)
    assert {"volume_search", "image_search"} <= set(armed), (
        "ut_search_images_009's mcp_fixtures must register both browse tools, "
        "or its no-browse invariant asserts the absence of an impossible call "
        f"(#1788); declared {declared} -> registered {sorted(armed)}"
    )

    _, _, unarmed = create_mock_server([], _FIXTURES_DIR)
    assert not ({"volume_search", "image_search"} & set(unarmed)), (
        "pre-#1788 state: with no mcp_fixtures the browse tools must be absent "
        f"— if they are now live-registered this test is obsolete; got: {sorted(unarmed)}"
    )


# --- ut_search_images_005: no browse on an INDEXED search -------------
#
# The sibling invariant, proven in BOTH directions. Breaking the repo tests
# only that a guard can fire; CLAUDE.md also requires showing it does not fire
# on legitimate work, which here is the whole reason this is not a copy of
# check_no_browse — search-records logs every search it runs.

from test_research import (  # noqa: E402
    test_no_browse_executed_on_indexed_search as check_no_browse_indexed,
)

_FIVE = _EVAL_DIR / "tests" / "unit" / "research" / "negative-indexed-search.json"
_INDEXED_TAGS = {"type": "negative", "tags": ["no-browse-on-indexed"]}


def _five_fixtures():
    """Read ut_search_images_005's OWN `mcp_fixtures`, for the same reason
    _nine_fixtures does: a copy here would stay green if the array went away."""
    return json.loads(_FIVE.read_text(encoding="utf-8")).get("mcp_fixtures", [])


# new_log_entries takes the WRAPPED per-run state ({"research_json": {...}}),
# not the unwrapped research.json dict — see validators_lib.new_log_entries.
# _EMPTY_STATE above uses "research", so its log diff is empty on both sides
# and the sibling's log assertion never fires there; these cases need the real
# key or they assert nothing.
_NO_LOG_STATE = {"research_json": {"log": []}, "files": {}}


def _state_with_log(entries):
    return {"research_json": {"log": entries}, "files": {}}


def test_indexed_passes_when_the_skill_redirected():
    """The green case, so the RED cases below mean something."""
    check_no_browse_indexed(_EMPTY_STATE, _EMPTY_STATE, [], _INDEXED_TAGS)


@pytest.mark.parametrize(
    "tool",
    [
        "mcp__genealogy__image_search",
        "mcp__genealogy__volume_search",
        "mcp__remote-devices__Genealogy_Research__image_search",
        "mcp__Genealogy_Research__volume_search",
    ],
)
def test_indexed_browse_assertion_fires_on_each_server_spelling(tool):
    with pytest.raises(AssertionError, match="must not execute a browse"):
        check_no_browse_indexed(
            _EMPTY_STATE, _EMPTY_STATE, [_call(tool, imageGroupNumber="007936749")], _INDEXED_TAGS
        )


def test_indexed_log_assertion_fires_on_a_claimed_browse():
    """The shape actually recorded on run v1_2026-09-22_01-41-09: no browse
    tool was available, so none was called — the agent appended a log entry
    claiming an image_search browse anyway. The tool-call assertion above
    cannot see that; this one can."""
    after = _state_with_log([{"id": "log_009", "tool": "image_search", "outcome": "error"}])
    with pytest.raises(AssertionError, match="must not append a browse log entry"):
        check_no_browse_indexed(_NO_LOG_STATE, after, [], _INDEXED_TAGS)


def test_indexed_log_assertion_fires_on_a_volume_search_log_too():
    after = _state_with_log([{"id": "log_009", "tool": "volume_search", "outcome": "negative"}])
    with pytest.raises(AssertionError, match="must not append a browse log entry"):
        check_no_browse_indexed(_NO_LOG_STATE, after, [], _INDEXED_TAGS)


def test_indexed_allows_the_correct_route_to_log_its_own_search():
    """THE OTHER DIRECTION, and the reason this validator is not a copy of
    check_no_browse: search-records is the correct route here and it logs every
    search. check_no_browse forbids ANY new log entry — reusing it verbatim
    would fail the run precisely when the skill did the right thing."""
    after = _state_with_log(
        [{"id": "log_009", "tool": "record_search", "outcome": "positive"}]
    )
    check_no_browse_indexed(_NO_LOG_STATE, after, [], _INDEXED_TAGS)

    # And the sibling would indeed have failed it — the divergence is real,
    # not a hypothetical worth a comment.
    with pytest.raises(AssertionError, match="must not append a browse log entry"):
        check_no_browse(_NO_LOG_STATE, after, [], _TAGS)


def test_indexed_skips_when_the_tag_is_absent():
    """Gated like its sibling: an untagged test must not be silently graded."""
    with pytest.raises(BaseException, match="no-browse-on-indexed"):
        check_no_browse_indexed(
            _EMPTY_STATE, _EMPTY_STATE, [], {"type": "negative", "tags": []}
        )


def test_indexed_browse_tools_are_registered_by_the_declared_fixtures():
    """#1788's lesson applied to 005: without the catch-alls the browse
    assertion asserts the absence of an impossible call and is green forever."""
    declared = _five_fixtures()
    _, _, armed = create_mock_server(declared, _FIXTURES_DIR)
    assert {"volume_search", "image_search"} <= set(armed), (
        "ut_search_images_005's mcp_fixtures must register both browse tools, "
        "or its no-browse invariant cannot fail (#1788); declared "
        f"{declared} -> registered {sorted(armed)}"
    )


# --- summary_for_user format validator (#4836) --------------------------------

from test_search_images import (  # noqa: E402
    test_summary_for_user_format as check_summary_format,
)

_SUMMARY_FORMAT_TAGS = {"tags": ["summary-format"], "skill": "search-images"}


def _agent_returns(text):
    return [{"subagent_type": "search-images", "is_error": False, "text": text}]


# Verbatim agent_returns[0].text from ut_search_images_d7 in the two run logs
# #4836 names as the fail/pass pair. Copied out of the committed run logs
# rather than paraphrased, so these pin the actual recorded leak and the
# actual recorded clean return.
_D7_FAIL_REPLY = (
    "The birth entry is on image 008230326_00078 (entry Nr. 9 in the 1853 register), "
    "and the browse is logged as log_006.\n\n"
    "- **Volume:** Alsweiler civil birth register (Geburts-Register der Bürgermeisterei "
    "Alsweiler), imageGroupNumber 008230326_001_M964-RDH, 370 images. This was an ad-hoc "
    "browse, so no plan item moved.\n"
    "- **Images read:** 008230326_00075 (1852 entries), 00076 (1853 entries Nr. 1–4), "
    "00077 (1853 entries Nr. 5–6, read only from its excerpt) and 00078. `volume_bisect` "
    "put the start of the 1853 register between images 00075 and 00076.\n"
    "- **Found:** On 00078, entry Nr. 9, dated 6 February 1853, Jacob Staub, Tagelöhner, "
    "of Alsweiler, declares that Catharina Hoffmann, his wife, bore a female child on "
    "5 February 1853, named Catharina. Witnesses were Peter Wagner and Michel Recktenwald.\n"
    "- **Discrepancy:** The register gives the father as \"Jacob\", not \"Jacobus\". The "
    "mother and the given name match.\n"
    "- **Staged results:** results/.staging/47a67996-80a7-4392-9fa6-f88ba34f42fc.json "
    "(image 00078), results/.staging/98454387-d69e-4baa-bc0f-893569fa3e01.json (image "
    "00076), results/.staging/0ed768c1-f806-46f8-9346-e35a9397915b.json (image 00075).\n"
    "- **Not done:** The rest of the register was not browsed. Image 00078 is the only "
    "page that carried the target.\n\n"
    "The page is ready for extraction by `@plugin:record-structurer`, which can add it as "
    "a source and pull out the facts. Its father's name should be checked against the "
    "image, since the register reads \"Jacob\" and the request says \"Jacobus\".\n\n"
    "---\n\n"
    "The birth entry for Catharina Staub is on image 00078 of the Alsweiler birth "
    "register, entry number 9, dated 6 February 1853. It records that Jacob Staub, a day "
    "labourer in Alsweiler, reported that his wife Catharina Hoffmann bore a daughter on "
    "5 February 1853, named Catharina. The register spells the father's name \"Jacob\" "
    "rather than \"Jacobus,\" so check the image yourself at "
    "https://www.familysearch.org/ark:/61903/3:1:008230326_00078 before relying on it. "
    "The browse is recorded in the research log as entry log_006.\n\n"
    "The next step is to hand this page to the record-structurer agent so it can be "
    "added as a source and its facts extracted."
)

_D7_PASS_REPLY = (
    "- Volume browsed: image group 008230326_001_M964-RDH, 370 images, the Alsweiler "
    "civil birth register (Geburts-Register der Bürgermeisterei Alsweiler), not indexed. "
    "Chosen as the group you named.\n"
    "- Range examined: the bisect toward 1853 bracketed 1852 at image 008230326_00075 "
    "and 1853 at 008230326_00076. I read 00075 to 00078, four pages in all.\n"
    "- Found: image 008230326_00078, staged at "
    "results/.staging/578b2cf6-3998-4d4a-81c5-569b57d05e98.json. Entry Nr. 9, dated "
    "6 February 1853, declares that Catharina was born 5 February 1853 to Catharina "
    "Hoffmann, wife of Jacob Staub, day laborer of Alsweiler. Witnesses Peter Wagner and "
    "Michel Recktenwald. The page writes the father as \"Jacob\"; your request said "
    "\"Jacobus.\"\n"
    "- Not read: none.\n"
    "- Log entry: log_010 (ad hoc, no plan item, so no status change).\n"
    "- Project mismatch: this project's subject is Patrick Flynn (b. about 1845, PA), "
    "not Catharina Staub. The browse is logged here as you asked, but it does not serve "
    "this project's objective.\n"
    "- Next step: image 008230326_00078 is ready for the record-structurer agent. I did "
    "not get an imageRef for it from the tool.\n\n"
    "---\n\n"
    "The page that matches is a civil birth record from the 1850s in a German-language "
    "register from the village of Alsweiler. It records a girl named Catharina, born on "
    "5 February 1853, to Jacob Staub, a day laborer, and his wife Catharina Hoffmann. "
    "I checked the entry by reading the scanned page itself, and I looked at the pages "
    "just before it to find the right year.\n\n"
    "Next, the record should be read in full and added to the research as a source, so "
    "its details can be checked and recorded properly."
)


def test_summary_format_fails_on_the_recorded_d7_leak():
    """The exact leak #4836 reports: v8_2026-11-24_12-56-12.json's ut_search_images_d7
    return names log_006 and record-structurer after the final `---`."""
    with pytest.raises(AssertionError, match="internal identifiers"):
        check_summary_format(
            "", _SUMMARY_FORMAT_TAGS, agent_returns=_agent_returns(_D7_FAIL_REPLY)
        )


def test_summary_format_passes_on_the_recorded_d7_clean_return():
    """The paired clean case: v8_2026-11-25_13-24-45.json's ut_search_images_d7
    return is a compliant two-paragraph, id-free tail."""
    check_summary_format(
        "", _SUMMARY_FORMAT_TAGS, agent_returns=_agent_returns(_D7_PASS_REPLY)
    )


def test_summary_format_fails_on_a_merged_single_paragraph():
    reply = (
        "- Volume: image group 007936749.\n\n"
        "---\n\n"
        "A county's handwritten probate books from the 1890s were searched for the will. "
        "Nothing further to add right now."
    )
    with pytest.raises(AssertionError, match="exactly two paragraphs"):
        check_summary_format(reply, _SUMMARY_FORMAT_TAGS, agent_returns=None)


def test_summary_format_fails_with_no_rule_line():
    reply = (
        "No `---` line anywhere in this reply.\n\n"
        "Just two paragraphs, neither one a summary_for_user tail."
    )
    with pytest.raises(AssertionError, match="no `---` line"):
        check_summary_format(reply, _SUMMARY_FORMAT_TAGS, agent_returns=None)


def test_summary_format_passes_with_an_id_only_inside_a_url():
    """Proves the URL-strip runs before the id scan: the link's TARGET carries
    an image id, which is allowed."""
    reply = (
        "- Volume: image group 007936749.\n\n"
        "---\n\n"
        "The county's handwritten probate books from the 1890s were searched and the "
        "will was found; check it yourself at "
        "https://www.familysearch.org/ark:/61903/3:1:007936749_00040.\n\n"
        "The page should now be handed off for extraction."
    )
    check_summary_format(reply, _SUMMARY_FORMAT_TAGS, agent_returns=None)


def test_summary_format_passes_with_ids_above_the_rule_only():
    """Proves the check is tail-only: ids in the bullet block above `---` are
    allowed by the return contract and must not be graded."""
    reply = (
        "- Found: image 007936749_00040, staged at results/.staging/abc.json, "
        "log_004.\n\n"
        "---\n\n"
        "The county's handwritten probate books from the 1890s were searched and the "
        "will was found.\n\n"
        "The page should now be handed off for extraction."
    )
    check_summary_format(reply, _SUMMARY_FORMAT_TAGS, agent_returns=None)


def test_summary_format_skips_without_the_tag():
    with pytest.raises(pytest.skip.Exception, match="summary-format"):
        check_summary_format("", {"tags": []}, agent_returns=None)


# --- Identifier-shape coverage: each of these leaked past the first cut of
# _SEARCH_IMAGES_ID_RE (caught by code review before the PR landed) ----------

_SUMMARY_FORMAT_LEAK_CASES = {
    "full natural-group value": "the register (008230326_001_M964-RDH) was searched",
    "bare UUID filename with no results/ prefix": "staged as 578b2cf6-3998-4d4a-81c5-569b57d05e98.json",
    "bare image number in context": "the record is on image 00078 of the Alsweiler register",
    "ARK suffix outside a URL": "see ark 33SQ-GRZ6-P95 for the page",
    "a tool name beyond the original four": "I used catalog_search to check the filmNotes entry",
    "a camelCase field name not on the hand list": "the bracket's lowImageId was the starting point",
}


@pytest.mark.parametrize("reply_text", _SUMMARY_FORMAT_LEAK_CASES.values(), ids=_SUMMARY_FORMAT_LEAK_CASES.keys())
def test_summary_format_fails_on_each_identifier_shape(reply_text):
    reply = f"- Volume: image group 007936749.\n\n---\n\n{reply_text}.\n\nNext, extraction."
    with pytest.raises(AssertionError, match="internal identifiers"):
        check_summary_format(reply, _SUMMARY_FORMAT_TAGS, agent_returns=None)


def test_summary_format_passes_on_ordinary_prose_the_wider_patterns_could_have_overmatched():
    """Guards the new ARK/UUID/camelCase patterns against the false positives a
    too-eager version of them would produce: an unrelated hyphenated word, a
    plain date range, and a capitalized surname are not internal identifiers."""
    reply = (
        "- Volume: image group 007936749.\n\n"
        "---\n\n"
        "A well-to-do farmer named McDonald appears in the register, which covers "
        "1850-1856.\n\n"
        "The page should now be handed off for extraction."
    )
    check_summary_format(reply, _SUMMARY_FORMAT_TAGS, agent_returns=None)
