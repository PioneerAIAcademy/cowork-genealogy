import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

// Prompt-budget lint. Reports the size delta a PR introduces to every SKILL.md,
// plugin-agent body and CLAUDE.md — the prompt shapes billed on every run of
// the thing that loads them — so reviewers see growth at review time.
//
// Warn-only and delta-only: no ceiling, no threshold (issue #976). The "before"
// side is read from the base branch with `git ls-tree`, so nothing is committed
// and nothing goes stale. In CI, engine-tests.yml fetches origin/<base-ref>
// before vitest runs. Locally, without `origin/main`, the report falls back to
// absolute sizes.

const SKILLS_PATH = "packages/engine/plugin/skills";
const AGENTS_PATH = "packages/engine/plugin/agents";
// The root file is loaded into every Claude Code session in this repo, and each
// nested one, whole, into a session that opens a file in its directory. The
// plugin artifacts above are billed per skill run; these are billed per session.
const CLAUDE_MD_PATHS = ["CLAUDE.md", "packages/engine/CLAUDE.md", "eval/CLAUDE.md"];

/**
 * The three prompt shapes: `skills/<name>/SKILL.md`, `agents/<name>.md`, and
 * the `CLAUDE.md` files in `CLAUDE_MD_PATHS`. The last is anchored, so any other
 * `CLAUDE.md` stays out.
 */
const TRACKED = /(^|\/)(skills\/[^/]+\/SKILL\.md|agents\/[^/]+\.md)$|^(packages\/engine\/|eval\/)?CLAUDE\.md$/;

// ---------------------------------------------------------------------------
// Reading prompt-file sizes out of git
// ---------------------------------------------------------------------------

/**
 * Every prompt-file size comes from git's own blob length, never `statSync`.
 * On Windows with `core.autocrlf=true` the on-disk file has CRLF while git
 * stores LF, so mixing the two would report a phantom growth on every file
 * equal to its line count.
 */
function lsTree(ref: string): string | null {
  try {
    return execFileSync(
      "git",
      [
        "ls-tree",
        "-r",
        "--long",
        // --full-tree is load-bearing, NOT redundant: `git ls-tree` resolves
        // its pathspec relative to the CURRENT WORKING DIRECTORY and prints
        // paths the same way, and vitest runs with cwd
        // `packages/engine/mcp-server` (engine-tests.yml sets
        // working-directory). Without it the pathspecs below match nothing
        // from there and git still EXITS 0 — the lint would report "no
        // prompt-size changes" forever, silently. --full-tree implies
        // --full-name, anchoring both the pathspec and the printed path at
        // the repo root.
        "--full-tree",
        ref,
        "--",
        SKILLS_PATH,
        AGENTS_PATH,
        ...CLAUDE_MD_PATHS,
      ],
      { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    );
  } catch {
    return null;
  }
}

/**
 * Parse `git ls-tree -r --long` output into path → byte size, keeping only the
 * three tracked prompt shapes.
 *
 * Row format is `<mode> <type> <sha> <size>\t<path>`, size right-aligned in a
 * fixed-width column, so split the metadata on whitespace and the path on the
 * single tab. A path may itself contain spaces; it may not contain a tab.
 */
export function parseLsTree(stdout: string): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const line of stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const [, type, , size] = line.slice(0, tab).trim().split(/\s+/);
    if (type !== "blob") continue;
    const path = line.slice(tab + 1);
    if (!TRACKED.test(path)) continue;
    sizes.set(path, Number(size));
  }
  return sizes;
}

/**
 * Working-tree prompt sizes, so a local run sees an edit before it is
 * committed. CRLF is counted as LF, which equals git's blob length under
 * `* text=auto eol=lf` — the same number `lsTree` would report once committed.
 */
function workingTreeSizes(): Map<string, number> | null {
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
    const out = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", SKILLS_PATH, AGENTS_PATH, ...CLAUDE_MD_PATHS],
      { cwd: root, encoding: "utf8" },
    );
    const sizes = new Map<string, number>();
    for (const path of out.split("\0")) {
      if (!TRACKED.test(path) || !existsSync(join(root, path))) continue;
      const buf = readFileSync(join(root, path));
      let crlf = 0;
      for (let i = 0; i + 1 < buf.length; i++) if (buf[i] === 13 && buf[i + 1] === 10) crlf++;
      sizes.set(path, buf.length - crlf);
    }
    return sizes;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Base branch
// ---------------------------------------------------------------------------

/** GITHUB_BASE_REF is set by GitHub Actions for pull_request events. */
const REQUESTED_BASE_REF = process.env.GITHUB_BASE_REF || "main";

