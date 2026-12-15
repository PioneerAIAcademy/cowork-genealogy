import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { fsFetch } from "../utils/fs-fetch.js";
import { readForbidden } from "../utils/fs-forbidden.js";
import { describeFetchError } from "../utils/http.js";
import { arkToUrl, isFamilySearchArk, toArk } from "../utils/ark.js";
import { withSessionLock, withSessionTreeHeld } from "../utils/session-tree.js";
import type {
  SourceAttachmentsInput,
  SourceAttachmentsApiResponse,
  SourceAttachmentsResult,
  AttachedPerson,
} from "../types/source-attachments.js";
import { rejectedTokenMessage } from "../auth/config.js";
import { isFsBudgetExhausted } from "../utils/fs-budget.js";

const URL =
  "https://www.familysearch.org/service/tree/links/sources/attachments";

/**
 * FamilySearch caps this endpoint at 100 URIs per POST. Measured live
 * 2026-09-11 (dev/probe-attachment-batch-size.ts): 100 returns 200, 101
 * returns `400.002 LimitException: Limit Exceeded 100`. The cap is not in
 * the API docs, and the 400 is an HTML error page rather than JSON.
 */
export const ATTACHMENTS_URI_CAP = 100;

/** One POST. Callers must keep `apiUris` at or under the cap. */
async function fetchAttachmentMap(
  apiUris: string[],
  principal: Principal,
): Promise<SourceAttachmentsApiResponse["attachedSourcesMap"]> {
  let response: Response;
  try {
    response = await fsFetch(principal, URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": BROWSER_USER_AGENT,
      },
      body: JSON.stringify({ uris: apiUris }),
    });
  } catch (err) {
    // The budget refusal must reach the caller marked: rewrapping it here
    // destroys the marker and every isFsBudgetExhausted guard downstream
    // silently stops firing (same reason as match-engine.ts).
    if (isFsBudgetExhausted(err)) throw err;
    throw new Error(
      `Could not reach FamilySearch attachments API: ${describeFetchError(err)}.`,
    );
  }

  if (!response.ok) {
    if (response.status === 401) {
      throw new Error(await rejectedTokenMessage(principal, "FamilySearch session not accepted; call the login tool to re-authenticate."));
    }
    if (response.status === 403) {
      if ((await readForbidden(response)).firewall) {
        throw new Error(
          "FamilySearch attachments blocked by WAF. The User-Agent header " +
          "was rejected — check that the MCP server is running an unmodified build.",
        );
      }
      throw new Error(
        `FamilySearch attachments API error: 403 ${response.statusText}.`,
      );
    }
    throw new Error(
      `FamilySearch attachments API error: ${response.status} ${response.statusText}.`,
    );
  }

  // An input FamilySearch cannot parse still gets a 200, with a Warning header
  // (400 SOURCELINKS "URI invalid [...]"), and every later URI's attachments
  // come back keyed to the input before it (measured 2026-12-10, #5327).
  const warning = response.headers.get("warning");
  if (warning) {
    throw new Error(
      `FamilySearch attachments API could not read every URI, so its answer may be keyed to the wrong inputs: ${warning}`,
    );
  }

  const data = (await response.json()) as SourceAttachmentsApiResponse;
  const map = data.attachedSourcesMap ?? {};
  return map;
}

/**
 * `opts.treeId` answers for that tree instead of the Family Tree. The endpoint
 * takes no tree parameter, so the tree is selected for the call and Family Tree
 * after it (`withSessionTreeHeld`). Not advertised in the MCP schema: an agent has
 * no tree id to pass.
 *
 * Every call holds a turn on the session-tree lock, since the endpoint answers
 * from whichever tree is selected: a `user_tree_*` read that has the researcher's
 * own tree selected finishes, and selects Family Tree, before this reads. With no
 * `treeId` the call selects nothing and takes a shared turn, beside the other
 * Family Tree readers, so a session another program left on a user tree answers
 * from that tree.
 */
