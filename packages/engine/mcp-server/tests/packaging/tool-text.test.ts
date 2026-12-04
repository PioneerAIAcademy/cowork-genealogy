import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as toolSchemasModule from "../../src/tool-schemas.js";
import { allToolSchemas } from "../../src/tool-schemas.js";
import { moduleFacts, tsFiles } from "../helpers/import-graph.js";
import { connectedClient } from "../helpers/list-tools.js";
import {
  AGENT_NAMES,
  DROPPED_TOOLS,
  SKILL_NAMES,
  bannedMatches,
  judge,
  pkgRel,
  readSource,
  scanSchema,
  scanSource,
  walkImports,
  type Hit,
  type Known,
  type SchemaSkips,
} from "../helpers/tool-text-scan.js";

/**
 * The lite server has no plugin, so the model gets no research method from anywhere but the text the tools
 * themselves show: a description, a parameter's description, an error, a hint in a result. That text may not
 * name an agent or a skill, use the project's vocabulary (assertions, plan items, log entries, `research.json`),
 * or name a tool the server no longer serves. This lint reads what the model reads:
 *
 *  - every kept tool's BUILT schema from `allToolSchemas`: its name, its description, every string inside
 *    `inputSchema` and every property name;
 *  - the string literals (comments excluded) of every source file that can show text to a caller: the files
 *    that define the kept tools, `src/server.ts`, `src/tool-result.ts`, `src/auth/`, and what they import at
 *    runtime. A literal with a space in it is prose; a no-space literal counts only for a file name or a
 *    hyphenated agent or skill name, so a field name used as a key does not.
 *
 * A hit is a failure unless `KNOWN_HITS` lists it, and a listed entry that matches nothing is a failure too,
 * so the list only shrinks. Whoever cleans a hit deletes its entry.
 *
 * Merge order: #4960 first (it deletes 22 tools, the plugin, the project gate and the `projectPath` injection),
 * then #4961 and #4962 in either order. Until #4960 lands, the `AWAITING_4960` block carries the parts of the
 * scan its deletions will make unnecessary. When it lands, the block's first test fails: delete the block and
 * the `#4960` entries, and clean what is left. Whichever of #4961 and #4962 merges second leaves no `#4961`
 * entry.
 */

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..", "..");
const src = join(pkgRoot, "src");
const rel = (file: string): string => pkgRel(pkgRoot, file);

// ─── Who owns what ──────────────────────────────────────────────────────────

/** The kept tools #4961 strips the project state from. Their text is theirs to clean. */
const TOOLS_OWNED_BY_4961: ReadonlySet<string> = new Set([
  "build_external_search_url",
  "census_children_gap",
  "fulltext_search",
  "image_read",
  "image_transcribe",
  "locality_survey",
  "person_quality",
  "person_read",
  "person_warnings",
  "record_read",
  "record_search",
  "same_person",
  "tree_gaps",
  "volume_bisect",
]);

/** The kept tool #4995 rebuilds to take a person ID with no project. Its text is theirs to clean. */
const TOOLS_OWNED_BY_4995: ReadonlySet<string> = new Set(["source_screen"]);

/** Files #4960 edits whose text is left once its tools are gone, so their hits are listed for it. */
const FILES_OWNED_BY_4960: ReadonlySet<string> = new Set([
  "src/utils/tool-hint-messages.ts",
  "src/utils/unknown-args.ts",
]);

/**
 * Imports the walk does not follow, each one a file that imports project state for a reason that is not this PR's.
 * The text behind the import is still scanned, through #4961's tools, which reach it too: only its owner changes. The
 * importer never calls the I/O behind it. Each edge expires when the import is gone or when it hides nothing
 * (the tests below), and carries its reason in a comment.
 */
const UNFOLLOWED_EDGES: ReadonlyArray<{ from: string; to: string }> = [
  // external_links_search takes two pure helpers (dedupeCollections, yearNum) from the store module and never calls
  // its project I/O: its no-project tests record every store call and see none. The module stays as it is for
  // #4961's build_external_search_url. Behind it sit project-io.ts and the file store.
  { from: "src/tools/external-links-search.ts", to: "src/utils/external-collections-store.ts" },
  // server.ts imports project-links.ts only for the dispatch arm of #4961's build_external_search_url, which hands
  // the tool the project's links. #4961 retires both. Behind it sits the file store.
  { from: "src/server.ts", to: "src/utils/project-links.ts" },
];

/**
 * Banned hits #4961 removes. Its PR deletes an entry when it cleans the hit (a stale entry fails the lint).
 * An entry may sit only on one of #4961's tools' schemas or files, or on a module one of its tools reaches that
 * this PR's own closure does not, so this PR cannot park its own text here.
 */
