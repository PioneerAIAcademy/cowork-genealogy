// user_tree_note: opens, changes and deletes a research note on a person in the
// researcher's own `AI Research` tree. Spec: docs/specs/user-tree-tools-spec.md,
// "Keeping research notes", "user_tree_note" and "Notes".
//
// A change is read, made and written whole: the person is read (rule 1), then their
// notes; the items in `remove` come off, those in `add` go on the end, `conclusion`
// and `title` replace what was there, and the note is written back under its id in
// the layout `research-note.ts` keeps. A note whose text is not in that layout is
// the researcher's own and is not changed. An exclusive turn on the researcher's
// lock (`withSessionLock`) is held for the call, as a save holds it.
//
// A call with no `id` reads the person's notes first and goes to the research note
// with the same title (case and spaces aside), or, with no `title`, to the person's
// only research note, as a change keeping that note's title. Only when no research
// note has the title does it open a new note. `conclusion` and `remove` sent inside
// `add` are taken as the call's own.

import type { Principal } from "../auth/principal.js";
import { RoutineAnswer } from "../tool-result.js";
import type { ResearchNoteFields, UserTreeNote, UserTreeNoteInput, UserTreeNoteResult } from "../types/user-tree.js";
import { OWN_TREE_EXPECTED, resetNoteCount } from "../utils/note-reminder.js";
import {
  LINE_BREAK,
  NOTE_LISTS,
  USER_TREE_NOTE_MAX_CHARS,
  characters,
  isNoteHeader,
  normalConclusion,
  noteText,
  parseNote,
  readNotes,
  type NoteList,
} from "../utils/research-note.js";
import { withSessionLock } from "../utils/session-tree.js";
import { GX_MEDIA, USER_TREE_BUDGET_MS, findResearchTree, normalizePersonId } from "../utils/user-tree.js";
import {
  ANSWER_RESERVE_MS,
  DELETE_REASON,
  TreeWriter,
  checkTreePeople,
  type WriteOutcome,
  type WriteRequest,
} from "../utils/user-tree-write.js";

const TOOL = "user_tree_note";

type SendKind = "new" | "byId";

const itemList = { type: "array", items: { type: "string" } } as const;
const listsShape = {
  type: "object",
  properties: {
    conflicts: itemList,
    candidates: itemList,
    ruled_out: itemList,
    searches: itemList,
    next_steps: itemList,
  },
} as const;

export const userTreeNoteSchema = {
  name: "user_tree_note",
  description:
    "Keep your research thinking on the person it is about, one note per research " +
    "question, so the researcher can follow it later and a later conversation can " +
    "pick it up. Open a note when you start a question. After each round of " +
    "searches, and before you answer, add each search (where, for whom, what it " +
    "found, empty ones included), each record that disagrees and how it was " +
    "settled, each candidate, and each person ruled out and why; change the " +
    "conclusion when it moves. Send only what changes: `add` puts one-line items at " +
    "the end of a list, `remove` takes items off by their exact text, and " +
    "`conclusion` replaces the conclusion. To rule out a candidate, remove it from " +
    "`candidates` and add it to `ruled_out`. A note holds 10,000 characters: " +
    "condense old searches into one line before it fills. " +
    OWN_TREE_EXPECTED +
    " The tree is public on " +
    "FamilySearch, so a note on a deceased person must not carry details of a " +
    "living one. Returns the note's `id`, `title` and `characters`; user_tree_read " +
    "gives it in full.",
  inputSchema: {
    type: "object" as const,
    properties: {
      personId: { type: "string", description: "Required. The saved person the question is about." },
      id: {
        type: "string",
        description:
          "The note to change or delete. Without it, the call changes the person's research note with the same `title`, " +
          "or their only research note when no `title` is sent; with no such note, it opens a new one.",
      },
      title: {
        type: "string",
        description:
          "The research question. Needed to open a note. Without `id`, a research note with this title is changed; " +
          "with `id`, it renames the note.",
      },
      conclusion: {
        type: "string",
        description:
          "The answer so far, how sure, and why: a short paragraph. It replaces the note's conclusion; `\"\"` takes it off.",
      },
      add: {
        ...listsShape,
        description:
          "`{conflicts?, candidates?, ruled_out?, searches?, next_steps?}`, each a list of one-line items, added at the end of that list.",
      },
      remove: {
        ...listsShape,
        description: "The same shape: items taken off, each matching an item's text exactly.",
      },
      delete: { type: "boolean", description: "With `id` and nothing else: the note is deleted." },
    },
    required: ["personId"],
  },
};

// ─── Input ────────────────────────────────────────────────────────────────

