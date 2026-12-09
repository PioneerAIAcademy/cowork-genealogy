// Third part of the User Trees probe (see probe-user-tree.ts): the items the
// spec's "Not yet measured" list named that one account can measure.
//
//   npx tsx dev/probe-user-tree.ts setup
//   npx tsx dev/probe-user-tree-open.ts run
//   npx tsx dev/probe-user-tree.ts cleanup
//
// It writes only to the hidden probe tree `setup` made, never un-hides it, and
// links one probe person to a Family Tree person (a one-way link, deleted with
// the tree). Every person is invented and deceased.

import { API, GX, backToFamilyTree, call, ensureOurs, fact, loadState, person, saveState, type Answer, type State } from "./probe-user-tree.js";

const GXT = "http://gedcomx.org/";
const FT_PERSON = "KNDX-MKG";
const times: number[] = [];

async function timed(step: string, method: string, path: string, opts: Parameters<typeof call>[3] = {}): Promise<Answer> {
  const t = Date.now();
  const a = await call(step, method, path, opts);
  times.push(Date.now() - t - 700); // call() pauses 700 ms after each request
  return a;
}

async function listIds(state: State, step: string): Promise<string[]> {
  const a = await call(step, "GET", `/platform/trees/${state.treeId}/persons`, { media: "application/json" });
  return (a.json?.entries ?? []).map((e: any) => e.id);
}

async function create(state: State, key: string, body: unknown): Promise<string> {
  await ensureOurs(state);
  const a = await timed(`person:${key}`, "POST", "/platform/tree/persons", { body: { persons: [body] } });
  if (!a.entityId) throw new Error(`person ${key}: ${a.status} ${a.text.slice(0, 200)}`);
  state.persons[key] = a.entityId;
  saveState(state);
  return a.entityId;
}

