# person_read Tool — Implementation Spec

## Overview

An MCP tool that reads person data from the shared FamilySearch Family Tree.
It returns data in **simplified GEDCOMX format** (`persons[]`,
`relationships[]`, `sources[]`) following the conventions in
`docs/specs/simplified-gedcomx-spec.md`.

The tool accepts a FamilySearch person ID (required) and always returns the
person's parents, **siblings**, spouses and children (`persons[]` +
`relationships[]`) and the sources attached to the **subject**
(`sources[]`, linked through `persons[0].sources`), plus the descriptions behind
the sources FamilySearch holds for a relationship (each linked through
`relationships[].sources`; see "5. Relationships"). Siblings are a second
hop costing one read per parent (see "The sibling fan-out" below). For a
non-living subject the read also pages that person's source-style memories, which the answer returns as a title and links.

**`persons[0]` is the subject**, guaranteed rather than inherited from the order FamilySearch sent. A consumer that needs the subject's own entries cannot use the requested `personId`, because after a 301 the response carries the post-redirect id and the requested one names nobody.

**The answer is trimmed for the model.** The full read is large: Edward Tallman's (KPQ5-V9F; 21 people, 320 sources) was ~163k characters, past Claude Code's ~50k cutoff, so the agent received a "too large, saved to file" error and none of the profile. `personReadTool` therefore returns `trimPersonReadForModel(readPerson(id, { relativeSources: false, memoryText: false, subjectEdgeSourcesOnly: true }))`, and stages the same trimmed value, so the staged copy equals the answer:

- Relatives carry no `sources` refs, and their attached descriptions are **not fetched** (no request, and no "relatives' attached sources could not be read" note). A relative keeps `id`, `gender`, `living` (only when `true`), `names`, and the facts whose `type` is Birth, Death, Christening, Burial or Baptism (`VITAL_PRIMARY_TYPES` plus Baptism): the lead a search needs, not a profile. Marriages are on the Couple relationships, which stay whole. `persons[0]` keeps every fact.
- A relationship that does not name the subject carries no `sources` refs, and the descriptions only it cites are **not fetched**. Only `persons[0]`'s refs, the refs of the relationships that name the subject, and memory sources (`artifact_url`) leave an entry in `sources[]`; any other entry is dropped.
- A source whose `url` carries a record-persona ARK (`1:1:`) has no `citation`; `record_read` returns it for any source an agent reads. A source with no such ARK (an upload, an external link, a memory) keeps its own, the only description of it an agent has.
- No fact (person or couple) or name carries `id`; a fact's `place` is dropped when it equals its `standard_place`, and its `date` when it has a `standard_date`.
- No person carries `ark` (the id names it), `living` is omitted when `false`, and `names[0]` carries neither `preferred` nor `type`. The "Dropped N relationship(s) whose endpoints are not in persons[]" note is not returned (the note that the requested person's own parent was dropped stays).
- Memories are a title and links (`url`, `artifact_url`): no `text`, no `image_ref`, and no transcription is attempted, so the read does not wait on OCR. `image_transcribe` (`memoryArtifactUrl`) reads one.
- Kept: person ids, source ids, source `url`s and titles, and the refs of the subject's relationships.
- An answer still over `MODEL_ANSWER_BUDGET` (40,000 characters) after the above loses the facts of the subject's children and siblings, and then the siblings and their relationships. About 6 of 119 hosted calls were over 40k before this bound.

`project_create` is unaffected: it calls `readPerson` without `relativeSources: false` (default `true`), so the starting tree still imports the relatives' sources with citations and ids. `project_create` also still transcribes memories (`memoryText` defaults to `true`) and imports every relationship's sources. Tallman's trimmed answer is pinned under 25,000 characters by a test over the captured fixture; a synthetic family that trips the size bound is pinned under 40,000.

**Both reads are always on (lead ruling, 2026-09-27).** The
`relatives` and `sourceDescriptions` inputs are still accepted, so a prompt that
passes them does not start erroring, and their values are ignored. The opt-in
flags made "not requested" and "we looked and found nothing" the same empty
array: a caller that omitted `relatives` read a person with parents as having
none, and proposed adding them again. The living-person 204 stub is the one
remaining case where an empty section means "could not see" (see Error
Handling); it is left as it is.

Requires authentication (OAuth tokens obtained via the `login` tool).

**v1 accepts person IDs only — not names.** Name-based person search
requires a separate tool with disambiguation (birth date, spouse, location,
etc.) and is out of scope for v1.

---

## Input

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `personId` | string | **Yes** | FamilySearch person ID (e.g., `"KNDX-MKG"`), or, with `projectPath`, a tree person id from the project's `tree.gedcomx.json` (e.g., `"I1"`). See "A tree person id" below. |
| `relatives` | boolean | No | Accepted and ignored: relatives are always read. |
| `sourceDescriptions` | boolean | No | Accepted and ignored: attached sources, and a non-living subject's memories, are always read. |
| `projectPath` | string | No | Absolute project-folder path. When set, **the read itself is staged** under `results/.staging/` and its handle returned as `staged` (see "Staging the read" below). A path is not a mode flag, so decision 1's "no third flag" does not reach it. Nothing is staged without it. An empty or whitespace-only value is treated as absent. `person_read` transcribes no memory, so nothing is retained under `images/`; `project_create`'s own read, which does, passes the path to `readPerson`. |

Examples:

```json
{ "personId": "KNDX-MKG" }
```

```json
{ "personId": "KNDX-MKG", "projectPath": "/home/me/projects/clegg" }
```

---

### A tree person id

A project's tree keys people `I1`, `I2`… and keeps each one's FamilySearch link in
`ark`, so a caller inside a project often holds a tree id, not a FamilySearch id.
When `projectPath` is set and `personId` is not shaped like a FamilySearch id
(`XXXX-XXX` or `XXXX-XXXX`, any case), the tool reads `tree.gedcomx.json` and finds
the person whose `id` is `personId`. It then reads the FamilySearch id their `ark`
names (`treePidOfArk`, `src/utils/ark.ts`: a `4:1:` ark in any spelling, or a tree
person URL) and reads that profile. Nothing else changes: staging keys
`query.personId` by the id the caller passed, and the result by the id read.

- A tree person with no `4:1:` ark (none, or a record ark) answers
  `Tree person '<id>' has no FamilySearch link (no 4:1: ark in tree.gedcomx.json), so there is no FamilySearch profile to read.`
- An id the tree does not hold answers
  `Person '<id>' not found in tree.gedcomx.json. Pass a tree person id from this project, or a FamilySearch id.`
- Both are routine answers, raised before FamilySearch is reached.
- A FamilySearch-shaped id reads exactly as before, with or without `projectPath`,
  whether or not the tree holds it. Any id with no `projectPath` goes to
  FamilySearch as given, so a tree id there answers
  `Person <id> not found in the FamilySearch Family Tree.`

## Output

The tool returns simplified GEDCOMX. The top-level shape is always:

```json
{
  "persons": [],
  "relationships": [],
  "sources": []
}
```

plus one conditional key:

```json
{ "notes": ["Dropped 1 relationship(s) whose endpoints are not in persons[] (1 ParentChild). ..."] }
```

`notes[]` is present **only** when something was silently dropped or when
`projectPath` is absent (the routing rule below), and is absent entirely
otherwise — so a caller that passes a project and triggers no drop sees the
three-key shape above unchanged. It exists because endpoint closure (below) replaced a loud
`project_create` refusal with a quiet partial loss: a dropped edge to a distant
relative costs a hint, but a dropped edge to the **subject's own parent** costs
the answer to what the caller asked, and that case gets its own line. Counts and
relationship types only — ids would name persons that by definition are not in
`persons[]` and cannot be looked up.

Two more conditional keys ride on a call that carried `projectPath`:
`staged` (`{ resultsRef, returnedCount }`, or `null` when staging failed) and
`stagingError` (the reason, present only beside `staged: null`). Both are
response-only, like `notes[]`, and never tree keys (`TREE_TOP_LEVEL_FIELDS`).
They are serialized **first**, ahead of `persons[]`: a well-sourced read is larger
than the client accepts from one tool call, and the model then sees only a preview
of the head of the text, so a `staged` written last fell outside it and the agent
could not pass the ref on. `server.ts` keeps insertion order.

When `projectPath` is **absent**, the tool appends one entry to `notes[]`: "While
no project exists yet, a request about a named FamilySearch person starts a
project first, through the research skill." It follows any drop notes.

- `persons[]` is always present (at minimum, the requested person)
- `relationships[]` and `sources[]` are always present; an empty array means
  FamilySearch holds none, except on the living-person 204 stub, where both are
  empty because nothing could be read

### Staging the read

When `projectPath` is given, the tool stages the result it is about to return,
after the memories merge, through the shared `stageSearchResults`
(`search-result-staging-spec.md` §5) with `tool: "person_read"`:

```json
{ "query": { "personId": "KNDX-MKG", "relatives": true, "sourceDescriptions": true },
  "results": [ { "personId": "KNDX-MKG", "gedcomx": { "persons": [], "relationships": [], "sources": [] } } ] }
```

- `query` is the trimmed requested id and `relatives: true, sourceDescriptions: true`: what was read, not what was asked, since both inputs are ignored.
- The element's `personId` is the **post-redirect** id: for a merged subject it is
  the surviving person's id and differs from `query.personId`.
- `gedcomx` is the whole (trimmed) response minus `staged`/`stagingError`, including a
  top-level `notes[]` and every source's response-only fields (`notes`, `text`,
  `image_ref`, `artifact_url`). Nothing further is stripped on the way in.

