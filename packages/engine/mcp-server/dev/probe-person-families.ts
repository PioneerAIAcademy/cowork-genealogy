/**
 * Evidence trail behind issue #5344: can one `GET /platform/tree/persons/{pid}/families`
 * call replace person_read's sibling fan-out (one read per parent)?
 *
 * QUESTION: for a subject, does `/families` return everything today's parent reads
 * supply to `readPerson`?
 *
 *   1. siblings: the children of each parent, and nothing else
 *   2. parent-child subtypes (from the CAPRs' parent1Facts / parent2Facts)
 *   3. the source refs of relationships that name a parent and not the subject (the
 *      parents' Couple, a sibling's CAPR), which the subject's own read carries
 *      without refs
 *   4. merged parents (a parent read answers 301)
 *   5. the relatives' facts
 *
 * Per subject it runs today's `readPerson` (its merged raw body is the baseline),
 * re-reads the subject and each parent itself so every status is seen (`readPerson`
 * hides them), calls `/families` once, and builds a candidate the way `mergeSiblings`
 * would from `/families`: the subject's body plus the children of each subject parent
 * found in `/families`, CAPRs pruned to known persons, refs filled by relationship id.
 * The candidate is diffed against the baseline. Nothing private is imported from
 * person-read.ts; the merge is re-done here.
 *
 * "Lacks refs" means: a parent read carries refs for a relationship id that the
 * subject's read holds without refs, and `/families` holds it without refs too. A
 * relationship with no refs on either side is not counted.
 *
 * Usage:
 *   cd packages/engine/mcp-server
 *   npx tsx dev/probe-person-families.ts                 # the 15-person sample below
 *   npx tsx dev/probe-person-families.ts G7XY-2ZQ ...    # any subjects
 *   npx tsx dev/probe-person-families.ts --scan 30       # sample + 30 e2e fixture subjects
 *   (requires a prior desktop `login`: npx tsx dev/try-login.ts)
 *
 * Prints person ids and counts only, never names. Writes every raw body to
 * dev/probe-person-families.out.json (gitignored: real person data).
 *
 * RESULTS (2026-12-15, `npx tsx dev/probe-person-families.ts --scan 30`: the 15-person
 * sample plus the first 30 e2e fixture subjects, 45 subjects, all comparable):
 *
 *   /families answers 200 for all 45 and carries everything EXCEPT item 3:
 *   - persons[], siblings, parent-child edges with subtype (913 CAPRs in the baselines:
 *     168 BiologicalParent, 3 StepParent, 4 GuardianParent facts) and couples: identical
 *     on all 45. Couples cannot differ by construction (both sides start from the
 *     subject's own read, and the fan-out merges no Couple), so that row tests nothing.
 *   - relatives' facts: 506 relatives compared, 0 differ (fact types, count included).
 *   - the subject's own refs: 410 of 410 resolve in `/families?sourceDescriptions=true`.
 *   - item 3: 23 relationships, on 16 subjects, carry refs only a parent read has (18
 *     Couples, 3 sibling CAPRs, 2 CAPRs making a parent the child). `/families` carries
 *     refs for 0 of 23: it follows the person-read rule (refs only on a relationship
 *     naming the person asked about). 15 of the 23 reach readPerson's answer, read as
 *     source_screen reads (12 Couples, 3 sibling CAPRs, on 13 of 45 subjects); the other
 *     8 name a person outside persons[] and leave with their dangling edge.
 *   - calls: 126 today (1 + 81 parent reads), 90 with /families (2 a subject). Saving 36
 *     calls would cost the source refs of 15 relationships in the answer.
 *   Reading each such relationship by id instead (`links.relationship`) cannot tell in
 *   advance which carry refs, so it means one read per parents' Couple and per sibling
 *   CAPR: more calls than reading the parents.
 *
 *   Merged and living parents: 0 of 81 parent reads answered 301 or 204 (81 x 200). No
 *   committed e2e tree carries a living person (0 of 330), and `parentIdsOf` reads only
 *   parents the subject's read returned. The finding above rests on item 3, which does
 *   not depend on either case.
 *
 *   A defect planted in the candidate (a dropped sibling, a relative's emptied facts, a
 *   stripped subtype) shows in the persons, siblings, edges and facts rows.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL } from "../src/auth/principal.js";
import { readPerson } from "../src/tools/person-read.js";
import { fsFetch } from "../src/utils/fs-fetch.js";
import { extractPersonId } from "../src/utils/tree-person-status.js";

const TREE = "https://api.familysearch.org/platform/tree/persons";
const HEADERS = { Accept: "application/x-fs-v1+json", "Accept-Language": "en" };
/** person-read.ts follows one redirect, for the subject and for a parent. */
const MAX_REDIRECTS = 1;
/** Generous, so the 40s budget never cuts a parent out of the baseline. */
const BASELINE_DEADLINE_MS = 10 * 60_000;
/** FamilySearch throttles a burst (429, Retry-After). A throttled subject is retried after a
 *  pause, and a short gap separates subjects, so throttling never stands in for a finding. */
