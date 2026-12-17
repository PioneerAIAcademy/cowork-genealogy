import { TOOL_RESULT_CHAR_BUDGET } from "../constants.js";

export interface WikiReadInput {
  url: string;
  /** UTF-16 code-unit offset of the first character to return. Default 0. */
  offset?: number;
}

export interface WikiPageResult {
  url: string;
  content: string;
  /** The four members below are present only when the page came back in parts or the
   *  call passed `offset`; a page that fits, asked for from the start, carries none of
   *  them. docs/specs/wiki-page-tool-spec.md, "Pagination". */
  totalChars?: number;
  offset?: number;
  truncated?: boolean;
  /** Present only when `truncated`. */
  nextOffset?: number;
}

/** The most one part of a page may hold: the JSON-escaped body of `content`, in
 *  characters. It is the shared `TOOL_RESULT_CHAR_BUDGET`, used by `wiki_read` and
 *  `wiki_place_page`. */
export const WIKI_PAGE_MAX_CHARS = TOOL_RESULT_CHAR_BUDGET;

/** What both wiki page tools say about paging in their description. The continuation
 *  sentence is the one thing an agent needs; agent bodies do not repeat it. It carries no
 *  figure: a tool description describes the behaviour, and the cap lives in
 *  `WIKI_PAGE_MAX_CHARS` and the spec (`measured-figures.test.ts` holds descriptions to it). */
export const WIKI_PAGING_NOTE =
  "A long page comes back in parts, cut at a heading or line break where it can; the " +
  "result then carries `totalChars`, `offset`, `truncated` and `nextOffset`, and when " +
  "`truncated` is true, call again with `offset: nextOffset` until it is false. A page " +
  "that fits is returned whole.";

/** The `offset` input of both wiki page tools: the same name, unit (UTF-16 code units) and
 *  validation as `sidecar_read`'s. `research_query`'s `offset` shares the name and the
 *  reject-not-coerce check but counts matches, not characters. */
export const WIKI_OFFSET_PROPERTY = {
  type: "number",
  description:
    "0-based character offset to start reading from. Default 0. When a result says " +
    "`truncated: true`, pass its `nextOffset` here to read the next part. Must be a " +
    "non-negative whole number.",
};

// Hand-maintained copy of the `locality_page_section` closed enum, kept as a
// literal tuple so `WikiPageSection` stays a literal union (no TypeScript copy
// of the enums is generated to import). Bound to enums.schema.json by
// tests/tools/wiki-place-page.test.ts.
export const WIKI_PAGE_SECTIONS = [
  "home",
  "getting_started",
  "online_records",
  "research_tips",
] as const;

export type WikiPageSection = (typeof WIKI_PAGE_SECTIONS)[number];

export interface WikiPlacePageInput {
  standardPlace: string;
  section: WikiPageSection;
  /** UTF-16 code-unit offset of the first character to return. Default 0. */
  offset?: number;
}

/** The record-type pages `wiki_place_page` lists for a place (`topicPages`, the most specific
 *  part's `{Part}_{suffix}` page, else the country's) and `wiki_read` offers when a regional one
 *  is missing. docs/specs/wiki-page-tool-spec.md, "Topic pages". */
export const WIKI_TOPIC_SUFFIXES = [
  "Church_Records",
  "Naming_Customs",
  "Vital_Records",
  "Civil_Registration",
  "Census",
  "Probate_Records",
  "Land_and_Property",
  "Military_Records",
  "Newspapers",
  "Cemeteries",
  "Emigration_and_Immigration",
] as const;

export interface WikiTopicPage {
  topic: string;
  url: string;
}

/** A page the research-tips page links whose title says it is about searching the
 *  place's indexed records. docs/specs/wiki-page-tool-spec.md, "Search help". */
export interface WikiSearchHelp {
  title: string;
  url: string;
  content: string;
  truncated: boolean;
}

/** A collection page the read page links that carries the wiki's Legacy-collection notice.
 *  docs/specs/wiki-page-tool-spec.md, "Collection notices". */
export interface WikiCollectionNotice {
  title: string;
  url: string;
  notice: string;
}

export interface WikiReadResult extends WikiPageResult {
  /** First part only: linked collection pages that carry the Legacy-collection notice. */
  collectionNotices?: WikiCollectionNotice[];
}

export interface WikiPlacePageResult extends WikiPageResult {
  standardPlace: string;
  placeName: string;
  /** `home` section, first part only: the record-type pages of the most specific place that has them. */
  topicPages?: WikiTopicPage[];
  /** `research_tips` section, first part only, when the page links one. */
  searchHelp?: WikiSearchHelp;
}
