// A question's next agent step, written out as the spawn the router sends.
//
// `nextStep` names the agent in prose with its ids inline; a cheaper router read
// past it, walked the routing table to another agent, or wrote no spawn at all
// (Haiku 5.5 low: ut_research_h22, rx4, 9k4). The agent and every id it takes are
// in the project documents, so the tool writes the delegation (ADR-0011).
// research-plan is left out: its rung does not know whether the question's
// jurisdiction has had its locality survey, which comes first.

import { questionAssertions } from "./assertion-liveness.js";
import { subjectTreeIds, unlinkedKin, type AttachedBirthPair, type QuestionStatus } from "./question-state.js";

export interface StepSpawn {
  agent: "conflict-resolution" | "person-evidence" | "hypothesis-tracking" | "research-exhaustiveness" | "proof-conclusion";
  prompt: string;
}

const SPAWNED = new Set<StepSpawn["agent"]>([
  "conflict-resolution",
  "person-evidence",
  "hypothesis-tracking",
  "research-exhaustiveness",
  "proof-conclusion",
]);

/** The spawn for a question whose `nextStep` names one of `SPAWNED`, else null. */
export function stepSpawn(
  projectPath: string,
  research: any,
  status: QuestionStatus,
  tree: any = null,
  attachedBirthPairs: readonly AttachedBirthPair[] = [],
): StepSpawn | null {
  const next = status.nextStep;
  if (typeof next !== "string") return null;
  const agent = next.match(/^([a-z-]+)/)?.[1] as StepSpawn["agent"] | undefined;
  if (!agent || !SPAWNED.has(agent)) return null;
  const lines = [`projectPath: ${projectPath}`, `questionId: ${status.id}`];
  if (agent === "person-evidence") {
    const ids = questionAssertions(research, status.id)
      .map((a: any) => a?.id)
      .filter((id: unknown): id is string => typeof id === "string");
    lines.push(`assertionIds: ${ids.join(", ")}`);
    if (next.includes("reaches the project subject")) lines.push(`personIds: ${subjectTreeIds(research, tree).join(", ")}`);
    lines.push("userPresent: yes");
  } else if (agent === "conflict-resolution") {
    if (next.startsWith("conflict-resolution — identity")) {
      lines.push(`personIds: ${[...new Set(attachedBirthPairs.map((p) => p.personId))].join(", ")}`);
    }
    if (next.includes("unregistered disagreement")) {
      for (const d of status.unregisteredDisagreements) {
        lines.push(`competingAssertionIds: ${d.assertionIds.join(", ")} (${d.personId} ${d.fact})`);
      }
    } else if (status.openConflictIds.length > 0) {
      lines.push(`conflictIds: ${status.openConflictIds.join(", ")}`);
    }
  } else if (agent === "hypothesis-tracking") {
    for (const p of status.competingParentSets) {
      lines.push(`personId: ${p.personId}; parentIds: ${p.parentIds.join(", ")}`);
    }
    if (next.includes("unlinked kin")) {
      const ids = new Set(questionAssertions(research, status.id).map((a: any) => a?.id));
      lines.push(`personIds: ${unlinkedKin(research, tree, status.id, ids).join(", ")}`);
    }
  }
  if (agent === "research-exhaustiveness") lines.push(...localityLines(research));
  lines.push(`reason: ${next}`);
  return { agent, prompt: lines.join("\n") };
}

/** The wiki page title a `pages_read` url names, or null. */
function pageTitle(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const tail = url.split("/wiki/")[1] ?? "";
  const title = tail.split(/[?#]/)[0];
  if (!title) return null;
  try {
    return decodeURIComponent(title);
  } catch {
    return title;
  }
}

/** Each locality's guide pages and record-type rows, for research-exhaustiveness's
 *  `not_reached`: the agent skipped reading `localities` about half the time, so the
 *  delegation carries them. Whether a record type could answer the question is the
 *  agent's call. */
function localityLines(research: any): string[] {
  const localities: any[] = Array.isArray(research?.localities) ? research.localities : [];
  if (localities.length === 0) return ["localities: none"];
  const out = ["localities:"];
  for (const loc of localities) {
    const pages = [...new Set((Array.isArray(loc?.pages_read) ? loc.pages_read : []).map((p: any) => pageTitle(p?.url)))]
      .filter((t): t is string => t !== null);
    const forPlace = typeof loc?.for_place === "string" && loc.for_place ? ` (for ${loc.for_place})` : "";
    out.push(`- ${loc?.id} ${loc?.place ?? ""}${forPlace}; guide pages: ${pages.length > 0 ? pages.join(", ") : "none"}`);
    const rows: any[] = Array.isArray(loc?.record_types) ? loc.record_types : [];
    for (const row of rows) {
      const years = typeof row?.years === "string" && row.years ? ` ${row.years}` : "";
      const held = typeof row?.held_at === "string" && row.held_at ? `, held at ${row.held_at}` : "";
      out.push(`  - ${row?.type}${years}, ${row?.access ?? "unknown"}${held}: ${row?.summary ?? ""}`);
    }
    if (rows.length === 0) out.push("  - no record types recorded");
  }
  return out;
}
