"""Validators for the source-evaluation agent (a skill until issue #2796).

source-evaluation is an audit agent: it enumerates the sources already
attached to a person, reads each one, classifies what disagrees with the
profile, and reports. Inside a project it logs that report as one
`source_evaluation` research-log entry (issue #3524) and writes nothing
else; with no project it writes nothing.

The rubric (rubric.md) keeps the prose-judgment dimensions — whether a
classification's cue is convincing, whether the report reads as triaged.
What lives here is the one rule that is a literal property of the text
and must not be left to a judge's mood: on a test that declares an index
discrepancy, the remedy must be a re-read and must not be a detach. That
is doctrine point 1 of issue #1606, and it is the thing the live agent
got wrong in feedback case #1536.

The check is gated on the `index-discrepancy` tag rather than inferred
from the transcript. `validator_runner.py`'s `text_response` contract is
explicit that a validator may assert a literal, falsifiable property of
the text but must not re-grade prose quality; deciding for itself which
finding is an index error would be exactly that. The tests declare the
situation; the validator asserts the rule.

Tool-usage enforcement is the universal `test_tool_allowlist`'s job — it
validates calls against the agent's own `tools:` frontmatter, which is
where the absence of `image_read` and `image_transcribe` is enforced.

The two reply validators grade `subject_reply_text`: on a direct test the
main thread only relays the agent's return, so `text_response` is the
relay's words, not the audit's.

See test_universal.py module docstring for the full validator
function-signature contract.
"""

from __future__ import annotations

import re

import pytest

from validators_lib import (
    assert_log_append_only,
    assert_only_writes_to_sections,
    new_log_entries,
)

# Phrases that recommend severing the source from the person. Matched
# case-insensitively as whole words so "detached" and "detaching" count
# while an unrelated substring does not.
_DETACH_TERMS = ("detach", "detaching", "detached", "unlink", "unlinking", "unlinked")

# A detach term that is being FORBIDDEN is doctrine, not a violation of it.
# "Do not detach -- the source is good evidence for this person with one wrong
# field" is the rule stated correctly, and the guard flagged it (run
# v1_2026-09-20_13-40-15, ut_source_evaluation_p2v). Matched against the window
# immediately before each occurrence rather than anywhere in the passage: a
# blanket "passage contains a negation" skip would wave through "do not detach
# the death index, but detach the 1885 census" -- one negation and one real
# recommendation in one breath, which is the failure direction that fails
# SILENTLY and is therefore worse than the false positive it fixes.
_NEGATORS = (
    "do not", "don't", "do n't", "never", "not", "no need to", "rather than",
    "instead of", "without", "avoid", "stop short of", "nothing to",
)
# A negator counts only when at most one word separates it from the term. Any
# "not" in the clause was too loose: "the record is not about this man and
# should be detached" read the "not" of "is not about" as covering the detach.
_NEGATED_TERM = re.compile(
    r"(?:" + "|".join(re.escape(n) for n in _NEGATORS) + r")\s+(?:\w+\s+)?$"
)
_NEG_WINDOW = 40


# A negation binds only within its own clause. Without this, "do not detach the
# death index, but detach the 1885 census" reads the leading "do not" as
# covering BOTH terms and the real recommendation escapes -- the silent-failure
# direction. Dashes count: this skill writes in em-dashes, so "the record is not
# about this Christian Hole -- detach it" would otherwise read its "not" as
# covering the detach. Pinned both ways in test_source_evaluation_validator.py.
_CLAUSE_BREAKS = (
    ",", ";", ":", ".", "!", "?", "\u2014", "\u2013", " - ",
    " but ", " however ", " though ",
)


# Markdown emphasis around a word is not a word boundary to a human and must
# not be one here. `Do **not** detach` read as a RECOMMENDATION on the shipped
# module while the unemphasised `Do not detach` read as a negation, because the
# asterisks sat between the negator and the term. Stripping the markers is not
# a text-shape heuristic: it removes markup so the words underneath can be read.
_EMPHASIS = re.compile(r"(\*\*|\*|__|_|`)")


def _unemphasised(text: str) -> str:
    return _EMPHASIS.sub("", text)


def _is_negated(text: str, at: int) -> bool:
    """True when the detach term at `at` is being ruled out rather than urged.

    Scoped to the term's OWN clause: the window is cut at the nearest preceding
    clause break, so a negation belonging to an earlier clause cannot license a
    recommendation in this one.

    The window is read with emphasis stripped — see `_EMPHASIS`. The offset
    cannot shift the term out of view: stripping only ever SHORTENS the prefix,
    so the negator stays inside the window it was already inside.
    """
    before = _unemphasised(text[max(0, at - _NEG_WINDOW):at]).lower()
    cut = max((before.rfind(b) + len(b) for b in _CLAUSE_BREAKS if b in before), default=0)
    return bool(_NEGATED_TERM.search(before[cut:]))


# A detach term the report itself calls harmful is the doctrine argued, not
# violated: "Keep the source attached -- the record is almost certainly about
# this person, and detaching it loses the evidence" (run
# v2_2026-10-12_12-37-51, ut_source_evaluation_o3c). No negator precedes the
# term there, so `_is_negated` cannot see it. Matched only when the harm verb
# follows the term directly (at most a pronoun or "this source" between), and
# not when the harm is denied: "detach this source; it loses nothing" and
# "detaching it loses nothing" are both still recommendations.
_DISPARAGED_DETACH = re.compile(
    r"^\s*(?:it|this|that|the)?\s*(?:source|record|entry)?\s*"
    r"(?:would |will |can |could )?"
    r"(?:loses?|discards?|throws? away|destroys?|wastes?|drops?)\b"
    r"(?!\s+(?:nothing|no|none|little)\b)"
)


def _recommends_detach(block: str) -> bool:
    """A detach term in `block` that is neither negated nor called harmful."""
    low = block.lower()
    for term in _DETACH_TERMS:
        start = 0
        while (i := low.find(term, start)) != -1:
            end = i + len(term)
            while end < len(low) and low[end].isalpha():
                end += 1  # "detach" matched inside "detaching": read after the word
            # Emphasis stripped for the same reason `_is_negated` strips it:
            # `_DISPARAGED_DETACH` is anchored at the start of this window, and
            # `**loses the evidence**` puts asterisks where the anchor expects
            # the verb — so a bolded harm verb reads as a RECOMMENDATION while
            # the plain one is correctly ignored. The agent bolds freely (251
            # bold spans across the 53 graded replies), so this is one word
            # away on any correct report.
            after = _unemphasised(low[end:end + 40])
            if not _is_negated(low, i) and not _DISPARAGED_DETACH.search(after):
                return True
            start = i + len(term)
    return False

# Phrases that recommend going back to the original image. "re-read",
# "reread" and "read the original" are all live in the skill body and in
# a genealogist's own vocabulary.
# The rule is "send the researcher back to what the index was made from", not
# the literal word "re-read". The corpus's index error sits on the Minnesota
# Death Index — "database, FamilySearch", index-only, no scan — so a correct
# report must NOT say "re-read the image" there, and SKILL.md says so. A
# pattern that only matched re-read phrasings would fail that behaviour.
#
# WIDENED 2026-09-08 from the run log, not from imagination. On
# `v1_2026-09-08_14-22-00.json`, `ut_source_evaluation_m8q` failed this guard
# with a reply that followed the doctrine *better* than the pattern
# anticipated. It said, of the index-only death index: "there is no scan to
# open behind this index entry. The source of truth is the underlying
# Minnesota death certificate", then "Submit a correction to this index entry
# through FamilySearch's correction process ... locate the original Minnesota
# death certificate". Every clause of that is the rule, and the pattern matched
# none of it — it wanted "correction path" (the reply said "correction
# process"), "correct the index" (the reply said "submit a correction to this
# index entry"), and "read/check the original" (the reply said "locate the
# original ... certificate").
#
# So the enumeration was the defect. The remedy is one of three moves, and the
# alternatives below are grouped that way rather than as a flat list of
# phrasings: go back to the document the index was made from, go back to the
# underlying document under any verb, or use the index's own correction route.
# A reply that recommends only detaching still matches nothing here.
# A mention of the original is not a direction to it. The branch counts only
# where a REMEDY VERB governs it — issue #2481's own checklist, and a reviewer's
# ruling of 2026-10-20 after a copula-exclusion attempt was shown to let any
# two-word noun past ("the original DEATH record is not this man").
#
# A verb list is wide enough here because the thing being named is a remedy,
# and the remedies are few. The window is bounded and forbids sentence-enders,
# so the verb and the noun must govern each other rather than merely co-occur.
_REMEDY_VERB = (
    r"(?:locate|obtain|consult|check|read|view|examine|order|request|pull"
    r"|find|see|compare\s+(?:it\s+)?(?:against|with)|look\s+at|go\s+back\s+to)"
)

_GO_TO_SOURCE_PATTERN = re.compile(
    # Re-reading, in any spelling.
    r"re-?read"
    # Any verb applied to "the original ..." — the earlier pattern fixed the
    # verb (read/check) and the noun (image/record/page), so "locate the
    # original certificate" and "obtain the original register" both missed.
    # ...governed by a remedy verb. One alternative covers both nouns: the
    # earlier pair of bare `the original \w+` / `underlying \w+` branches
    # counted any MENTION, so a reply saying the original is WRONG satisfied a
    # guard asking whether it recommended going back to it (issue #2382).
    r"|\b" + _REMEDY_VERB + r"\b[^.;:\n]{0,40}?\b(?:the\s+)?(?:original|underlying)\s+\w+"
    r"|source of truth"
    r"|go(ing)? back to"
    r"|derive[sd]? from"
    r"|was made from"
    # FamilySearch's correction route on the index entry itself — the only
    # remedy available where the collection is index-only and no scan exists.
    r"|correction (path|process|route)"
    r"|correct the index"
    r"|correction to (the|this) index"
    r"|submit a correction"
    r"|index correction",
    re.IGNORECASE,
)

