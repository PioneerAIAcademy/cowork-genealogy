# person_read Tool — Implementation Spec

## Overview

An MCP tool that reads person data from the shared FamilySearch Family Tree.
It returns data in **simplified GEDCOMX format** (`persons[]`,
`relationships[]`, `sources[]`) following the conventions in
`docs/specs/simplified-gedcomx-spec.md`.

The tool accepts a FamilySearch person ID (required) and always returns the
person's parents, **siblings**, spouses and children (`persons[]` +
`relationships[]`) and the sources attached to the **subject**
(`sources[]`, linked through `persons[0].sources`), plus the descriptions behind
the sources FamilySearch holds for a relationship (each linked through
`relationships[].sources`; see "5. Relationships"). Siblings are a second
hop costing one read per parent (see "The sibling fan-out" below). For a
non-living subject the read also pages that person's source-style memories, which the answer returns as a title and links.

**`persons[0]` is the subject**, guaranteed rather than inherited from the order FamilySearch sent. A consumer that needs the subject's own entries cannot use the requested `personId`, because after a 301 the response carries the post-redirect id and the requested one names nobody.

**The answer is trimmed for the model.** The full read is large: Edward Tallman's (KPQ5-V9F; 21 people, 320 sources) was ~163k characters, past Claude Code's ~50k cutoff, so the agent received a "too large, saved to file" error and none of the profile. `personReadTool` therefore returns `trimPersonReadForModel(readPerson(id, { relativeSources: false, subjectEdgeSourcesOnly: true }))`:

- Relatives carry no `sources` refs, and their attached descriptions are **not fetched** (no request, and no "relatives' attached sources could not be read" note). A relative keeps `id`, `gender`, `living` (only when `true`), `names`, and the facts whose `type` is Birth, Death, Christening, Burial or Baptism (`VITAL_PRIMARY_TYPES` plus Baptism): the lead a search needs, not a profile. Marriages are on the Couple relationships, which stay whole. `persons[0]` keeps every fact.
- A relationship that does not name the subject carries no `sources` refs, and the descriptions only it cites are **not fetched**. Only `persons[0]`'s refs, the refs of the relationships that name the subject, and memory sources (`artifact_url`) leave an entry in `sources[]`; any other entry is dropped.
- A source whose `url` carries a record-persona ARK (`1:1:`) has no `citation`; `record_read` returns it for any source an agent reads. A source with no such ARK (an upload, an external link, a memory) keeps its own, the only description of it an agent has.
- No fact (person or couple) or name carries `id`; a fact's `place` is dropped when it equals its `standard_place`, and its `date` when it has a `standard_date`.
- No person carries `ark` (the id names it), `living` is omitted when `false`, and `names[0]` carries neither `preferred` nor `type`. The "Dropped N relationship(s) whose endpoints are not in persons[]" note is not returned (the note that the requested person's own parent was dropped stays).
- Memories are a title and links (`url`, `artifact_url`): no `text`, no `image_ref`, and no transcription is attempted. `image_read` (`memoryArtifactUrl`) shows one.
- Kept: person ids, source ids, source `url`s and titles, and the refs of the subject's relationships.
- An answer still over `MODEL_ANSWER_BUDGET` (40,000 characters) after the above loses the facts of the subject's children and siblings, and then the siblings and their relationships. About 6 of 119 hosted calls were over 40k before this bound.

`source_screen` is unaffected: it calls `readPerson` with `relativeSources: true`, so its read still imports the relatives' sources with citations and ids. Tallman's trimmed answer is pinned under 25,000 characters by a test over the captured fixture; a synthetic family that trips the size bound is pinned under 40,000.

**Both reads are always on (lead ruling, 2026-09-27).** The
`relatives` and `sourceDescriptions` inputs are still accepted, so a prompt that
passes them does not start erroring, and their values are ignored. The opt-in
flags made "not requested" and "we looked and found nothing" the same empty
array: a caller that omitted `relatives` read a person with parents as having
none, and proposed adding them again. The living-person 204 stub is the one
remaining case where an empty section means "could not see" (see Error
Handling); it is left as it is.

Requires authentication (OAuth tokens obtained via the `login` tool).

**v1 accepts person IDs only — not names.** Name-based person search
requires a separate tool with disambiguation (birth date, spouse, location,
etc.) and is out of scope for v1.

---

## Input

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `personId` | string | **Yes** | FamilySearch person ID (e.g., `"KNDX-MKG"`). |
| `relatives` | boolean | No | Accepted and ignored: relatives are always read. |
| `sourceDescriptions` | boolean | No | Accepted and ignored: attached sources, and a non-living subject's memories, are always read. |

Examples:

```json
{ "personId": "KNDX-MKG" }
```

---

## Output

The tool returns simplified GEDCOMX. The top-level shape is always:

```json
{
  "persons": [],
  "relationships": [],
  "sources": []
}
```

plus four conditional keys: `familyRecords[]`, `familySearches[]` and `removedFromTree[]` (below) and `notes[]`:

```json
{ "notes": ["Dropped 1 relationship(s) whose endpoints are not in persons[] (1 ParentChild). ..."] }
```

`notes[]` is present **only** when something was silently dropped or the person
asked for was merged into another, and is absent entirely otherwise — so a read that
triggers no drop, follows no merge, offers no family search and finds nothing removed
has the three-key shape above. A merged person answers 301, and the read follows it to the surviving person,
who is `persons[0]`. The answer then names no one by the id the caller passed, so
`person_read` adds one line saying so:

```json
{ "notes": ["K2QT-J56 was merged into GDZW-NZZ in Family Tree. This answer is GDZW-NZZ, the surviving person (persons[0])."] }
```

The drop notes exist because endpoint closure (below) drops edges
quietly: a dropped edge to a distant
relative costs a hint, but a dropped edge to the **subject's own parent** costs
the answer to what the caller asked, and that case gets its own line. Counts and
relationship types only — ids would name persons that by definition are not in
`persons[]` and cannot be looked up.

**No project state.** The tool takes no project argument, stages nothing and adds
no note about starting a project. `readPerson`, the read it shares with
`person_warnings`, takes none either, so no read saves a
memory scan. A tree person id (`I1`) is not read through a project's tree: an id
FamilySearch does not hold answers `Person <id> not found in the FamilySearch
Family Tree.` The behaviour it had before lives at the `old-server` tag.

- `persons[]` is always present (at minimum, the requested person)
- `relationships[]` and `sources[]` are always present; an empty array means
  FamilySearch holds none, except on the living-person 204 stub, where both are
  empty because nothing could be read

### `familySearches[]`

A second conditional key, on `person_read`'s answer only (never on `readPerson`'s
full read):

```json
{ "familySearches": [
  { "tool": "fulltext_search", "keywords": "+Eng*s?n +Holtan",
    "why": "the family surname with Marith's married surname: ..." },
  { "tool": "fulltext_search", "keywords": "+\"Agnes Walker\" +Liverpool +Scotland",
    "why": "a parent's plain name with the family's last town and ...",
    "yearFrom": 1902, "yearTo": 1961, "count": 20 }
] }
```

It answers the case where the tree has lost a person after the start of life and the
person turns up only in a sibling's record: an estate, an obituary or an heir list
that names them under a later surname and place. Full-text search has no fuzzy
matching, and a family that settled abroad respelled its name, so a query in the
tree's spelling can find nothing where the right one finds the record. Measured on the
comparison test gunhild-engelsen-in-1905: `+Engleson +Holtan` (the tree's spelling)
returns 0 results, `+Engelson +Holtan` returns 3 and `+Eng*s?n +Holtan` 53, the
estate in the first five of both.

- **When.** Only when the tree stops early: the subject is not living and has no
  Couple relationship, no child and no Death or Burial fact with a date
  (`treeStopsEarly`). Otherwise the key is absent and no extra request is made.
  Measured over 40 e2e fixture subjects: it fired for 2.
- **Sisters' married surnames.** Each sister (a sibling with gender Female, at most
  eight) is read once more, with relatives, and each spouse's surname on a Couple
  naming her is taken. The reads run four at a time on the read's own clock: the
  deadline `person_read` sets at entry (`PERSON_READ_BUDGET_MS`) bounds the subject
  read, the parent fan-out and these reads together, each capped at 10 seconds and
  skipped once the clock is spent. A merged sister (301) is followed once, as a merged
  parent is. A failed read yields no surname and never an error: the answer stands
  without it. The same read gives her first Death fact with a year, else her first
  Burial with one: its year, and its region, the part of its `standard_place` above
  the country (a province, state or county, "United Kingdom" dropped as for the birth
  country below), or the country when the place has one part; and its county, the
  part below the state or province in a place of four parts or more (Perth, Lanark,
  Ontario, Canada: Lanark), and in a United Kingdom place the part below the
  constituent country (`countyOf`). No `standard_place`, no region and no county.
  (`diedWhereAndWhen`)
- **The family term.** The subject's surnames, plus each sibling surname that shares
  the subject's first three letters (any other sibling surname is a different name,
  not a spelling). When every one of them ends in `sen` or `son` (`ssen` and `sson`
  included) and the letters before that ending are at least three and share their
  first three, the term is the wildcard `<those three letters>*s?n` (Engelsen,
  Engleson: `Eng*s?n`); otherwise it is the subject's surname. A wildcard needs three
  letters, so Olsen and Olson send `Olsen`. (`familySurnameTerm`)
- **Quoting.** A surname, given name or place of more than one word is quoted
  (`+"Van Dyke"`, `"New York"`): unquoted, only its first word would be required.
- **The searches**, in order, deduplicated, at most four: `+<term> +<married surname>`
  for each sister's married surname that is not one of the family's own spellings;
  then, when a sibling spells the surname differently from the subject,
  `+<term> +<subject's first given name>`. (`familySearchesFor`) None of these
  carries a place or years.
- **The narrowed sister searches**, after those four, at most two: for each sister
  with a dated death, in the sisters' order, the same `+<term> +<married surname>`
  again with `yearFrom` (that year), `yearTo` (that year plus 10), `count: 20`, and
  `place` (her region, quoted when it has more than one word) when there is one. Its
  `why` says it is the same search narrowed to where and after she died, or only
  "after she died" when there is no place, for when the wide one returns too many.
  Two sisters with the same married surname each get one, unless the place and year
  are the same. One is left out when `person_read`'s own search for that sister, from
  the same year in her county and region or her region alone, found records
  (`familyRecords[]` below), and kept when that search found none or failed.

  Both are kept because each finds a record the other misses. Measured with
  `dev/try-fulltext-search.ts`: on the comparison test mary-crawford-largs-later-life
  (2026-12-22) `+Crawford +Halliday` returns 16,281 results with the sister's Lanark
  County, Ontario will not in the first 20; with `place: Ontario` and 1899–1909 (her
  death in 1899, plus 10) it returns 93 with the will 7th (remeasured 2026-12-28). On gunhild-engelsen-in-1905 the
  wide `+Eng*s?n +Holtan` finds a brother's 1905 estate in Wisconsin, a state where
  the sister did not die, so a search narrowed to her death's place would miss it.
