// user_tree_copy: copy people from FamilySearch's Family Tree into the researcher's
// own `AI Research` tree. Spec: docs/specs/user-tree-tools-spec.md, "user_tree_copy",
// "Where research starts" and "Copying and merging".
//
// A copy holds the researcher's lock for the whole call, as a save does. Every Family
// Tree person asked for is read with `readPerson` first, all the reads sharing the
// call's deadline and finished before the tree is selected; then one bulk read of the
// whole tree finds who is already copied (the one place a copy selects a tree), and
// the save's own pipeline in copy mode (`saveCopy`) creates the rest, links each to
// their Family Tree person, and adds the relationships Family Tree records among the
// people now in the tree. A refusal throws with nothing sent; once anything is sent the
// tool answers.

import type { Principal } from "../auth/principal.js";
import { RoutineAnswer } from "../tool-result.js";
import type { FSFact, TreeFact, TreePerson } from "../types/person-read.js";
import type {
  FSUserTreePerson,
  UserTreeCopyInput,
  UserTreeCopyResult,
  UserTreeCopyRow,
  UserTreeSaveFact,
  UserTreeSaveName,
  UserTreeSavePerson,
  UserTreeSaveProblem,
} from "../types/user-tree.js";
import { withSessionLock } from "../utils/session-tree.js";
import { PARENT_SUBTYPES, type ParentSubtype } from "../utils/user-tree-relationships.js";
import { alternateLabel, treeIdOf, vitalKind, type VitalKind } from "../utils/user-tree-write.js";
import {
  AI_RESEARCH_TREE_LABEL,
  FS_MEDIA,
  USER_TREE_BUDGET_MS,
  UserTreeTimeout,
  findResearchGroup,
  normalizePersonId,
  treeGet,
  treePeople,
} from "../utils/user-tree.js";
import { readPerson, type PersonReadOutcome } from "./person-read.js";
import { GENDERS, saveCopy, type CopyEnd, type CopyPlan, type CopyRelationship } from "./user-tree-save.js";

/** "Required, 1 to 5 Family Tree person ids." */
export const USER_TREE_COPY_MAX_PERSONS = 5;

/** Listed people the bulk read left out are read by id, at most this many at a time. */
const LEFT_OUT_READS = 8;

export const userTreeCopySchema = {
  name: "user_tree_copy",
  description:
    "Copy people from FamilySearch's Family Tree into the researcher's own tree: the " +
    "person and the relatives your research relies on. Each copy keeps the Family " +
    "Tree person's id, names, sex and birth, christening, death and burial facts, " +
    "plus the Family Tree relationships among the people copied or already in the " +
    "tree. A living person is copied too, and stays hidden from everyone but the " +
    "researcher. Someone already copied is left unchanged. Returns [{familyTreeId, id, " +
    "created}], and `treeCreated` with what to tell the researcher when this call " +
    "made the tree.",
  inputSchema: {
    type: "object" as const,
    properties: {
      familyTreeIds: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: USER_TREE_COPY_MAX_PERSONS,
        description: "Required, 1 to 5 Family Tree person ids.",
      },
    },
    required: ["familyTreeIds"],
  },
};

function refuse(message: string): never {
  throw new RoutineAnswer(`user_tree_copy: ${message} Nothing was sent.`);
}

function parseInput(input: UserTreeCopyInput): string[] {
  if (typeof input !== "object" || input === null || Array.isArray(input)) refuse("the input must be an object.");
  for (const k of Object.keys(input)) {
    if (k !== "familyTreeIds") refuse(`\`${k}\`: this tool does not take it. It takes \`familyTreeIds\`.`);
  }
  const raw = input.familyTreeIds;
  if (!Array.isArray(raw) || raw.length === 0) {
    refuse(`\`familyTreeIds\` is required: 1 to ${USER_TREE_COPY_MAX_PERSONS} Family Tree person ids.`);
  }
  if (raw.length > USER_TREE_COPY_MAX_PERSONS) {
    refuse(`at most ${USER_TREE_COPY_MAX_PERSONS} people a call, and this call has ${raw.length}. Split it into several copies.`);
  }
  const ids = raw.map((v, i) => {
    if (typeof v !== "string" || v.trim() === "") refuse(`familyTreeIds[${i}] must be a Family Tree person id.`);
    return normalizePersonId(v);
  });
  return [...new Set(ids)];
}

