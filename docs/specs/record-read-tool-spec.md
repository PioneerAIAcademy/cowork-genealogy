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
| `recordId` | string | yes | A record-persona ARK (`ark:/61903/1:1:QVS9-DHDB`, `record_search`'s `recordId`) or its bare id (`QVS9-DHDB`). A scheme-prefixed id (`legacy-nfs:…`, `capture:…`, `ancestry:…`) is refused (§3). |

## 2. The read

Fetches the persona from FamilySearch's record API, converts it with
`recordReadDocument` (standard places named in English for each fact's date),
and adds `imageArk`, `viewerUrl`, `imageGroupNumber`, `externalImageUrl` and
`birthRanges` (§4).

`recordReadTool`, the handler, takes `recordId` alone too and stages nothing.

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
  itself is readable, and a film number beside it invites a browse of the whole
  film.
- **`birthRanges`** — persona id → the birth years its stated age implies, from
  `birthRangesFor` (`record-extract.ts`). Absent when no persona has one. Top
  level only.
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

  Every `{ref}` list goes with it: on persons, names, facts, relationships and
  relationship facts.
- **Ids.** Name, fact and relationship ids go. `persons[].id` and
  `persons[].ark` stay: relationships and `birthRanges` name personas by id.
- **`places`** (the top-level place descriptions) goes.
- A relationship `type`'s `http://familysearch.org/types/relationships/` prefix
  goes (`Sibling`, `Grandparent`, `ParentChildInLaw`, `Relative`).
- A name `type` of `BirthName` goes.
- A fact's `place` goes when it equals its `standard_place`.

Kept: `principal`, `gender`, names, facts, relationships, `imageArk`,
`viewerUrl`, `imageGroupNumber`, `externalImageUrl`, `birthRanges`.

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
`compactRecordReadAnswer` and only `server.ts` imports `recordReadMcpTool`. No read returns the full document to the caller.

## 8. The eval harness

`eval/harness/harness/mock_mcp.py` serves `record_read` from fixtures and runs
the compiled `compactRecordReadAnswer` on every served answer, after
`birthRanges` and the `indexFields` strip, with the agent's call
`recordId` (never the fixture's `~`-prefixed predicate). The fixtures stay in
the full shape.
