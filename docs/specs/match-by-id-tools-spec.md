# Match-by-ID Tools — Spec

Four MCP tools that query the FamilySearch match-resolutions API. Each
tool answers a different user question but shares one upstream endpoint
and one helper function.

| Tool                     | Input ARK prefix | Target collection | Question it answers                          |
|--------------------------|------------------|-------------------|----------------------------------------------|
| `person_record_matches`  | `4:1:` (tree)    | `records`         | What records match this tree person?         |
| `record_person_matches`  | `1:1:` (record)  | `tree`            | What tree people match this record persona?  |
| `person_person_matches`  | `4:1:` (tree)    | `tree`            | What tree people are possible duplicates?    |
| `record_record_matches`  | `1:1:` (record)  | `records`         | What other records describe the same person? |

These are the standard *matches* primitives: paired with `record_search`
and `person_read`, they let Claude pivot between tree and record worlds.

Requires authentication (OAuth tokens via the `login` tool).

Source issue: <https://github.com/PioneerAIAcademy/cowork-genealogy/issues/176>.

---

## Endpoint

```
GET https://sg30p0.familysearch.org/search/match/resolutions/match/matches
```

Authenticated. Standard FamilySearch tools use this exact host plus the
shared browser `User-Agent` constant — these tools must do the same.

---

## Input

All four tools take the same input shape:

```typescript
{
  id: string;                                         // required
  minConfidence?: 1 | 2 | 3 | 4 | 5;                  // default 1 for person_record_matches, 2 for the others
  status?: Array<"accepted" | "pending" | "rejected">; // default all three
  includeSummary?: boolean;                           // default false
  count?: number;                                     // 1..50, default 20
}
```

### `id` — required

Either a bare FamilySearch personId (e.g. `"KD96-TV2"`, `"QPTX-TMQ2"`)
or a full ARK. The tool prepends the correct prefix (`4:1:` for tree
tools, `1:1:` for record tools) if the user supplies just a pid. If the
user supplies a full ARK, the tool validates the prefix matches the
tool's contract and rejects mismatches with a clear error.

Examples that all resolve to `ark:/61903/4:1:KNDX-MKG` inside
`person_record_matches` and `person_person_matches`:

- `"KNDX-MKG"`
- `"ark:/61903/4:1:KNDX-MKG"`
- `"4:1:KNDX-MKG"` — the bare type-prefixed form
- `"https://familysearch.org/ark:/61903/4:1:KNDX-MKG"`
- `"https://www.familysearch.org/ark:/61903/4:1:KNDX-MKG"` — the form
  FamilySearch's own pages emit, and the form `arkToUrl` produces
- the `http://` variants of both, and any of the above with surrounding
  whitespace

Normalization is `toArk` (`src/utils/ark.ts`), the same helper the rest of the
engine uses, rather than a second URL-shape regex maintained here. It matches
the ARK token anywhere in the string, so the list above is a set of examples and
not the accepted set: anything *containing* a canonical `ark:/61903/<n:n>:<pid>`
resolves, a non-FamilySearch host included. Only the token is kept — the prefix
and pid are re-parsed and the ARK reassembled — so the surrounding text never
reaches the request.

**A malformed id still errors, and must.** The results sidecar's internal
persona id (`p_293161675629`) is the shape that produced every `Unrecognized id`
failure in the corpus, and accepting it here would only move the failure one hop
— upstream answers `400` for it. The id that works travels to the caller as the
record's ARK.

**The STATUS CODE turns on form alone, and the form rule is a character set with
no check character** (measured 2026-09-10,
`dev/probe-match-not-found.ts`). A pid is `XXXX-XXXX`, uppercase, drawn from
digits `1-9` and consonants — `0` and the vowels `A E I O U` are excluded at
every position. Varying a real pid's last character across all 36 alphanumerics
accepts **30** and rejects exactly `0 A E I O U`; a vowel in position 1, 3 or 6
each returns 400, as does a lowercase id.

So `ark:/61903/1:1:ZZZZ-ZZZZ` — well-formed, never assigned to anything —
answers **200**, while `…:AAAA-AAAA` answers **400** because `A` is a vowel, not
because of a checksum. A well-formed id is accepted whether or not it names a
real persona, and the service reports the difference in the body rather than the
status. See "Unresolvable ids" below, which is why that matters.

