# `build_external_search_url` — external-site search URL tool — Spec

> **Status:** Live (2026-09-09), corrected 2026-09-10 after review. The
> deterministic URL-templating is a tested MCP tool rather than `{...}`-slot
> text for the model to fill in by hand. Claude keeps every judgment this task
> requires (which record type/event the search targets, which curated link fits,
> which attribute values are settled); the tool does only the string-templating.

A tool that builds a pre-filled search URL for one of twenty-one
supported external genealogy sites from structured search attributes, either
as a fresh site-wide search or by appending parameters onto a FamilySearch-
curated collection link. It writes nothing (§6), and makes no network call
except a `geneteka` call's place lookup in FamilySearch's public Places API
(§10.2).

```
build_external_search_url({ site, baseUrl?, locale?, attributes }) -> { ok: true, url, handoffLine, summaryStart, notes, access } | { ok: false, reason, errors, supportedSites? }
```

---

## 1. Why this exists

Two corrections plus one architectural risk motivated the tool, not
just a style preference:

- **Chronicling America's shipped parameters were dead — both of them, not
  one.** The site-wide template shipped `start_date=YYYY-01-01&end_date=YYYY-12-31`;
  the working date parameter is `dates=YYYY/YYYY`. Review additionally found
  the template's search-term parameter, `qs`, is *also* dead on the live
  endpoint — `q` is what actually filters (§9 records the live measurement).
  Neither dead parameter errors — it is silently ignored, so a search
  "succeeds" unscoped and a nil result from it means nothing.
- **`sid` must never appear.** It's browser session state carried along in a
  copy-pasted URL, not a search parameter. A tool that never has `sid` in its
  per-site parameter table cannot forget it, and strips it from any curated
  `baseUrl` too (§3.2).
- **The general risk this class of bug represents.** A hand-composed URL with
  a wrong or dead parameter name doesn't error — the site accepts it,
  ignores what it doesn't recognize, and returns an unscoped or empty result
  that reads exactly like a legitimate negative finding. That failure mode is
  invisible to every downstream reader (the user included) once the
  search is recorded as a negative. The `qs` finding above
  is a second, independent instance of exactly this failure inside the same
  card that set out to fix the first one — evidence that this class of bug is
  real, not hypothetical, and that a tool's parameter table is worth a live
  check even when it looks like a faithful port.

A later finding motivated §3.1's `access` field: a real alpha tester
was told FindAGrave needs a subscription when it is free, though the written
guidance said "free" three separate times. The fact was correct in prose the
model had to recall unprompted; it now comes back on every call that succeeds,
so the model reads it instead of remembering it.

---

## 2. Evidence base

Facts still verifiable in the current tree, cited at their current location:

| Fact | Source |
|------|--------|
| `digital_newspaper_archive` is an open bucket for whichever archive `baseUrl` names, not a fixed per-state URL | §3.3 |
| `convert_calendar` — the architectural precedent for a pure, no-network, no-project-files tool; this tool follows it for every site but `geneteka`, whose place lookup is its one network call (§10.2) | `packages/engine/mcp-server/src/tools/convert-calendar.ts` |
| `SUPPORTED_SITES` is the keys of the tool's own `SITE_BASE_URL`, not the shared `external_site` enum, since that enum also names `familysearch_web`, which the tool has no template for (§8) | `src/tools/build-external-search-url.ts`, `docs/specs/schemas/enums.schema.json` (`$defs.external_site`) |

---

## 3. The tool

```typescript
build_external_search_url({
  site: "ancestry" | "myheritage" | "findmypast" | "findagrave" | "newspapers"
      | "chronicling_america" | "digital_newspaper_archive" | "archives_gov"
      | "archive_org" | "billiongraves" | "digitalarkivet" | "antenati"
      | "library_archives_canada" | "american_ancestors" | "italian_genealogy"
      | "archion" | "matricula" | "openarch" | "blm_glo" | "geneteka" | "last_seen",

  // A FamilySearch-curated collection link (Case A, §3.2). When
  // present, attributes are appended onto it rather than a fresh site-wide
  // search (Case B). REQUIRED for `digital_newspaper_archive` (§3.3).
  baseUrl?: string,

  // Country-domain variant for `ancestry`/`findmypast` only (§3.9).
  locale?: "us" | "uk",

  attributes: {
    givenName?: string,
    surname?: string,
    birthYear?: number,
    birthPlace?: string,
    deathYear?: number,
    deathPlace?: string,
    marriageYear?: number,
    marriagePlace?: string,
    residenceYear?: number,
    residencePlace?: string,
    fatherGivenName?: string,
    fatherSurname?: string,
    motherGivenName?: string,
    motherSurname?: string,
    spouseGivenName?: string,
    spouseSurname?: string,

    // FindMyPast-only tuning knobs (its own template's `{plus_minus_years}`/`{miles}` slots)
    birthYearOffset?: number,      // yearofbirth_offset
    placeProximityMiles?: number,  // keywordsplace_proximity
    eventYear?: number,            // FindMyPast's generic eventyear slot, for a
                                    // search whose target event isn't birth

    // Free-text terms appended alongside the name. Read by the eight sites
    // whose search carries a free-text field — see §3.5.
    keywords?: string,

    // Newspapers.com's generic date-range/place slots (no single named event
    // fits a newspaper search — it could be a birth, marriage, or death notice)
    searchYear?: string,           // splits into date-start/date-end (§11.2)
    searchPlace?: string,          // dr_place

    // Chronicling America's date window and state
    searchStartYear?: number,      // dates= lower bound
    searchEndYear?: number,        // dates= upper bound
    usState?: string,              // fa=location_state:<full lowercase name>; a postal abbreviation
                                    // or a comma-qualified place resolves to its state, and a
                                    // value naming no US state yields no facet and a note
  },
})
```

### 3.1 Return value

```typescript
{ ok: true, url: string, handoffLine: string, summaryStart: string, notes: string[], access: "free" | "free_bot_protected" | "subscription" }
| { ok: false, reason: "unsupported_site", errors: string[], supportedSites: string[] }
| { ok: false, reason: "base_url_required", errors: string[] }
| { ok: false, reason: "invalid_base_url", errors: string[] }
| { ok: false, reason: "outside_coverage", errors: string[] }
| { ok: false, reason: "place_unresolved", errors: string[] }
| { ok: false, reason: "no_attributes", errors: string[] }
```

`handoffLine` is the hand-off as the researcher reads it — `Open this search:`, a
newline, then `url`. The caller pastes it whole. A model that retyped a long URL into
its reply drifted from the built one (a doubled segment, a dropped segment),
so the line is built here rather than by the model. On the root of a browse
site (`archion`, `matricula`) a third line, `From there, <route>.`, carries the
route to the parish.

`summaryStart` is a line `---` with `handoffLine` under it: the first lines of
the part of a reply the researcher reads. A caller that pastes it whole draws no
dividing line itself, so the link cannot sit above the line. A caller that only
wants the link uses `url` and ignores this field.

`notes` carries non-fatal observations the caller should narrate:

- A FindMyPast call with no `eventYear` and no `birthYear` still produces a
  URL (the name/place alone are a legitimate broad search) but is silently
  under-scoped, so the tool notes it rather than treating it as an error.
- **A supplied attribute the target site's mapping never reads** — e.g.
  `deathYear` passed to `chronicling_america`, which has no death slot — is
  named in a note (`"'deathYear' is not used by chronicling_america —
  supplied but ignored"`) rather than silently vanishing. Without this, a
  caller could believe a death event scoped a search that actually ran
  whole-corpus and undated, with nothing in the response saying so.
- **A recognized attribute whose value was rejected** (a string field given a
  number, a year outside `[1000, 9999]`, a negative offset) is named too —
  `"'usState' was supplied but is not a usable string for chronicling_america
  — ignored"` — so a wrong-typed value cannot reach the same silent
  `undefined` as an absent one.
- **A supplied attribute shadowed by a site's single field** is named: on
  `antenati` both `birthYear` and `deathYear` feed one `anno`, and the losing
  one is reported rather than dropped. Same for `findmypast`'s
  `keywordsplace` and the two place fallbacks on `archives_gov` and
  `american_ancestors`. A FindMyPast tuning knob supplied without its slot
  (`birthYearOffset` with no `birthYear`) is noted the same way.
- **A key this call replaced in a curated `baseUrl`** is named (§3.2).
- **Standing per-site notes** ride every call for that site, so a fact the
  URL cannot express is relayed from the tool rather than remembered from
  prose: `american_ancestors` (the search is free; viewing full results may
  need a subscription — what the 3-value `access` enum alone cannot say),
  `findagrave` and `billiongraves` (user-contributed — a lead, not proof;
  photographed evidence outweighs contributor-entered text),
  `chronicling_america` (page coverage runs 1798–1963, title-by-title and
  complete for no state, so a nil never means no newspaper covered the
  event), `digital_newspaper_archive` (the URL carries no date filter —
  the user sets the range in the site's own UI), `openarch` (some networks
  are refused by the site outright — a page that never loads is the network
  being blocked, not evidence the record is missing; measured 2026-10-22),
  `blm_glo` (federal land only — the public-land states; patents only, other
  GLO record types via the site's Document Category filter; and a free-text
  name search that can miss a patent indexed under initials; §10.1),
  `last_seen` (a notice names the person who placed it and the relatives
  sought, often by given name only, so search each relative's name too;
  §10.3), and the two browse sites
  `archion` and `matricula` (the path through the site — parish → register
  type → volume → image — and, for Archion, that viewing needs a pass; §3.11).
- **A browse site called without `baseUrl`** returns the site root with a note
  leading through the site's own place search to the parish (§3.11).

