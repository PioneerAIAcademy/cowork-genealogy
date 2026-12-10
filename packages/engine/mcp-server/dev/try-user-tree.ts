/**
 * A round trip of user_tree_save on a live AI Research tree, through the tool's own
 * find-or-create path (docs/specs/user-tree-tools-spec.md, "Verification").
 *
 * Usage:
 *   npx tsx dev/try-user-tree.ts [--link <Family Tree person id>] [--hold <seconds>]
 *
 * --hold waits that long after the changes are saved and before anything is
 * removed, so the linked Family Tree person's Latest Changes can be read on the
 * website while the user-tree person and its link still exist.
 *
 * 1. Saves 5 invented, deceased people with names, facts (a place, a custom
 *    `Will`, an alternate Birth) and notes, timed: "At most 5" rests on it.
 * 2. Reads them back with user_tree_read and compares names, fact types, dates,
 *    places and notes with what was sent.
 * 3. Saves changes, timed: the Birth replaced (remove + add, which must send no
 *    DELETE), an alternate made the main one, a note changed and one added, a
 *    fact removed, the preferred name moved, a gender changed, a death given a
 *    value, changed and swapped with an alternate in one update, and with --link a
 *    `family_tree_id`. Reads them back and compares again.
 * 4. Removes every person it created with user_tree_save's `removePersonIds`, and
 *    deletes the group and tree only when this run created them.
 *
 * It WRITES to the signed-in researcher's own FamilySearch account. When the
 * account has no AI Research tree, the first save makes one and un-hides it: it is
 * public while the run lasts, and the run deletes it at the end. --link writes a
 * link on the user-tree person only, and reads the linked Family Tree person's
 * change history before and after: the link adds no entry there (RESULTS).
 *
 * Every request is logged with its status and time, which is how rate limiting is
 * measured: the summary counts 429s, 503s and Retry-After headers. The session's
 * current tree is read before and after; it must not have moved.
 *
 * RESULTS — production, 2026-12-10, a user's own sign-in on an account with no
 * AI Research tree; each run made the tree and deleted it. Two runs, no --link.
 * - Save of 5 new people (13 facts, 2 notes, the tree made and un-hidden): 12.4 s
 *   and 9.3 s, 36 requests, 10 writes. A save changing 2 people: 4.5 s and 6.2 s.
 * - 108 and 112 requests: no 429, no 503, no Retry-After. Median write 301 and
 *   285 ms, median read 244 and 234 ms.
 * - A person created `living: false` with no Death fact reads with an undated
 *   Death fact, with an id. A later Death sent with no id takes its place and id.
 * - A name sent with `preferred: true` and an alternate name's id was written into
 *   the PREFERRED name, under the preferred name's id; the alternate was left as
 *   it was. So user_tree_save moves the preferred name by content (run 2 passed).
 * - `{gender: {type}}` with no id on an update changed the gender.
 * - A name sent with no id on an update was added as an alternate.
 * - The session's current tree read GLOBAL before, between and after every save.
 * - A third run with `--link KWZZ-999 --hold 60` (a deceased Family Tree person):
 *   the link saved, and KWZZ-999's change history (`.../changes`, the list the
 *   website's Latest Changes shows) gained no entry right after, after the hold,
 *   or after the people were removed. Read through the API, not on the website.
 * - A fourth run, after the preferred-name move was reordered to keep the former
 *   preferred name first: every check passed. FamilySearch keeps an alternate
 *   whose text equals the preferred name as a name of its own, with its own id,
 *   so the move's read-back finds it before the preferred name is overwritten.
 * - Runs five and six, after the look-alike check and the adoption of a lost
 *   create were removed: every check passed. Save 1 (5 people) took 8.3-8.6 s in
 *   35 requests, save 2 took 6.2-6.3 s in 22. Neither save read or set the
 *   session's current tree, read the tree's person list or made a bulk read
 *   (checked by `timed` on every request of each save, from run six).
 */
import { LOCAL } from "../src/auth/principal.js";
import { fsFetch } from "../src/utils/fs-fetch.js";
import { getSessionTree } from "../src/utils/session-tree.js";
import { findResearchGroup, USER_TREE_BUDGET_MS } from "../src/utils/user-tree.js";
import { userTreeSaveTool } from "../src/tools/user-tree-save.js";
import { userTreeReadTool } from "../src/tools/user-tree-read.js";
import type { UserTreePerson, UserTreeSaveResult } from "../src/types/user-tree.js";

