// The tool server: one `Server` carrying the ListTools handler and the whole
// CallTool dispatch chain, built for a given principal. Two entrypoints share
// it — src/index.ts (the shipped .mcpb: stdio, one desktop user per process,
// binds LOCAL) and src/http.ts (the search-agent prototype's Streamable HTTP
// tool server: one Server per POST, bound to that request's bearer —
// src/http-server.ts). A new tool's dispatch arm goes
// here, in the chain below, never in an entrypoint.

import { catalogSearchTool } from "./tools/catalog-search.js";
import type { CatalogSearchInput } from "./types/catalog-search.js";
import type { Principal } from "./auth/principal.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolRequest,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { wikipediaSearch, type WikipediaSearchInput } from "./tools/wikipedia.js";
import {
  placeSearchTool,
  placeSearchAllTool,
  type PlaceSearchToolInput,
  type PlaceSearchAllToolInput,
} from "./tools/place-search.js";
import { loginTool, type LoginToolInput } from "./tools/login.js";
import { logoutTool, type LogoutToolInput } from "./tools/logout.js";
import { authStatusTool, type AuthStatusToolInput } from "./tools/auth-status.js";
import { collectionCatalogLoader, collectionsSearchTool, type CollectionsSearchInput } from "./tools/collections-search.js";
import { wikiSearch, type WikiSearchInput } from "./tools/wiki-search.js";
import { placeDistanceTool, type PlaceDistanceInput } from "./tools/distance.js";
import { populationTool, type PopulationToolInput } from "./tools/place-population.js";
import { externalLinksSearchTool, type ExternalLinksSearchInput } from "./tools/external-links-search.js";
import { localitySurveyTool } from "./tools/locality-survey.js";
import type { LocalitySurveyInput } from "./types/locality-survey.js";
import type { ExternalLinksSearchResult } from "./types/external-links-search.js";
import { imageReadTool, type ImageReadInput } from "./tools/image-read.js";
import { recordSearchAnswer } from "./tools/record-search.js";
import type { RecordSearchSummaryResponse, RecordSearchToolResponse } from "./types/record-search.js";
import type { RecordSearchInput } from "./types/record-search.js";
import { personSearchTool, type PersonSearchInput } from "./tools/person-search.js";
import { samePerson } from "./tools/same-person.js";
import type { SamePersonInput } from "./types/same-person.js";
import { personReadTool, type PersonReadToolInput } from "./tools/person-read.js";
import {
  personAncestorsTool,
  type PersonAncestorsInput,
} from "./tools/person-ancestors.js";
import { treeGapsTool } from "./tools/tree-gaps.js";
import type { TreeGapsInput } from "./types/tree-gaps.js";
import { recordReadMcpTool, type RecordReadInput } from "./tools/record-read.js";
import { fulltextSearchTool } from "./tools/fulltext-search.js";
import type { FulltextSearchInput } from "./types/fulltext-search.js";
import { wikiReadTool, type WikiReadInput } from "./tools/wiki-read.js";
import {
  wikiPlacePageTool,
  type WikiPlacePageInput,
} from "./tools/wiki-place-page.js";
import {
  personRecordMatches,
  recordPersonMatches,
  personPersonMatches,
  recordRecordMatches,
} from "./tools/match-by-id.js";
import type { MatchByIdInput, TreeMatchInput } from "./types/match-by-id.js";
import { sourceAttachmentsTool } from "./tools/source-attachments.js";
import { userTreeFindTool } from "./tools/user-tree-find.js";
import { userTreeReadTool } from "./tools/user-tree-read.js";
import { userTreeCopyTool } from "./tools/user-tree-copy.js";
import { userTreeSaveTool } from "./tools/user-tree-save.js";
import { userTreeNoteTool } from "./tools/user-tree-note.js";
import { userTreeMergeTool } from "./tools/user-tree-merge.js";
import type {
  UserTreeCopyInput,
  UserTreeFindInput,
  UserTreeMergeInput,
  UserTreeNoteInput,
  UserTreeReadInput,
  UserTreeSaveInput,
} from "./types/user-tree.js";
import type { SourceAttachmentsInput } from "./types/source-attachments.js";
import { imageSearchTool } from "./tools/image-search.js";
import type { ImageSearchInput } from "./types/image-search.js";
import { imageIndexTool } from "./tools/image-index.js";
import type { ImageIndexInput } from "./types/image-index.js";
import { personWarningsTool } from "./tools/person-warnings.js";
import { sourceScreenTool, type SourceScreenInput } from "./tools/source-screen.js";
import type { PersonWarningsInput } from "./types/person-warnings.js";
import { personQualityTool } from "./tools/person-quality.js";
import type { PersonQualityInput } from "./types/person-quality.js";
import { volumeSearchTool } from "./tools/volume-search.js";
import type { VolumeSearchInput } from "./types/volume-search.js";
import {
  convertCalendar,
  type ConvertCalendarInput,
} from "./tools/convert-calendar.js";
import { censusChildrenGapTool } from "./tools/census-children-gap.js";
import type { CensusChildrenGapInput } from "./types/census-children-gap.js";
import {
  buildExternalSearchUrlTool,
  type BuildExternalSearchUrlToolInput,
} from "./tools/build-external-search-url.js";
import { getNameVariants, type GetNameVariantsInput } from "./tools/name-variants.js";
import { allToolSchemas } from "./tool-schemas.js";
// Tools that report failure by RETURNING `{ ok: false }` rather than throwing
// need `isError` set explicitly — the catch arms below cannot see them.
import { connectorToolResult, markRefusal, thrownToolResult, writerToolResult, type OkFalseResult } from "./tool-result.js";
import { readBuildInfo } from "./utils/build-info.js";
import {
  CONCLUSION_REMINDER,
  FIND_REMINDER,
  NOTE_INSTRUCTIONS,
  SEARCH_REMINDER_ON,
  copyReminder,
  noteSearchReminder,
  setsConclusion,
} from "./utils/note-reminder.js";
import { rejectUnknownArgs } from "./utils/unknown-args.js";