- **The parent searches**, after the narrowed ones, at most two, the mother's first and then
  the father's: one per parent with a given name, `+"<parent's first given name> <subject's surname>" +<town>`,
  plus `+<birth country>`. The town comes from the latest dated Residence among the
  parents and the subject: the first part of its place (`standard_place`, else
  `place`), or, for a standardized place of more than four parts (a district inside a
  city), the fourth part from the end. The birth country is the last part of the
  `standard_place` of the subject's first Birth or Christening that has one, with a
  trailing "United Kingdom" dropped so the constituent country is used, and is added
  only when the town's place is standardized too and its country differs. Each search
  carries `yearFrom` (the latest year among the subject's dated facts, plus one) and
  `yearTo` (that latest year plus 60), both left out when the subject has no dated
  fact, and `count: 20`, since `fulltext_search` returns 5 unless told. The `why` says
  a notice often shortens a man's given name (Wm., Jas.), so the mother's search is run
  even when the father's finds nothing. A father whose
  surname is not the subject's (a stepfather, or a child who took the mother's name)
  gets no search; a patronymic family (the subject's surname ends in -sen, -son,
  -datter, -dotter, -dóttir or -dr and a father's differs and has such an ending in one
  of its words) gets none, since no notice
  names its parents by the subject's surname. None either when no Residence is dated.
  No extra request: the read already holds the parents' Residence facts.
  (`parentSearches`)

  It answers a person who left home and died far away, where a death notice, an
  obituary or an estate file names the parents as plain names (`Wm. Walker and Agnes
  Walker`), not as the tree's full names, and names the town the family lived in.
  Measured on the comparison test james-c-walker-west-derby-fate (2026-12-18,
  `dev/try-fulltext-search.ts`, no place): `+"Agnes Walker" +Liverpool +Scotland`,
  1902–1961, returns 35 results with the 1929 Orange Free State death notice 10th, so
  past the default 5 and inside 20; `+"William Walker"` with the same terms returns 238
  without it, the notice writing "Wm."; the subject's own last place in its place
  (`+"West Derby" +Scotland`, `+Lancashire +Scotland`) returns 1 and 4, neither the
  notice, which is why the town is the parents' latest. Every MCP run of that test that
  searched the tree's full names ("Agnes Arthur Walker") failed. One run given both
  searches, the father's first, ran only the father's and failed; the mother comes
  first for that reason.
- **Never past a fixture.** With a starting-tree fixture set (`treeFixture`), the key
  is never built and no request is made: the fixture hides the answer.

The tool description tells Claude to run each search it lists, passing its `place`,
`yearFrom`, `yearTo` and `count` when given. That sentence is what
makes Claude run them: measured on gunhild-engelsen-in-1905 with no skill loaded, 3 runs
of 3 ran `+Eng*s?n +Holtan` and reached the estate. It does not always: on the
mary-crawford-largs-later-life rerun (build `01d821ec`, 2026-12-23) Claude followed a
lead of its own and ran none of the six it was given. Hence `familyRecords[]`.

### `familyRecords[]`

A third conditional key, on `person_read`'s answer only, built in the same pass and
under the same conditions as `familySearches[]` (the tree stops early, no fixture):

```json
{ "familyRecords": [
  { "id": "ark:/61903/3:1:3Q9M-C39L-BS83-G", "title": "Lanark, Ontario, Canada Will 1899",
    "recordDate": "1899", "familyNames": ["Elizabeth Halliday", "John Crawford"],
    "keywords": "+Crawford +Halliday", "place": "+Ontario", "yearFrom": 1899, "yearTo": 1909 }
] }
```

`person_read` runs the narrowed sister search itself, so the record is in front of
Claude without a search it may skip. (`findSisterRecords`)

- **Which sisters.** Each sister with a given name, a married surname that is not one
  of the family's spellings, and a death with a year and a standardized place, at most
  two searches. Sisters with the same married surname and place share one search.
- **The search.** `fulltext_search` with the sister search's `keywords`, `place` the
  county and region where she died as required terms (`+Lanark +Ontario`), or the
  region alone when the tree gives no county (`+Ontario`), `yearFrom` her death's
  year, `yearTo` that year plus 10, `count: 20`. Each runs on the read's own clock,
  capped at 15 seconds; a failed, refused or late search yields no records and never
  an error.
- **Which records.** Only those whose `names` include a sister the search ran for (her
  first given name with her married surname or a family spelling) and another of the
  family: a person in the read (the subject, a parent or a sibling) by their first
  given name with their own surname or a family spelling, or another sister by her
  given name with her married surname (not the same sister under another husband's
  surname). Any spelling the family's wildcard term takes counts as a family spelling
  (`Eng*s?n`: Engelson, Engelsen; not Engstrom). Case and accents are ignored, and ø,
  æ, œ, ß, ð, þ, ł, đ and ı are read as o, ae, oe, ss, d, th, l, d and i
  (`foldTitleText`). A relative the tree lacks does not count. At most five per
  search, in the order the search returned them. `familyNames` lists the matched
  names, the sister's first. (`familyNamesIn`)
- **Its description** tells Claude to open each with `image_read` before concluding.

Measured live on 2026-12-27 (`dev/try-person-read.ts`): for mary-crawford-largs-later-life
(M96F-V13), whose sister Elizabeth's death the tree places only in "Ontario, Canada",
it returns five records, all Lanark wills or probate for Elizabeth Halliday naming a
brother; her 1899 will (`3Q9M-C39L-BS83-G`, 7th in the narrowed search Claude was
given and did not run) is first. The county alone was also
measured: `+Crawford +Halliday` in `+Lanark +Ontario`, 1899–1909, returns 29 results,
the first a 1907 Lanark land record naming Elizabeth Halliday and John Crawford. For
gunhild-engelsen-in-1905 (M3XJ-1QQ) the sister's death is dated 1889 with no
standardized place, so no search runs and there is no `familyRecords`; remeasured
2026-12-28, `familySearches` holds three: the wide `+Eng*s?n +Holtan` and
`+Eng*s?n +Gunhild`, then `+Eng*s?n +Holtan` narrowed to 1889–1899 with no place.

### `removedFromTree[]`

A fourth conditional key, on `person_read`'s answer only (never on `readPerson`'s full
read, so `user_tree_read` does not carry it): what was taken off the subject in Family
Tree, from the subject's change log. Present only when something is listed.

```json
{ "removedFromTree": [
  { "date": "2025-06-27", "change": "Biological Parent Removed",
    "reason": "No source to prove relationship", "personIds": ["ABCD-123"] },
  { "date": "2025-06-27", "change": "Person Source Reference Removed",
    "source": { "title": "John Smyth, \"United States, Census, 1850\"",
                "url": "https://familysearch.org/ark:/61903/1:1:WXYZ-987" } }
] }
```

- **What is listed.** Each delete in the change log, every page of it (`removalsFrom`,
  `src/utils/tree-changes.ts`), at most 20: the relatives first, then the sources whose
  link is a FamilySearch record (`1:1:`, which `record_read` reads), then the rest, newest
  first within each:
  - a deleted child-and-parents relationship or couple, or a person's place in one taken
    away by role (`BiologicalParent`, `Parent1`, `Child`, `Spouse2` and the like): the
    people it joined to the subject who
    are not in this read's `persons[]`. A fact, note or source deleted from a relationship
    names no relative;
    One whose people are all still there is left out: a duplicate relationship tidied
    away, not a relative lost. So is one removed for a merge (`isMergeReason`), the
    survivor being still linked: a reason that is FamilySearch's English merge text
    ("There is enough evidence to believe it is the same person as"); or that begins
    "duplicate" and denies nothing ("not", "no", "never", "cannot", "wrong", "-n't"). A
    reason that denies a duplicate or the link is kept: "Not a duplicate", "Duplicate. Not
    her mother", "Duplicate - cannot be her mother", "There is not enough evidence to
    believe it is the same person as". FamilySearch writes its merge text in the merger's
    own language, and a reason's words cannot tell that from a correction naming the
    right person ("The correct father of LZ7C-JLQ is LZ32-315"), so a merge is also
    caught by the person (`dropMergedRelatives`): a listed relative whose tree-persons
    `HEAD` answers 301 into someone this read's `persons[]` holds, or another removal
    lists, is dropped, and a removal left with no relative with them. On LZ7C-JLQ three of
    four listed relatives were merged that way into the two parents the fourth names
    ("Téves"), under Hungarian merge text. A relative whose status cannot be read is kept.
    Each relative is listed once, under the newest removal that names them. On the
    subject that showed the need, four of six listed relatives were English-text merges,
    ahead of the removed record that mattered;
  - a deleted source reference, on the subject or on a relationship: the source's title
    and link, read by description id through the same `fetchSourceDescriptions` the edges
    use, up to 100, all before the ranking: a description id does not say which site a
    source is from. Each is listed once, and not at all when the
    read's own `sources[]` still holds it (re-attached since, or attached more than once
    and only a duplicate removed), on the subject or on one of its edges. Both are judged
    by the record the source names (a FamilySearch record's ARK, else its link, else its
    title and citation), not by description id: each attachment of one record has its own
    id, and on KNDX-MKG twelve of seventeen listed sources were still attached under
    another. A description that answers
    under another id is matched through `idsBy`. One whose description cannot be read is
    left out.

  `date` is the day of the change, `change` the log's own title, and `reason` the reason
  its maker gave, when there is one. Additions and edits are not listed.
- **Why.** A parent detached "for want of a source" is often the right parent, and the
  change log is the only place the tree still names them. On william-hudson-mother the
  subject's mother had been detached that way; the browser arm found her through the
  change log and passed, and the MCP arm, which could not read it, did not. The same
  page holds the removed 1850 census entry that indexes him under another surname.
- **Leads, not facts.** The description tells Claude so, and to look for a record that
  proves or disproves the link. It also says a removed source with a record link may be
  the subject's own record under another name, to be read with `record_read`: the first
  run with the key had the removed 1850 census entry indexed under another surname listed
  after six other-site sources, and said the subject was not in 1850.