const OWNED_BY_4961: Known[] = [
  { owner: "#4961", where: "schema:build_external_search_url", term: "log entry" },
  { owner: "#4961", where: "schema:build_external_search_url", term: "plan item" },
  { owner: "#4961", where: "schema:build_external_search_url", term: "projectPath" },
  { owner: "#4961", where: "schema:build_external_search_url", term: "research.json" },
  { owner: "#4961", where: "schema:build_external_search_url", term: "search-external-sites" },
  { owner: "#4961", where: "schema:census_children_gap", term: "projectPath" },
  { owner: "#4961", where: "schema:census_children_gap", term: "tree.gedcomx.json" },
  { owner: "#4961", where: "schema:fulltext_search", term: "projectPath" },
  { owner: "#4961", where: "schema:fulltext_search", term: "research_log_append" },
  { owner: "#4961", where: "schema:fulltext_search", term: "resultsRef" },
  { owner: "#4961", where: "schema:image_read", term: "projectPath" },
  { owner: "#4961", where: "schema:image_transcribe", term: "log entry" },
  { owner: "#4961", where: "schema:image_transcribe", term: "plan item" },
  { owner: "#4961", where: "schema:image_transcribe", term: "projectPath" },
  { owner: "#4961", where: "schema:image_transcribe", term: "record-structurer" },
  { owner: "#4961", where: "schema:image_transcribe", term: "research_log_append" },
  { owner: "#4961", where: "schema:image_transcribe", term: "resultsRef" },
  { owner: "#4961", where: "schema:image_transcribe", term: "sidecar_read" },
  { owner: "#4961", where: "schema:locality_survey", term: "projectPath" },
  { owner: "#4961", where: "schema:locality_survey", term: "research_append" },
  { owner: "#4961", where: "schema:locality_survey", term: "resultsRef" },
  { owner: "#4961", where: "schema:person_quality", term: "projectPath" },
  { owner: "#4961", where: "schema:person_read", term: "projectPath" },
  { owner: "#4961", where: "schema:person_read", term: "tree.gedcomx.json" },
  { owner: "#4961", where: "schema:person_warnings", term: "projectPath" },
  { owner: "#4961", where: "schema:person_warnings", term: "tree.gedcomx.json" },
  { owner: "#4961", where: "schema:record_read", term: "assertion" },
  { owner: "#4961", where: "schema:record_read", term: "extraction_append" },
  { owner: "#4961", where: "schema:record_read", term: "merge_warnings" },
  { owner: "#4961", where: "schema:record_read", term: "projectPath" },
  { owner: "#4961", where: "schema:record_read", term: "research_log_append" },
  { owner: "#4961", where: "schema:record_read", term: "research_query" },
  { owner: "#4961", where: "schema:record_read", term: "resultsRef" },
  { owner: "#4961", where: "schema:record_search", term: "assertion" },
  { owner: "#4961", where: "schema:record_search", term: "log entry" },
  { owner: "#4961", where: "schema:record_search", term: "plan item" },
  { owner: "#4961", where: "schema:record_search", term: "projectPath" },
  { owner: "#4961", where: "schema:record_search", term: "rank_search_matches" },
  { owner: "#4961", where: "schema:record_search", term: "research_log_append" },
  { owner: "#4961", where: "schema:record_search", term: "research_query" },
  { owner: "#4961", where: "schema:record_search", term: "resultsRef" },
  { owner: "#4961", where: "schema:record_search", term: "subjectId" },
  { owner: "#4961", where: "schema:record_search", term: "tree.gedcomx.json" },
  { owner: "#4961", where: "schema:same_person", term: "assertion" },
  { owner: "#4961", where: "schema:same_person", term: "projectPath" },
  { owner: "#4961", where: "schema:same_person", term: "tree.gedcomx.json" },
  { owner: "#4961", where: "schema:tree_gaps", term: "projectPath" },
  { owner: "#4961", where: "schema:volume_bisect", term: "projectPath" },
  { owner: "#4961", where: "src/tools/build-external-search-url.ts", term: "log entry" },
  { owner: "#4961", where: "src/tools/build-external-search-url.ts", term: "plan item" },
  { owner: "#4961", where: "src/tools/build-external-search-url.ts", term: "projectPath" },
  { owner: "#4961", where: "src/tools/build-external-search-url.ts", term: "project_context" },
  { owner: "#4961", where: "src/tools/build-external-search-url.ts", term: "research.json" },
  { owner: "#4961", where: "src/tools/build-external-search-url.ts", term: "research_log_append" },
  { owner: "#4961", where: "src/tools/build-external-search-url.ts", term: "research_query" },
  { owner: "#4961", where: "src/tools/build-external-search-url.ts", term: "search-external-sites" },
  { owner: "#4961", where: "src/tools/census-children-gap.ts", term: "projectPath" },
  { owner: "#4961", where: "src/tools/census-children-gap.ts", term: "tree.gedcomx.json" },
  { owner: "#4961", where: "src/tools/fulltext-search.ts", term: "projectPath" },
  { owner: "#4961", where: "src/tools/fulltext-search.ts", term: "research_log_append" },
  { owner: "#4961", where: "src/tools/fulltext-search.ts", term: "resultsRef" },
  { owner: "#4961", where: "src/tools/image-transcribe-mcp.ts", term: "log entry" },
  { owner: "#4961", where: "src/tools/image-transcribe-mcp.ts", term: "plan item" },
  { owner: "#4961", where: "src/tools/image-transcribe-mcp.ts", term: "projectPath" },
  { owner: "#4961", where: "src/tools/image-transcribe-mcp.ts", term: "record-structurer" },
  { owner: "#4961", where: "src/tools/image-transcribe-mcp.ts", term: "research_log_append" },
  { owner: "#4961", where: "src/tools/image-transcribe-mcp.ts", term: "resultsRef" },
  { owner: "#4961", where: "src/tools/image-transcribe-mcp.ts", term: "sidecar_read" },
  { owner: "#4961", where: "src/tools/image-transcribe.ts", term: "projectPath" },
  { owner: "#4961", where: "src/tools/image-transcribe.ts", term: "sidecar_read" },
  { owner: "#4961", where: "src/tools/locality-survey.ts", term: "projectPath" },
  { owner: "#4961", where: "src/tools/locality-survey.ts", term: "research_append" },
  { owner: "#4961", where: "src/tools/locality-survey.ts", term: "resultsRef" },
  { owner: "#4961", where: "src/tools/person-quality.ts", term: "projectPath" },
  { owner: "#4961", where: "src/tools/person-quality.ts", term: "tree.gedcomx.json" },
  { owner: "#4961", where: "src/tools/person-read.ts", term: "projectPath" },
  { owner: "#4961", where: "src/tools/person-read.ts", term: "tree.gedcomx.json" },
  { owner: "#4961", where: "src/tools/person-warnings.ts", term: "projectPath" },
  { owner: "#4961", where: "src/tools/person-warnings.ts", term: "research.json" },
  { owner: "#4961", where: "src/tools/person-warnings.ts", term: "tree.gedcomx.json" },
  { owner: "#4961", where: "src/tools/record-read.ts", term: "assertion" },
  { owner: "#4961", where: "src/tools/record-read.ts", term: "extraction_append" },
  { owner: "#4961", where: "src/tools/record-read.ts", term: "merge_warnings" },
  { owner: "#4961", where: "src/tools/record-read.ts", term: "projectPath" },
  { owner: "#4961", where: "src/tools/record-read.ts", term: "research_log_append" },
  { owner: "#4961", where: "src/tools/record-read.ts", term: "research_query" },
  { owner: "#4961", where: "src/tools/record-read.ts", term: "resultsRef" },
  { owner: "#4961", where: "src/tools/record-search.ts", term: "assertion" },
  { owner: "#4961", where: "src/tools/record-search.ts", term: "log entry" },
  { owner: "#4961", where: "src/tools/record-search.ts", term: "plan item" },
  { owner: "#4961", where: "src/tools/record-search.ts", term: "projectPath" },
  { owner: "#4961", where: "src/tools/record-search.ts", term: "rank_search_matches" },
  { owner: "#4961", where: "src/tools/record-search.ts", term: "research_log_append" },
  { owner: "#4961", where: "src/tools/record-search.ts", term: "research_query" },
  { owner: "#4961", where: "src/tools/record-search.ts", term: "resultsRef" },
  { owner: "#4961", where: "src/tools/record-search.ts", term: "subjectId" },
  { owner: "#4961", where: "src/tools/record-search.ts", term: "tree.gedcomx.json" },
  { owner: "#4961", where: "src/tools/same-person.ts", term: "assertion" },
  { owner: "#4961", where: "src/tools/same-person.ts", term: "projectPath" },
  { owner: "#4961", where: "src/tools/same-person.ts", term: "research.json" },
  { owner: "#4961", where: "src/tools/same-person.ts", term: "tree.gedcomx.json" },
  { owner: "#4961", where: "src/utils/browse-budget.ts", term: "research_log_append" },
  { owner: "#4961", where: "src/utils/image-store.ts", term: "projectPath" },
  { owner: "#4961", where: "src/utils/in-project.ts", term: "research.json" },
  { owner: "#4961", where: "src/utils/index-readings.ts", term: "research.json" },
  { owner: "#4961", where: "src/utils/record-extract.ts", term: "assertion" },
  { owner: "#4961", where: "src/utils/record-extract.ts", term: "convert-dates" },
  { owner: "#4961", where: "src/utils/staged-compaction.ts", term: "projectPath" },
  { owner: "#4961", where: "src/utils/staged-compaction.ts", term: "sidecar_read" },
  { owner: "#4961", where: "src/utils/starting-tree.ts", term: "tree.gedcomx.json" },
  { owner: "#4961", where: "src/utils/tree-person.ts", term: "tree.gedcomx.json" },
];

