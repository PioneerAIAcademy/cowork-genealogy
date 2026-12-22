// user_tree_read: read people from the researcher's own `AI Research` tree in full.
// Spec: docs/specs/user-tree-tools-spec.md, "user_tree_read", "Finding and reading",
// "Notes" and "Sources and which fact each supports" (the read half).
//
// Built on `readPerson` (person-read.ts) with no memories and no relatives'
// sources, not on `person_read`'s answer, which drops the fact and name ids. The
// source tags, the Family Tree link and the relationship ids come from the raw
// body `readPerson` returns; the bulk read carries source references without
// their tags (measured), so each person is read by id. That read names the tree
// that holds the person, so it also says whether an id is a saved person's: no
// tree list is read. An id whose read names no tree is a Family Tree id, and its
// saved copy is found as `user_tree_find` matches `familyTreeId`. A couple fact
// FamilySearch does not store on the couple is a note on it ("Relationships"), so
// each couple's notes are read and returned as facts in its `facts`.
// A person's notes are read once as stored (`readStoredNotes`, research-note.ts)
// and returned as their fields, or by title when the person alone would pass
// `TOOL_RESULT_CHAR_BUDGET`. The answer is held to that budget: people whole, in
// the order asked, while they fit, and the rest in `notRead`.

import type { Principal } from "../auth/principal.js";
import { TOOL_RESULT_CHAR_BUDGET } from "../constants.js";
import { RoutineAnswer } from "../tool-result.js";
import type {
  FSChildAndParentsRelationship,
  FSTreeResponse,
  PersonReadResult,
  TreeFact,
  TreeName,
  TreePerson,
  TreeRelationship,
  TreeSource,
} from "../types/person-read.js";
import type {
  FSTaggedSourceReference,
  FSUserTreePerson,
  UserTreeFact,
  UserTreeName,
  UserTreeNote,
  UserTreePerson,
  UserTreeReadInput,
  UserTreeReadResult,
  UserTreeRelationship,
  UserTreeSourceRef,
} from "../types/user-tree.js";
import { recordArkOf } from "../utils/ark.js";
import { VITAL_PRIMARY_TYPES } from "../utils/merge-gedcomx.js";
import { characters, noteByTitle, noteOf, readStoredNotes, type StoredNote } from "../utils/research-note.js";
import { coupleNoteFact, linkSources, parentChildId, subtypeOf } from "../utils/user-tree-relationships.js";
import { alternateKind, alternateLabel, storedValue, treeIdOf, vitalKind } from "../utils/user-tree-write.js";
import {
  AI_RESEARCH_TREE_LABEL,
  GX_MEDIA,
  USER_TREE_BUDGET_MS,
  UserTreeTimeout,
  familyTreeIdOf,
  findResearchTree,
  matches,
  normalizePersonId,
  refId,
  treeGet,
  treePeople,
} from "../utils/user-tree.js";
import { readPerson, type PersonReadOutcome } from "./person-read.js";

export const USER_TREE_READ_MAX_IDS = 5;
export const USER_TREE_READ_MAX_NOTE_IDS = 3;
const GX = "http://gedcomx.org/";
/** The vital tags by type (measured): each names the person's one fact of that type,
 *  or, for `Name`, the preferred name. `Gender` names no field here. */
const VITAL_TAG_TYPES: ReadonlySet<string> = new Set(["Birth", "Christening", "Death", "Burial"]);
const RELATIVE_FACT_TYPES: ReadonlySet<string> = new Set([...VITAL_PRIMARY_TYPES, "Baptism"]);
/** A relative carries names and vital facts only, the alternate ones included. */
const isRelativeFact = (f: UserTreeFact): boolean => RELATIVE_FACT_TYPES.has(f.type) || alternateKind(f.type) !== undefined;

