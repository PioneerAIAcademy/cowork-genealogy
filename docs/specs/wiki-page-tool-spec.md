# Wiki Page Tools — Implementation Spec

Covers the migration of `wiki_read` and `wiki_place_page` off direct
local-disk reads onto the hosted `wiki-query-api` server, and the new
`GET /page/{title}` endpoint that backs them. The retrieval pipeline
for `wiki_search` (POST `/search`) is unchanged — these two tools now
just call a sibling endpoint on the same server.

For the broader split between server (`wiki-query-api`, a sibling repo)
and MCP server (this repo), see `docs/specs/wiki-search-tool-spec.md`.

---

## Motivation

`wiki_read` and `wiki_place_page` used to read pre-crawled markdown
files off the developer's local filesystem via `getWikiMarkdownDir()` +
`readFile()`. That made every developer carry a multi-gigabyte
markdown corpus, kept them in sync by hand, and ruled out running the
tools anywhere without that disk. The fix is
to ask the same `wiki-query-api` server that already powers
`wiki_search` for the page content. One server, one canonical corpus.

---

## New wiki-query-api endpoint

**`GET {WIKI_API_URL}/page/{title}`**

- `title` is the wiki page slug — the part of a FamilySearch wiki URL
  after `/wiki/`, e.g. `Portugal_Genealogy`,
  `Manitoba,_Canada_Genealogy`, `Minnesota,_United_States_Genealogy`.
- Commas are valid in URL path segments (RFC 3986 sub-delims); no
  encoding is required. Spaces don't appear in real slugs (they're
  rendered as underscores in FamilySearch wiki URLs).
- The server reads from the same pre-crawled corpus the `/search`
  index is built from; no live fetch of familysearch.org.
- No auth, no pagination, no batching — one page per call. (The tools below page
  what they return; see **Pagination**.)

### Responses

| Status | Body | When |
|---|---|---|
| `200 OK` | `{ "title": "<slug>", "content": "<markdown>", "source_url": "https://www.familysearch.org/en/wiki/<title>" }` | Page exists in the corpus |
| `404 Not Found` | `{ "detail": "No wiki page found for title '<slug>'" }` | Slug not in the corpus |
| `5xx` | server-defined | Upstream error |

### Example

```
GET /wiki/page/Portugal_Genealogy
```

```json
{
  "title": "Portugal_Genealogy",
  "content": "# Portugal Genealogy\n\nPortugal records research...",
  "source_url": "https://www.familysearch.org/en/wiki/Portugal_Genealogy"
}
```

---

## MCP-side tools

Two TypeScript tools call the new endpoint. Both follow the same call
pattern as `wiki-search.ts`: read the base URL via `getWikiApiUrl(principal)`,
`fetch(`{base}/page/{title}`)`, handle 200/404/5xx/network. No
`fs/promises`, no `getWikiMarkdownDir`.

### `wiki_read` (`src/tools/wiki-read.ts`)

Input: `{ url: string, offset?: number }` (the full FamilySearch wiki URL; `offset` is
described under **Pagination**).

Behavior:
1. Parse the slug out of the URL (`urlToSlug`, unchanged).
2. `GET {WIKI_API_URL}/page/{slug}`.
3. On 200 → return the existing `WikiPageResult` shape `{ url, content }`: the
   server's `{ title, content, source_url }` remapped, with the sidebar removed
   (see **The sidebar**) and `content` cut to one part when the page is longer
   than the cap (see **Pagination**). The first part also carries `collectionNotices`
   when the page links a collection page that carries a Legacy notice (see **Collection
   notices**).
