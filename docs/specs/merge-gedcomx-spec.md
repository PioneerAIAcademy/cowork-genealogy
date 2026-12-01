# `merge_gedcomx` — Spec (rev. 3, read/write tools)

> **Status:** Rev. 3 (2026-06-19) folds in Dallan's decision to expose the merge
> as **read/write MCP tools** instead of a util the skill calls and then
> re-serializes. The pure core (`mergeGedcomx`, §5) is unchanged; it is now
> wrapped by **two tools** (§5b) — `merge_record_into_tree` and
> `merge_tree_persons` — that read the project files off disk, merge, remap
> `research.json`, validate, and persist atomically. Rev. 2 decisions (Dallan +
> Richard) are in §4; #2 is amended there. The old §11
> "remaining clarification" is now resolved.
>
> **Update (2026-07-18, per tree-materialization):** the Mode-1 write tool
> `merge_record_into_tree` has been **retired** (0 live calls; superseded by
> `materialize_facts` — see `tree-materialization-spec.md` §9). The pure core
> and **both** modes are unchanged. **Mode 1 (cross-document) is now reached only
> by `merge_warnings`**, which folds the candidate in memory for its dry-run
> coherence checks and never writes; it independently exercises
> `sanitizeCandidate` / `validateCandidateGedcomx`, so those and Mode 1 stay.
> Only **Mode 2** (`merge_tree_persons`) retains a write tool. Sections below
> that describe `merge_record_into_tree` as a live tool are historical — read
> "the Mode-1 fold path" as `merge_warnings`'s in-memory merge.

A deterministic merge of two GedcomX documents (or of two persons within one
document), given an explicit list of person-id pairs to collapse. For each pair
the **first** id survives and the **second** is folded into it. A pure core
(`mergeGedcomx`, §5) does the data merge; **two thin MCP tools** (§5b) own the
filesystem I/O, the `research.json` remap, validation, and persistence.

```
// Tool — fold a candidate record into the tree (writes tree.gedcomx.json):
merge_record_into_tree({ projectPath, candidateGedcomx, merges })
//   merges = [ [target_id, candidate_id], ... ]

// Tool — merge two persons already in the tree (writes both files):
merge_tree_persons({ projectPath, merges })
//   merges = [ [survivor_id, collapsed_id], ... ]  (both ids in the tree)
```

Source issue: <https://github.com/PioneerAIAcademy/cowork-genealogy/issues/250>.
Reviewed by Dallan / Richard (see §4).

---

## 1. Why this exists

The `tree-edit` skill (`tree-edit/SKILL.md` §"Person merging" at `d0915210`)
performed a merge **by hand** — the LLM was instructed to dedup names,
dedup facts, repoint relationships, and delete the deprecated person (Steps
1–5). That was error-prone (ID collisions, missed references). This spec replaces the
hand-done merge with one **deterministic function** so the result is reliable
and testable. The requirement: *"Make sure that the tree-edit tool calls that
function."*

The **pure core** (`mergeGedcomx`, §5) does the **tree data merge only**. It
deliberately does NOT:
- decide *which* people are the same — the caller supplies the `merges` pairs
  (§4, Dallan's FINAL DECISION),
- touch `research.json`, the filesystem, or run validation — those belong to the
  **tool wrappers** (§5b), which own persistence and the cross-file remap (§10),
- run warning checks — the merge tools refuse a write that introduces an
  unjustified genealogical warning, so the plausibility check is at the write
  boundary rather than a pass the caller runs afterwards.

---

## 2. The real-world scenario (Dallan's framing)

> *"If we have a person with relatives that we are researching as the target,
> and we have a census record where that person appears, also with relatives,
> then we need to merge everyone in the census into the target person with
> relatives, which may update some relatives and add new relatives."*

So both sides are **whole-tree** documents. The caller (e.g. `tree-edit`, having
used `same_person` / `proof-conclusion` to score who-is-who) decides the
pairs: focus↔focus, and likely father↔father, mother↔mother, maybe spouse↔spouse
and child↔child. Whatever isn't paired is simply **carried in as a new relative**.

---

## 3. Evidence base (seen directly in the repo / reference)

| Fact | Source (seen directly) |
|------|------------------------|
| Closest sibling tool operates on **SimplifiedGedcomX** | `packages/engine/mcp-server/src/tools/same-person.ts` |
| `SimplifiedFact` has `primary?: boolean`; `SimplifiedName` has `preferred?: boolean` (so "keep both, mark 1 preferred" is representable) | `SimplifiedFact.primary` / `SimplifiedName.preferred` in `packages/engine/mcp-server/src/types/gedcomx.ts` |
| `SimplifiedFact = { id, type, primary?, date?, standard_date?, place?, standard_place?, value?, assertion_id?, sources? }` — `standard_place` is the standardized hierarchical place name (added 2026-06-05); equivalence uses it, falling back to free-text `place`. `assertion_id` is the backlink to the assertion the fact was minted from; `mergeFactGroup` **drops it unless every member carries the same one**, because the merged fact takes its best date and best place from possibly different members and must not claim an assertion whose value it no longer carries. Deliberately conservative: it also drops when one member simply has none, since the winning value may have come from that member and the merge cannot read `research.json` to tell. Unlike `tree_edit`'s equivalent detach it does not warn — `mergeGedcomx` returns a document and has no warnings channel | `SimplifiedFact` in `packages/engine/mcp-server/src/types/gedcomx.ts` |
| Marriage/couple facts live on the **relationship** (`SimplifiedRelationship.facts`), not the person | `SimplifiedRelationship` in `packages/engine/mcp-server/src/types/gedcomx.ts` |
| IDs `I/N/F/R/S` unique within their array (restart at 1 per doc → collisions on merge) | `docs/specs/simplified-gedcomx-spec.md` |
| `gedcomx-convert.ts` exports `toSimplified`/`toGedcomX` (+ `collectFacts`/`standardizePlaces`/`toSimplifiedStandardized`) — **no ID-remap or dedup helper there** | `packages/engine/mcp-server/src/utils/gedcomx-convert.ts` |
| The pure core `mergeGedcomx` (§5–§7) is **already implemented and unit-tested** — the §5b tool wrappers are shipped | `src/utils/merge-gedcomx.ts` (728 lines), `tests/utils/merge-gedcomx.test.ts` |
| The hand-done merge protocol this replaces | `tree-edit/SKILL.md` §"Person merging" at `d0915210` |

Richard attached FamilySearch's **`MobMergeUtil.java`** (the match-system merge)
to the source issue as an *ideas* reference — explicitly **not** a straight port. The exact
equivalence/selection logic extracted from it (with line refs) is in §7 and §12.

---

## 4. Decisions from review (Dallan / Richard)

These were **open questions** in the draft; now answered — recorded verbatim-ish
so implementation doesn't re-litigate:

| # | Question | Decision |
|---|----------|----------|
| 1 | Simplified vs full GedcomX | **Simplified.** |
| 2 | Util only, or also an MCP tool wrapper | **Amended rev. 3 → pure core + two read/write tools** (note below). Was "util only"; the whole-tree persistence + atomic remap requirement changed the call. |
| 3 | Source dedup key | **`title`.** |
| 4 | Who decides which persons merge | **The caller does.** merge_gedcomx "should be told which people to merge by taking a list of id-pairs to merge." Two modes (§ signature). |
| 5 | `ark` conflict on a merged person | **Keep target's ark.** |
| 6 | Integration shape (cross-doc vs in-tree) | **Whole-tree target + whole-tree candidate** (cross-document). Plus a same-document mode (candidate = null) for merging two persons already in the target. |
| 7 | Conflicting facts — keep both or pick best | **Keep both, but mark one as primary/preferred.** Never throw names or facts away. *Additionally:* **merge equivalent** names/facts (one is a less-specific version of the other) and take the more-specific value. A merge marks no fact `primary`: `primary` follows a claim (Decision 34 of `docs/plan/conclusion-tree.md`). It keeps each input's flag, and for **Birth/Death/Christening/Burial** never leaves two (the survivor's own keeps it). |

