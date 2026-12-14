"""E2e result schema and persistence.

A run produces three artifacts under eval/runlogs/e2e/<test-id>/, named by
outcome (see runlog_prefix):

- a gradeable run (verdict pass / partial / fail) uses the committable
  `run-<timestamp>.*` prefix and is committed. A committed `fail` is retained
  signal — "the system can't solve this yet; retry later" — exactly as a failing
  unit test is committed. Fixture *validity* is a separate axis: only a `pass`
  proves the fixture solvable (e2e-test-spec.md §14).
- an `ungraded` run (the judge raised an exception — the tree exists but was
  never graded) also uses the committable `run-<timestamp>.*` prefix. It is
  distinct from `fail` (the judge never reached a conclusion) and can be
  re-graded with /grade-e2e-run or by re-running the judge.
- a `skipped` run (the judge never ran — the agent crashed before producing any
  tree, so there is nothing to grade) uses `scratch_<timestamp>.*`, which
  `.gitignore` keeps out of version control.

The three files per run ({prefix} = `run-` or `scratch_`):

- {prefix}<timestamp>.json — structured result (this module), including the
  ordered `narration` stream that replaced the old `.transcript.md`
- {prefix}<timestamp>.final-tree.gedcomx.json — agent's final tree
- {prefix}<timestamp>.final-research.json — agent's final research.json

Each run also carries provenance (issue #1091): `git_sha` (the tree it started
from) and `skills_hash` (a digest of the skill + agent prompts it staged), so a
committed run can be tied to the prompt that produced it. See e2e/provenance.py.

See e2e-test-spec.md §8 at the `old-server` tag; main's copy of the spec covers lite runs (§17).
"""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


