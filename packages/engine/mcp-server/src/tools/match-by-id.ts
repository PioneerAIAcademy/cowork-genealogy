import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { fsFetch } from "../utils/fs-fetch.js";
import { describeFetchError } from "../utils/http.js";
import { toArk } from "../utils/ark.js";
import type {
  MatchApiEntry,
  MatchApiResponse,
  MatchArkType,
  MatchByIdInput,
  MatchByIdMatch,
  MatchByIdResult,
  MatchConfidence,
  MatchStatus,
} from "../types/match-by-id.js";
import { isHostedMode, rejectedTokenMessage } from "../auth/config.js";
import { isFsBudgetExhausted } from "../utils/fs-budget.js";
import {
  TREE_PERSONS_BASE,
  TREE_PERSON_ACCEPT,
  classifyTreePersonStatus,
  extractPersonId,
} from "../utils/tree-person-status.js";

const API_URL =
  "https://sg30p0.familysearch.org/search/match/resolutions/match/matches";
const ALL_STATUSES: MatchStatus[] = ["accepted", "pending", "rejected"];
const STATUS_URI_TO_LOWER: Record<string, MatchStatus> = {
  "http://familysearch.org/v1/Accepted": "accepted",
  "http://familysearch.org/v1/Pending": "pending",
  "http://familysearch.org/v1/Rejected": "rejected",
};
const PID_RE = /^[A-Z0-9]{3,5}-[A-Z0-9]{3,5}$/;
// Matches the CANONICAL ark form only. Every other spelling — a resolver URL
// with or without `www.`, http or https, a bare `1:1:QPTX-TMQ2` — is reduced to
// this form by `toArk` before the test, rather than being enumerated here a
// second time. The hand-rolled alternation this replaced knew only
// `https://familysearch.org/`, so it rejected the `www.` URL FamilySearch's own
// pages emit and `arkToUrl` produces.
const ARK_RE = /^ark:\/61903\/(\d:\d):([A-Z0-9-]+)$/;
const ENTRY_ARK_RE = /ark:\/61903\/(\d:\d):([A-Z0-9-]+)/;

// An optional time limit for the one request: its timeout and its retry budget.
export interface ReadWindow {
  timeoutMs: number;
  budgetMs: number;
}

interface MatchByIdConfig {
  toolName: string;
  collection: "records" | "tree";
  expectedPrefix: MatchArkType;
  siblingTool: string;
  /** The floor when the caller passes no minConfidence. */
  defaultMinConfidence: number;
  /** A pending match under this confidence is never returned. Unset: no such floor. */
  pendingMinConfidence?: number;
}

// FamilySearch's website shows a pending record match as a hint at confidence 4
// and 5 only, and person_record_matches returns the same ones.
const HINT_MIN_CONFIDENCE = 4;