type Lists = Partial<Record<NoteList, string[]>>;

interface Call {
  personId: string;
  id?: string;
  title?: string;
  conclusion?: string;
  add: Lists;
  remove: Lists;
  delete: boolean;
}

const TOP_KEYS = new Set(["personId", "id", "title", "conclusion", "add", "remove", "delete"]);
const LIST_KEYS: ReadonlySet<string> = new Set(NOTE_LISTS);

function refuse(message: string): never {
  throw new RoutineAnswer(`${TOOL}: ${message} Nothing was sent.`);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function optString(where: string, v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") refuse(`\`${where}\` must be text.`);
  return v;
}

const count = (l: Lists) => NOTE_LISTS.reduce((n, k) => n + (l[k]?.length ?? 0), 0);

function parseLists(where: "add" | "remove" | "add.remove", raw: unknown): Lists {
  if (raw === undefined || raw === null) return {};
  if (!isObject(raw)) refuse(`\`${where}\` must be an object of lists: {conflicts?, candidates?, ruled_out?, searches?, next_steps?}.`);
  const out: Lists = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!LIST_KEYS.has(k)) refuse(`\`${where}.${k}\`: a note has no list \`${k}\`. Its lists are ${NOTE_LISTS.join(", ")}.`);
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v)) refuse(`\`${where}.${k}\` must be a list of one-line items.`);
    out[k as NoteList] = v.map((item, i) => {
      const at = `${where}.${k}[${i}]`;
      if (typeof item !== "string") refuse(`\`${at}\` must be text.`);
      if (LINE_BREAK.test(item)) refuse(`\`${at}\` holds a line break: each item is one line. Send it as several items.`);
      const t = item.trim();
      if (t === "") refuse(`\`${at}\` is empty.`);
      return t;
    });
  }
  return out;
}

function parseInput(input: UserTreeNoteInput): Call {
  if (!isObject(input)) refuse("the input must be an object.");
  for (const k of Object.keys(input)) {
    if (!TOP_KEYS.has(k)) refuse(`\`${k}\`: this tool does not take it. It takes ${[...TOP_KEYS].map((x) => `\`${x}\``).join(", ")}.`);
  }
  const personId = optString("personId", input.personId)?.trim();
  if (!personId) refuse("`personId` is required: the saved person the question is about.");
  const id = optString("id", input.id);
  if (id !== undefined && id.trim() === "") refuse("`id` must be a note's id.");
  const title = optString("title", input.title);
  let conclusion = optString("conclusion", input.conclusion);
  const del = input.delete;
  if (del !== undefined && del !== null && typeof del !== "boolean") refuse("`delete` must be true or false.");
  // `conclusion` and `remove` sent inside `add` are the call's own; nothing else moves.
  let rawAdd: unknown = input.add;
  let innerConclusion: string | undefined;
  let innerRemove: Lists = {};
  if (isObject(rawAdd) && ("conclusion" in rawAdd || "remove" in rawAdd)) {
    const { conclusion: c, remove: r, ...rest } = rawAdd;
    innerConclusion = optString("add.conclusion", c);
    innerRemove = parseLists("add.remove", r);
    rawAdd = rest;
  }
  const add = parseLists("add", rawAdd);
  let remove = parseLists("remove", input.remove);
  if (innerConclusion !== undefined) {
    if (conclusion !== undefined) refuse("`conclusion` is sent both at the top level and inside `add`: send it once, at the top level.");
    conclusion = innerConclusion;
  }
  if (count(innerRemove) > 0) {
    if (count(remove) > 0) refuse("`remove` is sent both at the top level and inside `add`: send it once, at the top level.");
    remove = innerRemove;
  }
  const call: Call = {
    personId: normalizePersonId(personId),
    ...(id !== undefined ? { id: id.trim() } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(conclusion !== undefined ? { conclusion } : {}),
    add,
    remove,
    delete: del === true,
  };

  if (call.delete) {
    if (!call.id) refuse("`delete` needs the note's `id`.");
    const other = (["title", "conclusion", "add", "remove"] as const).filter((k) => input[k] !== undefined && input[k] !== null);
    if (other.length > 0) {
      refuse(`\`delete\` takes the note's \`id\` and nothing else, and this call also sends ${other.map((k) => `\`${k}\``).join(", ")}.`);
    }
    return call;
  }
  if (conclusion !== undefined) {
    // Checked on each line as written, and on each line less its indent, which reads as a header too.
    const header = normalConclusion(conclusion)
      .split("\n")
      .find((line) => isNoteHeader(line.trim()));
    if (header !== undefined) {
      refuse(`\`conclusion\` has a line "${header.trim()}", which is one of the note's headers: reword that line.`);
    }
  }
  if (title !== undefined && title.trim() === "") refuse("`title` must not be empty: a note needs one.");
  if (!call.id) {
    // Whether it opens a note or changes one depends on the person's notes, read in `run`.
    if (!(conclusion ?? "").trim() && count(add) === 0 && count(remove) === 0) {
      refuse("a call with no `id` needs a `conclusion` or an item in `add` or `remove`, as well as a `title` to open a note.");
    }
    return call;
  }
  if (title === undefined && conclusion === undefined && count(add) === 0 && count(remove) === 0) {
    refuse("nothing to change: send `title`, `conclusion`, `add` or `remove`, or `delete: true` with the `id`.");
  }
  return call;
}