# Bump when the persisted shape changes in a way a reader must branch on.
# Its whole job is to spare the next reader the commit archaeology that
# `axes_from_runlog` has to do for pre-v1 logs (see that function).
#   1 — the three-axis split: top-level `compliance` / `outcome` /
#       `guardrail_bypass_violations` (GitHub issue #972).
#   2 — `tool_calls[].response_summary` is key-preserving rather than
#       head-truncated at 497 chars (GitHub issue #1073). A reader MUST branch on
#       this: 48% of captures differ in format from a v1 log, so diffing a v1
#       against a v2 log shows changes that are not agent or skill regressions.
#       See `docs/specs/e2e-test-spec.md` §15 at the `old-server` tag, step 4. This is the field to read —
#       a timestamp cannot answer it, because the change was authored days before
#       it merged, so v1 logs exist with timestamps later than the authoring date.
#   3 — `tool_calls[]` carries `is_error`, joined from `ToolResultBlock.is_error`
#       by `apply_tool_result` (now in `e2e/lite_support.py`). Before that join
#       nothing set the key and the five `entry.get("is_error") is True` gates in
#       the old `harness/skill_invocation.py` were dead, so an ERRORED call counted as a
#       successful invocation everywhere.
#
#       READ THIS BEFORE TRUSTING A `2`. The join shipped in PR #1255 (main
#       `4541a4c5`) WITHOUT a bump, on the argument that adding a key is additive.
#       That left `2` meaning two different things — no `is_error` before
#       `4541a4c5`, `is_error` after — which is precisely the "keeps its name
#       while its meaning changes" case this counter exists for. `3` is what
#       makes the distinction readable. So:
#         - `3`             — has `is_error`. Unambiguous.
#         - `2` after `4541a4c5`  — has `is_error`. Zero such logs are committed
#                             as of this bump; the window is small but real, and
#                             a reader who finds one must date it against that
#                             commit, since the payload cannot tell them.
#         - `2` before, and `1`, and absent — no `is_error`.
#       `"is_error" in entry` is NOT a usable substitute tell in either
#       direction: an entry whose `ToolResultBlock` never arrived (any aborted or
#       wall-clock-capped run) carries no key at all, at `3` exactly as at `2`.
#
#       What moves across the boundary, and by how much. Both hard-fail arms
#       `check_guardrail_compliance` had then got strictly stricter —
#       `find_effects_without_invocation` stopped crediting a failed `Skill` call,
#       and the since-retired same_person arm (entry 9) shrank `scored_ids` — and
#       both fed `guardrail_bypass_violations`, which sets `compliance: fail`
#       (and, through v5 only, `outcome: fail`). So a run that passed compliance
#       before the join can hard-fail after it from an identical trace, and
#       `compliance` is not comparable across it. `outcome` IS: since entry 6 it
#       is the verdict, which these arms never touched. Measured on the committed corpus, though,
#       that is ~1 entry in 555 runs: see `docs/specs/e2e-test-spec.md` §7.5 at the `old-server` tag,
#       which also explains why `e2e/guardrail_shadow_report.py` does not split
#       its corpus by version (#911 / #1176 / #1231 read that number).
#   4 — `tool_calls[].is_error` widens from "the tool THREW" to "the tool threw
#       OR returned `{ok: false}`". The dispatch set `isError` only from its
#       `catch` arms, so a tool that reports failure by returning — the eight
#       writers plus `convert_calendar` / `research_query` / `project_context`,
#       named in `OK_FALSE_IS_FAILURE` (`src/tool-result.ts`) — emitted a normal
#       MCP success, and a rejected write read as a successful call.
#
#       This is the same shape as entry 3 and needs a bump for the same reason:
#       the key keeps its name and its bool type while its MEANING changes, and
#       the payload carries no tell. A `3` log and a `4` log with identical
#       `is_error: false` entries do not mean the same thing — at `3` it means
#       "did not throw", at `4` it means "did not throw AND did not return a
#       failure". Nothing in the entry distinguishes them, which is exactly the
#       trap entry 3 records `2` falling into.
#
#       How much moves. Across the 140-run corpus measured when this shipped,
#       ~657 calls returned `ok: false` and were invisible: `research_append`
#       444/3071 (14%), `extraction_append` 102/386 (26%), `tree_edit` 89/476
#       (19%), `research_log_append` 19/1510, `tree_correct` 2/70,
#       `materialize_facts` 1/455. That is three orders of magnitude more than
#       entry 3's ~1 entry, so §7.5's argument (at the `old-server` tag) for NOT splitting the corpus by
#       version rests on entry 3's figure and does not carry to this boundary.
#       `merge_warnings` is deliberately excluded — its `ok: false` is a dry-run
#       verdict about a merge, not the tool failing — so its 16/25 do not move.
#
#       One more `{ok: false}` is exempt, added after this bump and needing no
#       bump of its own because the payload tells you: the no-project answer
#       (`reason: "no_project"`, issue #1695), which the user gets for not being
#       in a research project and which is not marked. Ask "did this call land?"
#       with `did_not_land` in `harness/skill_invocation.py`, never with a bare
#       `is_error` gate — a bare gate counts a write that never happened, and a
#       miss in that direction is silent.
#
#   5 — `response_summary` for `image_transcribe` calls now carries the full
#       `transcription` field instead of truncating at `_RUNLOG_STRING_MAX`
#       (500 chars). Same shape as entries 2 and 4: the key keeps its name and
#       type (string) while its CONTENT widens. A v4 log's `image_transcribe`
#       summary is capped at 500 chars, though the transcription is often many
#       times longer (run `make e2e-transcription-join SINCE=all` for the
#       current count of truncated captures and its window); a log at v5 OR
#       ABOVE preserves the full value,
#       bypassing both the per-string cap and the `_RUNLOG_MAX_CHARS` backstop.
#       This makes extraction-accuracy audits possible: the transcription-to-
#       assertion join (via each assertion's `log_entry_id`) works, but the
#       truncated transcription made the joined data useless (issue #2561).
#   6 — `outcome` is the genealogical verdict, full stop. Through v5 it was a
#       FUSION: `fail` whenever the §8 post-run compliance detectors fired,
#       else the verdict. Those detectors were demoted from the gate by lead
#       ruling 2026-09-25 — they still report on the `compliance` axis and no
#       longer veto. Same shape as entries 2, 4 and 5: the key keeps its name
#       and type (string) while its MEANING changes, with nothing in the
#       payload to tell the two apart, which is what the bump is for.
#       A v1-v5 log therefore stores an `outcome` that this code does not
#       agree with: `axes_from_runlog` re-derives every vintage under the new
#       rule and never reads the stored key. 55 of the 56 committed v1+ logs
#       store `fail`, and 40 of those have a non-`fail` verdict.
#   7 — `compliance` gets strictly LOOSER, the mirror of entry 3. A typed
#       `Agent`/`Task` spawn whose `subagent_type` (plugin namespace stripped)
#       names a guardrail arm now credits that arm exactly as a `Skill` call
#       does, in both `find_effects_without_invocation` and the shadow
#       `recently_succeeded` window; a `Skill` name spelled with a plugin
#       namespace (`genealogy-research:<skill>`) now credits too; and a
#       protected write whose own `agent_type` is its owner is never a shadow
#       violation. The direct
#       spawn of a paired agent is the sanctioned in-loop route, and through v6
#       every run taking it failed compliance for doing the right thing. Same
#       shape as entries 2, 4, 5 and 6: `compliance` keeps its name and type
#       while what a `pass` requires changes, with no tell in the payload. A
#       v1-v6 log's stored `compliance` and `guardrail_bypass_violations` can
#       carry a "was never successfully invoked" entry this code no longer
#       raises; `corpus_report.py --recompute` re-derives them and lists such a
#       run as "stored N -> recomputed M" under "TODAY's detector clears a
#       violation the run recorded" — the detector getting looser, not the run
#       getting better. `outcome` does not move: since entry 6 it is the verdict.
#   8 — `response_summary` for an `Agent`/`Task` call carries the subagent's
#       full return rather than its first 500 characters. The per-string bound
#       rises to `_RUNLOG_AGENT_STRING_MAX` (8,000) and the whole-response
#       backstop to `_RUNLOG_AGENT_MAX_CHARS` (12,000), for that tool only.
#       Same shape as entry 5, the `image_transcribe` exemption that took v5:
#       the key keeps its name and type while what it holds changes, with no
#       tell in the payload. Measured at the bump over the 203 committed logs:
#       834 `Agent` strings were being truncated, median 2,274 / p95 7,092 /
#       max 21,578, ~2.06 MB dropped corpus-wide. **Branch on the version
#       before treating a v7-or-earlier `Agent` summary as complete** — a
#       relay-fidelity reader that does not will score the log's own
#       truncation as content the relay dropped, which is the measurement
#       inverting the thing it measures (#3188).
#   9 — `compliance` gets strictly LOOSER again: the same_person arm
#       (`find_person_evidence_missing_same_person`, "tree person 'I1' is new
#       this run and has a person_evidence link, but 'same_person' was never
#       called …") is gone, along with the live shadow hook and the opt-in
#       `--person-evidence-guard deny` mode. `research_append` refuses an
#       unscored link to a reachable record persona at write time, so the arm
#       could only add the cases the writer deliberately allows: a person minted
#       from the very record the link cites, where a score would compare the
#       record with itself. Every one of the 24 it raised over 2026-10-18..11-01
#       was that case. A v1-v8 log's stored `compliance` and
#       `guardrail_bypass_violations` can carry one of these messages;
#       `corpus_report` files it under a retired arm rather than as drift, and
#       `--recompute` no longer raises it. `outcome` does not move.
#
# A change readers can detect from the payload itself does NOT need a bump.
# `narration` replacing `.transcript.md` is one: the field is a dataclass
# `default_factory=list` and the writer emits `asdict(result)`, so every run
# log written since carries the key and every earlier one lacks it. Branch on
# `"narration" in data`, not on a version. Bump only when a key keeps its name
# and type while its MEANING changes — that is the case with no structural tell,
# and entries 2, 4, 5, 6, 7, 8 and 9 above are exactly it: `response_summary` stays
# a string, `is_error` stays a bool and `outcome` stays a string, and only what
# each one means changes. `narration`'s new `thread` key is the other case and
# does NOT drive this bump: it is key-presence-detectable, exactly like
# `narration` itself. So is `tool_calls[].staged_transcription` (#2490): since
# `image_transcribe` stages the page and returns only `staged.resultsRef` and a
# `digest`, entry 5's `transcription` is inline only when staging failed, and
# the old e2e orchestrator saved a staged page under this key. Read the key when
# present, else `response_summary`'s `transcription` — the shape every earlier
# log has. So are `tool_calls[].elapsed_s` and `result_elapsed_s` (#4950): a `9`
# log written before them lacks both, so branch on presence, not on the version.
HARNESS_SCHEMA_VERSION = 9


