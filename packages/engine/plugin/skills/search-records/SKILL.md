---
name: search-records
description: How to search FamilySearch's indexed historical records for a person thoroughly, both as the principal of a record and as a father, mother or spouse named in other people's records, and how far to vary names, places, dates and record types before saying nothing exists. Use it whenever you search records for a person, look for a spouse, children or parents, or are about to report that a record was not found, and you must use it for any question about whether a person had another spouse, other children or a second family.
---

# Searching records

## Before the first search

1. Write the question as the record that would answer it: what event, about whom, and who else would be named on it.
2. List every anchor you hold for the person: each spelling and form of the name seen in any record, birth range, every place lived and when, each spouse, each child, each parent. Each is a search field.
3. Set the search window from the question, not from the facts already found. A question about events after or apart from the known ones (another spouse, other children, a later residence, a death) needs years and places beyond those of the known records.
4. Plan searches for the person in two roles: as the principal of a record, and as a relative named on another person's record. Run both before concluding.

## Required before concluding there is no other spouse or family

This applies whenever the question asks about another spouse, other children or a second family. Before any such conclusion, run every search below as its own `record_search` call. Do not skip one because earlier searches found nothing.

Settings for every search here: the place at the state, province or country level, never only the home county; the years from about fifteen years after the subject's earliest possible child's birth to the end of the collection's coverage (`collections_search` gives the coverage); every `*Exact` toggle unset.

1. **Children's marriages naming the subject as father.** `recordType: marriage`, `fatherGivenName` and `fatherSurname` set to the subject, and the mother fields left empty, never filled with the known spouse. Run it twice: once with `surname` set to the family surname, and once with no `surname` and `recordCountry` set, for daughters indexed under a married name.
2. **Children's births and baptisms naming the subject as father.** As search 1, with `recordType: birth` (and `church` for baptisms), the years covering the whole span the subject could have had children.
3. **Children's deaths and burials naming the subject as father.** As search 1, with `recordType: death`.
4. **The subject as spouse.** `spouseGivenName` and `spouseSurname` set to the subject, the other party unnamed, once with `recordType: marriage` and once with `recordType: death`.

For a subject who is a mother, use the mother fields in searches 1 to 3, with the father fields left empty.

Read every pool to the end:

- Page through each search's whole pool with `offset`.
- Split a pool too large to read into pools that can be read in full: by decade of the event (the year fields), by county (the place field), or by record collection (`collectionId`). Read every split pool to the end.
- Reading only the first rows of a large pool does not satisfy a required search.
- Record each pool's total and how many of its rows were read.

For every result that names a parent with the subject's name:

- Note the other parent's name, the record's place and its date.
- Either tie the record to the known family, or rule it out with the evidence that excludes it.
- A record that names the subject's name as a parent with a different spouse is a lead. Resolve it with `record_read` and further searches before any conclusion; never pass over it.

Every family found in which the subject's name appears as a parent with a different other parent is listed on its own, never grouped. Each entry gives:

- at least one cited record: its title, date, place and link;
- the specific fact that excludes it: the other father's (or mother's) birth year, residence, death or spouse, or a match to a different tree person.

"And others", "none was tied to the subject" and any other grouping of such families does not satisfy this section. A generic reason such as "different county" or "different place" excludes nothing when the record's event place is a place the subject lived at any time in their life, late life included; such a record needs a specific fact.

## Search the person as the principal

- `record_search` with `givenName`, `surname`, the event's year range (`birthYearFrom`/`birthYearTo`, `marriageYearFrom`/`marriageYearTo`, `deathYearFrom`/`deathYearTo`, `residenceYearFrom`/`residenceYearTo`, or `anyYearFrom`/`anyYearTo`) and place, and `recordType` when the record type is known. Add `isPrincipal: true` only when you want records about the person alone.
- Start broad: surname, given name, the state, province or country, and a wide year range. Add a place, a narrower range, a collection or a relative's name only to cut a pool too large to read.
- Use the full given name a source gives first. When it finds nothing, try each part of a multi-part given name on its own.

## Search the person as a relative on other people's records

The person appears as father, mother or spouse on records about children, spouses and others. Run each of these:

1. **The person as the matched relative.** The person's own `givenName` and `surname` with `isPrincipal: false` and a `recordType` (`birth`, `marriage`, `death`, `church`, `census`). Read each result's `role` to see what the person is on that record.
2. **The person's children through their parent fields.** `fatherGivenName` and `fatherSurname` (or `motherGivenName` and `motherSurname`, or `parentGivenName` and `parentSurname` when the sex is unknown) set to the person, `surname` set to the family surname, the child's `recordType`, a wide year range, and a wide place. Read `parents` on each result for every parent the record names.
3. **A daughter's records under her married name.** Clear `surname`, keep the parent fields, and anchor with `recordCountry`.
4. **The person as a spouse.** `spouseGivenName` and `spouseSurname` set to the person, with the other party's name unknown: clear `givenName`, keep the family surname or anchor with `recordCountry`, and set the record type.
5. When a relative-anchored search returns a result, read `relativeTerms`: `present` means the record names that relative (compare the name); `absent` means it names no such relative; `unknown` means that could not be determined. With `absent` or `unknown`, the result is only consistent with the relationship, never proof of it.

## Questions about another spouse, other children or a second family

