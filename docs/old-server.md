# The old server

Main is the lite MCP server: tools that keep no state but the researcher's own `AI Research` tree on FamilySearch, and a skills-only plugin. The old research stack (the
project tools, the writer tools, the plugin's agents and hooks, and the old plugin's skills) lives only at the git tag
`old-server`. An experiment that brings old logic back copies it from there.

The tag points at `be7de3a93`, the last commit on `main` before the old stack was removed. It
holds every old-stack change, including the ones that merged after the tag was first pushed.

Read a file:

```bash
git fetch --force origin tag old-server
git show old-server:packages/engine/mcp-server/src/tools/research-append.ts
```

`--force` updates a copy of the tag fetched before 2026-12-07, when it pointed at `fbcacea44`.

The attached-births code was deleted before `be7de3a93`, so it is only at `fbcacea44`:
`src/utils/attached-births.ts`, `dev/measure-attached-birth-conflicts.ts` and
`dev/measure-attached-birth-proofs.ts` under `packages/engine/mcp-server/`.

Old-stack code that the removal moved into new files on `main` is not at the tag. Cite it by
the commit just before the PR that deletes it.

The unit eval harness's fixtures were deleted by #4984: the project-state scenarios,
`24159a108:eval/fixtures/scenarios/`, and the recorded tool responses,
`24159a108:eval/fixtures/mcp/`. `24159a108` is the last commit on `main` before that deletion;
three scenario files changed after the tag. The unit tests that used them are at
`old-server:eval/tests/unit/`.

## Capabilities

The e2e run logs below are committed on `main`; each one called the tool or agent named in its
row.