/**
 * Banned hits #4995 removes when it rebuilds `source_screen`: the same rule as #4961's, rooted at
 * `src/tools/source-screen.ts`. A module both #4961's tools and `source_screen` reach may carry either owner; one
 * whose text #4961 leaves in place is listed here, since `source_screen` reaches it after #4961 too.
 */
const OWNED_BY_4995: Known[] = [
  { owner: "#4995", where: "schema:source_screen", term: "extraction_append" },
  { owner: "#4995", where: "schema:source_screen", term: "projectPath" },
  { owner: "#4995", where: "schema:source_screen", term: "research.json" },
  { owner: "#4995", where: "schema:source_screen", term: "tree.gedcomx.json" },
  { owner: "#4995", where: "src/store/fs-project-store.ts", term: "research.json" },
  { owner: "#4995", where: "src/store/fs-project-store.ts", term: "tree.gedcomx.json" },
  { owner: "#4995", where: "src/tools/source-screen.ts", term: "extraction_append" },
  { owner: "#4995", where: "src/tools/source-screen.ts", term: "projectPath" },
  { owner: "#4995", where: "src/tools/source-screen.ts", term: "research.json" },
  { owner: "#4995", where: "src/tools/source-screen.ts", term: "tree.gedcomx.json" },
  { owner: "#4995", where: "src/utils/owed-findings.ts", term: "assertion" },
  { owner: "#4995", where: "src/utils/owed-findings.ts", term: "proof-conclusion" },
  { owner: "#4995", where: "src/utils/owed-findings.ts", term: "question-selection" },
  { owner: "#4995", where: "src/utils/persona-copy.ts", term: "assertion" },
  { owner: "#4995", where: "src/utils/plan-item-plausibility.ts", term: "plan item" },
  { owner: "#4995", where: "src/utils/plan-item-plausibility.ts", term: "search-external-sites" },
  { owner: "#4995", where: "src/utils/prior-image-read.ts", term: "research.json" },
  { owner: "#4995", where: "src/utils/project-io.ts", term: "init-project" },
  { owner: "#4995", where: "src/utils/project-io.ts", term: "projectPath" },
  { owner: "#4995", where: "src/utils/project-io.ts", term: "project_create" },
  { owner: "#4995", where: "src/utils/project-io.ts", term: "research.json" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "assertion" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "conflict-resolution" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "extraction_append" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "hypothesis-tracking" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "locality-guide" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "log entry" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "person-evidence" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "proof-conclusion" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "record-structurer" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "research-exhaustiveness" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "research-plan" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "search-external-sites" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "search-hints" },
  { owner: "#4995", where: "src/utils/question-state.ts", term: "search-records" },
  { owner: "#4995", where: "src/utils/results-staging.ts", term: "extraction_append" },
  { owner: "#4995", where: "src/utils/results-staging.ts", term: "log entry" },
  { owner: "#4995", where: "src/utils/results-staging.ts", term: "projectPath" },
  { owner: "#4995", where: "src/utils/results-staging.ts", term: "research.json" },
  { owner: "#4995", where: "src/utils/results-staging.ts", term: "research_log_append" },
  { owner: "#4995", where: "src/utils/results-staging.ts", term: "resultsRef" },
  { owner: "#4995", where: "src/utils/results-staging.ts", term: "sidecar_read" },
  { owner: "#4995", where: "src/utils/settled-birth-disputes.ts", term: "assertion" },
  { owner: "#4995", where: "src/utils/source-ref-resolver.ts", term: "assertion" },
  { owner: "#4995", where: "src/utils/source-ref-resolver.ts", term: "research.json" },
  { owner: "#4995", where: "src/utils/source-ref-resolver.ts", term: "research_append" },
  { owner: "#4995", where: "src/utils/source-ref-resolver.ts", term: "tree.gedcomx.json" },
  { owner: "#4995", where: "src/validation/claim-rules.ts", term: "assertion" },
  { owner: "#4995", where: "src/validation/person-id-refs.ts", term: "research.json" },
  { owner: "#4995", where: "src/validation/person-id-refs.ts", term: "tree.gedcomx.json" },
  { owner: "#4995", where: "src/validation/validator.ts", term: "assertion" },
  { owner: "#4995", where: "src/validation/validator.ts", term: "log entry" },
  { owner: "#4995", where: "src/validation/validator.ts", term: "plan item" },
  { owner: "#4995", where: "src/validation/validator.ts", term: "proof-conclusion" },
  { owner: "#4995", where: "src/validation/validator.ts", term: "research.json" },
  { owner: "#4995", where: "src/validation/validator.ts", term: "tree.gedcomx.json" },
];

