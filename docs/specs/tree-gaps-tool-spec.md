# Tree Gaps Tool — Implementation Spec

## Overview

An MCP tool that surveys a person's FamilySearch tree for **holes** — places
where the tree is thin and FamilySearch probably holds records that would fill
it. It holds no project, so it writes nothing. A caller
can check what FamilySearch holds for the strongest holes and suggest
3–5 people and research questions for the user to pick from.

Requires authentication (OAuth tokens from the `login` tool). Reads
`GET /platform/tree/persons/{personId}` (to refuse a saved person),
`GET /platform/tree/ancestry` and `GET /platform/tree/descendancy`, plus the
cached collections catalog `collections_search` already uses, and sends the
session service's `POST` that selects Family Tree
(`https://www.familysearch.org/service/tree/tree-data/user/CURRENT/tree/session`).

It returns **the holes it computed, not the tree.**

```
tree_gaps({ personId?, ancestorGenerations?, descendantGenerations?, maxHoles? })
  → { root, gaps[], scanned, notes[] }
```

## Probe evidence (`dev/probe-descendancy.ts`)

Measured 2026-10-09 against two live roots. The numbers below are in the probe
header; re-run it before changing a limit.

| Question | Finding |
|---|---|
| Descendancy depth | `generations` ≤ **4**; 5 returns 400. Nothing in the repo called this endpoint before. |
| Ancestry depth | ≤ **8**; 9 returns 400. |
| Vitals on each person | Every person carries `living` and a `display` block. Birth date/place appear in `display` only with `personDetails=true`; so do death date/place and marriage date. |
| Structure | Descendancy relationships are `Couple` only, and may name a person absent from `persons[]`. Parentage is in `display.descendancyNumber`: `1.2.3` is the third child of `1.2`; `1.2-S1` is a spouse of `1.2`. Ancestry gives `ascendancyNumber` (Ahnentafel). |
| Spouses at the last level | A person on the last level of a descendancy read still comes back with spouses: `generations=1` on LZJW-C31 returns `1.1` and `1.1-S1` (measured 2026-10-09). `no_spouse` therefore needs no children-read guard. |
| Latency | Descendancy 0.26–0.36 s per call. Ancestry at 8 generations: 144 persons in 1.6 s. |
| Coverage data | All 3,622 catalog entries carry `searchMetadata.typeFacet`, `startYear`/`endYear`, `placeIds`, `recordCount`. No new endpoint is needed. |

Live runs of the one-level design (2026-10-09, three runs): LZJW-C31 (large tree) 5.5–8 s, 12 descendancy reads, 0 failed, 318 persons; a small personal tree 6.4 s, 16 reads, 0 failed. (Earlier four-level design, superseded: LZJW-C31 21–25 s with 9 descendancy
reads and ~1,100–1,700 persons; a small personal tree 6 s with 16 reads.)

## Decided (lead, 2026-10-09)

- Walk **8 generations up and 4 down**, both **configurable**, with an **early
  exit** once enough targets are found (`maxHoles`).
- Coverage comes from the **collections catalog**, filtered by place, period and
  record type.

## What it reads

0. **The person, by id**, before anything else is sent, the catalog read included,
   and only when `personId` is given (`refuseUserTreePerson`,
   `src/utils/user-tree-write.ts`). When the read names a tree
   (`persons[0].personInfo[0].treeId`), the id is a person saved in the
   researcher's own `AI Research` tree: the ancestry and descendancy reads return
   their lifespans and no facts, so every birth and death would be reported
   missing (measured 2026-12-10, `dev/probe-user-tree.ts`, its `tools` and
   `ancestry` bullets). Nothing more is sent, and the tool throws a
   `RoutineAnswer` naming `user_tree_read` and the person's `family_tree_id`. A
   read that names no tree is a Family Tree person; a read with no person (204,
   404, 410) or a 403 refuses nothing, and the ancestry read reports it as before.
   With `personId` omitted the root is the account's own Family Tree person, and
   there is no person read.

   The ancestry read and every descendancy wave then run with **Family Tree
   selected**, under one `withSessionTree(principal, "PRIVATE", …)` for the whole
   scan (`src/utils/session-tree.ts`): one select, no closing one. Those reads
   return facts only for the selected tree's people, and a `user_tree_*` read
   selects the `AI Research` tree for its bulk read. The catalog and pending-hint
   reads stay outside the lock: a Family Tree person's record matches answer the
   same under either selection.