| Capability | Files | Committed e2e runs |
|---|---|---|
| Project creation and the project gate | `old-server:packages/engine/mcp-server/src/tools/project-create.ts`, `old-server:packages/engine/mcp-server/src/tools/project-list.ts`, `old-server:packages/engine/mcp-server/src/tools/project-exists.ts`, `old-server:packages/engine/mcp-server/src/utils/project-gate.ts`, `old-server:packages/engine/plugin/agents/init-project.md` | `eval/runlogs/e2e/hannah-earnest-children/run-2026-12-02_20-00-46.json`, `eval/runlogs/e2e/nancy-davis-marriage/run-2026-12-02_12-08-21.json` |
| Project reads (context, research query, tree query, staged results) | `old-server:packages/engine/mcp-server/src/tools/project-context.ts`, `old-server:packages/engine/mcp-server/src/tools/research-query.ts`, `old-server:packages/engine/mcp-server/src/tools/tree-query.ts`, `old-server:packages/engine/mcp-server/src/tools/sidecar-read.ts` | `eval/runlogs/e2e/william-mcallister-son/run-2026-12-02_08-58-33.json`, `eval/runlogs/e2e/joao-sousa-death/run-2026-12-01_10-09-41.json` |
| Tree gaps (gap questions from the project tree) | `old-server:packages/engine/mcp-server/src/utils/tree-gap-detect.ts`, `old-server:packages/engine/mcp-server/src/utils/tree-gap-question.ts`, `old-server:packages/engine/plugin/agents/question-selection.md`, `old-server:packages/engine/plugin/agents/tree-survey.md` | `eval/runlogs/e2e/hannah-earnest-children/run-2026-12-02_20-00-46.json`, `eval/runlogs/e2e/nancy-davis-marriage/run-2026-12-02_12-08-21.json` |
| Fact checks (`person_warnings` rules over the project tree) | `old-server:packages/engine/mcp-server/src/tools/person-warnings.ts`, `old-server:packages/engine/plugin/agents/check-warnings.md` | `eval/runlogs/e2e/twohig-children-1857/run-2026-12-02_00-47-42.json`, `eval/runlogs/e2e/pedro-chaves-spouse/run-2026-09-09_17-01-02.json` |
| Search ranking (`rank_search_matches`) | `old-server:packages/engine/mcp-server/src/tools/rank-search-matches.ts`, `old-server:packages/engine/plugin/agents/evaluate-search-results.md` | `eval/runlogs/e2e/joao-sousa-death/run-2026-12-01_10-09-41.json`, `eval/runlogs/e2e/marie-badoux-daughter/run-2026-12-01_08-36-37.json`, `eval/runlogs/e2e/matilde-cavagnaro-spouse/run-2026-12-01_08-30-49.json` |
| The namesake cap | `old-server:packages/engine/mcp-server/src/tools/research-append.ts`, `old-server:packages/engine/mcp-server/src/tools/materialize-facts.ts`, `old-server:packages/engine/mcp-server/src/utils/relatives.ts` | `eval/runlogs/e2e/jimmie-jewel-neal/run-2026-12-01_17-33-20.json`, `eval/runlogs/e2e/twohig-children-1857/run-2026-12-02_00-47-42.json` |
| Record extraction | `old-server:packages/engine/mcp-server/src/tools/extraction-append.ts`, `old-server:packages/engine/mcp-server/src/utils/record-extract.ts`, `old-server:packages/engine/plugin/agents/record-structurer.md` | `eval/runlogs/e2e/matilde-cavagnaro-spouse/run-2026-12-01_08-30-49.json`, `eval/runlogs/e2e/ferber-death/run-2026-11-30_20-53-48.json`, `eval/runlogs/e2e/kenneth-quass-death/run-2026-11-26_14-07-05.json` |
| Research writes (sections, research log, evaluations, schema check) | `old-server:packages/engine/mcp-server/src/tools/research-append.ts`, `old-server:packages/engine/mcp-server/src/tools/research-log-append.ts`, `old-server:packages/engine/mcp-server/src/tools/evaluation-append.ts`, `old-server:packages/engine/mcp-server/src/tools/validate-research-schema.ts` | `eval/runlogs/e2e/nancy-davis-marriage/run-2026-12-02_12-08-21.json`, `eval/runlogs/e2e/kenneth-quass-death/run-2026-11-24_17-28-11.json` |
| Proof conclusions and the GPS mentor | `old-server:packages/engine/plugin/agents/proof-conclusion.md`, `old-server:packages/engine/plugin/agents/gps-mentor.md`, `old-server:packages/engine/mcp-server/src/utils/question-state.ts` | `eval/runlogs/e2e/hannah-earnest-children/run-2026-12-02_20-00-46.json`, `eval/runlogs/e2e/cruz-corona-ancestry/run-2026-10-05_16-58-04.json` |
| Conflict resolution | `old-server:packages/engine/plugin/agents/conflict-resolution.md`, `old-server:packages/engine/mcp-server/src/utils/page-disputes.ts` | `eval/runlogs/e2e/joao-sousa-death/run-2026-12-01_10-09-41.json`, `eval/runlogs/e2e/matilde-cavagnaro-spouse/run-2026-12-01_08-30-49.json` |
| Timelines | `old-server:packages/engine/mcp-server/src/tools/timeline-build.ts`, `old-server:packages/engine/plugin/agents/timeline.md` | `eval/runlogs/e2e/hannah-earnest-children/run-2026-12-02_20-00-46.json`, `eval/runlogs/e2e/william-mcallister-son/run-2026-12-02_08-58-33.json` |
| Tree edits and merges | `old-server:packages/engine/mcp-server/src/tools/tree-edit.ts`, `old-server:packages/engine/mcp-server/src/tools/tree-correct.ts`, `old-server:packages/engine/mcp-server/src/tools/tree-forget.ts`, `old-server:packages/engine/mcp-server/src/tools/merge-tree-persons.ts`, `old-server:packages/engine/mcp-server/src/tools/merge-warnings.ts`, `old-server:packages/engine/plugin/skills/forget-and-rederive/SKILL.md` | `eval/runlogs/e2e/ignacio-alvarado-daughter/run-2026-11-30_21-01-45.json`, `eval/runlogs/e2e/cruz-corona-ancestry/run-2026-09-28_17-18-07.json`, `eval/runlogs/e2e/spriggs-parents-1898/run-2026-11-17_09-49-27.json` |
| Source screening (project mode) | `old-server:packages/engine/mcp-server/src/tools/source-screen.ts` | No committed e2e run. |
| Locality guides | `old-server:packages/engine/plugin/agents/locality-guide.md`, `old-server:packages/engine/mcp-server/src/tools/locality-survey.ts` | `eval/runlogs/e2e/hannah-earnest-children/run-2026-12-02_20-00-46.json`, `eval/runlogs/e2e/nancy-davis-marriage/run-2026-12-02_12-08-21.json` |
| The research router and the plugin hook guardrails | `old-server:packages/engine/plugin/skills/research/SKILL.md`, `old-server:packages/engine/plugin/hooks/hooks.json`, `old-server:packages/engine/plugin/hooks/guard_project_files.py`, `old-server:packages/engine/plugin/hooks/step_boundary.py`, `old-server:packages/engine/plugin/hooks/no_project_route.py` | `eval/runlogs/e2e/hannah-earnest-children/run-2026-12-02_20-00-46.json`, `eval/runlogs/e2e/william-mcallister-son/run-2026-12-02_08-58-33.json` |
| Connector view tools (the project viewer over HTTP) | `old-server:packages/engine/mcp-server/src/tools/project-view.ts` | No committed e2e run. |

