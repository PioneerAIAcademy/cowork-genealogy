// Live probe of source TAGS on a FamilySearch user tree (see probe-user-tree.ts
// for the tree it runs on and for the RESULTS). A tag ties an attached source to
// one fact or name of the person:
//   - the preferred name, sex, birth, christening, death, burial: by TYPE,
//     {"resource": "http://gedcomx.org/Birth"};
//   - every other fact, an alternate name, a couple's marriage fact: by ID,
//     {"conclusionId": "<fact id>"}.
//
//   npx tsx dev/probe-user-tree-tags.ts byType|moreTypes|raw|byId|names
//   npx tsx dev/probe-user-tree-tags.ts vocabulary <Family Tree person id>...   # read-only
//
// Run `probe-user-tree.ts setup` and `probe-user-tree-review.ts build` first:
// every phase but `vocabulary` writes tags on that tree's invented father.

import { API, GX, call, loadState, saveState } from "./probe-user-tree.js";

const GXT = "http://gedcomx.org/";

/** The vital tags by type, then four guessed forms for a non-vital fact (all refused). */
async function byType(): Promise<void> {
  const state = loadState();
  const pid = state.persons.father;
  const person = (await call("person", "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0];
  const facts: any[] = person?.facts ?? [];
  const byType = (t: string) => facts.find((f) => f.type === t);
  const birth = byType(GXT + "Birth");
  const residence = byType(GXT + "Residence");
  const will = byType("data:,Will");
  const nameId = person?.names?.[0]?.id;

  const readRefs = async (step: string): Promise<any[]> => {
    const a = await call(step, "GET", `/platform/tree/persons/${pid}/sources`, { media: GX });
    return a.json?.persons?.[0]?.sources ?? [];
  };
  let refs = await readRefs("refs-before");
  console.log(`refs before: ${JSON.stringify(refs.map((r) => ({ id: r.id, descriptionId: r.descriptionId, tags: r.tags ?? null, keys: Object.keys(r) })))}`);
  const census = refs.find((r) => r.descriptionId === state.sources[0]);
  const deathReg = refs.find((r) => r.descriptionId === state.sources[1]);
  const willSrc = refs.find((r) => r.descriptionId === state.sources[2]);
  if (!census || !deathReg || !willSrc) throw new Error("The three source references were not all found.");
  const desc = (r: any) => `${API}/platform/sources/descriptions/${r.descriptionId}`;
  const conclusion = (cid: string) => `${API}/platform/tree/persons/${pid}/conclusions/${cid}`;

  const attempts: [string, any, unknown[]][] = [
    // 1. The documented vital tags, by type.
    ["tag-by-type", census, [{ resource: GXT + "Birth" }, { resource: GXT + "Name" }]],
    // 2. A vital by type on another source.
    ["tag-death-by-type", deathReg, [{ resource: GXT + "Death" }]],
    // 3. A non-vital fact: by its type, then by its conclusion id, then by its conclusion URL.
    ["tag-residence-by-type", census, [{ resource: GXT + "Birth" }, { resource: GXT + "Name" }, { resource: GXT + "Residence" }]],
    ["tag-will-by-conclusion-id", willSrc, [{ resource: will?.id }]],
    ["tag-will-by-conclusion-url", willSrc, [{ resource: conclusion(will?.id) }]],
    ["tag-will-by-conclusionId-field", willSrc, [{ resource: "data:,Will", conclusionId: will?.id }]],
  ];
  for (const [step, ref, tags] of attempts) {
    const a = await call(step, "POST", `/platform/tree/persons/${pid}`, {
      media: GX,
      body: { persons: [{ sources: [{ id: ref.id, description: desc(ref), tags }] }] },
    });
    refs = await readRefs(`${step}-read`);
    console.log(`${step}: ${a.status}${a.warning ? " WARNING " + a.warning.slice(0, 200) : ""}\n   -> ${JSON.stringify(refs.map((r) => [r.descriptionId, r.tags ?? null]))}`);
  }
  console.log(`ids for reference: birth ${birth?.id} residence ${residence?.id} will ${will?.id} name ${nameId}`);
  const again = (await call("person-after", "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0];
  console.log(`source refs on the person read: ${JSON.stringify((again?.sources ?? []).map((r: any) => [r.descriptionId, r.tags ?? null]))}`);
}

/** The other vital tags, clearing tags, tagging in the attach call, a tag across a fact update, a couple. */
async function moreTypes(): Promise<void> {
  const state = loadState();
  const pid = state.persons.father;
  const crid = state.couples.parents;
  const url = (sid: string) => `${API}/platform/sources/descriptions/${sid}`;
  const refs = async (step: string): Promise<any[]> =>
    (await call(step, "GET", `/platform/tree/persons/${pid}/sources`, { media: GX })).json?.persons?.[0]?.sources ?? [];
  const show = (rs: any[]) => JSON.stringify(rs.map((r) => [r.descriptionId, (r.tags ?? []).map((t: any) => String(t.resource).replace(GXT, ""))]));
  const set = async (step: string, ref: any, tags: string[]) =>
    call(step, "POST", `/platform/tree/persons/${pid}`, {
      media: GX,
      body: { persons: [{ sources: [{ id: ref.id, description: url(ref.descriptionId), tags: tags.map((t) => ({ resource: GXT + t })) }] }] },
    });

  let rs = await refs("refs");
  const census = rs.find((r) => r.descriptionId === state.sources[0]);
  const will = rs.find((r) => r.descriptionId === state.sources[2]);

  // a. The other vital tags. The father has no Christening or Burial fact.
  for (const tag of ["Gender", "Christening", "Burial"]) {
    const a = await set(`tag-${tag}`, will, [tag]);
    console.log(`${tag}: ${a.status}${a.warning ? " WARNING " + a.warning.slice(0, 160) : ""} -> ${show(await refs(`tag-${tag}-read`))}`);
  }
  // b. A few more type names, in case the vocabulary is wider than the six.
  for (const tag of ["Marriage", "Occupation", "Residence", "Fact", "Event", "Other"]) {
    const a = await set(`tag-${tag}`, will, [tag]);
    console.log(`${tag}: ${a.status}`);
  }
  // c. Clear the tags on one reference.
  const c = await set("tags-clear", will, []);
  console.log(`clear: ${c.status} -> ${show(await refs("tags-clear-read"))}`);

  // d. Attach a NEW source with its tags in the same call.
  const s = await call("source-create", "POST", "/platform/sources/descriptions", {
    media: GX,
    body: { sourceDescriptions: [{ titles: [{ value: "Probe source: Boston burial register, 1870" }], citations: [{ value: "Probe citation: burial register." }] }] },
  });
  if (s.entityId) {
    state.sources.push(s.entityId);
    saveState(state);
    const d = await call("attach-with-tags", "POST", `/platform/tree/persons/${pid}`, {
      media: GX,
      body: { persons: [{ sources: [{ description: url(s.entityId), tags: [{ resource: GXT + "Death" }, { resource: GXT + "Burial" }] }] }] },
    });
    console.log(`attach with tags: ${d.status} -> ${show(await refs("attach-with-tags-read"))}`);
  }

  // e. Does a Birth tag survive the Birth fact being replaced?
  const facts: any[] = (await call("person", "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0]?.facts ?? [];
  const birth = facts.find((f) => f.type === GXT + "Birth");
  await call("birth-update", "POST", `/platform/tree/persons/${pid}`, {
    body: { persons: [{ facts: [{ id: birth.id, type: birth.type, date: { original: "about 1802" }, place: birth.place ? { original: birth.place.original } : undefined, attribution: { changeMessage: birth.attribution?.changeMessage } }] }] },
  });
  console.log(`after the Birth fact changed: ${show(await refs("after-birth-update"))}`);

  // f. Tags on a couple's source reference.
  const attach = await call("couple-attach", "POST", `/platform/tree/couple-relationships/${crid}/source-references`, {
    media: GX,
    body: { relationships: [{ sources: [{ description: url(census.descriptionId), tags: [{ resource: GXT + "Marriage" }] }] }] },
  });
  console.log(`couple attach with a Marriage tag: ${attach.status}${attach.warning ? " WARNING " + attach.warning.slice(0, 200) : ""}`);
  if (attach.status >= 400) {
    const plain = await call("couple-attach-plain", "POST", `/platform/tree/couple-relationships/${crid}/source-references`, {
      media: GX,
      body: { relationships: [{ sources: [{ description: url(census.descriptionId) }] }] },
    });
    console.log(`couple attach with no tag: ${plain.status}`);
  }
  const cs = await call("couple-sources", "GET", `/platform/tree/couple-relationships/${crid}/sources`, { media: GX });
  console.log(`couple source refs: ${JSON.stringify((cs.json?.relationships?.[0]?.sources ?? []).map((r: any) => [r.descriptionId, r.tags ?? null]))}`);
  // Restore the census tags for the review page.
  rs = await refs("refs-final");
  console.log(`final: ${show(rs)}`);
}

/** READ-ONLY: the source references raw, to see how the website stored a tag on a residence. */
async function raw(): Promise<void> {
  const state = loadState();
  const pid = state.persons.father;
  const a = await call("refs-raw", "GET", `/platform/tree/persons/${pid}/sources`, { media: GX });
  for (const r of a.json?.persons?.[0]?.sources ?? []) {
    console.log(JSON.stringify({ id: r.id, descriptionId: r.descriptionId, tags: r.tags ?? null }));
  }
  const fsRead = await call("refs-raw-fs", "GET", `/platform/tree/persons/${pid}/sources`);
  for (const r of fsRead.json?.persons?.[0]?.sources ?? []) {
    console.log("fs media: " + JSON.stringify({ descriptionId: r.descriptionId, tags: r.tags ?? null }));
  }
  const p = (await call("person", "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0];
  for (const f of p?.facts ?? []) console.log(`fact ${f.id} ${f.type} ${f.date?.original ?? ""}`);
  for (const n of p?.names ?? []) console.log(`name ${n.id}`);
  for (const r of p?.sources ?? []) console.log("on person read: " + JSON.stringify({ descriptionId: r.descriptionId, tags: r.tags ?? null }));
}

/** Tags by fact id: a custom fact, a residence, an occupation, a couple's marriage; a deleted fact's tag. */
async function byId(): Promise<void> {
  const state = loadState();
  const pid = state.persons.father;
  const crid = state.couples.parents;
  const url = (sid: string) => `${API}/platform/sources/descriptions/${sid}`;
  const refs = async (step: string): Promise<any[]> =>
    (await call(step, "GET", `/platform/tree/persons/${pid}/sources`, { media: GX })).json?.persons?.[0]?.sources ?? [];
  const show = (rs: any[]) =>
    JSON.stringify(rs.map((r) => [r.descriptionId, (r.tags ?? []).map((t: any) => (t.resource ? String(t.resource).replace(GXT, "") : `fact:${String(t.conclusionId).slice(0, 8)}`))]));
  const facts = async (step: string): Promise<any[]> => (await call(step, "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0]?.facts ?? [];
  const set = async (step: string, ref: any, tags: unknown[]) => {
    const a = await call(step, "POST", `/platform/tree/persons/${pid}`, {
      media: GX,
      body: { persons: [{ sources: [{ id: ref.id, description: url(ref.descriptionId), tags }] }] },
    });
    console.log(`${step}: ${a.status}${a.warning ? " WARNING " + a.warning.slice(0, 140) : ""} -> ${show(await refs(step + "-read"))}`);
    return a;
  };

  let fs = await facts("facts");
  const by = (t: string) => fs.find((f) => f.type === t);
  const will = by("data:,Will");
  const occupation = by(GXT + "Occupation");
  const residence = by(GXT + "Residence");
  const birth = by(GXT + "Birth");
  let rs = await refs("refs");
  const ref = (sid: string) => rs.find((r) => r.descriptionId === sid);
  const census = ref(state.sources[0]);
  const willSrc = ref(state.sources[2]);

  // 1. A custom fact by conclusion id.
  await set("will-by-conclusion", willSrc, [{ conclusionId: will.id }]);
  // 2. Two non-vital facts and two vitals on one reference, mixing the two shapes.
  await set("census-mixed", census, [{ resource: GXT + "Name" }, { resource: GXT + "Birth" }, { conclusionId: residence.id }, { conclusionId: occupation.id }]);
  // 3. A vital by its conclusion id: is one shape enough for every fact?
  await set("will-plus-birth-by-id", willSrc, [{ conclusionId: will.id }, { conclusionId: birth.id }]);
  await set("will-back", willSrc, [{ conclusionId: will.id }]);

  // 4. Does a conclusion tag survive an update of its fact? (The fact id is kept.)
  await call("occupation-update", "POST", `/platform/tree/persons/${pid}`, {
    body: { persons: [{ facts: [{ id: occupation.id, type: occupation.type, value: "Master cooper", date: { original: "1850" }, attribution: { changeMessage: occupation.attribution?.changeMessage } }] }] },
  });
  console.log(`after the Occupation fact changed: ${show(await refs("after-occupation-update"))}`);

  // 5. What happens to a tag when its fact is deleted?
  await call("occupation-delete", "DELETE", `/platform/tree/persons/${pid}/conclusions/${occupation.id}`, { reason: "probe: no longer believed" });
  console.log(`after the Occupation fact was deleted: ${show(await refs("after-occupation-delete"))}`);

  // 6. A couple's marriage fact.
  const couple = (await call("couple", "GET", `/platform/tree/couple-relationships/${crid}`)).json?.relationships?.[0];
  const marriage = couple?.facts?.[0];
  const cs = (await call("couple-sources", "GET", `/platform/tree/couple-relationships/${crid}/sources`, { media: GX })).json?.relationships?.[0]?.sources ?? [];
  console.log(`couple refs before: ${JSON.stringify(cs.map((r: any) => [r.id, r.descriptionId, r.tags ?? null]))}; marriage fact ${marriage?.id}`);
  if (cs[0] && marriage) {
    for (const [step, path, body] of [
      ["couple-tag-via-update", `/platform/tree/couple-relationships/${crid}`, { relationships: [{ sources: [{ id: cs[0].id, description: url(cs[0].descriptionId), tags: [{ conclusionId: marriage.id }] }] }] }],
      ["couple-tag-via-refs", `/platform/tree/couple-relationships/${crid}/source-references`, { relationships: [{ sources: [{ id: cs[0].id, description: url(cs[0].descriptionId), tags: [{ conclusionId: marriage.id }] }] }] }],
    ] as [string, string, unknown][]) {
      const a = await call(step, "POST", path, { media: GX, body });
      const now = (await call(step + "-read", "GET", `/platform/tree/couple-relationships/${crid}/sources`, { media: GX })).json?.relationships?.[0]?.sources ?? [];
      console.log(`${step}: ${a.status}${a.warning ? " WARNING " + a.warning.slice(0, 160) : ""} -> ${JSON.stringify(now.map((r: any) => [r.descriptionId, r.tags ?? null]))}`);
    }
  }
  fs = await facts("facts-final");
  console.log(`facts now: ${JSON.stringify(fs.map((f) => [f.id.slice(0, 8), f.type.replace(GXT, ""), f.value ?? null]))}`);
  console.log(`refs now: ${show(await refs("refs-final"))}`);
}

/** Names: the preferred name by type, an alternate name by its own id. */
async function names(): Promise<void> {
  const state = loadState();
  const pid = state.persons.father;
  const url = (sid: string) => `${API}/platform/sources/descriptions/${sid}`;
  const names = async (step: string): Promise<any[]> => (await call(step, "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0]?.names ?? [];
  const refs = async (step: string): Promise<any[]> =>
    (await call(step, "GET", `/platform/tree/persons/${pid}/sources`, { media: GX })).json?.persons?.[0]?.sources ?? [];
  const show = (rs: any[]) =>
    JSON.stringify(rs.map((r) => [r.descriptionId, (r.tags ?? []).map((t: any) => (t.resource ? String(t.resource).replace(GXT, "") : `id:${String(t.conclusionId).slice(0, 8)}`))]));

  let ns = await names("names-before");
  if (ns.length < 2) {
    await call("alt-name-add", "POST", `/platform/tree/persons/${pid}`, {
      body: {
        persons: [
          {
            names: [
              {
                type: GXT + "AlsoKnownAs",
                nameForms: [{ fullText: "Zzprobe Al Aitest", parts: [{ type: GXT + "Given", value: "Zzprobe Al" }, { type: GXT + "Surname", value: "Aitest" }] }],
              },
            ],
          },
        ],
      },
    });
    ns = await names("names-after");
  }
  console.log(`names: ${JSON.stringify(ns.map((n) => [n.id, n.type?.replace(GXT, ""), n.preferred ?? false, n.nameForms?.[0]?.fullText]))}`);
  const preferred = ns.find((n) => n.preferred);
  const alternate = ns.find((n) => !n.preferred);

  const rs = await refs("refs");
  const deathReg = rs.find((r) => r.descriptionId === state.sources[1]);
  const set = async (step: string, tags: unknown[]) => {
    const a = await call(step, "POST", `/platform/tree/persons/${pid}`, {
      media: GX,
      body: { persons: [{ sources: [{ id: deathReg.id, description: url(deathReg.descriptionId), tags }] }] },
    });
    console.log(`${step}: ${a.status}${a.warning ? " WARNING " + a.warning.slice(0, 140) : ""} -> ${show(await refs(step + "-read"))}`);
  };
  const death = { resource: GXT + "Death" };
  if (alternate) await set("alternate-name-by-id", [death, { conclusionId: alternate.id }]);
  if (preferred) await set("preferred-name-by-id", [death, { conclusionId: preferred.id }]);
  if (alternate) await set("name-type-and-alternate-id", [death, { resource: GXT + "Name" }, { conclusionId: alternate.id }]);
}

/** READ-ONLY: count the tag values on real Family Tree people's source references. */
async function vocabulary(): Promise<void> {
  const counts = new Map<string, number>();
  const shapes = new Set<string>();
  for (const pid of process.argv.slice(3)) {
    const a = await call(`tags:${pid}`, "GET", `/platform/tree/persons/${pid}/sources`, { media: GX });
    const refs: any[] = a.json?.persons?.[0]?.sources ?? [];
    let tagged = 0;
    for (const r of refs) {
      for (const k of Object.keys(r)) shapes.add(k);
      const tags: any[] = r.tags ?? [];
      if (tags.length) tagged++;
      for (const t of tags) {
        const key = JSON.stringify(t);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    console.log(`${pid}: ${refs.length} source references, ${tagged} with tags`);
  }
  console.log(`keys seen on a source reference: ${[...shapes].sort().join(", ")}`);
  for (const [tag, n] of [...counts].sort((x, y) => y[1] - x[1])) console.log(`${String(n).padStart(4)}  ${tag}`);
}

const PHASES: Record<string, () => Promise<void>> = { byType, moreTypes, raw, byId, names, vocabulary };

const run = PHASES[process.argv[2] ?? ""];
if (!run) {
  console.error(`Usage: probe-user-tree-tags.ts ${Object.keys(PHASES).join("|")}`);
  process.exitCode = 2;
} else {
  run().catch((e) => {
    console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
    process.exitCode = 1;
  });
}
