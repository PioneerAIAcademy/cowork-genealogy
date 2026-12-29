# Place Search Tool — Implementation Spec

## Overview

Two MCP tools, `place_search` and `place_search_all`, return FamilySearch
place data for a named place, enriched with a Wikipedia link. No
authentication required — both use the public FamilySearch places endpoints.

Both tools are thin wrappers over a single **internal** function,
`placeSearch(placeName, contextName?)`, and both return arrays of
`SimplifiedPlaceResult` — a deliberately ID-free shape. **FamilySearch place
IDs and place representation (rep) IDs are never exposed to the LLM.** They are
an internal API detail; the model works with place names and the returned
human-readable fields only. (A later phase will route every tool that needs a
place ID through `placeSearch` so IDs stay inside the server.)

`place_search_all` is documented in
[`place-search-all-tool-spec.md`](./place-search-all-tool-spec.md); this file
covers `place_search` and the shared internal function.

### The two FamilySearch ID systems (internal only)

A FamilySearch place carries two distinct identifiers: the **Primary** ID
(`placeId`, the canonical place ID) and the **rep** ID (`placeRepId`,
FamilySearch's internal sequential index, accepted by the
`/places/description/{id}` endpoint). The number spaces overlap, so the same
number means different places on different endpoints. The internal function
handles this plumbing privately; neither ID appears in tool output.

---

## Wikipedia link source

`wikipediaUrl` comes from **FamilySearch's own curated per-place link**, not from
a Wikipedia name lookup. FamilySearch stores a `WIKIPEDIA_LINK` attribute on each
place rep, exposed by the same place service the FS research-places website uses:

```
GET https://www.familysearch.org/service/standards/place/ws-ui/places/reps/{placeRepId}/attributes/
```

Take the attribute whose `type.code == "WIKIPEDIA_LINK"` and use its `url`. These
links are correct per-place (verified live):

| Place | `placeRepId` | FS `WIKIPEDIA_LINK` url |
|-------|--------------|-------------------------|
| Paris, Idaho | `3988097` | `https://en.wikipedia.org/wiki/Paris,_Idaho` |
| Paris, France | `442102` | `https://fr.wikipedia.org/wiki/Paris` |
| Paris, Texas | `5021746` | `https://en.wikipedia.org/wiki/Paris,_Texas` |
| Paris, Ontario | `11783786` | `https://en.wikipedia.org/wiki/Paris,_Ontario` |

When a place has no `WIKIPEDIA_LINK` attribute, `wikipediaUrl` is omitted. The
`/platform/places` search and description endpoints do **not** carry this link —
it lives only on this `ws-ui` attributes endpoint.

> Earlier drafts of this spec described enriching via a Wikipedia name lookup
> (`/page/summary/{name}`), which produced wrong links for non-primary-topic
> places. That was a mistake — superseded by the FamilySearch attribute above.

---

## Internal function — `placeSearch(placeName, contextName?) -> PlaceSearchOutcome`

The single entry point any tool should call when it needs FamilySearch place
data or IDs for a named place. Returns a `PlaceSearchOutcome` —
`{ results: PlaceResult[], matchType: "exact", qualifierOnly, listings }` — where
`results` still carries IDs for in-server use, `matchType` is always `"exact"`
(there is no fuzzy fallback; see step 1), `qualifierOnly` is true when the exact
query matched only a qualifier (step 1), and `listings` holds the Place_resource listings step 5 fetched, by Primary ID, for
`place_search_all` to reuse.

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `placeName` | string | Yes | The place to search for (e.g., `"Paris"`). |
| `contextName` | string | No | Name of a higher-level place used to disambiguate (e.g., `"Idaho"`, `"France"`). The search runs inside the places it names (step 2). |

Steps:

1. **Search** — `GET /platform/places/search?q=name:"{placeName}"&count=100` (Places_Search_resource),
   with `Accept-Language: en`. With an explicit `contextName` the query also
   carries ` +parentId:{repId}~` (step 2). The value is **phrase-quoted** and **sanitized**
   first: `&` becomes the word `and`, `?` `*` `#` `~` are dropped, and a
   parenthetical remark that opens with a lowercase letter is dropped unless it
   opens with `am`, `an`, `auf`, `bei`, `im`, `in`, `ob`, `unter`, `nad`, `pod`,
   `sur` or `sous`. The leaf, the first part of the sanitized text, ends at the
   first comma outside a closed parenthesis. An
   optional ` +date:+{year}` qualifier follows the quoted name. Full rationale
   and the measured evidence for each character are in
   [FamilySearch API Reference](#places_search_resource) below; a `placeName`
   that sanitizes to the empty string returns `[]` without a call.
   **No fuzzy fallback.** FamilySearch's Places API no longer does fuzzy
   matching. Measured 2026-12-10: `name:Brixtol~` and `name:Sierkopas~` return
   HTTP 204 with an empty body, `name:Bristol~` returns the same results as the
   exact query, and `name:Brixtol~1` matches places containing the token "1".
   Reproduce with `curl -s -o /dev/null -w '%{http_code}\n' -A "<BROWSER_USER_AGENT>" -H 'Accept: application/x-gedcomx-atom+json' 'https://api.familysearch.org/platform/places/search?q=name:Brixtol~'`.
   `dev/probe-place-fuzzy-trigger.ts` prints that status first, so the next
   reader sees whether fuzzy comes back. A misspelled or missing leaf therefore
   gets the exact answer.
   **The exact query matched only a qualifier.** When the `placeName` is
   comma-qualified, the first exact entry's `name` equals one of the segments
   after the leaf, and no exact entry's `name` equals the leaf (names compared
   case- and accent-folded), the outcome sets `qualifierOnly`:
   `"Sierkopas, Germany"`, whose phrase query matches "Germany", or
   `"Hospital, Cincinnati, Ohio"`, whose leaf is not a place. The results are
   kept, and `place_search` adds a reason to its verdict (see Output). It is not
   set for a renamed place (`"Pressburg, Hungary"` → Pozsony), a homonym
   (`"Cork, Cork, Ireland"` → Cork), a jurisdiction leaf (`"Berks, Pennsylvania"`
   → Berks), or a top hit whose name only contains a qualifier (`"Hospital,
   India"` → Indiana). A simpler test such as "the first result's name differs
   from the leaf" is wrong: it fires on renamed places, homonyms and
   other-language names (`"Ueschdref"` → Arsdorf), all correct exact answers.
2. **Filter by context.**
   **An explicit `contextName` is searched on the server.** Search the context
   (`count=100`) and keep the entries that **name** it: the entry's `name`
   equals the context's first comma segment, and each later segment equals one
   of the entry's `fullName` segments (all compared with `foldPlaceName`; a
   part named "County X" also answers to "X", because FamilySearch names an
   Irish county "County Armagh" and ranks it first for "Armagh" — read as the
   city alone, `"Ratarnet"` in `"Armagh"` was refused, 2026-12-16). Take
   at most the first 3 in rank order, because every context probed names many
   places ("Kentucky" also names a Virginia county and an Arkansas township).
   Run the `placeName` search under each with ` +parentId:{repId}~`, and merge
   the results in that order with duplicate rep ids removed. If no entry names
   the context, throw (see Error Handling): nothing is searched under it. If
   the searches under the places that name it find nothing, throw too, naming
   those places: "USA" names Usa, Palau and Usa, Ōita, Japan, "US" names Us,
   Val-d'Oise, France, and "UK" names Uk, Aabenraa, Denmark, so an empty
   result there means the context was not the jurisdiction meant, and an empty
   list would read as "no such place".
   **Why on the server:** a bare search sees only FamilySearch's ranking, and
   the intended place can be outside even the first 100. Measured 2026-12-10:
   "Paris, Oxford, Maine" is not in the top 100 for `name:"Paris"`, and is first
   under `+parentId:333~`. The old client-side substring filter also kept
   "Paris, Bourbon, Kentucky" for context "Kent". A place that only contains
   the context in its name does not name it, so "Kent" never selects Kentucky.
   The multi-segment rule exists for a sibling place passed as context
   (`"Shenandoah, Schuylkill, Pennsylvania"` names that borough); for a
   one-segment context it is plain name equality. Decided (review-ready,
   2026-12-10): the union over the first 3 exact-name matches. Refusing unless
   exactly one place has the name would refuse "Kentucky", "Maine" and "Kent";
   taking only the top-ranked match would drop Kent, Delaware for "Kent".
   **A derived context is a substring filter.** With no explicit
   `contextName`, one is **derived** from a comma-qualified `placeName` — the
   leaf's immediate parent locality (segment index 1), e.g.
   `"Bristol, England"` → `"England"`, `"Paris, Bear Lake, Idaho"` → `"Bear Lake"`.
   A single-token `placeName` derives nothing. Keep only search entries whose
   `fullName` contains the derived context (case-insensitive substring).
   **If nothing matches, keep the unfiltered list** — better to return extra
   results than zero (fixes the bug where a bare "Bristol" search ranked Bristol,
   Virginia above Bristol, England). The whole text is already the query, so
   this filter only reorders what the query found. It is not strictly
   safe: if the intended place's `fullName` lacks the derived token while a
   different candidate contains it (e.g. `"Georgetown, Washington, District of
   Columbia"` → context `"Washington"` keeps Washington State and drops the DC
   place), it can exclude the intended result.
   **At most 10 entries are described**, after either filter: each costs a
   description fetch, a Wikipedia-attribute fetch and often a listing fetch, so
   a bare "Paris" at `count=100` would otherwise cost about 261 FamilySearch
   requests. The qualifier-only check (step 1) reads the search's first 10
   entries before the derived-context filter, so a place named after the leaf
   outside that context still counts as found.