1. **Ancestry**, one call: `generations=ancestorGenerations`, `personDetails=true`.
2. **Descendancy** with `personDetails=true`:
   - the **root** with `descendantGenerations` levels (the root's own
     descendants), then
   - **every direct-line couple once, one level down** (`generations=1`), nearest
     the root first. The household is the couple's children (the direct line's
     siblings) and their spouses. The anchor is the father (even Ahnentafel number),
     or the mother when there is no father, so a couple is read once. A brick-wall
     couple is read the same way as any other.

   **No four-level read is made from an ancestor.** Measured 2026-10-09: on a large
   tree FamilySearch answers `503` to concurrent four-level reads (6-10 of 13 failed
   at 6 at a time, 4-6 at 2, none at 1 but 9 reads took 42 s), and longer retry
   backoff did not help. One-level reads are light. The cost is that the children of
   the direct line's siblings (cousins) are not read, so `child_gap`, `no_children`
   and `early_last_child` are not reported for cousins' families; `no_spouse`,
   `no_birth_info`, `no_death_date` and `missing_surname` still cover the siblings
   themselves. If a later use wants cousins, add them as a separate light read.

The tool does not use `person_read` (too heavy to walk a tree) and does not use
`person_ancestors`' `descendants=true` (it drops people with no ascendancy number).

### Reads, time and early exit

The 60 s per-call cap Cowork's bridge imposed is kept as the budget. The tool stays inside it by design, not by
raising the timeout:

- At most **60** descendancy reads, run with `mapWithConcurrency` (6 at a time).
- A **40 s** time budget; reads not started by then are skipped and the result
  says so (`stopReason: "timeBudget"`).
- A **50 s** hard deadline for everything. Each FamilySearch read gets half the
  time left as its timeout and half as its retry budget, so a read started at 39.9 s
  cannot run past it, and a read with under 2 s left is not started. The catalog
  wait is the lesser of 15 s and the time left. The person read, sent first, has
  half the time left as its deadline and `treeGet`'s default retry budget; the
  select gets half the time left as its timeout and its retry budget.
- The scan holds a shared turn on the per-user session-tree lock for its whole
  length. Other Family Tree readers for the same user (`person_ancestors`, a
  second `tree_gaps`, `source_attachments` with no tree) take shared turns too and
  run beside it. A call that selects the `AI Research` tree or writes to it (a
  `user_tree_*` bulk read, a save, a note) takes an exclusive turn: it waits for
  the scan, and the scan waits for it. Turns start in the order asked for, so a
  reader asked for after a waiting exclusive turn waits for that turn too. The
  clock starts before the lock, so a wait counts against the 50 s. The wait itself
  ends at 48 s, when under 2 s would be left for a read: the call then fails with
  "The time limit was reached while another call on this FamilySearch sign-in held
  the session's current tree. Try again.", and no read of the tree follows. A
  shorter wait may still end the scan on `timeBudget`.
- The catalog is fetched in parallel from the start and waited on for at most
  15 s; if it is late the holes are returned with `coverage: null` and a note.
  `pendingHints` does not need it.
- **Early exit.** Waves run nearest the root first. The **near tier** — the root's
  descendants and every couple within 4 generations — always runs: its holes
  outrank anything farther out, and a pedigree edge alone can hold `maxHoles`
  holes. The **far couples** (depth > 4) are skipped once `maxHoles` holes
  (not counting `no_death_date`, which is filler) are in hand
  (`stopReason: "maxHoles"`).

## Input

| Field | Type | Default | Notes |
|---|---|---|---|
| `personId` | string | the logged-in user | As `person_ancestors`. |
| `ancestorGenerations` | integer 1–8 | 8 | |
| `descendantGenerations` | integer 0–4 | 4 | 0 skips the root's descendants. |
| `maxHoles` | integer 1–50 | 20 | Also the early-exit threshold. |

