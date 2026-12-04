/**
 * The project gate (`utils/project-gate.ts`, called by `server.ts` before any
 * tool arm): a call that names a project must name one that exists, and a call
 * with no projectPath runs. Driven through `createServer` so the gate is what
 * answers, not a tool's own fallback. The connector and worker arms, on
 * Postgres, are in tests/http/http-server-pg.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({ getValidToken: vi.fn().mockResolvedValue("test-token") }));
vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return {
    ...actual,
    resolveStandardPlace: vi.fn().mockResolvedValue(null),
    repIdToStandardPlace: vi.fn().mockResolvedValue(null),
    repIdToStandardPlaceAt: vi.fn().mockResolvedValue(null),
  };
});
vi.mock("../../src/utils/place-api.js");

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { connectedClient } from "../helpers/list-tools.js";
import { fileStoreOnly } from "../helpers/store-backend.js";
import { LOCAL } from "../../src/auth/principal.js";
import { runWithProjectStore, unboundProjectStore, type ProjectStore } from "../../src/store/project-store.js";
import {
  missingProjectDirMessage,
  NO_PROJECT_REFUSAL,
  notAProjectRefusal,
  START_PROJECT_RULE,
} from "../../src/utils/project-io.js";

const here = dirname(fileURLToPath(import.meta.url));
const RECORD = JSON.parse(readFileSync(join(here, "../fixtures/record-read/6J8F-6678.recapi.json"), "utf-8"));
const RECORD_ID = "ark:/61903/1:1:6J8F-6678";

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const r = rel ? `${rel}/${n}` : n;
      if (statSync(p).isDirectory()) walk(p, r);
      else out.push(r);
    }
  };
  walk(dir, "");
  return out.sort();
}

async function call(name: string, args: Record<string, unknown>) {
  const client = await connectedClient("project-gate-test", LOCAL);
  try {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
    return { isError: result.isError === true, text, body: JSON.parse(text) as Record<string, any> };
  } finally {
    await client.close();
  }
}

const read = () => call("record_read", { recordId: RECORD_ID });
// source_screen is the one tool left whose projectPath names a project (#4961
// took the others'), so it is what reaches the gate.
const screen = (projectPath: unknown) => call("source_screen", { personId: "I1", projectPath });

let dirs: string[] = [];
const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

beforeEach(() => {
  fileStoreOnly("asserts folder states — a plain folder, a missing one — that only the file store has");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: new Headers(),
      json: async () => RECORD,
      text: async () => JSON.stringify(RECORD),
    })),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("the project gate", () => {
  it("runs a call that names no projectPath, and writes nothing", async () => {
    const r = await read();
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("6J8F-6678");
    expect(r.body.staged).toBeUndefined();
  });

  it("runs a call that names a real project: the tool answers, not the gate", async () => {
    const project = tempDir("gate-project-");
    writeFileSync(join(project, "research.json"), "{}");
    writeFileSync(join(project, "tree.gedcomx.json"), JSON.stringify({ persons: [], relationships: [], sources: [] }));
    const r = await screen(project);
    expect(r.body, r.text).toEqual({ ok: false, errors: ["Person 'I1' not found."] });
  });

  it("refuses a folder that holds no project, and writes nothing into it", async () => {
    const plain = tempDir("gate-plain-");
    const r = await screen(plain);
    expect(r.isError).toBe(true);
    expect(r.body).toEqual({ error: notAProjectRefusal(plain) });
    expect(filesUnder(plain)).toEqual([]);
  });

  it("refuses a folder that does not exist, with the does-not-exist words", async () => {
    const missing = join(tmpdir(), `gate-missing-${randomBytes(4).toString("hex")}`);
    const r = await screen(missing);
    expect(r.isError).toBe(true);
    expect(r.body).toEqual({ error: missingProjectDirMessage(missing) });
    expect(existsSync(missing)).toBe(false);
  });

  it.each([[""], ["   "], [7]])("refuses a projectPath of %j", async (projectPath) => {
    const r = await screen(projectPath);
    expect(r.isError).toBe(true);
    expect(r.body).toEqual({ error: notAProjectRefusal(projectPath) });
  });

  it("refuses a named project when no project is bound", async () => {
    const r = await runWithProjectStore(unboundProjectStore("no project bound"), () => screen("/proj_0123456789abcdef"));
    expect(r.isError).toBe(true);
    expect(r.body).toEqual({ error: notAProjectRefusal("/proj_0123456789abcdef") });
  });

  it("answers a store that fails while classifying as a fault, not as no project", async () => {
    const failing = {
      classifyProject: async () => {
        throw Object.assign(new Error("disk on fire"), { code: "EIO" });
      },
    } as unknown as ProjectStore;
    const r = await runWithProjectStore(failing, () => screen("/anywhere"));
    expect(r.isError).toBe(true);
    expect(r.body.error).toBe("the project could not be read from the project store (EIO).");
  });

  it("refuses a projectPath to a tool that takes none before the gate classifies it (#4961)", async () => {
    const plain = tempDir("gate-tree-gaps-");
    const classified: string[] = [];
    const store = {
      classifyProject: async (p: string) => {
        classified.push(p);
        return "not_project";
      },
    } as unknown as ProjectStore;
    const r = await runWithProjectStore(store, () => call("tree_gaps", { projectPath: plain, personId: "LZJW-C31" }));
    expect(r.isError).toBe(true);
    expect(r.body.error).toMatch(/^tree_gaps has no parameter `projectPath`/);
    expect(classified).toEqual([]);
    expect(filesUnder(plain)).toEqual([]);
  });

  it("never names a tool this server does not advertise, nor a skill", async () => {
    const { allToolSchemas } = await import("../../src/tool-schemas.js");
    const { NOT_YOUR_PROJECT_MESSAGE } = await import("../../src/http-server.js");
    const advertised = new Set(allToolSchemas.map((t) => t.name));
    const words = [
      notAProjectRefusal("/x"),
      missingProjectDirMessage("/x"),
      START_PROJECT_RULE,
      NO_PROJECT_REFUSAL,
      NOT_YOUR_PROJECT_MESSAGE,
    ].join(" ");
    const named = words.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
    for (const name of named) expect(advertised.has(name), name).toBe(true);
    expect(words).not.toMatch(/init-project/);
  });
});
