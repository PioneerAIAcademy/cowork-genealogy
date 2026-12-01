// Replay the evidence view (src/utils/evidence-view.ts) over the e2e runs
// docs/plan/conclusion-tree.md § "Stage 2" names: the run logs committed at
// f73a26962 under eval/runlogs/e2e, dated 2026-09-01 or later, less
// anders-monsen-ancestry's 2026-10-05 run. Each run's view is built from its
// final research and tree and compared with:
//
//   minted facts  final-tree facts carrying `assertion_id` (materialize_facts'
//                 backlink): reproduced when the view shows that assertion on
//                 the same person.
//   agent edges   tree_edit add_relationship ops the person-evidence agent made
//                 that the tool accepted, one per run, type and endpoints:
//                 reproduced when the view shows the pair, typed or view-only.
//
// It also lists every child whose view shows a qualifying parent (untyped or
// Biological, same gender, not implied, not view-only, not hidden) beside a
// different tree parent, the input Stage 2b reads.
//
//   npx tsx dev/replay-evidence-view.ts [--verbose]
//
// Offline; reads every input (final research, tree, run log, starting tree) as
// committed at f73a26962. Exit is always 0: a different count is read and named,
// not a failure.

import { execFileSync } from "node:child_process";
import { evidenceView, type EvidenceView, type ViewRelationship } from "../src/utils/evidence-view.js";
import { isLiveAssertion } from "../src/utils/assertion-liveness.js";
import { isTwoParty, materializesToPersonFact } from "../src/utils/record-persona.js";
import { bareName, opsOf, repoRoot, responseOf, toolCalls } from "./runlog-calls.js";

const COMMIT = "f73a26962";
const SINCE = "2026-09-01";
const EXCLUDED = "eval/runlogs/e2e/anders-monsen-ancestry/run-2026-10-05_16-07-18.json";
const VERBOSE = process.argv.includes("--verbose");

function runsAtCommit(): string[] {
  return execFileSync("git", ["ls-tree", "-r", "--name-only", COMMIT, "eval/runlogs/e2e"], { cwd: repoRoot, encoding: "utf-8" })
    .split("\n")
    .filter((f) => /\/run-[0-9_-]+\.json$/.test(f))
    .filter((f) => f.slice(f.lastIndexOf("/run-") + 5) >= SINCE)
    .filter((f) => f !== EXCLUDED);
}

/** A file as committed at COMMIT, parsed: the counts do not move with the working tree. */
function readJson(path: string): any {
  return JSON.parse(
    execFileSync("git", ["show", `${COMMIT}:${path}`], { cwd: repoRoot, encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 }),
  );
}

const pairKey = (r: any): string | null => {
  if (r?.type === "ParentChild" && r.parent && r.child) return `P:${r.parent}>${r.child}`;
  if (r?.type === "Couple" && r.person1 && r.person2) return `C:${[r.person1, r.person2].sort().join("+")}`;
  return null;
};

interface Miss {
  run: string;
  detail: string;
  reason: string;
}

const runs = runsAtCommit();
let minted = 0;
let mintedHit = 0;
let mintedHitHidden = 0;
const mintedMiss: Miss[] = [];
let added = 0;
let addedHit = 0;
let edges = 0;
let edgesTyped = 0;
let edgesImplied = 0;
let edgesViewOnly = 0;
let edgesHidden = 0;
const edgeMiss: Miss[] = [];
const rivals: Miss[] = [];

