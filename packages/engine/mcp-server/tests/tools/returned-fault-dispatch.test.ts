import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// #4865 PR 2: a fault a tool RETURNS as `{ ok: false }` (a FamilySearch 5xx, a
// failed project store) reaches a connector caller with `isError` and no
// `refused` note; a refusal keeps the note. Driven through `createServer`.
const upstream = vi.hoisted(() => ({ respond: (_url: string): Response | Promise<Response> => new Response("{}", { status: 503 }) }));

vi.mock("../../src/utils/http.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/http.js")>();
  const fake = async (url: string | URL): Promise<Response> => await upstream.respond(String(url));
  return { ...actual, fetchWithRetry: fake, fetchWithTimeout: fake };
});

import { LOCAL, connectorPrincipal } from "../../src/auth/principal.js";
import { CONNECTOR_REFUSAL_NOTE } from "../../src/tool-result.js";
import { connectedClient } from "../helpers/list-tools.js";
import {
  getProjectStore,
  setProjectStore,
  unboundProjectStore,
  type ProjectStore,
} from "../../src/store/project-store.js";
import { seedProject } from "../helpers/seed-project.js";

let root: string;
let projectPath: string;
let realStore: ProjectStore;
beforeAll(async () => {
  realStore = getProjectStore();
  root = await mkdtemp(join(tmpdir(), "returned-fault-"));
  projectPath = join(root, "proj");
  await seedProject(realStore, projectPath, "Fault");
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
afterEach(() => {
  setProjectStore(realStore);
  upstream.respond = () => new Response("{}", { status: 503 });
});

const connector = connectorPrincipal({ accessToken: "fs-token", userId: "u_fault" });

/** A database error that carries the host, as pg's do. */
const pgDown = Object.assign(new Error('connect ECONNREFUSED db.internal:5432'), { code: "ECONNREFUSED" });

/** The real store with one method made to reject. */
function failing(method: "classifyProject" | "readText", err: unknown): ProjectStore {
  return new Proxy(realStore, {
    get(target, prop, receiver) {
      if (prop === method) return () => Promise.reject(err);
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

async function call(principal: typeof LOCAL, name: string, args: Record<string, unknown>) {
  const client = await connectedClient("returned-fault-test", principal);
  try {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0].text;
    return { isError: result.isError ?? false, text, body: JSON.parse(text) };
  } finally {
    await client.close();
  }
}

describe("a project store that fails (#4865)", () => {
  it.each([
    ["with a code", pgDown],
    ["with no code", new Error("timeout exceeded when trying to connect")],
  ])("classifying the project (%s): a store tool is a fault, not 'no project', and leaks no host", async (_l, err) => {
    setProjectStore(failing("classifyProject", err));
    // source_screen is the one tool left that takes a project (#4961 took
    // person_warnings'); the gate classifies its projectPath before it runs.
    const { isError, text, body } = await call(connector, "source_screen", { projectPath, personId: "I1" });
    expect(isError).toBe(true);
    expect(body.refused).toBeUndefined();
    expect(text).not.toMatch(/No project/);
    expect(text).not.toMatch(/db\.internal/);
  });

  it.each(["source_screen"])(
    "reading a file: %s returns ok:false that a connector keeps as an error",
    async (name) => {
      setProjectStore(failing("readText", pgDown));
      const args: Record<string, unknown> = { projectPath, personId: "I1" };
      const { isError, text, body } = await call(connector, name, args);
      expect(isError).toBe(true);
      expect(body.refused).toBeUndefined();
      expect(body.ok).toBe(false);
      expect(text).toMatch(/could not be read from the project store \(ECONNREFUSED\)/);
      expect(text).not.toMatch(/db\.internal/);
    },
  );

  it.each(["source_screen"])(
    "a missing project file is still a refusal on the connector: %s",
    async (name) => {
      const half = join(root, `half-${name}`);
      await seedProject(realStore, half, "Half");
      await rm(join(half, "tree.gedcomx.json"));
      const args: Record<string, unknown> = { projectPath: half, personId: "I1" };
      const { isError, body } = await call(connector, name, args);
      expect(isError).toBe(false);
      expect(body.refused).toBe(CONNECTOR_REFUSAL_NOTE);
      expect(body.errors.join(" ")).toMatch(/tree\.gedcomx\.json not found in projectPath/);
    },
  );

  it("an unbound store (a connector call naming no project the store serves) stays a refusal", async () => {
    setProjectStore(unboundProjectStore("This call named no project."));
    const screened = await call(connector, "source_screen", { projectPath, personId: "I1" });
    expect(screened.isError).toBe(false);
    expect(screened.body.refused).toBe(CONNECTOR_REFUSAL_NOTE);
  });
});
