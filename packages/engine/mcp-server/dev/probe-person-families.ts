/**
 * Evidence trail behind issue #5344: can one `GET /platform/tree/persons/{pid}/families`
 * call replace person_read's per-parent sibling fan-out?
 *
 * For each subject it builds two raw bodies and diffs them:
 *
 *   TODAY     `readPerson`'s merged raw body: the subject's
 *             `?relatives=true&sourceDescriptions=true` read plus one read per parent
 *             (`mergeSiblings`).
 *   FAMILIES  the same subject read, with `/families` merged in by person id and
 *             relationship id (a relationship's refs taken from whichever copy has any).
 *
 * The diff covers what the parent reads supply today (issue #5344, items 1-4):
 *   persons      ids in one body and not the other
 *   siblings     children of the subject's parents, other than the subject
 *   edges        parent>child pairs from the CAPRs, with each parent's subtype
 *   couples      Couple relationship ids
 *   facts        per person in both: fact count and type|date|place signature
 *   refs         every relationship id in TODAY: its `sources` count in each body
 *
 * Each subject's parents are also read on their own, with redirects off, to record
 * which are merged (301) or living (204), so the sample's coverage of those cases is
 * printed rather than assumed.
 *
 * Usage:
 *   cd packages/engine/mcp-server
 *   npx tsx dev/probe-person-families.ts                  # the default sample below
 *   npx tsx dev/probe-person-families.ts KNDX-MKG L4ZG-21Q
 *   (requires a prior desktop `login`: npx tsx dev/try-login.ts)
 *
 * Writes every raw body to dev/probe-person-families.out.json (gitignored).
 *
 * RESULTS (measured 2026-12-15, the default sample of 14 subjects, 35 parents; 7
 * subjects have 3 or more parents):
 *
 *   Family shape: identical. No person, sibling, parent>child edge (inside the
 *   persons today's read returns), Couple or fact differs either way.
 *
 *   Calls: 49 today against 28 with /families (one per subject plus /families).
 *   /families answered in 316-1840 ms.
 *
 *   Refs: 36 relationships carry refs today; FAMILIES lacks them on 17, across 7
 *   of the 14 subjects, and gains none. All 17 are relationships that do not name
 *   the subject: 9 Couples of a parent (4 between the subject's own parents, 5
 *   with a parent's other spouse) and 8 sibling CAPRs, which today's parent reads
 *   alone supply (spec §5, "From a parent's read"). Asking
 *   /families for `sourceDescriptions=true` adds none of them.
 *
 *   So /families cannot replace the parent reads without dropping relationship
 *   sources, and the fan-out stays (issue #5344's decision rule). Not covered:
 *   the sample has no merged (301) or living (204) parent; the refs alone decide.
 */
import { writeFileSync } from "node:fs";
import { LOCAL } from "../src/auth/principal.js";
import { readPerson } from "../src/tools/person-read.js";
import { fsFetch } from "../src/utils/fs-fetch.js";
import { TREE_PERSONS_BASE, TREE_PERSON_ACCEPT } from "../src/utils/tree-person-status.js";

/** KNDX-MKG and LVJK-9TQ are `probe-relationship-sources.ts`'s subjects; the rest are
 *  committed e2e subjects, eight of them children with three or more parents in their
 *  fixture's unstripped tree. */
const DEFAULT_SAMPLE = [
  "KNDX-MKG",
  "LVJK-9TQ",
  "LCPC-PZK",
  "MNFL-T24",
  "GVTB-WL6",
  "M76V-5PF",
  "KLYT-G3Q",
  "KPHL-7TZ",
  "K82B-312",
  "L4ZG-21Q",
  "GPZR-3X2",
  "LJK2-N4P",
  "MGDD-CFW",
  "LDK6-6SH",
];

const HEADERS = { Accept: TREE_PERSON_ACCEPT, "Accept-Language": "en" };

type Obj = Record<string, any>;

async function getJson(url: string): Promise<{ status: number; ms: number; body: Obj | null }> {
  const started = Date.now();
  const res = await fsFetch(LOCAL, url, { headers: HEADERS, redirect: "manual" });
  const text = await res.text();
  return { status: res.status, ms: Date.now() - started, body: text ? JSON.parse(text) : null };
}

function rels(body: Obj): Obj[] {
  return [...(body.relationships ?? []), ...(body.childAndParentsRelationships ?? [])];
}

/** `families` merged into `subject`: persons by id, relationships by id. A copy with
 *  refs wins over one without, so FAMILIES gets every ref either call holds. */
function mergeFamilies(subject: Obj, families: Obj): Obj {
  const persons = new Map<string, Obj>();
  for (const p of [...(subject.persons ?? []), ...(families.persons ?? [])]) {
    const had = persons.get(p.id);
    if (!had || (p.facts ?? []).length > (had.facts ?? []).length) persons.set(p.id, p);
  }
  const byId = (key: string) => {
    const out = new Map<string, Obj>();
    for (const r of [...(subject[key] ?? []), ...(families[key] ?? [])]) {
      const had = out.get(r.id);
      if (!had || ((had.sources ?? []).length === 0 && (r.sources ?? []).length > 0)) out.set(r.id, r);
    }
    return [...out.values()];
  };
  return {
    persons: [...persons.values()],
    relationships: byId("relationships"),
    childAndParentsRelationships: byId("childAndParentsRelationships"),
  };
}

