// user_tree_save: people, their names, facts and sources, and removals, in the
// researcher's own `AI Research` tree. Spec: docs/specs/user-tree-tools-spec.md,
// "user_tree_save", "Only the `AI Research` tree is written", "The tree",
// "People", "Sources and which fact each supports" and "Writes that fail".
// A person's notes are user_tree_note's. user_tree_copy writes through this
// pipeline in a copy mode (`saveCopy`, spec "Copying and merging").
//
// Sources: the descriptions a save makes go first, one per `key` and per record
// ARK. A reference's tags are rewritten from rule 1's read: the re-tying of a fact
// whose type changes by id goes right after that person's type changes, before
// their new facts; every other tag (a source tied to a fact or name, untied, a
// new vital's type tag taken off older sources, the preferred name's tags after a
// move) goes in the tags step, after every person's facts and names. A source in
// `remove` is deleted from the person last but people.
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
// each write's answer. An exclusive turn on the researcher's lock (`withSessionLock`)
// is held for the whole save, and the wait for it ends at the save's deadline. It
// never reads, sets or restores the session's current tree.

import type { Principal } from "../auth/principal.js";
import { RoutineAnswer } from "../tool-result.js";
import type { GedcomXName } from "../types/gedcomx.js";
import type { FSChildAndParentsRelationship, FSFact, FSRelationship } from "../types/person-read.js";
import type {
  FSSourceTag,
  FSUserTreePerson,
  UserTreeFact,
  UserTreeName,
  UserTreeRelationship,
  UserTreeSaveFact,
  UserTreeSaveInput,
  UserTreeSaveName,
  UserTreeSavePerson,
  UserTreeSaveProblem,
  UserTreeSaveResult,
  UserTreeSaveSource,
  UserTreeSavedPerson,
  UserTreeSourceRef,
} from "../types/user-tree.js";
import { arkToUrl, recordArkOf, toArk } from "../utils/ark.js";
import { stdDate } from "../utils/date-standardize.js";
import { pickNormalizedPlace, toGedcomX } from "../utils/gedcomx-convert.js";
import {
  countryConsistency,
  divisionContradiction,
  repIdToStandardPlace,
  resolveStandardPlace,
  standardPlaceToRepId,
} from "../utils/place-resolver.js";
import { withoutRemarks } from "../utils/place-api.js";
import { withSessionLock } from "../utils/session-tree.js";
import { ESTABLISHED_FACTS, OWN_TREE_EXPECTED } from "../utils/note-reminder.js";
import {
  AI_RESEARCH_TREE_LABEL,
  FS_API,
  GX_MEDIA,
  USER_TREE_BUDGET_MS,
  familyTreeIdOf,
  findResearchGroup,
  normalizePersonId,
  refId,
  treeGet,
  type ResearchTree,
} from "../utils/user-tree.js";
import {
  ANSWER_RESERVE_MS,
  DELETE_REASON,
  TreeCreateLost,
  TreeWriter,
  alternateKind,
  alternateLabel,
  canonicalFactType,
  checkTreePeople,
  createResearchTree,
  factLabel,
  isMainVitalType,
  readTreePerson,
  readTreeRelationship,
  storedValue,
  treeIdOf,
  unhideTree,
  userTreeFactType,
  vitalKind,
  type PersonReadBody,
  type TreePersonRead,
  type UnhideProblem,
  type VitalKind,
  type WriteOutcome,
  type WriteRequest,
} from "../utils/user-tree-write.js";
import {
  BIOLOGICAL_MARKER,
  PARENT_SUBTYPES,
  canonicalCoupleType,
  coupleFactLabel,
  coupleNoteFact,
  coupleNoteText,
  isStoredCoupleType,
  COUPLE_FACT_TYPES,
  linkSources,
  markerIds,
  markerType,
  markersOf,
  otherSlot,
  parentChildId,
  parseParentChildId,
  slotOf,
  subtypeMarker,
  type ParentSubtype,
  type RecordLike,
  type Slot,
} from "../utils/user-tree-relationships.js";
import { readPerson } from "./person-read.js";
import { RecordUnavailable, fetchRecordBody, recordSourceText } from "./record-read.js";

/** "A save is sized to finish inside one tool call: at most 5 people a call." */
export const USER_TREE_SAVE_MAX_PERSONS = 5;
/** A fact's reason holds 2,000 characters, and a vital keeps its `value` there (measured). */
export const USER_TREE_VITAL_VALUE_MAX_CHARS = 2_000;
/** "more than 110 years before this year" (spec, "Living"). */
const LIVING_SPAN_YEARS = 110;
const GX = "http://gedcomx.org/";
/** Simplified-GedcomX `gender`; tests/tools/user-tree-save.test.ts binds it to enums.schema.json. */
export const GENDERS = ["Male", "Female", "Unknown"] as const;
/** The relationship types simplified GedcomX has (`relationship_type`). */
export const RELATIONSHIP_TYPES = ["Couple", "ParentChild"] as const;
const VITALS = ["Birth", "Christening", "Death", "Burial"] as const;

const SOURCE_REFS_SCHEMA = {
  type: "array",
  description: "A source id from this tree, a `key` from this call's `sources`, or a FamilySearch record or image ARK.",
  items: { type: "object", properties: { ref: { type: "string" } } },
};
const REMOVE_SOURCES_SCHEMA = { type: "array", items: { type: "string" } };

export const userTreeSaveSchema = {
  name: "user_tree_save",
  description:
    "Add to or change the researcher's own tree. Save as you go, without asking: a " +
    "conversation can end at any point, and what is not saved is lost. Save " +
    ESTABLISHED_FACTS +
    " Everything else (candidates, " +
    "people ruled out, searches, records that disagree, what to try next) goes in a " +
    "research note on the person, with user_tree_note. " +
    OWN_TREE_EXPECTED +
    " The tree is public on " +
    "FamilySearch, with living people hidden from everyone but the researcher, so " +
    "nothing saved on a deceased person may carry details of a living one. An entry " +
    "with an `id` changes that entry, and only the fields sent; one without is new. " +
    "`sources` adds to what supports an entry, and `removeSources` unties a source " +
    "from it. A person has one preferred name, marked `preferred: true` when there are " +
    "several: send `preferred: true` on another to make it the preferred one. Send a " +
    "fact's `id` with a new `type` to change its type; its sources go with it. A " +
    "person has at most one Birth, Christening, Death and Burial, changed by its `id` " +
    "like any fact. Other evidence for one goes in `Birth (alternate)`, `Christening " +
    "(alternate)`, `Death (alternate)` or `Burial (alternate)`: to keep the Birth " +
    "beside a new one, change its type to `Birth (alternate)`; to promote an " +
    "alternate, change its type to `Birth` and change or remove the Birth. A date or " +
    "place you rejected is not saved as an alternate: it goes in the note, with why. A save " +
    "that would leave two of one is refused. A new fact or name the person or couple already " +
    "holds, with the same type, date, place and value, or sent twice in one call, is refused: " +
    "change the one there by its id. A person from Family Tree is brought in " +
    "with user_tree_copy, not created here. Give a new person or source a `key` so " +
    "other entries in the same call can name it. Returns each entry this call wrote, " +
    "with its id; what was refused, unconfirmed or not sent, and why; `warnings`; and " +
    "`treeCreated` with what to tell the researcher when this call made the tree. A " +
    "save is not all-or-nothing: what was saved stays saved.",
  inputSchema: {
    type: "object" as const,
    properties: {
      persons: {
        type: "array",
        maxItems: USER_TREE_SAVE_MAX_PERSONS,
        description:
          "At most 5. Each: `id` or `key`; `gender`; `names` [{`id`?, `given`, `surname`, `prefix`?, " +
          "`suffix`?, `type`?, `preferred`?, `sources`?, `removeSources`?}]; `facts` [{`id`?, `type`, " +
          "`date`?, `place`?, `standard_place`?, `value`?, `sources`?, `removeSources`?}]; " +
          "`family_tree_id`?; `sources`?; `remove`?. `sources` is " +
          "[{`ref`}]; `removeSources` lists source ids. A new person needs " +
          "`gender` and one name, and takes no `family_tree_id`. `preferred: true` on a name makes " +
          "it the preferred one; with none marked and no name there yet, the first sent is. Two " +
          "facts of one of the types `Birth`, `Christening`, `Death` and `Burial` for one person " +
          "refuse the save, with nothing sent. A `date` and a `place` are written as the record " +
          "gives them; `standard_place` is the standard place the record gives, used when it " +
          "agrees with `place`. A `value` on a `Birth`, `Christening`, `Death` or `Burial` is at " +
          "most 2,000 characters.",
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
                  prefix: { type: "string" },
                  suffix: { type: "string" },
                  type: { type: "string" },
                  preferred: { type: "boolean" },
                  sources: SOURCE_REFS_SCHEMA,
                  removeSources: REMOVE_SOURCES_SCHEMA,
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
                  sources: SOURCE_REFS_SCHEMA,
                  removeSources: REMOVE_SOURCES_SCHEMA,
                },
              },
            },
            family_tree_id: { type: "string" },
            sources: SOURCE_REFS_SCHEMA,
            remove: {
              type: "array",
              items: { type: "string" },
              description: "Ids of this person's facts, alternate names and sources to remove.",
            },
          },
        },
      },
      relationships: {
        type: "array",
        description:
          "`{type: \"ParentChild\", parent, child, subtype?, sources?}` or `{type: \"Couple\", person1, " +
          "person2, facts?, sources?}`, or `{id, ..., removeSources?, remove?}` to change one. An endpoint is a " +
          "person id or a `key` from this call. A change takes a Couple's `facts`, `sources`, `removeSources` and `remove`, or a " +
          "ParentChild's `subtype`, `sources`, `removeSources` and `remove`; a `type`, `person1`, `person2`, " +
          "`parent` or `child` sent with it must be the relationship's own, since a parent is never replaced in " +
          "place: remove the relationship with `removeRelationshipIds` and add a new one. A couple's fact takes " +
          "`removeSources` as a person's does; on the couple itself it takes off a source tied to no fact. `remove` lists ids of the couple's facts to remove and of sources " +
          "to take off the relationship. `subtype` is `Adoptive`, `Step`, `Foster` or `Guardian`; `Biological` " +
          "takes one away. A relationship the tree already holds is not added again: the answer gives its id.",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            type: { type: "string", enum: [...RELATIONSHIP_TYPES] },
            person1: { type: "string" },
            person2: { type: "string" },
            parent: { type: "string" },
            child: { type: "string" },
            subtype: { type: "string", enum: [...PARENT_SUBTYPES] },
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
                  sources: SOURCE_REFS_SCHEMA,
                  removeSources: REMOVE_SOURCES_SCHEMA,
                },
              },
            },
            sources: SOURCE_REFS_SCHEMA,
            removeSources: REMOVE_SOURCES_SCHEMA,
            remove: { type: "array", items: { type: "string" } },
          },
        },
      },
      sources: {
        type: "array",
        description:
          "`{key, title, citation?, url?}`: a source that is not a FamilySearch record. A FamilySearch " +
          "record or image is cited by its ARK in a `ref`, with no entry here.",
        items: {
          type: "object",
          properties: {
            key: { type: "string" },
            title: { type: "string" },
            citation: { type: "string" },
            url: { type: "string" },
          },
        },
      },
      removePersonIds: {
        type: "array",
        items: { type: "string" },
        description: "People to remove from the tree.",
      },
      removeRelationshipIds: {
        type: "array",
        items: { type: "string" },
        description: "Relationships to remove.",
      },
    },
  },
};

// ─── Input ────────────────────────────────────────────────────────────────

interface Parsed {
  persons: UserTreeSavePerson[];
  relationships: RelEntry[];
  sources: UserTreeSaveSource[];
  removePersonIds: string[];
  removeRelationshipIds: string[];
}

/** A relationship's end: a person id, or the `key` of a person this call creates. */
type End = { id: string; key?: undefined } | { key: string; id?: undefined };

/** A `relationships` entry, parsed: a new Couple or ParentChild, or a change by id. */
interface RelEntry {
  where: string;
  kind: "Couple" | "ParentChild";
  /** A change's id; a ParentChild's split into `record` and `parent`. */
  id?: string;
  record?: string;
  parent?: string;
  /** A Couple's person1 and person2; a ParentChild's parent and child. */
  a?: End;
  b?: End;
  subtype?: ParentSubtype;
  facts: UserTreeSaveFact[];
  sources: UserTreeSourceRef[];
  removeSources: string[];
  remove: string[];
}

function refuse(message: string): never {
  throw new RoutineAnswer(`user_tree_save: ${message} Nothing was sent.`);
}

const TOP_KEYS = new Set(["persons", "relationships", "sources", "removePersonIds", "removeRelationshipIds"]);
const REL_KEYS = new Set(["id", "type", "person1", "person2", "parent", "child", "subtype", "facts", "sources", "removeSources", "remove"]);
const PERSON_KEYS = new Set(["id", "key", "gender", "names", "facts", "family_tree_id", "sources", "remove"]);
const NAME_KEYS = new Set(["id", "given", "surname", "prefix", "suffix", "type", "preferred", "sources", "removeSources"]);
const FACT_KEYS = new Set(["id", "type", "date", "place", "standard_place", "value", "sources", "removeSources"]);
const SOURCE_KEYS = new Set(["key", "title", "citation", "url"]);
const REF_KEYS = new Set(["ref"]);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkKeys(where: string, v: Record<string, unknown>, allowed: Set<string>): void {
  for (const k of Object.keys(v)) {
    if (allowed.has(k)) continue;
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
    refuse(
      `\`${k}\`: this tool does not take it. It takes \`persons\`, \`relationships\`, \`sources\`, \`removePersonIds\` ` +
        "and `removeRelationshipIds`.",
    );
  }
  const sources = parseSources(input.sources);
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
  const personKeys = new Set(persons.map((p) => p.key).filter((k): k is string => !!k));
  const relationships = list("relationships", input.relationships).map((raw, i) => parseRelationship(`relationships[${i}]`, raw, personKeys));
  const removeRelationshipIds = list("removeRelationshipIds", input.removeRelationshipIds).map((id, i) => {
    const s = optString(`removeRelationshipIds[${i}]`, id)?.trim();
    if (!s) refuse(`removeRelationshipIds[${i}] must be a relationship id.`);
    return normalizeRelId(s);
  });
  if (persons.length === 0 && removePersonIds.length === 0 && relationships.length === 0 && removeRelationshipIds.length === 0) {
    refuse("nothing to save: send `persons`, `relationships`, `removePersonIds` or `removeRelationshipIds`.");
  }
  const keyed = new Set(sources.map((x) => x.key));
  const allRefs = [
    ...persons.flatMap((p, i) => refsOf(`persons[${i}]`, p)),
    ...relationships.flatMap((r) => relRefsOf(r)),
  ];
  {
    for (const { where, ref } of allRefs) {
      if (!keyed.has(ref) && isArkLike(ref) && !recordArkOf(ref)) {
        refuse(`${where}: ${ref} is not a FamilySearch record or image ARK. A record is cited by its \`ark:/61903/1:1:…\` ARK; a person is never a source.`);
      }
    }
  }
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
  const relIds = new Set<string>();
  for (const r of relationships) {
    if (!r.id) continue;
    if (relIds.has(r.id)) refuse(`relationship ${r.id} is named twice; send all of its changes in one entry.`);
    relIds.add(r.id);
  }
  for (const id of removeRelationshipIds) {
    if (relIds.has(id)) refuse(`relationship ${id} is both changed and removed in this call.`);
  }
  const removed = new Set(removePersonIds);
  for (const r of relationships) {
    for (const e of [r.a, r.b]) {
      if (e?.id && removed.has(e.id)) refuse(`${r.where} names ${e.id}, who is removed in this call.`);
    }
  }
  return {
    persons,
    relationships,
    sources,
    removePersonIds: [...new Set(removePersonIds)],
    removeRelationshipIds: [...new Set(removeRelationshipIds)],
  };
}

/** Top-level `sources`: `{key, title, citation?, url?}`, a source that is not a FamilySearch record. */
function parseSources(raw: unknown): UserTreeSaveSource[] {
  const keys = new Set<string>();
  return list("sources", raw).map((x, i): UserTreeSaveSource => {
    const w = `sources[${i}]`;
    if (!isObject(x)) refuse(`${w} must be an object.`);
    checkKeys(w, x, SOURCE_KEYS);
    const key = optString(`${w}.key`, x.key)?.trim();
    if (!key) refuse(`${w} needs a \`key\`, which a \`ref\` in this call names it by.`);
    if (keys.has(key)) refuse(`the source key "${key}" is used twice.`);
    keys.add(key);
    const title = optString(`${w}.title`, x.title)?.trim();
    if (!title) refuse(`${w} needs a \`title\`.`);
    const citation = optString(`${w}.citation`, x.citation)?.trim();
    const url = optString(`${w}.url`, x.url)?.trim();
    if (url && recordArkOf(url)) {
      refuse(`${w}.url is a FamilySearch record or image: cite it by its ARK (${recordArkOf(url)}) in a \`ref\`, with no entry in \`sources\`.`);
    }
    return { key, title, ...(citation ? { citation } : {}), ...(url ? { url } : {}) };
  });
}

/** `sources`: `[{ref}]`, each ref once, an ARK in its one spelling. */
function parseSourceRefs(where: string, raw: unknown): UserTreeSourceRef[] {
  const out: UserTreeSourceRef[] = [];
  for (const [i, x] of list(where, raw).entries()) {
    if (!isObject(x)) refuse(`${where}[${i}] must be an object, \`{ref}\`.`);
    checkKeys(`${where}[${i}]`, x, REF_KEYS);
    const ref = optString(`${where}[${i}].ref`, x.ref)?.trim();
    if (!ref) refuse(`${where}[${i}] needs a \`ref\`: a source id, a key from this call's \`sources\`, or a record ARK.`);
    const norm = normRef(ref);
    if (!out.some((r) => r.ref === norm)) out.push({ ref: norm });
  }
  return out;
}

/** `removeSources`: source ids. */
function parseRemoveSources(where: string, raw: unknown): string[] {
  const out = list(where, raw).map((x, i) => {
    const v = optString(`${where}[${i}]`, x)?.trim();
    if (!v) refuse(`${where}[${i}] must be a source id.`);
    return normRef(v);
  });
  return [...new Set(out)];
}

/** A record or image ARK in its one spelling; any other ref as sent. */
function normRef(ref: string): string {
  return recordArkOf(ref) ?? ref.trim();
}

function isArkLike(ref: string): boolean {
  return /ark:\/61903\//i.test(ref) || /^\d:\d:/.test(ref);
}

/** Every ref an entry names, in `sources`, `removeSources` and `remove`. */
function refsOf(where: string, p: UserTreeSavePerson): Array<{ where: string; ref: string }> {
  const out: Array<{ where: string; ref: string }> = [];
  for (const r of p.sources ?? []) out.push({ where: `${where}.sources`, ref: r.ref });
  for (const [kind, entries] of [["names", p.names ?? []], ["facts", p.facts ?? []]] as const) {
    for (const [i, e] of entries.entries()) {
      for (const r of e.sources ?? []) out.push({ where: `${where}.${kind}[${i}].sources`, ref: r.ref });
      for (const r of e.removeSources ?? []) out.push({ where: `${where}.${kind}[${i}].removeSources`, ref: r });
    }
  }
  for (const r of p.remove ?? []) if (isArkLike(r)) out.push({ where: `${where}.remove`, ref: r });
  return out;
}

