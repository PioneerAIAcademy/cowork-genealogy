/**
 * Test-fixture mode for the tools that read Family Tree people: `person_read`,
 * `person_ancestors`, and every other caller of `readPerson` but `user_tree_read`,
 * which reads the run's own user tree live (`readPerson`'s `liveOnly`). When the local
 * config carries `treeFixture` (written only by the lite e2e runner, into a
 * per-run settings folder), those tools answer from that tree and never reach
 * Family Tree. A bearer principal never honours it.
 *
 * docs/specs/person-read-tool-spec.md and person-ancestors-tool-spec.md,
 * "Test-fixture mode"; docs/specs/e2e-test-spec.md §17.3.
 */

import type { Principal } from "../auth/principal.js";
import { getTreeFixtureSetting } from "../auth/config.js";
import { RoutineAnswer } from "../tool-result.js";
import { dropDanglingEdges, describeDroppedEdges } from "./tree-graph.js";
import type {
  PersonReadResult,
  TreePerson,
  TreeRelationship,
  TreeSource,
  TreeSourceRef,
} from "../types/person-read.js";
import type {
  AncestorPerson,
  PersonAncestorsInput,
  PersonAncestorsResult,
} from "../types/person-ancestors.js";
import type { SimplifiedRelationship } from "../types/gedcomx.js";

export interface FixtureTree {
  persons: TreePerson[];
  relationships: TreeRelationship[];
  sources: TreeSource[];
}

export const TREE_FIXTURE_MALFORMED =
  "The \"treeFixture\" setting in ~/.familysearch-mcp/config.json is not a tree";

/** The tree `principal`'s config names, or null when it names none. */
export async function loadTreeFixture(principal: Principal): Promise<FixtureTree | null> {
  const raw = await getTreeFixtureSetting(principal);
  return raw === undefined ? null : parseTreeFixture(raw);
}

/** The setting as a tree; throws when it cannot be one. Copies, so a caller may mutate. */
export function parseTreeFixture(raw: unknown): FixtureTree {
  const fail = (why: string): never => {
    throw new Error(`${TREE_FIXTURE_MALFORMED}: ${why}. The lite e2e runner writes it; remove it.`);
  };
  if (!isObject(raw)) fail("it is not an object");
  const tree = structuredClone(raw) as Record<string, unknown>;
  if (!Array.isArray(tree.persons)) fail("it has no persons list");
  const persons = (tree.persons as unknown[]).map((p, i) => {
    if (!isObject(p) || typeof p.id !== "string" || p.id.trim() === "") {
      return fail(`person ${i} has no id`);
    }
    return {
      ...p,
      names: Array.isArray(p.names) ? p.names : [],
      gender: typeof p.gender === "string" ? p.gender : "Unknown",
    } as unknown as TreePerson;
  });
  const relationships = (Array.isArray(tree.relationships) ? tree.relationships : []).filter(
    (r): r is TreeRelationship => isObject(r) && (r.type === "ParentChild" || r.type === "Couple"),
  );
  const sources = (Array.isArray(tree.sources) ? tree.sources : []).filter(
    (s): s is TreeSource => isObject(s) && typeof s.id === "string",
  );
  return { persons, relationships, sources };
}

/** Not found, in the words of a live 404. */
function notFound(pid: string): RoutineAnswer {
  return new RoutineAnswer(`Person ${pid} not found in the FamilySearch Family Tree.`);
}

/** `readPerson`'s outcome, with no memories and no skipped relatives. */
export interface FixtureReadOutcome {
  result: PersonReadResult;
  resolvedId: string;
  memoryKinds: Record<string, never>;
  relativeSourcesSkipped: string[];
}

/**
 * `readPerson`'s answer from the fixture: the person asked for first, then its parents,
 * spouses, children and siblings, every relationship among them, and the sources
 * they cite. A source nothing in the tree cites is the tree's own subject's, its first
 * person: starting trees keep the subject's attached sources uncited. A fact's refs
 * move onto the person or relationship holding it, the only refs `person_read`'s trim
 * reads.
 */
