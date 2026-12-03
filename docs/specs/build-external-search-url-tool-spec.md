# `build_external_search_url` — external-site search URL tool — Spec

> **Status:** New (2026-09-09), corrected 2026-09-10 after review. Migrates
> the deterministic URL-templating the `search-external-sites` skill (now an agent)
> previously performed **by hand in prose** into a tested MCP tool. The
> skill's own SKILL.md carried seven site-wide templates (Ancestry,
> MyHeritage, FindMyPast, FindAGrave, Newspapers.com, Chronicling America, and
> one state/regional digital-newspaper archive) as `{...}`-slot text for the
> model to fill in by hand. The LLM keeps every judgment this task requires
> (which record type/event the search targets, which curated link fits, what
> `conflicts[]` says about a disputed field); the tool does only the
> string-templating.

An offline tool that builds a pre-filled search URL for one of nineteen
supported external genealogy sites from structured search attributes, either
as a fresh site-wide search or by appending parameters onto a FamilySearch-
curated collection link. It also logs the hand-off (§6), unless the call carries `awaitingCapture: false`.

```
build_external_search_url({ site, baseUrl?, locale?, attributes }) -> { ok: true, url, handoffLine, summaryStart, notes, access, logId? } | { ok: false, reason, errors, supportedSites? }
```

---

## 1. Why this exists

Three corrections plus one architectural risk motivated the migration, not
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
- **Two worked examples in SKILL.md encoded a project's own rejected value.**
  Both filled `birthplace=Pennsylvania` into an illustration for the
  `mid-research-flynn` fixture, whose own `conflicts[]` entry `c_001` resolved
  that dispute *against* Pennsylvania (`preferred_assertion_id: a_002`,
  Ireland). A worked example that contradicts the fixture it illustrates
  teaches exactly the failure this skill's "check `conflicts[]` before
  encoding a place or date" rule (SKILL.md `:314-333`) exists to prevent. Both
  now encode Ireland (SKILL.md `:264`, `:278`).
- **The general risk this class of bug represents.** A hand-composed URL with
  a wrong or dead parameter name doesn't error — the site accepts it,
  ignores what it doesn't recognize, and returns an unscoped or empty result
  that reads exactly like a legitimate negative finding. That failure mode is
  invisible to every downstream consumer (`research-exhaustiveness`, the
  user) once the log entry says `outcome: "negative"`. The `qs` finding above
  is a second, independent instance of exactly this failure inside the same
  card that set out to fix the first one — evidence that this class of bug is
  real, not hypothetical, and that a tool's parameter table is worth a live
  check even when it looks like a faithful port.

A fourth, later finding motivated §3.1's `access` field: a real alpha tester
was told FindAGrave needs a subscription when it is free, even though
`SKILL.md` on `main` said "free" three separate times. The fact was correct
in prose the model had to recall unprompted; it now comes back on every call
that succeeds, so the model reads it instead of remembering it.

---

## 2. Evidence base

Facts still verifiable in the current tree, cited at their current location:

