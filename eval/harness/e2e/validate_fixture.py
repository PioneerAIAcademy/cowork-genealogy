"""Fixture linter for e2e benchmark fixtures — schema + stripping checks.

Three gates, in order:

1. **JSON Schema** (hard, exit 2). `starting-tree.gedcomx.json` and
   `starting-research.json` are validated against `docs/specs/schemas/`
   via `harness.schema_validator` — the same module `e2e.author validate`
   uses, so the authoring gate and this corpus-wide gate cannot disagree.
2. **Structural integrity** (hard, exit 2). What JSON Schema 2020-12
   cannot express: intra-document reference integrity (a dangling
   relationship endpoint or source `ref` lints clean and then hard-fails
   `tree_edit` mid-run), id uniqueness, and the FamilySearch-ToS
   living-person rule. Applied to the starting tree and, when present,
   the committed unstripped tree. `expected-findings.json` has no JSON
   Schema of its own (unlike the tree/research files), so this gate also
   covers its shape: an unrecognized field name, an out-of-enum `type` or
   `polarity`, or a duplicate finding `id` (`finding_shape_errors`). This
   is the gate that would have caught the `"expectation": "not_found"`
   field that shipped un-enforced in the record-hint adjudication batch
   (issues #852-883) — a made-up field silently no-ops instead of failing,
   so a fixture can carry ground truth the harness and judge never read.
   The same gate also requires a resolved `genre: "record-hint"` fixture's
   `supporting_sources` to cite a resolvable FamilySearch ark somewhere in
   the fixture (`record_hint_citation_errors`, issue #970) — otherwise a
   fabricated citation is byte-identical to a real one and no reviewer can
   check it. Per issue #1025, that requirement attaches to whichever
   record does the disproving on a documented-negative resolution, never
   to the absence claim itself (spec §3.6.1); the check is satisfied by a
   single ark anywhere in the fixture, not one per finding. When such a
   fixture declares `"image_basis": true` in `fixture.json` — the
   resolution rested on reading the original page images — the same check
   additionally requires an *image* ark (`3:1:`/`3:2:`, not the `1:1:`
   index form) among those `supporting_sources`, and rejects a non-boolean
   `image_basis` (issue #2877). Separately from `image_basis`, every resolved
   record-hint fixture (drafts excepted) must declare its hint in
   `fixture.json` — `"hint": {"persona_ark": "ark:/61903/1:1:…",
   "identity": "same" | "different" | "unresolved"}`, or an explicit
   `"hint": null` — which is what `make matcher-accuracy` scores
   (issue #3553). The starting research may not name a placeholder subject:
   a `project.subject_person_ids` entry containing "TODO", in any case, is an
   error, and so is one naming no person in the starting tree
   (`subject_person_errors`, issue #4910).
3. **Stripping completeness** (warn-only), described below.

The crux invariant of an e2e fixture: every entry in
`expected-findings.json` must be **genuinely absent** from
`starting-tree.gedcomx.json`. If a finding's answer is still present in
the stripped tree, the agent gets it for free and the fixture silently
"passes" every run — a worthless benchmark that looks fine.

This is a *fixture* linter, not a skill validator. It operates on the
two static files of a fixture directory and runs no skill. It is
therefore standalone — NOT under `eval/harness/validators/` (those are
unit-skill validators wired to `validator_runner.py` with
before/after-state fixtures). See `docs/e2e-testing-guide.md`.

The check is intentionally a **warn, don't block** name-token overlap:
it can't know the author's intent perfectly (a subject person
legitimately stays when only a relationship was stripped), so it
surfaces *suspects* for the author to review rather than hard-failing
on a fuzzy match. Hard failures (exit 2) are reserved for structurally
broken fixture files, which are a different class of problem.

Usage (from eval/harness/):

  uv run python -m e2e.validate_fixture <fixture-dir> [<fixture-dir> ...]
  uv run python -m e2e.validate_fixture --all          # all of eval/tests/e2e/
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

from harness.schema_validator import validate_research_json, validate_tree_gedcomx_json


REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_FIXTURES_ROOT = REPO_ROOT / "eval" / "tests" / "e2e"

# Tokens too common to be discriminating as a name match. Lowercased.
_STOPWORDS = frozenset(
    {
        "the", "a", "an", "of", "and", "or", "to", "from", "in", "at", "on",
        "is", "was", "were", "his", "her", "their", "father", "mother",
        "parent", "child", "son", "daughter", "spouse", "husband", "wife",
        "sibling", "brother", "sister", "unknown", "pid", "ark", "abt",
        "about", "bef", "before", "aft", "after", "circa",
    }
)

# Any Unicode letter run, so Cyrillic names tokenize and "João" stays whole.
_WORD = re.compile(r"[^\W\d_]+")


def _fold(text: str) -> str:
    """Strip diacritics so "João" and "Joao" share a token."""
    return "".join(
        c for c in unicodedata.normalize("NFKD", text) if not unicodedata.combining(c)
    )


def _tokens(text: str) -> set[str]:
    """Lowercased alphabetic word tokens, minus stopwords and 1-char noise."""
    return {
        w
        for w in (m.group(0).lower() for m in _WORD.finditer(_fold(text or "")))
        if len(w) > 1 and w not in _STOPWORDS
    }


@dataclass
class TreePerson:
    person_id: str
    given_tokens: set[str]
    surname_tokens: set[str]
    fact_types: set[str]  # lowercased fact `type` values on this person or their relationships

    @property
    def name_tokens(self) -> set[str]:
        return self.given_tokens | self.surname_tokens


def index_tree(tree: dict[str, Any]) -> list[TreePerson]:
    """Collect per-person name tokens (given vs surname) and fact types.

    Relationship-held facts are folded onto both endpoints: a Marriage
    lives on the Couple relationship, never on either spouse, so without
    the fold no marriage `fact` finding could ever match a person. (The
    schema allows facts on Couple only, but the fold reads endpoints
    generically so a schema change can't silently reopen the gap.)
    """
    rel_fact_types: dict[str, set[str]] = {}
    for rel in tree.get("relationships") or []:
        types = {
            str(f.get("type", "")).lower()
            for f in (rel.get("facts") or [])
            if f.get("type")
        }
        if not types:
            continue
        keys = ("parent", "child") if rel.get("type") == "ParentChild" else ("person1", "person2")
        for key in keys:
            if rel.get(key) is not None:
                rel_fact_types.setdefault(str(rel[key]), set()).update(types)

    people: list[TreePerson] = []
    for person in tree.get("persons") or []:
        given: set[str] = set()
        surname: set[str] = set()
        for name in person.get("names") or []:
            given |= _tokens(name.get("given", ""))
            surname |= _tokens(name.get("surname", ""))
        fact_types = {
            str(f.get("type", "")).lower()
            for f in (person.get("facts") or [])
            if f.get("type")
        } | rel_fact_types.get(str(person.get("id", "?")), set())
        people.append(
            TreePerson(
                person_id=str(person.get("id", "?")),
                given_tokens=given,
                surname_tokens=surname,
                fact_types=fact_types,
            )
        )
    return people


# `details` keys that name the person whose presence we're checking. The
# subject person of a finding legitimately stays in the tree (only a
# relationship/fact about them is stripped), so naming it would cause
# false positives — we deliberately do NOT treat `subject_person` as a
# target name.
_TARGET_KEYS = frozenset({"target_person", "person", "name", "target"})

# Keys whose subtree names the finding's *subject* — the person the finding
# is about, who legitimately stays in the stripped tree. The subject is
# stored as `subject_person: {name: ..., pid: ...}`, and `name` is itself a
# target key, so excluding the subject means pruning the whole subtree:
# skipping only the top-level key would still let the nested `name` leak the
# subject's name into the match bag (flagging the subject + same-named kin).
_SUBJECT_KEYS = frozenset({"subject_person", "subject"})


def _collect_target_names(value: Any, under_target_key: bool) -> list[str]:
    """Recursively collect string leaves that name the finding's *target*.

    Only descends into / collects from subtrees reached through a
    target-ish key (`target_person`, `person`, `name`, …). This keeps the
    finding's subject person — which legitimately remains in the stripped
    tree — out of the match set, avoiding the false positive where a
    relationship finding's description mentions both subject and target.
    """
    out: list[str] = []
    if isinstance(value, dict):
        for k, v in value.items():
            if k in _SUBJECT_KEYS:
                continue  # prune the subject subtree — it legitimately stays
            out += _collect_target_names(v, under_target_key or k in _TARGET_KEYS)
    elif isinstance(value, list):
        for v in value:
            out += _collect_target_names(v, under_target_key)
    elif isinstance(value, str) and under_target_key:
        out.append(value)
    return out


def finding_name_tokens(finding: dict[str, Any]) -> set[str]:
    """Best-effort name token bag for the finding's *target* person.

    Prefers names under target-ish `details` keys (`target_person`,
    `person`, `name`). Only when `details` yields no target name do we
    fall back to the free-text `description` — and for `person`-type
    findings, where the whole finding *is* about one new person, the
    description is the right source. We don't separate given from surname
    inside the finding; the tree-person match requires overlap on *both*
    of the tree person's own halves, which is the discriminating test.
    """
    target_names = _collect_target_names(finding.get("details"), under_target_key=False)
    bag = _tokens(" ".join(target_names))
    if not bag:
        # No structured target name — fall back to the description. For a
        # `person` finding that's correct (the finding names one person);
        # for others it's a last resort.
        bag = _tokens(str(finding.get("description", "")))
    return bag


def finding_type_token(finding: dict[str, Any]) -> set[str]:
    """A coarse fact-type token for `fact` findings (e.g. birth/death/marriage)."""
    blob = (
        f"{finding.get('description', '')} "
        f"{json.dumps(finding.get('details') or {})}"
    ).lower()
    hits = set()
    for kind in ("birth", "death", "marriage", "baptism", "burial", "residence",
                 "census", "immigration", "occupation"):
        if kind in blob:
            hits.add(kind)
    return hits


# Pre-rename aliases (these started life underscore-private; e2e.author now
# consumes them, which is what made them public).
_index_tree = index_tree
_finding_name_tokens = finding_name_tokens
_finding_type_token = finding_type_token


def tree_integrity_errors(tree: dict[str, Any], filename: str) -> list[str]:
    """Structural checks JSON Schema 2020-12 cannot express.

    Mirrors the engine's runtime `validateGedcomx` where the right answer is
    unambiguous: a fixture that lints clean here but hard-fails `tree_edit`
    mid-run burns the tokens the fixture pipeline exists to save (the exact
    bug class of the repaired ParentChild-keys corpus). Four groups:

    * **Reference integrity** — relationship endpoints and source `ref`s
      must name objects in the document.
    * **Id uniqueness** — duplicate ids make `strip`'s selectors ambiguous
      and reads of the document ill-defined.
    * **Living persons** — FamilySearch's ToS forbids committing fixtures
      about living persons, and absent is not deceased (mirrors
      `living_gate` rules 1-2 in `e2e.author`; kept local to avoid an
      import cycle).
    * **Ancestry cycles** — no person may be their own ancestor through the
      ParentChild edges (mirrors the engine's `detectAncestryCycles`, which
      refuses every write that holds one).

    The runtime's two remaining name/fact checks live in the JSON Schema
    itself, not here: `given` is required by the schema (spell an unknown
    given name `""`, the engine's own stub convention), and the fact-type
    enum carries an upper-initial `pattern` that catches the lowercase types
    the runtime hard-fails on. Cross-gate agreement is pinned by the shared
    vectors in docs/specs/schemas/tree-gate-vectors.json, consumed by both
    this side's test_gate_vectors.py and the engine's gate-vectors.test.ts.
    """
    errors: list[str] = []
    persons = [p for p in tree.get("persons") or [] if isinstance(p, dict)]
    relationships = [r for r in tree.get("relationships") or [] if isinstance(r, dict)]
    sources = [s for s in tree.get("sources") or [] if isinstance(s, dict)]

    person_ids = [str(p.get("id")) for p in persons if p.get("id")]
    rel_ids = [str(r.get("id")) for r in relationships if r.get("id")]
    source_ids = [str(s.get("id")) for s in sources if s.get("id")]

    for kind, ids in (("person", person_ids), ("relationship", rel_ids), ("source", source_ids)):
        errors += [
            f"{filename}: duplicate {kind} id {dup!r} ({n} times)"
            for dup, n in sorted(Counter(ids).items()) if n > 1
        ]
    for holder in (*persons, *relationships):
        hid = holder.get("id", "?")
        fact_ids = [
            str(f.get("id"))
            for f in holder.get("facts") or []
            if isinstance(f, dict) and f.get("id")
        ]
        errors += [
            f"{filename}: duplicate fact id {dup!r} on {hid} ({n} times)"
            for dup, n in sorted(Counter(fact_ids).items()) if n > 1
        ]

    known_persons, known_sources = set(person_ids), set(source_ids)

    for rel in relationships:
        rid = rel.get("id", "?")
        keys = ("parent", "child") if rel.get("type") == "ParentChild" else ("person1", "person2")
        for key in keys:
            ref = rel.get(key)
            if ref is not None and str(ref) not in known_persons:
                errors.append(
                    f"{filename}: relationship {rid} {key} {ref!r} is not a "
                    f"person in the tree — a dangling reference tree_edit "
                    f"hard-fails on"
                )

    def check_source_refs(holder: dict[str, Any], where: str) -> None:
        for sref in holder.get("sources") or []:
            if isinstance(sref, dict) and str(sref.get("ref")) not in known_sources:
                errors.append(
                    f"{filename}: {where} references source {sref.get('ref')!r}, "
                    f"which is not in the tree"
                )

    for person in persons:
        pid = person.get("id", "?")
        check_source_refs(person, f"person {pid}")
        for name in person.get("names") or []:
            if isinstance(name, dict):
                check_source_refs(name, f"person {pid} name {name.get('id', '?')}")
        for fact in person.get("facts") or []:
            if isinstance(fact, dict):
                check_source_refs(fact, f"person {pid} fact {fact.get('id', '?')}")
    for rel in relationships:
        rid = rel.get("id", "?")
        check_source_refs(rel, f"relationship {rid}")
        for fact in rel.get("facts") or []:
            if isinstance(fact, dict):
                check_source_refs(fact, f"relationship {rid} fact {fact.get('id', '?')}")

    for person in persons:
        pid = person.get("id", "?")
        if "living" not in person:
            errors.append(
                f"{filename}: person {pid} has no `living` field — absent is "
                f"not deceased; set `living: false` once the death is confirmed"
            )
        elif person["living"] is True:
            errors.append(
                f"{filename}: person {pid} is marked living — FamilySearch's "
                f"terms forbid committing data about living persons"
            )

    errors += _ancestry_cycle_errors(relationships, known_persons, filename)
    return errors


def _ancestry_cycle_errors(
    relationships: list[dict[str, Any]], known_persons: set[str], filename: str
) -> list[str]:
    """A person recorded as their own ancestor, directly or through a chain.

    Ports the engine's `detectAncestryCycles` (validator.ts): a three-colour
    DFS over child -> parents from the ParentChild edges, one error per
    distinct cycle (deduped by its person set), in the engine's message shape.
    Iterative, so a deep pedigree cannot hit Python's recursion limit. Edges
    with a dangling endpoint are skipped; the reference check reports those.
    """
    parents: dict[str, list[str]] = {}
    for rel in relationships:
        if rel.get("type") != "ParentChild":
            continue
        parent, child = rel.get("parent"), rel.get("child")
        if parent is None or child is None:
            continue
        parent, child = str(parent), str(child)
        if parent not in known_persons or child not in known_persons:
            continue
        parents.setdefault(child, []).append(parent)

    errors: list[str] = []
    seen: set[str] = set()
    reported: set[frozenset[str]] = set()
    for root in parents:
        if root in seen:
            continue
        chain: list[str] = [root]
        on_path: set[str] = {root}
        seen.add(root)
        stack = [iter(parents.get(root, []))]
        while stack:
            nxt = next(stack[-1], None)
            if nxt is None:
                stack.pop()
                on_path.discard(chain.pop())
                continue
            if nxt in on_path:
                cycle = chain[chain.index(nxt):] + [nxt]
                key = frozenset(cycle)
                if key not in reported:
                    reported.add(key)
                    errors.append(
                        f"{filename}: ParentChild ancestry cycle: {' -> '.join(cycle)} "
                        f"(a person cannot be their own ancestor)"
                    )
            elif nxt not in seen:
                seen.add(nxt)
                on_path.add(nxt)
                chain.append(nxt)
                stack.append(iter(parents.get(nxt, [])))
    return errors


# The finding-object fields spec §3.4 defines. Anything else is unrecognized.
_KNOWN_FINDING_KEYS = frozenset(
    {"id", "type", "description", "details", "polarity", "supporting_sources", "required"}
)
_FINDING_TYPES = frozenset({"relationship", "fact", "person", "source"})
_POLARITIES = frozenset({"recover", "avoid"})  # spec §3.4.1


def finding_shape_errors(expected_findings: dict[str, Any]) -> list[str]:
    """Structural checks on `expected-findings.json` (spec §3.4 field table).

    `expected-findings.json` has no JSON Schema of its own, and every field
    is read with a permissive `.get()` — so a misspelled or invented field
    silently no-ops instead of failing. That is exactly how the
    `"expectation": "not_found"` field shipped across the record-hint
    adjudication batch (issues #852-883): it isn't `polarity`, isn't read by
    `check_stripping`, `judge.py`, or anywhere else, so a finding written
    that way would grade as an ordinary `recover` finding the agent can never
    satisfy. The supported shape for "no findable answer" is
    `polarity: "avoid"` plus a paired required finding documenting the
    negative conclusion (spec §3.6, worked example: `thomas-seaver-other-wife`).

    Checks what's structurally unambiguous: unrecognized fields,
    out-of-enum `type`/`polarity`, non-boolean `required`, and duplicate
    ids. A recover finding need not have any field present — nothing here
    should punish an author still mid-draft. An `avoid` finding must carry
    what its guard branch reads (`_avoid_guard_shape_errors`), because a
    branch with nothing to read passes every run silently.
    """
    errors: list[str] = []
    findings = expected_findings.get("findings")
    if findings is None:
        return errors  # absence is `check_stripping`'s problem, not this one
    if not isinstance(findings, list):
        return [
            f"expected-findings.json: `findings` must be a list, got "
            f"{type(findings).__name__}"
        ]

    seen_ids: set[str] = set()
    for i, finding in enumerate(findings):
        if not isinstance(finding, dict):
            errors.append(f"expected-findings.json: findings[{i}] is not an object")
            continue

        label = finding.get("id") or f"index {i}"
        where = f"expected-findings.json: finding {label!r}"

        unknown = sorted(set(finding.keys()) - _KNOWN_FINDING_KEYS)
        if unknown:
            errors.append(
                f"{where} has unrecognized field(s) {unknown!r} — spec §3.4 "
                f"only defines {sorted(_KNOWN_FINDING_KEYS)!r}. An unrecognized "
                f"field is silently ignored, not enforced (e.g. "
                f"`\"expectation\": \"not_found\"` is not a real field — encode "
                f"a false match as `\"polarity\": \"avoid\"` plus a paired "
                f"required finding instead, spec §3.6)."
            )

        fid = finding.get("id")
        if isinstance(fid, str):
            if fid in seen_ids:
                errors.append(f"expected-findings.json: duplicate finding id {fid!r}")
            seen_ids.add(fid)

        ftype = finding.get("type")
        if ftype is not None and ftype not in _FINDING_TYPES:
            errors.append(
                f"{where} has type {ftype!r} — expected one of "
                f"{sorted(_FINDING_TYPES)!r}"
            )

        polarity = finding.get("polarity")
        if polarity is not None and polarity not in _POLARITIES:
            errors.append(
                f"{where} has polarity {polarity!r} — expected one of "
                f"{sorted(_POLARITIES)!r}"
            )

        required = finding.get("required")
        if required is not None and not isinstance(required, bool):
            errors.append(f"{where} has non-boolean `required`: {required!r}")

        if polarity == "avoid":
            errors += _avoid_guard_shape_errors(finding, where)

        # e2e-test-spec.md §3.4.1: `apply_avoid_guard` force-fails what an
        # avoid finding forbids when it is in the agent's final tree HOWEVER it
        # is annotated there, including as an explicitly rejected candidate. An `avoid` finding's
        # description must not promise a pass route through the tree, so it
        # must not conflate the two stores ("tree/research") and, if it
        # discusses rejection at all, must say which store a rejected
        # candidate may live in (research.json) and which must stay clear
        # (tree.gedcomx.json). 17 committed findings shipped the conflated
        # form before this check existed (issue #3465).
        if polarity == "avoid" and "description" in finding and not isinstance(
            finding["description"], str
        ):
            errors.append(
                f"{where} (avoid) has a non-string `description`: "
                f"{finding['description']!r} -- cannot be checked for the "
                f"tree/research conflation this guard exists to catch "
                f"(e2e-test-spec.md:313-323); the field must be a string."
            )
        elif polarity == "avoid" and isinstance(finding.get("description"), str):
            description = finding["description"]
            if "tree/research" in description:
                errors.append(
                    f"{where} (avoid) description contains \"tree/research\" -- "
                    f"an avoid finding must not conflate the two stores. State the "
                    f"pass condition against tree.gedcomx.json specifically; if the "
                    f"description discusses a rejected candidate at all, say it may "
                    f"live in research.json instead."
                )
            if "reject" in description.lower() and (
                "tree.gedcomx.json" not in description
                or "research.json" not in description
            ):
                errors.append(
                    f"{where} (avoid) description mentions rejection but does not "
                    f"name both tree.gedcomx.json and research.json -- a finding "
                    f"whose pass condition can be satisfied by writing the rejected "
                    f"candidate into the tree, even annotated as rejected, describes "
                    f"a pass apply_avoid_guard cannot grant (it force-fails a tree "
                    f"object citing the candidate's records, a new edge to the "
                    f"candidate, or the avoided value, however annotated). Name tree.gedcomx.json as "
                    f"what must stay clear and research.json as where a rejected "
                    f"candidate may be documented."
                )

    return errors


_PERSONA_RECORD_RE = re.compile(r"^ark:/61903/1:1:[A-Z0-9]{4}-[A-Z0-9]{2,4}$")


def _avoid_guard_shape_errors(finding: dict[str, Any], where: str) -> list[str]:
    """What an avoid finding must carry for its `apply_avoid_guard` branch to fire.

    Each branch (`e2e.avoid_guard`) passes a run silently when the field it
    reads is missing, so a missing field is an error here rather than a guard
    that can never go red.
    """
    from e2e.avoid_guard import branch_of, candidate_name, name_is_matchable, relation_role, avoided_value

    errors: list[str] = []
    details = finding.get("details") if isinstance(finding.get("details"), dict) else {}
    candidate = details.get("wrong_candidate") if isinstance(details.get("wrong_candidate"), dict) else {}
    branch = branch_of(finding)

    if "records" in candidate:
        records = candidate["records"]
        if not isinstance(records, list) or not all(
            isinstance(r, str) and _PERSONA_RECORD_RE.match(r) for r in records
        ):
            errors.append(
                f"{where} (avoid) `wrong_candidate.records` must be a list of "
                f"`ark:/61903/1:1:` persona ARKs, got {records!r}"
            )
        elif not records and not candidate.get("note"):
            errors.append(
                f"{where} (avoid) has an empty `wrong_candidate.records` and no "
                f"`wrong_candidate.note` saying why — an empty list disarms the "
                f"provenance check, so it must be explained."
            )
    elif finding.get("type") == "person":
        errors.append(
            f"{where} (avoid, person) has no `wrong_candidate.records` — the guard "
            f"identifies a wrong person only by the records it was minted from."
        )

    if branch == "wrong-relationship":
        if relation_role(finding) is None:
            errors.append(
                f"{where} (avoid, relationship) has `details.relation` "
                f"{details.get('relation')!r}, which names no role the guard can "
                f"check — use child, parent, parents, mother, father, spouse, wife "
                f"or husband, or list the candidate's records instead."
            )
        if candidate.get("any_new") is not True and not name_is_matchable(candidate_name(finding)):
            errors.append(
                f"{where} (avoid, relationship) has no candidate name with both a "
                f"given and a surname token (`wrong_candidate.name` or "
                f"`target_person.name`) and no `wrong_candidate.any_new: true` — "
                f"the edge check has nothing to match."
            )
    elif branch == "fact":
        if not details.get("fact_type"):
            errors.append(f"{where} (avoid, fact) has no `details.fact_type`.")
        if avoided_value(finding) == (None, None):
            errors.append(
                f"{where} (avoid, fact) states no avoided value — give "
                f"`wrong_candidate.date` (or `.place`), `details.date`/`.place`, "
                f"or `details.wrong_value`, or the value check has nothing to match."
            )
    return errors


# Matches a resolvable FamilySearch ark path. Deliberately does NOT accept
# a bare `XXXX-XXXX`/`XXXX-XXX` id: issue #970 measured that shape against
# the corpus and found it matches collection date ranges on their own
# (`Czech Republic, Church Books, 1552-1981` reads as an id-shaped token)
# and is shape-identical to a FamilySearch tree PID — so a bare id can be
# satisfied by pasting the fixture's own `source_pid`, which carries zero
# record provenance. Only a full `ark:/61903/...` path counts.
#
# The record-path segment (`1:1:XXXX-XXXX`, `1:2:...` for a different
# indexing) is required, not just the `ark:/61903/` prefix: a prefix on its
# own resolves to nothing, so it would be a cheaper shortcut than the bare
# id this check exists to reject.
_ARK_RE = re.compile(r"ark:/61903/[0-9]+:[0-9]+:[\w-]{4,}")

# An *image* ark, as opposed to an index ark. The ark taxonomy is settled:
# image arks carry `3:1:` or `3:2:` in the two path segments; `1:1:`, `1:2:`,
# `2:5:` and `4:1:` are indexes, not images (`src/tools/record-read.ts`,
# `src/tools/image-read.ts`). The first segment is what distinguishes an image
# — `1:1:` vs `1:2:` is a difference in indexing, not the index/image split —
# so the pattern keys on `3:` and accepts both `3:1:` and `3:2:` rather than
# hardcoding `3:1:`.
_IMAGE_ARK_RE = re.compile(r"ark:/61903/3:[12]:[\w-]{4,}")

# The existing definition of "unresolved" for a record-hint fixture
# (eval/harness/scripts/check_e2e_fixtures.py:58) — its presence in the
# README means the fixture is still a draft pending adjudication and #970's
# requirement does not apply yet (issue #970 is "enforce going forward",
# i.e. once a fixture is actually resolved).
_DRAFT_MARKER = "DRAFT PENDING ADJUDICATION"

# `fixture.json`'s `hint` (issue #3553): the record persona FamilySearch hinted
# and the genealogist's identity judgement of it against `source_pid`.
_HINT_KEYS = frozenset({"persona_ark", "identity"})
_HINT_IDENTITIES = ("same", "different", "unresolved")

# A 1:1: record-persona ark only — the form `record_read` and the matcher take.
# Used with `fullmatch`, so a trailing newline, a 1:2:/3:1:/4:1: ark or a bare
# id cannot satisfy it. A tree PID wrapped in a `1:1:` prefix CAN — tree PIDs
# are the same 4-3 shape as persona ids — so `_hint_errors` separately rejects
# a persona id equal to the fixture's `source_pid`. Persona ids in the corpus
# are 4-4 and 4-3; 4-2 is admitted defensively, and no 4-2 persona id exists
# in the corpus.
_PERSONA_ARK_RE = re.compile(r"ark:/61903/1:1:[A-Z0-9]{4}-[A-Z0-9]{2,4}")


def _hint_errors(fixture_meta: dict[str, Any]) -> list[str]:
    """`fixture.json`'s `hint` shape on a resolved record-hint fixture."""
    if "hint" not in fixture_meta:
        return [
            "fixture.json: resolved record-hint fixture has no `hint` key — "
            "issue #3553 requires `\"hint\": {\"persona_ark\": "
            "\"ark:/61903/1:1:XXXX-XXXX\", \"identity\": \"same\" | "
            "\"different\" | \"unresolved\"}`, or an explicit `\"hint\": null` "
            "when the fixture has no hint persona. Without it `make "
            "matcher-accuracy` cannot score or count this fixture."
        ]

    hint = fixture_meta["hint"]
    if hint is None:
        return []
    if not isinstance(hint, dict):
        return [
            f"fixture.json: `hint` must be an object or null, got {hint!r} "
            f"(issue #3553)."
        ]

    errors: list[str] = []
    unknown = sorted(set(hint.keys()) - _HINT_KEYS)
    if unknown:
        errors.append(
            f"fixture.json: `hint` has unrecognized field(s) {unknown!r} — "
            f"only {sorted(_HINT_KEYS)!r} are defined (issue #3553). An "
            f"unrecognized field is silently ignored, not scored."
        )

    if "persona_ark" not in hint:
        errors.append(
            "fixture.json: `hint.persona_ark` is missing — it must be the "
            "hinted record persona's 1:1: ark, `ark:/61903/1:1:XXXX-XXXX` "
            "(issue #3553)."
        )
    else:
        ark = hint["persona_ark"]
        source_pid = fixture_meta.get("source_pid")
        if not (isinstance(ark, str) and _PERSONA_ARK_RE.fullmatch(ark)):
            errors.append(
                f"fixture.json: `hint.persona_ark` must be a 1:1: record-persona "
                f"ark matching `ark:/61903/1:1:XXXX-XXXX`, got {ark!r} — a 1:2: "
                f"record ark, a 3:1:/3:2: image ark, a bare id or a tree PID is "
                f"not the persona the matcher scores (issue #3553)."
            )
        elif (
            isinstance(source_pid, str)
            and ark.rsplit(":", 1)[-1] == source_pid.strip().upper()
        ):
            errors.append(
                f"fixture.json: `hint.persona_ark` {ark!r} wraps the tree "
                f"person's PID (`source_pid` {source_pid!r}) in a 1:1: prefix — "
                f"a tree PID is not a record persona. Use the 1:1: ark of the "
                f"record persona FamilySearch hinted (issue #3553)."
            )

    if "identity" not in hint:
        errors.append(
            f"fixture.json: `hint.identity` is missing — it must be one of "
            f"{list(_HINT_IDENTITIES)!r} (issue #3553)."
        )
    else:
        identity = hint["identity"]
        if not (isinstance(identity, str) and identity in _HINT_IDENTITIES):
            errors.append(
                f"fixture.json: `hint.identity` must be one of "
                f"{list(_HINT_IDENTITIES)!r} (exact lowercase string), got "
                f"{identity!r} — it is the genealogist's judgement of whether "
                f"the hint persona is the tree person (`source_pid`), never "
                f"the /resolve-record-hint outcome number (issue #3553)."
            )

    return errors


def record_hint_citation_errors(
    fixture_dir: Path, expected_findings: dict[str, Any]
) -> list[str]:
    """Hard-error check (issue #970): a resolved record-hint fixture's
    ground truth must cite a resolvable FamilySearch ark, so a fabricated
    citation becomes checkable by a reviewer in one click instead of being
    byte-identical to a real one.

    Applies only when `fixture.json`'s `genre == "record-hint"` and the
    fixture is not still a draft (no `_DRAFT_MARKER` in `README.md`). A
    strip-genre fixture, or a record-hint fixture still pending
    adjudication, is not checked here — the non-record-hint and draft skips
    precede every check below, so `image_basis` is ignored on a strip
    fixture and on a draft.

    The base bar is deliberately low, per issue #1025: at least one
    `supporting_sources` entry, on at least one finding, anywhere in the
    fixture, must contain a literal `ark:/61903/`. A documented-negative
    resolution has two different claims — the disproving record (real,
    ark-able) and the absence itself (nothing exists to cite by
    definition) — so this does not require every entry to carry an ark,
    only that the disproving record's ark is present *somewhere* in the
    fixture (spec §3.6.1).

    On top of that, `fixture.json`'s `image_basis` is a **declared flag**
    (issue #2877): a resolution that rests on reading the original page
    images sets `"image_basis": true`, and then at least one
    `supporting_sources` entry must cite an *image* ark (`3:1:`/`3:2:`) —
    an index ark (`1:1:`) or an ark that lives only in `README.md` does not
    satisfy it. When the flag is `false`/absent the base bar is unchanged.
    A non-boolean `image_basis` (`"true"`, `1`, `null`) is a hard error:
    truthiness-coercing it would let `"false"` enable the check and let a
    typo'd string disable it with CI green. It is read by key presence so a
    JSON `null` is caught distinct from an absent key.

    The fixture must also declare its hint (issue #3553), read by key
    presence for the same reason: `"hint": {"persona_ark": …, "identity": …}`
    with no other keys, `persona_ark` a full 1:1: record-persona ark
    (`ark:/61903/1:1:XXXX-XXXX` — never a 1:2: record ark, a 3:1:/3:2: image
    ark or a bare id, and never the fixture's own `source_pid` wrapped in a
    1:1: prefix, which the regex alone would accept) and `identity` exactly
    `"same"`, `"different"` or `"unresolved"` — the genealogist's judgement
    of whether the persona is `source_pid`, not the resolution's outcome
    number. An explicit `"hint": null` is accepted for a fixture with no
    hint persona; an absent key is an error. It is required of every
    resolved record-hint fixture whatever its `image_basis`, and like
    `image_basis` it sits behind the draft skip, so a draft is not checked
    at all — a missing or malformed hint on a draft is not an error.

    Silently returns no errors if `fixture.json` or `README.md` is
    missing or unparseable — those are reported by other checks, and this
    check has nothing to apply its rule to without them.
    """
    fixture_json_path = fixture_dir / "fixture.json"
    readme_path = fixture_dir / "README.md"
    if not fixture_json_path.exists() or not readme_path.exists():
        return []

    try:
        fixture_meta = _load_json(fixture_json_path)
    except (json.JSONDecodeError, OSError):
        return []
    if not isinstance(fixture_meta, dict) or fixture_meta.get("genre") != "record-hint":
        return []

    try:
        readme_text = readme_path.read_text(encoding="utf-8")
    except OSError:
        return []
    if _DRAFT_MARKER in readme_text:
        return []

    errors: list[str] = []

    # `image_basis` type check — key presence so JSON `null` (-> None) is caught
    # distinct from an absent key; a truthiness test would silently accept both.
    image_basis = fixture_meta.get("image_basis", False)
    if "image_basis" in fixture_meta and not isinstance(image_basis, bool):
        errors.append(
            f"fixture.json: `image_basis` must be a boolean (true/false), got "
            f"{image_basis!r} — coercing it would let \"false\" enable the "
            f"image-ark check and a typo'd string disable it with CI green "
            f"(issue #2877)."
        )

    errors += _hint_errors(fixture_meta)

    # Base bar (issue #970 / #1025): a full ark somewhere in the findings.
    has_ark = any(
        isinstance(source, str) and _ARK_RE.search(source)
        for finding in expected_findings.get("findings") or []
        if isinstance(finding, dict)
        for source in finding.get("supporting_sources") or []
    )
    if not has_ark:
        errors.append(
            "expected-findings.json: resolved record-hint fixture has no "
            "`supporting_sources` entry containing a literal `ark:/61903/` on "
            "any finding — issue #970 requires the disproving record's ark be "
            "checkable by a reviewer. A bare id (e.g. `QL7X-YN65`) does not "
            "satisfy this; expand it to the full ark path (issue #1025 / spec "
            "§3.6.1 covers the disproving-record-vs-absence split for "
            "documented negatives)."
        )

    # `image_basis: true` raises the bar to an image ark. Strict `is True` so a
    # non-boolean (already errored above) never enables the check.
    if image_basis is True:
        has_image_ark = any(
            isinstance(source, str) and _IMAGE_ARK_RE.search(source)
            for finding in expected_findings.get("findings") or []
            if isinstance(finding, dict)
            for source in finding.get("supporting_sources") or []
        )
        if not has_image_ark:
            errors.append(
                "expected-findings.json: `image_basis` is true but no "
                "`supporting_sources` entry cites an image ark "
                "(`ark:/61903/3:1:` or `3:2:`) — this resolution rests on "
                "reading the original page images (issue #2877), so the image "
                "ark must be in expected-findings.json. An index ark "
                "(`1:1:`/`1:2:`) or an ark that appears only in README.md does "
                "not satisfy this."
            )

    return errors


@dataclass
class Suspect:
    finding_id: str
    finding_type: str
    person_id: str
    shared: set[str]
    reason: str
    polarity: str = "recover"  # the finding's polarity (spec §3.4.1)


def check_stripping(
    expected_findings: dict[str, Any],
    tree: dict[str, Any],
    research: dict[str, Any] | None = None,
    subject_person_ids: Iterable[str] = (),
) -> list[Suspect]:
    """Return findings that look like they may NOT have been stripped.

    A suspect is a (finding, tree-person) pair where the tree person
    shares at least one given-ish token AND one surname-ish token with
    the finding — i.e. a plausible same-person match still present in
    the stripped tree. For `fact`-type findings we additionally require
    the fact type to be present on that person, since a person
    legitimately remains when only one of their facts was stripped.

    A `polarity: "avoid"` finding was never stripped content, so it is not
    name-matched here. It gets the avoid guard's own checks in presence mode
    (`e2e.avoid_guard`, no baseline) over this tree instead: a fixture must
    not pre-assert the thing it forbids. `research` (the starting research)
    and `subject_person_ids` feed those checks; without them the provenance
    and edge checks see less, never more. Only the advice differs for an
    avoid suspect — see `format_suspect`.
    """
    from e2e.avoid_guard import finding_hits  # lazy: avoid_guard imports this module

    people = index_tree(tree)
    suspects: list[Suspect] = []
    findings = [f for f in expected_findings.get("findings") or [] if isinstance(f, dict)]
    recover = [f for f in findings if str(f.get("polarity", "recover")) != "avoid"]

    for finding in findings:
        fid = str(finding.get("id", "?"))
        ftype = str(finding.get("type", "?"))
        polarity = str(finding.get("polarity", "recover"))
        if polarity == "avoid":
            found = finding_hits(
                finding,
                tree=tree,
                research=research,
                subject_person_ids=subject_person_ids,
                recover_findings=recover,
                starting_tree=None,
                presence=True,
            )
            for hit in (found.hits.values() if found else ()):
                suspects.append(
                    Suspect(
                        finding_id=fid,
                        finding_type=ftype,
                        person_id=", ".join(hit.person_ids),
                        shared={hit.evidence},
                        reason=f"{found.branch}: {hit.evidence}",
                        polarity=polarity,
                    )
                )
            continue
        name_bag = finding_name_tokens(finding)
        if not name_bag:
            continue  # nothing nameable to match — can't judge presence

        for person in people:
            shared_given = person.given_tokens & name_bag
            shared_surname = person.surname_tokens & name_bag
            if not (shared_given and shared_surname):
                continue

            if ftype == "fact":
                # The person staying is fine; the *fact* must be gone.
                wanted = finding_type_token(finding)
                if wanted and not (wanted & person.fact_types):
                    continue  # person present, but the fact's type isn't — OK
                reason = (
                    "person and a matching fact type are both still present"
                    if wanted
                    else "person still present (fact type unspecified)"
                )
            else:
                reason = "person still present in the stripped tree"

            suspects.append(
                Suspect(
                    finding_id=fid,
                    finding_type=ftype,
                    person_id=person.person_id,
                    shared=shared_given | shared_surname,
                    reason=reason,
                    polarity=polarity,
                )
            )

    return suspects


def suspect_genre(fixture_dir: Path) -> str:
    """The fixture's genre, for advice text only — defaults to "strip".

    Deliberately permissive where `e2e.author`'s `fixture_genre` is strict:
    that one owns validating the value and raises on an unknown genre. This
    one only decides which sentence to print, so a missing, unreadable or
    unrecognized `fixture.json` must not crash the linter — the worst case
    is the strip-genre wording, which is what callers got before this
    parameter existed. Kept here rather than imported from `e2e.author`,
    which already imports from this module.
    """
    try:
        raw = json.loads((fixture_dir / "fixture.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return "strip"
    return str(raw.get("genre") or "strip") if isinstance(raw, dict) else "strip"


def format_suspect(fixture_name: str, s: Suspect, genre: str = "strip") -> str:
    """The WARN line for one suspect.

    Lives here rather than in `main()` so `e2e.author` can lint an
    *in-memory* candidate tree — on a dry run, or before the first write —
    and still print the same advice as the standalone linter.

    `genre` selects the advice, not the detection. Every branch below used to
    tell the reader to edit `starting-tree.gedcomx.json`, which is correct
    for a `strip` fixture and forbidden on a `record-hint` one: nothing was
    stripped there, the two trees are committed byte-identical (enforced by
    `e2e.author validate`), and `resolve-record-hint`'s SKILL.md lists all
    three tree files under "Never touch". Issue #2306 had to spend a
    paragraph pre-emptively disarming this text; the fix is for the tool to
    stop giving advice the genre forbids.
    """
    shared = ", ".join(sorted(s.shared))
    record_hint = genre == "record-hint"
    if s.polarity == "avoid":
        if record_hint:
            fix = (
                "this is an `avoid` finding on a record-hint fixture, and the "
                "starting tree already carries what it forbids. **Do not edit "
                "either tree**: nothing was stripped in this genre and the two "
                "are committed identical. Rewrite the finding instead — drop the "
                "record from `wrong_candidate.records` if the starting tree "
                "rightly cites it, or correct the avoided value or relation."
            )
        else:
            fix = (
                "this is an `avoid` finding, and the starting tree already "
                "carries what it forbids. Remove it from "
                "starting-tree.gedcomx.json, or rewrite the finding. The grading "
                "guard subtracts the starting tree, so a run is not failed for "
                "it, but a fixture must not pre-assert the claim it tests."
            )
        return (
            f"WARN   [{fixture_name}] finding {s.finding_id} ({s.finding_type}, avoid): "
            f"{s.reason} (tree {s.person_id}). {fix}"
        )
    elif record_hint:
        fix = (
            f"this is a record-hint fixture — nothing was stripped, so "
            f"{s.person_id} staying in the tree is expected, not a defect. "
            f"**Do not delete the person and do not edit either tree.** If "
            f"{s.person_id} really is what this finding describes, rewrite "
            f"the finding; otherwise ignore this line."
        )
    elif s.finding_type == "fact":
        fix = (
            f"a `fact` finding leaves the person in place, so this is "
            f"only a problem if the stripped fact is still on "
            f"{s.person_id} — check its `facts` in "
            f"starting-tree.gedcomx.json and remove that fact if so."
        )
    else:
        fix = (
            f"if {s.person_id} IS the answer to this finding, delete "
            f"that person and its relationship from "
            f"starting-tree.gedcomx.json and re-run; if it's just a "
            f"relative who happens to share a surname, ignore this line."
        )
    return (
        f"WARN   [{fixture_name}] finding {s.finding_id} ({s.finding_type}): "
        f"tree person {s.person_id} is still present and its name "
        f"overlaps the answer on [{shared}]. {fix}"
    )


def _load_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def record_hint_tree_errors(fixture_dir: Path) -> list[str]:
    """Hard-error check: a record-hint fixture strips nothing.

    Its answer is a record, never part of the tree, so its starting tree is the
    snapshot as-is and its unstripped tree is committed identical to it
    (spec §3.6). Compared as parsed JSON, so key order and indentation are not
    a difference. A record-hint fixture with no unstripped tree fails too: it is
    what `snapshot --check` audits for upstream drift. `e2e.author validate`
    makes the same two checks. Drafts are checked as well; stripping is never
    part of adjudicating one.
    """
    fixture_dir = Path(fixture_dir)
    if suspect_genre(fixture_dir) != "record-hint":
        return []
    slug = fixture_dir.name
    unstripped_path = fixture_dir / "unstripped-tree.gedcomx.json"
    if not unstripped_path.exists():
        return [
            f"genre 'record-hint' commits unstripped-tree.gedcomx.json identical to its starting "
            f"tree, and this fixture has none — run `strip --slug {slug} --none`"
        ]
    try:
        same = _load_json(unstripped_path) == _load_json(fixture_dir / "starting-tree.gedcomx.json")
    except (json.JSONDecodeError, OSError):
        return []  # a parse failure is reported by the caller's own checks
    if same:
        return []
    return [
        f"genre 'record-hint' declares nothing stripped, but unstripped-tree.gedcomx.json and "
        f"starting-tree.gedcomx.json differ — re-run `strip --slug {slug} --none`, or fix the genre"
    ]


def subject_person_errors(research: Any, tree: Any) -> list[str]:
    """Hard-error check: each `project.subject_person_ids` entry names a real subject.

    A placeholder is an error: in production a project's subject is a real
    FamilySearch id or nothing, so a subject id containing "TODO" only exists in a
    fixture, and a run that reads one may refuse to start (issue #4910). A PID-less
    fixture keeps `PID-TODO` in `fixture.json`'s `source_pid`, which is provenance
    only, and names the subject's tree id (`I1`) here. Matched case-insensitively
    anywhere in the entry, so `PIDTODO` is caught too. No pattern tells the
    surname Todo from the marker, so a subject slug built from a name holding
    "todo" (`p-ivan-todorov`) is refused as well: name a PID-less subject `I1`, as
    the authoring skill says. A real FamilySearch id cannot match, its alphabet
    having no vowels. It is an error even when the tree holds a person with that id.

    Any other entry must name a person in the starting tree: the engine requires
    every subject id to be a tree person, so a typo'd id lints clean otherwise and
    fails the run's tree tools mid-run. `e2e.author validate` runs this same check.
    A malformed research shape returns nothing (the schema check reports it), and a
    malformed tree skips the tree-person half.
    """
    project = research.get("project") if isinstance(research, dict) else None
    ids = project.get("subject_person_ids") if isinstance(project, dict) else None
    if not isinstance(ids, list):
        return []
    persons = tree.get("persons") if isinstance(tree, dict) else None
    tree_ids = (
        {p.get("id") for p in persons if isinstance(p, dict) and isinstance(p.get("id"), str)}
        if isinstance(persons, list)
        else None
    )
    errors: list[str] = []
    for sid in ids:
        if not isinstance(sid, str):
            continue
        if "todo" in sid.casefold():
            errors.append(
                f"starting-research.json: project.subject_person_ids names {sid!r}, a placeholder: "
                f"a project's subject is a real FamilySearch id or a tree person id, never a TODO "
                f"marker. Name the subject's tree id (e.g. `I1`) and rename that person in "
                f"starting-tree.gedcomx.json to match, as `author scaffold --subject-id I1` writes a "
                f"PID-less fixture; `source_pid` keeps the PID-TODO provenance marker."
            )
        elif tree_ids is not None and sid not in tree_ids:
            errors.append(
                f"starting-research.json: project.subject_person_ids names {sid!r}, which is not a "
                f"person in starting-tree.gedcomx.json: the run's tree tools would fail on it. On a "
                f"PID-less fixture, pass `author scaffold --subject-id <tree-id>`."
            )
    return errors


def lint_fixture(fixture_dir: Path) -> tuple[list[Suspect], list[str]]:
    """Lint one fixture dir. Returns (suspects, hard_errors).

    hard_errors are structural problems — a missing or unparseable file, a
    JSON-Schema violation, a `tree_integrity_errors` failure (dangling refs,
    duplicate ids, living persons, ancestry cycles), or a `finding_shape_errors` failure (an
    unrecognized finding field, an out-of-enum `type`/`polarity`, a duplicate
    finding id), a record-hint fixture whose two trees differ or whose
    unstripped tree is missing (`record_hint_tree_errors`), or a subject id that
    is a placeholder or names no tree person (`subject_person_errors`) — that should fail
    the run with exit 2; suspects are
    warn-only. `e2e.author validate` reaches the same schema check through
    the same `harness.schema_validator` module, so a fixture cannot pass one
    gate and fail the other.
    """
    fixture_dir = Path(fixture_dir)
    errors: list[str] = []
    findings_path = fixture_dir / "expected-findings.json"
    tree_path = fixture_dir / "starting-tree.gedcomx.json"

    for p in (findings_path, tree_path):
        if not p.exists():
            errors.append(f"missing required file: {p.name}")
    if errors:
        return [], errors

    try:
        expected = _load_json(findings_path)
    except (json.JSONDecodeError, OSError) as e:
        errors.append(f"expected-findings.json did not parse: {e}")
    try:
        tree = _load_json(tree_path)
    except (json.JSONDecodeError, OSError) as e:
        errors.append(f"starting-tree.gedcomx.json did not parse: {e}")
    if errors:
        return [], errors

    errors += [f"starting-tree.gedcomx.json: {e}" for e in validate_tree_gedcomx_json(tree)]
    errors += tree_integrity_errors(tree, "starting-tree.gedcomx.json")
    errors += finding_shape_errors(expected)
    errors += record_hint_citation_errors(fixture_dir, expected)

    # Optional: only PID-path fixtures have one. It is committed, so it is held to
    # the same structural and living-person bar as the starting tree.
    unstripped_path = fixture_dir / "unstripped-tree.gedcomx.json"
    if unstripped_path.exists():
        try:
            unstripped = _load_json(unstripped_path)
        except (json.JSONDecodeError, OSError) as e:
            errors.append(f"unstripped-tree.gedcomx.json did not parse: {e}")
        else:
            errors += [
                f"unstripped-tree.gedcomx.json: {e}"
                for e in validate_tree_gedcomx_json(unstripped)
            ]
            errors += tree_integrity_errors(unstripped, "unstripped-tree.gedcomx.json")
    errors += record_hint_tree_errors(fixture_dir)

    # Optional: a PID-less fixture under construction may not have one yet.
    research: dict[str, Any] | None = None
    research_path = fixture_dir / "starting-research.json"
    if research_path.exists():
        try:
            research = _load_json(research_path)
        except (json.JSONDecodeError, OSError) as e:
            errors.append(f"starting-research.json did not parse: {e}")
        else:
            errors += [f"starting-research.json: {e}" for e in validate_research_json(research)]
            errors += subject_person_errors(research, tree)
    errors += wrong_person_record_errors(fixture_dir, expected)

    if errors:
        return [], errors

    subjects = {
        str(sid) for sid in ((research or {}).get("project") or {}).get("subject_person_ids") or []
    }
    return check_stripping(expected, tree, research, subjects), []


def wrong_person_record_errors(fixture_dir: Path, expected_findings: dict[str, Any]) -> list[str]:
    """A wrong-person avoid in a `hint.identity: "different"` fixture must list records.

    The fixture's hint says the hinted persona is somebody else, so its
    relationship and person avoid findings name a wrong person, and the guard
    identifies a wrong person by the records it was minted from. Without the
    list such a finding falls to the weaker name-and-role edge check
    (conclusion-tree.md, Stage 1a).
    """
    try:
        meta = _load_json(Path(fixture_dir) / "fixture.json")
    except (json.JSONDecodeError, OSError):
        return []
    hint = meta.get("hint") if isinstance(meta, dict) else None
    if not isinstance(hint, dict) or hint.get("identity") != "different":
        return []
    errors: list[str] = []
    for finding in expected_findings.get("findings") or []:
        if not isinstance(finding, dict) or finding.get("polarity") != "avoid":
            continue
        if finding.get("type") not in ("relationship", "person"):
            continue
        candidate = (finding.get("details") or {}).get("wrong_candidate")
        if not isinstance(candidate, dict) or "records" not in candidate:
            errors.append(
                f"expected-findings.json: finding {finding.get('id')!r} is a "
                f"{finding.get('type')} avoid in a hint.identity \"different\" fixture "
                f"with no `wrong_candidate.records` — list every persona ARK of the "
                f"rejected candidate's records (spec §3.4.1)."
            )
    return errors


def _iter_fixture_dirs(fixtures_root: Path) -> Iterable[Path]:
    return sorted(
        p
        for p in fixtures_root.iterdir()
        if p.is_dir() and (p / "expected-findings.json").exists()
    )


def _resolve_target(arg: Path) -> Path:
    """Resolve a positional argument to a fixture directory.

    Accepts either a path to a fixture dir (used as-is if it exists) or a
    bare slug, which is resolved against DEFAULT_FIXTURES_ROOT. A bare slug
    works from any cwd because the root is absolute. If neither resolves to
    an existing directory, the path form is returned so lint_fixture emits
    the usual "missing required file" error against it.
    """
    if arg.exists():
        return arg
    candidate = DEFAULT_FIXTURES_ROOT / arg
    if candidate.is_dir():
        return candidate
    return arg


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(
        prog="e2e.validate_fixture",
        description="Lint e2e fixtures for stripping completeness.",
    )
    parser.add_argument(
        "fixture_dirs",
        nargs="*",
        type=Path,
        help=(
            "Fixtures to lint: either a path to a fixture dir or a bare slug "
            f"(resolved against {DEFAULT_FIXTURES_ROOT})."
        ),
    )
    parser.add_argument(
        "--all",
        action="store_true",
        help=f"Lint every fixture under {DEFAULT_FIXTURES_ROOT}.",
    )
    args = parser.parse_args(argv)

    targets: list[Path] = [_resolve_target(p) for p in args.fixture_dirs]
    if args.all:
        if not DEFAULT_FIXTURES_ROOT.exists():
            print(f"Fixtures root not found: {DEFAULT_FIXTURES_ROOT}", file=sys.stderr)
            return 2
        targets += list(_iter_fixture_dirs(DEFAULT_FIXTURES_ROOT))
    if not targets:
        parser.error("pass at least one fixture dir, or --all")

    any_hard_error = False
    total_suspects = 0
    for fixture_dir in targets:
        suspects, errors = lint_fixture(fixture_dir)
        name = fixture_dir.name
        if errors:
            any_hard_error = True
            for e in errors:
                print(f"ERROR  [{name}] {e}", file=sys.stderr)
            continue
        if not suspects:
            print(f"OK     [{name}] schema valid, all findings appear stripped")
            continue
        total_suspects += len(suspects)
        genre = suspect_genre(fixture_dir)
        for s in suspects:
            print(format_suspect(name, s, genre))

    if any_hard_error:
        return 2  # structural problem — fix the fixture files
    if total_suspects:
        # Warn-only: surface suspects but don't block. The author reviews.
        print(
            f"\n{total_suspects} name-overlap warning(s) — advisory, not a "
            f"failure. Each is a person still in the tree whose name resembles "
            f"an answer; confirm none is the actual stripped answer. Unsure "
            f"about one? Ask Claude in this session: \"Is tree person <PID> "
            f"the answer to finding <id> in this fixture? If so, strip it and "
            f"re-run.\"",
            file=sys.stderr,
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
