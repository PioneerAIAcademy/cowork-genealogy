import { LOCAL } from "../../src/auth/principal.js";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

import { getValidToken } from "../../src/auth/refresh.js";
import { BROWSER_USER_AGENT } from "../../src/constants.js";
import {
  CANDIDATES_CHECKED,
  FILM_DATA_URL,
  FILM_LISTINGS_KEPT,
  lookUpFilmImageArk,
  __resetFilmListingsForTests,
} from "../../src/utils/film-image-ark.js";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const FILM = "000000001";
/** Image ARKs as the film listing gives them: resolver URLs ending /image.xml. */
const IDS = ["AAAA-AAAA-AAA1", "AAAA-AAAA-AAA2", "AAAA-AAAA-AAA3"];
const listingEntry = (id: string) => `https://familysearch.org/ark:/61903/3:1:${id}/image.xml`;

function jsonResponse(body: unknown, status = 200) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
    json: async () => JSON.parse(text),
    text: async () => text,
  };
}

const listing = (film = FILM, ids = IDS) =>
  jsonResponse({ type: "film", dgsNum: film, images: ids.map(listingEntry), catalogs: null });
const node = (name: string) => jsonResponse({ name, apid: "TH-1-2-3-4", childCount: 0 });

/** Answer by URL, so a test states what each endpoint says, not the call order. */
function answer(byUrl: (url: string, init: RequestInit) => unknown) {
  mockFetch.mockImplementation(async (url: string, init: RequestInit) => byUrl(String(url), init));
}

const filmDataCalls = () => mockFetch.mock.calls.filter(([url]) => String(url) === FILM_DATA_URL);
/** The image ARK ids whose resolver was asked, in order. */
const resolverCalls = () =>
  mockFetch.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url !== FILM_DATA_URL)
    .map((url) => url.match(/3:1:([A-Z0-9-]+)/)?.[1]);

/**
 * A film whose numbering has gaps: `places[i]` is the image number the i-th
 * listing entry's resolver names, so a missing number is a gap.
 */
function gappedFilm(places: number[]) {
  const ids = places.map((p) => `GAPS-GAPS-${String(p).padStart(3, "0")}`);
  answer((url) => {
    if (url === FILM_DATA_URL) return listing(FILM, ids);
    const i = ids.findIndex((id) => url.includes(id));
    return node(`${FILM}_${String(places[i]).padStart(5, "0")}`);
  });
  return (place: number) => `ark:/61903/3:1:GAPS-GAPS-${String(place).padStart(3, "0")}`;
}

beforeEach(() => {
  mockFetch.mockReset();
  vi.mocked(getValidToken).mockReset();
  vi.mocked(getValidToken).mockResolvedValue("test-token");
  __resetFilmListingsForTests();
});

