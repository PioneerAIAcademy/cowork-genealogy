import { describe, it, expect } from "vitest";
import { projectScope } from "../../src/utils/image-store.js";
import { runWithProjectStore, type ProjectStore } from "../../src/store/project-store.js";

// `projectScope` is the key the image cap counts under (utils/browse-budget.ts).
// These were the scope cases of the truncated-source-image cache tests, which went
// with image_transcribe's project leg (#4961); the scope rule itself is unchanged.

/** A store with no projectId, as the file backend and a header-less request have. */
const noId = {} as unknown as ProjectStore;
const withId = (projectId: string) => ({ projectId }) as unknown as ProjectStore;
const scope = (projectPath: string | undefined) => runWithProjectStore(noId, async () => projectScope(projectPath));

describe("projectScope", () => {
  it("is the bound store's projectId when it has one, whatever the path (#2457 r8 B2)", async () => {
    // Under http.ts every request presents the same anchor path; the projectId is
    // the patron's identity, so two patrons never share a scope.
    const a = await runWithProjectStore(withId("proj-A"), async () => projectScope("/project"));
    const b = await runWithProjectStore(withId("proj-B"), async () => projectScope("/project"));
    expect(a).toBe("proj-A");
    expect(b).toBe("proj-B");
  });

  it("is a sentinel, never `undefined`, when there is neither a projectId nor a path", async () => {
    expect(await scope(undefined)).toBe("<no-project>");
  });

  it("folds a trailing separator — `/p/` and `/p` are one scope (#2457 review, blocker 4a)", async () => {
    expect(await scope("/proj/")).toBe(await scope("/proj"));
  });

  it("folds a Windows path's backslashes into forward slashes (#2457 review r5)", async () => {
    expect(await scope("C:\\Users\\proj")).toBe(await scope("C:/Users/proj"));
    expect(await scope("C:/Users/proj/")).toBe(await scope("C:\\Users\\proj"));
  });

  it("folds a doubled `//`, an interior `/./` and a `/../` (#2457 r10)", async () => {
    const canonical = await scope("/p/q");
    expect(await scope("/p//q")).toBe(canonical);
    expect(await scope("/p/./q")).toBe(canonical);
    expect(await scope("/p/sub/../q")).toBe(canonical);
  });

  it("keeps two different projects apart", async () => {
    expect(await scope("/p/a")).not.toBe(await scope("/p/b"));
  });
});
