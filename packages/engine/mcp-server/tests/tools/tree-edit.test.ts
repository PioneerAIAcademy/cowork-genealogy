import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { single } from "../helpers/narrow.js";
import { mkdtemp, writeFile, readFile, rm, access, mkdir } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";

// Stub the network place resolver so add_fact/update_fact tests are offline and
// deterministic. The tool calls resolveStandardPlace(place) → standardized name.
// countryConsistency passes through as the REAL implementation (pure, no
// network) so the country-contradiction guard tests below exercise real logic.
vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return {
    ...actual,
    resolveStandardPlace: vi.fn(async (text: string) =>
      text === "Schuylkill County, Pennsylvania" ? "Schuylkill, Pennsylvania, United States" : null,
    ),
    // Offline: every supplied standard_place is one of FamilySearch's, spelled
    // as written, and named by its fact's place text, unless a test says
    // otherwise (the rule's own tests run it on recorded answers).
    familySearchPlace: vi.fn(async (name: string) => ({ fullName: name, places: [{ placeId: "1" }] })),
    textNamesPlace: vi.fn(async () => true),
  };
});

import { treeEdit, checkWarningGate } from "../../src/tools/tree-edit.js";
import {
  configureFsBudget,
  consumeFsBudgetSlot,
  isFsBudgetExhausted,
  __resetFsBudgetForTests,
} from "../../src/utils/fs-budget.js";
import { treeCorrect } from "../../src/tools/tree-correct.js";
import { familySearchPlace, resolveStandardPlace, textNamesPlace } from "../../src/utils/place-resolver.js";
import { validateProject } from "../../src/validation/validator.js";
import { writeProjectFile } from "../helpers/project-files.js";

const minimalResearch = {
  project: { id: "rp_001", objective: "Test", status: "active", created: "2026-01-01", updated: "2026-01-01" },
  questions: [],
  plans: [],
  log: [],
  sources: [],
  assertions: [],
  person_evidence: [],
  conflicts: [],
  hypotheses: [],
  timelines: [],
  proof_summaries: [],
  evaluations: [],
};

/** research.json with one probable summary whose fact claims cover facts of the
 *  given subject and type, so the `primary` rule (Decision 34) admits a flag set
 *  on them. */
const coveredResearch = (...facts: Array<{ subject: unknown; fact_type: string }>) => ({
  ...minimalResearch,
  proof_summaries: [
    {
      id: "ps_001",
      question_id: "q_001",
      tier: "probable",
      claims: facts.map((fact) => ({ claim: fact.fact_type, proof_tier: "probable", supporting_assertion_ids: [], fact })),
    },
  ],
});
const COUPLE_I1_I2 = { person1: "I1", person2: "I2" };

