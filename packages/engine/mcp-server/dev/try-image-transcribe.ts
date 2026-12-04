/**
 * Smoke test for the image_transcribe tool (live FamilySearch + live OpenRouter).
 *
 * Prereqs:
 *   - An OpenRouter key in ~/.familysearch-mcp/config.json under
 *     "openRouterApiKey".
 *   - For imageId / ark: logged in to FamilySearch (tokens.json in
 *     ~/.familysearch-mcp). A memory artifact needs no FamilySearch login.
 *
 * Usage:
 *   npx tsx dev/try-image-transcribe.ts "<imageId>" ["<lookingFor>"]
 *   npx tsx dev/try-image-transcribe.ts "<ark>"     ["<lookingFor>"]
 *   npx tsx dev/try-image-transcribe.ts "<memory artifact or page url>" ["<lookingFor>"]
 *
 * Runs the MCP entry point, which returns the page inline and stages nothing
 * (#4961).
 */

import { LOCAL } from "../src/auth/principal.js";
import { imageTranscribeMcpTool } from "../src/tools/image-transcribe-mcp.js";
import { isMemoryArtifactUrl } from "../src/utils/fs-image-fetch.js";
import { memoryPageId } from "../src/utils/memories.js";

const [value, lookingFor] = process.argv.slice(2);

if (!value) {
  console.error("Usage: npx tsx dev/try-image-transcribe.ts <imageId | ark | memory url> [lookingFor]");
  process.exit(1);
}

// Rough heuristic. An imageId is bare NUMBER_NUMBER. A memory goes as
// memoryArtifactUrl in EITHER of its two shapes — the direct sg30p0 bytes url,
// or a familysearch.org page url (photos/artifacts/<id> or memories/<id>) —
// because routing those to `ark` sends the wrong input and the failure looks
// like the tool rejecting a url it now accepts. Anything else goes as ark.
const isImageId = /^\d+_\d+$/.test(value);
// Imported, not re-implemented: a local copy of either pattern drifts, and a
// drifted copy routes a value the tool then rejects — which is the misrouting
// this branch exists to prevent. The first copy already had, dropping
// MEMORY_PAGE_PATTERN's terminator so `/artifacts/123abc` routed as a memory.
const isMemory = isMemoryArtifactUrl(value) || memoryPageId(value) !== null;

const result = await imageTranscribeMcpTool({
  ...(isImageId ? { imageId: value } : isMemory ? { memoryArtifactUrl: value } : { ark: value }),
  ...(lookingFor ? { lookingFor } : {}),
}, LOCAL);

if (result.metadata) console.log("Memory artifact:", result.metadata.memoryArtifactUrl);
if (result.imageId) console.log("Image:", result.imageId);
if (result.found) console.log("Found:", result.found);
if (result.truncationNotice) console.log("NOTICE:", result.truncationNotice);
console.log("\n--- Transcription ---\n");
console.log(result.transcription);