4. On 404 → throw `No wiki page found for "<slug>". The page may not
   exist in the corpus.` (matches today's wording), followed by up to two hints. Their
   lookups run together and share `WIKI_EXTRAS_DEADLINE_MS` (see **Collection
   notices**): a lookup that fails, or is still running at the deadline, adds nothing.
   - When the slug is a regional record-type page, `{Region},_{Country}_{Suffix}` with a
     suffix from `WIKI_TOPIC_SUFFIXES` (see **Topic pages**), one more `GET` checks the
     country's `{Country}_{Suffix}`; when it exists the message adds ` The country's
     page exists: <url>`.
   - For any slug, `POST /search` with the slug's words (underscores read as spaces), and
     the message adds ` Pages the corpus search finds for this title, best match first:
     <url>; <url>; <url>`: the first `NOT_FOUND_SEARCH_TITLES` (3) titles in the
     search's rank order, each decoded (`decodeWikiTitle`) and named once, leaving out
     the missing title and a country's page the message already names. A wiki link can
     name a page by a title the corpus does not hold, such as a redirect, and a caller
     can guess a title, while the corpus holds each page under one title only.
     `Hordaland_Genealogy`, a title a committed run guessed, 404s, and the search ranks
     `Hordaland County, Norway Genealogy` first (measured 2026-12-16). The search helper,
     `searchTitles`, is the one `wiki_place_page` uses (`src/utils/wiki-page-fetch.ts`).
5. On 5xx → `wiki-query-api error: {status}`.
6. On network failure → `Could not reach wiki-query-api at {base}
   ({cause}).`

#### Collection notices (`collectionNotices`, first part only)

FamilySearch's wiki has one page per historical-record collection, titled
`<Collection> - FamilySearch Historical Records`, and a record-type page links them ("How
to Use this Collection"). When a collection is a partial index that is no longer added to
or corrected, its page opens with the wiki's standard notice, which begins
`**This is a Legacy Collection**`. A record-type page (`England_Church_Records`) can link
that page while saying nothing of the notice, so a caller reading the record-type page
never sees it.

The first part of a `wiki_read` answer (no `offset`, or `0`) carries
`collectionNotices: [{ title, url, notice }]` for the collection pages that part links
whose own text carries the notice:

- a link counts when its target is `https://www.familysearch.org/en/wiki/<slug>` with
  `<slug>` ending `_-_FamilySearch_Historical_Records`; an anchor is ignored and each
  page is checked once, in the order first linked;
- at most `COLLECTION_NOTICE_MAX_PAGES` (10) pages are checked, all at once;
- `notice` is the notice's line as plain text: link targets, emphasis marks and the
  table's closing `|` removed, whitespace collapsed, and cut at the last sentence end within
  `COLLECTION_NOTICE_MAX_CHARS` (450), so a full part with ten notices stays under the CLI
  spill line (the real notice's first four sentences, through "Legacy" collection, fit in 344);
- a page that is missing, fails or carries no notice adds nothing, and the read still
  returns; with none found the key is absent;
- the lookups share `WIKI_EXTRAS_DEADLINE_MS` (50 s from the start of the call, under the
  60 s abort Cowork's bridge imposed, kept as the budget; `settleByDeadline` in `src/utils/wiki-page-fetch.ts`): at the
  deadline the notices found so far are returned and a lookup still running adds nothing.

Nothing in the code names a country or a collection: the link pattern and the notice
marker are the wiki's own conventions.

### `wiki_place_page` (`src/tools/wiki-place-page.ts`)

Input: `standardPlace`, `section` and an optional `offset` (see **Pagination**). A
missing or out-of-set `section`, or a bad `offset`, is rejected before any
network call (error table below).

Resolution depends on the place's level. A `standardPlace` with one or two
comma-separated parts is a country or a state/province; three or more is
anything below that.

1. **Country or state/province — the leaf-name grammar** (`candidateSlugsFor`).
   For each candidate slug, `GET /page/{slug}`; a 404 is "try the next
   candidate", the first 200 wins. `home` tries `{leaf}_Genealogy`,
   `{leaf},_Canada_Genealogy` and `{leaf},_United_States_Genealogy`; the other
   three sections try `{leaf}_Getting_Started`, `{leaf}_Online_Genealogy_Records`
   and `{leaf}_Research_Tips_and_Strategies`. When every leaf slug misses, the
   places-API alternate names (`getPlaceCandidateNames`) are tried through the
   same grammar — for `home`, only after step 2 misses.
2. **`home` for anything but a bare country, once the leaf grammar misses — the
   page's real title.** A two-part place outside the US and Canada (`Malmöhus,
   Sweden`, `Jalisco, Mexico`) reaches its page only this way. The wiki names a
   sub-state page with its parent and usually a type word
   (`Schuylkill_County,_Pennsylvania_Genealogy`), which no grammar built from the
   leaf can produce, so the title comes from the wiki's own ranking:
   `POST /search` with `"{leaf} {parent} genealogy"`, then the first ranked
   `page_title` that `homeTitleShape` (`src/utils/wiki-home-title.ts`) accepts is
   fetched by `GET /page/{title}`. A title is accepted only when it is a home
   page (`... Genealogy`), starts with the leaf at a word boundary, and names the
   place's direct parent as its first container (a type word may follow it, as
   in `Ulster County`), so `Los Angeles, Los Angeles County, California
   Genealogy`, the city's page, is not taken for Los Angeles County, and
   `Washington, United States Genealogy`, the state's page, is not taken for a
   Washington County. A type word after the leaf
   must fit the Places API `type` (`typeWordFits`): `St. Louis City` and
   `St. Louis County` rank together for "St. Louis, Missouri", and only the type
   (`Independent City`) separates them. `County` also admits the wiki's `Parish`
   (Louisiana) and `Borough`. `Municipality` admits `Parish` only in Norway,
   where FamilySearch keeps no parish place apart from the municipality, and only
   when nothing but a bracketed name comes between the leaf and the word (`Voss
   Parish, Hordaland, Norway Genealogy`, `Sigdal (Holem) Parish, Buskerud, Norway
   Genealogy`). Denmark's 1970–2006 municipalities are typed `Municipality` too,
   but each holds its namesake parish as a separate place (`Give, Give, Vejle,
   Denmark` inside `Give, Vejle, Denmark`), so `Give Parish, Vejle, Denmark
   Genealogy` is not Give's page (measured 2026-12-17). An unresolved or failed type lookup rejects every
   typed title, so it can cost a page but never return the wrong jurisdiction's.
   A failed lookup is held, and raised if no page is found (step 4).
   When no ranked title matches the leaf, the same titles are matched against
   the place's names in **every** language (`getPlaceCandidateNames(…, {
   anyLanguage: true })`): the wiki titles some provinces by their local name
   (`South Holland, Netherlands` → `Zuid-Holland, Netherlands Genealogy`; the
   sibling `Noord-Holland` never matches). A parenthetical that is one of those
   names is a name, not a type word (`Bavaria (Bayern), Germany Genealogy`);
   one that is not must still fit the type (`Baltimore (Independent City)`).
   The parent check admits one alias: a place under Northern Ireland matches a
   title under `Ireland`, because the wiki titles all six counties under
   pre-1922 Ireland (`County Antrim, Ireland Genealogy`; every
   `County X, Northern Ireland Genealogy` 404s, measured 2026-10-19).
3. **Below state level, the other three sections return no page at once.** They
   exist only for a country or a state/province (measured 2026-10-01: every
   county-level section page 404s while the state's 200s), and the leaf grammar
   applied to a county can only 404 or hit a same-named larger place with a 200.
   The caller broadens one jurisdiction level and calls again.
4. If nothing resolves, throw the existing `No wiki page found for
   "<standardPlace>".` error (a `RoutineAnswer`). When `standardPlace` has more than one
   comma part, the message goes on to name the places that contain it, narrowest first
   (`broaderPlaces`: `Call again with a broader place: "Essex, England", then "England".
   A broader place's 'home' page lists its record-type pages in topicPages.`), because
   an agent given the bare message for a town stopped surveying instead of broadening
   (measured 2026-12-14 in a skill case). When FamilySearch Places has a later name for
   the place (`latestStandardPlace`: the place's representation valid today, or else the
   one that ended last), the message then names it and its broader places, leaving out
   any it already named: `FamilySearch's latest name for this place is "Makhanda, Sarah
   Baartman, Eastern Cape, South Africa": call again with "Makhanda, …", then "Sarah
   Baartman, Eastern Cape, South Africa", then "Eastern Cape, South Africa", then "South
   Africa".` A historical place's own broader places end at a historical country with no
   page ("Cape Colony", whose latest name is "Cape Province, South Africa"), and an agent
   given only those never reached South Africa's `topicPages` (measured 2026-12-18 in a
   comparison run). That lookup asks Places only when no page resolved, and only a name
   that is one of the place's own representations has a later name: a name the Places
   search matches only loosely gets none, so another place is never called its new name.
   Any failure of that lookup, a spent FamilySearch budget included, leaves the sentence
   out: it adds to an answer the tool can give without it, so it never turns "no page"
   into an error. If a Places lookup failed on
   the way, throw the Places error instead (a plain `Error`), so an outage is
   never reported as "no page".
5. A network failure or 5xx from either `/page` or `/search` bubbles up
   immediately (same as `wiki-search`); a transient server error must not be
   treated as "page not found."

**Diacritics are preserved, never folded.** `Västra_Karaby_Parish,_Malmöhus,_Sweden_Genealogy`
returns 200 and the ASCII-folded spelling returns 404, so folding is a measured
failure, not a fallback. Ranked titles arrive percent-encoded for non-ASCII names
and are decoded before the slug is built.

The `WikiPlacePageResult` members are unchanged; `placeName` is the name that
resolved — the leaf or alternate name for a country or state, the title's
jurisdiction (`Schuylkill County, Pennsylvania`) for a page resolved by title.
The place is resolved first, then the page loses its sidebar (see **The sidebar**) and
is cut, so every way of resolving one is served the same way; a truncated answer, or a
call that passes `offset`, adds the paging members described under **Pagination**.

#### Topic pages (`topicPages`, `home` only)

The first part of a `home` answer (no `offset`, or `offset: 0`) carries `topicPages`, a
list of `{ topic, url }` for the record-type pages of the most specific place that has
them, the country's for a type no narrower part has.
The suffixes are `WIKI_TOPIC_SUFFIXES` (`src/types/wikiPage.ts`): Church_Records,
Naming_Customs, Vital_Records, Civil_Registration, Census, Probate_Records,
Land_and_Property, Military_Records, Newspapers, Cemeteries, Emigration_and_Immigration.
For each, the place's comma parts are tried
narrowest first (`topicCandidates`), and the first `{Part}_{Suffix}` page the server
returns that is a narrower part's own is listed, so a state's, province's or county's
own page wins over its country's and a part the wiki does not title topic pages by falls
through to the next (`Holmes, Ohio, United States` lists `Ohio_Probate_Records`;
`Chelmsford, Essex, England` lists `Essex_Probate_Records`). A narrower part's page is its
own (`topicPageFitsAt`) when one of the first three `{Place}_Genealogy` links in its first
2,000 characters (the breadcrumb) names that part and the parts after it, in order; a
breadcrumb that links the country first and then `Ohio,_United_States` fits under Ohio. So
`Victoria_Church_Records` (breadcrumb `Victoria,_Australia_Genealogy`) is not listed for
`Victoria, British Columbia, Canada`; `Delaware_Probate_Records` (breadcrumb
`Delaware,_United_States`, the state) is not listed for the county in `Delaware, Ohio,
United States`, which gets `Ohio_Probate_Records`; and a page with no such link is not
listed. A link that names the part alone fits when the part is directly under the country
(`British_Columbia_Census`, breadcrumb `British_Columbia`; `England_Church_Records` for
`England, United Kingdom`) or another breadcrumb link names a part after it; below that it
does not, so a bare `Lebanon` (the country) is not listed for the town in `Lebanon,
Pennsylvania, United States`, which gets Pennsylvania's pages. A part directly under the
country that shares a sovereign country's name and whose pages name it alone gets that
country's pages: the breadcrumb cannot tell them apart. A page two or more parts below the
country with under 2,000 characters of text, sidebar removed (`THIN_TOPIC_PAGE_CHARS`),
counts as no page, so the next part's is tried. When the last part is England, Scotland or
Wales, the part directly under it is measured too, as if `United Kingdom` followed, so
`Chelmsford, Essex, England` and `Chelmsford, Essex, England, United Kingdom` get the same
pages (`UK_NATIONS`). For Chelmsford, Essex's Cemeteries, Land and
Property, Military and Emigration pages (283 to 1,984 characters, measured 2026-12-15) give
way to England's (8,000 to 44,000), and Essex's Probate, Newspapers and Civil Registration
pages (4,800 or more) stay. A state's or province's page is never measured:
`British_Columbia_Probate_Records` has 1,715 characters and two FamilySearch collections. The
country's page is tried last and listed unless its breadcrumb names a place elsewhere
(`topicPageNamesOtherPlace`: `Georgia_Vital_Records`, breadcrumb `Georgia,_United_States`,
is not listed for `Tbilisi, Georgia`). A slug is fetched once per topic, so `New York, New
York, United States` asks for `New_York_Census` once. A lookup that fails moves on to the
next part, and the list is then not memoised (below). The list is in suffix order and may be
empty. A lookup that fails never fails the place page. The lookups
share a deadline, `WIKI_EXTRAS_DEADLINE_MS` (50 s from the start of the call, under the
60 s abort Cowork's bridge imposed, kept as the budget; `settleByDeadline` in `src/utils/wiki-page-fetch.ts`): at the
deadline the topics found so far are returned, a topic still being looked up is omitted,
and no lookup for a later candidate starts. A list built with no failure and before the
deadline is memoised per wiki URL and place; one cut short by a failure or the deadline is
not. Why: the corpus copy of a country's home page links
none of these pages (measured 2026-11-15 for Norway, Germany, Mexico and England), and an
agent asked about church books did not construct `{Country}_Church_Records` on its own.
Newspapers, Cemeteries and Emigration_and_Immigration were added when an agent asked where
a man born in a South African town died never reached the country's Newspapers page,
which names the newspaper-extract site holding his death notice; measured 2026-12-14 over
12 countries, the Newspapers and Cemeteries pages exist for 11 (not Italy) and
Emigration_and_Immigration for all 12. The order became narrowest first when an agent
asked about a death in an Ohio county was handed the United States pages: Ohio's own pages
carry outside links the United States pages lack (Vital Records 50, Online Records 106,
Newspapers 20, Probate 9, counted 2026-12-15), and skill prose asking the agent to search
for a state's pages was not followed in 4 runs of 4; measured 2026-12-15, `Holmes, Ohio,
United States` gets Ohio pages for 9 of the 11 suffixes and a South African town gets its
country's, there being no province pages. Cost: up to eleven `GET`s per part, in parallel, on
the first `home` call for a place.

#### Search help (`searchHelp`, `research_tips` only)

The first part of a `research_tips` answer carries `searchHelp` when the page (sidebar
removed) links a wiki page whose link title matches `SEARCH_HELP_TITLE`,
`/\b(search results|search tips|searching)\b/i`. The first such link is read and cut to
8,000 escaped characters: `{ title, url, content, truncated }`. A missing or unreadable
linked page adds nothing. The lookup shares the call's `WIKI_EXTRAS_DEADLINE_MS` (see
**Topic pages**): it is skipped when the deadline has already passed, and bounded by
the time remaining otherwise, adding nothing if the deadline comes first. The pattern is narrow on purpose: a bare "search" also matches
the research-strategy pages many countries link (`England Search Strategies for Births,
Marriages and Deaths`, the Norway record-search strategy series), which are not about
searching the index. Measured 2026-11-15 across 14 research-tips pages, it matches only
`Improve your Search Results for Hispanic Ancestors in FamilySearch.org` (Mexico, Spain,
Peru, Chile). The 8,000 cap keeps a full-size part plus the help under the CLI spill line.

---

## The sidebar

Most wiki pages carry a navigation box: a table under an empty header, one column on a
country's or a US state's pages (`|  |`, `| --- |`) and two on many provinces' and counties'
(`|  |  |`, `| --- | --- |`), whose row naming `<place> Wiki Topics` heads rows of links to the
place's topic pages. The same box repeats on every page of a country or state, so both tools
remove it before the page is cut into parts (`stripWikiSidebar`, `src/utils/wiki-sidebar.ts`).
`content` is cut from the text without it, and `totalChars`, `offset` and `nextOffset` count that
text.

1. **The row is found by its words.** A sidebar row is a line that starts with `|` and
   contains `Wiki Topics`. The wiki spells the row at least four ways, shown here for England:
   `[England Wiki Topics](https://www.familysearch.org/en/wiki/England_Genealogy)`,
   `**England Wiki Topics**`,
   `[**England Wiki Topics**](https://www.familysearch.org/en/wiki/England_Genealogy)` and
   `**[England Wiki Topics](https://www.familysearch.org/en/wiki/England_Genealogy "England Genealogy")**`.
   A pattern per spelling would miss the next one.
2. **The whole table goes.** The table is the run of consecutive lines that start with `|`
   around the row, from the empty header down to its last row. That run and the blank line
   after it are removed, so the text on either side joins as it did around the table. Removing
   only the rows from `Wiki Topics` down would leave `|  |` and `| --- |` behind.
3. **Only when the run is one table.** The run must hold a single separator row. A run holding
   two, a content table touching the box with no blank line between them, is left whole:
   keeping a box costs characters, while cutting a table would lose content. No page checked
   on 2026-11-09, among the recorded e2e answers and live pages, has a table touching the box.
4. **Every such table, wherever it sits.** Most pages open with it; some carry it lower down
   (`Argentina_Online_Genealogy_Records`, under a table of collections).
5. **Nothing else is touched.** Other tables stay, including ones with the same empty header:
   `England_Census`'s population table sits under the sidebar and above the first `##`
   heading, so cutting everything above that heading would take it too. A page with no
   sidebar comes back unchanged.

Callers lose the topic links with the box. That is accepted, and no link list is put back.

**Only the live check sees a renamed box.** If the wiki renamed the box, or changed its
template, so that its row no longer says `Wiki Topics`, the rule would match nothing and both
tools would serve the sidebar again, with every test still passing. `dev/check-wiki-paging.ts`
fails in that case for its sample pages, one per shape (see **Live check**).

---

## Pagination

A few pages are longer than one tool answer can be. Claude Code saves any tool result over
50,000 characters to a file and hands the model a preview. `Read` refuses a file over 25,000
tokens, so without a shell what lies past the preview is lost to the research. Measured 2026-10-22, straight from `GET /page/<title>`, so before the sidebar is
removed (see **The sidebar**; lengths in UTF-16 code units, the unit `content.length` and
`offset` use; `#` lines are lines that start with `#`):

| page | characters | JSON-escaped body | `#` lines | longest line |
|---|--:|--:|--:|--:|
| `Schuylkill_County,_Pennsylvania_Genealogy` | 66,317 | 67,042 | 51 | 3,439 |
| `Pennsylvania_Church_Records` | 64,649 | 65,685 | 43 | 7,052 |
| `Ireland_Online_Genealogy_Records` | 53,075 | 53,255 | 1 | 46,407 |
| `Norway_Church_Records` | 93,724 | 94,631 | 32 | 2,142 |
| `Cook_County,_Illinois_Genealogy` | 117,339 | 118,762 | 55 | 10,436 |
| `San_José,_Costa_Rica,_Catholic_Church_Parish_Finding_Aid` | 421,410 | 423,914 | 181 | 398 |

A page edited on the wiki moves these. Re-fetch a page rather than trusting a figure that
looks stale.

**The input is `offset`**, optional on both tools: a whole number ≥ 0, a UTF-16 code-unit
offset. A string, a negative number, a fraction, `NaN` or `null` is refused by `requireWholeNumber`
before any request. It is not called `section`: `wiki_place_page` already takes a required
`section`, which says which page, not which part of it. Both tools take it, so a caller reads
a long place page to its end with the tool that returned it, not by switching to `wiki_read`.
The tool does
not adjust the start of a part: an `offset` a caller invents that lands on the low half of a
surrogate pair returns that stray unit as the first character, and a caller that only passes back
`nextOffset` never does.

**The cap.** One part holds at most 40,000 characters (`WIKI_PAGE_MAX_CHARS`), measured on the JSON-escaped body of `content`,
`JSON.stringify(content).length - 2`, because the server serializes a result and escapes every
quote, backslash and line break. `fitPage` (`src/utils/text-page.ts`, which `wiki_read` and `wiki_place_page` reach through `pageText`) takes the first characters that fit, shrinks them until the escaped body is
within the cap, and never splits a surrogate pair. The URL, the place and the paging
members add a few hundred characters around `content`, so a whole result stays near 41,000, under
the 50,000 line. A page whose escaped body lies between the cap and that line comes back in two
parts though it would fit under the line whole, such as `Ireland_Online_Genealogy_Records` without
its sidebar (47,502 characters escaped, measured 2026-11-09). The cap stays at 40,000 anyway: it leaves the margin under the line that the members around `content` need.

**Where the cut falls.** `fitPage`'s cut is then moved back to a boundary a reader can use
(`cutAtBoundary`):

1. to the start of the last line that starts with `#`, if that line starts past the part's
   midpoint. A part that already ends where a heading line starts is left as it is: moving
   it back to an earlier heading would shorten the part for nothing;
2. otherwise to just after the last `\n` past the midpoint;
3. otherwise it stays where `fitPage` cut it.

The last part of a page is never cut back. Neither rule alone is enough: `Ireland_Online_Genealogy_Records`
has one heading and one 46,407-character line (a table row), so for it there is no heading and no line
break past the midpoint, and the part ends in the middle of the row. A cut only ever moves toward the
start of the part, so a part never grows past the cap, is never empty (the cut is past the midpoint), and
never ends inside a surrogate pair (it falls beside a `\n` or a `#`).

**A page that fits returns the shape it always did.** `wiki_read` returns `{ url, content }` and
`wiki_place_page` `{ url, content, standardPlace, placeName }`: no `truncated: false`, no `totalChars`.
`content` is the whole page less its sidebar (**The sidebar**). Only a truncated answer, or any call
that passes `offset`, adds `totalChars` (the length of the whole page less its sidebar), `offset`
(where this part starts) and `truncated`, and, when `truncated`, `nextOffset` (`offset`
plus `content.length`). They are optional members of `WikiPageResult`. An `offset` at or past the end returns an empty part with
`truncated: false`.

**How a caller continues.** It passes `nextOffset` back as `offset` until `truncated` is false. That
instruction is in both tool descriptions (`WIKI_PAGING_NOTE`). Each
call fetches the page from the wiki server again. A `wiki_place_page` call from the start resolves the place
again too; a continuation does not (next paragraph).

**A continuation reuses the page the first call resolved.** Resolving a sub-state place costs a search
(`POST /search`), Places API lookups and then the page `GET`. A Places lookup of the place's type that fails
reads as an unknown type, which rejects every typed title, and a failed lookup of its names reads as no
names; either failure is held and thrown if no page is found. Repeated
on every part, a Places failure on part 2 would fail a read that part 1 began, as `No wiki page found` or as
the Places error. So `wiki_place_page` remembers what each resolution found, the slug and the `placeName`,
in a map shared by the process and keyed by the wiki server URL, the section and the `standardPlace`. A call
with `offset` above 0 that finds its entry fetches that slug directly: one `GET`, no search, no Places call.
A call from the start (no `offset`, or 0) always resolves in full, as before paging, and replaces the entry.
If the remembered page now answers 404, the entry is dropped and the call resolves in full; a network
failure or a 5xx on that `GET` is thrown as it always is, and the entry stays. A continuation with no entry
resolves in full. Wiki pages are public and the key carries the per-user server URL, so the map holds
nothing user-scoped; it has no TTL, like the caches in `place-resolver.ts`.

**What nothing checks.** Whether a model follows `nextOffset` to the end. That depends on the model
reading the tool description. The tests prove the parts join back to the page and that each stays under
the line; they cannot prove a model reads them all.

---

## Error handling — match `wiki_search`

| Condition | Behavior |
|---|---|
| Missing `wikiApiUrl` | Bubble up the LLM-instruction error from `getWikiApiUrl(principal)` |
| 5xx from API | Throw: `wiki-query-api error: {status}` |
| Network failure | Throw: `Could not reach wiki-query-api at {url} ({cause}).` — `{cause}` is `describeFetchError`'s walk of the error's `.cause` chain (`src/utils/http.ts`), so the socket code (ETIMEDOUT, ENOTFOUND, …) is named rather than a bare "fetch failed" |
| 404 (`wiki_read`) | Throw: `No wiki page found for "<slug>". The page may not exist in the corpus.`, followed by the country's page and the corpus search's first titles when those lookups find them (see step 4 of `wiki_read`) |
| 404 on every candidate (`wiki_place_page`) | Throw: `No wiki page found for "<standardPlace>".`, followed, for a place with more than one comma part, by the broader places to call with, and for a place Places has since named otherwise, by that name and its broader places (see step 4 above) |
| A Places lookup failed and no candidate was found (`wiki_place_page`) | Throw: `The FamilySearch place lookup for "<standardPlace>" failed (<cause>), so its wiki page could not be resolved.` |
| `offset` not a whole number ≥ 0 (either tool) | Throw, before any network call: `offset must be a whole number ≥ 0 (got <value>). Send it as a number, not a string.`; `requireWholeNumber` |
| Missing or out-of-set `section` (`wiki_place_page`) | Throw, before any network call: `section is required and must be one of 'home', 'getting_started', 'online_records', 'research_tips'.`; the same set the input schema advertises |

---

## Config + cleanup

- `wikiApiUrl` (per-user) — already used by `wiki_search`; reused
  unchanged.
- `wikiMarkdownDir` (per-user) — **removed**. No tool reads disk after
  this migration. Drop `getWikiMarkdownDir`,
  `WIKI_MARKDOWN_DIR_MISSING_MESSAGE`, and the `wikiMarkdownDir` field
  on `AppConfig` (`src/types/auth.ts`). Update the per-user config
  table in `CLAUDE.md` to drop the row.

---

## Tests

### Vitest (`packages/engine/mcp-server/tests/tools/`)

- `wiki-read.test.ts` — replace the existing `fs/promises` mocks with
  `fetch` mocks. Mirror the structure of `wiki-search.test.ts`: happy
  path, missing config, 404, 5xx, network failure.
- `wiki-place-page.test.ts` — same swap. Add a multi-candidate
  scenario that 404s the first slug and 200s the second (proves the
  "try next candidate on 404" branch).
- Paging, in both files, over three generated pages (about 50 headings over 66,000
  characters; one heading and one 46,000-character row; 66,000 double quotes): every
  part serializes under 50,000 characters; the parts joined across the `nextOffset` chain
  equal the page exactly; the chain ends with `truncated: false` and no `nextOffset`; a
  9,000-character page returns exactly today's object with no extra key (for a `home` page, plus `topicPages`); `offset` of
  `"5"`, `-1` and `1.5` is refused before any request. For `wiki_place_page` the same over
  a title-resolved page and an alternate-name page, and over the continuation: a title-resolved
  page read in parts makes no search and no Places call after the first part and still joins;
  the next part comes back when the Places lookup fails by then; a continuation with no entry,
  after a 404 on the remembered page, or from the start resolves in full; another section, place
  or wiki server URL does not take an entry.
- Topic pages and search help (`wiki-place-page.test.ts`): only existing topic pages are listed, in suffix order; the narrowest part with its page wins and the lookup stops there (`England, United Kingdom`); a state's page wins over its country's, and the country's is the fallback, tried last (`Polk, Iowa, United States`); a same-named place elsewhere is skipped for the next part (`Victoria, British Columbia, Canada`); a county is not taken for the state of its name (`Delaware, Ohio, United States`); a state page whose breadcrumb links the country before the state is listed; only the first three breadcrumb links count; a one-word breadcrumb fits directly under the country (`England, United Kingdom`, `Victoria, British Columbia, Canada`) and not below it (`Lebanon, Pennsylvania, United States`); a narrower lookup that fails moves on to the next part and the list is not cached; a repeated part is fetched once; a country page whose breadcrumb names a place elsewhere is not listed (`Tbilisi, Georgia`); a slow narrower chain that passes the deadline omits that topic and is not cached; an empty list; a failed lookup omits that topic and the page still returns; no `topicPages` on a continuation part or another section; `searchHelp` carries a search-results page, ignores a research-strategy page, cuts a long help page and says so, and adds nothing when the linked page is missing; `SEARCH_HELP_TITLE` matches search-results, search-tips and searching titles, not strategies. Calls that count requests count only the place's own resolution, not the topic lookups. In `wiki-read.test.ts`: `countryTopicSlug` on regional, country-level and non-topic slugs; the not-found message names the country's page when it exists, stays plain when it does not or the lookup fails, and makes no country lookup for a non-topic slug, whose one other request is the search; it names the search's first three titles as wiki URLs, best first, from a search for the missing title's words, decodes a percent-encoded title, names a page once however its title is written, and leaves out the missing title and the country's page it already named; it stays plain when the search finds nothing or fails, and when the search is still running at the extras deadline, by which the call returns. Collection notices (`wiki-read.test.ts`): a linked page with the notice comes back as plain text with its title and URL; a page with no notice, a missing page and a failed lookup add nothing and the read still returns; a page linked twice (one with an anchor) is checked once; of 12 linked pages only the first 10 are checked, all in flight together; a later part makes no lookup; a long notice is cut at a sentence end within the cap; a full part with ten long notices serializes under the CLI spill line; the description names the field.
- `tests/utils/text-page.test.ts` — the cut rules and their edges (a heading exactly at
  the midpoint is not past it; a part that already ends at a heading is kept), the cap
  taken from `maxChars` and not a constant, progress for a `maxChars` under 6, the cut checked
  against the rule written as two backward scans over every short text of `#`, line breaks, `a`
  and a surrogate pair, and a seeded property test: any text, offset and cap walks to the end
  and joins back.
- `tests/utils/wiki-sidebar.test.ts` — the sidebar rule on three real pages copied into
  `tests/fixtures/wiki/`: `England_Census` lines 0–46 (the sidebar, then the population table
  with the same empty header, above the first `##`), `Argentina_Online_Genealogy_Records` (its
  sidebar under a table of collections) and `Saskatchewan,_Canada_Genealogy` lines 0–25 (a
  two-column box). Checked: the exact text left, the two header lines gone, each of the four row
  spellings, the two-column box, every sidebar on a page, one that opens or ends the text, a box
  left whole when a table touches it above or below, and a page with no sidebar returned
  unchanged. Both tool suites serve the England page and check that the answer carries no
  sidebar, that a long page's parts join to the page without it, and that `totalChars` and a
  continuation's `offset` count that page.

---

## Live check

```
cd packages/engine/mcp-server
npx tsx dev/check-wiki-paging.ts          # six long pages through wiki_read, three of them through wiki_place_page
npx tsx dev/check-wiki-paging.ts --wire   # the same through the built server over stdio (npm run build first)
npx tsx dev/check-wiki-paging.ts <wiki URL> ...   # your own pages, through wiki_read
```

Each case fetches the page whole from the wiki server and removes its sidebar with the function
the tools call (see **The sidebar**), follows `nextOffset`, joins the parts and compares. It exits
non-zero on a mismatch, on a part at or over the CLI line, on a part whose
`nextOffset` does not move past where it was asked to start, and on a chain that does not end. The
walk is bounded by the page and not by a fixed count: every part is non-empty (`fitPage`), so a page
of N characters cannot need more than N parts, and a walk that reaches that bound reports its last
part as truncated. A default page that now comes back in one part fails too, since it would pass
every other check with nothing walked; pages passed on the command line are not held to that. A
default run also fetches its sidebar samples (`SIDEBAR_SAMPLES`, one page per shape of the box: each
spelling of its row, one lower on the page, a two-column one) and fails any that loses nothing to the
strip: the rule no longer matches the wiki's box. Under `--wire`, parts that join to the page with its
sidebar still in are reported as a `build/` older than `src/`.

The default pages run from two parts to twelve. Measured 2026-11-09, each joining back to the page
without its sidebar exactly, through both tools where a section reaches the page and over stdio:
`Schuylkill_County,_Pennsylvania_Genealogy` in 2 parts (37,690 and 28,627 characters, cut at a
heading), `Pennsylvania_Church_Records` in 2 (32,552 and 26,261, at a heading),
`Ireland_Online_Genealogy_Records` in 2 (39,957 and 7,480, mid-row), `Norway_Church_Records` in 3,
`Cook_County,_Illinois_Genealogy` in 4 (through `wiki_place_page` its last three parts are
continuations that make no search) and `San_José,_Costa_Rica,_Catholic_Church_Parish_Finding_Aid`
in 12, the longest chain, cut at a heading or a line break.

---

## Operational notes

- The wiki-query-api server's Swagger docs page (`/wiki/docs`)
  currently 404s on `/openapi.json` because the FastAPI app isn't
  configured with `root_path="/wiki"` to match its reverse-proxy
  mount. Fix in the same wiki-query-api PR that adds `/page` —
  set `app = FastAPI(root_path="/wiki", ...)`.
- The endpoint contract is intentionally minimal (no auth, no
  versioning header). When the server gains auth, it lands the same
  way `wiki_search`'s auth lands — by passing a header via the same
  `getWikiApiUrl`-driven config; no schema change here.
