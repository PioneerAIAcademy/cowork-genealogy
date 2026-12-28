# Specification: `record_read` tool

> **Status:** live. Implementation: `packages/engine/mcp-server/src/tools/record-read.ts`
> (the handler, `recordReadTool`, and the tool call, `recordReadMcpTool`) and
> `compactRecordReadAnswer` in
> `packages/engine/mcp-server/src/utils/staged-compaction.ts` (the answer's
> shape at the MCP boundary).

`record_read` reads one FamilySearch historical record and returns it as
simplified GedcomX (`simplified-gedcomx-spec.md`). One read returns every
persona on the record, so reading a second persona of the same record adds
nothing.

**No project state.** The tool takes `recordId` alone. It reads and writes no
project file: every call is a live read, nothing is staged, and no `inProject`
mark is added.

## 1. Input

| Parameter | Type | Required | Meaning |
|---|---|---|---|
| `recordId` | string | yes | A record-persona ARK (`ark:/61903/1:1:QVS9-DHDB`, `record_search`'s `recordId`), its bare id (`QVS9-DHDB`, read as a persona), or a record ARK (`ark:/61903/1:2:MH6G-QW2`, `record_search`'s `recordArk` or a tree source's `url`). A scheme-prefixed id (`legacy-nfs:…`, `capture:…`, `ancestry:…`) is refused (§3). |

## 2. The read

Fetches the record from FamilySearch's record API: a persona from
`https://www.familysearch.org/platform/records/personas/{id}`, a `1:2:` record
from `…/platform/records/records/{id}`. `extractEntityId` returns the
id with its kind, so a `1:2:` suffix never reaches the persona route: the two
are separate id spaces, and a `1:2:` suffix read as a persona once returned an
unrelated person as a clean success. Both routes return the same
document: measured 2026-12-14 on `1:2:MH6G-QW2` against its persona
`1:1:M6N4-PM7`, byte-identical after conversion.

The answer comes gzip-compressed. The recapi routes
(`https://sg30p0.familysearch.org/service/cds/recapi/records/persona/{id}.json`
and `…/recapi/records/{id}.json`), read before, send the same document
uncompressed, with or without `Accept-Encoding: gzip`. Measured 2026-12-17 on
`1:1:M9PQ-CHK`, a 100-person 1900 census record of 2.1 MB: recapi took 12 to
120 s over six reads, against the read's 30 s timeout, and the platform route 1
to 3 s. On four records (`1:1:M9GP-DSM`, `1:1:VJRW-GQY`, `1:1:M6N4-PM7`,
`1:2:MH6G-QW2`) the two documents differ only in the Collection source's url
(`…/platform/records/collections/{n}` for `…/service/cds/recapi/collections/{n}`)
and in `links` on the record and each persona; after conversion only that url
differs, and the compacted answer carries neither. The fetch converts it with
`recordReadDocument` (standard places named in English for each fact's date),
and adds `lineNumber`, `sourceLocator`, `imageArk`, `viewerUrl`, `imageGroupNumber`,
`externalImageUrl`, `filmCitation`, `birthRanges`, `parentBirthplaces` and `familyCounts` (§4). On a record read a
fact's `standard_date` can be fuller than its `date` (`gedcomx-convert-spec.md`,
"A record read's fuller date").

`recordReadTool`, the handler, takes `recordId` alone too and stages nothing.

## 3. Errors

The handler throws; the server returns `{ error }` with `isError: true`.

- An empty `recordId`.
- A `3:1:`/`3:2:` document-image ARK, or any typed ARK other than `1:1:` and
  `1:2:`: refused by `extractEntityId`, before any fetch.
- A scheme-prefixed id: one that is not an ARK once `toArk` has read it and
  still contains `:` (`legacy-nfs:MMVZ-Z9T`, `capture:…`, `ancestry:…`). It
  names a source outside FamilySearch's record-persona id space, and its suffix
  read as a bare id can name an unrelated persona. Refused by
  `extractEntityId`, before any fetch.
- FamilySearch 401 (the rejected-token message), 403 (restricted), 404 (not
  found), 429 (rate limit not cleared within the retry budget), any other
  non-2xx.
- A network failure, timeout, 429 or 5xx is retried first: five attempts with
  backoff from 400 ms, every one inside `fetchWithRetry`'s 10 s budget
  (`RECORD_READ_RETRY`). The request's default three attempts span about a
  second, and a network blip outlasted them in a thomas-hanrahan-marriage e2e run
  on 2026-11-16, losing three of the five records attached to its subject. A first
  attempt that times out spends the budget, so a read never retries past its own
  timeout.

## 4. Fields the handler adds

- **`lineNumber`** — the entry's line (entry) number on its page, trimmed;
  absent when missing or blank. Read in this order:
  1. The requested persona's own `fields[]` value labelled
     `SOURCE_LINE_NBR_ORIG` (`personaFieldText`). US 1920, 1930, 1940 and 1950
     and England 1911 index each person's line there: measured 2026-12-17,
     `1:1:MDTX-BRS` (1920) 86 to 89, `1:1:XMK3-P9J` (1930) 25 and 26,
     `1:1:K72G-LZS` (1940) 13 to 18, `1:1:6FMX-FNSG` (1950) 9 to 12,
     `1:1:X7J7-RQ4` (1911) 1 to 3, one per person. The root carries none on
     those records, or only the last person's (18 on `K72G-LZS`).
  2. Else the raw record's ROOT `fields[]` value of the same label
     (`rootFieldText`): `44` on VJRW-GQY, entry #44 of a Bikács baptism
     register. **Not for a household** (`recordHasHousehold`: two or more
     personas, any carrying `PR_RELATIONSHIP_TO_HEAD`,
     `PR_RELATIONSHIP_TO_HEAD_ORIG`, `SOURCE_HOUSEHOLD_ID_ORIG` or
     `SOURCE_HOUSEHOLD_ID`). There the root line is one value for the whole
     record, the same whichever persona is read: the 1900 household of
     `1:1:M9GP-DSM` (head on line 40, then 41, 42, 43) gave 41 for all four,
     and the 100-person lodging-house record `1:1:M9PQ-CHK` gave 100 for a
     lodger on line 2; neither indexes a persona's own line. A one-person
     record keeps its root line whatever fields its persona carries: it can
     only be that person's (`1:1:QG29-1G4J`, a head, 1112).

  A persona's `PR_EXT_LINE_NBR_ORIG` (US 1880) is not the printed line: it counts both
  sides of the sheet, so line 26 of a B side is 76. It comes with or without `imageArk`: with a crowded
  register page open, it says which entry is the record. The page's image
  number (`FS_IMAGE_NBR`) is not given as a field of its own: it counts within
  the film's item, so it means something only beside the film and item of a
  citation, and goes out only in `filmCitation`.
- **`imageArk`** — the page image's document-image ARK. The requested persona's
  own source refs are tried first, then document order; a source is skipped
  only when it names a `resource_type` that is not `DigitalArtifact*`. Keeps the
  source url's `i=`/`cc=`/`groupId=` params. Absent when the record has no
  page-image source. The persona is found by `findRequestedPersona`
  (`src/utils/requested-persona.ts`): `persons[].id`, or `persons[].ark`
  reduced to its bare id, equal to the bare id of `recordId`. A `1:2:`
  `recordId` names no persona, so it finds none and document order is used.
- **`viewerUrl`** — the FamilySearch viewer URL built from `imageArk`; present
  only with it.
- **`imageGroupNumber`**: the film the record's page is on, for `image_search`.
  It is the text of the raw record's ROOT `fields[]` value whose `labelId` is
  `FS_DIGITAL_FILM_NBR` (`005470638`), read by `rootFieldText`
  (`record-index-fields.ts`), which `record_search`'s batch number shares. It is
  never `FS_FILM_NBR`: that one sits on the persona, holds the old microfilm
  number (`0017145` beside the Peru record `1TVW-1PV`'s `005155907`), and
  `image_search` cannot take it.
- **`externalImageUrl`**: the `url` of the first source whose `resource_type`
  starts with `DigitalArtifact` and whose url is http(s) on a host other than
  `familysearch.org` or a subdomain of it. One example is the Church History
  Database page that William Giles's pioneer overland record `QK9B-CXV4` points
  at. No image tool reads it, so it goes to the researcher to open.

  Both come only when the record has no `imageArk`. With a page image, the page
  itself is readable through `imageArk`, and a bare film number beside it invites
  a browse of the whole film.
- **`filmCitation`**: `{ film, item?, image? }`, which film, item and image the
  page is, for a citation only. It comes only WITH `imageArk`, on a live read.
  - `film` is the root `FS_DIGITAL_FILM_NBR`, or its first `_` part when the
    value is `<film>_<item>_<group>` (`004518800_004_M9S4-498` gives
    `004518800`). It must be digits, or there is no `filmCitation`. Never
    `FS_FILM_NBR`, the old microfilm number.
  - `item` is that value's second part as a number (`4`), on a film split into
    items.
  - `image` is the root `FS_IMAGE_NBR` as a number (`43`). It counts within the
    item, or within the film when it is not split: live on 2026-12-11, the Avellaneda
    marriage `QJRM-GV8V` is image 43 of item 4 of film 004518800, whose images are
    the film's 578th to 803rd. The two records seen with a bare film number
    (`XN63-7VR` on 004097567, `QVS9-DHDB` on 100415110) were both on films not split
    into items, so their image counts within the film.
  - `image` comes only when the record names one page image. The root number is
    the record's, and on a record spanning several scans `imageArk` may be the
    requested co-resident's later one.
  - An `item` or `image` that is not a positive whole number is left out.

  This changes an earlier decision. Before, no film number came with a page
  image, so that the film would not be browsed. But a citation to the page names
  the film, the item and the image ("DGS 004518800, item 4, image 43"), and a
  researcher's citation needed all three: a comparison test on that marriage had
  the browser arm cite them from the viewer, while the arm that used the tools
  could not. The risk of a browse is now met by the description, which says the
  field is for a citation only, and to read the page with `image_read` on
  `imageArk`, not browse the film. Its `film` and `item` are what `image_search`
  takes, so the description is what stands between it and a browse.
- **`sourceLocator`**: `{ publication?, roll?, sheet?, volume?, page?, quarter? }`, where the
  record sits in its original publication, for a citation only: the NARA
  citation for a census names "microfilm publication T9, roll 708", and the
  1880 page is "sheet 297C". Each part only when indexed, read by
  `sourceLocatorOf` (`record-index-fields.ts`); absent when none is. It comes
  with or without `imageArk`.
  - `publication` is the ROOT `EXT_PUB_NBR_ORIG` (`T9` on the 1880 census
    `M6FS-5VZ`, `M432` on the 1850, `M593` on the 1870, `M653` on the 1860).
  - `roll` is the ROOT `EXT_FILM_NBR_ORIG` with its leading zeros dropped (`0708`
    gives `708`), and only WITH `publication`. Without one the label is some
    other original film number that no citation calls a roll. A value that is not
    all digits is kept as indexed. FamilySearch's own citation of `M6FS-5VZ`
    reads "roll 708". The 1860 and 1870 records read live carry no roll.
  - `sheet` is `SOURCE_SHEET_NBR_ORIG` with `SOURCE_SHEET_LTR_ORIG` after it
    (`297` and `C` give `297C`); the number alone when there is no letter. The
    letter is read from the same source as the number, so two personas on
    different sheets never lend each other one.
  - `volume` is the first of `SOURCE_VOLUME_ORIG`, `SOURCE_VOLUME_NBR_LTR_ORIG`,
    `SOURCE_VOLUME_NBR_ORIG` and `SOURCE_VOLUME` that is indexed, kept as indexed
    (`4A`, `10B`, `16`). It is the volume an index or register names, not the
    top-level `volume`, which is the one the page image is in. It goes with the
    page: from the page's own source, else the root, or from the requested persona
    when the page is the root's. One persona's page is never given another
    persona's volume. With no page indexed it is read as `sheet` is.
  - `quarter` is the root's `EVENT_REG_QTR` (`Oct-Nov-Dec`), from its own label or
    from the JSON object in an `FS_UNSUPPORTED` value. `FS_UNSUPPORTED` text that
    is not a JSON object is passed over.
  - `page` is `SOURCE_PAGE_NBR_ORIG`, or `SOURCE_PAGE` when no source
    on the record has that: on the persona in the 1860 and 1870 censuses and the Missouri state census, on the root in the Iowa county death
    records.
  - `sheet` and `page` are read from the requested persona first (found as
    for `imageArk`), then the root, then the other personas in order. A
    household can run onto a second sheet, and the persona asked for is the one
    whose own sheet counts; a `1:2:` `recordId` names no persona, so the root and
    then document order are used.
  - Measured live on 2026-12-15 across 20 records: the 1850, 1860, 1870 and 1880
    US censuses carry a publication; only the 1880 carries a sheet; the 1860,
    1870 and the Missouri 1876 state census carry a page; the Ireland, Uruguay,
    Ohio marriage and newspaper records carry none of the four. Before this field
    a record read gave the film and image only, and a comparison test had the
    browser arm cite "roll 708, sheet 297C" for an 1880 census household that the
    tools' arm could not.
  - Measured live on 2026-12-16 across 86 index entries: all 62 from the England
    and Wales birth, death and marriage indexes carry a volume and a page, under
    different labels within the marriage index alone, and 47 carry a quarter. Of
    the other 15, 6 marriages of the 1940s give it in the date (`Jul to Sep 1948`)
    and 9 deaths from 1925 on give none. Of 24 from the Irish civil registration
    indexes, all carry a page, 23 a volume and none a quarter. An 1895 marriage
    (`2D1Z-CVG`: 4A, 1392, `Oct-Nov-Dec`) had given its page only. The General
    Register Office reference is quarter, district, volume and page, and the page
    numbers restart each quarter. FamilySearch's own web page for that record does
    not show the quarter.
- **`birthRanges`** — persona id → the birth years its stated age implies, from
  `birthRangesFor` (`record-extract.ts`). Absent when no persona has one. Top
  level only.
- **`parentBirthplaces`** — persona id → `{ father?, mother? }`, the persona's
  father's and mother's birthplaces as the record indexes them: the per-persona
  `PR_FTHR_BIR_PLACE` and `PR_MTHR_BIR_PLACE` fields (or their `_ORIG` forms),
  read by `recordIndexFields`, trimmed, blanks left out. The 1880 US census
  indexes both columns (`MZZ6-RF1`: "Ireland", "Ireland"). A persona has an entry
  only when one of the two is indexed; absent when no persona has one. Top level
  only. `toSimplified` drops `fields[]`, so without this a researcher had to read
  the page image for columns FamilySearch had already indexed.
- **`familyCounts`** — persona id → `{ yearsMarried?, children?, livingChildren? }`,
  the persona's years married, number of children and number of them living as the
  record indexes them: the per-persona `PR_CNT_YEARS_MARRIED`, `PR_CNT_CHILDREN`
  and `PR_CNT_LIVING_CHILDREN` fields (or their `_ORIG` forms), read by
  `recordIndexFields`, trimmed, blanks left out. Strings as indexed; `"0"` is a
  value and is kept. A persona has an entry only when one of the three is indexed.
  Top level only. The persona cap (§6.2) keeps entries for whole personas only, so
  in a capped answer an absent entry, or an absent map, does not mean the record
  indexes none. An index can misread the page: one 1900 household indexes 1 child
  where the page reads 6, so the tool description says to check a count on the
  page image before relying on it.
  - Measured live on 2026-12-17: the 1900 US census carries all three (26 records),
    the two child counts only as `_ORIG`; the 1911 England and Wales census carries
    `PR_CNT_YEARS_MARRIED_ORIG` only (26 records); the 1910 (20 records) and the
    1880, 1920, 1930 and 1940 (8 each) US censuses carry none. The un-suffixed child
    labels are read too but have not been seen.
## 6. The answer

What the caller receives is the handler's document after
`compactRecordReadAnswer(result, recordId)`, applied by `recordReadMcpTool`,
which `server.ts`'s `record_read` arm calls. The type is `CompactRecordReadAnswer`
(`src/types/record-read.ts`).

### 6.1 Cuts

- **Sources.** `sources[]` is replaced by:
  - `citation`: the citation of the requested persona's own source (a
    `resource_type: "Person"` source, or one with no `resource_type`, whose
    `url` reduces to the persona's bare id or ark), else the `Record` source's,
    else the first source's that has one;
  - `recordUrl`: the `Record` source's `url`;
  - `collectionTitle`: the `Collection` source's `title`, only when `citation`
    does not contain it. With no citation on any source, the first source title
    (persona source, Record source, then document order).
  - `volume`: the register volume the page image is in, `{ place?, dateRange? }`
    from a `DigitalArtifact` source's `coverage` (`standard_place`,
    `date_range`). The source whose `url` reduces to `imageArk`'s bare id is
    used, else the first `DigitalArtifact` source that has a coverage. Absent
    when none has one. Its place is where the register was kept, often a town
    where the index's own place is only the province or county, not where the
    event happened. The coverage's `record_type` is not returned: FamilySearch
    gives one type for a whole volume, and a parish book holding baptisms,
    marriages and deaths together is labelled with one of them (an 1850 Lisková
    baptism, `1:1:KHQN-KC7`, comes back in a `ReligiousDeathRegister`), which
    contradicts the record's own facts. The church or office that kept the
    register is the author of its Catalog entry: `catalog_search` by `filmNumber`
    (`filmCitation.film`, or `imageGroupNumber` up to its first `_`; a split
    number answers 400). One film can hold several churches' registers, so the
    description says to pick the entry by place. Live on 2026-12-22, film
    005190397 (the 1895 Halifax marriage `1:1:DH12-1G3Z`, item 1, image 160)
    returns Saint Mary's Basilica, Halifax, and Saint Bernard, Enfield, both with
    1895 marriages in their film notes; the record carries no `volume`, and
    `image_search` gives item 1's `place` as Halifax. `record_read` makes no
    Catalog call: it would add a request to every read.
  - `recordPlace`: the `Record` source's `coverage.standard_place`, only when it
    ends in the place of one of the record's facts (`place` or
    `standard_place`, on a persona or a relationship) of two parts or more,
    and has more parts than that place: a Find a Grave Index entry's coverage names the cemetery where
    its burial fact names only the town. Parts are compared without case, and
    "United States of America" counts as "United States". Absent when a fact's
    place has the same parts, since the answer already gives it, and when the
    coverage ends in no fact's place: a pension index entry whose residence is
    the state of Kansas has its coverage standardized to a Kansas in Illinois.
    A fact naming only the country does not count, since every place in that
    country ends in it.

  Every `{ref}` list goes with it: on persons, names, facts, relationships and
  relationship facts.
