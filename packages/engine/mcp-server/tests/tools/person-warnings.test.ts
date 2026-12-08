import { describe, it, expect } from "vitest";

import {
  getPersonName,
  hasEventBeforeBirth,
  earliestChildBirthToBirth,
  hasEventAfterDeath,
  hasAgeRangeGreaterThan,
  hasBurialAfterDeath,
  deathRangeGreaterThan,
  hasLateMarriage,
  hasEarlyMarriage,
  latestChildBirthToBirth,
  tooManyChildren,
  tooManyFathers,
  tooManyMothers,
  hasBlankName,
  hasDeathMoreThanNYearsAfterEarliestChildBirth,
  hasDeathMoreThanNYearsAfterEarliestParentBirth,
  missingFactsAndRelatives,
  childBirthLikeRange,
  earliestChildMarriageToBirth,
  latestChildBirthToMarriage,
  hasYoungSpouse,
  hasChristeningBeforeBirth,
  hasEventBeforeChristening,
  tooManyBirthDates,
  tooManyDeathDates,
  hasBurialBeforeDeath,
  __hasDeathBeforeChildBirthForTests,
  __hasDeathBeforeChildBirthLikeForTests,
  childMarriageToMarriage,
  hasDiffSurname,
  hasDelayedBurial,
  __hasNoChildrenConflictForTests,
  hasNoCoupleRelationshipsConflict,
  __hasStillbirthConflictForTests,
  __hasEventInOtherCountryForTests,
  calculateWarnings,
} from "../../src/tools/person-warnings.js";
import { Mob } from "../../src/utils/mob.js";
import { toSimplified } from "../../src/utils/gedcomx-convert.js";
import type {
  GedcomX,
  SimplifiedGedcomX,
  SimplifiedPerson,
} from "../../src/types/gedcomx.js";

// Final-mode (single-anchor) call: target === candidate === merged, isFinal=true
// — exactly what personWarningsTool does (warnings.java:118,
// getWarnings(mob, mob, mob, true)). The merge-only bucket never runs here.
const finalWarnings = (mob: Mob) => calculateWarnings(mob, mob, mob, true);
// Merge-mode call with one fixture standing in for all three mobs
// (isFinal=false), so the merge-only checks run against that fixture's
// relatives without authoring a second document. Used to prove the 13 moved
// checks still fire in merge mode.
const nonFinalWarnings = (mob: Mob) => calculateWarnings(mob, mob, mob, false);

// Shared by the Female45 emitter tests below: a parent with one child, one
// Birth fact apiece. Caller picks which id is the Mob anchor.
function buildParentChildTree(opts: {
  parentId?: string;
  childId?: string;
  parentGender: "Male" | "Female";
  childGender?: "Male" | "Female";
  parentBirthYear?: number;
  childBirthYear: number;
}) {
  const {
    parentId = "P",
    childId = "C",
    parentGender,
    childGender = "Male",
    parentBirthYear = 1786,
    childBirthYear,
  } = opts;
  return {
    persons: [
      {
        id: parentId,
        gender: parentGender,
        names: [{ id: "N", given: "Parent", surname: "S" }],
        facts: [
          {
            id: "F1",
            type: "Birth",
            date: String(parentBirthYear),
            standard_date: String(parentBirthYear),
          },
        ],
      },
      {
        id: childId,
        gender: childGender,
        names: [{ id: "N", given: "Child", surname: "S" }],
        facts: [
          {
            id: "F2",
            type: "Birth",
            date: String(childBirthYear),
            standard_date: String(childBirthYear),
          },
        ],
      },
    ],
    relationships: [
      { id: "R", type: "ParentChild", parent: parentId, child: childId },
    ],
  } satisfies SimplifiedGedcomX;
}

// ────────────────────────────────────────────────────────────────────
// getPersonName
// ────────────────────────────────────────────────────────────────────

describe("getPersonName", () => {
  it("returns the preferred name when one is marked preferred", () => {
    const person: SimplifiedPerson = {
      id: "I1",
      names: [
        { id: "N1", given: "Patrick", surname: "Flynn" },
        { id: "N2", preferred: true, given: "Patrick", surname: "O'Flynn" },
      ],
    };
    expect(getPersonName(person)).toBe("Patrick O'Flynn");
  });

  it("falls back to the first name when no name is preferred", () => {
    const person: SimplifiedPerson = {
      id: "I1",
      names: [
        { id: "N1", given: "Patrick", surname: "Flynn" },
        { id: "N2", given: "Pat", surname: "Smith" },
      ],
    };
    expect(getPersonName(person)).toBe("Patrick Flynn");
  });

  it("returns 'Unknown (id)' when the person has no names", () => {
    expect(getPersonName({ id: "I1", names: [] })).toBe("Unknown (I1)");
  });

  it("returns surname-only when given is missing", () => {
    const person: SimplifiedPerson = {
      id: "I1",
      names: [{ id: "N1", surname: "Flynn" }],
    };
    expect(getPersonName(person)).toBe("Flynn");
  });
});

// ────────────────────────────────────────────────────────────────────
// hasEventBeforeBirth — Java MobWarnings.hasEventBeforeBirth(mob, days)
// ────────────────────────────────────────────────────────────────────

describe("hasEventBeforeBirth predicate", () => {
  it("fires when the gap between earliest event and latest birth-like > days", () => {
    // Walter TimeTraveler: Death 1840, Birth 1850 → 10-year gap.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          names: [{ id: "N", given: "Walter", surname: "TimeTraveler" }],
          gender: "Male",
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
            { id: "F2", type: "Death", date: "1840", standard_date: "1840" },
          ],
        },
      ],
    };
    expect(hasEventBeforeBirth(new Mob(tree, "I1"), 365 * 2)).toBe(true);
  });

  it("does NOT fire on a 6-month gap (under Java's 2-year tolerance)", () => {
    // A subtle case: this would fire under the v1 "any gap" check but
    // does NOT fire under Java's hasEventBeforeBirth365_2.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Borderline", surname: "Case" }],
          facts: [
            // Birth June 1850, Death January 1850 — 5 months apart.
            {
              id: "F1",
              type: "Birth",
              date: "1 June 1850",
              standard_date: "1 Jun 1850",
            },
            {
              id: "F2",
              type: "Death",
              date: "1 January 1850",
              standard_date: "1 Jan 1850",
            },
          ],
        },
      ],
    };
    expect(hasEventBeforeBirth(new Mob(tree, "I1"), 365 * 2)).toBe(false);
  });

  it("uses the birth-like FAMILY — fires on Christening too, not just Birth", () => {
    // Anchor has only a Christening (no Birth). With the literal-"Birth"
    // pre-Java check this would have been skipped; with the birth-like
    // family it fires when other events are >2y earlier.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Just", surname: "Christened" }],
          facts: [
            {
              id: "F1",
              type: "Christening",
              date: "1850",
              standard_date: "1850",
            },
            { id: "F2", type: "Death", date: "1840", standard_date: "1840" },
          ],
        },
      ],
    };
    expect(hasEventBeforeBirth(new Mob(tree, "I1"), 365 * 2)).toBe(true);
  });

  it("returns false when there's no birth-like or no other event", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Only", surname: "Birth" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
          ],
        },
      ],
    };
    // Only fact is the birth itself. earliest event == latest birth, diff = 0.
    expect(hasEventBeforeBirth(new Mob(tree, "I1"), 365 * 2)).toBe(false);
  });

  // Knowing divergence from warnings.java:918 — see the predicate's docstring.
  // Each date is read as generously as it allows, so imprecision never
  // manufactures an event-before-birth on its own.
  const fact = (id: string, type: string, date: string) => ({
    id,
    type,
    date,
    standard_date: date,
  });
  const onePerson = (facts: ReturnType<typeof fact>[]) =>
    new Mob(
      {
        persons: [
          {
            id: "I1",
            gender: "Female",
            names: [{ id: "N", given: "Margaret", surname: "Mercer" }],
            facts,
          },
        ],
      },
      "I1",
    );

  it.each(["Abt 1868", "Est 1868", "Bef 1868", "Bet 1860 and 1868"])(
    "is silent when the only fact is an imprecise birth (%s)",
    (date) => {
      expect(hasEventBeforeBirth(onePerson([fact("F1", "Birth", date)]), 365 * 2)).toBe(false);
    },
  );

  it("is silent on an approximate birth and an approximate residence in the same year", () => {
    // Abt 1870 spans 1869-01-01..1871-12-31: the Java pairing reads 1,094 days.
    const mob = onePerson([fact("F1", "Birth", "Abt 1870"), fact("F2", "Residence", "Abt 1870")]);
    expect(hasEventBeforeBirth(mob, 365 * 2)).toBe(false);
  });

  it("is silent on year-only dates two years apart (generous gap 366 days)", () => {
    const mob = onePerson([fact("F1", "Birth", "1860"), fact("F2", "Residence", "1858")]);
    expect(hasEventBeforeBirth(mob, 365 * 2)).toBe(false);
  });

  it("still fires when imprecise dates are more than 2 years apart on every reading", () => {
    // Residence read as late as 1851-12-31, birth as early as 1859-01-01.
    const mob = onePerson([fact("F1", "Birth", "Abt 1860"), fact("F2", "Residence", "Abt 1850")]);
    expect(hasEventBeforeBirth(mob, 365 * 2)).toBe(true);
  });

  it("matches Java on exact dates: a death 3 years before birth fires", () => {
    const mob = onePerson([fact("F1", "Birth", "1 Jan 1850"), fact("F2", "Death", "1 Jan 1847")]);
    expect(hasEventBeforeBirth(mob, 365 * 2)).toBe(true);
  });

  // Diverges from Java on purpose: a christening after a dated Birth is not
  // where the birth is read from, so a late christening is not a contradiction.
  it("is silent on a christening 5 years after a dated Birth", () => {
    const mob = onePerson([fact("F1", "Birth", "1 Jan 1800"), fact("F2", "Christening", "1 Jan 1805")]);
    expect(hasEventBeforeBirth(mob, 365 * 2)).toBe(false);
  });

  it("is silent on Birth 1800 / Christening 1808, the issue's late christening", () => {
    const mob = onePerson([fact("F1", "Birth", "1 Jan 1800"), fact("F2", "Christening", "1 Jan 1808")]);
    expect(hasEventBeforeBirth(mob, 365 * 2)).toBe(false);
  });

  it("still fires on a death before the birth when a late christening is present", () => {
    const mob = onePerson([
      fact("F1", "Death", "1 Jan 1790"),
      fact("F2", "Birth", "1 Jan 1800"),
      fact("F3", "Christening", "1 Jan 1808"),
    ]);
    expect(hasEventBeforeBirth(mob, 365 * 2)).toBe(true);
  });

  it("still reads a christening as the birth when there is no Birth", () => {
    const mob = onePerson([fact("F1", "Residence", "1 Jan 1800"), fact("F2", "Christening", "1 Jan 1805")]);
    expect(hasEventBeforeBirth(mob, 365 * 2)).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────
// earliestChildBirthToBirth — Java MobWarnings.earliestChildBirthToBirth
// ────────────────────────────────────────────────────────────────────

describe("earliestChildBirthToBirth predicate", () => {
  const youngParentTree: SimplifiedGedcomX = {
    persons: [
      {
        id: "P",
        gender: "Male",
        names: [{ id: "N", given: "Young", surname: "Father" }],
        facts: [
          { id: "F1", type: "Birth", date: "1820", standard_date: "1820" },
        ],
      },
      {
        id: "C",
        gender: "Female",
        names: [{ id: "N", given: "The", surname: "Child" }],
        facts: [
          { id: "F2", type: "Birth", date: "1828", standard_date: "1828" },
        ],
      },
    ],
    relationships: [{ id: "R", type: "ParentChild", parent: "P", child: "C" }],
  };

  it("fires when parent was at or under cutoff at child's birth", () => {
    // 1828 − 1820 = 8 ≤ 14 → fires.
    expect(earliestChildBirthToBirth(new Mob(youngParentTree, "P"), 14)).toBe(
      true,
    );
  });

  it("fires at exactly the cutoff (Java uses gap <= cutoff, inclusive)", () => {
    // Parent 1814, Child 1828 → gap = 14, fires inclusively.
    const exactlyFourteen: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ id: "N", given: "Edge", surname: "Case" }],
          facts: [
            { id: "F1", type: "Birth", date: "1814", standard_date: "1814" },
          ],
        },
        {
          id: "C",
          gender: "Female",
          names: [{ id: "N", given: "The", surname: "Child" }],
          facts: [
            { id: "F2", type: "Birth", date: "1828", standard_date: "1828" },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    expect(earliestChildBirthToBirth(new Mob(exactlyFourteen, "P"), 14)).toBe(
      true,
    );
  });

  it("does not fire above cutoff", () => {
    const old: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ id: "N", given: "Old", surname: "Father" }],
          facts: [
            { id: "F1", type: "Birth", date: "1800", standard_date: "1800" },
          ],
        },
        {
          id: "C",
          gender: "Female",
          names: [{ id: "N", given: "The", surname: "Child" }],
          facts: [
            { id: "F2", type: "Birth", date: "1828", standard_date: "1828" },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    expect(earliestChildBirthToBirth(new Mob(old, "P"), 14)).toBe(false);
  });

  it("returns false when there are no children", () => {
    const childless: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ id: "N", given: "No", surname: "Children" }],
          facts: [
            { id: "F1", type: "Birth", date: "1820", standard_date: "1820" },
          ],
        },
      ],
    };
    expect(earliestChildBirthToBirth(new Mob(childless, "P"), 14)).toBe(false);
  });

  it("uses the birth-like FAMILY on both sides — child's Christening counts", () => {
    // Parent 1820, Child has ONLY a Christening (no Birth fact).
    const christeningOnly: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ id: "N", given: "Young", surname: "Father" }],
          facts: [
            { id: "F1", type: "Birth", date: "1820", standard_date: "1820" },
          ],
        },
        {
          id: "C",
          gender: "Female",
          names: [{ id: "N", given: "Just", surname: "Christened" }],
          facts: [
            {
              id: "F2",
              type: "Christening",
              date: "1828",
              standard_date: "1828",
            },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    expect(
      earliestChildBirthToBirth(new Mob(christeningOnly, "P"), 14),
    ).toBe(true);
  });

  // The child side reads each date's LATEST bound, so the check fires on a
  // certainty rather than a possibility. Every test above uses exact years,
  // where the two bounds coincide and the distinction is invisible — these
  // are the cases that tell them apart, and the reason #2840 could stop
  // exempting `earliestChildBirthToBirth12` from the write gate.
  const parentThen = (childDate: string): SimplifiedGedcomX => ({
    persons: [
      {
        id: "P",
        gender: "Male",
        names: [{ id: "N1", given: "The", surname: "Parent" }],
        facts: [
          { id: "F1", type: "Birth", date: "1860", standard_date: "1860" },
        ],
      },
      {
        id: "C",
        gender: "Female",
        names: [{ id: "N2", given: "The", surname: "Child" }],
        facts: [
          { id: "F2", type: "Birth", date: childDate, standard_date: childDate },
        ],
      },
    ],
    relationships: [{ id: "R", type: "ParentChild", parent: "P", child: "C" }],
  });

  it("does not fire on an imprecise child date whose LATEST bound clears the cutoff", () => {
    // `Bef 1880` spans 1870..1880. Read at its earliest bound the gap is
    // 1870 − 1860 = 10 ≤ 12 and this fired; the child may equally have been
    // born in 1880, at the parent's age 20. Firing on that is firing on a
    // possibility, and the gate refuses writes on the result.
    expect(
      earliestChildBirthToBirth(new Mob(parentThen("Bef 1880"), "P"), 12),
    ).toBe(false);
  });

  it("still fires when the child is born BEFORE the parent", () => {
    // The impossibility this tag is the only check for, and the one the
    // write gate stopped exempting. −10 ≤ 12.
    expect(
      earliestChildBirthToBirth(new Mob(parentThen("1850"), "P"), 12),
    ).toBe(true);
  });

  it("still fires on a precise date inside the cutoff", () => {
    // Guards the other direction: the latest-bound read must not stop the
    // check firing where it always did. Parent aged 8.
    expect(
      earliestChildBirthToBirth(new Mob(parentThen("1868"), "P"), 12),
    ).toBe(true);
  });

  it("does not fire on a precise date outside the cutoff", () => {
    expect(
      earliestChildBirthToBirth(new Mob(parentThen("1890"), "P"), 12),
    ).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// The age-12 tags are emitted ONCE PER IMPOSSIBLE CHILD, and the age-14
// tags name the child that actually tripped them.
//
// Both halves are a divergence from Java, recorded in
// person-warnings-tool-spec.md beside the latest-bound one. A single warning
// per parent cannot say WHICH child is impossible, and the write gate
// subtracts on a key that includes the child — so one warning keyed on
// whichever child sorted first made a second impossible child either refuse
// (key changed) or LAND (key already carried), depending only on the dates.
// ────────────────────────────────────────────────────────────────────

describe("age-12 is per impossible child", () => {
  const kid = (id: string, date: string) => ({
    id,
    gender: "Male",
    names: [{ id: `${id}-n`, given: id, surname: "X" }],
    facts: [{ id: `${id}b`, type: "Birth", date, standard_date: date }],
  });
  const mother = (children: Array<[string, string]>): SimplifiedGedcomX =>
    ({
      persons: [
        {
          id: "M",
          gender: "Female",
          names: [{ id: "M-n", given: "Mary", surname: "X" }],
          facts: [{ id: "Mb", type: "Birth", date: "1860", standard_date: "1860" }],
        },
        ...children.map(([id, d]) => kid(id, d)),
      ],
      relationships: children.map(([id], i) => ({
        id: `R${i}`,
        type: "ParentChild",
        parent: "M",
        child: id,
      })),
    }) as unknown as SimplifiedGedcomX;

  const age12 = (tree: SimplifiedGedcomX) => {
    const m = new Mob(tree, "M");
    return calculateWarnings(m, m, m, true).filter(
      (w) => w.issueType === "earliestChildBirthToBirth12",
    );
  };

  it("emits one warning per impossible child, not one for the parent", () => {
    // Mother born 1810 with children at 10 and 11 is a real corpus shape
    // (elisabetha-sugecz-parents). Keyed on one child, the other two were
    // invisible to the gate.
    const ws = age12(mother([["A", "1866"], ["B", "1868"], ["C", "1890"]]));
    expect(ws.map((w) => w.relatedPersonId).sort()).toEqual(["A", "B"]);
  });

  it("names the child that tripped it, not the earliest POSSIBLE one", () => {
    // B is certainly age 8. C spans 1850..1880 and is possible-only. Read at
    // the earliest bound C sorts first, so the warning named C and the
    // age-14 message read "at most -10".
    const ws = age12(mother([["B", "1868"], ["C", "Bet 1850 and 1880"]]));
    expect(ws.map((w) => w.relatedPersonId)).toEqual(["B"]);
  });

  it("does not fire on a child that is only possibly impossible", () => {
    expect(age12(mother([["C", "Bet 1850 and 1880"]]))).toEqual([]);
  });

  it("the age-14 message states the age that triggered it", () => {
    // A father born 1860 with a child `Bef 1874` trips the cutoff at exactly
    // 14; read at the child's earliest bound the message said 4.
    const tree = {
      persons: [
        {
          id: "M",
          gender: "Male",
          names: [{ id: "M-n", given: "John", surname: "X" }],
          facts: [{ id: "Mb", type: "Birth", date: "1860", standard_date: "1860" }],
        },
        kid("K", "Bef 1874"),
      ],
      relationships: [{ id: "R", type: "ParentChild", parent: "M", child: "K" }],
    } as unknown as SimplifiedGedcomX;
    const m = new Mob(tree, "M");
    const w = calculateWarnings(m, m, m, true).find(
      (x) => x.issueType === "earliestChildBirthToBirthMale14",
    );
    expect(w?.message).toContain("at most 14");
    expect(w?.relatedPersonId).toBe("K");
  });
});

// ────────────────────────────────────────────────────────────────────
// hasEventAfterDeath — Java MobWarnings.hasEventAfterDeath(mob, days)
// ────────────────────────────────────────────────────────────────────

describe("hasEventAfterDeath predicate", () => {
  it("fires when an event is dated > days after the latest deathlike", () => {
    // Mary PosthumousCensus: Death 1900, Census 1910 → 10y gap.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Mary", surname: "PosthumousCensus" }],
          facts: [
            { id: "F1", type: "Birth", date: "1830", standard_date: "1830" },
            { id: "F2", type: "Death", date: "1900", standard_date: "1900" },
            { id: "F3", type: "Census", date: "1910", standard_date: "1910" },
          ],
        },
      ],
    };
    expect(hasEventAfterDeath(new Mob(tree, "I1"), 365)).toBe(true);
  });

  it("does NOT fire on a Probate within 1 year of death (Java's tolerance)", () => {
    // Java: death-anchor includes deathlike family (Probate is deathlike),
    // so a Probate dated within the deathlike window doesn't fire.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Normal", surname: "Probate" }],
          facts: [
            { id: "F1", type: "Death", date: "1900", standard_date: "1900" },
            // Probate within a year of death — the deathlike family raises
            // the death anchor, so diff stays small and doesn't fire.
            { id: "F2", type: "Probate", date: "1900", standard_date: "1900" },
          ],
        },
      ],
    };
    expect(hasEventAfterDeath(new Mob(tree, "I1"), 365)).toBe(false);
  });

  it("returns false when there's no death-like fact", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Still", surname: "Living" }],
          facts: [
            { id: "F1", type: "Birth", date: "1990", standard_date: "1990" },
          ],
        },
      ],
    };
    expect(hasEventAfterDeath(new Mob(tree, "I1"), 365)).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// hasAgeRangeGreaterThan — Java MobWarnings.hasAgeRangeGreaterThan
// ────────────────────────────────────────────────────────────────────

describe("hasAgeRangeGreaterThan predicate", () => {
  it("fires for an implausible 130-year lifespan", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Methuselah", surname: "Outlier" }],
          facts: [
            { id: "F1", type: "Birth", date: "1800", standard_date: "1800" },
            { id: "F2", type: "Death", date: "1930", standard_date: "1930" },
          ],
        },
      ],
    };
    expect(hasAgeRangeGreaterThan(new Mob(tree, "I1"), 120)).toBe(true);
  });

  it("does NOT fire for a normal 85-year lifespan", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Normal", surname: "Lifespan" }],
          facts: [
            { id: "F1", type: "Birth", date: "1860", standard_date: "1860" },
            { id: "F2", type: "Death", date: "1945", standard_date: "1945" },
          ],
        },
      ],
    };
    expect(hasAgeRangeGreaterThan(new Mob(tree, "I1"), 120)).toBe(false);
  });

  it("uses the birth-like and death-like FAMILIES — fires on Christening + Burial", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Christened", surname: "Buried" }],
          facts: [
            {
              id: "F1",
              type: "Christening",
              date: "1800",
              standard_date: "1800",
            },
            { id: "F2", type: "Burial", date: "1925", standard_date: "1925" },
          ],
        },
      ],
    };
    expect(hasAgeRangeGreaterThan(new Mob(tree, "I1"), 120)).toBe(true);
  });

  it("returns false when birth-like or death-like is missing", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "No", surname: "Death" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
          ],
        },
      ],
    };
    expect(hasAgeRangeGreaterThan(new Mob(tree, "I1"), 120)).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// hasBurialAfterDeath — Java MobWarnings.hasBurialAfterDeath
// ────────────────────────────────────────────────────────────────────

describe("hasBurialAfterDeath predicate (fires when burial > N days BEFORE death under EVERY reading of the dates)", () => {
  it("fires when earliest Burial is more than 31 days before latest Death", () => {
    // Burial in 1890, Death in 1900 — burial 10 years BEFORE death.
    // Java's math: latest(Death) − earliest(Burial) = +days → fires.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Burial", surname: "BeforeDeath" }],
          facts: [
            { id: "F1", type: "Burial", date: "1890", standard_date: "1890" },
            { id: "F2", type: "Death", date: "1900", standard_date: "1900" },
          ],
        },
      ],
    };
    expect(hasBurialAfterDeath(new Mob(tree, "I1"), 31)).toBe(true);
  });

  it("does NOT fire when Burial is normally after Death", () => {
    // Death first, Burial a week later. Java's math goes negative → does
    // not fire.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Normal", surname: "Burial" }],
          facts: [
            {
              id: "F1",
              type: "Death",
              date: "1 Jan 1900",
              standard_date: "1 Jan 1900",
            },
            {
              id: "F2",
              type: "Burial",
              date: "8 Jan 1900",
              standard_date: "8 Jan 1900",
            },
          ],
        },
      ],
    };
    expect(hasBurialAfterDeath(new Mob(tree, "I1"), 31)).toBe(false);
  });

  it("returns false when Burial or Death is missing", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Only", surname: "Death" }],
          facts: [
            { id: "F1", type: "Death", date: "1900", standard_date: "1900" },
          ],
        },
      ],
    };
    expect(hasBurialAfterDeath(new Mob(tree, "I1"), 31)).toBe(false);
  });

  // ── Issue #2681: the ported Java pairing fired on data that is not
  // contradictory. These pin the narrowing in BOTH directions — the four
  // below must stay silent, and the genuine violations above must keep
  // firing. See the KNOWING DIVERGENCE note on hasBurialAfterDeath.

  it("does NOT fire on two year-only dates in the SAME year", () => {
    // The reported false positive. Java's pairing expands these to
    // earliest(Burial) = 1938-01-01 and latest(Death) = 1938-12-31 and
    // reports a 364-day violation from two identical recorded values.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Same", surname: "Year" }],
          facts: [
            { id: "F1", type: "Burial", date: "1938", standard_date: "1938" },
            { id: "F2", type: "Death", date: "1938", standard_date: "1938" },
          ],
        },
      ],
    };
    expect(hasBurialAfterDeath(new Mob(tree, "I1"), 31)).toBe(false);
  });

  it("does NOT fire on a year-only Burial with an exact Death later that year", () => {
    // Also reported. Burial "1961" cannot be shown to precede a death of
    // 28 Dec 1961: 31 Dec 1961 is inside the burial's own range.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Year", surname: "Only" }],
          facts: [
            { id: "F1", type: "Burial", date: "1961", standard_date: "1961" },
            {
              id: "F2",
              type: "Death",
              date: "28 Dec 1961",
              standard_date: "28 Dec 1961",
            },
          ],
        },
      ],
    };
    expect(hasBurialAfterDeath(new Mob(tree, "I1"), 31)).toBe(false);
  });

  it("does NOT fire when an imprecise Burial straddles an exact Death", () => {
    // Month-precision burial containing the death day: the burial could be
    // the 30th, after the death, so the contradiction is not established.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Straddle", surname: "Month" }],
          facts: [
            {
              id: "F1",
              type: "Burial",
              date: "Jun 1900",
              standard_date: "Jun 1900",
            },
            {
              id: "F2",
              type: "Death",
              date: "15 Jun 1900",
              standard_date: "15 Jun 1900",
            },
          ],
        },
      ],
    };
    expect(hasBurialAfterDeath(new Mob(tree, "I1"), 31)).toBe(false);
  });

  it("STILL fires on an imprecise Burial that cannot reach the Death", () => {
    // The other direction: even the last day of the burial year (1937-12-31)
    // is 366 days before the death, so every reading is contradictory. A
    // narrowing that swallowed this one would be too wide.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Real", surname: "Violation" }],
          facts: [
            { id: "F1", type: "Burial", date: "1937", standard_date: "1937" },
            {
              id: "F2",
              type: "Death",
              date: "1 Jan 1939",
              standard_date: "1 Jan 1939",
            },
          ],
        },
      ],
    };
    expect(hasBurialAfterDeath(new Mob(tree, "I1"), 31)).toBe(true);
  });

  it("STILL fires on two exact dates 32 days apart, and not on 31", () => {
    // Exact dates collapse both pairings to the same number, so the
    // narrowing must not move the 31-day threshold by a single day.
    const build = (burial: string): SimplifiedGedcomX => ({
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Edge", surname: "Case" }],
          facts: [
            { id: "F1", type: "Burial", date: burial, standard_date: burial },
            {
              id: "F2",
              type: "Death",
              date: "2 Feb 1900",
              standard_date: "2 Feb 1900",
            },
          ],
        },
      ],
    });
    // 1 Jan → 2 Feb 1900 = 32 days.
    expect(
      hasBurialAfterDeath(new Mob(build("1 Jan 1900"), "I1"), 31),
    ).toBe(true);
    // 2 Jan → 2 Feb 1900 = 31 days, not strictly greater.
    expect(
      hasBurialAfterDeath(new Mob(build("2 Jan 1900"), "I1"), 31),
    ).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// deathRangeGreaterThan — Java MobWarnings.deathRangeGreaterThan
