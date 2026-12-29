/**
 * A round trip of user_tree_save, user_tree_note, user_tree_copy and user_tree_merge
 * on a live AI Research tree, through the tools' own find-or-create path
 * (docs/specs/user-tree-tools-spec.md, "Verification").
 *
 * Usage:
 *   npx tsx dev/try-user-tree.ts [--link <Family Tree person id>] [--hold <seconds>] [--copy <Family Tree person id>]
 *
 * --hold waits that long after the changes are saved and before anything is
 * removed, so the linked Family Tree person's Latest Changes, and the research
 * note on the person page, can be read on the website while they still exist.
 *
 * 1. Saves a family of 5 invented, deceased people with names, facts (a place, a
 *    custom `Will`, a `Birth (alternate)`, a Death with a value) and sources (a
 *    `key` source, the family Bible, and a record cited by its ARK on two people),
 *    and their relationships: the couple a + b (a Marriage, and an Engagement with
 *    the Bible as its source), a and b parents of c (a's link sourced from the
 *    Bible, b's from the record), a step-father and b adoptive mother of e; timed:
 *    "At most 5" rests on it, and over 35 s fails the run.
 * 2. Reads them back with user_tree_read and compares names, fact types, dates,
 *    places and each fact's and name's sources with what was sent; the record
 *    reads under its ARK on both people, from one description.
 * 3. Saves changes to 2 people, timed: the Birth replaced (remove + add, sent under
 *    the removed Birth's id with no DELETE, its old source untied), the preferred
 *    name moved in one update with no DELETE (its source still on the name it was
 *    on), a fact removed, a source added to a fact and the record untied from it, a
 *    gender changed, a Birth turned into `Birth (alternate)` by id beside a new
 *    Birth (the type change sent first), the undated Death given a date, and with
 *    --link a `family_tree_id`. Reads them back and compares again.
 * 4. A new Death for a person who has one is refused with nothing sent; the Death
 *    turned into `Death (alternate)` by id beside a new Death with a value and the
 *    record as its source is sent type change first, the old Death's source re-tied
 *    by id; a later change to the new Death's date keeps its value. The record is
 *    then removed from one person by its ARK.
 * 4b. Relationships: reads them back (the Engagement a couple fact with its
 *    source, not on the couple; each link's source on that link alone; the
 *    subtypes). Removes a as c's parent and adds d, a man, in one save: one record,
 *    b + d, with none of a's sources on d's link. Changes e's links: b to Foster, a
 *    to Biological (read back with no subtype). Takes the record off b's link to c.
 * 5. With user_tree_note: opens a research note on one person (a title, a
 *    conclusion, two searches, a next step), then adds a candidate and a search,
 *    removes a search and replaces the conclusion; reads it back with
 *    user_tree_read and compares every field, and the stored text's length with
 *    `characters`. Sends two calls with that note's title in another case and no
 *    `id`, and checks both went to it and the person still has one note of that
 *    title, under its stored title. Opens a second note and deletes it.
 * 5b. With --copy: reads that Family Tree person, then copies them with their
 *    parents and spouses (at most 5 people) with user_tree_copy, timed: the copy's
 *    time, printed on a COPY TIME line, is the one in the spec's "Writes that fail"
 *    (RESULTS). Reads them back with user_tree_read by their Family Tree ids and checks
 *    each one's `family_tree_id`, each parent's link to the person, and that each
 *    copied couple carries the facts (type and date) Family Tree's own couple record
 *    holds, saying so when no spouse was copied; copies them again and checks nobody
 *    is created; checks Family Tree is selected afterwards. Only the
 *    people the copy created are removed at the end.
 * 5c. Merges two invented people with user_tree_merge: the duplicate has a Birth
 *    that disagrees and a Burial the survivor lacks. Prints one raw entry of the
 *    merge analysis' `duplicateResources` and of its `conflictingResources` (their
 *    shape is in RESULTS), then checks the merge was saved, the survivor gained
 *    the Burial, the duplicate left the tree's person list, and `notCarried` names
 *    the Birth that disagreed.
 * 6. Removes every relationship it made with `removeRelationshipIds`, every
 *    person it created with user_tree_save's `removePersonIds` (and checks each
 *    removed person left the tree's person list or reads 404 or 410 by id, the rule
 *    a copy applies to a listed person its bulk read leaves out; for one still
 *    listed it prints what the bulk read answers, which nobody has measured), then
 *    every source description it made (deleting a person leaves them), and deletes
 *    the group and tree only when this run created them.
 *
 * It WRITES to the signed-in researcher's own FamilySearch account. When the
 * account has no AI Research tree, the first save makes one and un-hides it: it is
 * public while the run lasts, and the run deletes it at the end. --link writes a
 * link on the user-tree person only, and reads the linked Family Tree person's
 * change history before and after: the link adds no entry there (RESULTS).
 *
 * Every request is logged with its status and time, which is how rate limiting is
 * measured: the summary counts 429s, 503s and Retry-After headers. The session's
 * current tree is read before and after; Family Tree must be selected at the end.
 *
 * RESULTS — production, 2026-12-10, a user's own sign-in on an account with no
 * AI Research tree; each run made the tree and deleted it. Two runs, no --link.
 * - Save of 5 new people (13 facts, 2 notes, the tree made and un-hidden): 12.4 s
 *   and 9.3 s, 36 requests, 10 writes. A save changing 2 people: 4.5 s and 6.2 s.
 * - 108 and 112 requests: no 429, no 503, no Retry-After. Median write 301 and
 *   285 ms, median read 244 and 234 ms.
 * - A person created `living: false` with no Death fact reads with an undated
 *   Death fact, with an id. A later Death sent with no id takes its place and id.
 * - `{gender: {type}}` with no id on an update changed the gender.
 * - A name sent with no id on an update was added as an alternate.
 * - The session's current tree read GLOBAL before, between and after every save.
 * - A third run with `--link KWZZ-999 --hold 60` (a deceased Family Tree person):
 *   the link saved, and KWZZ-999's change history (`.../changes`, the list the
 *   website's Latest Changes shows) gained no entry right after, after the hold,
 *   or after the people were removed. Read through the API, not on the website.
 * - Sources (issue #5188, PR 1), production, 2026-12-14, a user's own sign-in, on
 *   the head after PR #5374 (notes through user_tree_note): every check passed.
 *   Save 1 (5 new people; a key source with a citation, a title-only key source,
 *   and a record source on facts and a name): 12932 ms, 30 requests (15 writes).
 *   The title-only description saved and read back on c's Christening. The record
 *   cited on a and b is one description and reads under its ARK on both. Save 2
 *   (5721 ms, 15 requests, 11 writes) moved the preferred name with the bible
 *   staying on "Ezra James", untied the replaced Birth's source, and swapped the
 *   Occupation's record for the bible, the record staying on a untied. Save 4: the
 *   bible's reference read [Name, conclusionId <Death (alternate)>, conclusionId
 *   <Occupation>], with no Death type tag: 1990 ms, 6 requests (4 writes). Save 6
 *   removed the record from b by its ARK with one source-reference DELETE: 1047 ms,
 *   3 requests. The whole run: 147 requests (46 writes), no 429 or 503, median
 *   write 302 ms, median read 260 ms. Each description the run made answered its
 *   DELETE 204.
 *
 * RESULTS — production, 2026-12-12, a user's own sign-in on an account with no AI
 * Research tree; the run made the tree and deleted it. No --link, no --hold.
 * Every check passed.
 * - user_tree_note opened a note in 0.85 s (3 requests, 1 write) and changed it
 *   (two items added, one removed, the conclusion replaced) in 1.24 s (4
 *   requests, 1 write).
 * - The stored text came back exactly as sent: the conclusion's line break, the
 *   blank lines between fields and the `- ` lines kept, 337 characters against
 *   the 337 `characters` the tool counted. user_tree_read gave it back as its
 *   fields. A note's delete answered 2xx and the note was gone from the read.
 * - 113 requests: no 429, no 503, no Retry-After. Median write 310 ms, median
 *   read 268 ms.
 * - A second run the same day with `--hold 600`, every check passed: the note on
 *   the website's person page showed each header and each `- ` line on a line
 *   of its own, the `- ` as written, a blank line between fields. The website
 *   keeps its own current tree: the person page opened at the plain link said
 *   "Person Not Found" while the website was on Family Tree, and opened in the
 *   AI Research tree at the link the hold prints, which adds `?treeId=`.
 *
 * RESULTS — relationships (issue #5188, PR 2), production, 2026-12-14, a user's own
 * sign-in on an account with no AI Research tree: every check passed (123).
 * Save 1, a family of 5 with a couple (Marriage, and an Engagement note whose
 * Sources: line names the bible), c's record holding a and b with the bible on a's
 * link and the record on b's, and e's record with Step and Adoptive markers:
 * 13627 ms, 40 requests (22 writes). Save 7 removed a as c's parent and added d,
 * who filled a's slot with none of a's sources: 2262 ms, 8 requests (3 writes).
 * Save 8 changed b's marker to Foster and sent a's as BiologicalParent by its id,
 * which reads as no subtype. Save 9 took the record off b's link. The whole run:
 * 270 requests (61 writes), no 429 or 503, median write 301 ms, median read 251 ms.
 * An earlier run the same day sent gender Unknown to b, then a wife and a mother:
 * FamilySearch answered 400 and the save put it in `refused`; gender moved to e.
 *
 * RESULTS — copy and merge (issue #5176), production, 2026-12-15, a user's own
 * sign-in on an account with no AI Research tree, `--copy KWZZ-999` (deceased, with
 * both parents and a spouse): every check passed (143).
 * - COPY TIME: 11333 ms for 4 people (the person, both parents, the spouse), 41
 *   requests (13 writes), 4 created. The couple carried Family Tree's one Marriage;
 *   a second copy created nobody; the current tree read GLOBAL before and after.
 * - MERGE ANALYSIS ENTRY SHAPE: a `duplicateResources` entry is
 *   `{"resource": ".../persons/<duplicate>/conclusions/<fact id>"}`; a
 *   `conflictingResources` entry is `{"duplicateResource": {"resource": …},
 *   "survivorResource": {"resource": …}}`. Both are shapes `notCarried` reads, and it
 *   named the Birth that disagreed. The merge: 1287 ms, 5 requests (1 write).
 * - REMOVED PEOPLE STILL ON THE TREE'S PERSON LIST: none of the 10 removed (0 listed,
 *   1 page), so no bulk read of a listed removed person was answered to measure.
 * The whole run: 427 requests (89 writes), no 429 or 503, median write 299 ms,
 * median read 250 ms.
 */