`access` classifies the target site's own barrier to entry — `"free"` (no
barrier), `"free_bot_protected"` (free, but bot protection blocks an
automated fetch — narrate a blocked capture as expected, not as a negative
result), or `"subscription"` (the user needs their own access). This is a fixed per-site classification, not derived from
`attributes` — it exists so the caller reads it from the tool's own output
rather than from memory of a written list, which is exactly how a real alpha
tester was told FindAGrave needs a subscription (it's free): the written
guidance already said "free" three times over, and the model contradicted it
anyway when the fact lived only in prose it had to recall correctly.

### 3.2 Case A vs Case B (`baseUrl`)

When `baseUrl` is present, the tool appends the site's own query parameters
onto it — `&` if the base URL already carries a query string, `?` if not —
instead of building a fresh site-wide URL. **The tool strips any existing
`sid` parameter from `baseUrl` before appending**, matched
case-insensitively (`sid`/`SID`/`Sid` are all the same browser-injected
token) — the one documented case of a stray parameter that must never
survive into a presented URL.

The append is done on raw substrings, not by parsing `baseUrl` through
`URLSearchParams`, for three reasons a first draft got wrong (all caught in
review, all covered by a test in `tests/tools/build-external-search-url.test.ts`):

- **A `#fragment` must not swallow the appended query.** `…/search#facets`
  appended naively became `…/search#facets?q=…` — everything after `#` is
  fragment as far as a browser is concerned, so the query was never actually
  sent. The tool splits the fragment off first and reattaches it after the
  query.
- **An existing query is never re-parsed or re-split**, so a value already
  containing a literal `?` (`?a=1?b=2`) is preserved whole rather than having
  its second half silently dropped.
- **An existing value is never re-encoded, and a valueless flag stays
  valueless.** Routing the existing query through `URLSearchParams` decodes
  and re-encodes every value (an existing `Smith%2C%20John` came back as the
  equivalent but different-looking `Smith%2C+John`) and turns a bare flag
  parameter (`?flag`) into `flag=` — both are real changes to `baseUrl`'s own
  bytes that the spec's "does not otherwise alter" guarantee, below, forbids.

Beyond that stripping, one thing changes in `baseUrl`'s existing query, and
it is reported in `notes`: **a key this call sets replaces the same key
already present** (exact, case-sensitive match) rather than duplicating it —
a duplicate's outcome is parser-dependent, and a curated link's stale
`dl=title` beside the required `dl=page` would otherwise silently coexist.
Only keys this call actually sets count: every site's table declares every
key it could emit, and a draft that used the declared keys deleted a curated
`?birthplace=Boston` the call never supplied. Every other token is preserved
byte-for-byte. **This holds inside a `;`-joined group too**: the colliding
member is replaced and the group's other members survive. Stated explicitly
because it was implemented both other ways first — one draft dropped the whole
group over a single `sid` member (review round 4), and its fix then kept the
colliding member, so `?birth=1800;name=X` shipped `birth` twice while the
`&`-joined spelling of the same URL replaced it. **Each site's fixed parameters (§3.4) are applied whether or
not `baseUrl` is given** — a first draft applied them only on the site-wide
branch, which silently dropped Chronicling America's required `dl=page` and
MyHeritage's `action=query` on exactly the curated-link path (Case A) used first.

`baseUrl` must also belong to the requested site, compared on the site host's
registrable domain (`app.americanancestors.org` and `www.americanancestors.org`
agree; the UK variants agree with their sites; a bare registry suffix such as
`gc.ca` does not stand in for `bac-lac.gc.ca`): a MyHeritage link passed with
`site: "ancestry"` would carry Ancestry's parameter names to a host that
ignores them, and is `invalid_base_url`. A retired host is refused the same
way — `chroniclingamerica.loc.gov`'s legacy search form still loads but ignores
every parameter this tool appends, so the search would run unscoped and its
nil be read as evidence of absence. `digital_newspaper_archive` has no fixed
host of its own, so any archive passes — except a host that is another
supported site's own domain, which is refused naming that site (its parameter
table and `access` value apply there, §4.1): an informationwanted.org `baseUrl`
on `digital_newspaper_archive` is refused naming `last_seen`. For `last_seen`,
any `baseUrl` on the site other than its search page, `items/browse`, is
replaced by that page, with a note: the home page (`https://informationwanted.org/`,
with or without the trailing slash, `www.` or `http:` — the form
`external_links_search` lists), an item page and an exhibit all ignore
`search`. The swap replaces `baseUrl` itself, so the `http:` note below never
fires for it. An `items/browse` URL is used as given, its own parameters kept. Existing curated keys are
compared percent-decoded (`birt%68` is `birth`), and a `;`-joined group in the
curated query keeps every member the call does not itself set — its first key
is never treated as the whole group's. A member the call DOES set is replaced,
exactly as an `&`-joined one is (§3.6): both spellings of the same curated URL
produce byte-identical output. An `http:` link is accepted with a note that
the desktop viewer does not open it. All of this reads only the call's own
arguments; the tool still fetches nothing (§9).

**For the two browse sites, `baseUrl` is the parish page and is returned
unchanged.** Decided by the lead 2026-09-29: Archion and
Matricula take the parish URL from the caller's `baseUrl`, not from a
place-to-parish table in the tool. It beat that table because the
FamilySearch Wiki pages the caller already reads carry Archion and Matricula
parish links, while nothing in the repo sources such a table. That ruling still
holds. The tool maps no place to a parish.
The full behaviour is in §3.11.

### 3.3 `digital_newspaper_archive` requires `baseUrl`

Unlike the other nineteen sites, `digital_newspaper_archive` has no fixed
site-wide URL — it is an open bucket for whichever state/regional free
archive applies to the place being researched (Utah Digital Newspapers,
California Digital Newspaper Collection, …), and "which one is identified by
the `baseUrl` the caller passes, not by a per-state enum value. A single hard-coded URL would be wrong for
every place but the one it names. So for this site, `baseUrl` — the specific
archive's own search endpoint, from `locality-guide` output or a curated
link — is **required** (`{ ok: false, reason: "base_url_required" }` without
it, rather than a fabricated site-wide URL), and the site's table emits only
`q` from `givenName`, `surname` and `keywords` (space-joined, form-encoded as
`+` — see §3.6; any one of the three suffices). No facet or date parameter is
ever invented for these archives, so every call carries the standing note
that the date range must be set in the site's own UI (§3.1). Otherwise the
site takes the same path as every other — `RECOGNIZED_KEYS`, the attribute
notes, `no_attributes`.

### 3.4 Fixed parameters

Seven sites carry a parameter with no attribute behind it at all, applied on
every call regardless of `baseUrl` (§3.2):

| Site | Fixed parameter | Why |
|------|-----------------|-----|
| `myheritage` | `s=1`, `formId=master`, `formMode=1`, `useTranslation=1`, `exactSearch=` (empty), `p=1`, `action=query`, `view_mode=card` | The scaffolding the live search form emits alongside the query (§11.1). `action=query` was the one part the ported prose had right |
| `chronicling_america` | `dl=page` | Required — without it the search returns newspaper *titles* from the U.S. Newspaper Directory, not digitised pages |
| `archives_gov` | `dataSource=authority`, `availableOnline=false` | Scopes the catalog to person/org name-authority records, matching `personOrOrg` — without it the same field is read by the archival-description search instead |
| `library_archives_canada` | `DataSource=Genealogy\|Census`, `ST=SCTB` | Required by the search-form's own client JS to select the census/genealogy dataset before redirecting to the results endpoint |
| `italian_genealogy` | `terms=all`, `sf=all`, `sr=posts` | The exact fields present on the one confirmed-working search URL; omitting them was not tested and is not assumed safe |
| `openarch` | `lang=en` | The English UI's own hidden form field (measured 2026-10-22) — without it the hand-off lands on the Dutch UI |
| `geneteka` | `op=gt`, `lang=eng` | The search form's own hidden fields (measured 2026-12-10): `op=gt` runs the search, `lang=eng` keeps the English UI |

### 3.5 Free-text `keywords`

`givenName`/`surname` alone cannot express what the original prose could —
a record-type hint ("obituary"), a nickname, or an exact phrase. `keywords`
restores that for the eight sites whose search carries a free-text field:
`newspapers` (`query`), `chronicling_america` (`q`),
`digital_newspaper_archive` (`q`), `archives_gov` (`q`, the record-type slot
beside `personOrOrg`), `archive_org` (`query`), `american_ancestors`
(`Keywords`), `italian_genealogy` (`keywords`) and `last_seen` (`search`).
It is appended after the name, space-joined like the name itself. A caller
wanting an exact-phrase match includes its own quote marks in `keywords`
(e.g. `'"Patrick Flynn"'`); the tool does not add or strip quoting, only
templates and encodes whatever string it is given. `keywords` is not a
recognized attribute for the nine structured-field sites (`ancestry`,
`myheritage`, `findmypast`, `findagrave`, `billiongraves`, `digitalarkivet`,
`antenati`, `library_archives_canada`, `openarch` — whose `name` field is a
name search, not a keyword search) — supplying it there produces the
"not used by `<site>`" note (§3.1) rather than being silently absorbed
somewhere unexpected.

### 3.6 Encoding: space becomes `+`, not `%20` or a literal plus

Every value is encoded the way a browser's own search form submits one
(`application/x-www-form-urlencoded`): a space becomes `+`; everything else
is percent-encoded normally. This matters specifically for the sites whose
name is joined with a separator meant to render as a space —
`newspapers`/`chronicling_america`/`digital_newspaper_archive`'s query
fields. A first draft joined `givenName`/`surname` with a literal `+`
character and then ran the whole value through `encodeURIComponent`, which
escapes `+` to `%2B` — sending the receiving site a literal plus sign, not a
space between two words. The fix joins with a real space and lets the
encoding step turn it into `+`, so `"Patrick" + "Flynn"` becomes
`Patrick+Flynn` on the wire, not `Patrick%2BFlynn`. Structured-field sites
(`ancestry`'s underscore-joined `name=`, etc.) are unaffected — `_` needs no
escaping either way.

### 3.7 Numbers and empty strings

A year attribute must be an integer in `[1000, 9999]` — the shared
`isFourDigitYear` bound the FamilySearch search tools already apply, so one
rule serves both rather than two that drift; a year below 1000 is rejected
with a note. FindMyPast's two tuning knobs (`birthYearOffset`,
`placeProximityMiles`) are integers in `[0, 1000]`, and each applies only when
its slot (`birthYear`, a place) is set — a knob without its slot is not a
search term and does not count toward `no_attributes`. These checks reject
`NaN`, `Infinity`, scientific-notation nonsense (`1e21`) and fractional years
(`1845.7`) in one place rather than letting any of them reach the URL as a
literal string. A numeric attribute sent as a numeric string (`"1845"`) is
coerced to the number first, while a number in a string attribute is
rejected with a note. `attributes` itself is JSON-coerced when a model sends
the whole object as a string; a value that is still not an object yields
`no_attributes` with an error naming the shape. A string attribute is used
trimmed, so padding never reaches the URL. An empty string (`""`) is treated
identically to an absent attribute throughout — `attributes: { birthPlace:
"" }` must not produce `birthplace=`, and must not defeat a documented
fallback: `antenati`'s `localita`/`anno` fall back from birth to death
place/year when the birth value is empty, exactly as when it's absent
entirely, because the fallback is built on `str()`/`numYear()`'s own
empty-as-absent normalization rather than a bare `??` (which alone would
treat `""` as present and never fall through).

### 3.8 Unsupported site

A `site` value outside the supported set (whether a genuinely new site or a
free-text value the model invented) returns
`{ ok: false, reason: "unsupported_site", supportedSites: [...] }` naming the
supported values — never an invented URL. The MCP `inputSchema` also
enforces this as a closed enum, so this branch is reached only via the
exported function's non-enum-guarded call path (mirroring
`convert_calendar`'s `quakerMonth.era` guard).

### 3.9 Locale variants (`ancestry.co.uk`, `findmypast.co.uk`)

An optional top-level `locale: "us" | "uk"` (default `"us"`) selects the
country-domain variant for `ancestry` and `findmypast` — the issue's own
instruction is to handle these as a host argument on the existing entry, not
a duplicate site/parameter table, since both `.co.uk` domains were confirmed
to use the identical path and parameter names as their `.com` counterparts
(§9). `locale` only affects the Case B site-wide fallback — a supplied
`baseUrl` already names its own host and is used as-is regardless of
`locale`. Requesting `locale: "uk"` for a site with no UK variant is noted
(`notes: [...]`) when there is no `baseUrl` — the case where `locale` could
otherwise have had an effect. When `baseUrl` is supplied, `locale` is
silently inert with no note: the caller already named the exact host to
use, so there is nothing for the tool to have overridden.

### 3.10 Sites named in the launch scope with no template

Six of the fourteen sites named in the issue's own launch-scope list got no
template — each for a reason live research could not resolve, not an
oversight:

| Site | Why it has no template |
|------|------------------------|
| `byu.edu` | No verifiable structured search endpoint found behind the domain — a public search form posts to a dead-end redirect, and the only working query interface found is an undocumented, per-collection internal API with no way to confirm it is even the resource the wiki corpus's links point at |
| `nyu.edu` | Same: no confirmed genealogy-shaped structured search; the one plausible candidate (a library finding-aid search) is free-text-and-facets, not a name/date/place search, and could not be fetched at all (WAF-blocked) |
| `usgwarchives.net` | Unreachable from every network vantage point tried during verification (direct fetch and an independent third-party fetch proxy both timed out; a public uptime monitor independently reports it down). Even the last-known-good archived version of the site had only free-text per-state search, no structured fields |
| `uscis.gov` | Its one live endpoint (`genealogy.uscis.dhs.gov`) is a paid index-search **order** form, not a query interface — results come back as a mailed/emailed letter, not a results page |
| `italianparishrecords.org` | A browse-by-region directory (region → province → municipality → parish). No search form, text input or query parameter was found on the levels traversed during verification. Stated as what the traversal found, not as proof that none exists anywhere on the site — unlike the four rows above, this one records no probe that returned a negative, so it is the weakest of the six |
| `genealogycenter.info` | Live-verified as **POST-only**, not merely unconfirmed: its two top-level entry points (`results_gensurnames.php`, the surname file; `results_allsite.php`, the cross-database search) return byte-identical results for a real surname, no surname, and a nonsense surname supplied via GET query string — the same silently-ignored-parameter defect class as the FindAGrave fix (§4), confirmed live rather than assumed. One of the site's dozens of independent sub-databases (`results_mid90s.php?acsurname=`) does genuinely filter via a GET parameter, but that naming is specific to that one narrow dataset and does not generalize to a site-wide contract |

A site with no verifiable parameterized search gets the "not supported"
return, named — never an invented template. This list is not necessarily
permanent: `usgwarchives.net`'s unreachability and `byu.edu`/`nyu.edu`'s
ambiguous target endpoint are both re-checkable, and a future correction
follows the same one-edit-site path any other parameter correction does
(§4, §9).

---

### 3.11 Browse sites: `archion` and `matricula`

German church books are not name-indexed on these two sites. A researcher
reaches a record by browsing: parish → register type (baptisms, marriages,
burials, family registers) → the volume covering the year → the image. So
neither site has a search-URL template, and the tool treats both as **browse
sites**:

- `siteWideParams` returns `{}` and reads no attribute, so any attribute
  supplied is reported as unused (§3.1) and nothing is appended.
- A browse site is exempt from `no_attributes`: a call with `attributes: {}`
  is the normal case, not an empty search.
- With `baseUrl` — the parish page, or a register's viewer URL, taken from
  the wiki or the locality guide — the URL comes back unchanged apart from
  the `sid` strip every site gets (§3.2). Archion's viewer `cHash` survives.
  Any path on the site's host is accepted: the live parish page is
  `/de/alle-archive/<state>/<archive>/<deanery>/<parish>`, the viewer is
  `/en/viewer/churchRegister/<id>?cHash=…`, and the issue quotes wiki links
  of the form `/de/browse/?path=…`; the tool does not pattern-match any one
  of them.