// ────────────────────────────────────────────────────────────────────

describe("deathRangeGreaterThan predicate", () => {
  it("fires when death-like dates span more than 2 years", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Multi", surname: "Death" }],
          facts: [
            { id: "F1", type: "Death", date: "1900", standard_date: "1900" },
            { id: "F2", type: "Burial", date: "1905", standard_date: "1905" }, // 5y after, deathlike
          ],
        },
      ],
    };
    expect(deathRangeGreaterThan(new Mob(tree, "I1"), 2)).toBe(true);
  });

  it("does NOT fire for a tight death-like cluster within 2 years", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Normal", surname: "Death" }],
          facts: [
            { id: "F1", type: "Death", date: "1900", standard_date: "1900" },
            { id: "F2", type: "Burial", date: "1900", standard_date: "1900" },
          ],
        },
      ],
    };
    expect(deathRangeGreaterThan(new Mob(tree, "I1"), 2)).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// hasLateMarriage — Java MobWarnings.hasLateMarriage
// ────────────────────────────────────────────────────────────────────

describe("marriage warnings read the Couple edge, not only the person", () => {
  // A Marriage lives on the Couple relationship and is never duplicated onto
  // either spouse. Both predicates read only `person.facts` before this, so
  // across the committed corpus they saw 96 of 675 marriage-like facts and
  // missed 579 — they could fire only on a tree where a couple event had been
  // mis-materialized onto the person.
  const coupleTree = (birth: string, marriage: string): SimplifiedGedcomX => ({
    persons: [
      { id: "I1", gender: "Male", names: [{ id: "N1", given: "John", surname: "Smith" }],
        facts: [{ id: "F1", type: "Birth", date: birth, standard_date: birth }] },
      { id: "I2", gender: "Female", names: [{ id: "N2", given: "Mary", surname: "Jones" }] },
    ],
    relationships: [
      { id: "R1", type: "Couple", person1: "I1", person2: "I2",
        facts: [{ id: "F2", type: "Marriage", date: marriage, standard_date: marriage }] },
    ],
  });

  it("hasEarlyMarriage14 fires on a Marriage carried by the Couple edge", () => {
    expect(hasEarlyMarriage(new Mob(coupleTree("1850", "1860"), "I1"), 14)).toBe(true);
  });

  it("hasLateMarriage90 fires on a Marriage carried by the Couple edge", () => {
    expect(hasLateMarriage(new Mob(coupleTree("1800", "1900"), "I1"), 90)).toBe(true);
  });

  // The other direction: an ordinary marriage on the edge must stay silent, or
  // the fix turns a dead warning into a false one that blocks tree writes.
  it("must not fire: an ordinary marriage on the Couple edge warns on neither", () => {
    const mob = new Mob(coupleTree("1850", "1875"), "I1");
    expect(hasEarlyMarriage(mob, 14)).toBe(false);
    expect(hasLateMarriage(mob, 90)).toBe(false);
  });

  it("the fired warning cites the Couple-edge marriage, not just the birth", () => {
    // These tags refuse writes, and the refusal hands the agent the warning's
    // `facts`. Citing only the birth tells it "married before age 14" and gives
    // it nothing to check.
    const warnings = calculateWarnings(
      new Mob(coupleTree("1850", "1860"), "I1"),
      new Mob(coupleTree("1850", "1860"), "I1"),
      new Mob(coupleTree("1850", "1860"), "I1"),
      true,
    );
    const early = warnings.find((w) => w.issueType === "hasEarlyMarriage14");
    expect(early).toBeDefined();
    const ids = (early?.facts ?? []).map((f) => f.id);
    expect(ids).toContain("F2"); // the Marriage on the Couple edge
    expect(ids).toContain("F1"); // and the Birth it is measured against
  });

  it("the fired late-marriage warning cites the Couple-edge marriage, not just the birth", () => {
    const warnings = calculateWarnings(
      new Mob(coupleTree("1750", "1850"), "I1"),
      new Mob(coupleTree("1750", "1850"), "I1"),
      new Mob(coupleTree("1750", "1850"), "I1"),
      true,
    );
    const late = warnings.find((w) => w.issueType === "hasLateMarriage90");
    expect(late).toBeDefined();
    const ids = (late?.facts ?? []).map((f) => f.id);
    expect(ids).toContain("F2"); // the Marriage on the Couple edge
    expect(ids).toContain("F1"); // and the Birth it is measured against
  });

  it("reads only the anchor's own Couple edges, not another couple's", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "I1", gender: "Male", names: [{ id: "N1", given: "John", surname: "Smith" }],
          facts: [{ id: "F1", type: "Birth", date: "1850", standard_date: "1850" }] },
        { id: "I3", gender: "Male", names: [{ id: "N3", given: "Other", surname: "Man" }] },
        { id: "I4", gender: "Female", names: [{ id: "N4", given: "Other", surname: "Wife" }] },
      ],
      relationships: [
        // I1 is not a party to this edge; its 1851 Marriage must not reach I1.
        { id: "R9", type: "Couple", person1: "I3", person2: "I4",
          facts: [{ id: "F9", type: "Marriage", date: "1851", standard_date: "1851" }] },
      ],
    };
    expect(hasEarlyMarriage(new Mob(tree, "I1"), 14)).toBe(false);
  });
});

describe("hasLateMarriage predicate", () => {
  it("fires when latest marriage-like year is more than 90 years after latest birth-like year", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Centenarian", surname: "Bride" }],
          facts: [
            { id: "F1", type: "Birth", date: "1800", standard_date: "1800" },
            { id: "F2", type: "Marriage", date: "1900", standard_date: "1900" }, // 100y after
          ],
        },
      ],
    };
    expect(hasLateMarriage(new Mob(tree, "I1"), 90)).toBe(true);
  });

  it("does NOT fire for a normal marriage 25 years after birth", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Normal", surname: "Marriage" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
            { id: "F2", type: "Marriage", date: "1875", standard_date: "1875" },
          ],
        },
      ],
    };
    expect(hasLateMarriage(new Mob(tree, "I1"), 90)).toBe(false);
  });

  it("returns false when there's no marriage record", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Never", surname: "Married" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
          ],
        },
      ],
    };
    expect(hasLateMarriage(new Mob(tree, "I1"), 90)).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// hasEarlyMarriage — Java MobWarnings.hasEarlyMarriage
// ────────────────────────────────────────────────────────────────────

describe("hasEarlyMarriage predicate", () => {
  it("fires when marriage age is under 14", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Child", surname: "Bride" }],
          facts: [
            { id: "F1", type: "Birth", date: "1800", standard_date: "1800" },
            { id: "F2", type: "Marriage", date: "1810", standard_date: "1810" }, // age 10
          ],
        },
      ],
    };
    expect(hasEarlyMarriage(new Mob(tree, "I1"), 14)).toBe(true);
  });

  it("does not fire at exactly age 14 (Java uses strict <)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Edge", surname: "Case" }],
          facts: [
            { id: "F1", type: "Birth", date: "1800", standard_date: "1800" },
            { id: "F2", type: "Marriage", date: "1814", standard_date: "1814" }, // age exactly 14
          ],
        },
      ],
    };
    expect(hasEarlyMarriage(new Mob(tree, "I1"), 14)).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// latestChildBirthToBirth — Java MobWarnings.latestChildBirthToBirth
// ────────────────────────────────────────────────────────────────────

describe("latestChildBirthToBirth predicate", () => {
  it("fires when latest child is 80 years younger than self", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ id: "N", given: "Self", surname: "X" }],
          facts: [
            { id: "F1", type: "Birth", date: "1800", standard_date: "1800" },
          ],
        },
        {
          id: "C",
          gender: "Male",
          names: [{ id: "N", given: "Late", surname: "Child" }],
          facts: [
            { id: "F2", type: "Birth", date: "1885", standard_date: "1885" }, // 85y gap
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    expect(latestChildBirthToBirth(new Mob(tree, "P"), 80)).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────
// tooManyChildren / tooManyFathers / tooManyMothers
// ────────────────────────────────────────────────────────────────────

describe("structural counters", () => {
  function makeTreeWithRelatives(opts: {
    parents: Array<{ gender: "Male" | "Female" }>;
    children: number;
  }): SimplifiedGedcomX {
    const persons: SimplifiedGedcomX["persons"] = [
      {
        id: "I1",
        gender: "Male",
        names: [{ id: "N1", given: "Anchor", surname: "X" }],
      },
    ];
    const relationships: SimplifiedGedcomX["relationships"] = [];
    opts.parents.forEach((p, i) => {
      const id = `P${i}`;
      persons.push({
        id,
        gender: p.gender,
        names: [{ id: `NP${i}`, given: "Parent", surname: "X" }],
      });
      relationships.push({
        id: `RP${i}`,
        type: "ParentChild",
        parent: id,
        child: "I1",
      });
    });
    for (let i = 0; i < opts.children; i++) {
      const id = `C${i}`;
      persons.push({
        id,
        gender: "Male",
        names: [{ id: `NC${i}`, given: "Child", surname: "X" }],
      });
      relationships.push({
        id: `RC${i}`,
        type: "ParentChild",
        parent: "I1",
        child: id,
      });
    }
    return { persons, relationships };
  }

  it("tooManyChildren fires at cutoff 18 with 18 children", () => {
    const tree = makeTreeWithRelatives({ parents: [], children: 18 });
    expect(tooManyChildren(new Mob(tree, "I1"), 18)).toBe(true);
  });

  it("tooManyChildren does not fire at cutoff 18 with 17 children", () => {
    const tree = makeTreeWithRelatives({ parents: [], children: 17 });
    expect(tooManyChildren(new Mob(tree, "I1"), 18)).toBe(false);
  });

  it("tooManyFathers fires when there are 2 male parents", () => {
    const tree = makeTreeWithRelatives({
      parents: [{ gender: "Male" }, { gender: "Male" }],
      children: 0,
    });
    expect(tooManyFathers(new Mob(tree, "I1"))).toBe(true);
  });

  it("tooManyMothers fires when there are 2 female parents", () => {
    const tree = makeTreeWithRelatives({
      parents: [{ gender: "Female" }, { gender: "Female" }],
      children: 0,
    });
    expect(tooManyMothers(new Mob(tree, "I1"))).toBe(true);
  });

  it("tooManyFathers does not fire when there are 1 male + 1 female parent", () => {
    const tree = makeTreeWithRelatives({
      parents: [{ gender: "Male" }, { gender: "Female" }],
      children: 0,
    });
    expect(tooManyFathers(new Mob(tree, "I1"))).toBe(false);
  });

  // Only parents whose edge CLAIMS biological parentage count. #2840 made
  // these two tags refuse tree writes, so counting an Adoptive edge refuses
  // the write that records the adoption.
  const withParentSubtype = (
    sub: string | undefined,
    gender: "Male" | "Female",
  ) => {
    // BOTH parents take `gender`. Hardcoding the first as Male left the
    // mother case with one mother, so `tooManyMothers` returned false whatever
    // the subtype filter did and the test could not fail. The father cases are
    // unchanged by this — they already passed Male for both.
    const tree = makeTreeWithRelatives({
      parents: [{ gender }, { gender }],
      children: 0,
    });
    // Second parent edge only; the first stays an unqualified (biological) one.
    const second = tree.relationships!.filter((r) => r.type === "ParentChild")[1];
    if (sub) (second as { subtype?: string }).subtype = sub;
    return tree;
  };

  for (const sub of ["Adoptive", "Step", "Foster", "Guardian"]) {
    it(`tooManyFathers does not fire for a ${sub} father beside a biological one`, () => {
      expect(tooManyFathers(new Mob(withParentSubtype(sub, "Male"), "I1"))).toBe(
        false,
      );
    });
  }

  // `parent_subtype_recommended` is an OPEN enum, so nothing rejects a tree
  // carrying a case variant or the upstream GedcomX spelling whose `Parent`
  // suffix the simplified format drops and restores on round-trip. Matched as
  // an exact string, every one of these counted as biological.
  for (const sub of ["adoptive", "ADOPTIVE", "AdoptiveParent", "StepParent"]) {
    it(`tooManyFathers tolerates the subtype spelling "${sub}"`, () => {
      expect(
        tooManyFathers(new Mob(withParentSubtype(sub, "Male"), "I1")),
      ).toBe(false);
    });
  }

  it("counts an UNRECOGNIZED subtype as biological rather than guessing", () => {
    // The safe direction: a value we cannot interpret may mean anything, and
    // treating it as non-biological would silently drop a real second father.
    expect(
      tooManyFathers(new Mob(withParentSubtype("Putative", "Male"), "I1")),
    ).toBe(true);
  });

  it("tooManyMothers does not fire for an Adoptive mother beside a biological one", () => {
    expect(
      tooManyMothers(new Mob(withParentSubtype("Adoptive", "Female"), "I1")),
    ).toBe(false);
  });

  // The other direction, twice: an explicit `Biological` subtype and an absent
  // one must both still count, or the subtype filter has quietly disarmed the
  // check. Absent is biological by FamilySearch's data model, and 1427 of the
  // 2266 committed ParentChild edges carry no subtype at all.
  it("tooManyFathers still fires for two explicitly Biological fathers", () => {
    expect(
      tooManyFathers(new Mob(withParentSubtype("Biological", "Male"), "I1")),
    ).toBe(true);
  });

  it("tooManyFathers still fires when neither edge carries a subtype", () => {
    expect(
      tooManyFathers(new Mob(withParentSubtype(undefined, "Male"), "I1")),
    ).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────
// hasBlankName
// ────────────────────────────────────────────────────────────────────

describe("hasBlankName predicate", () => {
  it("fires when given name is the empty string", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "", surname: "Surname" }],
        },
      ],
    };
    expect(hasBlankName(new Mob(tree, "I1"))).toBe(true);
  });

  it("fires when surname is the empty string", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Given", surname: "" }],
        },
      ],
    };
    expect(hasBlankName(new Mob(tree, "I1"))).toBe(true);
  });

  it("does not fire when names are populated", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "John", surname: "Smith" }],
        },
      ],
    };
    expect(hasBlankName(new Mob(tree, "I1"))).toBe(false);
  });

  it("does not fire when a name field is undefined (Java only catches empty string)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", surname: "OnlySurname" }],
        },
      ],
    };
    expect(hasBlankName(new Mob(tree, "I1"))).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// hasDeathMoreThanNYearsAfterEarliestChildBirth — Java :902
// hasDeathMoreThanNYearsAfterEarliestParentBirth — Java :891
// missingFactsAndRelatives — Java :1930
// ────────────────────────────────────────────────────────────────────

describe("hasDeathMoreThanNYearsAfterEarliestChildBirth", () => {
  it("fires when earliestDeath − earliestChildBirth > 90", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ id: "N", given: "Self", surname: "X" }],
          facts: [
            { id: "F1", type: "Death", date: "1995", standard_date: "1995" },
          ],
        },
        {
          id: "C",
          gender: "Male",
          names: [{ id: "N", given: "Early", surname: "Child" }],
          facts: [
            { id: "F2", type: "Birth", date: "1900", standard_date: "1900" },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    expect(
      hasDeathMoreThanNYearsAfterEarliestChildBirth(new Mob(tree, "P"), 90),
    ).toBe(true);
  });
});

describe("hasDeathMoreThanNYearsAfterEarliestParentBirth", () => {
  it("fires when self death is > 200 years after a parent's earliest birth", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Female",
          names: [{ id: "N", given: "AncientLong", surname: "X" }],
          facts: [
            { id: "F1", type: "Death", date: "2050", standard_date: "2050" },
          ],
        },
        {
          id: "Pa",
          gender: "Male",
          names: [{ id: "N", given: "Way", surname: "Old" }],
          facts: [
            { id: "F2", type: "Birth", date: "1800", standard_date: "1800" },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "Pa", child: "P" },
      ],
    };
    expect(
      hasDeathMoreThanNYearsAfterEarliestParentBirth(new Mob(tree, "P"), 200),
    ).toBe(true);
  });
});

describe("missingFactsAndRelatives", () => {
  it("fires when anchor has no facts and no relatives", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Empty", surname: "Stub" }],
        },
      ],
    };
    expect(missingFactsAndRelatives(new Mob(tree, "I1"))).toBe(true);
  });

  it("does NOT fire when anchor has a Birth fact", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Has", surname: "Birth" }],
          facts: [
            { id: "F1", type: "Birth", date: "1900", standard_date: "1900" },
          ],
        },
      ],
    };
    expect(missingFactsAndRelatives(new Mob(tree, "I1"))).toBe(false);
  });

  it("does NOT fire when anchor has only a GenderChange fact but has relatives", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Anchor", surname: "X" }],
          facts: [{ id: "F1", type: "GenderChange" }],
        },
        {
          id: "P",
          gender: "Female",
          names: [{ id: "N", given: "Mom", surname: "X" }],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "I1" },
      ],
    };
    expect(missingFactsAndRelatives(new Mob(tree, "I1"))).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// childBirthLikeRange / earliestChildMarriageToBirth /
// latestChildBirthToMarriage / hasYoungSpouse
// ────────────────────────────────────────────────────────────────────

describe("childBirthLikeRange predicate", () => {
  it("fires when span between earliest and latest child birth is >= 40 years", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Female",
          names: [{ id: "N", given: "Long", surname: "Span" }],
        },
        {
          id: "C1",
          gender: "Female",
          names: [{ id: "N", given: "Early", surname: "X" }],
          facts: [
            { id: "F1", type: "Birth", date: "1800", standard_date: "1800" },
          ],
        },
        {
          id: "C2",
          gender: "Male",
          names: [{ id: "N", given: "Late", surname: "X" }],
          facts: [
            { id: "F2", type: "Birth", date: "1850", standard_date: "1850" }, // 50-year span
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "P", child: "C1" },
        { id: "R2", type: "ParentChild", parent: "P", child: "C2" },
      ],
    };
    expect(childBirthLikeRange(new Mob(tree, "P"), 40)).toBe(true);
  });
});

describe("earliestChildMarriageToBirth predicate", () => {
  it("fires when a child marries before anchor reaches age 30", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Female",
          names: [{ id: "N", given: "Young", surname: "Parent" }],
          facts: [
            { id: "F1", type: "Birth", date: "1800", standard_date: "1800" },
          ],
        },
        {
          id: "C",
          gender: "Male",
          names: [{ id: "N", given: "Child", surname: "Y" }],
          facts: [
            {
              id: "F2",
              type: "Marriage",
              date: "1825", // anchor was 25
              standard_date: "1825",
            },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    expect(earliestChildMarriageToBirth(new Mob(tree, "P"), 30)).toBe(true);
  });
});

describe("latestChildBirthToMarriage predicate", () => {
  it("fires when a child is born 35+ years after the anchor's latest marriage", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ id: "N", given: "Late", surname: "Father" }],
          facts: [
            {
              id: "F1",
              type: "Marriage",
              date: "1820",
              standard_date: "1820",
            },
          ],
        },
        {
          id: "C",
          gender: "Female",
          names: [{ id: "N", given: "Way", surname: "Late" }],
          facts: [
            { id: "F2", type: "Birth", date: "1860", standard_date: "1860" }, // 40y after
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    expect(latestChildBirthToMarriage(new Mob(tree, "P"), 35)).toBe(true);
  });
});

describe("hasYoungSpouse predicate", () => {
  it("fires when a spouse died before age 15", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Anchor", surname: "X" }],
        },
        {
          id: "S",
          gender: "Female",
          names: [{ id: "N", given: "Child", surname: "Spouse" }],
          facts: [
            { id: "F1", type: "Birth", date: "1800", standard_date: "1800" },
            { id: "F2", type: "Death", date: "1810", standard_date: "1810" }, // age 10
          ],
        },
      ],
      relationships: [
        { id: "R", type: "Couple", person1: "I1", person2: "S" },
      ],
    };
    expect(hasYoungSpouse(new Mob(tree, "I1"), 15)).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────
// hasChristeningBeforeBirth + hasEventBeforeChristening (fudge-dependent)
// ────────────────────────────────────────────────────────────────────

describe("hasChristeningBeforeBirth predicate", () => {
  it("fires when Christening year is at least 2 years before Birth year (overrides 365-day fudge)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Christened", surname: "Wrong" }],
          facts: [
            {
              id: "F1",
              type: "Christening",
              date: "1845",
              standard_date: "1845",
            },
            { id: "F2", type: "Birth", date: "1850", standard_date: "1850" },
          ],
        },
      ],
    };
    expect(hasChristeningBeforeBirth(new Mob(tree, "I1"))).toBe(true);
  });

  it("does NOT fire when Christening is same year as Birth (within fudge)", () => {
    // Birth 1850, Christening 1850. With 365-day fudge, year-only dates
    // get a full year of slack on each side, so the comparison doesn't
    // fire on this normal case.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Normal", surname: "Order" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
            {
              id: "F2",
              type: "Christening",
              date: "1850",
              standard_date: "1850",
            },
          ],
        },
      ],
    };
    expect(hasChristeningBeforeBirth(new Mob(tree, "I1"))).toBe(false);
  });
});

describe("hasEventBeforeChristening predicate", () => {
  it("fires when an event is more than 3 years before christening", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Event", surname: "Before" }],
          facts: [
            {
              id: "F1",
              type: "Christening",
              date: "1850",
              standard_date: "1850",
            },
            // Census in 1840 — 10 years before christening
            { id: "F2", type: "Census", date: "1840", standard_date: "1840" },
          ],
        },
      ],
    };
    expect(hasEventBeforeChristening(new Mob(tree, "I1"), 365 * 3)).toBe(true);
  });

  it("does NOT fire when the event is a Birth (excluded by BIRTH_AND_EVENT_REGISTRATION anti-set)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Birth", surname: "Before" }],
          facts: [
            {
              id: "F1",
              type: "Christening",
              date: "1850",
              standard_date: "1850",
            },
            // Birth in 1840 is allowed — Christening 10y after Birth is fine.
            { id: "F2", type: "Birth", date: "1840", standard_date: "1840" },
          ],
        },
      ],
    };
    expect(hasEventBeforeChristening(new Mob(tree, "I1"), 365 * 3)).toBe(false);
  });

  // Knowing divergence from warnings.java:930 — see the predicate's docstring.
  // The christening is in the event set too, so it must never fire against itself.
  const fact = (id: string, type: string, date: string) => ({
    id,
    type,
    date,
    standard_date: date,
  });
  const onePerson = (facts: ReturnType<typeof fact>[]) =>
    new Mob(
      {
        persons: [
          {
            id: "I1",
            gender: "Male",
            names: [{ id: "N", given: "Lone", surname: "Christening" }],
            facts,
          },
        ],
      },
      "I1",
    );

  it.each(["Abt 1868", "Est 1868", "Bef 1868", "Bet 1860 and 1868", "1868"])(
    "is silent when the only fact is an imprecise christening (%s)",
    (date) => {
      expect(hasEventBeforeChristening(onePerson([fact("F1", "Christening", date)]), 365 * 3)).toBe(false);
    },
  );

  it("is silent on a christening and a baptism both dated Bet 1860 and 1868", () => {
    const mob = onePerson([
      fact("F1", "Christening", "Bet 1860 and 1868"),
      fact("F2", "Baptism", "Bet 1860 and 1868"),
    ]);
    expect(hasEventBeforeChristening(mob, 365 * 3)).toBe(false);
  });

  it("still fires when imprecise dates are more than 3 years apart on every reading", () => {
    // Census read as late as 1842-12-31 (1841-12-31 plus the fudge), christening
    // as early as 1848-01-01 (1849-01-01 less the fudge).
    const mob = onePerson([fact("F1", "Christening", "Abt 1850"), fact("F2", "Census", "Abt 1840")]);
    expect(hasEventBeforeChristening(mob, 365 * 3)).toBe(true);
  });

  it("matches Java on exact dates: a residence 4 years before the christening fires", () => {
    const mob = onePerson([fact("F1", "Christening", "1 Jan 1850"), fact("F2", "Residence", "1 Jan 1846")]);
    expect(hasEventBeforeChristening(mob, 365 * 3)).toBe(true);
  });

  it("matches Java on exact dates: a residence 2 years before the christening is silent", () => {
    const mob = onePerson([fact("F1", "Christening", "1 Jan 1850"), fact("F2", "Residence", "1 Jan 1848")]);
    expect(hasEventBeforeChristening(mob, 365 * 3)).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// tooManyBirthDates / tooManyDeathDates / hasBurialBeforeDeath
// ────────────────────────────────────────────────────────────────────

describe("tooManyBirthDates predicate", () => {
  it("fires with 2 perfect Birth dates more than 30 days apart", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Conflict", surname: "Birth" }],
          facts: [
            {
              id: "F1",
              type: "Birth",
              date: "1 Jan 1900",
              standard_date: "1 Jan 1900",
            },
            {
              id: "F2",
              type: "Birth",
              date: "1 Jun 1900",
              standard_date: "1 Jun 1900", // 5 months later
            },
          ],
        },
      ],
    };
    expect(tooManyBirthDates(new Mob(tree, "I1"), 2)).toBe(true);
  });

  it("does NOT fire with 2 Birth dates within 30 days", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Close", surname: "Dates" }],
          facts: [
            {
              id: "F1",
              type: "Birth",
              date: "1 Jan 1900",
              standard_date: "1 Jan 1900",
            },
            {
              id: "F2",
              type: "Birth",
              date: "15 Jan 1900",
              standard_date: "15 Jan 1900",
            },
          ],
        },
      ],
    };
    expect(tooManyBirthDates(new Mob(tree, "I1"), 2)).toBe(false);
  });

  it("does NOT count year-only dates (only perfect DMY dates)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Year", surname: "Only" }],
          facts: [
            { id: "F1", type: "Birth", date: "1900", standard_date: "1900" },
            { id: "F2", type: "Birth", date: "1901", standard_date: "1901" },
          ],
        },
      ],
    };
    expect(tooManyBirthDates(new Mob(tree, "I1"), 2)).toBe(false);
  });
});