/** Banned hits in files #4960 deletes or edits. Deleted with `AWAITING_4960`. */
const OWNED_BY_4960: Known[] = [
  { owner: "#4960", where: "src/utils/tool-hint-messages.ts", term: "assertion" },
  { owner: "#4960", where: "src/utils/tool-hint-messages.ts", term: "extraction_append" },
  { owner: "#4960", where: "src/utils/tool-hint-messages.ts", term: "project_create" },
  { owner: "#4960", where: "src/utils/tool-hint-messages.ts", term: "record-structurer" },
  { owner: "#4960", where: "src/utils/tool-hint-messages.ts", term: "tree-edit" },
  { owner: "#4960", where: "src/utils/tool-hint-messages.ts", term: "tree_correct" },
  { owner: "#4960", where: "src/utils/tool-hint-messages.ts", term: "tree_edit" },
  { owner: "#4960", where: "src/utils/unknown-args.ts", term: "research_query" },
];

const KNOWN_HITS: readonly Known[] = [...OWNED_BY_4960, ...OWNED_BY_4961, ...OWNED_BY_4995];

/** What `tool-schemas.ts` adds to every kept schema until #4960 deletes it. */
const INJECTED_PROJECT_PATH = { description: "Absolute path of the project directory. Required." };
const agentOnlyNote = (toolSchemasModule as { AGENT_ONLY_NOTE?: string }).AGENT_ONLY_NOTE;

/**
 * Files #4960 deletes besides the dropped tools' own (the connector-only tools are in no `allToolSchemas`, and the
 * project gate holds the refusal text). A module only they reach goes with them, so the walk does not enter them.
 */
const FILES_DELETED_BY_4960 = ["src/tools/project-view.ts", "src/utils/project-gate.ts"];

const SCHEMA_SKIPS: SchemaSkips = {
  descriptionPrefix: agentOnlyNote,
  injectedProjectPath: INJECTED_PROJECT_PATH,
};

// ─── The real tree ──────────────────────────────────────────────────────────

interface World {
  /** Kept tool name → the file that exports its schema (`src/tools/x.ts`). */
  toolFile: Map<string, string>;
  droppedFiles: Set<string>;
  keptSchemas: typeof allToolSchemas;
  /** Files that can show text to a caller (this PR's and #4961's), each as `src/…`. */
  full: Set<string>;
  /** The part of `full` this PR owns: no tool file but its own roots. */
  own: Set<string>;
  /** Where the own walk starts: this PR's tool files, `server.ts`, `tool-result.ts` and `src/auth/`. */
  ownRootFiles: string[];
  /** #4961's and #4995's tool files, which the own walk does not enter. */
  theirToolFiles: Set<string>;
  /** What #4961's tool files reach, and what `source-screen.ts` reaches, by runtime imports. */
  reach4961: Set<string>;
  reach4995: Set<string>;
  hits: Hit[];
}

const dropped: ReadonlySet<string> = new Set(DROPPED_TOOLS);

async function loadWorld(): Promise<World> {
  // Which file exports which schema, by object identity: 41 tools sit in fewer files, and a hand count goes stale.
  const byObject = new Map<unknown, string>(allToolSchemas.map((s) => [s, s.name]));
  const fileOf = new Map<string, string[]>();
  for (const f of tsFiles(join(src, "tools"))) {
    const mod = (await import(pathToFileURL(f).href)) as Record<string, unknown>;
    for (const value of Object.values(mod)) {
      const name = byObject.get(value);
      if (name !== undefined) fileOf.set(name, [...new Set([...(fileOf.get(name) ?? []), rel(f)])]);
    }
  }
  const twice = [...fileOf].filter(([, files]) => files.length !== 1);
  expect(twice, "each tool's schema is exported by exactly one file under src/tools/").toEqual([]);
  expect([...byObject.values()].filter((n) => !fileOf.has(n)), "a schema no file under src/tools/ exports").toEqual([]);

  const toolFile = new Map<string, string>();
  const droppedFiles = new Set<string>(FILES_DELETED_BY_4960.filter((f) => existsSync(join(pkgRoot, f))));
  for (const [name, [file]] of fileOf) {
    if (dropped.has(name)) droppedFiles.add(file);
    else toolFile.set(name, file);
  }
  // A file that exports a dropped tool and a kept one would be skipped whole, hiding the kept tool's text.
  expect(
    [...toolFile].filter(([, file]) => droppedFiles.has(file)),
    "a file that exports a kept tool and a dropped one",
  ).toEqual([]);

  const abs = (file: string): string => join(pkgRoot, file);
  const keptSchemas = allToolSchemas.filter((s) => !dropped.has(s.name));
  const ownRoots = [...toolFile]
    .filter(([name]) => !TOOLS_OWNED_BY_4961.has(name) && !TOOLS_OWNED_BY_4995.has(name))
    .map(([, file]) => file);
  const filesOf = (names: ReadonlySet<string>): string[] => [...toolFile].filter(([n]) => names.has(n)).map(([, f]) => f);
  const authFiles = tsFiles(join(src, "auth")).map(rel);
  const shared = ["src/server.ts", "src/tool-result.ts", ...authFiles];

  const enter =
    (tools: (file: string) => boolean) =>
    (from: string, to: string): boolean => {
      const r = rel(to);
      if (r === "src/tool-schemas.ts") return false; // its output is scanned through `allToolSchemas`, and it imports every tool
      if (rel(from) === "src/server.ts" && r.startsWith("src/tools/")) return false; // server.ts imports every tool
      if (droppedFiles.has(r)) return false; // a module only a dropped tool reaches is not scanned
      if (UNFOLLOWED_EDGES.some((e) => e.from === rel(from) && e.to === r)) return false;
      return !r.startsWith("src/tools/") || tools(r);
    };
  const everyToolFile = new Set(toolFile.values());
  const ownToolFiles = new Set(ownRoots);
  const theirToolFiles = new Set([...everyToolFile].filter((f) => !ownToolFiles.has(f)));
  const full = new Set([...walkImports([...everyToolFile, ...shared].map(abs), enter(() => true))].map(rel));
  // This PR's own walk enters no tool file of #4961's or #4995's: a tool file is a root of its owner and nobody else's.
  const own = new Set(
    [...walkImports([...ownToolFiles, ...shared].map(abs), enter((r) => !theirToolFiles.has(r)))].map(rel),
  );
  const reach4961 = new Set([...walkImports(filesOf(TOOLS_OWNED_BY_4961).map(abs), enter(() => true))].map(rel));
  const reach4995 = new Set([...walkImports(filesOf(TOOLS_OWNED_BY_4995).map(abs), enter(() => true))].map(rel));

  const hits: Hit[] = [];
  for (const schema of keptSchemas) hits.push(...scanSchema(schema, SCHEMA_SKIPS));
  for (const file of [...full].sort()) hits.push(...scanSource(readSource(abs(file)), file));
  return {
    toolFile,
    droppedFiles,
    keptSchemas,
    full,
    own,
    ownRootFiles: [...ownToolFiles, ...shared],
    theirToolFiles,
    reach4961,
    reach4995,
    hits,
  };
}

