import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

/**
 * The corpus claims in the e2e and build-external-search-url specs stay true
 * as `main` moves.
 *
 * WHY THIS IS NOT A COUNT CHECK. Every figure these rows quote is derived from
 * `eval/runlogs/`, which moves with nearly every merged PR, so a guard asserting
 * raw counts would redden PRs that have nothing to do with these specs. This
 * guard holds the claims that DO NOT move:
 *
 *   1. No spec claims the subagent-only `blocked_context_calls` arm never fires
 *      while the corpus holds a subagent-only fire. An absence claim is the one
 *      kind a growing corpus can only refute.
 *   2. Every quoted figure carries a `measured at <sha>` stamp, so a reader can
 *      tell what the number was true of.
 *
 * The plans-rule arms (the documented `plans` call shape and the misroute
 * absence claim) left with `research_append`, the tool whose rule they held, and
 * with the unit run logs their scenario lookup read.
 *
 * `e2e-test-spec.md` holds one guarded figure today (its `over the N committed
 * e2e runs` figure, stamped). Its `6 and 1 of 7` routed figure is stamped too,
 * but no alternative here matches it. The file accrues corpus figures, so a
 * future unstamped one of a guarded shape reds here rather than nowhere.
 */

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(here, "..", "..", "..", "..", "..");
const SPECS = [
  "docs/specs/e2e-test-spec.md",
  // #2521 Half 2. Added with a narrowly-keyed FIGURE alternative below rather
  // than relying on the generic arms: measured when it was added, this spec
  // produced zero matches against all four existing alternatives and both
  // ABSENCE regexes, so it entered the list guarding nothing until its own
  // alternative went in beside it.
  // NOTE: the matcher below runs over text with [*`_] stripped, so a figure
  // naming a snake_case symbol must be keyed to the FLATTENED spelling —
  // `external_links_search` reads as `externallinkssearch` here. Keying it to
  // the source spelling matches nothing and the figure ships unguarded, which
  // is how this one was first written.
  "docs/specs/build-external-search-url-tool-spec.md",
] as const;

/** Tools a subagent may call but the main thread may not. The harness gates
 *  these through `blocked_context_calls` (SUBAGENT_ONLY_TOOLS in
 *  `eval/harness/harness/context_policy.py`); a `blocked_context_calls` entry
 *  naming one is a subagent-only fire, the arm the guardrail-enforcement spec
 *  (deleted from main; see docs/old-server.md) claimed was at zero.
 *
 *  `extraction_append` left the policy in issue #2937, which routes
 *  indexed-record extraction through a main-thread call. Historical run logs
 *  still carry `blocked_context_calls` entries naming it, and those were real
 *  fires when they were recorded — but the arm below counts CURRENT
 *  subagent-only fires, so it tracks the live policy rather than the corpus's
 *  history, and the test at the bottom binds the two.
 *
 *  Since 2026-10-29 the policy is `image_read` plus the plugin hook's
 *  AGENT_ONLY_TOOLS, which context_policy imports rather than copies — so the
 *  keys are read from the hook here too. The hook left with the plugin; the
 *  copy the worker and the harness still load is in `old-stack-runtime/`. */
const GUARD_HOOK = join(
  dirname(fileURLToPath(import.meta.url)),
  "..", "..", "..", "old-stack-runtime", "hooks", "guard_project_files.py",
);

/** The keys of the hook's AGENT_ONLY_TOOLS map; throws on a miss rather than
 *  returning empty, which would shrink the set this file counts silently. */
function agentOnlyToolKeys(): string[] {
  const body = readFileSync(GUARD_HOOK, "utf8").match(/^AGENT_ONLY_TOOLS\s*=\s*\{([\s\S]*?)^\}/m)?.[1];
  const keys = [...(body ?? "").matchAll(/^ {4}"([a-z_]+)":/gm)].map((m) => m[1]);
  if (keys.length === 0) throw new Error(`AGENT_ONLY_TOOLS not found or empty in ${GUARD_HOOK}`);
  return keys;
}