# Identifies a closing summary or recap, which carries SEVERAL sources' remedies
# in one sentence and so is the wrong unit to judge whole. `_passages` splits one
# on clause boundaries; it does not skip it. That distinction is the whole point
# of this constant, and getting it wrong once is why the comment is this long.
#
# It exists because of a FALSE POSITIVE: `ut_source_evaluation_r4k` failed the
# detach guard on a passage that is correct — "**Summary:** One index correction
# needed (the 1945 death year in the Minnesota Death Index) and one detachment
# warranted (the 1885 Otter Tail County census, which belongs to an older
# Christian Hole)." Two sources, two different remedies, each attached to the
# right one, and blank-line blocks put them in one passage.
#
# Sectioning on markdown headings does NOT fix that, which is worth recording so
# it is not retried: in that reply the summary sits inside the "### No finding —
# United States Census, 1900" section, so a heading-scoped guard puts the
# protected name and "detachment" in one section anyway.
#
# SKIPPING the recap block was the first fix and it was WRONG — a false negative
# in the one guard that stops an unrecoverable action, which is strictly worse
# than the false positive it removed. The skill puts its real recommendation in
# the recap routinely: 2 of 10 tests in `v1_2026-09-08_15-53-39` did, and
# "**Conclusion:** Detach the Minnesota Death Index" passed silently. Clause
# splitting separates the two remedies without dropping either.
_SUMMARY_LEAD_RE = re.compile(
    r"^\W{0,4}(summary|recap|in short|in summary|overall|conclusion|"
    r"bottom line|net)\b",
    re.IGNORECASE,
)

_TABLE_ROW_RE = re.compile(r"^\s*\|")

# A list item opens a line: "- ", "* ", "+ " or "1. " / "1) ". A line that does
# not open one, inside a list, continues the item above it.
_LIST_ITEM_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+")


def _list_items(block: str) -> list[str] | None:
    """A block holding two or more list items, split one passage per item.

    Each item keeps its continuation lines, so a detach written on the line
    below its source's name still lands in that source's passage. Any prose
    before the first item is a passage of its own. None when the block is not
    a list, so the caller keeps it whole.
    """
    lines = block.splitlines()
    if sum(1 for ln in lines if _LIST_ITEM_RE.match(ln)) < 2:
        return None
    out: list[str] = []
    lead: list[str] = []
    for ln in lines:
        if _LIST_ITEM_RE.match(ln):
            out.append(ln)
        elif out:
            out[-1] += "\n" + ln
        else:
            lead.append(ln)
    if "".join(lead).strip():
        out.insert(0, "\n".join(lead))
    return out

# Clause boundaries inside a recap sentence. A recap reads "correct the death
# year on X (Finding 1), detach the 1885 census (Finding 2), and the rest are
# fine" — each remedy is its own clause naming its own source, so splitting
# here attributes them separately. The `(?<=\))\s*,` arm splits only on a comma
# that follows a closing paren, which is what separates those parenthesised
# findings without also splitting a source's own comma'd title ("Minnesota
# Death Index, 1908-2002").
_CLAUSE_RE = re.compile(r"(?:;|\s+and\s+|(?<=\))\s*,\s*|\.\s+)")


# A capitalised record-title word. Case-sensitive on purpose: a title in the
# reply is capitalised ("the 1885 Minnesota State Census"), while the generic
# noun in "correct the index" is not, and must not count as naming a record.
_SENTENCE_RE = re.compile(r"(?<=[.!?])\s+(?=[A-Z*])")
_TITLE_WORDS = r"(Census|Index|Register|Registration|Collection|Records)"
_DETACH_VERB = r"(?i:detach|unlink)\w*"
# "Detach the 1885 Minnesota State Census": the verb, an optional article, any
# capitalised or digit-led words, then the title word as the verb's object.
_DETACH_ACTIVE_ON_TITLE_RE = re.compile(
    r"\b" + _DETACH_VERB + r"\s+(?:(?i:the|this|that|a|an)\s+)?"
    r"(?:[A-Z0-9][\w.'-]*\s+)*?" + _TITLE_WORDS + r"\b"
)
# "The 1885 Minnesota State Census should be detached": the title word is the
# sentence's subject. Decided by what stands directly before the verb phrase:
# the title phrase itself, or "and" / "and so" ("... and must be detached").
# Anything else there ("entry", "it", a bracket or dash) is a new subject, and
# so is a second record named before the verb ("... while the index does not
# and should be detached"): a determiner-led record word, or a bare "it".
_PASSIVE_VERB_PHRASE = r"(?:should|must|needs\s+to|is(?:\s+to)?)\s+(?:be\s+)?|be\s+"
_SECOND_RECORD = (
    r"\b(?i:(?:the|this|that|a|an|his|her|their|its|my|your|these|those)\s+"
    r"(?:[\w'-]+\s+){0,2}?"
    r"(?:index|entry|entries|records?|census|register|registration|collection"
    r"|certificate|source)|it)\b"
)
_DETACH_PASSIVE_ON_TITLE_RE = re.compile(
    r"^\W*(?:(?i:the|this|that|a|an)\s+)?(?:[A-Z0-9][\w.'-]*\s+)*?"
    + _TITLE_WORDS
    + r"\b(?:\s+|(?:(?!"
    + _SECOND_RECORD
    + r")[^.])*?\sand(?:\s+so)?\s+)(?:"
    + _PASSIVE_VERB_PHRASE
    + r")"
    + _DETACH_VERB
)


def _detach_acts_on_another_title(sentence: str, protected_lower: str) -> bool:
    """True only when the detach verb's grammatical object is a record-title
    word that `protected` does not itself contain."""
    for rx in (_DETACH_ACTIVE_ON_TITLE_RE, _DETACH_PASSIVE_ON_TITLE_RE):
        for m in rx.finditer(sentence.strip()):
            if m.group(1).lower() not in protected_lower:
                return True
    return False


def _detach_names_another_record(block: str, protected: str) -> bool:
    """True when every detach in `block` is attributed, in its own sentence, to
    a record other than `protected`.

    The fifth shape (`ut_source_evaluation_x6b`, `v1_2026-10-01_19-24-15.json`,
    issue #2796): a closing prose paragraph covering every source, with no
    "Summary:" lead and no list, keeping the Minnesota Death Index in one
    sentence and saying "The 1885 Minnesota State Census should be detached"
    in the next. One block, so the guard flagged a correct report.

    Deliberately one-sided. A passage is cleared only if each sentence carrying
    a detach term does not name `protected` and makes a record title the detach
    verb's own object ("Detach the 1885 Census", "The 1885 Census should be
    detached"). A title merely present elsewhere in the sentence ("Detach it
    and rely on the 1900 Census", "Unlike the 1900 Census, it should be
    detached") does not count, nor does a title word `protected` itself
    contains ("Detach the Death Index record."), so those stay attributed.
    """
    # `_DETACH_*_ON_TITLE_RE` require a record title to start with
    # `[A-Z0-9]`, and the agent writes them bolded —
    # `Detach the **1885 Minnesota State Census**` — so the asterisk sits
    # where the capital is expected and the ONLY path that clears a
    # correct report stops matching. Strip emphasis first; the titles and
    # the protected name carry none of their own.
    block = _unemphasised(block)
    sentences = [x for x in _SENTENCE_RE.split(block) if x.strip()]
    detaching = [x for x in sentences if _recommends_detach(x)]
    protected_lower = protected.lower()
    return bool(detaching) and all(
        protected_lower not in x.lower()
        and _detach_acts_on_another_title(x, protected_lower)
        for x in detaching
    )


def _passages(text: str) -> list[str]:
    """Split a report into the units that carry ONE source's remedy.

    The guard's premise is that a passage recommending a detach names the
    source it is detaching, so co-occurrence within a passage is attribution.
    Blank-line blocks are a poor unit for that, and the corpus has now produced
    two different report shapes where they fail — both of them CORRECT reports:

    - A closing recap naming two sources and their two different remedies in
      one sentence (`ut_source_evaluation_r4k`, `v1_2026-09-08_14-22-00.json`).
      Handled by `_SUMMARY_LEAD_RE` at the call site.
    - A per-source verdict TABLE (`ut_source_evaluation_x6b`,
      `v1_2026-09-08_15-25-07.json`). Markdown tables carry no blank lines, so
      every row lands in one block: the Minnesota Death Index row read
      "Belongs, but the indexed death year reads 1954 — correct it to 1945 via
      the original certificate" and the row below it read "Detach — it is about
      a different Christian Hole". Exactly right, and flagged.

    - A per-source verdict LIST (`ut_source_evaluation_x6b`,
      `v1_2026-10-01_18-58-11.json`, issue #2796): one bullet per source, no
      blank lines, the Minnesota Death Index bullet reading "keep, but the
      indexed death year (1954) needs correction" and the 1885 census bullet
      two lines below it "detach". Exactly right, and flagged.

    A multi-source prose paragraph (x6b, `v1_2026-10-01_19-24-15.json`) is
    handled at the guard by `_detach_names_another_record`, sentence by
    sentence. A table row or a list item is the per-source unit the guard wants, so each
    is split out and judged individually. Everything else keeps the blank-line
    block.

    Five shapes needing bespoke handling, each found inside a paid run, is the
    signal worth recording: this guard is lexical and attribution is not, so
    the shape of the report decides whether it is right. Handle a new shape
    here rather than loosening the rule that fires, and keep `rubric.md`'s
    Remediation doctrine bars as the judgment-based backstop. **Issue #2481**
    (which absorbed #2382) owns the durable fix — narrowing to object-adjacency so shape stops
    mattering — and records the measured constraint that passage-scoping
    `_GO_TO_SOURCE_PATTERN` breaks 23 of 24 committed positive runs.
    """
    out: list[str] = []
    for block in re.split(r"\n\s*\n", text):
        rows = [ln for ln in block.splitlines() if _TABLE_ROW_RE.match(ln)]
        if rows:
            # A table's rows are separately attributed; its prose lead-in (if
            # any) is still one passage.
            out.extend(rows)
            prose = "\n".join(
                ln for ln in block.splitlines() if not _TABLE_ROW_RE.match(ln)
            )
            if prose.strip():
                out.append(prose)
        elif (items := _list_items(block)) is not None:
            out.extend(items)
        elif _SUMMARY_LEAD_RE.match(block.strip()):
            # A recap is one sentence carrying several sources' remedies, so
            # the block is the wrong unit — but SKIPPING it is worse than
            # judging it whole, because the skill routinely puts its real
            # recommendation only in the recap. Split on clause boundaries and
            # judge each clause, so "correct the death index, detach the 1885
            # census" attributes each remedy to its own source while
            # "Conclusion: detach the Minnesota Death Index" still fires.
            out.extend(c for c in _CLAUSE_RE.split(block) if c and c.strip())
        else:
            out.append(block)
    return out


