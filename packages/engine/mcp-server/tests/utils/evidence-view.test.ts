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
    // cruz-corona-ancestry run-2026-09-21_23-54-48, ark:/61903/1:1:XSF1-89NS: the
    // groom's and the bride's marriage assertions are each linked only to their
    // own spouse, name no related role, and agree on date and place.
    const rec = "ark:/61903/1:1:XSF1-89NS";
    const marriage = { fact_type: "marriage", date: "1941-02-21", place: "Parácuaro, Michoacán, México" };
    const r = research(
      rec,
      [
        { id: "a_001", record_role: "groom", fact_type: "name", value: "Mauro Cruz" },
        { id: "a_004", record_role: "groom", value: "Married Esperanza Ramirez at Parácuaro, Michoacán, México, 21 February 1941", ...marriage },
        { id: "a_013", record_role: "bride", fact_type: "name", value: "Esperanza Ramirez" },
        { id: "a_016", record_role: "bride", value: "Married Mauro Cruz at Parácuaro, Michoacán, México, 21 February 1941", ...marriage },
      ],
      [["a_001", "I1", "confident"], ["a_004", "I1", "confident"], ["a_013", "I4", "probable"], ["a_016", "I4", "probable"]],
    );
    expect(rels(evidenceView(r, tree("I1", "I4")))).toEqual([{ type: "Couple", person1: "I1", person2: "I4" }]);
    // Each naming the other side's role joins them too, with no date or place.
    const named = structuredClone(r);
    for (const a of named.assertions as any[]) {
      if (a.fact_type !== "marriage") continue;
      delete a.date;
      delete a.place;
      a.structured_value = { related_person_role: a.record_role === "groom" ? "bride" : "groom" };
    }
    expect(rels(evidenceView(named, tree("I1", "I4")))).toEqual([{ type: "Couple", person1: "I1", person2: "I4" }]);
  });

  it("does not join two people who each married someone else on one record", () => {
    // An obituary: the deceased's own 1920 marriage, and the daughter's 1950 one.
    const rec = "obituary:smith-1960";
    const r = research(
      rec,
      [
        { id: "a_001", record_role: "deceased", fact_type: "name", value: "John Smith" },
        { id: "a_002", record_role: "deceased", fact_type: "marriage", date: "1920", place: "Columbus, Ohio" },
        { id: "a_003", record_role: "daughter", fact_type: "name", value: "Mary Jones" },
        { id: "a_004", record_role: "daughter", fact_type: "marriage", date: "1950", place: "Dayton, Ohio" },
      ],
      [["a_001", "D", "probable"], ["a_002", "D", "probable"], ["a_003", "M", "probable"], ["a_004", "M", "probable"]],
    );
    expect(rels(evidenceView(r, tree("D", "M")))).toEqual([]);
    // Naming a role that is not the other side does not join them either.
    const husband = structuredClone(r);
    (husband.assertions[3] as any).structured_value = { related_person_role: "husband" };
    (husband.assertions[3] as any).date = "1920";
    (husband.assertions[3] as any).place = "Columbus, Ohio";
    expect(rels(evidenceView(husband, tree("D", "M")))).toEqual([]);
  });

  it("does not join two husbands when two couples on a census carry marriages", () => {
    // Head and wife married 1880, the son and his wife 1905; only the two men are in the tree.
    const rec = "ark:/61903/1:1:CENS-TWO";
    const r = research(
      rec,
      [
        { id: "a_001", record_role: "head", fact_type: "name", value: "Adam Hale" },
        { id: "a_002", record_role: "head", fact_type: "marriage", date: "1880", place: "Ohio" },
        { id: "a_003", record_role: "wife", fact_type: "marriage", date: "1880", place: "Ohio" },
        { id: "a_004", record_role: "son", fact_type: "name", value: "Ben Hale" },
        { id: "a_005", record_role: "son", fact_type: "marriage", date: "1905", place: "Ohio" },
        { id: "a_006", record_role: "daughter_in_law", fact_type: "marriage", date: "1905", place: "Ohio" },
      ],
      [["a_001", "A", "probable"], ["a_002", "A", "probable"], ["a_004", "B", "probable"], ["a_005", "B", "probable"]],
    );
    expect(rels(evidenceView(r, tree("A", "B")))).toEqual([]);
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

  it("hides a relationship whose related party a denied identity claim covers", () => {
    // A baptism: the child's own assertion names the father; the denial is the father's.
    const rec = "ark:/61903/1:1:BAPT-001";
    const base = research(
      rec,
      [
        { id: "a_001", record_role: "child", fact_type: "name", value: "Anna Weber" },
        { id: "a_002", record_role: "child", fact_type: "relationship", value: "child of Georg Weber", structured_value: { relationship_type: "child", related_person_role: "father" } },
        { id: "a_003", record_role: "father", fact_type: "name", value: "Georg Weber" },
      ],
      [["a_001", "C", "probable"], ["a_002", "C", "probable"], ["a_002", "F", "probable"], ["a_003", "F", "probable"]],
    );
    expect(rels(evidenceView(base, tree("C", "F")))).toEqual([{ type: "ParentChild", parent: "F", child: "C" }]);
    const deny = (identity: object) => ({
      ...base,
      proof_summaries: [{ id: "ps_001", claims: [{ claim: "not him", proof_tier: "probable", polarity: "denied", identity }] }],
    });
    const denied = deny({ record_id: rec, party: "father", person: "F" });
    expect(rels(evidenceView(denied, tree("C", "F")))).toEqual([]);
    expect(rels(evidenceView(denied, tree("C", "F"), { includeHidden: true }))).toEqual([
      { type: "ParentChild", parent: "F", child: "C", hidden: "denied" },
    ]);
    // With no related role named, the related party is the one F is linked to on the record.
    const unnamed = deny({ record_id: rec, party: "father", person: "F" });
    delete (unnamed.assertions[1] as any).structured_value;
    expect(rels(evidenceView(unnamed, tree("C", "F")))).toEqual([]);
    // A denial of the father for another person leaves the edge.
    expect(rels(evidenceView(deny({ record_id: rec, party: "father", person: "X" }), tree("C", "F")))).toHaveLength(1);
    // A denial that F is another party of the record, while he is linked as the father, leaves the edge.
    const sibling = research(
      rec,
      [
        ...base.assertions,
        { id: "a_004", record_role: "child_2", fact_type: "name", value: "Peter Weber" },
      ],
      [["a_001", "C", "probable"], ["a_002", "C", "probable"], ["a_002", "F", "probable"], ["a_003", "F", "probable"]],
    );
    delete (sibling.assertions[1] as any).structured_value;
    const elsewhere = { ...sibling, proof_summaries: [{ id: "ps_001", claims: [{ claim: "not him", proof_tier: "probable", polarity: "denied", identity: { record_id: rec, party: "child_2", person: "F" } }] }] };
    expect(rels(evidenceView(elsewhere, tree("C", "F")))).toEqual([{ type: "ParentChild", parent: "F", child: "C" }]);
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

  it("rebuilds without one record, so no value or label from it survives", () => {
    // Record X: the 1891 census (Edwin's birth ~1853 in Staffordshire, Hannah
    // only implied as John's mother). Record Y: a later record giving Edwin's birth
    // with no date or place, and stating Hannah is John's mother.
    const base = research(CENSUS, censusAssertions, censusLinks);
    const y = "ark:/61903/1:1:Q27F-Z3WX";
    const onY = (id: string, role: string, fact_type: string, extra: Row = {}) =>
      ({ id, record_id: y, source_id: "src_002", record_role: role, fact_type, value: "", ...extra }) as any;
    base.assertions.push(
      onY("a_100", "head", "birth"),
      onY("a_101", "mother", "name", { value: "Hannah Grice" }),
      onY("a_102", "child", "name", { value: "John Grice" }),
      onY("a_103", "child", "relationship", { structured_value: { relationship_type: "child", related_person_role: "mother" } }),
    );
    base.person_evidence.push(
      { id: "pe_100", assertion_id: "a_100", person_id: "I2", confidence: "probable" },
      { id: "pe_101", assertion_id: "a_101", person_id: "I3", confidence: "probable" },
      { id: "pe_102", assertion_id: "a_102", person_id: "I5", confidence: "probable" },
      { id: "pe_103", assertion_id: "a_103", person_id: "I5", confidence: "probable" },
      { id: "pe_104", assertion_id: "a_103", person_id: "I3", confidence: "probable" },
    );
    const t = tree("I2", "I3", "I5");
    const v = evidenceView(base, t);
    const birthOf = (view: EvidenceView) => view.facts.find((f) => f.personId === "I2" && f.fact.type === "Birth")!;
    expect(birthOf(v).fact).toMatchObject({ date: "~1853", place: "Staffordshire, England" });
    expect(birthOf(v).evidence.map((e) => e.recordId)).toEqual([CENSUS, y]);
    expect(rels(v)).toContainEqual({ type: "ParentChild", parent: "I3", child: "I5" });

    const withoutX = withoutRecord(base, t, CENSUS);
    expect(birthOf(withoutX).fact).toEqual({ type: "Birth" });
    expect(birthOf(withoutX).evidence).toEqual([{ assertionId: "a_100", recordId: y }]);
    expect(rels(withoutX)).toEqual([{ type: "ParentChild", parent: "I3", child: "I5" }]);

    // Without Y, Hannah is John's mother only by implication again.
    expect(rels(withoutRecord(base, t, y))).toContainEqual({ type: "ParentChild", parent: "I3", child: "I5", implied: true });
    // The documents are not changed.
    expect(base.assertions.filter((a: any) => a.record_id === CENSUS)).toHaveLength(censusAssertions.length);
  });
});