const SUBAGENT_ONLY_TOOLS = new Set(["image_read", ...agentOnlyToolKeys()]);

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: projectRoot, encoding: "utf8", maxBuffer: 1 << 28 });

function trackedRunLogs(): string[] {
  return git("ls-files", "eval/runlogs/*.json")
    .split("\n")
    .filter((f) => f && !f.endsWith(".ann.json"));
}

/** Every `blocked_context_calls` array anywhere in a run log, visiting each
 *  object once. One such array is one eligible run; its entries whose `tool` is
 *  subagent-only refute the "arm is at zero" claim. */
function* blockedArrays(node: unknown, seen: Set<unknown>): Generator<any[]> {
  if (node === null || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const v of node) yield* blockedArrays(v, seen);
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "blocked_context_calls" && Array.isArray(v)) yield v;
    yield* blockedArrays(v, seen);
  }
}

interface Derived {
  /** Run logs carrying a `blocked_context_calls` array — the denominator the
   *  subagent-only absence figure is stated over. A renamed key zeroes this,
   *  which the non-vacuity floor catches rather than letting the arm below go
   *  quietly green. */
  eligibleRuns: number;
  /** `blocked_context_calls` entries whose `tool` is subagent-only. The spec
   *  claims this arm is at zero; the claim is false when this is > 0. */
  subagentOnlyFires: number;
}

function derive(): Derived {
  let eligibleRuns = 0;
  let subagentOnlyFires = 0;
  for (const rel of trackedRunLogs()) {
    let doc: any;
    try {
      doc = JSON.parse(readFileSync(join(projectRoot, rel), "utf8"));
    } catch {
      continue; // a malformed log is not this guard's business
    }
    // Subagent-only arm: count every `blocked_context_calls` array and the
    // entries in them naming a subagent-only tool. Reproduces the issue's
    // documented derivation (35 eligible / 0 subagent-only on `main` today).
    for (const arr of blockedArrays(doc, new Set())) {
      eligibleRuns += 1;
      for (const entry of arr) {
        if (entry && typeof entry === "object" && SUBAGENT_ONLY_TOOLS.has(String((entry as any).tool))) {
          subagentOnlyFires += 1;
        }
      }
    }
  }
  return { eligibleRuns, subagentOnlyFires };
}

const specText = Object.fromEntries(
  SPECS.map((rel) => [rel, readFileSync(join(projectRoot, rel), "utf8")]),
) as Record<string, string>;

