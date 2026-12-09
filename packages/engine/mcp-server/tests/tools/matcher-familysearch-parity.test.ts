import { LOCAL } from "../../src/auth/principal.js";
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { writeFile, readFile } from "fs/promises";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

// What FamilySearch's matcher is sent, and what `same_person` makes of its
// answers, pinned against a golden generated on main before the matcher shim
// existed. Every request body and every output must stay the same under the
// FamilySearch backend; the outputs may differ only in the fields the shim
// removes or adds, which `normalize` deletes.
// Regenerate only on the PR's merge base: UPDATE_MATCHER_GOLDEN=1.

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(async () => "test-token"),
}));
vi.mock("../../src/auth/config.js", async (orig) => ({
  ...(await orig<typeof import("../../src/auth/config.js")>()),
  getMatcherSettings: vi.fn(async () => ({ backend: "familysearch" })),
}));

import { samePerson } from "../../src/tools/same-person.js";

const GOLDEN = join(
  dirname(fileURLToPath(import.meta.url)),
  "../fixtures/matcher/familysearch-parity.json",
);

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

let requests: Recorded[] = [];
let score = 0.9;

vi.stubGlobal(
  "fetch",
  vi.fn(async (url: string | URL, init: RequestInit = {}) => {
    requests.push({
      url: String(url),
      method: init.method ?? "GET",
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: typeof init.body === "string" ? JSON.parse(init.body) : null,
    });
    const entry: Record<string, unknown> = {
      id: "https://familysearch.org/ark:/61903/4:1:KCWM-J9H",
      score,
    };
    if (score >= 0.5) entry.confidence = 4;
    return new Response(
      JSON.stringify({
        entries: [entry],
        results: 1,
        title: "Matches for ark:/61903/4:1:KGS8-LY1",
        updated: "2026-10-30T00:00:00.000Z",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }),
);

/** The first record: three personas, related. */
const RECORD_DOC = {
  persons: [
    {
      id: "P1", ark: "https://familysearch.org/ark:/61903/1:1:PRTY-9ZK", gender: "Male", principal: true,
      names: [{ given: "Johann Georg", surname: "Hufenreuter" }],
      facts: [{ type: "Birth", date: "11 Jan 1758", place: "Biesenrode, Sachsen, Preussen" }],
    },
    {
      id: "P2", gender: "Female",
      names: [{ given: "Anna Maria", surname: "Schmidt" }],
    },
    {
      id: "P3", gender: "Male",
      names: [{ given: "Johann Christoph", surname: "Hufenreuter" }],
      facts: [{ type: "Christening", date: "3 Mar 1785", place: "Biesenrode, Sachsen, Preussen" }],
    },
  ],
  relationships: [
    { type: "Couple", person1: "P1", person2: "P2" },
    { type: "ParentChild", parent: "P1", child: "P3" },
    { type: "ParentChild", parent: "P2", child: "P3" },
  ],
  sources: [{ title: "Sachsen, Kirchenbuchduplikat, 1750-1800" }],
};

/** A second record, for the explicit two-document arm. */
const RECORD2_DOC = {
  persons: [
    {
      id: "Q1", gender: "Male",
      names: [{ given: "Georg", surname: "Hufenreuter" }],
      facts: [{ type: "Death", date: "1821", place: "Biesenrode, Sachsen, Preussen" }],
    },
    {
      id: "Q2", gender: "Female",
      names: [{ given: "Anna", surname: "Hufenreuter" }],
    },
    {
      id: "Q3", gender: "Male",
      names: [{ given: "Christoph", surname: "Hufenreuter" }],
    },
  ],
  relationships: [
    { type: "Couple", person1: "Q1", person2: "Q2" },
    { type: "ParentChild", parent: "Q1", child: "Q3" },
  ],
};

const REMOVED_OR_ADDED = new Set([
  "matchConfidence", "match_confidence", "matched", "confidence",
  "scorer", "model", "performed", "computed",
]);

/** Deep copy without the fields the shim removes or adds, and the clocks. */
function normalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(normalize);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (!REMOVED_OR_ADDED.has(k)) out[k] = normalize(x);
    }
    return out;
  }
  return v;
}

function sortedRequests(): Recorded[] {
  return [...requests].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

describe("FamilySearch's matcher: requests and outputs unchanged by the shim", () => {
  const actual: Record<string, unknown> = {};

  async function capture(name: string, s: number, call: () => Promise<unknown>): Promise<void> {
    requests = [];
    score = s;
    const response = await call();
    actual[name] = normalize({ requests: sortedRequests(), response });
  }

  beforeAll(async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    await capture("explicitArm", 0.9, () =>
      samePerson({ gedcomx1: RECORD_DOC, primaryId1: "P1", gedcomx2: RECORD2_DOC, primaryId2: "Q1" }, LOCAL),
    );
    await capture("explicitRelatives", 0.9, () =>
      samePerson(
        { gedcomx1: RECORD_DOC, primaryId1: "P1", gedcomx2: RECORD2_DOC, primaryId2: "Q1", matchRelatives: true },
        LOCAL,
      ),
    );
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it("each call reached FamilySearch's matcher", () => {
    const calls = actual as Record<string, { requests: Recorded[] }>;
    expect(calls.explicitArm.requests).toHaveLength(1);
    expect(calls.explicitRelatives.requests.length).toBeGreaterThan(1);
  });

  it("sends FamilySearch what main sent and makes the same outputs of its answers", async () => {
    if (process.env.UPDATE_MATCHER_GOLDEN === "1") {
      await writeFile(GOLDEN, JSON.stringify(actual, null, 2) + "\n", "utf-8");
    }
    const golden = JSON.parse(await readFile(GOLDEN, "utf-8"));
    expect(actual).toEqual(golden);
  });
});
