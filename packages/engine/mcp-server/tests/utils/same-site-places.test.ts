import { describe, it, expect, vi, beforeEach } from "vitest";

// sameSitePlaces: the other FamilySearch places for the same town (#5118).
// The representations and search hits below are the real ones for Bojnice,
// Slovakia (placeId 4280589) and Bajmócz, Hungary (6444417), probed 2026-12-10.
vi.mock("../../src/utils/place-api.js", () => ({
  searchPlace: vi.fn(),
  getPlaceById: vi.fn(),
  getPlaceReps: vi.fn(),
  getPlaceCandidateNames: vi.fn(),
  getPlaceListing: vi.fn(),
}));

import { searchPlace, getPlaceById, getPlaceReps } from "../../src/utils/place-api.js";
import type { PlaceRep } from "../../src/utils/place-api.js";
import {
  sameSitePlaces,
  placeIdToRepIds,
  SAME_SITE_MAX_PLACES,
  __clearPlaceResolverCachesForTests,
} from "../../src/utils/place-resolver.js";
import { markFsRefusal, isFsBudgetExhausted } from "../../src/utils/fs-budget.js";

const mockSearchPlace = vi.mocked(searchPlace);
const mockGetPlaceById = vi.mocked(getPlaceById);
const mockGetPlaceReps = vi.mocked(getPlaceReps);

type Entry = Awaited<ReturnType<typeof searchPlace>>[number];

const BOJNICE: PlaceRep[] = [
  { placeRepId: "7107151", fullName: "Bojnice, Prievidza, Czechoslovakia", dateRange: "+1960/+1993", names: ["Weinitz", "Bajmóc", "Bojnice"] },
  { placeRepId: "7107154", fullName: "Bojnice, Prievidza, Slovakia", dateRange: "+1993/", names: ["Weinitz", "Bajmóc", "Bojnice"] },
];

const BAJMOCZ: PlaceRep[] = [
  { placeRepId: "3411409", fullName: "Bajmócz, Nyitra, Hungary", dateRange: "/+1918", names: ["Bajmócz", "Bojnice"] },
];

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

function serve(reps: Record<string, PlaceRep[]>, hits: Record<string, Entry[]>) {
  mockGetPlaceReps.mockImplementation(async (pid: string) => reps[pid] ?? []);
  mockSearchPlace.mockImplementation(async (name: string) => hits[name] ?? []);
}

