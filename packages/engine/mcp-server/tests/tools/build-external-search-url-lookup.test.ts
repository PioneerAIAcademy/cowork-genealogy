import { describe, it, expect, vi, beforeEach } from "vitest";

// The geneteka place lookup (spec §10.2) calls the Places API fetchers; mock
// them so no network is touched.
vi.mock("../../src/utils/place-api.js", () => ({
  searchPlace: vi.fn(),
  getPlaceReps: vi.fn(),
}));

import { getPlaceReps, searchPlace, type PlaceRep, type SearchPlaceResult } from "../../src/utils/place-api.js";
import { buildExternalSearchUrlTool, lookupGenetekaPlace } from "../../src/tools/build-external-search-url.js";
import { markFsRefusal } from "../../src/utils/fs-budget.js";
import { modernRep } from "../../src/utils/place-resolver.js";

const mockSearchPlace = vi.mocked(searchPlace);
const mockGetPlaceReps = vi.mocked(getPlaceReps);

const hit = (fullName: string, placeId: string, dateRange?: string): SearchPlaceResult => ({
  placeId,
  placeRepId: `rep-${placeId}-${dateRange ?? "always"}`,
  name: fullName.split(",")[0]!,
  fullName,
  type: "City",
  dateRange,
});
const rep = (fullName: string, dateRange?: string): PlaceRep => ({
  placeRepId: `rep-${fullName}-${dateRange ?? "always"}`,
  fullName,
  dateRange,
  names: [fullName.split(",")[0]!],
});
const w = (r: Awaited<ReturnType<typeof buildExternalSearchUrlTool>>) => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return new URL(r.url).searchParams.get("w");
};

beforeEach(() => {
  mockSearchPlace.mockReset();
  mockGetPlaceReps.mockReset();
});

