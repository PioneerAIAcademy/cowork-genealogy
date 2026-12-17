// Does a person created `living: false` with no Death fact STAY deceased when a
// fact is later added, changed or removed? Run after `probe-user-tree-open.ts
// refused`, which makes the three people this reads (see probe-user-tree.ts).
//
//   npx tsx dev/probe-user-tree-living.ts
//
// `own` is separate and read-only: what Family Tree returns for the signed-in
// user's own LIVING person, raw and through `readPerson`. It prints counts and
// flags only, and writes nothing to the probe log: the person is real.
//
//   npx tsx dev/probe-user-tree-living.ts own
//
// `write` asks whether a LIVING person can be created and written to on a user
// tree: created with `living: true` and with no `living` at all, then given a
// changed fact, a custom fact, a note, a tagged source, a spouse, a deceased
// parent and a living child. Run after `probe-user-tree.ts setup`, and run
// `probe-user-tree.ts cleanup` after it. The people are invented.
//
//   npx tsx dev/probe-user-tree-living.ts write

import { LOCAL } from "../src/auth/principal.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";
import { readPerson } from "../src/tools/person-read.js";
import { fsFetch } from "../src/utils/fs-fetch.js";
import { API, FS, GX, backToFamilyTree, call, ensureOurs, fact, loadState, person, saveState } from "./probe-user-tree.js";

const GXT = "http://gedcomx.org/";

