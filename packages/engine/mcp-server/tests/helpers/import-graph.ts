import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import ts from "typescript";

/**
 * What one source module imports and writes, read from its TypeScript syntax tree. Shared by
 * `tests/packaging/ownership-manifest.test.ts` (which modules reach a project-document write) and
 * `tests/packaging/tool-text.test.ts` (which modules can show text to a caller).
 */

/** Every `.ts` file under `dir`, recursively. */
export function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );
}

/** The two `project-io.ts` functions every project-document write goes through. */
export const DOCUMENT_WRITERS = new Set(["atomicWriteJson", "atomicWriteBoth"]);

/**
 * `ProjectStore` write methods. Documents must be written through
 * `project-io.ts`; one of these called anywhere else is a write path the
 * document-writer scan does not see.
 */
export const STORE_WRITE_METHODS = new Set(["writeJson", "writeJsonBoth", "writeBytes", "appendText", "remove"]);

export interface ModuleFacts {
  /** Resolved relative modules this one imports a VALUE from (type-only imports excluded). */
  valueImports: string[];
  /** References `atomicWriteJson` / `atomicWriteBoth`, under any local alias. */
  usesDocumentWriter: boolean;
  /** Calls, destructures, or bracket-accesses a `ProjectStore` write method. */
  usesStoreWrite: boolean;
}

/**
 * What one source module imports and writes, read from its TypeScript syntax
 * tree — so comments and strings never count, a type-only import is not an
 * edge, and a side-effect import is.
 */
export function moduleFacts(file: string): ModuleFacts {
  const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const valueImports: string[] = [];
  const writerNames = new Set(DOCUMENT_WRITERS);
  let usesDocumentWriter = false;
  let usesStoreWrite = false;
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
      if (named && ts.isNamedImports(named)) {
        for (const e of named.elements) {
          if (DOCUMENT_WRITERS.has((e.propertyName ?? e.name).text)) writerNames.add(e.name.text);
        }
      }
      return; // the import's own identifiers are not uses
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
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) edge(node.arguments[0]);
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && STORE_WRITE_METHODS.has(callee.name.text)) {
        // `turndown.remove(["head", …])` is a DOM-style remove, not a store write.
        const first = node.arguments[0];
        if (callee.name.text !== "remove" || (first !== undefined && !ts.isArrayLiteralExpression(first))) {
          usesStoreWrite = true;
        }
      }
      if (
        ts.isElementAccessExpression(callee) &&
        ts.isStringLiteralLike(callee.argumentExpression) &&
        STORE_WRITE_METHODS.has(callee.argumentExpression.text)
      ) {
        usesStoreWrite = true;
      }
    }
    if (ts.isBindingElement(node)) {
      const bound = node.propertyName ?? node.name;
      if (ts.isIdentifier(bound) && STORE_WRITE_METHODS.has(bound.text)) usesStoreWrite = true;
    }
    if (ts.isIdentifier(node) && writerNames.has(node.text)) usesDocumentWriter = true;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { valueImports, usesDocumentWriter, usesStoreWrite };
}