- **Fail-soft.** Never for a living subject, never past a starting-tree fixture (no
  request is made), and never past the shared deadline. Any failure of the change-log
  read returns the answer without the key and writes one line to stderr.

### `persons[]`

Each person object:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | FamilySearch person ID (e.g., `"KNDX-MKG"`) |
| `ark` | string | no | **Absent from `person_read`'s answer** (the id names the person). In the default read (`readPerson`'s, which `source_screen` uses): canonical persistent ARK for the tree person (e.g., `"ark:/61903/4:1:KNDX-MKG"`). Lifted from the raw `identifiers["http://gedcomx.org/Persistent"][0]` resolver URL and normalized by `toArk`. Present on every person FamilySearch returns a Persistent identifier for — in practice all of them; omitted entirely when it supplies none |
| `gender` | string | yes | `"Male"`, `"Female"`, or `"Unknown"` |
| `living` | boolean | yes | Whether the person is marked as living. `person_read`'s answer omits it when `false`, so absent means not living; the default read always carries it |
| `names` | object[] | yes | Every name FamilySearch holds for the person, preferred-first (see "Names" below). At least one — a person FS returns with no name at all gets a single `{ given: "", surname: "" }` placeholder |
| `facts` | object[] | no | Life facts (birth, death, etc.). Omitted for living persons with no data. A relative's facts in `person_read`'s answer are only Birth, Death, Christening, Burial and Baptism. |
| `sources` | object[] | no | **On `persons[0]` only in `person_read`'s answer** (relatives carry none; the default read keeps every person's). The sources FamilySearch attached to this person, as `{ ref, page?, quality? }` refs whose `ref` is an id in this response's `sources[]`. FamilySearch attributes sources at the person level, on relationships (below), and essentially nowhere else (lead probe, 2026-09-20: 25 of 25 persons, 0 of 157 facts, 0 of 31 names). Its `tags` and attribution metadata are not carried. **Only refs that resolve in `sources[]` are kept**, and the key is omitted when none do: the subject's refs are `#<id>` fragments that all resolve, while a relative's refs are mostly full URLs to descriptions FamilySearch does not send in this body (probe, 2026-09-30: 0 of 102 and 2 of 79 resolved), and a `SD_*` target is filtered out of `sources[]`. A dangling ref names no source in the document. **Relatives' own sources are carried by `readPerson`'s default read, not by `person_read`'s answer**: the ref is rewritten to `descriptionId`, the bare id FamilySearch sends beside the URL (present on 102/102 and 77/77 URL refs, and equal to the URL's last segment in every one; `dev/probe-relative-sources.json`), and a second per-person read supplies the description so the ref resolves. |

**Names:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | no | Name id, passed through when FamilySearch supplies one (`simplifyName`). Absent otherwise. Dropped from `person_read`'s answer |
| `preferred` | boolean | no | `true` on the name FamilySearch marks preferred, and **only** that name; dropped from `names[0]` in `person_read`'s answer, where the first name is the preferred one by position. Present-or-absent, never `false` — the schema pins it to `const: true`, so an unpreferred name omits the key rather than carrying `preferred: false` |
| `given` | string | yes | Given name(s) (e.g., `"George"`) |
| `surname` | string | yes | Surname (e.g., `"Washington"`) |
| `type` | string | no | Name type (dropped from `names[0]` in `person_read`'s answer), URI-stripped (e.g., `"BirthName"`, `"MarriedName"`, `"AlsoKnownAs"`, `"Nickname"`). An **open** enum (`gedcomx_name_type_recommended`) — treat unrecognized values as data, not as errors. Absent when FS supplies no type |
| `prefix` | string | no | Name prefix (e.g., `"Dr."`, `"Reverend"`) |
| `suffix` | string | no | Name suffix (e.g., `"Jr."`, `"III"`, `"Esq."`) |

**Facts:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | no | Fact id, passed through when FamilySearch supplies one (`simplifyFact`). Absent otherwise — the caller mints one before persisting. Dropped from `person_read`'s answer |
| `type` | string | yes | Fact type — last segment of the GEDCOMX URI (e.g., `"Birth"`, `"Death"`, `"MilitaryService"`) |
| `date` | string | no | Date string as entered (from `date.original`). Dropped from `person_read`'s answer when `standard_date` is present |
| `standard_date` | string | no | Canonical GEDCOM-form sidecar for `date`, from `stdDate` (e.g., `"Abt 1845"`, `"12 Mar 1908"`). Omitted only when `stdDate` cannot parse the input |
| `place` | string | no | Place string as entered (from `place.original`). Dropped from `person_read`'s answer when identical to `standard_place` |
| `standard_place` | string | no | Standardized place-name sidecar for `place`: from the raw GedcomX `place.normalized` when present, otherwise filled by the document-level resolver pass (`toSimplifiedStandardized`). Best-effort — omitted when the resolver cannot match the free-text place |
| `value` | string | no | Fact value when present (e.g., job title for Occupation) |

### `relationships[]`

Always present. Two types:

**ParentChild:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | string | yes | `"ParentChild"` |
| `parent` | string | yes | Person ID of the parent |
| `child` | string | yes | Person ID of the child |
| `subtype` | string | no | `"Adoptive"`, `"Step"`, `"Foster"`, `"Guardian"`. Omitted when the API gives none, and for a `BiologicalParent` marker, which reads as no subtype (lead, 2026-12-11). |
| `sources` | object[] | no | The sources FamilySearch attached to the child-and-parents relationship this edge came from, as `{ ref, page?, quality? }` refs whose `ref` is an id in this response's `sources[]`. **Both** edges one relationship produces carry its refs. Only refs that resolve are kept, and the key is omitted when none do. See "5. Relationships". |

**Couple:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | string | yes | `"Couple"` |
| `person1` | string | yes | Person ID of first partner |
| `person2` | string | yes | Person ID of second partner |
| `facts` | object[] | no | Relationship facts (e.g., marriage). Same schema as person facts. |
| `sources` | object[] | no | The sources FamilySearch attached to the relationship, as `{ ref, page?, quality? }` refs whose `ref` is an id in this response's `sources[]`. Only refs that resolve are kept, and the key is omitted when none do. See "5. Relationships". |

### `sources[]`

Always present. Each source object:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Source description ID |
| `title` | string | yes | Source title |
| `citation` | string | no | Formatted citation string. In `person_read`'s answer only on a source with no `1:1:` ARK in its `url` (`record_read` returns the rest); present everywhere in the default read |
| `url` | string | no | URL to the source (ark URL or external URL) |
| `notes` | string[] | no | User-attached notes. Each entry is the text of one note. Omit when empty. |
| `text` | string | no | Never set by a read: no read transcribes a memory. The field stays on the type for documents written at the `old-server` tag. |
| `image_ref` | string | no | Never set: no read saves a memory scan. The field stays on the type; the save is at the `old-server` tag. |
| `artifact_url` | string | no | The memory artifact's bytes URL, present on every memory source. This is the value `image_read` accepts as `memoryArtifactUrl`. Response-only — absent from `TREE_SOURCE_FIELDS`, so a caller copying a memory source into a tree document must drop it. |

#### Memories are merged into `sources[]`

For a **non-living subject**, every read also returns that
person's **source-style memories** as ordinary entries in `sources[]` — nothing
else changes. Memories add **no new key and no memory-vs-source discriminator**, so no
downstream reader has to branch on where a source came from (lead,
2026-08-21). That decision was worded as "the top level stays `{persons,
relationships, sources}`", and the 2026-09-21 endpoint-closure ruling adds a
conditional `notes[]` (above). They agree on what decision 2 protects -- nothing
to switch on, no discriminator -- but the card carries both wordings, and rule 4
was edited when superseded while this was not. The later ruling governs, and the
card still carries the earlier wording unedited. Memory ids and
tree source-description ids are disjoint id spaces (`3475` vs
`SD_PERSON_KWCJ-RN4`, measured 0 overlap), so the two never collide.

**The filter is a proxy on media kind, not an exact test.** FamilySearch
classifies a memory as photo / document / story / audio, **the uploader chooses
it**, and it is not derived from content — no field in the payload answers "is
this a source". So the tool returns *most* source-style memories and *only
rarely* a non-source one, and **it will miss a record scan filed under Photos**.
The one payload-verifiable non-source marker is the person's designated
portrait, which is excluded. Audio and video are dropped.

**Scope: the subject only, on every read of a non-living subject.** Memories
are coupled to sources (lead, 2026-09-27: "coupled everywhere"), and sources are
always read, so the memories leg runs whenever the subject is not living. It is
never run for relatives.

**`person_read` returns no memory text (lead, 2026-11-09).** A memory comes back as a title and links, `url` and `artifact_url`, for every caller: no read transcribes a memory, so the answer carries no `text`, no `image_ref` and no "not transcribed" note. An agent that needs one memory calls `image_read` with its `artifact_url`.

A memory is read with `image_read`'s `memoryArtifactUrl` input, given the
source's `artifact_url`. Like `text` and `notes`, `artifact_url` is response-only: it is absent from `TREE_SOURCE_FIELDS`,
so a caller copying a memory source into a tree document must drop it, and
the tree schema (`tree-gedcomx.schema.json`, whose source object is closed) rejects
it rather than silently keeping it.

A **merged** person (301) is resolved before any of this runs: memories are
fetched for the id the redirect landed on, not the id the caller passed.

### Example output

```json
{
  "persons": [
    {
      "id": "KNDX-MKG",
      "gender": "Male",
      "living": false,
      "names": [{ "prefix": "General", "given": "George", "surname": "Washington" }],
      "facts": [
        { "type": "Birth", "date": "22 February 1732", "standard_date": "22 Feb 1732", "place": "Westmoreland, Virginia, British Colonial America", "standard_place": "Westmoreland, Virginia, United States" },
        { "type": "Death", "date": "14 December 1799", "standard_date": "14 Dec 1799", "place": "Mount Vernon, Fairfax County, Virginia, United States", "standard_place": "Mount Vernon, Fairfax, Virginia, United States" },
        { "type": "Burial", "date": "18 December 1799", "standard_date": "18 Dec 1799", "place": "Mount Vernon Estate, Mount Vernon, Fairfax, Virginia, United States", "standard_place": "Mount Vernon, Fairfax, Virginia, United States" },
        { "type": "Occupation", "date": "1749", "standard_date": "1749", "value": "Surveyor" },
        { "type": "MilitaryService", "date": "between 1752 and 1758", "standard_date": "Bet 1752 and 1758", "place": "Virginia, British Colonial America", "standard_place": "Virginia, United States" }
      ]
    },
    {
      "id": "KNZC-6QV",
      "gender": "Female",
      "living": false,
      "names": [{ "given": "Martha", "surname": "Dandridge" }],
      "facts": [
        { "type": "Birth", "date": "2 June 1731", "standard_date": "2 Jun 1731" },
        { "type": "Death", "date": "22 May 1802", "standard_date": "22 May 1802" }
      ]
    },
    {
      "id": "KNDX-MFX",
      "gender": "Male",
      "living": false,
      "names": [{ "given": "Augustine", "surname": "Washington", "suffix": "Sr." }],
      "facts": [
        { "type": "Birth", "date": "1694", "standard_date": "1694", "place": "Westmoreland, Virginia, British Colonial America", "standard_place": "Westmoreland, Virginia, United States" },
        { "type": "Death", "date": "12 April 1743", "standard_date": "12 Apr 1743", "place": "King George, Virginia, British Colonial America", "standard_place": "King George, Virginia, United States" }
      ]
    }
  ],
  "relationships": [
    { "type": "ParentChild", "parent": "KNDX-MFX", "child": "KNDX-MKG", "subtype": "Step" },
    {
      "type": "Couple",
      "person1": "KNDX-MKG",
      "person2": "KNZC-6QV",
      "facts": [
        { "type": "Marriage", "date": "6 January 1759", "standard_date": "6 Jan 1759", "place": "New Kent, Virginia, British Colonial America", "standard_place": "New Kent, Virginia, United States" }
      ]
    }
  ],
  "sources": [
    {
      "id": "7X6N-4WR",
      "title": "George Washington, \"United States, Rosters of Revolutionary War Soldiers and Sailors, 1775-1966\"",
      "citation": "\"United States, Rosters of Revolutionary War Soldiers and Sailors, 1775-1966\", FamilySearch ...",
      "url": "https://familysearch.org/ark:/61903/1:1:QRHS-D1T2"
    },
    {
      "id": "Q1KF-5FS",
      "title": "George Washington's Presidential Library",
      "url": "https://www.mountvernon.org/library/",
      "notes": ["See also the Mount Vernon digital collections for primary source images."]
    }
  ]
}
```

---

## Tool Schema

```typescript
{
  name: "person_read",
  // Served with LOAD_SAVE_TOOLS in front while user_tree_copy, user_tree_note and
  // user_tree_save are all listed (user-tree-tools-spec.md, "Keeping research notes").
  description: "Read person data from the FamilySearch Family Tree. " +
    "Returns simplified GEDCOMX (persons, relationships, sources): the person, " +
    "their parents, siblings, spouses and children, and the sources attached " +
    "to the subject (`persons[0]`) and to the relationships that name the " +
    "subject, each linked from those `sources` refs. Relatives carry only " +
    "names and birth, christening, baptism, death and burial facts, and no " +
    "sources; marriages are on the Couple relationships. A source with a " +
    "record link carries a title and link but no citation — `record_read` " +
    "returns the citation. For a non-living subject it also returns " +
    "source-style memories (scanned wills, certificates, obituaries) as a " +
    "title and links (`url`, `artifact_url`) with no text: `image_read` " +
    "(memoryArtifactUrl) shows one. " +
    "When the tree has no spouse, child or dated death for the subject, " +
    "`familySearches` may list ready `fulltext_search` queries that pair the " +
    "family surname, in every spelling its siblings used, with a sister's " +
    "married surname or the subject's given name, or a parent's plain name with the " +
    "family's last town: run each, passing its place, yearFrom, yearTo and count when given. " +
    "`familyRecords` lists records person_read already found, in the county, or the state " +
    "or province, where a sister died and the years after, that name her and another of the " +
    "family: open each with image_read before you conclude, since an estate or will there " +
    "may name the subject. " +
    "`removedFromTree` lists what was taken off the subject in Family Tree, from its " +
    "change log: relatives detached (`personIds`) and sources removed, each with its " +
    "date and the reason given. A relative removed for want of a source may still be " +
    "right: read them and look for a record that proves or disproves the link. A " +
    "removed source with a record link may be the subject's own record under another " +
    "name: read it with `record_read`. " +
    "To keep what you find about a Family Tree person, copy them into the " +
    "researcher's own tree with user_tree_copy. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      personId: {
        type: "string",
        description:
          'FamilySearch person ID (e.g., "KNDX-MKG"). Required.'
      },
      relatives: {
        type: "boolean",
        description: "Ignored: relatives are always returned."
      },
      sourceDescriptions: {
        type: "boolean",
        description: "Ignored: the subject's and the relationships' attached sources are always returned, on the relationships that name the subject; relatives' own are not."
      }
    },
    required: ["personId"]
  }
}
```

---

## Authentication

This tool requires a valid FamilySearch access token. It must call
`getValidToken(principal)` from `src/auth/refresh.ts` — the single entry point for
all authenticated tools. Do not re-implement token plumbing.

If the user is not authenticated, `getValidToken(principal)` throws an LLM-instruction
error directing the user to call the `login` tool. The tool function must not
swallow this error — it lets the error throw, and the MCP server in
`src/index.ts` catches it and returns the message as `isError: true`.

---

## FamilySearch API Reference

### Base URL and headers

```
Authorization: Bearer <access_token>
Accept: application/x-fs-v1+json
```

All tree endpoints use `api.familysearch.org`. No browser-like `User-Agent`
header is needed (no WAF issue on this domain).

**Note on Accept header:** Both `application/x-fs-v1+json` and
`application/x-gedcomx-v1+json` return identical responses. The FamilySearch
platform API always returns FS-extended GEDCOMX regardless of the Accept
header. Confirmed by the FamilySearch team (Todd Chapman, Erik Wilford).

### Endpoint: Relatives' attached sources

```
GET /platform/tree/persons/{pid}/sources
```

One call per relative that carries a source ref, concurrency-bounded, each bounded by
`min(per-read cap, budget left)` on the same deadline as the fan-out and memories. Returns
that person's `sourceDescriptions[]`. Chosen over fetching each ref's own URL because it
returns all of one person's descriptions in a single call — 63 calls against ~400 at 63
relatives (`dev/probe-relative-sources.json`).

### Endpoint: Source description by id

```
GET /platform/sources/descriptions/{id}
```

One call per distinct description id that a relationship's source ref names and `sources[]`
does not already hold, concurrency-bounded, each bounded by `min(per-read cap, budget left)`
on the same deadline as the fan-out, the memories and the relatives' sources. An `SD_*` id,
which `sources[]` filters out, is not read. Returns `sourceDescriptions[]` holding the one
description, whose `id` is the one requested, with title and citation (probe, 2026-10-09: 5
of 5 returned 200, in 233 to 485 ms across three runs). The ids come from refs the person
reads already carry, so this is a read of the description and never of a relationship
(`dev/probe-relationship-sources.ts`).

### Endpoint: Person change log

```
GET /platform/tree/persons/{pid}/changes
Accept: application/x-gedcomx-atom+json
```

For `removedFromTree[]` of a non-living subject: the first page, then each page its
`links.next.href` leads to, each call bounded by `min(10 s, budget left)` on the shared
deadline. A page after the first is read only while 10 s of the deadline is left for the
source lookups, at most 25 pages, a `next` link only on `api.familysearch.org` and never
twice; a later page that fails ends the read with what is in hand. `count` is ignored
(probe, 2026-12-22, KNDX-MKG: `count=500` still 130 entries). Returns `entries[]`, newest
first; each has
`title`, `updated` (ms), `changeInfo[]` (`operation`, `objectType`, `objectModifier`,
`reason`, `removed.resourceId`) and `content.gedcomx` holding the removed object: the
relationship in `child-and-parents-relationships[]` or `relationships[]` with that id, or
the person's removed `sources[]` by `descriptionId` (probe, 2026-12-22, KZ4N-H9V: 200, 80
entries and no `next`; KNDX-MKG: 130 entries back to 2020, then a `next` page of 124 back
to 2018 whose deletes include a `Couple` relationship; `dev/probe-paging.ts`).

### Endpoint: Person status, for a removed relative

```
HEAD /platform/tree/persons/{pid}     (redirect: manual)
```

For each relative `removedFromTree[]` would list, at most 40, six at a time, alongside
the source lookups, on the shared deadline (`mergedInto`). A 301 names the survivor in
`Location`; any other answer, or a failure, keeps the relative (probe, 2026-12-23,
`dev/probe-merged-relatives.ts`: LZ32-315, LZ7C-JL4 and LZ7C-JL7 answer 301 into LZ7H-1Y2
and LZ7Y-FRG; GFGY-LGS 301 into LB1K-NLW, shown nowhere, so kept; the rest 200).

### Endpoint: Person details

```
GET https://api.familysearch.org/platform/tree/persons/{pid}?relatives=true&sourceDescriptions=true
```

The subject read always sends both parameters.

| Query Parameter | Effect |
|-----------------|--------|
| `relatives=true` | Includes family members in `persons[]`, plus `childAndParentsRelationships[]` and `relationships[]`. **Does not include siblings** — see the fan-out below. |
| `sourceDescriptions=true` | Includes source citations in `sourceDescriptions[]` |

**This is not a single call.** The endpoint returns a
person's parents but not their siblings, so the tool additionally issues one
`?relatives=true` read **per parent**, concurrently, bounded at 4 in flight:

```
GET .../persons/{parentPid}?relatives=true          (once per parent)
```

The subject's own read is always made first — the parent ids come out of its
`childAndParentsRelationships[]`. A subject with no parents issues no extra
request at all. Each parent read is independently fail-soft: a non-200 (403,
404, 410, 429, or a 204 living stub) or a transport error yields no siblings
from that parent and is not retried beyond `fetchWithRetry`'s normal budget.

Note that `relationships[]` and `childAndParentsRelationships[]` reach **one hop
further than `persons[]`** in any FamilySearch response — a parent's read names
the subject's great-grandparents and the siblings' spouses without returning
person records for them. Every such edge is dropped before the response is
returned, so the tool's output is endpoint-closed on all four endpoint spellings
(`parent`, `child`, `person1`, `person2`).

**The guard is no longer local to this tool.** `dropDanglingEdges` and the
count-and-type note sentence live in `utils/tree-graph.ts`, shared with
`person_ancestors`, which has the same class (measured at 11
dangling endpoints across 27 relationships on one live pedigree). This tool's
behaviour is unchanged by the move, and it keeps its own second note sentence —
the one naming a missing parent of the *requested* person, which only a tool
with a requested person can say.

Both can be combined in a single call.

### Response structure (FS-extended GEDCOMX)

The API returns FS-extended GEDCOMX with these top-level arrays:

```
response.persons[]                          — person objects
response.relationships[]                    — couple relationships
response.childAndParentsRelationships[]     — parent-child family groups
response.sourceDescriptions[]               — source citations
response.places[]                           — place details (not needed)
```

Each person object contains:

```
person.id                    — FamilySearch person ID
person.living                — boolean
person.gender.type           — URI (e.g., "http://gedcomx.org/Male")
person.names[].nameForms[].parts[]  — name components with type/value
person.facts[]               — life events with type/date/place/value
person.display               — pre-formatted summary (FS extension, not used)
```

Each fact contains:

```
fact.type           — URI (e.g., "http://gedcomx.org/Birth")
fact.date.original  — date as entered
fact.place.original — place as entered
fact.value          — value (present on Occupation, Religion, etc.)
```

Each `childAndParentsRelationship` contains:

```
rel.parent1.resourceId   — person ID of first parent
rel.parent2.resourceId   — person ID of second parent
rel.child.resourceId     — person ID of child
rel.parent1Facts[]       — relationship type facts (BiologicalParent, StepParent, etc.)
rel.parent2Facts[]       — relationship type facts
rel.sources[]            — source references: `descriptionId` and a URL to a description
                           the body does not hold. Present only on a relationship that
                           names the person this read is of
