// FamilySearch Full-Text Search API Response Types
// GET https://www.familysearch.org/service/search/fulltext/search

export interface FSFulltextEntity {
  type: string; // "NAME" | "PLACE" | "DATE"
  value: string;
}

export interface FSFulltextContent {
  recordDate?: string;
  recordType?: string;
  recordPlace?: string;
  title?: string;
  textDocument?: string;
  entities?: FSFulltextEntity[];
  highlightTexts?: string[];
}

export interface FSFulltextEntry {
  id?: string;
  sourceUrl?: string;
  collectionId?: string;
  collectionTitle?: string;
  /** The image group (DGS) number of the film the page is on, e.g. "004884748". */
  groupName?: string;
  /** The authors, or record-creating offices, of the volume(s) on that film. */
  creators?: string[];
  /** The archives holding the originals on that film. */
  custodians?: string[];
  /** The volume or archive reference numbers on that film, e.g. "ES.4013.AHPAL-P-5914". */
  volumes?: string[];
  content?: FSFulltextContent;
}

export interface FSFulltextFacetItem {
  count: number;
  displayCount?: string;
  displayName?: string;
  params?: string;
  facets?: FSFulltextFacetItem[];
}

export interface FSFulltextResponse {
  results?: number;
  index?: number;
  links?: { next?: { href?: string } };
  entries?: FSFulltextEntry[];
  facets?: FSFulltextFacetItem[];
}

// Tool I/O Types

export interface FulltextSearchInput {
  keywords?: string;
  name?: string;
  place?: string;
  nlQuery?: string;
  collectionId?: string;
  imageGroupNumber?: string;
  yearFrom?: number;
  yearTo?: number;
  recordType?: string;
  recordPlace0?: string;
  recordPlace1?: string;
  recordPlace2?: string;
  recordPlace3?: string;
  count?: number;
  offset?: number;
  includeFacets?: boolean;
}

export interface FulltextResult {
  // The record's ARK in canonical form (a 3:1: or 3:2: entry, e.g.
  // "ark:/61903/3:1:3Q9M-CSNL-S98H-M"). Feed to source_attachments' `uris`.
  id: string;
  sourceUrl?: string;
  collectionId?: string;
  collectionTitle?: string;
  // The page's film (upstream `groupName`): pass back as imageGroupNumber, or to
  // catalog_search, to find the film's volumes.
  imageGroupNumber?: string;
  // The authors, or record-creating offices, of the volume(s) on that film
  // (upstream `creators`): of the film, not necessarily of this page's volume.
  creators?: string[];
  // The archives holding the originals of the volume(s) on that film
  // (upstream `custodians`).
  custodians?: string[];
  // The volume or archive reference numbers of the volume(s) on that film
  // (upstream `volumes`); a free-text note is kept as sent.
  volumes?: string[];
  title?: string;
  recordDate?: string;
  recordType?: string;
  recordPlace?: string;
  textDocument?: string;
  names?: string[];
  places?: string[];
  dates?: string[];
  // The full distinct count, set only when the list above was shortened
  // (compactStagedFulltextSearch). The sidecar keeps every entry.
  namesCount?: number;
  placesCount?: number;
  datesCount?: number;
  highlightTerms?: string[];
}

export interface FulltextFacet {
  name: string;
  count: number;
  items: { name: string; count: number; filterParam: string }[];
}

export interface FulltextSearchResponse {
  query: Record<string, string | number | boolean>;
  totalResults: number;
  returned: number;
  offset: number;
  hasMore: boolean;
  // Set only on a nil search that named an `imageGroupNumber` FamilySearch
  // reports as not full-text searchable. OPTIONAL, which is what keeps every
  // committed eval fixture valid under mcp-fixture-shape.test.ts.
  notFulltextSearchable?: string;
  // Set on a keywords search with no filters whose total is 0, and on a
  // first-page keywords search whose total is above 500 (`fulltextAdvice`).
  // `wordListRead` is set on a first-page search whose `keywords` or `name`
  // carries a letter outside ASCII. All are serialized before `results`.
  nameFieldRetry?: string;
  tooManyResults?: string;
  wordListRead?: string;
  results: FulltextResult[];
  facets?: FulltextFacet[];
  // Present only when `projectPath` was supplied — see RecordSearchToolResponse.
  staged?: { resultsRef: string; returnedCount: number } | null;
  stagingError?: string;
}