A staged read is evidence, not an input: `project_create` reads the person
itself (`personId`, `project-create-tool-spec.md` §4), and checks a hand-entered
fact or relationship against the project's staged reads before citing it to the
FamilySearch Family Tree. It is **not a search**: it is in
`STAGING_CAPABLE_TOOLS` and not `STAGING_SEARCH_TOOLS`, so no search note fires on
it, and no shipped flow finalizes it with `research_log_append`. An unconsumed
file is removed by the 24h TTL prune. Staging is best-effort: a failure never
fails the read. The staging code is exported as `stagePersonRead`, which the eval
mock calls to stage its canned responses.

### `persons[]`

Each person object:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | FamilySearch person ID (e.g., `"KNDX-MKG"`) |
| `ark` | string | no | **Absent from `person_read`'s answer** (the id names the person). In `project_create`'s read: canonical persistent ARK for the tree person (e.g., `"ark:/61903/4:1:KNDX-MKG"`). Lifted from the raw `identifiers["http://gedcomx.org/Persistent"][0]` resolver URL and normalized by `toArk`. Present on every person FamilySearch returns a Persistent identifier for — in practice all of them; omitted entirely when it supplies none |
| `gender` | string | yes | `"Male"`, `"Female"`, or `"Unknown"` |
| `living` | boolean | yes | Whether the person is marked as living. `person_read`'s answer omits it when `false`, so absent means not living; `project_create`'s read always carries it |
| `names` | object[] | yes | Every name FamilySearch holds for the person, preferred-first (see "Names" below). At least one — a person FS returns with no name at all gets a single `{ given: "", surname: "" }` placeholder |
| `facts` | object[] | no | Life facts (birth, death, etc.). Omitted for living persons with no data. A relative's facts in `person_read`'s answer are only Birth, Death, Christening, Burial and Baptism. |
| `sources` | object[] | no | **On `persons[0]` only in `person_read`'s answer** (relatives carry none; `project_create`'s own read keeps every person's). The sources FamilySearch attached to this person, as `{ ref, page?, quality? }` refs whose `ref` is an id in this response's `sources[]`. FamilySearch attributes sources at the person level, on relationships (below), and essentially nowhere else (lead probe, 2026-09-20: 25 of 25 persons, 0 of 157 facts, 0 of 31 names). Its `tags` and attribution metadata are not carried. **Only refs that resolve in `sources[]` are kept**, and the key is omitted when none do: the subject's refs are `#<id>` fragments that all resolve, while a relative's refs are mostly full URLs to descriptions FamilySearch does not send in this body (probe, 2026-09-30: 0 of 102 and 2 of 79 resolved), and a `SD_*` target is filtered out of `sources[]`. A dangling ref would make `project_create` refuse the whole tree. **Relatives' own sources are carried by `readPerson`'s default read, not by `person_read`'s answer**: the ref is rewritten to `descriptionId`, the bare id FamilySearch sends beside the URL (present on 102/102 and 77/77 URL refs, and equal to the URL's last segment in every one — `dev/probe-relative-sources.json`), and a second per-person read supplies the description so the ref resolves. |