/** One id asked for, as Family Tree answered it. */
interface Read {
  asked: string;
  /** The id Family Tree resolved it to: a merged person's survivor. */
  id: string;
  out: PersonReadOutcome;
  subject: TreePerson;
  /** The subject's FamilySearch body: absent for a person Family Tree did not show, and under a tree fixture. */
  raw?: FSUserTreePerson;
}

/** A person `readPerson` returns with no name and no facts: one Family Tree does not show this researcher (a 204), or one with nothing recorded. */
function shownNothing(p: TreePerson): boolean {
  return p.names.every((n) => !n.given?.trim() && !n.surname?.trim()) && !(p.facts ?? []).length;
}

/** Every id asked for, read from Family Tree, each read on the call's one deadline. */
async function readAll(ids: string[], deadline: number, principal: Principal): Promise<Read[]> {
  const settled = await Promise.allSettled(
    ids.map((id) => readPerson(id, { deadline, relativeSources: false, memories: false }, principal)),
  );
  const routine = settled.flatMap((s) => (s.status === "rejected" && s.reason instanceof RoutineAnswer ? [s.reason.message] : []));
  if (routine.length > 0) refuse(routine.join(" "));
  const failed = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
  if (failed) throw failed.reason;
  return settled.map((s, i) => {
    const out = (s as PromiseFulfilledResult<PersonReadOutcome>).value;
    const id = normalizePersonId(out.resolvedId);
    const raw = out.raw?.persons?.find((p) => p.id === out.resolvedId) as FSUserTreePerson | undefined;
    return { asked: ids[i], id, out, subject: out.result.persons[0], ...(raw ? { raw } : {}) };
  });
}

/** A copied fact's place: Family Tree's standardized one (`description`) with its text, no lookup. */
function placeOf(f: TreeFact, raw: FSFact | undefined): { original: string; description?: string } | undefined {
  const original = raw?.place?.original ?? f.place ?? f.standard_place;
  if (!original) return undefined;
  return { original, ...(raw?.place?.description ? { description: raw.place.description } : {}) };
}

/**
 * A new person's entry: their names, preferred first; their sex; and their Birth,
 * Christening, Death and Burial, one of each (the one Family Tree marks primary, else
 * the first), any further one of a kind as its alternate. Each fact carries its date
 * and place, and no value: a vital's value is its reason, which is not copied.
 */
function personEntry(r: Read, places: CopyPlan["places"]): UserTreeSavePerson {
  const s = r.subject;
  const rawFacts = new Map((r.raw?.facts ?? []).filter((f) => f.id).map((f) => [f.id!, f as FSFact]));
  const names: UserTreeSaveName[] = [...s.names]
    .sort((a, b) => Number(b.preferred === true) - Number(a.preferred === true))
    .map((n, i) => ({
      given: n.given ?? "",
      surname: n.surname ?? "",
      ...(n.prefix ? { prefix: n.prefix } : {}),
      ...(n.suffix ? { suffix: n.suffix } : {}),
      ...(n.type ? { type: n.type } : {}),
      ...(i === 0 ? { preferred: true } : {}),
    }));
  const vitals = (s.facts ?? [])
    .filter((f) => vitalKind(f.type) !== undefined)
    .sort((a, b) => Number(b.primary === true) - Number(a.primary === true));
  const seen = new Set<VitalKind>();
  const facts: UserTreeSaveFact[] = vitals.map((f) => {
    const kind = vitalKind(f.type)!;
    const fact: UserTreeSaveFact = { type: seen.has(kind) ? alternateLabel(kind) : kind };
    seen.add(kind);
    const date = f.date ?? f.standard_date;
    if (date) fact.date = date;
    const place = placeOf(f, f.id ? rawFacts.get(f.id) : undefined);
    if (place) {
      fact.place = place.original;
      places.set(fact, place);
    }
    return fact;
  });
  const gender = (GENDERS as readonly string[]).includes(s.gender) ? (s.gender as UserTreeSavePerson["gender"]) : "Unknown";
  return { key: r.id, gender, names, facts };
}

