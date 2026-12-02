import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { questionStatus, questionStates } from "../../src/utils/question-state.js";
import { preferredDisplayName } from "../../src/utils/name-helpers.js";
import { ATTACHMENT_LINK_RATIONALE, countsForProofGate, isAttachmentLink } from "../../src/utils/tree-person.js";
import { unlinkedProofInvariants } from "../../src/tools/research-append.js";

/**
 * Vectors for the advisory per-question state.
 *
 * This is the highest-consequence *new* predicate in the enforcement design —
 * one wrong rung blocks or misdirects work everywhere it is consumed — so every
 * rung of the ladder and every next-step branch gets a case. The equivalent
 * predicates were first written in Python and replayed over 154 committed e2e
 * runs, where they reproduced an independent count of the completion gate's
 * population to within two runs.
 */

const Q = "q_001";
const question = (extra: Record<string, unknown> = {}) => ({ id: Q, status: "open", ...extra });

const doc = (extra: Record<string, unknown> = {}) => ({
  questions: [question()],
  plans: [],
  log: [],
  assertions: [],
  conflicts: [],
  proof_summaries: [],
  evaluations: [],
  ...extra,
});

describe("questionStatus — the state ladder", () => {
  it("framed: a question with no plan", () => {
    const s = questionStatus(doc({ localities: [{ id: "loc_001" }] }), question());
    expect(s.state).toBe("framed");
    expect(s.nextStep).toBe("research-plan");
  });

  it("framed with no place surveyed yet: the plan step opens with locality-guide", () => {
    expect(questionStatus(doc(), question()).nextStep).toBe("locality-guide, then research-plan");
    expect(questionStatus(doc({ localities: [] }), question()).nextStep).toBe("locality-guide, then research-plan");
  });

  it("planned: a plan exists for this question", () => {
    const d = doc({
      plans: [{ id: "pl_1", question_id: Q, items: [{ id: "pli_1", status: "planned", repository: "FamilySearch" }] }],
    });
    expect(questionStatus(d, question()).state).toBe("planned");
    expect(questionStatus(d, question()).nextStep).toBe("search-records");
  });

  it("searching: a log entry against one of this question's plan items", () => {
    const d = doc({
      plans: [{ id: "pl_1", question_id: Q, items: [{ id: "pli_1" }] }],
      log: [{ id: "log_1", plan_item_id: "pli_1" }],
    });
    expect(questionStatus(d, question()).state).toBe("searching");
  });

  describe("the search step is picked by the next item's repository (issue #1851)", () => {
    const plan = (items: Record<string, unknown>[], status = "active") => ({
      id: "pl_1",
      question_id: Q,
      status,
      items,
    });

    it("a non-FamilySearch item routes to search-external-sites, naming the item", () => {
      const d = doc({ plans: [plan([{ id: "pli_1", sequence: 1, status: "planned", repository: "MyHeritage" }])] });
      expect(questionStatus(d, question()).nextStep).toBe("search-external-sites — pli_1 (MyHeritage)");
    });

    it("the lowest-sequence unexecuted item decides, skipping completed ones", () => {
      const d = doc({
        plans: [
          plan([
            { id: "pli_2", sequence: 2, status: "planned", repository: "Ancestry" },
            { id: "pli_1", sequence: 1, status: "completed", repository: "Ancestry" },
            { id: "pli_3", sequence: 3, status: "planned", repository: "FamilySearch" },
          ]),
        ],
      });
      expect(questionStatus(d, question()).nextStep).toBe("search-external-sites — pli_2 (Ancestry)");
    });

    it("any repository naming FamilySearch stays search-records", () => {
      const d = doc({
        plans: [plan([{ id: "pli_1", sequence: 1, status: "planned", repository: "FamilySearch (full-text)" }])],
      });
      expect(questionStatus(d, question()).nextStep).toBe("search-records");
    });

    it("an item on a superseded plan is never dispatched", () => {
      const d = doc({
        plans: [
          plan([{ id: "pli_1", sequence: 1, status: "planned", repository: "MyHeritage" }], "superseded"),
          { ...plan([{ id: "pli_2", sequence: 1, status: "planned", repository: "FamilySearch" }]), id: "pl_2" },
        ],
      });
      expect(questionStatus(d, question()).nextStep).toBe("search-records");
    });

    it("a planned fs_hints item routes to search-hints, naming the item (#3153)", () => {
      const d = doc({
        plans: [plan([{ id: "pli_h", sequence: 1, status: "planned", record_type: "fs_hints", repository: "FamilySearch" }])],
      });
      expect(questionStatus(d, question()).nextStep).toBe("search-hints — pli_h");
    });

    it("an fs_hints item left in_progress by the old verdict-waiting flow routes back to search-hints ahead of the next item", () => {
      const d = doc({
        plans: [plan([
          { id: "pli_h", sequence: 1, status: "in_progress", record_type: "fs_hints", repository: "FamilySearch" },
          { id: "pli_2", sequence: 2, status: "planned", repository: "FamilySearch" },
        ])],
        log: [],
      });
      expect(questionStatus(d, question()).nextStep).toBe("search-hints — pli_h");
    });

    it("a lone fs_hints item left in_progress routes to search-hints, not past it to exhaustiveness", () => {
      const d = doc({
        plans: [plan([{ id: "pli_h", sequence: 1, status: "in_progress", record_type: "fs_hints", repository: "FamilySearch" }])],
        log: [],
      });
      expect(questionStatus(d, question()).nextStep).toBe("search-hints — pli_h");
    });

    it("searching with only negative entries is not an extraction step", () => {
      const d = doc({
        plans: [
          plan([
            { id: "pli_1", sequence: 1, status: "completed", repository: "FamilySearch" },
            { id: "pli_2", sequence: 2, status: "planned", repository: "FamilySearch" },
          ]),
        ],
        log: [{ id: "log_1", plan_item_id: "pli_1", tool: "record_search", outcome: "negative" }],
      });
      const s = questionStatus(d, question());
      expect(s.state).toBe("searching");
      expect(s.nextStep).toBe("search-records");
    });

    it("every item done and nothing found goes to research-exhaustiveness", () => {
      const d = doc({
        plans: [plan([{ id: "pli_1", sequence: 1, status: "completed", repository: "FamilySearch" }])],
        log: [{ id: "log_1", plan_item_id: "pli_1", tool: "record_search", outcome: "negative" }],
      });
      expect(questionStatus(d, question()).nextStep).toMatch(/^research-exhaustiveness/);
    });

    it("an uncited positive entry is extraction, whatever is left on the plan", () => {
      const d = doc({
        plans: [
          plan([
            { id: "pli_1", sequence: 1, status: "completed", repository: "FamilySearch" },
            { id: "pli_2", sequence: 2, status: "planned", repository: "MyHeritage" },
          ]),
        ],
        log: [{ id: "log_1", plan_item_id: "pli_1", tool: "record_search", outcome: "positive" }],
      });
      expect(questionStatus(d, question()).nextStep).toMatch(/^extraction/);
    });

    it.each(["positive", "partial"])(
      "a %s page image_transcribe logged itself is a read, not a find to extract (#4721)",
      (outcome) => {
        const d = doc({
          plans: [
            plan([
              { id: "pli_1", sequence: 1, status: "in_progress", repository: "FamilySearch" },
              { id: "pli_2", sequence: 2, status: "planned", repository: "FamilySearch" },
            ]),
          ],
          log: [
            { id: "log_1", plan_item_id: "pli_1", tool: "image_search", outcome: "negative" },
            { id: "log_2", plan_item_id: "pli_1", tool: "image_transcribe", outcome, written_by: "image_transcribe" },
          ],
        });
        expect(questionStatus(d, question()).nextStep).not.toMatch(/^extraction/);
        expect(questionStatus(d, question()).nextStep).toMatch(/^search-records/);
      },
    );

    it("a page an agent logged by hand still routes to extraction", () => {
      const d = doc({
        plans: [plan([{ id: "pli_1", sequence: 1, status: "in_progress", repository: "FamilySearch" }])],
        log: [{ id: "log_1", plan_item_id: "pli_1", tool: "image_transcribe", outcome: "positive" }],
      });
      expect(questionStatus(d, question()).nextStep).toMatch(/^extraction/);
    });

    it("once evidence exists an uncited entry does not hold the question on extraction", () => {
      const d = doc({
        plans: [plan([{ id: "pli_1", sequence: 1, status: "completed", repository: "FamilySearch" }])],
        log: [
          { id: "log_1", plan_item_id: "pli_1", tool: "record_search", outcome: "positive" },
          { id: "log_2", plan_item_id: "pli_1", tool: "record_search", outcome: "positive" },
        ],
        assertions: [{ id: "a_1", log_entry_id: "log_1", extracted_for_question_ids: [Q] }],
        person_evidence: [{ assertion_id: "a_1", person_id: "I1" }],
      });
      const s = questionStatus(d, question());
      expect(s.state).toBe("evidence-gathered");
      expect(s.nextStep).toMatch(/^research-exhaustiveness/);
    });

    it("a question whose ONLY open item waits on an upload has no search left to name", () => {
      // `url_generated` is what makes this a hand-off: `externalSiteOf` requires it, so
      // without one the entry is not an external-site entry at all, the item is never
      // counted as waiting, and the test passed while pinning the opposite of its name.
      // With it, pli_1 is skipped by the picker exactly as it is by `hasOpenWork`, which is
      // the all-items-waiting case beside the sequence-2 test below.
      const d = doc({
        plans: [plan([{ id: "pli_1", sequence: 1, status: "in_progress", repository: "MyHeritage" }])],
        log: [
          {
            id: "log_1",
            plan_item_id: "pli_1",
            tool: "external_site",
            outcome: "partial",
            external_site: { url_generated: "https://myheritage.example/search?q=1", capture_received: false },
          },
        ],
      });
      expect(questionStatus(d, question()).nextStep).toMatch(/^research-exhaustiveness/);
    });

    it("a returned external-site capture is extraction", () => {
      const d = doc({
        plans: [plan([{ id: "pli_1", sequence: 1, status: "completed", repository: "MyHeritage" }])],
        log: [
          {
            id: "log_1",
            plan_item_id: "pli_1",
            tool: "external_site",
            outcome: "positive",
            external_site: { capture_received: true },
          },
        ],
      });
      expect(questionStatus(d, question()).nextStep).toMatch(/^extraction/);
    });
  });

  it("a plan belonging to ANOTHER question does not count", () => {
    const d = doc({ plans: [{ id: "pl_1", question_id: "q_999", items: [{ id: "pli_1" }] }] });
    expect(questionStatus(d, question()).state).toBe("framed");
  });

  it("evidence-gathered: an assertion extracted for this question", () => {
    const d = doc({
      assertions: [{ id: "a_1", extracted_for_question_ids: [Q] }],
      person_evidence: [{ assertion_id: "a_1", person_id: "I1" }],
    });
    const s = questionStatus(d, question());
    expect(s.state).toBe("evidence-gathered");
    expect(s.nextStep).toMatch(/research-exhaustiveness/);
  });

  describe("evidence-gathered with planned items: dispose first, then the gate (#3546)", () => {
    const evidence = (items: Record<string, unknown>[], planStatus = "active", log: Record<string, unknown>[] = []) =>
      doc({
        plans: [{ id: "pl_1", question_id: Q, status: planStatus, items }],
        log,
        assertions: [{ id: "a_1", extracted_for_question_ids: [Q] }],
        person_evidence: [{ assertion_id: "a_1", person_id: "I1" }],
      });

    it("names the search lane first and the disposal second, never the gate", () => {
      const s = questionStatus(evidence([{ id: "pli_1", sequence: 1, status: "planned", repository: "FamilySearch" }]), question());
      expect(s.nextStep).toBe(
        "search-records — next item pli_1, or research-plan — dispose of pli_1 if the evidence already answers the question",
      );
    });

    it("an unsearched, still-needed item is offered as a search, not only disposed", () => {
      const s = questionStatus(evidence([{ id: "pli_1", sequence: 1, status: "planned", repository: "FamilySearch" }]), question());
      expect(s.nextStep).toMatch(/^search-records — next item pli_1/);
      expect(s.nextStep).not.toMatch(/research-exhaustiveness/);
    });

    it("searches the lowest sequence first and disposes of every planned item", () => {
      const s = questionStatus(
        evidence([
          { id: "pli_2", sequence: 2, status: "planned", repository: "FamilySearch" },
          { id: "pli_1", sequence: 1, status: "planned", repository: "FamilySearch" },
        ]),
        question(),
      );
      expect(s.nextStep).toBe(
        "search-records — next item pli_1, or research-plan — dispose of pli_1, pli_2 if the evidence already answers the question",
      );
    });

    it("a planned item waiting only on the researcher's upload is left alone", () => {
      const d = evidence(
        [
          { id: "pli_1", sequence: 1, status: "planned", repository: "MyHeritage" },
          { id: "pli_2", sequence: 2, status: "planned", repository: "FamilySearch" },
        ],
        "active",
        [
          {
            id: "log_9",
            plan_item_id: "pli_1",
            tool: "external_site",
            outcome: "partial",
            external_site: { url_generated: "https://www.myheritage.com/x", capture_received: false },
          },
        ],
      );
      expect(questionStatus(d, question()).nextStep).toBe(
        "search-records — next item pli_2, or research-plan — dispose of pli_2 if the evidence already answers the question",
      );
    });

    it("a planned fs_hints item takes the search-hints lane", () => {
      const s = questionStatus(
        evidence([{ id: "pli_1", sequence: 1, status: "planned", record_type: "fs_hints", repository: "FamilySearch" }]),
        question(),
      );
      expect(s.nextStep).toBe(
        "search-hints — pli_1, or research-plan — dispose of pli_1 if the evidence already answers the question",
      );
    });

    it("a non-FamilySearch next item takes the external lane", () => {
      const s = questionStatus(evidence([{ id: "pli_1", sequence: 1, status: "planned", repository: "MyHeritage" }]), question());
      expect(s.nextStep).toBe(
        "search-external-sites — pli_1 (MyHeritage), or research-plan — dispose of pli_1 if the evidence already answers the question",
      );
    });

    it("an in_progress item alone leaves the gate route unchanged", () => {
      const s = questionStatus(evidence([{ id: "pli_1", sequence: 1, status: "in_progress", repository: "FamilySearch" }]), question());
      expect(s.nextStep).toBe("research-exhaustiveness, then proof-conclusion");
    });

    it("with nothing planned, an in_progress item searched with nothing found is disposed of before the gate", () => {
      const s = questionStatus(
        evidence(
          [{ id: "pli_1", sequence: 1, status: "in_progress", repository: "FamilySearch" }],
          "active",
          [{ id: "log_1", plan_item_id: "pli_1", outcome: "negative" }],
        ),
        question(),
      );
      expect(s.nextStep).toBe(
        "research-plan — dispose of pli_1 (searched, nothing found), then research-exhaustiveness and proof-conclusion",
      );
    });

    it("does not name a planned fallback whose primary found something", () => {
      // thomas-hanrahan-marriage 2026-11-30_19-28-40: nextStep named pli_005 while
      // the delegations, which honour the fallback, handed out nothing.
      const items = [
        { id: "pli_4", sequence: 4, status: "in_progress", repository: "FamilySearch" },
        { id: "pli_5", sequence: 5, status: "planned", repository: "FamilySearch", fallback_for: "pli_4" },
        { id: "pli_6", sequence: 6, status: "planned", repository: "FamilySearch" },
      ];
      const found = [{ id: "log_1", plan_item_id: "pli_4", outcome: "partial" }];
      expect(questionStatus(evidence(items, "active", found), question()).nextStep).toBe(
        "search-records — next item pli_6, or research-plan — dispose of pli_6 if the evidence already answers the question",
      );
      const empty = [{ id: "log_1", plan_item_id: "pli_4", outcome: "negative" }];
      expect(questionStatus(evidence(items, "active", empty), question()).nextStep).toBe(
        "search-records — next item pli_5, or research-plan — dispose of pli_5, pli_6 if the evidence already answers the question",
      );
    });

    it("names a planned fallback whose primary was skipped as inaccessible", () => {
      const items = [
        { id: "pli_4", sequence: 4, status: "skipped", skip_category: "inaccessible", repository: "ScotlandsPeople" },
        { id: "pli_5", sequence: 5, status: "planned", repository: "FindMyPast", fallback_for: "pli_4" },
      ];
      expect(questionStatus(evidence(items), question()).nextStep).toBe(
        "search-external-sites — pli_5 (FindMyPast), or research-plan — dispose of pli_5 if the evidence already answers the question",
      );
    });

    it("a planned item on a superseded plan does not count", () => {
      const s = questionStatus(evidence([{ id: "pli_1", sequence: 1, status: "planned", repository: "FamilySearch" }], "superseded"), question());
      expect(s.nextStep).toBe("research-exhaustiveness, then proof-conclusion");
    });
  });

  it("concluded, uncritiqued, unresolved: the next step is re-concluding with proof-conclusion", () => {
    // gps-mentor runs only on request (issue #2951), so an uncritiqued summary
    // is not a step. A summary on an open question was written while blocked,
    // and the resolve belongs to proof-conclusion, not question-selection.
    const d = doc({ proof_summaries: [{ id: "ps_001", question_id: Q }] });
    const s = questionStatus(d, question());
    expect(s.state).toBe("concluded");
    expect(s.nextStep).toBe("proof-conclusion — concluded while blocked: re-conclude this question's proof summary");
    expect(s.nextStep).not.toMatch(/gps-mentor/);
  });

  it("concluded AND resolved, with no critique, has nothing outstanding", () => {
    const d = doc({
      questions: [question({ status: "resolved" })],
      proof_summaries: [{ id: "ps_001", question_id: Q }],
    });
    const s = questionStatus(d, question({ status: "resolved" }));
    expect(s.state).toBe("concluded");
    expect(s.nextStep).toBeNull();
  });

  it("critiqued: every summary carries a live proof-critique verdict", () => {
    const d = doc({
      proof_summaries: [{ id: "ps_001", question_id: Q }],
      evaluations: [{ id: "ev_1", focus: "proof-critique", target_id: "ps_001", superseded_by: null }],
    });
    const s = questionStatus(d, question());
    expect(s.state).toBe("critiqued");
    // An on-demand critique does not change what is outstanding: concluding
    // again, which proof-conclusion owns.
    expect(s.nextStep).toBe("proof-conclusion — concluded while blocked: re-conclude this question's proof summary");
  });

  it("critiqued AND resolved has nothing outstanding", () => {
    const d = doc({
      questions: [question({ status: "resolved" })],
      proof_summaries: [{ id: "ps_001", question_id: Q }],
      evaluations: [{ id: "ev_1", focus: "proof-critique", target_id: "ps_001", superseded_by: null }],
    });
    const s = questionStatus(d, question({ status: "resolved" }));
    expect(s.state).toBe("critiqued");
    expect(s.nextStep).toBeNull();
  });

  it("a superseded verdict does not advance the state", () => {
    const d = doc({
      proof_summaries: [{ id: "ps_001", question_id: Q }],
      evaluations: [{ id: "ev_1", focus: "proof-critique", target_id: "ps_001", superseded_by: "ev_2" }],
    });
    expect(questionStatus(d, question()).state).toBe("concluded");
  });

  it("a non-critique evaluation does not count", () => {
    const d = doc({
      proof_summaries: [{ id: "ps_001", question_id: Q }],
      evaluations: [{ id: "ev_1", focus: "on-demand", target_id: "ps_001", superseded_by: null }],
    });
    expect(questionStatus(d, question()).state).toBe("concluded");
  });
});