describe("tooManyDeathDates predicate", () => {
  it("fires with 2 perfect Death dates more than 14 days apart", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Conflict", surname: "Death" }],
          facts: [
            {
              id: "F1",
              type: "Death",
              date: "1 Jan 1900",
              standard_date: "1 Jan 1900",
            },
            {
              id: "F2",
              type: "Death",
              date: "1 Feb 1900",
              standard_date: "1 Feb 1900",
            },
          ],
        },
      ],
    };
    expect(tooManyDeathDates(new Mob(tree, "I1"), 14, 2)).toBe(true);
  });
});

describe("hasBurialBeforeDeath predicate", () => {
  it("fires when all burials precede all deaths", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Buried", surname: "Early" }],
          facts: [
            {
              id: "F1",
              type: "Death",
              date: "1 Jan 1900",
              standard_date: "1 Jan 1900",
            },
            {
              id: "F2",
              type: "Burial",
              date: "1 Jan 1890",
              standard_date: "1 Jan 1890", // 10 years before death
            },
          ],
        },
      ],
    };
    expect(hasBurialBeforeDeath(new Mob(tree, "I1"))).toBe(true);
  });

  it("does NOT fire when Burial is after Death (normal order)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Normal", surname: "Order" }],
          facts: [
            {
              id: "F1",
              type: "Death",
              date: "1 Jan 1900",
              standard_date: "1 Jan 1900",
            },
            {
              id: "F2",
              type: "Burial",
              date: "8 Jan 1900",
              standard_date: "8 Jan 1900",
            },
          ],
        },
      ],
    };
    expect(hasBurialBeforeDeath(new Mob(tree, "I1"))).toBe(false);
  });

  it("fires via the year-level fallback when a side lacks a perfect-DMY date", () => {
    // Death "1900" (year-only) + Burial "1 Jan 1890" — burial precedes death.
    // Java's hasPriorDate else-branch compares years over all dates; the
    // day-only port missed this conflict entirely.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Year", surname: "Only" }],
          facts: [
            { id: "F1", type: "Death", date: "1900", standard_date: "1900" },
            {
              id: "F2",
              type: "Burial",
              date: "1 Jan 1890",
              standard_date: "1 Jan 1890",
            },
          ],
        },
      ],
    };
    expect(hasBurialBeforeDeath(new Mob(tree, "I1"))).toBe(true);
  });

  it("does NOT fire (year-level) when the burial year is not before the death year", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Year", surname: "Only" }],
          facts: [
            { id: "F1", type: "Death", date: "1900", standard_date: "1900" },
            { id: "F2", type: "Burial", date: "1905", standard_date: "1905" },
          ],
        },
      ],
    };
    expect(hasBurialBeforeDeath(new Mob(tree, "I1"))).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// hasDeathBeforeChildBirth + hasDeathBeforeChildBirthLike
// ────────────────────────────────────────────────────────────────────

describe("hasDeathBeforeChildBirth predicate (exact Death + exact Birth)", () => {
  it("fires when self Death is > 300 days before a child's Birth", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ id: "N", given: "Father", surname: "Dead" }],
          facts: [
            {
              id: "F1",
              type: "Death",
              date: "1 Jan 1900",
              standard_date: "1 Jan 1900",
            },
          ],
        },
        {
          id: "C",
          gender: "Male",
          names: [{ id: "N", given: "Posthumous", surname: "Son" }],
          facts: [
            {
              id: "F2",
              type: "Birth",
              date: "1 Jun 1902", // 17 months after death
              standard_date: "1 Jun 1902",
            },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    expect(__hasDeathBeforeChildBirthForTests(new Mob(tree, "P"), 300)).toBe(true);
  });
});

describe("hasDeathBeforeChildBirthLike predicate (family-level)", () => {
  it("fires when self deathlike is > 2 years before any child birth-like", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ id: "N", given: "Buried", surname: "Father" }],
          facts: [
            {
              id: "F1",
              type: "Burial", // deathlike, not exact Death
              date: "1900",
              standard_date: "1900",
            },
          ],
        },
        {
          id: "C",
          gender: "Female",
          names: [{ id: "N", given: "Late", surname: "Child" }],
          facts: [
            {
              id: "F2",
              type: "Christening", // birthlike, not exact Birth
              date: "1905",
              standard_date: "1905",
            },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    expect(__hasDeathBeforeChildBirthLikeForTests(new Mob(tree, "P"), 365 * 2)).toBe(
      true,
    );
  });
});

// Issue #4224: the parent's death used to be compared with the EARLIEST child
// only, so one child born in time hid every posthumous one. Each offending
// child now gets its own warning, through calculateWarnings (the drift lint
// cannot see wiring).
describe("hasDeathBeforeChildBirth* — one warning per posthumous child (#4224)", () => {
  const person = (
    id: string,
    gender: string,
    facts: Array<[string, string]>,
  ): SimplifiedPerson => ({
    id,
    gender,
    names: [{ id: `${id}-n`, given: id, surname: "X" }],
    facts: facts.map(([type, date]) => ({
      id: `${id}-${type}`,
      type,
      date,
      standard_date: date,
    })),
  });
  const family = (
    persons: SimplifiedPerson[],
    edges: Array<[string, string]>,
  ): SimplifiedGedcomX => ({
    persons,
    relationships: edges.map(([parent, child], i) => ({
      id: `R${i}`,
      type: "ParentChild",
      parent,
      child,
    })),
  });
  const deathTags = (tree: SimplifiedGedcomX, anchor: string) =>
    finalWarnings(new Mob(tree, anchor))
      .filter((w) => w.issueType.includes("DeathBeforeChildBirth"))
      .map((w) => `${w.issueType}|${w.personId}|${w.relatedPersonId}`)
      .sort();

  const father = person("F", "Male", [
    ["Birth", "1 Jan 1790"],
    ["Death", "12 Jan 1859"],
  ]);
  const a = person("A", "Male", [["Birth", "1 Jan 1820"]]);
  const b = person("B", "Female", [["Birth", "9 Aug 1935"]]);
  const c = person("C", "Male", [["Birth", "1 Mar 1937"]]);

  it("names the posthumous child even when an earlier child was born in time", () => {
    const tree = family([father, a, b], [["F", "A"], ["F", "B"]]);
    expect(deathTags(tree, "F")).toEqual([
      "hasDeathBeforeChildBirth30_10|F|B",
      "hasDeathBeforeChildBirth365_2|F|B",
    ]);
  });

  it("gives two posthumous children two warnings per tag", () => {
    const tree = family([father, a, b, c], [["F", "A"], ["F", "B"], ["F", "C"]]);
    expect(deathTags(tree, "F")).toEqual([
      "hasDeathBeforeChildBirth30_10|F|B",
      "hasDeathBeforeChildBirth30_10|F|C",
      "hasDeathBeforeChildBirth365_2|F|B",
      "hasDeathBeforeChildBirth365_2|F|C",
    ]);
  });

  it("does not newly fire on an imprecise date that may be in time (Abt 1860)", () => {
    const abt = person("B", "Female", [["Birth", "Abt 1860"]]);
    const tree = family([father, a, abt], [["F", "A"], ["F", "B"]]);
    expect(deathTags(tree, "F")).toEqual([]);
  });

  it("names the posthumous child for a mother", () => {
    const mother = person("M", "Female", [["Death", "1 Jan 1850"]]);
    const early = person("A", "Male", [["Birth", "1 Jan 1840"]]);
    const late = person("B", "Male", [["Birth", "1 Jun 1855"]]);
    const tree = family([mother, early, late], [["M", "A"], ["M", "B"]]);
    expect(deathTags(tree, "M")).toEqual([
      "hasDeathBeforeChildBirthFemale2|M|B",
      "hasDeathBeforeChildBirthFemale365|M|B",
    ]);
  });

  it("relatives mirror names the posthumous sibling from an in-time child's anchor", () => {
    const tree = family([father, a, b], [["F", "A"], ["F", "B"]]);
    expect(deathTags(tree, "A")).toEqual([
      "relativesHasDeathBeforeChildBirth30_10|F|B",
      "relativesHasDeathBeforeChildBirth365_2|F|B",
    ]);
  });

  it("femaleRelatives mirror covers every female relative, not the first", () => {
    const m1 = person("M1", "Female", [["Death", "1 Jan 1840"]]);
    const m2 = person("M2", "Female", [["Death", "1 Jan 1841"]]);
    const child = person("C", "Male", [["Birth", "1 Jan 1850"]]);
    const tree = family([m1, m2, child], [["M1", "C"], ["M2", "C"]]);
    const fem2 = deathTags(tree, "C").filter((t) =>
      t.startsWith("femaleRelativesHasDeathBeforeChildBirth2|"),
    );
    expect(fem2).toEqual([
      "femaleRelativesHasDeathBeforeChildBirth2|C|M1",
      "femaleRelativesHasDeathBeforeChildBirth2|C|M2",
    ]);
  });

  it("femaleRelatives mirror reports the anchor's own birth, never a sibling's", () => {
    const mother = person("M", "Female", [["Death", "1 Jan 1850"]]);
    const early = person("A", "Male", [["Birth", "1 Jan 1840"]]);
    const late = person("B", "Male", [["Birth", "1 Jun 1855"]]);
    const tree = family([mother, early, late], [["M", "A"], ["M", "B"]]);
    const fem = (anchor: string) =>
      deathTags(tree, anchor).filter((t) => t.startsWith("femaleRelatives"));
    expect(fem("A")).toEqual([]);
    expect(fem("B")).toEqual([
      "femaleRelativesHasDeathBeforeChildBirth2|B|M",
      "femaleRelativesHasDeathBeforeChildBirth365|B|M",
    ]);
  });
});

// ────────────────────────────────────────────────────────────────────
// calculateWarnings — orchestrator
// ────────────────────────────────────────────────────────────────────

describe("calculateWarnings — orchestrator", () => {
  it("returns hasEventBeforeBirth365_2 (and hasEventAfterDeath1) for Walter TimeTraveler", () => {
    // Walter: Birth 1850, Death 1840 — corrupt in both directions. Java would
    // also emit both:
    //   - hasEventBeforeBirth365_2: gap birth−event = 10y > 730d
    //   - hasEventAfterDeath1:      gap event−death = 10y > 365d
    // Both triggers being present is itself a useful signal that the data is
    // corrupt in two different ways.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Walter", surname: "TimeTraveler" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
            { id: "F2", type: "Death", date: "1840", standard_date: "1840" },
          ],
        },
      ],
    };
    const warnings = finalWarnings(new Mob(tree, "I1"));
    const tags = warnings.map((w) => w.issueType);
    expect(tags).toContain("hasEventBeforeBirth365_2");
    expect(tags).toContain("hasEventAfterDeath1");
    for (const w of warnings) {
      expect(w.personId).toBe("I1");
      expect(w.severity).toBe("contradiction");
    }
  });

  it("emits no hasEventBeforeBirth365_2 when the only fact is Birth Abt 1868", () => {
    // ut_init_project_q4v / _wm7 (issue #1962): an approximate birth on an
    // imported relative was reported as a contradiction against itself.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Margaret", surname: "Mercer" }],
          facts: [{ id: "F1", type: "Birth", date: "Abt 1868", standard_date: "Abt 1868" }],
        },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "I1")).map((w) => w.issueType);
    expect(tags).not.toContain("hasEventBeforeBirth365_2");
  });

  it("returns both earliestChildBirthToBirthMale14 AND earliestChildBirthToBirth12 for a male young father (Java emits both)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ id: "N", given: "Young", surname: "Father" }],
          facts: [
            { id: "F1", type: "Birth", date: "1820", standard_date: "1820" },
          ],
        },
        {
          id: "C",
          gender: "Female",
          names: [{ id: "N", given: "The", surname: "Child" }],
          facts: [
            { id: "F2", type: "Birth", date: "1828", standard_date: "1828" },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "P")).map(
      (w) => w.issueType,
    );
    expect(tags).toContain("earliestChildBirthToBirthMale14");
    expect(tags).toContain("earliestChildBirthToBirth12");
  });

  it("FEMALE anchor with young-child fires the two female-applicable tags, not Male14", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Female", // not male — the Male14 check is gender-filtered
          names: [{ id: "N", given: "Young", surname: "Mother" }],
          facts: [
            { id: "F1", type: "Birth", date: "1820", standard_date: "1820" },
          ],
        },
        {
          id: "C",
          gender: "Male",
          names: [{ id: "N", given: "The", surname: "Child" }],
          facts: [
            { id: "F2", type: "Birth", date: "1828", standard_date: "1828" },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "P")).map(
      (w) => w.issueType,
    );
    expect(tags).not.toContain("earliestChildBirthToBirthMale14");
    expect(tags).toContain("earliestChildBirthToBirth12");
    // The second of the "two female-applicable tags" the title claims. Without
    // this the retitle asserts something nothing checks.
    expect(tags).toContain("earliestChildBirthToBirthFemale14");
  });

  it("returns the hasEventAfterDeath1 warning for Mary PosthumousCensus", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Mary", surname: "PosthumousCensus" }],
          facts: [
            { id: "F1", type: "Birth", date: "1830", standard_date: "1830" },
            { id: "F2", type: "Death", date: "1900", standard_date: "1900" },
            { id: "F3", type: "Census", date: "1910", standard_date: "1910" },
          ],
        },
      ],
    };
    const warnings = finalWarnings(new Mob(tree, "I1"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0].issueType).toBe("hasEventAfterDeath1");
    expect(warnings[0].severity).toBe("contradiction");
    expect(warnings[0].personId).toBe("I1");
  });

  it("emits ONE hasEventAfterDeath1 even when multiple facts are past death (one-per-person, matching Java)", () => {
    // Java's hasEventAfterDeath is boolean — at most one warning per mob.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Multi", surname: "Posthumous" }],
          facts: [
            { id: "F1", type: "Death", date: "1900", standard_date: "1900" },
            { id: "F2", type: "Census", date: "1910", standard_date: "1910" },
            { id: "F3", type: "Census", date: "1920", standard_date: "1920" },
            {
              id: "F4",
              type: "Residence",
              date: "1915",
              standard_date: "1915",
            },
          ],
        },
      ],
    };
    const eventAfter = finalWarnings(new Mob(tree, "I1")).filter(
      (w) => w.issueType === "hasEventAfterDeath1",
    );
    expect(eventAfter).toHaveLength(1);
  });

  it("returns empty for a clean person (control)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Henry", surname: "Normal" }],
          facts: [
            { id: "F1", type: "Birth", date: "1860", standard_date: "1860" },
            { id: "F2", type: "Death", date: "1925", standard_date: "1925" },
          ],
        },
      ],
    };
    expect(finalWarnings(new Mob(tree, "I1"))).toEqual([]);
  });
});

// ────────────────────────────────────────────────────────────────────
// checkLatestChildBirthToBirthFemale45 (issue #1191 — cutoff lowered
// from 55 to 45; female-gated, unchanged from the original ruling)
// ────────────────────────────────────────────────────────────────────

describe("calculateWarnings — latestChildBirthToBirthFemale45 emitter", () => {
  it("silent at a 44-year gap (just under the cutoff)", () => {
    const tags = finalWarnings(
      new Mob(
        buildParentChildTree({ parentGender: "Female", childBirthYear: 1830 }),
        "P",
      ),
    ).map((w) => w.issueType);
    expect(tags).not.toContain("latestChildBirthToBirthFemale45");
  });

  it("fires at exactly a 45-year gap", () => {
    const tags = finalWarnings(
      new Mob(
        buildParentChildTree({ parentGender: "Female", childBirthYear: 1831 }),
        "P",
      ),
    ).map((w) => w.issueType);
    expect(tags).toContain("latestChildBirthToBirthFemale45");
  });

  // The #1191 ruling is "lower the cutoff, do NOT promote the severity" — the
  // check fired 0 times at 55 across the e2e corpus, so promoting would be an
  // unmeasured doctrine commitment. Severity was unpinned: promoting both 45
  // emitters to `contradiction` left all 119 tests in this file green.
  it("stays `implausible` — the cutoff moved, the severity deliberately did not", () => {
    const warnings = finalWarnings(
      new Mob(
        buildParentChildTree({ parentGender: "Female", childBirthYear: 1831 }),
        "P",
      ),
    ).filter((w) => w.issueType === "latestChildBirthToBirthFemale45");
    expect(warnings).toHaveLength(1);
    expect(warnings[0].severity).toBe("implausible");
  });

  it("gender-gated: silent for a MALE anchor at the same 45-year gap", () => {
    const tags = finalWarnings(
      new Mob(
        buildParentChildTree({ parentGender: "Male", childBirthYear: 1831 }),
        "P",
      ),
    ).map((w) => w.issueType);
    expect(tags).not.toContain("latestChildBirthToBirthFemale45");
  });
});

// ────────────────────────────────────────────────────────────────────
// childMarriageToMarriage predicate (warnings.java:1656)
// ────────────────────────────────────────────────────────────────────

describe("childMarriageToMarriage predicate", () => {
  function build(args: {
    parentMarriage: string;
    childBirth?: string;
    childMarriage?: string;
  }): Mob {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Parent", surname: "Smith" }],
          facts: [
            {
              id: "F1",
              type: "Marriage",
              date: args.parentMarriage,
              standard_date: args.parentMarriage,
            },
          ],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Child", surname: "Smith" }],
          facts: [
            args.childBirth
              ? {
                  id: "F2",
                  type: "Birth",
                  date: args.childBirth,
                  standard_date: args.childBirth,
                }
              : { id: "F2x", type: "GenderChange" },
            args.childMarriage
              ? {
                  id: "F3",
                  type: "Marriage",
                  date: args.childMarriage,
                  standard_date: args.childMarriage,
                }
              : { id: "F3x", type: "GenderChange" },
          ].filter((f) => f.type !== "GenderChange"),
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I1", child: "I2" },
      ],
    };
    return new Mob(tree, "I1");
  }

  it("fires when child marries within 15 years of parent's marriage", () => {
    // Parent married 1850, child married 1860 — only 10 years apart.
    expect(
      childMarriageToMarriage(
        build({ parentMarriage: "1850", childMarriage: "1860" }),
        15,
      ),
    ).toBe(true);
  });

  it("does not fire when child marries 20 years after parent's marriage", () => {
    expect(
      childMarriageToMarriage(
        build({ parentMarriage: "1850", childMarriage: "1870" }),
        15,
      ),
    ).toBe(false);
  });

  it("skips children born more than 1 year before the parent's marriage", () => {
    // Child born 1840, parent married 1850 (10 years after child's birth).
    // The child must be from a prior relationship — Java's intent is to
    // skip them, so the close-marriage check shouldn't fire.
    expect(
      childMarriageToMarriage(
        build({
          parentMarriage: "10 Jan 1850",
          childBirth: "1840",
          childMarriage: "1855",
        }),
        15,
      ),
    ).toBe(false);
  });

  it("returns false when the parent has no marriage fact", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "P", surname: "Smith" }],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "C", surname: "Smith" }],
          facts: [{ id: "F1", type: "Marriage", date: "1850", standard_date: "1850" }],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I1", child: "I2" },
      ],
    };
    expect(childMarriageToMarriage(new Mob(tree, "I1"), 15)).toBe(false);
  });

  it("returns false when no child has a marriage fact", () => {
    expect(
      childMarriageToMarriage(
        build({ parentMarriage: "1850" }),
        15,
      ),
    ).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// hasDiffSurname predicate (warnings.java:741) — deviation noted in code
// ────────────────────────────────────────────────────────────────────

describe("hasDiffSurname predicate", () => {
  function buildWithSurnames(surnames: string[]): Mob {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: surnames.map((s, i) => ({
            id: `N${i + 1}`,
            given: "John",
            surname: s,
          })),
        },
      ],
      relationships: [],
    };
    return new Mob(tree, "I1");
  }

  it("returns false when the person has one surname", () => {
    expect(hasDiffSurname(buildWithSurnames(["Smith"]))).toBe(false);
  });

  it("returns false when all surnames are similar (Smith / Smyth)", () => {
    // nameSimilarity("smith","smyth") = 0.8 > 0.5 → all considered same.
    expect(hasDiffSurname(buildWithSurnames(["Smith", "Smyth"]))).toBe(false);
  });

  it("returns true when one surname is an outlier vs the others", () => {
    // Smith ≈ Smyth (similarity 0.8), but Jones is unrelated to both.
    expect(hasDiffSurname(buildWithSurnames(["Smith", "Smyth", "Jones"]))).toBe(
      true,
    );
  });

  it("returns false when the person has no surnames", () => {
    const tree: SimplifiedGedcomX = {
      persons: [{ id: "I1", gender: "Male", names: [{ given: "X" }] }],
      relationships: [],
    };
    expect(hasDiffSurname(new Mob(tree, "I1"))).toBe(false);
  });

  // #2002: a MarriedName surname is expected to differ from the birth
  // surname, so it must not read as a conflated-identity signal.
  // Eugenia Elvira Morgan, recorded with her McElwee married name.
  function buildWithNames(
    names: Array<{ surname: string; type?: string }>,
  ): Mob {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: names.map((n, i) => ({
            id: `N${i + 1}`,
            given: "Eugenia Elvira",
            surname: n.surname,
            ...(n.type ? { type: n.type } : {}),
          })),
        },
      ],
      relationships: [],
    };
    return new Mob(tree, "I1");
  }

  it("ignores a MarriedName surname (Morgan birth / McElwee married)", () => {
    expect(
      hasDiffSurname(
        buildWithNames([
          { surname: "Morgan", type: "BirthName" },
          { surname: "McElwee", type: "MarriedName" },
        ]),
      ),
    ).toBe(false);
  });

  it("fires on the same two surnames when neither is a MarriedName", () => {
    // Control for the test above — nameSimilarity("Morgan","McElwee") is 0.14,
    // so the outlier scan does fire here. The type is what suppresses it.
    expect(
      hasDiffSurname(
        buildWithNames([{ surname: "Morgan" }, { surname: "McElwee" }]),
      ),
    ).toBe(true);
  });

  it("matches the MarriedName type case-insensitively", () => {
    expect(
      hasDiffSurname(
        buildWithNames([
          { surname: "Morgan", type: "BirthName" },
          { surname: "McElwee", type: "marriedname" },
        ]),
      ),
    ).toBe(false);
  });

  it("still flags a genuine outlier alongside a MarriedName", () => {
    // Dropping McElwee leaves Morgan vs Jones, which remain dissimilar — the
    // exclusion must not disable the check for the surnames that survive it.
    expect(
      hasDiffSurname(
        buildWithNames([
          { surname: "Morgan", type: "BirthName" },
          { surname: "McElwee", type: "MarriedName" },
          { surname: "Jones" },
        ]),
      ),
    ).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────
// Relative-mob warning emitters — end-to-end via calculateWarnings
// ────────────────────────────────────────────────────────────────────
// One test per emission shape. Full per-emitter coverage is left for
// case-driven testing once the warnings catch real bugs.

describe("calculateWarnings — relative-mob emitters", () => {
  it("anyMatch shape: fires relativesDeathRangeGreaterThan2 when a relative has a 3-year death range", () => {
    // Anchor I1 has a father I2 with two conflicting Death dates 3 years
    // apart. The relative-mob check should flag the deathRangeGreaterThan2.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Death", date: "1900", standard_date: "1900" },
            { id: "F2", type: "Death", date: "1903", standard_date: "1903" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    };
    const warnings = finalWarnings(new Mob(tree, "I1"));
    const tags = warnings.map((w) => w.issueType);
    expect(tags).toContain("relativesDeathRangeGreaterThan2");
    // Anchored on I1 (the original anchor), per Java's pattern of passing
    // mergedMob as the source for anyMatch warnings.
    const w = warnings.find((x) => x.issueType === "relativesDeathRangeGreaterThan2");
    expect(w?.personId).toBe("I1");
  });

  it("per-relative shape: fires one relativesEarliestChildBirthToBirth12 PER failing relative", () => {
    // Anchor's father I2 had anchor I1 at age 8 → fires for I2.
    // Anchor's mother I3 had anchor I1 at age 25 → no fire for I3.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Birth", date: "1858", standard_date: "1858" },
          ],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "Smith" }],
          facts: [
            { id: "F2", type: "Birth", date: "1850", standard_date: "1850" },
          ],
        },
        {
          id: "I3",
          gender: "Female",
          names: [{ given: "Mother", surname: "Smith" }],
          facts: [
            { id: "F3", type: "Birth", date: "1833", standard_date: "1833" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
        { id: "R2", type: "ParentChild", parent: "I3", child: "I1" },
      ],
    };
    const warnings = finalWarnings(new Mob(tree, "I1"));
    const matching = warnings.filter(
      (w) => w.issueType === "relativesEarliestChildBirthToBirth12",
    );
    expect(matching).toHaveLength(1);
    // The single warning is anchored on the FAILING relative (the father).
    expect(matching[0].personId).toBe("I2");
  });

  it("gendered shape: maleRelativesEarliestChildBirthToBirth14 only fires when a male relative qualifies", () => {
    // Same shape as above but with cutoff 14; should also fire here.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "S" }],
          facts: [
            { id: "F1", type: "Birth", date: "1858", standard_date: "1858" },
          ],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "S" }],
          facts: [
            { id: "F2", type: "Birth", date: "1846", standard_date: "1846" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "I1")).map(
      (w) => w.issueType,
    );
    expect(tags).toContain("maleRelativesEarliestChildBirthToBirth14");
  });

  it("emits no relative warnings when the anchor has no relatives", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Lone", surname: "Wolf" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
            { id: "F2", type: "Death", date: "1920", standard_date: "1920" },
          ],
        },
      ],
      relationships: [],
    };
    const tags = finalWarnings(new Mob(tree, "I1")).map(
      (w) => w.issueType,
    );
    expect(tags.filter((t) => t.startsWith("relatives") || t.includes("Relatives"))).toEqual([]);
  });

  it("femaleRelativesLatestChildBirthToBirth45: silent at a 44-year gap on the relative", () => {
    const tags = finalWarnings(
      new Mob(
        buildParentChildTree({
          parentId: "I3",
          childId: "I1",
          parentGender: "Female",
          childBirthYear: 1830,
        }),
        "I1",
      ),
    ).map((w) => w.issueType);
    expect(tags).not.toContain("femaleRelativesLatestChildBirthToBirth45");
  });

  it("femaleRelativesLatestChildBirthToBirth45: fires at exactly a 45-year gap", () => {
    const warnings = finalWarnings(
      new Mob(
        buildParentChildTree({
          parentId: "I3",
          childId: "I1",
          parentGender: "Female",
          childBirthYear: 1831,
        }),
        "I1",
      ),
    );
    const matching = warnings.filter(
      (w) => w.issueType === "femaleRelativesLatestChildBirthToBirth45",
    );
    expect(matching).toHaveLength(1);
    // Gendered shape (like maleRelativesEarliestChildBirthToBirth14): a
    // single warning anchored on the ORIGINAL anchor, not the failing
    // relative — unlike the per-relative shape used elsewhere in this file.
    expect(matching[0].personId).toBe("I1");
    // Not promoted — see the sibling emitter's severity test above (#1191).
    expect(matching[0].severity).toBe("implausible");
  });

  it("femaleRelativesLatestChildBirthToBirth45: gender-gated — silent for a MALE relative at the same 45-year gap", () => {
    const tags = finalWarnings(
      new Mob(
        buildParentChildTree({
          parentId: "I3",
          childId: "I1",
          parentGender: "Male",
          childBirthYear: 1831,
        }),
        "I1",
      ),
    ).map((w) => w.issueType);
    expect(tags).not.toContain("femaleRelativesLatestChildBirthToBirth45");
  });
});

