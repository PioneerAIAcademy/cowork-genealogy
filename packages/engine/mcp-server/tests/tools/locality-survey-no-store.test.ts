import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({ getValidToken: vi.fn(async () => "test-token") }));

import { LOCAL } from "../../src/auth/principal.js";
import { localitySurveyTool } from "../../src/tools/locality-survey.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("locality_survey holds no project state (#4961)", () => {
  it("runs its live parts given a stale projectPath and stages nothing", async () => {
    const fetchMock = vi.fn(async () => new Response("not found", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const out: Record<string, unknown> = await localitySurveyTool(
      { standardPlace: "Ohio, United States", ...({ projectPath: "/tmp/old-project" } as object) },
      LOCAL,
    );
    expect(fetchMock).toHaveBeenCalled();
    expect(out).not.toHaveProperty("staged");
  });
});
