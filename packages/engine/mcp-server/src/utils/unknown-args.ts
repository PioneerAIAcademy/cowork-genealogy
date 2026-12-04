// The one guard on argument NAMES (issue #3736). Before it, nothing checked
// arguments against a tool's `inputSchema`, so a key that is not a parameter was
// dropped and the tool ran as if it had never been sent: `record_search` with
// `marriageYear` ran with no year filter, and with `collection` / `country` it
// searched every collection worldwide. `server.ts` calls `rejectUnknownArgs` once,
// before any tool arm runs. Top-level keys only; types and nested objects are
// still each handler's job.

import { allToolSchemas } from "../tool-schemas.js";
import { RECORD_TYPE_GROUP_NAMES } from "./record-type-groups.js";
import { levenshteinDistance } from "./string-similarity.js";

const NEAREST = 3;
/** A longer key is echoed cut short and gets no suggestions: the edit-distance
 *  pass costs its length times every parameter's, on the shared event loop. */
const MAX_KEY_CHARS = 64;
/** Unknown keys named one by one; the rest are counted. */
const MAX_NAMED_KEYS = 10;

/** `key` as a refusal echoes it: whole, or its first MAX_KEY_CHARS characters
 *  and an ellipsis, never splitting a surrogate pair. */
function shownKey(key: string): string {
  if (key.length <= MAX_KEY_CHARS) return key;
  let cut = key.slice(0, MAX_KEY_CHARS);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

type Schema = { name: string; inputSchema?: { properties?: Record<string, any> } };
const SCHEMAS = allToolSchemas as ReadonlyArray<Schema>;

const PARAMETERS: ReadonlyMap<string, readonly string[]> = new Map(
  SCHEMAS.map((t) => [t.name, Object.keys(t.inputSchema?.properties ?? {})]),
);

/** Keys a handler reads that its schema deliberately does not advertise. Every
 *  entry needs a reason; a key that is not read belongs on the schema or is
 *  refused. */
export const ACCEPTED_ALIASES: Readonly<Record<string, readonly string[]>> = {
  // `foldImageArkInput` (fs-image-fetch.ts) reads it as `ark`: record_read hands
  // page images out under this name, and callers carry it forward.
  image_read: ["imageArk"],
  image_transcribe: ["imageArk"],
  // search-external-sites' delegation carries `userPresent`, and Haiku passes it
  // on to the link tool. `buildExternalSearchUrlTool` reads "no" as an unattended
  // run (no in-flight entry); refusing it cost a retry and a partial.
  build_external_search_url: ["userPresent"],
};

/** A tool's own wording for some of its unknown keys: the message, and the keys
 *  it covers. Keys it leaves out get the generic line. */
type Hint = (
  unknown: ReadonlyArray<[string, unknown]>,
  args: Readonly<Record<string, unknown>>,
) => { message: string; covers: string[] } | null;

const groupsLine = () => `Valid groups: ${RECORD_TYPE_GROUP_NAMES.join(", ")}.`;

const firstOf = (unknown: ReadonlyArray<[string, unknown]>, keys: readonly string[]) =>
  unknown.find(([k]) => keys.includes(k))?.[0];

/** The names reached for when a record-type filter is wanted. */
const RECORD_TYPE_ALIASES = ["recordType", "record_type", "recordTypes", "recordTypeGroup", "recordTypeGroups"];

/** `a`, `a and b`, `a, b and c`. */
function listOf(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const HINTS: Readonly<Record<string, Hint>> = {
  // A key whose name reads as a place in the film was meant to pick one item;
  // one naming the group is a misspelled `imageGroupNumber`, the generic line's.
  image_search: (unknown) => {
    const key = unknown.find(([k]) => /item|image|page|frame/i.test(k) && !/group/i.test(k))?.[0];
    if (key === undefined) return null;
    return {
      message:
        `image_search has no parameter \`${shownKey(key)}\`; to address one item use \`item\` / \`itemImage\`, ` +
        "or drop it to get the whole group's image ranges.",
      covers: [key],
    };
  },
  // `record_search` and `fulltext_search` take a singular `recordType`, so that
  // is the name reached for here; `record_type` is research.json's spelling.
  volume_search: (unknown) => {
    const alias = firstOf(unknown, ["recordType", "record_type", "recordTypes"]);
    if (alias === undefined) return null;
    return {
      message: `volume_search filters by recordTypeGroups (an array of group names), not ${alias}. ${groupsLine()}`,
      covers: [alias],
    };
  },
  collections_search: (unknown) => {
    const alias = firstOf(unknown, RECORD_TYPE_ALIASES);
    if (alias === undefined) return null;
    return {
      message:
        `collections_search has no record-type filter: it lists the place's collections ` +
        `by place and years only, so ${alias} cannot narrow it. To filter by record type, use volume_search's ` +
        `recordTypeGroups (an array of group names). ${groupsLine()}`,
      covers: [alias],
    };
  },
  // Both agents that call it search by place only, so the hint does not offer
  // `subject` or `keywords` as a record-type filter.
  // Every alias sent is covered: a second one left to the generic line would be
  // offered `keywords`.
  catalog_search: (unknown) => {
    const aliases = unknown.map(([k]) => k).filter((k) => RECORD_TYPE_ALIASES.includes(k));
    if (aliases.length === 0) return null;
    return {
      message:
        `catalog_search has no record-type filter, so drop ${listOf(aliases)} and search by place. To list ` +
        `record volumes by type, use volume_search's recordTypeGroups (an array of group names). ${groupsLine()}`,
      covers: aliases,
    };
  },
};

/** The `NEAREST` parameters closest to `key` by edit distance, case folded;
 *  ties keep the schema's order. */
export function nearestParameters(key: string, parameters: readonly string[]): string[] {
  const k = key.toLowerCase();
  return parameters
    .map((p, i) => ({ p, i, d: levenshteinDistance(k, p.toLowerCase()) }))
    .sort((a, b) => a.d - b.d || a.i - b.i)
    .slice(0, NEAREST)
    .map((x) => x.p);
}

/** The refusal for `args` keys that are not parameters of `toolName`, or null
 *  when every key is one (or the tool is not advertised, which the dispatcher
 *  reports itself). */
export function rejectUnknownArgs(toolName: string, args: unknown): string | null {
  const parameters = PARAMETERS.get(toolName);
  if (parameters === undefined) return null;
  if (args === null || typeof args !== "object" || Array.isArray(args)) return null;
  const accepted = ACCEPTED_ALIASES[toolName] ?? [];
  const unknown = Object.entries(args as Record<string, unknown>).filter(
    ([k]) => !parameters.includes(k) && !accepted.includes(k),
  );
  if (unknown.length === 0) return null;

  const lines: string[] = [];
  const hint = HINTS[toolName]?.(unknown, args as Record<string, unknown>) ?? null;
  if (hint) lines.push(hint.message);
  const rest = unknown.map(([k]) => k).filter((k) => !hint?.covers.includes(k));
  for (const key of rest.slice(0, MAX_NAMED_KEYS)) {
    const shown = shownKey(key);
    if (parameters.length === 0) {
      lines.push(`${toolName} takes no parameters; drop \`${shown}\`.`);
    } else if (shown !== key) {
      lines.push(`${toolName} has no parameter \`${shown}\` (${key.length} characters).`);
    } else {
      const nearest = nearestParameters(key, parameters).map((p) => `\`${p}\``).join(", ");
      lines.push(`${toolName} has no parameter \`${key}\`; the nearest are ${nearest}.`);
    }
  }
  const more = rest.length - MAX_NAMED_KEYS;
  if (more > 0) lines.push(more === 1 ? "1 more key is not a parameter either." : `${more} more keys are not parameters either.`);
  lines.push("Nothing was run: an argument the tool does not take would have been ignored, not applied.");
  return lines.join(" ");
}