describe("the specs' corpus claims survive main moving", () => {
  const d = derive();

  it("derives a non-trivial corpus, so a green result is not vacuous", () => {
    // Without this, a broken traversal returns zeros and the arm below passes
    // for the wrong reason: the subagent-only arm returns early on a zero fire count,
    // which is correct when the corpus holds none and indistinguishable from a
    // renamed key that zeroes eligibleRuns silently. 35 eligible runs today.
    expect(
      d.eligibleRuns,
      "no run log carries a `blocked_context_calls` array — the traversal is " +
        "broken or the key was renamed, so subagentOnlyFires is 0 for the wrong reason",
    ).toBeGreaterThan(15);
  });

  it("the subagent-only tool set still matches the harness policy it mirrors", () => {
    // SUBAGENT_ONLY_TOOLS is hand-copied from context_policy.py; bind the two so a
    // tool added to the policy without updating this file reds here rather than
    // letting the arm above under-count a new subagent-only fire silently.
    const policy = readFileSync(
      join(projectRoot, "eval", "harness", "harness", "context_policy.py"),
      "utf8",
    );
    const m = policy.match(/_HARNESS_ONLY_SUBAGENT_TOOLS\s*=\s*frozenset\(\{([^}]*)\}\)/);
    expect(
      m,
      "_HARNESS_ONLY_SUBAGENT_TOOLS = frozenset({...}) not found in context_policy.py — it " +
        "moved or changed shape, so this file no longer tracks the policy it mirrors",
    ).not.toBeNull();
    expect(
      policy,
      "context_policy.py no longer composes SUBAGENT_ONLY_TOOLS from the hook's " +
        "AGENT_ONLY_TOOLS, so the keys this file reads from the hook are not the policy",
    ).toMatch(/^SUBAGENT_ONLY_TOOLS\s*=\s*_HARNESS_ONLY_SUBAGENT_TOOLS\s*\|\s*frozenset\(AGENT_ONLY_TOOLS\)/m);
    const policyTools = [
      ...[...m![1].matchAll(/"([^"]+)"/g)].map((x) => x[1]),
      ...agentOnlyToolKeys(),
    ].sort();
    expect(
      policyTools,
      "the subagent-only tool set here has drifted from context_policy.py; the " +
        "`blocked_context_calls` arm counts fires for the tools listed here only",
    ).toEqual([...SUBAGENT_ONLY_TOOLS].sort());
  });

  it("no spec claims the subagent-only context arm never fires while the corpus says it does", () => {
    // For the claim the guardrail-enforcement spec made (deleted from main; see
    // docs/old-server.md) that the subagent-only `blocked_context_calls` arm is
    // at "0 of N eligible runs", and for any spec that repeats it.
    // Derived, not quoted: the counts moved 26 -> 35 while the claim (subagent-
    // only is 0) held, so this asserts the CLAIM, not the numbers.
    if (d.subagentOnlyFires === 0) return; // nothing to contradict
    const offenders: string[] = [];
    for (const [rel, text] of Object.entries(specText)) {
      const flat = text.replace(/[*`_]/g, "").replace(/\s+/g, " ");
      // Scoped to the subagent-only arm. Proximity terms are spelled for the
      // FLATTENED text: the `[*`_]` removal turns `blocked_context_calls` into
      // `blockedcontextcalls` (hyphens survive, so `subagent-only` does not).
      const ABSENCE = /(subagent-only arm is at 0\b|0 of \d+ eligible runs|the rate is 0%)/gi;
      for (const m of flat.matchAll(ABSENCE)) {
        const around = flat.slice(Math.max(0, m.index! - 220), m.index! + 220);
        if (/blockedcontextcalls|subagent-only/i.test(around)) {
          offenders.push(`${rel}: "${m[0]}" asserted of the subagent-only context arm`);
        }
      }
    }
    expect(
      offenders,
      `the corpus derives ${d.subagentOnlyFires} subagent-only \`blocked_context_calls\` ` +
        `fire(s) over ${d.eligibleRuns} eligible runs, so a spec claiming that arm never ` +
        `fires is false. Re-derive and state the claim instead.`,
    ).toEqual([]);
  });

  it("every quoted corpus figure names the commit it was measured at", () => {
    // A stamped figure stays true of something; an unstamped one silently rots.
    // PER FIGURE, not per file. The first draft asked whether the file
    // contained a stamp anywhere; by that point the whole file is one string,
    // so a single stamp covered every figure in it. A reviewer inserted a
    // fabricated `of 999 corpus plans append ops` row with no stamp near it and
    // the suite stayed green — which is the case that will actually happen,
    // when someone adds a figure next to an already-stamped one.
    // Two alternatives: the `plans append ops` phrasing, and any `N of M (P%)`
    // headline. Digit classes allow commas and more than four digits: the
    // reviewer's form was `\d{1,4}`, and this file's own neighbours already
    // include `3,466 of 7,238`, so the next comma-grouped figure would have
    // slipped through unstamped. Widening costs nothing measured: both specs
    // still yield the same four matches and no false positive, and the
    // interposed-words case (`3,466 of 7,238 write units (47%)`) stays out
    // because the paren must follow the second number directly.
    // The third alternative reaches a per-instance table's DENOMINATOR, which
    // the first two do not: the postconditions table states its figures as bare
    // cells ("31", "0") that no low-noise regex can match, but the prose above
    // it always names the population it measured over. Without this the whole
    // table's `measured at` stamp was voluntary — removing the sha left this
    // file at 4 passed, where a reader assumes the stamp is guarded.
    // The first alternative covers `update` ops as well as `append` ops. It was
    // append-only, so a row phrased "of 19 plan_items update ops" carried a
    // stamp nothing checked — which is what the log-attribution rule's rows
    // state their figures as. Spelled `plan(?:s|items)`, never
    // `plan(?:s|_items)`, because the flattening above strips `[*`_]` out of
    // the text before this runs. Widening costs nothing measured: over the spec
    // text as it stood BEFORE this change, old and new both yield 14 matches
    // and 0 unstamped, so no pre-existing figure is newly required to carry a
    // stamp. Measured at origin/main, not at HEAD — at HEAD the widened form
    // reaches 23 where the old one reached 17, and all 6 of the difference are
    // rows this change added, every one stamped. Re-measure against the parent
    // commit, not the current tree, or the two numbers look like a
    // contradiction.
    // The fourth alternative reaches the `blocked_context_calls` figure (`0 of
    // 26 eligible runs`). It is keyed to the `eligible runs` phrasing, NOT a
    // generic `N of M`: when it went in, a generic form redded 36 pre-existing
    // unstamped figures in these specs; over the kept specs it matches 9 today,
    // 7 of them unstamped (a separate stamping task). That figure ends a long sentence
    // whose `measured at` stamp sits ~340 flattened chars away, past the 300
    // window every other figure keeps its stamp inside — so the window is 400
    // for THIS shape only, widening reach without loosening proximity for the
    // figures already guarded.
    // Most of the figures above lived in the guardrail-enforcement spec, deleted
    // from main (see docs/old-server.md). Over the kept specs these alternatives
    // match one figure today, the `over the N committed e2e runs` one in
    // e2e-test-spec.md. The other five shapes match nothing today and stay so
    // a figure written that way again still needs its stamp.
    const FIGURE =
      /\b(?:of|fires on) [\d,]{1,7} (?:corpus )?plan(?:s|items) (?:append|update) ops|\b[\d,]{1,7} of [\d,]{1,7} \(\d+(?:\.\d+)?%\)|\bover (?:the )?[\d,]{1,7} committed e2e runs\b|\b[\d,]{1,7} of [\d,]{1,7} eligible runs\b|\b[\d,]{1,7} of [\d,]{1,7} collection-scoped entries\b|\b[\d,]{1,7} of [\d,]{1,7} committed external_?links_?search calls\b/gi;
    const STAMP = /measured at [0-9a-f]{7,40}\b/i;
    const missing: string[] = [];
    for (const [rel, text] of Object.entries(specText)) {
      const flat = text.replace(/[*`_]/g, "").replace(/\s+/g, " ");
      // Shape and proximity only. An earlier arm also asserted the sha was an
      // ANCESTOR of HEAD; it passed locally and failed CI on all four stamps,
      // because the workflow checks out shallow and a real commit is simply
      // unreachable there. Raising fetch-depth on every run for one check is
      // the wrong trade, and skipping when the history is shallow would stand
      // the check down exactly where it runs. A further draft validated every
      // "measured at X" in the file and false-flagged a pre-existing sentence
      // about a measured VALUE (`measured at 0.9999484`); the 300-character
      // window below does not re-trip it, because that sentence sits nowhere
      // near a figure. Reachability is a human's job when they chase a stamp.
      for (const m of flat.matchAll(FIGURE)) {
        const window = /eligible runs$/.test(m[0]) ? 400 : 300;
        const near = flat.slice(Math.max(0, m.index! - window), m.index! + m[0].length + window);
        if (!STAMP.test(near)) {
          missing.push(`${rel}: "${m[0]}" carries no "measured at <sha>" stamp within ${window} characters`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

});