Out-of-range values throw; they are not clamped.

## Hole types

The thresholds are named constants in `src/utils/tree-gap-detect.ts`; **a
genealogist sets them**. Reviewed and accepted by a senior genealogist on 2026-10-09; all 40 holes on a live tree were kept, and no values changed.

| Type | Fires when | Search range | Place |
|---|---|---|---|
| `missing_parents` | A deceased ancestor **short of the cap** has no father and/or no mother in the pedigree. At the cap the endpoint never returns parents, so absence there is unknowable and is not reported. | birth year −1 … +3 | birthplace |
| `no_children` | A deceased couple (exactly one spouse) whose children were read, with none. Needs the mother's birth year, or a marriage year. The window must be ≥ `MIN_WINDOW_YEARS` (4). | the mother's fertile window: `max(mb+15, marriage)` … `min(mb+45, her death, his death+1)` | marriage place, else mother's birthplace |
| `child_gap` | Consecutive known births more than `CHILD_GAP_YEARS` (4) apart while the mother was 15–40 at the earlier one. Not reported when the family has exactly one spouse, the couple's marriage year is known, and exactly one child was born more than `CHILD_BEFORE_MARRIAGE_YEARS` (1) before it: a lone earlier child almost always belongs to other parents. Two or more such children are the couple's own (a late-registered marriage), and their gaps stay. | earlier+1 … later−1 | marriage place, else mother's birthplace |
| `early_last_child` | The last known child was born when the mother was under `EARLY_LAST_CHILD_AGE` (34), she lived to ≥ 40, and the window to age 45 / her death / his death is ≥ 4 years. | last+1 … end of window | as above |
| `missing_surname` | A **deceased wife** (a mother in the pedigree, or a woman who is a spouse in a family read) whose name parts carry no surname, or only a placeholder (`Unknown`, `[unknown]`, empty). Judged from `names[].nameForms[].parts`; a response with no `names` block is treated as having one. | her marriage year −1 … +1; else her first child's birth −1 … +1; else her birth+15 … +35 | marriage place, else husband's marriage place, else her birthplace |
| `no_birth_info` | A deceased person with **no birth date, or no birth place, or neither**. The detail says which. | birth −1 … +3 when a year is known; else death − 90 … death; else none | birthplace, else death place, else marriage place |
| `no_spouse` | A deceased person who died at ≥ `NO_SPOUSE_MIN_DEATH_AGE` (25) and has no spouse in the tree. | birth+18 … death | birthplace |
| `no_death_date` | `living` is false and no death date. | birth … `min(birth+90, this year)` | birthplace |

The mother of a family is the person if female, else the single spouse if
female; with a man and several spouses the mother is unknown and the
interval-based types are skipped (the endpoint does not say which spouse a child
belongs to). Children are judged only when some read actually listed them: a
person at the bottom level of a descendancy read is a leaf, and its empty child
list means *not read*.

**Living people.** A hole is never reported on a living person, and never on a
couple when either spouse is living. A missing `living` flag is treated as
living. The tool still reads through living people to reach the ancestors behind
them. A living root whose descendants are all living yields no holes.

## Output

```ts
{
  root: { name },              // no id: a suggestion names a hole's personId, never the root's
  gaps: [{
    type,                       // one of the eight above
    personId, name,
    spouseId?, spouseName?,     // couple-level holes
    lifespan,                   // FamilySearch's string, e.g. "1809-1865", or null
    generation,                 // signed from the root: + above, 0 same, − below
    detail,                     // plain words
    question,                   // one research question for the hole; see Question
    yearRange: {start,end}|null,
    place: string|null,
    coverage: {collections, records, recordTypes[], censusYears[], placeLevel}|null,
    pendingHints: {fitting, total}|null
  }],
  scanned: { ancestorGenerations, descendantGenerations, persons,
             descendancyReads, stoppedEarly, stopReason },
  notes: string[]
}
```

`generation` is `anchor depth − steps down`: a direct ancestor at depth 3 is `3`,
the root's sibling is `0`, the root's child is `−1`.

