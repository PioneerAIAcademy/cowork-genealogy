// user_tree_merge: fold one saved person into another in the researcher's own
// `AI Research` tree. Spec: docs/specs/user-tree-tools-spec.md, "user_tree_merge",
// "Only the `AI Research` tree is written" and "Copying and merging".
//
// Both people are read first with the write path's own check (rule 1,
// `checkTreePeople`): a Family Tree person or anyone outside the tree refuses the call
// before the merge analysis is read. The merge is `POST`ed once with the analysis'
// `duplicateResources` to copy and nothing to delete, and a lost answer is reported
// as unconfirmed, with no read to see whether it landed. One lock for the researcher
// is held for the whole call, as a save holds it. A merge selects no tree.

import type { Principal } from "../auth/principal.js";
import { RoutineAnswer } from "../tool-result.js";
import type { FSFact } from "../types/person-read.js";
import type { UserTreeFact, UserTreeMergeInput, UserTreeMergeResult } from "../types/user-tree.js";
import { withSessionLock } from "../utils/session-tree.js";
import { ANSWER_RESERVE_MS, TreeWriter, checkTreePeople, storedValue, type WriteOutcome } from "../utils/user-tree-write.js";
import { FS_MEDIA, USER_TREE_BUDGET_MS, findResearchTree, normalizePersonId, refId, treeGet } from "../utils/user-tree.js";
import { factOf } from "./user-tree-save.js";

export const userTreeMergeSchema = {
  name: "user_tree_merge",
  description:
    "Two people in the researcher's own tree are the same person: fold `duplicate` " +
    "into `keep`. What `duplicate` holds and `keep` lacks is copied to `keep`; where " +
    "they disagree, `keep`'s value stays. It cannot be undone. Returns the surviving id.",
  inputSchema: {
    type: "object" as const,
    properties: {
      keep: { type: "string", description: "The person that survives." },
      duplicate: { type: "string", description: "The person folded into it." },
    },
    required: ["keep", "duplicate"],
  },
};

/** `X-Reason` on the merge, kept by FamilySearch with the change. */
const MERGE_REASON = "Merged by the researcher's AI research assistant: the two are the same person.";

function refuse(message: string): never {
  throw new RoutineAnswer(`user_tree_merge: ${message} Nothing was sent.`);
}

function parseInput(input: UserTreeMergeInput): { keep: string; duplicate: string } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) refuse("the input must be an object.");
  for (const k of Object.keys(input)) {
    if (k !== "keep" && k !== "duplicate") refuse(`\`${k}\`: this tool does not take it. It takes \`keep\` and \`duplicate\`.`);
  }
  const id = (field: "keep" | "duplicate"): string | undefined => {
    const v = input[field];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") refuse(`\`${field}\` must be a person id.`);
    return v.trim() === "" ? undefined : normalizePersonId(v);
  };
  const keep = id("keep");
  const duplicate = id("duplicate");
  if (!keep || !duplicate) {
    refuse("`keep` and `duplicate` are both required: the id of the person who survives, and of the one folded into them.");
  }
  if (keep === duplicate) refuse(`${keep} is both \`keep\` and \`duplicate\`: a person is not merged with themself.`);
  return { keep, duplicate };
}

/** An entry of a merge analysis' lists: `{resource}`, or a conflict's nested
 * `duplicateResource` and `survivorResource` (measured, `dev/try-user-tree.ts` RESULTS). */
type Entry = { resource?: string; resourceId?: string; duplicateResource?: Entry; survivorResource?: Entry };

interface MergeAnalysis {
  survivorResources?: Entry[];
  duplicateResources?: Entry[];
  conflictingResources?: Entry[];
}

/** The ids an entry names: its own, or a conflict's two sides. */
function idsOf(e: Entry | undefined): string[] {
  if (!e) return [];
  return [refId(e), ...idsOf(e.duplicateResource), ...idsOf(e.survivorResource)].filter((x): x is string => !!x);
}

/** Two facts that say the same thing: a merge has nothing of one to carry to the other. */
function sameFact(a: FSFact, b: FSFact): boolean {
  return (
    a.type === b.type &&
    (a.date?.original ?? "") === (b.date?.original ?? "") &&
    (a.place?.original ?? "") === (b.place?.original ?? "") &&
    (storedValue(a) ?? "") === (storedValue(b) ?? "")
  );
}

