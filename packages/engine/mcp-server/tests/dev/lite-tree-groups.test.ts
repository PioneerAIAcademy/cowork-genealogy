import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn().mockResolvedValue("test-token"),
}));

import { LOCAL } from "../../src/auth/principal.js";
import { deleteLiteGroups, isLiteTreeName, liteGroups } from "../../dev/lite-tree-groups.js";

const RUN = "AI Research lite 0a1b2c3d lite-home-tree-x1";
const OTHER_HOST = "AI Research lite ffffffff lite-home-tree-y2";

function install(groups: Array<{ id: string; name: string }>, deleteStatus = 204) {
  const calls: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
  const fetchMock = vi.fn(async (url: string | URL, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url: String(url), headers: Object.fromEntries(new Headers(init.headers).entries()) });
    if (method === "GET") return new Response(JSON.stringify({ groups }), { status: 200 });
    return new Response(null, { status: deleteStatus });
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("lite-tree-groups (dev/lite-tree-groups.ts)", () => {
  it("takes a lite run's tree name and never AI Research itself", () => {
    expect(isLiteTreeName(RUN)).toBe(true);
    expect(isLiteTreeName("AI Research")).toBe(false);
    expect(isLiteTreeName("AI Research lite ")).toBe(false);
    expect(isLiteTreeName("AI Research probe")).toBe(false);
  });

  it("refuses to delete AI Research, sending nothing", async () => {
    const calls = install([{ id: "G1", name: "AI Research" }]);
    await expect(deleteLiteGroups(LOCAL, ["AI Research"])).rejects.toThrow(/^refused:/);
    await expect(deleteLiteGroups(LOCAL, [RUN, "AI Research"])).rejects.toThrow(/^refused:/);
    expect(calls).toEqual([]);
  });

  it("deletes only the group with the run's name, with a reason", async () => {
    const calls = install([
      { id: "G1", name: "AI Research" },
      { id: "G2", name: RUN },
      { id: "G3", name: OTHER_HOST },
    ]);
    expect(await deleteLiteGroups(LOCAL, [RUN])).toEqual({ [RUN]: "deleted" });
    const deletes = calls.filter((c) => c.method === "DELETE");
    expect(deletes.map((c) => new URL(c.url).pathname)).toEqual(["/platform/groups/G2"]);
    expect(deletes[0].headers["x-reason"]).toBeTruthy();
  });

  it("answers absent for a name no group has, and names a refused delete", async () => {
    install([{ id: "G2", name: RUN }], 403);
    expect(await deleteLiteGroups(LOCAL, [OTHER_HOST])).toEqual({ [OTHER_HOST]: "absent" });
    expect((await deleteLiteGroups(LOCAL, [RUN]))[RUN]).toMatch(/^failed \(G2: 403\)/);
  });

  it("lists only the names under the prefix it is given", async () => {
    install([
      { id: "G1", name: "AI Research" },
      { id: "G2", name: RUN },
      { id: "G3", name: OTHER_HOST },
    ]);
    expect((await liteGroups(LOCAL, "AI Research lite 0a1b2c3d ")).map((g) => g.name)).toEqual([RUN]);
    await expect(liteGroups(LOCAL, "AI Research")).rejects.toThrow(/^refused:/);
  });
});