// ─── The call ─────────────────────────────────────────────────────────────

export async function userTreeNoteTool(input: UserTreeNoteInput, principal: Principal): Promise<UserTreeNoteResult> {
  const deadline = Date.now() + USER_TREE_BUDGET_MS;
  const call = parseInput(input ?? {});
  return withSessionLock(principal, () => run(principal, call, deadline), { waitUntil: deadline });
}

async function run(principal: Principal, call: Call, deadline: number): Promise<UserTreeNoteResult> {
  const pid = call.personId;
  const tree = await findResearchTree(principal, deadline);
  await checkTreePeople(principal, { tool: TOOL, tree, pids: [pid], deadline, offerNew: false });
  const notesPath = `/platform/tree/persons/${encodeURIComponent(pid)}/notes`;
  const w = new TreeWriter(principal, deadline - ANSWER_RESERVE_MS);

  const notes = await readNotes(principal, pid, deadline);

  if (!call.id) {
    const research = notes.filter((n) => n.text === undefined);
    const title = (call.title ?? "").trim();
    const key = (t: string) => t.trim().toLowerCase();
    const matches = title ? research.filter((n) => key(n.title) === key(title)) : research;
    const listed = (ns: UserTreeNote[]) => ns.map((n) => `${n.id} ("${n.title}")`).join(", ");
    if (matches.length > 1) {
      refuse(
        (title
          ? `${matches.length} research notes on ${pid} have the title "${title}": `
          : `this call has no \`id\` or \`title\`, and ${pid} has ${matches.length} research notes: `) +
          `${listed(matches)}. Send the \`id\` of the one to change.`,
      );
    }
    if (matches.length === 1) return change(principal, w, call, matches[0], notesPath, true);
    if (!title) refuse("a new note needs a `title`: the research question.");
    if (count(call.remove) > 0) refuse("`remove` on a new note: it has nothing to take off. Leave out `id` only to open a note.");
    const fields: ResearchNoteFields = { ...(call.conclusion !== undefined ? { conclusion: call.conclusion } : {}), ...call.add };
    const text = checkedText(fields, "new");
    const out = await write(w, { method: "POST", path: notesPath, media: GX_MEDIA, body: { persons: [{ notes: [{ subject: title, text }] }] } }, "new");
    return answer(principal, out, "new", { title, characters: characters(text) });
  }

  const id = call.id;
  const note = notes.find((n) => n.id === id);
  if (!note) refuse(`${id} is not a note on ${pid}. user_tree_read gives the id of every note on a saved person.`);

  if (call.delete) {
    const byId: WriteRequest = { method: "POST", path: `${notesPath}/${encodeURIComponent(id)}`, media: GX_MEDIA };
    const out = await write(w, { ...byId, method: "DELETE", reason: DELETE_REASON }, "byId");
    return answer(principal, out, "byId", { id, title: note.title, deleted: true });
  }
  return change(principal, w, call, note, notesPath, false);
}

/**
 * A change to one note, read whole, made and written back under its id. `matched` is a
 * call with no `id` that went to this note by its title, or as the only research note:
 * it keeps the note's title, and its answer gives the conclusion it replaced.
 */
