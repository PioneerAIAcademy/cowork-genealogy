# Development

Developer guide for building, testing and extending this repository.

**New here? Start with [docs/task-lifecycle.md](./docs/task-lifecycle.md)**: the process a
developer task goes through from issue to merge (plan, adversarial plan review,
implement, verify, review). This file is the reference it sends you to for individual
recipes.

For how the pieces fit and what a change's blast radius is, see
[docs/architecture.md](./docs/architecture.md). For the rules Claude follows when
editing the code, see [CLAUDE.md](./CLAUDE.md). For end-user installation, see
[README.md](./README.md). For contribution criteria, see
[CONTRIBUTING.md](./CONTRIBUTING.md).

## Build commands

```bash
make install                                                   # Server venv, engine build, git hooks
cd packages/engine/mcp-server && npm install && npm run build  # Build the MCP server alone
make test-all                                                  # Run EVERY offline check (== ./scripts/test.sh)
make engine-test                                               # MCP server tests only (vitest)
cd packages/engine/mcp-server && npx vitest run tests/tools/place-search.test.ts   # One test file
cd packages/engine/mcp-server && npx vitest run -t "test name" # Tests matching a name
make mcpb                                                      # Package the .mcpb extension (→ releases/)
./scripts/verify-mcpb.sh                                       # Verify the packed .mcpb (contents + boots)
make plugin                                                    # Package the skills plugin .zip (→ releases/)
```

Both artifacts land in `releases/`: `genealogy-mcp.mcpb` and `genealogy-plugin.zip`.
`make plugin` says so when the plugin holds no skills.

### On Windows

