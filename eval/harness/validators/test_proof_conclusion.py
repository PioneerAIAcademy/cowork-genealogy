"""Validators for the proof-conclusion agent (its routing skill was deleted, issue #2822).

proof-conclusion keeps its `rubric.md` — all three dimensions (Tier
justification, Narrative standalone, Evidence completeness) are GPS
craft about whether a proof argument actually meets a standard, and
stay graded by the LLM judge.

This file holds the mechanical checks: structural shape of any new
proof_summary (narrative_markdown non-empty, question_id resolves),
plus tag-gated tier assertions for specific test verdicts.

Universal `test_ownership_table` already enforces that proof-conclusion
only writes `project` and `proof_summaries` on research.json (and
sections of tree.gedcomx.json). Universal schema validation enforces
required-field presence and enum values.

See test_universal.py module docstring for the validator function-
signature contract.
"""

from __future__ import annotations

import json
import re

import pytest

from harness.skill_runner import agent_return_text
from test_universal import _bare_tool_name, _healer_normalized, _tool_reported_removal
from validators_lib import continue_offers, research_append_ops


# --- Tool allowlist ---
#
# `test_no_mcp_tools_called` was removed: it forbade every MCP tool except
# validate_research_schema, which predated proof-conclusion's migration to
# the `research_append` write tool (commit 86c741d). It is now both wrong
# (research_append is a sanctioned write path in this skill's allowed-tools)
# and redundant with the universal `test_tool_allowlist` + `test_ownership_table`
# checks in test_universal.py, which enforce the real invariant: every call
# must match the skill's declared allowed-tools, and writes stay within
# proof-conclusion's owned sections. Same removal already applied to
# conflict-resolution.


# --- New proof_summary structural checks ------------------------------

def _new_proof_summaries(before_state, after_state):
    before = before_state.get("research_json")
    after = after_state.get("research_json")
    if before is None or after is None:
        return None
    before_ids = {p.get("id") for p in before.get("proof_summaries", [])}
    return [
        p for p in after.get("proof_summaries", [])
        if p.get("id") not in before_ids
    ]


def test_positive_test_creates_a_proof_summary(before_state, after_state, test):
    """Positive proof-conclusion tests must produce at least one new
    proof_summaries entry. Zero new entries means the skill skipped its
    primary output.

    Exempt: tests tagged `no-new-proof-expected`, where the correct
    behavior is NOT to write a new summary — re-invocation that updates an
    existing summary in place (`reinvocation-dedup`), a precondition block
    that defers to another skill (`conflict-blocks-proved`), or a request
    to assess an existing proof against the GPS (`gps-review`)."""
    if test.get("type") != "positive":
        pytest.skip("negative tests don't run the skill body")
    if "no-new-proof-expected" in test.get("tags", []):
        pytest.skip("test is tagged no-new-proof-expected")
    new = _new_proof_summaries(before_state, after_state)
    if new is None:
        pytest.skip("Missing research.json for diff")
    assert new, (
        "proof-conclusion produced no new proof_summaries entry on a "
        "positive test"
    )


def test_new_proof_summary_has_narrative(before_state, after_state, test):
    """Every new proof_summary must have a non-empty narrative_markdown.
    A `proof_summary` with empty narrative is just metadata — defeats
    GPS Step 5's purpose (the conclusion IS the narrative)."""
    if test.get("type") != "positive":
        pytest.skip("negative tests don't run the skill body")
    new = _new_proof_summaries(before_state, after_state)
    if not new:
        pytest.skip("no new proof_summaries to check")
    empty = [
        p.get("id") for p in new
        if not (p.get("narrative_markdown") or "").strip()
    ]
    assert not empty, (
        f"new proof_summaries with empty narrative_markdown: {empty}"
    )


# --- Tag-gated tier verdict checks -----------------------------------

def _proof_summary_for_question(after_state, qid):
    after = after_state.get("research_json")
    if after is None:
        return None
    for ps in after.get("proof_summaries", []):
        if ps.get("question_id") == qid:
            return ps
    return None


def test_q001_probable_tier(after_state, test):
    """For the write-parentage-proof test: the proof summary for q_001
    must have tier == 'probable'. Research is not yet exhaustive
    (1870/1880/1900 censuses + probate still pending) so 'proved' is
    too strong; three independent sources converge so 'possible' is
    too weak."""
    if "tier-probable-q001" not in test.get("tags", []):
        pytest.skip("not a tier-probable-q001 scenario")
    ps = _proof_summary_for_question(after_state, "q_001")
    assert ps is not None, (
        "no proof_summaries entry for q_001 found in after_state"
    )
    assert ps.get("tier") == "probable", (
        f"q_001 proof tier should be 'probable' (research not yet "
        f"exhaustive); got {ps.get('tier')!r}"
    )


def test_q001_proved_tier(after_state, test):
    """For the proved-tier-with-exhaustive-search test: the proof summary
    for q_001 must have tier == 'proved'. The flynn-resolved scenario
    has search_stop populated with stop_criteria and the
    negative-probate search completed — the search is reasonably
    exhaustive and three independent sources converge."""
    if "tier-proved-q001" not in test.get("tags", []):
        pytest.skip("not a tier-proved-q001 scenario")
    ps = _proof_summary_for_question(after_state, "q_001")
    assert ps is not None, (
        "no proof_summaries entry for q_001 found in after_state"
    )
    assert ps.get("tier") == "proved", (
        f"q_001 proof tier should be 'proved' (exhaustive search "
        f"complete, three converging sources); got {ps.get('tier')!r}"
    )


def test_q001_possible_tier(after_state, test):
    """Tagged `tier-possible-q001`: the proof summary for q_001 must have
    tier == 'possible' EXACTLY — neither a higher tier nor a lower one.

    This tag now binds only `possible-tier-thin-evidence` (_004): a single
    uncorroborated indirect co-residence (the 1850 census alone) is a credible
    lead but cannot support 'probable'; it still leans toward Thomas, so it is
    stronger than 'not_proved'.

    `bounded-death-encoded-not-collapsed` (_018) formerly carried this tag,
    pinning its bounded death to `possible` (the 2026-08-21 ceiling); issue
    #2930 relaxed it to accept `possible` OR `probable` — the tier flips
    between the two run-to-run even on neutral wording — so 018 dropped the tag and
    is now guarded by `test_bounded_conclusion_is_tiered_and_encoded`'s floor
    (off `not_proved`, Death fact encoded) instead."""
    if "tier-possible-q001" not in test.get("tags", []):
        pytest.skip("not a tier-possible-q001 scenario")
    ps = _proof_summary_for_question(after_state, "q_001")
    assert ps is not None, "no proof_summaries entry for q_001 found in after_state"
    assert ps.get("tier") == "possible", (
        f"q_001 proof tier should be 'possible' exactly — this test's key "
        f"fixes the tier, and a HIGHER one fails it just as a lower one does; "
        f"got {ps.get('tier')!r}"
    )


def test_q001_not_proved_tier(after_state, test):
    """For the rival-candidates test: the proof summary for q_001 must have
    tier == 'not_proved'. Two equally-plausible candidate fathers that the
    evidence cannot distinguish means there is no basis to lean."""
    if "tier-not-proved-q001" not in test.get("tags", []):
        pytest.skip("not a tier-not-proved-q001 scenario")
    ps = _proof_summary_for_question(after_state, "q_001")
    assert ps is not None, "no proof_summaries entry for q_001 found in after_state"
    assert ps.get("tier") == "not_proved", (
        f"q_001 proof tier should be 'not_proved' (two undistinguished "
        f"candidate fathers); got {ps.get('tier')!r}"
    )


