#!/usr/bin/env python3
"""Tell the Cowork main thread that a research request with no project goes to research.

A first message that names a person ("Research PID X. <question>") was answered on the
main thread from one `person_read` or one search, with no project and no research run
(issue #3768: in Cowork, issues #3927 and #3962 and two on #2813). Nothing else reaches
that main thread before `/research` loads: the hosted planes append their own system-prompt
text, and Cowork's session options are not ours to set. A plugin `UserPromptSubmit` hook
fires on every Cowork message with its text (ADR-0005, item 2), so it carries the sentence.
That probe measured the hook firing, not its `additionalContext` reaching the model in
Cowork, which is unmeasured.

It carries a second sentence, unconditional: name a source, collection, book or citation
only if a tool result returned it (issue #4011, widened by the lead from issue #4125). The
hosted planes append the same text; both harnesses add it from here. Issue #4676 added to it
that nothing here changes FamilySearch's Family Tree, so a change that belongs there gets
FamilySearch.org steps, not an offer.

**Cowork only.** Both hosted planes set `GENEALOGY_HOSTED_PLANE` in the SDK env, and the
hook is silent there: the hosted fix ruled for them is text only (a truthful `project_note`
carrying `NO_PROJECT_NOTE`, which held the routing sentence once `research_delivered`'s
guidance was deleted), with nothing routing the main thread.

**The sentence is conditional because the hook cannot see the project.** Its cwd in the VM
is not the project folder (ADR-0005, item 7), so it cannot tell whether `research.json`
exists. The text applies only when `project_context` reports none, so it is true on every
message and inert once a project exists. It names the opening a tester liked (issue #3842):
with more than one goal, summarise the tree and ask which to pursue.

**Hand-backs are skipped.** A subagent's hand-back fires `UserPromptSubmit` with text that
starts `<agent-message` (ADR-0005), and it is not the researcher speaking.

Stdlib only, no network, and it must never raise: every failure path prints `{}` (no
opinion), so a broken hook adds nothing rather than failing the researcher's message.
"""

from __future__ import annotations

import json
import os
import sys

HOSTED_PLANE_ENV = "GENEALOGY_HOSTED_PLANE"

CONTEXT = (
    "If project_context reports no project in this folder, a call to any tool but project_create, "
    "project_context and project_list is refused until one exists. A request to research a person, "
    "or to verify whether a person's facts or relationships are correct, is a research job: hand it to the research "
    "skill, which starts the project from the person's FamilySearch ID, rather than answering it "
    "from a single lookup; with no ID it asks for one and creates nothing. In that case, if the "
    "message names more than one goal, you may summarise what the tree says and ask which to "
    "pursue first. "
    "With no project and no FamilySearch person ID, a request for the names and details "
    "recorded in a record set (a roll, register, muster list or volume), or to re-index "
    "one page or compare it with its FamilySearch index, goes to the "
    "search-images agent, even when it names no images: start a project first with "
    "project_create (the request as objective, no personId) and pass its projectPath; relay "
    "everything after its final --- verbatim."
)

# Issue #4011: unconditional, so it holds with or without a project. The hosted planes
# append the same text as `continue_policy.SOURCES_GUIDANCE`; change both together.
SOURCES_NOTE = (
    "Name a source, collection, book or citation only if a tool result in this session "
    "returned it; otherwise say it is unconfirmed. FamilySearch collections come from "
    "a collections search, which the locality-guide and research-plan agents run. This rule is about "
    "what you name, not about which agent a question goes to. "
    "Nothing here can change FamilySearch's Family Tree: tree_edit, tree_correct and the "
    "merge tools change the project's own tree only. When a change belongs on FamilySearch, "
    "such as a merge or a wrong parent link, give the researcher the steps to make it on "
    "FamilySearch.org, and never offer to make it yourself."
)


# Not added by this hook. With a project, a Haiku main thread answered research requests
# from project state or its own knowledge, without the research skill or the agent whose
# work it was (ut_research_001, 004, 026, 027). Only the hosted planes run Haiku, and they
# append the same text as `continue_policy.ROUTING_GUIDANCE`; Cowork and Desktop run their
# own model and do not get it (lead, 2026-11-24). Both harnesses add it from here, as they
# measure the hosted main thread. Change both copies together.
ROUTING_NOTE = (
    "Hand each genealogy request to the skill or plugin agent whose work it is, and relay "
    "what it returns. Researching, investigating or finding a person, a relative or a record, "
    "searching or checking a census, register or other record set, verifying whether a "
    "person's facts or relationships are correct, or carrying the research on, goes to the "
    "research skill, with or without a project, and never straight to a search agent such as "
    "search-records, which the research skill hands it to; any other request, "
    "such as one about a place's history or a person's data problems, goes to the agent whose "
    "description covers it. Do not answer it yourself from your own knowledge "
    "or from the project's state. A question about where the project stands you answer from "
    "project_context."
)


def is_researcher_prompt(payload: dict) -> bool:
    """False for a subagent's hand-back; both harnesses' hook calls this too."""
    prompt = payload.get("prompt")
    return isinstance(prompt, str) and not prompt.lstrip().startswith("<agent-message")


def decision(payload: dict, env: dict) -> dict:
    if env.get(HOSTED_PLANE_ENV) or not is_researcher_prompt(payload):
        return {}
    # Its own paragraph, so it does not read as part of CONTEXT's no-project condition.
    return {
        "hookSpecificOutput": {
            "hookEventName": "UserPromptSubmit",
            "additionalContext": f"{CONTEXT}\n\n{SOURCES_NOTE}",
        }
    }


def main() -> None:
    try:
        payload = json.loads(sys.stdin.read() or "{}")
        out = decision(payload if isinstance(payload, dict) else {}, dict(os.environ))
    except Exception:
        out = {}
    print(json.dumps(out))


if __name__ == "__main__":
    main()
