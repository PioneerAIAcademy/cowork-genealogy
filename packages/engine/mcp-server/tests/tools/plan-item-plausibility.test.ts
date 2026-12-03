import { describe, it, expect } from "vitest";
import {
  compoundJurisdictionError,
  hintsReviewRecordTypeError,
  OUTSIDE_SITE_NAMES,
  outsideSiteJurisdictionError,
  planItemFlags,
  planWindowFlag,
  routesToFamilySearch,
} from "../../src/utils/plan-item-plausibility.js";
import { buildExternalSearchUrlSchema } from "../../src/tools/build-external-search-url.js";
import { fileStoreOnly } from "../helpers/store-backend.js";

// Phase 3 item 5: "dead ends become next actions", and the next actions have to be
// usable. In the reported failure 2 of 8, then 1 of 3 suggestions were viable -- the
// rest "in the wrong place or years", including COUNTY records for a death in an
// independent city the locality guide had already flagged.
//
// A FLAG, never a gate. Searching a neighbouring jurisdiction can be deliberate and
// right, so this reports and the researcher decides. Repo doctrine: heuristics are
// flags, never gates.

const loc = (place: string): { place: string } => ({ place });

describe("planItemFlags — jurisdiction", () => {
  it("is quiet when the item sits inside a recorded locality", () => {
    const item = { jurisdiction: "Detroit, Wayne, Michigan, United States", date_range: "1880-1880" };
    expect(planItemFlags(item, [loc("Wayne, Michigan, United States")])).toEqual([]);
  });

  it("is quiet when the item IS the recorded locality", () => {
    const item = { jurisdiction: "Wayne, Michigan, United States", date_range: "1880-1880" };
    expect(planItemFlags(item, [loc("Wayne, Michigan, United States")])).toEqual([]);
  });

  it("flags a county search when the locality is an independent city", () => {
    // The reported failure, exactly: Baltimore City is independent and belongs to no
    // county, so county records cannot hold the death.
    const item = { jurisdiction: "Baltimore County, Maryland, United States", date_range: "1908-1908" };
    const flags = planItemFlags(item, [loc("Baltimore, Maryland, United States")]);
    expect(flags.some((f) => f.kind === "jurisdiction")).toBe(true);
  });

  it("says nothing when no locality has been recorded — it cannot know", () => {
    const item = { jurisdiction: "Anywhere, Nowhere", date_range: "1880-1880" };
    expect(planItemFlags(item, [])).toEqual([]);
  });

  it("is quiet when ANY recorded locality contains the item", () => {
    const item = { jurisdiction: "Baltimore, Maryland, United States", date_range: "1908-1908" };
    const flags = planItemFlags(item, [loc("Wayne, Michigan, United States"), loc("Baltimore, Maryland, United States")]);
    expect(flags).toEqual([]);
  });

  // Found in #3262's self-review: `jurisdiction` and a recorded locality are populated
  // by different callers, and only one routinely carries a trailing country. The same
  // place then compared as unrelated because the tail comparison no longer lined up.
  it("is quiet when the jurisdiction carries a country the recorded locality omits", () => {
    const item = { jurisdiction: "Detroit, Wayne, Michigan, United States", date_range: "1880-1880" };
    expect(planItemFlags(item, [loc("Wayne, Michigan")])).toEqual([]);
  });

  it("is quiet when the recorded locality carries a country the jurisdiction omits", () => {
    const item = { jurisdiction: "Detroit, Wayne, Michigan", date_range: "1880-1880" };
    expect(planItemFlags(item, [loc("Wayne, Michigan, United States")])).toEqual([]);
  });

  it("still flags a genuinely wrong county on either side of a country mismatch", () => {
    // The fix above must not turn ANY mismatch into a match -- only one that fails
    // solely on an extra outermost segment. A wrong county sits at the county/city
    // level, which stripping one OUTERMOST segment never reaches.
    const item = { jurisdiction: "Baltimore County, Maryland, United States", date_range: "1908-1908" };
    expect(
      planItemFlags(item, [loc("Baltimore, Maryland")]).some((f) => f.kind === "jurisdiction")
    ).toBe(true);
  });
});

describe("planItemFlags — enclosing jurisdictions", () => {
  // A statewide or national search covers the recorded county, so it is in the right
  // place. Routine, and flagging it drowned the real cases.
  for (const jurisdiction of ["Michigan, United States", "Michigan", "United States"]) {
    it(`is quiet for ${jurisdiction}, which encloses the recorded locality`, () => {
      expect(planItemFlags({ jurisdiction }, [loc("Wayne, Michigan, United States")])).toEqual([]);
    });
  }

  it("still flags a different state", () => {
    const flags = planItemFlags({ jurisdiction: "Ohio, United States" },
      [loc("Wayne, Michigan, United States")]);
    expect(flags.some((f) => f.kind === "jurisdiction")).toBe(true);
  });

  it("does not explain every flag with independent cities", () => {
    // The sentence was attached whether or not a city was involved.
    const [flag] = planItemFlags({ jurisdiction: "Ohio, United States" },
      [loc("Wayne, Michigan, United States")]);
    expect(flag.message).not.toMatch(/independent city/i);
  });
});

describe("planItemFlags — years", () => {
  it("flags a reversed range", () => {
    const item = { jurisdiction: "Wayne, Michigan, United States", date_range: "1920-1880" };
    const flags = planItemFlags(item, [loc("Wayne, Michigan, United States")]);
    expect(flags.some((f) => f.kind === "date_range")).toBe(true);
  });

  it("accepts a single-year range, which is how the corpus writes most of them", () => {
    const item = { jurisdiction: "Wayne, Michigan, United States", date_range: "1900-1900" };
    expect(planItemFlags(item, [loc("Wayne, Michigan, United States")])).toEqual([]);
  });

  it("says nothing about a range it cannot parse rather than guessing", () => {
    const item = { jurisdiction: "Wayne, Michigan, United States", date_range: "c. 1880s" };
    expect(planItemFlags(item, [loc("Wayne, Michigan, United States")])).toEqual([]);
  });

  it("never throws on a malformed item", () => {
    for (const bad of [{}, { jurisdiction: 5 }, { date_range: null }] as unknown[]) {
      expect(() => planItemFlags(bad as never, [loc("X")])).not.toThrow();
    }
  });
});

// --- The flags, through the real writer tool ----------------------------------------
//
// should-fix 14 of the #3262 self-review: this module was marked BUILT and imported by
// nothing but this file. A correct function nothing invokes looks identical to a working
// feature -- the plan called it built for two weeks while no caller existed.

import { researchAppend } from "../../src/tools/research-append.js";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function project(research: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "plan-"));
  mkdirSync(join(dir, "results"), { recursive: true });
  writeFileSync(join(dir, "research.json"), JSON.stringify({
    project: { id: "rp_t", status: "active" },
    questions: [{ id: "q_001", question: "Who were his parents?" }],
    plans: [{ id: "pl_001", question_id: "q_001" }],
    plan_items: [], log: [], sources: [], assertions: [], person_evidence: [],
    conflicts: [], hypotheses: [], timelines: [], proof_summaries: [],
    evaluations: [],
    localities: [{ id: "lo_001", place: "Schuylkill, Pennsylvania" }],
    ...research
  }), "utf8");
  writeFileSync(join(dir, "tree.gedcomx.json"),
    JSON.stringify({ persons: [{ id: "I1" }], relationships: [], sources: [] }), "utf8");
  return dir;
}

