# Full-Text Search Tool — Implementation Spec

## Overview

An MCP tool that searches FamilySearch's full-text search API — a
separate system from the indexed Records search (`search` tool). FTS
searches AI-transcribed text from ~1.95 billion historical document
images. It surfaces mentions of people anywhere in a document
(witnesses, neighbors, heirs, appraisers), not just indexed principals.

Wraps the endpoint:
`GET https://www.familysearch.org/service/search/fulltext/search`

Requires authentication (OAuth tokens via the `login` tool). Uses the
same auth flow as the existing `search` tool (`getValidToken(principal)` from
`src/auth/refresh.ts`).

### Why a separate tool

The existing `search` tool wraps the indexed persona search API
(`/service/search/hr/v2/personas`), which searches structured fields
(name, date, place) with fuzzy matching. FTS searches raw transcript
text with Lucene-style operators. They are completely different systems
with different query syntax, different result shapes, and different
use cases. A separate tool keeps the interface clean and the
descriptions distinct so Claude picks the right one.

## Coverage

The shipped `fulltext_search` description states coverage as **behaviour** and
carries no figures: it is a model-read surface, and a total there goes stale on
every upstream re-run. The precise values live here, which is the evidence trail.

| claim | value | as of |
|---|---|---|
| searchable auto-collections | ~6,665 | mid-2026 |
| result-records | ~1.95 billion | mid-2026 |
| growth rate | ~4-6 collections per week | mid-2026 |
| FamilySearch's internal auto-collection definitions | "8,000+" | mid-2026 |

The last two rows are the coverage mismatch: the internal definition count
exceeds the user-searchable surface, so a collection existing upstream does not
mean `fulltext_search` can reach it.

**No probe measures any of these.** There is no full-text section in
`dev/measured-figures.json` and `dev/try-fulltext-search.ts` is a smoke script,
not a probe, so every figure above is asserted from upstream documentation rather
than derived in this repo. The two comma-grouped values carry scoped `EXEMPT`
entries in `tests/packaging/measured-figures.test.ts` saying exactly that; the
exemptions are the durable record that no probe exists, and they red if anyone
deletes them without landing one.

Coverage is strongest on US deeds and wills 1750-1900, US Legal/Vitals/
Migrations/Land/Probate/Military, UK Military and Legal, Latin American notarial
protocols of the 17th to 19th centuries, Revolutionary War pension files,
Australian and New Zealand probate, and Italian civil records. It is weak or
absent on non-Latin scripts (German Kurrent, Cyrillic, Greek), East Asian,
Arabic and Hebrew, and Eastern European records.

## Tool name

`fulltext_search`

## Input schema

