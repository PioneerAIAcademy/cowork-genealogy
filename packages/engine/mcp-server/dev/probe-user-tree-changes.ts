// Two questions the tree cache and the write check rest on (see probe-user-tree.ts):
//   1. Does a person read name the tree the person is in?
//   2. Does GET /platform/trees/{id}/changes start from a `timestamp`, and does
//      every kind of change name the person it touched?
//
//   npx tsx dev/probe-user-tree.ts setup
//   npx tsx dev/probe-user-tree-changes.ts run
//   npx tsx dev/probe-user-tree.ts cleanup
//
// It writes only to the hidden probe tree `setup` made. Every person is invented
// and deceased. It reads one Family Tree person for comparison and changes none.

import { LOCAL } from "../src/auth/principal.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";
import { fsFetch } from "../src/utils/fs-fetch.js";
import { API, FS, GX, backToFamilyTree, call, ensureOurs, fact, loadState, person, saveState, type State } from "./probe-user-tree.js";

const GXT = "http://gedcomx.org/";
const FT_PERSON = "KNDX-MKG";
const say = (line: string) => console.log(`RESULT ${line}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function create(state: State, key: string, body: unknown): Promise<string> {
  await ensureOurs(state);
  const a = await call(`person:${key}`, "POST", "/platform/tree/persons", { body: { persons: [body] } });
  if (!a.entityId) throw new Error(`person ${key}: ${a.status} ${a.text.slice(0, 200)}`);
  state.persons[key] = a.entityId;
  saveState(state);
  return a.entityId;
}

/** Every place in a person read (body and headers) that could name the person's tree. */
async function whereTheTreeIsNamed(label: string, pid: string, treeId: string | undefined, collectionId: string | undefined): Promise<void> {
  for (const media of [FS, GX]) {
    const res = await fsFetch(LOCAL, `${API}/platform/tree/persons/${pid}`, { headers: { Accept: media, "User-Agent": BROWSER_USER_AGENT } });
    const text = await res.text();
    const body: any = text ? JSON.parse(text) : {};
    const p = body.persons?.[0] ?? {};
    const short = media === FS ? "fs" : "gx";
    say(`${label} (${short}): ${res.status}; person.links.collection=${JSON.stringify(p.links?.collection ?? null)}; top links.collection=${JSON.stringify(body.links?.collection ?? null)}`);
    say(`${label} (${short}): body names the tree id ${treeId}: ${treeId ? text.includes(treeId) : "n/a"}; names the tree's collection id ${collectionId}: ${collectionId ? text.includes(collectionId) : "n/a"}`);
    const hits = [...text.matchAll(/"[^"]*(?:tree|collection)[^"]*"\s*:\s*("[^"]*"|\{[^{}]*\})/gi)].map((m) => m[0].replace(/\s+/g, " ")).filter((h, i, all) => all.indexOf(h) === i);
    say(`${label} (${short}): fields whose name mentions tree or collection: ${JSON.stringify(hits.slice(0, 12))}`);
    const headers = [...res.headers.entries()].filter(([k, v]) => /tree|collection|link|location/i.test(k) || (treeId !== undefined && v.includes(treeId)) || (collectionId !== undefined && v.includes(collectionId)));
    say(`${label} (${short}): headers that could name a tree: ${JSON.stringify(headers)}`);
  }
}

function describe(entry: any): string {
  const text = JSON.stringify(entry);
  const pids = [...new Set([...text.matchAll(/persons\/([A-Z0-9]{4}-[A-Z0-9]{3,4})/g)].map((m) => m[1]))];
  const others = [...new Set([...text.matchAll(/(couple-relationships|child-and-parents-relationships|sources\/descriptions)\/([A-Z0-9-]+)/g)].map((m) => `${m[1]}/${m[2]}`))];
  return `"${entry.title}" at ${entry.updated} persons=${JSON.stringify(pids)} other=${JSON.stringify(others)}`;
}

async function readChanges(state: State, step: string, query: string): Promise<{ status: number; entries: any[]; next: string | null }> {
  const a = await call(step, "GET", `/platform/trees/${state.treeId}/changes${query}`, { media: "application/json" });
  return { status: a.status, entries: a.json?.entries ?? [], next: a.json?.links?.next?.href ?? null };
}

async function run(): Promise<void> {
  const state = loadState();
  const tree = (await call("tree-read", "GET", `/platform/trees/${state.treeId}`)).json?.trees?.[0];
  const father = await create(state, "ch-father", person("Zzprobe Sigma", "Aitestperson", "Male", [fact("Birth", "1800"), fact("Death", "1870")]));
  const mother = await create(state, "ch-mother", person("Zzprobe Tau", "Aitestperson", "Female", [fact("Birth", "1802"), fact("Death", "1872")]));
  const child = await create(state, "ch-child", person("Zzprobe Upsilon", "Aitestperson", "Male", [fact("Birth", "1830"), fact("Death", "1900")]));
  const spare = await create(state, "ch-spare", person("Zzprobe Phi", "Aitestperson", "Female", [fact("Birth", "1835"), fact("Death", "1905")]));
  await backToFamilyTree();

  // 1. Does a person read name its tree?
  await whereTheTreeIsNamed("user-tree person", father, state.treeId, tree?.collectionId);
  await whereTheTreeIsNamed("Family Tree person", FT_PERSON, state.treeId, tree?.collectionId);

  // 2. The change list.
  const all = await readChanges(state, "changes-all", "");
  say(`changes, no timestamp: ${all.status}, ${all.entries.length} entries, next=${all.next}`);
  say(`an entry's keys: ${JSON.stringify(Object.keys(all.entries[0] ?? {}))}`);
  say(`first entry: ${JSON.stringify(all.entries[0] ?? null).slice(0, 700)}`);

  await sleep(3000);
  const mark = Date.now();
  await sleep(3000);

  const steps: [string, () => Promise<unknown>][] = [
    ["a fact added (father)", () => call("k-fact-add", "POST", `/platform/tree/persons/${father}`, { body: { persons: [{ facts: [fact("Occupation", "1850", undefined, "Weaver")] }] } })],
    ["a name changed (mother)", async () => {
      const name = (await call("k-name-read", "GET", `/platform/tree/persons/${mother}`)).json?.persons?.[0]?.names?.[0];
      return call("k-name-change", "POST", `/platform/tree/persons/${mother}`, {
        body: { persons: [{ names: [{ id: name.id, type: name.type, preferred: true, nameForms: [{ fullText: "Zzprobe Tauchanged Aitestperson", parts: [{ type: GXT + "Given", value: "Zzprobe Tauchanged" }, { type: GXT + "Surname", value: "Aitestperson" }] }] }] }] },
      });
    }],
    ["a couple added (father, mother)", () => call("k-couple", "POST", "/platform/tree/relationships", { body: { relationships: [{ type: GXT + "Couple", person1: { resource: father }, person2: { resource: mother }, facts: [fact("Marriage", "1828")] }] } })],
    ["a parent-child added (child, father)", () => call("k-parent", "POST", "/platform/tree/relationships", { body: { childAndParentsRelationships: [{ child: { resource: child }, parent1: { resource: father } }] } })],
    ["a note added (child)", () => call("k-note", "POST", `/platform/tree/persons/${child}/notes`, { media: GX, body: { persons: [{ notes: [{ subject: "Probe note", text: "A note." }] }] } })],
    ["a source attached and tagged (mother)", async () => {
      const src = await call("k-source", "POST", "/platform/sources/descriptions", { media: GX, body: { sourceDescriptions: [{ about: "https://www.familysearch.org/ark:/61903/1:1:QVS9-DHDB", titles: [{ value: "Probe source" }], citations: [{ value: "Probe citation." }] }] } });
      if (!src.entityId) return src;
      state.sources.push(src.entityId);
      saveState(state);
      return call("k-attach", "POST", `/platform/tree/persons/${mother}`, { media: GX, body: { persons: [{ sources: [{ description: `${API}/platform/sources/descriptions/${src.entityId}`, tags: [{ resource: GXT + "Birth" }] }] }] } });
    }],
    ["a fact deleted (child)", async () => {
      const death = ((await call("k-fact-read", "GET", `/platform/tree/persons/${child}`)).json?.persons?.[0]?.facts ?? []).find((f: any) => f.type === GXT + "Death");
      return call("k-fact-delete", "DELETE", `/platform/tree/persons/${child}/conclusions/${death.id}`, { reason: "probe" });
    }],
    ["a person deleted (spare)", () => call("k-person-delete", "DELETE", `/platform/tree/persons/${spare}`, { reason: "probe" })],
  ];
  const names: Record<string, string> = { [father]: "father", [mother]: "mother", [child]: "child", [spare]: "spare" };
  for (const [label, act] of steps) {
    const before = (await readChanges(state, "changes-before", "")).entries.length;
    const a: any = await act();
    await sleep(1500);
    const after = await readChanges(state, "changes-after", "");
    const added = after.entries.slice(before);
    say(`${label}: write ${a?.status}; ${added.length} new change(s): ${added.map((e) => describe(e).replace(/[A-Z0-9]{4}-[A-Z0-9]{3,4}/g, (id) => names[id] ?? id)).join(" | ") || "none"}`);
  }

  const total = (await readChanges(state, "changes-total", "")).entries.length;
  for (const [label, query] of [
    ["timestamp in milliseconds", `?timestamp=${mark}`],
    ["timestamp in seconds", `?timestamp=${Math.floor(mark / 1000)}`],
    ["timestamp as ISO text", `?timestamp=${encodeURIComponent(new Date(mark).toISOString())}`],
    ["from in milliseconds", `?from=${mark}`],
  ] as const) {
    const r = await readChanges(state, "changes-since", query);
    const oldest = r.entries[0]?.updated;
    say(`changes with ${label}: ${r.status}, ${r.entries.length} of ${total} entries; oldest ${oldest} (${oldest ? (Number(oldest) >= mark ? "after" : "BEFORE") : "n/a"} the mark ${mark})`);
  }
}

/** READ-ONLY, after `run`: which people each change entry names, and where a person read carries its tree. */
async function inspect(): Promise<void> {
  const state = loadState();
  const names: Record<string, string> = Object.fromEntries(Object.entries(state.persons).map(([k, v]) => [v, k]));
  const res = await fsFetch(LOCAL, `${API}/platform/trees/${state.treeId}/changes`, { headers: { Accept: "application/json", "User-Agent": BROWSER_USER_AGENT } });
  const entries: any[] = (await res.json())?.entries ?? [];
  for (const e of entries) {
    const ids = [...new Set(JSON.stringify(e).match(/[A-Z0-9]{4}-[A-Z0-9]{3,4}/g) ?? [])].filter((id) => !JSON.stringify(e.contributors ?? []).includes(id));
    const content = e.content?.gedcomx ?? {};
    say(`"${e.title}": names ${JSON.stringify(ids.map((id) => names[id] ?? id))}; content ${JSON.stringify(Object.keys(content))}; object ${JSON.stringify((e.changeInfo ?? []).map((c: any) => String(c.objectType).split("/").pop()))}`);
  }
  const found: string[] = [];
  const walk = (o: any, path: string): void => {
    if (Array.isArray(o)) o.forEach((v, i) => walk(v, `${path}[${i}]`));
    else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) (k === "treeId" ? found.push(`${path}.${k}=${v}`) : walk(v, `${path}.${k}`));
  };
  for (const [label, pid] of [["user-tree person", state.persons["ch-father"]], ["Family Tree person", FT_PERSON]] as const) {
    found.length = 0;
    const r = await fsFetch(LOCAL, `${API}/platform/tree/persons/${pid}`, { headers: { Accept: FS, "User-Agent": BROWSER_USER_AGENT } });
    walk(await r.json(), "");
    say(`${label}: treeId at ${JSON.stringify(found)}`);
  }
}

(process.argv[2] === "inspect" ? inspect() : run()).catch(async (e) => {
  console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
  await backToFamilyTree();
  process.exitCode = 1;
});