/** A schema-valid plan item; the tests vary only the field under test. */
const ITEM = {
  sequence: 1,
  record_type: "civil",
  jurisdiction: "Schuylkill, Pennsylvania",
  date_range: "1900-1910",
  repository: "FamilySearch",
  rationale: "Civil death registers name parents in this jurisdiction after 1893.",
  fallback_for: null,
  status: "planned",
};

async function append(dir: string, entry: Record<string, unknown>) {
  const out = await researchAppend({
    projectPath: dir, section: "plan_items", op: "append", planId: "pl_001", entry,
  } as never, undefined as never).catch((e: Error) => e);
  return out instanceof Error ? out.message : JSON.stringify(out);
}

describe("research_append surfaces the plan-item flags", () => {
  it("warns when the jurisdiction sits outside every recorded locality", async () => {
    const text = await append(project({}), { ...ITEM, jurisdiction: "Fairfax, Virginia" });
    expect(text).toMatch(/Fairfax, Virginia is not inside any locality/);
    // Names the localities it DID compare against, or the researcher cannot tell a
    // real inconsistency from a project that simply has not recorded a place yet.
    expect(text).toMatch(/Schuylkill, Pennsylvania/);
  });

  it("does NOT refuse the write — flags, never gates", async () => {
    // Searching a neighbouring jurisdiction can be deliberate. The whole design rests
    // on this reporting rather than blocking, so a refusal here is the defect.
    const text = await append(project({}), { ...ITEM, jurisdiction: "Fairfax, Virginia" });
    expect(text).toMatch(/"ok":\s*true/);
  });

  it("stays silent on a jurisdiction inside a recorded locality", async () => {
    const text = await append(project({}), { ...ITEM, jurisdiction: "Pottsville, Schuylkill, Pennsylvania" });
    expect(text).not.toMatch(/outside|inconsistent/i);
  });
});


// Issue #2424 (umbrella #2475): a plan that stops short of its question's own date
// window. The window is stated on the question by question-selection; the subject's
// lifetime is not a stand-in (measured: 145 of 391 committed plan-bearing questions,
// correct plans included). Advisory, decided 2026-10-01.

const q = (date_window?: string) => ({ id: "q_001", ...(date_window ? { date_window } : {}) });
const plan = (ranges: string[], extra: Record<string, unknown> = {}) => ({
  id: "pl_001", question_id: "q_001", status: "active",
  items: ranges.map((date_range) => ({ date_range, status: "planned" })), ...extra,
});