@dataclass
class E2eResult:
    test_id: str
    captured_at: str  # ISO-8601 UTC

    # GENEALOGICAL verdict from the judge: "pass" | "partial" | "fail" |
    # "ungraded" (judge raised an exception — tree exists but was never graded)
    # | "skipped" (judge did not run — no tree to grade).
    #
    # This field is the judge's conclusion and NOTHING else. It used to be
    # overwritten to "fail" by the guardrail check below, which fused two
    # orthogonal axes into one boolean and made a run that got the genealogy
    # completely right read identically to one that got it wrong (issue #972).
    # Compliance lives on its own axis, and since the §8 detectors were demoted
    # `outcome` is this verdict rather than a fusion of the two.
    verdict: str

    # Why the run stopped. See e2e-test-spec.md §6 at the `old-server` tag, step 5.
    # One of: completed | inactivity | timeout | tool_cap | cost_cap |
    # max_turns | natural_end | error | host_slept
    # (`host_slept`, issue #2974: the host slept past the inactivity cap — the
    # only stop_reason with verdict="skipped" that is still committed, so the
    # drop is visible; excluded from outcome rates. `mcp_unavailable` never
    # appears here — it raises before any E2eResult is built.)
    stop_reason: str

    # Structured judge output (per_finding, recall_required, recall_total,
    # verdict, rationale). Empty dict when judge was skipped.
    judge_output: dict[str, Any] = field(default_factory=dict)

    # Token / cost / duration counters from the SDK ResultMessage.
    usage: dict[str, Any] = field(default_factory=dict)

    # Every tool call the agent attempted, in order — not just mcp__-prefixed
    # ones (Skill, Agent, Read, … are included too; the entry-construction
    # code has no such filter). Each entry is {tool, args, response_summary,
    # is_error, agent_id, agent_type}; `is_error` (a bool, `block.is_error is
    # True`) and the last two are all set together once a ToolResultBlock
    # arrives for that call — agent_id/agent_type come from the PreToolUse
    # hook's own payload (the guardrail-enforcement spec §11), None on
    # the main thread and the subagent's identifiers otherwise. A call still
    # in-flight when the run aborts mid-stream keeps response_summary: None and
    # never gets is_error, agent_id, or agent_type.
    # Critical for diffing across runs when investigating drift.
    tool_calls: list[dict[str, Any]] = field(default_factory=list)

    # Free-text error message when stop_reason == "error".
    error: str | None = None

    # Tags copied from fixture.json — kept on the result so the roll-up
    # report can group without re-reading every fixture.
    tags: dict[str, str] = field(default_factory=dict)

    # Tool calls the PreToolUse hook denied. Each entry is
    # {tool, args, blocked_by}; the name predates every reason but the
    # first, so read `blocked_by` rather than assuming a tree read:
    #
    #   "tree"    — reading the answer off the live tree (person_read /
    #               person_search / person_ancestors are disabled in e2e runs,
    #               e2e-test-spec.md §6.1 at the `old-server` tag). The agent tried to shortcut
    #               research; the verdict is still earned from records, but
    #               it's worth a reviewer's eye.
    #   "fixture" — blocked by the fixture's own `blocked_tools`.
    #   "shell"   — `--deny-shell` refused Bash/PowerShell (P2, opt-in). The
    #               entry also carries `reason`.
    #   "path"    — `--deny-project-reads` refused a Read/Grep/Glob of the
    #               project folder (P2, opt-in). The entry also carries the
    #               resolved `path` and `reason`.
    #
    # In every case the call was denied, so nothing executed — but it DOES
    # reach `tool_calls` (32 of the 33 denials in the committed corpus have a
    # matching entry there, carrying the deny reason as `response_summary` and,
    # from HARNESS_SCHEMA_VERSION 3, `is_error: true`). This list is the
    # structured record — read `blocked_by` from here rather than pattern-
    # matching the summary — and it is what tells a reader of §15 (at the `old-server` tag) that an
    # `is_error: true` entry is a policy denial, not an upstream failure.
    blocked_tree_reads: list[dict[str, Any]] = field(default_factory=list)

    # Calls the per-context policy denied. THREE arms, and only `tool` tells them
    # apart — `blocked_by` is "context" for all three:
    #   - a `SUBAGENT_ONLY_TOOLS` tool on the main thread: `image_read` (whose
    #     base64 would overflow the transport), since #1273 Item 1, and since
    #     issue #3528 every tool only agents hold (the shipped hook's
    #     AGENT_ONLY_TOOLS). `extraction_append` (the record-extractor's write,
    #     #942) was a member until issue #2937 removed it from the set. No run
    #     committed before #3528 carries this arm.
    #   - a MAIN_THREAD_DENIED tool on the main thread (the shipped hook's map):
    #     `person_search`, since issue #4791.
    #   - an owned-section `research_append` (#1273): a caller wrote a section it
    #     does not own. NOT main-thread-only — `owner_denied`'s `out_of_lane` rule
    #     fires for a named subagent reaching outside its own sections. Every
    #     entry in the committed corpus is this arm.
    # Each entry is {tool, args, blocked_by:"context"}. Kept
    # separate from `blocked_tree_reads` because a different guard (the per-context
    # subagent-only policy, not the tree block) denied it. Same reading rule as the
    # list above: the attempt is in `tool_calls`; this list is the record it did not run.
    blocked_context_calls: list[dict[str, Any]] = field(default_factory=list)

    # The agent's prose between tool calls, plus the two harness-side events
    # that only mean anything in trace order (a denied tool, a continue-nudge).
    # Entries are {tool_calls_before, kind, text} with kind in
    # {assistant, blocked, harness}. `tool_calls_before` is how many tool calls
    # had already happened: N means the entry sits between tool_calls[N-1] and
    # tool_calls[N], and 0 means before any tool call. A count, not an index —
    # so the stream replays against tool_calls without being interleaved into
    # it, and without an off-by-one.
    #
    # This replaces the `.transcript.md` artifact (removed 2026-08-03). That
    # file was 93% a re-render of tool_calls; the assistant prose was the only
    # thing it held that lived nowhere else, and diagnosing a mid-loop yield or
    # a stall needs that prose *in position* — see issue #1104.
    narration: list[dict[str, Any]] = field(default_factory=list)

    # Compact per-subagent transcript summaries (agent_type, per-turn
    # stop_reason / output_tokens / block shape, a `runaway_thinking` flag, the
    # four-field `usage`, `peak_window_tokens`, `long_prompt_usage`, `compactions`
    # and `models`).
    # Captured from the SDK's ephemeral subagent cache — which the runlog
    # otherwise does not store — so a subagent that burned its whole output
    # budget on thinking (stop_reason=max_tokens, no tool call), invisible from
    # `tool_calls` alone, is diagnosable directly from the committed runlog.
    # Written by the old e2e orchestrator's subagent_capture.py (old-server tag).
    subagents: list[dict[str, Any]] = field(default_factory=list)
    # Why `subagents` is empty, so [] stops meaning three things (#2468):
    # captured | no_cache_dir | matched_no_transcripts | error.
    # Defaults to "unknown", not "captured": the old orchestrator always set it, and
    # a record that says "captured" beside an empty list would restate the exact
    # ambiguity this field exists to remove.
    subagent_capture_status: str = "unknown"

    # the guardrail-enforcement spec §8 (deleted from main; see docs/old-server.md) — the HARD guardrail
    # detector's findings: a guardrail skill's effect present in the final
    # project state with no matching successful invocation anywhere in the run.
    # Lives at the top level, NOT inside `judge_output`, because it is a
    # harness fact rather than a judge grade — `interpret-e2e-result` is
    # forbidden to read `judge_output` at all, so burying it there made it
    # invisible to the one reader whose job is explaining a run (issue #972).
    guardrail_bypass_violations: list[str] = field(default_factory=list)

    # Provenance — which prompt produced this run (issue #1091). Both default so
    # every historical run log stays a valid E2eResult. See e2e/provenance.py.
    #
    # `git_sha` — `git rev-parse HEAD` at run start; lets a reviewer check out the
    # exact tree. `skills_hash` — one sha256 over the sorted {path: hash} of every
    # skill + agent SOURCE file the run stages; catches an UNCOMMITTED SKILL.md
    # edit that `git_sha` cannot (the PR #1079 case this was filed for), since it
    # hashes working-tree content. It hashes the source, not the staged copy, so
    # it does not move with `--agent-model` (see `subagent_model_override`, and
    # e2e-test-spec.md §8.1.3 at the `old-server` tag). Known limit: a hash proves WHETHER two runs used the
    # same prompt, never WHAT changed — reconstruct that from the SHA + a re-hash
    # on a clean tree. Evidence for a reviewer, not a gate: no CI reads either.
    git_sha: str | None = None
    skills_hash: str | None = None

    # The curated Ancestry collections the run's project stored, place -> sorted
    # `ancestry:<id>` keys (#2995). What build-external-search-url-tool-spec.md
    # §9.1 checks a generated collection URL against. A key set rather than a
    # copy of the file: the file is ~0.15-0.3 MB per state.
    external_collection_keys: dict[str, list[str]] = field(default_factory=dict)

    # Schema marker for readers. See HARNESS_SCHEMA_VERSION.
    harness_schema_version: int = HARNESS_SCHEMA_VERSION

    # --- Derived; never passed in. See __post_init__. ----------------------
    #
    # COMPLIANCE axis: "pass" | "fail". Two-valued on a live run — every run
    # this harness performs IS checked, including a treeless one (the §4.4
    # block runs outside the skip-judge/no-tree branch, and two of its three
    # arms don't read the tree at all). The third value, "not_checked", exists
    # only in `axes_from_runlog` as a statement about pre-detector HISTORY.
    compliance: str = field(init=False, default="pass")

    # The explicit overall gate: the genealogical verdict. It was downgraded to
    # "fail" when compliance failed until the §8 detectors were demoted; it no
    # longer is. This is what the exit code keys on.
    outcome: str = field(init=False, default="pass")

    # the guardrail-enforcement spec §7 — SHADOW MODE ONLY:
    # protected writes (a proof_summaries/person_evidence/conflicts/
    # search_stop write, or a tree_edit/tree_correct/
    # materialize_facts write one of the four GPS guardrail skills owns) with
    # no matching successful invocation (a `Skill` call or a typed agent spawn
    # of the owner's name) in a trailing window, and not made by the owning
    # agent itself. Logged,
    # never denied, at this stage — the point is to measure the false-positive
    # rate against real runs before any call is ever rejected. Each entry is
    # {index, tool, required_skill, question_id} — see
    # harness/skill_invocation.py::find_unguarded_protected_writes.
    #
    # DO NOT REMOVE OR RENAME THIS FIELD WITHOUT READING `axes_from_runlog`.
    # It landed in the same commit as the §4.4 hard detector (25e61c9f), and
    # because it is a `default_factory` field its key is emitted
    # unconditionally — which makes its mere PRESENCE the only reliable
    # fingerprint of "the code that wrote this runlog had the detector" for
    # the 122 pre-v1 logs. There is no other signal *on those logs*:
    # `usage.cli_version` is absent or null in every committed run, and none of
    # them records a git sha. (`git_sha` above landed later — issue #1091 — so it
    # fingerprints runs from that point on, not the pre-v1 corpus this is about.)
    # `test_e2e_result.py` pins the 6 known-fingerprint runs so removing this
    # field fails loudly instead of silently reclassifying them.
    # (Logs written from HARNESS_SCHEMA_VERSION >= 1 carry `compliance`
    # directly and do not depend on this.)
    guardrail_shadow_violations: list[dict[str, Any]] = field(default_factory=list)

    # the guardrail-enforcement spec §11 — SHADOW MODE ONLY, a
    # distinct bypass shape from the one above: a protected write (owned by
    # one of the four GUARDRAIL_SKILLS per owning_skills, or an
    # extraction_append call) whose own agent_id/agent_type (see tool_calls
    # above) shows it was made by neither the main thread nor one of the
    # four dedicated Cowork agents. Each entry is a human-readable violation
    # string — see
    # harness/skill_invocation.py::find_protected_writes_by_unnamed_delegate.
    #
    # SHADOW: deliberately NOT read by __post_init__ below. It must not move
    # the compliance axis until its false-positive rate is calibrated.
    protected_writes_by_unnamed_delegate: list[str] = field(default_factory=list)

    def __post_init__(self) -> None:
        """Derive the compliance and gate axes.

        Derived rather than passed in because each has exactly one correct
        value given `verdict` + `guardrail_bypass_violations`. A defaulted
        constructor argument would let a caller write a self-contradictory
        permanent artifact — and the bug this class is being changed for was
        exactly one mis-assembled field.
        """
        self.compliance = "fail" if self.guardrail_bypass_violations else "pass"
        # `outcome` IS the verdict. The §8 post-run compliance detectors were
        # demoted from the gate by lead ruling 2026-09-25: they report on their
        # own axis and no longer veto. Over the committed corpus the veto had
        # stopped discriminating — 53 of the 56 v1+ runs failed compliance, and
        # 25 of those were genealogically `pass`, so the gate carried about one
        # bit and spent it on the detectors' base rate.
        #
        # Accepted cost, stated in the ruling: a run that bypasses a guardrail
        # now exits green, and the exit code reveals pass/fail to a blind
        # grader (e2e-test-spec.md §7.4's residual leak, at the `old-server` tag, becomes unconditional).
        self.outcome = self.verdict


