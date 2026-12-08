import { posix } from "node:path";
import { withoutComments } from "./src-files.js";

/** The two shipped entrypoints: `index.ts` (the `.mcpb`, stdio) and `http.ts` (the connector). */
export const ENTRYPOINTS = ["index.ts", "http.ts"] as const;

// `import … from "./x.js"`, `import type … from`, `export … from`, `export type … from`.
const FROM = /\b(?:import|export)\b[^;]*?\bfrom\s*["'](\.{1,2}\/[^"']+)["']/g;
// A bare side-effect import: `import "./x.js"`.
const BARE = /\bimport\s*["'](\.{1,2}\/[^"']+)["']/g;
// `import("./x.js")`, as a dynamic import or in a type position.
const CALL = /\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g;

/** The relative specifiers one file imports, comments stripped. */
export function relativeSpecifiers(source: string): string[] {
  const code = withoutComments(source);
  const out: string[] = [];
  for (const re of [FROM, BARE, CALL]) {
    for (const m of code.matchAll(re)) out.push(m[1]);
  }
  return out;
}

/** A specifier as written (`../utils/x.js`) to the key of the file it names, or null. */
function resolve(from: string, spec: string, files: ReadonlySet<string>): string | null {
  const base = posix.normalize(posix.join(posix.dirname(from), spec)).replace(/\.js$/, "");
  for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
    if (files.has(candidate)) return candidate;
  }
  return null;
}

/**
 * The files no entrypoint reaches by following relative imports. `sources`
 * maps a POSIX path under `src/` to its text; a file outside that map (a test,
 * a dev script) is not an importer, so code only a test uses is unreachable.
 */
export function unreachable(sources: Record<string, string>, entries: readonly string[] = ENTRYPOINTS): string[] {
  const files = new Set(Object.keys(sources));
  const seen = new Set<string>();
  const stack = entries.filter((e) => files.has(e));
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of relativeSpecifiers(sources[file])) {
      const target = resolve(file, spec, files);
      if (target && !seen.has(target)) stack.push(target);
    }
  }
  return [...files].filter((f) => !seen.has(f)).sort();
}