// ────────────────────────────────────────────────────────────────────
// New self emitters wired through calculateWarnings
// ────────────────────────────────────────────────────────────────────

describe("calculateWarnings — childMarriageToMarriage15 + hasDiffSurnameMale", () => {
  it("fires childMarriageToMarriage15 when a child marries within 15 years of the anchor's marriage", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "P", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Marriage", date: "1850", standard_date: "1850" },
            { id: "F2", type: "Birth", date: "1830", standard_date: "1830" },
          ],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "C", surname: "Smith" }],
          facts: [
            { id: "F3", type: "Marriage", date: "1860", standard_date: "1860" },
            { id: "F4", type: "Birth", date: "1851", standard_date: "1851" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I1", child: "I2" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "I1")).map(
      (w) => w.issueType,
    );
    expect(tags).toContain("childMarriageToMarriage15");
  });

  it("fires hasDiffSurnameMale only when the anchor is Male and surnames disagree", () => {
    function buildAnchor(gender: "Male" | "Female"): Mob {
      const tree: SimplifiedGedcomX = {
        persons: [
          {
            id: "I1",
            gender,
            names: [
              { id: "N1", given: "John", surname: "Smith" },
              { id: "N2", given: "John", surname: "Smyth" }, // similar
              { id: "N3", given: "John", surname: "Jones" }, // outlier
            ],
            facts: [
              { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
              { id: "F2", type: "Death", date: "1920", standard_date: "1920" },
            ],
          },
        ],
        relationships: [],
      };
      return new Mob(tree, "I1");
    }

    expect(
      finalWarnings(buildAnchor("Male"))
        .map((w) => w.issueType)
        .filter((t) => t === "hasDiffSurnameMale"),
    ).toHaveLength(1);

    expect(
      finalWarnings(buildAnchor("Female"))
        .map((w) => w.issueType)
        .filter((t) => t === "hasDiffSurnameMale"),
    ).toHaveLength(0);
  });
});

// ────────────────────────────────────────────────────────────────────
// Tier A — relative date-sequence emitters
// ────────────────────────────────────────────────────────────────────

describe("calculateWarnings — Tier A relative date-sequence emitters", () => {
  it("fires relativesHasEventAfterDeath1 when a relative has an event > 1 yr after death", () => {
    // Father I2: Death 1900, but a 1950 Residence event — 50 years post-death.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Death", date: "1900", standard_date: "1900" },
            { id: "F2", type: "Residence", date: "1950", standard_date: "1950" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    };
    const mob = new Mob(tree, "I1");
    const w = nonFinalWarnings(mob).find(
      (x) => x.issueType === "relativesHasEventAfterDeath1",
    );
    expect(w).toBeDefined();
    expect(w?.personId).toBe("I1");
    // merge-only (warnings.java gates on !isFinalWarnings): silent in final mode.
    expect(finalWarnings(mob).map((x) => x.issueType)).not.toContain(
      "relativesHasEventAfterDeath1",
    );
  });

  it("fires relativesHasEventBeforeBirth365_2 when a relative has an event > 2 yrs before birth", () => {
    // Father I2: Birth 1850, but a 1840 Residence event — 10 years pre-birth.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
            { id: "F2", type: "Residence", date: "1840", standard_date: "1840" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    };
    const mob = new Mob(tree, "I1");
    const w = nonFinalWarnings(mob).find(
      (x) => x.issueType === "relativesHasEventBeforeBirth365_2",
    );
    expect(w).toBeDefined();
    expect(w?.personId).toBe("I1");
    // merge-only (warnings.java gates on !isFinalWarnings): silent in final mode.
    expect(finalWarnings(mob).map((x) => x.issueType)).not.toContain(
      "relativesHasEventBeforeBirth365_2",
    );
  });

  it("fires relativesHasEarlyMarriage14 when a relative married before age 14", () => {
    // Mother I3: Birth 1850, Marriage 1862 — age 12 at marriage.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
        },
        {
          id: "I3",
          gender: "Female",
          names: [{ given: "Mother", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
            { id: "F2", type: "Marriage", date: "1862", standard_date: "1862" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I3", child: "I1" },
      ],
    };
    const mob = new Mob(tree, "I1");
    const w = nonFinalWarnings(mob).find(
      (x) => x.issueType === "relativesHasEarlyMarriage14",
    );
    expect(w).toBeDefined();
    expect(w?.personId).toBe("I1");
    // merge-only (warnings.java gates on !isFinalWarnings): silent in final mode.
    expect(finalWarnings(mob).map((x) => x.issueType)).not.toContain(
      "relativesHasEarlyMarriage14",
    );
  });

  it("fires relativesHasLateMarriage90 when a relative married > 90 yrs after birth", () => {
    // Father I2: Birth 1800, Marriage 1895 — 95 years after birth.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Birth", date: "1800", standard_date: "1800" },
            { id: "F2", type: "Marriage", date: "1895", standard_date: "1895" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    };
    const mob = new Mob(tree, "I1");
    const w = nonFinalWarnings(mob).find(
      (x) => x.issueType === "relativesHasLateMarriage90",
    );
    expect(w).toBeDefined();
    expect(w?.personId).toBe("I1");
    // merge-only (warnings.java gates on !isFinalWarnings): silent in final mode.
    expect(finalWarnings(mob).map((x) => x.issueType)).not.toContain(
      "relativesHasLateMarriage90",
    );
  });

  it("fires relativesHasBurialBeforeDeath when a relative's Burial is before Death", () => {
    // Father I2: Death "15 Jun 1900", Burial "15 Jun 1899" — Burial before Death.
    // Both must be perfect-DMY for the check to fire.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Death", date: "15 Jun 1900", standard_date: "15 Jun 1900" },
            { id: "F2", type: "Burial", date: "15 Jun 1899", standard_date: "15 Jun 1899" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    };
    const mob = new Mob(tree, "I1");
    const w = nonFinalWarnings(mob).find(
      (x) => x.issueType === "relativesHasBurialBeforeDeath",
    );
    expect(w).toBeDefined();
    expect(w?.personId).toBe("I1");
    // merge-only (warnings.java gates on !isFinalWarnings): silent in final mode.
    expect(finalWarnings(mob).map((x) => x.issueType)).not.toContain(
      "relativesHasBurialBeforeDeath",
    );
  });

  it("fires relativesHasBurialAfterDeath31 when a relative's earliest Burial is > 31 days before latest Death", () => {
    // Father I2: Death "15 Jun 1900", Burial "1 Apr 1900" — > 31 days before death.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Death", date: "15 Jun 1900", standard_date: "15 Jun 1900" },
            { id: "F2", type: "Burial", date: "1 Apr 1900", standard_date: "1 Apr 1900" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    };
    const mob = new Mob(tree, "I1");
    const w = nonFinalWarnings(mob).find(
      (x) => x.issueType === "relativesHasBurialAfterDeath31",
    );
    expect(w).toBeDefined();
    expect(w?.personId).toBe("I1");
    // merge-only (warnings.java gates on !isFinalWarnings): silent in final mode.
    expect(finalWarnings(mob).map((x) => x.issueType)).not.toContain(
      "relativesHasBurialAfterDeath31",
    );
  });

  it("emits NO Tier A relative warnings when the anchor has only well-formed relatives", () => {
    // Father I2: clean Birth, Death, Burial, Marriage data.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Birth", date: "1830", standard_date: "1830" },
            { id: "F2", type: "Marriage", date: "1855", standard_date: "1855" },
            { id: "F3", type: "Death", date: "15 Jun 1900", standard_date: "15 Jun 1900" },
            { id: "F4", type: "Burial", date: "20 Jun 1900", standard_date: "20 Jun 1900" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    };
    // Merge mode (where these checks run): well-formed relatives → none fire.
    const tags = nonFinalWarnings(new Mob(tree, "I1")).map(
      (w) => w.issueType,
    );
    const tierA = [
      "relativesHasEventAfterDeath1",
      "relativesHasEventBeforeBirth365_2",
      "relativesHasEarlyMarriage14",
      "relativesHasLateMarriage90",
      "relativesHasBurialBeforeDeath",
      "relativesHasBurialAfterDeath31",
    ];
    expect(tags.filter((t) => tierA.includes(t))).toEqual([]);
  });
});

// ────────────────────────────────────────────────────────────────────
// Tier B — missing names (self) + relative range/multi-record warnings
// ────────────────────────────────────────────────────────────────────

describe("calculateWarnings — Tier B emitters", () => {
  it("fires missingSurnames when the anchor has no recorded surname", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "OnlyGiven" }], // no surname field at all
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
          ],
        },
      ],
      relationships: [],
    };
    const mob = new Mob(tree, "I1");
    expect(nonFinalWarnings(mob).map((w) => w.issueType)).toContain(
      "missingSurnames",
    );
    // merge-only: silent in single-anchor final mode.
    expect(finalWarnings(mob).map((w) => w.issueType)).not.toContain(
      "missingSurnames",
    );
  });

  it("fires missingGivenNamesWithoutExactBirthLikeDate when no given AND no exact birth date", () => {
    // Surname only, year-only birth (not exact DMY).
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ surname: "OnlySurname" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
          ],
        },
      ],
      relationships: [],
    };
    const mob = new Mob(tree, "I1");
    expect(nonFinalWarnings(mob).map((w) => w.issueType)).toContain(
      "missingGivenNamesWithoutExactBirthLikeDate",
    );
    // merge-only: silent in single-anchor final mode.
    expect(finalWarnings(mob).map((w) => w.issueType)).not.toContain(
      "missingGivenNamesWithoutExactBirthLikeDate",
    );
  });

  it("does NOT fire missingGivenNamesWithoutExactBirthLikeDate when given missing but birth date is exact", () => {
    // No given name, but a perfect DMY birth date — the gate suppresses the warning.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ surname: "OnlySurname" }],
          facts: [
            {
              id: "F1",
              type: "Birth",
              date: "15 Jun 1850",
              standard_date: "15 Jun 1850",
            },
          ],
        },
      ],
      relationships: [],
    };
    // Merge mode (where the check runs): an exact DMY birth date suppresses it.
    const tags = nonFinalWarnings(new Mob(tree, "I1")).map(
      (w) => w.issueType,
    );
    expect(tags).not.toContain("missingGivenNamesWithoutExactBirthLikeDate");
  });

  it("fires relativesTooManyBirthDates2 when a relative has 2+ Birth dates > 30 days apart", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "Smith" }],
          facts: [
            {
              id: "F1",
              type: "Birth",
              date: "1 Jan 1850",
              standard_date: "1 Jan 1850",
            },
            {
              id: "F2",
              type: "Birth",
              date: "1 Jun 1850",
              standard_date: "1 Jun 1850",
            },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    };
    const mob = new Mob(tree, "I1");
    expect(nonFinalWarnings(mob).map((w) => w.issueType)).toContain(
      "relativesTooManyBirthDates2",
    );
    // merge-only: silent in single-anchor final mode.
    expect(finalWarnings(mob).map((w) => w.issueType)).not.toContain(
      "relativesTooManyBirthDates2",
    );
  });

  it("fires relativesTooManyDeathDates2 when a relative has 2+ Death dates > 14 days apart", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "Smith" }],
          facts: [
            {
              id: "F1",
              type: "Death",
              date: "1 Jan 1900",
              standard_date: "1 Jan 1900",
            },
            {
              id: "F2",
              type: "Death",
              date: "15 Feb 1900",
              standard_date: "15 Feb 1900",
            },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    };
    const mob = new Mob(tree, "I1");
    expect(nonFinalWarnings(mob).map((w) => w.issueType)).toContain(
      "relativesTooManyDeathDates2",
    );
    // merge-only: silent in single-anchor final mode.
    expect(finalWarnings(mob).map((w) => w.issueType)).not.toContain(
      "relativesTooManyDeathDates2",
    );
  });

  it("fires Tier C similar-children when two children have very similar names + compatible dates", () => {
    // Anchor has two daughters with similar names ("Catherine" + "Catharine"),
    // both Female, both born in 1850 (dates compatible). Dice score ≈ 0.75
    // (above 0.66 cutoff). Should fire similarChildren.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Parent", surname: "Smith" }],
        },
        {
          id: "C1",
          gender: "Female",
          names: [{ given: "Catherine", surname: "Smith" }],
          facts: [{ id: "F1", type: "Birth", date: "1850", standard_date: "1850" }],
        },
        {
          id: "C2",
          gender: "Female",
          names: [{ given: "Catharine", surname: "Smith" }],
          facts: [{ id: "F2", type: "Birth", date: "1850", standard_date: "1850" }],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I1", child: "C1" },
        { id: "R2", type: "ParentChild", parent: "I1", child: "C2" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "I1")).map((w) => w.issueType);
    expect(tags).toContain("similarChildren");
  });

  it("does NOT fire similarChildren when two children have clearly different names", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "I1", gender: "Male", names: [{ given: "Parent", surname: "Smith" }] },
        {
          id: "C1",
          gender: "Male",
          names: [{ given: "Alice", surname: "Smith" }],
          facts: [{ id: "F1", type: "Birth", date: "1850", standard_date: "1850" }],
        },
        {
          id: "C2",
          gender: "Male",
          names: [{ given: "Robert", surname: "Smith" }],
          facts: [{ id: "F2", type: "Birth", date: "1850", standard_date: "1850" }],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I1", child: "C1" },
        { id: "R2", type: "ParentChild", parent: "I1", child: "C2" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "I1")).map((w) => w.issueType);
    expect(tags).not.toContain("similarChildren");
  });

  it("fires similarChildrenConflictingDates when similar names but exact-Birth dates conflict", () => {
    // Same-name children but Births 5 months apart → overlapping (within
    // the 1-6 month window) → fires similarChildrenConflictingDates.
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "I1", gender: "Male", names: [{ given: "Parent", surname: "Smith" }] },
        {
          id: "C1",
          gender: "Male",
          names: [{ given: "John", surname: "Smith" }],
          facts: [{ id: "F1", type: "Birth", date: "1 Jan 1850", standard_date: "1 Jan 1850" }],
        },
        {
          id: "C2",
          gender: "Male",
          names: [{ given: "John", surname: "Smith" }],
          facts: [{ id: "F2", type: "Birth", date: "1 May 1850", standard_date: "1 May 1850" }],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I1", child: "C1" },
        { id: "R2", type: "ParentChild", parent: "I1", child: "C2" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "I1")).map((w) => w.issueType);
    expect(tags).toContain("similarChildrenConflictingDates");
  });

  it("fires similarSpouses when two spouses have similar names and compatible dates", () => {
    // Anchor has two spouses, both named "Mary Jones", both with similar dates.
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "I1", gender: "Male", names: [{ given: "John", surname: "Smith" }] },
        {
          id: "S1",
          gender: "Female",
          names: [{ given: "Mary", surname: "Jones" }],
          facts: [{ id: "F1", type: "Birth", date: "1850", standard_date: "1850" }],
        },
        {
          id: "S2",
          gender: "Female",
          names: [{ given: "Mary", surname: "Jones" }],
          facts: [{ id: "F2", type: "Birth", date: "1850", standard_date: "1850" }],
        },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "I1", person2: "S1" },
        { id: "R2", type: "Couple", person1: "I1", person2: "S2" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "I1")).map((w) => w.issueType);
    expect(tags).toContain("similarSpouses");
  });

  it("fires similarSpousesConflictingDates on conflicting dates (Java keys on hasConflictingDates, not overlapping)", () => {
    // Two same-named "Mary Jones" spouses whose exact birth dates conflict
    // (30 years apart) — they cannot be the same person.
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "I1", gender: "Male", names: [{ given: "John", surname: "Smith" }] },
        {
          id: "S1",
          gender: "Female",
          names: [{ given: "Mary", surname: "Jones" }],
          facts: [{ id: "F1", type: "Birth", date: "15 Jun 1850", standard_date: "15 Jun 1850" }],
        },
        {
          id: "S2",
          gender: "Female",
          names: [{ given: "Mary", surname: "Jones" }],
          facts: [{ id: "F2", type: "Birth", date: "15 Jun 1880", standard_date: "15 Jun 1880" }],
        },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "I1", person2: "S1" },
        { id: "R2", type: "Couple", person1: "I1", person2: "S2" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "I1")).map((w) => w.issueType);
    expect(tags).toContain("similarSpousesConflictingDates");
  });

  it("fires hasCloseChildBirthsIgnoreSimilarChildren for two non-similar children born too close together", () => {
    // Two clearly-different-named children with Births 90 days apart (within 2-240 day window).
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "I1", gender: "Male", names: [{ given: "Parent", surname: "Smith" }] },
        {
          id: "C1",
          gender: "Male",
          names: [{ given: "Alice", surname: "Smith" }],
          facts: [{ id: "F1", type: "Birth", date: "1 Jan 1850", standard_date: "1 Jan 1850" }],
        },
        {
          id: "C2",
          gender: "Male",
          names: [{ given: "Robert", surname: "Smith" }],
          facts: [{ id: "F2", type: "Birth", date: "1 Apr 1850", standard_date: "1 Apr 1850" }],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I1", child: "C1" },
        { id: "R2", type: "ParentChild", parent: "I1", child: "C2" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "I1")).map((w) => w.issueType);
    expect(tags).toContain("hasCloseChildBirthsIgnoreSimilarChildren");
  });

  it("fires hasDissimilarSpousesWithSameMarriageYear when two dissimilarly-named spouses share marriage year", () => {
    // Anchor has two spouses, very different names, same marriage year.
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "I1", gender: "Male", names: [{ given: "John", surname: "Smith" }] },
        {
          id: "S1",
          gender: "Female",
          names: [{ given: "Alice", surname: "Jones" }],
          facts: [{ id: "F1", type: "Marriage", date: "1870", standard_date: "1870" }],
        },
        {
          id: "S2",
          gender: "Female",
          names: [{ given: "Beatrice", surname: "Brown" }],
          facts: [{ id: "F2", type: "Marriage", date: "1870", standard_date: "1870" }],
        },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "I1", person2: "S1" },
        { id: "R2", type: "Couple", person1: "I1", person2: "S2" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "I1")).map((w) => w.issueType);
    expect(tags).toContain("hasDissimilarSpousesWithSameMarriageYear");
  });

  it("fires relativesBirthLikeRangeGreaterThan8 when a relative's birth-like facts span > 8 years", () => {
    // Father has a Birth at 1850 and a Christening at 1860 — 10-year span.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
            { id: "F2", type: "Christening", date: "1860", standard_date: "1860" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    };
    const mob = new Mob(tree, "I1");
    expect(nonFinalWarnings(mob).map((w) => w.issueType)).toContain(
      "relativesBirthLikeRangeGreaterThan8",
    );
    // merge-only: silent in single-anchor final mode.
    expect(finalWarnings(mob).map((w) => w.issueType)).not.toContain(
      "relativesBirthLikeRangeGreaterThan8",
    );
  });

  it("fires relativesChildBirthRange40 when a parent's children span 40+ years", () => {
    // Father I2 has two children: anchor I1 (born 1850) and sibling I3
    // (born 1895). Span = 45 years -> the parent-mob trips
    // childBirthLikeRange(40). Before buildParentMob enrichment, the
    // father-mob only carried I1 and the warning never fired.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
          ],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "Smith" }],
        },
        {
          id: "I3",
          gender: "Female",
          names: [{ given: "LateSibling", surname: "Smith" }],
          facts: [
            { id: "F2", type: "Birth", date: "1895", standard_date: "1895" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
        { id: "R2", type: "ParentChild", parent: "I2", child: "I3" },
      ],
    };
    const mob = new Mob(tree, "I1");
    const range40s = nonFinalWarnings(mob).filter(
      (w) => w.issueType === "relativesChildBirthRange40",
    );
    // Java emits a SINGLE aggregate warning anchored on the focal/merged mob
    // (anyMatch), not one per relative.
    expect(range40s).toHaveLength(1);
    expect(range40s[0].personId).toBe("I1");
    // merge-only: silent in single-anchor final mode.
    expect(finalWarnings(mob).map((w) => w.issueType)).not.toContain(
      "relativesChildBirthRange40",
    );
  });

  it("does NOT fire relativesChildBirthRange40 when sibling birth gap < 40 years", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
          ],
        },
        { id: "I2", gender: "Male", names: [{ given: "Father" }] },
        {
          id: "I3",
          gender: "Female",
          names: [{ given: "Sibling" }],
          facts: [
            { id: "F2", type: "Birth", date: "1880", standard_date: "1880" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
        { id: "R2", type: "ParentChild", parent: "I2", child: "I3" },
      ],
    };
    // Merge mode is where relativesChildBirthRange40 runs (merge-only).
    const tags = nonFinalWarnings(new Mob(tree, "I1")).map(
      (w) => w.issueType,
    );
    expect(tags).not.toContain("relativesChildBirthRange40");
  });

  it("does NOT fire relativesChildBirthRange40 when the parent has only the anchor as a child", () => {
    // Regression guard: with no sibling in the data, the warning must
    // not fire (childBirthLikeRange needs >=2 child birth dates).
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor" }],
          facts: [
            { id: "F1", type: "Birth", date: "1850", standard_date: "1850" },
          ],
        },
        { id: "I2", gender: "Male", names: [{ given: "Father" }] },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    };
    // Merge mode is where relativesChildBirthRange40 runs (merge-only).
    const tags = nonFinalWarnings(new Mob(tree, "I1")).map(
      (w) => w.issueType,
    );
    expect(tags).not.toContain("relativesChildBirthRange40");
  });

});

// ────────────────────────────────────────────────────────────────────
// factIds / relatedPersonId attribution
// ────────────────────────────────────────────────────────────────────

describe("calculateWarnings — factIds / relatedPersonId attribution", () => {
  it("self date warning: hasAgeRangeGreaterThan120 carries the birth + death fact ids", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N", given: "Methuselah", surname: "Outlier" }],
          facts: [
            { id: "F1", type: "Birth", date: "1800", standard_date: "1800" },
            { id: "F2", type: "Death", date: "1930", standard_date: "1930" },
          ],
        },
      ],
    };
    const w = finalWarnings(new Mob(tree, "I1")).find(
      (x) => x.issueType === "hasAgeRangeGreaterThan120",
    );
    expect(w).toBeDefined();
    // Birth-like + death-like facts examined by the check.
    expect(w?.facts?.map((f) => f.id)).toEqual(["F1", "F2"]);
    // No relative involved — relatedPersonId stays unset.
    expect(w?.relatedPersonId).toBeUndefined();
  });

  it("self date warning: tooManyBirthDates2 carries only the Birth fact ids", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Conflict", surname: "Birth" }],
          facts: [
            { id: "F1", type: "Birth", date: "1 Jan 1900", standard_date: "1 Jan 1900" },
            { id: "F2", type: "Birth", date: "1 Jun 1900", standard_date: "1 Jun 1900" },
            { id: "F3", type: "Death", date: "1 Jan 1960", standard_date: "1 Jan 1960" },
          ],
        },
      ],
    };
    const w = finalWarnings(new Mob(tree, "I1")).find(
      (x) => x.issueType === "tooManyBirthDates2",
    );
    expect(w).toBeDefined();
    expect(w?.facts?.map((f) => f.id)).toEqual(["F1", "F2"]);
  });

  it("child-birth warning: earliestChildBirthToBirthMale14 carries anchor + child fact ids and relatedPersonId", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ id: "N", given: "Young", surname: "Father" }],
          facts: [
            { id: "F1", type: "Birth", date: "1820", standard_date: "1820" },
          ],
        },
        {
          id: "C",
          gender: "Female",
          names: [{ id: "N", given: "The", surname: "Child" }],
          facts: [
            { id: "F2", type: "Birth", date: "1828", standard_date: "1828" },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    const w = finalWarnings(new Mob(tree, "P")).find(
      (x) => x.issueType === "earliestChildBirthToBirthMale14",
    );
    expect(w).toBeDefined();
    // Anchor's birth fact + the contributing child's birth fact.
    expect(w?.facts?.map((f) => f.id)).toEqual(["F1", "F2"]);
    expect(w?.relatedPersonId).toBe("C");
  });

  it("relative warning: relativesDeathRangeGreaterThan2 carries the relative's death fact ids and relatedPersonId", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "Smith" }],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ given: "Father", surname: "Smith" }],
          facts: [
            { id: "F1", type: "Death", date: "1900", standard_date: "1900" },
            { id: "F2", type: "Death", date: "1903", standard_date: "1903" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    };
    const w = finalWarnings(new Mob(tree, "I1")).find(
      (x) => x.issueType === "relativesDeathRangeGreaterThan2",
    );
    expect(w).toBeDefined();
    // Anchored on the focal person, but points at the failing relative.
    expect(w?.personId).toBe("I1");
    expect(w?.relatedPersonId).toBe("I2");
    expect(w?.facts?.map((f) => f.id)).toEqual(["F1", "F2"]);
  });

  it("structural warning: tooManyChildren18 carries NO factIds", () => {
    const persons: SimplifiedGedcomX["persons"] = [
      {
        id: "I1",
        gender: "Male",
        names: [{ id: "N1", given: "Anchor", surname: "X" }],
      },
    ];
    const relationships: SimplifiedGedcomX["relationships"] = [];
    for (let i = 0; i < 18; i++) {
      persons.push({
        id: `C${i}`,
        gender: "Male",
        names: [{ id: `NC${i}`, given: "Child", surname: "X" }],
      });
      relationships.push({
        id: `RC${i}`,
        type: "ParentChild",
        parent: "I1",
        child: `C${i}`,
      });
    }
    const w = finalWarnings(new Mob({ persons, relationships }, "I1")).find(
      (x) => x.issueType === "tooManyChildren18",
    );
    expect(w).toBeDefined();
    expect(w?.facts).toBeUndefined();
  });

  it("name warning: hasBlankName carries NO facts", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "", surname: "Surname" }],
        },
      ],
    };
    const w = finalWarnings(new Mob(tree, "I1")).find(
      (x) => x.issueType === "hasBlankName",
    );
    expect(w).toBeDefined();
    expect(w?.facts).toBeUndefined();
  });

  // ── issue #2007 / #1962 PR 1: the female lower bound ──────────────────────
  //
  // The gap-14 case is the acceptance check. The MALE-at-14 case is the gender
  // gate, which is the whole reason this is a new tag rather than a widened
  // `earliestChildBirthToBirth12` — without it the decision collapses.

  it("female anchor at gap 14 fires earliestChildBirthToBirthFemale14", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Female",
          names: [{ id: "N", given: "Anchor", surname: "S" }],
          facts: [
            { id: "F1", type: "Birth", date: "1820", standard_date: "1820" },
          ],
        },
        {
          id: "C",
          gender: "Male",
          names: [{ id: "N2", given: "The", surname: "Child" }],
          facts: [
            { id: "F2", type: "Birth", date: "1834", standard_date: "1834" },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "P")).map((w) => w.issueType);
    expect(tags).toContain("earliestChildBirthToBirthFemale14");
  });

  it("female anchor at gap 15 does not fire it", () => {
    // One year the other side of the cutoff. This is the direction a break does
    // not test: moving the cutoff to 15 reds the gap-14 case above while this
    // one keeps passing, so both are needed to pin `<= 14`.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Female",
          names: [{ id: "N", given: "Anchor", surname: "S" }],
          facts: [
            { id: "F1", type: "Birth", date: "1820", standard_date: "1820" },
          ],
        },
        {
          id: "C",
          gender: "Male",
          names: [{ id: "N2", given: "The", surname: "Child" }],
          facts: [
            { id: "F2", type: "Birth", date: "1835", standard_date: "1835" },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "P")).map((w) => w.issueType);
    expect(tags).not.toContain("earliestChildBirthToBirthFemale14");
  });

  it("female anchor at gap 8 fires it as well as earliestChildBirthToBirth12", () => {
    // Double-firing is by design — the male pair already does it.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Female",
          names: [{ id: "N", given: "Anchor", surname: "S" }],
          facts: [
            { id: "F1", type: "Birth", date: "1820", standard_date: "1820" },
          ],
        },
        {
          id: "C",
          gender: "Male",
          names: [{ id: "N2", given: "The", surname: "Child" }],
          facts: [
            { id: "F2", type: "Birth", date: "1828", standard_date: "1828" },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "P")).map((w) => w.issueType);
    expect(tags).toContain("earliestChildBirthToBirthFemale14");
    expect(tags).toContain("earliestChildBirthToBirth12");
  });

  it("MALE anchor at gap 14 does not fire the female tag", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ id: "N", given: "Anchor", surname: "S" }],
          facts: [
            { id: "F1", type: "Birth", date: "1820", standard_date: "1820" },
          ],
        },
        {
          id: "C",
          gender: "Male",
          names: [{ id: "N2", given: "The", surname: "Child" }],
          facts: [
            { id: "F2", type: "Birth", date: "1834", standard_date: "1834" },
          ],
        },
      ],
      relationships: [
        { id: "R", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "P")).map((w) => w.issueType);
    expect(tags).not.toContain("earliestChildBirthToBirthFemale14");
    expect(tags).toContain("earliestChildBirthToBirthMale14");
  });

  it("femaleRelativesEarliestChildBirthToBirth14 fires for a female relative and is silent for a male one", () => {
    // The twin, and the only thing that proves it is wired: the spec-drift lint
    // is a regex over `issueType:` in the source, so it matches this tag inside
    // an unwired check body just as happily.
    const base = (relGender: "Male" | "Female"): SimplifiedGedcomX => ({
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "Anchor", surname: "S" }],
          facts: [
            { id: "F1", type: "Birth", date: "1858", standard_date: "1858" },
          ],
        },
        {
          id: "I2",
          gender: relGender,
          names: [{ given: "Parent", surname: "S" }],
          facts: [
            { id: "F2", type: "Birth", date: "1844", standard_date: "1844" },
          ],
        },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      ],
    });

    const femaleTags = finalWarnings(new Mob(base("Female"), "I1")).map(
      (w) => w.issueType,
    );
    expect(femaleTags).toContain("femaleRelativesEarliestChildBirthToBirth14");

    const maleTags = finalWarnings(new Mob(base("Male"), "I1")).map(
      (w) => w.issueType,
    );
    expect(maleTags).not.toContain("femaleRelativesEarliestChildBirthToBirth14");
  });

});

