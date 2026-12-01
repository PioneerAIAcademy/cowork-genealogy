# `project_context` — compact project-state projection — Spec

> **Status:** New (2026-07-12, extractor state diet). The read-side companion
> of the structured writer tools (`research_append`, `tree_edit`): where those
> removed "re-serialize large JSON to write," this removes "re-read large JSON
> to think." One call returns the judgment-relevant projection of
> `research.json` + `tree.gedcomx.json`; the caller never opens either file.

```
project_context({ projectPath, include? }) -> compact projection (read-only)
```

---

## 1. Why this exists

The record-extractor agent (since retired) ran in a fresh context per delegation and used to
open with a full read of `research.json` and `tree.gedcomx.json` — both of
which grow monotonically over a session. On capped e2e runs (~10 extractor
delegations per run) those fresh-context re-reads dominated cost: the
cruz-corona run made **143 `Read` calls** and hit **$19.12** against a $15
cap; 3 of 5 e2e runs hit the cap. Every mechanical lookup the reads served
has moved into the writer tools (source-reuse detection into
`research_append` §3.4.1; the §5d household sequence into `tree_edit`
`add_household_children`); what remains is a small set of **judgment
context** facts:

- which questions are open (to fill `extracted_for_question_ids`);
- which tree persons exist, with their preferred names, genders and one-hop
  family (the `S` entries each one cites come from `tree_query`);
- which sources exist, per repository, covering which `record_id`s (to
  narrate reuse and route refinement requests);
- the project status.

That projection is small where the raw files are tens of thousands of
characters: over the 245 committed e2e final projects its serialized answer has
a median of 4,864 characters and a maximum of 15,586 (measured on the Stage 1b
part 2a branch, `owedFindings` included). This tool computes it host-side.

## 2. The tool

```typescript
project_context({ projectPath: string, include?: ("persons" | "sources" | "status" | "historicalContext" | "view")[], personIds?: string[] })
```

`include` is an optional closed list naming the larger lists to return; an
unknown value is refused with `{ ok: false, errors, buildId }`, the errors
reading `include must be an array of: persons, sources, status, historicalContext, view.`
`"persons"` and `"sources"` are returned whether or not they are passed (§3, "A
projection, not a query language"); `"status"` (§2.9), `"historicalContext"`
(§2.2.3) and `"view"` (§2.10) are returned only when named. `personIds` narrows
the view to those tree persons; it is refused when it is not an array of strings,
or when `include` does not name `"view"`.

Read-only: opens `research.json` and `tree.gedcomx.json`, writes nothing,
never creates a `.bak`. Not a validator — malformed *entries* are skipped
defensively rather than reported (only an unreadable/unparseable file is an
error); `validate_research_schema` remains the diagnosis tool.

### 2.1 Return value

Wire-side **camelCase** (a tool output, not a persisted document — the
repo's identifier-casing rule).

**Absent means null or empty.** A key whose value would be `null`, `""` or `[]`
is left out, at every level of the answer. Two nulls are answers and stay:
`questionStatuses[].nextStep` (nothing outstanding) and a `sectionCounts` value
(`research_query` would refuse the section). One exception in meaning: a
person's `spouseIds`, `parentIds` and `childIds` (see `persons`). Every `?` below
is a key this rule can drop:

```typescript
{
  ok: true,
  buildId: string,                       // engine build stamp, e.g. "0.1.0+2026-09-17.abc12345"
  projectStatus?: string,                // research.project.status
  objective?: string,                    // research.project.objective, verbatim
  boundedRequest: string,                // BOUNDED_REQUEST_RULE, the same sentence on every answer (below)
  subjectPersonIds?: string[],           // research.project.subject_person_ids
  familyReadPersonIds?: string[],        // persons whose own family was read from Family Tree
  narrationGuidance?: string,            // researcher_profile.narration_guidance, verbatim
  subscriptions?: string[],              // researcher_profile.subscriptions
  openQuestions?: [{
    id: string,                          // q_*
    question?: string,                   // truncated to ≤140 chars (139 + "…")
  }],
  questionStatuses?: [{                  // ADVISORY — see below. One per question,
    id: string,                          //   including resolved ones.
    question?: string,                   // truncated as in openQuestions.
                                         //   The one place a resolved question's
                                         //   text appears, so the objective can be
                                         //   read against every question.
    state: "framed" | "planned" | "searching"
         | "evidence-gathered" | "concluded" | "critiqued",
    nextStep: string | null,             // null = nothing outstanding; always present
    openConflictIds?: string[],          // unresolved conflicts bearing on it
    storedStatus?: string,               // questions[].status verbatim when a string.
                                         //   DERIVED vs REPORTED — see §2.2.
    unregisteredDisagreements?: [{       // linked vital-fact assertions that
      personId: string,                  //   disagree with no conflict naming
      fact: string,                      //   the pair — see §2.2.
      assertionIds: string[],
    }],
    competingParentSets?: [{             // in-scope tree persons with >2 birth parents
      personId: string,                  //   and <2 hypotheses on the question
      parentIds: string[],
    }],
    searches?: [{                        // only when nextStep is a search — §2.2.1
      planItemId: string,
      agent: "search-records" | "search-images" | "search-full-text"
           | "search-hints" | "search-external-sites",
      prompt: string,                    //   the whole delegation, sent as it is
    }],
    spawn?: {                            // only when nextStep names one of these — §2.2.2
      agent: "conflict-resolution" | "person-evidence" | "hypothesis-tracking"
           | "research-exhaustiveness" | "proof-conclusion",
      prompt: string,
    },
  }],
  persons?: [{
    id: string,                          // I id (or FS id)
    name?: string,                       // preferred names entry, "Given Surname";
                                         //   the surname alone when
                                         //   unsupportedGivenName flags the given name
    pid?: string,                        // FamilySearch ID, from a tree-person ark or URL only
    gender?: string,
    spouseIds?: string[],                // I ids joined by a Couple edge
    parentIds?: string[],                // I ids that are this person's ParentChild parent
    childIds?: string[],                 // I ids that are this person's ParentChild child
    diedByYear?: number,                 // year certainly dead by, from dated Death/Burial facts
    unsupportedGivenName?: { given: string, searchAs: string }, // a given name no linked record gives
  }],
  sources?: [{
    id: string,                          // src_*
    repository?: string,
    gedcomxSourceDescriptionId?: string,
    recordIds?: string[],                // distinct record_id values across its assertions
    assertionCount: number,              // assertions with source_id = this id
  }],
  localities?: [{                        // place/locale projection for research-plan
    id: string,                          // loc_*
    place?: string,
    forPlace?: string,
    timePeriod?: string,
    jurisdictions?: [{ name: string, dateRange?: string }],
    collections?: [{                     // research-plan plans from the counts without
      id: string,                        //   re-running collections_search
      title?: string,
      dateRange?: string,
      personCount?: number,
      recordCount?: number,
      availability?: "browse-only",      // only on a browse-only row: the stored label, else from personCount
    }],
    quirks?: string[],
    recordTypes?: [{                     // the entry's record_types rows, without
      type: string,                      //   source_url (research_query has it), so a
      years?: string,                    //   planner reading only this answer still sees
      level?: string,                    //   each record type's years, holder and reach
      heldAt?: string,
      access?: string,
      collectionIds?: string[],
      summary?: string,
    }],
    repositories?: [{ name: string, holds?: string, access?: string, url?: string }],
    losses?: [{ recordSet: string, years?: string }],
  }],
  nationalCollections?: {                // country-wide rows, once per country (US, Canada, Mexico)
    [country: string]: [{ id, title?, dateRange?, personCount?, recordCount? }],
  },
  awaitingUser?: [{                      // open external-site hand-offs — §2.3
    logId: string,                       // log_* of the in-flight entry
    site: string,                        // external_site.site
    urlGenerated: string,                // the URL the user was sent
    planItemId?: string,
    performed?: string,
  }],
  exhaustedImageGroups?: [{              // films whose browse cap is spent — §2.5
    imageGroup: string,                  // film number, e.g. "008230326"
    imagesRead: number,                  // distinct images counted, >= 20
    planItemIds?: string[],              // open plan items with an image_search log entry on it
  }],
  waitingPages?: [{                      // read pages of held records — §2.8; absent when none
    sourceId: string,
    title?: string,                      // the record's name: citation_detail.what, else citation; absent when neither has text
    ref: string,                         // the staged or logged page
    index: [{                            // the record's index: the source's live assertions
      assertionId: string, role: string, factType: string, value: string,
      date?: string, place?: string,     // present when the assertion has one (a date equal to value is not repeated): a page that agrees on them sends nothing
    }],
  }],
  claimKinds: string[],                  // proof_summaries claim kinds this engine accepts: relationship, fact, identity, name, finding
  externalCollections?: {                // stored curated collections, counts only — §2.4
    [place: string]: { total: number, byRecordType: { [recordType: string]: number } } | { tooLarge: true },
  },
  sectionCounts: { [section: string]: number | null },  // entries per research_query section — §2.6
  unregisteredDisagreementCount: number,         // what research_query's conflicts adds — §2.6
  uploads?: [{                           // the user's uploads, newest first; absent when none — §2.7
    name: string,
    uploaded: string,                    // ISO, from the store's mtime
    hasText: boolean,                    // uploads/<name>.txt exists
    readWith?: "sidecar_read" | "image_transcribe",  // stored projects only — §2.7
    ref?: string,                        // with readWith "sidecar_read": the ref to pass
  }],
  uploadsAre?: "files" | "stored",       // how the uploads are read; absent when none — §2.7
  uploadUrl?: string,                    // upload page; only with webPublicUrl, uploadsEnabled and a store id — §2.7
  signInUrl?: string,                    // FamilySearch sign-in page; only for a connector caller whose session has ended — §2.8
}
// on failure: { ok: false, errors: string[], buildId }   — buildId on EVERY branch
```

Projection rules:

- **`buildId`** — the engine's build stamp (`<base>+<date>.<sha>[.dirty]`, or `<base>+dev`
  for a build outside a git checkout), identical to the wire `serverInfo.version`. Present on
  the `ok: true` result, the broken-project failure, the `include` refusal **and** the
  `no_project` answer, because
  this tool is the primary "which build is this?" surface (8 skills call it; 0 call
  `auth_status`) and the question is most urgent when nothing else works. Read from
  `build/build-info.json`; format and rationale in `mcpb-package-spec.md` § Versioning.

- **`openQuestions`** — every `research.questions[]` entry whose `status` is
  not `resolved` (i.e. `open`, `in_progress`, `exhaustive_declared`), in
  array order. `question` text over 140 characters is truncated to 139 + a
  `…` (the id is the handle; the text is a reminder, not the record).
- **`persons`** — every `tree.persons[]` entry, in array order. `name` is
  the `preferred: true` names entry (first names entry when none is
  flagged), rendered `given surname` (whichever parts exist; absent when the
  person has no names). `pid` is `treePidOfArk(ark)` (`src/utils/ark.ts`),
  uppercased: the FamilySearch ID of a tree-person (`4:1:`) ark or a tree person
  URL. A record or image ark, or no ark, leaves it out, so a record persona id is
  never shown as a PID. The `S` ids a person cites are not here: `tree_query`
  returns them per person, fact and name.
  `spouseIds`, `parentIds` and `childIds` are the person's one-hop family
  from `tree.relationships`: a `Couple` edge lists each side as the other's
  spouse, a `ParentChild` edge lists the parent and child on each other. The
  type matches on its last segment, so the bare name and the
  `http://gedcomx.org/` URI both count; an edge missing either end is
  skipped; ids are distinct, in edge order. For a person not in
  `familyReadPersonIds`, an absent or short one of these three keys means
  **not copied** from Family Tree, never none: their parents, other spouses (a
  stepparent) and children may be there. The description tells the model to say
  "not in the project tree", to say what Family Tree records only after
  `person_read` of the person's `pid` and only when the answer depends on it,
  and that a person with no `pid` cannot be checked. `diedByYear` is the earliest of
  the latest possible years of the person's dated `Death` and `Burial` facts
  (`Abt 1890` gives 1891, `Bef 1870` gives 1870), absent when none is dated;
  a date with no upper bound (`Aft 1850`) gives no year.
  The latest year, so a person is read as dead before a record only when they
  certainly were: a wife who died after an 1860 census is still expected in
  it. They exist so person-evidence can name
  a known spouse or child missing from a household record: no other tool
  it holds reads the tree's edges.
  `unsupportedGivenName` is the preferred name's `given` when the person has at
  least one linked live `name` assertion (through `person_evidence`) and no word of
  them carries any word of the given name, compared case-blind with accents folded.
  A word carries another when either is a prefix of the other (an initial, "Herm"
  for Hermann, "Georg" for George) or a contraction of it with the same first and
  last letters and the rest in order ("Saml", "Wm"); when they differ by one letter
  from four letters up, or two from seven ("Christian" for Kristian); or when the
  bundled given-name table puts them in one family ("Jno", "Polly", "Bill"). The
  nickname table is not used, since it relates Anthony and Anton: "Ann", "Anton",
  "Antone" and "Antoine" do not carry "Anthony". A machine reading of a page (an
  assertion with `disputes_assertion_id` not logged as `user_provided`) counts as
  linked evidence but never carries the name; a researcher's own reading does.
  Measured 2026-11-20 over the 252 committed e2e end states: 18 people flagged in
  15 runs, against 80 in 64 under a first-word exact match.
  A person with no linked name assertion is not judged, so a tree read from
  FamilySearch before any evidence is linked carries none. `searchAs` is the
  given name's first letter and `*`: one handwritten name read several ways agrees
  on little more (Anthony, Armtogne, Ann Tone and Atonne for one woman), and
  FamilySearch's search accepts a one-letter wildcard (measured live 2026-11-18:
  Tyler, born 1853 in Virginia, gives 7,326 matches under `A*` and 63,855 with no
  given name). It exists so the router keeps a reading in doubt out of a search
  brief's `names` and searches the given name as that wildcard.
