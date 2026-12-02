import ts from "typescript";
import { existsSync, readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { moduleFacts } from "./import-graph.js";

/**
 * The scanning behind `tests/packaging/tool-text.test.ts`.
 *
 * The server has no plugin to carry the research method, so a tool's description, an error it
 * raises and a hint in its result are all the model is told. None of that text may name an agent
 * or a skill, use the project's vocabulary, or name a tool the server no longer serves.
 *
 * Three parts, all pure so the proof tests can feed them planted input:
 *  - the banned terms and the matcher (`bannedMatches`);
 *  - what it scans: a built tool schema (`scanSchema`) and a source file's string literals
 *    (`scanSource`), with the import walk that says which source files can show text to a caller
 *    (`walkImports`);
 *  - the verdict (`judge`): a hit is a failure unless `KNOWN_HITS` lists it, and a listed entry
 *    that matches nothing is a failure too, so the list only shrinks.
 */

// ─── The banned terms ───────────────────────────────────────────────────────

/** The plugin's agents as of the `old-server` tag, frozen: the plugin folder is deleted, so the list
 *  cannot be read from it. Hyphenated names are matched as whole tokens. */
export const HYPHENATED_AGENT_NAMES = [
  "check-warnings", "conflict-resolution", "convert-dates", "evaluate-search-results", "gps-mentor",
  "historical-context", "hypothesis-tracking", "init-project", "locality-guide", "person-evidence",
  "proof-conclusion", "question-selection", "record-structurer", "research-exhaustiveness", "research-plan",
  "search-external-sites", "search-familysearch-wiki", "search-full-text", "search-hints", "search-images",
  "search-records", "search-wikipedia", "source-evaluation", "survey-surname", "tree-edit", "tree-survey",
  "validate-schema", "where-else-to-search",
] as const;
/** Agents whose name is also an English word: banned only in a reference form. */
export const PLAIN_WORD_AGENT_NAMES = ["citation", "timeline", "translation"] as const;
/** The plugin's skills as of `old-server`. */
export const HYPHENATED_SKILL_NAMES = ["forget-and-rederive"] as const;
export const PLAIN_WORD_SKILL_NAMES = ["research"] as const;

export const AGENT_NAMES: readonly string[] = [...HYPHENATED_AGENT_NAMES, ...PLAIN_WORD_AGENT_NAMES];
export const SKILL_NAMES: readonly string[] = [...HYPHENATED_SKILL_NAMES, ...PLAIN_WORD_SKILL_NAMES];

/**
 * The 23 tools the lite server drops (`source_screen` stays). Their names are banned in any text a kept tool shows.
 * `project_exists` reached main after #4960's list was written: it answers whether a folder holds a project, for
 * init-project alone, which goes with the plugin.
 */
export const DROPPED_TOOLS = [
  "project_create", "project_list", "project_context", "research_append", "research_log_append",
  "research_query", "extraction_append", "evaluation_append", "materialize_facts", "timeline_build",
  "tree_edit", "tree_correct", "tree_forget", "tree_query", "merge_tree_persons", "merge_warnings",
  "validate_research_schema", "sidecar_read", "locality_survey", "rank_search_matches",
  "show_project", "read_project_view", "project_exists",
] as const;

export type Rule = "agent" | "skill" | "vocabulary" | "dropped-tool" | "plugin-marker";

export interface Match {
  rule: Rule;
  /** The banned term as listed, which is what `KNOWN_HITS` names. */
  term: string;
  /** The text that matched. */
  text: string;
  /** Where it starts in the scanned text. */
  index: number;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A whole hyphenated token: not part of a longer word, identifier or hyphenated name. */
const token = (name: string): RegExp => new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(name)}(?![A-Za-z0-9_-])`, "gi");

/** `@plugin:x`, `plugin:x`, `genealogy-research:x`, a standalone `/x`, "x agent" or "x skill". Never the bare
 *  word, and never a `/x` inside a URL path. */
const referenceForms = (word: string): RegExp[] => [
  new RegExp(`(?:@plugin:|plugin:|genealogy-research:)${escapeRe(word)}(?![A-Za-z0-9_-])`, "gi"),
  new RegExp(`(?<![\\w:/.-])/${escapeRe(word)}(?![\\w/-]|\\.\\w)`, "gi"),
  new RegExp(`\\b${escapeRe(word)} (?:agent|skill)s?\\b`, "gi"),
];

interface Pattern {
  rule: Rule;
  term: string;
  re: RegExp;
  /** Counts in any string literal, a no-space one included: a file name or a hyphenated agent or skill name
   *  spliced into a message cannot hide in a constant. The rest count only in prose: a schema string, or a
   *  literal with a space in it, so a field name used as a key does not. */
  anywhere: boolean;
}

const PATTERNS: Pattern[] = [
  ...HYPHENATED_AGENT_NAMES.map((n): Pattern => ({ rule: "agent", term: n, re: token(n), anywhere: true })),
  ...PLAIN_WORD_AGENT_NAMES.flatMap((n) =>
    referenceForms(n).map((re): Pattern => ({ rule: "agent", term: n, re, anywhere: false })),
  ),
  ...HYPHENATED_SKILL_NAMES.map((n): Pattern => ({ rule: "skill", term: n, re: token(n), anywhere: true })),
  ...PLAIN_WORD_SKILL_NAMES.flatMap((n) =>
    referenceForms(n).map((re): Pattern => ({ rule: "skill", term: n, re, anywhere: false })),
  ),
  // The project's own words. A word boundary in front, so "Catalog entry" and "the subject's name" pass; an
  // identifier built on a term (planItemId, assertionId, stagedResultsRef) is the term too.
  { rule: "vocabulary", term: "assertion", re: /\bassertion\w*/gi, anywhere: false },
  { rule: "vocabulary", term: "plan item", re: /\bplan[ _-]items?\b/gi, anywhere: false },
  { rule: "vocabulary", term: "plan item", re: /\bplan_item/g, anywhere: false },
  { rule: "vocabulary", term: "plan item", re: /\bplanItem/g, anywhere: false },
  { rule: "vocabulary", term: "log entry", re: /\blog[ _-]?entr(?:y|ies)/gi, anywhere: false },
  { rule: "vocabulary", term: "resultsRef", re: /resultsRef/gi, anywhere: false },
  { rule: "vocabulary", term: "subjectId", re: /subjectIds?/gi, anywhere: false },
  { rule: "vocabulary", term: "question id", re: /\bquestion[ _-]ids?\b/gi, anywhere: false },
  { rule: "vocabulary", term: "question id", re: /\bquestion_ids?/g, anywhere: false },
  { rule: "vocabulary", term: "question id", re: /\bquestionIds?/g, anywhere: false },
  { rule: "vocabulary", term: "q_NNN", re: /\bq_\d{3}\b/g, anywhere: false },
  { rule: "vocabulary", term: "research.json", re: /\bresearch\.json\b/gi, anywhere: true },
  { rule: "vocabulary", term: "tree.gedcomx.json", re: /\btree\.gedcomx\.json\b/gi, anywhere: true },
  { rule: "vocabulary", term: "projectPath", re: /projectPath/g, anywhere: false },
  ...DROPPED_TOOLS.map(
    (n): Pattern => ({
      rule: "dropped-tool",
      term: n,
      re: new RegExp(`(?<![A-Za-z0-9_])${escapeRe(n)}(?![A-Za-z0-9_])`, "g"),
      anywhere: false,
    }),
  ),
  // An agent spawn, and the phrase the main-thread note used for the plugin's agents.
  { rule: "plugin-marker", term: "@plugin", re: /@plugin\b/gi, anywhere: false },
  { rule: "plugin-marker", term: "subagent", re: /\bsubagents?\b/gi, anywhere: false },
  { rule: "plugin-marker", term: "plugin agent", re: /\bplugin agents?\b/gi, anywhere: false },
];

/** Every banned term in `text`, in the order they appear. `prose` is whether the text is prose (a schema string,
 *  or a literal with a space in it); a no-space literal is checked against the `anywhere` terms only. */
export function bannedMatches(text: string, prose = true): Match[] {
  const found = new Map<string, Match>();
  for (const p of PATTERNS) {
    if (!prose && !p.anywhere) continue;
    for (const m of text.matchAll(p.re)) {
      // Two patterns for one term can read the same spot: keep the longer match.
      const key = `${p.term}\u0000${m.index ?? 0}`;
      const have = found.get(key);
      if (!have || m[0].length > have.text.length) found.set(key, { rule: p.rule, term: p.term, text: m[0], index: m.index ?? 0 });
    }
  }
  return [...found.values()].sort((a, b) => a.index - b.index || a.term.localeCompare(b.term));
}

/** The text around a match, for a failure message. */
export function excerpt(text: string, index: number, length: number): string {
  const from = Math.max(0, index - 40);
  const to = Math.min(text.length, index + length + 40);
  return `${from > 0 ? "…" : ""}${text.slice(from, to).replace(/\s+/g, " ")}${to < text.length ? "…" : ""}`;
}

// ─── What was found, and the verdict ────────────────────────────────────────

export interface Hit {
  /** `src/…` relative to the mcp-server package, or `schema:<tool>`. */
  where: string;
  /** A source hit: the 1-based line. */
  line?: number;
  /** A schema hit: where in the schema, e.g. `inputSchema.properties.q.description`. */
  path?: string;
  rule: Rule;
  term: string;
  text: string;
  context: string;
}

/** A banned hit still allowed, because another card owns the text. */
export interface Known {
  owner: "#4960" | "#4961" | "#4995";
  where: string;
  term: string;
}

const spot = (h: Hit): string => (h.line !== undefined ? `${h.where}:${h.line}` : `${h.where} ${h.path ?? ""}`.trim());

/** Failures: each hit `known` does not list, then each listed entry that matches nothing. */
export function judge(hits: readonly Hit[], known: readonly Known[]): string[] {
  const listed = (h: Hit): boolean => known.some((k) => k.where === h.where && k.term === h.term);
  const failures = hits
    .filter((h) => !listed(h))
    .map((h) => `${spot(h)}: ${h.rule} term "${h.term}" matched "${h.text}" in: ${h.context}`);
  for (const k of known) {
    if (!hits.some((h) => h.where === k.where && h.term === k.term)) {
      failures.push(
        `KNOWN_HITS entry { owner: "${k.owner}", where: "${k.where}", term: "${k.term}" } matches nothing now: delete it`,
      );
    }
  }
  return failures;
}

// ─── A built tool schema ────────────────────────────────────────────────────

export interface SchemaLike {
  name: string;
  description: string;
  inputSchema: unknown;
}

/** What the lint leaves out of a schema because #4960 deletes it. Empty once #4960 has landed. */
export interface SchemaSkips {
  /** Text the description opens with that is not scanned. */
  descriptionPrefix?: string;
  /** Skip the `projectPath` property `tool-schemas.ts` injects, and its `required` entry. */
  injectedProjectPath?: { description: string };
}

/** The name, the description, and every string and property name inside `inputSchema`: all of it reaches the model. */
export function scanSchema(schema: SchemaLike, skips: SchemaSkips = {}): Hit[] {
  const hits: Hit[] = [];
  const where = `schema:${schema.name}`;
  const check = (text: string, path: string): void => {
    for (const m of bannedMatches(text, true)) {
      hits.push({ where, path, rule: m.rule, term: m.term, text: m.text, context: excerpt(text, m.index, m.text.length) });
    }
  };
  check(schema.name, "name");
  const prefix = skips.descriptionPrefix;
  check(
    prefix && schema.description.startsWith(prefix) ? schema.description.slice(prefix.length) : schema.description,
    "description",
  );

  const input = schema.inputSchema as { properties?: Record<string, { description?: unknown }>; required?: unknown } | null;
  const injected =
    skips.injectedProjectPath !== undefined &&
    input?.properties?.projectPath?.description === skips.injectedProjectPath.description;
  const walk = (value: unknown, path: string): void => {
    if (typeof value === "string") {
      if (injected && path.startsWith("inputSchema.required[") && value === "projectPath") return;
      check(value, path);
    } else if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`));
    else if (value !== null && typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (injected && path === "inputSchema.properties" && k === "projectPath") continue;
        check(k, `${path}.${k}<name>`);
        walk(v, `${path}.${k}`);
      }
    }
  };
  walk(input, "inputSchema");
  return hits;
}

