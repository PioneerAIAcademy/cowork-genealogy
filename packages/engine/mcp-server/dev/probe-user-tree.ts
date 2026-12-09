// Live probe of FamilySearch User Trees on PRODUCTION, with the signed-in user's
// own account: what a private research tree can hold and which calls work.
//
//   npx tsx dev/probe-user-tree.ts setup     # account check, group, tree
//   npx tsx dev/probe-user-tree.ts people    # invented deceased people, family, note, source
//   npx tsx dev/probe-user-tree.ts cleanup   # sources, group and tree deleted; session back on Family Tree
//
// It WRITES. Every person it creates is invented and deceased, in one tree named
// "AI Research probe" that is never un-hidden, and `cleanup` deletes all of it.
// A person create lands in the session's CURRENT tree, so `ensureOurs` sets the
// tree and reads it back before every create. Writes are never retried: a second
// send of a create that landed makes a duplicate.
//
// State (the ids created) and the request log are `probe-user-tree-*.out.json`
// beside this script, which git ignores: the log holds live account data.
// Sibling scripts: `probe-user-tree-checks.ts` (what can be changed),
// `probe-user-tree-tags.ts` (source tags), `probe-user-tree-open.ts` (the
// follow-up items), `probe-user-tree-living.ts` (the living flag),
// `probe-user-tree-review.ts` (a public tree to look at on the website). Spec: docs/specs/user-tree-tools-spec.md.
//
// RESULTS — production, 2026-12-08, the engine's own app key and a user's own
// sign-in on an account with no user trees. Two trees were made and deleted.
//
// Trees and the session's current tree
// - GET /platform/groups answered 204 on an account with no group. Read once on
//   another account, by hand and not by these scripts, it listed 10 groups, each
//   with a `name` and one id in `treeIds`. Its other fields are not recorded.
// - POST /platform/groups then POST /platform/trees ({name, groupIds}) made a
//   tree that reads hidden: true, private: true, ownerAccess "CompanyApps".
// - POST /platform/trees/{id} with the tree's own object plus hidden: false,
//   private: false and a startingPersonId un-hid it; allAccess still read "None".
// - Only two calls follow the current tree: creating a NEW person, and the bulk
//   read `?pids=` (204 with a 403 "Forbidden" warning for a person of another
//   tree). With GLOBAL selected, all of these worked on user-tree people: a read
//   by id, adding a fact, adding a note, creating a couple, ancestry, the tree's
//   person list and change history. With the user tree selected, a Family Tree
//   read by id and a Family Tree search worked.
// - GET and POST /platform/trees/current read and set the selection. The
//   website's session service (src/utils/session-tree.ts) reported the same
//   selection: the tree's id after the platform call selected it, and "PRIVATE"
//   where the platform said "GLOBAL".
// - GET /platform/trees/{id}/persons needs Accept: application/json (406 for
//   the two FamilySearch media types) and returns ids only.
// - `person_read` (personReadTool) read a user-tree person as it is.
// - DELETE /platform/groups/{id} answered 204 and the tree then 410; its people
//   answered 200 for some seconds and 403 "restricted by tree access" after.
//
// People, facts, names
// - A person create returns its id in X-Entity-Id. Fact and name ids are UUIDs.
// - A fact update by id keeps the id. A second Birth with no id REPLACES the
//   first under the same id. A repeat of an identical Residence answered 200 and
//   added nothing. Standard `Occupation` and custom `data:,Will` were stored.
// - DELETE .../conclusions/{id} answered 204 with or without X-Reason.
// - `living` follows the Death fact: deleting it made the person living,
//   `{living: false}` alone on an update changed nothing, and a Death fact with
//   no date or place made the person deceased.
// - A fact's `attribution.changeMessage` is kept per fact (two facts in one
//   call each kept their own), at create and at update, on names and on a
//   couple's marriage fact; 2,000 code points at most; an update that sends
//   none erases it; a merge kept it.
// - A place sent as text alone is stored with a "Invalid place reference"
//   warning; sent as {original, description: <.../platform/places/description/
//   <rep id>>} it is stored standardized with no warning, and `original` may
//   differ from the standard name.
//
// Relationships
// - A child-and-parents record with one parent was created, and a POST to it
//   with {parent2: {resource: <id>}} added the second.
// - Notes on a child-and-parents record need the FamilySearch media type (the
//   GEDCOM X type answered 415); couple notes took the GEDCOM X type.
// - DELETE of a couple and of a person answered 204; both then read 410.
// - POST .../persons/{pid}/merges/{dpid} with the analysis' duplicateResources
//   as resourcesToCopy answered 204; the duplicate left the tree's person list.
// - A `tree-person-references` entry ({treePerson: {resourceId: <Family Tree
//   id>}}) was stored on a person update, came back on the person read, put
//   nothing on the Family Tree person, and was deleted by its own id.
//
// Notes
// - A note needs a subject (400 without) and holds 10,240 code points of text
//   (400 beyond). Update by id answered 204 and kept the id; delete answered 204.
// - A person read carries no notes; they come from .../persons/{pid}/notes.
//
// Sources and tags
// - A source description keeps titles, citations and about; attaching it is a
//   POST to the person (or to .../couple-relationships/{id}/source-references).
// - Tags by TYPE were stored for Name, Gender, Birth, Christening, Death and
//   Burial (http://gedcomx.org/...), in the attach call or on an update of the
//   reference, with or without such a fact on the person. Any other type
//   answered 400.
// - Tags by ID ({conclusionId: <id>}, no `resource`) were stored for a
//   Residence, an Occupation, a custom fact, an alternate name, and a couple's
//   Marriage fact. A Birth and the preferred name by id answered 400 "invalid
//   affectedConclusionIds".
// - The tags sent replace the reference's whole list; [] clears it. Tags come
//   back on the person read. A tag survives an update of its fact and is left
//   behind when the fact is deleted.
// - A tag made on the website for a Residence read back as {conclusionId}.
// - On 13 real Family Tree people, 220 source references carried only the six
//   type tags.
//
// Follow-up, same day (`probe-user-tree-open.ts`)
// - A `tree-person-references` entry sent IN a person create answered 201 and
//   stored nothing; on an update it is stored (above).
// - A person create whose Residence had a date and neither place nor value was
//   refused whole (400, "new fact conclusion must include required fields"); the
//   person id its error named then read 404.
// - The tree's person list showed a new person at the first look, 0.8 s after
//   the create answered.
// - A tag by id sent in the attach call was stored.
// - The bulk read returned names, facts with ids, `tree-person-references` and
//   relationships, and source references WITHOUT their tags.
// - A source was attached to a child-and-parents record (201, FamilySearch media
//   type) and read back from .../sources.
// - DELETE .../child-and-parents-relationships/{id}/parent2 removed one parent
//   of two (204). On a record with one parent it answered 400, as did /mother.
//   A POST with parent2 null or empty answered 204 and changed nothing.
// - DELETE of a child-and-parents record answered 204, then 410.
// - Standard fact types stored: BarMitzvah, Caste, Christening, Clan, Cremation,
//   Ethnicity, Immigration, MilitaryService, Nationality, Naturalization,
//   Occupation, PhysicalDescription, Religion, Residence, Stillbirth, and
//   http://familysearch.org/v1/LifeSketch. Refused (400): Adoption, Baptism,
//   Census, Citizenship, Confirmation, Education, Emigration, LandTransaction,
//   NumberOfChildren, NumberOfMarriages, Ordination, Probate, Property,
//   Retirement, Will.
// - A merge copying the analysis' duplicateResources: the survivor gained the
//   duplicate's note, its couple and its child record, and the Burial fact it
//   lacked. Conflicting facts, and a source both people cited, kept the
//   survivor's side (the duplicate's Burial tag on that source was lost). The
//   duplicate left the tree's person list.
// - GET /platform/trees/{id}/changes listed changes oldest first, with a next
//   link.
// - A Family Tree person's record matches answered 200 with either tree selected.
// - Six timed writes took a median of 132 ms.
// - A couple stored Marriage, Divorce, Annulment, CommonLawMarriage, and
//   http://familysearch.org/v1/LivedTogether and .../CoupleNeverHadChildren. It
//   refused (400) Engagement, MarriageBanns, MarriageContract, MarriageLicense,
//   MarriageNotice, Separation, DivorceFiling, DomesticPartnership, CivilUnion,
//   NumberOfChildren, and a custom fact (data:,Engagement). A second Marriage
//   with no id was added beside the first.
// - A couple refused (400, "Failed to read request") a custom fact in every
//   shape sent: Engagement with a date, a value, a date and value, a date and
//   place, and all three; Marriage%20Settlement; Banns; Separation; and the
//   GEDCOM X type. The same fact on a person answered 200. A couple CREATED with
//   a custom fact answered 400 and the couple was there afterwards, with no
//   facts (`probe-user-tree-open.ts coupleCustom`; the read after it was first
//   run by hand).
// - A person created with `living: true`, and one created with no `living`,
//   read living. The living person took a changed fact, a custom fact, a note
//   and a source tagged to Birth, and still read living. Two living people as a
//   couple, a living child of a deceased parent and a living child of two
//   living parents each answered 201 (`probe-user-tree-living.ts write`).
// - Each person fact type above was sent once, with a date and a value, and
//   read back from the person.
// - `living: false` sent in a create was kept with a Birth only, a Burial only
//   and no facts at all (`probe-user-tree-open.ts refused`), and stayed false
//   when a fact was added, changed or deleted and when the Burial was deleted
//   (`probe-user-tree-living.ts`). A Death fact added and then deleted left the
//   person living.
// - Family Tree returned the signed-in user's own LIVING person in full: 200,
//   `living: true`, a name and a fact, and `readPerson` passed them on
//   (`probe-user-tree-living.ts own`, read-only). The account has no relatives
//   in Family Tree, so a living relative was not read.
// - A read of a user-tree person names their tree:
//   `persons[0].personInfo[0].treeId`, in both media types. A read of a Family
//   Tree person carries no `treeId`. The `collection` link is the same generic
//   one on both and names no tree (`probe-user-tree-changes.ts`).
// - GET /platform/trees/{id}/changes?timestamp=<epoch ms> returned only the
//   changes after it (9 of 29). The same number in seconds returned all 29, ISO
//   text answered 400, and `from=` answered 500. An entry's `updated` is epoch
//   ms. Each of these made one entry naming the people it touched (a couple
//   made two, one for its Marriage): a fact added, a name changed, a couple
//   created (both people), a child-and-parents record created (child and
//   parent), a note added, a source reference added, a fact deleted, a person
//   deleted. Not sent: a website edit, a relationship removed, a note changed,
//   a merge.
// - A person created in the probe tree and read at once (100 ms later) already
//   carried the tree's id. A person created with Family Tree selected carried
//   no `treeId`, at once and again later; DELETE of that person answered 204
//   and they then read 410 (`probe-user-tree-changes.ts familyTree`, the one
//   step that writes to Family Tree: one invented deceased person, deleted).
// - The note limit (10,240) and the reason limit (2,000) are FamilySearch's own
//   numbers, from its error text ("code point size must be between 0 and …"),
//   not the sizes these scripts sent.
//
// Not measured: a read of a living Family Tree person other than the user's own,
// what GET /platform/groups lists for a group the user does not own, how many ids
// one bulk read takes, the tree limit, and rate limiting.

import { readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { LOCAL } from "../src/auth/principal.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";
import { fsFetch, fsFetchWithTimeout } from "../src/utils/fs-fetch.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const STATE_PATH = join(HERE, "probe-user-tree-state.out.json");
export const LOG_PATH = join(HERE, "probe-user-tree-log.out.json");

export const API = "https://api.familysearch.org";
export const FS = "application/x-fs-v1+json";
export const GX = "application/x-gedcomx-v1+json";
export const TREE_NAME = "AI Research probe";
const GXT = "http://gedcomx.org/";
const PAUSE_MS = 700;

export interface State {
  groupId?: string;
  treeId?: string;
  persons: Record<string, string>;
  couples: Record<string, string>;
  parents: Record<string, string>;
  sources: string[];
  notes: Record<string, string>;
  misc: Record<string, unknown>;
}

export function loadState(): State {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, "utf-8")) as State;
  return { persons: {}, couples: {}, parents: {}, sources: [], notes: {}, misc: {} };
}

export function saveState(state: State): void {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf-8");
}

export interface Answer {
  status: number;
  warning: string | null;
  entityId: string | null;
  location: string | null;
  json: any;
  text: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One request, logged. GETs may retry; anything else is sent exactly once. */
export async function call(
  step: string,
  method: string,
  path: string,
  opts: { body?: unknown; media?: string; reason?: string; raw?: boolean } = {},
): Promise<Answer> {
  const media = opts.media ?? FS;
  const headers: Record<string, string> = { Accept: media, "User-Agent": BROWSER_USER_AGENT };
  if (opts.body !== undefined) headers["Content-Type"] = media;
  if (opts.reason) headers["X-Reason"] = opts.reason;
  const init: RequestInit = { method, headers };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  const url = path.startsWith("http") ? path : API + path;

  let answer: Answer;
  try {
    const res = method === "GET" ? await fsFetch(LOCAL, url, init) : await fsFetchWithTimeout(LOCAL, url, init, 60_000);
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    answer = {
      status: res.status,
      warning: res.headers.get("warning"),
      entityId: res.headers.get("x-entity-id"),
      location: res.headers.get("location"),
      json,
      text,
    };
  } catch (e) {
    answer = { status: 0, warning: null, entityId: null, location: null, json: null, text: e instanceof Error ? e.message : String(e) };
  }

  const sentChars = opts.body === undefined ? 0 : JSON.stringify(opts.body).length;
  appendFileSync(
    LOG_PATH,
    JSON.stringify({
      at: new Date().toISOString(),
      step,
      method,
      path,
      media,
      sent: sentChars > 4000 ? `<${sentChars} chars>` : opts.body ?? null,
      status: answer.status,
      warning: answer.warning,
      entityId: answer.entityId,
      location: answer.location,
      answer: answer.text.length > 6000 ? answer.text.slice(0, 6000) + `…<${answer.text.length} chars>` : answer.text,
    }) + "\n",
    "utf-8",
  );
  const short = answer.text.replace(/\s+/g, " ").slice(0, 160);
  console.log(
    `[${step}] ${method} ${path.replace(API, "")} -> ${answer.status}` +
      (answer.entityId ? ` id=${answer.entityId}` : "") +
      (answer.warning ? ` WARNING=${answer.warning}` : "") +
      (answer.status >= 400 || answer.status === 0 ? ` | ${short}` : ""),
  );
  await sleep(PAUSE_MS);
  return answer;
}

export async function currentTree(): Promise<string | undefined> {
  const a = await call("current-tree", "GET", "/platform/trees/current");
  return a.json?.trees?.[0]?.id;
}

/** Select our tree and confirm FamilySearch agrees, or throw before anything is created. */
export async function ensureOurs(state: State): Promise<void> {
  if (!state.treeId) throw new Error("No probe tree recorded: run `setup` first.");
  const set = await call("select-tree", "POST", "/platform/trees/current", { body: { trees: [{ id: state.treeId }] } });
  if (set.status >= 400 || set.status === 0) throw new Error(`Could not select the probe tree: ${set.status}`);
  const got = await currentTree();
  if (got !== state.treeId) {
    throw new Error(`Current tree is ${got}, not ${state.treeId}: refusing to create anything.`);
  }
}

export async function backToFamilyTree(): Promise<void> {
  await call("select-global", "POST", "/platform/trees/current", { body: { trees: [{ id: "GLOBAL" }] } });
  console.log(`current tree is now ${await currentTree()}`);
}

export function person(given: string, surname: string, sex: "Male" | "Female", facts: unknown[]): unknown {
  return {
    living: false,
    gender: { type: GXT + sex },
    names: [
      {
        type: GXT + "BirthName",
        preferred: true,
        nameForms: [
          {
            fullText: `${given} ${surname}`,
            parts: [
              { type: GXT + "Given", value: given },
              { type: GXT + "Surname", value: surname },
            ],
          },
        ],
      },
    ],
    facts,
  };
}

export const fact = (type: string, date?: string, place?: string, value?: string): unknown => ({
  type: type.startsWith("data:") ? type : GXT + type,
  ...(date ? { date: { original: date } } : {}),
  ...(place ? { place: { original: place } } : {}),
  ...(value ? { value } : {}),
});

async function createPerson(state: State, key: string, body: unknown): Promise<string | undefined> {
  if (state.persons[key]) return state.persons[key];
  await ensureOurs(state);
  const a = await call(`person:${key}`, "POST", "/platform/tree/persons", { body: { persons: [body] } });
  const id = a.entityId ?? a.location?.replace(/\/$/, "").split("/").pop();
  if (a.status < 400 && a.status !== 0 && id) {
    state.persons[key] = id;
    saveState(state);
  }
  return id ?? undefined;
}

async function setup(): Promise<void> {
  const state = loadState();
  const me = await call("who", "GET", "/platform/users/current");
  const user = me.json?.users?.[0];
  console.log(`signed in as: ${user?.displayName ?? "?"} (${user?.id ?? "?"}), person ${user?.personId ?? "?"}`);
  console.log(`current tree: ${await currentTree()}`);
  const groups = await call("groups", "GET", "/platform/groups");
  console.log(`groups before: ${groups.status === 204 ? 0 : (groups.json?.groups ?? []).length}`);

  if (!state.groupId) {
    const g = await call("create-group", "POST", "/platform/groups", {
      body: { groups: [{ name: TREE_NAME, description: TREE_NAME }] },
    });
    if (g.status >= 400 || !g.entityId) throw new Error("Group not created; stopping.");
    state.groupId = g.entityId;
    saveState(state);
  }
  if (!state.treeId) {
    const t = await call("create-tree", "POST", "/platform/trees", {
      body: { trees: [{ name: TREE_NAME, description: TREE_NAME, groupIds: [state.groupId] }] },
    });
    if (t.status >= 400 || !t.entityId) throw new Error("Tree not created; stopping.");
    state.treeId = t.entityId;
    saveState(state);
  }
  let linked = false;
  for (let i = 0; i < 8 && !linked; i++) {
    const g = await call("group-read", "GET", `/platform/groups/${state.groupId}`);
    linked = (g.json?.groups?.[0]?.treeIds ?? []).includes(state.treeId);
    if (!linked) await sleep(2500);
  }
  console.log(`tree ${state.treeId} linked to group ${state.groupId}: ${linked}`);
  const tree = await call("tree-read", "GET", `/platform/trees/${state.treeId}`);
  console.log(`tree as created: ${JSON.stringify(tree.json?.trees?.[0] ?? null)}`);
  if (!linked) throw new Error("The tree never linked to its group: run `cleanup` and start again.");
}

async function people(): Promise<void> {
  const state = loadState();
  await ensureOurs(state);

  const father = await createPerson(
    state,
    "father",
    person("Zzprobe Alpha", "Aitestperson", "Male", [
      fact("Birth", "3 Feb 1801", "Boston, Suffolk, Massachusetts, United States"),
      fact("Death", "1870", "Boston, Suffolk, Massachusetts, United States"),
      fact("Residence", "1850", "Boston, Suffolk, Massachusetts, United States"),
      fact("data:,Will", "12 Mar 1869", "Boston, Suffolk, Massachusetts, United States", "left the farm to his son"),
    ]),
  );
  const mother = await createPerson(
    state,
    "mother",
    person("Zzprobe Beta", "Aitestperson", "Female", [fact("Birth", "1805"), fact("Death", "1880")]),
  );
  const child = await createPerson(
    state,
    "child",
    person("Zzprobe Gamma", "Aitestperson", "Male", [fact("Birth", "1830"), fact("Death", "1899")]),
  );
  await createPerson(
    state,
    "duplicate",
    person("Zzprobe Alpha", "Aitestperson", "Male", [
      fact("Birth", "1801", "Boston, Massachusetts"),
      fact("Burial", "1870", "Boston, Massachusetts"),
    ]),
  );
  await createPerson(state, "spare", person("Zzprobe Delta", "Aitestperson", "Female", [fact("Birth", "1832")]));
  console.log(`people: ${JSON.stringify(state.persons)}`);
  if (!father || !mother || !child) throw new Error("A person was not created; stopping before relationships.");

  // Where did they land? Each read is by id, then the tree's own list, then a bulk read.
  const one = await call("read-father", "GET", `/platform/tree/persons/${father}`);
  const p = one.json?.persons?.[0];
  console.log(`father reads back: living=${p?.living} facts=${JSON.stringify((p?.facts ?? []).map((f: any) => [f.id, f.type, f.date?.original, f.date?.formal, f.place?.original, f.value]))}`);
  console.log(`father identifiers: ${JSON.stringify(p?.identifiers ?? null)} links: ${Object.keys(p?.links ?? {}).join(",")}`);
  await call("tree-persons-fs", "GET", `/platform/trees/${state.treeId}/persons`);
  await call("tree-persons-gx", "GET", `/platform/trees/${state.treeId}/persons`, { media: GX });
  await call("tree-persons-json", "GET", `/platform/trees/${state.treeId}/persons`, { media: "application/json" });
  const bulk = await call("bulk-read", "GET", `/platform/tree/persons?pids=${Object.values(state.persons).join(",")}`);
  console.log(`bulk read persons: ${(bulk.json?.persons ?? []).length}; top-level keys: ${Object.keys(bulk.json ?? {}).join(",")}`);

  if (!state.couples.parents) {
    const c = await call("couple", "POST", "/platform/tree/relationships", {
      body: {
        relationships: [
          {
            type: GXT + "Couple",
            person1: { resource: father },
            person2: { resource: mother },
            facts: [fact("Marriage", "1828", "Boston, Suffolk, Massachusetts, United States")],
          },
        ],
      },
    });
    if (c.status < 400 && c.entityId) state.couples.parents = c.entityId;
    saveState(state);
  }
  if (!state.parents.child) {
    const r = await call("child-one-parent", "POST", "/platform/tree/relationships", {
      body: { childAndParentsRelationships: [{ child: { resource: child }, parent1: { resource: father } }] },
    });
    if (r.status < 400 && r.entityId) state.parents.child = r.entityId;
    saveState(state);
  }

  if (!state.notes.father) {
    const n = await call("note", "POST", `/platform/tree/persons/${father}/notes`, {
      media: GX,
      body: { persons: [{ notes: [{ subject: "Parents: candidates", text: "Probe note. Two candidate fathers; one ruled out." }] }] },
    });
    const listed = await call("notes-read", "GET", `/platform/tree/persons/${father}/notes`, { media: GX });
    const notes = listed.json?.persons?.[0]?.notes ?? [];
    console.log(`notes read back: ${JSON.stringify(notes)}`);
    const id = n.entityId ?? notes[0]?.id;
    if (id) state.notes.father = id;
    saveState(state);
  }

  if (state.sources.length === 0) {
    const s = await call("source-create", "POST", "/platform/sources/descriptions", {
      media: GX,
      body: {
        sourceDescriptions: [
          {
            about: "https://www.familysearch.org/ark:/61903/1:1:QVS9-DHDB",
            titles: [{ value: "Probe source: a census record" }],
            citations: [{ value: "Probe citation text, 1850 census, Boston." }],
          },
        ],
      },
    });
    if (s.status < 400 && s.entityId) {
      state.sources.push(s.entityId);
      saveState(state);
      await call("source-attach", "POST", `/platform/tree/persons/${father}`, {
        media: GX,
        body: { persons: [{ sources: [{ description: `${API}/platform/sources/descriptions/${s.entityId}` }] }] },
      });
      const back = await call("sources-read", "GET", `/platform/tree/persons/${father}/sources`, { media: GX });
      console.log(`sources on father: ${JSON.stringify((back.json?.sourceDescriptions ?? []).map((d: any) => [d.id, d.about, d.titles?.[0]?.value, d.citations?.[0]?.value]))}`);
      console.log(`source refs on father: ${JSON.stringify(back.json?.persons?.[0]?.sources ?? null)}`);
    }
  }
  await backToFamilyTree();
}

async function cleanup(): Promise<void> {
  const state = loadState();
  for (const sid of state.sources) {
    await call("source-delete", "DELETE", `/platform/sources/descriptions/${sid}`, { media: GX, reason: "probe cleanup" });
  }
  if (state.groupId) {
    let status = 0;
    for (let i = 0; i < 4; i++) {
      status = (await call("group-delete", "DELETE", `/platform/groups/${state.groupId}`, { reason: "probe cleanup" })).status;
      if (status !== 423) break;
      await sleep(20_000);
    }
    console.log(`group delete answered ${status}`);
  }
  if (state.treeId) {
    const t = await call("tree-after", "GET", `/platform/trees/${state.treeId}`);
    if (t.status !== 410 && t.status !== 404) {
      await call("tree-delete", "DELETE", `/platform/trees/${state.treeId}`, { reason: "probe cleanup" });
      await call("tree-after-2", "GET", `/platform/trees/${state.treeId}`);
    }
  }
  for (const [key, pid] of Object.entries(state.persons)) {
    const p = await call(`person-after:${key}`, "GET", `/platform/tree/persons/${pid}`);
    console.log(`person ${key} ${pid} after cleanup: ${p.status}`);
  }
  await backToFamilyTree();
  const groups = await call("groups-after", "GET", "/platform/groups");
  console.log(`groups after: ${groups.status === 204 ? 0 : (groups.json?.groups ?? []).length}`);
}

/** READ-ONLY, a minute after `cleanup`: are the people, the tree and the group really gone? */
async function after(): Promise<void> {
  const state = loadState();
  for (const [key, pid] of Object.entries(state.persons)) {
    const a = await call(`after:${key}`, "GET", `/platform/tree/persons/${pid}`);
    const p = a.json?.persons?.[0];
    console.log(`${key} ${pid}: ${a.status}${p ? ` name=${p.display?.name} facts=${(p.facts ?? []).length}` : ""}`);
  }
  if (state.treeId) await call("after:tree", "GET", `/platform/trees/${state.treeId}`);
  if (state.treeId) await call("after:tree-list", "GET", `/platform/trees/${state.treeId}/persons`, { media: "application/json" });
  const groups = await call("after:groups", "GET", "/platform/groups");
  console.log(`groups: ${groups.status === 204 ? 0 : (groups.json?.groups ?? []).length}; current tree: ${await currentTree()}`);
}

const PHASES: Record<string, () => Promise<void>> = { setup, people, cleanup, after };

async function main(): Promise<void> {
  const phase = process.argv[2] ?? "";
  const run = PHASES[phase];
  if (!run) {
    console.error(`Usage: probe-user-tree.ts ${Object.keys(PHASES).join("|")}`);
    process.exitCode = 2;
    return;
  }
  try {
    await run();
  } catch (e) {
    console.error(`STOPPED: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && process.argv[1].endsWith("probe-user-tree.ts")) void main();
