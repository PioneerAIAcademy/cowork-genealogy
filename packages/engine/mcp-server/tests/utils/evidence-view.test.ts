// The evidence view (src/utils/evidence-view.ts). Vectors are copied from the
// e2e runs Stage 2 replays (dev/replay-evidence-view.ts), trimmed to the record
// each case turns on, so CI never reads eval/runlogs.

import { describe, expect, it } from "vitest";
import { evidenceView, withoutRecord, type EvidenceView } from "../../src/utils/evidence-view.js";

type Row = Record<string, unknown>;

function research(recordId: string, assertions: Row[], links: Array<[string, string, string]>, extra: Row = {}) {
  return {
    assertions: assertions.map((a) => ({ record_id: recordId, source_id: "src_001", ...a })),
    person_evidence: links.map(([assertion_id, person_id, confidence], i) => ({
      id: `pe_${String(i + 1).padStart(3, "0")}`,
      assertion_id,
      person_id,
      confidence,
    })),
    ...extra,
  };
}

const tree = (...ids: string[]) => ({ persons: ids.map((id) => ({ id, names: [] })), relationships: [] });

const rels = (v: EvidenceView) =>
  v.relationships.map((r) => ({ ...r.relationship, ...(r.implied ? { implied: true } : {}), ...(r.viewOnly ? { viewOnly: true } : {}), ...(r.hidden ? { hidden: r.hidden } : {}) }));

// hannah-earnest-children run-2026-09-21_16-03-36, the 1891 census
// ark:/61903/1:1:WLS8-YZM: Edwin (head, I2), Hannah (wife, I3), John (child_1, I5).
// The record states John is Edwin's son and Hannah Edwin's wife, never that
// Hannah is John's mother.
const CENSUS = "ark:/61903/1:1:WLS8-YZM";
const censusAssertions: Row[] = [
  { id: "a_021", record_role: "head_of_household", fact_type: "name", value: "Edwin Grice", structured_value: { given: "Edwin", surname: "Grice" } },
  { id: "a_022", record_role: "head_of_household", fact_type: "sex", value: "Male" },
  { id: "a_025", record_role: "head_of_household", fact_type: "birth", value: "born circa 1853, Staffordshire, England", date: "~1853", place: "Staffordshire, England", standard_place: "Staffordshire, England, United Kingdom" },
  { id: "a_026", record_role: "head_of_household", fact_type: "residence", value: "Birmingham, Warwickshire, England", date: "1891", place: "Birmingham, Warwickshire, England", standard_place: "Birmingham, Warwickshire, England, United Kingdom" },
  { id: "a_027", record_role: "wife", fact_type: "name", value: "Hannah Grice", structured_value: { given: "Hannah", surname: "Grice" } },
  { id: "a_030", record_role: "wife", fact_type: "birth", value: "born circa 1855, Staffordshire, England", date: "~1855", place: "Staffordshire, England", standard_place: "Staffordshire, England, United Kingdom" },
  { id: "a_031", record_role: "wife", fact_type: "residence", value: "Birmingham, Warwickshire, England", date: "1891", place: "Birmingham, Warwickshire, England", standard_place: "Birmingham, Warwickshire, England, United Kingdom" },
  { id: "a_032", record_role: "wife", fact_type: "relationship", value: "wife of Edwin Grice (head of household)", structured_value: { relationship_type: "spouse", related_person_role: "head_of_household" } },
  { id: "a_033", record_role: "child_1", fact_type: "name", value: "John Grice", structured_value: { given: "John", surname: "Grice" } },
  { id: "a_036", record_role: "child_1", fact_type: "occupation", value: "Bakers Assistant", structured_value: { occupation: "Bakers Assistant" } },
  { id: "a_037", record_role: "child_1", fact_type: "birth", value: "born circa 1877, Staffordshire, England", date: "~1877", place: "Staffordshire, England", standard_place: "Staffordshire, England, United Kingdom" },
  { id: "a_039", record_role: "child_1", fact_type: "relationship", value: "son of Edwin Grice (head of household)", structured_value: { relationship_type: "child", related_person_role: "head_of_household" } },
];
const censusLinks: Array<[string, string, string]> = [
  ["a_021", "I2", "confident"], ["a_022", "I2", "confident"], ["a_025", "I2", "confident"], ["a_026", "I2", "confident"],
  ["a_027", "I3", "probable"], ["a_030", "I3", "probable"], ["a_031", "I3", "probable"],
  ["a_032", "I3", "probable"], ["a_032", "I2", "confident"],
  ["a_033", "I5", "probable"], ["a_036", "I5", "probable"], ["a_037", "I5", "probable"],
  ["a_039", "I5", "probable"], ["a_039", "I2", "confident"],
];

