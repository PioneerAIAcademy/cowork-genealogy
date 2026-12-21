// The persistent image ARK of one page of a film, for `image_read` by imageId.

import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { fsFetchWithTimeout } from "./fs-fetch.js";
import { fetchImageNode } from "./fs-image-fetch.js";
import { bareFilm, findDocumentImageArk, IMAGE_ID_PATTERN } from "./ark.js";

/** The film viewer's own film listing: one image ARK per image, in film order. */
export const FILM_DATA_URL = "https://www.familysearch.org/search/filmdatainfo/film-data";

/** One listing is about 70 bytes an image (100 KB and 0.5 to 1 s for a film of
 *  1,504, measured); this is a hang-catcher, as the image read runs beside it. */
const FILM_DATA_TIMEOUT_MS = 10_000;

/** Films whose listings are kept. A listing is a list of ARK ids, the same for
 *  every user (it answers with no credential at all), so one process-wide cache
 *  serves every caller. Oldest out first. */
export const FILM_LISTINGS_KEPT = 16;

/** Pages whose checked answer is kept: the ARK, or `null` when no listing entry
 *  checked for it names it. A crop of the same page then asks nothing. Oldest
 *  out first. */
export const PAGE_ANSWERS_KEPT = 512;

/** Listing entries checked for one page: the first, then up to two more, each
 *  moved by how far the last one's resolver said it was off. A gap in a film's
 *  numbering moves every later page back by the number of missing images. */
export const CANDIDATES_CHECKED = 3;

/** DGS numbers are nine digits; FamilySearch answers a film by that spelling. */
const DGS_DIGITS = 9;

const listings = new Map<string, string[]>();
const pendingListings = new Map<string, Promise<string[] | undefined>>();
const pageAnswers = new Map<string, string | null>();
/** Per film, how many places its last found page sat before its number in the
 *  listing: where the next page's first check starts. */
const filmShifts = new Map<string, number>();

function keep<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key);
  if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** The film's image ARKs in film order, or undefined. One request per film at
 *  a time: a second read of the film waits on the first. Only a whole, usable
 *  listing is kept: a failure is asked again on the next read. */
function filmImageArks(film: string, principal: Principal): Promise<string[] | undefined> {
  const kept = listings.get(film);
  if (kept) return Promise.resolve(kept);
  const pending = pendingListings.get(film);
  if (pending) return pending;
  const request = fetchFilmImageArks(film, principal).then((arks) => {
    pendingListings.delete(film);
    if (arks) keep(listings, film, arks, FILM_LISTINGS_KEPT);
    return arks;
  });
  pendingListings.set(film, request);
  return request;
}

async function fetchFilmImageArks(film: string, principal: Principal): Promise<string[] | undefined> {
  try {
    const response = await fsFetchWithTimeout(
      principal,
      FILM_DATA_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": BROWSER_USER_AGENT },
        body: JSON.stringify({
          type: "film-data",
          args: { dgsNum: film.padStart(DGS_DIGITS, "0"), state: {}, locale: "en" },
        }),
      },
      FILM_DATA_TIMEOUT_MS,
    );
    if (!response.ok) {
      // An unread body holds its socket until it is collected.
      await response.text().catch(() => "");
      return undefined;
    }
    const body = (await response.json()) as { dgsNum?: unknown; images?: unknown } | null;
    if (body === null || typeof body !== "object" || !Array.isArray(body.images)) return undefined;
    if (body.dgsNum !== undefined && bareFilm(body.dgsNum) !== film) return undefined;
    const arks: string[] = [];
    for (const entry of body.images) {
      const ark = typeof entry === "string" ? findDocumentImageArk(entry) : undefined;
      // One unreadable entry would shift every later page onto the wrong ARK.
      if (!ark) return undefined;
      arks.push(ark);
    }
    return arks.length > 0 ? arks : undefined;
  } catch {
    return undefined;
  }
}

/** An image id as film and place, leading zeros dropped, or undefined. */
function filmAndPlace(imageId: string): { film: string; place: number } | undefined {
  if (!IMAGE_ID_PATTERN.test(imageId)) return undefined;
  const [film, sequence] = imageId.split("_");
  const place = Number(sequence);
  if (bareFilm(film) === "" || !Number.isSafeInteger(place) || place < 1) return undefined;
  return { film: bareFilm(film), place };
}

/**
 * The persistent image ARK (`ark:/61903/3:1:…`) of the page an imageId names,
 * or undefined.
 *
 * The film's listing gives the ARK at the imageId's place, `images[sequence - 1]`.
 * A film whose numbering has a gap shifts every later place, so an ARK is
 * reported only when its own resolver names the same film and place
 * (`fetchImageNode`), leading zeros aside. When it names another place on the
 * film, the entry moved by that difference is checked next, at most
 * `CANDIDATES_CHECKED` entries in all and none twice. The first check starts
 * from the shift the film's last found page had, and within the listing, since
 * a gap also shortens it. A checked answer is kept per page; a failed request
 * is not. Never throws and never fails the read.
 */
export async function lookUpFilmImageArk(imageId: string, principal: Principal): Promise<string | undefined> {
  const page = filmAndPlace(imageId);
  if (!page) return undefined;
  const key = `${page.film}_${page.place}`;
  const answered = pageAnswers.get(key);
  if (answered !== undefined) return answered ?? undefined;

  const arks = await filmImageArks(page.film, principal);
  if (!arks) return undefined;
  const tried = new Set<number>();
  let index = Math.max(0, Math.min(page.place - 1 - (filmShifts.get(page.film) ?? 0), arks.length - 1));
  for (let attempt = 0; attempt < CANDIDATES_CHECKED; attempt++) {
    const ark = arks[index];
    if (!ark || tried.has(index)) break;
    tried.add(index);
    const node = await fetchImageNode(`https://familysearch.org/${ark}`, principal);
    if (!node) return undefined;
    const named = filmAndPlace(node.name);
    if (named === undefined || named.film !== page.film) break;
    if (named.place === page.place) {
      keep(pageAnswers, key, ark, PAGE_ANSWERS_KEPT);
      keep(filmShifts, page.film, page.place - 1 - index, FILM_LISTINGS_KEPT);
      return ark;
    }
    index -= named.place - page.place;
  }
  keep(pageAnswers, key, null, PAGE_ANSWERS_KEPT);
  return undefined;
}

/** Forget every kept listing and answer (tests). */
export function __resetFilmListingsForTests(): void {
  listings.clear();
  pendingListings.clear();
  pageAnswers.clear();
  filmShifts.clear();
}
