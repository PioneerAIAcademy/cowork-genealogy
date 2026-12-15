# Person Ancestors Tool — Implementation Spec

## Overview

An MCP tool that reads a person's **pedigree** from the FamilySearch
Family Tree: given one tree-person ID, it returns that person plus up to
N generations of ancestors, each tagged with its **Ahnentafel
(ascendancy) number** so the caller can reconstruct the tree. Results
are returned as simplified GedcomX.

Requires authentication (OAuth tokens from the `login` tool). Wraps the
documented FamilySearch platform endpoint
`GET /platform/tree/ancestry` ("Read Ancestry").

This is the **walk-up-the-tree** primitive. It complements:

- `person_search` — find a candidate person in the tree (returns a
  tree-person ID).
- `person_read` — read one person plus immediate relatives (parents,
  spouses, children).
- **`person_ancestors`** (this tool) — read many generations upward in
  one call, as a numbered pedigree.

```
person_search({ surname, givenName, ... })   // find the starting person
  ↓  user picks one → personId (e.g. "LZJW-C31")
person_ancestors({ personId, generations: 4 })   // walk up 4 generations
```

### The ascendancy number (the one field we add — and why)

The endpoint returns a flat list of persons (up to 215 at
`generations=8`) and — confirmed by probe — **no parent-child
relationships at all**. The *only* thing encoding the tree structure is
the **ascendancy number** FamilySearch puts on each person
(`display.ascendancyNumber`). It is the classic Ahnentafel numbering:

- `1` = the starting person (the root).
- `1-S` = the root's spouse. The `-S` suffix marks a spouse; the root's
  spouse is returned by default.
- `2` = father, `3` = mother.
- Rule: a person numbered *n* has father *2n* and mother *2n + 1*.

So `4`/`5` are the father's parents, `6`/`7` are the mother's parents,
and so on. **`ascendancyNumber` is a string** (`"1"`, `"2"`, `"1-S"`),
not an integer — the `-S` suffix and future variants require it.

`toSimplified` reads only `names`, `gender`, `facts`, and `identifiers`
— it never looks at the `display` block, so the ascendancy number is
**not carried through conversion**. Because simplified GedcomX has no
slot for a pedigree position, this tool **re-attaches the number onto
each converted person afterward** (read from the raw person still in
hand). This is the identical move `person_read` makes to re-attach
`living`. Without it the output would be a meaningless flat list, so this
one addition is what makes "convert the results" preserve the result's
meaning — it is not optional enrichment. Nothing else is added: no
envelope, no derived summary fields.

---

