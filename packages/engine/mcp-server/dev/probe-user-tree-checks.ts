// Second half of the User Trees probe (see probe-user-tree.ts): what can be
// CHANGED on a user tree, and what depends on the session's current tree.
//
//   npx tsx dev/probe-user-tree-checks.ts facts|notes|relationships|global|reads|links|reasons|place
//
// Run `probe-user-tree.ts setup` and `people` first, and `cleanup` after.

import { LOCAL } from "../src/auth/principal.js";
import { personReadTool } from "../src/tools/person-read.js";
import { standardPlaceToRepId } from "../src/utils/place-resolver.js";
import { getSessionTree } from "../src/utils/session-tree.js";
import { API, GX, backToFamilyTree, call, currentTree, ensureOurs, fact, loadState, saveState, type State } from "./probe-user-tree.js";

const GXT = "http://gedcomx.org/";
const BOSTON = "Boston, Suffolk, Massachusetts, United States";

async function factsOf(pid: string, step: string): Promise<any[]> {
  const a = await call(step, "GET", `/platform/tree/persons/${pid}`);
  return a.json?.persons?.[0]?.facts ?? [];
}

const show = (facts: any[]) =>
  JSON.stringify(facts.map((f) => [f.id.slice(0, 8), f.type.replace(GXT, ""), f.date?.original, f.place?.original, f.value, f.attribution?.changeMessage]));

