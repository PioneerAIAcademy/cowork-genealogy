# The old server

Main is the lite MCP server: 41 stateless tools and no plugin. The old research stack (the
project tools, the writer tools, the plugin's agents, skills and hooks) lives only at the git tag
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

Five runtime files the hosted alpha, the worker and the old e2e path still load were moved, byte
for byte, to `packages/engine/old-stack-runtime/`; they go with that code.