const THROTTLE_PAUSE_MS = 60_000;
const THROTTLE_RETRIES = 3;
const BETWEEN_SUBJECTS_MS = 2_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isThrottle = (e: unknown) => /rate limit|Retry-After|429/i.test(String((e as Error)?.message ?? e));

/** `readPerson`, retried after a pause when FamilySearch throttles it. */
async function readPersonPatiently(pid: string, relativeSources: boolean) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await readPerson(pid, { deadline: Date.now() + BASELINE_DEADLINE_MS, relativeSources, memories: false }, LOCAL);
    } catch (e) {
      if (!isThrottle(e) || attempt >= THROTTLE_RETRIES) throw e;
      console.error(`  throttled on ${pid}; waiting ${THROTTLE_PAUSE_MS / 1000}s`);
      await sleep(THROTTLE_PAUSE_MS);
    }
  }
}

/** The two subjects of dev/probe-relationship-sources.ts; 3+-parent children from the
 *  committed e2e trees; five e2e fixture subjects. */
const SAMPLE = [
  "KNDX-MKG", "LVJK-9TQ",
  "LJK2-JBH", "2761-R34", "GPZR-3X2", "9SDX-1PT", "K82B-312", "LDK6-6SH", "LJK2-N4P", "LJK2-JPS",
  "GRS9-MCH", "L8PL-3W8", "KWJZ-ZNT", "GCT1-F3Q", "LKFW-9XH",
];

type Obj = Record<string, any>;

/** A Family Tree person id: two groups of letters and digits, e.g. KNDX-MKG, 9SDX-1PT. */
const PID_SHAPE = /^[0-9A-Z]{4}-[0-9A-Z]{3,4}$/;

interface Got {
  status: number;
  body: Obj | null;
  location: string | null;
}

async function get(path: string): Promise<Got> {
  try {
    const res = await fsFetch(LOCAL, `${TREE}/${path}`, { headers: HEADERS, redirect: "manual" });
    const text = res.status === 200 ? await res.text() : "";
    return { status: res.status, body: text ? JSON.parse(text) : null, location: res.headers.get("location") };
  } catch (e) {
    return { status: -1, body: { error: String(e) }, location: null };
  }
}

const relsOf = (b: Obj | null): Obj[] => [...(b?.relationships ?? []), ...(b?.childAndParentsRelationships ?? [])];
const caprsOf = (b: Obj | null): Obj[] => b?.childAndParentsRelationships ?? [];
const refsOf = (r: Obj | undefined): string[] =>
  ((r?.sources ?? []) as Obj[]).map((s) => s.descriptionId ?? s.description ?? "?").sort();
const idsOf = (b: Obj | null): Set<string> => new Set(((b?.persons ?? []) as Obj[]).map((p) => p.id).filter(Boolean));

/** As `parentIdsOf`: the subject's parents, restricted to persons its read returned. */
function parentIdsOf(body: Obj, pid: string): string[] {
  const returned = idsOf(body);
  const out = new Set<string>();
  for (const c of caprsOf(body)) {
    if (c.child?.resourceId !== pid) continue;
    for (const ref of [c.parent1, c.parent2]) if (ref?.resourceId && returned.has(ref.resourceId)) out.add(ref.resourceId);
  }
  return [...out];
}

