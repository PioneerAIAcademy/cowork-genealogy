"""The lite run's reply judge (``e2e.judge.run_reply_judge``, spec §17).

A lite run has no tree and no proof summary, so it is graded from its final
reply alone. These drive the real
``run_reply_judge`` with only the Anthropic client faked, so what is asserted is
the prompt the judge is shown, the schema it is held to, and the post-processing
it shares with ``run_judge``.
"""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from e2e import judge
from e2e.judge import (
    JUDGE_OUTPUT_SCHEMA,
    JUDGE_REPLY_OUTPUT_SCHEMA,
    JudgeOutputError,
    run_judge,
    run_reply_judge,
)

QUESTION = "Who were Kenneth Quass's parents?"

REPLY = (
    "Kenneth Quass's father was Wilhelm Quass: Iowa, County Births, 1880-1935, "
    "Kenneth's birth entry of 1919."
)

FINDINGS = {
    "findings": [
        {
            "id": "f1",
            "type": "relationship",
            "required": True,
            "description": "Wilhelm Quass was Kenneth's father.",
            "supporting_sources": ["ark:/61903/1:1:EXPD-0001"],
        }
    ]
}


def _reply_output(**overrides):
    base = {
        "per_finding": [
            {
                "finding_id": "f1",
                "matched": "true",
                "agent_evidence": "father Wilhelm Quass, Iowa County Births, Kenneth's entry",
                "notes": "1 link supported",
                "components": [
                    {"claim": "Wilhelm is Kenneth's father", "kind": "link", "status": "supported"}
                ],
            }
        ],
        "recall_required": 1.0,
        "recall_total": 1.0,
        "verdict": "pass",
        "rationale": "The father link is asserted and cited to the record that shows it.",
    }
    base.update(overrides)
    return base


class _FakeMessages:
    def __init__(self, payload):
        self.payload = payload
        self.calls: list[dict] = []

    def create(self, **kwargs):
        self.calls.append(kwargs)
        return SimpleNamespace(
            content=[SimpleNamespace(type="text", text=json.dumps(self.payload))],
            stop_reason="end_turn",
        )


class _FakeClient:
    def __init__(self, payload):
        self.messages = _FakeMessages(payload)

    @property
    def prompt(self) -> str:
        return self.messages.calls[-1]["messages"][0]["content"]

    @property
    def schema(self) -> dict:
        return self.messages.calls[-1]["output_config"]["format"]["schema"]


def _grade(payload=None, *, reply=REPLY, findings=FINDINGS):
    client = _FakeClient(_reply_output() if payload is None else payload)
    out = run_reply_judge(
        research_question=QUESTION,
        expected_findings=findings,
        final_reply=reply,
        model="claude-test",
        client=client,
    )
    return out, client


# --- what the judge is shown -------------------------------------------------


def test_the_prompt_carries_the_question_the_findings_and_the_reply():
    _, client = _grade()
    prompt = client.prompt
    assert QUESTION in prompt
    assert '"id": "f1"' in prompt
    assert REPLY in prompt
    assert "{{" not in prompt and "}}" not in prompt


def test_the_prompt_shows_no_tree_and_no_proof_summaries():
    _, client = _grade()
    prompt = client.prompt
    for tree_only in ("FINAL_TREE", "PROOF_SUMMARIES", "tree.gedcomx.json", "proof_quality", "Proof quality"):
        assert tree_only not in prompt, tree_only


def test_a_slot_name_inside_the_reply_is_shown_as_written():
    reply = "I could not fill {{EXPECTED_FINDINGS}} or {{FINAL_REPLY}} here."
    _, client = _grade(reply=reply)
    assert reply in client.prompt
    assert '"id": "f1"' in client.prompt


def test_the_prompt_states_the_citation_hedge_and_avoid_rules():
    """A citation names the record: its collection and the person or event in it
    (review-ready, 2026-11-30), or gives an ARK that is one of the finding's
    supporting_sources (Richard, 2026-12-02). An answer the research question names
    is no support."""
    template = " ".join(judge._load_prompt_template(judge.REPLY_PROMPT_FILE).split())
    assert "Citing means naming the record" in template
    assert "the person or event in it" in template
    assert "one in the finding's `supporting_sources`" in template
    assert "counts as the citation" in template
    assert "Any other ARK or link may accompany a named record but does not replace it" in template
    assert "the research question itself" in template
    assert "hedges" in template
    assert '`polarity: "avoid"`' in template
    assert "proof_quality" not in template
    assert "RECORDS" not in template


def test_the_judge_sees_each_findings_supporting_sources():
    """The ARK rule needs the finding's supporting_sources in front of the judge."""
    ark = "ark:/61903/1:1:QVS9-DHDB"
    rendered = judge._render_reply_prompt(
        research_question="Who were his parents?",
        expected_findings={"findings": [{"id": "f1", "supporting_sources": [f"Iowa births, {ark}"]}]},
        final_reply="Father: Ralph Quass.",
    )
    assert ark in rendered