async function main(): Promise<void> {
  const state = loadState();
  const read = async (pid: string, step: string) => (await call(step, "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0];
  const say = (line: string) => console.log(`RESULT ${line}`);

  const a = state.persons["birth-only"];
  await call("add-fact", "POST", `/platform/tree/persons/${a}`, { body: { persons: [{ facts: [fact("Occupation", "1860", undefined, "Weaver")] }] } });
  let p = await read(a, "after-add");
  say(`birth-only person after an Occupation fact is added: living=${p?.living}`);
  const birth = (p?.facts ?? []).find((f: any) => f.type === GXT + "Birth");
  await call("change-fact", "POST", `/platform/tree/persons/${a}`, { body: { persons: [{ facts: [{ id: birth.id, type: birth.type, date: { original: "1833" } }] }] } });
  say(`after its Birth is changed: living=${(await read(a, "after-change"))?.living}`);
  const occ = ((await read(a, "before-delete"))?.facts ?? []).find((f: any) => f.type === GXT + "Occupation");
  await call("delete-fact", "DELETE", `/platform/tree/persons/${a}/conclusions/${occ.id}`, { reason: "probe" });
  say(`after the Occupation is deleted: living=${(await read(a, "after-delete"))?.living}`);

  const b = state.persons["burial-only"];
  const burial = ((await read(b, "burial-read"))?.facts ?? []).find((f: any) => f.type === GXT + "Burial");
  await call("delete-burial", "DELETE", `/platform/tree/persons/${b}/conclusions/${burial.id}`, { reason: "probe" });
  say(`burial-only person after its Burial is deleted: living=${(await read(b, "after-burial-delete"))?.living}`);

  const c = state.persons["no-facts"];
  await call("add-death", "POST", `/platform/tree/persons/${c}`, { body: { persons: [{ facts: [fact("Death", "1900")] }] } });
  const death = ((await read(c, "death-read"))?.facts ?? []).find((f: any) => f.type === GXT + "Death");
  await call("delete-death", "DELETE", `/platform/tree/persons/${c}/conclusions/${death.id}`, { reason: "probe" });
  say(`no-facts person after a Death is added and then deleted: living=${(await read(c, "after-death-delete"))?.living}`);
}

/** Read-only: the signed-in user's own living Family Tree person, raw and through `readPerson`. */
async function own(): Promise<void> {
  const say = (line: string) => console.log(`RESULT ${line}`);
  const headers = { Accept: FS, "User-Agent": BROWSER_USER_AGENT };
  const me = await fsFetch(LOCAL, `${API}/platform/users/current`, { headers });
  const pid: string | undefined = (await me.json())?.users?.[0]?.personId;
  if (!pid) return say(`users/current answered ${me.status} with no tree person`);
  const res = await fsFetch(LOCAL, `${API}/platform/tree/persons/${pid}?relatives=true`, { headers, redirect: "manual" });
  const body: any = res.status === 200 ? await res.json() : null;
  const persons: any[] = body?.persons ?? [];
  const self = persons.find((p) => p.id === pid);
  const named = (p: any) => Boolean(p?.names?.[0]?.nameForms?.[0]?.fullText);
  say(`raw read of the user's own person: ${res.status} living=${self?.living} named=${named(self)} facts=${(self?.facts ?? []).length}`);
  const others = persons.filter((p) => p.id !== pid);
  say(`relatives in that read: ${others.length}, living ${others.filter((p) => p.living).length}, living and named ${others.filter((p) => p.living && named(p)).length}`);
  const out = (await readPerson(pid, { relativeSources: false }, LOCAL)).result;
  const first = out.persons[0];
  say(`readPerson: living=${first?.living} named=${Boolean(first?.names?.[0]?.given || first?.names?.[0]?.surname)} facts=${(first?.facts ?? []).length} persons=${out.persons.length}`);
}

/** Can a living person be created on a user tree, and take facts, a note, a source and relationships? */
async function write(): Promise<void> {
  const state = loadState();
  const say = (line: string) => console.log(`RESULT ${line}`);
  const read = async (pid: string, step: string) => (await call(step, "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0];
  const make = async (key: string, body: any, living: boolean | undefined): Promise<string> => {
    await ensureOurs(state);
    if (living === undefined) delete body.living;
    else body.living = living;
    const a = await call(`person:${key}`, "POST", "/platform/tree/persons", { body: { persons: [body] } });
    if (!a.entityId) throw new Error(`person ${key}: ${a.status} ${a.text.slice(0, 200)}`);
    state.persons[key] = a.entityId;
    saveState(state);
    say(`create ${key} (living ${living === undefined ? "not sent" : living}): ${a.status}, reads living=${(await read(a.entityId, `${key}-read`))?.living}`);
    return a.entityId;
  };

  const a = await make("living-true", person("Zzprobe Lambda", "Aitestliving", "Female", [fact("Birth", "12 March 1990", "Boston, Suffolk, Massachusetts, United States"), fact("Occupation", "2015", undefined, "Teacher")]), true);
  const b = await make("living-unsent", person("Zzprobe Mu", "Aitestliving", "Male", [fact("Birth", "1988")]), undefined);
  const parent = await make("deceased-parent", person("Zzprobe Nu", "Aitestliving", "Male", [fact("Birth", "1960"), fact("Death", "2020")]), false);
  const child = await make("living-child", person("Zzprobe Xi", "Aitestliving", "Female", [fact("Birth", "2019")]), true);
  await backToFamilyTree();

  const occ = ((await read(a, "a-facts"))?.facts ?? []).find((f: any) => f.type === GXT + "Occupation");
  const change = await call("change-fact", "POST", `/platform/tree/persons/${a}`, { body: { persons: [{ facts: [{ id: occ.id, type: occ.type, date: { original: "2016" }, value: "Head teacher" }] }] } });
  const custom = await call("custom-fact", "POST", `/platform/tree/persons/${a}`, { body: { persons: [{ facts: [fact("data:,Engagement", "2017", undefined, "to Zzprobe Mu Aitestliving")] }] } });
  say(`on the living person: change a fact ${change.status}, add a custom fact ${custom.status}`);

  const note = await call("note", "POST", `/platform/tree/persons/${a}/notes`, { media: GX, body: { persons: [{ notes: [{ subject: "Probe note", text: "A note on a living person." }] }] } });
  const src = await call("source-create", "POST", "/platform/sources/descriptions", {
    media: GX,
    body: { sourceDescriptions: [{ about: "https://www.familysearch.org/ark:/61903/1:1:QVS9-DHDB", titles: [{ value: "Probe source for a living person" }], citations: [{ value: "Probe citation." }] }] },
  });
  let attach = 0;
  if (src.entityId) {
    state.sources.push(src.entityId);
    saveState(state);
    attach = (await call("source-attach", "POST", `/platform/tree/persons/${a}`, { media: GX, body: { persons: [{ sources: [{ description: `${API}/platform/sources/descriptions/${src.entityId}`, tags: [{ resource: GXT + "Birth" }] }] }] } })).status;
  }
  say(`on the living person: note ${note.status}, source create ${src.status}, attach tagged to Birth ${attach}`);

  const couple = await call("couple", "POST", "/platform/tree/relationships", { body: { relationships: [{ type: GXT + "Couple", person1: { resource: b }, person2: { resource: a }, facts: [fact("Marriage", "2018")] }] } });
  const up = await call("child-of-deceased", "POST", "/platform/tree/relationships", { body: { childAndParentsRelationships: [{ child: { resource: a }, parent1: { resource: parent } }] } });
  const down = await call("child-of-living", "POST", "/platform/tree/relationships", { body: { childAndParentsRelationships: [{ child: { resource: child }, parent1: { resource: b }, parent2: { resource: a } }] } });
  say(`relationships: two living people as a couple ${couple.status}, living child of a deceased parent ${up.status}, living child of two living parents ${down.status}`);

  const back = await read(a, "a-final");
  const refs = (await call("a-sources", "GET", `/platform/tree/persons/${a}/sources`, { media: GX })).json?.persons?.[0]?.sources ?? [];
  const notes = (await call("a-notes", "GET", `/platform/tree/persons/${a}/notes`, { media: GX })).json?.persons?.[0]?.notes ?? [];
  say(`the living person afterwards: living=${back?.living} facts=${JSON.stringify((back?.facts ?? []).map((f: any) => [f.type.replace(GXT, ""), f.date?.original, f.value]))} notes=${notes.length} source tags=${JSON.stringify(refs.map((r: any) => r.tags))}`);
  const listed = (await call("tree-persons", "GET", `/platform/trees/${state.treeId}/persons`, { media: "application/json" })).json?.entries ?? [];
  say(`tree person list holds ${listed.length} people; all four created: ${[a, b, parent, child].every((id) => listed.some((e: any) => e.id === id))}`);
  for (const [key, id] of [["living-unsent", b], ["living-child", child]] as const) say(`${key} afterwards: living=${(await read(id, `${key}-final`))?.living}`);
}

const phase = process.argv[2] === "own" ? own : process.argv[2] === "write" ? write : main;
phase().catch(async (e) => {
  if (phase === write) await backToFamilyTree();
  console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
  process.exitCode = 1;
});