Examples that **error** inside `person_record_matches` (which expects a
tree person):

- `"ark:/61903/1:1:QPTX-TMQ2"` → "Expected a tree person ARK
  (`ark:/61903/4:1:...`) but received a record persona ARK
  (`1:1:`). Did you mean `record_record_matches`?"

### `minConfidence` — optional

Integer 1..5. Higher = stronger matches only. FS API default is 1.
`person_record_matches` defaults to **1**: it lists the records a person has,
and a record accepted at confidence 1 is still attached, so a floor of 2 left
it out of "what records are attached" with nothing saying so. The other three
tools default to **2** to filter out the weakest noise while still surfacing
plausible candidates. A caller that wants only strong matches passes the floor
(`search-hints` and `tree_gaps` pass 4).

`person_record_matches` returns a **pending** match only at confidence 4 or 5,
whatever floor the caller passes (`HINT_MIN_CONFIDENCE`). Those are the matches
FamilySearch's website shows as hints, so the tool shows no hint the website
would not. The e2e record-hint tests were drawn from confidence-3 matches, and a
tool that returned them would hand over the record each of those tests asks the
researcher to find. Accepted and rejected matches keep the caller's floor: an
attached record is listed at any confidence.

- Asked for `["pending"]` alone, the tool sends FamilySearch the higher of the
  caller's floor and 4.
- Asked for pending beside another status, it sends the caller's floor and drops
  the pending matches under 4 from the page it gets back. `returned` can then be
  lower than `count`, and `resultCount` is FamilySearch's total less the matches
  dropped from that page.

### `status` — optional

Array of zero or more of `"accepted"`, `"pending"`, `"rejected"`.

| User intent                                    | Recommended status                       |
|------------------------------------------------|------------------------------------------|
| "What is currently attached?"                  | `["accepted"]`                            |
| "What hints should I review?"                  | `["pending"]`                             |
| "What was already ruled out?"                  | `["rejected"]`                            |
| "Show me everything that's been touched"       | `["accepted", "pending", "rejected"]` (default) |

**Critical default behavior:** the raw API defaults to `Pending` only
when the caller omits `status`. Our tools default to **all three** so
the LLM sees the full picture unless it explicitly narrows. This is a
deliberate divergence from the upstream default — the issue's curl
example also uses all three.

The values are sent lowercase as repeated `status=` query params. The
upstream API accepts both lowercase (`accepted`) and the URI form
(`http://familysearch.org/v1/Accepted`); we use the lowercase form.

### `includeSummary` — optional

When `true`, each match includes the full GEDCOMX summary of the
matched entity (persons, places, source descriptions). Default `false`
keeps responses compact.

### `count` — optional

Result page size. FS API default is 5 — too small for a useful
LLM-facing tool. We default to **20** and clamp to `[1, 50]`.

### Unresolvable ids

**For a record persona, a well-formed id the service cannot resolve is reported
as an error, not as zero matches. For a tree person the tool first asks the
tree-persons endpoint (see "What the two tree-person tools do with it").** Upstream answers `200` in both cases and the two bodies are
otherwise identical — same `title`, `entries: []`, `results: 0`. The only
explicit discriminator is a `not-found` entry in `links` (an epoch `updated` of
`1970-01-01T00:00:00.001Z` is a second tell; the link is the one the tool keys
on). A `not-found` link does **not**, by itself, establish that the id names
nothing — see *A live tree person returns the same shape* below. Measured
2026-09-10:

| | genuine zero | never-assigned id |
|---|---|---|
| `entries` / `results` | `[]` / 0 | `[]` / 0 |
| `title` | `Matches for <ark>` | `Matches for <ark>` |
| `links` | `self` | `not-found`, `target-system`, `self` |
| `updated` | real timestamp | epoch |

Collapsing the two would hand the agent "nothing is attached to this record"
when the truth is "you asked about a record that does not exist" — opposite
research decisions from the same output. It is the failure shape of an outage
recorded as an absence: the same one that lets a failed wiki lookup persist as
"the wiki has no page for this place".