export const userTreeReadSchema = {
  name: "user_tree_read",
  description:
    "Read people from the researcher's own tree in full: names, facts, the sources " +
    "that support each fact, parents, spouses and children, and every note on the " +
    "person. Read the notes before searching: each is one research question, with " +
    "its conclusion so far, conflicts, candidates, people ruled out, searches made " +
    "and next steps. A fact with no source has not been checked against a record. Returns " +
    "simplified GEDCOMX (persons, relationships, sources) as person_read does, with " +
    "the id of every fact, name and note; relatives carry names and vital facts " +
    "only, the alternate ones included. A person's `id` works only with the user_tree tools: give their " +
    "`family_tree_id` to any other tool. `notRead` lists people left out because " +
    "the answer was full: read them in another call. When a person's notes are too " +
    "long to return, each note has only `id`, `title` and `characters`, and `warning` " +
    "says what to tell the researcher: read a note in full with `noteIds`. Writes " +
    "nothing.",
  inputSchema: {
    type: "object" as const,
    properties: {
      personIds: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: USER_TREE_READ_MAX_IDS,
        description: "Required, 1 to 5. Ids from this tree, or Family Tree ids of people copied into it.",
      },
      noteIds: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: USER_TREE_READ_MAX_NOTE_IDS,
        description:
          "1 to 3 ids of notes on the one person in `personIds`. Those notes are returned in full, " +
          "and that person's other notes by title.",
      },
      includeCitations: {
        type: "boolean",
        description: "Default false: a source carries `id`, `title` and `url`. True adds `citation`.",
      },
    },
    required: ["personIds"],
  },
};

function parseInput(input: UserTreeReadInput): { ids: string[]; includeCitations: boolean; noteIds?: string[] } {
  const raw = input?.personIds;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > USER_TREE_READ_MAX_IDS) {
    throw new Error(`user_tree_read: personIds must be a list of 1 to ${USER_TREE_READ_MAX_IDS} person ids.`);
  }
  const ids: string[] = [];
  for (const id of raw) {
    if (typeof id !== "string" || id.trim() === "") {
      throw new Error("user_tree_read: every entry of personIds must be a non-empty person id.");
    }
    const n = normalizePersonId(id);
    if (!ids.includes(n)) ids.push(n);
  }
  const ic = input.includeCitations;
  if (ic !== undefined && ic !== null && typeof ic !== "boolean") {
    throw new Error("user_tree_read: includeCitations must be true or false.");
  }
  const rawNotes = input.noteIds;
  if (rawNotes === undefined || rawNotes === null) return { ids, includeCitations: ic === true };
  if (
    !Array.isArray(rawNotes) ||
    rawNotes.length === 0 ||
    rawNotes.length > USER_TREE_READ_MAX_NOTE_IDS ||
    rawNotes.some((n) => typeof n !== "string" || n.trim() === "")
  ) {
    throw new Error(`user_tree_read: noteIds must be a list of 1 to ${USER_TREE_READ_MAX_NOTE_IDS} note ids.`);
  }
  if (ids.length !== 1) {
    throw new Error("user_tree_read: noteIds names notes of one person: give exactly one id in personIds.");
  }
  const noteIds = [...new Set((rawNotes as string[]).map((n) => n.trim()))];
  return { ids, includeCitations: ic === true, noteIds };
}

/** One person the answer returns, with the entries that leave with them. */
interface Kept {
  /** The saved person's id. */
  subjectId: string;
  /** The ids asked for that named them: a Family Tree id stays one. */
  asked: string[];
  converted: Converted;
  /** Notes about this person alone: how a Family Tree id led to them. */
  entries: string[];
  /** Set when their notes are listed by title. */
  warning?: string;
}

const READ_LIMIT = (answer: UserTreeReadResult): boolean => JSON.stringify(answer).length <= TOOL_RESULT_CHAR_BUDGET;

