// user_tree_save, part one: people, their names, facts and notes, and removals, in
// the researcher's own `AI Research` tree. Spec: docs/specs/user-tree-tools-spec.md,
// "user_tree_save", "Only the `AI Research` tree is written", "The tree",
// "People", "Notes" and "Writes that fail". Relationships, couple notes, sources
// and tags are issue #5188. The tool is not advertised until issue #5176.
//
// The two rules that keep every write inside the tree:
// 1. Every person the call names is read before anything is sent, and a person
//    whose read does not name the `AI Research` tree refuses the whole call. A
//    fact or name id must be on that person's read.
// 2. Every create of a person names the tree in its body. The person is read right
//    after the create, before anything else is sent for them, and one whose read
//    does not name the tree stops the save. Nothing deletes a person it just made.
//
// Nothing is read to see whether a write landed: an update answers with what it
// wrote, and the answer is built from rule 1's read, the read after each create and
// each write's answer. One lock for the researcher (`withSessionLock`) is held for
// the whole save. It never reads, sets or restores the session's current tree.

import type { Principal } from "../auth/principal.js";
import { RoutineAnswer } from "../tool-result.js";
import type { GedcomXName } from "../types/gedcomx.js";
import type { FSFact } from "../types/person-read.js";
import type {
  FSUserTreePerson,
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
import { pickNormalizedPlace, toGedcomX } from "../utils/gedcomx-convert.js";
import {
  countryConsistency,
  divisionContradiction,
  repIdToStandardPlace,
  resolveStandardPlace,
  standardPlaceToRepId,
} from "../utils/place-resolver.js";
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
  TreeCreateLost,
  TreeWriter,
  alternateKind,
  alternateLabel,
  canonicalFactType,
  createResearchTree,
  factLabel,
  isMainVitalType,
  readTreePerson,
  storedValue,
  treeIdOf,
  unhideTree,
  userTreeFactType,
  vitalKind,
  type TreePersonRead,
  type UnhideProblem,
  type VitalKind,
  type WriteOutcome,
  type WriteRequest,
} from "../utils/user-tree-write.js";
import { readPerson } from "./person-read.js";