describe("evidenceView — facts", () => {
  it("shows each linked persona's facts on its person, as materialize_facts maps them", () => {
    const v = evidenceView(research(CENSUS, censusAssertions, censusLinks), tree("I2", "I3", "I5"));
    const of = (id: string) => v.facts.filter((f) => f.personId === id).map((f) => [f.fact.type, f.fact.date ?? f.fact.value]);
    expect(of("I2")).toEqual([["Birth", "~1853"], ["Residence", "1891"]]);
    expect(of("I5")).toEqual([["Occupation", "Bakers Assistant"], ["Birth", "~1877"]]);
    // names, sex and relationship assertions are not person facts
    expect(v.facts.every((f) => !["Name", "Sex", "Relationship"].includes(String(f.fact.type)))).toBe(true);
    expect(v.facts.find((f) => f.personId === "I5" && f.fact.type === "Birth")!.evidence).toEqual([
      { assertionId: "a_037", recordId: CENSUS },
    ]);
  });

  it("collapses a record's date and place assertions into one fact, as the persona copy does", () => {
    // robert-lord-children run-2026-09-16_14-15-30, ark:/61903/1:1:X4M4-HG9: the
    // head's birth year and birthplace are two assertions; the copy makes one Birth.
    const rec = "ark:/61903/1:1:X4M4-HG9";
    const r = research(
      rec,
      [
        { id: "a_020", record_role: "child_1", fact_type: "name", value: "James Brierley" },
        { id: "a_022", record_role: "child_1", fact_type: "birth", value: "1895", date: "1895" },
        { id: "a_023", record_role: "child_1", fact_type: "birth", value: "Rochdale, Lancashire, England", place: "Rochdale, Lancashire, England", standard_place: "Rochdale, Lancashire, England, United Kingdom" },
      ],
      [["a_020", "I3", "probable"], ["a_022", "I3", "probable"], ["a_023", "I3", "probable"]],
    );
    const v = evidenceView(r, tree("I3"));
    expect(v.facts).toHaveLength(1);
    expect(v.facts[0].fact).toEqual({
      type: "Birth",
      date: "1895",
      place: "Rochdale, Lancashire, England",
      standard_place: "Rochdale, Lancashire, England, United Kingdom",
    });
    expect(v.facts[0].evidence.map((e) => e.assertionId)).toEqual(["a_022", "a_023"]);
  });

  it("skips negative evidence and retired assertions, and ignores a superseded link", () => {
    const r = research(
      CENSUS,
      [
        { id: "a_037", record_role: "child_1", fact_type: "birth", date: "~1877" },
        { id: "a_038", record_role: "child_1", fact_type: "death", value: "not recorded", record_basis: "absent" },
        { id: "a_040", record_role: "child_1", fact_type: "residence", date: "1891", superseded_by: "retracted" },
      ],
      [["a_037", "I5", "probable"], ["a_038", "I5", "probable"], ["a_040", "I5", "probable"]],
    );
    expect(evidenceView(r, tree("I5")).facts.map((f) => f.fact.type)).toEqual(["Birth"]);
    for (const e of r.person_evidence) (e as any).superseded_by = "pe_009";
    expect(evidenceView(r, tree("I5")).facts).toEqual([]);
  });

  it("does not tie a persona through a link from a two-party assertion alone", () => {
    // a_032 is linked to Edwin too; it is about Hannah, so Hannah's facts stay off Edwin.
    const v = evidenceView(research(CENSUS, censusAssertions, censusLinks), tree("I2", "I3", "I5"));
    expect(v.facts.filter((f) => f.personId === "I2").flatMap((f) => f.evidence.map((e) => e.assertionId))).toEqual([
      "a_025",
      "a_026",
    ]);
  });
});

