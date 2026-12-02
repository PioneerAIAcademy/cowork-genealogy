# `project_exists` — whether a folder holds a research project — Spec

> **Status:** Built. init-project's guard.

```
project_exists({ projectPath }) -> { ok: true, projectExists, buildId } | { ok: false, errors, buildId }   (read-only)
```

---

## 1. Why this exists

init-project must stop, make no other call and hand back to question-selection when
its folder already holds a project. Its guard used to be `project_context`, whose
answer carries the project's objective, subject, open questions and next steps. On
Haiku 5.5 at low effort the agent described that status instead of handing back:
`ut_init_project_009` failed in every run that read the full answer (3 of 3 at
baseline; 17 of 17 across two ten-run measurements). Wording the rule more strongly
in the agent body did not move it (2 of 10, then 1 of 10 passing). An optional
`existsOnly` argument on `project_context` passed whenever the agent sent it, but
Haiku sent it in 3 of 20 runs. A tool that takes only `projectPath` and answers only
yes or no gives the agent nothing to describe and no argument to forget.

## 2. The tool

```typescript
project_exists({ projectPath: string })
```

Read-only on every backend. It classifies `projectPath` through the active
`ProjectStore` (`classifyProjectPath`, `src/utils/project-io.ts`):

| Folder | Answer |
|---|---|
| Holds `research.json` and `tree.gedcomx.json` | `{ ok: true, projectExists: true, buildId }` |
| Holds only one of them (a broken project) | `{ ok: true, projectExists: true, buildId }`: nothing may be created over it |
| Exists and holds neither | `{ ok: true, projectExists: false, buildId }` |
| Does not exist yet | `{ ok: true, projectExists: false, buildId }` |
| `projectPath` missing or blank | `{ ok: false, errors: ["projectPath is required"], buildId }` |
| The store throws | `{ ok: false, errors: [<message>], buildId }` |

The answer never carries anything read from the project. `buildId` is the engine
build, as on `project_context`.

It is in `PROJECT_EXEMPT_TOOLS` (`src/utils/project-gate.ts`): it must answer on a
folder with no project, which the gate would otherwise refuse. It is dispatched as
plain JSON, not through `writerToolResult`: an `ok: false` here is a bad argument,
and `projectExists: false` is an answer.

## 3. Callers

- `init-project`'s guard clause, its first call.
- The plugin hook lists it in `MAIN_THREAD_OK`: the main thread may call it, since it
  writes nothing and says nothing about the project.

`project_context` is unchanged; init-project no longer holds it (§6).

## 4. Eval harness

A live tool in the unit harness (`LIVE_TOOLS` in `eval/harness/harness/instrument.py`,
`_COMPILED_TOOLS` in `mock_mcp.py`): the compiled tool runs against the test's
workspace. The `project-context-guard` test tag admits one leading `project_exists`
call on a hand-back test (`test_hand_back_names_its_owner`), and no longer a
`project_context` one.

## 5. Tests

`packages/engine/mcp-server/tests/tools/project-exists.test.ts`: each row of §2's
table, dispatch through the server past the project gate, and the one-parameter
schema. `dev/smoke-calls.ts` calls it on the smoke project (true) and on a missing
folder (false).

## 6. init-project holds no `project_context`

With `project_exists` as its guard, Haiku still failed `ut_init_project_009` in 6 of 10
runs: in 5 it called `project_exists`, saw the project, then fetched the status with
`project_context` to answer the delegation; in 1 it called `project_context` first.
With `project_context` removed from init-project's `tools:`, 10 of 10 passed. Its one
other use, checking a non-subject relative's parent or spouse slot before a stub, now
reads `gender`, `parentIds` and `spouseIds` off `project_create`'s summary `relatives`
(`project-create-tool-spec.md`).
