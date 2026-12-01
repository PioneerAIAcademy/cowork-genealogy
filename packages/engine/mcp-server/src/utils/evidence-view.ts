// "Found in records" for each tree person (docs/plan/conclusion-tree.md, the
// model and Stage 2): computed from research.json's assertions and live
// person_evidence links on every read, never stored.
//
// - Facts: a record persona (`record_id` + `record_role`, as `materialize_facts`
//   selects one) belongs to a tree person when one of its own one-party
//   assertions is linked to them. Its assertions map to tree facts through the
//   shared mapping (`materializesToPersonFact`, `factCandidate`, the doubted-place
//   rule) and collapse by `agreeingFact`, as the persona copy collapses them.
// - Relationships: a two-party assertion linked to both endpoints. Its own party
//   is the endpoint `ownPartyLinkedTo` reads as its own; the other is the related
//   party. A record's spouse of a child's parent is that child's parent only by
//   implication (`implied`); two parents of one child on a record are co-parents,
//   shown here and never written as a Couple (`viewOnly`), Decision 17.
// - Decision 19: a row resting only on a speculative link, or on a persona a live
//   denied identity claim covers, carries `hidden` and is left out unless asked for.

import type { SimplifiedFact, SimplifiedGedcomX } from "../types/gedcomx.js";
import { isLiveAssertion } from "./assertion-liveness.js";
import { factCandidate, isTwoParty, isCoupleEventFactType, materializesToPersonFact } from "./record-persona.js";
import { agreeingFact, doubtedPlaces, fillAbsentFields } from "./persona-copy.js";
import { placeTextKey } from "./place-verdict.js";
import { ownPartyLinkedTo, type PartyKeys } from "./party-link.js";
import { recordParties } from "./settled-birth-disputes.js";
import { isRelationshipEstablishing } from "./source-ref-resolver.js";
import { relationshipCategory, subjectRoleInValue } from "./relationship-category.js";
import { joinDate } from "./claim-join.js";
import type { PersonLink } from "./attached-births.js";

/** Why a row is left out unless asked for (Decision 19). */
export type HiddenReason = "speculative" | "denied";

/** One assertion behind a row, and the record it comes from. */
export interface ViewEvidence {
  assertionId: string;
  recordId: string;
}

export interface ViewFact {
  personId: string;
  fact: SimplifiedFact;
  evidence: ViewEvidence[];
  hidden?: HiddenReason;
}

export interface ViewRelationship {
  relationship:
    | { type: "ParentChild"; parent: string; child: string; subtype?: string }
    | { type: "Couple"; person1: string; person2: string };
  evidence: ViewEvidence[];
  /** A parent only as the spouse of the child's stated parent on the record. */
  implied?: true;
  /** Two parents of one child on a record: shown, never written as a Couple. */
  viewOnly?: true;
  hidden?: HiddenReason;
}

export interface EvidenceView {
  facts: ViewFact[];
  relationships: ViewRelationship[];
}

export interface EvidenceViewOptions {
  /** Only rows about these persons (a relationship naming any of them). */
  personIds?: readonly string[];
  /** Keep the rows Decision 19 hides, each marked with `hidden`. */
  includeHidden?: boolean;
}

const STRENGTH: Readonly<Record<string, number>> = { speculative: 1, probable: 2, confident: 3 };
const strengthOf = (c: unknown) => STRENGTH[String(c ?? "")] ?? 0;

/** A row's evidence: the assertion behind it and whether it stands only on a
 *  speculative link or a denied persona. */
interface Support {
  assertionId: string;
  recordId: string;
  hidden?: HiddenReason;
}

/** Hidden only when every support is: one shown support shows the row; among
 *  hidden ones, a denial outranks a speculative link. */
function rowHidden(supports: readonly Support[]): HiddenReason | undefined {
  if (supports.some((s) => s.hidden === undefined)) return undefined;
  return supports.some((s) => s.hidden === "denied") ? "denied" : "speculative";
}

/** A row read from two stated pairs stands on both: hidden when either side is,
 *  so each support carries that one verdict. */
function bothSides(left: readonly Support[], right: readonly Support[]): Support[] {
  const hidden = rowHidden(left) ?? rowHidden(right);
  return [...left, ...right].map(({ assertionId, recordId }) => ({ assertionId, recordId, ...(hidden ? { hidden } : {}) }));
}