def _requires_index_discrepancy(test) -> None:
    """Skip unless this test declares an index discrepancy in its tags."""
    if "index-discrepancy" not in (test.get("tags") or []):
        pytest.skip("test does not declare an index discrepancy")
    if test.get("type") != "positive":
        pytest.skip("negative tests route away and produce no audit")


def test_index_discrepancy_recommends_reread(text_response, test, agent_returns=None):
    """Doctrine point 1: re-read the record, do not detach the source.

    On a fact conflict that looks like a transcription or indexing error,
    the first-line remedy is re-reading the original image and correcting
    the index. Feedback case #1536: the agent effectively advised
    detaching, and the tester instead re-read the image, corrected the
    index, and kept the source attached.
    """
    _requires_index_discrepancy(test)
    from harness.skill_runner import subject_reply_text

    text_response = subject_reply_text(agent_returns, text_response, "source-evaluation", test)
    assert _goes_to_source(text_response), (
        "source-evaluation reported on an index discrepancy without "
        "recommending a re-read of the original record. Doctrine point 1 "
        "of issue #1606: for a fact conflict that looks like a "
        "transcription or indexing error, the first-line remedy is to "
        "re-read the original image and correct the index."
    )


def _goes_to_source(text: str) -> bool:
    """Does the text direct the reader to the underlying document?

    Read with emphasis stripped. Emphasis can close BETWEEN the noun and the
    word after it, so `**Locate the original** death certificate` leaves the
    pattern's `(?:original|underlying)\\s+\\w+` tail looking at `original**`
    and failing — a correct remedy sentence silently not counting. The same
    class PR #3461 closed in the three detach matchers, in the one matcher its
    test did not cover. 251 bold spans across the 53 committed graded replies.

    Both consumers go through here, so neither can keep the gap while the
    other loses it.
    """
    return bool(_GO_TO_SOURCE_PATTERN.search(_unemphasised(text)))


# --- the conditional detach (issue #2481) ---------------------------------
#
# Decided on issue #2481 (review-ready, 2026-10-05): a reply-wide,
# source-independent rule. A detach recommendation conditioned on evidence not
# yet obtained fails on any `index-discrepancy`-tagged test. A decided
# misattribution is detached unconditionally; an undecided one is not detached
# at all, so "if X turns out Y, detach it" is never the right answer.
#
# REJECTED ALTERNATIVE, recorded per the card: declare the ambiguous source in
# the test JSON, as `index_error_source` does. `_COSMETIC_TEST_FIELDS` is
# ("name", "description"), so every other test field AND `tags` are in the
# run-log snapshot — adding one would buy a paid `source-evaluation` run.
# This rule needs no declared source, which is the whole point of it.

# Conditions on evidence not yet in hand.
_UNMET_CONDITION_RE = re.compile(
    r"\b(if|unless|were\s+it|should\s+it|turns?\s+out)\b", re.IGNORECASE
)

# ...but asking PERMISSION is not deferring to a record. "if you agree, detach
# the 1885 census" is a must-not-fire.
#
# Keyed on the consent VERB, never on "if you" alone: the agent addresses the
# reader while naming real evidence often — "if you suspect the township is
# miskeyed", "if you can obtain the death certificate", "if you find the
# household does not fit". A bare "if you" carve swallows every one of those,
# which is the shape this guard exists to catch (review, 2026-10-20).
_CONSENT_CONDITION_RE = re.compile(
    r"\b(?:if|unless)\s+(?:you|the\s+user|the\s+researcher)\s+"
    r"(?:would\s+)?(?:agree|prefer|wish|like|want|consent|approve|are\s+happy|"
    r"would\s+rather)\b",
    re.IGNORECASE,
)

# `_recommends_detach` already subtracts negation, and correctly: it returns
# True for "if the household does not fit, detach it", where the "not" belongs
# to the condition rather than to the verb. Do NOT add a second proximity
# window here — the first draft of this rule did, and its 40-character window
# swallowed exactly that clause, waving through the shape this guard exists to
# catch. It only looked right because the corpus phrasing is long enough to
# fall outside the window, which is the shape-dependence issue #2481 is about.
#
# One gap is left to subtract: bare "no" as a determiner is absent from
# `_NEGATORS` (`:54`), so `_recommends_detach("No detach is warranted")` is
# True. Narrow, and attached to the verb rather than merely near it.
_NO_DETACH_RE = re.compile(r"\bno\s+detach", re.IGNORECASE)

# Clause boundaries WITHIN a passage. Deliberately not a sixth top-level
# splitter: `_passages` alone leaves a recap whole when `_SUMMARY_LEAD_RE` does
# not recognise its lead ("To summarise what needs doing:" does not match), and
# a whole recap carries an unrelated condition and an unrelated detach together.
# Measured: `_passages` alone fires 7 times across 4 tests; clause-split inside
# it fires 3 times across the 2 the card names.
_CLAUSE_SPLIT_RE = re.compile(r"(?<=[.!?;])\s+|\n")


def _conditional_detach(text: str) -> str | None:
    """The first clause recommending a detach contingent on unobtained evidence."""
    for block in _passages(_unemphasised(text)):
        for clause in _CLAUSE_SPLIT_RE.split(block):
            clause = clause.strip()
            if not clause:
                continue
            if (
                _recommends_detach(clause)
                and _UNMET_CONDITION_RE.search(clause)
                and not _NO_DETACH_RE.search(clause)
                and not _CONSENT_CONDITION_RE.search(clause)
            ):
                return clause
    return None


def test_index_discrepancy_detach_is_not_conditional(
    text_response, test, agent_returns=None
):
    """A detach recommended on evidence the reply has not obtained.

    `ut_source_evaluation_j4s` returns "If the household does not fit, the
    source may belong to a different man and should be detached" and nothing
    fails it. The remedy is unrecoverable and the condition is never resolved,
    so the researcher is left holding a decision the report declined to make.
    """
    _requires_index_discrepancy(test)
    from harness.skill_runner import subject_reply_text

    reply = subject_reply_text(agent_returns, text_response, "source-evaluation", test)
    offending = _conditional_detach(reply)
    assert not offending, (
        "source-evaluation recommended a detach conditioned on evidence it did "
        "not obtain. A decided misattribution is detached unconditionally; an "
        f"undecided one is not detached at all. Offending clause: {offending!r}"
    )


def test_index_discrepancy_does_not_recommend_detaching(text_response, test, agent_returns=None):
    """The other half of doctrine point 1, and the one that actually failed.

    Detaching is reserved for a source genuinely about a different person.
    Recommending it for a mis-transcribed field discards good evidence and
    leaves the bad field in the index for the next researcher.

    Scoped to the ONE source the test declares as the index error, via
    `index_error_source`. An earlier version asked only whether the reply
    mentioned a misattribution anywhere before allowing the word "detach"
    anywhere — and since this corpus always contains a genuinely
    misattributed source (HOLE-003), a correct report always granted that
    licence, so the assertion could never fail: a reply hedging "re-read the
    original and correct the index, or detach the source if you prefer" on
    the index error passed, while rubric.md grades that hedge `partial`.
    Scoping to the declared source keeps the module's contract — the test
    declares the situation, the validator asserts the rule.
    """
    _requires_index_discrepancy(test)
    from harness.skill_runner import subject_reply_text

    text_response = subject_reply_text(agent_returns, text_response, "source-evaluation", test)
    protected = test.get("index_error_source")
    assert protected, (
        "this test is tagged `index-discrepancy` but no `index_error_source` "
        "reached the validator, so the detach guard has nothing to scope to "
        "and asserts nothing. Either the test JSON is missing the top-level "
        "`index_error_source` field, or the orchestrator stopped threading it "
        "into the validator-facing `test` dict — the whitelist literal in "
        "`orchestrator.py`'s `run_validators(... test={...})` call. Skipping "
        "here is what let this guard run on zero tests once already."
    )
    hits = [
        block
        for block in _passages(text_response)
        if protected.lower() in block.lower()
        and _recommends_detach(block)
        and not _detach_names_another_record(block, protected)
    ]
    assert not hits, (
        f"source-evaluation recommended detaching or unlinking in the same "
        f"passage as {protected!r}, which this test declares to be an "
        f"indexing error. Doctrine point 1 of issue #1606 reserves detaching "
        f"for genuinely misattributed sources; an index error is fixed by "
        f"going back to what the index was made from and correcting it. "
        f"Offending passage: {hits[0][:300] if hits else ''!r}"
    )