/** `parent|child|subtype` for every CAPR edge whose endpoints are both in persons[]. */
function edgesOf(body: Obj): Set<string> {
  const known = idsOf(body);
  const out = new Set<string>();
  for (const c of caprsOf(body)) {
    const child = c.child?.resourceId;
    if (!child || !known.has(child)) continue;
    for (const [ref, facts] of [[c.parent1, c.parent1Facts], [c.parent2, c.parent2Facts]] as const) {
      if (!ref?.resourceId || !known.has(ref.resourceId)) continue;
      const subtype = ((facts ?? []) as Obj[]).map((f) => String(f.type ?? "").split("/").pop()).sort().join("+") || "-";
      out.add(`${ref.resourceId}|${child}|${subtype}`);
    }
  }
  return out;
}

/** Couple relationship ids whose two persons are both in persons[]. */
function couplesOf(body: Obj): Set<string> {
  const known = idsOf(body);
  return new Set(
    ((body.relationships ?? []) as Obj[])
      .filter((r) => /Couple/.test(r.type ?? "") && known.has(r.person1?.resourceId) && known.has(r.person2?.resourceId))
      .map((r) => r.id),
  );
}

function factSig(p: Obj): string {
  return ((p.facts ?? []) as Obj[]).map((f) => String(f.type ?? "").split("/").pop()).sort().join(",");
}

/** The candidate: `mergeSiblings`' rules, fed by `/families` instead of the parent reads. */
function buildCandidate(subject: Obj, families: Obj, pid: string, parents: string[], survivorToAsked: Map<string, string>): Obj {
  const remap = (ref: Obj | undefined) =>
    ref?.resourceId && survivorToAsked.has(ref.resourceId) ? { ...ref, resourceId: survivorToAsked.get(ref.resourceId) } : ref;
  const famCaprs: Obj[] = caprsOf(families).map((c) => ({ ...c, parent1: remap(c.parent1), parent2: remap(c.parent2) }));
  const famPersons = new Map(((families.persons ?? []) as Obj[]).map((p) => [p.id, p]));
  const persons = [...((subject.persons ?? []) as Obj[])];
  const known = idsOf(subject);
  const candidates: Obj[] = [];
  for (const c of famCaprs) {
    const child = c.child?.resourceId;
    if (!child || child === pid) continue;
    if (!parents.some((p) => c.parent1?.resourceId === p || c.parent2?.resourceId === p)) continue;
    const person = famPersons.get(child);
    if (!person) continue;
    if (!known.has(child)) {
      persons.push(person);
      known.add(child);
    }
    candidates.push(c);
  }
  // pruneCaprs: endpoints to known persons, one edge per parent-child pair.
  const seen = new Set<string>();
  for (const c of caprsOf(subject)) for (const r of [c.parent1, c.parent2]) if (r?.resourceId) seen.add(`${r.resourceId}|${c.child?.resourceId}`);
  const pruned: Obj[] = [];
  for (const c of candidates) {
    const child = c.child.resourceId;
    const k1 = c.parent1?.resourceId && known.has(c.parent1.resourceId) && !seen.has(`${c.parent1.resourceId}|${child}`);
    const k2 = c.parent2?.resourceId && known.has(c.parent2.resourceId) && !seen.has(`${c.parent2.resourceId}|${child}`);
    if (!k1 && !k2) continue;
    if (k1) seen.add(`${c.parent1.resourceId}|${child}`);
    if (k2) seen.add(`${c.parent2.resourceId}|${child}`);
    pruned.push({ ...c, ...(k1 ? {} : { parent1: undefined, parent1Facts: undefined }), ...(k2 ? {} : { parent2: undefined, parent2Facts: undefined }) });
  }
  // fillSourceRefs: by relationship id, only where the subject's copy has none.
  const famRefs = new Map(relsOf(families).filter((r) => r.id && (r.sources ?? []).length).map((r) => [r.id, r.sources]));
  const fill = (r: Obj) => (!(r.sources ?? []).length && famRefs.has(r.id) ? { ...r, sources: famRefs.get(r.id) } : r);
  return {
    ...subject,
    persons,
    relationships: ((subject.relationships ?? []) as Obj[]).map(fill),
    childAndParentsRelationships: [...caprsOf(subject).map(fill), ...pruned],
  };
}

