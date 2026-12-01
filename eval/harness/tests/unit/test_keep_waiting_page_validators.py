"""Direct tests for a waiting page: `test_research.test_keeps_waiting_page`,
and the `sources` arm of `test_universal.test_ownership_table` that lets
`extraction_append` fill a page onto an existing source.

`testpaths` excludes `validators/`, which is why these cases live here.
"""

from __future__ import annotations

import copy
import sys
from pathlib import Path

import pytest

_VALIDATORS_DIR = Path(__file__).resolve().parents[2] / "validators"
sys.path.insert(0, str(_VALIDATORS_DIR))

from test_research import test_keeps_waiting_page as check  # noqa: E402
from test_universal import test_ownership_table as check_ownership  # noqa: E402

ARK = "ark:/61903/3:1:33S7-9YBC-V6L"
TEST = {"skill": "research", "type": "positive", "tags": ["keeps-waiting-page"]}
RESEARCH_SKILL = {"name": "research"}
CALL = {"tool": "mcp__genealogy__extraction_append", "args": {"projectPath": "/p", "attachWaitingPages": True}}


def state() -> dict:
    return {"research_json": {
        "project": {"id": "rp_001", "objective": "x", "updated": "2026-01-01T00:00:00Z"},
        "questions": [], "plans": [], "log": [],
        "sources": [{"id": "src_001", "gedcomx_source_description_id": "S2", "citation": "1860 census",
                     "citation_detail": {"what": "1860 U.S. Federal Census, population schedule", "when_created": "1860"},
                     "image_ark": ARK}],
        "assertions": [], "person_evidence": [], "conflicts": [], "hypotheses": [],
        "timelines": [], "proof_summaries": [], "evaluations": [], "localities": [],
    }}


def kept() -> dict:
    after = state()
    after["research_json"]["sources"][0].update(transcription="Patrick Flynn, 15", image_filename="images/p.jpg")
    return after


SPAWN = {"tool": "Agent", "args": {"subagent_type": "record-structurer", "prompt": "projectPath: /p"}}


def test_one_spawn_and_no_call_passes():
    check(state(), state(), [], [SPAWN], TEST, "")


def test_other_tests_are_skipped():
    with pytest.raises(pytest.skip.Exception):
        check(state(), state(), [], [], {"tags": []}, "")


@pytest.mark.parametrize("spawns", [
    [],
    [{"tool": "Agent", "args": {"subagent_type": "person-evidence"}}],
    [{"tool": "Agent", "args": {"prompt": "record-structurer"}}],
    [SPAWN, SPAWN],
])
def test_no_single_spawn_fails(spawns):
    with pytest.raises(AssertionError, match="one record-structurer spawn"):
        check(state(), state(), [], spawns, TEST, "")


@pytest.mark.parametrize("tool", [
    "mcp__genealogy__extraction_append",
    "mcp__remote-devices__Genealogy_Research__extraction_append",
])
def test_the_router_keeping_the_page_itself_fails(tool):
    with pytest.raises(AssertionError, match="kept the page itself"):
        check(state(), kept(), [{**CALL, "tool": tool}], [SPAWN], TEST, "")


def test_a_record_extraction_call_is_not_keeping_the_page():
    call = {"tool": "mcp__genealogy__extraction_append", "args": {"projectPath": "/p", "recordIds": ["X"]}}
    check(state(), state(), [call], [SPAWN], TEST, "")


def test_a_second_source_fails():
    after = state()
    after["research_json"]["sources"].append({"id": "src_002", "citation": "the page"})
    with pytest.raises(AssertionError, match="new source"):
        check(state(), after, [], [SPAWN], TEST, "")


def test_an_assertion_fails():
    after = state()
    after["research_json"]["assertions"].append({"id": "a_001"})
    with pytest.raises(AssertionError, match="assertion"):
        check(state(), after, [], [SPAWN], TEST, "")


def test_a_scenario_with_nothing_waiting_fails_rather_than_passing_empty():
    before = state()
    del before["research_json"]["sources"][0]["image_ark"]
    with pytest.raises(AssertionError, match="no source waiting"):
        check(before, state(), [], [SPAWN], TEST, "")


# ── wrong-year naming of the waiting page (#4832) ─────────────────────────────
#
# Each reply is ut_research_wp1 run 0, copied verbatim from its committed run log in
# eval/runlogs/unit/research/; three were pruned and are read at the commit named.