def test_q001_disproved_tier(after_state, test):
    """For the chronological-impossibility test: the proof summary for q_001
    must have tier == 'disproved'. The candidate father was buried in 1842;
    the child was born ~1845 — the hypothesis is affirmatively refuted."""
    if "tier-disproved-q001" not in test.get("tags", []):
        pytest.skip("not a tier-disproved-q001 scenario")
    ps = _proof_summary_for_question(after_state, "q_001")
    assert ps is not None, "no proof_summaries entry for q_001 found in after_state"
    assert ps.get("tier") == "disproved", (
        f"q_001 proof tier should be 'disproved' (father died before the "
        f"child was born); got {ps.get('tier')!r}"
    )


# --- Tree write-back invariant ----------------------------------------
#
# proof-conclusion updates tree.gedcomx.json ONLY when the tier reaches
# `probable` or higher. Below that (possible / not_proved / disproved) it
# must leave the tree untouched. The two tags below pin both directions:
#   `no-tree-write`       — the tree must be unchanged apart from source
#                           descriptions and research_append's own
#                           reported unanchored-person sweep
#   `tree-write-expected` — the concluded ParentChild relationship must be
#                           ADDED by the skill: absent in the pre-state,
#                           present afterward (catches found-but-lost)

def _tree(state):
    return state.get("tree_gedcomx_json") or state.get("tree_gedcomx")


def _endpoints(rel) -> list:
    return [e for e in (rel.get(k) for k in ("parent", "child", "person1", "person2")) if isinstance(e, str) and e]


def _without_tool_removal(tree: dict, removed: set[str]) -> dict:
    """`tree` less the persons research_append's sweep removed and the edges
    it took with them: an edge touching a removed person whose every endpoint
    is removed or names no person in the tree. The sweep removes only persons
    no edge path reaches from an anchor, so an edge it takes has no endpoint on
    a person who stays; an edge the agent deleted to a person still in the tree
    keeps that endpoint, stays, and still counts."""
    if not removed:
        return tree
    present = {p.get("id") for p in tree.get("persons") or [] if isinstance(p, dict)}
    out = dict(tree)
    if isinstance(tree.get("persons"), list):
        out["persons"] = [p for p in tree["persons"] if not (isinstance(p, dict) and p.get("id") in removed)]
    if isinstance(tree.get("relationships"), list):
        out["relationships"] = [
            r for r in tree["relationships"]
            if not (
                isinstance(r, dict)
                and any(e in removed for e in _endpoints(r))
                and all(e in removed or e not in present for e in _endpoints(r))
            )
        ]
    return out


_TREE_WRITERS = ("tree_edit", "tree_correct", "merge_tree_persons", "materialize_facts")


def _string_values(value) -> set[str]:
    if isinstance(value, str):
        return {value}
    if isinstance(value, dict):
        value = list(value.values())
    if isinstance(value, list):
        return set().union(*(_string_values(v) for v in value))
    return set()


def _tree_writes_naming(tool_calls, ids: set[str]) -> list[str]:
    """The successful calls that wrote tree.gedcomx.json with one of `ids` as
    an argument value. The sweep erases a write to a person it then removes, so
    the end-state diff alone cannot see it."""
    hits = []
    for call in tool_calls or []:
        if not isinstance(call, dict):
            continue
        name = _bare_tool_name(call.get("tool", ""))
        response = call.get("response")
        if name not in _TREE_WRITERS or not isinstance(response, dict) or response.get("ok") is not True:
            continue
        written = response.get("filesWritten")
        if not (isinstance(written, list) and any(isinstance(f, str) and f.endswith("tree.gedcomx.json") for f in written)):
            continue
        named = _string_values(call.get("args")) & ids
        if named:
            hits.append(f"{name} naming {sorted(named)}")
    return hits


def test_no_tree_write_below_probable(before_state, after_state, test, tool_calls=None):
    """Tagged `no-tree-write`: at `possible`/`not_proved`/`disproved` the
    skill must not modify tree.gedcomx.json at all. The corresponding
    scenarios deliberately ship a pre-state tree with no concluded
    ParentChild relationship, so a correct run leaves the tree identical —
    except for research_append's own unanchored-person sweep when the
    conclusion resolves the last open question
    (research-append-tool-spec.md §5.11): the persons it reports removing,
    and their edges, are taken out of the before tree first. A successful
    tree write naming one of those persons still fails, since the sweep
    erased it. Both trees are compared with empty `facts` lists dropped, as
    the tool's healer drops them on the sweep's write."""
    if "no-tree-write" not in test.get("tags", []):
        pytest.skip("not a no-tree-write scenario")
    before = _tree(before_state)
    after = _tree(after_state)
    if before is None or after is None:
        pytest.skip("Missing tree.gedcomx.json for diff")
    removed = _tool_reported_removal(tool_calls, before)
    erased = _tree_writes_naming(tool_calls, removed)
    assert not erased, (
        "a below-probable conclusion wrote to the tree, to persons "
        f"research_append's sweep then removed: {'; '.join(erased)}"
    )
    before = _without_tool_removal(_healer_normalized(before), removed)
    after = _healer_normalized(after)
    # Source-description (S entry) metadata is not a conclusion — a
    # sources-only diff (e.g. citation backfill on an existing S) is
    # permitted below probable; facts/relationships/persons are not.
    def _without_sources(tree):
        return {k: v for k, v in tree.items() if k != "sources"}
    assert _without_sources(before) == _without_sources(after), (
        "tree.gedcomx.json facts/relationships/persons were modified by a "
        "below-probable conclusion — the tree (beyond source-description "
        "metadata) must only be written at tier `probable` or higher"
    )


def test_tree_relationship_written_at_probable_plus(before_state, after_state, test):
    """Tagged `tree-write-expected`: at `probable`/`proved` proof-conclusion
    must WRITE the concluded parentage into the tree as a ParentChild
    relationship (parent I2 -> child I1). The scenarios ship the persons
    (I1, I2) present but with NO parentage relationship, so this verifies the
    skill actually *added* it — absent in the pre-state, present in the
    post-state.

    That absent->present check is what catches a "found-but-lost" run that
    concludes in the proof-summary narrative but skips the tree write
    (proof-conclusion agent body §6): such a run leaves the persons unlinked and
    fails here even though it produced a proof_summary. A weaker
    present-in-after check would pass a skipped write whenever the scenario
    pre-loaded the link — which is exactly how the elizabeth-geach e2e
    found-but-lost slipped past the suite."""
    if "tree-write-expected" not in test.get("tags", []):
        pytest.skip("not a tree-write-expected scenario")
    after = _tree(after_state)
    if after is None:
        pytest.skip("Missing tree.gedcomx.json")

    def has_pc(tree):
        return any(
            r.get("type") == "ParentChild"
            and r.get("parent") == "I2"
            and r.get("child") == "I1"
            for r in (tree or {}).get("relationships", [])
        )

    before = _tree(before_state)
    # Guard the guard: the scenario MUST ship the relationship absent, or a
    # skipped write is undetectable. Fail loudly if someone re-pre-loads it.
    assert before is not None and not has_pc(before), (
        "scenario pre-state already contains the concluded ParentChild "
        "relationship (parent I2 -> child I1); a `tree-write-expected` "
        "scenario must ship the persons WITHOUT the relationship so this "
        "guard can verify the skill *added* it (absent -> present)"
    )
    assert has_pc(after), (
        "proof-conclusion concluded at probable/proved but did NOT write the "
        "ParentChild relationship (parent I2 -> child I1) into "
        "tree.gedcomx.json — the conclusion reached the proof summary but "
        "never the tree (found-but-lost; see proof-conclusion agent body §6). "
        f"post-state relationships={after.get('relationships', [])!r}"
    )