3. **Describe** — for each surviving rep ID, `GET /platform/places/description/{repId}`
   (Place_Description_resource). If a description 404s, fall back to the
   search-entry data so the place is not dropped.
4. **Enrich** — for each place, `GET …/service/standards/place/ws-ui/places/reps/{placeRepId}/attributes/`
   and take the `WIKIPEDIA_LINK` attribute's `url` as `wikipediaUrl` (see
   [Wikipedia link source](#wikipedia-link-source)). Graceful: a non-OK status,
   network error, or absent attribute yields no `wikipediaUrl`, not an error.
5. **Matched name** — say which of a result's names
   the query matched when it is not the result's own. "Ueschdref, Luxembourg"
   returns Arsdorf, whose Luxembourgish name is Ueschdref; with nothing saying
   so, an agent read that exact hit as a guess and built its guide for Eschdorf.
   For each result with a Primary ID whose `name` differs from the leaf (both
   case- and accent-folded with `foldPlaceName`), fetch that Primary ID's
   [Place_resource](#place_resource) listing once (`getPlaceListing`) and set
   `matchedName: { name, lang }` from the first name in the listing's **bare
   entry** (`id` equal to the Primary ID, no `display`) that folds equal to the
   leaf. A result named after the leaf costs nothing: `"Paris"` makes no extra
   request. The name comes from this listing because
   nothing else carries it: the search response gives each entry only its
   `display` name and an English `names` list (checked 2026-11-10), and the
   entry-level `lang` is the place's locale, not the matched name's language —
   `"Pressburg"`, a German name, comes back `sk`/`hu`, and `"Paris"` comes back
   `fr`/`af`. Only the bare entry lists every name: Arsdorf's (10355380)
   carries `{ lang: "lb", value: "Ueschdref" }`, its representation entries
   only "Arsdorf". Enrichment: a listing fetch that fails leaves the result
   unnamed and is not kept in `listings` (a spent FamilySearch budget still
   throws).
6. **Cache** — memoize the whole `PlaceSearchOutcome` (results, `qualifierOnly`
   and matched names, so a cache hit returns them again rather than dropping
   them) in a module-level `Map` keyed by the
   normalized `(placeName, contextName)` pair (trimmed + lowercased). The
   resolver's own memo in `place-resolver.ts` additionally keys on the year, so
   a dated and an undated search of one place do not share an entry. No TTL;
   lives for the MCP server process. A cache hit returns immediately without
   re-fetching.

### Context filter examples

- `placeSearch("Paris", "Idaho")` → Paris places in Idaho.
- `placeSearch("Paris", "France")` → Paris in France.
- `placeSearch("Paris", "Maine")` → Paris, Oxford, Maine first, which a bare
  search does not find.
- `placeSearch("Paris", "Kent")` → Paris places in the places named Kent; no
  Kentucky place. If none of those places holds a Paris, it throws, naming
  them.
- `placeSearch("Ratarnet", "Armagh")` → Ratarnet, Mullaghbrack, County Armagh,
  Ireland, found under County Armagh.
- `placeSearch("Boston", "USA")` → throws, naming Usa, Palau and Usa, Ōita,
  Japan, and Usa, Arusha, Tanzania: "USA" is not the name FamilySearch gives
  the United States.
- `placeSearch("Paris", "Nowhereland")` → throws: no place has that name.
- `placeSearch("Paris")` → the first 10 Paris matches FamilySearch returns, unfiltered.
- `placeSearch("Bristol, England")` → context `"England"` derived from the
  input; drops the higher-scored Bristol, Virginia hit.

---

## `place_search` tool

`placeSearchTool({ placeName, contextName? })` runs `placeSearch`, projects each
`PlaceResult` to `SimplifiedPlaceResult` via `simplifyPlaceResult`, and returns
`{ results: SimplifiedPlaceResult[], matchType: "exact", verdict }`.

### Input

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `placeName` | string | Yes | Place name to search for. **Sanitized before it is sent** — `&` becomes the word `and`, `?` `*` `#` `~` are dropped, and a lowercase parenthetical remark is dropped unless it opens with one of the twelve prepositions in step 1 (see step 1 of `placeSearch` above and the [API reference](#places_search_resource)). The caller's string is not echoed back; results reflect the sanitized query. A `placeName` that sanitizes to empty returns `[]`. |
| `contextName` | string | No | Higher-level place to disambiguate by. Only places inside a place with this name are returned, searched on the server (see `placeSearch` step 2). If no place has this name, or no place named `placeName` lies inside the places that have it, the call is refused, asking for the jurisdiction's own name. |

```json
{ "placeName": "Paris", "contextName": "Idaho" }
```

### Output

`{ results: SimplifiedPlaceResult[], matchType: "exact", verdict }`. The **top-level**
`matchType` is on every response and is always `"exact"`: there is no fuzzy
fallback (step 1). `"exact"` means only that the exact-name query
produced these results, not that the place named was found: the exact query can
match a qualifier instead (`"Xqzwvillage, Germany"` returns Germany, `"exact"`),
so the tool description tells the caller that when no result's `standardPlace`
starts with the name sent and none carries a `matchedName`, the search matched
another part of the text, not the place. It is top-level rather than per-result because
every result in one response comes from one query. It must stay **optional** — the
packaging fixture-shape test fails a new required field across the recorded
`packages/engine/mcp-server/tests/fixtures/mcp/` responses.

`verdict` is the engine's verdict on the query text, beside the candidates: the
standard place for `placeName`, or none, and why (`placeAnswer` in
`src/utils/place-verdict.ts`). With a `contextName`, the lookup is
`resolveStandardPlace(text)` with no options, where `text` is:
1. `contextName` itself, when `placeName` has one part and `contextName`'s first
   part is the same name (`foldPlaceName`): "Shenandoah" in "Shenandoah,
   Schuylkill, Pennsylvania" is that borough;
2. otherwise, for a one-part `placeName`, `"<placeName>, <contextName>"`, which
   is also the text `placeAnswer` checks, so its country check reads the
   context: "Kent" in "Delaware" is "Kent, Delaware", never the one-word list's
   Kent, England;
3. a `placeName` of two or more parts, as written.

Then, whichever rule applied, an answer that does not lie in the context, where
each of `contextName`'s parts is one of the answer's parts (folded, as step 2
names a context place, so "Kent" does not lie in Kentucky), gives
`{ "standardPlace": null, "reason": "<answer> does not lie in <contextName>" }`.
The results list never falls back to unfiltered results for an explicit
context either: step 2 refuses the call instead. So a verdict outside the
context is never returned. Without a `contextName`, the lookup is
`resolveStandardPlace(placeName)`, and the shared resolver's one-word rule for a
one-part place applies as it does to a record fact.
- `{ "standardPlace": "Bristol, England, United Kingdom" }`, or
- `{ "standardPlace": "Germany", "reason": "FamilySearch found no place named 'Sierkopas'; this answer is the place the rest of the text names" }`
  when the exact query matched only a qualifier (`qualifierOnly`, step 1), or
- `{ "standardPlace": null, "reason": "…" }`,
  the reason naming a non-place phrase ("Same House", never looked up), a
  lookup that found nothing or failed (for a one-part text, telling the caller
  to write its parent jurisdictions into the place text, e.g. "Springfield,
  Illinois"), an answer naming a different country than the text, an answer
  outside `contextName`, or an answer a prose text does not confirm. An answer
  a text written as a name does not name is still the answer: "Phila., Pa." gives "Philadelphia,
  Pennsylvania, United States". A text written as prose, whose first comma part
  has no capital letter, gives the lookup's answer only when the text confirms
  it: "at the home of her daughter, Mrs. John
  Smith" gives none, the reason naming the "Of, Trabzon, Türkiye" the lookup
  found.

`verdict`
is optional in the type, for the same fixture reason as `matchType`;
`place_search` always returns it, and `place_search_all` does not. Each
`SimplifiedPlaceResult`:

| Field | Type | Description |
|-------|------|-------------|
| `standardPlace` | string | The standardized place name — full jurisdictional name (e.g., `"Paris, Bear Lake, Idaho, United States"`). The canonical handle skills pass to downstream tools. |
| `type` | string | Place type (e.g., `"City"`, `"County"`, `"Country"`). |
| `dateRange` | string? | Temporal description in ISO formal notation (e.g., `"+1875/"`). |
| `latitude` | number? | Geographic latitude. |
| `longitude` | number? | Geographic longitude. |
| `familysearchUrl` | string | Link to the place on the FamilySearch website. |
| `wikipediaUrl` | string? | Link to the Wikipedia article (when enrichment succeeds). |
| `matchedName` | `{ name, lang }`? | Exact outcomes only: the place's other name the query matched, with its language, when it is not the result's own name (Arsdorf for `"Ueschdref"` carries `{ "name": "Ueschdref", "lang": "lb" }`). Step 5 of `placeSearch`. |

No `placeId`, `placeRepId`, `score`, `name`, `parentPlaceRepId`, or `wikipedia`
object is present — those exist only on the internal `PlaceResult`.

```json
{
  "results": [
    {
      "standardPlace": "Paris, Bear Lake, Idaho, United States",
      "type": "City",
      "dateRange": "+1875/",
      "latitude": 42.22722,
      "longitude": -111.40028,
      "familysearchUrl": "https://www.familysearch.org/en/research/places/?text=Paris&focusedId=3988097",
      "wikipediaUrl": "https://en.wikipedia.org/wiki/Paris,_Idaho"
    }
  ],
  "matchType": "exact"
}
```

### Tool Schema

```typescript
{
  name: "place_search",
  description:
    "Look up places for genealogy research by name. Pass a place name " +
    "(e.g., 'Paris', 'Madison') to get all matching places. Optionally pass a " +
    "higher-level place as context to disambiguate among places that share a " +
    "name — e.g. placeName 'Paris' with contextName 'Idaho' returns Paris in " +
    "Idaho, while contextName 'France' returns Paris in France. Each result " +
    "includes the standardized place name (standardPlace), place type, date " +
    "range, coordinates, a FamilySearch link, and (when available) a " +
    "Wikipedia link. " +
    "A result " +
    "with matchedName matched your text through that other name of the place " +
    "(e.g. its name in another language): an exact match, not a guess. If no " +
    "result's standardPlace starts with the name you sent and none carries a " +
    "matchedName, the search matched another part of your text, not the place. " +
    "When the verdict is that other part (e.g. 'Sierkopas, Germany' -> Germany), " +
    "it usually carries a reason saying so; no reason does not prove the place was found.",
  inputSchema: {
    type: "object",
    properties: {
      placeName: {
        type: "string",
        description: "The place name to search for (e.g., 'Paris', 'Schuylkill County')."
      },
      contextName: {
        type: "string",
        description:
          "Optional name of a higher-level place (state, country, etc.) used to " +
          "disambiguate: only places inside a place with this name are returned " +
          "(e.g. 'Maine', 'Kentucky', 'Schuylkill, Pennsylvania'). If no place " +
          "has this name, or none inside it has placeName, the call is refused; " +
          "pass the jurisdiction's own name (e.g. 'Kentucky', not 'Ky'; " +
          "'United States', not 'USA')."
      }
    },
    required: ["placeName"]
  }
}
```

---

## Authentication

None. The FamilySearch places endpoints and the Wikipedia API are all public.

---

## FamilySearch API Reference

### Places_Search_resource

```
GET https://api.familysearch.org/platform/places/search?q=name:"{query}"[ +date:+{year}][ +parentId:{repId}~][&count={n}]
Accept: application/x-gedcomx-atom+json
Accept-Language: en
```

`{query}` is **phrase-quoted** (an unquoted multi-word value is parsed as an OR
of its tokens) and **sanitized** before quoting. `?` and `*` are documented
wildcards on this endpoint and `~` a documented fuzzy suffix, so a place
transcribed with those characters is read as syntax nobody meant; `&` and `#`
are not wildcards but still move the answer.

| character | treatment | measured effect of leaving it |
|---|---|---|
| `&` | → the word `and` | `"…7 & 9 Ogden city Ward 2, Weber, Utah"` → *Denver, **Colorado*** |
| `?` `*` | dropped | `"Marshall Sal*, Missouri"` → *Saline County Poor Farm **Cemetery*** |
| `#` | dropped | `"Alverson Cemetery #1, …, Indiana"` → *Alverson Cemetery, **North Carolina*** |
| `~` | dropped | after a quoted phrase, Lucene phrase-proximity; on a bare token a fuzzy query, which now returns nothing |

**`&` maps rather than drops**, measured on the four conjunction strings that
are the whole corpus population — not on `&` in general. For a conjunction it is
load-bearing: the index treats the conjunction as a word, so dropping it deletes
a token and a shorter parent name wins. `"Manila American Cemetery & Memorial, …, Philippines"` returns the
cemetery at 88 with the word but only the **city** of Manila at 72 with the `&`
removed. Dropping is right for `#` specifically — the index normalises it, so
the Alverson query still matches FamilySearch's own place named `#1` at 95.

A `"X & District"` registration district is the known counter-shape, and it is
absent from this corpus so nothing here measures it: live,
`"Todmorden & District, Yorkshire, England"` persists the **county** under this
rule where dropping the `&` returns the town at 95, and `"Keighley & District"`
behaves the same. That form is common in English and Commonwealth civil
registration. `&` is genuinely ambiguous — a conjunction wants the word, a
`"& District"` suffix wants the leaf — and no single rule serves both. A dual
query (issue both variants, keep the better result) is the fix that would, and
it is not built: choosing between two live results needs a ranking rule nobody
has specified.

A parenthetical remark that opens with a lowercase letter is the writer's
commentary, not part of the name, and its words are searched as place names.
Measured 2026-12-28: `"Galicia, Austria (now western Ukraine)"` returns
*Indian Territory, United States* first, because a place is called "Now";
`"(present day …)"` returns *Day, South Dakota*; the same text without the
remark returns Galicia and Austria. A remark that opens with a capital or a
digit names a place (`"Vorden (Bronckhorst)"`) and stays. A lowercase remark
that opens with a German, Polish or French preposition stays too, because it
tells two towns apart: dropped, `"Neustadt (an der Waldnaab), Bayern, Germany"`
resolved to *Neustadt an der Aisch*, a different town in the same state
(checked live). A comma inside a closed parenthesis does not end
the leaf. Evidence: `dev/probe-place-remark.ts`.

Escaping is documented but does not work: `\\?` and `\\*` return HTTP 400, and
`\\&` / `\\#` behave as the bare character because they were never wildcards.
`!`, `^` and `|` are **not** sanitized — no probe covers them and they are not
documented operators. `:` `[` `]` `/` `-`, doubled commas and a parenthesis that
opens with a capital or a digit are left alone as a deliberate non-intervention
rather than a measured result. Evidence: `dev/probe-place-special-chars.ts`.

`+date:+{year}` is optional and restricts scoring to the place representations
that existed that year — jurisdictions move, so an undated query returns the
modern one (`"Rochdale, England"` → Greater Manchester, a county created in
1974, rather than Lancashire). It is a **hard filter** rather than a
preference, and what it drops is not simply "reps that do not cover the year":
`Manger, Hordaland, Norway` has a rep whose `temporalDescription.formal` is
`/+1963` — which covers 1801 — and both `+date:+1801` and `+date:+1900` return
204. Reps whose temporal description has an **open or absent start** appear to
be dropped regardless of coverage, which implies a larger and more systematic
blank population than coverage alone would predict. **This is characterised, not
fully explained**, and the resolver therefore falls back to the undated query
whenever the dated one returns nothing. Evidence:
`dev/probe-place-date-disagreement.ts`, which reports the raw blank-rate of the
dated query separately from the resolver's post-fallback result.

`Accept-Language` selects the language the answer is **rendered** in, not what
matches — matching is language-agnostic (`"Bayern, Deutschland"` scores 100
under every locale). Pinned to `en` so the persisted `standard_place` spelling
cannot drift with a server default, and to agree with the read tools, which
already send it.

`+parentId:{repId}~` keeps only places inside that jurisdiction. It takes
the parent's **rep id** (`placeRepId`, the search entry's `id`), **not** its
Primary `placeId`. Measured 2026-12-10: `+parentId:333~` (Maine's rep) gives
Paris, Oxford, Maine first; `+parentId:16~` (Maine's Primary id) gives 204;
`+parentId:36~` (Kentucky's Primary id) gives four places in Haiti; dropping the
`~` gives 204. Unit tests mock `fetch`, so only a live run tells the two ids
apart (see Verification).

`count` sets the page size; FamilySearch returns 10 without it. `placeSearch`
sends `count=100` on every search; `searchPlace` sends none unless asked, so
the resolver's searches are unchanged.

#### Fuzzy query: no longer supported

`GET …/search?q=name:{token}~` returns HTTP 204 with an empty body (measured
2026-12-10; see step 1 of `placeSearch`). `searchPlace` has no `fuzzy` option,
and nothing sends a `~`.

**Decided (review-ready, 2026-12-10):** a leaf FamilySearch does not have is
signalled through the verdict's existing `reason` field, the coarser
`standardPlace` is kept, and no new `matchType` value is added. The `reason`
field already exists on the verdict type, so this adds no new tool surface.
Keeping "Germany" as the answer follows the 2026-10-29 lead ruling that a
coarser place counts as right (`src/utils/place-verdict.ts`). A new
`matchType: "qualifier-only"` was considered and rejected: it adds a value to a
tool response contract to say what one sentence can. A null verdict was
considered and rejected: it reverses the coarser-is-right ruling for this tool
alone.

Response: `entries[]`, each with `id` (rep ID), `score`, and
`content.gedcomx.places[0]` carrying `display.{name,fullName,type}`,
`latitude`/`longitude`, `temporalDescription.formal`, and
`identifiers["http://gedcomx.org/Primary"][0]` (a URL whose last path segment is
the Primary `placeId`).

### Place_Description_resource

```
GET https://api.familysearch.org/platform/places/description/{repId}
Accept: application/json
```

Response: `places[0]` with the same display/coord/temporal fields plus
`jurisdiction.resourceId` (parent rep ID). Accepts **rep IDs only**.

### Place_resource

```
GET https://api.familysearch.org/platform/places/{primaryId}
Accept: application/json
```

Response: `places[]` — the bare place entry (`id` equal to the Primary ID, no
`display`), whose `names[]` lists every name of the place as `{ lang, value }`,
then one entry per representation (`place.resourceId` equal to the Primary ID)
with its own `display` and names. `getPlaceListing` (`utils/place-api.ts`)
returns both: the representations and the bare entry's names with `lang`.
Step 5 reads the names; `place_search_all` reads the representations.

---

## Wikipedia link API Reference

```
GET https://www.familysearch.org/service/standards/place/ws-ui/places/reps/{placeRepId}/attributes/
Accept: application/json
```

(This is the place service the FS research-places website uses, not the
`api.familysearch.org/platform` API. Send a browser `User-Agent`; the request
succeeds unauthenticated.)

Response: `attributes[]`. Take the entry whose `type.code == "WIKIPEDIA_LINK"`
and use its `url` (its `urlTitle` is the article title, e.g. `"Paris, Idaho -
Wikipedia"`). Optional enrichment — any non-OK status, error, or missing
attribute degrades gracefully to no `wikipediaUrl`. (Places may also carry an
`FS_WIKI_LINK` attribute — the FamilySearch research wiki, a different thing;
ignore it for `wikipediaUrl`.)

---

## Error Handling

| Condition | Behavior |
|-----------|----------|
| Exact search returns no results (empty body or empty entries) | Return `{ results: [], matchType: "exact", verdict }`. No retry: fuzzy no longer works |
| Exact search matched only a qualifier (first entry's name equals a segment after the leaf, not the leaf) | Return the exact hits, `matchType: "exact"`; when the verdict names a place, it carries the reason `FamilySearch found no place named '<leaf>'; this answer is the place the rest of the text names` |
| An explicit `contextName` that no place is named (step 2) | Throw `"No FamilySearch place is named '{contextName}', so it cannot narrow the search. Pass the jurisdiction's own name as contextName (e.g. 'Kentucky', not 'Ky'), or leave it out."` Nothing is searched under it |
| An explicit `contextName` whose places hold no place named `placeName` (step 2; "USA" names Usa, Palau) | Throw `"No place named '{placeName}' was found inside {fullName}; {fullName}, the places named '{contextName}'. If you meant another jurisdiction, pass its own name as contextName (e.g. 'United States', not 'USA'), or leave it out."` An empty list would blame the place name, not the context |
| A description lookup 404s | Fall back to the search-entry data; do not drop the place |
| FamilySearch search/description returns other non-OK status | Throw `"FamilySearch API error: {status} {statusText}"` |
| Wikipedia API fails (any status or network error) | Omit Wikipedia fields (graceful degradation) |
| The matched-name listing fetch fails (step 5) | Omit `matchedName` for that place's results; a spent FamilySearch budget still throws |

---

## Files

| File | Contents |
|------|----------|
| `packages/engine/mcp-server/src/types/place.ts` | `SimplifiedPlaceResult`, `PlaceResult` (internal), `PlaceSearchToolResponse = { results: SimplifiedPlaceResult[], matchType?: "exact", verdict?: { standardPlace, reason? } }` (`matchType` optional in the type for the fixture reason above, present on every response), and the FS/Wikipedia response types. |
| `packages/engine/mcp-server/src/utils/place-verdict.ts` | `placeAnswer`, the rule the `verdict` reports. |
| `packages/engine/mcp-server/src/tools/place-search.ts` | Internal `placeSearch` + module cache, `simplifyPlaceResult`, `placeSearchTool` + `placeSearchToolSchema`, `placeSearchAllTool` + `placeSearchAllToolSchema`, `toPlaceResult`. Re-exports the `utils/place-api.ts` fetchers below. |
| `packages/engine/mcp-server/src/utils/place-api.ts` | The Places fetchers: `searchPlace`, `getPlaceById`, `getPlaceByPrimaryId`, `getPlaceListing` (representations and the bare entry's names with `lang`), `getPlaceReps`, `getPlaceRepIds`, `getPlaceWikipediaUrl` (reads the `WIKIPEDIA_LINK` attribute), `getPlaceCandidateNames`, `extractPrimaryId`. |
| `packages/engine/mcp-server/src/tool-schemas.ts`, `src/index.ts`, `manifest.json` | Registration for both tools. |
| `packages/engine/mcp-server/tests/tools/place-search.test.ts` | Unit + integration coverage. |
| `packages/engine/mcp-server/dev/try-place-search.ts`, `dev/try-place-search-all.ts` | Live smoke scripts. |

---

## Verification

```bash
cd packages/engine/mcp-server && npm run build && npm test

# Live smoke (no auth):
npx tsx dev/try-place-search.ts Paris Idaho     # Paris in Idaho — matchType "exact", no matchedName
npx tsx dev/try-place-search.ts Ueschdref Luxembourg  # Arsdorf, matchType "exact", matchedName { Ueschdref, lb }
npx tsx dev/try-place-search.ts Paris France    # Paris in France
npx tsx dev/try-place-search.ts Paris Maine     # Paris, Oxford, Maine first (searched under rep 333)
npx tsx dev/try-place-search.ts Paris Kentucky  # Paris, Bourbon, Kentucky first
npx tsx dev/try-place-search.ts Paris Kent      # no Kentucky place
npx tsx dev/try-place-search.ts Boston USA      # refused, naming the places called Usa (Palau, Japan, Tanzania)
npx tsx dev/try-place-search.ts Paris           # the first 10 Paris matches, unfiltered
npx tsx dev/try-place-search.ts Kent Delaware   # verdict Kent, Delaware, not the one-word list's Kent, England
npx tsx dev/try-place-search.ts Kent England    # verdict Kent, England
npx tsx dev/try-place-search.ts Shenandoah "Shenandoah, Schuylkill, Pennsylvania"  # verdict that borough
npx tsx dev/try-place-search.ts "Sierkopas, Germany"          # verdict Germany, with the "no place named 'Sierkopas'" reason
npx tsx dev/try-place-search.ts "Pressburg, Hungary"          # verdict Pozsony, no reason
npx tsx dev/try-place-search.ts "Hospital, Cincinnati, Ohio"  # verdict Cincinnati, with the reason
npx tsx dev/probe-place-fuzzy-trigger.ts                      # fuzzy status, then every labelled query's verdict and reason
```

Confirm no result object contains `placeId`, `placeRepId`, `score`, `name`, or
`parentPlaceRepId`.
