// A small PUBLIC probe tree to look at on the FamilySearch website: one invented
// family whose facts carry their sources BOTH ways, so the two can be compared
// in the web UI. Fact reasons on the facts; a "Fact sources" note on the person.
//
//   npx tsx dev/probe-user-tree.ts setup          # group and tree
//   npx tsx dev/probe-user-tree-review.ts build   # the family, then un-hide (PUBLIC)
//   npx tsx dev/probe-user-tree.ts cleanup        # delete it all
//
// Un-hiding is one-way, so this tree is public until `cleanup` deletes it.

import { API, GX, backToFamilyTree, call, ensureOurs, loadState, saveState, type State } from "./probe-user-tree.js";

const GXT = "http://gedcomx.org/";
const BOSTON = "Boston, Suffolk, Massachusetts, United States";

async function source(state: State, title: string, citation: string): Promise<string> {
  const s = await call("source-create", "POST", "/platform/sources/descriptions", {
    media: GX,
    body: { sourceDescriptions: [{ titles: [{ value: title }], citations: [{ value: citation }] }] },
  });
  if (!s.entityId) throw new Error(`Source not created: ${s.status}`);
  state.sources.push(s.entityId);
  saveState(state);
  return s.entityId;
}

const name = (given: string, surname: string, reason?: string) => ({
  type: GXT + "BirthName",
  preferred: true,
  ...(reason ? { attribution: { changeMessage: reason } } : {}),
  nameForms: [{ fullText: `${given} ${surname}`, parts: [{ type: GXT + "Given", value: given }, { type: GXT + "Surname", value: surname }] }],
});

const f = (type: string, date: string | undefined, place: string | undefined, reason?: string, value?: string) => ({
  type: type.startsWith("data:") ? type : GXT + type,
  ...(date ? { date: { original: date } } : {}),
  ...(place ? { place: { original: place } } : {}),
  ...(value ? { value } : {}),
  ...(reason ? { attribution: { changeMessage: reason } } : {}),
});

async function createPerson(state: State, key: string, body: unknown): Promise<string> {
  await ensureOurs(state);
  const a = await call(`person:${key}`, "POST", "/platform/tree/persons", { body: { persons: [body] } });
  if (a.status >= 400 || !a.entityId) throw new Error(`Person ${key} not created: ${a.status}`);
  state.persons[key] = a.entityId;
  saveState(state);
  return a.entityId;
}

async function attach(pid: string, sid: string): Promise<void> {
  await call("source-attach", "POST", `/platform/tree/persons/${pid}`, {
    media: GX,
    body: { persons: [{ sources: [{ description: `${API}/platform/sources/descriptions/${sid}` }] }] },
  });
}

async function note(pid: string, subject: string, text: string): Promise<void> {
  await call("note", "POST", `/platform/tree/persons/${pid}/notes`, { media: GX, body: { persons: [{ notes: [{ subject, text }] }] } });
}