async function facts(state: State): Promise<void> {
  const pid = state.persons.father;
  let before = await factsOf(pid, "facts-before");
  console.log(`before: ${show(before)}`);
  const birth = before.find((f) => f.type === GXT + "Birth");
  const residence = before.find((f) => f.type === GXT + "Residence");
  const will = before.find((f) => f.type === "data:,Will");

  // A. Update one fact by id, with a reason statement on the fact itself.
  await call("fact-update", "POST", `/platform/tree/persons/${pid}`, {
    body: {
      persons: [
        {
          facts: [
            {
              id: birth.id,
              type: GXT + "Birth",
              date: { original: "4 Feb 1801" },
              place: { original: BOSTON },
              attribution: { changeMessage: "Probe reason A: sources S1, S2" },
            },
          ],
        },
      ],
    },
  });
  let after = await factsOf(pid, "facts-after-update");
  console.log(`after update: ${show(after)}  | birth id kept: ${after.some((f) => f.id === birth.id)}`);

  // A2. Two facts in ONE call, each with its own reason: is the reason per fact or per call?
  await call("fact-two-reasons", "POST", `/platform/tree/persons/${pid}`, {
    body: {
      persons: [
        {
          facts: [
            { id: residence.id, type: GXT + "Residence", date: { original: "1850" }, place: { original: BOSTON }, attribution: { changeMessage: "Probe reason B: source S3" } },
            { type: GXT + "Occupation", value: "Cooper", date: { original: "1850" }, attribution: { changeMessage: "Probe reason C: source S4" } },
          ],
        },
      ],
    },
  });
  after = await factsOf(pid, "facts-after-two");
  console.log(`after two with reasons: ${show(after)}`);

  // B. A second Birth with no id: refused, added, or does it replace the first?
  await call("second-birth", "POST", `/platform/tree/persons/${pid}`, {
    body: { persons: [{ facts: [fact("Birth", "1802", "Salem, Essex, Massachusetts, United States")] }] },
  });
  after = await factsOf(pid, "facts-after-second-birth");
  console.log(`after second birth: ${show(after)}`);

  // C. The same Residence twice.
  await call("repeat-residence", "POST", `/platform/tree/persons/${pid}`, {
    body: { persons: [{ facts: [fact("Residence", "1850", BOSTON)] }] },
  });
  // C2. A second, different Residence.
  await call("second-residence", "POST", `/platform/tree/persons/${pid}`, {
    body: { persons: [{ facts: [fact("Residence", "1860", "Salem, Essex, Massachusetts, United States")] }] },
  });
  after = await factsOf(pid, "facts-after-residences");
  console.log(`after residences: ${show(after)}`);

  // E. Delete a fact with a reason, then one without.
  await call("fact-delete-reason", "DELETE", `/platform/tree/persons/${pid}/conclusions/${residence.id}`, { reason: "probe: no longer believed" });
  if (will) await call("fact-delete-no-reason", "DELETE", `/platform/tree/persons/${pid}/conclusions/${will.id}`);
  // F. Delete the Death fact (documented as not deletable).
  const death = after.find((f) => f.type === GXT + "Death");
  if (death) await call("death-delete", "DELETE", `/platform/tree/persons/${pid}/conclusions/${death.id}`, { reason: "probe" });
  after = await factsOf(pid, "facts-after-deletes");
  console.log(`after deletes: ${show(after)}`);

  // G. Name: add a second name, then read ids.
  const person = (await call("names-read", "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0];
  console.log(`names: ${JSON.stringify((person?.names ?? []).map((n: any) => [n.id, n.type?.replace(GXT, ""), n.preferred, n.nameForms?.[0]?.fullText]))}  living=${person?.living}`);
}

async function notes(state: State): Promise<void> {
  const pid = state.persons.father;
  const nid = state.notes.father;
  const base = `/platform/tree/persons/${pid}/notes`;
  await call("note-update", "POST", `${base}/${nid}`, {
    media: GX,
    body: { persons: [{ notes: [{ id: nid, subject: "Parents: settled", text: "Probe note, UPDATED in place." }] }] },
  });
  await call("note-no-subject", "POST", base, { media: GX, body: { persons: [{ notes: [{ text: "Probe note with no subject." }] }] } });
  for (const size of [10_000, 50_000, 200_000]) {
    const a = await call(`note-${size}`, "POST", base, {
      media: GX,
      body: { persons: [{ notes: [{ subject: `Probe long ${size}`, text: "x".repeat(size - 1) + "§" }] }] },
    });
    if (a.entityId) state.notes[`long${size}`] = a.entityId;
    saveState(state);
  }
  let listed = (await call("notes-list", "GET", base, { media: GX })).json?.persons?.[0]?.notes ?? [];
  console.log(`notes now: ${JSON.stringify(listed.map((n: any) => [n.id.slice(0, 8), n.subject, n.text.length, n.text.slice(-1), n.text.slice(0, 40)]))}`);
  const long = listed.find((n: any) => String(n.subject).startsWith("Probe long 10000"));
  if (long) await call("note-delete", "DELETE", `${base}/${long.id}`, { media: GX, reason: "probe: note no longer true" });
  const long2 = listed.find((n: any) => String(n.subject).startsWith("Probe long 50000"));
  if (long2) await call("note-delete-no-reason", "DELETE", `${base}/${long2.id}`, { media: GX });
  listed = (await call("notes-list-2", "GET", base, { media: GX })).json?.persons?.[0]?.notes ?? [];
  console.log(`notes after deletes: ${JSON.stringify(listed.map((n: any) => [n.id.slice(0, 8), n.subject, n.text.length]))}`);
  // Does a plain person read carry notes, or only the notes call?
  const p = (await call("person-with-notes?", "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0];
  console.log(`person read carries notes: ${JSON.stringify(p?.notes ?? null)?.slice(0, 80)}; sources on person read: ${JSON.stringify(p?.sources ?? null)?.slice(0, 200)}`);
}

async function relationships(state: State): Promise<void> {
  const { father, mother, child, spare } = state.persons;
  const crid = state.couples.parents;
  const capr = state.parents.child;

  const couple = await call("couple-read", "GET", `/platform/tree/couple-relationships/${crid}`);
  console.log(`couple: ${JSON.stringify(couple.json?.relationships?.[0] ?? couple.json).slice(0, 700)}`);
  await call("couple-note", "POST", `/platform/tree/couple-relationships/${crid}/notes`, {
    media: GX,
    body: { relationships: [{ notes: [{ subject: "Probe couple note", text: "Marriage rests on one record." }] }] },
  });
  const cn = await call("couple-notes-read", "GET", `/platform/tree/couple-relationships/${crid}/notes`, { media: GX });
  console.log(`couple notes: ${JSON.stringify(cn.json?.relationships?.[0]?.notes ?? cn.json).slice(0, 300)}`);
  if (state.sources[0]) {
    await call("couple-source", "POST", `/platform/tree/couple-relationships/${crid}/source-references`, {
      media: GX,
      body: { relationships: [{ sources: [{ description: `${API}/platform/sources/descriptions/${state.sources[0]}` }] }] },
    });
    const cs = await call("couple-sources-read", "GET", `/platform/tree/couple-relationships/${crid}/sources`, { media: GX });
    console.log(`couple sources: ${JSON.stringify((cs.json?.sourceDescriptions ?? []).map((d: any) => d.id))} status ${cs.status}`);
  }
  // Update the marriage fact on the couple.
  const mfact = couple.json?.relationships?.[0]?.facts?.[0];
  if (mfact) {
    await call("marriage-update", "POST", `/platform/tree/couple-relationships/${crid}`, {
      body: { relationships: [{ facts: [{ id: mfact.id, type: GXT + "Marriage", date: { original: "5 May 1828" }, place: { original: BOSTON } }] }] },
    });
    const again = await call("couple-read-2", "GET", `/platform/tree/couple-relationships/${crid}`);
    console.log(`marriage after update: ${JSON.stringify((again.json?.relationships?.[0]?.facts ?? []).map((f: any) => [f.id, f.date?.original]))} (was ${mfact.id})`);
  }

  const rec = await call("capr-read", "GET", `/platform/tree/child-and-parents-relationships/${capr}`);
  console.log(`child-and-parents: ${JSON.stringify(rec.json?.childAndParentsRelationships?.[0] ?? rec.json).slice(0, 600)}`);
  // Add the second parent to the existing record: three spellings, stop at the first that lands.
  const url = (pid: string) => `${API}/platform/tree/persons/${pid}`;
  const attempts: [string, unknown][] = [
    ["capr-add-parent2-id", { childAndParentsRelationships: [{ parent2: { resource: mother } }] }],
    ["capr-add-parent2-url", { childAndParentsRelationships: [{ parent2: { resource: url(mother), resourceId: mother } }] }],
    ["capr-add-parent2-full", { childAndParentsRelationships: [{ id: capr, child: { resource: url(child), resourceId: child }, parent1: { resource: url(father), resourceId: father }, parent2: { resource: url(mother), resourceId: mother } }] }],
  ];
  for (const [step, body] of attempts) {
    const a = await call(step, "POST", `/platform/tree/child-and-parents-relationships/${capr}`, { body });
    const now = (await call("capr-read-after", "GET", `/platform/tree/child-and-parents-relationships/${capr}`)).json?.childAndParentsRelationships?.[0];
    console.log(`${step}: status ${a.status}; parents now ${now?.parent1?.resourceId} / ${now?.parent2?.resourceId}`);
    if (now?.parent2?.resourceId === mother) break;
  }
  await call("capr-note", "POST", `/platform/tree/child-and-parents-relationships/${capr}/notes`, {
    media: GX,
    body: { childAndParentsRelationships: [{ notes: [{ subject: "Probe parent note", text: "Father named in a will." }] }] },
  });
  const pn = await call("capr-notes-read", "GET", `/platform/tree/child-and-parents-relationships/${capr}/notes`, { media: GX });
  console.log(`child-and-parents notes: ${JSON.stringify(pn.json).slice(0, 300)}`);

  // What a person read says about family.
  for (const rel of ["parents", "spouses", "children", "families"]) {
    const a = await call(`child-${rel}`, "GET", `/platform/tree/persons/${rel === "parents" || rel === "families" ? child : father}/${rel}`);
    console.log(`${rel}: status ${a.status}; keys ${Object.keys(a.json ?? {}).join(",")}; persons ${(a.json?.persons ?? []).length}`);
  }

  // Deletes: a couple made for the purpose, then a person.
  await ensureOurs(state);
  const temp = await call("temp-couple", "POST", "/platform/tree/relationships", {
    body: { relationships: [{ type: GXT + "Couple", person1: { resource: child }, person2: { resource: spare } }] },
  });
  if (temp.entityId) {
    await call("temp-couple-delete", "DELETE", `/platform/tree/couple-relationships/${temp.entityId}`, { reason: "probe: relationship no longer believed" });
    await call("temp-couple-after", "GET", `/platform/tree/couple-relationships/${temp.entityId}`);
  }
  await call("person-delete", "DELETE", `/platform/tree/persons/${spare}`, { reason: "probe: person removed" });
  await call("person-after-delete", "GET", `/platform/tree/persons/${spare}`);
  const list = await call("tree-persons-after", "GET", `/platform/trees/${state.treeId}/persons`, { media: "application/json" });
  console.log(`tree list after person delete: ${JSON.stringify((list.json?.entries ?? []).map((e: any) => e.id))}`);
  await backToFamilyTree();
}

/** What works on user-tree people while the session is on Family Tree (GLOBAL). */
async function global(state: State): Promise<void> {
  const { father, duplicate, child } = state.persons;
  await backToFamilyTree();
  try {
    console.log(`www session service says: ${await getSessionTree(LOCAL)}`);
  } catch (e) {
    console.log(`www session service threw: ${e instanceof Error ? e.message : e}`);
  }
  await call("G-read-one", "GET", `/platform/tree/persons/${father}`);
  await call("G-read-bulk", "GET", `/platform/tree/persons?pids=${father},${child}`);
  await call("G-add-fact", "POST", `/platform/tree/persons/${father}`, {
    body: { persons: [{ facts: [fact("Residence", "1840", BOSTON)] }] },
  });
  await call("G-add-note", "POST", `/platform/tree/persons/${father}/notes`, {
    media: GX,
    body: { persons: [{ notes: [{ subject: "Probe under GLOBAL", text: "Written while Family Tree was selected." }] }] },
  });
  const rel = await call("G-couple", "POST", "/platform/tree/relationships", {
    body: { relationships: [{ type: GXT + "Couple", person1: { resource: duplicate }, person2: { resource: state.persons.mother } }] },
  });
  if (rel.entityId) await call("G-couple-delete", "DELETE", `/platform/tree/couple-relationships/${rel.entityId}`, { reason: "probe" });
  await call("G-ancestry", "GET", `/platform/tree/ancestry?person=${child}&generations=2`);
  await call("G-tree-list", "GET", `/platform/trees/${state.treeId}/persons`, { media: "application/json" });
  await call("G-changes-json", "GET", `/platform/trees/${state.treeId}/changes`, { media: "application/json" });
  await call("G-changes-atom", "GET", `/platform/trees/${state.treeId}/changes`, { media: "application/x-gedcomx-atom+json" });
  await call("G-matches", "GET", `/platform/trees/${state.treeId}/matches`, { media: "application/json" });
  await call("G-search-tree", "GET", `/platform/tree/search?q.surname=Aitestperson&f.treeId=${state.treeId}`, { media: "application/x-gedcomx-atom+json" });

  await ensureOurs(state);
  try {
    console.log(`www session service says (probe tree selected): ${await getSessionTree(LOCAL)}`);
  } catch (e) {
    console.log(`www session service threw: ${e instanceof Error ? e.message : e}`);
  }
  await call("U-read-ft-one", "GET", "/platform/tree/persons/KNDX-MKG");
  await call("U-search-ft", "GET", "/platform/tree/search?q.surname=Washington&q.givenName=George&q.birthLikeDate=1732&count=2", { media: "application/x-gedcomx-atom+json" });
  await call("U-search-tree", "GET", `/platform/tree/search?q.surname=Aitestperson&f.treeId=${state.treeId}`, { media: "application/x-gedcomx-atom+json" });
  await backToFamilyTree();
}

/** Does the server's own Family Tree reader work on a user-tree person as it is? */
async function reads(state: State): Promise<void> {
  await backToFamilyTree();
  for (const key of ["father", "child"]) {
    try {
      const out: any = await personReadTool({ personId: state.persons[key] } as any, LOCAL);
      console.log(`person_read(${key}) under GLOBAL:\n${JSON.stringify(out, null, 1).slice(0, 2600)}`);
    } catch (e) {
      console.log(`person_read(${key}) threw: ${e instanceof Error ? e.message : e}`);
    }
  }
  console.log(`current tree after reads: ${await currentTree()}`);
}

/** Living flag, long reasons, the link to a Family Tree person, detaching a source, and a merge. */
async function links(state: State): Promise<void> {
  const { father, duplicate } = state.persons;
  const FT_PERSON = "KNDX-MKG"; // a Family Tree person; the link is one-way and is deleted below
  const read = async (step: string) => (await call(step, "GET", `/platform/tree/persons/${father}`)).json?.persons?.[0];

  // Living: the Death fact was deleted and the person read back living. Can it be set back?
  await call("living-false", "POST", `/platform/tree/persons/${father}`, { body: { persons: [{ living: false }] } });
  console.log(`after living:false alone -> living=${(await read("living-read-1"))?.living}`);
  await call("death-again", "POST", `/platform/tree/persons/${father}`, { body: { persons: [{ facts: [fact("Death", "1870")] }] } });
  console.log(`after a Death fact -> living=${(await read("living-read-2"))?.living}`);
  await call("death-undated", "POST", `/platform/tree/persons/${duplicate}`, { body: { persons: [{ facts: [{ type: GXT + "Death" }] }] } });
  const dup = (await call("dup-read", "GET", `/platform/tree/persons/${duplicate}`)).json?.persons?.[0];
  console.log(`duplicate after an undated Death -> living=${dup?.living} facts=${show(dup?.facts ?? [])}`);

  // How long may a fact's reason statement be?
  const occupation = ((await read("reason-read"))?.facts ?? []).find((f: any) => f.type === GXT + "Occupation");
  for (const size of [2_000, 12_000]) {
    const a = await call(`reason-${size}`, "POST", `/platform/tree/persons/${father}`, {
      body: { persons: [{ facts: [{ id: occupation.id, type: GXT + "Occupation", value: "Cooper", date: { original: "1850" }, attribution: { changeMessage: "r".repeat(size) } }] }] },
    });
    const now = ((await read(`reason-${size}-read`))?.facts ?? []).find((f: any) => f.id === occupation.id);
    console.log(`reason of ${size}: status ${a.status}; stored ${now?.attribution?.changeMessage?.length ?? 0} chars`);
  }

  // The link from a user-tree person to a Family Tree person.
  await call("link-create", "POST", `/platform/tree/persons/${father}`, {
    body: { persons: [{ id: father, "tree-person-references": [{ treePerson: { resourceId: FT_PERSON } }] }] },
  });
  const linked = await read("link-read");
  const refs = linked?.["tree-person-references"] ?? [];
  console.log(`tree-person-references on a person read: ${JSON.stringify(refs)}`);
  const ft = (await call("link-ft-side", "GET", `/platform/tree/persons/${FT_PERSON}`)).json?.persons?.[0];
  console.log(`Family Tree person carries a link back: ${JSON.stringify(ft?.["tree-person-references"] ?? null)}`);
  for (const ref of refs) {
    await call("link-delete", "DELETE", `/platform/tree/persons/${father}/tree-person-reference/${ref.id}`, { reason: "probe: link removed" });
  }
  console.log(`after delete: ${JSON.stringify((await read("link-read-2"))?.["tree-person-references"] ?? null)}`);

  // Child-and-parents note with the FamilySearch media type (the GEDCOM X type answered 415).
  const capr = state.parents.child;
  await call("capr-note-fs", "POST", `/platform/tree/child-and-parents-relationships/${capr}/notes`, {
    body: { childAndParentsRelationships: [{ notes: [{ subject: "Probe parent note", text: "Father named in a will." }] }] },
  });
  const pn = await call("capr-notes-read-fs", "GET", `/platform/tree/child-and-parents-relationships/${capr}/notes`);
  console.log(`child-and-parents notes: ${JSON.stringify(pn.json?.childAndParentsRelationships?.[0]?.notes ?? pn.json)?.slice(0, 260)}`);

  // Detach a source from a person.
  const srcs = await call("source-refs", "GET", `/platform/tree/persons/${father}/sources`, { media: GX });
  const ref = srcs.json?.persons?.[0]?.sources?.[0];
  if (ref?.id) {
    await call("source-detach", "DELETE", `/platform/tree/persons/${father}/source-references/${ref.id}`, { media: GX, reason: "probe: not this person" });
    const after = await call("source-refs-after", "GET", `/platform/tree/persons/${father}/sources`, { media: GX });
    console.log(`sources on father after detach: status ${after.status}, ${(after.json?.sourceDescriptions ?? []).length}`);
  }

  // Merge the duplicate into the father.
  const analysis = await call("merge-analysis", "GET", `/platform/tree/persons/${father}/merges/${duplicate}`);
  const an = analysis.json?.mergeAnalyses?.[0];
  console.log(`merge analysis: survivor ${an?.survivorResources?.length ?? "-"}, duplicate ${an?.duplicateResources?.length ?? "-"}, conflicting ${an?.conflictingResources?.length ?? "-"}`);
  if (an) {
    await call("merge", "POST", `/platform/tree/persons/${father}/merges/${duplicate}`, {
      reason: "probe: same person",
      body: { merges: [{ resourcesToDelete: [], resourcesToCopy: an.duplicateResources ?? [] }] },
    });
    const merged = await read("merge-read-survivor");
    console.log(`survivor after merge: ${show(merged?.facts ?? [])}`);
    const gone = await call("merge-read-duplicate", "GET", `/platform/tree/persons/${duplicate}`);
    console.log(`duplicate after merge: ${gone.status} location=${gone.location}`);
    const list = await call("tree-persons-after-merge", "GET", `/platform/trees/${state.treeId}/persons`, { media: "application/json" });
    console.log(`tree list after merge: ${JSON.stringify((list.json?.entries ?? []).map((e: any) => e.id))}`);
  }
  console.log(`current tree at the end: ${await currentTree()}`);
}

/** Are per-fact reasons kept when sent in the CREATE of a person, of a couple, and on a name? */
async function reasons(state: State): Promise<void> {
  await ensureOurs(state);
  const made = await call("reason-person-create", "POST", "/platform/tree/persons", {
    body: {
      persons: [
        {
          living: false,
          gender: { type: GXT + "Female" },
          names: [
            {
              type: GXT + "BirthName",
              preferred: true,
              attribution: { changeMessage: "Probe name reason: source N1" },
              nameForms: [{ fullText: "Zzprobe Epsilon Aitestperson", parts: [{ type: GXT + "Given", value: "Zzprobe Epsilon" }, { type: GXT + "Surname", value: "Aitestperson" }] }],
            },
          ],
          facts: [
            { type: GXT + "Birth", date: { original: "1834" }, attribution: { changeMessage: "Probe create reason 1: source S7" } },
            { type: GXT + "Death", date: { original: "1900" }, attribution: { changeMessage: "Probe create reason 2: source S8" } },
            { type: "data:,Will", date: { original: "1899" }, attribution: { changeMessage: "Probe create reason 3: source S9" } },
          ],
        },
      ],
    },
  });
  const pid = made.entityId;
  if (!pid) return;
  state.persons.epsilon = pid;
  saveState(state);
  const p = (await call("reason-person-read", "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0];
  console.log(`created with reasons: ${show(p?.facts ?? [])}`);
  console.log(`name reason: ${JSON.stringify((p?.names ?? []).map((n: any) => n.attribution?.changeMessage ?? null))}`);

  const c = await call("reason-couple-create", "POST", "/platform/tree/relationships", {
    body: {
      relationships: [
        {
          type: GXT + "Couple",
          person1: { resource: state.persons.child },
          person2: { resource: pid },
          facts: [{ type: GXT + "Marriage", date: { original: "1855" }, attribution: { changeMessage: "Probe marriage reason: source S10" } }],
        },
      ],
    },
  });
  if (c.entityId) {
    const r = (await call("reason-couple-read", "GET", `/platform/tree/couple-relationships/${c.entityId}`)).json?.relationships?.[0];
    console.log(`couple fact reason: ${JSON.stringify((r?.facts ?? []).map((f: any) => [f.date?.original, f.attribution?.changeMessage ?? null]))}`);
  }
  // Change ONLY the reason of a fact, leaving its value as it is.
  const birth = (p?.facts ?? []).find((f: any) => f.type === GXT + "Birth");
  await call("reason-only-update", "POST", `/platform/tree/persons/${pid}`, {
    body: { persons: [{ facts: [{ id: birth.id, type: GXT + "Birth", date: { original: "1834" }, attribution: { changeMessage: "Probe reason CHANGED: sources S7, S11" } }] }] },
  });
  const again = (await call("reason-person-read-2", "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0];
  console.log(`after a reason-only update: ${show(again?.facts ?? [])}`);
  await backToFamilyTree();
}

/** A place sent with its FamilySearch place link: is it stored as standardized? */
async function place(state: State): Promise<void> {
  const pid = state.persons.father;
  const repId = await standardPlaceToRepId(BOSTON);
  console.log(`place rep id for ${BOSTON}: ${repId}`);
  if (!repId) throw new Error("No place id; nothing sent.");
  const link = `${API}/platform/places/description/${repId}`;

  const facts: any[] = (await call("person", "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0]?.facts ?? [];
  const death = facts.find((f) => f.type === GXT + "Death");
  const residence = facts.find((f) => f.type === GXT + "Residence");

  // Death: the original text and the link.
  const a = await call("death-with-link", "POST", `/platform/tree/persons/${pid}`, {
    body: {
      persons: [
        {
          facts: [
            {
              id: death.id,
              type: death.type,
              date: { original: death.date.original },
              place: { original: BOSTON, description: link },
              attribution: { changeMessage: death.attribution?.changeMessage },
            },
          ],
        },
      ],
    },
  });
  // Residence: the record's own wording as the text, with the same link.
  const b = await call("residence-with-link", "POST", `/platform/tree/persons/${pid}`, {
    body: {
      persons: [
        {
          facts: [
            {
              id: residence.id,
              type: residence.type,
              date: { original: residence.date.original },
              place: { original: "Boston, Mass.", description: link },
              attribution: { changeMessage: residence.attribution?.changeMessage },
            },
          ],
        },
      ],
    },
  });
  console.log(`death: ${a.status} warning=${a.warning}; residence: ${b.status} warning=${b.warning}`);
  const after: any[] = (await call("person-after", "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0]?.facts ?? [];
  for (const f of after) {
    console.log(`${f.type.replace(GXT, "")}: place=${JSON.stringify(f.place ?? null)} reason=${f.attribution?.changeMessage ?? null}`);
  }
}

const PHASES: Record<string, (s: State) => Promise<void>> = { facts, notes, relationships, global, reads, links, reasons, place };

async function main(): Promise<void> {
  const run = PHASES[process.argv[2] ?? ""];
  if (!run) {
    console.error(`Usage: probe-user-tree-checks.ts ${Object.keys(PHASES).join("|")}`);
    process.exitCode = 2;
    return;
  }
  try {
    await run(loadState());
  } catch (e) {
    console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
    process.exitCode = 1;
  }
}

void main();