**Names:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | no | Name id, passed through when FamilySearch supplies one (`simplifyName`). Absent otherwise. Dropped from `person_read`'s answer |
| `preferred` | boolean | no | `true` on the name FamilySearch marks preferred, and **only** that name; dropped from `names[0]` in `person_read`'s answer, where the first name is the preferred one by position. Present-or-absent, never `false` — the schema pins it to `const: true`, so an unpreferred name omits the key rather than carrying `preferred: false` |
| `given` | string | yes | Given name(s) (e.g., `"George"`) |
| `surname` | string | yes | Surname (e.g., `"Washington"`) |
| `type` | string | no | Name type (dropped from `names[0]` in `person_read`'s answer), URI-stripped (e.g., `"BirthName"`, `"MarriedName"`, `"AlsoKnownAs"`, `"Nickname"`). An **open** enum (`gedcomx_name_type_recommended`) — treat unrecognized values as data, not as errors. Absent when FS supplies no type |
| `prefix` | string | no | Name prefix (e.g., `"Dr."`, `"Reverend"`) |
| `suffix` | string | no | Name suffix (e.g., `"Jr."`, `"III"`, `"Esq."`) |

**Facts:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | no | Fact id, passed through when FamilySearch supplies one (`simplifyFact`). Absent otherwise — the caller mints one before persisting. Dropped from `person_read`'s answer |
| `type` | string | yes | Fact type — last segment of the GEDCOMX URI (e.g., `"Birth"`, `"Death"`, `"MilitaryService"`) |
| `date` | string | no | Date string as entered (from `date.original`). Dropped from `person_read`'s answer when `standard_date` is present |
| `standard_date` | string | no | Canonical GEDCOM-form sidecar for `date`, from `stdDate` (e.g., `"Abt 1845"`, `"12 Mar 1908"`). Omitted only when `stdDate` cannot parse the input |
| `place` | string | no | Place string as entered (from `place.original`). Dropped from `person_read`'s answer when identical to `standard_place` |
| `standard_place` | string | no | Standardized place-name sidecar for `place`: from the raw GedcomX `place.normalized` when present, otherwise filled by the document-level resolver pass (`toSimplifiedStandardized`). Best-effort — omitted when the resolver cannot match the free-text place |
| `value` | string | no | Fact value when present (e.g., job title for Occupation) |

### `relationships[]`

Always present. Two types:

**ParentChild:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | string | yes | `"ParentChild"` |
| `parent` | string | yes | Person ID of the parent |
| `child` | string | yes | Person ID of the child |
| `subtype` | string | no | `"Biological"`, `"Adoptive"`, `"Step"`, `"Foster"`, `"Guardian"`. Omit when the API does not provide this information. |
| `sources` | object[] | no | The sources FamilySearch attached to the child-and-parents relationship this edge came from, as `{ ref, page?, quality? }` refs whose `ref` is an id in this response's `sources[]`. **Both** edges one relationship produces carry its refs. Only refs that resolve are kept, and the key is omitted when none do. See "5. Relationships". |

**Couple:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | string | yes | `"Couple"` |
| `person1` | string | yes | Person ID of first partner |
| `person2` | string | yes | Person ID of second partner |
| `facts` | object[] | no | Relationship facts (e.g., marriage). Same schema as person facts. |
| `sources` | object[] | no | The sources FamilySearch attached to the relationship, as `{ ref, page?, quality? }` refs whose `ref` is an id in this response's `sources[]`. Only refs that resolve are kept, and the key is omitted when none do. See "5. Relationships". |

### `sources[]`

Always present. Each source object:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Source description ID |
| `title` | string | yes | Source title |
| `citation` | string | no | Formatted citation string. In `person_read`'s answer only on a source with no `1:1:` ARK in its `url` (`record_read` returns the rest); present everywhere in `project_create`'s own read |
| `url` | string | no | URL to the source (ark URL or external URL) |
| `notes` | string[] | no | User-attached notes. Each entry is the text of one note. Also carries the tool's own note when a memory was not transcribed (see below). Omit when empty. |
| `text` | string | no | A memory's text: a story's own words, or OCR of a scan. **Never in `person_read`'s answer**; only `project_create`'s read carries it. Absent for an ordinary tree source, and absent for a memory that was not transcribed. |
| `image_ref` | string | no | Project-relative path (`images/<key>.jpg`) of a retained memory scan. Present only in `project_create`'s read, when a project path was supplied and the save succeeded; never in `person_read`'s answer. |
| `artifact_url` | string | no | The memory artifact's bytes URL, present on every memory source. This is the value `image_transcribe` accepts as `memoryArtifactUrl`, and it also accepts `url`, the human `/memories/<id>` page, resolving it to this value first. `image_read` takes neither: `server.ts`'s unknown-argument guard refuses `memoryArtifactUrl` there. Response-only — absent from `TREE_SOURCE_FIELDS`, so a caller copying a memory source into `tree.gedcomx.json` must drop it. |

#### Memories are merged into `sources[]`

For a **non-living subject**, every read also returns that
person's **source-style memories** as ordinary entries in `sources[]` — nothing
else changes. Memories add **no new key and no memory-vs-source discriminator**, so no
downstream reader has to branch on where a source came from (lead,
2026-08-21). That decision was worded as "the top level stays `{persons,
relationships, sources}`", and the 2026-09-21 endpoint-closure ruling adds a
conditional `notes[]` (above). They agree on what decision 2 protects -- nothing
to switch on, no discriminator -- but the card carries both wordings, and rule 4
was edited when superseded while this was not. The later ruling governs, and the
card still carries the earlier wording unedited. Memory ids and
tree source-description ids are disjoint id spaces (`3475` vs
`SD_PERSON_KWCJ-RN4`, measured 0 overlap), so the two never collide.

**The filter is a proxy on media kind, not an exact test.** FamilySearch
classifies a memory as photo / document / story / audio, **the uploader chooses
it**, and it is not derived from content — no field in the payload answers "is
this a source". So the tool returns *most* source-style memories and *only
rarely* a non-source one, and **it will miss a record scan filed under Photos**.
The one payload-verifiable non-source marker is the person's designated
portrait, which is excluded. Audio and video are dropped.

**Scope: the subject only, on every read of a non-living subject.** Memories
are coupled to sources (lead, 2026-09-27: "coupled everywhere"), and sources are
always read, so the memories leg runs whenever the subject is not living. It is
never run for relatives.

**`person_read` returns no memory text (lead, 2026-11-09).** A memory comes back as a title and links, `url` and `artifact_url`: `readPerson`'s `memoryText: false` skips the phase below, so the answer carries no `text`, no `image_ref` and no "not transcribed" note, and the read no longer waits on OCR. An agent that needs one memory calls `image_transcribe` with its `artifact_url`. The rest of this section is what `project_create`'s read does (`memoryText` defaults to `true`), and so what reaches `research.json` `sources[].transcription`.

**Transcription (decisions 3 and 4), `project_create`'s read.** Every memory the filter keeps is
transcribed inside the read: a story's full text is fetched from its artifact,
and a scan or PDF is OCR'd through the same `image_transcribe` path. Both land
in `text`, so nothing downstream branches on how the text was obtained, and
both reach `research.json` `sources[].transcription` by the same route. A
story's payload text is a 200-character preview cut mid-word, so the artifact is
the only route to the whole story; when that artifact is unavailable the field
is left **absent rather than filled with the preview**, which would read as a
complete short story.

The phase runs under **one ~40s wall-clock budget for the whole phase**, about
five transcriptions in flight, in record-language rank order, with **no count
cap**. The budget exists for the Cowork device bridge's 60s abort on every MCP
call: an unbudgeted phase does not cost a transcription, it costs the whole
person read. **Anything the budget did not reach still comes back** — as a
metadata entry whose `notes` says why, never dropped. **No OCR failure can fail
the read**: a missing OpenRouter key, an OpenRouter error, a timeout, or a 403
on the artifact all degrade to a metadata-only entry.

A memory the budget skipped, the filter missed, or the OCR failed on can be read
directly with `image_transcribe`'s `memoryArtifactUrl` input. **Prefer the
source's `artifact_url`** — it is the bytes URL and is read straight away. Its
`url`, the human `/memories/<id>` page, is also accepted by `image_transcribe`
and costs one extra Memories lookup to resolve. `image_read` takes
`artifact_url` — accepted, though not advertised on its input schema — but not
the page `url`, which it cannot resolve. Like `text` and
`notes`, `artifact_url` is response-only: it is absent from `TREE_SOURCE_FIELDS`,
so a caller copying a memory source into `tree.gedcomx.json` must drop it, and
the write fails loudly rather than silently persisting it.

A **merged** person (301) is resolved before any of this runs: memories are
fetched for the id the redirect landed on, not the id the caller passed.

### Example output

```json
{
  "persons": [
    {
      "id": "KNDX-MKG",
      "gender": "Male",
      "living": false,
      "names": [{ "prefix": "General", "given": "George", "surname": "Washington" }],
      "facts": [
        { "type": "Birth", "date": "22 February 1732", "standard_date": "22 Feb 1732", "place": "Westmoreland, Virginia, British Colonial America", "standard_place": "Westmoreland, Virginia, United States" },
        { "type": "Death", "date": "14 December 1799", "standard_date": "14 Dec 1799", "place": "Mount Vernon, Fairfax County, Virginia, United States", "standard_place": "Mount Vernon, Fairfax, Virginia, United States" },
        { "type": "Burial", "date": "18 December 1799", "standard_date": "18 Dec 1799", "place": "Mount Vernon Estate, Mount Vernon, Fairfax, Virginia, United States", "standard_place": "Mount Vernon, Fairfax, Virginia, United States" },
        { "type": "Occupation", "date": "1749", "standard_date": "1749", "value": "Surveyor" },
        { "type": "MilitaryService", "date": "between 1752 and 1758", "standard_date": "Bet 1752 and 1758", "place": "Virginia, British Colonial America", "standard_place": "Virginia, United States" }
      ]
    },
    {
      "id": "KNZC-6QV",
      "gender": "Female",
      "living": false,
      "names": [{ "given": "Martha", "surname": "Dandridge" }],
      "facts": [
        { "type": "Birth", "date": "2 June 1731", "standard_date": "2 Jun 1731" },
        { "type": "Death", "date": "22 May 1802", "standard_date": "22 May 1802" }
      ]
    },
    {
      "id": "KNDX-MFX",
      "gender": "Male",
      "living": false,
      "names": [{ "given": "Augustine", "surname": "Washington", "suffix": "Sr." }],
      "facts": [
        { "type": "Birth", "date": "1694", "standard_date": "1694", "place": "Westmoreland, Virginia, British Colonial America", "standard_place": "Westmoreland, Virginia, United States" },
        { "type": "Death", "date": "12 April 1743", "standard_date": "12 Apr 1743", "place": "King George, Virginia, British Colonial America", "standard_place": "King George, Virginia, United States" }
      ]
    }
  ],
  "relationships": [
    { "type": "ParentChild", "parent": "KNDX-MFX", "child": "KNDX-MKG", "subtype": "Biological" },
    {
      "type": "Couple",
      "person1": "KNDX-MKG",
      "person2": "KNZC-6QV",
      "facts": [
        { "type": "Marriage", "date": "6 January 1759", "standard_date": "6 Jan 1759", "place": "New Kent, Virginia, British Colonial America", "standard_place": "New Kent, Virginia, United States" }
      ]
    }
  ],
  "sources": [
    {
      "id": "7X6N-4WR",
      "title": "George Washington, \"United States, Rosters of Revolutionary War Soldiers and Sailors, 1775-1966\"",
      "citation": "\"United States, Rosters of Revolutionary War Soldiers and Sailors, 1775-1966\", FamilySearch ...",
      "url": "https://familysearch.org/ark:/61903/1:1:QRHS-D1T2"
    },
    {
      "id": "Q1KF-5FS",
      "title": "George Washington's Presidential Library",
      "url": "https://www.mountvernon.org/library/",
      "notes": ["See also the Mount Vernon digital collections for primary source images."]
    }
  ]
}
```

---

## Tool Schema

```typescript
{
  name: "person_read",
  description: "Read person data from the FamilySearch Family Tree. " +
    "Returns simplified GEDCOMX (persons, relationships, sources): the person, " +
    "their parents, siblings, spouses and children, and the sources attached " +
    "to the subject (`persons[0]`) and to the relationships that name the " +
    "subject, each linked from those `sources` refs. Relatives carry only " +
    "names and birth, christening, baptism, death and burial facts, and no " +
    "sources; marriages are on the Couple relationships. A source with a " +
    "record link carries a title and link but no citation — `record_read` " +
    "returns the citation. For a non-living subject it also returns " +
    "source-style memories (scanned wills, certificates, obituaries) as a " +
    "title and links (`url`, `artifact_url`) with no text: `image_transcribe` " +
    "(memoryArtifactUrl) reads one. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      personId: {
        type: "string",
        description:
          'FamilySearch person ID (e.g., "KNDX-MKG"), or, with `projectPath`, a ' +
          "tree person id from the project's tree.gedcomx.json (e.g., \"I1\"): the " +
          "FamilySearch profile that person's `ark` links to is read. Required."
      },
      relatives: {
        type: "boolean",
        description: "Ignored: relatives are always returned."
      },
      sourceDescriptions: {
        type: "boolean",
        description: "Ignored: the subject's and the relationships' attached sources are always returned, on the relationships that name the subject; relatives' own are not."
      },
      projectPath: {
        type: "string",
        description:
          "Optional absolute path to the project folder. When set, the read is " +
          "staged there, returned as `staged`, and `personId` may be a tree person id."
      }
    },
    required: ["personId"]
  }
}
```

---

## Authentication

This tool requires a valid FamilySearch access token. It must call
`getValidToken(principal)` from `src/auth/refresh.ts` — the single entry point for
all authenticated tools. Do not re-implement token plumbing.

If the user is not authenticated, `getValidToken(principal)` throws an LLM-instruction
error directing the user to call the `login` tool. The tool function must not
swallow this error — it lets the error throw, and the MCP server in
`src/index.ts` catches it and returns the message as `isError: true`.

---

## FamilySearch API Reference

### Base URL and headers

```
Authorization: Bearer <access_token>
Accept: application/x-fs-v1+json
```

All tree endpoints use `api.familysearch.org`. No browser-like `User-Agent`
header is needed (no WAF issue on this domain).

**Note on Accept header:** Both `application/x-fs-v1+json` and
`application/x-gedcomx-v1+json` return identical responses. The FamilySearch
platform API always returns FS-extended GEDCOMX regardless of the Accept
header. Confirmed by the FamilySearch team (Todd Chapman, Erik Wilford).

### Endpoint: Relatives' attached sources

```
GET /platform/tree/persons/{pid}/sources
```

One call per relative that carries a source ref, concurrency-bounded, each bounded by
`min(per-read cap, budget left)` on the same deadline as the fan-out and memories. Returns
that person's `sourceDescriptions[]`. Chosen over fetching each ref's own URL because it
returns all of one person's descriptions in a single call — 63 calls against ~400 at 63
relatives (`dev/probe-relative-sources.json`).

### Endpoint: Source description by id

```
GET /platform/sources/descriptions/{id}
```

One call per distinct description id that a relationship's source ref names and `sources[]`
does not already hold, concurrency-bounded, each bounded by `min(per-read cap, budget left)`
on the same deadline as the fan-out, the memories and the relatives' sources. An `SD_*` id,
which `sources[]` filters out, is not read. Returns `sourceDescriptions[]` holding the one
description, whose `id` is the one requested, with title and citation (probe, 2026-10-09: 5
of 5 returned 200, in 233 to 485 ms across three runs). The ids come from refs the person
reads already carry, so this is a read of the description and never of a relationship
(`dev/probe-relationship-sources.ts`).

### Endpoint: Person details

```
GET https://api.familysearch.org/platform/tree/persons/{pid}?relatives=true&sourceDescriptions=true
```

The subject read always sends both parameters.

| Query Parameter | Effect |
|-----------------|--------|
| `relatives=true` | Includes family members in `persons[]`, plus `childAndParentsRelationships[]` and `relationships[]`. **Does not include siblings** — see the fan-out below. |
| `sourceDescriptions=true` | Includes source citations in `sourceDescriptions[]` |

**This is not a single call.** The endpoint returns a
person's parents but not their siblings, so the tool additionally issues one
`?relatives=true` read **per parent**, concurrently, bounded at 4 in flight:

```
GET .../persons/{parentPid}?relatives=true          (once per parent)
```

The subject's own read is always made first — the parent ids come out of its
`childAndParentsRelationships[]`. A subject with no parents issues no extra
request at all. Each parent read is independently fail-soft: a non-200 (403,
404, 410, 429, or a 204 living stub) or a transport error yields no siblings
from that parent and is not retried beyond `fetchWithRetry`'s normal budget.

Note that `relationships[]` and `childAndParentsRelationships[]` reach **one hop
further than `persons[]`** in any FamilySearch response — a parent's read names
the subject's great-grandparents and the siblings' spouses without returning
person records for them. Every such edge is dropped before the response is
returned, so the tool's output is endpoint-closed on all four endpoint spellings
(`parent`, `child`, `person1`, `person2`).

**The guard is no longer local to this tool.** `dropDanglingEdges` and the
count-and-type note sentence live in `utils/tree-graph.ts`, shared with
`person_ancestors`, which has the same class (measured at 11
dangling endpoints across 27 relationships on one live pedigree). This tool's
behaviour is unchanged by the move, and it keeps its own second note sentence —
the one naming a missing parent of the *requested* person, which only a tool
with a requested person can say.

Both can be combined in a single call.

### Response structure (FS-extended GEDCOMX)

The API returns FS-extended GEDCOMX with these top-level arrays:

```
response.persons[]                          — person objects
response.relationships[]                    — couple relationships
response.childAndParentsRelationships[]     — parent-child family groups
response.sourceDescriptions[]               — source citations
response.places[]                           — place details (not needed)
```

Each person object contains:

```
person.id                    — FamilySearch person ID
person.living                — boolean
person.gender.type           — URI (e.g., "http://gedcomx.org/Male")
person.names[].nameForms[].parts[]  — name components with type/value
person.facts[]               — life events with type/date/place/value
person.display               — pre-formatted summary (FS extension, not used)
```

Each fact contains:

```
fact.type           — URI (e.g., "http://gedcomx.org/Birth")
fact.date.original  — date as entered
fact.place.original — place as entered
fact.value          — value (present on Occupation, Religion, etc.)
```

Each `childAndParentsRelationship` contains:

```
rel.parent1.resourceId   — person ID of first parent
rel.parent2.resourceId   — person ID of second parent
rel.child.resourceId     — person ID of child
rel.parent1Facts[]       — relationship type facts (BiologicalParent, StepParent, etc.)
rel.parent2Facts[]       — relationship type facts
rel.sources[]            — source references: `descriptionId` and a URL to a description
                           the body does not hold. Present only on a relationship that
                           names the person this read is of