// ─── The string literals of a source file ───────────────────────────────────

export interface Literal {
  /** The text, a `${…}` standing for each substitution and the operands of a `+` chain joined. */
  text: string;
  /** 1-based line where each piece of the (joined) literal starts, with the offset it starts at. */
  pieces: Array<{ line: number; offset: number }>;
  /** Has a space in it, so it is prose and not a key or a constant. */
  prose: boolean;
}

/**
 * The string and template literals of a TypeScript source. Comments never reach the compiler API, so they are
 * not read; neither are import specifiers or literal types. The operands of a `+` chain are joined, so a phrase
 * wrapped across two literals is one string.
 */
export function literals(source: string, fileName = "file.ts"): Literal[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const out: Literal[] = [];
  const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const isStringy = (n: ts.Node): boolean =>
    ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n);
  const isPlus = (n: ts.Node): n is ts.BinaryExpression =>
    ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken;
  const render = (n: ts.Node): string => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
    if (ts.isTemplateExpression(n)) return n.head.text + n.templateSpans.map((s) => "${…}" + s.literal.text).join("");
    return "${…}";
  };
  const operands = (n: ts.Node, acc: ts.Node[] = []): ts.Node[] => {
    if (isPlus(n)) {
      operands(n.left, acc);
      operands(n.right, acc);
    } else if (ts.isParenthesizedExpression(n) && isPlus(n.expression)) operands(n.expression, acc);
    else acc.push(n);
    return acc;
  };
  const joined = new Set<ts.Node>();
  const mark = (x: ts.Node): void => {
    if (isPlus(x)) {
      joined.add(x);
      mark(x.left);
      mark(x.right);
    } else if (ts.isParenthesizedExpression(x) && isPlus(x.expression)) mark(x.expression);
  };
  const push = (parts: ts.Node[]): void => {
    let text = "";
    const pieces: Literal["pieces"] = [];
    for (const p of parts) {
      pieces.push({ line: lineOf(p), offset: text.length });
      text += render(p);
    }
    out.push({ text, pieces, prose: /\s/.test(text) });
  };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isTypeNode(n)) return;
    if (isPlus(n) && !joined.has(n)) {
      const parts = operands(n);
      if (parts.some(isStringy)) {
        mark(n);
        push(parts);
        for (const p of parts) {
          if (!isStringy(p)) visit(p);
          else if (ts.isTemplateExpression(p)) p.templateSpans.forEach((s) => visit(s.expression));
        }
        return;
      }
    }
    if (isStringy(n)) {
      push([n]);
      if (ts.isTemplateExpression(n)) n.templateSpans.forEach((s) => visit(s.expression));
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Every banned term in the string literals of one source file. `where` is how the hits name it. */
export function scanSource(source: string, where: string): Hit[] {
  const hits: Hit[] = [];
  for (const lit of literals(source, where)) {
    for (const m of bannedMatches(lit.text, lit.prose)) {
      let line = lit.pieces[0].line;
      for (const p of lit.pieces) if (p.offset <= m.index) line = p.line;
      hits.push({ where, line, rule: m.rule, term: m.term, text: m.text, context: excerpt(lit.text, m.index, m.text.length) });
    }
  }
  return hits;
}

// ─── Which source files can show text to a caller ───────────────────────────

/** The files reachable from `roots` by runtime imports, each as an absolute path. Type-only imports carry no text.
 *  `enter(from, to)` returns false to leave `to` out. */
export function walkImports(roots: readonly string[], enter: (from: string, to: string) => boolean): Set<string> {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const to of moduleFacts(file).valueImports) {
      if (!to.endsWith(".ts") || !existsSync(to) || seen.has(to)) continue;
      if (enter(file, to)) stack.push(to);
    }
  }
  return seen;
}

/** `file` relative to the mcp-server package (the directory above `src/`), `/`-separated: `src/tools/x.ts`. */
export const pkgRel = (pkgRoot: string, file: string): string => relative(pkgRoot, file).split(sep).join("/");

export const readSource = (file: string): string => readFileSync(file, "utf8");