export async function userTreeReadTool(input: UserTreeReadInput, principal: Principal): Promise<UserTreeReadResult> {
  const deadline = Date.now() + USER_TREE_BUDGET_MS;
  const { ids, includeCitations, noteIds } = parseInput(input);
  const tree = await findResearchTree(principal, deadline);
  if (!tree) {
    throw new RoutineAnswer(
      "The researcher has no AI Research tree yet: nothing has been saved, so there is no one to read.",
    );
  }

  const listing: string[] = [];
  const refused: string[] = [];
  const nobody: string[] = [];
  const timedOut: string[] = [];
  const kept: Kept[] = [];
  const notRead: string[] = [];
  const couples = new Map<string, UserTreeFact[] | null>();
  let saved: FSUserTreePerson[] | undefined;
  let lookupComplete = true;
  const readOpts = { deadline, relativeSources: false, subjectEdgeSourcesOnly: true, memories: false, treeName: AI_RESEARCH_TREE_LABEL, liveOnly: true };

  const toolNotes = (): string[] => [
    ...listing,
    ...(refused.length > 0
      ? [
          `Not read: ${refused.join(", ")}, which ${refused.length === 1 ? "is" : "are"} not in ${AI_RESEARCH_TREE_LABEL} ` +
            "and to which no saved person is linked.",
        ]
      : []),
    ...nobody.map((m) => `Not read: ${m}`),
    ...timedOut.map((id) => `Not read: ${id}, because the call ran out of time.`),
  ];
  const answer = (people: Kept[], left: string[], notes = toolNotes()) =>
    answerOf(people, left, notes, couples, includeCitations);
  const fits = (people: Kept[], left: string[], notes?: string[]) => READ_LIMIT(answer(people, left, notes));

  /** The read of `pid`, or undefined when FamilySearch holds no such person (noted). */
  const read = async (pid: string): Promise<PersonReadOutcome | undefined> => {
    try {
      return await readPerson(pid, readOpts, principal);
    } catch (e) {
      if (!(e instanceof RoutineAnswer)) throw e;
      nobody.push(e.message);
      return undefined;
    }
  };

  /** The saved person copied from Family Tree person `id`: the tree is read once a call. */
  const copyOf = async (id: string): Promise<string | undefined> => {
    if (!saved) {
      const all = await (await treePeople(principal, tree.treeId, deadline)).read();
      if (!all.complete) {
        lookupComplete = false;
        listing.push("The call ran out of time before every saved person's Family Tree link was read.");
      }
      saved = all.persons;
    }
    return saved.find((p) => p.id && matches(p, { familyTreeId: id }))?.id;
  };

  /** Each couple's notes as facts, read once a call; null when time ran out. */
  const readCouples = async (c: Converted): Promise<void> => {
    for (const r of c.relationships) {
      if (r.type !== "Couple" || !r.id || couples.has(r.id)) continue;
      try {
        couples.set(r.id, await readCoupleNoteFacts(principal, r.id, deadline));
      } catch (e) {
        if (!(e instanceof UserTreeTimeout)) throw e;
        couples.set(r.id, null);
      }
    }
  };

  /** A person as the answer returns them: their notes in full, or by title when they alone pass the limit. */
  const personOf = async (outcome: PersonReadOutcome, asked: string, entry: string | undefined): Promise<Kept> => {
    const subjectId = outcome.resolvedId;
    const stored = await readStoredNotes(principal, subjectId, deadline);
    const unknown = (noteIds ?? []).filter((n) => !stored.some((x) => x.id === n));
    if (unknown.length > 0) {
      throw new RoutineAnswer(
        `user_tree_read: ${unknown.join(", ")} ${unknown.length === 1 ? "is not a note" : "are not notes"} on ${subjectId}. ` +
          "Read the person without noteIds to see their notes' ids.",
      );
    }
    const base = convert(outcome.result, subjectId, outcome.raw, []);
    await readCouples(base);
    const form = (full: ReadonlySet<string> | "all"): Converted =>
      withNotes(
        base,
        stored.map((n) => (full === "all" || full.has(n.id) ? noteOf(n.id, n.title, n.text) : noteByTitle(n))),
      );
    const person: Kept = { subjectId, asked: [asked], converted: form("all"), entries: entry ? [entry] : [] };
    const alone = stored.length > 0 && !fits([person], [], []);
    if (!alone && !noteIds) return person;
    person.converted = form(new Set());
    if (alone) {
      // Only when the notes are what made the person too big: listed by title, they fit.
      person.warning = warningFor(base.subject, stored);
      if (!fits([person], [], [])) delete person.warning;
    }
    const full = new Set<string>();
    for (const n of noteIds ?? []) {
      full.add(n);
      if (!fits([{ ...person, converted: form(full) }], [], [])) {
        full.delete(n);
        break;
      }
    }
    person.converted = form(full);
    return person;
  };

  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    // Kept already, through a Family Tree id asked before: this id leaves with them too.
    const keptAs = kept.find((k) => k.subjectId === id);
    if (keptAs) {
      if (!keptAs.asked.includes(id)) keptAs.asked.push(id);
      continue;
    }
    if (deadline - Date.now() <= 0) {
      timedOut.push(id);
      continue;
    }
    let outcome = await read(id);
    if (!outcome) continue;
    const named = treeIdOf(rawSubjectOf(outcome));
    let entry: string | undefined;
    if (named === undefined) {
      const copy = await copyOf(id);
      if (!copy) {
        // A lookup that ran out of time cannot say no one was copied from this id.
        if (lookupComplete) refused.push(id);
        else timedOut.push(id);
        continue;
      }
      entry = `${id} is a Family Tree id; the saved person copied from it is ${copy}.`;
      const already = kept.find((k) => k.subjectId === copy);
      if (already) {
        already.asked.push(id);
        already.entries.push(entry);
        continue;
      }
      if (deadline - Date.now() <= 0) {
        timedOut.push(id);
        continue;
      }
      outcome = await read(copy);
      if (!outcome) continue;
    } else if (named !== tree.treeId) {
      refused.push(id);
      continue;
    }
    const person = await personOf(outcome, id, entry);
    // The first person is returned whatever their size; a later one only when the
    // answer with them, and with every id after them left out, fits.
    if (kept.length === 0 || fits([...kept, person], ids.slice(i + 1))) {
      kept.push(person);
    } else {
      notRead.push(...ids.slice(i));
      break;
    }
  }

  // A refusal or a time-out after the last person kept adds a note the measure
  // above could not see: leave out the last person until the answer fits.
  while (kept.length > 1 && !fits(kept, notRead)) notRead.unshift(...kept.pop()!.asked);

  if (kept.length === 0 && timedOut.length === 0 && (refused.length > 0 || nobody.length > 0)) {
    const why: string[] = [];
    if (refused.length > 0) {
      why.push(
        `${refused.join(", ")} ${refused.length === 1 ? "is" : "are"} not in ${AI_RESEARCH_TREE_LABEL}, ` +
          "and no saved person is linked to " +
          (refused.length === 1 ? "that Family Tree id" : "those Family Tree ids") +
          ". user_tree_find lists the people saved there.",
      );
    }
    why.push(...nobody);
    throw new RoutineAnswer(why.join(" "));
  }
  return answer(kept, notRead);
}

