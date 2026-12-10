import { posix } from "node:path";
import ts from "typescript";

/** The two shipped entrypoints: `index.ts` (the `.mcpb`, stdio) and `http.ts` (the connector). */
export const ENTRYPOINTS = ["index.ts", "http.ts"] as const;

/**
 * The relative specifiers one file imports: `import`, `import type`, `export … from`,
 * a bare `import "./x.js"`, and `import("./x.js")` as a call or in a type position.
 * TypeScript's own scanner reads them, so an import-shaped comment, string or regex
 * literal is never an edge, and none of them hides a real import that follows it.
 */
export function relativeSpecifiers(source: string): string[] {
  return ts
    .preProcessFile(source, true, true)
    .importedFiles.map((f) => f.fileName)
    .filter((spec) => spec.startsWith("./") || spec.startsWith("../"));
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
