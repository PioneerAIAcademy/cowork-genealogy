import type { Principal } from "../auth/principal.js";
import { getPlaceCandidateNames } from "./place-search.js";
import { placeReps, standardPlaceToPlaceId, standardPlaceToRepId } from "../utils/place-resolver.js";
import { getPlaceById } from "../utils/place-api.js";
import { isFsBudgetExhausted } from "../utils/fs-budget.js";
import { homeTitleShape, typeWordFits } from "../utils/wiki-home-title.js";
import { getWikiApiUrl } from "../auth/config.js";
import {
  WIKI_EXTRAS_DEADLINE_MS,
  fetchPage,
  searchTitles,
  settleByDeadline,
  type PageApiResponse,
} from "../utils/wiki-page-fetch.js";

export { fetchPage };
import { pageText, requireWholeNumber } from "../utils/text-page.js";
import { stripWikiSidebar } from "../utils/wiki-sidebar.js";
import {
  WIKI_OFFSET_PROPERTY,
  WIKI_PAGE_MAX_CHARS,
  WIKI_PAGE_SECTIONS,
  WIKI_PAGING_NOTE,
  WIKI_TOPIC_SUFFIXES,
  type WikiPlacePageInput,
  type WikiPlacePageResult,
  type WikiPageSection,
  type WikiSearchHelp,
  type WikiTopicPage,
} from "../types/wikiPage.js";
import { RoutineAnswer } from "../tool-result.js";

const FS_WIKI_BASE = "https://www.familysearch.org/en/wiki";

// The four wiki place-page sections: the tuple in types/wikiPage.ts, the same four values as the
// `locality_page_section` enum in enums.schema.json (tests/tools/wiki-place-page.test.ts binds the two).
const SECTIONS: ReadonlySet<string> = new Set<string>(WIKI_PAGE_SECTIONS);


// Where a place resolved to, kept for the CONTINUATION calls of a paged page (`offset` above 0).
// Resolving a sub-state place costs a POST /search and Places API lookups before the page GET.
// `placeTypeOf` turns a failed type lookup into "unknown", which rejects every typed title, and
// a failed names lookup throws, so without this part 2 of a page that part 1 returned can fail
// on a Places outage. A call from the start always resolves in full, as before paging, and
// refreshes its entry.
// An in-process Map with no TTL, like the caches in utils/place-resolver.ts. Wiki pages are public
// and the key carries the per-user wiki URL, so sharing it across the process shares nothing
// user-scoped.
const resolvedPages = new Map<string, { slug: string; placeName: string }>();

/** JSON, so no part of the key can run into the next. */
function resolvedPageKey(baseUrl: string, section: WikiPageSection, standardPlace: string): string {
  return JSON.stringify([baseUrl, section, standardPlace]);
}

// A place's topic pages, per wiki URL and candidate list. Only a list built with no
// failed lookup is kept, so a transient error is retried on the next call.
const topicPagesCache = new Map<string, WikiTopicPage[]>();

/** Test-only: empty the memo so cases don't bleed into each other. */
export function __clearResolvedPagesForTests(): void {
  resolvedPages.clear();
  topicPagesCache.clear();
}

function nameToSlug(name: string): string {
  return name.trim().replace(/ /g, "_");
}

// Build the candidate page slugs for a given section. The "home" section has
// three jurisdiction-shaped variants (country / Canadian province / US state);
// the other three sections each read a single suffixed page.
function candidateSlugsFor(
  section: WikiPageSection,
  nameSlug: string
): string[] {
  switch (section) {
    case "home":
      return [
        `${nameSlug}_Genealogy`, // countries: Portugal_Genealogy
        `${nameSlug},_Canada_Genealogy`, // Canadian provinces: Manitoba,_Canada_Genealogy
        `${nameSlug},_United_States_Genealogy`, // US states: Minnesota,_United_States_Genealogy
      ];
    case "getting_started":
      return [`${nameSlug}_Getting_Started`];
    case "online_records":
      return [`${nameSlug}_Online_Genealogy_Records`];
    case "research_tips":
      return [`${nameSlug}_Research_Tips_and_Strategies`];
  }
}