Five runtime files the hosted alpha, the worker and the old e2e path loaded were moved, byte for
byte, to `24159a108:packages/engine/old-stack-runtime/`, which was later deleted with that code.

## Deleted from `src/` by #5163

#5163 deleted the 47 `packages/engine/mcp-server/src/` modules that neither entrypoint imported,
and cut from kept files the exports only those modules used. Each is cited at
`1e7a0f4dccfb081861d893253e934bf0dcee8077`, the commit before the PR:

```bash
git show 1e7a0f4dc:packages/engine/mcp-server/src/validation/validator.ts
```

| Module | What it did |
|---|---|
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/research-log-write.ts` | `research_log_append`'s write: one `log[]` entry, and its `results/<log_id>.json` sidecar finalized from a staged search. |
| `1e7a0f4dc:packages/engine/mcp-server/src/validation/validator.ts` | The project validator for `research.json` and `tree.gedcomx.json`: shapes, enums, id prefixes, cross-file references and sidecars. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/search-ranking.ts` | `record_search`'s match-score ranking against a tree subject, and its no-match advice. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/results-staging.ts` | Search-result staging: a search's payload under `results/.staging/`, the handle it returned, and the read and finalize of that file. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/question-state.ts` | Each question's state and the next step it waits on, derived from `research.json` (`project_context`'s `nextStep`). |
| `1e7a0f4dc:packages/engine/mcp-server/src/validation/claim-rules.ts` | The proof-summary claim rules `research_append` checked (issue #3032 Stage 1b). |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/plan-item-plausibility.ts` | Flags on a planned search that is unlikely to be usable. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/marriage-jurisdictions.ts` | Candidate jurisdictions for a marriage search, from the tree. |
| `1e7a0f4dc:packages/engine/mcp-server/src/validation/tree-sanitize.ts` | Read-time healing of legacy `tree.gedcomx.json` shapes. Moved, not deleted: now `packages/engine/mcp-server/dev/tree-sanitize.ts`, for `dev/source-screen.ts`. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/match-scores.ts` | The `same_person` attestation: the scores the tool computed, kept under `results/.scores/`. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/birth-places.ts` | The birth-place helpers of `research_append`'s core-identifier gate. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/search-delegations.ts` | The search agents' delegations, written out for the router. |
| `1e7a0f4dc:packages/engine/mcp-server/src/validation/person-id-refs.ts` | Which `research.json` fields hold tree person ids: the validator's dangling-id check and `merge_tree_persons`' re-key. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/deed-formula.ts` | A land or probate document's role labels, checked against the transcription's own formula. |
| `1e7a0f4dc:packages/engine/mcp-server/src/validation/introduced-errors.ts` | Block a writer only on the validation errors its own call introduced (#1572). |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/settled-birth-disputes.ts` | Which of a record person's birth disputes a settled conflict set aside (`same_person`'s `settledConflicts`). |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/conclusion-status.ts` | Each tree fact's and edge's status, read from proof-summary claims. |
| `1e7a0f4dc:packages/engine/mcp-server/src/validation/merge-claim-warnings.ts` | The claim warnings a merge introduced, for the gate to ask the caller to justify. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/unanchored-persons.ts` | Minted persons no edge connects to an imported one, removed when a project's last question resolved. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/unlinked-parties.ts` | `research_query`'s `unlinkedParties`: two-party assertions linked to only one of the people they name. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/owed-findings.ts` | What a project still owed before its answer was complete (`project_context.owedFindings`). |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/import-baseline.ts` | Which tree objects were imports the project started with. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/objective-target.ts` | The record the objective asks for, leading the plan (#2030). |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/waiting-pages.ts` | Held records whose page was read but not kept. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/assertion-retirement.ts` | What stops a re-extraction from retiring a record's assertions (#3678). |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/in-project.ts` | Whether a FamilySearch record is already a project source (`inProject`, #4815). |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/primary-claim.ts` | A tree fact's `primary` flag following its covering claim. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/question-stop.ts` | A question's stop decision, read across the #2539 rename. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/completion-close.ts` | The closing sentence or completing call a `research_append` success returned. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/registration-level.ts` | A locality's `registration_start[].level`, read into the closed list. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/page-disputes.ts` | Where a record's own page reads its index differently (#4286). |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/rejected-links.ts` | Recorded rejections, and the refusal they bought. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/review-ranking.ts` | Person-links ordered for review. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/log-assertion-count.ts` | How many live assertions each log entry led to (#1157). |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/awaiting-hand-offs.ts` | External-site hand-offs still waiting on the researcher (`project_context.awaitingUser`). |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/historical-context-spawn.ts` | The historical-context delegation, written out for the router. |
| `1e7a0f4dc:packages/engine/mcp-server/src/validation/rule-modes.ts` | The warn-or-refuse mode of each staged rule. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/locality-record-types.ts` | Which of a locality's collections each `record_types` row covers. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/step-spawn.ts` | A question's next agent step, written out as the spawn the router sends. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/search-due.ts` | Which plan items were due for a search. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/tool-hint-messages.ts` | Refusal wording shared by a writer's handler and the unknown-argument guard. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/collection-catalog.ts` | FamilySearch's collection catalog as a writer read it before its lock. |
| `1e7a0f4dc:packages/engine/mcp-server/src/types/timeline-build.ts` | `timeline_build`'s I/O types. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/upload-read-plan.ts` | How a caller reads each uploaded file (`project_context.uploads`). |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/starting-tree.ts` | The write-once `starting-tree.gedcomx.json` baseline. |
| `1e7a0f4dc:packages/engine/mcp-server/src/types/merge-warnings.ts` | `merge_warnings`' types. |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/tool-logged-read.ts` | A log entry `image_transcribe` wrote for its own page read. |

The exports cut from files that stay, by file:

| File | Exports cut |
|---|---|
| `1e7a0f4dc:packages/engine/mcp-server/src/data/census-table.ts` | `countryHasRows`, `isCoveredPlace`, `rowCovers`, `rowsForInterval` |
| `1e7a0f4dc:packages/engine/mcp-server/src/tool-result.ts` | `carryFault` |
| `1e7a0f4dc:packages/engine/mcp-server/src/types/locality-survey.ts` | `SurveyPart` |
| `1e7a0f4dc:packages/engine/mcp-server/src/types/materialize-facts.ts` | `MaterializeFactsAnyOp`, `MaterializeFactsInput`, `MaterializeFactsNamedPartyOp`, `MaterializeFactsOp`, `MaterializeFactsResult`, `NamedPartyName` |
| `1e7a0f4dc:packages/engine/mcp-server/src/types/rank-search-matches.ts` | `RankSearchMatchesInput` |
| `1e7a0f4dc:packages/engine/mcp-server/src/types/record-read.ts` | `FSRecordResponse` |
| `1e7a0f4dc:packages/engine/mcp-server/src/types/record-search.ts` | `MaritalStatus`, `RecordType`, `Sex` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/assertion-liveness.ts` | `RETRACTED`, `liveAssertions`, `questionAssertions` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/bundled-data.ts` | `viewerPagePath` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/claim-join.ts` | `claimCoversFact`, `claimKind`, `disprovedClaimCovering`, `disprovedClaimsCovering`, `joinDate`, `nearMiss`, `placeTokens`, `sameClaimObject`, `setAsideRival` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/coerce-json-arg.ts` | `JsonParseFailure`, `V8_POSITION_SUFFIX`, `jsonParseFailure` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/collection-scope.ts` | `NationalCollectionCountry`, `isCoreNationalCollection`, `isNationalCollectionTitle`, `localityNationalCountry`, `nationalCollectionScope`, `yearSpan` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/date-comparison.ts` | `compatibleDate`, `compatiblePlace` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/date-constants.ts` | `MONTH_DAY_OFFSETS` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/date-helpers.ts` | `isABeforeB`, `maxDaysDiff`, `minDaysDiff` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/external-collections-store.ts` | `EXTERNAL_COLLECTIONS_FILE`, `ExternalCollectionsDoc`, `StoredCollectionUrls`, `StoredPlace`, `StoredPlaceEntry`, `StoredPlaces`, `loadStoredCollectionUrls`, `loadStoredLinkTexts`, `loadStoredPlaces`, `namesCollection`, `placeIsStored`, `readExternalCollections`, `recordExternalCollections`, `siteLinkTexts`, `storeFault`, `storedCollectionKeys` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/fact-helpers.ts` | `earliestDayOfChildFacts`, `sameFactValue` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/fulltext-searchable.ts` | `fulltextSearchableLoader` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/image-tokens.ts` | `IMAGE_REF_PATTERN` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/locality-guide-sections.ts` | `GUIDE_SECTION_MAX_CHARS`, `mergeGuideSection` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/memories.ts` | `fetchStoryText`, `isTranscribable` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/merge-gedcomx.ts` | `dedupSourceRefs`, `mergeGedcomx`, `namesEquivalent`, `relationshipKey`, `relationshipMatches` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/mob.ts` | `DIVORCELIKE_FACT_TYPES` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/name-helpers.ts` | `preferredDisplayName` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/person-read-tree.ts` | `divisionMismatchesOf`, `factsOf`, `unresolvedPlacesOf` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/persona-copy.ts` | `warningsIfLinked` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/place-resolver.ts` | `FamilySearchPlace`, `FirstPlaceStatus`, `FirstPlaceVerdict`, `checkFirstPlace`, `countryContradiction`, `countryOfPlace`, `endsWithItsJurisdiction`, `familySearchPlace`, `samePlace`, `textNamesPlace` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/place-verdict.ts` | `fitsText`, `judgeSupplied`, `keptSupplied` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/record-extract.ts` | `EXTRACTED_SOURCE_CLASSIFICATION`, `TRAILING_DOUBT`, `calendarFlags`, `classifyReading`, `summarizeExtraction` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/record-persona.ts` | `NAMES_SECOND_PERSON_KEYS`, `RECORD_PERSONA_SKIP_TYPES`, `RecordPersonaGroup`, `assertionTreeFactType`, `isTwoParty`, `materializesToPersonFact`, `personaRolesById`, `projectRecordPersonas`, `projectedRecordDocument`, `projectsToRecordPersonaFact`, `recordPartyKeyer`, `sameRecord` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/relationship-category.ts` | `subjectRoleInValue` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/relatives.ts` | `PLACEHOLDER_GIVEN`, `hasRealGivenName`, `isRealGivenName` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/share-budget.ts` | `fillWholeFirst` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/source-ref-resolver.ts` | `RELATIONSHIP_ESTABLISHING_TYPES`, `isRelationshipEstablishing` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/staged-compaction.ts` | `SLIM_ROW_KEYS`, `annotateResultsWithRanking` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/structured-document.ts` | `DOCUMENT_FORMS`, `DOCUMENT_RECORD_TYPES`, `DocumentFact`, `DocumentForm`, `DocumentName`, `DocumentPerson`, `StructuredDocument`, `documentToExtract`, `isSpouseRelation`, `landRoles`, `landSides`, `partyName`, `probateDecedentId`, `probateDecedentOrDefault`, `validateStructuredDocument` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/tree-person.ts` | `ATTACHMENT_LINK_RATIONALE`, `DERIVED_ENTRY_LINK_PREFIX`, `countsForLinkedRung`, `countsForProofGate`, `derivedEntryLinkRationale`, `isAttachmentLink`, `isDerivedEntryLink` |
| `1e7a0f4dc:packages/engine/mcp-server/src/utils/volume-rollup.ts` | `FULLTEXT_BATCH` |
| `1e7a0f4dc:packages/engine/mcp-server/src/validation/introduced-warnings.ts` | `CompetingParentage`, `competingParentage`, `findCompetingParentage`, `parentChildKey`, `staleJustifications` |
| `1e7a0f4dc:packages/engine/mcp-server/src/validation/types.ts` | `ValidationReport`, `ValidationResult`, `ValidationWarning`, `addError`, `addWarning`, `createReport`, `isObject`, `isValid` |

## Docs deleted from main by #5166

#5166 deleted the docs that described the old stack: the plugin, its agents and hooks,
`research.json`, the hosted alpha and the FamilySearch worker. That covers the `deep-dives` and
`diagnoses` folders under `docs/`, a captured session under `old-server:docs/captures/`, 21 specs, nine ADRs, most plans and
the guides and reports about the old stack. Each is cited at
`7cb1d04698bedb7e8ce5fabae22bd9be994b8ff7`, the commit before the PR:

```bash
git show 7cb1d0469:docs/specs/guardrail-enforcement-spec.md
git ls-tree -r --name-only 7cb1d0469 -- docs/deep-dives
```

### Earlier agents' specs and deep dives

A skill author reads these. The middle column is the skill whose row in
`docs/comparison-testing-guide.md`'s "Earlier agents to read" column names the agent; "none" is an
agent that column does not name. The column's other agents (`research-exhaustiveness`,
`search-full-text`, `search-familysearch-wiki`, `source-evaluation`) had no spec or deep dive here.

