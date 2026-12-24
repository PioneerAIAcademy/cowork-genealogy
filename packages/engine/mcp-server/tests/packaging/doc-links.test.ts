import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RETIRED_BY_LITE_CUT, isRetiredByLiteCut } from "./retired-by-lite-cut.js";
import {
  citedLineNumbers,
  citedMakeTargets,
  citedPaths,
  citedSlashCommands,
  headingAnchors,
  makeTargetResolves,
  makefileTargets,
  markdownLinkTargets,
  pathResolves,
  pathResolvesIn,
  visibleEntries,
} from "./repo-paths.js";

/**
 * Staleness lint for the process docs, the Claude Code tooling under
 * `.claude/`, and every doc under `docs/` except `docs/plan/`.
 *
 * `adr-links.test.ts` does this for ADRs; this is the same check pointed at the
 * surfaces that had nothing linting them. The reason is on the record: three
 * subagents under `.claude/agents/` were deleted on 2026-08-02 (issue #1161)
 * because their paths rotted silently after `packages/engine/` was introduced,
 * and nothing noticed. `.claude/skills/` is in scope for the same reason — its
 * six skills cite eval paths heavily, and eval paths move. Both it and
 * `docs/task-lifecycle.md` are read *while someone is working*, so a wrong
 * pointer is a wrong answer someone acts on. The rest of `docs/` — specs and
 * ADRs above all, the source of truth an implementation is checked against —
 * is read the same way.
 *
 * The extraction rule, and everything deliberately left unchecked, is
 * documented at the top of `./repo-paths.ts`. Three things resolve here, over
 * every linted file (`.claude/` slash commands are a fourth, over the
 * process docs and `.claude/` only — see `proseFiles`):
 *
 *  1. backticked repo-root-anchored paths (placeholders globbed),
 *  2. markdown link destinations, relative to the citing file, plus same-file
 *     `#anchor` links against that file's own headings,
 *  3. `make <target>` written in code, against the root Makefile.
 *
 * Not checked, on purpose:
 *  - anchors into *other* files (their heading set is not this file's, and a
 *    homemade slugifier applied across files is a false-positive generator),
 *  - `http(s)://` and `mailto:` links (no network in a unit test),
 *  - paths written relative to a directory the prose established earlier
 *    (`dev/try-login.ts` after a `cd packages/engine/mcp-server`) — resolving
 *    those means guessing the cwd,
 *  - bare commands other than `make` (`gh`, `git`, `npx tsx`), which are not
 *    repo state.
 */

const here = dirname(fileURLToPath(import.meta.url));
const engineRoot = join(here, "..", "..", ".."); // packages/engine/
const projectRoot = join(engineRoot, "..", ".."); // repo root

/**
 * Process docs that get all four checks. A list rather than a directory walk:
 * these are the docs read while someone is working. `CLAUDE.md` is here because
 * it is the always-loaded tier — a path that rots there rots for every session —
 * and `packages/engine/CLAUDE.md` because it loads for every change to the engine.
 * The rest of `docs/` is walked separately (`proseFiles`).
 */
const LINTED_DOCS = [
  "docs/task-lifecycle.md",
  "CLAUDE.md",
  "packages/engine/CLAUDE.md",
];

/**
 * Claude Code subagents, slash commands, and project skills. Every `.md` at or
 * below each is linted — `.claude/skills/` nests one level
 * (`<skill>/SKILL.md`), so the walk recurses.
 */
const LINTED_DIRS = [".claude/agents", ".claude/commands", ".claude/skills"];

/**
 * A cited path the lint cannot resolve *and should not*. Four kinds: it is
 * named because it is gone (retired); it never exists on disk at rest
 * (gitignored or generated); it is cited in a dated record as it stood then (a
 * closing report, a superseded design, an audit pinned to a commit), where
 * rewriting it would falsify the record; or it is named as a file still to be
 * created. Each is listed by
 * name with its reason rather than inferred from the surrounding sentence, and
 * an entry that stops firing fails the suite below — so this list cannot
 * quietly become a blanket exemption nobody can see.
 *
 * **An invented name in a worked example does not belong here.** Write it as a
 * `<slug>` placeholder instead: the glob resolves, the example stops naming a
 * fixture that does not exist, and no entry is needed. That is what the
 * `interpret-e2e-result` example does. The exception is a path under a
 * gitignored directory, where a placeholder would not resolve either: keep the
 * example's real name and list it here.
 */
const KNOWN_ABSENT: { file: string; path: string; why: string }[] = [
  {
    file: "packages/engine/CLAUDE.md",
    path: "packages/engine/mcp-server/scripts/",
    why: "named because nothing may be put there; the directory does not exist",
  },
  {
    file: "CLAUDE.md",
    path: "docs/TODOs.md",
    why: "named because it was retired on 2026-08-02 and must not come back",
  },
  {
    file: "docs/specs/image-search-tool-spec.md",
    path: "docs/specs/metadata-search-tool-spec.md",
    why: "named as the retired spec this one replaces",
  },
  {
    file: "docs/specs/record-search-tool-spec-v2.md",
    path: "docs/specs/search-tool-spec.md",
    why: "named as the retired v1 spec this one is compared against",
  },
  {
    file: "docs/specs/mcpb-package-spec.md",
    path: "packages/engine/mcp-server/node_modules",
    why: "installed dependencies; gitignored, so it is absent at rest",
  },
  {
    file: "docs/comparison-testing-guide.md",
    path: "eval/runlogs/skill-cases/<skill>/<time>/traces/",
    why: "written by `make skill-cases`; gitignored, so it is absent at rest",
  },
  {
    file: "docs/specs/e2e-test-spec.md",
    path: "eval/runlogs/skill-cases/<skill>/<ts>/",
    why: "written by `make skill-cases`; gitignored, so it is absent at rest",
  },
];

/**
 * Slash commands that ship with Claude Code, so no file in this repo defines
 * them. Listed by name with a reason, the same shape as `KNOWN_ABSENT` — a
 * regex escape hatch here would exempt the repo's own commands too, which are
 * the ones that rot.
 */
const BUILT_INS: Record<string, string> = {
  "code-review": "ships with Claude Code; step 6 of docs/task-lifecycle.md",
  review: "ships with Claude Code; used when reviewing someone else's PR",
  "security-review": "ships with Claude Code; step 5 of docs/task-lifecycle.md",
  rewind: "ships with Claude Code; named in step 6's warning about --fix",
};

/**
 * Where a repo-defined slash command's body lives. A command resolves if any
 * root has it: `.claude/commands/` and `.claude/skills/` are this repo's own
 * Claude Code tooling, and `packages/engine/plugin/skills/` is the shipped
 * Cowork plugin, whose skills the `.claude/` tooling legitimately names
 * (`/research` in author-e2e-fixture).
 */
const COMMAND_ROOTS = [
  (name: string) => `.claude/commands/${name}.md`,
  (name: string) => `.claude/skills/${name}/SKILL.md`,
];