import { LOCAL } from "../src/auth/principal.js";
import { fsFetch } from "../src/utils/fs-fetch.js";
import { getSessionTree, withSessionTree } from "../src/utils/session-tree.js";
import { findResearchGroup, USER_TREE_BUDGET_MS } from "../src/utils/user-tree.js";
import { userTreeSaveTool } from "../src/tools/user-tree-save.js";
import { userTreeReadTool } from "../src/tools/user-tree-read.js";
import { userTreeNoteTool } from "../src/tools/user-tree-note.js";
import { userTreeCopyTool } from "../src/tools/user-tree-copy.js";
import { userTreeMergeTool } from "../src/tools/user-tree-merge.js";
import { readPerson } from "../src/tools/person-read.js";
import type { UserTreeNoteResult, UserTreePerson, UserTreeSaveResult } from "../src/types/user-tree.js";

const FS_API = "https://api.familysearch.org";
const args = process.argv.slice(2);
const linkAt = args.indexOf("--link");
const LINK = linkAt >= 0 ? args[linkAt + 1]?.toUpperCase() : undefined;
if (linkAt >= 0 && !LINK) throw new Error("--link needs a Family Tree person id");
const holdAt = args.indexOf("--hold");
const HOLD_S = holdAt >= 0 ? Number(args[holdAt + 1]) : 0;
if (holdAt >= 0 && !(Number.isFinite(HOLD_S) && HOLD_S > 0)) throw new Error("--hold needs a number of seconds above 0");
const copyAt = args.indexOf("--copy");
const COPY = copyAt >= 0 ? args[copyAt + 1]?.toUpperCase() : undefined;
if (copyAt >= 0 && !COPY) throw new Error("--copy needs a Family Tree person id");

// ─── Every request, logged ──────────────────────────────────────────────────

interface Logged {
  method: string;
  path: string;
  status: number | "error";
  ms: number;
  retryAfter?: string;
  /** For a POST: each fact sent, as `<id or new>:<type>`. */
  facts?: string[];
}
const log: Logged[] = [];
function factsSent(body: unknown): string[] | undefined {
  if (typeof body !== "string") return undefined;
  try {
    const facts = JSON.parse(body)?.persons?.[0]?.facts;
    return Array.isArray(facts) ? facts.map((f: { id?: string; type?: string }) => `${f.id ?? "new"}:${f.type}`) : undefined;
  } catch {
    return undefined;
  }
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = init?.method ?? "GET";
  const started = performance.now();
  try {
    const res = await realFetch(input, init);
    const retryAfter = res.headers.get("retry-after") ?? undefined;
    const facts = method === "POST" ? factsSent(init?.body) : undefined;
    log.push({ method, path: new URL(url).pathname + new URL(url).search, status: res.status, ms: Math.round(performance.now() - started), ...(retryAfter ? { retryAfter } : {}), ...(facts ? { facts } : {}) });
    return res;
  } catch (e) {
    log.push({ method, path: new URL(url).pathname, status: "error", ms: Math.round(performance.now() - started) });
    throw e;
  }
};

const show = (title: string, v: unknown): void => console.log(`\n== ${title}\n${JSON.stringify(v, null, 2)}`);
const problems: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) problems.push(what);
};

async function rawJson(path: string, accept = "application/x-gedcomx-v1+json"): Promise<any> {
  const res = await fsFetch(LOCAL, `${FS_API}${path}`, { headers: { Accept: accept } });
  const text = await res.text();
  return text ? JSON.parse(text) : { status: res.status };
}

/** The last timed call's wall time, in ms. */
let lastMs = 0;
async function timed<T>(label: string, f: () => Promise<T>): Promise<T> {
  const from = log.length;
  const started = performance.now();
  const out = await f();
  const ms = Math.round(performance.now() - started);
  lastMs = ms;
  const mine = log.slice(from);
  const writes = mine.filter((r) => r.method !== "GET");
  console.log(`\n== ${label}: ${ms} ms, ${mine.length} requests (${writes.length} writes), budget ${USER_TREE_BUDGET_MS} ms`);
  // A save reads only the people it names: never the session's current tree
  // (either service), the tree's person list, or a bulk read.
  const touched = mine.filter(
    (r) =>
      r.path.startsWith("/platform/trees/current") ||
      r.path.startsWith("/service/tree/tree-data/user/CURRENT/tree/session") ||
      /^\/platform\/trees\/[^/]+\/persons/.test(r.path) ||
      r.path.includes("pids="),
  );
  check(touched.length === 0, `${label}: no read or change of the current tree, the person list or a bulk read${touched.length ? ` (${touched.map((r) => `${r.method} ${r.path}`).join(", ")})` : ""}`);
  return out;
}

// ─── Before ─────────────────────────────────────────────────────────────────

const startedOn = { service: await getSessionTree(LOCAL), platform: await rawJson("/platform/trees/current", "application/json") };
console.log(`== current tree before: service ${startedOn.service}; platform ${JSON.stringify(startedOn.platform)}`);
const groupBefore = await findResearchGroup(LOCAL, Date.now() + 30_000);
console.log(`== AI Research group before: ${JSON.stringify(groupBefore)}`);

if (LINK) {
  // Read-only: the person must be a Family Tree person (a read naming no tree).
  const ft = await rawJson(`/platform/tree/persons/${LINK}`);
  const fp = ft.persons?.[0];
  if (!fp) throw new Error(`--link ${LINK}: FamilySearch has no such person (${JSON.stringify(ft).slice(0, 200)}). Nothing was written.`);
  if (fp.personInfo?.[0]?.treeId) throw new Error(`--link ${LINK} is in user tree ${fp.personInfo[0].treeId}, not Family Tree. Nothing was written.`);
  console.log(`== --link ${LINK}: Family Tree person ${fp.id} "${fp.display?.name}" ${fp.display?.lifespan ?? ""}${fp.id !== LINK ? ` (FamilySearch answered with ${fp.id}: ${LINK} was merged into it)` : ""}`);
}

/**
 * The linked Family Tree person's change history, the list the website's Latest
 * Changes shows. Prints the entries not seen at the first read: a link that shows
 * up there would be a change to a person a comparison tester checks.
 */