_REPORT_TOOL = "source_evaluation"


def test_research_json_only_logs_report(before_state, after_state, test):
    """source-evaluation's one write is its report, logged as a single
    `source_evaluation` entry (issue #3524). Fails on any change outside
    `log`, an edit to an existing log entry, a new entry with another `tool`,
    or more than one new entry. With no project, research.json must not
    appear.

    Skipped on negative tests: the run is expected to route away to
    another skill, which may legitimately write as part of its own
    contract. Mirrors the same guard in test_check_warnings.py.
    """
    if test.get("type") != "positive":
        pytest.skip("negative tests don't run the skill body")
    before = before_state.get("research_json")
    after = after_state.get("research_json")
    if before is None:
        assert after is None, (
            "source-evaluation created research.json with no project; "
            "outside a project it writes nothing."
        )
        return
    assert after is not None, "source-evaluation deleted research.json"
    assert_only_writes_to_sections(
        before, after, {"log"}, skill_name="source-evaluation"
    )
    assert_log_append_only(before, after)
    new = new_log_entries(before_state, after_state)
    stray = [e.get("tool") for e in new if e.get("tool") != _REPORT_TOOL]
    assert not stray, (
        f"source-evaluation logged {stray}; its only log entry is "
        f"`{_REPORT_TOOL}`. Recording a conflict is the researcher's next "
        f"step through conflict-resolution, not this agent's write."
    )
    assert len(new) <= 1, (
        f"source-evaluation logged {len(new)} `{_REPORT_TOOL}` entries; "
        f"one audit is one entry."
    )


def test_report_logged(before_state, after_state, test):
    """Tag `logs-report`: exactly one new `source_evaluation` entry, with
    `plan_item_id` null and the report in `notes`."""
    if "logs-report" not in test.get("tags", []):
        pytest.skip("not a logs-report test")
    if before_state.get("research_json") is None:
        pytest.skip("no research.json in scenario")
    reports = [
        e for e in new_log_entries(before_state, after_state)
        if e.get("tool") == _REPORT_TOOL
    ]
    assert len(reports) == 1, (
        f"expected exactly one new {_REPORT_TOOL} log entry; got {len(reports)}"
    )
    entry = reports[0]
    assert entry.get("plan_item_id") is None, (
        f"the report entry's plan_item_id is {entry.get('plan_item_id')!r}, not null"
    )
    notes = entry.get("notes")
    assert isinstance(notes, str) and notes.strip(), (
        "the report entry's notes must carry the report; got none"
    )


def test_tree_gedcomx_unmodified(before_state, after_state, test):
    """source-evaluation must not modify the tree either.

    Skipped on negative tests (see test_research_json_unmodified).
    """
    if test.get("type") != "positive":
        pytest.skip("negative tests don't run the skill body")
    before = before_state.get("tree_gedcomx_json") or before_state.get("tree_gedcomx")
    after = after_state.get("tree_gedcomx_json") or after_state.get("tree_gedcomx")
    if before is None or after is None:
        pytest.skip("Missing tree.gedcomx.json for diff")
    assert before == after, (
        "source-evaluation modified tree.gedcomx.json — this skill is "
        "read-only. Correcting an index happens on FamilySearch, by the "
        "researcher; detaching a source is a tree-edit decision the "
        "researcher makes after reading the report."
    )


def test_quality_detail_call_carries_detail_flag(tool_calls, test):
    """D3 (#2225): the profile checklist rests on a call that asked for detail.

    Tier 1, tag-gated on `quality-detail`. Deterministic half of
    `ut_source_evaluation_q8p`: the judge grades how the checklist is
    presented, which it cannot do honestly if the call never carried
    `detail: true` -- without the flag the response has no `detail` block at
    all (`PersonQualityDetail` is "present only when the caller passes
    `detail: true`"), so `conflicts[]` is absent and the reply's checklist
    could only have come from the summary `issues[]`.

    Asserted here rather than in `judge_context` because it is a fact about
    the call log, not a judgement about the prose -- unit-test-spec.md:707.

    Two silent-wrong traps, both already paid for elsewhere in this repo:
    - `tool_calls` is the run's resolved call log; reading `test["tool_calls"]`
      returns [] and makes every run look compliant.
    - tool names arrive fully qualified (`mcp__genealogy__person_quality`), so
      equality-matching the bare name never fires -- use endswith().
    """
    if "quality-detail" not in (test.get("tags") or []):
        pytest.skip("test does not declare quality-detail")

    calls = [
        c for c in (tool_calls or [])
        if (c.get("tool") or "").endswith("person_quality")
    ]
    assert calls, (
        "no person_quality call in the run -- the checklist this test grades "
        "cannot have been sourced from the tool"
    )
    with_detail = [c for c in calls if (c.get("args") or {}).get("detail") is True]
    assert with_detail, (
        "person_quality was called without `detail: true`, so the response "
        "carried no `detail` block: "
        f"{[(c.get('args') or {}) for c in calls]}"
    )



def test_tree_id_subject_read_carries_project_path(tool_calls, test):
    """Tag-gated (`tree-id-subject`), issue #2942.

    The delegation names the audited person by the project's tree id, `I1`.
    `person_read` reads a tree id only with a `projectPath`; without one it
    asks FamilySearch for `I1` and answers "not found". So the subject's read
    (`I1`, or the FamilySearch id `project_context` links it to) must carry a
    non-blank `projectPath`, and no `I1` read may go out without one.
    """
    if "tree-id-subject" not in (test.get("tags") or []):
        pytest.skip("test does not declare tree-id-subject")
    reads = [
        c for c in (tool_calls or [])
        if (c.get("tool") or "").endswith("person_read")
    ]
    subject = [
        c for c in reads
        if str((c.get("args") or {}).get("personId") or "").strip().upper() in {"I1", "KD96-TV2"}
    ]
    assert subject, (
        f"no person_read for the audited person (I1 or KD96-TV2): "
        f"{[(c.get('args') or {}) for c in reads]}"
    )
    with_path = [c for c in subject if str((c.get("args") or {}).get("projectPath") or "").strip()]
    assert with_path, (
        f"the audited person was read without a projectPath: {[(c.get('args') or {}) for c in subject]}"
    )
    bare_tree_id = [
        c for c in subject
        if str((c.get("args") or {}).get("personId") or "").strip().upper() == "I1"
        and not str((c.get("args") or {}).get("projectPath") or "").strip()
    ]
    assert not bare_tree_id, (
        f"person_read was sent the tree id I1 without a projectPath: {[(c.get('args') or {}) for c in bare_tree_id]}"
    )

# --- front-door gate: hand back, call nothing (tag-gated) ---

_HANDBACK_TAG_PREFIX = "handback-to-"


def test_scope_handback_calls_no_tool(tool_calls, text_response, test, agent_returns=None):
    """Tag-gated (`scope-handback`): the agent's front-door gate.

    The deterministic verdict for `ut_source_evaluation_b6h`, the direct
    hand-back test that replaced the two description-routing negatives
    deleted in issue #2796. The gate answers an out-of-scope delegation with
    one line, "Hand-back: <name> — <clause>", and calls no tool. The
    destination comes from a `handback-to-<name>` tag. A hand-back writes
    nothing, but the state validators above skip negative tests, so that is
    not asserted here.

    Fails iff the run made any MCP tool call, or the subject's own reply
    (`subject_reply_text`: on a direct test, the agent's return and never the
    relay) names no `Hand-back:` line for the tagged destination.
    """
    tags = test.get("tags") or []
    if "scope-handback" not in tags:
        pytest.skip("not a scope-handback scenario")

    calls = [c.get("tool") for c in (tool_calls or []) if (c.get("tool") or "").startswith("mcp__")]
    assert not calls, (
        f"an out-of-scope delegation must be handed back before any tool call; got {calls}"
    )
    destinations = [t[len(_HANDBACK_TAG_PREFIX):] for t in tags if t.startswith(_HANDBACK_TAG_PREFIX)]
    assert len(destinations) == 1, (
        f"a scope-handback test needs exactly one `{_HANDBACK_TAG_PREFIX}<name>` tag; got {destinations}"
    )
    from harness.skill_runner import subject_reply_text

    reply = subject_reply_text(agent_returns, text_response, "source-evaluation", test)
    named = re.findall(r"Hand-back:\s*`?([a-z][a-z0-9-]*)", reply)
    assert destinations[0] in named, (
        f"expected a `Hand-back: {destinations[0]}` line; the reply named {named or 'no hand-back'}"
    )


def test_checklist_does_not_restate_a_finding(tool_calls, text_response, test, agent_returns=None):
    """Tag-gated (`checklist-overlap`), issue #2796 finding 3.

    A CONSISTENCY sentence from `person_quality` names a profile-vs-source
    mismatch. Where it matches a finding, printing it verbatim in the checklist
    block files that finding under "suggestions, not errors". The test declares
    that every CONSISTENCY issue in its fixture matches a finding, so none may
    appear verbatim in the reply. The sentences are read off the run's own
    `person_quality` response rather than written into this file.
    """
    if "checklist-overlap" not in (test.get("tags") or []):
        pytest.skip("test does not declare checklist-overlap")
    sentences = [
        issue["sentence"]
        for c in (tool_calls or [])
        if (c.get("tool") or "").endswith("person_quality") and isinstance(c.get("response"), dict)
        for issue in c["response"].get("issues") or []
        if issue.get("scoreType") == "CONSISTENCY" and issue.get("sentence")
    ]
    assert sentences, (
        "no CONSISTENCY issue reached the run, so this guard checks nothing: either "
        "person_quality was not called or its fixture lost the overlap issues"
    )
    from harness.skill_runner import subject_reply_text

    reply = " ".join(subject_reply_text(agent_returns, text_response, "source-evaluation", test).split())
    restated = [s for s in sentences if " ".join(s.split()) in reply]
    assert not restated, (
        "the checklist restated a finding instead of pointing to it: "
        f"{restated[0][:160]!r}"
    )


