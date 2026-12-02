# Record Search Tool — Implementation Spec

## Overview

An MCP tool that searches FamilySearch's historical record index for
a person. The caller passes clues — a name, a year, a place, the
name of a parent or spouse — and gets back a ranked list of records
that might describe that person, with the key facts on each record
(name, dates, places, family) and links the user can open.

Requires authentication (OAuth tokens obtained via the `login`
tool). Uses the lower-level FamilySearch search service at
`/service/search/hr/v2/personas`.

**Its sibling is `person_search`** (`docs/specs/person-search-tool-spec.md`),
which searches the FamilySearch **Family Tree** — a conclusion graph of
user-maintained tree persons — at `platform/tree/search`. Different endpoint,
different objects: this tool returns records, that one returns tree persons.

The two share **18 identically-named `*Exact` parameters** out of 22 here and 21
there, and the pairing has been a trap: same names, and for a long time two
incompatible stories about what they did. They now mean **the same thing**, stated in
both specs — see *Input → Person fields → The exact-match rule* in either. The
figures behind the rule were measured against **this** endpoint's index; the tree
endpoint has no probe, so `person_search` states the rule on the lead's authority. Four `*Exact` parameters exist
only here (`anyPlaceExact`, `anyYearExact`, `otherGivenNameExact`,
`otherSurnameExact`) and three only there (`fatherBirthPlaceExact`,
`motherBirthPlaceExact`, `parentBirthPlaceExact`).

**When a change touches this family, it touches both tools.** A measurement taken
against one endpoint does not transfer to the other on its own, so measure both
or say which one you measured.

The tool is the **find** primitive of the genealogy toolkit. It
chains naturally with the other tools:

```
places(query: "Alabama")        // confirm which place is meant
  ↓
collections(query: "Alabama")   // find which collections cover it
  ↓
search({ surname, collectionId, ... })  // find a person inside
```

### Anchor rule (design note)

A search must include at least one of these anchor fields:

- `surname`
- `recordCountry`
- `batchNumber`

A search with only `givenName`, only `collectionId`, only a place,
or only a kin name is rejected. The search service throttles
unanchored queries because they're expensive — anchoring on
something that meaningfully narrows the candidate pool keeps the
tool fast and useful.

`batchNumber` joined the list on 2026-08-12. It was deliberately kept
off it when the parameter was added a week earlier — that call was made
before the interaction below was measured, and the measurement reverses
it. Two findings, live against `/service/search/hr/v2/personas` and
reproducible with `dev/probe-batch-anchor.ts` (which derives every
verdict below from its own run, and prints NOT MEASURED rather than a
direction when a leg fails):

- **A batch anchors on its own.** `q.batchNumber` with no other field
  is accepted upstream and returns just that batch's extraction —
  about two thousand records for `B01883-5`, two for `8317102`. It is
  the cheapest filter the API takes, so the cost rationale above never
  applied to it.
- **Requiring a companion field was actively harmful.** The natural
  companion is `recordCountry`, and a country that does not match the
  batch returns **0** — the same signal the docs give for a *wrong
  batch*, so the failure is silent and misreads as an empty parish.
  Batch shape carries no country information at all — `B01883-5` is a US
  batch, and nothing in the token says so. The correct country changes nothing
  (identical counts), so the parameter could only hurt.

Net: send a batch alone. `surname` still narrows within it normally
(`B01883-5` + `Smith` cuts to about three dozen).

---

## Input

Inputs are grouped by purpose. Every field is optional individually,
but the anchor rule above must be satisfied.

### Person fields

| Field | Type | Description |
|-------|------|-------------|
| `surname` | string | Family name. The strongest anchor for genealogy queries. Sent verbatim, including any particle and its spaces (`van der Linde`, `Mc Kee`) — see *Particle surnames* below. |
| `givenName` | string | Given (first) name. |
| `surnameAlt` | string | Alternate family name (e.g., maiden name when also searching by married name). |
| `givenNameAlt` | string | Alternate given name. |
| `sex` | `"Male"` \| `"Female"` \| `"Unknown"` | Sex of the person. Case-insensitive — `"male"` is normalized to `"Male"`. |
| `surnameExact` | boolean | Restricts the surname to its exact spelling — see the exact-match rule below. Applies to `surnameAlt` too when both are set. **Narrows the count, reorders the records it keeps, and can drop the target**: read over complete sets the exact result is a strict subset of the fuzzy one, so it cannot surface a record a fuzzy search buried (measured on `surname` in marriage populations only). |
| `givenNameExact` | boolean | Restricts the given name to its exact spelling — see the exact-match rule below. Applies to `givenNameAlt` too. Excludes period diminutives (`Betty` for `Elizabeth`); pass a variant as its own `givenName` instead. **The exclusion direction is the lead's (2026-08-17), not measured**: the artifact records only the fuzzy REACH — `N.verdict:diminutiveReach` = REACHED, and section E's membership tests — never that `.exact` drops them. The ruling sourced it, which is why the description states it flatly. |

#### Particle surnames

A surname carrying a particle or an internal space is passed through **verbatim**,
percent-encoded and **unquoted**. Nothing is stripped, concatenated, split across
`surname`/`surnameAlt`, or wrapped in literal quotes.

Measured on one hard-scoped pool (given name `Marinus`, the Netherlands, births
1800–1810), **enumerated to exhaustion** — 558 rows, 558 distinct, no duplicate
serving — in section K of `dev/probe-search-qualifiers.ts`:

- **Literal quotes are inert.** `"van der Linde"` returns the identical set as
  `van der Linde`, and an *unbalanced* quote returns the same unscoped total as
  the bare form, so the server strips them before matching rather than honouring
  them. `search-records/references/name-search-mechanics.md` used to prescribe
  quoting and now records this measured finding instead; quoting neither helps
  nor hurts, and the tool does not send it.
- **Spacing, case and the particle itself carry no signal.** `vanderlinde`,
  `Van Der Linde` and even `Linde` — the particle dropped entirely — each
  enumerate the **identical 558-row set** as `van der Linde`. All five are one
  fuzzy equivalence class.
- **The inverted form is a different query.** `Linde, van der` — the shape Dutch
  and Belgian indexes commonly use, alphabetising under the root with the
  *tussenvoegsel* trailing — enumerates **993 rows**, a different set. This is
  the one spelling that changes what comes back, and it is the card's leg 2.
- **Control.** `Mc Kee` and `McKee` are equivalent, which is the claim already
  in the plugin's reference file. A probe that could not reproduce it would have
  an instrument problem rather than a finding.

**An earlier revision of this section asserted the opposite of the third bullet**
— that dropping the particle yielded "a pool of the same size whose composition
differs, so it is a different query". That came from comparing the first 100-row
page of a 558-row pool. Two reviewers independently identified it, and the
enumerated re-run refuted it: an identical total over a different first page is
what a *re-ranking of one set* looks like, which is what it was.

The unit tests pin the **string the tool builds** (rule 20a), never that
FamilySearch honours it; the live half is the probe's, and its figures are in
`dev/measured-figures.json` under `K`.

#### The exact-match rule

One rule, belonging to the search engine rather than to this endpoint — with one
measured exception, on `surname`:

> **Without `exact=on` on a name field**, results include fuzzy matches, and
> records where **that field is empty** — for `givenName` and for a father's,
> mother's, parent's or spouse's name (`other` not measured), but **not** for
> `surname`, where an unqualified value drops surname-empty records outright.
> **With `exact=on`**, whatever its own field admits is excluded.

**What is measured, and what is not.** The relative half is enumerated on this
endpoint for four kinship families: `R.verdict:keep-silent` HOLDS, and the
presence requirement is CONFIRMED in each of
`R.verdict:father .exact requires the relative to be present`,
`R.verdict:spouse .exact requires the spouse to be present`,
`R.verdict:mother .exact requires the relative to be present` (one population —
the other indexes no mother given names at all) and
`R.verdict:parent .exact requires the relative to be present`;
`F.verdict:relative .exact requires the relative to be present` is the
independent father measurement. `other` is the exception:
`R.verdict:other names behave like the four kinship families` reads NOT
MEASURED — excluded by decision, not untried, being a co-occurrence term rather
than a kinship one. The fuzzy half is enumerated too:
`B.verdict:exact surfaces records fuzzy does not` reads NO — exact is a strict
subset.

**The two principal fields behave oppositely, and that is the surprise.** The
artifact leaves this open — `T.verdict:all name fields behave alike` reads *"NOT
MEASURED — the per-field verdicts are withheld under RULE 0"* — so it was measured
directly on 2026-08-20 with the unmatchable-token method R and S validated, via
`dev/explore-name-empty-field-leg-records.ts`:

- **`givenName` keeps them.** Three unmatchable tokens each retain ~251 of a pool of about six thousand (spread under 2%, which is S's control separating silence from fuzzy reach);
  58 of 60 sampled retained rows are given-name-empty, on the typed parts AND on the
  `fullText` cross-check the surname leg below uses — the two agree exactly, so no
  row had a given name misfiled under another part type; `.exact` takes it to 0.
- **`surname` drops them.** A bound surname-empty record — `fullText` "Escolastica",
  one Given part, zero Surname parts — is present in a 1,100-row set read to the end,
  and each of three unmatchable tokens returns an **empty set**. Zero rows, so this is
  not a ranking artifact.

One explanation to rule out, because it is the intuitive one and it is wrong:
**not** "`surname` is a required anchor, so a surname-empty record is never put in
front of you." `surname` is one of three anchors, and the pool above is anchored on
country, type, date and place with no name term at all — 1,100 records, surname-empty
ones among them.

The retention counts and the 1,100-row Brazil pool are not in
`dev/measured-figures.json`; the script is the trail until a probe section records
them. The exact value lives in the artifact, as
`Y.impossiblePools:birth[0].poolTotal`, which re-measures each run — so it is not
pinned here — for the same Pocklington pool.

The lead states the rule as the search engine's rather than this endpoint's, from
FamilySearch internals. See `docs/specs/person-search-tool-spec.md` → *Person fields* → *The
exact-match rule* for what is and is not established there — no probe covers that
endpoint — and for two instrumentation traps specific to it. **The same rule, the same parameter names, the same
meaning** on both tools; that is why it is stated in both specs rather than
cross-referenced from one.

**Two carve-outs.** *Places* are a different mechanism — `*PlaceExact` stops
upward expansion to parent jurisdictions, which is neither fuzz, initials, nor an
empty field. (Whether it still descends to child localities is stated in the
original spec prose but is recorded by no verdict; treat it as unverified.) *Years* are the exception, and the artifact now measures why.
`H.verdict:index-silent personas exist` reads **NO** and
`H.verdict:an unqualified range admits estimate overlaps` reads **YES**: there is
no record carrying "no indexed year". A persona with no year of its own carries an
estimated date *range*, derived from the dated facts of others on the record, and
an unqualified range matches it by overlapping that estimate, while
`.exact` (`H.verdict:.exact requires the indexed date inside the range`) keeps only
records whose indexed date falls inside the range.
`N.verdict:payload-silent means index-silent` reads **NO** for the same reason —
the payload not exposing a year does not mean the index holds none. Measured by a
disjoint-band membership instrument (`dev/probe-search-qualifiers.ts` sections H
and Q) on enumerated pools across four record families plus a non-parish US census
control; the tree endpoint reproduces it (section P). So a year range behaves like
the other qualifiers after all: without `birthYearExact` a range admits
estimate-overlap matches; with it, only records dated inside the range survive.

Setting `surnameAlt` or `givenNameAlt` performs a UNION — the result
set includes records that match the primary name AND records that
match the alternate name. Useful for women whose maiden and married
names are both worth searching. If just `surnameAlt` is populated
but not `givenNameAlt`, the MCP server code sets `givenNameAlt =
givenName` before sending. Similarly, if `givenNameAlt` is populated
but not `surnameAlt`, the code sets `surnameAlt = surname`.

### Life event fields

Each event group (birth, death, marriage, residence, any) has a
year range and a place, with corresponding `Exact` toggles.

| Field | Type | Description |
|-------|------|-------------|
| `birthYearFrom` | number | Lower bound of birth-year range. Pair with `birthYearTo`. |
| `birthYearTo` | number | Upper bound of birth-year range. Pair with `birthYearFrom`. |
| `birthYearExact` | boolean | When `true`, the year range is matched exactly (no fuzz). |
| `birthPlace` | string | Birth place name. |
| `birthPlaceExact` | boolean | When `true`, the place is matched exactly (no expansion to parent jurisdictions). |
| `deathYearFrom` | number | Lower bound of death-year range. |
| `deathYearTo` | number | Upper bound of death-year range. |
| `deathYearExact` | boolean | Strict match on the death-year range. |
| `deathPlace` | string | Death place name. |
| `deathPlaceExact` | boolean | Strict match on the death place. |
| `marriageYearFrom` | number | Lower bound of marriage-year range. |
| `marriageYearTo` | number | Upper bound of marriage-year range. |
| `marriageYearExact` | boolean | Strict match on the marriage-year range. |
| `marriagePlace` | string | Marriage place name. |
| `marriagePlaceExact` | boolean | Strict match on the marriage place. |
| `residenceYearFrom` | number | Lower bound of residence-year range (census-style anchor). |
| `residenceYearTo` | number | Upper bound of residence-year range. |
| `residenceYearExact` | boolean | Strict match on the residence-year range. |
| `residencePlace` | string | Residence place name. |
| `residencePlaceExact` | boolean | Strict match on the residence place. |
| `anyYearFrom` | number | Lower bound of an event-year range that matches any event type (use when the event type is unknown or doesn't matter). |
| `anyYearTo` | number | Upper bound of any-event-year range. |
| `anyYearExact` | boolean | Strict match on the any-event-year range. |
| `anyPlace` | string | Place name for an event of any type. |
| `anyPlaceExact` | boolean | Strict match on the any-event place. |

Year inputs are 4-digit years. The search engine ignores month and
day even if supplied.

**The `*Exact` toggles in this table change the result count.** A place toggle
stops upward expansion to parent jurisdictions
(and is generally said to still descend to child localities, though no verdict
records that half — see the carve-outs above); a year toggle hardens the range. What an unqualified range actually matches is broader than records dated inside it: a record with no year of its own carries an *estimated* date range (derived from the dated facts of others on the record) and is returned whenever that estimate overlaps the range, so there is no year-silent record a range keeps regardless of where it sits — `H.verdict:index-silent personas exist` reads NO and `H.verdict:an unqualified range admits estimate overlaps` reads YES. `.exact` keeps only records whose indexed date is inside the range (`H.verdict:.exact requires the indexed date inside the range`), dropping the estimate-overlap matches. So a year range IS a reliable include/exclude lever for those records — unqualified admits them, `.exact` drops them — measured on the record index for the birth, death and marriage families. Record-index **residence** is collection-dependent, not uniformly precise. In one disjoint-band pool every row carried its own date (`Q.bands:records-residence`, 198/198), so a range found no estimate overlaps and `.exact` dropped nothing — and that is the *single* residence pool `Y.verdict:generalises past birth (impossible-range)` reads (`YEAR_BAND_SECTIONS` in the probe), which is why it records DOES NOT GENERALISE. The non-parish control reads the other way: in `Q.bands:records-uscensus-residence` an unqualified range admits estimate overlaps and `.exact` drops a meaningful fraction of the band matches, and the impossible-range residence block (`Q`/Geach pool) shows undated residence records kept by overlap and dropped by `.exact`. So residence behaves like the other families wherever records are dated only through others; only where every row already carries its own date is `.exact` a no-op. The tree endpoint (`person_search`) reproduces the estimate-overlap mechanism for all four families. Two caveats remain: a cohort that is not always small — up to roughly a quarter of a pool in the census sweeps — carries no indexed date in the swept span at all, so no bounded range reaches it and the results must be read back rather than trusted to a range to gather them; and whether `.exact` also drops *in-range approximate* dates is unmeasured. Neither toggle was measured surfacing a
record a fuzzy search buried, and for the `surname` family — the only one
diffed over complete sets — it cannot: the exact result there is a strict
subset of the fuzzy one. What `.exact` *does* do to the records it keeps is
reorder them (see the section-B table below). For the place toggle the only
ranking observation is a single target, which ranked first with and without
it; that is narrower than a statement about ranking in general. Unqualified place
expansion is aggressive enough that a county scope barely discriminates —
which is what makes these toggles useful mainly where a total has to mean
something, such as an exhaustiveness claim. Measured figures are under
"What `.exact=on` actually does" in the API reference.

**A period place name and a modern one select different records.** A
FamilySearch place has a standard name for each era, and the locality guide
gives the one in force at the record's date: Rieti is "Rieti, Perugia, Umbria,
Italy" from 1882 to 1923 and "Rieti, Rieti, Lazio, Italy" from 1927. Which name
finds a record depends on the place its index was standardized to, not on that
date. One Orvieto death of 14 Jan 1895 is indexed twice in one collection, as
"Orvieto, Perugia, Umbria" (`78VB-CYMM`) and as "Terni, Umbria" (`QP8Z-23J8`),
and each name finds one copy. Each row below runs the same surname, collection,
record type and event year under each place input and compares the record sets
whole (`packages/engine/mcp-server/dev/probe-period-place.ts`, run from
`packages/engine/mcp-server`). "Year exact" adds `*YearExact`, which keeps only
records dated in that year, the records the period name is right for; without
it the year also admits estimated dates from other eras.

| Case | Period name | Modern name | No place | Target | With `*PlaceExact` | Measured |
|---|---|---|---|---|---|---|
| Rieti (province moved in 1927): Marchetti, death 1913, collection 2146202 | 33, all in the modern set. Year exact: 0 | 443, the no-place set itself. Year exact: 12 | 443. Year exact: 12 | `Q2HC-CWMP`: modern only, first | period 0, modern 12 | measured 2026-11-02, `npx tsx dev/probe-period-place.ts rieti` |
| Orvieto (province of Terni from 1927): Mancini, death 1895, collection 2043538 | 34, of which 25 are in the modern set. Year exact: 1 | 198. Year exact: 3, none in the period set | 207. Year exact: 4 | `QP8Z-23J8`: modern only, first; its second index `78VB-CYMM` is period only | period 1; the modern town 0, its province "Terni, Umbria, Italy" 3 | measured 2026-11-03, `npx tsx dev/probe-period-place.ts orvieto` |
| Denver (Arapahoe County to 1901): Smith, marriage 1895, collection 1932434 | 20, all in the modern set. Year exact: the same | 30. Year exact: the same | 83 | `KNQW-5GS`: modern only, first | period 16, all in the modern 26 | measured 2026-11-02, `npx tsx dev/probe-period-place.ts denver` |
| Echaporã ("Bela Vista" 1938-1944): Silva, birth 1940, collection 2765317 | Year exact: 477, the modern set itself | Year exact: 477 | Year exact: 520 | `78K9-CWW2`: both | Year exact: period 9, modern 2, both of the 2 in the 9. Year unqualified: 10 and 2 | measured 2026-11-03, `npx tsx dev/probe-period-place.ts echapora` |

1. **Superset, disjoint or neither: it depends on the place, so no rule holds
   for all four.** In Rieti and Denver the modern set holds the whole period
   set, and the target is in the modern set only; in Rieti the modern name
   filters nothing at all. In Orvieto it is neither, and each name finds
   records the other misses. Of the four deaths dated 1895, the period name
   finds one and the modern name the other three; that one is a second index
   of the target's death. With the year unqualified, 9 of the period name's 34
   are not in the modern set. They are people named on 8 records, and 8 of the
   9 are relatives (spouse, father, mother) named on someone else's death. One
   of the 8 records is the target's second index, and two were checked by hand.
   Alessandro Mancini's death of 13 Jun 1887 is indexed twice, and a search
   for it by name finds one copy under each name: the modern town finds
   `QP51-9757` and the period name `78VY-GVN2` (measured 2026-11-03,
   `npx tsx dev/try-record-search.ts Mancini Alessandro --collection 2043538
   --type death --death-year 1887 --death-place "Orvieto, Terni, Umbria,
   Italy"`, and the same with the period name).
   Domenica Ciaccio's of 5 Jan 1867 is indexed once, as "Orvieto, Perugia,
   Umbria" (`78VB-3B6Z`): the period name finds it and the modern town does not
   (measured 2026-11-03, `npx tsx dev/try-record-search.ts Ciaccio Domenica
   --collection 2043538 --type death --death-year 1867 --death-place "Orvieto,
   Terni, Umbria, Italy"`, and the same with the period name). In Echaporã,
   with the year exact, the two names return the same set.
2. **`*PlaceExact` changes the counts in every case and the answer in two.**
   In Rieti and Denver the direction holds. In Orvieto it empties the modern
   town. With the year exact, the three deaths the modern name finds are
   indexed to the province, "Terni, Umbria, Italy", and only the province name
   finds them exactly. In Echaporã, year exact, the exact period name returns 7
   records the modern name does not, and the place text of every one names
   another town (Porangaba, Palmital, Garça; the probe prints each id with its
   place text): "Bela Vista" is the name of more than one place. The two
   records whose text reads "Bela Vista" are found by both names.
3. **Outside Italy: yes in the United States, no in Brazil.** Denver behaves
   like Rieti: the period name misses records the modern name finds. In
   Echaporã the rename hides no record of the renamed place.

**Not measured:** more than these four collections; Echaporã with the year
unqualified, whose sets run past the probe's read limit; the 5 Orvieto
period-only records not checked by hand.

**So the tool searches every name the place has had, and merges the records
(lead's ruling, 2026-11-05).** Neither name alone is safe, so the
choice is not the agent's to get right: the locality guide is right to hand it
the period name, and a prompt rule to search the modern one instead would lose
Orvieto's period-only records. A rewrite to the modern name fails the same way.
The union is the only shape that lost no record either name found in the four
cases above, and done in the tool it needs no agent rule.

- **Which names.** The typed place is resolved once to its FamilySearch place
  (`placeSearchNames`, `src/utils/place-resolver.ts`) and searched under the
  typed text, the modern representation (open-ended, latest start year), with
  `*PlaceExact` the modern representation's parent (never a country, which
  would turn an exact search of a state into one of the whole country), and
  then every other
  representation, most recent first. At most 8 names. The typed text is always
  searched, so the merged set is never smaller than the old single search.
  Under `*PlaceExact` the parent is there because the modern town can miss
  records indexed to its province (Orvieto's three 1895 deaths are found exactly
  only as "Terni, Umbria, Italy").
- **When it does not expand.** A country-only place, a place whose name matches
  more than one FamilySearch place (the resolver never picks among them), a
  place with one name (however the typed text spells it; under `*PlaceExact` its
  parent is still added), and any failed lookup all search the typed text alone,
  as before. FamilySearch search takes place text, not a place ID, so an expanded
  name shared by another town ("Bela Vista") can still bring that town's records
  in. They are candidates like any other hit, judged by ranking and the agent.
- **Several place fields** search every combination of their names, at most 12
  searches; past that the longest list loses names from its end.
- **Merging.** The searches' rows are interleaved by each search's own rank,
  typed search first in each round, and de-duplicated by record. A further
  name's failed search is reported in `placeExpansion` and the merge goes on; the
  typed search failing fails the call as before. But when every name that was
  searched found nothing and some name could not be searched, the call fails as
  a transient error rather than reporting 0: the unsearched name could hold the
  record, and a nil feeds a negative log entry. A further name's searches stop at
  30 seconds after the first search began: no request starts with less than 3
  seconds left, and each one is given only the time left as its timeout (its
  retries can still run a little past). What a stopped name read is kept and the
  stop is reported as its error. This keeps the fan-out well inside Cowork's
  60-second abort with ranking still to come; nothing bounds a slow ranking. Every place lookup goes through
  the resolver's in-process caches, so a repeated place costs no lookup.
- **Cost.** A place with N names is N searches (Rieti: 6). Measured live
  2026-11-09: the Rieti, Orvieto and Denver calls below took 2 to 3 seconds
  unranked, and the ranked Rieti call 6 seconds for an 81-record pool. With a
  subject, at most 300 merged rows (taken in merged order, so every name's best
  rows are in it) are staged and ranked; `placeExpansion.rankedPoolCapped` says
  when the list was longer. On a
  hosted server that sets `GENEALOGY_FS_CALLS_PER_MINUTE`, each search counts
  against the budget.

Verified live 2026-11-09 with `dev/try-record-search.ts --summary` (each probe
row above measures FamilySearch itself, and the probe now passes
`expandPlaces: false`, so it still does): the Rieti call with the period name
returns `Q2HC-CWMP` (6 names; 33 under the period name, 443 under the modern);
Orvieto with the period name and `--count 100` returns both `QP8Z-23J8` and
`78VB-CYMM` (4 names, 122 records merged); Denver with the period name returns
`KNQW-5GS`, and with `--marriage-place-exact` the parent "Colorado, United
States" makes `totalMatches` 83, the statewide figure, against 26 for the modern
town alone.

### Family member fields

| Field | Type | Description |
|-------|------|-------------|
| `spouseGivenName` | string | Spouse's given name. |
| `spouseSurname` | string | Spouse's family name. |
| `spouseGivenNameExact` | boolean | Strict match on the spouse's given name. |
| `spouseSurnameExact` | boolean | Strict match on the spouse's family name. |
| `fatherGivenName` | string | Father's given name. |
| `fatherSurname` | string | Father's family name. |
| `fatherGivenNameExact` | boolean | Strict match on the father's given name. |
| `fatherSurnameExact` | boolean | Strict match on the father's family name. |
| `motherGivenName` | string | Mother's given name. |
| `motherSurname` | string | Mother's family name. |
| `motherGivenNameExact` | boolean | Strict match on the mother's given name. |
| `motherSurnameExact` | boolean | Strict match on the mother's family name. |
| `parentGivenName` | string | Parent's given name when sex unknown. |
| `parentSurname` | string | Parent's family name when sex unknown. |
| `parentGivenNameExact` | boolean | Strict match on the parent's given name. |
| `parentSurnameExact` | boolean | Strict match on the parent's family name. |
| `otherGivenName` | string | A given name appearing alongside the searched person, of unknown relationship. |
| `otherSurname` | string | A family name appearing alongside the searched person, of unknown relationship. |
| `otherGivenNameExact` | boolean | Strict match on the other given name. |
| `otherSurnameExact` | boolean | Strict match on the other family name. |

**A relative name does not require the relative to be present.** Left
unqualified, these fields keep records that match, keep records where
that relative was never indexed, and drop records naming a *different*
relative. That is deliberate — absence in an index is not disconfirming,
and sparse entries frequently omit parents — but it means a
father-anchored hit may contain no father at all. Setting the
corresponding `*Exact` requires the relative to be present and match,
which drops the silent records along with variant forms the unqualified
search did reach. Measured
figures are under "What `.exact=on` actually does" in the API reference.

`other*` is for cases where the caller knows two names appear
together in a record but doesn't know the formal relationship.

### Record-source fields

| Field | Type | Description |
|-------|------|-------------|
| `collectionId` | string | A FamilySearch collection ID — the `id` string returned by the `collections_search` tool (e.g., `"1743384"`). |
| `imageGroupNumber` | string | Image group number of a specific digitized volume (e.g., `"004010852"`). Also accepts split DGS format (e.g., `"004010852_001_M9QY-X6Y"`). Use the `volume_search` tool first to find the image group number. |
| `batchNumber` | string | IGI batch number (e.g., `"M01048-5"`) — the extraction batch behind a legacy parish register. Sent as `q.batchNumber`. **Obtained from the `batchNumber` field on a previous result** (see the response section); before that field existed there was no way to get one, which is why the strategy was documented on five surfaces and executable on none. A very strong filter and the canonical way to enumerate one parish: send it ALONE and it returns that batch's records, and adding a name searches within the batch. It satisfies the anchor rule by itself — combining it with `recordCountry` or `recordSubdivision` is rejected by `validateInput`, because a country that does not match the batch silently returns 0 (shape carries no country information, so there is nothing to guess it from). A nonexistent batch returns 0 rather than being ignored, so a nil means the batch is wrong, not that the parish is empty. Paging stops at `offset + count = 4999`, so a batch bigger than that cannot be walked end to end — partition it with `surname`, not by paging deeper. Shape varies: a batch may lead with a digit or with a letter, and may carry a trailing `-digit`. Attested live: `B01883-5`, `M01048-5`, and the all-numeric `8317102`. `C050761` appears in older documentation as a letter + 6 digits example and is not attested here; the tool validates nothing, so this list bounds the evidence, not the input. Always pass it as a quoted string, keeping any leading zeros; pass it exactly as the source gives it, do not reject or reformat one on shape, and treat no shape rule here as exhaustive. |
| `recordCountry` | string | Country where the record was created (e.g., `"United States"`, `"England"`). |
| `recordSubdivision` | string | State or province within the country (e.g., `"Alabama"`). Requires `recordCountry`. |
| `recordType` | `"birth"` \| `"marriage"` \| `"death"` \| `"census"` \| `"immigration"` \| `"military"` \| `"probate"` \| `"other"`, or a plan item's `"vital_record"` \| `"church"` \| `"cemetery"` \| `"land"` \| `"court"` \| `"tax"` | Type of record. The plan-item values let a search built from a plan item pass its `record_type` as is, and search the upstream types its records are indexed under: `land` sends `"other"`; `tax` `"other"` and `"census"`; `court` `"other"` and `"probate"`; `vital_record` and `church` `"birth"`, `"marriage"` and `"death"`; `cemetery` `"death"`. Measured by `dev/probe-record-type-aliases.ts`: a recordType facet over every collection whose title names the type puts land at 86% other, tax at 90% other and 9% census, court at 54% other and 9% probate, vital and church records in birth, marriage and death, and cemetery records in death. Land leaves out military: its bounty-land files are military-typed, but so are the draft cards. Several types send `f.recordType` once each, which FamilySearch ORs (the totals sum; `0,1`, `0 OR 1` and `0|1` are refused). |
| `maritalStatus` | `"Married"` \| `"Single"` \| `"Divorced"` \| `"Widowed"` | Marital status. Case-sensitive. Many records leave this field blank, so filtering on it excludes records where the field is unfilled. |
| `isPrincipal` | boolean | Filters by the searched person's role inside each record. `true` returns only records where the matched person is the **principal subject** of the record (e.g., the bride or groom on a marriage certificate, the deceased on a death certificate, the child on a birth certificate). `false` returns only records where the matched person is named but is **not** the principal (e.g., listed as a parent on a child's birth certificate, as a spouse on a death certificate, as a witness on a marriage). When the parameter is **omitted**, both principal and non-principal mentions are returned (the broadest set). |

**What `isPrincipal` actually does (background for the LLM caller):**
Every FamilySearch persona record (one indexed row from one historical
document) has exactly one *principal* person — the main subject the
record is about — and zero or more *non-principal* people mentioned
alongside (parents on a birth record, witnesses on a marriage, surviving
relatives on a death record). The search engine matches the name query
against *any* person in *any* record — both principals and
non-principals. `isPrincipal` then filters that match set:

- `isPrincipal=true` → only records where the matched person is the
  main subject. Use when building a profile of the person directly:
  *"find John Smith's own birth, marriage, death records."*
- `isPrincipal=false` → only records where the matched person is
  mentioned but isn't the main subject. Use to discover collateral
  relatives: *"find records that name John Smith as a parent, spouse,
  or witness"* — the principals of the returned records will be his
  children, his spouse, etc.
- Omitted → both. The broadest set, ranked by match quality.

Pick by intent rather than defaulting to omission. Records **about** a
person take `true`; finding a relative **through** a person takes
`false`. Omission is the right choice only when the caller genuinely
wants both roles — it is the broadest set, not the safest default, and
recommending it is what kept the `false` pivot invisible.

Both branches were verified live against collection 2177294 to partition
the same match set: the `true` and `false` totals sum exactly to the
omitted total, so neither role is being ignored upstream. `true` is by
far the heavier filter, and the ratio is collection-specific, so treat
the direction as the finding rather than any percentage. An earlier
figure circulated for this parameter came from a probe that sent
`q.isPrincipal=on`; the tool sends `true`/`false`, so that probe never
exercised the `false` branch at all.

How `false` differs from the relative-name anchors:
`fatherGivenName`/`spouseGivenName` match on the target's indexed
relative fields, so a record that leaves those blank is not narrowed
by them. `false` matches on the *known* person's own persona;
`record_read` on a hit then gives the record's persons and
relationships. Which route is better when the target has no name yet is
not measured — `search-strategy-levers.md` prescribes clearing the
principal name and filling the parent fields for exactly that case — so
name the difference rather than calling either the only route. The
`manoel-oliveira-daughter` fixture takes the `false` route and then
reads the record.

### Pagination

| Field | Type | Description |
|-------|------|-------------|
| `count` | number | Results per call. Max 100. **Default 50 when `subjectId` is supplied, 20 otherwise.** The default is coupled to ranking on purpose: a deep pool is worth fetching only because every row comes back scored and ordered. Fetching 50 without ranking hands the model 50 raw stubs to triage, which is the cost this default exists to avoid. Ranking does not CUT the pool host-side, so `count` is what bounds the response. Under a place expansion (see "Life event fields") ranking scores the whole merged pool and the response is then cut to `count` — the one case where the tool cuts after ranking. |

**Paging a place expansion.** `count` and `offset` page the one merged list,
never the individual searches. Each search is read from offset 0 to
`offset + count`, in requests of at most 100 rows, and the merged list is cut to
`[offset, offset + count)`. Interleaving a deeper read only appends to the list,
so unranked pages concatenate to it with no gap and no repeat — as long as every
name reads the same rows on every page. If a name times out or fails on one page
but not on the next, the merged list differs between the two pages, so a record
can be skipped or repeated; `placeExpansion.searches[].error` shows when that
happened. A ranked expansion
(one with a `subjectId`) refuses `offset` above 0, because each page would re-rank
a deeper pool and could skip a record that outranks the rows already shown; raise
`count` instead. Its `hasMore` is computed as for any expansion, so it is true
whenever rows exist past the ones shown, and it says only that: the way to them
is a larger `count`, as the refusal of `offset` says. Its `ranked` summary is
rewritten to describe the page shown: `returnedCount` and `relativeTermNote` count
the rows shown, and the no-match advice says to raise `count` rather than page
deeper. Because each page
re-reads from 0, a deep page costs more requests: when the searches times the
pages per search would pass 24 requests, the call is refused with an error that
says to narrow the query. It is refused rather than narrowed to the typed place,
because switching from the merged list to another ordering mid-paging would skip
every record between the two. `survey-surname` (`count: 100`) stops when
`totalMatches` passes 600, but under an expansion that is the largest single
search's total while it pages the merged list, which can be longer: for a place
with 4 names the page at offset 600 needs 28 requests and is refused partway
through the survey, with the error telling it to narrow the query. The US
places counted had 1 to 3 names (Shelby 1, Denver 2, Boston 3); with 3 the
refusal comes once the merged list passes 800 rows, with 2 once it passes 1200.

### A birth range may not exclude a candidate already found

A call with `projectPath` and a birth range (`birthYearFrom`, `birthYearTo` or
both) is refused, before any request, when the range excludes the birth year of
a **candidate** an earlier search for the same subject returned, and the call
is one the candidate binds. The subject is the call's `subjectId`, or, when it
names none, as below:

- a call with no given name of its own that names a parent (`fatherGivenName`,
  `fatherSurname`, `motherGivenName`, `motherSurname`, `parentGivenName` or
  `parentSurname`, not blank) is a search for the subject's child and is not
  judged. A spouse's or a household member's name (`spouseGivenName`,
  `otherGivenName`) is still a search for the subject;
- a call whose `givenName` or `givenNameAlt` matches one of the given names the
  project tree holds for `subjectId` (every word of every `names[].given`,
  alternates included), matched as below, or that has no given name, is judged
  against every candidate;
- a call under another given name is judged only against the candidates whose
  first given name it searches, so on a tree that holds only "Ann" a search for
  "Antoine" or "Antoinette" is refused by an Antoine and a search for "Margaret"
  is not.

An initial in the subject's tree name (a one-letter word) matches only an
initial: with "Hannah E" in the tree, "E" is a search for her and "Edwin" is
not. A subject the tree does not hold, or holds with no given name, allows the
call.

**A call with no `subjectId`** that has a `givenName` or `givenNameAlt` is
judged for each subject in `project.subject_person_ids` one of whose tree birth
years (the first year of each of the tree's birth-like facts: `Birth`,
`Christening`, `Baptism` and the rest of `BIRTHLIKE_FACT_TYPES`) its range
includes. Its given name then binds it to that subject's candidates exactly as
under the subject's id (the two bullets above), so on a tree holding only "Ann"
an "Antoine" search is refused by an Antoine and a "Margaret" search is not.
Leaving the id off would otherwise let the same range through unjudged: in a run
of `ut_search_records_035` at `4e25a70` every search went without `subjectId`,
and an "Ann" search for 1848–1858 ran and came back nil. The birth year is what
tells the subject from a daughter named for her: a search for Hannah born
1878–1884 leaves out her mother's 1857 and is not judged as a search for the
mother. A call with no given name (a surname sweep), or for a subject the tree
gives no birth year, is not judged. The refusal adds that the call named no
`subjectId` and that its range includes that subject's tree birth year.

A candidate is a row of a logged `record_search` sidecar
(`results/<log_id>.json`, reached through a `log` entry's `results_ref`) where:

- the sidecar's echoed `payload.query.subjectId` is this call's `subjectId`, and
  that query was a search for the subject by its `givenName` or `givenNameAlt`.
  A logged search with no given name (a surname sweep of households) or one for
  a relative made under the subject's id finds no candidates;
- the `log` entry's `outcome` is not `negative`. A search logged negative
  returned rows the researcher already judged were not the subject;
- the page holds 1 to `CANDIDATE_PAGE_MAX` (5) rows, and the search's
  `totalMatches` (the page's row count when absent) is also at most 5. A short
  result is a candidate list; a longer one, or a short page of a longer one, is
  a pool, and narrowing a pool with a birth range stays allowed;
- the row's first given name matches that search's `givenName` or
  `givenNameAlt` (a wildcard pattern by wildcard, otherwise by prefix or a
  Dice coefficient of at least 0.66);
- the row has a birth year (the first year in its `birthDate`);
- the record is not listed in one of the subject's `namesakes[].record_ids`,
  and the row's own entry in it is not rejected for the subject
  (`rejected_links`) or linked `confident`, and not superseded, to another
  person (`person_evidence`). The row's own entry is the persona (by
  `record_persona_id`, else by `record_role`) whose extracted `name` assertion
  has the row's first given name, so a confident link of a child of the
  candidate's household to another tree person does not release her; when no
  extracted entry carries her name, a link of any assertion of the record
  counts.

The error names each excluded candidate, its record, birth year and log entry,
and says to search again with no birth range or one that includes those years.
Either is always accepted, so the rule never blocks a search, only the range.
A `research.json` or `tree.gedcomx.json` that cannot be read allows the call;
a sidecar that cannot be read is skipped and the others are judged.

**A namesake row may not drop a candidate either.** `research_append` refuses a
`namesakes` append or update whose `record_ids` name a candidate of the row's
`person_id` (the definition above, judged against the project as it stood
before the call), unless something besides the birth year separates them: the
candidate's `birthDate` is a full day-month-year date; its `birthPlace` names
another country, US state or Canadian province than the person's tree birth;
the project links the person `probable` or `confident`, not superseded, in an
entry of their own, to another record of the candidate's own collection (the
`collectionId` a logged search's row gives it: the person found elsewhere in the
same record set); or the candidate's own staged record (`gedcomx`, `primaryId`)
names a parent of the candidate whose given name is not the same as, a match
for, or a variant or nickname of (`givenNamesRelated`) the person's tree parent
of the same role. Roles are compared by `gender`: a record parent is read only
against the tree parents of its gender (any, when either side gives none), and
one whose role the tree holds no parent in rules nothing out, so a record naming
the tree father Job and a mother Bridget the tree does not hold is still
refused. A link to a record of another collection says nothing about who the
candidate was; nor does a link whose `record_role` names the person as a parent,
informant, witness, godparent or sponsor of someone else's record
(`/^(father|mother|parent|informant|witness|godparent|sponsor)/`, lower-cased;
`grandmother` and `head_of_household` are entries of the person's own). A census
entry as the head's parent or parent-in-law is her own: a numbered parent
relation (`/^(father|mother|parent)(_in_law)?_\d+$/`, as the extractor writes a
stated "Mother" or "Father-in-law", `mother_1`, `father_in_law_1`) counts on a
record that also lists a head (a `record_role` starting `head`), and on a record
with no head, such as a probate's stated `father_1`, stays a parent's role;
`father_of_head` and the other `_of_` roles stay a parent's everywhere. And one
no logged search returned has no collection to compare. A record a row named before the call is no candidate, so a
standing row is never refused (`research-append-tool-spec.md`, the namesake
candidate row). A namesake is what releases a candidate from the range refusal,
so without this the same write that drops her would also let the next tight
range through.

In a reported research session `log_099` returned an 1870 household
headed by Antoine Tyler, born 1833; the next search for the subject, born about
1853, kept birth 1848–1858, came back nil, and the nil was reported as a
finding. The search-records agent body forbade it and the agent still did it in
4 of 5 runs of `ut_search_records_035` (2026-11-23); the rule is decidable from
the project's own files, so the tool enforces it (ADR-0011). With the range
refused, the agent recorded Antoine as the subject's namesake on her birth year
in 3 of 3 runs (2026-11-25), so the namesake rule followed. The eval mock runs
the same compiled `candidateExclusionRefusal` and logs a refused call as
`matched.kind: "candidate_excluded_refused"`; `research_append` runs for real in
the mock, so the namesake rule needs no mirror.

**Corpus refusal measurement (ADR-0011).** Measured on 2026-11-26 over the run
logs and scenarios at `46e26c861` (503 run-log files, 238 scenarios),
with the no-`subjectId`, same-role parent, own-entry role and
own-entry release rules in place, by `npx tsx dev/measure-candidate-exclusions.ts
--list` (from `packages/engine/mcp-server`), which runs `excludedCandidates` and
`namesakeCandidateRefusals` on a temporary project rebuilt for each call: the
starting state plus every `record_search` and `namesakes` row the run had
logged by then.

- **Ranges.** Of 497 `record_search` calls in the committed unit and e2e run
  logs with a `subjectId`, a `projectPath` and a birth range, it refuses **1**.
  In `hannah-earnest-children` (run 2026-11-24_05-04-48), a search for Hannah
  Grice with birth 1857 only, after the run had logged two Hannah Ernest
  records born 1856: the intended shape, since each record was still a logged
  candidate and widening the range by its years leaves the search the run
  needed. (At `9531a7ac7` it was 2 of 738; the other, a `ut_search_records_020`
  Job Purnell search after a logged Job baptised in 1821, was in a run log
  later replaced by a run that does not make that call.)
- **Calls with no `subjectId`.** Of 785 calls with a `projectPath` and a birth
  range but no `subjectId`, it refuses **0**.
- **Namesake rows.** Of 86 `namesakes` appends and updates, it refuses **7**.
  `thomas-hanrahan-marriage` (run 2026-11-09_12-14-54), 1: a row for the subject
  (b. about 1840) naming a Thomas Hanrahan the run's own search for him had
  returned, born 1825 by an 1865 census age, whose notes give the birth year as
  the only ground; the shape the rule refuses, accepted. `ut_search_records_038`
  (run 2026-11-25_18-48-08), 2: John Hansen b. 1871 and John Smith b. 1880 for a
  subject b. about 1858, ruled out on the birth year and a wife's name the
  documents cannot compare; refused as intended. `ut_search_records_032`, 4
  (four runs): Patrick Flynn rows ruled out because his marriage record names
  his father Michael and the tree's is Thomas. **These four are the replay's
  limit, not refusals:** it rebuilds each sidecar from the agent-visible
  response, which carries no `gedcomx`, so it cannot see the parents; run
  through the rule against the real staged fixture
  (`record-search-flynn-1870-marriages-other-parents`), both Flynn records are
  allowed. Links come from the starting research only, so a row a later link in
  the same run would release counts as refused; none of the seven has one.
- **Candidates.** Over the same corpus the guard holds 22 candidates (each
  scenario, and each e2e run's final reconstructed state); 4 would refuse a
  search for the subject under the subject's own birth year ±5: Antoine Tyler
  (the case above), the 1825 Thomas Hanrahan and 1861 Thomas Hanshan on one
  two-row page in `thomas-hanrahan-marriage` (subject b. 1840), and "S W
  Spriggs" b. 1870 in `spriggs-parents-1898`, on a three-row page the run
  logged `positive` for another row. Those three are accepted: widening the
  range satisfies the refusal.

Each condition was added because a version without it refused correct calls,
read individually. Without the subject-name condition the rule refused 13 calls
at `499f656be`, 11 of them wrong: in `spriggs-parents-1898`, 8 calls, seven searches for the
subject Reuben and one for a John Spriggs, all blocked by three adult household
heads a surname-only search under Reuben's id had returned; in
`hannah-earnest-children`, three searches for the subject Hannah's father
Joseph, blocked by Hannah's own candidate and by her husband Edwin Grice, whom
an Edwin search under her id had made a candidate for her. Without the child
rule, once that run's 2026-11-24 log landed, it refused 16 of 738, 14 of them
the run's searches for Hannah's children (no given name, a parent's name, births
from 1877 or 1886 to 1900) asked to widen to her own 1856. Without the birthplace
exception the namesake rule refused 4 of 99 rows, the other three the same row
in three runs of `ut_search_records_016`: a Sarah Price ruled out on an indexed
New York birthplace against the subject's Wisconsin birth. Without the tree-birth-year
condition on a call with no `subjectId` (then gated on the subject's given name),
it refused 5 of 798 at `b2f1fd886`, all wrong: one `hannah-earnest-children`
run's (2026-10-21_06-52-59) searches for the subject's daughter Hannah Grice,
born about 1881, under ranges from 1878 or 1881 to 1882 or 1884, each blocked by
the mother's own 1858 candidate.

Its limits: 1,240 logged e2e and unit `record_search` ops could not be paired
with the call that staged them (most from e2e run logs whose captures are
stripped after 14 days), so the e2e count is a lower bound; rows are the page
the run log kept, not the sidecar; and an e2e call is judged against the
fixture's starting tree. These are eval-corpus counts, not production.

### Rows at or below the matcher floor are slimmed (experiment)

A ranked row whose unrounded `matchScore` is at or below
`ranked.realNegativeFloor` (`FAMILYSEARCH_FLOORS.realNegative` when absent) keeps
only `recordId`, `recordArk`, `personName`, `role`, `birthDate`, `birthPlace`,
`events`, `relativeTerms`, `batchNumber`, `collectionId`, `matchRank`,
`searchRank`, `matchScore` and `attachedTo*` when true. No row is dropped. A row
whose `matchScore` is `null` is never slimmed. The staged sidecar is unchanged.

### The response is re-ordered; the staged sidecar is not

When a search ranks, `results` comes back **annotated in place** — each row
carries `matchRank`, `searchRank`, `matchScore`, and where available
`candidateFactCount`, `birthYearConflict` with `birthYearGap` when the
birth years differ by more than two, `surnameNotOnSubject` with
`candidateSurname` when the surname is none the project gives the subject, and
the `attachedTo*` flags (only when true; `ranked.attachmentsChecked` is `false`
when they could not be checked) — and the
list is ordered **best first**. `ranked` carries metadata only (plus
`subjectTooThin: true` and its `subjectTooThinNote` when the subject lacks both a
narrow date and a named relative — see `rank-search-matches-tool-spec.md` §
`subjectTooThin` — and `surnameNote` when a row carries `surnameNotOnSubject`,
§ `surnameNotOnSubject`); it has
no row list of its own. There is one set of rows, never two.

`searchRank` is what keeps that re-ordering **auditable rather than lossy**.
Sorting by match score discards FamilySearch's own ordering, so without the
original position recorded on each row it would be unrecoverable from the
response.

**The staged sidecar keeps FamilySearch's search order and is NOT re-sorted.**
It is an audit record of what the repository returned, and re-sorting an audit
trail by a score computed afterwards is the thing to regret later. This is a
real divergence, not a theoretical one: the sidecar is written *before* ranking
runs, so the response and the sidecar genuinely differ in order. A reader
comparing the two should expect that — the sidecar answers "what did
FamilySearch return, and in what order", the response answers "which of these
best matches this subject".

A row the ranker did not score keeps its search position, gains no score fields,
and sorts after every scored row. It is never dropped.

**Under a place expansion with a subject**, the sidecar holds the whole merged
pool, in interleave order, because the ranker scores what is staged; the response
is the best `count` rows of the ranked pool. So there an unscored row, sorting
last, can fall past the page; it stays in the sidecar. The sidecar's `returned`
is the page shown, which is what `research_log_append` fills `resultsExamined`
from. Without a subject the sidecar holds the page shown, as before, and only
the page is standardized: the standardizer resolves at most 100 distinct places
per call, and must not spend them on merged rows nobody sees.

| `offset` | number | Pagination offset. Default 0. The combined value `offset + count` must be at most 4999. |

### Examples

Specific person:
```json
{
  "surname": "Lincoln",
  "givenName": "Abraham",
  "birthYearFrom": 1809,
  "birthYearTo": 1809,
  "birthPlace": "Kentucky"
}
```

Marriage records in a specific collection:
```json
{
  "surname": "Smith",
  "givenName": "John",
  "collectionId": "1743384",
  "marriageYearFrom": 1850,
  "marriageYearTo": 1859,
  "isPrincipal": true
}
```

Maiden + married name (UNION):
```json
{
  "givenName": "Mary",
  "surname": "Lincoln",
  "surnameAlt": "Todd"
}
```

The tool auto-pairs alt names — supplying just `surnameAlt: "Todd"` is
enough; the tool fills `givenNameAlt = "Mary"` (copied from
`givenName`) before sending so the API receives a complete alternate-name
pair. Same in reverse if `givenNameAlt` is set without `surnameAlt`.
See *Alt-name handling* under *FamilySearch API Reference* for the
wire-level mechanics.

Country-scoped death-year range:
```json
{
  "surname": "Smith",
  "recordCountry": "United States",
  "recordType": "death",
  "deathYearFrom": 1900,
  "deathYearTo": 1920
}
```

Strict surname + birth-place match:
```json
{
  "surname": "Smyth",
  "surnameExact": true,
  "birthPlace": "Hodgenville, Kentucky",
  "birthPlaceExact": true
}
```

---

## Output

| Field | Type | Description |
|-------|------|-------------|
| `query` | object \| undefined | Echo of the input fields the caller supplied. **Absent from a staged answer:** the staged file keeps it, and `research_log_append` reads it there. An answer that staged nothing (no `projectPath`, or `staged: null`) keeps it, since it is then the only copy. |
| `totalMatches` | number | Total records matching the query in the corpus. Under a place expansion, the largest single search's total: a lower bound on the merged set, since the searches overlap and a sum would overcount. With `*PlaceExact` the modern parent's search can make it much wider than the town (Denver: 83 statewide against 26). |
| `paginationCappedAt` | number \| undefined | The hard limit on how many results are reachable through pagination (4999). **In the staged file only;** every answer drops it, since it never changes and the `offset` input states the limit (`offset + count` at most 4999). |
| `returned` | number | Number of results in this response (≤ `count`). Under a place expansion it is the page shown even when the staged sidecar holds the larger ranked pool; `staged.returnedCount` says the same. |
| `offset` | number | Echo of the input offset (0 if not supplied). Under a place expansion it is an offset into the merged list. |
| `hasMore` | boolean | `true` when more pages are available (the response includes a `links.next`). Under a place expansion, when any search has rows past `offset + count` or the merged list, after mapping, runs past the page. |
| `placeExpansion` | object \| undefined | Present **only** when a place field was searched under more than one name: `searches[]` (each search's `places`, `totalMatches`, rows `returned`, and an `error` if it failed), `mergedCount` (records in the merged list read), `truncated` when names were left out to stay within 12 searches, `rankedPoolCapped` when only the first 300 merged rows were staged and ranked, and a one-sentence `note`. **Serialized before `results`**; staged with the response, since it records what was searched. See "Life event fields". |
| `rankingSkipped` | string \| undefined | Present **only** when `projectPath` was supplied and `subjectId` was not. Names the two features that therefore did not run, and how to get them. **Serialized before `results`** — see below. |
| `unloggedSearches` | string \| undefined | Present **only** when this project holds staged search responses **this tool made** with no `research.json` log entry. A `record_search` is never told about a `fulltext_search` file, nor the reverse, so one agent is not asked to log another agent's searches. Advisory — the search still succeeded and nothing is refused. **Serialized before `results`** — see below. |
| `logId` | string \| undefined | The research-log entry this tool wrote for a nil search. Present **only** when `projectPath` was supplied **and `totalMatches` is 0** — not merely when `results` is empty, which is the post-`mapEntry` set. **Serialized before `results`.** See "Nil log write". |
| `planRationale` / `escalationDue` | string \| undefined | Returned alongside `logId` when the log write produces them, so everything the agent needs at the moment of a nil arrives in one response. **Serialized before `results`.** |
| `validationWarnings` | string[] \| undefined | The log write's own warnings. **Serialized before `results`.** |
| `nilLogRefused` | string[] \| undefined | Returned **instead of** `logId` when the log tool refused the write. The SEARCH still succeeded — this is not a failure. **Serialized before `results`.** |
| `planItemIdIgnored` | string \| undefined | Present **only** when `planItemId` was supplied with no `projectPath`. There is no project to write to, so nothing was logged and the plan item reached no entry. The same note `build_external_search_url` gives for the same mistake, from the one constant both tools import. **Serialized before `results`.** |
| `results` | RecordSearchResult[] | Always present. FamilySearch's own search order (under a place expansion, the merged order), or best first with score fields when ranking ran — one row list, never two; see "The response is re-ordered; the staged sidecar is not". |
| `collections` | object \| undefined | `collectionId` → collection title for every collection in `results`, hoisted off the rows by the compaction every answer gets (see the `gedcomx` row of `RecordSearchResult`). Absent when no row carries a title. |
| `jurisdictionHints` | object \| undefined | Present **only** on a marriage search that did not find the subject, made with both `projectPath` and `subjectId`. See below. |
| `surnameVariantHints` | object \| undefined | Present **only** on a search that did not identify the subject where a surname field ends in `-datter` or `-dotter`. Lists the abbreviated forms the index may hold. A nil search needs neither `projectPath` nor `subjectId`; a search that returned rows fires only through ranking's `subjectResolvable: false`, which needs both. **Serialized before `results`**; never staged. See below. |

### `unloggedSearches` and the nil log write — the log obligation, at the tool

A search whose results are never logged leaves no trace in `research.json`: the
nil results that prove a query shape fails, the candidates that were examined and
set aside, the raw response itself. `search-records/SKILL.md` says so plainly ("a
search without a log entry is a search that didn't happen"), but that sentence is
only read when the skill is invoked. One reported alpha-feedback session answered a research question
with 11 `record_search` calls, one skill invocation (`init-project`), and zero log
entries; 154 scored candidate rows reached `results/match-scores.jsonl` while
`log[]` stayed empty.

**`unloggedSearches` counts staged responses that no log entry accounts for.**
`stageSearchResults` writes `results/.staging/<uuid>.json` and
`research_log_append` unlinks it on finalize, so a surviving file is a candidate
unlogged search. It is only a candidate: `research_log_append` *warns* rather than
fails when a staging search tool logs `results_available > 0` with no
`stagedResultsRef`, so a logged search can leave its file behind for the full TTL.
Each staged file therefore consumes at most one such entry — same `tool`,
`performed` at or after the file's `retrieved` — and only unpaired files count.
Subtracting the two populations is wrong and was rejected: the unattached set also
contains searches made with no `projectPath` at all, which stage nothing, so
subtraction silently zeroes a real backlog.

The backlog is read **before** this call stages its own response. A count taken
after would include the search being answered and fire on the first search of every
session.

**It hands back refs, not a number.** The backlog exists because the session lost
track of its handles, so a note saying "pass the `staged.resultsRef` that search
returned" asks for something the agent no longer has. Its cheapest escape is then to
log without the ref and hand-transcribe `query` — an error-prone transcription, and
an entry of exactly the shape the pairing above tolerates, so the count would fall
to zero while the raw response was lost for good. Naming the refs makes the
obligation satisfiable from disk, and `research_log_append` fills `query` from the
staged payload verbatim. The note also tells the model to log each search as it
goes, matching `search-records/SKILL.md`'s rule against batching log calls.

**The nil log write is keyed on the UPSTREAM total**, not on `results.length`.
`results` is the post-`mapEntry` set, and `mapEntry` drops an entry with no
represented person or no `entry.id`, so a page whose entries all fail mapping
empties `results` while `totalMatches` is non-zero — and `staged` is null there too,
which reads as corroboration. The note fires only when `data.results` is also 0.
Ordering an `outcome: "negative"` entry for a query that has matches is the
asymmetric error: a missing entry loses evidence, a false negative *adds* a claim,
the log is append-only, and later reasoning leans hardest on negatives.

One path is deliberately left unverified: `offset` is validated against the 4999
pagination cap only, never against `totalMatches`, and no probe here records whether
FamilySearch answers an offset past the last page with an empty `entries` or an
error. Gating on `data.results` covers both readings, so the question does not need
settling for this note to be correct.

**The nil note's wording is load-bearing.** `negative` records what the search
returned, never that the record is absent — this spec's own consumers say so at
`packages/engine/plugin/agents/search-records.md` §"MCP tools and routing",
§"2. Construct the search query" and §"8. Handle nil results" — and the note reaches an agent that
by construction has read none of them.

Both are advisory: no deny, no error, no changed exit path. Both are withheld from
the staged payload, for the same reason `rankingSkipped` is — the sidecar records
what the search returned, not instructions to the model. Whether the advisory ever
becomes a refusal is an open question that wants the run-log rate first;
`docs/specs/schemas/ownership.json`'s `log` row records the plane claim and its
limits.

### `rankingSkipped` — saying so when no subject was named

Host-side ranking (`ranked`) and `jurisdictionHints` are both gated on
`subjectId`. When it is absent both silently do nothing: no error, no note,
nothing in the response or the run log to say a feature was bypassed.

Measured `subjectId` coverage across the six graded `jimmie-jewel-neal` runs is
**59 of 171 `record_search` calls (34.5%)** — by run, in order: 0%, 0%, 0%, 100%,
55%, 39%. `search-records/SKILL.md` already carries four "pass `subjectId`"
instructions, and the tool's own schema says *"supply it for any search where you
know which tree person you are looking for, which is nearly all of them"*. So the
answer is not a fifth instruction: this is the same decay curve that motivated
folding ranking into `record_search` in the first place, and a field re-delivered
on every call is immune to the compaction that erodes prose.

**The condition is `projectPath` present and `subjectId` absent — and nothing
else.** No tree read, no name/date matching, no attempt to judge whether the
search "looked like" it was about a tree person. That test is a heuristic, and
gating the signal on an unvalidated heuristic would bias the very coverage
measurement the signal exists to produce. A caller running a legitimate broad
survey gets one extra short field; whether a given omission was legitimate is
answered at analysis time from the args already in the run log. `make
e2e-compaction` is the corpus-scale version of that analysis, split by
compaction segment. `make e2e-ranked-reads` is the other half: it uses this
field as the analysis-time **control** the paragraph above describes,
excluding a `record_read` whose supplying search carried `rankingSkipped` —
that search had no ranking to ignore — and reporting the exclusion count
alongside the reads it did score.

Falsiness, not `=== undefined`, is the test on `subjectId`, because the ranking
gate is itself `input.subjectId &&`. Matching it exactly is what stops the field
claiming ranking was skipped when it ran, or the reverse.

#### Nil log write

A search that returns nothing writes its own research-log entry, through
`research_log_append`'s write path — the same refusals, the same project lock.
The tool takes two inputs for it: `planItemId` (null for an ad-hoc search) and
`note`, the reason for the search, known before it runs.

**Why the tool and not the agent.** A search WITH results stages its response,
and the log tool fills `query` from that staged payload, so the entry is what was
sent. A search with no results stages nothing, so before this the agent typed the
query in by hand and nothing could check it at the write. A gate run logged a
`collectionId` filter its search never sent, and only a unit validator saw it.
Writing the entry here makes a wrong query in a nil entry impossible, and saves
one call per nil.

**What is written.** `tool: "record_search"`, the call's own arguments as `query`
with plumbing stripped (`projectPath`, `subjectId`, `planItemId`, `note` are not
filters and never reach it), `outcome: "negative"`, `results_examined: 0`, the
agent's `note` as `notes` (repaired as any `notes` is, `research-log-editor-spec.md` §8),
and `written_by: "record_search"`.

**The after-the-result note is the tool's too.** A nil's `notes` is the agent's
pre-search note followed by the escalation text when the write produces one. The
agent writes none. Only escalation — no coverage or browse-only line. This is
computed from the log INCLUDING the entry being written, so it is applied between
the append and the validate, which is the only window where the entry's `notes`
can still change and still be what the schema checks and the file holds.

**A refused write does not fail the search.** The response carries
`nilLogRefused` with the log tool's errors and keeps its results. Usually this
is the pinned-nil rule, and the agent then logs that nil by hand batched with the
retry the message names. The other is the browse-only rule
(`research-log-editor-spec.md` §8.7): a search pinned to a collection with almost
no index is not logged as a negative at all, and the message sends the agent to
browse the page images. For that check the write takes the caller's catalog
loader (`RecordSearchOptions.loadCatalog`, bound in `server.ts`) under a shorter
catalog budget (`NIL_LOG_CATALOG_BUDGET_MS`), because it stacks on the search's
own time; when the catalog cannot be read the nil is logged and a warning says
the check did not run. A `no_project` refusal is relayed as a note.

**`planItemId` with no `projectPath` is answered, not dropped.** There is no
project to write to, so no entry is written and the plan item reaches none —
and because the search itself answers normally, nothing would otherwise say so.
The response carries `planItemIdIgnored`, the same note
`build_external_search_url` gives for the same mistake; both tools write through
`research_log_append`, so the one constant serves both. It is not returned
alongside `nilLogRefused`: there a write WAS attempted, and the refusal is the
thing to report.

**Re-logging is absorbed, a repeat search is not.** `research_log_append` returns
the existing entry with `alreadyLogged: true`, writing nothing, when an agent
re-logs a nil this tool already wrote — matched on the plan item and full query
equality against an entry carrying `written_by: "record_search"`. It never
applies to the tool's own write, so a genuine second search on the same query is
logged as the second event it is. The key is deliberately strict: a looser one
would swallow a different nil on the same plan item, and a swallowed negative is
the asymmetric error, where a duplicate is merely visible. The cost, stated: when
a hand-typed query differs from the tool's by even one key the dedupe misses and
a second entry lands.

#### Key order

`rankingSkipped` is emitted **before `results`** in the response object, and so
are `unloggedSearches`, `placeExpansion` and the nil log write's own keys —
`logId`, `planRationale`, `escalationDue`, `validationWarnings`, `nilLogRefused`,
`planItemIdIgnored`.
`results`
is by far the largest field, so anything serialized after it is the first thing any
size bound drops. The motivating evidence: across the 46 `record_search` calls in
`run-2026-07-31_13-02-13` the existing `ranked` **field** appears in the run log
**0 times**, though 18 of those calls supplied `subjectId` and **14 were actually
ranked** (the other 4 were nil searches, where staging returns `null` so the
`out.staged &&` half of the ranking gate never fires).

**The capture fix does not obviate this, though a first draft of this section
claimed it mostly did.** Key preservation only helps a capture that *has* keys. Of
the 1544 tool results in the six committed runs, **434 arrive as a plain string,
238 of them over the threshold** — for those `_summarize_response` applies only the
string bound, there is nothing to preserve, and position is fully decisive. A
further 11 hit `_RUNLOG_MAX_CHARS` and degrade to a head cut of the summary. So the
ordering matters for roughly 16% of captures, not the 0.7% that draft asserted.
`record_search` itself lands in the plain-string class whenever its response comes
back as the MCP over-limit error.

Two further consumers keep the ordering load-bearing regardless: the model's own
context window, and anything else that bounds this response without the harness's
key preservation. The Definition of Done requires the ordering in any case.

The capture side was widened in the same change
(`eval/harness/e2e/orchestrator.py::_summarize_tool_response` now summarizes by
key rather than head-truncating at 497 chars). Both halves are kept: the response
is read by more than one consumer, and only one of them was fixed.

That capture carries a hard invariant — **it never emits a shorter capture than
the old head-truncation would have.** A response that already fit is passed
through verbatim, and where a key-preserving summary comes out shorter than a
497-char prefix would (a long list of small items) the longer of the two is kept.
Both halves are needed: an unconditional summarize narrowed 91 of 284 real tool
results, because `_summarize_response` samples any list past three entries.

**The invariant is a LENGTH floor, not a content guarantee, and content loss does
happen.** Two mechanisms can drop something the old head cut kept while the floor
still holds: `_summarize_response` samples any list past three entries, and its
depth cap replaces anything nested past 8 levels with a `_truncated_for_depth`
marker. A verified instance, in `run-2026-07-31_13-02-13` — a 3928-char response
whose old 500-char capture contained `"type":"Birth","date":"08 Nov 1919"` and
whose new 2165-char capture does not, because that fact was the 4th entry of a
7-entry list. So the honest claim is "never emits a *shorter* capture", full stop.
Do not extend it to "captures everything it used to"; an earlier version of this
section asserted zero content loss and was wrong.

**Size cost.** Captured response text grows **2.16x** across the 1544 tool results
in the six committed runs. `run-<ts>.json` is committed to git, so that is the
price of the change, stated rather than discovered later.

That 2.16x is the whole cost. `_summarize_tool_response` has exactly one caller —
`tool_calls[].response_summary`. It had a second until the run-log-retention
change, which rendered the
tool-call `args` into `run-<ts>.transcript.md`; that change removed both the transcript
and that call site, so no other artifact grows.

**`response_summary` now has two shapes.** Under the verbatim threshold it keeps
the raw MCP envelope, in which the tool's document is an escaped string; over it,
the document is unwrapped into real JSON keys. Consequences, and the reason
`docs/specs/e2e-test-spec.md` §15 ("Evidence to read, in order", step 4) carries a
matching caveat: **741 of the 1544 captures (48%) differ from what the old code
produced**, so the first run after this lands shows a changed `response_summary` on
half of all calls against every earlier baseline — which that spec's triage rule
would otherwise read as an agent regression. And grepping a *quoted* key misses the
escaped form, while grepping the bare name over-matches agent prose (`ranked`
appears 4 times in `run-2026-07-31_13-02-13` as narrative text and a `Grep`
pattern, against 0 occurrences of the actual field). Neither form is reliable
alone.

#### What this does not do

`rankingSkipped` is a nudge, not a structural anchor — it neither rejects the
call nor blocks a downstream step. Unit tests prove the field is emitted; **they
prove nothing about whether coverage rises.** The only signal for that is the
next live `make e2e-run TEST=jimmie-jewel-neal`, and the number to compare is
coverage %, not "the field appears".

### `jurisdictionHints` — where else to look when a marriage search does not find the subject

A marriage is filed where the wedding happened, not where the couple later
lived, and a couple usually married **before** they migrated. So a nil marriage
search in one jurisdiction is a prompt to try the couple's *earlier* places, not
a finding that no record exists.

The tool computes those places itself rather than relying on the caller to
remember the rule. This is the same reasoning as host-side ranking: a documented
step decays under compaction, a tool contract does not. Measured basis: across
four scored `jimmie-jewel-neal` benchmark runs, every marriage search stayed in
the family's later residence — the jurisdiction the tree's own marriage fact
named — while the answering record sat in the husband's birth state, a fact
already present in the same tree.

Fires when **all** of: the search was marriage-scoped (`recordType: "marriage"`,
or any `marriagePlace` / `marriageYearFrom` / `marriageYearTo`); the search did
not find the subject — either `totalMatches` is 0 **or** ranking reported
`subjectResolvable: false`; the search was scoped to a place **narrower than a
country**; and both `projectPath` and `subjectId` were supplied.

The sub-country condition matters more than it sounds. A country-wide nil means
the record is not in that country's indexed collections, so naming counties inside
it is noise — and an unscoped search never missed anywhere at all, which makes the
note's "did not find the subject in the place searched" simply untrue. Both are the
same situation and both are suppressed. Across the six committed `jimmie-jewel-neal`
runlogs, **9 of 26** marriage-scoped searches carried no place scope whatsoever, so
this is the common shape, not an edge case.

`subjectResolvable: false` is set by **two** branches of `rank-search-matches.ts`,
and the hint deliberately fires on both. Neither sets it while a candidate went
unscored, since that one might be the subject, so the hint does not fire then
(`rank-search-matches-tool-spec.md`, **Floors**). One is a scoreable subject against a pool
that holds no match (a real negative). The other is a subject with no dated or
placed fact, which cannot be discriminated, so the scores are noise. (That is
not the `subjectTooThin` flag, which is a separate test: neither strictly
contains the other — a subject with a named spouse but no facts fires the
withholding branch without the flag, and a city-only subject gets the flag
without firing the branch.) Those two
need opposite responses from the caller *about the ranking*, but they want the same
response here, and the thin-subject case may be the more valuable of the two: in
genealogy you often cannot enrich the subject, because not knowing the missing
information is precisely why you are stuck. A spouse's places are exactly the
borrowed context that unsticks it. Distinguishing them later wants an explicit
field on `RankSearchMatchesResult`, not sniffing the `diagnostic` string.

A nil-**only** trigger was tried first and is too narrow: in one verification run
it fired once, at 121 of 180 minutes. Note that both triggers need `subjectId`, so
a caller that omits it gets neither the hint nor host-side ranking — measured
`subjectId` coverage across the six graded runs is **59 of 171 calls (34.5%)**:
0% / 0% / 0% / 100% / 55% / 39%. That bounds how often either can fire at all. Do
not read a run with low coverage as evidence about the trigger width.

**The trigger width has not been re-evaluated since, and is still owed a run.**
Widening from nil-only to `nil || subjectResolvable === false` was decided against
`run-2026-07-30_23-05-46`, which carried 55% coverage — so the binding constraint
in that run was reachability, not width. The verification run that followed
(`run-2026-07-31_13-02-13`) fired the hint **0 times**: 6 of its 7 marriage
searches omitted `subjectId`, and the one that supplied it found its subject, so
the trigger correctly stayed quiet. That run is therefore evidence about coverage
and no evidence at all about width. `rankingSkipped` is the nudge aimed at
coverage; once a run lands with materially higher coverage, re-read this section
and check whether the wider trigger now fires too often. Until then, treat the
width as untested rather than settled.

| Field | Type | Description |
|-------|------|-------------|
| `searchedPlace` | string | Echo of the place actually searched: `marriagePlace` when given, otherwise `recordSubdivision` + `recordCountry` joined (see "Place matching"). Never absent — `isSubCountryPlace()` gates the hint and returns `false` for `undefined`, so the hint cannot exist without a place. |
| `candidates` | JurisdictionCandidate[] | Other places these people are on record as having been, ordered by distance from the search's date window (see below). **Capped at 8** — the tail of a distance-ordered list is its least useful part, and this lands in a response whose assembly elsewhere strips `gedcomx` and hoists `collectionTitle` for context economy. The jurisdiction already searched is excluded, including differently-spelled and **narrower** forms of it; a **broader** place is kept, since a wider search reaches the other localities inside it. |
| `note` | string | Plain-language statement of the rule, so the reason travels with the data — including that these are places to look, never evidence. |

Each `JurisdictionCandidate`: `place` (as written, `standard_place` preferred),
`earliestYear` (number \| null), `whose` (the `persons[].id` that contributed the
fact), `fromFact` (e.g. `Birth`, `Residence`, `Marriage`).

Both spouses contribute, which is the point: the decisive place is frequently
the *other* spouse's birthplace, which the subject's own facts never mention.

#### Ordering: distance from the marriage's date window, not earliest-first

With a `marriageYearFrom`/`marriageYearTo` window the candidates sort:

1. places dated at or before the window, **most recent first** — the last known
   location before a wedding is the best guess for where it happened
2. undated places
3. places dated **after** the window, last — they say nothing about the wedding

With no window in the arguments there is no proximity signal, and the ordering
falls back to earliest-first across the whole set.

**Earliest-first over the whole set was the original design and is wrong.** It
ranks by absolute age, so a place tied to a much later marriage can top the list
on nothing but a small birth year.

Verified harmful in `jimmie-jewel-neal` run `run-2026-07-30_23-05-46`. Under
earliest-first the order was South Carolina (1847, the subject's *third*
husband's birthplace), **Georgia (1855, the subject's own birthplace)**, Yell,
Arkansas (1857, the birthplace of the husband who mattered). The caller pivoted
to candidate #2: searches carrying a Georgia place argument went from **0 before
the hint fired to 12 after**, and the two wrong parents it then minted were found
in those Georgia records. A run of the same fixture *without* the hint
(`run-2026-07-30_14-32-18`) had correctly declined to name parents at all, so the
ordering did not merely fail to help — it converted a cautious run into an
over-claiming one.

Re-derive from the run rather than trusting a summary: count place arguments on
`record_search` **tool_use** entries only. An earlier reading of this same run
reported nine South Carolina searches; there were **zero**. That figure came from
matching the string anywhere in a transcript line, which also catches
`extraction_append`, `research_log_append` and subagent prompts describing census
people who merely *happened to be born* in South Carolina.

The current ordering demotes Georgia to #4, below the Yell, Arkansas entry that
holds the answer — i.e. it fixes the real failure path, not the one first
reported. Ranking is the load-bearing part of this feature: treat a change to it
as a behavioural change and re-verify against a live run, not unit tests alone.

#### Place matching

> **Live-run exemption for tokenizer-only changes.** The mandate above — treat a
> ranking change as behavioural and re-verify against a live run — has one
> measured exception. A `placeParts`/tokenizer change is exempt when **nothing a
> run would actually feed to `placeParts` tokenizes differently** before and after.
> That is exactly two input classes, and the criterion must be checked against
> both:
>
> 1. **Tree facts** — `place`/`standard_place` in every
>    `eval/tests/e2e/*/starting-tree.gedcomx.json` (what the harness stages) **and**
>    every `*.final-tree.gedcomx.json` in `eval/runlogs/` (the run's *mutable* tree
>    is what `record_search` reads, not the starting one). Note `standard_place ||
>    place` — the standardized form wins where both exist.
> 2. **Recorded search arguments** — `marriagePlace` and `recordSubdivision` in
>    `eval/runlogs/e2e/`, which is where `searchedPlace` comes from.
>
> Deliberately **not** in the criterion: `unstripped-tree.gedcomx.json` (an
> authoring artifact, never staged into a run), `research.json` assertion places,
> README prose, and transcript text. A change may move those and still qualify —
> which is exactly what happened below, so read the two classes above as the whole
> test, not as a summary of a wider scan.
>
> Applied twice. **First** for the `\bco\.?\b` fix below, and the numbers are the
> criterion run verbatim: **class 1 — 1623 distinct tree-fact places** (1405 from
> `starting-tree.gedcomx.json`, the rest across 144 `*.final-tree.gedcomx.json`),
> **0 changed**; **class 2 — 54 distinct recorded search arguments, 0 changed**.
> Exempt.
>
> **Second, 2026-08-19**, for the three qualifier-stripping defects below (the
> ASCII-only boundary, the internal qualifier that fused two locality levels into
> one token, and `CO` the postal abbreviation): **class 1 — 1007 distinct
> tree-fact places, 0 changed**; **class 2 — 61 distinct recorded search
> arguments, 0 changed**. Exempt.
>
> Class 1 is `standard_place || place` **per fact**, so a raw `place` is skipped
> wherever the fact carries a `standard_place`: the tokenizer reads the standardized
> form, and measuring the raw one reports changes that cannot happen. The criterion
> lives at `dev/probe-placeparts-criterion.ts` — run it *after* merging `main`, since
> the counts move with the corpus, and read its header for why it collects what it
> collects.
>
> The postal-abbreviation change moves nothing in either class, because neither
> holds a `CO`: of class 1's 12 places whose last comma-part is two letters, the 9
> uppercase ones are `UT`, `NY`, `FL`, `MT` and `LA`, and the rest are `Ny`, `Ca`
> and `Ma`; class 2 has none at all. Neither class holds a place with a standalone
> `co` token. A **wider scan** — every `place`/`standard_place` under
> `eval/tests/e2e` and `eval/runlogs`, which is outside the criterion by design —
> finds 9 such places, including the leading-qualifier Irish forms `"Co Kilkenny"`
> and `"Co Down"` in `eval/runlogs/e2e/butler-ancestry/`. All 9 still strip;
> `placeParts` was run over each rather than eyeballed. Deliberately not quoted
> here: a count of files scanned. Three reviewers produced three different numbers
> for it and it decides nothing — the distinct-string counts are the measurement.
>
> Seven strings *did* change elsewhere in `eval/` — run-log outputs, one fixture
> README line, and two `unstripped-tree.gedcomx.json` files. That is why the
> criterion is scoped to the two input classes rather than to a corpus-wide diff: a
> wider scan is the wrong test and would have refused an exemption that is correct.
> A live run here would have sampled run-to-run jitter rather than the change.
>
> **Unexercised is not unreachable, and the distinction is the whole point.** Real
> FamilySearch tree data does spell counties this way — `ruse-children`'s
> `unstripped-tree.gedcomx.json` carries `place: "Seneca Co., O."` and
> `mcaloney-mother`'s carries `"Hants Co.,Nova Scotia,Canada"` — so a fact whose
> `standard_place` is absent would put the abbreviated form straight into
> `placeParts` (`marriage-jurisdictions.ts` reads `standard_place || place`). That
> has not happened in the corpus: of the 10,730 placed facts across every tree
> file, the 150 with no `standard_place` contain no `co` token. A change that moves
> a tokenized value any fixture actually feeds to `samePlace` still needs the live
> run. This exemption is not a general licence to skip one.

`searchedPlace` is the caller's `marriagePlace` when given, otherwise
`recordSubdivision` + `recordCountry` joined — the caller usually scopes a marriage
search with the latter pair, and reading only `marriagePlace` left the exclusion
inert on most real searches.

A country term alone does not count as a scoped place: `isSubCountryPlace()` gates
the hint, and it is exported from `marriage-jurisdictions.ts` rather than duplicated
here because `placeTokens` deliberately collapses the distinction it tests (its
empty-fallback makes a country-only place look like any other single-token place).

`isSubCountryPlace` returns `boolean` and is deliberately **not** a
`place is string` type predicate. The predicate is unsound in its negative branch —
`isSubCountryPlace("United States")` is `false` while the argument is plainly a
string — so it would let TypeScript narrow an `else` to `undefined`. Callers that
need the string narrowed test `!== undefined` themselves; that explicit check is
what makes `jurisdictionHints.searchedPlace` a sound required `string`.

**The `Co.` qualifier, and why the first spelling of the regex was wrong.**
`placeParts` consumes `County`/`Co` **as a part separator** — not as a deletion —
through `stripCountyQualifier`, which matches
`/(?<![\p{L}\p{N}_-])(county|co)(?![\p{L}\p{N}_-])(\.?)/giu` and decides per match
whether to replace it with `","`. The abbreviation's dot is part of the qualifier
and must be consumed with it, so `\.?` sits **outside** the closing assertion. The
original `\bco\.?\b` could not do that: after matching `co.` the trailing `\b`
fails, so the engine backtracks to bare `co`, leaving a `"."` that survives the
empty-string filter and counts as a locality. Asserting the boundary first and
eating the dot after is the fix. Because a single `\.?` now follows one shared
assertion covering both spellings, `"County."` strips clean as well — under
`\bcounty\b` it left the same stray dot.

That stray token had two effects, and the reported one was the smaller. It made
`isSubCountryPlace("Co., USA")` return `true`, so a country-wide search read as
scoped — the failure this guard exists to prevent. More importantly it made
`placeParts("Hill Co., Texas")` return `["hill .", "texas"]`, so `samePlace` did
not match a tree place of `"Hill, Texas, United States"`: the **exclusion** failed
and the jurisdiction a search had just come back empty on was offered back as an
alternative (with its sub-places alongside it). It also split one jurisdiction into
two candidates, since `placeTokens(...).join("|")` is the dedupe key.

Reachable in principle — real tree data spells counties this way, and a fact with
no `standard_place` feeds the abbreviated form straight into `placeParts` — though
nothing in the corpus exercises it, which is why the fix qualified for the live-run
exemption at the top of this section. Pinned by two tests in
`tests/utils/marriage-jurisdictions.test.ts`: the `isSubCountryPlace` case, and an
exclusion case scoped `"Hill Co., Texas"` that pins the root cause rather than the
symptom.

**Why the boundary is a `[\p{L}\p{N}_-]` lookaround pair and not `\b`.** JavaScript's
`\b` is defined over `[A-Za-z0-9_]`, so every non-ASCII letter — and the hyphen —
reads as a word edge, and a leading `co` matches as a whole word *inside the place's
own name*: `"Coïmbra, Portugal"` tokenized as `["ïmbra","portugal"]`, `"Coévrons,
France"` as `["évrons","france"]`. `\p{L}` alone is **not** sufficient, and this is
the part worth not re-deriving: `-` is not a letter either, so
`"Co-operative Township, Ohio"` still lost its first two letters. Both alternatives
carry the same class — leaving `county` ASCII-only would be an asymmetry the next
reader has to work out. The mangling is *symmetric*, which is why it is invisible
through `marriageJurisdictionCandidates`: `"Coïmbra"` reduced to `["ïmbra"]` whether
it arrived as the searched place or as the candidate, so the exclusion still matched
and no behavioural assertion could fail. `placeParts` is exported for that reason
alone — the tokens are the only level at which this defect is observable.

**Why the qualifier is a separator, not a deletion.** The qualifier marks a locality
boundary whether or not a comma also marks one. Deleting it fused the levels into a
single token — `"Hill Co. Texas"` became `["hill texas"]` — which no comma-separated
spelling of the same jurisdiction can ever equal, so `samePlace` never matched
`"Hill, Texas, United States"` and the exclusion failed. Replacing it with `","`
makes `"Hill Co. Texas"`, `"Hill County Texas"` and `"Hill, Texas"` all reduce to
`["hill","texas"]`. Note that collapsing whitespace *before* the strip was a
second-order symptom of the same defect, not its cause: it left the two spaces that
used to flank the qualifier, so fixing only the spacing yields `["hill texas"]` —
tidier, still unmatched, no behaviour changed. Whitespace is therefore collapsed
after the split.

**`CO` the postal abbreviation, and the ruling that governs it (lead, 2026-08-13).**
`CO` is also Colorado's postal abbreviation, and the model does write postal
abbreviations. Eating it reduced `"Denver, CO"` to `["denver"]`, and since
`samePlace` is a subset test, a Colorado-scoped search that came back empty
**suppressed a tree place of `"Denver, Iowa"` from its own candidate list** —
deleting precisely the alternative jurisdiction this hint exists to surface. The
qualifier is therefore stripped when **any** of these holds, and kept otherwise:
(1) it carries a dot; (2) another token follows it in the same comma part; or (3) it
is spelled with a lowercase `o`. So it survives only as bare uppercase `CO` ending
its comma part.

Three options were considered and each fails alone: requiring the **dot** breaks
`"Hill Co Texas"`; the **token-follows** test alone breaks `"Hill Co., Texas"`,
because the dot ends that comma part; and a **postal-abbreviation set** is fifty
entries to maintain against a signal already present in the string. Knowingly
accepted: `"Denver, Co"`, Colorado written with a lowercase `o`, still strips and so
still compares equal to `"Denver, Iowa"` — the price of catching `"Hill Co"`, which
has no other tell. Do not "fix" that without reopening this ruling.

**The inverse cost, and why it is not accepted.** Keeping `co` as a token has a
second consequence that review caught, and it is the more common of the two:
`["denver","co"]` is not a subset of `["denver","colorado"]`, so a `CO`-scoped
search stopped excluding its own **spelled-out** tree place and offered
`"Denver, Colorado, United States"` straight back as a candidate — the very failure
the `Co.` paragraph above says this tokenizer exists to prevent, arriving from the
other side. It was first read as a documentation-only cost on the grounds that
matching `CO` to `Colorado` needs the fifty-entry postal-abbreviation set the
ruling rejected. **That reasoning is wrong, and the trap is worth naming:** the set
was rejected as a way to decide *whether to strip*, and by the time a bare `co`
survives tokenization the ruling has already decided it is Colorado and nothing
else. Only the comparison is left, so it costs one mapping, not fifty.
`placeTokens` therefore compares a surviving `co` as `colorado`. `placeParts` is
untouched — `"Denver, CO"` still tokenizes as `["denver","co"]` — so the ruling and
every assertion resting on it stand. Net effect: a postal abbreviation now neither
suppresses a same-named place in another state nor resurfaces its own.

**A kept qualifier is still a boundary.** The keep branch first returned the match
bare, which left it fused into the token before it — `"Hill CO, Texas"` tokenized as
`["hill co","texas"]`. That is wrong under both readings (the county abbreviation
wants `["hill","texas"]`, Colorado wants `["hill","co","texas"]`, neither wants one
fused token), and it was the internal-qualifier defect surviving in the one branch
that had stopped honouring the separator rule. The kept match is wrapped in
separators instead. Not an all-caps-only case, as first supposed: any place with an
uppercase standalone `CO` and text before it in the same comma part hits it.

Two consequences for anyone editing `stripCountyQualifier`. The strip must run
**above** the `.toLowerCase()`, because that call destroys the case signal the rule
rests on. And the `i` flag makes the match read as case-insensitive when the
*decision* is case-sensitive: matching is deliberately case-blind so the callback
can inspect the spelling it captured (`word !== "CO"`). A pattern that looks
case-insensitive and is not is exactly the trap this note exists to flag.

It is compared to each candidate on comma-separated tokens, lowercased, with
`County`/`Co.` consumed as a further part separator — except bare uppercase `CO`
ending its comma part, which is kept — and the country term dropped unless it is
all that remains.
The match is **one-directional**: a candidate is excluded only when it is equal to
or **narrower** than what was searched. So `"Hill County, Texas"` excludes
`"Hill, Texas, United States"`, and searching `"Texas, United States"` excludes
every Texas place in the tree — but searching `"Yell County, Arkansas"` **keeps**
`"Arkansas, United States"`, because a statewide search is a different search that
reaches the other counties. Dropping a locality level when the narrow one comes back
empty is the highest-value broadening move available, so the bidirectional version
of this test deleted exactly the lead the feature exists to surface.

Exact string comparison was the original behaviour and let the jurisdiction just
searched reappear as its own alternative, because callers spell places the way
FamilySearch's search expects while the tree stores standardized forms.

**Advisory and best-effort.** A missing or malformed `tree.gedcomx.json`, an
unknown `subjectId`, or a spouse absent from `persons` all leave the field off
entirely — never an error. Ranking degrading must not take the search down with
it, and neither must this.

Implementation: `packages/engine/mcp-server/src/utils/marriage-jurisdictions.ts`.

Each `RecordSearchResult`, as the staged file holds it (the answer compacts every row; see `gedcomx`):

| Field | Type | Description |
|-------|------|-------------|
| `recordId` | string | The record-persona ARK in canonical form (e.g., `"ark:/61903/1:1:6K9K-3HN9"`). Feed directly to `record_read`'s `recordId` input, the record-match tools' `id`, or `source_attachments`' `uris`. |
| `personName` | string \| undefined | The person's name as written on the source record. Undefined when the upstream record carries no display name and no fallback name form. |
| `score` | number \| undefined | FamilySearch's relevance score within this query. Not comparable across queries. **In the staged file only;** the answer drops it, since ranking (`matchScore`) replaces it. |
| `confidence` | number \| undefined | FamilySearch's 1–5 confidence band on this result, where 5 is highest. **In the staged file only;** the answer drops it with `score`. |
| `sex` | string \| undefined | `"Male"`, `"Female"`, or undefined. |
| `birthDate` | string \| undefined | Birth date as written on the record (e.g., `"12 February 1809"` or `"1809"`). |
| `birthPlace` | string \| undefined | Birth place as written. |
| `deathDate` | string \| undefined | Death date as written. |
| `deathPlace` | string \| undefined | Death place as written. |
| `events` | Event[] | All other extracted facts that aren't already surfaced as birth/death (residence, immigration, marriage, etc.), plus the facts of every Couple relationship the persona is an endpoint of — many marriage records put the Marriage there, not on either spouse. |
| `collectionId` | string \| undefined | The ID of the collection this record belongs to. Undefined when the upstream record carries no Collection-typed `sourceDescriptions[]` entry. |
| `collectionTitle` | string \| undefined | Human-readable collection name. Undefined under the same conditions as `collectionId`. |
| `collectionUrl` | string \| undefined | Link to the collection page on FamilySearch (a web page, not an ARK). Undefined under the same conditions as `collectionId`. |
| `recordTitle` | string \| undefined | Human-readable description of the source record. The staged file keeps it whole. The answer drops it when it is exactly `Entry for <personName>, "<collection title>"`, and otherwise keeps it without the trailing `, "<collection title>"`, which `collections` already holds. |
| `recordArk` | string \| undefined | The source record's ARK in canonical form (the `1:2:` entry, e.g. `"ark:/61903/1:2:HSJG-CLNF"`). Distinct from `recordId`, which is the `1:1:` persona ARK. **Not accepted by `record_read`** — feed that tool `recordId`. The two are independent id spaces, so a `1:2:` ARK passed to `record_read` resolved against the persona namespace and returned a different, unrelated record as a clean success; it is refused at the tool boundary. |
| `treeMatches` | TreeMatch[] | Suggested matches between this record persona and existing FamilySearch Family Tree people. Sorted by `stars` descending. Empty array when the upstream entry has no `hints`. |
| `gedcomx` | SimplifiedGedcomX \| undefined | The matched persona's record converted from the entry's raw `content.gedcomx` to the simplified GedcomX format (via `toSimplified`, see `simplified-gedcomx-spec.md`). Carries the faithful record shape — names, facts, source descriptions — for downstream tools that need more than the flattened summary fields. Undefined when the entry has no `content.gedcomx`. **Never in the answer, with or without `projectPath`:** every answer goes through `compactStagedRecordSearch`, which drops this field and `collectionUrl`, hoists `collectionTitle` into `collections`, drops an empty `treeMatches`, drops an empty `events` and de-duplicates the rest, drops `primaryId`, `score` and `confidence`, trims `recordTitle`, and drops `paginationCappedAt` (and `query` on a staged answer), so only the staged file keeps the full row and `record_read` on `recordId` gives one record's document. The answer is compacted with no project too because a 100-result page carrying `gedcomx` is over Claude Code's ~50k-character tool-result cutoff (the Dixon fixture: about 62k characters, about 29k compacted), and a call over it reaches the model as an error notice with no data (lead, 2026-11-09). |
| `primaryId` | string \| undefined | The `id` of the focus persona within `gedcomx.persons[]` (the person this result represents). Lets a downstream consumer pick the right person out of a multi-person record. Undefined when the represented persona carries no `id`. **In the staged file only,** beside `gedcomx`: `rank_search_matches` reads it there, since `record_search` stages before it compacts. |
| `relativeTerms` | RelativeTerms \| undefined | Per-relative answer to "is the relative I searched on actually named on this record?" Present only when the caller supplied a relative *name*; see [`relativeTerms`](#relativeterms--whether-the-relative-you-anchored-on-is-actually-there) below. |
| `batchNumber` | string \| undefined | The extraction batch this record came out of (e.g. `"M01048-5"`), read off the entry's `content.gedcomx.fields[]`. Feed it straight back as the `batchNumber` **input** to enumerate the rest of the batch. Undefined on any record that does not trace to an extraction batch, which is most of them — **absence carries no information** and is not a statement about the collection. See [`batchNumber`](#batchnumber--the-only-route-to-a-batch-you-can-enumerate) below. |
| `inProject` | string \| undefined | The id of the project source that already cites this record, so the agent reads that source's assertions (`research_query`, `sourceId`) rather than searching for, reading or extracting it again. Set when an assertion's `record_id` reduces (`arkToBareId`) to this row's `recordId`, or to another persona ARK that a logged `record_read` sidecar lists in the same record (`personaGroups`): one census household is one record with an ARK per person. The decision is `citingSources` (`src/utils/in-project.ts`), the function `extraction_append` calls for `already_extracted`, so the two agree, except that past the budget below a row can go unmarked that `already_extracted` would catch. A row matched only through another persona and owning an uncited pending entry (an accepted hint, an earlier read) is not marked, since `extraction_append` extracts it. It never reads `citation_detail.where_within`, which holds a film or page locator whenever the source has one. Present **only** with `projectPath`, and only on a row that matches; an unmatched row carries no key. Added last, to copies, after staging, ranking and the page cut, so **never in the staged file**: the sidecar records what FamilySearch returned and the mark would go stale at the next extraction. research.json and the persona groups are read once per call, and not at all for a search with no rows; the groups (every logged `record_read` sidecar) are read within `PERSONA_GROUPS_BUDGET_MS` (3 s), and past it a row matches only on its own id. Best-effort: a missing or unreadable research.json marks nothing and the search still succeeds. The eval mock adds it through the same compiled `markSearchResultsInProject`. |
| `role` | string \| undefined | FamilySearch's label for the persona's role on this record: `"Principal"`, `"Father"`, `"Mother"`, `"Spouse"`, or `"Other"`. Flat and top-level for the same reason as `relativeTerms` and `batchNumber`: the answer never carries `gedcomx`. This is FamilySearch's own vocabulary, not a `research.json` `record_role` value. Absent means unknown, never "principal". Present on 100% of search personas (measured 2026-09-14). `record_read` carries `principal` (boolean) on each person instead — the recapi endpoint does not expose the role string. |

Output fields keep the `Date` naming because they hold the date as
written on the record — which can include month and day even though
inputs are year-only.

### `surnameVariantHints` — abbreviated patronymics on a search that does not find the subject

Scandinavian clerks wrote the patronymic ending *-datter* / *-dotter*
("daughter") short, and FamilySearch's indexes transcribe the short form
without its period. The bride a tree records as "Unna Halsteinsdatter" is
indexed "Urna Halsteinsdr" in Norway, Marriages, 1660-1926 (collection
`1468080`). A live check on 2026-11-16 (collection 1468080, 1770-1800) found her
with `givenName=Urna` and either `surname=Halsteinsdatter` or
`surname=Halsteinsdr`, and with neither surname under `givenName=Unna`; the
abbreviated surname is not needed. The measured basis below was taken against an
earlier `ut_search_records_023` mock, in which only the abbreviated surname found
her; 023 now serves live captures. The tool lists the
abbreviated forms itself rather than relying on the caller to remember them —
the same reasoning as `jurisdictionHints`.

**Measured basis.** The rule lived as prose in the
`search-records` skill's `references/collection-quirks.md`. Across 12 runs of
`ut_search_records_023` the model read that entry in every run, before its
first search, and applied it in 7: a passing run made 1–2 `record_search` calls,
a failing one wandered to 9–10. Three rewordings and a restored pre-slim file
did not move the rate (`docs/deep-dives/search-records-reference-routing.md`,
"ut_search_records_023 flaps at ~55%"). A rule reached and not followed belongs on
a call the agent already makes (ADR-0011). Measured 2026-10-08 with
`--runs-per-test 10`: **4 of 10** passed without the hint (every failure never
sent an abbreviated surname), **10 of 10** with it, each run sending `Halsteinsdr`
after the first nil.

**The abbreviations are the FamilySearch wiki's.** Norway Naming
Customs#Abbreviations: *"The abbreviations dr., dtr., d., are all substitutes
for datter."* Sweden Naming Customs: *"The abbreviations d., dr., dtr., are all
substitutes for dotter."* Both endings map to `dr`, `dtr`, `d`, in that order —
`dr` first because it is the form the motivating record carries.

Fires when **both** of:

- the search did not identify the subject — `totalMatches` is 0 **or** ranking
  reported `subjectResolvable: false` (`searchFoundNobody`, the one test
  `jurisdictionHints` also calls, and for the same reason: rows that matched
  nobody are the same situation as no rows). Both of the ranker's branches
  count, including the one where the subject has no dated or placed fact and
  the rows may hold her: an abbreviated surname is still worth trying there,
  which is why the note says the search did not *identify* the subject;
- at least one surname field — `surname`, `surnameAlt`, `spouseSurname`,
  `fatherSurname`, `motherSurname`, `parentSurname`, `otherSurname` — ends in
  `datter` or
  `dotter` (trimmed, case-insensitive) with at least one letter before the
  ending.

It needs no tree, so on a nil search, unlike `jurisdictionHints`, it does not
require `projectPath` or `subjectId`. On a search that returned rows it fires
only when ranking reported `subjectResolvable: false`, and ranking runs only
when the call carries both.

| Field | Type | Description |
|-------|------|-------------|
| `fields` | object[] | One entry per qualifying input field, in the order above: `field` (the input field name), `searched` (the value sent, trimmed), `variants` (the stem plus each abbreviation — `Halsteinsdr`, `Halsteinsdtr`, `Halsteinsd`). The stem keeps the caller's spelling; an all-capitals ending gets capital abbreviations. |
| `note` | string | The rule in plain language: retry each form **in the same field as the surname it replaces** (a form listed for `surname` goes in `surname`, not `surnameAlt`), in the same call as each given-name spelling being tried, before concluding the record is not indexed — and these are spellings to try, not evidence. It says the search "did not identify the subject", never that it found nothing: on the `subjectResolvable: false` branch the rows are present and one may be the subject. |

**Why every surname field, not only `surname`.** The lead's ruling (2026-10-06)
names `surname`. The case that motivated it does not fit that: the bride is not
indexed as a principal at all, and the one search that finds her is
`surname=Monsen givenName=Anders spouseGivenName=Urna spouseSurname=Halsteinsdr`
(`eval/tests/e2e/anders-monsen-ancestry/README.md`). A `surname`-only hint would
pass the unit test and miss the production case, and a mother's patronymic on a
christening search is abbreviated the same way. Widened to the six fields above
on the user's decision of 2026-10-08 and put back to the lead as a question, then
to `surnameAlt` too: it is the maiden-name union, the field a woman's patronymic
most often travels in, and leaving it out missed the case this hint exists for.
Narrowing it again is a change to `SURNAME_FIELDS` alone.

**Why the note says "same field", not `surnameAlt`.** A form already sent as
`surnameAlt` is not dropped from the list, and the note steers a form listed for
another field away from `surnameAlt`: the alternate name is a union paired with
its own given name, so a short form tried there with one given-name spelling may
still need trying with another. A form listed for `surnameAlt` itself goes back
in `surnameAlt`.

**Serialized before `results`**, for the reason given under "`rankingSkipped`":
anything after `results` is the first thing a size bound drops, which matters on
the rows-present branch. **Never staged** — it is computed after staging, and it
is advice to the caller, not what the search returned.

**Rejected alternatives.**

- *A quirks table keyed on `collectionId`.* It is the record-type × country
  shape the lead has ruled out for engine data, it would have covered 8
  collections, and the abbreviation is a property of the name, not of one
  collection.
- *The male half (`-son` / `-sen` → `s`).* The same wiki pages document it, but
  `-son` also ends ordinary English surnames — Johnson, Wilson — so the hint would
  fire on every English nil and suggest "Johns". `-datter` and `-dotter` end no
  English surname.

**One implementation.** The whole rule — trigger and content — is
`surnameVariantHints(input, out)` in `src/utils/surname-variant-hints.ts`. The
eval harness's mock calls that compiled function on every `record_search`
response it serves, inside the node process it already runs, so a unit test sees
exactly what production would send for the arguments the model actually used. No
fixture carries a hand-written copy.

### `census` — what the census table holds for a census search

A census search is answered with a `census` block: each census of the year and
place searched, its collection, and what its schedule recorded about household
members. The search-records agent states what a schedule collected only from
this block.

**Measured basis.** The agent was told to read the jurisdiction's census wiki
page before a census search (ADR-0012). On Haiku 5.5 at low effort it skipped the
read in 8 of 117 unit runs, and in 4 to 13 of 39 across four prose variants;
raising the effort and cutting the body did not stop it (2026-11-12). A fetch the
model can skip is not a fetch, so the tool supplies the facts on the call the
agent already makes. The same change removed the wiki page from the agent's
prompt.

Computed by `censusNote(input)` in `utils/census-note.ts` from the call's own
arguments and `data/census-table.ts`. It reads no search result and is never
staged.

Fires when one of:

- `collectionId` is a census collection in the table: that census, whatever else
  the call carries.
- `recordType` is `"census"`, with a year range (`residenceYearFrom`/`To`, else
  `anyYearFrom`/`To`) and a place (`residencePlace`, else `anyPlace`, else
  `recordSubdivision` + `recordCountry`).
- No `recordType`, a single residence year, and a place: only when a census of
  that year covers the place.

The place is resolved before any census is matched (`resolveCensusPlace`):

1. The most specific part the one-word list resolves, the engine's own place
   standard, whose standard place agrees with every part written after it. A
   later part agrees when it ends the words of one of that place's parents.
   "Tbilisi, Georgia" is Tbilisi, Republic of Georgia; "Essex, New York" skips
   Essex, which the list puts in England, and is New York, United States; bare
   "Georgia" is the US state (lead ruling, 2026-10-26).
2. Else a jurisdiction of the census table written without its country, for the
   states the list leaves out or lists only for US records ("Androscoggin,
   Maine", "Hill, Texas").
3. Else the text as written. A bare town such as "Birmingham" resolves to nothing.

The search's `recordCountry` is part of the place when the text does not name it,
so "Kent" with `recordCountry: "United States"` is not Kent, England. A census
matches when its area and the resolved place overlap, either inside the other:
the whole-US 1900 census covers "Milwaukee, Wisconsin", and a search of "United
States" in 1885 lists the state censuses taken that year.

Replayed 2026-11-12 over every census-shaped search in the e2e runs, unit runs and
tester sessions then on hand, the resolver added a block where there was none (US
places written without the country after 1880, English and Welsh counties without
the country) and changed no other answer.

```json
"census": {
  "schedules": [
    { "year": 1850, "census": "United States", "collectionId": "1401638",
      "recorded": "names every person but has no relationship-to-head column: ..." }
  ],
  "note": "From this tool's census table, not from the search results: ..."
}
```

- `schedules` — at most 8, earliest first. `recorded` is present only where the
  row's `schedule` says what the schedule recorded (`headsOnly`, `everyone` or
  `relationship`, one sentence each); a row with no `schedule` gets none. Filled:
  the US federal census (heads only 1790-1840, the relationship-to-head column
  from 1880, `US_RELATIONSHIP_COLUMN_FROM`), England and Wales and Scotland (the
  column from 1851, `BRITISH_RELATIONSHIP_COLUMN_FROM`; both constants are also
  read by `research_log_append`'s pre-1880 gate), the heads-only Illinois 1855
  and 1865 and Wisconsin 1855-1895 state censuses, the Colorado and Florida 1885
  state censuses, and Norway 1801, 1865, 1891 and 1900. Each row outside the US
  federal and British censuses cites, in a comment beside it, the FamilySearch
  wiki page its `schedule` was read from. Rows with no `schedule` are blank: the
  wiki did not settle them (North Dakota 1915 and 1925, Mexico 1930) or no one
  has read their page yet.
- `fragmentYears` — years searched whose census of the place survives only as
  fragments.
- With `recordType: "census"` and no census of the years searched, `schedules`
  is empty and `indexedYears` lists the census years the table does hold for the
  place. The table leaves out a census FamilySearch indexes only in part, so the
  note says to run the search once before reporting the years as not on
  FamilySearch. A place the table covers in no year gets no block.

### `patronymicSearch` — a surname search that finds nobody where surnames are patronymic

In Norway and Sweden the surname in a record is a patronymic that changes each
generation, or a farm or emigrant name taken later. A person searched under the
surname a tree holds can be indexed under one the caller cannot guess. On such a
search that found nobody, the tool says to send it next with no `surname`: the
same search keeping the given name, the place and the years, with the parents'
given names added and `recordCountry` as the anchor.

**Measured basis.** The agent body states the rule. On Haiku 5.5 at low effort
`ut_search_records_021` failed 7 of 10 runs: the agent tried the parents' names
but kept the farm surname on every search. With the note it passed 10 of 10
(2026-11-12, `--runs-per-test 10`). The body keeps the paragraph (lead,
2026-11-12: patronymic naming is general, not a country-and-collection rule).

Computed by `patronymicSearchNote(input, out)` in `utils/search-advice.ts`.
Fires when **all** of:

- the search found nobody (`searchFoundNobody`);
- `surname` was sent;
- `recordCountry`, or the last segment of a place argument, is Norway or Sweden
  (`PATRONYMIC_COUNTRIES`);
- the surname is not a *-datter* / *-dotter* patronymic, which
  `surnameVariantHints` answers with the forms to try in the same field, nor one
  of those abbreviated forms ("Halsteinsdr", "Halsteinsd").

```json
"patronymicSearch": { "searched": "Moen", "note": "This search carried a surname and found nobody. ..." }
```

### `childrenSearch` — a parent search held to one collection or place

A search that names a parent and no child, and carries a `collectionId`, a
`batchNumber` or a place, is answered with a note to repeat it with none of
those, anchored on `recordCountry`. A couple's children are indexed across
collections and places, and the ones a held search does not return are the ones
filed elsewhere. It fires whatever the search returned.

Computed by `childrenSearchNote(input)` in `utils/search-advice.ts`.

```json
"childrenSearch": { "heldBy": ["collectionId"], "note": "This search names a parent and no child, ..." }
```

All three are advisory, serialized before `surnameVariantHints` and `results`,
and never staged. The eval mock runs the compiled `searchAdvice`, so a unit run
sees what production sends for the arguments the agent used.

### `relativeTerms` — whether the relative you anchored on is actually there

A relative-name term is sent with `m.queryRequireDefault=on`, which FamilySearch
reads as **must not contradict**, not *must carry*. A record that names no
father at all therefore survives a father-anchored search. That is correct —
absence in an index is not disconfirming, and sparse entries routinely omit
parents — but it means a hit can be *consistent with* William while saying
nothing about him, and nothing in the response used to distinguish the two. The
write-up then reads "confirming her father William" on a record that never
mentions him: false, and filed as though well-sourced. `relativeTerms` carries
the distinction as data.

Emitted only for prefixes the caller supplied a **name** for, and omitted
entirely when none were. The `*Exact` booleans do not count — `fatherGivenNameExact`
with no `fatherGivenName` sends no father constraint, so there is nothing to
report on.

```jsonc
"relativeTerms": {
  "father": { "status": "present", "name": "Wm. Neal" },
  "mother": { "status": "absent" }
}
```

| Status | Meaning |
|---|---|
| `present` | The record names a relative in this role. `name` carries theirs. |
| `absent` | The record names no such relative. **The case this field exists for.** |
| `unknown` | Could not be determined. Never guessed. |

**`present` is not a match verdict.** The tool does not re-run FamilySearch's
fuzzy matcher and must not claim to have. It reports that a relative in this
role exists and gives the name, so `Wm.` against a query of `William` is visible
and checkable by the caller. A status word asserting a match the tool never
performed would recreate this field's own failure mode one layer up.

**`unknown` beats a wrong `absent`, always.** A wrongly denied relative reads as
*disconfirming* evidence, which is worse than silence. Four situations return
`unknown`:

1. The persona could not be identified inside the graph (no `primaryId`).
2. The persona was matched by the `principal === true` fallback rather than by
   ARK. A live probe showed this anchor turns a silent record into an
   apparently contradicting one when the search matched the relative themselves:
   resolving "the father of the principal" returns the searched person.
3. The entry carries no relationship graph — `gedcomx` absent, `relationships`
   absent, **or** `relationships: []`. An empty array is not "resolves cleanly
   and yields nobody"; it cannot be told apart from relationships never being
   returned.
4. A parent exists whose sex is not provably `Male` or `Female` — see below.

**Resolution rules**, all anchored on the matched persona:

| Prefix | Rule |
|---|---|
| `father` | ParentChild parent whose `gender` is exactly `"Male"` |
| `mother` | ParentChild parent whose `gender` is exactly `"Female"` |
| `parent` | Any ParentChild parent, regardless of sex — mirrors `q.parentGivenName` |
| `spouse` | The **other** endpoint of a Couple row in which the persona is an endpoint |
| `other` | Any co-person whose **name** matches the query — no relationship role exists to resolve against |

`father` and `mother` are **sex-derived**, and resolve in three ordered
branches: `present` if a parent of that sex is on the record; else `unknown` if
any parent's sex is indeterminate (`gender` absent, the literal `"Unknown"` that
`simplifyGender` emits for a non-Male/Female URI, or an endpoint id naming
nobody in `persons[]`); else `absent`.

The order is the safety property, and both halves of it are load-bearing.
Checking indeterminacy *before* absence means "we could not establish the sex"
never becomes a denial. But `absent` must stay reachable: **a record naming only
the mother genuinely is evidence that no father was indexed**, and that is the
signal this field exists to surface. Collapsing the rule to a single "not
provably Male → unknown" predicate destroys it on exactly the records carrying
the most information — 20 of 384 surveyed real results sit in that cell.

For `parent` and `spouse`, an endpoint that is missing or resolves to no entry
in `persons[]` yields `unknown`, not `absent`.

`spouse` reports the endpoint that is **not** the persona; a Couple row is
symmetric and the persona may be either `person1` or `person2`, so reading a
fixed side would report the searched person as their own spouse. When both
endpoints are the persona, the answer is `unknown`. When two rows qualify, the
first in document order wins — `name` is one name, not a list.

`name` is joined from `names[0]`'s `given` and `surname` (`simplifyName` writes
no `fullText`, so the parts must be joined) and tolerates a missing half. If the
join yields nothing the status is still `present` **without** a `name`: presence
is established by the relationship, not by the name.

**`other` is the exception to all of the above, and its status vocabulary is
genuinely narrower.** `q.otherGivenName` names a co-occurring person of
*unspecified* relationship, so there is no relationship role to resolve against
and the only available question is whether some co-person's **name** answers the
query. Names are compared exactly, ignoring case and punctuation (`Wm.` matches
` wm `, but not `William`).

That asymmetry is deliberate. "Some other person is on this record" would be a
useless rule — every one of the 384 surveyed real results is multi-person, since
search entries carry the whole household — and would make `other` a constant
`present` naming an arbitrary bystander.

| Status | When |
|---|---|
| `present` | A co-person's name matches. A real positive; `name` says who. |
| `unknown` | Co-people exist, none matches by name. |
| `absent` | The record carries **no** co-person at all. Rare, but legal. |

A name miss is `unknown`, never `absent`: we compare exactly while FamilySearch
matched fuzzily, so a `Wm.`-vs-`William` miss means "could not confirm", not
"not on this record". The `absent` that *is* reachable for `father`/`mother`/
`spouse` rests on the record positively naming someone else in that role, and no
such evidence exists here — so no such denial is offered.

`other` reads `persons[]` rather than the relationship graph, so `unknown`
trigger 3 (no graph) does not apply to it: a record with no `relationships` can
still answer an `other` term.

**Survives staging.** Resolved inside `mapEntry` before the slim block
deletes `gedcomx`, so it reaches both the inline stub and the sidecar payload.
`rank_search_matches` carries it onto the ranked stub verbatim.

Each `Event`:

| Field | Type | Description |
|-------|------|-------------|
| `type` | string | The fact type as a short label (e.g., `"Birth"`, `"Residence"`, `"Marriage"`, `"Immigration"`). |
| `date` | string \| undefined | Date as written on the record. |
| `place` | string \| undefined | Place as written. |
| `value` | string \| undefined | Free-text value for non-event facts (e.g., `"US Citizen"` for a Nationality fact). |

Each `TreeMatch`:

| Field | Type | Description |
|-------|------|-------------|
| `treePersonId` | string | Bare Family Tree person ID this record may correspond to (e.g., `"GQWZ-GPX"`). The full tree-person ARK is `ark:/61903/4:1:<treePersonId>` if the caller needs to reconstruct it. |
| `stars` | number | Match confidence on a 0–5 scale, where 5 is highest. |

Example:

```json
{
  "query": {
    "surname": "Lincoln",
    "givenName": "Abraham",
    "birthYearFrom": 1809,
    "birthYearTo": 1809,
    "birthPlace": "Kentucky"
  },
  "totalMatches": 432,
  "returned": 1,
  "offset": 0,
  "hasMore": true,
  "results": [
    {
      "recordId": "ark:/61903/1:1:QPRC-WPBZ",
      "personName": "Abraham Lincoln",
      "sex": "Male",
      "birthDate": "12 February 1809",
      "birthPlace": "Hardin, Kentucky, United States",
      "deathDate": "14 April 1865",
      "deathPlace": "Washington, Washington County, District of Columbia, United States",
      "events": [
        { "type": "Residence", "date": "1860", "place": "Springfield, Illinois" }
      ],
      "collectionId": "5000016",
      "recordArk": "ark:/61903/1:2:HSJG-CLNF",
      "treeMatches": [
        { "treePersonId": "GQWZ-GPX", "stars": 5 }
      ]
    }
  ],
  "collections": {
    "5000016": "United States, Social Security Numerical Identification Files (NUMIDENT), 1936-2007"
  }
}
```

---

### `batchNumber` — the only route to a batch you can enumerate

The `batchNumber` **input** (see the record-source fields above) is the canonical
way to enumerate one parish: send it alone and it returns that batch's records.
It shipped without any way to *obtain* a batch number. The references prescribed
the strategy on five surfaces, `search-records` has no web access, and no tool
returned one — so the workflow was executable nowhere. This field closes
that loop:

1. find one record by name in the collection (an ordinary indexed search);
2. read `batchNumber` off a hit that has one;
3. send it alone — enumerate the rest of the batch.

**Read off `content.gedcomx.fields[]` on the entry ROOT.** The same `fields` key
also hangs off persons, names, facts, places and source-description coverage,
where it carries `PR_AGE`, `Role` and spatial data — never a batch.

**Matched on `labelId === "FS_UDE_BATCH_NBR"`, never on the field's `type` URI.**
The type suffix is spelled **both** `UdeBatchNbr` and `UdeBatchNumber` depending
on the collection — measured live 2026-08-13, `q.batchNumber=B01883-5` and the
English IGI batch `M01048-5` return the former while collection `1494474`
(Germany) and the all-numeric batch `8317102` return the latter, with nothing
caller-visible to predict it from. `labelId` was `FS_UDE_BATCH_NBR` on every
record measured, in both spellings. A matcher written to whichever spelling the
first collection you probe happens to use returns nothing on the collections
using the other, and **a batch present upstream but unread here is
indistinguishable from a record that has none**, so the miss is silent. Do not add a `type` check
"for safety" — it would carry that same risk forward to a third spelling while
excluding nothing, since no other field uses this labelId.

**Presence is per RECORD, not per collection and not per record type.** Over an
ordinary indexed search anchoring on no batch (surname + country, 10 hits per
record type): birth 0/10, census 0/10, marriage 4/10. Widening the marriage leg
to 20 hits, collection `1618491` ("New York, County Marriages") returned **7 with
a batch and 11 without** — one collection holding both kinds. Two consequences
the caller has to know:

- **Absence means nothing.** Not "this collection has no batches", not "this
  record cannot be enumerated from". Never report a missing `batchNumber` as a
  finding.
- **Scan the hits.** Step 2 above is "read it off a hit that has one", not "read
  it off the top result" — the first hit may legitimately carry none inside a
  collection that is full of them.

Evidence trail: `dev/probe-batch-field.ts`, which computes every verdict above
from its own run rather than restating these numbers. `BatchLocality` is a
sibling field on the same array and is **deliberately not surfaced**: it would
read as an invitation to pass `recordCountry` alongside a batch, which
`validateInput` rejects and which the anchor-rule design note measured as inert
at best and silently destructive at worst.

Carried onto `rank_search_matches`' ranked stubs as well — a search that supplies
`subjectId` returns `ranked`, and that is the projection the caller reads.

---

## Tool Schema

The advertised schema for `record_search` is **not duplicated here.** Read it at
[`packages/engine/mcp-server/src/tools/record-search.ts`](../../packages/engine/mcp-server/src/tools/record-search.ts) —
it is the only copy the model ever sees, and a paste of it in this file has no
reader that the source does not serve.

A verbatim copy used to live here and drifted: it was not updated alongside the
tool, no check compared the two, and prose written against the stale block
contradicted the shipped descriptions. Do not reintroduce one. If a rendered
schema is ever wanted in the docs, generate it from `allToolSchemas` at build
time the way `packages/schema/src/enums.generated.ts` is generated — never by
hand.

The anchor rule is enforced inside `validateInput`, not via JSON
Schema's `required` (which can only require single fields, not
"one of these N").

---

## Authentication

This tool requires a valid FamilySearch access token. It must call
`getValidToken(principal)` from `src/auth/refresh.ts` — the single entry
point for all authenticated tools. Do not re-implement token
plumbing.

If the user is not authenticated, `getValidToken(principal)` throws an
LLM-instruction error directing the user to call the `login`
tool. The tool handler should let this error propagate (same
try/catch pattern as other tools in `index.ts`).

---

## FamilySearch API Reference

**Endpoint (auth required):**

```
GET https://www.familysearch.org/service/search/hr/v2/personas
Authorization: Bearer <access_token>
Accept: application/json
Accept-Language: en
User-Agent: <browser-like user agent string>
```

**Required headers:**

- `Authorization: Bearer <token>` — without it, the API returns
  401.
- `User-Agent: <browser-like string>` — without it, the WAF
  (FamilySearch's web firewall) returns 403. Use the same
  browser-style constant the `collections_search` tool uses.
- `Accept-Language: en` — without it, place names in some response
  fields can come back in the user's session locale.

**Default flags sent on every request:**

| Flag | Value | Purpose |
|-----|------|---------|
| `m.queryRequireDefault` | `on` | Treats every `q.*` term as a required filter. Without this, most `q.*` terms only rerank the result list without narrowing it. **This flag is the only "required" mechanism the API offers** — there is no per-field qualifier. `q.<field>.required=on` is rejected outright (`400 {"errors":["Unable to map supplied value=required to term modifier"]}`), so a caller cannot make one term required and another optional. Because the tool sends the flag unconditionally, **every supplied `q.*` term is already a hard requirement** — but "required" means the record must not *contradict* the term, not that it must carry it. For the searched person's own surname this collapses to *must match* — an unqualified `surname` drops records with no indexed surname (measured 2026-08-20) — while an unqualified `givenName` keeps given-name-empty records, so the two principal fields differ; see *The exact-match rule* above. Either way a nil result means one of the terms **on the person you searched** did not match. For a field a record can omit, silence is not a contradiction and those records are kept: an unmatchable `fatherGivenName` still returned about 441,000 of a roughly 456,000 baseline, dropping only the records that named a *different* father. See "Relative names keep records where the relative is absent" below. `f.*` filters apply either way; only `q.*` terms are governed by the switch. Verified live 2026-08-04 on `q.surname=Zsigmondy&q.surname.exact=on` (634 hits): adding a gibberish given name, an impossible 1700–1710 birth range, or Alaska as the birthplace returned **6 / 4 / 4** with the flag and **634 / 634 / 634 — unchanged** without it. Each added term was ignored outright. |
| `m.defaultFacets` | `off` | Tells the server not to compute facet aggregations. The tool doesn't consume facet data; turning them off speeds up broad queries by up to 9×. |

**Tool input → API parameter mapping:**

| Tool input | API parameter |
|------------|---------------|
| `surname` | `q.surname` |
| `givenName` | `q.givenName` |
| `surnameAlt` | `q.surname.1` (with auto-pair: see Alt-name handling below) |
| `givenNameAlt` | `q.givenName.1` (with auto-pair) |
| `sex` | `q.sex` |
| `surnameExact=true` | `q.surname.exact=on` (and `q.surname.exact.1=on` if `surnameAlt` is set) |
| `givenNameExact=true` | `q.givenName.exact=on` (and `q.givenName.exact.1=on` if `givenNameAlt` is set) |
| `birthYearFrom` | `q.birthLikeDate.from` |
| `birthYearTo` | `q.birthLikeDate.to` |
| `birthYearExact=true` | `q.birthLikeDate.exact=on` |
| `birthPlace` | `q.birthLikePlace` |
| `birthPlaceExact=true` | `q.birthLikePlace.exact=on` |
| `deathYearFrom` | `q.deathLikeDate.from` |
| `deathYearTo` | `q.deathLikeDate.to` |
| `deathYearExact=true` | `q.deathLikeDate.exact=on` |
| `deathPlace` | `q.deathLikePlace` |
| `deathPlaceExact=true` | `q.deathLikePlace.exact=on` |
| `marriageYearFrom` | `q.marriageLikeDate.from` |
| `marriageYearTo` | `q.marriageLikeDate.to` |
| `marriageYearExact=true` | `q.marriageLikeDate.exact=on` |
| `marriagePlace` | `q.marriageLikePlace` |
| `marriagePlaceExact=true` | `q.marriageLikePlace.exact=on` |
| `residenceYearFrom` | `q.residenceDate.from` |
| `residenceYearTo` | `q.residenceDate.to` |
| `residenceYearExact=true` | `q.residenceDate.exact=on` |
| `residencePlace` | `q.residencePlace` |
| `residencePlaceExact=true` | `q.residencePlace.exact=on` |
| `anyYearFrom` | `q.anyDate.from` |
| `anyYearTo` | `q.anyDate.to` |
| `anyYearExact=true` | `q.anyDate.exact=on` |
| `anyPlace` | `q.anyPlace` |
| `anyPlaceExact=true` | `q.anyPlace.exact=on` |
| `spouseGivenName` | `q.spouseGivenName` |
| `spouseSurname` | `q.spouseSurname` |
| `spouseGivenNameExact=true` | `q.spouseGivenName.exact=on` |
| `spouseSurnameExact=true` | `q.spouseSurname.exact=on` |
| `fatherGivenName` | `q.fatherGivenName` |
| `fatherSurname` | `q.fatherSurname` |
| `fatherGivenNameExact=true` | `q.fatherGivenName.exact=on` |
| `fatherSurnameExact=true` | `q.fatherSurname.exact=on` |
| `motherGivenName` | `q.motherGivenName` |
| `motherSurname` | `q.motherSurname` |
| `motherGivenNameExact=true` | `q.motherGivenName.exact=on` |
| `motherSurnameExact=true` | `q.motherSurname.exact=on` |
| `parentGivenName` | `q.parentGivenName` |
| `parentSurname` | `q.parentSurname` |
| `parentGivenNameExact=true` | `q.parentGivenName.exact=on` |
| `parentSurnameExact=true` | `q.parentSurname.exact=on` |
| `otherGivenName` | `q.otherGivenName` |
| `otherSurname` | `q.otherSurname` |
| `otherGivenNameExact=true` | `q.otherGivenName.exact=on` |
| `otherSurnameExact=true` | `q.otherSurname.exact=on` |
| `collectionId` | `f.collectionId` |
| `imageGroupNumber` | `q.filmNumber` |
| `batchNumber` | `q.batchNumber` |
| `recordCountry` | `q.recordCountry` |
| `recordSubdivision` | `f.recordSubcountry=<recordCountry>,<recordSubdivision>` (joined with a comma, no space). The `f.` facet filter, not `q.`: `q.` returns 0 for a hyphenated subdivision such as `Aust-Agder` (see the strictness row) |
| `recordType` | `f.recordType=N` (`"birth"`=0, `"marriage"`=1, `"death"`=2, `"census"`=3, `"immigration"`=4, `"military"`=5, `"probate"`=6, `"other"`=7; `"land"` sends 7; `"tax"` 7 and 3; `"court"` 7 and 6; `"vital_record"` and `"church"` 0, 1 and 2; `"cemetery"` 2, each as its own `f.recordType`) |
| `maritalStatus` | `f.maritalStatus` |
| `isPrincipal` | `q.isPrincipal=true` or `=false` |
| `count` | `count` |
| `offset` | `offset` |

URL-encode each value with `encodeURIComponent`.

**Alt-name handling:**

The API requires `q.surname.1` and `q.givenName.1` to be paired
together (cardinality `.1` works as a pair under
`m.queryRequireDefault=on`). The tool fills the missing half
automatically before sending:

- If `surnameAlt` is set but `givenNameAlt` is not, the tool sets
  `givenNameAlt = givenName` before building the URL.
- If `givenNameAlt` is set but `surnameAlt` is not, the tool sets
  `surnameAlt = surname` before building the URL.

This is a server-side helper, not a caller obligation — the caller
can supply just one alt and the tool ensures the API receives a
correctly paired set.

**Modifier syntax:**

The API supports modifiers on `q.*` terms using a dot-separator
pattern: `q.<term>.<modifier>` and `q.<term>.<modifier>.<cardinality>`.

- `.exact=on` — strict matching instead of fuzzy. Used by the
  `*Exact` boolean inputs.
- `.from=YYYY` / `.to=YYYY` — date-range bounds on date terms. Used
  by the `*YearFrom` / `*YearTo` inputs.
- `.1` — alternate value for the term (cardinality). Used by
  `surnameAlt` / `givenNameAlt`.

Modifiers stack with cardinality. Example: `q.surname.exact.1=on`
applies exact matching to the alternate surname.

The suffix order matters and only one form works: `q.surname.exact.1=on`
is accepted, while `q.surname.1.exact=on` is rejected
(`400 {"errors":["Unable to map supplied value=1 to term modifier"]}`).
One subtlety the tool already handles: setting only the primary exact
alongside a `surnameAlt` reverts to the fully fuzzy count (measured
31,606 against 445), which is why `surnameExact` emits both
`q.surname.exact=on` and `q.surname.exact.1=on` when an alternate is set.

**What `.exact=on` actually does — measured, not inferred:**

Live measurements against `/service/search/hr/v2/personas`, 2026-08-04,
re-measured 2026-08-08 and — for the legs that were re-done over complete
result sets rather than samples — 2026-08-10/11, reproducible via
`packages/engine/mcp-server/dev/probe-search-qualifiers.ts` — **with four
exceptions the script has no section for**, which were measured during the
original probe session under query shapes it does not run: the `14,095 → 51`
pool pair and the `251,867 → 3` batch-number pair (both quoted in
`search-strategy-levers.md` / `collection-quirks.md`, not here), and the
`31,606 vs 445` alternate-surname pair above. Each *behaviour* was re-verified live on
2026-08-08 (a batch number still cuts a multi-million-hit search to double
digits and a nonsense batch still returns 0 rather than being ignored; a
primary `.exact` alongside an untagged `surnameAlt` still reverts to the fuzzy
count exactly). Only the figures are unreproducible from this script — do not
cite them as probe output.
These are the figures the tool's schema descriptions in
`src/tools/record-search.ts` summarize, and they contradict the
intuition the qualifier family invites.

**`.exact=on` REMOVES records and REORDERS the ones it keeps.** Measured
over COMPLETE result sets on pools small enough to read to the end
(`dev/probe-search-qualifiers.ts` section B), scoring each shared record's
position among the shared set in fuzzy order against its position in the
exact list — both run 1..N, so removal cannot itself move anything:

| Population (`surname`, marriage) | Fuzzy → exact rows | Exact-only rows | Records displaced |
|---|---|---|---|
| Brazil / `Bochenek` | 521 → 81 | **0** | **0** |
| England / `Pocklington` | 469 → 423 | **0** | **54**, the largest by 34 positions; 6 of them cross rows carrying a *different* relevance score |

Exact-only is 0 in both: every record the exact search returns is already
in the fuzzy set, so `.exact` is a strict **subset** and cannot surface a
record a fuzzy search buried. That half is settled — but only for the
`surname` qualifier, and only in marriage populations. The reordering half
is real too: 54 records move against a same-query noise floor of 0, so any
prose claiming the qualifier leaves the order alone is contradicted here.

Count inflation is a separate, totals-only argument (no enumeration
required): `Zsigmondy` 108,848 → 634 (172×), `Mingazzini` 40,908 → 1,796
(23×), `Geach` roughly 18.5 million → about 23,200 (**799×**).

For places, no displacement diff was run. What section C recorded is one
target's rank: a county-scoped marriage search measured **about 35,500 fuzzy
against 2 exact, with the target ranked first in both** (rank measured by
record id, not by name). Read that as a single-target observation, not as a
general statement about place ranking.

**Consequences per family:**

| Family | Unqualified behavior | What `.exact=on` costs |
|---|---|---|
| `surname` | Filters, and expands loosely to spelling neighbours | **Can drop the target.** On a record indexed `Neill`, `q.surname=Neal` returns it and `q.surname=Neal&q.surname.exact=on` returns **0**. Fuzzy matching is the mechanism that bridges an index misspelling — the commonest reason a record cannot be found |
| `givenName` | Filters, and expands. It bridges standardized abbreviations (an unqualified `fatherGivenName=William` returned `Wm:52 Wm.:31` in a 300-result survey, re-measured 2026-08-08 after a father-detection fix in the probe). It also reaches period diminutives: membership tests on 2026-08-08 (probe section E) returned the diminutive's own record from the fuzzy search for the formal name 8 times out of 8, across Elizabeth→Betty, Margaret→Peggy and Mary→Polly. **The limit is rank, not coverage** — each record was ranked only within its own pool — the best at rank 347 in a pool of 1,019 (2 of the 8 fell inside the 500-deep scan), the other six unseen within that scan in pools of 55,514, 90,037 and 219,494, so a top-N sample cannot establish what the expansion reaches (an earlier revision of this row concluded "no `Betty`" from exactly such a sample). Narrowing works: with the query narrowed on the surname to a 227-row set read in full, the bound `Betty` record was present, at rank 103. Nothing widens the expansion — qualifiers only subtract — so to surface a diminutive, narrow the query until the pool is scannable or search it as its own `givenName` value. **Initials, in the one direction that is measured:** an initials *value* reaches its transposition — `I.verdict:.exact pins the initials ORDER` is CONFIRMED (ENUMERATED), the transposed record present in the fuzzy set and absent from the `.exact` set, both read to the end. Whether a **spelled-out** query reaches records indexed as initials only is unmeasured, and `I.verdict:fuzzy swallows initials into spelled-out names` reads NO for the converse direction, so do not state it. The sampled `J W:66 W J:29` forms breakdown is a 100-row sample of a 1,025,885-row pool and is indicative only | Excludes every variant, including the nicknames the default *does* reach; the abbreviation figures in the middle column are a 300-row sample of a pool too large to enumerate, so treat the size of that loss as indicative |
| relative names (`father*`, `mother*`, `spouse*`, `parent*`, `other*`) | **Keep-matching / keep-silent / drop-contradicting** — see below. Enumerated for `father*`, `spouse*`, `mother*` and `parent*`, on marriage records in two countries (Brazil, England) — see the exact-match rule above for which verdict covers which family. `other*` is excluded by decision, not untried: `R.verdict:other names behave like the four kinship families` reads NOT MEASURED | Drops the silent records *and* variant forms the unqualified search did reach: on a pool read in full, `João Baptista` and `Thiago J` are present unqualified and absent from the `.exact` set. Whether it drops indexed **abbreviations** specifically is NOT MEASURED — that enumerated unqualified set contained no abbreviated form to drop, and the `Wm:52 Wm.:31` of 300 that stood here is a sample of a pool too large to enumerate |
| `<event>Place` | Expands upward far enough that a county scope barely discriminates — from the same query, the **wrong** Arkansas county returned the same total as the right one to within 0.1% (about 35,500 each). Two *different* English counties measured counts 0.001% apart (`dev/explore-wildcard-scope.ts`), so treat an unqualified county scope as no scope at all | It makes the count meaningful. Its effect on ordering was not measured beyond one target, which ranked first either way. Useful mainly where a total has to mean something (an exhaustiveness claim) |
| `<event>Year` | An unqualified range matches by **estimate overlap**: a record with no year of its own carries an estimated date range (from the dated facts of others on it) and is returned whenever it overlaps — so no record is kept regardless of the range (`H.verdict:index-silent personas exist` = NO), and an unqualified range reliably *includes* estimate-dated records — for the birth, death and marriage families; record-index **residence** is collection-dependent (`Q.bands:records-residence` = every row dated, `.exact` changes nothing, so `Y.verdict:generalises past birth (impossible-range)` = DOES NOT GENERALISE reads that one pool; `Q.bands:records-uscensus-residence` = `.exact` drops a meaningful fraction), behaving like the rest wherever records are dated only through others. `any` was never tested | `.exact` keeps only records whose indexed date is inside the range, dropping the estimate-overlap matches — a reliable *exclude* (`H.verdict:.exact requires the indexed date inside the range`). A cohort that is not always small — up to roughly a quarter of a census pool — has no indexed date in the swept span and is reached by no bounded range, so read the results back rather than trust a range to gather them; whether `.exact` also drops in-range *approximate* dates is unmeasured. Use only with a firm date |
| `recordCountry` | **Already strict** — `q.recordCountry=Narnia` returns 0 rather than being ignored | No flag exists and none is needed |
| `recordSubdivision` | **Already strict**, measured the same way as `recordCountry`: a nonexistent subdivision returns 0 rather than being ignored, and a real one (`Alabama`) cut a 13,644,213 country total to 325,982. It is sent as `f.recordSubcountry`: `q.recordSubcountry` returns 0 for a hyphenated subdivision (`Norway,Aust-Agder`: 0 under `q.`, 240,388 under `f.` — `verdict:q. zeroes a hyphenated subdivision`, `verdict:f. honours a hyphenated subdivision`). Note the scope — this establishes only that the value is *honoured*, not how a place scope EXPANDS. Whether dropping to a state-level scope rescues a search that nils at county level is a separate, unfinished place investigation and is not answered here | No flag exists and, on this evidence, none is needed |

**Relative names keep records where the relative is absent.** This is
correct as designed, and worth stating because it is invisible to the
caller. A 300-result survey on the father's given name — **SAMPLED**, from a
pool far too large to enumerate, so read the columns as indicative and the
enumerated version below as the finding:

| Query | Results naming a father | Top father names |
|---|---|---|
| baseline (no father term) | 262 | `John:54 William:22 James:17` |
| `q.fatherGivenName=William` | 283 | `William:192 Wm:52 Wm.:31` |
| …plus `.exact=on` | 295 | `William:294` (no `Wm`/`Wm.`) |
| real but rare (`Zachariah`) | 7 | `Zachariah:2 Zachie:1 Zacharius:1` |
| gibberish father name | **1** | `Jno:1` |

Re-measured 2026-08-08. The earlier figures (104 / 287 / 300 / **0**) were
artifacts of the probe's father detection falling back to a role regex —
`person.gender` is an object, so a string comparison against it never fired.
The column counts records that *name* a father, which is a lower bound on
father-bearing: a record can carry an indexed parent with no readable name.
Measured the same day, the gibberish row names no father in 299 of 300 but
only 292 carry no indexed parent at all.

The gibberish row — 1 father-bearing result of 300 sampled — points the
same way, and the question was then settled by enumeration rather than
sampling. Reading whole result sets to the end on two marriage populations
(Brazil / `Bochenek`, 521 rows; England / `Pocklington`, 469 rows) and on the
`father`, `spouse`, `mother` and `parent` families: an unmatchable name left
**zero** records naming a different relative, retained exactly the records the
baseline was silent about, and — wherever the baseline held a real relative
name to draw from — a real name returned matching records. Retention therefore
equals the baseline's silent share: for `father`, 70.2% against 70.2% (Brazil)
and 92.8% against 92.8% (England); for `mother`, 70.1% against 70.1% and 99.1%
against 99.1%; for `parent`, 70.1% against 70.1% and 92.8% against 92.8%; for
`spouse`, 10.2% against 9.8% and 81% against 81%. That is what makes the
between-relative difference an artifact of how often each is indexed, not a
property of the parameter. The one leg not exercised is the real-name control
for `mother` in England: that pool indexes no mother given name at all, so there
was none to draw — the keep-silent side still held (99.1% against 99.1%), and
the presence requirement is confirmed for `mother` on Brazil alone.

So an unqualified relative name keeps matching records, keeps records where
that relative was never indexed, and drops contradicting ones — the right
trade, since absence in an index is not disconfirming and sparse entries
often omit parents. **A caller cannot currently tell the first case from the
second:** a father-anchored hit may contain no father at all.

These semantics are **not** unit-testable — the URL-shape tests assert
the string the tool builds, never that FamilySearch honors it. They are
reproduced by `dev/probe-search-qualifiers.ts`.

**Response shape:**

```
response.results                                              -> total match count
response.index                                                -> current offset (0-based)
response.links.next?.href                                     -> next-page URL (omitted on last page)
response.entries[]
  .id                                                         -> persona ID (e.g. "6K9K-3HN9")
  .score                                                      -> relevance score (number)
  .confidence                                                 -> 1-5 (number)
  .hints[]                                                    -> tree-person match suggestions
    .id                                                       -> ark of a tree person (e.g. "ark:/61903/4:1:GQWZ-GPX")
    .stars                                                    -> 0-5 match confidence
  .content.gedcomx.persons[]                                  -> can have multiple entries on household records
    .principal                                                -> boolean (multiple principals possible per record)
    .id                                                       -> internal ID (e.g. "p_298200778681")
    .display                                                  -> pre-normalized fields
      .name                                                   -> string
      .gender                                                 -> "Male" | "Female"
      .birthDate                                              -> string (e.g. "12 February 1809")
      .birthPlace                                             -> string
      .deathDate                                              -> string (when known)
      .deathPlace                                             -> string (when known)
      .role                                                   -> "Principal" | other
    .names[0].nameForms[0].fullText                           -> fallback name
    .gender.type                                              -> URL form (often missing)
    .facts[]
      .type                                                   -> URL, e.g. "http://gedcomx.org/Birth"
      .date.original                                          -> string
      .place.original                                         -> string
      .value                                                  -> string (for non-event facts)
    .identifiers["http://gedcomx.org/Persistent"][0]          -> ark URL of the persona
  .content.gedcomx.sourceDescriptions[]
    [0]                                                       -> the COLLECTION
      .resourceType                                           -> "http://gedcomx.org/Collection"
      .about                                                  -> "https://familysearch.org/collections/{id}"
      .titles[0].value                                        -> collection name
    [1]                                                       -> the RECORD
      .titles[0].value                                        -> record description
      .identifiers["http://gedcomx.org/Persistent"][0]        -> record ark URL
```

Some entries have multiple persons (e.g., census records list a
whole household). The mapping logic below picks the right person
for the entry.

---

## Mapping Logic

For each `entry` in `response.entries`:

1. **Find the persona this entry represents.** Take the entry's
   `id` (e.g., `"6K9K-3HN9"`) and find the person in
   `entry.content.gedcomx.persons[]` whose
   `identifiers["http://gedcomx.org/Persistent"][0]` ends in that
   ID. If no match, fall back to the first `principal: true`
   person. If still no match, skip the entry.

2. `recordId` ← the persona's Persistent ARK
   (`person.identifiers["http://gedcomx.org/Persistent"][0]`), normalized to
   canonical `ark:/61903/1:1:...` form. Falls back to constructing
   `ark:/61903/1:1:<entry.id>` when the represented person carries no
   Persistent identifier.

3. `personName` ← `person.display?.name`, falling back to
   `person.names[0].nameForms[0].fullText`.

4. `score` ← `entry.score`. `confidence` ← `entry.confidence`.

5. `sex` ← `person.display?.gender` if present (already `"Male"`
   or `"Female"`); otherwise the last path segment of
   `person.gender?.type`; otherwise undefined.

6. `birthDate` ← `person.display?.birthDate`, falling back to the
   `original` field of the `person.facts[]` entry whose `type`
   ends in `"/Birth"`. Same pattern for `birthPlace`, `deathDate`,
   `deathPlace`.

7. `events[]` ← every `person.facts[]` whose type isn't Birth or
   Death:
   - `type` ← last path segment of `fact.type`
   - `date` ← `fact.date?.original`
   - `place` ← `fact.place?.original`
   - `value` ← `fact.value`
   - Skip facts with none of date / place / value.

   Then, when the persona has an `id`, append the facts of every
   `gedcomx.relationships[]` entry whose `type` ends in `"/Couple"` and
   whose `person1.resource` or `person2.resource` (leading `#` stripped)
   equals that `id`, in document order, mapped the same way. Every fact
   type on the Couple is taken (Marriage, MarriageRegistration, Divorce…);
   ParentChild facts are not. A Couple-derived event whose `type` and
   `date` match an event already in `events` is the person-level copy of
   the same fact: it is not appended, but supplies the `place` or `value`
   each matching copy lacks (FamilySearch repeats identical events, and
   filling one copy would stop them collapsing as exact duplicates). Matching on `type` alone would hide a second,
   different marriage. An undated event matches only an undated event
   with the same `type`, `place` and `value`, so two undated marriages at
   different places are both kept. The event carries no marker of where
   it came from.

8. (The persona ARK is surfaced as `recordId`; see step 2. There is no
   separate URL field.)

9. **Collection fields** ← from the `sourceDescriptions[]` entry
   whose `resourceType` is `"http://gedcomx.org/Collection"`:
   - `collectionUrl` ← `sd.about`
   - `collectionId` ← parsed from the URL path
     (`/collections/{id}` → `id`)
   - `collectionTitle` ← `sd.titles[0].value`

10. **Record fields** ← from the next `sourceDescriptions[]` entry
    (typically `[1]`):
    - `recordTitle` ← `sd.titles[0].value`
    - `recordArk` ← `sd.identifiers["http://gedcomx.org/Persistent"][0]`,
      normalized to canonical `ark:/61903/...` form

    Both are undefined if the record-level entry is missing.

11. `treeMatches[]` ← `entry.hints?.map(h => ({
    treePersonId: <h.id with the "ark:/61903/4:1:" prefix stripped>,
    stars: h.stars }))`, sorted by `stars` descending. The
    extraction is "take everything after the last `:`" — e.g.,
    `"ark:/61903/4:1:GQWZ-GPX"` → `"GQWZ-GPX"`. Empty array when
    `hints` is absent.

12. `gedcomx` ← `entry.content.gedcomx` passed through `toSimplified()`
    (`src/utils/gedcomx-convert.ts`). The output conforms to
    `SimplifiedGedcomX` as defined in `simplified-gedcomx-spec.md`. Omitted
    when the entry has no `content.gedcomx`.

13. `primaryId` ← `person.id` (the persona resolved in step 1). It always
    matches one of `gedcomx.persons[].id`, since `toSimplified` preserves
    person ids. Omitted when that persona carries no `id`.

14. `batchNumber` ← the `text` of the first value in
    `entry.content.gedcomx.fields[]` whose `labelId` is `"FS_UDE_BATCH_NBR"`.
    Read off the RAW gedcomx, not `result.gedcomx`: `toSimplified` does not
    carry the root `fields[]` into the simplified document. Matched on
    `labelId` alone — **not** on the field's `type` URI, which is spelled both
    `UdeBatchNbr` and `UdeBatchNumber` across collections. Only the ROOT array
    is read; the `fields` on persons/names/facts/places carry other content.
    Omitted when no such field is present, which is the common case. See
    [`batchNumber`](#batchnumber--the-only-route-to-a-batch-you-can-enumerate).

**Top-level fields:**

- `query` ← echo of input (only fields the caller supplied).
- `totalMatches` ← `response.results`.
- `paginationCappedAt` ← `4999` (constant). Staged file only; the answer drops it.
- `returned` ← `entries.length`.
- `offset` ← `response.index ?? 0`.
- `hasMore` ← `response.links?.next?.href != null`.
- `results` ← the mapped `RecordSearchResult[]`.

---

## Error Handling

| Condition | Behavior |
|-----------|----------|
| No anchor field present | Throw: `"search needs at least one anchor: surname, recordCountry or batchNumber. Searches without an anchor are too expensive on the FamilySearch API."` |
| `batchNumber` combined with `recordCountry` or `recordSubdivision` | Throw: `"do not combine batchNumber with recordCountry or recordSubdivision: a batch anchors on its own, and a record-jurisdiction filter that does not match the batch silently returns 0 (indistinguishable from a wrong batch). Drop them and send the batch alone; narrow with surname if needed."` |
| `count` outside `[1, 100]` | Throw: `"count must be between 1 and 100."` |
| `offset` negative | Throw: `"offset must be non-negative."` |
| `offset + count > 4999` | Throw: `"offset + count must be <= 4999 (FamilySearch search depth limit). Narrow the query instead of paging deeper."` |
| Year input not a 4-digit year | Throw: `"<field> must be a 4-digit year (e.g., 1809)."` |
| `<event>YearFrom` without `<event>YearTo` (or vice versa) | Throw: `"<event>YearFrom and <event>YearTo must be provided together."` |
| `<event>YearFrom > <event>YearTo` | Throw: `"<event>YearFrom must be <= <event>YearTo."` |
| `recordSubdivision` without `recordCountry` | Throw: `"recordSubdivision requires recordCountry."` |
| `sex` not in `{Male, Female, Unknown}` (case-insensitive) | Throw: `"sex must be 'Male', 'Female', or 'Unknown' (case-insensitive)."` |
| `maritalStatus` not in the four allowed values (case-sensitive) | Throw: `"maritalStatus must be exactly one of: 'Married', 'Single', 'Divorced', 'Widowed' (case-sensitive)."` |
| `recordType` not in the eight allowed values or the six plan-item values | Throw: `"recordType must be one of: birth, marriage, death, census, immigration, military, probate, other (a plan item's vital_record, church, cemetery, land, court or tax is also accepted)."` |
| A birth range that excludes a candidate an earlier search for the same subject returned, the subject being the call's `subjectId` or, with none, a project subject whose tree birth year its range includes (see "A birth range may not exclude a candidate already found") | Throw, before any request: `"Refused: the birth range <from>–<to> excludes a candidate an earlier search for <subjectId> already returned: <name> (<recordId>), born <year>, from <log_id>. …Search again with no birth range, or with one that includes <years>."`, plus, for a call with no `subjectId`, `" This call names no subjectId; its range includes <subjectId>'s tree birth year, so it is judged as a search for <subjectId>."` |
| Not authenticated | Let `getValidToken(principal)` throw its LLM-instruction error. |
| API returns 401 | Throw: `"FamilySearch session not accepted; call the login tool to re-authenticate."` |
| API returns 403 with the firewall's body (JSON `errorCode: "15"`, read by `readForbidden` in `utils/fs-forbidden.ts`) | Throw: `"FamilySearch's firewall blocked the request (403). This is NOT an empty result — coverage is unknown. (status 403; body: ${snippet})"`. It names no cause: every build sends `BROWSER_USER_AGENT`, so a User-Agent fault is not shown. The tail carries the firewall's `incidentId` to the feedback bundle. The e2e preflight FAILs on `blocked the request`. |
| API returns any other 403 (empty, non-JSON, or another `errorCode`) | Throw: `"FamilySearch refused this record search (403). This is NOT an empty result — coverage is unknown. The same search may be answered if tried again later. (status 403; body: ${snippet})"`, where `snippet` is the body's first 120 characters, whitespace collapsed. It names no WAF, User-Agent or build: the header is the constant `BROWSER_USER_AGENT`, and the same header is answered around such a refusal. **The `(status 403; body: …)` tail is how these refusals are diagnosed** — it reaches the feedback bundle on every surface — so do not tidy it away. The e2e preflight WARNs on `refused this record search`. |
| API returns 400 | Read response body as JSON, extract `body.errors[]`, join with `; `. Throw: `"FamilySearch search rejected the query: ${detail}."` Fall back to a generic message if the body isn't parseable. |
| API returns 429 or 5xx | Transient. Retried by `fetchWithRetry` (up to 3 attempts, capped by a 10s budget). If 429 persists after retry exhaustion, throw: `"FamilySearch rate limit reached and did not clear within the retry budget. Wait a minute and try again."` For a connector caller (self-hosted beta E4) a 429 also pauses that user, so its retry usually ends in the local refusal below instead. If 5xx persists, throw: `"FamilySearch record search did not complete after retries (FamilySearch search API error: ${status} ${statusText}). This is a transient failure, NOT an empty result — coverage is unknown."` |
| Request times out (per-attempt `AbortSignal.timeout`, 25s) | Not retried: a 25s attempt outlasts `fetchWithRetry`'s 10s budget (`DEFAULT_RETRY_BUDGET_MS`), so the loop stops after it. Throw: `"FamilySearch record search timed out after 25s and was not retried. This is a transient failure, NOT an empty result — coverage is unknown."` The seconds are the attempt's own timeout (shorter inside a place expansion's shared deadline), and `and was not retried` is said only when that timeout is at least the retry budget. The e2e preflight WARNs on `record search timed out`. |
| `fetch` rejects (network error) | Transient. Retried by `fetchWithRetry` within its 10s budget. If still failing, throw: `"FamilySearch record search did not complete after retries (network or transient error): ${detail}. This is a transient failure, NOT an empty result — coverage is unknown."` |

For every row above, the distinguishable message is the point: a refused or timed-out search must never look like an exhaustive one that found little.
| API returns other non-OK status (non-retryable, e.g. 404 or other 4xx) | Throw: `"FamilySearch search API error: ${status} ${statusText}"`. A 429 that outlives the retry budget gets its own message (see above); other non-retryable statuses reach here directly. |
| A local refusal before an attempt (the first, or a retry after the 429 that paused this user): the shared FamilySearch budget is spent, or this connector user is paused after a 429 (self-hosted beta E4) | Rethrown unchanged, never rewrapped as a transient failure, so it keeps its marker: `"FamilySearch asked this account to wait; try again in about N seconds."` or `"The server's shared FamilySearch request budget is spent; try again in about N seconds."` |
| API returns 200 with empty `entries` | Return `{ ..., totalMatches: <upstream>, returned: 0, results: [], hasMore: false }`. |

---

## Caching

No caching of searches. Search queries are query-specific and
high-cardinality — caching wouldn't pay off and would risk staleness
when new records are added. The place lookups behind a place
expansion are cached, in the resolver's in-process maps
(`src/utils/place-resolver.ts`), so a place searched again costs no
Places API request.

---

## Files

### `packages/engine/mcp-server/src/types/record-search.ts`

API response types (`FSSearchResponse`, `FSSearchEntry`, `FSPerson`,
`FSDisplay`, `FSFact`, `FSSourceDescription`, `FSHint`,
`FSRecordRelationship`) and tool I/O types (`RecordSearchInput`,
`RecordSearchResult`, `RecordSearchEvent`, `TreeMatch`,
`RecordSearchToolResponse`).

`FSGedcomx` carries the entry-level `fields[]` array — the batch number's
home — typed with the shared `GedcomXField` from `types/gedcomx.ts`.

`FSRecordRelationship` declares `FSGedcomx.relationships`, read for the
facts of the persona's Couple rows (mapping rule 7). Endpoints are matched
on `resource: "#<persona id>"`; the payload also carries `resourceId`,
which is not read and so not declared.

### `packages/engine/mcp-server/src/types/relative-terms.ts`

`KinPrefix`, `KinTerm`, `RelativeTermStatus`,
`RelativeTermFinding`, `RelativeTerms`. A third module rather than either
tool's own types file: `types/record-search.ts` already imports from
`types/rank-search-matches.ts`, which imports nothing, so declaring these in
either and importing from the other would make the two mutually importing.

### `packages/engine/mcp-server/src/tools/record-search.ts`

- `recordSearchToolSchema` — MCP tool schema (the JSON above).
- `recordSearchTool(input, principal, opts?)` — main entry point: validate,
  expand the place, fetch, merge, map, return. `opts.expandPlaces: false`
  (internal, not on the MCP schema) searches the place as typed only; the
  probes that measure FamilySearch's own place matching pass it.
- `validateInput(input)` — anchor rule + per-field validation.
  Throws LLM-aimed errors.
- `applyAltNameAutoPair(input)` — fills the missing alt half
  (`givenNameAlt = givenName` if only `surnameAlt` is set; mirror
  for the inverse).
- `buildSearchUrl(input)` — query-parameter builder. Maps each
  input field to its `q.*` / `f.*` parameter, applies `.exact`
  modifiers, encodes values, applies the default `m.*` flags.
- `mapEntry(entry, terms?)` — `FSSearchEntry → RecordSearchResult` mapping
  (the 11-step procedure above). `terms` is the `KinTerm[]` from
  `suppliedKinTerms` — a prefix plus the names the caller gave, which `other`
  resolves against; omitted, no `relativeTerms` is emitted.
- `extractEvent(fact)` — `FSFact → RecordSearchEvent`.
- `findRepresentedPerson(entry)` — the persona match used in step 1 of mapping.
  Returns `{ person, anchor }`, where `anchor` is `"ark"` for a positive
  identification and `"principal"` for the fallback guess. `relativeTerms`
  refuses to resolve on a `"principal"` anchor.
- `suppliedKinTerms(input)` — which relative terms the caller supplied a *name*
  for, and the names. Ignores the `*Exact` booleans. `other` needs the names
  themselves; the four role-based prefixes ignore them.
- `resolveRelativeTerms(gedcomx, primaryId, terms, anchor)` — pure resolver
  over the simplified doc. See the `relativeTerms` section above.
- `parseUpstreamErrorBody(body)` — pull `errors[]` from a 400
  response body.

### `packages/engine/mcp-server/src/utils/surname-variant-hints.ts`

- `surnameVariantHints(input, out)` — the whole `surnameVariantHints` rule:
  trigger and content. Import-free, because the eval mock runs it out of the
  compiled build.
- `patronymicVariants(surname)` — the abbreviated forms of one surname, or `[]`.
- `searchFoundNobody(out)` — the did-not-identify-the-subject test, shared with
  `jurisdictionHints` in `record-search.ts`.
- `SURNAME_FIELDS`, `PATRONYMIC_ABBREVIATIONS`, `SURNAME_VARIANT_HINTS_NOTE`.

### `packages/engine/mcp-server/src/utils/candidate-exclusion.ts`

- `candidateExclusionRefusal(input)` — the refusal message, or null. Called by
  `recordSearchTool` before any request, and by the eval mock out of the
  compiled build.
- `excludedCandidates(input)`, `candidateExclusionMessage(input, excluded)`,
  `CANDIDATE_PAGE_MAX`. Tests: `tests/utils/candidate-exclusion.test.ts`.

### `packages/engine/mcp-server/src/utils/search-advice.ts`

- `searchAdvice(input, out)` — everything `record_search` adds to say how to
  search next, keyed `patronymicSearch`, `childrenSearch`, `census`
  (`SEARCH_ADVICE_KEYS`, the serialization order). The eval mock runs it out of
  the compiled build.
- `patronymicSearchNote(input, out)`, `childrenSearchNote(input)`.

### `packages/engine/mcp-server/src/utils/census-note.ts`

- `censusNote(input)` — the `census` block, from the arguments and
  `data/census-table.ts`.

### `packages/engine/mcp-server/src/index.ts`

Register `recordSearchTool` following the existing tool pattern (import,
ListTools, CallTool — same as `place_search`, `collections_search`).

---

## Testing

### `tests/tools/record-search.test.ts`

| # | Test case | What it verifies |
|---|-----------|------------------|
| 1 | Returns ranked results for surname + givenName | Happy path |
| 2 | Returns results for country-scoped search (`recordCountry` only, no surname) | Anchor rule — recordCountry qualifies |
| 3 | Returns results for surname + alt-name UNION (`surnameAlt` only) | Single-alt UNION + auto-pair fills `givenNameAlt` |
| 4 | Returns results for surname + alt-name UNION (`givenNameAlt` only) | Auto-pair fills `surnameAlt` |
| 5 | Throws when no anchor is supplied (only givenName + birthPlace) | Anchor rule rejection |
| 5a | `batchNumber` alone satisfies the anchor rule | Batch anchors by itself |
| 5b | The anchor error names `batchNumber` | Error must not omit an accepted anchor |
| 5c | Rejects `batchNumber` combined with `recordCountry` | Structural anchor for the pairing rule — prose alone decays (architecture.md §3.1) |
| 5e | Rejects `batchNumber` combined with `recordSubdivision` | Same class of jurisdiction filter, same silent-zero risk; caught in one step rather than via the requires-recordCountry detour |
| 5d | Allows `batchNumber` combined with `surname` | 5c must not be satisfied by rejecting every companion field |
| 6 | Throws when count > 100 or count < 1 | Bound check |
| 7 | Throws when offset + count > 4999 | Pagination cap |
| 8 | Throws when `<event>YearFrom` is supplied without `<event>YearTo` | Range pair validation |
| 9 | Throws when `<event>YearFrom > <event>YearTo` | Range order validation |
| 10 | Throws when `recordSubdivision` is supplied without `recordCountry` | Subdivision pair validation |
| 11 | Throws on `sex` other than Male/Female/Unknown (case-insensitive) | sex enum validation |
| 12 | Throws on `maritalStatus` other than the four allowed values (case-sensitive) | maritalStatus enum validation |
| 13 | Throws on `recordType` other than the eight allowed values | recordType enum validation |
| 13a | Throws on an inherited `Object.prototype` key (`"constructor"`) as `recordType` | recordType enum validation, own-property only |
| 13b | Never emits a non-numeric `f.recordType`, even when `buildSearchUrl` is called without `validateInput` | Emit-site invariant |
| 14 | Builds URL with all `q.*` params correctly | Param mapping |
| 15 | `surnameExact=true` emits both `q.surname.exact=on` and `q.surname.exact.1=on` when `surnameAlt` is set | Modifier + cardinality stack |
| 16 | `birthYearExact=true` emits `q.birthLikeDate.exact=on` | Year-exact mapping |
| 17 | `birthPlaceExact=true` emits `q.birthLikePlace.exact=on` | Place-exact mapping |
| 18 | `recordSubdivision` is composed into `f.recordSubcountry=<country>,<subdivision>`, and no `q.recordSubcountry` is sent | Subdivision composition |
| 18b | A hyphenated `recordSubdivision` (`Aust-Agder`) is sent as `f.recordSubcountry=Norway%2CAust-Agder` | Hyphenated subdivision |
| 19 | `recordType="marriage"` maps to `f.recordType=1` | Record-type enum mapping |
| 19a | Each plan type sends its upstream types, one `f.recordType` each (land 7; tax 7, 3; court 7, 6; vital_record and church 0, 1, 2; cemetery 2) | Plan-item record types |
| 19b | An upstream `recordType` still sends exactly one `f.recordType` | Plan-item record types |
| 19c | The schema enum lists the six plan-item values | Plan-item record types |
| 20 | Default flags `m.queryRequireDefault=on` and `m.defaultFacets=off` are sent on every request | Default flag enforcement |
| 20a | The `.exact=on` **semantics** documented under "What `.exact=on` actually does" are NOT asserted here — the URL-shape rows above check the string the tool builds, never that FamilySearch honors it. Reproduced by `dev/probe-search-qualifiers.ts` against the live API | Live-behavior evidence trail (deliberately outside vitest) |
| 21b | `imageGroupNumber` maps to `q.filmNumber` | Film-number param mapping |
| 21c | `imageGroupNumber` accepts split DGS format | Split DGS format passthrough |
| 21d | `batchNumber` maps to `q.batchNumber` | Batch-number param mapping |
| 21e | `batchNumber` passes through unaltered whatever shape it is given (letter + 6 digits, dashed, all-numeric, leading zero) | Shape passthrough — the tool must not reformat a batch, and a leading zero must survive |
| 21 | Throws auth error when not authenticated | Auth propagation |
| 22 | Throws on 400 with extracted error-body detail | API validation errors |
| 23 | Falls back to generic 400 message when body isn't parseable | Defensive parsing |
| 24 | Throws on 401 with re-login guidance | Token-expired path |
| 25 | Throws the firewall message, with its body tail, only on a 403 whose body carries `errorCode: "15"` — no User-Agent or build wording; any other 403 throws the refusal with its `(status 403; body: …)` tail | Firewall block vs. refusal |
| 26 | Returns empty results when entries is empty | Zero-match handling |
| 27 | Maps entry → RecordSearchResult correctly using `display{}` first, `facts[]` fallback | Field mapping |
| 28 | Surfaces `treeMatches` from `entry.hints` sorted by stars descending, and reaches `ranked[].treeMatches` on a `subjectId` search | Tree-match surfacing — the subject-named case is the one that reads `ranked`, not `results` |
| 29 | Resolves the represented persona by ark suffix when there are multiple principals | Multi-principal handling |
| 30 | Sets `hasMore: true` when `links.next` exists | Pagination flag |
| 31 | Echoes `totalMatches`, and `query` when nothing staged; never `paginationCappedAt` | Total-count surfacing |
| 35 | `father: absent` when the record names only the mother | **The issue's case.** `absent` must stay reachable |
| 36 | `father: absent` when the record names no parents at all | The other route to `absent` |
| 37 | `father: present` with the parent's name | Positive path |
| 38 | `unknown`, not `absent`, when the parent carries no `gender` key | False-denial guard (shape 1) |
| 39 | `unknown`, not `absent`, when `gender` is the literal `"Unknown"` | False-denial guard (shape 2) |
| 40 | The sex gate does not leak into the sex-agnostic `parent` prefix | Prefix isolation |
| 41 | `unknown` for every prefix when the persona has no id | `unknown` trigger 1 |
| 42 | `unknown` for every prefix on the `principal` anchor fallback | `unknown` trigger 2 |
| 43 | `unknown` when `relationships` is missing **or** `[]` | `unknown` trigger 3 |
| 44 | `mother` is not satisfied by a male parent | Sex discrimination |
| 45 | `spouse` reports the *other* Couple endpoint, not the persona | Couple symmetry |
| 46 | `spouse: unknown` when both endpoints are the persona | Degenerate Couple row |
| 47 | `spouse: absent` when there is no Couple row | Negative path |
| 48 | `name` joins given + surname and tolerates a missing surname | Name derivation |
| 49 | `relativeTerms` emitted only when a relative *name* was supplied | `*Exact` alone does not count |
| 50 | `other` resolves by name match against co-people | No relationship role exists |
| 51 | `other` is `unknown`, not `absent`, when no co-person name matches | Exact compare vs FS's fuzzy one |
| 52 | `other` matches across case and punctuation | `Wm.` vs ` wm ` |
| 53 | `other` is `absent` only when the record has no co-person | The one reachable denial |
| 54 | `other` still answers when the relationship graph is missing | It reads `persons[]`, not the graph |
| 55 | Survives the staged slim block, inline **and** in the sidecar on disk | The integration the design turns on |
| 56 | `batchNumber` read when the type is spelled `UdeBatchNbr` | One of the two live spellings |
| 57 | `batchNumber` read when the type is spelled `UdeBatchNumber` | The other live spelling — a one-spelling matcher misses these collections |
| 58 | Read on an unknown type spelling, keyed on `labelId` alone | Pins the design: a third spelling must not silently return nothing |
| 59 | Person-level `fields` (`PR_AGE`, `Role`) never yield a batch | Only the gedcomx ROOT array is the batch's home |
| 60 | Field omitted entirely on a record that traces to no batch | Absence is not a value; most records have none |
| 61 | Read past other root fields (`FilmNumber`, `RecordGroup`, `UniqueId`) | Position independence within the array |
| 62 | Survives the staged slim block, inline **and** in the sidecar | The staged case is the normal one; proven by sabotage |
| 63 | Reaches `ranked[].batchNumber` on a `subjectId` search | The projection a subject-named search actually reads |
| 64 | `results` is ALWAYS present and complete, and carries the ranking annotation when ranking ran | There is one row list, so the failure to guard against is a row going missing rather than a row being duplicated. `tests/utils/staged-compaction.test.ts` pins that no row is ever dropped, that an unscored row trails the scored ones rather than vanishing, and that `ranked` gives up `matches` once the rows carry the scores. The earlier conditional-drop design and its `record-search-ranked-drop.test.ts` were removed with it. |
| 65 | `surnameVariantHints` emitted for `ut_search_records_023`'s inputs (`surname: "Halsteinsdatter"`, `collectionId: "1468080"`, nil), with no project | The issue's case; needs no `projectPath` |
| 66 | Emitted on `spouseSurname` when the bride is the secondary party | The shape the real index answers |
| 67 | Serialized immediately before `results` | Key order |
| 68 | Silent on a nil `Neal` and a nil `Johnson` | Non-qualifying surname; pins the rejected `-son` case |
| 69 | Silent when the search found records and no ranking ran | Trigger is "did not find the subject", not "any search" |
| 70 | Fires on rows + `subjectResolvable: false`, says "did not identify the subject", precedes `results`, and is absent from the staged sidecar | The one branch that stages, so the only place "never staged" can be shown |
| 71 | Emitted on `surnameAlt`, the maiden-name union | The field a woman's patronymic most often travels in |
| 72 | `searchFoundNobody` true on a nil and on rows with `subjectResolvable: false`, false otherwise | One test for both hints |
| 73 | A Marriage only on the persona's Couple reaches `events` | The issue's case; persona on `person2` |
| 74 | A Couple the persona is not an endpoint of (the parents') contributes nothing | Endpoint filter; the persona has no Couple of its own, so dedup cannot mask a missing filter |
| 75 | A Marriage on both the persona and the Couple appears once, with the Couple's place | type + date dedup; the kept copy gains the place it lacked |
| 76 | A Couple Marriage with a different date is kept beside the persona's | Rejects a type-only dedup |
| 77 | A `projectPath` search keeps the Couple-derived event, inline and in the sidecar | Compaction deletes `gedcomx` from the inline rows, so the event must already be in `events` |
| 78 | A persona with no `id` gets no Couple events, even from a Couple with no `resource` | A missing ref must not equal a missing id |
| 79 | Undated Marriages on two Couples at different places are both kept | An absent date must not make two marriages equal |
| 80 | An undated Marriage on both the persona and the Couple appears once | Undated dedup on the whole event |
| 81 | A repeated persona fact gets the Couple's place on every copy, so compaction collapses it | Filling one copy would leave two non-identical events |
| 82 | The persona on `person1` of its Couple is matched | Every other case puts it on `person2` |
| 83 | A duplicate Couple fact fills the kept copy's missing `value` | The `value` half of the fill |
| 84 | A fact on the persona's ParentChild row is not an event | The `/Couple` type filter |
| 85 | A search with no `projectPath`, and one whose staging failed, return compacted rows: no `gedcomx`, no `collectionUrl`, titles in `collections` | Every answer is compacted, staged or not |
| 86 | The Dixon fixture's 100-row page, served with no `projectPath`, serializes under 40k characters, and a staged call still writes full `gedcomx` to the file | The overflow the rule exists for; fails on the staged-only rule |

Numbering continues from 31; 32–34 are the staging/`rankingSkipped` tests added
after this table was last extended. Cases 35–55 cover `relativeTerms`; 56–63
cover `batchNumber`; 65–72 cover `surnameVariantHints`, whose rule is also
unit-tested in `tests/utils/surname-variant-hints.test.ts`; 73–84 cover the
Couple-relationship events. The place expansion is the
`searches every name of the place` describe block: it runs the real resolver
against a fake FamilySearch that answers with Rieti's live representation listing.
`placeSearchNames` itself is unit-tested in `tests/utils/place-search-names.test.ts`.

### Smoke-test script

```bash
cd packages/engine/mcp-server
npx tsx dev/try-record-search.ts Lincoln Abraham
npx tsx dev/try-record-search.ts Lincoln Abraham --birth-year 1809
npx tsx dev/try-record-search.ts Smith --collection 1743384 --marriage-year 1830 1850
npx tsx dev/try-record-search.ts --given Mary --country "United States"  # surname-less + country anchor
npx tsx dev/try-record-search.ts Lincoln --alt Todd --given Mary    # maiden+married name
npx tsx dev/try-record-search-film.ts Smith --film 004010852       # film-number filter
npx tsx dev/try-record-search-film.ts Smith --film 004010852 --given John --birth-year 1850

npx tsx dev/probe-batch-field.ts   # evidence trail behind `batchNumber`

# Place expansion: the period name now finds the record indexed under the modern one
npx tsx dev/try-record-search.ts Marchetti --collection 2146202 --type death --death-year 1913 \
  --death-place "Rieti, Perugia, Umbria, Italy" --summary
npx tsx dev/try-record-search.ts Marchetti --collection 2146202 --type death --death-year 1913 \
  --death-place "Rieti, Perugia, Umbria, Italy" --summary --no-expand   # the old single search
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

- `search({ surname: "Lincoln", givenName: "Abraham", birthYearFrom: 1809, birthYearTo: 1809, birthPlace: "Kentucky" })` — top results should be Abraham-Lincoln-named records with `collectionId`, `collectionTitle`, and (for many) `treeMatches` populated.
- `search({ recordCountry: "United States", givenName: "John" })` — should succeed (recordCountry is an anchor).
- `search({ givenName: "John" })` — should fail with the anchor-rule error.
- `search({ surname: "Lincoln", count: 200 })` — should fail with the count-bound error.
- `search({ surname: "Lincoln", offset: 4998, count: 3 })` — should fail with the pagination-cap error (sum 5001).
- `record_search` without logging in — should return the auth error.

### Manual Layer 2 (Claude Code)

- *"Search FamilySearch for Abraham Lincoln, born 1809 in Kentucky."* — Claude calls `record_search` with a tight birth-year range, surfaces the top results.
- *"Find John Smith in Alabama marriage records from the 1830s."* — Claude chains `collections_search` then `record_search`, scoping by `collectionId` + `marriageYearFrom`/`marriageYearTo`.
- *"Look for Mary Todd Lincoln by both her names."* — Claude calls `record_search` with `surname: "Lincoln"` + `surnameAlt: "Todd"` (auto-pair fills `givenNameAlt`).
- *"Show me records that have a tree-person match suggested."* — Claude inspects `treeMatches` in returned results.

### Manual Layers 3 + 4 (Cowork via WSL2 + native Windows)
Standard end-to-end testing per `docs/testing-guides/oauth-tool-testing-guide.md`
template.

---

## What changed from v1 (summary for reviewers)

For anyone comparing this against `docs/specs/search-tool-spec.md`,
the headline changes:

1. **Endpoint switched** from `/platform/records/personas` to
   `/service/search/hr/v2/personas`. Reasons: 100× corpus,
   `f.collectionId` works, cleaner errors. Trade-off: leaner
   per-entry shape, browser-UA requirement.
2. **Anchor rule replaces "surname required"**: `surname`,
   `recordCountry` or `batchNumber` qualifies — and nothing else.
   Reflects the throttling concern (cheap anchors required). An
   earlier draft of this list also named `collectionId`,
   `maritalStatus`, a year-range and `requireFields`; none of those
   was ever accepted by `validateInput`, and the canonical statement
   is the "Anchor rule (design note)" section above.
3. **`collectionId` is a first-class input** (single value only,
   not array — multi-collection results aren't balanced).
4. **`requireFields` modifier input added**. Upgrades any
   `q.*` hint to a hard filter via `.require=on`.
5. **`recordCountry`, `maritalStatus`, `birthYearFrom/To` filter
   inputs added** (true narrowing filters from the search service's
   `f.*` family).
6. **`surnameAlt` / `givenNameAlt` inputs added** for alternate-name
   workflow (cardinality `.1` UNION semantics).
7. **`treeMatches` output field added** — surfaces FS's own
   tree-person match suggestions.
8. **`collectionId`, `collectionTitle`, `collectionUrl` outputs
   added/fixed** — derived from `sourceDescriptions[0]` (the
   collection entry), not the v1-mislabeled `/externalId/easy/` URL.
9. **`recordArk` output added** — the per-record source ark (`1:2:`),
   distinct from the persona ark (`recordId`, `1:1:`). Both in canonical
   `ark:/61903/...` form.
10. **`personaApiUrl` output dropped** — search service has no
    equivalent re-fetch URL. The persona ark itself is the
    persistent identifier.
11. **`birthDate`, `birthPlace`, `deathDate`, `deathPlace`
    surfaced as top-level RecordSearchResult fields** (previously buried
    in `events[]`). Sourced from `display{}` for normalization.
12. **Mapping logic uses `display{}` first**, falls back to
    `facts[]` only when fields are missing. Simpler and more
    reliable.
13. **Mapping finds the persona by ark suffix**, not by picking
    the first principal. Fixes the multi-principal records issue
    flagged in v1 review.
14. **Date inputs are year-only** — same finding as v1, here
    re-confirmed for the search service.
15. **No 204 handling needed in v1** of the tool (defensive code
    only) — search service never returns it in our probes.
16. **400 errors come from response body, not Warning header** —
    simpler error parser than v1 (no Warning-header regex).
17. **Pagination cap is `offset + count >= 5000`**, not v1's
    `offset >= 4999`.
18. **`Accept-Language: en` header** required to prevent locale
    leak in `display{}` strings.
19. **Browser User-Agent header** required (WAF) — same constant
    as `collections_search`.

Everything in this spec is grounded in evidence from the `probe-svc-*.ts` probe
scripts (run April 30 – May 4, 2026, ~170 queries total; removed with the other
unused probes before the move to `packages/engine/`).