describe("evidenceView — relationships", () => {
  it("directs a stated relationship by its own party and labels the spouse of a parent implied", () => {
    const v = evidenceView(research(CENSUS, censusAssertions, censusLinks), tree("I2", "I3", "I5"));
    expect(rels(v)).toEqual([
      { type: "Couple", person1: "I2", person2: "I3" },
      { type: "ParentChild", parent: "I2", child: "I5" },
      { type: "ParentChild", parent: "I3", child: "I5", implied: true },
    ]);
  });

  it("shows two parents of one child as co-parents, view-only", () => {
    // creszentia-haas-birth run-2026-09-11_08-49-56, the 1859 marriage
    // ark:/61903/1:1:WXK5-XQN2: the groom (I1) is the child of Johannes (I2) and
    // Maria Anna (I3); the record never says the two married.
    const rec = "ark:/61903/1:1:WXK5-XQN2";
    const r = research(
      rec,
      [
        { id: "a_018", record_role: "groom", fact_type: "name", value: "Franz Klausmann" },
        { id: "a_022", record_role: "groom", fact_type: "relationship", value: "child of Johannes Klausmann", structured_value: { relationship_type: "child", related_person_role: "father_of_groom" } },
        { id: "a_023", record_role: "groom", fact_type: "relationship", value: "child of Maria Anna Danner", structured_value: { relationship_type: "child", related_person_role: "mother_of_groom" } },
        { id: "a_024", record_role: "father_of_groom", fact_type: "name", value: "Johannes Klausmann" },
        { id: "a_026", record_role: "mother_of_groom", fact_type: "name", value: "Maria Anna Danner" },
      ],
      [
        ["a_018", "I1", "probable"],
        ["a_022", "I1", "probable"], ["a_022", "I2", "probable"],
        ["a_023", "I1", "probable"], ["a_023", "I3", "probable"],
        ["a_024", "I2", "probable"], ["a_026", "I3", "probable"],
      ],
    );
    expect(rels(evidenceView(r, tree("I1", "I2", "I3")))).toEqual([
      { type: "ParentChild", parent: "I2", child: "I1" },
      { type: "ParentChild", parent: "I3", child: "I1" },
      { type: "Couple", person1: "I2", person2: "I3", viewOnly: true },
    ]);
  });

  it("joins a couple whose marriage each spouse carries on their own side", () => {
    // cruz-corona-ancestry run-2026-09-21_23-54-48: the groom's and the bride's
    // marriage assertions are each linked only to their own spouse.
    const rec = "ark:/61903/1:1:QGWQ-MCFV";
    const r = research(
      rec,
      [
        { id: "a_001", record_role: "groom", fact_type: "name", value: "Mauro Cruz" },
        { id: "a_004", record_role: "groom", fact_type: "marriage", value: "Married Esperanza Ramirez" },
        { id: "a_013", record_role: "bride", fact_type: "name", value: "Esperanza Ramirez" },
        { id: "a_016", record_role: "bride", fact_type: "marriage", value: "Married Mauro Cruz" },
      ],
      [["a_001", "I1", "confident"], ["a_004", "I1", "confident"], ["a_013", "I4", "probable"], ["a_016", "I4", "probable"]],
    );
    expect(rels(evidenceView(r, tree("I1", "I4")))).toEqual([{ type: "Couple", person1: "I1", person2: "I4" }]);
  });

  it("gives no edge for a link to a person outside the tree", () => {
    const v = evidenceView(research(CENSUS, censusAssertions, censusLinks), tree("I2", "I5"));
    expect(rels(v)).toEqual([{ type: "ParentChild", parent: "I2", child: "I5" }]);
  });
});

