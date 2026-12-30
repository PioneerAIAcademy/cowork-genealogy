import { describe, expect, it } from "vitest";
import { allToolSchemas } from "../../src/tool-schemas.js";

/**
 * Keeps the `*Exact` qualifier family from drifting back into paragraphs.
 *
 * The family had grown to the point where `record_search` shipped about 15,500
 * characters of description — roughly four times `person_search`'s — with six
 * `*Exact` toggles over the then-ceiling of 240 characters, and one at 475. The
 * corpus says the family is barely used: across every committed run log only four
 * of the 43 toggles have EVER appeared in a call.
 *
 * **The justification is clarity. The token count is a side effect, and it is now
 * an increase.** Measured after the #1409 rewrite and #1771's year-clause edit:
 * `record_search` 15,509 -> 14,043 and `person_search` 3,745 -> 5,003 (its toggles
 * were stubs that were also wrong, so correctness cost tokens there), for a
 * combined 19,254 -> 19,046 — at that point a net saving of about 208 characters,
 * under 2%. That 208 was an increase and a saving at different points of the same
 * branch, which is why it was never the argument.
 *
 * #1323 then added 426 characters to `isPrincipal` (438 -> 864, so `record_search`
 * 14,043 -> 14,469), putting the combined figure at 19,472. That is 218 ABOVE the
 * 19,254 the family started at, so the 208 saving is spent and then some: do not
 * read the paragraph above as a standing claim.
 *
 * #2071 then added the particle-surname clause to BOTH `surname` descriptions
 * (`record_search` 14,469 -> 14,872, `person_search` 5,003 -> 5,292), combined
 * 20,164.
 *
 * #1212 then added a `top` clause to `record_search` alone (14,872 -> 15,344,
 * +472), combined 20,636. That clause described the REJECTED drop design, where
 * `top` decided whether rows were visible at all, and was then corrected to the
 * shipped shape (15,347 -> 15,486). Both figures are history: DallanQ's ruling
 * on #2657 removed `top` from `record_search` outright — every candidate is
 * scored either way, so the slice only cut what came BACK — and the clause went
 * with it. (`top` survives on `rank_search_matches`, which this lint does not
 * measure.) What #1212 leaves on this tool is +8 for a `count` reword: 14,939
 * -> the 14,947 pinned below.
 *
 * The ruling on #1323 was to name
 * both roles and when each applies instead of recommending omission, and naming
 * the relative-discovery route is what that guidance exists to do. Recorded as an
 * increase rather than argued away.
 *
 * #2367/#2336 added 67 characters to `isPrincipal` (mentioning `role` on search
 * results and `principal` on record_read persons), `record_search` 14,872 -> 14,939.
 *
 * #1771 brought `record_search.birthYearExact` from 475 down to 214
 * (the year behaviour is now measured, so its paragraph collapses to a one-liner)
 * and deleted its exemption. What this lint buys is that the shared rule is stated
 * once and cannot silently be re-expanded into 43 paragraphs.
 *
 * The assertion below caught this pair going stale when the tool-level rule was
 * corrected — which is the first time a guard here caught my own staleness before it
 * shipped rather than a reviewer catching it after.
 *
 * Issue #1409's shape is the fix: state the rule ONCE in the tool-level
 * description, and give each parameter a one-liner underneath. This test is what
 * stops the next editor from re-expanding a one-liner into a paragraph, which is
 * how it got here.
 *
 * The ceiling is SIZED FROM THE ONE-LINERS ACTUALLY WRITTEN, not guessed. The
 * three longest descriptions are `record_search.givenNameExact` at
 * **238**, `record_search.surnameExact` at **237**, and
 * `record_search.residenceYearExact` at **217**. Both `birthYearExact` toggles now
 * sit just below them at **214** (tied), so neither makes the top three, and since
 * #1771 there is no exemption. Before #1409 six toggles exceeded the old ceiling:
 * 475, 402, 375, 341, 269, 255.
 *
 * This list has been wrong in BOTH directions. An early revision named
 * `birthPlaceExact` third from a measurement whose filter had excluded BOTH tools'
 * `birthYearExact` when only one is exempt — right answer, wrong method. The "fix"
 * then over-corrected, promoting `person_search.birthYearExact` into third at a
 * quoted 209; re-measured it is 214 (after #1771's year-clause edit), still below `birthPlaceExact`'s 226, so
 * `birthPlaceExact` was third after all, until #4962 cut its advice clause (226 -> 183)
 * and left `residenceYearExact` third. `DOCUMENTED_LONGEST` below has carried the
 * right list throughout — the assertion binds those executable figures, not this
 * prose, which is how the prose could drift here while the test stayed green.
 *
 * **The ceiling sits high in the empirical gap, for headroom.** Legitimate
 * one-liners top out at 238; the smallest real offender was 255; so any ceiling in
 * 239..254 is defensible, and `CEILING` below is 250 — near the top of that range,
 * not its midpoint. High on purpose: 240 was the bottom and left only two
 * characters of headroom, which makes an ordinary clarification look like a defect.
 * 255 or above is NOT available: it would re-admit a description this PR shortened
 * for being too long, and a lint that permits what it was written to catch is
 * worse than a tight one.
 *
 * When it does bind, the fix is to shorten the description — NOT to raise the
 * ceiling, and NOT to add an `EXEMPT` entry, which is for a description whose
 * behaviour is under active measurement. Note what is NOT the fix: moving a clause
 * to the spec. The model reads these descriptions and never reads the spec, and the
 * initials clause on `givenNameExact` is the most actionable thing either tool says
 * about that leg. Shrinking model-facing guidance to satisfy a lint is the wrong
 * trade.
 *
 * **This comment has now been wrong three times about its own basis** — first
 * citing `surnameExact` at 205 with a baseline list uniformly +2 (counting the
 * enclosing quotes); then naming `birthPlaceExact` as longest while quoting a
 * bigger number for `givenNameExact` in the same sentence; then carrying 201/198
 * for two descriptions that a later commit rewrote to 181/237. The cause each time
 * was measuring, then editing the descriptions, then not re-measuring. If you
 * change any `*Exact` description, re-derive these numbers from `allToolSchemas`
 * before touching this comment — it is the only justification for CEILING, so being
 * wrong here is the same class of defect as guessing the threshold.
 *
 * **Two different scopes here, and it matters when this test fires.** `CEILING` is
 * enforced on the `*Exact` family ONLY. Other parameters carry genuinely
 * load-bearing prose (`projectPath`, `subjectId`, `batchNumber`) whose length is not
 * a smell, and inventing a per-description limit for those would be exactly the
 * guess this comment says the ceiling is not.
 *
 * `DOCUMENTED_TOTALS` is deliberately WHOLE-TOOL: it sums the tool-level description
 * plus every parameter, not just the `*Exact` ones. So it fires on ANY description
 * edit in either tool, including one with nothing to do with this family. That is
 * intended, not a leak — the totals are what the budget claim above rests on, and a
 * whole-tool figure is the only one that means anything for token cost. It is also
 * the reason the claim has stayed correct: it fired on every description edit made
 * after it was added, each one mine.
 *
 * So if you shortened `batchNumber` and this test went red, nothing is wrong with
 * your edit. Re-derive the two totals from `allToolSchemas` and update them here.
 * Do not scope the sum to `*Exact` to silence it — that would make the budget figure
 * measure something no one cares about.
 */