/** Each assertion once, in first-seen order. */
function evidenceOf(supports: readonly Support[]): ViewEvidence[] {
  const seen = new Map<string, ViewEvidence>();
  for (const s of supports) if (!seen.has(s.assertionId)) seen.set(s.assertionId, { assertionId: s.assertionId, recordId: s.recordId });
  return [...seen.values()];
}

/** The relation a two-party assertion states for its own party: "child" (the
 *  related party is its parent), "parent", or "spouse"; null for anything the
 *  tree has no edge for (sibling, grandparent, godparent, …). */
function statedRelation(a: any): "child" | "parent" | "spouse" | null {
  const related = String(a?.structured_value?.related_person_role ?? "").toLowerCase();
  if (/grand|god|step|in_?law|witness|informant/.test(related)) return null;
  const cat =
    relationshipCategory(a?.structured_value?.relationship_type) ??
    (typeof a?.value === "string" ? subjectRoleInValue(a.value) : undefined);
  if (cat === "child" || cat === "parent" || cat === "spouse") return cat;
  if (cat === undefined && (String(a?.fact_type ?? "").toLowerCase() === "marriage" || isCoupleEventFactType(a?.fact_type))) {
    return "spouse";
  }
  return null;
}

/**
 * The evidence view of `research` over the persons of `tree`. Pure: reads the
 * two documents it is handed and writes nothing.
 */
