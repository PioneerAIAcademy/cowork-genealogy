import type { Principal } from "../auth/principal.js";
import { RoutineAnswer } from "../tool-result.js";
import { dropDanglingEdges, describeDroppedEdges } from "../utils/tree-graph.js";
import { toSimplifiedStandardized } from "../utils/gedcomx-convert.js";
import { parseUpstreamErrorBody } from "../utils/search-helpers.js";
import { fsFetch } from "../utils/fs-fetch.js";
import type { GedcomX, SimplifiedRelationship } from "../types/gedcomx.js";
import type {
  AncestorPerson,
  FSAncestryResponse,
  FSCurrentUserResponse,
  PersonAncestorsInput,
  PersonAncestorsResult,
} from "../types/person-ancestors.js";
import { rejectedTokenMessage } from "../auth/config.js";
import { fixtureAncestors, loadTreeFixture } from "../utils/tree-fixture.js";
import { FAMILY_TREE, withSessionTree } from "../utils/session-tree.js";
import { refuseUserTreePerson } from "../utils/user-tree-write.js";
import { USER_TREE_BUDGET_MS } from "../utils/user-tree.js";

const API_BASE = "https://api.familysearch.org/platform/tree/ancestry";
const FS_CURRENT_USER_URL =
  "https://api.familysearch.org/platform/users/current";
const ACCEPT_HEADER = "application/x-fs-v1+json";
const MAX_REDIRECTS = 1;
const DEFAULT_GENERATIONS = 3;
const MIN_GENERATIONS = 1;
const MAX_GENERATIONS = 8;
export const FIXTURE_NEEDS_PERSON_ID =
  "person_ancestors needs a personId here: pass the tree-person ID to start from.";

// ─── MCP schema ───────────────────────────────────────────────────────────

export const personAncestorsToolSchema = {
  name: "person_ancestors",
  description:
    "Read a person's ancestors (pedigree) from the FamilySearch Family Tree. " +
    "Given a tree-person ID, returns that person plus up to N generations of " +
    "ancestors as simplified GEDCOMX, each tagged with an ascendancyNumber " +
    "(Ahnentafel position: 1 = the person, 2 = father, 3 = mother, 2n/2n+1 = " +
    "that person's parents; the -S suffix marks a spouse). Set generations " +
    "(1-8, default 3) for depth, personDetails: true for full birth/death " +
    "facts on each ancestor, marriageDetails: true for marriage facts between " +
    "couples. If personId is omitted, returns the CURRENT logged-in user's " +
    "own ancestors. For any OTHER (named) person, first call person_search " +
    "to get their personId — do NOT omit personId for someone other than " +
    "the user. To keep what you find about a Family Tree person, copy them " +
    "into the researcher's own tree with user_tree_copy. Requires " +
    "authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      personId: {
        type: "string",
        description:
          'FamilySearch tree-person ID of the root person (e.g. "LZJW-C31"). ' +
          "Optional — omit to use the logged-in user's own tree person " +
          "(returns the user and their ancestors). Omit ONLY for " +
          "self-requests; for a named person, resolve their ID with " +
          "person_search first.",
      },
      generations: {
        type: "number",
        description:
          "Generations of ancestors to return above the root. Integer 1-8. Defaults to 3.",
      },
      spouse: {
        type: "string",
        description:
          'Also include this spouse\'s ancestry. A spouse tree-person ID, or "UNKNOWN" to let FamilySearch choose the spouse.',
      },
      personDetails: {
        type: "boolean",
        description:
          "When true, include a full facts array (Birth, Death, ...) on each person. Defaults to false (name, gender, and ascendancyNumber only — no dates).",
      },
      marriageDetails: {
        type: "boolean",
        description:
          "When true, include relationships (Couple entries with marriage facts) between the ancestral couples. Defaults to false.",
      },
      descendants: {
        type: "boolean",
        description:
          "When true, include additional descendant detail for persons in the pedigree. Defaults to false.",
      },
    },
  },
} as const;

// ─── Entry point ──────────────────────────────────────────────────────────

export async function personAncestorsTool(
  input: PersonAncestorsInput,
  principal: Principal,
): Promise<PersonAncestorsResult> {
  validateInput(input);
  // Resolve the root: the supplied personId, or the logged-in user's own
  // tree person when it's omitted/empty.
  const provided =
    typeof input.personId === "string" ? input.personId.trim() : "";
  const fixture = await loadTreeFixture(principal);
  if (fixture) {
    if (provided === "") throw new Error(FIXTURE_NEEDS_PERSON_ID);
    return fixtureAncestors(fixture, provided, input, input.generations ?? DEFAULT_GENERATIONS);
  }
  // The person read and the wait for the session-tree lock share one budget.
  const deadline = Date.now() + USER_TREE_BUDGET_MS;
  const pid = provided !== "" ? provided : await getCurrentUserPersonId(principal);
  // A saved person's ancestry comes back without facts: refuse the id. The
  // account's own person (no personId) is always a Family Tree person.
  if (provided !== "") {
    await refuseUserTreePerson(principal, "person_ancestors", pid, deadline);
  }
  // Facts come back only for the selected tree's people, so select Family Tree:
  // a shared turn, beside any other Family Tree read.
  return withSessionTree(principal, FAMILY_TREE, () => fetchAndMap(principal, input, pid, 0), {
    waitUntil: deadline,
  });
}