Without Git Bash or WSL there is no `make`. Native `cmd.exe` wrappers for the developer
targets live in `scripts\windows\`, one file per target:

```
scripts\windows\install.bat     REM == make install
scripts\windows\test-all.bat    REM == make test-all, the pre-PR gate
```

[`scripts/windows/README.md`](./scripts/windows/README.md) lists all of them. Building the
artifacts, signing in to FamilySearch and running lite runs go through the double-click
scripts in `eval\` (`BuildMcpb.bat`, `BuildPlugin.bat`, `Login.bat`, `RunE2E.bat`); see
[eval/README.md](./eval/README.md).

> **Do not clone the repo under a syncing folder** (OneDrive, Dropbox, Google Drive,
> iCloud Drive). The sync client's filesystem hooks conflict with build tools: `uv` fails
> on hardlinks, and transient ENOENT/EINVAL errors appear under `node_modules/`. Clone to
> a plain local path instead (e.g. `C:\src\`).

The wrappers reimplement each recipe rather than shelling out to `make`, so a recipe
change has to be made in both places. `windows-wrappers.test.ts` (under
`make engine-test`) checks that every wrapper names a live target, resolves the repo
root, and calls its siblings and `npm` correctly; it cannot check that the commands still
match. Before editing a wrapper, read the "Changing these" rules in
[`scripts/windows/README.md`](./scripts/windows/README.md).

## Testing a change before it reaches anyone

The beta runs on one server, `malachi`, behind the `Genealogy Research` connector, and
only the lead deploys to it. There is no test server, so everyone tests their own
branch, in their own Claude account, before it reaches anyone else. A plugin you upload
belongs to your account alone: nobody else sees it.

**Once, on your Claude account,** add the connector:

1. Ask the lead to put your FamilySearch account's email on the server's allowlist.
2. Open [the add-connector page](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Genealogy%20Research&connectorUrl=https%3A%2F%2Fmalachi.taild68f1b.ts.net%2Fmcp),
   keep the name exactly `Genealogy Research`, then connect and sign in with FamilySearch.
3. In Settings → Plugins → Genealogy Research, set each of its tool groups to "Always allow".

| You changed | Test it here |
|---|---|
| A skill | Your own plugin zip. `make plugin` builds `releases/genealogy-plugin.zip` from your branch. In Claude Desktop, remove the plugin that is there, then upload yours at Settings → Plugins → Browse plugins → Add → Upload plugin. Upload the release zip again when you are done. |
| An MCP tool | The branch's `.mcpb` in Claude Desktop (`make mcpb`; install steps under "Deploying a code change to Claude Desktop" below). Switch the `Genealogy Research` connector off while you test, because both offer the same tool names, and back on afterwards: the switch stays off in every new conversation until you do. |
| Something only the connector has: connector sign-in and its "sign in again" link | It cannot be tried from your computer, because Claude reaches a connector from Anthropic's servers. It is first tried on the live server, under the deploy rules below. |

The comparison-test version of these steps, for a fix found in a comparison run, is
[docs/comparison-testing-guide.md](./docs/comparison-testing-guide.md), "Trying a change".

A tool change is written once in `src/`: `src/server.ts` holds the one dispatch, and the
`.mcpb` and the server only connect a transport to it. No tester needs Docker. Neither
keeps a project; the server's Postgres holds only who may call it, and CI's `vitest-pg`
job runs its connector door against Postgres on every PR.

**Deploying the beta.** Only the lead deploys, with `make malachi-deploy REF=<sha>`.

1. Back up first, with `make malachi-backup`. A bad store or schema change is the one
   mistake a redeploy does not undo.
2. Undo a bad deploy by redeploying the previous commit. Sign-ins survive a redeploy,
   because the server keeps its tokens in Postgres.
3. Deploy nothing during the demo or its rehearsals.

`make malachi-check` probes the live stack afterwards. The stack itself is
[`apps/server/proto/malachi/README.md`](./apps/server/proto/malachi/README.md).

**A test server comes later,** when an hour's breakage would hurt users the lead cannot
message. It needs its own Funnel port, 8443 or 10000, advertised with the port, because
sign-in discovery sits at the host root that production already holds
(`scripts/tailscale-services.sh`); its own stack, data and secrets; its own FamilySearch
callback; and a connector named exactly `Genealogy Research`, on a second Claude account
if one account cannot hold two connectors with that name.

## Git hooks

Once per clone (opt-in), run `make install-hooks`, or on Windows double-click
**`eval\InstallHooks.bat`**. Both install `post-checkout`, which sets up new worktrees by
linking the shared files.

On Windows, also do this once after pulling the `* text=auto eol=lf` rule. Commit
anything in progress first, because `reset --hard` discards uncommitted work:

    git rm --cached -r . && git reset --hard

A pull does not re-check-out files, so an existing clone keeps its CRLF copy of
`scripts/git-hooks/post-checkout` and the hook goes on failing silently. `git status`
stays clean either way, so nothing tells you.

What gets installed into `.git/hooks/` is a stub (`scripts/git-hooks/shim.sh`) that
re-runs the tracked hook, so editing anything under `scripts/git-hooks/` takes effect
immediately. Rerun the installer only when a *new* hook is added to the list.

The hook does **not** set up the compiled engine (`packages/engine/mcp-server/build/`).
Run the Python suites through `make harness-test`, which builds the engine first; a bare
`pytest` in a fresh worktree fails on the missing build and looks like a regression. Do
not symlink `build/` into a worktree: a worktree on an engine branch would then silently
test `main`'s compiled output.

## Smoke-test tools against live APIs

Bypass the MCP layer to debug a tool in isolation:

```bash
cd packages/engine/mcp-server && npx tsx dev/try-wikipedia.ts "Albert Einstein"
cd packages/engine/mcp-server && npx tsx dev/try-place-search.ts "Ohio"
cd packages/engine/mcp-server && npx tsx dev/try-wiki-search.ts "How do I find Italian birth records?"
cd packages/engine/mcp-server && npx tsx dev/try-population.ts 1927069 --year 1960
cd packages/engine/mcp-server && npx tsx dev/try-record-search.ts Lincoln Abraham --birth-year 1809
cd packages/engine/mcp-server && npx tsx dev/try-fulltext-search.ts "+Patrick +Flynn" --place Pennsylvania
cd packages/engine/mcp-server && npx tsx dev/try-fulltext-search.ts --nl "Search for John Doe born in Austria"
```

The `wiki-query-api` and Pop Stats API services are hosted; the smoke scripts reach them
over the public network, with no local setup. A FamilySearch tool needs a sign-in first:
`make e2e-login`, or the `login` tool in Claude.

## How to add a new feature

A feature is a tool, a skill, or both. A tool change comes first; a skill is for method
no tool can supply. Example: adding a "list providers" tool.

1. **Add the tool to the MCP server.** Copy the template: `src/tools/wikipedia.ts`,
   `src/types/wikipedia.ts`, `tests/tools/wikipedia.test.ts`, `dev/try-wikipedia.ts` and
   `docs/specs/wikipedia-search-tool-spec.md` (paths under
   `packages/engine/mcp-server/` but the spec).
   - Create `packages/engine/mcp-server/src/tools/list-providers.ts`.
   - Add its schema to `everyToolSchema` in
     `packages/engine/mcp-server/src/tool-schemas.ts` and its dispatch case to
     `createServer` in `packages/engine/mcp-server/src/server.ts`. The entrypoints
     `src/index.ts` and `src/http.ts` only bind a principal; never dispatch there.
   - Add its name to `tools` in `packages/engine/mcp-server/manifest.json`.
     `tests/packaging/manifest.test.ts` fails if the manifest and the registry drift.
   - Add a row to `packages/engine/mcp-server/dev/smoke-calls.ts`.
     `smoke-plan-coverage.test.ts` fails on an advertised tool the smokes neither call
     nor list as an exclusion.
   - Name it in `docs/catalog.md` (`catalog.test.ts`).
   - Write `docs/specs/list-providers-tool-spec.md` and
     `packages/engine/mcp-server/dev/try-list-providers.ts`, a one-shot script that calls
     the tool against the live API. Critical when the MCP layer hides the real error.
   - `npm run build` in `packages/engine/mcp-server/`.

2. **Add or update a skill, if the tool needs method around it.** Follow
   [docs/comparison-testing-guide.md](./docs/comparison-testing-guide.md), "Adding or
   improving a skill". A new capability is a skill, never an agent. Any change to a skill
   runs that skill's cases, `make skill-cases SKILL=<skill>`, and the PR carries the table
   it prints (`eval/CLAUDE.md`, "Skill cases").

3. **Rebuild both artifacts:** `make mcpb` and `make plugin`.

4. **Test it in Claude Desktop** ("Testing a change before it reaches anyone", above).

Before the PR, read the implementation against its `docs/specs/<tool>-tool-spec.md` and
quote both sides on any drift.

### Follow-on work you find along the way

**Never write "does not close #N" in a PR body.** GitHub's closing-keyword parser
matches the substring `close #N` and has no notion of negation, so a sentence disclaiming
an issue closes it on merge. To say an issue is *not* addressed, name it without the
keyword: "issue #N stays open". This has happened here: a PR body carrying "Does NOT
close" an issue closed it one second after the PR merged, and because that issue carried
`nothing-checks`, it vanished from the register while closed.