```

Each couple relationship contains:

```
rel.type                 — "http://gedcomx.org/Couple"
rel.person1.resourceId   — person ID
rel.person2.resourceId   — person ID
rel.facts[]              — marriage facts with date/place
rel.sources[]            — source references, as on a child-and-parents relationship
```

Each sourceDescription contains:

```
sd.id                    — source description ID
sd.about                 — URL (ark or external)
sd.titles[].value        — title strings
sd.citations[].value     — citation strings
sd.notes[].value         — user notes
sd.resourceType          — "FSREADONLY" or "DEFAULT"
sd.attribution.contributor.resourceId — who attached it
```

### Special HTTP status codes

| Status | Meaning | How to handle |
|--------|---------|---------------|
| 200 | Success | Parse and convert response |
| 204 | Living person (empty body) | Return `{ persons: [{ id, living: true, ... }], relationships: [], sources: [] }` |
| 301 | Person merged into another | Read new ID from `Location` header, re-fetch |
| 401 | Token expired/invalid | Throw `rejectedTokenMessage`: the login instruction on the desktop, the hosted reconnect instruction in hosted mode |
| 403 | Restricted person | Throw descriptive error |
| 404 | Person not found | Throw descriptive error |
| 410 | Person deleted | Throw descriptive error |
| 429 | Rate limited | Throw error with retry guidance |

---

## Conversion: FS-extended GEDCOMX → Simplified GEDCOMX

The tool converts the raw API response to simplified GEDCOMX before
returning it. **This conversion uses the shared `toSimplified`
function** from `src/utils/gedcomx-convert.ts`. Do not write a custom
converter — all tools use the shared function.

The simplified GEDCOMX schema includes `subtype` on ParentChild
relationships (Biological, Adoptive, Step, Foster, Guardian).

### Conversion rules

#### 1. Persons

For each person in `response.persons[]`:

| FS-extended field | Simplified field | Conversion |
|-------------------|-----------------|------------|
| `id` | `id` | Copy directly |
| `identifiers["http://gedcomx.org/Persistent"][0]` | `ark` | Lift the first Persistent identifier and normalize the resolver URL to the canonical `ark:/61903/4:1:<id>` form (`toArk`). Other identifier types are dropped |
| `living` | `living` | Copy directly |
| `gender.type` | `gender` | Last segment of URI (e.g., `"Male"`) |
| `names[]` | `names[]` | **All** names are kept, not only the primary one. Per name: `id` and `type` (URI-stripped) pass through, `preferred` is carried only when `true`, and `nameForms[0].parts[]` yields `given` / `surname` / `prefix` / `suffix`. Names marked `preferred: true` are stable-reordered to the front, so simplified `names[0]` is the preferred name even when FS lists an alternate first (`gedcomx-convert-spec.md` § "Rule 4") |
| `facts[]` | `facts[]` | See fact conversion below |
| `sources[]` | `sources[]` | Per ref: `description` with its leading `#` stripped becomes `ref`; the citation-detail qualifier becomes `page`, the quality qualifier `quality`. `tags`, `attribution`, `descriptionId`, `id` and `links` are dropped. After the whole response is built (memories merged), refs whose `ref` is not an id in `sources[]` are removed, and the key with them when none remain |