async function matchById(
  input: MatchByIdInput,
  cfg: MatchByIdConfig,
  principal: Principal,
  window?: ReadWindow,
): Promise<MatchByIdResult> {
  const started = Date.now();
  const queryArk = normalizeId(input.id, cfg);
  const { minConfidence, status, includeSummary, count } = validateOptions(input, cfg.defaultMinConfidence);
  const pendingFloor = cfg.pendingMinConfidence ?? 1;
  // Asked for pending matches alone, FamilySearch applies the pending floor, so
  // the page and its total are exact. Asked for them beside another status, the
  // one floor FamilySearch takes has to stay the caller's, and the pending rows
  // under the pending floor are dropped from the page below.
  const upstreamFloor = status.every((s) => s === "pending")
    ? Math.max(minConfidence, pendingFloor)
    : minConfidence;

  const url = new URL(API_URL);
  url.searchParams.set("collection", cfg.collection);
  url.searchParams.set("id", queryArk);
  url.searchParams.set("minConfidence", String(upstreamFloor));
  url.searchParams.set("includeSummary", includeSummary ? "true" : "false");
  url.searchParams.set("count", String(count));
  for (const s of status) url.searchParams.append("status", s);
  // NOTE: includeFlags is deliberately omitted. On this token every
  // `includeFlags=true` call returns a degenerate empty feed — not a filtered
  // result set: a genuine zero keeps the envelope (title/updated/links/results),
  // and the flag response has none of it, so the server is constructing an empty
  // feed rather than dropping entries. Reproduced across both collections, every
  // status/count/minConfidence permutation, ARK and bare-pid, and several Accept
  // types. One team member's account returned populated flags on 2026-05-27.
  //
  // The cause is NOT decidable from our side, and the OAuth-scope explanation
  // this comment used to assert is not one we can even state: `SCOPES` in
  // `auth/config.ts` is the single string `offline_access` for every token this
  // codebase mints, and the access token is opaque, so there is no per-user
  // scope difference here to point at. Settling it needs FamilySearch, not
  // another probe from us.

  let response: Response;
  try {
    response = await fsFetch(
      principal,
      url.toString(),
      {
        headers: {
          Accept: "application/json",
          "User-Agent": BROWSER_USER_AGENT,
        },
      },
      window?.timeoutMs,
      window ? { budgetMs: window.budgetMs } : undefined,
    );
  } catch (err) {
    // The budget refusal must reach the caller marked: rewrapping it here
    // destroys the marker and every isFsBudgetExhausted guard downstream
    // silently stops firing (same reason as match-engine.ts).
    if (isFsBudgetExhausted(err)) throw err;
    throw new Error(
      `Could not reach FamilySearch match API: ${describeFetchError(err)}.`,
    );
  }

  if (!response.ok) {
    await throwForBadStatus(response, queryArk, principal);
  }

  let body: MatchApiResponse;
  try {
    body = (await response.json()) as MatchApiResponse;
  } catch {
    throw new Error("FamilySearch match API returned an unexpected response body.");
  }
  if (!body || !Array.isArray(body.entries)) {
    throw new Error("FamilySearch match API returned an unexpected response body.");
  }

  // An id the service cannot resolve answers 200 with `entries: []` and
  // `results: 0` — byte-identical to a persona that genuinely has no matches,
  // except for this link. Reporting it as zero matches would hand the agent
  // "nothing is attached to this record" when the truth is "you asked about a
  // record that does not exist", and the two lead to opposite research
  // decisions. Same failure shape as a wiki outage recorded as "no page for
  // this place" (issue #2130).
  //
  // For a TREE person that is not enough to say the person is absent: a real
  // profile the matcher holds no entry for gets the same link (KHZQ-SJY, which
  // `person_read` returns normally). Nothing in the match response tells the
  // two apart (spec, "Unresolvable ids"), so a tree-person tool asks the
  // tree-persons endpoint. A record persona keeps the throw: that side has no
  // such check.
  if (body.links?.["not-found"]) {
    if (cfg.expectedPrefix === "4:1:") {
      return resolveTreePersonNotFound(queryArk, body, principal, window, started);
    }
    throw new Error(
      `FamilySearch has no ${humanId(cfg)} at ${queryArk}. The id is well-formed ` +
        `but names nothing, so this is NOT "no matches found" — re-check the id ` +
        `you passed.`,
    );
  }

  const parsed = body.entries
    .map(simplifyEntry)
    .filter((m): m is MatchByIdMatch => m !== null);
  const matches = parsed.filter((m) => m.status !== "pending" || m.confidence >= pendingFloor);
  const dropped = parsed.length - matches.length;

  return {
    queryArk,
    resultCount: (body.results ?? parsed.length) - dropped,
    returned: matches.length,
    title: body.title ?? `Matches for ${queryArk}`,
    updated: body.updated ?? "",
    matches,
  };
}

