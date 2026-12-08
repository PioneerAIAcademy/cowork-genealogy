import { describe, expect, it } from "vitest";
import { srcFiles } from "./src-files.js";
import { ENTRYPOINTS, relativeSpecifiers, unreachable } from "./src-reachability.js";

// Every file under src/ is reached from a shipped entrypoint by relative imports.
// Code nothing imports is indistinguishable from live code to a reader, so it
// fails here, by name, and goes — or gets imported — rather than accumulating.

describe("every src file is reachable from an entrypoint", () => {
  it("src/index.ts and src/http.ts reach every .ts file under src/", () => {
    const sources = Object.fromEntries(srcFiles().map(({ rel, source }) => [rel, source]));
    for (const entry of ENTRYPOINTS) expect(Object.keys(sources)).toContain(entry);
    const dead = unreachable(sources);
    expect(dead, `unreachable from ${ENTRYPOINTS.join(" and ")}:\n  src/${dead.join("\n  src/")}`).toEqual([]);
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

  it("reads a multi-line import as one edge", () => {
    expect(relativeSpecifiers('import {\n  a,\n  type B,\n} from "./a.js";')).toEqual(["./a.js"]);
  });
});