/**
 * Own-property membership. `name in obj` walks the prototype chain, so a cited
 * `/constructor` would match an inherited Object.prototype key and be silently
 * treated as exempt — defeating the very staleness check this file exists to
 * run. `constructor` is the only reachable one: `citedSlashCommands` extracts
 * with a lowercase-only pattern, and every other Object.prototype key
 * (`toString`, `valueOf`, `hasOwnProperty`) is camelCase.
 */
const has = (obj: Record<string, string>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);

function slashCommandResolves(name: string): boolean {
  if (has(BUILT_INS, name)) return true;
  return COMMAND_ROOTS.some((root) => existsSync(join(projectRoot, root(name))));
}

function walkMarkdown(dir: string, out: string[]): void {
  for (const entry of readdirSync(join(projectRoot, dir)).sort()) {
    const rel = `${dir}/${entry}`;
    if (statSync(join(projectRoot, rel)).isDirectory()) walkMarkdown(rel, out);
    else if (entry.endsWith(".md")) out.push(rel);
  }
}

function lintedFiles(): string[] {
  const files = [...LINTED_DOCS];
  for (const dir of LINTED_DIRS) {
    if (!existsSync(join(projectRoot, dir))) continue;
    walkMarkdown(dir, files);
  }
  return files;
}

/**
 * The rest of `docs/` gets the path, link and `make` checks but NOT the
 * slash-command check. Run over `docs/specs/`, every slash-command hit was an
 * HTTP route (`/search`, `/callback`, `/v1`, `/api`) or a product built-in
 * (`/clear`), never a repo command. Listing those in `BUILT_INS` was rejected:
 * that list means "ships with Claude Code", and stuffing routes into it would
 * make it the blanket exemption its own staleness test exists to prevent.
 *
 * Derived from `docsMarkdown()` (every `.md` under `docs/` except `docs/plan/`),
 * so a new directory is linted the day it appears.
 */
function proseFiles(): string[] {
  return docsMarkdown(projectRoot).filter((f) => !LINTED_DOCS.includes(f));
}

function isExempt(file: string, path: string): boolean {
  return KNOWN_ABSENT.some((e) => e.file === file && e.path === path);
}

describe("doc and .claude/ tooling links", () => {
  const files = lintedFiles();
  const prose = proseFiles();
  // Path, link and make checks run over both; slash commands over `files` only.
  const allFiles = [...files, ...prose];
  // Resolved against what git can see, not the disk, so a gitignored file that
  // happens to exist on this checkout cannot make a cite pass (see visibleEntries).
  const visible = visibleEntries(projectRoot);
  // Parsed once for the suite — the Makefile is identical across every linted
  // file, so re-reading it inside the per-file it.each below was redundant work
  // that grew linearly with LINTED_DIRS.
  const makeTargets = makefileTargets(projectRoot);
  // Every slash command the corpus cites — the input the BUILT_INS staleness
  // guard below filters against. Built once, alongside the Makefile parse.
  const citedCommands = new Set(
    files.flatMap((f) => citedSlashCommands(readFileSync(join(projectRoot, f), "utf8"))),
  );

  it("covers every surface it claims to", () => {
    for (const doc of LINTED_DOCS) {
      expect(
        existsSync(join(projectRoot, doc)),
        `${doc} is linted by this test but does not exist. If it moved, update LINTED_DOCS; ` +
          `do not drop it — an unlinted process doc is how the deleted subagents rotted.`,
      ).toBe(true);
    }
    for (const dir of LINTED_DIRS) {
      const found = files.filter((f) => f.startsWith(`${dir}/`));
      expect(
        found.length,
        `${dir}/ has no .md files, so this lint is covering nothing there`,
      ).toBeGreaterThan(0);
    }
    for (const tier of ["docs/specs/", "docs/adrs/", "docs/testing-guides/"]) {
      expect(
        prose.filter((f) => f.startsWith(tier)).length,
        `${tier} has no linted .md files, so this lint is covering nothing there`,
      ).toBeGreaterThan(0);
    }
    expect(
      prose.filter((f) => f.split("/").length === 2).length,
      "no top-level docs/*.md is linted",
    ).toBeGreaterThan(0);
  });

  it.each(allFiles)("%s cites only paths that still exist", (file) => {
    const body = readFileSync(join(projectRoot, file), "utf8");
    const missing = citedPaths(body).filter(
      (p) => !pathResolvesIn(visible, p) && !isExempt(file, p) && !isRetiredByLiteCut(file, "path", p),
    );

    expect(
      missing,
      `${file} cites paths that no longer exist: ${missing.join(", ")}\n` +
        `Fix the citation in the same PR that moved the code. If the path is named ` +
        `*because* it was retired, add it to KNOWN_ABSENT in this test with the reason.`,
    ).toEqual([]);
  });

  /** Whether a relative (non-URL, non-anchor) link target in `file` resolves. */
  const linkResolves = (file: string, target: string): boolean => {
    const abs = join(projectRoot, file);
    const [pathPart] = target.split("#");
    if (!pathPart) return true;
    const rel = relative(projectRoot, resolve(dirname(abs), decodeURIComponent(pathPart)));
    return rel.startsWith("..")
      ? pathResolves(dirname(abs), decodeURIComponent(pathPart))
      : pathResolvesIn(visible, rel.replace(/\\/g, "/"));
  };

  it.each(allFiles)("%s links only to files that still exist", (file) => {
    const abs = join(projectRoot, file);
    const body = readFileSync(abs, "utf8");
    const anchors = headingAnchors(body);
    const broken: string[] = [];

    for (const target of markdownLinkTargets(body)) {
      if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) continue; // http(s), mailto, tel
      if (target.startsWith("#")) {
        // Same-file anchor: check it against this file's own headings.
        if (!anchors.has(target.slice(1).toLowerCase())) broken.push(target);
        continue;
      }
      if (!linkResolves(file, target) && !isRetiredByLiteCut(file, "link", target)) broken.push(target);
    }

    expect(
      broken,
      `${file} has links that go nowhere: ${broken.join(", ")}\n` +
        `Link targets resolve relative to the file that contains them; ` +
        `a "#anchor" must match a heading in the same file.\n` +
        `This file's headings produce: ${[...anchors].join(", ")}`,
    ).toEqual([]);
  });

  it.each(allFiles)("%s names only make targets that still exist", (file) => {
    const body = readFileSync(join(projectRoot, file), "utf8");
    const missing = citedMakeTargets(body).filter(
      (t) => !makeTargetResolves(makeTargets, t) && !isRetiredByLiteCut(file, "make", t),
    );

    expect(
      missing,
      `${file} tells the reader to run make targets the Makefile does not define: ` +
        `${missing.join(", ")}\nRename the citation or restore the target.`,
    ).toEqual([]);
  });

  it.each(files)("%s names only slash commands that still exist", (file) => {
    const body = readFileSync(join(projectRoot, file), "utf8");
    const missing = citedSlashCommands(body).filter(
      (c) => !slashCommandResolves(c) && !isRetiredByLiteCut(file, "slash", c),
    );

    expect(
      missing,
      `${file} tells the reader to run slash commands that resolve to nothing: ` +
        `${missing.map((c) => `/${c}`).join(", ")}\n` +
        `A repo command is .claude/commands/<name>.md or .claude/skills/<name>/SKILL.md. ` +
        `If it ships with Claude Code, ` +
        `add it to BUILT_INS in this test with the reason.`,
    ).toEqual([]);
  });

  it("keeps no BUILT_INS entry the prose has stopped naming", () => {
    const stale = Object.keys(BUILT_INS).filter((name) => !citedCommands.has(name));

    expect(
      stale.map((c) => `/${c}`),
      `these BUILT_INS entries are no longer cited anywhere, so they are exemptions ` +
        `nobody can see: ${stale.map((c) => `/${c}`).join(", ")}\n` +
        `Delete them from ${relative(projectRoot, fileURLToPath(import.meta.url))}.`,
    ).toEqual([]);
  });

  it("keeps no RETIRED_BY_LITE_CUT entry the prose has stopped needing", () => {
    const stale = RETIRED_BY_LITE_CUT.filter((e) => {
      const abs = join(projectRoot, e.file);
      if (!existsSync(abs)) return true;
      const body = readFileSync(abs, "utf8");
      if (e.kind === "path") return !citedPaths(body).includes(e.cited) || pathResolvesIn(visible, e.cited);
      if (e.kind === "link") return !markdownLinkTargets(body).includes(e.cited) || linkResolves(e.file, e.cited);
      if (e.kind === "make") return !citedMakeTargets(body).includes(e.cited) || makeTargetResolves(makeTargets, e.cited);
      return !citedSlashCommands(body).includes(e.cited) || slashCommandResolves(e.cited);
    });

    expect(
      stale.map((e) => `${e.file} -> ${e.kind} ${e.cited}`),
      `these RETIRED_BY_LITE_CUT entries are no longer cited by their file, or resolve again, ` +
        `so they are now blanket exemptions nobody can see. Delete them from ` +
        `tests/packaging/retired-by-lite-cut.ts — the list only shrinks.`,
    ).toEqual([]);
  });

  it("keeps no KNOWN_ABSENT exception the prose has stopped needing", () => {
    // A gitignored path is never visible, so only a tracked-kind entry goes stale
    // by resolving — a "still to create" file that got created, a retired one
    // that came back.
    const stale = KNOWN_ABSENT.filter((e) => {
      const abs = join(projectRoot, e.file);
      if (!existsSync(abs)) return true;
      if (!citedPaths(readFileSync(abs, "utf8")).includes(e.path)) return true;
      return pathResolvesIn(visible, e.path);
    });

    expect(
      stale.map((e) => `${e.file} -> ${e.path}`),
      `these KNOWN_ABSENT entries no longer match anything cited, or name a tracked ` +
        `path that now exists, so they are now ` +
        `blanket exemptions nobody can see: ${stale.map((e) => `${e.file} -> ${e.path}`).join(", ")}\n` +
        `Delete them from ${relative(projectRoot, fileURLToPath(import.meta.url))}.`,
    ).toEqual([]);
  });
});