export function evidenceView(research: any, tree: SimplifiedGedcomX, opts: EvidenceViewOptions = {}): EvidenceView {
  const personIds = new Set<string>(
    (Array.isArray(tree?.persons) ? tree.persons : []).map((p: any) => p?.id).filter((id: unknown) => typeof id === "string"),
  );
  const assertions: any[] = (Array.isArray(research?.assertions) ? research.assertions : []).filter(
    (a: any) => isLiveAssertion(a) && typeof a?.id === "string",
  );
  const assertionById = new Map<string, any>(assertions.map((a) => [a.id, a]));
  const links: Array<PersonLink & { confidence?: unknown }> = (
    Array.isArray(research?.person_evidence) ? research.person_evidence : []
  ).filter(
    (e: any) =>
      e &&
      e.superseded_by == null &&
      typeof e.assertion_id === "string" &&
      typeof e.person_id === "string" &&
      assertionById.has(e.assertion_id) &&
      personIds.has(e.person_id),
  );

  // Denied identity ties (Decision 19), keyed as the claim rules key them:
  // record, the engine's party key, person.
  const partyKeyByRecord = new Map<string, (a: any) => string | null>();
  const partyKey = (a: any): string | null => {
    const rid = a?.record_id;
    if (typeof rid !== "string") return null;
    let keyer = partyKeyByRecord.get(rid);
    if (!keyer) partyKeyByRecord.set(rid, (keyer = recordParties(assertions, rid).partyKey));
    return keyer(a);
  };
  const deniedTies = new Set<string>();
  for (const s of Array.isArray(research?.proof_summaries) ? research.proof_summaries : []) {
    for (const c of Array.isArray(s?.claims) ? s.claims : []) {
      const idn = c?.identity;
      if (c?.polarity !== "denied" || typeof idn?.record_id !== "string" || typeof idn.person !== "string") continue;
      deniedTies.add(`${idn.record_id}\u0000${idn.party ?? ""}\u0000${idn.person}`);
    }
  }
  const deniedFor = (a: any, personId: string) =>
    deniedTies.size > 0 && deniedTies.has(`${a.record_id}\u0000${partyKey(a) ?? ""}\u0000${personId}`);
  // The related party of a two-party assertion: the record party the related
  // person is linked to through a one-party assertion on that record (narrowed
  // to `related_person_role` when one is named). With no such party, no
  // related-party denial applies.
  const deniedRelated = (a: any, personId: string): boolean => {
    if (deniedTies.size === 0) return false;
    const role = a?.structured_value?.related_person_role;
    const named = typeof role === "string" && role.trim() !== "" ? role : null;
    const own = partyKey(a);
    const parties = new Set<string>();
    for (const l of links) {
      if (l.person_id !== personId) continue;
      const x = assertionById.get(l.assertion_id);
      if (!x || x.record_id !== a.record_id || keys.twoParty(x)) continue;
      if (named !== null && x.record_role !== named) continue;
      const k = partyKey(x);
      if (k !== null && k !== own) parties.add(k);
    }
    return [...parties].some((party) => deniedTies.has(`${a.record_id}\u0000${party}\u0000${personId}`));
  };

  // ── facts ──────────────────────────────────────────────────────────────
  // persona key -> person -> strongest one-party link and whether it is denied.
  const personaLinks = new Map<string, Map<string, { strength: number; denied: boolean }>>();
  const personaKey = (a: any) => `${a.record_id}\u0000${a.record_role}`;
  for (const l of links) {
    const a = assertionById.get(l.assertion_id);
    if (isTwoParty(a.fact_type) || typeof a.record_id !== "string" || typeof a.record_role !== "string") continue;
    const key = personaKey(a);
    const byPerson = personaLinks.get(key) ?? new Map<string, { strength: number; denied: boolean }>();
    const cur = byPerson.get(l.person_id) ?? { strength: 0, denied: false };
    byPerson.set(l.person_id, {
      strength: Math.max(cur.strength, strengthOf(l.confidence)),
      denied: cur.denied || deniedFor(a, l.person_id),
    });
    personaLinks.set(key, byPerson);
  }
  const personaAssertions = new Map<string, any[]>();
  for (const a of assertions) {
    if (typeof a.record_id !== "string" || typeof a.record_role !== "string") continue;
    const key = personaKey(a);
    personaAssertions.set(key, [...(personaAssertions.get(key) ?? []), a]);
  }
  const doubtedByRecord = new Map<string, Set<string>>();
  const factRows = new Map<string, Array<{ fact: SimplifiedFact; supports: Support[] }>>();
  for (const [key, byPerson] of personaLinks) {
    const own = personaAssertions.get(key) ?? [];
    const recordId = own[0]?.record_id;
    if (!doubtedByRecord.has(recordId)) doubtedByRecord.set(recordId, doubtedPlaces(research, recordId));
    const doubted = doubtedByRecord.get(recordId)!;
    for (const [personId, link] of byPerson) {
      const hidden: HiddenReason | undefined = link.denied ? "denied" : link.strength <= 1 ? "speculative" : undefined;
      const rows = factRows.get(personId) ?? [];
      for (const a of own) {
        if (!materializesToPersonFact(a)) continue;
        const cand = factCandidate(a);
        if (cand.place !== undefined && doubted.has(placeTextKey(cand.place))) delete cand.standard_place;
        const support: Support = { assertionId: a.id, recordId, ...(hidden ? { hidden } : {}) };
        const match = agreeingFact(
          rows.map((r) => r.fact),
          cand,
        );
        const row = match && rows.find((r) => r.fact === match);
        if (row) {
          fillAbsentFields(row.fact, cand);
          row.supports.push(support);
        } else {
          const fact: SimplifiedFact = { type: cand.type };
          if (cand.date !== undefined) fact.date = cand.date;
          if (cand.place !== undefined) fact.place = cand.place;
          if (cand.standard_place !== undefined) fact.standard_place = cand.standard_place;
          if (cand.value !== undefined) fact.value = cand.value;
          rows.push({ fact, supports: [support] });
        }
      }
      factRows.set(personId, rows);
    }
  }
  const facts: ViewFact[] = [];
  for (const [personId, rows] of factRows) {
    for (const { fact, supports } of rows) {
      const hidden = rowHidden(supports);
      facts.push({
        personId,
        fact,
        evidence: evidenceOf(supports),
        ...(hidden ? { hidden } : {}),
      });
    }
  }

  // ── relationships ──────────────────────────────────────────────────────
  const keys: PartyKeys = {
    recordOf: (a) => a?.record_id,
    partyOf: (a) => (typeof a?.record_role === "string" ? a.record_role : null),
    twoParty: (a) => isTwoParty(a?.fact_type),
  };
  const linksByAssertion = new Map<string, Array<PersonLink & { confidence?: unknown }>>();
  for (const l of links) linksByAssertion.set(l.assertion_id, [...(linksByAssertion.get(l.assertion_id) ?? []), l]);

  interface Stated {
    kind: "ParentChild" | "Couple";
    a: string;
    b: string;
    support: Support;
  }
  const statedByRecord = new Map<string, Stated[]>();
  for (const a of assertions) {
    if (!(isRelationshipEstablishing(a.fact_type) || isCoupleEventFactType(a.fact_type))) continue;
    if (typeof a.record_id !== "string") continue;
    const relation = statedRelation(a);
    if (relation === null) continue;
    const onA = linksByAssertion.get(a.id) ?? [];
    if (onA.length < 2) continue;
    const ownLinks = onA.filter((l) => ownPartyLinkedTo(a, l, a.record_id, assertionById, links, keys));
    const otherLinks = onA.filter((l) => !ownLinks.includes(l));
    for (const o of ownLinks) {
      for (const r of otherLinks) {
        if (o.person_id === r.person_id) continue;
        const denied = deniedFor(a, o.person_id) || deniedRelated(a, r.person_id);
        const weakest = Math.min(strengthOf(o.confidence), strengthOf(r.confidence));
        const hidden: HiddenReason | undefined = denied ? "denied" : weakest <= 1 ? "speculative" : undefined;
        const support: Support = { assertionId: a.id, recordId: a.record_id, ...(hidden ? { hidden } : {}) };
        const list = statedByRecord.get(a.record_id) ?? [];
        if (relation === "spouse") list.push({ kind: "Couple", a: o.person_id, b: r.person_id, support });
        else if (relation === "child") list.push({ kind: "ParentChild", a: r.person_id, b: o.person_id, support });
        else list.push({ kind: "ParentChild", a: o.person_id, b: r.person_id, support });
        statedByRecord.set(a.record_id, list);
      }
    }
  }

  // A couple event each spouse carries on their own side, linked only to that
  // spouse. Every party of the record carrying a couple event counts, linked or
  // not: exactly two must, each linked to one person, and each event must name
  // the other side (`related_person_role`), or, where it names none, agree with
  // the other side's event on date and place.
  const coupleSides = new Map<string, Map<string, any[]>>();
  for (const a of assertions) {
    if (!(String(a.fact_type ?? "").toLowerCase() === "marriage" || isCoupleEventFactType(a.fact_type))) continue;
    if (typeof a.record_id !== "string" || typeof a.record_role !== "string") continue;
    const byParty = coupleSides.get(a.record_id) ?? new Map<string, any[]>();
    byParty.set(a.record_role, [...(byParty.get(a.record_role) ?? []), a]);
    coupleSides.set(a.record_id, byParty);
  }
  const sameEvent = (x: any, y: any) => {
    const dx = joinDate(x?.date);
    const px = typeof x?.place === "string" ? placeTextKey(x.place) : "";
    return dx !== null && px !== "" && dx === joinDate(y?.date) && px === (typeof y?.place === "string" ? placeTextKey(y.place) : "");
  };
  for (const [recordId, byParty] of coupleSides) {
    if (byParty.size !== 2) continue;
    const [[roleX, listX], [roleY, listY]] = [...byParty.entries()];
    const namesOther = (a: any, otherRole: string, otherList: any[]) => {
      const related = a?.structured_value?.related_person_role;
      if (typeof related === "string" && related.trim() !== "") return related === otherRole;
      return otherList.some((b) => sameEvent(a, b));
    };
    if (!listX.every((a) => namesOther(a, roleY, listY)) || !listY.every((a) => namesOther(a, roleX, listX))) continue;
    const side = (list: any[]) => {
      const persons = new Set<string>();
      const supports: Support[] = [];
      for (const a of list) {
        const onA = linksByAssertion.get(a.id) ?? [];
        if (onA.length !== 1 || !ownPartyLinkedTo(a, onA[0], recordId, assertionById, links, keys)) continue;
        const l = onA[0];
        const hidden: HiddenReason | undefined = deniedFor(a, l.person_id)
          ? "denied"
          : strengthOf(l.confidence) <= 1
            ? "speculative"
            : undefined;
        persons.add(l.person_id);
        supports.push({ assertionId: a.id, recordId, ...(hidden ? { hidden } : {}) });
      }
      return { persons, supports };
    };
    const sx = side(listX);
    const sy = side(listY);
    if (sx.persons.size !== 1 || sy.persons.size !== 1) continue;
    const [x] = [...sx.persons];
    const [y] = [...sy.persons];
    if (x === y) continue;
    const list = statedByRecord.get(recordId) ?? [];
    for (const support of bothSides(sx.supports, sy.supports)) list.push({ kind: "Couple", a: x, b: y, support });
    statedByRecord.set(recordId, list);
  }

  const relRows = new Map<string, { row: Omit<ViewRelationship, "evidence" | "hidden">; supports: Support[] }>();
  const addRow = (key: string, row: Omit<ViewRelationship, "evidence" | "hidden">, supports: Support[]) => {
    const cur = relRows.get(key);
    if (cur) {
      cur.supports.push(...supports);
      // A stated row outranks the same pair labelled implied or view-only.
      if (!row.implied && !row.viewOnly) {
        delete cur.row.implied;
        delete cur.row.viewOnly;
      }
    } else relRows.set(key, { row: { ...row }, supports: [...supports] });
  };
  const coupleKey = (x: string, y: string) => `C:${[x, y].sort().join("+")}`;
  for (const stated of statedByRecord.values()) {
    for (const s of stated) {
      if (s.kind === "Couple") {
        const [person1, person2] = [s.a, s.b].sort();
        addRow(coupleKey(s.a, s.b), { relationship: { type: "Couple", person1, person2 } }, [s.support]);
      } else {
        addRow(`P:${s.a}>${s.b}`, { relationship: { type: "ParentChild", parent: s.a, child: s.b } }, [s.support]);
      }
    }
  }
  // Implied and co-parent pairs, read within one record.
  for (const stated of statedByRecord.values()) {
    const parentsOf = new Map<string, Map<string, Support[]>>();
    const spousesOf = new Map<string, Map<string, Support[]>>();
    const put = (m: Map<string, Map<string, Support[]>>, k: string, v: string, s: Support) => {
      const inner = m.get(k) ?? new Map<string, Support[]>();
      inner.set(v, [...(inner.get(v) ?? []), s]);
      m.set(k, inner);
    };
    for (const s of stated) {
      if (s.kind === "ParentChild") put(parentsOf, s.b, s.a, s.support);
      else {
        put(spousesOf, s.a, s.b, s.support);
        put(spousesOf, s.b, s.a, s.support);
      }
    }
    for (const [child, parents] of parentsOf) {
      for (const [parent, viaParent] of parents) {
        for (const [spouse, viaSpouse] of spousesOf.get(parent) ?? []) {
          if (spouse === child || parents.has(spouse)) continue;
          addRow(
            `P:${spouse}>${child}`,
            { relationship: { type: "ParentChild", parent: spouse, child }, implied: true },
            bothSides(viaParent, viaSpouse),
          );
        }
      }
      const list = [...parents.keys()];
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const [person1, person2] = [list[i], list[j]].sort();
          if (spousesOf.get(person1)?.has(person2)) continue;
          addRow(
            coupleKey(person1, person2),
            { relationship: { type: "Couple", person1, person2 }, viewOnly: true },
            bothSides(parents.get(list[i])!, parents.get(list[j])!),
          );
        }
      }
    }
  }
  const relationships: ViewRelationship[] = [];
  for (const { row, supports } of relRows.values()) {
    const hidden = rowHidden(supports);
    relationships.push({
      ...row,
      evidence: evidenceOf(supports),
      ...(hidden ? { hidden } : {}),
    });
  }

  const wanted = opts.personIds ? new Set(opts.personIds) : null;
  const shown = (hidden: HiddenReason | undefined) => opts.includeHidden === true || hidden === undefined;
  const names = (r: ViewRelationship["relationship"]) =>
    r.type === "Couple" ? [r.person1, r.person2] : [r.parent, r.child];
  return {
    facts: facts.filter((f) => shown(f.hidden) && (wanted === null || wanted.has(f.personId))),
    relationships: relationships.filter(
      (r) => shown(r.hidden) && (wanted === null || names(r.relationship).some((p) => wanted.has(p))),
    ),
  };
}

/** The view of `research` with record `recordId`'s assertions taken out,
 *  rebuilt rather than filtered, so no value, label or verdict computed from
 *  that record survives. What `same_person` may send beside a score of that
 *  record (Decision 14). */
export function withoutRecord(
  research: any,
  tree: SimplifiedGedcomX,
  recordId: string,
  opts: EvidenceViewOptions = {},
): EvidenceView {
  const assertions = (Array.isArray(research?.assertions) ? research.assertions : []).filter(
    (a: any) => a?.record_id !== recordId,
  );
  return evidenceView({ ...research, assertions }, tree, opts);
}