```

Each couple relationship contains:

```
rel.type                 — "http://gedcomx.org/Couple"
rel.person1.resourceId   — person ID
rel.person2.resourceId   — person ID
rel.facts[]              — marriage facts with date/place
rel.sources[]            — source references, as on a child-and-parents relationship
```

Each sourceDescription contains:

```
sd.id                    — source description ID
sd.about                 — URL (ark or external)
sd.titles[].value        — title strings
sd.citations[].value     — citation strings
sd.notes[].value         — user notes
sd.resourceType          — "FSREADONLY" or "DEFAULT"
sd.attribution.contributor.resourceId — who attached it
```

### Special HTTP status codes

| Status | Meaning | How to handle |
|--------|---------|---------------|
| 200 | Success | Parse and convert response |
| 204 | Living person (empty body) | Return `{ persons: [{ id, living: true, ... }], relationships: [], sources: [] }` |
| 301 | Person merged into another | Read new ID from `Location` header, re-fetch |
| 401 | Token expired/invalid | Throw `rejectedTokenMessage`: the login instruction on the desktop, the hosted reconnect instruction in hosted mode |
| 403 | Restricted person | Throw descriptive error |
| 404 | Person not found | Throw descriptive error |
| 410 | Person deleted | Throw descriptive error |
| 429 | Rate limited | Throw error with retry guidance |

---

## Conversion: FS-extended GEDCOMX → Simplified GEDCOMX

The tool converts the raw API response to simplified GEDCOMX before
returning it. **This conversion uses the shared `toSimplified`
function** from `src/utils/gedcomx-convert.ts`. Do not write a custom
converter — all tools use the shared function.

The simplified GEDCOMX schema includes `subtype` on ParentChild
relationships (Biological, Adoptive, Step, Foster, Guardian).

### Conversion rules

#### 1. Persons

For each person in `response.persons[]`:

| FS-extended field | Simplified field | Conversion |
|-------------------|-----------------|------------|
| `id` | `id` | Copy directly |
| `identifiers["http://gedcomx.org/Persistent"][0]` | `ark` | Lift the first Persistent identifier and normalize the resolver URL to the canonical `ark:/61903/4:1:<id>` form (`toArk`). Other identifier types are dropped |
| `living` | `living` | Copy directly |
| `gender.type` | `gender` | Last segment of URI (e.g., `"Male"`) |
| `names[]` | `names[]` | **All** names are kept, not only the primary one. Per name: `id` and `type` (URI-stripped) pass through, `preferred` is carried only when `true`, and `nameForms[0].parts[]` yields `given` / `surname` / `prefix` / `suffix`. Names marked `preferred: true` are stable-reordered to the front, so simplified `names[0]` is the preferred name even when FS lists an alternate first (`gedcomx-convert-spec.md` § "Rule 4") |
| `facts[]` | `facts[]` | See fact conversion below |
| `sources[]` | `sources[]` | Per ref: `description` with its leading `#` stripped becomes `ref`; the citation-detail qualifier becomes `page`, the quality qualifier `quality`. `tags`, `attribution`, `descriptionId`, `id` and `links` are dropped. After the whole response is built (memories merged), refs whose `ref` is not an id in `sources[]` are removed, and the key with them when none remain |