/**
 * Source citations that pin a line number, as they stood on 2026-08-04. Frozen
 * so the ban below blocks *new* ones without demanding a 56-site sweep in the
 * same PR that introduces the rule.
 *
 * These were never benign. Of three sampled in `research-append-tool-spec.md`,
 * three already pointed at the wrong code — `validator.ts:417` was cited as the
 * `exhaustive_declaration` coupling check and had drifted onto the
 * `stop_criteria` shape allow-list. Every entry has since been converted to a
 * symbol reference and this list emptied; the ban below now blocks *all* new
 * source-line cites under `docs/`.
 *
 * `docs/plan/` is excluded from the walk entirely, not listed here: a plan is
 * deleted when its work ships, so a cite inside one cannot outlive its subject.
 *
 * Removing a cite from a doc without removing it here fails the drift check
 * below, so this list cannot quietly outlive the sweep that empties it.
 */
const GRANDFATHERED_LINE_CITES: Record<string, string[]> = {};

/**
 * Every `.md` under `docs/`, except `docs/plan/` (see the note above). Also feeds
 * the `--is-ancestor` ban and the issue-ref ratchet.
 */
function docsMarkdown(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry === "plan") continue;
        walk(full);
      } else if (entry.endsWith(".md")) {
        out.push(relative(root, full).replace(/\\/g, "/"));
      }
    }
  };
  walk(join(root, "docs"));
  return out.sort();
}

describe("docs/ cite symbols, not line numbers", () => {
  it("bans new source-line citations under docs/", () => {
    const offenders: string[] = [];
    for (const rel of docsMarkdown(projectRoot)) {
      const allowed = new Set(GRANDFATHERED_LINE_CITES[rel] ?? []);
      for (const cite of citedLineNumbers(readFileSync(join(projectRoot, rel), "utf8"))) {
        if (!allowed.has(cite)) offenders.push(`${rel} cites \`${cite}\``);
      }
    }
    expect(
      offenders,
      "A line number is a copy of state the file owns, and nothing keeps the copy " +
        "honest — 3 of 3 sampled cites in this repo already pointed at the wrong " +
        "code. Cite the symbol (`validateGedcomx`) or the section heading, not the " +
        "line; `citedPaths` already proves the file exists.",
    ).toEqual([]);
  });

  it("has no stale grandfathered entries", () => {
    const stale: string[] = [];
    for (const [rel, cites] of Object.entries(GRANDFATHERED_LINE_CITES)) {
      const full = join(projectRoot, rel);
      if (!existsSync(full)) {
        stale.push(`${rel} (file gone)`);
        continue;
      }
      const present = new Set(citedLineNumbers(readFileSync(full, "utf8")));
      for (const c of cites) {
        if (!present.has(c)) stale.push(`${rel} no longer cites \`${c}\``);
      }
    }
    expect(
      stale,
      "An exemption that stopped firing means the sweep reached it — delete the " +
        "entry so the list keeps shrinking instead of becoming a blanket nobody reads.",
    ).toEqual([]);
  });
});