Strip: `display`, `links`, `sortKey`, `evidence`, `personInfo`,
`attribution`, and every `identifiers` entry except the Persistent one lifted
to `ark` above.

#### 2. Fact type mapping

**One rule:** take whatever follows the last `/` in the URI.

```
"http://gedcomx.org/Birth"           → "Birth"
"http://gedcomx.org/MilitaryService" → "MilitaryService"
"http://gedcomx.org/Couple"          → "Couple"
```

For `data:,` prefix types (custom facts): strip `data:,`, decode the
remainder, and tidy it into a type the tree accepts (gedcomx-convert-spec.md
§5.5): a `+` is a space, one pair of wrapping quotes goes, a lowercase first
letter is raised, and a label that still cannot start with an uppercase letter
is kept behind `Custom `.

```
"data:,Elected"                  → "Elected"
"data:,will"                     → "Will"
"data:,%22Presented+to+Society%22" → "Presented to Society"
"data:,100%25+english"           → "Custom 100% english"
```

#### 3. Facts

For each fact:

| FS-extended field | Simplified field | Conversion |
|-------------------|-----------------|------------|
| `type` | `type` | Last segment of URI (see above) |
| `date.original` | `date` | Copy string directly |
| `place.original` | `place` | Copy string directly |
| `value` | `value` | Copy when present |

Strip: `id`, `attribution`, `links`.

#### 4. Names

Extract from each name's `nameForms[0].parts[]`:

- Find part with `type` containing `"Given"` → `given` value
- Find part with `type` containing `"Surname"` → `surname` value
- Find part with `type` containing `"Prefix"` → `prefix` value (omit if absent)
- Find part with `type` containing `"Suffix"` → `suffix` value (omit if absent)
- Ignore other part types (e.g., `Title`)

If no Given found, use `""`. If no Surname found, use `""`.

**Every name is returned, not just the primary one.** The converter
stable-reorders `preferred: true` names to the front and preserves the relative
order within the preferred and non-preferred groups, so `names[0]` is the
preferred name regardless of the order FamilySearch returned — and `names[1..]`
are the alternates, each carrying its own `type` and `id`. This matters on live
data: FamilySearch routinely lists alternates ahead of the primary name, and an
alternate is frequently an initials-only or surname-less form of the same
person.

Consumers that want one display name should read `names[0]`. Consumers matching,
deduplicating or auditing identity must read the whole array — a surname that
disagrees with `names[0]` is normal (a married name, an `AlsoKnownAs`, a spelling
variant) and is not on its own evidence of a conflated record.

#### 5. Relationships

**ParentChild** — convert from `childAndParentsRelationships[]`:

For each entry, create one or two ParentChild relationships. If both
`parent1` and `parent2` exist, create **two** (one per parent).

```json
{ "type": "ParentChild", "parent": "<parent1.resourceId>", "child": "<child.resourceId>", "subtype": "Step" }
```

Extract `subtype` from `parent1Facts[]` / `parent2Facts[]`: the first of
that parent's markers, in stored order, that names a subtype other than
`BiologicalParent`, its `type` URI's last segment stripped of the `"Parent"`
suffix (e.g., `"http://gedcomx.org/StepParent"` → `"Step"`). Omit the field
when the parent has no such marker: a `BiologicalParent` marker reads as no
subtype (lead, 2026-12-11), as no marker does. Every marker is lifted
out of `facts[]`.

**Keep all relationships.** Do not filter to the focal person —
include every relationship returned by the API. The response includes
extended-family relationships; return them all.

**Couple** — convert from `relationships[]` where `type` ends with `"Couple"`:

For each entry, create:
```json
{
  "type": "Couple",
  "person1": "<person1.resourceId>",
  "person2": "<person2.resourceId>",
  "facts": [{ "type": "Marriage", "date": "...", "place": "..." }]
}
```

**Keep all couple relationships whose partners are both returned persons.** Do
not filter to the focal person: that purpose is unchanged, and a `Couple`
between two people who are not the subject is kept. What is dropped is a
`Couple` naming a partner the response never returned, under the
endpoint-closure rule below, because that edge names a person who is not in the document.

**Sources on relationships.** FamilySearch holds sources for both kinds of
relationship, and a person read carries them as `sources` on the relationship object: refs
by `descriptionId` beside a URL to a description the body does not hold (refs in the body,
descriptions not). `dev/probe-relationship-sources.ts` measured it on KNDX-MKG and
LVJK-9TQ, starting from the 75 edges this tool returns (30 and 45):

- **8 of the 75 edges carry a FamilySearch source, and every one of those refs is in a read
  the tool already makes.** 7 are in the subject's own read: KNDX-MKG's Couple `MCDG-G9L`,
  and LVJK-9TQ's child-and-parents relationships `98BH-W7J`, `98BH-SQ9` and `98BH-3QT`,
  which name the subject and a co-parent and so give two edges each. The 8th is KNDX-MKG's
  parents' Couple `MSRV-F83`: the subject's read holds it WITHOUT refs, and each parent's
  read has them.
- **Nothing else has a source.** Every relationship behind the other 67 edges was read on
  its own, and none has one, so no edge needs a read of its own and none is made.
- **A person read carries a relationship's refs only when the relationship names that
  person.** A relationship that does not name the subject has none in the subject's read,
  even when FamilySearch holds one: of 66 read on their own, 3 do (all on KNDX-MKG). One is
  `MSRV-F83`, recovered from a parent's read; the other two are behind no edge this tool
  returns.