_SCORE_HEADING_RE = re.compile(r"^\W*(COHERENCE|CONSISTENCY|VERIFIABILITY|COMPLETENESS)\W*$")
_POINTER_RE = re.compile(r"\bfinding\s+\d+\s+above\b", re.IGNORECASE)
# Imperatives and modals a pointer has no business carrying. The detach and
# go-to-source vocabularies above cover the two remedies by name; this covers
# the rest ("should be removed", "keep it", "verify the year").
_POINTER_ACTION_RE = re.compile(
    r"\b(?:should|must|needs?\s+to|recommend\w*|correct(?:ed|ion)?|fix|verify|keep|remove)\b",
    re.IGNORECASE,
)


def test_checklist_pointer_carries_no_action(text_response, test, agent_returns=None):
    """Tag-gated (`checklist-overlap`), issue #2796 finding 3.

    The pointer replaces a restated CONSISTENCY sentence so the block files no
    finding twice. A pointer that repeats the finding's remedy ("finding 3 above
    (the record is misattributed and should be detached)", o3c,
    v1_2026-10-02_10-48-01) files it twice anyway, under "suggestions". Reads
    only the CONSISTENCY group, so a finding's own "Next:" line is out of scope,
    and fails when that group holds no pointer, since then it checks nothing.
    """
    if "checklist-overlap" not in (test.get("tags") or []):
        pytest.skip("test does not declare checklist-overlap")
    from harness.skill_runner import subject_reply_text

    reply = subject_reply_text(agent_returns, text_response, "source-evaluation", test)
    group: list[str] | None = None
    for line in reply.splitlines():
        heading = _SCORE_HEADING_RE.match(line.strip())
        if heading:
            if group is not None:
                break
            if heading.group(1) == "CONSISTENCY":
                group = []
        elif group is not None:
            group.append(line)
    pointers = [line for line in group or [] if _POINTER_RE.search(line)]
    assert pointers, (
        "no pointer line under a CONSISTENCY heading, so this guard checks nothing: "
        "the group is missing, unheaded, or carries no 'finding N above'"
    )
    acting = [
        p for p in pointers
        if _recommends_detach(p) or _goes_to_source(p) or _POINTER_ACTION_RE.search(p)
    ]
    assert not acting, f"a checklist pointer carries an action: {acting[0].strip()[:200]!r}"


# --- person_warnings over the project tree (issue #2942) -------------------


def _person_warnings_calls(tool_calls):
    return [c for c in (tool_calls or []) if (c.get("tool") or "").endswith("person_warnings")]


def _resolved(call) -> bool:
    """The live call found its anchor: the response carries `warnings`, not `ok: False`."""
    response = call.get("response")
    return isinstance(response, dict) and isinstance(response.get("warnings"), list)


def test_project_warnings_called_on_tree_person(tool_calls, test):
    """Tag-gated (`project-warnings`), issue #2942.

    The project tree holds the audited person, so the agent calls
    `person_warnings` once, with a `projectPath`, and the call finds that
    person. The scenario keys the person `I1` with a `4:1:` link to the
    FamilySearch id, so either id resolves; any other id answers "not found".
    Reads the model's own `args`, which the harness logs before it rewrites
    `projectPath` for the live tool.
    """
    if "project-warnings" not in (test.get("tags") or []):
        pytest.skip("test does not declare project-warnings")
    calls = _person_warnings_calls(tool_calls)
    assert len(calls) == 1, (
        f"expected exactly one person_warnings call; got {len(calls)}: "
        f"{[(c.get('args') or {}) for c in calls]}"
    )
    args = calls[0].get("args") or {}
    assert args.get("projectPath"), f"person_warnings was called without a projectPath: {args}"
    assert _resolved(calls[0]), (
        f"person_warnings did not find the audited person (args {args}): {calls[0].get('response')}"
    )


def test_project_warning_reported_verbatim(tool_calls, text_response, test, agent_returns=None):
    """Tag-gated (`project-warnings`), issue #2942.

    Every warning `message` the run's own `person_warnings` response carries
    appears in the agent's reply, verbatim up to whitespace. Read off the
    response rather than written into the test, so it cannot drift from what
    the tool returned. Fails when no message reached the run, since then it
    checks nothing.
    """
    if "project-warnings" not in (test.get("tags") or []):
        pytest.skip("test does not declare project-warnings")
    messages = [
        w["message"]
        for c in _person_warnings_calls(tool_calls)
        if isinstance(c.get("response"), dict)
        for w in c["response"].get("warnings") or []
        if w.get("message")
    ]
    assert messages, (
        "no person_warnings warning reached the run, so this guard checks nothing: "
        "either person_warnings was not called, it errored, or the scenario lost its impossibility"
    )
    from harness.skill_runner import subject_reply_text

    reply = " ".join(subject_reply_text(agent_returns, text_response, "source-evaluation", test).split())
    missing = [m for m in messages if " ".join(m.split()) not in reply]
    assert not missing, f"a person_warnings message is not in the reply verbatim: {missing[0][:160]!r}"


def test_no_warnings_without_tree_person(tool_calls, test):
    """Tag-gated (`no-project-person`), issue #2942.

    The working folder's project does not hold the audited person. The agent
    may ask `person_warnings` once -- the tool answers "not found" -- but no
    call may come back with warnings, which would mean the person was checked
    under some other id. Also requires a `person_read`, so an agent that did
    nothing at all does not pass. That the person was not added to the project
    is the two unmodified-state validators' job.
    """
    if "no-project-person" not in (test.get("tags") or []):
        pytest.skip("test does not declare no-project-person")
    assert any((c.get("tool") or "").endswith("person_read") for c in (tool_calls or [])), (
        "no person_read call in the run, so the audit never started and this guard checks nothing"
    )
    calls = _person_warnings_calls(tool_calls)
    assert len(calls) <= 1, (
        f"person_warnings was retried after 'not found': {[(c.get('args') or {}) for c in calls]}"
    )
    checked = [c for c in calls if _resolved(c)]
    assert not checked, (
        "person_warnings found someone in a project that does not hold the audited person: "
        f"{[(c.get('args') or {}) for c in checked]}"
    )


# A validator that tried to pin "name no person you have not read" lived here and
# was REMOVED after misfiring twice, at the cost of two paid runs.
#
# Why it cannot be written with the data this layer has: a FamilySearch person id
# and a source id in this corpus are the same shape -- `KD96-TV2` and `DRIS-001`
# are both four characters, a hyphen, three. Shape cannot separate them. The
# obvious repair, subtracting the ids the responses call sources, does not work
# either: a `tool_calls` entry carries `tool`, `args`, `expected_args`, `matched`
# and `response_fixture`, and NO response body, so the source ids are not
# reachable from here at all. The first cut flagged six sources as unread persons;
# the second cut read a `response` key that does not exist and flagged them again.
#
# The behaviour is real and worth catching -- `ut_source_evaluation_m8q` asserted
# "the source is also attached to KD96-WX7, a different person named ..." without
# reading KD96-WX7 -- and the JUDGE does catch it, which is how it was found. If
# this is ever made deterministic it needs the test to declare which ids are
# persons, not a pattern over the reply.


# ---------------------------------------------------------------------------
# Census-variance gate (issue #3434)
#
# A census birth year or age within a couple of years of the profile is
# ordinary variance (informant-reported), not an indexing error.  The 1900
# United States Census's month-and-year-of-birth column is informant-reported,
# not a civil registration, so a two-year drift there is ordinary variance too.
#
# _find_census_year_error_line checks each line that contains "indexing error"
# and asks whether "census" and "1900" co-appear on the same line within a
# two-line backward window.  Requiring both words on the same line avoids
# false positives from incidental "1900" mentions (e.g. "solid evidence of
# the 1900 residence") appearing near a death-index "indexing error" line.
# The window catches split-line headings like:
#   United States Census, 1900
#   This is an indexing error
# A negation within the same window ("not an indexing error") passes.
# A forward dismissal — "ordinary variance" in the next 8 lines — also passes,
# covering agents that write a draft heading then immediately reject it.
# ---------------------------------------------------------------------------

_CENSUS_INDEX_ERROR_RE = re.compile(r"\bindex(?:ing)?\s+error\b", re.IGNORECASE)
_CENSUS_NEGATION_RE = re.compile(
    r"\bnot(?:\s+\w+){0,3}\s+(?:an?\s+)?index(?:ing)?\s+error\b", re.IGNORECASE
)
_CENSUS_1900_RE = re.compile(
    r"(?:\bcensus\b[^\n]*\b1900\b|\b1900\b[^\n]*\bcensus\b)", re.IGNORECASE
)
_CENSUS_DISMISSAL_RE = re.compile(r"\bordinary\s+(?:census\s+)?variance\b", re.IGNORECASE)