| Fact | Source |
|------|--------|
| `conflicts[]` c_001 rejects Pennsylvania in favor of Ireland | `eval/fixtures/scenarios/mid-research-flynn/research.json` |
| The "check `conflicts[]` before encoding" rule | `old-server:packages/engine/plugin/agents/search-external-sites.md` §"3. Build the URL" |
| The two worked examples now encoding Ireland | `old-server:packages/engine/plugin/agents/search-external-sites.md` §"3. Build the URL" (Case A and Case B) |
| `digital_newspaper_archive` is an open bucket identified by `url_generated`, not a fixed per-state URL | `docs/specs/schemas/enums.schema.json` (`$defs.external_site`), [`research-schema-spec.md` §5.4 `log`](research-schema-spec.md#54-log) |
| `convert_calendar` — the architectural precedent for a pure, no-network, no-project-files tool | `packages/engine/mcp-server/src/tools/convert-calendar.ts` |
| `research-log-append.ts` derives its MCP schema enum from `VALIDATOR_ENUMS`; this tool deliberately does **not** (§8) — `SUPPORTED_SITES` is the keys of its own `SITE_BASE_URL`, since the shared enum also names `familysearch_web`, which the tool has no template for | `old-server:packages/engine/mcp-server/src/tools/research-log-append.ts`, `EXTERNAL_SITE_VALUES` |

Facts about SKILL.md prose that **this same PR deletes** — cited without a
line number, since one would be wrong the moment the PR merges and the file
renumbers: the seven site-wide templates, the `start_date`/`end_date` pair as
shipped, the `sid`-prohibition sentence, and the Case A "append with `&`
instead of `?`" instruction all existed in SKILL.md before this PR and are
gone after it, superseded by this tool. Anyone wanting the exact prior
wording can read the PR's diff; a citation into a file this PR itself
rewrites is not durable evidence.

---

## 3. The tool

```typescript
build_external_search_url({
  site: "ancestry" | "myheritage" | "findmypast" | "findagrave" | "newspapers"
      | "chronicling_america" | "digital_newspaper_archive" | "archives_gov"
      | "archive_org" | "billiongraves" | "digitalarkivet" | "antenati"
      | "library_archives_canada" | "american_ancestors" | "italian_genealogy"
      | "archion" | "matricula" | "openarch" | "blm_glo",

  // A FamilySearch-curated collection link (SKILL.md Case A, :258-277). When
  // present, attributes are appended onto it rather than a fresh site-wide
  // search (Case B). REQUIRED for `digital_newspaper_archive` (§3.3).
  baseUrl?: string,

  // Country-domain variant for `ancestry`/`findmypast` only (§3.9).
  locale?: "us" | "uk",

  // MCP tool only (§6): the project to log the hand-off in, and the plan item.
  projectPath?: string,
  planItemId?: string | null,

  // MCP tool only (§6): `false` when nothing is awaiting a capture. The tool
  // then builds and checks but writes no in-flight entry. Default `true`.
  awaitingCapture?: boolean,
  notAwaitedBecause?: "results_in_hand" | "researcher_reports_result" | "no_user_present",  // required with awaitingCapture: false
  // not advertised: "no" (or false) reads as awaitingCapture false, no_user_present
  userPresent?: unknown,

  // MCP tool only: the place the search is about, as `external_links_search`
  // takes it. REQUIRED for a site-wide build (no `baseUrl`) when `projectPath`
  // is a project, which is refused until that place or one containing it is
  // stored (§3.12). Not in the schema's `required` list: every call without a
  // project, and every build with a `baseUrl`, omits it.
  standardPlace?: string,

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

    // Free-text terms appended alongside the name. Read by the seven sites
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
| { ok: false, reason: "no_attributes", errors: string[] }
// MCP tool only (buildExternalSearchUrlTool, §6): the build above, plus
| { ok: true, url, handoffLine, summaryStart, alsoInSummary, notes, access, logId?: string, captureSteps?: string }   // logId when the in-flight entry was written; captureSteps inside a project
| { ok: false, reason: "log_write_failed", errors: string[] }
```

`handoffLine` is the hand-off as the researcher reads it — `Open this search:`, a
newline, then `url` — built in the tool from the same string it logs as
`url_generated`. The agent pastes it whole. A model that retyped a long URL into
its reply drifted from the logged one (a doubled segment, a dropped segment),
so the line is built here rather than in the agent. On the root of a browse
site (`archion`, `matricula`) a third line, `From there, <route>.`, carries the
route to the parish.

`summaryStart` is a line `---` with `handoffLine` under it: the first lines of
the part of search-external-sites' reply the researcher reads. That agent pastes
it whole and draws no dividing line itself, so the link cannot sit above the
line. `where-else-to-search`, the tool's other caller, writes `url` into its own
entries and ignores this field.

`alsoInSummary` tells the agent what else belongs in the researcher's part: the
sentence saying FamilySearch holds the same collection, when `collections_search`
returned it, and on `archion` and `matricula` the sentence for a film
`catalog_search` kept, with its film number. On Haiku both were told to the
caller and left out of what the researcher reads (the film in about 3 of 23
runs, the same-collection sentence in 2 of 3 tries of one committed test).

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
  name search that can miss a patent indexed under initials, so re-run
  surname-only before reading a nil as absence; §10.1),
  and the two browse sites
  `archion` and `matricula` (the path through the site — parish → register
  type → volume → image — and, for Archion, that viewing needs a pass; §3.11).
- **A browse site called without `baseUrl`** returns the site root with a note
  leading through the site's own place search to the parish, or asking for the
  parish page (§3.11).

`access` classifies the target site's own barrier to entry — `"free"` (no
barrier), `"free_bot_protected"` (free, but bot protection blocks an
automated fetch — narrate a blocked capture as expected, not as a negative
result), or `"subscription"` (the user needs their own access; see SKILL.md's
subscription table for which `researcher_profile.subscriptions` value covers
which site). This is a fixed per-site classification, not derived from
`attributes` — it exists so the caller reads it from the tool's own output
rather than from memory of a written list, which is exactly how a real alpha
tester was told FindAGrave needs a subscription (it's free) — SKILL.md `main`
already said "free" three times over, and the model contradicted its own
skill anyway when the fact lived only in prose it had to recall correctly.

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
MyHeritage's `action=query` on exactly the curated-link path SKILL.md's Case
A uses first.

`baseUrl` must also belong to the requested site, compared on the site host's
registrable domain (`app.americanancestors.org` and `www.americanancestors.org`
agree; the UK variants agree with their sites; a bare registry suffix such as
`gc.ca` does not stand in for `bac-lac.gc.ca`): a MyHeritage link passed with
`site: "ancestry"` would carry Ancestry's parameter names to a host that
ignores them, and is `invalid_base_url`. A retired host is refused the same
way — `chroniclingamerica.loc.gov`'s legacy search form still loads but ignores
every parameter this tool appends, so the search would run unscoped and its
nil be logged as evidence of absence. `digital_newspaper_archive` has no fixed
host of its own, so any archive passes — except a host that is another
supported site's own domain, which is refused naming that site (its parameter
table and `access` value apply there, §4.1). Existing curated keys are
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
FamilySearch Wiki pages the agent already reads carry Archion and Matricula
parish links, while nothing in the repo sources such a table. That ruling still
holds. The tool did not then take a `standardPlace`; it does now (§3.12), but
only to check that the place was looked up, and it maps no place to a parish.
The full behaviour is in §3.11.