describe("evidenceView — Decision 19", () => {
  // robert-lord-children run-2026-09-16_14-15-30, ark:/61903/1:1:X4M4-HG9: the
  // head is linked to GSPY-NFZ only at speculative; the wife (GSPY-LH7) and
  // child_1 (I3) at probable.
  const rec = "ark:/61903/1:1:X4M4-HG9";
  const lord = research(
    rec,
    [
      { id: "a_001", record_role: "head_of_household", fact_type: "name", value: "Robert Brierley" },
      { id: "a_005", record_role: "head_of_household", fact_type: "residence", date: "1911", place: "Rochdale, Lancashire, England" },
      { id: "a_008", record_role: "head_of_household", fact_type: "relationship", value: "husband of Ellen Brierley", structured_value: { relationship_type: "spouse", related_person_role: "wife" } },
      { id: "a_009", record_role: "head_of_household", fact_type: "relationship", value: "father of James Brierley", structured_value: { relationship_type: "parent", related_person_role: "child_1" } },
      { id: "a_012", record_role: "wife", fact_type: "name", value: "Ellen Brierley" },
      { id: "a_016", record_role: "wife", fact_type: "residence", date: "1911", place: "Rochdale, Lancashire, England" },
      { id: "a_018", record_role: "wife", fact_type: "relationship", value: "mother of James Brierley", structured_value: { relationship_type: "parent", related_person_role: "child_1" } },
      { id: "a_020", record_role: "child_1", fact_type: "name", value: "James Brierley" },
    ],
    [
      ["a_001", "GSPY-NFZ", "speculative"], ["a_005", "GSPY-NFZ", "speculative"],
      ["a_008", "GSPY-NFZ", "speculative"], ["a_008", "GSPY-LH7", "probable"],
      ["a_009", "GSPY-NFZ", "speculative"], ["a_009", "I3", "probable"],
      ["a_012", "GSPY-LH7", "probable"], ["a_016", "GSPY-LH7", "probable"],
      ["a_018", "GSPY-LH7", "probable"], ["a_018", "I3", "probable"],
      ["a_020", "I3", "probable"],
    ],
  );
  const lordTree = tree("GSPY-NFZ", "GSPY-LH7", "I3");

  it("hides evidence resting only on a speculative link, and shows it when asked", () => {
    const shown = evidenceView(lord, lordTree);
    expect(shown.facts.map((f) => f.personId)).toEqual(["GSPY-LH7"]);
    expect(rels(shown)).toEqual([{ type: "ParentChild", parent: "GSPY-LH7", child: "I3" }]);

    const all = evidenceView(lord, lordTree, { includeHidden: true });
    expect(all.facts.find((f) => f.personId === "GSPY-NFZ")!.hidden).toBe("speculative");
    expect(rels(all)).toEqual([
      { type: "Couple", person1: "GSPY-LH7", person2: "GSPY-NFZ", hidden: "speculative" },
      { type: "ParentChild", parent: "GSPY-NFZ", child: "I3", hidden: "speculative" },
      { type: "ParentChild", parent: "GSPY-LH7", child: "I3" },
    ]);
  });

  it("hides a persona a live denied identity claim covers, and what rests on it", () => {
    const denied = {
      ...research(CENSUS, censusAssertions, censusLinks),
      proof_summaries: [
        {
          id: "ps_001",
          question_id: "q_001",
          tier: "probable",
          claims: [
            {
              claim: "The 1891 census wife is not Hannah Earnest",
              proof_tier: "probable",
              polarity: "denied",
              identity: { record_id: CENSUS, party: "wife", person: "I3" },
              supporting_assertion_ids: ["a_030"],
            },
          ],
        },
      ],
    };
    const v = evidenceView(denied, tree("I2", "I3", "I5"));
    expect(v.facts.some((f) => f.personId === "I3")).toBe(false);
    // The couple and the implied mother both rest on the wife's persona.
    expect(rels(v)).toEqual([{ type: "ParentChild", parent: "I2", child: "I5" }]);

    const all = evidenceView(denied, tree("I2", "I3", "I5"), { includeHidden: true });
    expect(all.facts.filter((f) => f.personId === "I3").every((f) => f.hidden === "denied")).toBe(true);
    expect(rels(all)).toContainEqual({ type: "ParentChild", parent: "I3", child: "I5", implied: true, hidden: "denied" });
    // A denial naming another person leaves Hannah's link standing.
    const other = structuredClone(denied);
    other.proof_summaries[0].claims[0].identity.person = "I9";
    expect(evidenceView(other, tree("I2", "I3", "I5")).facts.some((f) => f.personId === "I3")).toBe(true);
  });
});

describe("evidenceView — personIds and withoutRecord", () => {
  it("narrows to the rows about the named persons", () => {
    const v = evidenceView(research(CENSUS, censusAssertions, censusLinks), tree("I2", "I3", "I5"), { personIds: ["I3"] });
    expect(new Set(v.facts.map((f) => f.personId))).toEqual(new Set(["I3"]));
    expect(rels(v)).toEqual([
      { type: "Couple", person1: "I2", person2: "I3" },
      { type: "ParentChild", parent: "I3", child: "I5", implied: true },
    ]);
  });

  it("drops one record's evidence, and each row left with none", () => {
    const base = research(CENSUS, censusAssertions, censusLinks);
    const other = "ark:/61903/1:1:Q27F-Z3WX";
    base.assertions.push({ id: "a_100", record_id: other, source_id: "src_002", record_role: "head", fact_type: "birth", date: "~1853" } as any);
    base.person_evidence.push({ id: "pe_100", assertion_id: "a_100", person_id: "I2", confidence: "probable" });
    const v = evidenceView(base, tree("I2", "I3", "I5"));
    const birth = v.facts.find((f) => f.personId === "I2" && f.fact.type === "Birth")!;
    expect(birth.evidence.map((e) => e.recordId)).toEqual([CENSUS, other]);

    const without = withoutRecord(v, CENSUS);
    expect(without.relationships).toEqual([]);
    expect(without.facts).toHaveLength(1);
    expect(without.facts[0].evidence).toEqual([{ assertionId: "a_100", recordId: other }]);
    // The input view is not changed.
    expect(v.facts.find((f) => f.personId === "I2" && f.fact.type === "Birth")!.evidence).toHaveLength(2);
  });
});