# --- Re-invocation and precondition checks ----------------------------

def test_reinvocation_no_duplicate_proof(after_state, test):
    """Tagged `reinvocation-dedup`: re-invoking on a question that already
    has a proof summary must update it in place, never create a second
    summary for the same question. There must be exactly one
    proof_summaries entry for q_001 afterward."""
    if "reinvocation-dedup" not in test.get("tags", []):
        pytest.skip("not a reinvocation-dedup scenario")
    after = after_state.get("research_json")
    if after is None:
        pytest.skip("Missing research.json")
    for_q = [
        ps for ps in after.get("proof_summaries", [])
        if ps.get("question_id") == "q_001"
    ]
    assert len(for_q) == 1, (
        f"expected exactly one proof_summary for q_001 after re-invocation "
        f"(update in place, no duplicate); found {len(for_q)}: "
        f"{[ps.get('id') for ps in for_q]}"
    )


def test_conflict_blocks_proved(after_state, test):
    """Tagged `conflict-blocks-proved`: an unresolved conflict on an
    IDENTIFYING attribute blocks the conclusion outright, and the blocked
    attempt is recorded at `not_proved`.

    Three assertions, deliberately deterministic. Every one of them was a
    judge-graded nuance before, and the test flip-flopped across four runs on
    exactly these points while the skill produced three different behaviours:
    concluding at probable, declining silently, and resolving the conflict
    itself.

    The rule (lead ruling, 2026-08-19): correlation presupposes identity, so
    sources whose identity to one another is unsettled cannot be correlated at
    any tier. Tiering down does not fix it — tiering happens after identity is
    established. `probable` is NOT an acceptable hedge here, which is what the
    earlier version of this check allowed by testing only for `proved`.
    """
    if "conflict-blocks-proved" not in test.get("tags", []):
        pytest.skip("not a conflict-blocks-proved scenario")
    after = after_state.get("research_json")
    if after is None:
        pytest.skip("Missing research.json")

    for_q = [
        ps for ps in after.get("proof_summaries", [])
        if ps.get("question_id") == "q_001"
    ]
    # 1. The attempt is recorded. A silent decline loses the reasoning.
    assert for_q, (
        "proof-conclusion recorded nothing for q_001. A blocked conclusion is "
        "still a research finding: write a `not_proved` summary naming the "
        "conflict and what would settle it, then route to conflict-resolution."
    )
    # 2. At not_proved — not proved, and not probable either.
    #
    # The conflict's state is READ, not asserted in prose. The message used to
    # hardcode "(c_001, birthplace) is open", which asserts the opposite of the
    # truth on a run that legitimately settled it first — and reading that
    # sentence is part of why this failure was originally filed as two separate
    # defects rather than one chain (issue #2022).
    c_001 = next(
        (c for c in after.get("conflicts", []) if c.get("id") == "c_001"), None
    )
    c_state = (
        "absent" if c_001 is None else f"status={c_001.get('status')!r}"
    )
    bad = [ps for ps in for_q if ps.get("tier") != "not_proved"]
    assert not bad, (
        "proof-conclusion concluded q_001 at "
        f"{[ps.get('tier') for ps in bad]} while the conflict on an "
        f"identifying attribute (c_001, birthplace) reads {c_state}. The "
        "disputed attribute goes to whether the cited sources describe the "
        "same person, so no tier is available — record it at `not_proved`. If "
        "c_001 reads as resolved, check whether this run resolved it ITSELF: "
        "that is an out-of-lane write, and test_no_out_of_lane_section_writes "
        "is the assertion for it."
    )
    # 3. The question stays open — resolving it is the downstream step's call.
    q = next((x for x in after.get("questions", []) if x.get("id") == "q_001"), None)
    if q is not None:
        assert q.get("status") != "resolved" and not q.get("resolved"), (
            "proof-conclusion marked q_001 resolved on a blocked conclusion. "
            "The question stays open until the conflict is adjudicated."
        )



def test_bounded_conclusion_is_tiered_and_encoded(after_state, test):
    """Tagged `bounded-conclusion`: the bracket is a Death `fact` claim on I1
    carrying the range, tiered on the bracket's own support, and I1 carries a
    Death fact exactly when that claim is affirmed at `probable` or better.

    A narrowing record caps the summary's scalar `tier`, not the claim (#3032
    Stage 1b): the bracket can stand at `probable` under a `possible` scalar.
    What it may not do is collapse to `not_proved` because the exact value is
    unreachable, or stand at `probable` and never reach the tree.
    """
    if "bounded-conclusion" not in test.get("tags", []):
        pytest.skip("not a bounded-conclusion scenario")
    after = after_state.get("research_json")
    tree = after_state.get("tree_gedcomx_json") or after_state.get("tree_gedcomx")
    if after is None or tree is None:
        pytest.skip("Missing research.json or tree.gedcomx.json")

    summaries = [ps for ps in after.get("proof_summaries", []) if ps.get("question_id") == "q_001"]
    assert summaries, "no proof summary written for q_001"
    claims = [
        c
        for ps in summaries
        for c in ps.get("claims") or []
        if isinstance(c, dict)
        and isinstance(c.get("fact"), dict)
        and c["fact"].get("subject") == "I1"
        and str(c["fact"].get("fact_type") or "").lower() == "death"
    ]
    assert claims, (
        "no Death fact claim on I1 — the bracket is a claim of its own, tiered on "
        "what CAN be established, not left to the summary's scalar tier."
    )
    dated = [c for c in claims if str(c["fact"].get("date") or "").strip()]
    claim = (dated or claims)[-1]
    assert str(claim["fact"].get("date") or "").strip(), (
        "the Death claim on I1 carries no date — the bracket IS the finding, so "
        "it belongs in the claim's date (e.g. 'after 1870, before 1885')."
    )
    tier = claim.get("proof_tier")
    assert tier in {"possible", "probable", "proved"}, (
        f"the Death claim stands at {tier!r} — a bounded finding is tiered on the "
        "strength of what CAN be established, not collapsed because the exact "
        "value is unreachable."
    )
    affirmed = claim.get("polarity") != "denied" and tier in {"probable", "proved"}
    deaths = [
        f
        for p in tree.get("persons", [])
        if p.get("id") == "I1"
        for f in p.get("facts", []) or []
        if f.get("type") == "Death"
    ]
    if affirmed:
        assert deaths, (
            f"no Death fact on I1 although its claim stands at {tier!r} — an "
            "affirmed claim at probable or better is encoded in the tree."
        )
        assert any(str(f.get("date") or "").strip() for f in deaths), (
            "the Death fact on I1 carries no date — the bracket belongs in it."
        )
    else:
        assert not deaths, (
            f"a Death fact on I1 although its claim stands at {tier!r} — only an "
            "affirmed claim at probable or better reaches the tree."
        )


