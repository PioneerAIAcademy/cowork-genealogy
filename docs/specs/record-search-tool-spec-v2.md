# Record Search Tool — Implementation Spec

## Overview

An MCP tool that searches FamilySearch's historical record index for
a person. The caller passes clues — a name, a year, a place, the
name of a parent or spouse — and gets back a ranked list of records
that might describe that person, with the key facts on each record
(name, dates, places, family) and links the user can open.

Requires authentication (OAuth tokens obtained via the `login`
tool).

**No project state.** The tool takes no `projectPath`, `subjectId`,
`planItemId` or `note`. It reads and writes no project file: it stages nothing,
ranks nothing against a tree person, and logs nothing. Every answer comes back
inline, compacted, in FamilySearch's order (under a place expansion, the merged
order). The behaviour it had before lives at the `old-server` tag. Uses the lower-level FamilySearch search service at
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
| `birthPlaceExact` | boolean | When `true`, FamilySearch matches the place exactly (no expansion to parent jurisdictions). The tool then also searches the place's parent jurisdiction as one more search, marked `parentJurisdiction` in `placeExpansion` (see "Life event fields"). |
| `deathYearFrom` | number | Lower bound of death-year range. |
| `deathYearTo` | number | Upper bound of death-year range. |
| `deathYearExact` | boolean | Strict match on the death-year range. |
| `deathPlace` | string | Death place name. |
| `deathPlaceExact` | boolean | Strict match on the death place. |
| `marriageYearFrom` | number | Lower bound of marriage-year range. A record with no marriage date is kept when its other dates leave a marriage in the range possible, as `m.queryRequireDefault` keeps any record that does not contradict a term; the description says so, and names `recordType` `"marriage"` (with `isPrincipal` `true` for the person's own) for marriage records only. Measured 2026-12-17 by `dev/probe-marriage-year-range.ts` (figures in its header): a range of 1876–1891 kept about a third of the unranged pool, and of the rows `relativeNamed` kept from it all but one carried no Marriage event (a census, a burial, an obituary naming the spouse); an impossible range emptied the pool to real marriages of that year; `recordType` `"marriage"` cut the ranged pool to under 2% of itself, every row read a marriage record. |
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
| `softDates` | boolean | When `true`, the tool sends `m.queryRequireDefaultExceptDate=on` in place of `m.queryRequireDefault=on` (see "Default flags"). Every year range then only ranks and no longer filters. Measured live 2026-12-11 (Kelly / Patrick, born in Ireland, varying only the flag): an impossible 1700–1702 range returned the same total as 1850–1852; `q.birthLikeDate.exact=on` changed nothing; `birthPlace` still filtered (Alaska in place of Ireland cut the total by roughly 80%); and a relative's name still dropped the records naming a different relative (a gibberish `fatherGivenName` dropped about 10%). **Rejected together with any `*YearExact: true`**: `.exact` does nothing under the soft flag, so accepting the pair would hand back un-narrowed results while the model believes it pinned a year. Silently dropping `.exact` was rejected for the same reason. An explicit parameter, not an automatic soft re-run of a nil search with a year: a re-run spends a second call from the per-user record-search limit on every such search and would still need a response field to say it happened. |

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
  only as "Terni, Umbria, Italy"). Its rows can come from anywhere in the
  parent, so its search is marked `parentJurisdiction: true` in
  `placeExpansion.searches[]`, and the `note` adds a sentence saying so. The
  `*PlaceExact` field descriptions say the same, so a caller that asked for an
  exact place is not surprised by rows from outside it.
- **When it does not expand.** A country-only place, a place whose name matches
  more than one FamilySearch place (the resolver never picks among them), a
  place with one name (however the typed text spells it; under `*PlaceExact` its
  parent is still added), and any failed lookup all search the typed text alone,
  as before. FamilySearch search takes place text, not a place ID, so an expanded
  name shared by another town ("Bela Vista") can still bring that town's records
  in. They are candidates like any other hit, judged by ranking and the agent.
- **At most 8 searches.** One place field searches at most 8 of its names, and
  several place fields search every combination of their names, at most 8
  searches; past that the longest list loses names from its end. The cap keeps
  one call from spending most of the user's record-search minute (see
  "FamilySearch's per-user record-search limit").
- **Merging.** The searches' rows are interleaved by each search's own rank,
  typed search first in each round, and de-duplicated by record. A further
  name's failed search is reported in `placeExpansion` and the merge goes on; the
  typed search failing fails the call as before. But when every name that was
  searched found nothing and some name could not be searched, the call fails as
  a transient error rather than reporting 0: the unsearched name could hold the
  record, and a 0 reads as a real negative. A further name's searches stop at
  30 seconds after the first search began: no request starts with less than 3
  seconds left, and each one is given only the time left as its timeout (its
  retries can still run a little past). What a stopped name read is kept and the
  stop is reported as its error. This keeps the fan-out well inside Cowork's
  60-second abort. Every place lookup goes through
  the resolver's in-process caches, so a repeated place costs no lookup.
- **Cost.** A place with N names is N searches (Rieti: 6). Measured live
  2026-11-09: the Rieti, Orvieto and Denver calls below took 2 to 3 seconds. On a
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
| `spouseGivenNameExact` | boolean | Strict match on the spouse's given name. Drops a record that gives a middle name or initial as well; see `exactRelativeName`. |
| `spouseSurnameExact` | boolean | Strict match on the spouse's family name. Drops every spelling variant the fuzzy search keeps, so it can drop the target. |
| `fatherGivenName` | string | Father's given name. |
| `fatherSurname` | string | Father's family name. |
| `fatherGivenNameExact` | boolean | Strict match on the father's given name. Drops a record that gives a middle name or initial as well, so it is not sent on a search that names no child; see `exactRelativeName`. |
| `fatherSurnameExact` | boolean | Strict match on the father's family name. Drops every spelling variant the fuzzy search keeps, so it is not sent on a search that names no child; see `exactRelativeName`. |
| `motherGivenName` | string | Mother's given name. |
| `motherSurname` | string | Mother's family name. |
| `motherGivenNameExact` | boolean | Strict match on the mother's given name. Drops a record that gives a middle name or initial as well, so it is not sent on a search that names no child; see `exactRelativeName`. |
| `motherSurnameExact` | boolean | Strict match on the mother's family name. Drops every spelling variant the fuzzy search keeps: a mother's patronymic `Joransdr` exact lost her children indexed `Goransdr` and `Gorensdr`. So it is not sent on a search that names no child; see `exactRelativeName`. |
| `parentGivenName` | string | Parent's given name when sex unknown. |
| `parentSurname` | string | Parent's family name when sex unknown. |
| `parentGivenNameExact` | boolean | Strict match on the parent's given name. Drops a record that gives a middle name or initial as well, so it is not sent on a search that names no child; see `exactRelativeName`. |
| `parentSurnameExact` | boolean | Strict match on the parent's family name. Drops every spelling variant the fuzzy search keeps, so it is not sent on a search that names no child; see `exactRelativeName`. |
| `otherGivenName` | string | A given name appearing alongside the searched person, of unknown relationship. |
| `otherSurname` | string | A family name appearing alongside the searched person, of unknown relationship. |
| `otherGivenNameExact` | boolean | Strict match on the other given name. |
| `otherSurnameExact` | boolean | Strict match on the other family name. Drops every spelling variant the fuzzy search keeps, so it can drop the target. |
| `relativeNamed` | boolean | Keep only records that name every relative searched for, spelling variants included, reading further pages to fill `count`, which defaults to 100 under it. Needs at least one relative's name. See [`relativeNamed`](#relativenamed--only-the-records-that-name-the-relative). |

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
To keep only the records that name the relative while keeping the variant
forms, send `relativeNamed` (below).

`other*` is for cases where the caller knows two names appear
together in a record but doesn't know the formal relationship.

### Record-source fields

| Field | Type | Description |
|-------|------|-------------|
| `collectionId` | string | A FamilySearch collection ID — the `id` string returned by the `collections_search` tool (e.g., `"1743384"`). |
| `imageGroupNumber` | string | Image group number of a specific digitized volume (e.g., `"004010852"`). Also accepts split DGS format (e.g., `"004010852_001_M9QY-X6Y"`). Use the `volume_search` tool first to find the image group number. |
| `batchNumber` | string | IGI batch number (e.g., `"M01048-5"`) — the extraction batch behind a legacy parish register. Sent as `q.batchNumber`. **Obtained from the `batchNumber` field on a previous result** (see the response section); before that field existed there was no way to get one, which is why the strategy was documented on five surfaces and executable on none. A very strong filter and the canonical way to enumerate one parish: send it ALONE and it returns that batch's records, and adding a name searches within the batch. It satisfies the anchor rule by itself — combining it with `recordCountry` or `recordSubdivision` is rejected by `validateInput`, because a country that does not match the batch silently returns 0 (shape carries no country information, so there is nothing to guess it from). A nonexistent batch returns 0 rather than being ignored, so a nil means the batch is wrong, not that the parish is empty. Paging stops at `offset + count = 4999`, so a batch bigger than that cannot be walked end to end — partition it with `surname`, not by paging deeper. Shape varies: a batch may lead with a digit or with a letter, and may carry a trailing `-digit`. Attested live: `B01883-5`, `M01048-5`, and the all-numeric `8317102`. `C050761` appears in older documentation as a letter + 6 digits example and is not attested here; the tool validates nothing, so this list bounds the evidence, not the input. Always pass it as a quoted string, keeping any leading zeros; pass it exactly as the source gives it, do not reject or reformat one on shape, and treat no shape rule here as exhaustive. |
| `recordCountry` | string | Country where the record was created, as FamilySearch names it today (e.g., `"United States"`, `"England"`, `"Czechia"`). The index matches only FamilySearch's own country name, which can differ from a collection's title: "Czech Republic, Church Books, 1552-1981" is indexed under `"Czechia"`, and `"Czech Republic"` returns 0 for every search. A search that finds nothing under another name of a country is run again under FamilySearch's name; see `countryName` below. |
| `recordSubdivision` | string | State or province within the country (e.g., `"Alabama"`). Requires `recordCountry`. The index may file a subdivision's records under a name other than the place list's; a search that finds nothing under a subdivision the index has no records for is run again under another name; see `subdivisionName` below. |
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

### Survey

