import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({ getValidToken: vi.fn(async () => "test-token") }));

import { LOCAL } from "../../src/auth/principal.js";
import { runWithProjectStore } from "../../src/store/project-store.js";
import { localitySurveyTool } from "../../src/tools/locality-survey.js";
import { countingStore } from "../helpers/counting-store.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("locality_survey holds no project state (#4961)", () => {
  it("runs its live parts given a stale projectPath and never calls the store", async () => {
    const fetchMock = vi.fn(async () => new Response("not found", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const calls: string[] = [];
    const out: Record<string, unknown> = await runWithProjectStore(
      countingStore("locality_survey must not touch the project store", calls),
      () =>
        localitySurveyTool(
          { standardPlace: "Ohio, United States", ...({ projectPath: "/tmp/old-project" } as object) },
          LOCAL,
        ),
    );
    expect(fetchMock).toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(out).not.toHaveProperty("staged");
  });
});