/**
 * Repo issue references per contract document, as they stood on 2026-08-05.
 *
 * **A spec owns the contract; GitHub owns the status.** An `#1234` in a spec is
 * a copy of state that closes without telling anyone, and keeping the copy
 * honest is a standing edit tax nobody signed up for — `CLAUDE.md` had five
 * issue numbers in one sentence purely to explain which ticket carried which
 * half of a since-split piece of work, and that sentence had already been
 * rewritten once when one of them closed.
 *
 * The durable form is the **fact, not the ticket**: "all three copies stay and
 * nothing asserts they agree" survives forever; "tracked as #1129" does not.
 * If the conclusion is worth keeping, write it down — then the number adds
 * nothing. If it is not, the number does not save you.
 *
 * Exempt, deliberately:
 *  - **`owner/repo#N`** (`anthropics/claude-code#34573`). Evidence for a claim
 *    about someone else's software, not ours to close, and dropping it removes
 *    the reader's ability to check the claim.
 *  - **`docs/adrs/`**. An ADR is a dated decision record; "three subagents were
 *    deleted, issue #1161" stays true forever. History, not status.
 *
 * `docs/architecture.md` was exempt on the story that §9.4's job IS tracking.
 * That did not survive contact: its compliance row was edited twice in 24 hours
 * purely because a ticket closed, while the gap it describes never moved, and
 * not one of §9.4's six consumers (`task-reviewer`, `review-ready`,
 * `fill-ready`, `CLAUDE.md`, and two in-file pointers) reads a ticket number —
 * they all ask for the gap and its consequence. The `Tracking` column went
 * first; on 2026-08-09 the §9.4 gap table and the §10 open-questions list went
 * too, both replaced by a live `gh issue list` query.
 *
 * **On 2026-09-01 it went to zero and its entry was deleted, by lead ruling:**
 * the architecture guide is a stable description of the architecture, and a
 * document that has to be edited every time a ticket closes is not that. GitHub
 * is the one place work is tracked; the guide states the gap and its
 * consequence, and where the reader needs the work it carries an inline
 * `gh issue list --search` query. **Do not add a number back to that file** —
 * with no entry here the allowance is 0 and any addition fails.
 *
 * A RATCHET, not a freeze: the count must match exactly, so removing a
 * reference fails until the number here comes down with it, and adding one
 * fails outright. Sweeping a file to zero deletes its entry.
 *
 * **The target is zero, and it has been reached: this map is empty.** Every
 * contract doc now states the fact rather than the ticket. Where the evidence
 * for a claim is an observation CI cannot reproduce — the census of which
 * registrar spelling a live Cowork session exposes, or the hosted-path
 * agent-spawn finding — it lives in a dated ADR (`docs/adrs/`, exempt as
 * history: ADR-0004 carries both), and the citing prose keeps the dates and the
 * conclusion. There is no sanctioned reason to add a repo issue reference back
 * to a contract doc; every addition fails outright.
 */
const ISSUE_REF_BASELINE: Record<string, number> = {};

