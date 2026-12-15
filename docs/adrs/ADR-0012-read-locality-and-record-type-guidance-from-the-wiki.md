# ADR-0012: Read locality and record-type guidance from the FamilySearch wiki at runtime; never restate it in the plugin

> **Read before you:** write a per-country, per-state, or per-record-type rule
> into a `SKILL.md`, an agent body, or a `references/` file · author a
> "reference guide" for a country's records · add a census-year, calendar
> adoption, registration-start, or naming-convention fact to a prompt · fold a
> skill's `references/` into an agent body · notice a shipped rule assumes the
> US federal census · decide whether a passage stays in a prompt or is fetched.
>
> **This list means stop and read this file. It does not mean ask the lead.**
> The decision below already answers the common case; escalate only the residue
> the "What stays in the plugin" paragraph does not settle.

- **Status:** Accepted
- **Decided:** 2026-08-27 (issue #1967: no record-type × country tables) and
  2026-08-31 (issue #1923: the wiki is the source of truth)
- **Last updated:** 2026-11-12 (lead ruling: `record_search` answers a census search from the same table, and search-records no longer reads the census wiki page); 2026-10-21 (issue #3516, lead ruling: `timeline_build` reads census years from a table in code, never from the catalog or the wiki); 2026-10-06 (issue #2259: a small wiki-carried residue may stay inline when fetching it is out of all proportion to the residue; and 2026-10-05, the per-agent ruling for person-evidence's corridor fetch, issue #2537)
- **Deciders:** Dallan Quass
- **Supersedes:** —
- **Superseded by:** —
- **Applies to:** `packages/engine/plugin/skills/`, `packages/engine/mcp-server/src/tools/wiki-read.ts`, `packages/engine/mcp-server/src/tools/wiki-search.ts`, `packages/engine/mcp-server/src/tools/wiki-place-page.ts`, `packages/engine/mcp-server/src/data/census-table.ts`, `packages/engine/mcp-server/src/utils/census-note.ts` — *linted; keep current*
- **Related:** ADR-0002 (where a capability goes), ADR-0003 (prose does not
  bind), ADR-0004 (three tool spellings), ADR-0011 (write-boundary rules), all
  four deleted from main (`docs/old-server.md`, "Deleted ADRs");
  issues #1923, #1967, #2123, #2153, #2078, #2054, #2130, #1344, #1112, #2259

## Context

**The plugin carries a lot of this, and it is US-shaped.** A full read of all 28
`SKILL.md` files, every `references/` file, and the five agent bodies on
2026-09-07 found record-type or locality-specific instruction in 22 skills and
4 agents. The dense cases: `search-records` (a year-by-year US and England &
Wales census field table, a per-collection quirks file for US, English, Mexican,
German and Norwegian collections), `citation` (a template per record type plus
Pennsylvania's probate courts), `locality-guide` (Massachusetts registration
levels, state-land versus federal-land), `research-plan` (Danish levy rolls,
Iberian surnames), `convert-dates` (a Gregorian-adoption table down to Dutch
provinces), `translation` (per-language vocabulary and abbreviations),
`historical-context` (state formation dates, civil-registration start dates by
country, Utah), `search-full-text` (Iberian surnames, historical names of Canada
and Mexico, era-specific hands), `record-extractor` (informant tables per record
type, and census era rules stated without a jurisdiction). The US federal census
is the unstated default: the 1880 relationship column, the 1890 gap and the 1820
manifests are each restated in several files. Non-US knowledge sits in five
clusters — Scandinavian patronymics, Iberian surnames, German script, England &
Wales censuses and parishes, calendar adoption — and nothing else.

**That space does not close.** The lead's ruling on issue #1967 (2026-08-27):
roughly 200 countries × dozens of record types × several eras, every entry a
maintenance liability that goes stale silently. The same ruling names what a
reference-plus-retrieval layer *is* for: what the record in hand cannot answer —
which repository holds the originals, what years survive, where the boundaries
were.

**The reference tier is closing as a home for it.** An agent reading its own
`references/` measured 6/19 against a 12–14/19 baseline and failed silently
(CLAUDE.md at the `old-server` tag, "Agent bodies are self-contained"). Every skill-agent pair
conversion deletes `references/`. `search-records` cannot be paired at all
because 87,313 of its 143,557 folded bytes are reference files (issue #2123).

**The wiki already has it, and it is reachable.** The hosted wiki-query-api
served 1,240,565 indexed chunks on 2026-09-07 (`GET /health`). Pages probed the
same day, characters of markdown returned by `GET /page/{slug}`:

| page | chars | page | chars |
|---|---:|---|---:|
| `German_Genealogical_Word_List` | 72,175 | `United_States_Census` | 33,782 |
| `Latin_Genealogical_Word_List` | 67,872 | `England_Census` | 26,351 |
| `Dutch_Genealogical_Word_List` | 60,147 | `Norway_Census` | 36,987 |
| `Julian_and_Gregorian_Calendars` | 21,657 | `Massachusetts_Vital_Records` | 43,886 |
| `France_Civil_Registration` | 29,852 | `United_States_Land_and_Property` | 21,052 |
| `Ireland_Civil_Registration` | 18,178 | `Pennsylvania_Probate_Records` | 12,145 |
| `Norway_Naming_Customs` | 23,163 | `Denmark_Military_Records` | 16,503 |
| `Spain_Naming_Customs` | 17,545 | `Germany_Handwriting` | 15,511 |

Issue #1923 probed the twelve census and church-record pages for England,
Wales, Ireland, Sweden, Norway and Denmark the same way (about 440 KB) and
found the vernacular terms — *kirkebog*, *husförhörslängd* — glossed in
English, so the guidance needs no translation. Reproduce any row from the repo
root with the URL in `DEFAULT_WIKI_API_URL` (`src/auth/config.ts`):

```sh
curl -s "$WIKI/page/Norway_Naming_Customs" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["content"]))'
```

Three tools reach it. `wiki_read` returns one whole page from a wiki URL.
`wiki_place_page` returns a place page for a `standardPlace` and one of four
sections; it has no record-type axis and cannot address county pages (issue
#2078). `wiki_search` is retrieval over chunks and returns ranked fragments.

**The wiki is not always right, and slugs are not guessable.** Issue #2123
measured the wiki's census table wrong on the 1940 supplementary sample, silent
on 1950, and silent on England & Wales where our file is right; on
`record_search` mechanics the corpus carries claims we have refuted and
contradicts itself within one result set. `Spain_Names,_Personal` is a 404
where `Spain_Naming_Customs` is 17,545 characters.

**The wiki does not carry GPS craft.** Issue #2153 measured five topic pages
(250,465 characters) for the words that carry our informant and evidence
doctrine: `informant` 2, `derivative` 0. Informant proximity per record type,
evidence classification, citation form: none of it is on the wiki.

**An instruction to fetch is not a fetch.** `gps-mentor` names the wiki tools
at five sites in its body and called neither across 91 invocations (ADR-0009,
deleted from main and listed in `docs/old-server.md`, "Deleted ADRs"; issue #1344). `locality-guide`'s pre-work block names its wiki calls as
unconditional members of a labelled list and they run at 96–97% across 73 e2e
segments (`docs/architecture.md` §3.3 at the `old-server` tag, "`references/` — the
fourth artifact, duplicated on purpose"). Placement decides whether the call happens.

## Decision

The FamilySearch wiki is the source of truth for locality-specific and
record-type-specific guidance, and the plugin does not restate it. A skill or
agent that needs to know what a jurisdiction's records contain, when a
registration system began, which calendar a date was written in, or how names
were formed fetches the page at runtime and reasons from it.

Concretely:

- **Fetch by page, not by search.** `wiki_read` with the page URL when the page
  is known (`{Jurisdiction}_{Topic}` — `Denmark_Church_Records`,
  `Sweden_Naming_Customs`), `wiki_place_page` for a place's own page, and
  `wiki_search` only when the page is not known. A known page fetched through
  `wiki_search` comes back as fragments and reads as "the wiki does not have
  this." Do not wait on issue #2078; a constructed URL reaches the record-type
  pages today.
- **Route each passage in this order** (issue #2123's four routes, tool first
  per ADR-0011): into the tool, where the passage tells the model how to drive
  our own API; onto the wiki, where it is knowledge about records or places;
  folded into the body, only for craft the wiki demonstrably lacks, with the
  measurement that says so; deleted, where nothing reads it.
- **What stays in the plugin:** the instruction to fetch, and GPS craft the wiki
  does not carry — informant and proximity reasoning, evidence classification,
  citation form. A record-type-shaped rule may stay when it is craft; a
  jurisdiction-shaped fact may not. "Pre-1880 census" is a fact about one
  country's schedule and is written as such or fetched. A small wiki-carried
  residue may also stay inline when fetching the page would be out of all
  proportion to the residue it would replace (issue #2259). A single,
  already-documented record-survival fact — "the US 1890 federal census does
  not survive" — may be enforced as a write-boundary
  precondition rather than left to prose, since a harness check already
  encodes it (`test_us_1890_never_expected`) (issue #3255). A per-country
  census table is licensed in exactly one place, below.
- **One census table lives in code** (lead, 2026-10-21, issue #3516). `timeline_build` takes the census years a person timeline expects from
  `src/data/census-table.ts`, with a named fragment list (US 1890; Ireland
  1821–1851; New South Wales 1841), and never from the catalog or the wiki. A
  census gap there means FamilySearch likely holds a record that could be
  attached and is not, and a false `high` gap is worse than a missed one. The
  catalog cannot tell a fragment from a full census (US 1790 is 0.26% of the US
  maximum, Ireland 1821 6.27%), and the place a collection is filed under is not
  the area it covers; the wiki lists what a country enumerated, not what
  FamilySearch indexed. So the table holds only population censuses a
  FamilySearch collection indexes, each row naming the areas whose returns
  survive in that index, and a place no row covers produces no census gap.
  It is a tool's own data, read by code; it does not license a census fact in a
  prompt, and the timeline agent's hypothesis mode still reads the wiki.
- **`record_search` reads the same table** (lead, 2026-11-12). A census search is
  answered with a `census` block: the censuses of that year and place, and what
  each schedule recorded where the table knows it. The search-records agent
  states schedule facts only from that block and holds no wiki tool. The
  instruction to read the census page was skipped by a cheaper model in 4 to 13
  of 39 unit runs whatever the prompt said, which is the risk this file names
  below. A missing row asserts nothing: the block says the table lists none, and
  the agent still runs the search before reporting a year as not on FamilySearch.
  Issue #4515 adds what the schedules of the other jurisdictions recorded.
- **Where the wiki is wrong or thin, fix the wiki.** The genealogist's path is
  to find the page for the country and record type and request a specific change
  to it. The plugin does not keep a corrected local copy.
- **Name the fetch so it runs.** A wiki call is an unconditional member of a
  labelled pre-work block, and the acceptance check for any move observes the
  call in the run log. A test exercising the lookup records the page it reads
  as a fixture (`wiki-read-*.json`, `wiki-place-page-*.json`). The agent that will make the call grants the tool
  under all three spellings (ADR-0004).

The order for a skill on its way to becoming a pair is: reliable unit suite,
then this move, then the fold (the skill-to-agent pair-conversion record's "The
process, in order", deleted from main; `docs/old-server.md` says where it is),
then the model and effort floor search.

## Alternatives considered

| Option | Why rejected | Evidence |
|---|---|---|
| Author per-country reference guides in `references/` | Six guides for the UK and Scandinavian censuses were requested; the same content already existed upstream at about 440 KB, agents cannot read reference files, and six new unreached files would fail `skill-reference-reachability.test.ts` | issue #1923, closed 2026-09-01; the twelve-page probe in its comments |
| Hard-code record-type × country checks in the writer tools | A year-only pre-1880 census gate false-denies a correct claim about an 1851–1871 England & Wales or a Norwegian census; the space is ~200 × dozens × eras and every entry goes stale silently. Still rejected as a gate on writes. The census table `timeline_build` reads (2026-10-21) is not one: it refuses no write, and a missing or stale row only misses a gap, the error direction the lead's 2026-10-21 ruling prefers | issue #1967, ruling 2026-08-27; 4 non-US flags measured on `residenceYearFrom < 1880`; issue #3516 (lead, 2026-10-21) |
| Fold `references/` verbatim into the agent body at pair conversion, locality content included | Carries the US-shaped content into a body billed on every spawn, and for `search-records` the reference layer alone makes the pair unbuildable | issue #2123: 87,313 of 143,557 folded bytes are references |
| Serve every lookup through `wiki_search` | Fragments for a known page; on `record_search` mechanics the corpus returns refuted claims and contradicts itself inside one result set | issue #2123's comment of 2026-09-01, live probes |
| Persist the facts once in `research.json`'s `localities` and read them there | Holds place-scoped record availability, not record-type craft, and `search-records` does not read that section | the research schema spec (deleted from main; `docs/old-server.md` says where it is); issue #2123's comment |
| Keep a corrected local copy where the wiki is measured wrong | Re-creates the tier this decision closes, one exception at a time; the correction belongs on the wiki page | argued, not measured |

The `craftNotes` payload on the old project reader (issue #2153; at the
`old-server` tag) is not an
alternative but the complement: it carries the residue the wiki lacks, and its
field-inventory half still comes from the wiki.

## Consequences

**Gains.** Coverage scales with the wiki's roughly complete country and
record-type axis instead of with what we have written. The US default goes with
the tables that carried it. `references/` shrinks to what is genuinely ours, so
the remaining pair conversions carry less and `search-records` becomes
buildable. FamilySearch maintains the content; we maintain a fetch and a
change-request path.

**Costs, knowingly accepted.** Every affected skill spends a paid eval run on
the move, and a second on the fold that follows. Correctness now depends on a
network service at runtime: the wiki tools are single-shot until issue #2054
lands retries, an outage is recorded as "no page" until issue #2130 lands, and
the compiled-in default still points at one developer's public tailnet host.
Each lookup adds tool calls and page tokens to an invocation. Wiki errors we
have measured — the 1940 census sample, no 1950, no England & Wales table, and
`United_States_Census` omitting the 1890 loss (its loss statement lives on the
separate `United_States_Census_1890` page, so the country page lists 1890 as an
available collection) — become our errors until the change request lands upstream.

**Risks.** The model skips the fetch (the `gps-mentor` pattern); a floor search
at a cheaper model may pass the rubric by skipping the lookups unless a
validator asserts the call. A guessed slug 404s silently and the model proceeds
without the page. `wiki_place_page`'s address space stays narrower than the
corpus until issue #2078.

### Per-agent ruling: what a failed registration-date fetch means (issue #2257)

`research-exhaustiveness` was the first body to move under this ADR, and it
forced a decision the ADR had left open. Its era rule — where the
jurisdiction's registration began after the event, the missing registration is
not a gap — now depends on a fetched date. The agent's standing default for
uncertainty is *"a gap is unsearched, not unobtainable — default to
research-plan"*, and applying that to a failed fetch produces a demand for a
birth registration the jurisdiction never created: precisely the error the
hardcoded Ireland/Pennsylvania clause was added to prevent (38662fb8b). The
failure had to be ruled on explicitly because both obvious answers are wrong.

**Ruled (genealogist, 2026-09-04): on a failed fetch, gate on the baptism and
record the start date as unverified — do not demand the registration.**

The two rejected alternatives, and why:

- **Fall back to the standing default (demand the registration).** Never misses
  a real gap, but the demand is unsatisfiable, so the declaration becomes
  unreachable rather than merely delayed. This reinstates the bug the removed
  clause existed to prevent.
- **Skip the era test when the date is unknown.** Never invents impossible
  work, but lets a genuine gap pass as exhaustive, silently — the failure mode
  this agent exists to prevent, in the direction hardest to notice.

The ruling reuses behaviour the rule already contains, which is what makes it
safe under either unknown: if registration truly had not begun, the church
record is the correct target; if it had begun and was missed, gating on the
church record still demands a source for the event rather than nothing. One
sentence, no new branch.

**How often this path fires — measured, not assumed.** Building the fixtures on
2026-09-04 the hosted sidecar returned empty bodies on several `GET /page/`
calls, needing up to three retries on one slug. Combined with the single-shot
call (#2054) and outage-as-no-page (#2130) already recorded above, the failure
behaviour is a **common** path rather than a defensive edge case. Read the
ruling as load-bearing: it is what the agent does whenever the sidecar is
unwell, which is often enough to matter.

### Per-agent ruling: what a failed corridor fetch means (issue #2537)

`person-evidence` caps a link at `probable` when a candidate record sits outside
the subject's attested residence cluster and nothing bridges the move (lead,
2026-09-18). Whether a migration corridor bridges it is read from the
destination's `{Jurisdiction}_Emigration_and_Immigration` page, so the cap
depends on a fetch, and the failure needed its own ruling.

**Ruled (genealogist, 2026-10-05): on a failed fetch, look for a documentary
bridge in the project (passenger list, naturalization, warning-out, land grant,
a relative documented at the destination first); with none, cap at `probable`
and record that the corridor page could not be retrieved.**

The two rejected alternatives, and why:

- **Apply the ordinary tiers on a failed fetch.** Never penalizes an outage, but
  a Sussex-to-Tennessee match, the hint-system failure the rule exists for,
  passes as `confident` whenever the sidecar is unwell, which is often.
- **Pause and ask the user.** Adds an interactive branch that `--autonomous`
  would have to resolve anyway, and resolves to the same cap there.

It fails safe because of what the cap is: it removes only `confident`. The link
survives at `probable` with the gap named, so an outage leaves a weaker link
and a stated reason, never a lost one.

## Enforcement

None — convention only, beyond two neighbours:

> `old-server:packages/engine/mcp-server/tests/packaging/skill-reference-reachability.test.ts` —
> a `references/` file nothing names fails packaging, so a per-country guide
> nobody wires up cannot ship.
> It does **not** catch a locality fact written into a body, a reachable
> reference, or a tool description.

> `wiki_failure_report.py` (at the `old-server` tag) (`e2e-wiki-failures` (at the `old-server` tag)) — reports
> the rate and causes of wiki-call failures across the e2e corpus.
> It does **not** catch a wiki call that was never made.

> `packages/engine/mcp-server/tests/data/census-table.test.ts` — fails when a
> census-table row names a fragment census, and pins the heads-only years.
> It does **not** check a row against FamilySearch:
> `packages/engine/mcp-server/dev/check-census-table.ts` does, by hand, with a
> login, and no CI job runs it.

## Revisit when

- Issue #2078 lands and `wiki_place_page` gains the record-type axis: the
  "fetch by page" bullet names the deterministic call instead of a constructed
  URL.
- A change request against a wiki page is refused and the plugin measurably
  needs the corrected fact: the residue rule above then needs a carrier for
  that one fact, and this file says which.
- The wiki service moves off the developer host (issue #290 stays `icebox`;
  hosting is not ours): the costs paragraph changes.
- The census table needs correcting faster than rows can be fixed by hand, or
  FamilySearch publishes which years and places each census collection indexes:
  the table's source changes, and this file says what replaces it.