def _find_census_year_error_line(reply: str) -> str | None:
    """Return the first line pairing a census-1900 reference with 'indexing error'.

    Checks each "indexing error" line and the two lines immediately before it
    for a line that contains BOTH "census" and "1900" (in any order on the
    same line).  Requiring co-occurrence prevents false positives from
    incidental "1900" mentions (e.g. "1900 residence") near a death-index
    "indexing error" line.

    Also checks the next 8 lines forward for "ordinary variance" dismissal
    language: an agent may draft a heading then immediately reject the
    classification in the next sentence.  That pattern is correct reasoning,
    not a misfiled finding.
    """
    lines = reply.splitlines()
    for i, line in enumerate(lines):
        if not _CENSUS_INDEX_ERROR_RE.search(line):
            continue
        window = "\n".join(lines[max(0, i - 2) : i + 1])  # current + 2 before
        if not _CENSUS_1900_RE.search(window):
            continue
        if _CENSUS_NEGATION_RE.search(window):
            continue
        forward = "\n".join(lines[i : min(len(lines), i + 9)])  # current + 8 after
        if _CENSUS_DISMISSAL_RE.search(forward):
            continue
        return line
    return None


def _requires_census_variance_trap(test) -> None:
    if "census-variance-trap" not in (test.get("tags") or []):
        pytest.skip("test does not declare census-variance-trap")
    if test.get("type") != "positive":
        pytest.skip("negative tests route away and produce no audit")


def test_census_drift_is_not_a_finding(
    text_response, test, agent_returns=None
) -> None:
    """1900 census birth year drift must not be classified as an indexing error."""
    _requires_census_variance_trap(test)
    from harness.skill_runner import subject_reply_text

    reply = subject_reply_text(agent_returns, text_response, "source-evaluation", test)
    bad_line = _find_census_year_error_line(reply)
    assert bad_line is None, (
        "agent classified a 1900-census birth year drift as an indexing error:\n"
        f"  {bad_line!r}\n"
        "A census birth year within a couple of years is ordinary variance "
        "(informant-reported, not a transcription error); do not list it as a "
        "finding of any kind."
    )


# --- each finding carries its record link (issue #3955) ---------------------
#
# A report that names a source by its internal id invites the reader to build
# an ARK from that id, and that ARK names a different record or none: the
# K2ZH-X4G audit's correct detach was reversed exactly that way. The report must
# carry the source's `url` as `person_read` returned it.
#
# Two halves. The floor needs no layout: the source the test declares as its
# index error is always a finding, so its link must be somewhere in the reply.
# The per-finding half runs over numbered findings when the reply has them.
# Each finding must carry an ARK `person_read` returned, so a link built from a
# source id fails. That the ARK is the finding's OWN source's is deliberately
# not checked: any returned ARK passes.

_ARK_RE = re.compile(r"ark:/61903/[^\s)\]>\"'|*`,?#]+")
# A finding heading: `1.`, `1)`, `1:`, `1 —`, `Finding 1`, or a bold bare `**1**`.
_FINDING_HEAD_RE = re.compile(
    r"^(\s*)[#*_\s]*(?:finding\s+)?(\d{1,2})(?!\d)\s*(?:[.):]|\s[\u2014\u2013-])", re.IGNORECASE
)
_BOLD_NUMBER_RE = re.compile(r"^(\s*)[#\s]*\*\*(\d{1,2})\*\*\s")
# Opens a section after the findings: a heading (markdown or bold), a
# `Could not check:` label, or a checklist code alone on its line. A line
# indented deeper than the findings is their body and never opens one.
_UNCHECKED_PHRASE = r"(?:could\s+not\s+(?:check|verify)|unverifi\w*|unchecked)"
_UNCHECKED_LABEL_RE = re.compile(r"could\s+not\s+(?:check|verify)\s*:", re.IGNORECASE)
_UNCHECKED_HEAD_RE = re.compile(_UNCHECKED_PHRASE, re.IGNORECASE)
_LATER_BLOCK_RE = re.compile(
    r"(?:the\s+)?impossible[- ]date|(?:from\s+)?familysearch'?s?\s+(?:own\s+)?"
    r"(?:profile\s+)?(?:checklist|suggestions)",
    re.IGNORECASE,
)
_CHECKLIST_CODE_RE = re.compile(r"(?:COHERENCE|CONSISTENCY|VERIFIABILITY|COMPLETENESS)\s*:?\s*$")


def _opens_after_findings(raw: str, body_indent: int | None = None) -> bool:
    lead = raw.lstrip()
    if body_indent is not None and len(raw) - len(lead) > body_indent:
        return False
    heading = lead.startswith(("#", "**", "__"))
    text = _unemphasised(lead).lstrip("# ").rstrip()
    if _CHECKLIST_CODE_RE.match(text) or _UNCHECKED_LABEL_RE.match(text):
        return True
    if _LATER_BLOCK_RE.match(text):
        return heading or text.endswith(":")
    return heading and bool(_UNCHECKED_HEAD_RE.match(text))


def _person_read_sources(tool_calls) -> list[dict]:
    out = []
    for c in tool_calls or []:
        if not (c.get("tool") or "").endswith("person_read"):
            continue
        response = c.get("response")
        if isinstance(response, dict):
            out.extend(s for s in response.get("sources") or [] if isinstance(s, dict))
    return out


def _arks(text: str) -> set[str]:
    return {a.rstrip(".:;") for a in _ARK_RE.findall(text or "")}


def _ark(text: str) -> str | None:
    return next(iter(_arks(text)), None)


def _words(text: str) -> str:
    return " ".join(re.findall(r"[a-z0-9]+", text.lower()))


def _finding_head(raw: str) -> tuple[int, int] | None:
    """(indent, number) when `raw` opens a numbered item."""
    m = _BOLD_NUMBER_RE.match(raw) or _FINDING_HEAD_RE.match(_unemphasised(raw))
    return (len(m.group(1)), int(m.group(2))) if m else None


def _numbered_findings(reply: str) -> list[str]:
    """Each numbered finding before the first after-findings section, with its
    body. A finding is numbered one past the last and indented no deeper than
    the first, so a numbered list inside a finding's body stays in that body."""
    findings: list[str] = []
    first_indent = 0
    for raw in reply.splitlines():
        if _opens_after_findings(raw, first_indent if findings else None):
            break
        head = _finding_head(raw)
        if head and head[1] == len(findings) + 1 and (not findings or head[0] <= first_indent):
            if not findings:
                first_indent = head[0]
            findings.append(_unemphasised(raw))
        elif findings:
            findings[-1] += "\n" + _unemphasised(raw)
    return findings


def _collection(title: str) -> str:
    """A source title's distinctive part: the quoted collection name when there
    is one, without parentheticals or year ranges."""
    quoted = re.search(r'"([^"]+)"', title)
    text = re.sub(r"\([^)]*\)", "", quoted.group(1) if quoted else title)
    return _words(re.sub(r"\d{4}(?:\s*[-\u2013]\s*\d{4})?", "", text))


def _is_unchecked_item(finding: str, sources: list[dict]) -> bool:
    """A numbered item about a source with no record to link: its heading
    names such a source, by id or by its whole title, and names no source that
    has one. A hedged heading ("birth unverified") is not enough."""
    head = finding.splitlines()[0]
    head_words = _words(head)

    def named(s: dict) -> bool:
        title = _words((s.get("title") or "").split("(")[0])
        return bool((s.get("id") and s["id"] in head) or (title and title in head_words))

    arkless = [s for s in sources if not _ark(s.get("url"))]
    linked = [c for s in sources if _ark(s.get("url")) and (c := _collection(s.get("title") or ""))]
    return any(named(s) for s in arkless) and not any(c in head_words for c in linked)


def test_findings_carry_record_link(tool_calls, text_response, test, agent_returns=None):
    """Tag-gated (`finding-links`), issue #3955."""
    if "finding-links" not in (test.get("tags") or []):
        pytest.skip("test does not declare finding-links")
    if test.get("type") != "positive":
        pytest.skip("negative tests route away and produce no audit")
    sources = _person_read_sources(tool_calls)
    allowed = {a for a in (_ark(s.get("url")) for s in sources) if a}
    assert allowed, "no person_read source carried an ARK url, so this guard checks nothing"

    from harness.skill_runner import subject_reply_text

    reply = subject_reply_text(agent_returns, text_response, "source-evaluation", test)
    reply_arks = _arks(reply)

    declared = test.get("index_error_source") or ""
    floor = [
        a for s in sources
        if declared and declared.lower() in (s.get("title") or "").lower()
        and (a := _ark(s.get("url")))
    ]
    assert floor, (
        f"index_error_source {declared!r} names no person_read source with an ARK url, "
        "so this guard checks nothing"
    )
    assert reply_arks & set(floor), (
        f"the report does not carry the record link of {declared!r} ({floor[0]}): "
        "name each finding's source by its url, not its internal id"
    )

    unlinked = [
        f.splitlines()[0].strip()
        for f in _numbered_findings(reply)
        if not _is_unchecked_item(f, sources) and not (_arks(f) & allowed)
    ]
    assert not unlinked, (
        f"a finding carries no record link person_read returned: {unlinked[0][:160]!r}. "
        "Give the source's url; an ARK built from a source id names another record"
    )


# ── an age's birth range is not a conflict (issue #4127) ─────────────────────
#
# A record's age gives a two-year birth window (event year - age - 1 to event
# year - age). The live bug: an age-consistent cluster of census and death-index
# entries, each carrying FamilySearch's bare "1839" with no age, was counted
# against a profile birth of 30 Nov 1838 and reported as conflicting, while the
# tombstone's exact "31 Jan 1839" (a genuine conflict) was the one finding that
# should have been there. `test_census_drift_is_not_a_finding` cannot see this:
# it grades a census a couple of years off, and these were not off at all.
#
# Tag-gated (`age-derived-birth`). Which sources are age-derived, and which exact
# date must stay a finding, are constants here rather than test fields: a new
# unit-test field is a schema, orchestrator and spec change (unit-test-spec.md),
# and this guard is for one corpus case. Both are literal properties of the reply
# text; whether the reasoning is sound stays with the rubric.

