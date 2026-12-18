/**
 * Decide whether a FamilySearch Research Wiki page title is the HOME page of a
 * given standard place (issue #2486 item B, absorbed from issue #2078).
 *
 * The wiki names a sub-state page with its parent and usually a type word —
 * `Schuylkill County, Pennsylvania Genealogy`, `East Baton Rouge Parish,
 * Louisiana Genealogy`, `Barsebäck Parish, Malmöhus, Sweden Genealogy` — which
 * no slug grammar built from the standardPlace's leaf can produce. The title
 * comes from the wiki's own search ranking instead, and this module rejects the
 * ranked titles that are not this place's page.
 *
 * Two traps decide the rules, both measured against the live wiki 2026-10-12:
 *  - A near-tie between legally separate places: "St. Louis, Missouri" ranks
 *    `St. Louis City, Missouri Genealogy` and `St. Louis County, Missouri
 *    Genealogy` together, and both contain the leaf and the parent. Only the
 *    Places API `type` (Independent City) separates them, so a title whose
 *    leaf carries a type word is accepted only when that word fits the type.
 *  - The Places API type is not the wiki's word: East Baton Rouge is typed
 *    `County` but the wiki says `Parish` (Louisiana), and Alaska's equivalents
 *    are boroughs. `County` therefore also admits Parish and Borough.
 *  - `Municipality` admits `Parish` only in Norway, where FamilySearch keeps no
 *    parish place apart from the municipality, and only when nothing but a
 *    bracketed name comes between the leaf and the word (`Voss Parish,
 *    Hordaland, Norway Genealogy`, `Sigdal (Holem) Parish, Buskerud, Norway
 *    Genealogy`). Denmark's 1970–2006 municipalities are typed `Municipality`
 *    too, but each holds its namesake parish as a separate place (`Give, Give,
 *    Vejle, Denmark` inside `Give, Vejle, Denmark`), so `Give Parish, Vejle,
 *    Denmark Genealogy` is not Give's page (measured 2026-12-17).
 */

/**
 * Parents the wiki names differently from the Places API. Northern Ireland's six
 * counties are titled under pre-1922 Ireland (`County Antrim, Ireland Genealogy`;
 * every `County X, Northern Ireland Genealogy` 404s, measured 2026-10-19).
 */
const WIKI_PARENT_ALIASES: Record<string, string[]> = {
  "northern ireland": ["ireland"],
};

export type HomeTitleShape =
  | { ok: false }
  | { ok: true; typeWord: string | null; head: string };

/** Titles arrive percent-encoded for non-ASCII names (`Barseb%C3%A4ck`). */
export function decodeWikiTitle(title: string): string {
  try {
    return decodeURIComponent(title).normalize("NFC");
  } catch {
    return title.normalize("NFC");
  }
}

/**
 * The shape check, before any type lookup. `parts` is the standardPlace split
 * on commas. Accepted only when the title:
 *  - is a home page (`... Genealogy`);
 *  - starts with the leaf at a word boundary (`Gloucester` must not match
 *    `Gloucestershire`), with at most a type phrase after it;
 *  - names the place's DIRECT PARENT as its first container, with at most a
 *    type word after it (`Ulster County`). Any intermediate jurisdiction is not
 *    enough: `Los Angeles, Los Angeles County, California Genealogy` is the
 *    city's page and names the state, but its parent is the county, so it is
 *    never taken for Los Angeles County. Nor is `Washington, United States
 *    Genealogy`, the state's page, taken for a Washington County.
 */
export function homeTitleShape(title: string, parts: string[]): HomeTitleShape {
  const t = decodeWikiTitle(title).trim();
  const SUFFIX = " Genealogy";
  if (!t.endsWith(SUFFIX)) return { ok: false };
  const head = t.slice(0, -SUFFIX.length);
  const [first, ...rest] = head.split(",").map((s) => s.trim());
  const leaf = (parts[0] ?? "").trim().normalize("NFC");
  if (!leaf || !first) return { ok: false };
  if (!first.toLowerCase().startsWith(leaf.toLowerCase())) return { ok: false };
  const after = first.slice(leaf.length);
  if (after && !/^[\s(]/.test(after)) return { ok: false };
  const remainder = after.trim();
  // A bracketed other name may come before the type word: `Sigdal (Holem) Parish`.
  if (remainder && !/^\(?[A-Za-z ]+\)?$/.test(remainder) && !/^\([\p{L}\p{M} .'-]+\)\s+[A-Za-z ]+$/u.test(remainder)) {
    return { ok: false };
  }

  const parentName = (parts[1] ?? "").trim().normalize("NFC").toLowerCase();
  const container = (rest[0] ?? "").normalize("NFC");
  const parent = [parentName, ...(WIKI_PARENT_ALIASES[parentName] ?? [])].find(
    (p) => p && container.toLowerCase().startsWith(p),
  );
  if (!parent) return { ok: false };
  const tail = container.slice(parent.length);
  if (tail && !/^\s+\(?[A-Za-z ]+\)?$/.test(tail)) return { ok: false };

  const typeWord = remainder
    ? remainder.replace(/[()]/g, " ").trim().split(/\s+/).pop()!.toLowerCase()
    : null;
  return { ok: true, typeWord, head };
}

/**
 * Whether a title's type word fits the Places API `type` for the place.
 * `qualifier` is what the title puts between the leaf and its parent
 * (`Parish`, `(Holem) Parish`, `Valgmenighed Parish`); `country` is the
 * standardPlace's last part.
 */
export function typeWordFits(typeWord: string, placeType: string | null, qualifier = "", country = ""): boolean {
  if (!placeType) return false;
  const ty = placeType.toLowerCase();
  if (/^\([^()]+\)\s+/.test(qualifier.trim()) && !ty.includes("municipality")) return false;
  if (ty.includes(typeWord)) return true;
  if (ty.includes("county") && (typeWord === "parish" || typeWord === "borough")) return true;
  return ty.includes("municipality") && country.trim().toLowerCase() === "norway" &&
    /^(\([^()]+\)\s+)?parish$/i.test(qualifier.trim());
}