Strip: `display`, `links`, `sortKey`, `evidence`, `personInfo`,
`attribution`, and every `identifiers` entry except the Persistent one lifted
to `ark` above.

#### 2. Fact type mapping

**One rule:** take whatever follows the last `/` in the URI.

```
"http://gedcomx.org/Birth"           → "Birth"
"http://gedcomx.org/MilitaryService" → "MilitaryService"
"http://gedcomx.org/Couple"          → "Couple"
```

For `data:,` prefix types (custom facts): strip `data:,`, decode the
remainder, and tidy it into a type the tree accepts (gedcomx-convert-spec.md
§5.5): a `+` is a space, one pair of wrapping quotes goes, a lowercase first
letter is raised, and a label that still cannot start with an uppercase letter
is kept behind `Custom `.

```
"data:,Elected"                  → "Elected"
"data:,will"                     → "Will"
"data:,%22Presented+to+Society%22" → "Presented to Society"
"data:,100%25+english"           → "Custom 100% english"
```

#### 3. Facts

For each fact:

| FS-extended field | Simplified field | Conversion |
|-------------------|-----------------|------------|
| `type` | `type` | Last segment of URI (see above) |
| `date.original` | `date` | Copy string directly |
| `place.original` | `place` | Copy string directly |
| `value` | `value` | Copy when present |

Strip: `id`, `attribution`, `links`.

#### 4. Names

Extract from each name's `nameForms[0].parts[]`:

- Find part with `type` containing `"Given"` → `given` value
- Find part with `type` containing `"Surname"` → `surname` value
- Find part with `type` containing `"Prefix"` → `prefix` value (omit if absent)
- Find part with `type` containing `"Suffix"` → `suffix` value (omit if absent)
- Ignore other part types (e.g., `Title`)

If no Given found, use `""`. If no Surname found, use `""`.

**Every name is returned, not just the primary one.** The converter
stable-reorders `preferred: true` names to the front and preserves the relative
order within the preferred and non-preferred groups, so `names[0]` is the
preferred name regardless of the order FamilySearch returned — and `names[1..]`
are the alternates, each carrying its own `type` and `id`. This matters on live
data: FamilySearch routinely lists alternates ahead of the primary name, and an
alternate is frequently an initials-only or surname-less form of the same
person.

Consumers that want one display name should read `names[0]`. Consumers matching,
deduplicating or auditing identity must read the whole array — a surname that
disagrees with `names[0]` is normal (a married name, an `AlsoKnownAs`, a spelling
variant) and is not on its own evidence of a conflated record.

#### 5. Relationships

**ParentChild** — convert from `childAndParentsRelationships[]`:

For each entry, create one or two ParentChild relationships. If both
`parent1` and `parent2` exist, create **two** (one per parent).

```json
{ "type": "ParentChild", "parent": "<parent1.resourceId>", "child": "<child.resourceId>", "subtype": "Biological" }
```

Extract `subtype` from `parent1Facts[]` / `parent2Facts[]`:
the fact `type` URI's last segment, stripped of `"Parent"` suffix
(e.g., `"http://gedcomx.org/BiologicalParent"` → `"Biological"`,
`"http://gedcomx.org/StepParent"` → `"Step"`). Omit the field when
no parent facts are present for that parent.

**Keep all relationships.** Do not filter to the focal person —
include every relationship returned by the API. The response includes
extended-family relationships; return them all.

**Couple** — convert from `relationships[]` where `type` ends with `"Couple"`:

For each entry, create:
```json
{
  "type": "Couple",
  "person1": "<person1.resourceId>",
  "person2": "<person2.resourceId>",
  "facts": [{ "type": "Marriage", "date": "...", "place": "..." }]
}
```

**Keep all couple relationships whose partners are both returned persons.** Do
not filter to the focal person: that purpose is unchanged, and a `Couple`
between two people who are not the subject is kept. What is dropped is a
`Couple` naming a partner the response never returned, under the
endpoint-closure rule below, because that edge fails the `project_create` write.

**Sources on relationships.** FamilySearch holds sources for both kinds of
relationship, and a person read carries them as `sources` on the relationship object: refs
by `descriptionId` beside a URL to a description the body does not hold (refs in the body,
descriptions not). `dev/probe-relationship-sources.ts` measured it on KNDX-MKG and
LVJK-9TQ, starting from the 75 edges this tool returns (30 and 45):

- **8 of the 75 edges carry a FamilySearch source, and every one of those refs is in a read
  the tool already makes.** 7 are in the subject's own read: KNDX-MKG's Couple `MCDG-G9L`,
  and LVJK-9TQ's child-and-parents relationships `98BH-W7J`, `98BH-SQ9` and `98BH-3QT`,
  which name the subject and a co-parent and so give two edges each. The 8th is KNDX-MKG's
  parents' Couple `MSRV-F83`: the subject's read holds it WITHOUT refs, and each parent's
  read has them.
- **Nothing else has a source.** Every relationship behind the other 67 edges was read on
  its own, and none has one, so no edge needs a read of its own and none is made.
- **A person read carries a relationship's refs only when the relationship names that
  person.** A relationship that does not name the subject has none in the subject's read,
  even when FamilySearch holds one: of 66 read on their own, 3 do (all on KNDX-MKG). One is
  `MSRV-F83`, recovered from a parent's read; the other two are behind no edge this tool
  returns.