for (const run of runs) {
  const base = run.replace(/\.json$/, "");
  const research = readJson(`${base}.final-research.json`);
  const tree = readJson(`${base}.final-tree.gedcomx.json`);
  const fixture = run.split("/")[3];
  let starting: any = null;
  try {
    starting = readJson(`eval/tests/e2e/${fixture}/starting-tree.gedcomx.json`);
  } catch {
    starting = null;
  }
  const short = run.replace("eval/runlogs/e2e/", "");
  const all: EvidenceView = evidenceView(research, tree, { includeHidden: true });
  const factsOf = new Map<string, EvidenceView["facts"]>();
  for (const f of all.facts) factsOf.set(f.personId, [...(factsOf.get(f.personId) ?? []), f]);
  const assertionById = new Map<string, any>((research.assertions ?? []).map((a: any) => [a.id, a]));
  const links = (research.person_evidence ?? []).filter((e: any) => e && e.superseded_by == null);

  // ── minted facts ─────────────────────────────────────────────────────────
  const startingFacts = new Set<string>();
  for (const p of starting?.persons ?? []) for (const f of p.facts ?? []) startingFacts.add(`${p.id}\u0000${f.id}`);
  for (const p of tree.persons ?? []) {
    for (const f of p.facts ?? []) {
      const rows = factsOf.get(p.id) ?? [];
      if (typeof f.assertion_id !== "string") {
        if (startingFacts.has(`${p.id}\u0000${f.id}`)) continue;
        added++;
        if (rows.some((r) => r.fact.type === f.type && (r.fact.date ?? "") === (f.date ?? "") && !r.hidden)) addedHit++;
        continue;
      }
      minted++;
      const row = rows.find((r) => r.evidence.some((e) => e.assertionId === f.assertion_id));
      if (row) {
        mintedHit++;
        if (row.hidden) mintedHitHidden++;
        continue;
      }
      const a = assertionById.get(f.assertion_id);
      let reason: string;
      if (!a) reason = "assertion not in final research";
      else if (!isLiveAssertion(a)) reason = `assertion retired (superseded_by ${a.superseded_by})`;
      else if (!materializesToPersonFact(a)) reason = `assertion fact_type '${a.fact_type}' maps to no person fact now`;
      else {
        const persona = (research.assertions ?? []).filter(
          (x: any) => isLiveAssertion(x) && x.record_id === a.record_id && x.record_role === a.record_role,
        );
        const toP = links.filter((e: any) => e.person_id === p.id && persona.some((x: any) => x.id === e.assertion_id));
        const oneParty = toP.filter((e: any) => !isTwoParty(assertionById.get(e.assertion_id)?.fact_type));
        if (toP.length === 0) {
          const elsewhere = [
            ...new Set(links.filter((e: any) => persona.some((x: any) => x.id === e.assertion_id)).map((e: any) => e.person_id)),
          ];
          reason = `no live link from persona '${a.record_role}' of ${a.record_id} to ${p.id}${
            elsewhere.length ? ` (linked to ${elsewhere.join(", ")})` : " (persona linked to no one)"
          }`;
        } else if (oneParty.length === 0) {
          reason = `persona '${a.record_role}' reaches ${p.id} only through two-party assertion(s) ${toP
            .map((e: any) => `${e.assertion_id} (${assertionById.get(e.assertion_id)?.fact_type})`)
            .join(", ")}`;
        } else reason = "linked, but not in the view (unexplained)";
      }
      mintedMiss.push({ run: short, detail: `${p.id} ${f.type} ${f.date ?? ""} ${f.place ?? f.value ?? ""} [${f.assertion_id}]`, reason });
    }
  }

  // ── agent edges ──────────────────────────────────────────────────────────
  const viewByPair = new Map<string, ViewRelationship>();
  for (const r of all.relationships) viewByPair.set(pairKey(r.relationship)!, r);
  const seen = new Set<string>();
  const log = readJson(run);
  const treePersons = new Set((tree.persons ?? []).map((p: any) => p.id));
  // A merge's absorbed person reads as its survivor ([survivor, absorbed] pairs).
  const survivorOf = new Map<string, string>();
  for (const call of toolCalls(log?.tool_calls ?? [])) {
    if (bareName(call) !== "merge_tree_persons" || call.is_error === true) continue;
    const merged = responseOf(call);
    if (merged ? merged.ok === false : /"ok"\s*:\s*false/.test(String(call.response_summary ?? ""))) continue;
    for (const pair of Array.isArray(call.args?.merges) ? call.args.merges : []) {
      if (Array.isArray(pair) && pair.length === 2) survivorOf.set(String(pair[1]), String(pair[0]));
    }
  }
  const current = (id: string): string => {
    let x = id;
    for (let i = 0; i < 10 && survivorOf.has(x); i++) x = survivorOf.get(x)!;
    return x;
  };
  for (const call of toolCalls(log?.tool_calls ?? [])) {
    if (bareName(call) !== "tree_edit" || call.agent_type !== "person-evidence") continue;
    const resp = responseOf(call);
    const accepted =
      call.is_error !== true &&
      (resp ? resp.ok !== false : !/"ok"\s*:\s*false/.test(String(call.response_summary ?? "")));
    if (!accepted) continue;
    for (const op of opsOf(call.args)) {
      if (op?.operation !== "add_relationship") continue;
      const raw = op.relationship ?? {};
      const rel =
        raw.type === "Couple"
          ? { ...raw, person1: current(raw.person1), person2: current(raw.person2) }
          : { ...raw, parent: current(raw.parent), child: current(raw.child) };
      const key = pairKey(rel);
      if (key === null || seen.has(key)) continue;
      seen.add(key);
      edges++;
      const label = `${rel.type}${rel.subtype ? `/${rel.subtype}` : ""} ${key.slice(2)}${
        op.sourceAssertionId ? ` [${op.sourceAssertionId}]` : ""
      }`;
      const row = viewByPair.get(key);
      if (row) {
        if (row.hidden) edgesHidden++;
        if (row.viewOnly) edgesViewOnly++;
        else {
          edgesTyped++;
          if (row.implied) edgesImplied++;
        }
        continue;
      }
      const ends = rel.type === "Couple" ? [rel.person1, rel.person2] : [rel.parent, rel.child];
      let reason: string;
      const missing = ends.filter((id: string) => !treePersons.has(id));
      if (missing.length) reason = `endpoint ${missing.join(", ")} not in the final tree (merged or removed)`;
      else if (!op.sourceAssertionId) reason = "no sourceAssertionId; no assertion in the view joins the pair";
      else {
        const a = assertionById.get(op.sourceAssertionId);
        const on = links.filter((e: any) => e.assertion_id === op.sourceAssertionId).map((e: any) => `${e.person_id}:${e.confidence}`);
        if (!a) reason = `source assertion ${op.sourceAssertionId} not in final research`;
        else if (!isLiveAssertion(a)) reason = `source assertion ${op.sourceAssertionId} retired`;
        else if (!isTwoParty(a.fact_type))
          reason = `source assertion is one-party '${a.fact_type}' of '${a.record_role}' (links: ${on.join(", ") || "none"})`;
        else
          reason = `source '${a.fact_type}' of '${a.record_role}' (${JSON.stringify(a.structured_value ?? {})}) linked to ${
            on.join(", ") || "no one"
          }`;
      }
      edgeMiss.push({ run: short, detail: label, reason });
    }
  }

  // ── qualifying view parents beside a different tree parent ────────────────
  const gender = new Map<string, string>((tree.persons ?? []).map((p: any) => [p.id, p.gender]));
  const treeParents = new Map<string, Set<string>>();
  for (const r of tree.relationships ?? []) {
    if (r?.type !== "ParentChild") continue;
    const sub = String(r.subtype ?? "").toLowerCase();
    if (sub !== "" && sub !== "biological") continue;
    treeParents.set(r.child, (treeParents.get(r.child) ?? new Set()).add(r.parent));
  }
  for (const r of evidenceView(research, tree).relationships) {
    const rel = r.relationship;
    if (rel.type !== "ParentChild" || r.implied || r.viewOnly || r.hidden) continue;
    const sub = String(rel.subtype ?? "").toLowerCase();
    if (sub !== "" && sub !== "biological") continue;
    const g = gender.get(rel.parent);
    if (g !== "Male" && g !== "Female") continue;
    const others = [...(treeParents.get(rel.child) ?? [])].filter((p) => p !== rel.parent && gender.get(p) === g);
    if (others.length === 0) continue;
    rivals.push({
      run: short,
      detail: `child ${rel.child}: view parent ${rel.parent} (${g}) beside tree parent ${others.join(", ")}`,
      reason: `evidence ${r.evidence.map((e) => e.assertionId).join(", ")}${
        (treeParents.get(rel.child) ?? new Set()).has(rel.parent) ? "; the view parent is also a tree parent" : ""
      }`,
    });
  }
}