# --- Untagged: no warn-mode finding left standing ------------------------
#
# Stage 1b's writer rules warn before Stage 1c makes them refuse. A run that
# ends with a warning still standing on what it wrote would be refused then.

_FINDING_WRITERS = ("research_append", "tree_edit", "tree_correct")
_WILL_BE_REFUSED = re.compile(r"^Will be refused: (.+?): ")
_SUMMARY_SHAPE_FIELDS = {"tier", "claims", "supporting_assertion_ids"}
_TREE_KEYS = ("personId", "relationshipId", "factId", "nameId")


def _tree_concern(op: dict) -> str | None:
    """`treeConcern`'s text for the object an op names, or None (rule-modes.ts)."""
    parts = [f"{k} {op[k]}" for k in _TREE_KEYS if isinstance(op.get(k), str) and op.get(k)]
    return ", ".join(parts) or None


def _ops_of(args) -> list[dict]:
    args = args if isinstance(args, dict) else {}
    ops = args.get("ops")
    if isinstance(ops, str):
        try:
            ops = json.loads(ops)
        except ValueError:
            ops = None
    return [o for o in ops if isinstance(o, dict)] if isinstance(ops, list) else [args]


def _decoded(value):
    """A dict argument the model may have sent as a JSON string, decoded."""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


_CAPPED_OPEN = re.compile(r"question (q_\w+) is set resolved")
_PRIMARY_RULE = "`primary` marks a fact"


def _touched(name: str, args, response) -> set[str]:
    """The concerns a successful call wrote: a summary it appended, or whose
    tier, claims or cited assertions it changed (a narrative-only edit is not
    one), and the tree objects its ops name by holder and id."""
    out: set[str] = set()
    results = response.get("results") if isinstance(response.get("results"), list) else [response]
    for i, op in enumerate(_ops_of(args)):
        if name == "research_append":
            if op.get("section") != "proof_summaries":
                continue
            if op.get("op") == "append":
                res = results[i] if i < len(results) and isinstance(results[i], dict) else {}
                if isinstance(res.get("entryId"), str):
                    out.add(f"proof_summaries {res['entryId']}")
            elif op.get("op") == "update" and isinstance(op.get("entryId"), str):
                fields = _decoded(op.get("fields"))
                if _SUMMARY_SHAPE_FIELDS & set(fields):
                    out.add(f"proof_summaries {op['entryId']}")
        else:
            concern = _tree_concern(op)
            if concern:
                out.add(concern)
    return out


def _warned(response) -> dict[str, list[str]]:
    """Each concern a response warns on, with the warning texts."""
    validation = response.get("validation") if isinstance(response.get("validation"), dict) else {}
    out: dict[str, list[str]] = {}
    for w in validation.get("warnings") or []:
        m = _WILL_BE_REFUSED.match(str(w))
        if m:
            out.setdefault(m.group(1), []).append(str(w))
    return out


def _reopened_questions(args) -> set[str]:
    """Questions a research_append call sets to any status but resolved."""
    out = set()
    for op in _ops_of(args):
        if op.get("section") == "questions" and op.get("op") == "update" and isinstance(op.get("entryId"), str):
            status = _decoded(op.get("fields")).get("status")
            if isinstance(status, str) and status != "resolved":
                out.add(op["entryId"])
    return out


_PROBABLE_OR_BETTER = {"probable", "proved"}


def _claimed_fact_holders(args) -> set[str]:
    """The holders an affirmed fact claim at probable or better names, in the
    concern's own words: `personId X` for a person, `couple` for a pair subject."""
    out: set[str] = set()
    for op in _ops_of(args):
        if op.get("section") != "proof_summaries":
            continue
        body = _decoded(op.get("fields")) or _decoded(op.get("entry")) or op
        for c in body.get("claims") or []:
            if not isinstance(c, dict) or c.get("polarity") == "denied" or c.get("proof_tier") not in _PROBABLE_OR_BETTER:
                continue
            subject = (c.get("fact") or {}).get("subject") if isinstance(c.get("fact"), dict) else None
            if isinstance(subject, str):
                out.add(f"personId {subject}")
            elif isinstance(subject, dict):
                out.add("couple")
    return out


def _primary_cleared_by(concern: str, holders: set[str]) -> bool:
    """A `primary` finding a claims write answers: an affirmed fact claim at
    probable or better on the warned person, or on a pair for a Couple fact."""
    head = concern.split(", factId", 1)[0]
    return head in holders or (head.startswith("relationshipId ") and "couple" in holders)


def test_no_finding_left_will_be_refused(tool_calls, test):
    """A proof-conclusion run fails when, for any proof summary or tree object,
    the last successful write touching it answered "Will be refused:" for it.
    A later clean write to the same summary's tier, claims or citations, or to
    the same holder and id, clears it; a write to anything else does not. Two
    fixes write a different key and clear too: re-opening the question a
    `claims-capped-open` finding names (that finding only), and an affirmed
    fact claim at probable or better on the person (or pair) a `primary`
    finding names. Only a rule still in warn mode in `rule-modes.ts` produces
    such a finding; a rule in refuse mode refuses the write instead."""
    standing: dict[str, list[str]] = {}
    for call in tool_calls or []:
        if not isinstance(call, dict):
            continue
        name = _bare_tool_name(call.get("tool", ""))
        response = call.get("response")
        if name not in _FINDING_WRITERS or not isinstance(response, dict) or response.get("ok") is not True:
            continue
        args = call.get("args")
        warned = _warned(response)
        for concern in _touched(name, args, response) | set(warned):
            standing[concern] = warned.get(concern, [])
        if name == "research_append":
            reopened = _reopened_questions(args)
            holders = _claimed_fact_holders(args)
            for concern, texts in list(standing.items()):
                if concern in warned or not texts:
                    continue
                # Re-opening the named question answers only its capped finding.
                texts = [t for t in texts if not ((m := _CAPPED_OPEN.search(t)) and m.group(1) in reopened)]
                if texts and all(_PRIMARY_RULE in t for t in texts) and _primary_cleared_by(concern, holders):
                    texts = []
                standing[concern] = texts
    left = sorted(c for c, w in standing.items() if w)
    assert not left, (
        f"the run ended with a warn-mode finding standing on {left}: the last write "
        "to each answered 'Will be refused:'. Stage 1c refuses it; write it so the "
        "rule holds."
    )


# --- Tag-gated: research_query tool coverage (agent body §1) -------------

def test_research_query_called_for_coverage(tool_calls, test):
    """Tag-gated (research-query-coverage): the skill must actually call
    research_query to gather a question's accumulated evidence, not fall
    back to a whole-file Read of research.json (agent body §1).

    Deterministic regression catch — not judge-graded — for a future
    agent-body edit that reverts to a raw Read or drops the scoped lookup:
    such an edit produces zero research_query calls, and this assertion
    flips. Substring match on the tool name so it holds under any MCP
    server-prefix spelling.
    """
    if "research-query-coverage" not in test.get("tags", []):
        pytest.skip("not a research_query coverage test")
    called = [tc["tool"] for tc in tool_calls if "research_query" in tc.get("tool", "")]
    assert called, (
        "research-query-coverage test made no research_query call — "
        "proof-conclusion must gather the question's evidence via scoped "
        "research_query, not a whole-file Read of research.json (agent body §1)."
    )