- **`sources`** — every `research.sources[]` entry, in array order.
  `recordIds` are the distinct `record_id` values (verbatim, first-seen
  order) across `research.assertions[]` entries whose `source_id` is this
  source's id; `assertionCount` counts those assertions.
- **`localities`** — every `research.localities[]` entry, renamed to camelCase. `guide_markdown`
  and `pages_read` are left out; `research_query` serves the whole entry. A collection count
  that is not an integer is left out. A collection carries `availability: "browse-only"` when
  its stored label (research-append spec §5.12) is browse-only, or, on a row saved before the
  label existed, when `collectionAvailability(person_count)` is (a count of 0). Any other row
  carries none and is name-searchable, as on a `collections_search` row. **Why:** a label on
  every row was 11-13% of the answer on the four planning fixtures.
- **`nationalCollections`** — the country-wide collections the localities hold, for a
  locality whose country (its `place`, else its first `jurisdictions[].name` with one) is the
  United States, Canada or Mexico. Their collections are scoped to the state or province, so
  `research_append` stores the national rows beside the place's own (research-append spec
  §5.12, "National collections"). A row is national when `isNationalCollectionTitle` holds
  for its title. It moves out of its locality's `collections` into the country's list, which
  holds each id once, sorted by title, in the `collections` row shape. Absent when no locality
  holds one. It says nothing about the years no row covers: a locality cut to its own period,
  a capped fill or a fill made while the catalog was unreadable stores a partial list, so
  research-plan reads coverage from the rows and runs `collections_search` for the country
  for any year it needs and no row covers. The rows are the core national list only (the
  censuses and broad indexes); research-plan finds the rest with its own search. **Why:**
  every US locality holds the same national rows, so one list per country keeps an answer
  with several localities from repeating them.
- **`projectStatus`** — `research.project.status`.
- **`objective`** — `research.project.objective`, verbatim and untruncated. It is the
  only surface that returns the objective: `research_query` serves array sections only, so without it a
  cold-started agent sees the objective — and any doubt it states about its own premise — only by reading
  `research.json` whole.
- **`narrationGuidance`** / **`subscriptions`** — `researcher_profile.narration_guidance`
  (verbatim, when a string) and `researcher_profile.subscriptions` (strings
  only). Every skill's Narration line and `search-external-sites` read these;
  no other tool returns them, and Cowork's VM cannot `Read` `research.json`. Tree
  facts are not here: `tree_query` serves them, so this projection does not grow for callers
  that never need them. Lead ruling 2026-11-23: the PID exception to
  "No identifiers" belongs in the main thread's house text (`HOUSE_RESEARCHER_PROFILE`)
  only; the plugin agents' "No identifiers" return-contract lines stay unchanged.