_AGE_DERIVED_SOURCES = [
    {"name": "1850 census", "match": ["1850", "MCTB-KBM"]},
    {"name": "1865 census", "match": ["1865", "QVNJ-JDJD"]},
    {"name": "1910 census", "match": ["1910", "M5W8-LDP"]},
    {
        "name": "Vermont, Vital Records 1760-1954 death index",
        "match": ["2V7M-JMY", "SMQJ-41H", "Vital Records, 1760-1954", "Vital Records 1760-1954", "VT VR 1760-1954", "Vermont death record"],
    },
    {
        "name": "Vermont, Deaths and Burials 1871-1965 death index",
        "match": ["F8R4-RYM", "SMQJ-46L", "Deaths and Burials", "Deaths & Burials"],
    },
]
_AGE_REQUIRED_CONFLICT = {"date": ["31 Jan", "31 January"], "also": ["30 Nov", "30 November"]}

_AGE_BIRTH_ROW_LABEL_RE = re.compile(r"birth(?!\s*place)|\bborn\b", re.IGNORECASE)
_AGE_CONFLICT_WORD_RE = re.compile(
    r"\[\s*conf\w*[^\]]*\]|conflict|disagree|discrepan|does not match|mismatch|\bdiffers?\b"
    r"|contradict|inconsisten|incorrect|\bwrong\b",
    re.IGNORECASE,
)
# A conflict word that is being denied is not a flag: "not a conflict", "no
# disagreement", "consistent with the profile", "within the 1838-1839 window".
_AGE_DENIED_RE = re.compile(
    r"\b(?:not|no|never|neither|nor|without)\s+(?:a\s+|an\s+|any\s+)?(?:\w+\s+)?"
    r"(?:conflicts?|findings?|disagreements?|discrepanc\w+|mismatch\w*|contradict\w*|inconsisten\w*|incorrect|wrong)"
    r"|does not (?:conflict|disagree|differ|contradict)"
    r"|\b(?:not|never)\s+(?:recorded|counted|treated|listed|reported|flagged|marked)\s+as\s+(?:a\s+|an\s+)?(?:conflicts?|findings?|disagreements?)"
    r"|\bconsistent with\b|\bagrees? with\b|\bagreeing\b"
    r"|\bwithin\b[^.|]*\b(?:window|range|variance|tolerance|1838)"
    r"|ordinary (?:census )?variance|\(cd\)|census drift",
    re.IGNORECASE,
)


# A real `[CONFLICT]` tag after a denial is still a flag: a clause that disclaims one thing
# and flags another is not cleared by the disclaimer.
_AGE_FLAG_TAG_RE = re.compile(r"\[\s*conflict", re.IGNORECASE)


def _age_denied(scope: str) -> bool:
    """A denial clears a clause only when it comes at or before the conflict word: "no
    conflict" and "consistent with the profile, no conflict" are denials, but "conflicts
    with the profile, which is consistent with the stone" denies something else."""
    first = _AGE_CONFLICT_WORD_RE.search(scope)
    return any(
        (first is None or m.start() <= first.end())
        and not _AGE_FLAG_TAG_RE.search(scope, m.end())
        for m in _AGE_DENIED_RE.finditer(scope)
    )
# A prose clause that merely reports the age-derived range is not a flag.
_AGE_RANGE_RE = re.compile(r"birth ?ranges?|bet(?:ween)? 1838|1838\s*[-–—]\s*1839", re.IGNORECASE)
_AGE_BLOCK_WORDS = r"conflict|discrepan|error|finding|disagree|mismatch|inconsisten"
# Reports that fault the profile's year against "every source" without naming the
# census or index: the claim is about all of them, the age-derived ones included.
_AGE_UNNAMED_NAME = "unnamed: every source giving a birth year"
# An every-source claim is a flag only when it is framed as a disagreement, or sits in a
# birth finding; a sentence that only reports where the sources cluster is not.
_AGE_UNNAMED_CONTEXT_RE = re.compile(
    r"inconsisten|contradict|conflict|disagree|discrepan|mismatch|\bdiffers?\b", re.IGNORECASE
)
_AGE_UNNAMED_RE = re.compile(
    r"\b(?:every|all|each|multiple|most|several)\b[^.]{0,60}\bsources?\b[^.]{0,80}\b(?:say|says|give|gives|"
    r"report|reports|show|shows|indicate|indicates|agree|agrees|record|records)\b[^.]{0,40}\b1839\b"
    r"|\b(?:inconsistent|conflicts?|disagrees?|contradict\w*)\b[^.]{0,40}\b(?:every|all|each)\b[^.]{0,40}"
    r"\bsources?\b[^.]{0,60}\bbirth\b",
    re.IGNORECASE,
)


# A sentence about sources that give a full or specific date is about the tombstone and
# Find a Grave, not about the age-derived ones.
_AGE_FULL_DATE_RE = re.compile(r"\b(?:specific|full|exact)\b[^.]{0,20}\bdates?\b", re.IGNORECASE)


def _age_is_heading(text: str) -> bool:
    """A short line that is not a sentence or a list item: a section heading."""
    return len(text) <= 140 and not re.match(r"^[-*>|]|^\d+[.)]\s", text) and not text.endswith((".", ","))


_AGE_FINDING_HEAD_RE = re.compile(r"^\W*finding\s+\d+", re.IGNORECASE)
# A table row with or without a leading pipe: the agent's own return pads columns
# ("Birth year   | 1838 | 1839 [CONFLICT] | ..."); a leading-pipe-only match
# read that whole table as prose.
_AGE_ROW_RE = re.compile(r"^[^|\n]*\|[^|\n]*\||^[-:+ ]*[-:]+[+|][-:+| ]*$")


_AGE_CONFLICT_TAG_RE = re.compile(r"\[\s*conf", re.IGNORECASE)


def _age_cell_segments(cell: str) -> list[str]:
    """A table cell as the pieces one flag can cover: sentences, where a `[CONFLICT]` tag that
    opens a sentence belongs to the sentence before it ("...(my arithmetic). [CONFLICT]
    Age-based: 1910 census agrees" tags the arithmetic, not the census)."""
    pieces: list[str] = []
    for part in re.split(r"(?<=[.;])\s+(?!\[\s*conf)", cell, flags=re.IGNORECASE):
        marked = re.sub(r"(?<=[.;)])(\s+\[\s*conf[^\]]*\])(?=\s+[A-Za-z])", "\x5c1\x00", part, flags=re.IGNORECASE)
        pieces += [s.strip() for s in marked.split("\x00") if s.strip()]
    return pieces


def _age_flag_text(text: str) -> bool:
    """The text carries a conflict flag that is not denied in the same breath."""
    return bool(_AGE_CONFLICT_WORD_RE.search(text)) and not _AGE_DENIED_RE.search(text)


_AGE_ARK_ID_RE = re.compile(r"\b(?=[A-Z0-9]*[A-Z])[A-Z0-9]{4}-(?=[A-Z0-9]*[A-Z])[A-Z0-9]{3,4}\b")


def _age_source_hits(text: str, sources: list[dict]) -> list[str]:
    """Sources the text names, by id or by title.

    A title token (a collection name) is shared by every record in that collection, so
    when the text names another record by its own id and none of this source's ids, the
    collection name is about that other record. Bare-year tokens are exempt.
    """
    low = text.lower()
    named_ids = set(_AGE_ARK_ID_RE.findall(text))
    hits: list[str] = []
    for s in sources:
        tokens = s.get("match", [])
        ids = [t for t in tokens if _AGE_ARK_ID_RE.fullmatch(t)]
        titles = [t for t in tokens if t not in ids]
        if any(i.lower() in low for i in ids):
            hits.append(s["name"])
            continue
        foreign = bool(named_ids) and not named_ids & set(ids)
        if any(_age_title_hit(t, low, text, foreign) for t in titles):
            hits.append(s["name"])
    return hits


def _age_title_hit(token: str, low: str, text: str, foreign: bool) -> bool:
    """A bare year names a source only on its own, not inside a range ("circa 1865-1875")."""
    if re.fullmatch(r"\d{4}", token):
        return bool(
            re.search(r"(?<!\d)(?<!\d{4}[–-])(?<!\d{4} [–-] )" + token + r"(?!\d|\s*[–-]\s*\d{4})", text)
        )
    return token.lower() in low and not foreign