let world: World;
beforeAll(async () => {
  world = await loadWorld();
}, 60_000);

const metaOf = (schema: object): object => (schema as { _meta?: object })._meta ?? {};

/** Entries `KNOWN_HITS` may not hold: each names who may own the text and where it must sit. */
function ownerProblems(
  known: readonly Known[],
  ctx: {
    full: ReadonlySet<string>;
    own: ReadonlySet<string>;
    reach4961: ReadonlySet<string>;
    reach4995: ReadonlySet<string>;
  },
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  /** Tools whose schema, and files and modules (outside this PR's closure) whose text, an owner may list. */
  const owners = {
    "#4961": { tools: TOOLS_OWNED_BY_4961, reach: ctx.reach4961 },
    "#4995": { tools: TOOLS_OWNED_BY_4995, reach: ctx.reach4995 },
  } as const;
  for (const k of known) {
    const id = `{ owner: "${k.owner}", where: "${k.where}", term: "${k.term}" }`;
    if (seen.has(`${k.where}\n${k.term}`)) problems.push(`${id} is listed twice`);
    seen.add(`${k.where}\n${k.term}`);
    if (k.owner === "#4960") {
      if (k.where.startsWith("schema:") || !FILES_OWNED_BY_4960.has(k.where)) {
        problems.push(`${id}: #4960 owns only ${[...FILES_OWNED_BY_4960].join(", ")} (its schema leftovers are in AWAITING_4960)`);
      }
      continue;
    }
    const { tools, reach } = owners[k.owner];
    if (k.where.startsWith("schema:")) {
      if (!tools.has(k.where.slice("schema:".length))) {
        problems.push(`${id}: that is not one of ${k.owner}'s tools, so the text is this PR's (or another card's) to clean`);
      }
    } else if (ctx.own.has(k.where)) {
      problems.push(`${id}: ${k.where} is in this PR's own closure, so its text is this PR's to clean`);
    } else if (!reach.has(k.where)) {
      problems.push(`${id}: ${k.owner}'s tools do not reach ${k.where}, so ${k.owner} cannot own its text`);
    }
  }
  return problems;
}

// ─── The lint, over the real tree ───────────────────────────────────────────

describe("tool text: what the model reads names no agent, no skill, no project vocabulary and no dropped tool", () => {
  it("scans the kept tools' schemas and the source files that can show them text", () => {
    // A scan that reached nothing passes silently, so name what it must have reached.
    expect(world.keptSchemas.length, "no kept schema was scanned").toBeGreaterThan(30);
    for (const file of [
      "src/server.ts",
      "src/tool-result.ts",
      "src/tools/person-search.ts",
      "src/tools/source-screen.ts",
      "src/tools/wiki-place-page.ts",
      "src/auth/config.ts",
      "src/utils/search-helpers.ts",
    ]) {
      expect(world.full.has(file), `${file} is in the scan`).toBe(true);
    }
    expect(world.full.has("src/tool-schemas.ts"), "tool-schemas.ts is scanned through allToolSchemas, not read").toBe(false);
    expect([...world.full].filter((f) => world.droppedFiles.has(f)), "a dropped tool's file is in the scan").toEqual([]);
    expect(world.own.size).toBeLessThan(world.full.size);
  });

  it("a kept schema carries no text the scan does not read: only name, description, inputSchema and two flags", () => {
    const read = new Set(["name", "description", "inputSchema", "annotations", "_meta"]);
    const unread = world.keptSchemas.flatMap((s) => Object.keys(s).filter((k) => !read.has(k)).map((k) => `${s.name}.${k}`));
    expect(unread, "a schema field a client shows the model that scanSchema does not read: teach it").toEqual([]);
    const strings = world.keptSchemas.flatMap((s) =>
      Object.entries({ ...(s as { annotations?: object }).annotations, ...metaOf(s) })
        .filter(([, v]) => typeof v !== "boolean")
        .map(([k]) => `${s.name}.${k}`),
    );
    expect(strings, "annotations and _meta hold flags only; text there would reach the model unscanned").toEqual([]);
  });

  it("finds no banned term that KNOWN_HITS does not list, and no listed entry that finds nothing", () => {
    expect(
      judge(world.hits, KNOWN_HITS),
      "tool text a model reads names an agent or skill, uses project vocabulary, or names a dropped tool. " +
        "Delete the sentence (do not reword it); if the text is #4961's or #4960's to clean, list it in OWNED_BY_4961 / OWNED_BY_4960.",
    ).toEqual([]);
  });

  it("lists each known hit under an owner that may hold it", () => {
    expect(ownerProblems(KNOWN_HITS, world)).toEqual([]);
  });
});