**A merged-away tree person returns this same not-found shape (measured
2026-09-15).** The 2026-09-10 evidence above used an id that was
*never* assigned. To test an id FamilySearch *did* assign and later retired,
the 842 distinct tree PIDs in the committed gedcomx fixtures were swept against
the tree-persons endpoint (`redirect: manual`); exactly one redirected —
`KD96-TV5` → survivor `KW66-5VV` (a `301` with a `Location` to a different id is
FamilySearch's merge signal; `person-read.ts` follows it, and a *delete* would
be `410`, which did not occur). Querying the match endpoint for
`ark:/61903/4:1:KD96-TV5` in **both** the `records` and `tree` collections
returned the identical unresolvable-id shape — `200`, `results: 0`, `entries:
[]`, a `not-found` link, epoch `updated` — the same as a never-assigned id, not
a populated match set describing the survivor. So resolution-to-survivor
(**Outcome B** — the survivor's matches surfacing under the retired `queryArk`)
was **not observed**. One limit on this run: the survivor `KW66-5VV` is itself
restricted — `person_read` returns `403`, i.e. it *exists* but is not viewable
(distinct from a `404`) — and the match endpoint returns the same not-found shape
for `KW66-5VV` too, so the evidence cannot separate "the match endpoint ignores
the merge redirect" from "it follows the redirect to a survivor that itself has
no visible matches." Either way the retired id yields not-found, not the
survivor's matches. The 2026-11-09 measurement below settles that question: the
redirect **is** followed, so Outcome B holds wherever the survivor has a
match-resolution record of its own. A populated retired-vs-survivor comparison
could not be made here;
this rests on the single merged-away candidate the pool yielded (n=1). The pool
is the tree PIDs in the committed `*.gedcomx.json` fixtures, and its one redirect,
`KD96-TV5`, was **not** an organic discovery: it is a deliberately-embedded id in
the `christian-hole-quality` eval fixture, chosen there because it was already
known to be tombstoned on real FamilySearch. So `1/842` is **not** an
encounter-rate estimate — it does not establish how often an organic research
session hits a retired id; it is a property of *this* committed-fixture pool on
this date, not a general FamilySearch merge rate. This paragraph records what was
measured; it does not prescribe a behaviour or error-text change.

**A live, viewable tree person returns the same not-found shape, so the shape
does not mean "no such person" (measured 2026-11-09).** Every row below was
produced by `npx tsx dev/probe-match-not-found.ts` on 2026-11-09, paired with a
`GET /platform/tree/persons/<pid>` (`redirect: "manual"`, status only) as an
independent existence oracle. `links` is the match response's link set.

| id | tree-persons | match `links` | `updated` | what it is | measured |
|---|---|---|---|---|---|
| `P4M8-VM7` | `200` | `not-found`, `target-system`, `self` | epoch | live, viewable, 0 sources | 2026-11-09 |
| `L4BP-ZWW` | `200` | `not-found`, `target-system`, `self` | epoch | live, viewable | 2026-11-09 |
| `KW66-5VV` | `403` | `not-found`, `target-system`, `self` | epoch | exists, restricted | 2026-11-09 |
| `KD96-TV5` | `301` → `KW66-5VV` (`403`) | `not-found`, `target-system`, `self` | epoch | merged, survivor restricted | 2026-11-09 |
| `LZNY-BRF` | `301` → `PFTB-NS6` | `target-system`, `self` | real | merged away | 2026-11-09 |
| `PFTB-NS6` | `200` | `target-system`, `self` | real, same instant as `LZNY-BRF` | the survivor | 2026-11-09 |
| `ZZZZ-ZZZ` | `404` | `not-found`, `target-system`, `self` | epoch | never assigned | 2026-11-09 |
| `L6KS-9PW` | `200` | `self` | real | control, 1 match | 2026-11-09 |
| `275H-YL3` | `200` | `self` | real | control, 10 matches | 2026-11-09 |
| `KNDX-MKG` | `200` | `self` | real | control, 2 matches | 2026-11-09 |

**Nothing in the response body separates a live person from a never-assigned
id.** `P4M8-VM7` (tree-persons `200`) and `ZZZZ-ZZZ` (tree-persons `404`) were
compared field by field: identical key sets (`entries`, `links`, `results`,
`title`, `updated`), identical `entries: []` / `results: 0`, identical link
names, epoch `updated` on both. The only differing values are the id echoed back
in `title` and in the `not-found` and `self` hrefs. So the two cases are
separable **only** by an independent existence check, not by keying on any field
of this answer.

The three controls rule out the account-or-token hypothesis for this run: on the
same token and date they returned populated results with no `not-found` link, so
the not-found answers above are about those ids rather than a degraded slot.
`P4M8-VM7`'s person page was checked by hand the same day and shows no Record
Hints — its one Research Help item is the "No Sources Attached" data-quality
notice — so **zero matches is the correct answer for him and the error is not**.

**This qualifies the merged-away finding above.** A merged-away id does *not*
uniformly return not-found: `KD96-TV5` does and `LZNY-BRF` does not. The
difference is **not** the survivor's viewability — `P4M8-VM7` and `L4BP-ZWW` are
live and viewable and read not-found anyway. It is whether a match-resolution
record exists for the id at all, which `updated` reports: the epoch on every
not-found row above, a real timestamp on every other.

`LZNY-BRF` and its survivor `PFTB-NS6` return the same links, the same
`results`, and the same `updated` to the millisecond
(`2026-09-30T23:22:04.016Z`), so the retired id is serving the **survivor's**
record. That is Outcome B, measured rather than inferred — the 2026-09-15 run
recorded it as not observed and could not have observed it, since its only merge
candidate's survivor had no record either. `KD96-TV5` reads not-found because
`KW66-5VV` has no record, not because it is restricted. The 2026-09-15
paragraph's reading holds for its own case and not as a general rule.

**The record-persona (`1:1:`) side is NOT ESTABLISHED.** No independent
retirement/merge oracle exists for a record persona: `person_read` and
`person_quality` are tree-only, `record_read` distinguishes only found vs `404`
(a `404` cannot prove an id was ever assigned), and this endpoint's own
`not-found` link is the artifact under test — so a retired `1:1:` persona cannot
be told apart from a never-assigned one with the tools available. The tree-person
result above is therefore not generalised to record personas.

**What the two tree-person tools do with it.** `person_record_matches` and
`person_person_matches` do not report a `not-found` link as "no such person",
because the table above shows live people carry it. They make **one** status-only
`GET /platform/tree/persons/<pid>` (`redirect: "manual"`; not `person_read`, which
fetches memories and relatives) and map the status:

| tree-persons status | answer |
|---|---|
| `200`, `204` (living), `403` (restricted) | the person exists: zero matches, `resultCount: 0` |
| `301` (merged) | throws, naming the survivor from `Location` so the caller can retry with it |
| `404`, `410` | throws "FamilySearch has no tree person at `<ark>` …" |
| `401` | throws the sign-in message |
| `429`, `5xx`, timeout, network error | throws "Could not confirm whether `<pid>` exists …": never "no such person", never zero matches |

The check gets what the match request left of its timeout and retry budget
(`window`), not a second copy of it, so `tree_gaps`' deadline still holds; with
nothing left it makes no request and throws "Could not confirm …". A spent budget
is re-thrown as it is there. The record-persona tools (`record_person_matches`,
`record_record_matches`) keep the throw: that side has no existence check.

Reproduce with `dev/probe-match-not-found.ts`.

### What we deliberately don't expose

- `includeFlags` — when populated, surfaces per-match boolean flags on
  `matchInfo[]` (e.g. `hasFourOrMorePeople`, `addsOtherFact`) that
  would be useful to a `tree-edit` skill. We don't expose it: on this
  token, `includeFlags=true` returns a **degenerate empty feed** for every
  call tested, including the exact shape that returned flags on a
  teammate's account on 2026-05-27. Sending `none`/`false`/omitted behave
  identically (server default `none`); `all`/`person` return `400 Bad
  Request`.

  **It is not a filter on entries.** A genuine zero keeps the full envelope
  (`title`, `updated`, `links`, `results`); the flag response carries none of
  it, and under `Accept: application/atom+xml` the server returns an entirely
  empty `<feed/>`. The server is constructing an empty feed, which also rules
  out serialization and content negotiation.

  **The cause is not decidable from our side, and the OAuth-scope explanation
  this section used to assert is not one we can state.** `SCOPES` in
  `src/auth/config.ts` is the single string `offline_access` for every token
  this codebase mints (`src/auth/login.ts` passes it verbatim), and the access
  token is opaque rather than a JWT, so there is no per-user scope difference
  here to point at and nothing checkable client-side. Roughly 35 requests
  across both collections, every status/count/minConfidence permutation, ARK
  and bare-pid, and five `Accept` types never once returned a populated flag
  set. Settling this needs FamilySearch, not another probe from us — do not
  spend a session re-probing it.

---

## Output

Same shape for all four tools:

```typescript
{
  queryArk: string;     // The full ARK we actually sent (after normalization)
  resultCount: number;  // body.results — total matches at this status/confidence,
                        // less pending matches under 4 dropped from this page
  returned: number;     // entries.length — what came back in this response
  title: string;        // body.title — e.g. "Matches for ark:/61903/4:1:KNDX-MKG"
  updated: string;      // body.updated — ISO timestamp of the last index refresh
  matches: Array<{
    ark: string;                                              // canonical ARK (ark:/61903/...)
    pid: string;                                              // bare personId
    arkType: "1:1:" | "4:1:";
    confidence: 1 | 2 | 3 | 4 | 5;
    score: number;                                            // 0..1
    title: string;                                            // source/collection title
    status: "accepted" | "pending" | "rejected";
    collection: string;                                       // matchInfo[0].collection URI (the same generic URL on every match; use `title` to tell collections apart)
    published?: string;                                       // ISO timestamp
    summary?: SimplifiedSummary;                              // only when includeSummary=true
  }>;
}
```

A tree person who exists but has no match data answers with `matches: []` and
`resultCount: 0`, with no error. That is a true answer, not an unread one.

The status URI form returned by the API
(`http://familysearch.org/v1/Accepted`) is mapped back to bare lowercase
(`"accepted"`) before returning to the LLM, matching the input shape.

The `arkType` is derived from the `id` field — `1:1:` for record
personas, `4:1:` for tree people.

### `summary` — only when `includeSummary=true`

Pass-through of `entry.content.gedcomx`. We do **not** run this through
`toSimplified()` from `gedcomx-convert` yet — the summary is a
single-person GEDCOMX with sourceDescriptions, not a full record GEDCOMX,
and the simplifier has not been tested against this shape. Future
revision may add simplification once we confirm the round-trip works.

---

## Real example (verified live, 2026-05-25)

`person_record_matches({ id: "KNDX-MKG" })` (George Washington, tree
person, status defaulting to all three):

Sent:
```
GET https://sg30p0.familysearch.org/search/match/resolutions/match/matches?
  collection=records&
  id=ark:/61903/4:1:KNDX-MKG&
  minConfidence=1&
  status=accepted&status=pending&status=rejected&
  count=20
```

Received (truncated): `{ title: "Matches for ark:/61903/4:1:KNDX-MKG",
results: 3, entries: [3 entries — 1 accepted, 2 rejected], updated:
"2025-09-11T..." }`.

Mapped output:
```jsonc
{
  "queryArk": "ark:/61903/4:1:KNDX-MKG",
  "resultCount": 3,
  "returned": 3,
  "title": "Matches for ark:/61903/4:1:KNDX-MKG",
  "updated": "2025-09-11T16:56:42.040Z",
  "matches": [
    {
      "ark": "ark:/61903/1:1:QPZP-Y6G4",
      "pid": "QPZP-Y6G4",
      "arkType": "1:1:",
      "confidence": 5,
      "score": 0.97402465,
      "title": "BillionGraves Index",
      "status": "accepted",
      "collection": "https://familysearch.org/platform/collections/records",
      "published": "2024-09-19T20:07:47.508Z"
    }
    // ...two more
  ]
}
```

---

## Errors

| Condition                                | Behavior                                                                                       |
|------------------------------------------|------------------------------------------------------------------------------------------------|
| Not logged in                            | Throws `getValidToken(principal)`'s standard "User is not logged in to FamilySearch. Call the login tool to authenticate." |
| Empty `id`                               | Throws "`<tool_name>` requires a non-empty id (e.g. `\"KNDX-MKG\"`)."                          |
| `id` is a full ARK with the wrong prefix | Throws "Expected `<expected-prefix>` ARK but received `<actual-prefix>`. Did you mean `<sibling-tool>`?" |
| `id` has unrecognized shape              | Throws "Unrecognized id `<value>`. Expected a personId (e.g. `\"KNDX-MKG\"`) or a full FamilySearch ARK." |
| `minConfidence` out of `[1, 5]`          | Throws "minConfidence must be 1..5."                                                          |
| `count` out of `[1, 50]`                 | Throws "count must be 1..50."                                                                 |
| `status[]` contains unknown value        | Throws "Unknown status `<value>`. Expected `accepted`, `pending`, or `rejected`."             |
| Upstream 401                             | Re-throws as "FamilySearch match API rejected the request: 401 Unauthorized. Call the login tool to authenticate." In hosted mode, the hosted reconnect instruction (`HOSTED_REAUTH_INSTRUCTION`) instead, via `rejectedTokenMessage`, since `login` cannot open a sign-in page there. |
| Upstream 400 (bad ARK)                   | Re-throws as "FamilySearch rejected the id `<value>` as a malformed ARK."                     |
| Upstream non-2xx                         | Re-throws as "FamilySearch match API error: `<status> <statusText>`."                         |
| Upstream 200 carrying a `not-found` link | Record persona: throws "FamilySearch has no record persona at `<ark>` …". Tree person: checks the tree-persons endpoint first — see "Unresolvable ids": a person who exists returns zero matches; `301` throws naming the survivor; `404`/`410` throw "FamilySearch has no tree person at `<ark>` …"; `401` throws the sign-in message; any other status or a network error throws "Could not confirm whether `<pid>` exists …" |
| Network error                            | Re-throws as "Could not reach FamilySearch match API: `<cause>`." (`<cause>` from `describeFetchError`, `src/utils/http.ts`)                           |
| Response not JSON / missing entries      | Throws "FamilySearch match API returned an unexpected response body."                          |

No retries — single attempt per call. Callers can retry if they hit
network errors. (This matches `person_read` and `same_person`.)

---

## Auth

Uses `getValidToken(principal)` from `src/auth/refresh.ts`. Passes the token as
`Authorization: Bearer <token>`. Sends `User-Agent: BROWSER_USER_AGENT`
from `src/constants.ts` (FS WAF rejects non-browser UAs). Do not
re-implement token logic.

---

## What NOT to do

- Don't send `includeFlags=true` — it returns a degenerate empty feed on this
  token, for reasons not decidable from our side.
- Don't accept arbitrary ARK prefixes (e.g. `1:2:` record sources,
  `3:1:` images) — only `1:1:` and `4:1:`.