describe("questionStatus — conflicts outrank everything", () => {
  it("a not_proved summary blocked by an open conflict routes to conflict-resolution, not back to proof-conclusion", () => {
    // The re-conclude arm sits below the conflict arm, so a question concluded
    // while blocked cannot loop between proof-conclusion and the router.
    const d = doc({
      proof_summaries: [{ id: "ps_001", question_id: Q, tier: "not_proved" }],
      conflicts: [{ id: "c_001", status: "unresolved", blocks_question_ids: [Q] }],
    });
    const s = questionStatus(d, question());
    expect(s.nextStep).toMatch(/^conflict-resolution — unresolved c_001/);
    expect(s.nextStep).not.toMatch(/proof-conclusion/);
  });

  it("a question concluded twice while blocked names no summary id (#4661)", () => {
    const d = doc({
      proof_summaries: [
        { id: "ps_001", question_id: Q, tier: "not_proved" },
        { id: "ps_004", question_id: Q, tier: "not_proved" },
      ],
    });
    expect(questionStatus(d, question()).nextStep).toBe(
      "proof-conclusion — concluded while blocked: re-conclude this question's proof summary",
    );
  });

  it("a conflict blocking this question is the next step", () => {
    const d = doc({
      proof_summaries: [{ id: "ps_001", question_id: Q }],
      conflicts: [{ id: "c_001", status: "unresolved", blocks_question_ids: [Q] }],
    });
    const s = questionStatus(d, question());
    expect(s.openConflictIds).toEqual(["c_001"]);
    expect(s.nextStep).toMatch(/conflict-resolution.*c_001/);
  });

  it("a conflict over one of this question's assertions also counts", () => {
    const d = doc({
      assertions: [{ id: "a_1", extracted_for_question_ids: [Q] }],
      conflicts: [{ id: "c_002", status: "unresolved", competing_assertion_ids: ["a_1", "a_9"] }],
    });
    expect(questionStatus(d, question()).openConflictIds).toEqual(["c_002"]);
  });

  it("a resolved conflict does not block", () => {
    const d = doc({ conflicts: [{ id: "c_001", status: "resolved", blocks_question_ids: [Q] }] });
    expect(questionStatus(d, question()).openConflictIds).toEqual([]);
  });

  it("an unrelated conflict does not block", () => {
    const d = doc({ conflicts: [{ id: "c_003", status: "unresolved", blocks_question_ids: ["q_999"] }] });
    expect(questionStatus(d, question()).openConflictIds).toEqual([]);
  });

  it("a conflict over another question's assertion does not block this one", () => {
    // The scope guard. `conflictBlocksQuestion` is shared with the completion
    // gate, which passes the PROJECT-WIDE tied-assertion set; this ladder must
    // pass only THIS question's. Both are `Set<string>`, so TypeScript cannot
    // tell them apart and every other vector here passes either way — hand the
    // wrong set in and `openConflictIds` reports every open conflict in the
    // project against every question, which is what `project_context` renders.
    const d = doc({
      assertions: [{ id: "a_1", extracted_for_question_ids: ["q_999"] }],
      conflicts: [{ id: "c_004", status: "unresolved", competing_assertion_ids: ["a_1"] }],
    });
    const s = questionStatus(d, question());
    expect(s.openConflictIds).toEqual([]);
    expect(s.nextStep).not.toMatch(/conflict-resolution/);
  });
});