const CEILING = 250;

/**
 * The figures the docstring above rests on, asserted rather than trusted.
 *
 * That docstring has been wrong about its own basis THREE times — 205 with a
 * baseline list uniformly +2; then naming `birthPlaceExact` as longest while
 * quoting a bigger number for `givenNameExact` in the same sentence; then carrying
 * 201/198 for two descriptions a later commit rewrote to 181/237. The cause was the
 * same every time: measure, edit the descriptions being measured, forget to
 * re-measure. Raising the ceiling does nothing about that; this does.
 *
 * Keep these in step with the prose above. A drift is then a named test failure
 * rather than something a reviewer has to catch by re-deriving the numbers.
 */
const DOCUMENTED_LONGEST: Array<[string, number]> = [
  ["record_search.givenNameExact", 238],
  ["record_search.surnameExact", 237],
  ["record_search.residenceYearExact", 217],
];
/** Smallest description that exceeded the ceiling before #1409 shortened it. */
const SMALLEST_HISTORICAL_OFFENDER = 255;

/**
 * The AFTER totals the docstring quotes, asserted for the same reason as
 * `DOCUMENTED_LONGEST`: they are live figures that change whenever any description
 * is edited, and they were stale in the PR body twice before being moved here.
 * The BEFORE pair (15,509 / 3,745) is a property of `origin/main` and cannot drift.
 */