/** An entry's `sources` and `removeSources`; one ref in both refuses. */
function parseEntrySources(w: string, raw: Record<string, unknown>, out: { sources?: UserTreeSourceRef[]; removeSources?: string[] }): void {
  const sources = parseSourceRefs(`${w}.sources`, raw.sources);
  const removeSources = parseRemoveSources(`${w}.removeSources`, raw.removeSources);
  const both = removeSources.find((r) => sources.some((x) => x.ref === r));
  if (both) refuse(`${w} names ${both} in both \`sources\` and \`removeSources\`.`);
  if (sources.length > 0) out.sources = sources;
  if (removeSources.length > 0) out.removeSources = removeSources;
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
    for (const f of ["id", "given", "surname", "prefix", "suffix", "type"] as const) {
      const v = optString(`${w}.${f}`, n[f]);
      if (v !== undefined) out[f] = f === "id" ? v.trim() : v;
    }
    const pref = optBool(`${w}.preferred`, n.preferred);
    if (pref !== undefined) out.preferred = pref;
    parseEntrySources(w, n, out);
    if (!out.id && !(out.given ?? "").trim() && !(out.surname ?? "").trim()) refuse(`${w} needs a given name or a surname.`);
    if (!out.id && out.removeSources) refuse(`${w} is a new name, so it has no source to untie.`);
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
    parseEntrySources(w, f, out);
    if (!out.id && out.removeSources) refuse(`${w} is a new fact, so it has no source to untie.`);
    return out;
  });
  const ft = optString(`${where}.family_tree_id`, raw.family_tree_id)?.trim();
  const sources = parseSourceRefs(`${where}.sources`, raw.sources);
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
  if (ft) out.family_tree_id = normalizePersonId(ft);
  if (sources.length > 0) out.sources = sources;
  if (remove.length > 0) out.remove = [...new Set(remove.map(normRef))];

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
    const withId = [...(out.names ?? []), ...(out.facts ?? [])].find((e) => e.id);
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
    const factKeys = new Set<string>();
    for (const f of out.facts ?? []) {
      if (!f.type) continue;
      const k = heldAfter("", {}, f).key;
      if (factKeys.has(k)) refuse(`${where} has the same ${canonicalFactType(f.type)} twice: send it once.`);
      factKeys.add(k);
    }
    const nameKeys = new Map<string, string>();
    for (const n of out.names ?? []) {
      const k = nameKey(n);
      const first = nameKeys.get(k);
      if (first !== undefined) refuse(`${where} has the name ${first} twice: send it once.`);
      nameKeys.set(k, nameText(n));
    }
  }
  return out;
}

/** A `value` on a birth, christening, death or burial fits in a fact's reason. */
function checkVitalValue(where: string, value: string | undefined): void {
  const n = value === undefined ? 0 : [...value].length;
  if (n > USER_TREE_VITAL_VALUE_MAX_CHARS) {
    refuse(`${where}.value is ${n} characters; a birth, christening, death or burial holds at most ${USER_TREE_VITAL_VALUE_MAX_CHARS.toLocaleString("en-US")}. Put the rest in a research note on the person with user_tree_note.`);
  }
}

/** A relationship id: a couple's as sent, a ParentChild's record and person id each in its one spelling. */
function normalizeRelId(id: string): string {
  const pc = parseParentChildId(id.trim());
  return pc ? parentChildId(pc.record.trim(), normalizePersonId(pc.parent)) : id.trim();
}

/** A relationship entry's refs, in `sources`, `removeSources`, `remove` and its facts. */
function relRefsOf(r: RelEntry): Array<{ where: string; ref: string }> {
  const out: Array<{ where: string; ref: string }> = [];
  for (const x of r.sources) out.push({ where: `${r.where}.sources`, ref: x.ref });
  for (const x of r.removeSources) out.push({ where: `${r.where}.removeSources`, ref: x });
  for (const [i, f] of r.facts.entries()) {
    for (const x of f.sources ?? []) out.push({ where: `${r.where}.facts[${i}].sources`, ref: x.ref });
    for (const x of f.removeSources ?? []) out.push({ where: `${r.where}.facts[${i}].removeSources`, ref: x });
  }
  for (const x of r.remove) if (isArkLike(x)) out.push({ where: `${r.where}.remove`, ref: x });
  return out;
}

function parseRelationship(where: string, raw: unknown, personKeys: Set<string>): RelEntry {
  if (!isObject(raw)) refuse(`${where} must be an object.`);
  checkKeys(where, raw, REL_KEYS);
  const id = optString(`${where}.id`, raw.id)?.trim() || undefined;
  const typeText = optString(`${where}.type`, raw.type)?.trim();
  let type: RelEntry["kind"] | undefined;
  if (typeText !== undefined) {
    const t = RELATIONSHIP_TYPES.find((x) => x.toLowerCase() === typeText.toLowerCase());
    if (!t) refuse(`${where}.type must be Couple or ParentChild.`);
    type = t as RelEntry["kind"];
  }
  const pc = id ? parseParentChildId(id) : undefined;
  const kind: RelEntry["kind"] | undefined = id ? (pc ? "ParentChild" : "Couple") : type;
  if (!kind) refuse(`${where} is a new relationship and needs a \`type\`, Couple or ParentChild.`);
  if (id && type && type !== kind) {
    refuse(`${where}: ${id} is a ${kind === "Couple" ? "couple's" : "ParentChild's"} id, and \`type\` says ${type}. A ParentChild's id is its record's id, a dot and the parent's id.`);
  }
  const [aKey, bKey] = kind === "Couple" ? (["person1", "person2"] as const) : (["parent", "child"] as const);
  for (const k of kind === "Couple" ? ["parent", "child", "subtype"] : ["person1", "person2", "facts"]) {
    if (raw[k] !== undefined && raw[k] !== null) refuse(`${where} is a ${kind} and takes no \`${k}\`.`);
  }
  const end = (k: string): End | undefined => {
    const v = optString(`${where}.${k}`, raw[k])?.trim();
    if (!v) return undefined;
    if (personKeys.has(v)) return { key: v };
    return { id: normalizePersonId(v) };
  };
  const a = end(aKey);
  const b = end(bKey);
  let subtype: ParentSubtype | undefined;
  const st = optString(`${where}.subtype`, raw.subtype)?.trim();
  if (st !== undefined && st !== "") {
    subtype = PARENT_SUBTYPES.find((x) => x.toLowerCase() === st.toLowerCase());
    if (!subtype) refuse(`${where}.subtype must be one of ${PARENT_SUBTYPES.join(", ")}.`);
  }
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
      if (/^data:/i.test(out.type.trim())) refuse(`${w}.type: write the label itself (\`Engagement\`), not a \`data:,\` type.`);
      out.type = canonicalCoupleType(out.type);
    } else if (!out.id) {
      refuse(`${w} needs a \`type\`.`);
    }
    parseEntrySources(w, f, out);
    if (!out.id && out.removeSources) refuse(`${w} is a new fact, so it has no source to untie.`);
    return out;
  });
  const entry: RelEntry = { where, kind, facts, sources: [], removeSources: [], remove: [] };
  const srcs: { sources?: UserTreeSourceRef[]; removeSources?: string[] } = {};
  parseEntrySources(where, raw, srcs);
  entry.sources = srcs.sources ?? [];
  entry.removeSources = srcs.removeSources ?? [];
  entry.remove = [
    ...new Set(
      list(`${where}.remove`, raw.remove).map((r, i) => {
        const s = optString(`${where}.remove[${i}]`, r)?.trim();
        if (!s) refuse(`${where}.remove[${i}] must be an id.`);
        return normRef(s);
      }),
    ),
  ];
  if (a) entry.a = a;
  if (b) entry.b = b;
  if (subtype) entry.subtype = subtype;
  if (id) {
    entry.id = pc ? parentChildId(pc.record, normalizePersonId(pc.parent)) : id;
    if (pc) {
      entry.record = pc.record;
      entry.parent = normalizePersonId(pc.parent);
    }
    for (const e of [a, b]) {
      if (e?.key) refuse(`${where}: "${e.key}" is a new person, and ${id} already has its people. A parent is never replaced in place: remove the relationship with removeRelationshipIds and add a new one.`);
    }
    return entry;
  }
  if (!a || !b) refuse(`${where} is a new ${kind} and needs \`${aKey}\` and \`${bKey}\`: a person id or a \`key\` from this call.`);
  if ((a.id ?? a.key) === (b.id ?? b.key) && !!a.key === !!b.key) {
    refuse(kind === "Couple" ? `${where} is a couple of one person with themself.` : `${where} makes a person their own parent.`);
  }
  if (entry.remove.length > 0) refuse(`${where} is a new relationship, so it has nothing to remove.`);
  if (entry.removeSources.length > 0) refuse(`${where} is a new relationship, so it has no source to untie.`);
  if (facts.some((f) => f.id)) refuse(`${where} is a new relationship, so none of its facts has an id yet.`);
  return entry;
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
 * latest possible birth year (the earliest of the person's own dated facts' years and
 * `limits`: the couples they are in, and their relatives by the table in "Living") is
 * more than 110 years back.
 */
export function isDeceased(facts: LivingFact[], limits: number[], thisYear: number): boolean {
  if (facts.some((f) => ["Death", "Burial"].includes(f.label) || ["Death", "Burial"].includes(alternateKind(f.label) ?? ""))) {
    return true;
  }
  const years = [...facts.map((f) => countedYear(f.date)), ...limits].filter((y): y is number => y !== undefined);
  if (years.length === 0) return false;
  return thisYear - Math.min(...years) > LIVING_SPAN_YEARS;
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
  return withSessionLock(principal, () => new Save(principal, parsed, deadline).run(), { waitUntil: deadline });
}

// ─── The copy's writes ────────────────────────────────────────────────────

/** A relationship's end in a copy: a saved person's id, or the `key` of a person the copy creates. */
export type CopyEnd = { id: string } | { key: string };

/** A relationship a copy adds, as Family Tree records it. */
export type CopyRelationship =
  | { type: "Couple"; person1: CopyEnd; person2: CopyEnd; facts: UserTreeSaveFact[] }
  | { type: "ParentChild"; parent: CopyEnd; child: CopyEnd; subtype?: ParentSubtype };

/** What user_tree_copy hands the save (spec, "Copying and merging"). */
export interface CopyPlan {
  /** The people to create: each entry has a `key`, `gender`, names and facts. */
  persons: Array<{ entry: UserTreeSavePerson; familyTreeId: string; living: boolean }>;
  relationships: CopyRelationship[];
  /** Each copied fact's place as Family Tree standardized it, by the fact entry. */
  places: Map<UserTreeSaveFact, { original: string; description?: string }>;
  /** The `AI Research` group the copy found, with its tree when it has one. */
  group: { groupId: string; treeId?: string } | null;
}

/** The save's copy mode: each difference from a save is behind it (issue #5176). */
interface CopyMode {
  persons: Map<UserTreeSavePerson, { familyTreeId: string; living: boolean }>;
  places: CopyPlan["places"];
  group: CopyPlan["group"];
}

/**
 * user_tree_copy's writes, through the save's pipeline in copy mode: a new person is
 * linked to their Family Tree person by an update right after the create (a link
 * sent in a create is dropped, measured); nobody is read after a create; `living`
 * goes as Family Tree gave it and the living rule does not run; a fact's place goes
 * as Family Tree standardized it, with no lookup and no reason. The caller holds the
 * researcher's lock for the whole call: this takes none (the lock is not re-entrant).
 */
export async function saveCopy(principal: Principal, plan: CopyPlan, deadline: number): Promise<UserTreeSaveResult> {
  const end = (e: CopyEnd): End => ("id" in e ? { id: e.id } : { key: e.key });
  const relationships = plan.relationships.map(
    (r, i): RelEntry => ({
      where: `relationships[${i}]`,
      kind: r.type,
      ...(r.type === "Couple"
        ? { a: end(r.person1), b: end(r.person2) }
        : { a: end(r.parent), b: end(r.child), ...(r.subtype ? { subtype: r.subtype } : {}) }),
      facts: r.type === "Couple" ? r.facts : [],
      sources: [],
      removeSources: [],
      remove: [],
    }),
  );
  const copy: CopyMode = {
    persons: new Map(plan.persons.map((p) => [p.entry, { familyTreeId: p.familyTreeId, living: p.living }])),
    places: plan.places,
    group: plan.group,
  };
  const parsed: Parsed = { persons: plan.persons.map((p) => p.entry), relationships, sources: [], removePersonIds: [], removeRelationshipIds: [] };
  return new Save(principal, parsed, deadline, copy).run();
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
  | { kind: "retype"; row: Row; to: string; change: UserTreeSaveFact; keptLiving?: boolean; outcome?: WriteOutcome }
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
  /** What its write became of, and the id it was saved under. */
  outcome?: WriteOutcome;
  savedId?: string;
}

/** A source description this save makes from a `key` or for a record ARK, or one
 *  for that ARK found on a rule-1 read, which every `ref` to it in the save uses. */
interface Desc {
  key?: string;
  ark?: string;
  title?: string;
  citation?: string;
  about?: string;
  /** Its id: found on a read, or answered by its create. */
  id?: string;
  found?: boolean;
  outcome?: WriteOutcome;
}

/**
 * A source reference on a person: one on rule 1's read, or one this save attaches.
 * Its tags are rewritten whole (measured), from the read and the ops on it.
 */
interface Ref {
  refId?: string;
  descriptionId?: string;
  descriptionUrl?: string;
  /** A description this save makes or found for an ARK. */
  desc?: Desc;
  /** The record the description's `about` names. */
  ark?: string;
  /** The tags as stored: as read, then as each write of it left them. */
  stored: FSSourceTag[];
  ops: TagOp[];
  /** The re-tie write's answer was lost: the tags step applies the re-tie again. */
  retieLost?: boolean;
  /** On a record: comes off it when no tag is left, though it had none to begin with. */
  drop?: boolean;
  /** A parent removal's clean-up: sent in the removal step, or left to the tags step
   *  because this save ties the reference to another parent of the record. */
  cleanUp?: "sent" | "deferred";
  /** Its tags-step write was lost or not sent: it may have landed, so nothing more is sent for it. */
  tagsLost?: boolean;
}

/** What a source tied to a fact or name supports, for the answer and for what was not sent. */
interface Tie {
  /** `person`: on the person, or on a couple itself, tied to nothing; `link`: on one
   *  parent's link of a child-and-parents record. */
  kind: "fact" | "name" | "person" | "link";
  what: string;
  /** The tag naming it after the save; undefined when it is not known. */
  tag: () => FSSourceTag | undefined;
  /** Its id after the save, for the answer. */
  id: () => string | undefined;
  /** Whether it is there to tie to: written and saved, or not written in this save. */
  ok: () => boolean;
  /** Why a tie to it was not sent, when it is not `ok`. */
  why: string;
}

/** One change to a reference's tags. Ops of one phase apply in `order`. */
interface TagOp {
  phase: "retie" | "tags";
  order: number;
  when: () => boolean;
  apply: (tags: FSSourceTag[]) => FSSourceTag[];
  /** A source this call ties to a fact or name (`sources`), or attaches untied. */
  tie?: Tie;
  /** What it was and why it was not sent, when `when` does not hold. */
  report?: { what: (ref: string) => string; why: () => string };
  /** Takes a record's reference off the record when no tag is left. */
  drop?: boolean;
}

/** The sources side of a person, a couple or a record: their references, the ids a tag may name, what this call tied. */
interface SourcePlan {
  refs: Ref[];
  /** The fact and name ids (a record's marker ids) after each write: a tag naming another is dropped. */
  live: Set<string>;
  tied: Array<{ kind: Tie["kind"]; id?: string; ref: string }>;
}

/** Where a reference is written: a person, a couple or a child-and-parents record. */
interface Holder {
  /** The person a problem is filed under; none for a relationship. */
  person?: string;
  /** The write that attaches a reference (no id) or sends it again by its id. */
  request: (ref: { id?: string; description: string; tags: FSSourceTag[] }) => WriteRequest;
  /** The id an attach answered with. */
  refIdOf: (out: Extract<WriteOutcome, { kind: "ok" }>) => string | undefined;
  /** A record: a reference left with no tag comes off it (at the end), since with no
   *  tag it would read on every parent the record holds. */
  record?: RecordPlan;
}

/** What a name write became of: the id now holding the text sent, and after a move the id holding the former preferred text. */
interface NameResult {
  out?: WriteOutcome;
  id?: string;
  formerId?: string;
  move: boolean;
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
  /** The facts the person holds after the save, by the key they are compared by. */
  held: Map<string, Held>;
  /** The keys of the new facts this call sends the person. */
  sent: Set<string>;
  /** The Family Tree person the link the save leaves names. */
  familyTreeId?: string;
  /** Each fact's type after each write that answered, for whether the person is living. */
  labels: Map<string, string>;
  /** What an early op that freed a vital became of, by the vital. */
  freed: Map<VitalKind, WriteOutcome | undefined>;
  src: SourcePlan;
  /** References this save deletes from the person (`remove`). */
  sourceRemovals: Ref[];
  nameResults: Map<UserTreeSaveName, NameResult>;
  out: UserTreeSavedPerson;
}

/** A note on a couple, as read: a couple fact of a type couples do not store. */
interface CoupleNote {
  id: string;
  subject: string;
  text: string;
  fact: UserTreeFact;
}

/** One of a couple's facts this save writes. */
interface CoupleFactPlan {
  change: UserTreeSaveFact;
  /** The type after the save, and whether a couple stores it; any other is a note. */
  label: string;
  stored: boolean;
  /** The stored fact or the note this change names by id, as read. */
  row?: Row;
  note?: CoupleNote;
  /** A note's `Sources:` line: the references named on it, and ids kept from the line as read. */
  lineRefs: Ref[];
  keptIds: string[];
  /** A kind change: the stored fact or the note it takes the place of, deleted once it is saved. */
  replaces?: { row?: Row; note?: CoupleNote; outcome?: WriteOutcome };
  outcome?: WriteOutcome;
  savedId?: string;
  /** What the answer gives for it, once saved. */
  fact?: UserTreeFact;
}

/** A couple this save creates or changes. */
interface CouplePlan {
  entry: RelEntry;
  /** A removal of this same couple this save makes first: nothing is sent unless it is saved. */
  dependsOn?: Array<{ id: string; outcome?: WriteOutcome }>;
  id?: string;
  ends: [End, End];
  what: string;
  isNew: boolean;
  rows: Row[];
  notes: CoupleNote[];
  src: SourcePlan;
  holder: Holder;
  createOutcome?: WriteOutcome;
  facts: CoupleFactPlan[];
  removeRows: Row[];
  removeNotes: CoupleNote[];
  removeRefs: Ref[];
  out: UserTreeRelationship;
  wrote: boolean;
  /** Not sent, because the removal it depends on was not saved. */
  skipped?: boolean;
}

/** One parent's removal from a record: `DELETE …/parentN`, or the record's `DELETE` when no parent is left. */
interface RemovalPlan {
  id: string;
  pid: string;
  slot: Slot;
  /** The record goes with it: this was its only parent, or every parent is removed. */
  whole: boolean;
  outcome?: WriteOutcome;
  /** The markers the parent had, from the read before the removal. */
  markerIds: Set<string>;
}