function list(title: string, rows: Miss[]) {
  console.log(`\n${title}: ${rows.length}`);
  const shown = VERBOSE ? rows : rows.slice(0, 60);
  for (const m of shown) console.log(`  ${m.run}\n    ${m.detail}\n    -> ${m.reason}`);
  if (shown.length < rows.length) console.log(`  ... ${rows.length - shown.length} more (--verbose for all)`);
}

console.log(`Evidence-view replay over ${runs.length} e2e runs (committed at ${COMMIT}, dated >= ${SINCE}, less ${EXCLUDED}).`);
console.log(`\nMinted facts (final-tree facts carrying assertion_id): ${mintedHit} of ${minted} reproduced (spec target: 341 of 345).`);
console.log(`  of those, ${mintedHitHidden} only with hidden rows shown (Decision 19)`);
console.log(`  non-import facts with no assertion_id: ${added}; a shown view row of the same type and date: ${addedHit}`);
console.log(
  `\nPerson-evidence agent edges (accepted add_relationship, one per pair per run): ${edgesTyped + edgesViewOnly} of ${edges} reproduced (spec target: 154 of 154).`,
);
console.log(`  with their stored type: ${edgesTyped} (of which implied spouse-of-parent: ${edgesImplied}) (spec target: 144)`);
console.log(`  co-parent pairs, view-only: ${edgesViewOnly} (spec target: 10)`);
console.log(`  of those reproduced, ${edgesHidden} only with hidden rows shown (Decision 19)`);
list("Minted facts not reproduced", mintedMiss);
list("Agent edges not reproduced", edgeMiss);
list("Children whose view shows a qualifying parent beside a different tree parent", rivals);