// ────────────────────────────────────────────────────────────────────
// person_quality parity checks: hasDelayedBurial, hasNoChildrenConflict,
// hasNoCoupleRelationshipsConflict, hasStillbirthConflict
// ────────────────────────────────────────────────────────────────────

describe("hasDelayedBurial predicate", () => {
  it("fires when exact Burial is 400 days after exact Death", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Late", surname: "Burial" }],
          facts: [
            { id: "F1", type: "Death", date: "1 Jan 1900", standard_date: "1 Jan 1900" },
            { id: "F2", type: "Burial", date: "5 Feb 1901", standard_date: "5 Feb 1901" },
          ],
        },
      ],
    };
    expect(hasDelayedBurial(new Mob(tree, "I1"), 365)).toBe(true);
  });

  it("does NOT fire when Burial is 30 days after Death", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Normal", surname: "Burial" }],
          facts: [
            { id: "F1", type: "Death", date: "1 Jan 1900", standard_date: "1 Jan 1900" },
            { id: "F2", type: "Burial", date: "31 Jan 1900", standard_date: "31 Jan 1900" },
          ],
        },
      ],
    };
    expect(hasDelayedBurial(new Mob(tree, "I1"), 365)).toBe(false);
  });

  it("does NOT fire for year-only Death 1887 + Burial 1888 (conservative bound)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Year", surname: "Only" }],
          facts: [
            { id: "F1", type: "Death", date: "1887", standard_date: "1887" },
            { id: "F2", type: "Burial", date: "1888", standard_date: "1888" },
          ],
        },
      ],
    };
    expect(hasDelayedBurial(new Mob(tree, "I1"), 365)).toBe(false);
  });

  it("fires for year-only Death 1887 + Burial 1889 (separates fudge 0 from 365)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Year", surname: "Gap" }],
          facts: [
            { id: "F1", type: "Death", date: "1887", standard_date: "1887" },
            { id: "F2", type: "Burial", date: "1889", standard_date: "1889" },
          ],
        },
      ],
    };
    expect(hasDelayedBurial(new Mob(tree, "I1"), 365)).toBe(true);
  });

  it("fires for year-only Death 1887 + Burial 1891", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Wide", surname: "Gap" }],
          facts: [
            { id: "F1", type: "Death", date: "1887", standard_date: "1887" },
            { id: "F2", type: "Burial", date: "1891", standard_date: "1891" },
          ],
        },
      ],
    };
    expect(hasDelayedBurial(new Mob(tree, "I1"), 365)).toBe(true);
  });

  it("does NOT fire when the earliest of two Burials is soon after Death (reinterment)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Reburied", surname: "Ancestor" }],
          facts: [
            { id: "F1", type: "Death", date: "1 Jan 1900", standard_date: "1 Jan 1900" },
            { id: "F2", type: "Burial", date: "8 Jan 1900", standard_date: "8 Jan 1900" },
            { id: "F3", type: "Burial", date: "1 Jan 1906", standard_date: "1 Jan 1906" },
          ],
        },
      ],
    };
    expect(hasDelayedBurial(new Mob(tree, "I1"), 365)).toBe(false);
  });

  it("returns false when Burial or Death is missing", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Only", surname: "Death" }],
          facts: [
            { id: "F1", type: "Death", date: "1900", standard_date: "1900" },
          ],
        },
      ],
    };
    expect(hasDelayedBurial(new Mob(tree, "I1"), 365)).toBe(false);
  });

  it("does NOT fire for year-only Death 1887 + Burial Jun 1888 (mixed precision)", () => {
    // earliestBurial - latestDeath = 152 days; swapping latestDeath for
    // earliestDeath would wrongly widen this to 516 days.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Mixed", surname: "Precision" }],
          facts: [
            { id: "F1", type: "Death", date: "1887", standard_date: "1887" },
            { id: "F2", type: "Burial", date: "Jun 1888", standard_date: "Jun 1888" },
          ],
        },
      ],
    };
    expect(hasDelayedBurial(new Mob(tree, "I1"), 365)).toBe(false);
  });

  it("does NOT fire when Burial is exactly 365 days after Death", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N", given: "Boundary", surname: "Case" }],
          facts: [
            { id: "F1", type: "Death", date: "1 Jan 1900", standard_date: "1 Jan 1900" },
            { id: "F2", type: "Burial", date: "1 Jan 1901", standard_date: "1 Jan 1901" },
          ],
        },
      ],
    };
    expect(hasDelayedBurial(new Mob(tree, "I1"), 365)).toBe(false);
  });
});

describe("hasNoChildrenConflict predicate", () => {
  it("fires: person NoChildren fact + a child", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }], facts: [{ id: "F1", type: "NoChildren" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "S" }] },
      ],
      relationships: [{ id: "R", type: "ParentChild", parent: "P", child: "C" }],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(true);
  });

  it("does NOT fire: person NoChildren fact, no child", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }], facts: [{ id: "F1", type: "NoChildren" }] },
      ],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(false);
  });

  it("does NOT fire: person NoChildren fact + a child link to a person missing from the tree", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }], facts: [{ id: "F1", type: "NoChildren" }] },
      ],
      relationships: [{ id: "R1", type: "ParentChild", parent: "P", child: "GHOST" }],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(false);
  });

  it("fires: couple CoupleNeverHadChildren fact + a child of both spouses", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }] },
        { id: "S", gender: "Female", names: [{ given: "S", surname: "T" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "S" }] },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "P", person2: "S", facts: [{ id: "F1", type: "CoupleNeverHadChildren" }] },
        { id: "R2", type: "ParentChild", parent: "P", child: "C" },
        { id: "R3", type: "ParentChild", parent: "S", child: "C" },
      ],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(true);
  });

  it("does NOT fire: couple fact + child belongs to only one spouse (another partner)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }] },
        { id: "S", gender: "Female", names: [{ given: "S", surname: "T" }] },
        { id: "X", gender: "Male", names: [{ given: "X", surname: "U" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "U" }] },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "P", person2: "S", facts: [{ id: "F1", type: "CoupleNeverHadChildren" }] },
        { id: "R2", type: "ParentChild", parent: "S", child: "C" },
        { id: "R3", type: "ParentChild", parent: "X", child: "C" },
      ],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(false);
  });

  it("does NOT fire: couple fact + child of person1 and another partner only", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }] },
        { id: "S", gender: "Female", names: [{ given: "S", surname: "T" }] },
        { id: "Y", gender: "Female", names: [{ given: "Y", surname: "V" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "S" }] },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "P", person2: "S", facts: [{ id: "F1", type: "CoupleNeverHadChildren" }] },
        { id: "R2", type: "ParentChild", parent: "P", child: "C" },
        { id: "R3", type: "ParentChild", parent: "Y", child: "C" },
      ],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(false);
  });

  it("fires: anchor is a child of a CoupleNeverHadChildren couple", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "M1", gender: "Male", names: [{ given: "M1", surname: "S" }] },
        { id: "M2", gender: "Female", names: [{ given: "M2", surname: "T" }] },
        { id: "I1", gender: "Female", names: [{ given: "I1", surname: "S" }] },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "M1", person2: "M2", facts: [{ id: "F1", type: "CoupleNeverHadChildren" }] },
        { id: "R2", type: "ParentChild", parent: "M1", child: "I1" },
        { id: "R3", type: "ParentChild", parent: "M2", child: "I1" },
      ],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "I1"))).toBe(true);
  });

  it("does NOT fire when none of the three views apply", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "S" }] },
      ],
      relationships: [{ id: "R", type: "ParentChild", parent: "P", child: "C" }],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(false);
  });

  it("fires: couple fact + shared child, anchor as person2 of the couple", () => {
    // Anchor is person2, not person1, of the marked Couple relationship.
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "S", gender: "Male", names: [{ given: "S", surname: "T" }] },
        { id: "P", gender: "Female", names: [{ given: "P", surname: "S" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "S" }] },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "S", person2: "P", facts: [{ id: "F1", type: "CoupleNeverHadChildren" }] },
        { id: "R2", type: "ParentChild", parent: "S", child: "C" },
        { id: "R3", type: "ParentChild", parent: "P", child: "C" },
      ],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(true);
  });

  it("does NOT fire: anchor is a half-sibling, child of only one member of the marked couple", () => {
    // Marked couple is (F, M1); the anchor is a child of F and a DIFFERENT
    // mother M2 — not a child of M1, so the couple's own "no children" fact
    // is not contradicted by this half-sibling.
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "F", gender: "Male", names: [{ given: "F", surname: "S" }] },
        { id: "M1", gender: "Female", names: [{ given: "M1", surname: "T" }] },
        { id: "M2", gender: "Female", names: [{ given: "M2", surname: "U" }] },
        { id: "I1", gender: "Female", names: [{ given: "I1", surname: "S" }] },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "F", person2: "M1", facts: [{ id: "F1", type: "CoupleNeverHadChildren" }] },
        { id: "R2", type: "ParentChild", parent: "F", child: "I1" },
        { id: "R3", type: "ParentChild", parent: "M2", child: "I1" },
      ],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "I1"))).toBe(false);
  });

  it("does NOT fire: couple fact + shared child linked to both partners by Adoptive edges", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }] },
        { id: "S", gender: "Female", names: [{ given: "S", surname: "T" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "S" }] },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "P", person2: "S", facts: [{ id: "F1", type: "CoupleNeverHadChildren" }] },
        { id: "R2", type: "ParentChild", parent: "P", child: "C", subtype: "Adoptive" },
        { id: "R3", type: "ParentChild", parent: "S", child: "C", subtype: "Adoptive" },
      ],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(false);
  });

  it("does NOT fire: couple fact + shared child where only ONE partner's edge qualifies", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }] },
        { id: "S", gender: "Female", names: [{ given: "S", surname: "T" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "S" }] },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "P", person2: "S", facts: [{ id: "F1", type: "CoupleNeverHadChildren" }] },
        { id: "R2", type: "ParentChild", parent: "P", child: "C" }, // unspecified subtype — qualifies
        { id: "R3", type: "ParentChild", parent: "S", child: "C", subtype: "Step" }, // does not qualify
      ],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(false);
  });

  it("does NOT fire: person NoChildren fact + a Step child", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }], facts: [{ id: "F1", type: "NoChildren" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "S" }] },
      ],
      relationships: [{ id: "R", type: "ParentChild", parent: "P", child: "C", subtype: "Step" }],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(false);
  });

  it("does NOT fire: person NoChildren fact + Foster and Guardian children", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }], facts: [{ id: "F1", type: "NoChildren" }] },
        { id: "C1", gender: "Female", names: [{ given: "C1", surname: "S" }] },
        { id: "C2", gender: "Male", names: [{ given: "C2", surname: "S" }] },
      ],
      relationships: [
        { id: "R1", type: "ParentChild", parent: "P", child: "C1", subtype: "Foster" },
        { id: "R2", type: "ParentChild", parent: "P", child: "C2", subtype: "Guardian" },
      ],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(false);
  });

  it("fires: person NoChildren fact + a child linked by an explicit Biological edge", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }], facts: [{ id: "F1", type: "NoChildren" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "S" }] },
      ],
      relationships: [{ id: "R", type: "ParentChild", parent: "P", child: "C", subtype: "Biological" }],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(true);
  });

  it("fires: person NoChildren fact with no id + a child", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }], facts: [{ type: "NoChildren" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "S" }] },
      ],
      relationships: [{ id: "R", type: "ParentChild", parent: "P", child: "C" }],
    };
    expect(__hasNoChildrenConflictForTests(new Mob(tree, "P"))).toBe(true);
  });
});

describe("hasNoCoupleRelationshipsConflict predicate", () => {
  it("fires: NoCoupleRelationships fact + a spouse", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }], facts: [{ id: "F1", type: "NoCoupleRelationships" }] },
        { id: "S", gender: "Female", names: [{ given: "S", surname: "T" }] },
      ],
      relationships: [{ id: "R", type: "Couple", person1: "P", person2: "S" }],
    };
    expect(hasNoCoupleRelationshipsConflict(new Mob(tree, "P"))).toBe(true);
  });

  it("does NOT fire: NoCoupleRelationships fact, no spouse", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }], facts: [{ id: "F1", type: "NoCoupleRelationships" }] },
      ],
    };
    expect(hasNoCoupleRelationshipsConflict(new Mob(tree, "P"))).toBe(false);
  });
});

describe("hasStillbirthConflict predicate", () => {
  it("fires: Stillbirth fact + a spouse", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }], facts: [{ id: "F1", type: "Stillbirth" }] },
        { id: "S", gender: "Female", names: [{ given: "S", surname: "T" }] },
      ],
      relationships: [{ id: "R", type: "Couple", person1: "P", person2: "S" }],
    };
    expect(__hasStillbirthConflictForTests(new Mob(tree, "P"))).toBe(true);
  });

  it("fires: Stillbirth fact + a child", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }], facts: [{ id: "F1", type: "Stillbirth" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "S" }] },
      ],
      relationships: [{ id: "R", type: "ParentChild", parent: "P", child: "C" }],
    };
    expect(__hasStillbirthConflictForTests(new Mob(tree, "P"))).toBe(true);
  });

  it("fires: Stillbirth fact + a Marriage fact on the person, no spouse relationship", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "I1", surname: "S" }],
          facts: [
            { id: "F1", type: "Stillbirth" },
            { id: "F2", type: "Marriage", date: "1900", standard_date: "1900" },
          ],
        },
      ],
    };
    expect(__hasStillbirthConflictForTests(new Mob(tree, "I1"))).toBe(true);
  });

  it("fires: undated Stillbirth fact + Birth 1900 + Death 1905", () => {
    // Mutating the birth-side set to STILLBIRTH-only would find no dated
    // Stillbirth fact and wrongly silence this on the real Birth fact alone.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "I1", surname: "S" }],
          facts: [
            { id: "F1", type: "Stillbirth" },
            { id: "F2", type: "Birth", date: "1900", standard_date: "1900" },
            { id: "F3", type: "Death", date: "1905", standard_date: "1905" },
          ],
        },
      ],
    };
    expect(__hasStillbirthConflictForTests(new Mob(tree, "I1"))).toBe(true);
  });

  it("does NOT fire: Stillbirth 1880 + Death 1 Jun 1881 (a 152-day gap, well under a year)", () => {
    // earliestDeath - latestBirth = 152 days: false at >= 365, but a mutated
    // >= 1 or a mutated earliestBirth (widening the gap to 516 days) would
    // both wrongly fire true.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "I1", surname: "S" }],
          facts: [
            { id: "F1", type: "Stillbirth", date: "1880", standard_date: "1880" },
            { id: "F2", type: "Death", date: "1 Jun 1881", standard_date: "1 Jun 1881" },
          ],
        },
      ],
    };
    expect(__hasStillbirthConflictForTests(new Mob(tree, "I1"))).toBe(false);
  });

  it("fires: Stillbirth fact + Death 5 years after Birth", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "I1", surname: "S" }],
          facts: [
            { id: "F1", type: "Stillbirth", date: "1 Jan 1900", standard_date: "1 Jan 1900" },
            { id: "F2", type: "Birth", date: "1 Jan 1900", standard_date: "1 Jan 1900" },
            { id: "F3", type: "Death", date: "1 Jan 1905", standard_date: "1 Jan 1905" },
          ],
        },
      ],
    };
    expect(__hasStillbirthConflictForTests(new Mob(tree, "I1"))).toBe(true);
  });

  it("fires: year-only Stillbirth 1880 + Death 1882 (separates fudge 0 from 365)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ given: "I1", surname: "S" }],
          facts: [
            { id: "F1", type: "Stillbirth", date: "1880", standard_date: "1880" },
            { id: "F2", type: "Death", date: "1882", standard_date: "1882" },
          ],
        },
      ],
    };
    expect(__hasStillbirthConflictForTests(new Mob(tree, "I1"))).toBe(true);
  });

  it("does NOT fire: Stillbirth fact + Death on the same day (no spouse or child)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "I1", surname: "S" }],
          facts: [
            { id: "F1", type: "Stillbirth", date: "1 Jun 1900", standard_date: "1 Jun 1900" },
            { id: "F2", type: "Death", date: "1 Jun 1900", standard_date: "1 Jun 1900" },
          ],
        },
      ],
    };
    expect(__hasStillbirthConflictForTests(new Mob(tree, "I1"))).toBe(false);
  });

  it("does NOT fire: year-only Birth and Death in the same year", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "I1", surname: "S" }],
          facts: [
            { id: "F1", type: "Stillbirth" },
            { id: "F2", type: "Birth", date: "1880", standard_date: "1880" },
            { id: "F3", type: "Death", date: "1880", standard_date: "1880" },
          ],
        },
      ],
    };
    expect(__hasStillbirthConflictForTests(new Mob(tree, "I1"))).toBe(false);
  });

  it("does NOT fire when there is no Stillbirth fact", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "I1", surname: "S" }],
          facts: [
            { id: "F1", type: "Birth", date: "1880", standard_date: "1880" },
            { id: "F2", type: "Death", date: "1882", standard_date: "1882" },
          ],
        },
      ],
    };
    expect(__hasStillbirthConflictForTests(new Mob(tree, "I1"))).toBe(false);
  });
});

describe("calculateWarnings — person_quality parity emitters", () => {
  it("emits hasDelayedBurial365 alongside deathRangeGreaterThan2 on the bagley-father-1884 LVDV-6MK shape", () => {
    // Death "19 Mar 1847", Burial "Mar 1947" — a 100-year gap. Burial is in
    // the death-like family, so a burial 3+ calendar years late already
    // trips deathRangeGreaterThan2; both are expected to fire together.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "LVDV-6MK",
          gender: "Male",
          names: [{ given: "Bagley", surname: "Father" }],
          facts: [
            { id: "F1", type: "Death", date: "19 Mar 1847", standard_date: "19 Mar 1847" },
            { id: "F2", type: "Burial", date: "Mar 1947", standard_date: "Mar 1947" },
          ],
        },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "LVDV-6MK")).map((w) => w.issueType);
    expect(tags).toContain("hasDelayedBurial365");
    expect(tags).toContain("deathRangeGreaterThan2");
  });

  it("does NOT emit hasDelayedBurial365 for a normal 4-day burial gap", () => {
    // Exercises the SHIPPED DELAYED_BURIAL_DAYS constant through
    // calculateWarnings, rather than a predicate call carrying its own
    // literal threshold — a mutation of the constant itself would not
    // otherwise be caught.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "I1", surname: "S" }],
          facts: [
            { id: "F1", type: "Death", date: "1 Jan 1900", standard_date: "1 Jan 1900" },
            { id: "F2", type: "Burial", date: "5 Jan 1900", standard_date: "5 Jan 1900" },
          ],
        },
      ],
    };
    const tags = finalWarnings(new Mob(tree, "I1")).map((w) => w.issueType);
    expect(tags).not.toContain("hasDelayedBurial365");
  });

  it("acceptance check: No Children conflict on the alvro-taylor R1 shape (CoupleNeverHadChildren + shared child)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "KWJZ-ZNT", gender: "Male", names: [{ given: "Alvro", surname: "Taylor" }] },
        { id: "LFK9-HG4", gender: "Female", names: [{ given: "Spouse", surname: "Taylor" }] },
        { id: "C1", gender: "Female", names: [{ given: "Child", surname: "Taylor" }] },
      ],
      relationships: [
        {
          id: "R1",
          type: "Couple",
          person1: "KWJZ-ZNT",
          person2: "LFK9-HG4",
          facts: [
            { id: "MARRIAGE-1", type: "Marriage", date: "25 Apr 1931", standard_date: "25 Apr 1931" },
            { id: "NEVER-HAD-CHILDREN-1", type: "CoupleNeverHadChildren" },
          ],
        },
        { id: "R2", type: "ParentChild", parent: "KWJZ-ZNT", child: "C1" },
        { id: "R3", type: "ParentChild", parent: "LFK9-HG4", child: "C1" },
      ],
    };
    const w = finalWarnings(new Mob(tree, "KWJZ-ZNT")).find(
      (x) => x.issueType === "hasNoChildrenConflict",
    );
    expect(w).toBeDefined();
    expect(w?.severity).toBe("contradiction");
    expect(w?.facts).toEqual([
      { id: "NEVER-HAD-CHILDREN-1", type: "CoupleNeverHadChildren", date: null },
    ]);
    expect(w?.relatedPersonId).toBe("C1");
    expect(w?.message).toBe(
      'This person and a spouse have a child together, but have a fact listed as "No Children."',
    );
  });

  it("emits __hasNoChildrenConflictForTests (self view) with facts, relatedPersonId and message", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }], facts: [{ id: "F1", type: "NoChildren" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "S" }] },
      ],
      relationships: [{ id: "R", type: "ParentChild", parent: "P", child: "C" }],
    };
    const w = finalWarnings(new Mob(tree, "P")).find(
      (x) => x.issueType === "hasNoChildrenConflict",
    );
    expect(w).toBeDefined();
    expect(w?.severity).toBe("contradiction");
    expect(w?.facts).toEqual([{ id: "F1", type: "NoChildren", date: null }]);
    expect(w?.relatedPersonId).toBe("C");
    expect(w?.message).toBe('This person has children but has a fact listed as "No Children."');
  });

  it("emits __hasNoChildrenConflictForTests (parents view) with facts, relatedPersonId and message", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "M1", gender: "Male", names: [{ given: "M1", surname: "S" }] },
        { id: "M2", gender: "Female", names: [{ given: "M2", surname: "T" }] },
        { id: "I1", gender: "Female", names: [{ given: "I1", surname: "S" }] },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "M1", person2: "M2", facts: [{ id: "F1", type: "CoupleNeverHadChildren" }] },
        { id: "R2", type: "ParentChild", parent: "M1", child: "I1" },
        { id: "R3", type: "ParentChild", parent: "M2", child: "I1" },
      ],
    };
    const w = finalWarnings(new Mob(tree, "I1")).find(
      (x) => x.issueType === "hasNoChildrenConflict",
    );
    expect(w).toBeDefined();
    expect(w?.severity).toBe("contradiction");
    expect(w?.facts).toEqual([{ id: "F1", type: "CoupleNeverHadChildren", date: null }]);
    expect(w?.relatedPersonId).toBe("M1");
    expect(w?.message).toBe(
      'This person was born to a couple who have a fact listed as "No Children."',
    );
  });

  it("emits hasNoCoupleRelationshipsConflict with severity, facts, relatedPersonId and message", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ given: "P", surname: "S" }],
          facts: [{ id: "F1", type: "NoCoupleRelationships" }],
        },
        { id: "S", gender: "Female", names: [{ given: "S", surname: "T" }] },
      ],
      relationships: [{ id: "R", type: "Couple", person1: "P", person2: "S" }],
    };
    const w = finalWarnings(new Mob(tree, "P")).find(
      (x) => x.issueType === "hasNoCoupleRelationshipsConflict",
    );
    expect(w).toBeDefined();
    expect(w?.severity).toBe("contradiction");
    expect(w?.facts).toEqual([{ id: "F1", type: "NoCoupleRelationships", date: null }]);
    expect(w?.relatedPersonId).toBe("S");
    expect(w?.message).toBe(
      'This person has one or more couple relationships but has a fact listed as "No Couple Relationships."',
    );
  });

  it("emits __hasStillbirthConflictForTests (spouse branch) with facts, relatedPersonId and message", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "P",
          gender: "Male",
          names: [{ given: "P", surname: "S" }],
          facts: [{ id: "F1", type: "Stillbirth" }],
        },
        { id: "S", gender: "Female", names: [{ given: "S", surname: "T" }] },
      ],
      relationships: [{ id: "R", type: "Couple", person1: "P", person2: "S" }],
    };
    const w = finalWarnings(new Mob(tree, "P")).find(
      (x) => x.issueType === "hasStillbirthConflict",
    );
    expect(w).toBeDefined();
    expect(w?.severity).toBe("contradiction");
    expect(w?.facts).toEqual([{ id: "F1", type: "Stillbirth", date: null }]);
    expect(w?.relatedPersonId).toBe("S");
    expect(w?.message).toBe("This person is marked as stillborn but has a spouse or marriage recorded.");
  });

  it("emits __hasStillbirthConflictForTests (child branch) with facts, relatedPersonId and message", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: "Male", names: [{ given: "P", surname: "S" }], facts: [{ id: "F1", type: "Stillbirth" }] },
        { id: "C", gender: "Female", names: [{ given: "C", surname: "S" }] },
      ],
      relationships: [{ id: "R", type: "ParentChild", parent: "P", child: "C" }],
    };
    const w = finalWarnings(new Mob(tree, "P")).find(
      (x) => x.issueType === "hasStillbirthConflict",
    );
    expect(w).toBeDefined();
    expect(w?.severity).toBe("contradiction");
    expect(w?.facts).toEqual([{ id: "F1", type: "Stillbirth", date: null }]);
    expect(w?.relatedPersonId).toBe("C");
    expect(w?.message).toBe("This person is marked as stillborn but has a child recorded.");
  });

  it("emits __hasStillbirthConflictForTests (age branch) with facts, no relatedPersonId, and message", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "I1", surname: "S" }],
          facts: [
            { id: "F1", type: "Stillbirth", date: "1 Jan 1900", standard_date: "1 Jan 1900" },
            { id: "F2", type: "Death", date: "1 Jan 1905", standard_date: "1 Jan 1905" },
            { id: "F3", type: "Christening", date: "~1900", standard_date: "1900" },
          ],
        },
      ],
    };
    const w = finalWarnings(new Mob(tree, "I1")).find(
      (x) => x.issueType === "hasStillbirthConflict",
    );
    expect(w).toBeDefined();
    expect(w?.severity).toBe("contradiction");
    // The age branch reads every birth-like fact, not only the Stillbirth, so
    // the Christening it examined is cited too; `date` is the raw value.
    expect(w?.facts).toEqual([
      { id: "F1", type: "Stillbirth", date: "1 Jan 1900" },
      { id: "F3", type: "Christening", date: "~1900" },
      { id: "F2", type: "Death", date: "1 Jan 1905" },
    ]);
    expect(w?.relatedPersonId).toBeUndefined();
    expect(w?.message).toBe("This person is marked as stillborn but lived to at least age 1.");
  });

  it("emits hasDelayedBurial365 with implausible severity, facts and an exact day count", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "I1", surname: "S" }],
          facts: [
            { id: "F1", type: "Death", date: "1 Jan 1900", standard_date: "1 Jan 1900" },
            { id: "F2", type: "Burial", date: "5 Feb 1901", standard_date: "5 Feb 1901" },
          ],
        },
      ],
    };
    const w = finalWarnings(new Mob(tree, "I1")).find(
      (x) => x.issueType === "hasDelayedBurial365",
    );
    expect(w).toBeDefined();
    expect(w?.severity).toBe("implausible");
    // selfFactIds(mob, BURIAL, DEATH) unions the Burial family before the
    // Death family, so the Burial fact (F2) comes first.
    expect(w?.facts).toEqual([
      { id: "F2", type: "Burial", date: "5 Feb 1901" },
      { id: "F1", type: "Death", date: "1 Jan 1900" },
    ]);
    expect(w?.message).toBe(
      "The burial date is 400 days after the death date, more than the 365-day threshold — burial usually happens within days of death.",
    );
  });

  it("emits hasDelayedBurial365 with a no-count message when either date is imprecise", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ given: "I1", surname: "S" }],
          facts: [
            { id: "F1", type: "Death", date: "1887", standard_date: "1887" },
            { id: "F2", type: "Burial", date: "1891", standard_date: "1891" },
          ],
        },
      ],
    };
    const w = finalWarnings(new Mob(tree, "I1")).find(
      (x) => x.issueType === "hasDelayedBurial365",
    );
    expect(w).toBeDefined();
    expect(w?.message).toBe(
      "The burial is dated more than 365 days after the death date — burial usually happens within days of death.",
    );
  });
});

