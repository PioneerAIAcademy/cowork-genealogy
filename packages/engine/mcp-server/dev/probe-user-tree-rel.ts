// The two measurements issue #5188 asks for before user_tree_save gets
// relationships, measured on PRODUCTION in the signed-in user's own AI Research
// tree (the one the tools find: `findResearchGroup`). Self-contained: no
// `probe-user-tree.ts setup` first, no state file.
//
//   npx tsx dev/probe-user-tree-rel.ts noteNoText   # a couple note with a subject and no text
//   npx tsx dev/probe-user-tree-rel.ts personRead   # what a person read carries of a child-and-parents record
//   npx tsx dev/probe-user-tree-rel.ts all          # both, in that order
//
// - `noteNoText`: two invented deceased people and a couple with a Marriage. Three
//   notes are POSTed to the couple: a control with text, one with a subject and no
//   `text` field, and one with `text: ""`. Each one's status, and the couple's
//   notes read back after each, are printed.
// - `personRead`: the `parentTag` setup of `probe-user-tree-save.ts`, made here: a
//   father, a mother and a child, one child-and-parents record with an
//   AdoptiveParent marker on parent1 and a StepParent marker on parent2, one
//   source tagged to parent1's marker and one with no tag; plus the parents'
//   couple with a Marriage carrying a reason and a source tagged to that Marriage.
//   Then each of the three people is read by id three ways (plain, as
//   user_tree_save's rule 1 reads; `?sourceDescriptions=true`; and
//   `?relatives=true&sourceDescriptions=true`, as user_tree_read's `readPerson`
//   reads), and what each read holds of the record (both markers with their ids,
//   the references with their tags) and of the couple (facts with ids and
//   reasons, references with tags) is compared with `GET
//   .../child-and-parents-relationships/{id}` and `GET
//   .../couple-relationships/{id}`.
//
// It WRITES, only inside the AI Research tree: every person create names that
// tree in its body (`personInfo`), and each new person is read back and must name
// it, or the run stops. Relationships join only people made here. The session
// must be on Family Tree (GLOBAL) before any write, as the measured create-in-body
// path rests on; the selection is never changed. When the account has no AI
// Research tree, one is made with `createResearchTree` and left hidden. Each phase
// deletes everything it made (records, couples, people, source descriptions)
// before it returns, and the run deletes the group and tree only when it made
// them. Every request is logged to `probe-user-tree-log.out.json` (gitignored).
//
// RESULTS: not yet run.

import { LOCAL } from "../src/auth/principal.js";
import { findResearchGroup } from "../src/utils/user-tree.js";
import { TreeWriter, createResearchTree } from "../src/utils/user-tree-write.js";
import { API, GX, call, currentTree, fact, person } from "./probe-user-tree.js";

