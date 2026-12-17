import type { Principal } from "../auth/principal.js";
import { getWikiApiUrl } from "../auth/config.js";
import { describeFetchError, fetchWithRetry } from "../utils/http.js";
import { pageText, requireWholeNumber } from "../utils/text-page.js";
import { decodeWikiTitle } from "../utils/wiki-home-title.js";
import { stripWikiSidebar } from "../utils/wiki-sidebar.js";
import {
  WIKI_OFFSET_PROPERTY,
  WIKI_PAGE_MAX_CHARS,
  WIKI_PAGING_NOTE,
  WIKI_TOPIC_SUFFIXES,
  type WikiReadInput,
  type WikiReadResult,
} from "../types/wikiPage.js";
import {
  COLLECTION_NOTICE_MAX_CHARS,
  COLLECTION_NOTICE_MAX_PAGES,
  FS_WIKI_BASE,
  WIKI_EXTRAS_DEADLINE_MS,
  collectionNoticesFor,
  collectionPageSlugs,
  fetchPage,
  legacyNotice,
  searchTitles,
  settleByDeadline,
} from "../utils/wiki-page-fetch.js";
import { RoutineAnswer } from "../tool-result.js";

export { COLLECTION_NOTICE_MAX_CHARS, COLLECTION_NOTICE_MAX_PAGES, collectionPageSlugs, legacyNotice };

/**
 * For a regional record-type slug `{Region},_{Country}_{Suffix}`, the country's own
 * `{Country}_{Suffix}` slug; null for any other slug.
 */
export function countryTopicSlug(slug: string): string | null {
  for (const suffix of WIKI_TOPIC_SUFFIXES) {
    if (!slug.endsWith(`_${suffix}`)) continue;
    const prefix = slug.slice(0, -(suffix.length + 1));
    const cut = prefix.lastIndexOf(",_");
    if (cut < 0) return null;
    const country = prefix.slice(cut + 2);
    return country ? `${country}_${suffix}` : null;
  }
  return null;
}

/** At most this many of the corpus search's titles are named when a page is missing. */
const NOT_FOUND_SEARCH_TITLES = 3;

/**
 * The not-found message. A missing regional record-type page names the country's page when
 * that exists, and any missing page names the first titles the corpus search ranks for its
 * own title: a wiki link can name a page by a title the corpus does not hold, such as a
 * redirect, and a caller can guess a title, while the corpus holds each page under one title
 * only. Both lookups are extras, run together: a failed one, or one still running at
 * `deadlineAt`, leaves its part out.
 */
async function notFoundMessage(slug: string, baseUrl: string, deadlineAt: number): Promise<string> {
  const country = countryTopicSlug(slug);
  const {
    results: [countryHit, ranked],
  } = await settleByDeadline<string[]>(
    [
      async () => (country !== null && (await fetchPage(baseUrl, country)) !== null ? [country] : []),
      () => searchTitles(baseUrl, slug.replace(/_/g, " ")),
    ],
    deadlineAt
  );
  let message = `No wiki page found for "${slug}". The page may not exist in the corpus.`;
  const named = new Set([slug.normalize("NFC")]);
  if (country !== null && countryHit?.length) {
    message += ` The country's page exists: ${FS_WIKI_BASE}/${country}`;
    named.add(country);
  }
  const near: string[] = [];
  for (const title of ranked ?? []) {
    const nearSlug = decodeWikiTitle(title).trim().replace(/ /g, "_");
    if (named.has(nearSlug)) continue;
    named.add(nearSlug);
    near.push(`${FS_WIKI_BASE}/${nearSlug}`);
    if (near.length === NOT_FOUND_SEARCH_TITLES) break;
  }
  if (near.length) {
    message += ` Pages the corpus search finds for this title, best match first: ${near.join("; ")}`;
  }
  return message;
}

function urlToSlug(url: string): string {
  const match = url.match(/\/wiki\/([^?#]+)/);
  if (!match) {
    throw new Error(`Not a valid FamilySearch wiki URL: ${url}`);
  }
  return decodeURIComponent(match[1]);
}

interface PageApiResponse {
  title: string;
  content: string;
  source_url: string;
}

export async function wikiReadTool(input: WikiReadInput, principal: Principal): Promise<WikiReadResult> {
  const deadlineAt = Date.now() + WIKI_EXTRAS_DEADLINE_MS;
  // Argument checks first: a bad offset must not cost a request.
  const offset = input.offset === undefined ? undefined : requireWholeNumber("offset", input.offset, 0);
  const slug = urlToSlug(input.url);
  const baseUrl = await getWikiApiUrl(principal);
  const pageUrl = `${baseUrl}/page/${slug}`;

  let response: Response;
  try {
    response = await fetchWithRetry(pageUrl, {
      method: "GET",
      headers: { "User-Agent": "genealogy-mcp-server/0.0.1" },
    });
  } catch (error) {
    throw new Error(
      `Could not reach wiki-query-api at ${baseUrl} (${describeFetchError(error)}).`
    );
  }

  if (response.status === 404) {
    throw new RoutineAnswer(await notFoundMessage(slug, baseUrl, deadlineAt));
  }

  if (!response.ok) {
    throw new Error(`wiki-query-api error: ${response.status}`);
  }

  const data = (await response.json()) as PageApiResponse;
  const url = `${FS_WIKI_BASE}/${slug}`;
  // A body with no text passes through as it always did: there is nothing to cut. The sidebar
  // goes before the cut, so `totalChars` and `offset` count the text the caller reads.
  if (typeof data.content !== "string") return { url, content: data.content };
  const { content, paging } = pageText(stripWikiSidebar(data.content), offset, WIKI_PAGE_MAX_CHARS);
  const result: WikiReadResult = { url, content, ...paging };
  if (!offset) {
    const notices = await collectionNoticesFor(content, baseUrl, deadlineAt);
    if (notices.length) result.collectionNotices = notices;
  }
  return result;
}

export const wikiReadSchema = {
  name: "wiki_read",
  description:
    "Read any FamilySearch wiki page from the hosted wiki-query-api server. " +
    "Pass the full FamilySearch wiki URL; the page title is extracted and the corresponding markdown is fetched from the server. " +
    "On the first part, `collectionNotices` lists the FamilySearch collection pages the page links that carry a Legacy-collection notice (a partial index that is no longer added to or corrected), with that notice. " +
    WIKI_PAGING_NOTE,
  inputSchema: {
    type: "object" as const,
    properties: {
      url: {
        type: "string",
        description:
          "The full URL of a FamilySearch wiki page " +
          "(e.g. https://www.familysearch.org/en/wiki/Portugal_Genealogy)",
      },
      offset: WIKI_OFFSET_PROPERTY,
    },
    required: ["url"],
  },
};

export type { WikiReadInput };