### 3.3 `digital_newspaper_archive` requires `baseUrl`

Unlike the other eighteen sites, `digital_newspaper_archive` has no fixed
site-wide URL — it is an open bucket for whichever state/regional free
archive applies to the place being researched (Utah Digital Newspapers,
California Digital Newspaper Collection, …), and "which one is identified by
`url_generated`, not by a per-state enum value"
([`research-schema-spec.md` §5.4 `log`](research-schema-spec.md#54-log)). A single hard-coded URL would be wrong for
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

Six sites carry a parameter with no attribute behind it at all, applied on
every call regardless of `baseUrl` (§3.2):

| Site | Fixed parameter | Why |
|------|-----------------|-----|
| `myheritage` | `s=1`, `formId=master`, `formMode=1`, `useTranslation=1`, `exactSearch=` (empty), `p=1`, `action=query`, `view_mode=card` | The scaffolding the live search form emits alongside the query (§11.1). `action=query` was the one part the ported prose had right |
| `chronicling_america` | `dl=page` | Required — without it the search returns newspaper *titles* from the U.S. Newspaper Directory, not digitised pages |
| `archives_gov` | `dataSource=authority`, `availableOnline=false` | Scopes the catalog to person/org name-authority records, matching `personOrOrg` — without it the same field is read by the archival-description search instead |
| `library_archives_canada` | `DataSource=Genealogy\|Census`, `ST=SCTB` | Required by the search-form's own client JS to select the census/genealogy dataset before redirecting to the results endpoint |
| `italian_genealogy` | `terms=all`, `sf=all`, `sr=posts` | The exact fields present on the one confirmed-working search URL; omitting them was not tested and is not assumed safe |
| `openarch` | `lang=en` | The English UI's own hidden form field (measured 2026-10-22) — without it the hand-off lands on the Dutch UI |

### 3.5 Free-text `keywords`

`givenName`/`surname` alone cannot express what the original prose could —
a record-type hint ("obituary"), a nickname, or an exact phrase. `keywords`
restores that for the seven sites whose search carries a free-text field:
`newspapers` (`query`), `chronicling_america` (`q`),
`digital_newspaper_archive` (`q`), `archives_gov` (`q`, the record-type slot
beside `personOrOrg`), `archive_org` (`query`), `american_ancestors`
(`Keywords`) and `italian_genealogy` (`keywords`).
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
coerced to the number first — the same stringified-argument slip
`research_log_append` coerces — while a number in a string attribute is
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
  site's own place search, then confirms the jurisdiction, or else asks for
  the parish page. Matricula: Suchen → Ortssuche (`/de/suchen/`), the town as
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
  the agent filled the gap from memory with a diocese-first route through the
  parish list ("choose the Diocese of Münster … Find Ochtrup in the parish
  list"). The tester could not follow it, and found the Ochtrup register at
  once with Matricula's place search.
- The search-external-sites agent calls `catalog_search` itself for archion and
  matricula (its step 2b, beside `collections_search`), and names a filmed copy
  of the register by film number: center-only when `availableOnline: false`,
  offered for reading only when `true`, and with no claim about where it can be
  viewed when the field is absent. Decided by Richard on 2026-11-12, reversing
  the 2026-10-09 call to hand the Catalog search back to search-records. A
  hand-back cannot tell the researcher that a film is center-only. The agent's
  only Catalog line fired after online searches had failed, so it never fired on
  a named-site ask. The same alpha-feedback report showed the cost: the tester
  was never told FamilySearch had filmed the Ochtrup register.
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

### 3.12 A site-wide build inside a project needs a looked-up place

**Decided by the lead 2026-11-10.** The search-external-sites
agent's step 2 says to look up any place missing from `project_context`'s
`externalCollections` with `external_links_search` before building a URL. It
often skipped that: on `ut_search_external_sites_002`, `_004`, `_uhh` and
`_fhk`, which annotators scored a pass. On `_uhh` the lookup would have returned
MyHeritage's 1855 Massachusetts State Census collection, and the researcher got
a site-wide search instead. ADR-0011 holds that a precondition beats an advisory,
so the MCP tool now refuses the build:

- **When.** `projectPath` is given, `classifyProjectPath(projectPath)` is
  `"project"`, and the build is site-wide: `baseUrl` is absent or blank after
  trimming, on every site. The archion/matricula site-root fallback counts as
  site-wide.
- **What it needs.** `standardPlace`, the place the search is about. Missing,
  blank or not a string is refused, since an optional input would let an agent
  that skips the lookup skip the input too.
- **Match.** A key of `external-collections.json`'s `places` matches when it
  equals `standardPlace`, or the last 1..n comma-separated segments of it, each
  segment trimmed and compared case-insensitively. "Massachusetts, United
  States" covers "Hampshire, Massachusetts, United States"; "Pennsylvania,
  United States" does not cover "New Pennsylvania, United States". No place
  resolution and no network.
- **Always satisfiable in one call.** `recordExternalCollections` stores the
  queried place with `rows: []` when nothing matched, so a place like Ireland is
  looked up once and never refused again. There is no second write path.
- **A place too large to list.** `external_links_search` refuses a place with
  more than 1,000 links (the United States has 1,998). Decided 2026-11-11 by
  chesworthrm on the PR: that refusal counts as the lookup. It stores the place
  as `too_large` with no rows (`external-links-search-tool-spec.md`, "Stored
  list"), and a `too_large` entry matches **only its exact place**, never a place
  inside it. So "United States" passes for a nationwide or surname-only search,
  and "Hampshire, Massachusetts, United States" still needs its own lookup. An
  explicit "no place" and dropping `projectPath` were both rejected: either one
  becomes the agent's way past every refusal.
- **Refusal.** `{ ok: false, reason: "place_not_fetched" }`, before the log
  write, beside the `baseUrl` collection check (§9.1). The error names
  `external_links_search({ standardPlace, projectPath })` as the next call. An
  unreadable `external-collections.json` refuses too, as the `baseUrl` check
  does. A project store that fails while reading it is not a refusal: the call
  fails as an error naming the file and the store's error code.
- **What it leaves alone.** The agent still chooses between a curated link and
  a site-wide search. A build with a `baseUrl` is not checked by this gate.
  Every build now has a project (§9.2).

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
| `archion` | `https://www.archion.de/de/` (the site root, returned only without `baseUrl`) | — | none — **browse, not search** (§3.11): the caller's parish `baseUrl` is returned unchanged |
| `matricula` | `https://data.matricula-online.eu/de/` (likewise) | — | none — **browse, not search** (§3.11) |

**Why `keywordsplace` defaults to `birthPlace` and `eventyear` is generic.**
FindMyPast's template pairs `yearofbirth`/`yearofbirth_offset` with
`keywordsplace`/`keywordsplace_proximity` immediately after it — the eval
corpus's one FindMyPast test (`ut_search_external_sites_004`) confirms this
reading, filling `keywordsplace` from the birth place. `eventyear` has no
such pairing and no natural default, so it stays a generic field the caller
sets explicitly for a FindMyPast search targeting a different event (a
marriage or death search) — preserving the "the LLM decides which event the
search targets" judgment rather than the tool guessing.

**Why Newspapers.com's `dr_year`/`dr_place` are generic, not birth-specific.**
A newspaper search can target any event (birth announcement, marriage
notice, obituary) — SKILL.md's own obituary test
(`ut_search_external_sites_006`) fills this pair from the *death* window, not
birth. The tool does not guess which event a newspaper search targets; the
caller passes whatever year/place fits, and — per the same test's review
finding — the caller may pass a range string rather than a single year when
the exact year isn't known. That input contract is unchanged; what §11.2 changed
is how it is emitted — a range now splits across `date-start`/`date-end` rather
than riding in one dead `dr_year`.

**Death/marriage fields on Ancestry.** The tool's `ancestry` case includes
`death`/`deathplace`/`marriage` as documented parameters, ported from the
original SKILL.md template's bullet notes rather than only its single
illustrative example URL (which showed `birth`/`birthplace`/`residence`/
`father`/`mother`/`spouse` alone). No `marriageplace` parameter was ever
documented for Ancestry, so none is ported — inventing one would not be a
faithful port.

### 4.1 Access classification per site

The static `access` value each site returns (§3.1). `digital_newspaper_archive`
returns the class value state archives carry generally, `"free_bot_protected"`,
for whichever archive `baseUrl` names — **not verified per archive** — and
refuses a `baseUrl` on another supported site's own domain (`invalid_base_url`
naming that site, §3.2). That refusal covers the other eighteen sites and
nothing else: a **subscription archive outside** the nineteen still receives the
class default, measured 2026-09-15 returning `free_bot_protected` for
genealogybank.com, newspaperarchive.com, newsbank.com and
britishnewspaperarchive.co.uk. This matters because `SKILL.md` instructs the
model never to raise access for a site the tool reports as free, so the value
cannot be silently wrong — the site's permanent note therefore states that the
classification is the class default and not a fact about this archive. An
earlier draft of this section claimed the constant "can never be handed out for
a subscription site"; that was false for every host outside the fifteen (review
round 5).

| Site | `access` |
|------|----------|
| `ancestry`, `myheritage`, `findmypast`, `newspapers`, `archion` | `subscription` |
| `chronicling_america`, `digital_newspaper_archive`, `library_archives_canada`, `openarch` | `free_bot_protected` |
| `findagrave`, `archives_gov`, `archive_org`, `billiongraves`, `digitalarkivet`, `antenati`, `american_ancestors`, `italian_genealogy`, `matricula`, `blm_glo` | `free` |

`library_archives_canada` moved into `free_bot_protected` on 2026-09-15: the
collection-search host answers HTTP 403 with `cf-mitigated: challenge` and a
Cloudflare "Just a moment..." interstitial on the results URL, `/eng` and `/`,
under three different user agents including none. That is the same measurement
that places `chronicling_america` in this tier, and the tier exists so a blocked
capture is narrated as expected rather than logged as a nil. Measured from one
network vantage; a second vantage would settle it.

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
| `blm_glo` with a `usState` outside the 30 public-land states (the 13 original states, TX, KY, TN, VT, ME, WV, HI, and DC) | `{ ok: false, reason: "outside_coverage" }` — BLM GLO holds no federal patent there, so a URL could only log a nil as evidence of absence; the error routes to the state's own land office and county deed records |
| `blm_glo` `baseUrl` on any path but `/s/advanced-search` (the legacy `/search/default.aspx` and `/results/default.aspx`, or the portal root) | `{ ok: false, reason: "invalid_base_url" }` — the legacy paths 301 to `/s/` and drop every parameter, and no other portal path reads `searchTerm`, so the search would run unscoped (§10.1) |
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
| `archion`/`matricula` with no `baseUrl` | succeeds with the site root; `notes` leads through the site's place search to the parish, or asks for the parish page |
| MCP tool, `projectPath` is a project, and `baseUrl` names a collection (an Ancestry collection id, a MyHeritage collection page) that `external-collections.json` does not hold, compared by collection key (`ancestry:<id>`) | `{ ok: false, reason: "invalid_base_url" }`, and nothing is logged. The message offers both ways forward: omit `baseUrl` for a site-wide search, or use a stored url from `research_query({section: "external_collections"})`; with nothing stored, it names `external_links_search` first. A `baseUrl` that names no collection is not checked (§9.1) |
| MCP tool, `projectPath` is a project, no `baseUrl` (or a blank one), and `standardPlace` missing, blank or not a string | `{ ok: false, reason: "place_not_fetched" }`, and nothing is logged. The message says `standardPlace` is required and names `external_links_search` (§3.12) |
| MCP tool, `projectPath` is a project, no `baseUrl`, and `external-collections.json` has no entry for `standardPlace` or a place containing it (or no file at all) | `{ ok: false, reason: "place_not_fetched" }`, and nothing is logged. The message names `external_links_search({standardPlace, projectPath})` as the next call. A stored `rows: []` entry counts as looked up (§3.12) |
| MCP tool, `projectPath` is a project, no `baseUrl`, and `external-collections.json` cannot be read | `{ ok: false, reason: "place_not_fetched" }` naming the read error, as the `baseUrl` check does. A project store that fails while reading it (either check) is thrown instead: `isError`, naming the file and the store's error code |
| MCP tool, `projectPath` given, folder holds neither project file | refused: `server.ts`'s gate refuses the call first, naming `project_create` and init-project (`guardrail-enforcement-spec.md` §5); called directly the tool fails with `NO_PROJECT_REFUSAL`, marked `isError`, with no `reason`. |
| MCP tool, `projectPath` given, the log write refused (a `planItemId` that is not a `pli_` id, a missing folder, half a project) | `{ ok: false, reason: "log_write_failed", errors }` with the log tool's own errors and **no URL**: a hand-off nobody logged is the failure §6 exists to remove |
| MCP tool, `planItemId` given without `projectPath` | succeeds; nothing is logged and `notes` says `planItemId` had no effect. Reachable only by a direct call: `server.ts`'s gate refuses a tool call that names no project |
| MCP tool, `awaitingCapture: false` | the build and §3.12's checks run as usual; nothing is logged, no `logId` is returned, and `notes` says to log the search with `research_log_append`. A `planItemId` sent with it is not recorded, and `notes` says so |
| MCP tool, `awaitingCapture` not a boolean (`"false"`, `0`) | `{ ok: false, reason: "invalid_awaiting_capture" }`, and nothing is logged |
| MCP tool, `awaitingCapture: false` with no `notAwaitedBecause`, or one outside its three values | `{ ok: false, reason: "not_awaited_reason_required" }`, naming the three cases and saying a link the researcher will open and capture leaves `awaitingCapture` out; nothing is logged. On Haiku the bare flag was passed on real hand-offs (2 of 10 on a browse site), which left them unlogged |
| MCP tool, `planItemId` a `pli_` id that no plan in the project holds | `{ ok: false, reason: "unknown_plan_item" }`, saying to pass null for an ad-hoc search; nothing is logged. An invented id (`pli_none`) was written to the log as a reference to nothing. `planItemId` may be null, and the text `"null"` is read as null, as `research_log_append` reads it |
| MCP tool, `userPresent: "no"` (or `false`), not advertised | read as `awaitingCapture: false, notAwaitedBecause: "no_user_present"` unless `awaitingCapture: true` is sent; any other `userPresent` value changes nothing. search-external-sites' delegation carries the field and Haiku passed it on; refusing it as an unknown argument cost a retry. Listed in `unknown-args.ts`'s `ACCEPTED_ALIASES` |
| MCP tool, `projectPath` is a project, the build succeeds | `captureSteps` is the researcher's capture steps (scroll, Cmd+P or Ctrl+P, Save as PDF, upload, log in if asked), naming the project's upload page from `projectLinks` when the web tier serves one and "here" otherwise. A caller pastes it word for word: search-external-sites, composing the steps itself, dropped them or the link line in runs of `ut_search_external_sites_mcc` |

---

## 6. Non-goals / persistence

- **Writes one log entry, unless told nothing is awaited.** Decided by
  the lead 2026-09-30, after an alpha-feedback session re-raised one Fold3
  petition seven times over eight turns. The URL build itself
  (`buildExternalSearchUrl`) stays pure and synchronous. The MCP tool
  (`buildExternalSearchUrlTool`) builds the URL and then, given a
  `projectPath` and an optional `planItemId`, appends the in-flight
  hand-off: `tool: "external_site"`, `outcome: "partial"`,
  `results_examined: 0`, `capture_received: false`, `url_generated` = the
  returned URL, `query` = the call's attributes (flat, the shape the skill
  wrote by hand), with `baseUrl`/`locale` in `notes`. It calls
  `researchLogAppend` itself, not a copy, and returns the assigned `logId`.
  `project_context` lists every such entry still open as `awaitingUser`
  (`project-context-tool-spec.md` §2.3). The log write's warnings and its
  nil-escalation note are merged into `notes`. Writes nothing to
  `tree.gedcomx.json`.
- **`awaitingCapture: false` writes nothing.** Three paths in
  `search-external-sites` build a URL that no one is waiting to capture: results
  already in the delegation, a result the researcher reports, and a run with no
  user present. They used to omit `projectPath`. Since the project gate
  (`guardrail-enforcement-spec.md` §5) a call that names no project is refused, so
  the caller says it outright with this argument and logs the search itself. A
  value that is not a boolean is refused: read loosely, a string `"false"` would
  write the entry the caller asked not to have.
- **`projectPath` and `planItemId` are advertised** in the MCP `inputSchema`, in
  the same change that removed the in-flight `research_log_append` call from the
  search-external-sites agent, so a hand-off is logged once. The description
  tells the caller not to log it again, and to pass `awaitingCapture: false` when
  nothing is awaiting a capture.
- **Does not decide which event a search targets, or resolve `conflicts[]`.**
  Those are the skill's judgments (SKILL.md `:314-333`) — the tool receives
  already-decided attribute values and templates them.
- **Does not fetch or validate that the URL resolves.** Pure string
  construction; no network (§9). It does check that `site` and `baseUrl`
  agree by host family, and refuses a retired host (§3.2) — both decidable
  from the call's own arguments, so neither is left to the skill's judgment.
- **A future addition to the launch-scope list follows the same path.** The
  per-site table in §4 is additive, so a new site (or a re-check of one of
  the six in §3.10) extends it without touching this spec's existing rows.

---

## 7. Test plan (vitest)

- **One passing case per site** — the nineteen rows in §4, each producing the
  documented parameter names with the correct join/encoding.
- **openarch's one-event slot** — the chosen event's year rides as a
  `YYYY-YYYY` period inside `name`, and no `eventtype`/`eventplace` parameter
  is ever emitted; marriage wins over birth wins over death (each precedence
  hop pinned), losing attributes get notes and the winning event's own never
  do, hyphens in name parts become spaces, and a year/place-only call refuses
  as `no_attributes` with a note saying why.
- **Chronicling America's corrections** — `dates=YYYY/YYYY` (never
  `start_date`/`end_date`), and `q` (never `qs`).
