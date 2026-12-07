import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import ts from "typescript";

/**
 * What one source module imports, read from its TypeScript syntax tree. Used by
 * `tests/packaging/tool-text.test.ts` and `tests/helpers/tool-text-scan.ts` to find which modules
 * can show text to a caller.
 */

/** Every `.ts` file under `dir`, recursively. */
export function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );
}

export interface ModuleFacts {
  /** Resolved relative modules this one imports a VALUE from (type-only imports excluded). */
  valueImports: string[];
}

/**
 * What one source module imports, read from its TypeScript syntax tree — so comments and
 * strings never count, a type-only import is not an edge, and a side-effect import, a dynamic
 * `import()` and an `export … from` are.
 */
export function moduleFacts(file: string): ModuleFacts {
  const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const valueImports: string[] = [];
  const edge = (spec: ts.Expression | undefined) => {
    if (spec && ts.isStringLiteralLike(spec) && spec.text.startsWith(".")) {
      valueImports.push(join(dirname(file), spec.text.replace(/\.js$/, ".ts")));
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const typeOnly =
        clause !== undefined &&
        (clause.isTypeOnly ||
          (clause.name === undefined &&
            named !== undefined &&
            ts.isNamedImports(named) &&
            named.elements.length > 0 &&
            named.elements.every((e) => e.isTypeOnly)));
      if (!typeOnly) edge(node.moduleSpecifier);
      return;
    }
    if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause;
      const typeOnly =
        node.isTypeOnly ||
        (clause !== undefined &&
          ts.isNamedExports(clause) &&
          clause.elements.length > 0 &&
          clause.elements.every((e) => e.isTypeOnly));
      if (!typeOnly) edge(node.moduleSpecifier);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) edge(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { valueImports };
}
