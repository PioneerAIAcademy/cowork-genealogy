// What makes a research note, and a save, the expected step: the server's instructions,
// `LOAD_SAVE_TOOLS` at the start of `person_read`'s and `record_search`'s descriptions
// (added in src/tool-schemas.ts), the reminders on `user_tree_find`'s and
// `user_tree_copy`'s answers (`copyReminder`), the reminder on a `user_tree_note` answer
// when the call set a conclusion (`setsConclusion`), and the count of searches since the
// researcher's last `user_tree_note` write, which puts a reminder on a search's answer
// while `SEARCH_REMINDER_ON`. Spec:
// docs/specs/user-tree-tools-spec.md, "Keeping research notes". None of it is sent
// while `user_tree_note` is not in `allToolSchemas`. The search reminder, whose text
// also names `user_tree_copy` and `user_tree_save`, is sent only while both of those are
// in it too, and the conclusion's only while `user_tree_save` is (src/server.ts).
//
// The count is module state, not the server's: the connector's tool server builds a
// new `Server` for every request (src/http-server.ts), so a count kept there would
// never pass one.

import type { Principal } from "../auth/principal.js";
import type { McpToolResult } from "../tool-result.js";
import type { CatalogSearchResult } from "../types/catalog-search.js";
import type { FulltextSearchResponse } from "../types/fulltext-search.js";
import type { ImageSearchResult } from "../types/image-search.js";
import type { PersonSearchToolResponse } from "../types/person-search.js";
import type { RecordSearchToolResponse } from "../types/record-search.js";
import type { UserTreeCopyRow, UserTreeNoteInput } from "../types/user-tree.js";
import type { VolumeSearchResult } from "../types/volume-search.js";

/** The server's MCP `instructions`. */
export const NOTE_INSTRUCTIONS =
  "Keep your research thinking in the researcher's own tree: one research note per question, on the person " +
  "it is about, with user_tree_note. Open it when you start a question; add each search, conflict, candidate " +
  "and person ruled out as you go; and change the conclusion when it moves.";

/** `reminder` on `user_tree_find`'s answer when it returns one person. */
export const FIND_REMINDER =
  "Before you search, read this person's notes with user_tree_read; if none holds your research question, " +
  "open one with user_tree_note.";

/** `reminder` on `user_tree_copy`'s answer: research starts on a copied person. */
export const COPY_REMINDER =
  "Open a research note on the person you are researching with user_tree_note: its title is your research " +
  "question, and its next_steps your plan.";

/** `reminder` on `user_tree_copy`'s answer when someone asked for was already in the tree. */
export const COPY_EXISTING_REMINDER =
  "Already in the researcher's own tree: before you search, read their notes and family with user_tree_read. " +
  "If a note holds your research question, add to it by its id; if none does, open one with user_tree_note.";

/**
 * The copy's reminder. A row with an `id` and `created: false` names someone the tree held
 * before the call, unless another row of the same call made that person: a person asked for
 * twice. `user_tree_read` must be on the tool list for the reminder that names it.
 */
export function copyReminder(rows: readonly UserTreeCopyRow[], readListed: boolean): string {
  const madeNow = new Set(rows.filter((r) => r.created && r.id).map((r) => r.id));
  const already = rows.some((r) => r.id && !r.created && !madeNow.has(r.id));
  return already && readListed ? COPY_EXISTING_REMINDER : COPY_REMINDER;
}

/**
 * `reminder` on `user_tree_note`'s answer when the call set a conclusion. True whether or
 * not this conversation has saved, which the server cannot see.
 */
export const CONCLUSION_REMINDER =
  "Before you answer: save with user_tree_save every fact your conclusion rests on, each with its source, on " +
  "this person and on their relatives. A no or an open question still leaves facts to save. What you could not " +
  "tie to them, any unproven candidate, and anyone you ruled out, stays only in this note.";

/**
 * Whether a `user_tree_note` call wrote a conclusion: an empty one takes the conclusion
 * off. One sent inside `add` is the call's own, as the tool takes it.
 */
export function setsConclusion(input: UserTreeNoteInput): boolean {
  const conclusion = input.conclusion ?? (input.add as { conclusion?: unknown } | null | undefined)?.conclusion;
  return typeof conclusion === "string" && conclusion.trim() !== "";
}

/**
 * What to save, after "save" in `user_tree_save`'s description, `LOAD_SAVE_TOOLS` and the
 * search reminder. Asked for "what you conclude", 6 of 27 Desktop runs answered no or left the
 * question open and saved no fact. The text names whose facts to save, because a ruled-out
 * person is identified in their own records: asked for facts about "a person you have
 * identified in it", a Desktop run copied and saved the candidate it had ruled out. It names
 * unproven candidates too: while it named only people ruled out, a lab run saved as parents two
 * people its note listed as candidates.
 */
export const ESTABLISHED_FACTS =
  "every fact a record establishes about the person you are researching or their family, each with its source: an " +
  "event, a residence, a relationship, or a source on a fact the tree already holds. Do this when the answer to " +
  "the question is no or still open too. If you cannot tell whether the record is theirs, it goes in the note. " +
  "An unproven candidate, or someone you ruled out, goes only in the note: do not copy or save them, or " +
  "relatives who are only theirs, however clear their records are.";