- Without `baseUrl`, the site root (`https://www.archion.de/de/`,
  `https://data.matricula-online.eu/de/`) and a note that starts from the
  site's own place search, then confirms the jurisdiction. Matricula: Suchen → Ortssuche (`/de/suchen/`), the town as
  *Ort*, then confirm the diocese, which each parish result carries in its
  path. Archion: the home page's *Ortsname eingeben…* box, then confirm the
  parish from the archive / Dekanat / parish path under each register. Both
  were measured live 2026-11-13, with no login: Matricula's search for
  Ochtrup listed `muenster/ochtrup-st-lambertus`, and Archion's for
  Baiersbronn listed 37 registers under *Dekanat Freudenstadt / Baiersbronn*.
  The site's own front page passed as `baseUrl` (`/`, `/de/` or `/en/` on the
  site's host — `external_links_search` returns Matricula's) counts as no
  `baseUrl` and gets the same note.
  The place-search step goes in this note and not in the standing browse-path
  note, because the standing note rides every call. Put there, it would send a
  researcher who already holds the parish page to search for it. The cause was an
  alpha-feedback report of 2026-11-07. With only the old "open the parish page" note,
  the model filled the gap from memory with a diocese-first route through the
  parish list ("choose the Diocese of Münster … Find Ochtrup in the parish
  list"). The tester could not follow it, and found the Ochtrup register at
  once with Matricula's place search.
- For archion and matricula the caller can also call `catalog_search`, and name
  a filmed copy of the register by film number: center-only when
  `availableOnline: false`, offered for reading only when `true`, and with no
  claim about where it can be viewed when the field is absent. The tool itself
  makes no Catalog call.
- A standing note carries the browse path, so the caller relays exactly what
  to open rather than bare directions — the shape two alpha-feedback reports
  of 2026-09-22 and 2026-09-23 showed (the agent named "Archion → Baiersbronn → Familienbücher →
  Band II" with no link).
- `access`: `archion` is `subscription` (viewing the scans needs a paid
  pass); `matricula` is `free` — measured 2026-10-01: a parish page and the
  root both return HTTP 200 with no `cf-mitigated` header, with and without a
  user agent. Measured from one network vantage.

The tests build from two real pages fetched 2026-10-01: Baiersbronn's
Archion parish page (Dekanat Freudenstadt, 34 registers) plus a Baiersbronn
register in the viewer, and Aicha vorm Wald, a Catholic parish of the
diocese of Passau, on Matricula. Nothing proves that a returned URL opens
the right parish; the URL is the caller's own.

---

## 4. Per-site parameter tables (the ported prose)

Each site's table below is a straight port of the site-wide templates this
tool replaces, applying the corrections named in §1 where noted. The tables
live in code (`siteWideParams` in `build-external-search-url.ts`), not only
here — this section documents the same mapping the implementation embeds.

| Site | Base URL (Case B) | Fixed params | Parameters |
|------|--------------------|--------------|------------|
| `ancestry` | `https://www.ancestry.com/search/` | — | `name` (`givenName`_`surname` — positional: an absent half keeps its underscore, so a surname-only search is `name=_Flynn`), `birth` (`birthYear`), `birthplace` (`birthPlace`), `death` (`deathYear`), `deathplace` (`deathPlace`), `marriage` (`marriageYear`), `residence` (`residenceYear`_`residencePlace`, positional), `father`/`mother`/`spouse` (`{given}_{surname}` per relative, positional) |
| `myheritage` | `https://www.myheritage.com/research` | see §3.4 | `qname` (`Name fn.<givenName> fnmo.1 ln.<surname> lnmsrs.false` — one composite field, not two), `qevents-event1` (**one** event slot: `Event et.birth ey.<birthYear>`, falling back to `et.death ey.<deathYear>`, falling back to `et.any ep.<place> epmo.similar` from `birthPlace`/`deathPlace`/`marriagePlace`), `qevents=List` when an event ships. **The twelve flat parameters this row used to name were measured dead (§11.1)** — they produced an unfilled form. `marriageYear` and the four parent fields are not emitted and are reported unused: `et.marriage` and the `qrelatives-*` pointer form were never measured. The event attributes the slot drops (a death year or place beside a birth year, a place beside a death year, a second place) are reported in `notes`, so a caller does not log a place the search never used |
| `findmypast` | `https://www.findmypast.com/search/results` | — | `firstname`, `lastname`, `yearofbirth` (`birthYear`), `yearofbirth_offset` (`birthYearOffset`, only with `yearofbirth`), `keywordsplace` (`birthPlace`, falling back to `marriagePlace`, `deathPlace`, `residencePlace` — the site's one place field, so a marriage or death search scoped by `eventyear` can still name its place), `keywordsplace_proximity` (`placeProximityMiles`, only with `keywordsplace`), `eventyear` (`eventYear`), `fatherfirstname`, `motherfirstname` — ported exactly: the template names only `fatherfirstname`/`motherfirstname`, no `*lastname` counterpart |
| `findagrave` | `https://www.findagrave.com/memorial/search` | — | `firstname`, `lastname`, `birthyear` (`birthYear`), `deathyear` (`deathYear`). No place parameter — **removed by live verification**: `location` is a free-text autocomplete box whose real filter keys off a hidden `locationId` resolved from a dropdown, not the text itself; four different `location=` values (absent, a real place, a nonsense string, and the exact address copied from a matching result) all returned byte-identical result sets |
| `newspapers` | `https://www.newspapers.com/search/results/` | — | `keyword` (`givenName`+`surname`+`keywords`, space-joined), `date-start`/`date-end` (both from `searchYear` — a range splits, a single year sets both ends), `region` (`us-<postal>` from the state in `searchPlace`) and `county` (the segment before the state, `County` suffix stripped). **The former `query`/`dr_year`/`dr_place` on `/search/` were measured dead apart from `query` (§11.2).** A `searchPlace` naming no US state scopes nothing and says so in a note |
| `chronicling_america` | `https://www.loc.gov/collections/chronicling-america/` | `dl=page` (required — without it the search returns newspaper titles, not digitised pages) | `q` (`givenName`+`surname`+`keywords`, space-joined — **correction #2**: the site-wide template's `qs` is dead, `q` is what filters, §9) , `dates` (`searchStartYear`/`searchEndYear` → **`YYYY/YYYY`, correction #1** — not `start_date`/`end_date`), `fa` (`usState` → `location_state:<full lowercase state name>`, a postal abbreviation expanded — **correction #3**: the bare `location_state=` parameter does not filter, §9) |
| `digital_newspaper_archive` | none — `baseUrl` required (§3.3) | — | `q` (`givenName`+`surname`+`keywords`, space-joined; any one suffices) |
| `archives_gov` | `https://catalog.archives.gov/search` | `dataSource=authority`, `availableOnline=false` (scopes to person/org name-authority records; without them the same `personOrOrg` field is read by the archival-description search instead) | `personOrOrg` (`givenName`+`surname`, space-joined), `q` (`keywords` only — free text, not the name). No place parameter — **removed by live verification** (§9, correction #4): `geographicReference` is dead in the `authority` scope and empties the result set when combined with `personOrOrg` in either scope |
| `archive_org` | `https://archive.org/search` | — | `query` (`givenName`+`surname`+`keywords`, space-joined). No structured date/place fields — Dublin-Core metadata (creator/date/subject/title), not a vital-records schema |
| `billiongraves` | `https://billiongraves.com/search/results` | — | `GivenNames`, `FamilyName`, `EventBirthYear` (`birthYear`), `EventDeathYear` (`deathYear`). No place field exists on this site's form |
| `digitalarkivet` | `https://www.digitalarkivet.no/en/search/persons/advanced` | — | `firstname`, `lastname`, `birth_year_from`/`birth_year_to` (both set to `birthYear` — a range field, no separate single-year input), `birth_place` (`birthPlace`), `domicile` (`residencePlace` — the site's own name for a residence field, not birth or death) |
| `antenati` | `https://antenati.cultura.gov.it/search-nominative/` | — | `nome` (`givenName`), `cognome` (`surname`), `anno` (`birthYear`, falling back to `deathYear` — one year field for whichever civil/parish act matched; no verified way to also select which act type the year scopes to), `localita` (`birthPlace`, falling back to `deathPlace`) |
| `library_archives_canada` | `https://recherche-collection-search.bac-lac.gc.ca/eng/Home/Result` | `DataSource=Genealogy\|Census`, `ST=SCTB` (required by the search form's own client JS to select the census/genealogy dataset before the results redirect) | `FirstName`, `LastName`, `YearOfBirth` (`birthYear`). Deliberately omits `ProvinceCode`/`GenderCode`/`MaritalStatusCode` — coded `<select>` values with no verified string mapping, and no death data exists in a census (it records the living population at census time) |
| `american_ancestors` | `https://app.americanancestors.org/SearchResults/AdvancedSearch` | — | `Keywords` (`givenName`+`surname`+`keywords`, space-joined — **not** `Name.First`/`Name.Last`, confirmed non-binding via round-trip GET reflection testing), `Location` (`birthPlace`, falling back to `deathPlace`), `FromYear`/`ToYear` (both set to `birthYear`) |
| `italian_genealogy` | `https://www.italiangenealogy.com/forum/search` | `terms=all`, `sf=all`, `sr=posts` (the exact fields present on the one confirmed-working search URL — omitting them was not tested) | `keywords` (`givenName`+`surname`+`keywords`, space-joined). A phpBB forum, not a records database — no structured name/date/place fields exist anywhere on the site |
| `openarch` | `https://www.openarchieven.nl/search.php` | `lang=en` (§3.4) | `name` only: `givenName`+`surname` (hyphens inside a name part become spaces — a hyphen is the site's *exclude* operator, measured 2026-10-22 turning "Johanna-Willemina" into 542 unrelated rows against the 1 right baptism) plus the chosen event's year as a trailing `YYYY-YYYY` period — the site's own in-field syntax, echoed back as "from the period …"; a single year is passed as both ends. **The site's `eventtype`/`eventplace` URL filters are deliberately never sent** (measured 2026-10-22): `eventtype` matches record-level type values that church-book (DTB) records carry differently per archive, so a 1800 baptism found without it vanishes under `eventtype=Geboorte`; `eventplace` matches the place as each record spells it, so every form of a comma-qualified FamilySearch place returns nothing ('s-Gravenhage vs The Hague). A `notes` entry tells the user to narrow by event type and place on the results page, naming the supplied place. **One event per search**, marriage > birth > death — its year scopes the period, and the losing events' attributes are reported in `notes`. A call with a year/place but no name part refuses as `no_attributes` (a bare period is not a person search). Measured 2026-10-22: the name+period URL for Maijert Zwaan 1827 returns 3 rows including both 24-6-1827 Rijnsburg civil-marriage entries |
| `blm_glo` | `https://glorecords.blm.gov/s/advanced-search` | — | `searchTerm` only — the portal's embedded search app takes its route in this one parameter, so its value is the app's own query, form-encoded and then encoded again by the outer append: `/search?q=<surname given>&geostatecodes=<POSTAL>&documenttype=Patent&page=1&pageSize=25`. `q` is `surname`+`givenName`, space-joined (the site has one free-text box, no name fields); `geostatecodes` is the upper-case postal code from `usState`, present only when it resolves. A call with no name part refuses as `no_attributes` (a state alone is not a person search); a `usState` that resolves to a state outside the 30 public-land states refuses as `outside_coverage` (§5). Verified in a real browser 2026-11-11 (§10.1) |
| `geneteka` | `https://geneteka.genealodzy.pl/index.php` | `op=gt`, `lang=eng` (the search form's own hidden fields; §3.4) | `bdm` and `rid` (the same letter: `S` for a marriage, `B` for a birth, `D` for a death — the event chosen marriage first, then birth, then death, as `openarch`), `w` (the province code, §10.2), `search_lastname` (`surname`), `search_name` (`givenName`), `search_lastname2`/`search_name2` (`spouseSurname`/`spouseGivenName`, on a marriage search only), `from_date`/`to_date` (the chosen event's year less and plus 2). The province comes from the chosen event's place, then the other event places; a Polish place is first looked up in FamilySearch's place search, so an older form takes the province of the places it means today (§10.2); a place that does not end `<something>, Poland` (or Ukraine, Belarus, Lithuania) refuses as `place_unresolved`, and a call with no surname as `no_attributes` (§5). Verified against the live site 2026-12-10 (§10.2) |
| `last_seen` | `https://informationwanted.org/items/browse` | — | `search` only: `givenName`+`surname`+`keywords`, space-joined (the Omeka simple search; `q` is ignored, §10.3). Any other page of the site as `baseUrl` is swapped for this one (§3.2) |
| `archion` | `https://www.archion.de/de/` (the site root, returned only without `baseUrl`) | — | none — **browse, not search** (§3.11): the caller's parish `baseUrl` is returned unchanged |
| `matricula` | `https://data.matricula-online.eu/de/` (likewise) | — | none — **browse, not search** (§3.11) |

**Why `keywordsplace` defaults to `birthPlace` and `eventyear` is generic.**
FindMyPast's template pairs `yearofbirth`/`yearofbirth_offset` with
`keywordsplace`/`keywordsplace_proximity` immediately after it, which supports
filling `keywordsplace` from the birth place. `eventyear` has no
such pairing and no natural default, so it stays a generic field the caller
sets explicitly for a FindMyPast search targeting a different event (a
marriage or death search) — preserving the "the LLM decides which event the
search targets" judgment rather than the tool guessing.

**Why Newspapers.com's `dr_year`/`dr_place` are generic, not birth-specific.**
A newspaper search can target any event (birth announcement, marriage
notice, obituary): an obituary search fills this pair from the *death* window, not
birth. The tool does not guess which event a newspaper search targets; the
caller passes whatever year/place fits, and may pass a range string rather than a single year when
the exact year isn't known. That input contract is unchanged; what §11.2 changed
is how it is emitted — a range now splits across `date-start`/`date-end` rather
than riding in one dead `dr_year`.

**Death/marriage fields on Ancestry.** The tool's `ancestry` case includes
`death`/`deathplace`/`marriage` as documented parameters, documented
as parameters of the site's own template, not only the `birth`/`birthplace`/`residence`/
`father`/`mother`/`spouse` of a single example URL. No `marriageplace` parameter was ever
documented for Ancestry, so none is ported — inventing one would not be a
faithful port.

### 4.1 Access classification per site

The static `access` value each site returns (§3.1). `digital_newspaper_archive`
returns the class value state archives carry generally, `"free_bot_protected"`,
for whichever archive `baseUrl` names — **not verified per archive** — and
refuses a `baseUrl` on another supported site's own domain (`invalid_base_url`
naming that site, §3.2). That refusal covers the other twenty sites and
nothing else: a **subscription archive outside** the twenty-one still receives the
class default, measured 2026-09-15 returning `free_bot_protected` for
genealogybank.com, newspaperarchive.com, newsbank.com and
britishnewspaperarchive.co.uk. This matters because a caller must not raise
access for a site the tool reports as free, so the value
cannot be silently wrong — the site's permanent note therefore states that the
classification is the class default and not a fact about this archive. An
earlier draft of this section claimed the constant "can never be handed out for
a subscription site"; that was false for every host outside the fifteen (review
round 5).

| Site | `access` |
|------|----------|
| `ancestry`, `myheritage`, `findmypast`, `newspapers`, `archion` | `subscription` |
| `chronicling_america`, `digital_newspaper_archive`, `library_archives_canada`, `openarch`, `last_seen` | `free_bot_protected` |
| `findagrave`, `archives_gov`, `archive_org`, `billiongraves`, `digitalarkivet`, `antenati`, `american_ancestors`, `italian_genealogy`, `matricula`, `blm_glo`, `geneteka` | `free` |

`library_archives_canada` moved into `free_bot_protected` on 2026-09-15: the
collection-search host answers HTTP 403 with `cf-mitigated: challenge` and a
Cloudflare "Just a moment..." interstitial on the results URL, `/eng` and `/`,
under three different user agents including none. That is the same measurement
that places `chronicling_america` in this tier, and the tier exists so a blocked
capture is narrated as expected rather than logged as a nil. Measured from one
network vantage; a second vantage would settle it.

`last_seen` entered the tier on 2026-12-21: from one vantage, every scripted
curl request to informationwanted.org (with a browser user agent) got HTTP 403
from "BitNinja Captcha Server", a human-only CAPTCHA, while Claude's WebFetch
reached an item page on another run. A capture can be blocked, so it narrates
as expected (§10.3).

`openarch` entered the tier on 2026-10-22 on a different shape of evidence: no
challenge — the results URL returns HTTP 200 with full result content and no
`cf-mitigated` header from four check-host.net regions (a plain client, no
browser UA) and through a rendering proxy — but two further vantages (a
residential ISP and a cloud fetcher) had the TCP connection dropped outright,
an IP-range block stronger than a challenge. The tier's purpose is the same: a
capture blocked from an affected network narrates as expected rather than as a
nil.

---

## 5. Errors / edge cases

| Condition | Behavior |
|-----------|----------|
| `site` outside the supported values | `{ ok: false, reason: "unsupported_site", supportedSites: [...] }` |
| `site: "digital_newspaper_archive"` with no `baseUrl` | `{ ok: false, reason: "base_url_required" }` |
| `baseUrl` is supplied but is not an absolute `http(s)` URL (a plain label, a `javascript:`/`data:` value, a relative path) | `{ ok: false, reason: "invalid_base_url", errors: [...] }` — a caller error, not a URL the tool can build onto. Checked on the trimmed value, so leading/trailing whitespace neither fails the check nor reaches the built URL |
| `baseUrl` is not a string (an array, a number) | `{ ok: false, reason: "invalid_base_url" }` naming the type — never a thrown `TypeError` |
| `baseUrl`'s host does not belong to `site` (a MyHeritage link with `site: "ancestry"`), or is a host the site retired (`chroniclingamerica.loc.gov`) | `{ ok: false, reason: "invalid_base_url" }` naming both hosts (§3.2) |
| `chronicling_america` with `searchStartYear` after `searchEndYear` | no `dates` window; `notes` says the start is after the end |
| `chronicling_america` window entirely outside 1798–1963 | `{ ok: false, reason: "outside_coverage" }` — a URL for it could only log a nil as evidence of absence; a window that only partly overlaps succeeds, with a note |
| `blm_glo` with a `usState` outside the 30 public-land states (the 13 original states, TX, KY, TN, VT, ME, WV, HI, and DC) | `{ ok: false, reason: "outside_coverage" }` — BLM GLO holds no federal patent there, so a URL could only log a nil as evidence of absence |
| `blm_glo` `baseUrl` on any path but `/s/advanced-search` (the legacy `/search/default.aspx` and `/results/default.aspx`, or the portal root) | `{ ok: false, reason: "invalid_base_url" }` — the legacy paths 301 to `/s/` and drop every parameter, and no other portal path reads `searchTerm`, so the search would run unscoped (§10.1) |
| `geneteka` with no event place ending `<something>, Poland` (or Ukraine, Belarus, Lithuania) — a historical form such as `…, Galicia` or `…, Silesia, Prussia, Germany`, a bare country, or no place at all | `{ ok: false, reason: "place_unresolved" }` — the site needs its province code, and a search without the right one returns 0 rows where the record exists (§10.2); the error names the place form to pass. Checked before the surname |
| `geneteka` with a surname and a Polish place that names no province after its place lookup (§10.2): an older FamilySearch form whose places lie in more than one province today, or have no current form; a place whose text names no province (`Przemyśl, Przemyśl, Poland`); or a lookup that failed | `{ ok: false, reason: "place_unresolved" }`, one error per Polish place — naming the current places an older form means, or saying to try again after a failed lookup — then the place rule. A failed lookup never falls back to the text, which would bring the wrong province back, and a failed or disagreeing lookup on the chosen event's place never hands over to another event's place. Checked after the surname, so a call with no surname makes no lookup |
| `geneteka` with no `surname` | `{ ok: false, reason: "no_attributes" }`, with a note — a given name alone runs no search on the site |
| `findmypast` call carrying only a tuning knob (`birthYearOffset` / `placeProximityMiles`) | `{ ok: false, reason: "no_attributes" }` — a knob without its slot searches nothing |
| `attributes` is a JSON string | coerced to the object first; if the result is still not an object, `no_attributes` with an error naming the type |
| every supplied attribute is rejected by its validator (`{ birthYear: 99999 }`) | `no_attributes`, with each rejection note carried in `errors` so the caller learns why |
| two attributes compete for a site's single field (`antenati`'s `anno` from `birthYear`/`deathYear`; `findmypast`'s `keywordsplace`) | the first valid one is used; `notes` names each one shadowed |
| a key this call sets is already in `baseUrl`'s query | replaced, not duplicated; `notes` names the key (§3.2) |
| `attributes` has no field the target site uses at all (e.g. `site: "ancestry"` with only `eventYear` set) | `{ ok: false, reason: "no_attributes", errors: [...] }` — an empty search is not a URL worth presenting |
| `attributes` has fields but every one is an empty string | same as above — empty string never counts as a supplied value (§3.7) |
| `baseUrl` carries an existing `sid` parameter (any case) | stripped before appending; not an error |
| `baseUrl` carries a `#fragment` | the appended query lands before it; the fragment is preserved at the end of the URL |
| A year attribute is `NaN`/`Infinity`/non-integer or outside `[1000, 9999]` (the shared `isFourDigitYear` bound; a year below 1000 is rejected) | treated as absent, not stringified into the URL; `notes` flags it as supplied but not a valid year |
| A FindMyPast tuning knob (`birthYearOffset`, `placeProximityMiles`) is `NaN`/non-integer or outside `[0, 1000]` | treated as absent; `notes` flags it as supplied but not a valid number |
| A string attribute (including `usState`) is supplied with a non-string value | treated as absent; `notes` flags it as supplied but not a usable string |
| `chronicling_america` with only one of `searchStartYear`/`searchEndYear` producing a valid year (the other absent, `null`, or out of range) | no `dates` window is applied; `notes` says both ends are needed |
| FindMyPast call with name/place but no `birthYear`/`eventYear` | succeeds; `notes` flags the search as unscoped by year |
| A supplied attribute the target site doesn't read (e.g. `keywords` on `ancestry`) | succeeds; `notes` flags the attribute as unused |
| Any relative-name field given with only given-name or only surname (e.g. `fatherGivenName` but no `fatherSurname`) | the joined value uses whichever half is present — not an error |
| `archion`/`matricula` with `attributes: {}` | succeeds — a browse site appends nothing, so it is exempt from `no_attributes` (§3.11) |
| `archion`/`matricula` with no `baseUrl` | succeeds with the site root; `notes` leads through the site's place search to the parish |

---

## 6. Non-goals / persistence

- **Writes nothing and reads no project.** The MCP tool
  (`buildExternalSearchUrlTool`) is the pure build (`buildExternalSearchUrl`): no
  log entry, no stored-place or stored-collection check, no plan-item
  check, no `captureSteps`. The schema declares no project or plan-item argument,
  no `standardPlace`, `awaitingCapture` or `notAwaitedBecause`.
- **Does not decide which event a search targets, or which of two disputed
  values is right.** Those are the caller's judgments: the tool receives
  already-decided attribute values and templates them.
- **Does not fetch or validate that the URL resolves.** String
  construction; the only network call is a `geneteka` call's place lookup,
  which reads FamilySearch's public Places API and never the built URL
  (§10.2, §9). It does check that `site` and `baseUrl`
  agree by host family, and refuses a retired host (§3.2) — both decidable
  from the call's own arguments, so neither is left to the caller's judgment.
- **A future addition to the launch-scope list follows the same path.** The
  per-site table in §4 is additive, so a new site (or a re-check of one of
  the six in §3.10) extends it without touching this spec's existing rows.

---

## 7. Test plan (vitest)

- **One passing case per site** — the twenty-one rows in §4, each producing the
  documented parameter names with the correct join/encoding.
- **openarch's one-event slot** — the chosen event's year rides as a
  `YYYY-YYYY` period inside `name`, and no `eventtype`/`eventplace` parameter
  is ever emitted; marriage wins over birth wins over death (each precedence
  hop pinned), losing attributes get notes and the winning event's own never
  do, hyphens in name parts become spaces, and a year/place-only call refuses
  as `no_attributes` with a note saying why.
- **Chronicling America's corrections** — `dates=YYYY/YYYY` (never
  `start_date`/`end_date`), and `q` (never `qs`).
- **`keywords`** — appended on the eight free-text sites; produces a "not
  used" note on a structured-name site; an exact quoted phrase survives
  encoding unmangled.
- **`searchYear` accepts a range** — a hyphenated string passes through
  unparsed.
- **`sid` is never emitted** — no per-site table includes it, a `baseUrl`
  carrying `?sid=abc123&foo=bar` has `sid` stripped but `foo` preserved, and
  the strip is case-insensitive (`SID`, `Sid`).
- **`baseUrl` append edge cases** — both join characters (`?`/`&`); a
  `#fragment` is preserved after the appended query, not before it; an
  existing query containing a literal `?` is preserved whole; an
  already-encoded existing value is not re-encoded; a valueless flag
  parameter (`?flag`) survives without gaining a spurious `=`; the site's
  fixed parameters (§3.4) are applied even when `baseUrl` is given.
- **`digital_newspaper_archive`** — `baseUrl` required; omitting it is
  `base_url_required`; with it, only `q=<given>+<surname>[+<keywords>]` is
  appended, and a facet/date parameter is never invented even if
  `attributes` supplies `searchStartYear`/`usState`.
- **Unsupported site** — `supportedSites` names exactly the twenty-one supported
  sites.
- **Browse sites** — the Baiersbronn Archion parish page and a Baiersbronn
  viewer URL (`cHash` kept) come back unchanged with `access: "subscription"`
  and the browse-path note; a Matricula Catholic parish page comes back
  unchanged with `access: "free"`; no `baseUrl` gives the site root and a
  no-parish note naming the site's place search, which a parish `baseUrl`
  never carries; supplied attributes are noted unused; a `baseUrl` on the
  other site's host (or ancestry.com) is `invalid_base_url`; a search site
  with `attributes: {}` is still `no_attributes`.
- **No project state**: given a stale project argument, `planItemId` and
  `standardPlace`, the tool writes nothing, refuses nothing, returns no `logId`
  or `captureSteps`, and makes no project-store call; the schema declares none
  of the project inputs.
- **`no_attributes`** — a site with every one of its own parameters absent
  (or present only as empty strings) is rejected rather than returning a
  bare site URL.
- **Empty strings and non-finite numbers** — an empty `birthPlace` does not
  reach the URL; an empty `birthPlace` still falls through to `deathPlace`
  on `antenati`; `NaN`/`Infinity`/`1e21`/`1845.7` are all rejected.
- **Unused-attribute notes** — a supplied attribute the target site doesn't
  read produces a note naming it; an attribute the site does read produces
  no such note.
- **Relative names, partial** — only `fatherGivenName` set still produces a
  `father`/`father_first` value from that half alone.
- **`blm_glo`** — McElwee/Fabbie/"Montana" builds the §10.1 browser-verified
  URL character for character, and `MT` or a comma-qualified Montana place
  builds the same one; reserved characters in a name stay inside the inner
  `q`; no `usState` is nationwide with a note; an unresolvable one drops the
  facet with a note; a state with no name is `no_attributes`; every
  state-land state, DC and a comma-qualified Pennsylvania place refuse as
  `outside_coverage`, and the public-land edges (Ohio, Alaska) build.
- **`geneteka`** — a marriage takes the spouse as the second person and the year ±2; a birth and a death take `B` and `D`; a birth with a place and no year has no dates; Polish letters are sent as UTF-8; each of FamilySearch's sixteen province names, a Voivodeship/województwo form, Warszawa (`71wa`) and Ukraine, Belarus and Lithuania map to their codes; older FamilySearch forms take the province of the places they mean today (interwar Toruń `02kp`, interwar Siedlce `07mz`, 1921–1939 Mielec and 1945–1975 Przecław `09pk`, 1945–1975 Siedlce `07mz`), and a place the search calls current, or no FamilySearch form, is read from its text; an older form now in Ukraine gives `21uk`, and one now outside Poland and its three neighbours refuses; an older form whose places disagree (a current place and an older one sharing its text included) or have no current form, a failed lookup and a Polish place not looked up refuse as `place_unresolved`, and a failed or disagreeing lookup on the chosen event's place refuses rather than take another event's place, while a Galician chosen place still hands over; Prussian, Austrian and German forms (`Breslau, Silesia, Germany` included), a 1975–1999 shape, a bare country and a place outside Poland refuse as `place_unresolved`; no place refuses before no surname; `build-external-search-url-lookup.test.ts` covers the lookup itself: an exact match after Unicode normalization and case, a form typed without Polish letters or ending `Polska`, every matching place checked (an older place sharing a current place's text, a city and its district both current), no reps fetch for a current match, a failed search or reps fetch as a fault, the FS budget refusal passed through, no lookup for another site, a call with no surname or a Ukrainian place, and a stop at the first place that names a province; a province taken from another event's place says so; a losing event's year gets a note.
- **`last_seen`** — name and keywords join `search` (never `q`); a year and a
  place add no parameter and are noted as unused; no name and no keywords is
  `no_attributes`; the home page as `baseUrl` (with or without the trailing
  slash, `www.`, `http:`), an item page, an exhibit and `/search` become
  `items/browse` with a note and no `http:` note; an `items/browse` `baseUrl`
  is used as given; `digital_newspaper_archive`
  with an informationwanted.org `baseUrl` is `invalid_base_url` naming
  `last_seen`.
- **`access` classification** — every supported site returns the value in
  §4.1's table; `american_ancestors` returns `"free"` and still carries the
  results-viewing note; `digital_newspaper_archive` returns
  `"free_bot_protected"` regardless of which archive `baseUrl` names.

---

## 8. Wiring

Standard MCP tool: implementation in
`src/tools/build-external-search-url.ts`, schema added to `allToolSchemas` in
`src/tool-schemas.ts`, dispatch in `src/server.ts` (to
`buildExternalSearchUrlTool`), name in `manifest.json`'s `tools` array,
`docs/catalog.md` tool table row (and its tool-count line). Signals its failure modes
by returning `ok: false`, so it is listed in `tool-result.ts`'s
`OK_FALSE_IS_FAILURE` and, since it writes no document (§6), in
`NOT_A_DOCUMENT_WRITER`. camelCase at the boundary.

`SUPPORTED_SITES` (and the `site` enum in the MCP schema) is **derived from
`Object.keys(SITE_BASE_URL)`** (plus `digital_newspaper_archive`, handled
separately since it has no fixed base URL) — deliberately **not** from the
`external_site` enum in `docs/specs/schemas/enums.schema.json`,
even though that enum is the closed list of persisted `site` values. An early draft derived `SUPPORTED_SITES`
from the enum directly; the enum reserves room for launch-scope sites this
tool has no `siteWideParams` case for yet (§3.10), so a site valid under the
enum but unimplemented here passed the `isSupportedSite` guard and then
crashed on `Object.values(undefined)` the first time `siteWideParams`'s
switch fell through with no matching case — reproduced by appending a site to
the enum with no matching implementation. `SITE_BASE_URL` is a `Record` typed
with exactly the switch's implemented keys, so `Object.keys` of it can never
diverge from what `siteWideParams` actually handles; a test asserts
`SUPPORTED_SITES` stays a subset of the `external_site` enum in `enums.schema.json` (catching
a spelling drift) without reintroducing the crash risk. `Object.keys(...)` is
an identifier expression, not a hand-typed string-literal array, so
`tests/packaging/tool-schema-enums.test.ts`'s literal-array scan (which
flags a near-miss hand-typed copy of a closed enum) does not flag this
derivation.

---

## 9. What nothing checks

**No unit test, and no CI job, confirms a parameter name actually binds at
the live site.** A vitest case asserts the tool's own constant against
itself — it would pass identically whether `q` or `qs` were the real
Chronicling America parameter. That is exactly how the dead `qs` shipped
through the initial version of this same PR: `qs` was carried over from the
pre-existing template, the earlier live measurement behind
correction #1 (§1) held the search term fixed while varying only the date
parameters, and so never exercised `qs` itself. No unit test or CI job binds
any of this tool's other fourteen parameter tables against a live site
either — a vitest case can only assert the tool's own constant against
itself. The six sites ported from the original prose (`ancestry`,
`myheritage`, `findmypast`, `findagrave`, `newspapers`,
`digital_newspaper_archive`) were ported from prose that was itself never
mechanically checked against the live sites. Three of them have since been
checked (§10): `ancestry` and `findmypast` on their `.co.uk` variants, whose
parameter names were confirmed to be the `.com` ones, and `findagrave` in the
`location` fix. The remaining three — `myheritage`, `newspapers` and
`digital_newspaper_archive` — were measured on 2026-09-24/25 and are recorded in
§11. **All three were wrong** — `myheritage` and `newspapers` outright,
`digital_newspaper_archive` on every Veridian archive though not on Solr ones —
and the port itself is the finding: see §11's opening. The eight sites added in this PR were each checked
live once before being written in, at one of the two confidence tiers §10
records — narrower than a CI-enforced check, but not the same
unaddressed-risk category as the three unchecked ports.

**The one live check this PR does record**, from review (2026-09-09), against
the exact URL shape `chronicling_america`'s Case B branch builds:

```
qs=Patrick%2BFlynn -> of = 6,950,625   (same as no term parameter at all)
q=zzzqqqxyzzz      -> of = 0            (a nonsense term returns zero — q filters)
qs=zzzqqqxyzzz     -> of = 6,950,625   (a nonsense term returns everything — qs does not)
```

`qs` returns the same corpus total regardless of what it's set to; `q` does
not. This is why §4's table now emits `q`. This check was not independently
re-run while implementing the fix: loc.gov's bot protection
returns a Cloudflare challenge page
to a non-browser client, which is what a direct request from this
environment received when re-verification was attempted. The measurement
above is taken on trust from the reviewer's own reported numbers, not
independently reproduced here; if it is ever wrong, the fix is the same
one-line change back, at the same single edit site.

**A second, independent attempt to re-verify (review round 2, same day) hit
the same Cloudflare wall.** So the claim now rests on exactly one live
measurement, by one person, made once, and two separate later attempts by
two different parties to check it independently were both blocked by the
same bot protection this correction exists to work around. That is not
weaker evidence than it was — the original measurement is unchanged — but it
means "confirmed" would overstate it: nobody but the original reviewer has
ever seen `q` bind and `qs` fail to, and if that one measurement is wrong,
this tool, its spec and its tests all now encode the same error. Treat any future re-measurement (by someone with
a working browser session against loc.gov) as the first independent check
this claim has ever had.

**Re-measured independently (review round 4, 2026-09-15), by two passes:**
`qs` dead (23,814,389 unchanged under a nonsense value), `q` live (0),
`dates=1907/1910` live, `start_date`/`end_date` dead, and the percent-encoded
`dates=1900%2F1910` behaves identically to the literal slash. The warning
above is discharged: the `q`/`dates` claims now rest on three measurements
by two people.

**The same round found the third parameter dead — correction #3.** The bare
`location_state=pennsylvania` parameter leaves the hit count unchanged on two
different queries (401,243 → 401,243; 2,101 → 2,101), while the facet form
`fa=location_state:pennsylvania` filters (8,045; 16) and is the form loc.gov's
own `search.facet_limits` names. It fails both of the nonsense-value tests
that declared `qs` dead. §4's table now emits `fa=location_state:<name>`. The
value is the full lowercase state name — `fa=location_state:ny` measures 0 —
so the tool expands a postal abbreviation. The colon is emitted literally
(RFC 3986 permits it in a query; that is the shape measured).

**The multi-word state facet is now verified** (review round 5, 2026-09-15), by
two independent passes on different queries: `fa=location_state:new+york`
returned 26,358 and 8,370, and `fa=location_state:district+of+columbia`
returned 59,984, each well below the same query's unfacetted count. The
form-encoded space binds. The facet is also case-insensitive
(`Pennsylvania` = `pennsylvania`).

**Resolved 2026-09-25** (§11.2). This section long carried Newspapers.com's
`dr_year` hyphenated range (`1880-1905`) as the one claim with no recorded
measurement. The verdict on what ships is plain: **`dr_year` filters nothing —
range or single year — and the tool still emits it.** The live site takes
`date-start` and `date-end` separately, so there is no single date parameter for
a range to be a shape *of*. The original *question* was therefore also ill-posed,
worth noting as a class: one that presupposes a parameter exists cannot be
settled by measuring harder.

**Correction #4 — `archives_gov`'s place parameter is dead in the scope the
tool ships, and poisons the search in either scope** (2026-09-15, against the
catalog's own `proxy/records/search` backend, the endpoint its UI calls). The
tool pairs `dataSource=authority` with `geographicReference`, and:

| query | `authority` | `description` |
|---|---|---|
| `geographicReference=Pennsylvania` | 0 | 164,604 |
| `geographicReference=zzqqnonsense` | 0 | 0 |
| `personOrOrg=Flynn` | 19 | 43 |
| `personOrOrg=Flynn` + `geographicReference=Pennsylvania` | 0 | 0 |

So the field fails the nonsense-value test in the shipped scope (a real value
and a nonsense value both return nothing), and combining it with the name field
empties the result set in **both** scopes. It is no longer emitted, the same
remedy FindAGrave's `location` got. A supplied `birthPlace`/`deathPlace` is now
reported as unused rather than silently costing the researcher every hit.

Left as it is, and flagged rather than changed: `dataSource=authority` itself.
That scope is the catalog's name-authority index of record **creators**, where
NARA's own default is `description`, the archival descriptions that hold
records — `personOrOrg` returns 19 against 43 for Flynn, 89 against 10,420 for
Lincoln, 439 against 53,826 for Smith. §4's table argues the authority choice
deliberately, so switching it is the author's call and not a review's; what the
review does require is that a near-always-nil search say so, which `SITE_NOTES`
now does.

Any future correction to a parameter name discovered the same way — by
someone with a real browser and reproducible counts, not by re-reading
the source more carefully, should be recorded here the same way: the
measurement, the date, and which of the two nonsense-value checks a false
positive would need to fail.


### 9.1 Collection IDs on Case A URLs are not checked

A correctly-built URL can still search the wrong collection. The tool appends
correctly-named parameters to a caller-supplied `baseUrl` and cannot know that
collection 9093 is Michigan marriages rather than New York deaths, so nothing
in the tool relates a collection id to what it indexes. The caller sources
`baseUrl` from `external_links_search` or a locality guide, and the tool builds
a `baseUrl` naming the wrong collection as given.

## 10. Live checks for the eight launch-scope sites and the FindAGrave fix (2026-09-11)

Each of the eight sites added to the launch-scope table (§4) was checked
live before being written into the tool, at one of two confidence levels —
recorded honestly per site rather than uniformly, since they were not all
verified the same way.

**Full end-to-end verification (parameter names AND real, filtered matching
results confirmed):**

- **`digitalarkivet`** — `?firstname=Ole&lastname=Hansen&birth_year_from=1850&birth_year_to=1860`
  returned a real results page ("Your search resulted in 10,000 hits") with
  working pagination echoing the same parameter names back.
- **`antenati`** — `?cognome=Strada&nome=Giovanni&anno=1850&localita=Milano`
  returned "Pagina 1 di 175" with live faceted given-name/surname data. The
  four candidate range-parameter spellings tried (`anno_da`/`anno_a`,
  `dal`/`al`, `dataDa`/`dataA`, `from`/`to`) were tested and confirmed to have
  **no effect** — only the single `anno` field works, which is why the table
  has no separate year-range input.
- **`italian_genealogy`** — `?keywords=Rossi&terms=all&sf=all&sr=posts`
  returned "Search found 858 match(es)" against the live forum.
- **`archive_org`** — `advancedsearch.php?q=creator:(Mark+Twain)+AND+date:[1870-01-01+TO+1885-12-31]&output=json`
  returned only correctly-dated matches; a genealogy-relevant query
  (`q=subject:(genealogy)+AND+title:(Smith family)`) returned genuinely
  on-target family-history book titles. The bare UI path (`archive.org/search?query=`)
  is confirmed as the real parameter name via its being the actual redirect
  target of the legacy `search.php?query=` URL, though its own rendering
  could not be directly confirmed (client-rendered SPA) — the tool builds the
  UI path (§4), not the verified JSON API path, since the caller hands a
  human a browsable link.
- **`ancestry` (`locale: "uk"`)** — `ancestry.co.uk/search/?name=John_Smith`
  returned a real results page (title `John Smith - Ancestry.com`, hundreds
  of on-target name occurrences); `name`, `birth`, `birthplace`, `death`,
  `deathplace`, `marriage`, `father`, `mother`, `spouse` were each confirmed
  individually to survive the domain's redirect/canonicalization, with
  near-identical result counts to the same query against `ancestry.com`.

**Parameter names confirmed from the site's own live form or shipped
production JavaScript, but end-to-end result filtering NOT independently
confirmed** (each is a client-rendered app that a non-browser fetch cannot
exercise past the page shell):

- **`archives_gov`** — `personOrOrg`, `q`, and the
  `dataSource`/`availableOnline` fixed params are the field ids the National
  Archives Catalog's own currently-shipping JS bundle wires into its query
  string (read directly from the production bundle, not guessed).
  `geographicReference` is in that bundle too but is **no longer emitted** —
  correction #4 below measured it dead in the shipped scope. Reading a field id
  out of the bundle establishes that the name is real, **not** that it binds in
  the scope the tool pairs it with; that gap is what correction #4 closes and is
  worth carrying to the other sites listed here.
- **`billiongraves`** — `GivenNames`, `FamilyName`, `EventBirthYear`,
  `EventDeathYear` are confirmed two ways: the live form's own `<input
  name=...>` attributes, and the exact submit-handler object decompiled from
  the site's own shipped JS. No place field exists on this form at all.
- **`american_ancestors`** — `Keywords`, `Location`, `FromYear`, `ToYear`
  confirmed to bind by GET round-trip: each value came back reflected in the
  search form's own `value=` attribute (the paragraph below records the two
  name fields that did **not**). Result filtering behind the client-rendered
  app is unconfirmed.
- **`library_archives_canada`** — `FirstName`, `LastName`, `YearOfBirth`,
  and the required `DataSource`/`ST` fixed params were read directly out of
  the search form's own shipped JavaScript (`fnResultRedirect()`), which
  names the exact results-endpoint URL and field set. The results endpoint
  itself returned a Cloudflare JS challenge to every non-browser request
  tried, so the live-filtering step is unconfirmed.
- **`findmypast` (`locale: "uk"`)** — both `findmypast.com` and
  `findmypast.co.uk` returned identical Cloudflare challenges to every direct
  fetch attempt, so neither could be checked by fetching a live results page.
  Instead, Google's search index was checked for real, previously-crawled
  production URLs on the `.co.uk` domain itself — several were found using
  `firstname`, `lastname`, `firstname_variants`, `yearofbirth`,
  `yearofbirth_offset`, `keywordsplace` at the same `/search/results` path
  this tool already uses for `.com`. `fatherfirstname`, `motherfirstname`,
  and `keywordsplace_proximity` did not happen to appear in any crawled URL
  found this way — carried over from the `.com` table on the strength of
  every other field matching, not independently confirmed on `.co.uk`.

**A field confirmed NOT to bind, so it was excluded rather than shipped as a
silent no-op** (this is the `american_ancestors` `Keywords`-instead-of-`Name.First`/
`Name.Last` decision in §4): a GET request's `Name.First=John&Name.Last=Smith`
was round-tripped and checked against the search form's own `value=`
reflection in the response — it came back blank in every encoding tried
(dotted, bracketed, bare), while `FromYear`, `ToYear`, `Location`, and
`Keywords` all correctly reflected the values passed. A raw POST with the
same field names produced the same blank-form result. This is the same
failure class as the FindAGrave `location` fix below: a field that looks
right and is silently ignored by the live site.

**The FindAGrave `location` fix (§4).** `firstname`, `lastname`, `birthyear`,
`deathyear` were reconfirmed live and are exact-match filters — a
nonsense-lastname test returned zero results against a real-name test's 20,
and every one of 20 same-query results carried exactly the requested birth
and death years. `location`, by contrast, produced **byte-identical** result
sets (same 20 memorial IDs, same order) across four different values: no
`location` at all, a real place name, a nonsense string, and the exact
address copied verbatim from one of the actual matching results. The
rendered page's own markup explains why: the visible `location` input pairs
with a separate hidden `locationId` field that a client-side dropdown
widget — not the free-text box — actually populates, so a bare place-name
string submitted via URL has no path to the real filter. Removed rather than
kept with a caveat, since a parameter confirmed to do nothing is worse than
one merely unverified.

**Not attempted for any of the above:** re-running any check a second time,
or from a different network/IP to rule out this environment's own network
conditions as a confound (relevant specifically to the sites blocked by
Cloudflare/WAF challenges here). Each site above is one measurement, by one
session, on one day (2026-09-11) — the same evidentiary caveat §9 already
states for Chronicling America applies identically to all of these.

### 10.1 `blm_glo` — the GLO Portal (2026-11-11)

**Full end-to-end verification, in a real browser (one operator, one
network, one day).** The legacy URLs (`/search/default.aspx`,
`/results/default.aspx?searchCriteria=…`) 301 to the Salesforce "GLO
Portal" at `/s/` and drop every parameter, so neither legacy shape is
templated. The portal's search is a separate app embedded in a frame
(`glo-entry-prod.blm.gov/ui`, Cloudflare-fronted, results fetched with a
guest token from `/ui/func/dsto/api/search`). Its code reads `q`, `page`,
`pageSize`, and treats every other key as a facet with `|`-joined values.

- The portal's own search box produced
  `/s/advanced-search?searchTerm=%2Fsearch%3Fq%3DMcElwee%26page%3D1%26pageSize%3D25`.
- Applying the State and Document Category filters in the UI gave a
  **fragment** URL, `/s/advanced-search#/search?q=*&geostatecodes=MT&documenttype=Patent&page=1&pageSize=25`,
  which reproduced in a private window. This tool cannot build a `#` form,
  so the facets were tested inside `searchTerm` instead:
  - `…?searchTerm=%2Fsearch%3Fq%3DMcElwee%2BFabbie%26geostatecodes%3DMT%26documenttype%3DPatent%26page%3D1%26pageSize%3D25`
    listed FABBIE S MCELWEE (Patentee), Serial Patent, Accession
    SER-569015, 02-24-1917, Broadwater County, Montana — the patent an alpha tester found
    with the legacy URL.
  - The same URL with `geostatecodes%3DPA` returned "No results found
    with these parameters" — so the state facet binds; it is not ignored.
- No login and no challenge page in the browser or the private window →
  `access: "free"`. A headless Chromium got an empty results page (the
  embedded app's config request 404ed), so an automated check of this site
  cannot stand in for a browser one.

**Not checked:** other states' facet values beyond MT and PA (the facet
takes the postal code the UI itself emitted); `documenttype` values other
than `Patent`; a second network or day.

### 10.2 `geneteka` — the Polish Genealogical Society index (2026-12-10)

Why this site: Polish parish marriages that FamilySearch has not indexed are
often on Geneteka, and `external_links_search` for Poland does not list it, so
without a site here the tools never reach it.

The search page (`index.php?op=gt&…`) draws its table in the browser: its script
passes the page's own query string unchanged to `api/getAct.php`, so the API
answers what the hand-off URL shows. Measured with a plain client and a browser
user agent, HTTP 200 and no challenge (`access: "free"`):

- The parameter names are the search form's own fields: `bdm`, `w`, `rid`,
  `search_lastname`, `search_name`, `search_lastname2`, `search_name2`,
  `from_date`, `to_date`, with hidden `op=gt` and `lang=eng`.
- **`w` is required.** A marriage search with 3 hits returns 0 with no `w`, 0
  with `w=21uk`, and 0 with a nonsense code. It filters: one births search
  returns different rows for `09pk` and `15wp`. Hence the `place_unresolved`
  refusal: a URL built with no or the wrong province would return a nil where the
  record exists.
- The codes, from the form's province list: `01ds` `02kp` `03lb` `04ls` `05ld`
  `06mp` `07mz` `71wa` (Warsaw) `08op` `09pk` `10pl` `11pm` `12sl` `13sk`
  `14wm` `15wp` `16zp` `21uk` `22br` `23lt`. FamilySearch's current (+1999)
  standard places end `<province>, Poland`, with the province named Lower
  Silesia, Kuyavia-Pomerania, Lublin, Lubusz, Łódź, Lesser Poland Voivodeship,
  Masovia, Opole, Podkarpackie, Podlaskie, Pomerania, Silesia, Świętokrzyskie,
  Warmia-Masuria, Greater Poland or West Pomerania (`place_search`). The match
  is anchored to the segment before `Poland`, because Silesia and Pomerania are
  also Prussian province names: a free scan would send a Breslau place to `12sl`
  when Wrocław is in `01ds`.
- **Older Polish forms share that shape, so the text alone is not enough
  (found in review, 2026-12-17).** FamilySearch's interwar `Toruń,
  Pomerania, Poland` (1918–1945) names a Pomerania that is not today's: Toruń's
  parishes are under `02kp`, and the text gives `11pm`. `Siedlce, Siedlce,
  Lublin, Poland` (1912–1945) gives `03lb`; its parishes are under `07mz`. Both
  would return a nil where the record exists. So `buildExternalSearchUrlTool`
  looks each Polish place up with FamilySearch's place search
  (`searchPlace(place, { count: 50 })`, public, no sign-in) before the build:
  - an **exact match** is a result whose full name equals the place text once
    both are folded the way the province match folds them: no diacritics, any
    case, `Polska` read as `Poland` (so `Torun, Pomerania, Polska` matches
    `Toruń, Pomerania, Poland`);
  - every distinct place (placeId) that matches counts, since a city and its
    district, or a current place and an older one, can share a full name;
  - **every matching place is current** (its matching name is open-ended,
    `modernRep`): the text is a current form, and its province is read from the
    text;
  - **any matching place is historical**: each historical place is followed to
    its current representation (`getPlaceReps`, `modernRep`), and a current one
    stands for the text itself. Each name today is read with the full text
    rule, so one now in Ukraine, Belarus or Lithuania gives that country's code
    (interwar Lwów, now `Lviv, Lviv, Ukraine`, gives `21uk`), and one outside
    all four names none. The code is used only when every place gives the same
    one; otherwise the call refuses, naming the places today;
  - **no exact match**: the text is not FamilySearch's spelling of any place,
    old or current, so its province is read from the text (the Voivodeship and
    województwo forms, and most hand-written forms);
  - a **failed** search or reps fetch refuses, saying to try again. It never
    falls back to the text. The FS budget refusal is thrown, as in every
    place-API caller, and geneteka calls count against that budget.

  The places are looked up chosen event first. A place that names a province
  sets it. A Polish place whose lookup failed, or whose places disagree, ends
  the call with a refusal: another event's place may lie in another province,
  and a marriage searched in the birth province finds nothing where the
  marriage is. A place that is not Polish, or whose text names no province,
  is passed over for the next event's place, as before. A call with no surname
  makes no lookup. Cost: one search per Polish place looked up, plus one reps
  fetch per historical placeId.

  Measured live 2026-12-21 (`dev/probe-geneteka-province.ts`). **Run 1**
  resolved each form to one placeId (`resolveStandardPlaceToPlaceId`): 20 of 26
  came back ambiguous, because a city and its district share a full name
  (Toruń's Independent City and District are both `Toruń, Pomerania, Poland`),
  and `Warszawa, Warszawa, Masovia, Poland` resolved to a cemetery in Warsaw,
  which gives `07mz`, not `71wa`. That design was dropped. **Run 2**, the rule
  above, on 29 forms: four current exact matches, five historical-only (Toruń's
  two placeIds both lead to `Toruń, Kuyavia-Pomerania, Poland`; interwar
  Siedlce and 1945–1975 Siedlce lead to `Siedlce, Masovia, Poland`; 1921–1939
  Mielec and 1945–1975 Przecław lead to `…, Podkarpackie, Poland`), and twenty
  with no exact match. Run on the finished tool, all 29 give the right
  result: the two review forms and three other older forms that refused before
  now build, and every form that built before keeps its code.
- A surname alone searches; a given name alone returns an empty body.
- Latin name forms match the Polish index: the URL this tool builds for
  Laurentius Skrzypek and Lucia Skora, marriage 1832 in Podkarpackie, returns
  the one 1832 marriage (indexed as Wawrzyniec Skrzypek and Łucja Skóra).
  Polish letters sent as UTF-8 work: Józef Kowalski, births 1848–1852, `09pk`,
  returns 24.
- The second-person fields narrow the results but do not strictly pair them:
  with a spouse given, the marriages of children who carry the parents' names
  also come back.

**Not checked:** the `pair`, `exac` and `parents` checkboxes; a parish (`rid`
set to a parish number) instead of a whole province; a second network or day.
No CI job runs the place lookup live: the unit tests pass the lookup results
recorded by the probe, so a change in what FamilySearch's place search returns
shows only when the probe is run again. An older form whose exact match falls
outside the first 50 search results is read from its text; the probe found
none.

### 10.3 `last_seen` — Last Seen: Finding Family After Slavery (2026-12-21)

Last Seen (informationwanted.org) holds "Information Wanted" notices placed by
people looking for family separated by slavery. A notice names the person who
placed it and the relatives sought, often by given name only, so the person
being researched may appear only as "my brother Uriah": the search has to be
run on each relative's name, a sister's married name included. The site is an
Omeka installation; its search page is `items/browse`, and its simple search
reads `search`.

**Why the site has its own entry.** Before it, the only route was
`digital_newspaper_archive` with a Last Seen `baseUrl`, which sends `q`. A
reviewer checked by hand in a browser (2026-12-21) that
`items/browse?q=Rachel+Rogers` shows the same unfiltered list as no search, and
`items/browse?search=Rachel+Rogers` returns two items, the 1900 notice among
them. `external_links_search` lists the site by its home page only, so the
home-page swap in §3.2 is what turns the listed link into a search.

**Measured.**
- A scripted fetch cannot run the check: from one vantage, every curl request
  (with a browser user agent) to the home page, `items/browse` and its search
  URLs got HTTP 403 from "BitNinja Captcha Server", a human-only CAPTCHA, so
  the access tier is `free_bot_protected` (§4.1). Claude's WebFetch reached an
  item page on another run, so the block is not universal.
- The browser check, by a person in Chrome (2026-12-21):
  - `items/browse?search=Rachel+Rogers` shows 2 results, "Rachel Rogers" and
    "Rachel Rogers seeking brothers Nick and Nussau Sanders and sister Sookie
    Toles": `search` binds;
  - `items/browse?q=Rachel+Rogers` shows 5291 results, the whole unfiltered
    list: `q` is ignored, so the old route silently searched nothing;
  - `items/browse?search=Xqzvbn+Plokker` shows 0 results: the nonsense leg;
  - `/?search=Rachel+Rogers` shows the home page and no results: the home page
    ignores `search`, so the swap in §3.2 is needed.

**Not checked.** Whether `search` matches all words or any word; whether a
year or place filter exists on the advanced search (none is sent).

## 11. The three unchecked ports, measured (2026-09-24/25)

Measured in a logged-in browser session on a subscriber's own
machine, per the 2026-09-18 ruling. `myheritage.com` and `newspapers.com` refuse
every scripted client tried, so no dev machine reproduces those two. The
`digital_newspaper_archive` endpoints in §11.3 *do* answer a script, and each
reading below states whether it came from a browser or a script — §11's own
first lesson is to attach provenance at capture time.

**Both broken templates were rewritten from these measurements in the same
change.** §4's tables now name what the live sites accept. What is *not* emitted
is named per site below, always because the shape was never measured — never
because it was inconvenient.

**The port is the finding, not the three sites.** Four of the six ported tables
have now been examined parameter by parameter — `findagrave` (§10) and these
three — and **every one of the four was wrong in part or in whole**. The other
two, `ancestry` and `findmypast`, were checked only as `.co.uk` locale variants
(§10), and there their ported names held; they have never been examined the way
these four were. `archives_gov`'s dead `geographicReference` (§9, correction #4)
is **not** a ported table — it is one of the eight checked before shipping — so
the failure is not confined to the port. The six sites
carried over from the original prose were never mechanically verified,
and the defect they share is the dangerous one: a wrong parameter is *ignored*,
not rejected, so the researcher is handed a broad or empty search wearing the
appearance of a targeted one. Treat the remaining unchecked tables as suspect
rather than as probably-fine.

**Method, and why it displaced the protocol.** §10's four-value protocol answers
*does this parameter filter?* It cannot answer *is this the parameter's name?*,
and the name was wrong in every case here. What answered it, in one page load per
site, was reading the site's **own results URL** after a hand-search — ground
truth about names, which no count comparison can be. Budgeted for `myheritage`:
58 page loads. Spent: one. Two further lessons, both paid for in wasted
exchanges:

- **Attach the URL to every reading at capture time.** A results page cannot
  prove which URL produced it. A CDNC reading was logged as refuting a prediction,
  then retracted when the page turned out to be hand-searched rather than
  URL-driven.
- **Probe with a value that cannot be typed by hand.** `?q=zzqqx` returning a
  homepage is self-authenticating; `?q=Patrick+Flynn+obituary` returning results
  is not, because the operator could have produced it either way.

### 11.1 `myheritage` — the four parameters exercised are dead, and the grammar has no slot for the other eight

The tool's URL (`?action=query&first=Patrick&last=Flynn&birth_year=1845&birth_place=Ireland`)
renders the **unfilled search form**: no count, no results. Not an unfiltered
search — no search. The same search by hand returns 173,496 (name only) and:

```
?s=1&formId=master&formMode=1&useTranslation=1&exactSearch=&p=1&action=query&view_mode=card
&qname=Name+fn.Patrick+fnmo.1+ln.Flynn+lnmsrs.false
&qevents-event1=Event+et.birth+ey.1845
&qevents-any/1event_1=Event+et.any+ep.Ireland+epmo.similar
&qevents=List
```

| concept | live | shipped |
|---|---|---|
| given name | `qname=Name fn.<v> fnmo.1 …` | `first=<v>` |
| surname | `… ln.<v> lnmsrs.false` | `last=<v>` |
| birth year | `qevents-event1=Event et.birth ey.<v>` | `birth_year=<v>` |
| place | `qevents-any/1event_1=Event et.any ep.<v> epmo.similar` | `birth_place=<v>` |

None of the four exercised (`first`, `last`, `birth_year`, `birth_place`) appears
in the site's vocabulary; values ride in composite, event-indexed fields plus a
`qevents=List` marker and seven scaffolding parameters the tool never emits. The
other eight are the same flat `key=value` shape the composite grammar has no slot
for anywhere — **inferred from the grammar, not separately loaded.** The grammar is value-independent (re-run with a
different surname, byte-identical but for the value). `action=query` is present
in the site's own URL, so §3.4's "required" claim is **corroborated** — the one
thing the table got right.

**This site RANKS; it does not FILTER — so §10's protocol does not apply here.**
Adding a birth year, a place, a father and a mother to a name search moved the
count **173,496 → 173,502**: *up* by six. The criteria plainly took effect (the
hits rerank onto Dublin Flynns of the right period), but the pool does not
shrink. A nonsense value would therefore return a similar count in a different
order, and the four-value protocol — which reads "same result set" as "dead" —
would report every one of these parameters dead whether or not it bound. Judge
this site by its URL grammar and its ranking shift, never by counts. The tool's
note says the same to the model, because a six-figure count after a narrow query
otherwise reads as a failed filter.

**What now ships, and what does not.** `qname` plus **one** event slot,
`qevents-event1`. Not emitted: `marriageYear` (`et.marriage` was never loaded)
and the four parent fields, whose form is a pointer indirection across two
parameters — `qrelatives-relative=Relative rt.father rn.*qrelative_relativeName`
with the name in `qrelative_relativeName`, the second relative under
`addRelative_1`. Both are reported unused rather than guessed. Two structural
reasons this grammar is not worth chasing further:

- **Slot names are positional, not semantic.** In one capture `qevents-event1`
  held the birth year and `qevents-any/1event_1` the place; in the next,
  `event1` held the place and `any/1event_1` the death. The parameter name
  encodes insertion order; the event type rides inside the value as `et.<type>`.
- **A year and a place are always separate entries**, so expressing both needs
  the second slot — whose `/` would be emitted as `%2F`, a form never measured.
  Hence one slot, and a year displaces a place.

This is a serialization of form state, not a query API, and it will rot at the
next form redesign. That is why only the stable, measured core is emitted.

**A false-positive hazard specific to this site.** `myheritage.com` answers a
non-browser client **HTTP 200 carrying an Imperva/Incapsula block page**, whose
body differs by ~3 bytes between a real and a nonsense surname. A scripted
nonsense-value check reads that as "real and nonsense agree → dead" and is wrong.
The two-check bar does not catch it: both legs are blocked identically.

### 11.2 `newspapers` — `query` binds, `dr_year` and `dr_place` dead

The tool emits `?query=…&dr_year=1880-1905&dr_place=Schuylkill+County` for this
search. Setting the same search in the site's own UI:

| search | matches |
|---|---|
| terms only | 391,309 |
| + dates 1880–1905 | 16,500 |
| + Schuylkill County | **132** |

All 132 are Pottsville / Shenandoah / Pine Grove, Pennsylvania, 1891–1905 — the
search the tool's URL describes. The tool's URL returns **391,309** spanning
1809–2026 nationwide, with nothing on the page indicating the year and county
were discarded.

```
/search/results/?county=Schuylkill&date-end=1905&date-start=1880&keyword=Patrick+Flynn+obituary&region=us-pa
```

| concept | live | shipped | verdict |
|---|---|---|---|
| path | `/search/results/` | `/search/` | legacy path still serves |
| terms | `keyword=<v>` | `query=<v>` | **binds** (legacy alias) |
| dates | `date-start` **+** `date-end` | `dr_year` | **dead** |
| place | `region=us-<st>` **+** `county=<bare>` | `dr_place` | **dead** |

Non-binding is read from the site rather than inferred: on the tool's URL the UI
showed "Add a date" and "Add a location" still unset and the date histogram
spanning the full corpus. Note the place **value** shape also differs —
`county=Schuylkill`, not `Schuylkill County` — so a corrected parameter name
alone would still miss.

**The UI's "Filters • 0" counter is not evidence about dates or places.** It
reads `0` with a date range and a county plainly applied. It was briefly
mistaken for evidence during this measurement; it counts something else.

### 11.3 `digital_newspaper_archive` — `q` is correct on some archives and inert on others

This "site" is a **family of endpoints, and a single verification of it does not
exist.** `q` is not right or wrong; it is right *per platform*:

| archive | platform | native parameter | tool's `q` |
|---|---|---|---|
| Utah Digital Newspapers | Solr | `q` | **binds** — 49 on-target hits from the tool's own URL (one load; see the caveat below) |
| CDNC (UC Riverside) | Veridian | `txq` | **dead** — returns the site homepage |
| NYS Historic Newspapers | Veridian | `txq` (read from its own results URL in a browsing session; the endpoint constructed for it 404'd) | not probed; same platform, so expected dead |

`https://cdnc.ucr.edu/?q=zzqqx` returns CDNC's **homepage** — donor letter, FAQ,
browse links — with the URL intact in the address bar and no search executed.
Reproduced on a second load. **The failure is silent**: not a 404, not an error,
but a plausible archive homepage. A researcher handed that link has no signal
that their search never ran. Veridian is a common platform for exactly the
state and university archives this site exists to address.

Utah is the deliberate **positive control**: without an archive where `q` does
bind, "dead everywhere" could not be distinguished from a protocol that reads
dead on everything. Its reading is **one URL load returning 49 on-target hits** —
the nonsense-value leg and the second query §10's protocol asks for were not run,
which matters more than usual because this row is load-bearing for every other
row in the table.

**`baseUrl` is not reliably guessable.** Endpoints were constructed for NYS and
GenealogyBank from knowledge of their platforms; both 404'd, and NYS turned out
to run Veridian rather than the assumed Open ONI. Only the two endpoints taken
from a real browsing session were right. This is evidence for sourcing `baseUrl` from a locality guide or curated link
rather than constructing one, recorded as an observation (one operator), not a measurement.

**Not measured, and not to be upgraded without a probe:** NYS's `q` (expected
dead, not shown dead), and GenealogyBank entirely — no working search endpoint
was located and no subscription session was available.