describe("lookUpFilmImageArk", () => {
  it("returns the ARK at the image's place on its film, once its resolver names the image", async () => {
    answer((url) => (url === FILM_DATA_URL ? listing() : node(`${FILM}_00002`)));

    expect(await lookUpFilmImageArk(`${FILM}_00002`, LOCAL)).toBe("ark:/61903/3:1:AAAA-AAAA-AAA2");

    const [url, init] = filmDataCalls()[0] as [string, RequestInit];
    expect(url).toBe(FILM_DATA_URL);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      type: "film-data",
      args: { dgsNum: FILM, state: {}, locale: "en" },
    });
    const headers = new Headers(init.headers as HeadersInit);
    expect(headers.get("User-Agent")).toBe(BROWSER_USER_AGENT);
    expect(headers.get("Content-Type")).toBe("application/json");
    const verify = mockFetch.mock.calls.find(([u]) => String(u) !== FILM_DATA_URL);
    expect(String(verify?.[0])).toBe("https://familysearch.org/ark:/61903/3:1:AAAA-AAAA-AAA2");
  });

  it("returns nothing when the resolver names another image, as a gap in the film's numbering would", async () => {
    answer((url) => (url === FILM_DATA_URL ? listing() : node(`${FILM}_00003`)));

    expect(await lookUpFilmImageArk(`${FILM}_00002`, LOCAL)).toBeUndefined();
  });

  it("returns nothing for an image past the film's last image, once the last entry's resolver names that image", async () => {
    answer((url) => (url === FILM_DATA_URL ? listing() : node(`${FILM}_0000${IDS.findIndex((id) => url.endsWith(id)) + 1}`)));

    expect(await lookUpFilmImageArk(`${FILM}_00004`, LOCAL)).toBeUndefined();
    expect(resolverCalls()).toEqual(["AAAA-AAAA-AAA3"]);
  });

  it.each([
    ["sequence 0", `${FILM}_00000`],
  ])("returns nothing for an image %s, asking no resolver", async (_label, imageId) => {
    answer((url) => (url === FILM_DATA_URL ? listing() : node(imageId)));

    expect(await lookUpFilmImageArk(imageId, LOCAL)).toBeUndefined();
    expect(mockFetch.mock.calls.every(([url]) => String(url) === FILM_DATA_URL)).toBe(true);
  });

  it("refuses a malformed image id without asking anything", async () => {
    expect(await lookUpFilmImageArk("not-an-id", LOCAL)).toBeUndefined();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["a 404", () => jsonResponse({ error: "not found" }, 404)],
    ["a 403", () => jsonResponse({ incidentId: "x" }, 403)],
    ["no images list", () => jsonResponse({ dgsNum: FILM })],
    ["an empty images list", () => listing(FILM, [])],
    ["another film's listing", () => listing("000000002")],
    ["an entry that is not an image ARK", () => jsonResponse({ dgsNum: FILM, images: [listingEntry(IDS[0]), "junk", listingEntry(IDS[2])] })],
    ["a network failure", () => { throw new TypeError("fetch failed"); }],
  ])("returns nothing on %s, without throwing", async (_label, listingAnswer) => {
    answer((url) => (url === FILM_DATA_URL ? listingAnswer() : node(`${FILM}_00002`)));

    await expect(lookUpFilmImageArk(`${FILM}_00002`, LOCAL)).resolves.toBeUndefined();
  });

  it("returns nothing when the resolver refuses, without throwing", async () => {
    answer((url) => (url === FILM_DATA_URL ? listing() : jsonResponse({ message: "Access to artifact denied" }, 403)));

    await expect(lookUpFilmImageArk(`${FILM}_00002`, LOCAL)).resolves.toBeUndefined();
  });

  it("asks for a film's listing once, and again after a failure", async () => {
    answer((url) => (url === FILM_DATA_URL ? listing() : node(url.endsWith("AAA1") ? `${FILM}_00001` : `${FILM}_00003`)));

    expect(await lookUpFilmImageArk(`${FILM}_00001`, LOCAL)).toBe("ark:/61903/3:1:AAAA-AAAA-AAA1");
    expect(await lookUpFilmImageArk(`${FILM}_00003`, LOCAL)).toBe("ark:/61903/3:1:AAAA-AAAA-AAA3");
    expect(filmDataCalls()).toHaveLength(1);

    const other = "000000002";
    answer((url) => (url === FILM_DATA_URL ? jsonResponse({}, 500) : node(`${other}_00001`)));
    expect(await lookUpFilmImageArk(`${other}_00001`, LOCAL)).toBeUndefined();
    answer((url) => (url === FILM_DATA_URL ? listing(other) : node(`${other}_00001`)));
    expect(await lookUpFilmImageArk(`${other}_00001`, LOCAL)).toBe("ark:/61903/3:1:AAAA-AAAA-AAA1");
    expect(filmDataCalls()).toHaveLength(3);
  });

  it(`keeps at most ${FILM_LISTINGS_KEPT} films' listings, dropping the oldest`, async () => {
    const film = (n: number) => String(n).padStart(9, "0");
    // Film n's listing holds AAAA-<n>-1 and AAAA-<n>-2; each resolver names its own place.
    answer((url, init) => {
      if (url !== FILM_DATA_URL) {
        const [, n, p] = /AAAA-(\d+)-(\d+)$/.exec(url) ?? [];
        return node(`${film(Number(n))}_0000${p}`);
      }
      const asked = Number(JSON.parse(init.body as string).args.dgsNum);
      return listing(film(asked), [`AAAA-${asked}-1`, `AAAA-${asked}-2`]);
    });

    for (let n = 1; n <= FILM_LISTINGS_KEPT + 1; n++) await lookUpFilmImageArk(`${film(n)}_00001`, LOCAL);
    expect(filmDataCalls()).toHaveLength(FILM_LISTINGS_KEPT + 1);

    // The newest film's listing is kept: its second page asks no listing.
    expect(await lookUpFilmImageArk(`${film(FILM_LISTINGS_KEPT + 1)}_00002`, LOCAL)).toBe(
      `ark:/61903/3:1:AAAA-${FILM_LISTINGS_KEPT + 1}-2`,
    );
    expect(filmDataCalls()).toHaveLength(FILM_LISTINGS_KEPT + 1);

    // The oldest was dropped: its second page asks for the listing again.
    expect(await lookUpFilmImageArk(`${film(1)}_00002`, LOCAL)).toBe("ark:/61903/3:1:AAAA-1-2");
    expect(filmDataCalls()).toHaveLength(FILM_LISTINGS_KEPT + 2);
  });

  it("asks nothing for a page already answered, found or not", async () => {
    answer((url) => (url === FILM_DATA_URL ? listing() : node(url.endsWith("AAA1") ? `${FILM}_00001` : `${FILM}_00003`)));

    expect(await lookUpFilmImageArk(`${FILM}_00001`, LOCAL)).toBe("ark:/61903/3:1:AAAA-AAAA-AAA1");
    expect(await lookUpFilmImageArk(`${FILM}_00002`, LOCAL)).toBeUndefined(); // resolver names another page
    expect(await lookUpFilmImageArk(`${FILM}_00009`, LOCAL)).toBeUndefined(); // past the film's end
    const asked = mockFetch.mock.calls.length;

    expect(await lookUpFilmImageArk(`${FILM}_00001`, LOCAL)).toBe("ark:/61903/3:1:AAAA-AAAA-AAA1");
    expect(await lookUpFilmImageArk(`${FILM}_00002`, LOCAL)).toBeUndefined();
    expect(await lookUpFilmImageArk(`${FILM}_00009`, LOCAL)).toBeUndefined();
    expect(mockFetch.mock.calls.length).toBe(asked);
  });

  it("asks the resolver again after it failed, rather than keeping the failure", async () => {
    let refuse = true;
    answer((url) =>
      url === FILM_DATA_URL ? listing() : refuse ? jsonResponse({ message: "busy" }, 503) : node(`${FILM}_00002`),
    );

    expect(await lookUpFilmImageArk(`${FILM}_00002`, LOCAL)).toBeUndefined();
    refuse = false;
    expect(await lookUpFilmImageArk(`${FILM}_00002`, LOCAL)).toBe("ark:/61903/3:1:AAAA-AAAA-AAA2");
  });

  it("sends one listing request for reads of one film at the same time, and a new one after it failed", async () => {
    let fail = true;
    answer(async (url) => {
      if (url !== FILM_DATA_URL) return node(url.endsWith("AAA1") ? `${FILM}_00001` : `${FILM}_00002`);
      await new Promise((r) => setTimeout(r, 20));
      return fail ? jsonResponse({}, 500) : listing();
    });

    const failed = await Promise.all([1, 2].map((n) => lookUpFilmImageArk(`${FILM}_0000${n}`, LOCAL)));
    expect(failed).toEqual([undefined, undefined]);
    expect(filmDataCalls()).toHaveLength(1);

    fail = false;
    const found = await Promise.all([1, 2].map((n) => lookUpFilmImageArk(`${FILM}_0000${n}`, LOCAL)));
    expect(found).toEqual(["ark:/61903/3:1:AAAA-AAAA-AAA1", "ark:/61903/3:1:AAAA-AAAA-AAA2"]);
    expect(filmDataCalls()).toHaveLength(2);
  });

  it("finds a page after a gap in the film's numbering by stepping back by the difference its resolver gives", async () => {
    const arkOf = gappedFilm([1, 2, 4, 5]); // image 3 is missing

    expect(await lookUpFilmImageArk(`${FILM}_00004`, LOCAL)).toBe(arkOf(4));
    expect(resolverCalls()).toEqual(["GAPS-GAPS-005", "GAPS-GAPS-004"]);
    expect(await lookUpFilmImageArk(`${FILM}_00002`, LOCAL)).toBe(arkOf(2));
  });

  it("finds the film's last page when a gap has made the listing shorter than its numbering", async () => {
    const arkOf = gappedFilm([1, 2, 4, 5]);

    expect(await lookUpFilmImageArk(`${FILM}_00005`, LOCAL)).toBe(arkOf(5));
  });

  it("returns nothing for the missing image itself, checking no place twice", async () => {
    gappedFilm([1, 2, 4, 5]);

    expect(await lookUpFilmImageArk(`${FILM}_00003`, LOCAL)).toBeUndefined();
    expect(resolverCalls()).toEqual(["GAPS-GAPS-004", "GAPS-GAPS-002"]);
  });

  it(`checks at most ${CANDIDATES_CHECKED} places, finding a page on the last of them`, async () => {
    const arkOf = gappedFilm([1, 3, 4, 6, 7, 9]); // images 2, 5 and 8 are missing

    expect(await lookUpFilmImageArk(`${FILM}_00007`, LOCAL)).toBe(arkOf(7));
    expect(resolverCalls()).toEqual(["GAPS-GAPS-009", "GAPS-GAPS-006", "GAPS-GAPS-007"]);
  });

  it(`returns nothing, and keeps that, when ${CANDIDATES_CHECKED} places have not found the page`, async () => {
    gappedFilm([1, 3, 4, 6, 8, 9]); // images 2, 5 and 7 are missing

    expect(await lookUpFilmImageArk(`${FILM}_00007`, LOCAL)).toBeUndefined();
    expect(resolverCalls()).toHaveLength(CANDIDATES_CHECKED);
    const asked = mockFetch.mock.calls.length;
    expect(await lookUpFilmImageArk(`${FILM}_00007`, LOCAL)).toBeUndefined();
    expect(mockFetch.mock.calls.length).toBe(asked);
  });

  it("starts the next page of the film from the shift its last found page had", async () => {
    const arkOf = gappedFilm([1, 2, 4, 5, 6, 7]);

    expect(await lookUpFilmImageArk(`${FILM}_00005`, LOCAL)).toBe(arkOf(5));
    expect(resolverCalls()).toEqual(["GAPS-GAPS-006", "GAPS-GAPS-005"]);
    expect(await lookUpFilmImageArk(`${FILM}_00006`, LOCAL)).toBe(arkOf(6));
    expect(resolverCalls().slice(2)).toEqual(["GAPS-GAPS-006"]);
    // A page before the gap still checks out, one entry further on.
    expect(await lookUpFilmImageArk(`${FILM}_00002`, LOCAL)).toBe(arkOf(2));
  });

  it("returns nothing and keeps nothing when a later check's resolver fails, so the next read asks again", async () => {
    const places = [1, 2, 4, 5];
    const ids = places.map((p) => `GAPS-GAPS-00${p}`);
    let refuse = true;
    answer((url) => {
      if (url === FILM_DATA_URL) return listing(FILM, ids);
      const i = ids.findIndex((id) => url.includes(id));
      if (places[i] === 4 && refuse) return jsonResponse({ message: "busy" }, 503);
      return node(`${FILM}_0000${places[i]}`);
    });

    expect(await lookUpFilmImageArk(`${FILM}_00004`, LOCAL)).toBeUndefined();
    refuse = false;
    expect(await lookUpFilmImageArk(`${FILM}_00004`, LOCAL)).toBe("ark:/61903/3:1:GAPS-GAPS-004");
  });

  it("returns nothing, and keeps that, when a later check's resolver names another film", async () => {
    const ids = ["GAPS-GAPS-001", "GAPS-GAPS-002", "GAPS-GAPS-004", "GAPS-GAPS-005"];
    answer((url) => {
      if (url === FILM_DATA_URL) return listing(FILM, ids);
      return url.includes("GAPS-GAPS-005") ? node(`${FILM}_00005`) : node("000000002_00004");
    });

    expect(await lookUpFilmImageArk(`${FILM}_00004`, LOCAL)).toBeUndefined();
    expect(resolverCalls()).toEqual(["GAPS-GAPS-005", "GAPS-GAPS-004"]);
    const asked = mockFetch.mock.calls.length;
    expect(await lookUpFilmImageArk(`${FILM}_00004`, LOCAL)).toBeUndefined();
    expect(mockFetch.mock.calls.length).toBe(asked);
  });

  it("matches an image id written without leading zeros to the padded film and name", async () => {
    // FamilySearch spells the film and the name padded; the caller may not.
    answer((url) => (url === FILM_DATA_URL ? listing() : node(`${FILM}_00002`)));

    expect(await lookUpFilmImageArk("1_2", LOCAL)).toBe("ark:/61903/3:1:AAAA-AAAA-AAA2");
    const [, init] = filmDataCalls()[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).args.dgsNum).toBe(FILM);
    // One page however it is spelled: the padded id is already answered.
    const asked = mockFetch.mock.calls.length;
    expect(await lookUpFilmImageArk(`${FILM}_00002`, LOCAL)).toBe("ark:/61903/3:1:AAAA-AAAA-AAA2");
    expect(mockFetch.mock.calls.length).toBe(asked);
  });
});
