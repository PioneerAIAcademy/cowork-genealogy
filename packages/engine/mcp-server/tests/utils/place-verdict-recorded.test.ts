import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

// The rule and the resolver run as written. Only the Places API fetchers are
// replaced, by what they returned for FamilySearch's answers of 2026-10-29
// (tests/fixtures/place-verdict/places-api.json). A call with no recorded
// answer fails the test.
vi.mock("../../src/utils/place-api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/place-api.js")>();
  return { ...actual, searchPlace: vi.fn(), getPlaceById: vi.fn(), getPlaceReps: vi.fn(), getPlaceCandidateNames: vi.fn() };
});

import { placeAnswer } from "../../src/utils/place-verdict.js";
import { getPlaceById, getPlaceCandidateNames, getPlaceReps, sanitizeForNameQuery, searchPlace } from "../../src/utils/place-api.js";
import {
  __clearPlaceResolverCachesForTests,
  resolveStandardPlace,
} from "../../src/utils/place-resolver.js";

const RECORDED = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "place-verdict", "places-api.json"), "utf8"),
);
const missing: string[] = [];
const recorded = (table: Record<string, unknown>, key: string) => {
  if (!Object.hasOwn(table, key)) {
    missing.push(key);
    throw new Error(`no recorded answer for ${key}`);
  }
  return table[key];
};

beforeEach(() => {
  __clearPlaceResolverCachesForTests();
  missing.length = 0;
  vi.mocked(searchPlace).mockImplementation(async (name: string, opts: { date?: number; fuzzy?: boolean } = {}) =>
    recorded(RECORDED.search, `${sanitizeForNameQuery(name)}|${opts.date ?? ""}|${opts.fuzzy ? "~" : ""}`) as any,
  );
  vi.mocked(getPlaceById).mockImplementation(async (id: string) => recorded(RECORDED.description, id) as any);
  vi.mocked(getPlaceReps).mockImplementation(async (pid: string) => recorded(RECORDED.reps, pid) as any);
  vi.mocked(getPlaceCandidateNames).mockImplementation(async (pid: string) => recorded({}, `names of ${pid}`) as any);
});
afterEach(() => {
  expect(missing).toEqual([]);
});

describe("placeAnswer: a lookup fills a text written as a name whatever it names, and prose only when it names it", () => {
  it.each([
    // Texts of the e2e final trees, each filled right by the lookup.
    ["West Topsham, Orange, Vermont", "Topsham, Orange, Vermont, United States"],
    ["Precinct 2, Hill, Texas", "Justice Precinct 2, Hill, Texas, United States"],
    ["Bystré 30, Polička, Čechy, Rakousko", "Bistrau, Polička, Bohemia"],
    ["Maracaibo, Venezuela", "Zulia, Venezuela"],
    ["Santa Rosa de los Andes, Aconcagua, Chile", "Los Andes, Aconcagua, Chile"],
    ["<Simmesport, Avoyelles, Louisiana>", "Simmesport, Avoyelles, Louisiana, United States"],
  ])("fills %j with %j", async (place, lookup) => {
    expect(await placeAnswer(place, [], () => resolveStandardPlace(place))).toEqual({ standardPlace: lookup, from: "lookup" });
  });

  it("fills no lookup a prose text does not name", async () => {
    // A text of the unit record-structurer runs, an obituary from Schuylkill
    // County, Pennsylvania; the lookup's answer is a village in Ohio.
    const place = "her residence, Centre Street, Ashland";
    expect(await placeAnswer(place, [], () => resolveStandardPlace(place))).toEqual({
      standardPlace: null,
      why: "unconfirmed",
      reason:
        "the engine's place lookup answer 'McKay, Green Township, Ashland, Ohio, United States' could not be " +
        "confirmed, as the text names neither a country nor that place",
    });
  });
});