describe("person_quality fact-type URIs survive the real converter", () => {
  it("converts FamilySearch's and GEDCOM X's exact wire URIs and calculateWarnings emits the matching tags", () => {
    // FamilySearch's own SDK enum (FamilySearch/gedcomx-java,
    // extensions/familysearch/familysearch-api-model/.../FamilySearchFactType.java,
    // namespace http://familysearch.org/v1/) defines CoupleNeverHadChildren,
    // NoChildren and NoCoupleRelationships; GEDCOM X defines
    // http://gedcomx.org/Stillbirth. This guards the tag constants against a
    // converter or spelling drift by running a FULL GedcomX document through
    // the real toSimplified() rather than hand-building a SimplifiedGedcomX.
    const full: GedcomX = {
      persons: [
        { id: "P", facts: [{ id: "F1", type: "http://familysearch.org/v1/NoChildren" }] },
        { id: "PC" },
        { id: "H" },
        { id: "W" },
        { id: "SC" },
        { id: "N", facts: [{ id: "F2", type: "http://familysearch.org/v1/NoCoupleRelationships" }] },
        { id: "NS" },
        { id: "ST", facts: [{ id: "F3", type: "http://gedcomx.org/Stillbirth" }] },
        { id: "STC" },
      ],
      relationships: [
        { id: "R1", type: "http://gedcomx.org/ParentChild", person1: { resource: "P" }, person2: { resource: "PC" } },
        {
          id: "R2",
          type: "http://gedcomx.org/Couple",
          person1: { resource: "H" },
          person2: { resource: "W" },
          facts: [{ id: "F4", type: "http://familysearch.org/v1/CoupleNeverHadChildren" }],
        },
        { id: "R3", type: "http://gedcomx.org/ParentChild", person1: { resource: "H" }, person2: { resource: "SC" } },
        { id: "R4", type: "http://gedcomx.org/ParentChild", person1: { resource: "W" }, person2: { resource: "SC" } },
        { id: "R5", type: "http://gedcomx.org/Couple", person1: { resource: "N" }, person2: { resource: "NS" } },
        { id: "R6", type: "http://gedcomx.org/ParentChild", person1: { resource: "ST" }, person2: { resource: "STC" } },
      ],
    };
    const simplified = toSimplified(full);
    const tagsFor = (anchorId: string) =>
      finalWarnings(new Mob(simplified, anchorId)).map((w) => w.issueType);
    expect(tagsFor("P")).toContain("hasNoChildrenConflict");
    expect(tagsFor("H")).toContain("hasNoChildrenConflict");
    expect(tagsFor("N")).toContain("hasNoCoupleRelationshipsConflict");
    expect(tagsFor("ST")).toContain("hasStillbirthConflict");
  });
});
// ────────────────────────────────────────────────────────────────────
// hasEventInOtherCountry — project rule (not a FamilySearch Java port)
// ────────────────────────────────────────────────────────────────────

describe("hasEventInOtherCountry", () => {
  it("fires when a Couple-relationship marriage is in a country inconsistent with birth and death", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N1", given: "Elsie", surname: "Chamberlain" }],
          facts: [
            {
              id: "F1",
              type: "Birth",
              date: "ABT 1790",
              standard_date: "Abt 1790",
              standard_place: "Newbury, Orange, Vermont, United States",
            },
            {
              id: "F2",
              type: "Death",
              date: "20 Dec 1865",
              standard_date: "20 December 1865",
              standard_place: "Ryegate, Caledonia, Vermont, United States",
            },
          ],
        },
        {
          id: "I2",
          gender: "Male",
          names: [{ id: "N2", given: "Gilchrist", surname: "Unknown" }],
        },
      ],
      relationships: [
        {
          id: "R1",
          type: "Couple",
          person1: "I1",
          person2: "I2",
          facts: [
            {
              id: "F3",
              type: "Marriage",
              date: "4 Jan 1830",
              standard_date: "4 January 1830",
              standard_place:
                "St Andrews, Fife, Scotland, United Kingdom",
            },
          ],
        },
      ],
    };
    const warnings = finalWarnings(new Mob(tree, "I1"));
    const w = warnings.find(
      (x) => x.issueType === "hasEventInOtherCountry",
    );
    expect(w).toBeDefined();
    expect(w!.severity).toBe("implausible");
    expect(w!.message).toContain("Marriage");
    expect(w!.message).toContain("United Kingdom");
    expect(w!.message).toContain("United States");
    expect(w!.facts).toBeDefined();
    expect(w!.facts!.some((f) => f.type === "Birth")).toBe(true);
    expect(w!.facts!.some((f) => f.type === "Death")).toBe(true);
    expect(w!.facts!.some((f) => f.type === "Marriage")).toBe(true);
  });

  it("fires when a person-level fact is in a different country", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N1", given: "Elsie", surname: "Chamberlain" }],
          facts: [
            {
              id: "F1",
              type: "Birth",
              date: "1790",
              standard_date: "1790",
              standard_place: "Newbury, Orange, Vermont, United States",
            },
            {
              id: "F2",
              type: "Death",
              date: "1865",
              standard_date: "1865",
              standard_place: "Ryegate, Caledonia, Vermont, United States",
            },
            {
              id: "F3",
              type: "Marriage",
              date: "1830",
              standard_date: "1830",
              standard_place: "St Andrews, Fife, Scotland, United Kingdom",
            },
          ],
        },
      ],
    };
    const mob = new Mob(tree, "I1");
    expect(__hasEventInOtherCountryForTests(mob)).toBe(true);
    const warnings = finalWarnings(mob);
    const w = warnings.find(
      (x) => x.issueType === "hasEventInOtherCountry",
    );
    expect(w).toBeDefined();
    expect(w!.message).toContain("Marriage");
    expect(w!.message).toContain("United Kingdom");
    expect(w!.message).toContain("United States");
  });

  it("does NOT fire when only birth anchors exist (no death)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Female",
          names: [{ id: "N1", given: "Jane", surname: "Doe" }],
          facts: [
            {
              id: "F1",
              type: "Birth",
              date: "1800",
              standard_date: "1800",
              standard_place: "Bennington, Bennington, Vermont, United States",
            },
            {
              id: "F2",
              type: "Marriage",
              date: "1825",
              standard_date: "1825",
              standard_place: "London, Middlesex, United Kingdom",
            },
          ],
        },
      ],
    };
    expect(__hasEventInOtherCountryForTests(new Mob(tree, "I1"))).toBe(false);
  });

  it("does NOT fire when a skip-set fact (Census) is in a different country", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N1", given: "John", surname: "Smith" }],
          facts: [
            {
              id: "F1",
              type: "Birth",
              date: "1800",
              standard_date: "1800",
              standard_place: "Bennington, Bennington, Vermont, United States",
            },
            {
              id: "F2",
              type: "Death",
              date: "1870",
              standard_date: "1870",
              standard_place: "Bennington, Bennington, Vermont, United States",
            },
            {
              id: "F3",
              type: "Census",
              date: "1841",
              standard_date: "1841",
              standard_place: "London, Middlesex, United Kingdom",
            },
          ],
        },
      ],
    };
    expect(__hasEventInOtherCountryForTests(new Mob(tree, "I1"))).toBe(false);
  });

  it("does NOT fire when birth and death countries disagree (emigrant)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N1", given: "John", surname: "McLeod" }],
          facts: [
            {
              id: "F1",
              type: "Birth",
              date: "1790",
              standard_date: "1790",
              standard_place: "Edinburgh, Midlothian, Scotland, United Kingdom",
            },
            {
              id: "F2",
              type: "Death",
              date: "1860",
              standard_date: "1860",
              standard_place: "Bennington, Bennington, Vermont, United States",
            },
            {
              id: "F3",
              type: "Marriage",
              date: "1825",
              standard_date: "1825",
              standard_place: "Paris, Ile-de-France, France",
            },
          ],
        },
      ],
    };
    const warnings = finalWarnings(new Mob(tree, "I1"));
    expect(
      warnings.find((x) => x.issueType === "hasEventInOtherCountry"),
    ).toBeUndefined();
  });

  it("does NOT fire when a fact has no standard_place", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N1", given: "John", surname: "Smith" }],
          facts: [
            {
              id: "F1",
              type: "Birth",
              date: "1800",
              standard_date: "1800",
              standard_place: "Bennington, Bennington, Vermont, United States",
            },
            {
              id: "F2",
              type: "Death",
              date: "1870",
              standard_date: "1870",
              standard_place: "Bennington, Bennington, Vermont, United States",
            },
            {
              id: "F3",
              type: "Marriage",
              date: "1825",
              standard_date: "1825",
              place: "Some place in Scotland",
            },
          ],
        },
      ],
    };
    const warnings = finalWarnings(new Mob(tree, "I1"));
    expect(
      warnings.find((x) => x.issueType === "hasEventInOtherCountry"),
    ).toBeUndefined();
  });

  it("does NOT fire for England-vs-United Kingdom (same umbrella country)", () => {
    // The bidirectional check protects against this: a birth in "..., England"
    // (constituent only) and a marriage in "..., United Kingdom" (umbrella).
    // countryConsistency(UK, England) = "contradiction" but
    // countryConsistency(England, UK) = "ok" — so they are NOT different.
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N1", given: "John", surname: "Smith" }],
          facts: [
            {
              id: "F1",
              type: "Birth",
              date: "1800",
              standard_date: "1800",
              standard_place: "Wednesbury, Staffordshire, England",
            },
            {
              id: "F2",
              type: "Death",
              date: "1870",
              standard_date: "1870",
              standard_place: "Wednesbury, Staffordshire, England",
            },
            {
              id: "F3",
              type: "Marriage",
              date: "1825",
              standard_date: "1825",
              standard_place: "London, Middlesex, United Kingdom",
            },
          ],
        },
      ],
    };
    const warnings = finalWarnings(new Mob(tree, "I1"));
    expect(
      warnings.find((x) => x.issueType === "hasEventInOtherCountry"),
    ).toBeUndefined();
  });
});

// ────────────────────────────────────────────────────────────────────
// hasPlaceStandardOtherCountry — project rule (not a FamilySearch Java port)
// A fact whose own place text names a country its standard_place contradicts.
// Driven through calculateWarnings (via finalWarnings), per spec § "How to add
// a new warning": the drift lint cannot see the wiring, only a test can.
// ────────────────────────────────────────────────────────────────────

describe("hasPlaceStandardOtherCountry", () => {
  const findWarning = (tree: SimplifiedGedcomX, id = "I1") =>
    finalWarnings(new Mob(tree, id)).find(
      (x) => x.issueType === "hasPlaceStandardOtherCountry",
    );

  it("fires on I2 F5's exact pair: place Kenya, standard_place Madagascar", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N1", given: "Zablon", surname: "Yambo" }],
          facts: [
            {
              id: "F5",
              type: "Death",
              date: "1983",
              standard_date: "1983",
              place: "Siaya, Nyanza, Kenya",
              standard_place: "Madagascar",
            },
          ],
        },
      ],
    };
    const w = findWarning(tree);
    expect(w).toBeDefined();
    expect(w!.severity).toBe("implausible");
    expect(w!.message).toContain("Siaya, Nyanza, Kenya");
    expect(w!.message).toContain("Madagascar");
    expect(w!.facts).toEqual([{ id: "F5", type: "Death", date: "1983" }]);
  });

  it("fires on the reverse case where the text is the wrong half (Merionethshire, England -> Wales)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N1", given: "Owen", surname: "Jones" }],
          facts: [
            {
              id: "F1",
              type: "Birth",
              date: "1850",
              standard_date: "1850",
              place: "Merionethshire, England",
              standard_place: "Dolgellau, Merionethshire, Wales, United Kingdom",
            },
          ],
        },
      ],
    };
    expect(findWarning(tree)).toBeDefined();
  });

  it("fires on a contradicted Couple-relationship fact", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "I1", gender: "Female", names: [{ id: "N1", given: "A", surname: "B" }] },
        { id: "I2", gender: "Male", names: [{ id: "N2", given: "C", surname: "D" }] },
      ],
      relationships: [
        {
          id: "R1",
          type: "Couple",
          person1: "I1",
          person2: "I2",
          facts: [
            {
              id: "F3",
              type: "Marriage",
              date: "1870",
              standard_date: "1870",
              place: "Nairobi, Kenya",
              standard_place: "Madagascar",
            },
          ],
        },
      ],
    };
    expect(findWarning(tree)).toBeDefined();
  });

  it("is silent on a consistent Kenya -> Kenya pair", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N1", given: "Zablon", surname: "Yambo" }],
          facts: [
            {
              id: "F5",
              type: "Death",
              date: "1983",
              standard_date: "1983",
              place: "Siaya, Nyanza, Kenya",
              standard_place: "Siaya, Nyanza, Kenya",
            },
          ],
        },
      ],
    };
    expect(findWarning(tree)).toBeUndefined();
  });

  it("is silent when the place text names no recognised country (Smith, Mississippi)", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N1", given: "John", surname: "Smith" }],
          facts: [
            {
              id: "F1",
              type: "Residence",
              date: "1900",
              standard_date: "1900",
              place: "Smith, Mississippi",
              standard_place: "Antananarivo, Madagascar",
            },
          ],
        },
      ],
    };
    expect(findWarning(tree)).toBeUndefined();
  });

  it("is silent and does not throw when a fact has standard_place but no place", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N1", given: "John", surname: "Smith" }],
          facts: [
            {
              id: "F1",
              type: "Death",
              date: "1983",
              standard_date: "1983",
              standard_place: "Madagascar",
            },
          ],
        },
      ],
    };
    expect(() => finalWarnings(new Mob(tree, "I1"))).not.toThrow();
    expect(findWarning(tree)).toBeUndefined();
  });

  // The state-level half (issue #4299): FamilySearch's own place.normalized put
  // "Washington County, Texas" in Kentucky.
  describe("a place text and standard_place in different US states", () => {
    const treeWith = (place: string, standard_place: string): SimplifiedGedcomX => ({
      persons: [
        {
          id: "I1",
          gender: "Male",
          names: [{ id: "N1", given: "James", surname: "Stribling" }],
          facts: [{ id: "F1", type: "Death", date: "1843", standard_date: "1843", place, standard_place }],
        },
      ],
    });

    it("fires on the tester's pair and names a state or province, not a country", () => {
      const w = findWarning(treeWith("Washington County, Texas", "Texas, Washington, Kentucky, United States"));
      expect(w).toBeDefined();
      expect(w!.severity).toBe("implausible");
      expect(w!.message).toContain("a different state or province");
      expect(w!.facts).toEqual([{ id: "F1", type: "Death", date: "1843" }]);
    });

    it("fires on an abbreviated state, and on a Couple fact", () => {
      expect(findWarning(treeWith("Washington Co., TX", "Texas, Washington, Kentucky, United States"))).toBeDefined();
      const tree: SimplifiedGedcomX = {
        persons: [
          { id: "I1", gender: "Female", names: [{ id: "N1", given: "A", surname: "B" }] },
          { id: "I2", gender: "Male", names: [{ id: "N2", given: "C", surname: "D" }] },
        ],
        relationships: [
          {
            id: "R1",
            type: "Couple",
            person1: "I1",
            person2: "I2",
            facts: [
              {
                id: "F3",
                type: "Marriage",
                place: "Washington County, Texas",
                standard_place: "Texas, Washington, Kentucky, United States",
              },
            ],
          },
        ],
      };
      expect(findWarning(tree)).toBeDefined();
    });

    it("keeps saying country when the countries differ", () => {
      const w = findWarning(treeWith("Nairobi, Kenya", "Madagascar"));
      expect(w!.message).toContain("a different country");
    });

    it.each([
      ["the same state", "Washington County, Texas", "Washington, Texas, United States"],
      ["the same state, abbreviated", "Washington Co., TX", "Washington, Texas, United States"],
      ["a text naming no state", "Washington County", "Texas, Washington, Kentucky, United States"],
      ["a place inside the named state", "Independence Cemetery, Independence, Washington, Texas", "Rock Hill Graves, Washington, Washington, Texas, United States"],
    ])("is silent for %s", (_label, place, standard) => {
      expect(findWarning(treeWith(place, standard))).toBeUndefined();
    });
  });
});

// ────────────────────────────────────────────────────────────────────
// Impossible dates and family shapes (the twenty tags read through
// utils/impossible-date-range.ts). Every test drives calculateWarnings: the
// drift lint reads source text and passes on a check that is never wired in.
// ────────────────────────────────────────────────────────────────────

