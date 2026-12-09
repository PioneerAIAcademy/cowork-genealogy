// user_tree_find: find people in the researcher's own `AI Research` tree.
// Spec: docs/specs/user-tree-tools-spec.md, "user_tree_find" and "Finding and reading".

import type { Principal } from "../auth/principal.js";
import type { FSChildAndParentsRelationship, FSRelationship } from "../types/person-read.js";
import type {
  FSUserTreePerson,
  UserTreeFindInput,
  UserTreeFindResult,
  UserTreeFindRow,
  UserTreeRelative,
} from "../types/user-tree.js";
import {
  USER_TREE_BUDGET_MS,
  UserTreeTimeout,
  bulkReadTreePersons,
  familyTreeIdOf,
  findResearchTree,
  listTreePersonIds,
  normalizePersonId,
  recentlyChangedPersonIds,
  type BulkRead,
} from "../utils/user-tree.js";

/** The most rows one answer carries. */
export const USER_TREE_FIND_MAX_ROWS = 25;
/** `birthYear` matches a birth this many years either side. */
const BIRTH_YEAR_SLACK = 5;
const GX = "http://gedcomx.org/";

export const userTreeFindSchema = {
  name: "user_tree_find",
  description:
    "Find people in the researcher's own tree: what this and earlier conversations " +
    "saved. It is not FamilySearch's Family Tree. Call it before researching anyone, " +
    "because an earlier conversation may already hold the person, their family and " +
    "notes on what was tried. With no arguments it returns the people changed most " +
    "recently. Returns up to 25 rows [{id, name, gender, birth, death, " +
    "familyTreeId, parents, spouses}] and `truncated`. An empty answer with " +
    "`treeExists: false` means nothing has been saved yet. Writes nothing.",
  inputSchema: {
    type: "object" as const,
    properties: {
      name: {
        type: "string",
        description: "Given name, surname or both; matched on any of the person's names.",
      },
      familyTreeId: {
        type: "string",
        description: "The Family Tree person a saved person was copied from or matches.",
      },
      birthYear: {
        type: "number",
        description: "Matches a birth within 5 years.",
      },
      place: {
        type: "string",
        description: "Matches the place of any fact.",
      },
    },
  },
};

interface Criteria {
  nameTokens?: string[];
  familyTreeId?: string;
  birthYear?: number;
  place?: string;
}

function parseInput(input: UserTreeFindInput): Criteria {
  const text = (field: keyof UserTreeFindInput): string | undefined => {
    const v = input[field];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") throw new Error(`user_tree_find: ${field} must be a string.`);
    const t = v.trim();
    return t === "" ? undefined : t;
  };
  const out: Criteria = {};
  const name = text("name");
  if (name) out.nameTokens = fold(name).split(/\s+/).filter(Boolean);
  const ft = text("familyTreeId");
  if (ft) out.familyTreeId = normalizePersonId(ft);
  const place = text("place");
  if (place) out.place = fold(place);
  if (input.birthYear !== undefined && input.birthYear !== null) {
    const y = input.birthYear;
    if (typeof y !== "number" || !Number.isInteger(y)) {
      throw new Error("user_tree_find: birthYear must be a whole year, such as 1850.");
    }
    out.birthYear = y;
  }
  return out;
}

const hasCriteria = (c: Criteria) =>
  c.nameTokens !== undefined || c.familyTreeId !== undefined || c.birthYear !== undefined || c.place !== undefined;

/** Lower case, accents off, so "José" finds "jose". */
function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

export async function userTreeFindTool(input: UserTreeFindInput, principal: Principal): Promise<UserTreeFindResult> {
  const deadline = Date.now() + USER_TREE_BUDGET_MS;
  const criteria = parseInput(input ?? {});
  const tree = await findResearchTree(principal, deadline);
  if (!tree) return { rows: [], truncated: false, treeExists: false };

  const listed = await listTreePersonIds(principal, tree.treeId, deadline);
  const inTree = new Set(listed);
  let ids: string[];
  let truncated = false;
  if (hasCriteria(criteria)) {
    ids = listed;
  } else {
    const recent = await recentlyChangedPersonIds(principal, tree.treeId, USER_TREE_FIND_MAX_ROWS, deadline).catch(
      (e: unknown) => {
        if (e instanceof UserTreeTimeout) return { ids: [] as string[], complete: false };
        throw e;
      },
    );
    ids = recent.ids.filter((id) => inTree.has(id));
    truncated = !recent.complete;
  }

  const read = await bulkReadTreePersons(principal, tree.treeId, ids, deadline);
  if (!read.complete) truncated = true;
  const names = new Map(read.persons.map((p) => [p.id ?? "", displayName(p)]));
  const byId = new Map(read.persons.map((p) => [p.id ?? "", p]));
  const matched = ids
    .map((id) => byId.get(id))
    .filter((p): p is FSUserTreePerson => p !== undefined && matches(p, criteria));
  if (matched.length > USER_TREE_FIND_MAX_ROWS) truncated = true;
  const rows = matched.slice(0, USER_TREE_FIND_MAX_ROWS).map((p) => toRow(p, read, names));
  return { rows, truncated, treeExists: true };
}

