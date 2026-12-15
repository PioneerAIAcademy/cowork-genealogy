// A relationship in the researcher's `AI Research` tree, as user_tree_save writes it
// and user_tree_read reads it. Pure: no I/O. Spec: docs/specs/user-tree-tools-spec.md,
// "Relationships".
//
// A child-and-parents record holds both of a child's parents; the model sees one
// ParentChild per parent, named `<record id>.<parent's person id>`. Each parent's
// marker (`parent1Facts`/`parent2Facts`) gives its subtype, and a source is tied to
// one parent by a tag naming that parent's marker id. A couple fact FamilySearch
// does not store on a couple is a note on the couple, its fields in lines.

import type { FSChildAndParentsRelationship, FSFact } from "../types/person-read.js";
import type { FSSourceTag, UserTreeFact } from "../types/user-tree.js";
import { stdDate } from "./date-standardize.js";
import { refId } from "./user-tree.js";

const GX = "http://gedcomx.org/";

// ─── ParentChild ids ──────────────────────────────────────────────────────

/** `<record>.<parent pid>`: the record's id, a dot, the parent's person id. Ids hold no dots. */
export function parentChildId(record: string, parent: string): string {
  return `${record}.${parent}`;
}

export function parseParentChildId(id: string): { record: string; parent: string } | undefined {
  const at = id.indexOf(".");
  if (at <= 0 || at === id.length - 1) return undefined;
  return { record: id.slice(0, at), parent: id.slice(at + 1) };
}

// ─── A child-and-parents record ───────────────────────────────────────────

export type Slot = "parent1" | "parent2";

/** A record as read: its parents' slots, markers and references. */
export interface RecordLike {
  id?: string;
  child?: { resourceId?: string; resource?: string };
  parent1?: { resourceId?: string; resource?: string };
  parent2?: { resourceId?: string; resource?: string };
  parent1Facts?: FSFact[];
  parent2Facts?: FSFact[];
  sources?: Array<{ id?: string; description?: string; descriptionId?: string; tags?: FSSourceTag[] }>;
}

export function slotOf(record: RecordLike | FSChildAndParentsRelationship, pid: string): Slot | undefined {
  if (refId(record.parent1) === pid) return "parent1";
  if (refId(record.parent2) === pid) return "parent2";
  return undefined;
}

export const otherSlot = (slot: Slot): Slot => (slot === "parent1" ? "parent2" : "parent1");

/** A parent's markers in stored order, each with its id and type. */
export function markersOf(record: RecordLike | FSChildAndParentsRelationship, slot: Slot): FSFact[] {
  return (slot === "parent1" ? record.parent1Facts : record.parent2Facts) ?? [];
}

/** The model's subtypes and the marker each is written as (`subtypeToUri`). */
export const PARENT_SUBTYPES = ["Biological", "Adoptive", "Step", "Foster", "Guardian"] as const;
export type ParentSubtype = (typeof PARENT_SUBTYPES)[number];
export const BIOLOGICAL_MARKER = GX + "BiologicalParent";
export const markerType = (subtype: ParentSubtype): string => `${GX}${subtype}Parent`;

/**
 * A parent's subtype: the first of their markers, in stored order, whose type is a
 * subtype other than `BiologicalParent`; none such reads as no subtype (lead,
 * 2026-12-11). The converter (`gedcomx-convert.ts`) applies the same rule.
 */
export function subtypeMarker(markers: FSFact[]): FSFact | undefined {
  return markers.find((m) => {
    const s = subtypeOfMarker(m.type);
    return s !== undefined && s !== "Biological";
  });
}

export function subtypeOfMarker(type: string | undefined): ParentSubtype | undefined {
  if (typeof type !== "string" || !type.startsWith(GX) || !type.endsWith("Parent")) return undefined;
  const s = type.slice(GX.length, -"Parent".length);
  return (PARENT_SUBTYPES as readonly string[]).includes(s) ? (s as ParentSubtype) : undefined;
}

export function subtypeOf(record: RecordLike | FSChildAndParentsRelationship, pid: string): ParentSubtype | undefined {
  const slot = slotOf(record, pid);
  if (!slot) return undefined;
  const m = subtypeMarker(markersOf(record, slot));
  return m ? subtypeOfMarker(m.type) : undefined;
}

/** The record's marker ids, both parents'. */
export function markerIds(record: RecordLike | FSChildAndParentsRelationship): Set<string> {
  return new Set(
    [...(record.parent1Facts ?? []), ...(record.parent2Facts ?? [])].map((m) => m.id).filter((x): x is string => !!x),
  );
}

/**
 * The references on one parent's link: tagged with one of that parent's marker
 * ids, or with no tag at all. A reference whose every tag names a marker the record
 * no longer has is on no parent's link (spec, "A reference with no tag reads on
 * every parent the record holds").
 */