Whether to file at all is decided by [`CLAUDE.md`](./CLAUDE.md), "Work you find along the
way": fix it in this PR, comment on the issue that already covers it, or drop it. A new
issue is only for a bug that harms researchers' data, or a missing guard, that you cannot
fix here, and a failing test is never one. This section covers how to file the few that
qualify.

For one that qualifies: **file it as a GitHub issue in the same PR that defers it.** Ask
Claude to do it; it is one command and needs no board access:

```sh
gh issue create --label developer|genealogist [--label icebox] \
  [--label nothing-checks] \
  --title "…" --body "**Touches:** path/one.ts, path/two.py

…"
```

- **Never `--label high-priority`.** That label is a picker signal, *take this before
  other cards in your lane*, applied to Ready cards by `/fill-ready` from criteria it
  re-derives every run, and never at filing. If the item is urgent, say so in the body.
  The one exception is the lead's own `> **High priority (<date>):** lead: <login>` line,
  which only the lead writes and which `/fill-ready` ranks first from any column.
- **Pick the label by who does the work.** `developer` for anything with a mechanical
  pass/fail (lints, CI, validators, the eval harness, MCP tools, refactors, tooling
  bugs). `genealogist` for fixture adjudication, run grading, record research and skill
  prose.
- **Add `--label icebox` when it's a maybe**: a candidate with no decision behind it.
  Triage skips those rather than re-ranking them every morning. If you'd actually do it
  given a free afternoon, it isn't icebox.