- **`keywords`** — appended on the seven free-text sites; produces a "not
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
- **Unsupported site** — `supportedSites` names exactly the nineteen supported
  sites.
- **Browse sites** — the Baiersbronn Archion parish page and a Baiersbronn
  viewer URL (`cHash` kept) come back unchanged with `access: "subscription"`
  and the browse-path note; a Matricula Catholic parish page comes back
  unchanged with `access: "free"`; no `baseUrl` gives the site root and a
  no-parish note naming the site's place search, which a parish `baseUrl`
  never carries; supplied attributes are noted unused; a `baseUrl` on the
  other site's host (or ancestry.com) is `invalid_base_url`; a search site
  with `attributes: {}` is still `no_attributes`.
- **The hand-off write** — with `projectPath`, exactly one `partial`
  `external_site` entry whose id is the returned `logId` and whose
  `url_generated` is the returned URL; without it, or with
  `awaitingCapture: false`, no write and no `logId` (and a non-boolean
  `awaitingCapture` is refused);
  a failed build writes nothing; a bad `planItemId` is `log_write_failed`
  with the log untouched. `tests/tools/no-project.test.ts` carries the three
  path states: no project (URL, no `logId`), a missing folder and half a
  project (loud: a site `baseUrl` gets the log write's error, and a site-wide
  build is refused by §3.12's gate, which counts half a project as a project).
- **The looked-up-place gate (§3.12), both directions.** Refused, logging
  nothing: an unfetched place; nothing stored at all; a missing, blank or
  non-string `standardPlace`; a blank `baseUrl` and the archion root fallback
  (both site-wide); an unreadable `external-collections.json`; a place that
  only shares a tail with a stored one. Allowed: a fetched place (trimmed, any
  case), a place inside a fetched one, a `rows: []` entry written by
  `recordExternalCollections` itself, a build with `baseUrl`, a folder that is
  not a project, and a direct call with no `projectPath`. An `awaitingCapture: false`
  build is checked like any other. A build error still wins
  over the gate, and `standardPlace` stays out of the schema's `required`.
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
`OK_FALSE_IS_FAILURE` — and, since it writes the hand-off log entry (§6), not
in `NOT_A_DOCUMENT_WRITER`. It is a `writerTools` entry on the `log` row of
`docs/specs/schemas/ownership.json`; its one plugin holder,
`skill:search-external-sites`, is that row's caller. camelCase at the
boundary; the log entry it writes goes through `researchLogAppend`, which owns
the snake_case rename.

`SUPPORTED_SITES` (and the `site` enum in the MCP schema) is **derived from
`Object.keys(SITE_BASE_URL)`** (plus `digital_newspaper_archive`, handled
separately since it has no fixed base URL) — deliberately **not** from the
shared `VALIDATOR_ENUMS.external_site` enum in `src/validation/validator.ts`,
even though that enum is the closed list `research_log_append` validates
persisted `site` values against. An early draft derived `SUPPORTED_SITES`
from the enum directly; the enum reserves room for launch-scope sites this
tool has no `siteWideParams` case for yet (§3.10), so a site valid under the
enum but unimplemented here passed the `isSupportedSite` guard and then
crashed on `Object.values(undefined)` the first time `siteWideParams`'s
switch fell through with no matching case — reproduced by appending a site to
the enum with no matching implementation. `SITE_BASE_URL` is a `Record` typed
with exactly the switch's implemented keys, so `Object.keys` of it can never
diverge from what `siteWideParams` actually handles; a test asserts
`SUPPORTED_SITES` stays a subset of `VALIDATOR_ENUMS.external_site` (catching
a spelling drift) without reintroducing the crash risk. `Object.keys(...)` is
an identifier expression, not a hand-typed string-literal array, so
`tests/packaging/tool-schema-enums.test.ts`'s literal-array scan (which
flags a near-miss hand-typed copy of a closed enum) does not flag this
derivation.