/** Return the resolved base-branch name, or null if the ref is not available. */
function baseRefAvailable(): string | null {
  try {
    execFileSync("git", ["rev-parse", "--verify", `origin/${REQUESTED_BASE_REF}`], {
      stdio: "pipe",
    });
    return REQUESTED_BASE_REF;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** Display path: `packages/engine/plugin/skills/x/SKILL.md` → `skills/x/SKILL.md`. */
function short(repoRelPath: string): string {
  return repoRelPath.replace("packages/engine/plugin/", "");
}

export function formatKB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * Deltas under 1 KB render in bytes.
 *
 * Rounding them to one decimal of a kilobyte printed `+0.0 KB` for anything
 * under 51 bytes — a report line whose three numbers were all identical and
 * which therefore said nothing, on every typo fix. Issue #976 named that
 * failure mode directly ("another 68-hit list nobody reads").
 */
export function formatDelta(bytes: number): string {
  const sign = bytes < 0 ? "-" : "+";
  const abs = Math.abs(bytes);
  return abs < 1024 ? `${sign}${abs} B` : `${sign}${formatKB(abs)}`;
}

// ---------------------------------------------------------------------------
// Delta computation
// ---------------------------------------------------------------------------

export interface Delta {
  path: string;
  /** null = added in this changeset. */
  before: number | null;
  /** null = deleted in this changeset. */
  after: number | null;
  delta: number;
}

/**
 * Union of both sides, so an added file, a deleted one, and a resized one are
 * all reported. Unchanged files are omitted — the point is what this changeset
 * did, not a census.
 */
export function computeDeltas(
  before: Map<string, number>,
  after: Map<string, number>,
): Delta[] {
  const deltas: Delta[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(path) ?? null;
    const a = after.get(path) ?? null;
    if (b === a) continue;
    deltas.push({ path, before: b, after: a, delta: (a ?? 0) - (b ?? 0) });
  }
  // Largest growth first so the biggest additions are most visible.
  return deltas.sort((x, y) => y.delta - x.delta);
}

function promptLabel(d: Delta): string {
  const name = short(d.path);
  if (d.before === null) return `${name}: ${formatKB(d.after!)} (new file)`;
  if (d.after === null) {
    return `${name}: ${formatKB(d.before)} → deleted (${formatDelta(d.delta)})`;
  }
  return `${name}: ${formatKB(d.before)} → ${formatKB(d.after)} (${formatDelta(d.delta)})`;
}

// ---------------------------------------------------------------------------
// Build the report
// ---------------------------------------------------------------------------

const headSizes = workingTreeSizes() ?? new Map<string, number>();

const baseRef = baseRefAvailable();

const basePromptSizes: Map<string, number> | null = (() => {
  if (baseRef === null) return null;
  const tree = lsTree(`origin/${baseRef}`);
  return tree === null ? null : parseLsTree(tree);
})();

const promptDeltas =
  basePromptSizes === null ? [] : computeDeltas(basePromptSizes, headSizes);

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

/**
 * Write the report on raw stdout, because neither of the two obvious channels
 * reaches a CI log.
 *
 * Test names do not: `npm test` runs vitest's default reporter, which collapses
 * a passing file to `✓ …/prompt-budget.test.ts (10 tests)` and prints no names.
 * `console.log` does not either: vitest 4 defaults to `silent: "passed-only"`,
 * so console output from a file whose tests all pass is discarded. This lint
 * always passes, so both of those are its normal case. `process.stdout.write`
 * is not intercepted.
 */
function emitReport(): void {
  const out: string[] = [];
  if (basePromptSizes === null) {
    // A silent degradation to absolute-only would hide a broken fetch step.
    // Workflow commands are parsed only at the start of a line.
    if (process.env.CI) {
      out.push(
        `::warning::prompt-budget: origin/${REQUESTED_BASE_REF} is not readable; ` +
          "reporting absolute sizes only (no deltas). " +
          "Check the 'Fetch base branch' step in engine-tests.yml.",
      );
    }
    for (const [path, size] of headSizes)
      out.push(`  ${short(path)}: ${formatKB(size)}`);
  } else if (promptDeltas.length === 0) {
    out.push("  no prompt-size changes in this changeset");
  } else {
    for (const d of promptDeltas) out.push(`  ${promptLabel(d)}`);
  }
  process.stdout.write(`\nprompt-budget (warn-only)\n${out.join("\n")}\n\n`);
}

emitReport();

// ---------------------------------------------------------------------------
// Report — every test here always passes (warn-only). `emitReport` above is
// what a CI reader sees; these names repeat it for `--reporter=verbose` and
// the vitest UI.
// ---------------------------------------------------------------------------

describe("prompt-budget (warn-only)", () => {
  it("discovers prompt files to track", () => {
    // Sanity, and the only guard against a silently-empty `ls-tree`: if either
    // side comes back with nothing, every delta vanishes and the report says
    // "no prompt-size changes" while covering nothing at all.
    expect(headSizes.size).toBeGreaterThan(0);
    if (basePromptSizes !== null) expect(basePromptSizes.size).toBeGreaterThan(0);
  });

  if (basePromptSizes === null) {
    // Local dev without origin/main fetched, or a CI run whose fetch step
    // failed. Report absolute sizes as a fallback — still useful for
    // orientation.
    for (const [path, size] of headSizes) {
      it(`${short(path)}: ${formatKB(size)}`, () => {
        // Informational only — always passes.
      });
    }
  } else if (promptDeltas.length === 0) {
    it("no prompt-size changes in this changeset", () => {
      // Nothing grew or shrank — nothing to report.
    });
  } else {
    for (const d of promptDeltas) {
      it(promptLabel(d), () => {
        // Warn-only: the name carries the signal; the test always passes.
      });
    }
  }
});

// ---------------------------------------------------------------------------
// Unit tests — these DO assert. They cover the arithmetic and formatting.
// ---------------------------------------------------------------------------

describe("prompt-budget (unit)", () => {
  it("formatDelta renders a sub-KB growth in bytes", () => {
    expect(formatDelta(4)).toBe("+4 B");
  });

  it("formatDelta renders a sub-KB shrink in bytes", () => {
    expect(formatDelta(-37)).toBe("-37 B");
  });

  it("formatDelta still renders KB at and above 1 KB", () => {
    expect(formatDelta(2048)).toBe("+2.0 KB");
    expect(formatDelta(-2048)).toBe("-2.0 KB");
  });

  it("parseLsTree reads path and byte size from --long output", () => {
    const out = [
      "100644 blob 4d91252be27df1674ba0815e954117da915916eb   48539\tpackages/engine/plugin/agents/record-extractor.md",
      "100644 blob 8959947c6234ff492c5d5c1c42307c2dc241407a   17747\tpackages/engine/plugin/skills/check-warnings/SKILL.md",
      "100644 blob 2222222222222222222222222222222222222222   30000\tCLAUDE.md",
      "100644 blob 3333333333333333333333333333333333333333    4000\teval/CLAUDE.md",
      "100644 blob 4444444444444444444444444444444444444444   11000\tpackages/engine/CLAUDE.md",
      // Not a tracked prompt shape — a skill's template, a CLAUDE.md somewhere
      // else, and a tree entry.
      "100644 blob 0000000000000000000000000000000000000000     120\tpackages/engine/plugin/skills/check-warnings/templates/report.md",
      "100644 blob 5555555555555555555555555555555555555555    4000\tapps/electron/CLAUDE.md",
      "040000 tree 1111111111111111111111111111111111111111       -\tpackages/engine/plugin/skills/check-warnings",
    ].join("\n");

    expect(parseLsTree(out)).toEqual(
      new Map([
        ["packages/engine/plugin/agents/record-extractor.md", 48539],
        ["packages/engine/plugin/skills/check-warnings/SKILL.md", 17747],
        ["CLAUDE.md", 30000],
        ["eval/CLAUDE.md", 4000],
        ["packages/engine/CLAUDE.md", 11000],
      ]),
    );
  });

  it("computeDeltas omits unchanged files", () => {
    const same = new Map([["a/SKILL.md", 100]]);
    expect(computeDeltas(same, new Map(same))).toEqual([]);
  });

  it("computeDeltas reports a new file at its full size", () => {
    const got = computeDeltas(new Map(), new Map([["a/SKILL.md", 100]]));
    expect(got).toEqual([{ path: "a/SKILL.md", before: null, after: 100, delta: 100 }]);
  });

  it("computeDeltas reports a file deleted in the changeset", () => {
    const got = computeDeltas(new Map([["a/SKILL.md", 100]]), new Map());
    expect(got).toEqual([{ path: "a/SKILL.md", before: 100, after: null, delta: -100 }]);
  });

  it("computeDeltas sorts largest growth first", () => {
    const before = new Map([
      ["grew/SKILL.md", 100],
      ["shrank/SKILL.md", 900],
    ]);
    const after = new Map([
      ["grew/SKILL.md", 500],
      ["shrank/SKILL.md", 100],
    ]);
    expect(computeDeltas(before, after).map((d) => d.path)).toEqual([
      "grew/SKILL.md",
      "shrank/SKILL.md",
    ]);
  });
});