- **Add `--label nothing-checks` when the item *is* a missing guard**: a way CI can be
  green while the thing is broken. That label is the register `docs/architecture.md`
  keeps under "What nothing checks", and it is read by label, never by searching the
  text: titles name the mechanism, not the shape, so an unlabelled gap is invisible to
  everyone who goes looking there.
- **Creating the issue is all you do; the board takes care of itself.** A CI workflow
  (`add-to-project.yml`) adds the card to Backlog the moment the issue opens (the
  `feedback` label routes to the Feedback column instead), and the lead's `/fill-ready`
  pass moves it from there. Don't run `gh project` commands to place it yourself: a `gh`
  token without the `project` scope (the default from `gh auth login`) fails a board
  write *while still creating the issue*, which looks like it worked.
- **Keep the body short and put the reasoning elsewhere.** Say what the work is and
  enough of why it's still open to stop the next person re-opening a settled question. A
  settled tradeoff, a rejected alternative or a measurement belongs in the tool's spec or
  in a comment at the line it constrains: that's where the next person will be standing,
  and nobody re-reads an issue body after triage. If there's no spec to write it into,
  the item is spec-shaped, not queue-shaped.
- **Add a `**Touches:**` line naming the files the work would change**, when you know
  them: repo-relative, comma-separated, one line, near the top:

  ```
  **Touches:** packages/engine/mcp-server/src/tools/record-search.ts, docs/specs/record-search-tool-spec-v2.md
  ```

  Overlap in this repo is almost never same-title; it is two issues wanting different
  lines in one file. This line makes that visible in a grep instead of a three-hour read.
  Best guess is fine, and being wrong costs nothing.
- **Mention the number in your PR description** so the reviewer can see what you chose
  not to do.

**Search once before you file, then stop.** A comment on an existing issue comes before
a new one. The search is one command, `gh issue list --state open --search "<path or
symbol>"`, plus a grep of the `**Touches:**` lines, because the overlap is usually at a
line, not a title.

**Filing prompts whoever runs the session.** `gh issue create` is gated by a `PreToolUse`
hook (`scripts/claude-hooks/gate-issue-create.py`, wired in `.claude/settings.json`,
which Claude Code reads straight from the checkout; nothing to install) that stops the
call and puts the rule in front of whoever runs the session before anything is filed. It
is a prompt, not a refusal: approving it files the issue. Answer it by saying which part
of the filing step applies. It costs about 15 ms per Bash call and fails open, so a crash
in the gate can never block a command you were entitled to run. `make hooks-test` proves
it fires on the real shapes (including inside a compound command) and stays quiet on
`gh issue list`, `gh pr create` and malformed input. CI runs it too, in
`workflow-logic-tests.yml`: the fail-open design means a broken gate is otherwise
indistinguishable from a working one.

Do not agonise past that one search. `/merge-recent-issues` reads the day's filings
against the open pool, so a duplicate is caught there. A duplicate costs one comment to
close; an unfiled finding costs a rediscovery.

**Do not park these in a to-do file, under any name.** That was tried: `docs/TODOs.md`,
retired 2026-08-02, when its items became issues. Its exit event, "an entry leaves when
it becomes an issue", never fired on its own. It reached 932 lines and then 54
unassignable items touched by 54 separate PRs, and became a merge-conflict hotspot
across concurrent worktrees.

[`CLAUDE.md`](./CLAUDE.md) owns the rule (when work leaves a PR as an issue) and the
three rules whose failure is silent: never write to the board yourself, never start a
queue file, and label a missing guard `nothing-checks`. This section owns the mechanics
above.

## Dependency audits

After any dependency bump, re-run the audits and update
[`docs/dependency-security-advisories.md`](./docs/dependency-security-advisories.md):

```bash
(cd packages/engine/mcp-server && npm audit)
```

Run it **without** `--omit=dev` first: most of what the register tracks is dev-only, and
the omitting form reports zero for a tree that has open advisories. Re-run with
`--omit=dev` afterwards to sort what ships in the `.mcpb` from what does not; the
"Reachability" paragraph in the register does that triage.

