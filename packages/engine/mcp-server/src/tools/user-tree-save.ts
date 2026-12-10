// user_tree_save, part one: people, their names, facts and notes, and removals, in
// the researcher's own `AI Research` tree. Spec: docs/specs/user-tree-tools-spec.md,
// "user_tree_save", "Only the `AI Research` tree is written", "The tree",
// "People", "Notes" and "Writes that fail". Relationships, couple notes, sources
// and tags are issue #5188, and the tool advertises none of them.
//
// The two rules that keep every write inside the tree:
// 1. Every person the call names is read before anything is sent, and a person
//    whose read does not name the `AI Research` tree refuses the whole call. A
//    fact, name or note id must be on that person's read.
// 2. Every create of a person names the tree in its body, which puts the person
//    in that tree or is refused (measured: 403 and 400). No read checks which tree
//    a new person landed in, and nothing deletes a person the save has just made.
//
// One lock for the researcher (`withSessionLock`) is held for the whole save, so
// two saves in one server never change one person at the same moment. A save reads
// each person once: one it names before any write (rule 1), one it creates after
// their last write. Nothing else is read unless a write's answer is lost. It never
// reads, sets or restores the session's current tree.

import type { Principal } from "../auth/principal.js";
import { RoutineAnswer } from "../tool-result.js";
import type { GedcomXName, SimplifiedFact } from "../types/gedcomx.js";
import type { FSFact } from "../types/person-read.js";
import type {
  FSUserTreePerson,
  UserTreeAssignedId,
  UserTreeFact,
  UserTreeName,
  UserTreeSaveFact,
  UserTreeSaveInput,
  UserTreeSaveName,
  UserTreeSaveNote,
  UserTreeSavePerson,
  UserTreeSaveProblem,
  UserTreeSaveResult,
  UserTreeSavedPerson,
} from "../types/user-tree.js";
import { stdDate } from "../utils/date-standardize.js";
import { toGedcomX } from "../utils/gedcomx-convert.js";
import { resolveStandardPlace, standardPlaceToRepId } from "../utils/place-resolver.js";
import { withSessionLock } from "../utils/session-tree.js";
import {
  AI_RESEARCH_TREE_LABEL,
  FS_API,
  GX_MEDIA,
  USER_TREE_BUDGET_MS,
  familyTreeIdOf,
  findResearchGroup,
  normalizePersonId,
  type ResearchTree,
} from "../utils/user-tree.js";
import {
  TreeWriter,
  alternateKind,
  alternateLabel,
  canonicalFactType,
  createResearchTree,
  factLabel,
  isMainVitalType,
  mainFirst,
  readPersonNotes,
  readTreePerson,
  treeIdOf,
  storedValue,
  unhideTree,
  type UnhideProblem,
  TreeCreateLost,
  userTreeFactType,
  vitalKind,
  type FSNote,
  type TreePersonRead,
  type VitalKind,
  type WriteOutcome,
  type WriteRequest,
} from "../utils/user-tree-write.js";

/** "A save is sized to finish inside one tool call: at most 5 people a call." */
export const USER_TREE_SAVE_MAX_PERSONS = 5;
/** A note's text, under FamilySearch's own 10,240 (measured). */
export const USER_TREE_NOTE_MAX_CHARS = 10_000;
/** A fact's reason holds 2,000 characters, and a main vital keeps its `value` there (measured). */
export const USER_TREE_VITAL_VALUE_MAX_CHARS = 2_000;
/** Time kept back from the writes for the reads that make the answer. */
const ANSWER_RESERVE_MS = 5_000;
/** "more than 110 years before this year" (spec, "Living"). */
const LIVING_SPAN_YEARS = 110;
const GX = "http://gedcomx.org/";
/** Simplified-GedcomX `gender`; tests/tools/user-tree-save.test.ts binds it to enums.schema.json. */
export const GENDERS = ["Male", "Female", "Unknown"] as const;
const DELETE_REASON = "Removed by the researcher's AI research assistant.";

export const userTreeSaveSchema = {
  name: "user_tree_save",
  description:
    "Add to or change the researcher's own tree. Save as you go, without asking: a " +
    "conversation can end at any point, and what is not saved is lost. Save a person " +
    "or fact when you would state it as your conclusion. Anything else goes in a note " +
    "on the person it is about: a candidate still being weighed, someone ruled out and " +
    "why, a search that found nothing, records that disagree, what to try next. Keep " +
    "notes current: change or remove one that is no longer true. The tree is public on " +
    "FamilySearch, with living people hidden from everyone but the researcher, so a " +
    "note on a deceased person must not carry details of a living one. An entry with " +
    "an `id` changes that entry, and only the fields sent; one without is new. A " +
    "person has one preferred name and one main birth, christening, death and " +
    "burial, marked `preferred: true` when there are several: send `preferred: true` " +
    "on another to make it the main one. Give a new person a `key` so the answer can name it. Returns the ids " +
    "assigned, what was saved, anything FamilySearch refused and why, and `treeCreated` " +
    "with what to tell the researcher " +
    "when this call made the tree. A save is not all-or-nothing: what was saved stays saved.",
  inputSchema: {
    type: "object" as const,
    properties: {
      persons: {
        type: "array",
        maxItems: USER_TREE_SAVE_MAX_PERSONS,
        description:
          "At most 5. Each: `id` or `key`; `gender`; `names` [{`id`?, `given`, `surname`, `type`?, " +
          "`preferred`?}]; `facts` [{`id`?, `type`, `date`?, `place`?, `value`?, `preferred`?}]; " +
          "`notes` [{`id`?, `title`, `text`}]; `family_tree_id`?; `remove`?. A new person needs " +
          "`gender` and one name. `preferred: true` is read on a name and on a `Birth`, " +
          "`Christening`, `Death` or `Burial`, and makes it the main one of its kind. A `date` " +
          "and a `place` are written as the record gives them. A `value` on a birth, " +
          "christening, death or burial is at most 2,000 characters. A note's `text` is at " +
          "most 10,000 characters.",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            key: { type: "string" },
            gender: { type: "string", enum: [...GENDERS] },
            names: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  given: { type: "string" },
                  surname: { type: "string" },
                  type: { type: "string" },
                  preferred: { type: "boolean" },
                },
              },
            },
            facts: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  type: { type: "string" },
                  date: { type: "string" },
                  place: { type: "string" },
                  value: { type: "string" },
                  preferred: { type: "boolean" },
                },
              },
            },
            notes: {
              type: "array",
              items: {
                type: "object",
                properties: { id: { type: "string" }, title: { type: "string" }, text: { type: "string" } },
              },
            },
            family_tree_id: { type: "string" },
            remove: {
              type: "array",
              items: { type: "string" },
              description: "Ids of this person's facts, alternate names and notes to remove.",
            },
          },
        },
      },
      removePersonIds: {
        type: "array",
        items: { type: "string" },
        description: "People to remove from the tree.",
      },
    },
  },
};

// ─── Input ────────────────────────────────────────────────────────────────

interface Parsed {
  persons: UserTreeSavePerson[];
  removePersonIds: string[];
}

function refuse(message: string): never {
  throw new RoutineAnswer(`user_tree_save: ${message} Nothing was sent.`);
}

const PERSON_KEYS = new Set(["id", "key", "gender", "names", "facts", "notes", "family_tree_id", "remove"]);
const NAME_KEYS = new Set(["id", "given", "surname", "type", "preferred"]);
const FACT_KEYS = new Set(["id", "type", "date", "place", "value", "preferred"]);
const NOTE_KEYS = new Set(["id", "title", "text"]);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkKeys(where: string, v: Record<string, unknown>, allowed: Set<string>): void {
  for (const k of Object.keys(v)) {
    if (allowed.has(k)) continue;
    if (k === "sources") {
      refuse(`${where}.sources: this tool does not save sources yet. Leave sources out, and write what a record shows in a note on the person.`);
    }
    refuse(`${where} has a field \`${k}\` this tool does not take.`);
  }
}

function optString(where: string, v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") refuse(`${where} must be text.`);
  return v;
}

function optBool(where: string, v: unknown): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") refuse(`${where} must be true or false.`);
  return v;
}

function list(where: string, v: unknown): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) refuse(`${where} must be a list.`);
  return v;
}

function parseInput(input: UserTreeSaveInput): Parsed {
  const rawPersons = list("persons", input?.persons);
  if (rawPersons.length > USER_TREE_SAVE_MAX_PERSONS) {
    refuse(`at most ${USER_TREE_SAVE_MAX_PERSONS} people a call, and this call has ${rawPersons.length}. Split it into several saves.`);
  }
  const persons = rawPersons.map((raw, i) => parsePerson(`persons[${i}]`, raw));
  const removePersonIds = list("removePersonIds", input?.removePersonIds).map((id, i) => {
    const s = optString(`removePersonIds[${i}]`, id);
    if (!s || s.trim() === "") refuse(`removePersonIds[${i}] must be a person id.`);
    return normalizePersonId(s);
  });
  if (persons.length === 0 && removePersonIds.length === 0) refuse("nothing to save: send `persons` or `removePersonIds`.");
  const seen = new Set<string>();
  const keys = new Set<string>();
  for (const p of persons) {
    if (p.id) {
      if (seen.has(p.id)) refuse(`person ${p.id} is named twice; send all of their changes in one entry.`);
      seen.add(p.id);
    }
    if (p.key) {
      if (keys.has(p.key)) refuse(`the key "${p.key}" is used twice.`);
      keys.add(p.key);
    }
  }
  for (const id of removePersonIds) {
    if (seen.has(id)) refuse(`person ${id} is both changed and removed in this call.`);
  }
  return { persons, removePersonIds: [...new Set(removePersonIds)] };
}