Richard's clarification (confirmed by Dallan): SimplifiedGedcomX allows multiple
facts of a type, even Birth/Death, with a `primary` marker. Which one is primary
is a conclusion, so the merge leaves it to a claim (Decision 34 of `docs/plan/conclusion-tree.md`); it only keeps
one flag per single-occurrence vital type. For every type, merge equivalents.
**Never discard unmerged names/facts.**

**Amendment to #2 (2026-06-19, Dallan).** "Util only, no separate merge-gedcomx
tool" assumed the skill could call the util and persist the result itself. It
can't usefully: the merged document is the **whole tree**, so handing it back for
the skill to re-serialize through `Write` reintroduces the large-JSON-write
failure mode `record-extraction` §5 contorts to avoid, and the §10 cross-file
remap must be **atomic** with the tree write. Decision: keep `mergeGedcomx` as the
pure, tested core (§5) and expose it through **two thin MCP tools** (§5b). The two
former "modes" become the two tools — a `mode` parameter is deliberately *not*
exposed (§5b explains why).

---

## 5. Pure core — `mergeGedcomx`

The internal, side-effect-free merge. Operates on **SimplifiedGedcomX**
(`{ persons[], relationships[], sources[], places[] }`); any of
`relationships`/`sources`/`places` may be absent on an input and is treated as
empty (never throw on a missing array). Candidate `places[]`, malformed or
dangling person-level source refs, and the record-only person/source fields
(`principal`, `resource_type`, `coverage`) are tolerated on input but never
enter the result — the persisted tree format has none of them (see §5b.2, §6.3, §6.7),
and the tool layer strips them from candidates with a warning before the merge
(`sanitizeCandidate`, §5b.2). It is
**not** advertised as an MCP tool on its own — the two tools in §5b wrap it.

```typescript
function mergeGedcomx(
  targetGedcomx: SimplifiedGedcomX,
  candidateGedcomx: SimplifiedGedcomX | null,
  merges: Array<[string, string]>,   // [survivingId, collapsedId]
): SimplifiedGedcomX
```

The two call shapes are an **internal** distinction of the core, surfaced to
skills as two separate tools (§5b) — **not** as a `mode` argument:

- **Mode 1 — record-into-tree** (`candidateGedcomx` is a document). Each `merges`
  pair is `[targetId, candidateId]`: the candidate person collapses into the
  target, target id survives. Unpaired candidate persons are carried in as new
  relatives. → tool `merge_record_into_tree`.
- **Mode 2 — within-tree** (`candidateGedcomx` is `null`). Each `merges` pair is
  `[targetIdA, targetIdB]`, both already in `targetGedcomx`: `B` collapses into
  `A` (A survives). Use case: "two fathers that weren't merged earlier turn out
  to be the same person." → tool `merge_tree_persons`.

Returns a **new** `SimplifiedGedcomX` (pure — inputs are not mutated).

---

## 5b. Tool wrappers — `merge_record_into_tree` and `merge_tree_persons`

Two MCP tools wrap the pure core. Both read the project files off disk (the way
`validate_research_schema` does), call `mergeGedcomx`, validate the result, and
persist atomically. **The merged tree is never returned to the model** — that is
the whole reason these are tools and not a returned document. They return a
compact summary (§5b.3).

**Why two tools, not one with a `mode` flag.** The skill always knows which it
needs — it either holds a candidate record (just ran `record_read`) or it is
collapsing two persons already in the tree — so the mode is a consequence of the
task, not something to detect. The two have **different parameters and different
side effects** (below). A `mode` argument would be redundant with candidate
presence and would let the model emit a contradictory call; a single tool's
null-candidate sentinel also risks a skill handing the whole tree in as its own
"candidate" (silent person duplication). Two named tools make the model select by
intent and make the within-tree merge structurally unable to take a candidate.

### 5b.1 Inputs (camelCase at the boundary; persisted docs stay snake_case)

```typescript
// Mode 1
merge_record_into_tree({
  projectPath: string,                 // dir holding tree.gedcomx.json + research.json
  candidateGedcomx: SimplifiedGedcomX, // the record to fold in (passed inline)
  merges: Array<[string, string]>,     // [targetId, candidateId]
})

// Mode 2
merge_tree_persons({
  projectPath: string,
  merges: Array<[string, string]>,     // [survivorId, collapsedId], both in the tree
})
```

- `candidateGedcomx` is passed **inline**: it is one record (not the whole tree)
  and the skill already holds it from `record_read`, so the tool need not know the
  `results/` sidecar machinery. (A future `candidate-by-reference` input —
  `log_id` + `recordId` read from a sidecar — is a natural extension, out of scope
  for v1.) Simplified-GedcomX only; a caller holding full GedcomX converts via
  `toSimplified` first.
- The tools read `tree.gedcomx.json` **fresh from disk**, so `merges` ids are
  checked against current on-disk state, not the model's possibly-stale context. A
  survivor id absent from the on-disk tree is a clear error (§8) that surfaces
  staleness instead of misbehaving silently.

### 5b.2 Persistence — validate-before-persist, atomic, mode-aware

Sequence inside each tool:

1. Read `tree.gedcomx.json` (and, for `merge_tree_persons`, `research.json`).
   **`merge_record_into_tree` only:** sanitize the inline candidate first —
   drop top-level `places[]`, every person-level source ref that is not a
   well-formed `{ref, page?, quality?}` naming a source in the candidate,
   person-level `principal`, and source-level `resource_type`/`coverage`
   (legal in tool output like a `record_read` answer, not in the tree
   format); drop sources with no `title` and every ref to them, and
   relationships that are not ParentChild or Couple (after stripping
   FamilySearch's type-URI prefix) or that name a person absent from the
   candidate; mint missing name, fact and relationship ids, set a missing
   `gender` to `Unknown` and a missing `given`/`surname` to `""`; and, when the
   candidate has no `sources` but carries `citation` or `collectionTitle` (a
   `record_read` answer compacted at the MCP boundary,
   `record-read-tool-spec.md` §6–§7), build one source `S1` from them — with a
   warning per kind, then validate the sanitized candidate
   (`sanitizeCandidate` + `validateCandidateGedcomx` in `merge-shared.ts`).
   `merge_warnings` sanitizes identically so the dry-run merges the same
   document the writer would.
2. Run `mergeGedcomx` (§5–§7) to build the new tree in memory.
3. **`merge_tree_persons` only:** remap `research.json` person-id references from
   each collapsed id → its survivor id (§10). First, `hit_verdicts` keeps one row
   per (`log_id`, `hit_id`, `person_id`), `hit_id` compared by bare id
   (`foldHitVerdictCollisions`): where the collapsed person and its survivor
   each have a verdict on one hit, the collapsed person's row is removed when
   the two give the same `verdict` and `new_vital_info`, and the survivor's row
   stands with its id and rationale (one warning per fold). When they differ,
   the merge writes nothing and is refused naming both rows (§8). A folded row
   is not counted in `researchRefsUpdated.hit_verdicts`, which counts the rows
   re-keyed.
4. **Validate the in-memory result** with the project validator before anything
   touches disk. If the merge introduces an error, **write nothing** and return
   the errors (§8); a pre-existing error the merge did not introduce rides as a
   warning.
5. **`merge_tree_persons` only: the pair and namesake checks**, on the project as
   it stood before the merge, with the starting tree's person ids. All four run
   and their findings come back together (§8 gives each one's lines and
   routing): `joinedPairRefusals` (a Couple or ParentChild relationship joins the
   pair) and `survivorOrderRefusals` (a FamilySearch or starting-tree person would
   fold into one that is neither) in every project, and `mergeNamesakeRefusals`
   and `mergeCarryRefusals` (`research-append.ts`) when a pair member holds a
   `namesakes` row. Those two use `research_append`'s namesake cap
   (`namesakeVerdicts`: a probable or confident link to a person with a recorded
   namesake stands only when something in its record ties it to them), keyed on
   the row holder whichever side of the pair it is on: each live probable or
   confident link of the other member is judged as the row holder's, and nothing
   comes across from a record linked to either member while none of its live
   probable or confident links to them passes. A spouse, parent or child of the
   row holder whom the same call merges with someone is judged as the person the
   merge makes: the survivor's id, every copy's names, facts and person-level
   sources, and every copy's links pointed at it. The row holder's own links are
   judged on that same projection. Any finding writes nothing and
   returns `{ ok: false, errors }` with no `reason`; no `warningJustifications`
   entry passes it, and running before the warning gate means a caller is never
   asked to justify warnings for a merge that is then refused.

   Measured at ed4f73911 over the 6 committed `merge_tree_persons` calls (7
   pairs), by `packages/engine/mcp-server/dev/measure-namesake-cap.ts` (which runs
   `eval/harness/scripts/dump_namesake_call_states.py`): no pair is joined by a
   relationship, and none folds a FamilySearch or starting-tree person into one
   that is neither (0 of 7 each). No committed research document records a
   namesake yet (0 of 560), so the namesake checks have refused nothing in a committed run. With rows
   planted on the survivors, on the folded persons, or on both,
   `mergeNamesakeRefusals` refuses 7, 12 and 19 links, every one in a correct
   merge of two copies of one person whose row holder lacked what tied the other
   copy's records, and `mergeCarryRefusals` finds a trigger source in 2 of 7, 3 of
   7 and 5 of 14 directions.
5a. **`merge_tree_persons` only: the link checks** (`mergeLinkCheckRefusals`,
   `research-append.ts`), on the project after the merge: the merged tree, where
   the survivor holds both copies' facts, and the remapped research. Each live link
   the merge moves onto a survivor is judged as a `research_append` update
   re-pointing it there: the contradiction cap
   (`coreIdentifierContradictionInvariants`), the move rule
   (`unexplainedMoveInvariants`) and the score gate's fabrication arm
   (`personEvidenceScoreInvariants`, as an update). A link with no score is not
   asked for one; a scored link needs a `same_person` score recorded for the
   survivor. One difference from a direct write: a birth place the coordinate
   lookup does not resolve is not a contradiction here, so a slow lookup cannot
   refuse a correct merge; a different country still is. The cap's attached-births
   arm judges a moved link against the survivor's combined attachments, so a
   merge that brings a contradicting attachment onto a person caps the links it
   moves; it reads an unresolved place as near too, so it fires less here than
   on a direct write, and the survivor's own links are not re-judged. Any finding writes
   nothing and returns `{ ok: false, errors }` with no `reason`, before the
   warning gate.

   **Rejected pairs come first** (`mergeRejectedPairRefusals`, lead ruling
   2026-10-20): a merge cannot bring back a pair the researcher rejected. It is
   refused when (a) a live link the merge moves lands on a pair `rejected_links`
   names for the survivor, or (b) a rejection the merge moves lands on a pair the
   survivor links live. Checked before the moved-link early return, since (b) moves
   no link. A link that already stood on a rejected pair before the merge (a
   project written before a rejection retired its link) is not this merge's doing
   and is not refused. No justification overrides it.

   Measured over the same calls by §3b of
   `packages/engine/mcp-server/dev/measure-namesake-cap.ts`: one call moves live
   links (7, all probable, none scored, in a correct merge) and none is refused.
   With the direct-write rule, where an unresolved birth place counts as far
   apart, a run whose lookups timed out refused 5 of those 7.
6. **`merge_tree_persons` only: the warning gate** (`checkWarningGate`). A
   merge that introduces an unjustified genealogical warning writes nothing
   and returns `reason: "unjustified_warnings"` (§8); a warning that stood on a
   collapsed person before the merge is matched against its survivor, not read
   as introduced. The merge also raises **claim warnings** (Decision 13 of
   `docs/plan/conclusion-tree.md`, `src/validation/merge-claim-warnings.ts`),
   justified the same way: research_append's claim rules 2 (one per slot), 9
   (polarity) and 12 (proved identity) re-run on every summary before and
   after the merge, and each finding present after and absent before is a
   warning (collapsed ids rewritten to the survivor outside quoted claim labels
   before comparing, and each run of person ids compared sorted, so a finding
   standing on the collapsed person is not raised again); and an edge the merge
   leaves joining a pair a `disproved` claim covers is one, unless a pre-merge
   edge of the pair, through the collapse, was covered by a claim that still
   covers it. A disproof naming a subtype covers only that subtype, untyped and
   Biological reading as one; an untyped disproof covers the whole pair. Ids are `mergeClaim|<rule>|<summaryId>|<hash>` and
   `mergeRuledOut|<relationshipId>`; each names the survivor its message
   names, else the first. They fire only where a summary carries claims.
   Separately, each merge pair no identity claim covers raises
   `mergeIdentity|<survivor>|<collapsed>` (Decision 13 of `docs/plan/conclusion-tree.md`), which fires with no claims at
   all: covered means a live affirmed `identity` claim at `probable` or better that
   is either a `same_as` naming the pair with one live cited assertion linked to both
   (a record that ties the two; two records each tied to one do not), or a record
   identity naming one of them whose persona is tied to the other. The user's
   instruction, quoted, is its justification.
7. Persist. `merge_record_into_tree` writes **only `tree.gedcomx.json`**
   (`research.json` is unchanged — see §10). `merge_tree_persons` writes **both**
   files **both-or-neither** (write both temps → rename both back-to-back). Note:
   two renames are **not** truly atomic on POSIX, so a crash *between* the renames
   leaves tree=new / research=old; the back-to-back ordering shrinks that window to
   microseconds and the next `validateProject` on open detects the inconsistency.
   Use the shared `atomicWriteBoth` helper (`validate-project-refactor-spec.md`
   §10) — don't hand-roll it.

Net guarantee: the on-disk files are always schema-valid after the call, and
`validate-schema` becomes a backstop rather than the primary safety net.

> **Recovery, not undo.** Validate-before-persist guarantees the result is
> **schema-valid**, not **correct**: merging the wrong two persons passes validation
> and overwrites the prior (separate-persons) state irrecoverably — the tools add no
> undo. Because a deterministic merge is *faster and more trusted* than the hand-merge
> it replaces, the blast radius of a confident mistake is higher, not lower. Before
> these tools land, confirm the project folder has version history to fall back on
> (git-tracked, or the viewer's snapshots). The tools write no `.bak` — nothing
> read it and the feedback bundler shipped it unredacted — so version history is
> the only recovery path. The data is the user's irreplaceable research.

> **Implementation note.** `validateProject` (`src/validation/validator.ts`) today
> only takes a `projectPath` and reads from disk. Step 4 needs an **in-memory**
> entry point that validates already-parsed `research`/`tree` objects: extract the
> body of `validateProject` to accept the two objects, and keep the path-based
> function as a thin reader in front of it. Full spec:
> `docs/specs/validate-project-refactor-spec.md`.

### 5b.3 Return value (compact summary — never the tree)

```typescript
{
  ok: true,
  filesWritten: string[],              // ["tree.gedcomx.json"] or both
  pairs: Array<{                       // one per merge
    survivorId: string,
    namesMerged: number, namesKept: number,
    factsMerged: number, factsKept: number,
    primarySet: string[],              // vital fact types holding a carried-over primary after the merge (a merge sets none)
    genderConflictKeptSurvivor: boolean,
  }>,
  newRelatives: string[],              // Mode 1 — ids of carried-in new relatives
  researchRefsUpdated: {               // Mode 2 only; absent/zero for Mode 1
    subject_person_ids: number, person_evidence: number,
    rejected_links: number, timelines: number,
    proof_summaries: number, namesakes: number,
    hit_verdicts: number,
  },
  validation: { valid: true, warnings: string[] },
}
```

The skill narrates from this (e.g. "folded the census father into I3; added the
mother as new relative I7") without ever holding the merged tree. On validation
failure the result is `{ ok: false, errors: string[] }` and no files are written.

Every field here is derivable by the wrapper from `mergeGedcomx`'s returned
document plus its inputs — **the shipped core needs no change.** `newRelatives` is
`result.persons` ids minus the target ids minus the survivors; the merged/kept
counts come from comparing each survivor's pre-merge union (target survivor +
collapsed candidate person) against the post-merge survivor; `primarySet` and
`genderConflictKeptSurvivor` read off the result. The `{candidateId → newId}`
backlink is deliberately dropped — it lives only in the core's internal id map, and
recovering it would mean replicating private allocation order; bare new ids are
enough for narration.

---

## 6. The merge algorithm

**Phase order (sequence matters — later phases depend on earlier maps):**
(1) validate `merges` (§6.1); (2) build the person-id map *and* the source-id map,
including source dedup-by-title (§6.2, §6.6); (3) rewrite **all** cross-references
through those maps; (4) collapse each pair at the person level (§6.3); (5) carry
over + dedup relationships (§6.5); (6) final pass to re-id any duplicate fact/name
id (§6.8). Building the id maps *before* collapsing is what lets §6.3's
ref-rewriting resolve source ids — otherwise §6.3-before-§6.6 is circular.

### 6.1 Validate `merges` (`validateMerges`)
- `target` must have at least one person and `merges` must be non-empty — else
  throw (§8).
- No id may appear twice on the **survivor** side, nor twice on the **collapsed**
  side (`firstDuplicate`) — else throw.
- **Mode 2 only:** an id may not be both a survivor and a collapsed id — that is a
  merge chain (`a→b, b→c`), rejected to keep the remap deterministic. In Mode 1 the
  survivor ids (target namespace) and collapsed ids (candidate namespace) are
  independent, so the same string appearing on both sides is **not** a chain and is
  allowed.
- Every survivor id must exist on the target side; every collapsed id must exist on
  the candidate side (Mode 1) or the target side (Mode 2) — else throw.

### 6.2 ID remapping (Mode 1 — the core collision problem)
Both documents number `I/N/F/R/S` from 1, so candidate ids collide with target
ids. Procedure:
1. `targetGedcomx` keeps **all** its ids unchanged.
2. For each prefix, find the max number used in `targetGedcomx` and allocate
   surviving candidate ids **above** it.
3. Build a per-kind `candidateId → newId` map so every cross-reference
   (relationship `parent`/`child`/`person1`/`person2`, source `ref`s) is
   rewritten. **Exception:** for each `[targetId, candidateId]` pair, the
   candidate person id maps to the **target id** (the collapse).
> Remap **globally** within each prefix so no collision is possible regardless
> of whether N/F ids are per-person or per-document unique.

Mode 2 needs no remap (single document); it only repoints refs from each
collapsed id to its surviving id and drops the collapsed person.

### 6.3 Collapse each merge pair (person-level)
For each `[survivor, collapsed]` pair, merge the collapsed person **into** the
survivor (survivor id is kept):
- **`ark`** — keep survivor's. If survivor has none and the other does, adopt it.
- **`gender`** — keep survivor's if present; else the other's. (If both present
  and differ, keep survivor's; `check-warnings` flags the conflict downstream.)
- **Names** — union, then **merge equivalent names** and **keep all distinct
  names** (§7.1). Exactly one resulting name is marked `preferred`.
- **Facts** — union (person facts), then **merge equivalent facts** and **keep
  all distinct facts** (§7.2). No fact is marked `primary`; at most one input
  flag per Birth/Death/Christening/Burial survives.
- **Person source refs** — union, remapped through the source id map (Mode 1),
  then deduped by `ref`+`page`, the same rule relationship refs follow. A
  carried (non-paired) candidate person keeps its remapped refs. Mode 2 folds
  the collapsed person's refs into the survivor the same way. Only refs that
  survived the tool layer's candidate sanitize (§5b.2) reach the core.

### 6.4 Non-paired candidate persons (Mode 1)
Carried into the result with **remapped** ids — these are the "new relatives."
No automatic dedup against target persons (the caller decides merges; §4 #4).

### 6.5 Relationships
Every candidate relationship is carried over (Mode 1) / retained (Mode 2) with:
- `id` remapped (Mode 1 only),
- `parent`/`child`/`person1`/`person2` rewritten through the id map (collapsed
  ids → survivor ids; others → remapped),
- relationship-level `facts` and `sources` ref-rewritten; couple/marriage facts
  merged per §7.2 when the same couple appears on both sides.
Then **dedup**: collapse duplicate relationships into one, **folding the
duplicate's facts, source refs and notes into the kept relationship** (so e.g. a
candidate couple's Marriage fact is not lost when the same couple already exists
on the target). Compare endpoints **after** remap; for `Couple`, treat
`{person1, person2}` as an **unordered set** (the two docs may list the partners
in opposite order). A self-referential relationship produced by a collapse
(parent == child / person1 == person2) is dropped.

Two relationships are duplicates when `relationshipMatches` says so: same `type`
and endpoints, and their **subtypes agree or either is absent**. An untyped edge
is a less specific statement of the same relationship, so it folds into a typed
one; two different explicit subtypes are two relationships and both survive — a
Step and a Biological parent on one pair are not one edge recorded twice.

The **first match in document order survives**, and it takes the more specific
statement: a surviving untyped edge adopts the subtype of the typed edge folding
into it. So merging the same two documents in either order gives the same shape.

This is deliberately looser than `relationshipKey`, which carries the subtype
and answers "which tree object is this" for `tree_diff`. Deduping by the exact
key would leave an untyped edge sitting beside the typed edge it restates.

### 6.6 Sources
Candidate `sources[]` merged into target `sources[]`:
- **Dedup by `title`** (§4 #3). A deduped candidate source's id maps to the
  matching target source id; a surviving candidate source gets a remapped id.
- All candidate source `ref`s (on persons/names/facts/relationships) rewritten
  to the resulting source ids.

### 6.7 `places[]`
Candidate `places[]` are **not** carried into the result. The persisted tree
format has no top-level `places` section (`tree-gedcomx.schema.json` closes the
root at `persons`/`relationships`/`sources`; facts carry place **names**), so
carrying them would persist a document the tree schema rejects. The tool layer
strips candidate places with a warning before the merge (§5b.2); a legacy
target's own `places` never reach the core: every tool heals the on-disk
tree at read (`src/validation/tree-sanitize.ts` drops the section with a
warning), so the merge operates on — and its next write persists — the
healed document.

> *Changed from rev. 3,* which carried candidate places with id-collision
> renaming. That behavior wrote trees that failed the tree JSON Schema —
> the `gedcomx-schema-drift` audit's missed-drift finding.

### 6.8 Result
`{ persons, relationships, sources }` where every merged pair's survivor
id is preserved, all candidate ids are collision-free, every cross-reference
resolves, and no names/facts were discarded. Because fact/name ids are unique
only *within their source array*, a final pass re-ids any duplicate fact/name id
so the result is globally unique (safe — nothing references fact/name ids).

---

## 7. Name & fact equivalence (keep-both semantics)

The rule throughout: **merge two entries only when one is a less-specific
version of the other; take the more-specific value; never drop a genuinely
distinct entry.**

These sections describe the **shipped** implementation in
`src/utils/merge-gedcomx.ts` (the TS function names below are the source of truth);
the MobMergeUtil ideas this adapted from, and where v1 deliberately simplifies, are
catalogued in §12.

### 7.1 Names (TS: `namesEquivalent` / `tokensCompatible` / `scoreName` / `mergeNames`)
- **Normalize** (`nameTokens`): NFD-decompose and strip diacritics (combining
  marks), lowercase, then split into alphanumeric tokens (punctuation and
  whitespace are separators); compare given tokens and surname tokens separately.
  Note: v1 does **not** strip name prefixes/suffixes like `Mr.`/`Jr.` — they
  survive as tokens and, being a superset, don't block equivalence.
- **Equivalent** when, for given tokens *and* surname tokens independently, one
  side's token set is a **subset** of the other's — treating a single-letter
  **initial** as matching any token starting with that letter (`j` ~ `john`).
- **Merge** equivalents into the **more complete** name (`scoreName` =
  letters×10 + diacritics — longer, with diacritics, wins).
- **Preferred** name = the **largest** equivalence class (most frequent across
  inputs); tie-break by `scoreName`. Mark exactly one `preferred: true`; all other
  distinct names carry no `preferred` flag at all — absence means false, the
  schema pins the field to `const: true`, and writing `preferred: false`
  persists a tree the schema rejects.

### 7.2 Facts (TS: `factsEquivalent` / `mergeFactGroup` / `mergeFacts`)
- **Equivalent** when **same `type`** AND **dates compatible** AND **places
  compatible** (`factsEquivalent`):
  - *Dates compatible* (`datesCompatible`): convert each fact's `standard_date` to
    a day range (`getDayRange`); compatible when one range **contains** the other,
    or either fact is undated. So `1900` (the whole-year range) contains
    `1900-01-10`. This is range containment, **not** field-by-field Y/M/D equality.
  - *Places compatible* (`placesCompatible`): take each fact's place chain
    (`standard_place` ∨ free-text `place`, split on commas, normalized, root-first)
    and accept when one chain is a **prefix** of the other (`Utah, United States` ≈
    `Provo, Utah, United States`), or either is absent. Uses the standardized
    *name*, not MobMergeUtil's place-**id** (§12), because that is what skills pass.
  - *Relationship / couple facts:* the "same other-person" constraint is enforced
    **structurally, not in `factsEquivalent`** — couple facts live on the
    relationship, and `dedupRelationships` only folds together facts of
    relationships with the **same (unordered, post-remap) endpoints** (§6.5), so
    only same-couple Marriage facts are ever compared.
- **Merge** equivalents (`mergeFactGroup`) → keep the **narrowest day-range** date
  (`factDateWidth`, most specific) and the **longest place chain** (most specific);
  keep the first non-empty `value`; set `primary` if any member had it; union the
  group's source refs. There are **no** "most-common" / "longest-display-text"
  tiebreaks — the width/length heuristics are the whole rule.
- **Distinct** (non-equivalent) facts are **all kept**.
- **No primary marking** (`mergeFacts`) (Decision 34 of `docs/plan/conclusion-tree.md`) — a merge never sets
  `primary`. Each fact keeps an input flag; for `type ∈ {Birth, Death, Christening,
  Burial}` (`VITAL_PRIMARY_TYPES`), when two surviving facts would both carry it,
  the one with a flag from the survivor's own facts keeps it, else the first.

### 7.3 Gender
Survivor's gender wins (§6.3). (MobMergeUtil uses majority vote across many
records, `computeMergedGender` 568; for pairwise merges the survivor-keeps rule
is the natural reduction and mirrors the ark decision.)

---

## 8. Errors

| Condition | Behavior |
|-----------|----------|
| A surviving id in `merges` not found on the target side | throw `"merge survivor id <id> not found in target_gedcomx (tree ids: <first 10>[ …and N more][; a survivor must already be in the tree — leave a new person's persona out of merges])"`; the hint clause is mode 1 only |
| A collapsed id not found (candidate side mode 1 / target side mode 2) | throw `"merge id <id> not found"` |
| An id appears twice on the same side of `merges` | throw `"invalid merges: <id> appears in multiple pairs"` |
| (Mode 2) an id is both a survivor and a collapsed id | throw `"invalid merges: <id> appears as both a survivor and a collapsed id (chains are not supported)"` |
| `merges` empty | throw (nothing to merge) |
| `targetGedcomx` missing/empty `persons` | throw a clear input error |

Tool-level (the rows above are the pure core's throws):

| Condition | Behavior |
|-----------|----------|
| `projectPath` has no `tree.gedcomx.json`, or it is invalid JSON | clear input error before merging; write nothing. Invalid JSON, or a store that fails reading the file, is marked a fault: a connector caller sees it as an error |
| `projectPath` is a real directory holding **neither** project file | write nothing; `server.ts`'s gate refuses the call first, naming `project_create` and init-project (`guardrail-enforcement-spec.md` §5); called directly the tool fails with `NO_PROJECT_REFUSAL`, marked `isError`, with no `reason`. Applies to `merge_warnings` identically |
| `merge_tree_persons` and `research.json` is missing/invalid — with `tree.gedcomx.json` present, i.e. a *broken* project | clear input error; write nothing |
| `candidateGedcomx` is not valid SimplifiedGedcomX | clear input error (reuse the exported `validateGedcomx`, `validate-project-refactor-spec.md` §10); write nothing |
| Merge result carries a **merge-introduced** validation error | **write nothing**; return `{ ok: false, errors }` (§5b.2 step 4). A pre-existing error rides as a warning; for `merge_warnings` a drift-only project returns `{ ok: true }` |
| A `merges` survivor id not found in the **on-disk** tree | staleness error (§5b.1); write nothing |
| `merge_tree_persons`: the collapsed person and its survivor each have a `hit_verdicts` row on one hit of one search, and the two differ in `verdict` or `new_vital_info` (`foldHitVerdictCollisions`, §5b.2 step 3) | write nothing; return `{ ok: false, errors }` with no `reason`, before validation. One line per pair of rows, `hit verdicts 'hv_001' on 'KWCB-111' (match, new_vital_info false) and 'hv_002' on 'I13' (not_a_match, new_vital_info false) judge hit 'ark:/61903/3:1:3Q9M-CSK3-ZSLR' of log_001 differently: this merge would make them two rows for one hit and person.`, then `Nothing was written. A merge leaves one verdict per hit and person, so it folds the two rows only when they give the same verdict and new_vital_info. Bring each listed pair into agreement, then merge again: have evaluate-search-results re-judge the hit against one row's person, and its research_append updates that row's verdict.` Two rows that agree are not refused: the collapsed person's is removed, with a warning `hit verdict 'hv_002' on 'I13' folded into 'hv_001' on 'KWCB-111': both judge hit '…' of log_001 match with new_vital_info false, so 'hv_001' and its rationale stand.` |
| `merge_tree_persons`: a Couple or ParentChild relationship joins a pair's two members, in either order, in any project (`joinedPairRefusals`) | write nothing; return `{ ok: false, errors }` with no `reason` (§5b.2 step 5). One line per relationship, `relationship 'R1' (ParentChild) joins 'I50' and 'I51', a pair in this merge: merging them would turn it into a self-relationship and drop it, with its facts and sources.`, then `Two people a relationship joins are not one person: do not merge them. Report the relationship. If it is itself wrong, that is a separate correction for the researcher to make from a record, not a step to clear this refusal.` |
| `merge_tree_persons`: a pair would fold a FamilySearch-id or starting-tree person into one that is neither (`survivorOrderRefusals`) | as above. One line per pair, `pair ['I60', 'KWCB-333'] would fold 'KWCB-333', a FamilySearch or starting-tree person, into 'I60', which is neither.`, then `Write each listed pair the other way round, so the FamilySearch or starting-tree person survives.` |
| `merge_tree_persons`: a pair member holds a `namesakes` row, and the namesake cap refuses a live probable or confident link of the other member judged as the row holder's (`mergeNamesakeRefusals`) | as above. One line per link, `person_evidence 'pe_001' on 'I7' would stand under the namesake row 'ns_001' of 'KWCB-111' after this merge: nothing in source 'src_001' ties assertion 'a_001' to 'KWCB-111'.` (naming only the rows that still cap the link: a row the age exemption of `research-append-tool-spec.md` §5 lifts for its record is left out) and the cap's reason clauses, plus `Do not lower it: 'I7' was created from this record.` when the other member was made from that source alone, or, when the cap would allow the link on the other member itself, `Do not lower it: on 'I20' it is tied by 'I20''s own relatives or earlier links, which 'I21' does not share in the tree.` Then one routing paragraph (`MERGE_LINK_ROUTING`): tie each listed record to the row holder, by adding the duplicate relative pair to the same merge or by recording the relationship first (`tree_edit` `add_relationship`); a link not marked "do not lower it" may instead be lowered to `speculative` by person-evidence, naming the namesake, and the facts and relationships listed from that record must then come off the other person too; if the record is the namesake's, do not merge |
| `merge_tree_persons`: a pair member holds a `namesakes` row, and the merge would carry onto it a name, fact, person-level source or relationship of the other member citing a record that has a link to either member and no live probable or confident link to them that passes the cap (`mergeCarryRefusals`, `carryTriggerSources`) | as above. One line per item and research source, `fact 'F2' (Residence) on 'I7' cites 'S5' (research source 'src_005'), and no probable or confident link from that record to 'I7' or 'KWCB-111' passes the namesake cap ('pe_005' refused above). The merge would carry it onto 'KWCB-111', who has a recorded namesake.`; an item that folds into one of the row holder's reads `name 'John Smith' on 'I9' would fold into 'KWCB-111''s and add the citation 'S1' (research source 'src_001'), ...` and is judged only on the refs it adds. Each link reads `'pe_…' speculative`, `withdrawn`, `refused above` or `untied on '<row holder>'`. Then one routing paragraph per row holder: remove each listed fact or relationship from the other member with `tree_correct` `remove` (the row holder's own matching one stays); remove nothing from a record whose link says "do not lower it"; no tool removes a name or a person-level source, so for those tie the record to the row holder with person-evidence or do not merge |
| `merge_tree_persons`: the merge would leave a live link on a pair `rejected_links` names, because it moves the link or the rejection onto the survivor (`mergeRejectedPairRefusals`) | as above. One line per pair, `person_evidence 'pe_001' and rejection 'rj_001' would both stand on (a_011, KWCB-111) after this merge: the researcher rejected that pair, and the merge would leave a live link on it. The link stands today on (a_011, I7).`, then `Nothing was written, and no justification overrides this. Ask the researcher whether each listed link's record is the person it stands on today. If they say it is not, have person-evidence record their rejection of that pair, which retires the link, then merge again. Otherwise do not merge.` |
| `merge_tree_persons`: a link the merge moves onto a survivor fails a check a `research_append` update re-pointing it there would run (`mergeLinkCheckRefusals`): the contradiction cap, with an unresolved birth place read as near; the move rule; or the score gate's fabrication arm | as above. One line per finding, `person_evidence 'pe_001' would move from 'I7' to 'KWCB-111' in this merge: ` followed by that check's own message, then `Nothing was written. A merge moves each link onto the survivor, so it must pass the checks a link written there directly would. Before merging again, fix each listed link where it stands: record the same_person score for the survivor, or have person-evidence lower the link or name its move_bridge. If the record does not belong to the survivor, do not merge.` |
| Merge introduces an **unjustified genealogical warning** | write nothing; return `{ ok: false, reason: "unjustified_warnings", errors: [message], message, warnings: [...], conflicts_surfaced? }`. Re-call with `warningJustifications`. Pre-existing warnings on collapsed persons are remapped to survivors before diffing. A merge that joins two biological parents of one sex onto a child is refused with `conflicts_surfaced`, and no `warningJustifications` entry passes it (`tree-edit-tool-spec.md` §6). The claim warnings of §5b.2 item 6 ride the same refusal and are justified the same way. |

---

## 9. Test plan (vitest, mirroring `match-two-examples.test.ts`)

- **ID remap, no collision** (disjoint id ranges) — all refs resolve.
- **ID remap, full collision** (both docs use `I1/N1/F1/R1/S1`) — candidate side
  fully renumbered above target max, every ref rewritten, no dangling refs.
- **Single focus pair** — collapse, target id survives, union of names/facts.
- **Multi-pair** (focus + father + mother) in one call — each survivor id kept,
  unpaired candidate persons added as new relatives, relationships repointed.
- **Mode 2** (candidate = null) — two target persons collapse, refs repointed,
  collapsed person removed.
- **Name equivalence** — `J Flynn` + `James Flynn` → one name `James Flynn`
  preferred; a genuinely different name kept as non-preferred.
- **Fact equivalence (merge)** — `Birth 1900 / Utah` + `Birth 10 Jan 1900 /
  Provo, Utah` → one Birth `10 Jan 1900 / Provo, Utah`, no `primary` unless an
  input carried it.
- **Fact conflict (keep both)** — `Birth 1900 Utah` + `Birth 1888 Ohio` → both
  kept, neither marked `primary`; when both inputs carried it, the survivor's keeps
  it.
- **Non-primary type** — two compatible Residence facts merge; two different
  Residence facts both kept, neither marked primary.
- **Relationship dedup** — same ParentChild pair from both docs → one; collapse
  producing parent==child → dropped.
- **Source dedup by title** + every `ref` rewritten.
- **ark / gender** retention on survivor.
- **Errors** — missing id; duplicate id in pairs; empty merges.
- **Purity** — inputs not mutated.

Tool-level (wrappers over the pure core):

- **Record-into-tree persistence** — only `tree.gedcomx.json` is written;
  `research.json` is byte-unchanged; the summary lists new relatives with their
  assigned ids.
- **Within-tree persistence** — both files written; `research.json` person-id refs
  (`subject_person_ids`, `person_evidence.person_id`, `rejected_links.person_id`,
  `timelines.person_ids`,
  `proof_summaries[].claims[].relationship.parent`/`.child`,
  `namesakes[].person_id`, `hit_verdicts[].person_id`) repointed
  collapsed → survivor;
  `researchRefsUpdated` counts match.
- **Validate-before-persist** — a merge that would produce an invalid project
  writes **nothing** and returns `{ ok: false, errors }`.
- **Atomicity (Mode 2)** — two injected-failure cases: (a) failure **before** the
  first rename leaves both files byte-unchanged (pre-merge); (b) failure **between**
  the two renames leaves tree=new / research=old, and the next `validateProject`
  flags the inconsistency. (Pins the both-temps-then-rename-both contract and its
  residual window — `validate-project-refactor-spec.md` §10.)
- **Candidate validation** — `merge_record_into_tree` with a malformed
  `candidateGedcomx` (e.g. a person missing required fields) is rejected via the
  shared `validateGedcomx` before any merge or write.
- **Stale `merges`** — a survivor id not in the on-disk tree returns the staleness
  error and writes nothing.
- **Return summary** — names/facts merged-vs-kept counts and `primarySet` (the
  vital types still holding a carried-over primary) match the merged tree.

Pair and namesake checks (`tests/tools/merge-tree-persons.test.ts`; every refusal
also asserts both files are byte-unchanged):

- **MF3**, **MF3c** — a ParentChild relationship (the pair written child first),
  or a Couple, joins the pair: refused, naming the relationship.
- **MS11** — both members have relationships, none joining them: merged.
- **MF14**, **MF14b** — a FamilySearch, or a starting-tree, person folded into one
  made during the run: refused, routing to the reverse order.
- **MS14** — a run-made or a FamilySearch person folded into a FamilySearch
  person: merged.
- **MF1**, **MF1p** — an untied confident, or probable, link moved onto the row
  holder: refused, naming the link, the row and the source.
- **MF2** — the row is on the folded person: keyed on the row, not the survivor.
- **MF13** — two pairs: the second is judged too.
- **MF19** — the link's record is the one the folded person was made from:
  marked "do not lower it".
- **MF4** — of two census links at one street address, the one whose co-party is
  the row holder's wife passes and the other is refused (a link moved in the same
  merge cannot vouch); `mergeCarryRefusals` lists only the fact citing the
  refused record.
- **MF5**, **MF5m** — both members hold rows: the folded person's link is judged on
  the survivor, and the survivor's on the folded person.
- **MF6**, **MF6r** — the co-party is linked to the other member's father, not the
  row holder's, in the tree before the merge: refused, whether the row holder
  survives or is folded.
- **MF9** — the row is on the folded person, and the survivor's link is tied by the
  survivor's own wife: refused, marked "do not lower it", without
  `research_append`'s routing.
- **MF12** — the merge would also introduce a warning: the namesake refusal comes
  back with no `reason`, before the warning gate.
- **MF16** — both hold rows, and the survivor's link is tied by its own wife:
  refused on the folded row holder, marked "do not lower it".
- **MF17**, **MS15** — a widow's link tied by the other copy's husband: refused,
  marked "do not lower it" and routed to recording that relationship first;
  merged once the relationship is in the tree, though the starting tree lacks it.
- **MF23** — a wife with no refs, merged in the same call with a duplicate made
  from the census: the wife the merge makes reaches only the census, so the census
  link is refused, in either survivor order.
- **MS22** — the same shape, with the wife made from that census and her duplicate
  holding another record: the merged wife reaches both, so it merges, in either
  survivor order.
- **MF24** — two copies of the row holder's wife, both attached to him and merged
  in the same call, reach only the census: refused in every pair and survivor
  order (each copy's links point at the merged wife, never at the other copy).
- **MS23** — the census wife is linked to his FamilySearch wife, whose run-made
  copy is merged in the same call: merged in either pair order.
- **MS24** — a placeholder father ('Unknown') merged in the same call with the
  giver's named father, who has another record: the merged father ties the
  baptism, in either survivor order; without the fathers' pair it is refused.
- **MS25** — the row holder's own census link is tied through a wife merged in the
  same call, so part 3 carries the giver's fact citing that census; without the
  wives' pair the fact is refused.
- **MF25** — a person-level source the row holder lacks, from a record linked to
  the giver only at speculative: refused, listing the source ref.
- **MS1** — a row on someone outside the pair: merged.
- **MS2** — the row holder's starting-tree father ties the moved link: merged.
- **MS3** — the row holder's own untied link is not judged, and the other member
  carries nothing from its record: merged.
- **MS4** — a speculative and a withdrawn link are not judged, and nothing is
  carried from their record: merged.
- **MS5**, **MS5r** — the row holder's own earlier link at the same street address
  vouches for the moved link, whether the row holder survives or is folded:
  merged.
- **MS6** — the row is re-keyed onto the survivor; `researchRefsUpdated.namesakes`
  is 1. **MS6h** — the same for a hit verdict's `person_id`;
  `researchRefsUpdated.hit_verdicts` is 1. **MS6ha** — both members have a
  verdict on one hit (one spelled as a resolver URL) with the same `verdict` and
  `new_vital_info`: one row stands, the survivor's, with its id and rationale,
  whichever comes first; the fold is warned and not counted, and the folded
  person's verdict on another search is re-keyed. **MS6hp** — two rows the
  folded person already held on one key are re-keyed and ride as the pre-existing
  error they were.
- **MF6h** — the two verdicts differ in `verdict`, or only in `new_vital_info`:
  refused naming both rows, both files byte-unchanged.
- **MS7** — a row holder outside the pair is not judged, though a relative merged
  in this call now reaches his record: merged.
- **MS8** — a co-party the source keeps on a record id of its own ties the link:
  merged.
- **MS9** — a wife merged in the same call, made from the census, maps onto the
  row holder's wife, who has a record of her own: merged in either survivor order.
- **MS10** — the folded row holder's own wife ties the link: merged.
- **MS13** — both hold rows, and one shared wife ties each member's link: merged.
- **MF18**, **MF18s** — the folded person's name, facts and parent edges cite a
  record linked to the pair only at `speculative`, or only by withdrawn links:
  refused, listing each item and link.
- **MF20**, **MF20a** — the row holder's own link to the record is untied: the
  folded person's facts, and the citation its matching name would add, are
  refused; an absent-basis link from that record is ignored.
- **MF21** — a folded fact is judged on the citation it adds: refused.
- **MS16** — a second copy whose name and birth fold in adding no citation:
  merged.
- **MS17** — a relative's record (the father's baptism, cited on the parent edge)
  is let through: merged.
- **MS20** — a fact cited from a negative search whose only link is absent basis:
  merged.
- **MS21** — a person-level source the row holder already holds is not judged:
  merged.

---

## 10. Boundary — pure core vs. tool vs. caller

**Pure core (`mergeGedcomx`)** — tree data merge only; no filesystem, no
`research.json`, no validation.

**Tool wrappers (§5b)** — own persistence, validation, and the cross-file
`research.json` person-id remap. The remap is **Mode-2-only**:

- **`merge_record_into_tree` (Mode 1) does not touch `research.json`.** Every
  target id is preserved (§6.2.1) and the collapsed ids are *candidate* ids that
  `research.json` does not yet reference (it's a fresh record); the new relatives
  get fresh ids nothing references yet. Nothing to remap — the tool writes only
  `tree.gedcomx.json`. (Linking the new relatives into `research.json` via
  `person_evidence` is a separate, later skill step.)
- **`merge_tree_persons` (Mode 2) remaps `research.json`.** The collapsed id `B`
  is an existing tree person `research.json` may reference. Repoint every person-id
  reference `B → A`: `project.subject_person_ids`, `person_evidence[].person_id`,
  `rejected_links[].person_id`, `timelines[].person_ids`,
  `proof_summaries[].claims[].relationship.parent`/`.child`,
  `namesakes[].person_id` (so a recorded namesake keeps capping the survivor's
  links), and `hit_verdicts[].person_id` (so a verdict stays on the person
  it judged, whose `person_id` no update can re-point; a verdict on a hit
  the survivor also has one on is folded or refused first, §5b.2 step 3). This set is exactly `validateCrossFile`'s person-id checks in
  `src/validation/validator.ts` and **must stay in sync with it** — extract the
  field list as one shared constant (e.g. `PERSON_ID_REF_FIELDS`) consumed by
  **both** the validator and this remap, rather than hand-maintaining it twice. The
  drift failure is *safe* (a missed field leaves a dangling ref that
  validate-before-persist catches, so the symptom is "merge refuses," not
  corruption), but a shared constant removes the trap entirely.
  `gedcomx_source_description_id` needs **no** remap: target S-ids are preserved
  and `research.json` never references candidate S-ids.

**Caller (the `tree-edit` skill) no longer** spawns the `check-warnings` agent
after the merge. The merge tools refuse a write that introduces an unjustified
genealogical warning, so the impossibility this paragraph used to
name — a parent younger than their child — is refused at the write boundary
rather than reported by a pass the caller has to remember. The tool does the
structural validate (schema + refs) AND, through that gate, the
genealogical-plausibility check on what the write introduced; `check-warnings`
remains available as a review of a person already in the tree. The caller no
longer hand-edits `research.json` refs or calls `validate_research_schema`
itself; the tool does both.

---

## 11. Integration — resolved (rev. 3)

The rev. 2 open question ("util only, but how does a Markdown skill call a TS
util?") is closed: there is no util-only path. `mergeGedcomx` is the pure core in
`src/utils/`; it is exposed through the two MCP tools `merge_record_into_tree` and
`merge_tree_persons` in `src/tools/`, wired the standard way — schemas in
`src/tool-schemas.ts` (`allToolSchemas`), dispatch in `src/index.ts`, names added
to `manifest.json`'s `tools` array (the packaging drift test enforces parity). The
`tree-edit` skill calls these tools like any other MCP tool; it does not import
the util. Its "Person merging" section is rewritten to call the right tool
(record-into-tree vs. within-tree) instead of hand-merging.

---

## 12. Mapping to `MobMergeUtil.java` (what we adopted vs simplified)

Adopted (ideas, not a port — Richard's guidance):
- **It does not decide who merges either** — `shouldMergePersons` (1496) is
  `id1.equals(id2)`; the match system assigns shared ids upstream. Our `merges`
  list is the explicit form of that contract.
- **Fact equivalence** — `isSimilarFact` (1132): same type + same other-person +
  `datesMatch` (hierarchical Y/M/D containment, 1159) + `placesMatch`
  (place-chain containment, 1195/`isChildPlace` 1221).
- **Best-value selection** — `getBestDate` (1370) / `scoreDate` (1356,
  Y=100/M=10/D=1) → most complete then most common; `getBestPlace` → most
  specific then most common.
- **Single-occurrence primary types** — `SINGLE_ALLOWED_FACT_TYPES`
  `{Birth, Death, Christening, Burial}` (41–42); `createManufacturedFacts` (1042)
  marks one best fact per such type.
- **Name equivalence/scoring** — `isSimilarName` (798) /
  `containsAllOrInitials` (844) / `scoreName` (959) / `findLongestName` (971).

Deliberately simplified for v1 (note as limitations):
- **Place comparison** uses the standardized place **name** chain
  (`standard_place`), not MobMergeUtil's place-**id** database / `MStandardPlace`
  chains — but the standardized name is what the skills now pass everywhere.
- **Name matching** uses normalized subset + initials; we omit the Jaro-Winkler
  scorer and the `std_given.txt`/`std_surname.txt` lookup tables (nickname/
  spelling-variant maps) — exact/normalized compare for v1, extendable later.
- **No "manufacture one best fact and drop the rest"** — we keep all facts, per
  §4 #7 ("never throw facts away"), and mark none primary (Decision 34 of `docs/plan/conclusion-tree.md`).
- **No father-surname inference** for surname-less children (`addFatherSurname*`)
  — too domain-specific for the first cut.