beforeEach(() => {
  mockSearchPlace.mockReset();
  mockGetPlaceById.mockReset();
  mockGetPlaceReps.mockReset();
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
    expect(mockSearchPlace.mock.calls.map((c) => c[0])).toEqual(["Weinitz", "Bajmóc", "Bojnice"]);
    expect(mockGetPlaceReps.mock.calls.map((c) => c[0])).toEqual(["4280589", "6444417"]);
  });

  it("reads the place's representations once, shared with volume_search's own lookup", async () => {
    serve({ "4280589": BOJNICE, "6444417": BAJMOCZ }, { Bojnice: [SELF, EARLIER] });

    await placeIdToRepIds("4280589");
    await sameSitePlaces("4280589");

    expect(mockGetPlaceReps.mock.calls.filter((c) => c[0] === "4280589")).toHaveLength(1);
  });

  it("drops a nearby place that is valid today, so a neighbouring town across a border is not merged", async () => {
    const stillExists: PlaceRep[] = [{ ...BAJMOCZ[0], dateRange: "+1993/" }];
    serve({ "4280589": BOJNICE, "6444417": stillExists }, { Bojnice: [SELF, EARLIER] });

    expect(await sameSitePlaces("4280589")).toEqual([]);
  });

  it("drops a nearby place with a representation valid at every date", async () => {
    const undated: PlaceRep[] = [BAJMOCZ[0], { placeRepId: "1", fullName: "Bajmócz", names: ["Bojnice"] }];
    serve({ "4280589": BOJNICE, "6444417": undated }, { Bojnice: [SELF, EARLIER] });

    expect(await sameSitePlaces("4280589")).toEqual([]);
  });

  it("drops a town-level hit farther than 2 km away, unrounded", async () => {
    // About 2.3 km north: 2 once rounded, more than 2 as measured.
    const moved = { ...EARLIER, latitude: 48.8022, longitude: 18.58333 };
    serve({ "4280589": BOJNICE, "6444417": BAJMOCZ }, { Bojnice: [SELF, moved] });

    expect(await sameSitePlaces("4280589")).toEqual([]);
  });

  it("drops a nearby hit that is not town-level", async () => {
    serve({ "4280589": BOJNICE, "6444417": BAJMOCZ }, { Bojnice: [SELF, { ...EARLIER, type: "County" }] });

    expect(await sameSitePlaces("4280589")).toEqual([]);
  });

  describe("a church's parish", () => {
    // A parish place at the same spot as the town its registers are filed under,
    // which is valid today. Synthetic names.
    const PARISH: PlaceRep[] = [
      { placeRepId: "501", fullName: "Saint-Lin, Oldtown, Oldcounty, Quebec, Canada", names: ["Saint-Lin"] },
    ];
    const TOWN: PlaceRep[] = [
      { placeRepId: "601", fullName: "Saint-Lin-de-Oldtown, Newcounty, Quebec, Canada", dateRange: "+1855/", names: ["Saint-Lin-de-Oldtown"] },
      { placeRepId: "602", fullName: "Saint-Lin, Oldtown, Quebec, Canada", dateRange: "+1855/", names: ["Saint-Lin"] },
    ];
    const PARISH_HIT = hit({ placeId: "100", placeRepId: "501", fullName: PARISH[0]!.fullName!, type: "Catholic Parish", latitude: 45.1895, longitude: -73.404 });
    const TOWN_HIT = hit({ placeId: "200", placeRepId: "602", fullName: TOWN[1]!.fullName!, type: "City", latitude: 45.1894, longitude: -73.404 });

    it("finds the town at the same spot, though it is valid today", async () => {
      serve({ "100": PARISH, "200": TOWN }, { "Saint-Lin": [PARISH_HIT, TOWN_HIT] });

      expect(await sameSitePlaces("100")).toEqual([
        { placeId: "200", fullNames: [TOWN[0]!.fullName, TOWN[1]!.fullName], repIds: ["601", "602"] },
      ]);
    });

    it("finds it for the other three church parish types too", async () => {
      for (const type of ["Anglican Parish", "Lutheran Parish", "Protestant Parish"]) {
        __clearPlaceResolverCachesForTests();
        serve({ "100": PARISH, "200": TOWN }, { "Saint-Lin": [{ ...PARISH_HIT, type }, TOWN_HIT] });
        expect((await sameSitePlaces("100")).map((p) => p.placeId)).toEqual(["200"]);
      }
    });

    it("adds nothing for a plain Parish, a jurisdiction, or a Place of Worship", async () => {
      for (const type of ["Parish", "Place of Worship"]) {
        __clearPlaceResolverCachesForTests();
        serve({ "100": PARISH, "200": TOWN }, { "Saint-Lin": [{ ...PARISH_HIT, type }, TOWN_HIT] });
        expect(await sameSitePlaces("100")).toEqual([]);
      }
    });

    it("still drops a town farther than 2 km, one that shares no name, one not town-level, or one inside the parish", async () => {
      serve({ "100": PARISH, "200": TOWN }, { "Saint-Lin": [PARISH_HIT, { ...TOWN_HIT, latitude: 45.215 }] });
      expect(await sameSitePlaces("100")).toEqual([]);

      __clearPlaceResolverCachesForTests();
      const otherName: PlaceRep[] = [{ ...TOWN[0]! }];
      serve({ "100": PARISH, "200": otherName }, { "Saint-Lin": [PARISH_HIT, TOWN_HIT] });
      expect(await sameSitePlaces("100")).toEqual([]);

      __clearPlaceResolverCachesForTests();
      serve({ "100": PARISH, "200": TOWN }, { "Saint-Lin": [PARISH_HIT, { ...TOWN_HIT, type: "District" }] });
      expect(await sameSitePlaces("100")).toEqual([]);

      __clearPlaceResolverCachesForTests();
      serve({ "100": PARISH, "200": TOWN }, { "Saint-Lin": [PARISH_HIT, { ...TOWN_HIT, fullName: `Saint-Lin, ${PARISH[0]!.fullName}` }] });
      expect(await sameSitePlaces("100")).toEqual([]);
    });
  });

  it("adds nothing for a place that is not itself town-level", async () => {
    serve({ "4280589": BOJNICE, "6444417": BAJMOCZ }, { Bojnice: [{ ...SELF, type: "District" }, EARLIER] });

    expect(await sameSitePlaces("4280589")).toEqual([]);
  });

  it("drops nearby hits above or inside the place by full name", async () => {
    const parent = hit({ placeId: "999", placeRepId: "998", fullName: "Prievidza, Slovakia", type: "Town", latitude: 48.78, longitude: 18.59 });
    const child = hit({ placeId: "997", placeRepId: "996", fullName: "Kúty, Bojnice, Prievidza, Slovakia", type: "Village", latitude: 48.785, longitude: 18.585 });
    const old = (id: string): PlaceRep[] => [{ placeRepId: id, dateRange: "/+1918", names: ["Bojnice"] }];
    serve({ "4280589": BOJNICE, "999": old("998"), "997": old("996") }, { Bojnice: [SELF, parent, child] });

    expect(await sameSitePlaces("4280589")).toEqual([]);
  });

  it("drops a nearby town whose representations share none of the place's names", async () => {
    const neighbour: PlaceRep[] = [{ ...BAJMOCZ[0], names: ["Bajmócz"] }];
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

  it("keeps the three lowest placeIds whatever order the search returned them in", async () => {
    const ids = ["40", "7", "300", "5", "2"];
    const near = ids.map((id) =>
      hit({ placeId: id, placeRepId: `r${id}`, fullName: `Bojnice ${id}, Somewhere`, latitude: 48.7816, longitude: 18.5834 }),
    );
    const reps = Object.fromEntries(
      ids.map((id) => [id, [{ placeRepId: `r${id}`, fullName: `Bojnice ${id}, Somewhere`, dateRange: "/+1918", names: ["Bojnice"] }]]),
    );
    serve({ "4280589": BOJNICE, ...reps }, { Bojnice: [SELF, ...near] });

    const found = await sameSitePlaces("4280589");
    expect(found).toHaveLength(SAME_SITE_MAX_PLACES);
    expect(found.map((p) => p.placeId)).toEqual(["2", "5", "7"]);
  });

  it("answers empty, without throwing, when the Places API fails", async () => {
    mockGetPlaceReps.mockRejectedValue(new Error("503 Service Unavailable"));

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
    mockGetPlaceReps.mockRejectedValue(markFsRefusal(new Error("budget spent")));

    const error = await sameSitePlaces("4280589").catch((e: unknown) => e);
    expect(isFsBudgetExhausted(error)).toBe(true);
  });
});