| Earlier agent | Comparison-guide skill | Deleted docs |
|---|---|---|
| `search-records` | `search-records` | `7cb1d0469:docs/deep-dives/search-records-findings-2026-08-28.md`, `7cb1d0469:docs/deep-dives/search-records-prohibition-list.md`, `7cb1d0469:docs/deep-dives/search-records-reference-routing.md` |
| `research-plan` | `search-records` | `7cb1d0469:docs/specs/research-plan-agent-spec.md`, `7cb1d0469:docs/deep-dives/research-plan-findings-2026-08-24.md`, `7cb1d0469:docs/deep-dives/research-plan-prohibition-list.md` |
| `where-else-to-search` | `search-records` | `7cb1d0469:docs/specs/where-else-to-search-agent-spec.md` |
| `search-images` | `search-images` | `7cb1d0469:docs/deep-dives/search-images-findings-2026-08-20.md`, `7cb1d0469:docs/deep-dives/search-images-prohibition-list.md` |
| `locality-guide` | `survey-the-place` | `7cb1d0469:docs/specs/locality-guide-agent-spec.md`, `7cb1d0469:docs/deep-dives/locality-guide-findings-2026-08-25.md`, `7cb1d0469:docs/deep-dives/locality-guide-prohibition-list.md` |
| `person-evidence` | `judge-a-match` | `7cb1d0469:docs/deep-dives/person-evidence-findings-2026-08-24.md`, `7cb1d0469:docs/deep-dives/person-evidence-pairing-experiment-2026-09-01.md`, `7cb1d0469:docs/deep-dives/person-evidence-prohibition-list.md` |
| `evaluate-search-results` | `judge-a-match` | `7cb1d0469:docs/specs/evaluate-search-results-agent-spec.md` |
| `conflict-resolution` | `resolve-conflicts` | `7cb1d0469:docs/deep-dives/conflict-resolution-findings-2026-08-27.md`, `7cb1d0469:docs/deep-dives/conflict-resolution-prohibition-list.md` |
| `translation` | `read-foreign-records` | `7cb1d0469:docs/translation-invocation-audit.md`, `7cb1d0469:docs/translation-vocabulary-recall-probe.md` |
| `convert-dates` | `read-foreign-records` | `7cb1d0469:docs/deep-dives/convert-dates-findings-2026-08-19.md`, `7cb1d0469:docs/deep-dives/convert-dates-prohibition-list.md` |
| `proof-conclusion` | `write-the-conclusion` | `7cb1d0469:docs/deep-dives/proof-conclusion-findings-2026-08-25.md`, `7cb1d0469:docs/deep-dives/proof-conclusion-prohibition-list.md` |
| `citation` | none | `7cb1d0469:docs/deep-dives/citation-findings-2026-08-19.md`, `7cb1d0469:docs/deep-dives/citation-prohibition-list.md` |
| `gps-mentor` | none | `7cb1d0469:docs/specs/gps-mentor-agent-spec.md` |
| `historical-context` | none | `7cb1d0469:docs/deep-dives/historical-context-findings-2026-08-25.md`, `7cb1d0469:docs/deep-dives/historical-context-prohibition-list.md`, `7cb1d0469:docs/historical-context-invocation-audit.md` |
| `hypothesis-tracking` | none | `7cb1d0469:docs/deep-dives/hypothesis-tracking-findings-2026-08-31.md`, `7cb1d0469:docs/deep-dives/hypothesis-tracking-prohibition-list.md` |
| `init-project` | none | `7cb1d0469:docs/deep-dives/init-project-findings-2026-08-20.md`, `7cb1d0469:docs/deep-dives/init-project-prohibition-list.md` |
| `question-selection` | none | `7cb1d0469:docs/deep-dives/question-selection-findings-2026-08-25.md`, `7cb1d0469:docs/deep-dives/question-selection-prohibition-list.md` |
| `record-extraction` | none | `7cb1d0469:docs/deep-dives/record-extraction-findings-2026-08-28.md`, `7cb1d0469:docs/deep-dives/record-extraction-prohibition-list.md`, `7cb1d0469:docs/record-extraction-consolidation-closing-report.md`, `7cb1d0469:docs/record-extraction-judge-audit.md` |
| `record-structurer` | none | `7cb1d0469:docs/specs/record-structurer-agent-spec.md` |
| `search-external-sites` | none | `7cb1d0469:docs/deep-dives/search-external-sites-findings-2026-08-26.md`, `7cb1d0469:docs/deep-dives/search-external-sites-prohibition-list.md` |
| `search-wikipedia` | none | `7cb1d0469:docs/deep-dives/search-wikipedia-findings-2026-08-22.md`, `7cb1d0469:docs/deep-dives/search-wikipedia-prohibition-list.md` |
| `survey-surname` | none | `7cb1d0469:docs/specs/survey-surname-agent-spec.md` |
| `timeline` | none | `7cb1d0469:docs/deep-dives/timeline-findings-2026-08-21.md`, `7cb1d0469:docs/deep-dives/timeline-prohibition-list.md` |
| `validate-schema` | none | `7cb1d0469:docs/deep-dives/validate-schema-findings-2026-08-21.md`, `7cb1d0469:docs/deep-dives/validate-schema-prohibition-list.md` |