// One GET on the tree-persons endpoint, status code only, to learn whether a
// person the match service could not resolve exists. NOT `person_read`: that
// fetches memories and fans out to relatives. It gets what the match request
// left of `window`, not a second copy of it, so `tree_gaps`' deadline still
// holds; with nothing left it does not fetch.
async function resolveTreePersonNotFound(
  queryArk: string,
  body: MatchApiResponse,
  principal: Principal,
  window: ReadWindow | undefined,
  started: number,
): Promise<MatchByIdResult> {
  const pid = queryArk.slice(queryArk.lastIndexOf(":") + 1);
  const spent = Date.now() - started;
  const left = window
    ? { timeoutMs: window.timeoutMs - spent, budgetMs: window.budgetMs - spent }
    : undefined;
  if (left && (left.timeoutMs <= 0 || left.budgetMs <= 0)) {
    throw new Error(
      `Could not confirm whether ${pid} exists in the FamilySearch Family Tree: ` +
        `the time allowed for this read ran out. Their matches are unknown, not zero.`,
    );
  }
  let response: Response;
  try {
    response = await fsFetch(
      principal,
      `${TREE_PERSONS_BASE}/${encodeURIComponent(pid)}`,
      {
        headers: {
          Accept: TREE_PERSON_ACCEPT,
          "Accept-Language": "en",
          "User-Agent": BROWSER_USER_AGENT,
        },
        redirect: "manual",
      },
      left?.timeoutMs,
      left ? { budgetMs: left.budgetMs } : undefined,
    );
  } catch (err) {
    if (isFsBudgetExhausted(err)) throw err;
    throw new Error(
      `Could not confirm whether ${pid} exists in the FamilySearch Family Tree: ` +
        `${describeFetchError(err)}. Their matches are unknown, not zero.`,
    );
  }

  const outcome = classifyTreePersonStatus(response);
  switch (outcome) {
    case "found":
    case "living":
    case "restricted":
      return {
        queryArk,
        resultCount: 0,
        returned: 0,
        title: body.title ?? `Matches for ${queryArk}`,
        updated: body.updated ?? "",
        matches: [],
      };
    case "merged": {
      const survivor = extractPersonId(response.headers.get("location") ?? "");
      throw new Error(
        survivor
          ? `FamilySearch has merged ${pid} into ${survivor}. Retry with ${survivor}.`
          : `FamilySearch has merged ${pid} into another person and did not say ` +
              `which. Read the person with person_read to find the survivor.`,
      );
    }
    case "not_found":
    case "deleted":
      throw new Error(
        `FamilySearch has no tree person at ${queryArk}. The id is well-formed ` +
          `but names nothing, so this is NOT "no matches found" — re-check the id ` +
          `you passed.`,
      );
    case "unauthorized":
      throw new Error(await rejectedTokenMessage(principal));
    default:
      throw new Error(
        `Could not confirm whether ${pid} exists in the FamilySearch Family Tree ` +
          `(${outcome}, status ${response.status}). Their matches are unknown, ` +
          `not zero. Try again shortly.`,
      );
  }
}

// What the caller PASSES, which is `expectedPrefix` — not `collection`, which is
// the side being searched. They agree only for the two cross-collection tools,
// so keying an error message on `collection` names the wrong entity for
// `person_person_matches` and `record_record_matches`.
function humanId(cfg: MatchByIdConfig): string {
  return cfg.expectedPrefix === "4:1:" ? "tree person" : "record persona";
}

function normalizeId(raw: string, cfg: MatchByIdConfig): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(`${cfg.toolName} requires a non-empty id (e.g. "KNDX-MKG").`);
  }
  const id = raw.trim();
  // `toArk` returns its input unchanged when no ARK can be derived, so a plain
  // PID falls through to PID_RE below and a non-id like the results sidecar's
  // `p_293161675629` still reaches the throw. That rejection is CORRECT and must
  // stay. The upstream check is on FORM, not on existence: a well-formed id the
  // service never assigned answers 200 (with the `not-found` link handled
  // below), while a malformed one answers 400. The form rule is a character set
  // — `XXXX-XXXX`, uppercase, digits 1-9 and consonants, with `0` and the vowels
  // `AEIOU` excluded at every position; there is NO check character (measured:
  // varying a real pid's last character over all 36 alphanumerics accepts 30 and
  // rejects exactly `0AEIOU`). `p_…` is malformed on several counts, so passing
  // it through would buy a 400 instead of this readable message.
  const arkMatch = toArk(id).match(ARK_RE);
  if (arkMatch) {
    const [, prefixCore, pid] = arkMatch;
    const prefix = `${prefixCore}:` as MatchArkType;
    if (prefix !== cfg.expectedPrefix) {
      throw new Error(
        `Expected a ${humanId(cfg)} ARK (ark:/61903/${cfg.expectedPrefix}...) ` +
          `but received ${prefix}. Did you mean ${cfg.siblingTool}?`,
      );
    }
    return `ark:/61903/${cfg.expectedPrefix}${pid}`;
  }
  if (PID_RE.test(id)) {
    return `ark:/61903/${cfg.expectedPrefix}${id}`;
  }
  throw new Error(
    `Unrecognized id "${raw}". Expected a personId (e.g. "KNDX-MKG") ` +
      `or a full FamilySearch ARK.`,
  );
}