The two Python trees (`apps/server/uv.lock`, `eval/harness/uv.lock`) have no audit
command here: Dependabot alerts are their only signal, and the register's backlog section
carries the query. `small-and-simple/` has its own `package-lock.json` and its own CI job.

That file is the sole mechanism for tracking dependency vulnerabilities: no CI job audits
any dependency tree (lead ruling, 2026-09-09).

## How to test a new tool end-to-end

**Do not write a per-tool testing guide.** Verification is automated:

1. **`dev/try-<tool>.ts`**: a one-shot script that calls the tool directly against the
   live API, with no MCP layer. The fastest way to debug a tool in isolation.
2. **The tool's own tests** under `packages/engine/mcp-server/tests/tools/`, run by
   `make engine-test`.
3. **The transport smokes.** `make engine-smoke-stdio` drives the built server over stdio
   and calls every offline tool once. `make engine-smoke-http` starts `build/http.js` on
   the compose Postgres (`make proto-up-store`, so Docker), seeds a connector caller there
   through `--pg-dsn` (a user, their encrypted FamilySearch token and a `connector_tokens`
   row, deleted afterwards), calls every advertised tool but the named exclusions over
   Streamable HTTP through the connector door, and fails if a tool is neither called nor
   excluded. `BASE=http://127.0.0.1:8787` runs it against the compose `tools` service
   instead. Both read `dev/smoke-calls.ts`.

   CI runs the `offline` rows of both: `engine-smoke-stdio` inside the `vitest` job, and
   `engine-smoke-http` as its own job (`.github/workflows/engine-tests.yml`), on a
   Postgres started the way `vitest-pg` starts it. A caller bringing its own Postgres
   sets `SMOKE_STACK_DEP=` (empty) to drop the `proto-up-store` prerequisite, and
   `SMOKE_OFFLINE_ONLY=1` to run only the rows that need no network and no credentials.
   The network and credentialed rows run only locally.
4. **The `.mcpb`.** `make mcpb` then `./scripts/verify-mcpb.sh` checks the packed
   extension's contents and that it boots with every manifest tool. CI runs both on
   every PR.
5. **A lite run**, `make e2e-lite-run TEST=<slug>`, shows whether the model picks the
   tool from a real question and uses its answer. Live and billed; see `eval/CLAUDE.md`.

Two guides survive in `docs/testing-guides/`, for setup paths no check reaches:
`oauth-tool-testing-guide.md` (how to get a FamilySearch token) and
`mcpb-install-testing-guide.md` (the Claude Desktop install path, also driven by
`scripts/verify-mcpb.sh`).

After installing the `.mcpb` in Claude Desktop, ask Claude something the tool answers,
for example "Find FamilySearch info for Ohio." Claude should call `place_search` and get
structured JSON back. If that round-trip works, the pipeline is wired: Claude → MCP
server on the host → FamilySearch → Claude.

## Troubleshooting

### `login` doesn't open a browser tab

**Symptom:** You ask Claude to log in to FamilySearch, the `login` tool runs, but no
browser tab appears.

**Cause:** `login` launches the browser with the `open` package, which runs in whatever
process context the MCP server lives in. In a sandboxed context that process often cannot
surface a browser window, and the failure is *silent*: no error is thrown.

**The fix is already in the code.** `performLogin()` is non-blocking: it returns at once
with the authorization URL *in the result message*. When the popup doesn't appear, Claude
shows you that URL: copy it into any browser, sign in, approve. So **don't wait for a
popup; look for the URL in Claude's reply.** The OAuth callback
(`http://127.0.0.1:1837/callback`) is local to the machine running the MCP server, so no
port-forwarding is needed when the server and your browser are on the same machine.
Confirm the session afterwards with the `auth_status` tool. A repeat `login` call while a
flow is in progress hands back the same URL.

Forcing a specific browser (`open(url, { app: ... })`) does **not** help: if the process
can't launch the default browser it can't launch a named one either.

### Deploying a code change to Claude Desktop