```json
{
  "type": "object",
  "properties": {
    "keywords": {
      "type": "string",
      "description": "Full-text search query using Lucene-style operators. Use + to require a term, - to exclude, \"...\" for phrase search, * for wildcard (min 3 chars). Default is OR across terms — always use + for required terms. A + word matches anywhere on the page, even in another person's name, so quote a full name. A quoted name misses a page that writes it surname first or with a middle name. For any one of several spellings, send them with no + at all: \"John Smith\" \"Jno Smith\". Beside a + term an unprefixed term filters nothing, so pair a required word with one spelling per search. Examples: +\"Patrick Flynn\" +Boston, +\"Last Will and Testament\" +Flynn. A hyphenated word such as Wilkes-Barre is quoted for you, so its hyphen is not read as an exclude."
    },
    "name": {
      "type": "string",
      "description": "Search within name fields only. Every name term is required: the tool adds + to each term (a bare initial such as A. stays optional). Put a name variant in its own call, not in the same name. Use get_name_variants to get explicit variant forms before querying."
    },
    "place": {
      "type": "string",
      "description": "Search within place fields. Same operator syntax. Note: place matches against collection metadata, which can cause false positives. Prefer using place as a post-filter rather than in the query."
    },
    "nlQuery": {
      "type": "string",
      "description": "Natural language search query or a FamilySearch tree person ID (e.g. \"Search for John Doe born in Austria\" or \"KD96-TV2\"). Sends the X-FS-Feature-Tag: search_naturalLanguageSupport header — see Auth."
    },
    "collectionId": {
      "type": "string",
      "description": "Filter to a specific FamilySearch collection by ID. A page is filed in several collections, and a result's own collectionId names only one of them: a result naming another collection is still in the one filtered for. includeFacets: true lists the collections the results are in (up to 20), with counts."
    },
    "imageGroupNumber": {
      "type": "string",
      "description": "Filter to a specific digitized volume by Image Group Number."
    },
    "yearFrom": {
      "type": "number",
      "description": "Start of a year range on the record's own date (recordDate). A record whose date span overlaps the range matches; a year that only appears in the transcript text does not count. Must be provided together with yearTo, and must be <= yearTo."
    },
    "yearTo": {
      "type": "number",
      "description": "End of the year range on the record's own date (recordDate). Must be provided together with yearFrom, and must be >= yearFrom."
    },
    "recordType": {
      "type": "string",
      "description": "Filter by record type."
    },
    "recordPlace0": {
      "type": "string",
      "description": "Filter by region. Must be the numeric filterParam from a Place facet (e.g. \"10\" for United States). Call with includeFacets: true first."
    },
    "recordPlace1": {
      "type": "string",
      "description": "Filter by country/state. Must be the filterParam from a Place facet (e.g. \"10,Alabama\"). Drill down: send recordPlace0 with includeFacets: true."
    },
    "recordPlace2": {
      "type": "string",
      "description": "Filter by county. Must be the filterParam from a Place facet (e.g. \"10,Alabama,Autauga\"). Drill down from recordPlace1."
    },
    "recordPlace3": {
      "type": "string",
      "description": "Filter by city. Must be the filterParam from a Place facet (e.g. \"10,Alabama,Autauga,Booth\"). Drill down from recordPlace2."
    },
    "count": {
      "type": "number",
      "description": "Number of results to return. Default 5, max 50."
    },
    "offset": {
      "type": "number",
      "description": "Pagination offset. Default 0."
    },
    "includeFacets": {
      "type": "boolean",
      "description": "When true, include facet counts for collection, place, year, and record type. Default false."
    }
  },
  "required": []
}
```

At least one of `keywords`, `name`, `place`, `nlQuery`, or `imageGroupNumber` must be provided (`validateInput`).

`count` must be a whole number from 1 to 50. Anything else is refused with
"count must be between 1 and 50. For more results, page with offset." It is
never clamped. At 100, fitting a page of short deed rows to the answer budget
left about half its rows with no names (see Answer compaction).

Each `recordPlaceN` must match `^\d+(,[^,]+){N}$` — a leading numeric segment
followed by exactly N non-empty comma-separated segments. Plain text is refused
with an actionable error directing the caller to use `includeFacets: true` and
pass the `filterParam` value from the facet response.

`keywords` and `place` are refused when an `OR` or `||` outside parentheses has a
`+`-prefixed term beside it (`requiredTermJoinedByOr`). The service ignores
such an `OR`: two spellings of one surname, `+A OR +B`, returned exactly the
pages `+A +B` did (4, measured 2026-12-16), and four spellings of one name,
each under `+`, returned none. The error says to
send the spellings with no `+`, and to run one search per spelling when they
must go with a required word. Measured the same day, 1834–1850: two name
phrases with no `+` returned 117 pages, about the sum of each alone (102 and
18), so under `m.queryRequireDefault` a page needs one of them; beside a `+`
term, unprefixed terms filter nothing (`+A B C` returned exactly the pages `+A`
did); and a `+(...)` group is no substitute: two phrases in one returned
over four million pages, their words matched loose, and two surnames in one returned
the pages of the first alone. An `OR` inside a group or a phrase, or with no
`+` beside it, is sent as typed. `place` follows the same operators: two
places each under `+` returned none, and the same two with no `+` returned the
sum of each alone. `name` is not checked: a given name and its abbreviation
joined by `OR`, with a surname, returns pages there.

## Query parameter mapping

The tool maps its input to the upstream API query parameters:

| Tool input | API parameter |
|-----------|--------------|
| `keywords` | `q.text` |
| `name` | `q.fullName` |
| `place` | `q.recordPlace` |
| `nlQuery` | `nlQuery` |
| `collectionId` | `f.collectionId` |
| `imageGroupNumber` | `q.groupName` |
| `yearFrom` | `q.recordYear.from` |
| `yearTo` | `q.recordYear.to` |
| `recordType` | `f.recordType0` |
| `recordPlace0` | `f.recordPlace0` |
| `recordPlace1` | `f.recordPlace1` |
| `recordPlace2` | `f.recordPlace2` |
| `recordPlace3` | `f.recordPlace3` |
| `count` | `count` |
| `offset` | `offset` |
| `includeFacets` | `m.defaultFacets` (set to `on` when true) |

Additionally, `m.queryRequireDefault=on` is always sent.

`yearFrom`/`yearTo` filter on the record's own date. A record whose date span
overlaps the range matches (an 1859–1866 record matches 1850–1860); a year that
appears only in the transcript text does not. On this service `f.recordYear0`
and `f.recordYear1` are the century and decade levels of the year facet, not a
range, so sent as a range they match nothing. The pair stays required together:
`q.recordYear.from` sent alone behaves as that single year, not as an
open-ended range.

### Query rewriting

`keywords`, `name` and `place` are rewritten before they are sent, by
`rewriteQueryTerms` in `fulltext-search.ts`. The service reads a `-` or `+`
inside a word as an operator, so `Wilkes-Barre` sent as typed is searched as
`Wilkes -Barre` and excludes the page being sought. `nlQuery`, which accepts a
tree person ID such as `KD96-TV2`, is never rewritten, and neither are
`imageGroupNumber`, `collectionId` or any `recordPlaceN`.

- The query is split on whitespace, with a `"…"` phrase kept as one unit and
  left as it is. A stray unbalanced `"` leaves the rest of the string as it is.
- A leading `+` or `-` on a token is an operator: it is set aside, the rest is
  rewritten, and it is put back: `+Wilkes-Barre` → `+"Wilkes-Barre"`,
  `-Wilkes-Barre` → `-"Wilkes-Barre"`.
- What remains is quoted if it has a `-` or `+` with a character on both sides:
  `Mary-Ann` → `"Mary-Ann"`. A token containing `*` or `?` is not quoted,
  because a wildcard inside a phrase is not a wildcard, and neither is a token
  whose only `-`/`+` is at an edge.
- `name` only: every token or phrase with no leading operator then gets a `+`,
  except a bare initial (one letter, with or without a `.`) or a token with no
  letter or digit (such as `&`), which stays optional. Under `m.queryRequireDefault` an unprefixed name is an OR search, so
  `Patrick Flynn` would match pages with either word. `Mary-Ann Flynn` →
  `+"Mary-Ann" +Flynn`; `Virginia A. Blackman` → `+Virginia A. +Blackman`.
  `place` gets the quoting rule only, with no added `+`.

When — and only when — `nlQuery` is supplied, the request also carries the
header `X-FS-Feature-Tag: search_naturalLanguageSupport`. Every other search
omits it.

## Output schema

The output types are the source in `src/types/fulltext-search.ts`; this
mirrors them. The upstream API sends **no relevance score** (confirmed live
2026-08-27 — the raw entry carries only `content`, `id`, `sourceUrl`,
`collectionId`, `collectionTitle`), so results preserve upstream order and no
`score` field exists. Re-measured 2026-12-17: entries also carry `groupName`
(a string, the film's image group number) and `creators` (an array of
strings), on a county-history film and on court-record films alike, and the
court-record entries `custodians` and `volumes` too (arrays of strings).
Measured 2026-12-22 (`+"Simón Carvajal" +testamento`, 29 hits): `volumes`
held the volume or archive reference a citation needs (`ES.4013.AHPAL-P-5914`,
`Vol. 138, 38-39`, `5009`) and `custodians` the archive holding the originals,
on two hits the only archive named, since they had no `creators`. Some values
were placeholders (`-`, `---`). The one hit of `+"Evaline Anthony" +Chaney`, a
NARA pension file, had neither field. Both are mapped. A free-text note in
`volumes`, such as `(Las imágenes están fuera de orden)` on a Bogotá notarial
film, is kept as sent: no rule tells a note from a reference. Two hits on one
Costa Rica film carried the same values; that they belong to the film, like
`creators`, is otherwise unmeasured.