def timestamp_slug(now: datetime | None = None) -> str:
    """A filesystem-safe ISO-ish timestamp for filenames."""
    t = now or datetime.now(timezone.utc)
    return t.strftime("%Y-%m-%d_%H-%M-%S")


_COMMITTABLE_VERDICTS = frozenset({"pass", "partial", "fail", "ungraded"})


def is_committable_run(verdict: str, stop_reason: str | None = None) -> bool:
    """Whether a run produced a tree worth committing.

    "Committable" and "graded" are two different axes. A judge verdict of
    pass / partial / fail means the run was graded. An `ungraded` run (the
    judge raised an exception) produced a tree but was never graded — it is
    still committable because the tree can be re-graded later. Both use the
    `run-<ts>.*` prefix and are committed.

    Only a `skipped` (or otherwise unrecognized) run — the agent crashed
    before producing any tree, so there is nothing to grade or re-grade —
    stays a gitignored `scratch_` run.

    The one `skipped` run that IS committed is `host_slept` (issue #2974): the
    host slept past the inactivity cap, so the judge was deliberately skipped,
    but the run log is kept `run-`-prefixed so the operator can see why a run
    dropped out of the rates. This is why committability takes `stop_reason` —
    the verdict alone cannot tell a host_slept skip from an agent-crash skip.

    Fixture *validity* is a separate axis (e2e-test-spec.md §14): only a `pass`
    proves the fixture solvable. A committed `fail` does NOT validate the
    fixture (validity is a recommended authoring practice, not a CI check).
    """
    return verdict in _COMMITTABLE_VERDICTS or stop_reason == "host_slept"