describe("impossibility checks", () => {
  type F = { id: string; type: string; date?: string; standard_date?: string; place?: string; standard_place?: string };
  type R = SimplifiedGedcomX["relationships"];
  const f = (id: string, type: string, date: string): F => ({ id, type, date, standard_date: date });
  const p = (id: string, facts: F[], gender: "Male" | "Female" | null = "Male"): SimplifiedPerson => ({
    id,
    ...(gender ? { gender } : {}),
    names: [{ id: `N${id}`, given: id, surname: "S" }],
    facts,
  });
  const pc = (parent: string, child: string, subtype?: string) => ({
    id: `R${parent}${child}`,
    type: "ParentChild",
    parent,
    child,
    ...(subtype ? { subtype } : {}),
  });
  const couple = (a: string, b: string, facts: F[] = []) => ({ id: `C${a}${b}`, type: "Couple", person1: a, person2: b, facts });
  const tags = (persons: SimplifiedPerson[], rels: R, anchor: string) =>
    finalWarnings(new Mob({ persons, relationships: rels }, anchor)).map((w) => w.issueType);
  const find = (persons: SimplifiedPerson[], rels: R, anchor: string, tag: string) =>
    finalWarnings(new Mob({ persons, relationships: rels }, anchor)).filter((w) => w.issueType === tag);

  describe("hasDeathBeforeBirth", () => {
    it("fires on Birth 1 Jun 1850, Death 1 Mar 1850 (inside the other checks' tolerances)", () => {
      const w = find([p("A", [f("B", "Birth", "1 Jun 1850"), f("D", "Death", "1 Mar 1850")])], [], "A", "hasDeathBeforeBirth");
      expect(w).toHaveLength(1);
      expect(w[0].severity).toBe("contradiction");
      expect(w[0].facts?.map((x) => x.id).sort()).toEqual(["B", "D"]);
    });
    it("is silent when a year-only death could fall after the birth", () => {
      expect(tags([p("A", [f("B", "Birth", "1 Jun 1850"), f("D", "Death", "1850")])], [], "A")).not.toContain("hasDeathBeforeBirth");
    });
    it("is silent on `Aft 1840`, which has no latest day", () => {
      expect(tags([p("A", [f("B", "Birth", "1 Jun 1850"), f("D", "Death", "Aft 1840")])], [], "A")).not.toContain("hasDeathBeforeBirth");
    });
    it("does not read a Will as a death", () => {
      expect(tags([p("A", [f("B", "Birth", "1 Jun 1850"), f("W", "Will", "1 Mar 1850")])], [], "A")).not.toContain("hasDeathBeforeBirth");
    });
    it("reads a Burial before the birth as a death before it", () => {
      expect(tags([p("A", [f("B", "Birth", "1 Jun 1850"), f("U", "Burial", "1 Mar 1850")])], [], "A")).toContain("hasDeathBeforeBirth");
    });
    it("lets a pre-1752 1 Jan–24 Mar death belong to the following year", () => {
      // 1 Feb 1700 Old Style is 1 Feb 1701 as we count, after a June 1700 birth.
      expect(tags([p("A", [f("B", "Birth", "1 Jun 1700"), f("D", "Death", "1 Feb 1700")])], [], "A")).not.toContain("hasDeathBeforeBirth");
      // The same dates after 1752 have no such reading.
      expect(tags([p("A", [f("B", "Birth", "1 Jun 1800"), f("D", "Death", "1 Feb 1800")])], [], "A")).toContain("hasDeathBeforeBirth");
    });
    it("does not move a split year a second time", () => {
      // `1 Feb 1700/01` is already read as 1701. Moved again it would reach
      // 1 Feb 1702 and overlap a 1 Jan 1702 birth; read once, it is before it.
      expect(tags([p("A", [f("B", "Birth", "1 Jan 1702"), f("D", "Death", "1 Feb 1700/01")])], [], "A")).toContain("hasDeathBeforeBirth");
    });
  });

  describe("hasDeathBeforeBirthEstimated", () => {
    it("fires, implausible, when the birth is read from a christening", () => {
      const w = find([p("A", [f("C", "Christening", "1 Jun 1850"), f("D", "Death", "1 Mar 1840")])], [], "A", "hasDeathBeforeBirthEstimated");
      expect(w).toHaveLength(1);
      expect(w[0].severity).toBe("implausible");
      expect(w[0].message).toMatch(/estimated/);
    });
    it("never emits the contradiction tag on the estimate", () => {
      expect(tags([p("A", [f("C", "Christening", "1 Jun 1850"), f("D", "Death", "1 Mar 1840")])], [], "A")).not.toContain("hasDeathBeforeBirth");
    });
    it("is silent when the death falls inside the 2-year proxy window", () => {
      expect(tags([p("A", [f("C", "Christening", "1 Jun 1850"), f("D", "Death", "1 Mar 1849")])], [], "A")).not.toContain("hasDeathBeforeBirthEstimated");
    });
  });

  describe("hasChildBornBeforeParent", () => {
    const persons = [p("P", [f("PB", "Birth", "1 Jan 1820")]), p("K", [f("KB", "Birth", "1 Jan 1800")])];
    it("fires on child Birth 1 Jan 1800 under a parent born 1 Jan 1820, naming the child", () => {
      const w = find(persons, [pc("P", "K")], "P", "hasChildBornBeforeParent");
      expect(w).toHaveLength(1);
      expect(w[0].severity).toBe("contradiction");
      expect(w[0].relatedPersonId).toBe("K");
    });
    it("skips a step link", () => {
      expect(tags(persons, [pc("P", "K", "Step")], "P")).not.toContain("hasChildBornBeforeParent");
    });
    it("is silent when a `Bef` parent birth could be earlier", () => {
      const ps = [p("P", [f("PB", "Birth", "Bef 1820")]), p("K", [f("KB", "Birth", "1 Jan 1800")])];
      expect(tags(ps, [pc("P", "K")], "P")).not.toContain("hasChildBornBeforeParent");
    });
    it("emits the Estimated form when the child is known only by a christening", () => {
      const ps = [p("P", [f("PB", "Birth", "1 Jan 1820")]), p("K", [f("KC", "Christening", "1 Jan 1800")])];
      const t = tags(ps, [pc("P", "K")], "P");
      expect(t).toContain("hasChildBornBeforeParentEstimated");
      expect(t).not.toContain("hasChildBornBeforeParent");
    });
  });

  describe("hasMarriageBeforeBirth / hasMarriageAfterDeath", () => {
    it("fires on Birth 1 Jan 1850 with a couple Marriage 1 Jan 1840", () => {
      const ps = [p("A", [f("B", "Birth", "1 Jan 1850")]), p("S", [], "Female")];
      const w = find(ps, [couple("A", "S", [f("M", "Marriage", "1 Jan 1840")])], "A", "hasMarriageBeforeBirth");
      expect(w).toHaveLength(1);
      expect(w[0].severity).toBe("contradiction");
      expect(w[0].facts?.map((x) => x.id)).toContain("M");
    });
    it("emits the Estimated form on a christening-only person", () => {
      const ps = [p("A", [f("C", "Christening", "1 Jan 1850")]), p("S", [], "Female")];
      const t = tags(ps, [couple("A", "S", [f("M", "Marriage", "1 Jan 1840")])], "A");
      expect(t).toContain("hasMarriageBeforeBirthEstimated");
      expect(t).not.toContain("hasMarriageBeforeBirth");
    });
    it("fires on Death 1 Jan 1840 with a couple Marriage 1 Jan 1850", () => {
      const ps = [p("A", [f("D", "Death", "1 Jan 1840")]), p("S", [], "Female")];
      const w = find(ps, [couple("A", "S", [f("M", "Marriage", "1 Jan 1850")])], "A", "hasMarriageAfterDeath");
      expect(w).toHaveLength(1);
      expect(w[0].severity).toBe("contradiction");
    });
    it("does not read a MarriageRegistration as a marriage after death", () => {
      const ps = [p("A", [f("D", "Death", "1 Jan 1840")]), p("S", [], "Female")];
      expect(tags(ps, [couple("A", "S", [f("M", "MarriageRegistration", "1 Jan 1850")])], "A")).not.toContain("hasMarriageAfterDeath");
    });
  });

  describe("hasSpouseNotAliveTogether", () => {
    const ps = [p("A", [f("AD", "Death", "1750")]), p("S", [f("SB", "Birth", "1800")], "Female")];
    it("fires from both spouses, citing the same facts", () => {
      const a = find(ps, [couple("A", "S")], "A", "hasSpouseNotAliveTogether");
      const s = find(ps, [couple("A", "S")], "S", "hasSpouseNotAliveTogether");
      expect(a).toHaveLength(1);
      expect(s).toHaveLength(1);
      expect(a[0].severity).toBe("contradiction");
      expect(a[0].facts?.map((x) => x.id).sort()).toEqual(s[0].facts?.map((x) => x.id).sort());
    });
    it("is silent when their lives overlap", () => {
      const ok = [p("A", [f("AD", "Death", "1850")]), p("S", [f("SB", "Birth", "1800")], "Female")];
      expect(tags(ok, [couple("A", "S")], "A")).not.toContain("hasSpouseNotAliveTogether");
    });
    it("emits the Estimated form when the spouse is known only by a christening", () => {
      const est = [p("A", [f("AD", "Death", "1790")]), p("S", [f("SC", "Christening", "1800")], "Female")];
      const t = tags(est, [couple("A", "S")], "A");
      expect(t).toContain("hasSpouseNotAliveTogetherEstimated");
      expect(t).not.toContain("hasSpouseNotAliveTogether");
    });
  });

  describe("hasCoupleWithSelf", () => {
    it("fires on a Couple with the same person at both ends, and not hasSpouseWhoIsSibling", () => {
      const ps = [p("A", [f("B", "Birth", "1800")]), p("P", [f("PB", "Birth", "1770")])];
      const t = tags(ps, [couple("A", "A"), pc("P", "A")], "A");
      expect(t).toContain("hasCoupleWithSelf");
      expect(t).not.toContain("hasSpouseWhoIsSibling");
      expect(t).not.toContain("hasSpouseWhoIsAncestor");
    });
  });

  describe("earliestChildEventToBirth12", () => {
    it("fires on a child Residence 1805 under a parent born 1 Jan 1800, the child with no birth", () => {
      const ps = [p("P", [f("PB", "Birth", "1 Jan 1800")]), p("K", [f("KR", "Residence", "1 Jan 1805")])];
      const w = find(ps, [pc("P", "K")], "P", "earliestChildEventToBirth12");
      expect(w).toHaveLength(1);
      expect(w[0].relatedPersonId).toBe("K");
    });
    it("fires on a child Death 1 Jan 1840 under a parent born 1 Jan 1850", () => {
      const ps = [p("P", [f("PB", "Birth", "1 Jan 1850")]), p("K", [f("KD", "Death", "1 Jan 1840")])];
      expect(tags(ps, [pc("P", "K")], "P")).toContain("earliestChildEventToBirth12");
    });
    it("leaves a child with a birth-like fact to earliestChildBirthToBirth12", () => {
      const ps = [p("P", [f("PB", "Birth", "1 Jan 1800")]), p("K", [f("KC", "Christening", "1 Jan 1805")])];
      expect(tags(ps, [pc("P", "K")], "P")).not.toContain("earliestChildEventToBirth12");
    });
    it("is silent on a child event after the parent turned 12", () => {
      const ps = [p("P", [f("PB", "Birth", "1 Jan 1800")]), p("K", [f("KR", "Residence", "1830")])];
      expect(tags(ps, [pc("P", "K")], "P")).not.toContain("earliestChildEventToBirth12");
    });
    it("emits the Estimated form, gate-exempt, when the parent is known only by a christening", () => {
      const ps = [p("P", [f("PC", "Christening", "1830")]), p("K", [f("KR", "Residence", "1835")])];
      const t = tags(ps, [pc("P", "K")], "P");
      expect(t).toContain("earliestChildEventToBirth12Estimated");
      expect(t).not.toContain("earliestChildEventToBirth12");
    });
  });

  describe("latestChildBirthToBirth75", () => {
    it("fires on a parent born 1 Jan 1800 with a child born 1 Jan 1877", () => {
      const ps = [p("P", [f("PB", "Birth", "1 Jan 1800")]), p("K", [f("KB", "Birth", "1 Jan 1877")])];
      const t = tags(ps, [pc("P", "K")], "P");
      expect(t).toContain("latestChildBirthToBirth75");
      expect(t).not.toContain("latestChildBirthToBirth80");
    });
    it("gives way to latestChildBirthToBirth80 at 80", () => {
      const ps = [p("P", [f("PB", "Birth", "1800")]), p("K", [f("KB", "Birth", "1881")])];
      expect(tags(ps, [pc("P", "K")], "P")).not.toContain("latestChildBirthToBirth75");
    });
    it("skips an adoptive child", () => {
      const ps = [p("P", [f("PB", "Birth", "1800")]), p("K", [f("KB", "Birth", "1877")])];
      expect(tags(ps, [pc("P", "K", "Adoptive")], "P")).not.toContain("latestChildBirthToBirth75");
    });
  });

  describe("tooManyParents3", () => {
    const kid = p("K", [f("KB", "Birth", "1850")]);
    it("fires on three parents with sex unstated", () => {
      const ps = [kid, p("X", [], null), p("Y", [], null), p("Z", [], null)];
      expect(tags(ps, [pc("X", "K"), pc("Y", "K"), pc("Z", "K")], "K")).toContain("tooManyParents3");
    });
    it("fires on M, M, F with one father's sex changed to Unknown", () => {
      const ps = [kid, p("X", []), p("Y", [], null), p("Z", [], "Female")];
      expect(tags(ps, [pc("X", "K"), pc("Y", "K"), pc("Z", "K")], "K")).toContain("tooManyParents3");
    });
    it("does not count a guardian", () => {
      const ps = [kid, p("X", [], null), p("Y", [], null), p("Z", [], null)];
      expect(tags(ps, [pc("X", "K"), pc("Y", "K"), pc("Z", "K", "Guardian")], "K")).not.toContain("tooManyParents3");
    });
  });

  describe("hasSpouseWhoIsAncestor / hasSpouseWhoIsSibling", () => {
    it("fires on a person married to their grandmother, from both ends", () => {
      const ps = [p("A", []), p("M", [], "Female"), p("G", [], "Female")];
      const rels = [pc("G", "M"), pc("M", "A"), couple("A", "G")];
      expect(tags(ps, rels, "A")).toContain("hasSpouseWhoIsAncestor");
      expect(tags(ps, rels, "G")).toContain("hasSpouseWhoIsAncestor");
    });
    it("is silent when the line runs through a step link", () => {
      const ps = [p("A", []), p("M", [], "Female"), p("G", [], "Female")];
      expect(tags(ps, [pc("G", "M", "Step"), pc("M", "A"), couple("A", "G")], "A")).not.toContain("hasSpouseWhoIsAncestor");
    });
    it("survives a parent loop", () => {
      const ps = [p("A", []), p("B", [], "Female")];
      expect(() => tags(ps, [pc("A", "B"), pc("B", "A"), couple("A", "B")], "A")).not.toThrow();
    });
    it("fires on a couple who share a parent, naming a step link as one cause", () => {
      const ps = [p("A", []), p("S", [], "Female"), p("P", [])];
      const w = find(ps, [pc("P", "A"), pc("P", "S"), couple("A", "S")], "A", "hasSpouseWhoIsSibling");
      expect(w).toHaveLength(1);
      expect(w[0].severity).toBe("contradiction");
      expect(w[0].message).toMatch(/step/i);
    });
    it("is silent when the shared parent is a step parent of one of them", () => {
      const ps = [p("A", []), p("S", [], "Female"), p("P", [])];
      expect(tags(ps, [pc("P", "A"), pc("P", "S", "Step"), couple("A", "S")], "A")).not.toContain("hasSpouseWhoIsSibling");
    });
  });

  describe("hasLateChristening18", () => {
    it("fires on a christening 20 years after the birth, and the birth checks stay silent", () => {
      const t = tags([p("A", [f("B", "Birth", "1 Jan 1800"), f("C", "Christening", "1 Jan 1820")])], [], "A");
      expect(t).toContain("hasLateChristening18");
      expect(t).not.toContain("hasEventBeforeBirth365_2");
    });
    it("is silent on a christening 8 years after the birth", () => {
      expect(tags([p("A", [f("B", "Birth", "1 Jan 1800"), f("C", "Christening", "1 Jan 1808")])], [], "A")).not.toContain("hasLateChristening18");
    });
  });

  describe("hasEventBeforeChristening365_3 after the late-christening fix", () => {
    it("is silent on Birth 1800, Residence 1804, Christening 1808", () => {
      const t = tags([p("A", [f("B", "Birth", "1800"), f("R", "Residence", "1804"), f("C", "Christening", "1808")])], [], "A");
      expect(t).not.toContain("hasEventBeforeChristening365_3");
    });
    it("is silent on an adult baptism: Birth 1800, Census 1810, Christening 1820", () => {
      const t = tags([p("A", [f("B", "Birth", "1800"), f("X", "Census", "1810"), f("C", "Christening", "1820")])], [], "A");
      expect(t).not.toContain("hasEventBeforeChristening365_3");
    });
    it("still fires with no Birth", () => {
      const t = tags([p("A", [f("R", "Residence", "1800"), f("C", "Christening", "1808")])], [], "A");
      expect(t).toContain("hasEventBeforeChristening365_3");
    });
  });

  describe("data-quality tags", () => {
    it("noGenderFound fires on a person with no sex, and is reported last", () => {
      const w = finalWarnings(new Mob({ persons: [p("A", [f("B", "Birth", "1800"), f("D", "Death", "1790")], null)] }, "A"));
      expect(w.map((x) => x.issueType)).toContain("noGenderFound");
      expect(w[w.length - 1].issueType).toBe("noGenderFound");
    });
    it("nonStandardDate fires on `dead` and `Spring 1790`, not on `abt 1868`", () => {
      const facts: F[] = [
        { id: "D1", type: "Death", date: "dead" },
        { id: "R1", type: "Residence", date: "Spring 1790" },
        { id: "R2", type: "Residence", date: "abt 1868" },
      ];
      const w = find([p("A", facts)], [], "A", "nonStandardDate");
      expect(w).toHaveLength(1);
      expect(w[0].facts?.map((x) => x.id).sort()).toEqual(["D1", "R1"]);
    });
    it("nonStandardPlace fires on `Springville` with no standard_place, not on a standardized one", () => {
      const facts: F[] = [
        { id: "R1", type: "Residence", place: "Springville" },
        { id: "R2", type: "Residence", place: "Ryegate", standard_place: "Ryegate, Caledonia, Vermont, United States" },
      ];
      const w = find([p("A", facts)], [], "A", "nonStandardPlace");
      expect(w).toHaveLength(1);
      expect(w[0].facts?.map((x) => x.id)).toEqual(["R1"]);
    });
  });
});

// ────────────────────────────────────────────────────────────────────
// hasInterleavedChildrenIgnoreSimilarSpouses (issue #4345)
// ────────────────────────────────────────────────────────────────────

describe("hasInterleavedChildrenIgnoreSimilarSpouses", () => {
  const TAG = "hasInterleavedChildrenIgnoreSimilarSpouses";
  type F = { id: string; type: string; date: string; standard_date: string };
  type R = NonNullable<SimplifiedGedcomX["relationships"]>;
  const birth = (id: string, date: string, type = "Birth"): F => ({ id, type, date, standard_date: date });
  const person = (
    id: string,
    given: string,
    surname: string,
    facts: F[] = [],
    gender: "Male" | "Female" = "Female",
  ): SimplifiedPerson => ({ id, gender, names: [{ id: `N${id}`, given, surname }], facts });
  const pc = (parent: string, child: string, subtype?: string) => ({
    id: `R${parent}${child}`,
    type: "ParentChild",
    parent,
    child,
    ...(subtype ? { subtype } : {}),
  });
  const couple = (a: string, b: string) => ({ id: `C${a}${b}`, type: "Couple", person1: a, person2: b });
  const run = (persons: SimplifiedPerson[], rels: R, anchor = "H", final = true) => {
    const mob = new Mob({ persons, relationships: rels }, anchor);
    return calculateWarnings(mob, mob, mob, final);
  };
  const hits = (persons: SimplifiedPerson[], rels: R, anchor = "H") =>
    run(persons, rels, anchor).filter((w) => w.issueType === TAG);

  // H married Agnes Brown (A) and Bertha Clark (B). Agnes's children are born
  // 1850 and 1860; Bertha's child X is born 1855, between them.
  const H = person("H", "Henry", "Ward", [birth("HB", "1820")], "Male");
  const A = person("A", "Agnes", "Brown");
  const B = person("B", "Bertha", "Clark");
  const kid = (id: string, given: string, date: string, type = "Birth") =>
    person(id, given, "Ward", [birth(`${id}B`, date, type)], "Male");
  const A1 = kid("A1", "Albert", "1850");
  const A2 = kid("A2", "Arthur", "1860");
  const X = kid("X", "Xavier", "1855");
  const both = (child: string, other: string) => [pc("H", child), pc(other, child)];
  const family = (xRels: R = both("X", "B"), x: SimplifiedPerson = X) => ({
    persons: [H, A, B, A1, A2, x],
    rels: [couple("H", "A"), couple("H", "B"), ...both("A1", "A"), ...both("A2", "A"), ...xRels] as R,
  });

  it("fires: A's children 1850 and 1860, B's child 1855", () => {
    const { persons, rels } = family();
    const w = hits(persons, rels);
    expect(w).toHaveLength(1);
    expect(w[0].severity).toBe("implausible");
    expect(w[0].scoreType).toBe("COHERENCE");
    expect(w[0].personId).toBe("H");
    expect(w[0].relatedPersonId).toBe("B");
    expect(w[0].facts?.map((f) => f.id).sort()).toEqual(["A1B", "A2B", "XB"]);
    for (const name of ["Agnes Brown", "Bertha Clark", "Albert Ward", "Arthur Ward", "Xavier Ward"]) {
      expect(w[0].message).toContain(name);
    }
    expect(w[0].message).toContain("one spouse recorded twice in a pair neither similar-spouse warning reports");
  });

  it("fires in merge mode too", () => {
    const { persons, rels } = family();
    expect(run(persons, rels, "H", false).map((w) => w.issueType)).toContain(TAG);
  });

  it("does not fire: B's child born 1855 under both A and B", () => {
    // Both link orders, so a child counted under whichever coparent comes
    // first, or last, fires in one of them.
    for (const xRels of [
      [pc("H", "X"), pc("A", "X"), pc("B", "X")],
      [pc("H", "X"), pc("B", "X"), pc("A", "X")],
    ]) {
      const { persons, rels } = family(xRels);
      expect(hits(persons, rels)).toEqual([]);
    }
  });

  it("does not fire: A and B similar-named (similarSpouses fires instead)", () => {
    const B2 = person("B", "Agnes", "Browne");
    const { rels } = family();
    const persons = [H, A, B2, A1, A2, X];
    const tags = run(persons, rels).map((w) => w.issueType);
    expect(tags).toContain("similarSpouses");
    expect(tags).not.toContain(TAG);
  });

  it("does not fire: B's child dated 1850 against A's 1850 and 1852", () => {
    const persons = [H, A, B, kid("A1", "Albert", "1850"), kid("A2", "Arthur", "1852"), kid("X", "Xavier", "1850")];
    const { rels } = family();
    expect(hits(persons, rels)).toEqual([]);
  });

  it("does not fire when the middle child's birth day is the eldest's or the youngest's", () => {
    const day = (d1: string, dx: string, d2: string) => [
      H, A, B, kid("A1", "Albert", d1), kid("A2", "Arthur", d2), kid("X", "Xavier", dx),
    ];
    const { rels } = family();
    expect(hits(day("3 Mar 1850", "3 Mar 1850", "1860"), rels)).toEqual([]);
    expect(hits(day("1850", "3 Mar 1860", "3 Mar 1860"), rels)).toEqual([]);
    expect(hits(day("3 Mar 1850", "4 Mar 1850", "1860"), rels)).toHaveLength(1);
  });

  it("fires on year-only dates when the middle year is strictly between: 1851 against 1850 and 1852", () => {
    const persons = [H, A, B, kid("A1", "Albert", "1850"), kid("A2", "Arthur", "1852"), kid("X", "Xavier", "1851")];
    const { rels } = family();
    expect(hits(persons, rels)).toHaveLength(1);
  });

  it("does not fire when an open-ended date could fall outside the span: Bef 1855", () => {
    const { persons, rels } = family(undefined, kid("X", "Xavier", "Bef 1855"));
    expect(hits(persons, rels)).toEqual([]);
  });

  it("does not fire: B's child is a Step link from B", () => {
    const { persons, rels } = family([pc("H", "X"), pc("B", "X", "Step")]);
    expect(hits(persons, rels)).toEqual([]);
  });

  it("does not fire: B's child is a Step link from the anchor", () => {
    const { persons, rels } = family([pc("H", "X", "Step"), pc("B", "X")]);
    expect(hits(persons, rels)).toEqual([]);
  });

  it("does not fire: a child with no second parent edge", () => {
    const { persons, rels } = family([pc("H", "X")]);
    expect(hits(persons, rels)).toEqual([]);
  });

  it("does not fire: the child's other parent is not a spouse of the anchor", () => {
    const C = person("C", "Clara", "Dunn");
    const { persons, rels } = family([pc("H", "X"), pc("C", "X")]);
    expect(hits([...persons, C], rels)).toEqual([]);
  });

  it("does not fire: the middle child has a christening and no Birth", () => {
    const { persons, rels } = family(undefined, kid("X", "Xavier", "1855", "Christening"));
    expect(hits(persons, rels)).toEqual([]);
  });

  it("emits one warning for a pair whose children interleave both ways", () => {
    const B2kid = kid("Y", "Yorick", "1865");
    const { persons, rels } = family();
    const w = hits([...persons, B2kid], [...rels, ...both("Y", "B")] as R);
    expect(w).toHaveLength(1);
    // X (1855) is the earliest child inside the other spouse's span.
    expect(w[0].relatedPersonId).toBe("B");
    expect(w[0].facts?.map((f) => f.id).sort()).toEqual(["A1B", "A2B", "XB"]);
  });

  it("emits one warning per interleaving spouse pair", () => {
    const D = person("D", "Dorothy", "Evans");
    const Z = kid("Z", "Zachary", "1857");
    const { persons, rels } = family();
    const w = hits([...persons, D, Z], [...rels, couple("H", "D"), ...both("Z", "D")] as R);
    expect(w.map((x) => x.relatedPersonId).sort()).toEqual(["B", "D"]);
  });

  it("cites one Birth fact per child: the first dated one", () => {
    const x2 = person("X", "Xavier", "Ward", [birth("XB", "1855"), birth("XB2", "1856")], "Male");
    const { persons, rels } = family(undefined, x2);
    const w = hits(persons, rels);
    expect(w).toHaveLength(1);
    expect(w[0].facts?.map((f) => f.id).sort()).toEqual(["A1B", "A2B", "XB"]);
  });

  it("names the nearest siblings on both sides of the middle child", () => {
    const before1853 = kid("AM", "Alfred", "1853");
    const after1857 = kid("AN", "Alan", "1857");
    const { persons, rels } = family();
    const w = hits([...persons, before1853, after1857], [...rels, ...both("AM", "A"), ...both("AN", "A")] as R);
    expect(w).toHaveLength(1);
    expect(w[0].facts?.map((f) => f.id).sort()).toEqual(["AMB", "ANB", "XB"]);
    expect(w[0].message).toContain("Alfred Ward");
    expect(w[0].message).toContain("Alan Ward");
    expect(w[0].message).not.toContain("Albert Ward");
    expect(w[0].message).not.toContain("Arthur Ward");
  });

  it("breaks ties by id, whatever the order the children are linked in", () => {
    // Two inside children born on the same day, and two earlier and two later
    // siblings each born on the same day: the lower id is cited either way round.
    const persons = [
      H, A, B,
      kid("A1", "Albert", "3 Mar 1850"), kid("A1b", "Abner", "3 Mar 1850"),
      kid("A2", "Arthur", "9 Sep 1860"), kid("A2b", "Abel", "9 Sep 1860"),
      kid("X", "Xavier", "1 Jul 1855"), kid("Xa", "Xenos", "1 Jul 1855"),
    ];
    const couples = [couple("H", "A"), couple("H", "B")];
    const forward = [
      ...both("A1", "A"), ...both("A1b", "A"), ...both("A2", "A"), ...both("A2b", "A"), ...both("X", "B"), ...both("Xa", "B"),
    ];
    const backward = [
      ...both("Xa", "B"), ...both("X", "B"), ...both("A2b", "A"), ...both("A2", "A"), ...both("A1b", "A"), ...both("A1", "A"),
    ];
    for (const kids of [forward, backward]) {
      const w = hits(persons, [...couples, ...kids] as R);
      expect(w).toHaveLength(1);
      expect(w[0].facts?.map((f) => f.id).sort()).toEqual(["A1B", "A2B", "XB"]);
    }
  });

  it("chooses the inside child by the start of its birth range, not the end", () => {
    // X2 may have been born from 1852, X1 only in 1855, so X2 is born first even
    // though its range ends later and its id sorts after X1's.
    const persons = [H, A, B, A1, A2, kid("X2", "Xerxes", "Bet 1852 and 1858"), kid("X1", "Xavier", "1855")];
    const base = [couple("H", "A"), couple("H", "B"), ...both("A1", "A"), ...both("A2", "A")];
    for (const xs of [[...both("X1", "B"), ...both("X2", "B")], [...both("X2", "B"), ...both("X1", "B")]]) {
      const w = hits(persons, [...base, ...xs] as R);
      expect(w).toHaveLength(1);
      expect(w[0].facts?.map((f) => f.id).sort()).toEqual(["A1B", "A2B", "X2B"]);
    }
  });

  it("reads a sibling's nearness from the end of its birth before x and the start of its birth after x", () => {
    // Before x (1855): "Bet 1840 and 1852" ends after an exact 1851, so it is nearer.
    // After x: "Bet 1858 and 1870" begins before an exact 1859, so it is nearer.
    const persons = [
      H, A, B, X,
      kid("A1", "Albert", "Bet 1840 and 1852"), kid("A3", "Amos", "1851"),
      kid("A2", "Arthur", "Bet 1858 and 1870"), kid("A4", "Abel", "1859"),
    ];
    const rels = [
      couple("H", "A"), couple("H", "B"),
      ...both("A1", "A"), ...both("A3", "A"), ...both("A2", "A"), ...both("A4", "A"), ...both("X", "B"),
    ] as R;
    const w = hits(persons, rels);
    expect(w).toHaveLength(1);
    expect(w[0].facts?.map((f) => f.id).sort()).toEqual(["A1B", "A2B", "XB"]);
  });

  it("reports the direction whose inside child is born first, whichever Couple edge comes first", () => {
    // A's children 1850 and 1860 span B's 1855; B's 1855 and 1865 span A's 1860.
    // B's 1855 child is born first, so B is the related spouse either way round.
    const Y = kid("Y", "Yorick", "1865");
    const { persons } = family();
    const kids = [...both("A1", "A"), ...both("A2", "A"), ...both("X", "B"), ...both("Y", "B")];
    for (const couples of [[couple("H", "A"), couple("H", "B")], [couple("H", "B"), couple("H", "A")]]) {
      const w = hits([...persons, Y], [...couples, ...kids] as R);
      expect(w).toHaveLength(1);
      expect(w[0].relatedPersonId).toBe("B");
    }
  });

  it("does not fire on a similar-named pair with conflicting dates (similarSpousesConflictingDates fires instead)", () => {
    const A0 = person("A", "Agnes", "Brown", [birth("AB0", "1820")]);
    const B0 = person("B", "Agnes", "Browne", [birth("BB0", "1840")]);
    const { rels } = family();
    const tags = run([H, A0, B0, A1, A2, X], rels).map((w) => w.issueType);
    expect(tags).toContain("similarSpousesConflictingDates");
    expect(tags).not.toContain(TAG);
  });

  it("fires when the inner spouse's Couple edge comes first", () => {
    const { persons } = family();
    const rels = [couple("H", "B"), couple("H", "A"), ...both("A1", "A"), ...both("A2", "A"), ...both("X", "B")] as R;
    const w = hits(persons, rels);
    expect(w).toHaveLength(1);
    expect(w[0].relatedPersonId).toBe("B");
  });

  it("cites the earliest-born child inside the span", () => {
    const Y = kid("Y", "Yorick", "1853");
    const { persons, rels } = family();
    const w = hits([...persons, Y], [...rels, ...both("Y", "B")] as R);
    expect(w).toHaveLength(1);
    expect(w[0].facts?.map((f) => f.id).sort()).toEqual(["A1B", "A2B", "YB"]);
  });

  it("does not fire when any reading of a child's Births leaves the span: every Birth fact and range bound counts", () => {
    const { rels } = family();
    const run3 = (a1: SimplifiedPerson, x: SimplifiedPerson, a2: SimplifiedPerson) => hits([H, A, B, a1, a2, x], rels);
    const two = (id: string, given: string, d1: string, d2: string) =>
      person(id, given, "Ward", [birth(`${id}B`, d1), birth(`${id}B2`, d2)], "Male");
    // The middle child's second Birth, 1870, falls after the youngest.
    expect(run3(A1, two("X", "Xavier", "1855", "1870"), A2)).toEqual([]);
    // The eldest's second Birth, 1858, falls after the middle child.
    expect(run3(two("A1", "Albert", "1850", "1858"), X, A2)).toEqual([]);
    // A range on the eldest or the youngest that reaches the middle child.
    expect(run3(kid("A1", "Albert", "Bet 1850 and 1856"), X, A2)).toEqual([]);
    expect(run3(A1, X, kid("A2", "Arthur", "Bet 1854 and 1860"))).toEqual([]);
    // The same shapes clear of the middle child still fire.
    expect(run3(kid("A1", "Albert", "Bet 1848 and 1850"), X, kid("A2", "Arthur", "Bet 1860 and 1862"))).toHaveLength(1);
  });

  it("does not fire on a similar-named pair listed with the higher id first", () => {
    const B2 = person("B", "Agnes", "Browne");
    const rels = [couple("H", "B"), couple("H", "A"), ...both("A1", "A"), ...both("A2", "A"), ...both("X", "B")] as R;
    const tags = run([H, A, B2, A1, A2, X], rels).map((w) => w.issueType);
    expect(tags).toContain("similarSpouses");
    expect(tags).not.toContain(TAG);
  });

  it("fires on a second similar-named pair, which neither similar-spouse tag reports", () => {
    const B2 = person("B", "Agnes", "Browne");
    const C = person("C", "Clara", "Dunn");
    const D = person("D", "Clara", "Dunne");
    const C1 = kid("C1", "Cecil", "1850");
    const C2 = kid("C2", "Cyril", "1860");
    const DX = kid("DX", "Dexter", "1855");
    const rels = [
      couple("H", "A"), couple("H", "B"), couple("H", "C"), couple("H", "D"),
      ...both("C1", "C"), ...both("C2", "C"), ...both("DX", "D"),
    ] as R;
    const all = run([H, A, B2, C, D, C1, C2, DX], rels);
    expect(all.filter((w) => w.issueType === "similarSpouses")).toHaveLength(1);
    const w = all.filter((x) => x.issueType === TAG);
    expect(w).toHaveLength(1);
    expect(w[0].relatedPersonId).toBe("D");
  });

  it("does not fire on a later similar-named pair of the other kind, which the other similar-spouse tag reports", () => {
    const B2 = person("B", "Agnes", "Browne");
    const C = person("C", "Clara", "Dunn", [birth("CB0", "1820")]);
    const D = person("D", "Clara", "Dunne", [birth("DB0", "1840")]);
    const C1 = kid("C1", "Cecil", "1850");
    const C2 = kid("C2", "Cyril", "1860");
    const DX = kid("DX", "Dexter", "1855");
    const rels = [
      couple("H", "A"), couple("H", "B"), couple("H", "C"), couple("H", "D"),
      ...both("C1", "C"), ...both("C2", "C"), ...both("DX", "D"),
    ] as R;
    const tags = run([H, A, B2, C, D, C1, C2, DX], rels).map((w) => w.issueType);
    expect(tags.filter((t) => t === "similarSpouses")).toHaveLength(1);
    expect(tags.filter((t) => t === "similarSpousesConflictingDates")).toHaveLength(1);
    expect(tags).not.toContain(TAG);
  });

  it("fires when both wives carry the anchor's surname", () => {
    const Aw = person("A", "Agnes", "Ward");
    const Bw = person("B", "Bertha", "Ward");
    const { rels } = family();
    expect(hits([H, Aw, Bw, A1, A2, X], rels)).toHaveLength(1);
  });
});