const FS_API = "https://api.familysearch.org";
const args = process.argv.slice(2);
const linkAt = args.indexOf("--link");
const LINK = linkAt >= 0 ? args[linkAt + 1]?.toUpperCase() : undefined;
if (linkAt >= 0 && !LINK) throw new Error("--link needs a Family Tree person id");
const holdAt = args.indexOf("--hold");
const HOLD_S = holdAt >= 0 ? Number(args[holdAt + 1]) : 0;
if (holdAt >= 0 && !(Number.isFinite(HOLD_S) && HOLD_S > 0)) throw new Error("--hold needs a number of seconds above 0");

// ─── Every request, logged ──────────────────────────────────────────────────

interface Logged {
  method: string;
  path: string;
  status: number | "error";
  ms: number;
  retryAfter?: string;
}
const log: Logged[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = init?.method ?? "GET";
  const started = performance.now();
  try {
    const res = await realFetch(input, init);
    const retryAfter = res.headers.get("retry-after") ?? undefined;
    log.push({ method, path: new URL(url).pathname + new URL(url).search, status: res.status, ms: Math.round(performance.now() - started), ...(retryAfter ? { retryAfter } : {}) });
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

async function timed<T>(label: string, f: () => Promise<T>): Promise<T> {
  const from = log.length;
  const started = performance.now();
  const out = await f();
  const ms = Math.round(performance.now() - started);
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
const first = {
  persons: [
    {
      key: "a",
      gender: "Male",
      names: [{ given: "Ezra", surname: SURNAME }, { given: "Ezra James", surname: SURNAME, type: "AlsoKnownAs" }],
      facts: [
        { type: "Birth", date: "3 February 1801", place: "Boston, Suffolk, Massachusetts, United States" },
        { type: "Birth", date: "1802" },
        { type: "Residence", date: "1850", place: "Ohio, United States" },
        { type: "Occupation", value: "Cooper" },
        { type: "Will", date: "12 March 1869", value: "Left the farm to his son" },
        { type: "Death", date: "about 1870", value: "Drowned in the harbour" },
      ],
      notes: [{ title: "Parents", text: "Two candidate fathers; neither confirmed." }],
    },
    { key: "b", gender: "Female", names: [{ given: "Hannah", surname: SURNAME }], facts: [{ type: "Birth", date: "1805", place: "Salem, Essex, Massachusetts, United States" }] },
    { key: "c", gender: "Male", names: [{ given: "Amos", surname: SURNAME }], facts: [{ type: "Christening", date: "Mar qtr 1831" }] },
    { key: "d", gender: "Female", names: [{ given: "Ruth", surname: SURNAME }], facts: [{ type: "Burial", date: "1899", place: "Ohio, United States" }] },
    { key: "e", gender: "Male", names: [{ given: "Levi", surname: SURNAME }], facts: [{ type: "Birth", date: "1835" }], notes: [{ title: "Search", text: "1850 census: not found under this spelling." }] },
  ],
};

const created: string[] = [];
let exitCode = 0;
try {
  // ─── 1. Five people ─────────────────────────────────────────────────────
  const saved = await timed("save 1: 5 new people", () => userTreeSaveTool(first as never, LOCAL));
  show("save 1 answer", saved);
  for (const p of saved.persons) if (p.created) created.push(p.id);
  check(saved.persons.length === 5 && created.length === 5, "5 people created");
  check(!saved.refused && !saved.unconfirmed && !saved.notSent, "nothing refused, unconfirmed or not sent");
  check(groupBefore?.treeId ? !saved.treeCreated : !!saved.treeCreated, `treeCreated is ${groupBefore?.treeId ? "absent" : "present"}`);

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
    const sentNotes = (sent as { notes?: Array<{ title: string; text: string }> }).notes ?? [];
    check(JSON.stringify((got.notes ?? []).map((n) => [n.title, n.text])) === JSON.stringify(sentNotes.map((n) => [n.title, n.text])), `${sent.key}: notes`);
  }
  const aDeath = readOf("a").facts?.find((f) => f.type === "Death");
  check(aDeath?.value === "Drowned in the harbour", `a: the Death's value is read back (${JSON.stringify(aDeath)})`);
  const current1 = await rawJson("/platform/trees/current", "application/json");
  check(JSON.stringify(current1) === JSON.stringify(startedOn.platform), "the session's current tree has not moved");

  // ─── 3. Changes ─────────────────────────────────────────────────────────
  const a = readOf("a");
  const b = readOf("b");
  const mainBirth = a.facts!.find((f) => f.type === "Birth")!;
  const residence = a.facts!.find((f) => f.type === "Residence")!;
  const note = a.notes![0];
  const altName = a.names[1];
  const change = {
    persons: [
      {
        id: a.id,
        remove: [mainBirth.id, residence.id],
        facts: [{ type: "Birth", date: "5 May 1801", place: "Boston, Suffolk, Massachusetts, United States" }],
        names: [{ id: altName.id, preferred: true }],
        notes: [{ id: note.id, text: "Father confirmed: Jonas, from the 1820 tax list." }, { title: "Next", text: "Find the 1870 probate file." }],
      },
      {
        id: b.id,
        gender: "Unknown",
        names: [{ given: "Anna", surname: SURNAME, type: "AlsoKnownAs" }],
        facts: [{ type: "Birth", date: "1806", preferred: true }, { type: "Death", date: "1871", place: "Ohio, United States" }],
        ...(LINK ? { family_tree_id: LINK } : {}),
      },
    ],
  };
  show("save 2 sends", change);
  const fromDeletes = log.length;
  const saved2 = await timed("save 2: changes to 2 people", () => userTreeSaveTool(change as never, LOCAL));
  show("save 2 answer", saved2);
  const deletes2 = log.slice(fromDeletes).filter((r) => r.method === "DELETE").map((r) => r.path);
  console.log(`save 2 DELETEs: ${JSON.stringify(deletes2)}`);
  check(!deletes2.some((p) => p.endsWith(`/conclusions/${mainBirth.id}`)), "the replaced Birth was not deleted");
  check(!saved2.refused && !saved2.unconfirmed && !saved2.notSent, "nothing refused, unconfirmed or not sent");

  const read2 = await userTreeReadTool({ personIds: [a.id, b.id] }, LOCAL);
  show("read after save 2", read2.persons);
  const a2 = read2.persons.find((p) => p.id === a.id)!;
  const b2 = read2.persons.find((p) => p.id === b.id)!;
  const births = (a2.facts ?? []).filter((f) => f.type === "Birth");
  check(births[0]?.id === mainBirth.id && births[0]?.date === "5 May 1801", `a: the main Birth keeps id ${mainBirth.id} with the new date (${JSON.stringify(births[0])})`);
  check(!(a2.facts ?? []).some((f) => f.id === residence.id), "a: the Residence is gone");
  check(
    JSON.stringify(a2.names.map((n) => n.given)) === JSON.stringify(["Ezra James", "Ezra"]) && a2.names[0].id === a.names[0].id,
    `a: the preferred name moved, keeping its id (${JSON.stringify(a2.names.map((n) => [n.id, n.given]))})`,
  );
  check(!deletes2.some((p) => p.endsWith(`/conclusions/${mainBirth.id}`)) && deletes2.some((p) => p.endsWith(`/conclusions/${altName.id}`)), "a: the old alternate name was deleted");
  const rawA = await rawJson(`/platform/tree/persons/${a.id}`);
  console.log(`a: raw names' preferred flags: ${JSON.stringify((rawA.persons?.[0]?.names ?? []).map((n: any) => [n.nameForms?.[0]?.fullText, n.preferred]))}`);
  check(JSON.stringify((a2.notes ?? []).map((n) => n.title).sort()) === JSON.stringify(["Next", "Parents"]), "a: notes changed and added");
  check(b2.gender === "Unknown", `b: gender changed (${b2.gender})`);
  const bDeaths = (b2.facts ?? []).filter((f) => f.type === "Death");
  const bDeath1 = readOf("b").facts!.find((f) => f.type === "Death")!;
  check(bDeaths.length === 1 && bDeaths[0].id === bDeath1.id && bDeaths[0].date === "1871", `b: the dated Death took the undated one's place (${JSON.stringify(bDeaths)})`);
  check(JSON.stringify(b2.names.map((n) => n.given)) === JSON.stringify(["Hannah", "Anna"]), `b: an alternate name was added (${JSON.stringify(b2.names.map((n) => n.given))})`);
  const bBirths = (b2.facts ?? []).filter((f) => f.type === "Birth").map((f) => f.date);
  check(JSON.stringify(bBirths) === JSON.stringify(["1806", "1805"]), `b: the new Birth is the main one (${JSON.stringify(bBirths)})`);
  if (LINK) check(b2.family_tree_id === LINK, `b: family_tree_id ${b2.family_tree_id}`);
  const a2Death = (a2.facts ?? []).find((f) => f.type === "Death");
  check(a2Death?.value === "Drowned in the harbour", `a: the Death's value is still on it after save 2 (${JSON.stringify(a2Death)})`);

  // ─── 3b. A swap of two deaths, and a change to a death ───────────────────
  const aDeath1 = a2Death!;
  const save3 = await timed("save 3: an alternate Death for a", () =>
    userTreeSaveTool({ persons: [{ id: a.id, facts: [{ type: "Death", date: "1871", value: "Of a fever" }, { id: aDeath1.id, date: "12 Jan 1870" }] }] } as never, LOCAL),
  );
  show("save 3 answer", save3);
  const altDeath = save3.persons[0].ids?.find((x) => x.kind === "fact");
  check(!!altDeath, `a: the alternate Death has an id (${JSON.stringify(save3.persons[0].ids)})`);
  const from4 = log.length;
  const save4 = await timed("save 4: the alternate Death made the main one", () =>
    userTreeSaveTool({ persons: [{ id: a.id, facts: [{ id: altDeath!.id, preferred: true }] }] } as never, LOCAL),
  );
  show("save 4 answer", save4);
  const posts4 = log.slice(from4).filter((r) => r.method === "POST");
  check(posts4.length === 1, `save 4 sent one update (${JSON.stringify(posts4.map((r) => r.path))})`);
  check(!save4.refused && !save4.unconfirmed && !save4.notSent, "save 4: nothing refused, unconfirmed or not sent");
  const a4 = (await userTreeReadTool({ personIds: [a.id] }, LOCAL)).persons[0];
  const deaths4 = (a4.facts ?? []).filter((f) => f.type === "Death");
  check(
    deaths4[0]?.id === altDeath!.id && deaths4[0]?.preferred === true && deaths4[0]?.date === "1871" && deaths4[0]?.value === "Of a fever",
    `a: the former alternate is the main Death, with its id, date and value (${JSON.stringify(deaths4[0])})`,
  );
  check(
    deaths4[1]?.id === aDeath1.id && deaths4[1]?.date === "12 Jan 1870" && deaths4[1]?.value === "Drowned in the harbour",
    `a: the former main Death is an alternate, with its id, new date and value (${JSON.stringify(deaths4[1])})`,
  );
  check(a4.living !== true, "a: still deceased after the swap");
  const current2 = await rawJson("/platform/trees/current", "application/json");
  check(JSON.stringify(current2) === JSON.stringify(startedOn.platform), "the session's current tree has not moved");

  if (LINK) {
    const fresh = await linkChanges("after the link was saved");
    console.log(`${fresh === 0 ? "ok  " : "NOTE"} the link ${fresh === 0 ? "does not show" : "SHOWS"} in ${LINK}'s change history`);
  }
  if (HOLD_S > 0) {
    console.log(`\n== HOLD: ${b.id} is linked to ${LINK ?? "nothing"}; waiting ${HOLD_S} s before anything is removed. Read the Latest Changes now.`);
    await new Promise((r) => setTimeout(r, HOLD_S * 1000));
    console.log("== HOLD over");
  }
} catch (e) {
  exitCode = 1;
  console.error(`\nThe run stopped: ${(e as Error).stack ?? e}`);
} finally {
  // ─── 4. Clean up ──────────────────────────────────────────────────────────
  for (let i = 0; i < created.length; i += 5) {
    const batch = created.slice(i, i + 5);
    const out: UserTreeSaveResult | Error = await userTreeSaveTool({ removePersonIds: batch } as never, LOCAL).catch((e: Error) => e);
    console.log(`\nremoved ${JSON.stringify(batch)}: ${out instanceof Error ? out.message : JSON.stringify(out.removedPersonIds)}`);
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
  console.log(`current tree at the end: ${JSON.stringify(currentEnd)} (${JSON.stringify(currentEnd) === JSON.stringify(startedOn.platform) ? "where it started" : "NOT where it started"})`);
}

// ─── Rate limiting ──────────────────────────────────────────────────────────

const writes = log.filter((r) => r.method !== "GET");
const median = (xs: number[]): number => (xs.length ? [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)] : 0);
console.log(
  `\n== requests: ${log.length} (${writes.length} writes); 429: ${log.filter((r) => r.status === 429).length}; 503: ${log.filter((r) => r.status === 503).length}; ` +
    `Retry-After seen: ${log.filter((r) => r.retryAfter).length}; network errors: ${log.filter((r) => r.status === "error").length}; ` +
    `median write ${median(writes.map((r) => r.ms))} ms; median read ${median(log.filter((r) => r.method === "GET").map((r) => r.ms))} ms`,
);
console.log(problems.length ? `\n${problems.length} check(s) failed:\n- ${problems.join("\n- ")}` : "\nEvery check passed.");
process.exit(exitCode || (problems.length ? 1 : 0));
