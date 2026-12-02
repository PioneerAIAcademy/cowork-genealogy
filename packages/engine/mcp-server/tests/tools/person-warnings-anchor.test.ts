import { describe, it, expect, vi, beforeEach } from "vitest";
import { LOCAL } from "../../src/auth/principal.js";
import { runWithProjectStore, unboundProjectStore } from "../../src/store/project-store.js";

// person_warnings reads the person and their family from FamilySearch through
// person_read's own read (#4961), so the read is mocked here at that seam.
vi.mock("../../src/tools/person-read.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/person-read.js")>()),
  readPerson: vi.fn(),
}));

import { readPerson } from "../../src/tools/person-read.js";
import { personWarningsTool, personWarningsToolSchema } from "../../src/tools/person-warnings.js";

const readPersonMock = vi.mocked(readPerson);
const noPlaces = { placeCoords: async () => null };

function person(id: string, facts: object[] = []) {
  return { id, gender: "Male", names: [{ id: `N-${id}`, given: "Christian", surname: "Hole" }], facts };
}
const treeOf = (...persons: object[]) => ({ persons, relationships: [], sources: [] }) as never;
// A person with no facts and no relatives fires missingFactsAndRelatives under
// their own id, which shows which person was anchored.
const FIRES = "missingFactsAndRelatives";

describe("person_warnings reads from FamilySearch, holding no project state (#4961)", () => {
  beforeEach(() => readPersonMock.mockReset());

  it("reads through person_read's readPerson, with person_read's options", async () => {
    readPersonMock.mockResolvedValue({ result: treeOf(person("KD96-TV2")), resolvedId: "KD96-TV2" } as never);
    const r = await personWarningsTool({ personId: "KD96-TV2" }, LOCAL, noPlaces);
    expect(readPersonMock).toHaveBeenCalledWith(
      "KD96-TV2",
      { relativeSources: false, memoryText: false, subjectEdgeSourcesOnly: true },
      LOCAL,
    );
    if (!("warnings" in r)) throw new Error("expected warnings");
    expect(r.warnings.map((w) => [w.personId, w.issueType])).toEqual([["KD96-TV2", FIRES]]);
  });

  it("anchors a merged person on the id the read resolved to", async () => {
    readPersonMock.mockResolvedValue({ result: treeOf(person("NEW1-AAA")), resolvedId: "NEW1-AAA" } as never);
    const r = await personWarningsTool({ personId: "OLD1-AAA" }, LOCAL, noPlaces);
    if (!("warnings" in r)) throw new Error("expected warnings");
    expect(r.warnings.map((w) => w.personId)).toEqual(["NEW1-AAA"]);
  });

  it("surfaces a failed read", async () => {
    const failing = async (): Promise<never> => {
      throw new Error("FamilySearch tree API error: 503");
    };
    const err = await personWarningsTool({ personId: "KD96-TV2" }, LOCAL, { ...noPlaces, readPerson: failing }).catch(
      (e: unknown) => e,
    );
    expect((err as Error).message).toMatch(/503/);
  });

  it("a stale projectPath is ignored and the store is never called", async () => {
    readPersonMock.mockResolvedValue({
      result: treeOf(person("KD96-TV2", [{ id: "F1", type: "Birth", date: "1875", standard_date: "1875" }])),
      resolvedId: "KD96-TV2",
    } as never);
    const calls: string[] = [];
    const inner = unboundProjectStore("person_warnings must not touch the project store");
    const store = new Proxy(inner, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          calls.push(String(prop));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const r = await runWithProjectStore(store, () =>
      personWarningsTool({ personId: "KD96-TV2", ...({ projectPath: "/tmp/old-project" } as object) }, LOCAL, noPlaces),
    );
    expect(calls).toEqual([]);
    expect(r).toEqual({ warningCount: 0, warnings: [] });
  });

  it("declares no project input of its own", () => {
    const props = personWarningsToolSchema.inputSchema.properties as Record<string, { description?: string }>;
    // Until #4960, tool-schemas.ts may inject a generic projectPath; the tool must not declare one.
    if (props.projectPath) {
      expect(props.projectPath.description).toBe("Absolute path of the project directory. Required.");
    }
    expect(Object.keys(props).filter((k) => k !== "projectPath")).toEqual(["personId"]);
  });
});
