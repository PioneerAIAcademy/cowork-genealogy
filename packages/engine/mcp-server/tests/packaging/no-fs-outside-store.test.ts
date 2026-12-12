import { describe, it, expect } from "vitest";
import { srcFiles, srcSource, withoutComments } from "./src-files.js";

// The server keeps no project state: no tool reads or writes a project folder,
// on the desktop or on the connector (#4961, #5164). So the fs import is banned
// everywhere but auth (per-user files under ~/.familysearch-mcp, which are not
// project state), the bundled-data reader, and the build-stamp reader
// (build/build-info.json is compiler output written by `npm run build` — the
// same class as the bundled data). A tool that starts writing files again has
// to import fs, and this fails.

const EXEMPT = new Set([
  "auth/config.ts",
  "auth/tokenManager.ts",
  "utils/bundled-data.ts",
  "utils/build-info.ts",
]);

// Any way a module can bind the fs module: a static import with or without a
// binding list (reflowed across lines or not), a bare side-effect import,
// `require()`, and a dynamic `import()`; the `node:` prefix and the `/promises`
// subpath included. The quote must sit directly against `fs`, so a relative
// module that merely starts with "fs" (`./fs-image-fetch.js`) never matches.
const FS_MODULE = String.raw`["'](?:node:)?fs(?:/promises)?["']`;
const FS_REFERENCE = new RegExp(
  [
    String.raw`\bfrom\s*${FS_MODULE}`,
    String.raw`\bimport\s*${FS_MODULE}`,
    String.raw`\brequire\s*\(\s*${FS_MODULE}\s*\)`,
    String.raw`\bimport\s*\(\s*${FS_MODULE}\s*\)`,
  ].join("|"),
);

function referencesFs(source: string): boolean {
  return FS_REFERENCE.test(withoutComments(source));
}

describe("no fs import outside auth and the bundled-file readers", () => {
  it("flags every way a module can bind fs", () => {
    const offenders = [
      `import { readFile } from "fs/promises";`,
      `import {\n  readFile,\n  writeFile,\n} from "node:fs/promises";`,
      `import * as fs from 'node:fs';`,
      `import fs from "fs";`,
      `import "fs";`,
      `const fs = require("fs");`,
      `const fsp = require('node:fs/promises');`,
      `const { readFile } = await import("node:fs/promises");`,
    ];
    for (const source of offenders) {
      expect(referencesFs(source), source).toBe(true);
    }
  });

  it("accepts legitimate imports, including reflowed ones and modules whose name starts with fs", () => {
    const fine = [
      `import { join } from "path";`,
      `import {\n  join,\n  resolve,\n} from "node:path";`,
      `import { fsFetch } from "./fs-fetch.js";`,
      `import { fetchFsImageBytes } from "../utils/fs-image-fetch.js";`,
      `import { AsyncLocalStorage } from "node:async_hooks";`,
      `// a comment may say import "fs" without importing it`,
      `/* import { readFile } from "fs/promises"; — commented out */`,
      `const label = "fs";`,
    ];
    for (const source of fine) {
      expect(referencesFs(source), source).toBe(false);
    }
  });

  it("only auth, the bundled-data reader and the build-stamp reader import fs", () => {
    const offenders = srcFiles()
      .filter(({ rel }) => !EXEMPT.has(rel))
      .filter(({ source }) => referencesFs(source))
      .map(({ rel }) => rel);
    expect(
      offenders,
      `fs imported outside auth and the bundled-file readers — the server keeps ` +
        `no project state, so no tool reads or writes a file:\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  it("every exemption is still needed", () => {
    // An exemption for a file that no longer imports fs is a hole nothing
    // tests. Fail so the list shrinks when the port reaches it.
    const stale = [...EXEMPT].filter((rel) => !referencesFs(srcSource(rel)));
    expect(stale, `exempt files that no longer import fs: ${stale.join(", ")}`).toEqual([]);
  });
});