describe("build_external_search_url: the geneteka place lookup", () => {
  it("follows an older form to its current places, which agree (Toruń, 1918–1945 → 02kp)", async () => {
    mockSearchPlace.mockResolvedValue([
      hit("Toruń, Pomerania, Poland", "4450744", "+1918/+1945"),
      hit("Toruń, Pomerania, Poland", "6253383", "+1920/+1945"),
      hit("Toruń, Kuyavia-Pomerania, Poland", "4450744", "+1999/"),
    ]);
    mockGetPlaceReps.mockImplementation(async (id: string) => [
      rep("Toruń, Pomerania, Poland", id === "4450744" ? "+1918/+1945" : "+1920/+1945"),
      rep("Toruń, Kuyavia-Pomerania, Poland", "+1999/"),
    ]);
    const r = await buildExternalSearchUrlTool({
      site: "geneteka",
      attributes: { surname: "Nowak", birthPlace: "Toruń, Pomerania, Poland" },
    });
    expect(w(r)).toBe("02kp");
    expect(mockSearchPlace).toHaveBeenCalledWith("Toruń, Pomerania, Poland", { count: 50 });
    expect(mockGetPlaceReps.mock.calls.map((c) => c[0]).sort()).toEqual(["4450744", "6253383"]);
  });

  it("matches exactly after Unicode normalization and case", async () => {
    // Decomposed "ń" and upper case: still the exact match, so the older form
    // is followed (02kp); read as no match, its text would give 11pm.
    mockSearchPlace.mockResolvedValue([hit("TORUŃ, POMERANIA, POLAND".normalize("NFD"), "4450744", "+1918/+1945")]);
    mockGetPlaceReps.mockResolvedValue([rep("Toruń, Kuyavia-Pomerania, Poland", "+1999/")]);
    const r = await buildExternalSearchUrlTool({
      site: "geneteka",
      attributes: { surname: "Nowak", birthPlace: "Toruń, Pomerania, Poland" },
    });
    expect(w(r)).toBe("02kp");
  });

  it("matches a form typed without Polish letters, or ending Polska", async () => {
    mockSearchPlace.mockResolvedValue([hit("Toruń, Pomerania, Poland", "4450744", "+1918/+1945")]);
    mockGetPlaceReps.mockResolvedValue([rep("Toruń, Kuyavia-Pomerania, Poland", "+1999/")]);
    for (const typed of ["Torun, Pomerania, Poland", "Toruń, Pomerania, Polska"]) {
      const r = await buildExternalSearchUrlTool({ site: "geneteka", attributes: { surname: "Nowak", birthPlace: typed } });
      expect(w(r)).toBe("02kp");
    }
  });

  it("checks every place that matches: an older one sharing a current place's text must agree with it", async () => {
    mockSearchPlace.mockResolvedValue([
      hit("Toruń, Pomerania, Poland", "111", "+1999/"),
      hit("Toruń, Pomerania, Poland", "4450744", "+1918/+1945"),
    ]);
    mockGetPlaceReps.mockResolvedValue([rep("Toruń, Kuyavia-Pomerania, Poland", "+1999/")]);
    expect(await lookupGenetekaPlace("Toruń, Pomerania, Poland")).toEqual({
      kind: "historical",
      currentNames: ["Toruń, Pomerania, Poland", "Toruń, Kuyavia-Pomerania, Poland"],
    });
    expect(mockGetPlaceReps).toHaveBeenCalledTimes(1);
    const r = await buildExternalSearchUrlTool({
      site: "geneteka",
      attributes: { surname: "Nowak", birthPlace: "Toruń, Pomerania, Poland" },
    });
    expect(r.ok).toBe(false);
  });

  it("calls a place current when every place that matches has a current name (a city and its district)", async () => {
    mockSearchPlace.mockResolvedValue([
      hit("Lublin, Lublin, Poland", "5061024", "+1999/"),
      hit("Lublin, Lublin, Poland", "5061024", "+1919/+1999"),
      hit("Lublin, Lublin, Poland", "6253223", "+1918/"),
    ]);
    expect(await lookupGenetekaPlace("Lublin, Lublin, Poland")).toEqual({ kind: "current" });
    expect(mockGetPlaceReps).not.toHaveBeenCalled();
  });

  it("trusts a current match's text and fetches no reps", async () => {
    mockSearchPlace.mockResolvedValue([hit("Toruń, Kuyavia-Pomerania, Poland", "4450744", "+1999/")]);
    const r = await buildExternalSearchUrlTool({
      site: "geneteka",
      attributes: { surname: "Nowak", birthPlace: "Toruń, Kuyavia-Pomerania, Poland" },
    });
    expect(w(r)).toBe("02kp");
    expect(mockGetPlaceReps).not.toHaveBeenCalled();
  });

  it("uses the text when nothing matches exactly", async () => {
    mockSearchPlace.mockResolvedValue([hit("Warszawa Warschau German Soldiers Cemetery, Warsaw, Masovia, Poland", "9373231")]);
    const r = await buildExternalSearchUrlTool({
      site: "geneteka",
      attributes: { surname: "Nowak", birthPlace: "Warszawa, Warszawa, Masovia, Poland" },
    });
    expect(w(r)).toBe("71wa");
  });

  it("refuses, saying to try again, when the place search fails", async () => {
    mockSearchPlace.mockRejectedValue(new Error("FamilySearch API error: 503 Service Unavailable"));
    const r = await buildExternalSearchUrlTool({
      site: "geneteka",
      attributes: { surname: "Nowak", birthPlace: "Lublin, Lublin, Poland" },
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("place_unresolved");
    expect(r.errors[0]).toMatch(/try again/);
  });

  it("refuses, saying to try again, when a reps fetch fails after the place was found", async () => {
    mockSearchPlace.mockResolvedValue([hit("Toruń, Pomerania, Poland", "4450744", "+1918/+1945")]);
    mockGetPlaceReps.mockRejectedValue(new Error("FamilySearch API error: 500"));
    expect(await lookupGenetekaPlace("Toruń, Pomerania, Poland")).toEqual({ kind: "fault" });
  });

  it("lets the FamilySearch budget refusal through", async () => {
    mockSearchPlace.mockRejectedValue(markFsRefusal(new Error("budget spent")));
    await expect(lookupGenetekaPlace("Lublin, Lublin, Poland")).rejects.toThrow("budget spent");
    mockSearchPlace.mockResolvedValue([hit("Toruń, Pomerania, Poland", "4450744", "+1918/+1945")]);
    mockGetPlaceReps.mockRejectedValue(markFsRefusal(new Error("budget spent")));
    await expect(lookupGenetekaPlace("Toruń, Pomerania, Poland")).rejects.toThrow("budget spent");
  });

  it("looks nothing up for another site, a call with no surname, or a Ukrainian place", async () => {
    await buildExternalSearchUrlTool({ site: "ancestry", attributes: { surname: "Nowak", birthPlace: "Lublin, Lublin, Poland" } });
    const noSurname = await buildExternalSearchUrlTool({
      site: "geneteka",
      attributes: { givenName: "Jan", birthPlace: "Lublin, Lublin, Poland" },
    });
    expect(noSurname.ok === false && noSurname.reason).toBe("no_attributes");
    const ukraine = await buildExternalSearchUrlTool({ site: "geneteka", attributes: { surname: "Nowak", birthPlace: "Lviv, Lviv, Ukraine" } });
    expect(w(ukraine)).toBe("21uk");
    expect(mockSearchPlace).not.toHaveBeenCalled();
  });

  it("stops at the first place that names a province", async () => {
    mockSearchPlace.mockResolvedValue([hit("Lublin, Lublin, Poland", "5061024", "+1999/")]);
    const r = await buildExternalSearchUrlTool({
      site: "geneteka",
      attributes: {
        surname: "Nowak",
        marriageYear: 1850,
        marriagePlace: "Lublin, Lublin, Poland",
        birthPlace: "Rzeszów, Rzeszów, Podkarpackie, Poland",
      },
    });
    expect(w(r)).toBe("03lb");
    expect(mockSearchPlace).toHaveBeenCalledTimes(1);
  });
});

describe("modernRep", () => {
  it("takes the open-ended representation with the latest start, and counts no range as open-ended", () => {
    const old = rep("A, Old, Poland", "+1918/+1945");
    const always = rep("A, Always, Poland");
    const latest = rep("A, Now, Poland", "+1999/");
    expect(modernRep([old, always, latest])).toBe(latest);
    expect(modernRep([old, always])).toBe(always);
    expect(modernRep([old])).toBeUndefined();
  });
});
