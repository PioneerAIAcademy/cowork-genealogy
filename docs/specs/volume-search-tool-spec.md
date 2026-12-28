# Volume Search Tool — Implementation Spec

## Overview

An MCP tool that searches FamilySearch's Records Management Service
(RMS) for **image groups** — digitized volumes of historical documents
(microfilm rolls, book scans) — by **place and year range**. For each
matching image group it returns coverage metadata plus two
searchability signals the LLM needs to plan its research:

- **`recordSearchablePercent`** — what fraction of the volume's images
  have been indexed into structured records (findable by name via
  `record_search`).
- **`fulltextSearchable`** — whether the volume's images have been
  full-text (OCR) processed, so `fulltext_search` will return hits for
  it.

This is the renamed and enriched successor to the old `image_search`
tool (which performed this group search). The name `image_search` now
belongs to a separate tool that lists the individual images *within* a
group — see `docs/specs/image-search-tool-spec.md`.

### Why this matters

Not all FamilySearch images are indexed or transcribed. Many volumes
exist only as scanned images. `volume_search` lets the LLM discover
which digitized volumes cover a place and time period, then judge — per
volume — whether to (a) search it by name (`record_search`, once it
accepts an image group filter), (b) search its text (`fulltext_search`),
or (c) browse it image by image (`image_search` → `image_read`).

### Relationship to other tools

```
collections_search  →  discovers COLLECTIONS for a place
volume_search       →  discovers IMAGE GROUPS (volumes) covering a place + year range   ← this tool
image_search        →  lists the IMAGE IDs within one image group
image_read         →  reads a SINGLE IMAGE
fulltext_search    →  searches OCR text; accepts imageGroupNumber to scope to one volume
record_search      →  searches indexed records by person; its imageGroupNumber filter
                       accepts the bare image group number or the full split name
```

### Image group numbers and Natural Groups

An image group number identifies a grouping of images — typically one
microfilm roll or digitized book. (FamilySearch historically used
several names — DGS, filmNumber, digitalFilmNumber — but the canonical
term is **image group number**.) Sometimes an image group is split into
**Natural Groups** — logical sub-volumes (e.g., one parish register
within a multi-volume film). This tool **only ever queries `NATURAL`
groups**:

- If an image group has been split, each Natural Group is returned
  individually, with a `groupName` of the form
  `{prefix}_{part}_{naturalId}` (e.g., `007621224_005_M99P-2TQ`).
- If an image group has **not** been split, it is returned as a single
  group whose `groupName` is the bare image group number (e.g.,
  `004452257`), and whose `types` is `["DGS", "NATURAL"]`. It still
  matches the `NATURAL` filter.

---

## Endpoints

| Purpose | Method + URL |
|---------|--------------|
| **Group search** | `PUT https://sg30p0.familysearch.org/service/records/rms/group-service/group/search` (with `returnChildCounts: true`, child counts come back inline) |
| **Full-text searchability** | `GET https://sg30p0.familysearch.org/service/search/fulltext/search/groupNumber?ids={comma-separated}` |
| **standardPlace → placeId → placeRepIds (input conversion)** | Anonymous FamilySearch place lookups (place search + `GET https://api.familysearch.org/platform/places/{placeId}`), via the resolver in `src/utils/place-resolver.ts` |

Note: the group search is a **PUT** request (not GET or POST).

### Headers

All `sg30p0.familysearch.org` calls (group search, full-text searchability):

| Header | Value | Notes |
|--------|-------|-------|
| `Authorization` | `Bearer <token>` | From `getValidToken(principal)` |
| `Content-Type` | `application/json` | On the PUT (group search) |
| `Accept` | `application/json` | |
| `User-Agent` | `BROWSER_USER_AGENT` | From `src/constants.ts` — FS sits behind Imperva, which 403s non-browser UAs |
| `FS-User-Agent-Chain` | `chesworth` | Hard-coded identifier so the FamilySearch team knows who to contact |

The place-resolution calls (the place search and `api.familysearch.org`
lookups behind `standardPlaceToPlaceId` → `placeIdToRepIds`) are
**anonymous** — they send no `Authorization` header. They run inside the
resolver in `src/utils/place-resolver.ts`, whose underlying FamilySearch
place fetchers all hit anonymous endpoints.

> **Verify during implementation:** that the full-text searchability
> endpoint accepts the same headers. It requires authentication; the
> browser UA + agent chain are sent for consistency with the other
> RMS calls but may not be strictly required.

---