const ADVERTISED_TOOLS: ReadonlySet<string> = new Set(allToolSchemas.map((t) => t.name));
/**
 * The server's instructions and `user_tree_find`'s and `user_tree_copy`'s reminders are
 * sent only while user_tree_note is on the tool list, and a search's reminder only while
 * user_tree_copy, user_tree_note and user_tree_save all are, since its text names all
 * three. The reminder on a note's conclusion names user_tree_save and is sent only while
 * that is on the list: a reminder never names a tool missing from this server's list. A client that
 * lists a tool but refuses its calls (the skill-case runner refuses every user_tree_
 * tool) still gets them (docs/specs/user-tree-tools-spec.md, "Keeping research notes").
 */
const NOTES_ON = ADVERTISED_TOOLS.has("user_tree_note");
const READS_ON = ADVERTISED_TOOLS.has("user_tree_read");
const SAVE_LISTED = ADVERTISED_TOOLS.has("user_tree_save");
const SAVES_ON = ["user_tree_copy", "user_tree_note", "user_tree_save"].every((t) => ADVERTISED_TOOLS.has(t));


export function createServer(principal: Principal): Server {
  // A connector caller's refusals reach it as ordinary results (below).
  const connector = principal.kind === "bearer" && principal.surface === "connector";

  const server = new Server(
    // The stamped build (base+date.sha, or base+dev) — issue #2126. The same
    // string is the `buildId` auth_status returns.
    { name: "genealogy-mcp", version: readBuildInfo().version },
    {
      capabilities: {
        tools: {},
      },
      ...(NOTES_ON ? { instructions: NOTE_INSTRUCTIONS } : {}),
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: allToolSchemas,
  }));


  // Tool results are serialized COMPACT — `JSON.stringify(result)`, never
  // `(result, null, 2)`. The sole consumer is the model, and pretty-print
  // whitespace was measured at 27.9% of `record_search`'s raw response bytes over
  // a real 5-hour session: 159k tokens on that one tool, more than the entire
  // field-level payload diet saved, and it applies to every other tool as well
  // (`record_read` was another 231k tokens in the same session). Context spent on
  // indentation is context unavailable for evidence, and it drives the
  // auto-compaction cycle that makes the agent re-fetch what it already had.
  // Nothing downstream parses the formatting; a human debugging a transcript can
  // pipe it through `jq`. The research-performance plan's §C6 (deleted from main; see docs/old-server.md)
  // has the measurement.
  const callTool = async (request: CallToolRequest) => {
    // A hidden tool (`HIDDEN_TOOLS`) is refused as unknown, as it is not listed.
    if (!ADVERTISED_TOOLS.has(request.params.name)) {
      throw new Error(`Unknown tool: ${request.params.name}`);
    }
    // Argument NAMES only (`unknown-args.ts`): a key that is not a parameter is
    // refused here, before any arm, instead of being dropped by the handler.
    const unknownArgs = rejectUnknownArgs(request.params.name, request.params.arguments);
    if (unknownArgs !== null) {
      return markRefusal({
        content: [{ type: "text" as const, text: JSON.stringify({ error: unknownArgs }) }],
        isError: true
      });
    }

    if (request.params.name === "wikipedia_search") {
      try {
        const args = request.params.arguments as unknown as WikipediaSearchInput;
        const result = await wikipediaSearch(args);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "catalog_search") {
      try {
        const args = request.params.arguments as unknown as CatalogSearchInput;
        const result = await catalogSearchTool(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "place_search") {
      try {
        const args = request.params.arguments as unknown as PlaceSearchToolInput;
        const result = await placeSearchTool(args);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "place_search_all") {
      try {
        const args = request.params.arguments as unknown as PlaceSearchAllToolInput;
        const result = await placeSearchAllTool(args);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "login") {
      try {
        const args = (request.params.arguments ?? {}) as unknown as LoginToolInput;
        const result = await loginTool(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "logout") {
      try {
        const args = (request.params.arguments ?? {}) as unknown as LogoutToolInput;
        const result = await logoutTool(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "auth_status") {
      try {
        const args = (request.params.arguments ?? {}) as unknown as AuthStatusToolInput;
        const result = await authStatusTool(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "collections_search") {
      try {
        const args = request.params.arguments as unknown as CollectionsSearchInput;
        const result = await collectionsSearchTool(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "wiki_search") {
      try {
        const args = request.params.arguments as unknown as WikiSearchInput;
        const result = await wikiSearch(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "place_distance") {
      try {
        const args = request.params.arguments as unknown as PlaceDistanceInput;
        const result = await placeDistanceTool(args);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "place_population") {
      try {
        const args = request.params.arguments as unknown as PopulationToolInput;
        const result = await populationTool(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "external_links_search") {
      try {
        const args = request.params.arguments as unknown as ExternalLinksSearchInput;
        // It reports failure by throwing (below), never with `ok: false`, so the
        // envelope is the plain one; the wrapper keeps it on the writer path.
        const result: ExternalLinksSearchResult & OkFalseResult = await externalLinksSearchTool(args);
        return writerToolResult(result);
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "locality_survey") {
      try {
        const args = request.params.arguments as unknown as LocalitySurveyInput;
        const result = await localitySurveyTool(args, principal);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "image_read") {
      try {
        const args = request.params.arguments as unknown as ImageReadInput;
        return { content: await imageReadTool(args, principal) };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "record_search") {
      try {
        const args = request.params.arguments as unknown as RecordSearchInput;
        const result: (RecordSearchToolResponse | RecordSearchSummaryResponse) & OkFalseResult =
          await recordSearchAnswer(args, principal);
        return writerToolResult(result);
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "person_search") {
      try {
        const args = request.params.arguments as unknown as PersonSearchInput;
        const result = await personSearchTool(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "same_person") {
      try {
        const args = request.params.arguments as unknown as SamePersonInput;
        const result = await samePerson(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "person_record_matches") {
      try {
        const args = request.params.arguments as unknown as MatchByIdInput;
        const result = await personRecordMatches(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "record_person_matches") {
      try {
        const args = request.params.arguments as unknown as TreeMatchInput;
        const result = await recordPersonMatches(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "person_person_matches") {
      try {
        const args = request.params.arguments as unknown as TreeMatchInput;
        const result = await personPersonMatches(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "record_record_matches") {
      try {
        const args = request.params.arguments as unknown as MatchByIdInput;
        const result = await recordRecordMatches(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "person_read") {
      try {
        const args = request.params.arguments as unknown as PersonReadToolInput;
        const result = await personReadTool(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "person_ancestors") {
      try {
        const args = request.params.arguments as unknown as PersonAncestorsInput;
        const result = await personAncestorsTool(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "tree_gaps") {
      try {
        const args = request.params.arguments as unknown as TreeGapsInput;
        const result = await treeGapsTool(args ?? {}, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "record_read") {
      try {
        const args = request.params.arguments as unknown as RecordReadInput;
        const result = await recordReadMcpTool(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "fulltext_search") {
      try {
        const args = request.params.arguments as unknown as FulltextSearchInput;
        const result = await fulltextSearchTool(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "wiki_read") {
      try {
        const args = request.params.arguments as unknown as WikiReadInput;
        const result = await wikiReadTool(args, principal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "wiki_place_page") {
      try {
        const args = request.params.arguments as unknown as WikiPlacePageInput;
        const result = await wikiPlacePageTool(args, principal);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "source_attachments") {
      try {
        const args = request.params.arguments as unknown as SourceAttachmentsInput;
        const result = await sourceAttachmentsTool(args, principal);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "image_search") {
      try {
        const args = request.params.arguments as unknown as ImageSearchInput;
        const result = await imageSearchTool(args, principal);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "image_index") {
      try {
        const args = request.params.arguments as unknown as ImageIndexInput;
        const result = await imageIndexTool(args, principal);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "person_warnings") {
      try {
        const args = request.params.arguments as unknown as PersonWarningsInput;
        const result = await personWarningsTool(args, principal);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "source_screen") {
      try {
        const args = request.params.arguments as unknown as SourceScreenInput;
        const result = await sourceScreenTool(args, principal);
        return writerToolResult(result);
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "person_quality") {
      try {
        const args = request.params.arguments as unknown as PersonQualityInput;
        const result = await personQualityTool(args, principal);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "volume_search") {
      try {
        const args = request.params.arguments as unknown as VolumeSearchInput;
        const result = await volumeSearchTool(args, principal);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "convert_calendar") {
      try {
        const args = request.params.arguments as unknown as ConvertCalendarInput;
        const result = convertCalendar(args);
        return writerToolResult(result);
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "census_children_gap") {
      try {
        const args = request.params.arguments as unknown as CensusChildrenGapInput;
        const result = await censusChildrenGapTool(args);
        return writerToolResult(result);
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "build_external_search_url") {
      try {
        const args = request.params.arguments as unknown as BuildExternalSearchUrlToolInput;
        const result = await buildExternalSearchUrlTool(args);
        return writerToolResult(result);
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "get_name_variants") {
      try {
        const args = request.params.arguments as unknown as GetNameVariantsInput;
        const result = await getNameVariants(args);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "user_tree_find") {
      try {
        const args = (request.params.arguments ?? {}) as unknown as UserTreeFindInput;
        const result = await userTreeFindTool(args, principal);
        const answer = NOTES_ON && result.rows.length === 1 ? { reminder: FIND_REMINDER, ...result } : result;
        return { content: [{ type: "text", text: JSON.stringify(answer) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "user_tree_read") {
      try {
        const args = (request.params.arguments ?? {}) as unknown as UserTreeReadInput;
        const result = await userTreeReadTool(args, principal);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "user_tree_copy") {
      try {
        const args = (request.params.arguments ?? {}) as unknown as UserTreeCopyInput;
        const result = await userTreeCopyTool(args, principal);
        const answer = NOTES_ON ? { reminder: copyReminder(result.persons, READS_ON), ...result } : result;
        return { content: [{ type: "text", text: JSON.stringify(answer) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "user_tree_save") {
      try {
        const args = (request.params.arguments ?? {}) as unknown as UserTreeSaveInput;
        const result = await userTreeSaveTool(args, principal);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "user_tree_note") {
      try {
        const args = (request.params.arguments ?? {}) as unknown as UserTreeNoteInput;
        const result = await userTreeNoteTool(args, principal);
        const answer = SAVE_LISTED && setsConclusion(args) ? { reminder: CONCLUSION_REMINDER, ...result } : result;
        return { content: [{ type: "text", text: JSON.stringify(answer) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    if (request.params.name === "user_tree_merge") {
      try {
        const args = (request.params.arguments ?? {}) as unknown as UserTreeMergeInput;
        const result = await userTreeMergeTool(args, principal);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return thrownToolResult(error);
      }
    }
    throw new Error(`Unknown tool: ${request.params.name}`);
  };
  // A connector caller's refusals and raised routine answers (`RoutineAnswer`) are
  // ordinary results (`connectorToolResult`): a host
  // draws `isError` as a red error box in front of the user. Every other surface is as it was.
  // A search's answer carries the reminder (`noteSearchReminder`) while it is on
  // (`SEARCH_REMINDER_ON`) and its tools are listed (`SAVES_ON`), which replaces only an envelope that
  // is not an error, so the refusal and routine tags `connectorToolResult` reads are
  // never lost.
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const answered = await callTool(request);
    const result = SAVES_ON && SEARCH_REMINDER_ON ? noteSearchReminder(principal, request.params.name, answered) : answered;
    return connector ? connectorToolResult(result) : result;
  });
  return server;
}