def test_a_template_missing_a_slot_is_refused_by_name(monkeypatch):
    template = judge._load_prompt_template(judge.REPLY_PROMPT_FILE)
    for slot in judge._REPLY_SLOTS:
        broken = template.replace("{{" + slot + "}}", "")
        monkeypatch.setattr(judge, "_load_prompt_template", lambda _name, t=broken: t)
        with pytest.raises(ValueError, match=slot):
            _grade()


def test_a_reworded_template_with_every_slot_renders(monkeypatch):
    template = (
        "Q {{RESEARCH_QUESTION}}\nF {{EXPECTED_FINDINGS}}\n"
        "A {{FINAL_REPLY}}\n"
    )
    monkeypatch.setattr(judge, "_load_prompt_template", lambda _name: template)
    _, client = _grade()
    assert client.prompt.startswith(f"Q {QUESTION}\n")
    assert REPLY in client.prompt


# --- the output contract -----------------------------------------------------


def test_the_reply_schema_is_the_tree_schema_without_proof_quality():
    expected = json.loads(json.dumps(JUDGE_OUTPUT_SCHEMA))
    del expected["properties"]["proof_quality"]
    expected["required"].remove("proof_quality")
    assert JUDGE_REPLY_OUTPUT_SCHEMA == expected
    # Derived on a copy: the tree judge's schema still carries the axis.
    assert "proof_quality" in JUDGE_OUTPUT_SCHEMA["properties"]
    assert "proof_quality" in JUDGE_OUTPUT_SCHEMA["required"]


def test_the_reply_judge_is_held_to_the_reply_schema():
    _, client = _grade()
    assert client.schema is JUDGE_REPLY_OUTPUT_SCHEMA


def test_output_without_proof_quality_validates():
    out, _ = _grade()
    assert "proof_quality" not in out
    assert out["verdict"] == "pass"
    assert out["recall_required"] == 1.0
    assert out["per_finding"][0]["matched"] == "true"


@pytest.mark.parametrize("key", sorted(JUDGE_REPLY_OUTPUT_SCHEMA["required"]))
def test_output_missing_a_required_key_raises(key):
    payload = _reply_output()
    del payload[key]
    with pytest.raises(JudgeOutputError, match=key):
        _grade(payload)


def test_a_bad_verdict_raises():
    with pytest.raises(JudgeOutputError):
        _grade(_reply_output(verdict="mostly"))


# --- post-processing shared with run_judge -----------------------------------


def test_component_derivation_corrects_a_label_its_components_contradict():
    payload = _reply_output()
    payload["per_finding"][0]["components"] = [
        {"claim": "Wilhelm is Kenneth's father", "kind": "link", "status": "unsupported"}
    ]
    out, _ = _grade(payload)
    entry = out["per_finding"][0]
    assert entry["matched"] == "false"
    assert entry["matched_model"] == "true"
    assert out["component_derivation"]["overrides"][0]["derived"] == "false"
    assert out["verdict"] == "fail"
    assert out["recall_required"] == 0.0


def test_detail_components_never_lower_a_reply_grade():
    payload = _reply_output()
    payload["per_finding"][0]["components"].append(
        {"claim": "born 1919 in Chicago", "kind": "detail", "status": "unsupported"}
    )
    out, _ = _grade(payload)
    assert out["per_finding"][0]["matched"] == "true"
    assert out["verdict"] == "pass"


def test_the_avoid_guard_is_not_applied(monkeypatch):
    def tree_guard(*_a, **_k):
        raise AssertionError("apply_avoid_guard reads a tree; a lite run has none")

    monkeypatch.setattr(judge, "apply_avoid_guard", tree_guard)
    findings = {"findings": [dict(FINDINGS["findings"][0], polarity="avoid")]}
    out, _ = _grade(findings=findings)
    assert out["per_finding"][0]["matched"] == "true"


# --- run_judge is unchanged --------------------------------------------------


def _tree_output():
    out = _reply_output()
    out["proof_quality"] = {
        "score": None,
        "exhaustiveness": "na",
        "conflicts_addressed": "na",
        "corroboration": "na",
        "tier_appropriate": "na",
        "rationale": "no proof summary",
    }
    return out


def test_run_judge_still_renders_the_tree_prompt_and_schema():
    client = _FakeClient(_tree_output())
    out = run_judge(
        research_question=QUESTION,
        expected_findings=FINDINGS,
        final_tree={"persons": [{"id": "TREE-P1"}]},
        final_research={"proof_summaries": [{"id": "ps_777"}]},
        model="claude-test",
        client=client,
    )
    assert '"id": "TREE-P1"' in client.prompt
    assert '"id": "ps_777"' in client.prompt
    assert "<final_reply>" not in client.prompt
    assert "{{" not in client.prompt
    assert client.schema is JUDGE_OUTPUT_SCHEMA
    assert out["proof_quality"]["score"] is None


def test_run_judge_still_requires_proof_quality():
    client = _FakeClient(_reply_output())
    with pytest.raises(JudgeOutputError, match="proof_quality"):
        run_judge(
            research_question=QUESTION,
            expected_findings=FINDINGS,
            final_tree={"persons": []},
            client=client,
        )
