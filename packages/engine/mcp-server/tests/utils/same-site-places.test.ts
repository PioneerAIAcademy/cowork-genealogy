import { describe, it, expect, vi, beforeEach } from "vitest";

// sameSitePlaces: the other FamilySearch places for the same town (#5118).
// The listings and search hits below are the real ones for Bojnice, Slovakia
// (placeId 4280589) and Bajmócz, Hungary (6444417), probed 2026-12-10.
vi.mock("../../src/utils/place-api.js", () => ({
  searchPlace: vi.fn(),
  getPlaceById: vi.fn(),
  getPlaceReps: vi.fn(),
  getPlaceCandidateNames: vi.fn(),
  getPlaceListing: vi.fn(),
}));

import { searchPlace, getPlaceById, getPlaceListing } from "../../src/utils/place-api.js";
import type { PlaceListing } from "../../src/utils/place-api.js";
import {
  sameSitePlaces,
  SAME_SITE_MAX_PLACES,
  __clearPlaceResolverCachesForTests,
} from "../../src/utils/place-resolver.js";
import { markFsRefusal, isFsBudgetExhausted } from "../../src/utils/fs-budget.js";

const mockSearchPlace = vi.mocked(searchPlace);
const mockGetPlaceById = vi.mocked(getPlaceById);
const mockGetPlaceListing = vi.mocked(getPlaceListing);

type Entry = Awaited<ReturnType<typeof searchPlace>>[number];

const BOJNICE: PlaceListing = {
  reps: [
    { placeRepId: "7107151", fullName: "Bojnice, Prievidza, Czechoslovakia", dateRange: "+1960/+1993", names: ["Weinitz", "Bajmóc", "Bojnice"] },
    { placeRepId: "7107154", fullName: "Bojnice, Prievidza, Slovakia", dateRange: "+1993/", names: ["Weinitz", "Bajmóc", "Bojnice"] },
  ],
  names: [
    { lang: "de", name: "Weinitz" },
    { lang: "hu", name: "Bajmóc" },
    { lang: "sk", name: "Bojnice" },
  ],
};

const BAJMOCZ: PlaceListing = {
  reps: [{ placeRepId: "3411409", fullName: "Bajmócz, Nyitra, Hungary", dateRange: "/+1918", names: ["Bajmócz", "Bojnice"] }],
  names: [
    { lang: "hu", name: "Bajmócz" },
    { lang: "sk", name: "Bojnice" },
  ],
};

function hit(over: Partial<Entry> & { placeId: string; placeRepId: string; fullName: string }): Entry {
  return { name: over.fullName.split(",")[0]!, type: "Municipality", score: 50, ...over } as Entry;
}

const SELF = hit({ placeId: "4280589", placeRepId: "7107154", fullName: "Bojnice, Prievidza, Slovakia", latitude: 48.78155, longitude: 18.58333 });
const EARLIER = hit({ placeId: "6444417", placeRepId: "3411409", fullName: "Bajmócz, Nyitra, Hungary", latitude: 48.7781, longitude: 18.5844 });
// Under Bojnice, and a farm: kept out twice over.
const FARM = hit({ placeId: "2256290", placeRepId: "6060365", fullName: "Kúty, Bojnice, Prievidza, Slovakia", type: "Farm", latitude: 48.79411, longitude: 18.61983 });
// The same name in Prussia, hundreds of kilometres away.
const FAR = hit({ placeId: "6539197", placeRepId: "9966373", fullName: "Bojnice, Babin, Schroda, Posen, Prussia, Germany", type: "Populated Place", latitude: 52.28, longitude: 17.2818 });
// A hamlet with no coordinates.
const NO_COORDS = hit({ placeId: "10959738", placeRepId: "13081900", fullName: "Bojnice-kúpele, Bojnice, Prievidza, Slovakia", type: "Hamlet" });

function serve(listings: Record<string, PlaceListing>, hits: Record<string, Entry[]>) {
  mockGetPlaceListing.mockImplementation(async (pid: string) => listings[pid] ?? { reps: [], names: [] });
  mockSearchPlace.mockImplementation(async (name: string) => hits[name] ?? []);
}

beforeEach(() => {
  mockSearchPlace.mockReset();
  mockGetPlaceById.mockReset();
  mockGetPlaceListing.mockReset();
  __clearPlaceResolverCachesForTests();
});