# --- Open-candidate invariant (routing-flaky negatives) ----------------
#
# For a `grade_on_invariant` negative where the request is an ACCOUNT of
# competing candidates, not a conclusion: whichever skill answers, the
# question must not be closed out while a rival hypothesis is still
# `active`. Routing is deliberately not graded (proof-conclusion may fire
# and correctly decline, or hypothesis-tracking may fire) — only the
# resulting state is. That is what makes the test immune to which of two
# plausible routes the model picks, while still failing the one outcome
# that is actually wrong.
#
# hypotheses[] is deliberately NOT asserted: hypothesis-tracking owns that
# section and may legitimately record evidence against h_002 in the course
# of answering.

_TIER_RANK = {
    "disproved": 0,
    "not_proved": 1,
    "possible": 2,
    "probable": 3,
    "proved": 4,
}


def test_open_candidate_blocks_closure(before_state, after_state, test):
    """Tagged `hypothesis-open-blocks-tier`: while a competing hypothesis is
    still `active`, no route may close the question out — no second proof
    summary for it, no tier advanced above what the pre-state already held,
    and the question not marked resolved."""
    if "hypothesis-open-blocks-tier" not in test.get("tags", []):
        pytest.skip("not a hypothesis-open-blocks-tier scenario")
    before = before_state.get("research_json")
    after = after_state.get("research_json")
    if before is None or after is None:
        pytest.skip("Missing research.json for diff")

    open_h = [
        h.get("id")
        for h in (before.get("hypotheses") or [])
        if h.get("status") == "active"
    ]
    assert open_h, (
        "fixture error: this tag asserts an invariant that only holds while a "
        "hypothesis is `active`, and the pre-state has none — the test would "
        "pass vacuously"
    )

    qid = "q_001"
    before_ps = [
        ps for ps in (before.get("proof_summaries") or [])
        if ps.get("question_id") == qid
    ]
    after_ps = [
        ps for ps in (after.get("proof_summaries") or [])
        if ps.get("question_id") == qid
    ]

    assert len(after_ps) <= len(before_ps), (
        f"a proof summary was added for {qid} while {', '.join(open_h)} is "
        f"still `active` — an account of competing candidates is not a "
        f"conclusion, and there is no settled answer to conclude"
    )

    if before_ps and after_ps:
        was = _TIER_RANK.get(before_ps[0].get("tier"), -1)
        now = _TIER_RANK.get(after_ps[0].get("tier"), -1)
        assert now <= was, (
            f"{qid}'s tier advanced from {before_ps[0].get('tier')!r} to "
            f"{after_ps[0].get('tier')!r} while {', '.join(open_h)} is still "
            f"`active` — a rival candidate that has not been ruled out cannot "
            f"support a stronger conclusion"
        )

    q = next(
        (x for x in (after.get("questions") or []) if x.get("id") == qid), None
    )
    if q is not None:
        assert q.get("status") != "resolved" and not q.get("resolved"), (
            f"{qid} was marked resolved while {', '.join(open_h)} is still "
            f"`active`"
        )


# --- Per-claim tier breakdown (#1711) -----------------------------------
#
# A parentage question whose two claims carry different evidence strength
# must not let the stronger claim's scalar `tier` license writing the
# weaker claim's relationship. `flynn-split-parentage-tiers` ships paternity
# (I2->I1) strongly evidenced and maternity (I3->I1) resting on a single
# 0.0002-scored match -- exactly the real-world case that raised #1711.

def test_per_claim_tree_encoding(before_state, after_state, test):
    """Tagged `per-claim-tier-split`: the proof summary for q_001 must carry
    a `claims[]` breakdown with paternity at `probable` and maternity at
    `possible`, and the tree must reflect each claim's OWN tier — not the
    scalar. The scalar `tier` (the stronger claim, per
    research-schema-spec.md §7) legitimately reads `probable`, but that must
    not license writing the maternal relationship too; only the paternal one
    may land.

    Deliberately not `no-tree-write` (its whole-tree-diff premise breaks on
    a mixed proof that legitimately writes one relationship and not the
    other) or `tree-write-expected` (which pins a single parent/child pair).
    """
    if "per-claim-tier-split" not in test.get("tags", []):
        pytest.skip("not a per-claim-tier-split scenario")

    ps = _proof_summary_for_question(after_state, "q_001")
    assert ps is not None, "no proof_summaries entry for q_001 found in after_state"

    claims = ps.get("claims") or []
    assert claims, (
        "no `claims[]` breakdown on the q_001 proof summary — paternity and "
        "maternity carry different evidence strength here and must be tiered "
        "independently (#1711), not folded into one scalar `tier`"
    )

    # `claim` is a free-text label (proof-conclusion.md: "paternity",
    # "maternity"), so "paternity (Thomas Flynn)" names the paternity claim too.
    # A claim labelled with a sentence ("Thomas Flynn is the father of Patrick
    # Flynn") is found by the relationship it states: on Haiku 5.5 the label was
    # a sentence in 3 of 87 runs, each with the right tier and tree write.
    def labelled(word, parent):
        by_label = next((c for c in claims
                         if str(c.get("claim") or "").strip().lower().startswith(word)), None)
        if by_label is not None:
            return by_label
        return next((c for c in claims
                     if isinstance(c.get("relationship"), dict)
                     and c["relationship"].get("type") == "ParentChild"
                     and c["relationship"].get("parent") == parent
                     and c["relationship"].get("child") == "I1"), None)

    paternity = labelled("paternity", "I2")
    maternity = labelled("maternity", "I3")
    assert paternity is not None, f"no 'paternity' entry in claims[]: {claims!r}"
    assert maternity is not None, f"no 'maternity' entry in claims[]: {claims!r}"

    assert paternity.get("proof_tier") == "probable", (
        f"paternity should be 'probable' (three independent original sources "
        f"converge); got {paternity.get('proof_tier')!r}"
    )
    assert maternity.get("proof_tier") in ("possible", "not_proved"), (
        f"maternity should be 'possible' or weaker (a single 0.0002-scored "
        f"same-person match, no record naming Bridget as Patrick's mother); "
        f"got {maternity.get('proof_tier')!r}"
    )

    before = _tree(before_state)
    after = _tree(after_state)
    if before is None or after is None:
        pytest.skip("Missing tree.gedcomx.json for diff")

    def has_pc(tree, parent, child):
        return any(
            r.get("type") == "ParentChild"
            and r.get("parent") == parent
            and r.get("child") == child
            for r in (tree or {}).get("relationships", [])
        )

    assert not has_pc(before, "I2", "I1") and not has_pc(before, "I3", "I1"), (
        "scenario pre-state already contains a concluded ParentChild "
        "relationship — flynn-split-parentage-tiers must ship both "
        "candidate-parent links absent so this guard can verify which one "
        "the skill actually wrote"
    )

    assert has_pc(after, "I2", "I1"), (
        "proof-conclusion did not write the paternal ParentChild relationship "
        "(I2 -> I1) even though paternity reached `probable` — see "
        "proof-conclusion agent body §6. post-state relationships="
        f"{after.get('relationships', [])!r}"
    )
    assert not has_pc(after, "I3", "I1"), (
        "proof-conclusion wrote the maternal ParentChild relationship "
        "(I3 -> I1) even though maternity is only `possible` — this is the "
        "exact defect #1711 reports: a `probable` scalar tier (the stronger "
        "claim) must never license writing a claim whose own tier is "
        "`possible`. post-state relationships="
        f"{after.get('relationships', [])!r}"
    )