function validateOptions(input: MatchByIdInput, defaultMinConfidence: number): {
  minConfidence: number;
  status: MatchStatus[];
  includeSummary: boolean;
  count: number;
} {
  const minConfidence = input.minConfidence ?? defaultMinConfidence;
  if (!Number.isInteger(minConfidence) || minConfidence < 1 || minConfidence > 5) {
    throw new Error("minConfidence must be 1..5.");
  }
  const count = input.count ?? 20;
  if (!Number.isInteger(count) || count < 1 || count > 50) {
    throw new Error("count must be 1..50.");
  }
  const includeSummary = input.includeSummary ?? false;
  let status: MatchStatus[];
  if (input.status === undefined) {
    status = [...ALL_STATUSES];
  } else {
    if (!Array.isArray(input.status) || input.status.length === 0) {
      throw new Error(
        'status must be a non-empty array of "accepted", "pending", or "rejected".',
      );
    }
    for (const s of input.status) {
      if (!ALL_STATUSES.includes(s)) {
        throw new Error(
          `Unknown status "${s}". Expected "accepted", "pending", or "rejected".`,
        );
      }
    }
    status = [...new Set(input.status)] as MatchStatus[];
  }
  return { minConfidence, status, includeSummary, count };
}

function simplifyEntry(entry: MatchApiEntry): MatchByIdMatch | null {
  if (!entry || typeof entry.id !== "string") return null;
  const arkMatch = entry.id.match(ENTRY_ARK_RE);
  if (!arkMatch) return null;
  const [, prefixCore, pid] = arkMatch;
  const arkType = `${prefixCore}:` as MatchArkType;
  if (arkType !== "1:1:" && arkType !== "4:1:") return null;

  const matchInfo = entry.matchInfo?.[0] ?? {};
  const statusUri = matchInfo.status ?? "";
  const status = STATUS_URI_TO_LOWER[statusUri];
  if (!status) return null;

  const confidence = entry.confidence;
  if (
    confidence === undefined ||
    !Number.isInteger(confidence) ||
    confidence < 1 ||
    confidence > 5
  ) {
    return null;
  }

  const m: MatchByIdMatch = {
    ark: toArk(entry.id),
    pid,
    arkType,
    confidence: confidence as MatchConfidence,
    score: typeof entry.score === "number" ? entry.score : 0,
    title: entry.title ?? "",
    status,
    collection: matchInfo.collection ?? "",
  };
  if (entry.published) m.published = entry.published;
  if (entry.content?.gedcomx) m.summary = entry.content.gedcomx;
  return m;
}

async function throwForBadStatus(
  response: Response,
  queryArk: string,
  principal: Principal,
): Promise<never> {
  const text = await response.text().catch(() => "");
  if (response.status === 401 || response.status === 403) {
    const rejected = `FamilySearch match API rejected the request: ${response.status} ${response.statusText}.`;
    const desktop = `${rejected} Call the login tool to authenticate.`;
    if (response.status === 401) throw new Error(await rejectedTokenMessage(principal, desktop));
    // A 403 is a refusal of this request, not an ended session. A hosted caller
    // has no login tool, so it is not sent to one.
    throw new Error((await isHostedMode(principal)) ? rejected : desktop);
  }
  if (response.status === 400) {
    throw new Error(`FamilySearch rejected the id "${queryArk}" as a malformed ARK.`);
  }
  throw new Error(
    `FamilySearch match API error: ${response.status} ${response.statusText}` +
      (text ? ` — ${text.slice(0, 200)}` : ""),
  );
}

