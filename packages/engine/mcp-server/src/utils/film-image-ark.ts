// The persistent image ARK of one page of a film, for `image_read` by imageId.

import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { fsFetchWithTimeout } from "./fs-fetch.js";
import { fetchImageNode } from "./fs-image-fetch.js";
import { findDocumentImageArk, IMAGE_ID_PATTERN } from "./ark.js";

/** The film viewer's own film listing: one image ARK per image, in film order. */
export const FILM_DATA_URL = "https://www.familysearch.org/search/filmdatainfo/film-data";

/** One listing is about 70 bytes an image (100 KB and 0.5 to 1 s for a film of
 *  1,504, measured); this is a hang-catcher, as the image read runs beside it. */
const FILM_DATA_TIMEOUT_MS = 10_000;

/** Films whose listings are kept. A listing is a list of ARK ids, the same for
 *  every user (it answers with no credential at all), so one process-wide cache
 *  serves every caller. Oldest out first. */
export const FILM_LISTINGS_KEPT = 16;

const listings = new Map<string, string[]>();

function remember(film: string, arks: string[]): void {
  listings.delete(film);
  if (listings.size >= FILM_LISTINGS_KEPT) {
    const oldest = listings.keys().next().value;
    if (oldest !== undefined) listings.delete(oldest);
  }
  listings.set(film, arks);
}

/** The film's image ARKs in film order, or undefined. Only a whole, usable
 *  listing is kept: a failure is asked again on the next read. */
async function filmImageArks(film: string, principal: Principal): Promise<string[] | undefined> {
  const kept = listings.get(film);
  if (kept) return kept;
  try {
    const response = await fsFetchWithTimeout(
      principal,
      FILM_DATA_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": BROWSER_USER_AGENT },
        body: JSON.stringify({ type: "film-data", args: { dgsNum: film, state: {}, locale: "en" } }),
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
    if (body.dgsNum !== undefined && body.dgsNum !== film) return undefined;
    const arks: string[] = [];
    for (const entry of body.images) {
      const ark = typeof entry === "string" ? findDocumentImageArk(entry) : undefined;
      // One unreadable entry would shift every later page onto the wrong ARK.
      if (!ark) return undefined;
      arks.push(ark);
    }
    if (arks.length === 0) return undefined;
    remember(film, arks);
    return arks;
  } catch {
    return undefined;
  }
}

/**
 * The persistent image ARK (`ark:/61903/3:1:…`) of the page an imageId names,
 * or undefined.
 *
 * The film's listing gives the ARK at the imageId's place, `images[sequence - 1]`.
 * A film whose numbering has a gap shifts every later place, so the ARK is
 * reported only when its own resolver names this imageId (`fetchImageNode`).
 * Never throws and never fails the read.
 */
export async function lookUpFilmImageArk(imageId: string, principal: Principal): Promise<string | undefined> {
  if (!IMAGE_ID_PATTERN.test(imageId)) return undefined;
  const [film, sequence] = imageId.split("_");
  const place = Number(sequence);
  if (!Number.isSafeInteger(place) || place < 1) return undefined;
  const arks = await filmImageArks(film, principal);
  const ark = arks?.[place - 1];
  if (!ark) return undefined;
  const node = await fetchImageNode(`https://familysearch.org/${ark}`, principal);
  return node?.name === imageId ? ark : undefined;
}

/** Forget every kept listing (tests). */
export function __resetFilmListingsForTests(): void {
  listings.clear();
}