const GXT = "http://gedcomx.org/";
const REASON = "probe-user-tree-rel cleanup";
const say = (line: string) => console.log(`RESULT ${line}`);
const short = (id: unknown) => (id === undefined || id === null ? "none" : String(id).slice(0, 8));
const label = (type: unknown) => decodeURIComponent(String(type).replace(GXT, "").replace("data:,", "custom:"));
const failed = (a: { status: number }) => a.status >= 400 || a.status === 0;
const why = (a: { status: number; warning: string | null; text: string }) => (failed(a) ? ` | ${(a.warning ?? a.text).replace(/\s+/g, " ").slice(0, 240)}` : "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const refOf = (r: any): string | undefined => r?.resourceId ?? (typeof r?.resource === "string" ? r.resource.replace(/^#/, "").split("/").pop() : undefined);
const descOf = (r: any): string => String(r?.descriptionId ?? r?.description ?? "").split("/").pop() ?? "";
const capPath = (id: string) => `/platform/tree/child-and-parents-relationships/${id}`;
const couplePath = (id: string) => `/platform/tree/couple-relationships/${id}`;
const descUrl = (id: string) => `${API}/platform/sources/descriptions/${id}`;

/** What this run made, so `cleanUp` deletes exactly that. */
interface Made {
  treeId: string;
  /** Set only when this run made them. */
  madeGroupId?: string;
  madeTreeId?: string;
  persons: string[];
  couples: string[];
  records: string[];
  descriptions: string[];
}

/** The AI Research tree the tools find, or one made now (hidden) when there is none. */
async function researchTree(): Promise<Made> {
  const found = await findResearchGroup(LOCAL, Date.now() + 30_000);
  const base = { persons: [], couples: [], records: [], descriptions: [] };
  if (found?.treeId) {
    say(`the AI Research tree ${found.treeId} (group ${found.groupId}) was there before this run; it is kept`);
    return { treeId: found.treeId, ...base };
  }
  const t = await createResearchTree(new TreeWriter(LOCAL, Date.now() + 60_000), found?.groupId);
  say(`no AI Research tree: made tree ${t.treeId}${found ? ` in the existing group ${found.groupId}` : ` and group ${t.groupId}`}, left hidden; both are deleted at the end`);
  return { treeId: t.treeId, madeTreeId: t.treeId, ...(found ? {} : { madeGroupId: t.groupId }), ...base };
}

/** An invented deceased person, created in the AI Research tree and read back there, or the run stops. */
async function make(made: Made, key: string, given: string, sex: "Male" | "Female", facts: unknown[]): Promise<string> {
  const body = { personInfo: [{ treeId: made.treeId }], ...(person(given, "Aitestperson", sex, facts) as object) };
  const a = await call(`person:${key}`, "POST", "/platform/tree/persons", { body: { persons: [body] } });
  const pid = a.entityId ?? a.location?.replace(/\/$/, "").split("/").pop() ?? undefined;
  if (failed(a) || !pid) throw new Error(`${key} was not created: ${a.status} ${a.text.slice(0, 200)}`);
  made.persons.push(pid);
  const p = (await call(`person-tree:${key}`, "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0];
  const tree = p?.personInfo?.[0]?.treeId;
  if (tree !== made.treeId) throw new Error(`${key} (${pid}) reads in ${tree ? `tree ${tree}` : "Family Tree"}, not the AI Research tree ${made.treeId}: stopping (the clean-up deletes it).`);
  return pid;
}

async function couple(made: Made, key: string, husband: string, wife: string, facts: unknown[]): Promise<string> {
  const c = await call(`couple:${key}`, "POST", "/platform/tree/relationships", {
    body: { relationships: [{ type: GXT + "Couple", person1: { resource: husband }, person2: { resource: wife }, facts }] },
  });
  if (failed(c) || !c.entityId) throw new Error(`The couple ${key} was not created: ${c.status}${why(c)}`);
  made.couples.push(c.entityId);
  return c.entityId;
}

async function record(made: Made, key: string, body: Record<string, unknown>): Promise<string> {
  const a = await call(`capr:${key}`, "POST", "/platform/tree/relationships", { body: { childAndParentsRelationships: [body] } });
  if (failed(a) || !a.entityId) throw new Error(`The child-and-parents record ${key} was not created: ${a.status}${why(a)}`);
  made.records.push(a.entityId);
  return a.entityId;
}

async function newSource(made: Made, title: string): Promise<string> {
  const s = await call(`source:${title}`, "POST", "/platform/sources/descriptions", {
    media: GX,
    body: { sourceDescriptions: [{ titles: [{ value: title }], citations: [{ value: `${title}, an invented citation.` }] }] },
  });
  if (failed(s) || !s.entityId) throw new Error(`The source "${title}" was not created: ${s.status}${why(s)}`);
  made.descriptions.push(s.entityId);
  return s.entityId;
}

/** Deletes what one phase made, relationships before people. Every delete is tried; none throws. */
async function cleanUp(made: Made): Promise<void> {
  const del = async (step: string, path: string, media?: string) => {
    const a = await call(step, "DELETE", path, { reason: REASON, ...(media ? { media } : {}) });
    console.log(`clean-up ${step}: ${a.status}`);
  };
  for (const id of made.records.splice(0)) await del(`delete-record:${id}`, capPath(id));
  for (const id of made.couples.splice(0)) await del(`delete-couple:${id}`, couplePath(id));
  for (const id of made.persons.splice(0)) await del(`delete-person:${id}`, `/platform/tree/persons/${id}`);
  for (const id of made.descriptions.splice(0)) await del(`delete-source:${id}`, `/platform/sources/descriptions/${id}`, GX);
}

/** Deletes the group and tree when this run made them. */
async function dropTree(made: Made): Promise<void> {
  if (made.madeGroupId) {
    let status = 0;
    for (let i = 0; i < 4; i++) {
      status = (await call("delete-group", "DELETE", `/platform/groups/${made.madeGroupId}`, { reason: REASON })).status;
      if (status !== 423) break;
      await sleep(20_000);
    }
    console.log(`clean-up: this run made group ${made.madeGroupId}; its delete answered ${status}`);
  }
  if (made.madeTreeId) {
    const t = await call("tree-after", "GET", `/platform/trees/${made.madeTreeId}`);
    if (t.status !== 404 && t.status !== 410) {
      const d = await call("delete-tree", "DELETE", `/platform/trees/${made.madeTreeId}`, { reason: REASON });
      console.log(`clean-up: this run made tree ${made.madeTreeId}; its delete answered ${d.status}`);
    } else console.log(`clean-up: this run's tree ${made.madeTreeId} answered ${t.status} after the group delete`);
  }
  if (!made.madeGroupId && !made.madeTreeId) console.log("clean-up: the AI Research tree was there before this run, so it was kept.");
}

// ─── 1. A couple note with a subject and no text ─────────────────────────

async function noteNoText(made: Made): Promise<void> {
  const husband = await make(made, "nnHusband", "Zzprobe Nnhusband", "Male", [fact("Birth", "1800")]);
  const wife = await make(made, "nnWife", "Zzprobe Nnwife", "Female", [fact("Birth", "1802")]);
  const crid = await couple(made, "noteNoText", husband, wife, [fact("Marriage", "1824")]);
  const notes = async (step: string) => {
    const a = await call(step, "GET", `${couplePath(crid)}/notes`, { media: GX });
    return { status: a.status, notes: (a.json?.relationships?.[0]?.notes ?? []) as any[] };
  };
  const shown = (list: any[]) =>
    JSON.stringify(list.map((n) => ({ id: short(n.id), subject: n.subject ?? null, hasText: Object.prototype.hasOwnProperty.call(n, "text"), text: n.text ?? null })));
  const tries: Array<[string, Record<string, unknown>]> = [
    ["control: subject Engagement, text \"Date: 1823\"", { subject: "Engagement", text: "Date: 1823" }],
    ["subject Separation and no text field", { subject: "Separation" }],
    ["subject MarriageBanns and text \"\"", { subject: "MarriageBanns", text: "" }],
  ];
  for (const [what, note] of tries) {
    const a = await call(`note:${what}`, "POST", `${couplePath(crid)}/notes`, { media: GX, body: { relationships: [{ notes: [note] }] } });
    const back = await notes(`notes-after:${what}`);
    say(`a couple note, ${what}: ${a.status}${why(a)}${a.entityId ? `, id ${short(a.entityId)}` : ""}; the couple's notes now (${back.status}) ${shown(back.notes)}`);
    if (a.entityId && !failed(a)) {
      const one = await call(`note-read:${what}`, "GET", `${couplePath(crid)}/notes/${a.entityId}`, { media: GX });
      say(`  that note read by its id: ${one.status}; ${shown(one.json?.relationships?.[0]?.notes ?? [])}`);
    }
  }
}

// ─── 2. What a person read carries of a child-and-parents record ─────────

const markers = (facts: any[] | undefined) => (facts ?? []).map((f: any) => `${f.id ?? "no id"}:${label(f.type)}`).sort();
const tagText = (t: any) => (t?.conclusionId ? `id:${t.conclusionId}` : t?.resource ? label(t.resource) : JSON.stringify(t));
const refsWithTags = (refs: any[] | undefined) =>
  (refs ?? []).map((r: any) => `${r.id ?? "no id"}|${descOf(r)}|${Array.isArray(r.tags) ? `[${r.tags.map(tagText).sort().join(",")}]` : "tags absent"}`).sort();
const coupleFacts = (facts: any[] | undefined) =>
  (facts ?? []).map((f: any) => `${f.id ?? "no id"}:${label(f.type)}:${f.date?.original ?? ""}:reason=${f.attribution?.changeMessage ?? "none"}`).sort();
const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
const verdict = (got: string[] | undefined, want: string[]) =>
  got === undefined ? "ABSENT" : same(got, want) ? "same as the relationship's own read" : `DIFFERENT: ${JSON.stringify(got)}`;

async function personRead(made: Made): Promise<void> {
  const father = await make(made, "prFather", "Zzprobe Prfather", "Male", [fact("Birth", "1790")]);
  const mother = await make(made, "prMother", "Zzprobe Prmother", "Female", [fact("Birth", "1795")]);
  const child = await make(made, "prChild", "Zzprobe Prchild", "Male", [fact("Birth", "1820")]);

  const crid = await couple(made, "personRead", father, mother, [{ ...(fact("Marriage", "1818") as object), attribution: { changeMessage: "probe: the marriage's reason" } }]);
  const capr = await record(made, "personRead", {
    child: { resource: child },
    parent1: { resource: father },
    parent2: { resource: mother },
    parent1Facts: [{ type: GXT + "AdoptiveParent" }],
    parent2Facts: [{ type: GXT + "StepParent" }],
  });

  let rec = (await call("capr-read", "GET", capPath(capr))).json?.childAndParentsRelationships?.[0];
  const m1 = rec?.parent1Facts?.[0]?.id;
  const m2 = rec?.parent2Facts?.[0]?.id;
  say(`the record ${capr}: parent1 marker ${short(m1)} ${label(rec?.parent1Facts?.[0]?.type)}, parent2 marker ${short(m2)} ${label(rec?.parent2Facts?.[0]?.type)}`);
  if (!m1 || !m2) throw new Error("The record's markers were not stored with ids; stopping.");

  const tagged = await newSource(made, "Probe rel source tagged to parent1");
  const untagged = await newSource(made, "Probe rel source with no tag");
  const t1 = await call("capr-attach-tagged", "POST", `${capPath(capr)}/source-references`, { body: { childAndParentsRelationships: [{ sources: [{ description: descUrl(tagged), tags: [{ conclusionId: m1 }] }] }] } });
  const t2 = await call("capr-attach-untagged", "POST", `${capPath(capr)}/source-references`, { body: { childAndParentsRelationships: [{ sources: [{ description: descUrl(untagged) }] }] } });
  say(`a source attached to the record tagged to parent1's marker: ${t1.status}${why(t1)}; one with no tag: ${t2.status}${why(t2)}`);

  let cpl = (await call("couple-read", "GET", couplePath(crid))).json?.relationships?.[0];
  const marriage = (cpl?.facts ?? []).find((f: any) => f.type === GXT + "Marriage");
  const cs = await newSource(made, "Probe rel source tagged to the Marriage");
  const t3 = await call("couple-attach", "POST", `${couplePath(crid)}/source-references`, { media: GX, body: { relationships: [{ sources: [{ description: descUrl(cs), tags: [{ conclusionId: marriage?.id }] }] }] } });
  say(`a source attached to the couple tagged to its Marriage (${short(marriage?.id)}): ${t3.status}${why(t3)}`);

  rec = (await call("capr-read-reference", "GET", capPath(capr))).json?.childAndParentsRelationships?.[0];
  cpl = (await call("couple-read-reference", "GET", couplePath(crid))).json?.relationships?.[0];
  if (cpl && !cpl.sources) {
    const viaSources = (await call("couple-read-sources", "GET", `${couplePath(crid)}/sources`, { media: GX })).json?.relationships?.[0]?.sources;
    say(`GET .../couple-relationships/${crid} carries no \`sources\`; its references are taken from .../sources (${viaSources ? viaSources.length : "none"})`);
    cpl = { ...cpl, sources: viaSources ?? [] };
  }
  const want = {
    p1: markers(rec?.parent1Facts),
    p2: markers(rec?.parent2Facts),
    refs: refsWithTags(rec?.sources),
    cFacts: coupleFacts(cpl?.facts),
    cRefs: refsWithTags(cpl?.sources),
  };
  say(`GET .../child-and-parents-relationships/${capr}: parent1Facts ${JSON.stringify(want.p1)}; parent2Facts ${JSON.stringify(want.p2)}; references [id|description|tags] ${JSON.stringify(want.refs)}`);
  say(`GET .../couple-relationships/${crid}: facts ${JSON.stringify(want.cFacts)}; references ${JSON.stringify(want.cRefs)}`);

  const who: Array<[string, string]> = [["child", child], ["father", father], ["mother", mother]];
  const queries = ["", "?sourceDescriptions=true", "?relatives=true&sourceDescriptions=true"];
  for (const [name, pid] of who) {
    for (const q of queries) {
      const body = (await call(`person-read:${name}${q}`, "GET", `/platform/tree/persons/${pid}${q}`)).json ?? {};
      const r = (body.childAndParentsRelationships ?? []).find((x: any) => x.id === capr);
      const c = (body.relationships ?? []).find((x: any) => x.id === crid);
      const head = `the ${name}'s read ${q || "(plain)"}`;
      if (!r) say(`${head}: the record is NOT in childAndParentsRelationships (${(body.childAndParentsRelationships ?? []).length} there)`);
      else {
        say(
          `${head}: the record's parents ${short(refOf(r.parent1))}/${short(refOf(r.parent2))}; ` +
            `parent1Facts ${verdict(r.parent1Facts ? markers(r.parent1Facts) : undefined, want.p1)}; ` +
            `parent2Facts ${verdict(r.parent2Facts ? markers(r.parent2Facts) : undefined, want.p2)}; ` +
            `references ${verdict(r.sources ? refsWithTags(r.sources) : undefined, want.refs)}`,
        );
      }
      if (!c) say(`${head}: the couple is NOT in relationships (${(body.relationships ?? []).length} there)`);
      else {
        say(
          `${head}: the couple's facts ${verdict(c.facts ? coupleFacts(c.facts) : undefined, want.cFacts)}; ` +
            `references ${verdict(c.sources ? refsWithTags(c.sources) : undefined, want.cRefs)}`,
        );
      }
      const described = new Set((body.sourceDescriptions ?? []).map((d: any) => d.id));
      if (q.includes("sourceDescriptions")) {
        say(`${head}: sourceDescriptions holds the record's tagged ${described.has(tagged)}, untagged ${described.has(untagged)}, the couple's ${described.has(cs)}`);
      }
    }
  }
}

// ─── Run ─────────────────────────────────────────────────────────────────

const PHASES: Record<string, Array<(made: Made) => Promise<void>>> = {
  noteNoText: [noteNoText],
  personRead: [personRead],
  all: [noteNoText, personRead],
};

async function main(): Promise<void> {
  const phases = PHASES[process.argv[2] ?? ""];
  if (!phases) {
    console.error(`Usage: probe-user-tree-rel.ts ${Object.keys(PHASES).join("|")}`);
    process.exitCode = 2;
    return;
  }
  const selected = await currentTree();
  if (selected !== "GLOBAL") throw new Error(`The session's current tree is ${selected}, not Family Tree (GLOBAL); stopping before any write.`);
  const made = await researchTree();
  try {
    for (const phase of phases) {
      console.log(`\n== ${phase.name}`);
      try {
        await phase(made);
      } finally {
        await cleanUp(made);
      }
    }
  } finally {
    await dropTree(made);
    console.log(`current tree at the end: ${await currentTree()}`);
  }
}

main().catch((e) => {
  console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
  process.exitCode = 1;
});
