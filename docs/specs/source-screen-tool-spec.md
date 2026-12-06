# Source Screen Tool — Spec

## Overview

`source_screen` reports one verdict per source attached to one FamilySearch person:
likely misattributed, contradicts another attachment
(naming it), weak, fine, or not scored with its reason. It answers "are the
sources on this profile right?" for the `source-evaluation` agent, and gives
`person-evidence` a verdict for an attachment link it would otherwise re-judge.

**One read-only tool owns every per-attachment verdict** (lead, 2026-10-30).
The tool reports and removes nothing. All scoring lives in one function
(`sourceScreenTool` in `src/tools/source-screen.ts`); no other tool or agent
runs a parallel screen. A writer that removed what the screen flags was
dropped with removal itself, so capability stays split by tool identity
(ADR-0006): every agent that may screen holds only a reader.

It is a new tool, not a `person_warnings` mode: `person_warnings` is offline and
returns a warnings list, while this tool calls the matcher and
returns one row per attachment. A mode would give one tool two return shapes.

## Input

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `personId` | string | yes | A FamilySearch person ID. A merged person is screened under its surviving id. |

There is no `projectPath`: the tool needs no project.

`checks` is **not** on the MCP schema. `sourceScreenTool(input, principal,
{ checks })` takes a subset of `a b c g h` so the measurement script can
score each check's absence. Tests also inject `readPerson`, `readRecord`,
`matchPairs`, `standardizePlaces`, `now` and each deadline.

## Precondition: none, the tool reads live

The tool reads everything it screens from FamilySearch in the one call:

1. **The person and family:** `readPerson(personId, { relativeSources: true,
   relativeSourcesFirst: true })`, the code `person_read`
   uses, built into a simplified tree in memory by `buildFromStagedRead`
   (`src/utils/person-read-tree.ts`) with no place retry. A living person, a read
   past `PERSON_READ_DEADLINE_MS`, or a read with no subject is `{ ok: false,
   errors }`.
2. **The records:** every attached `1:1:` record is read live four at a time
   (`readRecordLive`: `record_read`'s fetch and conversion, with the index
   fields, no staging) by `RECORD_READ_DEADLINE_MS`. A record known by several
   persona ARKs is one record.
3. **Assertions and links, in memory:** each record runs through
   `extractRecord` (`src/utils/record-extract.ts`), and each persona is linked
   to a tree person by `claimPersonas` (`src/utils/attachment-claims.ts`): the
   claim step person mode used, ported whole, plus one rule: the person's own
   attachment persona links to the person even when another tree person also
   cites it. Nothing is written.

## Output

```
{ ok: true, personId, attachments: [{ sourceId, recordId, level, verdict,
  reasons[], contradicts?: [sourceId], personaId?, signals }], counts: { <verdict>: n },
  notes?: [string] }
```

- `personId` is the screened FamilySearch person ID; `sourceId` the
  FamilySearch source-description id. Every person and source id in the answer,
  reasons and signals included, is a FamilySearch id, never the in-memory tree's
  `I`/`S` id. The FamilySearch Family Tree source the tree build adds to every
  fact is not an attachment and gets no row. `recordId` the `1:1:` persona ARK the
  attachment names (null when it names none); `level` is `person` for the
  person's own, name and fact refs, `relationship` for a ref on a Couple or
  ParentChild relationship the person is an endpoint of (a source on both is
  `person`).
- `reasons` holds one sentence per signal that fired, each prefixed with its
  check letter, or the not-scored reason.
- `signals` carries each check's raw result (below), or `{ not_run: reason }`
  for a check that could not run.
- `counts` tallies verdicts over every attachment, not-scored included.
- `notes` names what the family read skipped in time (relatives' sources,
  relationship source descriptions), so an attachment the read could not see,
  or a thinner check g, is said rather than silent.

`ok: false` is the call's failure (an empty `personId`, a living person, a
family read that failed or ran past its deadline), so the tool is in `OK_FALSE_IS_FAILURE` and its
dispatch arm goes through `writerToolResult`. It writes no project document, so
it is also in `NOT_A_DOCUMENT_WRITER`, and it is `READ_ONLY`.