/** A child-and-parents record this save writes to. */
interface RecordPlan {
  /** Its id, or `new:<n>` for one this save creates. */
  key: string;
  id?: string;
  child: End;
  raw?: RecordLike;
  /** The parents after this save's removals and joins. */
  slots: Record<Slot, End | undefined>;
  /** The markers as stored: as read, then as each write left them. */
  markers: Record<Slot, FSFact[]>;
  src: SourcePlan;
  holder: Holder;
  isNew: boolean;
  createOutcome?: WriteOutcome;
  removals: RemovalPlan[];
  links: LinkPlan[];
  /** A `BiologicalParent` marker given to the other parent, to tie to them a source with no tag. */
  extraMarkers: Map<Slot, { outcome?: WriteOutcome }>;
  /** References left with no tag, taken off at the end. */
  dropRefs: Ref[];
  wholeGone: () => boolean;
}

/** One parent's link this save adds or changes. */
interface LinkPlan {
  entry: RelEntry;
  rec: RecordPlan;
  parent: End;
  slot?: Slot;
  isNew: boolean;
  /** A new parent put in the empty slot of an existing record. */
  join: boolean;
  /** A removal of this same link this save makes first: nothing is sent unless it is saved. */
  dependsOn?: RemovalPlan[];
  /** The removal that empties the slot a join fills. */
  waitsOn?: RemovalPlan;
  /** A marker sent with no id: in the create, in the fill, or on its own. */
  newMarker?: string;
  /** A marker sent again by its id. */
  markerChange?: { id: string; type: string };
  outcome?: WriteOutcome;
  markerOutcome?: WriteOutcome;
  what: string;
  out: UserTreeRelationship;
  wrote: boolean;
}

/** A person this save creates. */
interface Fresh {
  input: UserTreeSavePerson;
  id?: string;
  read?: TreePersonRead;
  src?: SourcePlan;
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
  /** The descriptions this save makes or found, by `key:<k>` or by ARK. */
  private readonly descs = new Map<string, Desc>();
  /** A description id a `ref` names that is on no person's read: what its GET found. */
  private readonly lookedUp = new Map<string, { ark?: string }>();
  /** Each new person's references, made before the create, tied after it. */
  private readonly freshRefs = new Map<UserTreeSavePerson, Ref[]>();
  /** Why the save stopped; every write after it is not sent. */
  private stopped?: string;
  /** Rule 1's read of every person named, and of each end of a relationship named. */
  private reads = new Map<string, TreePersonRead>();
  /** People a relationship names who have no `persons` entry: planned as a saved person with nothing to write. */
  private readonly endPersons: UserTreeSavePerson[] = [];
  /** Each relationship named by id, read before anything is sent: `C:<couple id>`, `R:<record id>`. */
  private readonly relReads = new Map<string, FSRelationship | FSChildAndParentsRelationship>();
  private readonly couples: CouplePlan[] = [];
  private readonly records = new Map<string, RecordPlan>();
  private readonly links: LinkPlan[] = [];
  private readonly coupleRemovals: Array<{ id: string; outcome?: WriteOutcome }> = [];
  /** Entries this save sends nothing for: a duplicate, or a relationship named twice. */
  private readonly skippedEntries = new Set<RelEntry>();
  private newRecords = 0;
  private readonly removedRels: string[] = [];
  /** The record each description id names (`""` for none), from a description's GET. */
  private readonly aboutById = new Map<string, string>();
  private readonly thisYear = new Date().getUTCFullYear();

  constructor(
    private readonly principal: Principal,
    private readonly input: Parsed,
    private readonly deadline: number,
    /** user_tree_copy's mode (`saveCopy`); a save has none. */
    private readonly copy?: CopyMode,
  ) {
    this.w = new TreeWriter(principal, deadline - ANSWER_RESERVE_MS);
  }

  /** What this call is, in what it says. */
  private get kind(): string {
    return this.copy ? "copy" : "save";
  }

  async run(): Promise<UserTreeSaveResult> {
    // A copy found the group already, inside the lock it holds.
    const group = this.copy ? this.copy.group : await findResearchGroup(this.principal, this.deadline);
    this.groupId = group?.groupId;
    if (group?.treeId) this.tree = { groupId: group.groupId, treeId: group.treeId };
    await this.checkNamed();
    // A copy keeps Family Tree's living status: the living rule does not run (spec, "Living").
    if (!this.copy) {
      const bad: string[] = [];
      for (const s of this.saved.values()) await this.planLiving(s, bad);
      if (bad.length > 0) refuse(`${bad.join("; ")}. user_tree_read gives every id on a saved person.`);
    }
    await this.planSources();

    try {
      await this.createDescriptions();
      await this.createPeople();
      for (const f of this.fresh) this.planFreshSources(f);
      for (const s of this.saved.values()) {
        await this.sendEarly(s);
        await this.flush(this.personHolder(s.pid), s.src, "retie");
        await this.sendLater(s);
      }
      await this.removeRelationships();
      await this.sendRelationships();
      await this.sendTags();
      await this.finishCleanUps();
      await this.sendCoupleNotes();
      await this.removeLast();
      await this.removePeople();
    } catch (e) {
      if (!this.w.sent) throw e;
      this.stop(`FamilySearch failed part-way through the ${this.kind} (${message(e)})`);
    }
    const made = this.input.sources.flatMap((x) => {
      const id = this.descs.get(`key:${x.key}`)?.id;
      return id ? [{ key: x.key, id }] : [];
    });
    const relationships = this.answerRelationships();
    return {
      persons: this.answerPersons(),
      ...(relationships.length > 0 ? { relationships } : {}),
      ...(made.length > 0 ? { sources: made } : {}),
      ...(this.removedPersons.length > 0 ? { removedPersonIds: this.removedPersons } : {}),
      ...(this.removedRels.length > 0 ? { removedRelationshipIds: this.removedRels } : {}),
      ...(this.refused.length > 0 ? { refused: this.refused } : {}),
      ...(this.unconfirmed.length > 0 ? { unconfirmed: this.unconfirmed } : {}),
      ...(this.notSent.length > 0 ? { notSent: this.notSent } : {}),
      ...(this.treeCreated ? { treeCreated: this.treeCreated } : {}),
      ...(this.warnings.length > 0 ? { warnings: this.warnings } : {}),
    };
  }

  // ─── Rule 1: everyone named is read, and must be in the tree ───────────

