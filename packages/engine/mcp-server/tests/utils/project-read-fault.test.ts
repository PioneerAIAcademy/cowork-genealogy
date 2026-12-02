import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// #4865 PR 2: `readProjectJson` tells a missing file (a refusal) from a store
// that failed or a corrupt file (a `ProjectReadFault`), and never copies the
// store's own text, which can carry a database host.
import {
  InvalidProjectJsonError,
  ProjectReadFault,
  readProjectJson,
} from "../../src/utils/project-io.js";
import {
  getProjectStore,
  NoBoundProjectError,
  setProjectStore,
  unboundProjectStore,
  type ProjectStore,
} from "../../src/store/project-store.js";
import { seedProject } from "../helpers/seed-project.js";
import { fileStoreOnly } from "../helpers/store-backend.js";

let root: string;
let projectPath: string;
let realStore: ProjectStore;
beforeAll(async () => {
  realStore = getProjectStore();
  root = await mkdtemp(join(tmpdir(), "project-read-fault-"));
  projectPath = join(root, "proj");
  await seedProject(realStore, projectPath, "Read");
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
afterEach(() => setProjectStore(realStore));

function failing(method: "classifyProject" | "readText", err: unknown): ProjectStore {
  return new Proxy(realStore, {
    get(target, prop, receiver) {
      if (prop === method) return () => Promise.reject(err);
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

const pgAuth = Object.assign(new Error('password authentication failed for user "dml" at db.internal:5432'), {
  code: "28P01",
});

describe("readProjectJson: refusal or fault (#4865)", () => {
  it("a missing file is 'not found', not a fault", async () => {
    const half = join(root, "half");
    await seedProject(realStore, half, "Half");
    await rm(join(half, "tree.gedcomx.json"));
    const err = await readProjectJson(half, "tree.gedcomx.json").catch((e: unknown) => e);
    expect((err as Error).message).toBe("tree.gedcomx.json not found in projectPath");
    expect(err).not.toBeInstanceOf(ProjectReadFault);
  });

  it("a store read failure is a ProjectReadFault that keeps the code and drops the store's text", async () => {
    setProjectStore(failing("readText", pgAuth));
    const err = await readProjectJson(projectPath, "research.json").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectReadFault);
    expect((err as ProjectReadFault).code).toBe("28P01");
    expect((err as Error).message).toBe("research.json could not be read from the project store (28P01).");
    expect((err as Error).message).not.toMatch(/db\.internal/);
    expect((err as Error).cause).toBe(pgAuth);
  });

  it("a store read failure with no code says so", async () => {
    setProjectStore(failing("readText", new Error("Connection terminated unexpectedly")));
    const err = await readProjectJson(projectPath, "research.json").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectReadFault);
    expect((err as Error).message).toBe("research.json could not be read from the project store (unknown error).");
  });

  it("a store that fails while classifying is a ProjectReadFault", async () => {
    setProjectStore(failing("classifyProject", pgAuth));
    const err = await readProjectJson(projectPath, "research.json").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectReadFault);
    expect((err as Error).message).not.toMatch(/db\.internal/);
  });

  it("an unbound store (a connector call naming no project) is passed through as a refusal", async () => {
    setProjectStore(unboundProjectStore("This call named no project."));
    const err = await readProjectJson(projectPath, "research.json").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoBoundProjectError);
    expect(err).not.toBeInstanceOf(ProjectReadFault);
    expect((err as Error).message).toBe("This call named no project.");
  });

  it("invalid JSON is an InvalidProjectJsonError, and so a ProjectReadFault", async () => {
    fileStoreOnly("a document that is not JSON: Postgres jsonb cannot hold one");
    const bad = join(root, "bad");
    await seedProject(getProjectStore(), bad, "Bad");
    await rm(join(bad, "research.json"));
    await writeFile(join(bad, "research.json"), "{ not json", "utf-8");
    const err = await readProjectJson(bad, "research.json").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidProjectJsonError);
    expect(err).toBeInstanceOf(ProjectReadFault);
    expect((err as Error).message).toBe("research.json is not valid JSON");
  });
});
