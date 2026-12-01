// Replay the staged rules of src/validation/rule-modes.ts (the claim rules and
// `primary-claimed`, issue #3032 Stage 1b) over committed e2e runs, to read
// every fire before Stage 1c flips them from warn to refuse.
//
//   npx tsx dev/replay-rule-modes.ts [--since <iso>] [--verbose] [--self-test]
//
// Runs counted: each committed eval/runlogs/e2e/<slug>/run-<ts>.json whose
// <ts> (UTC, eval/harness/e2e/result.py timestamp_slug) is on or after the
// cut-off (default 2026-11-30T15:27Z), and whose `git_sha` contains Stage 1b's
// last merge (#4768). A run that names no commit, or one this clone lacks, counts
// when it shows Stage 1b evidence instead: a proof summary in its final research
// carries `claims`, or a tool response contains "Will be refused:". The rest are
// counted as excluded.
//
// Primary arm, live fires. In warn mode every fire came back as
// "Will be refused: <concern>: <message>" in a writer's response. Each line is
// attributed to a rule id by the message stems in STEMS below; a line matching
// no stem, or more than one rule, is listed as unattributed, never dropped. Each
// stem must occur verbatim in its rule's source file (checked on every run), so
// a reworded message shows up as stem drift instead of a silent miss. A response
// the run log shortened can hide a fire, so those are counted and their runs
// listed: a capture cut at _RUNLOG_MAX_CHARS (ends "..."), an array sampled to
// its first entries (`_summary_truncated`; research_append puts the claim-rule
// warnings after the others, so they are the ones dropped), and a string cut at
// the per-string cap ("[truncated by harness"). For those runs, read the
// secondary arm's recompute too.
//
// Secondary arm, final-state recompute: claimRuleFindings on every summary,
// questionCapFindings on every resolved question, and unclaimedPrimarySet with
// the fixture's starting tree as the before-tree, all against the run's final
// research and tree. Approximations, each in a known direction:
//   - a link written after the summary hides a write-time grounding or
//     proved-identity fire;
//   - a rival added after the summary creates a rule 1 or rule 4 fire the live
//     rule never raised;
//   - a tier downgraded after a warning hides the fire;
//   - a primary that arrived by import or merge is counted, though the live
//     rule (tree_edit / tree_correct only) never sees it.
// The primary arm is the evidence; the secondary arm is a cross-check.
//
// Exit is always 0 (a report, not a gate), except 2 on an unreadable --since or
// a failed --self-test.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { claimRuleFindings, questionCapFindings } from "../src/validation/claim-rules.js";
import { RULE_MODES, WILL_BE_REFUSED, summaryConcern, treeConcern } from "../src/validation/rule-modes.js";
import { primaryTarget, unclaimedPrimarySet } from "../src/utils/primary-claim.js";
import { bareName, opsOf, readRunLog, repoRoot, runLogFiles, toolCalls } from "./runlog-calls.js";

const SRC = join(repoRoot, "packages", "engine", "mcp-server", "src");
const E2E_FIXTURES = join(repoRoot, "eval", "tests", "e2e");
const DEFAULT_SINCE = "2026-11-30T15:27Z";
/** Stage 1b's last merge (#4768). A run whose `git_sha` contains it ran the staged rules. */
const STAGE_1B_MERGE = "4eceb93f3";
const WRITERS = new Set(["research_append", "tree_edit", "tree_correct"]);
const argv = process.argv.slice(2);
const VERBOSE = argv.includes("--verbose");

/** Message stems by rule id, each a literal substring of the message its rule
 *  builds in `file`. */
const STEMS: { rule: string; file: string; stem: string }[] = [
  { rule: "claims-present", file: "validation/claim-rules.ts", stem: "carries no claims; state the object it concludes as a claim" },
  { rule: "claims-no-empty-escape", file: "validation/claim-rules.ts", stem: "with no relationship, fact, identity or name claim, while cited child" },
  { rule: "claims-cite", file: "validation/claim-rules.ts", stem: "cites no assertion; every claim at possible or better" },
  { rule: "claims-grounding", file: "validation/claim-rules.ts", stem: "would stand at possible: " },
  { rule: "claims-absence", file: "validation/claim-rules.ts", stem: "cites only absence evidence (" },
  { rule: "claims-proved-identity", file: "validation/claim-rules.ts", stem: "is not linked at confident from an assertion it" },
  { rule: "claims-couple-first", file: "validation/claim-rules.ts", stem: "with no affirmed Couple claim on that pair at the same tier or better" },
  { rule: "claims-rival-verdicts", file: "validation/claim-rules.ts", stem: "has no claim at any tier; record a verdict on" },
  { rule: "claims-polarity", file: "validation/claim-rules.ts", stem: "affirms an object that claim '" },
  { rule: "claims-polarity", file: "validation/claim-rules.ts", stem: "affirms record persona " },
  { rule: "claims-one-per-slot", file: "validation/claim-rules.ts", stem: "at probable or better (" },
  { rule: "claims-one-per-slot", file: "validation/claim-rules.ts", stem: "at probable or better, and neither date contains the other" },
  { rule: "claims-capped-open", file: "validation/claim-rules.ts", stem: "leave the question open until it is linked" },
  { rule: "primary-claimed", file: "tools/tree-edit.ts", stem: "`primary` marks a fact the concluded value of its type" },
];