An entry names **one** collection, but a page is filed in several, so a
`collectionId` filter returns rows naming other collections. Measured 2026-12-21:
`+"James Dixon" +Nancy`, 1755–1795, returned 120 results unfiltered and 4 with
`collectionId: M9J1-7D7`. The 4 rows named `M9K5-LM9` and `M9J1-7SR`, and that
search's collection facet counted all 4 in `M9J1-7D7` and in `M9K5-LM9`. The
filter works; reading the rows alone, an agent took it to be ignored. The
`collectionId` input's description says so.

A result's `content`, names, places and `collectionTitle` are the triage stub,
not the page. Measured: a search for an Irish emigrant family (`+Conroy
+Turloughbeg`) returned a hit (`collectionTitle` "United States, Military
Service", places "Havana, Cuba") that was the right man's US military pension
file, but an agent judged it a different man from the stub alone and never
opened it with `image_read`. The hit carried the question's actual answer
(the family's true marriage and death dates, both wrong on the tree).
Re-measured after the tool description was extended to say so: the same
search surfaced the hit again, and the record was opened. The top-level
description now says a hit is judged by opening it, not by its stub.

```typescript
interface FulltextResult {
  /** The record's ARK in canonical form (a 3:1: or 3:2: entry, e.g.
   *  "ark:/61903/3:1:3Q9M-CSNL-S98H-M"). Feed to source_attachments' uris. */
  id: string;
  /** URL to the record on familysearch.org (upstream `sourceUrl`). Left out of
   *  the answer when it is exactly "https://www.familysearch.org/" + `id`. */
  sourceUrl?: string;
  collectionId?: string;
  collectionTitle?: string;
  /** The film the page is on (upstream `groupName`, e.g. "004884748"): the
   *  same value the `imageGroupNumber` input takes, and catalog_search's
   *  `filmNumber`. */
  imageGroupNumber?: string;
  /** The authors, or record-creating offices, of the volume(s) on that film
   *  (upstream `creators`), trimmed, with repeats and any value with no letter
   *  or digit (blank, `-`, `---`) dropped. They are the film's, not the
   *  page's: a film of four books names all four authors on every page. Never
   *  cut by compaction. */
  creators?: string[];
  /** The archives holding the originals of the volume(s) on that film
   *  (upstream `custodians`), e.g. "Archivo Nacional (Costa Rica)". Cleaned
   *  as `creators`; never cut. */
  custodians?: string[];
  /** The volume or archive reference numbers of the volume(s) on that film
   *  (upstream `volumes`), e.g. "ES.4013.AHPAL-P-5914"; a free-text note is
   *  kept as sent. Cleaned as `creators`; never cut. */
  volumes?: string[];
  /** Record title (upstream `content.title`). */
  title?: string;
  recordDate?: string;
  recordType?: string;
  recordPlace?: string;
  /** The full AI-transcribed page. Upstream only: it never reaches the
   *  answer (see Answer compaction). */
  textDocument?: string;
  /** Names / places / dates extracted from the transcript (upstream
   *  `content.entities`, bucketed by type), in reading order. The answer
   *  normalizes and caps them (see Answer compaction). */
  names?: string[];
  places?: string[];
  dates?: string[];
  /** The full distinct count, present only when the list above was
   *  shortened. */
  namesCount?: number;
  placesCount?: number;
  datesCount?: number;
  /** The upstream `content.highlightTexts`: the matched terms and phrases,
   *  as BARE strings (e.g. ["Patrick", "Flynn", "Flynn Patrick"] — confirmed
   *  live 2026-08-27), NOT marked-up snippets. They confirm which query terms
   *  hit; they do not carry surrounding context. */
  highlightTerms?: string[];
}

interface FulltextFacet {
  name: string;
  count: number;
  /** Each item's filterParam is the bare f.* value extracted from the compound
   *  c.…&f.… upstream `params` (e.g. upstream "c.recordPlace1=on&f.recordPlace0=10"
   *  yields filterParam "10"). */
  items: { name: string; count: number; filterParam: string }[];
}

interface FulltextSearchResponse {
  query: Record<string, string | number | boolean>;
  totalResults: number;
  returned: number;
  offset: number;
  hasMore: boolean;
  /** Present only when the call named an `imageGroupNumber`, the search
   *  returned nothing, AND the groupNumber endpoint reports that group as not
   *  full-text searchable. The nil was then guaranteed before the query ran, so
   *  it is a fact about the volume and not about the person. The misreading it
   *  exists to stop was observed in a live session: `volume_search` returned a
   *  1830 census volume carrying `fulltextSearchable: false`, the caller ran
   *  `fulltext_search` against that same image group, and recorded the
   *  guaranteed zero as evidence the person was absent.
   *
   *  Three-state on purpose. The lookup answers `null` for UNKNOWN (non-OK or
   *  throw), and unknown emits NOTHING: labelling a good nil as a volume
   *  problem is as wrong as missing a real one. A hard refusal was considered
   *  and rejected for the same reason — the endpoint can answer unknown, and a
   *  refusal would then block a legitimate search.
   *
   *  The lookup is bounded to nil + `imageGroupNumber`, because it is an extra
   *  upstream leg and buys nothing on a search that returned rows. Shared with
   *  `volume_search` via `src/utils/fulltext-searchable.ts`, not re-fetched and
   *  not imported tool-to-tool. */
  notFulltextSearchable?: string;

  // Search advice (see "Search advice" below). Each is serialized before
  // `results`.
  nameFieldRetry?: string;
  tooManyResults?: string;
  wordListRead?: string;
  results: FulltextResult[];
  facets?: FulltextFacet[];
}
```

## Search advice

Three notes state a fact about the search; none says what to do next. All are computed by one pure function,
`fulltextAdvice(input, totalResults)` in `src/utils/fulltext-advice.ts`, from the
call's own arguments and the upstream total.

| Field | Fires when | Says |
|---|---|---|
| `nameFieldRetry` | `keywords` sent, total is 0, and none of `name`, `nlQuery`, `place`, `collectionId`, `imageGroupNumber`, `yearFrom`, `yearTo`, `recordType`, `recordPlace0`-`recordPlace3` sent | This keywords search found nothing. The Name field searches a different index. |
| `tooManyResults` | `keywords` sent, no `nlQuery`, total above 500, and `offset` absent or 0 | More than 500 results. |
| `wordListRead` | no `nlQuery`, `offset` absent or 0, and `keywords` or `name` carries a letter outside ASCII (an accented vowel, ñ, ß, a non-Latin script); any total | This query has a letter English does not use, so the records are probably not in English. |

"Sent" means a non-blank string or a finite number, as `buildUrl` reads its
arguments. `includeFacets` and `count` gate no note. A nil held
by a filter carries no `nameFieldRetry`: that search is repeated without the filter
first.

The function is stateless, so `nameFieldRetry` also fires on a variant spelling
that found nothing after another spelling found the person.

`wordListRead` is keyed on the spelling the caller chose, because the upstream
answer carries no language. A query for a non-English record spelled in plain
ASCII gets no note.

All are advisory and refuse nothing.

## Given-name variant queries

The `name` field does not auto-expand variants. Call `get_name_variants`
before querying to build an explicit set of variant forms, then run each
as its own `keywords` query (or the most likely variants as separate
`name` calls). Within one `name` call every term is required (see Query
rewriting), so variants never go in the same `name`.

## No project state

The tool reads and writes no project state: it stages nothing and adds no note
asking for a log entry. Transcripts are therefore returned nowhere: every answer is
compacted (below) and `textDocument` is dropped from every row.

## Answer compaction

Every answer goes through `compactStagedFulltextSearch`
(`src/utils/staged-compaction.ts`). It is idempotent: a second pass changes nothing.

1. **`textDocument` is dropped from every result.** One deed transcript alone
   ran to 36.7k characters, and a count-2 page came to 51k.
2. **`names`, `places` and `dates` are normalized**: trimmed, inner whitespace
   collapsed, and case-insensitive repeats dropped, keeping the first spelling.
3. **Each list is capped**: 60 names, 15 places, 10 dates. A shortened list
   keeps the entries sharing the most distinct words with the row's
   `highlightTerms`, then those nearest such an entry in the list (entities
   come in reading order, so this keeps the deed or article around the hit),
   then the rest in page order. The kept entries stay in page order.
   `namesCount`, `placesCount` and `datesCount` give the full distinct count,
   written only when absent: a count already present is the true one.
4. **The page is shrunk toward `TOOL_RESULT_CHAR_BUDGET` (40k characters).**
   While the answer is over it, rows are shortened longest first through caps
   of 20/10/5, then 10/5/3, then 5/3/0, then 0/0/0. A row is never dropped; a
   list cut to 0 is removed and keeps its count. Only `names`, `places` and
   `dates` are cut. `title`, `recordPlace` and the other row fields never are,
   so a page of long titles and places can still be over the budget after the
   last step. A 50-row page with four `creators`, a `custodians`, a `volumes`
   and an `imageGroupNumber` on every row still fits
   (`staged-compaction.test.ts`).
5. **`sourceUrl` is dropped where it is exactly
   `"https://www.familysearch.org/" + id`**, and kept otherwise.
6. **`collectionTitle` stays on each row.** A response-level map of collection
   ids was tried and dropped: it saved under 2.5% of an answer, and with it the
   agent scoped a repeat search to a collection id the rules forbid it to borrow
   (`ut_search_full_text_009`, 2 of 2 runs).

Measured 2026-11-09 on seven hosted answers, all staged: the largest, 20 rows
at 47.8k characters, comes to 21.5k; three count-5 newspaper and directory
pages of 37.7k–46.9k come to 8.3k–8.7k; a typical 5-row deed page goes from
5.6k to 5.0k. A synthetic 50-row page built from the sampled newspaper rows goes
from 344k to 39.8k, keeping at least 10 names a row; 50 sampled deed rows go
from 51.8k to 40.0k. On the 32 sampled rows over the names cap, every name
sharing the most highlight words was kept.

## Error handling

| Status | Behavior |
|--------|----------|
| 401 | Throw: "FamilySearch session expired; call the login tool to re-authenticate." |
| 403 with the firewall's body (JSON `errorCode: "15"`, `readForbidden`) | Throw: `"FamilySearch's firewall blocked the request (403). This is NOT an empty result — coverage is unknown. (status 403; body: ${snippet})"`. No User-Agent or build wording. |
| Any other 403 | Throw: "FamilySearch refused this full-text search (403). This is NOT an empty result — coverage is unknown. The same search may be answered if tried again later. (status 403; body: ${snippet})" — the body's first 120 characters. No WAF or build wording; the tail is how refusals are diagnosed. |
| 400 | Parse error body if available, throw with detail. Likely caused by invalid query syntax. |
| 429 after the retries | Throw: "FamilySearch rate limit reached and did not clear within the retry budget. This is NOT an empty result — coverage is unknown. Wait a minute and try again." Two 429s end earlier with the shared code's own error, rethrown unchanged: one whose `Retry-After` is longer than the retry budget left (`fetchWithRetry`), and a connector user's, when the pause it sets is too long to wait out in that budget (`awaitFsPause`). |
| Other | Throw with status code and text. |

A nil result is **not** an error, and one case of it is answered rather than
thrown: see `notFulltextSearchable` in the output schema. The searchability
lookup has no failure path of its own — it returns `null` for unknown, and
unknown emits no note, so a broken lookup degrades to today's behaviour instead
of to a wrong claim.

## Auth

Uses `getValidToken(principal)` from `src/auth/refresh.ts` — same as the
existing `search` tool. Requires the `BROWSER_USER_AGENT` from
`src/constants.ts` (Imperva WAF requirement). When `nlQuery` is set, an
additional `X-FS-Feature-Tag: search_naturalLanguageSupport` header is sent
(the `nlQuery` branch in `fulltextSearchTool`) — omitted for every other
query shape.

## Implementation notes

1. **Response mapping**: the upstream response is mapped to the output
   schema above by `mapEntry` (`fulltext-search.ts`). Confirmed against a
   live upstream response: the upstream entry carries no relevance `score`,
   and its `content.highlightTexts` are bare matched terms, not marked-up
   snippets — both are reflected in the output schema above, not left as an
   open question.

2. **Matched terms, not snippets**: the upstream `content.highlightTexts`
   are bare matched terms/phrases (`highlightTerms`), not marked-up snippets
   with surrounding context. The full transcript is `textDocument`, which
   never reaches the answer. There is no context-bearing snippet field; do not
   document one.

3. **Facets**: When `includeFacets` is true, send `m.defaultFacets=on`
   and extract facet data from the response. Facets help users narrow
   broad searches.

4. **No fuzzy matching**: Unlike indexed search, FTS does exact text
   matching only. The tool description must make this clear so Claude
   constructs appropriate queries.

5. **Place parameter behaviour** (measured 2026-09-10,
   `dev/probe-search-qualifiers.ts` section J, artifact
   `dev/measured-figures.json`): both `q.recordPlace` and
   `f.recordPlace*` search **collection metadata only**, not
   transcript content. Confirmed by a discriminating-document test:
   a Bullock County, Alabama probate record whose transcript mentions
   Virginia but whose metadata says Alabama was found by
   `q.recordPlace=Alabama` and `f.recordPlace1=10,Alabama`, and NOT
   found by `q.recordPlace=Virginia` or `f.recordPlace1=10,Virginia`.
   `q.text` does search transcript content (confirmed in the same
   section). The `f.recordPlace*` filters accept only the numeric
   hierarchical IDs returned by the facets API (e.g.
   `f.recordPlace1=10,Alabama`), not plain text values — plain text
   silently returns zero results. The tool now validates each
   `recordPlaceN` against `^\d+(,[^,]+){N}$` and refuses plain text
   with an actionable error rather than passing it through silently.
   Guarded by
   `tests/packaging/measured-figures.test.ts` (`FORBIDDEN_WHEN` rules
   for `J.verdict:q.recordPlace searches` and
   `J.verdict:f.recordPlace searches`; the tool description is also
   guarded via `AGENT_SURFACES`).

6. **Name parameter behaviour** (measured 2026-09-14,
   `dev/probe-search-qualifiers.ts` section J, artifact
   `dev/measured-figures.json`): `q.fullName` searches **name fields
   only**, not the full transcript. Confirmed by the same
   discriminating-document anchor (Bullock County, Alabama probate):
   `q.fullName=Virginia A. Blackman` (an NLP-recognized NAME entity
   from the anchor's transcript) found the anchor;
   `q.fullName=executor` (a non-name word known to be in the
   transcript) did not — T7 paginated the full result set (229
   entries, all examined) so the negative is airtight, not a paging
   artifact. Note: the verdict cannot distinguish "name
   fields only" from "applies NLP name recognition to the query
   input, rejecting non-name terms" — the simpler interpretation is
   assumed. Guarded by `tests/packaging/measured-figures.test.ts`
   (`FORBIDDEN_WHEN` rule for `J.verdict:q.fullName searches`).

## Files to create/modify

| File | Action |
|------|--------|
| `src/types/fulltext-search.ts` | Create — input/output types |
| `src/tools/fulltext-search.ts` | Create — tool implementation |
| `src/tool-schemas.ts`, `src/server.ts` | Modify: advertise and dispatch the tool |
| `dev/try-fulltext-search.ts` | Create — smoke test |
| `tests/tools/fulltext-search.test.ts` | Create — unit tests |
| `src/utils/fulltext-searchable.ts` | Create — the group searchability lookup, shared with `volume_search` |
| `src/utils/fulltext-searchable.ts` | Modify — `NOT_FULLTEXT_SEARCHABLE_NOTE`, beside the searchability lookup that sets it |
| `src/utils/staged-compaction.ts` | Modify — `compactStagedFulltextSearch`, the Answer compaction steps |
| `src/utils/fulltext-advice.ts` | Create: `fulltextAdvice`, the three search-advice notes |

## Testing

1. **Smoke test**: `npx tsx dev/try-fulltext-search.ts "+Patrick +Flynn"`
2. **MCP Inspector**: Verify tool registers, test with sample queries
3. **Claude Desktop**: Install the branch's `.mcpb` and ask a full-text question
