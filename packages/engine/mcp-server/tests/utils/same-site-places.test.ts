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

  describe("a district named for the town", () => {
    // The real places for Ormskirk, Lancashire, probed 2026-12-22 (#5314): the
    // town, its earlier place, and the civil registration district and poor law
    // union under which its 1794-1812 parish registers are catalogued.
    const name = "Ormskirk, Lancashire, England, United Kingdom";
    const TOWN: PlaceRep[] = [{ placeRepId: "2975021", fullName: name, dateRange: "+1801/", names: ["Ormskirk"] }];
    const OLD_TOWN: PlaceRep[] = [{ placeRepId: "10608926", fullName: "Ormskirk, Lancashire, England", dateRange: "+1189/+1801", names: ["Ormskirk"] }];
    const DISTRICT: PlaceRep[] = [{ placeRepId: "3041305", fullName: name, dateRange: "+1837/", names: ["Ormskirk"] }];
    const UNION: PlaceRep[] = [{ placeRepId: "3040478", fullName: name, dateRange: "+1834/+1930", names: ["Ormskirk"] }];
    const TOWN_HIT = hit({ placeId: "6140438", placeRepId: "2975021", fullName: name, type: "Town", latitude: 53.5708, longitude: -2.8862 });
    const OLD_HIT = hit({ placeId: "3482113", placeRepId: "10608926", fullName: "Ormskirk, Lancashire, England", type: "Town", latitude: 53.5692, longitude: -2.887459 });
    const DISTRICT_HIT = hit({ placeId: "6256026", placeRepId: "3041305", fullName: name, type: "Civil Registration District", latitude: 53.566501, longitude: -2.886899 });
    const UNION_HIT = hit({ placeId: "6256926", placeRepId: "3040478", fullName: name, type: "Poor Law Union", latitude: 53.566501, longitude: -2.886899 });
    const reps = { "6140438": TOWN, "3482113": OLD_TOWN, "6256026": DISTRICT, "6256926": UNION };

    it("keeps the district and the union, valid today or not, after the earlier town", async () => {
      serve(reps, { Ormskirk: [DISTRICT_HIT, UNION_HIT, TOWN_HIT, OLD_HIT] });

      expect(await sameSitePlaces("6140438")).toEqual([
        { placeId: "3482113", fullNames: ["Ormskirk, Lancashire, England"], repIds: ["10608926"] },
        { placeId: "6256026", fullNames: [name], repIds: ["3041305"], type: "Civil Registration District" },
        { placeId: "6256926", fullNames: [name], repIds: ["3040478"], type: "Poor Law Union" },
      ]);
    });

    it("keeps them for the earlier town too, by the full name of the town of its name at the same spot", async () => {
      serve(reps, { Ormskirk: [OLD_HIT, TOWN_HIT, DISTRICT_HIT, UNION_HIT] });

      expect(await sameSitePlaces("3482113")).toEqual([
        { placeId: "6256026", fullNames: [name], repIds: ["3041305"], type: "Civil Registration District" },
        { placeId: "6256926", fullNames: [name], repIds: ["3040478"], type: "Poor Law Union" },
      ]);
    });

    it("lets the present town borrow the earlier town's full name", async () => {
      const oldDistrict = { ...DISTRICT_HIT, fullName: "Ormskirk, Lancashire, England" };
      serve(reps, { Ormskirk: [TOWN_HIT, OLD_HIT, oldDistrict] });

      expect((await sameSitePlaces("6140438")).map((p) => p.placeId)).toEqual(["3482113", "6256026"]);
    });

    describe("a neighbouring town that still exists", () => {
      // Synthetic: two towns of one name across a border, both valid today,
      // and a district with the neighbour's full name.
      const HERE: PlaceRep[] = [{ placeRepId: "71", fullName: "Grenz, Ost, Landa", dateRange: "+1990/", names: ["Grenz"] }];
      const THERE: PlaceRep[] = [{ placeRepId: "81", fullName: "Grenz, West, Landb", dateRange: "+1990/", names: ["Grenz"] }];
      const DIST: PlaceRep[] = [{ placeRepId: "91", fullName: "Grenz, West, Landb", dateRange: "+1990/", names: ["Grenz"] }];
      const HERE_HIT = hit({ placeId: "70", placeRepId: "71", fullName: "Grenz, Ost, Landa", type: "Town", latitude: 50, longitude: 10 });
      const THERE_HIT = hit({ placeId: "80", placeRepId: "81", fullName: "Grenz, West, Landb", type: "Town", latitude: 50.005, longitude: 10 });
      const DIST_HIT = hit({ placeId: "90", placeRepId: "91", fullName: "Grenz, West, Landb", type: "Civil Registration District", latitude: 50.005, longitude: 10 });

      it("lends no full name, so its district is not searched", async () => {
        serve({ "70": HERE, "80": THERE, "90": DIST }, { Grenz: [HERE_HIT, THERE_HIT, DIST_HIT] });
        expect(await sameSitePlaces("70")).toEqual([]);
      });

      it("lends none when either side has an undated representation", async () => {
        const undated: PlaceRep[] = [{ placeRepId: "81", fullName: "Grenz, West, Landb", names: ["Grenz"] }];
        serve({ "70": HERE, "80": undated, "90": DIST }, { Grenz: [HERE_HIT, THERE_HIT, DIST_HIT] });
        expect(await sameSitePlaces("70")).toEqual([]);

        __clearPlaceResolverCachesForTests();
        const hereUndated: PlaceRep[] = [{ placeRepId: "71", fullName: "Grenz, Ost, Landa", names: ["Grenz"] }];
        serve({ "70": hereUndated, "80": THERE, "90": DIST }, { Grenz: [HERE_HIT, THERE_HIT, DIST_HIT] });
        expect(await sameSitePlaces("70")).toEqual([]);
      });

      it("still lends to a church's parish, whose registers are filed under its town", async () => {
        const PARISH: PlaceRep[] = [{ placeRepId: "61", fullName: "St Grenz, Ost, Landa", names: ["Grenz"] }];
        const PARISH_HIT = hit({ placeId: "60", placeRepId: "61", fullName: "St Grenz, Ost, Landa", type: "Catholic Parish", latitude: 50, longitude: 10 });
        serve({ "60": PARISH, "80": THERE, "90": DIST }, { Grenz: [PARISH_HIT, THERE_HIT, DIST_HIT] });

        expect((await sameSitePlaces("60")).map((p) => p.placeId)).toEqual(["80", "90"]);
      });
    });

    it("gives a place returned as two types the same answer in either order", async () => {
      const asDistrict = { ...OLD_HIT, placeId: "77", fullName: name, type: "Civil Registration District" };
      const asTown = { ...OLD_HIT, placeId: "77", fullName: name, type: "Town" };
      const today: PlaceRep[] = [{ placeRepId: "78", fullName: name, dateRange: "+1801/", names: ["Ormskirk"] }];
      const ended: PlaceRep[] = [{ placeRepId: "78", fullName: name, dateRange: "+1189/+1801", names: ["Ormskirk"] }];
      for (const [placeReps77, expected] of [[today, []], [ended, [{ placeId: "77", fullNames: [name], repIds: ["78"] }]]] as const) {
        for (const order of [[asDistrict, asTown], [asTown, asDistrict]]) {
          __clearPlaceResolverCachesForTests();
          serve({ "6140438": TOWN, "77": [...placeReps77] }, { Ormskirk: [TOWN_HIT, ...order] });
          expect(await sameSitePlaces("6140438")).toEqual(expected);
        }
      }
    });

    it("keeps a place's type when a town hit for it lies farther than 2 km", async () => {
      const farTown = { ...DISTRICT_HIT, type: "Town", latitude: 53.6 };
      serve(reps, { Ormskirk: [TOWN_HIT, farTown, DISTRICT_HIT] });

      expect(await sameSitePlaces("6140438")).toEqual([
        { placeId: "6256026", fullNames: [name], repIds: ["3041305"], type: "Civil Registration District" },
      ]);
    });

    it("takes no full name from a town of another name, or one farther than 2 km", async () => {
      const otherName = { ...TOWN_HIT, name: "Aughton" };
      serve(reps, { Ormskirk: [OLD_HIT, otherName, DISTRICT_HIT] });
      expect(await sameSitePlaces("3482113")).toEqual([]);

      __clearPlaceResolverCachesForTests();
      const far = { ...TOWN_HIT, latitude: 53.6 };
      serve(reps, { Ormskirk: [OLD_HIT, far, DISTRICT_HIT] });
      expect(await sameSitePlaces("3482113")).toEqual([]);
    });

    it("puts every town-level hit before a district, even one with a lower placeId", async () => {
      const lowDistrict = { ...DISTRICT_HIT, placeId: "5" };
      serve({ ...reps, "5": DISTRICT }, { Ormskirk: [lowDistrict, TOWN_HIT, OLD_HIT] });

      expect((await sameSitePlaces("6140438")).map((p) => p.placeId)).toEqual(["3482113", "5"]);
    });

    it("drops a district whose full name is not the town's, or that lies farther than 2 km", async () => {
      const otherName = { ...DISTRICT_HIT, fullName: "West Lancashire, Lancashire, England, United Kingdom" };
      serve(reps, { Ormskirk: [TOWN_HIT, otherName] });
      expect(await sameSitePlaces("6140438")).toEqual([]);

      __clearPlaceResolverCachesForTests();
      const far = { ...DISTRICT_HIT, latitude: 53.6 };
      serve(reps, { Ormskirk: [TOWN_HIT, far] });
      expect(await sameSitePlaces("6140438")).toEqual([]);
    });

    it("keeps one whose full name differs only in case", async () => {
      serve(reps, { Ormskirk: [TOWN_HIT, { ...DISTRICT_HIT, fullName: name.toUpperCase() }] });

      expect((await sameSitePlaces("6140438")).map((p) => p.placeId)).toEqual(["6256026"]);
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