async function build(): Promise<void> {
  const state = loadState();
  if (!state.treeId || !state.groupId) throw new Error("Run `probe-user-tree.ts setup` first.");

  const census = await source(state, "Probe source: 1850 census, Boston", "Probe citation: 1850 U.S. census, Boston, Suffolk, Massachusetts, household of Zzprobe Alpha Aitestperson.");
  const death = await source(state, "Probe source: Boston death register, 1870", "Probe citation: Boston deaths, 1870, entry for Zzprobe Alpha Aitestperson.");
  const will = await source(state, "Probe source: will of Zzprobe Alpha Aitestperson, 1869", "Probe citation: Suffolk County probate, will dated 12 Mar 1869.");

  const father = await createPerson(state, "father", {
    living: false,
    gender: { type: GXT + "Male" },
    names: [name("Zzprobe Alpha", "Aitestperson", `Sources: 1850 census, Boston (${census}); Boston death register, 1870 (${death})`)],
    facts: [
      f("Birth", "about 1801", "Massachusetts, United States", `Sources: 1850 census, Boston (${census}). Age 49 in 1850.`),
      f("Death", "14 Jun 1870", BOSTON, `Sources: Boston death register, 1870 (${death})`),
      f("Residence", "1850", BOSTON, `Sources: 1850 census, Boston (${census})`),
      f("Occupation", "1850", undefined, `Sources: 1850 census, Boston (${census})`, "Cooper"),
      f("data:,Will", "12 Mar 1869", BOSTON, `Sources: will of Zzprobe Alpha Aitestperson, 1869 (${will})`, "Left the farm to his son Gamma"),
    ],
  });
  const mother = await createPerson(state, "mother", {
    living: false,
    gender: { type: GXT + "Female" },
    names: [name("Zzprobe Beta", "Aitestperson")],
    facts: [f("Birth", "about 1805", "Massachusetts, United States", `Sources: 1850 census, Boston (${census})`), f("Death", "1880", undefined)],
  });
  const child = await createPerson(state, "child", {
    living: false,
    gender: { type: GXT + "Male" },
    names: [name("Zzprobe Gamma", "Aitestperson")],
    facts: [f("Birth", "about 1830", BOSTON, `Sources: 1850 census, Boston (${census})`), f("Death", "1899", undefined)],
  });

  for (const sid of [census, death, will]) await attach(father, sid);
  await attach(mother, census);
  await attach(child, census);
  await attach(child, will);

  // The same fact-to-source links, the other way: one note listing every fact.
  await note(
    father,
    "Fact sources",
    [
      `Name, Zzprobe Alpha Aitestperson: 1850 census, Boston (${census}); Boston death register, 1870 (${death})`,
      `Birth, about 1801, Massachusetts: 1850 census, Boston (${census})`,
      `Death, 14 Jun 1870, Boston: Boston death register, 1870 (${death})`,
      `Residence, 1850, Boston: 1850 census, Boston (${census})`,
      `Occupation, 1850, Cooper: 1850 census, Boston (${census})`,
      `Will, 12 Mar 1869, Boston: will of Zzprobe Alpha Aitestperson, 1869 (${will})`,
    ].join("\n"),
  );
  // An ordinary research note, as the model would keep one.
  await note(
    father,
    "Parents: candidates",
    "Parents not yet established. Two candidate fathers in the 1810 census of Suffolk County: Zzprobe Omega Aitestperson (one male under 10, fits a birth about 1801) and Zzprobe Sigma Aitestperson (no male under 10; ruled out). Searched Boston births 1795-1805: nothing found. Next: Suffolk County probate for Omega.",
  );

  const couple = await call("couple", "POST", "/platform/tree/relationships", {
    body: {
      relationships: [
        {
          type: GXT + "Couple",
          person1: { resource: father },
          person2: { resource: mother },
          facts: [f("Marriage", "about 1828", BOSTON, `Sources: 1850 census, Boston (${census}). Inferred from the eldest child's age.`)],
        },
      ],
    },
  });
  if (couple.entityId) state.couples.parents = couple.entityId;
  const rel = await call("child-and-parents", "POST", "/platform/tree/relationships", {
    body: { childAndParentsRelationships: [{ child: { resource: child }, parent1: { resource: father }, parent2: { resource: mother } }] },
  });
  if (rel.entityId) state.parents.child = rel.entityId;
  saveState(state);

  // Un-hide by read-modify-write: a POST to the tree REPLACES it, so every field goes back.
  const before = (await call("tree-read", "GET", `/platform/trees/${state.treeId}`)).json?.trees?.[0];
  if (!before) throw new Error("The tree could not be read back, so it was not un-hidden.");
  await call("tree-unhide", "POST", `/platform/trees/${state.treeId}`, {
    body: { trees: [{ ...before, id: state.treeId, startingPersonId: father, hidden: false, private: false }] },
  });
  const after = (await call("tree-read-after", "GET", `/platform/trees/${state.treeId}`)).json?.trees?.[0];
  console.log(`tree after un-hide: ${JSON.stringify(after ?? null)}`);
  const group = (await call("group-read", "GET", `/platform/groups/${state.groupId}`)).json?.groups?.[0];
  console.log(`group still names the tree: ${(group?.treeIds ?? []).includes(state.treeId)}`);
  await backToFamilyTree();

  console.log(`\nTREE:   https://www.familysearch.org/en/groups/research-tree/${state.groupId}/details`);
  for (const [key, pid] of Object.entries(state.persons)) {
    console.log(`${key.toUpperCase()}: https://www.familysearch.org/en/tree/person/details/${pid}`);
  }
}

if (process.argv[2] === "build") {
  build().catch((e) => {
    console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
    process.exitCode = 1;
  });
} else {
  console.error("Usage: probe-user-tree-review.ts build");
  process.exitCode = 2;
}
