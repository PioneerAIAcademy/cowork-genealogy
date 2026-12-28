# Collections Search Tool — Implementation Spec

## Overview

An MCP tool that lists FamilySearch record collections for a place.
Requires authentication (OAuth tokens obtained via the `login` tool).

Pass `standardPlace` (preferably the standardized place name from
`place_search`, e.g. `"Schuylkill, Pennsylvania, United States"`; a plain
place name also works). The tool derives the right collection scope (see
[Place → collection scope](#place--collection-scope)) and returns the
matching collections with record, person, and image counts, led by the
place's newspaper and obituary websites (see [Newspaper links](#newspaper-links)).

This tool is list mode only. There is no single-collection detail tool:
`collection_read` was retired 2026-09-27 with no caller; the FamilySearch
Wiki tools cover a collection's research guidance.

### Place ids: where a collection is filed (design note)

The Collections API's `searchMetadata.placeIds` are the Places API's
**primary place ids** — the id `standardPlaceToPlaceId` returns — not its
place-representation ids, which are what a place search mostly hands back.
Measured 2026-10-22 with `dev/probe-census-placeids.ts`: Alabama 33, Ohio 43,
New York 22, England 1986340, United States 1, Ireland 1927084, Denmark
1927025, each with collections filed under it. A representation id (Alabama's
351, say) matches nothing.

The place a collection is filed under is **not** the area it covers: about ten
French département censuses are filed under France's id, and Canada's national
1871, 1881, 1891, 1901 and 1911 censuses are each filed under a single province.
Nothing should read a collection's coverage off its `placeIds`.

The `standardPlace` input does not use place ids at all — Claude passes the place
**name** (the `standardPlace` from `place_search`, e.g. `"Schuylkill,
Pennsylvania, United States"`), and the tool derives a title-match term
and filters by collection title. `place_search` IDs are never passed to
`collections_search`.

### Place → collection scope

FamilySearch organizes record collections at the **state/province level**
for the United States, Canada, and Mexico, at the **constituent-country
level** in the United Kingdom, and at the **country level** everywhere else.
The tool derives the title-match term from the `standardPlace` accordingly
(`standardPlaceToCollectionsQuery`):

| Country (last component) | Term used | Example input → term |
|--------------------------|-----------|----------------------|
| United States | the state (second-to-last component), matched by its leading place and with the nationwide `United States` titles (below) | `"Schuylkill, Pennsylvania, United States"` → `"Pennsylvania"` |
| Canada / Mexico | `"Country, State"` | `"Toronto, Ontario, Canada"` → `"Canada, Ontario"` |
| United Kingdom, with England, Wales, Scotland or Northern Ireland second-to-last | that constituent country | `"Sheffield, Yorkshire, England, United Kingdom"` → `"England"` |
| United Kingdom, otherwise | `"United Kingdom"` | `"United Kingdom"` → `"United Kingdom"` |
| France, with Guadeloupe or Martinique second-to-last | that overseas department | `"Pointe-à-Pitre, Guadeloupe, France"` → `"Guadeloupe"` |
| any other country | the country (last component) | `"Paris, France"` → `"France"` |

**A place whose titles lead with another name is matched by leading terms, not
by a substring.** The catalog leads a UK title with the constituent country or
the whole kingdom (`England and Wales, Census, 1901`, `England Marriages,
1538–1973` with no comma, `Scotland, …`, `United Kingdom, …`), and a few
countries' titles with a name other than the one their standard place ends with
(a Czech place ends `Czechia`, its titles start `Czech Republic`). For these, a
title is in scope when it **starts** with one of the place's terms followed by a
non-letter (`collectionScopeTerms`, `collectionScopeMatcher`, in
`src/utils/collection-scope.ts`). A substring would not do: `England` also
matches `United States, New England Passenger and Crew Lists`, `Wales` every
`Australia, New South Wales, …` title and `Jersey` every `New Jersey, …` one.

| Place ends | Leading terms |
|------------|---------------|
| `England, United Kingdom` | England (which covers `England and Wales`), United Kingdom, Great Britain |
| `Wales, United Kingdom` | Wales, England and Wales, United Kingdom, Great Britain |
| `Scotland, United Kingdom` | Scotland, United Kingdom, Great Britain |
| `Northern Ireland, United Kingdom` | Northern Ireland, Ireland (the pre-1922 all-Ireland collections), United Kingdom, Great Britain |
| any other `United Kingdom` place | United Kingdom, Great Britain |
| `Guadeloupe, France` / `Martinique, France` | the department, France |
| `Czechia` | Czechia, Czech Republic |
| `Federated States of Micronesia` | Federated States of Micronesia, Micronesia |
| `United States Virgin Islands` | United States Virgin Islands, Virgin Islands (U.S.) |
| `Saint Lucia` | Saint Lucia, St. Lucia |
| `Cabo Verde` | Cabo Verde, Cape Verde |
| `Jersey` / `Guernsey` | the island, Channel Islands |

The rows come from the live catalog, not from a list of countries: for each
title's leading part, `dev/probe-collection-scope-nesting.ts` resolves the part
to its standard place and checks that place's scope keeps the titles the part
leads. A part it cannot resolve (an ambiguous bare name such as `Texas`) is
looked up by hand. Rerun it when the catalog gains a country. `scope` stays the
single term from the first table. Every other place that is not in a US state
(below), and free text (`"England"` alone), keeps the substring match.

**A US state is matched by its leading place, and its list carries the
nationwide titles.** A substring on the state's name took `Arkansas, …` for
Kansas and `West Virginia, …` for Virginia, and no state matched `United States,
Census, 1850`, whose title does not name the state. For a place that ends
`<state>, United States` (the 50 states and the District of Columbia;
`collectionScopeMatcher`, in `src/utils/collection-scope.ts`), a title is in
scope when either holds:

1. **The state is the title's leading place.** The leading place is the title's
   first comma part, or its second when the first is exactly `United States`.
   Split it on ` and `; a piece that starts with the state's name followed by a
   non-letter is a match. `Kansas, State Census, 1865`, `Ohio Census, 1920` and
   `United States, Maryland and Delaware, Freedmen's Bureau …` (Maryland and
   Delaware, not Kansas) match; `Arkansas, …`, `West Virginia, …` and the eight
   `<State>, Washington County …` titles (they lead with the other state) do not.
   Anchoring on the title's first word alone would drop `United States, Kentucky,
   Agricultural Schedules`, `United States, Texas and Arizona, Arrivals` and
   `North Dakota and South Dakota Naturalization Records`.
2. **The title is nationwide.** It starts with the words `United States`, and
   its leading place (rule 1) names no state. This is the UK's kingdom-wide
   terms again: `United States, Census, 1790` to `1950`, `United States Census
   (Mortality Schedule), 1850-1880`, `United States City and Business
   Directories, ca. 1749 - ca. 1990` and `United States, Revolutionary War,
   Virginia Pension Application Files` come with every state. `United States
   Virgin Islands, …` does not. Measured 2026-12-14 over 3,645 titles: 171 start
   with `United States`; 11 of them are led by a state (rule 1), one is the
   Virgin Islands title, and the other 159 are nationwide. `United States City
   and Business Directories …` is the only one with neither `,` nor ` Census`
   after those words.

`scope` stays the state. A place with no state below `United States` (the bare
country, a free-text query) keeps the substring match.

*Decided (review-ready, 2026-12-10): the nationwide titles are a static rule over
the catalog's own titles, not a second request.* The same rule as the UK's
kingdom-wide terms, at $0 and checkable against the catalog: on 2026-12-10, 157
of 3,650 titles. Set aside: the search service's
`collectionsWithRecordsFromLocation=true` mode. Nothing in the repo records how
to pass the place; eight guessed location parameters on
`/service/search/hr/v2/collections` each returned all 3,650 collections and
`=33` returned 400; it would add a second request beside a cold catalog fetch
that already takes 33–36 s; and its threshold has never been measured.

A free-text query that isn't a standardPlace (no recognized country tail,
e.g. `"Census"`) passes through unchanged, so an arbitrary place query
still works — but a `standardPlace` is preferred. This conversion is
**internal**: the LLM always passes the full place; it never picks
"country vs state."

The derived scope is surfaced to the caller as the `scope` field in the
output — the "level served" signal (a county input is matched at, and
reported back as, the state level).

---

## Input

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `standardPlace` | string | Yes | The place to list collections for (preferably standardPlace from place_search). |
| `startYear` | integer | No | Earliest year of interest (inclusive). Omit for all periods. |
| `endYear` | integer | No | Latest year of interest (inclusive). Must be ≥ startYear. Omit for all periods. |

There is **no record-type filter**: the tool narrows by place and years only.
`recordType`, `record_type`, `recordTypes`, `recordTypeGroup` and
`recordTypeGroups` — the spellings the sibling tools take — are refused before
any request, with an error that points to `volume_search`'s `recordTypeGroups`
and names its valid groups. The refusal is the server's unknown-argument guard
(`rejectUnknownArgs`, `src/utils/unknown-args.ts`), which refuses every key
that is not a parameter; these five carry this message instead of its generic
one. Without it the field would be dropped and the unfiltered list would come
back looking filtered.

Examples:

```json
{ "standardPlace": "Schuylkill, Pennsylvania, United States" }
{ "standardPlace": "Birmingham, Jefferson, Alabama, United States", "startYear": 1850, "endYear": 1900 }
```

---

## Output

Output is an envelope of the form
`{ newspaperLinks?, newspaperLinksMatched?, collectionUrl, scope, totalForPlace, results }`,
plus `truncated` and `matched` only when the answer was bounded (see **Answer
budget** below). The input is not echoed back.

| Field | Type | Description |
|-------|------|-------------|
| `newspaperLinks` | NewspaperLink[] | First in the answer when present: up to `NEWSPAPER_LINK_CAP` (10) newspaper and obituary websites FamilySearch curates for the place (§"Newspaper links"). Absent when none matched or the links call failed. |
| `newspaperLinksMatched` | number | Present only when the cap cut `newspaperLinks`: how many links matched. |
| `collectionUrl` | string | `"https://www.familysearch.org/search/collection/{id}"`: a collection's FamilySearch page is this with `{id}` replaced by the row's `id`. Given once, not on every row. |
| `scope` | string | The derived FamilySearch collection scope/jurisdiction the titles were matched at (the US/Canada/Mexico state, a United Kingdom country, Guadeloupe or Martinique, or the country elsewhere). This is the "level served" signal — a county input is matched at the state level. A place with leading terms is matched by all of them (§"Place → collection scope"), so `scope` names the first. |
| `totalForPlace` | number | Count of collections matching the scope **before** the optional date filter is applied. Always present. Equals `results.length` when no years are passed and the answer is not truncated. `results: [], totalForPlace: 8` reads as "8 collections cover this place, none in your window." |
| `results` | Collection[] | The matching collection objects (after the optional date filter). |
| `truncated` | `true` | Present only when the answer was over its budget and rows were left out. |
| `matched` | number | Present only with `truncated`: the rows after the year filter and before any were left out. Not `totalForPlace` (before the year filter) and not `results.length`. |

Each `Collection` object is the same for every caller:

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | FamilySearch collection identifier |
| `title` | string | Human-readable collection name |
| `dateRange` | string | Time period the collection covers (e.g., `"1809-1950"`) |
| `personCount` | number | Number of persons indexed in the collection |
| `availability` | `"browse-only"`, optional | Present only on a collection with no indexed person or fewer than one per thousand page images (`collectionAvailability`, `utils/collection-availability.ts`); a row without it is name-searchable. research-plan copies the label rather than reading counts |

**Why `availability`.** About 27 of the catalog's 3,519 collections hold a
handful of indexed persons over millions of page images (Pennsylvania, Probate
Records: 52 persons, 3.2 million images; New York, Probate Records: 59 in 14
million; catalog, 2026-11-20). A `personCount > 0` rule called them
name-searchable, and a name search there finds nothing and reads as a real nil.
The next collection up holds about 1,700 persons per million images (Switzerland, Vaud, Terrier Records). It is written
only on browse-only rows because a label on every row took Italy's answer from
35,692 to 39,934 characters and cut 24 of its 257 rows at the budget; marking the
browse-only ones costs 928.

Rows used to carry `recordCount`, `imageCount` and their own
`url`. Only locality-guide read them, and they took Italy-scoped answers to
56–62k characters, past the budget; they spilled three times on 2026-10-30, in
locality-guide and research-plan. A per-row opt-in for the counts was weighed
and not taken: it leaves locality-guide's Italy answer at about 45.7k. The
`/Record` count is still derived, by the exported `collectionCountsById`, which
`collectionCatalogLoader` wraps; no tool calls that loader today, only
`dev/probe-browse-only-collections.ts`. It was derived for the old research
writer's locality count stamp (at the `old-server` tag).

Example:
```json
{
  "collectionUrl": "https://www.familysearch.org/search/collection/{id}",
  "scope": "Alabama",
  "totalForPlace": 29,
  "results": [
    {
      "id": "1743384",
      "title": "Alabama County Marriages, 1711-1992",
      "dateRange": "1711-1992",
      "personCount": 22361103
    }
  ]
}
```

When `startYear`/`endYear` are supplied, `totalForPlace` still reflects
all collections matching the scope, while `results` contains only those
overlapping the requested year window:

```json
{
  "collectionUrl": "https://www.familysearch.org/search/collection/{id}",
  "scope": "Alabama",
  "totalForPlace": 29,
  "results": [ /* the subset of the 29 that overlap 1850–1900 */ ]
}
```

### Newspaper links

Beside the collections catalog, the tool reads the place's curated links with
`externalLinkRows(standardPlace)` (`src/tools/external-links-search.ts`), the list
`external_links_search` returns, and keeps the newspaper and obituary websites
(`newspaperLinksFrom`):

- **Kept:** a row whose record types or link text match `newspaper` or `obituar`,
  ignoring case. A dated row is kept when its years overlap `startYear`/`endYear`;
  an undated row is always kept, as in `external_links_search`.
- **Order:** a row filed at a more specific place first (more parts in its
  `place`), then `cost` `"free"` before the rest, then dated before undated,
  then rows tagged Newspapers before rows matched only as obituaries or by link
  text; ties keep the rows' order.
- **Cap:** the first `NEWSPAPER_LINK_CAP` (10). `newspaperLinksMatched` gives the
  count when more matched.
- **Each link:** `{ url, linkText, cost?, startYear?, endYear? }`; `cost` is
  FamilySearch's tag (`"free"` or `"paid"`), absent when untagged, and the years
  are absent on an undated link.

The links call runs while the catalog is fetched. When it throws (an
unresolved or ambiguous place, a refused or failed request), when the place has
more links than one request returns, or when no row matches, `newspaperLinks` is
left out and the collections answer is unchanged. It needs no FamilySearch
sign-in of its own.

`locality_survey` reads the place's curated links itself, so it calls
`collectionsWithoutNewspaperLinks`, the same answer without this call.

Measured live on 2026-12-28 with `dev/try-collections-search.ts`:
`"Erie, New York, United States"`, 1897 to 1897, matched 24 newspaper and
obituary links, all filed at New York, and kept 10, all free; the whole answer
was 13,784 characters with 92 collection rows, not truncated.

### Answer budget

The answer, measured as the server sends it (`JSON.stringify(result)`, compact;
`server.ts`), is held to `ANSWER_CHAR_BUDGET`, the shared
`TOOL_RESULT_CHAR_BUDGET` (40,000 characters), as `catalog_search`'s is. There
is no pagination: the bound decides which rows come back in the one response.

- **Under the budget** the answer is unchanged: every matched row, in catalog
  order, with no `truncated` or `matched` key.
- **Over it** (`fitToBudget`), the rows are reordered: first the rows whose
  title names, as a whole word and ignoring case, a part of `standardPlace`
  below the scope (`subPlaceTerms`: Palermo and Sicilia for
  `"Palermo, Sicilia, Italy"`), then the rest in catalog order. Rows are kept in
  that order until the next would not fit, and the answer gains
  `truncated: true` and `matched`. A truncated answer means rows for other
  places in the scope were left out. It is not a coverage gap.
- `newspaperLinks` and `newspaperLinksMatched` come first and are carried
  whole into a truncated answer, so the budget cuts only collection rows.

Measured live on 2026-11-11 with `dev/try-collections-search.ts`, no years:
`Italy` returns all 287 rows in 39,689 characters (the old row shape is about
69.8k for the same rows), and `United States` all 176 rows in 24,156. Neither is
truncated. Italy sits close to the bound, so a growing Italian catalog is the
likeliest first answer to be truncated.

---

## Tool Schema

```typescript
{
  name: "collections_search",
  description:
    "List FamilySearch record collections for a place. Pass `standardPlace` " +
    "— preferably the standardized place name from place_search (e.g. " +
    "\"Schuylkill, Pennsylvania, United States\"); a plain place name also works. " +
    "FamilySearch organizes collections at the state/province level for the " +
    "United States, Canada, and Mexico (a US state's list also carries the " +
    "nationwide `United States` collections, such as the federal censuses), at England, Wales, Scotland or Northern " +
    "Ireland (with the kingdom-wide collections) in the United Kingdom, and at the " +
    "country level everywhere else, " +
    "so results come back at that scope (the tool derives it and returns it as " +
    "`scope`). Optionally filter by startYear/endYear to keep only collections " +
    "whose date range overlaps that window. Each row is {id, title, dateRange, " +
    "personCount, availability?}: availability \"browse-only\" marks a collection with no " +
    "indexed person or under one per thousand page images; a row without it is name-searchable; a collection's page is `collectionUrl` with `{id}` replaced by " +
    "the row's id. There is no pagination: the matched set comes back in one " +
    "response, held to 40,000 characters. When it is over that, `truncated: true` " +
    "is set, `matched` gives how many rows matched, and rows whose title names " +
    "a part of `standardPlace` below the scope are kept first. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      standardPlace: {
        type: "string",
        description: "The place to list collections for — preferably the `standardPlace` from place_search (e.g. \"Schuylkill, Pennsylvania, United States\"). The tool derives the right collection scope (the US state, \"Country, State\" for Canada/Mexico, the constituent country in the United Kingdom, or the country) and matches it against collection titles. A plain place name works too."
      },
      startYear: {
        type: "integer",
        description: "Earliest year of interest (inclusive). Omit for all periods. Filters the returned collections to those overlapping the year window."
      },
      endYear: {
        type: "integer",
        description: "Latest year of interest (inclusive). Must be ≥ startYear. Omit for all periods. Filters the returned collections to those overlapping the year window."
      }
    },
    required: ["standardPlace"]
  }
}
```

---

## Authentication

The tool requires a valid FamilySearch access token. It must call
`getValidToken(principal)` from `src/auth/refresh.ts` — the single entry point
for all authenticated tools. Do not re-implement token plumbing.

If the user is not authenticated, `getValidToken(principal)` throws an
LLM-instruction error directing the user to call the `login` tool. The
tool handler should let this error propagate.

---

## FamilySearch API Reference

### Endpoint

```
GET https://www.familysearch.org/service/search/hr/v2/collections
Authorization: Bearer <access_token>
User-Agent: <browser-like user agent string>
```

**Important:** The `User-Agent` header is required. FamilySearch's WAF
(Imperva/Incapsula) blocks requests without a browser-like user agent,
returning a 403 with `"This request was blocked by our security service"`.

**Query parameters:**

| Parameter | Value | Purpose |
|-----------|-------|---------|
| `count` | `5000` | Return all collections in a single call |
| `offset` | `0` | Pagination offset |
| `facets` | `OFF` | Disable facet aggregation |

**API response shape (GEDCOMX-wrapped):**

The response is NOT a flat array. Each entry is wrapped in GEDCOMX format:

```
response.entries[].content.gedcomx.collections[0]
```

Each collection object contains:
- `id` — collection identifier
- `title` — human-readable name (e.g., `"Alabama County Marriages, 1711-1992"`)
- `content[]` — array of counts by `resourceType` (`/Record`, `/Person`, `/DigitalArtifact`)
- `searchMetadata[0]` — contains `placeIds` (number array), `startYear`, `endYear`, `imageCount`, `recordCount`

**Key API details:**

- The lower-level API (`/service/search/hr/v2/collections`) was chosen
  over the platform API (`/platform/records/collections`) because the
  platform API does not include counts — it would require N+1 calls.
- Place IDs in `searchMetadata.placeIds` are the Places API's primary place
  ids (`standardPlaceToPlaceId`), not its representation ids, and name where
  a collection is filed, not what it covers (see "Place ids: where a collection
  is filed" above).
- Some collections have access restrictions (church membership,
  FamilySearch Center access). The API respects these based on the
  user's session.

---

## Filtering Logic (list mode)

**Scope match:** A place in a US state matches the titles led by the state
(`"Alabama, County Marriages, 1711-1992"`) plus the nationwide `United States`
titles (`"United States, Census, 1900"`); the rule is in §"Place → collection
scope". A place with leading terms (a United Kingdom place, and the others that
section lists) matches the titles that start with one of them. Any other place
(and a free-text query) is a case-insensitive substring match: the derived scope
term (`"France"`) matches any collection whose title contains it. The number of
collections matching the scope is reported as `totalForPlace`.

**Date filter (optional):** When `startYear`/`endYear` are supplied, the
scope-matched collections are further filtered to those whose year span
(from `dateRange`/`searchMetadata` `startYear`/`endYear`) overlaps the
requested window. A collection with no year span is always included.
`totalForPlace` is computed **before** this date filter; `results`
contains only the collections that pass it.

---

## Error Handling

| Condition | Behavior |
|-----------|----------|
| `standardPlace` not provided | Throw error: `"collections_search requires a standardPlace (preferably the standardPlace from place_search)."` |
| `endYear` less than `startYear` (both given) | Throw error: `"endYear must be greater than or equal to startYear."` |
| `recordType`, `record_type`, `recordTypes`, `recordTypeGroup` or `recordTypeGroups` supplied | Throw, before any request: `"collections_search has no record-type filter: it lists the place's collections by place and years only, so {field} cannot narrow it. To filter by record type, use volume_search's recordTypeGroups (an array of group names). Valid groups: {RECORD_TYPE_GROUP_NAMES}."` |
| Not authenticated | Let `getValidToken(principal)` throw its LLM-instruction error ("User is not logged in to FamilySearch. Call the login tool to authenticate.") |
| API returns non-OK status | Throw error: `"FamilySearch collections API error: {status} {statusText}"` |
| API returns empty/malformed response | Return `{ collectionUrl, scope, totalForPlace: 0, results: [] }` |
| The curated-links call fails, or the place has too many links | Leave `newspaperLinks` out; the collections answer is unchanged |

---

## Caching

The full collection list (~3400 entries) changes infrequently. The API
response is cached for 1 hour in one module-level slot, so a call does not
re-fetch it. Only a successful fetch is stored.

- **Setting unset (the default): keyed on the access token.** A call under
  another token re-fetches and replaces the slot. This is the behavior of the
  `.mcpb`, both harnesses, and any server that does not set the variable below.
- **`GENEALOGY_SHARED_COLLECTIONS_CACHE=true` (the hosted tool server,
  self-hosted beta E4): one catalog for the whole process.** `src/http.ts`
  reads it through `readLimitsEnv`, which takes `true` or `false` (unset or
  `false` is per token, anything else is exit 2), and names the mode on
  start-up. Any caller's
  cached success is served to every caller within the hour. Decided by the lead
  on 2026-11-01. The reason this spec used to give for keying on the token, that
  different users may see different collections due to access restrictions, was
  never measured. The catalog is collection titles and counts with no patron
  data, so the worst case under sharing is a listed collection that a patron's
  own search cannot reach. Without sharing, each new patron pays a 33–60 s cold
  fetch per hour.
- **A failure is never shared.** A failed fetch throws and stores nothing, so
  the next call, under any token, fetches for itself. No in-flight fetch is
  shared either: two cold calls each make their own request, so one patron's
  failed fetch never reaches another patron's call.

---

## Timeout

`COLLECTIONS_TIMEOUT_MS` = **60s**, passed as `fetchWithRetry`'s third
argument, rather than the shared 30s default. The call is retried by
`fetchWithRetry` (up to 3 attempts, 10s budget), but a 60s timeout exhausts the
budget on the first attempt, so timeouts are effectively single-attempt. The
cold path is one `count=5000` request whose budget has to cover a large body
streaming in full.
Across the committed e2e run logs, 2 of 51 calls ran past 30s, at 33s and 36s —
slow successes today, hard failures at the default. Re-measure rather than
re-guess if the catalog grows, from the per-call durations in the committed e2e
run logs.

---

## Files

### `packages/engine/mcp-server/src/types/collection.ts`

API response types (`FSCollectionEntry`, `FSCollectionsResponse`, etc.)
and output types (`Collection`, `CollectionsSearchResult`).

### `packages/engine/mcp-server/src/tools/collections-search.ts`

- `collectionsSearchToolSchema` — MCP tool schema
- `collectionsSearchTool(input, principal)` — main function: the collections and the newspaper links
- `collectionsWithoutNewspaperLinks(input, principal)` — the same answer without the links call, for `locality_survey`
- `newspaperLinksFrom(rows, startYear?, endYear?, cap?)` — the filter, order and cap in §"Newspaper links"
- `standardPlaceToCollectionsQuery(value)`: derive the title-match term from a `standardPlace` (US → state, Canada/Mexico → `"Country, State"`, United Kingdom → its constituent country, Guadeloupe/Martinique → the department, else → country; free text passes through). It lives in `src/utils/collection-scope.ts` beside `collectionScopeTerms` and `collectionScopeMatcher`, the title test every caller of the scope uses (`collections_search` and `collectionCoverage`).
- `fetchAllCollections(token)` — cached API call
- `configureCollectionsCache({ shared })` — the cache's mode, set once by the
  hosted entrypoint (`src/http.ts`); per token when never called
- `collectionsCacheMode()` — the mode in force, read back for `src/http.ts`'s
  start-up line
- `filterByQuery(entries, query)` — title matching: a string by case-insensitive substring, a function (a `collectionScopeMatcher`) by its answer
- `fitToBudget(result, standardPlace, budget?)` — the answer budget above
- `subPlaceTerms(standardPlace)` — the parts of `standardPlace` below its scope
- `collectionCountsById(data)` — every collection's `personCount`, `/Record`
  count and image count by id, which `collectionCatalogLoader` wraps (called today
  only by `dev/probe-browse-only-collections.ts`; the old research writer's stamp
  and its `availability` used it, at the `old-server` tag)
- `clearCollectionsCache()` — empties the cache, for testing

### `packages/engine/mcp-server/src/index.ts`

Registered following the existing tool pattern (import, ListTools, CallTool).

### `packages/engine/mcp-server/dev/try-collections-search.ts`

Smoke-test script for list mode.

---

## Testing

### `tests/tools/collections-search.test.ts`

**Integration tests:**

| # | Test case | What it verifies |
|---|-----------|------------------|
| 1 | Returns collections matching a place, reports `scope`, and carries no `query` echo | List happy path |
| 2 | Converts a US standardPlace to its state before matching (reflected in `scope`) | Conversion wired into the tool |
| 3 | Matching is case-insensitive | Case handling |
| 4 | Returns empty `results` with `totalForPlace: 0` when nothing matches | Zero-match |
| 5 | Matches anywhere in the title | Substring matching |
| 6 | Throws auth error when not authenticated | Auth propagation |
| 7 | Throws on non-OK API response | HTTP error handling |
| 8 | Handles malformed API response gracefully (empty envelope) | Empty/null response |
| 9 | Throws when `standardPlace` is not provided | Input validation |
| 10 | Maps API response fields to the four-field Collection row, with one `collectionUrl` | Field mapping |
| 11 | `startYear`/`endYear` filter `results` but not `totalForPlace` | Date filter |
| 12 | Collection with no year span always survives the date filter | Date filter edge case |
| 13 | Throws when `endYear` < `startYear` | Input validation |
| 14 | Each of the five record-type spellings throws, pointing to `volume_search`'s `recordTypeGroups`, with no token read and no request | Record-type refusal |

**Answer budget tests:** a synthetic Italy catalog over the budget answers within
it, the Palermo row first and the rest in catalog order, with `truncated` and
`matched`; `matched` counts rows after the year filter, not `totalForPlace` or
the rows returned; rows are kept up to the edge; an answer under the budget is
byte-for-byte unchanged with neither key; a sub-place matches only as a whole
word. `collectionCountsById` still derives the `/Record` count.

**Cache tests (`fetchAllCollections`):** with the setting unset, the same
token is served from cache and another token re-fetches into the one slot;
shared, a second token is served the first's catalog, a failed fetch is not
handed to the next call, two cold calls each fetch (no in-flight sharing), the
hour still expires, and turning sharing off keys on the token again.

**`standardPlaceToCollectionsQuery` unit tests:** US → state (any nesting
depth); Canada/Mexico → `"Country, State"`; a United Kingdom place → its
constituent country, the bare kingdom → `"United Kingdom"`; other countries →
country; free-text passes through; country-only US/Canada falls back to the
country.

**United Kingdom tests:** on a hand-built catalog, an English place's 1901
search holds `England and Wales, Census, 1901` at `scope` `"England"`; an
English place takes the titles led by England, the United Kingdom or Great
Britain (`England Marriages`, with no comma, among them) and neither `United
States, New England …` nor `Jamaica, Church of England …`; a Welsh place takes
`England and Wales` and no `Australia, New South Wales, …` title; Northern
Ireland takes the all-Ireland titles and Scotland none of them; the bare kingdom
takes only the kingdom-wide ones; free-text `England` still matches by
substring; `collectionCoverage` counts the English census year; `subPlaceTerms`
drops both the constituent country and the kingdom.

**United States tests:** on a hand-built catalog of real titles, Kansas keeps
`Kansas, State Census, 1865` and gains the nationwide titles but not `Arkansas, …`
or `United States, Kentucky, …`; Virginia loses `West Virginia, …` and gains
`United States, Revolutionary War, Virginia Pension Application Files`; Kentucky
keeps its `United States, Kentucky, …` title; Delaware and Maryland keep
`United States, Maryland and Delaware, …`, Texas and Arizona keep `United
States, Texas and Arizona, Arrivals` and no other state does; no state gains
`United States Virgin Islands, …`; Wisconsin does not take `Minnesota, Duluth and
Wisconsin, …`; Washington does not take `Georgia, Washington County, …`; the
District of Columbia is a state; a county or town is matched at its state; the
date filter applies to the nationwide titles; `collectionCoverage` counts the
federal census years for a Kansas place. In `tests/tools/tree-gaps.test.ts`, an
Ohio hole's `censusYears` holds the `United States, Census, 1910` year.

**Other leading-term places:** Guadeloupe and Martinique are their own scope and
keep France's titles while metropolitan France keeps its substring match; each
renamed country gets the titles the catalog names it by; Jersey and Guernsey get
the Channel Islands title and Jersey no `New Jersey, …` one.

### Smoke

```bash
cd packages/engine/mcp-server
npx tsx dev/try-collections-search.ts Alabama
npx tsx dev/try-collections-search.ts England
npx tsx dev/try-collections-search.ts "Sheffield, Yorkshire, England, United Kingdom" 1901 1901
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