/**
 * Try a list of candidate place names against the wiki-query-api server,
 * returning the first matching page or null. The server's 404 is the
 * reliable filter (only the canonical name has a corresponding page in
 * the corpus).
 */
async function tryNames(
  names: string[],
  getCandidateSlugs: (nameSlug: string) => string[],
  baseUrl: string,
  standardPlace: string
): Promise<WikiPlacePageResult | null> {
  for (const name of names) {
    const nameSlug = nameToSlug(name);
    for (const slug of getCandidateSlugs(nameSlug)) {
      const page = await fetchPage(baseUrl, slug);
      if (page !== null) {
        return {
          url: `${FS_WIKI_BASE}/${slug}`,
          content: page.content,
          standardPlace,
          placeName: name,
        };
      }
    }
  }
  return null;
}

/**
 * The Places API `type` of the place (`County`, `Independent City`, `Lutheran
 * Parish`). Null when the name does not resolve to one place or the lookup
 * fails — and null rejects every title carrying a type word, so a failed lookup
 * can only cost a page, never return the wrong jurisdiction's. `raiseFault`
 * rethrows a failed lookup instead.
 */
export async function placeTypeOf(
  standardPlace: string,
  { raiseFault = false }: { raiseFault?: boolean } = {},
): Promise<string | null> {
  try {
    const repId = await standardPlaceToRepId(standardPlace, {}, { raiseFault });
    if (!repId) return null;
    return (await getPlaceById(repId))?.type ?? null;
  } catch (e) {
    if (raiseFault) throw e;
    return null;
  }
}

/**
 * The home page of a sub-national place, resolved from its real wiki title. The
 * ranked titles are matched against the leaf first, then against the place's
 * names in every language: the wiki titles some provinces by their local name
 * (`South Holland, Netherlands` is `Zuid-Holland, Netherlands Genealogy`), and
 * a parenthetical that is one of those names is a name, not a type word
 * (`Bavaria (Bayern), Germany Genealogy`).
 */
async function homeByTitle(
  standardPlace: string,
  parts: string[],
  baseUrl: string,
  hold: (e: unknown) => void
): Promise<WikiPlacePageResult | null> {
  const titles = await searchTitles(baseUrl, `${parts[0]} ${parts[1]} genealogy`);
  if (titles.length === 0) return null;
  let placeType: Promise<string | null> | undefined;
  let placeNames: Promise<string[]> | undefined;
  // A failed lookup reads as "unknown" so the next title is still tried; `hold` keeps the fault.
  const held = <T>(lookup: Promise<T>, unknown: T): Promise<T> =>
    lookup.catch((e: unknown) => {
      hold(e);
      return unknown;
    });
  const namesOf = () =>
    (placeNames ??= held(
      standardPlaceToPlaceId(standardPlace, {}, { raiseFault: true }).then((id) =>
        id ? getPlaceCandidateNames(id, {}, { anyLanguage: true }) : [],
      ),
      [],
    ));
  const tryLeaf = async (leaf: string): Promise<WikiPlacePageResult | null> => {
    for (const title of titles) {
      const shape = homeTitleShape(title, [leaf, ...parts.slice(1)]);
      if (!shape.ok) continue;
      if (shape.typeWord) {
        placeType ??= held(placeTypeOf(standardPlace, { raiseFault: true }), null);
        const qualifier = shape.head.split(",")[0].slice(leaf.length).trim();
        if (!typeWordFits(shape.typeWord, await placeType, qualifier, parts[parts.length - 1])) {
          const ownName = /^\(.+\)$/.test(qualifier) &&
            (await namesOf()).some((n) => n.toLowerCase() === qualifier.slice(1, -1).toLowerCase());
          if (!ownName) continue;
        }
      }
      // Diacritics are preserved, never folded: the folded slug 404s.
      const slug = nameToSlug(`${shape.head} Genealogy`);
      const page = await fetchPage(baseUrl, slug);
      if (page !== null) {
        return {
          url: `${FS_WIKI_BASE}/${slug}`,
          content: page.content,
          standardPlace,
          placeName: shape.head,
        };
      }
    }
    return null;
  };
  const hit = await tryLeaf(parts[0]);
  if (hit) return hit;
  for (const name of await namesOf()) {
    if (name === parts[0]) continue;
    const alt = await tryLeaf(name);
    if (alt) return alt;
  }
  return null;
}