describe("planWindowFlag", () => {
  it("fires on the anders-monsen shape: items from 1797 against a 1777-1799 marriage window", () => {
    const msg = planWindowFlag(q("1777-1799"), [plan(["1820-1900", "1797-1900", "1891"])]);
    expect(msg).toMatch(/q_001's plans span 1797–1900 but its date window is 1777–1799: 20 of its 23 years/);
  });

  it("fires on the Rule B shape: censuses 1850 and 1860 against a 1845-1908 window", () => {
    expect(planWindowFlag(q("1845-1908"), [plan(["1850-1850", "1860"])])).toMatch(/53 of its 64 years/);
  });

  it("is silent on the correct marriage plan, 1770-1800", () => {
    expect(planWindowFlag(q("1777-1799"), [plan(["1770-1800"])])).toBeNull();
  });

  it("judges the span, not summed years: single-year censuses 1850…1900 cover 1845-1908", () => {
    expect(planWindowFlag(q("1845-1908"), [plan(["1850", "1860", "1870", "1880", "1900"])])).toBeNull();
  });

  it("pins the threshold at more than half: 10 of 20 uncovered is silent, 11 of 20 fires", () => {
    expect(planWindowFlag(q("1800-1819"), [plan(["1810-1819"])])).toBeNull();
    expect(planWindowFlag(q("1800-1819"), [plan(["1811-1819"])])).toMatch(/11 of its 20 years/);
  });

  it("counts a plan entirely outside the window as fully uncovered", () => {
    expect(planWindowFlag(q("1777-1799"), [plan(["1840-1880"])])).toMatch(/23 of its 23 years/);
  });

  it("has no opinion without a window, with a malformed one, or with no parseable item", () => {
    expect(planWindowFlag(q(), [plan(["1840-1880"])])).toBeNull();
    expect(planWindowFlag(q("c. 1780s"), [plan(["1840-1880"])])).toBeNull();
    expect(planWindowFlag(q("1799-1777"), [plan(["1840-1880"])])).toBeNull();
    expect(planWindowFlag(q("1777-1799"), [plan(["c. 1880s", ""])])).toBeNull();
  });

  it("leaves out skipped items and superseded plans — they search nothing", () => {
    const skipped = plan(["1770-1800"]);
    (skipped.items[0] as any).status = "skipped";
    expect(planWindowFlag(q("1777-1799"), [skipped, plan(["1840-1880"], { id: "pl_002" })])).toMatch(/23 of/);
    const retired = plan(["1770-1800"], { status: "superseded" });
    expect(planWindowFlag(q("1777-1799"), [retired, plan(["1840-1880"], { id: "pl_002" })])).toMatch(/23 of/);
  });

  it("reads only the question's own plans", () => {
    const other = plan(["1770-1800"], { id: "pl_002", question_id: "q_002" });
    expect(planWindowFlag(q("1777-1799"), [other, plan(["1840-1880"])])).toMatch(/23 of/);
  });
});

// A disputed-fact question whose plan stopped at the 1910 census: the span flag
// above stays silent (a death item reaches the window's end), so the census years
// themselves are named. US federal censuses only, 1890 skipped, none after 1950.
const GOOCHLAND = "Goochland, Virginia, United States";
const item = (record_type: string, date_range: string, extra: Record<string, unknown> = {}) => ({
  record_type, jurisdiction: GOOCHLAND, date_range, status: "planned", ...extra,
});
const censusPlan = (items: Record<string, unknown>[], extra: Record<string, unknown> = {}) => ({
  id: "pl_001", question_id: "q_001", status: "active", items, ...extra,
});

describe("planWindowFlag — US federal census years the plan leaves out", () => {
  it("names each census year in the window no census item covers (the c7m shape)", () => {
    const msg = planWindowFlag(q("1852-1952"), [censusPlan([
      item("census", "1870"), item("census", "1880"), item("census", "1900"),
      item("census", "1910"), item("vital_record", "1900-1960"),
    ])]);
    expect(msg).toMatch(/q_001: no item covers 1860, 1920, 1930, 1940, 1950 — US federal census years/);
    expect(msg).toMatch(/ in its date window 1852–1952\. Add a census item whose date_range covers each\.$/);
  });

  it("skips 1890 and never names a year after 1950", () => {
    expect(planWindowFlag(q("1880-1900"), [censusPlan([item("census", "1880"), item("census", "1900")])])).toBeNull();
    const msg = planWindowFlag(q("1930-1990"), [censusPlan([
      item("census", "1930"), item("census", "1940"), item("vital_record", "1930-1990"),
    ])]);
    expect(msg?.match(/no item covers ([\d, ]+) —/)?.[1]).toBe("1950");
  });

  it("counts a ranged census item as covering every census year inside it", () => {
    expect(planWindowFlag(q("1852-1952"), [censusPlan([
      item("census", "1860-1880"), item("census", "1900-1950"),
    ])])).toBeNull();
  });

  it("acts only when the plan has a US federal census item", () => {
    expect(planWindowFlag(q("1852-1952"), [censusPlan([item("vital_record", "1852-1952")])])).toBeNull();
    expect(planWindowFlag(q("1852-1952"), [censusPlan([
      item("census", "1861", { jurisdiction: "Essex, England" }), item("vital_record", "1852-1952"),
    ])])).toBeNull();
    expect(planWindowFlag(q("1852-1952"), [censusPlan([
      item("state_census", "1925"), item("vital_record", "1852-1952"),
    ])])).toBeNull();
  });

  it("reads a US jurisdiction written without its country", () => {
    expect(planWindowFlag(q("1852-1952"), [censusPlan([
      item("census", "1900", { jurisdiction: "Goochland County, Virginia" }),
    ])])).toMatch(/no item covers 1860, 1870, 1880, 1910/);
  });

  it("has no opinion without a date_window", () => {
    expect(planWindowFlag(q(), [censusPlan([item("census", "1900")])])).toBeNull();
  });

  it("leaves out superseded plans, and reads a skipped census item as the stated reason its year is left out", () => {
    const msg = planWindowFlag(q("1895-1925"), [
      censusPlan([item("census", "1920", { status: "skipped" })]),
      censusPlan([item("census", "1910")], { id: "pl_002", status: "superseded" }),
      censusPlan([item("census", "1900")], { id: "pl_003" }),
    ]);
    expect(msg?.match(/no item covers ([\d, ]+) —/)?.[1]).toBe("1910");
  });

  it("counts a census year another question's plan already searched (the flynn-first-plan-surveyed shape)", () => {
    // q_002's pl_001 searched the 1850 census on three sites; q_001's new plan
    // starts at 1860. Asking q_001 for 1850 again would re-plan a done search.
    const SCHUYLKILL = { jurisdiction: "Schuylkill County, Pennsylvania" };
    const done = censusPlan(
      ["pli_001", "pli_002", "pli_003"].map((id) => item("census", "1850", { ...SCHUYLKILL, id, status: "completed" })),
      { question_id: "q_002", status: "completed" },
    );
    const q001 = censusPlan(
      [...["1860", "1870", "1880", "1900"].map((y) => item("census", y, SCHUYLKILL)), item("death_record", "1908", SCHUYLKILL)],
      { id: "pl_002" },
    );
    expect(planWindowFlag(q("1845-1908"), [done, q001])).toBeNull();
    expect(planWindowFlag(q("1845-1908"), [q001])).toMatch(/no item covers 1850 —/);
  });

  it("counts only a completed item on another question's live plan", () => {
    const q001 = censusPlan([item("census", "1860-1880"), item("census", "1900")], { id: "pl_009" });
    for (const [status, planStatus] of [["planned", "active"], ["skipped", "active"], ["in_progress", "active"], ["completed", "superseded"]]) {
      const other = censusPlan([item("census", "1850", { status })], { question_id: "q_002", status: planStatus });
      expect(planWindowFlag(q("1845-1908"), [other, q001]), `${status}/${planStatus}`).toMatch(/no item covers 1850 —/);
    }
  });

  it("never lets another question's search silence its span note", () => {
    const other = censusPlan([item("census", "1850-1950", { status: "completed" })], { question_id: "q_002" });
    expect(planWindowFlag(q("1845-1908"), [other, censusPlan([item("census", "1850"), item("census", "1860")])]))
      .toMatch(/53 of its 64 years/);
  });

  it("counts another question's census only in a state the question's own census items search", () => {
    // q_003 searched the 1850 census for someone else, in Ohio. Patrick's 1850 in
    // Pennsylvania is still unsearched, so q_001 is still asked for it.
    const PA = { jurisdiction: "Schuylkill County, Pennsylvania" };
    const ohio = censusPlan([item("census", "1850", { jurisdiction: "Cuyahoga County, Ohio", status: "completed" })], { question_id: "q_003" });
    const pa = censusPlan([item("census", "1850", { jurisdiction: "Luzerne, Pennsylvania, United States", status: "completed" })], { question_id: "q_002" });
    const q001 = censusPlan([...["1860", "1870", "1880", "1900"].map((y) => item("census", y, PA)), item("death_record", "1908", PA)], { id: "pl_002" });
    expect(planWindowFlag(q("1845-1908"), [ohio, q001])).toMatch(/no item covers 1850 —/);
    expect(planWindowFlag(q("1845-1908"), [pa, q001])).toBeNull();
  });

  it("does not act on a plan whose only US federal census item is skipped", () => {
    expect(planWindowFlag(q("1852-1952"), [censusPlan([
      item("census", "1900", { status: "skipped" }), item("vital_record", "1852-1952"),
    ])])).toBeNull();
  });

  it("reads a range written with an en dash", () => {
    expect(planWindowFlag(q("1852-1952"), [censusPlan([
      item("census", "1900"), item("census", "1860–1950"), item("vital_record", "1852-1952"),
    ])])).toBeNull();
  });

  it("counts only US federal census items as covering a year", () => {
    const msg = planWindowFlag(q("1895-1925"), [censusPlan([
      item("census", "1900"), item("state_census", "1915-1925"),
      item("census", "1901-1911", { jurisdiction: "Essex, England" }), item("vital_record", "1895-1925"),
    ])]);
    expect(msg?.match(/no item covers ([\d, ]+) —/)?.[1]).toBe("1910, 1920");
  });

  it("gives both notes when the plan also falls short of the window's span", () => {
    const msg = planWindowFlag(q("1852-1952"), [censusPlan([item("census", "1860"), item("census", "1870")])]);
    expect(msg).toMatch(/date window is 1852–1952/);
    expect(msg).toMatch(/no item covers 1880, 1900, 1910/);
  });
});

describe("research_append surfaces the date-window flag", () => {
  const WINDOW_Q = [{ id: "q_001", question: "When did he marry?", date_window: "1777-1799" }];
  const withItems = (ranges: string[]) => [{
    id: "pl_001", question_id: "q_001", status: "active",
    items: ranges.map((date_range, i) => ({ ...ITEM, id: `pli_00${i + 1}`, sequence: i + 1, date_range })),
  }];

  it("warns on an item append that leaves the window uncovered, and still writes", async () => {
    const dir = project({ questions: WINDOW_Q, plans: withItems(["1820-1900"]) });
    const text = await append(dir, { ...ITEM, date_range: "1840-1880" });
    expect(text).toMatch(/"ok":\s*true/);
    expect(text).toMatch(/date window is 1777–1799/);
  });

  it("is silent when the plan reaches the window", async () => {
    const dir = project({ questions: WINDOW_Q, plans: withItems(["1820-1900"]) });
    expect(await append(dir, { ...ITEM, date_range: "1770-1800" })).not.toMatch(/date window/);
  });

  it("names a census year the plan leaves out, and still writes", async () => {
    const dir = project({
      questions: [{ id: "q_001", question: "What given name is on the 1900 census?", date_window: "1852-1952" }],
      plans: [{
        id: "pl_001", question_id: "q_001", status: "active",
        items: [{ ...ITEM, id: "pli_001", record_type: "vital_record", date_range: "1900-1960" }],
      }],
    });
    const text = await append(dir, { ...ITEM, sequence: 2, record_type: "census", jurisdiction: "Goochland, Virginia, United States", date_range: "1860-1910" });
    expect(text).toMatch(/"ok":\s*true/);
    expect(text).toMatch(/no item covers 1920, 1930, 1940, 1950/);
  });

  it("re-checks the census years on an update that changes an item's record_type", async () => {
    const dir = project({
      questions: [{ id: "q_001", question: "What given name is on the 1900 census?", date_window: "1895-1925" }],
      plans: [{
        id: "pl_001", question_id: "q_001", status: "active",
        items: ["1900", "1910", "1920"].map((date_range, i) => ({
          ...ITEM, id: `pli_00${i + 1}`, sequence: i + 1, record_type: "census",
          jurisdiction: "Goochland, Virginia, United States", date_range,
        })),
      }],
    });
    const out = await researchAppend({
      projectPath: dir, section: "plan_items", op: "update", planId: "pl_001",
      entryId: "pli_003", fields: { record_type: "city_directory" },
    } as never, undefined as never);
    expect(JSON.stringify(out)).toMatch(/no item covers 1920 —/);
  });

  it("is silent for a question with no date_window", async () => {
    const dir = project({ plans: withItems(["1820-1900"]) });
    expect(await append(dir, { ...ITEM, date_range: "1840-1880" })).not.toMatch(/date window/);
  });

  it("does not re-warn on a status-only item update — a search agent's write", async () => {
    const dir = project({ questions: WINDOW_Q, plans: withItems(["1820-1900"]) });
    const out = await researchAppend({
      projectPath: dir, section: "plan_items", op: "update", planId: "pl_001",
      entryId: "pli_001", fields: { status: "in_progress" },
    } as never, undefined as never);
    expect(JSON.stringify(out)).not.toMatch(/date window/);
  });

  it("warns on an update that moves an item's date_range out of the window", async () => {
    const dir = project({ questions: WINDOW_Q, plans: withItems(["1770-1800"]) });
    const out = await researchAppend({
      projectPath: dir, section: "plan_items", op: "update", planId: "pl_001",
      entryId: "pli_001", fields: { date_range: "1840-1880" },
    } as never, undefined as never);
    expect(JSON.stringify(out)).toMatch(/date window is 1777–1799/);
  });

  it("warns on a plans append whose inline items leave the window uncovered, and still writes", async () => {
    const dir = project({ questions: WINDOW_Q, plans: [] });
    const out = await researchAppend({
      projectPath: dir, section: "plans", op: "append",
      entry: { question_id: "q_001", status: "active", items: [{ ...ITEM, id: "pli_001", date_range: "1840-1880" }] },
    } as never, undefined as never).catch((e: Error) => e);
    const text = out instanceof Error ? out.message : JSON.stringify(out);
    expect(text).toMatch(/"ok":\s*true/);
    expect(text).toMatch(/date window is 1777–1799/);
  });

  it("warns on a plans update that replaces items with an uncovered set", async () => {
    const dir = project({ questions: WINDOW_Q, plans: withItems(["1770-1800"]) });
    const out = await researchAppend({
      projectPath: dir, section: "plans", op: "update", entryId: "pl_001",
      fields: { items: [{ ...ITEM, id: "pli_001", date_range: "1840-1880" }] },
    } as never, undefined as never);
    expect(JSON.stringify(out)).toMatch(/date window is 1777–1799/);
  });

  it("warns once per question for a batch of two item appends", async () => {
    const dir = project({ questions: WINDOW_Q, plans: withItems(["1820-1900"]) });
    const out = await researchAppend({
      projectPath: dir,
      ops: [
        { section: "plan_items", op: "append", planId: "pl_001", entry: { ...ITEM, date_range: "1840-1880" } },
        { section: "plan_items", op: "append", planId: "pl_001", entry: { ...ITEM, sequence: 2, date_range: "1850-1890" } },
      ],
    } as never, undefined as never);
    expect(JSON.stringify(out).match(/date window is 1777–1799/g)).toHaveLength(1);
  });
});

// A plan item names one place: search-records hands its jurisdiction to record_search
// as the one residencePlace. A run of ut_research_plan_wzk wrote "Alabama and Texas,
// United States", was only warned, and returned the warning as "cosmetic".

const TWO_STATES = [loc("Alabama, United States"), loc("Texas, United States")];

describe("compoundJurisdictionError", () => {
  for (const jurisdiction of [
    "Alabama and Texas, United States",
    "Hill County, Texas and Alabama, United States",
    "Blount County, Alabama and Smith County, Texas, United States",
    "Texas and Alabama",
    "Texas & Alabama",
    "Alabama or Texas",
    "Blount County, Alabama; Smith County, Texas",
    "Alabama / Texas, United States",
  ]) {
    it(`refuses ${jurisdiction}, every part of which is a researched locality`, () => {
      expect(compoundJurisdictionError({ jurisdiction }, TWO_STATES)).toMatch(/names \d places .*one item per place/);
    });
  }

  for (const [jurisdiction, localities] of [
    ["Lewis and Clark County, Montana, United States", [loc("Montana, United States")]],
    ["Antigua and Barbuda", [loc("Antigua and Barbuda")]],
    ["East and West Feliciana Parish, Louisiana", [loc("Louisiana, United States")]],
    ["Alabama and Georgia, United States", TWO_STATES],
    ["Smith County and Hill County, Texas", TWO_STATES],
    ["Andalusia, Covington, Alabama, United States", TWO_STATES],
    ["Alabama and Texas, United States", []],
  ] as const) {
    it(`leaves ${jurisdiction} alone (${localities.length} localities)`, () => {
      expect(compoundJurisdictionError({ jurisdiction }, [...localities])).toBeUndefined();
    });
  }

  it("never throws on a malformed item", () => {
    for (const bad of [{}, { jurisdiction: 7 }, { jurisdiction: null }, null as never]) {
      expect(compoundJurisdictionError(bad as never, TWO_STATES)).toBeUndefined();
    }
  });
});

describe("research_append refuses a plan item that names two places", () => {
  const states = { localities: [{ id: "lo_001", place: "Alabama, United States" }, { id: "lo_002", place: "Texas, United States" }] };

  it("refuses the append and writes nothing", async () => {
    const dir = project(states);
    const text = await append(dir, { ...ITEM, jurisdiction: "Alabama and Texas, United States" });
    expect(text).toMatch(/"ok":\s*false/);
    expect(text).toMatch(/names 2 places \(Alabama; Texas, United States\)/);
    expect(JSON.parse(readFileSync(join(dir, "research.json"), "utf8")).plans[0].items ?? []).toEqual([]);
  });

  it("refuses the same item inline on a plans append", async () => {
    const out = await researchAppend({
      projectPath: project(states), section: "plans", op: "append",
      entry: { question_id: "q_001", status: "active", items: [{ ...ITEM, id: "pli_001", jurisdiction: "Texas and Alabama" }] },
    } as never, undefined as never).catch((e: Error) => e);
    expect(out instanceof Error ? out.message : JSON.stringify(out)).toMatch(/names 2 places/);
  });

  it("accepts one item per place", async () => {
    const dir = project(states);
    expect(await append(dir, { ...ITEM, jurisdiction: "Alabama, United States" })).toMatch(/"ok":\s*true/);
    expect(await append(dir, { ...ITEM, sequence: 2, jurisdiction: "Texas, United States" })).toMatch(/"ok":\s*true/);
  });

  it("does not hold an edit to a compound item written before the rule", async () => {
    const dir = project({ ...states, plans: [{ id: "pl_001", question_id: "q_001", status: "active", items: [
      { ...ITEM, id: "pli_001", jurisdiction: "Alabama and Texas, United States" },
    ] }] });
    const out = await researchAppend({
      projectPath: dir, section: "plan_items", op: "update", planId: "pl_001", entryId: "pli_001",
      fields: { rationale: "Reworded." },
    } as never, undefined as never).catch((e: Error) => e);
    expect(out instanceof Error ? out.message : JSON.stringify(out)).toMatch(/"ok":\s*true/);
  });

  it("does not hold an update that re-sends the stored compound jurisdiction", async () => {
    const dir = project({ ...states, plans: [{ id: "pl_001", question_id: "q_001", status: "active", items: [
      { ...ITEM, id: "pli_001", jurisdiction: "Alabama and Texas, United States" },
    ] }] });
    const out = await researchAppend({
      projectPath: dir, section: "plan_items", op: "update", planId: "pl_001", entryId: "pli_001",
      fields: { jurisdiction: "Alabama and Texas, United States", rationale: "Reworded." },
    } as never, undefined as never).catch((e: Error) => e);
    expect(out instanceof Error ? out.message : JSON.stringify(out)).toMatch(/"ok":\s*true/);
  });

  it("checks an inline item on a plans update only when its jurisdiction changed", async () => {
    const stored = { ...ITEM, id: "pli_001", jurisdiction: "Alabama and Texas, United States" };
    const plans = [{ id: "pl_001", question_id: "q_001", status: "active", items: [stored] }];
    const update = (items: unknown[]) => researchAppend({
      projectPath: project({ ...states, plans }), section: "plans", op: "update", entryId: "pl_001",
      fields: { items },
    } as never, undefined as never).then(JSON.stringify, (e: Error) => e.message);
    expect(await update([{ ...stored, rationale: "Reworded." }])).toMatch(/"ok":\s*true/);
    expect(await update([{ ...stored, jurisdiction: "Texas and Alabama" }])).toMatch(/names 2 places/);
  });

  it("refuses an update that sets a compound jurisdiction", async () => {
    const dir = project({ ...states, plans: [{ id: "pl_001", question_id: "q_001", status: "active", items: [
      { ...ITEM, id: "pli_001", jurisdiction: "Alabama, United States" },
    ] }] });
    const out = await researchAppend({
      projectPath: dir, section: "plan_items", op: "update", planId: "pl_001", entryId: "pli_001",
      fields: { jurisdiction: "Alabama and Texas, United States" },
    } as never, undefined as never).catch((e: Error) => e);
    expect(out instanceof Error ? out.message : JSON.stringify(out)).toMatch(/names 2 places/);
  });
});

// #4665: a FamilySearch item whose jurisdiction names an outside site is routed to
// FamilySearch agents only, so the site is never searched. The Hagell session's
// pli_006 is the shape; the jimmie-jewel-neal and rationale cases are the
// legitimate work it must leave alone.
describe("outsideSiteJurisdictionError", () => {
  const PLI_006 = "Utah Territory and outside papers (Utah Digital Newspapers, Chronicling America)";
  const fs = (jurisdiction: string, over: Record<string, unknown> = {}) => ({
    repository: "FamilySearch",
    jurisdiction,
    ...over,
  });

  it("refuses the Hagell pli_006 jurisdiction verbatim, on the fixed name alone", () => {
    const msg = outsideSiteJurisdictionError(fs(PLI_006));
    expect(msg).toMatch(/'chronicling america'/);
    expect(msg).toMatch(/write a separate item per site whose repository is the site/);
  });

  it("names the state archive too when the project stored it as a link_text", () => {
    const msg = outsideSiteJurisdictionError(fs(PLI_006), ["Utah Digital Newspapers", "Search"]);
    expect(msg).toMatch(/'chronicling america', 'Utah Digital Newspapers'/);
  });

  it("refuses an item that names only a state archive, through the stored link_text", () => {
    const item = fs("Utah Territory (Utah Digital Newspapers)");
    expect(outsideSiteJurisdictionError(item)).toBeUndefined();
    expect(outsideSiteJurisdictionError(item, ["Utah Digital Newspapers"])).toMatch(/'Utah Digital Newspapers'/);
  });

  it("matches the repository case-insensitively, as the router does", () => {
    expect(outsideSiteJurisdictionError(fs("Ohio (Find a Grave)", { repository: "familysearch.org" }))).toMatch(
      /'find a grave'/,
    );
  });

  it("accepts a newspaper item that names FamilySearch alone", () => {
    expect(outsideSiteJurisdictionError(fs("Washington, Utah, United States", { record_type: "newspaper" }))).toBeUndefined();
  });

  it("accepts a plain place", () => {
    expect(outsideSiteJurisdictionError(fs("Washington County, Utah"), ["Utah Digital Newspapers"])).toBeUndefined();
  });

  it("accepts an item whose repository IS the outside site", () => {
    expect(outsideSiteJurisdictionError({ repository: "Utah Digital Newspapers", jurisdiction: PLI_006 }, ["Utah Digital Newspapers"])).toBeUndefined();
    expect(outsideSiteJurisdictionError({ repository: "Chronicling America", jurisdiction: PLI_006 })).toBeUndefined();
  });

  it("never reads the rationale, where a site is usually a FamilySearch collection title", () => {
    for (const rationale of [
      "Ancestry indexes the same collection.",
      "United States, GenealogyBank Historical Newspaper Obituaries",
      "Find a Grave Index",
    ]) {
      expect(outsideSiteJurisdictionError({ ...fs("Washington County, Utah"), rationale } as never)).toBeUndefined();
    }
  });

  it("ignores a one-word link_text: the corpus jurisdiction 'Search' would have refused", () => {
    // jimmie-jewel-neal run-2026-07-30_14-32-18 pli_012, verbatim; Ohio's live rows hold "Search".
    expect(outsideSiteJurisdictionError(fs("Alabama (statewide search, focus Blount County)"), ["Search", "Media"])).toBeUndefined();
  });

  it("matches whole words only", () => {
    expect(outsideSiteJurisdictionError(fs("Matriculation Lists, Ohio"))).toBeUndefined();
    expect(outsideSiteJurisdictionError(fs("Ohio (Ancestry)"))).toMatch(/'ancestry'/);
  });

  it("is quiet on a missing or non-string jurisdiction", () => {
    expect(outsideSiteJurisdictionError({ repository: "FamilySearch" })).toBeUndefined();
    expect(outsideSiteJurisdictionError({ repository: "FamilySearch", jurisdiction: 7 })).toBeUndefined();
  });

  it("reads a blank or missing repository as FamilySearch, as the router does", () => {
    // searchStepFor: `if (!repo || /familysearch/i.test(repo)) return "search-records"`.
    expect(outsideSiteJurisdictionError({ jurisdiction: PLI_006 })).toMatch(/'chronicling america'/);
    expect(outsideSiteJurisdictionError({ repository: "  ", jurisdiction: PLI_006 })).toMatch(/'chronicling america'/);
  });

  it("reads hyphens, '&' and odd whitespace as the plain spelling", () => {
    expect(outsideSiteJurisdictionError(fs("Blount County, Alabama (Find-A-Grave)"))).toMatch(/'find a grave'/);
    expect(outsideSiteJurisdictionError(fs("Ontario (Library & Archives Canada)"))).toMatch(/library and archives canada/);
    expect(outsideSiteJurisdictionError(fs("Utah (Chronicling\u00a0 America)"))).toMatch(/'chronicling america'/);
  });

  it("reads a Find a Grave, BillionGraves or Newspapers.com index title as a FamilySearch collection", () => {
    // "United States, Find a Grave Index" and "Newspapers.com Obituary Index" are FamilySearch
    // collections: a FamilySearch item naming one is right, and the refusal's "write a
    // separate item for the site" would be wrong.
    for (const jurisdiction of [
      "Blount County, Alabama (Find a Grave Index)",
      "Ohio (FindAGrave Indexes)",
      "Ohio (find-a-grave index, 1600s-current)",
      "Kentucky (Newspapers.com Obituary Index, 1800-current)",
      "Kentucky (Newspapers.com Stories and Events Index)",
      "Utah (BillionGraves Index)",
    ]) {
      expect(outsideSiteJurisdictionError(fs(jurisdiction)), jurisdiction).toBeUndefined();
    }
    expect(outsideSiteJurisdictionError(fs("Ohio (Find a Grave)"))).toMatch(/'find a grave'/);
    expect(outsideSiteJurisdictionError(fs("Ohio (Find a Grave Indexer notes)"))).toMatch(/'find a grave'/);
    expect(outsideSiteJurisdictionError(fs("Ohio (Find a Grave Index; Ancestry)"))).toMatch(/ names 'ancestry', an outside site,/);
    expect(outsideSiteJurisdictionError(fs("Ohio (Find a Grave and BillionGraves)"))).toMatch(/'find a grave', 'billiongraves'/);
    // A title reaching over a second site's name hides only its own site.
    expect(outsideSiteJurisdictionError(fs("Ohio (Find a Grave and Ancestry index)"))).toMatch(/ names 'ancestry', an outside site,/);
    expect(outsideSiteJurisdictionError(fs("Ohio (Newspapers.com four more words then index)"))).toMatch(/'newspapers\.com'/);
  });

  it("reads 'index' after any other site as the site: no FamilySearch collection is titled so", () => {
    for (const [jurisdiction, site] of [
      ["Ohio (Ancestry index)", "ancestry"],
      ["Ohio (FindMyPast Index)", "findmypast"],
      ["Ohio (MyHeritage indexes)", "myheritage"],
      ["Utah (Chronicling America Index)", "chronicling america"],
    ]) {
      expect(outsideSiteJurisdictionError(fs(jurisdiction)), jurisdiction).toMatch(new RegExp(`'${site}'`));
    }
    expect(outsideSiteJurisdictionError(fs("Utah (Utah Digital Newspapers Index)"), ["Utah Digital Newspapers"])).toMatch(
      /'Utah Digital Newspapers'/,
    );
  });

  it("never reads a stored name naming FamilySearch itself as an outside site", () => {
    // Both are live external_links_search link_texts (replay at 8b27bce44).
    const stored = ["images at FamilySearch", "Vermont Historical Society and the FamilySearch Library", "Utah Digital Newspapers"];
    expect(outsideSiteJurisdictionError(fs("Kent, England (images at FamilySearch)"), stored)).toBeUndefined();
    expect(
      outsideSiteJurisdictionError(fs("Vermont (Vermont Historical Society and the FamilySearch Library)"), stored),
    ).toBeUndefined();
    expect(outsideSiteJurisdictionError(fs("Utah (Utah Digital Newspapers)"), stored)).toMatch(/'Utah Digital Newspapers'/);
  });

  it("reads a stored name as a site only when it looks like one", () => {
    // Live link_texts are mostly collection titles and places: of 7,215 multi-word ones
    // the earlier cuts kept, 758 look like a site (replay at 9c501a1cc).
    const stored = [
      "Civil Registration", "Passenger Lists", "Civil Marriage Records, 1894-1896", "Los Angeles",
      "United States Passenger And Crew Lists, 1820-1957",
      "Utah Digital Newspapers", "Texas State Library and Archives", "The Scottish Genealogy Society", "Genealogy.net",
    ];
    for (const jurisdiction of [
      "Mexico (civil registration)",
      "New York (passenger lists)",
      "Los Angeles, California, United States",
      "Los Angeles County, California",
    ]) {
      expect(outsideSiteJurisdictionError(fs(jurisdiction), stored), jurisdiction).toBeUndefined();
    }
    for (const [jurisdiction, site] of [
      ["Utah (Utah Digital Newspapers)", "Utah Digital Newspapers"],
      ["Texas (Texas State Library and Archives)", "Texas State Library and Archives"],
      ["Scotland (The Scottish Genealogy Society)", "The Scottish Genealogy Society"],
      ["Germany (Genealogy.net)", "Genealogy.net"],
    ]) {
      expect(outsideSiteJurisdictionError(fs(jurisdiction), stored), jurisdiction).toMatch(`'${site}'`);
    }
  });

  it("reads a stored archive followed by 'film' or 'microfilm' as film FamilySearch holds", () => {
    const stored = ["Texas State Library and Archives", "Utah State Archives"];
    for (const jurisdiction of [
      "Texas (Texas State Library and Archives microfilm)",
      "Utah (Utah State Archives film)",
      "Utah (Utah State Archives probate films)",
      "Utah (Utah State Archives, microfilmed)",
    ]) {
      expect(outsideSiteJurisdictionError(fs(jurisdiction), stored), jurisdiction).toBeUndefined();
    }
    expect(outsideSiteJurisdictionError(fs("Texas (Texas State Library and Archives)"), stored)).toMatch(
      /'Texas State Library and Archives'/,
    );
    // Film follows only a stored name: no fixed site's film is held by FamilySearch.
    expect(outsideSiteJurisdictionError(fs("Ohio (Ancestry microfilm)"))).toMatch(/'ancestry'/);
  });

  it("reads punctuation before 'index' as the same collection title", () => {
    for (const jurisdiction of [
      "Blount County, Alabama (Find a Grave (index))",
      "Alabama (Find a Grave: Index)",
      "Alabama (Find a Grave - index)",
    ]) {
      expect(outsideSiteJurisdictionError(fs(jurisdiction)), jurisdiction).toBeUndefined();
    }
    // Only spaces join the words between, so a second site does not stretch the title.
    expect(outsideSiteJurisdictionError(fs("Ohio (Find a Grave; Ancestry index)"))).toMatch(/names 'ancestry', 'find a grave', outside sites/);
  });

  it("names a stored site whose name only contains a fixed site's letters", () => {
    const msg = outsideSiteJurisdictionError(
      fs("Germany (Matricula; Matriculation Society Archives)"),
      ["Matriculation Society Archives", "Chronicling America Archive"],
    );
    expect(msg).toMatch(/'matricula', 'Matriculation Society Archives', outside sites/);
    // A stored row holding a fixed name as a whole phrase is that site, named once.
    expect(outsideSiteJurisdictionError(fs("Utah (Chronicling America)"), ["Chronicling America"])).toMatch(
      /names 'chronicling america', an outside site/,
    );
  });

  it("quotes a stored link_text as stored, and matches it normalized", () => {
    const msg = outsideSiteJurisdictionError(fs("Ontario (library & archives of Upper-Canada)"), ["Library and Archives of Upper Canada"]);
    expect(msg).toMatch(/names 'Library and Archives of Upper Canada', an outside site/);
  });

  it("routes an item as the router does: fs_hints to search-hints, else by repository", () => {
    for (const r of [undefined, null, "", "  ", "FamilySearch", "familysearch.org", "FamilySearch Library"]) {
      expect(routesToFamilySearch({ repository: r }), String(r)).toBe(true);
    }
    for (const r of ["Ancestry", "Chronicling America", "Utah Digital Newspapers"]) {
      expect(routesToFamilySearch({ repository: r }), r).toBe(false);
      expect(routesToFamilySearch({ repository: r, record_type: "fs_hints" }), r).toBe(true);
    }
    expect(routesToFamilySearch(undefined)).toBe(true);
    expect(
      outsideSiteJurisdictionError({ repository: "Ancestry", record_type: "fs_hints", jurisdiction: "Ohio (Find a Grave)" }),
    ).toMatch(/'find a grave'/);
  });

  it("never reads a stored name made only of record words as a site", () => {
    const stored = ["Parish Registers", "Death Certificates", "1871 Census", "National Archives", "Utah Digital Newspapers"];
    for (const jurisdiction of [
      "Kent, England (parish registers)",
      "Ohio (death certificates)",
      "Lancashire, England (1871 census)",
      "United States (National Archives film)",
    ]) {
      expect(outsideSiteJurisdictionError(fs(jurisdiction), stored), jurisdiction).toBeUndefined();
    }
    expect(outsideSiteJurisdictionError(fs("Utah (Utah Digital Newspapers)"), stored)).toMatch(/'Utah Digital Newspapers'/);
  });

  it("names every site build_external_search_url builds, but the generic archive", () => {
    const sites = (buildExternalSearchUrlSchema.inputSchema.properties.site as { enum: string[] }).enum;
    const named = Object.keys(OUTSIDE_SITE_NAMES);
    expect(sites.filter((s) => s !== "digital_newspaper_archive" && !named.includes(s))).toEqual([]);
    expect(named.filter((s) => !sites.includes(s))).toEqual([]);
  });
});

// #4665 end to end: through `researchAppend`, so the stored link_texts must actually
// reach `applyOne` (an omitted trailing argument compiles clean and would leave the
// state-archive half inert).
describe("research_append refuses a FamilySearch plan item whose jurisdiction names an outside site", () => {
  const PLI_006 = "Utah Territory and outside papers (Utah Digital Newspapers, Chronicling America)";
  const UTAH = { localities: [{ id: "lo_001", place: "Washington, Utah, United States" }] };
  const withCollections = (dir: string, linkTexts: string[]) => {
    const rows = linkTexts.map((link_text, i) => ({
      key: `k${i}`, url: `https://example.org/${i}`, link_text, record_types: ["Newspapers"],
      place: "Utah, United States", cost: "free", content_type: "index", start_year: "", end_year: "",
    }));
    writeFileSync(join(dir, "external-collections.json"),
      JSON.stringify({ places: { "Utah, United States": { rows } } }), "utf8");
    return dir;
  };
  const NEWS = { ...ITEM, record_type: "newspaper", date_range: "1880-1885" };
  const items = () => JSON.parse(readFileSync(join(dirOf, "research.json"), "utf8")).plans[0].items ?? [];
  let dirOf = "";

  it("refuses pli_006 as written in the Hagell session, and writes nothing", async () => {
    dirOf = withCollections(project(UTAH), ["Utah Digital Newspapers"]);
    const text = await append(dirOf, { ...NEWS, jurisdiction: PLI_006 });
    expect(text).toMatch(/"ok":\s*false/);
    expect(text).toMatch(/'chronicling america', 'Utah Digital Newspapers'/);
    expect(items()).toEqual([]);
  });

  it("refuses a state-archive-only jurisdiction through external-collections.json", async () => {
    const jurisdiction = "Washington County, Utah (Utah Digital Newspapers)";
    expect(await append(project(UTAH), { ...NEWS, jurisdiction })).toMatch(/"ok":\s*true/);
    const text = await append(withCollections(project(UTAH), ["Utah Digital Newspapers"]), { ...NEWS, jurisdiction });
    expect(text).toMatch(/"ok":\s*false/);
    expect(text).toMatch(/'Utah Digital Newspapers'/);
  });

  it("refuses the same item inline on a plans append", async () => {
    const out = await researchAppend({
      projectPath: project({ ...UTAH, plans: [] }), section: "plans", op: "append",
      entry: { question_id: "q_001", status: "active", items: [{ ...NEWS, id: "pli_001", jurisdiction: PLI_006 }] },
    } as never, undefined as never).catch((e: Error) => e);
    expect(out instanceof Error ? out.message : JSON.stringify(out)).toMatch(/'chronicling america'/);
  });

  it("refuses an update that moves the jurisdiction onto a site", async () => {
    const dir = project({ ...UTAH, plans: [{ id: "pl_001", question_id: "q_001", status: "active", items: [
      { ...NEWS, id: "pli_001", jurisdiction: "Washington, Utah, United States" },
    ] }] });
    const out = await researchAppend({
      projectPath: dir, section: "plan_items", op: "update", planId: "pl_001", entryId: "pli_001",
      fields: { jurisdiction: PLI_006 },
    } as never, undefined as never).catch((e: Error) => e);
    expect(out instanceof Error ? out.message : JSON.stringify(out)).toMatch(/'chronicling america'/);
  });

  it("does not hold a status-only edit to an item written before the rule", async () => {
    const dir = project({ ...UTAH, plans: [{ id: "pl_001", question_id: "q_001", status: "active", items: [
      { ...NEWS, id: "pli_001", jurisdiction: PLI_006 },
    ] }] });
    const out = await researchAppend({
      projectPath: dir, section: "plan_items", op: "update", planId: "pl_001", entryId: "pli_001",
      fields: { status: "in_progress" },
    } as never, undefined as never).catch((e: Error) => e);
    expect(out instanceof Error ? out.message : JSON.stringify(out)).toMatch(/"ok":\s*true/);
  });

  it("does not hold a repository respelling that routes the same way, on an item written before the rule", async () => {
    const { repository: _omit, ...bare } = NEWS as Record<string, unknown>;
    const stored = { ...bare, id: "pli_001", jurisdiction: PLI_006 };
    const dir = project({ ...UTAH, plans: [{ id: "pl_001", question_id: "q_001", status: "active", items: [stored] }] });
    const viaPlans = await researchAppend({
      projectPath: dir, section: "plans", op: "update", entryId: "pl_001",
      fields: { items: [{ ...stored, repository: "" }] },
    } as never, undefined as never).catch((e: Error) => e);
    expect(viaPlans instanceof Error ? viaPlans.message : JSON.stringify(viaPlans)).toMatch(/"ok":\s*true/);
    const viaItem = await researchAppend({
      projectPath: dir, section: "plan_items", op: "update", planId: "pl_001", entryId: "pli_001",
      fields: { repository: "familysearch" },
    } as never, undefined as never).catch((e: Error) => e);
    expect(viaItem instanceof Error ? viaItem.message : JSON.stringify(viaItem)).toMatch(/"ok":\s*true/);
  });

  it("accepts the fix: the place on the FamilySearch item, each site on its own item", async () => {
    const dir = withCollections(project(UTAH), ["Utah Digital Newspapers", "Search"]);
    expect(await append(dir, { ...NEWS, jurisdiction: "Washington, Utah, United States" })).toMatch(/"ok":\s*true/);
    expect(await append(dir, { ...NEWS, sequence: 2, repository: "Utah Digital Newspapers", jurisdiction: "Washington, Utah, United States" })).toMatch(/"ok":\s*true/);
    expect(await append(dir, { ...NEWS, sequence: 3, repository: "Chronicling America", jurisdiction: "Utah, United States" })).toMatch(/"ok":\s*true/);
  });

  it("does not read a place's own page as a site: 'New York' under 'New York, United States'", async () => {
    // The live rows for New York and South Africa each list the place's own page under the
    // place's name; read as a site, they refused 87 ordinary corpus jurisdictions.
    const dir = project({ localities: [{ id: "lo_001", place: "New York, United States" }] });
    const rows = [
      { link_text: "New York", place: "New York, United States" },
      { link_text: "New York State Library", place: "New York, United States" },
    ].map((r, i) => ({ key: `k${i}`, url: `https://example.org/${i}`, record_types: [], cost: "free",
      content_type: "index", start_year: "", end_year: "", ...r }));
    writeFileSync(join(dir, "external-collections.json"),
      JSON.stringify({ places: { "New York, United States": { rows } } }), "utf8");
    expect(await append(dir, { ...ITEM, jurisdiction: "Saratoga County, New York, United States" })).toMatch(/"ok":\s*true/);
    expect(await append(dir, { ...ITEM, sequence: 2, jurisdiction: "Saratoga County, New York (New York State Library)" })).toMatch(
      /'New York State Library'/,
    );
  });

  it("refuses an update that moves a site's item onto FamilySearch, on the repository alone", async () => {
    const dir = project({ ...UTAH, plans: [{ id: "pl_001", question_id: "q_001", status: "active", items: [
      { ...NEWS, id: "pli_001", repository: "Chronicling America", jurisdiction: "Utah (Chronicling America)" },
    ] }] });
    const out = await researchAppend({
      projectPath: dir, section: "plan_items", op: "update", planId: "pl_001", entryId: "pli_001",
      fields: { repository: "FamilySearch" },
    } as never, undefined as never).catch((e: Error) => e);
    expect(out instanceof Error ? out.message : JSON.stringify(out)).toMatch(/'chronicling america'/);
  });

  it("refuses the same repository move on an inline item of a plans update", async () => {
    const stored = { ...NEWS, id: "pli_001", repository: "Chronicling America", jurisdiction: "Utah (Chronicling America)" };
    const dir = project({ ...UTAH, plans: [{ id: "pl_001", question_id: "q_001", status: "active", items: [stored] }] });
    const out = await researchAppend({
      projectPath: dir, section: "plans", op: "update", entryId: "pl_001",
      fields: { items: [{ ...stored, repository: "FamilySearch" }] },
    } as never, undefined as never).catch((e: Error) => e);
    expect(out instanceof Error ? out.message : JSON.stringify(out)).toMatch(/'chronicling america'/);
  });

  it("still writes when external-collections.json is malformed, on the fixed names alone", async () => {
    fileStoreOnly("a document that is not JSON cannot exist in the Postgres store");
    const dir = project(UTAH);
    writeFileSync(join(dir, "external-collections.json"), "{not json", "utf8");
    expect(await append(dir, { ...NEWS, jurisdiction: "Washington, Utah, United States" })).toMatch(/"ok":\s*true/);
    expect(await append(dir, { ...NEWS, jurisdiction: PLI_006 })).toMatch(/'chronicling america'/);
  });
});

// #4828: the hints-review item routes to the hints reviewer only on record_type
// "fs_hints". The two bad writes are copied from eval/runlogs/unit/research-plan
// v20_2026-11-20_21-09-59 (ut_research_plan_prof, `other`) and
// v20_2026-11-21_01-04-02 (ut_research_plan_subj, `church`).
describe("research_append refuses a hints-review plan item whose record_type is not fs_hints", () => {
  const PROF_OTHER = {
    sequence: 1, record_type: "other", jurisdiction: "Pottsville, Schuylkill County, Pennsylvania", date_range: "1842-1898",
    repository: "FamilySearch", fallback_for: null, status: "planned",
    rationale: "Review pending FamilySearch hints on ZZKR-TH2 before searching; an attached hint may already name Thomas Kerrigan's parents. The FamilySearch profile for Thomas (the project tree lists him with no parents) records a christening on 14 Mar 1842 at St. Patrick's Church, Pottsville, and a death in Pottsville in 1898.",
  };
  const SUBJ_CHURCH = {
    sequence: 1, record_type: "church", jurisdiction: "Schuylkill County, Pennsylvania", date_range: "1870-1873",
    repository: "FamilySearch", fallback_for: null, status: "planned",
    rationale: "Review pending FamilySearch hints on ZZKR-BR1 before searching. An attached hint may already answer when and where Bridget was baptized.",
  };
  const HINTS = { ...SUBJ_CHURCH, record_type: "fs_hints" };
  const stored = (item: Record<string, unknown>) => project({ plans: [{ id: "pl_001", question_id: "q_001", status: "active", items: [{ ...item, id: "pli_001" }] }] });
  const update = (dir: string, fields: Record<string, unknown>) => researchAppend({
    projectPath: dir, section: "plan_items", op: "update", planId: "pl_001", entryId: "pli_001", fields,
  } as never, undefined as never).then(JSON.stringify, (e: Error) => e.message);

  it("refuses both logged writes on a plan_items append, and writes nothing", async () => {
    for (const [bad, type] of [[PROF_OTHER, "'other'"], [SUBJ_CHURCH, "'church'"]] as const) {
      const dir = project({});
      const text = await append(dir, bad);
      expect(text).toMatch(/"ok":\s*false/);
      expect(text).toContain(`record_type is ${type}`);
      expect(text).toContain('set record_type: \\"fs_hints\\"');
      expect(JSON.parse(readFileSync(join(dir, "research.json"), "utf8")).plans[0].items ?? []).toEqual([]);
    }
  });

  it("refuses the same item inline on a plans append", async () => {
    const out = await researchAppend({
      projectPath: project({ plans: [] }), section: "plans", op: "append",
      entry: { question_id: "q_001", status: "active", items: [{ ...PROF_OTHER, id: "pli_001" }] },
    } as never, undefined as never).catch((e: Error) => e);
    expect(out instanceof Error ? out.message : JSON.stringify(out)).toMatch(/record_type is 'other'/);
  });

  it("refuses an update that flips an fs_hints item to church", async () => {
    expect(await update(stored(HINTS), { record_type: "church" })).toMatch(/record_type is 'church'/);
  });

  it("refuses an update that rewrites a church item's rationale into the hints-review one", async () => {
    expect(await update(stored({ ...SUBJ_CHURCH, rationale: "Baptism." }), { rationale: SUBJ_CHURCH.rationale })).toMatch(/record_type is 'church'/);
  });

  it("refuses the item inline on a plans update that changes its record_type", async () => {
    const out = await researchAppend({
      projectPath: stored(HINTS), section: "plans", op: "update", entryId: "pl_001",
      fields: { items: [{ ...HINTS, id: "pli_001", record_type: "other" }] },
    } as never, undefined as never).then(JSON.stringify, (e: Error) => e.message);
    expect(out).toMatch(/record_type is 'other'/);
  });

  it("accepts a correct fs_hints item", async () => {
    expect(await append(project({}), HINTS)).toMatch(/"ok":\s*true/);
  });

  it("accepts a non-hints item whose rationale mentions hints mid-sentence", async () => {
    const rationale = "Church registers; also review pending FamilySearch hints on ZZKR-BR1 if any remain.";
    expect(await append(project({}), { ...SUBJ_CHURCH, rationale })).toMatch(/"ok":\s*true/);
  });

  it("accepts a status-only update to a legacy bad item", async () => {
    expect(await update(stored(SUBJ_CHURCH), { status: "in_progress" })).toMatch(/"ok":\s*true/);
  });
});

describe("hintsReviewRecordTypeError", () => {
  it("is anchored to the start of the rationale, case-insensitively, after leading whitespace", () => {
    const item = (rationale: string, record_type = "church") => ({ rationale, record_type });
    expect(hintsReviewRecordTypeError(item("  review PENDING familysearch hints on X1"))).toMatch(/record_type is 'church'/);
    expect(hintsReviewRecordTypeError(item("Check FamilySearch hints on X1"))).toBeUndefined();
    expect(hintsReviewRecordTypeError(item("Review pending FamilySearch hints on X1", "fs_hints"))).toBeUndefined();
  });

  it("does not throw on a malformed item", () => {
    for (const bad of [undefined, null, {}, { rationale: 5 }, { rationale: null }]) {
      expect(hintsReviewRecordTypeError(bad as never)).toBeUndefined();
    }
  });
});
