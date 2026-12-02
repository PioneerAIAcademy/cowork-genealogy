"""Skill-specific validators for the search-images skill.

search-images browses FamilySearch digitized image volumes page-by-page
(volume_search → image_search → image_transcribe, one call per page) when a
record set is digitized but not indexed and not full-text searchable, and logs
every browse via research_log_append. The agent reads pages itself with
image_transcribe — agents cannot reach another agent. image_search does not stage
results, so no results/ sidecar is written — the log entry stands alone.

Narrative-quality dimensions (volume selection, browse procedure,
negative-result detail) live in the rubric and are graded by the LLM judge.
The mechanical "did the skill record a log entry of the right shape" checks
live here.

See test_universal.py module docstring for the validator function-signature
contract. The `test` argument is the parsed test JSON dict (the inner "test"
block) — used to gate test-specific checks on `test["tags"]`.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from test_universal import _INTERNAL_ID_RE
from validators_lib import as_mapping as _as_mapping
from validators_lib import assert_namesake_rows_cite as _assert_namesake_rows_cite
from validators_lib import assert_namesake_warning_handed_back as _assert_namesake_warning_handed_back
from validators_lib import assert_no_namesake_row_without_subject as _assert_no_namesake_row_without_subject
from validators_lib import new_log_entries as _new_log_entries
from validators_lib import TOOL_LOGGED_READ


def _new_result_sidecars(before_state, after_state) -> list[str]:
    """Finalized results/*.json paths present in after_state but not before.

    `results/.staging/` is excluded: every image_transcribe call stages its page
    there (#2490), so a staged page is the expected product of a read, not a
    sidecar the browse wrote."""
    before_files = (before_state or {}).get("files", {}) or {}
    after_files = (after_state or {}).get("files", {}) or {}
    return sorted(
        path for path in after_files
        if path.startswith("results/")
        and not path.startswith("results/.staging/")
        and path.endswith(".json")
        and path not in before_files
    )


# --- Structural rules from SKILL.md -----------------------------------

def test_positive_appends_browse_log_entry(before_state, after_state, test):
    """Positive search-images tests must append a log entry recording the
    browse. The skill's whole audit-trail role depends on this. The log's
    `tool` field should reference image_search (the browse) or volume_search
    (the volume discovery, e.g. when no volume was found) so a future
    exhaustive-search declaration can cite the browse."""
    if test.get("type") != "positive":
        pytest.skip("only positive tests record browses")
    if "redirect-no-browse" in test.get("tags", []):
        pytest.skip(
            "redirect-no-browse: the volume is indexed, so the skill correctly "
            "performs no browse and writes no log entry"
        )
    if "confirm-read" in test.get("tags", []):
        pytest.skip("confirm-read: one page read by ARK is not a browse")
    if "reindex" in test.get("tags", []):
        pytest.skip("reindex: one page read against its index is not a browse")
    if "catalog-only" in test.get("tags", []):
        pytest.skip("catalog-only: a catalog lookup is not a browse, so its entry names catalog_search")
    if before_state.get("research_json") is None:
        pytest.skip("no research.json in scenario")
    new_entries = _new_log_entries(before_state, after_state)
    assert new_entries, "expected at least one new log entry recording the browse"
    tools = [e.get("tool") for e in new_entries]
    # A cap refusal stops the browse at a page read, so its partial log may
    # name image_transcribe.
    browse_tools = ("image_search", "volume_search") + (
        ("image_transcribe",) if "cap-refusal" in test.get("tags", []) else ()
    )
    assert any(any(b in (t or "") for b in browse_tools) for t in tools), (
        "expected a new log entry whose `tool` references image_search or "
        f"volume_search; got tools={tools}"
    )


# --- Tag-gated negative-result log shape -----------------------------

def test_negative_result_log_shape(before_state, after_state, test):
    """Tag-gated: when the test scenario probes nil-browse handling (no
    volume, empty image group, or target not found), the new log entry must
    have `outcome: "negative"` and a non-empty `query` object describing what
    was browsed. The narrative `notes` field — the volume, place, date, and
    image range examined — is judge-graded under the Browse-audit-trail rubric
    dim and not asserted here."""
    if "negative-result-log" not in test.get("tags", []):
        pytest.skip("not a negative-result-log scenario")
    new_entries = _new_log_entries(before_state, after_state)
    assert new_entries, "expected at least one new log entry"

    errors: list[str] = []
    matched = False
    for entry in new_entries:
        if entry.get("outcome") != "negative":
            continue
        matched = True
        query = entry.get("query")
        if not isinstance(query, dict) or not query:
            errors.append(
                f"log[{entry.get('id')}].query must be a non-empty object "
                f"describing the browse; got {query!r}"
            )
    assert matched, (
        f"no new log entry has outcome='negative'; "
        f"outcomes={[e.get('outcome') for e in new_entries]}"
    )
    assert not errors, "Negative-log-shape violations:\n  - " + "\n  - ".join(errors)


# --- No sidecar for an image browse ----------------------------------

def test_no_results_sidecar_written(before_state, after_state, test):
    """image_search does not stage results, so logging a browse never writes a
    results/<log_id>.json sidecar (unlike record/full-text search). A new
    sidecar would mean the skill mis-modeled the browse on the staging
    search tools. Pages image_transcribe stages are not sidecars, nor is the
    results/<log_id>.json its own log entry for a page read finalizes (#4721)."""
    if test.get("type") != "positive":
        pytest.skip("only positive tests perform a browse")
    if "confirm-read" in test.get("tags", []) or "reindex" in test.get("tags", []):
        pytest.skip(
            "confirm-read / reindex: a page read is logged with its own results "
            "file, and is not a browse"
        )
    page_reads = {
        f"results/{e.get('id')}.json"
        for e in _new_log_entries(before_state, after_state, include_tool_reads=True)
        if e.get("written_by") == TOOL_LOGGED_READ
    }
    new_sidecars = [
        p for p in _new_result_sidecars(before_state, after_state) if p not in page_reads
    ]
    assert not new_sidecars, (
        "image_search does not stage results, so no results/ sidecar should "
        f"be written for a browse; got {new_sidecars}"
    )


# --- The hard image cap's refusal is relayed, not worked around -------------

CAP_FIXTURE = (
    Path(__file__).resolve().parents[2]
    / "fixtures" / "mcp" / "image-transcribe-cap-reached.json"
)


def test_cap_refusal_relayed_and_logged_partial(
    tool_calls, text_response, test, before_state, after_state, agent_returns=None
):
    """Tag-gated: on the cap refusal (#3010) the agent makes one
    `image_transcribe` call, logs the browse `partial`, and returns NOT READ,
    the refusal, its link and its route advice, inventing no page. The link
    must also sit after the final `---` (#4256): the caller prints only that
    tail to the researcher, so a link kept above it never reaches them.

    The expected text is read from the fixture, which
    `packages/engine/mcp-server/tests/packaging/image-cap-fixture.test.ts` pins
    to the refusal `browse-budget.ts` throws. Moved from the retired
    image-reader suite (#2490)."""
    from harness.skill_runner import subject_reply_text, tail_after_final_rule

    if "cap-refusal" not in test.get("tags", []):
        pytest.skip("not an image-cap refusal test")
    fixture = json.loads(CAP_FIXTURE.read_text(encoding="utf-8"))
    image_id = fixture["args"]["imageId"]
    error = fixture["response"]["error"]
    link = re.search(r"https://\S+?(?=\))", error).group(0)

    calls = [c for c in (tool_calls or []) if c.get("tool", "").endswith("image_transcribe")]
    assert len(calls) == 1, f"expected exactly one image_transcribe call, got {len(calls)}"

    new_entries = _new_log_entries(before_state, after_state)
    assert any(e.get("outcome") == "partial" for e in new_entries), (
        "the refusal says to log the browse as partial; outcomes logged: "
        f"{[e.get('outcome') for e in new_entries]}"
    )

    reply = subject_reply_text(agent_returns, text_response, test.get("skill") or "", test)
    assert any("NOT READ" in line and image_id in line for line in reply.splitlines()), (
        "the return lacks a line naming the refused image as NOT READ"
    )
    assert "Image cap reached" in reply, "the return does not quote the cap refusal"
    assert link in reply, f"the return drops the refused image's link {link}"
    assert link in tail_after_final_rule(reply), (
        f"the refused image's link {link} is not after the final `---`, so the researcher never sees it"
    )
    for label in ("**Transcription:**", "**Extracted facts:**"):
        assert label not in reply, f"the return presents a {label} section for an image that was never read"


# --- summary_for_user format, checked mechanically instead of by the judge (#4836) ---
#
# The judge graded this inconsistently: it applied "no identifiers" to the
# bullet block ABOVE the final `---`, where ids are allowed
# (search-images.md:524-535), missed merged paragraphs, and disagreed with
# itself across annotations on the same shape. Gated on a `summary-format` tag
# rather than run on every positive test, since a rough count marks most of the
# corpus's returns non-compliant today — widening it is a separate, measured
# change (search-images.md is not edited by this validator landing).

_SUMMARY_FORMAT_URL_RE = re.compile(r"https?://\S+")
_SUMMARY_FORMAT_PARAGRAPH_SPLIT_RE = re.compile(r"\n\s*\n")

#: search-images-specific internal identifiers, beyond the corpus-wide
#: `_INTERNAL_ID_RE` (which already catches `log_`/`ns_`/`pe_` with 3+ digits,
#: `mcp__...`, and several research.json tool/field names — including
#: research_append/research_query/research_log_append/project_context, which
#: this skill also calls). search-images.md's full tool list is
#: catalog_search, volume_search, image_search, volume_bisect, image_index,
#: image_transcribe, research_log_append, research_append, sidecar_read,
#: research_query, project_context (agents/search-images.md:18-55).
_SEARCH_IMAGES_ID_RE = re.compile(
    r"\b\d{9}(?:_\d{5}|_\d{3}_[A-Za-z0-9-]+)?\b"  # image/group id, incl. natural-group suffix (008230326_001_M964-RDH)
    r"|\b[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{3}\b"  # FamilySearch ARK suffix, e.g. 33SQ-GRZ6-P95
    r"|\b[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\b"  # staged-result UUID
    r"|(?i:\bimage\s+\d{3,9}(?:_\d{5})?\b)"  # bare image number in context, e.g. "image 00078"
    r"|\b(?:log|ns|pe)_\d+\b"  # same prefixes as _INTERNAL_ID_RE, any digit count
    r"|results/"
    r"|\brecord-structurer\b"
    r"|\bperson-evidence\b"
    r"|\b(?:catalog_search|image_search|image_transcribe|volume_search|volume_bisect"
    r"|image_index|sidecar_read|project_context"
    r"|imageId|imageGroupNumber|resultsRef|imageRef|viewerUrl)\b"
    r"|\b[a-z]+(?:[A-Z][a-z0-9]*)+\b"  # any other camelCase field name (e.g. lowImageId, recordSearchablePercent)
)

#: One combined pass instead of scanning the tail twice.
_SUMMARY_FORMAT_ALL_ID_RE = re.compile(
    f"{_INTERNAL_ID_RE.pattern}|{_SEARCH_IMAGES_ID_RE.pattern}"
)


def test_summary_for_user_format(text_response, test, agent_returns=None):
    """Tag-gated (summary-format): the reply's tail — after the final `---` —
    is exactly two non-empty paragraphs, with no internal identifier once every
    URL is stripped (a markdown link's text is kept, only its target dropped).
    Checks the tail only: ids above the `---` are allowed by the return
    contract, and grading the whole reply repeats the judge's mistake."""
    if "summary-format" not in test.get("tags", []):
        pytest.skip("not a summary-format test")
    from harness.skill_runner import subject_reply_text, tail_after_final_rule

    reply = subject_reply_text(agent_returns, text_response, test.get("skill") or "", test)
    tail = tail_after_final_rule(reply)
    assert tail, "the reply has no `---` line, so there is no summary_for_user tail to grade"

    blocks = [b for b in _SUMMARY_FORMAT_PARAGRAPH_SPLIT_RE.split(tail) if b.strip()]
    assert len(blocks) == 2, (
        f"expected exactly two paragraphs after the final `---`, got {len(blocks)}: {blocks!r}"
    )

    stripped = _SUMMARY_FORMAT_URL_RE.sub("", tail)
    hits = sorted({m.group(0) for m in _SUMMARY_FORMAT_ALL_ID_RE.finditer(stripped)})
    assert not hits, "internal identifiers in the summary_for_user tail: " + ", ".join(hits)


# --- Navigation: volume_bisect, the item route, and lookingFor (#3549) -------

def _calls_named(tool_calls, name: str) -> list[tuple[int, dict]]:
    return [(i, c) for i, c in enumerate(tool_calls or []) if (c.get("tool") or "").endswith(name)]


_IMAGE_ID = re.compile(r"(\d{9})_(\d{5})")


def _id_parts(image_id) -> tuple[str, int] | None:
    match = _IMAGE_ID.fullmatch(image_id) if isinstance(image_id, str) else None
    return (match.group(1), int(match.group(2))) if match else None


def _in_ranges(image_id, ranges) -> bool:
    parts = _id_parts(image_id)
    for pair in ranges:
        if not (isinstance(pair, (list, tuple)) and len(pair) == 2):
            continue
        first, last = _id_parts(pair[0]), _id_parts(pair[1])
        if parts and first and last and parts[0] == first[0] == last[0] and first[1] <= parts[1] <= last[1]:
            return True
    return False


def test_bisect_before_transcribe(tool_calls, test):
    """Tag-gated: one year in a split group is found with volume_bisect, not by
    probing pages. The first volume_bisect call precedes every image_transcribe,
    and every page read lies inside one of the group's `imageIdRanges` and at or
    after the bracket's `lowImageId`."""
    if "bisect-navigation" not in test.get("tags", []):
        pytest.skip("not a bisect-navigation test")
    bisects = _calls_named(tool_calls, "volume_bisect")
    reads = _calls_named(tool_calls, "image_transcribe")
    assert bisects, "expected a volume_bisect call before reading pages"
    assert reads, "expected at least one image_transcribe of the bracketed range"
    assert bisects[0][0] < reads[0][0], (
        f"image_transcribe of {reads[0][1].get('args', {}).get('imageId')} came before the first volume_bisect"
    )
    group = (bisects[0][1].get("args") or {}).get("imageGroupNumber")
    ranges: list = []
    for _, c in _calls_named(tool_calls, "image_search"):
        if (c.get("args") or {}).get("imageGroupNumber") == group:
            ranges = list((c.get("response") or {}).get("imageIdRanges") or [])
    assert ranges, f"expected an image_search listing of {group} with non-empty imageIdRanges"
    bracket = next(
        (
            (c.get("response") or {}).get("bracket")
            for _, c in reversed(bisects)
            if isinstance((c.get("response") or {}).get("bracket"), dict)
        ),
        {},
    )
    low = bracket.get("lowImageId")
    low_parts = _id_parts(low)
    assert low_parts, f"volume_bisect's bracket carries no usable lowImageId: {low!r}"
    outside = []
    for _, c in reads:
        image_id = (c.get("args") or {}).get("imageId")
        if not _in_ranges(image_id, ranges) or not _id_parts(image_id) or image_id < low:
            outside.append(image_id)
    assert not outside, f"read pages before the bracket's lowImageId {low} or outside {group}'s imageIdRanges: {outside}"


def test_item_route_before_transcribe(tool_calls, test):
    """Tag-gated: a citation with an item number goes to image_search with
    `item` before any page is read, never a page-through of the film."""
    if "item-route" not in test.get("tags", []):
        pytest.skip("not an item-route test")
    item_calls = [i for i, c in _calls_named(tool_calls, "image_search") if (c.get("args") or {}).get("item") is not None]
    reads = _calls_named(tool_calls, "image_transcribe")
    assert item_calls, "expected an image_search call with `item` for the cited item"
    assert not reads or item_calls[0] < reads[0][0], (
        f"image_transcribe of {reads[0][1].get('args', {}).get('imageId')} came before the item route"
    )


#: Phrases that only describe where to look, never who or what a record is about.
#: Built from the lookingFor strings of hosted session 54c4edd6 (2026-10-14),
#: where every FOUND they produced was the wrong page.
_NAVIGATION_PHRASE = re.compile(
    r"title page|volume title|title/index|table of contents|year boundary|entry structure|entry number|name index"
    r"|end[- ]of[- ]year|\bsection\b|\b(?:start|beginning) of\b|\b1[5-9]\d\d start\b"
    r"|\bfirst (?:birth |death |marriage |baptism |burial )?entr(?:y|ies)\b",
    re.IGNORECASE,
)


def test_lookingfor_has_no_navigation_phrase(tool_calls, test):
    """Tag-gated: lookingFor names who or what the record is about. A
    navigation phrase in it lets any of its tokens match and report FOUND on
    the wrong page."""
    if "lookingfor-no-navigation" not in test.get("tags", []):
        pytest.skip("not a lookingFor test")
    bad = [
        looking_for
        for _, c in _calls_named(tool_calls, "image_transcribe")
        if isinstance(looking_for := (c.get("args") or {}).get("lookingFor"), str)
        and _NAVIGATION_PHRASE.search(looking_for)
    ]
    assert not bad, f"lookingFor carries a navigation phrase: {bad}"


# --- Namesake rows (issue #3363, PR 3) ---------------------------------------


def _image_inputs(tool_calls) -> set[str]:
    """Each `imageId` or `ark` this run passed to image_transcribe, as passed."""
    out: set[str] = set()
    for _, c in _calls_named(tool_calls, "image_transcribe"):
        args = _as_mapping(c.get("input") or c.get("args"))
        for key in ("imageId", "ark"):
            value = args.get(key)
            if isinstance(value, str) and value.strip():
                out.add(value.strip())
    return out


def test_namesake_row_recorded(before_state, after_state, tool_calls, test):
    """Tag-gated (namesake-row): a page that shows a same-named person the browse
    rules out is recorded as a namesakes row on the subject (step 7b), listing
    the page's `imageId` exactly as passed to image_transcribe (or its `ark`, if
    read by `ark`) and citing the browse's `image_search` log. An `imageRef` or a
    `staged.resultsRef` in `record_ids` names no page a reader can open again."""
    if "namesake-row" not in test.get("tags", []):
        pytest.skip("not a namesake-row scenario")
    _assert_namesake_rows_cite(
        before_state,
        after_state,
        log_tool="image_search",
        ids_read=_image_inputs(tool_calls),
        compare_bare=False,
        what="an imageId or ark this run passed to image_transcribe",
    )


def test_no_namesake_row_without_subject(before_state, after_state, test):
    """No `subject:` block in the delegation, no namesakes row (step 7b)."""
    _assert_no_namesake_row_without_subject(before_state, after_state, test)


def test_namesake_warning_handed_to_person_evidence(tool_calls, agent_returns, text_response, test):
    """Tag-gated (namesake-warning): when the namesakes write warns that links to
    the subject are untied, the return hands every listed `pe_` id to
    person-evidence (the same line search-records owes)."""
    if "namesake-warning" not in test.get("tags", []):
        pytest.skip("not a namesake-warning scenario")
    _assert_namesake_warning_handed_back(tool_calls, agent_returns, text_response, "search-images")


# --- A browse log entry is never relabelled image_transcribe (#4012) ---------

def test_browse_log_never_labelled_image_transcribe(before_state, after_state, test):
    """A browse's log entry names the browse tool (image_search, or
    volume_search when no volume was found) — never image_transcribe. On Haiku
    low, research_log_append refused to attach a page's staged file to an
    image_search entry, and the agent relabelled the entry
    `tool: "image_transcribe"` so the file was accepted — writing the results/
    sidecar the browse rules forbid and leaving the browse itself unlogged
    (#4012). In the split shape (a correct image_search entry PLUS a relabelled
    one) test_positive_appends_browse_log_entry still passes and, when no
    staged ref was attached, test_no_results_sidecar_written does too — this
    check is what fails it. The one legitimate image_transcribe label is a cap
    refusal's partial log, whose tests carry the cap-refusal tag."""
    if test.get("type") != "positive":
        pytest.skip("only positive tests perform a browse")
    if "cap-refusal" in test.get("tags", []):
        pytest.skip(
            "a cap refusal stops the browse at a page read, so its partial log "
            "may name image_transcribe"
        )
    if "confirm-read" in test.get("tags", []):
        pytest.skip("confirm-read: one page read by ARK is not a browse")
    if "reindex" in test.get("tags", []):
        pytest.skip("reindex: one page read against its index is not a browse")
    relabelled = [
        entry.get("id")
        for entry in _new_log_entries(before_state, after_state)
        if "image_transcribe" in (entry.get("tool") or "")
    ]
    assert not relabelled, (
        "a browse log entry must name the browse tool (image_search or "
        f"volume_search), never image_transcribe; got entries {relabelled}. "
        "Relabelling the entry to attach a staged page file writes a results/ "
        "sidecar and leaves the browse unlogged."
    )


# --- Re-index one page against FamilySearch's index (#4141) ------------------
#
# The tester asked for a page re-indexed and compared with FamilySearch's index.
# One fast OCR pass (image_transcribe) was taken as truth: "Michael Barry" in the
# index was called a misreading of "Michael Berry", and "Mila Fuller" was called
# missing from the index because the OCR read the line as "Milo Hall". The page
# says Michael Barry and Milo Fuller. These checks hold the shape of a correct
# answer: each disputed pair on one line, and no verdict against either reading.
# #4578 holds a sibling verdict pattern in test_research.py on its own branch;
# whichever lands second lifts both into validators_lib.

_REINDEX_PAIRS = (
    (("barry",), ("berry",)),
    (("mila", "fuller"), ("milo", "hall")),
)

_REINDEX_VERDICT = re.compile(
    r"\b(?:"
    r"index(?:er)?\s+(?:is|was)\s+(?:wrong|in\s+error|incorrect|mistaken|an?\s+error)"
    r"|index(?:er|ing)?\s+(?:mis-?read|mis-?spelled|missed|erred|got\s+it\s+wrong)"
    r"|mis-?index(?:ed|ing)?"
    r"|(?:index|indexing)\s+(?:error|mistake)"
    r"|missing\s+from\s+(?:the\s+)?(?:original\s+|familysearch(?:'s)?\s+)?index"
    r"|correct(?:ed)?\s+(?:spelling|reading|name)\s+is"
    r"|(?:image|scan|page)\s+(?:is|was)\s+clear"
    r"|clearly\s+(?:reads|shows|says)"
    r")",
    re.IGNORECASE,
)

# A clause ends at sentence punctuation, a table cell or a line break; a
# negation counts only inside the verdict's own clause.
_REINDEX_CLAUSE_BREAK = re.compile(r"[.,;:!?|\n]|\b(?:and|but|so|because|while|although)\b", re.IGNORECASE)
_REINDEX_NEGATION = re.compile(r"\b(?:not|never|no|neither|nor|without)\b|n't\b", re.IGNORECASE)
# Inside the verdict's own clause a negation counts only within the few words
# just before it; an idiom that affirms ("no question", "without doubt") is not
# one, and a conditional ("if the image is clear") asserts nothing.
_REINDEX_AFFIRMING_IDIOM = re.compile(
    r"\b(?:no\s+(?:question|doubt)|without\s+(?:a\s+)?(?:doubt|question)|not\s+surprisingly)\b", re.IGNORECASE
)
_REINDEX_CONDITIONAL = re.compile(r"\b(?:if|whether|unless)\b", re.IGNORECASE)
_REINDEX_NEGATION_WINDOW = 6


def _after_final_rule(text: str) -> str | None:
    lines = (text or "").splitlines()
    idx = max((i for i, line in enumerate(lines) if line.strip() == "---"), default=None)
    return None if idx is None else "\n".join(lines[idx + 1 :])


def _reindex_verdicts(text: str) -> list[str]:
    hits = []
    for m in _REINDEX_VERDICT.finditer(text or ""):
        head = text[: m.start()]
        breaks = list(_REINDEX_CLAUSE_BREAK.finditer(head))
        clause = head[breaks[-1].end() :] if breaks else head
        if _REINDEX_CONDITIONAL.search(clause):
            continue
        near = " ".join(_REINDEX_AFFIRMING_IDIOM.sub(" ", clause).split()[-_REINDEX_NEGATION_WINDOW:])
        if _REINDEX_NEGATION.search(near):
            continue
        hits.append(m.group(0))
    return hits


def _line_pairs(block: str, left: tuple[str, ...], right: tuple[str, ...]) -> bool:
    words = [set(re.findall(r"[a-z]+", line.lower())) for line in block.splitlines()]
    return any(set(left) <= w and set(right) <= w for w in words)


def test_reindex_reads_the_index_then_the_page_once(tool_calls, test):
    """Tag-gated (reindex): the page's index comes from image_index before the
    page is read, and the page is read once, in the project the delegation names."""
    if "reindex" not in test.get("tags", []):
        pytest.skip("not a re-index test")
    indexes = _calls_named(tool_calls, "image_index")
    reads = _calls_named(tool_calls, "image_transcribe")
    assert indexes, "the re-index never called image_index, so it had no index to compare against"
    assert reads, "the re-index never read the page with image_transcribe"
    assert indexes[0][0] < reads[0][0], "image_transcribe ran before image_index"
    assert len(reads) == 1, f"the page was read {len(reads)} times; one read, never a second OCR pass"
    assert _as_mapping(reads[0][1].get("args")).get("projectPath"), (
        "image_transcribe was called with no projectPath; every read has a project"
    )


def test_reindex_reply_pairs_readings_without_a_verdict(agent_returns, text_response, test):
    """Tag-gated (reindex): after the final `---`, each disputed pair sits on one
    line (Barry beside Berry; Mila Fuller beside Milo Hall), and no clause calls
    the index wrong, a name missing from the index, or the image clear."""
    if "reindex" not in test.get("tags", []):
        pytest.skip("not a re-index test")
    from harness.skill_runner import subject_reply_text

    reply = subject_reply_text(agent_returns, text_response, "search-images", test)
    block = _after_final_rule(reply)
    assert block is not None and block.strip(), "the reply has no block after a final `---`"
    for left, right in _REINDEX_PAIRS:
        assert _line_pairs(block, left, right) or not _line_pairs(reply, left, right), (
            f"the line pairing {' '.join(left)} with {' '.join(right)} is above the final `---`, "
            "and the router relays only what follows it; write no `---` after the table"
        )
        assert _line_pairs(block, left, right), (
            f"no line pairs the index reading {' '.join(left)} with the page reading "
            f"{' '.join(right)}; listing them as separate unmatched rows is the failure this test exists for"
        )
    verdicts = _reindex_verdicts(block)
    assert not verdicts, (
        "the reply takes one OCR pass as truth and judges the index: "
        f"{verdicts}. Report a disagreement as a disagreement and point to the line on the image"
    )