describe("UNFOLLOWED_EDGES: imports the walk leaves alone", () => {
  it.each(UNFOLLOWED_EDGES.map((e) => [`${e.from} -> ${e.to}`, e] as const))("%s still exists and still hides banned text", (_name, edge) => {
    const imports = moduleFacts(join(pkgRoot, edge.from)).valueImports.map(rel);
    expect(imports, `${edge.from} no longer imports ${edge.to}: delete the entry from UNFOLLOWED_EDGES`).toContain(edge.to);
    // Following the edge would reach project state with banned text in it that no other route of this PR's own
    // walk reaches; if it would not, the entry excludes nothing.
    const others = UNFOLLOWED_EDGES.filter((e) => e !== edge);
    const ownWithout = walkImports(world.ownRootFiles.map((f) => join(pkgRoot, f)), (from, to) => {
      const [f, r] = [rel(from), rel(to)];
      return (
        r !== "src/tool-schemas.ts" &&
        !(f === "src/server.ts" && r.startsWith("src/tools/")) &&
        !world.droppedFiles.has(r) &&
        !world.theirToolFiles.has(r) &&
        !others.some((e) => e.from === f && e.to === r)
      );
    });
    const extra = [...ownWithout].map(rel).filter((f) => !world.own.has(f));
    const hidden = extra.flatMap((f) => scanSource(readSource(join(pkgRoot, f)), f));
    expect(hidden, `no banned text is hidden behind ${edge.from} -> ${edge.to}: delete the entry`).not.toEqual([]);
  });
});

// ─── What the lint leaves out until #4960 lands ─────────────────────────────

describe("AWAITING_4960: delete this block, and the OWNED_BY_4960 entries, once #4960 has landed", () => {
  it("#4960 has not landed: a dropped tool is still advertised", () => {
    const advertised = allToolSchemas.filter((s) => dropped.has(s.name)).map((s) => s.name);
    expect(
      advertised,
      "#4960 has landed (no dropped tool is in allToolSchemas): delete this describe block and the OWNED_BY_4960 entries, " +
        "stop skipping AGENT_ONLY_NOTE, the injected projectPath and the dropped tools' files, and clean every hit that is left",
    ).not.toEqual([]);
  });

  it("the AGENT_ONLY_NOTE prefix is still on a description and still holds a banned term", () => {
    expect(agentOnlyNote, "AGENT_ONLY_NOTE is gone: stop skipping it (SCHEMA_SKIPS.descriptionPrefix)").toBeTypeOf("string");
    const note = agentOnlyNote as string;
    expect(
      allToolSchemas.some((s) => s.description.startsWith(note)),
      "no description opens with AGENT_ONLY_NOTE: stop skipping it",
    ).toBe(true);
    expect(bannedMatches(note).length, "AGENT_ONLY_NOTE holds no banned term, so skipping it excludes nothing").toBeGreaterThan(0);
  });

  it("the injected projectPath is still on a kept schema", () => {
    const carriers = world.keptSchemas.filter(
      (s) =>
        (s.inputSchema as { properties?: Record<string, { description?: unknown }> }).properties?.projectPath?.description ===
        INJECTED_PROJECT_PATH.description,
    );
    expect(carriers, "no kept schema carries the injected projectPath: stop skipping it (SCHEMA_SKIPS.injectedProjectPath)").not.toEqual([]);
  });

  it("the dropped tools' files are still there to skip", () => {
    expect(world.droppedFiles.size, "no dropped tool's file is left: stop skipping them").toBeGreaterThan(0);
    for (const file of FILES_DELETED_BY_4960) {
      expect(existsSync(join(pkgRoot, file)), `${file} is gone: delete it from FILES_DELETED_BY_4960`).toBe(true);
    }
  });

  it("every listed dropped tool is a schema in allToolSchemas or one of the connector-only tools", () => {
    const connectorOnly = ["show_project", "read_project_view"];
    const known = new Set([...allToolSchemas.map((s) => s.name), ...connectorOnly]);
    expect(DROPPED_TOOLS.filter((n) => !known.has(n)), "a dropped tool name that is no tool").toEqual([]);
  });

  it("the frozen agent and skill names are the plugin's, while the plugin folder is there to check", () => {
    const plugin = join(pkgRoot, "..", "plugin");
    if (!existsSync(plugin)) return; // #4960 deleted it; the frozen list is all there is
    const agents = readdirSync(join(plugin, "agents")).map((f) => f.replace(/\.md$/, ""));
    const skills = readdirSync(join(plugin, "skills"));
    expect(agents.sort(), "the plugin's agents are not the frozen list: update AGENT_NAMES").toEqual([...AGENT_NAMES].sort());
    expect(skills.sort(), "the plugin's skills are not the frozen list: update SKILL_NAMES").toEqual([...SKILL_NAMES].sort());
  });
});

// ─── The matcher proves it can fail, and that it passes the look-alikes ─────