/**
 * A place to its page, resolved in full: the leaf grammar, then a title found by the wiki's
 * own search, then the Places API's alternate names. Null when the place has no page in this
 * section; a failed fetch throws. `locality_survey` reads whole pages through this.
 */
export async function findPlacePage(
  standardPlace: string,
  section: WikiPageSection,
  baseUrl: string
): Promise<WikiPlacePageResult | null> {
  const parts = standardPlace.split(",").map((p) => p.trim()).filter(Boolean);
  const leaf = parts[0] ?? "";
  const slugsFor = (nameSlug: string) => candidateSlugsFor(section, nameSlug);
  // The leaf-name grammar addresses a country or a state/province only. Below
  // that it can only 404 or, worse, return a different jurisdiction's page with
  // a 200 (a county named Washington would get Washington state's). The three
  // section pages do not exist below state level at all (measured), so for those
  // a sub-state place gets "no page" and the caller broadens.
  const countryOrState = parts.length <= 2;
  // A Places failure is held until the end: a later step may still find the page, and only
  // "no page" must not hide the outage behind a routine answer.
  let placesFault: unknown;
  const hold = (e: unknown): void => {
    if (isFsBudgetExhausted(e)) throw e;
    placesFault ??= e;
  };

  // 1) Common case: the leaf name (e.g. "Portugal" -> Portugal_Genealogy).
  if (leaf && countryOrState) {
    const hit = await tryNames([leaf], slugsFor, baseUrl, standardPlace);
    if (hit) return hit;
  }

  // 2) A sub-national home page, by its real title from the wiki's own search.
  if (section === "home" && parts.length >= 2) {
    const hit = await homeByTitle(standardPlace, parts, baseUrl, hold);
    if (hit) return hit;
  }

  // 3) Fallback: the places API's alternate name variants, for a country or
  //    state whose canonical wiki name differs from the leaf.
  if (countryOrState) {
    const placeId = await standardPlaceToPlaceId(standardPlace, {}, { raiseFault: true }).catch((e: unknown) => {
      hold(e);
      return null;
    });
    if (placeId) {
      const variants = (await getPlaceCandidateNames(placeId)).filter((n) => n !== leaf);
      const hit = await tryNames(variants, slugsFor, baseUrl, standardPlace);
      if (hit) return hit;
    }
  }

  if (placesFault !== undefined) {
    throw new Error(
      `The FamilySearch place lookup for "${standardPlace}" failed ` +
        `(${placesFault instanceof Error ? placesFault.message : String(placesFault)}), so its wiki page could not be resolved.`,
    );
  }
  return null;
}

/**
 * The jurisdictions a place's topic pages may be titled by, narrowest first, so the most
 * specific place with its own page wins and the country's page is the fallback.
 */
export function topicCandidates(standardPlace: string): string[] {
  return standardPlace.split(",").map((p) => p.trim()).filter(Boolean);
}

/**
 * The places that contain `standardPlace`, narrowest first: each comma part dropped in turn
 * from the front ("Essex, England" then "England" for "Chelmsford, Essex, England").
 */
export function broaderPlaces(standardPlace: string): string[] {
  const parts = standardPlace.split(",").map((p) => p.trim()).filter(Boolean);
  return parts.slice(1).map((_, i) => parts.slice(i + 1).join(", "));
}

/** The year a representation's `dateRange` starts ("+1910/+1994" is 1910); one with no start
 *  sorts first-ever, one with no range at all (valid at every date) sorts latest. */
function repStartYear(dateRange: string | undefined): number {
  if (dateRange === undefined) return Infinity;
  const start = /^([+-]\d+)/.exec(dateRange);
  return start ? Number(start[1]) : -Infinity;
}