const DOCUMENTED_TOTALS: Array<[string, number]> = [
  // 14947 -> 16605: the tool-level description gained the event-family, date-
  // granularity and place-expansion rules when issue #2123 deleted
  // search-records/references/place-date-mechanics.md, which was the only place
  // that stated them and which no agent can read. Stated once at tool level
  // rather than per parameter, exactly as the CEILING rule below requires.
  // 16605 -> 16819: the place clause first carried the deleted file's NOMINAL
  // "within 3 jurisdiction levels" figure, which that same file's measured
  // section contradicts ("far broader than '3 levels' suggests"); it now states
  // the measured behaviour instead. Measured independently (2455 tool-level +
  // 14364 params), not copied from the failure message.
  // 16819 -> 17042: the DATES clause stopped recommending options the tool does
  // not expose. It had said to send a range "rather than relying on a single
  // year" when every `*YearFrom` must already be sent with its `*YearTo`, and
  // that a day or month is "accepted and discarded" when neither can be sent at
  // all; it now names the five `*YearExact` parameters, which are the actual
  // single-year mechanism. `recordSubdivision` also stopped misstating which
  // place question the spec leaves open: county -> state, not subdivision ->
  // country (record-search-tool-spec-v2.md line 1511).
  // 17042 -> 17082: the DATES clause had then recommended `*YearExact` INSTEAD
  // of a range, which is incoherent -- it is a boolean that narrows a range to
  // indexed dates inside it, so sent alone it pins nothing. It now says to send
  // `*YearFrom` = `*YearTo` together with `*YearExact: true`. The same edit
  // dropped the unsourced "fuzzes outward ~2 years / ~5 for any and residence"
  // figure, which `measured-figures.json` does not carry and which contradicts
  // the estimate-overlap mechanism stated in `birthYearExact`'s own description
  // and in the spec's `<event>Year` row -- the same defect as the retired
  // "3 jurisdiction levels". Measured independently (2695 tool-level + 14387
  // params), not copied from the failure message.
  // 17082 -> 17192: `recordType` now accepts six plan-item record types (land,
  // court, tax -> 'other'; vital_record, church, cemetery -> no filter), and its
  // description says so, 81 -> 191 chars. Measured independently (2695
  // tool-level + 14497 params), not copied from the failure message.
  // 17192 -> 17277: the lead's ruling maps each plan type to the upstream types
  // its records are indexed under (tax other+census, court other+probate, vital
  // and church birth+marriage+death, cemetery death), and the description names
  // them, 191 -> 276 chars. Measured independently (2695 tool-level + 14582
  // params), not copied from the failure message.
  // 17277 -> 17266: `projectPath` stopped promising full-fidelity rows inline
  // with no project, since every answer is compacted now; it says so in fewer
  // words. Measured independently (2695 tool-level + 14571 params), not copied
  // from the failure message.
  // 17266 -> 17814: `planItemId` and `note` added, so the tool can write a nil
  // search's own log entry (issue #4527). Measured independently from the
  // compiled allToolSchemas (2695 tool-level + 15119 params), not copied from
  // the failure message.
  // 17814 -> 17929: the tool-level description opens with AGENT_ONLY_NOTE (115
  // chars), since the hook denies record_search to the main thread. Measured
  // independently (2810 tool-level + 15119 params), not copied from the failure
  // message.
  // 17929 -> 17849: the `projectPath` parameter description no longer says "Supply it
  // whenever the search will be logged (the normal case)", since every call carries
  // one (#4686): 80 chars shorter, measured from the compiled allToolSchemas.
  // 17849 -> 17995: the tool-level description gained the `inProject` sentence
  // (issue #4815, 146 chars). Measured independently from the compiled
  // allToolSchemas (2956 tool-level + 15039 params), not copied from the failure
  // message.
  // 17995 -> 18009: that sentence now points at research_query (`sourceId`), which
  // returns a source's assertions, instead of the old project reader, which returns only
  // their count (+14 chars; 2970 tool-level + 15039 params, measured independently).
  // 18009 -> 14981: #4961 removes the tool's own `projectPath`, `subjectId`,
  // `planItemId` and `note` parameters and the `inProject` sentence, and `count`
  // no longer describes a subject-coupled default, and `recordType` no longer
  // calls its extra types a plan item's (2810 tool-level + 12171 params,
  // measured independently, with the `projectPath` tool-schemas.ts then injected).
  // 14981 -> 13499: #4962 deletes the research-method sentences (call place_search /
  // collections_search / volume_search first, how to read a county total or a nil,
  // when to set a toggle) from the description and parameters, rewording nothing
  // (2433 tool-level + 11066 params, measured independently).
  // 13499 -> 13494: the five stray periods those deletions left on the place
  // parameters ("Death place name..") go (2433 tool-level + 11061 params).
  // 13494 -> 13330: the lite cut (#4960) dropped the AGENT_ONLY_NOTE that opened the
  // tool-level description (115 chars) and the injected `projectPath` (49), measured
  // independently (2318 tool-level + 11012 params).
  // 13330 -> 13299: `batchNumber` no longer says `ranked[]` stubs carry it; there
  // is no `ranked` since #4961 (2318 tool-level + 10981 params, measured independently).
  // 13299 -> 13479: `recordCountry` says the index matches only FamilySearch's own
  // name for a country, and that a search finding nothing under another name is
  // run again under it (`countryName`) (2318 tool-level + 11161 params, measured
  // independently).
  // 13479 -> 13798: the father's, mother's, parent's and spouse's `*GivenNameExact`
  // each say that exact drops a middle name or initial, and the three parents'
  // that it is not sent when no child is named (`exactRelativeName`; 2318
  // tool-level + 11480 params, measured independently).
  // 13798 -> 14016: the tool-level description names `principalName`,
  // `principalBirthDate` and `spouseName` on a non-principal result (2536
  // tool-level + 11480 params, measured independently).
  // 14016 -> 14039: `birthPlaceExact` says the tool still searches an exact
  // place's parent jurisdiction once more, marked `parentJurisdiction`.
  // 14039 -> 14397: the father's, mother's and parent's `*SurnameExact` say
  // they drop the spellings fuzzy keeps and are not sent when no child is named;
  // the spouse's and other's say they drop those spellings (2536 tool-level +
  // 11861 params, measured independently).
  // 14397 -> 14626: `recordSubdivision` says the index may file a subdivision
  // under another name and that a search finding nothing under one with no
  // records is run again under the first-level place beginning with it
  // (`subdivisionName`; 2536 tool-level + 12090 params).
  // 14626 -> 14762: the tool-level description names `principalBirthPlace` and
  // says a Principal result holding none of the record's main event gives the
  // principal fields of its child who holds it (2672 tool-level + 12090
  // params).
  // 14762 -> 15196: `softDates` added (#5343), 373 chars, and the DATES clause
  // gained one sentence pointing at it (+61; 2733 tool-level + 12463 params,
  // measured independently from the compiled allToolSchemas).
  // 15196 -> 15530: the new `summary` parameter, a count-only survey of the
  // collections and record types, free against the search limit (334 chars;
  // 2733 tool-level + 12797 params).
  // 15530 -> 15740: `relativeNamed` keeps only records naming every relative
  // searched for, and `count` defaults to 100 under it (+210; 2733 tool-level
  // + 13007 params, measured independently after merging main).
  // 15740 -> 15991: `marriageYearFrom` says a record with no marriage date still
  // matches when its other dates allow one in the range, and names
  // recordType "marriage" for marriage records only (+251).
  // 15991 -> 16430: the tool-level description opens with LOAD_SAVE_TOOLS, which asks
  // the model to load and use the save tools and says the researcher's own tree is not
  // Family Tree (+439; src/utils/note-reminder.ts).
  // 16430 -> 16558: LOAD_SAVE_TOOLS ends with OWN_TREE_EXPECTED, that the researcher
  // installed these tools to keep their research and a write there needs no request (+128).
  // 16558 -> 16602: OWN_TREE_EXPECTED keeps an explicit instruction not to write to the
  // researcher's own tree in force ("unless they have said not to write to it", +44).
  // 16602 -> 17078: LOAD_SAVE_TOOLS asks for every fact a record establishes, whatever the
  // answer, in place of "what you conclude", and keeps an unproven candidate
  // and anyone ruled out in the note
  // (+476; 3820 tool-level + 13258 params, measured independently from the compiled allToolSchemas).
  ["record_search", 17078],
  // 5292 -> 5302: the tool-level description gained "siblings, " when the
  // sibling fan-out landed (#2593). 5302 -> 5281: it lost " with relatives:
  // true" when person_read started ignoring that flag (#2696). Measured
  // independently (1230 tool-level + 4051 params), not copied from the failure
  // message. 5281 -> 5330: it gained the required `projectPath` (49 chars), which every tool
  // outside the six project-free ones now carries (utils/project-gate.ts).
  // 5330 -> 4852: the tool tells the model what it does and returns, nothing about
  // method (#4962). Gone: the sentences that route to person_read and place_search
  // (tool level and `birthPlace`), the `surnameAlt` clause and the "section K"
  // measurement note on `surname`, and the "use only with a spelling you have
  // confirmed" tail of `surnameExact`. Measured independently from the compiled
  // allToolSchemas (1079 tool-level + 3773 params), not copied from the failure message.
  // 4852 -> 4803: the lite cut dropped the project gate and the `projectPath` it
  // injected (49 chars).
  ["person_search", 4803],
];