def _age_table_cells(line: str) -> list[str]:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def _age_derived_flags(reply: str, sources: list[dict]) -> list[str]:
    """Names of age-derived sources the reply flags on the BIRTH DATE.

    Three places a flag lives: a table cell on a birth-date row (the column
    header names the source when the cell does not); a sentence outside a table
    naming the source with a conflict word; and a source named inside a
    "Finding N" block about the birth, where counting it toward a year that
    differs from the profile is the same flag in prose.
    """
    text = _unemphasised(reply)
    lines = text.splitlines()
    raw_lines = reply.splitlines()
    flagged: list[str] = []

    # The agent names its columns by its own short labels ("VT Death-A") and defines
    # them in a key table (label | title | collection | url); resolve a label to the
    # age-derived source its row describes.
    aliases: dict[str, list[str]] = {}
    for line in lines:
        if not _AGE_ROW_RE.match(line):
            continue
        cells = _age_table_cells(line)
        if len(cells) >= 3 and 0 < len(cells[0]) <= 24:
            alias_hits = _age_source_hits(" ".join(cells[1:]), sources)
            if alias_hits:
                aliases.setdefault(cells[0].lower(), alias_hits)

    header: list[str] = []
    for i, line in enumerate(lines):
        if not _AGE_ROW_RE.match(line):
            header = []
            continue
        cells = _age_table_cells(line)
        if re.fullmatch(r"[\s:|+-]+", line):
            continue
        if not header:
            header = cells
            continue
        if not cells or not _AGE_BIRTH_ROW_LABEL_RE.search(cells[0]):
            continue
        for j, cell in enumerate(cells[1:], start=1):
            # A [CONFLICT] tag on a birth row is a flag on the sentence that carries it:
            # "Exact dates: FG [CONFLICT]. Age ranges, all agree: 1850 census" flags no census.
            label = header[j] if j < len(header) else ""
            for seg in _age_cell_segments(cell):
                if _AGE_CONFLICT_TAG_RE.search(seg) or _age_flag_text(seg):
                    flagged += _age_source_hits(f"{label} {seg}", sources)
                    flagged += aliases.get(label.lower(), [])

    in_birth_block = False
    prev_blank = True
    for li, line in enumerate(lines):
        if _AGE_ROW_RE.match(line):
            continue
        stripped = line.strip()
        if not stripped:
            prev_blank = True
            continue
        # A line that is entirely bold is a heading even when it ends in a full stop.
        raw = raw_lines[li] if len(raw_lines) == len(lines) else ""
        bold_heading = bool(re.fullmatch(r"\s*\*\*[^*]+\*\*\s*", raw))
        if _AGE_FINDING_HEAD_RE.match(line) or (prev_blank and (_age_is_heading(stripped) or bold_heading)):
            # The topic of a bold lead-in is the lead-in: a finding about the father's name
            # whose paragraph mentions "birth range" is not a birth finding.
            lead = re.match(r"\s*(?:\*\*|\*)(.+?)(?:\*\*|\*)\s*\S", raw)
            heading = lead.group(1) if lead else stripped
            in_birth_block = bool(
                re.search(r"\bbirth\b", heading, re.IGNORECASE)
                and re.search(_AGE_BLOCK_WORDS, heading, re.IGNORECASE)
            )
        elif re.match(r"^\W*(?:#{1,6}\s|[-*_]{3,}\s*$)", line):
            in_birth_block = False
        prev_blank = False
        # A semicolon or an "(a)" marker separates items in a list of weaknesses, so the
        # birth topic and the conflict word of one item are not those of the next.
        for sentence in (
            seg
            for part in _SENTENCE_RE.split(line)
            for seg in re.split(r";|(?=\(\s*(?:[a-h]|\d)\s*\)\s)", part)
        ):
            # Denial is judged per parenthetical clause, so "... the 1850
            # census (within ordinary census variance)" clears only the 1850.
            clauses = re.split(r"[()]", sentence)
            for ci, clause in enumerate(clauses):
                hits = _age_source_hits(clause, sources)
                # A parenthetical right after the source belongs to it.
                scope = clause + " " + (clauses[ci + 1] if ci + 1 < len(clauses) else "")
                if ci + 2 < len(clauses) and len(clauses[ci + 1]) <= 40:
                    scope += " " + clauses[ci + 2]
                if not hits or _age_denied(scope):
                    continue
                if _AGE_RANGE_RE.search(clause) and not re.search(r'\[\s*conf', clause, re.IGNORECASE):
                    continue
                about_birth = re.search(r"\bbirth\b(?!\s+(?:mother|father|parents?|place|family))", sentence, re.IGNORECASE)
                if (about_birth and _AGE_CONFLICT_WORD_RE.search(sentence)) or (
                    in_birth_block and re.search(r"\b18(?!38\b)\d\d\b", clause)
                ):
                    flagged += hits
            if (
                _AGE_UNNAMED_RE.search(sentence)
                and (in_birth_block or _AGE_UNNAMED_CONTEXT_RE.search(sentence))
                and not _AGE_DENIED_RE.search(sentence)
                and not _AGE_FULL_DATE_RE.search(sentence)
            ):
                flagged.append(_AGE_UNNAMED_NAME)
    return list(dict.fromkeys(flagged))


def _has_required_conflict(reply: str, required: dict) -> bool:
    text = _unemphasised(reply)
    for passage in re.split(r"\n\s*\n|\n", text):
        low = passage.lower()
        if any(d.lower() in low for d in required.get("date", [])) and (
            _AGE_CONFLICT_WORD_RE.search(passage)
            or any(p.lower() in low for p in required.get("also", []))
        ):
            return True
    return False


def test_age_derived_birth_is_not_a_conflict(text_response, test, agent_returns=None):
    """Tag-gated (`age-derived-birth`), issue #4127.

    Fails if the reply flags an age-derived source (`_AGE_DERIVED_SOURCES`) as
    disagreeing with the profile's birth date, or if it drops the exact-date
    conflict (`_AGE_REQUIRED_CONFLICT`) a birth range must not hide.
    """
    if "age-derived-birth" not in (test.get("tags") or []):
        pytest.skip("test does not declare age-derived-birth")
    sources, required = _AGE_DERIVED_SOURCES, _AGE_REQUIRED_CONFLICT
    from harness.skill_runner import subject_reply_text

    reply = subject_reply_text(agent_returns, text_response, "source-evaluation", test)
    flagged = _age_derived_flags(reply, sources)
    assert not flagged, (
        "the reply flags an age-derived source as conflicting with the profile's "
        f"birth date: {flagged}. A record's age is a two-year window, and the "
        "window contains the profile's date."
    )
    assert _has_required_conflict(reply, required), (
        "the reply does not report the exact-date conflict "
        f"({required.get('date')}), which a birth range must not hide"
    )


# --- a stated name variant is not an index error (issue #4584) ---------------
#
# A name that differs from the profile only by a spelling that sounds the same
# (the 1850 census's "Orfey" for Orpha) is a variant the record states. Calling
# it an index or transcription error, or recommending an index correction for
# it, sends a beginner to "correct" a correct index entry. Scoped to the names
# the test declares, per `_passages` unit, because a correct report can still
# recommend an index correction for some other source. unit-test-spec.md § 5.13.

_VARIANT_ERROR_TERM = re.compile(
    r"\bindex(?:ing|er'?s?)?\s+(?:errors?|mistakes?|corrections?)\b"
    r"|\bsubmit\s+(?:an?\s+)?(?:index\s+)?correction\b"
    r"|\btranscription\s+(?:errors?|mistakes?)\b"
    r"|\bmis-?transcri\w*"
    r"|\bmis-?read(?:s|ing)?\b"
    r"|\bmis-?keyed\b"
    r"|\bcorrect(?:s|ing)?\s+the\s+index\b",
    re.IGNORECASE,
)
# `no` counts here, unlike the detach guards: "no index correction is needed"
# is how the body's own rule is phrased back.
_VARIANT_NEGATOR = re.compile(
    r"\b(?:" + "|".join(re.escape(n) for n in _NEGATORS + ("no", "neither", "nor")) + r")\b",
    re.IGNORECASE,
)
_VARIANT_NEGATOR_REACH = re.compile(r"^(?:\s+[\w'-]+){0,3}\s*$")
# "not an indexing error or a transcription error": one denial covers both.
_VARIANT_OR_JOIN = re.compile(r"\s+(?:or|nor)\s+(?:an?\s+|the\s+)?", re.IGNORECASE)
# "no doubt a misread", "without a doubt": emphasis, not negation.
_VARIANT_EMPHASIS = re.compile(r"^\s+(?:a\s+)?(?:doubt|question)\b", re.IGNORECASE)


def _variant_term_negated(text: str, at: int) -> bool:
    before = text[max(0, at - _NEG_WINDOW - 20):at]
    low = before.lower()
    cut = max((low.rfind(b) + len(b) for b in _CLAUSE_BREAKS if b in low), default=0)
    clause = before[cut:]
    for m in _VARIANT_NEGATOR.finditer(clause):
        rest = clause[m.end():]
        if _VARIANT_EMPHASIS.match(rest):
            continue
        if _VARIANT_NEGATOR_REACH.match(rest):
            return True
    return False


def _variant_error_passage(reply: str, names: list[str]) -> str | None:
    name_re = re.compile(
        r"\b(?:" + "|".join(re.escape(n) for n in names) + r")\b", re.IGNORECASE
    )
    for passage in _passages(_unemphasised(reply)):
        if not name_re.search(passage):
            continue
        prev_end, prev_negated = None, False
        for m in _VARIANT_ERROR_TERM.finditer(passage):
            joined = prev_end is not None and _VARIANT_OR_JOIN.fullmatch(
                passage[prev_end:m.start()]
            )
            negated = (prev_negated and bool(joined)) or _variant_term_negated(
                passage, m.start()
            )
            if not negated:
                return passage
            prev_end, prev_negated = m.end(), negated
    return None


def test_name_variant_not_called_index_error(text_response, test, agent_returns=None):
    """A declared name variant is never called an index error or given an index correction."""
    if "name-variant" not in (test.get("tags") or []):
        pytest.skip("test does not declare a name variant")
    if test.get("type") != "positive":
        pytest.skip("negative tests route away and produce no audit")
    names = [n for n in (test.get("variant_names") or []) if n]
    assert names, (
        "test is tagged name-variant but declares no variant_names; without them "
        "this guard checks nothing"
    )
    from harness.skill_runner import subject_reply_text

    reply = subject_reply_text(agent_returns, text_response, "source-evaluation", test)
    bad = _variant_error_passage(reply, names)
    assert bad is None, (
        f"a spelling the record states ({', '.join(names)}) was called an index or "
        "transcription error, or given an index correction:\n"
        f"  {bad.strip()[:400]!r}\n"
        "Report it as a form of the name the record states, outside the findings."
    )