- **None of the 5 descriptions is in the body.** Each is read by id ("Endpoint: Source
  description by id").

What is carried, and from where:

- **Both parent edges.** One child-and-parents relationship is two ParentChild edges
  (`synthesizeParentChild`), and the sources belong to the relationship, so each edge
  carries the refs.
- **From the subject's read**, for a relationship that names the subject.
- **From a parent's read, by relationship id**, for one that names a parent and not the
  subject. After the parent reads, each Couple and each child-and-parents relationship in
  the subject's own read that has no refs takes the refs of the same relationship id from
  any parent's read. This is the only way they arrive: the fan-out merges no Couple, and
  the subject's read already holds every sibling's child-and-parents relationship by id,
  without refs (29 of 29 over the four parent reads), so the fan-out's prune drops the
  parent's copy as already emitted, refs and all. A relationship the subject's read does
  not hold still arrives whole through the fan-out, refs included. Matching is by id and
  nothing else: no relationship or person is added, so the rule that the fan-out keeps
  "children of that parent, and nothing else" stands.
- **Which edges can receive refs:** those whose relationship names the subject or one of its
  parents, the two places the reads above can see them. Not every edge qualifies; a
  relationship naming neither has none in either read.
- **Resolved, or pruned.** A ref whose description `sources[]` does not hold is read by id.
  The same pass that prunes a person's refs prunes an edge's: a ref whose description could
  not be read goes, the edge and its other refs stay, and the key is omitted when none
  survive. The shortfall is reported in `notes[]` (see Error Handling).
- **Not carried: the FamilySearch relationship `id`** (`project_create` mints local `R`
  ids, decided 2026-10-07), **and relationship notes.** Notes are never inline in a person
  read (0 of 322 relationship objects across every raw body the probe read). Every
  relationship read links them instead (`links.notes`, 87 of 87), and the probe does not
  follow that link, so whether any exist is unmeasured, not none. They are left out because
  this change is relationship sources and nothing else (lead decision, 2026-10-08), and
  reading them would cost one read per edge. It is not for want of a tree field: the tree
  already allows `notes` on both relationship types.
- **Bare `ParentChild` entries** in `relationships[]` carry no refs (0 measured) and are
  replaced by the edges built from `childAndParentsRelationships[]`, as before.

#### 5a. The sibling fan-out

FamilySearch returns a person's parents but **not their siblings**. Siblings sit
two hops out, so each parent is read to find them.

- **Parent ids** come from the subject's own `childAndParentsRelationships[]` —
  `parent1.resourceId` / `parent2.resourceId` on entries whose
  `child.resourceId` is the subject. `resourceId` is the production spelling on
  a CAPR ref, and the fan-out must agree with `synthesizeParentChild`, which
  reads only that spelling.
- **No parents ⇒ zero extra requests.** An isolated person costs exactly one
  request, as before.
- **Not capped at two.** A person can have three or four parents — biological
  plus adoptive, or an unmerged duplicate. Measured across the 95 committed e2e
  trees: 438 children have 2 parents, 4 have 3, and 3 have 4. Parents are read
  concurrently, bounded at 4 in flight.
- **Merged into the raw payload, before conversion.** The subtype on a
  parent-child link is derived from CAPRs, place standardization runs once
  inside the converter, and `living` is read back off the raw persons — merging
  after conversion would lose all three.

**What is kept: children of that parent, and nothing else.** A parent's read
also returns the subject's grandparents, that parent's other spouses, non-spouse
co-parents, the subject's own other parent, and the grandparents' `Couple`
relationship. Rather than enumerate those exclusions, the filter keeps exactly
one category — persons who are children of the parent being read — and
everything else drops out in one move.

**The parent reads also supply source refs, by relationship id.** A parent's read is the only
one that carries the refs of a relationship that names that parent and not the subject (the
parents' Couple, a sibling's child-and-parents relationship). After the parent reads, each
relationship in the subject's own read that has no refs takes those of the same relationship
id (see "5. Relationships"). That adds nothing the subject's read does not already hold, so
it leaves the rule above as it is.

**Every endpoint of every relationship in the response is a person in
`persons[]`.** The response is endpoint-closed: a caller can resolve any
`parent`, `child`, `person1` or `person2` against `persons[]` and will always
find it.

This is enforced on the whole output, not only on the edges the fan-out
contributes. FamilySearch's relationship arrays reach **one hop further than its
persons array** — a read names the subject's great-grandparents, a child's
spouse, or a non-spouse co-parent without returning a person record for them,
and its refs carry an absolute-URL form used precisely "when the person isn't in
this response". Any such edge is dropped.

The reason is that emitting one is not free. `validate_research_schema` treats an
unresolvable endpoint as a hard error on all four spellings — `parent` and
`child`, `person1` and `person2` — and `project_create`, alone among the tree
writers in never calling `sanitizeTree`, refuses the **entire write** on any
error. A single edge pointing one hop past the data therefore costs the user
their whole project, and the failure names a person they never asked about.

Dropping the edge loses nothing a caller could have used: the far endpoint is not
in `persons[]`, so there is no person to link to. What is lost is the hint that
some further relative exists.

**One case where that hint is the datum, and is worth stating plainly.** When
the omitted endpoint is a parent of the SUBJECT, the edge dropped is the
subject's own parentage — not a distant relative's. The caller asked about this
person, and "has a parent we cannot name" is information about them. It is still
dropped, because an unresolvable endpoint costs the whole `project_create`
write, but the loss is now SILENT where before it surfaced as a loud refusal.
This is what the conditional `notes[]` key above exists for: the drop is
reported, with a line naming the subject's own parentage specifically, so a
caller learns that a parent exists whose record was not returned. What `notes[]`
does not carry is WHICH person -- by definition they are not in `persons[]` --
so a caller needing the id must read the raw FamilySearch response.

A half-sibling consequently arrives linked to the shared parent only, and a CAPR
naming a child whose person record the response omitted is skipped entirely —
both for the reason stated above.

**A failing parent read degrades; it never throws.** 403, 404, 410, 429, a
timeout, a transport error, or a 204 living-person stub each mean "no siblings
from that parent" — the subject's own read still succeeds. Siblings are an
enrichment and must never cost the caller the person they asked for.

**The fan-out spends the same 40s budget the memories phase does, and is now
bounded by it.** The deadline is anchored at tool entry, so each parent read is
on the clock the OCR phase later draws from. Each read times out at the lesser
of 30s and what remains, and a parent whose turn arrives with nothing left
yields no siblings, the same outcome a 403 gives. Unbounded, a slow fan-out
could add a whole second fetch wave on a path where a 60s bridge abort discards
the entire call, subject included: losing the siblings is the better of those
two losses.

The interaction runs the other way too. A subject with several slow parents
transcribes fewer memories than the same subject with none. That half is
lossless, because a memory the budget does not reach comes back as a metadata
entry with a note saying so.

**301 is not in that list: a merged parent is followed.** A merged person answers
301 with the surviving id in `Location`, exactly as the subject's own read
handles it, and the fan-out follows it under the same redirect cap. Treating 301
as "no siblings from that parent" would silently lose every sibling behind a
merge, and merges are routine. The merged body names the SURVIVING id in its
CAPRs while the subject's read named the old one, so the parent endpoint is
rewritten back to the id the subject used — the id every other edge and every
`persons[]` entry is keyed on. Without that rewrite the siblings arrive with
their edges pruned, which is to say as orphans.

**A parent with no person record is not read at all.** The parent ids come from
the subject's CAPRs, and FamilySearch names a parent there without always
returning that parent's person record (see the endpoint-closure rule below).
Reading such a parent cannot produce a usable sibling: every edge from them is
dropped for want of the parent endpoint, while the children they contributed
would remain in `persons[]` — unconnected persons in the user's tree, which
`validate_research_schema` does not catch because it has no persons-to-edges
rule. They are skipped, which also saves a request whose result cannot be used.

#### 6. Sources

`readPerson`'s full read carries the subject's own descriptions, **the relatives' own, and the descriptions
behind the refs on relationships**, as ordinary entries with no discriminator; `person_read`'s answer is that read
through `trimPersonReadForModel` (see the Overview), which leaves the subject's, the relationships' and the memories'.
A consumer that means "what is attached to the subject" intersects against `persons[0].sources[].ref` — and adds entries
carrying `artifact_url`, since a memory is referenced by no person entry. A description only a relationship cites is
referenced by no person entry either, so that intersection leaves it out.

For each entry in `sourceDescriptions[]`:

| FS-extended field | Simplified field | Conversion |
|-------------------|-----------------|------------|
| `id` | `id` | Copy directly |
| `titles[0].value` | `title` | Flatten |
| `citations[0].value` | `citation` | Flatten (omit if absent) |
| `about` | `url` | Copy directly |
| `notes[].value` | `notes` | Collect all note values into a string array. Omit when empty. |

**Filter:** Skip entries whose `id` starts with `SD_` in any case (`SD_` or `sd_`) — these are
metadata, not real sources.

##### Memories (same array, subject only, non-living only)

A second call to `GET /platform/tree/persons/{pid}/memories` runs on every read
of a non-living subject. It **pages to completion** — the endpoint pages at 25 and the last page is
a **204 with an empty body**, so a pager that calls `.json()` unconditionally
throws on the final hop. Each kept memory converts to the same source shape:

| Memories field | Simplified field | Conversion |
|-------------------|-----------------|------------|
| `id` | `id` | Copy directly. Memory ids and `sourceDescription` ids are disjoint id spaces (`3475` vs `SD_PERSON_KWCJ-RN4`, measured 0 overlap), so no dedupe is possible or needed. |
| `titles[0].value` | `title` | Flatten; fall back to `artifactMetadata[0].filename`, then to `FamilySearch memory <id>`. Never empty — an empty title fails the downstream write. |
| `links.memory.href` | `url` | The user-visible memory URL, **not** `about` (which is the bytes URL). |
| story text / OCR | `text` | See the transcription paragraph above. Absent when not transcribed. |
| — | `image_ref` | Set only when `projectPath` was given and the scan was retained. Retention covers `image/*` ONLY, and the file is keyed by the **memory id** (`images/<memory id>.jpg`). A PDF is transcribed but not retained: `imageFilenameFor` writes `.jpg` and `gcUnreferencedImages` sweeps `images/*.jpg`, so a retained PDF would sit under a name the viewer cannot render and the GC mis-handles. Its `url` always leads back to the artifact. |
| — | `notes` | The tool's own note when a memory was not transcribed. |

**Kept:** `application/pdf`; anything of media kind `Document`; and anything
whose title or description preview matches record-document language. A `Story`
is kept only through that last arm, like a `Photo` (lead, 2026-09-27): most
stories are family recollection rather than sources (1 of 9 on the probe corpus
carried record language), and a kept story's full text, up to 12,239 characters
measured, lands in `sources[]` on every read.
**Dropped:** `audio/*` and `video/*` unconditionally, and the person's
designated portrait (`/tree/persons/{pid}/portrait`). The media kind comes from
`artifactMetadata[].qualifiers[].name`
(`http://familysearch.org/v1/{Photo,Document,Story}`) and **the uploader chose
it** — hence the proxy caveat above.

**Scope:** the subject only, never per relative. Skipped only when the subject
is living.

**Fail-soft:** any failure of the memories fetch returns the tree sources alone.
`person_read` never fails because of memories or transcription.

---

## Error Handling

| Condition | Behavior |
|-----------|----------|
| Not authenticated | Let `getValidToken(principal)` throw its LLM-instruction error |
| A relative's sources read fails or the shared budget expires | Skip that relative, keep the tree read, log one line to stderr, AND name the count in top-level `notes[]` — a silent skip is indistinguishable from a relative with nothing attached |
| A relationship ref's description read fails, or the shared budget expires | Skip that description: prune the ref, keep the edge and its other refs, log one line to stderr naming the ids, AND name the count in top-level `notes[]` — an edge missing a source it holds in FamilySearch is indistinguishable from an edge that has none. An id that answers with no description counts as a failed read |
| Person not found (404) | Throw: `"Person {pid} not found in the FamilySearch Family Tree."` (a `RoutineAnswer`: a connector caller gets it under the `answer` note) |
| Person deleted (410) | Throw: `"Person {pid} has been deleted from the FamilySearch Family Tree."` (a `RoutineAnswer`: a connector caller gets it under the `answer` note) |
| Person restricted (403) | Throw: `"Person {pid} is restricted and cannot be viewed."` |
| Person merged (301) | Follow the redirect to the new person ID automatically |
| Living person (204) | Return result with the person having `living: true`, no facts |
| Rate limited (429) | Throw: `"FamilySearch rate limit reached. Wait a moment and try again."` |
| Non-OK status (other) | Throw: `"FamilySearch tree API error: {status}"` |
| Memories fetch fails (any status, timeout, or throw) | **Never throws.** Return the tree sources alone and write one line to stderr. The person read is the contract; memories are an enrichment. |
| Portrait fetch fails | **Never throws.** Treated as "no portrait", so the merge still runs — at worst one profile photo is not suppressed. Losing it must not cost the whole merge. |
| Transcription fails for one memory (no `openRouterApiKey`, OpenRouter error, timeout, artifact 403) | **Never throws.** That memory degrades to a metadata-only entry carrying a `notes` line naming `image_transcribe` as the retry route. Other memories are unaffected. |
| Transcription budget expires | **Never throws.** Memories not reached come back as metadata-only entries with a `notes` line saying the budget ran out. Nothing is dropped, and the budget is not extended. |
| Story artifact unavailable | `text` is left **absent** rather than filled with the payload's 200-character preview, which is cut mid-word. A `notes` line records it. |
| Staging the read fails (the `projectPath` folder does not exist or is not a directory, or a store write error) | **Never throws.** The read returns as usual with `staged: null` and `stagingError` naming the cause. The folder is never created. |

---

## Files

### `packages/engine/mcp-server/src/types/person-read.ts`

FS API response types (for typing the raw response) and simplified output
types.

**FS API types:**

```typescript
interface FSFact {
  type: string;
  date?: { original?: string };
  place?: { original?: string };
  value?: string;
}

interface FSNamePart {
  type: string;
  value: string;
}

interface FSNameForm {
  fullText?: string;
  parts?: FSNamePart[];
}

interface FSPerson {
  id: string;
  living?: boolean;
  gender?: { type: string };
  names?: Array<{ nameForms?: FSNameForm[] }>;
  facts?: FSFact[];
  display?: Record<string, unknown>;
}

interface FSRelationshipRef {
  resource?: string;
  resourceId: string;
}

interface FSChildAndParentsRelationship {
  id?: string;
  parent1?: FSRelationshipRef;
  parent2?: FSRelationshipRef;
  child?: FSRelationshipRef;
  parent1Facts?: FSFact[];
  parent2Facts?: FSFact[];
  sources?: Array<{ description?: string; descriptionId?: string }>;
}

interface FSCoupleRelationship {
  id?: string;
  type: string;
  person1: FSRelationshipRef;
  person2: FSRelationshipRef;
  facts?: FSFact[];
  sources?: Array<{ description?: string; descriptionId?: string }>;
}

interface FSSourceDescription {
  id: string;
  about?: string;
  titles?: Array<{ value: string }>;
  citations?: Array<{ value: string }>;
  notes?: Array<{ value: string }>;
  resourceType?: string;
}

interface FSTreeResponse {
  persons?: FSPerson[];
  relationships?: FSCoupleRelationship[];
  childAndParentsRelationships?: FSChildAndParentsRelationship[];
  sourceDescriptions?: FSSourceDescription[];
}
```

**Simplified output types:**

```typescript
interface SimplifiedName {
  given: string;
  surname: string;
  prefix?: string;
  suffix?: string;
}

interface SimplifiedFact {
  type: string;
  date?: string;
  place?: string;
  value?: string;
}

interface SimplifiedPerson {
  id: string;
  gender: string;
  living: boolean;
  names: SimplifiedName[];
  facts?: SimplifiedFact[];
  sources?: { ref: string; page?: string; quality?: number }[]; // resolvable refs only
}

interface SimplifiedRelationship {
  type: "ParentChild" | "Couple";
  parent?: string;           // ParentChild only
  child?: string;            // ParentChild only
  subtype?: string; // ParentChild only: "Biological", "Adoptive", "Step", "Foster", "Guardian"
  person1?: string;          // Couple only
  person2?: string;          // Couple only
  facts?: SimplifiedFact[];  // Couple only
  sources?: { ref: string; page?: string; quality?: number }[]; // resolvable refs only
}

interface SimplifiedSource {
  id: string;
  title: string;
  citation?: string;
  url?: string;
  notes?: string[];
}

interface PersonReadResult {
  persons: SimplifiedPerson[];
  relationships: SimplifiedRelationship[];
  sources: SimplifiedSource[];
  notes?: string[];
  staged?: { resultsRef: string; returnedCount: number } | null; // projectPath only
  stagingError?: string;                                          // beside staged: null
}
```

### Conversion function (shared)

The person_read tool does **not** ship its own conversion logic. It imports
the shared `toSimplified` function from `src/utils/gedcomx-convert.ts`
to convert the FS-extended GEDCOMX response to simplified GEDCOMX.

The conversion rules documented above describe the behavior of
`toSimplified` as it applies to person_read tool data. Fields `toSimplified`
does not surface (e.g., `living`, `notes`, couple `fact.value`) are
filled by post-processing the converter output against the raw
response. FS couple refs arrive as `resourceId`-only; the tool
normalizes them to `resource` refs before conversion so participants
are not dropped.

### `packages/engine/mcp-server/src/utils/relative-sources.ts`

- `fetchRelativeSources(personIds, principal, deadline)` — one `/persons/{pid}/sources`
  read per relative, concurrency-bounded, each bounded by `min(cap, budget left)`.
  Returns RAW descriptions plus `skipped[]` and `idsBy` (each person read → the ids of
  its descriptions, for `project_create`'s `fillRelativeSources`); the caller shapes them
  through `shapeDescriptions` (`shapeSources`), because the simplified form carries fields
  the tree schema forbids. Under `readPerson`'s `relativeSourcesFirst` (set only by
  `project_create`) memory transcription waits for this read and the edges' to settle;
  `readPerson` returns the skipped PIDs as `relativeSourcesSkipped`.
- `fetchSourceDescriptions(descriptionIds, principal, deadline)` — one
  `/platform/sources/descriptions/{id}` read per distinct id, for the refs on relationships.
  The same concurrency, per-read cap and shared deadline, and the same return shape, with
  `skipped[]` holding description ids. An id that answers with no description is skipped,
  not read as "none attached". Both fetchers share one private read (`fetchOne`) and one
  merge into `sources[]` (`mergeDescriptions` in the tool), so a description is shaped one way
  whoever asked for it.

### `packages/engine/mcp-server/src/tools/person-read.ts`

- `personReadToolSchema` — MCP tool schema
- `personReadTool(input: PersonReadToolInput): Promise<PersonReadResult>` — main function
- `fetchPerson(token, pid, options)` — GET with query params, handles status codes
- `buildHeaders(token)` — returns auth + accept headers

### `packages/engine/mcp-server/src/index.ts`

Registered following the existing tool pattern (import, ListTools, CallTool).

---

## Testing

### `tests/tools/person-read.test.ts`

| # | Test case | What it verifies |
|---|-----------|------------------|
| 1 | Returns simplified person for valid ID | Person happy path |
| 2 | Includes relatives in persons[] and relationships[] | Relatives |
| 3 | Includes sources[] | Sources |
| 4 | Returns both | Combined |
| 5 | A caller cannot suppress relatives or sources: flags absent or `false` still send both parameters and return both | Flags ignored |
| 6 | Strips URI prefixes from fact types (Birth, Death, etc.) | Fact type extraction |
| 7 | Handles data: prefix custom fact types | Custom fact types |
| 8 | Extracts given/surname from name parts | Name extraction |
| 9 | Handles missing given or surname gracefully | Name edge case |
| 10 | Filters SD_* metadata from sources | Source filtering |
| 11 | Flattens source title/citation/url correctly | Source mapping |
| 12 | Converts childAndParentsRelationships to ParentChild | Relationship conversion |
| 13 | Converts couple relationships with marriage facts | Couple conversion |
| 14 | Keeps all relationships (no focal-person filtering) | Relationship scope |
| 15 | Extracts subtype from parent facts (Biological, Step, etc.) | Relationship type |
| 16 | Omits subtype when parent facts are absent | Relationship type edge case |
| 17 | Extracts prefix and suffix from name parts | Name prefix/suffix |
| 18 | Includes notes on sources when present | Source notes |
| 19 | Throws auth error when not authenticated | Auth propagation |
| 20 | Throws on 404 (person not found) | Error handling |
| 21 | Throws on 410 (person deleted) | Error handling |
| 22 | Throws on 403 (restricted person) | Error handling |
| 23 | Follows 301 redirect (person merged) | Merge handling |
| 24 | Returns living=true on 204 response | Living person |
| 25 | Stages the read with `projectPath`; the staged document equals the returned one | Staging |
| 26 | No `staged` key without `projectPath`, or with a blank one | Staging gate |
| 27 | A staging failure returns the read with `staged: null` + `stagingError`; a missing folder is not created | Staging fail-soft |
| 28 | A merged subject's staged element carries the post-redirect id | Staging + redirect |
| 28a | The serialized response starts with `staged` (or `staged: null` then `stagingError`) | Staging order |
| 29 | Carries the subject's person-level sources, dropping refs to descriptions not returned (an `SD_*` target; a relative's ref when the second read fails) | Person-level refs |
| 30 | Never carries FamilySearch's tags or attribution onto a ref | Person-level refs |
| 31 | The living 204 stub carries no `sources` key | Living person |
| 32 | `readPerson`'s default read fetches a relative's attached descriptions and KEEPS the ref that would otherwise dangle (`project_create`'s read) | Relatives' sources |
| 33 | Top level stays exactly `{persons, relationships, sources}` with relatives' sources merged | No discriminator |
| 33a | `relativeSources: false` makes no relative fetch and adds no skipped-relatives note; `person_read`'s answer has no relative `sources`, no `citation` on a `1:1:` source (one with no such ARK keeps it), no fact or name `id`, no `place` equal to `standard_place`; a lowercase `sd_` entry is dropped like `SD_` | Answer trim |
| 33b | The captured Tallman read trims from ~163k to under 40,000 characters | Answer size pin |
| 34 | A failed relative read returns the tree read with the subject's own sources intact, and does not throw | Fail-soft |
| 35 | A relative with no attached refs costs no call | No speculative reads |
| 36 | A source shared by two relatives appears once | Dedupe |
| 37 | The subject's own sources are not re-fetched | Already in the body |
| 38 | A relative's entry carries no field the tree schema forbids (no `resource_type`, no `coverage`) | Tree write |
| 39 | A title-less relative description gets the empty-string title the write requires | Tree write |
| 40 | An `SD_*` metadata entry from a relative's read is dropped | FS metadata |
| 41 | A source already carried by the subject is not added twice | Dedupe |
| 42 | Relatives' sources still arrive on a NON-living subject, where the memories phase also runs | Shared budget |
| 43 | A skipped relative is named in top-level `notes[]`, not only on stderr | Budget visible |
| 44 | No note when every relative was read | `notes[]` means something |
| 45 | A rejecting relative fetch does not take the process down | Unhandled rejection |
| 46 | The subject is moved to `persons[0]` when upstream lists it second | Subject first |
| 47 | …and for a MERGED subject, where the requested id names no entry | Subject first |
| 48 | A Couple naming the subject keeps its ref, and its description is read by id from `/platform/sources/descriptions/{id}` into `sources[]` | Relationship refs |
| 49 | A child-and-parents relationship's ref is on BOTH parent edges, and its description is read once | Both edges |
| 50 | The parents' Couple, held WITHOUT refs by the subject's read, gets its ref from a parent's read, and no `couple-relationships` or `child-and-parents-relationships` URL is requested | Fill, Couple arm |
| 51 | A sibling's child-and-parents relationship, held without refs by the subject's read and with refs by a parent's, carries them on both parent-to-sibling edges | Fill, child-and-parents arm |
| 52 | A sibling relationship only a parent's read holds arrives with its refs | Fan-out carries refs |
| 53 | Refs the subject's read already holds are not doubled by a parent's copy | Fill, not merge |
| 54 | A ref whose description cannot be read (404, or a rejected fetch) is pruned, the edge and its other refs stay, `notes[]` counts the shortfall, and an edge left with none has no `sources` key | Fail-soft, visible |
| 55 | A description the body already holds is not read, and one cited by two edges is read once | No wasted reads |
| 56 | A ref to `SD_*` metadata, or with no id, is not read and not reported | No speculative reads |

`tests/utils/relative-sources.test.ts` covers the fetch module directly — the per-read
bound, the raw-description passthrough, dedupe, partial failure and 204, for both
`fetchRelativeSources` and `fetchSourceDescriptions` (one read per distinct id at the
descriptions URL; an id that answers with no description is skipped). Those are not
rows here: this table enumerates the TOOL's behaviours, and the bound is an argument to
`fsFetch` that a global-`fetch` stub cannot observe. For the same reason
`tests/tools/person-read-deadline.test.ts` holds that the tool hands both fetches the
shared deadline, anchored at entry. `tests/utils/person-read-tree.test.ts` pins that an
edge's ref survives the host-side tree build as its `S` id beside the `S1` ref, since
that step drops an unresolved ref without an error.

### Smoke-test script

`packages/engine/mcp-server/dev/try-person-read.ts`:

```bash
cd packages/engine/mcp-server
npx tsx dev/try-person-read.ts KNDX-MKG                    # Person, family, sources
npx tsx dev/try-person-read.ts KNDX-MKG --project /tmp/p   # + stage it, and check the staged copy
npx tsx dev/try-person-read.ts KNDX-MKG --project /tmp/p --build
# + build the starting tree from the staged read (`project_create`, fixed objective) and
#   print the edges carrying refs in the response, how many do not resolve, and the built
#   tree's edges carrying a source other than S1. /tmp/p must hold no project yet.
# --relatives and --sources are accepted and do nothing (author.py passes them)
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

- Call `person_read({ personId: "KNDX-MKG" })` — returns person, family and sources, each person carrying its resolvable person-level `sources` refs
- Call `person_read({ personId: "KNDX-MKG", relatives: false, sourceDescriptions: false })` — returns the same: both flags are ignored
- Call `person_read` without logging in — returns auth error

### Manual Layer 2 (Claude Code)

**Note:** Claude does not know FamilySearch person IDs. The user must
provide a person ID or a FamilySearch URL (from which Claude extracts
the ID).

- "Look up KNDX-MKG in the Family Tree" — Claude calls `person_read` with the ID
- "Here is my ancestor: https://www.familysearch.org/tree/person/details/KNDX-MKG" —
  Claude extracts the ID from the URL
- "Who are his family members?" / "What sources are attached?" — both are answered by one `person_read` call