def runlog_prefix(verdict: str, stop_reason: str | None = None) -> str:
    """`run-` for a committable run (pass/partial/fail/ungraded/host_slept), else `scratch_`.

    Keyed on the GENEALOGICAL verdict, deliberately — not on `outcome`. A run
    whose judge never ran has nothing to grade no matter what the guardrail
    check found, and `e2e-test-spec.md` §7.2 at the `old-server` tag says such a run gets the
    gitignored prefix. (Before the issue-#972 split, a guardrail violation
    forced `verdict="fail"`, which force-committed exactly those ungradeable
    runs.) The lone exception is `stop_reason == "host_slept"`, committed despite
    its `skipped` verdict (issue #2974) — see is_committable_run.
    """
    return "run-" if is_committable_run(verdict, stop_reason) else "scratch_"


def overall_outcome(verdict: str, compliance: str) -> str:
    """The gate, which is now the genealogical verdict and nothing else.

    `compliance` is retained in the signature on purpose. Deleting this
    function and inlining `verdict` at its two call sites was considered and
    rejected: committed logs keep the `outcome` key forever, so a v6 reader
    that does read it must get the verdict from somewhere named, and the
    attribution this will grow when the first check is promoted (issue #2481's
    pipeline) needs the seam to grow into. It is the one place the gate rule
    is written down.

    `not_checked` was never a failure — it is an unknown, and must not be
    folded into a pass count either (see corpus_report).
    """
    return verdict