export function fixturePersonRead(tree: FixtureTree, pid: string): FixtureReadOutcome {
  const byId = new Map(tree.persons.map((p) => [p.id, p]));
  if (!byId.has(pid)) throw notFound(pid);

  const parents = new Set<string>();
  const children = new Set<string>();
  const spouses = new Set<string>();
  for (const r of tree.relationships) {
    if (r.type === "ParentChild") {
      if (r.child === pid && r.parent) parents.add(r.parent);
      if (r.parent === pid && r.child) children.add(r.child);
    } else if (r.person1 === pid && r.person2) {
      spouses.add(r.person2);
    } else if (r.person2 === pid && r.person1) {
      spouses.add(r.person1);
    }
  }
  const siblings = new Set<string>();
  for (const r of tree.relationships) {
    if (r.type === "ParentChild" && r.parent && r.child && parents.has(r.parent) && r.child !== pid) {
      siblings.add(r.child);
    }
  }
  const keptIds = [...new Set([pid, ...parents, ...spouses, ...children, ...siblings])].filter((id) =>
    byId.has(id),
  );
  const kept = new Set(keptIds);

  const cited = new Set<string>();
  for (const holder of [...tree.persons, ...tree.relationships]) {
    for (const ref of refsOf(holder)) cited.add(ref.ref);
    for (const fact of holder.facts ?? []) {
      for (const ref of refsOf(fact)) cited.add(ref.ref);
    }
  }
  const sourceIds = new Set(tree.sources.map((s) => s.id));

  const persons = keptIds.map((id) => liftFactRefs({ ...(byId.get(id) as TreePerson) }));
  if (pid === tree.persons[0].id) {
    const uncited = tree.sources.filter((s) => !cited.has(s.id)).map((s) => ({ ref: s.id }));
    if (uncited.length > 0) persons[0].sources = mergeRefs(persons[0].sources, uncited);
  }

  const relationships = tree.relationships
    .filter((r) => {
      const ends = [r.parent, r.child, r.person1, r.person2].filter((e): e is string => !!e);
      return ends.length === 2 && ends.every((e) => kept.has(e));
    })
    .map((r) => {
      const { id: _id, ...rest } = r as TreeRelationship & { id?: string };
      return liftFactRefs(rest);
    });

  const pointedAt = new Set<string>();
  for (const holder of [...persons, ...relationships]) {
    if (!holder.sources) continue;
    holder.sources = holder.sources.filter((s) => sourceIds.has(s.ref));
    if (holder.sources.length === 0) delete holder.sources;
    for (const s of holder.sources ?? []) pointedAt.add(s.ref);
  }
  const result: PersonReadResult = {
    persons,
    relationships,
    sources: tree.sources.filter((s) => pointedAt.has(s.id)),
  };
  return { result, resolvedId: pid, memoryKinds: {}, relativeSourcesSkipped: [] };
}

/**
 * `person_ancestors`' answer from the fixture, in the live shape: an Ahnentafel walk
 * up ParentChild edges (`"1"` the root, father `2n`, mother `2n + 1`), `generations`
 * above the root. `"1-S"` is the root's first Couple partner, or the partner `spouse`
 * names, whose own line is then walked with the `-S` suffix; a `spouse` who is not a
 * partner gets no `"1-S"`. `descendants` adds nothing here.
 */