- Don't omit `status` — the upstream default is `Pending` only, which
  hides accepted matches.
- Don't try to paginate beyond a single page — the API exposes
  `links.self.href` but no `next`-link in our probed responses.
  Callers needing more results pass a larger `count` (up to 50).
- Don't reuse `count` from `same_person` — that tool is a POST
  with a totally different shape. These are GET, share nothing beyond
  the auth helper.

---

## Downstream consumers

These tools enable a class of "given this entity, what are its
neighbours" skills:

- `tree-edit` skill can suggest record attachments via
  `person_record_matches`.
- Extraction (`extraction_append`) could warn about already-attached
  records via `record_person_matches`.
- A future `merge-candidate` skill can use `person_person_matches`.
- Extraction could suggest collateral records via
  `record_record_matches`.

None of these consumers are written yet — this issue only ships the
tools. Skill wiring is downstream work.

---

## Test plan

- Unit tests (`tests/tools/match-by-id.test.ts`) with mocked `fetch`:
  - Input validation (bare pid, full ARK same prefix, full ARK wrong
    prefix, empty, malformed) for one tool, plus a smoke check that
    each of the other three uses the right (collection, prefix) combo.
  - URL construction: every required + default query param appears
    exactly once in the URL; `status[]` repeats correctly.
  - `includeFlags` is NEVER part of the URL (it returns the empty feed
    described under "What we deliberately don't expose").
  - Every accepted id spelling reaches the same upstream `id` param, and a
    sidecar-internal `p_…` id is still refused.
  - Happy-path parsing of a populated entry (`status` URI → lowercase,
    `id` URL → pid + ark + arkType, `matchInfo[0].collection`).
  - `includeSummary=true` passes through `content.gedcomx` as `summary`.
  - `person_record_matches` returns no pending match under confidence 4 at any
    caller floor, keeps accepted and rejected matches at every confidence, and
    the other three tools return pending matches as before.
  - 401 / 400 / 500 / network-error paths produce the spec'd messages.
- Live smoke (`dev/try-match-by-id.ts`) hit each of the 4 tools against
  the verified Lincoln + Washington ARKs.
- Full `npm test` must pass with all pre-existing tests still green.