  private async checkNamed(): Promise<void> {
    const relPeople = await this.readNamedRelationships();
    const ends = this.input.relationships.filter((e) => !e.id).flatMap((e) => [e.a?.id, e.b?.id]).filter((x): x is string => !!x);
    const named = [...new Set([...this.input.persons.filter((p) => p.id).map((p) => p.id!), ...this.input.removePersonIds, ...relPeople, ...ends])];
    const removing = new Set(this.input.removePersonIds);
    const reads = await checkTreePeople(this.principal, {
      tool: this.copy ? "user_tree_copy" : "user_tree_save",
      tree: this.tree,
      pids: named,
      deadline: this.deadline,
      offerNew: !this.copy,
      sourceDescriptions: new Set(this.input.persons.filter((p) => p.id && namesSource(p)).map((p) => p.id!)),
    });
    this.reads = reads;

    const bad: string[] = [];
    for (const p of this.input.persons) {
      if (!p.id) continue;
      const s = this.plan(p, reads.get(p.id)!, bad);
      this.saved.set(p.id, s);
    }
    for (const e of this.input.relationships) {
      for (const pid of [e.a?.id, e.b?.id]) {
        if (!pid || removing.has(pid) || this.saved.has(pid) || this.endPersons.some((x) => x.id === pid)) continue;
        const p: UserTreeSavePerson = { id: pid };
        this.endPersons.push(p);
        this.saved.set(pid, this.plan(p, reads.get(pid)!, bad));
      }
    }
    if (bad.length > 0) refuse(`${bad.join("; ")}. user_tree_read gives every id on a saved person.`);
    const relBad: string[] = [];
    await this.planRelationships(relBad);
    if (relBad.length > 0) refuse(`${relBad.join("; ")}. user_tree_read gives every id on a relationship.`);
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
      held: new Map(),
      sent: new Set(),
      ...((p.family_tree_id ?? familyTreeIdOf(read.person)) ? { familyTreeId: p.family_tree_id ?? familyTreeIdOf(read.person) } : {}),
      labels: new Map(rows.map((r) => [r.id, r.label])),
      freed: new Map(),
      src: { refs: refsOfRead(read), live: new Set([...rows.map((r) => r.id), ...names.map((n) => n.id).filter((x): x is string => !!x)]), tied: [] },
      sourceRemovals: [],
      nameResults: new Map(),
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
      // A source on the person, by its description's id or its record's ARK.
      const refs = refsNamed(id, s.src.refs);
      if (refs.length > 0) {
        s.sourceRemovals.push(...refs.filter((r) => !s.sourceRemovals.includes(r)));
        continue;
      }
      bad.push(`${id} is not a fact, name or source on ${pid} (a note is deleted with user_tree_note)`);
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

    // A new fact the person holds after the save, or one sent twice, is a duplicate: a
    // fact changed by id is held as it will be. A vital is left to the one-of-each rule above.
    const byId = new Map((p.facts ?? []).filter((f) => f.id).map((f) => [f.id!, f]));
    const held = s.held;
    for (const r of rows) {
      if (removed.has(r.id)) continue;
      const h = heldAfter(r.id, valuesOfRow(r), byId.get(r.id));
      if (!held.has(h.key)) held.set(h.key, h);
    }
    const sent = s.sent;
    for (const f of fresh) {
      if (!f.type || vitalKind(canonicalFactType(f.type))) continue;
      const k = heldAfter("", {}, f).key;
      const h = held.get(k);
      if (h) bad.push(`${pid} already has this ${h.label} (${h.what}): leave it out, or change ${h.id} by its id`);
      else if (sent.has(k)) bad.push(`${pid} is sent the same ${canonicalFactType(f.type)} twice in this call: send it once`);
      sent.add(k);
    }
    const namesById = new Map((p.names ?? []).filter((n) => n.id).map((n) => [n.id!, n]));
    const heldNames = new Map<string, { id: string; text: string }>();
    for (const n of names) {
      if (!n.id || removing.has(n.id)) continue;
      const after = nameAfter(n, namesById.get(n.id));
      const k = nameKey(after);
      if (!heldNames.has(k)) heldNames.set(k, { id: n.id, text: nameText(after) });
    }
    const sentNames = new Map<string, string>();
    for (const n of p.names ?? []) {
      if (n.id) continue;
      const k = nameKey(n);
      const h = heldNames.get(k);
      const first = sentNames.get(k);
      if (h) bad.push(`${pid} already has the name ${h.text} (${h.id}): leave it out, or change ${h.id} by its id`);
      else if (first !== undefined) bad.push(`${pid} is sent the name ${first} twice in this call: send it once`);
      else sentNames.set(k, nameText(n));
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
      if (!f.id || !factChanges(f)) continue;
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
  private async planLiving(s: Saved, bad: string[]): Promise<void> {
    const p = s.input;
    const removedFacts = s.early.filter((o): o is Extract<EarlyOp, { kind: "removeFact" }> => o.kind === "removeFact").map((o) => o.row);
    const relatives = this.joinedIds().has(s.pid) ? this.relativeLimits({ id: s.pid }) : [];
    if (!((p.facts ?? []).some((f) => !f.id || factChanges(f)) || removedFacts.length || relatives.length)) return;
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
        // Kept as an alternate, it is compared as a new fact of that type is.
        const k = heldAfter("", {}, { ...newDeath.change, type: newDeath.label }).key;
        const h = s.held.get(k);
        if (h) bad.push(`${s.pid} already has this ${h.label} (${h.what}), which their new Death would be saved as: leave it out, or change ${h.id} by its id`);
        else if (s.sent.has(k)) bad.push(`${s.pid} is sent the same ${newDeath.label} twice in this call, the new Death being saved as one: send it once`);
      }
      if (toDeath) {
        toDeath.to = alternateLabel("Death");
        toDeath.keptLiving = true;
        // Held as an alternate, it is compared with the new facts the call sends.
        const h = heldAfter(toDeath.row.id, valuesOfRow(toDeath.row), { ...toDeath.change, type: toDeath.to });
        if (s.sent.has(h.key)) bad.push(`${s.pid}'s fact ${h.id}, changed to Death, is saved as ${h.label} (${h.what}), the same as a new fact this call sends: leave the new one out`);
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
    if (!isDeceased(final, [...coupleYearsOf(s.read), ...relatives], this.thisYear)) return;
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
    this.warnings.push(`The ${this.kind} stopped: ${reason}. What is listed as not sent was not sent.`);
  }

  /**
   * One write, recorded in the answer by what became of it. A write that makes
   * something new is sent once; a write by id and a delete are sent once more after
   * no answer. Never throws.
   */
  private async write(person: string | undefined, what: string, req: WriteRequest, kind: SendKind): Promise<WriteOutcome | undefined> {
    const who = person === undefined ? {} : { person };
    if (this.stopped) {
      this.notSent.push({ ...who, what, reason: this.stopped });
      return undefined;
    }
    let out: WriteOutcome;
    try {
      out = kind === "new" ? await this.w.send(req) : await this.w.sendOnceMore(req);
    } catch (e) {
      this.stop(message(e));
      this.notSent.push({ ...who, what, reason: this.stopped! });
      return undefined;
    }
    if (out.kind === "refused") this.refused.push({ ...who, what, reason: out.reason });
    else if (out.kind === "lost") {
      this.unconfirmed.push({
        ...who,
        what,
        reason: kind === "new" ? `sent once with no answer (${out.reason}), so it was not sent again: it may have been saved` : out.reason,
      });
    } else if (out.kind === "notSent") this.notSent.push({ ...who, what, reason: out.reason });
    else {
      if (person !== undefined) this.wroteTo.add(person);
      for (const w of out.warnings ?? []) this.warnings.push(`${person === undefined ? "" : `${person}: `}${what}: FamilySearch said "${w}".`);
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
          this.skipSources(p, this.stopped!);
        }
        return;
      }
    }
    const treeId = this.tree.treeId;
    for (const p of fresh) {
      const f: Fresh = { input: p };
      this.fresh.push(f);
      await this.createPerson(f, treeId);
    }
    // Un-hidden once a person's read after their create names the tree (in a copy,
    // which reads nobody after a create, once a create answered with the person's id);
    // until then it stays hidden, and the next save or copy that adds a person tries again.
    const first = this.fresh.find((f) => f.read || (this.copy && f.id))?.id;
    let problem: UnhideProblem | undefined;
    if (!first) problem = { reason: "no person was confirmed saved in it", mayBePublic: false };
    else if (this.stopped) problem = { reason: `the ${this.kind} stopped before it was made public`, mayBePublic: false };
    else {
      try {
        problem = await unhideTree(this.w, treeId, first, (m) => this.warnings.push(m));
      } catch (e) {
        problem = { reason: message(e), mayBePublic: false };
      }
    }
    // A save and a copy each make and un-hide the tree, so the answer names both.
    const next = "next save or copy";
    if (problem && first && !madeTree) {
      this.warnings.push(
        problem.mayBePublic
          ? `The tree may not have been made public: ${problem.reason}. The ${next} that adds a person makes sure.`
          : `The tree was not made public: ${problem.reason}. The ${next} that adds a person tries again.`,
      );
    }
    if (madeTree) {
      const state = problem?.mayBePublic
        ? `It may already be public: the change that makes it public got no answer (${problem.reason}), and the ${next} that adds a person makes sure.`
        : `It is still hidden (${problem?.reason}): the ${next} that adds a person makes it public.`;
      this.treeCreated = problem
        ? "This call made a tree named AI Research in the researcher's FamilySearch account, to keep what " +
          `this research finds. ${state} Tell the researcher: once public, its living people are hidden from ` +
          "everyone but them, and every conversation adds to it. Renaming it makes the next save or copy start a new one."
        : "This call made a tree named AI Research in the researcher's FamilySearch account, to keep " +
          "what this research finds. Tell the researcher: it is public on FamilySearch, its living people " +
          "are hidden from everyone but them, and every conversation adds to it. Renaming it makes the " +
          "next save or copy start a new one.";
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
      this.skipSources(p, this.stopped);
      return;
    }
    const facts = p.facts ?? [];
    const context = placesOf(facts);
    const preferredAt = Math.max(0, (p.names ?? []).findIndex((n) => n.preferred === true));
    // A copy sends Family Tree's own `living`; a save decides by the living rule.
    const copied = this.copy?.persons.get(p);
    const living = copied
      ? copied.living
      : !isDeceased(
          facts.map((x) => ({ label: x.type!, ...(x.date ? { date: x.date } : {}) })),
          p.key ? this.relativeLimits({ key: p.key }) : [],
          this.thisYear,
        );
    const body = {
      persons: [
        {
          personInfo: [{ treeId }],
          living,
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
      this.skipSources(p, this.stopped!);
      return;
    }
    if (out.kind === "refused") {
      this.refused.push({ person: who, what: "the new person", reason: out.reason });
      this.skipSources(p, "the person was not created");
      return;
    }
    if (out.kind === "notSent") {
      this.skip(who, "the new person", out.reason);
      this.skipSources(p, out.reason);
      return;
    }
    if (out.kind === "lost" || !out.entityId) {
      // A create is never sent again, and what depends on the person is not sent.
      this.unconfirmed.push({
        person: who,
        what: "the new person",
        reason: copied
          ? "sent once with no answer, so it was not sent again. They may have been created, with no link to Family " +
            `Tree: look for them with user_tree_find by name before copying ${copied.familyTreeId} again, and if they ` +
            `are there, save their family_tree_id as ${copied.familyTreeId} with user_tree_save rather than copy them again.`
          : "sent once with no answer, so it was not sent again. Look for them with user_tree_find: if they " +
            "are there, save the rest onto that id; do not add them again.",
      });
      this.skipSources(p, "the person's create was not confirmed");
      return;
    }
    for (const w of out.warnings ?? []) this.warnings.push(`${who}: the new person: FamilySearch said "${w}".`);
    const id = out.entityId;
    f.id = id;
    if (copied) {
      // A copy needs only the id the create answered with, and reads nobody.
      await this.linkCopied(id, copied.familyTreeId);
      return;
    }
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
      this.skipSources(p, this.stopped!);
      return;
    }
    f.read = read;
  }

  /**
   * A copied person's link to their Family Tree person (`tree-person-references`), on
   * an update right after the create: one sent in a create is dropped (measured). Sent
   * once: it makes something new.
   */
  private async linkCopied(pid: string, ftid: string): Promise<void> {
    await this.write(pid, `the link to Family Tree person ${ftid}`, this.linkRequest(pid, ftid), "new");
  }

  /** The update that links a person to a Family Tree person: a `tree-person-references` entry. */
  private linkRequest(pid: string, ftid: string): WriteRequest {
    return { method: "POST", path: this.path(pid), body: { persons: [{ id: pid, "tree-person-references": [{ treePerson: { resourceId: ftid } }] }] } };
  }

  /** What a new person who was not created carried beside their names and facts: their sources. */
  private skipSources(p: UserTreeSavePerson, reason: string): void {
    const who = label(p);
    for (const ref of new Set(refsOf("", p).map((x) => x.ref))) this.skip(who, `the source ${this.shownRef(ref)}`, reason);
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
      o.outcome = sent;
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
    if (out?.kind === "ok") {
      s.labels.delete(id);
      s.src.live.delete(id);
    }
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
      f.outcome = out;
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
    if (id) {
      s.labels.set(id, factLabel(answered.type ?? body.type));
      s.src.live.add(id);
      f.savedId = id;
    }
    const fact = factOf({ ...answered, ...(id ? { id } : {}), place: this.placeAsRead(body.place, f.row, answered.place) });
    const facts = (s.out.facts ??= []);
    const i = id ? facts.findIndex((x) => x.id === id) : -1;
    if (i >= 0) facts[i] = fact;
    else facts.push(fact);
    return out;
  }

  /** A name changed by id, a new name, or the preferred name moved (spec, "The preferred name"). */
  private async sendName(s: Saved, n: UserTreeSaveName): Promise<void> {
    if (n.id && !nameChanges(n)) return;
    const old = n.id ? s.names.find((x) => x.id === n.id) : undefined;
    const read = old ? partsOf(old) : { prefix: "", given: "", surname: "", suffix: "" };
    const parts = { ...read, prefix: n.prefix ?? read.prefix, suffix: n.suffix ?? read.suffix };
    const given = n.given ?? parts.given;
    const surname = n.surname ?? parts.surname;
    const type = n.type ?? (old?.type ? factLabel(old.type) : "BirthName");
    const text = `${given} ${surname}`.trim();
    const P = s.preferred;
    let names: GedcomXName[];
    let what: string;
    let kind: SendKind;
    const move = n.preferred === true && !!P && old?.id !== P.id;
    if (move && P) {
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
    const result: NameResult = { ...(out ? { out } : {}), move };
    s.nameResults.set(n, result);
    if (out?.kind !== "ok") return;
    const answered = out.body?.persons?.[0]?.names ?? names;
    for (const a of answered) if (a.id) s.src.live.add(a.id);
    if (move) {
      result.id = P!.id;
      result.formerId = old?.id ?? answered[1]?.id;
    } else {
      result.id = n.id ?? answered[0]?.id;
    }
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
    const out = await this.write(s.pid, `the link to Family Tree person ${ftid}`, this.linkRequest(s.pid, ftid), "new");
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

  // ─── Sources ──────────────────────────────────────────────────────────

  private isKey(ref: string): boolean {
    return this.input.sources.some((x) => x.key === ref);
  }

  /** A ref as the answer names one not yet resolved: a key in quotes, else as sent. */
  private shownRef(ref: string): string {
    return this.isKey(ref) ? `"${ref}"` : ref;
  }

  /** The id user_tree_read gives a reference: its record's ARK, else its description's id. */
  private idOf(r: Ref): string | undefined {
    return r.ark ?? r.desc?.ark ?? r.descriptionId ?? r.desc?.id;
  }

  private refName(r: Ref): string {
    return this.idOf(r) ?? (r.desc?.key ? `"${r.desc.key}"` : "a source");
  }

  /** The one description every `ref` to an ARK uses in this save: one found on a read, else one made. */
  private descFor(ark: string): Desc {
    let d = this.descs.get(ark);
    if (!d) {
      d = { ark, about: arkToUrl(ark) };
      this.descs.set(ark, d);
    }
    return d;
  }

  /**
   * The reference a `sources` ref ties: one on the person's read (by description id,
   * or by the record its description's `about` names), else a new attachment of a
   * description named, made from a key, or made or found for an ARK.
   */
  private refToAdd(refs: Ref[], ref: string): Ref {
    let desc: Desc | undefined;
    let ark: string | undefined;
    if (this.isKey(ref)) desc = this.descs.get(`key:${ref}`)!;
    else {
      ark = recordArkOf(ref) ?? this.lookedUp.get(ref)?.ark;
      const on = refsNamed(ref, refs)[0] ?? (ark ? refs.find((r) => r.ark === ark) : undefined);
      if (on) return on;
      if (recordArkOf(ref)) desc = this.descFor(ark!);
    }
    const had = refs.find((r) => !r.refId && (desc ? r.desc === desc : r.descriptionId === ref));
    if (had) return had;
    const r: Ref = desc
      ? { desc, ...(desc.ark ? { ark: desc.ark } : {}), stored: [], ops: [] }
      : { descriptionId: ref, ...(ark ? { ark } : {}), stored: [], ops: [] };
    refs.push(r);
    return r;
  }

  /** `sources` on a fact or name, or on the person: the tie, added in the tags step. */
  private addTie(r: Ref, tie: Tie): void {
    r.ops.push({
      phase: "tags",
      order: tie.kind === "person" ? 5 : 3,
      tie,
      when: () => tie.ok() && (tie.kind === "person" || tie.tag() !== undefined),
      apply: (tags) => {
        const t = tie.kind === "person" ? undefined : tie.tag();
        return t ? addTag(tags, t) : tags;
      },
      report: { what: (ref) => `the source ${ref} on ${tie.what}`, why: () => tie.why },
    });
  }

  /**
   * Before any write: the descriptions keys make, the descriptions an ARK's refs
   * share, a GET of each description id named on no read, each saved person's tag
   * ops, and the record read for each ARK's title and citation. Any refusal sends
   * nothing.
   */
  private async planSources(): Promise<void> {
    for (const x of this.input.sources) {
      this.descs.set(`key:${x.key}`, { key: x.key, title: x.title, ...(x.citation ? { citation: x.citation } : {}), ...(x.url ? { about: x.url } : {}) });
    }
    for (const s of this.saved.values()) {
      for (const r of s.src.refs) if (r.ark && r.descriptionId && !this.descs.has(r.ark)) this.descs.set(r.ark, { ark: r.ark, id: r.descriptionId, found: true });
    }
    const unknown = new Set<string>();
    for (const p of this.input.persons) {
      const s = p.id ? this.saved.get(p.id) : undefined;
      for (const { ref } of refsOf("", p).filter((x) => x.where.endsWith(".sources"))) {
        if (this.isKey(ref) || recordArkOf(ref)) continue;
        if (s && refsNamed(ref, s.src.refs).length > 0) continue;
        unknown.add(ref);
      }
    }
    for (const e of this.input.relationships) {
      if (this.skippedEntries.has(e)) continue;
      const on = this.couples.find((c) => c.entry === e)?.src.refs ?? this.links.find((l) => l.entry === e)?.rec.src.refs ?? [];
      for (const { ref } of relRefsOf(e).filter((x) => x.where.endsWith(".sources"))) {
        if (this.isKey(ref) || recordArkOf(ref)) continue;
        if (refsNamed(ref, on).length > 0) continue;
        unknown.add(ref);
      }
    }
    const missing: string[] = [];
    for (const id of unknown) {
      const res = await treeGet(this.principal, `/platform/sources/descriptions/${encodeURIComponent(id)}`, GX_MEDIA, this.deadline);
      if (res.status === 400 || res.status === 404 || res.status === 410 || res.status === 204) {
        missing.push(id);
        continue;
      }
      if (!res.ok) throw new Error(`FamilySearch answered ${res.status} ${res.statusText} reading source description ${id}.`);
      const body = (await res.json().catch(() => ({}))) as PersonReadBody;
      const ark = recordArkOf(body.sourceDescriptions?.[0]?.about);
      this.lookedUp.set(id, ark ? { ark } : {});
    }
    if (missing.length > 0) {
      refuse(
        `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not a source in this tree, a key from this call's ` +
          "`sources`, or a FamilySearch record or image ARK. user_tree_read gives each source's id.",
      );
    }
    const bad: string[] = [];
    for (const s of this.saved.values()) this.planSaved(s, bad);
    for (const p of this.input.persons) {
      if (p.id) continue;
      const refs: Ref[] = [];
      for (const { ref } of refsOf("", p)) this.refToAdd(refs, ref);
      this.freshRefs.set(p, refs);
    }
    if (bad.length > 0) refuse(`${bad.join("; ")}. user_tree_read gives every source on a saved person.`);
    const relBad: string[] = [];
    await this.planRelSources(relBad);
    if (relBad.length > 0) refuse(`${relBad.join("; ")}. user_tree_read gives every source on a relationship.`);
    await this.readRecords();
  }

  /** The title and citation of each record an ARK's new description is made for. */
  private async readRecords(): Promise<void> {
    const gone: string[] = [];
    for (const d of this.descs.values()) {
      if (!d.ark || d.found || d.title !== undefined) continue;
      if (!/^ark:\/61903\/1:1:/.test(d.ark)) {
        d.title = d.ark;
        continue;
      }
      try {
        const { body } = await fetchRecordBody(d.ark, this.principal, { deadline: this.deadline - ANSWER_RESERVE_MS });
        const text = recordSourceText(body, d.ark);
        d.title = text.title;
        if (text.citation) d.citation = text.citation;
      } catch (e) {
        if (!(e instanceof RecordUnavailable)) throw e;
        gone.push(`${d.ark}: ${e.message}`);
      }
    }
    if (gone.length > 0) refuse(`a record cited by its ARK cannot be read, so it cannot be a source (${gone.join("; ")})`);
  }

  /** A saved person's tag ops, from rule 1's read (spec, "Sources and which fact each supports"). */
  private planSaved(s: Saved, bad: string[]): void {
    const p = s.input;
    const removing = new Set(s.sourceRemovals);
    // A type change by id: every tag its fact had follows it, re-tied right after the change.
    const retypes = s.early.filter((o): o is Extract<EarlyOp, { kind: "retype" }> => o.kind === "retype");
    if (retypes.length > 0) {
      for (const r of s.src.refs) r.ops.push({ phase: "retie", order: 0, when: () => true, apply: (tags) => retieTags(tags, retypes) });
    }
    // The preferred name moved: its `Name` tag goes to the id now holding the former
    // text, and a tag by id on the chosen name becomes `Name`.
    const P = s.preferred;
    const move = (p.names ?? []).find((n) => n.preferred === true && P !== undefined && n.id !== P.id);
    if (move) {
      const done = () => s.nameResults.get(move);
      for (const r of s.src.refs) {
        r.ops.push({
          phase: "tags",
          order: 1,
          when: () => done()?.out?.kind === "ok" && !!done()?.formerId,
          apply: (tags) =>
            tags.map((t) => (t.resource === GX + "Name" ? { conclusionId: done()!.formerId! } : move.id && t.conclusionId === move.id ? { resource: GX + "Name" } : t)),
        });
      }
    }
    // A new vital's type tag comes off every older source not among its own `sources`.
    for (const f of s.later) {
      const kind = f.row ? undefined : vitalKind(f.label);
      if (!kind) continue;
      const own = new Set((f.change.sources ?? []).map((x) => this.refToAdd(s.src.refs, x.ref)));
      for (const r of s.src.refs) {
        if (!r.refId || own.has(r)) continue;
        r.ops.push({ phase: "tags", order: 2, when: () => f.outcome?.kind === "ok", apply: (tags) => tags.filter((t) => t.resource !== GX + kind) });
      }
    }
    for (const f of p.facts ?? []) this.planTies(s, bad, this.factTie(s, f), f, removing);
    for (const n of p.names ?? []) this.planTies(s, bad, this.nameTie(s, n), n, removing);
    for (const x of p.sources ?? []) {
      const r = this.refToAdd(s.src.refs, x.ref);
      if (removing.has(r)) bad.push(`source ${x.ref} is both attached to ${s.pid} and removed from them`);
      else if (!r.refId) this.addTie(r, { kind: "person", what: s.pid, tag: () => undefined, id: () => undefined, ok: () => true, why: "" });
    }
  }

  private planTies(s: Saved, bad: string[], tie: Tie, entry: { sources?: UserTreeSourceRef[]; removeSources?: string[] }, removing: Set<Ref>): void {
    for (const x of entry.sources ?? []) {
      const r = this.refToAdd(s.src.refs, x.ref);
      if (removing.has(r)) bad.push(`source ${x.ref} is both named on ${tie.what} and removed from ${s.pid}`);
      else this.addTie(r, tie);
    }
    for (const id of entry.removeSources ?? []) {
      const refs = this.isKey(id) ? [] : refsNamed(id, s.src.refs);
      if (refs.length === 0) {
        bad.push(`source ${id} in \`removeSources\` is not on ${s.pid}`);
        continue;
      }
      for (const r of refs) {
        if (removing.has(r)) {
          bad.push(`source ${id} is both untied from ${tie.what} and removed from ${s.pid}`);
          continue;
        }
        r.ops.push({
          phase: "tags",
          order: 4,
          when: () => tie.ok() && tie.tag() !== undefined,
          apply: (tags) => dropTag(tags, tie.tag()!),
          report: { what: (ref) => `the untying of source ${ref} from ${tie.what}`, why: () => tie.why },
        });
      }
    }
  }

  /** What a fact on a saved person is tied by: its type when it is a vital after the save, else its id. */
  private factTie(s: Saved, f: UserTreeSaveFact): Tie {
    if (f.id) {
      const row = s.rows.find((r) => r.id === f.id)!;
      const retype = s.early.find((o): o is Extract<EarlyOp, { kind: "retype" }> => o.kind === "retype" && o.row.id === f.id);
      const written = retype ?? s.later.find((x) => x.row?.id === f.id);
      return {
        kind: "fact",
        what: `${factWhat({ type: row.label, ...valuesOf(row) })} (${row.id})`,
        tag: () => tagOf(retype?.to ?? row.label, row.id),
        id: () => row.id,
        ok: () => !written || written.outcome?.kind === "ok",
        why: "the change to the fact it supports was not saved",
      };
    }
    const lf = s.later.find((x) => x.change === f)!;
    return {
      kind: "fact",
      what: factWhat({ type: lf.label, ...valuesOfChange(f) }),
      tag: () => (vitalKind(lf.label) ? { resource: GX + lf.label } : lf.savedId ? { conclusionId: lf.savedId } : undefined),
      id: () => lf.savedId,
      ok: () => lf.outcome?.kind === "ok",
      why: "the fact it supports was not saved",
    };
  }

  /** What a name on a saved person is tied by: `Name` when it is the preferred one after the save, else its id. */
  private nameTie(s: Saved, n: UserTreeSaveName): Tie {
    const P = s.preferred;
    const old = n.id ? s.names.find((x) => x.id === n.id) : undefined;
    const q = old ? partsOf(old) : { given: "", surname: "" };
    const what = `the name ${`${n.given ?? q.given} ${n.surname ?? q.surname}`.trim()}`;
    const move = n.preferred === true && P !== undefined && n.id !== P.id;
    const preferredAfter = move || (n.id !== undefined && n.id === P?.id);
    const written = !n.id || nameChanges(n);
    const done = () => s.nameResults.get(n);
    const id = () => (n.id && !move ? n.id : done()?.id);
    return {
      kind: "name",
      what,
      tag: () => (preferredAfter ? { resource: GX + "Name" } : id() ? { conclusionId: id()! } : undefined),
      id,
      ok: () => !written || done()?.out?.kind === "ok",
      why: "the name it supports was not saved",
    };
  }

  /**
   * A new person's ties, once the read after their create gives the ids: a fact by
   * its type, date, place and value, an alternate name by its parts and type.
   */
  private planFreshSources(f: Fresh): void {
    if (!f.read || !f.id) return;
    const p = f.input;
    const person = f.read.person;
    const refs = this.freshRefs.get(p) ?? [];
    const rows = rowsOf(person);
    const names = person.names ?? [];
    f.src = { refs, live: new Set([...rows.map((r) => r.id), ...names.map((n) => n.id).filter((x): x is string => !!x)]), tied: [] };
    const missing = "it was not found on the person's read after the create";
    for (const x of p.facts ?? []) {
      if (!x.sources?.length) continue;
      const label = canonicalFactType(x.type!);
      const place = (x.place ?? x.standard_place ?? "").trim();
      const row = rows.find(
        (r) =>
          r.label === label &&
          (r.raw.date?.original ?? "") === (x.date?.trim() ?? "") &&
          (r.raw.place?.original ?? "") === place &&
          (storedValue(r.raw) ?? "") === (x.value ?? ""),
      );
      const vital = vitalKind(label);
      const tie: Tie = {
        kind: "fact",
        what: factWhat({ type: label, ...valuesOfChange(x) }),
        tag: () => (vital ? { resource: GX + vital } : row ? { conclusionId: row.id } : undefined),
        id: () => row?.id ?? (vital ? rows.find((r) => r.label === vital)?.id : undefined),
        ok: () => !!vital || !!row,
        why: missing,
      };
      for (const y of x.sources) this.addTie(this.refToAdd(refs, y.ref), tie);
    }
    const preferredAt = Math.max(0, (p.names ?? []).findIndex((n) => n.preferred === true));
    const pref = names.find((n) => n.preferred === true) ?? names[0];
    (p.names ?? []).forEach((n, i) => {
      if (!n.sources?.length) return;
      const isPref = i === preferredAt;
      const type = n.type ?? "BirthName";
      const match = isPref
        ? pref
        : names.find((m) => {
            if (m === pref) return false;
            const q = partsOf(m);
            return q.given === (n.given ?? "") && q.surname === (n.surname ?? "") && (factLabel(m.type) || "BirthName") === type;
          });
      const tie: Tie = {
        kind: "name",
        what: `the name ${`${n.given ?? ""} ${n.surname ?? ""}`.trim()}`,
        tag: () => (isPref ? { resource: GX + "Name" } : match?.id ? { conclusionId: match.id } : undefined),
        id: () => match?.id,
        ok: () => isPref || !!match?.id,
        why: missing,
      };
      for (const y of n.sources) this.addTie(this.refToAdd(refs, y.ref), tie);
    });
    for (const y of p.sources ?? []) {
      const r = this.refToAdd(refs, y.ref);
      this.addTie(r, { kind: "person", what: f.id, tag: () => undefined, id: () => undefined, ok: () => true, why: "" });
    }
  }

  /** The descriptions, first: one per top-level `key`, and one per ARK no read has. */
  private async createDescriptions(): Promise<void> {
    for (const d of this.descs.values()) {
      if (d.found || d.id) continue;
      const what = d.key ? `the source "${d.key}"` : `the source ${d.ark}`;
      const body = {
        sourceDescriptions: [
          { titles: [{ value: d.title ?? d.ark ?? "" }], ...(d.citation ? { citations: [{ value: d.citation }] } : {}), ...(d.about ? { about: d.about } : {}) },
        ],
      };
      const out = await this.write(undefined, what, { method: "POST", path: "/platform/sources/descriptions", media: GX_MEDIA, body }, "new");
      d.outcome = out;
      if (out?.kind !== "ok") continue;
      if (out.entityId) d.id = out.entityId;
      else this.unconfirmed.push({ what, reason: "FamilySearch saved it and answered with no id, so nothing can be tied to it" });
    }
  }

  /** A person's references: attached or rewritten by a `POST` to the person. */
  private personHolder(pid: string): Holder {
    return {
      person: pid,
      request: (ref) => ({ method: "POST", path: this.path(pid), body: { persons: [{ id: pid, sources: [ref] }] } }),
      refIdOf: (out) => out.body?.persons?.[0]?.sources?.find((x) => x.id)?.id,
    };
  }

  /**
   * One phase of a holder's tag ops. Each reference whose tags the ops change, or
   * that is new, is written once, whole (measured: the tags sent replace the
   * reference's list), with any tag naming a fact, name or marker the holder no
   * longer has dropped. On a record, a reference left with no tag is deleted at the
   * end instead.
   */
  private async flush(holder: Holder, src: SourcePlan, phase: TagOp["phase"]): Promise<void> {
    const pid = holder.person;
    for (const r of src.refs) {
      const ops = r.ops.filter((o) => o.phase === phase || (phase === "tags" && o.phase === "retie" && r.retieLost)).sort((a, b) => a.order - b.order);
      if (ops.length === 0) continue;
      const live = ops.filter((o) => o.when());
      for (const o of ops) if (!live.includes(o) && o.report) this.problem(this.notSent, pid, o.report.what(this.refName(r)), o.report.why());
      if (live.length === 0) continue;
      let tags = r.stored.map((t) => ({ ...t }));
      for (const o of live) tags = o.apply(tags);
      const sent = uniqueTags(tags).filter((t) => !t.conclusionId || src.live.has(t.conclusionId));
      if (holder.record && r.refId && sent.length === 0 && (r.stored.length > 0 || live.some((o) => o.drop))) {
        // With no tag it would read on every parent the record holds: it comes off.
        holder.record.dropRefs.push(r);
        continue;
      }
      if (r.refId && sameTags(tags, r.stored)) continue;
      const ties = live.filter((o) => o.tie);
      const on = ties.filter((o) => o.tie!.kind !== "person").map((o) => o.tie!.what);
      const name = this.refName(r);
      const what = r.refId ? `the ties of source ${name}${on.length > 0 ? ` (${on.join("; ")})` : ""}` : `the source ${name}${on.length > 0 ? ` on ${on.join("; ")}` : ""}`;
      const descId = r.descriptionId ?? r.desc?.id;
      if (!descId) {
        this.problem(this.notSent, pid, what, r.desc?.outcome?.kind === "lost" ? "its description was not confirmed saved" : "its description was not saved");
        continue;
      }
      const description = r.descriptionUrl ?? `${FS_API}/platform/sources/descriptions/${descId}`;
      const out = await this.write(pid, what, holder.request({ ...(r.refId ? { id: r.refId } : {}), description, tags: sent }), r.refId ? "byId" : "new");
      if (phase === "retie" && (out?.kind === "lost" || out?.kind === "notSent")) r.retieLost = true;
      if (phase === "tags" && (out === undefined || out.kind === "lost" || out.kind === "notSent")) r.tagsLost = true;
      if (out?.kind !== "ok") continue;
      r.stored = sent;
      if (!r.refId) {
        r.descriptionId = descId;
        const id = holder.refIdOf(out);
        if (id) r.refId = id;
      }
      const shown = this.idOf(r)!;
      for (const o of ties) {
        const t = o.tie!;
        if (t.kind === "person" && sent.length > 0) continue;
        const id = t.id();
        src.tied.push({ kind: t.kind, ...(id ? { id } : {}), ref: shown });
      }
    }
  }

  private problem(list: UserTreeSaveProblem[], person: string | undefined, what: string, reason: string): void {
    list.push({ ...(person === undefined ? {} : { person }), what, reason });
  }

  /** The tags step: each person's references attached and rewritten, after every fact and name. */
  private async sendTags(): Promise<void> {
    for (const s of this.saved.values()) await this.flush(this.personHolder(s.pid), s.src, "tags");
    for (const f of this.fresh) if (f.src && f.id) await this.flush(this.personHolder(f.id), f.src, "tags");
    for (const c of this.couples) if (c.id) await this.flush(c.holder, c.src, "tags");
    for (const rec of this.records.values()) if (rec.id && !rec.wholeGone()) await this.flush(rec.holder, rec.src, "tags");
  }

  /** A source in `remove`: the reference deleted from the person, last but people. */
  private async removeSourceRefs(): Promise<void> {
    for (const s of this.saved.values()) {
      for (const r of s.sourceRemovals) {
        await this.write(
          s.pid,
          `the removal of source ${this.refName(r)}`,
          { method: "DELETE", path: `${this.path(s.pid)}/source-references/${encodeURIComponent(r.refId!)}`, media: GX_MEDIA, reason: DELETE_REASON },
          "byId",
        );
      }
    }
  }

  // ─── Removals ─────────────────────────────────────────────────────────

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
    for (const p of [...this.input.persons, ...this.endPersons]) {
      if (p.id) {
        if (!this.wroteTo.has(p.id)) continue;
        const s = this.saved.get(p.id)!;
        const hadDeath = s.rows.some((r) => r.label === "Death");
        const hasDeath = [...s.labels.values()].includes("Death");
        if (hadDeath !== hasDeath) s.out.living = !hasDeath;
        this.answerTies(s.src, s.out, (id) => {
          const row = s.rows.find((r) => r.id === id);
          return row ? factOf(row.raw) : undefined;
        }, (id) => {
          const n = s.names.find((x) => x.id === id);
          return n ? nameOut(n, s.names.length > 1) : undefined;
        });
        out.push(s.out);
        continue;
      }
      const f = this.fresh.find((x) => x.input === p);
      if (!f?.id) continue;
      // A copy read nobody after a create: the id is what it answers with.
      if (this.copy) {
        out.push({ id: f.id, ...(p.key ? { key: p.key } : {}), created: true });
        continue;
      }
      if (!f.read) continue;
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
      if (f.src) this.answerTies(f.src, saved, () => undefined, () => undefined);
      out.push(saved);
    }
    return out;
  }

  /** The sources this call tied, on the facts and names they support, and those it attached untied on the person. */
  private answerTies(
    src: SourcePlan,
    out: UserTreeSavedPerson,
    readFact: (id: string) => UserTreeFact | undefined,
    readName: (id: string) => UserTreeName | undefined,
  ): void {
    for (const t of src.tied) {
      if (t.kind === "person") {
        addRef(out, t.ref);
        continue;
      }
      if (!t.id) continue;
      if (t.kind === "fact") {
        const list = (out.facts ??= []);
        let fact = list.find((x) => x.id === t.id);
        if (!fact) {
          fact = readFact(t.id);
          if (!fact) continue;
          list.push(fact);
        }
        addRef(fact, t.ref);
      } else {
        const list = (out.names ??= []);
        let name = list.find((x) => x.id === t.id);
        if (!name) {
          name = readName(t.id);
          if (!name) continue;
          list.push(name);
        }
        addRef(name, t.ref);
      }
    }
  }

  // ─── Relationships: rule 1's arm ──────────────────────────────────────

  /**
   * Each relationship the call names by id is read first, and the people it joins
   * join `named`: rule 1 then reads each of them. A change entry whose ends differ
   * from the read refuses the call (lead, 2026-12-11).
   */
  private async readNamedRelationships(): Promise<string[]> {
    const ids = [...this.input.relationships.filter((e) => e.id).map((e) => e.id!), ...this.input.removeRelationshipIds];
    if (ids.length === 0) return [];
    if (!this.tree) refuse(`${ids.join(", ")}: the researcher has no AI Research tree yet, so no relationship has that id.`);
    const people: string[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const pc = parseParentChildId(id);
      if (pc) {
        let rec = this.relReads.get(`R:${pc.record}`) as FSChildAndParentsRelationship | undefined;
        if (!rec) {
          const read = await readTreeRelationship(this.principal, "record", pc.record, this.deadline);
          if (read) this.relReads.set(`R:${pc.record}`, read);
          rec = read ?? undefined;
        }
        if (!rec || !slotOf(rec, pc.parent)) {
          missing.push(id);
          continue;
        }
        people.push(pc.parent, ...[refId(rec.child)].filter((x): x is string => !!x));
        continue;
      }
      const read = await readTreeRelationship(this.principal, "couple", id, this.deadline);
      if (!read || !String(read.type ?? "Couple").endsWith("Couple")) {
        missing.push(id);
        continue;
      }
      this.relReads.set(`C:${id}`, read);
      people.push(...[refId(read.person1), refId(read.person2)].filter((x): x is string => !!x));
    }
    if (missing.length > 0) {
      refuse(`${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not a relationship in ${AI_RESEARCH_TREE_LABEL}: user_tree_read gives each relationship's id.`);
    }
    const bad: string[] = [];
    for (const e of this.input.relationships) {
      if (!e.id) continue;
      if (e.kind === "Couple") {
        const c = this.relReads.get(`C:${e.id}`) as FSRelationship;
        const stored = [refId(c.person1), refId(c.person2)];
        const sent = [e.a?.id, e.b?.id].filter((x): x is string => !!x);
        const same = sent.every((x) => stored.includes(x)) && !(sent.length === 2 && sent[0] === sent[1]);
        if (!same) bad.push(`${e.where}: couple ${e.id} is ${stored.join(" and ")}, not ${sent.join(" and ")}`);
      } else {
        const rec = this.relReads.get(`R:${e.record}`) as FSChildAndParentsRelationship;
        if (e.a?.id && e.a.id !== e.parent) bad.push(`${e.where}: ${e.id} is the link of parent ${e.parent}, not ${e.a.id}`);
        if (e.b?.id && e.b.id !== refId(rec.child)) bad.push(`${e.where}: ${e.id} is the link to child ${refId(rec.child)}, not ${e.b.id}`);
      }
    }
    if (bad.length > 0) {
      refuse(`${bad.join("; ")}. A parent, child or spouse is never replaced in place: remove the relationship with removeRelationshipIds and add a new one.`);
    }
    const removed = new Set(this.input.removePersonIds);
    for (const e of this.input.relationships) {
      if (!e.id) continue;
      const ends =
        e.kind === "Couple"
          ? [refId((this.relReads.get(`C:${e.id}`) as FSRelationship).person1), refId((this.relReads.get(`C:${e.id}`) as FSRelationship).person2)]
          : [e.parent, refId((this.relReads.get(`R:${e.record}`) as FSChildAndParentsRelationship).child)];
      const gone = ends.filter((x): x is string => !!x && removed.has(x));
      if (gone.length > 0) refuse(`${e.where} changes ${e.id}, which joins ${gone.join(" and ")}, removed in this call.`);
    }
    return people;
  }

  // ─── Relationships: the plan ──────────────────────────────────────────

  private endKey(e: End): string {
    return e.id !== undefined ? `id:${e.id}` : `key:${e.key}`;
  }

  /** An end as the answer names it: a person id, or a new person's key in quotes. */
  private endName(e: End): string {
    return e.id ?? `"${e.key}"`;
  }

  /** An end's person id: theirs, or the id a new person was created under (confirmed
   *  by the read after the create, or, in a copy, by the create's answer). */
  private endId(e: End): string | undefined {
    if (e.id !== undefined) return e.id;
    const f = this.fresh.find((x) => x.input.key === e.key);
    return f?.read || (this.copy && f?.id) ? f?.id : undefined;
  }

  /** Why an end has no id: a new person who was not created. */
  private endMissing(e: End): string | undefined {
    if (this.endId(e)) return undefined;
    return `the new person "${e.key}" was not created`;
  }

  private sameEnd(a: End | undefined, b: End | undefined): boolean {
    return !!a && !!b && this.endKey(a) === this.endKey(b);
  }

  private recordPlan(raw: RecordLike & { id?: string }): RecordPlan {
    const had = raw.id ? this.records.get(raw.id) : undefined;
    if (had) return had;
    const child = refId(raw.child);
    const end = (r: RecordLike["parent1"]): End | undefined => (refId(r) ? { id: refId(r)! } : undefined);
    const rec: RecordPlan = {
      key: raw.id!,
      id: raw.id,
      child: { id: child ?? "" },
      raw,
      slots: { parent1: end(raw.parent1), parent2: end(raw.parent2) },
      markers: { parent1: [...(raw.parent1Facts ?? [])], parent2: [...(raw.parent2Facts ?? [])] },
      src: { refs: refsOfRelationship(raw.sources), live: markerIds(raw), tied: [] },
      holder: undefined as unknown as Holder,
      isNew: false,
      removals: [],
      links: [],
      extraMarkers: new Map(),
      dropRefs: [],
      wholeGone: () => false,
    };
    this.finishRecord(rec);
    this.records.set(rec.key, rec);
    return rec;
  }

  private newRecord(child: End): RecordPlan {
    const rec: RecordPlan = {
      key: `new:${++this.newRecords}`,
      child,
      slots: { parent1: undefined, parent2: undefined },
      markers: { parent1: [], parent2: [] },
      src: { refs: [], live: new Set(), tied: [] },
      holder: undefined as unknown as Holder,
      isNew: true,
      removals: [],
      links: [],
      extraMarkers: new Map(),
      dropRefs: [],
      wholeGone: () => false,
    };
    this.finishRecord(rec);
    this.records.set(rec.key, rec);
    return rec;
  }

  private finishRecord(rec: RecordPlan): void {
    rec.holder = {
      record: rec,
      request: (ref) => ({
        method: "POST",
        path: `/platform/tree/child-and-parents-relationships/${encodeURIComponent(rec.id!)}/source-references`,
        body: { childAndParentsRelationships: [{ sources: [ref] }] },
      }),
      refIdOf: (out) => out.entityId,
    };
    rec.wholeGone = () => rec.removals.some((r) => r.whole && r.outcome?.kind === "ok");
  }

  /** The marker id a parent's source is tied by: their subtype's marker, else their first. */
  private markerIdOf(rec: RecordPlan, slot: Slot): string | undefined {
    const ms = rec.markers[slot];
    return (subtypeMarker(ms) ?? ms[0])?.id;
  }

  private couplePlan(entry: RelEntry, read: FSRelationship | undefined, ends: [End, End]): CouplePlan {
    const rows: Row[] = (read?.facts ?? []).filter((f) => f.id).map((f) => ({ id: f.id!, label: coupleFactLabel(f.type), raw: f }));
    const c: CouplePlan = {
      entry,
      ...(read?.id ? { id: read.id } : {}),
      ends,
      what: entry.id ? `the couple ${entry.id}` : `the couple of ${this.endName(ends[0])} and ${this.endName(ends[1])}`,
      isNew: !entry.id,
      rows,
      notes: [],
      src: { refs: refsOfRelationship(read?.sources), live: new Set(rows.map((r) => r.id)), tied: [] },
      holder: undefined as unknown as Holder,
      facts: [],
      removeRows: [],
      removeNotes: [],
      removeRefs: [],
      out: { type: "Couple" },
      wrote: false,
    };
    c.holder = {
      request: (ref) => ({
        method: "POST",
        path: `/platform/tree/couple-relationships/${encodeURIComponent(c.id!)}/source-references`,
        media: GX_MEDIA,
        body: { relationships: [{ sources: [ref] }] },
      }),
      refIdOf: (out) => out.entityId,
    };
    return c;
  }

  /** A couple's notes (GEDCOM X type), each as the fact it stands for. */
  private async readCoupleNotes(id: string): Promise<CoupleNote[]> {
    const res = await treeGet(this.principal, `/platform/tree/couple-relationships/${encodeURIComponent(id)}/notes`, GX_MEDIA, this.deadline);
    if (res.status === 204 || res.status === 404) return [];
    if (!res.ok) throw new Error(`FamilySearch answered ${res.status} ${res.statusText} reading the notes on couple ${id}.`);
    const body = (await res.json().catch(() => ({}))) as { relationships?: Array<{ notes?: Array<{ id?: string; subject?: string; text?: string }> }> };
    return (body.relationships?.[0]?.notes ?? [])
      .filter((n) => typeof n.id === "string")
      .map((n) => ({ id: n.id!, subject: n.subject ?? "", text: n.text ?? "", fact: coupleNoteFact(n.id!, n.subject ?? "", n.text ?? "") }));
  }

  /** The couples a person's rule-1 read holds, by the other person's id. */
  private couplesOf(pid: string): Array<{ id?: string; other?: string }> {
    const read = this.reads.get(pid);
    return (read?.body.relationships ?? [])
      .filter((r) => String(r.type ?? "").endsWith("Couple"))
      .map((r) => ({ id: r.id, other: refId(r.person1) === pid ? refId(r.person2) : refId(r.person1) }));
  }

  /** The records a child's rule-1 read holds. */
  private recordsOf(child: string): FSChildAndParentsRelationship[] {
    return (this.reads.get(child)?.body.childAndParentsRelationships ?? []).filter((r) => refId(r.child) === child);
  }

  private skipEntry(e: RelEntry, what: string, reason: string): void {
    this.skippedEntries.add(e);
    this.notSent.push({ what, reason });
  }

  /**
   * Every relationship write planned before anything is sent: removals, changes by
   * id, and new relationships with the duplicate check (lead, 2026-12-11: one the
   * tree holds goes in `notSent` with its id) and the record each new parent joins.
   */
  private async planRelationships(bad: string[]): Promise<void> {
    for (const id of this.input.removeRelationshipIds) {
      const pc = parseParentChildId(id);
      if (!pc) {
        this.coupleRemovals.push({ id });
        continue;
      }
      const raw = this.relReads.get(`R:${pc.record}`) as FSChildAndParentsRelationship;
      const rec = this.recordPlan(raw);
      const slot = slotOf(raw, pc.parent)!;
      rec.removals.push({ id, pid: pc.parent, slot, whole: false, markerIds: new Set(markersOf(raw, slot).map((m) => m.id).filter((x): x is string => !!x)) });
    }
    for (const rec of this.records.values()) {
      const filled = (["parent1", "parent2"] as const).filter((sl) => rec.slots[sl]);
      const whole = rec.removals.length >= filled.length;
      for (const r of rec.removals) {
        r.whole = whole;
        rec.slots[r.slot] = undefined;
        // The removal takes the parent's markers (measured): a parent joining the slot has none.
        rec.markers[r.slot] = [];
      }
    }
    const removingLink = (record: string, pid: string) => this.input.removeRelationshipIds.includes(parentChildId(record, pid));

    const pending: LinkPlan[] = [];
    const newPairs: Array<{ kind: RelEntry["kind"]; a: End; b: End; where: string }> = [];
    for (const e of this.input.relationships) {
      if (e.kind === "Couple") {
        if (e.id) {
          const read = this.relReads.get(`C:${e.id}`) as FSRelationship;
          const c = this.couplePlan(e, read, [{ id: refId(read.person1)! }, { id: refId(read.person2)! }]);
          // A new fact kept as a note is checked against the notes the couple holds.
          const newNote = e.facts.some((f) => !f.id && f.type && !isStoredCoupleType(canonicalFactType(f.type)));
          if (e.facts.some((f) => f.id) || e.remove.length > 0 || e.removeSources.length > 0 || newNote) c.notes = await this.readCoupleNotes(e.id);
          this.planCoupleEntry(c, bad);
          this.couples.push(c);
          continue;
        }
        const [a, b] = [e.a!, e.b!];
        const what = `the couple of ${this.endName(a)} and ${this.endName(b)}`;
        const twin = newPairs.find((x) => x.kind === "Couple" && ((this.sameEnd(x.a, a) && this.sameEnd(x.b, b)) || (this.sameEnd(x.a, b) && this.sameEnd(x.b, a))));
        if (twin) {
          this.skipEntry(e, what, `${twin.where} in this call is the same couple: send its facts and sources there`);
          continue;
        }
        const pairs = a.id && b.id ? [...this.couplesOf(a.id).filter((x) => x.other === b.id), ...this.couplesOf(b.id).filter((x) => x.other === a.id)] : [];
        const held = [...new Set(pairs.map((x) => x.id).filter((x): x is string => !!x))];
        const kept = held.find((id) => !this.input.removeRelationshipIds.includes(id));
        if (kept) {
          this.skipEntry(e, what, `already in the tree as ${kept}: send its facts and sources by that id`);
          continue;
        }
        newPairs.push({ kind: "Couple", a, b, where: e.where });
        const c = this.couplePlan(e, undefined, [a, b]);
        // One this save removes: the new one is sent only once that removal is saved.
        const removals = held.map((id) => this.coupleRemovals.find((x) => x.id === id)).filter((x): x is NonNullable<typeof x> => !!x);
        if (removals.length > 0) c.dependsOn = removals;
        this.planCoupleEntry(c, bad);
        this.couples.push(c);
        continue;
      }
      if (e.id) {
        const raw = this.relReads.get(`R:${e.record}`) as FSChildAndParentsRelationship;
        const rec = this.recordPlan(raw);
        const link: LinkPlan = {
          entry: e,
          rec,
          parent: { id: e.parent! },
          slot: slotOf(raw, e.parent!)!,
          isNew: false,
          join: false,
          what: `the link ${e.id}`,
          out: { type: "ParentChild" },
          wrote: false,
        };
        rec.links.push(link);
        this.links.push(link);
        continue;
      }
      const [parent, child] = [e.a!, e.b!];
      const what = `the link of parent ${this.endName(parent)} to child ${this.endName(child)}`;
      const twin = newPairs.find((x) => x.kind === "ParentChild" && this.sameEnd(x.a, parent) && this.sameEnd(x.b, child));
      if (twin) {
        this.skipEntry(e, what, `${twin.where} in this call is the same link: send its subtype and sources there`);
        continue;
      }
      let dependsOn: RemovalPlan[] | undefined;
      if (parent.id && child.id) {
        const held = this.recordsOf(child.id).filter((r) => slotOf(r, parent.id!) && r.id);
        const hit = held.find((r) => !removingLink(r.id!, parent.id!));
        if (hit?.id) {
          this.skipEntry(e, what, `already in the tree as ${parentChildId(hit.id, parent.id)}: send its subtype and sources by that id`);
          continue;
        }
        // One this save removes: the new link is sent only once that removal is saved.
        const removed = new Set(held.map((r) => parentChildId(r.id!, parent.id!)));
        const plans = [...this.records.values()].flatMap((x) => x.removals).filter((x) => removed.has(x.id));
        if (plans.length > 0) dependsOn = plans;
      }
      newPairs.push({ kind: "ParentChild", a: parent, b: child, where: e.where });
      const link: LinkPlan = { entry: e, rec: undefined as unknown as RecordPlan, parent, isNew: true, join: false, what, out: { type: "ParentChild" }, wrote: false, ...(dependsOn ? { dependsOn } : {}) };
      pending.push(link);
      this.links.push(link);
    }
    this.placeNewLinks(pending);
    for (const l of this.links) this.planMarker(l);
  }

  /** Whether two ends are a couple: on either one's read, or added in this save. */
  private isCouple(a: End, b: End | undefined): boolean {
    if (!b) return false;
    const held = (x: { id?: string; other?: string }, other: string) => x.other === other && !(x.id && this.input.removeRelationshipIds.includes(x.id));
    if (a.id && b.id && (this.couplesOf(a.id).some((x) => held(x, b.id!)) || this.couplesOf(b.id).some((x) => held(x, a.id!)))) return true;
    return this.couples.some((c) => c.isNew && !this.skippedEntries.has(c.entry) && ((this.sameEnd(c.ends[0], a) && this.sameEnd(c.ends[1], b)) || (this.sameEnd(c.ends[0], b) && this.sameEnd(c.ends[1], a))));
  }

  /**
   * The record each new parent goes in (spec, "ParentChild"): a record of the child
   * with an empty slot whose other parent is this one's spouse, or, when the child has
   * one record and this is the only parent the save adds to them, that one; else a new
   * record. A slot this save's removal empties counts, and the join waits on that
   * removal; a record this save deletes takes no one. Two new parents of a child with
   * no record who are a couple go in one create.
   */
  private placeNewLinks(pending: LinkPlan[]): void {
    const byChild = new Map<string, LinkPlan[]>();
    for (const l of pending) {
      const k = this.endKey(l.entry.b!);
      byChild.set(k, [...(byChild.get(k) ?? []), l]);
    }
    for (const links of byChild.values()) {
      const child = links[0].entry.b!;
      const recs = (child.id ? this.recordsOf(child.id) : [])
        .map((raw) => this.recordPlan(raw))
        .filter((rec) => !rec.removals.some((r) => r.whole));
      const left: LinkPlan[] = [];
      for (const l of links) {
        const open = recs.flatMap((rec) =>
          (["parent1", "parent2"] as const).filter((sl) => !rec.slots[sl] && !rec.links.some((x) => x.isNew && x.slot === sl)).map((sl) => ({ rec, slot: sl })),
        );
        let pick = open.find(({ rec, slot }) => this.isCouple(l.parent, rec.slots[otherSlot(slot)]));
        if (!pick && recs.length === 1 && open.length === 1 && links.length === 1) pick = open[0];
        if (!pick) {
          left.push(l);
          continue;
        }
        l.rec = pick.rec;
        l.slot = pick.slot;
        l.join = true;
        l.waitsOn = pick.rec.removals.find((r) => r.slot === pick!.slot);
        pick.rec.slots[pick.slot] = l.parent;
        pick.rec.links.push(l);
      }
      if (left.length === 2 && recs.length === 0 && this.isCouple(left[0].parent, left[1].parent)) {
        const rec = this.newRecord(child);
        left.forEach((l, i) => {
          l.rec = rec;
          l.slot = i === 0 ? "parent1" : "parent2";
          rec.slots[l.slot] = l.parent;
          rec.links.push(l);
        });
        continue;
      }
      for (const l of left) {
        const rec = this.newRecord(child);
        l.rec = rec;
        l.slot = "parent1";
        rec.slots.parent1 = l.parent;
        rec.links.push(l);
      }
    }
  }

  /**
   * A link's marker: a new link's subtype rides its create or its fill; a change goes
   * by the id of the parent's subtype marker, or their first, and adds one with no id
   * only when they have none. `Biological` sends the subtype's marker as
   * `BiologicalParent`, and nothing when there is none. A parent who needs a marker
   * to be tied to a source, and has none, is given `BiologicalParent`.
   */
  private planMarker(l: LinkPlan): void {
    const s = l.entry.subtype;
    if (l.isNew) {
      if (s && s !== "Biological") l.newMarker = markerType(s);
      return;
    }
    if (!s) return;
    const ms = l.rec.markers[l.slot!];
    const target = subtypeMarker(ms) ?? (s === "Biological" ? undefined : ms[0]);
    if (target?.id) l.markerChange = { id: target.id, type: s === "Biological" ? BIOLOGICAL_MARKER : markerType(s) };
    else if (s !== "Biological") l.newMarker = markerType(s);
  }

  /** A couple's facts and removals, checked against its read. */
  private planCoupleEntry(c: CouplePlan, bad: string[]): void {
    const e = c.entry;
    const removing = new Set(e.remove);
    const byId = new Map(e.facts.filter((f) => f.id).map((f) => [f.id!, f]));
    const held = new Map<string, Held>();
    const holding = [
      ...c.rows.map((r) => heldAfter(r.id, valuesOfRow(r), byId.get(r.id))),
      ...c.notes.map((n) => heldAfter(n.id, { type: n.fact.type, date: n.fact.date, place: n.fact.place ?? n.fact.standard_place, value: n.fact.value }, byId.get(n.id))),
    ];
    for (const h of holding) if (!removing.has(h.id) && !held.has(h.key)) held.set(h.key, h);
    const sent = new Set<string>();
    const who = c.id ? `couple ${c.id}` : "the new couple";
    // A copy keeps Family Tree's facts as they are, a fact held twice there included.
    for (const f of this.copy ? [] : e.facts) {
      if (f.id || !f.type) continue;
      const k = heldAfter("", {}, f).key;
      const h = held.get(k);
      if (h) bad.push(`${who} already has this ${h.label} (${h.what}): leave it out, or change ${h.id} by its id`);
      else if (sent.has(k)) bad.push(`${who} is sent the same ${canonicalFactType(f.type)} twice in this call: send it once`);
      sent.add(k);
    }
    for (const f of e.facts) {
      if (!f.id) {
        const label = f.type!;
        c.facts.push({ change: f, label, stored: isStoredCoupleType(label), lineRefs: [], keptIds: [] });
        continue;
      }
      const row = c.rows.find((r) => r.id === f.id);
      const note = row ? undefined : c.notes.find((n) => n.id === f.id);
      if (!row && !note) {
        bad.push(`fact ${f.id} is not on couple ${c.id}`);
        continue;
      }
      if (removing.has(f.id)) bad.push(`fact ${f.id} is both changed and removed`);
      const label = f.type ?? (row ? row.label : note!.fact.type);
      const stored = isStoredCoupleType(label);
      const plan: CoupleFactPlan = { change: f, label, stored, lineRefs: [], keptIds: [] };
      if (row && stored) plan.row = row;
      else if (note && !stored) plan.note = note;
      else plan.replaces = row ? { row } : { note: note! };
      c.facts.push(plan);
    }
    for (const id of e.remove) {
      const row = c.rows.find((r) => r.id === id);
      if (row) {
        c.removeRows.push(row);
        continue;
      }
      const note = c.notes.find((n) => n.id === id);
      if (note) c.removeNotes.push(note);
      // Otherwise a source, checked once the couple's references are named.
    }
  }

  // ─── Relationships: living ────────────────────────────────────────────

  /** The relationships this save adds: a relative counts only when one of them joins them to the person. */
  private addedCouples(): CouplePlan[] {
    return this.couples.filter((c) => c.isNew && !this.skippedEntries.has(c.entry));
  }

  /** The earliest year of a person's own dated facts after this save: their entry, else rule 1's read. */
  private yearOf(e: End): number | undefined {
    const years: Array<number | undefined> = [];
    if (e.key !== undefined) {
      const p = this.input.persons.find((x) => x.key === e.key);
      for (const f of p?.facts ?? []) years.push(countedYear(f.date));
    } else {
      const read = this.reads.get(e.id);
      const p = this.input.persons.find((x) => x.id === e.id);
      const removed = new Set(p?.remove ?? []);
      for (const r of read ? rowsOf(read.person) : []) {
        if (removed.has(r.id)) continue;
        const change = p?.facts?.find((f) => f.id === r.id);
        years.push(countedYear(change?.date ?? r.raw.date?.original));
      }
      for (const f of p?.facts ?? []) if (!f.id) years.push(countedYear(f.date));
    }
    const ok = years.filter((y): y is number => y !== undefined);
    return ok.length > 0 ? Math.min(...ok) : undefined;
  }

  private genderOf(e: End): string | undefined {
    const p = this.input.persons.find((x) => (e.key !== undefined ? x.key === e.key : x.id === e.id));
    if (p?.gender) return p.gender;
    return e.id ? factLabel(this.reads.get(e.id)?.person.gender?.type) : undefined;
  }

  /**
   * A person's latest possible birth years from the relationships this save adds
   * (spec, "Living"): an added couple's dated facts; a spouse's year + 25; a child's
   * - 12; a father's, or a parent of unknown sex, + 75; a mother's + 55.
   */
  private relativeLimits(e: End): number[] {
    const out: number[] = [];
    const add = (y: number | undefined, by: number) => {
      if (y !== undefined) out.push(y + by);
    };
    for (const c of this.addedCouples()) {
      const other = this.sameEnd(c.ends[0], e) ? c.ends[1] : this.sameEnd(c.ends[1], e) ? c.ends[0] : undefined;
      if (!other) continue;
      add(this.yearOf(other), 25);
      for (const f of c.entry.facts) add(countedYear(f.date), 0);
    }
    for (const l of this.links.filter((x) => x.isNew && !this.skippedEntries.has(x.entry))) {
      if (this.sameEnd(l.entry.b, e)) add(this.yearOf(l.parent), this.genderOf(l.parent) === "Female" ? 55 : 75);
      if (this.sameEnd(l.parent, e)) add(this.yearOf(l.entry.b!), -12);
    }
    return out;
  }

  /** Both people of each relationship this save adds: their ids. */
  private joinedIds(): Set<string> {
    const out = new Set<string>();
    for (const c of this.addedCouples()) for (const e of c.ends) if (e.id) out.add(e.id);
    for (const l of this.links) {
      if (!l.isNew || this.skippedEntries.has(l.entry)) continue;
      for (const e of [l.parent, l.entry.b!]) if (e.id) out.add(e.id);
    }
    return out;
  }

  // ─── Relationships: sources ───────────────────────────────────────────

  /** The record each description of a relationship's reference names, read once, when the save needs its ARK. */
  private async resolveArks(refs: Ref[]): Promise<void> {
    for (const r of refs) {
      if (r.ark || !r.descriptionId) continue;
      const known = this.aboutById.get(r.descriptionId);
      if (known !== undefined) {
        if (known) r.ark = known;
        continue;
      }
      const res = await treeGet(this.principal, `/platform/sources/descriptions/${encodeURIComponent(r.descriptionId)}`, GX_MEDIA, this.deadline);
      let ark: string | undefined;
      if (res.ok && res.status !== 204) {
        const body = (await res.json().catch(() => ({}))) as PersonReadBody;
        ark = recordArkOf(body.sourceDescriptions?.[0]?.about);
      }
      this.aboutById.set(r.descriptionId, ark ?? "");
      if (ark) r.ark = ark;
    }
  }

  /** Whether a relationship entry names a source at all: then its references' records are read. */
  private namesRelSource(e: RelEntry, extra = false): boolean {
    return extra || relRefsOf(e).length > 0 || e.remove.length > 0;
  }

  /**
   * A relationship's tag ops (spec, "Sources and which fact each supports" and "A
   * ParentChild's `sources`"), before any write. Any refusal sends nothing.
   */
  private async planRelSources(bad: string[]): Promise<void> {
    for (const c of this.couples) {
      if (this.skippedEntries.has(c.entry)) continue;
      const kinds = c.facts.some((f) => f.replaces || f.note);
      if (this.namesRelSource(c.entry, kinds)) await this.resolveArks(c.src.refs);
      this.planCoupleSources(c, bad);
    }
    for (const rec of this.records.values()) {
      if (rec.links.some((l) => this.namesRelSource(l.entry))) await this.resolveArks(rec.src.refs);
      for (const l of rec.links) if (!this.skippedEntries.has(l.entry)) this.planLinkSources(l, bad);
    }
  }

  private planCoupleSources(c: CouplePlan, bad: string[]): void {
    const where = c.id ?? c.what;
    for (const id of c.entry.remove) {
      if (c.removeRows.some((r) => r.id === id) || c.removeNotes.some((n) => n.id === id)) continue;
      const refs = this.isKey(id) ? [] : refsNamed(id, c.src.refs);
      if (refs.length === 0) bad.push(`${id} is not a fact, note-kept fact or source on couple ${where}`);
      for (const r of refs) if (!c.removeRefs.includes(r)) c.removeRefs.push(r);
    }
    // `removeSources` on the couple takes off a source that is on the couple itself:
    // attached with no tag and named on no note's `Sources:` line. With nothing else
    // it supports there, the reference comes off the couple, as with `remove`.
    for (const id of c.entry.removeSources) {
      const refs = this.isKey(id) ? [] : refsNamed(id, c.src.refs);
      const onNote = c.notes.some((n) => (n.fact.sources ?? []).some((x) => refs.some((r) => x.ref === r.descriptionId || x.ref === r.ark)));
      if (refs.length === 0 || onNote || refs.some((r) => r.stored.length > 0)) {
        bad.push(`source ${id} in \`removeSources\` is not on couple ${where} itself: \`removeSources\` on the fact it supports unties it, and \`remove\` takes it off the couple`);
        continue;
      }
      for (const r of refs) if (!c.removeRefs.includes(r)) c.removeRefs.push(r);
    }
    const removing = new Set(c.removeRefs);
    const coupleTie = (): Tie => ({ kind: "person", what: c.what, tag: () => undefined, id: () => undefined, ok: () => !!c.id, why: `${c.what} was not saved` });
    for (const x of c.entry.sources) {
      const r = this.refToAdd(c.src.refs, x.ref);
      if (removing.has(r)) bad.push(`source ${x.ref} is both attached to ${where} and removed from it`);
      else if (!r.refId) this.addTie(r, coupleTie());
    }
    for (const f of c.facts) {
      const fWhat = `${factWhat({ type: f.label, ...valuesOfChange(f.change) })} on ${c.what}`;
      if (f.stored) {
        const tie: Tie = {
          kind: "fact",
          what: fWhat,
          tag: () => {
            const id = f.row?.id ?? f.savedId;
            return id ? { conclusionId: id } : undefined;
          },
          id: () => f.row?.id ?? f.savedId,
          ok: () => (f.row && !factChanges(f.change) ? !!c.id : f.outcome?.kind === "ok"),
          get why() {
            return f.outcome?.kind === "ok" && !f.savedId ? "the fact it supports was saved, but the read after it did not give its id" : "the fact it supports was not saved";
          },
        };
        for (const x of f.change.sources ?? []) {
          const r = this.refToAdd(c.src.refs, x.ref);
          if (removing.has(r)) bad.push(`source ${x.ref} is both named on ${fWhat} and removed from ${where}`);
          else this.addTie(r, tie);
        }
        // A note becoming a stored fact: what its `Sources:` line named, tied to it,
        // less what `removeSources` unties.
        const untie = new Set(f.change.removeSources ?? []);
        if (f.replaces?.note) {
          const line = (f.replaces.note.fact.sources ?? []).map((x) => x.ref);
          const same = (a: string, b: string) => sameSource(a, b, c.src.refs);
          for (const id of untie) if (!line.some((x) => same(x, id))) bad.push(`source ${id} in \`removeSources\` is not on ${fWhat}`);
          for (const ref of line) {
            if ([...untie].some((id) => same(ref, id))) continue;
            const on = refsNamed(ref, c.src.refs).concat(c.src.refs.filter((r) => r.ark === ref)).filter((r) => r.refId);
            for (const r of new Set(on)) if (!removing.has(r)) this.addTie(r, tie);
          }
        }
        for (const id of f.replaces?.note ? [] : f.change.removeSources ?? []) {
          const refs = this.isKey(id) ? [] : refsNamed(id, c.src.refs);
          if (refs.length === 0 || !f.row) {
            bad.push(`source ${id} in \`removeSources\` is not on ${fWhat}`);
            continue;
          }
          for (const r of refs) {
            r.ops.push({
              phase: "tags",
              order: 4,
              when: () => tie.ok(),
              apply: (tags) => dropTag(tags, { conclusionId: f.row!.id }),
              report: { what: (ref) => `the untying of source ${ref} from ${fWhat}`, why: () => tie.why },
            });
          }
        }
        continue;
      }
      // A note: each source is attached to the couple and named on its `Sources:` line.
      // A stored fact becoming a note: the references tied to it go on the line.
      if (f.replaces?.row) {
        for (const r of c.src.refs) {
          if (!removing.has(r) && (r.stored ?? []).some((t) => t.conclusionId === f.replaces!.row!.id) && !f.lineRefs.includes(r)) f.lineRefs.push(r);
        }
      }
      const removed = new Set(f.change.removeSources ?? []);
      const was = f.note?.fact.sources?.map((x) => x.ref) ?? [];
      const same = (a: string, b: string) => sameSource(a, b, c.src.refs);
      for (const id of removed) {
        const carried = this.isKey(id) ? [] : refsNamed(id, f.lineRefs);
        if (!was.some((x) => same(x, id)) && carried.length === 0) bad.push(`source ${id} in \`removeSources\` is not on ${fWhat}`);
        f.lineRefs = f.lineRefs.filter((r) => !carried.includes(r));
      }
      f.keptIds = was.filter((x) => ![...removed].some((id) => same(x, id)));
      for (const x of f.change.sources ?? []) {
        const r = this.refToAdd(c.src.refs, x.ref);
        if (removing.has(r)) {
          bad.push(`source ${x.ref} is both named on ${fWhat} and removed from ${where}`);
          continue;
        }
        if (!f.lineRefs.includes(r)) f.lineRefs.push(r);
        if (!r.refId) this.addTie(r, coupleTie());
      }
    }
  }

  private planLinkSources(l: LinkPlan, bad: string[]): void {
    const rec = l.rec;
    const e = l.entry;
    const pid = () => this.endId(l.parent);
    const linkWhat = l.what;
    const markerOk = () => this.linkMarkerId(l) !== undefined;
    const tie: Tie = {
      kind: "link",
      what: linkWhat,
      tag: () => {
        const id = this.linkMarkerId(l);
        return id ? { conclusionId: id } : undefined;
      },
      id: () => pid(),
      ok: () => this.linkStands(l),
      why: `${linkWhat} was not saved`,
    };
    const onLink = (): Ref[] => (l.isNew ? [] : linkSources(rec.raw!, e.parent!, rec.src.refs.map((r) => ({ r, tags: r.stored }))).map((x) => x.r));
    const removing = new Set<Ref>();
    for (const id of [...e.removeSources, ...e.remove]) {
      const refs = this.isKey(id) ? [] : refsNamed(id, onLink());
      if (refs.length === 0) {
        bad.push(`source ${id} is not on ${linkWhat}`);
        continue;
      }
      for (const r of refs) {
        if (removing.has(r)) continue;
        removing.add(r);
        const mine = rec.raw ? new Set(markersOf(rec.raw, l.slot!).map((m) => m.id)) : new Set<string | undefined>();
        if ((r.stored ?? []).length > 0) {
          // Off this parent's link: this parent's tags come off; one left with none comes off the record.
          r.ops.push({
            phase: "tags",
            order: 4,
            when: () => true,
            apply: (tags) => tags.filter((t) => !(t.conclusionId && mine.has(t.conclusionId))),
            report: { what: (ref) => `the untying of source ${ref} from ${linkWhat}`, why: () => "" },
          });
          continue;
        }
        // No tag: it reads on both, so it is tied to the other parent alone, or comes off
        // the record when there is none.
        const other = otherSlot(l.slot!);
        const otherRemoval = rec.removals.find((x) => x.slot === other);
        if (!rec.raw?.[other] || otherRemoval) {
          r.drop = true;
          // With the other parent's removal, only once that removal is saved.
          r.ops.push({
            phase: "tags",
            order: 4,
            drop: true,
            when: () => !otherRemoval || otherRemoval.outcome?.kind === "ok",
            apply: () => [],
            report: { what: (ref) => `the removal of source ${ref} from ${linkWhat}`, why: () => `it depends on the removal of ${otherRemoval!.id}, which was not saved` },
          });
          continue;
        }
        if (rec.markers[other].length === 0) rec.extraMarkers.set(other, {});
        r.ops.push({
          phase: "tags",
          order: 4,
          when: () => this.markerIdOf(rec, other) !== undefined,
          apply: (tags) => addTag(tags, { conclusionId: this.markerIdOf(rec, other)! }),
          report: { what: (ref) => `the source ${ref}, tied to the other parent of ${rec.id} to take it off ${linkWhat}`, why: () => "the other parent's marker was not saved" },
        });
      }
    }
    for (const x of e.sources) {
      const r = this.refToAdd(rec.src.refs, x.ref);
      if (removing.has(r)) {
        bad.push(`source ${x.ref} is both added to and taken off ${linkWhat}`);
        continue;
      }
      // A reference with no tag already reads on this parent's link: nothing is sent.
      if (r.refId && (r.stored ?? []).length === 0 && !r.drop) continue;
      if (!markerOk() && !l.newMarker && !l.markerChange) l.newMarker = BIOLOGICAL_MARKER;
      this.addTie(r, tie);
    }
  }

  /** Whether a link is there to tie to: read, or written and saved. */
  private linkStands(l: LinkPlan): boolean {
    if (!l.isNew) return true;
    if (l.join) return l.outcome?.kind === "ok";
    return l.rec.createOutcome?.kind === "ok" && !!l.rec.id;
  }

  /** The marker id a link's sources are tied by, once it is known. */
  private linkMarkerId(l: LinkPlan): string | undefined {
    if (!l.slot) return undefined;
    return this.markerIdOf(l.rec, l.slot);
  }

  // ─── Relationships: writes ────────────────────────────────────────────

  /**
   * Relationship removals, before relationship adds (spec, "Relationships"): a
   * couple's `DELETE`; one parent of two by `DELETE …/parentN`, then that parent's
   * marker tags taken off each reference, and a reference whose last tag it was taken
   * off the record; the only parent by the record's `DELETE`.
   */
  private async removeRelationships(): Promise<void> {
    for (const c of this.coupleRemovals) {
      const out = await this.write(undefined, `the removal of the couple ${c.id}`, { method: "DELETE", path: `/platform/tree/couple-relationships/${encodeURIComponent(c.id)}`, reason: DELETE_REASON }, "byId");
      c.outcome = out;
      if (out?.kind === "ok") this.removedRels.push(c.id);
    }
    for (const rec of this.records.values()) {
      if (rec.removals.length === 0) continue;
      if (rec.removals[0].whole) {
        const out = await this.write(undefined, `the removal of ${rec.removals.map((r) => r.id).join(" and ")}`, { method: "DELETE", path: `/platform/tree/child-and-parents-relationships/${encodeURIComponent(rec.id!)}`, reason: DELETE_REASON }, "byId");
        for (const r of rec.removals) {
          r.outcome = out;
          if (out?.kind === "ok") this.removedRels.push(r.id);
        }
        continue;
      }
      for (const r of rec.removals) {
        const out = await this.write(undefined, `the removal of ${r.id}`, { method: "DELETE", path: `/platform/tree/child-and-parents-relationships/${encodeURIComponent(rec.id!)}/${r.slot}`, reason: DELETE_REASON }, "byId");
        r.outcome = out;
        if (out?.kind !== "ok") {
          // The clean-up depends on it: nothing more is sent for this parent.
          for (const ref of rec.src.refs.filter((x) => x.stored.some((t) => t.conclusionId && r.markerIds.has(t.conclusionId)))) {
            this.notSent.push({ what: `the untying of source ${this.refName(ref)} from ${r.id}`, reason: `it depends on the removal of ${r.id}, which was not saved` });
          }
          continue;
        }
        this.removedRels.push(r.id);
        for (const id of r.markerIds) rec.src.live.delete(id);
        await this.cleanUpRemoval(rec, r);
      }
    }
  }

  /**
   * After a parent's removal, each reference that carries a tag naming that parent's
   * marker loses it: one left with another tag is sent again by its id, and one left
   * with none comes off the record, unless this save ties it to another parent of the
   * record, which the tags step does in one write. After the tags step it runs again
   * (`afterTags`) for a reference whose tie did not land, so no dead tag is left.
   */
  private async cleanUpRemoval(rec: RecordPlan, r: RemovalPlan, afterTags = false): Promise<void> {
    for (const ref of [...rec.src.refs]) {
      if (!ref.refId || !ref.stored.some((t) => t.conclusionId && r.markerIds.has(t.conclusionId))) continue;
      if (rec.dropRefs.includes(ref)) continue;
      if (afterTags) {
        // Only a reference the removal step left to the tags step, whose tie was
        // refused or not sent; one whose tie write was lost may have landed.
        if (ref.cleanUp !== "deferred" || ref.tagsLost) continue;
      } else if (ref.ops.some((o) => o.tie?.kind === "link")) {
        ref.cleanUp = "deferred";
        continue;
      }
      ref.cleanUp = "sent";
      const left = ref.stored.filter((t) => !(t.conclusionId && r.markerIds.has(t.conclusionId)));
      const sent = left.filter((t) => !t.conclusionId || rec.src.live.has(t.conclusionId));
      const name = this.refName(ref);
      if (sent.length === 0) {
        const out = await this.write(undefined, `the removal of source ${name} from ${rec.id}, which supported only ${r.id}`, {
          method: "DELETE",
          path: `/platform/tree/child-and-parents-relationships/${encodeURIComponent(rec.id!)}/source-references/${encodeURIComponent(ref.refId)}`,
          reason: DELETE_REASON,
        }, "byId");
        if (out?.kind === "ok") rec.src.refs = rec.src.refs.filter((x) => x !== ref);
        continue;
      }
      const description = ref.descriptionUrl ?? `${FS_API}/platform/sources/descriptions/${ref.descriptionId}`;
      const out = await this.write(undefined, `the ties of source ${name} on ${rec.id}, without ${r.id}`, rec.holder.request({ id: ref.refId, description, tags: sent }), "byId");
      if (out?.kind === "ok") ref.stored = sent;
    }
  }

  /** The clean-up of each saved parent removal, for a reference the tags step did not rewrite. */
  private async finishCleanUps(): Promise<void> {
    for (const rec of this.records.values()) {
      if (!rec.id || rec.wholeGone()) continue;
      for (const r of rec.removals) if (r.outcome?.kind === "ok") await this.cleanUpRemoval(rec, r, true);
    }
  }

  /** Couples, then records: creates, fact and marker writes, and the reads for ids an answer does not give. */
  private async sendRelationships(): Promise<void> {
    for (const c of this.couples) if (!this.skippedEntries.has(c.entry)) await this.sendCouple(c);
    for (const rec of this.records.values()) await this.sendRecord(rec);
  }

  private couplePath(c: CouplePlan): string {
    return `/platform/tree/couple-relationships/${encodeURIComponent(c.id!)}`;
  }

  /** A couple fact's body: a stored type by its FamilySearch type, its own `value`, and the reason its read carried. */
  private async coupleFactBody(c: CouplePlan, f: CoupleFactPlan, values: UserTreeSaveFact): Promise<FSFact> {
    const context = [...c.entry.facts.map((x) => x.place?.trim()).filter((x): x is string => !!x), ...c.rows.map((r) => r.raw.place?.original).filter((x): x is string => !!x)];
    return this.factBody({ ...(f.row ? { row: f.row } : {}), label: f.label, change: values }, context, { fsType: (label) => COUPLE_FACT_TYPES.get(label)! });
  }

  private async sendCouple(c: CouplePlan): Promise<void> {
    const blocked = c.dependsOn?.find((x) => x.outcome?.kind !== "ok");
    if (blocked) {
      this.notSent.push({ what: c.what, reason: `it depends on the removal of ${blocked.id}, which was not saved` });
      c.skipped = true;
      return;
    }
    const missing = c.ends.map((e) => this.endMissing(e)).find(Boolean);
    if (missing) {
      this.notSent.push({ what: c.what, reason: missing });
      return;
    }
    const stored = c.facts.filter((f) => f.stored);
    if (c.isNew) {
      const fresh = stored.filter((f) => !f.row);
      const facts = await Promise.all(fresh.map((f) => this.coupleFactBody(c, f, f.change)));
      const out = await this.write(
        undefined,
        c.what,
        {
          method: "POST",
          path: "/platform/tree/relationships",
          body: { relationships: [{ type: GX + "Couple", person1: { resource: this.endId(c.ends[0]) }, person2: { resource: this.endId(c.ends[1]) }, ...(facts.length > 0 ? { facts } : {}) }] },
        },
        "new",
      );
      c.createOutcome = out;
      if (out?.kind !== "ok" || !out.entityId) {
        if (out?.kind === "ok") this.unconfirmed.push({ what: c.what, reason: "FamilySearch saved it and answered with no id, so nothing more was sent for it" });
        for (const f of c.facts) f.outcome = out?.kind === "ok" ? { kind: "notSent", reason: "the couple's id is not known" } : out;
        return;
      }
      c.id = out.entityId;
      c.wrote = true;
      for (const f of fresh) f.outcome = out;
      if (fresh.length > 0) await this.readCoupleFacts(c, fresh);
      return;
    }
    // A change: removals first, then changes by id, then new facts.
    for (const row of c.removeRows) {
      const out = await this.write(undefined, `the removal of ${factWhat({ type: row.label, ...valuesOf(row) })} from ${c.what}`, { method: "DELETE", path: `${this.couplePath(c)}/conclusions/${encodeURIComponent(row.id)}`, reason: DELETE_REASON }, "byId");
      if (out?.kind === "ok") {
        c.wrote = true;
        c.src.live.delete(row.id);
      }
    }
    const added: CoupleFactPlan[] = [];
    for (const f of stored) {
      if (f.row && !factChanges(f.change)) continue;
      const values: UserTreeSaveFact = f.replaces?.note ? { ...noteValues(f.replaces.note.fact), ...f.change } : f.change;
      const body = await this.coupleFactBody(c, f, values);
      const what = `${factWhat({ type: f.label, ...(f.row ? valuesOf(f.row) : {}), ...valuesOfChange(values) })} on ${c.what}`;
      const out = await this.write(undefined, what, { method: "POST", path: this.couplePath(c), body: { relationships: [{ facts: [body] }] } }, f.row ? "byId" : "new");
      f.outcome = out;
      if (out?.kind !== "ok") continue;
      c.wrote = true;
      if (f.row) {
        f.savedId = f.row.id;
        f.fact = { ...coupleFactOf({ ...body, id: f.row.id }) };
      } else added.push(f);
    }
    if (added.length > 0) await this.readCoupleFacts(c, added);
  }

  /**
   * A couple's create, and a fact added to it, answer with no fact ids (measured for
   * the create), so the couple is read once after them for the ids the tags and the
   * answer need.
   */
  private async readCoupleFacts(c: CouplePlan, added: CoupleFactPlan[]): Promise<void> {
    let read: FSRelationship | null = null;
    try {
      read = await readTreeRelationship(this.principal, "couple", c.id!, this.deadline);
    } catch {
      read = null;
    }
    const known = new Set(c.rows.map((r) => r.id));
    const fresh = (read?.facts ?? []).filter((x) => x.id && !known.has(x.id));
    for (const f of added) {
      const values = f.replaces?.note ? { ...noteValues(f.replaces.note.fact), ...f.change } : f.change;
      const hit = fresh.find((x) => coupleFactLabel(x.type) === f.label && (x.date?.original ?? "") === (values.date?.trim() ?? "") && !added.some((y) => y.savedId === x.id));
      if (!hit?.id) {
        this.warnings.push(`${f.label} on ${c.what} was saved, and the couple's read after it did not give its id: user_tree_read gives it.`);
        continue;
      }
      f.savedId = hit.id;
      f.fact = coupleFactOf(hit);
      c.src.live.add(hit.id);
    }
  }

  private recordPath(rec: RecordPlan): string {
    return `/platform/tree/child-and-parents-relationships/${encodeURIComponent(rec.id!)}`;
  }

  /** A record's marker answer names the marker's id (Location, measured); else the record is read for it. */
  private async markerIdFrom(rec: RecordPlan, slot: Slot, type: string, out: WriteOutcome | undefined): Promise<void> {
    if (out?.kind !== "ok") return;
    if (out.entityId && out.entityId !== rec.id) {
      rec.markers[slot] = [...rec.markers[slot], { id: out.entityId, type }];
      rec.src.live.add(out.entityId);
      return;
    }
    await this.readRecordMarkers(rec);
  }

  private async readRecordMarkers(rec: RecordPlan): Promise<void> {
    let read: FSChildAndParentsRelationship | null = null;
    try {
      read = await readTreeRelationship(this.principal, "record", rec.id!, this.deadline);
    } catch {
      read = null;
    }
    if (!read) return;
    for (const slot of ["parent1", "parent2"] as const) rec.markers[slot] = [...markersOf(read, slot)];
    rec.src.live = markerIds(read);
  }

  private async sendRecord(rec: RecordPlan): Promise<void> {
    const live: LinkPlan[] = [];
    for (const l of rec.links) {
      if (this.skippedEntries.has(l.entry)) continue;
      const blocked = l.dependsOn?.find((x) => x.outcome?.kind !== "ok");
      if (blocked) {
        this.notSent.push({ what: l.what, reason: `it depends on the removal of ${blocked.id}, which was not saved` });
        continue;
      }
      live.push(l);
    }
    if (live.length === 0 && rec.extraMarkers.size === 0) return;
    if (rec.isNew) {
      const missing = [rec.child, ...live.map((l) => l.parent)].map((e) => this.endMissing(e)).find(Boolean);
      if (missing) {
        for (const l of live) this.notSent.push({ what: l.what, reason: missing });
        return;
      }
      const body: Record<string, unknown> = { child: { resource: this.endId(rec.child) } };
      for (const l of live) {
        body[l.slot!] = { resource: this.endId(l.parent) };
        if (l.newMarker) body[`${l.slot}Facts`] = [{ type: l.newMarker }];
      }
      const what = live.length === 1 ? live[0].what : `${live.map((l) => l.what).join(" and ")}, in one record`;
      const out = await this.write(undefined, what, { method: "POST", path: "/platform/tree/relationships", body: { childAndParentsRelationships: [body] } }, "new");
      rec.createOutcome = out;
      for (const l of live) l.outcome = out;
      if (out?.kind !== "ok" || !out.entityId) {
        if (out?.kind === "ok") this.unconfirmed.push({ what, reason: "FamilySearch saved it and answered with no id, so nothing more was sent for it" });
        return;
      }
      rec.id = out.entityId;
      for (const l of live) l.wrote = true;
      // A create answers the record's id alone: its markers' ids come from a read,
      // made only when a source is to be tied to one.
      if (live.some((l) => l.newMarker) && rec.src.refs.some((r) => r.ops.length > 0)) await this.readRecordMarkers(rec);
      return;
    }
    for (const l of live) {
      if (l.join) {
        const missing = this.endMissing(l.parent);
        if (missing) {
          this.notSent.push({ what: l.what, reason: missing });
          continue;
        }
        if (l.waitsOn && l.waitsOn.outcome?.kind !== "ok") {
          this.notSent.push({ what: l.what, reason: `it fills the slot the removal of ${l.waitsOn.id} empties, which was not saved` });
          continue;
        }
        // The slot filled and its marker given in one POST, whose answer names the
        // marker (probe-user-tree-rel.ts `coupleChange`).
        const out = await this.write(
          undefined,
          l.what,
          {
            method: "POST",
            path: this.recordPath(rec),
            body: { childAndParentsRelationships: [{ [l.slot!]: { resource: this.endId(l.parent) }, ...(l.newMarker ? { [`${l.slot}Facts`]: [{ type: l.newMarker }] } : {}) }] },
          },
          // A new marker in it makes something new: sent again, it would add a second.
          l.newMarker ? "new" : "byId",
        );
        l.outcome = out;
        if (out?.kind !== "ok") continue;
        l.wrote = true;
        if (l.newMarker) await this.markerIdFrom(rec, l.slot!, l.newMarker, out);
        continue;
      }
      if (l.markerChange) {
        const out = await this.write(undefined, `${l.what}: its subtype`, { method: "POST", path: this.recordPath(rec), body: { childAndParentsRelationships: [{ [`${l.slot}Facts`]: [l.markerChange] }] } }, "byId");
        l.markerOutcome = out;
        if (out?.kind === "ok") {
          l.wrote = true;
          rec.markers[l.slot!] = rec.markers[l.slot!].map((m) => (m.id === l.markerChange!.id ? { ...m, type: l.markerChange!.type } : m));
        }
      } else if (l.newMarker) {
        const out = await this.write(undefined, `${l.what}: its ${l.entry.subtype ? "subtype" : "marker, to tie a source to"}`, { method: "POST", path: this.recordPath(rec), body: { childAndParentsRelationships: [{ [`${l.slot}Facts`]: [{ type: l.newMarker }] }] } }, "new");
        l.markerOutcome = out;
        if (out?.kind === "ok") {
          if (l.entry.subtype) l.wrote = true;
          await this.markerIdFrom(rec, l.slot!, l.newMarker, out);
        }
      }
    }
    for (const [slot, m] of rec.extraMarkers) {
      const out = await this.write(undefined, `a marker for the other parent of ${rec.id}, to tie a source to`, { method: "POST", path: this.recordPath(rec), body: { childAndParentsRelationships: [{ [`${slot}Facts`]: [{ type: BIOLOGICAL_MARKER }] }] } }, "new");
      m.outcome = out;
      await this.markerIdFrom(rec, slot, BIOLOGICAL_MARKER, out);
    }
  }

  /** A couple's note-kind facts: new notes, and notes changed by id, after the tags step. */
  private async sendCoupleNotes(): Promise<void> {
    for (const c of this.couples) {
      if (this.skippedEntries.has(c.entry)) continue;
      if (c.skipped) continue;
      for (const f of c.facts) {
        if (f.stored) continue;
        if (!c.id) {
          if (c.createOutcome?.kind === "ok" || !c.isNew) continue;
          this.notSent.push({ what: `${f.label} on ${c.what}`, reason: `${c.what} was not saved` });
          continue;
        }
        const base: UserTreeSaveFact = f.note ? noteValues(f.note.fact) : f.replaces?.row ? { ...valuesOf(f.replaces.row), ...(placeStandard(f.replaces.row.raw) ? { standard_place: placeStandard(f.replaces.row.raw) } : {}) } : {};
        const values = { ...base, ...pickValues(f.change) };
        const ids: string[] = [...f.keptIds];
        const unsaved: string[] = [];
        for (const r of f.lineRefs) {
          const id = this.idOf(r);
          if (r.refId && id) {
            if (!ids.includes(id)) ids.push(id);
          } else unsaved.push(this.refName(r));
        }
        for (const name of unsaved) this.notSent.push({ what: `the source ${name} on ${f.label} on ${c.what}`, reason: "it was not attached to the couple" });
        const text = coupleNoteText(values, ids);
        const id = f.note?.id;
        const what = `${f.label} on ${c.what}`;
        const out = await this.write(
          undefined,
          what,
          {
            method: "POST",
            path: `${this.couplePath(c)}/notes${id ? `/${encodeURIComponent(id)}` : ""}`,
            media: GX_MEDIA,
            body: { relationships: [{ notes: [{ ...(id ? { id } : {}), subject: f.label, text }] }] },
          },
          id ? "byId" : "new",
        );
        f.outcome = out;
        if (out?.kind !== "ok") continue;
        const saved = id ?? out.entityId;
        if (!saved) {
          this.unconfirmed.push({ what, reason: "FamilySearch saved it and answered with no id" });
          continue;
        }
        c.wrote = true;
        f.savedId = saved;
        f.fact = coupleNoteFact(saved, f.label, text);
      }
    }
  }

  /**
   * Last but people (spec, "Writes that fail"): a couple's notes in `remove`, the old
   * half of each couple fact that changed kind once its new half is saved, and each
   * source in a `remove`, from a person, a couple or a record.
   */
  private async removeLast(): Promise<void> {
    for (const c of this.couples) {
      if (this.skippedEntries.has(c.entry) || !c.id) continue;
      for (const n of c.removeNotes) {
        const out = await this.write(undefined, `the removal of ${n.fact.type} (${n.id}) from ${c.what}`, { method: "DELETE", path: `${this.couplePath(c)}/notes/${encodeURIComponent(n.id)}`, media: GX_MEDIA, reason: DELETE_REASON }, "byId");
        if (out?.kind === "ok") c.wrote = true;
      }
      for (const f of c.facts) {
        if (!f.replaces) continue;
        const old = f.replaces.row?.id ?? f.replaces.note!.id;
        const what = `the removal of ${old}, which ${f.label} (${f.savedId ?? "not saved"}) takes the place of on ${c.what}`;
        if (f.outcome?.kind !== "ok" || !f.savedId) {
          this.notSent.push({
            what,
            reason: f.outcome?.kind === "ok" ? "its new half was saved, but the read after it did not give its id: user_tree_read gives both" : "it depends on its new half, which was not saved",
          });
          continue;
        }
        const path = f.replaces.row ? `${this.couplePath(c)}/conclusions/${encodeURIComponent(old)}` : `${this.couplePath(c)}/notes/${encodeURIComponent(old)}`;
        f.replaces.outcome = await this.write(undefined, what, { method: "DELETE", path, ...(f.replaces.note ? { media: GX_MEDIA } : {}), reason: DELETE_REASON }, "byId");
        if (f.replaces.row && f.replaces.outcome?.kind === "ok") await this.untieDeleted(c, old);
      }
      for (const r of c.removeRefs) {
        const out = await this.write(undefined, `the removal of source ${this.refName(r)} from ${c.what}`, { method: "DELETE", path: `${this.couplePath(c)}/source-references/${encodeURIComponent(r.refId!)}`, media: GX_MEDIA, reason: DELETE_REASON }, "byId");
        if (out?.kind === "ok") c.wrote = true;
      }
    }
    for (const rec of this.records.values()) {
      if (!rec.id || rec.wholeGone()) continue;
      for (const r of rec.dropRefs) {
        const out = await this.write(undefined, `the removal of source ${this.refName(r)} from ${rec.id}, which no parent's link holds now`, {
          method: "DELETE",
          path: `${this.recordPath(rec)}/source-references/${encodeURIComponent(r.refId!)}`,
          reason: DELETE_REASON,
        }, "byId");
        if (out?.kind === "ok") for (const l of rec.links) if (this.refUntiedFrom(l, r)) l.wrote = true;
      }
    }
    await this.removeSourceRefs();
  }

  /**
   * A stored couple fact that became a note: each reference tied to it is sent again
   * without that tag, so it reads on the couple, where the note's `Sources:` line
   * places it on the note.
   */
  private async untieDeleted(c: CouplePlan, factId: string): Promise<void> {
    c.src.live.delete(factId);
    for (const r of c.src.refs) {
      if (!r.refId || !r.stored.some((t) => t.conclusionId === factId)) continue;
      const tags = r.stored.filter((t) => t.conclusionId !== factId);
      const description = r.descriptionUrl ?? `${FS_API}/platform/sources/descriptions/${r.descriptionId}`;
      const out = await this.write(undefined, `the ties of source ${this.refName(r)} on ${c.what}, without ${factId}`, c.holder.request({ id: r.refId, description, tags }), "byId");
      if (out?.kind === "ok") r.stored = tags;
    }
  }

  /** Whether a link's entry named this reference in `removeSources` or `remove`. */
  private refUntiedFrom(l: LinkPlan, r: Ref): boolean {
    return [...l.entry.removeSources, ...l.entry.remove].some((id) => r.descriptionId === id || r.ark === id);
  }

  // ─── Relationships: the answer ────────────────────────────────────────

  /**
   * Each relationship this call wrote (lead, 2026-12-11): its id, type and ends, and
   * only the facts, subtype and sources this call wrote, as user_tree_read gives them.
   */
  private answerRelationships(): UserTreeRelationship[] {
    const out: UserTreeRelationship[] = [];
    for (const e of this.input.relationships) {
      if (this.skippedEntries.has(e)) continue;
      const c = this.couples.find((x) => x.entry === e);
      if (c) {
        const tiedHere = c.src.tied.length > 0;
        if (!c.id || !(c.wrote || tiedHere)) continue;
        const r: UserTreeRelationship = { id: c.id, type: "Couple", person1: this.endId(c.ends[0]), person2: this.endId(c.ends[1]) };
        const facts: UserTreeFact[] = [];
        for (const f of c.facts) if (f.fact) facts.push({ ...f.fact });
        for (const t of c.src.tied) {
          if (t.kind === "person") {
            addRef(r, t.ref);
            continue;
          }
          let fact = facts.find((x) => x.id === t.id);
          if (!fact) {
            const row = c.rows.find((x) => x.id === t.id);
            if (!row) continue;
            fact = coupleFactOf(row.raw);
            facts.push(fact);
          }
          addRef(fact, t.ref);
        }
        // A note's sources are those on its line still attached.
        if (facts.length > 0) r.facts = facts;
        out.push(r);
        continue;
      }
      for (const l of this.links.filter((x) => x.entry === e)) {
        const pid = this.endId(l.parent);
        const tied = l.rec.src.tied.filter((t) => t.kind === "link" && t.id === pid);
        if (!l.rec.id || !pid || !(l.wrote || tied.length > 0)) continue;
        const r: UserTreeRelationship = { id: parentChildId(l.rec.id, pid), type: "ParentChild", parent: pid, child: this.endId(l.rec.child) };
        const s = l.entry.subtype;
        const subtypeSaved = l.isNew ? l.outcome?.kind === "ok" : l.markerChange ? l.markerOutcome?.kind === "ok" : l.markerOutcome?.kind === "ok";
        if (s && s !== "Biological" && subtypeSaved) r.subtype = s;
        for (const t of tied) addRef(r, t.ref);
        out.push(r);
      }
    }
    return out;
  }

  // ─── Bodies ───────────────────────────────────────────────────────────

  /**
   * A fact as the tree takes it. A field not sent goes back as read: the date and
   * the place whole, with no place lookup, and the reason. A `value` goes where the
   * type keeps it: a vital's reason, any other fact's own `value`.
   */
  private async factBody(
    f: { row?: Row; underId?: string; label: string; change: UserTreeSaveFact },
    context: string[],
    opts: { fsType?: (label: string) => string } = {},
  ): Promise<FSFact> {
    const { row, change } = f;
    const id = row?.id ?? f.underId;
    const date = change.date !== undefined ? (change.date.trim() !== "" ? { original: change.date.trim() } : undefined) : row?.raw.date;
    let place: FSFact["place"];
    // A copy sends the place as Family Tree standardized it, with no lookup.
    const copiedPlace = this.copy?.places.get(change);
    if (copiedPlace) {
      place = { ...copiedPlace };
    } else if (change.place !== undefined || change.standard_place !== undefined) {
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
    const fsType = opts.fsType ? opts.fsType(f.label) : residenceDateOnly ? "data:,Residence" : userTreeFactType(f.label);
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
          // The same two checks the model's own `standard_place` passed above, read on the
          // text without its remarks: a resolver answer in another country ("Lviv,
          // Galicia, Austria" -> "Galicia, Spain") is left unlinked, not saved.
          const bare = withoutRemarks(text);
          const safe =
            resolved && countryConsistency(bare, resolved) !== "contradiction" && !divisionContradiction(bare, resolved)
              ? resolved
              : undefined;
          return (safe ? await linked(safe) : undefined) ?? { original: text };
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

// ─── Sources and tags ─────────────────────────────────────────────────────

/** Whether a person's entry names a source anywhere: their rule-1 read then carries each description's `about`. */
function namesSource(p: UserTreeSavePerson): boolean {
  if (p.sources?.length || p.remove?.length) return true;
  return [...(p.names ?? []), ...(p.facts ?? [])].some((e) => e.sources?.length || e.removeSources?.length);
}

/** A fact entry by id that changes the fact itself, not only its sources. */
function factChanges(f: UserTreeSaveFact): boolean {
  return (["type", "date", "place", "standard_place", "value"] as const).some((k) => f[k] !== undefined);
}

/** A name entry by id that changes the name itself, not only its sources. */
function nameChanges(n: UserTreeSaveName): boolean {
  return (["given", "surname", "prefix", "suffix", "type", "preferred"] as const).some((k) => n[k] !== undefined);
}

/** The person's source references as rule 1 read them, each with the record its description names. */
function refsOfRead(read: TreePersonRead): Ref[] {
  const about = new Map((read.body.sourceDescriptions ?? []).filter((d) => d.id).map((d) => [d.id!, d.about]));
  return (read.person.sources ?? [])
    .filter((r) => r.id)
    .map((r): Ref => {
      const descriptionId = r.descriptionId ?? (typeof r.description === "string" ? r.description.split("/").pop() : undefined);
      const ark = descriptionId ? recordArkOf(about.get(descriptionId)) : undefined;
      return {
        refId: r.id,
        ...(descriptionId ? { descriptionId } : {}),
        ...(typeof r.description === "string" ? { descriptionUrl: r.description } : {}),
        ...(ark ? { ark } : {}),
        stored: (r.tags ?? []).map((t) => ({ ...t })),
        ops: [],
      };
    });
}

/** Whether two source ids name one source: the same id, or a description's id and its record's ARK on one reference. */
function sameSource(a: string, b: string, refs: Ref[]): boolean {
  if (a === b) return true;
  return refs.some((r) => (r.descriptionId === a || r.ark === a) && (r.descriptionId === b || r.ark === b));
}

/** The references on a read a source id names: by its description's id, or by the record's ARK (each that has it). */
function refsNamed(id: string, refs: Ref[]): Ref[] {
  return refs.filter((r) => r.refId && (r.descriptionId === id || (r.ark !== undefined && r.ark === id)));
}

const tagKey = (t: FSSourceTag): string => (t.resource ? `r:${t.resource}` : `c:${t.conclusionId}`);

/** Tag lists compared as sets. */
function sameTags(a: FSSourceTag[], b: FSSourceTag[]): boolean {
  const A = new Set(a.map(tagKey));
  const B = new Set(b.map(tagKey));
  return A.size === B.size && [...A].every((k) => B.has(k));
}

function uniqueTags(tags: FSSourceTag[]): FSSourceTag[] {
  const seen = new Set<string>();
  return tags.filter((t) => !seen.has(tagKey(t)) && !!seen.add(tagKey(t)));
}

function addTag(tags: FSSourceTag[], tag: FSSourceTag): FSSourceTag[] {
  return tags.some((t) => tagKey(t) === tagKey(tag)) ? tags : [...tags, tag];
}

function dropTag(tags: FSSourceTag[], tag: FSSourceTag): FSSourceTag[] {
  return tags.filter((t) => tagKey(t) !== tagKey(tag));
}

/** A fact's tag: by type for a Birth, Christening, Death or Burial, else by its id (measured). */
function tagOf(label: string, id: string): FSSourceTag {
  const v = vitalKind(label);
  return v ? { resource: GX + v } : { conclusionId: id };
}

/**
 * A tag after the type changes by id that were saved, all from the read at once:
 * one by id becomes one by type when its fact becomes a vital; one by a vital's
 * type follows that fact to its new type, or to its id when it stops being a vital
 * (measured, `retype`). A change between two other types changes no tag.
 */
function retieTag(t: FSSourceTag, retypes: Array<Extract<EarlyOp, { kind: "retype" }>>): FSSourceTag {
  for (const o of retypes) {
    if (o.outcome?.kind !== "ok") continue;
    const from = vitalKind(o.row.label);
    const to = vitalKind(o.to);
    if (!from && to && t.conclusionId === o.row.id) return { resource: GX + to };
    if (from && from !== to && t.resource === GX + from) return to ? { resource: GX + to } : { conclusionId: o.row.id };
  }
  return t;
}

/**
 * Every tag re-tied (`retieTag`). A fact moved into a vital by id takes that type's
 * tag: a tag by the type that the move left as it was belonged to a vital this save
 * removed, and would otherwise support the moved fact, so it is dropped.
 */
function retieTags(tags: FSSourceTag[], retypes: Array<Extract<EarlyOp, { kind: "retype" }>>): FSSourceTag[] {
  const into = new Set<string>();
  for (const o of retypes) {
    const to = vitalKind(o.to);
    if (o.outcome?.kind === "ok" && to && vitalKind(o.row.label) !== to) into.add(GX + to);
  }
  return tags.flatMap((t) => {
    const n = retieTag(t, retypes);
    return n === t && t.resource !== undefined && into.has(t.resource) ? [] : [n];
  });
}

function addRef(holder: { sources?: UserTreeSourceRef[] }, ref: string): void {
  const list = (holder.sources ??= []);
  if (!list.some((x) => x.ref === ref)) list.push({ ref });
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

/**
 * Text compared without case or punctuation, each run of spaces and punctuation one
 * space: "Amite,Mississippi" is "Amite, Mississippi", and 1-11-1850 is 1/11/1850, but
 * 11/1/1850 is not. A combining mark is a letter's: किसान is not कुसान.
 */
function looseText(s: string | undefined): string {
  return (s ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}

/** A fact held after the save: its id, its type, what to name it by, and the key it is compared by. */
interface Held {
  id: string;
  label: string;
  what: string;
  key: string;
}

/** A held fact's values as read: its place as written. */
function valuesOfRow(r: Row): { type?: string; date?: string; place?: string; value?: string } {
  return { type: r.label, date: r.raw.date?.original, place: r.raw.place?.original, value: storedValue(r.raw) };
}

/**
 * A fact as it is after the save: the values read, with what a change by id sends in
 * their place, as factBody writes them. A new fact is the change on nothing; its place is
 * `place`, or `standard_place` when only that is sent. Two facts with one key are the same
 * fact.
 */
function heldAfter(id: string, read: { type?: string; date?: string; place?: string; value?: string }, change?: UserTreeSaveFact): Held {
  const type = canonicalFactType(change?.type ?? read.type ?? "");
  const date = change?.date !== undefined ? change.date.trim() : read.date;
  const place = change?.place !== undefined ? change.place.trim() : (read.place ?? change?.standard_place?.trim());
  const value = change?.value ?? read.value;
  return {
    id,
    label: type,
    what: [id, date, place].filter(Boolean).join(", "),
    key: [type.toLowerCase(), looseText(date), looseText(place), looseText(value)].join("|"),
  };
}

type NameParts = { prefix?: string; given?: string; surname?: string; suffix?: string; type?: string };

/** A name's parts and type, compared loosely; a name with no type is a birth name. */
function nameKey(n: NameParts): string {
  return [n.prefix, n.given, n.surname, n.suffix, n.type || "BirthName"].map(looseText).join("|");
}

function nameText(n: NameParts): string {
  return [n.given, n.surname].map((x) => (x ?? "").trim()).filter(Boolean).join(" ");
}

/** A held name as it is after the save: its parts as read, with what a change by id sends in their place. */
function nameAfter(n: GedcomXName, change?: UserTreeSaveName): NameParts {
  const q = partsOf(n);
  return {
    prefix: change?.prefix ?? q.prefix,
    given: change?.given ?? q.given,
    surname: change?.surname ?? q.surname,
    suffix: change?.suffix ?? q.suffix,
    type: change?.type ?? (n.type ? factLabel(n.type) : undefined),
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
export function factOf(f: FSFact): UserTreeFact {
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

/** A relationship's references as read: each with its tags, its record found later when needed. */
function refsOfRelationship(sources: RecordLike["sources"]): Ref[] {
  return (sources ?? [])
    .filter((r) => r.id)
    .map((r): Ref => {
      const descriptionId = r.descriptionId ?? (typeof r.description === "string" ? r.description.split("/").pop() : undefined);
      return {
        refId: r.id,
        ...(descriptionId ? { descriptionId } : {}),
        ...(typeof r.description === "string" ? { descriptionUrl: r.description } : {}),
        stored: (r.tags ?? []).map((t) => ({ ...t })),
        ops: [],
      };
    });
}

/** A note-kept fact's values, as read from its lines. */
function noteValues(f: UserTreeFact): UserTreeSaveFact {
  return {
    ...(f.date ? { date: f.date } : {}),
    ...(f.place ? { place: f.place } : {}),
    ...(f.standard_place ? { standard_place: f.standard_place } : {}),
    ...(f.value ? { value: f.value } : {}),
  };
}

/** The values a change sends, each that is set (an empty string clears it). */
function pickValues(f: UserTreeSaveFact): UserTreeSaveFact {
  const out: UserTreeSaveFact = {};
  for (const k of ["date", "place", "standard_place", "value"] as const) if (f[k] !== undefined) out[k] = f[k]!.trim();
  return out;
}

function placeStandard(f: FSFact): string | undefined {
  return pickNormalizedPlace(f.place?.normalized) || undefined;
}

/** A couple's stored fact as user_tree_read gives it. */
function coupleFactOf(f: FSFact): UserTreeFact {
  return { ...factOf(f), type: coupleFactLabel(f.type) };
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