### Not scored

Decided first, before any check:

| Reason | When |
|---|---|
| `unindexed` | The tree source's url holds no `1:1:` record ARK: an image, a document, or a link to another site. |
| `unreadable` | FamilySearch would not return the record. |
| `budget` | The record was not read by `RECORD_READ_DEADLINE_MS`, or the matcher did not finish by `MATCHER_DEADLINE_MS` and no other check flagged the attachment: it was never scored, so it is not called `fine`. |
| `reused_hint_no_persona` | The record was read, but no persona of it carries the attachment's ARK. |
| `ambiguous_party` | A relationship-level source where `selectSubjectPersona` cannot choose the person's persona, or any other party's; or the person's own refs cite two personas of one record. |

## Support inference (`src/utils/attachment-support.ts`)

An imported tree fact cites no source, so "supported only by this record" cannot
be read off the tree, and `withoutRecordSourced` (which reads cited refs) removes
nothing on an import. `supportOf(tree, research, personId)` maps each of the
person's tree names and facts, and each relationship they are an endpoint of, to
the records whose live assertions, linked to the person by a live link, agree
with it. The links are the in-memory ones `claimPersonas` makes (above), not
stored `person_evidence`:

- **Facts:** same type, with `birthplace`/`deathplace` folded into their event
  (`VITAL_EVENT`); years within `YEAR_TOLERANCE` (`yearsOf`); places agreeing at
  any level (`placeForms`, `placesAgree`). No aspect may disagree and at least
  one must agree. A census age with no stated birth year is read as the
  two-year window `birthRangeFromAge` gives. These comparators are the ones
  `unregisteredDisagreements` uses, exported from `question-state.ts`, not
  copied.
- **Names:** given name and surname each the same or related after the
  variant fold: given names by `lookupNameVariants` / `lookupNameFamily` (the
  same, one listing the other, or three or more shared forms — Louis and Lewis
  share Lew, Lou and Louie, while Margaret and Mary share only Mamie and May),
  surnames by `patronymicVariants`.
- **Relationships:** a relationship assertion of the relationship's type whose
  persona and related persona link to the two parties.

`leaveOneOut(tree, support, recordId)` removes what only that record (or record
group: one record read under several persona ARKs) supports. An item no record
supports stays, and the person keeps at least one name.

## The checks

Each check is a signal into one scoring function. Item f — rules written from
the genealogist-confirmed truth-set findings — is not built; it waits on that
review.

- **a. Leave-one-out score.** `matchPairs` on a `tree_record` pair: the
  leave-one-out whole tree, its `Mob(...).matchSubset()` as FamilySearch's tree
  side, and the sidecar persona. The signal is the `score`, never a `matched`
  flag. `same_person`'s project arm is not called: it writes.
- **b. Introduced warnings.** `introducedByLink` on the leave-one-out tree: the
  warnings the record's facts would introduce on the person. An impossible one
  marks the attachment misattributed; an implausible one is a soft signal.
- **c. Relationships.** For a relationship-level source, each other party's
  persona (by `selectSubjectPersona`) is scored against that party, leave-one-out;
  one below the threshold flags it. For every attachment, a stated relationship
  (a `relationship` assertion) between the person and another linked tree person
  that the tree's direct relationship between them contradicts — the record
  calls his wife someone the tree has as his mother — flags it. The stated
  `relationship_type` is read through `relationshipCategory`, so `son`, `Wife`
  and `child_inferred` name their category; a type with no category (a cousin,
  a boarder) is not compared. A role is read
  only from a stated relationship: a census with no relationship column states
  none, so its positional `head_of_household` label and a "Household of" title
  give no role (KW8N-2TB, 2026-11-01).