## Input

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `personId` | string | No | *current user* | The starting tree-person ID (e.g. `"LZJW-C31"`). The root of the pedigree (ascendancy number `1`). Maps to the endpoint's `person` parameter. **Optional** — when omitted (or empty), the tool resolves the logged-in user's own tree person and returns the user plus their ancestors (see *Defaulting to the current user*). |
| `generations` | number | No | `3` | How many generations of ancestors to return above the root. Integer **1–8** (FamilySearch's hard maximum). |
| `spouse` | string | No | — | Also include this spouse's ancestry. A spouse tree-person ID, or the literal `"UNKNOWN"` to let FamilySearch choose the spouse. |
| `personDetails` | boolean | No | `false` | When `true`, each person carries a full `facts` array (Birth, Death, …). When `false` (the API default), persons have only name, gender, and `ascendancyNumber` — **no facts, no dates**. The LLM sets this when the user asks for dates/vitals. |
| `marriageDetails` | boolean | No | `false` | When `true`, the response includes `relationships` — `Couple` entries with marriage facts between the ancestral couples. When `false`, no `relationships` are returned. |
| `descendants` | boolean | No | `false` | When `true`, additional descendant detail is returned for persons in the pedigree. |

No field is strictly required: omitting `personId` defaults to the
current user (below). The other five map one-to-one to the endpoint's
optional parameters (the task is to "expose the parameters of that
call"). `personDetails`, `marriageDetails`, and `descendants` are
independent per-call toggles the LLM flips based on the user's request;
their schema descriptions state exactly what each adds so the model can
choose correctly.

### Defaulting to the current user

When `personId` is omitted (or an empty/whitespace string), the tool
first resolves the **logged-in user's own tree person** and uses it as
the root. So `person_ancestors({})` returns *you and your ancestors* — a
convenient "me" shortcut.

Resolution calls `GET /platform/users/current` ("Read Current User") and
reads **`users[0].personId`** *(probe-confirmed 2026-06-04)*. That
response also carries account PII (`helperAccessPin`, `birthDate`, names,
…) — the tool reads **only** `personId` and never surfaces or logs the
rest. The user's own person is typically `living`; running ancestry on it
is fine (it returns `persons: [self]` when no ancestors are entered — not
an error).

**Footgun — the LLM must not omit `personId` for a *named* person.**
Omitting it always means "the current user," so a request like *"show me
Abraham Lincoln's ancestors"* must **not** be answered by calling
`person_ancestors({})` (that would return the *user's* ancestors). For
any person other than the user, the LLM resolves the name to a tree ID
via `person_search` first, then passes that `personId`. The tool
description states this explicitly. Omit `personId` **only** for
self-requests (*"my ancestors,"* *"my great-grandparents"*).

### Examples

Four generations of Abraham Lincoln's ancestors (lean):
```json
{ "personId": "LZJW-C31", "generations": 4 }
```

Full vitals on each ancestor, with marriage facts between couples:
```json
{ "personId": "LZJW-C31", "generations": 3,
  "personDetails": true, "marriageDetails": true }
```

Include a chosen spouse's ancestry too:
```json
{ "personId": "LZJW-C31", "generations": 4, "spouse": "LCHV-P5R" }
```

The current user's own ancestors (no `personId`):
```json
{ "generations": 4 }
```

---

## Output

The tool returns the pedigree **as a simplified GedcomX graph, directly**
— the same shape `person_read` returns, with no wrapping envelope:

```typescript
{
  persons: AncestorPerson[];
  relationships?: SimplifiedRelationship[];  // present ONLY with marriageDetails
  notes?: string[];                          // present ONLY when an edge was dropped
}
```

There is intentionally **no** `personId` / `generations` / `ancestorCount`
envelope: the count is `persons.length`, the generation depth is what the
caller passed, and the root is the person whose `ascendancyNumber` is
`"1"`. Adding those would be redundant metadata the task did not ask for.
**Nothing is added except loss reporting** — `notes[]` below, and only when the
tool silently discarded something the caller asked for.

That exception is narrow and deliberate, and it is stated here because this
paragraph is the line that would otherwise be cited to revert it. Redundant
metadata can be recomputed from the payload; a *dropped* edge cannot be. Under
`marriageDetails` a discarded `Couple` takes a marriage date and place with it,
to a person who is not in the result — so with no note the caller cannot tell an
ancestor who never married from one whose spouse FamilySearch did not return.
Lead ruling 2026-09-22, option A: report the loss, mirroring
`person_read`. Option B — drop silently and spec the loss — was considered and
rejected, because its defence rested on "no skill feeds this tool into a tree
write today", a fact that can change with nothing watching it.

### Endpoint closure, and `notes[]`

**Every endpoint of every emitted relationship is a person in `persons[]`.** An
edge that names anyone else is discarded and reported in `notes[]`.

FamilySearch's relationship array reaches one hop further than its `persons[]`,
so a `Couple` can name a spouse the response never returned.
A relationship endpoint must name a person in the document (the e2e fixture
gate `tree_integrity_errors` in `eval/harness/e2e/validate_fixture.py`
enforces it, on all four spellings), so an edge to a person not in
`persons[]` cannot be resolved by any reader. Dropping the edge is the
only way to keep every endpoint resolvable.

**Measured, 2026-09-23**, live FamilySearch at 4 generations with
`marriageDetails`, comparing every relationship endpoint against both the raw
`body.persons` and the emitted `persons[]`:

| subject | raw | emitted | rels | dangling | of which filtered by ascendancy | never returned |
|---|---|---|---|---|---|---|
| `LZJW-C31` | 32 | 32 | 27 | **11** | 0 | 11 |
| `LZJW-C31`, `descendants: true` | 37 | 32 | 28 | **13** | **2** | 11 |
| `KNDX-MKG` | 22 | 22 | 20 | **9** | 0 | 9 |
| self pedigree | 7 | 7 | 3 | 0 | 0 | 0 |

**Both causes occur**, which is why the check compares against the emitted list
rather than the raw one. Most dangling endpoints name a person FamilySearch
never returned. But under `descendants: true` five persons arrive with no
`ascendancyNumber`, the filter drops them, and **2 of the 13** dangling
endpoints are theirs — a person present in the response and absent from the
output. Checking the raw response would admit exactly those two.

Every instance was a `Couple`, which is unsurprising: every relationship this
endpoint returns is a `Couple`, so the type says nothing about the dangling ones
specifically. Re-derive before quoting: this is live data and the counts move.

It is **filter-only**: an ancestor whose spouse was not returned keeps their own
entry in `persons[]`; only the edge goes. Retaining the absent person instead
was rejected — `ascendancyNumber` is a required field on `AncestorPerson`, and
endpoint closure rather than person retention is what was ruled.

The guard and the note sentence are shared with `person_read`
(`utils/tree-graph.ts`), so the two tools cannot drift into two wordings of one
fact.

Each **`AncestorPerson`** is a standard simplified person extended with
exactly one ancestry-specific field:

| Field | Type | Description |
|-------|------|-------------|
| `ascendancyNumber` | string | Ahnentafel position (`"1"`, `"2"`, `"1-S"`, …). Re-attached from the raw `display.ascendancyNumber`. **The field that encodes the tree.** |
| `id` | string | FamilySearch tree-person ID (e.g. `"9VMF-H1F"`). Preserved by `toSimplified` — **not** renumbered to `I1`/`N1` (see ID note). |
| `ark` | string \| undefined | Persistent ark URL, from the person's `identifiers`. |
| `gender` | string \| undefined | `"Male"` / `"Female"` / `"Unknown"`. |
| `names` | SimplifiedName[] | **All** name forms FamilySearch returns, each with its `preferred`/`type` flags — `given`/`surname` plus `prefix`/`suffix` when those parts exist (e.g. `prefix: "President"`, `prefix: "Capt"`). Under `personDetails` this includes alternate names (`BirthName`/`AlsoKnownAs`/`MarriedName`), kept as genealogical research clues. Unlike `person_read`, the tool does **not** narrow to a single preferred name; consumers should honor `preferred: true` to pick the display name. |
| `facts` | SimplifiedFact[] \| undefined | Present **only** when `personDetails: true`. Birth/Death/etc. with `date`/`place`. |

`gedcomx.relationships` (present **only** when `marriageDetails: true`)
is an array of simplified `Couple` relationships, each with `person1`
and `person2` as **bare tree IDs** and the marriage `facts`. When
`marriageDetails` is off, the `relationships` key is omitted.

**Per-person `sources` are stripped.** With `personDetails: true` the raw
persons carry `sources`, but the ancestry response includes **no**
top-level `sourceDescriptions`, so those refs would be dangling. They
are removed from this tool's output only; `toSimplified` is unchanged, so
other callers keep their sources. (Same rationale as `person_search`.)

**ID note (don't "fix" this):** `toSimplified` preserves the source
person's FamilySearch ID, so `persons[*].id` are real tree IDs (e.g.
`"9VMF-H1F"`), **not** the abstract `I1`/`N1`/`F1` IDs that
`simplified-gedcomx-spec.md` §3 assigns only when curating a
tree document. Emitting FS IDs here is correct and
matches `person_read` / `person_search`.

### Example — `person_ancestors({ personId: "LZJW-C31", generations: 2 })`

```jsonc
{
  "persons": [
    { "id": "LZJW-C31", "ascendancyNumber": "1",   "gender": "Male",
      "names": [{ "prefix": "President", "given": "Abraham", "surname": "Lincoln" }] },
    { "id": "LCHV-P5R", "ascendancyNumber": "1-S", "gender": "Female",
      "names": [{ "given": "Mary Ann", "surname": "Todd" }] },
    { "id": "9VMF-H1F", "ascendancyNumber": "2",   "gender": "Male",
      "names": [{ "given": "Thomas Herring", "surname": "Lincoln" }] },
    { "id": "KN6W-CSY", "ascendancyNumber": "3",   "gender": "Female",
      "names": [{ "given": "Nancy Elizabeth", "surname": "Hanks" }] },
    { "id": "LKBG-8W2", "ascendancyNumber": "4", "gender": "Male",   "names": [{ "prefix": "Capt", "given": "Abraham", "surname": "Lincoln" }] },
    { "id": "LXQL-TV6", "ascendancyNumber": "5", "gender": "Female", "names": [{ "given": "Bathsheba", "surname": "Herring" }] },
    { "id": "L1H7-RXW", "ascendancyNumber": "6", "gender": "Male",   "names": [{ "given": "Joseph",    "surname": "Hanks" }] },
    { "id": "PSPQ-97W", "ascendancyNumber": "7", "gender": "Female", "names": [{ "given": "Ann Nanny", "surname": "Lee" }] }
  ]
}
```

How to read it: walk `persons`; `ascendancyNumber` tells you the tree —
`2` and `3` are person `1`'s parents; `4`/`5` are `2`'s parents; `6`/`7`
are `3`'s parents. No nesting needed. Persons are emitted in the order
FamilySearch returns them (root, root's spouse, then ascending Ahnentafel
order); the tool does not re-sort. In this lean default there are **no
dates** — to get them, the LLM sets `personDetails: true`.

### Example — with `personDetails: true, marriageDetails: true`

```jsonc
{
  "persons": [
    { "id": "LZJW-C31", "ascendancyNumber": "1", "gender": "Male",
      "names": [{ "prefix": "President", "given": "Abraham", "surname": "Lincoln" }],
      "facts": [
        { "type": "Birth", "date": "12 February 1809", "place": "Sinking Spring Farm, Hardin, Kentucky, United States" },
        { "type": "Death", "date": "15 April 1865",    "place": "Washington, District of Columbia, United States" }
      ] }
    // ... the other persons, each now carrying facts ...
  ],
  "relationships": [
    { "type": "Couple", "person1": "9VMF-H1F", "person2": "KN6W-CSY",
      "facts": [{ "type": "Marriage", "date": "12 June 1806", "place": "Washington, Kentucky, United States" }] }
  ]
}
```

---

## Tool Schema

```typescript
{
  name: "person_ancestors",
  description:
    "Read a person's ancestors (pedigree) from the FamilySearch Family Tree. " +
    "Given a tree-person ID, returns that person plus up to N generations of " +
    "ancestors as simplified GEDCOMX, each tagged with an ascendancyNumber " +
    "(Ahnentafel position: 1 = the person, 2 = father, 3 = mother, 2n/2n+1 = " +
    "that person's parents; the -S suffix marks a spouse). Set generations " +
    "(1-8, default 3) for depth, personDetails: true for full birth/death " +
    "facts on each ancestor, marriageDetails: true for marriage facts between " +
    "couples. If personId is omitted, returns the CURRENT logged-in user's " +
    "own ancestors. For any OTHER (named) person, first call person_search " +
    "to get their personId — do NOT omit personId for someone other than the " +
    "user. To keep what you find about a Family Tree person, copy them into " +
    "the researcher's own tree with user_tree_copy. Requires authentication " +
    "— call the login tool first if not " +
    "logged in.",
  inputSchema: {
    type: "object",
    properties: {
      personId:        { type: "string",  description: "FamilySearch tree-person ID of the root person (e.g. \"LZJW-C31\"). Optional — omit to use the logged-in user's own tree person (returns the user and their ancestors). Omit ONLY for self-requests; for a named person, resolve their ID with person_search first." },
      generations:     { type: "number",  description: "Generations of ancestors to return above the root. Integer 1-8. Defaults to 3." },
      spouse:          { type: "string",  description: "Also include this spouse's ancestry. A spouse tree-person ID, or \"UNKNOWN\" to let FamilySearch choose the spouse." },
      personDetails:   { type: "boolean", description: "When true, include a full facts array (Birth, Death, ...) on each person. Defaults to false (name, gender, and ascendancyNumber only — no dates)." },
      marriageDetails: { type: "boolean", description: "When true, include relationships (Couple entries with marriage facts) between the ancestral couples. Defaults to false." },
      descendants:     { type: "boolean", description: "When true, include additional descendant detail for persons in the pedigree. Defaults to false." }
    }
  }
}
```

No field is required via JSON Schema — omitting `personId` triggers the
current-user lookup. `generations` range (1–8) is checked in
`validateInput` for a clear error message before the call (the server
also enforces it — see Error Handling).

---

## Authentication

Requires a valid FamilySearch access token. Calls `getValidToken(principal)` from
`src/auth/refresh.ts` — the single entry point for authenticated tools.
Do not re-implement token plumbing. If the user is not authenticated,
`getValidToken(principal)` throws an LLM-instruction error directing them to the
`login` tool; the handler lets it propagate.

**No browser User-Agent is required.** *(Empirical, probe 2026-06-02:
the platform host `api.familysearch.org` is not behind the Imperva WAF —
requests succeed with and without a UA. Same host contract as
`person_read` / `person_search`.)*

No `Accept-Language` header is sent. The tool reads only
locale-independent fields — `fact.*.original` (via `toSimplified`) and
`display.ascendancyNumber` (a numbering token) — so the session locale
does not affect output. (Matches `person_read`.)

---

## FamilySearch API Reference

**Endpoint (auth required):**

```
GET https://api.familysearch.org/platform/tree/ancestry
Authorization: Bearer <access_token>
Accept: application/x-fs-v1+json
```

**Tool input → API parameter mapping:**

| Tool input | API parameter | Notes |
|------------|---------------|-------|
| `personId` | `person` | The resolved root ID — the supplied `personId`, or the current user's `personId` when omitted. |
| `generations` | `generations` | Sent as the resolved value (default `3`). |
| `spouse` | `spouse` | ID or `"UNKNOWN"`. Omitted when absent. |
| `personDetails=true` | `personDetails=true` | Omitted when false/absent. |
| `marriageDetails=true` | `marriageDetails=true` | Omitted when false/absent. |
| `descendants=true` | `descendants=true` | Omitted when false/absent. |

URL-encode every value with `encodeURIComponent`.

**Response shape** *(confirmed by probe 2026-06-02):*

```
response.persons[]
  .id                                  -> bare tree-person ID
  .living                              -> boolean
  .gender.type                         -> URL form (e.g. "http://gedcomx.org/Male")
  .names[].nameForms[].fullText/.parts -> name (read by toSimplified)
  .identifiers["http://gedcomx.org/Persistent"][0] -> ark URL
  .display.ascendancyNumber            -> STRING Ahnentafel number ("1", "2", "1-S")  [re-attached]
  .display.name/.gender/.lifespan      -> normalized summary (NOT read by this tool)
  .facts[]                             -> present ONLY with personDetails=true
  .sources[]                           -> present with personDetails; dangling (no sourceDescriptions) -> STRIPPED
response.relationships[]               -> present ONLY with marriageDetails=true
  .type = "http://gedcomx.org/Couple"
  .person1/.person2 { resource (URL), resourceId }   -> resource is read by toSimplified; strip URL -> bare ID
  .facts[] (Marriage)
response.sourceDescriptions            -> NOT returned by this endpoint (so per-person sources are dangling)
```

**Server-side validation (relied upon, mirrored client-side for
clarity):** `generations > 8` → `400 "readAncestry.generations: must be
less than or equal to 8"`; `generations < 1` → `400 "... greater than or
equal to 1"`. Unknown `person` → `404`.

**Current-user resolution endpoint (only when `personId` is omitted):**

```
GET https://api.familysearch.org/platform/users/current
Authorization: Bearer <access_token>
Accept: application/x-fs-v1+json
```

Response *(probe-confirmed 2026-06-04)*:

```
response.users[0].personId   -> the user's tree person ID (e.g. "P8M8-S2C")  [the only field read]
response.users[0].(helperAccessPin, birthDate, givenName, familyName, ...)  -> account PII; NOT read or surfaced
```

A bad token returns `401` with the standard `{ errors: [{ code, message }] }`
body. Per the FS docs, the endpoint "returns partial user data when Tree
Data is unavailable," so `users[0].personId` may be **absent** — handled
as an error (below). No browser User-Agent needed (same host).

---

## Mapping Logic

**Step 0 — resolve the root personId.** If `personId` is a non-empty
string, trim and use it. Otherwise call `getCurrentUserPersonId(token)`
(`GET /platform/users/current`) and use `users[0].personId`. Everything
below operates on the resolved ID.

1. **Convert once.** Build
   `toSimplified({ persons: body.persons, relationships: marriageDetails ? body.relationships : [] })`.
   This yields simplified persons (id, ark, gender, names, facts) and,
   when requested, simplified `Couple` relationships.
2. **Re-attach the ascendancy number.** Index the raw persons by `id`.
   For each simplified person, set `ascendancyNumber` ←
   `raw.display.ascendancyNumber`. A person with no
   `display.ascendancyNumber` is skipped. **Not defensive under
   `descendants: true`:** measured 2026-09-23, five persons on `LZJW-C31` arrive
   with no number and are dropped here. That person loss is **not** reported;
   only the relationships they anchor are, in `notes[]` (step 5). Retaining them
   instead would mean making `ascendancyNumber` optional on `AncestorPerson`,
   which endpoint closure deliberately does not do.
3. **Strip dangling sources.** Delete `sources` from every output person
   (they have no matching `sourceDescriptions`). Mutates this tool's
   result only.
4. **Shape relationships** (only when `marriageDetails`): strip **all four**
   endpoint keys — `parent`, `child`, `person1`, `person2` — to bare tree IDs
   (drop any `…/persons/<id>` URL prefix, same as `person_read`'s
   `extractPersonRef`) and keep the marriage `facts`. All four, not just the
   `Couple` pair: `simplifyRelationship` writes `parent`/`child` from
   `stripFragment(resource)`, which passes an absolute URL through untouched,
   and step 5 compares against bare ids — so an unbared endpoint is dropped
   even when its person **is** returned. Defensive: every probed response
   carries `Couple` only (measured 2026-09-23), so no `ParentChild` is known to
   reach this tool.
5. **Close the endpoints** (only when `marriageDetails`): discard any
   relationship naming a person not in the **emitted** `persons[]`, and report
   the loss in `notes[]`. After step 2's filter and against the emitted list,
   never the raw response — see "Endpoint closure, and `notes[]`" above for why,
   and for the measured rate.

**Assembled result:**
`{ persons, ...(marriageDetails ? { relationships } : {}), ...(dropped ? { notes } : {}) }`. After a
`301` merge the persons come from the merged-to person; the root is
identifiable as `ascendancyNumber === "1"`.

---

## A saved person, and the session's current tree

FamilySearch's ancestry read (`GET /platform/tree/ancestry`) returns the
people and their lifespans whichever tree the session has selected, and facts
only for people of the selected tree (measured 2026-12-10,
`dev/probe-user-tree.ts`, its `ancestry` bullet). A person saved in the
researcher's own `AI Research` tree therefore comes back with no facts while
Family Tree is selected, and a Family Tree person comes back with none while
the `AI Research` tree is selected (8 people and 0 facts, against 54 with
Family Tree selected). Two rules follow:

1. **A saved person's id is refused.** With a `personId` given, the tool first
   reads the person by id (`GET /platform/tree/persons/{id}`,
   `refuseUserTreePerson` in `src/utils/user-tree-write.ts`). When that read
   names a tree (`persons[0].personInfo[0].treeId`), nothing more is sent and
   the tool throws a `RoutineAnswer`: the id is a person in the researcher's
   own tree, this tool reads Family Tree, read the person with
   `user_tree_read` and pass their `family_tree_id` here. A read that names no
   tree is a Family Tree person. A read with no person (204, 404, 410) and a
   403 refuse nothing: the ancestry read reports them as it does today, a
   merged id's 301 included.
2. **The ancestry read runs with Family Tree selected**, inside
   `withSessionTree(principal, "PRIVATE", …)` (`src/utils/session-tree.ts`):
   one `POST` that selects Family Tree, then the read, and no closing select. A
   301's follow-up read runs under the same select. It holds a shared turn on the
   per-user session-tree lock, so it runs beside `tree_gaps` and the other Family
   Tree readers, and waits only for a call that selects the `AI Research` tree or
   writes to it. The person read and the wait share one 40 s budget from the
   call's start (`USER_TREE_BUDGET_MS`): a wait that reaches it fails with "The
   time limit was reached while another call on this FamilySearch sign-in held
   the session's current tree. Try again.", and the ancestry read is not sent.

Neither applies to a call answered from `treeFixture`, which sends nothing. With
`personId` omitted the id is the account's own Family Tree person
(`/platform/users/current`), so there is no person read; the select is still
sent. The tool stays in `READ_ONLY`.

---

## Error Handling

Mirrors `person_read`'s status handling (shared host contract).

| Condition | Behavior |
|-----------|----------|
| `personId` omitted / empty | Resolve the current user (see *current-user lookup* rows below); not an error. |
| `generations` supplied but not an integer in `[1, 8]` | Throw: `"generations must be an integer between 1 and 8."` |
| Not authenticated | Let `getValidToken(principal)` throw its LLM-instruction error. |
| **Current-user lookup** 401 | Throw the same re-auth message as the ancestry 401 below. |
| **Current-user lookup** 200 but `users[0].personId` absent | Throw: `"Could not determine your FamilySearch tree person (your account may not be linked to one). Pass a personId explicitly."` |
| **Current-user lookup** other non-OK | Throw: `"FamilySearch could not read your current user: HTTP ${status}."` |
| `personId` is a person in the researcher's own tree | Throw a `RoutineAnswer` before the ancestry read: `"person_ancestors: ${personId} is a person in the researcher's own tree, and person_ancestors reads FamilySearch's Family Tree. Read the person with user_tree_read, and pass their family_tree_id here when they have one."` |
| The person read answers 401 or 429 | The same 401 and 429 messages as the ancestry read. Any other status but 204, 404, 410 and 403 (a 5xx after its retries) throws `"FamilySearch answered ${status} … reading person ${personId}."`, and nothing more is sent: going on could return the factless answer the refusal prevents. |
| API returns 204 (no body) | Return `{ persons: [] }`. |
| API returns 301 (person merged) | Follow the `Location` header to the new ID and re-fetch, capped at **1** redirect. Missing `Location` or a second redirect → throw a `"redirect loop"` / `"missing Location"` error. |
| API returns 401 | Throw: `"FamilySearch rejected the access token (401). The session may have expired or been revoked — call the login tool to re-authenticate."` In hosted mode (`isHostedMode`), the hosted reconnect instruction (`HOSTED_REAUTH_INSTRUCTION`) instead, since `login` cannot open a sign-in page there (`rejectedTokenMessage`). |
| API returns 403 | Throw: `"Person ${personId} is restricted and cannot be viewed."` |
| API returns 404 | Throw: `"Person ${personId} not found in the FamilySearch Family Tree."` (a `RoutineAnswer`: a connector caller gets it under the `answer` note) |
| API returns 410 (deleted) | Throw: `"Person ${personId} has been deleted from the FamilySearch Family Tree."` (a `RoutineAnswer`: a connector caller gets it under the `answer` note) |
| API returns 400 | Read body JSON, extract `errors[0].message`, throw: `"FamilySearch ancestry request rejected: ${detail}."` Fall back to a generic message if unparseable. |
| API returns 429 | Throw: `"FamilySearch rate limit reached. Wait a moment and try again."` |
| API returns other non-OK status | Throw: `"FamilySearch ancestry API error: ${status}."` |

---

## Test-fixture mode

When the local config carries `treeFixture` (a starting tree in simplified GedcomX), the
tool answers from it and reaches no FamilySearch endpoint. Only the lite e2e runner writes
the key, into a settings folder of the run's own (`e2e-test-spec.md` §17.3); a bearer
principal never honours it. The walk is `fixtureAncestors` in
`src/utils/tree-fixture.ts`.

- Numbering walks the tree's `ParentChild` edges up from the root, `generations` above
  it: the root `"1"`, a father `2n`, a mother `2n + 1`. The father is a `Male` parent and
  the mother a `Female` one, a `Biological` edge (or one with no `subtype`) before any
  other; a parent of unknown gender takes a slot left free, and a second parent of one
  gender never takes the other's.
- `"1-S"` is the root's first Couple partner. With `spouse` naming one of the root's
  partners, or `"UNKNOWN"`, it is that partner (the first, for `"UNKNOWN"`), and the
  partner's own line is walked the same way with the `-S` suffix (`"2-S"`, `"3-S"`, …). A
  `spouse` who is not a partner gets no `"1-S"`.
- Each person carries `id`, `gender`, `names` (without `id`s) and `ascendancyNumber`,
  plus `ark` when the tree has one; `facts` only under `personDetails`, as FamilySearch
  sends them; no `living` and no `sources`. Under `marriageDetails`, the tree's Couple
  relationships among the returned persons (no `id`, no `sources`), closed and reported
  as above.
- `descendants` adds nothing.
- No `personId` is an error asking for one: the signed-in user's tree person is not in
  the tree. An id the tree does not hold is answered as the live 404 is.
- This shaping restates `mapResponse` rather than feeding it, which would need a
  FamilySearch-shaped body and the network place pass. A parity test
  (`tests/tools/tree-fixture.test.ts`) pins the top-level keys of each person and of
  each relationship of both against each other for every
  `personDetails`/`marriageDetails` combination, all but a relationship's `id`: live
  keeps FamilySearch's, and the fixture answer drops the tree's, which are made up
  (`R1`, `rel-1`). Keys inside names and facts are not compared.

---

## Caching

None. The tree changes as users edit it; caching would risk staleness
for little benefit.

---

## Files

### `packages/engine/mcp-server/src/types/person-ancestors.ts`
FS response types (`FSAncestryPerson`, `FSAncestryDisplay`,
`FSAncestryRelationship`, `FSAncestryResponse`, `FSCurrentUserResponse` =
`{ users?: Array<{ personId?: string }> }`) and tool I/O types
(`PersonAncestorsInput` with `personId` **optional**, `AncestorPerson`,
`PersonAncestorsResult` =
`{ persons: AncestorPerson[]; relationships?: SimplifiedRelationship[] }`).
Reuse shared GedcomX types from `src/types/gedcomx.ts`
(`SimplifiedPerson`, `SimplifiedName`, `SimplifiedFact`,
`SimplifiedRelationship`).

### `packages/engine/mcp-server/src/tools/person-ancestors.ts`
- `personAncestorsToolSchema` — the MCP schema above.
- `personAncestorsTool(input)` — entry point: validate, authenticate,
  resolve root pid (provided or current-user), fetch (with
  `redirect: "manual"`), map.
- `validateInput(input)` — `generations` range check (personId is
  optional; no required check).
- `getCurrentUserPersonId(token)` — `GET /platform/users/current` →
  `users[0].personId`; reuses the 401 message and `parseUpstreamErrorBody`;
  throws the "no tree person" error when absent. Inline here for now
  (single caller); promote to `src/auth/` if a second tool needs it.
- `buildUrl(input, pid)` — `person`/`generations`/`spouse`/`*Details`
  builder with `encodeURIComponent`.
- `mapResponse(body, marriageDetails)` — the 4-step mapping above.
- `extractPersonId(location)` — bare-ID parse from a `…/persons/<id>`
  redirect/ref (same shape as `person_read`).

- The person read and the Family Tree select (see "A saved person, and the
  session's current tree"): `refuseUserTreePerson` from
  `src/utils/user-tree-write.ts`, `withSessionTree` and `FAMILY_TREE` from
  `src/utils/session-tree.ts`.

### `packages/engine/mcp-server/src/tool-schemas.ts`
Add `personAncestorsToolSchema` to `allToolSchemas`.

### `packages/engine/mcp-server/src/index.ts`
Add the `person_ancestors` dispatch branch (import tool + input type,
call within the existing try/catch pattern).

### `packages/engine/mcp-server/manifest.json`
Add `{ "name": "person_ancestors" }` to `tools`.

### `packages/engine/mcp-server/dev/try-person-ancestors.ts`
Live smoke-test CLI, e.g.
`npx tsx dev/try-person-ancestors.ts LZJW-C31 --generations 4 --person-details`.

---

## Testing

### `tests/tools/person-ancestors.test.ts`

Mocks `fetch` and `getValidToken`; uses the real `toSimplified`. Fixture:
a trimmed Lincoln ancestry response (root `1`, spouse `1-S`, parents
`2`/`3`, each with `display.ascendancyNumber`, plus one person carrying
`facts` and dangling `sources` for the personDetails cases, and one
`Couple` relationship with a Marriage fact).

| # | Test case | Verifies |
|---|-----------|----------|
| 1 | Returns `{ persons }` for a valid `personId` (default generations) | Happy path |
| 2 | Each person carries `ascendancyNumber` (`"1"`, `"2"`, `"1-S"`) | Ancestry-field re-attach |
| 3 | No envelope: result is the graph directly; `persons.length` matches | Output shape |
| 4 | No `personId` → `/platform/users/current`, the Family Tree select, then ancestry on `users[0].personId`; result is the pedigree. Empty/whitespace `personId` behaves the same | Current-user default |
| 4b | Provided `personId` → the person read, the select (`{treeId: "PRIVATE"}`), then the ancestry read; no `/users/current` lookup | No needless lookup |
| 4d | A user-tree person's id is refused with a `RoutineAnswer` naming `user_tree_read`, with only the person read sent; a person read of 204, 404, 410 or 403 refuses nothing | Saved person refused |
| 4e | Against the fake FamilySearch: a user-tree person's id sends no ancestry read; a Family Tree person's id with the `AI Research` tree selected selects Family Tree, returns the facts, and leaves Family Tree selected | The session's current tree |
| 4c | Current-user lookup 401 → re-auth error; 200 without `users[0].personId` → "Pass a personId explicitly"; other non-OK → generic | Lookup error handling |
| 5 | Throws when `generations` is 0, 9, or non-integer | Range validation |
| 6 | `buildUrl` maps `personId→person`, `generations`, `spouse`, `personDetails`, `marriageDetails`, `descendants`; omits absent params | Param mapping |
| 7 | `generations` defaults to 3 in the URL when not supplied | Default |
| 8 | No `User-Agent` / no `Accept-Language` header sent; `Accept: application/x-fs-v1+json` is | Host contract |
| 9 | Without `personDetails`, persons have no `facts`; with it, facts come through | personDetails switch |
| 10 | Per-person `sources` are stripped even when present in the raw person | Dangling-source strip |
| 11 | With `marriageDetails`, `relationships` has a `Couple` with bare-ID `person1`/`person2` and the Marriage fact; without it, no `relationships` key | Relationship shaping |
| 12 | Person IDs are real FS IDs (e.g. `"9VMF-H1F"`), not renumbered | ID preservation |
| 13 | 204 returns `{ persons: [] }` | Empty handling |
| 14 | 301 follows `Location` and reads the merged-to person; second redirect throws | Merge redirect |
| 15 | Throws auth error when not authenticated | Auth propagation |
| 16 | 401 / 403 / 404 / 410 / 429 each throw their specific message, answered on the person read as well as the ancestry read | Status handling |
| 17 | 400 throws with the extracted `errors[0].message` detail | Upstream-error surfacing |

### Smoke test

```bash
cd packages/engine/mcp-server
npx tsx dev/try-person-ancestors.ts                 # no id → the logged-in user + ancestors
npx tsx dev/try-person-ancestors.ts LZJW-C31
npx tsx dev/try-person-ancestors.ts LZJW-C31 --generations 4 --person-details
npx tsx dev/try-person-ancestors.ts LZJW-C31 --generations 2 --marriage-details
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
- `person_ancestors({ personId: "LZJW-C31", generations: 2 })` — returns
  8 persons; ascendancy `1` is President Abraham Lincoln, `2`/`3` his
  parents, `1-S` Mary Ann Todd.
- `person_ancestors({ personId: "LZJW-C31", generations: 9 })` — fails
  with the generations range error.
- `person_ancestors({ personId: "XXXX-XXX" })` — fails with not-found.
- `person_ancestors` without logging in — returns the auth error.

### Manual Layer 2 (Claude Code)
- *"Show me four generations of Abraham Lincoln's ancestors."* — Claude
  calls `person_ancestors({ personId: "LZJW-C31", generations: 4 })` and
  renders the pedigree from the ascendancy numbers.
- *"…include their birth and death dates."* — Claude re-calls with
  `personDetails: true`.

### Manual Layers 0–3 (smoke → Inspector → Claude Code → Claude Desktop)
Run `dev/try-person-ancestors.ts` for the smoke layer; OAuth setup per
`docs/testing-guides/oauth-tool-testing-guide.md`.

---

## References

- Read Ancestry (endpoint reference): https://developers.familysearch.org/main/reference/readancestry *(verified live 2026-06-02)*
- Read Current User (self-default lookup): https://developers.familysearch.org/main/reference/readcurrentuser *(verified live 2026-06-04)*
- `docs/specs/simplified-gedcomx-spec.md` — output format for the persons/relationships.
- `docs/specs/person-read-tool-spec.md` — sibling tree-read tool; shared
  host contract, status handling, `personId` naming, and the
  envelope-free graph output this tool mirrors.
- `docs/specs/person-search-tool-spec.md` — sibling; dangling-source-strip
  rationale and the find→read→walk chain.

Evidence trail: probe scripts run 2026-06-02 (ancestry numbering, relationships
and sources) and 2026-06-04 (the self default). They were never committed; the
findings above are their record.