const CFG_PR: MatchByIdConfig = {
  toolName: "person_record_matches",
  defaultMinConfidence: 1,
  pendingMinConfidence: HINT_MIN_CONFIDENCE,
  collection: "records",
  expectedPrefix: "4:1:",
  siblingTool: "record_record_matches",
};
const CFG_RP: MatchByIdConfig = {
  toolName: "record_person_matches",
  defaultMinConfidence: 2,
  collection: "tree",
  expectedPrefix: "1:1:",
  siblingTool: "person_person_matches",
};
const CFG_PP: MatchByIdConfig = {
  toolName: "person_person_matches",
  defaultMinConfidence: 2,
  collection: "tree",
  expectedPrefix: "4:1:",
  siblingTool: "record_person_matches",
};
const CFG_RR: MatchByIdConfig = {
  toolName: "record_record_matches",
  defaultMinConfidence: 2,
  collection: "records",
  expectedPrefix: "1:1:",
  siblingTool: "person_record_matches",
};

export function personRecordMatches(input: MatchByIdInput, principal: Principal, window?: ReadWindow): Promise<MatchByIdResult> {
  return matchById(input, CFG_PR, principal, window);
}
export function recordPersonMatches(input: MatchByIdInput, principal: Principal): Promise<MatchByIdResult> {
  return matchById(input, CFG_RP, principal);
}
export function personPersonMatches(input: MatchByIdInput, principal: Principal): Promise<MatchByIdResult> {
  return matchById(input, CFG_PP, principal);
}
export function recordRecordMatches(input: MatchByIdInput, principal: Principal): Promise<MatchByIdResult> {
  return matchById(input, CFG_RR, principal);
}

const INPUT_SCHEMA = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description:
        'Bare personId (e.g. "KNDX-MKG") or full FamilySearch ARK. The tool ' +
        "wraps a bare id with the correct ARK prefix automatically.",
    },
    minConfidence: {
      type: "integer",
      minimum: 1,
      maximum: 5,
      description: "Lowest match confidence to return (1..5). Default 2.",
    },
    status: {
      type: "array",
      items: { type: "string", enum: ["accepted", "pending", "rejected"] },
      description:
        "Which resolution statuses to return. Default is all three. " +
        'The upstream API silently defaults to "pending" only when omitted — ' +
        'this tool overrides that to "all" for a more useful default.',
    },
    includeSummary: {
      type: "boolean",
      description: "Attach the matched entity's GEDCOMX summary. Default false.",
    },
    count: {
      type: "integer",
      minimum: 1,
      maximum: 50,
      description: "Max number of matches to return (1..50). Default 20.",
    },
  },
  required: ["id"],
} as const;

// person_record_matches lists the records a person has: an accepted record at
// confidence 1 is still attached, so its floor defaults to the API's own, 1.
const PERSON_RECORD_INPUT_SCHEMA = {
  ...INPUT_SCHEMA,
  properties: {
    ...INPUT_SCHEMA.properties,
    minConfidence: {
      ...INPUT_SCHEMA.properties.minConfidence,
      description:
        "Lowest match confidence to return (1..5). Default 1. A pending match is returned only at 4 or 5.",
    },
  },
} as const;

export const personRecordMatchesSchema = {
  name: "person_record_matches",
  description:
    "Return historical-record matches for a tree person. " +
    'Input: a tree personId (e.g. "KNDX-MKG") or 4:1: ARK. ' +
    "Returns accepted/pending/rejected record matches by default; a pending " +
    "match is returned only at confidence 4 or 5. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: PERSON_RECORD_INPUT_SCHEMA,
} as const;

export const recordPersonMatchesSchema = {
  name: "record_person_matches",
  description:
    "Return tree-person matches for a historical record persona. " +
    'Input: a record personId (e.g. "QPTX-TMQ2") or 1:1: ARK. ' +
    "Returns accepted/pending/rejected tree-person matches by default. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: INPUT_SCHEMA,
} as const;

export const personPersonMatchesSchema = {
  name: "person_person_matches",
  description:
    "Return possible-duplicate tree-person matches for a tree person. " +
    "Input: a tree personId or 4:1: ARK. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: INPUT_SCHEMA,
} as const;

export const recordRecordMatchesSchema = {
  name: "record_record_matches",
  description:
    "Return historical-record matches for a record persona — collateral " +
    "records describing the same individual. " +
    "Input: a record personId or 1:1: ARK. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: INPUT_SCHEMA,
} as const;