describe("sameSitePlaces", () => {
  it("finds the town's earlier place by a shared name and drops the hits that are not the town", async () => {
    serve(
      { "4280589": BOJNICE, "6444417": BAJMOCZ },
      { Bojnice: [SELF, EARLIER, FAR, NO_COORDS, FARM], Weinitz: [SELF], "Bajmóc": [SELF, FARM] },
    );

    expect(await sameSitePlaces("4280589")).toEqual([
      { placeId: "6444417", fullNames: ["Bajmócz, Nyitra, Hungary"], repIds: ["3411409"] },
    ]);
    // Searched by its own names, representation names first.
    expect(mockSearchPlace.mock.calls.map((c) => c[0])).toEqual(["Weinitz", "Bajmóc", "Bojnice"]);
    // Only the candidate's listing was read besides the place's own.
    expect(mockGetPlaceListing.mock.calls.map((c) => c[0])).toEqual(["4280589", "6444417"]);
  });

  it("drops a town-level hit farther than 2 km away", async () => {
    const moved = { ...EARLIER, latitude: 48.81, longitude: 18.5844 }; // about 3.5 km north
    serve({ "4280589": BOJNICE, "6444417": BAJMOCZ }, { Bojnice: [SELF, moved] });

    expect(await sameSitePlaces("4280589")).toEqual([]);
  });

  it("drops a nearby hit that is not town-level", async () => {
    serve({ "4280589": BOJNICE, "6444417": BAJMOCZ }, { Bojnice: [SELF, { ...EARLIER, type: "County" }] });

    expect(await sameSitePlaces("4280589")).toEqual([]);
  });

  it("adds nothing for a place that is not itself town-level", async () => {
    serve({ "4280589": BOJNICE, "6444417": BAJMOCZ }, { Bojnice: [{ ...SELF, type: "District" }, EARLIER] });

    expect(await sameSitePlaces("4280589")).toEqual([]);
  });

  it("drops a nearby hit above the place by full name", async () => {
    const parent = hit({ placeId: "999", placeRepId: "998", fullName: "Prievidza, Slovakia", latitude: 48.78, longitude: 18.59 });
    const child = hit({ placeId: "997", placeRepId: "996", fullName: "Kúty, Bojnice, Prievidza, Slovakia", type: "Village", latitude: 48.785, longitude: 18.585 });
    serve(
      { "4280589": BOJNICE, "999": { reps: [{ placeRepId: "998", names: ["Bojnice"] }], names: [] }, "997": { reps: [{ placeRepId: "996", names: ["Bojnice"] }], names: [] } },
      { Bojnice: [SELF, { ...parent, type: "Town" }, child] },
    );

    expect(await sameSitePlaces("4280589")).toEqual([]);
  });

  it("drops a nearby town whose own names share none of the place's", async () => {
    const neighbour: PlaceListing = { reps: [{ placeRepId: "3411409", fullName: "Bajmócz, Nyitra, Hungary", names: ["Bajmócz"] }], names: [] };
    serve({ "4280589": BOJNICE, "6444417": neighbour }, { Bojnice: [SELF, EARLIER] });

    expect(await sameSitePlaces("4280589")).toEqual([]);
  });

  it("takes the place's position from its description when no search returns it", async () => {
    mockGetPlaceById.mockResolvedValue({
      placeId: "4280589",
      placeRepId: "7107151",
      name: "Bojnice",
      fullName: "Bojnice, Prievidza, Czechoslovakia",
      type: "Municipality",
      latitude: 48.78155,
      longitude: 18.58333,
    });
    serve({ "4280589": BOJNICE, "6444417": BAJMOCZ }, { Bojnice: [EARLIER] });

    expect((await sameSitePlaces("4280589")).map((p) => p.placeId)).toEqual(["6444417"]);
    expect(mockGetPlaceById).toHaveBeenCalledWith("7107151");
  });

  it("returns at most three places, ordered by placeId", async () => {
    const near = ["40", "7", "300", "5"].map((id) =>
      hit({ placeId: id, placeRepId: `r${id}`, fullName: `Bojnice ${id}, Somewhere`, latitude: 48.7816, longitude: 18.5834 }),
    );
    const listing = (id: string): PlaceListing => ({ reps: [{ placeRepId: `r${id}`, fullName: `Bojnice ${id}, Somewhere`, names: ["Bojnice"] }], names: [] });
    serve(
      { "4280589": BOJNICE, "40": listing("40"), "7": listing("7"), "300": listing("300"), "5": listing("5") },
      { Bojnice: [SELF, ...near] },
    );

    const found = await sameSitePlaces("4280589");
    expect(found).toHaveLength(SAME_SITE_MAX_PLACES);
    expect(found.map((p) => p.placeId)).toEqual(["7", "40", "300"]);
  });

  it("answers empty, without throwing, when the Places API fails", async () => {
    mockGetPlaceListing.mockRejectedValue(new Error("503 Service Unavailable"));

    expect(await sameSitePlaces("4280589")).toEqual([]);
    expect(mockSearchPlace).not.toHaveBeenCalled();
  });

  it("keeps going past a failed name search", async () => {
    serve({ "4280589": BOJNICE, "6444417": BAJMOCZ }, { Bojnice: [SELF, EARLIER] });
    mockSearchPlace.mockImplementationOnce(async () => {
      throw new Error("timeout");
    });

    expect((await sameSitePlaces("4280589")).map((p) => p.placeId)).toEqual(["6444417"]);
  });

  it("rethrows a spent FamilySearch budget", async () => {
    mockGetPlaceListing.mockRejectedValue(markFsRefusal(new Error("budget spent")));

    const error = await sameSitePlaces("4280589").catch((e: unknown) => e);
    expect(isFsBudgetExhausted(error)).toBe(true);
  });
});