- **None of the 5 descriptions is in the body.** Each is read by id ("Endpoint: Source
  description by id").

What is carried, and from where:

- **Both parent edges.** One child-and-parents relationship is two ParentChild edges
  (`synthesizeParentChild`), and the sources belong to the relationship, so each edge
  carries the refs.
- **From the subject's read**, for a relationship that names the subject.
- **From a parent's read, by relationship id**, for one that names a parent and not the
  subject. After the parent reads, each Couple and each child-and-parents relationship in
  the subject's own read that has no refs takes the refs of the same relationship id from
  any parent's read. This is the only way they arrive: the fan-out merges no Couple, and
  the subject's read already holds every sibling's child-and-parents relationship by id,
  without refs (29 of 29 over the four parent reads), so the fan-out's prune drops the
  parent's copy as already emitted, refs and all. A relationship the subject's read does
  not hold still arrives whole through the fan-out, refs included. Matching is by id and
  nothing else: no relationship or person is added, so the rule that the fan-out keeps
  "children of that parent, and nothing else" stands.
- **Which edges can receive refs:** those whose relationship names the subject or one of its
  parents, the two places the reads above can see them. Not every edge qualifies; a
  relationship naming neither has none in either read.
- **Resolved, or pruned.** A ref whose description `sources[]` does not hold is read by id.
  The same pass that prunes a person's refs prunes an edge's: a ref whose description could
  not be read goes, the edge and its other refs stay, and the key is omitted when none
  survive. The shortfall is reported in `notes[]` (see Error Handling).
- **Not carried: the FamilySearch relationship `id`** (a tree that mints its own `R`
  ids does so itself, decided 2026-10-07), **and relationship notes.** Notes are never inline in a person
  read (0 of 322 relationship objects across every raw body the probe read). Every
  relationship read links them instead (`links.notes`, 87 of 87), and the probe does not
  follow that link, so whether any exist is unmeasured, not none. They are left out because
  this change is relationship sources and nothing else (lead decision, 2026-10-08), and
  reading them would cost one read per edge. It is not for want of a tree field: the tree
  already allows `notes` on both relationship types.
- **Bare `ParentChild` entries** in `relationships[]` carry no refs (0 measured) and are
  replaced by the edges built from `childAndParentsRelationships[]`, as before.

#### 5a. The sibling fan-out

FamilySearch returns a person's parents but **not their siblings**. Siblings sit
two hops out, so each parent is read to find them.

- **Parent ids** come from the subject's own `childAndParentsRelationships[]` —
  `parent1.resourceId` / `parent2.resourceId` on entries whose
  `child.resourceId` is the subject. `resourceId` is the production spelling on
  a CAPR ref, and the fan-out must agree with `synthesizeParentChild`, which
  reads only that spelling.
- **No parents ⇒ zero extra requests.** An isolated person costs exactly one
  request, as before.
- **Not capped at two.** A person can have three or four parents — biological
  plus adoptive, or an unmerged duplicate. Measured across the 95 committed e2e
  trees: 438 children have 2 parents, 4 have 3, and 3 have 4. Parents are read
  concurrently, bounded at 4 in flight.
- **Merged into the raw payload, before conversion.** The subtype on a
  parent-child link is derived from CAPRs, place standardization runs once
  inside the converter, and `living` is read back off the raw persons — merging
  after conversion would lose all three.

**What is kept: children of that parent, and nothing else.** A parent's read
also returns the subject's grandparents, that parent's other spouses, non-spouse
co-parents, the subject's own other parent, and the grandparents' `Couple`
relationship. Rather than enumerate those exclusions, the filter keeps exactly
one category — persons who are children of the parent being read — and
everything else drops out in one move.

**The parent reads also supply source refs, by relationship id.** A parent's read is the only
one that carries the refs of a relationship that names that parent and not the subject (the
parents' Couple, a sibling's child-and-parents relationship). After the parent reads, each
relationship in the subject's own read that has no refs takes those of the same relationship
id (see "5. Relationships"). That adds nothing the subject's read does not already hold, so
it leaves the rule above as it is.

**Why not one `/families` call.** `GET /platform/tree/persons/{pid}/families` returns the
subject's parent and spouse families in one call, and it would find the same siblings, but
it cannot replace the parent reads because it lacks the relationship refs above. It follows
the person read's rule: a relationship carries refs only when it names the person asked
about. Measured 2026-12-15 on 45 subjects (`npx tsx dev/probe-person-families.ts --scan
30`), comparing a `/families`-based merge with this fan-out:

- Persons, siblings, and parent-child edges with their subtypes: identical on all 45.
  Relatives' facts: identical on all 506 compared. The subject's own refs: 410 of 410
  resolve in `/families?sourceDescriptions=true`. Couples match by construction, so they
  prove nothing: both sides take them from the subject's own read, and the fan-out merges
  no Couple.
- Refs only a parent read carries: 23 relationships on 16 subjects (18 Couples, 3 sibling
  child-and-parents relationships, 2 making a parent the child). `/families` carries refs
  for none of them. 15 of the 23 reach this tool's answer (12 Couples, 3 sibling
  relationships, on 13 subjects); the other 8 name a person outside `persons[]` and are
  dropped with their edge.
- Calls: 126 with the fan-out, 90 with `/families`. Saving those 36 would lose the
  source refs of 15 relationships from the answer.

Reading each such relationship by id instead does not help: which ones carry refs is not
known in advance, so it takes one read per parents' Couple and per sibling relationship,
more than reading the parents.

**Every endpoint of every relationship in the response is a person in
`persons[]`.** The response is endpoint-closed: a caller can resolve any
`parent`, `child`, `person1` or `person2` against `persons[]` and will always
find it.

This is enforced on the whole output, not only on the edges the fan-out
contributes. FamilySearch's relationship arrays reach **one hop further than its
persons array** — a read names the subject's great-grandparents, a child's
spouse, or a non-spouse co-parent without returning a person record for them,
and its refs carry an absolute-URL form used precisely "when the person isn't in
this response". Any such edge is dropped.

The reason is that a relationship endpoint must name a person in the document
(reference integrity, on all four spellings: `parent` and `child`, `person1` and
`person2`; the e2e fixture gate `tree_integrity_errors` in
`eval/harness/e2e/validate_fixture.py` enforces it). An edge pointing one hop past
the data names a person who is not in `persons[]`, so no reader can resolve it.

Dropping the edge loses nothing a caller could have used: the far endpoint is not
in `persons[]`, so there is no person to link to. What is lost is the hint that
some further relative exists.

**One case where that hint is the datum, and is worth stating plainly.** When
the omitted endpoint is a parent of the SUBJECT, the edge dropped is the
subject's own parentage — not a distant relative's. The caller asked about this
person, and "has a parent we cannot name" is information about them. It is still
dropped, because its endpoint cannot be resolved, and the drop is silent in the tree itself.
This is what the conditional `notes[]` key above exists for: the drop is
reported, with a line naming the subject's own parentage specifically, so a
caller learns that a parent exists whose record was not returned. What `notes[]`
does not carry is WHICH person -- by definition they are not in `persons[]` --
so a caller needing the id must read the raw FamilySearch response.

A half-sibling consequently arrives linked to the shared parent only, and a CAPR
naming a child whose person record the response omitted is skipped entirely —
both for the reason stated above.

**A failing parent read degrades; it never throws.** 403, 404, 410, 429, a
timeout, a transport error, or a 204 living-person stub each mean "no siblings
from that parent" — the subject's own read still succeeds. Siblings are an
enrichment and must never cost the caller the person they asked for.

**The fan-out spends the read's 40s budget, and is bounded by it.** The
deadline is anchored at tool entry, so each parent read is on the read's clock. Each read times out at the lesser
of 30s and what remains, and a parent whose turn arrives with nothing left
yields no siblings, the same outcome a 403 gives. Unbounded, a slow fan-out
could add a whole second fetch wave on a path where a 60s bridge abort discards
the entire call, subject included: losing the siblings is the better of those
two losses.

**301 is not in that list: a merged parent is followed.** A merged person answers
301 with the surviving id in `Location`, exactly as the subject's own read
handles it, and the fan-out follows it under the same redirect cap. Treating 301
as "no siblings from that parent" would silently lose every sibling behind a
merge, and merges are routine. The merged body names the SURVIVING id in its
CAPRs while the subject's read named the old one, so the parent endpoint is
rewritten back to the id the subject used — the id every other edge and every
`persons[]` entry is keyed on. Without that rewrite the siblings arrive with
their edges pruned, which is to say as orphans.

**A parent with no person record is not read at all.** The parent ids come from
the subject's CAPRs, and FamilySearch names a parent there without always
returning that parent's person record (see the endpoint-closure rule below).
Reading such a parent cannot produce a usable sibling: every edge from them is
dropped for want of the parent endpoint, while the children they contributed
would remain in `persons[]` with no edge to anyone in the answer. They are skipped, which also saves a request whose result cannot be used.

#### 6. Sources

`readPerson`'s full read carries the subject's own descriptions, **the relatives' own, and the descriptions
behind the refs on relationships**, as ordinary entries with no discriminator; `person_read`'s answer is that read
through `trimPersonReadForModel` (see the Overview), which leaves the subject's, the relationships' and the memories'.
A consumer that means "what is attached to the subject" intersects against `persons[0].sources[].ref` — and adds entries
carrying `artifact_url`, since a memory is referenced by no person entry. A description only a relationship cites is
referenced by no person entry either, so that intersection leaves it out.

For each entry in `sourceDescriptions[]`:

| FS-extended field | Simplified field | Conversion |
|-------------------|-----------------|------------|
| `id` | `id` | Copy directly |
| `titles[0].value` | `title` | Flatten |
| `citations[0].value` | `citation` | Flatten (omit if absent) |
| `about` | `url` | Copy directly |
| `notes[].value` | `notes` | Collect all note values into a string array. Omit when empty. |

**Filter:** Skip entries whose `id` starts with `SD_` in any case (`SD_` or `sd_`) — these are
metadata, not real sources.

##### Memories (same array, subject only, non-living only)

A second call to `GET /platform/tree/persons/{pid}/memories` runs on every read
of a non-living subject. It **pages to completion** — the endpoint pages at 25 and the last page is
a **204 with an empty body**, so a pager that calls `.json()` unconditionally
throws on the final hop. Each kept memory converts to the same source shape:

| Memories field | Simplified field | Conversion |
|-------------------|-----------------|------------|
| `id` | `id` | Copy directly. Memory ids and `sourceDescription` ids are disjoint id spaces (`3475` vs `SD_PERSON_KWCJ-RN4`, measured 0 overlap), so no dedupe is possible or needed. |
| `titles[0].value` | `title` | Flatten; fall back to `artifactMetadata[0].filename`, then to `FamilySearch memory <id>`. Never empty — an empty title fails the downstream write. |
| `links.memory.href` | `url` | The user-visible memory URL, **not** `about` (which is the bytes URL). |
| — | `image_ref` | Never set: no read saves a memory scan. Its `url` always leads back to the artifact. |