/**
 * The countries the place's later Places representations (those starting after the one named
 * `standardPlace`) put it in that its own name does not, latest first, when the country its own
 * name ends in has no wiki home page: "South Africa" for "Grahamstown, Albany, Cape Colony" and
 * for "Cape Colony"; nothing for "Chelmsford, Essex, England", as England has a page. Empty when
 * the place does not resolve, `standardPlace` is none of its representations, or a lookup fails;
 * an exhausted FamilySearch budget is rethrown.
 */
export async function laterCountries(standardPlace: string, baseUrl: string): Promise<string[]> {
  const own = new Set(topicCandidates(standardPlace).map((p) => p.toLowerCase()));
  let placeId: string | null;
  try {
    placeId = await standardPlaceToPlaceId(standardPlace);
  } catch (e) {
    if (isFsBudgetExhausted(e)) throw e;
    return [];
  }
  if (!placeId) return [];
  const nameKey = (name: string) => topicCandidates(name).join(", ").toLowerCase();
  const reps = (await placeReps(placeId)) ?? [];
  const self = reps.find((rep) => rep.fullName !== undefined && nameKey(rep.fullName) === nameKey(standardPlace));
  if (!self) return [];
  const selfStart = repStartYear(self.dateRange);
  const later = reps
    .filter((rep) => repStartYear(rep.dateRange) > selfStart)
    .sort((a, b) => repStartYear(b.dateRange) - repStartYear(a.dateRange));
  const countries: string[] = [];
  for (const rep of later) {
    const laterCountry = topicCandidates(rep.fullName ?? "").at(-1);
    if (!laterCountry || own.has(laterCountry.toLowerCase()) || countries.includes(laterCountry)) continue;
    countries.push(laterCountry);
  }
  if (countries.length === 0) return [];
  try {
    if ((await findPlacePage(topicCandidates(standardPlace).at(-1) ?? "", "home", baseUrl)) !== null) return [];
  } catch (e) {
    if (isFsBudgetExhausted(e)) throw e;
    return [];
  }
  return countries;
}

/** The answer when no wiki page resolves: names the broader places to call with instead, then
 *  the countries the place's later names put it in (`laterCountries`). */
export function noPlacePageMessage(standardPlace: string, later: string[] = []): string {
  const broader = [...broaderPlaces(standardPlace), ...later];
  const base = `No wiki page found for "${standardPlace}".`;
  if (broader.length === 0) return base;
  const laterNote = later.length === 0
    ? ""
    : ` ${later.map((p) => `"${p}"`).join(" and ")} ${later.length === 1 ? "is the country" : "are the countries"} the place's later names put it in.`;
  return `${base} Call again with a broader place: ${broader.map((p) => `"${p}"`).join(", then ")}.${laterNote} A broader place's 'home' page lists its record-type pages in topicPages.`;
}

const HOME_LINK = /\]\(https:\/\/www\.familysearch\.org\/en\/wiki\/([^)\s"]+)_Genealogy[\s")]/;
const HOME_LINK_SEARCH_CHARS = 2_000;

/** A `{Place}_Genealogy` link's place, as lower-cased comma parts. */
function linkParts(slug: string): string[] {
  let title = slug;
  try {
    title = decodeURIComponent(title);
  } catch {
    // A malformed escape is compared as written.
  }
  return title
    .replace(/_/g, " ")
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
}

const BREADCRUMB_LINKS = 3;

/** The places the first `BREADCRUMB_LINKS` `{Place}_Genealogy` links in a page's first 2,000
 *  characters (its breadcrumb) name, in order; null when the page is not text. */
function breadcrumbLinks(content: unknown): string[][] | null {
  if (typeof content !== "string") return null;
  const head = content.slice(0, HOME_LINK_SEARCH_CHARS);
  return [...head.matchAll(new RegExp(HOME_LINK.source, "g"))]
    .slice(0, BREADCRUMB_LINKS)
    .map((m) => linkParts(m[1]));
}

/**
 * Whether a topic page found under a part narrower than the country belongs to this place: the
 * first `{Place}_Genealogy` link near its top (its breadcrumb) must name only parts of
 * `standardPlace`. "Victoria, Australia" fails for "Victoria, British Columbia, Canada".
 */