/** `#1234`, but not `owner/repo#1234` and not a `#anchor`. */
function repoIssueRefs(text: string): string[] {
  const upstreamStripped = text.replace(/[\w.-]+\/[\w.-]+#\d+/g, "");
  return [...upstreamStripped.matchAll(/(?<![\w&#/])#(\d{3,5})\b/g)].map((m) => m[0]);
}

describe("specs state the fact, not the ticket", () => {
  it("holds the issue-reference ratchet on contract docs", () => {
    const scanned = [
      ...docsMarkdown(projectRoot).filter((f) => f.startsWith("docs/specs/")),
      "docs/architecture.md",
      "README.md",
      "docs/catalog.md",
      "CLAUDE.md",
      "packages/engine/CLAUDE.md",
    ];
    const drift: string[] = [];
    for (const rel of scanned) {
      const full = join(projectRoot, rel);
      if (!existsSync(full)) continue;
      const actual = repoIssueRefs(readFileSync(full, "utf8")).length;
      const allowed = ISSUE_REF_BASELINE[rel] ?? 0;
      if (actual > allowed) {
        drift.push(
          `${rel}: ${actual} issue refs, baseline ${allowed} — state the fact, not the ticket`,
        );
      } else if (actual < allowed) {
        drift.push(`${rel}: down to ${actual} refs — lower its ISSUE_REF_BASELINE entry to ${actual}`);
      }
    }
    expect(drift, "docs/adrs/ and upstream `owner/repo#N` refs are exempt.").toEqual([]);
  });

  it("has no baseline entry for a file that is gone or already clean", () => {
    const stale = Object.keys(ISSUE_REF_BASELINE).filter(
      (rel) => !existsSync(join(projectRoot, rel)),
    );
    expect(stale, "delete the entry when its file goes").toEqual([]);
  });
});

/**
 * `git merge-base --is-ancestor <sha> main` is the obvious way to ask "did this
 * ship", and it is wrong in this repo: PRs land as squash commits, so a merged
 * branch's commits are never ancestors of `main`. The test answers "unshipped"
 * for every PR that shipped. It reached three skills before anyone ran it —
 * `audit-board` routed shipped work to "blocked on a branch", `triage-standup`
 * accused reporters of not landing work they landed, and `fill-ready` held
 * cleared blockers shut. Ask `gh pr view --json baseRefName` what a PR merged
 * into, and `git log origin/main -S` whether the content arrived.
 */
describe("prose does not test shipped-ness with commit ancestry", () => {
  it("bans merge-base --is-ancestor across the linted corpus", () => {
    const corpus = [...new Set([...lintedFiles(), ...docsMarkdown(projectRoot)])];
    const offenders: string[] = [];
    for (const rel of corpus) {
      const full = join(projectRoot, rel);
      if (!existsSync(full)) continue;
      readFileSync(full, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (line.includes("--is-ancestor")) offenders.push(`${rel}:${i + 1} — ${line.trim()}`);
        });
    }
    expect(
      offenders,
      "This repo squash-merges: a merged branch's commits are never ancestors of main, " +
        "so --is-ancestor calls every shipped PR unshipped. Ask `gh pr view --json baseRefName` " +
        "what it merged into, and `git log origin/main -S '<string>'` whether the content landed.",
    ).toEqual([]);
  });
});

/**
 * `docs/specs/e2e-test-spec.md` is cited by section number from code, tests,
 * skills, fixture READMEs and other docs (`§17.3`, `section 17`, `§6.1 of the
 * spec`), and its own prose cites itself the same way. The checks above follow
 * `#anchor` links, never a § number, so a section deleted or renumbered left
 * every citation of it pointing nowhere with CI green.
 *
 * Two checks. In another file, a citation that names the spec and a section
 * number, in either order, must name a heading the spec has: a list (`§3.4.1,
 * §14`, `§17; §6`, `sections 6 and 7`) and a range (`§§3–4`, `§6–§9`) are checked
 * item by item, and a line-number citation (`e2e-test-spec.md:313`, `#L313`,
 * `line 313`) always fails, because any edit moves it. Inside the spec, every §
 * names one of its own headings unless another document's name is attached to
 * it. A section qualified as the spec at the `old-server` tag (`§8 at the
 * \`old-server\` tag`, `old-server:<path> §6`, or "At the `old-server` tag,
 * <name> §6") is exempt: that copy keeps the sections main deleted. "old-server"
 * merely nearby is not, and neither is a § that another document's name owns
 * (`§5 of the testing guide`).
 *
 * Not checked: a bare `spec §6.1` in another file, which names no file; a
 * section cited by its title ("Lite runs"); a number that still exists but now
 * heads other text; a file git does not track yet (CI checks the committed tree);
 * a citation split across template literals, a `\` continuation, wrapped `echo`
 * lines, separate one-line HTML or SQL comments, JSON escapes or table cells; a
 * line number after a comma (`e2e-test-spec.md, line 313`); a `##` comment inside a
 * fenced code block of a markdown file. A prose line number that another file's
 * name follows (`(lines 40-60 of \`run_lite.py\`)`) is that file's.
 * Two string literals on consecutive lines read as one string. A markdown heading
 * (`##`, in a `.md` or `.mdx` file; elsewhere `##` is a comment mark), a line that opens
 * "Section N", and a blank line each start a new sentence. The tag also covers a
 * reverse citation it opens the sentence of ("At the `old-server` tag, §8 of …"),
 * and a plural group it follows ("§§8 and 9 at the `old-server` tag"). Each shape
 * the checks take or refuse is a planted case below.
 */
const E2E_SPEC = "docs/specs/e2e-test-spec.md";
const SELF = "packages/engine/mcp-server/tests/packaging/doc-links.test.ts";
const NUM = String.raw`(\d+(?:\.\d+)*)`;
const NAME = String.raw`\[?[\`'"“‘]?(?:[\w.-]+/)*e2e-test-spec(?:\.md)?`;
/** One section of a run: `§N`, `§§N–M`, `§N–§M`, `section N`, `sections N`. A later
 * one may also be a bare number after a plural (`§§6 and 7`, `sections 6 and 7`)
 * that ends there (`BARE_TOKEN`). */
const TOKEN = new RegExp(String.raw`^(?:§§?|sections? )\s?${NUM}(?:\s?[–-]\s?§?\s?${NUM})?`, "i");
const BARE_TOKEN = new RegExp(String.raw`^${NUM}(?=$|[).,;:]| and | or | of | in | from | at (?!most\b|least\b)| \()`);
/** Between two sections of one run: closing marks, then a list separator. */
const LIST_SEP = /^[`*)\]_’”]*(?:, and |, or |, | and | or | & |; | ?\/ ?)(?:[(*`_[“‘]\s?)*/;
/** What may sit between the spec's name and its first section: closing quotes or
 * brackets, a possessive, `, ` or a colon or dash, then an opening bracket, bold,
 * italic or backtick. */
const AFTER_NAME = /^(?:'s|’s|[`'")\]*_’”])*(?:, ?|\s?[:\u2014–-]\s?|\s)?(?:[(*`_[“‘]\s?)*/;
/** "at the `old-server` tag", right after a section (closing marks and a comma allowed). */
const TAG_AFTER = /^[`'")\]*_’”]*,? ?\(?(?:at|in|from) (?:the )?`?old-server`? tag/i;
/** The whole citation names the tag's copy: `old-server:<path>`, or "At the
 * `old-server` tag, " directly before the name (quotes and a path prefix allowed). */
const TAG_BEFORE = /(?:old-server:\S*|\bat the `?old-server`? tag,? [`'"(\[“‘]*(?:[\w.-]+\/)*)$/i;
/** Another document's name attached to a section, after it: "§5 of the testing guide". */
const OTHER_DOC_AFTER = /^[`*)\]_]* (?:of|in) (?:the )?(?:`?[\w./-]+-spec\b|`?[\w./-]+\.md\b|ADR-\d{4}|testing guide)/i;
/** …or before it: `simplified-gedcomx-spec.md`'s §5.5, ADR-0001 §2. */
const OTHER_DOC_BEFORE = /(?:\b[\w./-]+\.md|\b[\w-]+-spec|\bADR-\d{4}[\w.-]*|\btesting guide|\bdocs\/plan\/[\w./-]+)(?:'s|[`'")\]])*,? ?$/i;
/** After a run of sections, the spec's name: "§6.1 of `e2e-test-spec.md`", "§6.1 (e2e-test-spec.md)". */
const REVERSE_TAIL = new RegExp(String.raw`^[\`*)\]_]* ?(?:(?:of|in|from) (?:the )?|\()${NAME}`, "i");
const LINE_AFTER_NAME = /^(?::L?|#L|[`'")\]’”]* ?(?:\(?(?:at )?lines? |L))(\d+)/;
const LINE_BEFORE_NAME = new RegExp(String.raw`\blines? \d+(?:\s?[–-]\s?\d+)? (?:of|in) (?:the )?${NAME}`, "gi");
/** After a line number: another file's name, so the lines are that file's. */
const OTHER_FILE_LINES = /^(?:\s?[–-]\s?L?\d+)? (?:of|in) (?:the )?[`'"(\[“‘]*(?![\w./-]*e2e-test-spec)[\w./-]+\.[a-z]{1,5}\b/i;

/** One line of prose from any file: a citation may wrap onto a comment line (`#`,
 * `//`, ` * `, `rem`, `::`, a `>` quote) or across adjacent string literals (`"… spec.md "`
 * then `"§6 …"`), so those marks go before the whitespace collapses. */
const LITERAL_PREFIX = String.raw`(?:[rR][bBfF]?|[bBfF][rR]?|[uU])?`;
const JOIN_ON_LINE = new RegExp(String.raw`["'][ \t]*\+[ \t]*${LITERAL_PREFIX}["']`, "g");
const JOIN_ACROSS_LINE = new RegExp(String.raw`["'][ \t]*(?:\+[ \t]*)?\r?\n[ \t]*(?:\+[ \t]*)?${LITERAL_PREFIX}["']`, "g");
const flatten = (text: string, markdown = true): string =>
  text
    .replace(JOIN_ON_LINE, "")
    .replace(JOIN_ACROSS_LINE, "")
    .split(/\r?\n/)
    // A markdown heading (`##` and deeper) starts a sentence, whatever it opens with.
    // Outside markdown, `##` is a comment mark like `#`.
    .map((line) => (markdown && /^\s*#{2,6}\s/.test(line) ? ` \u00b6 ${line}` : line))
    .map((line) => line.replace(/^\s*(?:#+|\/\/+|\*(?=\s|$)|rem\s|::|>)\s?/i, ""))
    // A line that opens "Section N" (a heading, or a comment's first word) starts a sentence.
    .map((line) => (/^\s*Sections? \d/.test(line) ? ` \u00b6 ${line}` : line))
    // A blank line ends a sentence: no citation runs across it.
    .map((line) => (line.trim() === "" ? " \u00b6 " : line))
    .join("\n")
    .replace(/\s+/g, " ");

/** The section numbers the spec's own headings carry: `## 17. Lite runs` gives
 * `17`. A heading inside a fenced code block is an example, not a section. */
function specHeadings(spec: string): Set<string> {
  const prose = spec.replace(/^```[\s\S]*?^```/gm, "");
  return new Set([...prose.matchAll(/^#{2,4} (\d+(?:\.\d+)*)\.?\s/gm)].map((m) => m[1]));
}

/** A section in a run. `group` counts the `§`/"section" tokens; a bare number after a
 * plural one (`§§6 and 7`, `sections 6 and 7`) joins its group. */
type Token = { nums: string[]; text: string; end: number; group: number; pluralHead: boolean };

/** The run of sections starting at `pos`: `§3.4.1, §14`, `sections 6 and 7`. */
function sectionRun(flat: string, pos: number): Token[] {
  const first = TOKEN.exec(flat.slice(pos));
  if (!first) return [];
  let tok: RegExpExecArray = first;
  let group = 0;
  let plural = /^(§§|sections )/i.test(tok[0]);
  const run: Token[] = [];
  for (;;) {
    const end: number = pos + tok[0].length;
    const nums = [tok[1], tok[2]].filter((n): n is string => /^\d/.test(n ?? ""));
    run.push({ nums, text: tok[0], end, group, pluralHead: plural });
    // A list goes on past a tag-qualified item: "§8 at the `old-server` tag, §16".
    const from: number = end + (TAG_AFTER.exec(flat.slice(end))?.[0].length ?? 0);
    const sep = LIST_SEP.exec(flat.slice(from));
    if (!sep) break;
    pos = from + sep[0].length;
    const next = TOKEN.exec(flat.slice(pos));
    if (next) {
      tok = next;
      group++;
      plural = /^(§§|sections )/i.test(next[0]);
      continue;
    }
    const bare: RegExpExecArray | null = plural && from === end ? BARE_TOKEN.exec(flat.slice(pos)) : null;
    if (!bare) break;
    tok = bare;
  }
  return run;
}

/** The tokens a tag covers as a group: every member of a plural group whose last
 * token the `old-server` tag follows ("§§8 and 9 at the `old-server` tag"). */
function pluralTagExempt(flat: string, run: Token[]): Set<Token> {
  const groups = new Map<number, Token[]>();
  for (const t of run) {
    const members = groups.get(t.group);
    if (members) members.push(t);
    else groups.set(t.group, [t]);
  }
  const exempt = new Set<Token>();
  for (const members of groups.values()) {
    if (members[0].pluralHead && TAG_AFTER.test(flat.slice(members[members.length - 1].end))) {
      for (const t of members) exempt.add(t);
    }
  }
  return exempt;
}

/** Check one token's numbers unless the old-server tag or another document owns it.
 * Returns how many numbers it checked. */
function checkToken(flat: string, t: Token, headings: Set<string>, label: string, problems: string[]): number {
  const after = flat.slice(t.end);
  if (TAG_AFTER.test(after) || OTHER_DOC_AFTER.test(after)) return 0;
  for (const n of t.nums) {
    if (!headings.has(n)) problems.push(`${label} names §${n}, which ${E2E_SPEC} has no heading for`);
  }
  return t.nums.length;
}

/**
 * Citations in another file that name the spec and a section, in either order.
 * Whitespace is flattened first, so a citation wrapped across two lines is still
 * one. Returns how many section numbers were checked, for the reach assertion,
 * and what does not resolve.
 */
function crossFileSpecCitations(
  text: string,
  headings: Set<string>,
  markdown = true,
): { checked: number; problems: string[] } {
  const flat = flatten(text, markdown);
  const problems: string[] = [];
  let checked = 0;
  for (const m of flat.matchAll(/e2e-test-spec(?:\.md)?/g)) {
    const start = m.index!;
    let pos = start + m[0].length;
    const lineCite = LINE_AFTER_NAME.exec(flat.slice(pos));
    // `:313` and `#L313` are fixed to the spec's name; only a prose "line N" can be another file's.
    if (lineCite && (/^[:#]/.test(lineCite[0]) || !OTHER_FILE_LINES.test(flat.slice(pos + lineCite[0].length)))) {
      checked++;
      problems.push(`"${flat.slice(start, pos + lineCite[0].length)}" cites a line, which any edit moves: cite the section`);
      continue;
    }
    if (TAG_BEFORE.test(flat.slice(Math.max(0, start - 80), start))) continue;
    pos += AFTER_NAME.exec(flat.slice(pos))![0].length;
    const run = sectionRun(flat, pos);
    const exempt = pluralTagExempt(flat, run);
    for (const t of run) {
      if (!exempt.has(t)) checked += checkToken(flat, t, headings, `"${m[0]} … ${t.text}"`, problems);
    }
  }
  // The reverse order: "§6.1 of `docs/specs/e2e-test-spec.md`", "§§6 and 7 of …".
  let covered = -1;
  for (const m of flat.matchAll(/§|\bsections? (?=\d)/gi)) {
    if (m.index! < covered) continue;
    const run = sectionRun(flat, m.index!);
    if (run.length === 0) continue;
    covered = run[run.length - 1].end;
    const tail = REVERSE_TAIL.exec(flat.slice(covered));
    if (!tail || TAG_AFTER.test(flat.slice(covered + tail[0].length))) continue;
    if (TAG_BEFORE.test(flat.slice(Math.max(0, m.index! - 80), m.index!))) continue;
    const exempt = pluralTagExempt(flat, run);
    for (const t of run) {
      if (exempt.has(t) || TAG_AFTER.test(flat.slice(t.end))) continue;
      for (const n of t.nums) {
        checked++;
        if (!headings.has(n)) problems.push(`"${t.text}${tail[0]}" names §${n}, which ${E2E_SPEC} has no heading for`);
      }
    }
  }
  for (const m of flat.matchAll(LINE_BEFORE_NAME)) {
    checked++;
    problems.push(`"${m[0]}" cites a line, which any edit moves: cite the section`);
  }
  return { checked, problems };
}

/** Every § inside the spec that names none of its own headings. */
function specSelfCitations(spec: string, headings: Set<string>): { checked: number; problems: string[] } {
  const flat = flatten(spec);
  const problems: string[] = [];
  let checked = 0;
  for (const m of flat.matchAll(new RegExp(String.raw`§§?\s?${NUM}(?:\s?[–-]\s?§?\s?${NUM})?`, "g"))) {
    const start = m.index!;
    if (OTHER_DOC_BEFORE.test(flat.slice(Math.max(0, start - 80), start))) continue;
    const t: Token = {
      nums: [m[1], m[2]].filter((n): n is string => n !== undefined),
      text: m[0],
      end: start + m[0].length,
      group: 0,
      pluralHead: false,
    };
    checked += checkToken(flat, t, headings, `"${flat.slice(Math.max(0, start - 40), t.end + 20)}"`, problems);
  }
  return { checked, problems };
}

describe("e2e-test-spec.md § citations resolve", () => {
  const spec = readFileSync(join(projectRoot, E2E_SPEC), "utf8");
  const headings = specHeadings(spec);
  const PLANTED = new Set(["1", "3", "3.4.1", "14", "17", "17.3"]);
  const EM = "\u2014";

  it("reads the spec's numbered headings, and none from a code fence", () => {
    expect(headings.has("3.4.1") && headings.has("17.3") && headings.size > 20, [...headings].join(" ")).toBe(true);
    expect(specHeadings("## 1. A\n\n```\n## 6. Example\n```\n").has("6")).toBe(false);
  });

  it("accepts the citation shapes the repo uses, a tag-qualified one, and another document's §", () => {
    const ok = (t: string) => crossFileSpecCitations(t, PLANTED).problems;
    expect(ok("see `docs/specs/e2e-test-spec.md` §17.3 for the rule")).toEqual([]);
    expect(ok("per `e2e-test-spec.md`\n  §3.4.1, the guard")).toEqual([]);
    expect(ok("[`specs/e2e-test-spec.md`](specs/e2e-test-spec.md) §17")).toEqual([]);
    expect(ok("echo (docs\\specs\\e2e-test-spec.md section 17). A run")).toEqual([]);
    expect(ok("(e2e-test-spec.md §3.4.1, §14)")).toEqual([]);
    expect(ok("e2e-test-spec.md §8 at the `old-server` tag")).toEqual([]);
    expect(ok("git show old-server:docs/specs/e2e-test-spec.md §6")).toEqual([]);
    expect(ok("At the `old-server` tag, `docs/specs/e2e-test-spec.md` §6 described it.")).toEqual([]);
    expect(ok("e2e-test-spec.md §17, §8 at the `old-server` tag")).toEqual([]);
    expect(ok("e2e-test-spec.md §17; §5 of the testing guide")).toEqual([]);
    expect(ok("e2e-test-spec.md §17 and 9 other docs")).toEqual([]);
    // A bare number joins a run only after a plural (`§§`, "sections").
    expect(ok("e2e-test-spec.md §17 and 9.")).toEqual([]);
    expect(ok("e2e-test-spec.md §17 to 5 runs")).toEqual([]);
    expect(ok("§3.4.1 and §17 of `docs/specs/e2e-test-spec.md`")).toEqual([]);
    expect(ok("# see docs/specs/e2e-test-spec.md\n#   §17.3 for the rule")).toEqual([]);
    expect(ok("See §6.1 at the `old-server` tag, and §17.3 of `docs/specs/e2e-test-spec.md`")).toEqual([]);
    // A blank line ends a sentence.
    expect(ok('the e2e-test-spec.md"\n\n"§6" was the old name')).toEqual([]);
    expect(ok("see docs/specs/e2e-test-spec.md\n\n## Section 5")).toEqual([]);
    // A line that opens "Section N" starts a new sentence.
    expect(ok("# (see e2e-test-spec.md)\n# Section 5 parses the input")).toEqual([]);
    expect(ok("Format: `docs/specs/e2e-test-spec.md`\n## Section 5: Parsing")).toEqual([]);
    // The tag before a reverse citation, and after a plural run, covers it.
    expect(ok("At the `old-server` tag, §8 of e2e-test-spec.md said so")).toEqual([]);
    expect(ok("e2e-test-spec.md sections 8 and 9 at the `old-server` tag")).toEqual([]);
    expect(ok("e2e-test-spec.md §§8 and 9 at the `old-server` tag")).toEqual([]);
    expect(ok("e2e-test-spec.md §§8 and 9 at the `old-server` tag, and §17")).toEqual([]);
    expect(ok("§§8 and 9 at the `old-server` tag, and §17 of e2e-test-spec.md")).toEqual([]);
    expect(ok("see docs/specs/e2e-test-spec.md\n\n§6 is the old block")).toEqual([]);
    expect(ok("/**\n * The rule is in docs/specs/e2e-test-spec.md\n *\n * §6 below: parse the header.\n */")).toEqual([]);
    expect(ok("e2e-test-spec.md, lines 40-60 of `run_lite.py`")).toEqual([]);
    expect(ok("Spec: `docs/specs/e2e-test-spec.md`\n## §2 Setup")).toEqual([]);
    expect(ok("e2e-test-spec.md sections 17 and 9 at most")).toEqual([]);
    expect(ok("e2e-test-spec.md sections 17 and 9 at least")).toEqual([]);
    expect(ok("e2e-test-spec.md §§8 and 9 at `old-server` tag")).toEqual([]);
    expect(ok("e2e-test-spec.md (lines 40-60 of `run_lite.py`)")).toEqual([]);
    expect(ok("e2e-test-spec.md line 40 in eval/run_lite.py")).toEqual([]);
    expect(crossFileSpecCitations("e2e-test-spec.md §17 and §3.4.1", PLANTED).checked).toBe(2);
  });

  it("rejects a dangling, typo'd, ranged, listed, reversed, marked-up or line-number citation", () => {
    const bad = (t: string) => crossFileSpecCitations(t, PLANTED).problems;
    const names = (t: string, ...ns: string[]) =>
      expect(bad(t)).toEqual(ns.map((n) => expect.stringContaining(`names §${n},`)));
    names("see e2e-test-spec.md §6.1 for the block", "6.1");
    names("e2e-test-spec.md §17.33", "17.33");
    names("`e2e-test-spec.md` §§3–4", "4");
    names("per `e2e-test-spec.md`\n§16.2 and more", "16.2");
    names("(e2e-test-spec.md §3.4.1, §8)", "8");
    names("See §6.1 of `docs/specs/e2e-test-spec.md`.", "6.1");
    names("`e2e-test-spec.md` (§6.1)", "6.1");
    names("`e2e-test-spec.md`'s §6.1", "6.1");
    names("e2e-test-spec.md: §6", "6");
    names(`e2e-test-spec.md ${EM} §6`, "6");
    names("e2e-test-spec.md **§6.1**", "6.1");
    names("e2e-test-spec.md _§6.1_", "6.1");
    names("e2e-test-spec.md [§6.1](#x)", "6.1");
    names("“e2e-test-spec.md” §6.1", "6.1");
    names("e2e-test-spec.md §17; §6", "6");
    names("e2e-test-spec.md §17, and §6", "6");
    names("e2e-test-spec.md §6–§9", "6", "9");
    names("e2e-test-spec.md §6.1; docs/old-server.md lists what moved", "6.1");
    names("(e2e-test-spec.md §99, §8 at the `old-server` tag)", "99");
    names("(e2e-test-spec.md §99 and §8 at the `old-server` tag)", "99");
    names("The agent is at the `old-server` tag, but `docs/specs/e2e-test-spec.md` §6.1 still says so.", "6.1");
    names("e2e-test-spec.md sections 6 and 7", "6", "7");
    names("§6.1 and §17 of e2e-test-spec.md", "6.1");
    names("§6.1, §17 of `e2e-test-spec.md`", "6.1");
    names("section 6.1 of e2e-test-spec.md", "6.1");
    names("§6.1 from e2e-test-spec.md", "6.1");
    names("§6.1 (e2e-test-spec.md)", "6.1");
    names("§§6 and 7 of e2e-test-spec.md", "6", "7");
    names('see "docs/specs/e2e-test-spec.md "\n    "§9 for the rule"', "9");
    names("# see docs/specs/e2e-test-spec.md\n#   §6.1 for the block", "6.1");
    names("// see docs/specs/e2e-test-spec.md\n//   §6.1 for the block", "6.1");
    names("e2e-test-spec.md §8 at the `old-server` tag, §16", "16");
    names("§8 at the `old-server` tag, §9 of e2e-test-spec.md", "9");
    names("/**\n * §9\n * of docs/specs/e2e-test-spec.md\n */", "9");
    names("REM see docs\\specs\\e2e-test-spec.md\nREM section 6 for it", "6");
    names(":: see docs/specs/e2e-test-spec.md\n:: §6.1 for it", "6.1");
    names("> see docs/specs/e2e-test-spec.md\n> §6.1 for it", "6.1");
    names('msg = "see docs/specs/e2e-test-spec.md " +\n  "§9 for it"', "9");
    names("msg = ('see docs/specs/e2e-test-spec.md '\n  f'§9 for {x}')", "9");
    names('msg = "see docs/specs/e2e-test-spec.md " + "§9"', "9");
    names('msg = (rf"see docs/specs/e2e-test-spec.md "\n  rf"§9")', "9");
    names("§6.1 of [`e2e-test-spec.md`](specs/e2e-test-spec.md)", "6.1");
    names("§6.1 of `specs/e2e-test-spec.md`", "6.1");
    names("e2e-test-spec.md §§99 and 98, §8 at the `old-server` tag", "99", "98");
    names('msg = ("see docs/specs/e2e-test-spec.md "\n  + "§9 for it")', "9");
    names("msg = (U'see docs/specs/e2e-test-spec.md '\n  U'§9')", "9");
    names("e2e-test-spec.md sections 17 and 99 at HEAD", "99");
    names("e2e-test-spec.md §§99 and 98 at `old-main`", "99", "98");
    // Outside markdown, `##` is a comment mark, so the citation wraps onto it.
    const code = (t: string) => crossFileSpecCitations(t, PLANTED, false).problems;
    expect(code("## see docs/specs/e2e-test-spec.md\n##   §6.1 for the block")).toEqual([
      expect.stringContaining("names §6.1,"),
    ]);
    expect(bad("## see docs/specs/e2e-test-spec.md\n##   §6.1 for the block")).toEqual([]);
    for (const line of [
      "(e2e-test-spec.md:313-323)",
      "docs/specs/e2e-test-spec.md#L313-L323",
      "`e2e-test-spec.md` line 313",
      "e2e-test-spec.md (line 313)",
      "e2e-test-spec.md L313",
      "e2e-test-spec.md:L313",
      "e2e-test-spec.md at line 313",
      "line 313 of e2e-test-spec.md",
      "lines 313-323 of e2e-test-spec.md",
      "e2e-test-spec.md:313 in main",
      "docs/specs/e2e-test-spec.md#L313 of the branch",
      "`e2e-test-spec.md` line 313 in the lite section",
      "e2e-test-spec.md at line 313 of the spec",
      "e2e-test-spec.md L313 of it",
      "e2e-test-spec.md (line 313 in the table)",
      "e2e-test-spec.md (lines 313-323 of the spec)",
      "e2e-test-spec.md line 313 in v1.2",
      "see docs/specs/e2e-test-spec.md:313 in eval/run_lite.py",
      "docs/specs/e2e-test-spec.md#L313-L323 in `eval/run_lite.py`",
      "e2e-test-spec.md L313 of `docs/specs/e2e-test-spec.md`",
    ]) {
      expect(bad(line), line).toEqual([expect.stringContaining("cites a line")]);
    }
  });

  it("flattens a pathological file in linear time", () => {
    for (const input of [
      '"' + " \n".repeat(500) + "e2e-test-spec.md §17",
      '"' + " ".repeat(1500) + "\n" + " ".repeat(1500) + "x",
      '"' + " ".repeat(128000),
      " ".repeat(128000) + "x",
      "e2e-test-spec.md " + "§1, ".repeat(32000),
    ]) {
      const started = Date.now();
      crossFileSpecCitations(input, PLANTED);
      expect(Date.now() - started, `${input.length} characters`).toBeLessThan(1000);
    }
  });

  it("checks the spec's own § references, skipping those another document's name owns", () => {
    const self = (t: string) => specSelfCitations(t, PLANTED).problems;
    expect(self("see §17.3 and §§3–14 below")).toEqual([]);
    expect(self("the guardrail-enforcement-spec.md §8 says")).toEqual([]);
    expect(self("`simplified-gedcomx-spec.md`'s §5.5 rule")).toEqual([]);
    expect(self("ADR-0001 §2 binds")).toEqual([]);
    expect(self("§5 of the testing guide")).toEqual([]);
    expect(self("§5 in the testing guide")).toEqual([]);
    expect(self("the old run (§6 at the `old-server` tag)")).toEqual([]);
    expect(self("the register (`docs/architecture.md` §9.4 keeps it)")).toEqual([]);
    expect(self("graded (§7.2.1)\n`unit-test-spec.md` complements")).toHaveLength(1);
    expect(self("`e2e-corpus` (at the `old-server` tag) (§9)")).toHaveLength(1);
    expect(self("the plans section (§15)")).toHaveLength(1);
    expect(self("(§6.1), see docs/old-server.md")).toHaveLength(1);
  });

  it("finds every citation in the repo resolving, outside the run logs", () => {
    // A pathspec, not a comparison with path.relative(): that returns `\` on Windows,
    // where git prints `/`, and this file's own planted cases would then be scanned.
    let files: string[] = [];
    try {
      files = execFileSync(
        "git",
        ["grep", "-l", "-I", "e2e-test-spec", "--", ".", ":!eval/runlogs", `:!${SELF}`],
        { cwd: projectRoot, encoding: "utf8" },
      )
        .split("\n")
        .filter(Boolean);
    } catch (e) {
      throw new Error(`git grep found no file naming e2e-test-spec, or git failed: ${e}`);
    }
    let checked = 0;
    const problems: string[] = [];
    for (const rel of files) {
      const r = crossFileSpecCitations(readFileSync(join(projectRoot, rel), "utf8"), headings, /\.mdx?$/i.test(rel));
      checked += r.checked;
      problems.push(...r.problems.map((p) => `${rel}: ${p}`));
    }
    const self = specSelfCitations(spec, headings);
    problems.push(...self.problems.map((p) => `${E2E_SPEC}: ${p}`));
    expect(files, `${SELF} scanned itself`).not.toContain(SELF);
    expect(checked, "the scan reached too few citations to mean anything").toBeGreaterThan(25);
    expect(self.checked, "the spec's own § references were not reached").toBeGreaterThan(10);
    expect(
      problems,
      `Each of these cites a section of ${E2E_SPEC} that has no heading. Point it at the ` +
        "section that now holds the text, or at the spec at the `old-server` tag " +
        "(`git show old-server:" + E2E_SPEC + "`).",
    ).toEqual([]);
  });
});