export async function sourceAttachmentsTool(
  input: SourceAttachmentsInput,
  principal: Principal,
  opts: { treeId?: string } = {},
): Promise<SourceAttachmentsResult> {
  if (!Array.isArray(input.uris) || input.uris.length === 0) {
    throw new Error("uris array must not be empty.");
  }
  // Refused before the lock, so a treeId call does not switch the session tree
  // for a request it will not send. A bare XXXX-XXX id is not given a 1:1:
  // prefix: a tree PID has the same shape.
  const invalid = input.uris.filter((uri) => !isFamilySearchArk(toArk(uri)));
  if (invalid.length > 0) {
    throw new Error(
      `Not a FamilySearch ARK or ARK URL: ${invalid.map((u) => JSON.stringify(u)).join(", ")}. ` +
      "Pass each source as a full ARK (e.g. 'ark:/61903/1:1:QK2S-4W7G') or its " +
      "familysearch.org resolver URL; a bare id must be passed as a full ARK. Nothing was checked.",
    );
  }
  const { treeId } = opts;
  // With no treeId nothing is selected: a shared turn, beside the other Family
  // Tree readers. Selecting a tree needs the line to itself.
  return withSessionLock(
    principal,
    () =>
      treeId
        ? withSessionTreeHeld(principal, treeId, () => readAttachments(input, principal))
        : readAttachments(input, principal),
    { shared: !treeId },
  );
}

async function readAttachments(
  input: SourceAttachmentsInput,
  principal: Principal,
): Promise<SourceAttachmentsResult> {

  // Callers pass ARKs (canonical `ark:/61903/...`, the form record_search and
  // fulltext_search now emit) or full resolver URLs. The attachments API keys
  // on resolver URLs, so expand each input to one canonical form (a
  // person_read `url` comes without `www.`); keep the original→URL mapping so
  // the response can be re-keyed to the caller's input string.
  const urlByInput = new Map<string, string>();
  for (const uri of input.uris) urlByInput.set(uri, arkToUrl(toArk(uri)));
  const apiUris = [...new Set(urlByInput.values())];

  // Chunked because FamilySearch rejects a batch over ATTACHMENTS_URI_CAP
  // outright (400, HTML body).
  const map: SourceAttachmentsApiResponse["attachedSourcesMap"] = {};
  for (let i = 0; i < apiUris.length; i += ATTACHMENTS_URI_CAP) {
    const chunk = apiUris.slice(i, i + ATTACHMENTS_URI_CAP);
    Object.assign(map, await fetchAttachmentMap(chunk, principal));
  }

  const attachments: Record<string, AttachedPerson[]> = {};
  const unattached: string[] = [];

  for (const uri of input.uris) {
    const entries = map[urlByInput.get(uri) ?? uri];
    if (!entries || entries.length === 0) {
      unattached.push(uri);
      continue;
    }

    const persons: AttachedPerson[] = [];
    for (const entry of entries) {
      for (const person of entry.persons ?? []) {
        persons.push({
          personId: person.entityId,
          tags: person.tags ?? [],
        });
      }
    }

    if (persons.length === 0) {
      unattached.push(uri);
    } else {
      attachments[uri] = persons;
    }
  }

  return { attachments, unattached };
}

// ─── MCP schema ──────────────────────────────────────────────────────────────

export const sourceAttachmentsSchema = {
  name: "source_attachments",
  description:
    "Check whether sources from search results are already attached to " +
    "persons in the FamilySearch Family Tree. Pass a list of source ARKs — " +
    "either record personas (1:1:) from record_search results, or document " +
    "images (3:1: / 3:2:) from fulltext_search results — and get back which " +
    "tree person IDs each source is attached to, plus tags indicating what " +
    "information the source contains. For a source already on a tree person, " +
    "pass that source's `url`, never an ARK built from its `id`. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object" as const,
    properties: {
      uris: {
        type: "array",
        items: { type: "string" },
        description:
          "List of source ARKs to check, in canonical form " +
          "(e.g. 'ark:/61903/1:1:QK2S-4W7G'). Each may be a record-persona " +
          "ARK (contains '1:1:', the `recordId` from record_search results) " +
          "or a document-image ARK (contains '3:1:' or '3:2:', from " +
          "fulltext_search results). Full resolver URLs are also accepted. " +
          "For a source on a tree person (from person_read), pass its `url`. " +
          "Its `id` is a source-description id, not a record id, so an ARK " +
          "built from it names a different record or none. `unattached` also " +
          "covers an ARK that names no record. A bare id with no type prefix " +
          "(e.g. 'QK2S-4W7G') is refused; pass it as a full ARK.",
      },
    },
    required: ["uris"],
  },
};