### Claims already argued and disproved

Check these before agreeing that a proposal is a good idea.

- ADR-0009, the refutation ledger: `7cb1d0469:docs/adrs/ADR-0009-refuted-agent-design-claims.md`. Claims about
  the agent design that were argued and disproved, kept so they are not re-derived.
- The guardrail-enforcement spec, section 9 "Options set aside": `7cb1d0469:docs/specs/guardrail-enforcement-spec.md`.
  The same record, scoped to guardrails.

### Deleted ADRs

Their numbers stay retired (`docs/adrs/README.md`, rule 1).

| ADR | File |
|---|---|
| ADR-0002: Decompose into MCP tools, skills, and plugin agents by what each needs | `7cb1d0469:docs/adrs/ADR-0002-decompose-into-tools-skills-and-agents.md` |
| ADR-0003: Anchor cross-turn rules structurally rather than in prose | `7cb1d0469:docs/adrs/ADR-0003-anchor-cross-turn-rules-structurally.md` |
| ADR-0004: Spell every MCP tool name under all three server registrations | `7cb1d0469:docs/adrs/ADR-0004-dual-spell-mcp-tool-names-in-agent-frontmatter.md` |
| ADR-0005: Ship the write lockdown as a plugin `PreToolUse` hook | `7cb1d0469:docs/adrs/ADR-0005-ship-the-write-lockdown-as-a-plugin-hook.md` |
| ADR-0006: Restrict capability by tool identity, not by prompt or parameter | `7cb1d0469:docs/adrs/ADR-0006-restrict-capability-by-tool-identity.md` |
| ADR-0008: Sync the schema copies by elimination, automatic generation, or lint | `7cb1d0469:docs/adrs/ADR-0008-sync-schema-copies-eliminate-generate-or-lint.md` |
| ADR-0009: Keep a standing ledger of refuted agent-design claims | `7cb1d0469:docs/adrs/ADR-0009-refuted-agent-design-claims.md` |
| ADR-0010: Record every structural bet in one ledger, and treat only a researched rejection as a bar | `7cb1d0469:docs/adrs/ADR-0010-record-structural-bets-in-a-ledger.md` |
| ADR-0011: Put a guardrail that must hold at the write boundary, not in skill prose | `7cb1d0469:docs/adrs/ADR-0011-put-guardrails-at-the-write-boundary.md` |