function validateInput(input: PersonAncestorsInput): void {
  // personId is optional (omit → current user); only generations is checked.
  const { generations } = input;
  if (generations !== undefined) {
    if (
      !Number.isInteger(generations) ||
      generations < MIN_GENERATIONS ||
      generations > MAX_GENERATIONS
    ) {
      throw new Error("generations must be an integer between 1 and 8.");
    }
  }
}

// Resolve the logged-in user's own tree person when no personId is given.
// Reads ONLY users[0].personId from /platform/users/current — never the
// account PII (helperAccessPin, birthDate, ...) the endpoint also returns.
// Inline here for the single caller; promote to src/auth/ if a second tool
// needs it.
async function getCurrentUserPersonId(principal: Principal): Promise<string> {
  const res = await fsFetch(principal, FS_CURRENT_USER_URL, {
    headers: {
      Accept: ACCEPT_HEADER,
    },
  });
  if (res.status === 401) {
    throw new Error(await rejectedTokenMessage(principal));
  }
  if (!res.ok) {
    throw new Error(
      `FamilySearch could not read your current user: HTTP ${res.status}.`,
    );
  }
  const body = (await res.json()) as FSCurrentUserResponse;
  const personId = body.users?.[0]?.personId;
  if (typeof personId !== "string" || personId.trim() === "") {
    // "Partial user data when Tree Data is unavailable" — no linked person.
    throw new Error(
      "Could not determine your FamilySearch tree person (your account may " +
        "not be linked to one). Pass a personId explicitly.",
    );
  }
  return personId.trim();
}

// ─── Fetch + status handling (mirrors person_read's host contract) ─────────

async function fetchAndMap(
  principal: Principal,
  input: PersonAncestorsInput,
  pid: string,
  redirectsFollowed: number,
): Promise<PersonAncestorsResult> {
  const url = buildUrl(input, pid);
  const res = await fsFetch(principal, url, {
    headers: {
      Accept: ACCEPT_HEADER,
    },
    redirect: "manual",
  });

  // 204: no pedigree available — return an empty graph.
  if (res.status === 204) {
    return { persons: [] };
  }

  // 301: person merged. Follow the Location header to the new ID (capped).
  if (res.status === 301) {
    if (redirectsFollowed >= MAX_REDIRECTS) {
      throw new Error(
        `FamilySearch ancestry API error: redirect loop while resolving ${pid}.`,
      );
    }
    const location = res.headers.get("location");
    const newId = location ? extractPersonId(location) : null;
    if (!newId) {
      throw new Error(
        `FamilySearch ancestry API error: 301 redirect missing Location header for ${pid}.`,
      );
    }
    return fetchAndMap(principal, input, newId, redirectsFollowed + 1);
  }

  if (res.status === 401) {
    throw new Error(await rejectedTokenMessage(principal));
  }
  if (res.status === 403) {
    throw new Error(`Person ${pid} is restricted and cannot be viewed.`);
  }
  if (res.status === 404) {
    throw new RoutineAnswer(`Person ${pid} not found in the FamilySearch Family Tree.`);
  }
  if (res.status === 410) {
    throw new RoutineAnswer(
      `Person ${pid} has been deleted from the FamilySearch Family Tree.`,
    );
  }
  if (res.status === 400) {
    let detail: string | null = null;
    try {
      detail = parseUpstreamErrorBody(await res.json());
    } catch {
      detail = null;
    }
    throw new Error(
      `FamilySearch ancestry request rejected: ${detail ?? "HTTP 400"}.`,
    );
  }
  if (res.status === 429) {
    throw new Error(
      "FamilySearch rate limit reached. Wait a moment and try again.",
    );
  }
  if (!res.ok) {
    throw new Error(`FamilySearch ancestry API error: ${res.status}.`);
  }

  const body = (await res.json()) as FSAncestryResponse;
  return await mapResponse(body, input.marriageDetails === true);
}

// ─── URL builder ────────────────────────────────────────────────────────────

function buildUrl(input: PersonAncestorsInput, pid: string): string {
  const params: string[] = [`person=${encodeURIComponent(pid)}`];
  const generations = input.generations ?? DEFAULT_GENERATIONS;
  params.push(`generations=${generations}`);
  if (input.spouse) params.push(`spouse=${encodeURIComponent(input.spouse)}`);
  if (input.personDetails) params.push("personDetails=true");
  if (input.marriageDetails) params.push("marriageDetails=true");
  if (input.descendants) params.push("descendants=true");
  return `${API_BASE}?${params.join("&")}`;
}