export function linkSources<R extends { tags?: FSSourceTag[] }>(
  record: RecordLike | FSChildAndParentsRelationship,
  pid: string,
  refs: R[] = (record.sources ?? []) as R[],
): R[] {
  const slot = slotOf(record, pid);
  if (!slot) return [];
  const mine = new Set(markersOf(record, slot).map((m) => m.id).filter((x): x is string => !!x));
  return refs.filter((r) => {
    const tags = r.tags ?? [];
    if (tags.length === 0) return true;
    return tags.some((t) => t.conclusionId !== undefined && mine.has(t.conclusionId));
  });
}

// ─── Couple facts ─────────────────────────────────────────────────────────

/** The fact types a couple stores (measured, probe-user-tree.ts:140-141); every other is a note. */
export const COUPLE_FACT_TYPES: ReadonlyMap<string, string> = new Map([
  ["Marriage", GX + "Marriage"],
  ["Divorce", GX + "Divorce"],
  ["Annulment", GX + "Annulment"],
  ["CommonLawMarriage", GX + "CommonLawMarriage"],
  ["LivedTogether", "http://familysearch.org/v1/LivedTogether"],
  ["CoupleNeverHadChildren", "http://familysearch.org/v1/CoupleNeverHadChildren"],
]);

const COUPLE_BY_LOWER = new Map([...COUPLE_FACT_TYPES.keys()].map((t) => [t.toLowerCase(), t]));

/** A stored couple type in its one spelling (`marriage` is `Marriage`); any other label as sent. */
export function canonicalCoupleType(type: string): string {
  const t = type.trim();
  return COUPLE_BY_LOWER.get(t.toLowerCase()) ?? t;
}

export function isStoredCoupleType(label: string): boolean {
  return COUPLE_FACT_TYPES.has(canonicalCoupleType(label));
}

/** A stored couple fact's type as the model writes it. */
export function coupleFactLabel(fsType: string | undefined): string {
  for (const [label, uri] of COUPLE_FACT_TYPES) if (uri === fsType) return label;
  if (typeof fsType !== "string") return "";
  return fsType.startsWith(GX) ? fsType.slice(GX.length) : fsType;
}

const NOTE_LINES: ReadonlyArray<[string, "date" | "place" | "standard_place" | "sources"]> = [
  ["Date:", "date"],
  ["Place:", "place"],
  ["Standard place:", "standard_place"],
  ["Sources:", "sources"],
];

/**
 * A couple note's text: a `Date:`, `Place:`, `Standard place:` and `Sources:` line,
 * each only when the fact has one, then the `value` (spec, "A couple fact of any
 * other type is one note on the couple"). A fact with none of them is `""`.
 */
export function coupleNoteText(f: { date?: string; place?: string; standard_place?: string; value?: string }, sourceIds: string[]): string {
  const lines: string[] = [];
  if (f.date?.trim()) lines.push(`Date: ${f.date.trim()}`);
  if (f.place?.trim()) lines.push(`Place: ${f.place.trim()}`);
  if (f.standard_place?.trim()) lines.push(`Standard place: ${f.standard_place.trim()}`);
  if (sourceIds.length > 0) lines.push(`Sources: ${sourceIds.join(", ")}`);
  if (f.value?.trim()) lines.push(f.value.trim());
  return lines.join("\n");
}

/**
 * One couple note as a fact: `type` from the subject; `date`, `place`,
 * `standard_place` and `sources` from the leading lines that name them, each once;
 * `standard_date` from the date standardizer's reading of the `Date:` line; the rest
 * of the text as `value`. A note written on the website, with no such lines, reads as
 * a fact whose `value` is its text. `sources` are the ids as written: the read keeps
 * those still attached to the couple.
 */
export function coupleNoteFact(id: string, subject: string, text: string): UserTreeFact {
  const fact: UserTreeFact = { id, type: subject.trim() };
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const seen = new Set<string>();
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i];
    const hit = NOTE_LINES.find(([label, key]) => line.startsWith(label) && !seen.has(key));
    if (!hit) break;
    seen.add(hit[1]);
    const v = line.slice(hit[0].length).trim();
    if (!v) continue;
    if (hit[1] === "sources") {
      const ids = v.split(",").map((x) => x.trim()).filter(Boolean);
      if (ids.length > 0) fact.sources = ids.map((ref) => ({ ref }));
    } else fact[hit[1]] = v;
  }
  if (fact.date) {
    const std = stdDate(fact.date);
    if (std) fact.standard_date = std;
  }
  const value = lines.slice(i).join("\n").trim();
  if (value) fact.value = value;
  return fact;
}