const seenChanges = new Set<string>();
let linkChangesRead = false;
async function linkChanges(when: string): Promise<number> {
  if (!LINK) return 0;
  const j = await rawJson(`/platform/tree/persons/${LINK}/changes?count=25`, "application/json");
  const fresh: string[] = [];
  for (const e of j.entries ?? []) {
    const key = `${e.id ?? ""}|${e.updated}|${e.title}`;
    if (seenChanges.has(key)) continue;
    seenChanges.add(key);
    if (linkChangesRead) fresh.push(`  ${new Date(e.updated).toISOString()} | ${e.title} | by ${e.contributors?.[0]?.name ?? "?"} | ${e.changeInfo?.[0]?.objectType ?? ""}`);
  }
  if (!linkChangesRead) {
    linkChangesRead = true;
    const top = (j.entries ?? [])[0];
    console.log(`== ${LINK}'s change history ${when}: ${(j.entries ?? []).length} read; newest ${top ? `${new Date(top.updated).toISOString()} "${top.title}"` : "none"}`);
  } else {
    console.log(`== ${LINK}'s change history ${when}: ${fresh.length} new entr${fresh.length === 1 ? "y" : "ies"}${fresh.length ? "\n" + fresh.join("\n") : ""}`);
  }
  return fresh.length;
}
await linkChanges("before any write");

const SURNAME = `Aitry${Math.random().toString(36).slice(2, 7)}`;
const keys = ["a", "b", "c", "d", "e"] as const;
/** The record the probes cited (dev/probe-user-tree.ts), cited here by its ARK. */
const RECORD = "ark:/61903/1:1:QVS9-DHDB";
const bible = [{ ref: "bible" }];
const record = [{ ref: RECORD }];
const first = {
  sources: [{ key: "bible", title: "Aitry family Bible", citation: "Aitry family Bible, births and deaths page, in the keeping of an invented cousin." }, { key: "letter", title: "Letter from Amos Aitry to his sister" }],
  persons: [
    {
      key: "a",
      gender: "Male",
      names: [{ given: "Ezra", surname: SURNAME }, { given: "Ezra James", surname: SURNAME, type: "AlsoKnownAs", sources: bible }],
      facts: [
        { type: "Birth", date: "3 February 1801", place: "Boston, Suffolk, Massachusetts, United States", sources: bible },
        { type: "Birth (alternate)", date: "1802" },
        { type: "Residence", date: "1850", place: "Ohio, United States" },
        { type: "Occupation", value: "Cooper", sources: record },
        { type: "Will", date: "12 March 1869", value: "Left the farm to his son" },
        { type: "Death", date: "about 1870", value: "Drowned in the harbour", sources: bible },
      ],
    },
    { key: "b", gender: "Female", names: [{ given: "Hannah", surname: SURNAME }], facts: [{ type: "Birth", date: "1805", place: "Salem, Essex, Massachusetts, United States", sources: record }] },
    { key: "c", gender: "Male", names: [{ given: "Amos", surname: SURNAME }], facts: [{ type: "Christening", date: "Mar qtr 1831", sources: [{ ref: "letter" }] }] },
    { key: "d", gender: "Male", names: [{ given: "Reuben", surname: SURNAME }], facts: [{ type: "Burial", date: "1899", place: "Ohio, United States" }] },
    { key: "e", gender: "Male", names: [{ given: "Levi", surname: SURNAME }], facts: [{ type: "Birth", date: "1835" }] },
  ],
  relationships: [
    { type: "Couple", person1: "a", person2: "b", facts: [{ type: "Marriage", date: "1828", place: "Boston, Suffolk, Massachusetts, United States" }, { type: "Engagement", date: "1827", sources: bible }] },
    { type: "ParentChild", parent: "a", child: "c", sources: bible },
    { type: "ParentChild", parent: "b", child: "c", sources: record },
    { type: "ParentChild", parent: "a", child: "e", subtype: "Step" },
    { type: "ParentChild", parent: "b", child: "e", subtype: "Adoptive" },
  ],
};