/** "A save is sized to finish inside one tool call: at most 5 people a call." */
export const USER_TREE_SAVE_MAX_PERSONS = 5;
/** A note's text, under FamilySearch's own 10,240 (measured). */
export const USER_TREE_NOTE_MAX_CHARS = 10_000;
/** A fact's reason holds 2,000 characters, and a vital keeps its `value` there (measured). */
export const USER_TREE_VITAL_VALUE_MAX_CHARS = 2_000;
/** Time kept back from the writes for building the answer. */
const ANSWER_RESERVE_MS = 5_000;
/** "more than 110 years before this year" (spec, "Living"). */
const LIVING_SPAN_YEARS = 110;
const GX = "http://gedcomx.org/";
/** Simplified-GedcomX `gender`; tests/tools/user-tree-save.test.ts binds it to enums.schema.json. */
export const GENDERS = ["Male", "Female", "Unknown"] as const;
const DELETE_REASON = "Removed by the researcher's AI research assistant.";
const VITALS = ["Birth", "Christening", "Death", "Burial"] as const;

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
    "an `id` changes that entry, and only the fields sent, except a note, which is sent " +
    "whole with its `title` and `text`; one without is new. A person has one preferred " +
    "name, marked `preferred: true` when there are several: send `preferred: true` on " +
    "another to make it the preferred one. Send a fact's `id` with a new `type` to " +
    "change its type; its sources go with it. A person has at most one Birth, " +
    "Christening, Death and Burial, changed by its `id` like any fact. Other evidence " +
    "for one goes in `Birth (alternate)`, `Christening (alternate)`, `Death (alternate)` " +
    "or `Burial (alternate)`: to keep the Birth beside a new one, change its type to " +
    "`Birth (alternate)`; to promote an alternate, change its type to `Birth` and " +
    "change or remove the Birth. A save that would leave two of one is refused. A " +
    "person from Family Tree is brought in with user_tree_copy, not created here. Give " +
    "a new person a `key` so other entries in the same call can name it. Returns each " +
    "entry this call wrote, with its id; what was refused, unconfirmed or not sent, and " +
    "why; `warnings`; and `treeCreated` with what to tell the researcher when this call " +
    "made the tree. A save is not all-or-nothing: what was saved stays saved.",
  inputSchema: {
    type: "object" as const,
    properties: {
      persons: {
        type: "array",
        maxItems: USER_TREE_SAVE_MAX_PERSONS,
        description:
          "At most 5. Each: `id` or `key`; `gender`; `names` [{`id`?, `given`, `surname`, `type`?, " +
          "`preferred`?}]; `facts` [{`id`?, `type`, `date`?, `place`?, `standard_place`?, `value`?}]; " +
          "`notes` [{`id`?, `title`, `text`}]; `family_tree_id`?; `remove`?. A new person needs " +
          "`gender` and one name, and takes no `family_tree_id`. `preferred: true` on a name makes " +
          "it the preferred one; with none marked and no name there yet, the first sent is. Two " +
          "facts of one of the types `Birth`, `Christening`, `Death` and `Burial` for one person " +
          "refuse the save, with nothing sent. A `date` and a `place` are written as the record " +
          "gives them; `standard_place` is the standard place the record gives, used when it " +
          "agrees with `place`. A `value` on a `Birth`, `Christening`, `Death` or `Burial` is at " +
          "most 2,000 characters. A note's `text` is at most 10,000 characters.",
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
                  standard_place: { type: "string" },
                  value: { type: "string" },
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

const TOP_KEYS = new Set(["persons", "removePersonIds"]);
const PERSON_KEYS = new Set(["id", "key", "gender", "names", "facts", "notes", "family_tree_id", "remove"]);
const NAME_KEYS = new Set(["id", "given", "surname", "type", "preferred"]);
const FACT_KEYS = new Set(["id", "type", "date", "place", "standard_place", "value"]);
const NOTE_KEYS = new Set(["id", "title", "text"]);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkKeys(where: string, v: Record<string, unknown>, allowed: Set<string>): void {
  for (const k of Object.keys(v)) {
    if (allowed.has(k)) continue;
    if (k === "sources" || k === "removeSources") {
      refuse(`${where}.${k}: this tool does not save sources yet. Leave sources out, and write what a record shows in a note on the person.`);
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
  if (!isObject(input)) refuse("the input must be an object.");
  for (const k of Object.keys(input)) {
    if (TOP_KEYS.has(k)) continue;
    refuse(`\`${k}\`: this tool does not take it. It takes \`persons\` and \`removePersonIds\`.`);
  }
  const rawPersons = list("persons", input.persons);
  if (rawPersons.length > USER_TREE_SAVE_MAX_PERSONS) {
    refuse(`at most ${USER_TREE_SAVE_MAX_PERSONS} people a call, and this call has ${rawPersons.length}. Split it into several saves.`);
  }
  const persons = rawPersons.map((raw, i) => parsePerson(`persons[${i}]`, raw));
  const removePersonIds = list("removePersonIds", input.removePersonIds).map((id, i) => {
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
    for (const k of ["id", "type", "date", "place", "standard_place", "value"] as const) {
      const v = optString(`${w}.${k}`, f[k]);
      if (v !== undefined) out[k] = k === "id" ? v.trim() : v;
    }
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
    // A note is sent whole: a change sends its title and its text.
    if (!(out.title ?? "").trim()) refuse(`${w} needs a \`title\`${out.id ? ": a note is changed by sending its title and its text" : ""}.`);
    if (out.text === undefined) refuse(`${w} needs a \`text\`${out.id ? ": a note is changed by sending its title and its text" : ""}.`);
    if ([...out.text].length > USER_TREE_NOTE_MAX_CHARS) {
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
    if (out.family_tree_id) {
      refuse(
        `${where} is a new person with a \`family_tree_id\`: a person from Family Tree is brought in with ` +
          `user_tree_copy, which keeps the link. A save takes \`family_tree_id\` only on a person already in the tree.`,
      );
    }
    const withId = [...(out.names ?? []), ...(out.facts ?? []), ...(out.notes ?? [])].find((e) => e.id);
    if (withId) refuse(`${where} is a new person, so nothing in it has an id yet (${withId.id}).`);
    if (out.remove) refuse(`${where} is a new person, so it has nothing to remove.`);
    if ((out.names ?? []).filter((n) => n.preferred === true).length > 1) {
      refuse(`${where} has more than one name with \`preferred: true\`: a person has one preferred name.`);
    }
    for (const kind of VITALS) {
      if ((out.facts ?? []).filter((f) => f.type === kind).length > 1) {
        refuse(`${where} has two ${kind} facts: a person has one ${kind}. Send the other as \`${alternateLabel(kind)}\`.`);
      }
    }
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

// ─── Dates and the living rule ────────────────────────────────────────────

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
 * Deceased when a `Death` or `Burial` is held, or an alternate of one, or the
 * latest possible birth year (the earliest year of the person's own dated facts and
 * of the couples they are in) is more than 110 years back.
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

// ─── The save ─────────────────────────────────────────────────────────────

export async function userTreeSaveTool(input: UserTreeSaveInput, principal: Principal): Promise<UserTreeSaveResult> {
  const deadline = Date.now() + USER_TREE_BUDGET_MS;
  const parsed = parseInput(input ?? {});
  return withSessionLock(principal, () => new Save(principal, parsed, deadline).run());
}

/** A fact on a saved person, as rule 1's read gives it. */
interface Row {
  id: string;
  /** The type as the model writes it, the alternates in their one spelling. */
  label: string;
  raw: FSFact;
}

/** A write that type-changes or removes a fact or a name: sent before new facts. */
type EarlyOp =
  | { kind: "retype"; row: Row; to: string; change: UserTreeSaveFact; keptLiving?: boolean }
  | { kind: "removeFact"; row: Row }
  | { kind: "removeName"; name: GedcomXName };

/** A fact written after the early ops: a change by id, or a new one. */
interface LaterFact {
  /** A Death the living rule sent as `Death (alternate)`: said so once saved. */
  keptLiving?: boolean;
  /** The stored fact changed by id; its values go back as read where none are sent. */
  row?: Row;
  /** The id a new vital is sent under: the removed or empty one it takes the place of. */
  underId?: string;
  label: string;
  change: UserTreeSaveFact;
  /** A vital this fact takes, freed by an early op it waits on. */
  waitsFor?: VitalKind;
  /** The living rule's undated Death. */
  byRule?: boolean;
}

/** A person already in the tree, as rule 1 read them, and the plan for them. */
interface Saved {
  pid: string;
  input: UserTreeSavePerson;
  read: TreePersonRead;
  rows: Row[];
  names: GedcomXName[];
  preferred?: GedcomXName;
  early: EarlyOp[];
  later: LaterFact[];
  /** Facts this save removes or changes the type of, as the plan found them. */
  removedRows: Row[];
  retyped: Set<string>;
  noteRemovals: string[];
  /** The Family Tree person the link the save leaves names. */
  familyTreeId?: string;
  /** Each fact's type after each write that answered, for whether the person is living. */
  labels: Map<string, string>;
  /** What an early op that freed a vital became of, by the vital. */
  freed: Map<VitalKind, WriteOutcome | undefined>;
  out: UserTreeSavedPerson;
}

/** A person this save creates. */
interface Fresh {
  input: UserTreeSavePerson;
  id?: string;
  read?: TreePersonRead;
  notes: Array<{ id: string; title: string }>;
}

type SendKind = "new" | "byId";

class Save {
  private readonly w: TreeWriter;
  private tree?: ResearchTree;
  private groupId?: string;
  private readonly saved = new Map<string, Saved>();
  private readonly fresh: Fresh[] = [];
  private readonly refused: UserTreeSaveProblem[] = [];
  private readonly unconfirmed: UserTreeSaveProblem[] = [];
  private readonly notSent: UserTreeSaveProblem[] = [];
  /** People a write was saved for: a saved person is in the answer only then. */
  private readonly wroteTo = new Set<string>();
  private readonly warnings: string[] = [];
  private readonly removedPersons: string[] = [];
  private readonly places = new Map<string, Promise<{ original: string; description?: string }>>();
  /** The standard place each place link this call sent names, as a read gives it. */
  private readonly placeNames = new Map<string, string>();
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
    for (const s of this.saved.values()) await this.planLiving(s);

    try {
      await this.createPeople();
      for (const s of this.saved.values()) {
        await this.sendEarly(s);
        await this.sendLater(s);
      }
      for (const p of this.input.persons) await this.saveNotes(p);
      await this.removeNotes();
      await this.removePeople();
    } catch (e) {
      if (!this.w.sent) throw e;
      this.stop(`FamilySearch failed part-way through the save (${message(e)})`);
    }
    return {
      persons: this.answerPersons(),
      ...(this.removedPersons.length > 0 ? { removedPersonIds: this.removedPersons } : {}),
      ...(this.refused.length > 0 ? { refused: this.refused } : {}),
      ...(this.unconfirmed.length > 0 ? { unconfirmed: this.unconfirmed } : {}),
      ...(this.notSent.length > 0 ? { notSent: this.notSent } : {}),
      ...(this.treeCreated ? { treeCreated: this.treeCreated } : {}),
      ...(this.warnings.length > 0 ? { warnings: this.warnings } : {}),
    };
  }

  // ─── Rule 1: everyone named is read, and must be in the tree ───────────

  private async checkNamed(): Promise<void> {
    const named = [...this.input.persons.filter((p) => p.id).map((p) => p.id!), ...this.input.removePersonIds];
    if (named.length === 0) return;
    if (!this.tree) {
      refuse(
        `${named.join(", ")}: the researcher has no AI Research tree yet, so no saved person has ` +
          `${named.length === 1 ? "that id" : "those ids"}. A Family Tree person is brought in with user_tree_copy; ` +
          "send someone new with no id.",
      );
    }
    const familyTree: string[] = [];
    const outside: string[] = [];
    const reads = new Map<string, TreePersonRead>();
    for (const pid of named) {
      const read = await readTreePerson(this.principal, pid, this.deadline);
      if (read && read.person.id === pid && treeIdOf(read.person) === this.tree!.treeId) reads.set(pid, read);
      else if (read && treeIdOf(read.person) === undefined) familyTree.push(pid);
      else outside.push(pid);
    }
    const why: string[] = [];
    if (familyTree.length > 0) {
      why.push(
        `${familyTree.join(", ")} ${familyTree.length === 1 ? "is a Family Tree person's id" : "are Family Tree people's ids"}, ` +
          "and a Family Tree person is never written. user_tree_find with `familyTreeId` finds the saved person " +
          "linked to one; user_tree_copy brings one into the researcher's tree.",
      );
    }
    if (outside.length > 0) {
      why.push(
        `${outside.join(", ")} ${outside.length === 1 ? "is" : "are"} not in ${AI_RESEARCH_TREE_LABEL}: only people ` +
          "saved there are changed or removed. user_tree_find lists the people saved there; send someone new with no id.",
      );
    }
    if (why.length > 0) refuse(why.join(" "));

    const bad: string[] = [];
    for (const p of this.input.persons) {
      if (!p.id) continue;
      const s = this.plan(p, reads.get(p.id)!, bad);
      this.saved.set(p.id, s);
    }
    if (bad.length > 0) refuse(`${bad.join("; ")}. user_tree_read gives every id on a saved person.`);
  }

  /** Checks one saved person's entries against their read, and orders their writes. */
  private plan(p: UserTreeSavePerson, read: TreePersonRead, bad: string[]): Saved {
    const pid = p.id!;
    const rows = rowsOf(read.person);
    const names = read.person.names ?? [];
    const preferred = names.find((n) => n.preferred === true) ?? names[0];
    const removing = new Set(p.remove ?? []);
    const s: Saved = {
      pid,
      input: p,
      read,
      rows,
      names,
      ...(preferred ? { preferred } : {}),
      early: [],
      later: [],
      removedRows: [],
      retyped: new Set(),
      noteRemovals: [],
      ...((p.family_tree_id ?? familyTreeIdOf(read.person)) ? { familyTreeId: p.family_tree_id ?? familyTreeIdOf(read.person) } : {}),
      labels: new Map(rows.map((r) => [r.id, r.label])),
      freed: new Map(),
      out: { id: pid, created: false },
    };

    for (const n of p.names ?? []) {
      if (!n.id) continue;
      if (!names.some((x) => x.id === n.id)) bad.push(`name ${n.id} is not on ${pid}`);
      if (removing.has(n.id)) bad.push(`name ${n.id} is both changed and removed`);
    }
    // Moving the preferred name rewrites the preferred name's id, so it cannot go in
    // one call with another change to that name, or with a second move.
    const moves = (p.names ?? []).filter((n) => n.preferred === true && n.id !== preferred?.id);
    if (moves.length > 1) bad.push(`${pid} has ${moves.length} names sent with preferred: true; send one`);
    if (moves.length > 0 && (p.names ?? []).some((n) => n.id !== undefined && n.id === preferred?.id)) {
      bad.push(`${pid}'s preferred name ${preferred?.id} is changed in the same call that makes another name preferred; send them in two calls`);
    }

    const retypes: Array<{ row: Row; to: string; change: UserTreeSaveFact }> = [];
    for (const f of p.facts ?? []) {
      if (!f.id) continue;
      const row = rows.find((r) => r.id === f.id);
      if (!row) {
        bad.push(`fact ${f.id} is not on ${pid}`);
        continue;
      }
      if (removing.has(f.id)) bad.push(`fact ${f.id} is both changed and removed`);
      const to = f.type ?? row.label;
      if (vitalKind(to) !== undefined) {
        const value = f.value ?? storedValue(row.raw);
        const n = value === undefined ? 0 : [...value].length;
        if (n > USER_TREE_VITAL_VALUE_MAX_CHARS) {
          bad.push(
            `fact ${f.id} would be a ${to} with a value of ${n} characters; a birth, christening, death or burial ` +
              `holds at most ${USER_TREE_VITAL_VALUE_MAX_CHARS.toLocaleString("en-US")}: send a shorter value with it`,
          );
        }
      }
      if (to !== row.label) retypes.push({ row, to, change: f });
    }
    for (const n of p.notes ?? []) {
      if (n.id && removing.has(n.id)) bad.push(`note ${n.id} is both changed and removed`);
    }
    const removedRows: Row[] = [];
    for (const id of p.remove ?? []) {
      const row = rows.find((r) => r.id === id);
      if (row) {
        removedRows.push(row);
        continue;
      }
      const name = names.find((n) => n.id === id);
      if (name) {
        if (id === preferred?.id) bad.push(`name ${id} is ${pid}'s preferred name, which cannot be removed, only changed`);
        else s.early.push({ kind: "removeName", name });
        continue;
      }
      // Not a fact or a name on the read: a note, whose id is not checked (spec, rule 1).
      s.noteRemovals.push(id);
    }

    // One of each vital: what the person holds after the save.
    const retyped = new Set(retypes.map((r) => r.row.id));
    const removed = new Set(removedRows.map((r) => r.id));
    s.removedRows = removedRows;
    s.retyped = retyped;
    const fresh = (p.facts ?? []).filter((f) => !f.id);
    // An empty vital this save changes by id is not empty after the save.
    const changedById = new Set((p.facts ?? []).filter((f) => f.id).map((f) => f.id!));
    const refusedBefore = bad.length;
    for (const kind of VITALS) {
      const holders = rows.filter((r) => r.label === kind && !removed.has(r.id) && !retyped.has(r.id));
      const kept = holders.filter((r) => !isEmptyVital(r, read.person) || changedById.has(r.id));
      const incoming = [...retypes.filter((r) => r.to === kind).map((r) => r.row.id), ...fresh.filter((f) => f.type === kind).map(() => "new")];
      if (kept.length + incoming.length <= 1) continue;
      if (kept.length > 0) {
        const h = kept[0];
        bad.push(
          `${pid} has a ${kind} (${h.id}${h.raw.date?.original ? `, ${h.raw.date.original}` : ""}), and a person has one ${kind}: ` +
            `change ${h.id} by its id; change its type to \`${alternateLabel(kind)}\` by its id to keep it beside the new one; or \`remove\` it`,
        );
      } else {
        bad.push(`${pid} would have ${incoming.length} ${kind} facts after this save, and a person has one ${kind}: send the others as \`${alternateLabel(kind)}\``);
      }
    }

    // The early writes: type changes and removals, each that frees a vital before
    // each that takes it.
    const pending: EarlyOp[] = [
      ...removedRows.map((row): EarlyOp => ({ kind: "removeFact", row })),
      ...retypes.map((r): EarlyOp => ({ kind: "retype", ...r })),
    ];
    // A type change into a vital an empty one holds removes the empty one first.
    for (const r of retypes) {
      const kind = vitalKind(r.to);
      if (!kind) continue;
      const empty = rows.find((x) => x.label === kind && !removed.has(x.id) && !retyped.has(x.id) && isEmptyVital(x, read.person));
      if (empty && !pending.some((o) => o.kind === "removeFact" && o.row.id === empty.id)) {
        pending.unshift({ kind: "removeFact", row: empty });
        removed.add(empty.id);
      }
    }
    const holder = new Map<string, string>();
    for (const r of rows) if (vitalKind(r.label)) holder.set(r.label, r.id);
    const ordered: EarlyOp[] = [];
    while (pending.length > 0) {
      const i = pending.findIndex((o) => {
        if (o.kind !== "retype" || vitalKind(o.to) === undefined) return true;
        const h = holder.get(o.to);
        return h === undefined || h === o.row.id;
      });
      if (i < 0) {
        // A type change into a vital that another fact keeps is refused above; what
        // is left is a swap, which goes through an alternate.
        if (bad.length === refusedBefore) {
          const swaps = pending.filter((o): o is Extract<EarlyOp, { kind: "retype" }> => o.kind === "retype");
          const first = swaps[0];
          bad.push(
            `${pid}'s type changes ${swaps.map((o) => `${o.row.id} (${o.row.label} to ${o.to})`).join(", ")} each take a type another of them holds: ` +
              `send ${first.row.id}'s as \`${alternateLabel(vitalKind(first.to)!)}\` in this save, and change it to ${first.to} by its id in the next`,
          );
        }
        break;
      }
      const [o] = pending.splice(i, 1);
      if (o.kind !== "removeName") {
        if (holder.get(o.row.label) === o.row.id) holder.delete(o.row.label);
        if (o.kind === "retype" && vitalKind(o.to)) holder.set(o.to, o.row.id);
      }
      ordered.push(o);
    }
    s.early.unshift(...ordered);

    // The later writes: changes by id that keep their type, then new facts.
    for (const f of p.facts ?? []) {
      if (!f.id) continue;
      const row = rows.find((r) => r.id === f.id);
      if (row && !retyped.has(row.id)) s.later.push({ row, label: row.label, change: f });
    }
    for (const f of fresh) s.later.push(placeNew(s, f.type!, f));
    return s;
  }

  // ─── Living ───────────────────────────────────────────────────────────

  /**
   * The living rule for a saved person whose facts this save changes (spec,
   * "Living"). It only ever moves a person from living to deceased, and never makes
   * deceased a person Family Tree shows living, or shows nothing of.
   */
  private async planLiving(s: Saved): Promise<void> {
    const p = s.input;
    const removedFacts = s.early.filter((o): o is Extract<EarlyOp, { kind: "removeFact" }> => o.kind === "removeFact").map((o) => o.row);
    if (!(p.facts?.length || removedFacts.length)) return;
    const living = s.read.person.living === true;

    // A Death the model sends with no id, or a fact whose type it changes to Death,
    // for a living linked person goes as `Death (alternate)` unless Family Tree
    // shows them deceased. The warning is given once that write is saved.
    const newDeath = s.later.find((f) => !f.row && !f.underId && f.label === "Death");
    const toDeath = s.early.find((o): o is Extract<EarlyOp, { kind: "retype" }> => o.kind === "retype" && o.to === "Death");
    if (living && (newDeath || toDeath) && s.familyTreeId && !(await this.familyTreeShowsDeceased(s.familyTreeId))) {
      if (newDeath) {
        newDeath.label = alternateLabel("Death");
        newDeath.keptLiving = true;
        delete newDeath.waitsFor;
      }
      if (toDeath) {
        toDeath.to = alternateLabel("Death");
        toDeath.keptLiving = true;
      }
    }

    const removedIds = new Set(removedFacts.map((r) => r.id));
    const final: LivingFact[] = [];
    const replaced = new Set(s.later.map((f) => f.underId).filter((x): x is string => !!x));
    for (const r of s.rows) {
      if (removedIds.has(r.id) || replaced.has(r.id)) continue;
      const change = p.facts?.find((f) => f.id === r.id);
      const retype = s.early.find((o): o is Extract<EarlyOp, { kind: "retype" }> => o.kind === "retype" && o.row.id === r.id);
      const date = change?.date ?? r.raw.date?.original;
      final.push({ label: retype?.to ?? r.label, ...(date ? { date } : {}) });
    }
    for (const f of s.later) if (!f.row) final.push({ label: f.label, ...(f.change.date ? { date: f.change.date } : {}) });
    if (final.some((f) => f.label === "Death")) return;
    // A type change takes the Death away as a removal does.
    const deathRemoved = s.rows.some((r) => r.label === "Death" && (removedIds.has(r.id) || s.retyped.has(r.id)));
    if (!(living || deathRemoved)) return;
    if (!isDeceased(final, coupleYearsOf(s.read), this.thisYear)) return;
    if (s.familyTreeId && !(await this.familyTreeShowsDeceased(s.familyTreeId))) return;
    // The one change FamilySearch reads: a Death fact with no date.
    s.later.push(placeNew(s, "Death", { type: "Death" }, true));
  }

  /** Said once a Death the living rule kept as `Death (alternate)` is saved. */
  private keptLivingWarning(s: Saved, what: string): void {
    this.warnings.push(
      `${s.pid}: ${what} was saved as \`Death (alternate)\`, which leaves the person living: Family Tree person ` +
        `${s.familyTreeId}, whom they are linked to, shows them living or shows this researcher nothing of them.`,
    );
  }

  private readonly familyTreeReads = new Map<string, Promise<boolean>>();

  /** Whether Family Tree shows the person deceased: living, or nothing of them, is not. */
  private familyTreeShowsDeceased(ftid: string): Promise<boolean> {
    let hit = this.familyTreeReads.get(ftid);
    if (!hit) {
      hit = (async () => {
        try {
          const out = await readPerson(ftid, { deadline: this.deadline, relativeSources: false, memories: false }, this.principal);
          const p = out.result.persons.find((x) => x.id === out.resolvedId) ?? out.result.persons[0];
          return p !== undefined && p.living !== true;
        } catch {
          return false;
        }
      })();
      this.familyTreeReads.set(ftid, hit);
    }
    return hit;
  }

  // ─── Writes ───────────────────────────────────────────────────────────

  private stop(reason: string): void {
    if (this.stopped) return;
    this.stopped = reason;
    this.warnings.push(`The save stopped: ${reason}. What is listed as not sent was not sent.`);
  }

  /**
   * One write, recorded in the answer by what became of it. A write that makes
   * something new is sent once; a write by id and a delete are sent once more after
   * no answer. Never throws.
   */
  private async write(person: string, what: string, req: WriteRequest, kind: SendKind): Promise<WriteOutcome | undefined> {
    if (this.stopped) {
      this.notSent.push({ person, what, reason: this.stopped });
      return undefined;
    }
    let out: WriteOutcome;
    try {
      out = kind === "new" ? await this.w.send(req) : await this.w.sendOnceMore(req);
    } catch (e) {
      this.stop(message(e));
      this.notSent.push({ person, what, reason: this.stopped! });
      return undefined;
    }
    if (out.kind === "refused") this.refused.push({ person, what, reason: out.reason });
    else if (out.kind === "lost") {
      this.unconfirmed.push({
        person,
        what,
        reason: kind === "new" ? `sent once with no answer (${out.reason}), so it was not sent again: it may have been saved` : out.reason,
      });
    } else if (out.kind === "notSent") this.notSent.push({ person, what, reason: out.reason });
    else {
      this.wroteTo.add(person);
      for (const w of out.warnings ?? []) this.warnings.push(`${person}: ${what}: FamilySearch said "${w}".`);
    }
    return out;
  }

  private skip(person: string, what: string, reason: string): void {
    this.notSent.push({ person, what, reason });
  }

  // ─── New people ───────────────────────────────────────────────────────

  private async createPeople(): Promise<void> {
    const fresh = this.input.persons.filter((p) => !p.id);
    if (fresh.length === 0) return;
    let madeTree = false;
    if (!this.tree) {
      try {
        this.tree = await createResearchTree(this.w, this.groupId, (m) => this.warnings.push(m));
        madeTree = true;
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
          this.skipNotes(p, this.stopped!);
        }
        return;
      }
    }
    const treeId = this.tree.treeId;
    for (const p of fresh) {
      const f: Fresh = { input: p, notes: [] };
      this.fresh.push(f);
      await this.createPerson(f, treeId);
    }
    // Un-hidden once a person's read after their create names the tree; until then
    // it stays hidden, and the next save that adds a person tries again.
    const first = this.fresh.find((f) => f.read)?.id;
    let problem: UnhideProblem | undefined;
    if (!first) problem = { reason: "no person was confirmed saved in it", mayBePublic: false };
    else if (this.stopped) problem = { reason: "the save stopped before it was made public", mayBePublic: false };
    else {
      try {
        problem = await unhideTree(this.w, treeId, first, (m) => this.warnings.push(m));
      } catch (e) {
        problem = { reason: message(e), mayBePublic: false };
      }
    }
    if (problem && first && !madeTree) {
      this.warnings.push(
        problem.mayBePublic
          ? `The tree may not have been made public: ${problem.reason}. The next save that adds a person makes sure.`
          : `The tree was not made public: ${problem.reason}. The next save that adds a person tries again.`,
      );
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
  }

  /**
   * Rule 2: the create names the tree in its body, and the person is read right
   * after it. A person whose read does not name the tree stops the save.
   */
  private async createPerson(f: Fresh, treeId: string): Promise<void> {
    const p = f.input;
    const who = label(p);
    if (this.stopped) {
      this.skip(who, "the new person", this.stopped);
      this.skipNotes(p, this.stopped);
      return;
    }
    const facts = p.facts ?? [];
    const context = placesOf(facts);
    const preferredAt = Math.max(0, (p.names ?? []).findIndex((n) => n.preferred === true));
    const deceased = isDeceased(
      facts.map((x) => ({ label: x.type!, ...(x.date ? { date: x.date } : {}) })),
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
          facts: await Promise.all(facts.map((x) => this.factBody({ label: x.type!, change: x }, context))),
        },
      ],
    };
    let out: WriteOutcome;
    try {
      out = await this.w.send({ method: "POST", path: "/platform/tree/persons", body });
    } catch (e) {
      this.stop(message(e));
      this.skip(who, "the new person", this.stopped!);
      this.skipNotes(p, this.stopped!);
      return;
    }
    if (out.kind === "refused") {
      this.refused.push({ person: who, what: "the new person", reason: out.reason });
      this.skipNotes(p, "the person was not created");
      return;
    }
    if (out.kind === "notSent") {
      this.skip(who, "the new person", out.reason);
      this.skipNotes(p, out.reason);
      return;
    }
    if (out.kind === "lost" || !out.entityId) {
      // A create is never sent again, and what depends on the person is not sent.
      this.unconfirmed.push({
        person: who,
        what: "the new person",
        reason:
          "sent once with no answer, so it was not sent again. Look for them with user_tree_find: if they " +
          "are there, save the rest onto that id; do not add them again.",
      });
      this.skipNotes(p, "the person's create was not confirmed");
      return;
    }
    for (const w of out.warnings ?? []) this.warnings.push(`${who}: the new person: FamilySearch said "${w}".`);
    const id = out.entityId;
    f.id = id;
    let read: TreePersonRead | null = null;
    let failed: string | undefined;
    try {
      read = await readTreePerson(this.principal, id, this.deadline);
    } catch (e) {
      failed = message(e);
    }
    const tree = read ? treeIdOf(read.person) : undefined;
    if (!read || tree !== treeId) {
      const why = failed
        ? `the read right after the create failed (${failed})`
        : !read
          ? "the read right after the create found no person"
          : tree
            ? `the read right after the create names another tree (${tree})`
            : "the read right after the create names no tree";
      this.refused.push({
        person: id,
        what: `the new person${p.key ? ` "${p.key}"` : ""}`,
        reason: `created as ${id}, but ${why}, so they are not known to be in ${AI_RESEARCH_TREE_LABEL}. Nothing more was sent.`,
      });
      this.stop(`new person ${id} is not known to be in ${AI_RESEARCH_TREE_LABEL}`);
      this.skipNotes(p, this.stopped!);
      return;
    }
    f.read = read;
  }

  private skipNotes(p: UserTreeSavePerson, reason: string): void {
    const who = label(p);
    for (const n of p.notes ?? []) this.skip(who, `the note "${n.title}"`, reason);
  }

  // ─── A saved person ───────────────────────────────────────────────────

  private path(pid: string): string {
    return `/platform/tree/persons/${encodeURIComponent(pid)}`;
  }

  /** Type changes and removals of facts and names, each its own write. */
  private async sendEarly(s: Saved): Promise<void> {
    const context = this.contextOf(s);
    for (const o of s.early) {
      if (o.kind === "removeName") {
        const q = partsOf(o.name);
        await this.remove(s, o.name.id!, `the name ${`${q.given} ${q.surname}`.trim()}`, `${this.path(s.pid)}/conclusions/${encodeURIComponent(o.name.id!)}`);
        continue;
      }
      const frees = vitalKind(o.row.label);
      if (o.kind === "removeFact") {
        const out = await this.remove(s, o.row.id, factWhat({ type: o.row.label, ...valuesOf(o.row) }), `${this.path(s.pid)}/conclusions/${encodeURIComponent(o.row.id)}`);
        if (frees) s.freed.set(frees, out);
        continue;
      }
      const takes = vitalKind(o.to);
      const what = `${factWhat({ type: o.row.label, ...valuesOf(o.row) })} (${o.row.id})${o.to === o.row.label ? "" : `, its type changed to ${o.to}`}`;
      const go = !takes || !s.freed.has(takes) || this.afterFreed(s, takes, what);
      const sent = go ? await this.sendFact(s, { row: o.row, label: o.to, change: o.change }, context, what) : undefined;
      if (sent?.kind === "ok" && o.keptLiving) this.keptLivingWarning(s, `${o.row.id}, changed to Death,`);
      if (frees) s.freed.set(frees, sent);
    }
  }

  /** Whether the write that freed a vital was saved; when not, the one that takes it is not sent. */
  private afterFreed(s: Saved, kind: VitalKind, what: string): boolean {
    const o = s.freed.get(kind);
    if (o?.kind === "ok") return true;
    this.skip(s.pid, what, `the change that frees ${s.pid}'s ${kind} ${o?.kind === "lost" ? "was not confirmed saved" : "was not saved"}`);
    return false;
  }

  private async remove(s: Saved, id: string, what: string, path: string): Promise<WriteOutcome | undefined> {
    const out = await this.write(s.pid, `the removal of ${what}`, { method: "DELETE", path, reason: DELETE_REASON }, "byId");
    if (out?.kind === "ok") s.labels.delete(id);
    return out;
  }

  /** Changes that keep a fact's type, new facts, names, gender and the link. */
  private async sendLater(s: Saved): Promise<void> {
    const p = s.input;
    const context = this.contextOf(s);
    for (const f of s.later) {
      const what = f.byRule
        ? "Death with no date (the person is deceased by the living rule)"
        : factWhat({ type: f.label, ...(f.row ? valuesOf(f.row) : {}), ...valuesOfChange(f.change) });
      if (f.waitsFor && !this.afterFreed(s, f.waitsFor, what)) continue;
      const out = await this.sendFact(s, f, context, what);
      if (out?.kind === "ok" && f.keptLiving) this.keptLivingWarning(s, "the Death");
    }
    for (const n of p.names ?? []) await this.sendName(s, n);
    if (p.gender && s.read.person.gender?.type !== GX + p.gender) {
      const out = await this.write(s.pid, `gender ${p.gender}`, { method: "POST", path: this.path(s.pid), body: { persons: [{ id: s.pid, gender: { type: GX + p.gender } }] } }, "byId");
      if (out?.kind === "ok") s.out.gender = p.gender;
    }
    if (p.family_tree_id && familyTreeIdOf(s.read.person) !== p.family_tree_id) await this.link(s, p.family_tree_id);
  }

  /** One fact, in its own update. The answer gives it as FamilySearch answered it. */
  private async sendFact(s: Saved, f: LaterFact, context: string[], what: string): Promise<WriteOutcome | undefined> {
    const body = await this.factBody(f, context);
    const out = await this.write(
      s.pid,
      what,
      { method: "POST", path: this.path(s.pid), body: { persons: [{ id: s.pid, facts: [body] }] } },
      body.id ? "byId" : "new",
    );
    if (out?.kind !== "ok") return out;
    const answered = out.body?.persons?.[0]?.facts?.[0] ?? body;
    const id = answered.id ?? body.id;
    if (id) s.labels.set(id, factLabel(answered.type ?? body.type));
    const fact = factOf({ ...answered, ...(id ? { id } : {}), place: this.placeAsRead(body.place, f.row, answered.place) });
    const facts = (s.out.facts ??= []);
    const i = id ? facts.findIndex((x) => x.id === id) : -1;
    if (i >= 0) facts[i] = fact;
    else facts.push(fact);
    return out;
  }

  /** A name changed by id, a new name, or the preferred name moved (spec, "The preferred name"). */
  private async sendName(s: Saved, n: UserTreeSaveName): Promise<void> {
    const old = n.id ? s.names.find((x) => x.id === n.id) : undefined;
    const parts = old ? partsOf(old) : { prefix: "", given: "", surname: "", suffix: "" };
    const given = n.given ?? parts.given;
    const surname = n.surname ?? parts.surname;
    const type = n.type ?? (old?.type ? factLabel(old.type) : "BirthName");
    const text = `${given} ${surname}`.trim();
    const P = s.preferred;
    let names: GedcomXName[];
    let what: string;
    let kind: SendKind;
    if (n.preferred === true && P && old?.id !== P.id) {
      // The text moves, not the flag: the chosen name's text, type and reason under
      // the preferred name's id, and the former one's under the chosen name's id (or
      // as a new alternate), in one update.
      const was = partsOf(P);
      names = [
        withReason(nameBody({ id: P.id, prefix: parts.prefix, given, surname, suffix: parts.suffix, type, preferred: true }), old ? reasonOf(old) : undefined),
        withReason(
          nameBody({ ...(old?.id ? { id: old.id } : {}), prefix: was.prefix, given: was.given, surname: was.surname, suffix: was.suffix, type: P.type ? factLabel(P.type) : "BirthName" }),
          reasonOf(P),
        ),
      ];
      what = `the name ${text}, made the preferred one`;
      kind = old ? "byId" : "new";
    } else {
      names = [
        withReason(
          nameBody({ ...(n.id ? { id: n.id } : {}), prefix: parts.prefix, given, surname, suffix: parts.suffix, type, preferred: old?.preferred === true }),
          old ? reasonOf(old) : undefined,
        ),
      ];
      what = `the name ${text}`;
      kind = n.id ? "byId" : "new";
    }
    const out = await this.write(s.pid, what, { method: "POST", path: this.path(s.pid), body: { persons: [{ id: s.pid, names }] } }, kind);
    if (out?.kind !== "ok") return;
    const answered = out.body?.persons?.[0]?.names ?? names;
    const several = s.names.length + (s.input.names ?? []).filter((x) => !x.id).length > 1;
    const list = (s.out.names ??= []);
    answered.forEach((a, i) => {
      const nm = nameOut({ ...names[i], ...a }, several);
      const at = nm.id ? list.findIndex((x) => x.id === nm.id) : -1;
      if (at >= 0) list[at] = nm;
      else list.push(nm);
    });
  }

  /**
   * `family_tree_id`: a `tree-person-references` entry, on an update. The new link
   * is sent once, then the old one deleted by its own id; a new link that is not
   * saved leaves the old one.
   */
  private async link(s: Saved, ftid: string): Promise<void> {
    const out = await this.write(
      s.pid,
      `the link to Family Tree person ${ftid}`,
      { method: "POST", path: this.path(s.pid), body: { persons: [{ id: s.pid, "tree-person-references": [{ treePerson: { resourceId: ftid } }] }] } },
      "new",
    );
    if (out?.kind !== "ok") return;
    s.out.family_tree_id = ftid;
    const oldRef = (s.read.person["tree-person-references"] ?? []).find((r) => r.id)?.id;
    if (!oldRef) return;
    await this.write(
      s.pid,
      "the removal of the earlier Family Tree link",
      { method: "DELETE", path: `${this.path(s.pid)}/tree-person-reference/${encodeURIComponent(oldRef)}`, reason: DELETE_REASON },
      "byId",
    );
  }

  private contextOf(s: Saved): string[] {
    return [...placesOf(s.input.facts ?? []), ...s.rows.map((r) => r.raw.place?.original).filter((x): x is string => !!x)];
  }

  // ─── Notes ────────────────────────────────────────────────────────────

  private async saveNotes(p: UserTreeSavePerson): Promise<void> {
    if (!p.notes?.length) return;
    const f = p.id ? undefined : this.fresh.find((x) => x.input === p);
    const pid = p.id ?? (f?.read ? f.id : undefined);
    if (!pid) return;
    const base = `${this.path(pid)}/notes`;
    for (const n of p.notes) {
      const note = { ...(n.id ? { id: n.id } : {}), subject: n.title!, text: n.text! };
      const out = await this.write(
        pid,
        `the note "${n.title}"`,
        { method: "POST", path: n.id ? `${base}/${encodeURIComponent(n.id)}` : base, media: GX_MEDIA, body: { persons: [{ notes: [note] }] } },
        n.id ? "byId" : "new",
      );
      if (out?.kind !== "ok") continue;
      const id = n.id ?? out.entityId;
      if (!id) continue;
      const written = { id, title: n.title! };
      if (f) f.notes.push(written);
      else (this.saved.get(pid)!.out.notes ??= []).push(written);
    }
  }

  // ─── Removals ─────────────────────────────────────────────────────────

  /** Last but people: an id in `remove` that is not a fact or a name, sent as a note delete. */
  private async removeNotes(): Promise<void> {
    for (const s of this.saved.values()) {
      for (const id of s.noteRemovals) {
        const what = `the removal of note ${id}`;
        const out = await this.write(s.pid, what, { method: "DELETE", path: `${this.path(s.pid)}/notes/${encodeURIComponent(id)}`, media: GX_MEDIA, reason: DELETE_REASON }, "byId");
        if (out?.kind === "refused" && (out.status === 404 || out.status === 410)) {
          const last = this.refused[this.refused.length - 1];
          last.reason = `${id} is not a fact, name or note on ${s.pid} (FamilySearch answered ${out.status})`;
        }
      }
    }
  }

  private async removePeople(): Promise<void> {
    for (const pid of this.input.removePersonIds) {
      const out = await this.write(pid, `the removal of person ${pid}`, { method: "DELETE", path: this.path(pid), reason: DELETE_REASON }, "byId");
      if (out?.kind === "ok") this.removedPersons.push(pid);
    }
  }

  // ─── The answer ───────────────────────────────────────────────────────

  /**
   * For each person, what this call wrote, each entry with its id and as stored. A
   * new person is given whole, from the read after their create.
   */
  private answerPersons(): UserTreeSavedPerson[] {
    const out: UserTreeSavedPerson[] = [];
    for (const p of this.input.persons) {
      if (p.id) {
        if (!this.wroteTo.has(p.id)) continue;
        const s = this.saved.get(p.id)!;
        const hadDeath = s.rows.some((r) => r.label === "Death");
        const hasDeath = [...s.labels.values()].includes("Death");
        if (hadDeath !== hasDeath) s.out.living = !hasDeath;
        out.push(s.out);
        continue;
      }
      const f = this.fresh.find((x) => x.input === p);
      if (!f?.read || !f.id) continue;
      const person = f.read.person;
      const saved: UserTreeSavedPerson = {
        id: f.id,
        ...(p.key ? { key: p.key } : {}),
        created: true,
        living: person.living === true,
        gender: factLabel(person.gender?.type) || "Unknown",
        names: namesOf(person),
      };
      const facts = (person.facts ?? []).map(factOf);
      if (facts.length > 0) saved.facts = facts;
      if (f.notes.length > 0) saved.notes = f.notes;
      out.push(saved);
    }
    return out;
  }

  // ─── Bodies ───────────────────────────────────────────────────────────

  /**
   * A fact as the tree takes it. A field not sent goes back as read: the date and
   * the place whole, with no place lookup, and the reason. A `value` goes where the
   * type keeps it: a vital's reason, any other fact's own `value`.
   */
  private async factBody(f: { row?: Row; underId?: string; label: string; change: UserTreeSaveFact }, context: string[]): Promise<FSFact> {
    const { row, change } = f;
    const id = row?.id ?? f.underId;
    const date = change.date !== undefined ? (change.date.trim() !== "" ? { original: change.date.trim() } : undefined) : row?.raw.date;
    let place: FSFact["place"];
    if (change.place !== undefined || change.standard_place !== undefined) {
      // A change by id that sends only `standard_place` keeps the place as written.
      const text = (change.place ?? row?.raw.place?.original ?? change.standard_place ?? "").trim();
      if (text !== "") place = await this.placeOf(text, change.standard_place?.trim() || undefined, context, change.date);
    } else if (row?.raw.place) {
      place = row.raw.place;
    }
    const value = change.value ?? (row ? storedValue(row.raw) : undefined);
    const inReason = vitalKind(f.label) !== undefined;
    // A date-only Residence is stored as a custom fact (measured).
    const residenceDateOnly = f.label === "Residence" && !!date?.original && !place?.original && !value;
    const fsType = residenceDateOnly ? "data:,Residence" : userTreeFactType(f.label);
    const gx: FSFact = toGedcomX({ persons: [{ facts: [{ type: f.label, ...(id ? { id } : {}) }] }] }, { factType: () => fsType }).persons![0].facts![0];
    if (date) gx.date = date;
    if (place) gx.place = place;
    // The researcher's own reason on a fact that keeps its value apart goes back too.
    const reason = inReason ? value : row && !isMainVitalType(row.raw.type) ? row.raw.attribution?.changeMessage : undefined;
    if (value && !inReason) gx.value = value;
    if (reason) gx.attribution = { changeMessage: reason };
    return gx;
  }

  /**
   * A written fact's place with the standard place a read gives: a write's answer
   * names the place alone, in several languages (live run). It is the standard
   * place this call linked, or the place as read when the fact keeps it.
   */
  private placeAsRead(sent: FSFact["place"], row: Row | undefined, answered: FSFact["place"]): FSFact["place"] {
    if (!sent) return answered;
    if (row && sent === row.raw.place) return row.raw.place;
    const name = sent.description ? this.placeNames.get(sent.description) : undefined;
    return name ? { ...sent, normalized: [{ value: name, lang: "en" }] } : { ...sent, normalized: undefined };
  }

  /**
   * `{original, description}` for one standard place, else `{original}` alone. A
   * `standard_place` is used in place of resolving `place` when it names one place
   * and the resolver finds no contradiction between the two; otherwise `place` is
   * resolved, a one-name place with the person's other places as `contextPlaces`.
   */
  private placeOf(text: string, standard: string | undefined, context: string[], date: string | undefined): Promise<{ original: string; description?: string }> {
    const key = `${text}|${standard ?? ""}|${date ?? ""}|${context.join("|")}`;
    let hit = this.places.get(key);
    if (!hit) {
      hit = (async () => {
        const linked = async (std: string, fromModel = false) => {
          const rep = await standardPlaceToRepId(std);
          if (!rep) return undefined;
          const description = `${FS_API}/platform/places/description/${rep}`;
          // A read names the place by its rep's standard name, which the model's
          // `standard_place` may only approximate (a best match, not an exact one).
          const named = fromModel ? await repIdToStandardPlace(rep).catch(() => null) : null;
          this.placeNames.set(description, named ?? std);
          return { original: text, description };
        };
        try {
          if (standard && countryConsistency(text, standard) !== "contradiction" && !divisionContradiction(text, standard)) {
            const given = await linked(standard, true);
            if (given) return given;
          }
          const resolved = await resolveStandardPlace(text, {
            contextPlaces: context.filter((c) => c !== text),
            ...(date ? { date } : {}),
          });
          return (resolved ? await linked(resolved) : undefined) ?? { original: text };
        } catch {
          return { original: text };
        }
      })();
      this.places.set(key, hit);
    }
    return hit;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────

/**
 * Where a new fact goes. A new vital takes the place of the one this save removes,
 * or of an empty one, under that one's id, with no delete (spec, "One of each
 * vital"); one taking the place of a vital whose type this save changes waits on
 * that change.
 */
function placeNew(s: Saved, label: string, change: UserTreeSaveFact, byRule = false): LaterFact {
  const base: LaterFact = { label, change, ...(byRule ? { byRule } : {}) };
  const kind = vitalKind(label);
  if (!kind) return base;
  const gone = s.early.find((o): o is Extract<EarlyOp, { kind: "removeFact" }> => o.kind === "removeFact" && o.row.label === kind);
  if (gone) {
    s.early = s.early.filter((o) => o !== gone);
    return { ...base, underId: gone.row.id };
  }
  const empty = s.rows.find((r) => r.label === kind && !s.retyped.has(r.id) && isEmptyVital(r, s.read.person));
  if (empty) return { ...base, underId: empty.id };
  if (s.rows.some((r) => r.label === kind && s.retyped.has(r.id))) return { ...base, waitsFor: kind };
  return base;
}

function rowsOf(person: FSUserTreePerson): Row[] {
  return (person.facts ?? []).filter((f) => f.id).map((f) => ({ id: f.id!, label: canonicalFactType(factLabel(f.type)), raw: f }));
}

/**
 * A vital with no date, place, value or source counts as none (spec, "One of each
 * vital"): no source means no reference on the read carries its type tag.
 */
function isEmptyVital(r: Row, person: FSUserTreePerson): boolean {
  if (!vitalKind(r.label)) return false;
  if (r.raw.date?.original || r.raw.place?.original || storedValue(r.raw)) return false;
  const tag = GX + r.label;
  return !(person.sources ?? []).some((ref) => (ref.tags ?? []).some((t) => t.resource === tag));
}

function valuesOf(r: Row): { date?: string; place?: string; value?: string } {
  const value = storedValue(r.raw);
  return {
    ...(r.raw.date?.original ? { date: r.raw.date.original } : {}),
    ...(r.raw.place?.original ? { place: r.raw.place.original } : {}),
    ...(value ? { value } : {}),
  };
}

function valuesOfChange(f: UserTreeSaveFact): { date?: string; place?: string; value?: string } {
  return {
    ...(f.date ? { date: f.date } : {}),
    ...(f.place ? { place: f.place } : {}),
    ...(f.value ? { value: f.value } : {}),
  };
}

function placesOf(facts: UserTreeSaveFact[]): string[] {
  return facts.map((f) => f.place?.trim()).filter((s): s is string => !!s);
}

function factWhat(f: { type?: string; date?: string; place?: string; value?: string }): string {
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
            ...(n.prefix ? { prefix: n.prefix } : {}),
            given: n.given ?? "",
            surname: n.surname ?? "",
            ...(n.suffix ? { suffix: n.suffix } : {}),
            type: n.type ?? "BirthName",
            ...(n.preferred ? { preferred: true } : {}),
          },
        ],
      },
    ],
  }).persons![0].names![0];
}

/** A name's reason, which an update that sends none erases, goes back with it. */
function withReason(n: GedcomXName, reason: string | undefined): GedcomXName {
  return reason ? { ...n, attribution: { changeMessage: reason } } : n;
}

function reasonOf(n: GedcomXName): string | undefined {
  const r = n.attribution?.changeMessage;
  return r === undefined || r === "" ? undefined : r;
}

function partsOf(n: GedcomXName): { prefix: string; given: string; surname: string; suffix: string } {
  const parts = n.nameForms?.[0]?.parts ?? [];
  const part = (t: string) =>
    parts
      .filter((x) => x.type === GX + t)
      .map((x) => x.value ?? "")
      .join(" ");
  return { prefix: part("Prefix"), given: part("Given"), surname: part("Surname"), suffix: part("Suffix") };
}

function nameOut(n: GedcomXName, several: boolean): UserTreeName {
  const q = partsOf(n);
  return {
    ...(n.id ? { id: n.id } : {}),
    given: q.given,
    surname: q.surname,
    ...(q.prefix ? { prefix: q.prefix } : {}),
    ...(q.suffix ? { suffix: q.suffix } : {}),
    ...(n.type ? { type: factLabel(n.type) } : {}),
    ...(several && n.preferred === true ? { preferred: true } : {}),
  };
}

/** The preferred name first, marked `preferred: true` where there is more than one. */
function namesOf(p: FSUserTreePerson): UserTreeName[] {
  const names = [...(p.names ?? [])].sort((a, b) => Number(b.preferred === true) - Number(a.preferred === true));
  return names.map((n) => nameOut(n, names.length > 1));
}

/** A stored fact as the model reads it: its type, as stored, its standard place in
 *  English as user_tree_read gives it, and a vital's `value` from its reason. */
function factOf(f: FSFact): UserTreeFact {
  const standard = pickNormalizedPlace(f.place?.normalized);
  const std = f.date?.original ? stdDate(f.date.original) : "";
  const value = storedValue(f);
  return {
    ...(f.id ? { id: f.id } : {}),
    type: factLabel(f.type),
    ...(f.date?.original ? { date: f.date.original } : {}),
    ...(f.place?.original && f.place.original !== standard ? { place: f.place.original } : {}),
    ...(std ? { standard_date: std } : {}),
    ...(standard ? { standard_place: standard } : {}),
    ...(value ? { value } : {}),
  };
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