describe("questionStatus — a question with no linked assertion routes to person-evidence", () => {
  const extracted = (...ids: string[]) => ids.map((id) => ({ id, extracted_for_question_ids: [Q] }));

  it("extracted assertions and no person_evidence at all are the next step", () => {
    // LZJF-J13 (issue #3177): 15 assertions, 0 links, and the router went on to
    // exhaustiveness and a Probable proof.
    const s = questionStatus(doc({ assertions: extracted("a_1", "a_2", "a_3") }), question());
    expect(s.state).toBe("evidence-gathered");
    expect(s.nextStep).toBe("person-evidence — none of this question's 3 assertions is linked to a person");
  });

  const link = (rationale: string, extra: Record<string, unknown> = {}) => ({
    id: "pe_1", assertion_id: "a_1", person_id: "I1", confidence: "speculative", match_score: null, rationale, superseded_by: null, ...extra,
  });

  it("an unchecked attachment link still counts as none; a speculative link the researcher confirmed does not (#3516)", () => {
    const attachment = questionStatus(doc({ assertions: extracted("a_1"), person_evidence: [link(ATTACHMENT_LINK_RATIONALE)] }), question());
    expect(attachment.nextStep).toMatch(/^person-evidence/);
    const confirmed = questionStatus(
      doc({ assertions: extracted("a_1"), person_evidence: [link("The researcher confirmed this weak match.")] }),
      question(),
    );
    expect(confirmed.nextStep ?? "").not.toMatch(/^person-evidence/);
  });

  it("the researcher-confirmed speculative link satisfies the rung and not the proof gate; the rationale alone is not an attachment", () => {
    const confirmed = link("The researcher confirmed this weak match.");
    expect(countsForProofGate(confirmed)).toBe(false);
    expect(isAttachmentLink(link(ATTACHMENT_LINK_RATIONALE))).toBe(true);
    expect(isAttachmentLink(link(ATTACHMENT_LINK_RATIONALE, { confidence: "probable" }))).toBe(false);
    expect(isAttachmentLink(link(ATTACHMENT_LINK_RATIONALE, { match_score: 0.8 }))).toBe(false);
  });

  it("the unlinked-proof gate refuses a proof resting only on speculative links, and accepts one link that is not", () => {
    const research = (pe: any[]) => ({ assertions: [{ id: "a_1" }], person_evidence: pe });
    const proof = { id: "ps_001", tier: "probable", supporting_assertion_ids: ["a_1"] };
    expect(unlinkedProofInvariants(proof, research([link(ATTACHMENT_LINK_RATIONALE)])).join(" ")).toMatch(/not speculative/);
    expect(unlinkedProofInvariants(proof, research([link("checked", { confidence: "probable", match_score: 0.9 })]))).toEqual([]);
  });

  it("one linked assertion clears it, though its household members stay unlinked", () => {
    const d = doc({
      assertions: extracted("a_1", "a_2", "a_3"),
      person_evidence: [{ assertion_id: "a_1", person_id: "I1" }],
    });
    expect(questionStatus(d, question()).nextStep).toMatch(/^research-exhaustiveness/);
  });

  it("a link to another question's assertion does not clear this one", () => {
    const d = doc({
      assertions: [...extracted("a_1"), { id: "a_9", extracted_for_question_ids: ["q_999"] }],
      person_evidence: [{ assertion_id: "a_9", person_id: "I1" }],
    });
    expect(questionStatus(d, question()).nextStep).toMatch(/^person-evidence/);
  });

  it("a superseded link does not count as a link", () => {
    const d = doc({
      assertions: extracted("a_1"),
      person_evidence: [{ id: "pe_1", assertion_id: "a_1", person_id: "I1", superseded_by: "pe_2" }],
    });
    expect(questionStatus(d, question()).nextStep).toMatch(/^person-evidence/);
  });

  it("a registered unresolved conflict still outranks it", () => {
    const d = doc({
      assertions: extracted("a_1"),
      conflicts: [{ id: "c_1", status: "unresolved", competing_assertion_ids: ["a_1"] }],
    });
    expect(questionStatus(d, question()).nextStep).toMatch(/^conflict-resolution — unresolved c_1/);
  });

  it("it outranks competing parent sets, which the routing table lists after it", () => {
    const tree = {
      relationships: ["I2", "I3", "I4"].map((p) => ({ type: "ParentChild", parent: p, child: "I1" })),
    };
    const d = doc({ project: { subject_person_ids: ["I1"] }, assertions: extracted("a_1") });
    const s = questionStatus(d, question(), tree);
    expect(s.competingParentSets).toHaveLength(1);
    expect(s.nextStep).toMatch(/^person-evidence/);
  });

  it("once a proof summary exists it is no longer the next step", () => {
    // The proof write is where an unlinked conclusion is refused; re-opening a
    // concluded question from the ladder would be advice nobody can act on.
    const d = doc({
      assertions: extracted("a_1"),
      proof_summaries: [{ id: "ps_001", question_id: Q }],
    });
    expect(questionStatus(d, question()).nextStep).toMatch(/^proof-conclusion — concluded while blocked/);
  });

  it("a question with no assertions yet is not affected", () => {
    expect(questionStatus(doc({ localities: [{ id: "loc_001" }] }), question()).nextStep).toBe("research-plan");
  });
});

describe("questionStatus — the resolved-with-no-summary case", () => {
  it("is surfaced as a prompt, not treated as complete", () => {
    // The completion gate lets this pass vacuously on purpose. Advising on it
    // is the right half of that split: prompt, never refuse.
    const d = doc({ questions: [question({ status: "resolved" })] });
    const s = questionStatus(d, question({ status: "resolved" }));
    expect(s.nextStep).toMatch(/proof-conclusion/);
  });
});

describe("questionStates", () => {
  it("returns one entry per question, in document order", () => {
    const d = {
      ...doc(),
      questions: [{ id: "q_001", status: "open" }, { id: "q_002", status: "open" }, { bad: true }],
      // A one-item plan, because a plan with an empty `items` is invalid.
      // `questionStates` never validates, so this fixture cannot fail on it —
      // which is exactly why it is worth not teaching the shape here.
      plans: [{ id: "pl_1", question_id: "q_002", items: [{ id: "pli_001" }] }],
    };
    const all = questionStates(d);
    expect(all.map((s) => s.id)).toEqual(["q_001", "q_002"]);
    expect(all[0].state).toBe("framed");
    expect(all[1].state).toBe("planned");
  });

  it("tolerates a document with no questions at all", () => {
    expect(questionStates({})).toEqual([]);
    expect(questionStates(null)).toEqual([]);
  });

  // storedStatus (#2108 / #2031). `state` is DERIVED from the documents,
  // `storedStatus` is REPORTED from the question. The pair disagreeing is the
  // case the field exists for, so the first test is the one that matters.
  it("storedStatus reports questions[].status even when state disagrees with it", () => {
    const d = doc({ proof_summaries: [{ id: "ps_001", question_id: Q }] });
    const s = questionStatus(d, question({ status: "in_progress" }));
    // Derived from the summary...
    expect(s.state).toBe("concluded");
    // ...while the question itself still says otherwise. Both are correct.
    expect(s.storedStatus).toBe("in_progress");
  });

  it("storedStatus is null when the question carries no status key", () => {
    // A literal, NOT the `question()` helper: the helper always sets
    // `status: "open"`, and spreading `{ status: undefined }` over it leaves the
    // key present, which is the not-a-string case below rather than this one.
    expect(questionStatus(doc(), { id: Q }).storedStatus).toBeNull();
  });

  it("storedStatus is null when status is present but not a string", () => {
    expect(questionStatus(doc(), question({ status: 42 })).storedStatus).toBeNull();
    expect(questionStatus(doc(), question({ status: {} })).storedStatus).toBeNull();
    expect(questionStatus(doc(), question({ status: null })).storedStatus).toBeNull();
  });

  it("storedStatus is present on a resolved question, not only open ones", () => {
    const s = questionStatus(doc(), question({ status: "resolved" }));
    expect(s.storedStatus).toBe("resolved");
  });
});