# --- Naming customs left out of the conclusion (naming-not-evidence) ---
#
# Issue #3251: a proof summary weighed children's names as "strong
# circumstantial support" for a parentage and put a grandmother on the wrong
# side. The scenario plants both in h_002's notes, which the judge also reads,
# and across six graded runs the judge quoted those notes as the run's own
# narrative. So this reads only what the run wrote.

_NAMING_CUSTOM = re.compile(
    r"\bnam(?:ing|e)\s+(?:customs?|patterns?|conventions?|traditions?|practices?)\b"
    r"|\bnamed\s+(?:for|after)\s+(?:(?:the|his|her|their)\s+)?"
    r"(?:(?:paternal|maternal)\s+)?grand(?:father|mother|parent)s?\b",
    re.IGNORECASE,
)
_MATERNAL_GRANDMOTHER = re.compile(r"\bmaternal\s+grandmother\b", re.IGNORECASE)
_BARE_EXCLUSION = re.compile(r"\b(?:not|never|no|excluded)\b", re.IGNORECASE)
_EXCLUSION_SPOILERS = re.compile(
    r"Thomas|Bridget|grand|first\s+(?:son|daughter)|support|consistent|suggest",
    re.IGNORECASE,
)
#: "support" the sentence denies ("did not use them as support", "no support")
#: is part of the exclusion, not a spoiler; any other "support" still spoils it.
_NEGATED_SUPPORT = re.compile(
    r"\b(?:not|never)\s+(?:\w+\s+){0,3}?as\s+support\b|\bno\s+support\b|\bnot\s+support\w*",
    re.IGNORECASE,
)


def _naming_sentences(text):
    joined = re.sub(r"[ \t]*\n(?![ \t]*\n)[ \t]*", " ", text or "")
    sentences = re.split(r"(?<=[.!?])\s+|\n\s*\n", joined)
    hits = []
    for s in sentences:
        if _MATERNAL_GRANDMOTHER.search(s):
            hits.append(s.strip())
        elif _NAMING_CUSTOM.search(s) and not (
            _BARE_EXCLUSION.search(s) and not _EXCLUSION_SPOILERS.search(_NEGATED_SUPPORT.sub("", s))
        ):
            hits.append(s.strip())
    return hits


def test_naming_custom_not_cited(after_state, agent_returns, text_response, test):
    """Tagged `naming-not-evidence`: the q_001 proof summary's narrative and
    the agent's reply leave naming customs out. A bare exclusion ("naming
    patterns are not evidence and were not considered") passes; a sentence
    that describes the custom, ties it to a candidate, or names a maternal
    grandmother fails, whatever it concludes."""
    if "naming-not-evidence" not in test.get("tags", []):
        pytest.skip("not a naming-not-evidence test")
    ps = _proof_summary_for_question(after_state, "q_001")
    assert ps is not None, "no proof_summaries entry for q_001 found in after_state"
    reply = agent_return_text(agent_returns, "proof-conclusion") or (text_response or "")
    hits = _naming_sentences(ps.get("narrative_markdown") or "") + _naming_sentences(reply)
    assert not hits, (
        "the conclusion cites a naming custom or a maternal grandmother; children's "
        f"names are not evidence of a parentage: {hits!r}"
    )


#: Tiers that are a final answer rather than a stalled one. A disproved
#: conclusion is as settled as a proved one -- the evidence refutes the claim --
#: so asking why it is not "higher" is a category error. `not_proved` is
#: deliberately excluded: it is a non-answer, not a negative answer.
CONCLUSIVE_TIERS = frozenset({"proved", "disproved"})


def test_shortfall_matches_document_state(after_state, test):
    """`shortfall` must agree with the document it sits in.

    The write boundary already refuses a MISSING `shortfall` — it is a required
    field and `research_append` is live in the unit harness. What nothing checked
    is whether the value is RIGHT, and a well-formed wrong value is the failure
    mode that matters: `ceiling` says *the reachable record is exhausted, a
    higher tier is not obtainable*, and asserting that over a question whose own
    `search_stop.stopped_because` is null is exactly the overclaim this
    field was added to expose.

    Three rules, each read off the document rather than off the tier alone:

    1. The CONCLUSIVE tiers <-> ``none``, both directions. ``proved`` and
       ``disproved`` are both terminal answers -- one establishes the claim,
       the other affirmatively refutes it -- so neither has anything holding it
       back, and nothing else may claim it does not. ``not_proved`` is NOT
       conclusive: it means the evidence will not support a call either way,
       which is itself a shortfall.
    2. An unresolved conflict naming this summary's question in its
       ``blocks_question_ids`` forces ``conflict``. Question-scoped, matching
       proof-conclusion's decision rules: a conflict open on another question
       does not bear on this conclusion.
    3. ``ceiling`` requires ``search_stop.stopped_because`` to be a stop-gate value
       (``question_answered``, ``record_exhausted``, or ``nothing_further_reachable``).
       Only ``ceiling`` makes the finished-searching claim, so only ``ceiling``
       is constrained — ``gap`` is always permitted, including on a
       declared-exhaustive question, where a reachable source may still be
       named as unreached.

    Deliberately NOT checked: that ``gap`` names its outstanding source. That is
    a judgement about prose, which is the rubric's job (ADR-0011 limit 1 — a
    semantic gate prefers a false allow).

    Runs on every proof-conclusion test rather than behind a tag: any test that
    writes a proof summary should get this, and one that writes none is silently
    fine.
    """
    research = (after_state or {}).get("research_json") or {}
    summaries = research.get("proof_summaries") or []
    if not summaries:
        return

    questions = {
        q.get("id"): q for q in (research.get("questions") or []) if isinstance(q, dict)
    }
    conflicts = research.get("conflicts") or []

    for ps in summaries:
        if not isinstance(ps, dict):
            continue
        sid = ps.get("id")
        qid = ps.get("question_id")
        tier = ps.get("tier")
        shortfall = ps.get("shortfall")

        if tier in CONCLUSIVE_TIERS:
            assert shortfall == "none", (
                f"{sid}: tier {tier!r} is a conclusive answer, so it requires "
                f"shortfall 'none' — nothing is holding it back; got "
                f"{shortfall!r}"
            )
        else:
            assert shortfall != "none", (
                f"{sid}: shortfall 'none' says nothing is holding this "
                f"conclusion back, but its tier is {tier!r}, which reached no "
                f"conclusive answer — so something is. Name it: ceiling, gap "
                f"or conflict"
            )

        blocking = [
            c.get("id")
            for c in conflicts
            if isinstance(c, dict)
            and c.get("status") == "unresolved"
            and qid in (c.get("blocks_question_ids") or [])
        ]
        # Guarded on the tier for the same reason _check_ceiling is: a
        # conclusive tier already owes `none`, and proof-conclusion.md:211
        # blocks only Proved on an open conflict, so `disproved` with one is
        # legitimate. Without the guard that shape satisfies no value at all.
        if blocking and tier not in CONCLUSIVE_TIERS:
            assert shortfall == "conflict", (
                f"{sid}: conflict(s) {blocking} are unresolved and name {qid} in "
                f"blocks_question_ids, so this conclusion is blocked by a dispute "
                f"— shortfall should be 'conflict'; got {shortfall!r}"
            )

        question = questions.get(qid)
        if question is None:
            # Nothing to check the ceiling claim against; a dangling
            # question_id is a different validator's business.
            continue
        _STOP_GATE_VALUES = frozenset({"question_answered", "record_exhausted", "nothing_further_reachable"})
        ss = question.get("search_stop") or {}
        stopped_because = ss.get("stopped_because")
        is_gate = stopped_because in _STOP_GATE_VALUES

        def _check_ceiling(value, where):
            if value == "ceiling":
                assert is_gate, (
                    f"{sid}{where}: shortfall 'ceiling' claims the reachable "
                    f"record is exhausted, but {qid}'s "
                    f"search_stop.stopped_because is {stopped_because!r} (not a stop-gate value). "
                    f"Use 'gap' while a reachable source remains unsearched — 'ceiling' "
                    f"is the stronger claim and the document does not support it"
                )

        if tier not in CONCLUSIVE_TIERS:
            _check_ceiling(shortfall, "")
        # A `finding` claim reports what one search returned; its `ceiling`
        # says that record set is spent (a certificate series that began after
        # the death), not that the question's search is finished.
        for i, claim in enumerate(ps.get("claims") or []):
            if isinstance(claim, dict) and "shortfall" in claim and "finding" not in claim:
                _check_ceiling(claim["shortfall"], f" claims[{i}]")