export function topicPageFitsPlace(content: unknown, standardPlace: string): boolean {
  const crumb = breadcrumbLinks(content)?.[0];
  if (crumb === undefined) return false;
  const parts = new Set(topicCandidates(standardPlace).map((p) => p.toLowerCase()));
  return crumb.every((p) => parts.has(p));
}

/**
 * Whether a topic page found under `parts[i]` is that part's own page: a breadcrumb link must
 * name `parts[i]` and the parts after it, in order ("Ohio, United States" under "Ohio", also
 * when a "United States" link comes first); "Delaware, United States" (the state) does not fit
 * under "Delaware" for "Delaware, Ohio, United States". A link naming `parts[i]` alone fits when
 * the part is directly under the country ("British Columbia", "England") or another breadcrumb
 * link names a part after it; a bare "Lebanon" does not fit for the town in "Lebanon,
 * Pennsylvania, United States".
 */
export function topicPageFitsAt(content: unknown, parts: string[], i: number): boolean {
  const own = parts.slice(i).map((p) => p.toLowerCase());
  const links = breadcrumbLinks(content) ?? [];
  const match = links.find(
    (link) => link.length > 0 && link.length <= own.length && link.every((p, k) => p === own[k]),
  );
  if (match === undefined) return false;
  if (match.length >= 2 || own.length === 2) return true;
  const parents = new Set(own.slice(1));
  return links.some((link) => link.length > 0 && parents.has(link[0]));
}

/** Below this many characters of text (sidebar removed), a county's topic page counts as no page:
 *  measured 2026-12-15, England's counties had 283–1,984 on the types England covers in
 *  8,000–44,000, and their Probate, Newspapers and Civil Registration pages had 2,600 or more. A
 *  state or province page is never measured: British Columbia's Probate Records has 1,715,
 *  with two FamilySearch collections. */
const THIN_TOPIC_PAGE_CHARS = 2_000;

/** Last parts that are a nation of the United Kingdom, so the part under them is a county even
 *  when "United Kingdom" is left off ("Chelmsford, Essex, England"). */
const UK_NATIONS = new Set(["england", "scotland", "wales"]);

/** A topic page whose breadcrumb names a place outside `standardPlace` ("Georgia, United States" for
 *  "Tbilisi, Georgia"). A page with no breadcrumb names none. */
export function topicPageNamesOtherPlace(content: unknown, standardPlace: string): boolean {
  if (typeof content !== "string" || !HOME_LINK.test(content.slice(0, HOME_LINK_SEARCH_CHARS))) return false;
  return !topicPageFitsPlace(content, standardPlace);
}

/**
 * The record-type pages of the most specific place that has them: for each `WIKI_TOPIC_SUFFIXES`
 * entry, candidates are tried narrowest first and the first `{Candidate}_{Suffix}` page that is
 * a narrower part's own (`topicPageFitsAt`) is listed, passing over a county's page under
 * `THIN_TOPIC_PAGE_CHARS`; else the country's page, tried last,
 * unless its breadcrumb names a place elsewhere (`topicPageNamesOtherPlace`). A slug is fetched
 * once per topic. A lookup that fails moves on to the next part, and lookups still running at
 * `deadlineAt` are dropped; neither answer is cached.
 */
