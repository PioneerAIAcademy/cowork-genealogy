# Person Warnings Tool — Implementation Spec

## Overview

A deterministic MCP tool that checks person data for impossible or unlikely
genealogical facts. Reads `tree.gedcomx.json` from a project directory. No
authentication required. Deterministic and offline except for one check:
`hasBirthFarFromParentsResidence` looks up place coordinates online, and is
skipped silently when a lookup fails or runs out of time (§ Birthplace far from
the parents' residence).

Decided (lead, 2026-09-27): no live mode — the live mode added for a
no-project profile audit had no caller, and such an audit runs local mode
over the project init-project creates in the working folder.
Decided (lead, 2026-10-06): no inline `tree` and no staged handle either — a
live `person_read` is ~115–121 KB, which the model would re-type on every
audit. The project lives in the session's own folder (`/project` on the hosted
path), and init-project, not
source-evaluation, creates it: `project_create` keeps its single caller and
source-evaluation creates no project and adds no person to one. Where the working folder's project does not
hold the audited person, the tool answers "not found" and source-evaluation
says so in one line rather than adding the person to a project the user did not
ask to change.

Adapted from FamilySearch's `MobWarnings.java`, plus two project rules
(`hasEventInOtherCountry`, `hasBirthFarFromParentsResidence`) that are not
FamilySearch ports. This spec
starts with three starter warnings and is designed for easy extension.

### Scope: anchor person and their one-hops

The tool always evaluates warnings **from the point of view of a single
anchor person**, named by the required `personId`. The anchor and their
**one-hop relatives** (parents, spouses, children) plus the
relationships between them are what MobWarnings calls the "relative
mob."

- `personId` identifies the **target/anchor** — it is *not* a scope
  filter and there is no "check every person in the file" mode.
- The `tree.gedcomx.json` file may contain everyone gathered for the
  project so far (potentially many people across generations). The tool
  does **not** check the whole file — only the anchor's mob.
- **Single-person warnings** (e.g. `hasEventAfterDeath1`,
  `hasAgeRangeGreaterThan120`) report on the anchor person.
- **Relationship warnings** (e.g. `earliestChildBirthToBirthMale14`)
  report on a relationship between the anchor and a one-hop relative.

**Single-person warnings run on the anchor *and* its one-hop relatives,
not the anchor alone.** 28 of the 76 self-checks have a relative-mob variant
(`relatives*`, `maleRelatives*`, `femaleRelatives*`) that fires the same
condition on a parent, spouse, or child. Most variants emit one warning that
keeps the anchor in `personId`/`personName` and names the flagged relative in
`relatedPersonId`. The three per-relative variants,
`relativesEarliestChildBirthToBirth12`, `relativesHasDeathBeforeChildBirth365_2`
and `relativesHasDeathBeforeChildBirth30_10`, emit one warning per failing
relative with the relative in `personId`/`personName`, and name that
relative's child in `relatedPersonId` when the child has an id. The other 48
run on the anchor only.
The relative-variant tags in § Warning Definitions are the evidence.

---

## Input

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `projectPath` | string | Yes | Absolute path to the directory containing `tree.gedcomx.json`. |
| `personId` | string \| string[] | Yes | The anchor person to check: a tree person id, or a FamilySearch id a tree person's `ark` links to. Names the target; warnings are evaluated over this person and their one-hop relatives. A list (or a JSON-array string) of up to 50 ids is the list form — see § List form |

Example:
```json
{ "projectPath": "/home/user/projects/flynn", "personId": "I1" }
```