## Input

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `standardPlace` | string | **Yes** | Standard place name (the `standardPlace` field from `place_search`). The tool resolves it to a `placeId` and then to one or more `placeRepId`s internally (via `standardPlaceToPlaceId` → `placeIdToRepIds`). |
| `startYear` | integer | No | Earliest year of interest, inclusive (e.g., `1730`). Omit for all periods. |
| `endYear` | integer | No | Latest year of interest, inclusive (e.g., `1810`). Must be ≥ `startYear`. Omit for all periods. |
| `recordTypeGroups` | string[] | No | One or more record-type group names from the closed vocabulary in [Record-type filtering](#record-type-filtering). Results are restricted to volumes carrying at least one matching coverage. Multiple groups are **OR**-ed. Omit to search all record types. |
| `pageSize` | integer | No | Volumes per page, 1–50. Defaults to **50**, or **10** when `summary` is set (see [Answer size](#answer-size) and [Summary](#summary-record-type-rollup)). Sent as the request body's `pageSize`, so it is part of what a `pageToken` is bound to: the next page sends the `query.pageSize` the previous page echoed. |
| `pageToken` | string | No | Opaque pagination cursor. Pass back the `nextPageToken` from a previous response to fetch the next page. **Must be sent together with the same `standardPlace`/`startYear`/`endYear`/`recordTypeGroups`/`pageSize`** (and `titleContains`, when given) that produced it (see [Pagination](#pagination)). |
| `summary` | boolean | No | First page only (refused with `pageToken`). Adds `summary`: every matching volume, not just this page, counted by record-type group. See [Summary](#summary-record-type-rollup). |
| `omitSearchable` | boolean | No | Drop already-searchable volumes (`fulltextSearchable: true`, or `recordSearchablePercent` ≥ 50) out of `results`, replacing each with a one-line entry in `searchableOmitted`. See [Omitting already-searchable volumes](#omitting-already-searchable-volumes). A volume carrying `imagesViewable: false` stays in `results`. Ignored by `summary`, which still counts every volume. |
| `titleContains` | string[] | No | 1–10 words, each at least 3 letters once folded. Keep only volumes whose title names one of them. The tool reads every volume the place, years and groups match, up to 10,000, and tests each title. Refused with `summary`. See [Volumes named only in their title](#volumes-named-only-in-their-title). |

### Fixed fields (always sent in the group-search request body)

| Field | Value | Rationale |
|-------|-------|-----------|
| `types` | `["NATURAL"]` | Only query Natural Groups, for correct granularity |
| `active` | `true` | Only return available groups |
| `pageSize` | the `pageSize` input, else `10` with `summary`, else `50` | One page per call (see [Pagination](#pagination) and [Answer size](#answer-size)) |
| `returnChildCounts` | `true` | Populates `childCount` / `indexedChildCount` / `noIndexableDataChildCount` **inline** on each group in the search response |

`returnChildCounts: true` is sent, and the group-search response returns the
child counts **inline** on each group — no per-group sub-fetch is needed.
(Confirmed against the live API: the search response carries `childCount`,
`indexedChildCount`, and `noIndexableDataChildCount` directly.)

### Internal conversion: standardPlace → placeId → placeRepIds

When the LLM provides a `standardPlace` name, the tool resolves it in two
steps (both **anonymous** — no auth token is sent on these calls):

1. `standardPlaceToPlaceId(standardPlace)` resolves the name to a single
   `placeId` via FamilySearch place search. It returns `null` when the
   name is unresolvable or maps to multiple distinct spots (guarding the
   fan-out).
2. `placeIdToRepIds(placeId)` calls
   `GET https://api.familysearch.org/platform/places/{placeId}` and
   extracts all `placeRepId`s (one placeId can map to multiple
   placeRepIds).
3. On the first page, `sameSitePlaces(placeId)` finds the other places that
   stand for the same town (see [The same town's other places](#the-same-towns-other-places)),
   and their representation ids are added after the place's own, de-duplicated.
   A later page takes them from its `pageToken` instead (see
   [Pagination](#pagination)).
4. The tool passes them in a single search call via
   `coverage.placeRepIds` — the API accepts the array natively (no
   fan-out needed).

This is invisible to the LLM, which only ever provides a
`standardPlace`. Both helpers live in the shared resolver
`src/utils/place-resolver.ts` (see [Files](#files)).

> There is **no reverse `placeRepId` → `placeId` conversion** in this
> tool. The old tool did this to populate a `placeId` in coverage
> output; that field has been dropped, so the reverse conversion
> (`repIdToPlaceId`) is removed entirely.

### Request body example

The RMS wire fields `fromDateString`/`toDateString` are **derived** from the
integer `startYear`/`endYear` inputs (they are not passed by the caller):
`fromDateString = "${startYear}-01-01"` and
`toDateString = "${endYear}-12-31"`. This is years-only — there is **no**
sub-year/ISO-day precision. So `startYear: 1730, endYear: 1810` yields:

```json
{
  "coverage": {
    "placeRepIds": [2968392, 10609408],
    "fromDateString": "1730-01-01",
    "toDateString": "1810-12-31",
    "recordTypeConceptIds": [122797]
  },
  "types": ["NATURAL"],
  "active": true,
  "pageSize": 50
}
```

On a paged call, `nextPageToken` is added and the rest of the body is
**byte-for-byte identical** to the call that produced the token (the API
requires this).

---

## Record-type filtering

Everything in this section was determined empirically against the live API —
FamilySearch publishes no documentation for it. Each claim names the probe
section that reproduces it:
`npx tsx dev/probe-record-type-groups.ts <section>`.

### The request field

The RMS group-search endpoint accepts a record-type filter **inside `coverage`**,
beside `placeRepIds`:

```ts
coverage: {
  placeRepIds: number[];
  fromDateString?: string;
  toDateString?: string;
  recordTypeConceptIds?: number[];   // ← the filter
}
```

> **Probing this endpoint requires controls.** It returns `200` and ignores
> unknown request fields silently, so a successful response is not evidence that
> a parameter exists. Only a response whose `totalCount` **moves** is.
> Section `filter`, Harjager 1650–1720 — baseline `110`; a bogus field at top
> level and inside `coverage` both return `110`; `recordTypeConceptIds` at top
> level returns `110`; **inside `coverage` it returns `4`**. The singular
> `recordTypeConceptId` and a name-based `recordTypes` are not parameters.

### Semantics

| Behaviour | Detail | Section |
|---|---|---|
| **Hierarchy containment** | An ancestor id matches its entire subtree. Harjager 1650–1720: `122797` (Legal, root) and `127010` (Court, its child) both return **25**, while `124277` (Probate, below Court) returns **3**; `123402` (Religious) returns **81** against `127575` (Religious Birth) at **2**. | `containment` |
| **OR across the array** | `[124410]`→4, `[123402]`→81, `[124410,123402]`→**85**. Intersection would return 0. | `or` |
| **Unknown id contributes nothing** | Alone it returns `totalCount: 0` with status `200` — indistinguishable from "no such records here". Alongside a valid id it is silently dropped (`[124410,999999]`→4). | `or` |
| **Filters groups, not coverages** | A matching group is returned with **all** its coverage rows, including types that did not match. Harjager filtered on `124410` returns 4 groups carrying 48 matching rows **and 48 non-matching** ones (`123363` Census — a different root). Consumers must not assume every returned `recordType` satisfies the filter. | `containment` |
| **The date window filters groups too** | The same is true of `startYear`/`endYear`: a matched group carries coverage rows entirely outside the requested range. A Harjager query for 1650–1720 returns groups whose rows include 1846–1858. Do not treat a returned `dateRange` as being within the requested window. The tool lists every row: search-images reads a volume's record types to tell a film of several record sets from a single-type one. | `containment` |

Because containment is applied server-side, a group needs only its **anchor**
concept id — not an enumeration of the types beneath it.

#### Two quirks that affect how the request is built

- **Key matching is case-lenient, not exact.** `recordTypeConceptIDs` (capital
  `D`) is honoured and filters identically. So "the endpoint ignores anything it
  does not recognise" is too strong a model: it ignores unknown *fields*, but
  tolerates case variants of known ones. Send the documented spelling; do not
  infer from a working response that a guessed field name is correct.
- **An empty array is a no-op.** `recordTypeConceptIds: []` returns the
  unfiltered baseline. The tool must therefore decide explicitly what
  `recordTypeGroups: []` means rather than passing it through: **treat an empty
  array as "no filter"**, matching the API, and never as an error.
- String ids are coerced (`["124410"]` filters correctly), so a wire-format slip
  will not surface as an error. Send numbers.

### The group vocabulary

`recordTypeGroups` is a **closed** vocabulary declared as an `enum` on the tool's
input schema, following the `enum: [...CONST_LIST]` pattern. The names live in the schema
rather than in a prompt, so they cost no tokens per call.

**The enum literals are exactly the values in the *Group* column below**, verbatim
and case-sensitive — `"ID documents"`, `"Poor Law"`, `"Government Pensions"`.
They are exported as `RECORD_TYPE_GROUP_NAMES` from
`src/utils/record-type-groups.ts` and spread into the schema, so the list exists
once. Sentence case with proper nouns capitalised; no kebab- or snake-casing.

> **The vocabulary is settled** — 47 groups, membership and anchors decided in
> review (see [Decisions taken in review](#decisions-taken-in-review)). One item
> remains open and does not affect the literals: the wording of the annotation on
> the Enslavement and Indigenous rows.

> **"The source list"**, referred to throughout this section, is the proposed
> record-type grouping circulated for genealogical review — 48 candidate groups,
> each with an anchor concept id and the record types it was intended to absorb.
> It is the editorial input to this vocabulary; the group table below is what
> survived verification against the taxonomy. It is not a repository file, so its
> group numbering ("group 14", "group 16") appears only in that document and in
> the decisions recorded below.

Each group maps to `{ anchor, strays }`:

- **`anchor`** — the concept id whose subtree covers the group. Exactly one per
  group: the source list proposed a second anchor for four groups, and
  [the group table](#the-group-table) records why none of the four is carried —
  two fall outside the first anchor's subtree and appear as strays instead, and
  two resolve inside it, so containment already reaches them.
- **`strays`** — ids belonging to the group editorially but sitting **outside**
  the anchor's subtree, so containment cannot reach them. They are added to the
  same `recordTypeConceptIds` array; there is no post-filter. Verified list in
  [Strays](#strays).

#### The group table

**Every group is a single row with exactly one parent**, so containment is
unambiguous. `—` in *Parent* means a root. Selecting a group returns its own
volumes **plus every group nested beneath it**. Reproduce with section `tree`.

| Group | Anchor | Parent | Also returns |
|---|---|---|---|
| Genealogies | `123682` | — | Biography |
| Biography | `122921` | Genealogies | |
| Vital | `124443` | — | Birth, Death, Cemetery, Marriage, Divorce |
| Birth | `103979` | Vital | |
| Death | `104898` | Vital | Cemetery |
| Cemetery | `104497` | Death | |
| Marriage | `104727` | Vital | |
| Divorce | `104832` | Vital | |
| Religious | `123402` | — | Baptism, Religious Death, Religious Marriage, Confirmation |
| Baptism | `103612` | Religious | |
| Religious Death | `127576` | Religious | |
| Religious Marriage | `127577` | Religious | |
| Confirmation | `101655` | Religious | |
| Military | `124133` | — | Military Pensions, Draft |
| Military Pensions | `127621` | Military | |
| Draft | `104808` | Military | |
| Migration | `127023` | — | Emigration, Naturalization |
| Emigration | `123632` | Migration | |
| Naturalization | `124162` | Migration | |
| Census | `123363` | — | |
| Legal | `122797` | — | Court, Probate, Guardianship, Wills, Land, Enslavement, Notarial |
| Court | `127010` | Legal | Probate, Guardianship |
| Probate | `124277` | Court | Guardianship |
| Guardianship | `123769` | Probate | |
| Wills | `124457` | Legal | |
| Land | `127026` | Legal | Enslavement |
| Enslavement ᵃ | `126864` | Land | |
| Notarial | `100599` | Legal | |
| Government | `126517` | — | ID documents, Passports, Foreigner, Tax, Wartime, Poor Law, Prison, Government Pensions, Indigenous |
| ID documents | `126546` | Government | Passports |
| Passports | `124216` | ID documents | |
| Foreigner | `131588` | Government | |
| Tax | `124410` | Government | |
| Wartime | `130090` | Government | |
| Poor Law | `126768` | Government | |
| Prison | `123478` | Government | |
| Government Pensions | `124227` | Government | |
| Indigenous ᵃ | `130717` | Government | |
| Voting | `127015` | — | |
| School | `124365` | — | |
| Business | `126340` | — | |
| Reference | `126808` | — | |
| Medical | `127076` | — | |
| Photographs | `122956` | — | |
| Miscellaneous | `124078` | — | |
| Administrative | `135784` | — | |
| Newspapers | `124231` | — | |

**Consumers must be told the nesting**, because it is not visible from a group
name: asking for *Government* also returns tax, prison, poor-law, passport,
foreigner, wartime, pension and indigenous volumes. Express the hierarchy as this
table rather than an indented diagram: a nested `⊃` notation is ambiguous about
whether a name following it is a sibling or a child; one parent per row is not.

**ᵃ Placement is the taxonomy's, and needs a reader-facing annotation.**
Enslavement nests under **Land & Property** because the era's legal and property
records documented enslaved people as property. The nesting reflects that
historical record-keeping practice, not a judgment about personhood. Indigenous
nests under **Government** because its record types are administrative and
jurisdictional. They record government dealings with, and governance of,
Indigenous peoples and nations. Both are what FamilySearch encodes, and the
*Parent* column has to state it: selecting **Land** returns enslavement volumes
whether or not this table admits it. Flattening either row would make the table
misdescribe containment.

**Groups may overlap, and that is intended.** Because a stray can attach a type to
a group outside its subtree, one volume can satisfy two group names — an obituary
volume answers both **Death** (via the `122911` stray) and **Newspapers** (via
containment). A duplicate across two groups is harmless; a death-record search that
silently omits obituaries is a wrong answer. Consumers must not assume the groups
partition the corpus.

#### Strays

Ids that belong to a group editorially but sit outside its anchor's subtree.
Verified individually with section `anchors`; each row's *Actually under* is the
id's real ancestor chain.

| Group | Stray | Actually under |
|---|---|---|
| Baptism | `127575` religious birth records | Religious `123402` — a **sibling** of the Baptism anchor `103612`, not a descendant. 208,840 volumes globally |
| Prison | `131448` police records | Government `126517` — a **sibling** of the Prison anchor `123478`. 50,432 volumes globally |
| Emigration | `131602` departure records | Migration `127023` — a **sibling** of the Emigration anchor `123632`, so containment does not reach it. Volume counts here are access-dependent and small: 0 under `NATURAL` and 2 without the type filter at the ordinary credentials these figures use, against 3 and 5 on an elevated account |
| Death | `122911` obituaries | Newspapers `124231` |
| Religious Death | `127739` religious burial | Religious `123402` |
| Passports | `124432`, `124442`, `131572` travel permits, visas, residence permits | Migration `127023` |
| ID documents | `129962`, `129964` driver records and licences | Government `126517` |
| Census | `104611` military census | Military `124133` |
| Court | `127571` court martial | Military `124133` |
| Wills | `127073` testamentary letters | Probate `122797›127010›124277` |
| Wills | `129547` religious testaments | Religious `123402` |
| Tax | `129065` tax census | Census `123363` |
| Prison | `130086` criminal records | Legal `122797` |
| Prison | `126416` criminal case files | Criminal court `122797›127010›126417` |
| Government Pensions | `126869`, `124383` social-security death | Vital › Death `124443›104898` |
| Government Pensions | `127027` widow records | Government `126517` |

Two of these resolve a duplicate assignment in the source list: `127571` and
`129065` were each claimed by two groups, and the taxonomy settles which owns
them. (`131421` is also double-claimed but resolves *inside* Government Pensions
`124227`, so containment already reaches it and it needs no stray row.)

**Enumerate this table; do not describe it.** The source list gives four groups a
*second* anchor. Two of those second anchors fall **outside** the first anchor's
subtree, so containment cannot reach them and they appear above as strays —
carrying only the first anchor would drop 208,840 volumes from Baptism and 50,432
from Prison, with no error and no empty result to notice. The other two are
**inside** their subtree and need no row: Probate's `126785` resolves to
`[122797, 127010, 124277]`, and Religious's `124209` ("Parish") to `[123402]`.
Nothing is lost by omitting them.

### Relationship to the other record-type filters — read before naming anything

**Three sibling tools already accept a `recordType`, and none of their
vocabularies is this one.** The differences are deliberate, but they are a trap
for a caller transferring a value between tools, so they are spelled out here
rather than discovered.

| Where | Field | Type | Vocabulary |
|---|---|---|---|
| `record_search` | `recordType` | string | **closed, 8**, lowercase: `birth`, `marriage`, `death`, `census`, `immigration`, `military`, `probate`, `other` — mapped to the upstream integer encoding (`RECORD_TYPE_TO_INT`, `src/tools/record-search.ts`) |
| `fulltext_search` | `recordType` | string | **open**, free text, forwarded as `f.recordType0` |
| `external_links_search` | `recordType` | string | **open**, free text, trimmed and lowercased; only orders `results[]` (`military` is the one ranked value), filters nothing |
| **`volume_search`** | **`recordTypeGroups`** | **string[]** | **closed, 47**, Title Case — this document |

**They filter different objects, which is why one vocabulary cannot serve all
of them.** `record_search`'s `recordType` narrows indexed *records* by the event the
record attests. `volume_search`'s `recordTypeGroups` narrows *volumes* by the kind
of book. A single volume of `Religious` records contains birth, marriage and death
records at once, so "this volume is a church register" and "this record is a
birth" are orthogonal statements — not coarse and fine versions of one statement.
Approximate correspondences, for a caller moving from a record search to a volume
search. **Approximate is the operative word** — each row is a widening, not an
equivalence, because a volume carrying one event type generally carries others:

| `record_search.recordType` | Closest `recordTypeGroups` |
|---|---|
| `birth` | `Birth`, or `Baptism` for a parish register |
| `marriage` | `Marriage`, or `Religious Marriage` |
| `death` | `Death`, or `Religious Death`; `Cemetery` for burials |
| `census` | `Census` |
| `immigration` | `Migration` |
| `military` | `Military` |
| `probate` | `Probate` |
| `other` | no correspondence — do not map it |

> **The name mismatch would fail silently, so the server refuses it.**
> `server.ts` refuses every argument key a tool's schema does not list, before
> the handler runs (`rejectUnknownArgs`, `src/utils/unknown-args.ts`); it checks
> names only, not types (there is no `ajv` or `zod`). A schema-level
> `additionalProperties: false` is not what does this: it would only produce an
> error if the *client* validated first. For the three spellings below the guard
> carries this tool's own message instead of its generic one:
>
> ```text
> volume_search filters by recordTypeGroups (an array of group names), not recordType. Valid groups: …
> ```
>
> Without it, `recordType: "probate"` is ignored and the search runs unfiltered —
> a full result set with no error and no signal the filter was dropped.

### Names are not stable; concept ids are

`recordTypeOrig` is **locale- and collection-specific display text**, not a
canonical label — `101655` surfaces as "Konfirmationslängd" in Sweden, `124372`
as "Militärische Kriegsgefangenenakten", `126869` as "Begraven". Some values are
literal placeholders (`concept-id:124231`, `concept-id:123632`), and of the 13
roots observed by section `roots`, **six carry no label at all**: `122797`,
`124078`, `126340`, `126517`, `126808`, `127015`.

> **Which roots are unnamed is sample-dependent, and that is itself the point.**
> A shallower sweep of the same 10 places left `124443` unnamed and never
> surfaced `126340` as a root; deeper pagination named `124443` ("Vital records")
> and revealed `126340`. A name map harvested from observed leaves is therefore a
> floor, never a census — which is why the vocabulary's English names are
> supplied by this spec rather than derived from the API at runtime.

The concept id is the only stable key.

`recordTypeConceptId` is surfaced in the [Output](#output) on a coverage row whose
display name is missing, so a consumer can still identify that type. Where the
name is present the id is left off: nothing reads it, and repeated on every row it
was part of what overflowed the answer (see [Answer size](#answer-size)).

### What the filter excludes, and what it does not

**A missing display name is not a missing type.** The filter matches on
`recordTypeConceptId`; `recordTypeOrig` is only a label. Confusing the two
inverts every conclusion in this section, so both are measured separately.
Section `roots`, 10 places, window 1500–1950, first 2 pages (≤200 groups) per
place, 2704 coverages:

| | Coverages |
|---|---|
| lacking a **display name** (`recordTypeOrig`) | **475 / 2704 — 18%** |
| lacking a **concept id** (what the filter matches) | **1 / 2704 — 0%** |

The two diverge completely by jurisdiction. New South Wales has **202 of 202**
coverages with no display name and **0 of 202** with no concept id; Ontario is
144/200 and 0/200. A filter reaches both places in full.

**Filter reach is high but not total.** Section `reach` OR-s **every id the
vocabulary would send** — all 47 anchors plus all strays, 67 ids — against each
place's unfiltered baseline:

| Place | Reachable |
|---|---|
| Harjager · Edensor · Wayne · Kent · Jalisco · Ontario · Oslo · Tolna · New South Wales | **100%** |
| Bayern, Germany | 164288 / 164292 |

**So the constraint is the completeness of our vocabulary, not the API's data** —
every one of those shortfalls is a volume whose type sits outside the subtrees we
name, not a volume without a type.

**Anchor each group on its taxonomy root, not on a child, or reach suffers.**
Newspapers is the worked case: anchored on the child `119166` rather than its root
`124231`, New South Wales sat at 3641/3775 (96.5%), Oslo at 6192/6227 (99.4%),
Ontario at 32609/32628 and Kent at 10593/10666. Re-anchoring on the root took all
four to 100%. Bayern's four remaining volumes are the only evidence in this sample
of a root outside the vocabulary.

> **This measurement must be derived from the vocabulary, never hand-listed.** The
> probe's `reach` section reads the same `VOCABULARY` constant its `tree` section
> does, so a change to the group table moves the number. A hardcoded id list
> reports a reach figure for a vocabulary that does not ship.

Consequences for the tool:

1. **No untyped-coverage advisory, and do not add one.** Measured against
   `recordTypeConceptId` — the field the filter matches — the excluded count is
   `0` almost everywhere, so reporting it carries no information and a
   majority-untyped warning could never fire. The temptation comes from measuring
   `recordTypeOrig` instead, which is absent 18% of the time and irrelevant to
   what the filter reaches.
2. **An unknown group name is a hard error** naming the valid set — never an
   empty result, which is indistinguishable from a genuine absence of records
   (the API returns `totalCount: 0` with status `200` for an unrecognised id).
3. **Re-measure `reach` whenever the vocabulary changes.** It is the check that
   the group list still covers the corpus, and it is cheap — one query per place.

## API response shape

Probed against the live endpoint (see `metadata-search-documentation.txt`).

**Top-level:**

```json
{
  "groups": [ ... ],
  "numberReturned": 6,
  "totalCount": 6,
  "nextPageToken": "002400...1a0004"
}
```

- `nextPageToken` is present only when more pages remain.
- **Empty result:** when no groups match, the response is
  `{"totalCount": 0}` — no `groups` key and no `numberReturned`. The
  tool must default `results` to `[]` and `totalResults` to `0`.

**Each group (fields this tool consumes):**

| API field | Type | Used for |
|-----------|------|----------|
| `groupName` | string | `imageGroupNumber` |
| `childCount` | number? | `imageCount` and the `recordSearchablePercent` numerator base |
| `indexedChildCount` | number? | `recordSearchablePercent` numerator |
| `noIndexableDataChildCount` | number? | excluded from the `recordSearchablePercent` denominator |
| `id` | string | Group identifier (not output) |
| `coverages` | Coverage[] | `coverages` output array |
| `languages` | string[] | `languages` output |
| `title` | string? | `title` output (when present) |
| `volumes` | string[]? | `volumes` output (when present) |

Group fields intentionally **ignored**: `creators`, `custodians`,
`active`, `types`, `externalId`, `externalIds`, `parentIds`,
`phoenixAcquisitionIds`, `archivalReferenceNumbers`, `hasAuditIssues`,
`createdDateTime`, `modifiedDateTime`, `modified`,
`publicationDateOverride*`.

**Each coverage entry (fields this tool consumes):**

| API field | Type | Used for |
|-----------|------|----------|
| `place` | string | an entry in `places` (resolved, human-readable) |
| `datesOrig` | string? | `dateRange` (when present, e.g. `"1726–1812"`; a `title:` prefix is stripped) |
| `recordTypeOrig` | string? | `recordType` (when present and not an opaque `concept-id:` value; a `title:` prefix is stripped) |
| `recordTypeConceptId` | number? | `recordTypeConceptId` when `recordType` is absent — what [record-type filtering](#record-type-filtering) matches on |
| `fromdateString` | string? | `dateRange` when `datesOrig` is absent |
| `todateString` | string? | `dateRange` when `datesOrig` is absent |

Coverage fields **consumed**: `place`, `datesOrig`, `recordTypeOrig`,
`recordTypeConceptId`, and `fromdateString`/`todateString` (their leading years
derive `dateRange` when `datesOrig` is absent).

Coverage fields intentionally **ignored**: `placeRepId`,
`placeRepIdHierarchy`, `placeCoordinates`, `placeOrig`,
`placeRelevance`, `recordTypeConceptIdHierarchy`, `lifeEventIds`,
`fromDate`/`toDate` (superseded by the string forms — see
[Output](#output)), `citationString`, `source`.

---

## Child counts (inline)

The group-search request sends `returnChildCounts: true`, and the search
response returns the child counts **inline on each group** — there is **no
per-group sub-fetch**. Each group carries:

| API field | Meaning |
|-----------|---------|
| `childCount` | Images in the group **this user can view**: 0 on a volume whose images are refused, though they exist (see [Which volumes this user can view](#which-volumes-this-user-can-view)) |
| `indexedChildCount` | Images indexed into structured records |
| `noIndexableDataChildCount` | Images with no indexable data (blanks, covers, etc.) |

The tool derives:

- **`imageCount`** ← `childCount`
- **`imagesViewable: false`** when `childCount` is 0; absent otherwise
- **`recordSearchablePercent`** ← `round( indexedChildCount / (childCount − noIndexableDataChildCount) × 100 )`

The denominator excludes non-indexable images so the percent reflects
the fraction of *indexable* images that have actually been indexed.

**Edge cases:**
- If the denominator (`childCount − noIndexableDataChildCount`) is `≤ 0`,
  set `recordSearchablePercent` to `null`.
- If a group omits the count fields entirely, set both `imageCount` and
  `recordSearchablePercent` to `null` for that group.

---

## Full-text searchability sub-fetch

To set `fulltextSearchable`, the tool batches the page's `groupName`
values (≤ 100 per call) into:

```
GET https://sg30p0.familysearch.org/service/search/fulltext/search/groupNumber?ids=8583524,007621224_005_M99P-2TQ,...
```

The response is the **sublist of ids that are full-text searchable**:

```json
{ "ids": ["8583524", "005876561"] }
```

Mapping:

- Build a `Set` from the returned `ids`.
- For each group, `fulltextSearchable = set.has(group.groupName)`
  (`true` if echoed back, `false` if not).
- The call is **retried up to 3 times** on failure. If it still fails,
  set `fulltextSearchable` to `null` (unknown) for every group in the
  batch — **not** `false` (absence-from-results means "not searchable";
  a failed call means "we could not determine it").

The endpoint accepts full `groupName`s, including split-group forms
(e.g., `7710186_001_M995-YTF` appears in the example `ids`), so matching
on the full `groupName` is exact — no prefix fallback is needed.

---

## Output

**Top-level:**

| Field | Type | Description |
|-------|------|-------------|
| `query` | object | Echo of input (`standardPlace`, `startYear?`, `endYear?`, `recordTypeGroups?`, `titleContains?`) plus the effective `pageSize`, always present, so a follow-up page can repeat it |
| `totalResults` | number | `totalCount` from the API (across all pages) — unaffected by `omitSearchable`. With `titleContains`, the number of volumes whose title matched |
| `titleSearch` | object? | Present only with `titleContains`: `volumesMatched`, the volumes the place, years and groups match, and `volumesRead`, how many of them had their titles read. Fewer read than matched means the rest were past the read limit |
| `titleMatchesLeftOut` | number? | Present only with `titleContains`, when title matches remain after this page |
| `alsoSearched` | string[]? | Present only when the place's town is also filed under other FamilySearch places: their full names, every representation, searched in the same request; a district kept by its full name has its Places type after it in parentheses ("Ormskirk, Lancashire, England, United Kingdom (Civil Registration District)"). See [The same town's other places](#the-same-towns-other-places) |
| `nextPageToken` | string? | Present only when more pages remain; pass back as `pageToken` |
| `results` | VolumeGroup[] | The matched image groups (this page), minus any `omitSearchable` moved to `searchableOmitted` |
| `searchableOmitted` | string[]? | Present only when `omitSearchable` was set. See [Omitting already-searchable volumes](#omitting-already-searchable-volumes) |
| `otherItemsOnFilm` | OtherFilmItem[]? | Present only when some: items of this page's films that the page did not return, in film order, at most 10 a page. See [Other items on the film](#other-items-on-the-film) |
| `otherItemsOnFilmLeftOut` | number? | Present only when above 0: groups on this page's films past that limit, not read |
| `otherItemsOnFilmUnchecked` | string[]? | Present only when some: one line per film whose groups could not be listed (`<film>: its groups could not be listed (<why>)`) or whose group descriptions failed other than with a 403 (`<film>: these groups could not be read: <groupId> (<why>), …`), one counting the films past the page's first 6 (`<n> more films on this page were not listed.`), and one when FamilySearch's request budget ran out while reading |

**Each `VolumeGroup`:**

| Field | Type | Description |
|-------|------|-------------|
| `imageGroupNumber` | string | The group's `groupName` (e.g., `"004452257"` or `"007621224_005_M99P-2TQ"`). Pass to `image_search` to list its images, to `fulltext_search` (as its `imageGroupNumber`) to search this volume's text, or to `record_search`'s `imageGroupNumber` filter — all three accept the split form, which is why no separate bare-number prefix is returned. |
| `imageCount` | number \| null | Images in the group this user can view (`childCount`); `null` if counts couldn't be fetched. |
| `imagesViewable` | `false`? | Present only when this user cannot view the volume's images online (`imageCount` 0). The volume is kept, not dropped: it is possibly viewable at a FamilySearch Center or an affiliate library. Absent on every other volume. See [Which volumes this user can view](#which-volumes-this-user-can-view). |
| `recordSearchablePercent` | number \| null | Percent of indexable images that are indexed into searchable records; `null` if not computable or counts couldn't be fetched. |
| `fulltextSearchable` | boolean \| null | `true`/`false` from the full-text endpoint; `null` if the check failed. |
| `title` | string? | Human-readable title, when present. |
| `volumes` | string[]? | Volume identifiers (e.g., `["Libro 9"]`), when present. |
| `languages` | string[] | Language codes (e.g., `["en", "la"]`); `[]` when absent. |
| `coverages` | SimplifiedCoverage[] | What this volume covers, one row per distinct date range and record type (see [Merging coverage rows](#merging-coverage-rows)). |
| `coverageCount` | number? | Present only when the [answer-size budget](#answer-size) shortened `coverages`: the number of rows before shortening. Absent on every volume of an answer that fit. |

**Each `OtherFilmItem`:**

| Field | Type | Description |
|-------|------|-------------|
| `imageGroupNumber` | string | The item's `groupName` (`<film>_<nnn>_<groupId>`), usable as a volume's is |
| `coverages` | SimplifiedCoverage[] | The item's coverage, mapped and merged as a volume's, at most 3 rows |
| `coverageCount` | number? | Present only when `coverages` was cut to 3: the number of merged rows |

**Each `SimplifiedCoverage`:**

| Field | Type | Description |
|-------|------|-------------|
| `places` | string[] | Every human-readable place (e.g., `"Edensor, Derbyshire, England, United Kingdom"`) whose upstream row shares this row's date range and record type, in first-seen order, without duplicates. `[]` when no upstream row named a place. |
| `dateRange` | string? | Human-readable date range (from `datesOrig`, e.g., `"1726–1812"`), when present. A `^title:` prefix is stripped and the value kept, as on `recordType`. Omitted if nothing remains after stripping. |
| `recordType` | string? | Record type (from `recordTypeOrig`, e.g., `"Burial Records"`), when present. Omitted when the API returns an opaque internal id (a value matching `^concept-id:`). A `^title:` prefix is **stripped and the value kept** — that prefix marks provenance (the type came from the volume's title rather than the concept taxonomy), not a placeholder, so `"title:Taxation"` surfaces as `"Taxation"`. Omitted if nothing remains after stripping. |
| `recordTypeConceptId` | number? | The concept id behind the record type (from `recordTypeConceptId`), **only when `recordType` is absent** — the API sent no display name, or only an opaque `concept-id:` placeholder. The id is constant across locales and is what [record-type filtering](#record-type-filtering) matches on, so it is how a consumer identifies a type it cannot read the name of. |

**Why `dateRange` falls back to the structured pair.**
`datesOrig` is display text and is **absent more often than the structured pair**:
over 4 pages per place, window 1500–1950, Wayne, Ohio has `datesOrig` on 335 of
463 coverages while `fromdateString`/`todateString` are present on **462**. Emitting
only `datesOrig` therefore drops a date the API supplied on ~27% of Wayne's rows.
`datesOrig` is also inconsistent (`"1882–1896"` with an en-dash beside
`"1870-1880"` with a hyphen, in one place) and carries the `title:` prefix, which
the pair never does — 0 occurrences in 2161 coverages.

So `dateRange` keeps the archival display string when there is one, and is
**derived from the pair when `datesOrig` is absent** — `"1683-1700"`, `"from 1870"`
when only the start year is present, and `"until 1812"` when only the end year is.

**The pair itself is not emitted.** `startYear`/`endYear` were once returned on every
row, alongside a `dateRange` that already carried the span; nothing
read them, and on the oversized pages they were a third of the answer.
`dateRange` is the only date on a row, which is why a one-sided span names its
open side: a bare `"1870"` would read as that one year.

Note the raw `fromDate`/`toDate` are epoch **milliseconds, negative before 1970**
(`-8899027200000`), so the ISO-shaped `fromdateString`/`todateString` are the
fields to parse.

**Reuse: match `collections_search`, do not invent a second format.**
`src/tools/collections-search.ts` already derives a display range from a
`startYear`/`endYear` pair — `` `${startYear}-${endYear}` `` when both are
present, the bare start year when only one is. `dateRange`'s fallback must produce
the same shape for a two-sided span, so the two tools do not describe it
differently. A one-sided span is the exception: `collections_search` also returns
`startYear`/`endYear`, which say which side is open, and this tool no longer does,
so here the open side is spelled out. Those
fields are also already typed `startYear?: number` / `endYear?: number` on
`FSSearchMetadata` (`src/types/collection.ts`), which is the naming and type this
spec follows.

**Year extraction: take the leading four digits; do not route through the
genealogical date helpers.** `earliestYear` / `latestYear`
(`src/utils/date-helpers.ts`) parse the repo's *standardized* date strings —
`"11 Sep 1718"`, `"Bet 1870 and 1880"` — and return `null` for every ISO form.
Verified live:

```
"1683-01-01T00:00:00"     -> null
"1700-12-31T23:59:59.999" -> null
"1683-01-01"              -> null
"1683"                    -> 1683
"11 Sep 1718"             -> 1718
```

So they cannot be reused here, and **widening them to accept ISO is deliberately
out of scope**: they are shared by the timeline, conflict and warning paths, and a
change to their parsing surface risks those for no benefit to this tool. Extract
the year locally instead, and treat a value that does not begin with four digits
as absent rather than guessing.

### Merging coverage rows

Upstream rows that differ only by place are merged into one row whose `places`
lists them all. Statewide series repeat one date range and record type across
dozens of towns — Freeborn, Minnesota's seven muster-roll volumes carry 31–48 rows
each — and that repetition was most of an oversized page.

- **Key:** `(dateRange, recordType)` when the row has a `recordType`; otherwise
  `(dateRange, recordTypeConceptId)`. An en-dash, an em-dash or a spaced hyphen in
  `dateRange` keys as a bare hyphen, since `datesOrig` and the fallback write one
  span several ways; the first-seen text
  is what the row shows. Keying on the visible text means two rows
  that print the same are always one row, even when their concept ids differ.
- **Order:** rows in first-seen order; places within a row in first-seen order,
  each once.
- **Lossless:** every `(place, dateRange, recordType)` triple upstream sent is
  still in the answer — unless the [answer-size budget](#answer-size) shortened the
  volume, which it marks with `coverageCount`.

### Output example

```json
{
  "query": {
    "standardPlace": "Edensor, Derbyshire, England, United Kingdom",
    "startYear": 1730,
    "endYear": 1810,
    "pageSize": 50
  },
  "totalResults": 6,
  "results": [
    {
      "imageGroupNumber": "004452257",
      "imageCount": 412,
      "recordSearchablePercent": 89,
      "fulltextSearchable": false,
      "languages": ["en", "la"],
      "coverages": [
        {
          "places": ["Edensor, Derbyshire, England, United Kingdom"],
          "dateRange": "1726–1812",
          "recordType": "Burial Records"
        }
      ]
    }
  ]
}
```

---

## Tool schema

```typescript
{
  name: "volume_search",
  description:
    "Search FamilySearch's Records Management Service for image groups — " +
    "digitized volumes of historical documents (microfilm rolls, book scans) — " +
    "covering a place and year range. Provide a standardPlace from place_search and an " +
    "optional year range. For each volume it returns coverage (places, dates, " +
    "record types), how much of the volume is indexed for record_search " +
    "(recordSearchablePercent), and whether it is full-text searchable " +
    "(fulltextSearchable). " +
    "A volume carrying imagesViewable: false (imageCount then reads 0) has no " +
    "images this user can view online; it is possibly viewable at a FamilySearch " +
    "Center or an affiliate library, so do not plan image_search or image_read on it. " +
    "Each coverage row lists every place (`places`) that shares its date range and " +
    "record type. " +
    "A search for a town returns the volumes catalogued at the town, not those " +
    "catalogued at the county, municipality or department above it, and many registers " +
    "are catalogued there: search the place above as well, and read each volume's " +
    "`places` to see where it was catalogued. " +
    "A volume catalogued at a whole country, as many national censuses are, names its " +
    "town or parish only in its title: search the country with titleContains set to " +
    "the town's or parish's name, and only volumes whose title names it are returned. " +
    "titleSearch then says how many volumes were read. " +
    "Results are paginated, 50 volumes a page by default and 10 with summary — " +
    "pass back nextPageToken " +
    "(with the same standardPlace, years, record-type groups and pageSize) as " +
    "pageToken to get the next page. A volume carrying coverageCount had its " +
    "coverages shortened to fit the answer; call again with a smaller pageSize, " +
    "starting from the first page, to see them all. " +
    "Optionally narrow to record-type groups with recordTypeGroups. " +
    "Set omitSearchable to drop already-searchable volumes from results into " +
    "one-line entries in searchableOmitted. " +
    "When the town is also filed under another FamilySearch place, such as an " +
    "earlier jurisdiction (another town-level place within about 2 km that shares a " +
    "name) or a district of the same full name at the same spot, that place is " +
    "searched too and named in alsoSearched. So is the town a " +
    "church's parish stands in, which often holds that parish's registers. " +
    "For the films of this page's volumes, otherItemsOnFilm lists up to 10 of their " +
    "other items that this page did not return, in film order, with the coverage " +
    "FamilySearch gives them; some may be on a later page. otherItemsOnFilmLeftOut " +
    "counts the film groups past that limit, and otherItemsOnFilmUnchecked names films " +
    "whose groups could not all be listed or read. " +
    "A volume's places, dates and record types come from FamilySearch's catalog " +
    "records and can be wrong, so check the volume's first images before relying on " +
    "them. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      standardPlace: {
        type: "string",
        description:
          "Standard place name (the `standardPlace` field from place_search). " +
          "Required. The tool resolves it to a placeId and its place " +
          "representation IDs for the query.",
      },
      startYear: {
        type: "integer",
        description:
          "Earliest year of interest (inclusive), e.g. 1730. Omit for all periods.",
      },
      endYear: {
        type: "integer",
        description:
          "Latest year of interest (inclusive), e.g. 1810. Must be >= startYear. " +
          "Omit for all periods.",
      },
      recordTypeGroups: {
        type: "array",
        items: { type: "string", enum: [...RECORD_TYPE_GROUP_NAMES] },
        description:
          "Restrict to volumes of these record-type groups. Multiple groups are " +
          "OR-ed. Selecting a group also returns the groups nested beneath it — " +
          "'Government' also returns Tax, Prison, Poor Law, Passports and more. " +
          "This filters volumes, not coverages: a matched volume is returned with " +
          "all of its coverage rows, so some will carry other record types and " +
          "years outside the requested range. Omit to search all record types.",
      },
      pageSize: {
        type: "integer",
        minimum: 1,
        maximum: 50,
        description:
          "Volumes per page, 1–50. Defaults to 50, or 10 with summary. Every page " +
          "of one search must use the same pageSize, so the next page sends the " +
          "query.pageSize the previous page echoed.",
      },
      pageToken: {
        type: "string",
        description:
          "Pagination cursor. Pass the nextPageToken from a previous " +
          "response, together with the same standardPlace/startYear/endYear/" +
          "recordTypeGroups/pageSize, to fetch the next page.",
      },
      summary: {
        type: "boolean",
        description:
          "Set true to also get `summary`: every matching volume " +
          "(not just this page) counted by record-type group, with how many are " +
          "browse-only and how many full-text-only, plus an untyped bucket and " +
          "notViewable, how many this user cannot view online. A volume " +
          "counts in every group its " +
          "coverages reach, parents included. First page only — not with pageToken. " +
          "Slower: it reads all matching volumes. If it cannot be computed, the page " +
          "still returns, with `summaryError` saying why.",
      },
      omitSearchable: {
        type: "boolean",
        description:
          "Set true to drop volumes that are already fulltextSearchable or at " +
          "least 50% recordSearchablePercent out of results, replacing each with " +
          "a one-line entry in searchableOmitted: " +
          "`<indexed|full-text> | <recordType> | <dateRange> | <places>`. Runs on " +
          "this page only, so results can be empty while nextPageToken is set. " +
          "totalResults is unaffected. A volume carrying imagesViewable: false " +
          "stays in results.",
      },
      titleContains: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 10,
        description:
          "Return only volumes whose title names one of these words, such as a " +
          "town's or parish's name and its older spellings. Case and accents are " +
          "ignored, and a word of 6 or more letters also matches a title word one " +
          "letter off. The tool reads every volume the place, years and record-type " +
          "groups match, up to 10000, so give a year range " +
          "and recordTypeGroups when searching a country. A page holds up to pageSize " +
          "matches; titleMatchesLeftOut counts those after it, and nextPageToken, sent " +
          "back with the same titleContains, gets them. titleSearch gives volumesMatched " +
          "and volumesRead, and fewer read than matched means some volumes were not " +
          "read. Not with summary.",
      },
    },
    required: ["standardPlace"],
  },
}
```

---

## Authentication

Uses `getValidToken(principal)` from `src/auth/refresh.ts`. Same OAuth flow as
all other authenticated tools. Do not re-implement token plumbing.

---

## Error handling

| Condition | Behavior |
|-----------|----------|
| `standardPlace` not provided | Throw: `"volume_search requires a standardPlace."` |
| `standardPlace` resolves to NOTHING | Throw: `"Could not resolve \"<name>\" to a single place; use place_search to get a standard place name first."` |
| `standardPlace` resolves to SEVERAL distinct places | Throw, naming them: `"\"<name>\" matches more than one place: <candidate>; <candidate>. Pass one of these exactly as listed, including the parenthesised type, as standardPlace, or call place_search to see the full list."` Each candidate is `fullName (type)`, one per distinct placeId, capped at 8 as `record_search` caps its jurisdiction hints — the type qualifier is what separates the real pairs, since Virginia's Franklin County and City of Franklin share a `fullName`. **The parenthesised `(Type)` suffix is the disambiguation grammar**: passing `"Franklin, Virginia, United States (County)"` resolves to the County's placeId. The resolver strips the suffix before searching (so it never reaches FamilySearch) and filters the exact-fullName pool by type. A suffix matching no candidate returns `unresolved`. A bare name without a suffix still returns `ambiguous` — **never auto-pick**: choosing one silently researches the wrong jurisdiction and nothing downstream can tell |
| `startYear` not an integer year | Throw: `"startYear must be an integer year (e.g., 1730)."` |
| `endYear` not an integer year | Throw: `"endYear must be an integer year (e.g., 1810)."` |
| `endYear` < `startYear` | Throw: `"endYear must be greater than or equal to startYear."` |
| `pageSize` not a whole number from 1 to 50 | Throw: `"pageSize must be a whole number from 1 to 50."` — before any request. Covers `0`, `51`, `2.5`, `NaN` and a numeric string (`"50"`), since the server checks argument names, not types |
| Resolved place has no placeRepIds | Throw: `"No place representations found for \"{standardPlace}\"."` |
| `recordTypeGroups` contains an unrecognised name | Throw: `"Unknown record-type group(s): <names>. Valid groups: <list>."` — plural, because the input is an array and several entries can be wrong at once, so one error should let the caller fix them all. Never fall through to an unfiltered or empty search, since the API answers an unrecognised concept id with `totalCount: 0` and status `200`, which is indistinguishable from a genuine absence of records |
| `recordTypeGroups` is not an array | Throw: `"recordTypeGroups must be an array of group names."` The schema's `enum` is advisory — the server checks argument names, not types — so a bare string (`"Tax"`) reaches the handler and would otherwise fail deep inside id expansion with an error naming neither the field nor the fix |
| `recordType`, `record_type` or `recordTypes` supplied instead of `recordTypeGroups` | Refused by the server's unknown-argument guard before the handler runs, naming the offending field and the valid groups. Three sibling tools take a singular `recordType`, so these are the names an LLM reaches for here, and the endpoint ignores unknown request fields silently — see [the warning box](#relationship-to-the-other-record-type-filters--read-before-naming-anything) for the reasoning and the exact guard. Scoped to this field's own spellings: the year inputs have live aliases elsewhere too (`yearFrom`/`yearTo`, `fromYear`/`toYear`), and those, like any other unknown key, get the guard's generic message naming the nearest parameters |
| Not authenticated | Let `getValidToken(principal)` throw its LLM-instruction error |
| Group-search API returns 401 | Throw: `"FamilySearch session not accepted; call the login tool to re-authenticate."` |
| Group-search API returns 403 | Throw: `"FamilySearch volume search API error: 403 Forbidden."` |
| Group-search API returns 409 | Throw: `"FamilySearch volume search API error: 409.{ detail, when the body is non-empty } A pageToken is only valid alongside a byte-identical search and it expires; re-issue this search from the first page with the same standardPlace, year range, recordTypeGroups and pageSize, omitting pageToken."` A 409 can arrive bodyless with an empty `statusText`, which the generic row below rendered as `"409 ."` — a status, a space and a full stop. **Assert no cause**: no 409 on this path is reproducible, so the message says what to do, never why upstream refused. Not added to the retry set either — 409 is not transient, and a blind retry on a possibly-stale cursor can skip or duplicate rows |
| Group-search API other non-OK | Throw: `"FamilySearch volume search API error: {status} {statusText}.{ detail, when the body is non-empty }"` |
| Upstream error body (both rows above) | The `{ detail }` is the JSON body's `message`, else the first line of its `trace`, else the body text, with whitespace collapsed and cut to 200 characters (the 200th an ellipsis). A real 409 body is a JSON error envelope (`timestamp`, `status`, `error`, `trace`, `message`, `path`) of about 10,000 characters, almost all of it the Java stack trace in `trace`; its `error` is just `"Conflict"`, so it is not used |
| Group-search network error | Throw: `"Could not reach FamilySearch volume search API: {cause}."` (`{cause}` from `describeFetchError`, `src/utils/http.ts`) |
| Group missing inline count fields | Set `imageCount` and `recordSearchablePercent` to `null` for that group; continue |
| **Full-text** check fails (after 3 retries) | Set `fulltextSearchable` to `null` for the batch; continue |

The full-text sub-fetch failure is **non-fatal** — a partial result with
`null` signals is more useful than a hard error.

---

## Mapping logic

### Pre-request

1. Validate `standardPlace` (required), the integer years
   (`startYear`/`endYear`, with `endYear` ≥ `startYear`) and `pageSize` (a whole
   number from 1 to 50, when present).
2. Resolve `standardPlace` → `placeId` via `standardPlaceToPlaceId`,
   then `placeId` → `placeRepIds` via `placeIdToRepIds` (both anonymous),
   then add the representation ids of `sameSitePlaces(placeId)` (anonymous too)
   on the first page, or the ones the `pageToken` carries on a later page.
3. If `recordTypeGroups` is present and non-empty, map each name through the
   group table to its **anchor, plus the strays of that group and of every
   group nested beneath it**, union the ids, and set
   `coverage.recordTypeConceptIds`. An unrecognised name throws (see
   [Error handling](#error-handling)); an empty array is treated as no filter,
   matching the API.

   **A descendant's strays must be sent, or a parent returns less than its own
   child.** Containment reaches every descendant *anchor*, so those stay out of
   the array. A stray is by definition an id containment cannot reach, and it is
   unreachable from the parent for exactly the same reason it is unreachable from
   its own anchor. Sending only the selected group's own strays would mean
   `Death` returns obituaries while `Vital` — which the group table says includes
   `Death` — does not, a gap of 110,231 volumes measured 2026-08-19 — the
   volumes `Vital` gains, slightly below the stray's own 111,577 total because
   some obituary volumes also carry a type inside `Vital`. The same
   holds for `Legal` against `Court`, `Government` against `Tax`, `Prison`,
   `Passports` and `Government Pensions`, and `ID documents` against `Passports`.
   This is the failure mode described under [Strays](#strays), reached from the
   other direction: no error, no empty result, just fewer volumes than the tool
   description promises the model. At its worst it is not "fewer" but *none*: at
   Bayern, `ID documents` without the union returns **0** against `Passports`' 89.
   Reproduce every figure in this paragraph with section `union`, and measure
   **without** a date window — one suppresses the coverage rows whose dates do not
   parse, which is most of a stray's, and understates `Vital`'s gain as 7,121.
4. Derive the RMS wire dates from the integer years
   (`fromDateString = "${startYear}-01-01"`,
   `toDateString = "${endYear}-12-31"`) and build the group-search body
   (fixed fields + coverage + optional `nextPageToken`).

### Group search → full-text

1. PUT the group search (`returnChildCounts: true`); read `groups`,
   `totalCount`, `numberReturned`, `nextPageToken`. Child counts arrive
   **inline** on each group — no per-group fetch.
2. In one or more batches of ≤ 100 `groupName`s (3 retries): fetch the
   full-text-searchable set.
3. Then list the [other items on the page's films](#other-items-on-the-film),
   from every volume on the page, before `omitSearchable` runs.

### Per-group mapping

For each group in `response.groups`:

1. `imageGroupNumber` ← `group.groupName`
2. `imageCount` ← `childCount` (or `null`); `imagesViewable: false` when it is 0
3. `recordSearchablePercent` ← computed (or `null`)
4. `fulltextSearchable` ← membership in the full-text set (or `null`)
5. `title` ← `group.title` (when present)
6. `volumes` ← `group.volumes` (when present)
7. `languages` ← `group.languages ?? []`
8. Map each `group.coverages` entry to a row:
   - `place` ← `coverage.place`
   - `dateRange` ← `coverage.datesOrig` (when present), with a leading
     `^title:\s*` stripped and the result trimmed; omitted when the
     result is empty
   - `recordType` ← `coverage.recordTypeOrig`, when present and not matching
     `^concept-id:`, with a leading `^title:\s*` stripped and the result
     trimmed; omitted when the result is empty
   - `recordTypeConceptId` ← `coverage.recordTypeConceptId` (when present)
   - when `dateRange` is still empty, it is derived from the leading years of
     `coverage.fromdateString` / `coverage.todateString`:
     `` `${startYear}-${endYear}` ``, matching `collections_search` exactly —
     including when the years are equal, so `"1683-1683"` — `` `from ${startYear}` ``
     when only the start year is present, and `` `until ${endYear}` `` when only
     the end year is
9. `coverages` ← those rows [merged](#merging-coverage-rows); a merged row carries
   `recordTypeConceptId` only when it has no `recordType`

### Answer size

After every group is mapped, the whole answer is serialized compactly — as the
server sends it — and measured against `RESULT_CHAR_BUDGET` (40,000 characters).
Over the budget, `coverages` are cut to the first 20 rows, then 10, 5, 3 and 1.
Within each cap the longest lists are cut first, one volume at a time, stopping
as soon as the answer fits, so one oversized volume does not cost its neighbours
rows they had room for; every volume that was cut gets `coverageCount`. Volumes are never dropped: the upstream cursor has already moved
past them, so a dropped volume could not be reached by any later page. If even a
cap of 1 does not fit, that most-shortened answer is returned.

Why 40,000: over 50,000 characters Claude Code saves a tool result to a file and
hands the model a preview, and a file that large cannot be `Read`, so the volumes
past the preview are silently lost. The margin absorbs the envelope
the server wraps the answer in.

Measured on the hosted feedback bundles of 2026-10-05 to 2026-10-19, where 10 of
33 calls overflowed at the old fixed page of 100:

| Call | Volumes | Before | After merging, page 50 | After merging, page 100 |
|---|---|---|---|---|
| Freeborn, Minnesota 1870–1900 | 100 | 99,517 | 36,939 | 51,117 (budget cuts to 3 rows/volume) |
| Pulaski, Kentucky 1820–1900 | 91 | 64,888 | 25,711 | 36,478 |
| Darwen, Lancashire 1770–1830 | 34 | 49,936 | 27,373 | 27,373 |
| Neidenburg, East Prussia 1915–1930 | 87 | 43,140 | 19,684 | 30,775 |

Those four fit at the default page of 50 by merging alone, but the budget does
fire there: of 43 hosted answers at the default page from 2026-10-29 to
2026-11-08, 5 were shortened, with `coverageCount` on 15–42 volumes.

The page maximum is 50 so that the last cap fits on every measured page: at one row per volume
the densest hosted page measured averages 454 characters a volume, about 23,000
characters at 50 volumes and 45,000 at 100.

A page size alone could not have fixed Freeborn: its first seven volumes are
statewide muster rolls of ~5,400 characters each, and only 12 volumes fit in 40,000 unmerged. The
Freeborn page is pinned as `tests/fixtures/volume-search/freeborn-1870-1900.json`.

### Omitting already-searchable volumes

`omitSearchable: true` runs **after** mapping and **before** the answer-size
budget above, so its lines count toward `RESULT_CHAR_BUDGET` — measure the
whole answer, lines included; the budget's `COVERAGE_CAPS` shortening still
only ever cuts `coverages` on a volume still in `results`.

A volume is omitted when either *known* signal qualifies: `fulltextSearchable
=== true`, or `recordSearchablePercent >= 50`. A `null` keeps a volume only
when *no* known signal qualifies it — a volume at 95% `recordSearchablePercent`
with `fulltextSearchable: null` is still omitted. The other reading (any
`null` keeps the volume) would disable the filter on every page where the
full-text sub-fetch fails, since that sets `fulltextSearchable: null` on every
volume in the batch (see [the full-text sub-fetch](#full-text-searchability-sub-fetch)).

A volume carrying `imagesViewable: false` is never omitted: it stays in `results`, so its mark reaches the caller even when it is full-text searchable.

A volume that clears the bar is dropped from `results` and replaced by one
line per distinct `<indexed|full-text> | <recordType> | <dateRange> |
<places>` in `searchableOmitted` — distinct across the whole page, so two
volumes that print identically collapse to one line, exactly as
[merging coverage rows](#merging-coverage-rows) collapses places that share a
date range and record type. A volume at or above 50%
`recordSearchablePercent` is labelled `indexed` regardless of its
`fulltextSearchable` value — search-images routes an indexed volume to
`record_search` first; everything else that clears the bar is `full-text`.
`recordType` falls back to `concept-id:<recordTypeConceptId>` in that slot
exactly as a `SimplifiedCoverage` row does, so two different untyped sets do
not collapse into one line. `places` are joined with `; ` rather than `, `,
since a place name is itself comma-separated. A volume with no coverage rows
still contributes one line (with its three other slots empty), so it is not
silently dropped from the answer.

`searchableOmitted` is always an array (possibly empty) when the flag was
set, never absent, so a caller can treat "both `results` and
`searchableOmitted` are empty, with no `nextPageToken`" as the one true nil —
see [Pagination](#pagination). `totalResults` is upstream's count and is
unaffected; the filter runs on this page's already-fetched volumes only.
`summary` ignores the flag entirely: the rollup counts every matching volume
regardless, since a place survey needs the true count of what exists, not what
this page chose to summarize.

### The same town's other places

FamilySearch can file one town under two placeIds: once under its present
jurisdiction and once under an earlier one. A search of one placeId's
representations never reaches the volumes filed under the other.
Measured 2026-12-10: "Bojnice, Prievidza, Slovakia" is placeId 4280589,
with representations for Czechoslovakia and Slovakia only. Its pre-1918 volumes,
including item 3 of film 005219332 (baptisms 1877–1900) and two items of film
005219330, are filed under "Bajmócz, Nyitra, Hungary", placeId 6444417, about
0.4 km away. Neither `placeIdToRepIds` nor `placeSearchNames` crosses from one
to the other.

`sameSitePlaces(placeId)` in `src/utils/place-resolver.ts` finds them:

1. Read the place's representations (`placeReps`, cached, the same read
   `placeIdToRepIds` makes) and take their names, once each by folded form.
   The first 6 are searched (`searchPlace` through the resolver's cached
   search), at once.
2. The place's position and type come from its own hit in those searches, or
   from its first representation's description when no search returned it. A
   place that is neither town-level nor a church, or has no position, gets
   nothing added. A church is a church's parish: Anglican Parish, Catholic
   Parish, Lutheran Parish or Protestant Parish, the four types in
   FamilySearch's `places/types` list that end in " Parish". A plain Parish is
   a jurisdiction and is left out, and so is Place of Worship, a single
   building.
3. A hit is a candidate when it is another placeId, has a position, is
   town-level or has a full name that is one of the place's own (folded), is
   not inside or above the place by full name (one full name ending in `, `
   plus the other), and lies within 2 km, unrounded (`haversineKm`,
   `src/utils/geo.ts`). Town-level is `SETTLEMENT_TYPES` (City, Town, Village,
   Hamlet, Populated Place, …) plus Municipality. A hit of another type with
   the place's own full name is a district named for the town, such as a civil
   registration district or a poor law union, and parish registers are
   sometimes catalogued under it. Measured 2026-12-22: "Ormskirk, Lancashire,
   England, United Kingdom" (placeId 6140438, Town) has no volumes for
   1795–1815; the parish registers PR 2886/24 and PR 2886/1/8 (baptisms
   1794–1812) are filed under the place of the same full name typed Civil
   Registration District (placeId 6256026), about 0.5 km away. The place's own
   full names here include those of every town-level hit within 2 km that has
   one of the place's names, unless both it and the place are valid today and
   the place is not a church, so a neighbouring town that still exists lends
   none. The earlier town "Ormskirk, Lancashire, England" (placeId 3482113, to
   1801), whose own full name has no ", United Kingdom", reaches the same
   district through the present town's. A placeId counts as town-level when
   any of its hits that pass these tests is, so a place returned once as a
   Borough and once as a Town gets the same answer in either order.
4. A candidate is kept only when every one of its representations has an end
   date, so it is not valid today, and one of its representations' names is
   one of the place's (folded). A neighbouring town that still exists, across a
   border or not, is left out. For a church the first test is dropped: its
   registers are often filed under the town at the same spot, which is valid
   today. Measured 2026-12-17: "Saint-Cyprien, Napierville, Napierville, Quebec,
   Canada" (placeId 10394267, Catholic Parish) has no volumes for 1879; the
   parish register on film 005463938 is filed under "Saint-Cyprien-de-Napierville,
   Les Jardins-de-Napierville, Quebec, Canada" (placeId 6305202, City), about
   0.01 km away, whose representations include "Saint-Cyprien, Napierville,
   Quebec, Canada". The first test is also dropped for a district named for
   the town: Ormskirk's civil registration district is valid today (+1837/).
   The kept places are ordered town-level first, then by placeId, and the
   first 3 taken, so a district never displaces an earlier town and the answer
   does not depend on the order the searches returned them in.

The answer's `alsoSearched` lists the kept places' full names. A place kept
by its full name, not as a town, carries its Places type (`SameSitePlace.type`),
and its names are followed by that type in parentheses: the earlier town's
answer would otherwise name the present town's full name, which shares the
district's, though the present town was not searched. A failed
lookup adds nothing and never fails the search; only a spent FamilySearch
budget is rethrown, as by every resolver function.

What it does not do: a town renamed with no name in common, whose earlier
place lies more than 2 km off, or whose earlier place has a representation
still valid today, is not found. Bojnice's earlier place shares
"Bojnice" as a listed name; the farm and hamlets under Bojnice, and a Bojnice in
Prussia, are dropped by type, by full name and by distance.

### Other items on the film

A film split into items lists them as its group's children, and FamilySearch
describes each item on its own. When an item's place, dates or record type are
wrong, no place search returns it. Measured 2026-12-10, film 005219332:

| Item | Place on FamilySearch's record | Dates | Record type | What the images hold |
|---|---|---|---|---|
| 001 | Komárom, Komárom, Hungary | 1866-1868 | concept 127577 | marriages 1866–1876 and an index |
| 002 | Komárno, Slovakia (the district) | 1834-1876 | Death Registers | deaths 1834–1876 |
| 003 | Bajmócz, Nyitra, Hungary | 1877–1900 | concept 114490 | baptisms 1877–1900 |
| 004 | Bojnice, Prievidza, Slovakia | 1834-1876 | Zoznam úmrtí | marriages 1877–1912 |

A search of Bojnice returned item 4 alone; items 1 and 2 are reachable only
through the film. So for every volume on the page whose name is a split item
(`<film>_<nnn>_<groupId>`), `otherItemsOnFilms` in `src/utils/film-items.ts`:

1. Lists the page's first 6 films once each, in page order, in one round of
   calls: `GET /group/<film>/apid`, then `GET /group/<apid>/children` (`fetchFilmGroupIds` in
   `src/utils/image-group.ts`, the same listing `image_search` makes). The
   rest are counted in one `otherItemsOnFilmUnchecked` line, `<n> more films on
   this page were not listed.` Listing every film of a 50-volume page would
   spend the whole deadline before any description was read.
2. Takes the film's groups the page did not return, in film order, films in
   page order. A group on the page is never listed, whichever of its film's
   volumes brought the film in, and `omitSearchable` does not change which
   volumes count as on the page.
3. Reads each one's description (`GET /group/<groupId>`, six at a time, 10 s
   each) and keeps those whose `groupName` begins `<film>_`, mapping their
   coverages as a volume's are and cutting them to 3 rows with
   `coverageCount`. A 403 is skipped: a restricted group, or one that is not
   an image item (film 005219332's four `MMFY-…` groups), cannot be described.
4. Stops at 10 items, at 20 descriptions read, or at 15 s from the first
   listing call, whichever comes first. Each request gets 10 s or what is left
   of the 15 s, and none is started with less than 1 s left. Every result of a
   batch is used, so a failure read beside the item that reached 10 is still
   reported. `otherItemsOnFilmLeftOut` counts the groups not reached, items read
   past the 10th, and reads cut off by the deadline or the budget.
5. Never fails the page. A film whose groups cannot be listed, or a group whose
   description fails other than with a 403, is named in
   `otherItemsOnFilmUnchecked`. A spent FamilySearch budget is treated the same
   way: the page has already been fetched and is worth more than the extra. Once
   the budget refuses a call, no description is read; a refusal while reading
   adds one line, `FamilySearch's request budget ran out before every film group
   was read.`, rather than one per group.

`locality_survey` calls `volumeSearch` with `{ otherItems: false }`, so its
volume levels make none of these calls: it reports counts, and would show none
of the items.

The items are listed as FamilySearch describes them, so they carry the same
wrong labels; the description's warning that a volume's places, dates and record
types can be wrong applies to them too. An item listed here may also be on a
later page of the same search.

Cost: two calls for each of the page's first 6 split films and at most 20
descriptions, within 15 s. A page with no split items costs nothing extra. Measured 2026-12-10, a
cold search of Bojnice went from 4 FamilySearch requests and 3.0 s to 18–31
requests and 13–33 s, the spread FamilySearch's own response times that day:
3.6–4.4 s finding the other place and 9.4–11.7 s for the film items, which the
deadline holds to 15 s. A later page does not look the other place up again.

---

### Volumes named only in their title

A national census is often catalogued at the country alone: the volume's
coverage names only the country, and its town or parish appears only in its
title. A search of the town finds none of them, and a search of the country
returns thousands. Measured 2026-12-17 (`dev/probe-volume-title-place.ts`):
"Norway", 1910, `recordTypeGroups: ["Census"]` matches 2,185 volumes, every
coverage at placeRepId 40 ("Norway") and every volume titled. The Nedstrand
volume, 122925348, is titled "Nerstrand, Norge, Folketelling", and
`volume_search` for "Nedstrand, Rogaland, Norway (Division)" or "(Place of
Worship)" returns 0 volumes. FamilySearch's names for Nedstrand do not include
"Nerstrand", so the place's own names cannot find it.

Upstream has no title filter, so with `titleContains` the tool:

1. Reads every volume the search matches with `fetchAllGroups`
   (`src/utils/volume-rollup.ts`), the reader `summary` uses: 1,000 a page, at
   most 10 pages. Reading the 2,185 took about 9 s.
2. Keeps the volumes whose title matches (`titleMatches`,
   `src/utils/title-match.ts`): case and accents are ignored and ø, æ, œ, ß, đ,
   ð, ł, þ and ı fold to plain letters. A term with a space must appear as
   written. A one-word term matches inside the title, or, at 6 letters or more,
   a title word within one insertion, deletion or substitution, which is how
   "Nedstrand" finds "Nerstrand" and "Tysvær" finds "Tysvar".
3. Sorts the matches by group number, so a later page's offset lands in the
   same list whatever order upstream returns on that read, and returns the
   slice at the page's offset, `pageSize` long.
   `totalResults` is the number of matches, `titleSearch` says how many volumes
   matched and were read, and `titleMatchesLeftOut` counts the matches after
   the page. When some remain, `nextPageToken` is a `vt1.` token holding the next
   offset and the other places page 1 searched; a later page reads every title
   again. A `vt1.` token is refused without `titleContains`, and any other token
   with it.

`summary` is refused with `titleContains`: it would count every volume, not the
matches. On the same 2,185 volumes, "Hjelmeland" and "Tysvær" each matched one
volume, "Bergen" 64, all titled Bergen, and "Ombo" none.

## Pagination

The API paginates with an opaque cursor. Constraints (from the API
docs):

- `nextPageToken` is **only valid with the exact same searchSpec** — the
  tool must rebuild a byte-for-byte identical body and append the token.
  Therefore the caller passes `pageToken` **together with the same
  `standardPlace`/`startYear`/`endYear`/`recordTypeGroups`/`pageSize`** — the
  filter and the page size are part of the body, so omitting the filter on the
  follow-up call would silently widen the search mid-pagination. The year → ISO date derivation
  (`"${startYear}-01-01"` / `"${endYear}-12-31"`) is deterministic, so the
  same years always produce the same `fromDateString`/`toDateString` and
  hence the same body.
- The token is a client-side cursor with a **~9-day TTL** (the database
  is repaired every 9 days); stale tokens may skip or duplicate rows. A
  rejected cursor surfaces as a 409, and the error text names this recovery —
  re-issue page 1 with the identical `standardPlace`, years,
  `recordTypeGroups` and `pageSize`, omitting `pageToken`.

> **`standardPlace` re-resolution caveat (since the input is now a name, not a
> placeId).** Each page re-resolves `standardPlace` → `placeId` → `placeRepIds`
> to rebuild the coverage body. Within one server process this is deterministic
> (the resolver's in-process caches memoize the lookups), so pagination is
> byte-stable for the lifetime of a session. The only way the rebuilt body can
> differ from the token-minting body is if the **process restarts** between
> pages *and* the underlying FamilySearch place data shifts within the same
> 9-day window — a rare edge. Because `standardPlace` is a canonical
> fully-qualified name, resolution is exact-match and stable in practice; if a
> stale cursor is ever rejected, the caller simply re-issues page 1.
>
> The [same town's other places](#the-same-towns-other-places) are part of the
> body too, and are looked up on the first page only. When the first page added
> any, the tool's `nextPageToken` is `vs1.` followed by base64url JSON holding
> upstream's token and those places' representation ids and full names; a later
> page unwraps it, sends the same ids and names the same `alsoSearched`, and
> wraps upstream's next token again. With none added, the tool passes upstream's
> token through unchanged. So a lookup that fails on one page and not on another
> cannot change the body. A `pageToken` beginning `vs1.` that does not decode is
> refused before any request: `"pageToken is not one this tool returned;
> re-issue this search from the first page, omitting pageToken."`

The tool returns **one page per call** — `pageSize` groups, 50 by default (10 with
`summary`) and at most 50 — plus `nextPageToken` when more remain (see
[Answer size](#answer-size)). It does **not** auto-aggregate all
pages — that would walk every page (and full-text batch) for what is
usually just a scoping question. `totalResults` tells the caller how many
groups exist in total.

With `omitSearchable`, `results` can be `[]` on a page that still carries
`nextPageToken` — every volume this page fetched was already searchable, and
more pages remain. A caller must check `results`, `searchableOmitted` **and**
`nextPageToken` together before concluding nothing is left to browse: an empty
`results` with a `nextPageToken` present is "page again," not "nothing here."

---

## Summary (record-type rollup)

`summary: true` is the one exception to "no auto-aggregation": a place survey
(locality-guide) needs to say how many volumes of each kind exist, and a page
cannot. On 2026-10-22, hosted locality-guide surveys matched a median of 24–81
volumes, a 90th percentile of 700–1,000 and a maximum of 4,261, so a 10-row
volume list would have been complete in about 1 survey in 7. The counts are
always complete, so with `summary` the page defaults to 10 volumes, a sample
beside them. `summary` is refused with `pageToken`, so a later page defaults to
50 and must send the `query.pageSize` the previous page echoed to match the
token. research-plan's calls are not
narrow — hosted ones from 2026-10-15 to 2026-11-08 matched up to 8,276 volumes,
and three answers reached about 39,000 characters — but it rarely asks for
`summary`.

**Output** — `summary` beside the usual page:

| Field | Type | Meaning |
|-------|------|---------|
| `totalVolumes` | integer | Upstream `totalCount` for the search. |
| `complete` | boolean | False when the volumes exceeded the rollup's cap (10 pages of 1,000) or fewer came back than upstream counted. |
| `notViewable` | integer | Volumes read whose images this user cannot view online (`childCount` 0). |
| `byRecordType` | `{ group, volumes, browseOnly, fulltextOnly }[]` | One row per [record-type group](#the-group-vocabulary) with at least one volume, in vocabulary order. |
| `untyped` | `{ volumes, browseOnly, fulltextOnly }` | Volumes whose coverages reach no group. |

A volume counts in **every** group its coverages reach, ancestors included (a
Baptism volume is also Religious), exactly as a `recordTypeGroups: [group]`
filter would return it: a coverage is in a group when its
`recordTypeConceptIdHierarchy` (or, absent that, its `recordTypeConceptId`)
contains an id from `conceptIdsForGroups([group])`. Buckets can therefore sum
past `totalVolumes`.

A volume with no indexed images (`indexedChildCount` 0 or absent) counts in
`fulltextOnly` when the full-text endpoint lists it (reachable by
`fulltext_search`, so research-plan routes it there) and in `browseOnly` when it
does not (image by image). An indexed volume counts in neither. Both are `null`,
not 0, when any full-text batch failed: unknown is not "none".

`notViewable` is counted from the same volumes, with no extra call. It overlaps
the buckets rather than splitting them: an unviewable volume with no indexed
images still counts in `browseOnly` or `fulltextOnly`, though it cannot be browsed
online. When `complete` is false it counts only the volumes read.

**How it fetches.** The rollup runs beside the page call, with its own body:
the same search at `pageSize: 1000` (upstream answers 400 above that; probed
2026-10-22) and no `nextPageToken`. If more remain it fetches pages 2..n in
parallel by the undocumented 1-based `pageNumber`, which matched the token pages
exactly on Kings, New York 1890–1910 (3,919 groups, no overlap between pages 1
and 2). If those pages come back short or duplicated, it re-walks by
`nextPageToken`, slower but exact. The API has no facet or per-type count
parameter. Full-text status is checked only for volumes with no indexed images,
in parallel batches of 100 (the endpoint fails on 1,000 names); at about 6 s per
batch it is the slow step.

**Cost.** Measured live 2026-10-22: Freeborn, Minnesota 1870–1900 (163 volumes)
21 s; Kings, New York 1890–1910 (3,919 volumes) 40 s on one run and a 30 s
body-read timeout on a 1,000-group page on another.

**Failure.** The summary never fails the call. If the rollup throws, the page
returns as usual with `summaryError` carrying the message and no `summary`.

---

## Which volumes this user can view

FamilySearch shows some volumes' images only at a FamilySearch Center or an
affiliate library, depending on the account and where the request comes from.
The group search returns those volumes anyway, so without a mark the model plans
`image_search` / `image_read` calls that will be refused. Each such volume carries
`imagesViewable: false`, and `summary.notViewable` counts them.

**How it is known.** `childCount` counts only the images this user can view.
The group search also takes an undocumented `permissionCheck` (`RECORD`,
`IMAGE` or `ANY`; `"XYZZY"`, `"IMAGES"` and `["IMAGE"]` each drew a 400 naming
the enum on 2026-12-14), and
`permissionCheck: "IMAGE"` drops exactly the volumes whose `childCount` is 0.
So one search answers the question, and the tool never sends `permissionCheck`.

Measured 2026-12-14 with an ordinary patron account from outside the FamilySearch
network, the body the tool sends, every volume read both ways (`complete: true`):

| Search | Without the check | With `IMAGE` | Hidden with `childCount` 0 | Kept with `childCount` 0 |
|---|---|---|---|---|
| Cheshire, England 1800–1850 | 3,751 | 2,962 | 789 of 789 | 0 of 2,962 |
| Kings, New York 1890–1900 | 2,523 | 2,257 | 266 of 266 | 0 |
| Cook, Illinois 1870–1880 | 1,623 | 1,301 | 322 of 322 | 0 |
| Cebu, Philippines 1880–1900 | 688 | 601 | 87 of 87 | 0 |
| Jalisco, Mexico 1860–1862 | 1,407 | 1,389 | 18 of 18 | 0 |
| Wayne, Ohio, all years | 927 | 926 | 1 of 1 | 0 |

No volume's `childCount` differed between the two searches. The hidden volumes
are not empty: for six sampled (five Cheshire, one Wayne) the image service
lists 12–63 images (`artifact/group/<id>/children/names`), and fetching one
(`das/v2/dgs:<image>/dist.jpg`) answers 403; the same fetch on a kept volume
answers 200. Command:

```bash
cd packages/engine/mcp-server
npx tsx dev/probe-volume-permission.ts --standardPlace "Cheshire, England, United Kingdom" --startYear 1800 --endYear 1850
```

**It depends on the account and where it asks from.** Freeborn, Minnesota
1870–1900 read 163 without the check and 157 with it for one patron account on
2026-12-09, and 163 both ways for the account above on 2026-12-14. From inside the
FamilySearch network both searches returned every volume (164 both ways,
2026-12-09), so nothing should be marked there; `childCount` itself was not
measured from inside.

**The check runs wherever the tool server runs.** For the `.mcpb` that is the
researcher's machine. For the connector it is the beta host, with the
researcher's own token, so the answer depends on that token and on the host's
network. If the server ever runs inside the FamilySearch network, expect no
volume to be marked.

**What `false` does not prove.** A volume with no images at all would also read
`childCount` 0; none was seen among the volumes sampled, and upstream's own
`IMAGE` check treats the two alike. That is why the wording is "possibly viewable
at a FamilySearch Center or an affiliate library". A volume with some images
refused would, by the same rule, read `imageCount` below its true size and carry
no mark; none was seen.

**Why `false` only.** Writing `imagesViewable: true` on every other volume added
about 800 characters to the Freeborn 1870–1900 first page, from 39,176 to 39,951
of the 40,000 budget, and shortened five volumes' coverages. With the mark on
refused volumes only, that page is unchanged. A page dense with refused volumes
pays about 23 characters each: the Cheshire 1800–1850 first page, 43 of its 50
volumes marked, is 18,020 characters with no coverages shortened (2026-12-14,
`dev/try-volume-search.ts --sizeOnly`).

---

## Caching

No caching. Results depend on search parameters and change as new
images are digitized, indexed, or full-text processed.

---

## Files

> **The rows below marked *Create* describe the tool's original build. The tool
> ships today**, so for the record-type-group and structured-date work in this
> spec they are **edits**, listed separately beneath.

| File | Action |
|------|--------|
| `src/types/volume-search.ts` | Create — input, output, and API response types |
| `src/tools/volume-search.ts` | Create — tool function, validation, request building, full-text sub-fetch, mapping, schema export |
| `src/utils/place-resolver.ts` | Use — `standardPlaceToPlaceId` and `placeIdToRepIds` (the place-name → placeId → placeRepIds resolution) live here, anonymous. The old `place-search.ts` copy of `placeIdToRepIds` was deleted; the resolver is the single home |
| `src/tool-schemas.ts` | Add `volumeSearchSchema` to `allToolSchemas` |
| `src/index.ts` | Wire `volume_search` handler in `CallToolRequestSchema` |
| `manifest.json` | Add `{ "name": "volume_search" }` to the `tools` array |
| `dev/try-volume-search.ts` | Create — one-shot smoke test |
| `tests/tools/volume-search.test.ts` | Create — unit tests |
| `docs/catalog.md` | Add `volume_search` to the tool catalog |
| `CLAUDE.md` | Point the code-reuse note at `src/utils/place-resolver.ts` as the home of `standardPlaceToPlaceId`/`placeIdToRepIds` (not the old `image-search.ts`). Nothing to add for the tool being authenticated — the auth section carries the rule and tells you to grep for `getValidToken`, not a tool list |

### Edits for record-type groups and structured dates

| File | Edit |
|---|---|
| `src/utils/record-type-groups.ts` | **New.** The group table as data: `RECORD_TYPE_GROUP_NAMES` (the enum literals, exported for the schema) and a `name → { anchor, parent, strays }` lookup. Also exports `conceptIdsForGroups` (anchor + own strays + **every nested group's strays**, which is what makes a parent a superset of its children), `assertKnownGroupNames` (one unknown-group message for both the tool's `validate()` and the expansion backstop) and `assertAcyclicTable` (the whole-table cycle check the runtime guard cannot reach). `parent` is not sent upstream but decides which strays are, so it is behaviour, not documentation |
| `src/types/volume-search.ts` | Add `recordTypeGroups?: string[]` to `VolumeSearchInput`; `recordTypeConceptIds?: number[]` to `MetadataRmsCoverageRequest`; `recordTypeConceptId?`, `recordTypeConceptIdHierarchy?`, `fromdateString?`, `todateString?` to `MetadataRmsCoverageEntry`; `recordTypeConceptId?`, `startYear?`, `endYear?` to `SimplifiedCoverage` |
| `src/tools/volume-search.ts` | Validate and expand `recordTypeGroups`; send `coverage.recordTypeConceptIds`; map the new coverage fields; add the input to `volumeSearchSchema` |
| `tests/tools/volume-search.test.ts` | Cases 15a–15f |
| `dev/probe-record-type-groups.ts` | **New.** The evidence behind this section, section by section. `VOCABULARY` there is now an alias for the shipped `RECORD_TYPE_GROUP_TABLE` rather than a second copy, so agreement with the code is structural; agreement with *this document's* tables is what the drift test below checks, in the manner `tests/packaging/manifest.test.ts` guards `manifest.json` against `allToolSchemas`. Section `tree` reproduces the [Parent column](#the-group-table); section `union` reproduces what the descendants'-strays union is worth |
| `tests/packaging/record-type-group-drift.test.ts` | **New.** The guard the row above assigns to this PR: parses the group and strays tables out of this spec and compares them to the shipped vocabulary, and compares the tool's advertised descriptions against [Tool schema](#tool-schema) in both directions |
| `src/utils/search-helpers.ts` | Add `formatYearRange` — the date-range expression lifted out of `collections-search.ts`'s `toCollection`, so `volume_search`'s `dateRange` fallback and `collections_search` cannot describe one span two ways |
| `src/tools/collections-search.ts` | Call `formatYearRange` in place of the inline expression; behaviour byte-identical, including that equal years render `1683-1683` and a lone `endYear` yields `""` |
| `tests/utils/record-type-groups.test.ts` | **New.** The invariants this spec's tables cannot express: an expansion sends an anchor's strays and nothing extra, broadening to a parent loses no id, every parent chain terminates, and a non-string entry is named rather than joined into nothing |
| `tests/utils/search-helpers.test.ts` | **New.** One case per `formatYearRange` branch |
| `dev/try-volume-search.ts` | Add a comma-separated `--recordTypeGroups` flag so a filtered search is expressible from the shell |
| `docs/catalog.md` | Extend the `volume_search` catalog row to name `recordTypeGroups` and that selecting a group also returns the groups nested beneath it |
| `CLAUDE.md` | Extend the `search-helpers.ts` note to name `collections_search`/`volume_search` among its consumers and `formatYearRange` as the single shared date-range format |

### Edits for answer size

| File | Edit |
|---|---|
| `src/types/volume-search.ts` | `pageSize?` on `VolumeSearchInput`; `SimplifiedCoverage` becomes `{ places, dateRange?, recordType?, recordTypeConceptId? }`; `VolumeGroup` loses `imageGroupPrefix` and gains `coverageCount?`; `query` gains `pageSize` |
| `src/tools/volume-search.ts` | Validate and send `pageSize` (default 50); `mergeCoverages` and `fitToBudget`, both exported for their tests; drop `imageGroupPrefix`; `pageSize` and `coverageCount` in the schema descriptions and the 409 text |
| `tests/tools/volume-search.test.ts` | Cases 26–33 |
| `tests/fixtures/volume-search/freeborn-1870-1900.json` | **New.** The largest measured page, reverse-mapped to the RMS response shape |
| `tests/packaging/mcp-fixture-shape.test.ts` | Check every `volume_search` eval fixture's `query`, volumes and coverage rows against the interfaces above — the top-level check cannot see inside `results[]` |
| `eval/fixtures/mcp/volume-search-*.json` | Regenerated in the new shape |
| `dev/try-volume-search.ts` | `--pageSize`; print the compact answer's size; `--sizeOnly` to skip the dump |
| `dev/probe-dgs-items.ts` | Derive the prefix from `imageGroupNumber`; read `places[0]`; send `pageSize: 50` over at most 20 pages |
| `docs/specs/image-search-tool-spec.md` | Drop the reference to `volume_search`'s `imageGroupPrefix` |

### Edits for the answer guards

| File | Edit |
|---|---|
| `src/types/volume-search.ts` | The `pageSize` comment |
| `src/tools/volume-search.ts` | Page maximum 50; page default 10 with `summary`; error bodies cut to their message; the schema descriptions |
| `tests/tools/volume-search.test.ts` | Cases 28, 31, 32 and 34–40 |
| `docs/catalog.md` | `pageSize` 1–50 and the `summary` page default in the `volume_search` row |

### Edits for `omitSearchable`

| File | Edit |
|---|---|
| `src/types/volume-search.ts` | `omitSearchable?` on `VolumeSearchInput`; `searchableOmitted?` on `VolumeSearchResult` |
| `src/tools/volume-search.ts` | `filterSearchableVolumes` (exported pure function), called before `fitToBudget`; the `omitSearchable` schema property and description clause |
| `tests/tools/volume-search.test.ts` | Cases 41–44 |
| `docs/catalog.md` | Name `omitSearchable` in the `volume_search` row |
| `eval/harness/harness/mock_mcp.py` | A post-processing branch (beside the `includeFacets` gate) that calls the compiled `filterSearchableVolumes` on a canned fixture when the call's own `args.omitSearchable` is true |
| `eval/harness/tests/unit/test_mock_mcp.py` | A test serving a `volume_search` fixture with `omitSearchable: true`, asserting the searchable volumes left `results`, and that the same fixture without the flag is unchanged |
| `old-server:packages/engine/plugin/agents/search-images.md` | Pass `omitSearchable: true` in step 2 and in "No project"; a target in `searchableOmitted` is declined like one found in `results`; the nil check requires both lists empty and no `nextPageToken`; page again on an empty `results` with `nextPageToken` set |
| `old-server:eval/tests/unit/search-images/direct-boundary-indexed-volume.json` | Reword `judge_context` to grade the decline on the `searchableOmitted` line rather than citing `recordSearchablePercent` directly |

### Edits for the same town's other places and a film's other items

| File | Edit |
|---|---|
| `src/utils/place-resolver.ts` | `sameSitePlaces`, `SAME_SITE_MAX_KM`, `SAME_SITE_MAX_PLACES`, reading through the cached `placeReps` |
| `src/utils/geo.ts` | **New.** `haversineDistance`, moved from `src/tools/distance.ts` so the resolver can use it (a util cannot import a tool), and the unrounded `haversineKm` it rounds |
| `src/tools/distance.ts` | Imports and re-exports `haversineDistance` from `src/utils/geo.ts` |
| `src/utils/film-items.ts` | **New.** `otherItemsOnFilms`, `OTHER_ITEMS_CAP`, `OTHER_ITEMS_MAX_READS`, `OTHER_ITEMS_DEADLINE_MS`, `OTHER_ITEMS_MAX_FILMS` |
| `src/utils/image-group.ts` | `GroupMetadata` names the coverage fields the description already carries; `fetchFilmGroupIds`, the film listing `image_search` made inline |
| `src/tools/image-search.ts` | Lists a film's groups with `fetchFilmGroupIds` |
| `src/types/volume-search.ts` | `alsoSearched?`, `otherItemsOnFilm?`, `otherItemsOnFilmLeftOut?`, `otherItemsOnFilmUnchecked?` on `VolumeSearchResult`; `OtherFilmItem` |
| `src/tools/volume-search.ts` | `volumeSearch(input, options, principal)` with `otherItems`, behind `volumeSearchTool`; add the other places' representation ids and `alsoSearched`, carried in a `vs1.` page token; list the film items after the full-text check; three sentences in the description |
| `src/tools/locality-survey.ts` | The live volume search turns `otherItems` off; a volume level carries `alsoSearched` |
| `docs/specs/locality-survey-tool-spec.md` | The same two points |
| `tests/tools/volume-search.test.ts` | Cases 45–58, 70–76, 82 |
| `tests/utils/same-site-places.test.ts` | **New.** Cases 59–69, 77–79 |
| `tests/tools/locality-survey.test.ts`, `tests/tools/locality-survey-volumes.test.ts` (**new**) | Cases 80–81 |
| `docs/catalog.md` | The `volume_search` row names the two additions and the warning |

### Edits for `titleContains`

| File | Edit |
|---|---|
| `src/utils/title-match.ts` | **New.** `titleMatches`, `prepareTitleTerms`, `foldTitleText` |
| `src/types/volume-search.ts` | `titleContains?` on `VolumeSearchInput` and `query`; `titleSearch?`, `titleMatchesLeftOut?` on `VolumeSearchResult` |
| `src/tools/volume-search.ts` | Validation; the read-all path through `fetchAllGroups`; the `vt1.` page token; one sentence in the description and the `titleContains` property |
| `dev/probe-volume-title-place.ts` | **New.** The measurement above |
| `tests/tools/volume-search.test.ts` | Cases 87–95, 97 |
| `tests/utils/title-match.test.ts` | **New.** Case 96 |
| `docs/catalog.md` | The `volume_search` row names `titleContains` |

### Edits for which volumes this user can view

| File | Edit |
|---|---|
| `src/types/volume-search.ts` | `imagesViewable?: false` on `VolumeGroup`, `notViewable` on `VolumeRollup`, `permissionCheck?` on `MetadataRmsSearchRequest` (sent by the probe only), the `childCount` comment |
| `src/tools/volume-search.ts` | `mapGroup` sets the mark; one sentence in the description, and `notViewable` in the `summary` description |
| `src/utils/volume-rollup.ts` | `rollup` counts `notViewable` |
| `dev/probe-volume-permission.ts` | **New.** The measurement above |
| `tests/tools/volume-search.test.ts` | Cases 83–85 |
| `tests/utils/volume-rollup.test.ts` | Case 86 |
| `docs/catalog.md` | The `volume_search` row names the mark |

---

## Testing

### `tests/tools/volume-search.test.ts`

| # | Test case | What it verifies |
|---|-----------|------------------|
| 1 | Returns groups for standardPlace + year range, echoing `pageSize: 50` in `query` | Happy path |
| 2 | Throws when standardPlace is missing | Required-input validation |
| 3 | Throws when startYear/endYear is not an integer, or endYear < startYear | Year validation |
| 4 | Resolves standardPlace → placeId → placeRepIds and passes them in `coverage.placeRepIds` | Input conversion |
| 5 | Sends fixed fields `types:["NATURAL"]`, `active:true`, `pageSize:50` (the default), `returnChildCounts:true` | Request construction |
| 6 | Returns a 3-segment `groupName` whole as `imageGroupNumber`, with no `imageGroupPrefix` | No derived prefix |
| 7 | Computes `recordSearchablePercent` = round(indexed / (total − nonIndexable) × 100) | Counts math |
| 8 | Sets `recordSearchablePercent: null` when denominator ≤ 0 | Zero-denominator edge |
| 9 | Sets `imageCount`/`recordSearchablePercent: null` when a group omits inline count fields | Missing-counts path |
| 10 | Sets `fulltextSearchable: true/false` from the groupNumber endpoint | Full-text mapping |
| 11 | Sets `fulltextSearchable: null` after the full-text call fails 3× | Full-text failure path |
| 12 | Batches `groupName`s in chunks of ≤ 100 | Batch sizing |
| 13 | Maps coverages to `{ places, dateRange?, recordType?, recordTypeConceptId? }`; drops `placeId`/`placeRelevance` | Coverage mapping |
| 14 | Omits `recordType` for `concept-id:…`; strips a `title:` prefix and keeps the type | Record-type normalization |
| 15 | Handles empty `{"totalCount":0}` response | Zero-result path |
| 15a | Strips a `title:` prefix from `dateRange`; derives `dateRange` from the date pair when `datesOrig` is absent | Date normalization |
| 15b | Emits no `startYear`/`endYear`; a one-sided span reads `"from <year>"` or `"until <year>"`; `recordTypeConceptId` appears only on a row with no `recordType` | Structured dates and concept ids |
| 15c | `recordTypeGroups` maps each group name to its anchor **and stray** ids and sends them in `coverage.recordTypeConceptIds` | Group expansion |
| 15d | A parent group's request ids retrieve its nested groups' volumes (containment), send the strays of every group nested beneath it, and two groups OR rather than intersect | Group semantics |
| 15e | An unrecognised group name throws and names the valid set — it does **not** fall through to an unfiltered or empty search | Unknown-group guard |
| 15f | `recordTypeGroups` is resent on the paginated follow-up call, unchanged | Pagination + filter |
| 16 | Returns `nextPageToken` when present; rebuilds identical body + token on paged call | Pagination |
| 17 | Throws on 401 with re-login guidance | Token-expired path |
| 18 | Throws on network error | Connectivity failure |
| 19 | Sends correct headers (Authorization, Content-Type, User-Agent, FS-User-Agent-Chain) | Header contract |
| 20 | An ambiguous `standardPlace` throws naming each candidate as `fullName (type)`, one per distinct placeId, and advises the caller to include the parenthesised type | Ambiguity, never auto-picked |
| 20a | A `standardPlace` with a `(Type)` suffix resolves to the matching candidate's placeId — the recovery path for the ambiguity error above | Disambiguation recovery |
| 21 | An unresolvable `standardPlace` keeps its own wording and does not borrow the ambiguity text | The two failures stay distinguishable |
| 22 | A candidate list longer than 8 is capped at 8 | Hint cap, mirroring `record_search` |
| 23 | A bodyless 409 carries the re-issue-from-page-1 recovery and never renders as a bare `409 .` | Paging conflict |
| 24 | A 409 **with** a short plain-text body includes it alongside the recovery | Upstream detail preserved |
| 25 | A non-409 non-OK keeps `{status} {statusText}.`, appends any body, and does **not** carry the pageToken advice | Generic arm, previously covered by no test |
| 26 | The real Freeborn first page at the default `pageSize` sends `pageSize: 50`, fits under 40,000 characters, and no volume carries `coverageCount` | Default page fits by merging alone |
| 27 | On that page every upstream `(place, dateRange, recordType)` triple is in the answer | Merge is lossless |
| 28 | A 50-volume page of Freeborn's densest volumes (31+ rows each) stays under the budget, keeps all 50 volumes and `nextPageToken`, and every shortened volume carries `coverageCount` > its row count | Budget backstop |
| 29 | `fitToBudget` returns an in-budget answer unchanged, marks only the volumes it cut, cuts the longest volume first and leaves neighbours it has room for whole, and keeps every volume when nothing fits | Budget rules |
| 30 | `mergeCoverages` merges on the visible `recordType` despite differing concept ids, keeps id-only rows apart, merges en-dash, em-dash, spaced-hyphen and hyphen spellings of one span, dedupes places in order, and lists no blank place | Merge key |
| 31 | A caller's `pageSize` is sent and echoed; `1` and `50` are accepted | Page size |
| 32 | `0`, `51`, `100`, `2.5`, `-1`, `NaN` and `"50"` are refused before any request | Page-size validation |
| 33 | The 409 recovery names `pageSize` | Paging conflict |
| 34 | A 409 whose body is the JSON error envelope with a ~10,000-character `trace` carries only its `message`, plus the recovery, in under 600 characters | Error body cut |
| 35 | A body with a `trace` and no `message` carries the trace's first line only | Error body cut |
| 36 | A long plain-text body on the generic arm is cut to 200 characters, ending in an ellipsis | Error body cut |
| 37 | The schema's `pageSize` maximum is the 50 the validator enforces | Page size |
| 38 | `summary` with no `pageSize` sends and echoes `pageSize: 10` | Summary page |
| 39 | `summary` with a `pageSize` keeps it | Summary page |
| 40 | The real Freeborn first page searched 1870–1900 lists every upstream `(place, dateRange, recordType)` triple, including the rows wholly outside those years, and no volume carries `coveragesOutsideYears` | Every row listed |
| 41 | A 50-volume page with 40 searchable volumes (`fulltextSearchable` or ≥50% `recordSearchablePercent`) returns 10 in `results` and the 40 as lines in `searchableOmitted`, at under half the flag-off size; `totalResults` is unaffected | `omitSearchable` collapse |
| 42 | A volume whose signals are both `null` stays in `results`; a volume at or above the bar with `fulltextSearchable: null` (a failed full-text sub-fetch) is still omitted | `omitSearchable` null handling |
| 43 | With the flag false or absent, the answer carries no `searchableOmitted` and is byte-identical to today's | `omitSearchable` off |
| 44 | `filterSearchableVolumes`: labels a ≥50%-indexed-and-fulltext volume `indexed`; a sub-50% fulltext-only volume `full-text`; falls back to `concept-id:<id>` when `recordType` is absent; joins `places` with `; `; dedupes identical lines across volumes; still emits one line for a volume with no coverage rows | Pure-function rules |
| 45 | The same town's other places' representation ids are sent after the place's own, de-duplicated, and their full names are in `alsoSearched` | Other places |
| 46 | With no other place, `alsoSearched` is absent and the body is unchanged | Other places off |
| 47 | A failed lookup of the other places still searches the place itself | Other places failure |
| 48 | A spent FamilySearch budget in that lookup is thrown, with no search sent | Budget |
| 49 | A film's items the page did not return are listed in film order with their mapped coverage; 403 groups are skipped and reported nowhere | Film items |
| 50 | A group on the page is never listed, and a film with two volumes on the page is listed once | Film items |
| 51 | At 10 items the listing stops, reading descriptions in batches of six, and `otherItemsOnFilmLeftOut` counts the groups not reached | Cap |
| 52 | At 20 descriptions read the listing stops even with no item found, and counts the rest as left out | Read limit |
| 53 | An item's coverage is cut to 3 rows with `coverageCount`; an item under 3 carries none | Item coverage |
| 54 | A film whose groups cannot be listed is named in `otherItemsOnFilmUnchecked` and the page is returned | Listing failure |
| 55 | A group whose description fails other than with a 403 is named, and the film's other items are still listed | Description failure |
| 56 | A spent FamilySearch budget on the film lookup is named in `otherItemsOnFilmUnchecked` and the page is returned | Budget |
| 57 | A volume that is a whole film makes no film call; `omitSearchable` still lists an omitted volume's film | Scope |
| 58 | The description names the four new fields and warns that a volume's labels can be wrong | Description |
| 59 | `sameSitePlaces` finds Bojnice's earlier place, Bajmócz, by the shared name, searching the place's names in order, and drops a far namesake, a hamlet with no position and a farm under the place | Kept and dropped |
| 60 | A town-level hit more than 2 km away, unrounded (about 2.3 km), is dropped | Distance |
| 61 | A nearby hit that is not town-level is dropped | Type |
| 62 | A place that is not itself town-level gets nothing | Type |
| 63 | Nearby hits above or inside the place by full name are dropped | Hierarchy |
| 64 | A nearby town whose representations share none of the place's names is dropped | Shared name |
| 65 | The place's position comes from its description when no search returns it | Position fallback |
| 66 | The 3 lowest placeIds are kept, whatever order the search returned them in | Cap and order |
| 67 | A failed Places API read answers empty, without throwing | Failure |
| 68 | A failed name search does not stop the others | Failure |
| 69 | A spent FamilySearch budget is rethrown | Budget |
| 70 | When page 1 added other places, `nextPageToken` is a `vs1.` token; page 2 sends upstream's token with the same representation ids, names the same `alsoSearched`, wraps again, and does not look the places up | Page token |
| 71 | With no other place, upstream's token passes through unchanged, and a later page adds none even if the lookup would now find one | Page token |
| 72 | A `vs1.` token that does not decode is refused before any request | Page token |
| 73 | At 6 s a request, the film lookup starts no request after its 15 s deadline and counts the groups it did not reach | Deadline |
| 74 | A budget spent while reading descriptions stops the reading, counts the cut-off reads as left out, and adds one budget line | Budget |
| 75 | A budget refusal on a film's listing reads no description | Budget |
| 76 | A failure read in the batch where the 10th item was reached is still reported, and the item past it counted as left out | Cap |
| 77 | `sameSitePlaces` reads the place's representations once, shared with `placeIdToRepIds` | Cache |
| 78 | A nearby place with a representation valid today is dropped | Historical only |
| 79 | A nearby place with an undated representation is dropped | Historical only |
| 80 | `locality_survey`'s live volume search calls `volumeSearch` with `{ otherItems: false }` | Survey |
| 81 | A survey volume level carries the search's `alsoSearched` | Survey |
| 82 | A page of 30 split films lists only the first 6 (12 listing calls), returns their items, and counts the other 24 films in one `otherItemsOnFilmUnchecked` line | Film cap |
| 83 | A volume with `childCount` 0 is kept and carries `imagesViewable: false`; a volume with images, or with no count, carries no `imagesViewable` | Viewability |
| 84 | On a later page the mark comes from that page's own counts, with one search and no `permissionCheck` sent | Viewability |
| 85 | `summary.notViewable` counts a volume with `childCount` 0 | Viewability |
| 86 | `rollup` counts `childCount` 0 in `notViewable`, and not a volume with no count | Viewability |
| 87 | `titleContains: ["Nedstrand"]` returns only the volume titled Nerstrand, with `titleSearch`, the echoed terms and one 1,000-a-page read | Title |
| 88 | No title match answers an empty page that still carries `titleSearch` | Title |
| 89 | A page of matches carries a `vt1.` token; the next page returns the rest; the token is refused without `titleContains` | Title paging |
| 90 | An ordinary pageToken is refused with `titleContains` | Title paging |
| 91 | When the place matches more than the read limit, `volumesRead` is under `volumesMatched` | Read limit |
| 92 | An empty list, 11 words, a blank word, a 2-letter word and a non-string are refused before any call | Validation |
| 93 | `titleContains` with `summary` is refused before any call | Validation |
| 94 | A search without `titleContains` makes one 50-a-page request and carries no `titleSearch` | Unchanged |
| 95 | The schema and description name `titleContains` | Description |
| 97 | Two reads in opposite orders page the same matches by group number, with no repeat or gap | Title paging |
| 96 | `titleMatches`: inside the title, case, one letter off at 6 letters and not under, two letters off never, accents and Nordic letters, multi-word terms as written, any term, no title | Matcher |
| 98 | For Ormskirk's town, `sameSitePlaces` keeps its earlier town, then its civil registration district and poor law union of the same full name, the district though it is valid today | District |
| 99 | Every town-level hit comes before a district, even one with a lower placeId | Cap and order |
| 100 | A district whose full name is not the town's, or that lies more than 2 km off, is dropped | District |
| 101 | A district whose full name differs from the town's only in case is kept | District |
| 102 | For Ormskirk's earlier town, the district and the union are kept by the present town's full name; a town of another name, or one more than 2 km off, lends none | District |
| 103 | A neighbouring town valid today lends no full name to a place valid today, so its district is not kept; a present town still borrows an earlier town's, and a church its town's | District |
| 104 | A place whose hits come back as two types gets the same answer in either order, valid today (dropped) or not (kept) | Cap and order |
| 105 | A district's name in `alsoSearched` is followed by its type in parentheses; a town's is not | District |

### Smoke test

```bash
cd packages/engine/mcp-server
npx tsx dev/try-volume-search.ts --standardPlace "Edensor, Derbyshire, England, United Kingdom" --startYear 1730 --endYear 1810
```

> The `standardPlace "Edensor, Derbyshire, England, United Kingdom"` /
> `1730`..`1810` query is a reasonable starting fixture (it
> appears in `metadata-search-documentation.txt`). The live request/response
> behavior has been confirmed: the group search with `returnChildCounts:
> true` returns child counts inline, and the full-text `groupNumber`
> endpoint behaves as specced.

---

## Decisions taken in review

Recorded so the implementation does not re-open them.

**Strays are kept, and groups may overlap.** Adding a stray costs nothing — one
more entry in the same `recordTypeConceptIds` array — while dropping one loses real
volumes (208,840 for Baptism, 50,432 for Prison). The consequence is that a volume
can appear under two groups: an obituary volume answers both **Death** and
**Newspapers**. A duplicate is harmless; a missing death-record volume is a wrong
answer.

**Casualties/War/POW is not a group.** Its four members are already reachable:
`123352` casualty records and `124372` POW files via **Military** `124133`;
`124129` military death and `124445` war grave records via **Death**
`124443›104898`. A Casualties group would add no reach and would be the only row
breaking one-row-one-parent. Reproducible from the probe's `anchors` section, which
carries the four ids for exactly this reason. Revisit only if researchers ask for
"war casualties" as a category.

**Emigration stays.** Narrowing is the vocabulary's job — Probate sits inside Court
inside Legal and is still worth naming. `131602` departure records is a **sibling**
of the Emigration anchor under Migration, so Emigration carries it as a stray.

**Enslavement and Indigenous keep the taxonomy's placement.** Flattening was
considered and rejected: `recordTypeGroups` is a flat enum, so a caller selects
`Enslavement` directly and never has to "open Land & Property" to reach it. The
*Parent* column governs one thing only — what a **Land** search returns — and
selecting Land returns enslavement volumes whether or not the table says so.
Flattening would make the table misdescribe containment, which is the single thing
it exists to state correctly. The wording of the annotation these two rows carry
was settled by a genealogy reviewer, not an engineering call: it states that the
nesting reflects the era's record-keeping practice rather than a judgment about
personhood, and that the Indigenous record types are administrative and
jurisdictional.

**Newspapers anchors on the root `124231`, not the child `119166`.** Measured
before and after: anchoring on the child left New South Wales at 96.5%, Oslo at
99.4%, Ontario and Kent short as well; the root takes all four to 100%. `124231`
carries no upstream label (`concept-id:124231`), which is not an obstacle — six of
the seventeen roots are unlabelled and this spec supplies the English names for all
of them.

**Voting `127015`, Medical `127076`, Photographs `122956` and Administrative
`135784` are ordinary roots.** The source list marks them "no large anchor
(aggregate)"; they need no special treatment.

**Unknown-field rejection happens in `server.ts`, not the schema.** See the
warning box under
[Relationship to the other record-type filters](#relationship-to-the-other-record-type-filters--read-before-naming-anything).
A schema-level `additionalProperties: false` is unenforced server-side, so it would
read as a guard without being one.

### A note on the volume counts in this spec

**Counts are permission-dependent; the structure is not.** That includes which
volumes are viewable: see [Which volumes this user can view](#which-volumes-this-user-can-view). Figures here were
measured with ordinary FamilySearch credentials, refreshed 2026-08-19. Every
*ancestor chain*, containment relationship and reach *direction* reproduced
identically across both access levels. So treat the absolute numbers as a floor
from one access level, and the structural claims as the durable part.

**The two access levels drift in parallel, so a mismatch is not staleness.** The
same ids, measured weeks apart on both accounts:

| id | ordinary, round 1 | ordinary, 2026-08-19 | elevated, round 1 | elevated, 2026-08-19 |
|---|---|---|---|---|
| `119166` newspapers | 152,392 | 152,454 | 176,286 | 176,444 |
| `127575` religious birth | 208,413 | 208,840 | — | 323,467 |
| `131448` police records | 50,432 | 50,432 | — | 65,965 |

Both accounts drift by small amounts in the same direction and stay far apart;
`131448` has not moved at all on the ordinary account across the whole period.
Re-measuring an ordinary figure will therefore not converge on an elevated one,
and a gap between the two is not evidence that either is out of date.

**`131602` is the sharpest case.** At ordinary credentials it returns 0 groups
under `types: ["NATURAL"]` and 2 without the type filter; on an elevated account
it returns 3 and 5, and the two accounts do not even return the same group names.
Its `[127023]` chain is identical on both. An earlier revision of this section
read that as `NATURAL` excluding the type outright and concluded the volumes were
unreachable at any permission level — both wrong, and the second is the reason to
state the access level rather than assert an absolute. `ancestorsOf` in the probe
retries without the `types` filter when the scoped query is empty and labels any
chain it recovers that way, so a chain that resolves only outside `NATURAL` stays
visible rather than indistinguishable from a bad id.

## Design notes

### Two searchability signals, two mechanisms

`recordSearchablePercent` and `fulltextSearchable` describe **different
search systems** and are sourced differently:

- `recordSearchablePercent` comes from the **inline child counts**
  (`indexedChildCount` vs. indexable images) returned on each group. It
  tells the LLM how much of the volume is reachable through the indexed
  `record_search`.
- `fulltextSearchable` comes from the dedicated **full-text groupNumber
  endpoint**. It tells the LLM whether `fulltext_search` (which accepts
  an `imageGroupNumber`) will find anything in this volume.

A volume can be one, both, or neither. Both being low/false is the
signal that the only way into the volume is to browse it image by image
(`image_search` → `image_read`).

### Child counts come back inline

`returnChildCounts: true` on the group search **does** populate
`childCount` / `indexedChildCount` / `noIndexableDataChildCount` inline on
each returned group — confirmed against the live API. There is no
per-group sub-fetch; the tool reads the counts straight off the search
response. (An earlier draft of this spec assumed `returnChildCounts` was
ineffective and required a single-group `?include-child-count=true` fetch
per group; that turned out to be wrong and the inline approach is what
ships.)

### Terminology

The tool uses `imageGroupNumber` consistently on all LLM-facing surfaces
(an `imageGroupPrefix` was once returned beside it; every consuming tool takes the
full number, so it was dropped to keep the answer small). The underlying API's legacy field name is
`groupName`; it is mapped on output.
