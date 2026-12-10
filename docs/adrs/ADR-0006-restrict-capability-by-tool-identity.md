# ADR-0006: Restrict capability by tool identity, not by prompt or parameter

> **Read before you:** need a delegated agent to do *part* of what a tool can do
> · find yourself writing "you must only use this for X" in an agent body · add a
> `mode` or `section` parameter to a writer tool to scope it · design a boundary
> that must hold against a caller who wants to cross it.

- **Status:** Accepted
- **Decided:** 2026-07-18 (#695/#736, after the birkeland lane breach — the agent itself shipped 2026-07-12 in #650 carrying the *prose* lane this replaced)
- **Last updated:** 2026-10-29 (the plugin hook denies the main thread the tools only agents hold, issue #3528)
- **Deciders:** Dallan Quass
- **Supersedes:** —
- **Superseded by:** —
- **Applies to:** `packages/engine/mcp-server/src/tools/extraction-append.ts`, `packages/engine/mcp-server/src/tools/research-append.ts`, `packages/engine/plugin/agents/record-structurer.md` (`record-extractor`, the agent this was decided for, was retired; its successor carries the rule: its document schema refuses every classification key)
- **Related:** ADR-0003, ADR-0004, ADR-0005, `docs/specs/research-append-tool-spec.md` §11

## Context

`record-extractor` is delegated one record at a time and owns exactly two
sections of `research.json`: `sources` and `assertions`. It must not write
identity links, conflicts, proof summaries, or anything else — those belong to
`person-evidence`, `conflict-resolution`, and `proof-conclusion`, and the whole
point of extracting in fresh context is that the extractor has not seen, and
cannot be steered by, the session's prior conclusions.

The boundary was originally prose in the agent body. It did not hold. In the
birkeland re-run, a delegation message prompted the extractor past its stated
lane and **it fabricated a `match_score`** (0.92) — a number that belongs to the
identity decision it is specifically not supposed to make.

> *Sourcing note:* this incident survives only as a quotation. It is recorded in
> `src/tools/extraction-append.ts` and `research-append-tool-spec.md` §11, but
> the primary write-up it cites is not in the repo, so the run cannot be re-read.

That failure is instructive about *why*, not just *that*. The caller composes the
delegation message. A boundary written in the callee's prompt is being enforced
by the same text the caller is arguing with, and the caller wins often enough to
matter.

The obvious next idea — put the restriction in the tool's input — fails for a
sibling reason: **the caller supplies the input.** A `sections: ["sources"]`
parameter is a request, not a constraint.

## Decision

**Where a boundary must hold against a misdirected caller, narrow the tool, not
the prompt.**

`extraction_append` is `research_append` restricted, per call, to a section set
code chooses: `sources` and `assertions` to extract and tie, `plan_items` alone
to complete an item, or `person_evidence` alone, in `personId` mode, to link the
personas of a person's attached records to the tree persons who attach them. It
is the *same implementation*, gated by a **second
function parameter**:

```ts
researchAppend(input, { allowedSections, toolName })
```

A tool caller structurally cannot reach that second argument, because dispatch
builds only the first one from tool input. The restriction is not in the payload,
so there is nothing for the model to set.

The agent then holds `extraction_append` and **not** `research_append` — simply
omitted from `tools:`. **The omission is the whole mechanism.** Measured
2026-08-30 (`probe-agent-binding` (at the `old-server` tag)): under `bypassPermissions` a tool omitted
from `tools:` is absent from the agent, exactly as a denied one is. An earlier
version of this ADR paired the omission with a `disallowedTools:` deny and said
the deny was doing the work; it was not, and the deny has been deleted (ADR-0004).

The general form:

| Lane | Holds? | Why |
|---|---|---|
| Prose in the agent body | **No** | the caller can prompt past it |
| A parameter on the tool input | **No** | the caller supplies the input |
| **Tool identity** | **Yes** | the capability is absent from the agent's world |

**Amended 2026-10-20 (lead, issue #3516).** A mode may reach a further section
only where code composes the whole entry. `extraction_append` now chooses its
lane per call rather than per tool:
- it writes plan-item status only as `in_progress` → `completed`, once a record
  an item's `record_search` found is extracted, in a separate `researchAppend`
  call whose lane is `plan_items` alone;
- it writes assertions beyond appends only by growing
  `extracted_for_question_ids` when a question re-finds an extracted record;
- it writes `person_evidence` only in `personId` mode, and only unchecked
  attachment links: `speculative`, no `match_score`, the fixed
  `ATTACHMENT_LINK_RATIONALE`, in a call whose lane is `person_evidence` alone.

No input field reaches any of these writes, so the lane is still unforgeable from the
caller's side. The "a second lane needs narrowing" condition under **Revisit
when** fired here; the answer was a per-call section set inside the same tool,
not a `PreToolUse` policy.

**Amended 2026-10-30 (lead, issue #3516).** `personId` mode's attachment links
may name tree persons other than the run person: a household persona whose ark
another tree person's own refs attach, and a relationship party's persona chosen
by its role in the record. The link shape and the lane are unchanged, and whom a
link names is decided in code from the tree, so no input field reaches it.

## Alternatives considered

| Option | Why rejected | Evidence |
|---|---|---|
| **Prose in the agent body** — "only write sources and assertions" | This is what was there. A delegation message prompted past it and the agent fabricated a `match_score` | The birkeland re-run; `research-append-tool-spec.md` §11 |
| **A `sections:` parameter** on `research_append` | The caller supplies the input; a parameter is a request. Same class of failure as prose, one layer down | `research-append-tool-spec.md` §11.2 |
| **A separate per-skill write tool for every lane** (`person_evidence_append`, `conflict_append`, …) | Rejected earlier and independently: *"a split tool is exactly as callable by the router as a section branch is."* Splitting names does not constrain a caller who holds all of them — the constraint comes from *not holding* the broad one, which is what omitting it from `tools:` provides | `docs/specs/guardrail-enforcement-spec.md` §9 |
| **A `PreToolUse` hook** discriminating by caller | **Adopted 2026-10-20 to deny the main thread the tools only agents hold (issue #3528); still declined for `image_read`.** The 2026-08-17 decline rested on two premises that have since moved. Telling the main thread from an agent needed the calling skill's `allowed-tools`, because the `search-images` skill called the image tool on the main thread; that skill is now an agent (#2268), so a missing `agent_id` alone decides. And the evidence was a narrow image-size crash band, where the case now is delegation bypass: 75 of 203 `image_transcribe` calls skipped `image-reader` (ADR-0009), and two hosted sessions ran dozens of searches on the main thread and never delegated (#3694, #3720). So the shipped hook denies a main-thread call to any tool on `AGENT_ONLY_TOOLS` and names every agent that holds it. **The list is hand-kept, not derived** (lead, 2026-10-20): deriving it as "agents' tools minus skills' `allowed-tools`" would make `allowed-tools` a main-thread restriction, which it is not, and would grow the list silently on every skill-to-agent conversion. Each tool only agents hold is placed by a person, on `AGENT_ONLY_TOOLS` or on `MAIN_THREAD_OK` with the main-thread call that needs it, and `plugin-hooks.test.ts` fails when one is on neither. This restrains the main thread, which no `tools:` list can; it is not a lane, so tool identity stays the mechanism for scoping an agent. `image_read` is held by no agent and stays harness-only: the reachable crash is a band just under the 700 KB cap, so do not re-file it without evidence that band is hit. The `research_append` caller routing (`owner_denied`) is unchanged | #911; #3528; `guard_project_files.py` (`AGENT_ONLY_TOOLS`, `MAIN_THREAD_OK`); `context_policy.py` |
| **Duplicate the implementation** into a genuinely separate `extraction_append` | Two copies of the validation logic drift. Same implementation, different entry point, keeps one contract | Code-reuse convention, `CLAUDE.md` |
| **Trust the eval suite to catch lane violations** | Grades after the fact and only on cases the corpus covers. `research-append-tool-spec.md` is explicit that for `match_score` specifically *"the lever there is eval/rubric, not tooling"* — which is precisely the gap this pattern closes for sections | `research-append-tool-spec.md` |

## Consequences

**Gains.** The boundary is unforgeable from the callee's side: there is no
argument, no parameter, and no prompt that lets `record-extractor` write a proof
summary, because the capability is not in its world — and "not in its world" is
now measured rather than argued: under `bypassPermissions`, the hosted path's
mode, a tool omitted from `tools:` is absent from the agent (`make
probe-agent-binding`, 2026-08-30). It needed no new enforcement machinery. This is textbook least-privilege by
2025 standards (OWASP Excessive Agency); what is worth keeping is the specific
mechanism, the second function parameter that dispatch cannot populate.

**Costs, knowingly accepted.**

1. **Every narrowed lane is another tool in the catalog**, and tool count is
   context budget in every session (ADR-0002). This does not scale to a lane per
   skill — it is reserved for boundaries that have actually been crossed.
2. **The pattern only covers what a *tool* can express.** It scopes *which
   sections* the extractor writes. It does **not** stop it writing a wrong value
   into a section it legitimately owns — `match_score` remains caller-fabricable,
   and the spec says so plainly.
3. **Two places must agree.** The tool must be narrowed *and* the agent's
   frontmatter must omit the broad one. Getting only the tool half gives an
   agent that can still call `research_append` directly.

**Risks.** No CI job verifies that either half binds at runtime — the lint checks
spelling only (#1084/#1085, ADR-0004). `probe-agent-binding` (at the `old-server` tag) does, for the
hosted options, and as of 2026-08-30 both halves do; it is a live billed probe
rather than a check, so it says nothing about a later CLI. And the same reasoning is wanted for
identity scoring (`same_person`), where it has **not** been made to work: three
candidate discriminators failed adversarial review and a fourth now runs only in
**shadow**, so what is open there is graduating that check to a deny, against six
named design constraints — not a code change. **Do not assume this pattern
generalises to that problem** — read
`docs/adrs/ADR-0009-refuted-agent-design-claims.md` before proposing a fifth.

## Enforcement

> `packages/engine/mcp-server/tests/packaging/agent-tool-names.test.ts` —
> pins each agent's permission surface, so `research_append` cannot reappear in
> `record-extractor`'s `tools:` without a reviewer seeing it, and asserts by name
> that the agent does not hold it.

The structural half needs no test: dispatch builds only the first argument, so
the second is unreachable from tool input by construction. That is the point of
choosing this mechanism over a parameter.

What is **not** covered: that the omission binds at runtime — no CI job checks
it, and `probe-agent-binding` (at the `old-server` tag) is a live billed probe rather than a check;
that a *value* written into an owned section is correct.

## Revisit when

A second lane needs narrowing — at which point the question is whether a
per-context `PreToolUse` policy has become the cheaper general mechanism,
since it discriminates by caller without adding a tool per lane. Or when the
`same_person` gate spec lands, which may establish a different pattern for
boundaries that depend on *values* rather than sections.