function parentsOf(body: Obj, pid: string): string[] {
  const out = new Set<string>();
  for (const c of body.childAndParentsRelationships ?? []) {
    if (c.child?.resourceId !== pid) continue;
    for (const p of [c.parent1, c.parent2]) if (p?.resourceId) out.add(p.resourceId);
  }
  return [...out];
}

function edges(body: Obj): Set<string> {
  const out = new Set<string>();
  for (const c of body.childAndParentsRelationships ?? []) {
    const child = c.child?.resourceId;
    if (!child) continue;
    const sides: Array<[Obj | undefined, Obj[] | undefined]> = [
      [c.parent1, c.parent1Facts],
      [c.parent2, c.parent2Facts],
    ];
    for (const [p, facts] of sides) {
      if (!p?.resourceId) continue;
      const type = (facts ?? []).map((f: Obj) => String(f.type).split("/").pop()).sort().join("+") || "-";
      out.add(`${p.resourceId}>${child}:${type}`);
    }
  }
  return out;
}

function siblings(body: Obj, pid: string, parents: string[]): Set<string> {
  const out = new Set<string>();
  for (const c of body.childAndParentsRelationships ?? []) {
    const child = c.child?.resourceId;
    if (!child || child === pid) continue;
    if (parents.includes(c.parent1?.resourceId) || parents.includes(c.parent2?.resourceId)) out.add(child);
  }
  return out;
}

function couples(body: Obj): Set<string> {
  return new Set(
    (body.relationships ?? [])
      .filter((r: Obj) => String(r.type).endsWith("/Couple"))
      .map((r: Obj) => r.id as string),
  );
}

function factSig(p: Obj): string {
  return (p.facts ?? [])
    .map((f: Obj) => `${String(f.type).split("/").pop()}|${f.date?.original ?? ""}|${f.place?.original ?? ""}`)
    .sort()
    .join(";");
}

/** A relationship whose refs FAMILIES lacks: its kind, and whether it names the subject. */
function describe(r: Obj, subject: string, refs: number): Obj {
  const ends = [r.person1, r.person2, r.parent1, r.parent2, r.child]
    .map((e: Obj | undefined) => e?.resourceId)
    .filter(Boolean);
  const kind = r.child ? "CAPR" : String(r.type).split("/").pop();
  return { id: r.id, kind, refs, namesSubject: ends.includes(subject) };
}

function minus<T>(a: Set<T>, b: Set<T>): T[] {
  return [...a].filter((x) => !b.has(x));
}

async function probe(pid: string, dump: Obj): Promise<Obj> {
  const today = await readPerson(pid, { relativeSources: false, memories: false }, LOCAL);
  const resolved = today.resolvedId;
  if (!today.raw) return { pid, resolved, skipped: "no raw body (living subject?)" };
  const T = today.raw as Obj;

  const subject = await getJson(`${TREE_PERSONS_BASE}/${encodeURIComponent(resolved)}?relatives=true&sourceDescriptions=true`);
  const fam = await getJson(`${TREE_PERSONS_BASE}/${encodeURIComponent(resolved)}/families`);
  // The same call asking for source descriptions too, so a ref it holds back by
  // default is not counted as missing.
  const famSd = await getJson(`${TREE_PERSONS_BASE}/${encodeURIComponent(resolved)}/families?sourceDescriptions=true`);
  dump[pid] = { today: T, subject: subject.body, families: fam.body, familiesSd: famSd.body };
  if (fam.status !== 200 || !fam.body || !subject.body) return { pid, resolved, familiesStatus: fam.status };
  const F = mergeFamilies(mergeFamilies(subject.body, fam.body), famSd.body ?? {});

  const parents = parentsOf(T, resolved);
  const parentStatus: Record<string, number> = {};
  for (const p of parents) {
    const r = await fsFetch(LOCAL, `${TREE_PERSONS_BASE}/${encodeURIComponent(p)}`, { headers: HEADERS, redirect: "manual" });
    await r.text();
    parentStatus[p] = r.status;
  }

  const idsT = new Set<string>((T.persons ?? []).map((p: Obj) => p.id));
  const idsF = new Set<string>((F.persons ?? []).map((p: Obj) => p.id));
  const factsLess: string[] = [];
  const factsDiffer: string[] = [];
  for (const p of T.persons ?? []) {
    const f = (F.persons ?? []).find((q: Obj) => q.id === p.id);
    if (!f) continue;
    if ((f.facts ?? []).length < (p.facts ?? []).length) factsLess.push(`${p.id} ${(p.facts ?? []).length}->${(f.facts ?? []).length}`);
    else if (factSig(f) !== factSig(p)) factsDiffer.push(p.id);
  }
  const refsLost: Obj[] = [];
  const refsGained: string[] = [];
  let refsInToday = 0;
  const fRels = new Map(rels(F).map((r) => [r.id, r]));
  for (const r of rels(T)) {
    const t = (r.sources ?? []).length;
    const f = (fRels.get(r.id)?.sources ?? []).length;
    if (t > 0) refsInToday++;
    if (t > 0 && f === 0) refsLost.push(describe(r, resolved, t));
    if (f > 0 && t === 0) refsGained.push(`${r.id}(${f})`);
  }
  // Inside TODAY's persons only, since `pruneCaprs` drops edges to anyone else.
  const inT = (e: string) => {
    const [pc] = e.split(":");
    const [p, c] = pc.split(">");
    return idsT.has(p) && idsT.has(c);
  };
  const edgesT = new Set([...edges(T)].filter(inT));
  const edgesF = new Set([...edges(F)].filter(inT));

  return {
    pid,
    resolved,
    parents: parentStatus,
    calls: { today: 1 + parents.length, families: 2 },
    familiesMs: fam.ms,
    persons: { today: idsT.size, families: idsF.size, onlyToday: minus(idsT, idsF), onlyFamilies: minus(idsF, idsT) },
    siblings: {
      today: siblings(T, resolved, parents).size,
      onlyToday: minus(siblings(T, resolved, parents), siblings(F, resolved, parents)),
      onlyFamilies: minus(siblings(F, resolved, parents), siblings(T, resolved, parents)),
    },
    edges: { today: edgesT.size, onlyToday: minus(edgesT, edgesF), onlyFamilies: minus(edgesF, edgesT) },
    couples: { onlyToday: minus(couples(T), couples(F)), onlyFamilies: minus(couples(F), couples(T)) },
    facts: { fewerInFamilies: factsLess, differ: factsDiffer },
    refs: { relationshipsWithRefsToday: refsInToday, lost: refsLost, gained: refsGained },
  };
}