const diff = (a: Set<string>, b: Set<string>) => ({
  onlyToday: [...a].filter((x) => !b.has(x)),
  onlyFamilies: [...b].filter((x) => !a.has(x)),
});

/** couple: the parents' Couple (or a parent's other Couple). siblingCapr: a CAPR making a
 *  sibling a child of a subject parent. parentParentage: a CAPR making a subject parent
 *  the child (the grandparents' link to the parent). other: anything else. */
type RefKind = "couple" | "siblingCapr" | "parentParentage" | "other";
const noKinds = (): Record<RefKind, number> => ({ couple: 0, siblingCapr: 0, parentParentage: 0, other: 0 });

interface Totals {
  subjects: number;
  notComparable: string[];
  parentReads: number;
  parentStatuses: Record<string, number>;
  redirectsFollowed: number;
  callsToday: number;
  callsFamilies: number;
  familiesStatuses: Record<string, number>;
  /** Relationships whose refs only a parent read carries, by kind. */
  parentOnlyRefs: Record<RefKind, number>;
  /** ...of those, the ones whose edge in readPerson's ANSWER carries refs, read the way
   *  source_screen reads (`relativeSources: true`). The rest name a person outside persons[]
   *  and are dropped with their dangling edge. */
  parentOnlyRefsInAnswer: Record<RefKind, number>;
  /** Subjects whose answer read failed, so `parentOnlyRefsInAnswer` misses their refs. */
  inAnswerUnmeasured: string[];
  /** ...of those, the ones `/families` carries refs for. */
  familiesCarries: Record<RefKind, number>;
  relativesFactsCompared: number;
  relativesFactsDiffer: number;
  subjectRefs: number;
  subjectRefsInFamiliesDescriptions: number;
  subjectsWithDiffs: Record<string, number>;
}