- `collections_search({ standardPlace: "Birmingham, Jefferson, Alabama, United States" })` — `scope` is `"Alabama"`, `totalForPlace` is 29, `results` has the 29 Alabama collections
- `collections_search({ standardPlace: "Birmingham, Jefferson, Alabama, United States", startYear: 1850, endYear: 1900 })` — `totalForPlace` still 29, `results` only those overlapping 1850–1900
- `collections_search({ standardPlace: "London, England, United Kingdom" })` — `scope` is `"England"`, returns the England, England and Wales, United Kingdom and Great Britain collections
- `collections_search({ standardPlace: "Nowhere" })` — `totalForPlace: 0`, empty `results`
- `collections_search` without logging in — returns auth error message

### Manual Layer 2 (Claude Code / Claude Desktop)

- "What FamilySearch collections cover Alabama?" — Claude should call `collections_search` with the `standardPlace` for Alabama (e.g. from `place_search`) and present the `results`, noting the `scope` and `totalForPlace`.
- "What collections cover Alabama for the 1800s?" — Claude should call `collections_search` with `standardPlace` plus `startYear`/`endYear` and present the filtered `results`.

Layer 2 testing inside this dev repo is unreliable — Claude may find and
run a `dev/try-*.ts` script via Bash. Run Layer 2 in Claude Desktop with the branch's `.mcpb`.

---

## Out of Scope

- Single-collection detail (the retired `collection_read` tool).
- Curating the collection shape beyond the documented `Collection`
  fields.