function parsePerson(where: string, raw: unknown): UserTreeSavePerson {
  if (!isObject(raw)) refuse(`${where} must be an object.`);
  checkKeys(where, raw, PERSON_KEYS);
  const id = optString(`${where}.id`, raw.id)?.trim();
  const key = optString(`${where}.key`, raw.key)?.trim();
  const gender = optString(`${where}.gender`, raw.gender);
  if (gender !== undefined && !(GENDERS as readonly string[]).includes(gender)) {
    refuse(`${where}.gender must be Male, Female or Unknown.`);
  }
  const names = list(`${where}.names`, raw.names).map((n, i): UserTreeSaveName => {
    const w = `${where}.names[${i}]`;
    if (!isObject(n)) refuse(`${w} must be an object.`);
    checkKeys(w, n, NAME_KEYS);
    const out: UserTreeSaveName = {};
    for (const f of ["id", "given", "surname", "type"] as const) {
      const v = optString(`${w}.${f}`, n[f]);
      if (v !== undefined) out[f] = f === "id" ? v.trim() : v;
    }
    const pref = optBool(`${w}.preferred`, n.preferred);
    if (pref !== undefined) out.preferred = pref;
    if (!out.id && !(out.given ?? "").trim() && !(out.surname ?? "").trim()) refuse(`${w} needs a given name or a surname.`);
    return out;
  });
  const facts = list(`${where}.facts`, raw.facts).map((f, i): UserTreeSaveFact => {
    const w = `${where}.facts[${i}]`;
    if (!isObject(f)) refuse(`${w} must be an object.`);
    checkKeys(w, f, FACT_KEYS);
    const out: UserTreeSaveFact = {};
    for (const k of ["id", "type", "date", "place", "value"] as const) {
      const v = optString(`${w}.${k}`, f[k]);
      if (v !== undefined) out[k] = k === "id" ? v.trim() : v;
    }
    const pref = optBool(`${w}.preferred`, f.preferred);
    if (pref !== undefined) out.preferred = pref;
    if (out.type !== undefined) {
      if (out.type.trim() === "") refuse(`${w}.type must not be empty.`);
      if (/^data:/i.test(out.type.trim())) refuse(`${w}.type: write the label itself (\`Will\`), not a \`data:,\` type.`);
      out.type = canonicalFactType(out.type);
    } else if (!out.id) {
      refuse(`${w} needs a \`type\`.`);
    }
    if (out.type !== undefined && vitalKind(out.type) !== undefined) checkVitalValue(w, out.value);
    return out;
  });
  const notes = list(`${where}.notes`, raw.notes).map((n, i): UserTreeSaveNote => {
    const w = `${where}.notes[${i}]`;
    if (!isObject(n)) refuse(`${w} must be an object.`);
    checkKeys(w, n, NOTE_KEYS);
    const out: UserTreeSaveNote = {};
    for (const k of ["id", "title", "text"] as const) {
      const v = optString(`${w}.${k}`, n[k]);
      if (v !== undefined) out[k] = k === "id" ? v.trim() : v;
    }
    if (!out.id && !(out.title ?? "").trim()) refuse(`${w} needs a \`title\`.`);
    if (out.title !== undefined && out.title.trim() === "") refuse(`${w}.title must not be empty.`);
    if (!out.id && out.text === undefined) refuse(`${w} needs a \`text\`.`);
    if (out.text !== undefined && [...out.text].length > USER_TREE_NOTE_MAX_CHARS) {
      refuse(`${w}.text is ${[...out.text].length} characters; a note holds at most ${USER_TREE_NOTE_MAX_CHARS}. Split it into two notes.`);
    }
    return out;
  });
  const ft = optString(`${where}.family_tree_id`, raw.family_tree_id)?.trim();
  const remove = list(`${where}.remove`, raw.remove).map((r, i) => {
    const s = optString(`${where}.remove[${i}]`, r)?.trim();
    if (!s) refuse(`${where}.remove[${i}] must be an id.`);
    return s;
  });

  const out: UserTreeSavePerson = {};
  if (id) out.id = normalizePersonId(id);
  if (key) out.key = key;
  if (gender) out.gender = gender as UserTreeSavePerson["gender"];
  if (names.length > 0) out.names = names;
  if (facts.length > 0) out.facts = facts;
  if (notes.length > 0) out.notes = notes;
  if (ft) out.family_tree_id = normalizePersonId(ft);
  if (remove.length > 0) out.remove = [...new Set(remove)];

  if (out.id && out.key) refuse(`${where} has both an \`id\` and a \`key\`: a key names a new person only.`);
  if (!out.id) {
    if (!out.gender) refuse(`${where} is a new person and needs a \`gender\`.`);
    if (!out.names?.length) refuse(`${where} is a new person and needs one name.`);
    const withId = [...(out.names ?? []), ...(out.facts ?? []), ...(out.notes ?? [])].find((e) => e.id);
    if (withId) refuse(`${where} is a new person, so nothing in it has an id yet (${withId.id}).`);
    if (out.remove) refuse(`${where} is a new person, so it has nothing to remove.`);
  }
  return out;
}

/** A `value` on a birth, christening, death or burial fits in a fact's reason. */
function checkVitalValue(where: string, value: string | undefined): void {
  const n = value === undefined ? 0 : [...value].length;
  if (n > USER_TREE_VITAL_VALUE_MAX_CHARS) {
    refuse(`${where}.value is ${n} characters; a birth, christening, death or burial holds at most ${USER_TREE_VITAL_VALUE_MAX_CHARS.toLocaleString("en-US")}. Put the rest in a note.`);
  }
}

// ─── Dates, places and the living rule ────────────────────────────────────

/**
 * The year a date counts at for the living rule: a range at its last year, `about`
 * (and an estimate) 5 years on, and "after" a year gives no limit (spec, "Living").
 */
export function countedYear(date: string | undefined): number | undefined {
  if (!date || date.trim() === "") return undefined;
  const std = (stdDate(date) || date).trim();
  if (/^(aft|after)\b/i.test(std)) return undefined;
  const years = [...std.matchAll(/\b(\d{3,4})\b/g)].map((m) => Number(m[1]));
  if (years.length === 0) return undefined;
  let y = Math.max(...years);
  if (/^(abt|about|est|cal|circa)\b/i.test(std)) y += 5;
  return y;
}

interface LivingFact {
  label: string;
  date?: string;
}

/**
 * Deceased when a `Death` or `Burial` is held, or the latest possible birth year
 * (the earliest year of the person's own dated facts and of the couples they are
 * in) is more than 110 years back.
 */
export function isDeceased(facts: LivingFact[], coupleYears: number[], thisYear: number): boolean {
  if (facts.some((f) => ["Death", "Burial"].includes(f.label) || ["Death", "Burial"].includes(alternateKind(f.label) ?? ""))) {
    return true;
  }
  const limits = [...facts.map((f) => countedYear(f.date)), ...coupleYears].filter((y): y is number => y !== undefined);
  if (limits.length === 0) return false;
  return thisYear - Math.min(...limits) > LIVING_SPAN_YEARS;
}