- **Ids.** Name, fact and relationship ids go. `persons[].id` and
  `persons[].ark` stay: relationships and `birthRanges` name personas by id.
- **`places`** (the top-level place descriptions) goes.
- A relationship `type`'s `http://familysearch.org/types/relationships/` prefix
  goes (`Sibling`, `Grandparent`, `ParentChildInLaw`, `Relative`).
- A name `type` of `BirthName` goes.
- A fact's `place` goes when it equals its `standard_place`.

Kept: `principal`, `gender`, names, facts, relationships, `lineNumber`, `sourceLocator`, `imageArk`,
`viewerUrl`, `imageGroupNumber`, `externalImageUrl`, `filmCitation`, `birthRanges`,
`parentBirthplaces`, `familyCounts`, `volume`, `recordPlace`.

### 6.2 The persona cap

Constants in `staged-compaction.ts`: `RECORD_READ_FULL_PERSONAS` = 40 and
`RECORD_READ_STUB_PERSONAS` = 60, the stub count set so a 150-persona household
compacts to at most 39,000 characters (`tests/utils/staged-compaction.test.ts`).

When a record has more than `RECORD_READ_FULL_PERSONAS` personas:

1. Slots are ordered: the requested persona; its one-hop relatives (the other
   end of any relationship naming it), in document order; the principal; then
   every other persona in document order.