describe("the matcher", () => {
  const terms = (text: string, prose = true): string[] => bannedMatches(text, prose).map((m) => m.term);

  it.each([
    ["a hyphenated agent name", "Hand the result to the record-structurer when you are done.", "record-structurer"],
    ["another agent name, at the end of a sentence", "See the search-records agent.", "search-records"],
    ["a plain-word agent in its @plugin form", "Delegate to @plugin:citation.", "citation"],
    ["a plain-word agent in its plugin: form", "Delegate to plugin:timeline.", "timeline"],
    ["a plain-word agent as a slash command", "Run /translation first.", "translation"],
    ["a plain-word agent as 'x agent'", "The citation agent checks it.", "citation"],
    ["a skill name", "Then run forget-and-rederive.", "forget-and-rederive"],
    ["the research skill as 'x skill'", "Use the research skill.", "research"],
    ["the research skill in its namespaced form", "Call genealogy-research:research.", "research"],
    ["assertions", "Record each assertion you make.", "assertion"],
    ["plan items", "Mark the plan items done.", "plan item"],
    ["plan_item as an identifier", "Pass plan_item with the call.", "plan item"],
    ["planItem as an identifier", "Pass planItem with the call.", "plan item"],
    ["an identifier built on plan item", "Pass planItemId or plan_item_id.", "plan item"],
    ["an identifier built on assertion", "Pass assertionId.", "assertion"],
    ["an identifier ending in resultsRef", "Pass stagedResultsRef.", "resultsRef"],
    ["a snake-case question id", "Pass question_id.", "question id"],
    ["log entries", "Each log entry names the collection.", "log entry"],
    ["resultsRef", "Pass the resultsRef back.", "resultsRef"],
    ["subjectId", "Set subjectId to the person.", "subjectId"],
    ["question ids", "Give the question id you are answering.", "question id"],
    ["questionId", "Give questionId.", "question id"],
    ["a q_NNN id", "Answers q_007 first.", "q_NNN"],
    ["research.json", "Written to research.json.", "research.json"],
    ["tree.gedcomx.json", "Written to tree.gedcomx.json.", "tree.gedcomx.json"],
    ["projectPath", "Pass projectPath.", "projectPath"],
    ["a dropped tool", "Call tree_edit to change the tree.", "tree_edit"],
    ["another dropped tool", "Then research_append the finding.", "research_append"],
    ["a connector-only dropped tool", "Open it with show_project.", "show_project"],
    ["an agent spawn", "Spawn @plugin:search-hints.", "@plugin"],
    ["a subagent", "Ask a subagent.", "subagent"],
    ["the plugin's agents", "hand the request to the plugin agent whose work it is", "plugin agent"],
  ])("fails on %s", (_name, text, term) => {
    expect(terms(text)).toContain(term);
  });

  it.each([
    "search records by surname",
    "returns the record's citation",
    "research records in a collection",
    "results are returned",
    "the subject's name",
    "logging in",
    "plan your search",
    "a timeline of events",
    "a translation of the page",
    "Catalog entry",
    "A catalog entry for each film",
    "User-Agent",
    "familysearch.org/en/research/places",
    "https://www.familysearch.org/en/wiki/Research_Wiki",
    "Research Wiki",
    "research_tips",
    "place survey",
  ])("passes the look-alike %j", (text) => {
    expect(terms(text)).toEqual([]);
  });

  it("matches a name as a whole token only", () => {
    expect(terms("tree-edits and super-tree-edit and tree-editor")).toEqual([]);
    expect(terms("(tree-edit)")).toEqual(["tree-edit"]);
    expect(terms("tree_edited, tree_editor, my_tree_edit")).toEqual([]);
  });

  it("reports one match when two patterns read the same spot", () => {
    expect(bannedMatches("plan_item")).toHaveLength(1);
    expect(bannedMatches("a plan item").map((m) => m.text)).toEqual(["plan item"]);
  });

  it("counts an identifier-shaped term in prose only, and a file name or hyphenated agent anywhere", () => {
    expect(terms("tree_edit", false)).toEqual([]);
    expect(terms("projectPath", false)).toEqual([]);
    expect(terms("assertion", false)).toEqual([]);
    expect(terms("research.json", false)).toEqual(["research.json"]);
    expect(terms("tree.gedcomx.json", false)).toEqual(["tree.gedcomx.json"]);
    expect(terms("record-structurer", false)).toEqual(["record-structurer"]);
  });

  it("reads a literal, not a comment, and joins a phrase wrapped across two literals", () => {
    const hits = scanSource(
      [
        "// a comment may say record-structurer and research.json",
        "/* and so may a block comment: tree_edit, assertions */",
        'const a = "the log " +',
        '  "entries are written";',
        "const b = `a template ${x} naming the assertion`;",
        'const c = `${x} and tree_edit`;',
        'const KEY = "tree_edit";',
        'const SET = new Set(["tree_edit", "research_append"]);',
        'const FILE = "research.json";',
        "type T = 'assertion kind';",
      ].join("\n"),
      "src/x.ts",
    );
    expect(hits.map((h) => `${h.line}:${h.term}`)).toEqual(["3:log entry", "5:assertion", "6:tree_edit", "9:research.json"]);
  });
});

// ─── The scan, end to end, over files this test writes ──────────────────────