| Field | Type | Description |
|-------|------|-------------|
| `summary` | boolean | Survey instead of search: answer `totalMatches` and the counts per collection and per record type, with no rows. Every other field narrows the survey as it narrows a search. Not with `count` or `offset`. |

A survey is one count-only request: `count=0` with the `c.collectionId` and
`c.recordType` facets. It does not count against FamilySearch's per-user
record-search limit (see that section), so the description tells the model to
survey first when it does not know which collection holds the records, then
search one with `collectionId`.

**Why a boolean (decided 2026-12-11).** Survey mode is a new optional `summary`,
not `count: 0` and not a separate tool. `count: 0` would overload an existing
parameter whose zero a model can send meaning "the default", and a separate
tool would repeat every search parameter and add a tool. With `summary: true`,
`count` and `offset` are refused by `validateInput`.

### Pagination

| Field | Type | Description |
|-------|------|-------------|
| `count` | number | Results per call. Max 100. Default 20, or 100 with `relativeNamed` (less near offset 4999). A page too long for one answer keeps only its first rows; see `resultsCut`. |

**Paging a place expansion.** `count` and `offset` page the one merged list,
never the individual searches. Each search is read from offset 0 to
`offset + count`, in requests of at most 100 rows, and the merged list is cut to
`[offset, offset + count)`. Interleaving a deeper read only appends to the list,
so pages concatenate to it with no gap and no repeat — as long as every
name reads the same rows on every page. If a name times out or fails on one page
but not on the next, the merged list differs between the two pages, so a record
can be skipped or repeated; `placeExpansion.searches[].error` shows when that
happened. Because each page
re-reads from 0, a deep page costs more requests: when the searches times the
pages per search would pass 8 requests, the call is refused with an error that
says to narrow the query. It is refused rather than narrowed to the typed place,
because switching from the merged list to another ordering mid-paging would skip
every record between the two. With pages of 100, a place with 2 names can be
paged to 400 rows, and one with 3 or 4 names to 200; a place with 5 to 8 names
reads one page of up to 100 rows per name and cannot page past it.
Paging a place with `count: 100` until `hasMore` is false is therefore refused
partway through when the place has several names: under an expansion
`totalMatches` is the largest single search's total, while the pages walk the
merged list. The US places counted had 1 to 3 names (Shelby 1, Denver 2,
Boston 3): Denver is refused past 400 rows and Boston past 200. A caller that
runs many searches a minute, such as one per census year, can also pass the
per-user budget and see its refusal ("try again in about N seconds").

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
| `query` | object | Echo of the input fields the caller supplied. |
| `totalMatches` | number | Total records matching the query in the corpus. Under a place expansion, the largest single search's total: a lower bound on the merged set, since the searches overlap and a sum would overcount. With `*PlaceExact` the modern parent's search can make it much wider than the town (Denver: 83 statewide against 26). |
| `paginationCappedAt` | number \| undefined | The hard limit on how many results are reachable through pagination (4999). Every answer drops it, since it never changes and the `offset` input states the limit (`offset + count` at most 4999). |
| `returned` | number | Number of results in this response (≤ `count`). Under a place expansion, the page shown. After a `resultsCut`, the rows kept. |
| `offset` | number | Echo of the input offset (0 if not supplied). Under a place expansion it is an offset into the merged list. |
| `hasMore` | boolean | `true` when more pages are available (the response includes a `links.next`). Under a place expansion, when any search has rows past `offset + count` or the merged list, after mapping, runs past the page. Always `true` after a `resultsCut`. |
| `placeExpansion` | object \| undefined | Present **only** when a place field was searched under more than one name: `searches[]` (each search's `places`, `totalMatches`, rows `returned`, `parentJurisdiction: true` on the search of an exact place's parent jurisdiction, and an `error` if it failed), `mergedCount` (records in the merged list read), `truncated` when names were left out to stay within 8 searches, and a `note`: one sentence, plus a second when a search is marked `parentJurisdiction`. **Serialized before `results`.** See "Life event fields". |
| `resultsCut` | object \| undefined | Present **only** when the page's rows would carry the answer past `TOOL_RESULT_CHAR_BUDGET` characters as the server serializes it. A larger answer reached Claude Desktop as a short preview with none of its rows (a 100-row marriage search, 2026-12-11). The answer then keeps the page's first rows, as many as fit and never fewer than one: `shown` (rows kept), `of` (rows on the page), `nextOffset` (the `offset` that asks for the first row left out) and a one-sentence `note`. `returned` becomes `shown`, `hasMore` becomes `true`, and `collections` keeps only the kept rows' collections. A page of one row is never cut. **Serialized before `results`.** |
| `results` | RecordSearchResult[] | Always present, in FamilySearch's own search order (under a place expansion, the merged order). |
| `collections` | object \| undefined | `collectionId` → collection title for every collection in `results`, hoisted off the rows by the compaction every answer gets (see the `gedcomx` row of `RecordSearchResult`). Absent when no row carries a title. |
| `surnameVariantHints` | object \| undefined | Present **only** on a nil search where a surname field ends in `-datter` or `-dotter`. Lists the abbreviated forms the index may hold. **Serialized before `results`.** See below. |
| `treePersons` | object \| undefined | Present **only** on a search for a named person's death or burial whose tree search found anyone: the Family Tree people with the search's name, birth and death, from one `person_search` call the tool makes. **Serialized before `results`.** See below. |

### Key order

`placeExpansion` and every advisory key (`surnameVariantHints`, `census`,
`childrenSearch`, `patronymicSearch`, `childSurname`, `exactRelativeName`, `countryName`, `subdivisionName`, `relativeNamed`, `treePersons`, `resultsCut`) are serialized **before `results`**.
`results` is by far the largest field, so anything after it is the first thing a
size bound drops.

Each `RecordSearchResult` before compaction (every answer compacts its rows; see `gedcomx`):

