import { LOCAL } from "../../src/auth/principal.js";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

import { getValidToken } from "../../src/auth/refresh.js";
import { BROWSER_USER_AGENT } from "../../src/constants.js";
import {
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

  it.each([
    ["past the film's last image", `${FILM}_00004`],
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
    answer((url, init) => {
      if (url !== FILM_DATA_URL) return node(`${film(Number(/AAA(\d+)$/.exec(url)?.[1] ?? 0))}_00001`);
      const asked = JSON.parse(init.body as string).args.dgsNum as string;
      return listing(asked, [`AAAA-AAAA-AAA${Number(asked)}`]);
    });

    for (let n = 1; n <= FILM_LISTINGS_KEPT + 1; n++) await lookUpFilmImageArk(`${film(n)}_00001`, LOCAL);
    expect(filmDataCalls()).toHaveLength(FILM_LISTINGS_KEPT + 1);

    await lookUpFilmImageArk(`${film(FILM_LISTINGS_KEPT + 1)}_00001`, LOCAL);
    expect(filmDataCalls()).toHaveLength(FILM_LISTINGS_KEPT + 1);

    await lookUpFilmImageArk(`${film(1)}_00001`, LOCAL);
    expect(filmDataCalls()).toHaveLength(FILM_LISTINGS_KEPT + 2);
  });
});
