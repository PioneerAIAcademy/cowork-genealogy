// The status of every tree fact and edge (Decision 6 of
// docs/plan/conclusion-tree.md), read from proof-summary claims, never from a
// tree field (Decision 4). Every claim reaches its tree object through
// claim-join.ts, Decision 31's one join; imports come from import-baseline.ts
// (Decision 7).

import { claimCoversEdge, claimCoversFact, claimKind, disproofCoversEdge, isBiologicalClaim, nearMiss } from "./claim-join.js";
import { importBaseline } from "./import-baseline.js";
import { claimProvedCapped, claimUngroundedPersons } from "../validation/claim-rules.js";
import {
  atLeastProbable,
  isAffirmed,
  isDenied,
  isDisproved,
  setAsideBy,
  setAsideParents,
  slotGender,
  strongest,
  type Located,
} from "./set-aside.js";

export { setAsideBy, setAsideParents };

export const STATUS_LABELS = {
  proved: "well established",
  probable: "likely",
  possible: "tentative",
  not_proved: "not established",
  disproved: "ruled out",
  import: "from your starting tree, not yet checked",
  found: "found in a record, not yet checked",
  legacy: "from an earlier finding, no claim recorded",
  doubted: "doubted",
} as const;

export interface StatusRow {
  holder: { personId: string } | { relationshipId: string };
  factId?: string;
  label: string;
  claim?: { summaryId: string; claim: string; tier: string; polarity?: string };
  winner?: string;
  rivalsWithoutVerdict?: string[];
  nearMiss?: { claim: string; claimValue: string; treeValue: string };
  subtypeLabel?: string;
}

function claimRef({ c, summaryId }: Located): StatusRow["claim"] {
  return { summaryId, claim: String(c.claim), tier: String(c.proof_tier), ...(isDenied(c) ? { polarity: "denied" } : {}) };
}