/**
 * Empty since #1771. The sole former entry, `record_search.birthYearExact`, was
 * exempt while the year behaviour was under measurement; #1771 measured it (the
 * "records with no indexed year" population is empty — the index carries estimated
 * date RANGES matched by overlap), rewrote the paragraph to a 214-char one-liner,
 * and deleted this entry. Do not add an entry without an issue number and a
 * removal condition — an exemption is for a description whose behaviour is under
 * active measurement, never a way to keep a paragraph.
 */
const EXEMPT = new Map<string, string>([]);

describe("*Exact descriptions stay one-liners", () => {
  const TOOLS = ["record_search", "person_search"];

  for (const toolName of TOOLS) {
    it(`${toolName} keeps every *Exact description under ${CEILING} chars`, () => {
      const schema = allToolSchemas.find((t) => t.name === toolName);
      expect(schema, `${toolName} is not in allToolSchemas`).toBeDefined();
      const props = (schema?.inputSchema as { properties?: Record<string, { description?: string }> })
        ?.properties ?? {};

      const overLong = Object.entries(props)
        .filter(([name]) => /Exact$/.test(name))
        .filter(([name]) => !EXEMPT.has(`${toolName}.${name}`))
        .map(([name, prop]) => ({ name, len: (prop.description ?? "").length }))
        .filter((row) => row.len > CEILING)
        .map((row) => `${row.name}: ${row.len} chars`);

      expect(
        overLong,
        `an *Exact description has grown back into a paragraph.\n` +
          `  The rule these toggles share is stated ONCE in the tool-level\n` +
          `  description (issue #1409); a parameter needs only what is specific to\n` +
          `  it. If a toggle genuinely needs more than ${CEILING} chars, say why in\n` +
          `  EXEMPT with an issue number and a removal condition — do NOT raise the\n` +
          `  ceiling, which is sized from the longest one-liner actually written.`
      ).toEqual([]);
    });
  }

  it("the docstring's own figures still match the schemas", () => {
    const props = (toolName: string) =>
      ((allToolSchemas.find((t) => t.name === toolName)?.inputSchema as
        { properties?: Record<string, { description?: string }> })?.properties ?? {});
    const drift: string[] = [];
    for (const [path, documented] of DOCUMENTED_LONGEST) {
      const [tool, param] = path.split(".");
      const actual = ((props(tool!)[param!] ?? {}).description ?? "").length;
      if (actual !== documented) drift.push(`${path}: docstring says ${documented}, actual ${actual}`);
    }
    // The ordering claim matters as much as the values: the docstring names these
    // as the LONGEST, and the ceiling is derived from the first of them.
    const measured = ["record_search", "person_search"]
      .flatMap((t) => Object.entries(props(t)).map(([k, v]) => [`${t}.${k}`, (v.description ?? "").length] as [string, number]))
      .filter(([k]) => /Exact$/.test(k) && !EXEMPT.has(k))
      .sort((a, b) => b[1] - a[1]);
    const topThree = measured.slice(0, 3).map(([k]) => k);
    const documentedOrder = DOCUMENTED_LONGEST.map(([k]) => k);
    if (JSON.stringify(topThree) !== JSON.stringify(documentedOrder)) {
      drift.push(`longest three are now ${topThree.join(" > ")}, docstring names ${documentedOrder.join(" > ")}`);
    }
    for (const [tool, documented] of DOCUMENTED_TOTALS) {
      const schema = allToolSchemas.find((t) => t.name === tool);
      const toolLevel = (schema?.description ?? "").length;
      const params = Object.values(props(tool)).reduce(
        (a, v) => a + ((v.description ?? "").length),
        0
      );
      if (toolLevel + params !== documented) {
        drift.push(`${tool} total: docstring says ${documented}, actual ${toolLevel + params}`);
      }
    }
    if (CEILING <= (measured[0]?.[1] ?? 0)) drift.push(`CEILING ${CEILING} is below the longest description`);
    if (CEILING >= SMALLEST_HISTORICAL_OFFENDER) {
      drift.push(`CEILING ${CEILING} would re-admit the smallest historical offender (${SMALLEST_HISTORICAL_OFFENDER})`);
    }
    expect(
      drift,
      "the docstring above no longer describes reality.\n" +
        "  It is the ONLY justification for CEILING, and it has been wrong about its\n" +
        "  own basis three times — always by editing a description and not\n" +
        "  re-measuring. Re-derive from allToolSchemas and update both the prose and\n" +
        "  DOCUMENTED_LONGEST in the same commit."
    ).toEqual([]);
  });

  it("every exemption names a reason and stays reachable", () => {
    const problems: string[] = [];
    for (const [key, reason] of EXEMPT) {
      if (reason.trim().length < 20) problems.push(`${key}: reason too thin`);
      const [tool, param] = key.split(".");
      const schema = allToolSchemas.find((t) => t.name === tool);
      const props = (schema?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
      if (!(param in props)) {
        problems.push(`${key}: parameter no longer exists — delete the exemption`);
        continue;
      }
      // The docstring promises an exemption cannot outlive its reason, and only
      // this assertion makes that true. Checking the parameter still EXISTS is
      // not enough: when the description it excuses is rewritten as a one-liner
      // (which is exactly what the issue owning `birthYearExact` will do), a
      // leftover entry becomes a permanent pass for that parameter and nothing
      // goes red. An exemption for a description that already fits is dead.
      const len = ((props[param] as { description?: string }).description ?? "").length;
      if (len <= CEILING) {
        problems.push(
          `${key}: description is ${len} chars, already under the ${CEILING} ceiling — ` +
            `the exemption is dead, delete it`
        );
      }
    }
    expect(
      problems,
      "an exemption is unjustified or stale. A stale one is a permanent pass for a paragraph."
    ).toEqual([]);
  });
});