describe("the pipeline", () => {
  const scratch = mkdtempSync(join(tmpdir(), "tool-text-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const write = (rel: string, text: string): string => {
    const f = join(scratch, rel);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, text);
    return f;
  };

  it("scans a tool file, and names the file, the line and the text", () => {
    const f = write(
      "src/tools/planted.ts",
      [
        "export const description =",
        '  "Searches the catalog. " +',
        '  "Then log it with research_log_append so the plan item is closed.";',
      ].join("\n"),
    );
    const hits = scanSource(readSource(f), "src/tools/planted.ts");
    const failures = judge(hits, []);
    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain('src/tools/planted.ts:3: dropped-tool term "research_log_append" matched "research_log_append"');
    expect(failures[1]).toContain('src/tools/planted.ts:3: vocabulary term "plan item" matched "plan item"');
  });

  it("passes a listed hit, and fails a listed hit that is gone", () => {
    const hits = scanSource('export const m = "the plan item is closed";', "src/tools/planted.ts");
    const listed: Known = { owner: "#4961", where: "src/tools/planted.ts", term: "plan item" };
    expect(judge(hits, [listed])).toEqual([]);
    const cleaned = scanSource('export const m = "the item is closed";', "src/tools/planted.ts");
    expect(judge(cleaned, [listed])).toEqual([
      'KNOWN_HITS entry { owner: "#4961", where: "src/tools/planted.ts", term: "plan item" } matches nothing now: delete it',
    ]);
    // another term in the same file is not covered by the entry
    const other = scanSource('export const m = "the assertion is closed";', "src/tools/planted.ts");
    expect(judge(other, [listed])).toHaveLength(2);
  });

  it("scans a built schema: name, description, a nested description, an enum value and a property name", () => {
    const hits = scanSchema({
      name: "planted_tool",
      description: "Searches. Then call research_query.",
      inputSchema: {
        type: "object",
        properties: {
          q: { type: "string", description: "The assertion to look for" },
          kind: { type: "string", enum: ["plan item", "other"] },
          resultsRef: { type: "string" },
        },
        required: ["q"],
      },
    });
    expect(hits.map((h) => `${h.path}:${h.term}`)).toEqual([
      "description:research_query",
      "inputSchema.properties.q.description:assertion",
      "inputSchema.properties.kind.enum[0]:plan item",
      "inputSchema.properties.resultsRef<name>:resultsRef",
    ]);
    expect(judge(hits, [])[0]).toContain("schema:planted_tool description: dropped-tool term");
  });

  it("skips only the injected projectPath and the note prefix, not a tool's own text", () => {
    const note = "Agents only: hand the request to the plugin agent. ";
    const skips: SchemaSkips = { descriptionPrefix: note, injectedProjectPath: INJECTED_PROJECT_PATH };
    const injected = {
      name: "t",
      description: note + "Searches.",
      inputSchema: {
        type: "object",
        properties: { q: { type: "string" }, projectPath: { type: "string", ...INJECTED_PROJECT_PATH } },
        required: ["q", "projectPath"],
      },
    };
    expect(scanSchema(injected, skips)).toEqual([]);
    expect(scanSchema(injected).map((h) => h.term).sort()).toEqual(["plugin agent", "projectPath", "projectPath"]);
    const own = {
      ...injected,
      inputSchema: {
        ...injected.inputSchema,
        properties: { q: { type: "string" }, projectPath: { type: "string", description: "The project folder" } },
      },
    };
    expect(scanSchema(own, skips).map((h) => h.term)).toEqual(["projectPath", "projectPath"]);
    // a note in the middle of a description is not a prefix
    expect(scanSchema({ ...injected, description: "Searches. " + note }, skips).map((h) => h.term)).toContain("plugin agent");
  });

  it("walks runtime imports only, and leaves out what `enter` refuses", () => {
    write("src/a.ts", 'import "./b.js";\nimport type { T } from "./type-only.js";\nimport { c } from "./c.js";\nimport data from "./d.json";\nexport const a = c;\n');
    write("src/b.ts", 'export const b = 1;\n');
    write("src/c.ts", 'import { skip } from "./skip.js";\nexport const c = skip;\n');
    write("src/skip.ts", 'export const skip = 1;\n');
    write("src/type-only.ts", 'export type T = 1;\n');
    write("src/d.json", "{}");
    const names = (set: Set<string>): string[] => [...set].map((f) => f.slice(scratch.length + 1)).sort();
    const root = join(scratch, "src/a.ts");
    expect(names(walkImports([root], () => true))).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/skip.ts"]);
    expect(names(walkImports([root], (_from, to) => !to.endsWith("skip.ts")))).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  });

  it("refuses an entry on this PR's own text, under a card that does not reach it, or under #4960 outside its two files", () => {
    const ctx = {
      full: new Set([
        "src/tools/record-search.ts",
        "src/tools/source-screen.ts",
        "src/utils/mine.ts",
        "src/utils/theirs-only.ts",
        "src/utils/screen-only.ts",
        "src/utils/shared-by-both.ts",
      ]),
      own: new Set(["src/utils/mine.ts"]),
      reach4961: new Set(["src/tools/record-search.ts", "src/utils/theirs-only.ts", "src/utils/shared-by-both.ts"]),
      reach4995: new Set(["src/tools/source-screen.ts", "src/utils/screen-only.ts", "src/utils/shared-by-both.ts"]),
    };
    expect(
      ownerProblems(
        [
          { owner: "#4961", where: "src/tools/record-search.ts", term: "assertion" },
          { owner: "#4961", where: "schema:record_search", term: "assertion" },
          { owner: "#4961", where: "src/utils/theirs-only.ts", term: "assertion" },
          { owner: "#4995", where: "src/tools/source-screen.ts", term: "assertion" },
          { owner: "#4995", where: "schema:source_screen", term: "assertion" },
          { owner: "#4995", where: "src/utils/screen-only.ts", term: "assertion" },
          // a module both reach may carry either owner
          { owner: "#4961", where: "src/utils/shared-by-both.ts", term: "assertion" },
          { owner: "#4995", where: "src/utils/shared-by-both.ts", term: "plan item" },
          { owner: "#4960", where: "src/utils/unknown-args.ts", term: "research_query" },
        ],
        ctx,
      ),
    ).toEqual([]);
    const problems = ownerProblems(
      [
        { owner: "#4961", where: "src/utils/mine.ts", term: "assertion" },
        { owner: "#4961", where: "schema:person_search", term: "assertion" },
        { owner: "#4961", where: "src/utils/not-scanned.ts", term: "assertion" },
        { owner: "#4995", where: "src/utils/theirs-only.ts", term: "assertion" },
        { owner: "#4961", where: "src/utils/screen-only.ts", term: "assertion" },
        { owner: "#4995", where: "schema:record_search", term: "assertion" },
        { owner: "#4960", where: "src/utils/mine.ts", term: "projectPath" },
        { owner: "#4960", where: "schema:record_search", term: "projectPath" },
        { owner: "#4961", where: "src/tools/record-search.ts", term: "assertion" },
        { owner: "#4961", where: "src/tools/record-search.ts", term: "assertion" },
      ],
      ctx,
    );
    expect(problems).toHaveLength(9);
    expect(problems[0]).toContain("is in this PR's own closure");
    expect(problems[1]).toContain("not one of #4961's tools");
    expect(problems[2]).toContain("#4961's tools do not reach src/utils/not-scanned.ts");
    expect(problems[3]).toContain("#4995's tools do not reach src/utils/theirs-only.ts");
    expect(problems[4]).toContain("#4961's tools do not reach src/utils/screen-only.ts");
    expect(problems[5]).toContain("not one of #4995's tools");
    expect(problems[8]).toContain("is listed twice");
  });
});

// ─── The server sends no MCP instructions ───────────────────────────────────

describe("MCP instructions", () => {
  it("the server sends none: a client's getInstructions() is undefined", async () => {
    // `instructions` in the initialize result is text every client puts in front of the model, outside any
    // tool description, so the lint above cannot see it. The server sends none; this pins it.
    const client = await connectedClient("tool-text-test");
    try {
      expect(client.getInstructions()).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  it("sends none to a connector caller either", async () => {
    const client = await connectedClient("tool-text-test", {
      kind: "bearer",
      accessToken: "token",
      config: {},
      surface: "connector",
    });
    try {
      expect(client.getInstructions()).toBeUndefined();
    } finally {
      await client.close();
    }
  });
});