| Field | Type | Description |
|-------|------|-------------|
| `recordId` | string | The record-persona ARK in canonical form (e.g., `"ark:/61903/1:1:6K9K-3HN9"`). Feed directly to `record_read`'s `recordId` input, the record-match tools' `id`, or `source_attachments`' `uris`. |
| `personName` | string \| undefined | The person's name as written on the source record. Undefined when the upstream record carries no display name and no fallback name form. |
| `score` | number \| undefined | FamilySearch's relevance score within this query. Not comparable across queries. The answer drops it. |
| `confidence` | number \| undefined | FamilySearch's 1–5 confidence band on this result, where 5 is highest. The answer drops it with `score`. |
| `sex` | string \| undefined | `"Male"`, `"Female"`, or undefined. |
| `birthDate` | string \| undefined | Birth date as written on the record (e.g., `"12 February 1809"` or `"1809"`). |
| `birthPlace` | string \| undefined | Birth place as written. |
| `deathDate` | string \| undefined | Death date as written. |
| `deathPlace` | string \| undefined | Death place as written. |
| `events` | Event[] | All other extracted facts that aren't already surfaced as birth/death (residence, immigration, marriage, etc.), plus the facts of every Couple relationship the persona is an endpoint of — many marriage records put the Marriage there, not on either spouse. |
| `collectionId` | string \| undefined | The ID of the collection this record belongs to. Undefined when the upstream record carries no Collection-typed `sourceDescriptions[]` entry. |
| `collectionTitle` | string \| undefined | Human-readable collection name. Undefined under the same conditions as `collectionId`. |
| `collectionUrl` | string \| undefined | Link to the collection page on FamilySearch (a web page, not an ARK). Undefined under the same conditions as `collectionId`. |
| `recordTitle` | string \| undefined | Human-readable description of the source record. The answer drops it when it is exactly `Entry for <personName>, "<collection title>"`, and otherwise keeps it without the trailing `, "<collection title>"`, which `collections` already holds. |
| `recordArk` | string \| undefined | The source record's ARK in canonical form (the `1:2:` entry, e.g. `"ark:/61903/1:2:HSJG-CLNF"`). Distinct from `recordId`, which is the `1:1:` persona ARK. `record_read` takes either: `recordArk` reads the same record with no persona preferred, `recordId` puts that persona first. The two are independent id spaces, so `record_read` reads a `1:2:` ARK on the record route, never the persona one: read as a persona, a `1:2:` suffix once returned an unrelated record as a clean success. |
| `treeMatches` | TreeMatch[] | Suggested matches between this record persona and existing FamilySearch Family Tree people. Sorted by `stars` descending. Empty array when the upstream entry has no `hints`. |
| `gedcomx` | SimplifiedGedcomX \| undefined | The matched persona's record converted from the entry's raw `content.gedcomx` to the simplified GedcomX format (via `toSimplified`, see `simplified-gedcomx-spec.md`). Carries the faithful record shape — names, facts, source descriptions — for downstream tools that need more than the flattened summary fields. Undefined when the entry has no `content.gedcomx`. **Never in the answer:** every answer goes through `compactStagedRecordSearch`, which drops this field and `collectionUrl`, hoists `collectionTitle` into `collections`, drops an empty `treeMatches`, drops an empty `events` and de-duplicates the rest, drops `primaryId`, `score` and `confidence`, trims `recordTitle`, and drops `paginationCappedAt`; `record_read` on `recordId` gives one record's document. The answer is compacted because a 100-result page carrying `gedcomx` is over Claude Code's ~50k-character tool-result cutoff (the Dixon fixture: about 62k characters, about 29k compacted), and a call over it reaches the model as an error notice with no data (lead, 2026-11-09). |
| `primaryId` | string \| undefined | The `id` of the focus persona within `gedcomx.persons[]` (the person this result represents). Lets a downstream consumer pick the right person out of a multi-person record. Undefined when the represented persona carries no `id`. The answer drops it with `gedcomx`. |
| `relativeTerms` | RelativeTerms \| undefined | Per-relative answer to "is the relative I searched on actually named on this record?" Present only when the caller supplied a relative *name*; see [`relativeTerms`](#relativeterms--whether-the-relative-you-anchored-on-is-actually-there) below. |
| `parents` | `{ name?, sex? }[]` \| undefined | Every parent the record names for this persona, from its own ParentChild rows, so one couple's children can be told from another's. Present only when the caller searched on `father*`, `mother*` or `parent*`. Says nothing about which parent was searched on. Omitted when `relativeTerms` would answer `unknown` for want of a persona or a relationship graph; an empty list means the record names no parent. Survives compaction. |
| `batchNumber` | string \| undefined | The extraction batch this record came out of (e.g. `"M01048-5"`), read off the entry's `content.gedcomx.fields[]`. Feed it straight back as the `batchNumber` **input** to enumerate the rest of the batch. Undefined on any record that does not trace to an extraction batch, which is most of them — **absence carries no information** and is not a statement about the collection. See [`batchNumber`](#batchnumber--the-only-route-to-a-batch-you-can-enumerate) below. |
| `role` | string \| undefined | FamilySearch's label for the persona's role on this record: `"Principal"`, `"Father"`, `"Mother"`, `"Spouse"`, or `"Other"`. Flat and top-level for the same reason as `relativeTerms` and `batchNumber`: the answer never carries `gedcomx`. This is FamilySearch's own vocabulary, not a `research.json` `record_role` value. Absent means unknown, never "principal". Present on 100% of search personas (measured 2026-09-14). `record_read` carries `principal` (boolean) on each person instead — the recapi endpoint does not expose the role string. |
| `principalName` | string \| undefined | On an `ark` anchor, the name of the person the record is about, as the record gives it, in two cases. **A persona that is not the principal** (`role` other than `"Principal"`): the principal is the record's only principal other than the persona, or, when it has several (a marriage's bride and groom), the only one tied to the persona by a relationship row; otherwise omitted. Some marriage indexes flag only the groom as principal: when the only principal is not tied to the persona and the record couples him with the persona's own child, that child (the bride) is given instead. **A principal persona** (flagged principal, or with `role` `"Principal"`): some indexes flag a child's parents as principals beside the child (the Italian Tribunale civil registration's "Famiglia di …" birth entries), and only the child holds the record's main event, the fact marked `primary`. When the persona holds no `primary` fact and exactly one other persona does, and a ParentChild row makes that persona the persona's child, the child is given. Any other principal persona gets none of the three principal fields: a bride or groom without the marriage's `primary` fact is not given the other spouse. Lets a relative hit be screened without opening the record. Survives compaction. |
| `principalBirthDate` | string \| undefined | The birth date of the person `principalName` names, in either of its two cases, as the record gives it (its display `birthDate`, else the original date of its Birth fact). Omitted when the record gives none; never estimated. |
| `principalBirthPlace` | string \| undefined | The birth place of the person `principalName` names, as the record gives it (its display `birthPlace`, else the original place of its Birth fact). Omitted when the record gives none. Survives compaction. |
| `spouseName` | string \| undefined | On the same non-principal persona: the other endpoint of the persona's first Couple row on the record, by name. Omitted when the record names no spouse for the persona, and never given on a principal persona. |

Output fields keep the `Date` naming because they hold the date as
written on the record — which can include month and day even though
inputs are year-only.

### Survey output (`summary: true`)

A survey answers no rows, so none of the row fields above, and none of the
advice keys (`surnameVariantHints`, `census`, `childrenSearch`,
`patronymicSearch`, `childSurname`, `exactRelativeName`), is present. It keeps
the `countryName` and `subdivisionName` retries, which read only the total, and
sends the subdivision checks count-only, so a survey still costs nothing
against the limit.

| Field | Type | Description |
|-------|------|-------------|
| `query` | object | Echo of the input, `summary` included. |
| `totalMatches` | number | Records matching the survey. Under a place expansion, the largest single name's total. |
| `note` | string \| undefined | Present only when a `collectionsOmitted` is: what was left out and how to list it. |
| `countryName` | object \| undefined | As on a search. |
| `subdivisionName` | object \| undefined | As on a search; after a rerun the counts are the survey's under the name searched. |
| `placeExpansion` | object \| undefined | Present only when a place field has more than one name: `searches[]`, one per name, each with its `places`, `totalMatches`, `collections`, `collectionsOmitted`, `recordTypes`, `parentJurisdiction` and `error` as for a search, plus `truncated` and a `note`. **Each name's counts stand apart and are never added up**: whether one record can match two names of a place is not measured, and a sum could count it twice. Every request costs 0, so this adds no budget pressure, and `MAX_EXPANSION_REQUESTS` still applies. The top-level `collections` and `recordTypes` are then absent. |
| `collections` | `{ collectionId, title, count }[]` \| undefined | Every collection holding matches, largest first: the id to send as `collectionId`, its title, and its matches. |
| `collectionsOmitted` | `{ collections, records }` \| undefined | Present only when the answer would pass `TOOL_RESULT_CHAR_BUDGET` characters. The smallest collections are left out, always from the list holding the most, and counted here: how many, and the records they hold. A broad survey lists thousands: a common surname with no country came to 2,727 collections and 275,931 characters (probe section M, `broad`). |
| `recordTypes` | `{ recordType, count }[]` \| undefined | Matches per record type, largest first, named as the `recordType` input names them (`birth`, `marriage`, `death`, `census`, `immigration`, `military`, `probate`, `other`); a number with no name is kept as it came. They add up to `totalMatches`. |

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
since the caller cannot be relied on to remember them.

**Measured basis.** The rule lived as prose in the
`search-records` skill's `references/collection-quirks.md`. Across 12 runs of
`ut_search_records_023` the model read that entry in every run, before its
first search, and applied it in 7: a passing run made 1–2 `record_search` calls,
a failing one wandered to 9–10. Three rewordings and a restored pre-slim file
did not move the rate (the search-records reference-routing deep dive,
"ut_search_records_023 flaps at ~55%"; deleted from main; `docs/old-server.md` says where it is). A rule reached and not followed belongs on
a call the agent already makes (ADR-0011, deleted from main; see `docs/old-server.md`). Measured 2026-10-08 with
`--runs-per-test 10`: **4 of 10** passed without the hint (every failure never
sent an abbreviated surname), **10 of 10** with it, each run sending `Halsteinsdr`
after the first nil.

**The abbreviations are the FamilySearch wiki's.** Norway Naming
Customs#Abbreviations: *"The abbreviations dr., dtr., d., are all substitutes
for datter."* Sweden Naming Customs: *"The abbreviations d., dr., dtr., are all
substitutes for dotter."* Both endings map to `dr`, `dtr`, `d`, in that order —
`dr` first because it is the form the motivating record carries.

Fires when **both** of:

- the search did not identify the subject — `totalMatches` is 0
  (`searchFoundNobody`). It also counts a `ranked.subjectResolvable: false`,
  which no answer carries now that the tool does not rank, so in practice the
  trigger is a nil search;
- at least one surname field — `surname`, `surnameAlt`, `spouseSurname`,
  `fatherSurname`, `motherSurname`, `parentSurname`, `otherSurname` — ends in
  `datter` or
  `dotter` (trimmed, case-insensitive) with at least one letter before the
  ending.

It needs no tree.

| Field | Type | Description |
|-------|------|-------------|
| `fields` | object[] | One entry per qualifying input field, in the order above: `field` (the input field name), `searched` (the value sent, trimmed), `variants` (the stem plus each abbreviation — `Halsteinsdr`, `Halsteinsdtr`, `Halsteinsd`). The stem keeps the caller's spelling; an all-capitals ending gets capital abbreviations. |
| `note` | string | Why the forms are listed: Scandinavian clerks abbreviated -datter/-dotter as dr., dtr. or d., and indexes drop the period. It gives no retry recipe. It says the search "did not identify the subject", never that it found nothing: on the `subjectResolvable: false` branch the rows are present and one may be the subject. |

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

**Why a form already sent as `surnameAlt` stays listed.** The alternate name is a
union paired with its own given name, so a short form tried there with one
given-name spelling may still need trying with another.

**Serialized before `results`** (see "Key order").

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
arguments and `data/census-table.ts`. It reads no search result.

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
  row's `schedule` says what the schedule recorded (`headsOnly`, `everyone`,
  `relationship` or `card`, one sentence each); a row with no `schedule` gets none. Filled:
  the US federal census (heads only 1790-1840, the relationship-to-head column
  from 1880, `US_RELATIONSHIP_COLUMN_FROM`), England and Wales and Scotland (the
  column from 1851, `BRITISH_RELATIONSHIP_COLUMN_FROM`; both constants are also
  read by `research_log_append`'s pre-1880 gate), the heads-only Illinois 1855
  and 1865 and Wisconsin 1855-1895 state censuses, the state censuses that name
  everyone and state relationships (Colorado 1885, Florida 1885 and 1935,
  Kansas 1925, Nebraska 1885, New York 1855, 1905, 1915 and 1925, Rhode Island
  1885, 1905, 1915 and 1925, Wisconsin 1905), the card-file state censuses that
  name everyone, each on a card of their own and not grouped by household
  (Rhode Island 1935, South Dakota 1905, 1915, 1935 and 1945), and Norway 1801, 1865, 1891 and
  1900. Each row outside the US
  federal and British censuses cites, in a comment beside it, the FamilySearch
  wiki page its `schedule` was read from. Rows with no `schedule` are blank: the
  wiki page did not settle them or no one has read it yet.
- `fragmentYears` — years searched whose census of the place survives only as
  fragments.
- With `recordType: "census"` and no census of the years searched, `schedules`
  is empty and `indexedYears` lists the census years the table does hold for the
  place. The table leaves out a census FamilySearch indexes only in part, and the
  note says so. A place the table covers in no year gets no block.

### `patronymicSearch` — a surname search that finds nobody where surnames are patronymic

In Norway and Sweden the surname in a record is a patronymic that changes each
generation, or a farm or emigrant name taken later. A person searched under the
surname a tree holds can be indexed under one the caller cannot guess. On such a
search that found nobody, the note says so, and nothing about what to send next:
the lite server's tool text gives no research method.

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

### `childSurname` — a surname search that names a parent

`surname` drops every record whose searched person has no surname (see
`surnameExact`). A baptism or birth entry often gives the child only a given
name, with the family name on the parent, so a search that carries `surname`
and names a parent cannot return those entries however many it finds. Live:
the 26 June 1867 baptism of František at Rohovládova Bělá
(`ark:/61903/1:1:6PF8-X6GC`) indexes the child as "František" and the father as
"Váčlav Jičinsky". A comparison test's MCP arm sent `surname: "Jičinský"` with
the parents' names on every search and never reached it; a search with
`fatherSurname` and no `surname` returns it.

So a search that carries `surname` and any `father*`, `mother*` or `parent*`
name, with no `recordType` or one that holds births (`birth`, `vital_record`,
`church`), is answered with a note saying so. A marriage, death, census or other
search, where the person is not a newborn, gets none. It fires whatever the search returned,
since the records `surname` drops are never counted. Like the other notes it
states what the search leaves out and gives no next search.

Computed by `childSurnameNote(input)` in `utils/search-advice.ts`.

```json
"childSurname": { "searched": "Jičinský", "note": "This search carries `surname` and names a parent. ..." }
```

### `treePersons` — the tree people a death or burial search matches

The Family Tree can hold one person twice: under the name a family knew her by,
and, added from her death record, under the name she died with. A widow who
married again is indexed at her death under her last husband's surname, so a
record search under the name she is known by does not reach it. Live
(2026-12-21): a widow last seen as Ida H. Stewart in Sedgwick County, Kansas, in
1915 is in the Find a Grave index as "Ida H. Huffman Amend", died 1919, Wichita
(`ark:/61903/1:1:QVVT-LF6F`); the tree holds her a second time as M48P-LL4,
"Ida Stewart", died 15 July 1919 at Wichita, whose sources give the 1916
marriage. A comparison test's arms searched her death only as Stewart and never
reached either. The fact written in two skills changed no run, and neither did
an advice note on this tool: 0 of 3 each time. Mapped to a tree search, four of
the record searches those runs sent put M48P-LL4 first to third.

So `recordSearchTool` makes one `person_search` call of its own when the search
names a person (`givenName` and `surname`) and looks for a death or burial: a
`recordType` of `death` or `cemetery`, or, with no `recordType`, a
`deathYearFrom`, `deathYearTo` or `deathPlace`. A later page (`offset` above 0)
makes none. The tree search sends the name, `sex`, the birth years (both ends)
and `birthPlace`, the death years (both ends) and `deathPlace`, which a search
held to a state by `recordSubdivision` and `recordCountry` gives as
`<subdivision>, <country>`; and `count` 5. It runs once per call, from the
input as given, at the same time as the record search and its country-name
retries, so a death search waits for the slower of the two. It makes none when the run has a starting-tree fixture
(`treeFixture`): live Family Tree still holds the answer the fixture hides,
which is why a lite run refuses `person_search` itself.

Each tree person is `personId`, `name` (the preferred name), and `birth` and
`death` (date and place, as the tree gives them), each left out when the tree
gives none. When the tree search finds nobody, or fails, the answer has no
block and is otherwise unchanged. Like the advice notes, the block's `note`
states what it is and gives no next search.

Computed by `treePersonsSearchInput(input)` and `treePersonsBlock(answer)` in
`utils/tree-persons.ts`.

```json
"treePersons": {
  "note": "Family Tree people with this search's name, birth and death, from the tree, not the records. ...",
  "persons": [{ "personId": "M48P-LL4", "name": "Ida Stewart", "birth": "about 1856, Parkersburg, Wood, Virginia, United States", "death": "15 July 1919, Wichita, Sedgwick, Kansas, United States" }]
}
```

### `exactRelativeName` — a relative's name held to its exact form

`fatherGivenNameExact`, `motherGivenNameExact`, `parentGivenNameExact` and
`spouseGivenNameExact` keep only records that give that relative exactly the
given name searched. A record that gives a middle name or initial as well is
dropped: live, a births search with surname, father's
given name and father's surname set and the father's given name exact returned
none of the records indexing that father with a middle initial, and the same
search without the flag returned them first. A comparison test's MCP arm set the
flag on its search for a man's children, read the answer as complete, and never
reached the child that settled the question.

A note alone did not stop it: on the rerun the agent set the flag again, the
answer carried the note, and the agent still read the answer as complete. So on a
search that names a parent and no child — a search for that parent's children —
`fatherGivenNameExact`, `motherGivenNameExact` and `parentGivenNameExact` are not
sent (`exactFlagsLeftOff(input)`, applied in `searchOnce` before the query is
built). A search that names the person keeps them, and `spouseGivenNameExact` is
always sent.

The parents' surname flags are left off the same way. `fatherSurnameExact`,
`motherSurnameExact` and `parentSurnameExact` keep only records that spell that
parent's family name exactly as searched, and a child's record often spells it
another way. Live, a Swedish baptisms search naming both parents and no child,
with the mother's patronymic `Joransdr` and `motherSurnameExact`, returned one child;
the same search without the flag returned four, the other three with the mother
indexed `Goransdr` and `Gorensdr`. A comparison test's MCP arm set the flag on that
search and missed the siblings its answer rested on. So on a search that names a
parent and no child those three are not sent either. A search that names the
person keeps them, and `spouseSurnameExact` is always sent.

A search that sets any of the four given-name flags with that relative's given
name, or a parent's surname flag the tool leaves off, is answered with a note
naming them: `leftOff` lists the ones the tool did not send, and the note says so
and why, and for any given-name flag it did send, what that flag drops. A surname
flag the tool sends gets no note: its own description says what it drops. It
fires whatever the search returned. `givenNameExact` gets no note: its own
description already says how it treats initials.

Computed by `exactRelativeNameNote(input)` in `utils/search-advice.ts`.

```json
"exactRelativeName": { "flags": ["fatherGivenNameExact"], "leftOff": ["fatherGivenNameExact"], "note": "This search names a parent and no child, so `fatherGivenNameExact` was not sent. ..." }
```

### `childrenSearch` — a parent search held to one collection or place

A search that names a parent and no child, and carries a `collectionId`, a
`batchNumber` or a place, is answered with a note naming what holds it. A couple's children are indexed across
collections and places, and the ones a held search does not return are the ones
filed elsewhere. It fires whatever the search returned.

Computed by `childrenSearchNote(input)` in `utils/search-advice.ts`.

```json
"childrenSearch": { "heldBy": ["collectionId"], "note": "This search names a parent and no child, ..." }
```

All five are advisory, serialized before `surnameVariantHints` and `results`. The eval mock runs the compiled `searchAdvice`, so a unit run
sees what production sends for the arguments the agent used.

### `countryName` — a search that found nothing under a country name the index does not use

`q.recordCountry` matches only FamilySearch's own name for a country. Any other
name of it returns 0, which reads as a real negative: live on 2026-12-07, surname
`Novák` returned 0 under `"Czech Republic"` and over a hundred thousand records
under `"Czechia"`. A comparison test failed on exactly this: the agent took
"Czech Republic" from the collection's title, and every search that could have
reached the record returned 0.

So when a search with `recordCountry` returns `totalMatches: 0`,
`recordSearchTool` asks `familySearchCountryName` (`utils/place-resolver.ts`)
what FamilySearch calls that country. It runs the place search on the text.
The index files a record under the country's own name (`England`), not its full
name (`England, United Kingdom`), so names are compared with each place's own
name:

- **standard** — a place the search returns has the text as its own name,
  whatever its type: England (type `Country`, full name `England, United
  Kingdom`), Puerto Rico (type `Dependency or Protectorate`). The 0 stands and
  no key is added. A town that shares the text also makes it standard, which
  costs the rerun but never claims a real name is wrong.
- **renamed** — no place has the text as its own name, and it is another of
  the names of one of the first three entries typed `Country` or `Dependency or
  Protectorate`, read from that place's listing. The whole search runs again
  under that place's own name, and the answer is that search's, with
  `query.recordCountry` showing the name searched:
  ```json
  "countryName": { "asked": "Czech Republic", "searchedAs": "Czechia", "note": "FamilySearch's index files this country's records under \"Czechia\", ..." }
  ```
- **unknown** — no place goes by the text and no country has it as another
  name. The 0 stands, and the note says it is no answer, and to look the country
  up with `place_search` and send its own name, the first part of its
  `standardPlace`:
  ```json
  "countryName": { "asked": "Czech Repulic", "note": "No place in FamilySearch's place list goes by \"Czech Repulic\", ..." }
  ```
- A failed lookup adds nothing and leaves the 0 as it is.

A search that found records, or sent no `recordCountry`, never looks the country
up, so a working search costs nothing more. Each verdict is cached for the life
of the process.

### `subdivisionName` — a search that found nothing under a subdivision the index has no records for

`f.recordSubcountry` matches only the subdivision name the index filed a record
under, and that need not be the place list's. Live on 2026-12-11, every search
under `Argentina,Buenos Aires` returned 0 (surname `Garcia`: 0, against over half
a million under `Argentina` alone), while `Argentina,Buenos Aires City` returned
nearly two hundred thousand `Garcia` records, and the search a comparison test sent
found the 1859 Barracas al Sud marriage it was looking for. The
place list has both `Buenos Aires, Argentina` (a province) and `Buenos Aires City,
Argentina` (an independent city); the index files the province's parish registers
under the city. `Córdoba` and `Santa Fe` work under their own names. The 0 read as
a real negative.

So when a search with `recordSubdivision` still returns `totalMatches: 0` after the
`countryName` step, `recordSearchTool` checks whether the index has any record at
all under that subdivision: one request for the country and subdivision alone, one
result, with an 8 s timeout. A survey makes the same checks count-only, as
surveys, so they cost nothing against the limit. Under the country `countryName` searched, if it renamed
one.

- **Records there** — the 0 is a real answer for this search. Nothing is added.
- **None** — `familySearchSubdivisionNames` (`utils/place-resolver.ts`) runs the
  place search on "<subdivision>, <country>" and returns the places directly under the
  country (the second part of the full name is the country) whose own names begin
  with the subdivision's and a space, case and accents aside, in place-search order,
  at most 3. Each is checked the same way, and the whole search runs again under
  the first with records; the answer is that search's, with
  `query.recordSubdivision` showing the name searched:
  ```json
  "subdivisionName": { "asked": "Buenos Aires", "searchedAs": "Buenos Aires City", "note": "FamilySearch's index has no records at all under the subdivision \"Buenos Aires\" in Argentina, ..." }
  ```
  The note tells the reader to go by each record's own place, which may name only
  the subdivision asked for (`Buenos Aires`) for a record the index files under
  the name searched (`Buenos Aires City`): the index's subdivision need not match
  it. A `countryName` note from the step before is kept,
  before `subdivisionName`.
- **None anywhere** — no name has records, or the lookup failed. The 0 stands, and
  the note says it says nothing and to search again without `recordSubdivision`,
  narrowing with a place field instead:
  ```json
  "subdivisionName": { "asked": "Buenos Aires", "note": "FamilySearch's index has no records at all under the subdivision \"Buenos Aires\" in Argentina, so this 0 says nothing ..." }
  ```
- **Found, not searched** — a name has records, but the rerun was refused by a
  spent FamilySearch budget or would start too late (below). The 0 stands, and the
  note says it says nothing and to search again with `recordSubdivision` set to
  that name.
- A check that fails is skipped: the subdivision's own check leaves the 0 as it
  is, and a name's check moves on to the next name. A spent FamilySearch budget
  before the subdivision's own check leaves the 0 as it is; after it, the note
  above is given without the checks still to run. A rejected session (401) fails
  the call as itself.

No check, no place search for the names and no rerun starts once the call has
run 15 s, so it stays inside Cowork's 60 s abort: a check or place search not
started gives the "none anywhere" note, and a rerun not started the "found, not
searched" one. A rerun that expands a place keeps the expansion's own 30 s
deadline.

A search that found records, or sent no `recordSubdivision`, checks nothing. A 0
under a working subdivision costs one more request the first time and none after;
one under a subdivision the index does not use costs one place search and up to 3
more requests before the rerun. The names, and a subdivision found to have
records (case, spacing and accents aside), are cached for the life of the
process; a subdivision found to have none is checked again.

### `relativeNamed` — only the records that name the relative

A relative's name is matched as "must not contradict", so a search on a father's
name also returns every record that names no father. FamilySearch cannot be
asked to require the relative: `q.<field>.require` accepts only `on` and `off`,
and neither changes the total or the rows (measured 2026-12-11,
`dev/probe-record-search-require-relative.ts`). Only `*Exact` requires the
relative to be present, and it drops the spelling variants with the silent
records.

In one measured pool, a child's surname with a father's given name and surname,
marriages in one province over 67 years, returned nearly two thousand rows. The
first 149 each named a father of that given name under five spellings of the
surname, and none of the rest named a father. The record sought, whose father is indexed
under a variant spelling, was row 128. The father-naming rows ranked first
there, but not always: on a search that also named the child's given name, one
sat at row 300 after a page with none.

With `relativeNamed: true` the tool sends the ordinary request, so fuzzy
matching is unchanged, and keeps only the rows whose `relativeTerms` answer
`present` for every relative searched for. It reads pages of 100 from `offset`
until `count` rows are kept, the pool ends, offset 4999 is reached, or 5 pages
(500 rows) are read (`RELATIVE_NAMED_MAX_PAGES`). It never stops at a page with
no kept rows. Each page takes a slot of the per-user record-search budget.

It is refused with `otherGivenName` or `otherSurname`: an other person counts as
named only when the name matches exactly, so the filter would drop every
spelling variant the search found. A father, mother, parent or spouse is
`present` whenever a relative of that role is on the record.

The answer's `offset` is the one sent, `returned` the rows kept, `hasMore`
whether any row of the pool is unread, and `totalMatches` the whole pool. A
`relativeNamed` block before `results` says how the page was filled:

| Field | Meaning |
|-------|---------|
| `scanned` | Rows of the pool read. |
| `kept` | Rows kept. |
| `droppedAbsent` | Rows where a searched relative is provably not on the record. |
| `droppedUnknown` | Rows whose record could not show it (most are one-person index entries with no relationships). |
| `nextOffset` | The `offset` to send next to read on without skipping a row: just past the last kept row when the page filled. |
| `poolExhausted` | No row is left unread past `nextOffset`. |
| `stoppedBy` | `count`, `end`, `pageLimit`, `depthLimit`, `throttled`, `budget` or `placeExpansion`. |
| `otherParents` | On a search naming exactly one of father, mother or parent: the other parent named on the rows shown, one line per name (`name`, `count`, and the `recordId` of up to 3 of them), largest count first, `name: null` for rows naming no other parent. Absent on any other search. |
| `note` | The same in a sentence, with where to resume. |

**Throttled pages.** While an account is over FamilySearch's record-search
limit, a deep page can come back as page one, with status 200. A page that repeats
a row already read in the scan, or whose `index` differs from the offset asked
on a non-empty page, ends the scan as `throttled`: the rows before it are
returned and the note says the rest are unread, not empty. On the first page
there is nothing to return, so the call fails with the error any search gives
for a page from another offset (see "Error Handling").

**Budget.** When the record-search budget runs out after the first page, the
rows read are returned with `stoppedBy: "budget"`. On the first page the
refusal is thrown as for any search.

**A page cut to fit one answer.** When the kept rows carry the answer past
`TOOL_RESULT_CHAR_BUDGET` and it is cut (`resultsCut`), the rows shown are not
consecutive in the pool, so `resultsCut.nextOffset` and the block's
`nextOffset` are both just past the last row shown, `poolExhausted` is false,
and both notes say to resend with `relativeNamed`. A scan that stopped at the
end of the pool or at the depth limit says `stoppedBy: "count"` once cut, and
its note says the page is full: the rows past the cut are still to be read. The block's counts and note
cover only the rows up to that offset: `kept` is the rows shown, and `scanned`
and the two dropped counts are the rows read before it, so a caller adding up
`kept` over its calls counts each row once. `otherParents` is built from the
rows shown.

**Other parents.** A search for a person's children through one parent keeps
every child of that name, whoever the other parent is, and a page can hold a
hundred. `otherParents` puts each other parent named on the rows shown on a
line of its own, so a child of another mother or father is not lost among the
known spouse's children. The searched parent is left out of each row by the
name `relativeTerms` matched, which `parents` builds the same way, not by sex,
so an other parent whose sex is indexed wrongly is still listed.

**Place expansion.** When the place is searched under several names, only the
page's merged rows are filtered, with no further reading, because reading on
would multiply requests past the 8-request cap. `stoppedBy` is
`placeExpansion` and `nextOffset` is the offset past the page's merged rows.
When the call for that next page would be refused as too deep (the place's
names times the pages each must read past 8 requests; with 3 names and a count
of 100, offset 200), the note says so and, instead of that offset, says to
send the search from offset 0 with `relativeNamed` and with `recordCountry`,
and `recordSubdivision` for a state or province, in place of the place
field: that is searched under one name and reads up to 5 pages a call. At
the end of the merged list the note says the pool is exhausted.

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

**Survives compaction.** Resolved inside `mapEntry` before the slim block
deletes `gedcomx`, so it reaches the stub.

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
time — never by hand.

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

**Default flags (one of the first two, and `m.defaultFacets`, on every request):**

| Flag | Value | Purpose |
|-----|------|---------|
| `m.queryRequireDefault` | `on` | Sent on every request without `softDates`. Treats every `q.*` term as a required filter. Without this, most `q.*` terms only rerank the result list without narrowing it. There is no per-field "required" qualifier: `q.<field>.required=on` is rejected outright (`400 {"errors":["Unable to map supplied value=required to term modifier"]}`). The one other mode is `m.queryRequireDefaultExceptDate=on` (next row), which leaves names and places required and makes dates ranking-only. Under this flag, **every supplied `q.*` term is already a hard requirement** — but "required" means the record must not *contradict* the term, not that it must carry it. For the searched person's own surname this collapses to *must match* — an unqualified `surname` drops records with no indexed surname (measured 2026-08-20) — while an unqualified `givenName` keeps given-name-empty records, so the two principal fields differ; see *The exact-match rule* above. Either way a nil result means one of the terms **on the person you searched** did not match. For a field a record can omit, silence is not a contradiction and those records are kept: an unmatchable `fatherGivenName` still returned about 441,000 of a roughly 456,000 baseline, dropping only the records that named a *different* father. See "Relative names keep records where the relative is absent" below. `f.*` filters apply either way; only `q.*` terms are governed by the switch. Verified live 2026-08-04 on `q.surname=Zsigmondy&q.surname.exact=on` (634 hits): adding a gibberish given name, an impossible 1700–1710 birth range, or Alaska as the birthplace returned **6 / 4 / 4** with the flag and **634 / 634 / 634 — unchanged** without it. Each added term was ignored outright. |
| `m.queryRequireDefaultExceptDate` | `on` | Sent **in place of** `m.queryRequireDefault` when `softDates` is `true`, never with it. Names and places stay required, as above, and every date term only ranks: a year range stops filtering and `.exact` on it does nothing (measured 2026-12-11; see the `softDates` row). No `.exclude` parameter is offered: only `q.givenName.exclude` was ever tried, its syntax and its effect on records with an empty field are unmeasured, one test of `q.givenName=Patrick&q.givenName.exclude=on` returned ten times the unexcluded pool, and no search has been shown to need it. |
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
| `softDates=true` | `m.queryRequireDefaultExceptDate=on`, in place of `m.queryRequireDefault=on` |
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
| `recordCountry` | **Already strict** — `q.recordCountry=Narnia` returns 0 rather than being ignored, and so does another name of a real country (`Czech Republic` for `Czechia`); see `countryName` | No flag exists and none is needed |
| `recordSubdivision` | **Already strict**, measured the same way as `recordCountry`: a nonexistent subdivision returns 0 rather than being ignored, and a real one (`Alabama`) cut a 13,644,213 country total to 325,982. It is sent as `f.recordSubcountry`: `q.recordSubcountry` returns 0 for a hyphenated subdivision (`Norway,Aust-Agder`: 0 under `q.`, 240,388 under `f.` — `verdict:q. zeroes a hyphenated subdivision`, `verdict:f. honours a hyphenated subdivision`). Note the scope — this establishes only that the value is *honoured*, not how a place scope EXPANDS. The index's subdivision names need not be the place list's (`Buenos Aires` matches nothing; its records are under `Buenos Aires City`); see `subdivisionName`. Whether dropping to a state-level scope rescues a search that nils at county level is a separate, unfinished place investigation and is not answered here | No flag exists and, on this evidence, none is needed |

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

15. `principalName`, `principalBirthDate`, `principalBirthPlace`, `spouseName` ←
    `resolveRelativePersonaContext(entry.content.gedcomx, person, anchor)`, read
    off the RAW gedcomx with the same name, birth-date and birth-place
    derivation as `personName`, `birthDate` and `birthPlace` above. Empty on a
    `principal` anchor. For a principal persona, only the three principal
    fields, and only when the persona holds no `primary` fact and exactly one
    other persona does and is the persona's child by a ParentChild row;
    otherwise empty. Each field omitted when the record does not give it.

**Top-level fields:**

- `query` ← echo of input (only fields the caller supplied).
- `totalMatches` ← `response.results`.
- `paginationCappedAt` ← `4999` (constant). The answer drops it.
- `returned` ← `entries.length`.
- `offset` ← `response.index ?? 0`. A numeric `index` that differs from the
  requested offset on a page with rows is not mapped: the call fails (see
  "Error Handling", the row on a page from another offset).
- `hasMore` ← `response.links?.next?.href != null`.
- `results` ← the mapped `RecordSearchResult[]`.

With `relativeNamed`, `returned`, `offset`, `hasMore` and `results` come from
the scan instead; see [`relativeNamed`](#relativenamed--only-the-records-that-name-the-relative).

**A survey (`summary: true`)** is mapped by `shapeSurvey`. The request is
`buildSearchUrl` with `count=0`, `offset=0` and `c.collectionId=on&c.recordType=on`
after the usual `m.*` flags; an ordinary search's URL is unchanged.
`m.defaultFacets=off` does not suppress these two facets: the same survey with
and without it gave the same 36 collection buckets and 4 record-type buckets
(probe section M). The answer carries `facets[]`, one group per facet, found by
its `params` (`c.collectionId=on`, `c.recordType=on`), each holding its buckets
in `facets[]`. A bucket's `params` carries its filter (`f.collectionId=2026973`,
`f.recordType=2`) and its `displayName` is the collection's title or the record
type's number, so no collections lookup is needed. A total with no `facets` is
refused as a transient failure rather than answered as empty lists.

## FamilySearch's per-user record-search limit

FamilySearch limits record searches per FamilySearch user, not per IP address,
and enforces it by **delaying** requests rather than refusing them. Observed
2026-11-26:

- About **30 record searches per user per 60 s**. Past that, every request is
  held 3 to 11 s before it runs, then answered normally: a 200, no 429, no
  `Retry-After`.
- Every request made while over the limit restarts the 60 s, so the delay
  clears only after a full minute with **no** record search.
- A deep page (`count` 100 with `offset` over 999) counts as three requests.
- Full-text search is not under this limit.
- While over the limit, a request for a deep page can be answered from offset 0
  instead: a 200 with `index` 0 and page one's rows, and no error.
  Observed 2026-12-09, from outside the FamilySearch network, as a patron:
  batch `M01048-5` at offset 1,200 returned index 0 and the same 5 ids as offset
  0; the same request two minutes later returned index 1,200 and other ids. The
  tool refuses such a page (see "Error Handling").
- Separately, record searches with no surname have a site-wide limit of a few
  per second across all users, answered with a 429.

Live probe: one account, from inside the FamilySearch network, plain requests
to the record-search endpoint with no retry and a 25 s timeout.

| Requests | Record search | Full-text, same bursts |
|---|---|---|
| 1 to 30: 8 one at a time over 15 s, then 22 within 1.5 s | 0.4 to 0.9 s | 0.8 to 1.5 s |
| 31 to 135: 9, then 25, in flight | 4.5 to 11.3 s, all 200 | 0.8 to 2.4 s |
| 8 one at a time, straight after | 5.6 to 10.9 s | 0.8 to 1.6 s |
| 6 one at a time, at 2, 4 and 7 minutes after | 0.35 to 0.85 s | 1.6 to 1.7 s |

Tester data from the same period: 774 `record_search` calls, no 429s, 63
refusals (403) returned in 0.1 s, and 161 with no answer in 25 s.

**A count-only search is outside the limit.** `count=0` with the
`c.collectionId` and `c.recordType` facets, which is what `summary` sends.
First observed 2026-12-09, both inside the FamilySearch network and as a patron
outside it: count-only searches answered quickly while ordinary ones slowed past
the 30th. Re-measured 2026-12-14 as a patron, outside the FamilySearch network, by
`dev/probe-record-search-survey.ts` (section M), one request at a time, each
leg after 70 s with no record search:

| Leg | Result |
|---|---|
| Ordinary searches only | Held from number 31 |
| 35 count-only searches, in 21 s | 405 to 2,293 ms, none held |
| Ordinary searches straight after them | Held from number 31, the same as without them |
| 5 count-only searches while over the limit | 423 to 486 ms |

So `recordSearchCost` charges a request with `count=0` nothing, and the
expansion preflight is not run for a survey. A URL with no `count` at all still
costs 1. Nothing can check that FamilySearch keeps count-only searches outside
the limit; the probe is how to find out again.

**The expansion cap.** One call sends at most **8** record-search requests
(`MAX_EXPANSION_REQUESTS`) and searches at most 8 names of a place
(`MAX_PLACE_SEARCHES`), so one call cannot spend most of the minute. Because an
expansion re-reads every name from offset 0 on each page, the cap sets how deep a
multi-name place can be paged with `count: 100`: **400 rows for 2 names, 200 rows
for 3 or 4 names**, and one page of up to 100 rows per name for 5 to 8 names.
These limits are intended, not a bug. A higher cap was weighed and rejected
(Richard, 2026-12-01): reaching 600 rows of a 2-name county takes 42 requests,
and a budget refusal partway fails the whole call, so the retry re-sends every
request while the user's other agents wait behind it. Past the limit the call is
refused with an error naming the number of names, the depth and the 8-request
cap, and saying to narrow the query; when the search is already confined to one
year (a census year), narrowing cannot help, so the error states the fact alone.

**The budget.** The tool keeps each user at most **25** record-search requests
in any rolling 60 s (`RECORD_SEARCH_BUDGET` in `src/utils/user-limits.ts`; the
limit is 30, the rest is margin). Every FamilySearch request whose path starts
`/service/search/hr/v2/personas` passes through it in `fsFetch`, before every
attempt, retries included; a deep page costs 3. It is kept per process, so two
processes on one account each get the full budget.

- **Whose budget.** The connector caller's user id; on the worker path, the
  bearer token (hashed), which is the project owner's grant re-read at every
  attempt and replaced only when the web tier refreshes it, so the key changes
  at refresh; one budget for `LOCAL` (the `.mcpb` and the harnesses). Unlike the
  429 pause, it applies on every surface.
- **When it is spent.** A request waits, in arrival order, for a slot that
  frees within the attempt's allowance (`pauseWaitAllowance`), the same
  allowance the 429 pause waits in. Otherwise it is refused before any network
  I/O with `"FamilySearch slows record searches past about 30 a minute per
  account, and this account has used its share; try again in about N
  seconds."`, marked so retry loops rethrow it. A search's retry span never
  outlasts its own timeout (`searchRetryOptions`), so a wait comes out of the
  request's time and a further name of an expansion keeps its deadline.
- **A place expansion** is checked before it sends anything: when its searches
  will not fit the budget within the retry budget (10 s), the call is refused
  once, up front, rather than spending requests and failing partway. Another
  call can still take slots between that check and the sends; a refusal then
  fails the call as any local refusal does.
- The process-wide budget (`fs-budget.ts`), when on, is checked after a per-user
  slot was taken, so a request it refuses is still counted against the user:
  an overcount, the safe direction.

---

## Error Handling

| Condition | Behavior |
|-----------|----------|
| No anchor field present | Throw: `"search needs at least one anchor: surname, recordCountry or batchNumber. Searches without an anchor are too expensive on the FamilySearch API."` |
| `batchNumber` combined with `recordCountry` or `recordSubdivision` | Throw: `"do not combine batchNumber with recordCountry or recordSubdivision: a batch anchors on its own, and a record-jurisdiction filter that does not match the batch silently returns 0 (indistinguishable from a wrong batch). Drop them and send the batch alone; narrow with surname if needed."` |
| `summary` not a boolean | Throw: `"summary must be true or false."` |
| `summary: true` with `count` or `offset` | Throw: `"summary answers counts, not rows, so it takes no count or offset. Drop them, or drop summary to read the records."` |
| A survey's answer has a total and no `facets` | Throw: `"FamilySearch answered the survey with a total but without its counts per collection and record type. This is a transient failure: try again, or search without summary."` |
| `count` outside `[1, 100]` | Throw: `"count must be between 1 and 100."` |
| `offset` negative | Throw: `"offset must be non-negative."` |
| A place expansion's page needs more than 8 requests (names times pages per name) | Throw, before any request: `"This page is too deep to search every name of the place: ${names} names, each read from the start to offset + count = ${depth}, would take more than 8 requests. Narrow the query (a surname, a year range, a collectionId) so the records fit in fewer pages, rather than paging deeper."` When a year range is a single year, the sentence from "Narrow the query" on is left out. See "FamilySearch's per-user record-search limit". |
| `offset + count > 4999` | Throw: `"offset + count must be <= 4999 (FamilySearch search depth limit). Narrow the query instead of paging deeper."` |
| Year input not a 4-digit year | Throw: `"<field> must be a 4-digit year (e.g., 1809)."` |
| `<event>YearFrom` without `<event>YearTo` (or vice versa) | Throw: `"<event>YearFrom and <event>YearTo must be provided together."` |
| `<event>YearFrom > <event>YearTo` | Throw: `"<event>YearFrom must be <= <event>YearTo."` |
| `recordSubdivision` without `recordCountry` | Throw: `"recordSubdivision requires recordCountry."` |
| `relativeNamed` with `otherGivenName` or `otherSurname` | Throw: `"relativeNamed cannot be sent with otherGivenName or otherSurname: an other person counts as named only when the name matches exactly, so relativeNamed would drop every spelling variant. Search the relative as a father, mother, parent or spouse, or send the search without relativeNamed."` |
| `summary: true` with `relativeNamed: true` | Throw: `"summary answers counts, not rows, so relativeNamed, which keeps only the rows that name the relative, cannot be sent with it. Drop relativeNamed to survey, or drop summary to read the records."` |
| `relativeNamed` with no relative's given name or surname | Throw: `"relativeNamed keeps only records that name the relatives searched for, so it needs at least one: a father's, mother's, parent's or spouse's given name or surname."` |
| `sex` not in `{Male, Female, Unknown}` (case-insensitive) | Throw: `"sex must be 'Male', 'Female', or 'Unknown' (case-insensitive)."` |
| `maritalStatus` not in the four allowed values (case-sensitive) | Throw: `"maritalStatus must be exactly one of: 'Married', 'Single', 'Divorced', 'Widowed' (case-sensitive)."` |
| `recordType` not in the eight allowed values or the six plan-item values | Throw: `"recordType must be one of: birth, marriage, death, census, immigration, military, probate, other (a plan item's vital_record, church, cemetery, land, court or tax is also accepted)."` |
| Not authenticated | Let `getValidToken(principal)` throw its LLM-instruction error. |
| API returns 401 | Throw: `"FamilySearch session not accepted; call the login tool to re-authenticate."` |
| API returns 403 with the firewall's body (JSON `errorCode: "15"`, read by `readForbidden` in `utils/fs-forbidden.ts`) | Throw: `"FamilySearch's firewall blocked the request (403). This is NOT an empty result — coverage is unknown. (status 403; body: ${snippet})"`. It names no cause: every build sends `BROWSER_USER_AGENT`, so a User-Agent fault is not shown. The tail carries the firewall's `incidentId` to the feedback bundle. The e2e preflight FAILs on `blocked the request`. |
| API returns any other 403 (empty, non-JSON, or another `errorCode`) | Throw: `"FamilySearch refused this record search (403). This is NOT an empty result — coverage is unknown. The same search may be answered if tried again later. (status 403; body: ${snippet})"`, where `snippet` is the body's first 120 characters, whitespace collapsed. It names no WAF, User-Agent or build: the header is the constant `BROWSER_USER_AGENT`, and the same header is answered around such a refusal. **The `(status 403; body: …)` tail is how these refusals are diagnosed** — it reaches the feedback bundle on every surface — so do not tidy it away. The e2e preflight WARNs on `refused this record search`. |
| API returns 400 | Read response body as JSON, extract `body.errors[]`, join with `; `. Throw: `"FamilySearch search rejected the query: ${detail}."` Fall back to a generic message if the body isn't parseable. |
| API returns 429 or 5xx | Transient. Retried by `fetchWithRetry` (up to 3 attempts, capped by a 10s budget). If 429 persists after retry exhaustion, throw: `"FamilySearch rate limit reached and did not clear within the retry budget. Wait a minute and try again."` For a connector caller (self-hosted beta E4) a 429 also pauses that user, so its retry usually ends in the local refusal below instead. If 5xx persists, throw: `"FamilySearch record search did not complete after retries (FamilySearch search API error: ${status} ${statusText}). This is a transient failure, NOT an empty result — coverage is unknown."` |
| Request times out (per-attempt `AbortSignal.timeout`, 25s) | Not retried: a 25s attempt outlasts `fetchWithRetry`'s 10s budget (`DEFAULT_RETRY_BUDGET_MS`), so the loop stops after it. Throw: `"FamilySearch record search timed out after 25s and was not retried. This is a transient failure, NOT an empty result — coverage is unknown."` The seconds are the attempt's own timeout (shorter inside a place expansion's shared deadline), and `and was not retried` is said only when that timeout is at least the retry budget. The e2e preflight WARNs on `record search timed out`. |
| `fetch` rejects (network error) | Transient. Retried by `fetchWithRetry` within its 10s budget. If still failing, throw: `"FamilySearch record search did not complete after retries (network or transient error): ${detail}. This is a transient failure, NOT an empty result — coverage is unknown."` |
| API returns 200 with rows, but a numeric `index` that is not the requested offset (single search, or any page of a place expansion) | Throw, rows not returned: `"FamilySearch returned the first page (index 0) instead of offset ${offset}, which it does while this account is over its record-search limit. Try again in a minute. This is a transient failure, NOT an empty result — coverage is unknown."` An `index` other than 0 is named as `the page at index ${index}`. A missing `index`, or a page with no rows (an offset past the end), is not this. Under a place expansion it fails like any other search there: the typed search fails the call, and a further name's message goes in its `placeExpansion.searches[].error`. Checked in `fetchSearchPage`. |

For every row above, the distinguishable message is the point: a refused or timed-out search must never look like an exhaustive one that found little.
| API returns other non-OK status (non-retryable, e.g. 404 or other 4xx) | Throw: `"FamilySearch search API error: ${status} ${statusText}"`. A 429 that outlives the retry budget gets its own message (see above); other non-retryable statuses reach here directly. |
| A local refusal before an attempt (the first, or a retry after the 429 that paused this user): the shared FamilySearch budget is spent, or this connector user is paused after a 429 (self-hosted beta E4), or the user's record-search budget is spent | Rethrown unchanged, never rewrapped as a transient failure, so it keeps its marker: `"FamilySearch asked this account to wait; try again in about N seconds."`, `"The server's shared FamilySearch request budget is spent; try again in about N seconds."` or `"FamilySearch slows record searches past about 30 a minute per account, and this account has used its share; try again in about N seconds."` |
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
  expand the place, fetch, merge, map, return; on a 0 under `recordCountry`,
  search again under FamilySearch's name for the country (`countryName`); on a 0 under a
  `recordSubdivision` the index has no records for, search again under another of its
  names (`subdivisionName`, `retrySubdivision`). `opts.expandPlaces: false`
  (internal, not on the MCP schema) searches the place as typed only; the
  probes that measure FamilySearch's own place matching pass it.
- `recordSearchSummaryTool(input, principal, opts?)` — the entry point for
  `summary: true` (`server.ts` dispatches on it): survey, expand the place
  (each name apart), the `countryName` and `subdivisionName` retries (the
  subdivision checks count-only), then `fitSurvey`. Both entry points run the
  retries through `withIndexNameRetries`.
  `recordSearchTool` refuses `summary: true`.
- `shapeSurvey(data)` — a count-only answer's facets → `totalMatches`,
  `collections` and `recordTypes`, largest first.
- `fitSurvey(answer, budget?)` — leaves out the smallest collections, from the
  longest list first, until the answer fits `TOOL_RESULT_CHAR_BUDGET`.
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
- `resolveRecordParents(gedcomx, primaryId, terms, anchor)` — the `parents`
  list. Pure, same guards as `resolveRelativeTerms`.
- `resolveRelativePersonaContext(gedcomx, persona, anchor)` — the
  `principalName`, `principalBirthDate`, `principalBirthPlace` and `spouseName`
  of a non-principal persona, and the three principal fields of a principal
  persona that holds none of the record's main event, for its child who holds
  it (mapping step 15). Pure, over the raw gedcomx.
- `parseUpstreamErrorBody(body)` — pull `errors[]` from a 400
  response body.

### `packages/engine/mcp-server/src/utils/surname-variant-hints.ts`

- `surnameVariantHints(input, out)` — the whole `surnameVariantHints` rule:
  trigger and content. Import-free, because the eval mock runs it out of the
  compiled build.
- `patronymicVariants(surname)` — the abbreviated forms of one surname, or `[]`.
- `searchFoundNobody(out)` — the did-not-identify-the-subject test.
- `SURNAME_FIELDS`, `PATRONYMIC_ABBREVIATIONS`, `SURNAME_VARIANT_HINTS_NOTE`.

### `packages/engine/mcp-server/src/utils/tree-persons.ts`

- `treePersonsSearchInput(input)` — the `person_search` input for a death or
  burial search's tree people, or `undefined` when the search gets none.
- `treePersonsBlock(answer)` — the `treePersons` block for a `person_search`
  answer, or `undefined` when it holds nobody.
- `TREE_PERSONS_COUNT`, `TREE_PERSONS_NOTE`.

### `packages/engine/mcp-server/src/utils/search-advice.ts`

- `searchAdvice(input, out)` — everything `record_search` adds to say how to
  search next, keyed `patronymicSearch`, `childSurname`, `exactRelativeName`, `childrenSearch`, `census`
  (`SEARCH_ADVICE_KEYS`, the serialization order). The eval mock runs it out of
  the compiled build.
- `patronymicSearchNote(input, out)`, `childSurnameNote(input)`, `exactRelativeNameNote(input)`, `childrenSearchNote(input)`.
- `exactFlagsLeftOff(input)` — the parent's `*GivenNameExact` flags `record_search` does not send on a search that names a parent and no child.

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
| 20 | Default flags `m.queryRequireDefault=on` and `m.defaultFacets=off` are sent on every request without `softDates` | Default flag enforcement |
| 20b | `softDates: true` sends `m.queryRequireDefaultExceptDate=on` and no `m.queryRequireDefault`; omitted or `false`, the reverse | Soft-date flag swap |
| 20c | `softDates: true` with any of the five `*YearExact: true` throws, naming the flag; with no `*YearExact`, or one set `false`, it does not | Soft dates reject `.exact` |
| 20d | Through `recordSearchTool`, the search sent upstream carries the soft flag, and a `*YearExact` pair fetches nothing | Soft dates reach the wire |
| 20e | The schema declares `softDates` as a boolean | Schema |
| 20f | Every search of an expanded place carries the soft flag | Soft dates survive place expansion |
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
| 28 | Surfaces `treeMatches` from `entry.hints` sorted by stars descending | Tree-match surfacing |
| 29 | Resolves the represented persona by ark suffix when there are multiple principals | Multi-principal handling |
| 30 | Sets `hasMore: true` when `links.next` exists | Pagination flag |
| 31 | Echoes `totalMatches` and `query`; never `paginationCappedAt` | Total-count surfacing |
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
| 55 | Survives the slim block | The integration the design turns on |
| 56 | `batchNumber` read when the type is spelled `UdeBatchNbr` | One of the two live spellings |
| 57 | `batchNumber` read when the type is spelled `UdeBatchNumber` | The other live spelling — a one-spelling matcher misses these collections |
| 58 | Read on an unknown type spelling, keyed on `labelId` alone | Pins the design: a third spelling must not silently return nothing |
| 59 | Person-level `fields` (`PR_AGE`, `Role`) never yield a batch | Only the gedcomx ROOT array is the batch's home |
| 60 | Field omitted entirely on a record that traces to no batch | Absence is not a value; most records have none |
| 61 | Read past other root fields (`FilmNumber`, `RecordGroup`, `UniqueId`) | Position independence within the array |
| 62 | Survives the slim block | Proven by sabotage |
| 64 | `results` is ALWAYS present and complete | There is one row list |
| 65 | `surnameVariantHints` emitted for `ut_search_records_023`'s inputs (`surname: "Halsteinsdatter"`, `collectionId: "1468080"`, nil), with no project | The issue's case; needs no `projectPath` |
| 66 | Emitted on `spouseSurname` when the bride is the secondary party | The shape the real index answers |
| 67 | Serialized immediately before `results` | Key order |
| 68 | Silent on a nil `Neal` and a nil `Johnson` | Non-qualifying surname; pins the rejected `-son` case |
| 69 | Silent when the search found records and no ranking ran | Trigger is "did not find the subject", not "any search" |
| 71 | Emitted on `surnameAlt`, the maiden-name union | The field a woman's patronymic most often travels in |
| 72 | `searchFoundNobody` true on a nil and on rows with `subjectResolvable: false`, false otherwise | One test for both hints |
| 73 | A Marriage only on the persona's Couple reaches `events` | The issue's case; persona on `person2` |
| 74 | A Couple the persona is not an endpoint of (the parents') contributes nothing | Endpoint filter; the persona has no Couple of its own, so dedup cannot mask a missing filter |
| 75 | A Marriage on both the persona and the Couple appears once, with the Couple's place | type + date dedup; the kept copy gains the place it lacked |
| 76 | A Couple Marriage with a different date is kept beside the persona's | Rejects a type-only dedup |
| 77 | A search keeps the Couple-derived event on the slim row | Compaction deletes `gedcomx` from the rows, so the event must already be on the stub |
| 78 | A persona with no `id` gets no Couple events, even from a Couple with no `resource` | A missing ref must not equal a missing id |
| 79 | Undated Marriages on two Couples at different places are both kept | An absent date must not make two marriages equal |
| 80 | An undated Marriage on both the persona and the Couple appears once | Undated dedup on the whole event |
| 81 | A repeated persona fact gets the Couple's place on every copy, so compaction collapses it | Filling one copy would leave two non-identical events |
| 82 | The persona on `person1` of its Couple is matched | Every other case puts it on `person2` |
| 83 | A duplicate Couple fact fills the kept copy's missing `value` | The `value` half of the fill |
| 84 | A fact on the persona's ParentChild row is not an event | The `/Couple` type filter |
| 85 | A search returns compacted rows: no `gedcomx`, no `collectionUrl`, titles in `collections` | Every answer is compacted |
| 86 | The Dixon fixture's 100-row page serializes under 40k characters | The overflow the rule exists for |
| 87 | With stale `projectPath`, `subjectId` and `planItemId`, a search with rows and a nil search make no project-store call, and carry no `staged`, `ranked`, `logId`, `rankingSkipped`, `unloggedSearches` or `jurisdictionHints` | Fails on the old code, where staging and the `inProject` read reach the store |
| 88 | Rows come back in FamilySearch's order | No ranking re-orders them |
| 89 | The schema declares no `projectPath`, `subjectId`, `planItemId` or `note` | No project inputs |
| 90 | `parents` lists every parent the record names on a `father*`, `mother*` or `parent*` search; empty when none; omitted with no parent search, on a spouse search, on a principal-only anchor, and with no relationship graph | Tells one couple's children from another's |
| 91 | `parents` survives the slim block, and a 100-row parent-anchored page with `relativeTerms` and `parents` on every row stays under the 40k-character budget (`TOOL_RESULT_CHAR_BUDGET`) | The new field's size cost |
| 92 | A 0 under a country's other name (`Czech Republic`) is searched again under FamilySearch's name (`Czechia`), with `countryName` before `results`; an unknown name adds a note and no second search; FamilySearch's own name, a failed lookup, a search with results, or no `recordCountry` add nothing | `countryName` |
| 93 | `childSurname` is serialized with the other advice keys before `results`, in `SEARCH_ADVICE_KEYS` order, and is absent from a search that names no parent | `childSurname` |
| 94 | `familySearchCountryName` calls England (full name `England, United Kingdom`) and Puerto Rico (a dependency) standard, renames to a country's own name, and `childSurname` is silent for a marriage, death or census `recordType` | Own-name comparison; record-type scope |
| 95 | `exactRelativeName` names each of `fatherGivenNameExact`, `motherGivenNameExact`, `parentGivenNameExact` and `spouseGivenNameExact` set with that given name, and each of `fatherSurnameExact`, `motherSurnameExact` and `parentSurnameExact` set with that surname on a search that names no child, all of them in one note, with `leftOff` for a parent's flag on a search that names no child; it and `exactFlagsLeftOff` are silent with the flag off, with no name for it to hold, for a surname flag on a search that names the person or on the spouse, and for `givenNameExact` | `exactRelativeName` |
| 96 | `exactRelativeName` is serialized with the other advice keys before `results`, in `SEARCH_ADVICE_KEYS` order, and is absent from a search with no exact relative's given name and no parent's surname flag left off | Tool-level placement |
| 97 | A search that names a parent and no child does not send `q.fatherGivenName.exact`; one that names the person does, and `q.spouseGivenName.exact` is always sent | `exactFlagsLeftOff` in `searchOnce` |
| 98 | A 0 under a subdivision with no records is searched again under the first of `familySearchSubdivisionNames` that has records, with `subdivisionName` before `results`; no name with records, or a failed lookup, adds the note and no rerun; a subdivision with records, a search with results, or no `recordSubdivision` add nothing; a failed check of the subdivision adds nothing and a failed name check is skipped; a spent budget before the subdivision's check leaves the 0, and one later gives the note; a 401 fails the call; nothing starts after 15 s, the place search included; a subdivision found to have records is not checked again, whatever its case or spacing, and one found to have none is; after a `countryName` rename the check uses the renamed country and both notes are kept, `countryName` first | `subdivisionName` |
| 99 | `familySearchSubdivisionNames` searches "<subdivision>, <country>" and returns only places directly under the country (including a country whose full name carries a parent) whose names begin with the subdivision's and a space, accents aside, at most 3 in order without repeats; null on a failed lookup, asked again next time; a spent budget is rethrown (`tests/utils/place-resolver.test.ts`) | Candidate names |
| 100 | A relative persona's row gives `principalBirthPlace` from the principal's display `birthPlace`, else its Birth fact's original place, and omits it when the record gives none | `principalBirthPlace` |
| 101 | On a "Famiglia di …" birth entry's shape (child holding the `primary` birth, both parents flagged principal with no facts), the mother's and the father's rows give the child's `principalName`, `principalBirthDate` and `principalBirthPlace` and no `spouseName`, also for a parent marked Principal by `role` alone, and keep them through compaction; the child's own row gives none | Principal parent |
| 102 | A principal persona gets none of the principal fields when it holds a `primary` fact itself, when two other personas hold one, when the one holder is not its child by a ParentChild row, or when it is a bride without the marriage's `primary` fact beside a groom who holds it | Principal parent, narrowness |
| 103 | A survey's URL is the search's with `count=0&offset=0` and `c.collectionId=on&c.recordType=on` after the `m.*` flags; an ordinary search's URL (`summary` absent or false) is unchanged | `buildSearchUrl` |
| 104 | `summary` with `count` or `offset`, or a `summary` that is not a boolean, is refused; `summary` is on the schema; `recordSearchTool` refuses `summary: true`; the server dispatches it to the survey | Validation, schema, dispatch |
| 105 | `shapeSurvey` lists each collection's id, title and count and each record type by name, largest first, finds the facets by `params` in any order, keeps an unnamed type number, answers empty lists for 0, and refuses a total without facets | Survey mapping |
| 106 | A survey sends one count-only request, answers no rows, runs with the record-search budget spent, and retries under FamilySearch's name for a country that matched nothing; a 0 under a subdivision with no records is surveyed again under the first name with records, every check count-only and the budget spent, with `subdivisionName` after `totalMatches` | `recordSearchSummaryTool` |
| 107 | A multi-name place is surveyed per name with the budget spent; `totalMatches` is the largest, never the sum; a further name's failure is reported and the others kept | Survey expansion |
| 108 | An answer over the budget leaves out the smallest collections, from the longest list first, counts them in `collectionsOmitted` and adds `note`; one under it is unchanged | `fitSurvey` |
| 109 | `relativeNamed` keeps only rows naming the father, reads a second page to fill `count`, resumes just past the last kept row, and puts its block before `results` | The scan and `nextOffset` |
| 110 | `relativeNamed` sends the ordinary request: no `.exact`, no `require`, no flag of its own | Fuzzy matching kept |
| 111 | End of pool, the 5-page cap, and the 4999 depth limit each stop the scan with their own `stoppedBy` | Stop conditions |
| 112 | A later page repeating rows already read, or from another `index`, stops as `throttled` and keeps what was read; on the first page it throws | Throttled-page guard |
| 113 | The record-search budget running out after the first page returns what was read as `budget` | Budget |
| 114 | Refused without a relative's name; absent without the flag; under a place expansion only the page is filtered, with no extra request | Validation, scope |
| 115 | With no `count`, `relativeNamed` fills a page of 100, or what is left above offset 4999, and the ordinary search still asks for 20 | Default page size |
| 116 | `relativeNamed` is refused with `otherGivenName` or `otherSurname`, and with `summary`; a search naming a father and a mother keeps only rows naming both | Other names; every relative checked |
| 117 | The budget spent before the first page fails the call; a page that fills on the pool's last row says `poolExhausted: true` | First-page budget; exhausted pool |
| 118 | A `relativeNamed` page cut by `resultsCut` resumes just past the last kept row shown, in both blocks, with `relativeNamed` in both notes; its block's counts and note cover only the rows up to there, whether every row read was kept or only some; a scan that reached the end of the pool or the depth limit, once cut, says `stoppedBy: "count"` and the page is full, not that the pool ended | Cut page |
| 119 | Under a place expansion the note gives the next offset while that call fits, says how to read on with `recordCountry` when it would be refused as too deep, and says the pool ended at its end | Expansion resume |
| 120 | A father search's `otherParents` gives each mother on the kept rows a line with its count and up to 3 record IDs, rows naming no mother under `name: null`, largest count first, just before `note` | Other parents |
| 121 | A mother search's `otherParents` lists the fathers | Other parents, mother search |
| 122 | A search naming both parents, or only a spouse, has no `otherParents` | No other parent |
| 123 | A page cut by `resultsCut` has `otherParents` built from the rows shown only | Cut page summary |
| 124 | A named person's death or burial search makes one tree search and carries `treePersons` before `results`; a failed tree search leaves the answer unchanged; any other search, a later page, and a run with a starting-tree fixture make none | `treePersons` |

`tests/utils/user-limits.test.ts`: `recordSearchCost` is 0 for `count=0` (any
offset) and 1 for a URL with no `count`, an empty one, or `count=00`.

Numbering continues from 31. Cases 35–55 cover `relativeTerms`; 56–63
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

# Soft dates: the right and an impossible birth range give the same total with
# --soft-dates, and very different totals without it
npx tsx dev/try-record-search.ts Kelly --given Patrick --birth-years 1850 1852 --birth-place Ireland --soft-dates --no-expand --summary --count 1
npx tsx dev/try-record-search.ts Kelly --given Patrick --birth-years 1700 1702 --birth-place Ireland --soft-dates --no-expand --summary --count 1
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
