// The tool schemas every surface advertises, and the list manifest.tools must
// equal. `server.ts` lists exactly this in its ListTools handler for every
// caller; there are no connector-only tools. The packaging drift test
// (tests/packaging/manifest.test.ts) imports it to assert manifest.tools and
// every surface's tools/list stay in sync. Keeping it in its own module means the test can read the list without
// importing index.ts, which connects the stdio transport as a side effect.
import { catalogSearchSchema } from "./tools/catalog-search.js";
import { wikipediaSearchSchema } from "./tools/wikipedia.js";
import {
  placeSearchToolSchema,
  placeSearchAllToolSchema,
} from "./tools/place-search.js";
import { loginToolSchema } from "./tools/login.js";
import { logoutToolSchema } from "./tools/logout.js";
import { authStatusToolSchema } from "./tools/auth-status.js";
import { collectionsSearchToolSchema } from "./tools/collections-search.js";
import { wikiSearchSchema } from "./tools/wiki-search.js";
import { placeDistanceToolSchema } from "./tools/distance.js";
import { populationToolSchema } from "./tools/place-population.js";
import { externalLinksSearchToolSchema } from "./tools/external-links-search.js";
import { localitySurveySchema } from "./tools/locality-survey.js";
import { imageReadToolSchema } from "./tools/image-read.js";
import { recordSearchToolSchema } from "./tools/record-search.js";
import { personSearchToolSchema } from "./tools/person-search.js";
import { personAncestorsToolSchema } from "./tools/person-ancestors.js";
import { treeGapsToolSchema } from "./tools/tree-gaps.js";
import { samePersonSchema } from "./tools/same-person.js";
import {
  personRecordMatchesSchema,
  recordPersonMatchesSchema,
  personPersonMatchesSchema,
  recordRecordMatchesSchema,
} from "./tools/match-by-id.js";
import { personReadToolSchema } from "./tools/person-read.js";
import { recordReadSchema } from "./tools/record-read.js";
import { fulltextSearchToolSchema } from "./tools/fulltext-search.js";
import { wikiReadSchema } from "./tools/wiki-read.js";
import { wikiPlacePageSchema } from "./tools/wiki-place-page.js";
import { sourceAttachmentsSchema } from "./tools/source-attachments.js";
import { imageSearchSchema } from "./tools/image-search.js";
import { imageIndexSchema } from "./tools/image-index.js";
import { personWarningsToolSchema } from "./tools/person-warnings.js";
import { sourceScreenToolSchema } from "./tools/source-screen.js";
import { personQualityToolSchema } from "./tools/person-quality.js";
import { volumeSearchSchema } from "./tools/volume-search.js";
import { convertCalendarSchema } from "./tools/convert-calendar.js";
import { censusChildrenGapSchema } from "./tools/census-children-gap.js";
import { buildExternalSearchUrlSchema } from "./tools/build-external-search-url.js";
import { getNameVariantsSchema } from "./tools/name-variants.js";
import { userTreeFindSchema } from "./tools/user-tree-find.js";
import { userTreeReadSchema } from "./tools/user-tree-read.js";
import { userTreeCopySchema } from "./tools/user-tree-copy.js";
import { userTreeSaveSchema } from "./tools/user-tree-save.js";
import { userTreeNoteSchema } from "./tools/user-tree-note.js";
import { userTreeMergeSchema } from "./tools/user-tree-merge.js";
import { LOAD_SAVE_TOOLS } from "./utils/note-reminder.js";

// Tools exempt from ToolSearch deferral: their schemas load up front instead of
// costing a ToolSearch turn each time. Sized against the September 2026 e2e corpus.
export const ALWAYS_LOAD: ReadonlySet<string> = new Set([
  "record_read", // 3.5 KB and loaded in 31/34 runs. record_search stays deferred at 20.6 KB
  "user_tree_note", // in view before the model chooses it (user-tree-tools-spec.md, "Keeping research notes")
]);