Eval harness: registered as a `LIVE_TOOL` in `mock_mcp.py` (calling the
compiled `build/**` output directly, same as `convert_calendar`) rather than
fixture-mocked — a canned fixture would supply the exact URL string the eval
exists to measure. **Updated 2026-10-12:** `check_tool_coverage.py` no longer
carries either entry by hand — both were deleted when the exemption became derived
from `mock_mcp.LIVE_TOOLS`, which covers every live tool and cannot drift from it. The harness rebases a `projectPath` the
agent sent onto the workspace and never adds one (`_OPTIONAL_PROJECT_PATH_TOOLS`
in `mock_mcp.py`): production does not supply it on the model's behalf, and an
injected one would write a hand-off entry the agent never asked for. `replay.py`
models a call that carried `projectPath` and returned a `logId` as that one log
append, and the universal hand-edit detector counts the tool as a writer only
then.

---

## 9. What nothing checks

**No unit test, and no CI job, confirms a parameter name actually binds at
the live site.** A vitest case asserts the tool's own constant against
itself — it would pass identically whether `q` or `qs` were the real
Chronicling America parameter. That is exactly how the dead `qs` shipped
through the initial version of this same PR: `qs` was carried over from the
pre-existing SKILL.md template, the earlier live measurement behind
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
re-run while implementing the fix — loc.gov's bot protection (SKILL.md's own
"Bot-protected — capture required" note) returns a Cloudflare challenge page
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
this tool, its spec, the skill, a test fixture, and committed run logs all
now encode the same error. Treat any future re-measurement (by someone with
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
SKILL.md more carefully — should be recorded here the same way: the
measurement, the date, and which of the two nonsense-value checks a false
positive would need to fail.


### 9.1 Collection IDs on Case A URLs are checked against the stored list

A correctly-built URL can still search the wrong collection. The tool appends
correctly-named parameters to a caller-supplied `baseUrl` and cannot know that
collection 9093 is Michigan marriages rather than New York deaths, so nothing
in the tool relates a collection id to what it indexes.

What the project now records is where a collection came from:
`external_links_search` stores the list FamilySearch curates for a place in
`external-collections.json` (`external-links-search-tool-spec.md`, "Stored
list"), and a plan item's `collection_url` must be one of its rows
(`research_append`). An Ancestry id on a generated URL is **backed** when its
`ancestry:<id>` key — the same key for `/search/collections/<id>` and
`?dbid=<id>` — is a stored row for any place in that project. No stored list
means nothing is backed.

**Enforced since the lead ruling of 2026-10-23.** Given a `projectPath` that is
a project, the tool refuses a `baseUrl` naming a collection whose key is not
stored for any place (§5); `research_append` refuses the same on a plan item's
`collection_url`, and `research_log_append` on an `external_site` entry's
`urlGenerated` (decided 2026-10-28: Richard's call, the lead agreeing), except a url already in the log on an
entry that opens no new hand-off, so a hand-off stays closable. The ruling replaced "measure first" (2026-09-24): ids are now
traceable from the project files, so the check is an exact lookup.

The eval check `report_collection_scoped_url_with_no_backed_collection_id`
(`old-server:eval/harness/validators/test_search_external_sites.py`) stays **tier 2,
reporting-only**. It reads
the run's `external-collections.json` from the after-state, judges only the
entries the run appended, and gates nothing. Its both-direction cases live in
`old-server:eval/harness/tests/unit/test_search_external_sites_validator.py`.

An e2e run records its stored keys on the result (`external_collection_keys`,
place to sorted `ancestry:<id>` keys), because the file itself is not
committed. Measured at 94e6332a7 on 2026-10-12 over the committed e2e corpus:
**33 collection-scoped Ancestry entries** across 23 run logs, 9 of them in the
`?dbid=` form; every one predates the stored list, so **none is measurable**
yet. An earlier prose-scan definition of "backed" counted 4 of 25 at 34b9843a4
and could not see the `?dbid=` form at all; it is retired.

Reproduce from the repository root over runs that carry the field:

```
uv run --project eval/harness python - <<'EOF'
import os, sys, json, glob
sys.path.insert(0, "eval/harness")
sys.path.insert(0, "eval/harness/validators")
from test_search_external_sites import ancestry_collection_key
for p in sorted(glob.glob("eval/runlogs/e2e/*/*.final-research.json")):
    rp = p.replace(".final-research.json", ".json")
    result = json.load(open(rp, encoding="utf-8")) if os.path.exists(rp) else {}
    if "external_collection_keys" not in result:
        continue
    stored = {k for keys in result["external_collection_keys"].values() for k in keys}
    for e in json.load(open(p, encoding="utf-8")).get("log") or []:
        key = ancestry_collection_key(((e or {}).get("external_site") or {}).get("url_generated"))
        if key and key not in stored:
            print(p.split("/")[-2], e.get("id"), key)
EOF
```

That guard now exists (above), so the script is a regression check: an unbacked
id in a run recorded after 2026-10-28 is either a write path the guards miss or a
url the log already held, which the guard lets through so its hand-off can still
be closed and its capture logged. On
2026-10-28 one run carried the field, with one collection-scoped entry, backed.

### 9.2 The looked-up-place gate and builds nobody is awaiting

§3.12's gate fires "inside a project": a build with a `projectPath` that is a
project. `search-external-sites` has three builds no capture is awaited for:
triage with no matching hand-off, a reported result, and the no-user deferral.
They pass `projectPath` with `awaitingCapture: false`, so the gate checks them
like any other build. `where-else-to-search` passes `projectPath` and always a `baseUrl`, so only the
`baseUrl` check applies to it.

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
  UI path (§4), not the verified JSON API path, since the skill hands a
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
carried over from the original SKILL.md prose were never mechanically verified,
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
from a real browsing session were right. This is evidence for SKILL.md's existing
instruction to source `baseUrl` from a locality guide or curated link rather than
construct one — recorded as an observation (one operator), not a measurement.

**Not measured, and not to be upgraded without a probe:** NYS's `q` (expected
dead, not shown dead), and GenealogyBank entirely — no working search endpoint
was located and no subscription session was available.