describe("questionStatus — unregistered disagreements route to conflict-resolution", () => {
  const birthplace = (id: string, place: string, extra: Record<string, unknown> = {}) => ({
    id, fact_type: "birthplace", place, extracted_for_question_ids: [Q], ...extra,
  });
  const linked = (...ids: string[]) => ids.map((id) => ({ assertion_id: id, person_id: "I2" }));

  it("two linked birthplaces that disagree, with conflicts[] empty, are the next step", () => {
    const d = doc({
      assertions: [birthplace("a_1", "England"), birthplace("a_2", "Alabama"), birthplace("a_3", "Alabama")],
      person_evidence: linked("a_1", "a_2", "a_3"),
    });
    const s = questionStatus(d, question());
    expect(s.unregisteredDisagreements).toEqual([
      { personId: "I2", fact: "birth place", assertionIds: ["a_1", "a_2", "a_3"] },
    ]);
    expect(s.nextStep).toMatch(/^conflict-resolution — unregistered disagreement: an unnamed person's birth place \(a_1, a_2, a_3\)/);
  });

  it("a birth's place and a birthplace assertion compare as one fact", () => {
    const d = doc({
      assertions: [
        { id: "a_1", fact_type: "birth", place: "Ireland", date: "~1845", extracted_for_question_ids: [Q] },
        birthplace("a_2", "Pennsylvania"),
      ],
      person_evidence: linked("a_1", "a_2"),
    });
    expect(questionStatus(d, question()).unregisteredDisagreements[0]?.fact).toBe("birth place");
  });

  it("a conflict of any status naming the pair covers it", () => {
    for (const status of ["unresolved", "resolved", "moot"]) {
      const d = doc({
        assertions: [birthplace("a_1", "England"), birthplace("a_2", "Alabama")],
        person_evidence: linked("a_1", "a_2"),
        conflicts: [{ id: "c_1", status, competing_assertion_ids: ["a_1", "a_2"] }],
      });
      expect(questionStatus(d, question()).unregisteredDisagreements).toEqual([]);
    }
  });

  it("a conflict naming only one side of the pair does not cover it", () => {
    const d = doc({
      assertions: [birthplace("a_1", "England"), birthplace("a_2", "Alabama")],
      person_evidence: linked("a_1", "a_2"),
      conflicts: [{ id: "c_1", status: "resolved", competing_assertion_ids: ["a_1", "a_9"] }],
    });
    expect(questionStatus(d, question()).unregisteredDisagreements).toHaveLength(1);
  });

  it("a less specific place that the other contains is agreement, not a conflict", () => {
    const d = doc({
      assertions: [
        birthplace("a_1", "England"),
        birthplace("a_2", "x", { standard_place: "England, United Kingdom" }),
        birthplace("a_3", "Mississippi, United States"),
        birthplace("a_4", "Jasper, Mississippi, United States"),
      ],
      person_evidence: [
        ...linked("a_1", "a_2"),
        { assertion_id: "a_3", person_id: "I4" },
        { assertion_id: "a_4", person_id: "I4" },
      ],
    });
    expect(questionStatus(d, question()).unregisteredDisagreements).toEqual([]);
  });

  it("standardization renames and omitted countries are not disagreements", () => {
    const d = doc({
      assertions: [
        birthplace("a_1", "Dundee, Forfarshire, Scotland", { standard_place: "Dundee, Forfarshire, Scotland, United Kingdom" }),
        birthplace("a_2", "Forfarshire, Scotland", { standard_place: "Angus, Scotland, United Kingdom" }),
        birthplace("a_3", "Russia", { standard_place: "Russia" }),
        birthplace("a_4", "Selz, near Odessa, Russia (now Ukraine)", { standard_place: "Selz, Odessa, Kherson, Russian Empire" }),
      ],
      person_evidence: [
        ...linked("a_1", "a_2"),
        { assertion_id: "a_3", person_id: "I5" },
        { assertion_id: "a_4", person_id: "I5" },
      ],
    });
    expect(questionStatus(d, question()).unregisteredDisagreements).toEqual([]);
  });

  it("birth years within the census tolerance agree; beyond it they disagree", () => {
    const birth = (id: string, date: string) => ({ id, fact_type: "birth", date, extracted_for_question_ids: [Q] });
    const near = doc({
      assertions: [birth("a_1", "1819"), birth("a_2", "1821"), birth("a_3", "about 1820")],
      person_evidence: linked("a_1", "a_2", "a_3"),
    });
    expect(questionStatus(near, question()).unregisteredDisagreements).toEqual([]);
    const far = doc({
      assertions: [birth("a_1", "1819"), birth("a_2", "1811")],
      person_evidence: linked("a_1", "a_2"),
    });
    expect(questionStatus(far, question()).unregisteredDisagreements).toEqual([
      { personId: "I2", fact: "birth year", assertionIds: ["a_1", "a_2"] },
    ]);
  });

  it("a bounded date is a span: a year inside it agrees, one beyond its far end disagrees", () => {
    const birth = (id: string, standard_date: string) =>
      ({ id, fact_type: "birth", date: "x", standard_date, extracted_for_question_ids: [Q] });
    for (const other of ["1847", "Bef 1845", "Abt 1849"]) {
      const inside = doc({
        assertions: [birth("a_1", "Bet 1836 and 1848"), birth("a_2", other)],
        person_evidence: linked("a_1", "a_2"),
      });
      expect(questionStatus(inside, question()).unregisteredDisagreements).toEqual([]);
    }
    const beyond = doc({
      assertions: [birth("a_1", "Bet 1836 and 1848"), birth("a_2", "1851")],
      person_evidence: linked("a_1", "a_2"),
    });
    expect(questionStatus(beyond, question()).unregisteredDisagreements).toEqual([
      { personId: "I2", fact: "birth year", assertionIds: ["a_1", "a_2"] },
    ]);
  });

  it("Edmond's three bounded dates do not disagree with a year inside their bounds", () => {
    const birth = (id: string, date: string, standard_date?: string) =>
      ({ id, fact_type: "birth", date, ...(standard_date ? { standard_date } : {}), extracted_for_question_ids: [Q] });
    const cases: Array<[ReturnType<typeof birth>, string]> = [
      [birth("a_1", "between 1836 and 1848"), "1845"],
      [birth("a_1", "after 1870, before 1880"), "1878"],
      [birth("a_1", "Bef 1880", "Bef 1880"), "1876"],
    ];
    for (const [bounded, year] of cases) {
      const d = doc({ assertions: [bounded, birth("a_2", year)], person_evidence: linked("a_1", "a_2") });
      expect(questionStatus(d, question()).unregisteredDisagreements).toEqual([]);
    }
  });

  it("a one-sided date does not disagree on its open side", () => {
    const birth = (id: string, standard_date: string) =>
      ({ id, fact_type: "birth", date: "x", standard_date, extracted_for_question_ids: [Q] });
    for (const [open, year] of [["Bef 1880", "1850"], ["Aft 1870", "1890"]]) {
      const d = doc({ assertions: [birth("a_1", open), birth("a_2", year)], person_evidence: linked("a_1", "a_2") });
      expect(questionStatus(d, question()).unregisteredDisagreements).toEqual([]);
    }
  });

  it("birth years exactly three apart disagree", () => {
    const birth = (id: string, date: string) => ({ id, fact_type: "birth", date, extracted_for_question_ids: [Q] });
    const d = doc({ assertions: [birth("a_1", "1819"), birth("a_2", "1822")], person_evidence: linked("a_1", "a_2") });
    expect(questionStatus(d, question()).unregisteredDisagreements).toHaveLength(1);
  });

  it("assertions linked to different persons, or not vital facts, never disagree", () => {
    const d = doc({
      assertions: [
        birthplace("a_1", "England"),
        birthplace("a_2", "Alabama"),
        { id: "a_3", fact_type: "residence", place: "Jasper", extracted_for_question_ids: [Q] },
        { id: "a_4", fact_type: "residence", place: "Smith", extracted_for_question_ids: [Q] },
      ],
      person_evidence: [
        { assertion_id: "a_1", person_id: "I2" },
        { assertion_id: "a_2", person_id: "I3" },
        { assertion_id: "a_3", person_id: "I1" },
        { assertion_id: "a_4", person_id: "I1" },
      ],
    });
    expect(questionStatus(d, question()).unregisteredDisagreements).toEqual([]);
  });

  it("a superseded link no longer ties its assertion to the old person", () => {
    const d = doc({
      assertions: [birthplace("a_1", "England"), birthplace("a_2", "Ohio")],
      person_evidence: [
        { id: "pe_1", assertion_id: "a_1", person_id: "I2", superseded_by: null },
        { id: "pe_2", assertion_id: "a_2", person_id: "I2", superseded_by: "pe_3" },
        { id: "pe_3", assertion_id: "a_2", person_id: "I3", superseded_by: null },
      ],
    });
    expect(questionStatus(d, question()).unregisteredDisagreements).toEqual([]);
  });

  it("a disagreement wholly within another question's assertions does not route this one", () => {
    const d = doc({
      assertions: [
        birthplace("a_1", "England", { extracted_for_question_ids: ["q_999"] }),
        birthplace("a_2", "Alabama", { extracted_for_question_ids: ["q_999"] }),
      ],
      person_evidence: linked("a_1", "a_2"),
    });
    expect(questionStatus(d, question()).unregisteredDisagreements).toEqual([]);
  });

  it("a registered unresolved conflict still outranks an unregistered one", () => {
    const d = doc({
      assertions: [birthplace("a_1", "England"), birthplace("a_2", "Alabama")],
      person_evidence: linked("a_1", "a_2"),
      conflicts: [{ id: "c_9", status: "unresolved", blocks_question_ids: [Q] }],
    });
    expect(questionStatus(d, question()).nextStep).toMatch(/unresolved c_9/);
  });
});

describe("questionStatus — competing parent sets route to hypothesis-tracking", () => {
  const tree = {
    persons: [],
    relationships: ["I2", "I3", "I4", "I5"].map((p) => ({ type: "ParentChild", parent: p, child: "I1" })),
  };
  const withSubject = (extra: Record<string, unknown> = {}) =>
    doc({
      project: { subject_person_ids: ["I1"] },
      assertions: [{ id: "a_1", extracted_for_question_ids: [Q] }],
      person_evidence: [{ assertion_id: "a_1", person_id: "I1" }],
      ...extra,
    });

  it("a subject with four parents and no hypotheses is the next step", () => {
    const s = questionStatus(withSubject(), question(), tree);
    expect(s.competingParentSets).toEqual([{ personId: "I1", parentIds: ["I2", "I3", "I4", "I5"] }]);
    expect(s.nextStep).toMatch(/^hypothesis-tracking — competing parent sets: an unnamed person \(an unnamed person, /);
  });

  it("two hypotheses related to the question clear it", () => {
    const hyps = [
      { id: "h_1", related_question_ids: [Q] },
      { id: "h_2", related_question_ids: [Q] },
    ];
    expect(questionStatus(withSubject({ hypotheses: hyps }), question(), tree).competingParentSets).toEqual([]);
  });

  it("one parent couple is not competing", () => {
    const t = { relationships: tree.relationships.slice(0, 2) };
    expect(questionStatus(withSubject(), question(), t).competingParentSets).toEqual([]);
  });

  it("only birth parents count: Step, Adoptive, Foster and Guardian do not, in any casing", () => {
    const rel = (parent: string, subtype?: string) =>
      ({ type: "ParentChild", parent, child: "I1", ...(subtype ? { subtype } : {}) });
    for (const subtype of ["Step", "step", "Adoptive", "Foster", "Guardian"]) {
      const t = { relationships: [rel("I2"), rel("I3"), rel("I4", subtype)] };
      expect(questionStatus(withSubject(), question(), t).competingParentSets).toEqual([]);
    }
    const biological = { relationships: [rel("I2"), rel("I3", "Biological"), rel("I4", "biological")] };
    expect(questionStatus(withSubject(), question(), biological).competingParentSets).toEqual([
      { personId: "I1", parentIds: ["I2", "I3", "I4"] },
    ]);
  });

  it("three birth parents are already competing", () => {
    const t = { relationships: tree.relationships.slice(0, 3) };
    expect(questionStatus(withSubject(), question(), t).competingParentSets).toEqual([
      { personId: "I1", parentIds: ["I2", "I3", "I4"] },
    ]);
  });

  it("one related hypothesis does not clear it", () => {
    const hyps = [{ id: "h_1", related_question_ids: [Q] }];
    expect(questionStatus(withSubject({ hypotheses: hyps }), question(), tree).competingParentSets).toHaveLength(1);
  });

  it("a person outside the question's scope is not reported", () => {
    const d = doc({ assertions: [{ id: "a_1", extracted_for_question_ids: [Q] }] });
    expect(questionStatus(d, question(), tree).competingParentSets).toEqual([]);
  });

  it("a person reached only through a superseded link is not in scope", () => {
    const d = doc({
      assertions: [{ id: "a_1", extracted_for_question_ids: [Q] }],
      person_evidence: [{ id: "pe_1", assertion_id: "a_1", person_id: "I1", superseded_by: "pe_2" }],
    });
    expect(questionStatus(d, question(), tree).competingParentSets).toEqual([]);
  });

  it("without a tree it reports nothing", () => {
    expect(questionStatus(withSubject(), question()).competingParentSets).toEqual([]);
  });
});

/**
 * Issue #4659: linked persons nothing ties to a subject — inferred kinship —
 * route to hypothesis-tracking. Scenario fixtures are read from disk so the
 * cases the issue names are the committed documents, not hand copies.
 */
describe("questionStatus — unlinked kin routes to hypothesis-tracking", () => {
  const SCENARIOS = join(resolve(__dirname, "../../../../.."), "eval/fixtures/scenarios");
  const load = (scenario: string): { research: any; tree: any } => ({
    research: JSON.parse(readFileSync(join(SCENARIOS, scenario, "research.json"), "utf-8")),
    tree: JSON.parse(readFileSync(join(SCENARIOS, scenario, "tree.gedcomx.json"), "utf-8")),
  });
  const SIBLINGS = "unregistered-sibling-premise-scopes-searches";
  const KIN = /^hypothesis-tracking — unlinked kin/;
  const step = (research: any, tree: any, qid = Q): string | null =>
    questionStatus(research, research.questions.find((q: any) => q.id === qid), tree).nextStep;

  it("fires on the sibling-premise scenario, naming I2 and I3 by name", () => {
    const { research, tree } = load(SIBLINGS);
    expect(step(research, tree)).toBe("hypothesis-tracking — unlinked kin: Nora Stowers, Lois E. Stowers");
  });

  it("fires on the marriage-only scenario, whose parents have no child link", () => {
    const { research, tree } = load("flynn-marriage-only-no-child-link");
    expect(step(research, tree)).toBe("hypothesis-tracking — unlinked kin: Thomas Flynn, Mary Doyle");
  });

  it("is silent when the tree records the relationship (the subject's recorded parent)", () => {
    const { research, tree } = load("flynn-household-skeleton");
    expect(step(research, tree)).not.toMatch(KIN);
  });

  it("is silent when rival hypotheses relate to the question", () => {
    const { research, tree } = load("flynn-parentage-open");
    expect(step(research, tree)).not.toMatch(KIN);
  });

  it("is silent before a subject is set", () => {
    const { research, tree } = load("england-census-timeline");
    expect(research.project.subject_person_ids ?? null).toBeNull();
    expect(step(research, tree)).not.toMatch(KIN);
    const s = load(SIBLINGS);
    s.research.project.subject_person_ids = ["I99"];
    expect(step(s.research, s.tree)).not.toMatch(KIN);
  });

  it("a hypothesis related to this question silences it; one related to another does not", () => {
    const s = load(SIBLINGS);
    s.research.hypotheses = [{ id: "h_001", related_question_ids: ["q_999"] }];
    expect(step(s.research, s.tree)).toMatch(KIN);
    s.research.hypotheses = [{ id: "h_001", related_question_ids: [Q] }];
    expect(step(s.research, s.tree)).not.toMatch(KIN);
  });

  it("a person sharing a record with the subject is not inferred kin", () => {
    const s = load(SIBLINGS);
    const i2Record = s.research.assertions.find((a: any) => a.id === "a_001").record_id;
    s.research.assertions.push({ ...s.research.assertions[0], id: "a_900", record_id: i2Record });
    s.research.person_evidence.push({ id: "pe_900", assertion_id: "a_900", person_id: "I1" });
    expect(step(s.research, s.tree)).toBe("hypothesis-tracking — unlinked kin: Lois E. Stowers");
  });

  it("with no record_id, a shared source_id is the shared record, and a different one is not", () => {
    const s = load(SIBLINGS);
    for (const a of s.research.assertions) delete a.record_id;
    s.research.assertions.push({ ...s.research.assertions[0], id: "a_900", source_id: "src_900" });
    s.research.person_evidence.push({ id: "pe_900", assertion_id: "a_900", person_id: "I1" });
    expect(step(s.research, s.tree)).toBe("hypothesis-tracking — unlinked kin: Nora Stowers, Lois E. Stowers");
    s.research.assertions.find((a: any) => a.id === "a_900").source_id = "src_001";
    expect(step(s.research, s.tree)).not.toMatch(KIN);
  });

  it("a relationship path of any length or direction ties a person to the subject", () => {
    const paths: any[][] = [
      [{ type: "Couple", person1: "I2", person2: "I1" }],
      [{ type: "ParentChild", parent: "I1", child: "I2" }],
      [
        { type: "ParentChild", parent: "I2", child: "I4" },
        { type: "ParentChild", parent: "I4", child: "I1" },
      ],
    ];
    for (const relationships of paths) {
      const s = load(SIBLINGS);
      s.tree.persons.push({ id: "I4" });
      s.tree.relationships = relationships;
      expect(step(s.research, s.tree)).toBe("hypothesis-tracking — unlinked kin: Lois E. Stowers");
    }
  });

  it("a superseded link, or a person absent from the tree, is not a candidate", () => {
    const s = load(SIBLINGS);
    for (const pe of s.research.person_evidence) if (pe.person_id === "I3") pe.superseded_by = "pe_999";
    expect(step(s.research, s.tree)).toBe("hypothesis-tracking — unlinked kin: Nora Stowers");
    const t = load(SIBLINGS);
    t.tree.persons = t.tree.persons.filter((p: any) => p.id !== "I3");
    expect(step(t.research, t.tree)).toBe("hypothesis-tracking — unlinked kin: Nora Stowers");
  });

  it("is silent with no tree and on a resolved question", () => {
    const { research, tree } = load(SIBLINGS);
    expect(step(research, null)).not.toMatch(KIN);
    research.questions[0].status = "resolved";
    expect(step(research, tree)).not.toMatch(KIN);
  });

  it("competing parent sets and open conflicts outrank it", () => {
    const s = load(SIBLINGS);
    s.tree.relationships = ["I5", "I6", "I7"].map((parent) => ({ type: "ParentChild", parent, child: "I1" }));
    s.research.person_evidence.push({ id: "pe_900", assertion_id: "a_001", person_id: "I1" });
    expect(step(s.research, s.tree)).toMatch(/^hypothesis-tracking — competing parent sets: Elizabeth Stouer \(an unnamed person, /);
    const c = load(SIBLINGS);
    c.research.conflicts = [{ id: "c_001", status: "unresolved", competing_assertion_ids: ["a_001", "a_005"] }];
    expect(step(c.research, c.tree)).toMatch(/^conflict-resolution/);
  });

  it("names no tree id, so the researcher is never shown one (#4669)", () => {
    const s = load(SIBLINGS);
    expect(step(s.research, s.tree)).not.toMatch(/\b[FINRS]\d+\b/);
    s.tree.persons.find((p: any) => p.id === "I3").names = [];
    expect(step(s.research, s.tree)).toBe(
      "hypothesis-tracking — unlinked kin: Nora Stowers, an unnamed person",
    );
  });
});

/**
 * Issue #4692: a partly-linked question none of whose links reaches the project
 * subject routes to person-evidence (ut_research_pe7, flynn-household-skeleton).
 */
describe("questionStatus — a partly-linked question that never reaches the subject", () => {
  const SCENARIOS = join(resolve(__dirname, "../../../../.."), "eval/fixtures/scenarios");
  const load = (scenario: string): { research: any; tree: any } => ({
    research: JSON.parse(readFileSync(join(SCENARIOS, scenario, "research.json"), "utf-8")),
    tree: JSON.parse(readFileSync(join(SCENARIOS, scenario, "tree.gedcomx.json"), "utf-8")),
  });
  const PE7 = "flynn-household-skeleton";
  const UNREACHED = /^person-evidence — \d+ of this question's \d+ assertions are unlinked/;
  const step = (research: any, tree: any): string | null =>
    questionStatus(research, research.questions[0], tree).nextStep;

  it("fires on pe7: six of seven unlinked and the one link is the head, not the subject", () => {
    const { research, tree } = load(PE7);
    expect(step(research, tree)).toBe(
      "person-evidence — 6 of this question's 7 assertions are unlinked and none of its " +
        "links reaches the project subject (Patrick Flynn)",
    );
  });

  it("is silent on a partly-linked household once a link names the subject", () => {
    const { research, tree } = load(PE7);
    research.person_evidence.push({ ...research.person_evidence[0], id: "pe_900", assertion_id: "a_002", person_id: "I1" });
    expect(step(research, tree)).not.toMatch(UNREACHED);
  });

  it("stops once every assertion is linked, though the subject is still absent from the record", () => {
    const { research, tree } = load(PE7);
    for (const a of research.assertions.slice(1)) {
      research.person_evidence.push({ ...research.person_evidence[0], id: `pe_${a.id}`, assertion_id: a.id, person_id: "I2" });
    }
    expect(step(research, tree)).not.toMatch(UNREACHED);
  });

  it("stops once every leftover assertion is rejected against the subject, so it cannot loop", () => {
    const { research, tree } = load(PE7);
    const leftovers = research.assertions.slice(1);
    research.rejected_links = [{ id: "rj_1", assertion_id: leftovers[0].id, person_id: "I1", created: "2026-11-24" }];
    expect(step(research, tree)).toBe(
      "person-evidence — 5 of this question's 7 assertions are unlinked and none of its " +
        "links reaches the project subject (Patrick Flynn)",
    );
    research.rejected_links = leftovers.map((a: any, i: number) => ({
      id: `rj_${i + 1}`, assertion_id: a.id, person_id: "I1", created: "2026-11-24",
    }));
    expect(step(research, tree)).not.toMatch(UNREACHED);
  });

  it("still fires when the leftover assertions are rejected against someone other than the subject", () => {
    const { research, tree } = load(PE7);
    research.rejected_links = research.assertions.slice(1).map((a: any, i: number) => ({
      id: `rj_${i + 1}`, assertion_id: a.id, person_id: "I2", created: "2026-11-24",
    }));
    expect(step(research, tree)).toMatch(UNREACHED);
  });

  it("is silent when no subject is a tree person", () => {
    const { research, tree } = load(PE7);
    research.project.subject_person_ids = ["PID-TODO"];
    expect(step(research, tree)).not.toMatch(UNREACHED);
    research.project.subject_person_ids = null;
    expect(step(research, tree)).not.toMatch(UNREACHED);
  });
});

/**
 * Section B's "not exhaustive" choice.
 *
 * The search stopped on RESOURCES rather than on a finding, so neither
 * searching on nor concluding is wrong, and only the researcher can say which.
 * All four conditions have to hold, and each rules out a different wrong
 * routing — so each gets its own case where exactly that one is missing.
 */
describe("questionStatus — the researcher's choice (section B)", () => {
  const SPENT = {
    stopped_because: "resources_spent",
    justification: null,
    log_entry_ids: ["log_1"],
    stop_criteria: null,
    not_reached: [],
  };
  const spent = (extra: Record<string, unknown> = {}) =>
    question({ search_stop: { ...SPENT, ...extra } });
  /** A plan whose one item is done, and the log entry that did it. */
  const settled = (itemStatus = "completed") => ({
    plans: [
      {
        id: "pl_1",
        question_id: Q,
        status: "active",
        items: [{ id: "pli_1", status: itemStatus, repository: "FamilySearch" }],
      },
    ],
    log: [{ id: "log_1", plan_item_id: "pli_1", tool: "record_search", outcome: "partial" }],
  });

  it("fires when all four hold, and defaults to research-plan", () => {
    const s = questionStatus(doc(settled()), spent());
    expect(s.nextStep).toBe(
      "researcher's choice: research-plan or proof-conclusion (default research-plan)",
    );
  });

  it("defaults to research-plan when the overturn risk is high — a named source could change the answer", () => {
    for (const justification of [
      "Overturn risk: high — the 1880 probate packet is unsearched.",
      "overturn risk: HIGH",
      "Overturn risk: lowish? no — high",
    ]) {
      const s = questionStatus(doc(settled()), spent({ justification }));
      expect(s.nextStep, justification).toMatch(/\(default research-plan\)$/);
    }
  });

  it("defaults to proof-conclusion when the overturn risk is low", () => {
    const s = questionStatus(
      doc(settled()),
      spent({ justification: "Overturn risk: low — two independent sources agree." }),
    );
    expect(s.nextStep).toMatch(/\(default proof-conclusion\)$/);
  });

  it("a justification with no Overturn risk prefix still defaults to research-plan", () => {
    // Older stops wrote free prose here. Defaulting those to conclude would end
    // questions early on a document that never made that judgement.
    const s = questionStatus(doc(settled()), spent({ justification: "Ran out of budget." }));
    expect(s.nextStep).toMatch(/\(default research-plan\)$/);
  });

  it("does not fire on any other stop reason — those are findings, not budgets", () => {
    for (const reason of ["blocked_by_conflict", "criteria_met", "premise_invalidated"]) {
      const s = questionStatus(doc(settled()), spent({ stopped_because: reason }));
      expect(s.nextStep, reason).not.toMatch(/researcher's choice/);
    }
  });

  it("does not fire once a proof summary exists — the question is concluded", () => {
    const d = doc({
      ...settled(),
      proof_summaries: [{ id: "ps_1", question_id: Q, tier: "probable" }],
    });
    expect(questionStatus(d, spent()).nextStep).not.toMatch(/researcher's choice/);
  });

  it("does not fire while a plan item is still open — the search has not stopped", () => {
    for (const status of ["planned", "in_progress"]) {
      const d = doc(settled(status));
      expect(questionStatus(d, spent()).nextStep, status).not.toMatch(/researcher's choice/);
    }
  });

  it("does not fire when a log entry of the question is not listed in the stop", () => {
    // The stop was written before that search was weighed, so it does not
    // describe the state the choice would be made from.
    const d: any = doc(settled());
    d.log.push({ id: "log_2", plan_item_id: "pli_1", tool: "record_search", outcome: "positive" });
    expect(questionStatus(d, spent()).nextStep).not.toMatch(/researcher's choice/);
  });

  // ── the closing-entry half: why a plain plan_item_id filter is not enough ──

  const HANDOFF_URL = "https://www.ancestry.com/search/?name=Flynn";
  const handOff = (captureReceived: boolean) => ({
    id: "log_1",
    plan_item_id: "pli_1",
    tool: "external_site",
    outcome: "partial",
    external_site: {
      site: "ancestry",
      url_generated: HANDOFF_URL,
      capture_received: captureReceived,
    },
  });
  const upload = (id: string) => ({
    // The researcher's upload. It carries NO plan_item_id, which is exactly why
    // filtering the log by plan_item_id alone would never see it.
    id,
    plan_item_id: null,
    tool: "external_site",
    outcome: "positive",
    external_site: { site: "ancestry", url_generated: HANDOFF_URL, capture_received: true },
  });
  const oneItem = (status: string, log: any[]) => ({
    plans: [{ id: "pl_1", question_id: Q, status: "active", items: [{ id: "pli_1", status }] }],
    log,
  });

  it("an item waiting only on an upload does not keep the choice from firing", () => {
    // Section I: the researcher is the blocker. Counting it as open would park
    // the question behind a hand-off nobody inside the project can close.
    const d = doc(oneItem("in_progress", [handOff(false)]));
    expect(questionStatus(d, spent()).nextStep).toMatch(/researcher's choice/);
  });

  it("an upload that closes a hand-off and is NOT listed in the stop blocks the choice", () => {
    // The entry carries no plan_item_id, so it is matched by URL. Without that
    // match the upload could never undo a choice the stop predates, and the
    // question would sit at the choice forever.
    const d = doc(oneItem("completed", [handOff(true), upload("log_2")]));
    expect(questionStatus(d, spent()).nextStep).not.toMatch(/researcher's choice/);
  });

  it("the same upload listed in the stop lets the choice fire", () => {
    const d = doc(oneItem("completed", [handOff(true), upload("log_2")]));
    expect(questionStatus(d, spent({ log_entry_ids: ["log_1", "log_2"] })).nextStep).toMatch(
      /researcher's choice/,
    );
  });

  it("an unrelated upload to a different URL is not this question's to account for", () => {
    const elsewhere = {
      ...upload("log_2"),
      external_site: {
        site: "ancestry",
        url_generated: "https://example.test/other",
        capture_received: true,
      },
    };
    const d = doc(oneItem("completed", [handOff(true), elsewhere]));
    expect(questionStatus(d, spent()).nextStep).toMatch(/researcher's choice/);
  });
});

describe("questionStatus — ending on an unsettled conflict (section E, decision 12)", () => {
  // Once a conflict cannot be settled and nothing is left to search, re-running
  // conflict-resolution weighs the same evidence forever. `weighed_log_entry_ids`
  // is what tells "already weighed" from "new evidence to weigh".
  const plan = (status: string) => ({
    id: "pl_1", question_id: Q, status: "active",
    items: [{ id: "pli_1", status }],
  });
  const log = [
    { id: "log_1", plan_item_id: "pli_1", tool: "record_search", outcome: "positive" },
    { id: "log_2", plan_item_id: "pli_1", tool: "record_search", outcome: "negative" },
  ];
  const conflict = (extra: Record<string, unknown> = {}) => ({
    id: "c_1", status: "unresolved", blocks_question_ids: [Q],
    independence_analysis: "Both trace to the same informant.",
    weighed_log_entry_ids: ["log_1", "log_2"],
    ...extra,
  });
  const settled = (extra: Record<string, unknown> = {}) =>
    doc({ plans: [plan("completed")], log, conflicts: [conflict()], ...extra });

  it("an analysed conflict that has weighed every entry, nothing open, routes to proof-conclusion", () => {
    const s = questionStatus(settled(), question());
    expect(s.nextStep).toMatch(/^proof-conclusion — unsettled conflict c_1/);
  });

  it("once the not_proved conflict summary exists, nothing further is due", () => {
    const d = settled({
      proof_summaries: [{ id: "ps_1", question_id: Q, tier: "not_proved", shortfall: "conflict" }],
    });
    expect(questionStatus(d, question()).nextStep).toBeNull();
  });

  it("a summary of another shortfall is not the terminal marker", () => {
    const d = settled({
      proof_summaries: [{ id: "ps_1", question_id: Q, tier: "not_proved", shortfall: "gap" }],
    });
    expect(questionStatus(d, question()).nextStep).toMatch(/^proof-conclusion/);
  });

  it("one log entry the weighed list does not cover sends it back to conflict-resolution", () => {
    const d = settled({
      log: [...log, { id: "log_3", plan_item_id: "pli_1", tool: "record_search", outcome: "positive" }],
    });
    expect(questionStatus(d, question()).nextStep).toMatch(/^conflict-resolution — unresolved c_1/);
  });

  it("a researcher's upload closing a hand-off is evidence the list must cover too", () => {
    const url = "https://example.org/search?q=x";
    const d = settled({
      log: [
        ...log,
        { id: "log_3", plan_item_id: "pli_1", tool: "external_site", outcome: "partial",
          external_site: { site: "ancestry", url_generated: url, capture_received: false } },
        { id: "log_4", tool: "external_site", outcome: "positive",
          external_site: { site: "ancestry", url_generated: url, capture_received: true } },
      ],
      conflicts: [conflict({ weighed_log_entry_ids: ["log_1", "log_2", "log_3"] })],
    });
    expect(questionStatus(d, question()).nextStep).toMatch(/^conflict-resolution/);
  });

  it("does not fire while a plan item is still open", () => {
    // With the conflict already analysed this is section E's OTHER arm. Here it
    // asks for EXTRACTION, not the search: `log_1` is a positive entry no
    // assertion cites, so the record that may settle the conflict is already in
    // hand. Re-running the search that found it would find it again.
    const d = doc({ plans: [plan("planned")], log, conflicts: [conflict()] });
    const step = questionStatus(d, question()).nextStep;
    expect(step).not.toMatch(/unsettled conflict/);
    expect(step).toMatch(/^extraction /);
  });

  it("routes to the search once nothing is left to extract", () => {
    const d = doc({
      plans: [plan("planned")],
      log: [{ id: "log_2", plan_item_id: "pli_1", tool: "record_search", outcome: "negative" }],
      conflicts: [conflict({ weighed_log_entry_ids: ["log_2"] })],
    });
    expect(questionStatus(d, question()).nextStep).toBe("search-records");
  });

  it("never names a search that is waiting on the researcher's upload", () => {
    // The rung DECIDED to fire from the set that skips upload-waiting items
    // (`hasOpenWork`) and then PICKED from one that did not, so it named a
    // hand-off `awaitingUser` already lists -- a link the router is told never
    // to raise again, which stalled the question until the upload arrived.
    const d = doc({
      plans: [{
        id: "pl_1", question_id: Q, status: "active",
        items: [
          { id: "pli_1", status: "in_progress", sequence: 1, repository: "Ancestry" },
          { id: "pli_2", status: "planned", sequence: 2, repository: "FamilySearch" },
        ],
      }],
      log: [{
        id: "log_9", plan_item_id: "pli_1", tool: "external_site", outcome: "partial",
        external_site: {
          site: "ancestry", url_generated: "https://example.test/s?q=1",
          capture_received: false,
        },
      }],
      conflicts: [conflict({ weighed_log_entry_ids: ["log_9"] })],
    });
    expect(questionStatus(d, question()).nextStep).toBe("search-records");
  });

  it("a blank independence_analysis is not analysed, for either rung", () => {
    // `Boolean("   ")` is true. One rung used that and its complement required a
    // trimmed string, so a whitespace analysis routed to a search from one and
    // to conflict-resolution from the other.
    const blank = conflict({ independence_analysis: "   " });
    const open = doc({ plans: [plan("planned")], log, conflicts: [blank] });
    expect(questionStatus(open, question()).nextStep).toMatch(/^conflict-resolution/);
    const closed = doc({ plans: [plan("completed")], log, conflicts: [blank] });
    expect(questionStatus(closed, question()).nextStep).toMatch(/^conflict-resolution/);
  });

  it("does not fire on a conflict never analysed, or one with no weighed list", () => {
    for (const c of [conflict({ independence_analysis: null }), conflict({ weighed_log_entry_ids: undefined })]) {
      const d = doc({ plans: [plan("completed")], log, conflicts: [c] });
      expect(questionStatus(d, question()).nextStep).toMatch(/^conflict-resolution/);
    }
  });

  it("an unanalysed conflict beside an analysed one still goes to conflict-resolution first", () => {
    const d = settled({
      conflicts: [conflict(), conflict({ id: "c_2", independence_analysis: "" })],
    });
    expect(questionStatus(d, question()).nextStep).toMatch(/^conflict-resolution/);
  });

  it("the same holds for a question already exhaustive_declared", () => {
    const s = questionStatus(settled(), question({ status: "exhaustive_declared" }));
    expect(s.nextStep).toMatch(/^proof-conclusion — unsettled conflict/);
  });
});

describe("questionStatus — a conflict that wants new evidence (section E)", () => {
  const openPlan = (repository = "FamilySearch") => ({
    id: "pl_1",
    question_id: Q,
    status: "active",
    items: [{ id: "pli_1", status: "planned", sequence: 1, repository }],
  });
  const analysed = (extra: Record<string, unknown> = {}) => ({
    id: "cf_1",
    status: "unresolved",
    blocks_question_ids: [Q],
    independence_analysis: "Both trace to the same compiled abstract.",
    ...extra,
  });

  it("routes to the search once every open conflict has been analysed", () => {
    // Without this the conflict rung fires forever and the items the route PRs
    // ask research-plan to write never run -- the loop they would introduce.
    const d = doc({ plans: [openPlan()], log: [], conflicts: [analysed()] });
    expect(questionStatus(d, question()).nextStep).toBe("search-records");
  });

  it("names search-external-sites when the decisive item is not FamilySearch", () => {
    // The plan writes this arm as "the next step is search-records", right for
    // a FamilySearch item and wrong for an Ancestry one: the router would spawn
    // the wrong agent. The item is asked, as the dispatch arm already does.
    const d = doc({ plans: [openPlan("Ancestry")], log: [], conflicts: [analysed()] });
    expect(questionStatus(d, question()).nextStep).toBe(
      "search-external-sites — pli_1 (Ancestry)",
    );
  });

  it("an unanalysed conflict goes to conflict-resolution first, even beside an analysed one", () => {
    const d = doc({
      plans: [openPlan()],
      log: [],
      conflicts: [analysed(), analysed({ id: "cf_2", independence_analysis: null })],
    });
    expect(questionStatus(d, question()).nextStep).toBe(
      "conflict-resolution — unresolved cf_1, cf_2",
    );
  });

  it("does not fire with no open item — that is the unsettled arm's case", () => {
    const d = doc({
      plans: [{ ...openPlan(), items: [{ id: "pli_1", status: "completed", repository: "FamilySearch" }] }],
      log: [],
      conflicts: [analysed()],
    });
    expect(questionStatus(d, question()).nextStep).not.toBe("search-records");
  });

  it("an item waiting only on an upload is not an open item here either", () => {
    // Section I. Counting it would route forever to a search nobody can run.
    const d = doc({
      plans: [{
        ...openPlan("Ancestry"),
        items: [{ id: "pli_1", status: "in_progress", repository: "Ancestry" }],
      }],
      log: [{
        id: "log_9",
        plan_item_id: "pli_1",
        tool: "external_site",
        outcome: "partial",
        external_site: {
          site: "ancestry",
          url_generated: "https://example.test/s?q=9",
          capture_received: false,
        },
      }],
      conflicts: [analysed()],
    });
    expect(questionStatus(d, question()).nextStep).toMatch(/^conflict-resolution/);
  });

  it("an uncited entry on a closed item does not hold the search on extraction", () => {
    // An inconclusive `partial` stays uncited for good, and so does the search
    // entry behind a record `extraction_append` read. Counting either would
    // name extraction on every pass and the new item would never run.
    const d = doc({
      plans: [
        { id: "pl_0", question_id: Q, status: "completed",
          items: [{ id: "pli_0", status: "completed", sequence: 1, repository: "FamilySearch" }] },
        openPlan(),
      ],
      log: [{ id: "log_1", plan_item_id: "pli_0", tool: "record_search", outcome: "partial" }],
      conflicts: [analysed()],
    });
    expect(questionStatus(d, question()).nextStep).toBe("search-records");
  });

  it("a search whose record was extracted does not route to extraction again", () => {
    // The conflict round's own item, completed by extraction_append, which cites
    // its read (`log_2`) and leaves the search that found the record uncited.
    const d = doc({
      plans: [{
        id: "pl_1", question_id: Q, status: "active",
        items: [
          { id: "pli_1", status: "completed", sequence: 1, repository: "FamilySearch" },
          { id: "pli_2", status: "planned", sequence: 2, repository: "FamilySearch" },
        ],
      }],
      log: [
        { id: "log_1", plan_item_id: "pli_1", tool: "record_search", outcome: "positive" },
        { id: "log_2", tool: "record_read", outcome: "positive" },
      ],
      assertions: [{ id: "a_9", log_entry_id: "log_2", extracted_for_question_ids: [Q] }],
      conflicts: [analysed()],
    });
    expect(questionStatus(d, question()).nextStep).toBe("search-records");
  });

  it("a record found by an item still in progress goes to extraction first", () => {
    const d = doc({
      plans: [{ ...openPlan(), items: [{ id: "pli_1", status: "in_progress", sequence: 1, repository: "FamilySearch" }] }],
      log: [{ id: "log_1", plan_item_id: "pli_1", tool: "record_search", outcome: "positive" }],
      conflicts: [analysed()],
    });
    expect(questionStatus(d, question()).nextStep).toMatch(/^extraction /);
  });
});

describe("questionStatus — an item searched with nothing found is not searched again", () => {
  const conflict = {
    id: "cf_1",
    status: "unresolved",
    blocks_question_ids: [Q],
    independence_analysis: "The certificate and the memorial disagree on the place.",
  };
  const plans = (items: Record<string, unknown>[]) => [{ id: "pl_1", question_id: Q, status: "active", items }];
  const searched = (id: string, ...outcomes: string[]) =>
    outcomes.map((outcome, n) => ({ id: `log_${id}_${n}`, plan_item_id: id, tool: "record_search", outcome }));

  it("a conflict whose evidence searches all came back empty disposes of them, then goes to exhaustiveness", () => {
    // kenneth-quass-death, 2026-11-26: pli_004 was searched nine times because the
    // conflict arm kept naming the in_progress item search-records leaves after a nil.
    const d = doc({
      plans: plans([
        { id: "pli_4", status: "in_progress", sequence: 4, repository: "FamilySearch" },
        { id: "pli_6", status: "in_progress", sequence: 6, repository: "FamilySearch" },
      ]),
      log: [...searched("pli_4", "negative", "negative"), ...searched("pli_6", "negative")],
      conflicts: [conflict],
    });
    // Disposed first: an in_progress item holds the declaration, hasOpenWork, the
    // unsettled-conflict ending and the new-question gate.
    expect(questionStatus(d, question()).nextStep).toBe(
      "research-plan — dispose of pli_4, pli_6 (searched, nothing found), then research-exhaustiveness and proof-conclusion",
    );
  });

  it("names the next item still to search, past one searched with nothing found", () => {
    const d = doc({
      plans: plans([
        { id: "pli_4", status: "in_progress", sequence: 4, repository: "FamilySearch" },
        { id: "pli_7", status: "planned", sequence: 7, repository: "Ancestry" },
      ]),
      log: searched("pli_4", "negative"),
      conflicts: [conflict],
    });
    expect(questionStatus(d, question()).nextStep).toBe("search-external-sites — pli_7 (Ancestry)");
  });

  it("an item whose search errored is searched again", () => {
    const d = doc({
      plans: plans([{ id: "pli_4", status: "in_progress", sequence: 4, repository: "FamilySearch" }]),
      log: searched("pli_4", "negative", "error"),
      conflicts: [conflict],
    });
    expect(questionStatus(d, question()).nextStep).toBe("search-records");
  });

  it("an fs_hints item searched with nothing found still goes back to search-hints", () => {
    const d = doc({
      plans: plans([{ id: "pli_h", status: "in_progress", sequence: 1, record_type: "fs_hints", repository: "FamilySearch" }]),
      log: searched("pli_h", "negative"),
      conflicts: [conflict],
    });
    expect(questionStatus(d, question()).nextStep).toBe("search-hints — pli_h");
  });

  it("with no conflict, a question whose only item was searched with nothing found disposes of it first", () => {
    const d = doc({
      plans: plans([{ id: "pli_4", status: "in_progress", sequence: 4, repository: "FamilySearch" }]),
      log: searched("pli_4", "negative"),
    });
    expect(questionStatus(d, question()).nextStep).toBe(
      "research-plan — dispose of pli_4 (searched, nothing found), then research-exhaustiveness and proof-conclusion",
    );
  });

  it("once the searched-out items are disposed of, the question goes to exhaustiveness", () => {
    const d = doc({
      plans: plans([{ id: "pli_4", status: "completed", sequence: 4, repository: "FamilySearch" }]),
      log: searched("pli_4", "negative"),
    });
    expect(questionStatus(d, question()).nextStep).toBe("research-exhaustiveness, then proof-conclusion");
  });
});

describe("questionStatus — the dispatch arm skips an item waiting on an upload (section I)", () => {
  it("names the next search past an upload-waiting item, with no conflict open", () => {
    const d = doc({
      plans: [{
        id: "pl_1", question_id: Q, status: "active",
        items: [
          { id: "pli_1", status: "in_progress", sequence: 1, repository: "Ancestry" },
          { id: "pli_2", status: "planned", sequence: 2, repository: "FamilySearch" },
        ],
      }],
      log: [{
        id: "log_9", plan_item_id: "pli_1", tool: "external_site", outcome: "partial",
        external_site: {
          site: "ancestry", url_generated: "https://example.test/s?q=2",
          capture_received: false,
        },
      }],
    });
    expect(questionStatus(d, question()).nextStep).toBe("search-records");
  });
});

describe("questionStatus — owed-finding arms (issue #3032 Stage 1b)", () => {
  const tree = {
    persons: [
      { id: "I1", gender: "Male", names: [{ id: "N1", given: "John" }] },
      { id: "I2", gender: "Male", names: [{ id: "N2", given: "Pedro" }] },
    ],
    relationships: [],
  };
  const father = {
    claim: "father", proof_tier: "probable", supporting_assertion_ids: ["a_1"],
    relationship: { type: "ParentChild", parent: "I2", child: "I1" },
  };
  const concluded = (claims: any[]) =>
    doc({
      questions: [question({ status: "resolved" })],
      assertions: [{ id: "a_1", record_id: "r", extracted_for_question_ids: [Q] }],
      proof_summaries: [{ id: "ps_001", question_id: Q, tier: "probable", claims }],
    });

  it("an unencoded claim reports the encode step", () => {
    const s = questionStatus(concluded([father]), question({ status: "resolved" }), tree);
    expect(s.nextStep).toBe("proof-conclusion — encode father");
  });

  it("an encoded claim reports nothing, and with no tree the arm is skipped", () => {
    const encoded = { ...tree, relationships: [{ id: "R1", type: "ParentChild", parent: "I2", child: "I1" }] };
    expect(questionStatus(concluded([father]), question({ status: "resolved" }), encoded).nextStep).toBeNull();
    expect(questionStatus(concluded([father]), question({ status: "resolved" })).nextStep).toBeNull();
  });

  it("a supported hypothesis with no summary routes to proof-conclusion", () => {
    const d = doc({
      assertions: [{ id: "a_1", record_id: "r", extracted_for_question_ids: [Q] }],
      hypotheses: [{ id: "h_001", status: "supported", related_question_ids: [Q] }],
      person_evidence: [{ id: "pe_001", assertion_id: "a_1", person_id: "I1", confidence: "confident", superseded_by: null }],
    });
    expect(questionStatus(d, question(), tree).nextStep).toBe(
      "proof-conclusion — a supported hypothesis has no proof summary on a related question",
    );
  });

  it("a supported hypothesis does not jump ahead of a planned search", () => {
    const d = doc({
      plans: [{ id: "pl_001", question_id: Q, status: "active", items: [{ id: "pli_001", status: "planned", sequence: 1, repository: "FamilySearch", record_type: "census" }] }],
      assertions: [{ id: "a_1", record_id: "r", extracted_for_question_ids: [Q] }],
      hypotheses: [{ id: "h_001", status: "supported", related_question_ids: [Q] }],
      person_evidence: [{ id: "pe_001", assertion_id: "a_1", person_id: "I1", confidence: "confident", superseded_by: null }],
    });
    expect(questionStatus(d, question(), tree).nextStep ?? "").not.toMatch(/^proof-conclusion — hypothesis/);
  });
});

/** Issue #4669: the main thread repeats `nextStep` to the researcher, so no
 *  scenario's next step may name a tree id. The spawns carry the ids. */
describe("questionStatus — no next step names a tree id", () => {
  const SCENARIOS = join(resolve(__dirname, "../../../../.."), "eval/fixtures/scenarios");
  const scenarios = readdirSync(SCENARIOS).filter(
    (d) => existsSync(join(SCENARIOS, d, "research.json")) && existsSync(join(SCENARIOS, d, "tree.gedcomx.json")),
  );

  it("covers the scenarios that reach a person-naming step", () => {
    expect(scenarios.length).toBeGreaterThan(50);
  });

  it.each(scenarios)("%s", (scenario) => {
    const read = (f: string): any => JSON.parse(readFileSync(join(SCENARIOS, scenario, f), "utf-8"));
    const steps = questionStates(read("research.json"), read("tree.gedcomx.json")).map((q) => q.nextStep ?? "");
    for (const step of steps) expect(step).not.toMatch(/\b[FINRS]\d+\b/);
  });

  it.each([
    ["research-unregistered-census-conflicts", "unregistered disagreement: "],
    ["research-competing-parent-sets-no-hypotheses", "competing parent sets: "],
    ["unregistered-sibling-premise-scopes-searches", "unlinked kin: "],
    ["flynn-household-skeleton", "reaches the project subject ("],
  ])("%s names each person as the names map gives", (scenario, step) => {
    const read = (f: string): any => JSON.parse(readFileSync(join(SCENARIOS, scenario, f), "utf-8"));
    const tree = read("tree.gedcomx.json");
    const names = new Map<string, string | null>(tree.persons.map((p: any) => [p.id, `Shown${p.id.slice(1)}`]));
    const next = questionStates(read("research.json"), tree, names)[0].nextStep ?? "";
    expect(next).toContain(step);
    expect(next).toMatch(/Shown\d/);
    for (const p of tree.persons) {
      const preferred = preferredDisplayName(p);
      if (preferred) expect(next).not.toContain(preferred);
    }
  });

});