async function probe(asked: string, raw: Obj, t: Totals): Promise<string> {
  let base;
  try {
    base = await readPersonPatiently(asked, false);
  } catch (e) {
    t.notComparable.push(asked);
    return `${asked}: not comparable (readPerson: ${String((e as Error).message).slice(0, 80)})`;
  }
  const pid = base.resolvedId;
  if (!base.raw) {
    t.notComparable.push(asked);
    return `${asked}: not comparable (no body: living or hidden subject)`;
  }
  const subject = await get(`${pid}?relatives=true&sourceDescriptions=true`);
  if (subject.status !== 200 || !subject.body) {
    t.notComparable.push(asked);
    return `${asked}: not comparable (subject re-read ${subject.status})`;
  }
  t.subjects++;
  const parents = parentIdsOf(subject.body, pid);

  // Today's parent reads, observed.
  const survivorToAsked = new Map<string, string>();
  const parentBodies: Obj[] = [];
  let calls = 1;
  for (const parent of parents) {
    let id = parent;
    let r = await get(`${id}?relatives=true`);
    calls++;
    t.parentReads++;
    let follows = 0;
    while (r.status === 301 && follows < MAX_REDIRECTS) {
      const next = r.location ? extractPersonId(r.location) : null;
      t.parentStatuses["301"] = (t.parentStatuses["301"] ?? 0) + 1;
      if (!next) break;
      id = next;
      r = await get(`${id}?relatives=true`);
      calls++;
      follows++;
      t.redirectsFollowed++;
    }
    t.parentStatuses[String(r.status)] = (t.parentStatuses[String(r.status)] ?? 0) + 1;
    raw[`${pid}/parent/${parent}`] = r;
    if (id !== parent) survivorToAsked.set(id, parent);
    if (r.status === 200 && r.body) parentBodies.push(r.body);
  }
  t.callsToday += calls;

  const fam = await get(`${pid}/families?sourceDescriptions=true`);
  t.callsFamilies += 2;
  t.familiesStatuses[String(fam.status)] = (t.familiesStatuses[String(fam.status)] ?? 0) + 1;
  raw[`${pid}/subject`] = subject;
  raw[`${pid}/families`] = fam;
  raw[`${pid}/baseline`] = base.raw;
  if (fam.status !== 200 || !fam.body) return `${asked}: /families answered ${fam.status}; candidate empty`;

  // Item 3, with its denominator.
  const subjRel = new Map(relsOf(subject.body).map((r) => [r.id, r]));
  const famRel = new Map(relsOf(fam.body).map((r) => [r.id, r]));
  const parentSet = new Set(parents);
  const counted = new Set<string>();
  const found: Array<{ r: Obj; kind: RefKind; carried: boolean }> = [];
  for (const body of parentBodies) {
    for (const r of relsOf(body)) {
      if (!r.id || counted.has(r.id) || !(r.sources ?? []).length) continue;
      const mine = subjRel.get(r.id);
      if (!mine || (mine.sources ?? []).length) continue;
      counted.add(r.id);
      const isCouple = /Couple/.test(r.type ?? "");
      const namesParentAsParent = parentSet.has(r.parent1?.resourceId) || parentSet.has(r.parent2?.resourceId);
      const kind: RefKind = isCouple ? "couple"
        : r.child?.resourceId !== pid && namesParentAsParent ? "siblingCapr"
        : parentSet.has(r.child?.resourceId) ? "parentParentage"
        : "other";
      const carried = refsOf(famRel.get(r.id)).length > 0;
      t.parentOnlyRefs[kind]++;
      if (carried) t.familiesCarries[kind]++;
      found.push({ r, kind, carried });
    }
  }
  // Does each one reach the answer? Read as source_screen does, so the edge refs are resolved.
  const refNotes: string[] = [];
  if (found.length) {
    let edges: Awaited<ReturnType<typeof readPerson>>["result"]["relationships"] | undefined;
    try {
      edges = (await readPersonPatiently(pid, true)).result.relationships;
    } catch (e) {
      t.inAnswerUnmeasured.push(pid);
      refNotes.push(`answer read failed (${String((e as Error).message).slice(0, 60)})`);
    }
    if (edges) {
    for (const { r, kind, carried } of found) {
      const sourced = (e: { sources?: unknown[] }) => (e.sources ?? []).length > 0;
      const inAnswer = /Couple/.test(r.type ?? "")
        ? edges.some((e) => e.type === "Couple" && sourced(e) &&
            new Set([e.person1, e.person2]).has(r.person1?.resourceId) && new Set([e.person1, e.person2]).has(r.person2?.resourceId))
        : edges.some((e) => e.type === "ParentChild" && sourced(e) && e.child === r.child?.resourceId &&
            (e.parent === r.parent1?.resourceId || e.parent === r.parent2?.resourceId));
      if (inAnswer) t.parentOnlyRefsInAnswer[kind]++;
      refNotes.push(`${kind}:${r.id}${inAnswer ? "[in answer]" : "[not in answer]"}${carried ? "(families has)" : "(families lacks)"}`);
    }
    }
  }

  // The subject's own refs in /families' descriptions.
  const me = ((subject.body.persons ?? []) as Obj[]).find((p) => p.id === pid);
  const famDescs = new Set(((fam.body.sourceDescriptions ?? []) as Obj[]).map((d) => d.id));
  const myRefs = ((me?.sources ?? []) as Obj[]).map((s) => s.descriptionId).filter(Boolean);
  t.subjectRefs += myRefs.length;
  t.subjectRefsInFamiliesDescriptions += myRefs.filter((d: string) => famDescs.has(d)).length;

  // Candidate vs baseline.
  const cand = buildCandidate(subject.body, fam.body, pid, parents, survivorToAsked);
  const baseline = base.raw as Obj;
  const subjIds = idsOf(subject.body);
  const sibs = (b: Obj) => new Set([...idsOf(b)].filter((id) => !subjIds.has(id)));
  const d = {
    persons: diff(idsOf(baseline), idsOf(cand)),
    siblings: diff(sibs(baseline), sibs(cand)),
    edges: diff(edgesOf(baseline), edgesOf(cand)),
    couples: diff(couplesOf(baseline), couplesOf(cand)),
    refs: { onlyToday: [] as string[], onlyFamilies: [] as string[] },
    facts: [] as string[],
  };
  const candRel = new Map(relsOf(cand).map((r) => [r.id, r]));
  for (const r of relsOf(baseline)) {
    if (!r.id) continue;
    const a = refsOf(r).join(",");
    const b = refsOf(candRel.get(r.id)).join(",");
    if (a !== b) {
      if (a) d.refs.onlyToday.push(r.id);
      else d.refs.onlyFamilies.push(r.id);
    }
  }
  const candPersons = new Map(((cand.persons ?? []) as Obj[]).map((p) => [p.id, p]));
  for (const p of (baseline.persons ?? []) as Obj[]) {
    const q = candPersons.get(p.id);
    if (!q || p.id === pid) continue;
    t.relativesFactsCompared++;
    if (factSig(p) !== factSig(q)) {
      t.relativesFactsDiffer++;
      d.facts.push(p.id);
    }
  }
  const parts: string[] = [];
  for (const [k, v] of Object.entries(d)) {
    const n = Array.isArray(v) ? v.length : v.onlyToday.length + v.onlyFamilies.length;
    if (n) {
      t.subjectsWithDiffs[k] = (t.subjectsWithDiffs[k] ?? 0) + 1;
      parts.push(`${k}=${JSON.stringify(v)}`);
    }
  }
  return `${asked}${asked !== pid ? `->${pid}` : ""}: parents=${parents.length} calls today=${calls} families=2 ` +
    `siblings today=${sibs(baseline).size} families=${sibs(cand).size}` +
    (refNotes.length ? ` parent-only refs: ${refNotes.join(" ")}` : " parent-only refs: none") +
    (parts.length ? `\n    DIFF ${parts.join(" ")}` : "\n    no diff");
}