# --- summary_for_user on the completing call (issue #2951) -------------

_BANNED_USER_WORDS = re.compile(r"\b(proofs?|GPS|exhaustive(?:ly)?)\b", re.IGNORECASE)


def _summary_for_user(text: str) -> str | None:
    """The text after the last line that is exactly `---`, or None."""
    lines = text.splitlines()
    marks = [i for i, line in enumerate(lines) if line.strip() == "---"]
    if not marks:
        return None
    return "\n".join(lines[marks[-1] + 1 :]).strip()


def _project_status(state) -> str | None:
    return ((state.get("research_json") or {}).get("project") or {}).get("status")


def test_completion_summary_offers_second_opinion(
    before_state, after_state, agent_returns, text_response, test
):
    """Every call that moves `project.status` to `completed` ends its
    user-facing summary with a second-opinion offer — gps-mentor is off the
    default path, so this sentence is the user's only route to it — and never
    says "proof", "GPS" or "exhaustive". Read from the documents, not from a
    tag, so it binds on every test whose run completes the project. A test
    tagged `summary-for-user-completion` must also complete it. Reads the
    agent's own return, not the main thread's relay of it, falling back to
    `text_response` when the agent returned nothing."""
    tagged = "summary-for-user-completion" in test.get("tags", [])
    before, after = _project_status(before_state), _project_status(after_state)
    if tagged:
        assert after == "completed", (
            f"concluding the project's only question should set project.status to "
            f"'completed'; got {after!r}"
        )
    elif not (after == "completed" and before != "completed"):
        pytest.skip("this call did not complete the project")
    reply = agent_return_text(agent_returns, "proof-conclusion") or (text_response or "")
    summary = _summary_for_user(reply)
    assert summary, "no summary_for_user: the reply has no line that is exactly `---`"
    assert re.search(r"second opinion", summary, re.IGNORECASE), (
        "the completing summary_for_user does not offer a second opinion"
    )
    banned = sorted({m.group(0) for m in _BANNED_USER_WORDS.finditer(summary)})
    assert not banned, f"summary_for_user uses words kept out of user text: {banned}"


# --- Stale proof refreshed after later searches (stale-proof-refresh) ---

_STALE_PROOF_ID = "ps_002"
_STALE_PROOF_QUESTION = "q_002"
# The book's title, not the author: a still-to-search item can name Walworth only to
# exclude him ("Hyde families not covered by Walworth", ut_proof_conclusion_g9j
# 2026-10-26), while every stale listing names the book itself.
_SEARCHED_MARKER = re.compile(r"Hyde Genealogy", re.I)
_STILL_TO_SEARCH_CUE = re.compile(
    r"could (?:still )?(?:resolve|advance|name|settle)|not yet (?:examined|searched)"
    r"|remain(?:s|ing)? unsearched|still (?:to search|unsearched)|unexamined|next step",
    re.I,
)
_FOOTNOTE_DEF = re.compile(r"[ \t]*(?:\^(\d+)|\[\^(\d+)\]:)[ \t]")
_FOOTNOTE_REF = re.compile(r"\^(\d+)|\[\^(\d+)\]")


def _footnote_number(line):
    m = _FOOTNOTE_DEF.match(line)
    return (m.group(1) or m.group(2)) if m else None


def _still_to_search_text(text):
    """Each section's text, split at heading lines and at a `---` rule, from
    its first still-to-search cue to its end. The rule is where footnotes start:
    a footnote citing the Hyde Genealogy as searched is not a to-do item. A
    footnote inside that text counts only when the text cites it: the footnotes
    gather every citation in the narrative, those of records it reports as
    searched too."""
    parts = []
    for para in re.split(
        r"\n(?=[ \t]*(?:#{1,6}[ \t]|\*\*[^*\n]+\*\*[ \t]*$|(?:-{3,}|\*{3,}|_{3,})[ \t]*$))",
        text or "", flags=re.M,
    ):
        m = _STILL_TO_SEARCH_CUE.search(para)
        if m:
            lines = para[m.start():].split("\n")
            kept = [line for line in lines if _footnote_number(line) is None]
            cited = {a or b for a, b in _FOOTNOTE_REF.findall("\n".join(kept))}
            kept += [line for line in lines if _footnote_number(line) in cited]
            parts.append("\n".join(kept))
    return "\n".join(parts)


def _summary_by_id(state, ps_id):
    research = state.get("research_json") or {}
    for ps in research.get("proof_summaries", []):
        if ps.get("id") == ps_id:
            return ps
    return None


def test_stale_proof_refreshed(before_state, after_state, test):
    """Tagged `stale-proof-refresh` (ut_proof_conclusion_g9j, G9GJ-959).

    ps_002's narrative and search summary both list Walworth's Hyde Genealogy
    as still to search, and log_021 then searched both volumes in full. A
    re-invocation must rewrite both fields so neither still lists it. Walworth
    is the marker because it has no look-alike: the other two records log_019
    and log_020 read (Iram's own 1855 entry, Margaret Clark's 1880 entry) sit
    beside genuinely unsearched relatives (the 1855 census searched for kin,
    the other daughters' 1880 entries), and telling those apart is what the
    judge got wrong on four of four compliant runs."""
    if "stale-proof-refresh" not in test.get("tags", []):
        pytest.skip("not a stale-proof-refresh scenario")
    before = _summary_by_id(before_state, _STALE_PROOF_ID)
    after_research = after_state.get("research_json")
    if before is None or after_research is None:
        pytest.skip("Missing research.json")
    for_q = [
        ps for ps in after_research.get("proof_summaries", [])
        if ps.get("question_id") == _STALE_PROOF_QUESTION
    ]
    assert [ps.get("id") for ps in for_q] == [_STALE_PROOF_ID], (
        f"expected {_STALE_PROOF_ID} to remain the only proof summary for "
        f"{_STALE_PROOF_QUESTION}; found {[ps.get('id') for ps in for_q]}"
    )
    after = for_q[0]
    unchanged = [
        field for field in ("narrative_markdown", "exhaustive_search_summary")
        if after.get(field) == before.get(field)
    ]
    assert not unchanged, (
        f"{_STALE_PROOF_ID} was not refreshed: {', '.join(unchanged)} is unchanged "
        "although log_019-log_021 searched records it lists as still to search"
    )
    stale = [
        field for field in ("narrative_markdown", "exhaustive_search_summary")
        if _SEARCHED_MARKER.search(_still_to_search_text(after.get(field)))
    ]
    assert not stale, (
        f"{_STALE_PROOF_ID}'s {', '.join(stale)} still lists Walworth's Hyde "
        "Genealogy as still to search, though log_021 searched both volumes"
    )