def axes_from_runlog(data: dict[str, Any]) -> tuple[str, str, str]:
    """`(verdict, compliance, outcome)` for a runlog dict of ANY vintage.

    Committed runlogs are permanent artifacts and are never rewritten, so
    every reader of historical data goes through here. Four shapes exist:

    1. `harness_schema_version` present — the post-#972 shape. Read directly.
    2. Pre-v1 with `judge_output.guardrail_bypass_violations` — the guardrail
       check fired, so the top-level `verdict` was overwritten to "fail" and
       the real genealogical verdict survives only inside `judge_output`.
       Recover it. (9 of the 17 such committed runs are genealogically
       `pass`, 2 `partial`; measured at 2c00dfd76.)
    3. Pre-v1 with no `guardrail_shadow_violations` key — written by code that
       predates the detector entirely (106 of 122 committed runs). It was
       never checked, and saying `pass` here would launder 106 unknowns into
       confident passes, which is the same conflation #972 is about pointed
       the other way. `not_checked`.
    4. Pre-v1, detector-era, nothing recorded. Still `not_checked`, NOT
       `pass`: the fingerprint proves the detector's PRESENCE, not its
       COMPLETENESS. This branch matches exactly one committed run,
       `bagley-father-1884`, whose own runlog predates the `same_person` arm
       that was added *because of that run* — replaying today's checks against
       it finds a violation. A `pass` there would be a known-false pass.

    Note the shape here is for DISPLAY. Corpus membership is decided by the
    `run-` filename prefix, which does not always agree: a run whose judge
    raised is committed but reports `verdict="skipped"`. The filename wins for
    "is this in the corpus", this function wins for "what does it say".
    """
    if "harness_schema_version" in data:
        verdict = str(data.get("verdict") or "skipped")
        compliance = str(data.get("compliance") or "pass")
        # ALWAYS derived, never `data["outcome"]`. 55 of the 56 committed v1+
        # logs store `outcome: "fail"` under the old fused rule, so reading the
        # stored value would leave every historical run reading `fail` and make
        # this change invisible — the suite would pass and the corpus report
        # would not move. Committed logs are permanent and are never rewritten,
        # so the new rule has to be applied on read.
        outcome = overall_outcome(verdict, compliance)
        return verdict, compliance, outcome

    # `isinstance`, not `or {}` — a non-dict `judge_output` (a string, a number)
    # makes the membership test raise, and this function is the one every reader
    # of historical data goes through, so the crash reaches `corpus_report`,
    # `latency_report` and `calibrate_judge` alike. Guarding here rather than in
    # each caller is what keeps one malformed log from killing three tools.
    # NOTE this tests key PRESENCE, not a non-empty list, and that is deliberate:
    # presence means the detector ran and wrote, which is the signal branch 2
    # exists to read. Whether an explicit empty list should instead resolve
    # `pass` is #972 doctrine, not a bug — see the class docstring above.
    judge_output = data.get("judge_output")
    if isinstance(judge_output, dict) and "guardrail_bypass_violations" in judge_output:
        verdict = str(judge_output.get("verdict") or "skipped")
        # The recovered verdict, not "fail": the whole point of recovering it
        # is that the gate now reports it. 11 of these 17 logs are `pass` or
        # `partial` underneath a clobbered top-level `verdict: "fail"`.
        return verdict, "fail", verdict

    # Branches 3 and 4 both land on `not_checked` — pre-detector code never
    # ran the check, and detector-era code ran a version of it we can't pin.
    # They stay distinguishable for forensics via `detector_era_runlog`.
    verdict = str(data.get("verdict") or "skipped")
    return verdict, "not_checked", verdict