**Kept:** `application/pdf`; anything of media kind `Document`; and anything
whose title or description preview matches record-document language. A `Story`
is kept only through that last arm, like a `Photo` (lead, 2026-09-27): most
stories are family recollection rather than sources (1 of 9 on the probe corpus
carried record language), and a kept story's full text, up to 12,239 characters
measured, lands in `sources[]` on every read.
**Dropped:** `audio/*` and `video/*` unconditionally, and the person's
designated portrait (`/tree/persons/{pid}/portrait`). The media kind comes from
`artifactMetadata[].qualifiers[].name`
(`http://familysearch.org/v1/{Photo,Document,Story}`) and **the uploader chose
it** — hence the proxy caveat above.

**Scope:** the subject only, never per relative. Skipped only when the subject
is living.

**Fail-soft:** any failure of the memories fetch returns the tree sources alone.
`person_read` never fails because of memories.

---

## Test-fixture mode

When the local config carries `treeFixture` (a starting tree in simplified GedcomX),
`readPerson` answers from it and reaches no FamilySearch endpoint, so `person_read` and
every other caller of `readPerson` (`person_warnings` today) answer from that tree, except
`user_tree_read`, which passes `liveOnly`: its people are in the run's own user tree
(`user-tree-tools-spec.md`, rule 4). Only
the lite e2e runner writes the key, into a settings folder of the run's own
(`e2e-test-spec.md` §17.3). A bearer principal never honours it: the hosted tool server
reads only the live tree. The read lives in `src/utils/tree-fixture.ts`
(`fixturePersonRead`); `person_read` then trims it with `trimPersonReadForModel` as
always.