async function run(): Promise<void> {
  const state = loadState();
  if (!state.treeId) throw new Error("Run `probe-user-tree.ts setup` first.");
  const out: string[] = [];
  const say = (line: string) => {
    out.push(line);
    console.log(`RESULT ${line}`);
  };

  // 1. A link to a Family Tree person sent IN the create; how soon the list shows a new person.
  const t0 = Date.now();
  await ensureOurs(state);
  const made = await call("create-with-link", "POST", "/platform/tree/persons", {
    body: {
      persons: [
        {
          ...(person("Zzprobe Alpha", "Aitestperson", "Male", [fact("Birth", "1801"), fact("Death", "1870"), fact("Residence", "1850", "Boston, Suffolk, Massachusetts, United States")]) as object),
          "tree-person-references": [{ treePerson: { resourceId: FT_PERSON } }],
        },
      ],
    },
  });
  const father = made.entityId!;
  state.persons.father = father;
  saveState(state);
  const created = Date.now();
  let seenAfter = -1;
  for (let i = 0; i < 8 && seenAfter < 0; i++) {
    if ((await listIds(state, "list-after-create")).includes(father)) seenAfter = Date.now() - created;
  }
  const fatherRead = (await call("father-read", "GET", `/platform/tree/persons/${father}`)).json?.persons?.[0];
  say(`link in create: status ${made.status}; on read: ${JSON.stringify((fatherRead?.["tree-person-references"] ?? []).map((r: any) => r.treePerson?.resourceId))}`);
  say(`tree list shows a new person within ${seenAfter} ms of the create answer (first look ${Date.now() - t0 > 0 ? "after one 700 ms pause" : ""})`);

  const mother = await create(state, "mother", person("Zzprobe Beta", "Aitestperson", "Female", [fact("Birth", "1805"), fact("Death", "1880")]));
  const child = await create(state, "child", person("Zzprobe Gamma", "Aitestperson", "Male", [fact("Birth", "1830"), fact("Death", "1899")]));
  const dup = await create(state, "duplicate", person("Zzprobe Alpha", "Aitestperson", "Male", [fact("Birth", "1801"), fact("Burial", "1870")]));
  const spare = await create(state, "spare", person("Zzprobe Delta", "Aitestperson", "Female", [fact("Birth", "1832"), fact("Death", "1890")]));

  // 2. A tag by id sent IN the attach call.
  const residence = (fatherRead?.facts ?? []).find((f: any) => f.type === GXT + "Residence");
  const src = await call("source", "POST", "/platform/sources/descriptions", {
    media: GX,
    body: { sourceDescriptions: [{ titles: [{ value: "Probe source A" }], citations: [{ value: "Probe citation A" }] }] },
  });
  const sid = src.entityId!;
  state.sources.push(sid);
  saveState(state);
  const url = `${API}/platform/sources/descriptions/${sid}`;
  const att = await timed("attach-with-id-tag", "POST", `/platform/tree/persons/${father}`, {
    media: GX,
    body: { persons: [{ sources: [{ description: url, tags: [{ resource: GXT + "Birth" }, { conclusionId: residence?.id }] }] }] },
  });
  const refs = (await call("refs", "GET", `/platform/tree/persons/${father}/sources`, { media: GX })).json?.persons?.[0]?.sources ?? [];
  say(`tag by id in the attach call: status ${att.status}; tags ${JSON.stringify(refs[0]?.tags ?? null)}`);

  // 3. What the bulk read returns.
  await ensureOurs(state);
  const bulk = await call("bulk", "GET", `/platform/tree/persons?pids=${[father, mother, child].join(",")}`);
  const bf = (bulk.json?.persons ?? []).find((p: any) => p.id === father);
  say(`bulk read: ${(bulk.json?.persons ?? []).length} persons; father carries tree-person-references=${Boolean(bf?.["tree-person-references"])} sources=${JSON.stringify((bf?.sources ?? []).map((r: any) => (r.tags ?? []).length))} facts=${(bf?.facts ?? []).length} names=${(bf?.names ?? []).length}; top-level keys ${Object.keys(bulk.json ?? {}).join(",")}`);
  await backToFamilyTree();

  // 4. Child-and-parents: sources, removing one parent of two, deleting the record.
  const capr = (await timed("capr", "POST", "/platform/tree/relationships", {
    body: { childAndParentsRelationships: [{ child: { resource: child }, parent1: { resource: father }, parent2: { resource: mother } }] },
  })).entityId!;
  state.parents.child = capr;
  saveState(state);
  const base = `/platform/tree/child-and-parents-relationships/${capr}`;
  const cs1 = await call("capr-source-fs", "POST", `${base}/source-references`, { body: { childAndParentsRelationships: [{ sources: [{ description: url }] }] } });
  const cs2 = cs1.status >= 400 ? await call("capr-source-gx", "POST", `${base}/source-references`, { media: GX, body: { childAndParentsRelationships: [{ sources: [{ description: url }] }] } }) : cs1;
  const csr = await call("capr-sources-read", "GET", `${base}/sources`, { media: GX });
  const csr2 = csr.status >= 400 ? await call("capr-sources-read-fs", "GET", `${base}/sources`) : csr;
  say(`source on a child-and-parents record: attach ${cs1.status}${cs1.status >= 400 ? ` then ${cs2.status} with the GEDCOM X type` : " with the FamilySearch type"}; read ${csr2.status}, ${(csr2.json?.sourceDescriptions ?? []).length} source(s)`);
  const tries: [string, string, string, unknown?][] = [
    ["capr-del-parent2", "DELETE", `${base}/parent2`],
    ["capr-del-mother", "DELETE", `${base}/mother`],
    ["capr-post-null", "POST", base, { childAndParentsRelationships: [{ parent2: null }] }],
    ["capr-post-empty", "POST", base, { childAndParentsRelationships: [{ parent2: {} }] }],
  ];
  for (const [step, method, path, body] of tries) {
    const a = await call(step, method, path, body === undefined ? { reason: "probe: one parent removed" } : { body });
    const now = (await call(step + "-read", "GET", base)).json?.childAndParentsRelationships?.[0];
    say(`remove one parent, ${method} ${path.replace(base, "…")}${body ? " " + JSON.stringify(body).slice(31, 60) : ""}: ${a.status}; parents now ${now?.parent1?.resourceId ?? "-"} / ${now?.parent2?.resourceId ?? "-"}`);
    if (!now?.parent2?.resourceId) break;
  }
  const delRec = await call("capr-delete", "DELETE", base, { reason: "probe: relationship removed" });
  say(`delete a child-and-parents record: ${delRec.status}; then read ${(await call("capr-after", "GET", base)).status}`);

  // 5. Which standard fact types a user tree takes.
  const types = ["Adoption", "Baptism", "BarMitzvah", "Caste", "Census", "Christening", "Citizenship", "Clan", "Confirmation", "Cremation", "Education", "Emigration", "Ethnicity", "Immigration", "LandTransaction", "MilitaryService", "Nationality", "Naturalization", "NumberOfChildren", "NumberOfMarriages", "Occupation", "Ordination", "PhysicalDescription", "Probate", "Property", "Religion", "Residence", "Retirement", "Stillbirth", "Will"];
  const ok: string[] = [];
  const refused: string[] = [];
  for (const t of types) {
    const a = await call(`type-${t}`, "POST", `/platform/tree/persons/${spare}`, { body: { persons: [{ facts: [{ type: GXT + t, date: { original: "1850" }, value: "probe" }] }] } });
    (a.status < 400 ? ok : refused).push(t);
  }
  const lifeSketch = await call("type-LifeSketch", "POST", `/platform/tree/persons/${spare}`, { body: { persons: [{ facts: [{ type: "http://familysearch.org/v1/LifeSketch", value: "probe sketch" }] }] } });
  const stored = ((await call("spare-read", "GET", `/platform/tree/persons/${spare}`)).json?.persons?.[0]?.facts ?? []).map((f: any) => String(f.type).replace(GXT, ""));
  say(`standard fact types accepted: ${ok.join(", ")}`);
  say(`standard fact types refused: ${refused.join(", ") || "none"}; LifeSketch ${lifeSketch.status}`);
  say(`types stored on the person: ${[...new Set(stored)].join(", ")}`);

  // 6. A merge: what becomes of the duplicate's note, source and relationship.
  await call("dup-note", "POST", `/platform/tree/persons/${dup}/notes`, { media: GX, body: { persons: [{ notes: [{ subject: "Dup note", text: "On the duplicate." }] }] } });
  await call("dup-source", "POST", `/platform/tree/persons/${dup}`, { media: GX, body: { persons: [{ sources: [{ description: url, tags: [{ resource: GXT + "Burial" }] }] }] } });
  const dupCouple = await call("dup-couple", "POST", "/platform/tree/relationships", { body: { relationships: [{ type: GXT + "Couple", person1: { resource: dup }, person2: { resource: spare }, facts: [fact("Marriage", "1829")] }] } });
  const dupChild = await call("dup-child", "POST", "/platform/tree/relationships", { body: { childAndParentsRelationships: [{ child: { resource: child }, parent1: { resource: dup } }] } });
  const analysis = (await call("merge-analysis", "GET", `/platform/tree/persons/${father}/merges/${dup}`)).json?.mergeAnalyses?.[0];
  const kinds = (list: any[]) => (list ?? []).map((r: any) => String(r.resource ?? r.duplicateResource?.resource ?? "").split("/").slice(-2, -1)[0]);
  say(`merge analysis: duplicateResources ${JSON.stringify(kinds(analysis?.duplicateResources))}; conflicting ${JSON.stringify(kinds(analysis?.conflictingResources))}`);
  const merge = await call("merge", "POST", `/platform/tree/persons/${father}/merges/${dup}`, { reason: "probe: same person", body: { merges: [{ resourcesToDelete: [], resourcesToCopy: analysis?.duplicateResources ?? [] }] } });
  const notes = (await call("survivor-notes", "GET", `/platform/tree/persons/${father}/notes`, { media: GX })).json?.persons?.[0]?.notes ?? [];
  const srefs = (await call("survivor-sources", "GET", `/platform/tree/persons/${father}/sources`, { media: GX })).json?.persons?.[0]?.sources ?? [];
  const spouses = (await call("survivor-spouses", "GET", `/platform/tree/persons/${father}/spouses`)).json;
  const children = (await call("survivor-children", "GET", `/platform/tree/persons/${father}/children`)).json;
  const facts = ((await call("survivor-read", "GET", `/platform/tree/persons/${father}`)).json?.persons?.[0]?.facts ?? []).map((f: any) => String(f.type).replace(GXT, ""));
  say(`merge ${merge.status}: survivor notes ${JSON.stringify(notes.map((n: any) => n.subject))}; source refs ${JSON.stringify(srefs.map((r: any) => (r.tags ?? []).map((t: any) => String(t.resource ?? "id").replace(GXT, ""))))}; facts ${JSON.stringify(facts)}`);
  say(`merge: survivor's spouses ${JSON.stringify((spouses?.persons ?? []).map((p: any) => p.id))} (duplicate's couple ${dupCouple.entityId} was with ${spare}); children ${JSON.stringify((children?.persons ?? []).map((p: any) => p.id))} (duplicate's child record ${dupChild.entityId})`);
  say(`duplicate after merge: read ${(await call("dup-after", "GET", `/platform/tree/persons/${dup}`)).status}; in tree list ${(await listIds(state, "list-after-merge")).includes(dup)}`);

  // 7. The tree's change history: which end is newest.
  const ch = (await call("changes", "GET", `/platform/trees/${state.treeId}/changes`, { media: "application/json" })).json;
  const entries: any[] = ch?.entries ?? [];
  say(`changes: ${entries.length} entries; first "${entries[0]?.title}" at ${entries[0]?.updated}; last "${entries[entries.length - 1]?.title}" at ${entries[entries.length - 1]?.updated}; next link ${Boolean(ch?.links?.next)}`);

  // 8. Does a Family Tree person's match read follow the current tree?
  await ensureOurs(state);
  const m1 = await call("matches-under-probe-tree", "GET", `/platform/tree/persons/${FT_PERSON}/matches?collection=records&count=1`, { media: "application/x-gedcomx-atom+json" });
  await backToFamilyTree();
  const m2 = await call("matches-under-global", "GET", `/platform/tree/persons/${FT_PERSON}/matches?collection=records&count=1`, { media: "application/x-gedcomx-atom+json" });
  say(`a Family Tree person's record matches: ${m1.status} with the probe tree selected, ${m2.status} with Family Tree selected`);

  const sorted = [...times].sort((a, b) => a - b);
  say(`write latency over ${times.length} timed writes: median ${sorted[Math.floor(sorted.length / 2)]} ms, slowest ${sorted[sorted.length - 1]} ms`);
  console.log("\n" + out.join("\n"));
}