/** Stems missing from their source, and staged rules with no stem or stems
 *  naming no staged rule. Empty when the table matches the source. */
function stemDrift(): string[] {
  const out: string[] = [];
  const sources = new Map<string, string>();
  for (const { rule, file, stem } of STEMS) {
    if (!sources.has(file)) sources.set(file, readFileSync(join(SRC, file), "utf-8"));
    if (!sources.get(file)!.includes(stem)) out.push(`stem for ${rule} not found in src/${file}: ${JSON.stringify(stem)}`);
    if (!Object.prototype.hasOwnProperty.call(RULE_MODES, rule)) out.push(`stem names ${rule}, which RULE_MODES does not stage`);
  }
  for (const rule of Object.keys(RULE_MODES)) {
    if (!STEMS.some((s) => s.rule === rule)) out.push(`RULE_MODES stages ${rule}, which has no stem`);
  }
  return out;
}

/** The rule a finding's message belongs to, or null with the reason. */
function attribute(message: string): { rule: string | null; why?: string } {
  const rules = [...new Set(STEMS.filter((s) => message.includes(s.stem)).map((s) => s.rule))];
  if (rules.length === 1) return { rule: rules[0] };
  return { rule: null, why: rules.length === 0 ? "no stem matches" : `ambiguous: ${rules.join(", ")}` };
}