const created: string[] = [];
/** Every relationship this run made: removed by id before the people. */
const madeRelationships = new Set<string>();
/** Every source description this run made: deleted at the end, as a person's delete leaves them. */
const madeDescriptions = new Set<string>();
const refsOf = (x: { sources?: Array<{ ref: string }> } | undefined): string => JSON.stringify((x?.sources ?? []).map((s) => s.ref));
let exitCode = 0;
try {
  // ─── 1. Five people ─────────────────────────────────────────────────────
  const saved = await timed("save 1: a family of 5 new people and their relationships", () => userTreeSaveTool(first as never, LOCAL));
  show("save 1 answer", saved);
  for (const p of saved.persons) if (p.created) created.push(p.id);
  for (const r of saved.relationships ?? []) if (r.id) madeRelationships.add(r.id);
  check(lastMs <= 35_000, `save 1 took ${lastMs} ms, within 35 s (the 40 s budget less the 5 s answer reserve)`);
  check(saved.persons.length === 5 && created.length === 5, "5 people created");
  check((saved.relationships ?? []).length === 5, `save 1 answers 5 relationships (${JSON.stringify(saved.relationships)})`);
  check(!saved.refused && !saved.unconfirmed && !saved.notSent, "nothing refused, unconfirmed or not sent");
  check(groupBefore?.treeId ? !saved.treeCreated : !!saved.treeCreated, `treeCreated is ${groupBefore?.treeId ? "absent" : "present"}`);
  const bibleId = saved.sources?.find((x) => x.key === "bible")?.id;
  if (bibleId) madeDescriptions.add(bibleId);
  const letterId = saved.sources?.find((x) => x.key === "letter")?.id;
  if (letterId) madeDescriptions.add(letterId);
  check(!!letterId, `save 1 answers the title-only letter's id in \`sources\` (${JSON.stringify(saved.sources)})`);
  check(!!bibleId, `save 1 answers the bible's id in \`sources\` (${JSON.stringify(saved.sources)})`);

  // ─── 2. Read back ───────────────────────────────────────────────────────
  const byKey = new Map(saved.persons.map((p) => [p.key!, p.id]));
  const read1 = await userTreeReadTool({ personIds: created }, LOCAL);
  const readOf = (key: string): UserTreePerson => read1.persons.find((p) => p.id === byKey.get(key))!;
  for (const sent of first.persons) {
    const got = readOf(sent.key);
    check(!!got, `${sent.key}: read back`);
    if (!got) continue;
    check(JSON.stringify(got.names.map((n) => [n.given, n.surname])) === JSON.stringify(sent.names.map((n) => [n.given, n.surname])), `${sent.key}: names ${JSON.stringify(got.names.map((n) => `${n.given} ${n.surname}`))}`);
    // FamilySearch orders facts its own way, and gives a person created deceased
    // with no Death an undated one.
    const want = sent.facts.map((f) => f.type);
    if (!want.includes("Death")) want.push("Death");
    const gotTypes = (got.facts ?? []).map((f) => f.type);
    check(JSON.stringify([...gotTypes].sort()) === JSON.stringify([...want].sort()), `${sent.key}: fact types ${JSON.stringify(gotTypes)}`);
    for (const f of got.facts ?? []) console.log(`     ${f.type}: date ${JSON.stringify(f.date)} standard ${JSON.stringify(f.standard_date)}; place ${JSON.stringify(f.place)} standard ${JSON.stringify(f.standard_place)}; value ${JSON.stringify(f.value)}`);
    check(got.living !== true, `${sent.key}: deceased`);
    for (const f of sent.facts as Array<{ type: string; date?: string; value?: string }>) {
      if (!f.date) continue;
      check((got.facts ?? []).some((g) => g.type === f.type && g.date === f.date), `${sent.key}: ${f.type} date read back as written, ${JSON.stringify(f.date)}`);
    }
  }
  const aDeath = readOf("a").facts?.find((f) => f.type === "Death");
  check(aDeath?.value === "Drowned in the harbour", `a: the Death's value is read back (${JSON.stringify(aDeath)})`);

  // Each fact's and name's sources as sent: the record under its ARK, the key under its id.
  const ofType = (key: string, type: string) => readOf(key).facts?.find((f) => f.type === type);
  for (const [key, type, want] of [["a", "Birth", [bibleId]], ["a", "Occupation", [RECORD]], ["a", "Death", [bibleId]], ["a", "Residence", []], ["b", "Birth", [RECORD]], ["c", "Christening", [letterId]]] as const) {
    check(refsOf(ofType(key, type)) === JSON.stringify(want), `${key}: the ${type}'s sources ${refsOf(ofType(key, type))}`);
  }
  check(refsOf(readOf("a").names.find((n) => n.given === "Ezra James")) === JSON.stringify([bibleId]), `a: the alternate name's sources ${refsOf(readOf("a").names[1])}`);
  check(read1.sources.filter((x) => x.id === RECORD).length === 1, `the record is one source in the read (${JSON.stringify(read1.sources.map((x) => x.id))})`);
  const recordDescriptions = new Set<string>();
  for (const key of ["a", "b"]) {
    const raw = await rawJson(`/platform/tree/persons/${byKey.get(key)}?sourceDescriptions=true`);
    for (const d of raw.sourceDescriptions ?? []) {
      if (!String(d.id).startsWith("sd_")) madeDescriptions.add(d.id);
      if (String(d.about ?? "").endsWith(RECORD.slice("ark:/61903/".length))) recordDescriptions.add(d.id);
    }
  }
  check(recordDescriptions.size === 1, `one description for the record on a and b (${JSON.stringify([...recordDescriptions])})`);
  const current1 = await rawJson("/platform/trees/current", "application/json");
  check(current1?.trees?.[0]?.id === "GLOBAL", "Family Tree selected");

  // ─── 3. Changes ─────────────────────────────────────────────────────────
  const a = readOf("a");
  const b = readOf("b");
  const mainBirth = a.facts!.find((f) => f.type === "Birth")!;
  const residence = a.facts!.find((f) => f.type === "Residence")!;
  const altName = a.names[1];
  const occupation = a.facts!.find((f) => f.type === "Occupation")!;
  const bBirth = b.facts!.find((f) => f.type === "Birth")!;
  const change = {
    persons: [
      {
        id: a.id,
        remove: [mainBirth.id, residence.id],
        facts: [
          { type: "Birth", date: "5 May 1801", place: "Boston, Suffolk, Massachusetts, United States" },
          { id: occupation.id, sources: [{ ref: bibleId! }], removeSources: [RECORD] },
        ],
        names: [{ id: altName.id, preferred: true }],
      },
      {
        id: b.id,
        names: [{ given: "Anna", surname: SURNAME, type: "AlsoKnownAs" }],
        facts: [{ type: "Birth", date: "1806" }, { id: bBirth.id, type: "Birth (alternate)" }, { type: "Death", date: "1871", place: "Ohio, United States" }],
        ...(LINK ? { family_tree_id: LINK } : {}),
      },
      { id: readOf("e").id, gender: "Unknown" },
    ],
  };
  show("save 2 sends", change);
  const from2 = log.length;
  const saved2 = await timed("save 2: changes to 3 people", () => userTreeSaveTool(change as never, LOCAL));
  show("save 2 answer", saved2);
  const deletes2 = log.slice(from2).filter((r) => r.method === "DELETE").map((r) => r.path);
  console.log(`save 2 DELETEs: ${JSON.stringify(deletes2)}`);
  check(
    JSON.stringify(deletes2) === JSON.stringify([`/platform/tree/persons/${a.id}/conclusions/${residence.id}`]),
    "save 2's one DELETE is a's Residence: not the replaced Birth, and not a name",
  );
  const bFacts2 = log.slice(from2).filter((r) => r.method === "POST" && r.path === `/platform/tree/persons/${b.id}` && r.facts).map((r) => r.facts!.join(","));
  console.log(`save 2 facts sent for b, in order: ${JSON.stringify(bFacts2)}`);
  const retypeAt = bFacts2.findIndex((f) => f.startsWith(`${bBirth.id}:`));
  const newBirthAt = bFacts2.findIndex((f) => f === "new:http://gedcomx.org/Birth");
  check(retypeAt >= 0 && newBirthAt > retypeAt, "b: the Birth's type change was sent before the new Birth");
  check(!saved2.refused && !saved2.unconfirmed && !saved2.notSent, "nothing refused, unconfirmed or not sent");

  const read2 = await userTreeReadTool({ personIds: [a.id, b.id, readOf("e").id] }, LOCAL);
  show("read after save 2", read2.persons);
  const a2 = read2.persons.find((p) => p.id === a.id)!;
  const b2 = read2.persons.find((p) => p.id === b.id)!;
  const placesSaid = saved2.persons.flatMap((p) => (p.facts ?? []).filter((f) => f.standard_place).map((f) => [f.id, f.standard_place]));
  const placesRead = new Map(read2.persons.flatMap((p) => (p.facts ?? []).map((f) => [f.id, f.standard_place] as const)));
  check(
    placesSaid.length > 0 && placesSaid.every(([id, std]) => placesRead.get(id!) === std),
    `save 2's answer gives each standard place as user_tree_read does (${JSON.stringify(placesSaid)})`,
  );
  const births = (a2.facts ?? []).filter((f) => f.type === "Birth");
  check(births.length === 1 && births[0].id === mainBirth.id && births[0].date === "5 May 1801", `a: the Birth keeps id ${mainBirth.id} with the new date (${JSON.stringify(births)})`);
  const aAlt = (a2.facts ?? []).filter((f) => f.type === "Birth (alternate)");
  check(aAlt.length === 1 && aAlt[0].date === "1802", `a: the Birth (alternate) is as it was (${JSON.stringify(aAlt)})`);
  check(!(a2.facts ?? []).some((f) => f.id === residence.id), "a: the Residence is gone");
  check(
    JSON.stringify(a2.names.map((n) => n.given)) === JSON.stringify(["Ezra James", "Ezra"]) && a2.names[0].id === a.names[0].id,
    `a: the preferred name moved, keeping its id (${JSON.stringify(a2.names.map((n) => [n.id, n.given]))})`,
  );
  check(a2.names.find((n) => n.id === altName.id)?.given === "Ezra", `a: ${altName.id}, the alternate name sent as preferred, now holds "Ezra"`);
  const rawA = await rawJson(`/platform/tree/persons/${a.id}`);
  console.log(`a: raw names' preferred flags: ${JSON.stringify((rawA.persons?.[0]?.names ?? []).map((n: any) => [n.nameForms?.[0]?.fullText, n.preferred]))}`);
  const e2 = read2.persons.find((p) => p.id === readOf("e").id)!;
  check(e2.gender === "Unknown", `e: gender changed (${e2.gender})`);
  const bDeaths = (b2.facts ?? []).filter((f) => f.type === "Death");
  const bDeath1 = readOf("b").facts!.find((f) => f.type === "Death")!;
  check(bDeaths.length === 1 && bDeaths[0].id === bDeath1.id && bDeaths[0].date === "1871", `b: the dated Death took the undated one's place (${JSON.stringify(bDeaths)})`);
  check(JSON.stringify(b2.names.map((n) => n.given)) === JSON.stringify(["Hannah", "Anna"]), `b: an alternate name was added (${JSON.stringify(b2.names.map((n) => n.given))})`);
  const bBirths = (b2.facts ?? []).filter((f) => f.type === "Birth");
  const bAlts = (b2.facts ?? []).filter((f) => f.type === "Birth (alternate)");
  check(bAlts.length === 1 && bAlts[0].id === bBirth.id && bAlts[0].date === "1805", `b: ${bBirth.id} is now the Birth (alternate), dated 1805 (${JSON.stringify(bAlts)})`);
  check(bBirths.length === 1 && bBirths[0].id !== bBirth.id && bBirths[0].date === "1806", `b: the new Birth has an id of its own, dated 1806 (${JSON.stringify(bBirths)})`);
  if (LINK) check(b2.family_tree_id === LINK, `b: family_tree_id ${b2.family_tree_id}`);
  const a2Death = (a2.facts ?? []).find((f) => f.type === "Death");
  check(a2Death?.value === "Drowned in the harbour", `a: the Death's value is still on it after save 2 (${JSON.stringify(a2Death)})`);
  check(refsOf(a2.names.find((n) => n.given === "Ezra James")) === JSON.stringify([bibleId]), `a: the bible still supports "Ezra James" after the move (${JSON.stringify(a2.names)})`);
  check(refsOf(births[0]) === "[]", `a: the replaced Birth's old source was untied from the new Birth (${JSON.stringify(births[0])})`);
  const occ2 = (a2.facts ?? []).find((f) => f.id === occupation.id);
  check(refsOf(occ2) === JSON.stringify([bibleId]), `a: the Occupation has the bible and not the record (${JSON.stringify(occ2)})`);
  check((a2.sources ?? []).some((x) => x.ref === RECORD), `a: the record, untied, is still on a (${JSON.stringify(a2.sources)})`);

  // ─── 4. A second Death, refused; then the Death made an alternate ────────
  const aDeath1 = a2Death!;
  const from3 = log.length;
  const refused3 = await timed("save 3: a new Death for a, who has one", () =>
    userTreeSaveTool({ persons: [{ id: a.id, facts: [{ type: "Death", date: "1871" }] }] } as never, LOCAL).then(
      () => undefined,
      (e: Error) => e.message,
    ),
  );
  console.log(`save 3 answer: ${refused3}`);
  check(!!refused3 && refused3.includes(aDeath1.id!), `save 3 was refused, naming the Death's id ${aDeath1.id}`);
  check(log.slice(from3).every((r) => r.method === "GET"), "save 3 sent nothing");

  const from4 = log.length;
  const save4 = await timed("save 4: the Death made `Death (alternate)` beside a new Death", () =>
    userTreeSaveTool(
      { persons: [{ id: a.id, facts: [{ type: "Death", date: "1871", value: "Of a fever", sources: record }, { id: aDeath1.id, type: "Death (alternate)" }] }] } as never,
      LOCAL,
    ),
  );
  show("save 4 answer", save4);
  check(!save4.refused && !save4.unconfirmed && !save4.notSent, "save 4: nothing refused, unconfirmed or not sent");
  const posts4 = log.slice(from4).filter((r) => r.method === "POST" && r.facts).map((r) => r.facts!.join(","));
  console.log(`save 4 facts sent, in order: ${JSON.stringify(posts4)}`);
  check(posts4.length === 2 && posts4[0].startsWith(`${aDeath1.id}:`) && posts4[1] === "new:http://gedcomx.org/Death", "save 4: the type change was sent first, then the new Death");
  const newDeath = save4.persons[0]?.facts?.find((f) => f.type === "Death");
  check(!!newDeath?.id && newDeath.id !== aDeath1.id, `save 4: the new Death has an id of its own (${JSON.stringify(save4.persons[0]?.facts)})`);
  const a4 = (await userTreeReadTool({ personIds: [a.id] }, LOCAL)).persons[0];
  const alt4 = (a4.facts ?? []).find((f) => f.id === aDeath1.id);
  check(
    alt4?.type === "Death (alternate)" && alt4.date === "about 1870" && alt4.value === "Drowned in the harbour",
    `a: ${aDeath1.id} is the Death (alternate), with its date and value (${JSON.stringify(alt4)})`,
  );
  const death4 = (a4.facts ?? []).find((f) => f.id === newDeath?.id);
  check(death4?.type === "Death" && death4.date === "1871" && death4.value === "Of a fever", `a: the new Death, with its value (${JSON.stringify(death4)})`);
  check(a4.living !== true, "a: still deceased");
  check(refsOf(alt4) === JSON.stringify([bibleId]), `a: the bible reads on the Death (alternate), tied by id (${JSON.stringify(alt4)})`);
  check(refsOf(death4) === JSON.stringify([RECORD]), `a: the record reads on the new Death (${JSON.stringify(death4)})`);
  const raw4 = await rawJson(`/platform/tree/persons/${a.id}`);
  const bibleRef = (raw4.persons?.[0]?.sources ?? []).find((r: any) => String(r.descriptionId ?? r.description).endsWith(bibleId!));
  const bibleTags = JSON.stringify(bibleRef?.tags ?? []);
  console.log(`a: the bible's reference after save 4: ${bibleTags}`);
  check(bibleTags.includes(`"conclusionId":"${aDeath1.id}"`) && !bibleTags.includes("http://gedcomx.org/Death"), "a: the bible is tied to the alternate by its id, and not by the type Death");

  await timed("save 5: the new Death's date changed by id", () =>
    userTreeSaveTool({ persons: [{ id: a.id, facts: [{ id: newDeath!.id, date: "12 Jan 1871" }] }] } as never, LOCAL),
  );
  const a5 = (await userTreeReadTool({ personIds: [a.id] }, LOCAL)).persons[0];
  const death5 = (a5.facts ?? []).find((f) => f.id === newDeath?.id);
  check(death5?.date === "12 Jan 1871" && death5.value === "Of a fever", `a: the Death's new date, and its value kept (${JSON.stringify(death5)})`);
  // The record off b, by its ARK: a source-reference delete, no note delete; a keeps it.
  const from6 = log.length;
  const save6 = await timed("save 6: the record removed from b by its ARK", () => userTreeSaveTool({ persons: [{ id: b.id, remove: [RECORD] }] } as never, LOCAL));
  show("save 6 answer", save6);
  const deletes6 = log.slice(from6).filter((r) => r.method === "DELETE").map((r) => r.path);
  check(deletes6.length === 1 && deletes6[0].startsWith(`/platform/tree/persons/${b.id}/source-references/`), `save 6: one source-reference delete (${JSON.stringify(deletes6)})`);
  check(!deletes6.some((p) => p.includes("/notes/")), "save 6: no note delete");
  const read6 = await userTreeReadTool({ personIds: [a.id, b.id] }, LOCAL);
  const b6 = read6.persons.find((p) => p.id === b.id)!;
  const a6 = read6.persons.find((p) => p.id === a.id)!;
  const cites = (p: UserTreePerson) => [...(p.sources ?? []), ...(p.facts ?? []).flatMap((f) => f.sources ?? []), ...p.names.flatMap((n) => n.sources ?? [])].some((x) => x.ref === RECORD);
  check(!cites(b6), "b: the record is gone from b");
  check(cites(a6), "a: still has the record");

  // ─── 4b. Relationships ──────────────────────────────────────────────────
  const [c, d, e] = ["c", "d", "e"].map((k) => byKey.get(k)!);
  const relRead = await userTreeReadTool({ personIds: [a.id, b.id, c, d, e] }, LOCAL);
  for (const r of relRead.relationships) if (r.id) madeRelationships.add(r.id);
  const couple = relRead.relationships.find((r) => r.type === "Couple" && [r.person1, r.person2].sort().join() === [a.id, b.id].sort().join());
  check(!!couple, `a and b read as a couple (${couple?.id})`);
  const engagement = couple?.facts?.find((f) => f.type === "Engagement");
  check(engagement?.date === "1827" && refsOf(engagement) === JSON.stringify([bibleId]), `the Engagement reads as a couple fact with the bible (${JSON.stringify(engagement)})`);
  check(!(couple?.sources ?? []).some((x) => x.ref === bibleId), `the bible is not on the couple itself (${JSON.stringify(couple?.sources)})`);
  check(couple?.facts?.some((f) => f.type === "Marriage" && f.date === "1828") === true, "the Marriage reads back");
  const linkOf = (rels: typeof relRead.relationships, parent: string, child: string) => rels.find((r) => r.type === "ParentChild" && r.parent === parent && r.child === child);
  const ac = linkOf(relRead.relationships, a.id, c);
  const bc = linkOf(relRead.relationships, b.id, c);
  check(!!ac && !!bc && ac.id!.split(".")[0] === bc.id!.split(".")[0], `a and b are c's parents in one record (${ac?.id}, ${bc?.id})`);
  check(refsOf(ac) === JSON.stringify([bibleId]), `a's link to c has the bible alone (${refsOf(ac)})`);
  check(refsOf(bc) === JSON.stringify([RECORD]), `b's link to c has the record alone (${refsOf(bc)})`);
  check(linkOf(relRead.relationships, a.id, e)?.subtype === "Step", "a is e's step-father");
  check(linkOf(relRead.relationships, b.id, e)?.subtype === "Adoptive", "b is e's adoptive mother");

  const swap = await timed("save 7: a removed as c's parent, d added", () =>
    userTreeSaveTool({ removeRelationshipIds: [ac!.id], relationships: [{ type: "ParentChild", parent: d, child: c }] } as never, LOCAL),
  );
  show("save 7 answer", swap);
  for (const r of swap.relationships ?? []) if (r.id) madeRelationships.add(r.id);
  check(!swap.refused && !swap.unconfirmed && !swap.notSent, "save 7: nothing refused, unconfirmed or not sent");
  check(JSON.stringify(swap.removedRelationshipIds) === JSON.stringify([ac!.id]), `save 7: ${ac!.id} removed`);
  const read7 = await userTreeReadTool({ personIds: [c] }, LOCAL);
  const cLinks = read7.relationships.filter((r) => r.type === "ParentChild" && r.child === c);
  const dc = linkOf(cLinks, d, c);
  check(cLinks.length === 2 && !!dc && !!linkOf(cLinks, b.id, c) && dc.id!.split(".")[0] === bc!.id!.split(".")[0], `c's parents are b and d, in one record (${JSON.stringify(cLinks.map((r) => r.id))})`);
  check(refsOf(dc) === "[]", `d's link carries none of a's sources (${refsOf(dc)})`);
  check(refsOf(linkOf(cLinks, b.id, c)) === JSON.stringify([RECORD]), "b's link to c still has the record");

  const subtypes = await timed("save 8: e's links changed to Foster and Biological", () =>
    userTreeSaveTool(
      {
        relationships: [
          { id: linkOf(relRead.relationships, b.id, e)!.id, subtype: "Foster" },
          { id: linkOf(relRead.relationships, a.id, e)!.id, subtype: "Biological" },
        ],
      } as never,
      LOCAL,
    ),
  );
  show("save 8 answer", subtypes);
  check(!subtypes.refused && !subtypes.unconfirmed && !subtypes.notSent, "save 8: nothing refused, unconfirmed or not sent");
  const read8 = await userTreeReadTool({ personIds: [e] }, LOCAL);
  check(linkOf(read8.relationships, b.id, e)?.subtype === "Foster", "b is e's foster mother");
  check(linkOf(read8.relationships, a.id, e) !== undefined && linkOf(read8.relationships, a.id, e)?.subtype === undefined, "a's link to e reads with no subtype");

  const off = await timed("save 9: the record taken off b's link to c", () =>
    userTreeSaveTool({ relationships: [{ id: linkOf(cLinks, b.id, c)!.id, removeSources: [RECORD] }] } as never, LOCAL),
  );
  show("save 9 answer", off);
  const read9 = await userTreeReadTool({ personIds: [c] }, LOCAL);
  check(refsOf(linkOf(read9.relationships, b.id, c)) === "[]", "b's link to c has no source");
  check(refsOf(linkOf(read9.relationships, d, c)) === "[]", "d's link to c has no source");

  const current2 = await rawJson("/platform/trees/current", "application/json");
  check(current2?.trees?.[0]?.id === "GLOBAL", "Family Tree selected");

  // ─── 5. A research note, a few lines at a time ──────────────────────────
  const noteOk = (o: UserTreeNoteResult) => !o.refused && !o.unconfirmed && !o.notSent;
  const title = "Who were Ezra's parents?";
  const probate = `Suffolk probate 1825-1835, Jonas ${SURNAME}: will of 1830 names a son Ezra`;
  const opened = await timed("note 1: a research note opened on a", () =>
    userTreeNoteTool(
      {
        personId: a.id,
        title,
        conclusion: "Not yet known.",
        add: { searches: [`Boston births 1795-1805, Ezra ${SURNAME}: nothing`, probate], next_steps: ["Read Jonas's will in full"] },
      },
      LOCAL,
    ),
  );
  show("note 1 answer", opened);
  check(!!opened.id && (opened.characters ?? 0) > 0 && noteOk(opened), "note 1: opened, with an id and its length");
  const conclusion = `Probably Jonas ${SURNAME}'s son: his will names a son Ezra.\nNot yet proved: the will gives no age.`;
  const candidate = `Jonas ${SURNAME}, d. 1830, Boston`;
  const taxList = `1820 tax list, Boston: Jonas ${SURNAME} listed`;
  const changed = await timed("note 2: a candidate and a search added, a search removed, the conclusion replaced", () =>
    userTreeNoteTool(
      {
        personId: a.id,
        id: opened.id,
        conclusion,
        add: { candidates: [candidate], searches: [taxList] },
        remove: { searches: [`Boston births 1795-1805, Ezra ${SURNAME}: nothing`] },
      },
      LOCAL,
    ),
  );
  show("note 2 answer", changed);
  check(changed.id === opened.id && noteOk(changed), "note 2: the change was saved under the note's id");
  const noteRead = ((await userTreeReadTool({ personIds: [a.id] }, LOCAL)).persons[0].notes ?? []).find((n) => n.id === opened.id);
  show("the note as user_tree_read gives it", noteRead);
  check(noteRead?.title === title, "note: title read back");
  check(noteRead?.conclusion === conclusion, "note: the conclusion read back whole, its line break kept");
  check(JSON.stringify(noteRead?.candidates) === JSON.stringify([candidate]), "note: candidates read back");
  check(JSON.stringify(noteRead?.searches) === JSON.stringify([probate, taxList]), "note: searches read back, the removed one gone and the new one last");
  check(JSON.stringify(noteRead?.next_steps) === JSON.stringify(["Read Jonas's will in full"]), "note: next_steps read back as written");
  check(noteRead?.text === undefined, "note: read as fields, not as text");
  const rawNotes = await rawJson(`/platform/tree/persons/${a.id}/notes`);
  const storedText: string | undefined = (rawNotes.persons?.[0]?.notes ?? []).find((n: { id?: string }) => n.id === opened.id)?.text;
  console.log(`a: the note's stored text, as FamilySearch returns it:\n${storedText}`);
  check(storedText !== undefined && [...storedText].length === changed.characters, `note: \`characters\` (${changed.characters}) is the stored text's length (${storedText === undefined ? "none" : [...storedText].length})`);
  // Two calls with the note's title (another case) and no id go to that note; neither opens a second.
  const sameTitle = title.toUpperCase();
  const byTitle1 = await userTreeNoteTool({ personId: a.id, title: sameTitle, add: { next_steps: ["Search Boston deaths for Jonas"] } }, LOCAL);
  const byTitle2 = await userTreeNoteTool({ personId: a.id, title: sameTitle, add: { searches: [`Boston deaths 1825-1835, Jonas ${SURNAME}: 1830`] } }, LOCAL);
  show("notes 4 and 5: two calls by title, no id", { byTitle1, byTitle2 });
  check(byTitle1.id === opened.id && byTitle2.id === opened.id && noteOk(byTitle1) && noteOk(byTitle2), "notes 4 and 5: both went to the note by its title");
  const byTitleRead = (await userTreeReadTool({ personIds: [a.id] }, LOCAL)).persons[0].notes ?? [];
  const withTitle = byTitleRead.filter((n) => n.title.trim().toLowerCase() === title.toLowerCase());
  check(withTitle.length === 1 && withTitle[0].title === title, `notes 4 and 5: one note with the title on a (${withTitle.length}), its title kept`);
  const spare = await userTreeNoteTool({ personId: a.id, title: "A note to delete", add: { next_steps: ["nothing"] } }, LOCAL);
  const removed = await userTreeNoteTool({ personId: a.id, id: spare.id, delete: true }, LOCAL);
  show("note 3 opened and deleted", { spare, removed });
  const afterDelete = (await userTreeReadTool({ personIds: [a.id] }, LOCAL)).persons[0].notes ?? [];
  check(removed.deleted === true && !afterDelete.some((n) => n.id === spare.id), "note 3: deleted, and gone from the read");

  // ─── 5b. A copy from Family Tree ────────────────────────────────────────
  if (COPY) {
    const ft = await readPerson(COPY, { relativeSources: false, memories: false }, LOCAL);
    const subject = ft.resolvedId;
    const parents = ft.result.relationships.filter((r) => r.type === "ParentChild" && r.child === subject).map((r) => r.parent!);
    const spouses = ft.result.relationships
      .filter((r) => r.type === "Couple" && (r.person1 === subject || r.person2 === subject))
      .map((r) => (r.person1 === subject ? r.person2! : r.person1!));
    const ids = [...new Set([subject, ...parents, ...spouses])].slice(0, 5);
    console.log(`\n== copy: ${COPY}${subject !== COPY ? ` (now ${subject})` : ""}, parents ${JSON.stringify(parents)}, spouses ${JSON.stringify(spouses)}; copying ${JSON.stringify(ids)}`);
    const fromCopy = log.length;
    const startedCopy = performance.now();
    const copied = await userTreeCopyTool({ familyTreeIds: ids }, LOCAL);
    const copyMs = Math.round(performance.now() - startedCopy);
    const copyLog = log.slice(fromCopy);
    show("copy answer", copied);
    for (const row of copied.persons) if (row.created && row.id) created.push(row.id);
    console.log(
      `COPY TIME (for the spec's "Writes that fail"): ${copyMs} ms for ${ids.length} people, ${copyLog.length} requests ` +
        `(${copyLog.filter((r) => r.method !== "GET").length} writes), ${copied.persons.filter((r) => r.created).length} created`,
    );
    check(copyMs <= 35_000, `the copy took ${copyMs} ms, within 35 s (the 40 s budget less the 5 s answer reserve)`);
    check(copied.persons.every((r) => !!r.id && !r.refused && !r.unconfirmed && !r.notSent), "copy: every person copied, or already in the tree");
    check(!copied.refused && !copied.unconfirmed && !copied.notSent, "copy: nothing else refused, unconfirmed or not sent");
    const idOf = new Map(copied.persons.map((r) => [r.familyTreeId, r.id!]));
    const back = await userTreeReadTool({ personIds: ids }, LOCAL);
    for (const row of copied.persons) {
      const got = back.persons.find((p) => p.id === row.id);
      check(got?.family_tree_id === row.familyTreeId, `copy: ${row.id} reads back with family_tree_id ${row.familyTreeId} (${got?.family_tree_id})`);
    }
    const mine = new Set(copied.persons.filter((r) => r.created).map((r) => r.id));
    for (const r of back.relationships) {
      if (r.id && [r.parent, r.child, r.person1, r.person2].some((x) => x && mine.has(x))) madeRelationships.add(r.id);
    }
    for (const p of parents.slice(0, 4)) {
      if (!ids.includes(p)) continue;
      const link = back.relationships.find((r) => r.type === "ParentChild" && r.parent === idOf.get(p) && r.child === idOf.get(subject));
      check(!!link, `copy: ${p}'s copy reads as a parent of ${subject}'s copy (${link?.id})`);
    }
    // A couple is copied with every fact Family Tree holds on it: compare with Family
    // Tree's own couple record, since no test checks the fake against FamilySearch.
    const ends = (r: { person1?: { resourceId?: string }; person2?: { resourceId?: string } }) => [r.person1?.resourceId, r.person2?.resourceId];
    // Each fact as `<type>|<date>`, sorted. Family Tree's types are URIs or `data:,<label>`,
    // the copy's are labels; a Family Tree fact with no written date compares by type alone.
    const typeOf = (t: string | undefined): string => {
      const s = String(t ?? "");
      if (!s.startsWith("data:,")) return s.split("/").pop() ?? s;
      try {
        return decodeURIComponent(s.slice("data:,".length));
      } catch {
        return s.slice("data:,".length);
      }
    };
    const factKeys = (facts: Array<{ type?: string; date?: string | { original?: string } }> | undefined, own: boolean): string[] =>
      (facts ?? []).map((f) => `${typeOf(f.type)}|${typeof f.date === "string" ? f.date : (f.date?.original ?? (own ? "*" : ""))}`).sort();
    const sameFacts = (want: string[], got: string[]): boolean =>
      want.length === got.length && want.every((w) => (w.endsWith("|*") ? got.some((g) => g.startsWith(w.slice(0, -1))) : got.includes(w)));
    const copiedSpouses = spouses.filter((s) => ids.includes(s));
    if (copiedSpouses.length === 0) console.log("copy: no spouse among the people copied, so no couple was compared");
    for (const s of copiedSpouses) {
      const rel = (ft.raw?.relationships ?? []).find((r) => ends(r).includes(s) && ends(r).includes(subject));
      const own = rel?.id ? (await rawJson(`/platform/tree/couple-relationships/${rel.id}`, "application/x-fs-v1+json")).relationships?.[0] : undefined;
      const couple = back.relationships.find(
        (r) => r.type === "Couple" && [r.person1, r.person2].includes(idOf.get(s)) && [r.person1, r.person2].includes(idOf.get(subject)),
      );
      const want = factKeys(own?.facts, true);
      const got = factKeys(couple?.facts, false);
      const said = !own
        ? "has no Family Tree couple record that could be read"
        : !couple
          ? "was not copied"
          : `carries ${JSON.stringify(got)}; Family Tree holds ${JSON.stringify(want)}`;
      check(!!own && !!couple && sameFacts(want, got), `copy: the couple with ${s} ${said}`);
    }
    const again = await userTreeCopyTool({ familyTreeIds: ids }, LOCAL);
    show("second copy answer", again);
    check(again.persons.every((r) => !r.created && r.id === idOf.get(r.familyTreeId)), "copy again: nobody created, each row naming the same saved person");
    // The bulk read selects the AI Research tree and then Family Tree.
    const currentCopy = await rawJson("/platform/trees/current", "application/json");
    check(currentCopy?.trees?.[0]?.id === "GLOBAL", `copy: Family Tree selected afterwards (${JSON.stringify(currentCopy)})`);
  }

  // ─── 5c. A merge ────────────────────────────────────────────────────────
  const twins = await userTreeSaveTool(
    {
      persons: [
        { key: "m1", gender: "Male", names: [{ given: "Tobias", surname: SURNAME }], facts: [{ type: "Birth", date: "1790", place: "Boston, Suffolk, Massachusetts, United States" }] },
        { key: "m2", gender: "Male", names: [{ given: "Tobias", surname: SURNAME }], facts: [{ type: "Birth", date: "1791" }, { type: "Burial", date: "1850" }] },
      ],
    } as never,
    LOCAL,
  );
  const [m1, m2] = ["m1", "m2"].map((k) => twins.persons.find((p) => p.key === k)?.id);
  for (const id of [m1, m2]) if (id) created.push(id);
  check(!!m1 && !!m2, `merge: two people saved to merge (${m1}, ${m2})`);
  if (m1 && m2) {
    const analysis = (await rawJson(`/platform/tree/persons/${m1}/merges/${m2}`, "application/x-fs-v1+json")).mergeAnalyses?.[0];
    console.log(
      `\n== MERGE ANALYSIS ENTRY SHAPE (RESULTS): duplicateResources[0] ${JSON.stringify(analysis?.duplicateResources?.[0])}; ` +
        `conflictingResources[0] ${JSON.stringify(analysis?.conflictingResources?.[0])}`,
    );
    const merged = await timed("merge: m2 folded into m1", () => userTreeMergeTool({ keep: m1, duplicate: m2 }, LOCAL));
    show("merge answer", merged);
    check(merged.merged === true, "merge: saved");
    if (merged.merged === true) created.splice(created.indexOf(m2), 1);
    check(
      JSON.stringify(merged.notCarried?.map((f) => [f.type, f.date])) === JSON.stringify([["Birth", "1791"]]),
      `merge: notCarried names the Birth that disagreed (${JSON.stringify(merged.notCarried)})`,
    );
    const survivor = (await userTreeReadTool({ personIds: [m1] }, LOCAL)).persons[0];
    check((survivor.facts ?? []).some((f) => f.type === "Burial" && f.date === "1850"), `merge: ${m1} gained the Burial (${JSON.stringify(survivor.facts)})`);
    const held = await findResearchGroup(LOCAL, Date.now() + 30_000);
    const listed = await rawJson(`/platform/trees/${held?.treeId}/persons`, "application/json");
    check(!(listed.entries ?? []).some((e: { id?: string }) => e.id === m2), `merge: ${m2} left the tree's person list`);
  }

  if (LINK) {
    const fresh = await linkChanges("after the link was saved");
    console.log(`${fresh === 0 ? "ok  " : "NOTE"} the link ${fresh === 0 ? "does not show" : "SHOWS"} in ${LINK}'s change history`);
  }
  if (HOLD_S > 0) {
    const held = await findResearchGroup(LOCAL, Date.now() + 30_000);
    console.log(
      `\n== HOLD: ${b.id} is linked to ${LINK ?? "nothing"}, and ${a.id} has research note ${opened.id}; waiting ${HOLD_S} s ` +
        "before anything is removed. Read the Latest Changes, and open the note on the person page:\n" +
        `https://www.familysearch.org/en/tree/person/details/${a.id}?treeId=${held?.treeId}`,
    );
    await new Promise((r) => setTimeout(r, HOLD_S * 1000));
    console.log("== HOLD over");
  }
} catch (e) {
  exitCode = 1;
  console.error(`\nThe run stopped: ${(e as Error).stack ?? e}`);
} finally {
  // ─── 6. Clean up ──────────────────────────────────────────────────────────
  if (madeRelationships.size > 0) {
    const live = new Set<string>();
    // user_tree_read takes 5 ids a call; the copy and the merge add people beyond the first 5.
    for (let i = 0; i < created.length; i += 5) {
      const now = await userTreeReadTool({ personIds: created.slice(i, i + 5) }, LOCAL).catch(() => undefined);
      for (const r of now?.relationships ?? []) if (r.id && madeRelationships.has(r.id)) live.add(r.id);
    }
    if (live.size > 0) {
      const out: UserTreeSaveResult | Error = await userTreeSaveTool({ removeRelationshipIds: [...live] } as never, LOCAL).catch((e: Error) => e);
      console.log(`\nremoved relationships ${JSON.stringify([...live])}: ${out instanceof Error ? out.message : JSON.stringify(out.removedRelationshipIds)}`);
    }
  }
  for (const pid of created) {
    const raw = await rawJson(`/platform/tree/persons/${pid}?sourceDescriptions=true`).catch(() => ({}));
    for (const d of raw.sourceDescriptions ?? []) if (!String(d.id).startsWith("sd_")) madeDescriptions.add(d.id);
  }
  const removedNow: string[] = [];
  for (let i = 0; i < created.length; i += 5) {
    const batch = created.slice(i, i + 5);
    const out: UserTreeSaveResult | Error = await userTreeSaveTool({ removePersonIds: batch } as never, LOCAL).catch((e: Error) => e);
    console.log(`\nremoved ${JSON.stringify(batch)}: ${out instanceof Error ? out.message : JSON.stringify(out.removedPersonIds)}`);
    if (!(out instanceof Error)) removedNow.push(...(out.removedPersonIds ?? []));
  }
  // A copy stops when the tree lists someone its bulk read leaves out who does not
  // read 404 or 410 by id; a removed person must leave the list, or read so.
  try {
    const listedAfter = await findResearchGroup(LOCAL, Date.now() + 30_000);
    if (listedAfter?.treeId && removedNow.length > 0) {
      const listed: string[] = [];
      let listRead = true;
      const pages = new Set<string>();
      let next: string | undefined = `${FS_API}/platform/trees/${listedAfter.treeId}/persons`;
      while (next && !pages.has(next)) {
        pages.add(next);
        const res = await fsFetch(LOCAL, next.startsWith("http") ? next : `${FS_API}${next}`, { headers: { Accept: "application/json" } });
        if (res.status === 204) break;
        if (!res.ok) {
          listRead = false;
          console.log(`the tree's person list answered ${res.status}`);
          break;
        }
        const page = (await res.json()) as { entries?: Array<{ id?: string }>; links?: { next?: { href?: string } } };
        for (const e of page.entries ?? []) if (e.id) listed.push(e.id);
        next = page.links?.next?.href;
      }
      const still = removedNow.filter((id) => listed.includes(id));
      const byId: string[] = [];
      for (const id of still) {
        const r = await fsFetch(LOCAL, `${FS_API}/platform/tree/persons/${id}`, { headers: { Accept: "application/x-fs-v1+json" } });
        await r.text().catch(() => "");
        byId.push(`${id}: ${r.status}`);
      }
      console.log(
        `REMOVED PEOPLE STILL ON THE TREE'S PERSON LIST (the copy's bulk-read rule rests on it): ` +
          `${still.length === 0 ? "none" : `${JSON.stringify(still)}, read by id: ${JSON.stringify(byId)}`} (${listed.length} listed, ${pages.size} page(s))`,
      );
      if (still.length > 0) {
        // What the bulk read answers for a removed person still listed, beside a person
        // still in the tree when there is one: a 204 for the whole batch would leave the
        // live person out too. Not measured anywhere else; the raw status is printed.
        const live = listed.find((id) => !removedNow.includes(id));
        const askFor = [...still, ...(live ? [live] : [])];
        const bulk = await withSessionTree(LOCAL, listedAfter.treeId, async () => {
          const res = await fsFetch(LOCAL, `${FS_API}/platform/tree/persons?pids=${askFor.map(encodeURIComponent).join(",")}`, {
            headers: { Accept: "application/x-fs-v1+json" },
          });
          const text = await res.text();
          const persons = text ? ((JSON.parse(text) as { persons?: Array<{ id?: string }> }).persons ?? []).map((p) => p.id) : [];
          return `answered ${res.status}, warning ${JSON.stringify(res.headers.get("warning"))}, persons ${JSON.stringify(persons)}`;
        }).catch((e: Error) => `threw: ${e.message}`);
        console.log(`BULK READ OF ${JSON.stringify(askFor)}${live ? ` (${live} still in the tree)` : ""} (the spec's "Not yet measured"): ${bulk}`);
      }
      check(listRead, "the tree's person list was read after the removals");
      check(byId.every((x) => /: (404|410)$/.test(x)), `removed people leave the tree's person list, or read 404 or 410 by id (${JSON.stringify(byId)})`);
    } else {
      console.log(`removed-people check not run: ${listedAfter?.treeId ? "no removal was confirmed" : "no AI Research tree found"}`);
      if (created.length > 0) check(false, `the removed-people check did not run, though ${created.length} people were created`);
    }
  } catch (e) {
    check(false, `the tree's person list was not read after the removals (${(e as Error).message})`);
  }
  for (const id of madeDescriptions) {
    const d = await fsFetch(LOCAL, `${FS_API}/platform/sources/descriptions/${id}`, {
      method: "DELETE",
      headers: { Accept: "application/x-gedcomx-v1+json", "X-Reason": "try-user-tree cleanup" },
    });
    console.log(`source description ${id}: its delete answered ${d.status}`);
  }
  const groupAfter = await findResearchGroup(LOCAL, Date.now() + 30_000);
  if (!groupBefore && groupAfter) {
    let status = 0;
    for (let i = 0; i < 4; i++) {
      const res = await fsFetch(LOCAL, `${FS_API}/platform/groups/${groupAfter.groupId}`, { method: "DELETE", headers: { "X-Reason": "try-user-tree cleanup" } });
      status = res.status;
      if (status !== 423) break;
      await new Promise((r) => setTimeout(r, 20_000));
    }
    console.log(`this run made the group ${groupAfter.groupId}: its delete answered ${status}`);
    if (groupAfter.treeId) {
      const t = await fsFetch(LOCAL, `${FS_API}/platform/trees/${groupAfter.treeId}`, { headers: { Accept: "application/json" } });
      if (t.status !== 404 && t.status !== 410) {
        const d = await fsFetch(LOCAL, `${FS_API}/platform/trees/${groupAfter.treeId}`, { method: "DELETE", headers: { "X-Reason": "try-user-tree cleanup" } });
        console.log(`its tree's delete answered ${d.status}`);
      } else console.log(`its tree answered ${t.status} after the group delete`);
    }
  } else console.log("\nThe AI Research tree was there before this run, so it was kept.");
  if (LINK) await linkChanges("after the cleanup").catch((e: Error) => console.log(`change history after the cleanup not read: ${e.message}`));
  const currentEnd = await rawJson("/platform/trees/current", "application/json");
  console.log(`current tree at the end: ${JSON.stringify(currentEnd)} (${currentEnd?.trees?.[0]?.id === "GLOBAL" ? "Family Tree selected" : "NOT Family Tree"})`);
}

// ─── Rate limiting ──────────────────────────────────────────────────────────

const writes = log.filter((r) => r.method !== "GET");
const median = (xs: number[]): number => (xs.length ? [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)] : 0);
console.log(
  `\n== requests: ${log.length} (${writes.length} writes); 429: ${log.filter((r) => r.status === 429).length}; 503: ${log.filter((r) => r.status === 503).length}; ` +
    `Retry-After seen: ${log.filter((r) => r.retryAfter).length}; network errors: ${log.filter((r) => r.status === "error").length}; ` +
    `median write ${median(writes.map((r) => r.ms))} ms; median read ${median(log.filter((r) => r.method === "GET").map((r) => r.ms))} ms`,
);
console.log(
  problems.length
    ? `\n${problems.length} check(s) failed:\n- ${problems.join("\n- ")}`
    : exitCode
      ? "\nThe run stopped before its last check: the checks above passed, the rest did not run."
      : "\nEvery check passed.",
);
process.exit(exitCode || (problems.length ? 1 : 0));