/**
 * `run`'s first step was refused (400) for a Residence with a date and neither
 * place nor value, which left its father-dependent steps with no father. `run`
 * now sends that Residence with a place; `refused` below sends the place-less one
 * on purpose. This phase repeats the father-dependent steps on the same tree.
 */
async function rerun(): Promise<void> {
  const state = loadState();
  const { mother, child, duplicate: dup, spare } = state.persons;
  const say = (line: string) => console.log(`RESULT ${line}`);
  const warn = (a: Answer) => (a.status >= 400 ? ` (${(a.warning ?? a.text).replace(/\s+/g, " ").slice(0, 150)})` : "");

  // A person refused at create for an incomplete fact: was anything left behind?
  for (const orphan of ["PJP8-HYG", "PJPZ-TZ5"]) {
    say(`person id named in a refused create (${orphan}): read ${(await call("orphan", "GET", `/platform/tree/persons/${orphan}`)).status}`);
  }
  // A link to a Family Tree person sent IN the create.
  await ensureOurs(state);
  const linked = await call("create-with-link", "POST", "/platform/tree/persons", {
    body: { persons: [{ ...(person("Zzprobe Epsilon", "Aitestperson", "Female", [fact("Birth", "1840"), fact("Death", "1900")]) as object), "tree-person-references": [{ treePerson: { resourceId: FT_PERSON } }] }] },
  });
  if (linked.entityId) {
    state.persons.linked = linked.entityId;
    saveState(state);
    const lr = (await call("linked-read", "GET", `/platform/tree/persons/${linked.entityId}`)).json?.persons?.[0];
    say(`link sent in the create: ${linked.status}; on read ${JSON.stringify((lr?.["tree-person-references"] ?? []).map((r: any) => r.treePerson?.resourceId))}`);
  } else {
    say(`link sent in the create: ${linked.status}${warn(linked)}`);
  }

  await ensureOurs(state);
  const made = await call("father", "POST", "/platform/tree/persons", {
    body: { persons: [person("Zzprobe Alpha", "Aitestperson", "Male", [fact("Birth", "1801"), fact("Death", "1870"), fact("Residence", "1850", "Boston, Suffolk, Massachusetts, United States")])] },
  });
  const created = Date.now();
  const father = made.entityId!;
  state.persons.father = father;
  saveState(state);
  const inList = (await listIds(state, "list-after-create")).includes(father);
  say(`tree list ${inList ? "shows" : "DOES NOT show"} a new person at the first look, ${Date.now() - created} ms after the create answered`);
  await backToFamilyTree();

  const fatherRead = (await call("father-read", "GET", `/platform/tree/persons/${father}`)).json?.persons?.[0];
  const residence = (fatherRead?.facts ?? []).find((f: any) => f.type === GXT + "Residence");
  const sid = state.sources[0];
  const url = `${API}/platform/sources/descriptions/${sid}`;
  const att = await call("attach-with-id-tag", "POST", `/platform/tree/persons/${father}`, {
    media: GX,
    body: { persons: [{ sources: [{ description: url, tags: [{ resource: GXT + "Birth" }, { conclusionId: residence?.id }] }] }] },
  });
  const refs = (await call("refs", "GET", `/platform/tree/persons/${father}/sources`, { media: GX })).json?.persons?.[0]?.sources ?? [];
  say(`tag by id in the attach call: status ${att.status}${warn(att)}; tags ${JSON.stringify(refs[0]?.tags ?? null)}`);
  await call("link", "POST", `/platform/tree/persons/${father}`, { body: { persons: [{ id: father, "tree-person-references": [{ treePerson: { resourceId: FT_PERSON } }] }] } });

  await ensureOurs(state);
  const bulk = await call("bulk", "GET", `/platform/tree/persons?pids=${[father, mother, child].join(",")}`);
  const bf = (bulk.json?.persons ?? []).find((p: any) => p.id === father);
  say(`bulk read: ${(bulk.json?.persons ?? []).length} persons; father carries tree-person-references=${Boolean(bf?.["tree-person-references"])}, source refs ${JSON.stringify((bf?.sources ?? []).map((r: any) => (r.tags ?? []).length))}, facts ${(bf?.facts ?? []).length} with ids ${Boolean(bf?.facts?.[0]?.id)}, names ${(bf?.names ?? []).length}; top-level keys ${Object.keys(bulk.json ?? {}).join(",")}`);
  await backToFamilyTree();

  const capr = (await call("capr", "POST", "/platform/tree/relationships", {
    body: { childAndParentsRelationships: [{ child: { resource: spare }, parent1: { resource: father }, parent2: { resource: mother } }] },
  })).entityId!;
  const base = `/platform/tree/child-and-parents-relationships/${capr}`;
  const first = (await call("capr-read", "GET", base)).json?.childAndParentsRelationships?.[0];
  say(`two-parent record ${capr}: ${first?.parent1?.resourceId} / ${first?.parent2?.resourceId}; links ${Object.keys(first?.links ?? {}).join(",")}`);
  const tries: [string, string, string, unknown?][] = [
    ["capr-del-parent2", "DELETE", `${base}/parent2`],
    ["capr-del-mother", "DELETE", `${base}/mother`],
    ["capr-del-parents-id", "DELETE", `${base}/parents/${mother}`],
    ["capr-post-null", "POST", base, { childAndParentsRelationships: [{ parent2: null }] }],
    ["capr-post-full", "POST", base, { childAndParentsRelationships: [{ id: capr, child: { resource: spare }, parent1: { resource: father } }] }],
  ];
  for (const [step, method, path, body] of tries) {
    const a = await call(step, method, path, body === undefined ? { reason: "probe: one parent removed" } : { body });
    const now = (await call(step + "-read", "GET", base)).json?.childAndParentsRelationships?.[0];
    say(`remove one parent of two, ${method} ${path.replace(base, "…")}${body ? " with a body" : ""}: ${a.status}${warn(a)}; parents now ${now?.parent1?.resourceId ?? "-"} / ${now?.parent2?.resourceId ?? "-"}`);
    if (now && !now.parent2?.resourceId) break;
  }

  const analysis = (await call("merge-analysis", "GET", `/platform/tree/persons/${father}/merges/${dup}`)).json?.mergeAnalyses?.[0];
  const kinds = (list: any[]) => (list ?? []).map((r: any) => String(r.resource ?? r.duplicateResource?.resource ?? "").split("/").slice(-2, -1)[0]);
  say(`merge analysis: duplicateResources ${JSON.stringify(kinds(analysis?.duplicateResources))}; conflicting ${JSON.stringify(kinds(analysis?.conflictingResources))}; survivor ${JSON.stringify(kinds(analysis?.survivorResources))}`);
  const merge = await call("merge", "POST", `/platform/tree/persons/${father}/merges/${dup}`, { reason: "probe: same person", body: { merges: [{ resourcesToDelete: [], resourcesToCopy: analysis?.duplicateResources ?? [] }] } });
  const notes = (await call("survivor-notes", "GET", `/platform/tree/persons/${father}/notes`, { media: GX })).json?.persons?.[0]?.notes ?? [];
  const srefs = (await call("survivor-sources", "GET", `/platform/tree/persons/${father}/sources`, { media: GX })).json?.persons?.[0]?.sources ?? [];
  const spouses = (await call("survivor-spouses", "GET", `/platform/tree/persons/${father}/spouses`)).json;
  const children = (await call("survivor-children", "GET", `/platform/tree/persons/${father}/children`)).json;
  const facts = ((await call("survivor-read", "GET", `/platform/tree/persons/${father}`)).json?.persons?.[0]?.facts ?? []).map((f: any) => String(f.type).replace(GXT, ""));
  say(`merge ${merge.status}${warn(merge)}: survivor notes ${JSON.stringify(notes.map((n: any) => n.subject))}; source refs ${JSON.stringify(srefs.map((r: any) => (r.tags ?? []).map((t: any) => String(t.resource ?? "id").replace(GXT, ""))))}; facts ${JSON.stringify(facts)}`);
  say(`merge: survivor's spouses ${JSON.stringify((spouses?.persons ?? []).map((p: any) => p.id))} (the duplicate's spouse was ${spare}); children ${JSON.stringify((children?.persons ?? []).map((p: any) => p.id))} (the duplicate's child was ${child})`);
  say(`duplicate after merge: read ${(await call("dup-after", "GET", `/platform/tree/persons/${dup}`)).status}; in tree list ${(await listIds(state, "list-after-merge")).includes(dup)}`);
}