**Selection.** A couple-level hole (`no_children`, `child_gap`, `early_last_child`) found from both spouses, or from a mother's own read, is reported once, keyed on the mother. Holes are sorted nearest the root first, then picked
**round-robin across types** so one common type (`no_spouse`) cannot fill the
answer; `maxHoles` of them are returned, nearest first. After the pending hints are counted, a hole whose
`pendingHints.fitting` is above 0 moves ahead of the rest, and the order within each group is
unchanged (a stable sort). A hole with `pendingHints: null` stays in the second group.

## Question

Each returned hole carries `question`: one research question that asks a single
fact, names the person, and is scoped by the hole's own `place` and `yearRange`,
so the caller hands it on as the research objective and writes none itself. It
is built by `gapQuestion` (`src/utils/tree-gap-question.ts`) from the hole's
fields alone:

| Hole | Question |
|---|---|
| `missing_parents` | Who were the parents of X — or the father, or the mother, when `detail` says only one is missing — born in P between Y1 and Y2? |
| `missing_surname` | What was the maiden surname of X, wife of S, of P between Y1 and Y2? (no "wife of" with no spouse; "of P", since P may be a birth or death place, not the marriage's) |
| `no_spouse` | Whom did X marry in P between Y1 and Y2? |
| `no_children`, `child_gap`, `early_last_child` | Who were the children born to X and S in P between Y1 and Y2? |
| `no_birth_info` | When was X, of P, born between Y1 and Y2? ("of P": P may be a death or marriage place) — or, when only the place is missing, Where was X born between Y1 and Y2? |
| `no_death_date` | When did X, born in P, die between Y1 and Y2? |

X carries the hole's `lifespan` in brackets only when it gives both years
(`1861-1934`; never `1850-`, `-1901` or `Deceased`). A part whose field is null
is left out, with the word that introduced it, so a hole with no place and no
years asks "Who were the parents of X?". Which parent, and which part of the
birth, are read from `detail`, whose strings `tree-gap-detect.ts` exports for
that reason.

## Coverage

For a hole with a place and a year range, `coverage` counts catalog collections
that (a) match the place's collection scope — the same title match
`collections_search` uses (US state, with the nationwide `United States`
titles such as the federal censuses; `Country, State` for Canada/Mexico, the
leading terms of a United Kingdom country and the other places its spec lists,
country elsewhere), (b) overlap the year range, and (c) carry a record-type
facet that could hold the record:

| Hole | Facets |
|---|---|
| `missing_parents`, `missing_surname`, `no_spouse` | `VITAL`, `CHURCH_RECORD` |
| `no_children`, `child_gap`, `early_last_child`, `no_birth_info` | `VITAL`, `CHURCH_RECORD`, `CENSUS` |
| `no_death_date` | `VITAL`, `CHURCH_RECORD`, `CENSUS`, `NEWSPAPER` |

Two more fields say how likely a search is to land:

- `censusYears` — census years inside the hole's window, read from the catalog's
  census collections for the place (`typeFacet` `CENSUS`, single-year
  collections only, so a multi-year census index counts as a collection but
  names no year). A census names the whole household, so this is computed for
  every hole type, not only those listing `CENSUS` above.
- `placeLevel` — how specific the hole's place is, by its comma-separated parts:
  1 `country`, 2 `region`, 3 `county`, 4+ `locality`. A search at a country is far
  less likely to land than one at a parish. It is a label; the tool does not
  weight or reorder holes by it.

`coverage` is `null` when the hole has no place or no year range, or when the
catalog was unavailable. **It is a floor, not a verdict:** the catalog counts
collections that exist for the jurisdiction, not records indexed for this
person. The caller confirms with per-person checks (hints, `record_search`).

## Pending hints

Right after the holes are selected, `pendingHints` counts, per hole,
FamilySearch's **pending** record matches (`person_record_matches`,
`status: ["pending"]`, `minConfidence: 4`, the floor FamilySearch posts hints at) for the hole's person and, on a couple-level hole, the
spouse, each match counted once. `total` is all of them; `fitting` is those about
the event the hole is missing.