// Tools Claude Code may run side by side (annotations.readOnlyHint): concurrent calls cannot corrupt
// project state and their order does not matter — pure reads, plus reads that only stage their own
// result file, append a log line, write external-collections.json under withProjectLock, or rewrite
// their own retained scan under images/.
export const READ_ONLY: ReadonlySet<string> = new Set([
  "auth_status",
  "catalog_search",
  "census_children_gap",
  "collections_search",
  "convert_calendar",
  "external_links_search",
  "fulltext_search",
  "get_name_variants",
  "image_index",
  "image_read",
  "image_search",
  "locality_survey",
  "person_ancestors",
  "person_person_matches",
  "person_quality",
  "person_read",
  "person_record_matches",
  "person_search",
  "person_warnings",
  "place_distance",
  "place_population",
  "place_search",
  "place_search_all",
  "record_person_matches",
  "record_read",
  "record_record_matches",
  "record_search",
  "source_attachments",
  "source_screen",
  "tree_gaps",
  "volume_search",
  "wiki_place_page",
  "wiki_read",
  "wiki_search",
  "wikipedia_search",
]);

// Every implemented tool. Only `allToolSchemas` below is advertised.
export const everyToolSchema = [
  catalogSearchSchema,
  wikipediaSearchSchema,
  placeSearchToolSchema,
  placeSearchAllToolSchema,
  loginToolSchema,
  logoutToolSchema,
  authStatusToolSchema,
  collectionsSearchToolSchema,
  wikiSearchSchema,
  placeDistanceToolSchema,
  populationToolSchema,
  externalLinksSearchToolSchema,
  localitySurveySchema,
  imageReadToolSchema,
  recordSearchToolSchema,
  personSearchToolSchema,
  personAncestorsToolSchema,
  treeGapsToolSchema,
  samePersonSchema,
  personRecordMatchesSchema,
  recordPersonMatchesSchema,
  personPersonMatchesSchema,
  recordRecordMatchesSchema,
  personReadToolSchema,
  recordReadSchema,
  fulltextSearchToolSchema,
  wikiReadSchema,
  wikiPlacePageSchema,
  sourceAttachmentsSchema,
  imageSearchSchema,
  imageIndexSchema,
  personWarningsToolSchema,
  sourceScreenToolSchema,
  personQualityToolSchema,
  volumeSearchSchema,
  convertCalendarSchema,
  censusChildrenGapSchema,
  buildExternalSearchUrlSchema,
  getNameVariantsSchema,
  userTreeFindSchema,
  userTreeReadSchema,
  userTreeCopySchema,
  userTreeSaveSchema,
  userTreeNoteSchema,
  userTreeMergeSchema,
];

// Implemented tools no surface advertises: their code, tests and specs stay, and
// taking a name out of this set restores the tool.
export const HIDDEN_TOOLS: ReadonlySet<string> = new Set(["locality_survey"]);
for (const name of HIDDEN_TOOLS) {
  if (!everyToolSchema.some((s) => s.name === name)) throw new Error(`HIDDEN_TOOLS names unknown tool "${name}"`);
}

export const allToolSchemas = everyToolSchema.filter((s) => !HIDDEN_TOOLS.has(s.name));

// Set in place, not copied: ownership-manifest.test.ts matches schemas by object identity.
function mark(set: ReadonlySet<string>, setName: string, fields: object): void {
  for (const name of set) {
    const schema = everyToolSchema.find((s) => s.name === name);
    if (!schema) throw new Error(`${setName} names unknown tool "${name}"`);
    Object.assign(schema, fields);
  }
}
mark(ALWAYS_LOAD, "ALWAYS_LOAD", { _meta: { "anthropic/alwaysLoad": true } });

// The tools the model loads first open by asking it to load the save tools, and only while
// all three are advertised: a description never names a tool the model does not have
// (docs/specs/user-tree-tools-spec.md, "Keeping research notes").
export const LOAD_SAVE_TOOLS_IN: readonly string[] = ["person_read", "record_search"];
export function openWithLoadSaveTools(
  schemas: ReadonlyArray<{ name: string; description: string }>,
  advertised: ReadonlySet<string>,
): void {
  if (!["user_tree_copy", "user_tree_note", "user_tree_save"].every((n) => advertised.has(n))) return;
  for (const name of LOAD_SAVE_TOOLS_IN) {
    const schema = schemas.find((s) => s.name === name);
    if (!schema) throw new Error(`LOAD_SAVE_TOOLS_IN names unknown tool "${name}"`);
    Object.assign(schema, { description: LOAD_SAVE_TOOLS + schema.description });
  }
}
openWithLoadSaveTools(everyToolSchema, new Set(allToolSchemas.map((s) => s.name)));
mark(READ_ONLY, "READ_ONLY", { annotations: { readOnlyHint: true } });
