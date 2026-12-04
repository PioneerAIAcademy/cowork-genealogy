// image_transcribe at the MCP boundary: the answer's shape and the schema. Kept
// apart from the read itself (`image-transcribe.ts`), whose project legs serve
// in-process callers only.

import type { Principal } from "../auth/principal.js";
import { compactImageTranscribeAnswer } from "../utils/staged-compaction.js";
import { imageTranscribeTool } from "./image-transcribe.js";
import type {
  ImageTranscribeInput,
  ImageTranscribeToolResponse,
} from "../types/image-transcribe.js";

/**
 * The MCP entry point. It reads and writes no project state (#4961): only the
 * FamilySearch page or memory named and `lookingFor` reach the read, so a stale
 * `projectPath`, `file` or `planItemId` never does. Nothing is staged, saved or
 * logged, and the text comes back inline, cut to the tool-result limit.
 *
 * person_read calls `imageTranscribeTool` directly and keeps the text; the
 * compaction lives here so it cannot reach that leg.
 */
export async function imageTranscribeMcpTool(
  input: ImageTranscribeInput,
  principal: Principal,
): Promise<ImageTranscribeToolResponse> {
  const { imageId, ark, imageArk, memoryArtifactUrl, lookingFor } = input;
  const read: ImageTranscribeInput = {
    ...(imageId !== undefined ? { imageId } : {}),
    ...(ark !== undefined ? { ark } : {}),
    ...(imageArk !== undefined ? { imageArk } : {}),
    ...(memoryArtifactUrl !== undefined ? { memoryArtifactUrl } : {}),
    ...(lookingFor !== undefined ? { lookingFor } : {}),
  };
  return compactImageTranscribeAnswer(await imageTranscribeTool(read, principal));
}

export const imageTranscribeToolSchema = {
  name: "image_transcribe",
  description:
    "OCR a FamilySearch page scan host-side and return its transcription, " +
    "with `found` when lookingFor is given. A transcription longer than the " +
    "tool-result limit is cut, and `truncationNotice` says so. On an imageId read, " +
    "`imageId` names the page (<film>_<image number>); the page before or after it " +
    "is that image number minus or plus 1, zero padding kept. Use this for large scans that " +
    "image_read refuses (over its inline size cap): the image never enters the " +
    "conversation, so there is no size limit. Also transcribes a FamilySearch MEMORY artifact " +
    "(memoryArtifactUrl) — its direct artifact URL or its page URL " +
    "(familysearch.org/photos/artifacts/<id> or /memories/<id>) — " +
    "including a PDF. " +
    "Provide exactly one of imageId, ark, or memoryArtifactUrl. Requires " +
    "FamilySearch auth (call login) for imageId/ark only; memoryArtifactUrl " +
    "needs none. Needs an OpenRouter API key (set in " +
    "~/.familysearch-mcp/config.json if it reports no key). Inputs over 14 MiB " +
    "are refused with the remedy.",
  inputSchema: {
    type: "object" as const,
    properties: {
      imageId: {
        type: "string",
        description:
          "FamilySearch Image Group Number NUMBER_NUMBER (e.g. 004884748_02613), " +
          "as returned by image_search.",
      },
      ark: {
        type: "string",
        description:
          "A FamilySearch document-image ARK when no imageId is available — " +
          "ark:/61903/3:1:... or 3:2:... (e.g. fulltext_search's `id`), a bare " +
          "3:1:.../3:2:... id, an unprefixed XXXX-XXXX-XXXX-X id (treated as 3:1:), " +
          "a resolver URL for one, or a resolved distribution URL. " +
          "IMPORTANT: some document-image ARKs are waypoints into a multi-image " +
          "film/register — the bare ARK can silently resolve to the WRONG image " +
          "within that group. If the record was reached via a FamilySearch page " +
          "URL carrying i=/cc=/groupId= query parameters (e.g. from the browser or " +
          "a citation), pass the FULL URL including them, not just the bare ARK — " +
          "those parameters are preserved and select the correct image.",
      },
      memoryArtifactUrl: {
        type: "string",
        description:
          "A FamilySearch memory: a scanned will, certificate, obituary " +
          "clipping or compiled history uploaded by a relative. Either form " +
          "works — the direct artifact URL (a person_read source's " +
          "artifact_url) or the page URL a person sees " +
          "(familysearch.org/photos/artifacts/<id>, or /memories/<id>, which " +
          "is that source's url); a page URL is resolved first. PDFs are " +
          "supported as well as images. Needs no FamilySearch login.",
      },
      lookingFor: {
        type: "string",
        description:
          "Optional: who or what to locate on the page. A search key only — on a " +
          "complete read it sets a FOUND/NOT FOUND pointer, but it never shortens " +
          "or slants the full transcription. The pointer is withheld on a " +
          "truncated read (`truncated: true`): a half-read page cannot support a " +
          "clean NOT FOUND, so `found` is absent there — judge from the returned " +
          "lines and treat the rest of the page as unread. On a FOUND, " +
          "`matchedForms` lists the other forms of a sought given name that the " +
          "page carries (`{ Eliza: [\"Elizabeth\"] }`): an entry under one of " +
          "them carries the name sought, not a different name.",
      },
    },
  },
};