export async function userTreeMergeTool(input: UserTreeMergeInput, principal: Principal): Promise<UserTreeMergeResult> {
  const deadline = Date.now() + USER_TREE_BUDGET_MS;
  const { keep, duplicate } = parseInput(input ?? {});
  return withSessionLock(principal, async () => {
    const tree = await findResearchTree(principal, deadline);
    // Rule 1, with the write path's own check, before the analysis is read.
    const reads = await checkTreePeople(principal, { tool: "user_tree_merge", tree, pids: [keep, duplicate], deadline, offerNew: false });
    const path = `/platform/tree/persons/${encodeURIComponent(keep)}/merges/${encodeURIComponent(duplicate)}`;
    const res = await treeGet(principal, path, FS_MEDIA, deadline);
    const analysis = res.ok && res.status !== 204
      ? ((await res.json().catch(() => ({}))) as { mergeAnalyses?: MergeAnalysis[] }).mergeAnalyses?.[0]
      : undefined;
    if (!analysis) {
      throw new Error(
        `user_tree_merge: the merge analysis of ${duplicate} into ${keep} could not be read (FamilySearch answered ` +
          `${res.status}${res.statusText ? ` ${res.statusText}` : ""}${res.ok ? " with no analysis" : ""}). Nothing was sent.`,
      );
    }

    // Sent once: a merge is not sent again on a lost answer, and nothing is read to see
    // whether it landed.
    const w = new TreeWriter(principal, deadline - ANSWER_RESERVE_MS);
    let out: WriteOutcome;
    try {
      out = await w.send({
        method: "POST",
        path,
        body: { merges: [{ resourcesToCopy: analysis.duplicateResources ?? [], resourcesToDelete: [] }] },
        reason: MERGE_REASON,
      });
    } catch (e) {
      out = { kind: "notSent", reason: e instanceof Error ? e.message : String(e) };
    }
    const base = { id: keep, duplicate };
    if (out.kind === "refused") return { ...base, refused: out.reason };
    if (out.kind === "notSent") return { ...base, notSent: out.reason };
    if (out.kind === "lost") {
      return {
        ...base,
        unconfirmed:
          `sent once with no answer (${out.reason}), so it was not sent again: the merge may have been made. ` +
          `Read ${keep} with user_tree_read: if it holds what ${duplicate} held, it was. Do not send it again.`,
      };
    }

    const warnings = (out.warnings ?? []).map((x) => `the merge: FamilySearch said "${x}".`);
    // The duplicate's facts not carried: of those `keep` does not already hold the
    // same, the ones no `duplicateResources` entry names. A fact both hold is listed
    // nowhere, so when the analysis names none of the rest anywhere, its entries are
    // in a shape this does not read, and which were carried is not known.
    const keepFacts = (reads.get(keep)!.person.facts ?? []) as FSFact[];
    const ownFacts = ((reads.get(duplicate)!.person.facts ?? []) as FSFact[]).filter(
      (f) => f.id && !keepFacts.some((k) => sameFact(k, f)),
    );
    const carried = new Set((analysis.duplicateResources ?? []).flatMap(idsOf));
    const named = new Set(
      [...(analysis.duplicateResources ?? []), ...(analysis.conflictingResources ?? []), ...(analysis.survivorResources ?? [])].flatMap(idsOf),
    );
    let notCarried: UserTreeFact[] | undefined;
    if (ownFacts.length > 0 && !ownFacts.some((f) => named.has(f.id!))) {
      warnings.push(
        `FamilySearch's merge analysis named none of ${duplicate}'s facts, so which of them were not carried is not ` +
          `known: read ${keep} with user_tree_read.`,
      );
    } else {
      const lost = ownFacts.filter((f) => !carried.has(f.id!));
      if (lost.length > 0) {
        notCarried = lost.map((f) => {
          const { id: _gone, ...fact } = factOf(f);
          return fact;
        });
      }
    }
    return {
      ...base,
      merged: true,
      ...(notCarried ? { notCarried } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }, { waitUntil: deadline });
}