/**
 * The relationships Family Tree records among the people now in the tree, from each
 * read: both ends copied or already linked, at least one copied by this call (someone
 * already copied is left unchanged), each once. A couple carries every fact Family
 * Tree holds on it, its own `value` kept and its reason not; a parent's link its subtype.
 */
function relationshipsOf(
  reads: Read[],
  end: (ft: string) => CopyEnd | undefined,
  isNew: (ft: string) => boolean,
  places: CopyPlan["places"],
): CopyRelationship[] {
  const out: CopyRelationship[] = [];
  const seen = new Set<string>();
  for (const r of reads) {
    const rawFacts = new Map(
      (r.out.raw?.relationships ?? []).flatMap((x) => x.facts ?? []).filter((f) => f.id).map((f) => [f.id!, f as FSFact]),
    );
    for (const rel of r.out.result.relationships) {
      const [x, y] = rel.type === "ParentChild" ? [rel.parent, rel.child] : [rel.person1, rel.person2];
      if (!x || !y) continue;
      const [a, b] = [normalizePersonId(x), normalizePersonId(y)];
      const [ea, eb] = [end(a), end(b)];
      if (!ea || !eb || !(isNew(a) || isNew(b))) continue;
      const key = rel.type === "ParentChild" ? `P:${a}|${b}` : `C:${[a, b].sort().join("|")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (rel.type === "ParentChild") {
        const subtype = (PARENT_SUBTYPES as readonly string[]).includes(rel.subtype ?? "") && rel.subtype !== "Biological"
          ? (rel.subtype as ParentSubtype)
          : undefined;
        out.push({ type: "ParentChild", parent: ea, child: eb, ...(subtype ? { subtype } : {}) });
        continue;
      }
      const facts = (rel.facts ?? []).map((f) => {
        const fact: UserTreeSaveFact = { type: f.type };
        const date = f.date ?? f.standard_date;
        if (date) fact.date = date;
        if (f.value) fact.value = f.value;
        const place = placeOf(f, f.id ? rawFacts.get(f.id) : undefined);
        if (place) {
          fact.place = place.original;
          places.set(fact, place);
        }
        return fact;
      });
      out.push({ type: "Couple", person1: ea, person2: eb, facts });
    }
  }
  return out;
}

export async function userTreeCopyTool(input: UserTreeCopyInput, principal: Principal): Promise<UserTreeCopyResult> {
  const deadline = Date.now() + USER_TREE_BUDGET_MS;
  const ids = parseInput(input ?? {});

  return withSessionLock(principal, async () => {
    const reads = await readAll(ids, deadline, principal);
    const group = await findResearchGroup(principal, deadline);
    // Rule 3: a Family Tree id is the only id a copy takes, and a Family Tree
    // person's read names no tree.
    const inTrees = reads.flatMap((r) => {
      const tree = treeIdOf(r.raw);
      if (!tree) return [];
      return tree === group?.treeId
        ? [`${r.asked} is already in ${AI_RESEARCH_TREE_LABEL}: read them with user_tree_read`]
        : [`${r.asked} is a person in another FamilySearch tree (${tree}), not Family Tree`];
    });
    if (inTrees.length > 0) refuse(`${inTrees.join("; ")}. user_tree_copy copies Family Tree people.`);

    // Who is already copied: the bulk read behind user_tree_find's `familyTreeId`,
    // once, inside the lock and before the first write. It answers only for the
    // selected tree, so it selects the AI Research tree (`lockHeld`: this call holds
    // the lock). One it cannot finish would let a copy make someone twice.
    const linked = new Map<string, string>();
    if (group?.treeId) {
      const people = await treePeople(principal, group.treeId, deadline, { lockHeld: true });
      const bulk = await people.read();
      const got = new Set(bulk.persons.map((p) => p.id));
      const people_ = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
      if (!bulk.complete) {
        throw new Error(
          `user_tree_copy: the call's time ran out before the bulk read of ${AI_RESEARCH_TREE_LABEL} read the ` +
            `${people_(people.ids.length)} it lists, so who is already copied is not known. Nothing was sent. Try again.`,
        );
      }
      // A listed person the bulk read left out is read by id, a few at a time. Only a
      // 404 or a 410 says they are gone (removed); with any other answer, a 204 among
      // them, the copy cannot tell whether they are someone already copied, and stops.
      // No new read starts once one has failed or the copy knows it will stop.
      const left = people.ids.filter((x) => !got.has(x));
      let unsure: { id: string; status: number } | undefined;
      let failed: { error: unknown } | undefined;
      let next = 0;
      const reader = async (): Promise<void> => {
        while (!unsure && !failed && next < left.length) {
          const id = left[next++];
          try {
            const res = await treeGet(principal, `/platform/tree/persons/${encodeURIComponent(id)}`, FS_MEDIA, deadline);
            await res.text().catch(() => "");
            if (res.status !== 404 && res.status !== 410) unsure ??= { id, status: res.status };
          } catch (error) {
            failed ??= { error };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(LEFT_OUT_READS, left.length) }, reader));
      if (failed) {
        if (!(failed.error instanceof UserTreeTimeout)) throw failed.error;
        throw new Error(
          `user_tree_copy: the call's time ran out reading by id the ${people_(left.length)} ${AI_RESEARCH_TREE_LABEL} ` +
            "lists and its bulk read left out, so who is already copied is not known. Nothing was sent. Try again.",
        );
      }
      if (unsure) {
        throw new Error(
          `user_tree_copy: the bulk read of ${AI_RESEARCH_TREE_LABEL} left out ${unsure.id}, and a read of them by id ` +
            `did not say they are gone (FamilySearch answered ${unsure.status}), so who is already copied is not known. ` +
            "Nothing was sent. Try again.",
        );
      }
      for (const p of bulk.persons) {
        for (const ref of p["tree-person-references"] ?? []) {
          const ft = ref.treePerson?.resourceId;
          if (p.id && typeof ft === "string" && ft !== "" && !linked.has(normalizePersonId(ft))) linked.set(normalizePersonId(ft), p.id);
        }
      }
    }

    // One person per id Family Tree resolved to: a merged id and its survivor are one.
    // Someone already copied is found by the id Family Tree resolves to, or by the id
    // asked, which a person copied before Family Tree merged it is still linked to.
    const first = new Map<string, Read>();
    for (const r of reads) if (!first.has(r.id)) first.set(r.id, r);
    const unique = [...first.values()];
    const copiedAs = new Map<string, Copied>();
    for (const r of reads) {
      const link = linked.has(r.id) ? r.id : linked.has(r.asked) ? r.asked : undefined;
      if (link && !copiedAs.has(r.id)) copiedAs.set(r.id, { pid: linked.get(link)!, link });
    }
    const places: CopyPlan["places"] = new Map();
    const fresh = unique.filter((r) => !copiedAs.has(r.id) && !shownNothing(r.subject));
    const newIds = new Set(fresh.map((r) => r.id));
    const persons = fresh.map((r) => ({ entry: personEntry(r, places), familyTreeId: r.id, living: r.subject.living === true }));
    const savedId = (ft: string): string | undefined => copiedAs.get(ft)?.pid ?? linked.get(ft);
    const end = (ft: string): CopyEnd | undefined => (newIds.has(ft) ? { key: ft } : savedId(ft) ? { id: savedId(ft)! } : undefined);
    const relationships = relationshipsOf(unique, end, (ft) => newIds.has(ft), places);

    const saved = persons.length > 0 ? await saveCopy(principal, { persons, relationships, places, group }, deadline) : undefined;
    return answer(reads, first, linked, copiedAs, saved);
  }, { waitUntil: deadline });
}