async function change(
  principal: Principal,
  w: TreeWriter,
  call: Call,
  note: UserTreeNote,
  notesPath: string,
  matched: boolean,
): Promise<UserTreeNoteResult> {
  const id = note.id;
  const byId: WriteRequest = { method: "POST", path: `${notesPath}/${encodeURIComponent(id)}`, media: GX_MEDIA };
  if (note.text !== undefined) {
    refuse(
      `note ${id} ("${note.title}") is the researcher's own: its text is not a research note's layout, so it is ` +
        "not changed. Open a new note for the research; this one may be deleted.",
    );
  }

  const { id: _id, title: _title, text: _text, ...asRead } = note;
  const fields: ResearchNoteFields = {};
  if (note.conclusion !== undefined) fields.conclusion = note.conclusion;
  const missing: string[] = [];
  for (const list of NOTE_LISTS) {
    const items = [...(note[list] ?? [])];
    for (const r of call.remove[list] ?? []) {
      const i = items.indexOf(r);
      if (i < 0) missing.push(`${list}: "${r}"`);
      else items.splice(i, 1);
    }
    items.push(...(call.add[list] ?? []));
    if (items.length > 0) fields[list] = items;
  }
  if (missing.length > 0) {
    refuse(
      `not on note ${id}: ${missing.join("; ")}. An item in \`remove\` must match an item's text exactly; ` +
        "user_tree_read gives the note in full.",
    );
  }
  if (call.conclusion !== undefined) {
    const c = call.conclusion.trim();
    if (c) fields.conclusion = c;
    else delete fields.conclusion;
  }
  if (!fields.conclusion && NOTE_LISTS.every((l) => !fields[l])) {
    refuse(`this change would leave note ${id} with nothing but its title: send \`delete: true\` with its \`id\` to delete it.`);
  }
  const title = matched ? note.title : call.title?.trim() || note.title;
  const text = checkedText(fields, "change");
  // A write sets the search count to zero, so one that changes nothing is not sent.
  if (title === note.title && text === noteText(asRead)) {
    refuse(`this change leaves note ${id} as it was: send what changes, or nothing.`);
  }
  // A call with no `id` may come from a conversation that never saw this note: it is told what it replaced.
  const replaced =
    matched && call.conclusion !== undefined && note.conclusion !== undefined && fields.conclusion !== note.conclusion
      ? [`this call had no id, so it changed the note already on this person, ${id}. Its conclusion was: "${note.conclusion}".`]
      : [];
  const out = await write(w, { ...byId, body: { persons: [{ notes: [{ id, subject: title, text }] }] } }, "byId");
  return answer(principal, out, "byId", { id, title, characters: characters(text) }, replaced);
}

/**
 * The note written out, refused when it is over the limit, or when it would not
 * read back as the fields it was written from: a note that does not is read as the
 * researcher's own, and no change to it is taken after.
 */
function checkedText(fields: ResearchNoteFields, kind: "new" | "change"): string {
  const text = noteText(fields);
  const n = characters(text);
  if (n > USER_TREE_NOTE_MAX_CHARS) {
    refuse(
      `the note would be ${n} characters written out, and a note holds ${USER_TREE_NOTE_MAX_CHARS}: ` +
        (kind === "new"
          ? "send fewer or shorter items, and keep each search to one line."
          : "condense old searches into one line (remove them and add one item that sums them up), then send the change again."),
    );
  }
  const back = parseNote(text);
  if (back === null || noteText(back) !== text) {
    refuse("the note written out would not read back as the fields sent: reword any line of the conclusion that reads as a header.");
  }
  return text;
}

/** A new note is sent once; a change or a delete once more on a lost answer. Never throws once sent. */
async function write(w: TreeWriter, req: WriteRequest, kind: SendKind): Promise<WriteOutcome> {
  try {
    return kind === "new" ? await w.send(req) : await w.sendOnceMore(req);
  } catch (e) {
    if (!w.sent) throw e;
    return { kind: "notSent", reason: e instanceof Error ? e.message : String(e) };
  }
}

/** The answer: the note as saved, or what became of the write and why. A saved write resets the search count. */
function answer(
  principal: Principal,
  out: WriteOutcome,
  kind: SendKind,
  note: { id?: string; title: string; characters?: number; deleted?: true },
  replaced: string[] = [],
): UserTreeNoteResult {
  const { characters: chars, deleted, ...who } = note;
  switch (out.kind) {
    case "ok": {
      resetNoteCount(principal);
      const id = who.id ?? out.entityId;
      const warnings = [...(out.warnings ?? []).map((x) => `the note "${who.title}": FamilySearch said "${x}".`), ...replaced];
      if (!id) warnings.push("FamilySearch saved the note and did not give its id: user_tree_read gives it.");
      return {
        ...(id ? { id } : {}),
        title: who.title,
        ...(deleted ? { deleted } : { characters: chars }),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }
    case "refused":
      return { ...who, refused: out.reason };
    case "notSent":
      return { ...who, notSent: out.reason };
    case "lost":
      return {
        ...who,
        unconfirmed:
          kind === "new"
            ? `sent once with no answer (${out.reason}), so it was not sent again: it may have been saved. Read the ` +
              "person's notes with user_tree_read before opening this note again, and if it is there, change it by its id."
            : out.reason,
        ...(replaced.length > 0 ? { warnings: replaced } : {}),
      };
  }
}