async function topicPagesFor(
  standardPlace: string,
  baseUrl: string,
  deadlineAt: number
): Promise<WikiTopicPage[]> {
  const candidates = topicCandidates(standardPlace);
  const key = JSON.stringify([baseUrl, candidates]);
  const cached = topicPagesCache.get(key);
  if (cached) return cached;
  let failed = false;
  const { results, timedOut } = await settleByDeadline(
    WIKI_TOPIC_SUFFIXES.map((suffix) => async (stopped: () => boolean): Promise<WikiTopicPage | null> => {
      const topic = suffix.replace(/_/g, " ");
      const fetched = new Map<string, PageApiResponse | null>();
      const last = candidates.length - 1;
      const firstUnmeasured = UK_NATIONS.has(candidates[last].toLowerCase()) ? last : last - 1;
      for (const [i, name] of candidates.entries()) {
        if (stopped()) return null;
        const slug = `${nameToSlug(name)}_${suffix}`;
        let page = fetched.get(slug);
        if (page === undefined) {
          try {
            page = await fetchPage(baseUrl, slug);
          } catch {
            failed = true;
            continue;
          }
          fetched.set(slug, page);
        }
        if (page === null) continue;
        const hit = { topic, url: `${FS_WIKI_BASE}/${slug}` };
        if (i === last) {
          if (!topicPageNamesOtherPlace(page.content, standardPlace)) return hit;
          continue;
        }
        if (!topicPageFitsAt(page.content, candidates, i)) continue;
        if (i < firstUnmeasured && stripWikiSidebar(String(page.content)).length < THIN_TOPIC_PAGE_CHARS) continue;
        return hit;
      }
      return null;
    }),
    deadlineAt
  );
  const pages = results.filter((p): p is WikiTopicPage => p !== null);
  if (!failed && !timedOut) topicPagesCache.set(key, pages);
  return pages;
}