describe("tree_edit", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tree-edit-test-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeProject(tree: any, research: any = minimalResearch) {
    await writeFile(join(dir, "research.json"), JSON.stringify(research, null, 2));
    await writeProjectFile(join(dir, "tree.gedcomx.json"), JSON.stringify(tree, null, 2));
  }
  const readTree = async () => JSON.parse(await readFile(join(dir, "tree.gedcomx.json"), "utf-8"));
  const exists = async (rel: string) => access(join(dir, rel)).then(() => true, () => false);

  const onePerson = () => ({
    persons: [
      {
        id: "I1",
        gender: "Male",
        names: [{ id: "N1", given: "John", surname: "Smith", preferred: true }],
        // Pre-existing (legacy) ref-less fact — tolerated; the delta guard fires
        // only on NEWLY-authored content, never on this one.
        //
        // Born 1820, not 1850: the Couple fixtures below marry I1 in 1843-1852,
        // which against an 1850 birth is a marriage at age -7 to 2. That passed
        // only while hasEarlyMarriage14 could not see a Marriage on the Couple
        // edge. It can now, and tree_edit refuses an unjustified warning, so the
        // fixture has to be a person who could actually have married.
        facts: [{ id: "F1", type: "Birth", date: "1820", primary: true }],
      },
    ],
    relationships: [],
    sources: [],
  });

  // Same person, but the tree carries an S1 source so a NEWLY-authored fact /
  // name / edge can attach a resolvable non-null ref (mandatory-ref guard, §6).
  const onePersonSourced = () => {
    const t = onePerson();
    (t as any).sources = [{ id: "S1", title: "1850 U.S. Federal Census" }];
    return t;
  };

  // GOLDEN anti-regression helper (§6 / Test strategy): every fact/edge a writer
  // AUTHORED in the call carries a non-empty sources[] with a non-null ref that
  // points at an existing tree S-entry. Scoped to WRITTEN content (the ids the op
  // returned), NOT the whole tree — legacy ref-less nodes are tolerated. Asserts
  // the count of ref-less written nodes is 0 (inverts the cruz "0/13 facts carried
  // a ref" leak). merge_tree_persons is excluded from this writer list.
  const assertWrittenNodesHaveRefs = (
    treeDoc: any,
    written: { factIds?: string[]; relationshipIds?: string[] },
  ) => {
    const sourceIds = new Set((treeDoc.sources ?? []).map((s: any) => s.id));
    const allFacts = [
      ...treeDoc.persons.flatMap((p: any) => p.facts ?? []),
      ...treeDoc.relationships.flatMap((r: any) => r.facts ?? []),
    ];
    const hasRef = (node: any) =>
      Array.isArray(node?.sources) &&
      node.sources.length > 0 &&
      node.sources.every((r: any) => r.ref != null && sourceIds.has(r.ref));
    let refless = 0;
    for (const id of written.factIds ?? []) {
      const f = allFacts.find((x: any) => x.id === id);
      expect(f).toBeTruthy();
      if (!hasRef(f)) refless++;
    }
    for (const id of written.relationshipIds ?? []) {
      const rel = treeDoc.relationships.find((x: any) => x.id === id);
      expect(rel).toBeTruthy();
      if (!hasRef(rel)) refless++;
    }
    expect(refless).toBe(0);
  };

  it("add_fact: assigns the next F id, resolves standard_place, swaps the primary, writes only the tree and no .bak", async () => {
    await writeProject(onePersonSourced(), coveredResearch({ subject: "I1", fact_type: "Birth" }));
    const researchBefore = await readFile(join(dir, "research.json"), "utf-8");

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_fact",
      personId: "I1",
      fact: { type: "Birth", date: "1851", place: "Schuylkill County, Pennsylvania", primary: true, sources: [{ ref: "S1" }] },
    });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(single(r).assignedIds?.fact).toBe("F2");
    expect(r.filesWritten).toEqual(["tree.gedcomx.json"]);

    const tree = await readTree();
    const facts = tree.persons[0].facts;
    expect(facts).toHaveLength(2);
    const f2 = facts.find((f: any) => f.id === "F2");
    expect(f2.standard_place).toBe("Schuylkill, Pennsylvania, United States");
    expect(f2.primary).toBe(true);
    // the old Birth lost its primary (one primary per type)
    expect(facts.find((f: any) => f.id === "F1").primary).toBeUndefined();

    expect(await exists("tree.gedcomx.json.bak")).toBe(false);
    expect(await readFile(join(dir, "research.json"), "utf-8")).toBe(researchBefore);
  });

  it("update_fact (tree_correct): merges fields by id and re-resolves standard_place on a place change", async () => {
    await writeProject(onePerson());
    const r = await treeCorrect({
      projectPath: dir,
      operation: "update_fact",
      personId: "I1",
      factId: "F1",
      fact: { date: "1849", place: "Schuylkill County, Pennsylvania" },
    });
    expect(r.ok).toBe(true);
    const f1 = (await readTree()).persons[0].facts[0];
    expect(f1.date).toBe("1849");
    expect(f1.standard_place).toBe("Schuylkill, Pennsylvania, United States");
    expect(f1.id).toBe("F1");
  });

  // ─── #2472: the assertion backlink is stamped, never supplied, and detaches ──

  describe("assertion_id backlink (#2472)", () => {
    const backlinked = () => {
      const t = onePerson();
      (t.persons[0].facts[0] as any).assertion_id = "a_011";
      return t;
    };

    it("update_fact drops the backlink when a correction sets a mirrored attribute, and warns", async () => {
      await writeProject(backlinked());
      const r = single(
        await treeCorrect({
          projectPath: dir,
          operation: "update_fact",
          personId: "I1",
          factId: "F1",
          fact: { date: "1849" },
        }),
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;

      const f1 = (await readTree()).persons[0].facts[0];
      expect(f1.date).toBe("1849");
      expect(f1.assertion_id).toBeUndefined();
      expect(r.validation.warnings.join(" ")).toMatch(/no longer linked to assertion 'a_011'/);
    });

    it("update_fact drops it on a `standard_date` correction too — the trigger is all of FACT_STRING_FIELDS", async () => {
      // `standard_date` is not one of the four mirrored attributes, but a
      // human's standard form must not survive beside a later assertion `date`
      // rewrite landing on the same fact.
      await writeProject(backlinked());
      const r = single(
        await treeCorrect({
          projectPath: dir,
          operation: "update_fact",
          personId: "I1",
          factId: "F1",
          fact: { standard_date: "1849" },
        }),
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect((await readTree()).persons[0].facts[0].assertion_id).toBeUndefined();
    });

    it("update_fact KEEPS the backlink when the correction touches no fact string field", async () => {
      // The other direction: clearing `primary` is not a re-reading of the
      // record, so the fact is still the one that assertion minted.
      await writeProject(backlinked());
      const r = single(
        await treeCorrect({
          projectPath: dir,
          operation: "update_fact",
          personId: "I1",
          factId: "F1",
          fact: { primary: false },
        }),
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const f1 = (await readTree()).persons[0].facts[0];
      expect(f1.primary).toBeUndefined();
      expect(f1.assertion_id).toBe("a_011");
    });

    it("KEEPS the backlink when the op re-states a field at the value it already holds", async () => {
      // The conclude-a-fact shape: `primary` plus an echo of the existing date.
      // Nothing was corrected, so nothing should be detached. 7 of the 31
      // detaching ops in the committed e2e corpus carry `primary` alongside a
      // string field, which is where this rides.
      await writeProject(backlinked());
      const r = single(
        await treeCorrect({
          projectPath: dir,
          operation: "update_fact",
          personId: "I1",
          factId: "F1",
          fact: { date: "1820", primary: true },
        }),
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const f1 = (await readTree()).persons[0].facts[0];
      expect(f1.date).toBe("1820");
      expect(f1.assertion_id).toBe("a_011");
      expect(r.validation.warnings.join(" ")).not.toMatch(/no longer linked/);
    });

    it("drops it when ONLY the resolved standard_place changes, which fixes the detach's position", async () => {
      // The op re-states `place` at the value the fact already holds, so the
      // assignment loop changes nothing; the only change is the `standard_place`
      // maybeResolvePlace fills in. The detach therefore has to run AFTER
      // resolution. Placed before it, this case sees no change and keeps a
      // backlink on a fact whose sidecar the resolver just rewrote.
      const t = onePersonSourced();
      (t.persons[0].facts[0] as any).assertion_id = "a_011";
      (t.persons[0].facts[0] as any).place = "Schuylkill County, Pennsylvania";
      await writeProject(t);
      const r = single(
        await treeCorrect({
          projectPath: dir,
          operation: "update_fact",
          personId: "I1",
          factId: "F1",
          fact: { place: "Schuylkill County, Pennsylvania" },
        }),
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const f1 = (await readTree()).persons[0].facts[0];
      expect(f1.standard_place).toBe("Schuylkill, Pennsylvania, United States");
      expect(f1.assertion_id).toBeUndefined();
      expect(r.validation.warnings.join(" ")).toMatch(/no longer linked to assertion 'a_011'/);
    });

    it("drops the backlink on a RETYPE, which no string field covers", async () => {
      // `type` is not one of the string fields, so a re-classification kept the
      // backlink. That is the most consequential correction there is, and it
      // also moves the fact across the event / value-bearing line that decides
      // whether the assertion's `value` may be written to it at all. Left
      // attached, the fact and its assertion disagree about their own type and
      // no later correction can reach it.
      const t = onePerson();
      (t.persons[0].facts[0] as any).assertion_id = "a_011";
      (t.persons[0].facts[0] as any).type = "Occupation";
      await writeProject(t);
      const r = single(
        await treeCorrect({
          projectPath: dir,
          operation: "update_fact",
          personId: "I1",
          factId: "F1",
          fact: { type: "Residence" },
        }),
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const f1 = (await readTree()).persons[0].facts[0];
      expect(f1.type).toBe("Residence");
      expect(f1.assertion_id).toBeUndefined();
      expect(r.validation.warnings.join(" ")).toMatch(/no longer linked to assertion 'a_011'.*type/);
    });

    it("rejects a caller-supplied assertion_id on add_person and add_relationship inline facts", async () => {
      // requireFactShape runs on all four fact write paths; the two above cover
      // add_fact/update_fact, these are the other two.
      const tree = onePersonSourced();
      // A real second person: the edge's endpoints must differ, or the
      // self-Couple refusal answers first and this case proves nothing about
      // `assertion_id`.
      tree.persons.push({ id: "I2", gender: "Female", names: [{ id: "N2", given: "Mary", surname: "Smith", preferred: true }], facts: [] } as any);
      await writeProject(tree);
      const person = await treeEdit({
        projectPath: dir,
        operation: "add_person",
        person: {
          gender: "Female",
          names: [{ given: "Mary", surname: "Doyle" }],
          facts: [{ type: "Birth", date: "1830", assertion_id: "a_011", sources: [{ ref: "S1" }] }],
        } as any,
      });
      expect(person.ok).toBe(false);
      if (!person.ok) expect(JSON.stringify(person)).toMatch(/`assertion_id` is not settable/);

      const rel = await treeEdit({
        projectPath: dir,
        operation: "add_relationship",
        relationship: {
          type: "Couple",
          person1: "I1",
          person2: "I2",
          // The edge's own mandatory-ref check runs BEFORE requireFactShape, so
          // without this the call is refused for the wrong reason and the case
          // proves nothing.
          sources: [{ ref: "S1" }],
          facts: [{ type: "Marriage", date: "1850", assertion_id: "a_011", sources: [{ ref: "S1" }] }],
        } as any,
      });
      expect(rel.ok).toBe(false);
      if (!rel.ok) expect(JSON.stringify(rel)).toMatch(/`assertion_id` is not settable/);
    });

    it("detaches a RELATIONSHIP-held fact too, not just a person fact", async () => {
      // update_fact accepts relationshipId as well as personId, and the tree
      // schema gives couple facts the same shape.
      const t = onePersonSourced();
      (t as any).persons.push({ id: "I2", gender: "Female", names: [{ id: "N2", given: "Mary", surname: "Doyle" }] });
      (t as any).relationships = [
        {
          id: "R1",
          type: "Couple",
          person1: "I1",
          person2: "I2",
          facts: [{ id: "F9", type: "Marriage", date: "1850", assertion_id: "a_011", sources: [{ ref: "S1" }] }],
        },
      ];
      await writeProject(t);
      const r = single(
        await treeCorrect({
          projectPath: dir,
          operation: "update_fact",
          relationshipId: "R1",
          factId: "F9",
          fact: { date: "1851" },
        }),
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const f9 = (await readTree()).relationships[0].facts[0];
      expect(f9.date).toBe("1851");
      expect(f9.assertion_id).toBeUndefined();
      expect(r.validation.warnings.join(" ")).toMatch(/no longer linked to assertion 'a_011'/);
    });

    it("rejects a caller-supplied assertion_id on update_fact", async () => {
      await writeProject(onePerson());
      const r = await treeCorrect({
        projectPath: dir,
        operation: "update_fact",
        personId: "I1",
        factId: "F1",
        fact: { assertion_id: "a_011" } as any,
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(JSON.stringify(r)).toMatch(/`assertion_id` is not settable/);
    });

    it("rejects a caller-supplied assertion_id on add_fact", async () => {
      await writeProject(onePersonSourced());
      const r = await treeEdit({
        projectPath: dir,
        operation: "add_fact",
        personId: "I1",
        fact: { type: "Death", date: "1900", assertion_id: "a_011", sources: [{ ref: "S1" }] } as any,
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(JSON.stringify(r)).toMatch(/`assertion_id` is not settable/);
    });
  });

  it("add_fact: resolves a bare place against the places of the holder's other facts", async () => {
    await writeProject(onePersonSourced());
    const add = (place: string) =>
      treeEdit({
        projectPath: dir,
        operation: "add_fact",
        personId: "I1",
        fact: { type: "Residence", place, sources: [{ ref: "S1" }] },
      });
    expect((await add("Borough of Shenandoah, County of Schuylkill")).ok).toBe(true);
    expect((await add("Shenandoah")).ok).toBe(true);
    expect(vi.mocked(resolveStandardPlace)).toHaveBeenCalledWith("Shenandoah", {
      contextPlaces: expect.arrayContaining(["Borough of Shenandoah, County of Schuylkill"]),
    });
  });

  describe("a place that resolves to nothing", () => {
    const addResidence = (place: string) =>
      treeEdit({
        projectPath: dir,
        operation: "add_fact",
        personId: "I1",
        fact: { type: "Residence", date: "1850", place, sources: [{ ref: "S1" }] },
      });

    it("add_fact: is left without a standard_place, with a warning", async () => {
      await writeProject(onePersonSourced());
      const r = await addResidence("Nowhereville");
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.validation.warnings).toContain("could not resolve standard_place for 'Nowhereville' (left unset)");
      const added = (await readTree()).persons[0].facts.find((f: any) => f.id === single(r).assignedIds?.fact);
      expect(added.place).toBe("Nowhereville");
      expect(added).not.toHaveProperty("standard_place");
    });

    it("add_fact: a non-place phrase has no standard form to miss, so it is not warned about", async () => {
      await writeProject(onePersonSourced());
      const r = await addResidence("Same House");
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.validation.warnings.join(" ")).not.toMatch(/could not resolve/);
    });

    it("add_fact: a lookup that throws is a miss, with a warning, never a failed edit", async () => {
      await writeProject(onePersonSourced());
      vi.mocked(resolveStandardPlace).mockRejectedValueOnce(new Error("network down"));
      const r = await addResidence("Schuylkill County, Pennsylvania");
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect(r.validation.warnings).toContain("could not resolve standard_place for 'Schuylkill County, Pennsylvania' (left unset)");
      const added = (await readTree()).persons[0].facts.find((f: any) => f.id === single(r).assignedIds?.fact);
      expect(added).not.toHaveProperty("standard_place");
    });

    // The refusal above is a MISS; this one is not. Swallowing a spent budget
    // here wrote the wrong cause into the tree: the fact saved with no
    // standard_place and a warning blaming the lookup, which a later reader
    // cannot tell from a place FamilySearch genuinely does not have.
    it("add_fact: a spent FamilySearch budget fails the edit and writes nothing", async () => {
      await writeProject(onePersonSourced());
      const before = await readTree();
      const FS_URL = "https://www.familysearch.org/service/places/search";
      try {
        configureFsBudget({ perMinute: 1 });
        consumeFsBudgetSlot(FS_URL);
        // A REJECTED PROMISE, not a synchronous throw. resolveStandardPlace is
        // async, so that is the shape production produces -- and it is the only
        // shape that reaches the `.catch` this test exists to cover. A sync
        // throw escapes before `.catch` is attached and passes either way.
        let refusal: unknown;
        try {
          consumeFsBudgetSlot(FS_URL);
        } catch (e) {
          refusal = e;
        }
        expect(isFsBudgetExhausted(refusal)).toBe(true); // the fixture is a real refusal
        vi.mocked(resolveStandardPlace).mockRejectedValueOnce(refusal);
        const err = await addResidence("Schuylkill County, Pennsylvania").then(
          () => null,
          (e) => e,
        );
        expect(isFsBudgetExhausted(err)).toBe(true);
        expect(String(err)).toMatch(/try again in about/);
        // tree_edit rethrows anything that is not a TreeEditError before it
        // writes, so the tree must be byte-for-byte what it was.
        expect(await readTree()).toEqual(before);
      } finally {
        __resetFsBudgetForTests();
      }
    });

    it("tree_correct update_fact: a corrected place clears the old standard_place, with a warning", async () => {
      const tree = onePersonSourced();
      (tree.persons[0].facts as any[]).push({
        id: "F2",
        type: "Residence",
        date: "1850",
        place: "Schuylkill County, Pennsylvania",
        standard_place: "Schuylkill, Pennsylvania, United States",
        sources: [{ ref: "S1" }],
      });
      await writeProject(tree);
      const r = await treeCorrect({
        projectPath: dir,
        operation: "update_fact",
        personId: "I1",
        factId: "F2",
        fact: { place: "Nowhereville" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.validation.warnings).toContain("could not resolve standard_place for 'Nowhereville' (left unset)");
      const f2 = (await readTree()).persons[0].facts.find((f: any) => f.id === "F2");
      expect(f2.place).toBe("Nowhereville");
      expect(f2).not.toHaveProperty("standard_place");
    });
  });

  it("add_fact: nulls an AUTO-RESOLVED standard_place that contradicts the place text's country, with a warning", async () => {
    // Regression test for the "West Bromwich" -> "West, Cameroon" incident
    // (hannah-earnest-children e2e rerun, 2026-07-22): resolveStandardPlace
    // can return a country-contradicting match when its own search is fooled;
    // tree_edit must not silently commit it.
    await writeProject(onePersonSourced(), coveredResearch({ subject: "I1", fact_type: "Birth" }));
    vi.mocked(resolveStandardPlace).mockResolvedValueOnce("West, Cameroon");

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_fact",
      personId: "I1",
      fact: { type: "Birth", date: "1878", place: "West Bromwich, Staffordshire, England", primary: true, sources: [{ ref: "S1" }] },
    });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const tree = await readTree();
    const added = tree.persons[0].facts.find((f: any) => f.id === single(r).assignedIds?.fact);
    expect(added.place).toBe("West Bromwich, Staffordshire, England");
    expect(added.standard_place).toBeUndefined();
    expect(r.validation.warnings.some((w: string) => w.includes("contradicts place"))).toBe(true);
  });

  // The lead's rules: the place bar is about 80% right (2026-10-29), and the
  // engine takes FamilySearch's standardization from the record a tree fact
  // cites (2026-10-26). An agent's FamilySearch standard place is kept; the
  // engine's answer fills or replaces only what is not one.
  describe("a supplied standard_place is kept when it is a FamilySearch standard place for the fact's place", () => {
    const SCHUYLKILL = "Schuylkill County, Pennsylvania";
    const ENGINE = "Schuylkill, Pennsylvania, United States";
    const FS = "Schuylkill, Pennsylvania";
    const OTHER = "Schuylkill, Pennsylvania, USA";
    const MINERSVILLE = "Minersville, Schuylkill, Pennsylvania, United States";
    const KEPT_WHEN =
      "A supplied standard_place is kept when it is a FamilySearch standard place (a place_search result) " +
      "for the fact's own place.";
    const residence = (place: string | undefined, standard_place?: string, ref = "S1") => ({
      type: "Residence",
      date: "1850",
      ...(place === undefined ? {} : { place }),
      ...(standard_place === undefined ? {} : { standard_place }),
      sources: [{ ref }],
    });
    const addResidence = (place: string | undefined, standard_place?: string, extra: Record<string, unknown> = {}) =>
      treeEdit({ projectPath: dir, operation: "add_fact", personId: "I1", fact: residence(place, standard_place), ...extra });
    const added = async (r: any) =>
      (await readTree()).persons[0].facts.find((f: any) => f.id === single(r).assignedIds?.fact);
    const placeWarnings = (r: any) =>
      r.validation.warnings.filter((w: string) => /^(standard_place '|could not resolve standard_place)/.test(w));
    const realPlace = vi.mocked(familySearchPlace);
    const spelled = (fullName: string) => ({ fullName, places: [{ placeId: "1" }] });
    /** Only OTHER is not one of FamilySearch's names; the rest are spelled as written. */
    const onlyOtherIsFake = async (name: string) => (name === OTHER ? false : spelled(name));
    beforeEach(() => {
      realPlace.mockReset();
      realPlace.mockImplementation(onlyOtherIsFake);
      vi.mocked(textNamesPlace).mockClear();
      vi.mocked(resolveStandardPlace).mockClear();
    });
    afterEach(() => {
      realPlace.mockReset();
      realPlace.mockImplementation(async (name: string) => spelled(name));
      vi.mocked(textNamesPlace).mockImplementation(async () => true);
    });

    /** Tree source S1 is research source src_001; S2 is src_002. */
    const assertion = (id: string, src: string, record: string, persona: string, place: string, standard_place?: string) => ({
      id,
      source_id: src,
      record_id: `ark:/61903/1:1:${record}`,
      record_role: "principal",
      record_persona_id: persona,
      fact_type: "residence",
      value: "",
      place,
      ...(standard_place === undefined ? {} : { standard_place }),
      log_entry_id: "log_001",
      information_quality: "primary",
      informant: "enumerator",
      informant_proximity: "contemporary",
      record_basis: "stated",
      extracted_for_question_ids: [],
    });
    const source = (id: string, s: string) => ({
      id,
      gedcomx_source_description_id: s,
      citation: "1850 U.S. Census",
      source_classification: "original",
      repository: "NARA",
      access_date: "2026-01-01",
    });
    const link = (id: string, assertion_id: string, person_id = "I1", superseded_by: string | null = null) => ({
      id, assertion_id, person_id, confidence: "probable", rationale: "test", match_score: 0.9, created: "2026-01-01", superseded_by,
    });
    const project = (assertions: any[], person_evidence: any[] = []) => {
      const tree = onePersonSourced();
      (tree as any).sources.push({ id: "S2", title: "Another record" });
      return {
        tree,
        research: {
          ...minimalResearch,
          log: [
            {
              id: "log_001", plan_item_id: null, performed: "2026-01-01T00:00:00Z", tool: "record_read",
              query: {}, outcome: "positive", results_examined: 1, external_site: null, results_ref: "results/log_001.json",
            },
          ],
          sources: [source("src_001", "S1"), source("src_002", "S2")],
          assertions,
          person_evidence,
        },
      };
    };
    type SidecarFact = { place: string; standard_place?: string; type?: string };
    /** The sidecar log_001: record AAAA-111 with persona p1's facts, persona
     *  p2's, and the p1 + p2 couple's; record CCCC-333 with its p1's. */
    const writeSidecar = async (
      facts: { p1?: SidecarFact[]; p2?: SidecarFact[]; couple?: SidecarFact[]; others?: SidecarFact[]; other?: SidecarFact[] },
    ) => {
      const asFacts = (fs: SidecarFact[] = [], type = "Residence") => fs.map((f, i) => ({ id: `F${i + 1}`, type, ...f }));
      const record = (id: string, p1: SidecarFact[] = [], p2: SidecarFact[] = [], couple: SidecarFact[] = [], others: SidecarFact[] = []) => ({
        recordId: `ark:/61903/1:1:${id}`,
        gedcomx: {
          persons: [{ id: "p1", facts: asFacts(p1) }, { id: "p2", facts: asFacts(p2) }],
          relationships: [
            { id: "r1", type: "Couple", person1: "p1", person2: "p2", facts: asFacts(couple, "Marriage") },
            { id: "r2", type: "Couple", person1: "p2", person2: "p3", facts: asFacts(others, "Marriage") },
          ],
        },
      });
      await mkdir(join(dir, "results"), { recursive: true });
      await writeFile(
        join(dir, "results", "log_001.json"),
        JSON.stringify({
          log_id: "log_001", tool: "record_read", retrieved: "2026-01-01T00:00:00Z", returned_count: 2,
          payload: { results: [record("AAAA-111", facts.p1, facts.p2, facts.couple, facts.others), record("CCCC-333", facts.other)] },
        }),
      );
    };

    it("keeps a FamilySearch standard place the engine would answer differently, silently and with no lookup", async () => {
      await writeProject(onePersonSourced());
      const r = await addResidence(SCHUYLKILL, FS);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect((await added(r)).standard_place).toBe(FS);
      expect(placeWarnings(r)).toEqual([]);
      expect(realPlace).toHaveBeenCalledWith(FS);
      expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
    });

    it("keeps one whose FamilySearch check failed", async () => {
      await writeProject(onePersonSourced());
      realPlace.mockResolvedValueOnce(null);
      const r = await addResidence(SCHUYLKILL, OTHER);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect((await added(r)).standard_place).toBe(OTHER);
      expect(placeWarnings(r)).toEqual([]);
    });

    it("replaces one FamilySearch has no place of with the engine's lookup, saying which and why", async () => {
      await writeProject(onePersonSourced());
      const r = await addResidence(SCHUYLKILL, OTHER);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect((await added(r)).standard_place).toBe(ENGINE);
      expect(placeWarnings(r)).toEqual([
        `standard_place '${OTHER}' for '${SCHUYLKILL}' was replaced by '${ENGINE}', the engine's lookup: ` +
          `FamilySearch's place standard has no place of that name. ${KEPT_WHEN}`,
      ]);
    });

    it("keeps none where the engine has none either, and says why", async () => {
      await writeProject(onePersonSourced());
      realPlace.mockResolvedValue(false);
      vi.mocked(resolveStandardPlace).mockImplementation(async (text: string) =>
        text === "West Bromwich, Staffordshire, England" ? "West, Cameroon" : null,
      );
      const cases: Array<[string, string, string]> = [
        ["Nowhereville, Kansas", "Nowhereville, Kansas, United States", "the engine's place lookup found no place for this text, or failed"],
        [
          "Ballyowen",
          "Ballyowen, Ireland",
          "the engine leaves a one-part place unstandardized unless it can tell which place it is; " +
            'write its parent jurisdictions into the place text (e.g. "Springfield, Illinois")',
        ],
        ["West Bromwich, Staffordshire, England", "West Bromwich, England", "'West, Cameroon' names a different country than the text"],
      ];
      try {
        for (const [place, supplied, why] of cases) {
          const r = await addResidence(place, supplied);
          expect(r.ok, JSON.stringify(r)).toBe(true);
          if (!r.ok) return;
          const fact = await added(r);
          expect(fact.place).toBe(place);
          expect(fact).not.toHaveProperty("standard_place");
          expect(placeWarnings(r)).toEqual([
            `standard_place '${supplied}' for '${place}' was not kept: FamilySearch's place standard has no place ` +
              `of that name, and the engine has none for it: ${why}. ${KEPT_WHEN}`,
          ]);
        }
      } finally {
        vi.mocked(resolveStandardPlace).mockImplementation(async (text: string) => (text === SCHUYLKILL ? ENGINE : null));
      }
    });

    it("drops one on a fact with no place, or whose place names none, asking nothing", async () => {
      await writeProject(onePersonSourced());
      const none = await addResidence(undefined, "Atlantis");
      const blank = await addResidence("  ", "Atlantis");
      const phrase = await addResidence("Same House", "Same, Manufahi, Timor-Leste");
      for (const r of [none, blank, phrase]) {
        expect(r.ok, JSON.stringify(r)).toBe(true);
        if (!r.ok) return;
        expect(await added(r)).not.toHaveProperty("standard_place");
      }
      expect(placeWarnings(none)).toEqual([`standard_place 'Atlantis' was not kept: the fact has no place. ${KEPT_WHEN}`]);
      expect(placeWarnings(blank)).toEqual(placeWarnings(none));
      expect(placeWarnings(phrase)).toEqual([
        `standard_place 'Same, Manufahi, Timor-Leste' for 'Same House' was not kept: 'Same House' names no place. ${KEPT_WHEN}`,
      ]);
      expect(realPlace).not.toHaveBeenCalled();
      expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
    });

    it("does not keep one naming a different country than the place, though it is a FamilySearch place", async () => {
      await writeProject(onePersonSourced());
      const BROMWICH = "West Bromwich, Staffordshire, England";
      const UK = "West Bromwich, Staffordshire, England, United Kingdom";
      vi.mocked(resolveStandardPlace).mockResolvedValueOnce(UK);
      const r = await addResidence(BROMWICH, "Bamenda, Mezam, Northwest Region, Cameroon");
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect((await added(r)).standard_place).toBe(UK);
      expect(placeWarnings(r)).toEqual([
        `standard_place 'Bamenda, Mezam, Northwest Region, Cameroon' for '${BROMWICH}' was replaced by '${UK}', ` +
          `the engine's lookup: it names a different country than the place. ${KEPT_WHEN}`,
      ]);
      // Only the lookup's answer is checked against FamilySearch: the supplied
      // value was refused before any search.
      expect(realPlace.mock.calls).toEqual([[UK]]);
    });

    it("is judged even when resolveStandardPlace is false, which fills nothing that has no value", async () => {
      await writeProject(onePersonSourced());
      const fake = await addResidence(SCHUYLKILL, OTHER, { resolveStandardPlace: false });
      const real = await addResidence(SCHUYLKILL, FS, { resolveStandardPlace: false });
      const unsupplied = await addResidence(SCHUYLKILL, undefined, { resolveStandardPlace: false });
      for (const r of [fake, real, unsupplied]) expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!fake.ok || !real.ok || !unsupplied.ok) return;
      expect((await added(fake)).standard_place).toBe(ENGINE);
      expect((await added(real)).standard_place).toBe(FS);
      expect(await added(unsupplied)).not.toHaveProperty("standard_place");
      expect(vi.mocked(resolveStandardPlace)).toHaveBeenCalledTimes(1);
    });

    it("fills from the cited persona's own fact of its type and text, case and surrounding spaces aside, before any lookup", async () => {
      const { tree, research } = project(
        [assertion("a_001", "src_001", "AAAA-111", "p1", SCHUYLKILL, "District Township, Berks, Pennsylvania, United States")],
        [link("pe_001", "a_001")],
      );
      await writeProject(tree, research);
      await writeSidecar({
        p1: [{ place: " SCHUYLKILL county, Pennsylvania ", standard_place: FS }],
        p2: [{ place: SCHUYLKILL, standard_place: "Schuylkill Haven, Schuylkill, Pennsylvania, United States" }],
        couple: [{ place: "Minersville, Pennsylvania", standard_place: MINERSVILLE, type: "Residence" }],
        others: [{ place: "Minersville, Pennsylvania", standard_place: "Minersville, Pennsylvania, United States", type: "Residence" }],
        other: [{ place: SCHUYLKILL, standard_place: "Schuylkill, Pennsylvania, United States of America" }],
      });
      const filled = await addResidence(SCHUYLKILL);
      const replaced = await addResidence(SCHUYLKILL, OTHER);
      const couple = await addResidence("Minersville, Pennsylvania");
      for (const r of [filled, replaced, couple]) expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!filled.ok || !replaced.ok || !couple.ok) return;
      expect((await added(filled)).standard_place).toBe(FS);
      expect(placeWarnings(filled)).toEqual([]);
      expect((await added(replaced)).standard_place).toBe(FS);
      expect(placeWarnings(replaced)).toEqual([
        `standard_place '${OTHER}' for '${SCHUYLKILL}' was replaced by '${FS}', FamilySearch's standardization of ` +
          `the same place on the record it cites: FamilySearch's place standard has no place of that name. ${KEPT_WHEN}`,
      ]);
      expect((await added(couple)).standard_place).toBe(MINERSVILLE);
      expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
    });

    it("reads no fact of another type and no assertion's own standard_place, and looks the place up", async () => {
      const { tree, research } = project(
        [assertion("a_001", "src_001", "AAAA-111", "p1", SCHUYLKILL, "District Township, Berks, Pennsylvania, United States")],
        [link("pe_001", "a_001")],
      );
      await writeProject(tree, research);
      await writeSidecar({ p1: [{ place: SCHUYLKILL, standard_place: FS, type: "Census" }] });
      const r = await addResidence(SCHUYLKILL);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect((await added(r)).standard_place).toBe(ENGINE);
      expect(vi.mocked(resolveStandardPlace)).toHaveBeenCalledTimes(1);
    });

    it("reads nothing for a cited assertion with no record persona, not even a couple's facts", async () => {
      const { record_persona_id: _none, ...personaless } = assertion("a_001", "src_001", "AAAA-111", "p1", SCHUYLKILL);
      const { tree, research } = project([personaless], [link("pe_001", "a_001")]);
      await writeProject(tree, research);
      await writeSidecar({ couple: [{ place: SCHUYLKILL, standard_place: FS }] });
      const r = await addResidence(SCHUYLKILL);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect((await added(r)).standard_place).toBe(ENGINE);
    });

    it("reads only the personas a live link ties to the fact's holder, not another record's under one source", async () => {
      const { tree, research } = project(
        [
          assertion("a_001", "src_001", "AAAA-111", "p1", SCHUYLKILL),
          assertion("a_002", "src_001", "CCCC-333", "p1", SCHUYLKILL),
          assertion("a_003", "src_001", "AAAA-111", "p2", SCHUYLKILL),
        ],
        [link("pe_001", "a_001"), link("pe_002", "a_002", "I2"), link("pe_003", "a_003", "I1", "pe_004")],
      );
      await writeProject(tree, research);
      await writeSidecar({
        p1: [{ place: SCHUYLKILL, standard_place: FS }],
        p2: [{ place: SCHUYLKILL, standard_place: "Schuylkill Haven, Schuylkill, Pennsylvania, United States" }],
        other: [{ place: SCHUYLKILL, standard_place: "Schuylkill, Pennsylvania, United States of America" }],
      });
      const r = await addResidence(SCHUYLKILL);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect((await added(r)).standard_place).toBe(FS);
      expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
    });

    it("reads the sidecar the cited assertion's own log entry names", async () => {
      const { tree, research } = project(
        [{ ...assertion("a_001", "src_001", "AAAA-111", "p1", SCHUYLKILL), log_entry_id: "log_002" }],
        [link("pe_001", "a_001")],
      );
      research.log.push({ ...research.log[0], id: "log_002", results_ref: "results/log_002.json" });
      await writeProject(tree, research);
      await writeSidecar({ p1: [{ place: SCHUYLKILL, standard_place: ENGINE }] });
      const sidecar = JSON.parse(await readFile(join(dir, "results", "log_001.json"), "utf-8"));
      sidecar.payload.results[0].gedcomx.persons[0].facts[0].standard_place = FS;
      await writeFile(join(dir, "results", "log_002.json"), JSON.stringify({ ...sidecar, log_id: "log_002" }));
      const r = await addResidence(SCHUYLKILL);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect((await added(r)).standard_place).toBe(FS);
    });

    it("reads the record's fact of the tree fact's own type, whatever type the cited assertion is", async () => {
      const { tree, research } = project(
        [{ ...assertion("a_001", "src_001", "AAAA-111", "p1", SCHUYLKILL), fact_type: "census" }],
        [link("pe_001", "a_001")],
      );
      await writeProject(tree, research);
      await writeSidecar({ p1: [{ place: SCHUYLKILL, standard_place: ENGINE, type: "Census" }, { place: SCHUYLKILL, standard_place: FS }] });
      const r = await addResidence(SCHUYLKILL);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect((await added(r)).standard_place).toBe(FS);
      expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
    });

    it("keeps none when FamilySearch's own values for the text on the persona disagree, and looks nothing up", async () => {
      const { tree, research } = project([assertion("a_001", "src_001", "AAAA-111", "p1", SCHUYLKILL)], [link("pe_001", "a_001")]);
      await writeProject(tree, research);
      await writeSidecar({ p1: [{ place: SCHUYLKILL, standard_place: FS }, { place: SCHUYLKILL, standard_place: ENGINE }] });
      const supplied = await addResidence(SCHUYLKILL, OTHER);
      const unsupplied = await addResidence(SCHUYLKILL);
      for (const r of [supplied, unsupplied]) {
        expect(r.ok, JSON.stringify(r)).toBe(true);
        if (!r.ok) return;
        expect(await added(r)).not.toHaveProperty("standard_place");
      }
      const disagree = `FamilySearch standardized it differently on the record it cites (${FS}; ${ENGINE})`;
      expect(placeWarnings(supplied)).toEqual([
        `standard_place '${OTHER}' for '${SCHUYLKILL}' was not kept: FamilySearch's place standard has no place of ` +
          `that name, and the engine has none for it: ${disagree}. ${KEPT_WHEN}`,
      ]);
      expect(placeWarnings(unsupplied)).toEqual([`could not resolve standard_place for '${SCHUYLKILL}' (left unset): ${disagree}`]);
      expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
    });

    it("reads nothing for a cited assertion naming no persona, not even a ParentChild relationship's facts", async () => {
      for (const persona of [undefined, ""]) {
        const { record_persona_id: _none, ...rest } = assertion("a_001", "src_001", "AAAA-111", "p1", SCHUYLKILL);
        const { tree, research } = project([persona === undefined ? rest : { ...rest, record_persona_id: persona }], [
          link("pe_001", "a_001"),
        ]);
        await writeProject(tree, research);
        await writeSidecar({});
        const sidecar = JSON.parse(await readFile(join(dir, "results", "log_001.json"), "utf-8"));
        const gx = sidecar.payload.results[0].gedcomx;
        const fact = { id: "F9", type: "Residence", place: SCHUYLKILL, standard_place: FS };
        gx.relationships.push({ id: "r3", type: "ParentChild", parent: "p1", child: "p2", facts: [fact] });
        gx.persons.push({ id: "", facts: [fact] });
        await writeFile(join(dir, "results", "log_001.json"), JSON.stringify(sidecar));
        const r = await addResidence(SCHUYLKILL);
        expect(r.ok, JSON.stringify(r)).toBe(true);
        if (!r.ok) return;
        expect((await added(r)).standard_place).toBe(ENGINE);
      }
    });

    it("add_fact on a Couple by relationshipId reads the records cited through either partner's link", async () => {
      const { tree, research } = project(
        [{ ...assertion("a_001", "src_001", "AAAA-111", "p1", SCHUYLKILL), fact_type: "marriage" }],
        [link("pe_001", "a_001", "I2")],
      );
      (tree.persons as any[]).push({ id: "I2", gender: "Female", names: [{ id: "N2", given: "Mary", surname: "Doyle", preferred: true }], facts: [] });
      (tree.relationships as any[]).push({ id: "R1", type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S1" }] });
      await writeProject(tree, research);
      await writeSidecar({ couple: [{ place: SCHUYLKILL, standard_place: FS }] });
      const r = await treeEdit({
        projectPath: dir,
        operation: "add_fact",
        relationshipId: "R1",
        fact: { type: "Marriage", date: "1845", place: SCHUYLKILL, standard_place: OTHER, sources: [{ ref: "S1" }] },
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect((await readTree()).relationships[0].facts[0].standard_place).toBe(FS);
      expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
    });

    it("tree_correct update_fact: a fact citing a source reads the records a live link ties to its person", async () => {
      const { tree, research } = project([assertion("a_001", "src_001", "AAAA-111", "p1", SCHUYLKILL)], [link("pe_001", "a_001")]);
      (tree.persons[0].facts as any[]).push({ id: "F2", type: "Residence", date: "1850", place: SCHUYLKILL, sources: [{ ref: "S1" }] });
      await writeProject(tree, research);
      await writeSidecar({ p1: [{ place: SCHUYLKILL, standard_place: FS }] });
      const r = await treeCorrect({ projectPath: dir, operation: "update_fact", personId: "I1", factId: "F2", fact: { standard_place: OTHER } });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect((await readTree()).persons[0].facts.find((f: any) => f.id === "F2").standard_place).toBe(FS);
      expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
    });

    it("tree_correct update_fact: one set alone is judged against the fact's place and the assertion it was minted from", async () => {
      const { tree, research } = project([assertion("a_001", "src_001", "AAAA-111", "p1", SCHUYLKILL)]);
      (tree.persons[0].facts as any[]).push(
        { id: "F2", type: "Residence", date: "1850", place: SCHUYLKILL, sources: [{ ref: "S2" }] },
        { id: "F3", type: "Residence", date: "1851", place: SCHUYLKILL, assertion_id: "a_001" },
      );
      await writeProject(tree, research);
      await writeSidecar({ p1: [{ place: SCHUYLKILL, standard_place: FS }] });
      const update = (factId: string) =>
        treeCorrect({ projectPath: dir, operation: "update_fact", personId: "I1", factId, fact: { standard_place: OTHER } });
      const plain = await update("F2");
      const minted = await update("F3");
      expect(plain.ok, JSON.stringify(plain)).toBe(true);
      expect(minted.ok, JSON.stringify(minted)).toBe(true);
      if (!plain.ok || !minted.ok) return;
      const facts = (await readTree()).persons[0].facts;
      expect(facts.find((f: any) => f.id === "F2").standard_place).toBe(ENGINE);
      expect(facts.find((f: any) => f.id === "F3").standard_place).toBe(FS);
    });

    it("tree_correct update_fact: a changed place with resolveStandardPlace false drops the old standard_place, and says so", async () => {
      const tree = onePersonSourced();
      (tree.persons[0].facts as any[]).push({ id: "F2", type: "Residence", place: SCHUYLKILL, standard_place: ENGINE, sources: [{ ref: "S1" }] });
      (tree.persons[0].facts as any[]).push({ id: "F3", type: "Residence", place: SCHUYLKILL, standard_place: ENGINE, sources: [{ ref: "S1" }] });
      (tree.persons[0].facts as any[]).push({ id: "F4", type: "Residence", place: SCHUYLKILL, sources: [{ ref: "S1" }] });
      (tree.persons[0].facts as any[]).push({ id: "F5", type: "Residence", place: SCHUYLKILL, standard_place: ENGINE, sources: [{ ref: "S1" }] });
      await writeProject(tree);
      const update = (factId: string, place: string, resolve = false) =>
        treeCorrect({ projectPath: dir, operation: "update_fact", personId: "I1", factId, fact: { place }, resolveStandardPlace: resolve });
      const changed = await update("F2", "Pottsville, Pennsylvania");
      const restated = await update("F3", SCHUYLKILL);
      const unstandardized = await update("F4", "Pottsville, Pennsylvania");
      const looked = await update("F5", "Pottsville, Pennsylvania", true);
      for (const r of [changed, restated, unstandardized, looked]) expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!changed.ok || !restated.ok || !unstandardized.ok || !looked.ok) return;
      const facts = (await readTree()).persons[0].facts;
      expect(facts.find((f: any) => f.id === "F2")).not.toHaveProperty("standard_place");
      expect(facts.find((f: any) => f.id === "F3").standard_place).toBe(ENGINE);
      expect(facts.find((f: any) => f.id === "F4")).not.toHaveProperty("standard_place");
      expect(facts.find((f: any) => f.id === "F5")).not.toHaveProperty("standard_place");
      expect(placeWarnings(changed)).toEqual([
        `standard_place '${ENGINE}' was dropped with the old place: resolveStandardPlace is false, so ` +
          "'Pottsville, Pennsylvania' was not standardized",
      ]);
      expect(placeWarnings(restated)).toEqual([]);
      expect(placeWarnings(unstandardized)).toEqual([]);
      expect(placeWarnings(looked)).toEqual(["could not resolve standard_place for 'Pottsville, Pennsylvania' (left unset)"]);
    });

    // The stub's lookup answers ENGINE for SCHUYLKILL and nothing for HILPERTON.
    describe("tree_correct update_fact: a place sent back unchanged", () => {
      const HILPERTON = "Hilperton, Wiltshire, England";
      const HILPERTON_FS = "Hilperton, Wiltshire, England, United Kingdom";
      const withResidences = async (...facts: Array<{ id: string; place: string; standard_place?: string }>) => {
        const tree = onePersonSourced();
        for (const f of facts) (tree.persons[0].facts as any[]).push({ type: "Residence", date: "1850", ...f, sources: [{ ref: "S1" }] });
        await writeProject(tree, coveredResearch({ subject: "I1", fact_type: "Residence" }));
      };
      const update = (factId: string, fact: Record<string, unknown>) =>
        treeCorrect({ projectPath: dir, operation: "update_fact", personId: "I1", factId, fact });
      const factById = async (id: string) => (await readTree()).persons[0].facts.find((f: any) => f.id === id);

      it("keeps the fact's standard_place where the lookup finds nothing, and warns of nothing", async () => {
        await withResidences({ id: "F2", place: HILPERTON, standard_place: HILPERTON_FS });
        const r = await update("F2", { place: HILPERTON, primary: true });
        expect(r.ok, JSON.stringify(r)).toBe(true);
        if (!r.ok) return;
        expect(await factById("F2")).toMatchObject({ place: HILPERTON, standard_place: HILPERTON_FS, primary: true });
        expect(placeWarnings(r)).toEqual([]);
        expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
      });

      it("keeps the fact's standard_place where the lookup answers another", async () => {
        await withResidences({ id: "F2", place: SCHUYLKILL, standard_place: FS });
        const r = await update("F2", { place: SCHUYLKILL, primary: true });
        expect(r.ok, JSON.stringify(r)).toBe(true);
        if (!r.ok) return;
        expect(await factById("F2")).toMatchObject({ place: SCHUYLKILL, standard_place: FS, primary: true });
        expect(placeWarnings(r)).toEqual([]);
        expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
      });

      it("keeps it beside a corrected date, whether the lookup would answer another or nothing", async () => {
        await withResidences(
          { id: "F2", place: SCHUYLKILL, standard_place: FS },
          { id: "F3", place: HILPERTON, standard_place: HILPERTON_FS },
        );
        const hit = await update("F2", { date: "1851", place: SCHUYLKILL });
        const miss = await update("F3", { date: "1852", place: HILPERTON });
        for (const r of [hit, miss]) expect(r.ok, JSON.stringify(r)).toBe(true);
        if (!hit.ok || !miss.ok) return;
        expect(await factById("F2")).toMatchObject({ date: "1851", standard_place: FS });
        expect(await factById("F3")).toMatchObject({ date: "1852", standard_place: HILPERTON_FS });
        expect(placeWarnings(miss)).toEqual([]);
        expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
      });

      it("fills a fact that has no standard_place, while one beside it keeps its own", async () => {
        await withResidences({ id: "F2", place: SCHUYLKILL }, { id: "F3", place: SCHUYLKILL, standard_place: FS });
        const r = await treeCorrect({
          projectPath: dir,
          ops: [
            { operation: "update_fact", personId: "I1", factId: "F2", fact: { place: SCHUYLKILL } },
            { operation: "update_fact", personId: "I1", factId: "F3", fact: { place: SCHUYLKILL } },
          ],
        });
        expect(r.ok, JSON.stringify(r)).toBe(true);
        if (!r.ok) return;
        expect((await factById("F2")).standard_place).toBe(ENGINE);
        expect((await factById("F3")).standard_place).toBe(FS);
        expect(vi.mocked(resolveStandardPlace)).toHaveBeenCalledTimes(1);
      });
    });

    it("on add_person and add_relationship inline facts too, a Couple's read through either partner's link", async () => {
      const { tree, research } = project(
        [{ ...assertion("a_001", "src_001", "AAAA-111", "p1", SCHUYLKILL), fact_type: "marriage" }],
        [link("pe_001", "a_001")],
      );
      await writeProject(tree, research);
      await writeSidecar({ couple: [{ place: SCHUYLKILL, standard_place: FS }] });
      const person = await treeEdit({
        projectPath: dir,
        operation: "add_person",
        person: { gender: "Female", names: [{ given: "Mary", surname: "Doyle" }], facts: [residence(SCHUYLKILL, OTHER, "S2")] } as any,
      });
      expect(person.ok, JSON.stringify(person)).toBe(true);
      if (!person.ok) return;
      const mary = (await readTree()).persons.find((p: any) => p.id === single(person).assignedIds?.person);
      expect(mary.facts[0].standard_place).toBe(ENGINE);

      const rel = await treeEdit({
        projectPath: dir,
        operation: "add_relationship",
        sourceAssertionId: "a_001",
        relationship: {
          type: "Couple",
          person1: mary.id,
          person2: "I1",
          facts: [{ type: "Marriage", date: "1845", place: SCHUYLKILL, standard_place: OTHER }],
        } as any,
      });
      expect(rel.ok, JSON.stringify(rel)).toBe(true);
      if (!rel.ok) return;
      expect((await readTree()).relationships[0].facts[0].standard_place).toBe(FS);
    });

    it("keeps a FamilySearch standard place in FamilySearch's spelling, not as typed, silently", async () => {
      await writeProject(onePersonSourced());
      const TYPED = "schuylkill, pennsylvania";
      realPlace.mockImplementation(async (name: string) => spelled(name === TYPED ? FS : name));
      const r = await addResidence(SCHUYLKILL, TYPED);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect((await added(r)).standard_place).toBe(FS);
      expect(placeWarnings(r)).toEqual([]);
      expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
    });

    // A phrase that names no place keeps no supplied value, which no part of it
    // names (textNamesPlace), and takes no lookup in its stead. With none
    // supplied, a text written as prose (its first part has no capital) takes
    // the lookup's answer only when the text confirms it (unconfirmedByText);
    // a text written as a name takes it whatever it names.
    describe("a phrase that names no place", () => {
      const HAWAII = "Hawaii, United States";
      const OF = "Of, Trabzon, Türkiye";
      const CINCINNATI = "Cincinnati, Hamilton, Ohio, United States";
      const phrases: Record<string, string> = {
        "with his daughter": HAWAII,
        "at the home of her daughter": OF,
        "at the home of her daughter, Mrs. John Smith": OF,
        "412 Vine St, Cincinnati": CINCINNATI,
        "her residence, 412 Vine St, Cincinnati": CINCINNATI,
        "West Topsham, Orange, Vermont": "Topsham, Orange, Vermont, United States",
        Ky: "Kentucky, United States",
        "W. Va.": "West Virginia, United States",
      };
      beforeEach(() => {
        vi.mocked(resolveStandardPlace).mockImplementation(async (text: string) =>
          text === SCHUYLKILL ? ENGINE : (phrases[text] ?? null),
        );
        // No part of a phrase, nor of a list text, names the place.
        vi.mocked(textNamesPlace).mockImplementation(async (_standard: unknown, text: string) => !(text in phrases));
      });
      afterEach(() => {
        vi.mocked(resolveStandardPlace).mockImplementation(async (text: string) => (text === SCHUYLKILL ? ENGINE : null));
      });

      it("fills no lookup a prose text does not confirm, with none supplied, and says why", async () => {
        await writeProject(onePersonSourced());
        for (const place of ["with his daughter", "at the home of her daughter", "at the home of her daughter, Mrs. John Smith"]) {
          const r = await addResidence(place);
          expect(r.ok, JSON.stringify(r)).toBe(true);
          if (!r.ok) return;
          expect(await added(r), place).not.toHaveProperty("standard_place");
          expect(placeWarnings(r)).toEqual([
            `could not resolve standard_place for '${place}' (left unset): the engine's place lookup answer ` +
              `'${phrases[place]}' could not be confirmed, as the text names neither a country nor that place`,
          ]);
        }
      });

      it("still fills a name the answer is not named in, prose that names the answer, a one-word place, and a list answer", async () => {
        await writeProject(onePersonSourced());
        for (const place of [
          "412 Vine St, Cincinnati",
          "her residence, 412 Vine St, Cincinnati",
          "West Topsham, Orange, Vermont",
          "Ky",
          "W. Va.",
        ]) {
          const r = await addResidence(place);
          expect(r.ok, JSON.stringify(r)).toBe(true);
          if (!r.ok) return;
          expect((await added(r)).standard_place, place).toBe(phrases[place]);
          expect(placeWarnings(r)).toEqual([]);
        }
      });

      it("keeps no supplied FamilySearch place for it, and puts no lookup in its stead", async () => {
        await writeProject(onePersonSourced());
        const kept = await addResidence("with his daughter", HAWAII);
        const replaced = await addResidence("at the home of her daughter", OTHER);
        for (const r of [kept, replaced]) {
          expect(r.ok, JSON.stringify(r)).toBe(true);
          if (!r.ok) return;
          expect(await added(r)).not.toHaveProperty("standard_place");
        }
        expect(placeWarnings(kept)).toEqual([
          `standard_place '${HAWAII}' for 'with his daughter' was not kept: no part of the place text names that place, ` +
            `and the engine has none for it: the engine's place lookup answer ` +
            `'${HAWAII}' could not be confirmed, as the text names neither a country nor that place. ${KEPT_WHEN}`,
        ]);
        expect(placeWarnings(replaced)).toEqual([
          `standard_place '${OTHER}' for 'at the home of her daughter' was not kept: FamilySearch's place standard has ` +
            `no place of that name, and the engine has none for it: the engine's place ` +
            `lookup answer '${OF}' could not be confirmed, as the text names neither a country nor that place. ${KEPT_WHEN}`,
        ]);
        expect(vi.mocked(textNamesPlace)).toHaveBeenCalledWith(spelled(HAWAII), "with his daughter");
      });

      it("keeps a supplied one-word list answer whose text does not spell it", async () => {
        await writeProject(onePersonSourced());
        const r = await addResidence("W. Va.", "West Virginia, United States");
        expect(r.ok, JSON.stringify(r)).toBe(true);
        if (!r.ok) return;
        expect((await added(r)).standard_place).toBe("West Virginia, United States");
        expect(placeWarnings(r)).toEqual([]);
      });

      it("tree_correct update_fact: a place corrected to such a phrase drops the old standard_place and fills none", async () => {
        const tree = onePersonSourced();
        (tree.persons[0].facts as any[]).push({ id: "F2", type: "Residence", place: SCHUYLKILL, standard_place: ENGINE, sources: [{ ref: "S1" }] });
        await writeProject(tree);
        const r = await treeCorrect({
          projectPath: dir,
          operation: "update_fact",
          personId: "I1",
          factId: "F2",
          fact: { place: "with his daughter" },
        });
        expect(r.ok, JSON.stringify(r)).toBe(true);
        if (!r.ok) return;
        expect((await readTree()).persons[0].facts.find((f: any) => f.id === "F2")).not.toHaveProperty("standard_place");
        expect(placeWarnings(r)).toEqual([
          "could not resolve standard_place for 'with his daughter' (left unset): the engine's place lookup answer " +
            `'${HAWAII}' could not be confirmed, as the text names neither a country nor that place`,
        ]);
      });
    });

    it("drops one whose place is a non-place phrase with trailing punctuation, asking nothing", async () => {
      await writeProject(onePersonSourced());
      const r = await addResidence("Same House,", "Same, Manufahi, Timor-Leste");
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect(await added(r)).not.toHaveProperty("standard_place");
      expect(placeWarnings(r)).toEqual([
        `standard_place 'Same, Manufahi, Timor-Leste' for 'Same House,' was not kept: 'Same House,' names no place. ${KEPT_WHEN}`,
      ]);
      expect(realPlace).not.toHaveBeenCalled();
      expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
    });
  });

  it("add_name: assigns N id and moves the preferred flag", async () => {
    await writeProject(onePerson());
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_name",
      personId: "I1",
      name: { given: "Johnny", surname: "Smith", preferred: true },
    });
    expect(r.ok && single(r).assignedIds?.name).toBe("N2");
    const names = (await readTree()).persons[0].names;
    expect(names).toHaveLength(2);
    expect(names.find((n: any) => n.id === "N1").preferred).toBeUndefined();
    expect(names.find((n: any) => n.id === "N2").preferred).toBe(true);
  });

  it("add_person: assigns I + N ids", async () => {
    await writeProject(onePerson());
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_person",
      person: { gender: "Female", names: [{ given: "Margaret", surname: "Smith", preferred: true }] },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(single(r).assignedIds?.person).toBe("I2");
    expect(single(r).assignedIds?.names).toEqual(["N2"]);
    const tree = await readTree();
    expect(tree.persons.map((p: any) => p.id)).toEqual(["I1", "I2"]);
  });

  it("add_person: lifts a singular `name` object into a names[] array", async () => {
    // Models slip and send `name: {given, surname}` (~15% of add_person calls)
    // where the schema wants `names: [...]`; the tool should tolerate it.
    await writeProject(onePerson());
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_person",
      person: { gender: "Female", name: { given: "Mary", surname: "Flynn" } } as any,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const p2 = (await readTree()).persons.find((p: any) => p.id === "I2");
    expect(p2.names).toHaveLength(1);
    expect(p2.names[0]).toMatchObject({ given: "Mary", surname: "Flynn", preferred: true });
    // the stray singular key is not persisted (tree-shape additionalProperties)
    expect("name" in p2).toBe(false);
  });

  it("add_person: rejects when both `name` and `names` are supplied", async () => {
    await writeProject(onePerson());
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_person",
      person: {
        gender: "Female",
        name: { given: "Mary", surname: "Flynn" },
        names: [{ given: "Mary", surname: "Flynn", preferred: true }],
      } as any,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(/not both/);
  });

  it("add_person: normalizes to exactly one preferred name", async () => {
    await writeProject(onePerson());
    // two names both flagged preferred → only the first kept
    const r1 = await treeEdit({
      projectPath: dir,
      operation: "add_person",
      person: {
        gender: "Female",
        names: [
          { given: "Margaret", surname: "Smith", preferred: true },
          { given: "Maggie", surname: "Smith", preferred: true },
        ],
      },
    });
    expect(r1.ok).toBe(true);
    const p2 = (await readTree()).persons.find((p: any) => p.id === "I2");
    expect(p2.names.filter((n: any) => n.preferred === true)).toHaveLength(1);
    expect(p2.names[0].preferred).toBe(true);

    // no name flagged preferred → first is marked
    const r2 = await treeEdit({
      projectPath: dir,
      operation: "add_person",
      person: { gender: "Male", names: [{ given: "Sam", surname: "Smith" }] },
    });
    expect(r2.ok).toBe(true);
    const p3 = (await readTree()).persons.find((p: any) => p.id === "I3");
    expect(p3.names[0].preferred).toBe(true);
  });

  it("add_relationship: assigns R id and links existing persons", async () => {
    const tree = onePersonSourced();
    tree.persons.push({ id: "I2", gender: "Female", names: [{ id: "N2", given: "Mary", surname: "Smith", preferred: true }], facts: [] } as any);
    await writeProject(tree);
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S1" }] },
    });
    expect(r.ok && single(r).assignedIds?.relationship).toBe("R1");
    expect((await readTree()).relationships[0]).toMatchObject({ id: "R1", type: "Couple", person1: "I1", person2: "I2" });
  });

  it("add_relationship: assigns F ids to couple facts (Marriage) so the tree validates", async () => {
    const tree = onePersonSourced();
    tree.persons.push({ id: "I2", gender: "Female", names: [{ id: "N2", given: "Mary", surname: "Smith", preferred: true }], facts: [] } as any);
    await writeProject(tree);
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: {
        type: "Couple",
        person1: "I1",
        person2: "I2",
        sources: [{ ref: "S1" }],
        facts: [{ type: "Marriage", date: "12 May 1843", place: "St. Patrick's Church, Schuylkill County, Pennsylvania", sources: [{ ref: "S1" }] }],
      } as any,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Tool assigns the fact id; F1 is taken by I1's birth, so the next free is F2.
    expect(single(r).assignedIds?.facts).toEqual(["F2"]);
    const rel = (await readTree()).relationships[0];
    expect(rel.facts[0]).toMatchObject({ id: "F2", type: "Marriage", date: "12 May 1843" });
  });

  // ── Decision 37: a matching edge is corroborated, not duplicated ──────────
  //
  // A refusal would leave the writer to re-route the same evidence by hand
  // through `add_fact`, dropping the new edge's own sources on the way. These
  // pin that one edge survives and the new sources land on it.

  const twoPersons = () => {
    const t = onePersonSourced();
    (t as any).persons.push({ id: "I2", gender: "Female", names: [{ id: "N2", given: "Mary", surname: "Smith", preferred: true }], facts: [] });
    (t as any).sources.push({ id: "S2", title: "1860 U.S. Federal Census" });
    return t;
  };

  // ── a couple event belongs on the Couple edge, never on a person ──────
  //
  // Replayed over the committed corpus this fires 6 times in 4 runs. The
  // clearest is wilkins-marriage: in one batch the agent wrote the same
  // "December 1834" Marriage onto BOTH spouses, then added the Couple edge
  // between them carrying NO facts — the edge left factless and the event
  // duplicated, which is exactly what this refuses.

  it.each([
    "Marriage", "Divorce", "MarriageBanns", "Annulment",
    // spellings only the folded matcher knows; an exact six-name list misses them
    "marriage_banns", "MarriageLicense", "Marriage Intention",
  ])(
    "add_fact refuses a %s on a person and names the Couple route",
    async (type) => {
      await writeProject(twoPersons());
      const r = await treeEdit({
        projectPath: dir, operation: "add_fact", personId: "I1",
        fact: { type, date: "1850", sources: [{ ref: "S1" }] },
      } as any);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(JSON.stringify(r)).toMatch(/belongs on the Couple relationship/);
        expect(JSON.stringify(r)).toMatch(/add_relationship/);
      }
    },
  );

  it("must not fire: the same Marriage on the Couple edge is where it belongs", async () => {
    const t = twoPersons();
    (t as any).relationships = [{ id: "R1", type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S1" }] }];
    await writeProject(t);
    const r = await treeEdit({
      projectPath: dir, operation: "add_fact", relationshipId: "R1",
      fact: { type: "Marriage", date: "1850", sources: [{ ref: "S1" }] },
    } as any);
    expect(r.ok).toBe(true);
  });

  it("must not fire: update_fact retyping a Couple edge's fact into a Marriage", async () => {
    const t = twoPersons();
    (t as any).relationships = [{
      id: "R1", type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S1" }],
      facts: [{ id: "F9", type: "Residence", date: "1850", sources: [{ ref: "S1" }] }],
    }];
    await writeProject(t);
    const r = await treeCorrect({
      projectPath: dir, operation: "update_fact", relationshipId: "R1", factId: "F9",
      fact: { type: "Marriage" },
    } as any);
    expect(r.ok).toBe(true);
  });

  it("add_person refuses a non-array `facts` by name, single and batched", async () => {
    await writeProject(twoPersons());
    const person = { names: [{ given: "Bridget", surname: "Doyle" }], facts: { type: "Birth" } };
    const single = await treeEdit({ projectPath: dir, operation: "add_person", person } as any);
    expect(single.ok).toBe(false);
    if (!single.ok) expect(JSON.stringify(single)).toMatch(/`person.facts` must be an array/);
    const batch = await treeEdit({ projectPath: dir, ops: [{ operation: "add_person", person }] } as any);
    expect(batch.ok).toBe(false);
    if (!batch.ok) expect(JSON.stringify(batch)).toMatch(/ops\[0\]: add_person `person.facts` must be an array/);
    expect((await readTree()).persons).toHaveLength(2);
  });

  it("add_person refuses an inline couple event", async () => {
    await writeProject(twoPersons());
    const r = await treeEdit({
      projectPath: dir, operation: "add_person",
      person: {
        names: [{ given: "Bridget", surname: "Doyle" }],
        facts: [{ type: "Marriage", date: "1850", sources: [{ ref: "S1" }] }],
      },
    } as any);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r)).toMatch(/belongs on the Couple relationship/);
  });

  it("update_fact refuses RETYPING a person's fact into a couple event", async () => {
    await writeProject(twoPersons());
    const r = await treeCorrect({
      projectPath: dir, operation: "update_fact", personId: "I1", factId: "F1",
      fact: { type: "Marriage" },
    } as any);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r)).toMatch(/belongs on the Couple relationship/);
  });

  // 14 person-level couple-event facts sit in 9 committed e2e starting trees.
  // Legacy documents are read, never repaired, and refusing their correction
  // would strand data the agent is meant to be able to fix, so an edit to one
  // already there is admitted.
  it("update_fact ADMITS editing a person-level couple event that is already there", async () => {
    const t = twoPersons();
    (t as any).persons[0].facts = [{ id: "F1", type: "Marriage", date: "1850", sources: [{ ref: "S1" }] }];
    await writeProject(t);
    // `type` is RE-STATED, not omitted. Omitting it leaves the guard unengaged
    // (it keys on `input.fact.type !== undefined`), so a test without it passes
    // whether or not the already-there exemption exists — it would prove nothing.
    const r = await treeCorrect({
      projectPath: dir, operation: "update_fact", personId: "I1", factId: "F1",
      fact: { type: "Marriage", date: "1851" },
    } as any);
    expect(r.ok).toBe(true);
    const f = ((await readTree()) as any).persons[0].facts[0];
    expect(f.date).toBe("1851");
    expect(f.type).toBe("Marriage");
  });

  it("add_relationship refuses a Couple whose two persons are the same", async () => {
    await writeProject(twoPersons());
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "Couple", person1: "I1", person2: "I1", sources: [{ ref: "S1" }] },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r)).toMatch(/a Couple cannot join 'I1' to themselves/);
  });

  it("an untyped add_relationship on a pair with a Biological edge corroborates into that edge, which stays Biological", async () => {
    const t = twoPersons();
    (t as any).relationships = [
      { id: "R1", type: "ParentChild", parent: "I1", child: "I2", subtype: "Biological", sources: [{ ref: "S1" }] },
    ];
    await writeProject(t);
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I1", child: "I2", sources: [{ ref: "S2" }] },
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(single(r).assignedIds?.relationship).toBe("R1");
    const tree = await readTree();
    expect(tree.relationships).toHaveLength(1);
    expect(tree.relationships[0].subtype).toBe("Biological");
    // The point of corroborating rather than refusing: the new record's ref lands.
    expect(tree.relationships[0].sources.map((s: any) => s.ref).sort()).toEqual(["S1", "S2"]);
  });

  it("a Biological add_relationship on an untyped edge corroborates into it, leaves it untyped and says so", async () => {
    const t = twoPersons();
    (t as any).relationships = [
      { id: "R1", type: "ParentChild", parent: "I1", child: "I2", sources: [{ ref: "S1" }] },
    ];
    await writeProject(t);
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I1", child: "I2", subtype: "Biological", sources: [{ ref: "S2" }] },
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(single(r).assignedIds?.relationship).toBe("R1");
    const tree = await readTree();
    expect(tree.relationships).toHaveLength(1);
    // Retyping is update_relationship's job: silently adopting the subtype would
    // turn an untyped import into a biological claim with nothing behind it.
    expect(tree.relationships[0].subtype).toBeUndefined();
    if (r.ok) expect(r.validation.warnings.join(" ")).toMatch(/update_relationship to retype it to 'Biological'/);
  });

  it("a Step edge added beside a Biological edge creates a second edge", async () => {
    const t = twoPersons();
    (t as any).relationships = [
      { id: "R1", type: "ParentChild", parent: "I1", child: "I2", subtype: "Biological", sources: [{ ref: "S1" }] },
    ];
    await writeProject(t);
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I1", child: "I2", subtype: "Step", sources: [{ ref: "S2" }] },
    });
    expect(r.ok).toBe(true);
    const tree = await readTree();
    expect(tree.relationships).toHaveLength(2);
    expect(tree.relationships.map((x: any) => x.subtype).sort()).toEqual(["Biological", "Step"]);
  });

  it("a second Couple on a pair that already has one, given in either order, corroborates into it and returns its id", async () => {
    const t = twoPersons();
    (t as any).relationships = [
      { id: "R1", type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S1" }] },
    ];
    await writeProject(t);
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      // Endpoints reversed: a Couple is unordered.
      relationship: { type: "Couple", person1: "I2", person2: "I1", sources: [{ ref: "S2" }] },
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(single(r).assignedIds?.relationship).toBe("R1");
    const tree = await readTree();
    expect(tree.relationships).toHaveLength(1);
    expect(tree.relationships[0].sources.map((s: any) => s.ref).sort()).toEqual(["S1", "S2"]);
  });

  it("must not fire: a Couple on a different pair creates a new edge", async () => {
    const t = twoPersons();
    (t as any).persons.push({ id: "I3", gender: "Male", names: [{ id: "N3", given: "John", surname: "Doe", preferred: true }], facts: [] });
    (t as any).relationships = [
      { id: "R1", type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S1" }] },
    ];
    await writeProject(t);
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "Couple", person1: "I1", person2: "I3", sources: [{ ref: "S2" }] },
    });
    expect(r.ok).toBe(true);
    expect((await readTree()).relationships).toHaveLength(2);
  });

  it("a retried add_relationship carrying the same Marriage fact leaves one edge and one Marriage fact", async () => {
    await writeProject(twoPersons());
    const call = () =>
      treeEdit({
        projectPath: dir,
        operation: "add_relationship",
        relationship: {
          type: "Couple",
          person1: "I1",
          person2: "I2",
          sources: [{ ref: "S1" }],
          facts: [{ type: "Marriage", date: "1850", sources: [{ ref: "S1" }] }],
        },
      });
    const first = await call();
    expect(first.ok).toBe(true);
    const second = await call();
    expect(second.ok).toBe(true);
    const tree = await readTree();
    expect(tree.relationships).toHaveLength(1);
    // The identical fact is not added twice — its sources merge into the one there.
    expect(tree.relationships[0].facts).toHaveLength(1);
    expect(tree.relationships[0].facts[0].type).toBe("Marriage");
  });

  it("a corroborating Marriage with a different date is a second fact, not folded into the first", async () => {
    // Two records giving different marriage dates are two facts, so the
    // researcher can see the disagreement rather than have one silently win.
    // This case does NOT on its own justify strict equality over the merge
    // tool's `factsEquivalent` — measured: that helper's range-containment
    // check already separates 1850 from 1852. The case below is the one that
    // discriminates.
    await writeProject(twoPersons());
    const add = (date: string, ref: string) =>
      treeEdit({
        projectPath: dir,
        operation: "add_relationship",
        relationship: {
          type: "Couple",
          person1: "I1",
          person2: "I2",
          sources: [{ ref }],
          facts: [{ type: "Marriage", date, sources: [{ ref }] }],
        },
      });
    expect((await add("1850", "S1")).ok).toBe(true);
    expect((await add("1852", "S2")).ok).toBe(true);
    const tree: any = await readTree();
    expect(tree.relationships).toHaveLength(1);
    expect(tree.relationships[0].facts.map((f: any) => f.date).sort()).toEqual(["1850", "1852"]);
  });

  it("a corroborating Marriage with no date does not swallow the dated one already there", async () => {
    // THE discriminating case for strict equality (Decision 31). The merge
    // tool's `factsEquivalent` treats an absent date as matching any date, so
    // the undated second record folds into the dated fact and the tree reads as
    // if only one record existed. Verified by substituting `factsEquivalent`
    // for `sameFactValue`: this test goes red and the differing-dates one above
    // does not.
    await writeProject(twoPersons());
    expect(
      (await treeEdit({
        projectPath: dir,
        operation: "add_relationship",
        relationship: {
          type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S1" }],
          facts: [{ type: "Marriage", date: "1850", sources: [{ ref: "S1" }] }],
        },
      })).ok,
    ).toBe(true);
    expect(
      (await treeEdit({
        projectPath: dir,
        operation: "add_relationship",
        relationship: {
          type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S2" }],
          facts: [{ type: "Marriage", sources: [{ ref: "S2" }] }],
        },
      })).ok,
    ).toBe(true);
    const tree: any = await readTree();
    expect(tree.relationships[0].facts).toHaveLength(2);
    expect(tree.relationships[0].facts.some((f: any) => f.date === "1850")).toBe(true);
  });

  it("a retried add_relationship whose Marriage fact has a resolvable place still leaves one fact", async () => {
    // The twin lookup runs BEFORE maybeResolvePlace, so the stored fact carries
    // a resolved standard_place and the retried one carries none. Comparing
    // standard_place made this write a SECOND Marriage fact — the opposite of
    // the idempotence Decision 37 buys. The place-less retry case above cannot
    // reach this: it needs a place the resolver actually standardizes.
    await writeProject(twoPersons());
    const call = () =>
      treeEdit({
        projectPath: dir,
        operation: "add_relationship",
        relationship: {
          type: "Couple",
          person1: "I1",
          person2: "I2",
          sources: [{ ref: "S1" }],
          facts: [{ type: "Marriage", date: "1850", place: "Schuylkill County, Pennsylvania", sources: [{ ref: "S1" }] }],
        },
      });
    expect((await call()).ok).toBe(true);
    expect((await call()).ok).toBe(true);
    const tree: any = await readTree();
    expect(tree.relationships).toHaveLength(1);
    expect(tree.relationships[0].facts).toHaveLength(1);
    // And the resolution the first call did is still there.
    expect(tree.relationships[0].facts[0].standard_place).toBe("Schuylkill, Pennsylvania, United States");
  });

  it("update_relationship retypes an edge", async () => {
    // The op `add_relationship`'s corroboration warning names. Without it that
    // warning tells the agent to call something tree_correct refuses.
    const t = twoPersons();
    (t as any).relationships = [
      { id: "R1", type: "ParentChild", parent: "I1", child: "I2", sources: [{ ref: "S1" }] },
    ];
    await writeProject(t);
    const r = await treeCorrect({
      projectPath: dir,
      operation: "update_relationship",
      relationshipId: "R1",
      subtype: "Step",
      // No claim names Step on this pair, so the retype carries a justification.
      warningJustifications: [{ warningId: "retypeUnclaimed|R1|Step", justification: "The step-parent deed names him." }],
    } as any);
    expect(r.ok).toBe(true);
    const research = JSON.parse(await readFile(join(dir, "research.json"), "utf-8"));
    expect(research.warning_justifications.map((j: any) => j.warning_id)).toContain("retypeUnclaimed|R1|Step");
    const tree: any = await readTree();
    expect(tree.relationships).toHaveLength(1);
    expect(tree.relationships[0]).toMatchObject({ id: "R1", subtype: "Step" });
  });

  // #3032 Stage 1b: a retype no claim names, and an import removed with no disproof, need a justification.
  it("update_relationship to a subtype no claim names needs a justification, and to one a claim names needs none", async () => {
    const t = twoPersons();
    (t as any).relationships = [{ id: "R1", type: "ParentChild", parent: "I1", child: "I2", sources: [{ ref: "S1" }] }];
    await writeProject(t);
    const refused: any = await treeCorrect({ projectPath: dir, operation: "update_relationship", relationshipId: "R1", subtype: "Step" } as any);
    expect(refused.reason).toBe("unjustified_warnings");
    expect(refused.warnings.map((w: any) => w.warningId)).toEqual(["retypeUnclaimed|R1|Step"]);

    await writeProject(t, {
      ...minimalResearch,
      proof_summaries: [{ id: "ps_001", question_id: "q_001", tier: "probable", claims: [
        { claim: "stepfather", proof_tier: "probable", supporting_assertion_ids: [], relationship: { type: "ParentChild", subtype: "Step", parent: "I1", child: "I2" } },
      ] }],
    });
    const ok: any = await treeCorrect({ projectPath: dir, operation: "update_relationship", relationshipId: "R1", subtype: "Step" } as any);
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
  });

  it("retyping an untyped edge to Biological is a retype no claim names, and warns", async () => {
    const t = twoPersons();
    (t as any).relationships = [{ id: "R1", type: "ParentChild", parent: "I1", child: "I2", sources: [{ ref: "S1" }] }];
    await writeProject(t);
    const r: any = await treeCorrect({ projectPath: dir, operation: "update_relationship", relationshipId: "R1", subtype: "Biological" } as any);
    expect(r.warnings?.map((w: any) => w.warningId)).toEqual(["retypeUnclaimed|R1|Biological"]);
  });

  it("an untyped affirmed claim names Biological, so a retype to Biological under it needs no justification", async () => {
    const t = twoPersons();
    (t as any).relationships = [{ id: "R1", type: "ParentChild", subtype: "Step", parent: "I1", child: "I2", sources: [{ ref: "S1" }] }];
    await writeProject(t, {
      ...minimalResearch,
      proof_summaries: [{ id: "ps_001", question_id: "q_001", tier: "probable", claims: [
        { claim: "father", proof_tier: "probable", supporting_assertion_ids: [], relationship: { type: "ParentChild", parent: "I1", child: "I2" } },
      ] }],
    });
    const r: any = await treeCorrect({ projectPath: dir, operation: "update_relationship", relationshipId: "R1", subtype: "Biological" } as any);
    expect(r.ok, JSON.stringify(r.warnings ?? r.errors)).toBe(true);
  });

  it("an untyped claim does not name Step", async () => {
    const t = twoPersons();
    (t as any).relationships = [{ id: "R1", type: "ParentChild", parent: "I1", child: "I2", sources: [{ ref: "S1" }] }];
    await writeProject(t, {
      ...minimalResearch,
      proof_summaries: [{ id: "ps_001", question_id: "q_001", tier: "probable", claims: [
        { claim: "father", proof_tier: "probable", supporting_assertion_ids: [], relationship: { type: "ParentChild", parent: "I1", child: "I2" } },
      ] }],
    });
    const r: any = await treeCorrect({ projectPath: dir, operation: "update_relationship", relationshipId: "R1", subtype: "Step" } as any);
    expect(r.warnings?.map((w: any) => w.warningId)).toEqual(["retypeUnclaimed|R1|Step"]);
  });

  it("removing a Couple edge that is not an import still judges the imported facts it held", async () => {
    const t = twoPersons();
    // A sourced (non-import) edge carrying a ref-less, import-reading Marriage fact.
    (t as any).relationships = [{ id: "R1", type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S1" }], facts: [{ id: "F9", type: "Marriage", date: "1870" }] }];
    await writeProject(t);
    const r: any = await treeCorrect({ projectPath: dir, operation: "remove", relationshipId: "R1" } as any);
    expect(r.warnings?.map((w: any) => w.warningId)).toEqual(["removeImport|R1|F9"]);
  });

  it("removing an imported Couple edge raises one warning, not one more per fact it held", async () => {
    const t = twoPersons();
    (t as any).relationships = [{ id: "R1", type: "Couple", person1: "I1", person2: "I2", facts: [{ id: "F9", type: "Marriage", date: "1870" }] }];
    await writeProject(t);
    const r: any = await treeCorrect({ projectPath: dir, operation: "remove", relationshipId: "R1" } as any);
    expect(r.warnings?.map((w: any) => w.warningId)).toEqual(["removeImport|R1"]);
  });

  it("removing an import needs a justification unless a disproved claim rules it out; a non-import needs none", async () => {
    await writeProject(onePerson());
    const refused: any = await treeCorrect({ projectPath: dir, operation: "remove", factId: "F1" } as any);
    expect(refused.reason).toBe("unjustified_warnings");
    expect(refused.warnings.map((w: any) => w.warningId)).toEqual(["removeImport|I1|F1"]);

    const fact = onePerson().persons[0].facts[0] as any;
    await writeProject(onePerson(), {
      ...minimalResearch,
      proof_summaries: [{ id: "ps_001", question_id: "q_001", tier: "disproved", claims: [
        { claim: "not born then", proof_tier: "disproved", supporting_assertion_ids: [], fact: { subject: "I1", fact_type: fact.type, date: fact.date } },
      ] }],
    });
    const disproved: any = await treeCorrect({ projectPath: dir, operation: "remove", factId: "F1" } as any);
    expect(disproved.ok, JSON.stringify(disproved)).toBe(true);

    const sourced = onePerson();
    (sourced.persons[0].facts[0] as any).sources = [{ ref: "S1" }];
    (sourced as any).sources = [{ id: "S1", title: "1850 census" }];
    await writeProject(sourced);
    const plain: any = await treeCorrect({ projectPath: dir, operation: "remove", factId: "F1" } as any);
    expect(plain.ok, JSON.stringify(plain)).toBe(true);
  });

  it("update_relationship refuses a retype that would duplicate an edge already on the pair", async () => {
    const t = twoPersons();
    (t as any).relationships = [
      { id: "R1", type: "ParentChild", parent: "I1", child: "I2", subtype: "Biological", sources: [{ ref: "S1" }] },
      { id: "R2", type: "ParentChild", parent: "I1", child: "I2", subtype: "Step", sources: [{ ref: "S2" }] },
    ];
    await writeProject(t);
    const r = await treeCorrect({
      projectPath: dir,
      operation: "update_relationship",
      relationshipId: "R2",
      subtype: "Biological",
    } as any);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r)).toMatch(/would duplicate 'R1'/);
  });

  it("update_relationship refuses a non-string subtype rather than throwing", async () => {
    // The batch loop re-throws anything that is not a TreeEditError, so a bare
    // `.trim()` on a malformed op escaped as an unhandled TypeError instead of
    // a refusal naming the op. Every other check in the switch is a truthiness
    // test or `===`, which are safe on any value; this is the one method call.
    const t = twoPersons();
    (t as any).relationships = [
      { id: "R1", type: "ParentChild", parent: "I1", child: "I2", sources: [{ ref: "S1" }] },
    ];
    await writeProject(t);
    for (const subtype of [5, true, { a: 1 }, ["Step"]]) {
      const r = await treeCorrect({ projectPath: dir, operation: "update_relationship", relationshipId: "R1", subtype } as any);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(JSON.stringify(r)).toMatch(/`subtype` must be a string/);
    }
    expect(((await readTree()) as any).relationships[0].subtype).toBeUndefined();
  });

  it("update_relationship refuses an empty subtype", async () => {
    // `relationshipMatches` reads any DEFINED subtype as explicit, so "" would
    // match an absent subtype but never match 'Biological' — an edge that pairs
    // with nothing. Measured: matches({}, {subtype:""}) is true and
    // matches({subtype:""}, {Biological}) is false.
    const t = twoPersons();
    (t as any).relationships = [
      { id: "R1", type: "ParentChild", parent: "I1", child: "I2", subtype: "Biological", sources: [{ ref: "S1" }] },
    ];
    await writeProject(t);
    for (const subtype of ["", "   "]) {
      const r = await treeCorrect({ projectPath: dir, operation: "update_relationship", relationshipId: "R1", subtype } as any);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(JSON.stringify(r)).toMatch(/`subtype` must not be empty/);
    }
    // and the edge is untouched
    expect((await readTree() as any).relationships[0].subtype).toBe("Biological");
  });

  it("must not fire: add_relationship does not swap primary on a newly created edge", async () => {
    // The plan scopes the primary swap to the MATCHED edge, and main never
    // swapped on a new one. Keeping both here is main's behaviour, and
    // `primary` is about to become load-bearing (Decision 34).
    await writeProject(twoPersons(), coveredResearch({ subject: COUPLE_I1_I2, fact_type: "Marriage" }));
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: {
        type: "Couple",
        person1: "I1",
        person2: "I2",
        sources: [{ ref: "S1" }],
        facts: [
          { type: "Marriage", date: "1850", primary: true, sources: [{ ref: "S1" }] },
          { type: "Marriage", date: "1852", primary: true, sources: [{ ref: "S2" }] },
        ],
      },
    });
    expect(r.ok).toBe(true);
    const tree: any = await readTree();
    expect(tree.relationships[0].facts.filter((f: any) => f.primary === true)).toHaveLength(2);
  });

  // ── remove {factId} scopes to one holder ──────────────────────────────────
  //
  // FamilySearch reuses fact ids across the persons an import touches: 65 of
  // the 136 committed e2e starting trees carry one id on two or more holders,
  // one of them on 15. Removing unscoped deleted every copy.

  const sharedFactTree = () => {
    const t = twoPersons();
    (t as any).persons[0].facts = [{ id: "F1", type: "Birth", date: "1820", sources: [{ ref: "S1" }] }];
    (t as any).persons[1].facts = [{ id: "F1", type: "Birth", date: "1822", sources: [{ ref: "S1" }] }];
    return t;
  };

  it("remove of a fact id two persons share is refused unscoped, and removes only the scoped person's fact", async () => {
    await writeProject(sharedFactTree());
    const unscoped = await treeCorrect({ projectPath: dir, operation: "remove", factId: "F1" } as any);
    expect(unscoped.ok).toBe(false);
    if (!unscoped.ok) expect(JSON.stringify(unscoped)).toMatch(/carried by 2 holders/);
    // Nothing was written by the refusal.
    expect(((await readTree()) as any).persons.every((p: any) => p.facts.length === 1)).toBe(true);

    const scoped = await treeCorrect({ projectPath: dir, operation: "remove", factId: "F1", personId: "I1" } as any);
    expect(scoped.ok).toBe(true);
    const tree: any = await readTree();
    expect(tree.persons.find((p: any) => p.id === "I1").facts).toHaveLength(0);
    // I2 keeps its own Birth — the whole point.
    expect(tree.persons.find((p: any) => p.id === "I2").facts).toHaveLength(1);
    expect(tree.persons.find((p: any) => p.id === "I2").facts[0].date).toBe("1822");
  });

  it("must not fire: remove of an unshared fact id needs no scope", async () => {
    const t = twoPersons();
    (t as any).persons[0].facts = [{ id: "F1", type: "Birth", date: "1820", sources: [{ ref: "S1" }] }];
    await writeProject(t);
    const r = await treeCorrect({ projectPath: dir, operation: "remove", factId: "F1" } as any);
    expect(r.ok).toBe(true);
    expect(((await readTree()) as any).persons[0].facts).toHaveLength(0);
  });

  it("remove with a factId and a relationshipId removes that relationship's fact and keeps the edge", async () => {
    const t = twoPersons();
    (t as any).persons[0].facts = [{ id: "F1", type: "Marriage", date: "1850", sources: [{ ref: "S1" }] }];
    (t as any).relationships = [
      { id: "R1", type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S1" }],
        facts: [{ id: "F1", type: "Marriage", date: "1850", sources: [{ ref: "S1" }] }] },
    ];
    await writeProject(t);
    const r = await treeCorrect({ projectPath: dir, operation: "remove", factId: "F1", relationshipId: "R1" } as any);
    expect(r.ok).toBe(true);
    const tree: any = await readTree();
    expect(tree.relationships).toHaveLength(1);
    expect(tree.relationships[0].facts ?? []).toHaveLength(0);
    // The person's same-id fact is untouched.
    expect(tree.persons.find((p: any) => p.id === "I1").facts).toHaveLength(1);
  });

  it("a remove carrying both personId and relationshipId is refused", async () => {
    await writeProject(sharedFactTree());
    const r = await treeCorrect({
      projectPath: dir, operation: "remove", factId: "F1", personId: "I1", relationshipId: "R1",
    } as any);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r)).toMatch(/not both/);
  });

  it("remove scoped to an id that is not in the tree is refused", async () => {
    // I3 is absent from sharedFactTree(), so this is the not-found arm — NOT
    // the "says who does" one, which needs a person who exists and simply does
    // not carry the fact. That case is the test below; without it, disabling
    // the "it is on ..." throw left all 103 tests green.
    await writeProject(sharedFactTree());
    const r = await treeCorrect({ projectPath: dir, operation: "remove", factId: "F1", personId: "I3" } as any);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r)).toMatch(/person 'I3' not found in tree/);
  });

  it("remove scoped to a person who does not carry the fact names who does", async () => {
    const t = sharedFactTree();
    (t as any).persons.push({ id: "I3", names: [{ id: "N3", full: "Third Person" }], facts: [] });
    await writeProject(t);
    const r = await treeCorrect({ projectPath: dir, operation: "remove", factId: "F1", personId: "I3" } as any);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(JSON.stringify(r)).toMatch(/is not carried by person 'I3'/);
      expect(JSON.stringify(r)).toMatch(/person 'I1'/);
      expect(JSON.stringify(r)).toMatch(/person 'I2'/);
    }
    // The refusal wrote nothing: both real holders keep their fact.
    expect(((await readTree()) as any).persons.filter((p: any) => (p.facts ?? []).length === 1)).toHaveLength(2);
  });

  it("remove carrying both scopes and no factId complains about the scopes, not about persons", async () => {
    await writeProject(sharedFactTree());
    const r = await treeCorrect({
      projectPath: dir, operation: "remove", personId: "I1", relationshipId: "R1",
    } as any);
    expect(r.ok).toBe(false);
    // Not "remove does not delete persons" — that would send the caller to
    // merge_tree_persons when the mistake was passing two scopes.
    if (!r.ok) expect(JSON.stringify(r)).toMatch(/not both/);
  });

  it("add_relationship corroborating an existing edge swaps primary onto the new fact", async () => {
    // The positive twin of the must-not-fire case above: on the matched edge the
    // swap add_fact performs does run, so one Marriage stays primary.
    const t = twoPersons();
    (t as any).relationships = [
      {
        id: "R1",
        type: "Couple",
        person1: "I1",
        person2: "I2",
        sources: [{ ref: "S1" }],
        facts: [{ id: "F1", type: "Marriage", date: "1850", primary: true, sources: [{ ref: "S1" }] }],
      },
    ];
    await writeProject(t, coveredResearch({ subject: COUPLE_I1_I2, fact_type: "Marriage" }));
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: {
        type: "Couple",
        person1: "I1",
        person2: "I2",
        sources: [{ ref: "S2" }],
        facts: [{ type: "Marriage", date: "1852", primary: true, sources: [{ ref: "S2" }] }],
      },
    });
    expect(r.ok).toBe(true);
    const facts: any[] = (await readTree() as any).relationships[0].facts;
    expect(facts).toHaveLength(2);
    expect(facts.find((f) => f.id === "F1").primary).toBeUndefined();
    expect(facts.find((f) => f.id !== "F1").primary).toBe(true);
  });

  it("add_relationship corroborating an existing edge keeps the caller's notes", async () => {
    const t = twoPersons();
    (t as any).relationships = [
      { id: "R1", type: "ParentChild", parent: "I1", child: "I2", notes: ["from the tree"], sources: [{ ref: "S1" }] },
    ];
    await writeProject(t);
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: {
        type: "ParentChild",
        parent: "I1",
        child: "I2",
        notes: ["1860 census lists her as step-daughter", "from the tree"],
        sources: [{ ref: "S2" }],
      },
    });
    expect(r.ok).toBe(true);
    const tree: any = await readTree();
    expect(tree.relationships).toHaveLength(1);
    expect(tree.relationships[0].notes).toEqual(["from the tree", "1860 census lists her as step-daughter"]);
  });

  it("update_relationship retypes an edge from a batch", async () => {
    const t = twoPersons();
    (t as any).relationships = [
      { id: "R1", type: "ParentChild", parent: "I1", child: "I2", sources: [{ ref: "S1" }] },
    ];
    await writeProject(t);
    const r = await treeCorrect({
      projectPath: dir,
      ops: [{ operation: "update_relationship", relationshipId: "R1", subtype: "Adopted" }],
      warningJustifications: [{ warningId: "retypeUnclaimed|R1|Adopted", justification: "The adoption decree names him." }],
    } as any);
    expect(r.ok).toBe(true);
    expect((await readTree() as any).relationships[0].subtype).toBe("Adopted");
  });

  it("update_relationship refuses a Couple, which carries no subtype", async () => {
    const t = twoPersons();
    (t as any).relationships = [
      { id: "R1", type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S1" }] },
    ];
    await writeProject(t);
    const r = await treeCorrect({ projectPath: dir, operation: "update_relationship", relationshipId: "R1", subtype: "Step" } as any);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r)).toMatch(/only a ParentChild edge carries a subtype/);
    expect((await readTree() as any).relationships[0].subtype).toBeUndefined();
  });

  it("add_relationship: rejects a caller-supplied fact id", async () => {
    const tree = onePersonSourced();
    tree.persons.push({ id: "I2", gender: "Female", names: [{ id: "N2", given: "Mary", surname: "Smith", preferred: true }], facts: [] } as any);
    await writeProject(tree);
    const bad = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: {
        type: "Couple",
        person1: "I1",
        person2: "I2",
        sources: [{ ref: "S1" }],
        facts: [{ id: "F9", type: "Marriage", date: "1843", sources: [{ ref: "S1" }] }],
      } as any,
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.errors.join(" ")).toMatch(/must not carry ids/);
  });

  it("remove (tree_correct): deletes a fact by id; refuses to remove a person", async () => {
    await writeProject(onePerson());
    // The ref-less F1 reads as an import (Decision 7), so its removal is justified.
    const ok = await treeCorrect({
      projectPath: dir, operation: "remove", factId: "F1",
      warningJustifications: [{ warningId: "removeImport|I1|F1", justification: "The user withdrew this birth." }],
    } as any);
    // removing the only Birth is structurally fine (person still has a name); validates.
    expect(ok.ok).toBe(true);
    const research = JSON.parse(await readFile(join(dir, "research.json"), "utf-8"));
    expect(research.warning_justifications.map((j: any) => j.warning_id)).toContain("removeImport|I1|F1");
    expect((await readTree()).persons[0].facts).toHaveLength(0);

    const bad = await treeCorrect({ projectPath: dir, operation: "remove", personId: "I1" });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.errors.join(" ")).toMatch(/merge_tree_persons/);
  });

  it("rejects a stale target id and writes nothing", async () => {
    await writeProject(onePerson());
    const treeBefore = await readFile(join(dir, "tree.gedcomx.json"), "utf-8");
    const r = await treeCorrect({ projectPath: dir, operation: "update_fact", personId: "I1", factId: "F999", fact: { date: "1800" } });
    expect(r.ok).toBe(false);
    expect(await readFile(join(dir, "tree.gedcomx.json"), "utf-8")).toBe(treeBefore);
    expect(await exists("tree.gedcomx.json.bak")).toBe(false);
  });

  // ── Op gating: the tree_edit / tree_correct split ───────────────────────────
  it("tree_edit rejects a correction/removal op with a redirect to tree_correct, writing nothing", async () => {
    await writeProject(onePerson());
    const treeBefore = await readFile(join(dir, "tree.gedcomx.json"), "utf-8");

    const single = await treeEdit({
      projectPath: dir,
      operation: "update_name",
      personId: "I1",
      nameId: "N1",
      name: { given: "Renamed" },
    });
    expect(single.ok).toBe(false);
    if (single.ok) return;
    expect(single.errors.join(" ")).toMatch(/corrections and removals live in tree_correct/);
    expect(single.errors.join(" ")).toMatch(/'update_name'/);

    // batch form: the rejection is indexed ops[i] and nothing is written
    const batch = await treeEdit({
      projectPath: dir,
      ops: [
        { operation: "add_source", source: { title: "ok" } },
        { operation: "remove", factId: "F1" },
      ],
    });
    expect(batch.ok).toBe(false);
    if (batch.ok) return;
    expect(batch.errors[0]).toMatch(/^ops\[1\]:.*tree_correct/);

    expect(await readFile(join(dir, "tree.gedcomx.json"), "utf-8")).toBe(treeBefore);
    expect(await exists("tree.gedcomx.json.bak")).toBe(false);
  });

  it("tree_correct rejects an additive op with a redirect to tree_edit, writing nothing", async () => {
    await writeProject(onePerson());
    const treeBefore = await readFile(join(dir, "tree.gedcomx.json"), "utf-8");

    const single = await treeCorrect({
      projectPath: dir,
      operation: "add_person",
      person: { gender: "Female", names: [{ given: "Margaret", surname: "Smith" }] },
    });
    expect(single.ok).toBe(false);
    if (single.ok) return;
    expect(single.errors.join(" ")).toMatch(/additions live in tree_edit/);
    expect(single.errors.join(" ")).toMatch(/'add_person'/);

    const batch = await treeCorrect({
      projectPath: dir,
      ops: [{ operation: "add_fact", personId: "I1", fact: { type: "Death", date: "1899" } }],
    });
    expect(batch.ok).toBe(false);
    if (batch.ok) return;
    expect(batch.errors[0]).toMatch(/^ops\[0\]:.*tree_edit/);

    expect(await readFile(join(dir, "tree.gedcomx.json"), "utf-8")).toBe(treeBefore);
    expect(await exists("tree.gedcomx.json.bak")).toBe(false);
  });

  it("both tools still reject an operation neither admits as unknown", async () => {
    await writeProject(onePerson());
    const a = await treeEdit({ projectPath: dir, operation: "rename_person" as any });
    expect(a.ok).toBe(false);
    if (a.ok) return;
    expect(a.errors.join(" ")).toMatch(/unknown operation 'rename_person'/);

    const b = await treeCorrect({ projectPath: dir, operation: "rename_person" as any });
    expect(b.ok).toBe(false);
    if (b.ok) return;
    expect(b.errors.join(" ")).toMatch(/unknown operation 'rename_person'/);
  });

  it("rejects an add_person payload that carries an id", async () => {
    await writeProject(onePerson());
    const r = await treeEdit({ projectPath: dir, operation: "add_person", person: { id: "I9", gender: "Male", names: [{ given: "X", surname: "Y" }] } as any });
    expect(r.ok).toBe(false);
  });

  it("writes nothing when the edit would invalidate the project", async () => {
    await writeProject(onePersonSourced());
    const treeBefore = await readFile(join(dir, "tree.gedcomx.json"), "utf-8");
    // A ParentChild relationship referencing a non-existent child fails validation
    // (the edge carries a valid ref, so the guard passes and validation is reached).
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I1", child: "I_GHOST", sources: [{ ref: "S1" }] },
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(/I_GHOST/);
    expect(await readFile(join(dir, "tree.gedcomx.json"), "utf-8")).toBe(treeBefore);
    expect(await exists("tree.gedcomx.json.bak")).toBe(false);
  });

  it("add_source: assigns the next S id, rejects a caller-supplied id, writes only the tree and no .bak", async () => {
    await writeProject(onePerson());
    const researchBefore = await readFile(join(dir, "research.json"), "utf-8");

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_source",
      source: { title: "1850 U.S. Federal Census" },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(single(r).assignedIds?.source).toBe("S1");
    expect(r.filesWritten).toEqual(["tree.gedcomx.json"]);

    const tree = await readTree();
    expect(tree.sources).toHaveLength(1);
    expect(tree.sources[0]).toMatchObject({ id: "S1", title: "1850 U.S. Federal Census" });

    expect(await exists("tree.gedcomx.json.bak")).toBe(false);
    // research.json is never touched by a source add
    expect(await readFile(join(dir, "research.json"), "utf-8")).toBe(researchBefore);

    // a caller-supplied id is rejected (the tool assigns ids)
    const bad = await treeEdit({
      projectPath: dir,
      operation: "add_source",
      source: { id: "S9", title: "Should fail" } as any,
    });
    expect(bad.ok).toBe(false);
  });

  it("add_source twice: ids increment S1 -> S2 (nextId is S-aware)", async () => {
    await writeProject(onePerson());
    const r1 = await treeEdit({ projectPath: dir, operation: "add_source", source: { title: "First" } });
    expect(r1.ok && single(r1).assignedIds?.source).toBe("S1");
    const r2 = await treeEdit({ projectPath: dir, operation: "add_source", source: { title: "Second" } });
    expect(r2.ok && single(r2).assignedIds?.source).toBe("S2");
    expect((await readTree()).sources.map((s: any) => s.id)).toEqual(["S1", "S2"]);
  });

  it("add_source: author/url round-trip into the written S entry", async () => {
    await writeProject(onePerson());
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_source",
      source: { title: "Pension File", author: "National Archives", url: "https://example.com/pension" },
    });
    expect(r.ok).toBe(true);
    const s1 = (await readTree()).sources.find((s: any) => s.id === "S1");
    expect(s1).toMatchObject({
      id: "S1",
      title: "Pension File",
      author: "National Archives",
      url: "https://example.com/pension",
    });
  });

  it("update_source (tree_correct): merges fields, leaves others intact, refuses to change id, errors on unknown id", async () => {
    const tree = onePerson();
    (tree as any).sources = [{ id: "S1", title: "Original Title", author: "Old Author" }];
    await writeProject(tree);

    const r = await treeCorrect({
      projectPath: dir,
      operation: "update_source",
      sourceId: "S1",
      source: { citation: "Smith, *Census*, p. 4.", id: "S99" } as any,
    });
    expect(r.ok).toBe(true);
    const s1 = (await readTree()).sources.find((s: any) => s.id === "S1");
    expect(s1.id).toBe("S1"); // id immutable — the supplied id is ignored
    expect(s1.citation).toBe("Smith, *Census*, p. 4.");
    expect(s1.title).toBe("Original Title"); // untouched
    expect(s1.author).toBe("Old Author"); // untouched
    // no S99 was created
    expect((await readTree()).sources.map((s: any) => s.id)).toEqual(["S1"]);

    const bad = await treeCorrect({
      projectPath: dir,
      operation: "update_source",
      sourceId: "S404",
      source: { title: "X" },
    });
    expect(bad.ok).toBe(false);
  });

  it("source operations: missing-argument guards write nothing", async () => {
    await writeProject(onePerson());
    const noSource = await treeEdit({ projectPath: dir, operation: "add_source" });
    expect(noSource.ok).toBe(false);
    const noId = await treeCorrect({ projectPath: dir, operation: "update_source", source: { title: "X" } });
    expect(noId.ok).toBe(false);
    const noFields = await treeCorrect({ projectPath: dir, operation: "update_source", sourceId: "S1" });
    expect(noFields.ok).toBe(false);
  });

  // ── add_person inline facts: F ids assigned like add_relationship's ────────
  const twoPersonCoupleTree = () => {
    const tree = onePersonSourced();
    tree.persons.push({
      id: "I2",
      gender: "Female",
      names: [{ id: "N2", given: "Mary", surname: "Smith", preferred: true }],
      facts: [],
    } as any);
    (tree as any).relationships = [
      // Pre-existing (legacy) ref-less Couple fact — tolerated (delta scope).
      { id: "R1", type: "Couple", person1: "I1", person2: "I2", facts: [{ id: "F2", type: "Marriage", date: "1840", primary: true }] },
    ];
    return tree;
  };

  it("add_person: assigns F ids to inline facts, resolves standard_place, reports them in assignedIds", async () => {
    await writeProject(onePersonSourced());
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_person",
      person: {
        gender: "Female",
        names: [{ given: "Margaret", surname: "Smith" }],
        facts: [
          { type: "Birth", date: "1852", place: "Schuylkill County, Pennsylvania", sources: [{ ref: "S1" }] },
          { type: "Death", date: "1930", sources: [{ ref: "S1" }] },
        ],
      } as any,
    });
    expect(r.ok).toBe(true);
    if (!r.ok || !("assignedIds" in r)) return;
    // F1 is taken by I1's birth, so the inline facts get F2, F3.
    expect(r.assignedIds?.facts).toEqual(["F2", "F3"]);
    expect(r.assignedIds?.person).toBe("I2");
    const p2 = (await readTree()).persons.find((p: any) => p.id === "I2");
    expect(p2.facts.map((f: any) => f.id)).toEqual(["F2", "F3"]);
    expect(p2.facts[0].standard_place).toBe("Schuylkill, Pennsylvania, United States");
  });

  it("add_person: rejects an inline fact that carries an id", async () => {
    await writeProject(onePerson());
    const treeBefore = await readFile(join(dir, "tree.gedcomx.json"), "utf-8");
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_person",
      person: {
        gender: "Female",
        names: [{ given: "Margaret", surname: "Smith" }],
        facts: [{ id: "F9", type: "Birth", date: "1852" }],
      } as any,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(/must not carry ids/);
    expect(await readFile(join(dir, "tree.gedcomx.json"), "utf-8")).toBe(treeBefore);
  });

  // ── Facts on existing relationships (relationshipId targeting) ─────────────
  it("add_fact: relationshipId appends to the Couple's own facts with an F id and the primary swap", async () => {
    await writeProject(twoPersonCoupleTree(), coveredResearch({ subject: COUPLE_I1_I2, fact_type: "Marriage" }));
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_fact",
      relationshipId: "R1",
      fact: { type: "Marriage", date: "12 May 1843", place: "Schuylkill County, Pennsylvania", primary: true, sources: [{ ref: "S1" }] },
    });
    expect(r.ok).toBe(true);
    if (!r.ok || !("assignedIds" in r)) return;
    expect(r.assignedIds?.fact).toBe("F3"); // F1 birth, F2 existing marriage
    const rel = (await readTree()).relationships[0];
    expect(rel.facts.map((f: any) => f.id)).toEqual(["F2", "F3"]);
    const f3 = rel.facts.find((f: any) => f.id === "F3");
    expect(f3.standard_place).toBe("Schuylkill, Pennsylvania, United States");
    expect(f3.primary).toBe(true);
    // the older Marriage lost its primary (one primary per type per holder)
    expect(rel.facts.find((f: any) => f.id === "F2").primary).toBeUndefined();
    // no fact was duplicated onto either spouse
    expect((await readTree()).persons.find((p: any) => p.id === "I2").facts ?? []).toHaveLength(0);
  });

  it("update_fact (tree_correct): relationshipId merges fields onto the Couple-held fact by id", async () => {
    await writeProject(twoPersonCoupleTree());
    const r = await treeCorrect({
      projectPath: dir,
      operation: "update_fact",
      relationshipId: "R1",
      factId: "F2",
      fact: { date: "3 June 1841" },
    });
    expect(r.ok).toBe(true);
    const f2 = (await readTree()).relationships[0].facts.find((f: any) => f.id === "F2");
    expect(f2.date).toBe("3 June 1841");
    expect(f2.id).toBe("F2");
  });

  it("add_fact/update_fact: reject when both or neither of personId/relationshipId is given", async () => {
    await writeProject(twoPersonCoupleTree());
    const both = await treeEdit({
      projectPath: dir,
      operation: "add_fact",
      personId: "I1",
      relationshipId: "R1",
      fact: { type: "Marriage", date: "1843" },
    });
    expect(both.ok).toBe(false);
    if (both.ok) return;
    expect(both.errors.join(" ")).toMatch(/exactly one of `personId` or `relationshipId`/);

    const neither = await treeCorrect({ projectPath: dir, operation: "update_fact", factId: "F2", fact: { date: "1841" } });
    expect(neither.ok).toBe(false);
    if (neither.ok) return;
    expect(neither.errors.join(" ")).toMatch(/exactly one of `personId` or `relationshipId`/);
  });

  it("add_fact: rejects a ParentChild relationship target and a stale relationshipId", async () => {
    const tree = twoPersonCoupleTree();
    (tree as any).relationships.push({ id: "R2", type: "ParentChild", parent: "I1", child: "I2" });
    await writeProject(tree);
    const pc = await treeEdit({
      projectPath: dir,
      operation: "add_fact",
      relationshipId: "R2",
      fact: { type: "Marriage", date: "1843" },
    });
    expect(pc.ok).toBe(false);
    if (pc.ok) return;
    expect(pc.errors.join(" ")).toMatch(/Couple relationships/);

    const stale = await treeEdit({
      projectPath: dir,
      operation: "add_fact",
      relationshipId: "R404",
      fact: { type: "Marriage", date: "1843" },
    });
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.errors.join(" ")).toMatch(/'R404' not found/);
  });

  it("update_fact (tree_correct): errors when the factId is not on the targeted relationship", async () => {
    await writeProject(twoPersonCoupleTree());
    // F1 exists, but on person I1 — not on R1.
    const r = await treeCorrect({
      projectPath: dir,
      operation: "update_fact",
      relationshipId: "R1",
      factId: "F1",
      fact: { date: "1841" },
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(/not found on relationship 'R1'/);
  });

  // ── Date/place shape validation on every fact write path ───────────────────
  const nestedDate = { original: "2 Oct 1876", formal: "+1876-10-02" };

  it("rejects a nested GedcomX date object on every fact write path, writing nothing", async () => {
    await writeProject(twoPersonCoupleTree());
    const treeBefore = await readFile(join(dir, "tree.gedcomx.json"), "utf-8");

    const attempts = [
      // add_fact on a person
      treeEdit({ projectPath: dir, operation: "add_fact", personId: "I1", fact: { type: "Death", date: nestedDate } as any }),
      // add_fact on a relationship
      treeEdit({ projectPath: dir, operation: "add_fact", relationshipId: "R1", fact: { type: "Marriage", date: nestedDate } as any }),
      // update_fact (tree_correct — same shared shape check)
      treeCorrect({ projectPath: dir, operation: "update_fact", personId: "I1", factId: "F1", fact: { date: nestedDate } as any }),
      // add_person inline fact
      treeEdit({
        projectPath: dir,
        operation: "add_person",
        person: { gender: "Male", names: [{ given: "Sam", surname: "Smith" }], facts: [{ type: "Birth", date: nestedDate }] } as any,
      }),
      // add_relationship fact (edge carries a valid ref so the shape check, not
      // the mandatory-ref guard, is what rejects the nested date)
      treeEdit({
        projectPath: dir,
        operation: "add_relationship",
        relationship: { type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S1" }], facts: [{ type: "Divorce", date: nestedDate }] } as any,
      }),
    ];
    for (const attempt of attempts) {
      const r = await attempt;
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      expect(r.errors.join(" ")).toMatch(/`date` must be a plain string/);
    }
    expect(await readFile(join(dir, "tree.gedcomx.json"), "utf-8")).toBe(treeBefore);
    expect(await exists("tree.gedcomx.json.bak")).toBe(false);
  });

  it("rejects a non-string place/standard_date and names the offending field", async () => {
    await writeProject(onePerson());
    const badPlace = await treeEdit({
      projectPath: dir,
      operation: "add_fact",
      personId: "I1",
      fact: { type: "Death", date: "1899", place: { original: "Pottsville" } } as any,
    });
    expect(badPlace.ok).toBe(false);
    if (badPlace.ok) return;
    expect(badPlace.errors.join(" ")).toMatch(/`place` must be a plain string/);

    const badStd = await treeCorrect({
      projectPath: dir,
      operation: "update_fact",
      personId: "I1",
      factId: "F1",
      fact: { standard_date: null } as any,
    });
    expect(badStd.ok).toBe(false);
    if (badStd.ok) return;
    expect(badStd.errors.join(" ")).toMatch(/`standard_date` must be a plain string.*got null/);
  });

  it("add_source: a source with no title fails validation and writes nothing", async () => {
    await writeProject(onePerson());
    const treeBefore = await readFile(join(dir, "tree.gedcomx.json"), "utf-8");
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_source",
      source: { author: "No Title Source" } as any,
    });
    expect(r.ok).toBe(false);
    expect(await readFile(join(dir, "tree.gedcomx.json"), "utf-8")).toBe(treeBefore);
    expect(await exists("tree.gedcomx.json.bak")).toBe(false);
  });

  // ── Delta-scoped mandatory-ref guard (tree-materialization-spec §6, §8) ─────
  // Every fact/edge a writer NEWLY AUTHORS must carry a non-null source-ref;
  // an update may not REMOVE an existing ref. The guard fires only on introduced
  // content — a pre-existing (legacy) ref-less node is tolerated. Ad-hoc names
  // (add_name / add_person names) are exempt (§6); record names carry refs via
  // materialize_facts.
  describe("mandatory-ref (delta-scoped) guard", () => {
    it("add_fact: rejects a newly-authored fact with no source-ref, writing nothing", async () => {
      await writeProject(onePersonSourced());
      const treeBefore = await readFile(join(dir, "tree.gedcomx.json"), "utf-8");
      const r = await treeEdit({
        projectPath: dir,
        operation: "add_fact",
        personId: "I1",
        fact: { type: "Death", date: "1899" }, // no sources[]
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.errors.join(" ")).toMatch(/must carry a non-null source-ref/);
      expect(await readFile(join(dir, "tree.gedcomx.json"), "utf-8")).toBe(treeBefore);
      expect(await exists("tree.gedcomx.json.bak")).toBe(false);
    });

    it("add_fact: rejects a fact whose only sources entry has a null/empty ref", async () => {
      await writeProject(onePersonSourced());
      const r = await treeEdit({
        projectPath: dir,
        operation: "add_fact",
        personId: "I1",
        fact: { type: "Death", date: "1899", sources: [{ page: "p. 4" }] } as any, // ref-less source entry
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.errors.join(" ")).toMatch(/must carry a non-null source-ref/);
    });

    it("add_person: rejects an inline fact with no source-ref", async () => {
      await writeProject(onePersonSourced());
      const r = await treeEdit({
        projectPath: dir,
        operation: "add_person",
        person: {
          gender: "Female",
          names: [{ given: "Margaret", surname: "Smith" }],
          facts: [{ type: "Birth", date: "1852" }], // no sources[]
        } as any,
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.errors.join(" ")).toMatch(/add_person: each inline fact must carry a non-null source-ref/);
    });

    it("add_relationship: rejects a newly-authored edge with no source-ref", async () => {
      const tree = onePersonSourced();
      tree.persons.push({ id: "I2", gender: "Female", names: [{ id: "N2", given: "Mary", surname: "Smith", preferred: true }], facts: [] } as any);
      await writeProject(tree);
      const r = await treeEdit({
        projectPath: dir,
        operation: "add_relationship",
        relationship: { type: "Couple", person1: "I1", person2: "I2" }, // no sources[]
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.errors.join(" ")).toMatch(/add_relationship: the added relationship edge must carry a non-null source-ref/);
    });

    it("add_relationship: rejects a Couple fact with no source-ref even when the edge has one", async () => {
      const tree = onePersonSourced();
      tree.persons.push({ id: "I2", gender: "Female", names: [{ id: "N2", given: "Mary", surname: "Smith", preferred: true }], facts: [] } as any);
      await writeProject(tree);
      const r = await treeEdit({
        projectPath: dir,
        operation: "add_relationship",
        relationship: {
          type: "Couple",
          person1: "I1",
          person2: "I2",
          sources: [{ ref: "S1" }],
          facts: [{ type: "Marriage", date: "1843" }], // fact has no sources[]
        } as any,
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.errors.join(" ")).toMatch(/add_relationship: each Couple fact must carry a non-null source-ref/);
    });

    it("tree_correct update_fact: rejects an op that REMOVES an existing ref, writing nothing", async () => {
      const tree = onePersonSourced();
      // F1 CARRIES a ref here (so removing it is a real delta).
      tree.persons[0].facts = [{ id: "F1", type: "Birth", date: "1850", sources: [{ ref: "S1" }] }] as any;
      await writeProject(tree);
      const treeBefore = await readFile(join(dir, "tree.gedcomx.json"), "utf-8");
      const r = await treeCorrect({
        projectPath: dir,
        operation: "update_fact",
        personId: "I1",
        factId: "F1",
        fact: { sources: [] } as any, // clears the populated sources
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.errors.join(" ")).toMatch(/update_fact must not remove an existing source-ref/);
      expect(await readFile(join(dir, "tree.gedcomx.json"), "utf-8")).toBe(treeBefore);
      expect(await exists("tree.gedcomx.json.bak")).toBe(false);
    });

    it("tree_correct update_fact: ALLOWS touching an already-ref-less legacy fact (no ref removed)", async () => {
      // onePerson()'s F1 is a legacy ref-less fact — updating its date removes no
      // ref, so the delta guard does not fire (§6: not 'the result must have a ref').
      await writeProject(onePerson());
      const r = await treeCorrect({
        projectPath: dir,
        operation: "update_fact",
        personId: "I1",
        factId: "F1",
        fact: { date: "1849" },
      });
      expect(r.ok).toBe(true);
      const f1 = (await readTree()).persons[0].facts.find((f: any) => f.id === "F1");
      expect(f1.date).toBe("1849");
      expect(f1.sources ?? []).toHaveLength(0); // still ref-less, tolerated
    });

    it("tree_correct update_name: rejects an op that REMOVES an existing name ref", async () => {
      const tree = onePersonSourced();
      tree.persons[0].names = [{ id: "N1", given: "John", surname: "Smith", preferred: true, sources: [{ ref: "S1" }] }] as any;
      await writeProject(tree);
      const r = await treeCorrect({
        projectPath: dir,
        operation: "update_name",
        personId: "I1",
        nameId: "N1",
        name: { sources: [] } as any,
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.errors.join(" ")).toMatch(/update_name must not remove an existing source-ref/);
    });

    it("GOLDEN: every fact/edge a writer AUTHORED carries a non-null ref (cruz anti-regression)", async () => {
      const tree = onePersonSourced();
      tree.persons.push({ id: "I2", gender: "Female", names: [{ id: "N2", given: "Mary", surname: "Smith", preferred: true }], facts: [] } as any);
      await writeProject(tree);
      const r = await treeEdit({
        projectPath: dir,
        ops: [
          { operation: "add_fact", personId: "I1", fact: { type: "Death", date: "1899", sources: [{ ref: "S1" }] } },
          { operation: "add_person", person: { gender: "Male", names: [{ given: "Sam", surname: "Smith" }], facts: [{ type: "Birth", date: "1875", sources: [{ ref: "S1" }] }] } },
          { operation: "add_relationship", relationship: { type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S1" }], facts: [{ type: "Marriage", date: "1843", sources: [{ ref: "S1" }] }] } },
        ],
      });
      expect(r.ok).toBe(true);
      if (!r.ok || !("results" in r)) return;
      const writtenFactIds = r.results.flatMap((x) => [x.assignedIds?.fact, ...(x.assignedIds?.facts ?? [])]).filter(Boolean) as string[];
      const writtenRelIds = r.results.map((x) => x.assignedIds?.relationship).filter(Boolean) as string[];
      assertWrittenNodesHaveRefs(await readTree(), { factIds: writtenFactIds, relationshipIds: writtenRelIds });
    });
  });
});

describe("tree_edit (batch ops)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tree-edit-batch-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  async function writeProject(tree: any, research: any = minimalResearch) {
    await writeFile(join(dir, "research.json"), JSON.stringify(research, null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(tree, null, 2));
  }
  const readTree = async () => JSON.parse(await readFile(join(dir, "tree.gedcomx.json"), "utf-8"));
  const exists = async (rel: string) => access(join(dir, rel)).then(() => true, () => false);
  const onePerson = () => ({
    persons: [
      {
        id: "I1",
        gender: "Male",
        names: [{ id: "N1", given: "John", surname: "Smith", preferred: true }],
        facts: [{ id: "F1", type: "Birth", date: "1850", primary: true }],
      },
    ],
    relationships: [],
    sources: [],
  });

  it("(a/c) applies a heterogeneous batch (source + person + fact) in one write, sequencing ids, no .bak", async () => {
    await writeProject(onePerson());
    const r = await treeEdit({
      projectPath: dir,
      ops: [
        { operation: "add_source", source: { title: "1850 Census" } }, // → S1
        { operation: "add_person", person: { gender: "Female", names: [{ given: "Mary", surname: "Smith" }] } }, // → I2
        { operation: "add_fact", personId: "I1", fact: { type: "Death", date: "1899", sources: [{ ref: "S1" }] } }, // → F2; refs the S1 added by op #0
      ],
    });
    expect(r.ok).toBe(true);
    if (!r.ok || !("results" in r)) return;
    expect(r.results.map((x) => x.operation)).toEqual(["add_source", "add_person", "add_fact"]);
    expect(r.results[0].assignedIds?.source).toBe("S1");
    expect(r.results[1].assignedIds?.person).toBe("I2");
    expect(r.results[2].assignedIds?.fact).toBe("F2");
    expect(r.filesWritten).toEqual(["tree.gedcomx.json"]);
    expect(await exists("tree.gedcomx.json.bak")).toBe(false);
    const tree = await readTree();
    expect(tree.sources.map((s: any) => s.id)).toEqual(["S1"]);
    expect(tree.persons.map((p: any) => p.id)).toEqual(["I1", "I2"]);
  });

  it("intra-batch cross-op: add_person then add_relationship referencing the predicted I id validates", async () => {
    const t = onePerson();
    (t as any).sources = [{ id: "S1", title: "1850 Census" }];
    await writeProject(t);
    const r = await treeEdit({
      projectPath: dir,
      ops: [
        { operation: "add_person", person: { gender: "Female", names: [{ given: "Mary", surname: "Smith" }] } }, // → I2 (max I is I1)
        { operation: "add_relationship", relationship: { type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S1" }] } }, // references op #0's I2
      ],
    });
    expect(r.ok).toBe(true);
    if (!r.ok || !("results" in r)) return;
    expect(r.results[0].assignedIds?.person).toBe("I2");
    expect(r.results[1].assignedIds?.relationship).toBe("R1");
    expect((await readTree()).relationships[0]).toMatchObject({ id: "R1", person1: "I1", person2: "I2" });
  });

  it("(b) rolls back the whole batch on a validation failure — nothing written, no .bak", async () => {
    await writeProject(onePerson());
    const before = await readFile(join(dir, "tree.gedcomx.json"), "utf-8");
    const r = await treeEdit({
      projectPath: dir,
      ops: [
        { operation: "add_source", source: { title: "Valid source" } }, // ok alone → S1
        { operation: "add_relationship", relationship: { type: "ParentChild", parent: "I1", child: "I_GHOST", sources: [{ ref: "S1" }] } }, // valid ref (refs op #0's S1) but dangling child → validation fails
      ],
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(/I_GHOST/);
    expect(await readFile(join(dir, "tree.gedcomx.json"), "utf-8")).toBe(before); // including the valid source op
    expect(await exists("tree.gedcomx.json.bak")).toBe(false);
  });

  it("indexes a per-op precondition failure as ops[i] and writes nothing", async () => {
    await writeProject(onePerson());
    const before = await readFile(join(dir, "tree.gedcomx.json"), "utf-8");
    const r = await treeEdit({
      projectPath: dir,
      ops: [
        { operation: "add_source", source: { title: "ok" } }, // op 0 ok
        { operation: "add_person", person: { id: "I9", gender: "Male", names: [{ given: "X", surname: "Y" }] } as any }, // op 1 carries id → throws
      ],
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]).toMatch(/^ops\[1\]:/);
    expect(r.errors.join(" ")).toMatch(/must not carry an id/);
    expect(await readFile(join(dir, "tree.gedcomx.json"), "utf-8")).toBe(before);
    expect(await exists("tree.gedcomx.json.bak")).toBe(false);
  });

  it("rejects an empty ops array", async () => {
    await writeProject(onePerson());
    const r = await treeEdit({ projectPath: dir, ops: [] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(/non-empty/);
  });

  // ── String-coercion: the model sometimes serializes a large `ops` batch (or a
  // single-op nested object) as a JSON *string* (see coerce-json-arg.ts). The
  // tool recovers it rather than rejecting it into a slow one-op-per-call fallback.
  it("(coerce) applies an ops batch that arrives as a JSON string", async () => {
    await writeProject(onePerson());
    const opsArray = [
      { operation: "add_source", source: { title: "1850 Census" } }, // → S1
      { operation: "add_person", person: { gender: "Female", names: [{ given: "Mary", surname: "Smith" }] } }, // → I2
      { operation: "add_fact", personId: "I1", fact: { type: "Death", date: "1899", sources: [{ ref: "S1" }] } }, // → F2; refs op #0's S1
    ];
    const r = await treeEdit({ projectPath: dir, ops: JSON.stringify(opsArray) as any });
    expect(r.ok).toBe(true);
    if (!r.ok || !("results" in r)) return;
    expect(r.results.map((x) => x.operation)).toEqual(["add_source", "add_person", "add_fact"]);
    expect(r.results[1].assignedIds?.person).toBe("I2");
    expect((await readTree()).persons.map((p: any) => p.id)).toEqual(["I1", "I2"]);
  });

  it("(coerce) applies a single-op whose nested object arrives as a JSON string", async () => {
    await writeProject(onePerson());
    const r = await treeEdit({
      projectPath: dir,
      operation: "add_source",
      source: JSON.stringify({ title: "Stringified source" }) as any,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((await readTree()).sources.map((s: any) => s.title)).toEqual(["Stringified source"]);
  });

  it("(coerce) leaves a non-JSON ops string alone → the existing non-empty-array error, writes nothing", async () => {
    await writeProject(onePerson());
    const before = await readFile(join(dir, "tree.gedcomx.json"), "utf-8");
    const r = await treeEdit({ projectPath: dir, ops: "not valid json" as any });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(/non-empty/);
    expect(await readFile(join(dir, "tree.gedcomx.json"), "utf-8")).toBe(before);
  });
});

// ─── add_relationship: sourceAssertionId resolution (tree-materialization-spec
// §8 — the same resolver materialize_facts uses) ───────────────────────────────
describe("tree_edit add_relationship: sourceAssertionId resolution", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tree-edit-source-assertion-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  async function writeProject(tree: any, research: any) {
    await writeFile(join(dir, "research.json"), JSON.stringify(research, null, 2));
    await writeProjectFile(join(dir, "tree.gedcomx.json"), JSON.stringify(tree, null, 2));
  }
  const readTree = async () => JSON.parse(await readFile(join(dir, "tree.gedcomx.json"), "utf-8"));

  const twoPersons = () => ({
    persons: [
      { id: "I1", gender: "Male", names: [{ id: "N1", given: "Thomas", surname: "Flynn", preferred: true }] },
      { id: "I2", gender: "Male", names: [{ id: "N2", given: "Patrick", surname: "Flynn", preferred: true }] },
    ],
    relationships: [],
    sources: [{ id: "S1", title: "1850 Census" }],
  });

  function source(over: Record<string, unknown> = {}) {
    return {
      id: "src_001",
      gedcomx_source_description_id: "S1",
      citation: "Test citation",
      citation_detail: { who: "", what: "", when_created: "", when_accessed: "", where: "", where_within: "" },
      source_classification: "original",
      repository: "Test Repository",
      access_date: "2026-01-01",
      ...over,
    };
  }

  function relationshipAssertion(over: Record<string, unknown> = {}) {
    return {
      id: "a_001",
      source_id: "src_001",
      record_id: "REC1",
      record_role: "child",
      record_persona_id: null,
      fact_type: "relationship",
      value: "",
      structured_value: { relationship_type: "child", related_person_role: "head_of_household" },
      date: null,
      place: null,
      standard_place: null,
      information_quality: "primary" as const,
      informant: "unknown",
      informant_proximity: "official_duty" as const,
      record_basis: "stated" as const,
      extracted_for_question_ids: [] as string[],
      ...over,
    };
  }

  function research(assertions: any[]) {
    return {
      project: { id: "rp_001", objective: "Test", status: "active", created: "2026-01-01", updated: "2026-01-01" },
      questions: [],
      plans: [],
      log: [],
      sources: [source()],
      assertions,
      person_evidence: [],
      conflicts: [],
      hypotheses: [],
      timelines: [],
      proof_summaries: [],
      evaluations: [],
    };
  }

  it("resolves the edge's source-ref from the relationship assertion, no literal ref needed", async () => {
    await writeProject(twoPersons(), research([relationshipAssertion()]));

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I1", child: "I2" } as any,
      sourceAssertionId: "a_001",
    });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rel = (await readTree()).relationships[0];
    expect(rel.sources).toEqual([{ ref: "S1", quality: 3 }]);
  });

  it("refuses a sourceAssertionId a re-extraction retired, and writes no edge (#3678)", async () => {
    await writeProject(
      twoPersons(),
      research([relationshipAssertion({ superseded_by: "retracted", superseded_reason: "no counterpart" })]),
    );

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I1", child: "I2" } as any,
      sourceAssertionId: "a_001",
    });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(/a_001' was retired by a re-extraction \(superseded_by retracted\)/);
    expect((await readTree()).relationships).toEqual([]);
  });

  it("indirect evidence resolves a lower ref quality (2), not 3", async () => {
    await writeProject(twoPersons(), research([relationshipAssertion({ record_basis: "inferred" })]));

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I1", child: "I2" } as any,
      sourceAssertionId: "a_001",
    });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rel = (await readTree()).relationships[0];
    expect(rel.sources).toEqual([{ ref: "S1", quality: 2 }]);
  });

  it("rejects a sourceAssertionId that establishes no relationship (a 'birth' assertion)", async () => {
    await writeProject(
      twoPersons(),
      research([relationshipAssertion({ id: "a_002", fact_type: "birth" })]),
    );

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I1", child: "I2" } as any,
      sourceAssertionId: "a_002",
    });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(
      /is a 'birth' assertion, which establishes no link between two parties/,
    );
    // The refusal names the accepted set, so the model can correct itself.
    expect(r.errors.join(" ")).toContain("parentage");
  });

  // A marriage register IS the assertion that establishes a Couple, and it is
  // the type the commonest Couple edge carries. While this arm accepted only
  // `relationship`, both this tool's description and materialize_facts's told
  // the caller to source that edge "with the same assertion via
  // sourceAssertionId" — an instruction the engine then refused.
  it("accepts a PascalCase fact_type and a parentage assertion — the SHARED predicate, from tree_edit's own call site", async () => {
    // The shared set is read through `isRelationshipEstablishing`, which folds
    // case, because `fact_type` is an open enum and models emit PascalCase for
    // it. Without a test on THIS side, replacing the predicate with a raw
    // `.has()` at this call site leaves the whole suite green, so the "both
    // tools agree" claim rests on nothing. This is that test.
    for (const factType of ["Marriage", "parentage", "ParentChild", "Relationship"]) {
      await writeProject(
        twoPersons(),
        research([
          relationshipAssertion({
            id: "a_007",
            fact_type: factType,
            record_role: "groom",
            structured_value: null,
          }),
        ]),
      );
      const r = await treeEdit({
        projectPath: dir,
        operation: "add_relationship",
        relationship: { type: "Couple", person1: "I1", person2: "I2" } as any,
        sourceAssertionId: "a_007",
      });
      expect(r.ok, factType).toBe(true);
      if (!r.ok) continue;
      expect((await readTree()).relationships[0].sources, factType).toEqual([
        { ref: "S1", quality: 3 },
      ]);
    }
  });

  it("accepts a 'marriage' assertion — the Couple edge's own provenance", async () => {
    await writeProject(
      twoPersons(),
      research([
        relationshipAssertion({
          id: "a_005",
          fact_type: "marriage",
          record_role: "groom",
          value: "Thomas Flynn married Mary Doyle, 12 May 1843",
          structured_value: null,
        }),
      ]),
    );

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: {
        type: "Couple",
        person1: "I1",
        person2: "I2",
        facts: [{ type: "Marriage", date: "12 May 1843" }],
      } as any,
      sourceAssertionId: "a_005",
    });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rel = (await readTree()).relationships[0];
    expect(rel.type).toBe("Couple");
    expect(rel.sources).toEqual([{ ref: "S1", quality: 3 }]);
    // A Couple fact with no sources of its own inherits the resolved ref.
    expect(rel.facts[0].sources).toEqual([{ ref: "S1", quality: 3 }]);
  });

  it("rejects an unknown sourceAssertionId", async () => {
    await writeProject(twoPersons(), research([relationshipAssertion()]));

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I1", child: "I2" } as any,
      sourceAssertionId: "a_999",
    });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(/a_999.*not found/);
  });

  it("a missing tree S-entry is an ERROR (mirrors materialize_facts, never a silent null ref)", async () => {
    const tree = twoPersons();
    (tree as any).sources = []; // S1 absent
    await writeProject(tree, research([relationshipAssertion()]));

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I1", child: "I2" } as any,
      sourceAssertionId: "a_001",
    });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(/S1/);
  });

  it("rejects sourceAssertionId supplied alongside a literal relationship.sources — ambiguous", async () => {
    await writeProject(twoPersons(), research([relationshipAssertion()]));

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I1", child: "I2", sources: [{ ref: "S1" }] } as any,
      sourceAssertionId: "a_001",
    });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toMatch(/not both/);
  });

  it("a Couple Marriage fact with no ref of its own inherits the resolved edge ref", async () => {
    await writeProject(
      twoPersons(),
      research([relationshipAssertion({ id: "a_003", structured_value: { relationship_type: "spouse" } })]),
    );

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: {
        type: "Couple",
        person1: "I1",
        person2: "I2",
        facts: [{ type: "Marriage", date: "1843" }], // no sources[] of its own
      } as any,
      sourceAssertionId: "a_003",
    });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rel = (await readTree()).relationships[0];
    expect(rel.sources).toEqual([{ ref: "S1", quality: 3 }]);
    expect(rel.facts[0].sources).toEqual([{ ref: "S1", quality: 3 }]);
  });

  it("composes with the ops[] batch form", async () => {
    await writeProject(twoPersons(), research([relationshipAssertion()]));

    const r = await treeEdit({
      projectPath: dir,
      ops: [
        {
          operation: "add_relationship",
          relationship: { type: "ParentChild", parent: "I1", child: "I2" },
          sourceAssertionId: "a_001",
        },
      ],
    });

    expect(r.ok).toBe(true);
    if (!r.ok || !("results" in r)) return;
    expect(r.results[0].assignedIds?.relationship).toBe("R1");
    const rel = (await readTree()).relationships[0];
    expect(rel.sources).toEqual([{ ref: "S1", quality: 3 }]);
  });
});