/** Undo however many layers of JSON string escaping a captured line carries. */
function unescape(s: string): string {
  let prev = "";
  while (prev !== s && /\\["\\/]/.test(s)) {
    prev = s;
    s = s.replace(/\\(["\\/])/g, "$1");
  }
  return s;
}

/** Every "Will be refused: <concern>: <message>" line in a raw response
 *  capture, however deeply its JSON is escaped. A line the capture cut short
 *  keeps its "..." ending. */
function refusedLines(raw: string): { concern: string; message: string; cut: boolean }[] {
  const out: { concern: string; message: string; cut: boolean }[] = [];
  const seen = new Set<string>();
  let at = raw.indexOf(WILL_BE_REFUSED);
  while (at !== -1) {
    const quote = raw.indexOf('"', at);
    let text = raw.slice(at + WILL_BE_REFUSED.length, quote === -1 ? undefined : quote).replace(/\\+$/, "");
    text = unescape(text).trim();
    const cut = quote === -1 || text.endsWith("...");
    const sep = text.indexOf(": ");
    const line = sep === -1 ? { concern: "", message: text, cut } : { concern: text.slice(0, sep), message: text.slice(sep + 2), cut };
    const key = `${line.concern}\u0000${line.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(line);
    }
    at = raw.indexOf(WILL_BE_REFUSED, at + WILL_BE_REFUSED.length);
  }
  return out;
}

function selfTest(): number {
  let failed = 0;
  const check = (name: string, ok: boolean, detail = "") => {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
    if (!ok) failed++;
  };
  const drift = stemDrift();
  check("every stem occurs in its source and every staged rule has one", drift.length === 0, drift.join("; "));
  // Real captures, copied from committed run logs: a doubly escaped research_append
  // response and a doubly escaped tree_edit response.
  const claimLine =
    '[{"type": "text", "text": "{\\"ok\\":true,\\"validation\\":{\\"valid\\":true,\\"warnings\\":[\\"Will be refused: proof_summaries ps_001: ' +
    "the summary is at 'probable' and carries no claims; state the object it concludes as a claim (Decision 27).\\\"]}}\"}]";
  const primaryLine =
    '[{"type": "text", "text": "{\\"ok\\":true,\\"validation\\":{\\"valid\\":true,\\"warnings\\":[\\"Will be refused: personId I1, factId F33: ' +
    "`primary` marks a fact the concluded value of its type, and no live affirmed claim at probable or better covers this one. " +
    'Set it once a proof summary claims this value, or leave it unset.\\"]},\\"assignedIds\\":{\\"fact\\":\\"F33\\"}}"}]';
  const a = refusedLines(claimLine);
  check("claim-rule line parsed", a.length === 1 && a[0].concern === "proof_summaries ps_001", JSON.stringify(a));
  check("claim-rule line attributed to claims-present", attribute(a[0]?.message ?? "").rule === "claims-present");
  const b = refusedLines(primaryLine);
  check("primary line parsed", b.length === 1 && b[0].concern === "personId I1, factId F33", JSON.stringify(b));
  check("primary line attributed to primary-claimed", attribute(b[0]?.message ?? "").rule === "primary-claimed");
  check("capped-open message attributed", attribute("question q_001 is set resolved while claim 'x' stands at possible because y; leave the question open until it is linked.").rule === "claims-capped-open");
  check("grounding message attributed", attribute("claim 'x' would stand at possible: no assertion it cites is linked to I2.").rule === "claims-grounding");
  check("an unknown message is unattributed", attribute("something else entirely").rule === null);
  console.log(failed === 0 ? "\nself-test passed" : `\nself-test: ${failed} failed`);
  return failed === 0 ? 0 : 2;
}

if (argv.includes("--self-test")) process.exit(selfTest());

function parseSince(): number {
  const i = argv.indexOf("--since");
  const raw = i === -1 ? DEFAULT_SINCE : argv[i + 1];
  const t = raw === undefined || !/(Z|[+-]\d{2}:?\d{2})$/.test(raw) ? NaN : Date.parse(raw);
  if (Number.isNaN(t)) {
    console.error(`--since: not an ISO date-time with a UTC offset: ${JSON.stringify(raw)} (e.g. 2026-11-30T15:27Z)`);
    process.exit(2);
  }
  return t;
}

/** Whether a run's `git_sha` contains Stage 1b: null when the run names no commit
 *  or this clone does not have it. */
function onStage1b(sha: unknown): boolean | null {
  if (typeof sha !== "string" || !/^[0-9a-f]{7,40}$/.test(sha)) return null;
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", STAGE_1B_MERGE, sha], { cwd: repoRoot, stdio: "ignore" });
    return true;
  } catch (e: any) {
    return e?.status === 1 ? false : null;
  }
}

/** A run file's UTC start, from its run-YYYY-MM-DD_HH-MM-SS name, or NaN. */
function runTime(file: string): number {
  const m = /^run-(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})\.json$/.exec(basename(file));
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) : NaN;
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

/** One line naming what a writer call did. */
function argsSummary(args: any): string {
  return opsOf(args ?? {})
    .map((op: any) =>
      [op?.section, op?.op ?? op?.operation, op?.entryId ?? op?.personId ?? op?.relationshipId ?? op?.factId]
        .filter((x) => typeof x === "string")
        .join(" "),
    )
    .join("; ")
    .slice(0, 160);
}

const since = parseSince();
const drift = stemDrift();
type Fire = { run: string; tool: string; concern: string; message: string; args: string; cut: boolean };
const live = new Map<string, Fire[]>();
const unattributed: (Fire & { why: string })[] = [];
const recomputed = new Map<string, { run: string; concern: string; message: string }[]>();
let considered = 0;
let beforeCutoff = 0;
let qualifying = 0;
let lacking1b = 0;
let writerCalls = 0;
let writerShorter = 0;
let writerCut = 0;
const hiddenRuns = new Set<string>();
let writerStripped = 0;
let noStartingTree = 0;
let noFinal = 0;

for (const file of runLogFiles("e2e")) {
  const t = runTime(file);
  if (Number.isNaN(t)) continue; // a final-research / final-tree sibling, or not a run
  considered++;
  if (t < since) {
    beforeCutoff++;
    continue;
  }
  const log: any = readRunLog(file);
  if (!log) continue;
  const dir = join(repoRoot, dirname(file));
  const stem = basename(file, ".json");
  const slug = basename(dirname(file));
  const run = `${slug}/${stem}`;
  const research = readJson(join(dir, `${stem}.final-research.json`));
  const tree = readJson(join(dir, `${stem}.final-tree.gedcomx.json`));
  const calls = [...toolCalls(log)];
  const summaries: any[] = Array.isArray(research?.proof_summaries) ? research.proof_summaries : [];
  const hasClaims = summaries.some((s) => Array.isArray(s?.claims));
  const hasWarn = calls.some((c) => typeof c.response_summary === "string" && c.response_summary.includes(WILL_BE_REFUSED));
  const on1b = onStage1b(log.git_sha);
  if (on1b === false || (on1b === null && !hasClaims && !hasWarn)) {
    lacking1b++;
    continue;
  }
  qualifying++;

  // ── primary arm: live fires ────────────────────────────────────────────
  for (const call of calls) {
    const tool = bareName(call);
    const raw = call.response_summary;
    if (WRITERS.has(tool)) {
      writerCalls++;
      if (typeof raw !== "string") writerStripped++;
      else if (typeof call.result_chars === "number" && call.result_chars > raw.length) {
        writerShorter++;
      }
      if (typeof raw === "string" && (raw.endsWith("...") || raw.includes("_summary_truncated") || raw.includes("[truncated by harness"))) {
        writerCut++;
        hiddenRuns.add(run);
      }
    }
    if (typeof raw !== "string" || !raw.includes(WILL_BE_REFUSED)) continue;
    for (const line of refusedLines(raw)) {
      const fire: Fire = { run, tool, ...line, args: argsSummary(call.args) };
      const { rule, why } = attribute(line.message);
      if (rule) live.set(rule, [...(live.get(rule) ?? []), fire]);
      else unattributed.push({ ...fire, why: why ?? "" });
    }
  }

  // ── secondary arm: final-state recompute ───────────────────────────────
  if (!research || !tree) {
    noFinal++;
    continue;
  }
  const add = (rule: string, concern: string, message: string) =>
    recomputed.set(rule, [...(recomputed.get(rule) ?? []), { run, concern, message }]);
  const ctx = { summaries, preCallResearch: research, tree };
  for (const s of summaries) {
    for (const [rule, messages] of claimRuleFindings(s, ctx)) for (const m of messages) add(rule, summaryConcern(String(s?.id)), m);
  }
  for (const q of Array.isArray(research.questions) ? research.questions : []) {
    if (q?.status !== "resolved" && q?.resolved !== true) continue;
    for (const { summaryId, messages } of questionCapFindings(q, ctx)) for (const m of messages) add("claims-capped-open", summaryConcern(summaryId), m);
  }
  const startingTree = readJson(join(E2E_FIXTURES, slug, "starting-tree.gedcomx.json"));
  if (!startingTree) noStartingTree++;
  for (const x of unclaimedPrimarySet(startingTree ?? { persons: [], relationships: [] }, tree, research)) {
    add("primary-claimed", treeConcern(primaryTarget(x)), "primary fact no live affirmed claim at probable or better covers");
  }
}

const rules = Object.keys(RULE_MODES);
console.log(`Replaying the staged rules (${rules.length}) over committed e2e runs since ${new Date(since).toISOString()}.`);
if (drift.length) for (const d of drift) console.log(`STEM DRIFT: ${d}`);
console.log(`runs: ${considered} committed; ${beforeCutoff} before the cut-off; ${qualifying} qualifying; ${lacking1b} excluded for lacking Stage 1b evidence`);
if (qualifying === 0) {
  console.log("\n0 qualifying runs: nothing to read yet.");
  process.exit(0);
}

console.log(`\nLIVE FIRES (Will be refused: lines in writer responses)`);
console.log(
  `  writer responses: ${writerCalls}; kept shorter than the raw result: ${writerShorter}, ` +
    `cut, sampled or string-truncated (a fire may be hidden): ${writerCut}; capture stripped: ${writerStripped}`,
);
if (hiddenRuns.size) console.log(`  runs with a response that may hide a fire (read their recompute too): ${[...hiddenRuns].sort().join(", ")}`);
for (const rule of rules) {
  const fires = live.get(rule) ?? [];
  console.log(`\n  ${rule} [${RULE_MODES[rule]}]: ${fires.length}`);
  for (const f of fires) {
    console.log(`    ${f.run}  ${f.tool}  ${f.concern}${f.cut ? "  (cut)" : ""}\n      ${f.message}`);
    if (VERBOSE && f.args) console.log(`      args: ${f.args}`);
  }
}
console.log(`\n  unattributed: ${unattributed.length}`);
for (const f of unattributed) console.log(`    ${f.run}  ${f.tool}  ${f.concern}  (${f.why})\n      ${f.message}`);

console.log(`\nFINAL-STATE RECOMPUTE (approximate; see the header)`);
if (noFinal) console.log(`  ${noFinal} qualifying run(s) without a final research or tree: not recomputed`);
if (noStartingTree) console.log(`  ${noStartingTree} run(s) with no fixture starting tree: every final primary counted as set by the run`);
for (const rule of rules) {
  const hits = recomputed.get(rule) ?? [];
  const runs = new Set(hits.map((h) => h.run)).size;
  console.log(`  ${rule}: ${hits.length} finding(s) across ${runs} run(s)`);
  for (const h of VERBOSE ? hits : hits.slice(0, 5)) console.log(`    ${h.run}  ${h.concern}\n      ${h.message}`);
  if (!VERBOSE && hits.length > 5) console.log(`    ... ${hits.length - 5} more (--verbose for all)`);
}
console.log("\nEach live fire needs reading as a true or false positive; a rule with a false one stays warn.");