2. The first `RECORD_READ_FULL_PERSONAS` in that order stay whole.
3. The next `RECORD_READ_STUB_PERSONAS` become stubs, `{ id, ark?, gender?,
   names }`, with no facts. A stub's `familyCounts` key goes; its `birthRanges`
   and `parentBirthplaces` keys stay. Reading the stub by its own ark gives it
   the first slot, so its facts and counts come back; the description says so.
4. The rest are left out of `persons`, and `personsOmitted` counts them. Every
   relationship naming an omitted persona, and its `birthRanges`,
   `parentBirthplaces` and `familyCounts` keys, go too (an emptied map goes).

`persons` keeps document order. With no persona matching `recordId`, and
always for a `1:2:` `recordId`, step 1 has no requested-persona slot.

### 6.3 Idempotence

Compacting a compacted answer changes nothing: it has no sources, ids or
places left, and the cap picks the same personas again, since the whole ones
precede the stubs in each slot class.

### 6.4 Who gets the full document

Only the MCP answer is compacted. `recordReadTool`'s own result and
`readRecordLive` (the live read with its raw `indexFields`, exported for in-process
callers) keep the full document.

`tests/tools/record-read.test.ts` pins that only `record-read.ts` imports
`compactRecordReadAnswer` and only `server.ts` imports `recordReadMcpTool`. No read returns the full document to the caller.
