/** Whether two facts about one event agree: the event a fact type names, the years a date allows, and
 *  whether two places can be the same place. Pure helpers, shared by the source screen and the question state. */
import { earliestYear, latestYear, earliestIsUnbounded, latestIsUnbounded } from "./date-helpers.js";

/** Fact types that name one event per person, so two values are a disagreement
 *  rather than two events. `birthplace` is folded into `birth`'s place, since
 *  extractions record a birth's place under either. */
export const VITAL_EVENT: Readonly<Record<string, "birth" | "death">> = {
  birth: "birth",
  birthplace: "birth",
  death: "death",
  deathplace: "death",
};

/** Years further apart than this disagree. Census ages drift a year or two
 *  between enumerations; that is ordinary, not a conflict. */
export const YEAR_TOLERANCE = 2;

/** Both spellings of an assertion's place, each split into components. The raw
 *  and standardized forms are compared separately because standardization
 *  renames ("Forfarshire" → "Angus") and adds a country the raw form omits. */
export const placeForms = (a: any): string[][] =>
  [a?.place, a?.standard_place]
    .filter((p): p is string => typeof p === "string" && p.trim() !== "")
    .map((p) => p.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));

const partsMatch = (p: string, q: string): boolean => p.startsWith(q) || q.startsWith(p);

/** Places agree when every component of the less specific one matches one in
 *  the other — "England" agrees with "Rochdale, Lancashire, England", and
 *  "Russia" with "Russian Empire". Any pair of spellings agreeing is enough. */
export const placesAgree = (xs: string[][], ys: string[][]): boolean =>
  xs.some((x) =>
    ys.some((y) => {
      const [short, long] = x.length <= y.length ? [x, y] : [y, x];
      return short.every((p) => long.some((q) => partsMatch(p, q)));
    }),
  );

const BOUNDED_TEXT = /\b(between|bet|after|aft|before|bef)\b/i;

/** The span of years an assertion's date allows — `Bet 1836 and 1848` is
 *  [1836, 1848]; `Bef 1880` is open below and `Aft 1870` open above, so neither
 *  disagrees on its open side. A bounded date the standard-date parser cannot
 *  read ("after 1870, before 1880") is left out; any other unreadable date
 *  falls back to its first four-digit year as a one-year span. */
export const yearsOf = (a: any): [number, number] | null => {
  for (const raw of [a?.standard_date, a?.date]) {
    if (typeof raw !== "string") continue;
    const lo = earliestYear(raw), hi = latestYear(raw);
    if (lo !== null && hi !== null) {
      return [earliestIsUnbounded(raw) ? -Infinity : lo, latestIsUnbounded(raw) ? Infinity : hi];
    }
    if (BOUNDED_TEXT.test(raw)) return null;
    const m = raw.match(/\b(\d{4})\b/);
    if (m) return [Number(m[1]), Number(m[1])];
  }
  return null;
};