/** The years of the dated facts of couples the person is in, from their own read. */
function coupleYearsOf(read: TreePersonRead): number[] {
  const pid = read.person.id ?? "";
  const refId = (r: { resourceId?: string; resource?: string } | undefined) =>
    r?.resourceId ?? (typeof r?.resource === "string" ? r.resource.replace(/^#/, "").split("/").pop() : undefined);
  const out: number[] = [];
  for (const r of read.body.relationships ?? []) {
    if (!String(r.type ?? "").endsWith("Couple")) continue;
    if (refId(r.person1) !== pid && refId(r.person2) !== pid) continue;
    for (const f of r.facts ?? []) {
      const y = countedYear(f.date?.original);
      if (y !== undefined) out.push(y);
    }
  }
  return out;
}

/** How a write that something waited on failed: an unconfirmed one may have landed. */
function notSaved(o: WriteOutcome | undefined): string {
  return o?.kind === "lost" ? "was not confirmed saved" : "was not saved";
}

function livingFacts(facts: FSFact[]): LivingFact[] {
  return facts.map((f) => ({ label: factLabel(f.type), ...(f.date?.original ? { date: f.date.original } : {}) }));
}

// ─── The save ─────────────────────────────────────────────────────────────

export async function userTreeSaveTool(input: UserTreeSaveInput, principal: Principal): Promise<UserTreeSaveResult> {
  const deadline = Date.now() + USER_TREE_BUDGET_MS;
  const parsed = parseInput(input ?? {});
  return withSessionLock(principal, () => new Save(principal, parsed, deadline).run());
}

interface Existing {
  read: TreePersonRead;
  notes: FSNote[];
}

/** A fact on a saved person, as its read gives it. */
interface Row {
  id: string;
  label: string;
  raw: FSFact;
}

interface FactValues {
  date?: string;
  place?: string;
  value?: string;
}

/** A name, fact or note sent with no id, to be found on the read after the save. */
interface Expected {
  kind: "name" | "fact";
  what: string;
  match: (raw: GedcomXName | FSFact) => boolean;
  /** The id FamilySearch keeps when a new main vital replaces the old in place. */
  knownId?: string;
}

/** A named person, built from rule 1's read and each write's answer. */
interface Model {
  person: FSUserTreePerson;
  /** Whether the read before the writes held a main Death. */
  hadDeath: boolean;
  living: boolean;
  /** A write whose answer does not say what it wrote: the person is read for the answer. */
  dirty: boolean;
}

/** A removal, sent after everything else, and only when what it waits on was saved. */
interface Removal {
  pid: string;
  id: string;
  what: string;
  path: string;
  media?: string;
  after?: Promise<WriteOutcome | undefined> | WriteOutcome | undefined;
  /** For the answer: the id that now names what this one held. */
}

class Save {
  private readonly w: TreeWriter;
  private tree?: ResearchTree;
  private groupId?: string;
  private readonly existing = new Map<string, Existing>();
  private readonly created = new Map<UserTreeSavePerson, string>();
  private readonly refused: UserTreeSaveProblem[] = [];
  private readonly unconfirmed: UserTreeSaveProblem[] = [];
  private readonly notSent: UserTreeSaveProblem[] = [];
  private readonly notes: string[] = [];
  private readonly assigned = new Map<string, UserTreeAssignedId[]>();
  private readonly expected = new Map<string, Expected[]>();
  private readonly removals: Removal[] = [];
  private readonly removedPersons: string[] = [];
  /** Each named person as the read before the writes gave them, with each write's answer applied. */
  private readonly models = new Map<string, Model>();
  /** The notes this save wrote, by person. */
  private readonly writtenNotes = new Map<string, Array<{ id: string; title: string }>>();
  private readonly places = new Map<string, Promise<{ original: string; description?: string }>>();
  private treeCreated?: string;
  /** Why the save stopped; every write after it is not sent. */
  private stopped?: string;
  private readonly thisYear = new Date().getUTCFullYear();

  constructor(
    private readonly principal: Principal,
    private readonly input: Parsed,
    private readonly deadline: number,
  ) {
    this.w = new TreeWriter(principal, deadline - ANSWER_RESERVE_MS);
  }

  async run(): Promise<UserTreeSaveResult> {
    const group = await findResearchGroup(this.principal, this.deadline);
    this.groupId = group?.groupId;
    if (group?.treeId) this.tree = { groupId: group.groupId, treeId: group.treeId };
    await this.checkNamed();

    try {
      await this.createPeople();
      for (const p of this.input.persons) if (p.id) await this.updatePerson(p);
      for (const p of this.input.persons) await this.saveNotes(p);
      await this.remove();
    } catch (e) {
      if (!this.w.sent) throw e;
      this.stop(`FamilySearch failed part-way through the save (${message(e)})`);
    }
    const persons = await this.answerPersons();
    return {
      persons,
      ...(this.removedPersons.length > 0 ? { removedPersonIds: this.removedPersons } : {}),
      ...(this.refused.length > 0 ? { refused: this.refused } : {}),
      ...(this.unconfirmed.length > 0 ? { unconfirmed: this.unconfirmed } : {}),
      ...(this.notSent.length > 0 ? { notSent: this.notSent } : {}),
      ...(this.treeCreated ? { treeCreated: this.treeCreated } : {}),
      ...(this.notes.length > 0 ? { notes: this.notes } : {}),
    };
  }

  // ─── Rule 1: everyone named is read, and must be in the tree ───────────

  private async checkNamed(): Promise<void> {
    const named = [...this.input.persons.filter((p) => p.id).map((p) => p.id!), ...this.input.removePersonIds];
    if (named.length === 0) return;
    if (!this.tree) {
      refuse(
        `${named.join(", ")}: the researcher has no AI Research tree yet, so no saved person has ` +
          `${named.length === 1 ? "that id" : "those ids"}. Send a new person with no id.`,
      );
    }
    const outside: string[] = [];
    for (const pid of named) {
      const read = await readTreePerson(this.principal, pid, this.deadline);
      if (!read || read.person.id !== pid || treeIdOf(read.person) !== this.tree!.treeId) {
        outside.push(pid);
        continue;
      }
      this.existing.set(pid, { read, notes: [] });
      const person = structuredClone(read.person);
      const hadDeath = (person.facts ?? []).some((f) => factLabel(f.type) === "Death");
      this.models.set(pid, { person, hadDeath, living: person.living === true, dirty: false });
    }
    if (outside.length > 0) {
      refuse(
        `${outside.join(", ")} ${outside.length === 1 ? "is" : "are"} not in ${AI_RESEARCH_TREE_LABEL}: ` +
          "only people saved there are changed or removed, and a Family Tree person is never written. " +
          "user_tree_find lists the people saved there; send someone new with no id.",
      );
    }

    const bad: string[] = [];
    for (const p of this.input.persons) {
      if (!p.id) continue;
      const e = this.existing.get(p.id)!;
      if (p.notes?.some((n) => n.id) || p.remove?.length) e.notes = await readPersonNotes(this.principal, p.id, this.deadline);
      const facts = rows(e.read.person);
      const names = e.read.person.names ?? [];
      const preferredName = (names.find((n) => n.preferred) ?? names[0])?.id;
      const removing = new Set(p.remove ?? []);
      for (const n of p.names ?? []) {
        if (!n.id) continue;
        if (!names.some((x) => x.id === n.id)) bad.push(`name ${n.id} is not on ${p.id}`);
        if (removing.has(n.id)) bad.push(`name ${n.id} is both changed and removed`);
      }
      // Moving the preferred name rewrites the preferred name's id, so it cannot
      // go in one call with another change to that name, or with a second move.
      const moves = (p.names ?? []).filter((n) => n.preferred === true && n.id !== preferredName);
      if (moves.length > 1) bad.push(`${p.id} has ${moves.length} names sent with preferred: true; send one`);
      if (moves.length > 0 && (p.names ?? []).some((n) => n.id !== undefined && n.id === preferredName)) {
        bad.push(`${p.id}'s preferred name ${preferredName} is changed in the same call that makes another name preferred; send them in two calls`);
      }
      for (const f of p.facts ?? []) {
        if (!f.id) continue;
        const row = facts.find((r) => r.id === f.id);
        if (!row) {
          bad.push(`fact ${f.id} is not on ${p.id}`);
          continue;
        }
        if (removing.has(f.id)) bad.push(`fact ${f.id} is both changed and removed`);
        if (f.type !== undefined && kindOf(f.type) !== kindOfRow(row)) {
          bad.push(
            `fact ${f.id} is a ${displayType(row.label)} and cannot become a ${f.type}: remove it and add a new fact`,
          );
        }
        if (kindOfRow(row) !== undefined && f.value !== undefined && [...f.value].length > USER_TREE_VITAL_VALUE_MAX_CHARS) {
          bad.push(`fact ${f.id}'s value is ${[...f.value].length} characters; a birth, christening, death or burial holds at most ${USER_TREE_VITAL_VALUE_MAX_CHARS.toLocaleString("en-US")}`);
        }
      }
      // A main vital keeps its value in its reason: an alternate made the main one
      // must fit there.
      for (const kind of ["Birth", "Christening", "Death", "Burial"] as const) {
        const plan = planVital(kind, facts, p.facts ?? [], removing);
        if (plan.first?.source !== "alt" || plan.first.entry?.value !== undefined) continue;
        const v = storedValue(plan.first.alt.raw) ?? "";
        if ([...v].length > USER_TREE_VITAL_VALUE_MAX_CHARS) {
          bad.push(
            `${kind} ${plan.first.alt.id} has a value of ${[...v].length} characters and would become the main ${kind}, ` +
              `which holds at most ${USER_TREE_VITAL_VALUE_MAX_CHARS.toLocaleString("en-US")}: send a shorter value with it`,
          );
        }
      }
      for (const n of p.notes ?? []) {
        if (!n.id) continue;
        if (!e.notes.some((x) => x.id === n.id)) bad.push(`note ${n.id} is not on ${p.id}`);
        if (removing.has(n.id)) bad.push(`note ${n.id} is both changed and removed`);
      }
      for (const id of p.remove ?? []) {
        if (id === preferredName) bad.push(`name ${id} is ${p.id}'s preferred name, which cannot be removed, only changed`);
        else if (!facts.some((r) => r.id === id) && !names.some((x) => x.id === id) && !e.notes.some((x) => x.id === id)) {
          bad.push(`${id} is not a fact, name or note on ${p.id}`);
        }
      }
    }
    if (bad.length > 0) refuse(`${bad.join("; ")}. user_tree_read gives every id on a saved person.`);
  }

  // ─── Writes ───────────────────────────────────────────────────────────

  private stop(reason: string): void {
    if (this.stopped) return;
    this.stopped = reason;
    this.notes.push(`The save stopped: ${reason}. What is listed as not sent was not sent.`);
  }

  /** One write, recorded in the answer by what became of it. Never throws. */
  private async write(
    person: string,
    what: string,
    req: WriteRequest,
    landed?: () => Promise<boolean>,
  ): Promise<WriteOutcome | undefined> {
    if (this.stopped) {
      this.notSent.push({ person, what, reason: this.stopped });
      return undefined;
    }
    let out: WriteOutcome;
    try {
      out = landed ? await this.w.sendChecked(req, landed) : await this.w.send(req);
    } catch (e) {
      this.stop(message(e));
      this.notSent.push({ person, what, reason: this.stopped! });
      return undefined;
    }
    if (out.kind === "refused") this.refused.push({ person, what, reason: out.reason });
    else if (out.kind === "lost") this.unconfirmed.push({ person, what, reason: out.reason });
    else if (out.kind === "notSent") this.notSent.push({ person, what, reason: out.reason });
    this.applyToModel(person, req, out);
    return out;
  }

  /**
   * What a write did to a named person: an update answers with each name and fact
   * it wrote and that one's id (measured), a delete with nothing. A write whose
   * answer does not say what it wrote marks the person to be read for the answer.
   */
  private applyToModel(pid: string, req: WriteRequest, out: WriteOutcome): void {
    const m = this.models.get(pid);
    if (!m || req.media === GX_MEDIA) return;
    if (out.kind === "lost" || (out.kind === "refused" && ((req.body as PersonBody | undefined)?.persons?.[0]?.facts?.length ?? 0) > 1)) {
      m.dirty = true;
      return;
    }
    if (out.kind !== "ok") return;
    const p = m.person;
    if (req.method === "DELETE") {
      const id = decodeURIComponent(req.path.split("/").pop() ?? "");
      if (req.path.includes("/conclusions/")) {
        p.facts = (p.facts ?? []).filter((f) => f.id !== id);
        p.names = (p.names ?? []).filter((n) => n.id !== id);
      } else if (req.path.includes("/tree-person-reference/")) {
        p["tree-person-references"] = (p["tree-person-references"] ?? []).filter((r) => r.id !== id);
      }
      return;
    }
    const sent = (req.body as PersonBody | undefined)?.persons?.[0];
    if (!sent) return;
    const answered = out.body?.persons?.[0];
    if ((sent.facts?.length || sent.names?.length) && !answered) {
      m.dirty = true;
      return;
    }
    if (sent.gender) p.gender = sent.gender;
    if (sent["tree-person-references"]) p["tree-person-references"] = sent["tree-person-references"];
    const upsert = <T extends { id?: string }>(into: T[], item: T, id: string | undefined): void => {
      if (!id) {
        m.dirty = true;
        return;
      }
      const i = into.findIndex((x) => x.id === id);
      if (i >= 0) into[i] = { ...item, id };
      else into.push({ ...item, id });
    };
    (sent.facts ?? []).forEach((f, i) => {
      const a = answered?.facts?.[i];
      upsert((p.facts ??= []), { ...f, ...(a ?? {}) }, a?.id ?? f.id);
    });
    (sent.names ?? []).forEach((n, i) => {
      const a = answered?.names?.[i];
      if (n.preferred === true) for (const x of p.names ?? []) if (x.id !== (a?.id ?? n.id)) delete x.preferred;
      upsert((p.names ??= []), { ...n, ...(a ?? {}) }, a?.id ?? n.id);
    });
  }

  private skip(person: string, what: string, reason: string): void {
    this.notSent.push({ person, what, reason });
  }

  private async reread(pid: string): Promise<TreePersonRead | null> {
    return readTreePerson(this.principal, pid, this.deadline);
  }

  // ─── People ───────────────────────────────────────────────────────────

  private async createPeople(): Promise<void> {
    const fresh = this.input.persons.filter((p) => !p.id);
    if (fresh.length === 0) return;
    let madeTree = false;
    if (!this.tree) {
      try {
        const made = await createResearchTree(this.w, this.groupId);
        this.tree = { groupId: made.groupId, treeId: made.treeId };
        madeTree = true;
        if (!made.linked) this.notes.push("FamilySearch had not yet listed the new tree in its group when the save went on.");
      } catch (e) {
        if (!this.w.sent) throw e;
        if (e instanceof TreeCreateLost) {
          this.unconfirmed.push({ what: e.what, reason: e.message });
          this.stop(`${e.what} got no answer`);
        } else {
          this.stop(message(e));
        }
        for (const p of fresh) {
          this.skip(label(p), "the new person", this.stopped!);
          this.skipDependents(p, this.stopped!);
        }
        return;
      }
    }
    const treeId = this.tree.treeId;
    const reached = new Set<UserTreeSavePerson>();
    for (const p of fresh) {
      reached.add(p);
      const id = await this.createPerson(p, treeId);
      if (id) this.created.set(p, id);
      if (this.stopped) break;
    }
    // A tree is un-hidden once a person is confirmed in it; until then it stays
    // hidden, and the next save that adds a person tries again.
    const first = [...this.created.values()][0];
    let problem: UnhideProblem | undefined = first ? undefined : { reason: "no person was confirmed saved in it", mayBePublic: false };
    if (first) {
      try {
        problem = await unhideTree(this.w, treeId, first);
      } catch (e) {
        problem = { reason: message(e), mayBePublic: false };
      }
      if (problem) {
        this.notes.push(
          problem.mayBePublic
            ? `The tree may not have been made public: ${problem.reason}. The next save that adds a person makes sure.`
            : `The tree was not made public: ${problem.reason}. The next save that adds a person tries again.`,
        );
      }
    }
    if (madeTree) {
      const state = problem?.mayBePublic
        ? `It may already be public: the change that makes it public got no answer (${problem.reason}), and the next save that adds a person makes sure.`
        : `It is still hidden (${problem?.reason}): the next save that adds a person makes it public.`;
      this.treeCreated = problem
        ? "This call made a tree named AI Research in the researcher's FamilySearch account, to keep what " +
          `this research finds. ${state} Tell the researcher: once public, its living people are hidden from ` +
          "everyone but them, and every conversation adds to it. Renaming it makes the next save start a new one."
        : "This call made a tree named AI Research in the researcher's FamilySearch account, to keep " +
          "what this research finds. Tell the researcher: it is public on FamilySearch, its living people " +
          "are hidden from everyone but them, and every conversation adds to it. Renaming it makes the " +
          "next save start a new one.";
    }
    // People the loop never reached once the save stopped.
    for (const p of fresh) {
      if (reached.has(p) || this.stopped === undefined) continue;
      const who = label(p);
      this.skip(who, "the new person", this.stopped);
      this.skipDependents(p, this.stopped);
    }
  }

  /** Rule 2: the create names the tree in its body. A create that answers with an id keeps the person. */
  private async createPerson(p: UserTreeSavePerson, treeId: string): Promise<string | undefined> {
    const who = label(p);
    if (this.stopped) {
      this.skip(who, "the new person", this.stopped);
      this.skipDependents(p, this.stopped);
      return undefined;
    }
    const facts: Array<{ fact: UserTreeSaveFact; fsLabel: string }> = [];
    for (const f of p.facts ?? []) {
      if (residenceWithDateOnly(f)) {
        this.skip(who, factWhat(f), RESIDENCE_REASON);
        continue;
      }
      facts.push({ fact: f, fsLabel: f.type! });
    }
    // One of each vital kind is the main one (`preferred: true`, else the first);
    // every other is an alternate, sent after it: a second real Birth in the same
    // create would replace the first.
    for (const kind of ["Burial", "Death", "Christening", "Birth"] as const) {
      const ofKind = facts.filter((x) => x.fact.type === kind);
      const main = ofKind.find((x) => x.fact.preferred === true) ?? ofKind[0];
      for (const x of ofKind) if (x !== main) x.fsLabel = alternateLabel(kind);
      if (main) {
        facts.splice(facts.indexOf(main), 1);
        facts.unshift(main);
      }
    }
    const context = placesOf(p.facts ?? []);
    const preferredAt = Math.max(0, (p.names ?? []).findIndex((n) => n.preferred === true));
    const deceased = isDeceased(
      facts.map((x) => ({ label: x.fsLabel, ...(x.fact.date ? { date: x.fact.date } : {}) })),
      [],
      this.thisYear,
    );
    const body = {
      persons: [
        {
          personInfo: [{ treeId }],
          living: !deceased,
          gender: { type: GX + p.gender },
          names: (p.names ?? []).map((n, i) => nameBody({ ...n, preferred: i === preferredAt })),
          facts: await Promise.all(facts.map((x) => this.factBody(x.fact, x.fsLabel, context))),
        },
      ],
    };
    if (this.stopped) {
      this.skip(who, "the new person", this.stopped);
      return undefined;
    }
    let out: WriteOutcome;
    try {
      out = await this.w.send({ method: "POST", path: "/platform/tree/persons", body });
    } catch (e) {
      this.stop(message(e));
      this.skip(who, "the new person", this.stopped!);
      return undefined;
    }
    let id: string | undefined;
    if (out.kind === "ok") id = out.entityId;
    if (out.kind === "refused") {
      this.refused.push({ person: who, what: "the new person", reason: out.reason });
      this.skipDependents(p, "the person was not created");
      return undefined;
    }
    if (out.kind === "notSent") {
      this.skip(who, "the new person", out.reason);
      this.skipDependents(p, "the person was not created");
      return undefined;
    }
    if (!id) {
      // A create is never sent again, and what depends on the person is not sent.
      this.unconfirmed.push({
        person: who,
        what: "the new person",
        reason:
          "sent once with no answer, so it was not sent again. Look for them with user_tree_find: if they " +
          "are there, save the rest onto that id; do not add them again.",
      });
      this.skipDependents(p, "the person's create was not confirmed");
      return undefined;
    }
    if (p.family_tree_id) await this.link(who, id, p.family_tree_id, undefined);
    return id;
  }

  private skipDependents(p: UserTreeSavePerson, reason: string): void {
    const who = label(p);
    if (p.family_tree_id) this.skip(who, `the link to Family Tree person ${p.family_tree_id}`, reason);
    for (const n of p.notes ?? []) this.skip(who, `the note "${n.title}"`, reason);
  }

  /** `family_tree_id`: a `tree-person-references` entry, on an update (it is dropped in a create). */
  private async link(who: string, pid: string, ftid: string, oldRef: string | undefined): Promise<void> {
    const out = await this.write(
      who,
      `the link to Family Tree person ${ftid}`,
      {
        method: "POST",
        path: `/platform/tree/persons/${encodeURIComponent(pid)}`,
        body: { persons: [{ id: pid, "tree-person-references": [{ treePerson: { resourceId: ftid } }] }] },
      },
      async () => {
        const r = await this.reread(pid);
        return (r?.person["tree-person-references"] ?? []).some((x) => x.treePerson?.resourceId === ftid);
      },
    );
    if (out?.kind === "ok" && oldRef) {
      this.removals.push({
        pid,
        id: oldRef,
        what: "the earlier Family Tree link",
        path: `/platform/tree/persons/${encodeURIComponent(pid)}/tree-person-reference/${encodeURIComponent(oldRef)}`,
        after: out,
      });
    }
  }

  // ─── A saved person's names, facts and gender ─────────────────────────

  private async updatePerson(p: UserTreeSavePerson): Promise<void> {
    const pid = p.id!;
    const e = this.existing.get(pid)!;
    const person = e.read.person;
    const path = `/platform/tree/persons/${encodeURIComponent(pid)}`;
    const preIds = new Set([...(person.names ?? []), ...(person.facts ?? [])].map((x) => x.id).filter(Boolean));

    if (p.gender && person.gender?.type !== GX + p.gender) {
      await this.write(pid, `gender ${p.gender}`, { method: "POST", path, body: { persons: [{ id: pid, gender: { type: GX + p.gender } }] } }, async () => {
        return (await this.reread(pid))?.person.gender?.type === GX + p.gender;
      });
    }

    const preferredName = (person.names ?? []).find((x) => x.preferred === true && x.id);
    for (const n of p.names ?? []) {
      const old = n.id ? (person.names ?? []).find((x) => x.id === n.id) : undefined;
      const parts = old ? partsOf(old) : { given: "", surname: "" };
      const given = n.given ?? parts.given;
      const surname = n.surname ?? parts.surname;
      const type = n.type ?? (old?.type ? factLabel(old.type) : "BirthName");
      if (n.preferred === true && old?.preferred !== true && preferredName) {
        await this.movePreferredName(pid, path, preferredName, old, { given, surname, type }, preIds);
        continue;
      }
      const body = nameBody({
        ...(n.id ? { id: n.id } : {}),
        given,
        surname,
        type,
        preferred: old?.preferred === true,
      });
      const what = `the name ${`${given} ${surname}`.trim()}`;
      const sameName = (x: GedcomXName) => {
        const q = partsOf(x);
        return q.given === given && q.surname === surname;
      };
      const out = await this.write(pid, what, { method: "POST", path, body: { persons: [{ id: pid, names: [body] }] } }, async () => {
        const r = await this.reread(pid);
        return (r?.person.names ?? []).some((x) => (n.id ? x.id === n.id : !preIds.has(x.id)) && sameName(x));
      });
      if (!n.id && out?.kind === "ok") this.expect(pid, { kind: "name", what, match: (x) => !preIds.has(x.id) && sameName(x as GedcomXName) });
    }

    await this.updateFacts(p, e, preIds);
    if (p.family_tree_id && familyTreeIdOf(person) !== p.family_tree_id) {
      const oldRef = (person["tree-person-references"] ?? []).find((r) => r.id)?.id;
      await this.link(pid, pid, p.family_tree_id, oldRef);
    }
  }

  /**
   * A name sent with `preferred: true` is written into the preferred name, which
   * keeps its id, whatever id it was sent with (measured: dev/try-user-tree.ts,
   * 2026-12-10). So moving the preferred name is three writes: the new content into
   * the preferred name's id, the former preferred name added back as an alternate,
   * and the old alternate deleted.
   */
  private async movePreferredName(
    pid: string,
    path: string,
    preferred: GedcomXName,
    alt: GedcomXName | undefined,
    to: { given: string; surname: string; type: string },
    preIds: Set<string | undefined>,
  ): Promise<void> {
    const was = partsOf(preferred);
    const wasType = preferred.type ? factLabel(preferred.type) : "BirthName";
    const toText = `${to.given} ${to.surname}`.trim();
    const wasText = `${was.given} ${was.surname}`.trim();
    const moveWhat = `the name ${toText}, made the preferred one`;
    const sameAsWas = (x: GedcomXName) => partsOf(x).given === was.given && partsOf(x).surname === was.surname;
    const textChanges = !(was.given === to.given && was.surname === to.surname);

    // The former preferred name is kept, as an alternate, before anything takes
    // its place, and the read after shows it kept as a name of its own: a second
    // copy FamilySearch folded into the first would be lost by the overwrite.
    if (textChanges) {
      const kept = await this.write(
        pid,
        `the former preferred name ${wasText}, kept as an alternate`,
        { method: "POST", path, body: { persons: [{ id: pid, names: [nameBody({ given: was.given, surname: was.surname, type: wasType })] }] } },
        async () => ((await this.reread(pid))?.person.names ?? []).some((x) => !preIds.has(x.id) && sameAsWas(x)),
      );
      if (kept?.kind !== "ok") {
        if (kept) this.skip(pid, moveWhat, `the former preferred name ${wasText} could not be kept as an alternate`);
        return;
      }
      // The update names the name it wrote: a new id is a name of its own. A write
      // confirmed by a read was found under a new id.
      const keptId = kept.body?.persons?.[0]?.names?.[0]?.id;
      const held = kept.confirmedByRead === true || (keptId !== undefined && !preIds.has(keptId));
      if (!held) {
        this.skip(pid, moveWhat, `FamilySearch did not keep ${wasText} as a separate alternate name, so the preferred name was left as it was`);
        return;
      }
      this.expect(pid, {
        kind: "name",
        what: `${wasText} (the former preferred name, kept as an alternate)`,
        match: (x) => !preIds.has(x.id) && sameAsWas(x as GedcomXName),
      });
    }

    const out = await this.write(
      pid,
      moveWhat,
      { method: "POST", path, body: { persons: [{ id: pid, names: [nameBody({ id: preferred.id, ...to, preferred: true })] }] } },
      async () => {
        const r = await this.reread(pid);
        const now = (r?.person.names ?? []).find((x) => x.id === preferred.id);
        return now !== undefined && partsOf(now).given === to.given && partsOf(now).surname === to.surname;
      },
    );
    if (out?.kind !== "ok") return;
    this.assign(pid, { kind: "name", id: preferred.id!, what: `${toText} (now the preferred name${alt?.id ? `; it was ${alt.id}` : ""})` });
    if (alt?.id) this.queueNameRemoval(pid, path, alt, out);
  }

  private queueNameRemoval(pid: string, path: string, alt: GedcomXName, after: WriteOutcome): void {
    const q = partsOf(alt);
    this.removals.push({
      pid,
      id: alt.id!,
      what: `the alternate name ${`${q.given} ${q.surname}`.trim()} ${alt.id}, now the preferred one`,
      path: `${path}/conclusions/${encodeURIComponent(alt.id!)}`,
      after,
    });
  }

  private async updateFacts(p: UserTreeSavePerson, e: Existing, preIds: Set<string | undefined>): Promise<void> {
    const pid = p.id!;
    const person = e.read.person;
    const path = `/platform/tree/persons/${encodeURIComponent(pid)}`;
    const facts = rows(person);
    const removing = new Set(p.remove ?? []);
    const sent = p.facts ?? [];
    if (sent.length === 0 && ![...removing].some((id) => facts.some((r) => r.id === id))) {
      this.queueOtherRemovals(p, e);
      return;
    }
    const context = [...placesOf(sent), ...facts.map((r) => r.raw.place?.original).filter((s): s is string => !!s)];

    // What the person will hold, for the living rule.
    const kept = facts.filter((r) => !removing.has(r.id));
    const plans = new Map<VitalKind, VitalPlan>();
    for (const kind of ["Birth", "Christening", "Death", "Burial"] as const) plans.set(kind, planVital(kind, facts, sent, removing));
    const finalFacts: LivingFact[] = [
      ...kept.map((r) => {
        const change = sent.find((f) => f.id === r.id);
        const date = change?.date ?? r.raw.date?.original;
        return { label: r.label, ...(date ? { date } : {}) };
      }),
      ...sent.filter((f) => !f.id).map((f) => ({ label: f.type!, ...(f.date ? { date: f.date } : {}) })),
    ];
    const death = plans.get("Death")!;
    const realDeathAfter = death.first !== undefined;
    const deathRemoved = death.main !== undefined && removing.has(death.main.id) && death.first === undefined;
    if (!familyTreeIdOf(person) && !realDeathAfter) {
      const deceased = isDeceased(finalFacts, coupleYearsOf(e.read), this.thisYear);
      if (deceased && (person.living === true || deathRemoved)) {
        // The one change FamilySearch reads: a Death fact with no date.
        death.first = { source: "new", entry: { type: "Death" } };
        death.addedByRule = true;
      }
    }

    // Non-vital facts: changed, then new.
    for (const f of sent) {
      const row = f.id ? facts.find((r) => r.id === f.id) : undefined;
      if (row ? kindOfRow(row) !== undefined : vitalKind(f.type!) !== undefined) continue;
      const values = merged(row, f);
      const type = f.type ?? row!.label;
      if (residenceWithDateOnly({ type, ...values })) {
        this.skip(pid, factWhat({ type, ...values }), RESIDENCE_REASON);
        continue;
      }
      await this.sendFact(pid, path, { id: f.id, type, ...values }, type, context, preIds);
    }

    // The vitals, one kind at a time (spec, "The main one of a kind").
    for (const [kind, plan] of plans) await this.applyVital(pid, path, kind, plan, context, preIds);

    this.queueOtherRemovals(p, e);
  }

  /**
   * Several facts in ONE update, in order (a swap). The write is checked, when its
   * answer is lost, by every fact being there; a new one is remembered so the
   * answer can give its id.
   */
  private async sendFacts(
    pid: string,
    path: string,
    items: Array<{ f: { id?: string; type: string } & FactValues; fsLabel: string }>,
    what: string,
    context: string[],
    preIds: Set<string | undefined>,
  ): Promise<WriteOutcome | undefined> {
    const bodies = await Promise.all(items.map((x) => this.factBody({ ...x.f }, x.fsLabel, context)));
    const checks = items.map((x, i) => {
      const fsType = userTreeFactType(x.fsLabel);
      const date = bodies[i].date?.original;
      const place = bodies[i].place?.original;
      const same = (y: FSFact) => y.type === fsType && y.date?.original === date && y.place?.original === place && storedValue(y) === (x.f.value || undefined);
      return { id: x.f.id, same };
    });
    const out = await this.write(pid, what, { method: "POST", path, body: { persons: [{ id: pid, facts: bodies }] } }, async () => {
      const r = await this.reread(pid);
      const facts = r?.person.facts ?? [];
      return checks.every((c) => facts.some((y) => (c.id ? y.id === c.id : !preIds.has(y.id)) && c.same(y)));
    });
    if (out?.kind === "ok") {
      for (const c of checks) {
        if (!c.id) this.expect(pid, { kind: "fact", what, match: (y) => !preIds.has(y.id) && c.same(y as FSFact) });
      }
    }
    return out;
  }

  /** Sends one fact; a new one is remembered so the answer can give its id. */
  private async sendFact(
    pid: string,
    path: string,
    f: { id?: string } & FactValues & { type: string },
    fsLabel: string,
    context: string[],
    preIds: Set<string | undefined>,
    knownId?: string,
    whatOverride?: string,
  ): Promise<WriteOutcome | undefined> {
    const body = await this.factBody({ ...f }, fsLabel, context);
    const what = whatOverride ?? factWhat(f);
    const fsType = userTreeFactType(fsLabel);
    const date = body.date?.original;
    const place = body.place?.original;
    const same = (x: FSFact) =>
      x.type === fsType && x.date?.original === date && x.place?.original === place && storedValue(x) === (f.value || undefined);
    const out = await this.write(pid, what, { method: "POST", path, body: { persons: [{ id: pid, facts: [body] }] } }, async () => {
      const r = await this.reread(pid);
      return (r?.person.facts ?? []).some((x) => (f.id ? x.id === f.id : true) && same(x));
    });
    if (!f.id && out?.kind === "ok") {
      this.expect(pid, { kind: "fact", what, match: (x) => (knownId ? x.id === knownId : !preIds.has(x.id)) && same(x as FSFact), knownId });
    }
    return out;
  }

  /**
   * One kind of vital (spec, "The main one of a kind"). A change of which fact is
   * the main one is ONE update carrying both facts whole, each under its own id:
   * the main one first, as the alternate type, then the new main one as the real
   * type. Sent apart, or the alternate first, the real type is written over the
   * main one (measured).
   */
  private async applyVital(
    pid: string,
    path: string,
    kind: VitalKind,
    plan: VitalPlan,
    context: string[],
    preIds: Set<string | undefined>,
  ): Promise<void> {
    const { main, first, mainRemoved } = plan;
    let firstOut: WriteOutcome | undefined;

    if (first?.source === "alt") {
      firstOut = await this.swap(pid, path, kind, plan, first, context);
    } else if (first?.source === "new") {
      const values = merged(undefined, first.entry);
      const what = plan.addedByRule ? `${kind} with no date (the person is deceased by the living rule)` : factWhat({ type: kind, ...values });
      if (main && !mainRemoved && !plan.mainEmpty) {
        // The main one becomes an alternate and the new one the main one, in one update.
        const mainValues = merged(main, plan.mainChange);
        firstOut = await this.sendFacts(
          pid,
          path,
          [
            { f: { id: main.id, type: kind, ...mainValues }, fsLabel: alternateLabel(kind) },
            { f: { type: kind, ...values }, fsLabel: kind },
          ],
          `${what} (made the main one; ${main.id} is now an alternate)`,
          context,
          preIds,
        );
        if (firstOut?.kind === "refused") await this.putBack(pid, path, kind, main, undefined, context);
      } else {
        // Sent with no id, the real fact takes the main one's place, keeping its id (measured).
        firstOut = await this.sendFact(pid, path, { type: kind, ...values }, kind, context, preIds, main?.id, what);
      }
    } else if (first?.source === "main" && plan.mainChange) {
      await this.sendFact(pid, path, { id: main!.id, type: kind, ...merged(main, plan.mainChange) }, kind, context, preIds);
    }

    for (const f of plan.others) await this.sendFact(pid, path, { type: kind, ...merged(undefined, f) }, alternateLabel(kind), context, preIds);
    for (const { alt, change } of plan.altChanges) {
      await this.sendFact(pid, path, { id: alt.id, type: kind, ...merged(alt, change) }, alternateLabel(kind), context, preIds);
    }

    // Removals: the main one is never deleted when something took its place in it.
    const dropMain = main !== undefined && (mainRemoved || (first?.source === "alt" && plan.mainEmpty === true));
    if (main && dropMain) {
      if (first === undefined) {
        this.removals.push({ pid, id: main.id, what: factWhat({ type: kind, ...merged(main, undefined) }), path: `${path}/conclusions/${encodeURIComponent(main.id)}` });
      } else if (first.source === "alt") {
        // Swapped first, so the person is never without a main one; then the former main one goes.
        if (firstOut?.kind === "ok") {
          this.removals.push({
            pid,
            id: main.id,
            what: `${factWhat({ type: `${kind} (alternate)`, ...merged(main, undefined) })}, the former main one`,
            path: `${path}/conclusions/${encodeURIComponent(main.id)}`,
            after: firstOut,
          });
        } else {
          this.skip(pid, `the removal of ${kind} ${main.id}`, `the ${kind} that was to take its place ${notSaved(firstOut)}`);
        }
      } else if (firstOut?.kind !== "ok") {
        this.skip(pid, `the removal of ${kind} ${main.id}`, `the ${kind} that was to take its place ${notSaved(firstOut)}`);
      }
    }
    for (const alt of plan.removedAlts) {
      this.removals.push({ pid, id: alt.id, what: factWhat({ type: `${kind} (alternate)`, ...merged(alt, undefined) }), path: `${path}/conclusions/${encodeURIComponent(alt.id)}` });
    }
  }

  /**
   * An alternate made the main one: one update, the main one whole as the
   * alternate type first, the alternate whole as the real type second. Each keeps
   * its id. An update is not all or nothing (measured), so after one that is
   * refused the person is read, and a former main one left as an alternate with
   * nothing holding the real type is put back.
   */
  private async swap(
    pid: string,
    path: string,
    kind: VitalKind,
    plan: VitalPlan,
    first: Extract<First, { source: "alt" }>,
    context: string[],
  ): Promise<WriteOutcome | undefined> {
    const { main } = plan;
    const alt = first.alt;
    const altValues = merged(alt, first.entry);
    const what = `${factWhat({ type: kind, ...altValues })} (made the main one; it was an alternate, ${alt.id})`;
    const items: Array<{ f: { id?: string; type: string } & FactValues; fsLabel: string }> = [];
    if (main) items.push({ f: { id: main.id, type: kind, ...merged(main, plan.mainChange) }, fsLabel: alternateLabel(kind) });
    items.push({ f: { id: alt.id, type: kind, ...altValues }, fsLabel: kind });
    const out = await this.sendFacts(pid, path, items, what, context, new Set());
    if (out?.kind === "refused" && main) await this.putBack(pid, path, kind, main, alt.id, context);
    return out;
  }

  /**
   * After an update that made the main one an alternate is refused: the update may
   * be half done (measured), so the person is read, and a former main one left as
   * an alternate with nothing holding the real type is sent back under it, whole.
   */
  private async putBack(pid: string, path: string, kind: VitalKind, main: Row, otherId: string | undefined, context: string[]): Promise<void> {
    let now: FSFact[] = [];
    try {
      now = (await this.reread(pid))?.person.facts ?? [];
    } catch (e) {
      this.notes.push(`${pid}: the change of the main ${kind} was refused, and the person could not be read to check it was not half done (${message(e)}).`);
      return;
    }
    const mainNow = now.find((x) => x.id === main.id);
    const realHeld = now.some((x) => factLabel(x.type) === kind);
    if (!mainNow || alternateKind(factLabel(mainNow.type)) !== kind || realHeld) return;
    const back = await this.sendFacts(
      pid,
      path,
      [{ f: { id: main.id, type: kind, ...merged(main, undefined) }, fsLabel: kind }],
      `${kind} ${main.id}, put back as the main one after the refused change`,
      context,
      new Set(),
    );
    if (back?.kind !== "ok") {
      const ids = otherId ? `${main.id} and ${otherId} are both alternates` : `${main.id} is an alternate`;
      this.notes.push(
        `${pid}: the change of the main ${kind} was refused half done, and ${kind} ${main.id} could not be put back: ` +
          `${ids} and nothing is the main ${kind}` +
          (kind === "Death" ? ", so the person now reads as living." : "."),
      );
    }
  }

  /** Removals of facts that are not vitals, of alternate names, and of notes. */
  private queueOtherRemovals(p: UserTreeSavePerson, e: Existing): void {
    const pid = p.id!;
    const base = `/platform/tree/persons/${encodeURIComponent(pid)}`;
    const facts = rows(e.read.person);
    for (const id of p.remove ?? []) {
      const row = facts.find((r) => r.id === id);
      if (row) {
        if (kindOfRow(row) === undefined) {
          this.removals.push({ pid, id, what: factWhat({ type: row.label, ...merged(row, undefined) }), path: `${base}/conclusions/${encodeURIComponent(id)}` });
        }
        continue;
      }
      const name = (e.read.person.names ?? []).find((n) => n.id === id);
      if (name) {
        const q = partsOf(name);
        this.removals.push({ pid, id, what: `the name ${`${q.given} ${q.surname}`.trim()}`, path: `${base}/conclusions/${encodeURIComponent(id)}` });
        continue;
      }
      const note = e.notes.find((n) => n.id === id);
      if (note) {
        this.removals.push({ pid, id, what: `the note "${note.subject}"`, path: `${base}/notes/${encodeURIComponent(id)}`, media: GX_MEDIA });
      }
    }
  }

  // ─── Notes ────────────────────────────────────────────────────────────

  private async saveNotes(p: UserTreeSavePerson): Promise<void> {
    if (!p.notes?.length) return;
    const pid = p.id ?? this.created.get(p);
    if (!pid) return;
    const base = `/platform/tree/persons/${encodeURIComponent(pid)}/notes`;
    const old = p.id ? this.existing.get(p.id)!.notes : [];
    for (const n of p.notes) {
      const was = n.id ? old.find((x) => x.id === n.id) : undefined;
      const subject = n.title ?? was?.subject ?? "";
      const text = n.text ?? was?.text ?? "";
      const note = { ...(n.id ? { id: n.id } : {}), subject, text };
      const out = await this.write(
        pid,
        `the note "${subject}"`,
        { method: "POST", path: n.id ? `${base}/${encodeURIComponent(n.id)}` : base, media: GX_MEDIA, body: { persons: [{ notes: [note] }] } },
        async () => {
          const now = await readPersonNotes(this.principal, pid, this.deadline);
          return now.some((x) => (n.id ? x.id === n.id : !old.some((o) => o.id === x.id)) && x.subject === subject && x.text === text);
        },
      );
      if (out?.kind !== "ok") continue;
      const id = n.id ?? out.entityId;
      if (!id) continue;
      if (!n.id) this.assign(pid, { kind: "note", id, what: subject });
      const written = this.writtenNotes.get(pid) ?? [];
      written.push({ id, title: subject });
      this.writtenNotes.set(pid, written);
    }
  }

  // ─── Removals ─────────────────────────────────────────────────────────

  private async remove(): Promise<void> {
    for (const r of this.removals) {
      const after = await r.after;
      if (r.after !== undefined && after?.kind !== "ok") {
        this.skip(r.pid, `the removal of ${r.what}`, `what it waited on ${notSaved(after)}`);
        continue;
      }
      await this.write(r.pid, `the removal of ${r.what}`, { method: "DELETE", path: r.path, reason: DELETE_REASON, ...(r.media ? { media: r.media } : {}) }, async () => {
        if (r.media === GX_MEDIA) return !(await readPersonNotes(this.principal, r.pid, this.deadline)).some((n) => n.id === r.id);
        const read = await this.reread(r.pid);
        const p = read?.person;
        return !!p && ![...(p.facts ?? []), ...(p.names ?? []), ...(p["tree-person-references"] ?? [])].some((x) => x.id === r.id);
      });
    }
    for (const pid of this.input.removePersonIds) {
      const out = await this.write(pid, `the removal of person ${pid}`, { method: "DELETE", path: `/platform/tree/persons/${encodeURIComponent(pid)}`, reason: DELETE_REASON }, async () => (await this.reread(pid)) === null);
      if (out?.kind === "ok") this.removedPersons.push(pid);
    }
  }

  // ─── The answer ───────────────────────────────────────────────────────

  private expect(pid: string, e: Expected): void {
    const list = this.expected.get(pid) ?? [];
    list.push(e);
    this.expected.set(pid, list);
  }

  private assign(pid: string, a: UserTreeAssignedId): void {
    const list = this.assigned.get(pid) ?? [];
    if (!list.some((x) => x.id === a.id && x.kind === a.kind)) list.push(a);
    this.assigned.set(pid, list);
  }

  /**
   * Each person the call named or made. A person this save created is read once,
   * after their last write; a person the call named is built from rule 1's read
   * and each write's answer, and read only when a write's answer did not say what
   * it wrote.
   */
  private async answerPersons(): Promise<UserTreeSavedPerson[]> {
    const out: UserTreeSavedPerson[] = [];
    for (const p of this.input.persons) {
      const pid = p.id ?? this.created.get(p);
      if (!pid) continue;
      const model = p.id ? this.models.get(p.id) : undefined;
      let person: FSUserTreePerson | undefined;
      let living: boolean;
      if (model && !model.dirty) {
        person = model.person;
        const hasDeath = (person.facts ?? []).some((f) => factLabel(f.type) === "Death");
        living = hasDeath ? false : model.hadDeath ? true : model.living;
      } else {
        let read: TreePersonRead | null = null;
        try {
          read = await this.reread(pid);
        } catch (e) {
          this.notes.push(`${pid} was not read back after the save (${message(e)}); user_tree_read gives them as saved.`);
        }
        if (!read) {
          if (!this.notes.some((n) => n.startsWith(`${pid} was not read back`))) {
            this.notes.push(`${pid} was not read back after the save (FamilySearch returned no person); its entry here gives only the id, so user_tree_read gives them as saved.`);
          }
          out.push({ id: pid, ...(p.key ? { key: p.key } : {}), created: !p.id, living: false, gender: p.gender ?? "Unknown", names: [] });
          continue;
        }
        person = read.person;
        living = person.living === true;
      }
      const ids = this.matchExpected(pid, person);
      const saved: UserTreeSavedPerson = {
        id: pid,
        ...(p.key ? { key: p.key } : {}),
        created: !p.id,
        living,
        gender: factLabel(person.gender?.type) || "Unknown",
        names: namesOf(person),
      };
      const facts = mainFirst((person.facts ?? []).map(factOf));
      if (facts.length > 0) saved.facts = facts;
      const notes = this.writtenNotes.get(pid) ?? [];
      if (notes.length > 0) saved.notes = notes;
      const ft = familyTreeIdOf(person);
      if (ft) saved.family_tree_id = ft;
      if (ids.length > 0) saved.ids = ids;
      out.push(saved);
    }
    return out;
  }

  private matchExpected(pid: string, person: FSUserTreePerson): UserTreeAssignedId[] {
    const claimed = new Set<string>();
    for (const e of this.expected.get(pid) ?? []) {
      const pool: Array<GedcomXName | FSFact> = e.kind === "name" ? (person.names ?? []) : (person.facts ?? []);
      const hit = pool.find((x) => x.id && !claimed.has(x.id) && e.match(x));
      if (hit?.id) {
        claimed.add(hit.id);
        this.assign(pid, { kind: e.kind, id: hit.id, what: e.what });
      }
    }
    return this.assigned.get(pid) ?? [];
  }

  // ─── Bodies ───────────────────────────────────────────────────────────

  /**
   * A fact as the tree takes it: its type, `date` as written, `place` with its link
   * when one resolves. A main birth, christening, death or burial keeps its `value`
   * in its reason, since FamilySearch drops a `value` there (measured).
   */
  private async factBody(f: { id?: string } & FactValues & { type?: string }, fsLabel: string, context: string[]): Promise<FSFact> {
    const inReason = isMainVitalType(userTreeFactType(fsLabel));
    const simplified: SimplifiedFact = { type: fsLabel, ...(f.id ? { id: f.id } : {}), ...(f.value && !inReason ? { value: f.value } : {}) };
    const gx: FSFact = toGedcomX({ persons: [{ facts: [simplified] }] }, { factType: userTreeFactType }).persons![0].facts![0];
    if (f.value && inReason) gx.attribution = { changeMessage: f.value };
    if (f.date && f.date.trim() !== "") gx.date = { original: f.date.trim() };
    if (f.place && f.place.trim() !== "") gx.place = await this.placeOf(f.place.trim(), context, f.date);
    return gx;
  }

  /**
   * `{original, description}` when the place resolver names one standard place,
   * else `{original}` alone. A place written as one name is resolved with the
   * person's other places as `contextPlaces`, and no record country.
   */
  private placeOf(text: string, context: string[], date: string | undefined): Promise<{ original: string; description?: string }> {
    const key = `${text}|${date ?? ""}|${context.join("|")}`;
    let hit = this.places.get(key);
    if (!hit) {
      hit = (async () => {
        try {
          const standard = await resolveStandardPlace(text, {
            contextPlaces: context.filter((c) => c !== text),
            ...(date ? { date } : {}),
          });
          if (!standard) return { original: text };
          const rep = await standardPlaceToRepId(standard);
          return rep ? { original: text, description: `${FS_API}/platform/places/description/${rep}` } : { original: text };
        } catch {
          return { original: text };
        }
      })();
      this.places.set(key, hit);
    }
    return hit;
  }
}

// ─── The main one of a kind ───────────────────────────────────────────────

type First =
  | { source: "main" }
  | { source: "new"; entry: UserTreeSaveFact }
  | { source: "alt"; alt: Row; entry?: UserTreeSaveFact };

interface VitalPlan {
  main?: Row;
  mainChange?: UserTreeSaveFact;
  mainRemoved: boolean;
  /** What takes first place, if anything. */
  first?: First;
  /** New facts of the kind that are not first: each an alternate. */
  others: UserTreeSaveFact[];
  altChanges: Array<{ alt: Row; change: UserTreeSaveFact }>;
  removedAlts: Row[];
  addedByRule?: boolean;
  /** The main one holds no date, place or value (FamilySearch's own undated Death). */
  mainEmpty?: boolean;
}

/**
 * Who holds first place for one vital kind after the save. Removals are counted
 * before new facts are placed: a removed main one is replaced in place by a new one,
 * or else by the first alternate left. `preferred: true` puts an entry first.
 */
function planVital(kind: VitalKind, facts: Row[], sent: UserTreeSaveFact[], removing: Set<string>): VitalPlan {
  const main = facts.find((r) => r.label === kind);
  const alts = facts.filter((r) => alternateKind(r.label) === kind);
  const ofKind = sent.filter((f) => (f.id ? facts.some((r) => r.id === f.id && kindOfRow(r) === kind) : f.type === kind));
  const mainChange = main ? ofKind.find((f) => f.id === main.id) : undefined;
  const news = ofKind.filter((f) => !f.id);
  const mainRemoved = main !== undefined && removing.has(main.id);
  const leftAlts = alts.filter((a) => !removing.has(a.id));
  const preferred = ofKind.find((f) => f.preferred === true && f.id !== main?.id);
  // An empty main one (a person created deceased gets an undated Death from
  // FamilySearch) is a placeholder: a new one of its kind takes its place.
  const mainEmpty =
    main !== undefined && !mainChange && !mainRemoved && !main.raw.date?.original && !main.raw.place?.original && !storedValue(main.raw);

  let first: First | undefined;
  if (preferred && preferred.id) first = { source: "alt", alt: alts.find((a) => a.id === preferred.id)!, entry: preferred };
  else if (preferred) first = { source: "new", entry: preferred };
  else if (main && !mainRemoved && !(mainEmpty && news.length > 0)) first = { source: "main" };
  else if (news.length > 0) first = { source: "new", entry: news[0] };
  else if (mainRemoved && leftAlts.length > 0) {
    const alt = leftAlts[0];
    first = { source: "alt", alt, ...(ofKind.find((f) => f.id === alt.id) ? { entry: ofKind.find((f) => f.id === alt.id) } : {}) };
  }
  const firstEntry = first && first.source !== "main" ? first.entry : undefined;
  const promotedAlt = first?.source === "alt" ? first.alt.id : undefined;
  return {
    ...(main ? { main } : {}),
    ...(mainChange ? { mainChange } : {}),
    mainRemoved,
    ...(mainEmpty ? { mainEmpty } : {}),
    ...(first ? { first } : {}),
    others: news.filter((f) => f !== firstEntry),
    altChanges: alts
      .filter((a) => a.id !== promotedAlt)
      .map((alt) => ({ alt, change: ofKind.find((f) => f.id === alt.id) }))
      .filter((x): x is { alt: Row; change: UserTreeSaveFact } => x.change !== undefined),
    removedAlts: alts.filter((a) => removing.has(a.id) && a.id !== promotedAlt),
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────

const RESIDENCE_REASON =
  "a Residence with a date and neither a place nor a value: FamilySearch refuses it, and in a new person the whole person with it. Add the place or a value.";

function residenceWithDateOnly(f: { type?: string } & FactValues): boolean {
  return f.type === "Residence" && !!f.date?.trim() && !f.place?.trim() && !f.value?.trim();
}

function rows(person: FSUserTreePerson): Row[] {
  return (person.facts ?? []).filter((f) => f.id).map((f) => ({ id: f.id!, label: factLabel(f.type), raw: f }));
}

/** The vital a stored fact belongs to, main or alternate. */
function kindOfRow(r: Row): VitalKind | undefined {
  return vitalKind(r.label) ?? alternateKind(r.label);
}

function kindOf(type: string): VitalKind | undefined {
  return vitalKind(canonicalFactType(type)) ?? alternateKind(type);
}

function displayType(label: string): string {
  return alternateKind(label) ?? label;
}

/** A stored fact's values with the fields sent laid over them. */
function merged(row: Row | undefined, sent: UserTreeSaveFact | undefined): FactValues {
  const date = sent?.date ?? row?.raw.date?.original;
  const place = sent?.place ?? row?.raw.place?.original;
  const value = sent?.value ?? (row ? storedValue(row.raw) : undefined);
  return { ...(date ? { date } : {}), ...(place ? { place } : {}), ...(value ? { value } : {}) };
}

function placesOf(facts: UserTreeSaveFact[]): string[] {
  return facts.map((f) => f.place?.trim()).filter((s): s is string => !!s);
}

function factWhat(f: { type?: string } & FactValues): string {
  return [f.type ?? "fact", f.date, f.place].filter(Boolean).join(", ") + (f.value ? `: ${f.value}` : "");
}

function label(p: UserTreeSavePerson): string {
  if (p.id) return p.id;
  if (p.key) return p.key;
  const n = p.names?.[0];
  return `${n?.given ?? ""} ${n?.surname ?? ""}`.trim() || "a new person";
}

function nameBody(n: UserTreeSaveName): GedcomXName {
  return toGedcomX({
    persons: [
      {
        names: [
          {
            ...(n.id ? { id: n.id } : {}),
            given: n.given ?? "",
            surname: n.surname ?? "",
            type: n.type ?? "BirthName",
            ...(n.preferred ? { preferred: true } : {}),
          },
        ],
      },
    ],
  }).persons![0].names![0];
}

function partsOf(n: GedcomXName): { given: string; surname: string } {
  const parts = n.nameForms?.[0]?.parts ?? [];
  const part = (t: string) =>
    parts
      .filter((x) => x.type === GX + t)
      .map((x) => x.value ?? "")
      .join(" ");
  return { given: part("Given"), surname: part("Surname") };
}

/** The preferred name first, marked `preferred: true` where there is more than one. */
function namesOf(p: FSUserTreePerson): UserTreeName[] {
  const names = [...(p.names ?? [])].sort((a, b) => Number(b.preferred === true) - Number(a.preferred === true));
  const several = names.length > 1;
  return names.map((n) => {
    const q = partsOf(n);
    return {
      ...(n.id ? { id: n.id } : {}),
      given: q.given,
      surname: q.surname,
      ...(n.type ? { type: factLabel(n.type) } : {}),
      ...(several && n.preferred === true ? { preferred: true } : {}),
    };
  });
}

function factOf(f: FSFact): UserTreeFact {
  const standard = f.place?.normalized?.[0]?.value;
  const std = f.date?.original ? stdDate(f.date.original) : "";
  return {
    ...(f.id ? { id: f.id } : {}),
    type: factLabel(f.type),
    ...(f.date?.original ? { date: f.date.original } : {}),
    ...(f.place?.original && f.place.original !== standard ? { place: f.place.original } : {}),
    ...(std ? { standard_date: std } : {}),
    ...(standard ? { standard_place: standard } : {}),
    ...(storedValue(f) ? { value: storedValue(f) } : {}),
  };
}

/** An update of a person, as this tool sends it. */
interface PersonBody {
  persons?: Array<{
    facts?: FSFact[];
    names?: GedcomXName[];
    gender?: FSUserTreePerson["gender"];
    "tree-person-references"?: FSUserTreePerson["tree-person-references"];
  }>;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