- **g. Every person the record touches.** Each other tree person holding a live
  `person_evidence` link to any persona of the record, whatever its rationale
  (the person and c's relationship parties excepted), is scored as in a against
  their own leave-one-out tree, in the same `matchPairs` call. One below
  `MISATTRIBUTED_BELOW` marks the attachment misattributed; `signals.g` lists
  every pair `checked` and the `failing` ones. It is what sees a wrong family's
  records attached across a cluster of tree relatives, where they vouch for each
  other through the shared parents.
- **h. Contradictions.** Two attachments on the person whose birth or death
  year or place disagree (the same comparators; a census birth as its window)
  each get `contradicts`, naming the other — except that a disagreement with an
  attachment a, b, c or g already marks misattributed is that attachment's
  finding alone: it names the other, and the other is not `contradicts` for it.
  `signals.h` still records every disagreement.
  Without this, one wrong record marks every right record that disagrees with it
  `contradicts`, a false alarm on each.
  A live record read carries no standard place, so before h the records' places
  are standardized (`standardizePlaces`, `src/utils/gedcomx-convert.ts`),
  beside the matcher call and under `PLACE_DEADLINE_MS`, and copied onto the
  assertions just before h. Places agree when either spelling pair agrees, so
  "Doylestown, Pa" and "Doylestown, Bucks, Pennsylvania" are one place. A place
  not resolved in time stays as written. An abbreviation the resolver misreads
  is still compared raw: "Washington Co., O." (Ohio) resolves to Washington,
  Maine, and disagrees with "Ohio" either way (273D-F9Z, 2026-12-06).

## Verdict

In order, first match wins:

1. `not_scored` — a reason from the table above.
2. `misattributed` — a below `MISATTRIBUTED_BELOW`, b impossible, c: a party
   below the threshold or a contradicted relationship, or g: another linked
   tree person below the threshold.
3. `contradicts` — h alone.
4. `weak` — a in the grey band (`MISATTRIBUTED_BELOW` ≤ score < `WEAK_BELOW`),
   or any soft signal.
5. `fine`.

`contradicts[]` is reported whatever the verdict.

`linkCap` is the highest confidence a link to the record may carry:
`speculative` on `misattributed`, absent otherwise. person-evidence never links above it. It is a field, not a rule for
the agent to derive, because the rule stated in prose alone held in only some
runs of `ut_person_evidence_smc`.

### Thresholds

`MISATTRIBUTED_BELOW = 0.5` (the baseline's `DEFAULT_THRESHOLD`) is kept: on the
planted set below, every wrong-person plant but one scores under 0.05, and the
one that does not (0.69) is caught by b. Lowering it would not raise recall, and
the host profiles' own attachments do not separate from the plants by score —
29 of 172 score under 0.05, and the whole-tree score of the same record is as
low in 24 of those, so the matcher, not leave-one-out, puts them there. Whether
those are wrong attachments or matcher misses only the truth set can say.
`WEAK_BELOW = 0.8` is unmeasured.

## Measurement

Planted fixtures (`dev/source-screen-fixtures.json`, 23 copies: 11 wrong-person
plants, 3 index edits, 10 must-not-flag edits), snapshot 2026-11-20, scored by
`dev/source-screen.ts score`:

| planted type | n | baseline | source_screen |
|---|---|---|---|
| easy_wrong_person (recall) | 3 | 3 | 3 |
| hard_wrong_person (recall) | 3 | 2 | 3 |
| sr_jr_swap (recall) | 3 | 3 | 3 |
| relative_clash (recall) | 2 | 2 | 2 |
| indexing_error (recall) | 3 | 0 | 0 |
| spelling_variant (false alarms) | 2 | 2 | 2 |
| nickname (false alarms) | 2 | 2 | 1 |
| maiden_married (false alarms) | 2 | 2 | 1 |
| census_age_drift (false alarms) | 2 | 2 | 0 |
| patronymic (false alarms) | 2 | 2 | 0 |

The baseline's wrong-person catches all rest on its by-construction
multi-attached signal; this tool's do not. The screen has no indexing-error
verdict: telling an indexing error from a wrong record needs the page, which
the caller reads with `image_read`.

**Every check earns its place** — each scored with and without, on an earlier build of the same planted set:

| without | wrong-person caught (of 11) | false alarms (of 10) | result |
|---|---|---|---|
| (none) | 10 | 5 | — |
| a | 4 | 3 | kept |
| b | 9 | 5 | kept |
| c | 10 | 5 | unmeasured: no relationship-level plant |
| h | 10 | 5 | unmeasured: no contradiction plant |
| d (name variants) | 11 | 5 | **dropped**: it softened one sr_jr_swap plant and spared no false alarm |
| g (every person the record touches) | 10 | 4 | kept, unmeasured: no wrong-family cluster plant |

**Uncurated sample (item 6).** 30 persons drawn at random (seed 20261120) from
the e2e fixtures' `source_pid`s, snapshot 2026-11-20: 313
attachments — 131 fine, 38 weak, 7 contradicts, 97 misattributed, 40 not scored;
21 of the 30 persons have at least one misattributed. a raised 81 of the 97, b
22, c 21, h 17. Read by hand, a random 8 of the 97 split: records whose facts put
an event after the person's death (plausibly wrong), and maiden- or married-name
records (Elizabeth Geach against Elizabeth Slack, Mary Crowther against Mary
Prizer) that the matcher scores low and are likely right. So on real profiles the
screen over-flags name changes; telling which flags are right is the
genealogist review the truth set carries.

c, g and h are kept pending the truth set and, for g, the wrong-family cluster
plant: `wrong_family_cluster` in `dev/source-screen.ts` attaches one donor
family's record to the host (`donor_ark`) and to the host's tree parents
(`relatives: [{ person, donor_ark }]`), and is caught when the donor ARK on the
host is misattributed. The fixture spec has none yet — its `shortfalls` entry
says what one needs — so the planted set above has no plant g alone could catch,
and g's row measures only its false alarm. Only d stays dropped, and
the truth set has to re-test that drop: the planted set carries two fixtures per
must-not-flag type. The 100-person truth set was not available for this run.

## Time budget

Cowork aborts every MCP call at 60 s. One clock starts at the call's entry, and
the reads now share it with the scoring:

| Phase | Deadline from entry | Past it |
|---|---|---|
| Person and family read | `PERSON_READ_DEADLINE_MS = 15_000` | the call fails |
| Record reads, four at a time | `RECORD_READ_DEADLINE_MS = 28_000` | that record is `not_scored: budget` |
| Place standardization, beside the matcher call | `PLACE_DEADLINE_MS = 34_000` | an unresolved place stays as written |
| The one `matchPairs` call (a, c, g) | `MATCHER_DEADLINE_MS = 40_000` | every pair `not_run: "budget"`; an attachment nothing else flagged is `not_scored: budget` |

Measured 2026-12-02 (`dev/probe-source-screen-budget.ts`, nine profiles of
`dev/source-screen-fixtures.json`, 6 to 25 indexed records): family read 2.2 to
10.9 s, record reads 1.1 to 13.3 s. A live screen of GT7C-5XZ (19 records)
finished its matcher call in 20.3 s; KD96-TV2 on a slower day reached the
matcher at 28.4 s with 70 pairs and ran out, which is why an unscored attachment
is `not_scored: budget`. The matcher offers no abort, so its requests are
abandoned, not cancelled. Standardizing 154 places of 218N-WSD took 0.2 s
(2026-12-06), within the matcher call's 10.4 s.

## Read-only

The tool writes nothing and needs no project: every input is read from
FamilySearch and held in memory. It scores with `matchPairs`, which records
nothing. A test runs a call with every check under `unboundProjectStore`, so any
project read or write fails it.

## Sites

`src/tools/source-screen.ts`, `src/types/source-screen.ts`,
`src/utils/attachment-support.ts`, `src/utils/attachment-claims.ts`; `allToolSchemas` and `READ_ONLY`
(`src/tool-schemas.ts`); the `server.ts` arm; `OK_FALSE_IS_FAILURE` and
`NOT_A_DOCUMENT_WRITER`; `manifest.json`; `dev/smoke-calls.ts`;
`dev/try-source-screen.ts`; `dev/probe-source-screen-budget.ts`. The eval harness serves it from
fixtures like any network tool: it is not a live tool there.