export function conclusionStatus(research: any, tree: any, startingTree: any | null): StatusRow[] {
  const summaries = Array.isArray(research?.proof_summaries) ? research.proof_summaries : [];
  const located: Located[] = summaries.flatMap((s: any) =>
    (Array.isArray(s?.claims) ? s.claims : [])
      .filter((c: any) => c && typeof c === "object")
      .map((c: any) => ({ c, summaryId: String(s.id) })),
  );
  const persons: any[] = Array.isArray(tree?.persons) ? tree.persons : [];
  const edges: any[] = Array.isArray(tree?.relationships) ? tree.relationships : [];
  const gender = new Map<string, string>();
  const nameOf = new Map<string, string>();
  for (const p of persons) {
    if (typeof p?.id !== "string") continue;
    if (typeof p.gender === "string") gender.set(p.id, p.gender);
    const n = (Array.isArray(p.names) ? p.names : [])[0];
    const display = [n?.given, n?.surname].filter((x: unknown) => typeof x === "string" && x.trim()).join(" ");
    nameOf.set(p.id, display || p.id);
  }
  const genderOf = (id: string) => gender.get(id);
  const baseline = importBaseline(tree, startingTree);

  /** The label an affirmed covering claim gives, grounding applied. */
  const affirmedLabel = (x: Located): string => {
    if (atLeastProbable(x.c)) {
      const missing = claimUngroundedPersons(x.c, research, summaries);
      if (missing.length > 0) return `tentative, not yet confirmed to be ${missing.map((p) => nameOf.get(p) ?? p).join(" and ")}`;
    }
    // Decision 30 (claim rule 12): a proved claim on a probable-only identity stands at probable.
    if (claimProvedCapped(x.c, research, summaries)) return STATUS_LABELS.probable;
    return STATUS_LABELS[x.c.proof_tier as keyof typeof STATUS_LABELS] ?? STATUS_LABELS.found;
  };

  /** A grounded denial at probable with no winner in its slot. */
  const doubting = (covering: Located[]): Located | undefined =>
    covering.find(({ c }) => isDenied(c) && atLeastProbable(c) && claimUngroundedPersons(c, research, summaries).length === 0);

  const rows: StatusRow[] = [];

  const factRow = (holder: StatusRow["holder"], holderIds: string[], fact: any) => {
    const covering = located.filter(({ c }) => claimKind(c) === "fact" && claimCoversFact(c, holderIds, fact));
    const row: StatusRow = { holder, ...(typeof fact?.id === "string" ? { factId: fact.id } : {}), label: "" };
    const ruledOut = covering.find(({ c }) => isDisproved(c));
    const best = strongest(covering.filter(({ c }) => isAffirmed(c)));
    const doubt = doubting(covering);
    if (ruledOut) {
      row.label = STATUS_LABELS.disproved;
      row.claim = claimRef(ruledOut);
    } else if (best) {
      row.label = affirmedLabel(best);
      row.claim = claimRef(best);
    } else if (doubt) {
      row.label = STATUS_LABELS.doubted;
      row.claim = claimRef(doubt);
    } else {
      row.label = baseline.isImportFact(holderIds, fact)
        ? STATUS_LABELS.import
        : fact?.primary === true
          ? STATUS_LABELS.legacy
          : STATUS_LABELS.found;
      const treeAsClaim = {
        fact: {
          subject: holderIds.length === 2 ? { person1: holderIds[0], person2: holderIds[1] } : holderIds[0],
          fact_type: fact?.type,
          date: fact?.standard_date ?? fact?.date,
          place: fact?.place,
          value: fact?.value,
        },
      };
      for (const { c } of located) {
        const miss = nearMiss(c, treeAsClaim);
        if (miss) {
          row.nearMiss = { claim: String(c.claim), claimValue: miss.a, treeValue: miss.b };
          break;
        }
      }
    }
    rows.push(row);
  };

  for (const p of persons) {
    if (typeof p?.id !== "string") continue;
    for (const f of Array.isArray(p.facts) ? p.facts : []) factRow({ personId: p.id }, [p.id], f);
  }

  for (const r of edges) {
    if (typeof r?.id !== "string") continue;
    const covering = located.filter(({ c }) => claimCoversEdge(c, r));
    const row: StatusRow = { holder: { relationshipId: r.id }, label: "" };
    const ruledOut = covering.find(({ c }) => isDisproved(c) && disproofCoversEdge(c, r));
    const best = strongest(covering.filter(({ c }) => isAffirmed(c)));
    const winner = setAsideBy(r, located, genderOf, edges);
    const doubt = doubting(covering);
    if (ruledOut) {
      row.label = STATUS_LABELS.disproved;
      row.claim = claimRef(ruledOut);
    } else if (winner) {
      row.label = `set aside in favour of ${nameOf.get(winner) ?? winner}`;
      row.winner = winner;
      const own = strongest(covering);
      if (own) row.claim = claimRef(own);
    } else if (best) {
      row.label = affirmedLabel(best);
      row.claim = claimRef(best);
      // Decision 8: a parent shows as likely only after every rival has a verdict.
      if (r.type === "ParentChild" && isBiologicalClaim(r) && atLeastProbable(best.c) && slotGender(genderOf(r.parent))) {
        const rivals = edges
          .filter(
            (o) =>
              o !== r &&
              o?.type === "ParentChild" &&
              isBiologicalClaim(o) &&
              o.child === r.child &&
              o.parent !== r.parent &&
              genderOf(String(o.parent)) === genderOf(String(r.parent)),
          )
          .map((o) => String(o.parent))
          .filter((rival) => !located.some(({ c }) => claimCoversEdge(c, { type: "ParentChild", parent: rival, child: r.child })));
        if (rivals.length > 0) {
          row.label = STATUS_LABELS.possible;
          row.rivalsWithoutVerdict = rivals;
        }
      }
    } else if (doubt) {
      row.label = STATUS_LABELS.doubted;
      row.claim = claimRef(doubt);
    } else {
      row.label = baseline.isImportEdge(r) ? STATUS_LABELS.import : STATUS_LABELS.found;
    }
    // Decision 32: a typed edge's subtype is unchecked unless a claim names it.
    const sub = typeof r.subtype === "string" ? r.subtype.trim() : "";
    if (sub !== "") {
      const named = covering.some(({ c }) => String(c.relationship?.subtype ?? "").toLowerCase() === sub.toLowerCase());
      if (!named) row.subtypeLabel = STATUS_LABELS.import;
    }
    rows.push(row);
    for (const f of r.type === "Couple" && Array.isArray(r.facts) ? r.facts : []) {
      factRow({ relationshipId: r.id }, [String(r.person1), String(r.person2)], f);
    }
  }
  return rows;
}