1. Do not search only near the known marriage, the known children or the home county.
2. Set the years:
   - another marriage: from the person's earliest marriageable age to their death, or to the end of the record coverage when the death is unknown;
   - children's births: across the whole span the person could have had children;
   - children's marriages and deaths: from about fifteen years after the earliest possible child's birth to the end of the record coverage.
3. Set the region: every place the person is known or suspected to have lived, the neighbouring counties, and the state, province or country around them. Start at the state, province or country level and narrow only when a pool is too large.
4. Search, each as its own search:
   - the person as principal of a marriage, with no spouse name;
   - the person named as spouse on another marriage, a death or a burial;
   - children's births or baptisms naming the person as a parent;
   - children's marriages naming the person as a parent, which often name both parents and state the parents' residence;
   - children's deaths and burials naming the person as a parent.
5. On every child's record found, read the other parent's name. A different other parent, or children born in overlapping years in different places, is a lead to a second family; list it with the records that show it.
6. Read every result pool to the end with `offset`. Split a pool too large to read by decade of the event, by county or by `collectionId`, and read every split pool to the end; never leave a pool at its first pages.

## Vary before concluding

When a search does not find the person, change one thing at a time, in this order, and keep a list of what each search used:

1. **Years.** Widen to ten years either side; then drop the years; then switch the year field to `anyYearFrom`/`anyYearTo`.
2. **Place.** Go up a level (county, then state or province, then country); try a neighbouring jurisdiction and any jurisdiction the place belonged to at the time of the event; move the place to another event field (`birthPlace`, `residencePlace`, `marriagePlace`, `deathPlace`, `anyPlace`); then drop the place.
3. **Role.** Search the person as principal and as a relative, and search through a spouse, a parent or a child, as above.
4. **Given name.** Spelling variants, abbreviations (Wm, Thos, Jas), initials, a middle name used as the call name, nicknames, and a name another record gave the person. `get_name_variants` lists variants of a given name.
5. **Surname.** Spelling and phonetic variants written out, with and without prefixes (Mc, Mac, O', van, de), a married or maiden name, and for a patronymic, no surname at all. Then wildcards: `*` for any run of letters and `?` for one letter, at the start, middle or end.
6. **Drop a name.** Clear the given name; or clear the surname and anchor with `recordCountry`, keeping the given name, years, place and a relative's name. A record indexed with no surname is reached only by a search with no `surname`.
7. **Record type and collection.** Try each record type that could name the person, and search without `collectionId` before searching inside one.

Rules while varying:

- Every `record_search` needs `surname`, `recordCountry` or `batchNumber`.
- Leave the `*Exact` toggles unset while looking. An exact search only removes records; it never finds one the fuzzy search missed.
- A relative's name on a search keeps records silent about that relative, so a hit may name no such relative, and a miss means a term about the searched person did not match.
- A different given name already seen for the person or a relative is searched in place of the first, not beside it.
- A response that names a further search (`childrenSearch`, `childSurname`, `patronymicSearch`, `surnameVariantHints`) is followed before the next variation.

## When the indexed search finds nothing

1. Check what the collections cover: `collections_search` for the place, and `catalog_search` for filmed and image-only holdings.
2. Search the text of unindexed pages with `fulltext_search`, using the surname with a distinguishing term (a spouse's or parent's name, a place).
3. Browse unindexed volumes with `volume_search`, `image_search` and `image_read` when a record set exists only as images.
4. Find other sites' collections for the place with `external_links_search`, and build their search links with `build_external_search_url`.

## A person who drops out of the records

When the person vanishes while parents or siblings appear in later records:

1. Search the person as an heir where each parent and sibling died: probate, estate and deed records name every child, including one who married, moved away or never emigrated.
2. In `fulltext_search`, pair each part of the given name on its own with the surname written with `*` for its middle letters, keeping its first three letters and its ending, each with + in front: +Given +Abc*xyz. Machine reading drops, doubles and merges letters inside a surname, and the wildcard still matches.
3. Search the parents' names with the place they died, and the heirs' land, in the deed and probate collections and films for every year the estate was open.

## Reading the results

- Check each candidate's role, age or birth year, place and named relatives against what is known. A same-named person with a different birth year, different parents or a different spouse is a different person until another record ties them together.
- Open a promising result with `record_read` before using what it says.
- A woman found only under a married name is a candidate, not the person, until a record gives her maiden name or her parents. Keep searching for one that does before building on her.
- A rejected candidate does not end the search: go on to the next result in the pool.

## Reporting

1. List every search run: the fields sent, the total returned, and what was found.
2. Name each record ruled out and why: wrong age, wrong parents, wrong spouse, wrong place, or another person of the same name.
3. Report a search that found nothing as "not found under" the fields used, never as proof that no record exists.
4. Say no record exists only when the record type was kept for that place and time, the collection searched covers that place and time, and the person should appear in it; state each of the three.
5. Name the searches not yet run: roles, years, places, record types and repositories.
6. A conclusion about another spouse, other children or a second family lists:
   - each required search with its fields, and for each pool it was split into, the pool's total and how many rows were read;
   - every family naming a parent with the subject's name, one entry each, with its cited record and its ruling: tied to the known family, or ruled out by a specific fact;
   - all of this even when every family is ruled out.

   Without that list, state no conclusion. When any pool was not read in full, the conclusion is provisional: say so, and name the pools left unread.
