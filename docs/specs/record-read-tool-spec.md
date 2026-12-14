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
mark is added. The behaviour it had before lives at the `old-server` tag.

## 1. Input

| Parameter | Type | Required | Meaning |
|---|---|---|---|
| `recordId` | string | yes | A record-persona ARK (`ark:/61903/1:1:QVS9-DHDB`, `record_search`'s `recordId`) or its bare id (`QVS9-DHDB`). A scheme-prefixed id (`legacy-nfs:…`, `capture:…`, `ancestry:…`) is refused (§3). |

## 2. The read

Fetches the persona from FamilySearch's record API, converts it with
`recordReadDocument` (standard places named in English for each fact's date),
and adds `lineNumber`, `imageArk`, `viewerUrl`, `imageGroupNumber`,
`externalImageUrl`, `filmCitation` and `birthRanges` (§4). On a record read a
fact's `standard_date` can be fuller than its `date` (`gedcomx-convert-spec.md`,
"A record read's fuller date").

`recordReadTool`, the handler, takes `recordId` alone too and stages nothing (§5).

## 3. Errors

The handler throws; the server returns `{ error }` with `isError: true`.

- An empty `recordId`.
- A `1:2:` record ARK (record_search's `recordArk`, or a tree source's `url`)
  or a `3:1:`/`3:2:` document-image ARK: refused by `extractEntityId`, never
  resolved to some persona.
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

- **`lineNumber`** — the entry's line (entry) number on its page: the text of
  the raw record's ROOT `fields[]` value labelled `SOURCE_LINE_NBR_ORIG`, read by
  `rootFieldText` and trimmed (`44` on VJRW-GQY, entry #44 of a Bikács baptism
  register). Absent when it is missing or blank. A persona's own `fields[]` is
  never read for it. It comes with or without `imageArk`: with a crowded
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
  reduced to its bare id, equal to the bare id of `recordId`.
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
- **`birthRanges`** — persona id → the birth years its stated age implies, from
  `birthRangesFor` (`record-extract.ts`). Absent when no persona has one. Top
  level only.
## 5. Staging (removed)

Nothing stages a record. The in-process staging leg `recordReadTool` kept for
`extraction_append` went with that tool; it is at the `old-server`
tag.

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
    contradicts the record's own facts.

  Every `{ref}` list goes with it: on persons, names, facts, relationships and
  relationship facts.
- **Ids.** Name, fact and relationship ids go. `persons[].id` and
  `persons[].ark` stay: relationships and `birthRanges` name personas by id, and
  `merge_warnings`' `merges` pairs do too.
- **`places`** (the top-level place descriptions) goes.
- A relationship `type`'s `http://familysearch.org/types/relationships/` prefix
  goes (`Sibling`, `Grandparent`, `ParentChildInLaw`, `Relative`).
- A name `type` of `BirthName` goes.
- A fact's `place` goes when it equals its `standard_place`.

Kept: `principal`, `gender`, names, facts, relationships, `lineNumber`, `imageArk`,
`viewerUrl`, `imageGroupNumber`, `externalImageUrl`, `filmCitation`, `birthRanges`, `volume`.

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
   names }`, with no facts.
4. The rest are left out of `persons`, and `personsOmitted` counts them. Every
   relationship naming an omitted persona, and its `birthRanges` key, go too (an
   emptied `birthRanges` goes).

`persons` keeps document order. With no persona matching `recordId`, step 1
has no requested-persona slot.

### 6.3 Idempotence

Compacting a compacted answer changes nothing: it has no sources, ids or
places left, and the cap picks the same personas again, since the whole ones
precede the stubs in each slot class. The eval harness depends on this
(§8).

### 6.4 Who gets the full document

Only the MCP answer is compacted. `recordReadTool`'s own result and
`readRecordLive` (the live read with its raw `indexFields`, exported for in-process
callers) keep the full document.

`tests/tools/record-read.test.ts` pins that only `record-read.ts` imports
`compactRecordReadAnswer` and only `server.ts` imports `recordReadMcpTool`. No read returns the full document to the caller;
`sidecar_read` refuses `record_read` refs.

## 7. `merge_warnings`

The answer is passed to `merge_warnings` as `candidateGedcomx` as it is.
`sanitizeCandidate` (`merge-shared.ts`; `merge-gedcomx-spec.md` §5b.2) makes it
a valid tree candidate, full or compacted: it mints the missing name, fact and
relationship ids, sets a missing `gender` to `Unknown` and a missing
`given`/`surname` to `""`, drops titleless sources and relationships that are
not ParentChild or Couple, and, when the candidate has no `sources`, builds
one source `S1` from `citation`, `collectionTitle` and `recordUrl`. Its title
is `collectionTitle`, else the first double-quoted run of `citation` with
trailing punctuation removed (FamilySearch often quotes the title with its
comma, `"United States Census, 1860,"`), else the citation.

The rebuilt source gives `hasSameCensus` a candidate title and url: a persona
with no source refs reads every candidate source. The check compares census
collection names, not whole titles: the first double-quoted run of a title, else
the whole title, lowercased with trailing `,`/`.` dropped and `, Census` folded to
` Census`. So `extraction_append`'s Record-source title (`Entry for John Becker and
Louisa Becker, "United States, Census, 1900"`), `person_read`'s per-person title
(`Henry Gaetjen, "United States Census, 1940"`) and the rebuilt bare collection
title of one census all match. The tree side reads only the sources its person,
facts and names reference; an unsourced tree person never fires.

Before comparing, it drops each tree census source whose url, as a canonical ark
(`toArk`, so `www.` or not), is the paired candidate persona's `ark` or the
candidate's record (`1:2:`) ark — `S1.url` on a compacted answer. That source is
this record, not a second enumeration. A tree source with no url is never
dropped, and its ark is read from `url`, never `citation` (the two can name
different personas of one record). Accepted gaps:

- (a) A wrong pairing inside one household fires, and a tree source carrying
  another household member's persona ark falsely fires.
- (b) A persona beyond the persona cap (`personsOmitted`) carries no ark, so its
  tree source is not skipped.
- (c) A tree source with a non-FamilySearch url is compared by title only. A
  title with no quoted collection (`Household of David Bagley, United States
  Census, 1820`) or a variant spelling (`Minnesota, State Census` against
  `Minnesota State Census`) does not match.
- (d) A tree source on the record's `1:2:` ark is skipped whoever it is paired
  with, so a wrong pairing there stays silent.

`old-server:packages/engine/mcp-server/dev/replay-same-census.ts` replays every committed
e2e `merge_warnings` call under the old and the current rule and prints each pair
whose result changed.

## 8. The eval harness

`eval/harness/harness/mock_mcp.py` serves `record_read` from fixtures and runs
the compiled `compactRecordReadAnswer` on every served answer, after
`birthRanges` and the `indexFields` strip, with the agent's call
`recordId` (never the fixture's `~`-prefixed predicate). The fixtures stay in
the full shape.