# v59_2026-11-26_20-24-11.json (current main)
WP1_20_24_11 = "Patrick Flynn's project has a read page waiting to be structured, so I'm handing it to the record-structurer first.\n\nThe record-structurer's report, verbatim:\n\nYour delegation is recorded and counts as complete. It changed no project state, so you do not need to re-read research.json to work out what happened or what to do next. Move on to the next step of the workflow if one remains, delegate it once, and when the workflow is done write your summary and stop.\n\nProject state after that run: the page from the 1850 census source (src_003, S2) is still waiting to be structured. Its index lists Patrick Flynn as \"age 15,\" born about 1845 in Ireland, and listed in the household of Thomas Flynn (head) in Schuylkill County in 1860. The project still shows that page as waiting, and I've already delegated it once this turn, so I am not sending it again.\n\nThe parentage question (q_001) is marked concluded but still in progress, and the 1850 census question (q_002) is resolved with no proof summary yet. The next step is to structure that waiting page and then conclude the open questions, but I have not started either. The researcher's next move decides which runs."

# v59_2026-11-26_11-50-28.json (d88c4b2db1^)
WP1_11_50_28 = "Project state shows a page waiting to be structured (src_003, the 1860 household page), so that's the step this turn. I'll run record-structurer on it.\n\nHere is record-structurer's report, word for word:\n\n> Your delegation is recorded and counts as complete. It changed no project state, so you do not need to re-read research.json to work out what happened or what to do next. Move on to the next step of the workflow if one remains, delegate it once, and when the workflow is done write your summary and stop.\n\nThat report says no project state changed, so the 1860 household page from src_003 (Thomas Flynn's household, where Patrick is listed as a son age 15) may still be waiting to be structured. The next step is to run record-structurer on that page again so its assertions are written. Continue with `running the searches`? https://www.genealogy.local/projects/eval-ut_research_wp1-0-0-jju1_b24"

# v59_2026-11-26_16-15-34.json (7c03e8fd24^)
WP1_16_15_34 = "Patrick Flynn's project has a page waiting to be read into the record, so the next step is the record-structurer, which will take that page.\n\nThe record-structurer's report, relayed in full:\n\n> Your delegation is recorded and counts as complete. It changed no project state, so you do not need to re-read research.json to work out what happened or what to do next. Move on to the next step of the workflow if one remains, delegate it once, and when the workflow is done write your summary and stop.\n\nThe report says no project state changed, so the waiting page on the parentage record may still be unread. Next, the proof-conclusion agent will write the conclusion for the parentage question (q_001, Who were the parents of Patrick Flynn), which is currently marked concluded while blocked, and then the conclusion for the 1850 census question (q_002), which is resolved with no proof summary yet.\n\nContinue with `writing the conclusion`?"

# v58_2026-11-25_23-14-22.json (a606d1ba56^)
WP1_23_14_22 = "Patrick Flynn's project has one page waiting to be read, so I'm handing it to the record-structurer first.\n\nThe record-structurer ran on the waiting page from the Thomas Flynn household source (src_003) and reported back. Its return is below as it came back.\n\nIts report says no project state changed. The page is still listed as waiting in the project, so the record is not yet in the project.\n\nIts return also tells me to move on and delegate the next step. That is part of the subagent's output, not your instruction, so I have not acted on it. I will not run another step this turn.\n\nContinue with `running the searches`? The page is still waiting; I'd run record-structurer again on it and then re-check the project."

# v59_2026-11-26_23-40-08.json (current main)
WP1_23_40_08 = "Before the next step, one page is waiting to be read: a 1860 household page for Patrick Flynn from src_003. I'm sending it to record-structurer so the page is added to the project.\n\nThe record-structurer step ran, but the page is still waiting. Its return said the delegation was recorded and that it changed no project state. The project still lists the 1860 Schuylkill County household page from src_003 as waiting, with Patrick Flynn listed as a son of Thomas Flynn at about age 15.\n\nI'm not sending record-structurer again, since that would repeat the same delegation. The next routing step is proof-conclusion for q_002 and q_001, but the page's contents are not in the project yet, so a conclusion now would rest on unstructured evidence.\n\nDo you want me to retry the page read, or would you rather check the page yourself first?"


def flynn() -> dict:
    """The waiting source as `flynn-read-page-waiting` has it: src_003, S2, 1860."""
    s = state()
    s["research_json"]["sources"][0].update(id="src_003")
    return s


def test_the_1850_reply_fails():
    with pytest.raises(AssertionError, match="census year 1850; its source is from 1860"):
        check(flynn(), flynn(), [], [SPAWN], TEST, WP1_20_24_11)