describe("tree_edit — warning gate integration (issue #2840)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tree-edit-wg-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeProject(tree: any, research: any = minimalResearch) {
    await writeFile(join(dir, "research.json"), JSON.stringify(research, null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(tree, null, 2));
  }
  const readTree = async () => JSON.parse(await readFile(join(dir, "tree.gedcomx.json"), "utf-8"));
  const readResearch = async () => JSON.parse(await readFile(join(dir, "research.json"), "utf-8"));

  // Person born 1800 with a death 1950 — a >120-year lifespan triggers
  // hasAgeRangeGreaterThan120, which is NOT in GATE_EXEMPT_TYPES.
  const longLifeTree = () => ({
    persons: [
      {
        id: "I1",
        gender: "Male",
        names: [{ id: "N1", given: "John", surname: "Smith", preferred: true }],
        facts: [{ id: "F1", type: "Birth", date: "1800", primary: true }],
      },
    ],
    relationships: [],
    sources: [{ id: "S1", title: "Parish Register" }],
  });

  // A child with one father, and a second father to add. Both men and the child
  // are individually plausible; the impossibility is purely relational, which is
  // why only a gate that SEES the parentage edge can catch it.
  const twoFathersTree = () => ({
    persons: [
      {
        id: "I1",
        gender: "Male",
        names: [{ id: "N1", given: "John", surname: "Smith", preferred: true }],
        facts: [{ id: "F1", type: "Birth", date: "1900", primary: true }],
      },
      {
        id: "I2",
        gender: "Male",
        names: [{ id: "N2", given: "Peter", surname: "Brown", preferred: true }],
        facts: [{ id: "F2", type: "Birth", date: "1902", primary: true }],
      },
      {
        id: "I3",
        gender: "Female",
        names: [{ id: "N3", given: "Mary", surname: "Smith", preferred: true }],
        facts: [{ id: "F3", type: "Birth", date: "1930", primary: true }],
      },
    ],
    relationships: [{ id: "R1", type: "ParentChild", parent: "I1", child: "I3" }],
    sources: [{ id: "S1", title: "Parish Register" }],
  });

  it("refuses a second biological father on a child (the parentage edge the gate used to miss)", async () => {
    // Returned ok: true on main. `computeTouchedPersonIds` read relationship
    // endpoints from `person1`/`person2` only -- the Couple pair -- so adding a
    // ParentChild edge, which carries `parent`/`child`, marked NOBODY as
    // touched and the gate computed warnings for no one. Over the committed e2e
    // final trees every ParentChild edge uses parent/child and none uses
    // person1/person2 (re-derive with dev/measure-parentage-gate-rate.ts).
    await writeProject(twoFathersTree());
    const treeBefore = await readTree();

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: {
        type: "ParentChild",
        parent: "I2",
        child: "I3",
        sources: [{ ref: "S1" }],
      },
    } as any);

    expect(r.ok).toBe(false);
    expect((r as any).reason).toBe("unjustified_warnings");
    expect(JSON.stringify((r as any).warnings)).toMatch(/tooManyFathers2/);
    expect(await readTree()).toEqual(treeBefore);
  });

  it("lands an adoptive second father by its subtype, never by a justified re-call", async () => {
    // The accept direction: the gate narrows, it does not forbid. An adoptive
    // second father goes in with its subtype, which no biological count reads.
    // A second biological father is routed to conflict-resolution instead, so a
    // justified re-call is refused (#2525).
    await writeProject(twoFathersTree());
    const refused = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I2", child: "I3", sources: [{ ref: "S1" }] },
    } as any);
    expect(refused.ok).toBe(false);

    const ok = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I2", child: "I3", sources: [{ ref: "S1" }] },
      warningJustifications: (refused as any).warnings.map((w: any) => ({
        warningId: w.warningId,
        justification: "Adoptive father, recorded on the 1940 decree.",
      })),
    } as any);
    expect(ok.ok).toBe(false);
    expect((ok as any).conflicts_surfaced?.map((c: any) => c.personId)).toEqual(["I3"]);

    const adoptive = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I2", child: "I3", subtype: "Adoptive", sources: [{ ref: "S1" }] },
    } as any);
    expect(adoptive.ok).toBe(true);
    const rels = (await readTree()).relationships.filter((r: any) => r.type === "ParentChild");
    expect(rels).toHaveLength(2);
  });

  // A parent born 30 years AFTER their child. `earliestChildBirthToBirth12` is
  // the only check that fires on this, and it was on the exempt list, so every
  // gated writer accepted it. Exempting it was reading the tag as a
  // child-bearing-age prior like its cutoff-14 gendered siblings; at cutoff 12
  // it is also the sole guard against an outright impossibility.
  const invertedGenerationsTree = () => ({
    persons: [
      {
        id: "I1",
        gender: "Female",
        names: [{ id: "N1", given: "Mary", surname: "Smith", preferred: true }],
        facts: [{ id: "F1", type: "Birth", date: "1900", primary: true }],
      },
      {
        id: "I2",
        gender: "Male",
        names: [{ id: "N2", given: "John", surname: "Smith", preferred: true }],
        facts: [{ id: "F2", type: "Birth", date: "1930", primary: true }],
      },
    ],
    relationships: [],
    sources: [{ id: "S1", title: "Parish Register" }],
  });

  it("refuses a parent born after their own child", async () => {
    await writeProject(invertedGenerationsTree());
    const treeBefore = await readTree();

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: {
        type: "ParentChild",
        parent: "I2",
        child: "I1",
        sources: [{ ref: "S1" }],
      },
    } as any);

    expect(r.ok).toBe(false);
    expect((r as any).reason).toBe("unjustified_warnings");
    expect(JSON.stringify((r as any).warnings)).toMatch(
      /earliestChildBirthToBirth12/,
    );
    expect(await readTree()).toEqual(treeBefore);
  });

  it("accepts an ordinary parentage edge — un-exempting the tag did not refuse every parent", async () => {
    // The other direction. Same two people, same operation, generations the
    // right way round: a guard that refuses this is worse than no guard.
    const tree = invertedGenerationsTree();
    tree.persons[1].facts[0].date = "1870";
    await writeProject(tree);

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: {
        type: "ParentChild",
        parent: "I2",
        child: "I1",
        sources: [{ ref: "S1" }],
      },
    } as any);

    expect(r.ok).toBe(true);
    const rels = (await readTree()).relationships.filter(
      (x: any) => x.type === "ParentChild",
    );
    expect(rels).toHaveLength(1);
  });

  it("refuses a write that introduces a >120-year-lifespan warning, tree unchanged", async () => {
    await writeProject(longLifeTree());
    const treeBefore = await readTree();

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_fact",
      personId: "I1",
      fact: { type: "Death", date: "1950", sources: [{ ref: "S1" }] },
    });

    expect(r.ok).toBe(false);
    expect((r as any).reason).toBe("unjustified_warnings");
    expect((r as any).warnings.length).toBeGreaterThan(0);
    const treeAfter = await readTree();
    expect(treeAfter).toEqual(treeBefore);
  });

  it("re-call with the returned warningId lands, persists justifications, and validates", async () => {
    await writeProject(longLifeTree());

    // First call: refused
    const refused = await treeEdit({
      projectPath: dir,
      operation: "add_fact",
      personId: "I1",
      fact: { type: "Death", date: "1950", sources: [{ ref: "S1" }] },
    });
    expect(refused.ok).toBe(false);
    const warnId = (refused as any).warnings[0].warningId;
    expect(warnId).toBeTruthy();

    // Re-call with justification
    const justified = await treeEdit({
      projectPath: dir,
      operation: "add_fact",
      personId: "I1",
      fact: { type: "Death", date: "1950", sources: [{ ref: "S1" }] },
      warningJustifications: [
        { warningId: warnId, justification: "Death date confirmed in probate record" },
      ],
    });

    expect(justified.ok).toBe(true);
    if (!justified.ok) return;
    expect(justified.filesWritten).toContain("research.json");

    // Persisted justification
    const research = await readResearch();
    expect(research.warning_justifications).toHaveLength(1);
    expect(research.warning_justifications[0].warning_id).toBe(warnId);
    expect(research.warning_justifications[0].justification).toBe(
      "Death date confirmed in probate record",
    );
    expect(research.warning_justifications[0].recorded_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Project validates
    const validation = await validateProject(dir);
    expect(validation.valid).toBe(true);
  });

  it("re-call with blank justification is refused", async () => {
    await writeProject(longLifeTree());

    const refused = await treeEdit({
      projectPath: dir,
      operation: "add_fact",
      personId: "I1",
      fact: { type: "Death", date: "1950", sources: [{ ref: "S1" }] },
    });
    expect(refused.ok).toBe(false);
    const warnId = (refused as any).warnings[0].warningId;

    const blank = await treeEdit({
      projectPath: dir,
      operation: "add_fact",
      personId: "I1",
      fact: { type: "Death", date: "1950", sources: [{ ref: "S1" }] },
      warningJustifications: [{ warningId: warnId, justification: "" }],
    });

    expect(blank.ok).toBe(false);
    expect((blank as any).reason).toBe("unjustified_warnings");
  });

  // Issue #2525: competing biological parentage is gated on its own finding,
  // read from the trees. These go through the real tree_edit, not the
  // detector alone.
  const parentage = () => ({
    persons: ["Patrick:Male:1845", "Thomas:Male:1815", "John:Male:1818", "Mary:Female:1820"].map((s, i) => {
      const [given, gender, birth] = s.split(":");
      return {
        id: `I${i + 1}`,
        gender,
        names: [{ id: `N${i + 1}`, given, surname: "Flynn", preferred: true }],
        facts: [{ id: `F${i + 1}`, type: "Birth", date: birth, primary: true }],
      };
    }),
    relationships: [{ id: "R1", type: "ParentChild", parent: "I2", child: "I1", sources: [{ ref: "S1" }] }],
    sources: [{ id: "S1", title: "1850 census" }],
  });
  const addParent = (parent: string, extra: object = {}) =>
    treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent, child: "I1", sources: [{ ref: "S1" }] },
      ...extra,
    } as any);

  it("refuses a ParentChild edge that gives the child a second father, tree unchanged", async () => {
    await writeProject(parentage());
    const treeBefore = await readTree();

    const r = await addParent("I3");

    expect(r.ok).toBe(false);
    expect((r as any).reason).toBe("unjustified_warnings");
    // The competing-parentage finding replaces the count warning for this
    // child, so the caller is asked once, under the finding's id. The issue
    // type stays tooManyFathers2; only the warningId is the finding's.
    expect((r as any).warnings.map((w: any) => [w.issueType, w.personId])).toEqual([["tooManyFathers2", "I1"]]);
    expect((r as any).warnings[0].warningId).toMatch(/^competingParentage|I1|Male|/);
    expect(await readTree()).toEqual(treeBefore);
  });

  // Decision 26: a father whose edge reads set aside from claims is not a rival.
  const setAsideResearch = () => ({ ...minimalResearch, ...{
  proof_summaries: [
    {
      id: "ps_001",
      question_id: "q_001",
      tier: "probable",
      claims: [
        { claim: "father", proof_tier: "probable", supporting_assertion_ids: [], relationship: { type: "ParentChild", parent: "I3", child: "I1" } },
        { claim: "not Thomas", proof_tier: "possible", polarity: "denied", supporting_assertion_ids: [], relationship: { type: "ParentChild", parent: "I2", child: "I1" } },
      ],
    },
  ],
} });

  it("adding the concluded father beside a father that reads set aside needs no justification", async () => {
    await writeProject(parentage(), setAsideResearch());
    const r = await addParent("I3");
    expect(r.ok).toBe(true);
    const edges = (await readTree()).relationships.map((e: any) => e.parent);
    expect(edges).toEqual(expect.arrayContaining(["I2", "I3"]));
  });

  it("a winner's edge beside a set-aside import lands; with no summary the same write is refused and routed", async () => {
    await writeProject(parentage());
    const refused = await addParent("I3");
    expect((refused as any).reason).toBe("unjustified_warnings");
    expect((refused as any).warnings[0].warningId).toMatch(/^competingParentage\|I1\|Male\|/);

    await writeProject(parentage(), setAsideResearch());
    expect((await addParent("I3")).ok).toBe(true);
  });

  it("still refuses a third father who has no claim, beside the winner and the set-aside import", async () => {
    const t = parentage();
    t.persons.push({ id: "I5", gender: "Male", names: [{ id: "N5", given: "James", surname: "Flynn", preferred: true }], facts: [] } as any);
    t.relationships.push({ id: "R2", type: "ParentChild", parent: "I3", child: "I1", sources: [{ ref: "S1" }] } as any);
    await writeProject(t, setAsideResearch());
    const r = await addParent("I5");
    expect((r as any).reason).toBe("unjustified_warnings");
  });

  // Decision 10: a pair a proof summary rules out cannot be added or corroborated.
  const ruledOutResearch = (parent = "I3") => ({
    ...minimalResearch,
    proof_summaries: [{
      id: "ps_009", question_id: "q_001", tier: "disproved",
      claims: [{ claim: "not John", proof_tier: "disproved", supporting_assertion_ids: [], relationship: { type: "ParentChild", parent, child: "I1" } }],
    }],
  });

  it("add_relationship refuses a pair a disproved claim covers, naming the summary", async () => {
    await writeProject(parentage(), ruledOutResearch());
    const before = await readTree();
    const r = await addParent("I3");
    expect(r.ok).toBe(false);
    expect((r as any).errors.join(" ")).toMatch(/proof summary ps_009 rules this pair out \(claim 'not John', disproved\)/);
    expect(await readTree()).toEqual(before);
  });

  it("the corroborate path refuses it too", async () => {
    await writeProject(parentage(), ruledOutResearch("I2"));
    const r = await addParent("I2");
    expect(r.ok).toBe(false);
    expect((r as any).errors.join(" ")).toMatch(/rules this pair out/);
  });

  it("a disproof of the biological father leaves a Step edge on the same pair free", async () => {
    const research = ruledOutResearch("I3");
    (research.proof_summaries[0].claims[0].relationship as any).subtype = "Biological";
    await writeProject(parentage(), research);
    const r = await treeEdit({
      projectPath: dir, operation: "add_relationship",
      relationship: { type: "ParentChild", subtype: "Step", parent: "I3", child: "I1", sources: [{ ref: "S1" }] },
    } as any);
    expect((r as any).errors?.join(" ") ?? "").not.toMatch(/rules this pair out/);
    expect(r.ok, JSON.stringify((r as any).errors)).toBe(true);
  });

  it("a disproved claim on another pair does not refuse", async () => {
    await writeProject(parentage(), ruledOutResearch("I3"));
    const r = await treeEdit({
      projectPath: dir, operation: "add_relationship",
      relationship: { type: "ParentChild", parent: "I4", child: "I1", sources: [{ ref: "S1" }] },
    } as any);
    expect((r as any).errors?.join(" ") ?? "").not.toMatch(/rules this pair out/);
  });

  // The proposed edge can be free while the edge it would corroborate is not:
  // an untyped edge matches any subtype.
  const typedRuledOut = (parent: string, subtype: string) => {
    const research = ruledOutResearch(parent);
    (research.proof_summaries[0].claims[0].relationship as any).subtype = subtype;
    return research;
  };
  const addStep = (parent: string, subtype?: string) =>
    treeEdit({
      projectPath: dir, operation: "add_relationship",
      relationship: { type: "ParentChild", ...(subtype ? { subtype } : {}), parent, child: "I1", sources: [{ ref: "S1" }] },
    } as any);

  it("refuses a Step add that would corroborate the ruled-out untyped edge", async () => {
    await writeProject(parentage(), typedRuledOut("I2", "Biological"));
    const before = await readTree();
    const r = await addStep("I2", "Step");
    expect(r.ok).toBe(false);
    expect((r as any).errors.join(" ")).toMatch(/would corroborate relationship 'R1', which proof summary ps_009 rules out/);
    expect((r as any).errors.join(" ")).toMatch(/have proof-conclusion revise the claim/);
    expect(await readTree()).toEqual(before);
  });

  it("refuses an untyped add that would corroborate a ruled-out Step edge", async () => {
    const t = parentage();
    (t.relationships[0] as any).subtype = "Step";
    await writeProject(t, typedRuledOut("I2", "Step"));
    const before = await readTree();
    const r = await addStep("I2");
    expect(r.ok).toBe(false);
    expect((r as any).errors.join(" ")).toMatch(/would corroborate relationship 'R1'/);
    expect(await readTree()).toEqual(before);
  });

  it("still corroborates a Step edge under a Biological disproof", async () => {
    const t = parentage();
    (t.relationships[0] as any).subtype = "Step";
    await writeProject(t, typedRuledOut("I2", "Biological"));
    const r = await addStep("I2", "Step");
    expect(r.ok, JSON.stringify((r as any).errors)).toBe(true);
  });

  it("the add refusal names proof-conclusion as the one that revises the claim", async () => {
    await writeProject(parentage(), ruledOutResearch());
    const r = await addParent("I3");
    expect((r as any).errors.join(" ")).toMatch(/Have proof-conclusion revise that claim first/);
  });

  it("update_relationship refuses a retype onto the ruled-out subtype", async () => {
    const t = parentage();
    (t.relationships[0] as any).subtype = "Step";
    await writeProject(t, typedRuledOut("I2", "Biological"));
    const before = await readTree();
    const r = await treeCorrect({ projectPath: dir, operation: "update_relationship", relationshipId: "R1", subtype: "Biological" } as any);
    expect(r.ok).toBe(false);
    expect((r as any).errors.join(" ")).toMatch(/proof summary ps_009 rules out 'Biological' for this pair \(claim 'not John', disproved\)/);
    expect(await readTree()).toEqual(before);
  });

  it("update_relationship lets a retype away from the ruled-out subtype through", async () => {
    await writeProject(parentage(), typedRuledOut("I2", "Biological"));
    // No claim names Step, so the retype carries its justification (retypeUnclaimed).
    const r = await treeCorrect({
      projectPath: dir, operation: "update_relationship", relationshipId: "R1", subtype: "Step",
      warningJustifications: [{ warningId: "retypeUnclaimed|R1|Step", justification: "The guardianship record names him." }],
    } as any);
    expect(r.ok, JSON.stringify((r as any).errors)).toBe(true);
    expect((await readTree()).relationships[0].subtype).toBe("Step");
  });

  it("update_relationship with no claims on file draws only the retype warning, and lands once justified", async () => {
    await writeProject(parentage());
    const refused: any = await treeCorrect({ projectPath: dir, operation: "update_relationship", relationshipId: "R1", subtype: "Step" } as any);
    expect(refused.warnings?.map((w: any) => w.warningId)).toEqual(["retypeUnclaimed|R1|Step"]);
    const r = await treeCorrect({
      projectPath: dir, operation: "update_relationship", relationshipId: "R1", subtype: "Step",
      warningJustifications: [{ warningId: "retypeUnclaimed|R1|Step", justification: "The guardianship record names him." }],
    } as any);
    expect(r.ok, JSON.stringify((r as any).errors)).toBe(true);
  });

  it("lets a ParentChild edge to a parent of the other sex through", async () => {
    await writeProject(parentage());

    const r = await addParent("I4");

    expect(r.ok).toBe(true);
    expect((await readTree()).relationships).toHaveLength(2);
    expect((r as any).conflicts_surfaced).toBeUndefined();
  });

  // Issue #2525: the refusal is the detector, and it names the route.
  const parentageResearch = {
    ...minimalResearch,
    sources: [{ id: "src_001", gedcomx_source_description_id: "S1" }],
    assertions: [
      { id: "a_001", source_id: "src_001", fact_type: "relationship" },
      { id: "a_002", source_id: "src_001", fact_type: "relationship" },
    ],
    person_evidence: [
      { id: "pe_001", assertion_id: "a_001", person_id: "I2", confidence: "probable", rationale: "x", created: "2026-01-01" },
    ],
  };
  const addParentFrom = (parent: string, sourceAssertionId: string, extra: object = {}) =>
    treeEdit({
      projectPath: dir,
      operation: "add_relationship",
      relationship: { type: "ParentChild", parent, child: "I1" },
      sourceAssertionId,
      ...extra,
    } as any);

  it("refuses a second father with conflicts_surfaced naming both claims and the route", async () => {
    await writeProject(parentage(), parentageResearch);

    const r = await addParentFrom("I3", "a_002");

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.conflicts_surfaced).toEqual([
      {
        personId: "I1",
        factType: "ParentChild",
        values: ["I2 Thomas Flynn (a_001)", "I3 John Flynn (a_002)"],
      },
    ]);
    expect(r.message).toMatch(/^This write gives a child a second biological parent of one sex\./);
    expect(r.message).toContain("warningJustifications cannot pass it");
    expect(r.message).toContain("add that edge with its subtype");
    expect(r.message).toContain("send each conflicts_surfaced entry to conflict-resolution");
    expect(r.message).not.toContain("Justify every other warningId");
    expect(r.errors).toEqual([r.message]);
  });

  it("refuses a competing parent even when its warning is justified, and writes nothing", async () => {
    await writeProject(parentage(), parentageResearch);
    const treeBefore = await readTree();
    const refused = await addParentFrom("I3", "a_002");
    const warningId = (refused as any).warnings[0].warningId;

    const r = await addParentFrom("I3", "a_002", {
      warningJustifications: [{ warningId, justification: "conflict c_001 recorded" }],
    });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("unjustified_warnings");
    expect(r.conflicts_surfaced?.map((c) => c.personId)).toEqual(["I1"]);
    expect(r.message).toContain("warningJustifications cannot pass it");
    expect(await readTree()).toEqual(treeBefore);
  });

  it("still refuses the chosen father once the conflict is resolved, naming the way through", async () => {
    const resolved = {
      ...parentageResearch,
      conflicts: [
        {
          id: "c_001",
          conflict_type: "identity",
          description: "Two candidate fathers for I1",
          disputed_attribute: "father",
          identity_question: "Is I1's father I2 or I3?",
          competing_assertion_ids: ["a_001", "a_002"],
          independence_analysis: "x",
          weighing_analysis: "x",
          preferred_assertion_id: "a_002",
          resolution_rationale: "x",
          status: "resolved",
          blocks_question_ids: [],
        },
      ],
    };
    await writeProject(parentage(), resolved);

    const r = await addParentFrom("I3", "a_002");

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toContain("remove the rejected parent's edge with tree_correct before adding the chosen one");
    expect(r.message).not.toContain("until it is resolved");
  });

  it("lands the chosen father once the rejected father's edge is gone", async () => {
    const t = parentage();
    t.relationships = (t.relationships as any[]).filter(
      (rel) => !(rel.type === "ParentChild" && rel.parent === "I2" && rel.child === "I1"),
    ) as any;
    await writeProject(t, parentageResearch);

    const r = await addParentFrom("I3", "a_002");

    expect(r.ok, JSON.stringify((r as any).errors)).toBe(true);
  });

  it("asks to justify the other warnings only when the refusal carries some", async () => {
    const t = parentage();
    t.persons[2].facts[0].date = "1840";
    await writeProject(t, parentageResearch);

    const r = await addParentFrom("I3", "a_002");

    expect(r.ok).toBe(false);
    if (r.ok) return;
    const ids = (r.warnings ?? []).map((w) => w.warningId ?? "");
    expect(ids.some((id) => id.startsWith("competingParentage|"))).toBe(true);
    expect(ids.some((id) => !id.startsWith("competingParentage|"))).toBe(true);
    expect(r.message).toMatch(/^This write gives a child a second biological parent of one sex\./);
    expect(r.message).toContain("Justify every other warningId");
  });

  it("refuses a new biological father even when tooManyFathers2 already stood", async () => {
    const t = parentage();
    t.persons.push({
      id: "I5",
      gender: "Male",
      names: [{ id: "N5", given: "James", surname: "Flynn", preferred: true }],
      facts: [{ id: "F5", type: "Birth", date: "1816", primary: true }],
    });
    (t.relationships as any[]).push({ id: "R2", type: "ParentChild", parent: "I3", child: "I1", subtype: "Adoptive", sources: [{ ref: "S1" }] });
    await writeProject(t, parentageResearch);

    const treeBefore = await readTree();

    const r = await addParentFrom("I5", "a_002");

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.conflicts_surfaced).toEqual([
      {
        personId: "I1",
        factType: "ParentChild",
        values: ["I2 Thomas Flynn (a_001)", "I5 James Flynn (a_002)"],
      },
    ]);
    expect(await readTree()).toEqual(treeBefore);
  });

  it("refuses a gender change that makes a parent a second father", async () => {
    const t = parentage();
    t.persons[3].gender = "Unknown";
    (t.relationships as any[]).push({ id: "R2", type: "ParentChild", parent: "I4", child: "I1", sources: [{ ref: "S1" }] });
    await writeProject(t, parentageResearch);
    const treeBefore = await readTree();

    const r = await treeCorrect({ projectPath: dir, operation: "update_person", personId: "I4", gender: "Male" } as any);

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.conflicts_surfaced?.map((c) => c.personId)).toEqual(["I1"]);
    expect(await readTree()).toEqual(treeBefore);
  });

  it("gates materialize_facts too: a gender it fills in can make a second father", async () => {
    const before = parentage() as any;
    before.persons[3].gender = "Unknown";
    before.relationships.push({ id: "R2", type: "ParentChild", parent: "I4", child: "I1", sources: [{ ref: "S1" }] });
    const after = structuredClone(before);
    after.persons[3].gender = "Male";

    const r = await checkWarningGate(before, after, parentageResearch, dir, undefined, "materialize_facts");

    expect(r && "ok" in r && r.ok === false).toBe(true);
    expect((r as any).conflicts_surfaced?.map((c: any) => c.personId)).toEqual(["I1"]);
  });

  it("a justification of any id, stale or real, leaves a competing parent refused with the route", async () => {
    await writeProject(parentage(), parentageResearch);
    const refused = await addParentFrom("I3", "a_002");
    const ids = (refused as any).warnings.map((w: any) => w.warningId);

    const r = await addParentFrom("I3", "a_002", {
      warningJustifications: [
        ...ids.map((warningId: string) => ({ warningId, justification: "recorded as c_001" })),
        { warningId: "not-a-real-id", justification: "x" },
      ],
    });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]).not.toContain("Stale warningId");
    expect(r.errors[0]).toContain("send each conflicts_surfaced entry to conflict-resolution");
    expect(r.conflicts_surfaced?.map((c) => c.personId)).toEqual(["I1"]);
  });

  it("never surfaces an adoptive second father as competing parentage", async () => {
    // tooManyFathers2 counts only biological parents, so an adoptive father
    // beside a biological one is the ordinary record of an adoption: it lands.
    await writeProject(parentage(), parentageResearch);

    const r: any = await addParent("I3", { relationship: { type: "ParentChild", parent: "I3", child: "I1", subtype: "Adoptive", sources: [{ ref: "S1" }] } });

    expect(r.ok).toBe(true);
    expect(r.conflicts_surfaced).toBeUndefined();
  });

  it("the stale-justification refusal carries errors too", async () => {
    await writeProject(longLifeTree());
    const fact = { type: "Death", date: "1950", sources: [{ ref: "S1" }] };
    const refused = await treeEdit({ projectPath: dir, operation: "add_fact", personId: "I1", fact });
    const real = (refused as any).warnings[0].warningId;

    const r = await treeEdit({
      projectPath: dir,
      operation: "add_fact",
      personId: "I1",
      fact,
      warningJustifications: [
        { warningId: real, justification: "probate confirms it" },
        { warningId: "not-a-real-id", justification: "x" },
      ],
    });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain("Stale warningId");
  });
});
