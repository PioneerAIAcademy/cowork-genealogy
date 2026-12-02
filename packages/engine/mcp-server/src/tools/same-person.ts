import type { Principal } from "../auth/principal.js";
import { selectRelativePairs } from "../utils/relatives.js";
import { matchPairs } from "../utils/matcher.js";
import type { MatchPair } from "../types/matcher.js";
import type { SimplifiedGedcomX } from "../types/gedcomx.js";
import type {
  SamePersonInput,
  SamePersonRelativeMatch,
  SamePersonRelativesResult,
  SamePersonResult,
} from "../types/same-person.js";

/** Concurrency cap for FamilySearch's per-pair calls in relatives mode. */
const PAIR_CONCURRENCY = 5;
/** Stable role order for sorting the relatives-mode matches list. */
const ROLE_ORDER: Record<SamePersonRelativeMatch["role"], number> = {
  parent: 0,
  spouse: 1,
  child: 2,
};

/**
 * Compare two simplified-GedcomX documents passed in. It reads and writes no
 * project state (#4961): the project-relative form (`assertionId`,
 * `treePersonId`, `recordRole`, `recordPersonaId`) is gone.
 */
export async function samePerson(
  input: SamePersonInput,
  principal: Principal,
): Promise<SamePersonResult | SamePersonRelativesResult> {
  validateInput(input);

  if (input.matchRelatives) {
    return matchRelatives(
      input.gedcomx1,
      input.primaryId1,
      input.gedcomx2,
      input.primaryId2,
      principal,
    );
  }

  const call = await matchPairs(
    [{
      kind: "record_record",
      rec: input.gedcomx1,
      personaId: input.primaryId1,
      rec2: input.gedcomx2,
      personaId2: input.primaryId2,
    }],
    principal,
    { concurrency: 1, retry: false },
  );
  const [scored] = call.results;
  if (scored.score === null) throw scored.error;
  return { score: scored.score, ...scored.familysearch };
}

async function matchRelatives(
  gedcomx1: SimplifiedGedcomX,
  primaryId1: string,
  gedcomx2: SimplifiedGedcomX,
  primaryId2: string,
  principal: Principal,
): Promise<SamePersonRelativesResult> {
  const { pairs, droppedForCap } = selectRelativePairs(
    gedcomx1,
    primaryId1,
    gedcomx2,
    primaryId2,
  );
  if (pairs.length === 0) return { matchRelatives: true, matches: [] };

  // One matching call for every surviving pair. A pair the matcher could not
  // score is omitted from the result — one bad pair must not fail the batch.
  const call = await matchPairs(
    pairs.map((pair): MatchPair => {
      const target = pair.target.id as string;
      const candidate = pair.candidate.id as string;
      return { kind: "record_record", rec: gedcomx1, personaId: target, rec2: gedcomx2, personaId2: candidate };
    }),
    principal,
    { concurrency: PAIR_CONCURRENCY, retry: true },
  );

  const matches: SamePersonRelativeMatch[] = [];
  pairs.forEach((pair, i) => {
    const { score } = call.results[i];
    if (score === null) return;
    matches.push({
      role: pair.role,
      targetId: pair.target.id as string,
      candidateId: pair.candidate.id as string,
      score,
      preScore: pair.preScore,
    });
  });
  matches.sort(
    (a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || b.score - a.score,
  );

  const out: SamePersonRelativesResult = { matchRelatives: true, matches };
  if (droppedForCap > 0) out.droppedForCap = droppedForCap;
  return out;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function validateInput(input: SamePersonInput): void {
  const sides: Array<[SimplifiedGedcomX, string, "gedcomx1" | "gedcomx2"]> = [
    [input.gedcomx1, input.primaryId1, "gedcomx1"],
    [input.gedcomx2, input.primaryId2, "gedcomx2"],
  ];
  for (const [gedcomx, primaryId, side] of sides) {
    const persons = gedcomx?.persons;
    if (!Array.isArray(persons) || persons.length === 0) {
      throw new Error(
        `same_person: ${side} has no persons[] array.`,
      );
    }
    const ids = persons.map((p) => p.id).filter((id): id is string => typeof id === "string");
    if (!primaryId || !ids.includes(primaryId)) {
      throw new Error(
        `same_person: primaryId "${primaryId}" not found in ${side}. ` +
        `Available ids in ${side}: ${ids.join(", ") || "(none)"}.`,
      );
    }
  }
}

// ─── MCP schema ──────────────────────────────────────────────────────────────

export const samePersonSchema = {
  name: "same_person",
  description:
    "Ask FamilySearch whether two records describe the same person, from two " +
    "simplified-GedcomX documents passed in.\n" +
    "\n" +
    "A `record_search` result carries no document. Get each record's document " +
    "from `record_read` on the result's `recordId` and pass it straight " +
    "through: `gedcomx1` = the first `record_read` answer, `primaryId1` = the " +
    "`persons[].id` of the person to compare in it; likewise for " +
    "`gedcomx2`/`primaryId2`. Do NOT hand-build the gedcomx from the flat " +
    "summary fields — that drops the record ARK and the comparison fails.\n" +
    "\n" +
    "Returns `score` (float 0-1).\n" +
    "\n" +
    "Set `matchRelatives: true` to instead match the two focus persons' " +
    "RELATIVES (parents, spouses, children). In that mode the result shape is " +
    "DIFFERENT: it has `matchRelatives: true` and a `matches` array of " +
    "`{ role, targetId, candidateId, score, preScore }` triples (targetId is a " +
    "persons[].id in gedcomx1, candidateId in gedcomx2). It uses local " +
    "name/date heuristics to avoid scoring every possible pair.",
  inputSchema: {
    type: "object" as const,
    properties: {
      gedcomx1: {
        type: "object",
        description:
          "First record's simplified-GedcomX document — a `record_read` " +
          "answer, passed through verbatim.",
      },
      primaryId1: {
        type: "string",
        description: "The `persons[].id` in gedcomx1 of the person to compare.",
      },
      gedcomx2: {
        type: "object",
        description:
          "Second record's simplified-GedcomX document — another " +
          "`record_read` answer.",
      },
      primaryId2: {
        type: "string",
        description: "The `persons[].id` in gedcomx2 of the person to compare.",
      },
      matchRelatives: {
        type: "boolean",
        description:
          "Default false. When true, match the focus persons' relatives " +
          "(parents/spouses/children) instead of the focus persons themselves, " +
          "returning a `matches` array of (role, targetId, candidateId, score) " +
          "triples. `primaryId1`/`primaryId2` still identify whose relatives to " +
          "gather.",
      },
    },
    required: ["gedcomx1", "primaryId1", "gedcomx2", "primaryId2"],
  },
};