function fixtureSubjects(n: number): string[] {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "eval", "tests", "e2e");
  const out: string[] = [];
  for (const slug of readdirSync(root).sort()) {
    try {
      const f = JSON.parse(readFileSync(join(root, slug, "fixture.json"), { encoding: "utf-8" }));
      const pid = f.source_pid;
      // A PID-less fixture carries a placeholder such as "PID-TODO".
      if (typeof pid === "string" && PID_SHAPE.test(pid) && !SAMPLE.includes(pid) && !out.includes(pid)) out.push(pid);
    } catch {
      // A fixture with no fixture.json or no source_pid is skipped.
    }
  }
  return out.slice(0, n);
}

const argv = process.argv.slice(2);
const scanAt = argv.indexOf("--scan");
const scan = scanAt >= 0 ? Number(argv[scanAt + 1]) : 0;
if (scanAt >= 0 && !(Number.isInteger(scan) && scan > 0)) throw new Error("--scan takes a positive whole number");
const named = argv.filter((a, i) => !a.startsWith("--") && (scanAt < 0 || i !== scanAt + 1));
const subjects = [...(named.length ? named : SAMPLE), ...fixtureSubjects(scan)];

const totals: Totals = {
  subjects: 0, notComparable: [], parentReads: 0, parentStatuses: {}, redirectsFollowed: 0,
  callsToday: 0, callsFamilies: 0, familiesStatuses: {},
  parentOnlyRefs: noKinds(), parentOnlyRefsInAnswer: noKinds(), inAnswerUnmeasured: [], familiesCarries: noKinds(),
  relativesFactsCompared: 0, relativesFactsDiffer: 0, subjectRefs: 0, subjectRefsInFamiliesDescriptions: 0,
  subjectsWithDiffs: {},
};
const raw: Obj = {};
for (const s of subjects) {
  console.log(await probe(s, raw, totals));
  await sleep(BETWEEN_SUBJECTS_MS);
}
const nonOk = Object.entries(totals.parentStatuses).filter(([k]) => k !== "200");
if (nonOk.length) console.log(`\nNOTE: parent reads answered ${JSON.stringify(Object.fromEntries(nonOk))}; readPerson's baseline drops those parents' siblings and refs, so a diff on those subjects may be throttling, not /families.`);
console.log(`\nmeasured ${new Date().toISOString().slice(0, 10)}, ${subjects.length} subjects asked`);
console.log(JSON.stringify(totals, null, 2));
const OUT = join(dirname(fileURLToPath(import.meta.url)), "probe-person-families.out.json");
writeFileSync(OUT, JSON.stringify({ totals, raw }, null, 2), { encoding: "utf-8" });
console.log(`raw bodies: ${OUT}`);