def detector_era_runlog(data: dict[str, Any]) -> bool:
    """Whether the code that wrote this pre-v1 runlog carried the §4.4 detector.

    The fingerprint: `guardrail_shadow_violations` landed in the same commit
    as the detector (25e61c9f) as a `default_factory` field, so its key is
    present iff the writing code had both. Exactly 6 of the 122 pre-v1
    committed runs qualify.

    This says the detector was PRESENT, not that it was the current version —
    two of those 6 predate later arms (`same_person`, and #947's widened
    conflict-resolution check), which is why `axes_from_runlog` reports them
    `not_checked` rather than `pass`. Meaningless for v1+ logs, which carry
    `compliance` directly.
    """
    return "harness_schema_version" not in data and "guardrail_shadow_violations" in data


def result_message_covers_last_query_only(usage: Any) -> bool:
    """Whether this run's `usage` block came from a ResultMessage that saw only its
    last query (issue #3128).

    The SDK's ResultMessage reports `usage`, `num_turns` and `duration_ms` for the
    last query of a session. A query starts at each `system:init` row in
    `usage.timeline`, and a run gets a second one from a stall-resume or from a
    background subagent's `task_notification` followed by a fresh `system:init`,
    and so does each turn of a step-mode run.
    Compaction emits `system:compact_boundary`, so a long run is still one query.

    On a flagged run `usage.usage`, `num_turns` and `duration_ms` describe the last
    query only, except on a step-mode run, where `accumulate_usage` sums them over its
    turns. `total_cost_usd` and `duration_api_ms` are per CLI process: they span
    the run when `resumes` is 0, and cover only the last process when it is not,
    because a stall-resume starts a new one.

    `num_turns` is the runner's own test for "a ResultMessage arrived". A
    fallback block carries `num_turns: None` and is built from the stream
    accumulator, which spans every query. Timeline rows are 2, 3 or 5 wide
    depending on when the run was written, so they are indexed, never unpacked.

    Here rather than in a runner module for the reason `pricing.py` gives: code
    that reads these runs must not import a runner and, with it, the SDK.
    """
    if not isinstance(usage, dict) or usage.get("num_turns") is None:
        return False
    timeline = usage.get("timeline")
    if not isinstance(timeline, list):
        return False
    inits = sum(
        1
        for row in timeline
        if isinstance(row, list) and len(row) > 1 and row[1] == "system:init"
    )
    return inits > 1


def write_result_files(
    *,
    result: E2eResult,
    runlog_dir: Path,
    final_tree: dict[str, Any] | None,
    final_research: dict[str, Any] | None,
    timestamp: str | None = None,
) -> dict[str, Path]:
    """Write the three committed artifacts. Returns the paths written."""
    runlog_dir.mkdir(parents=True, exist_ok=True)
    ts = timestamp or timestamp_slug()
    stem = f"{runlog_prefix(result.verdict, result.stop_reason)}{ts}"

    paths = {
        "result": runlog_dir / f"{stem}.json",
        "tree": runlog_dir / f"{stem}.final-tree.gedcomx.json",
        "research": runlog_dir / f"{stem}.final-research.json",
    }

    paths["result"].write_text(json.dumps(asdict(result), indent=2), encoding="utf-8")
    if final_tree is not None:
        paths["tree"].write_text(json.dumps(final_tree, indent=2), encoding="utf-8")
    if final_research is not None:
        paths["research"].write_text(
            json.dumps(final_research, indent=2), encoding="utf-8"
        )

    return paths