export function fixtureAncestors(
  tree: FixtureTree,
  pid: string,
  input: PersonAncestorsInput,
  generations: number,
): PersonAncestorsResult {
  const byId = new Map(tree.persons.map((p) => [p.id, p]));
  if (!byId.has(pid)) throw notFound(pid);

  const numbers = new Map<string, string>();
  const walkUp = (root: string, suffix: string): void => {
    let level: Array<[string, number]> = [[root, 1]];
    for (let g = 0; g < generations && level.length > 0; g++) {
      const next: Array<[string, number]> = [];
      for (const [id, n] of level) {
        const [father, mother] = parentSlots(tree, byId, id);
        for (const [parent, slot] of [[father, 2 * n], [mother, 2 * n + 1]] as const) {
          if (parent === undefined || numbers.has(parent)) continue;
          numbers.set(parent, `${slot}${suffix}`);
          next.push([parent, slot]);
        }
      }
      level = next;
    }
  };
  numbers.set(pid, "1");
  walkUp(pid, "");

  const partners = tree.relationships
    .filter((r) => r.type === "Couple" && (r.person1 === pid || r.person2 === pid))
    .map((r) => (r.person1 === pid ? r.person2 : r.person1))
    .filter((id): id is string => typeof id === "string" && byId.has(id));
  const asked = typeof input.spouse === "string" ? input.spouse.trim() : "";
  const spouseId =
    asked === "" || asked === "UNKNOWN" ? partners[0] : partners.find((id) => id === asked);
  if (spouseId !== undefined && !numbers.has(spouseId)) {
    numbers.set(spouseId, "1-S");
    if (asked !== "") walkUp(spouseId, "-S");
  }

  const persons: AncestorPerson[] = [...numbers].map(([id, ascendancyNumber]) => {
    const p = byId.get(id) as TreePerson;
    const person: AncestorPerson = {
      id: p.id,
      gender: p.gender,
      names: p.names.map(({ id: _id, ...name }) => name),
      ascendancyNumber,
    };
    if (p.ark !== undefined) person.ark = p.ark;
    if (input.personDetails === true && p.facts && p.facts.length > 0) {
      person.facts = p.facts.map((f) => {
        const { id: _id, sources: _sources, ...fact } = f as typeof f & { sources?: unknown };
        return fact;
      });
    }
    return person;
  });

  const result: PersonAncestorsResult = { persons };
  if (input.marriageDetails === true) {
    const couples: SimplifiedRelationship[] = tree.relationships
      .filter((r) => r.type === "Couple")
      .map((r) => {
        const { id: _id, sources: _sources, ...rest } = r as TreeRelationship & { id?: string };
        return rest as SimplifiedRelationship;
      });
    const kept = dropDanglingEdges(couples, new Set(numbers.keys()));
    result.relationships = kept;
    const note = describeDroppedEdges(couples, kept);
    if (note) result.notes = [note];
  }
  return result;
}

/**
 * The father and the mother FamilySearch would number: a male and a female parent, a
 * biological edge (or one with no subtype) before a step, adoptive or other one, and a
 * parent of unknown gender in a slot left free. A second parent of known gender never
 * takes the other gender's slot.
 */
function parentSlots(
  tree: FixtureTree,
  byId: Map<string, TreePerson>,
  child: string,
): [string | undefined, string | undefined] {
  const rank = (r: TreeRelationship): number =>
    r.subtype === undefined || r.subtype === "Biological" ? 0 : 1;
  const parents = tree.relationships
    .filter((r) => r.type === "ParentChild" && r.child === child && r.parent && byId.has(r.parent))
    .sort((a, b) => rank(a) - rank(b))
    .map((r) => r.parent as string);
  const genderOf = (id: string): string | undefined => byId.get(id)?.gender;
  let father = parents.find((id) => genderOf(id) === "Male");
  let mother = parents.find((id) => genderOf(id) === "Female");
  for (const id of parents) {
    if (genderOf(id) === "Male" || genderOf(id) === "Female" || id === father || id === mother) continue;
    if (father === undefined) father = id;
    else if (mother === undefined) mother = id;
  }
  return [father, mother];
}

type RefHolder = { sources?: TreeSourceRef[]; facts?: object[] };

function refsOf(holder: object): TreeSourceRef[] {
  const sources = (holder as { sources?: unknown }).sources;
  return Array.isArray(sources)
    ? sources.filter((s): s is TreeSourceRef => isObject(s) && typeof s.ref === "string")
    : [];
}

function liftFactRefs<T extends RefHolder>(holder: T): T {
  if (!holder.facts) return holder;
  let lifted: TreeSourceRef[] = [];
  holder.facts = holder.facts.map((f) => {
    const refs = refsOf(f);
    if (refs.length === 0) return f;
    lifted = lifted.concat(refs);
    const { sources: _sources, ...rest } = f as { sources?: unknown };
    return rest;
  });
  if (lifted.length > 0) holder.sources = mergeRefs(holder.sources, lifted);
  return holder;
}

function mergeRefs(existing: TreeSourceRef[] | undefined, more: TreeSourceRef[]): TreeSourceRef[] {
  const out = [...(existing ?? [])];
  const seen = new Set(out.map((s) => s.ref));
  for (const ref of more) {
    if (seen.has(ref.ref)) continue;
    seen.add(ref.ref);
    out.push(ref);
  }
  return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