- **`subjectPersonIds`** — `research.project.subject_person_ids`, strings only. The
  router has no other way to see who the research is about, which the baseline step (extract and link
  each subject's attached records before the first question) needs.
- **`familyReadPersonIds`** — the tree persons whose own spouses, parents and
  children were read from Family Tree, in tree order; absent when none were
  (`familyReadPersonIds` in `src/utils/import-baseline.ts`, shared with
  `tree_query`). The project tree is a copy of part of Family Tree: the person
  `project_create` read and that person's own family. A relative in the copy
  (a spouse, a parent) had their own family left out, so a missing relative of
  theirs is not copied, not none. The person read is the one whose `ark` carries
  the PID in the first Family Tree source titled `FamilySearch Family Tree (read
  from <Name>, <PID>)`, which `buildFromStagedRead` writes as `S1`. Only the
  first counts, so a later source given the same title (any writer can set a
  title) cannot add a person whose family was never read. It is anchored on that
  read and never on `subjectPersonIds`: `project_create` takes the subjects
  separately, so a caller can make the wife the subject while her family was
  never read, and a two-subject project has two subjects but one read. A tree
  with no such source (a project made before the title named the read, or most
  eval fixtures) gives no key: no person's family is known to have been read in
  full. A person added later by `tree_edit` or a merge is never in it unless
  its `ark` carries that PID. One top-level key, rather than a flag on every
  `persons` row, because `persons` is the largest part of the answer.

The tree is read as-is (no `sanitizeTree` healing pass — a read-only
projection must not imply a migration); traversal is defensive, skipping
non-object entries.

### 2.2 `questionStatuses` — advisory, and deliberately not a gate

Per **question**, never per project: a project holds several questions at
several states at once, so any single project-wide phase is wrong on arrival.

The ladder is monotonic on what was **produced**, not on tidiness — a question
with a proof summary is `concluded` even if its plan is thin, because the
artifact is what every downstream check joins on.

| state | reached when |
|---|---|
| `framed` | the question exists, no plan references it |
| `planned` | a plan carries `question_id` = this question |
| `searching` | a log entry names one of that plan's items |
| `evidence-gathered` | an assertion lists it in `extracted_for_question_ids` |
| `concluded` | a proof summary carries `question_id` = this question |
| `critiqued` | every such summary has a live `proof-critique` evaluation |

A `framed` question's `nextStep` is `research-plan`, or `locality-guide, then
research-plan` while the project has no `localities` entry at all: the plan
step opens with the locality survey.

`critiqued` is reached only when the user asked for a gps-mentor review — the
mentor is not on the default `/research` path — so it records that a critique
exists and gates nothing. A superseded verdict does not count — a
replacement is itself present and satisfies the join; if nothing replaced it, the
critique no longer stands.

`nextStep` orders by what blocks what: **an unweighed attached-births identity
question** outranks **an unsettled conflict that has weighed everything**, which
outranks **a conflict that wants evidence already planned**, which
outranks an unresolved conflict, which outranks a question
with no linked assertion, which outranks an unregistered disagreement, which
outranks competing parent sets, which outrank unlinked kin, which outranks
a partly-linked question that never reaches the subject, which outranks
**the researcher's choice**, which
outranks a missing resolve, which outranks a missing summary. A missing critique
is never a next step.

**An unweighed attached-births identity question comes first.** When a
person in the question's family (the project's subjects and everyone live-linked
to an assertion extracted for the question, each with one tree hop) carries two
FamilySearch-attached births too far apart to be one birth, and no conflict has
weighed them (an analysed identity conflict naming either record through any
assertion of the same record party, or an analysed
fact conflict naming both), `nextStep` is `conflict-resolution — identity: <p>'s
attached births <a> ('<place>') and <b> ('<place>') cannot both be theirs; <action>,
blocking <q>`, whether or not the question is resolved. `<p>` is the name the
person's `persons` row gives, never their id; the spawn carries the ids on a `personIds:` line
(§2.2.2). `<action>` names the
conflict already registered for a pair (an identity conflict naming either record,
or a fact conflict naming both, not yet analysed) as `weigh <c> (registered, not yet
analysed)`, and asks for `open a conflict_type 'identity' conflict naming the two
records for <p>` only where none is: told to open one beside an unweighed `c_002`,
an orchestrator asked for it to be registered again (thomas-hanrahan-marriage,
2026-11-18). project_context computes the pairs with research_append's
own scope, pair test and place lookup (`attachedBirthPairsByQuestion`), so the
rung names exactly the pairs `research_append` refuses a proof summary on; it is
above every rung that names proof-conclusion because that refusal holds every
tier but `disproved`, and a lower rung would send proof-conclusion back to it.
project_view's card reads the same pairs; a caller of `questionStates` that
passes none (the dev replays) never sees this rung.

**An unsettled conflict that has weighed everything ends the research** (step
mode, section E; decision 12). When the question is unresolved and every open
conflict carries an `independence_analysis` and a `weighed_log_entry_ids` (present
only once conflict-resolution has declared nothing left to search) covering every
log entry the question owns (the same coverage set as the researcher's choice below), and
no `planned` or `in_progress` item is left (one waiting only on an upload aside),
`nextStep` is `proof-conclusion — unsettled conflict …`: re-running
conflict-resolution there would weigh the same evidence again. Once the question
has a summary with `shortfall: "conflict"`, at whatever tier the evidence reached,
whose `updated` is not older than the question's latest log entry, `nextStep` is null — the research ended
on the conflict. An older one predates the evidence just weighed, so
proof-conclusion refreshes it. One log entry the weighed list does not cover is
new evidence and routes back to conflict-resolution.

**A conflict that wants evidence already planned routes to the search** (step
mode, section E). conflict-resolution sends a conflict needing new evidence to
research-plan, which writes plan items on the SAME question rather than opening
a helper one; hypothesis-tracking, timeline and proof-conclusion gain the same
route in their own PRs.

**Nothing acts on this rung until the router follows `nextStep`.** The field is
advisory, and the router's conflict row still sends any conflict straight to
conflict-resolution until step mode's PR 2 lands. Until then this rung and the
router disagree, which `make e2e-routing-agreement` counts. When every open conflict carries an `independence_analysis` and
the question's active plan still has an open item (one waiting only on an
upload aside), `nextStep` names that item's search — `search-records`, or
`search-external-sites — <pli> (<repo>)` when its repository is not
FamilySearch. Without this rung the conflict rung below fires on every pass and
the items those agents just asked for never run.

`independence_analysis` is the marker because conflict-resolution fills it on
every analysis, resolved or not — non-blank, so a whitespace value is not an
analysis. A conflict not yet analysed still goes to conflict-resolution first,
even beside an analysed one. Once the items close, the rung above decides
whether anything is left to weigh.

**It reads neither the conflict's type nor which item was planned for it.** An
identity conflict routes to the search like any other, and any open item on the
active plan satisfies it, not only one planned for the conflict. Both are
deliberate: the rung's job is to stop the conflict rung firing while work is
outstanding, not to choose the work. A record found by an item still open and
not yet extracted outranks the search — re-running the search that found it
would find it again. An uncited entry on a closed item does not: inconclusive
`partial`s and link lists stay uncited for good, and `extraction_append` cites
the read, not the search that found the record. An item waiting only on the
researcher's upload is skipped, as it is everywhere else in this ladder.

**The researcher's choice is the one rung that names no step** (step mode,
section B). When a question's search stopped on `resources_spent`, it has no
proof summary, no `planned` or `in_progress` item is left on its active plan,
and every log entry the question owns is listed in `search_stop.log_entry_ids`,
`nextStep` reads `researcher's choice: research-plan or proof-conclusion
(default …)`. The search ran out of budget rather than out of sources, so
searching on and concluding are both defensible and the document cannot settle
which — the default comes from the stop's own `justification`: "Overturn risk:
low" means conclude; "Overturn risk: high — <sources>" means plan, since it names
a source that could change the answer; and an older stop that wrote free prose
means plan too.

"Every log entry the question owns" is wider than the `plan_item_id` filter used
everywhere else in this ladder: it is the entries on the question's plan items
**plus** each later entry that closes one of their external-site hand-offs,
matched by URL. A researcher's upload carries no `plan_item_id`, so under the
plain filter it could never undo a choice the stop predates, and the question
would sit at the choice for good.

**Evidence nobody has linked to a person routes to person-evidence.** When a
question has assertions extracted for it, none of them carries a live
(`superseded_by` null) `person_evidence` row other than an unchecked
FamilySearch attachment link, and no proof summary exists yet, its
`nextStep` reads `person-evidence — none of this question's N assertions is linked
to a person`. It is zero links, not some: once a household's subject is linked, its
children and wife routinely stay unlinked (some assertions unlinked on 53 of 230
concluded e2e questions), and that is not a skipped identity step. An attachment link (`isAttachmentLink`) does not count, so a question resting only on an attached record still routes to person-evidence, which is where an attachment is checked inside /research. A speculative link the researcher confirmed does count, or the question would go back to person-evidence to ask again (lead, 2026-10-20). It sits above the
disagreement rung because that rung pairs only *linked* assertions and cannot see a
disagreement among unlinked ones. Left out, the ladder would send the router past
person-evidence and hide the conflict too. It stops once a summary exists, because
the proof write is where an unlinked conclusion is refused
(`research-append-tool-spec.md` §5). Mined from a Cowork run on Family Tree
LZJF-J13: 15 assertions, 0 links, and the router went on to exhaustiveness and a
`probable` proof. Counted the same way as the figures below (2026-10-19, 419 question entries
across 132 scenarios and 209 e2e final states), it fires on 1 e2e question-run and 21
scenario questions. The only `research` routing test among those scenarios is
`research-unlinked-baptism-evidence`, the one mined to need it.

**Some links, none reaching the subject, also routes to person-evidence.** When a
question that is not resolved and has no proof summary has some assertions with a
link (`countsForLinkedRung`) and some without, no such link names a
`subject_person_ids` entry, and at least one subject is a tree person, its
`nextStep` reads `person-evidence — N of this question's M assertions are unlinked
and none of its links reaches the project subject (<names>)`, each subject by
the name its `persons` row gives, as the unlinked-kin step names its people. This is the household
record linked around the subject: in `flynn-household-skeleton` the 1850 census
head is linked and the six children are not, and Patrick is not in that household.
"Any unlinked assertion" would send the 53 partly-linked concluded households to
person-evidence; requiring the subject to be unreached is what separates this case.
It sits directly below the unlinked-kin rung, so it changes no step that rung sets,
and it stops once every assertion is linked or rejected against a subject
(`rejected_links`), so it cannot loop. It is silent until a
subject is a tree person, as the kin rung is. Measured 2026-11-23 (`npx tsx
dev/measure-question-state-signals.ts --list`, 568 question entries across 222
scenarios and 252 e2e final states): it fires on 3 scenario questions and 4 e2e
question-runs, and is in `nextStep` on 2 of each; the rest are masked by the kin
rung, `flynn-marriage-only-no-child-link` among them. Spot-checked: pe7 and
`norwegian-patronymic-nil-recovery` (the subject's own birth unlinked, both parents
linked) are intended; `maria-vazsan-spouse/run-2026-10-30_13-39-29` is real (the
links go to four "Maria Vázsan" stubs, none to the subject); `jimmie-jewel-neal/run-2026-07-30_23-05-46`
q_002 is not (the question is about Martha Wood, who is linked). The false route is
accepted for the same reason as the kin rung's (lead, 2026-11-19): it is rare and
costs one hop.

**Before any evidence exists, the next search is named by its repository.** A
`planned` or `searching` question whose log holds a positive or partial entry no
assertion cites by `log_entry_id` reports extraction. An external-site entry whose
capture has not come back does not count, because it is an open hand-off. Otherwise
the lowest-sequence `planned` or `in_progress` item on a plan that is still active
decides, skipping any item that waits only on the researcher's upload — the same
skip the rest of this ladder applies, so a question whose only open item is waiting
names no search — and any `in_progress` item (not `fs_hints`) whose own log entries
are all `negative`. search-records leaves an item `in_progress` after a search that
found nothing, for re-planning; picking it again re-ran the same searches turn after
turn (kenneth-quass-death, 2026-11-26: one item nine times). The same picker names the
search for a conflict that wants new evidence. Once nothing is left to search, a
question holding such items reports `research-plan — dispose of <ids> (searched,
nothing found), then research-exhaustiveness and proof-conclusion`: research-plan's
Dispose mode closes each as `completed`, because every gate reads `in_progress` as
unfinished work (the declaration, `hasOpenWork`, the unsettled-conflict ending, the
new-question gate). With none left it reports `research-exhaustiveness, then
proof-conclusion` (lead, 2026-11-26). A repository naming FamilySearch, or none at all, reports `search-records`.
Any other repository reports `search-external-sites — <item id> (<repository>)`,
the routing table's own split for that row. With no such item left, the question
reports `research-exhaustiveness`.

A question at `evidence-gathered` reports `research-exhaustiveness` only when no
item on its active plan is `planned`. With planned items it reports
`<search lane> — next item <id>, or research-plan — dispose of <ids> if the
evidence already answers the question` (the external lane keeps its own form,
`search-external-sites — <id> (<repo>)`, and an `fs_hints` item reads
`search-hints — <id>`): the search is offered first so a still-needed item is not
skipped by default. `in_progress` items, and a planned item waiting only on the
researcher's upload, do not change it. Over the
corpus on 2026-11-02 (every scenario, unit-test state and e2e final state, 484
question entries) this moves 13 entries off `research-exhaustiveness`: 3 scenarios
and 10 e2e final states. An uncited entry does not move it back to extraction: agents log an
inconclusive search as `partial` and a link list as `positive`, and those entries
stay uncited. Over the corpus on 2026-10-16 (every scenario plus every e2e final
state, 421 question entries), holding the question on extraction would have moved
21 e2e final states there; the four read were all inconclusive `partial` searches
or link lists. The rule as shipped changes 7 entries: `search-records` to
`search-external-sites` (2, the Archion and MyHeritage plan items), extraction to
`search-records` (3), extraction to `search-external-sites` (1, an open MyHeritage
hand-off) and extraction to `research-exhaustiveness` (1).

**A conflict the evidence shows counts even when nobody registered it.** A
`conflicts` entry is what `conflict-resolution` *produces*, so an empty
`conflicts[]` cannot be the signal that routes there. `unregisteredDisagreements`
reads the evidence instead: two assertions linked by `person_evidence` to the same
person, about the same birth or death (`birth`/`birthplace`, `death`/`deathplace`),
whose places disagree or whose years differ by more than two, with no conflict of
any status listing both ids. A date is the span of years it allows, read from the
standard form (`Bet 1836 and 1848` is 1836–1848), and two spans disagree only when
more than two years separate them. A one-sided date is open on its unbounded side:
`Bef 1880` has no lower bound and `Aft 1870` no upper one, so neither disagrees with
an earlier or later year respectively. A bounded date the
standard-date parser cannot read ("after 1870, before 1880") takes no part in the
year comparison. At least one of the pair must be extracted for this
question. Places agree when every component of the less specific one prefix-matches
a component of the other, comparing the raw and standardized spellings separately
and accepting any agreeing pair, so "England" agrees with "Rochdale, Lancashire,
England" and a standardization rename ("Forfarshire" → "Angus") is not a conflict.
On the committed corpus it fires on 11 e2e question-runs. An earlier count
(2026-10-07, 12 hits over 206 final states, file selection not recorded) was
spot-checked hit by hit and every one was a real disagreement (one borderline: a
village against its municipality). It fires on no scenario
except `research-unregistered-census-conflicts`, mined to need it.

**How these figures are counted** (2026-10-08, `npx tsx
dev/measure-question-state-signals.ts`, `--list` for every hit): the corpus is
every scenario `research.json` plus every e2e `run-<ts>.final-research.json`
(developer `scratch_` runs left out), each with its sibling tree, run through the
shipped `questionStates`. That is 397 question entries — 154 across 113 scenarios
and 243 across 203 e2e final states — and a hit is one question entry whose signal
is non-empty. Comparing bounded dates as spans, leaving one-sided dates open, and
counting only birth parents changed no hit on this corpus.

`competingParentSets` is the identity counterpart and needs `tree.gedcomx.json`:
a person in scope — the project's `subject_person_ids` plus every person this
question's assertions are linked to — who is the child of more than two birth-parent
`ParentChild` relationships (no `subtype`, or `Biological` in any casing; `Step`,
`Adoptive`, `Foster` and `Guardian` do not count), while fewer than two hypotheses list this question in
`related_question_ids`. Its step is `hypothesis-tracking`. On the same corpus it
fires on 5 e2e question-runs (the two spot-checked are real: one father with two
different mothers; two same-named mothers).

**Unlinked kin** also needs the tree, and adds no field: only
`nextStep` carries it, as `hypothesis-tracking — unlinked kin: <person names>`,
each person's `persons` row name or "an unnamed person". A person-naming step
names each person as their `persons` row does, so a doubted given name gives the
surname alone (`unsupportedGivenName`). No person-naming step names
a tree id, because the main thread repeats `nextStep` to the researcher: the
identity, unregistered-disagreement (`<name>'s <fact> (<assertion ids>)`),
competing-parent-sets (`<name> (<parent names>)`), unlinked-kin and
unreached-subject steps all name people, and the ids go in the spawn (§2.2.2). It
fires on an unresolved question that no `hypotheses` entry lists in
`related_question_ids`, for each tree person linked by live `person_evidence` to
one of its assertions who has no `ParentChild` or `Couple` path, of any length or
direction, to a subject, and none of whose linked assertions shares a record
(`record_id`, else `source_id`) with an assertion linked to a person who has one.
It is silent until some `subject_person_ids` entry is a tree person, since every
linked person would otherwise count, the subject included. The question, not
the person, is what a hypothesis must relate to: hypotheses carry no person ids,
and matching their `claim` text is fragile. A shared record rules a person out
because a household member read from the subject's own record is not inferred kin.
Measured 2026-11-19 (`npx tsx dev/measure-question-state-signals.ts`): 2 scenario
questions (`unregistered-sibling-premise-scopes-searches`,
`flynn-marriage-only-no-child-link`) and 8 e2e question-runs on unresolved
questions, 7 of them in `nextStep` (one is masked by an open conflict). Of those 7,
a spot-check found 2 real inferred kin, 1 doubtful and 4 not: the subject's own
duplicate, a duplicated family, unrelated search hits. The 4 are all September 2026
runs, and all 4 have a subject with no live link. They were accepted on purpose
(lead, 2026-11-19), overriding the plan's "stop if most hits are not real" rule:
they are rare, the 20 later runs of the same fixtures produce none, and a false
route costs one hop that the hypothesis condition stops from repeating. Requiring a
linked subject would have removed them, but it also silences
`unregistered-sibling-premise-scopes-searches`, whose subject has no link.
Both fields stay advisory: nothing refuses a write because of them.

**`storedStatus` is reported, `state` is derived, and they are allowed to
disagree.** `state` is this tool's reading of the documents by the ladder above;
`storedStatus` is `questions[].status` copied verbatim, absent when the field is
absent or not a string. It is never re-mapped or re-validated against the
`question_status` enum — §2's "not a validator" rule applies, and a malformed
entry is skipped rather than reported.

The two carry different claims, so a disagreement is information rather than a
contradiction. A question with a proof summary reads `state: "concluded"` on the
strength of that artifact while its own `status` may still be `in_progress`;
both are correct, and a reader given only `state` reports the question as settled
when the project does not say so. The field is on every entry whose question has
a status, resolved questions included, because `questionStates` maps all questions
rather than only open ones.

Neither field gates anything. Adding `storedStatus` moves no rung and changes no
`state`, `nextStep` or `openConflictIds` value.

**A conclusion on a question still open means it was written while blocked.**
`proof-conclusion` resolves the question it concludes, in the same batch as the
summary (its step 7), and leaves the question open only when its preconditions gate
blocked the conclusion. So a question that is `concluded` or `critiqued` and not yet
resolved reports `proof-conclusion — concluded while blocked: re-conclude this
question's proof summary`. It names no summary id, as `owedFindings` names none (§2.9).
That arm sits below the conflict arms, so while the
blocking conflict is still open the question routes to `conflict-resolution` instead,
and the two cannot loop. `nextStep` is null only when the question has a proof
summary and is resolved.

**Nothing gates on this field, and that is the design.** `research_append`
evaluates its own completion preconditions against the document at write time,
so nothing this projection reports can be the reason a write is refused. What it
no longer does is compute the blocking-conflict reading *independently*: the
completion gate calls `conflictBlocksCompletion` from `utils/question-state.ts`,
the project-wide sibling of the per-question predicate behind `openConflictIds`.
Sharing the predicate does not make the field a gate — the tool re-derives its
own answer from the document it is about to write, and never consults this
projection. Two consequences worth stating so they are not "tidied" later:

- It reports a *near* neighbour of the condition the completion gate refuses on,
  plus the resolved-with-no-proof-summary case that gate deliberately lets pass.
  Near, not identical, in two directions that are both deliberate: this ladder
  has no identity-conflict arm, because an identity conflict names no question
  and would otherwise report against every one of them; and it scopes the
  derived arm to the assertions tied to *this* question, where the gate scopes it
  project-wide. Advising on more than is enforced is correct here: a prompt costs
  nothing when wrong.
- Because it cannot refuse, it cannot cause an availability regression, which is
  what makes it safe to ship ahead of the experiment measuring whether it changes
  routing at all. A state machine that could *deny* activity would have to infer
  intent the document does not carry.

The same predicates were first written against the committed e2e corpus, where
they reproduced an independent count of the completion gate's population to
within two runs.


### 2.2.1 `searches` — the search step, written out

When a row's `nextStep` starts `search-records`, `search-hints` or
`search-external-sites`, the row carries `searches`: one entry per open item of
the question's active plan, lowest `sequence` first, at most four
(`src/utils/search-delegations.ts`). Each names the agent and the prompt the
router sends it unchanged:

```
projectPath: <projectPath>
questionId: q_001
planId: pl_001
planItemId: pli_002
plan_item: {<the stored item, verbatim>}
subject: {"subjectId","names","birth","death","parents"}
```

- **Agent.** `search-hints` for an `fs_hints` item; `search-external-sites`
  for one whose repository is not FamilySearch (`routesToFamilySearch`);
  `search-full-text` for "FamilySearch (full-text)" and `search-images` for
  "FamilySearch (images)", the lanes research-plan writes into `repository`;
  else `search-records`. The lane is read from the field, never guessed from the
  rationale's words: "her baptism is unindexed, so search the death index" is a
  name search. A plan written before the markers has none, and the router reads
  a browse-only item's rationale itself (research/SKILL.md, the browse row).
- **Left out:** an item waiting on the researcher's upload (`awaitingUser`), an
  item in `exhaustedImageGroups`, and a fallback whose primary is still open or
  found something. A fallback runs once every entry its primary logged is
  `negative`.
- **A hints item at the head of the plan goes alone**, with a `personId:` line
  read from its rationale and no subject: its verdicts can save the searches
  behind it.
- **`subject`** is `subject_person_ids[0]` as the tree holds it, on a
  search-records, search-images or search-full-text entry. `parents` is left out when the question
  asks about a parent (`parents?|parentage|father|mother`, or `son|daughter|child
  of`, the same words as the research suite's validator) and when the tree gives
  more than two. A given name `unsupportedGivenName` flags is replaced by its
  `searchAs`, and a line after the block names the given name as a reading in
  doubt.
- The router adds `userPresent` to a search-external-sites prompt itself; only
  it knows whether the run is autonomous.

Why a tool writes it: on Haiku 5.5 low the router wrote the delegation as prose,
dropped the subject block or sent one spawn for two items in four research
tests. Every field is in the project documents (ADR-0011's first question).

The top-level `subject` is the same block for `subject_person_ids[0]`, parents
included, for a brief the router writes itself (a bounded record ask has no
plan item); the router leaves `parents` out on a parentage ask.

`attachedSources` lists the titles of that subject's sources attached on
FamilySearch when the project was made, with no tree id, since the router repeats
the list to the researcher: `project_create` keeps the read's own
sources as tree `S2…` and points the person's, names' and facts' refs at them
(`attachedSources` in `src/utils/search-delegations.ts`). The Family Tree source
(`S1`, "FamilySearch Family Tree (read from …") is left out, and a source
attached on FamilySearch afterwards is not in the tree. A record asked for that
is already listed is not searched for (ut_research_021).

A top-level `nextStep` (`FIRST_QUESTION_NEXT_STEP`) is present on a project with a
subject, no question and a status other than `completed`. It names the steps that
write the first question: `Skill("forget-and-rederive")` in verify mode first when
the researcher's reply (never the objective) disputes a particular
relationship, fact or source of the subject; then `extraction_append` and
`timeline_build` for each subject; then question-selection. It says that a bounded
request and the turn that created the project are not that turn. Why a tool says
it: on Haiku 5.5 low the router read "no questions" and went straight to
question-selection, skipping the verify step and the baseline (ut_research_sr1), as it skipped locality-guide until a question's `nextStep` named it.

`boundedRequest` (`BOUNDED_REQUEST_RULE`) is one fixed sentence on every project
answer and on the `no_project` answer, addressed to the router as the `nextStep`
above is. It says what a bounded request is by example: one record (a birth,
marriage, death or census entry, or when or where one event happened), a person's
children or siblings or whether they are complete, a transcription, a letter, a
review of attached sources. A message that asks to research something else instead of
the project's current question is not one: it is a different question, which
`research/SKILL.md` handles under "A genuinely different question" (offer to wrap the
current one up). Without that sentence the when-or-where example took "I want to find
out where Patrick Flynn is buried instead", on a project with a question in progress,
for a record ask and ran search-records (`ut_research_dq1`, 2026-11-27). Its owning agent runs in the
same turn, after init-project in a folder with no project, and that turn never runs
question-selection. A bounded request that asks for more than one thing runs only the
first one's agent and names the rest, as `research/SKILL.md` says. For a record, or
for a person's children or siblings, the agent is search-records, and the turn ends on
its "Continue with …?" offer. For a review of attached sources it is
source-evaluation, which reads them, and the router reads none of them itself; that
turn ends on the review and an offer of the next step. The ending clauses name only
these two agents, since a general one made the router add text after a final
conclusion it must relay bare (`ut_research_rp1`). Without the source-evaluation
clause, a source review asked for with a plan went on to the plan and
question-selection (`evaluate-sources-moses-watrous`, 2026-11-27). Without the children
example the router took "Find all the children of LTQD-HM6" in a new folder for a job
and stopped after init-project (`children-attached-households-benjamin-phipps`,
2026-11-26). A children or siblings ask starts from what is attached: the router's
brief tells search-records to read each census attached to the person with
`record_read` before any search, and to name the household each shows; search-records
holds `tree_query`, which gives each source's `url`, a 1:1 persona ARK `record_read`
takes as `recordId`. The router reads none of them itself: when the rule told the
router to do these reads, it took them as the way to review sources too, reading a
project's attached records itself, some more than once, instead of handing a review to
source-evaluation (`evaluate-sources-moses-watrous`, 2026-11-26 and 2026-11-27). The
record links are not in `attachedSources`: with a `recordId` on every entry
the router also read an attached death index with `record_read` and never
`person_read` (`death-attached-susan-cornwell`, 2026-11-26). A requested record that
`attachedSources` already lists is read with `person_read` and named, not searched
for. A research plan is left out: one asked for in a folder with no project ends
after init-project (`research/SKILL.md`, "Bounded request or job"). Why a tool says
it: on Haiku 5.5 low the router sent a record ask to question-selection, on a
project with no question and after init-project in a new folder, searched for a
death index the subject already had, and ran a research job after a source review
it was asked for with a plan; the single-ask panel's `find-death-john-mcnerny`,
`marriage-victoriana-vasquez`, `death-attached-susan-cornwell` and
`evaluate-sources-moses-watrous` (2026-11-26). The no-project answer carries it
because that is the only answer the router reads before init-project in a new
folder. The same rule in the routing note on the researcher's message left two of
those three record asks on their old route, one run each. Every caller sees the
sentence; an agent ignores it as it ignores `nextStep`.

### 2.2.2 `spawn` — the next agent step, written out

When a row's `nextStep` opens with `conflict-resolution`, `person-evidence`,
`hypothesis-tracking`, `research-exhaustiveness` or `proof-conclusion`, the row
carries `spawn: {agent, prompt}` (`src/utils/step-spawn.ts`). The prompt is
`projectPath:` and `questionId:` lines, then the agent's ids, then `reason:`
and the `nextStep` text:

- person-evidence: `assertionIds:` every live assertion of the question; for the
  unreached-subject step, a `personIds:` line with the subjects' tree ids; and
  `userPresent: yes`, which the router
  turns to `no` on a wrap-up turn and in an autonomous run;
- conflict-resolution: one `competingAssertionIds:` line per unregistered
  disagreement, or `conflictIds:` for an open conflict; for the identity step, a
  `personIds:` line with the tree ids of the people whose births are paired;
- hypothesis-tracking: one `personId:`/`parentIds:` line per competing parent set, and for unlinked kin a `personIds:` line with their tree ids.

research-plan gets none: its rung does not know whether the question's
jurisdiction has had its locality survey, which the router runs first. On Haiku
5.5 low the router read past `nextStep` to another agent, or spawned nothing
(ut_research_h22, rx4, 9k4).

### 2.3 `awaitingUser` — what the user was already sent to fetch

Decided by the lead 2026-09-30. In an alpha-feedback session the agent
re-raised one Fold3 naturalization petition seven times over eight turns until
the user fetched it. The "waiting on the user" record already existed — an
`external_site` log entry with `outcome: "partial"` and
`capture_received: false` — but nothing read it.

A row is every `log[]` entry with `tool: "external_site"`,
`outcome: "partial"` and `external_site.capture_received === false` that no
**later** `external_site` entry (by log order) for the same `url_generated`
closes. A later entry closes it when its outcome is not `partial`, whether or
not a capture came back (closing condition amended 2026-10-01; the rest of the
2026-09-30 ruling stands). `awaitingUser` answers one question — is the user
holding a link from us right now?

- A capture answers the hand-off.
- "The user can't access the site" is logged as `outcome: "error"` with no
  capture, and ends it too. The plan item still records what they chose
  (`skipped` on their yes, `in_progress` otherwise), so closing the row loses
  nothing.
- A later `partial` is the link sent again. It opens a row of its own and
  closes none.

"Same URL" is an exact match on `url_generated`.

- **Keyed on `partial`, not on `capture_received` alone.** That session's bundle
  holds two `outcome: "positive"` entries logged with `capture_received: false`
  (`log_012`, `log_013`) whose results were already in hand; they are not
  waiting on anyone and never list.
- **Later only.** An earlier capture of the same URL does not close a hand-off
  issued after it: the user was sent the link again.
- **An autonomous deferral never opens a row.** It is logged
  `outcome: "negative"` with no capture — nothing was handed to anyone.
- **Why not close on a capture alone.** The 2026-09-30 ruling closed a row
  only on `capture_received: true`. A no-access reply carries no capture, so
  "I have no Archion pass" would have left the row listed for good — the same
  re-raise loop this field exists to stop. Amended 2026-10-01.

*Rejected:* an `awaiting_user` plan-item status — it duplicates state the log
already holds, and would pull `research-plan` into the change.

Written by `build_external_search_url`, which appends the in-flight entry
itself when given a `projectPath` (`build-external-search-url-tool-spec.md`
§6). A hand-off that did not come from the builder — an image link on a
FamilySearch record, the shape that session hit — is logged in the same shape
by the `search-external-sites` agent itself.

**Delivery: the host posts the link** (lead, 2026-11-23). A row here
says the researcher already has the link, and the router never raises it again. That
held only when the main thread relayed the agent's report, and in the Hagell alpha
session it rewrote every report and no logged link reached the chat. So on both hosted
web planes (`real_agent.py`, the alpha, and the prototype worker) the host posts the link
itself: at the end of a turn that made a main-thread call able to open a hand-off — an
`Agent`/`Task` delegation, or `research_log_append`, which the main thread may call
itself (`continue_policy.opens_hand_offs`) — every row of this rule whose `log[].id` was
not open when the turn's first such call began, and whose URL neither the main thread's
own text that turn nor the completion summary shown after it already contains, is
written to the chat as its own paragraph of the turn's reply, before a completion summary
or an offer line. The verbatim relay (`research/SKILL.md`, "One step per turn") usually
carries the agent's links, so the host posts only the ones it dropped; posting every row
showed each link twice. URLs are compared whole, never as substrings (a search whose URL
is the start of a shown one is still posted). Nothing is decoded, so `%26` and `&` stay
different URLs: both sides have the scheme lower-cased and a space or control character
percent-encoded as the link paragraph encodes it, a URL in the text keeps an apostrophe,
parenthesis or `*` inside it, has an HTML `&amp;` read as `&`, and drops trailing sentence
punctuation, a closing quote or `*` (markdown bold) and a `)` it never opened, and a
logged URL is never trimmed and gets `https://` when it has no scheme. So a search URL
that ends in its own `*` is posted again. A link waits for the
end of its turn, which holds one step (an `--autonomous` run too), so at most the length
of the search batch that opened it. Each paragraph gives the site's host name, one sentence, and the URL as a markdown
autolink (a control character, space, `<` or `>` percent-encoded, and `https://` added
to a bare host name that starts `www.` or ends in a common top-level domain; only an
http(s) URL is a link, and anything else is shown as code, on one line).
"Began" is the plane's `PreToolUse` hook (`continue_policy.seed_hand_offs`), which runs
before the tool does: by the time the host reads the call off the message stream, a fast
`research_log_append` may already have written its row. If that read fails, the turn
counts nothing as open, so a link may be posted twice but is never skipped. A link logged by a call that never
returned (the researcher pressed Stop mid-search) is posted the same way. A turn that
ends early posts its links on the way out: an alpha turn whose stream fails or ends with
no result, before its error, and a worker attempt that raises anywhere before its close
(a failed stream, a resume re-query, a lost grant lock, a shutdown's cancel), before it
raises, and a worker close whose own read fails reads once more for them. An alpha turn that could not finish its post (cancelled from outside, when no
event can be yielded, or whose read failed at the post) hands the rows it had seen to
the next turn in memory, and that turn posts the rest, even when it makes no search
call. Each row is posted at most once per turn; a link sent again
opens a new row and is posted again, unless that turn's text already shows it. The rule is
`step_boundary.awaiting_hand_offs`, the Python mirror of `awaitingUserHandOffs`, held to
it row for row by `test_awaiting_hand_offs_parity.py`; the tracker is
`continue_policy.HandOffLinks`, shared by both planes. A turn with no such call reads
nothing for this.

- **The connector's chat:** the search card `show_project` draws
  (`apps/mcp-viewer/src/cards/SearchCard.tsx`) lists every open hand-off in
  `awaitingUser` on the question's plan, on no plan item, or on an item no plan holds
  any more, with its link (`http`
  raised to `https`), whatever the reply relayed. Its other rows are the question's
  newest searches; nothing marks which searches one step ran.
- **Not covered here:** Cowork and Desktop, which still rely on the relay.
- **A turn that cannot write the chat at its end** posts nothing, and its rows read as
  handed over: a process that died (the next turn's in-memory carry dies with it), and a
  worker attempt ended by the store going down or by a newer claim superseding it.
  Catching those would need a stored "shown" flag, which the ruling
  rejected: a schema change, set by the same relay that fails.
- **A link logged after its turn ended** is read as open-before by the next turn and
  never posted. Both planes force every delegation to the foreground
  (`continue_policy.foreground_rewrite`), so a search agent does not outlive its turn;
  what is left is an agent the CLI backgrounded in spite of that.
- A URL the main thread changed (a parameter dropped or reordered) is a different link,
  so the host posts the logged one as well. When the two cannot be told apart, a
  duplicate is accepted over a drop.

### 2.4 `externalCollections` — counts of the stored curated collections

Present only when the project holds `external-collections.json` (written by
`external_links_search`; `external-links-search-tool-spec.md`, "Stored list"):

```typescript
externalCollections?: {
  [place: string]: { total: number, byRecordType: { [recordType: string]: number } }
                 | { tooLarge: true }
}
```

A place `external_links_search` refused as too large to list (more than 1,000
links, such as the United States) is `{ tooLarge: true }`: looked up, but its
collections are unknown. It is never reported as `total: 0`, which a planner
would read as "no curated collections here".

Counts only, never rows — the lists run to hundreds of rows per state, and the
rows are read with `research_query({section: "external_collections", place,
recordType})`. `byRecordType` counts a row once per record type it carries, so
its values can sum past `total`. Places and record types are sorted. The field is
absent when no list is stored, and also when the file cannot be read: a broken
cache file must never fail the whole projection.

### 2.5 `exhaustedImageGroups` — films whose browse cap is spent

The image cap (`image-transcribe-tool-spec.md` §5.8) allows 20 distinct images per
film per project, and nothing resets it. A cap refusal only reaches the agent that
hit it, so a router that re-spawns `search-images` for the same plan item pays for
an agent that is refused on its first page (2 of 4 browse spawns in one hosted
session of 2026-10-14). This field lets the router see the spent film before it spawns.

Computed at read time from `results/image-browse.jsonl`, the cap's own log
(`exhaustedImageGroups` in `src/utils/browse-budget.ts`, which shares its line
parser with the cap check): every film with at least 20 distinct `image_id`s, sorted
by film. Nothing is persisted. `planItemIds` are the distinct `plan_item_id`s of
`research.json` `log` entries with `tool: "image_search"` whose
`query.imageGroupNumber` belongs to that film (its part before the first `_`), so
the router can match the plan item it is about to delegate (plan items carry no
image group). Only `image_search` entries count: that is the tool `search-images`
logs a browse under, and a `fulltext_search` entry scoped to the same film is not a
browse. Only items still `planned` or `in_progress` on an `active` plan are listed:
once `research-plan` disposes of an item it drops off, so the router does not send it
back on the next pass; the film itself stays listed while its cap is spent. Absent when
no film is spent, and when the log is absent or unreadable — like
the cap itself, the field never fails a call. Reads that named no project are
counted in memory only and are not visible here.

The description tells the router never to delegate a browse of a listed film and to
send its `planItemIds` to `research-plan` to dispose of (lead, 2026-10-28); the
`research` router's `search-images` row says the same.

### 2.6 `sectionCounts` — which sections a query would find empty

```typescript
sectionCounts: { [section: string]: number | null }   // every research.json section research_query serves
unregisteredDisagreementCount: number
```

One key per section in `research_query`'s `RESEARCH_QUERY_SECTIONS` except
`external_collections` (counted by §2.4), each the length of that research.json
array. An absent section in `RESEARCH_QUERY_OPTIONAL_SECTIONS` counts 0, as
`research_query` answers it; a section `research_query` would refuse — a required
one absent, or any one present but not an array — is `null`. The contract is that
a 0 matches the `count` an unfiltered `research_query` of that section would
return, so a consumer may treat the 0 as having read the section and skip the
call, and may never treat a `null` that way. The disagreement count comes from
`research_query`'s own `disagreementsInScope`, so the two cannot drift.

`conflicts` is the one section whose query returns more than its items: it also
reports `unregisteredDisagreements`, project-wide when no `questionId` is given.
`unregisteredDisagreementCount` is that list's length, so `conflicts: 0` with a
non-zero count still needs the query.

Why: question-selection reads several sections before it picks a question. In
the October 2026 e2e corpus 98 of 98 of those reads came back empty; in two
hosted sessions of 2026-10-05/06, 12 of 21 did. The reads were issued in
parallel, so the counts save tokens and calls more than wall-clock time.

### 2.7 `uploads`, `uploadUrl` — the self-hosted beta's web tier

```typescript
uploads?: [{ name: string, uploaded: string /* ISO, from the store's mtime */, hasText: boolean,
             readWith?: "sidecar_read" | "image_transcribe", ref?: string }]
uploadsAre?: "files" | "stored"
uploadUrl?: string    // `${webPublicUrl}/upload/${projectId}`
```

`uploadsAre` says how the uploads are read, so no agent works it out from
`uploadUrl`, `hasText` and the file name. It is present whenever `uploads` is:
`"stored"` when the answer carries an `uploadUrl`, `"files"` otherwise. On a
`"stored"` project each row names its reader: `readWith: "sidecar_read"` with
`ref: "uploads/<name>.txt"` when `hasText` is true, `"sidecar_read"` with
`ref: "uploads/<name>"` for a lone `.txt` upload, and `"image_transcribe"` for
anything else. On a `"files"` project the rows carry neither field: the uploads
are files in the project folder, and its callers do not agree on one reader for
an image (search-external-sites reads the file, translation transcribes it).
One function, `uploadReadPlan` (`src/utils/upload-read-plan.ts`), computes all
of it, and the eval mock runs the same function after it adds `uploadUrl`.

`uploads` lists the store's `uploads/` entries, newest first, ties by name. An
entry `X.txt` whose `X` is also an entry is X's **text layer**, not an upload: it
sets X's `hasText` and is not listed. A `notes.txt` with no `notes` beside it is
an upload. A dotfile is not an upload. `<name>` is the full basename with its extension (`census.pdf` →
`census.pdf.txt`), the name `upload_key()` gives an upload
(`apps/server/proto/web/project_blobs.py`); the web tier's text-layer writer
must use that name. `uploads` is **omitted** when there are none, so
every desktop and harness response is unchanged, and when the listing fails.

The link comes from `projectLinks(principal)` (`src/utils/project-links.ts`):
`uploadUrl` only when the per-user config has `webPublicUrl` (trailing slashes
stripped) **and** `uploadsEnabled` is `true` **and** the bound store has a
`projectId`. The id is the store's, never derived from `projectPath`: on the
worker path every project arrives under the same anchor path, `/project`. The
file store has no id, so the desktop gets no link. The link is the web tier's
chat-off upload page, `/upload/<id>`, which serves only the `proj_<16 hex>`
ids the connector and the web tier mint; it replaced the SPA's `#/p/<id>/upload`
route, which has no reader with the chat off. No project tool returns a link
to a viewer page. On the hosted tool server the settings arrive as `WEB_PUBLIC_URL` and
`UPLOADS_ENABLED` (`src/hosted-config-env.ts`); a switch other than
`true`/`false`, or a `WEB_PUBLIC_URL` that is not a plain http(s) URL with no
`#`, `?`, credentials, backslash, space or control character, refuses start-up
with exit 2. The tool takes the principal as its last parameter because the
link reads the per-user config.

### 2.8 `signInUrl` — a connector caller whose FamilySearch session has ended

```typescript
signInUrl?: string    // `${webPublicUrl}/auth/familysearch/login`
```

Present only when the caller came through the connector, the per-user config has
`webPublicUrl`, and FamilySearch answers **401** to one
`GET /platform/users/current` made with the caller's token
(`connectorSession`, `src/utils/session-check.ts`). It puts the sign-in link in
front of the model at the start of the next turn, so it reaches the user even when
an agent's summary dropped the tool error that first carried it.

- Any other answer learns nothing and adds no key: a 200, another status, a
  timeout (5 s), a spent FamilySearch budget or a network failure. An outage never
  sends a signed-in user to sign in again, and the check never fails the call.
- The answer is remembered per user for 60 s, and a new token is a new question at
  once, so signing in again shows on the next call.
- With no link to give (the worker, the desktop, or no `webPublicUrl`) FamilySearch
  is not asked.
- Only the status is read; the response body is discarded.

What nothing checks: that the web tier writes the text layer under the name
this side reads. Each side is tested against its own fixture.

### 2.8 `waitingPages` — read pages of held records

A source whose record has a known page (`image_ark`) and no `transcription`, joined
to an `image_transcribe` read of that page, logged or staged, on the bare ARK. A
logged read is an `image_transcribe` log entry with a `results_ref`, named by
`query.ark` or `query.imageArk`. It is listed only if its sidecar holds text: a
logged page never expires, so one that could not be attached would be listed for
good. `cc=` selects
nothing and is ignored. An ARK with `i=` or `groupId=` never joins: those pick one
image of several, and a read that fails on them falls back to the bare URL, which can
land on any image. The oldest logged read wins, then the oldest staged one. Read-only.
Absent when nothing waits. Each entry carries `index`, the source's live assertions
(id, role, fact type, value), so record-structurer, which holds no `research_query`,
can name the assertion a reading disputes or the persona a new fact is about. The
router hands the list to record-structurer in one spawn, which reads each page and
answers with one `extraction_append({ attachWaitingPages: true, pageReadings })`
(research-append spec §11.9). A page that expires from staging
drops out. It reads every fresh staged file while any source waits, as
`unloggedStagedSearches` does on a search.

Each entry also carries `title`, the name the router gives the page to the researcher:
the source's `citation_detail.what`, falling back to its `citation`, and omitted when
neither is a non-empty string. Without it the router guessed the record from the
objective and called an 1860 census page "the 1850 census page" (`ut_research_wp1`).
**Decided (review-ready, 2026-11-27):** research.json sources carry no `title`,
and the tree's source title is the only other place the record's name appears, but
reading the tree here would add a second document read to `extraction_append`'s attach
path, which calls the same function. `citation_detail.what` is required on every source
and carries the year; `citation` alone is also required but long. The wire key is
`title`, matching `attachedSources [{id, title}]`.

### 2.9 `owedFindings` and `status` — what the project owes, and each object's status

`owedFindings` (default projection, omitted when empty) lists
`{kind, ref, personIds, nextStep, blocksCompletion}` from
`src/utils/owed-findings.ts` (Decision 33 of `docs/plan/conclusion-tree.md`), in
this order: `extract` (a positive log entry on a question's plan item, the
question holding no assertion), `conclude` (a question with tied assertions and
no proof summary), `hypothesis` (a `supported` hypothesis with no summary on a
related question), `encode` (an affirmed relationship, fact or name claim at
`probable` or better that no tree object carries by Decision 31's join), then the
advisory `raise`, `claims` and `frame`. `blocksCompletion` is true for `conclude`
and `hypothesis`; completing a project with one, or with an `encode` item, warns
(research-append-tool-spec §5.2) and never refuses until Stage 1c. `nextStep`
keeps the `unit — detail` shape of `questionStatuses`; an `encode` item routes to
proof-conclusion. An owed item's `nextStep` names no id: `ref` carries it, and the detail says what
is owed in words (`proof-conclusion — this question has 2 tied assertion(s) and no
proof summary`, `proof-conclusion — encode father`). An `encode` or `raise` detail
still prints the claim's own `claim` text, or `claims[<i>]` when it has none.
**Decided (lead, 2026-11-19):** the status answer repeats `nextStep` to the
researcher and must name no id, so an owed item's id lives only in `ref`; no
separate plain-words field is added. The ruling covers `owedFindings` and the
concluded-while-blocked arm only; the other `questionStatuses` arms still name ids. It sits before `questionStatuses` in the answer, so a reader
scoping to that array by its key does not take an owed item's step for a
question's. Pinned by `docs/specs/schemas/owed-findings-vectors.json`.

### 2.2.3 `historicalContext` — the historical-context step, written out

Only under `include: ["historicalContext"]`, and only when the tree holds
`subject_person_ids[0]`: `historicalContext: {agent: "historical-context", prompt}`
(`src/utils/historical-context-spawn.ts`). The prompt is a `projectPath:` line, the
objective on a line naming it as the researcher's and not a tree fact, then one line
per person, the subject first and then its parents, spouses and children from the
tree's Couple and ParentChild edges: name, id, role, and every fact with a date or a
place as `Type date, place`, or "no dated or placed facts". The prompt's last line
is a bare `message:`. The router spawns the agent with that prompt as given, the
researcher's message copied verbatim after that `message:`, and nothing else
(research/SKILL.md, "Bounded request or job"). The trailing line is there because a
prompt that ended on the facts left the router to add the `message:` line itself, and
it sent the prompt alone in 1 of 4 runs of `ut_research_ia2`.

Why a tool writes it: told to call `tree_query` and hand over only the places and
years it returned, a Haiku 5.5 low router added its own era ranges and a candidate
answer in 3 of 8 runs of `ut_research_ia2`. Every line is in the project documents
(ADR-0011's first question).

`status` (only under `include: ["status"]`) lists one row per tree fact and edge
from `src/utils/conclusion-status.ts` (Decision 6): `{holder, factId?, label,
claim?, winner?, rivalsWithoutVerdict?, nearMiss?, subtypeLabel?}`. The label is
read from claims, never a tree field: the tier labels ("well established",
"likely", "tentative", "not established", "ruled out"), "set aside in favour of
<name>" (only when that concluded parent's own biological edge is in the tree, the
same rule the parent-count warnings skip by), "doubted", "tentative, not yet confirmed to be <name>", "from your
starting tree, not yet checked", "from an earlier finding, no claim recorded", or
"found in a record, not yet checked". Imports follow Decision 7
(`src/utils/import-baseline.ts`), read against `starting-tree.gedcomx.json` when
the project has one. Pinned by `docs/specs/schemas/conclusion-status-vectors.json`.

### 2.10 `view` — what the records found say about each tree person

Only under `include: ["view"]`: `view: {facts, relationships}` from
`src/utils/evidence-view.ts` ("found in records", docs/plan/conclusion-tree.md),
computed from `research.json` on every read and never stored. `personIds` keeps the
fact rows of those persons and the relationship rows naming any of them.

- **facts** `[{personId, fact, evidence: [{assertionId, recordId}]}]`. A record
  persona (`record_id` and `record_role`, as `materialize_facts` selects one)
  belongs to a tree person when a live link ties one of its one-party assertions
  to them; a link from an assertion naming a second person (`isTwoParty`) ties no
  persona. Each of its live assertions that `materializesToPersonFact` becomes a
  `fact` (tree shape, snake_case: `type`, `date`, `place`, `standard_place`,
  `value`) by `factCandidate`, a standard place the record gives two values for
  dropped (`doubtedPlaces`), and rows that agree collapse by `agreeingFact` with
  absent fields filled (`fillAbsentFields`), the same rules `materialize_facts`
  copies by (`src/utils/persona-copy.ts`).
- **relationships** `[{relationship, evidence, implied?, viewOnly?}]`, the
  `relationship` in tree shape (`{type: "ParentChild", parent, child}` or
  `{type: "Couple", person1, person2}`). A two-party assertion (a relationship,
  marriage or other couple event) linked to two tree persons gives a row: the
  person `ownPartyLinkedTo` reads as its own party (`src/utils/party-link.ts`) is
  the assertion's subject, the other is the related party, and the stated relation
  (`relationship_type`, else the value's words; a marriage is a couple) gives the
  direction. A grandparent, godparent, step-, in-law, witness or informant role, and
  a sibling, give none. A couple event each spouse carries on their own side, each
  linked only to that spouse, joins the two only when exactly two parties of the
  record carry a couple event (counting every party, linked or not), each party's
  events are linked to one person, and each event names the other side
  (`structured_value.related_person_role` is the other party's role) or, naming no
  related role, agrees with the other side's event on date and place (both
  present). An obituary's own marriage beside a daughter's, or two couples on one
  census, joins no one. Within one record, the spouse of a child's stated parent is that child's
  parent only by implication (`implied: true`), and two stated parents of one child
  with no stated marriage between them are co-parents (`viewOnly: true`): shown,
  never written as a Couple (Decision 17). A stated row outranks the same pair
  implied or view-only.
- **Hidden (Decision 19).** A row whose every assertion rests only on a
  `speculative` link, or on a persona a denied identity claim covers (`record_id`,
  the engine's party key and the person, as the claim rules key it), is left out.
  A relationship row also rests on its related party: a denied tie of that person
  to the party `related_person_role` names (or, with none named, to any other party
  of the record) hides it. A row read from two stated pairs (implied, view-only, or
  a couple from each spouse's side) is hidden when either pair is.
  The module's `includeHidden` option keeps such rows with `hidden: "speculative"`
  or `"denied"`; `project_context` does not pass it.
- `withoutRecord(research, tree, recordId, opts?)` rebuilds the view with that
  record's assertions taken out, so no value, label or verdict computed from it
  survives (a date one of its assertions filled, an `implied` label it removed), for
  a reader that must not count a record as evidence about itself (Decision 14).

`dev/replay-evidence-view.ts` replays the view over the e2e runs Stage 2 names and
reports how many minted facts and person-evidence agent edges it reproduces, each
miss with its reason, and every child whose view shows a qualifying parent beside a
different tree parent.

## 3. Decisions recorded

- **A projection, not a query language.** The shape is stable so an agent
  prompt can say "check `persons[].parentIds`"; the only selector is `include`,
  a **closed list** of the larger lists to return (values `"persons"`,
  `"sources"`, `"status"`, `"historicalContext"` and `"view"`), not open-ended field selection. A list rather
  than `includeX` booleans because the conclusion-tree work adds `"status"` and
  `"view"` to the same list (lead, 2026-11-09). Several readers consume the tool
  (the research skill, question-selection, hypothesis-tracking,
  proof-conclusion, the viewer), and the per-object status list is too large to
  send to every one of them by default, so `"status"` and `"view"` are returned
  only when named. *Rejected:* jq-style path parameters (open-ended context cost,
  un-promptable). **`"persons"` and `"sources"` are returned whether or not
  `include` is passed** — the parameter is accepted and validated only for
  them, and an unknown value is refused (`ok:false`); the default then narrows
  persons to the subjects' one-hop family and drops `sources` from the default
  in a later stage.
- **No assertion bodies.** Per-assertion detail (values, classifications) is
  deliberately excluded — it is exactly the growing payload the diet
  removes. Refinement flows get the specific `a_` ids from the delegating
  caller, who holds file access. **One exception (2026-11-09):** `waitingPages[].index`
  lists the id, role, fact type and value of a waiting page's own record. It is
  bounded (one record per page, present only while a page waits), carries no
  classification, and record-structurer has no other way to reach those ids — a
  relay through the spawn prompt is a model copying ids nothing checks.
- **camelCase output.** This is an MCP wire surface. The snake_case source
  fields (`gedcomx_source_description_id`, `record_id`) are renamed at the
  boundary like every other tool.

### Status-answering clause

The tool's `description` opens with an instruction that reaches the main
thread on every plane (the tool is `ALWAYS_LOAD` in `src/tool-schemas.ts`, and
the unit harness serves the compiled production description in
`eval/harness/harness/mock_mcp.py`; in the 2026-10-12 harness runs the schema
was still deferred and arrived through ToolSearch, description included):

> When the user asks where the project stands ("where are we?", "summarize
> progress", "what have we found?") or reopens a project, call this and answer
> from it in exactly ONE plain-language paragraph and nothing else: the
> objective, what is established, what is open or waiting on the researcher,
> and the next step, stated rather than asked, as the paragraph's last
> sentence. This shape overrides narrationGuidance for this answer. No lead-in
> line ("Here's where things stand:"), no line breaks, headings, tables, lists
> or bold, no closing question, and no identifiers, file names, tool names or
> field names: say "the conclusion" or "the parentage question", never q_001
> or ps_001.
> nextStep values name ids and agents; restate them in plain words. Do not
> read the project files and do not delegate.

It leads the description rather than closing it. Measured on `ut_research_025`
(2026-10-12, scratch runs, not committed): appended after the field list, the clause was ignored — the reply
was headings, a table and raw ids. Moved to the front it held in 2 of 3 runs,
the third quoting `ps_001`. With the worked examples, 3 of 3 scratch runs and
0 of 1 in the full suite; with the `nextStep` sentence added, 4 of 5. Every
miss quoted `ps_001`, which `questionStatuses[].nextStep` hands over verbatim
("gps-mentor (proof-critique) — ps_001").

Once `narrationGuidance` came back in the same result, the house
guidance's "what was found, in one paragraph, and what happens next in one
sentence" competed with the one-paragraph rule: on 2026-10-30 (Windows, scratch
runs) 10 of 17 replies put "The immediate next step is …" on a line of its own,
and the clause's own example "the proof summary" put a word the house guidance
bans into the reply. Naming the next step as the paragraph's last sentence,
saying this shape overrides `narrationGuidance`, and giving "the conclusion" as
the example: 10 of 10 single-paragraph replies, 9 of 10 passing the judge.

The shape half is checked too: the validator fails a reply with more than one
paragraph, a heading, list or table line, bold, or a closing question. Before
that check existed, both committed full-suite replies passed while breaking it
(2026-10-15) — a "Here's where things stand:" lead-in, four and seven
paragraphs, bold names and a closing offer — and the wording above was
tightened to name each of those.

**Decided (lead, 2026-10-06):** delete the `project-status` agent; a status
request is answered by the main thread in one plain paragraph from
`project_context`. Rests on four facts: a live Cowork session (2026-10-02)
confirmed the main-thread read matched the agent's report and caught two
defects the agent missed; the agent's detailed summary never reached the user
through the relay (`ut_project_status_010`, a test deleted with the agent; its run logs remain in git history); `project_context` already returns
objective, per-question state and next step, open conflicts, persons, sources
and `awaitingUser`; and writer tools already refuse dangling ids
(`validator.ts`), covering the broken-foreign-key half of the agent's job.
Supersedes "PS return: A" (2026-09-24). Knowingly dropped: the agent's
stale-plan detection — replaced only once phase 2 of
`docs/plan/research-as-a-job-later.md` lands.

**Decided (review-ready, 2026-10-06):** the clause goes in the tool's
description, not in a router skill description. Making a router description
claim status would start a full research run on "where are we?"; the tool
description reaches the main thread on every plane and leaves routers
untouched.

## 4. Errors / edge cases

| Condition | Behavior |
|-----------|----------|
| `projectPath` is a real directory holding **neither** project file | `{ ok: false, reason: "no_project", errors, boundedRequest, buildId }` — the user is not in a research project, so this is an answer rather than a failure and is **not** marked `isError`. `errors[0]` is `project_context`'s own text (not shared with other tools): it ends with "While no project exists yet, a request about a named FamilySearch person starts a project first, through the research skill." One of the two reads that owed this. See the write-boundary invariants in `guardrail-enforcement-spec.md` |
| Exactly one of `research.json` / `tree.gedcomx.json` present, or either invalid JSON — a *broken* project | `{ ok: false, errors, buildId }`, loud |
| `include` is not an array, or names a value outside `"persons"`, `"sources"`, `"status"`, `"historicalContext"` and `"view"` | `{ ok: false, errors, buildId }`, loud. Checked before either file is read, so it is refused even where the folder holds no project |
| `personIds` is not an array of strings, or `include` does not name `"view"` | `{ ok: false, errors, buildId }`, loud, before either file is read |
| empty project (no questions/persons/sources) | `ok: true`, with those keys left out |
| question with a >140-char text | truncated to 139 chars + `…` |
| person with no names / no preferred flag | `name` falls back to the first names entry, else absent |
| assertions whose `source_id` matches no source | ignored (the validator reports dangling refs, not this tool) |

## 5. Test plan (vitest)

- **populated project** — projection correctness: open-vs-resolved question
  filtering; preferred-name rendering; per-source `recordIds` (distinct, verbatim)
  and `assertionCount`; `projectStatus` echoed.
- **empty project** — the empty lists left out, `ok: true`.
- **shape** — a project where every field has a value carries every documented
  key at every level; a project whose rows hold nothing carries no `null`, `""`
  or `[]` anywhere except a null `nextStep` and the `sectionCounts` values;
  neither carries `sourceRefs` or `pagesRead`.
- **`sectionCounts`** — for every section, equal to the unfiltered
  `research_query` `count`; `unregisteredDisagreementCount` equal to that
  query's `conflicts` `unregisteredDisagreements` length, including on a project
  where `conflicts` counts 0 and one disagreement is unregistered; an absent
  optional section counts 0; an absent required section, or one that is not an
  array, is `null` and `research_query` refuses it.
- **truncation** — a 200-char question comes back at 140 chars ending in `…`;
  a 140-char question is untouched.
- **missing file** — `{ ok: false, errors }`, when the folder holds the other
  half of a project.
- **not a project at all** — `{ ok: false, reason: "no_project", errors }`, and
  no `isError`.
- **`include`** — omitted, each value, both and `[]` give byte-identical answers on
  a project with a person outside the subjects' one-hop family; an unknown value or
  a non-array is refused with `{ ok: false, errors, buildId }` and no `reason`, also
  on a folder with no project files; through the server, `include` is not refused as
  an unknown parameter.
- **`view`** — the default projection carries no `view`; `include: ["view"]` with
  `personIds` returns only rows about those persons. The view's own cases are in
  `tests/utils/evidence-view.test.ts`.
- **`awaitingUser`** — lists an open partial hand-off with its plan item and
  timestamp; drops it once a later entry for the same URL carries the capture,
  and when a later `error` entry records that the user could not access the site;
  a re-sent link (a later `partial`) opens its own row and closes none; an
  autonomous deferral (`negative`, no capture) never lists;
  a capture on a different URL closes nothing; an earlier capture does not
  close a later hand-off; a `positive` entry with `capture_received: false`
  never lists; a non-`external_site` entry never lists.
- **uploads and the link** — `X` and `X.txt` list once with `hasText: true`, a lone
  `notes.txt` lists as an upload; newest first, ties by name (seeded with `fs`,
  so `make engine-test-pg` runs it on Postgres/S3); no uploads → key absent.
  With a project-id store: `uploadUrl` with both settings, none while uploads are
  off or unset, none without `webPublicUrl` or without a store id, and never a
  `projectUrl`; a failing listing omits `uploads` and still answers.
  `signInUrl`: present on a 401, absent on a 200, a 503 and a failed request, and
  no FamilySearch request for the worker or with no `webPublicUrl`
  (`tests/tools/project-context.test.ts`); `tests/http/http-server.test.ts` 3b
  drives it through the door, with `auth_status` beside it.
  `tests/http/http-server.test.ts` 2d drives the link, with both settings on,
  through `startHttpServer`'s `baseConfig`.
- **`exhaustedImageGroups`** — a film at 20 distinct images lists with the plan
  items of its `image_search` entries, across sub-volumes of the film, and not those
  of a `fulltext_search` entry on it; 19 images plus a re-read does not list; a torn
  log line is skipped; a spent film with no `image_search` entry lists with no
  `planItemIds`; an empty project leaves the key out; a `completed` or `skipped` item,
  and an item on a `superseded` plan, drop off while `planned` and `in_progress`
  items on the active plan stay.

## 6. Consumers / wiring

Standard MCP tool: `src/tools/project-context.ts`, schema in
`allToolSchemas` (`src/tool-schemas.ts`), dispatch in `src/index.ts`, name in
`manifest.json` (packaging drift test enforces parity). Registered as a
**live tool** in the eval harness (`eval/harness/harness/mock_mcp.py`
`LIVE_TOOLS`) with a real input-schema mirror — it is a deterministic
function of workspace state, so a fixture cannot honestly answer it.

Consumers: built for the `record-extractor` agent (since retired), whose one
call per invocation replaced its up-front file reads. It is now read by the
`citation`, `gps-mentor`, `proof-conclusion`, `question-selection` and
`research-exhaustiveness` agents and several skills. New agents should reuse
this projection rather than re-reading project files.