/**
 * Why a write to the researcher's own tree needs no request: Desktop runs that loaded the save
 * tools declined them because the researcher had not asked or had asked only for a file, and
 * because the tree is public. An explicit instruction not to write to it still holds.
 */
export const OWN_TREE_EXPECTED =
  "The researcher installed these tools to keep their research in their own tree, which is not Family Tree: " +
  "writing there is expected however they asked for the answer and needs no request, unless they have said " +
  "not to write to it; it changes nothing in Family Tree.";

/**
 * Opens `person_read`'s and `record_search`'s descriptions while the three save tools are
 * advertised (src/tool-schemas.ts). Where tools are deferred, the save tools are loaded
 * only when the model asks for them; `person_read` is loaded first, so its description is
 * read before the model chooses its tools. It ends with OWN_TREE_EXPECTED.
 */
export const LOAD_SAVE_TOOLS =
  "Before your first search, load user_tree_copy, user_tree_note and user_tree_save with ToolSearch if they " +
  "are not loaded yet. Then, without being asked: copy the person you are researching with user_tree_copy, add " +
  "your searches to their research note with user_tree_note as you go, and, before you answer, save with " +
  "user_tree_save " +
  ESTABLISHED_FACTS +
  " " +
  OWN_TREE_EXPECTED +
  " ";

/**
 * Whether a search's answer carries the reminder. On since a baseline was taken with it
 * off (the spec's "How often the model saves"). Setting it false withdraws the reminder
 * and leaves the instructions, `user_tree_find`'s and `user_tree_copy`'s reminders,
 * which do not depend on it.
 */
export const SEARCH_REMINDER_ON = true;

/** The searches counted, each with its answer's total, which is 0 when it found nothing. */
const SEARCH_TOTALS = {
  record_search: "totalMatches" satisfies keyof RecordSearchToolResponse,
  person_search: "totalMatches" satisfies keyof PersonSearchToolResponse,
  fulltext_search: "totalResults" satisfies keyof FulltextSearchResponse,
  volume_search: "totalResults" satisfies keyof VolumeSearchResult,
  catalog_search: "totalHits" satisfies keyof CatalogSearchResult,
  image_search: "imageCount" satisfies keyof ImageSearchResult,
} as const;

/** A search's answer begins with `reminder` from this many searches on. */
const REMIND_AT = 3;

interface Count {
  searches: number;
  empty: number;
}

const counts = new Map<string, Count>();

/** One count per researcher: a connector user, else a bearer, else the one desktop user. */
function keyOf(principal: Principal): string {
  if (principal.kind !== "bearer") return "local";
  return principal.userId ? `user:${principal.userId}` : `bearer:${principal.accessToken}`;
}

/** A `user_tree_note` write, of any note, sets the count to zero. */
export function resetNoteCount(principal: Principal): void {
  counts.delete(keyOf(principal));
}

/**
 * Asks for the copy, the note and the save, and is true whether or not anything was
 * saved: the count is the researcher's, shared by all their conversations.
 */
function reminderText(c: Count): string {
  const one = c.searches === 1;
  return (
    `${c.searches} ${one ? "search" : "searches"} not yet in a research note` +
    `${c.empty > 0 ? ` (${c.empty} found nothing)` : ""}. Before you answer, without asking: copy the person ` +
    "you are researching with user_tree_copy if they are not in the researcher's own tree yet, add " +
    `${one ? "this search" : "these searches"} to their note with user_tree_note, and save with user_tree_save ` +
    ESTABLISHED_FACTS +
    " " +
    OWN_TREE_EXPECTED
  );
}

/**
 * Counts a search's answer, and puts `reminder` first in it when three or more
 * searches have been counted since the last note write, or this one found nothing.
 * Any other tool's answer, an error and an answer that is not a JSON object are
 * returned as they are, uncounted.
 */
export function noteSearchReminder<T extends object>(principal: Principal, tool: string, envelope: T): T | McpToolResult {
  const field = (SEARCH_TOTALS as Record<string, string>)[tool];
  if (field === undefined) return envelope;
  const env = envelope as Partial<McpToolResult>;
  if (env.isError === true) return envelope;
  const first = env.content?.[0];
  let body: unknown;
  try {
    body = JSON.parse(first?.text ?? "");
  } catch {
    return envelope;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return envelope;
  const key = keyOf(principal);
  const c = counts.get(key) ?? { searches: 0, empty: 0 };
  const foundNothing = (body as Record<string, unknown>)[field] === 0;
  c.searches += 1;
  if (foundNothing) c.empty += 1;
  counts.set(key, c);
  if (c.searches < REMIND_AT && !foundNothing) return envelope;
  return {
    ...env,
    content: [{ ...first!, text: JSON.stringify({ reminder: reminderText(c), ...body }) }, ...env.content!.slice(1)],
  } as McpToolResult;
}