- The person asked for comes first, then its parents, spouses, children and siblings
  (its parents' other children), and every relationship whose two ends are among them,
  with its `id` dropped.
- A source the tree cites nowhere belongs to the tree's own subject, its first person,
  since a starting tree keeps the subject's attached sources uncited; only a read of
  that person carries them. A fact's own source refs move onto the person or
  relationship holding the fact, the only refs the trim reads. Refs that do not resolve
  in the tree's `sources` are dropped.
- No memories, no relatives' sources and no merged-person redirect: the tree has none.
- An id the tree does not hold is answered as a live 404 is (`RoutineAnswer`, "Person
  <id> not found in the FamilySearch Family Tree."), never by a live read.
- A `treeFixture` that is not a tree (no `persons` list, a person with no `id`) throws,
  naming the key.

---

## Error Handling

| Condition | Behavior |
|-----------|----------|
| Not authenticated | Let `getValidToken(principal)` throw its LLM-instruction error |
| A relative's sources read fails or the shared budget expires | Skip that relative, keep the tree read, log one line to stderr, AND name the count in top-level `notes[]` — a silent skip is indistinguishable from a relative with nothing attached |
| A relationship ref's description read fails, or the shared budget expires | Skip that description: prune the ref, keep the edge and its other refs, log one line to stderr naming the ids, AND name the count in top-level `notes[]` — an edge missing a source it holds in FamilySearch is indistinguishable from an edge that has none. An id that answers with no description counts as a failed read |
| Person not found (404) | Throw: `"Person {pid} not found in the FamilySearch Family Tree."` (a `RoutineAnswer`: a connector caller gets it under the `answer` note) |
| Person deleted (410) | Throw: `"Person {pid} has been deleted from the FamilySearch Family Tree."` (a `RoutineAnswer`: a connector caller gets it under the `answer` note) |
| Person restricted (403) | Throw: `"Person {pid} is restricted and cannot be viewed."` |
| Person merged (301) | Follow the redirect to the new person ID automatically, and say so in top-level `notes[]` |
| Living person (204) | Return result with the person having `living: true`, no facts |
| Rate limited (429) | Throw: `"FamilySearch rate limit reached. Wait a moment and try again."` |
| Non-OK status (other) | Throw: `"FamilySearch tree API error: {status}"` |
| Memories fetch fails (any status, timeout, or throw) | **Never throws.** Return the tree sources alone and write one line to stderr. The person read is the contract; memories are an enrichment. |
| Change-log read fails, or a removed source's description read fails | **Never throws.** No `removedFromTree[]` (or that source left out of it), one line to stderr. The read is the contract; the change log is a lead. |
| Portrait fetch fails | **Never throws.** Treated as "no portrait", so the merge still runs — at worst one profile photo is not suppressed. Losing it must not cost the whole merge. |

---

## Files

### `packages/engine/mcp-server/src/types/person-read.ts`

FS API response types (for typing the raw response) and simplified output
types.

**FS API types:**

```typescript
interface FSFact {
  type: string;
  date?: { original?: string };
  place?: { original?: string };
  value?: string;
}

interface FSNamePart {
  type: string;
  value: string;
}

interface FSNameForm {
  fullText?: string;
  parts?: FSNamePart[];
}

interface FSPerson {
  id: string;
  living?: boolean;
  gender?: { type: string };
  names?: Array<{ nameForms?: FSNameForm[] }>;
  facts?: FSFact[];
  display?: Record<string, unknown>;
}

interface FSRelationshipRef {
  resource?: string;
  resourceId: string;
}

interface FSChildAndParentsRelationship {
  id?: string;
  parent1?: FSRelationshipRef;
  parent2?: FSRelationshipRef;
  child?: FSRelationshipRef;
  parent1Facts?: FSFact[];
  parent2Facts?: FSFact[];
  sources?: Array<{ description?: string; descriptionId?: string }>;
}

interface FSCoupleRelationship {
  id?: string;
  type: string;
  person1: FSRelationshipRef;
  person2: FSRelationshipRef;
  facts?: FSFact[];
  sources?: Array<{ description?: string; descriptionId?: string }>;
}

interface FSSourceDescription {
  id: string;
  about?: string;
  titles?: Array<{ value: string }>;
  citations?: Array<{ value: string }>;
  notes?: Array<{ value: string }>;
  resourceType?: string;
}

interface FSTreeResponse {
  persons?: FSPerson[];
  relationships?: FSCoupleRelationship[];
  childAndParentsRelationships?: FSChildAndParentsRelationship[];
  sourceDescriptions?: FSSourceDescription[];
}
```

**Simplified output types:**

```typescript
interface SimplifiedName {
  given: string;
  surname: string;
  prefix?: string;
  suffix?: string;
}

interface SimplifiedFact {
  type: string;
  date?: string;
  place?: string;
  value?: string;
}

interface SimplifiedPerson {
  id: string;
  gender: string;
  living: boolean;
  names: SimplifiedName[];
  facts?: SimplifiedFact[];
  sources?: { ref: string; page?: string; quality?: number }[]; // resolvable refs only
}

interface SimplifiedRelationship {
  type: "ParentChild" | "Couple";
  parent?: string;           // ParentChild only
  child?: string;            // ParentChild only
  subtype?: string; // ParentChild only: "Adoptive", "Step", "Foster", "Guardian"; a BiologicalParent marker reads as none
  person1?: string;          // Couple only
  person2?: string;          // Couple only
  facts?: SimplifiedFact[];  // Couple only
  sources?: { ref: string; page?: string; quality?: number }[]; // resolvable refs only
}

interface SimplifiedSource {
  id: string;
  title: string;
  citation?: string;
  url?: string;
  notes?: string[];
}

interface PersonReadResult {
  persons: SimplifiedPerson[];
  relationships: SimplifiedRelationship[];
  sources: SimplifiedSource[];
  notes?: string[];
}
```

### Conversion function (shared)

The person_read tool does **not** ship its own conversion logic. It imports
the shared `toSimplified` function from `src/utils/gedcomx-convert.ts`
to convert the FS-extended GEDCOMX response to simplified GEDCOMX.

The conversion rules documented above describe the behavior of
`toSimplified` as it applies to person_read tool data. Fields `toSimplified`
does not surface (e.g., `living`, `notes`, couple `fact.value`) are
filled by post-processing the converter output against the raw
response. FS couple refs arrive as `resourceId`-only; the tool
normalizes them to `resource` refs before conversion so participants
are not dropped.

### `packages/engine/mcp-server/src/utils/relative-sources.ts`

- `fetchRelativeSources(personIds, principal, deadline)` — one `/persons/{pid}/sources`
  read per relative, concurrency-bounded, each bounded by `min(cap, budget left)`.
  Returns RAW descriptions plus `skipped[]` and `idsBy` (each person read → the ids of
  its descriptions; `readPerson`'s `applyRelativeSources` does not read it); the caller shapes them
  through `shapeDescriptions` (`shapeSources`), because the simplified form carries fields
  the tree schema forbids. `readPerson` returns the skipped PIDs as `relativeSourcesSkipped`.
- `fetchSourceDescriptions(descriptionIds, principal, deadline)` — one
  `/platform/sources/descriptions/{id}` read per distinct id, for the refs on relationships.
  The same concurrency, per-read cap and shared deadline, and the same return shape, with
  `skipped[]` holding description ids. An id that answers with no description is skipped,
  not read as "none attached". Both fetchers share one private read (`fetchOne`) and one
  merge into `sources[]` (`mergeDescriptions` in the tool), so a description is shaped one way
  whoever asked for it.

### `packages/engine/mcp-server/src/tools/person-read.ts`

- `personReadToolSchema` — MCP tool schema
- `personReadTool(input: PersonReadToolInput): Promise<PersonReadResult>` — main function
- `fetchPerson(token, pid, options)` — GET with query params, handles status codes
- `buildHeaders(token)` — returns auth + accept headers

### `packages/engine/mcp-server/src/index.ts`

Registered following the existing tool pattern (import, ListTools, CallTool).

---

## Testing

### `tests/tools/person-read.test.ts`

| # | Test case | What it verifies |
|---|-----------|------------------|
| 1 | Returns simplified person for valid ID | Person happy path |
| 2 | Includes relatives in persons[] and relationships[] | Relatives |
| 3 | Includes sources[] | Sources |
| 4 | Returns both | Combined |
| 5 | A caller cannot suppress relatives or sources: flags absent or `false` still send both parameters and return both | Flags ignored |
| 6 | Strips URI prefixes from fact types (Birth, Death, etc.) | Fact type extraction |
| 7 | Handles data: prefix custom fact types | Custom fact types |
| 8 | Extracts given/surname from name parts | Name extraction |
| 9 | Handles missing given or surname gracefully | Name edge case |
| 10 | Filters SD_* metadata from sources | Source filtering |
| 11 | Flattens source title/citation/url correctly | Source mapping |
| 12 | Converts childAndParentsRelationships to ParentChild | Relationship conversion |
| 13 | Converts couple relationships with marriage facts | Couple conversion |
| 14 | Keeps all relationships (no focal-person filtering) | Relationship scope |
| 15 | Extracts subtype from parent facts (Step, etc.), and reads a `BiologicalParent` marker as no subtype | Relationship type |
| 16 | Omits subtype when parent facts are absent | Relationship type edge case |
| 17 | Extracts prefix and suffix from name parts | Name prefix/suffix |
| 18 | Includes notes on sources when present | Source notes |
| 19 | Throws auth error when not authenticated | Auth propagation |
| 20 | Throws on 404 (person not found) | Error handling |
| 21 | Throws on 410 (person deleted) | Error handling |
| 22 | Throws on 403 (restricted person) | Error handling |
| 23 | Follows 301 redirect and names the merge in top-level `notes[]` | Merge handling |
| 24 | Returns living=true on 204 response | Living person |
| 29 | Carries the subject's person-level sources, dropping refs to descriptions not returned (an `SD_*` target; a relative's ref when the second read fails) | Person-level refs |
| 30 | Never carries FamilySearch's tags or attribution onto a ref | Person-level refs |
| 31 | The living 204 stub carries no `sources` key | Living person |
| 32 | `readPerson`'s default read fetches a relative's attached descriptions and KEEPS the ref that would otherwise dangle (`source_screen`'s read) | Relatives' sources |
| 33 | Top level stays exactly `{persons, relationships, sources}` with relatives' sources merged | No discriminator |
| 33a | `relativeSources: false` makes no relative fetch and adds no skipped-relatives note; `person_read`'s answer has no relative `sources`, no `citation` on a `1:1:` source (one with no such ARK keeps it), no fact or name `id`, no `place` equal to `standard_place`; a lowercase `sd_` entry is dropped like `SD_` | Answer trim |
| 33b | The captured Tallman read trims from ~163k to under 40,000 characters | Answer size pin |
| 34 | A failed relative read returns the tree read with the subject's own sources intact, and does not throw | Fail-soft |
| 35 | A relative with no attached refs costs no call | No speculative reads |
| 36 | A source shared by two relatives appears once | Dedupe |
| 37 | The subject's own sources are not re-fetched | Already in the body |
| 38 | A relative's entry carries no field the tree schema forbids (no `resource_type`, no `coverage`) | Tree write |
| 39 | A title-less relative description gets the empty-string title the write requires | Tree write |
| 40 | An `SD_*` metadata entry from a relative's read is dropped | FS metadata |
| 41 | A source already carried by the subject is not added twice | Dedupe |
| 42 | Relatives' sources still arrive on a NON-living subject, where the memories phase also runs | Shared budget |
| 43 | A skipped relative is named in top-level `notes[]`, not only on stderr | Budget visible |
| 44 | No note when every relative was read | `notes[]` means something |
| 45 | A rejecting relative fetch does not take the process down | Unhandled rejection |
| 46 | The subject is moved to `persons[0]` when upstream lists it second | Subject first |
| 47 | …and for a MERGED subject, where the requested id names no entry | Subject first |
| 48 | A Couple naming the subject keeps its ref, and its description is read by id from `/platform/sources/descriptions/{id}` into `sources[]` | Relationship refs |
| 49 | A child-and-parents relationship's ref is on BOTH parent edges, and its description is read once | Both edges |
| 50 | The parents' Couple, held WITHOUT refs by the subject's read, gets its ref from a parent's read, and no `couple-relationships` or `child-and-parents-relationships` URL is requested | Fill, Couple arm |
| 51 | A sibling's child-and-parents relationship, held without refs by the subject's read and with refs by a parent's, carries them on both parent-to-sibling edges | Fill, child-and-parents arm |
| 52 | A sibling relationship only a parent's read holds arrives with its refs | Fan-out carries refs |
| 53 | Refs the subject's read already holds are not doubled by a parent's copy | Fill, not merge |
| 54 | A ref whose description cannot be read (404, or a rejected fetch) is pruned, the edge and its other refs stay, `notes[]` counts the shortfall, and an edge left with none has no `sources` key | Fail-soft, visible |
| 55 | A description the body already holds is not read, and one cited by two edges is read once | No wasted reads |
| 56 | A ref to `SD_*` metadata, or with no id, is not read and not reported | No speculative reads |

`tests/tools/person-read-family-searches.test.ts` covers `familySearches[]`:
`familySurnameTerm` (the wildcard for -sen/-son spellings, built from the letters
before the ending and only when there are three, the first spelling otherwise, a
quoted multi-word surname); `treeStopsEarly` (true with an undated death; false with a spouse, a child,
a dated death or burial, or a living subject); `familySearchesFor` (married surname
then given name, a sibling surname not sharing the first three letters is no spelling,
the family's own surname is no married name, a quoted multi-word married surname, no
repeats, at most four); `parentSearches` (each parent's plain name with the parents'
latest town and the birth country, years and `count` 20; no country when the town is
in it or a place is not standardized; a quoted multi-word town; the city above a
district; the country from a christening when the birth has no place; a father of
another surname skipped (a Wilson with a stepfather Brown keeping the mother's search), the mother first and then the family's father with a
stepfather skipped, a `why` telling Claude to run the mother's search even when the
father's finds nothing, a patronymic family
none; none with no dated residence; a parent with no given name skipped; no years with
no dated fact; after the other four); `diedWhereAndWhen` (the region above the
country, the country for a one-part place, "United Kingdom" dropped, a burial when no
death is dated, no region without a standardized place, the county); `countyOf` (below
a state or province, below a UK country in a four- or five-part place, none from a
shorter place); `familyNamesIn` (the sister first with another of the family; none
without the sister, with the sister alone, or with a relative the tree lacks; the
family surname for the sister; case and accents ignored; any spelling the wildcard
takes, and not Engstrom, Olsen or Hansen; ø read as o, so a lone initial is no match;
another sister under her married surname, not a stranger of that surname, nor the
sister under another husband's surname; ı read as i; another of
the family under a family spelling); the wide sister searches
kept with no place or years, and a narrowed one after them from a dated death (place,
years and `count`), none without one, at most two, never displacing a wide one, one
for each sister of the same married surname with another place or year; a
multi-word region quoted, and a `why` naming no place or name the sister lacks; `readSisterSpouses` (no read once the deadline has passed);
through `personReadTool`, `familyRecords` from the search in the county and region,
the narrowed search then dropped; none and the narrowed search kept when the search
fails; the region alone with no county; no search without a dated, standardized death;
`count` 20 sent and at most five records kept in the search's order; through
`findSisterRecords`, the family's wildcard spelling and another sister counted, at
most two searches, one per married surname and place, shared between sisters with a
record naming either kept, none for a family surname or a sister with no given name,
none once the deadline has passed, and none from a search that outlives it; through
`personReadTool`, a sister married twice not counted as another of the family, and a
sister's narrowed search kept when only another sister of her married surname found
records;
and through `personReadTool`, one sister read and the field for a lost subject, no
read and no field when the tree has a spouse, the parent searches for a lost subject
whose sisters give no married surname, the answer kept when the sister read
fails, a merged sister followed to her survivor, and no request at all under a
starting-tree fixture.

`tests/tools/person-read-removed.test.ts` covers `removedFromTree[]`: `removalsFrom` (a
detached parent the read no longer shows, with the date and reason; a removed
relationship whose people are all still there left out; a link removed for a merge (merge text, a
"duplicate" reason in five spellings) left out while another reason, one denying a
duplicate or the link in any sentence or with "cannot", "never", "no" or "wrong", or
one naming person ids in any language (Hungarian merge text, corrections naming the
right person, German and Hungarian denials), is kept; each parent listed once under their own removal when both
were detached apart; a child and a spouse taken off by role; a fact
or source deleted from a couple naming no relative, and that source listed; a removed
source listed once and not when attached again; a removed source's description
id; additions ignored; a malformed page returns nothing), and through `personReadTool`
the detached parent, then the FamilySearch-record source ahead of an other-site one,
a FamilySearch-record source removed before 45 other-site ones still listed first, a
removal on a later page reached through `next` while a `next` on another host is not
followed, a `next` over plain http not followed, a `next` pointing back not read
twice, page 1 kept when page 2 answers 404, a log read no further than the first page
once the subject's read has used the 10 s reserve (on the read's own deadline), a
removed source whose description answers 404 left out with one stderr line, a
source titled when its description answers under another id, a removed source left out
when the read still holds its record under another description id (a `www.` link with
a query string matching, and a linkless source by title and citation) and one removed
twice under two ids listed once, a source removed from the subject left out while an
edge still holds its record, no key and one stderr line when the change log answers 403 or
throws, no change-log read for a living subject, and no request at all under a
starting-tree fixture; a relative whose `HEAD` answers 301 into a parent the read shows
dropped, and one whose status read fails kept; `dropMergedRelatives` directly (a merged
duplicate of a listed or shown relative dropped, one merged into someone shown nowhere
kept, only the merged relatives of a removal dropped); and `readChangeLog` directly, an endless `next` chain read for 25
pages with 40 s left and for 1 with 9 s left.

`tests/utils/relative-sources.test.ts` covers the fetch module directly — the per-read
bound, the raw-description passthrough, dedupe, partial failure and 204, for both
`fetchRelativeSources` and `fetchSourceDescriptions` (one read per distinct id at the
descriptions URL; an id that answers with no description is skipped). Those are not
rows here: this table enumerates the TOOL's behaviours, and the bound is an argument to
`fsFetch` that a global-`fetch` stub cannot observe. For the same reason
`tests/tools/person-read-deadline.test.ts` holds that the tool hands both fetches the
shared deadline, anchored at entry. `tests/utils/person-read-tree.test.ts` pins that an
edge's ref survives the host-side tree build as its `S` id beside the `S1` ref, since
that step drops an unresolved ref without an error.

### Smoke-test script

`packages/engine/mcp-server/dev/try-person-read.ts`:

```bash
cd packages/engine/mcp-server
npx tsx dev/try-person-read.ts KNDX-MKG                    # Person, family, sources
# --relatives and --sources are accepted and do nothing (author.py passes them)
```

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

- Call `person_read({ personId: "KNDX-MKG" })` — returns person, family and sources, each person carrying its resolvable person-level `sources` refs
- Call `person_read({ personId: "KNDX-MKG", relatives: false, sourceDescriptions: false })` — returns the same: both flags are ignored
- Call `person_read` without logging in — returns auth error

### Manual Layer 2 (Claude Code)

**Note:** Claude does not know FamilySearch person IDs. The user must
provide a person ID or a FamilySearch URL (from which Claude extracts
the ID).

- "Look up KNDX-MKG in the Family Tree" — Claude calls `person_read` with the ID
- "Here is my ancestor: https://www.familysearch.org/tree/person/details/KNDX-MKG" —
  Claude extracts the ID from the URL
- "Who are his family members?" / "What sources are attached?" — both are answered by one `person_read` call
