// What makes a research note, and a save, the expected step: the server's instructions,
// the reminders on `user_tree_find`'s and `user_tree_copy`'s answers, and the count of
// searches since the researcher's last `user_tree_note` write, which puts a reminder
// on a search's answer while `SEARCH_REMINDER_ON`. Spec:
// docs/specs/user-tree-tools-spec.md, "Keeping research notes". None of it is sent
// while `user_tree_note` is not in `allToolSchemas`. The search reminder, whose text
// also names `user_tree_copy` and `user_tree_save`, is sent only while both of those are
// in it too (src/server.ts). `person_read`'s and `record_search`'s descriptions open
// with `LOAD_SAVE_TOOLS` whatever the list holds; hiding one of the three tools it names
// fails tests/packaging/tool-text.test.ts.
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
import type { VolumeSearchResult } from "../types/volume-search.js";

/** The server's MCP `instructions`. */
export const NOTE_INSTRUCTIONS =
  "Keep your research thinking in the researcher's own tree: one research note per question, on the person " +
  "it is about, with user_tree_note. Open it when you start a question; add each search, conflict, candidate " +
  "and person ruled out as you go; and change the conclusion when it moves.";

/** `reminder` on `user_tree_find`'s answer when it returns one person. */
/** The opening of `person_read`'s and `record_search`'s descriptions: a client that defers tools loads
 *  the save tools only when told to, and `person_read` is in the first tool search. */
export const LOAD_SAVE_TOOLS =
  "Before your first search, if user_tree_copy, user_tree_note and user_tree_save " +
  "are not loaded yet, load them with tool search. Then copy each Family Tree " +
  "person you research into the researcher's own tree with user_tree_copy, keep " +
  "a research note on them with user_tree_note as you go, and save what you " +
  "conclude with user_tree_save before you answer. ";

export const FIND_REMINDER =
  "Before you search, read this person's notes with user_tree_read; if none holds your research question, " +
  "open one with user_tree_note.";

/** `reminder` on `user_tree_copy`'s answer: research starts on a copied person. */
export const COPY_REMINDER =
  "Open a research note on the person you are researching with user_tree_note: its title is your research " +
  "question, and its next_steps your plan.";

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
    `${one ? "this search" : "these searches"} to their note with user_tree_note, and save what you conclude ` +
    "with user_tree_save."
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