**Resolving `personId`.** A tree person whose `id` equals
`personId` wins. Otherwise the anchor is the one tree person whose `ark` names
the trimmed `personId`, read by `treePidOfArk` (`src/utils/ark.ts`, shared with
`project_create`'s staged build): a `4:1:` ark in any spelling — bare, behind a
resolver URL, or a bare `4:1:` prefix — or a FamilySearch tree-person URL, with
percent escapes decoded, surrounding space trimmed, any query string ignored,
and compared case-insensitively. A `1:1:` record-persona ark never matches. Two
persons linked to the same FamilySearch id is a pending merge, so the tool
throws naming both ids rather than picking one; no match throws
`Person '<id>' not found in tree.gedcomx.json.` init-project keys imported
persons `I1`, `I2`… and keeps the FamilySearch id in `ark`, so a caller that
holds only the FamilySearch id — source-evaluation, auditing a profile —
reaches them without reading the tree. Measured on a source-evaluation unit run
(`v2_2026-10-09_17-07-52`): told to read the tree and pass its own
id, the agent skipped the read in two of three tests and passed the FamilySearch
id, which a tree keyed `I1` refused. `person_quality` resolves the other way
(local id → FamilySearch id) for the same reason.

---

## Output

| Field | Type | Description |
|-------|------|-------------|
| `warningCount` | number | Total warnings produced |
| `warnings` | object[] | Array of warning objects (see below). Empty array when no warnings |

> **Review decision (2026-05-27):** `personsChecked` and the top-level
> human-readable `message` summary were removed — "keep it simple"
> (Dallan). `warningCount` is **kept**: unlike the removed `message` (a
> natural-language summary — the kind of phrasing better left to the
> LLM), `warningCount` is a plain deterministic count produced in code
> (`warnings.length`), so it belongs in the tool output. The per-warning
> `message` field below also survives (see the warning-list note).

### List form

`personId` may be a list of up to 50 ids — a real array, or a string that
parses as a JSON array of strings, the same two spellings `research_query`
accepts. Duplicate ids are dropped; an empty list, a non-string member, a
malformed array string, or more than 50 ids throws before any work. A single
id — including a plain string — gets exactly the single-id output above; the
list form never changes it.

| Field | Type | Description |
|-------|------|-------------|
| `warningCount` | number | Distinct warnings across every entry — the sum of the entries' `warningCount` |
| `results` | object[] | One entry per id, in request order |

Each entry is either `{ personId, error }` — the id resolved to nothing, or to
two persons (the same message the single-id call throws) — or:

| Field | Type | Description |
|-------|------|-------------|
| `personId` | string | The id as asked |
| `warningCount` | number | `warnings.length` |
| `warnings` | object[] | This anchor's warnings that no earlier entry already reported |
| `alreadyReported` | number | This anchor's warnings left out because an earlier entry reported the same problem |
| `birthplaceCheck` | `"checked"` \| `"not_checked"` \| `"not_applicable"` | The far-birthplace check (§ Birthplace far from the parents' residence): ran to an answer; could not, because a place did not resolve in the budget; or the anchor's circle had no birth/residence pair to check |

Why a list needs more than a loop over the single call — these are the four
protections, each pinned in `tests/tools/person-warnings-list.test.ts` and each
proven by breaking it:

- **One id cannot sink the batch.** The single call throws on an unknown id; in
  a list that id answers its own `error` and every other id still answers. The
  person-evidence agent passes every pre-existing person it linked, and one
  stale id would otherwise cost it every check.
- **One place-lookup budget for the call.** Every anchor's birthplace and
  residence names are pooled, each name looked up once, under the single
  `PLACE_LOOKUP_BUDGET_MS` (30 s). A budget per anchor would let a long list
  run past Cowork's 60 s per-call cap. Because the budget is shared, an anchor
  can lose its lookups to its neighbours, so `birthplaceCheck` says
  `not_checked` rather than leaving the check silently absent.
- **A problem is reported once.** Overlapping circles see the same problem
  from both ends under different tags: a father who died before his son's birth
  is `hasDeathBeforeChildBirth30_10` from the father and
  `relativesHasDeathBeforeChildBirth30_10` from the son, and the 14-year
  parenthood pair even swaps `personId` and `relatedPersonId`
  (`earliestChildBirthToBirthMale14` vs
  `maleRelativesEarliestChildBirthToBirth14`). `problemKey` matches on the tag
  with its relatives prefix and gender word dropped, the two people in either
  order, and the fact ids — all three. The first entry to see a problem carries
  it; later ones count it in `alreadyReported`. Order decides who carries it,
  never whether it is counted.
- **The single-id call is unchanged**, so every existing caller — check-warnings,
  source-evaluation, the merge tools' own warnings — is untouched.

Example — son `I1` born 1850 to father `I2` who died 1845 and has an 1870
residence:

```json
{ "warningCount": 5, "results": [
  { "personId": "I1", "warningCount": 4, "warnings": [ "…" ], "alreadyReported": 0, "birthplaceCheck": "not_applicable" },
  { "personId": "I2", "warningCount": 1, "warnings": [ { "issueType": "hasEventAfterDeath1", "…": "…" } ], "alreadyReported": 4, "birthplaceCheck": "not_applicable" }
] }
```

### Warning Object

The shipped shape is `PersonWarning` in
`src/types/person-warnings.ts`.

| Field | Type | Description |
|-------|------|-------------|
| `scoreType` | string | Always `"COHERENCE"`. The quality-score family the check belongs to (ported from FamilySearch's MobWarnings, which groups checks by score type) |
| `issueType` | string | The warning tag (e.g., `hasEventAfterDeath1`). One of the tags catalogued under § Warning Definitions; each tag is a FamilySearch quality-score tag, except `hasEventInOtherCountry` and `hasBirthFarFromParentsResidence`, which are project rules |
| `severity` | string | `contradiction` (impossible) or `implausible` (unlikely but possible) |
| `personId` | string | Person ID the warning applies to |
| `personName` | string | Display name of the person (see below) |
| `message` | string | Human-readable description of the problem |
| `facts` | `{id, type, date}[]?` | The facts the check examined, resolved. Optional — MobWarnings carries only the tag; the TS port attaches contributing facts where cheaply retrievable. `date` is the fact's raw `date`, falling back to `standard_date`, and `null` when it has neither — **not** `getStandardDate()`, which inverts that precedence and normalizes through `stdDate()` (a record's `~1818` would come back `Abt 1818`). Three fields exactly: `hasEventAfterDeath1` cites every self fact and `merge_warnings` multiplies that by mob size |
| `relatedPersonId` | string? | Person ID of the related person, when the check involves a relationship (e.g., the father in `earliestChildBirthToBirthMale14`). Omitted when not applicable |
| `mobRole` | string? | Merge-mode only (`merge_warnings`): which mob surfaced the warning — `"target"`, `"candidate"`, `"merged"`, or `"relative"`. Single-anchor `person_warnings` never sets it. See `match-merge-workflow-spec.md` §7.5 |

**Warning id format.** The tree-writer warning gate uses a stable id
to key justifications: `${issueType}|${personId}|${relatedPersonId ?? ""}|${sorted facts[].id joined by ","}`.
This id is deterministic for a given tree because fact ids come from `nextId()`.
It is computed by `warningId()` in `src/validation/introduced-warnings.ts`.

**`personName` resolution:** Use the preferred name (the one with
`preferred: true`), falling back to the first name in the array. Format
as `"{given} {surname}"`. If the person has no names array or it is
empty, use `"Unknown (personId)"`.

Example output:
```json
{
  "warningCount": 1,
  "warnings": [
    {
      "scoreType": "COHERENCE",
      "issueType": "hasEventAfterDeath1",
      "severity": "contradiction",
      "personId": "I1",
      "personName": "Patrick Flynn",
      "message": "An event is dated more than 1 year after this person's latest death-like fact.",
      "facts": [
        { "id": "F1", "type": "Birth", "date": "~1845" },
        { "id": "F2", "type": "Death", "date": "1908-03-12" }
      ]
    }
  ]
}
```

The FamilySearch quality-score tag list (the placeholder note that
originally stood here anticipated) has arrived and shipped: the tool
emits the FamilySearch tags in `issueType`, and § Warning Definitions
below is the catalogue of all of them. The tags — not the retired
`UPPER_SNAKE_CASE` placeholders — are the source of truth an
implementation is checked against.

---

## Tool Schema

```typescript
{
  name: "person_warnings",
  description:
    "Check a person for impossible or unlikely genealogical data (e.g., death " +
    "before birth, parent too young, event after death). Reads " +
    "tree.gedcomx.json from the local project — no authentication required; " +
    "may look up place coordinates online, and skips that check when the " +
    "lookup fails. personId is the anchor person; warnings are evaluated " +
    "over that person and their one-hop relatives.",
  inputSchema: {
    type: "object" as const,
    properties: {
      projectPath: {
        type: "string",
        description:
          "Absolute path to the directory containing tree.gedcomx.json.",
      },
      personId: {
        type: ["string", "array"],
        items: { type: "string" },
        description:
          "The anchor person to check: a tree person id (e.g. I1), or a " +
          "FamilySearch id (e.g. KWCJ-RN4) that a tree person's ark links to. " +
          "Warnings are evaluated over this person and their one-hop relatives. " +
          "A list of up to 50 ids checks each in one call and answers `results`, " +
          "one entry per id: its warnings (a warning an earlier id already " +
          "reported is counted in `alreadyReported`, not repeated), " +
          "`birthplaceCheck`, or an `error` for an id not in the tree.",
      },
    },
    required: ["personId", "projectPath"],
  },
}
```

---

## Authentication

None required. The tool reads a local file only.

---

## Date Parsing Rules

The two questions the retired PENDING DECISION block held open have both
landed, and the year-only helpers it planned for were superseded before
they shipped:

- **Full-date precision** is available. Checks compare **day ranges**,
  not years — `factDaysDiffLatestLatest` (`src/utils/fact-helpers.ts`)
  and the day-range comparisons in `src/utils/date-comparison.ts` give
  day/month resolution, which is why tolerances read as `365`, `31`,
  `30_10`, etc. rather than whole years.
- **Standardized dates in simplified GedcomX** shipped. The converter
  emits a `standard_date` sidecar (GEDCOM-form) on facts that come from
  FamilySearch, so consumers no longer re-parse freeform text.

Dates therefore resolve, per fact, through **`getStandardDate`**
(`src/utils/fact-helpers.ts`): it prefers the fact's `standard_date`
sidecar and falls back to **`stdDate`** (`src/utils/date-standardize.ts`)
for LLM-authored stubs that lack the sidecar. Returns `null` when no
parseable date exists — the fact is then skipped silently.

A standardized date string is turned into a `[min, max]` day-number
range by **`getDayRange`** (`src/utils/date-helpers.ts`), which widens
the range for imprecise (non day-month-year) dates via its
`imperfectDateFudgeDays` parameter — the port of MobWarnings'
`getDateRange` fudge. All temporal checks compare these day ranges;
there are no `extractYear`/`extractEarliestYear`/`extractLatestYear`
helpers.

---

## Warning Definitions

All warnings are evaluated relative to the **anchor person** (the
required `personId`) and its one-hop relatives. Single-person checks
read the anchor's own facts; relationship checks consider relationships
in which the anchor participates (as parent, spouse, or child); and 28 of
the 76 self-checks have a `relatives*`/`maleRelatives*`/`femaleRelatives*`
variant that fires the same condition on a one-hop relative.

The full catalogue of the **104 tags** the tool emits in `issueType` is
the § Tag Catalogue below. It is the source of truth an implementation is
checked against, and the drift lint
(`tests/packaging/person-warnings-spec-drift.test.ts`) fails if it and
the shipped tags disagree in either direction.

### Conservative range principle

Dates resolve to `[min, max]` day ranges (see § Date Parsing Rules).
Each check reads the bound that gives the data the **most generous**
interpretation, so a warning fires only when even the most generous
reading produces an impossible or unlikely result. Imprecise dates are
widened further by `getDayRange`'s `imperfectDateFudgeDays`, so a
year-only value does not naively trip a day-level check.

---

### W1: `DEATH_BEFORE_BIRTH`

> **SUPERSEDED — this section describes a design that was never shipped.**
> The tool emits no `DEATH_BEFORE_BIRTH` tag. The shipped equivalent is
> `hasDeathBeforeBirth` (§ Tag Catalogue), which fires on a death before the
> birth on every reading of the dates; `hasEventBeforeBirth365_2` catches one
> only when it is more than 2 years before the birth. The placeholder note at the top of this file anticipated
> the move to FamilySearch tags; that migration happened and these
> definitions were not updated with it. Kept here as the record of the
> original design, not as a description of current behaviour — the old
> pseudocode below calls `extractEarliestYear`/`extractLatestYear`, helpers
> that no longer exist; see § Tag Catalogue for shipped behaviour.

**Severity:** `contradiction`

**Condition:** The anchor has both a Birth and a Death fact with
parseable years, and the latest possible death is before the earliest
possible birth.

**Logic:**

```
birthFact = anchor.facts.find(f => f.type === "Birth")
deathFact = anchor.facts.find(f => f.type === "Death")
if (!birthFact || !deathFact) → skip

birthYear = extractEarliestYear(birthFact.date)
deathYear = extractLatestYear(deathFact.date)

if (birthYear != null && deathYear != null && deathYear < birthYear)
  → emit warning
```

**Message:** `"Death year ({deathYear}) is before birth year ({birthYear}) for {personName}."`

**facts:** the birth-like and death-like facts examined

**relatedPersonId:** omitted

---

### W2: `YOUNG_BIRTH`

> **SUPERSEDED — this section describes a design that was never shipped.**
> The tool emits no `YOUNG_BIRTH` tag. The shipped equivalent is
> `earliestChildBirthToBirthMale14` (§ Tag Catalogue), with a
> `relatives`/`maleRelatives` mob variant that fires the same condition on
> a one-hop relative. The placeholder note at the top of this file
> anticipated the move to FamilySearch tags; that migration happened and
> these definitions were not updated with it. Kept here as the record of
> the original design, not as a description of current behaviour — the old
> pseudocode below calls `extractEarliestYear`/`extractLatestYear`, helpers
> that no longer exist; see § Tag Catalogue for shipped behaviour.

**Severity:** `implausible`

**Condition:** A ParentChild relationship involving the anchor exists
where the parent is male, and even the maximum possible age at the
child's birth is < 14.

**Logic:**

```
for each relationship where type === "ParentChild"
    AND (relationship.parent === anchor.id OR relationship.child === anchor.id):
  parent = persons.find(p => p.id === relationship.parent)
  child  = persons.find(p => p.id === relationship.child)
  if (!parent || !child) → skip
  if (parent.gender !== "Male") → skip

  parentBirthFact = parent.facts.find(f => f.type === "Birth")
  childBirthFact  = child.facts.find(f => f.type === "Birth")
  if (!parentBirthFact || !childBirthFact) → skip

  parentBirthYear = extractEarliestYear(parentBirthFact.date)
  childBirthYear  = extractLatestYear(childBirthFact.date)

  if (parentBirthYear != null && childBirthYear != null):
    maxAge = childBirthYear - parentBirthYear
    if (maxAge < 14) → emit warning on the CHILD person
```

**Message:** `"Father {parentName} would have been {maxAge} at the birth of {childName} (father born {parentBirthYear}, child born {childBirthYear})."`

**facts:** the parent's and the child's birth-like facts

**relatedPersonId:** `parent.id`

**Note:** The warning is emitted on the child's `personId` (since the
child's data is what typically needs correction), with the father as
`relatedPersonId`.

---

### W3: `EVENT_AFTER_DEATH`

> **SUPERSEDED — this section describes a design that was never
> shipped.** The tool emits `hasEventAfterDeath1`, not
> `EVENT_AFTER_DEATH`, and it uses a death-like *family* rather than the
> exclusion list below. See "How `hasEventAfterDeath1` actually decides"
> immediately after this section for the shipped behaviour. The
> placeholder note at the top of this file anticipated the move to
> FamilySearch tags; that migration happened and these definitions were
> not updated with it. Kept here as the record of the original design,
> not as a description of current behaviour.

**Severity:** `contradiction`

**Condition:** The anchor has a Death fact with a parseable year, and
another fact (not in the exclusion list) whose earliest possible year
is after the latest possible death year.

**Post-death exclusions** (not flagged):
`Burial`, `Cremation`, `Obituary`, `Probate`, `Will`, `Estate`, `Funeral`

**Logic:**

```
POST_DEATH_TYPES = ["Burial", "Cremation", "Obituary", "Probate",
                    "Will", "Estate", "Funeral"]

deathFact = anchor.facts.find(f => f.type === "Death")
if (!deathFact) → skip

deathYear = extractLatestYear(deathFact.date)
if (deathYear == null) → skip

for each fact in anchor.facts:
  if (fact.type === "Death") → skip
  if (POST_DEATH_TYPES.includes(fact.type)) → skip

  eventYear = extractEarliestYear(fact.date)
  if (eventYear == null) → skip

  if (eventYear > deathYear) → emit warning
```

**Message:** `"{factType} ({eventYear}) is after death year ({deathYear}) for {personName}."`

**facts:** the death-like fact and the offending later fact

**relatedPersonId:** omitted

---

### How `hasEventAfterDeath1` actually decides

This is the shipped behaviour, and it lives nowhere else in prose — only
in the docstring on `hasEventAfterDeath` in `src/tools/person-warnings.ts`.
Recorded here
because three separate pieces of skill doctrine were written against a
mental model this contradicts.

**There is no exclusion list.** The tag fires on

```
latest(every fact) - latest(death-like fact) > 365 days
```

(`hasEventAfterDeath` in `src/tools/person-warnings.ts`, via the predicate
`factDaysDiffLatestLatest` in `src/utils/fact-helpers.ts`.)

**"Death-like" is a family of nine fact types** (`DEATHLIKE_FACT_TYPES` in
`src/utils/mob.ts`):

`Death`, `Burial`, `Cremation`, `Funeral`, `Obituary`, `Probate`, `Will`,
`DeathRegistration`, `BurialRegistration`

Family membership *is* the mechanism. A fact of any of those nine types
raises the death-side anchor, so it can never fire the tag on its own —
however long after the death it is dated. That is why no exclusion list is
needed, and why adding one would be a behaviour change rather than a
tidy-up.

Four consequences a reader has to hold:

1. **A probate twenty years after death is silent.** It moves the anchor
   forward instead of tripping the check.
2. **The fact type is the trigger, not the date.** The same estate file is
   silent attached as a `Probate` fact and fires attached as a
   `Residence` fact. A posthumous record raises the tag only when it was
   typed outside the death-like family.
3. **A wrong date does damage in both directions.** A transcription or
   digitization date recorded as the event date, on a death-like fact,
   pushes the anchor *forward* and hides genuine post-death events (and
   inflates `hasAgeRangeGreaterThan120`). The same wrong date on any other
   fact type manufactures a post-death event that never happened.
4. **A year-only burial in the year of death hides everything in the next
   calendar year.** This needs no wrong date and no unusual data — it is the
   ordinary case. A year-only date resolves to its late edge (31 Dec,
   `maxDayNum` in `src/utils/date-helpers.ts`), and `Burial` is death-like, so
   `Death 17 Apr 1889` plus `Burial 1889` anchors at **31 Dec 1889** rather
   than April. An event on 11 Jul 1890 is then 192 days past the anchor, not
   450, and the tag stays silent; the same event on 11 Jul 1891 is 557 days
   and fires. Measured, with the control leg, by
   `dev/probe-event-after-death-anchor.ts` (offline, no token). The practical
   consequence is a limit on what this tag can be asked to catch: a
   survivor's benefit claim filed the year after the death — a widow's
   pension being the common one — falls inside the hidden window whenever a
   burial year is recorded, which is most of the time. Do not build guidance
   that depends on this tag firing for that shape. A live case was twice
   misdiagnosed by reading two of the person's nine facts and stopping; run
   the probe rather than reason about a pair.

Note the divergences from the superseded W3 above, since a reader
checking implementation against spec will hit them: the shipped code
requires no `Death` fact specifically, compares at 365-day tolerance
rather than year granularity, and has no `Estate` type anywhere in the
tool.

---

### Tag Catalogue

The full set of **104** tags the tool emits in `issueType`. Each row is
`Tag`, `Severity`, `Rule` (the condition that fires it), and `Cause`
(what it usually indicates). `scoreType` is `COHERENCE` for every tag.
The bidirectional drift lint
(`tests/packaging/person-warnings-spec-drift.test.ts`) keeps this
catalogue and `ALL_WARNING_TAGS` in exact agreement.

Numeric suffixes on a tag encode its threshold (e.g. `365` = 1 year of
day-level tolerance, `30_10` = a 300-day exact-day window, `2` = a
count-of-two). Tolerances are day-level unless the rule says otherwise;
imprecise dates are widened per § Date Parsing Rules.

**Not every tag fires in `person_warnings`.** A row whose Rule begins
"Merge-mode only" fires only from `merge_warnings`, for one of two reasons.
Either the check compares a target record with a candidate, which cannot
differ when `person_warnings` passes one record as target, candidate and
merged. Or the check sits in `calculateNonFinalWarnings`, which
`person_warnings` skips by calling `calculateWarnings` with
`isFinalWarnings: true`.

#### Contradictions (`severity: "contradiction"`) — physically impossible

| Tag | Severity | Rule | Cause |
|-----|----------|------|-------|
| `hasEventBeforeBirth365_2` | contradiction | The person's earliest fact of any type is dated more than 2 years before their latest birth-like fact, with each date read as generously as it allows. When a dated Birth exists, a Christening, Baptism or BaptismRegistration is not read as the birth (§ The late-christening fix) — see the divergence note below | Wrong birth date, wrong event attribution, or identity confusion |
| `hasEventAfterDeath1` | contradiction | An event is dated more than 1 year after the person's latest death-like fact (the nine-type death-like family raises the anchor; see the `hasEventAfterDeath1` section above) | A same-name person's records merged in, a wrong death date, or a posthumous mention typed outside the death-like family |
| `hasAgeRangeGreaterThan120` | contradiction | Earliest death-like year minus latest birth-like year is greater than 120 | Wrong birth or death date, or two people merged |
| `hasChristeningBeforeBirth` | contradiction | The latest Christening day is strictly before the earliest Birth day (year-only dates get a year of slack each side) | Data-entry error or wrong attribution |
| `hasEventBeforeChristening365_3` | contradiction | An event other than a Birth or event registration is dated more than 3 years before the latest Christening or Baptism, with each date read as generously as it allows (year-only and approximate dates get a year of slack each side). Skipped when a dated Birth exists and every christening-like fact can fall on or after it (§ The late-christening fix) — see the divergence note below | Wrong event attribution or two persons merged |
| `hasBurialBeforeDeath` | contradiction | Every recorded burial precedes every recorded death — compared on exact day-month-year dates when both sides have them, otherwise on years | Data error or transcription mistake |
| `hasDeathBeforeChildBirth30_10` | contradiction | Male anchor: the father's latest Death day is more than 300 days before a child's earliest Birth day (exact Death and Birth fact types, not the death-like/birth-like families; day-level, not restricted to full day-month-year dates) | Wrong death date or wrong child attribution |
| `hasDeathBeforeChildBirth365_2` | contradiction | Male anchor: the father's latest death-like fact is more than 2 years before a child's earliest birth-like fact (looser family-level variant) | Wrong death date or wrong parent-child link |
| `hasDeathBeforeChildBirthFemale365` | contradiction | Female anchor: the mother's latest death-like fact is more than 1 year before a child's earliest birth-like fact | Wrong death date or wrong mother attribution |
| `hasDeathBeforeChildBirthFemale2` | contradiction | Female anchor: the mother's latest Death day is more than 2 days before a child's earliest Birth day (exact Death and Birth fact types, not the death-like/birth-like families; a mother may die the day of birth, not 2+ days before) | Data error or wrong mother attribution |
| `hasEventsOutsideLifespanFar` | contradiction | Merge-mode only: merging places an event far outside the other record's lifespan (before its birth or after its death) | The two records are not the same person |
| `hasSameCensus` | contradiction | Merge-mode only: both records cite the same census collection (a census enumerates each person once) | The two records are distinct people captured in one enumeration |
| `hasNoChildrenConflict` | contradiction | The anchor has a `NoChildren` fact and qualifying children of their own; OR a `CoupleNeverHadChildren` fact on a couple the anchor belongs to (or on the anchor's own parents) is contradicted by a qualifying child of both partners. A qualifying ParentChild edge is biological or unspecified; adoptive, step, foster, and guardian links don't count | FamilySearch's `NO_CHILDREN_CONFLICT`, `COUPLE_NEVER_HAD_CHILDREN_FACT_YET_HAS_CHILDREN`, and `CHILD_OF_CHILDLESS_COUPLE`, folded into one tag — later research added a child the fact predates, or the child is adopted/step/foster/guardian rather than biological |
| `hasNoCoupleRelationshipsConflict` | contradiction | The anchor has a `NoCoupleRelationships` fact and also has a spouse | A relationship was added after the fact was recorded, or a wrong link |
| `hasDeathBeforeBirth` | contradiction | The latest the person can have died is before the earliest they can have been born, reading Birth facts and the death-like family less Will, each date as generously as § How the impossibility checks read a date allows | A wrong birth or death date, or two people merged |
| `hasChildBornBeforeParent` | contradiction | A biological child's latest possible Birth is before this person's earliest possible Birth; one warning per child | A wrong date on either, or a wrong parent-child link |
| `hasMarriageBeforeBirth` | contradiction | A marriage-like fact on one of this person's Couple relationships is dated before their earliest possible Birth | A wrong date, or a marriage of a same-name person |
| `hasMarriageAfterDeath` | contradiction | A Marriage, Engagement, MarriageBanns, MarriageContract, MarriageLicense or MarriageIntent on one of this person's Couple relationships begins after the latest they can have died (a registration, notice or settlement can be dated after the event, so those are not read) | A wrong death date, or a marriage of a same-name person |
| `hasSpouseNotAliveTogether` | contradiction | One of this person and a spouse died before the other was born; one warning per spouse, emitted from both spouses citing the same facts, so the write gate keys two warnings and a writer justifies both | A wrong date, or a spouse who is a same-name person of another generation |
| `hasCoupleWithSelf` | contradiction | A Couple relationship has this person at both ends. `tree_edit` refuses one and a merge drops one, so this fires only on a tree that already holds one | A bad import or a hand edit |
| `hasSpouseWhoIsAncestor` | contradiction | A spouse is also this person's biological ancestor or descendant, walking up to 10 generations of biological parent links from each; emitted from both spouses | A wrong parent-child link, or two same-name people of different generations merged. Set as a contradiction by the lead (2026-11-05) |
| `hasSpouseWhoIsSibling` | contradiction | This person and a spouse share a biological parent; emitted from both spouses | A step or adoptive link recorded as biological, or a wrong link. Set as a contradiction by the lead (2026-11-05), though a half-sibling marriage is possible: revisit the severity first if a true one turns up |
| `hasStillbirthConflict` | contradiction | The anchor has a `Stillbirth` fact and also has a spouse, a marriage-like fact, a child, or lived to at least age 1 (most-generous bounds, fudge 0) | The stillbirth fact belongs to a different, similarly-named person, or is simply wrong |

#### Parent / child age and timing (`implausible`)

| Tag | Severity | Rule | Cause |
|-----|----------|------|-------|
| `earliestChildBirthToBirth12` | implausible | The person had a child at age 12 or younger | Wrong birth date on person or child, or wrong parent-child link |
| `earliestChildBirthToBirthMale14` | implausible | Father had a child at age 14 or younger | As above, male-gated |
| `earliestChildBirthToBirthFemale14` | implausible | Mother was age 14 or younger at a child's birth | As above, female-gated |
| `earliestChildEventToBirth12` | implausible | A biological child with no dated birth-like fact has an event (read as late as its date allows) before this person turned 12; one warning per child. A child with a birth-like fact is `earliestChildBirthToBirth12`'s | A wrong date, or a wrong parent-child link |
| `latestChildBirthToBirth75` | implausible | A biological child was born 75 to 79 years after this person's birth, at year level; from 80 `latestChildBirthToBirth80` fires instead (§ The late-christening fix) | A wrong date or a generation skipped in the link |
| `latestChildBirthToBirth80` | implausible | A child was born 80 or more years after this person's birth (§ The late-christening fix) | Wrong date or a generation skipped in the link |
| `latestChildBirthToBirthFemale45` | implausible | Mother was age 45 or older at a child's birth (§ The late-christening fix) | Wrong date or wrong mother attribution |
| `earliestChildMarriageToBirth30` | implausible | A child married before this person reached age 30 | Very young parenthood, or a wrong date/link |
| `latestChildBirthToMarriage35` | implausible | A child was born 35 or more years after this person's latest marriage (§ The late-christening fix) | A record from a later, unrecorded union, or a wrong date |
| `childMarriageToMarriage15` | implausible | A child married within 15 years of this person's earliest marriage (implies very young parenthood); a child born more than a year before that marriage is skipped (§ The late-christening fix) | Wrong date or wrong link |
| `hasDeathAfterChildBirth90` | implausible | Died more than 90 years after the earliest child's birth | Wrong death date or wrong child attribution |
| `hasChildDeathAfterParentBirth200` | implausible | Died more than 200 years after the earliest parent's birth | Merged generations or a wrong date |
| `childBirthRange40` | implausible | The span between earliest and latest child's birth is 40 or more years. The latest is the latest birth read, a child's Christening or Baptism ignored when that child has a dated Birth (§ The late-christening fix) | Children of two different people merged onto one parent |

#### Marriage timing (`implausible`)

| Tag | Severity | Rule | Cause |
|-----|----------|------|-------|
| `hasEarlyMarriage14` | implausible | Married before age 14 | Wrong marriage or birth date, or wrong attribution |
| `hasLateMarriage90` | implausible | Married more than 90 years after birth | Wrong date, or a record belonging to a same-name descendant |
| `hasYoungSpouse15` | implausible | A spouse died at age < 15 | An early-childhood record misattributed as a marriage |

#### Duplicate / conflicting records (`implausible`)

| Tag | Severity | Rule | Cause |
|-----|----------|------|-------|
| `tooManyBirthDates2` | implausible | Two or more distinct exact-DMY Birth dates spaced more than 30 days apart | Unreconciled conflicting sources, or two identities merged |
| `tooManyDeathDates2` | implausible | Two or more distinct exact-DMY Death dates spaced more than 14 days apart | As above |
| `deathRangeGreaterThan2` | implausible | Death-like dates span more than 2 years | Unreconciled conflicting death records |
| `hasBurialAfterDeath31` | implausible | The **latest possible** Burial is more than 31 days before the **earliest possible** Death (despite the Java name, fires on burial-before-death outliers) — see the divergence note below | Conflicting or mis-typed burial/death dates |
| `hasDelayedBurial365` | implausible | The earliest possible Burial is more than 365 days after the latest possible Death (most-generous bounds, fudge 0) | A funeral delayed about a year (legitimate in some places), a reburial, a later interment of ashes, or a data error |
| `birthRangeGreaterThan3` | implausible | Merge-mode only: the merged record's Birth facts span more than 3 years, with no shared marriage date to corroborate the join | The two records are different people |
| `birthLikeRangeGreaterThan8` | implausible | Merge-mode only: the merged record's birth-like facts span more than 8 years, with no shared marriage date | As above, at the looser birth-like tolerance |
| `hasCloseChildBirthsIgnoreSimilarChildren` | implausible | Two of this person's children (that are not already flagged as similar) have Birth dates suspiciously close together | Two records of one child attached as two children |
| `hasCloseChildChristenings6_30` | implausible | Merge-mode only: two of this person's children whose names are similar have Christening/Baptism dates 2 to 180 days apart | Two records of one child attached as two children, on christening dates |
| `similarChildren` | implausible | Two children look like the same individual recorded twice (similar names and dates) (§ The late-christening fix) | One child duplicated under two records |
| `similarChildrenConflictingDates` | implausible | Two children have similar names but conflicting dates (§ The late-christening fix) | Same child recorded twice with a date discrepancy |
| `similarSpouses` | implausible | Two spouses look like the same individual recorded twice (§ The late-christening fix) | One spouse duplicated |
| `similarSpousesConflictingDates` | implausible | Two spouses have similar names but conflicting dates (§ The late-christening fix) | Same spouse recorded twice with a date discrepancy |
| `hasDissimilarSpousesWithSameMarriageYear` | implausible | Two spouses share a marriage year but have dissimilar names | Two marriage records conflated, or a mis-transcribed name |
| `hasInterleavedChildrenIgnoreSimilarSpouses` | implausible | A child whose biological parents are this person and one spouse is born, on every reading of the Birth dates, between two children of this person and another spouse; a pair `similarSpouses` or `similarSpousesConflictingDates` reports is skipped. One warning per spouse pair (§ Interleaved children by two spouses) | One spouse recorded twice in a pair neither similar-spouse tag reports (a nickname, a maiden and a married surname, a distant spelling, or a similar-named pair after the first of its kind), two people merged into one, a spouse attached to the wrong person, or a spouse's child by an earlier partner linked as this person's own; a plural marriage can also cause it |
| `hasLateChristening18` | implausible | A Christening, Baptism or BaptismRegistration begins 18 or more years after the latest possible Birth | An adult baptism, or another date filed as a christening |
| `hasEventsOutsideLifespanNear` | implausible | Merge-mode only: merging places an event slightly outside the other record's lifespan | A borderline mismatch worth checking before the merge |

**`hasBurialAfterDeath31` diverges from the Java port on purpose — do not
"restore" the original math.** Java computes
`latestDeath − earliestBurial > 31`, which pairs the two bounds that
*maximise* the apparent gap. On a year-only date pair that is guaranteed to
fire on data that is not contradictory at all: Burial `1938` and Death `1938`
expand to 1938-01-01 and 1938-12-31, and the tool reports a 364-day
"violation" from two identical recorded values. Every such warning was false,
and the genealogist acting on one corrects a record that was right.

The implementation instead compares `earliestDeath − latestBurial`, the
*conservative* pairing, so the check fires only when the burial precedes the
death under **every** reading the recorded dates permit:

| Burial | Death | Java pairing | Conservative pairing | Fires now? |
|---|---|---|---|---|
| `1938` | `1938` | +364 | −364 | no (was a false positive) |
| `1961` | `28 Dec 1961` | +361 | −3 | no (was a false positive) |
| `Jun 1900` | `15 Jun 1900` | +14 | −15 | no |
| `1937` | `1 Jan 1939` | +730 | +366 | **yes** |
| `1 Jan 1900` | `2 Feb 1900` | +32 | +32 | **yes** |

Exact dates collapse both pairings to the same number, so the narrowing costs
no true positive that was expressed precisely; what it drops are exactly the
cases where the recorded precision cannot support the claim. The helper it
calls, `factDaysDiffLatestEarliest`, has no Java counterpart.
`hasDelayedBurial365` and `hasStillbirthConflict` use it too, for the same
reason (§ The four `person_quality` parity checks).

**`hasEventBeforeBirth365_2` diverges from the Java port on purpose, for the
same reason.** Java computes `latestBirthLike − earliestAnyFact > 730`, the
two bounds that maximise the gap. An imprecise date then fires against
itself: a lone Birth `Abt 1868` spans 1867..1869, both bounds come from that
one fact, and the tool reported a contradiction on a person with nothing else
recorded. Two approximate facts in the same year, and a year-only date read
as 1 January, fire the same way.

The implementation reads the latest birth-like fact at its **earliest**
possible day and the earliest fact at its **latest** possible day, so it fires
only when an event precedes the birth by more than 2 years under **every**
reading the recorded dates permit. A fact paired with itself gives at most 0,
so no identity check is needed. `factDaysDiffLatestEarliest` is not usable
here: its first set is "any fact", whose latest bound is the last fact
recorded.

| Event | Latest birth-like | Java pairing | Generous pairing | Fires now? |
|---|---|---|---|---|
| (none) | Birth `Abt 1868` | +1,094 | −1,094 | no (was a false positive) |
| Residence `Abt 1870` | Birth `Abt 1870` | +1,094 | −1,094 | no (was a false positive) |
| Residence `1858` | Birth `1860` | +1,094 | +366 | no |
| Birth `1893` | Baptism `9 Sep 1895` | +981 | +617 | no |
| Residence `Abt 1850` | Birth `Abt 1860` | +4,744 | +2,556 | **yes** |
| Death `1 Jan 1847` | Birth `1 Jan 1850` | +1,095 | +1,095 | **yes** |

Measured 2026-10-02 over every tree in the repo (e2e unstripped and starting
trees, scenario trees, `person-read` fixtures; 1,882 persons): fires fell from
308 to 49, and none was added. Of the 259 removed, 251 were a fact firing
against its own bounds, and 8 were distinct facts whose gap is under 2 years
on the generous reading (late baptisms, year-only residences). No removed
fire rested on exact dates.

In `merge_warnings` this is a Block, so it now blocks only on the generous
reading too: two records with approximate births a few years apart (`Abt
1850`, `Abt 1853`) no longer block a merge. That spread is still advised by
`birthRangeGreaterThan3` and `birthLikeRangeGreaterThan8`.

**`hasEventBeforeChristening365_3` diverges the same way.** Its event set is
every fact except a Birth or event registration, so it includes the
christening itself, and Java's pairing fires a lone `Abt 1868` or `Bet 1860
and 1868` christening against itself. The implementation reads the latest
Christening or Baptism at its **earliest** possible day and the earliest event
at its **latest**. Unlike `hasEventBeforeBirth365_2`, it keeps Java's 365-day
slack for an imprecise date, applied on the generous side, so a year-only or
approximate date counts as up to a year later (for the event) or earlier (for
the christening) than its own range. Exact dates take no slack and give Java's
answer.

Measured 2026-10-12 over every tree in the repo (4,682 persons): fires fell
from 58 to 47, and none was added. One of the 11 removed was a fact firing
against itself (Christening `October ~1720`). The other 10 pair an exact or
late christening with a year-only residence, census or membership: a
Residence `1940` against a Christening `31 May 1943` on a person born
`16 Jan 1940`, a Census `1850` against a Baptism `1851`. One of them is a real
error, a Membership `1803` on a person born `16 Sep 1806`, and
`hasEventBeforeBirth365_2` still flags it.

**The late-christening fix.** A Christening, Baptism or
BaptismRegistration after a dated Birth is ordinary: of 1,187 people with both
dates in one sample, 13.7% were christened more than 2 years after the birth,
often several siblings on one day and sometimes as adults. So:

- `hasEventBeforeBirth365_2` (and its merge-mode mirror, which shares the
  predicate) does not read those three types as the birth when a dated Birth
  exists. Birth `1 Jan 1800` with Christening `1 Jan 1808` no longer fires;
  Death `1 Jan 1790` with the same two still does, on the Birth. With no dated
  Birth the christening is still read, as the birth's proxy.
- `hasEventBeforeChristening365_3` (and its relative mirror) is skipped when a
  dated Birth exists and every christening-like fact can fall on or after it,
  whatever the gap. An event before such a christening is a question about the
  birth, which `hasEventBeforeBirth365_2` asks. Birth `1800`, Census `1810`,
  Christening `1820` no longer fires it. The case this gives up — an event 1 to
  2 years before a recorded Birth with a christening 3 or more years after the
  event — sits inside `hasEventBeforeBirth365_2`'s own 2-year tolerance.
- Every check that reads a child's LATEST birth sets aside that child's
  Christening, Baptism or BaptismRegistration when the child has a dated Birth:
  `latestChildBirthToBirth75`, `latestChildBirthToBirth80`,
  `latestChildBirthToBirthFemale45`, `latestChildBirthToMarriage35`,
  `childBirthRange40`, their relatives forms, and the prior-union skip of
  `childMarriageToMarriage15`. The child a warning names and cites is chosen the
  same way. Children born `22 Aug 1806` and `4 Mar 1818`, the second baptised
  `6 Jun 1850`, no longer raise `childBirthRange40`; with no dated Birth on the
  second child the baptism is still read, as its proxy. An open-ended Birth
  (`Aft 1800`) does not count here: the christening is then the only latest
  bound the birth has, and it stays. The decision is made per child, so one
  child's Birth never removes a sibling's baptism. The pair comparisons behind
  `similarChildren`, `similarChildrenConflictingDates`, `similarSpouses` and
  `similarSpousesConflictingDates` set a person's christening aside only when
  BOTH persons have such a Birth and none of that person's christenings falls
  within a Birth of the other's, comparing an open-ended date by the date it names
  (`Bef 6 Jun 1850` by 6 Jun 1850, `Aft 1825` by 1825, with the Old Style year
  before 1752 as for any other date), since its open side meets every date: a son
  born 1818 and baptised 1850 no longer overlaps a brother of a similar name born
  1830, so the two are not reported as one child recorded twice, while a duplicate
  built from the 6 Jun 1850 baptism, entered from it alone or with `1850`,
  `Bef 6 Jun 1850` or `Bef 1850` as its Birth, still meets that baptism and is still
  reported. A `Bef 1851` Birth names a later year than the baptism and reads as a
  different child. One shape reads as main did: a younger son of a similar name
  born in the year the elder was baptised reads as a duplicate. A pair of similarly named
  spouses can move between the two spouse tags. Both gate, and a write that dates
  or narrows one spouse's Birth can move the pair to
  `similarSpousesConflictingDates` and be refused for it where it was allowed
  before; with three similarly named spouses,
  `hasInterleavedChildrenIgnoreSimilarSpouses`, which gates, can fire where it did
  not.
  Reads of an EARLIEST birth are unchanged: a christening after the birth cannot
  move them, and one dated before its child's Birth is
  `hasChristeningBeforeBirth`'s question. Moving that side as well would remove
  the real `childBirthRange40` in `patrick-hoban-spouse`, where a child born
  `1 May 1875` carries a Baptism dated `10 May 1816`.
- A christening 18 or more years after the latest possible Birth raises
  `hasLateChristening18` instead (`implausible`, gate-exempt). In that sample
  these were real adult baptisms or other dates misfiled as christenings: a
  reader should see one, but it is not a contradiction.
- A christening BEFORE the birth is still `hasChristeningBeforeBirth`'s.

Measured 2026-11-06 against `5f8e6ffcbe` over the 236 committed e2e final
trees (2,442 persons), running `calculateWarnings` on every person before and
after: `hasEventBeforeBirth365_2` fell from 53 fires to 25,
`hasEventBeforeChristening365_3` from 24 to 1, and its relative mirror from 162
to 6. None was added. Every removed self fire, 13 distinct people, is a
christening or baptism after a dated Birth (born 1857, baptised 1868; born
1894, christened 1938). One of them also carries a real error, a Residence
`1935` on a person born `16 Jan 1940`, and `hasEventBeforeBirth365_2` still
flags it. `hasLateChristening18` fires 4 times, each a christening 20 to 44
years after the birth.

Measured 2026-12-01 at `c3e799cdc` (before) and `b5c52beac` (after) over the
257 committed e2e final trees (2,601 persons; `mckee-birth-1904` throws on both
sides and is left out), with `npx tsx dev/measure-parentage-gate-rate.ts --fires`: `childBirthRange40` fell from 6 fires to 5,
`latestChildBirthToMarriage35` from 1 to 0 and
`relativesLatestChildBirthToMarriage35` from 13 to 0. No tag gained a fire, and
none of the four similar-person tags moved. Every removed fire is one family in
`jens-nielsen`: Jens Nielsen, married `5 Jan 1849`, whose son Jens Peter was
born `24 Jun 1864`, christened `31 Dec 1892` and baptised `3 Jul 1897`, and so
was read as born in 1897. Read from the Birth, the children span 1846 to 1880.
The 13 relatives fires are that one parent seen from each of his 13 children.

**How the impossibility checks read a date.** The date-reading checks below
(`hasDeathBeforeBirth`, `hasChildBornBeforeParent`, `hasMarriageBeforeBirth`,
`hasMarriageAfterDeath`, `hasSpouseNotAliveTogether`,
`earliestChildEventToBirth12`, `hasLateChristening18` and the `…Estimated`
forms) read dates through `src/utils/impossible-date-range.ts`, not
`getDayRange` directly, and fire only when the dates cannot be right on any
reading of them. Every other tag reads as before.

- `1850` is every day of 1850; `Bef 1850` has no earliest day and `Aft 1850`
  no latest day.
- Before 1752 a date from 1 January to 24 March can belong to the following
  year as we count it, because the English year began on 25 March, so its
  latest day moves a year later. A split year (`Feb 1700/01`) is already read
  as the later year and is not moved again.
- A death is read from the death-like family less `Will`, which the living
  write; it falls on or before every one of those facts.
- A birth is read from Birth facts. With none, it is taken to be 0 to 2 years
  before the person's christening (lead, 2026-11-05), and the check emits its
  `…Estimated` tag (§ Estimated-birth forms).
- Step, adoptive, foster and guardian parent links are skipped
  (`isNonBiologicalSubtype`).

#### Family structure and names (`implausible`)

| Tag | Severity | Rule | Cause |
|-----|----------|------|-------|
| `tooManyChildren18` | implausible | 18 or more children | Children of more than one person merged, or duplicate child records |
| `tooManyFathers2` | implausible | Two or more male parents (only one biological father is possible) | A step/adoptive father recorded as biological, or a wrong link |
| `tooManyMothers2` | implausible | Two or more female parents | As above |
| `tooManyParents3` | implausible | Three or more biological parents, at least one with no sex recorded (which `tooManyFathers2` and `tooManyMothers2` cannot count) | A duplicate parent, or a step link recorded as biological |

The three parent counts above skip set-aside and ruled-out parents. A parent whose edge reads **set aside** (a weaker claim, or a denial below the proof bar, beside a concluded parent of the same slot whose own edge is in the tree) or **ruled out** (a `disproved` claim covers it) in a proof summary's claims is not counted, so an import set aside in favour of the concluded parent no longer reads as a rival. With no claims nothing is skipped. `person_warnings` reads
`research.json` for this, in the single-id and list forms, and fails open to counting every parent when the file is
absent or does not parse; `merge_warnings` applies it to the merged mob, and the write gate to both sides of its
subtraction (`tree-edit-tool-spec.md` §6).
| `missingFactsAndRelatives` | implausible | Empty stub: no facts other than `GenderChange`, and no relatives | An unfinished record |
| `hasBlankName` | implausible | A name entry carries a blank (empty-string) given name or surname part — distinct from a name part that is simply absent (see `missingSurnames`/`missingGivenNamesWithoutExactBirthLikeDate`) | An incomplete record |
| `hasDiffSurnameMale` | implausible | Male anchor has surnames that do not match each other (similarity ≤ 0.5) | Records from two same-given-name men merged |
| `missingSurnames` | implausible | Merge-mode only: no recorded surname | Incomplete record; hard to distinguish from same-given-name persons |
| `missingGivenNamesWithoutExactBirthLikeDate` | implausible | Merge-mode only: no recorded given name AND no exact birth-like date | Record too sparse to identify |

#### Estimated-birth forms (`implausible`)

With no Birth fact, the impossibility checks read the birth from a Christening,
Baptism or BaptismRegistration, taken to be 0 to 2 years before it (lead,
2026-11-05). A late christening can trip that estimate, so each check that
reads it emits its own tag at `implausible`, gate-exempt, and the message says
the birth is estimated. One severity per tag: the proxy reading never emits the
contradiction tag.

| Tag | Severity | Rule | Cause |
|-----|----------|------|-------|
| `hasDeathBeforeBirthEstimated` | implausible | `hasDeathBeforeBirth`, with the birth estimated from a christening | A late christening, a wrong date, or two people merged |
| `hasChildBornBeforeParentEstimated` | implausible | `hasChildBornBeforeParent`, with either birth estimated from a christening | A late christening, or a wrong date or link |
| `hasMarriageBeforeBirthEstimated` | implausible | `hasMarriageBeforeBirth`, with the birth estimated from a christening | An adult baptism, or a wrong date |
| `hasSpouseNotAliveTogetherEstimated` | implausible | `hasSpouseNotAliveTogether`, with a birth estimated from a christening | A late christening, or a wrong date |
| `earliestChildEventToBirth12Estimated` | implausible | `earliestChildEventToBirth12`, with the parent's birth estimated from a christening | An adult baptism, or a wrong date or link |

#### Data quality (`implausible`, reported last)

Listed, never blocking (lead, 2026-11-05): `implausible`, so `merge_warnings`
does not block on them, and gate-exempt, so no write is refused. They can fire
many times on one imported person, so `person_warnings` returns them after
every other warning, in both the single and the list form.

| Tag | Severity | Rule | Cause |
|-----|----------|------|-------|
| `noGenderFound` | implausible | No sex is recorded (gender absent or `Unknown`) | An incomplete record |
| `nonStandardDate` | implausible | A fact has `date` text that neither its `standard_date` nor `stdDate` can read (`dead`, `Spring 1790`); every such fact is listed | A date typed as free text, which no date check can read |
| `nonStandardPlace` | implausible | A fact has `place` text and no `standard_place`; every such fact is listed | A place not yet standardized, which no place check can read |

#### Relative-mob mirrors (`implausible`)

28 of the 76 self-checks above have a relative-mob variant that fires the
same condition on a one-hop relative (parent, spouse, or child) instead of
the anchor; the other 48 run on the anchor only. They are **always
`implausible`** regardless of the self-check's
severity — the anchor's own data isn't necessarily wrong; the issue is in
the relationship. Most variants keep the anchor in the warning's
`personId`/`personName` and name the flagged relative in `relatedPersonId`;
the three per-relative variants (`relativesEarliestChildBirthToBirth12`,
`relativesHasDeathBeforeChildBirth365_2`,
`relativesHasDeathBeforeChildBirth30_10`) put the relative in
`personId`/`personName` instead. Prefix conventions: `relatives*` = any relative,
`maleRelatives*`/`femaleRelatives*` = gender-restricted. See each row's
mirrored self-check for the rule. Ten of the 28 variants fire only in merge
mode, marked below, so `person_warnings` can emit 18 of them.

| Tag | Severity | Mirrors |
|-----|----------|---------|
| `relativesHasEventBeforeBirth365_2` | implausible | `hasEventBeforeBirth365_2` (merge-mode only) |
| `relativesHasEventAfterDeath1` | implausible | `hasEventAfterDeath1` (merge-mode only) |
| `relativesHasAgeRangeGreaterThan120` | implausible | `hasAgeRangeGreaterThan120` |
| `relativesHasEventBeforeChristening365_3` | implausible | `hasEventBeforeChristening365_3` |
| `relativesHasBurialBeforeDeath` | implausible | `hasBurialBeforeDeath` (merge-mode only) |
| `relativesHasBurialAfterDeath31` | implausible | `hasBurialAfterDeath31` (merge-mode only) |
| `relativesDeathRangeGreaterThan2` | implausible | `deathRangeGreaterThan2` |
| `relativesTooManyBirthDates2` | implausible | `tooManyBirthDates2` (merge-mode only) |
| `relativesTooManyDeathDates2` | implausible | `tooManyDeathDates2` (merge-mode only) |
| `relativesBirthLikeRangeGreaterThan8` | implausible | `birthLikeRangeGreaterThan8` (merge-mode only) |
| `relativesChildBirthRange40` | implausible | `childBirthRange40` (merge-mode only) |
| `relativesEarliestChildBirthToBirth12` | implausible | `earliestChildBirthToBirth12` |
| `maleRelativesEarliestChildBirthToBirth14` | implausible | `earliestChildBirthToBirthMale14` |
| `femaleRelativesEarliestChildBirthToBirth14` | implausible | `earliestChildBirthToBirthFemale14` |
| `relativesLatestChildBirthToBirth80` | implausible | `latestChildBirthToBirth80` |
| `femaleRelativesLatestChildBirthToBirth45` | implausible | `latestChildBirthToBirthFemale45` |
| `relativesEarliestChildMarriageToBirth30` | implausible | `earliestChildMarriageToBirth30` |
| `relativesLatestChildBirthToMarriage35` | implausible | `latestChildBirthToMarriage35` |
| `relativesChildMarriageToMarriage15` | implausible | `childMarriageToMarriage15` |
| `relativesHasDeathAfterChildBirth90` | implausible | `hasDeathAfterChildBirth90` |
| `relativesHasChildDeathAfterParentBirth200` | implausible | `hasChildDeathAfterParentBirth200` |
| `relativesHasDeathBeforeChildBirth30_10` | implausible | `hasDeathBeforeChildBirth30_10` |
| `relativesHasDeathBeforeChildBirth365_2` | implausible | `hasDeathBeforeChildBirth365_2` |
| `femaleRelativesHasDeathBeforeChildBirth365` | implausible | `hasDeathBeforeChildBirthFemale365` |
| `femaleRelativesHasDeathBeforeChildBirth2` | implausible | `hasDeathBeforeChildBirthFemale2` |
| `relativesHasEarlyMarriage14` | implausible | `hasEarlyMarriage14` (merge-mode only) |
| `relativesHasLateMarriage90` | implausible | `hasLateMarriage90` (merge-mode only) |
| `maleRelativesHasDiffSurname` | implausible | `hasDiffSurnameMale` |

#### Project rules (not ported from FamilySearch)

| Tag | Severity | Rule | Cause |
|-----|----------|------|-------|
| `hasEventInOtherCountry` | implausible | A non-migration, non-residence event (on the person or on a Couple relationship) is in a country that bidirectionally contradicts every birth and death anchor country, when those anchors agree | A record attached to the wrong person, or a mis-standardised place |
| `hasPlaceStandardOtherCountry` | implausible | A fact (on the person, then on a Couple relationship) has a `place` text whose country `countryConsistency` finds its own `standard_place` contradicts, or whose last part names a US state, Puerto Rico or Canadian province that `divisionContradiction` finds its `standard_place` lies outside ("Washington County, Texas" with "Texas, Washington, Kentucky, United States"); the first such fact is reported, and the message says "country" or "state or province" | A mis-standardised place, usually FamilySearch-supplied — the standardized value, not the event, is wrong |
| `hasBirthFarFromParentsResidence` | implausible | person_warnings only (never `calculateWarnings`): the anchor's birthplace (a placed Birth, else Christening, else Baptism) is farther from a parent's residence dated within 20 years of the birth than the era's limit — 25 mi before 1850, 250 mi 1850–1949, 500 mi from 1950 | A record of a different person attached, or a mis-standardised place |

### Birthplace far from the parents' residence

`hasBirthFarFromParentsResidence`. The only check that
needs the network, so it runs in `personWarningsTool` after
`calculateWarnings` and never inside it: `calculateWarnings` stays synchronous
and offline because the tree write gate (`introduced-warnings.ts`) and
`merge_warnings` call it. Those two never see this tag.

- **Birth anchor:** the anchor's first `Birth` fact with a `standard_place`;
  else the first `Christening`, else the first `Baptism`, with one. Its date is
  that fact's own; when that is missing, unparseable or open-ended, the earliest bounded date on any
  birth-like fact.
- **Residence:** each parent's residence-like facts with a `standard_place`
  and a bounded date. Only a residence within **20 years** of the birth under
  every reading of both dates is compared — `Bef`/`Aft` dates are open-ended
  and never qualify. No such residence → no check, no lookup (decided, lead,
  2026-08-31).
- **Limit by the birth's era:** before 1850, 25 miles; 1850–1949, 250 miles;
  1950 and later, 500 miles (decided, lead, 2026-08-31). A birth date range
  that straddles a boundary takes the more generous band it touches.
- **No birth date:** skipped. The ruled "different country and more than
  100 miles" row for an undated birth is therefore not reached: with no date
  there is no 20-year window, so no residence qualifies.
- **Lookup:** `standardPlaceToCoords` (anonymous Places API), names
  de-duplicated, at most 4 at once, with one overall cap of 30 seconds
  (`PLACE_LOOKUP_BUDGET_MS`). Each Places request retries transient failures
  itself (`place-api.ts`, through `fetchWithRetry`); the cap bounds the whole
  step, which the ruling keeps under 60 seconds. A name that does not resolve, a lookup that
  throws, or the cap expiring skips the pairs that needed it; every other
  warning is still returned (decided, lead, 2026-09-27: lookup failure skips
  the check). The resolver is injectable (`personWarningsTool(input, { placeCoords })`);
  the unit eval harness passes one that returns `null`, so the check never
  fires there.
- **Fires** on the first pair whose haversine distance (whole miles) exceeds
  the limit: `implausible`, `facts` = the birth fact and the residence fact,
  `relatedPersonId` = the parent. No relative-mob mirror.

The skip-on-undated rule and the generous band for a straddling range were
defaults put to the lead and kept (decided, lead, 2026-10-08). The same answer
moved the retry for place lookups down to the HTTP call in `place-api.ts`,
rather than wrapping the resolver's calls.

### The four `person_quality` parity checks

`hasDelayedBurial365`, `hasNoChildrenConflict`,
`hasNoCoupleRelationshipsConflict`, and `hasStillbirthConflict` model four
conditions FamilySearch's `person_quality` score reports (`DELAYED_BURIAL`,
`NO_CHILDREN_CONFLICT`, `NO_COUPLE_RELATIONSHIPS_CONFLICT`,
`STILLBIRTH_CONFLICT`) that are decidable from `tree.gedcomx.json` alone, so
they run for every person in the project tree, linked or not. FamilySearch
publishes no Java source for these — they are not a warnings.java port.

**Fact-type strings.** `NoChildren` and `NoCoupleRelationships` are person
facts; `CoupleNeverHadChildren` is a fact on a **Couple relationship**, not
on either person. All three are defined by FamilySearch's own SDK enum
`FamilySearchFactType` (`FamilySearch/gedcomx-java`, path
`extensions/familysearch/familysearch-api-model/src/main/java/org/familysearch/platform/ct/FamilySearchFactType.java`,
namespace `http://familysearch.org/v1/`): `http://familysearch.org/v1/NoChildren`
("Person fact type: Person had no children."),
`http://familysearch.org/v1/NoCoupleRelationships` ("Person fact type:
Person has no couple relationship."), and
`http://familysearch.org/v1/CoupleNeverHadChildren` ("Couple fact type:
Couple never had children."). `Stillbirth` is GEDCOM X's own
`http://gedcomx.org/Stillbirth`. All four already reach `tree.gedcomx.json`
— `stripFactTypeUri` keeps the trailing path segment of any fact-type URI,
and `tree-shape.ts` does not restrict fact-type values — so no converter or
schema change was needed. A test converts a full GedcomX document carrying
these exact wire URIs through the real `toSimplified()` and asserts that
`calculateWarnings` emits the matching tags, guarding the constants against
a converter or spelling drift.

**Delayed burial: 365-day threshold, most-generous bounds.** Burial
normally happens within days of death, so a gap over a year is most likely a
data error. But a funeral delayed about a year is legitimate in some places,
and reburials and a later interment of ashes can also trip it, which is why
the severity is `implausible`, not `contradiction`. The
check reads the earliest possible Burial day minus the latest possible
Death day (`factDaysDiffLatestEarliest`, the conservative pairing
`hasBurialAfterDeath31` uses, with the two sets swapped), with
`imperfectDateFudgeDays` at 0 rather than 365: that pairing
is already the most generous reading, and widening it further would swallow
the whole 1-to-3-year band this check exists to catch, since every
year-only hit would then already span 4+ years. Burial is in the death-like
family, so a burial 3 or more calendar years late already fires
`deathRangeGreaterThan2` too — both tags firing together on the same person
is expected, not a bug; `hasDelayedBurial365`'s unique reach is the
one-to-three-year band under that.

**No Children: three views, one tag.** `hasNoChildrenConflict` folds
FamilySearch's `NO_CHILDREN_CONFLICT`,
`COUPLE_NEVER_HAD_CHILDREN_FACT_YET_HAS_CHILDREN`, and
`CHILD_OF_CHILDLESS_COUPLE` into one issueType, since all three are the same
shape of contradiction — a "no children" fact somewhere the tree's own
ParentChild links disagree with: (a) the anchor's own `NoChildren` fact
contradicted by the anchor's own qualifying children; (b) a
`CoupleNeverHadChildren` fact on a Couple relationship the anchor belongs
to, contradicted by a qualifying child of both partners; (c) the same
couple fact on the anchor's own parents, contradicted by the anchor itself
being their qualifying child.

A ParentChild edge qualifies only when its `subtype`
(`gedcomx-convert.ts`'s `uriToSubtype`) is undefined or `"Biological"`. A
couple marked as never having children can still have raised an adopted,
step, or foster child, so under the spec's most-generous-reading principle
only a biological or unspecified link contradicts the marker — an
`"Adoptive"`, `"Step"`, `"Foster"`, or `"Guardian"` edge does not count, on
either side of view (b) or (c).

**Stillbirth: the same most-generous age reading.** `hasStillbirthConflict`
fires on a `Stillbirth` fact plus any of: a spouse, or a marriage-like fact
on the anchor; a child — unfiltered by subtype, unlike the No Children
views above, since a stillborn person cannot have raised any child, adopted
or not; or living to at least age 1,
where "age 1" is read the same conservative way as the burial check — the
smallest possible gap between the latest possible birth-like-or-`Stillbirth`
day and the earliest possible Death day is still >= 365 days (fudge 0, not
365).

**Two more consumers, and none of the four is gate-exempt.** All four run
inside `calculateWarnings`, so they also reach `merge_warnings`, where only the
three contradictions block, and the tree-write gate in
`src/validation/introduced-warnings.ts`. None is in `GATE_EXEMPT_TYPES`, so a
`tree_edit`, `tree_correct`, `materialize_facts` or `merge_tree_persons` write
that introduces one is refused until the caller justifies it. For the three
contradictions that is the point: a write that gives a child to a couple marked
as never having children should have to say why. `hasDelayedBurial365` stays out
for the reason the `implausible` parent-age tags do. A reburial or a later burial
of ashes is legitimate but rare, and a one-line justification records it.

### Interleaved children by two spouses

`hasInterleavedChildrenIgnoreSimilarSpouses` fires when a person
has children by two spouses and a child of one is born between two children of
the other. That usually means one spouse recorded twice in a pair neither
similar-spouse tag reports (a nickname, a maiden and a married surname, a distant
spelling, or a similar-named pair after the first of its kind), two people merged
into one, a spouse attached to the wrong person, or a spouse's child by an
earlier partner linked as the anchor's own when the link should be `Step`; real
plural marriages exist, so it is `implausible`.

**Which spouse a child belongs to.** The anchor's Mob is built over the whole
project tree, so a child's second ParentChild edge is there to read. A child
counts for spouse S only when its qualifying parents (`isQualifyingParentChildEdge`:
`Biological` or no subtype) are the anchor and exactly S, and S shares a Couple
relationship with the anchor. A `Step`, `Adoptive`, `Foster` or `Guardian` edge
is not a qualifying one, so a child linked to the anchor or to S only that way,
or with no second qualifying parent, or with two, counts for no one. Counting a child under every spouse it links to was considered and rejected:
a child linked to both spouses would then stand inside one spouse's family while
belonging to it, and `tooManyParents3` already reports a child with three parents.
Over the corpus measured below, before the similar-spouse skip, that reading fires on
5 anchors rather than 3.

**Dates.** Birth facts only: `birthReading` (`utils/impossible-date-range.ts`)
gives the union of each child's Birth facts, each read by `factRange`, and a
reading it estimates from a christening is skipped. No christening proxy: a proxy
reading would need its own `…Estimated` tag (one severity per tag). It fires when, for spouses A and B, some
child x of B and two children a1, a2 of A satisfy `a1.latest < x.earliest` and
`x.latest < a2.earliest`, so no reading of the three dates removes the overlap:
a child dated `1850` against `1850` and `1852` does not fire, `1851` does, and
`Bef 1855` never sits inside a span.

**Similar spouses are skipped.** The pair `similarSpouses` reports, and the pair
`similarSpousesConflictingDates` reports, are left to those tags (the check calls
their own predicates): the two spouses are usually one person recorded twice, and
firing here as well would report one duplicate spouse twice. Hence the tag's
`IgnoreSimilarSpouses` suffix, as `hasCloseChildBirthsIgnoreSimilarChildren`
skips similar children. Each of those tags reports only the first similar pair of
its kind (dates conflicting or not), so with three or more spouses a second pair of
the same kind is not skipped here: no other tag would report it. Measured 2026-11-09 at 7c17dbb9c over the 236 committed
e2e final trees (`calculateWarnings` on every person with two or more Couple
edges, and again with each spouse renamed so that no pair is similar): the rule
without the skip fires on 3 anchors, `similarSpouses` already
fires on 1 of them (`inocente-lopez-death`), and the tag fires on the other 2
(`jimmie-jewel-neal`, `victoriano-macatangay-parents`). The skip is by name, so a
wife recorded under two spellings the name matcher does not call similar
("Gabina Sinquino", "Gabina Singamuto") still fires here.

**One warning per spouse pair, and which three children it names.**
`relatedPersonId` is B, the spouse whose child falls inside the span; `facts` are
three Birth facts, the first dated one of each of x, a1 and a2, and the message
names both spouses and the three children. x is B's earliest-born child that some
child of A is born before and another after; a1 is the child of A whose birth ends
last before x, and a2 the one whose birth begins first after it: x's nearest
siblings by A. When the children interleave both ways, the direction whose x is
born first is reported. One fact per child is enough evidence: when the rule
fires, every Birth fact of a1 ends before every Birth fact of x begins, and every
Birth fact of x ends before every Birth fact of a2 begins.

The write gate keys a warning on its facts, so these choices decide which writes
read as introducing it. Nearest siblings rather than the eldest and youngest,
because then a child of A added or removed away from x keeps the key: a new eldest
or youngest child keeps it unless it brings an earlier child of B inside a span,
and removing a child of A keeps it unless that child is one of the three cited. A
second Birth fact on a witness that leaves it the witness, or a later child of B
inside the span, keeps it too. These change it, and the gate asks for a
justification again: a child of A born between x and a nearest sibling, or a child
of B born inside a span before x (each closer evidence, however it arrives);
removing a cited child while another child of A stands beyond it, since its fact
leaves the key; dating an undated child into one of those places; a merge that
replaces a witness child's first Birth fact (the gate remaps person ids after a
merge, not fact ids); and a reverse-direction hit with an earlier x, which also
moves `relatedPersonId`. In `merge_warnings`, which dedupes on
`issueType|personId|relatedPersonId|severity`, two pairs that share the inside
spouse show as one advisory.

**It gates.** It is not in `GATE_EXEMPT_TYPES`, with `similarSpouses` and
`hasDissimilarSpousesWithSameMarriageYear`: each reports a spouse-structure claim
the writer is making, not an import artefact, and the exempt class of
implausibilities is the age priors, which this is not. A real plural marriage still
writes, with a justification. In `merge_warnings` it is advisory, since only
`contradiction` blocks there. Measured with `dev/measure-parentage-gate-rate.ts`
on 2026-11-09 over 236 trees and 2619 ParentChild edges: refusals move from 106
(measured at ca2a92571, before this tag) to 118 (measured at 7c17dbb9c, with it), the 12 added edges being the six witness edges (anchor and
spouse to each of the three children) of the two trees named above.

**No `relatives*` twin.** A spouse-mob has no coparents and a parent-mob has no
spouses, so a relative form could never fire.

---

## Error Handling

### Why data-level conditions now throw

This changed as a direct result of the 2026-05-27 review, and the chain
is worth recording so it isn't "fixed" back later by mistake:

1. **What the original spec did.** Data-level conditions (missing file,
   unknown person, empty tree) **returned** a result carrying an
   explanatory string, e.g.
   `{ personsChecked: 0, message: "tree.gedcomx.json not found... Run person_read first." }`.
   The `message` field is what told the user what went wrong and what to
   do next.
2. **What the review removed.** Both `personsChecked` and the top-level
   `message` field were deleted ("keep it simple").
3. **The consequence of that removal.** The success output is now just
   `{ warningCount, warnings[] }`. So an empty result —
   `{ "warningCount": 0, "warnings": [] }` — became **ambiguous**: it
   could mean "checked the anchor, found nothing wrong" *or* "couldn't
   run at all, so nothing was checked." No field is left to tell those
   apart, which risks a silent failure (the user thinks the tree is
   clean when the tool never ran).
4. **What we resorted to.** These data-level conditions now **throw**
   instead of returning. The `index.ts` CallTool handler catches the
   throw and serializes it into a readable `{ error: ... }` result
   (`isError: true`), so the user still gets the actionable message
   ("run person_read first") — it is just framed as a failure rather than
   mistaken for a clean tree. The only normal-result case left is
   "anchor checked, no warnings found."

| Condition | Behavior |
|-----------|----------|
| `projectPath` not provided | Throw: `"projectPath is required"` |
| `personId` not provided | Throw: `"personId is required"` |
| `tree.gedcomx.json` is invalid JSON | Throw: `"Failed to parse tree.gedcomx.json: {parseError}"` |
| `projectPath` is a real directory holding **neither** project file | **throw** `NO_PROJECT_REFUSAL`; `server.ts`'s gate refuses the call first, naming `project_create` and init-project (`guardrail-enforcement-spec.md` §5); called directly the tool fails with `NO_PROJECT_REFUSAL`, marked `isError`, with no `reason`. The tool classifies the directory itself, so a folder with no tree gets this message rather than a raw path error |
| `projectPath` is not an existing directory | Throw: `"projectPath does not exist: {projectPath}"` |
| `tree.gedcomx.json` not found at path, in a folder that *does* hold `research.json` | Throw: `"tree.gedcomx.json not found at {projectPath}. Run person_read first to populate the tree file."` — a broken project stays loud, and this message is the more useful one |
| `personId` not found | Throw: `"Person '{personId}' not found in tree.gedcomx.json."` |
| File has no `persons` array | Throw: `"No persons found in tree.gedcomx.json."` |
| Date is unparseable | `getStandardDate` returns `null`, warning check skips the fact silently |

The throw-vs-return behaviour above shipped. The `no_project` return row
was re-decided when the write-boundary invariants were settled, and the
diagnostic-field alternative to throwing was not adopted.

---

## Files

### `packages/engine/mcp-server/src/types/person-warnings.ts`

- `PersonWarningsInput` — `{ projectPath: string; personId: string | string[] }`
- `PersonWarning` — the warning object shape
- `PersonWarningsList`, `PersonWarningsListEntry`, `BirthplaceCheck` — the list form's output
- `PersonWarningsResult` — the output shape, single or list

### `packages/engine/mcp-server/src/tools/person-warnings.ts`

- `personWarningsTool(input)` — main function.
- `personWarningsToolSchema` — MCP tool schema
- `personIdsOf(value)`, `MAX_PERSONS`, `problemKey(warning)` — the list form's
  input parsing, its 50-id cap, and its de-duplication key
- `ALL_WARNING_TAGS` — the array of every `issueType` tag the tool emits;
  imported by the drift lint as the shipped source of truth
- `getPersonName(person)` — display-name resolution, exported for tests
- One predicate function per check (e.g. `hasEventAfterDeath`,
  `earliestChildBirthToBirth`, `hasAgeRangeGreaterThan`), each exported
  for unit testing. Date handling is delegated to `src/utils/fact-helpers.ts`,
  `src/utils/date-standardize.ts`, and `src/utils/date-helpers.ts`
  (see § Date Parsing Rules) — there are no date-parsing helpers in this
  file.

### `packages/engine/mcp-server/src/index.ts`

Registered following the existing tool pattern (import, ListTools,
CallTool).

### `packages/engine/mcp-server/dev/try-person-warnings.ts`

Smoke-test script:

```bash
cd packages/engine/mcp-server
npx tsx dev/try-person-warnings.ts /path/to/project I1        # anchor person (required)
```

### `packages/engine/mcp-server/tests/tools/person-warnings.test.ts`

Unit tests (see Testing section below).

### `packages/engine/mcp-server/tests/tools/person-warnings-birth-residence.test.ts`

`hasBirthFarFromParentsResidence`, driven through `personWarningsTool` with an
injected place resolver, so no test reaches the network.

### `packages/engine/mcp-server/tests/tools/person-warnings-list.test.ts`

The list form and its four protections (§ List form), with an injected place
resolver.

---

## Testing

Unit tests live in
`packages/engine/mcp-server/tests/tools/person-warnings.test.ts`. They
exercise the per-check predicates and the tool end-to-end against
fixture trees; there are no `extractYear`/`extractEarliestYear`/
`extractLatestYear` tests, because those helpers do not exist (date
handling is tested where it lives, under `src/utils/`).

**Per-tag coverage is partial.** Roughly half of the 104 tags are named
in that test file; the rest are covered indirectly or not at all. The
drift lint proves a tag is *documented and emitted*, never that its
catalogue entry reads correctly — so a reviewer verifying a
newly-derived entry must read the predicate, not lean on a test.

### Integration tests

| # | Scenario | Expected |
|---|----------|----------|
| 1 | File not found | Throws; message mentions "not found" |
| 2 | Invalid JSON | Throws parse error |
| 3 | Empty persons array | Throws "No persons found" |
| 4 | `personId` not in file | Throws; message mentions "not found" |
| 5 | Anchor with no facts | `warningCount: 0`, empty `warnings` array |
| 6 | Multiple warnings on the anchor | All warnings returned |
| 7 | File contains a person outside the anchor's mob with impossible data | That person is NOT reported (scoping) |
| 8 | Clean data, no warnings | `warningCount: 0`, empty `warnings` array |
| 9 | `personId` omitted | Throws "personId is required" |

---

## Extensibility

### This spec is the full catalogue

§ Tag Catalogue documents **every** tag the tool emits, and the drift
lint enforces that. The check-warnings agent's
Appendix A (formerly `references/warning-checks.md`) is a **curated, agent-facing subset** — it
does not have to list every tag. So a new tag must be documented here
and need not be added to that reference.

### How to add a new warning

1. Choose a camelCase tag name (e.g. `hasSomethingImplausible`), matching
   the FamilySearch MobWarnings convention already used.
2. Add its `const TAG = "hasSomethingImplausible";` and a `checkX(mob)`
   emitter in `src/tools/person-warnings.ts`, returning a `PersonWarning`
   with `scoreType: "COHERENCE"`, the chosen `issueType`, and a
   `severity` of `contradiction` or `implausible`.
3. Wire the check into `calculateWarnings` so it is emitted. A check that
   needs the network cannot go there — the write gate and `merge_warnings`
   call it synchronously — so it is appended in `personWarningsTool` instead,
   as `hasBirthFarFromParentsResidence` is, and the two sites below never see
   its tag.
4. Add the tag to the `ALL_WARNING_TAGS` array.
5. Add unit tests in `tests/tools/person-warnings.test.ts` (the networked
   `hasBirthFarFromParentsResidence` has its own,
   `tests/tools/person-warnings-birth-residence.test.ts`).
6. Add the tag's row to § Tag Catalogue in this spec.
7. Bump the three hardcoded tag-count assertions in
   `tests/packaging/person-warnings-spec-drift.test.ts` (the `toBe(104)` guards)
   to the new total.
8. **Run the drift lint** (`make engine-test`, or the
   `tests/packaging/person-warnings-spec-drift.test.ts` suite directly).
   It is bidirectional: it fails if the tag is emitted but undocumented,
   or documented but not emitted. Steps 4 and 6 both feed it.

**The drift lint cannot check step 3.** It reads the source *text* for
`issueType:`, so it finds the tag inside a `checkX` body whether or not
`calculateWarnings` ever calls it. Skip the wiring and the lint still passes,
with a check that can never fire — and every self-check in the relative-mob
family has a twin, so the usual way to get this wrong is to wire one and not
the other. Only a unit test that drives `calculateWarnings` proves step 3; write
one per check, not one per pair.

**A new tag reaches two more sites than this tool.** Both import
`calculateWarnings`, not a tag, so a grep for an existing tag name finds neither.
Grep for `calculateWarnings` when sizing the blast radius.
- `merge_warnings` surfaces the result as its pre-merge coherence gate. Its
  `warningCount` rises; only `contradiction` blocks there.
- `src/validation/introduced-warnings.ts` is the write gate for `tree_edit`,
  `tree_correct`, `materialize_facts` and `merge_tree_persons`. It refuses a write
  that introduces a warning at any severity until the caller justifies it, unless
  the tag is in `GATE_EXEMPT_TYPES`. A new `implausible` tag therefore can refuse a
  tree write. Decide whether it belongs in that exempt set.

  **`GATE_EXEMPT_TYPES` membership, and why each entry is there.** The set is
  matched against `issueType` by string equality, so an entry that is not a real
  tag exempts nothing — pinned by `person-warnings-spec-drift.test.ts`, which
  fails on a typo and on a case-only variant.

  **The line is the class, not the frequency.** A tag is exempt when it reports
  a DATA-QUALITY artefact — an import that duplicated a person, a stub with one
  fact, two spellings of one name — and gating when it reports a genealogical
  IMPOSSIBILITY the writer would be asserting. An earlier draft of this list
  picked the five most frequent tags instead, which put a real impossibility
  (`hasCloseChildBirthsIgnoreSimilarChildren`, two DISSIMILAR children born
  2–240 days apart) on the exempt side while `similarChildren` — one person
  recorded twice, the artefact class the list exists for — kept refusing.

  **A relative or gendered form is exempt iff its self form is.** They are the
  same predicate at the same severity evaluated from a different anchor, so
  splitting a pair means one write refuses and an identical one does not.
  Stated here as prose the rule was silently broken by four pairs, one of them
  refusing a write in a committed run log, so it is now derived from
  `ALL_WARNING_TAGS` and asserted by `person-warnings-spec-drift.test.ts`
  rather than maintained by hand.

  **The one pair that gates: `earliestChildBirthToBirth12` and
  `relativesEarliestChildBirthToBirth12`.** At cutoff 14 the gendered forms are
  a child-bearing-age prior and stay exempt — 13 is young, not impossible. At
  cutoff 12 the same check also fires when a child is born BEFORE their parent,
  reading the whole birth-like family (`hasChildBornBeforeParent` gates too, but
  reads Birth facts only), so exempting it let every gated writer accept one. The
  pair still travels together; it travels on the gating side.

  What makes that safe is the predicate reading the child's LATEST date bound
  (`earliestYearOfChildFacts(..., "latest")`), so it fires on a certainty rather
  than a possibility: a child dated `Bef 1880` spans 1870..1880 and under a
  parent born 1860 could be the parent's age 10 or 20, and only the second
  reading declines to call that a warning. **This reverses a recorded call** —
  the 2026-06-02 meeting overrode the spec's conservative-range principle here
  in favour of an earliest-to-earliest bound, decided when `person_warnings`
  only reported and over-firing cost a glance rather than a refused write. No
  test pinned it: all five used exact years, where the two bounds coincide.

  **The two age-12 tags are emitted once per impossible CHILD, not once per
  parent.** That is a second deliberate divergence from Java, alongside the
  latest bound. A single warning per parent cannot say which child is
  impossible, and the gate subtracts on a key that includes the child — so with
  one warning keyed on whichever child sorted first, adding a second impossible
  child either refused (the key moved) or **landed** (the parent already carried
  that key), decided by nothing but the dates. The landing case was the serious
  one and is a real corpus shape: `elisabetha-sugecz-parents` carries a mother
  born 1810 with children born 1816, 1820 and 1821, of which the one-per-parent
  form reported only the first. The four age-14 forms stay one-per-parent — they
  are exempt, so the gate never subtracts on them — but their child picker and
  message age now read the latest bound too, or they name the earliest-POSSIBLE
  child and print an age that never triggered them.

  **The eight `hasDeathBeforeChildBirth*` tags are emitted per posthumous child
  too**, for the same gate-key reason. Java compares the parent's
  death with the EARLIEST child only, so one child born in time hid every later
  one, and adding a second posthumous child changed no key and landed. Each
  child born more than the tag's threshold after the death now gets its own
  warning naming that child. The two `femaleRelatives*` forms check every female
  relative, not the first, but report only the ANCHOR's own birth: they key on
  the anchor as `personId`, and a relative mob with children is a parent mob
  (anchor plus siblings), so a per-sibling form would mint a new key whenever an
  in-time child is linked to a mother who already has a posthumous one, and
  refuse a write that introduced nothing. The posthumous sibling is still
  reported by the mother's self form and by that sibling's own anchor.
  Re-measured 2026-11-04 at b0e57bde2a (235 trees, 2593 edges): the change moves
  refusals from **101 to 104** edges (74 distinct warnings, was 51). All the new
  ones are in `elsa-heikkinen-birth`, and each links a mother who died in
  February 1826 to a child born 1827–1832. No child born in time is refused.
  Re-measured 2026-11-09 (236 trees, 2619 edges): `hasInterleavedChildrenIgnoreSimilarSpouses`
  moves refusals from **106** (measured at ca2a92571) **to 118** (measured at 7c17dbb9c)
  edges, two distinct warnings, one each in `jimmie-jewel-neal` and
  `victoriano-macatangay-parents` (§ Interleaved children by two spouses).
  Re-measured 2026-12-01 (257 trees, 2816 edges): reading a child's latest birth
  without a christening that follows its dated Birth (§ The late-christening fix)
  moves refusals from **135** (measured at c3e799cdc) **to 134** (measured at
  b5c52beac) edges, 81
  distinct warnings to 80. The edge no longer refused links Jens Peter Nielsen,
  born 1864 and baptised 1897, to his own father in `jens-nielsen`; it was
  refused for `childBirthRange40`. No refusal was added.

  Measured over the committed e2e final trees at a36651a33, 203 trees and 2266
  ParentChild edges: gating parentage edges unexempted refuses **419 of 2266** (18.5%) — 559
  instances across 74 runs (`--all`; 506 with `--all --no-widen-hop`). After the
  exemptions it refuses **67 of 2266** (3.0%), 75 instances across 20 runs and 41
  distinct warnings, and every tag still gating is an impossibility rather than a
  prior: `hasCloseChildBirthsIgnoreSimilarChildren` (32), `tooManyMothers2` (16),
  `earliestChildBirthToBirth12` (8), `relativesEarliestChildBirthToBirth12` (8),
  `tooManyFathers2` (6), `childBirthRange40` (3) and
  `relativesHasAgeRangeGreaterThan120` (2). The two-parents-of-one-sex tags
  account for 22 edge-level instances but only 10 distinct warnings, because
  removing either parent edge introduces the same one; the script prints both
  columns so they are not confused. A genealogist read those cases on
  2026-10-05 and reported most to be one person entered twice rather than
  competing parentage, with no adoption the warning would wrongly refuse — a
  human judgement, attributed rather than quoted as a measurement. Those two
  tags now also ignore an `Adoptive`, `Step`, `Foster` or `Guardian` parent edge,
  counting only edges that claim biological parentage; the corpus carries none of
  those four, so that is a shape fixed rather than a rate moved.

  **One relative hop is computed, and what it fixes is a false REFUSAL.**
  `calculateWarnings` anchors a `relatives*` warning on the relative that has the
  problem, and emits it from every anchor that relative is a relative OF — so
  when the path to such an anchor IS the edge being added, the after side
  surfaces a warning the before side cannot reach, and a warning the tree has
  carried all along reads as introduced. The gate therefore computes warnings one
  relationship hop out from the touched set, on the after tree. Measured cost on
  parentage edges: **16 of the 83** that would otherwise be refused were refused
  for a warning they did not introduce, leaving 67, and the widened run loses no
  true refusal. **It is not subtract-only in general** — that figure is parentage
  edges alone. Review measured fact writes separately, sampling every fourth
  committed fact as an added fact: 37 refusals without the hop and 47 with, the
  10 extra all parent-anchored and all true catches. Both directions are the same
  mechanism, the before side reaching what the after side reports. An earlier
  reading of this shape as a false ALLOW measured 0; that measurement was taken
  while `earliestChildBirthToBirth12` was exempt, which is why the cost was
  invisible. The before tree was scanned too, for a removal case that on
  measurement does not exist: a removed edge's endpoints are already touched,
  dropping the before pass changes no test and no corpus figure.

  Re-derive every count above with `dev/measure-parentage-gate-rate.ts` before
  changing the list (`--all` for the unexempted figure, `--no-widen-hop` for the
  18); do not hand-copy them.

**The prose counts in this spec are not linted.** `catalogueTags()` compares the
tag *set* only, so every sentence stating a total ("the N tags", "M of the K
self-checks") ships stale and silent. Update them with step 7; `git grep -n` for
the old numbers across this file and
`docs/person-quality-vs-person-warnings-coverage.md`, and read the hits rather
than trusting a single-line replacement — several of these sentences wrap.

No schema changes needed — warnings are a flat array of the same
`PersonWarning` shape.

### Future warning candidates

These are not yet implemented but are good candidates for extension.
Severities use the shipped vocabulary (`contradiction` / `implausible`),
renamed from the retired `error` / `warning`.

| Candidate | Severity | Description |
|-----------|----------|-------------|
| `BORN_TOO_EARLY` | `implausible` | Birth year < 1000 |

> **Struck — shipped:** several rows this table once listed have shipped,
> so they are struck the way `MOTHER_TOO_OLD` was:
> - `MOTHER_TOO_YOUNG` → `earliestChildBirthToBirth12`, and also
>   `earliestChildBirthToBirthFemale14`. That tag was chosen over widening
>   `earliestChildBirthToBirth12`'s cutoff to 14, which the same measurement shows adds
>   **0** male-or-other hits — so false positives are not what decided it. What decided it
>   is that widening renames a ported tag and moves its semantics away from
>   `warnings.java`, where adding a female-gated tag is the same documented divergence
>   `latestChildBirthToBirthFemale45` already makes.
> - `LIVED_TOO_LONG` → `hasAgeRangeGreaterThan120`.
> - `BIRTH_AFTER_MOTHER_DEATH` → `hasDeathBeforeChildBirthFemale365`
>   (loose) and `hasDeathBeforeChildBirthFemale2` (exact-day).
> - `BIRTH_AFTER_FATHER_DEATH` → `hasDeathBeforeChildBirth365_2` (loose)
>   and `hasDeathBeforeChildBirth30_10` (exact-day).
> - `MARRIAGE_BEFORE_BIRTH` → `hasMarriageBeforeBirth`. `hasEventBeforeBirth365_2`
>   reads only the person's own facts, and a marriage lives on the Couple
>   relationship, so it never saw one.
> - `CHILD_TOO_OLD` → `hasChildBornBeforeParent` (a contradiction). The
>   `earliestChildBirthToBirth` family also fires on it, as an age prior.
> - `FATHER_TOO_OLD` → `latestChildBirthToBirth75` for ages 75 to 79, beside
>   `latestChildBirthToBirth80` from 80.
>
> **Removed in review:** `DUPLICATE_FACTS` (multiple facts of the same
> type with identical dates) was dropped — the same birth date
> legitimately appears in, e.g., a civil registration and a christening
> record, so it isn't a problem (Richard). Some candidates above —
> notably mother/father child-spacing checks — need **full-date**
> precision, not year-only; see the date-parsing note.
>
> **`MOTHER_TOO_OLD` struck — built:** shipped as
> `latestChildBirthToBirthFemale45` (`person-warnings.ts`), female-gated,
> on a >= cutoff (not the `> 50` this table listed). Cutoff is 45, lowered
> from an original 55; severity unchanged (`implausible`, not promoted — the
> check fired 0 times at 55 across the e2e corpus, so promotion would be
> an unmeasured doctrine commitment). Two alternatives were rejected: a
> gender-neutral 45 (flags 31 people vs. 6, 25 of them men — a 45-74 gap
> is unremarkable for a father, unlike a mother); and keeping 55 plus a
> second check banded to [50, 55) (superseded once both bands share one
> severity, since two checks on one predicate double-fire on a single fact
> and double-count in the check-warnings cluster rule).

---

## Verification

### Automated

```bash
cd packages/engine/mcp-server && npm run build && npm test
```

### Manual Layer 1 (MCP Inspector)

```bash
npx @modelcontextprotocol/inspector node build/index.js
```

- Call `person_warnings({ projectPath: "/path/to/project", personId: "I1" })`
  — checks the anchor and its one-hops
- Call `person_warnings({ projectPath: "/path/to/project" })` — throws
  (personId is required)
- Call `person_warnings({ projectPath: "/nonexistent", personId: "I1" })`
  — throws file-not-found
- Call `person_warnings({ projectPath: "/path/to/project", personId: "ZZZZ" })`
  — throws person-not-found

### Manual Layer 2 (Claude Code)

- "Check Patrick (I1) for data problems" — Claude should call
  `person_warnings` with `personId: "I1"`
- "Are there any warnings for person I1?" — Claude should call
  `person_warnings` with `personId: "I1"`