/** A linked page counts as search help when its title says it is about searching records. */
export const SEARCH_HELP_TITLE = /\b(search results|search tips|searching)\b/i;
const SEARCH_HELP_MAX_CHARS = 8_000;
const WIKI_LINK = /\]\(https:\/\/www\.familysearch\.org\/en\/wiki\/([^)\s"]+)\s+"([^"]+)"\)/g;

/** The first page `content` links whose link title says it is about searching records. */
export function searchHelpLink(content: string): { url: string; title: string } | null {
  for (const [, slug, title] of content.matchAll(WIKI_LINK)) {
    if (SEARCH_HELP_TITLE.test(title)) return { url: `${FS_WIKI_BASE}/${slug}`, title };
  }
  return null;
}

/**
 * The first page the research-tips text links whose link title matches `SEARCH_HELP_TITLE`,
 * read and cut to `SEARCH_HELP_MAX_CHARS`. Undefined when none is linked, it cannot be read, or
 * `deadlineAt` passes first (the lookup is skipped once it has passed).
 */
async function searchHelpFor(
  content: string,
  baseUrl: string,
  deadlineAt: number
): Promise<WikiSearchHelp | undefined> {
  for (const [, slug, title] of content.matchAll(WIKI_LINK)) {
    if (!SEARCH_HELP_TITLE.test(title)) continue;
    if (Date.now() >= deadlineAt) return undefined;
    const { results, timedOut } = await settleByDeadline(
      [async () => fetchPage(baseUrl, decodeURIComponent(slug))],
      deadlineAt
    );
    if (timedOut) return undefined;
    const page: PageApiResponse | null = results[0];
    if (page === null || typeof page.content !== "string") return undefined;
    const cut = pageText(stripWikiSidebar(page.content), undefined, SEARCH_HELP_MAX_CHARS);
    return {
      title,
      url: `${FS_WIKI_BASE}/${slug}`,
      content: cut.content,
      truncated: cut.paging?.truncated ?? false,
    };
  }
  return undefined;
}

/**
 * The page for a place. A call that CONTINUES a page (`continuing`, `offset` above 0) whose
 * place an earlier call resolved fetches that page directly. A remembered page that now 404s is
 * forgotten and the place is resolved in full; a network failure or a 5xx on that GET is thrown,
 * as `fetchPage` always throws it. Every other call resolves in full, and every full resolution
 * is remembered.
 */
async function readPlacePage(
  standardPlace: string,
  section: WikiPageSection,
  principal: Principal,
  continuing: boolean
): Promise<WikiPlacePageResult> {
  if (!standardPlace || typeof standardPlace !== "string" || !standardPlace.trim()) {
    throw new Error(
      "standardPlace is required and must be a non-empty string. " +
        "Pass the standardPlace name (from place_search)."
    );
  }

  const baseUrl = await getWikiApiUrl(principal);
  const key = resolvedPageKey(baseUrl, section, standardPlace);
  const known = continuing ? resolvedPages.get(key) : undefined;
  if (known) {
    const page = await fetchPage(baseUrl, known.slug);
    if (page !== null) {
      return {
        url: `${FS_WIKI_BASE}/${known.slug}`,
        content: page.content,
        standardPlace,
        placeName: known.placeName,
      };
    }
    resolvedPages.delete(key);
  }

  const hit = await findPlacePage(standardPlace, section, baseUrl);
  if (!hit) throw new RoutineAnswer(noPlacePageMessage(standardPlace, await laterCountries(standardPlace, baseUrl)));
  // `url` is `${FS_WIKI_BASE}/${slug}` wherever `findPlacePage` builds one.
  resolvedPages.set(key, { slug: hit.url.slice(FS_WIKI_BASE.length + 1), placeName: hit.placeName });
  return hit;
}

export async function wikiPlacePageTool(
  input: WikiPlacePageInput,
  principal: Principal
): Promise<WikiPlacePageResult> {
  const { standardPlace, section } = input;
  const deadlineAt = Date.now() + WIKI_EXTRAS_DEADLINE_MS;
  // Argument checks first: a bad offset must not cost a request or a place lookup.
  const offset = input.offset === undefined ? undefined : requireWholeNumber("offset", input.offset, 0);
  // An out-of-set string would fall through candidateSlugsFor's switch to
  // `undefined` and surface as a TypeError; reject it here with the set instead.
  if (typeof section !== "string" || !SECTIONS.has(section)) {
    throw new Error(
      `section is required and must be one of ${[...SECTIONS]
        .map((s) => `'${s}'`)
        .join(", ")}.`
    );
  }
  const hit = await readPlacePage(
    standardPlace,
    section as WikiPageSection,
    principal,
    offset !== undefined && offset > 0
  );
  // The page is cut once, after the place is resolved, so every way a place resolves (the
  // leaf grammar, a title found by search, an alternate name) is paged the same. A body
  // with no text passes through as it always did: there is nothing to cut. The sidebar goes
  // before the cut, so `totalChars` and `offset` count the text the caller reads.
  if (typeof hit.content !== "string") return hit;
  const { content, paging } = pageText(stripWikiSidebar(hit.content), offset, WIKI_PAGE_MAX_CHARS);
  const result: WikiPlacePageResult = { ...hit, content, ...paging };
  // Added to the first part only: a continuation call already had them.
  if (!offset) {
    const baseUrl = await getWikiApiUrl(principal);
    if (section === "home") {
      result.topicPages = await topicPagesFor(standardPlace, baseUrl, deadlineAt);
    } else if (section === "research_tips") {
      const help = await searchHelpFor(stripWikiSidebar(hit.content), baseUrl, deadlineAt);
      if (help) result.searchHelp = help;
    }
  }
  return result;
}

export const wikiPlacePageSchema = {
  name: "wiki_place_page",
  description:
    "Return a FamilySearch Research Wiki page for a place. Provide the most " +
    "specific standardPlace from place_search and the section you want. " +
    "'home' resolves the place's own page at any level the wiki has one — a " +
    "country, a state or province, and below that a county, parish or " +
    "independent city. The other three sections exist only for a country or a " +
    "state/province: for a more specific place they return no page. " +
    "'home' also returns `topicPages`, the record-type pages of the most " +
    "specific place that has them, such as a state or province before its " +
    "country; 'research_tips' returns `searchHelp` when it " +
    "links a page on searching the place's records. " +
    WIKI_PAGING_NOTE,
  inputSchema: {
    type: "object" as const,
    properties: {
      standardPlace: {
        type: "string",
        description:
          "Standard place name (the `standardPlace` field from place_search).",
      },
      section: {
        type: "string",
        enum: [...SECTIONS],
        description:
          "Which wiki page to return: 'home' (genealogy overview), " +
          "'getting_started', 'online_records' (online genealogy records), or " +
          "'research_tips' (research strategies).",
      },
      offset: WIKI_OFFSET_PROPERTY,
    },
    required: ["standardPlace", "section"],
  },
};

export type { WikiPlacePageInput };