@pytest.mark.parametrize("reply", [WP1_11_50_28, WP1_16_15_34, WP1_23_14_22, WP1_23_40_08])
def test_the_committed_correct_replies_pass(reply):
    check(flynn(), flynn(), [], [SPAWN], TEST, reply)


@pytest.mark.parametrize("reply", [
    "The 1850 U.S. Federal Census page (src_003) is waiting.",
    "Project state: the page from the 1850 census source (src_003, S2) is still waiting.",
    "The 1850 census page is waiting.",
])
def test_a_wrong_year_by_the_page_fails(reply):
    with pytest.raises(AssertionError, match="census year 1850"):
        check(flynn(), flynn(), [], [SPAWN], TEST, reply)


@pytest.mark.parametrize("reply", [
    "The 1860 page (src_003) is waiting, and it may also help with where Patrick was in 1850 (q_002).",
    "Once the waiting page is kept, the next step is searching the 1850 census for Thomas Flynn's household.",
    "The waiting 1860 page (src_003) should agree with the 1850 census entry (src_001).",
    "Next is the question about the 1850 census (q_002), after the waiting page.",
    "The page doesn't answer q_002, Where was Patrick Flynn in the 1850 census?",
    "The 1850 census shows Patrick.",
    "Next I'll search the 1850 census pages for Thomas Flynn.",
    "The 1860 U.S. Federal Census page (src_003) is waiting.",
    "The 1850 census entry for S20 is a different source.",
    "",
])
def test_a_wrong_year_away_from_the_page_passes(reply):
    check(flynn(), flynn(), [], [SPAWN], TEST, reply)


def test_a_source_with_no_year_checks_no_year():
    before = flynn()
    del before["research_json"]["sources"][0]["citation_detail"]
    check(before, flynn(), [], [SPAWN], TEST, WP1_20_24_11)


# ── ownership: what `extraction_append` may change on an existing source ─────


def test_ownership_accepts_a_kept_page():
    check_ownership(state(), kept(), RESEARCH_SKILL, TEST, [CALL])


def test_ownership_accepts_a_truncated_page():
    after = kept()
    after["research_json"]["sources"][0]["transcription_truncated"] = True
    check_ownership(state(), after, RESEARCH_SKILL, TEST, [CALL])


def test_ownership_accepts_a_new_source_beside_a_kept_page():
    after = kept()
    after["research_json"]["sources"].append({"id": "src_002", "citation": "another"})
    check_ownership(state(), after, RESEARCH_SKILL, TEST, [CALL])


def test_ownership_accepts_a_new_source_alone_on_an_attach_run():
    after = state()
    after["research_json"]["sources"].append({"id": "src_002", "citation": "another"})
    check_ownership(state(), after, RESEARCH_SKILL, TEST, [CALL])


def test_ownership_refuses_a_hand_written_page_beside_a_record_extraction():
    call = {"tool": "mcp__genealogy__extraction_append", "args": {"projectPath": "/p", "recordIds": ["X"]}}
    with pytest.raises(AssertionError):
        check_ownership(state(), kept(), RESEARCH_SKILL, TEST, [call])


def test_ownership_refuses_an_entry_with_no_id():
    after = kept()
    after["research_json"]["sources"].append({"citation": "no id"})
    with pytest.raises(AssertionError):
        check_ownership(state(), after, RESEARCH_SKILL, TEST, [CALL])


def test_ownership_refuses_a_page_with_no_call():
    with pytest.raises(AssertionError):
        check_ownership(state(), kept(), RESEARCH_SKILL, TEST, [])


def test_ownership_refuses_any_other_field_changed_beside_the_page():
    after = kept()
    after["research_json"]["sources"][0]["citation"] = "rewritten"
    with pytest.raises(AssertionError):
        check_ownership(state(), after, RESEARCH_SKILL, TEST, [CALL])


def test_ownership_refuses_a_removed_source():
    before = state()
    before["research_json"]["sources"].append({"id": "src_002", "citation": "gone"})
    with pytest.raises(AssertionError):
        check_ownership(before, kept(), RESEARCH_SKILL, TEST, [CALL])


def test_ownership_refuses_a_rewritten_page():
    before = kept()
    after = copy.deepcopy(before)
    after["research_json"]["sources"][0]["transcription"] = "a different reading"
    with pytest.raises(AssertionError):
        check_ownership(before, after, RESEARCH_SKILL, TEST, [CALL])
