// A research note on a person: the layout its fields are stored in as text, and the
// read of a person's notes. Spec: docs/specs/user-tree-tools-spec.md, "What the tree
// holds" and "Notes". `user_tree_note` writes the layout; `user_tree_read` and
// `user_tree_note` read it back.

import type { Principal } from "../auth/principal.js";
import type { ResearchNoteFields, UserTreeNote } from "../types/user-tree.js";
import { GX_MEDIA, treeGet } from "./user-tree.js";

/** A note's text, under FamilySearch's own 10,240 (measured). */
export const USER_TREE_NOTE_MAX_CHARS = 10_000;

/** The fields that are lists of one-line items, in the layout's order. */
export const NOTE_LISTS = ["conflicts", "candidates", "ruled_out", "searches", "next_steps"] as const;
export type NoteList = (typeof NOTE_LISTS)[number];

/** Each field's header, in the one order the layout keeps. */
const HEADERS: ReadonlyArray<readonly [keyof ResearchNoteFields, string]> = [
  ["conclusion", "Conclusion:"],
  ["conflicts", "Conflicts:"],
  ["candidates", "Candidates:"],
  ["ruled_out", "Ruled out:"],
  ["searches", "Searches:"],
  ["next_steps", "Next steps:"],
];

const HEADER_AT = new Map(HEADERS.map(([, h], i) => [h, i]));

/** Whether a line, less trailing white space, is one of the layout's headers. */
export function isNoteHeader(line: string): boolean {
  return HEADER_AT.has(line.trimEnd());
}

/** Any character a reader could take for a line break. */
export const LINE_BREAK = /[\r\n\u2028\u2029\u0085]/;

/** A conclusion as it is written: each line break a `\n`, trimmed at both ends. */
export function normalConclusion(conclusion: string): string {
  return conclusion.replace(/\r\n?|[\u2028\u2029\u0085]/g, "\n").trim();
}

/** Length as FamilySearch counts it: code points. */
export function characters(text: string): number {
  return [...text].length;
}

/**
 * The fields as text: each field with something in it, in the layout's order, as
 * its header, then the conclusion or one `- ` line per item; sections separated by
 * one blank line, with none after the last.
 */
export function noteText(fields: ResearchNoteFields): string {
  const sections: string[] = [];
  for (const [key, header] of HEADERS) {
    if (key === "conclusion") {
      const c = fields.conclusion === undefined ? "" : normalConclusion(fields.conclusion);
      if (c) sections.push(`${header}\n${c}`);
      continue;
    }
    const items = fields[key] ?? [];
    if (items.length > 0) sections.push(`${header}\n${items.map((x) => `- ${x}`).join("\n")}`);
  }
  return sections.join("\n\n");
}

/**
 * The fields of a text in the layout, or null when it is not: its first non-blank
 * line is a header, each header comes at most once and in the layout's order, and
 * every non-blank line under a header other than `Conclusion:` begins `- `.
 */
export function parseNote(text: string): ResearchNoteFields | null {
  const lines = text.split(/\r?\n/);
  const out: ResearchNoteFields = {};
  let at = -1;
  let conclusion: string[] | undefined;
  for (const line of lines) {
    const h = HEADER_AT.get(line.trimEnd());
    if (h !== undefined) {
      if (h <= at) return null;
      at = h;
      if (HEADERS[h][0] === "conclusion") conclusion = [];
      continue;
    }
    if (at < 0) {
      if (line.trim() === "") continue;
      return null;
    }
    const key = HEADERS[at][0];
    if (key === "conclusion") {
      conclusion!.push(line);
      continue;
    }
    if (line.trim() === "") continue;
    if (!line.startsWith("- ")) return null;
    const item = line.slice(2).trim();
    if (item) (out[key] ??= []).push(item);
  }
  if (at < 0) return null;
  const c = conclusion?.join("\n").trim();
  if (c) out.conclusion = c;
  return out;
}

/** A note as the model reads it: its fields when its text is in the layout, else its text. */
export function noteOf(id: string, title: string, text: string): UserTreeNote {
  const fields = parseNote(text);
  return fields ? { id, title, ...fields } : { id, title, text };
}

/** A note as FamilySearch stores it: its id, its title (`subject`) and its text. */
export interface StoredNote {
  id: string;
  title: string;
  text: string;
}

/** The notes on one person as stored: `GET .../persons/{pid}/notes` (a person read carries none). */
export async function readStoredNotes(principal: Principal, pid: string, deadline: number): Promise<StoredNote[]> {
  const res = await treeGet(principal, `/platform/tree/persons/${encodeURIComponent(pid)}/notes`, GX_MEDIA, deadline);
  if (res.status === 204) return [];
  if (!res.ok) throw new Error(`FamilySearch answered ${res.status} ${res.statusText} reading the notes on ${pid}.`);
  const body = (await res.json()) as { persons?: Array<{ notes?: Array<{ id?: string; subject?: string; text?: string }> }> };
  return (body.persons?.[0]?.notes ?? [])
    .filter((n) => typeof n.id === "string")
    .map((n) => ({ id: n.id!, title: n.subject ?? "", text: n.text ?? "" }));
}

/** The notes on one person, each as the model reads it (`noteOf`). */
export async function readNotes(principal: Principal, pid: string, deadline: number): Promise<UserTreeNote[]> {
  return (await readStoredNotes(principal, pid, deadline)).map((n) => noteOf(n.id, n.title, n.text));
}

/** A note listed by title: its id, its title and its stored text's length (`characters`). */
export function noteByTitle(n: StoredNote): UserTreeNote {
  return { id: n.id, title: n.title, characters: characters(n.text) };
}