The event is read from the match's `title`, the collection name. A record type
cannot say it: `VITAL` covers births, marriages and deaths alike, so a birth hint
would fit a missing death date. A match's own `collection` field is the same
generic URL on every match (measured 2026-10-14), so it says nothing.

| Hole | Title must name |
|---|---|
| `missing_parents`, `no_birth_info` | a birth, christening or baptism (`birth`, `christening`, `baptis…`) |
| `no_spouse`, `missing_surname` | a marriage (`marriage`, `wedding`, `banns`) |
| `no_death_date` | a death or burial (`death`, `burial`, `grave`, `cemeter…`, `obituar…`, `funeral`, `mortuar…`) |
| `no_children`, `child_gap`, `early_last_child` | a census (`census`) |

A hole about a couple's children takes only a census, which names the household,
and only one taken in the hole's `yearRange`: the years in the title (`1930`, or the
span of `1900-1950`) must overlap it, so a spouse's own childhood census does not
count. A census title with no year, or a hole with no `yearRange`, is not excluded.
A spouse's own baptism or death record says nothing about a child. A title that
names no event ("Vital Records", "Church Registers") counts toward `total` only,
so `fitting` is a floor.

`pendingHints` is `null` when any person on the hole could not be read: a read can
fail, and a read is not started once the 40 s time budget has passed or under 2 s remain. A
person the match service holds no data for but who exists in the tree counts as
read with no hints (`fitting: 0`), not as unread. A
partial count is never returned. Each person is read once however many holes
name them, six at a time. Every read gets what is left of the 50 s deadline as
its own timeout and retry budget, so none outlives the response. The reads start
as soon as the holes are selected and do not wait for the catalog. Unread people
are counted in `notes`. Each read asks for the API maximum of 50 matches, so
`total` stops at 50 per person.

The caller ranks on `fitting`; it does not call `person_record_matches` itself.

**Not done:** the lead's example URL filters by `placeId`. The catalog carries
`searchMetadata.placeIds`, but matching them needs the place's ancestry chain
(county → state → country), so v1 reuses the title-scope match. A placeId
filter is a refinement, not a requirement.

## Errors

LLM-actionable, as `person_ancestors`: 401 → call `login` (the hosted reconnect instruction in hosted mode); 403/404/410 → the
person is restricted / not found / deleted (404, 410 and a root missing from the ancestry read
are a `RoutineAnswer`; 403 stays a plain error, since FamilySearch's firewall also answers 403); 429 → wait and retry; 400 → the
upstream message. A root that cannot be read fails the call. A failed
descendancy read of an ancestor's household is skipped and counted in `notes` (that household adds no
holes); a failed read of the root's own descendancy fails the call. A saved
person's id is refused with a `RoutineAnswer` before anything is sent: `"tree_gaps:
${personId} is a person in the researcher's own tree, and tree_gaps reads
FamilySearch's Family Tree. Read the person with user_tree_read, and pass their
family_tree_id here when they have one."` A person read that fails any other
way than 403 (a 5xx after its retries, a 429, a time-out) fails the call, with
nothing more sent: going on could return the factless answer the refusal
prevents. A wait for the session-tree lock past 48 s fails the call, as above.

## Not in scope

- Reading a project or writing the tree.
- Ranking by record availability across the person (the caller's
  job).
- Holes on living people.
- Merged-person redirects (a 301 on ancestry is surfaced as an error).

## Files

`src/tools/tree-gaps.ts` (fetch, budget, coverage), `src/utils/tree-gap-detect.ts`
(pure detection), `src/types/tree-gaps.ts`, `src/tools/collections-search.ts`
(`collectionCoverage`), `src/tools/match-by-id.ts` (the per-read window),
`src/utils/user-tree-write.ts` (`refuseUserTreePerson`), `src/utils/session-tree.ts`
(the Family Tree select and the lock), `dev/probe-descendancy.ts`, `dev/try-tree-gaps.ts`,
`tests/utils/tree-gap-detect.test.ts`, `tests/tools/tree-gaps.test.ts`.