// ─── Mapping: FS ancestry → simplified graph + ascendancyNumber ────────────

async function mapResponse(
  body: FSAncestryResponse,
  marriageDetails: boolean,
): Promise<PersonAncestorsResult> {
  const rawPersons = body.persons ?? [];

  // Convert persons (and couples, when requested) in one pass.
  const simplified = await toSimplifiedStandardized({
    persons: rawPersons,
    relationships: marriageDetails ? (body.relationships ?? []) : [],
  } as unknown as GedcomX);

  // Index raw ascendancy numbers by person id (toSimplified drops `display`).
  const ascById = new Map<string, string>();
  for (const p of rawPersons) {
    if (p.id && typeof p.display?.ascendancyNumber === "string") {
      ascById.set(p.id, p.display.ascendancyNumber);
    }
  }

  const persons: AncestorPerson[] = [];
  for (const sp of simplified.persons ?? []) {
    if (!sp.id) continue;
    const ascendancyNumber = ascById.get(sp.id);
    // NOT defensive under `descendants: true`: measured 2026-09-23, five persons
    // on LZJW-C31 arrive with no ascendancyNumber and are dropped here. This is
    // load-bearing and lossy, and it is why the closure guard below compares
    // against the EMITTED persons rather than the raw response. The person loss
    // itself is unreported — only the edges those persons anchor reach notes[].
    if (ascendancyNumber === undefined) continue;
    // Drop per-person source references: the ancestry response carries no
    // sourceDescriptions, so these would be dangling. Mutates this result
    // only — toSimplified is untouched, so other callers keep their sources.
    delete sp.sources;
    persons.push({ ...sp, ascendancyNumber });
  }

  const result: PersonAncestorsResult = { persons };
  if (marriageDetails) {
    const shaped = (simplified.relationships ?? []).map(shapeRelationship);
    // Against the EMITTED persons, after the ascendancy filter above — checking
    // `rawPersons` would re-admit exactly the leak this guards (issue #2747).
    // Measured on live data 2026-09-23: 11 of 27 edges on LZJW-C31 name a
    // person absent from persons[] (9 of 20 on KNDX-MKG). Each would fail the
    // project_create write outright, costing the user the whole project rather
    // than the edge. Under descendants:true, 2 of 13 are persons the filter
    // above removed — which is why this compares against `persons`, not raw.
    // `AncestorPerson.id` is optional in the type, so narrow rather than
    // building a Set<string|undefined> — an undefined in the set would make
    // `personIds.has(undefined)` meaningless and admit a malformed edge.
    const emittedIds = new Set(
      persons.map((p) => p.id).filter((id): id is string => typeof id === "string"),
    );
    const kept = dropDanglingEdges(shaped, emittedIds);
    result.relationships = kept;
    const note = describeDroppedEdges(shaped, kept);
    if (note) result.notes = [note];
  }
  return result;
}

// Couple person refs come out of toSimplified as absolute URLs
// (…/persons/<id>); strip to the bare tree ID, same as person_read.
function shapeRelationship(r: SimplifiedRelationship): SimplifiedRelationship {
  const out: SimplifiedRelationship = { ...r };
  // ALL FOUR keys, not just the Couple pair. `simplifyRelationship` writes
  // `parent`/`child` from `stripFragment(resource)`, which passes an absolute
  // `…/persons/<id>` URL through untouched — and the closure guard below
  // compares against bare `persons[].id`, so an unbared endpoint would be
  // dropped even when its person IS returned. Defensive: no probed ancestry
  // response carries a ParentChild (all `Couple`, measured 2026-09-23), so this
  // is insurance against a shape the endpoint is not known to return.
  if (out.parent) out.parent = bareId(out.parent);
  if (out.child) out.child = bareId(out.child);
  if (out.person1) out.person1 = bareId(out.person1);
  if (out.person2) out.person2 = bareId(out.person2);
  return out;
}

function bareId(ref: string): string {
  const slash = ref.lastIndexOf("/");
  return slash >= 0 ? ref.slice(slash + 1) : ref;
}

// The ancestry 301 (merged person) Location format is not probe-confirmed (no
// merged test ID was on hand); handle both FamilySearch redirect shapes — a
// `person=<id>` query param and a `…/persons/<id>` path segment.
function extractPersonId(location: string): string | null {
  const query = location.match(/[?&]person=([^&]+)/);
  if (query) return decodeURIComponent(query[1]);
  const path = location.match(/\/persons\/([^/?#]+)/);
  if (path) return path[1];
  return null;
}

// Re-export tool input type for index.ts wiring.
export type { PersonAncestorsInput };