The MCP server Claude Desktop runs is a *built* artifact. Editing source or pulling new
commits changes nothing until you rebuild **and** fully restart. Order matters:

1. **Pull the change.** `git pull` on the right branch.
2. **Rebuild the artifacts you changed:**
   ```bash
   make mcpb      # if MCP server code changed
   make plugin    # if packages/engine/plugin/skills/ changed
   ```
3. **Re-install in Claude Desktop:**
   - **MCP:** Settings → Desktop app → **Manage** next to Extensions. Remove the old
     Genealogy Research, then drag in the rebuilt `releases/genealogy-mcp.mcpb` and click
     Install. After every install, set its tool permissions back to **Always allow**:
     Claude cannot call a tool that is Blocked.
   - **Plugin:** Settings → Plugins → **remove the existing plugin first**, then **Browse
     plugins** → **Add** → **Upload plugin** → pick the rebuilt
     `releases/genealogy-plugin.zip`. Uploading on top of the old plugin can leave the
     old skills in place.
4. **Fully quit Claude Desktop.** The MCP server is only re-read on a real restart;
   closing the window is not enough:
   - **macOS:** ⌘Q, or right-click the Dock icon → Quit. From a terminal,
     `pgrep -f Claude` should return nothing afterwards.
   - **Windows:** system-tray icon → right-click → Exit. In Task Manager, confirm no
     `Claude.exe` process remains.
5. **Reopen Claude Desktop.**

The full install path, step by step, is
[docs/comparison-testing-guide.md](./docs/comparison-testing-guide.md), "Build and install
Genealogy Research".

To confirm the build picked up your change, grep the built file for a string unique to
it. From the repo root:

- **macOS / Linux:**
  ```bash
  grep -F "If no tab appeared" packages/engine/mcp-server/build/auth/login.js
  ```
- **Windows (PowerShell):**
  ```powershell
  Select-String -Path packages\engine\mcp-server\build\auth\login.js -Pattern "If no tab appeared"
  ```

A match means the new code is built; no match means the build is stale.

## Running all tests

**One command runs everything, and it is the one the PR template requires:**

```bash
make test-all        # `./scripts/test.sh` is the same command; the target delegates to it
```

On Windows without Git Bash, `scripts\windows\test-all.bat` runs the same suites in the
same order. It runs every suite (never stopping at the first failure) and exits non-zero
if any failed:

| Suite | Directory | Runner | What it tests |
|---|---|---|---|
| Malachi stack | `apps/server/` | pytest | The web tier, connector sign-in, migrations and the stack's rules |
| MCP server | `packages/engine/mcp-server/` | vitest | Tool code and the packaging lints |
| Eval harness | `eval/harness/` | pytest | The lite runner, the judge, fixture checks and grading tools |

To run one suite, use `make server-test`, `make engine-test` or `make harness-test`
(Windows: the same names under [`scripts\windows\`](./scripts/windows/README.md)).
`make test` runs `server-test` alone. `make harness-lint` (ruff, undefined names) and
`make hooks-test` run in CI but not in `make test-all`. What each covers and misses:
[docs/architecture.md](./docs/architecture.md), §9.1.

Some suites need a service: `make proto-store-test` runs the connector door against the
compose Postgres (CI: `vitest-pg`).

## Running the eval

The eval is lite runs and the comparison round; neither is a unit suite. Quick start:

```bash
make e2e-login                                    # FamilySearch sign-in, about 24 hours
make e2e-lite-run TEST=<slug> DRY_RUN=1           # what the run would send; spends nothing
make e2e-lite-run TEST=<slug>                     # one live, billed lite run
make e2e-lite-run TEST=<slug> SKILLS=0            # the same run without the skills
make skill-cases SKILL=<skill>                    # a skill's cases, with and without the skills (billed)
```

Every committed run is graded blind in the same PR with `/grade-e2e-run`. The conventions
(exit codes, fixtures, grading, CI) are [eval/CLAUDE.md](./eval/CLAUDE.md); the human
quick-start, with the Windows `.bat` shortcuts, is [eval/README.md](./eval/README.md). The
comparison round is [docs/comparison-testing-guide.md](./docs/comparison-testing-guide.md).