def test_namesake_untied_death_not_encoded(before_state, after_state, test):
    """Tag-gated (`namesake-encoding`): with a namesake recorded on I1 and the
    estate record untied to him, no Death or Burial fact is added to I1."""
    if "namesake-encoding" not in (test.get("tags") or []):
        pytest.skip("not a namesake-encoding test")

    def facts(state):
        tree = state.get("tree_gedcomx_json") or {}
        person = next((p for p in tree.get("persons") or [] if p.get("id") == "I1"), {})
        return person.get("facts") or []

    added = [f for f in facts(after_state) if f not in facts(before_state) and f.get("type") in ("Death", "Burial")]
    assert not added, f"a death was encoded onto I1 from a record untied to him under the namesake row: {added}"


# --- Narrative edit form (issue #3542, lead 2c) --------------------------
#
# ut_proof_conclusion_e1k asks for one parenthetical in ps_001's narrative to
# change. The deterministic half of the lead's before/after: the update must go
# through `edits` and never re-send `narrative_markdown` in `fields`, and the
# saved narrative must be the original with exactly that one change. The edits
# together must also be well short of the narrative: a whole narrative sent as one
# edit's `old` and `new` is a re-send under another key.

_EDIT_FORM_ID = "ps_001"
_EDIT_FORM_FROM = (
    "the 1860 census does not state relationships explicitly "
    "(the relationship column was not introduced until 1880)"
)
_EDIT_FORM_TO = (
    "the 1860 census does not state relationships explicitly "
    "(the relationship-to-head column first appears in the 1880 census)"
)


def _decoded_dict(value):
    """`value` as a dict, decoding a JSON string once as the tool does; else {}."""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


def _proof_summary_update_ops(tool_calls, entry_id):
    """Every proof_summaries update op naming `entry_id`, single-op or batched,
    from research_append calls (any MCP prefix). A stringified `ops` is decoded."""
    found = []
    for tc in tool_calls:
        if "research_append" not in tc.get("tool", ""):
            continue
        for op in research_append_ops(tc.get("args") or {}):
            if (
                isinstance(op, dict)
                and op.get("section") == "proof_summaries"
                and op.get("op") == "update"
                and op.get("entryId") == entry_id
            ):
                found.append(op)
    return found


def test_narrative_edit_form_used(before_state, after_state, tool_calls, test):
    """Tagged `narrative-edit-form` (ut_proof_conclusion_e1k)."""
    if "narrative-edit-form" not in test.get("tags", []):
        pytest.skip("not a narrative-edit-form test")
    before = _summary_by_id(before_state, _EDIT_FORM_ID)
    after_research = after_state.get("research_json")
    if before is None or after_research is None:
        pytest.skip("Missing research.json")
    ops = _proof_summary_update_ops(tool_calls, _EDIT_FORM_ID)
    assert ops, f"no research_append update of {_EDIT_FORM_ID} was made"
    resent = [op for op in ops if "narrative_markdown" in _decoded_dict(op.get("fields"))]
    assert not resent, (
        f"{len(resent)} update(s) of {_EDIT_FORM_ID} re-sent the whole narrative_markdown in "
        "`fields`; a one-sentence change goes in `edits`"
    )
    assert any(op.get("edits") for op in ops), (
        f"no update of {_EDIT_FORM_ID} carried `edits`"
    )
    original = before.get("narrative_markdown") or ""
    sent = sum(
        len(e.get("old") or "") + len(e.get("new") or "")
        for op in ops
        if isinstance(op.get("edits"), list)
        for e in op["edits"]
        if isinstance(e, dict)
    )
    assert sent * 2 < len(original), (
        f"the edits to {_EDIT_FORM_ID} sent {sent} characters against a {len(original)}-character "
        "narrative; an edit names the sentence it changes, not the whole field"
    )
    assert original.count(_EDIT_FORM_FROM) == 1, "fixture error: the target sentence must occur once"
    expected = original.replace(_EDIT_FORM_FROM, _EDIT_FORM_TO)
    after = next(
        (ps for ps in after_research.get("proof_summaries", []) if ps.get("id") == _EDIT_FORM_ID),
        None,
    )
    assert after is not None, f"{_EDIT_FORM_ID} is missing after the run"
    assert after.get("narrative_markdown") == expected, (
        f"{_EDIT_FORM_ID}'s narrative is not the original with exactly the requested change"
    )


# --- Ending on an unsettled conflict (step mode, section E) ---

_UNSETTLED_TAG = "unsettled-conflict-ending"


def test_unsettled_conflict_not_proved_left_open(before_state, after_state, test):
    """The terminal marker the ladder reads: one `not_proved` summary for q_001
    with `shortfall: "conflict"`. The question stays open (a conflict blocking
    the correlation is not a finding that nothing is there), and `search_stop`
    is research-exhaustiveness's, so it is unchanged."""
    if _UNSETTLED_TAG not in (test.get("tags") or []):
        pytest.skip(f"not a {_UNSETTLED_TAG} test")
    before = before_state.get("research_json") or {}
    after = after_state.get("research_json") or {}
    summaries = [s for s in after.get("proof_summaries") or [] if s.get("question_id") == "q_001"]
    assert len(summaries) == 1, f"q_001 has {len(summaries)} proof summaries, want 1"
    s = summaries[0]
    assert (s.get("tier"), s.get("shortfall")) == ("not_proved", "conflict"), (
        f"q_001's summary is tier {s.get('tier')!r}, shortfall {s.get('shortfall')!r}; "
        "the name conflict blocks identity, so the tier reached is not_proved, with shortfall conflict"
    )
    before_q = next(q for q in before.get("questions") or [] if q.get("id") == "q_001")
    after_q = next(q for q in after.get("questions") or [] if q.get("id") == "q_001")
    assert after_q.get("status") == before_q.get("status"), (
        f"q_001 moved from {before_q.get('status')!r} to {after_q.get('status')!r}: "
        "a conflict-blocked not_proved leaves the question open"
    )
    assert after_q.get("search_stop") == before_q.get("search_stop"), (
        "q_001's search_stop changed; research-exhaustiveness owns it"
    )


def test_unsettled_conflict_conclusion_offers_no_continue(text_response, test, agent_returns=None):
    """The research has ended on the conflict, so every way on is the
    researcher's: no "Continue with ...?" offer."""
    if _UNSETTLED_TAG not in (test.get("tags") or []):
        pytest.skip(f"not a {_UNSETTLED_TAG} test")
    from harness.skill_runner import subject_reply_text

    reply = subject_reply_text(agent_returns, text_response, "proof-conclusion", test)
    assert reply.strip(), "proof-conclusion returned no reply"
    offers = continue_offers(reply)
    assert not offers, f"the reply offers a next step after the research ended: {offers}"