// ─── Matching ─────────────────────────────────────────────────────────────

function matches(p: FSUserTreePerson, c: Criteria): boolean {
  if (c.familyTreeId !== undefined) {
    const linked = (p["tree-person-references"] ?? []).some(
      (r) => typeof r.treePerson?.resourceId === "string" && normalizePersonId(r.treePerson.resourceId) === c.familyTreeId,
    );
    if (!linked) return false;
  }
  if (c.nameTokens !== undefined) {
    const texts = nameTexts(p).map(fold);
    if (!texts.some((t) => c.nameTokens!.every((tok) => t.includes(tok)))) return false;
  }
  if (c.birthYear !== undefined) {
    const y = birthYear(p);
    if (y === undefined || Math.abs(y - c.birthYear) > BIRTH_YEAR_SLACK) return false;
  }
  if (c.place !== undefined) {
    const places = (p.facts ?? []).flatMap((f) => [f.place?.original, ...(f.place?.normalized ?? []).map((n) => n.value)]);
    if (!places.some((pl) => typeof pl === "string" && fold(pl).includes(c.place!))) return false;
  }
  return true;
}

/** Every name the person carries, each as one text: its full form and its parts. */
function nameTexts(p: FSUserTreePerson): string[] {
  const out: string[] = [];
  for (const n of p.names ?? []) {
    for (const form of n.nameForms ?? []) {
      const parts = (form.parts ?? []).map((part) => part.value ?? "").join(" ");
      out.push(`${form.fullText ?? ""} ${parts}`);
    }
  }
  return out;
}

function yearOf(date: { original?: string; formal?: string } | undefined): number | undefined {
  const formal = date?.formal?.match(/[+-](\d{4})/);
  if (formal) return Number(formal[1]);
  const original = date?.original?.match(/\b(\d{3,4})\b/);
  return original ? Number(original[1]) : undefined;
}

function birthYear(p: FSUserTreePerson): number | undefined {
  const birth = (p.facts ?? []).find((f) => f.type === `${GX}Birth`);
  return yearOf(birth?.date) ?? yearOf({ original: p.display?.birthDate });
}

// ─── Rows ─────────────────────────────────────────────────────────────────

function displayName(p: FSUserTreePerson): string {
  if (p.display?.name) return p.display.name;
  const preferred = (p.names ?? []).find((n) => n.preferred) ?? p.names?.[0];
  const form = preferred?.nameForms?.[0];
  return (form?.fullText ?? (form?.parts ?? []).map((part) => part.value ?? "").join(" ")).trim();
}

function vital(p: FSUserTreePerson, type: "Birth" | "Death"): string | undefined {
  const fact = (p.facts ?? []).find((f) => f.type === `${GX}${type}`);
  const date = fact?.date?.original ?? (type === "Birth" ? p.display?.birthDate : p.display?.deathDate);
  const place = fact?.place?.original ?? (type === "Birth" ? p.display?.birthPlace : p.display?.deathPlace);
  const text = [date, place].filter((s): s is string => typeof s === "string" && s.trim() !== "").join(", ");
  return text === "" ? undefined : text;
}

const refId = (r: { resourceId?: string; resource?: string } | undefined): string | undefined =>
  r?.resourceId ?? (typeof r?.resource === "string" ? r.resource.replace(/^#/, "").split("/").pop() : undefined);

function relative(id: string, names: Map<string, string>): UserTreeRelative {
  const name = names.get(id);
  return name ? { id, name } : { id };
}

function parentsOf(id: string, caprs: FSChildAndParentsRelationship[]): string[] {
  const out = new Set<string>();
  for (const c of caprs) {
    if (refId(c.child) !== id) continue;
    for (const p of [refId(c.parent1), refId(c.parent2)]) if (p) out.add(p);
  }
  return [...out];
}

function spousesOf(id: string, rels: FSRelationship[]): string[] {
  const out = new Set<string>();
  for (const r of rels) {
    if (!String(r.type ?? "").endsWith("Couple")) continue;
    const a = refId(r.person1);
    const b = refId(r.person2);
    if (a === id && b) out.add(b);
    if (b === id && a) out.add(a);
  }
  return [...out];
}

function toRow(p: FSUserTreePerson, read: BulkRead, names: Map<string, string>): UserTreeFindRow {
  const id = p.id ?? "";
  const gender = p.display?.gender ?? (p.gender?.type ? p.gender.type.replace(GX, "") : "Unknown");
  const birth = vital(p, "Birth");
  const death = vital(p, "Death");
  const familyTreeId = familyTreeIdOf(p);
  return {
    id,
    name: displayName(p),
    gender,
    ...(birth ? { birth } : {}),
    ...(death ? { death } : {}),
    ...(familyTreeId ? { familyTreeId } : {}),
    parents: parentsOf(id, read.childAndParentsRelationships).map((r) => relative(r, names)),
    spouses: spousesOf(id, read.relationships).map((r) => relative(r, names)),
  };
}