### Every other doc deleted here

Every path below is at the same commit: `git show 7cb1d0469:<folder><file>`. The deep dives and
ADRs are in the tables above; every file in the `deep-dives` folder is one of them.

- The top level of `docs/` (34): `alpha-feedback-guide.md`, `alpha-user-guide-cowork.md`, `alpha-user-guide.md`, `contributor-issue-drafts.md`, `contributor-program.md`, `e2e-run-latency-findings.md`, `gps-research-flow.md`, `historical-context-invocation-audit.md`, `lead-themes-2026-09-05.md`, `lead-working-agreement.md`, `mcp-app-host-probe.md`, `onboarding-slides.html`, `per-pr-review-workflow.md`, `person-quality-vs-person-warnings-coverage.md`, `r2-activation-measurement-protocol.md`, `realtime-architecture.md`, `realtime-rearch-status.md`, `record-extraction-consolidation-closing-report.md`, `record-extraction-judge-audit.md`, `record-read-sidecar-scope.md`, `record-search-compaction-scope.md`, `research-as-a-job-decisions.md`, `research-as-a-job-phase2-status.md`, `research-as-a-job-phase2-test-plan.md`, `search-agent-capacity.md`, `skill-authoring-guide.md`, `skill-dataflow.md`, `skill-deep-dive-guide.md`, `skill-lifecycle.md`, `skill-mcp-testing-plan.md`, `skill-to-agent-pair-conversion.md`, `sponsor-status-update.html`, `translation-invocation-audit.md`, `translation-vocabulary-recall-probe.md`.
- `docs/specs/` (21): `completion-halt-spec.md`, `eval-crud-ui-spec.md`, `evaluate-search-results-agent-spec.md`, `feedback-case-spec.md`, `gedcom-export-spec.md`, `gps-mentor-agent-spec.md`, `guardrail-enforcement-spec.md`, `hosted-web-workbench-spec.md`, `locality-guide-agent-spec.md`, `match-merge-workflow-spec.md`, `record-structurer-agent-spec.md`, `research-plan-agent-spec.md`, `research-schema-spec.md`, `research-step-mode-spec.md`, `sandbox-provider-spec.md`, `search-result-staging-spec.md`, `skill-rewrites-for-persistence-tools-spec.md`, `survey-surname-agent-spec.md`, `tree-diff-tool-spec.md`, `validate-project-refactor-spec.md`, `where-else-to-search-agent-spec.md`.
- `docs/plan/` (25): `conclusion-tree-later.md`, `conclusion-tree.md`, `content-advisory-doctrine-plan.md`, `cost-latency-10x.md`, `enforcement-layer-phases.md`, `familysearch-handoff-later.md`, `familysearch-login-plan.md`, `fly-deploy-plan.md`, `image-read-context-policy.md`, `main-thread-residency-reduction.md`, `mcp-app-viewer.md`, `neon-postgres-plan.md`, `prompt-injection-defense-plan.md`, `research-as-a-job-later-REVISED.md`, `research-as-a-job-later.md`, `research-as-a-job-phase2-reading.md`, `research-as-a-job-phase2.md`, `research-as-a-job-phase3-loop.md`, `research-as-a-job-phase4-cold-start.md`, `research-as-a-job-phase5-prose.md`, `research-latency-reduction-plan.md`, `research-performance-2026-07-27.md`, `search-agent-prototype.md`, `single-asks-router-batch.md`, `standard-place-standardization.md`.
- `docs/testing-guides/` (1): `gps-mentor-agent-testing-guide.md`.
- The `diagnoses` folder under `docs/` (3): `wilkins-death-kentucky-headless-run1.md`, `wilkins-death-kentucky-headless-runs2-3.md`, `wilkins-death-kentucky-headless-runs4-10.md`.
- The `2026-09-29-bounded-requests` capture under `old-server:docs/captures/` (4): `README.md`, `feed-ambiguous-and-where-are-we.json`, `feed-leave-it-at-that.json`, `research-leave-it-at-that.json`.
- The repository root (2): `InstallHooks.bat`, `Screenshot 2026-09-25 at 15.03.08.png`.

Four files the issue listed were deleted later, with the tests that read them: `Reinstall.bat`,
`old-server:docs/captures/2026-09-29-mcandrew-children/`, `old-server:docs/plan/familysearch-handoff.md`
and `old-server:docs/search-agent-prototype-report.md`.