/** A create FamilySearch refuses for a place-less Residence, and whether `living: false` holds with no Death fact. */
async function refused(): Promise<void> {
  const state = loadState();
  const say = (line: string) => console.log(`RESULT ${line}`);
  await ensureOurs(state);
  const bad = await call("placeless-residence", "POST", "/platform/tree/persons", {
    body: { persons: [person("Zzprobe Iota", "Aitestperson", "Male", [fact("Birth", "1801"), fact("Death", "1870"), fact("Residence", "1850")])] },
  });
  const named = /"person":\{"([A-Z0-9-]+)"/.exec(bad.warning ?? "")?.[1];
  say(`a create whose Residence has a date and no place or value: ${bad.status} (${(bad.warning ?? "").replace(/\s+/g, " ").slice(0, 110)})`);
  if (named) say(`the person id its error named (${named}) then read ${(await call("named-read", "GET", `/platform/tree/persons/${named}`)).status}`);
  const cases: [string, unknown[]][] = [
    ["birth-only", [fact("Birth", "1832")]],
    ["burial-only", [fact("Birth", "1832"), fact("Burial", "1890")]],
    ["no-facts", []],
  ];
  for (const [key, facts] of cases) {
    const id = await create(state, key, person("Zzprobe Kappa", `Aitest${key.replace("-", "")}`, "Female", facts));
    const p = (await call(`${key}-read`, "GET", `/platform/tree/persons/${id}`)).json?.persons?.[0];
    say(`created with living: false and ${key}: reads living=${p?.living}`);
  }
  await backToFamilyTree();
}

/** Which fact types a COUPLE takes on a user tree, and whether a second Marriage adds or replaces. */
async function couple(): Promise<void> {
  const state = loadState();
  const say = (line: string) => console.log(`RESULT ${line}`);
  const a = await create(state, "husband", person("Zzprobe Eta", "Aitestperson", "Male", [fact("Birth", "1800"), fact("Death", "1870")]));
  const b = await create(state, "wife", person("Zzprobe Theta", "Aitestperson", "Female", [fact("Birth", "1802"), fact("Death", "1872")]));
  await backToFamilyTree();
  const made = await call("couple", "POST", "/platform/tree/relationships", { body: { relationships: [{ type: GXT + "Couple", person1: { resource: a }, person2: { resource: b } }] } });
  const crid = made.entityId!;
  const base = `/platform/tree/couple-relationships/${crid}`;
  const types = [
    GXT + "Marriage", GXT + "Divorce", GXT + "Annulment", GXT + "CommonLawMarriage", GXT + "Engagement", GXT + "MarriageBanns",
    GXT + "MarriageContract", GXT + "MarriageLicense", GXT + "MarriageNotice", GXT + "Separation", GXT + "DivorceFiling",
    GXT + "DomesticPartnership", GXT + "CivilUnion", GXT + "NumberOfChildren",
    "http://familysearch.org/v1/LivedTogether", "http://familysearch.org/v1/CoupleNeverHadChildren", "data:,Engagement",
  ];
  const ok: string[] = [];
  const refused: string[] = [];
  for (const type of types) {
    const body = type.endsWith("CoupleNeverHadChildren") ? { type } : { type, date: { original: "1830" } };
    const r = await call(`couple-fact`, "POST", base, { body: { relationships: [{ facts: [body] }] } });
    (r.status < 400 ? ok : refused).push(type.replace(GXT, "").replace("http://familysearch.org/v1/", "fs:"));
  }
  const second = await call("second-marriage", "POST", base, { body: { relationships: [{ facts: [{ type: GXT + "Marriage", date: { original: "1840" } }] }] } });
  const facts: any[] = (await call("couple-read", "GET", base)).json?.relationships?.[0]?.facts ?? [];
  say(`couple fact types accepted: ${ok.join(", ")}`);
  say(`couple fact types refused: ${refused.join(", ") || "none"}`);
  say(`stored on the couple: ${JSON.stringify(facts.map((f) => [String(f.type).replace(GXT, ""), f.date?.original ?? null]))}`);
  say(`a second Marriage with no id: ${second.status}; Marriage facts now ${facts.filter((f) => f.type === GXT + "Marriage").length}`);
}

/** A custom fact on a COUPLE in every shape a person takes one, on the relationship, in its create, and in the GEDCOM X type. */
async function coupleCustom(): Promise<void> {
  const state = loadState();
  const say = (line: string) => console.log(`RESULT ${line}`);
  const a = await create(state, "custom-husband", person("Zzprobe Omicron", "Aitestperson", "Male", [fact("Birth", "1800"), fact("Death", "1870")]));
  const b = await create(state, "custom-wife", person("Zzprobe Pi", "Aitestperson", "Female", [fact("Birth", "1802"), fact("Death", "1872")]));
  await backToFamilyTree();
  const control = await call("person-custom", "POST", `/platform/tree/persons/${a}`, { body: { persons: [{ facts: [fact("data:,Engagement", "1829", undefined, "to Zzprobe Pi Aitestperson")] }] } });
  say(`control, the same custom fact on a PERSON: ${control.status}`);
  const made = await call("couple", "POST", "/platform/tree/relationships", { body: { relationships: [{ type: GXT + "Couple", person1: { resource: a }, person2: { resource: b }, facts: [fact("Marriage", "1830")] }] } });
  const base = `/platform/tree/couple-relationships/${made.entityId!}`;
  const place = "Boston, Suffolk, Massachusetts, United States";
  const shapes: [string, unknown, string?][] = [
    ["date only", fact("data:,Engagement", "1829")],
    ["value only", fact("data:,Engagement", undefined, undefined, "announced in church")],
    ["date and value", fact("data:,Engagement", "1829", undefined, "announced in church")],
    ["date and place", fact("data:,Engagement", "1829", place)],
    ["date, place and value", fact("data:,Engagement", "1829", place, "announced in church")],
    ["a percent-encoded label", fact("data:,Marriage%20Settlement", "1829", undefined, "100 pounds")],
    ["Banns, date and place", fact("data:,Banns", "1829", place)],
    ["Separation, date and value", fact("data:,Separation", "1850", undefined, "by agreement")],
    ["date and value, GEDCOM X type", fact("data:,Engagement", "1829", undefined, "announced in church"), GX],
  ];
  for (const [label, body, media] of shapes) {
    const r = await call("couple-custom", "POST", base, { body: { relationships: [{ facts: [body] }] }, media });
    say(`custom fact on the couple, ${label}: ${r.status}${r.status >= 400 ? ` (${(r.warning ?? r.text).replace(/\s+/g, " ").slice(0, 150)})` : ""}`);
  }
  const c = await create(state, "custom-second-wife", person("Zzprobe Rho", "Aitestperson", "Female", [fact("Birth", "1805"), fact("Death", "1880")]));
  await backToFamilyTree();
  const inCreate = await call("couple-create-custom", "POST", "/platform/tree/relationships", {
    body: { relationships: [{ type: GXT + "Couple", person1: { resource: a }, person2: { resource: c }, facts: [fact("data:,Engagement", "1845", undefined, "announced in church")] }] },
  });
  say(`a couple CREATED with a custom fact: ${inCreate.status}${inCreate.status >= 400 ? ` (${(inCreate.warning ?? inCreate.text).replace(/\s+/g, " ").slice(0, 150)})` : ""}`);
  const named = inCreate.entityId ?? /\/couple\/([A-Z0-9-]+)\//.exec(inCreate.warning ?? "")?.[1];
  if (named) {
    const left = await call("couple-create-read", "GET", `/platform/tree/couple-relationships/${named}`);
    const held: any[] = left.json?.relationships?.[0]?.facts ?? [];
    say(`the couple that create named (${named}) reads ${left.status} and holds: ${JSON.stringify(held.map((f) => [String(f.type).replace(GXT, ""), f.date?.original ?? null, f.value ?? null]))}`);
  }
  const facts: any[] = (await call("couple-read", "GET", base)).json?.relationships?.[0]?.facts ?? [];
  say(`stored on the first couple: ${JSON.stringify(facts.map((f) => [String(f.type).replace(GXT, ""), f.date?.original ?? null, f.place?.original ?? null, f.value ?? null]))}`);
}

if (process.argv[2] === "coupleCustom") {
  coupleCustom().catch(async (e) => {
    console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
    await backToFamilyTree();
    process.exitCode = 1;
  });
} else if (process.argv[2] === "refused") {
  refused().catch(async (e) => {
    console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
    await backToFamilyTree();
    process.exitCode = 1;
  });
} else if (process.argv[2] === "couple") {
  couple().catch(async (e) => {
    console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
    await backToFamilyTree();
    process.exitCode = 1;
  });
} else if (process.argv[2] === "rerun") {
  rerun().catch(async (e) => {
    console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
    await backToFamilyTree();
    process.exitCode = 1;
  });
} else if (process.argv[2] === "run") {
  run().catch(async (e) => {
    console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
    await backToFamilyTree();
    process.exitCode = 1;
  });
} else {
  console.error("Usage: probe-user-tree-open.ts run");
  process.exitCode = 2;
}