/** The raw person `readPerson` resolved the id to: its `personInfo` names its tree. */
function rawSubjectOf(outcome: PersonReadOutcome): FSUserTreePerson | undefined {
  return ((outcome.raw?.persons ?? []) as FSUserTreePerson[]).find((p) => p.id === outcome.resolvedId);
}

function withNotes(c: Converted, notes: UserTreeNote[]): Converted {
  return { ...c, subject: { ...c.subject, ...(notes.length > 0 ? { notes } : {}) } };
}

function warningFor(subject: UserTreePerson, stored: StoredNote[]): string {
  const n = subject.names[0];
  const name = n ? `${n.given ?? ""} ${n.surname ?? ""}`.trim() || subject.id : subject.id;
  const total = stored.reduce((sum, x) => sum + characters(x.text), 0);
  return (
    `${name} (${subject.id}) has ${total.toLocaleString("en-US")} characters of notes, too many to return in full, ` +
    "so they are listed by title and noteIds reads up to 3 of them in full: tell the researcher, and offer to shorten them."
  );
}

/** The answer for these people, built afresh: nothing it builds from is changed. */
function answerOf(
  people: Kept[],
  notRead: string[],
  toolNotes: string[],
  couples: ReadonlyMap<string, UserTreeFact[] | null>,
  includeCitations: boolean,
): UserTreeReadResult {
  const merged = new Merge(includeCitations);
  for (const k of people) merged.add(k.converted);
  const out = merged.result([...people.flatMap((k) => k.entries), ...toolNotes], couples);
  const warnings = people.map((k) => k.warning).filter((w): w is string => w !== undefined);
  return {
    ...out,
    ...(notRead.length > 0 ? { notRead } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
  };
}

/**
 * The notes on one couple, each as a fact of that couple (spec, "Relationships": "A
 * couple fact of any other type is one note on the couple"). `GET
 * .../couple-relationships/{id}/notes` in the GEDCOM X type answers
 * `relationships[0].notes` (probe-user-tree-checks.ts).
 */
async function readCoupleNoteFacts(principal: Principal, coupleId: string, deadline: number): Promise<UserTreeFact[]> {
  const res = await treeGet(
    principal,
    `/platform/tree/couple-relationships/${encodeURIComponent(coupleId)}/notes`,
    GX_MEDIA,
    deadline,
  );
  if (res.status === 204) return [];
  if (!res.ok) throw new Error(`FamilySearch answered ${res.status} ${res.statusText} reading the notes on couple ${coupleId}.`);
  const body = (await res.json()) as {
    relationships?: Array<{ notes?: Array<{ id?: string; subject?: string; text?: string }> }>;
  };
  return (body.relationships?.[0]?.notes ?? [])
    .filter((n) => typeof n.id === "string")
    .map((n) => coupleNoteFact(n.id!, n.subject ?? "", n.text ?? ""));
}

export { coupleNoteFact };

// ─── Conversion ───────────────────────────────────────────────────────────

interface Converted {
  subject: UserTreePerson;
  relatives: UserTreePerson[];
  relationships: UserTreeRelationship[];
  sources: TreeSource[];
  notes: string[];
  /** Each couple's attached sources, as the read names them: a note fact's `Sources:` line keeps these. */
  coupleRefs: Map<string, Set<string>>;
}

function convert(
  result: PersonReadResult,
  subjectId: string,
  raw: FSTreeResponse | undefined,
  personNotes: UserTreeNote[],
): Converted {
  const rawPersons = new Map(
    ((raw?.persons ?? []) as FSUserTreePerson[]).filter((p) => p.id).map((p) => [p.id!, p]),
  );
  // A description whose `about` is a FamilySearch record or image reads under that
  // ARK, so one record has one id on every person who cites it (spec, "Sources and
  // which fact each supports"); any other under its own id.
  const known = new Map(result.sources.map((s) => [s.id, recordArkOf(s.url) ?? s.id]));
  const sources: TreeSource[] = [];
  for (const s of result.sources) {
    const id = known.get(s.id)!;
    if (!sources.some((x) => x.id === id)) sources.push({ ...s, id });
  }
  const subjectRead = result.persons.find((p) => p.id === subjectId) ?? result.persons[0];
  const rawSubject = rawPersons.get(subjectRead.id);

  const subject: UserTreePerson = baseOf(subjectRead, rawSubject);
  subject.names = namesOf(subjectRead.names);
  const facts = withReasons((subjectRead.facts ?? []).map(factOf), rawSubject);
  const own = invertTags(rawSubject?.sources ?? [], facts, subject.names, known, true);
  if (facts.length > 0) subject.facts = facts;
  if (own.length > 0) subject.sources = own;
  if (personNotes.length > 0) subject.notes = personNotes;

  const relatives = result.persons
    .filter((p) => p.id !== subjectRead.id)
    .map((p) => {
      const r = baseOf(p, rawPersons.get(p.id));
      r.names = namesOf(p.names);
      const vitals = withReasons((p.facts ?? []).map(factOf), rawPersons.get(p.id)).filter(isRelativeFact);
      if (vitals.length > 0) r.facts = vitals;
      return r;
    });

  const coupleRefs = new Map<string, Set<string>>();
  // A parent in two records of one child has a link in each: ParentChild links come
  // from the records themselves, one per filled slot.
  // A parent or child the read returned no person for is dropped, as every other edge is.
  const inRead = new Set(result.persons.map((p) => p.id));
  const links = (raw?.childAndParentsRelationships ?? [])
    .flatMap((c) => linksOf(c, known))
    .filter((l) => inRead.has(l.parent!) && inRead.has(l.child!));
  const relationships = [
    ...result.relationships
      .filter((r) => r.type !== "ParentChild" || !links.some((l) => l.parent === r.parent && l.child === r.child))
      .map((r) => relationshipOf(r, raw, known, coupleRefs)),
    ...links,
  ];
  return { subject, relatives, relationships, sources, notes: result.notes ?? [], coupleRefs };
}

function baseOf(p: TreePerson, raw: FSUserTreePerson | undefined): UserTreePerson {
  const ft = raw ? familyTreeIdOf(raw) : undefined;
  return {
    id: p.id,
    gender: p.gender,
    ...(p.living ? { living: true } : {}),
    names: [],
    ...(ft ? { family_tree_id: ft } : {}),
  };
}

/** The preferred name first (the read's order), marked `preferred: true` where there is more than one. */
function namesOf(names: TreeName[]): UserTreeName[] {
  const several = names.length > 1;
  return names.map((n) => ({ ...nameOf(n), ...(several && n.preferred === true ? { preferred: true } : {}) }));
}

/**
 * A main birth, christening, death or burial keeps its `value` in its reason
 * (spec, "A `value` on a vital"): its `value` is the raw fact's reason.
 */
function withReasons(facts: UserTreeFact[], raw: FSUserTreePerson | undefined): UserTreeFact[] {
  const byId = new Map((raw?.facts ?? []).filter((f) => f.id).map((f) => [f.id!, f]));
  return facts.map((f) => {
    if (vitalKind(f.type) === undefined || !f.id) return f;
    const rawFact = byId.get(f.id);
    if (!rawFact) return f;
    const { value: _dropped, ...rest } = f;
    const reason = storedValue(rawFact);
    return reason ? { ...rest, value: reason } : rest;
  });
}

function nameOf(n: TreeName): UserTreeName {
  return {
    ...(n.id ? { id: n.id } : {}),
    given: n.given,
    surname: n.surname,
    ...(n.prefix ? { prefix: n.prefix } : {}),
    ...(n.suffix ? { suffix: n.suffix } : {}),
    ...(n.type ? { type: n.type } : {}),
  };
}

function factOf(f: TreeFact): UserTreeFact {
  // The four alternates read in one spelling, whatever capitalization they were saved with.
  const alt = alternateKind(f.type);
  return {
    ...(f.id ? { id: f.id } : {}),
    type: alt ? alternateLabel(alt) : f.type,
    ...(f.date !== undefined ? { date: f.date } : {}),
    ...(f.place !== undefined && f.place !== f.standard_place ? { place: f.place } : {}),
    ...(f.standard_date !== undefined ? { standard_date: f.standard_date } : {}),
    ...(f.standard_place !== undefined ? { standard_place: f.standard_place } : {}),
    ...(f.value !== undefined ? { value: f.value } : {}),
  };
}

function addSource(holder: { sources?: UserTreeSourceRef[] }, ref: string): void {
  const list = holder.sources ?? (holder.sources = []);
  if (!list.some((s) => s.ref === ref)) list.push({ ref });
}

/**
 * The tags on each source reference, turned into `sources` on the facts and names
 * they name (spec, "A read inverts the tags"). A vital tag names the person's one
 * fact of that type, `Name` the preferred name, and `{conclusionId}` a fact or name
 * by id. A tag whose fact is gone, and a `Gender` tag, are ignored. A reference left
 * naming no fact or name is returned: it belongs in the holder's own `sources`.
 * References are named by `known`'s id, so two descriptions of one record read as
 * one source: on a fact when either is.
 */
function invertTags(
  refs: FSTaggedSourceReference[],
  facts: UserTreeFact[],
  names: UserTreeName[],
  known: Map<string, string>,
  vitalTags: boolean,
): UserTreeSourceRef[] {
  const own: UserTreeSourceRef[] = [];
  const tied = new Set<string>();
  for (const r of refs) {
    const descriptionId = r.descriptionId ?? (typeof r.description === "string" ? r.description.split("/").pop() : undefined);
    const ref = descriptionId ? known.get(descriptionId) : undefined;
    if (!ref) continue;
    let placed = false;
    for (const tag of r.tags ?? []) {
      let target: { sources?: UserTreeSourceRef[] } | undefined;
      if (tag.conclusionId) {
        target = facts.find((f) => f.id === tag.conclusionId) ?? names.find((n) => n.id === tag.conclusionId);
      } else if (vitalTags && typeof tag.resource === "string" && tag.resource.startsWith(GX)) {
        const type = tag.resource.slice(GX.length);
        if (type === "Name") target = names[0];
        // A tag by type names the one fact of that type, never an alternate: one
        // left behind by a deleted fact (measured) belongs to the person.
        else if (VITAL_TAG_TYPES.has(type)) target = facts.find((f) => f.type === type);
      }
      if (target) {
        addSource(target, ref);
        placed = true;
        tied.add(ref);
      }
    }
    if (!placed && !own.some((s) => s.ref === ref)) own.push({ ref });
  }
  return own.filter((s) => !tied.has(s.ref));
}


/** A reference's id as the read names it: its record's ARK, else its description's id. */
function knownRef(r: { description?: string; descriptionId?: string }, known: Map<string, string>): string | undefined {
  const descriptionId = r.descriptionId ?? (typeof r.description === "string" ? r.description.split("/").pop() : undefined);
  return descriptionId ? known.get(descriptionId) : undefined;
}

function relationshipOf(
  r: TreeRelationship,
  raw: FSTreeResponse | undefined,
  known: Map<string, string>,
  coupleRefs: Map<string, Set<string>>,
): UserTreeRelationship {
  const out: UserTreeRelationship = { type: r.type };
  if (r.type === "Couple") {
    const rawCouple = (raw?.relationships ?? []).find((x) => {
      if (!String(x.type ?? "").endsWith("Couple")) return false;
      const ends = [refId(x.person1), refId(x.person2)];
      return ends.includes(r.person1) && ends.includes(r.person2);
    });
    if (rawCouple?.id) out.id = rawCouple.id;
    out.person1 = r.person1;
    out.person2 = r.person2;
    const facts = (r.facts ?? []).map(factOf);
    const own = invertTags((rawCouple?.sources ?? []) as FSTaggedSourceReference[], facts, [], known, false);
    if (facts.length > 0) out.facts = facts;
    if (rawCouple?.sources) {
      if (own.length > 0) out.sources = own;
      if (rawCouple.id) {
        const ids = (rawCouple.sources as FSTaggedSourceReference[]).map((x) => knownRef(x, known)).filter((x): x is string => !!x);
        coupleRefs.set(rawCouple.id, new Set(ids));
      }
    } else {
      for (const s of r.sources ?? []) addSource(out, known.get(s.ref) ?? s.ref);
    }
    return out;
  }
  // A ParentChild is one parent's link in a child-and-parents record: its id names the
  // parent, its subtype is that parent's marker, and its sources are the references
  // tagged to that marker or to no marker (spec, "Relationships").
  // Only an edge no record holds reaches here: the records give every other link.
  out.parent = r.parent;
  out.child = r.child;
  return out;
}

/** Each parent's link in one child-and-parents record (spec, "Relationships"). */
function linksOf(capr: FSChildAndParentsRelationship, known: Map<string, string>): UserTreeRelationship[] {
  const child = refId(capr.child);
  if (!capr.id || !child) return [];
  const out: UserTreeRelationship[] = [];
  for (const parent of [refId(capr.parent1), refId(capr.parent2)]) {
    if (!parent) continue;
    out.push(linkOf(capr, parent, child, known));
  }
  return out;
}

function linkOf(capr: FSChildAndParentsRelationship, parent: string, child: string, known: Map<string, string>): UserTreeRelationship {
  const out: UserTreeRelationship = { type: "ParentChild", ...(capr.id ? { id: parentChildId(capr.id, parent) } : {}), parent, child };
  const subtype = subtypeOf(capr, parent);
  if (subtype) out.subtype = subtype;
  for (const s of linkSources(capr, parent, (capr.sources ?? []) as FSTaggedSourceReference[])) {
    const ref = knownRef(s, known);
    if (ref) addSource(out, ref);
  }
  return out;
}

// ─── Several people in one answer ─────────────────────────────────────────

class Merge {
  private subjects = new Map<string, UserTreePerson>();
  private relatives = new Map<string, UserTreePerson>();
  private relationships = new Map<string, UserTreeRelationship>();
  private sources = new Map<string, TreeSource>();
  private notes: string[] = [];
  private coupleRefs = new Map<string, Set<string>>();

  constructor(private includeCitations: boolean) {}

  add(c: Converted): void {
    this.subjects.set(c.subject.id, c.subject);
    this.relatives.delete(c.subject.id);
    for (const r of c.relatives) if (!this.subjects.has(r.id) && !this.relatives.has(r.id)) this.relatives.set(r.id, r);
    for (const r of c.relationships) {
      const key = r.id ?? (r.type === "Couple" ? `C|${[r.person1, r.person2].sort().join("|")}` : `P|${r.parent}|${r.child}`);
      const had = this.relationships.get(key);
      if (!had || (r.facts?.length ?? 0) + (r.sources?.length ?? 0) > (had.facts?.length ?? 0) + (had.sources?.length ?? 0)) {
        this.relationships.set(key, r);
      }
    }
    for (const s of c.sources) if (!this.sources.has(s.id)) this.sources.set(s.id, s);
    for (const n of c.notes) if (!this.notes.includes(n)) this.notes.push(n);
    for (const [id, refs] of c.coupleRefs) if (!this.coupleRefs.has(id)) this.coupleRefs.set(id, refs);
  }

  /**
   * The answer, with each couple's notes from `couples` added to its `facts`. A
   * note fact's sources are the ids on its `Sources:` line still attached to the
   * couple; each leaves the couple's own `sources`. An id no longer attached is
   * ignored. Copies what it changes, so a second build is the same.
   */
  result(extra: string[], couples: ReadonlyMap<string, UserTreeFact[] | null>): UserTreeReadResult {
    const persons = [...this.subjects.values(), ...this.relatives.values()];
    const late: string[] = [];
    const relationships = [...this.relationships.values()].map((r) => {
      if (r.type !== "Couple" || !r.id) return r;
      const read = couples.get(r.id);
      if (read === null) late.push(`The notes on couple ${r.id} were not read, because the call ran out of time.`);
      if (!read || read.length === 0) return r;
      const attached = this.coupleRefs.get(r.id) ?? new Set((r.sources ?? []).map((s) => s.ref));
      const onNotes = new Set<string>();
      const facts = read.map((f) => {
        const { sources, ...rest } = f;
        const kept = (sources ?? []).filter((s) => attached.has(s.ref));
        for (const s of kept) onNotes.add(s.ref);
        return kept.length > 0 ? { ...rest, sources: kept } : rest;
      });
      const copy: UserTreeRelationship = { ...r, facts: [...(r.facts ?? []), ...facts] };
      if (r.sources) {
        const own = r.sources.filter((s) => !onNotes.has(s.ref));
        if (own.length > 0) copy.sources = own;
        else delete copy.sources;
      }
      return copy;
    });
    const cited = new Set<string>();
    const cite = (h: { sources?: UserTreeSourceRef[] }) => (h.sources ?? []).forEach((s) => cited.add(s.ref));
    for (const p of persons) {
      cite(p);
      (p.names ?? []).forEach(cite);
      (p.facts ?? []).forEach(cite);
    }
    for (const r of relationships) {
      cite(r);
      (r.facts ?? []).forEach(cite);
    }
    const sources = [...this.sources.values()]
      .filter((s) => cited.has(s.id))
      .map((s) => ({
        id: s.id,
        title: s.title,
        ...(s.url !== undefined ? { url: s.url } : {}),
        ...(this.includeCitations && s.citation !== undefined ? { citation: s.citation } : {}),
      }));
    const notes = [...this.notes, ...extra, ...late];
    return { persons, relationships, sources, ...(notes.length > 0 ? { notes } : {}) };
  }
}