describe("set-aside parents are not counted (Decision 26)", () => {
  const tree = {
    persons: [
      { id: "I1", gender: "Male", names: [{ id: "N1", given: "Patrick", surname: "Flynn" }] },
      { id: "I2", gender: "Male", names: [{ id: "N2", given: "Thomas", surname: "Flynn" }] },
      { id: "I3", gender: "Male", names: [{ id: "N3", given: "John", surname: "Flynn" }] },
    ],
    relationships: [
      { id: "R1", type: "ParentChild", parent: "I2", child: "I1" },
      { id: "R2", type: "ParentChild", parent: "I3", child: "I1" },
    ],
  } as any;
  const tags = (mob: Mob) => calculateWarnings(mob, mob, mob, true).map((w) => w.issueType);

  it("a second father that reads set aside raises no tooManyFathers2", () => {
    expect(tags(new Mob(tree, "I1"))).toContain("tooManyFathers2");
    expect(tags(new Mob(tree, "I1", { setAsideParentIds: ["I2"] }))).not.toContain("tooManyFathers2");
  });

  it("skips a set-aside mother, and a set-aside parent in the three-parent count", () => {
    const withMothers = {
      persons: [...tree.persons.slice(0, 1),
        { id: "I4", gender: "Female", names: [{ id: "N4", given: "Mary", surname: "Flynn" }] },
        { id: "I5", gender: "Female", names: [{ id: "N5", given: "Ann", surname: "Flynn" }] }],
      relationships: [{ id: "R3", type: "ParentChild", parent: "I4", child: "I1" },
        { id: "R4", type: "ParentChild", parent: "I5", child: "I1" }],
    } as any;
    expect(tags(new Mob(withMothers, "I1"))).toContain("tooManyMothers2");
    expect(tags(new Mob(withMothers, "I1", { setAsideParentIds: ["I5"] }))).not.toContain("tooManyMothers2");

    const threeParents = {
      persons: [...tree.persons, { id: "I6", names: [{ id: "N6", given: "Pat", surname: "Flynn" }] }],
      relationships: [...tree.relationships, { id: "R5", type: "ParentChild", parent: "I6", child: "I1" }],
    } as any;
    expect(tags(new Mob(threeParents, "I1"))).toContain("tooManyParents3");
    expect(tags(new Mob(threeParents, "I1", { setAsideParentIds: ["I2"] }))).not.toContain("tooManyParents3");
  });
});

// ────────────────────────────────────────────────────────────────────
// Issue #4937: a christening that follows a person's dated Birth is not read
// as the birth wherever a check takes a child's (or a compared person's)
// LATEST birth. Decided per person: with no dated Birth the christening still
// stands in for it. The earliest side keeps Java's read.
// ────────────────────────────────────────────────────────────────────

describe("a late christening is not read as the birth on the latest side (#4937)", () => {
  type Fact = NonNullable<SimplifiedPerson["facts"]>[number];
  type Kid = { id: string; given: string; gender?: "Male" | "Female"; facts: Fact[] };

  const dated = (id: string, type: string, date: string): Fact => ({ id, type, date, standard_date: date });
  const issueTypes = (mob: Mob) => finalWarnings(mob).map((w) => w.issueType);
  const warning = (mob: Mob, tag: string) => finalWarnings(mob).find((w) => w.issueType === tag);

  function family(
    parent: { gender: "Male" | "Female"; facts?: Fact[] },
    kids: Kid[],
  ): Mob {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: parent.gender, names: [{ id: "NP", given: "Parent", surname: "Hoyt" }], facts: parent.facts ?? [] },
        ...kids.map((k) => ({
          id: k.id,
          gender: k.gender ?? "Male",
          names: [{ id: `N${k.id}`, given: k.given, surname: "Hoyt" }],
          facts: k.facts,
        })),
      ],
      relationships: kids.map((k, i) => ({ id: `R${i + 1}`, type: "ParentChild", parent: "P", child: k.id })),
    };
    return new Mob(tree, "P");
  }

  // The tester's family (alpha feedback #4878): a child born 1806, and Timothy,
  // born 4 March 1818 and baptised 6 June 1850.
  const lucy: Kid = { id: "C1", given: "Lucy", gender: "Female", facts: [dated("F23", "Birth", "22 Aug 1806")] };
  const timothy: Kid = {
    id: "C2",
    given: "Timothy",
    facts: [dated("F138", "Birth", "4 Mar 1818"), dated("F141", "Baptism", "6 Jun 1850")],
  };
  const timothyBaptismOnly: Kid = { id: "C2", given: "Timothy", facts: [dated("F141", "Baptism", "6 Jun 1850")] };
  const timothyUndatedBirth: Kid = {
    id: "C2",
    given: "Timothy",
    facts: [{ id: "F138", type: "Birth" }, dated("F141", "Baptism", "6 Jun 1850")],
  };

  it("raises no childBirthRange40 on the tester's family: 1806 to the 1818 Birth is 12 years", () => {
    const mob = family({ gender: "Male" }, [lucy, timothy]);
    expect(childBirthLikeRange(mob, 40)).toBe(false);
    expect(issueTypes(mob)).not.toContain("childBirthRange40");
  });

  it("still reads the baptism of a child with no Birth, and cites it", () => {
    const mob = family({ gender: "Male" }, [lucy, timothyBaptismOnly]);
    expect(childBirthLikeRange(mob, 40)).toBe(true);
    expect(warning(mob, "childBirthRange40")?.facts?.map((f) => f.id)).toEqual(
      expect.arrayContaining(["F23", "F141"]),
    );
  });

  it("still reads the baptism of a child whose Birth has no date", () => {
    const mob = family({ gender: "Male" }, [lucy, timothyUndatedBirth]);
    expect(childBirthLikeRange(mob, 40)).toBe(true);
    expect(issueTypes(mob)).toContain("childBirthRange40");
  });

  it("raises no latestChildBirthToBirth75 for a father born 1775; the baptism-only child still does", () => {
    const father = { gender: "Male" as const, facts: [dated("FP", "Birth", "1775")] };
    expect(issueTypes(family(father, [lucy, timothy]))).not.toContain("latestChildBirthToBirth75");
    expect(issueTypes(family(father, [lucy, timothyBaptismOnly]))).toContain("latestChildBirthToBirth75");
  });

  it("raises no latestChildBirthToBirth80 for a father born 1765; the baptism-only child still does", () => {
    const father = { gender: "Male" as const, facts: [dated("FP", "Birth", "1765")] };
    expect(latestChildBirthToBirth(family(father, [lucy, timothy]), 80)).toBe(false);
    expect(issueTypes(family(father, [lucy, timothy]))).not.toContain("latestChildBirthToBirth80");
    expect(issueTypes(family(father, [lucy, timothyBaptismOnly]))).toContain("latestChildBirthToBirth80");
  });

  it("raises no latestChildBirthToBirthFemale45 for a mother born 1785; the baptism-only child still does", () => {
    const mother = { gender: "Female" as const, facts: [dated("FP", "Birth", "1785")] };
    expect(issueTypes(family(mother, [lucy, timothy]))).not.toContain("latestChildBirthToBirthFemale45");
    expect(issueTypes(family(mother, [lucy, timothyBaptismOnly]))).toContain("latestChildBirthToBirthFemale45");
  });

  it("raises no latestChildBirthToMarriage35 for a marriage in 1810; the baptism-only child still does", () => {
    // On the parent's own facts: the predicate reads the anchor's facts, not
    // the Couple edge.
    const parent = { gender: "Female" as const, facts: [dated("FM", "Marriage", "1810")] };
    expect(latestChildBirthToMarriage(family(parent, [lucy, timothy]), 35)).toBe(false);
    expect(issueTypes(family(parent, [lucy, timothy]))).not.toContain("latestChildBirthToMarriage35");
    expect(issueTypes(family(parent, [lucy, timothyBaptismOnly]))).toContain("latestChildBirthToMarriage35");
  });

  it("names and cites the child that tripped childBirthRange40, not a sibling baptised later", () => {
    const mob = family({ gender: "Male" }, [
      { id: "C1", given: "Lucy", gender: "Female", facts: [dated("F1", "Birth", "1800")] },
      { id: "C2", given: "Timothy", facts: [dated("F2", "Birth", "1818"), dated("F3", "Baptism", "1850")] },
      { id: "C3", given: "Rachel", gender: "Female", facts: [dated("F4", "Birth", "1841")] },
    ]);
    const ids = warning(mob, "childBirthRange40")?.facts?.map((f) => f.id) ?? [];
    expect(ids).toEqual(expect.arrayContaining(["F1", "F4"]));
    expect(ids).not.toContain("F3");
  });

  it("names the child that tripped latestChildBirthToBirthFemale45, not a sibling baptised later", () => {
    const mother = { gender: "Female" as const, facts: [dated("FP", "Birth", "1800")] };
    const w = warning(
      family(mother, [
        { id: "C1", given: "Lucy", gender: "Female", facts: [dated("F1", "Birth", "1822")] },
        { id: "C2", given: "Timothy", facts: [dated("F2", "Birth", "1825"), dated("F3", "Baptism", "1850")] },
        { id: "C3", given: "Rachel", gender: "Female", facts: [dated("F4", "Birth", "1846")] },
      ]),
      "latestChildBirthToBirthFemale45",
    );
    expect(w?.relatedPersonId).toBe("C3");
  });

  it("skips a child born before the marriage and baptised after it, in childMarriageToMarriage15", () => {
    // Born ten years before the parent's 1810 marriage, so from a prior union:
    // the 1812 baptism does not bring the child back in.
    const parent = { gender: "Male" as const, facts: [dated("FM", "Marriage", "1810")] };
    const born1800: Kid = {
      id: "C1",
      given: "Lucy",
      gender: "Female",
      facts: [dated("F1", "Birth", "1800"), dated("F2", "Baptism", "1812"), dated("F3", "Marriage", "1820")],
    };
    const baptismOnly: Kid = {
      id: "C1",
      given: "Lucy",
      gender: "Female",
      facts: [dated("F2", "Baptism", "1812"), dated("F3", "Marriage", "1820")],
    };
    expect(childMarriageToMarriage(family(parent, [born1800]), 15)).toBe(false);
    expect(issueTypes(family(parent, [born1800]))).not.toContain("childMarriageToMarriage15");
    expect(childMarriageToMarriage(family(parent, [baptismOnly]), 15)).toBe(true);
  });

  it("keeps the earliest side: a christening dated before its child's Birth still opens the span", () => {
    // 1816 to 1869 is 53 years. Read without the christening, the earliest
    // birth would be the sibling's 1840 and the span 29.
    const mob = family({ gender: "Male" }, [
      { id: "C1", given: "Patrick", facts: [dated("F1", "Christening", "10 May 1816"), dated("F2", "Birth", "1 May 1869")] },
      { id: "C2", given: "Bridget", gender: "Female", facts: [dated("F3", "Birth", "1840")] },
    ]);
    expect(childBirthLikeRange(mob, 40)).toBe(true);
    expect(issueTypes(mob)).toContain("childBirthRange40");
  });

  it("raises no femaleRelativesLatestChildBirthToBirth45 on a child whose mother has the tester's family", () => {
    function anchoredOnLucy(second: Kid): Mob {
      const tree: SimplifiedGedcomX = {
        persons: [
          { id: "M", gender: "Female", names: [{ id: "NM", given: "Mother", surname: "Hoyt" }], facts: [dated("FM", "Birth", "1785")] },
          { id: lucy.id, gender: "Female", names: [{ id: "NC1", given: "Lucy", surname: "Hoyt" }], facts: lucy.facts },
          { id: second.id, gender: "Male", names: [{ id: "NC2", given: second.given, surname: "Hoyt" }], facts: second.facts },
        ],
        relationships: [
          { id: "R1", type: "ParentChild", parent: "M", child: lucy.id },
          { id: "R2", type: "ParentChild", parent: "M", child: second.id },
        ],
      };
      return new Mob(tree, lucy.id);
    }
    expect(issueTypes(anchoredOnLucy(timothy))).not.toContain("femaleRelativesLatestChildBirthToBirth45");
    expect(issueTypes(anchoredOnLucy(timothyBaptismOnly))).toContain("femaleRelativesLatestChildBirthToBirth45");
  });

  it("does not call two children one person when the first one's baptism follows his Birth", () => {
    const mob = family({ gender: "Male" }, [
      { id: "C1", given: "John", facts: [dated("F1", "Birth", "4 Mar 1818"), dated("F2", "Baptism", "6 Jun 1850")] },
      { id: "C2", given: "John Henry", facts: [dated("F3", "Birth", "1830")] },
    ]);
    expect(issueTypes(mob)).not.toContain("similarChildren");
  });

  it("still calls a child and a duplicate entered from his baptism alone one person", () => {
    // The duplicate has only the 1850 christening. Set aside on one record and
    // read on the other, the same baptism would make them look like two people.
    const mob = family({ gender: "Male" }, [
      { id: "C1", given: "John", facts: [dated("F1", "Birth", "4 Mar 1818"), dated("F2", "Christening", "6 Jun 1850")] },
      { id: "C2", given: "John", facts: [dated("F3", "Christening", "6 Jun 1850")] },
    ]);
    expect(issueTypes(mob)).toContain("similarChildren");
  });

  it("keeps the baptism of a child whose Birth is open-ended, as its only latest bound", () => {
    // Born after 1800 and baptised 1850: the birth may be as late as 1850.
    const mob = family({ gender: "Male" }, [
      lucy,
      { id: "C2", given: "Timothy", facts: [dated("F138", "Birth", "Aft 1800"), dated("F141", "Baptism", "6 Jun 1850")] },
    ]);
    expect(childBirthLikeRange(mob, 40)).toBe(true);
  });

  it("gives two similarly named children the same verdict with or without the first one's late baptism", () => {
    // John died 1880, so he was alive when John Henry was born in 1830
    // (hasOverlappingDates) — once his birth is read as 1818, not 1850.
    const similarTags = (johnFacts: Fact[]) =>
      issueTypes(
        family({ gender: "Male" }, [
          { id: "C1", given: "John", facts: johnFacts },
          { id: "C2", given: "John Henry", facts: [dated("F3", "Birth", "1830")] },
        ]),
      ).filter((t) => t.startsWith("similarChildren"));
    const born = dated("F1", "Birth", "4 Mar 1818");
    const died = dated("F4", "Death", "1880");
    const withBaptism = similarTags([born, dated("F2", "Baptism", "6 Jun 1850"), died]);
    expect(withBaptism).toEqual(similarTags([born, died]));
    expect(withBaptism).toContain("similarChildrenConflictingDates");
  });

  it("reads two similarly named wives born 15 years apart as conflicting, though one was baptised as an adult", () => {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "H", gender: "Male", names: [{ id: "NH", given: "Ezra", surname: "Jones" }] },
        {
          id: "W1",
          gender: "Female",
          names: [{ id: "NW1", given: "Mary", surname: "Smith" }],
          facts: [dated("F1", "Birth", "1800"), dated("F2", "Baptism", "1830")],
        },
        { id: "W2", gender: "Female", names: [{ id: "NW2", given: "Mary", surname: "Smith" }], facts: [dated("F3", "Birth", "1815")] },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "H", person2: "W1" },
        { id: "R2", type: "Couple", person1: "H", person2: "W2" },
      ],
    };
    const tags = issueTypes(new Mob(tree, "H"));
    expect(tags).not.toContain("similarSpouses");
    expect(tags).toContain("similarSpousesConflictingDates");
  });

  // ── what a latest-birth warning names and cites ──
  // Every tag that reads a child's latest birth, in the mode it runs in. `self`
  // anchors on the parent; `relative` anchors on the eldest child, so the parent
  // reaches the warning through the relatives forms.
  type Row = {
    tag: string;
    anchor: "self" | "relative";
    merge?: boolean;
    gender: "Male" | "Female";
    cite: Fact[];
    name: Fact[];
    eldest: { cite: string; name: string };
  };
  const ROWS: Row[] = [
    { tag: "childBirthRange40", anchor: "self", gender: "Male", cite: [], name: [], eldest: { cite: "1800", name: "1800" } },
    { tag: "relativesChildBirthRange40", anchor: "relative", merge: true, gender: "Male", cite: [], name: [], eldest: { cite: "1800", name: "1800" } },
    { tag: "latestChildBirthToBirth80", anchor: "self", gender: "Male", cite: [dated("FP", "Birth", "1765")], name: [dated("FP", "Birth", "1760")], eldest: { cite: "1800", name: "1800" } },
    { tag: "relativesLatestChildBirthToBirth80", anchor: "relative", gender: "Male", cite: [dated("FP", "Birth", "1765")], name: [dated("FP", "Birth", "1760")], eldest: { cite: "1800", name: "1800" } },
    { tag: "latestChildBirthToBirth75", anchor: "self", gender: "Male", cite: [dated("FP", "Birth", "1770")], name: [dated("FP", "Birth", "1765")], eldest: { cite: "1800", name: "1800" } },
    { tag: "latestChildBirthToBirthFemale45", anchor: "self", gender: "Female", cite: [dated("FP", "Birth", "1800")], name: [dated("FP", "Birth", "1795")], eldest: { cite: "1820", name: "1815" } },
    { tag: "femaleRelativesLatestChildBirthToBirth45", anchor: "relative", gender: "Female", cite: [dated("FP", "Birth", "1800")], name: [dated("FP", "Birth", "1795")], eldest: { cite: "1820", name: "1815" } },
    { tag: "latestChildBirthToMarriage35", anchor: "self", gender: "Male", cite: [dated("FP", "Marriage", "1810")], name: [dated("FP", "Marriage", "1805")], eldest: { cite: "1812", name: "1807" } },
    { tag: "relativesLatestChildBirthToMarriage35", anchor: "relative", gender: "Male", cite: [dated("FP", "Marriage", "1810")], name: [dated("FP", "Marriage", "1805")], eldest: { cite: "1812", name: "1807" } },
  ];

  function anchored(row: Row, parentFacts: Fact[], kids: Kid[]): Mob {
    const tree: SimplifiedGedcomX = {
      persons: [
        { id: "P", gender: row.gender, names: [{ id: "NP", given: "Parent", surname: "Hoyt" }], facts: parentFacts },
        ...kids.map((k) => ({ id: k.id, gender: k.gender ?? "Male", names: [{ id: `N${k.id}`, given: k.given, surname: "Hoyt" }], facts: k.facts })),
      ],
      relationships: kids.map((k, i) => ({ id: `R${i + 1}`, type: "ParentChild", parent: "P", child: k.id })),
    };
    return new Mob(tree, row.anchor === "self" ? "P" : "C1");
  }

  function tagged(row: Row, mob: Mob) {
    const all = row.merge ? nonFinalWarnings(mob) : finalWarnings(mob);
    return all.find((w) => w.issueType === row.tag);
  }

  it.each(ROWS)("$tag cites the latest child's Birth, not the baptism the check set aside", (row) => {
    const w = tagged(row, anchored(row, row.cite, [
      { id: "C1", given: "Lucy", gender: "Female", facts: [dated("FB1", "Birth", row.eldest.cite)] },
      { id: "C2", given: "Timothy", facts: [dated("FB2", "Birth", "1845"), dated("FBAP", "Baptism", "1850")] },
    ]));
    expect(w, `${row.tag} did not fire`).toBeDefined();
    const ids = (w!.facts ?? []).map((f) => f.id);
    expect(ids).toContain("FB2");
    expect(ids).not.toContain("FBAP");
  });

  it.each(ROWS)("$tag names the child that tripped it, not a sibling baptised later", (row) => {
    const w = tagged(row, anchored(row, row.name, [
      { id: "C1", given: "Lucy", gender: "Female", facts: [dated("FB1", "Birth", row.eldest.name)] },
      { id: "C2", given: "Timothy", facts: [dated("FB2", "Birth", "1818"), dated("FBAP", "Baptism", "1850")] },
      { id: "C3", given: "Rachel", gender: "Female", facts: [dated("FB3", "Birth", "1841")] },
    ]));
    expect(w, `${row.tag} did not fire`).toBeDefined();
    const ids = (w!.facts ?? []).map((f) => f.id);
    expect(ids).toContain("FB3");
    expect(ids).not.toContain("FBAP");
    expect(ids).not.toContain("FB2");
    if (row.anchor === "self" && row.tag !== "childBirthRange40") expect(w!.relatedPersonId).toBe("C3");
  });

  it("childMarriageToMarriage15 names the child that tripped it, not one its check skipped", () => {
    // Anna was born before the 1810 marriage and baptised after it, so the check
    // leaves her out; Bert, married 14 years after the parent, trips it.
    const kids: Kid[] = [
      { id: "C1", given: "Anna", gender: "Female", facts: [dated("A1", "Birth", "1800"), dated("A2", "Baptism", "1812"), dated("A3", "Marriage", "1820")] },
      { id: "C2", given: "Bert", facts: [dated("B1", "Birth", "1812"), dated("B3", "Marriage", "1824")] },
    ];
    const parent = { gender: "Male" as const, facts: [dated("FM", "Marriage", "1810")] };
    const w = warning(family(parent, kids), "childMarriageToMarriage15");
    expect(w?.relatedPersonId).toBe("C2");
    const ids = (w?.facts ?? []).map((f) => f.id);
    expect(ids).toContain("B3");
    expect(ids).not.toContain("A3");
  });

  it("childMarriageToMarriage15 still names the earlier-married of two children that trip it", () => {
    const kids: Kid[] = [
      { id: "C1", given: "Anna", gender: "Female", facts: [dated("A1", "Birth", "1811"), dated("A3", "Marriage", "1823")] },
      { id: "C2", given: "Bert", facts: [dated("B1", "Birth", "1812"), dated("B3", "Marriage", "1821")] },
    ];
    const parent = { gender: "Male" as const, facts: [dated("FM", "Marriage", "1810")] };
    expect(warning(family(parent, kids), "childMarriageToMarriage15")?.relatedPersonId).toBe("C2");
  });

  it.each([
    ["a Birth of 1850", [dated("F3", "Birth", "1850")]],
    ["a Birth of Abt 1850", [dated("F3", "Birth", "Abt 1850")]],
    ["a Birth of 1850 and the same christening", [dated("F3", "Birth", "1850"), dated("F4", "Christening", "6 Jun 1850")]],
    ["a Birth of Bef 6 Jun 1850", [dated("F3", "Birth", "Bef 6 Jun 1850")]],
    ["a Birth of Bef 1850", [dated("F3", "Birth", "Bef 1850")]],
    ["a Birth of Bef 6 Jun 1850 and the same christening", [dated("F3", "Birth", "Bef 6 Jun 1850"), dated("F4", "Christening", "6 Jun 1850")]],
    ["a Birth of Bef 1850 and the same christening", [dated("F3", "Birth", "Bef 1850"), dated("F4", "Christening", "6 Jun 1850")]],
  ])("still calls a duplicate built from the elder John's baptism one person, with %s", (_label, dupFacts) => {
    const mob = family({ gender: "Male" }, [
      { id: "C1", given: "John", facts: [dated("F1", "Birth", "4 Mar 1818"), dated("F2", "Baptism", "6 Jun 1850")] },
      { id: "C2", given: "John", facts: dupFacts as Fact[] },
    ]);
    expect(issueTypes(mob)).toContain("similarChildren");
  });

  it("still calls a John born 1850 one person with an elder John baptised Bef 1850", () => {
    const mob = family({ gender: "Male" }, [
      { id: "C1", given: "John", facts: [dated("F1", "Birth", "4 Mar 1818"), dated("F2", "Baptism", "Bef 1850")] },
      { id: "C2", given: "John", facts: [dated("F3", "Birth", "1850")] },
    ]);
    expect(issueTypes(mob)).toContain("similarChildren");
  });

  it.each(["1740", "Bef 1740", "Bef 20 Feb 1740"])(
    "reads a duplicate's Birth of %s as the Old Style year of the elder John's 20 Feb 1741 baptism, open-ended or not",
    (dupBirth) => {
      const mob = family({ gender: "Male" }, [
        { id: "C1", given: "John", facts: [dated("F1", "Birth", "4 Mar 1718"), dated("F2", "Baptism", "20 Feb 1741")] },
        { id: "C2", given: "John", facts: [dated("F3", "Birth", dupBirth)] },
      ]);
      expect(issueTypes(mob)).toContain("similarChildren");
    },
  );

  it("does not call a John born before 1851 a copy of the elder John's 1850 baptism", () => {
    // `Bef 1851` names 1851, a later year than the 6 Jun 1850 baptism.
    const mob = family({ gender: "Male" }, [
      { id: "C1", given: "John", facts: [dated("F1", "Birth", "4 Mar 1818"), dated("F2", "Baptism", "6 Jun 1850")] },
      { id: "C2", given: "John", facts: [dated("F3", "Birth", "Bef 1851")] },
    ]);
    expect(issueTypes(mob)).not.toContain("similarChildren");
  });

  it.each([
    ["Bef 1850", [dated("F2", "Baptism", "Bef 1850")], [dated("F3", "Birth", "1830")]],
    ["Aft 1825", [dated("F2", "Baptism", "Aft 1825")], [dated("F3", "Birth", "1830")]],
    ["a brother with a second, open-ended Birth", [dated("F2", "Baptism", "6 Jun 1850")], [dated("F3", "Birth", "1830"), dated("F4", "Birth", "Bef 1855")]],
  ])("does not call two brothers one person when a date is open-ended: %s", (_label, elderExtra, youngerFacts) => {
    // An open-ended date is compared by the date it names (1850, 1825, 1855),
    // and none of these meets the other brother's date.
    const mob = family({ gender: "Male" }, [
      { id: "C1", given: "John", facts: [dated("F1", "Birth", "4 Mar 1818"), ...(elderExtra as Fact[])] },
      { id: "C2", given: "John Henry", facts: youngerFacts as Fact[] },
    ]);
    expect(issueTypes(mob)).not.toContain("similarChildren");
  });
});
