// Which tree person each persona of one attached record is, decided from the
// tree's own attachments alone. Ported whole from the old extraction writer's person
// mode claim step (issue #4995), so `source_screen` links personas in memory
// exactly as that mode wrote `person_evidence`. Spec:
// docs/specs/source-screen-tool-spec.md, "Support inference".

import { arkToBareId } from "./ark.js";
import { selectSubjectPersona } from "./record-persona-select.js";

/** A relationship of the subject citing a record: the tree S ids carrying it
 *  and the relationships citing it. */
export interface RelationshipCitation {
  sourceIds: Set<string>;
  rels: any[];
}

export interface PersonaClaims {
  /** persona id -> the tree person it is. */
  claims: Map<string, string>;
  /** Personas two tree persons claim, or one of two a tree person claims. */
  blocked: Set<string>;
}

const bare = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? arkToBareId(v).toUpperCase() : undefined);

/**
 * One claim per persona of a record: each tree person's own attachment (the
 * subject's included), then each relationship party's `selectSubjectPersona`
 * pick. A party whose own refs attach any persona of the record gets no pick;
 * the set is taken before any party is asked, so party order cannot change it.
 * A persona two tree persons claim links neither, and a tree person claiming
 * two personas of one record links neither.
 *
 * Then the subject's own attachment persona links to the subject even when
 * another tree person also cites it, unless the subject's own refs cite two
 * personas of the record, which links neither.
 */
export function claimPersonas(args: {
  tree: any;
  subjectId: string;
  /** Every bare id the record is known by (its persona ARKs). */
  recordIds: ReadonlySet<string>;
  record: any;
  /** bare record id -> the tree persons whose own refs attach it. */
  attachers: ReadonlyMap<string, ReadonlySet<string>>;
  /** bare record id -> the subject's relationships citing it. */
  viaRelationship: ReadonlyMap<string, RelationshipCitation>;
}): PersonaClaims {
  const { tree, subjectId, recordIds, record, attachers, viaRelationship } = args;
  const personas = new Map<string, any>();
  for (const p of Array.isArray(record?.persons) ? record.persons : []) {
    if (typeof p?.id === "string" && !personas.has(p.id)) personas.set(p.id, p);
  }
  const claims = new Map<string, { to: string }>();
  const blocked = new Set<string>();
  for (const [pid, p] of personas) {
    const b = bare(p.ark);
    const who = b ? attachers.get(b) : undefined;
    if (!who || who.size === 0) continue;
    if (who.size > 1) {
      blocked.add(pid);
      continue;
    }
    claims.set(pid, { to: [...who][0] });
  }
  const asked = new Set<string>();
  const anchored = new Set([...personas.values()].flatMap((p) => [...(attachers.get(bare(p.ark) ?? "") ?? [])]));
  for (const b of recordIds) {
    const via = viaRelationship.get(b);
    if (!via) continue;
    for (const r of via.rels) {
      for (const party of [r.person1, r.person2, r.parent, r.child].filter((x): x is string => typeof x === "string")) {
        if (asked.has(`${party}\u0000${b}`)) continue;
        asked.add(`${party}\u0000${b}`);
        if (anchored.has(party)) continue;
        const sel = selectSubjectPersona(tree, party, { ark: `ark:/61903/1:1:${b}`, source_ids: [...via.sourceIds], level: "relationship" }, record);
        if ("unscored" in sel) continue;
        const pid = sel.persona_id;
        if (blocked.has(pid)) continue;
        const held = claims.get(pid);
        if (!held) {
          claims.set(pid, { to: party });
          continue;
        }
        if (held.to === party) continue;
        claims.delete(pid);
        blocked.add(pid);
      }
    }
  }
  const byClaimant = new Map<string, string[]>();
  for (const [pid, { to }] of claims) byClaimant.set(to, [...(byClaimant.get(to) ?? []), pid]);
  for (const pids of byClaimant.values()) {
    if (pids.length < 2) continue;
    for (const pid of pids) {
      claims.delete(pid);
      blocked.add(pid);
    }
  }

  const subjectOwn = [...personas].filter(([, p]) => attachers.get(bare(p.ark) ?? "")?.has(subjectId)).map(([pid]) => pid);
  if (subjectOwn.length === 1) {
    const [pid] = subjectOwn;
    for (const [other, { to }] of claims) if (to === subjectId && other !== pid) claims.delete(other);
    claims.set(pid, { to: subjectId });
    blocked.delete(pid);
  }
  return { claims: new Map([...claims].map(([pid, { to }]) => [pid, to])), blocked };
}