/** A person already copied: their saved id, and the Family Tree id their link names. */
interface Copied {
  pid: string;
  link: string;
}

type Kind = "refused" | "unconfirmed" | "notSent";
const KINDS: readonly Kind[] = ["refused", "unconfirmed", "notSent"];

/**
 * One row per id asked for. A new person's own problems (their create, their link)
 * go in their row; everything else the save reports, a relationship or the tree,
 * passes on as the save gives it.
 */
function answer(
  reads: Read[],
  first: Map<string, Read>,
  linked: Map<string, string>,
  copiedAs: Map<string, Copied>,
  saved: Awaited<ReturnType<typeof saveCopy>> | undefined,
): UserTreeCopyResult {
  const made = new Map((saved?.persons ?? []).map((p) => [p.key, p.id]));
  const left: Record<Kind, UserTreeSaveProblem[]> = {
    refused: [...(saved?.refused ?? [])],
    unconfirmed: [...(saved?.unconfirmed ?? [])],
    notSent: [...(saved?.notSent ?? [])],
  };
  const warnings = new Set<string>();
  // A second id asked for one person reads as that person's row, unless a saved person
  // is linked to that id itself: then the tree holds the person twice.
  const rowOf = new Map<string, UserTreeCopyRow>();
  const rows: UserTreeCopyRow[] = reads.map((r) => {
    if (first.get(r.id) !== r) {
      const head = rowOf.get(r.id)!;
      const own = linked.get(r.asked);
      if (own && head.id && own !== head.id) {
        warnings.add(`${head.id} and ${own} are one person in Family Tree (${r.id}): merge them with user_tree_merge.`);
        return { familyTreeId: r.asked, id: own, created: false };
      }
      return { ...head, familyTreeId: r.asked, created: false };
    }
    const row: UserTreeCopyRow = { familyTreeId: r.asked, created: false };
    rowOf.set(r.id, row);
    const already = copiedAs.get(r.id);
    if (already) {
      row.id = already.pid;
      return row;
    }
    if (shownNothing(r.subject)) {
      row.notSent =
        `Family Tree shows this researcher no name and no facts for ${r.asked} (a living person they may not see, ` +
        "or one with nothing recorded), so nobody was copied.";
      return row;
    }
    const id = made.get(r.id);
    if (id) row.id = id;
    row.created = id !== undefined;
    for (const kind of KINDS) {
      const mine = left[kind].filter((x) => x.person === r.id || (id !== undefined && x.person === id));
      if (mine.length === 0) continue;
      left[kind] = left[kind].filter((x) => !mine.includes(x));
      // A created person's own problem is their link: without it a later copy of the
      // Family Tree id would make them again.
      const after =
        id === undefined
          ? ""
          : kind === "unconfirmed"
            ? ` ${id} is saved and may have no link: read them with user_tree_read, and if family_tree_id is missing, save it as ${r.id} with user_tree_save.`
            : ` ${id} is saved with no link: save their family_tree_id as ${r.id} with user_tree_save, or a later copy of ${r.id} makes them again.`;
      row[kind] = mine.map((x) => `${x.what}: ${x.reason}`).join("; ") + after;
    }
    return row;
  });
  // An id Family Tree has merged into another. The answer claims a link only where one
  // is stored: a person copied before the merge is still linked to the merged-away id,
  // and a person is linked to the id it merged into only when their link names it.
  for (const r of reads) {
    if (r.asked === r.id) continue;
    const merged = `${r.asked} is ${r.id} in Family Tree now (FamilySearch merged them)`;
    const own = linked.get(r.asked);
    const row = rowOf.get(r.id);
    const already = copiedAs.get(r.id);
    const linkedToSurvivor = already ? already.link === r.id : row?.created === true;
    if (own) {
      warnings.add(
        `${merged}. ${own} is still linked to ${r.asked}: save their family_tree_id as ${r.id} with ` +
          `user_tree_save, so user_tree_find and a later copy of ${r.id} find them.`,
      );
    } else if (row?.id && linkedToSurvivor && !row.refused && !row.unconfirmed && !row.notSent) {
      warnings.add(`${merged}: ${row.id} is linked to ${r.id}, and user_tree_find with familyTreeId ${r.id} finds them.`);
    } else {
      warnings.add(`${merged}.`);
    }
  }
  for (const w of saved?.warnings ?? []) warnings.add(w);
  return {
    persons: rows,
    ...(left.refused.length > 0 ? { refused: left.refused } : {}),
    ...(left.unconfirmed.length > 0 ? { unconfirmed: left.unconfirmed } : {}),
    ...(left.notSent.length > 0 ? { notSent: left.notSent } : {}),
    ...(saved?.treeCreated ? { treeCreated: saved.treeCreated } : {}),
    ...(warnings.size > 0 ? { warnings: [...warnings] } : {}),
  };
}