const pids = process.argv.slice(2).length > 0 ? process.argv.slice(2) : DEFAULT_SAMPLE;
const dump: Obj = {};
const results: Obj[] = [];
for (const pid of pids) {
  try {
    const r = await probe(pid, dump);
    results.push(r);
    console.log(JSON.stringify(r));
  } catch (err) {
    results.push({ pid, error: String(err) });
    console.log(JSON.stringify({ pid, error: String(err) }));
  }
}
writeFileSync(new URL("./probe-person-families.out.json", import.meta.url), JSON.stringify(dump, null, 2));

const ok = results.filter((r) => r.refs);
const sum = (f: (r: Obj) => number) => ok.reduce((n, r) => n + f(r), 0);
const statuses = ok.flatMap((r) => Object.values(r.parents as Record<string, number>));
console.log("\nSUMMARY");
console.log(`subjects read: ${ok.length} of ${pids.length}`);
console.log(`parents: ${statuses.length} (${statuses.filter((s) => s === 301).length} merged, ${statuses.filter((s) => s === 204).length} living); subjects with 3+ parents: ${ok.filter((r) => Object.keys(r.parents).length >= 3).length}`);
console.log(`calls: today ${sum((r) => r.calls.today)}, families ${sum((r) => r.calls.families)}`);
console.log(`persons only in today: ${sum((r) => r.persons.onlyToday.length)}; only in families: ${sum((r) => r.persons.onlyFamilies.length)}`);
console.log(`siblings only in today: ${sum((r) => r.siblings.onlyToday.length)}; only in families: ${sum((r) => r.siblings.onlyFamilies.length)}`);
console.log(`edges only in today: ${sum((r) => r.edges.onlyToday.length)}; only in families: ${sum((r) => r.edges.onlyFamilies.length)}`);
console.log(`couples only in today: ${sum((r) => r.couples.onlyToday.length)}; only in families: ${sum((r) => r.couples.onlyFamilies.length)}`);
console.log(`persons with fewer facts in families: ${sum((r) => r.facts.fewerInFamilies.length)}; other fact differences: ${sum((r) => r.facts.differ.length)}`);
console.log(`relationships with refs today: ${sum((r) => r.refs.relationshipsWithRefsToday)}; refs lost with families: ${sum((r) => r.refs.lost.length)} on ${ok.filter((r) => r.refs.lost.length > 0).length} subjects; gained: ${sum((r) => r.refs.gained.length)}`);
const lost = ok.flatMap((r) => r.refs.lost as Obj[]);
const kinds: Record<string, number> = {};
for (const l of lost) kinds[`${l.kind}${l.namesSubject ? " naming the subject" : " not naming the subject"}`] = (kinds[`${l.kind}${l.namesSubject ? " naming the subject" : " not naming the subject"}`] ?? 0) + 1;
console.log(`lost, by kind: ${JSON.stringify(kinds)}`);
console.log(`calls: /families ms ${ok.map((r) => r.familiesMs).join(", ")}`);
