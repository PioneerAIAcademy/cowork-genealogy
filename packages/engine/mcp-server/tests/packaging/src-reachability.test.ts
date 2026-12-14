import { describe, expect, it } from "vitest";
import { srcFiles } from "./src-files.js";
import { ENTRYPOINTS, relativeSpecifiers, unreachable } from "./src-reachability.js";

// Every file under src/ is reached from a shipped entrypoint by relative imports.
// Code nothing imports is indistinguishable from live code to a reader, so it
// fails here, by name, and goes — or gets imported — rather than accumulating.

// Unreachable files another open issue deletes, with that issue. An entry fails
// once its file is gone or reachable, so it is removed with the file.
const DELETED_BY: Record<string, string> = {};

// Unreachable files another open issue wires up, with that issue. An entry fails
// once its file is reachable, so that issue removes it when it imports the file.
const WIRED_BY: Record<string, string> = {
  "tools/user-tree-save.ts":
    "issue #5176 advertises user_tree_save with user_tree_copy and user_tree_merge (user-tree-tools-spec.md, rule 4); until then the tests and dev/try-user-tree.ts call it directly",
  "tools/user-tree-note.ts":
    "issue #5176 advertises user_tree_note with user_tree_save, which turns on the server's instructions and the note reminders (user-tree-tools-spec.md, \"Keeping research notes\"); until then the tests and dev/try-user-tree.ts call it directly",
};
const EXEMPT = { ...DELETED_BY, ...WIRED_BY };

describe("every src file is reachable from an entrypoint", () => {
  const sources = Object.fromEntries(srcFiles().map(({ rel, source }) => [rel, source]));

  it("src/index.ts and src/http.ts reach every .ts file under src/", () => {
    for (const entry of ENTRYPOINTS) expect(Object.keys(sources)).toContain(entry);
    const dead = unreachable(sources).filter((f) => !(f in EXEMPT));
    expect(dead, `unreachable from ${ENTRYPOINTS.join(" and ")}:\n  src/${dead.join("\n  src/")}`).toEqual([]);
  });

  it("every DELETED_BY and WIRED_BY entry is still a file under src/ that nothing reaches", () => {
    const dead = new Set(unreachable(sources));
    const stale = Object.keys(EXEMPT).filter((f) => !dead.has(f));
    expect(stale, `drop these from DELETED_BY or WIRED_BY: ${stale.join(", ")}`).toEqual([]);
  });
});

describe("the walker (prove it fails, and that it accepts what is live)", () => {
  it("reports a file nothing imports", () => {
    const sources = {
      "index.ts": 'import { a } from "./a.js";',
      "http.ts": "",
      "a.ts": "export const a = 1;",
      "orphan.ts": "export const orphan = 1;",
    };
    expect(unreachable(sources)).toEqual(["orphan.ts"]);
  });

  it("reports a file only a test imports (tests are not entrypoints)", () => {
    const sources = {
      "index.ts": "",
      "http.ts": "",
      "utils/only-tested.ts": "export const x = 1;",
    };
    // A test file lives outside src/, so it is never a key in this map.
    expect(unreachable(sources)).toEqual(["utils/only-tested.ts"]);
  });

  it("accepts a file whose only importer uses a dynamic import()", () => {
    const sources = {
      "index.ts": 'export async function load() { return import("./lazy.js"); }',
      "http.ts": "",
      "lazy.ts": "export const lazy = 1;",
    };
    expect(unreachable(sources)).toEqual([]);
  });

  it("follows type-only edges: import type, export … from, and import() in a type position", () => {
    const sources = {
      "index.ts": 'import type { A } from "./types/a.js";\nexport { b } from "./b.js";',
      "http.ts": 'export interface X { n?: import("./types/c.js").C[] }',
      "types/a.ts": "export interface A {}",
      "b.ts": "export const b = 1;",
      "types/c.ts": "export interface C {}",
    };
    expect(unreachable(sources)).toEqual([]);
  });

  it("resolves ../ specifiers and a directory's index.ts", () => {
    const sources = {
      "index.ts": 'import "./tools/t.js";',
      "http.ts": "",
      "tools/t.ts": 'import { s } from "../store/index.js";',
      "store/index.ts": "export const s = 1;",
    };
    expect(unreachable(sources)).toEqual([]);
  });

  it("does not count an import written inside a comment", () => {
    const sources = {
      "index.ts": '// import { a } from "./a.js";\n/* export * from "./b.js"; */',
      "http.ts": "",
      "a.ts": "",
      "b.ts": "",
    };
    expect(unreachable(sources)).toEqual(["a.ts", "b.ts"]);
  });

  it("is not misled by import-shaped or comment-shaped text in strings and regex literals", () => {
    const sources = {
      "index.ts": [
        'const glob = "src/**/*.ts"; const url = "https://example.org/*";',
        "const re = /\\/\\*/;",
        'import { a } from "./a.js";',
        'const doc = \'import { old } from "./old.js"\';',
      ].join("\n"),
      "http.ts": "",
      "a.ts": "",
      "old.ts": "",
    };
    expect(unreachable(sources)).toEqual(["old.ts"]);
  });

  it("reads a multi-line import as one edge", () => {
    expect(relativeSpecifiers('import {\n  a,\n  type B,\n} from "./a.js";')).toEqual(["./a.js"]);
  });
});
