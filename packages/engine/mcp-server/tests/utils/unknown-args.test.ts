import { describe, it, expect } from "vitest";
import { allToolSchemas } from "../../src/tool-schemas.js";
import { ACCEPTED_ALIASES, nearestParameters, rejectUnknownArgs } from "../../src/utils/unknown-args.js";
import { RECORD_TYPE_GROUP_NAMES } from "../../src/utils/record-type-groups.js";
import { callTool } from "../helpers/call-tool.js";
import { makeLocalProject } from "../helpers/seed-project.js";

const LUXEMBOURG = { surname: "X", recordCountry: "Luxembourg" };

describe("rejectUnknownArgs through the server (#3736)", () => {
  it("refuses record_search's marriageYear, naming it and the nearest parameters", async () => {
    const r = await callTool("record_search", { ...LUXEMBOURG, marriageYear: 1866 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("record_search has no parameter `marriageYear`; the nearest are ");
    expect(r.text).toMatch(/`marriageYearFrom`|`marriageYearTo`/);
    expect(r.text).toContain("Nothing was run");
  });

  it("names every unknown key of one call, not only the first", async () => {
    const r = await callTool("record_search", { collection: 5000012, country: "Luxembourg", surname: "Grigard" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("no parameter `collection`");
    expect(r.text).toContain("no parameter `country`");
  });

  it("lets imageArk through to image_read, whose handler folds it into ark", async () => {
    // Not an ARK, so the handler refuses it before any fetch, and the refusal
    // is the ark-format one: the value reached the resolver as `ark`.
    const project = await makeLocalProject();
    const r = await callTool("image_read", { imageArk: "not-an-ark", projectPath: project.dir }).finally(project.cleanup);
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain("has no parameter");
    expect(r.text).not.toMatch(/Provide exactly one of|requires one of/);
    expect(r.text).toContain("Unrecognized ark");
  });

  it("names imageGroupNumber for a misspelled group number, not the item hint", async () => {
    const r = await callTool("image_search", { image_group_number: "004884748" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("image_search has no parameter `image_group_number`; the nearest are `imageGroupNumber`");
    expect(r.text).not.toContain("to address one item");
  });

  it("says a tool takes no parameters rather than listing an empty nearest", async () => {
    const r = await callTool("auth_status", { projectPath: "/p" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("auth_status takes no parameters; drop `projectPath`.");
    expect(r.text).not.toContain("the nearest are .");
  });

  it("gives image_search's item hint only to a key that names a place in the film", async () => {
    const r = await callTool("image_search", { imageGroupNumber: "004528134", maxResults: 50 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("image_search has no parameter `maxResults`; the nearest are");
    expect(r.text).not.toContain("to address one item");
  });

  it("refuses image_read's memoryArtifactUrl, which its schema does not list", async () => {
    const r = await callTool("image_read", { memoryArtifactUrl: "https://example.org/x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("image_read has no parameter `memoryArtifactUrl`");
  });
});

describe("rejectUnknownArgs: a key that belongs to another tool's shape (#4075)", () => {
  it.each(["recordType", "record_type", "recordTypes", "recordTypeGroup", "recordTypeGroups"])(
    "tells catalog_search's %s to drop it and names volume_search",
    async (alias) => {
      const r = await callTool("catalog_search", { standardPlace: "Škofja Loka, Slovenia", [alias]: "[]" });
      expect(r.isError).toBe(true);
      expect(r.text).toContain(`catalog_search has no record-type filter, so drop ${alias} and search by place.`);
      expect(r.text).toContain("volume_search's recordTypeGroups (an array of group names).");
      expect(r.text).toContain(`Valid groups: ${RECORD_TYPE_GROUP_NAMES.join(", ")}.`);
      expect(r.text).not.toMatch(/subject|keywords/);
      expect(r.text).not.toContain("the nearest are");
    },
  );

  it("names every record-type alias sent to catalog_search, and offers keywords for none", async () => {
    const r = await callTool("catalog_search", { standardPlace: "Ohio, United States", recordType: "Census", recordTypeGroups: ["Census"] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("so drop recordType and recordTypeGroups and search by place.");
    expect(r.text).not.toMatch(/subject|keywords/);
    expect(r.text).not.toContain("the nearest are");
  });

  it("keeps the nearest-parameter line for a catalog_search typo", async () => {
    const r = await callTool("catalog_search", { standardPlace: "Ohio, United States", keyword: "census" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("catalog_search has no parameter `keyword`; the nearest are `keywords`");
    expect(r.text).not.toContain("record-type filter");
  });
});

describe("rejectUnknownArgs: what it echoes back", () => {
  it("cuts an over-long key short and suggests nothing for it", () => {
    const key = "k".repeat(100_000);
    const out = rejectUnknownArgs("record_search", { surname: "X", [key]: 1 })!;
    expect(out).toContain(`record_search has no parameter \`${"k".repeat(64)}…\` (100000 characters).`);
    expect(out).not.toContain("the nearest are");
    expect(out).not.toContain("takes no parameters");
    expect(out.length).toBeLessThan(400);
  });

  it("never splits a surrogate pair at the cut", () => {
    const key = "a".repeat(63) + "😀" + "b";
    const out = rejectUnknownArgs("record_search", { [key]: 1 })!;
    expect(out).toContain(`\`${"a".repeat(63)}…\``);
    expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it("names ten unknown keys and counts the rest", () => {
    const many = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`x${i}`, 1]));
    const out = rejectUnknownArgs("record_search", many)!;
    expect(out.match(/has no parameter/g)).toHaveLength(10);
    expect(out).toContain("4990 more keys are not parameters either.");
    expect(out.length).toBeLessThan(2000);
    const eleven = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`x${i}`, 1]));
    expect(rejectUnknownArgs("record_search", eleven)).toContain("1 more key is not a parameter either.");
  });

  it("says a no-parameter tool takes none, whatever the key's length", () => {
    expect(rejectUnknownArgs("auth_status", { ["p".repeat(200)]: 1 })).toContain("auth_status takes no parameters; drop `");
  });

  it("cuts a long key short in image_search's item hint too", () => {
    const out = rejectUnknownArgs("image_search", { imageGroupNumber: "1", ["item".repeat(50)]: 1 })!;
    expect(out).toContain(`image_search has no parameter \`${"item".repeat(16)}…\`; to address one item`);
  });
});

describe("rejectUnknownArgs: what it lets through", () => {
  it("every advertised tool has a top-level properties object", () => {
    for (const t of allToolSchemas as any[]) {
      expect(typeof t.inputSchema?.properties, t.name).toBe("object");
    }
  });

  it("passes a call carrying every declared parameter of every tool", () => {
    for (const t of allToolSchemas as any[]) {
      const args = Object.fromEntries(Object.keys(t.inputSchema.properties).map((k) => [k, "x"]));
      expect(rejectUnknownArgs(t.name, args), t.name).toBeNull();
    }
  });

  it("checks top-level names only, not nested objects", () => {
    expect(
      rejectUnknownArgs("build_external_search_url", {
        projectPath: "/p",
        site: "ancestry",
        attributes: { recordType: "Marriage", collection: "PA marriages" },
      }),
    ).toBeNull();
  });

  it("accepts exactly these aliases: adding one is a deliberate edit here", () => {
    expect(ACCEPTED_ALIASES).toEqual({
      image_read: ["imageArk"],
      image_transcribe: ["imageArk"],
      build_external_search_url: ["userPresent"],
    });
  });

  it("accepts userPresent on build_external_search_url, and nowhere else", () => {
    expect(rejectUnknownArgs("build_external_search_url", { site: "ancestry", userPresent: "no" })).toBeNull();
    expect(rejectUnknownArgs("record_search", { surname: "Flynn", userPresent: "no" })).not.toBeNull();
  });

  it("accepts imageArk on the two image tools, and nowhere else", () => {
    expect(rejectUnknownArgs("image_read", { imageArk: "ark:/61903/3:1:X" })).toBeNull();
    expect(rejectUnknownArgs("image_transcribe", { imageArk: "ark:/61903/3:1:X" })).toBeNull();
    expect(rejectUnknownArgs("image_search", { imageGroupNumber: "1", imageArk: "ark:/61903/3:1:X" })).not.toBeNull();
  });

  it("leaves an unadvertised tool and a missing arguments object to the dispatcher", () => {
    expect(rejectUnknownArgs("no_such_tool", { anything: 1 })).toBeNull();
    expect(rejectUnknownArgs("record_search", undefined)).toBeNull();
  });
});

describe("nearestParameters", () => {
  it("ranks by edit distance, case folded, ties in schema order", () => {
    expect(nearestParameters("ITEM", ["itemImage", "item", "imageGroupNumber"])).toEqual(["item", "itemImage", "imageGroupNumber"]);
    expect(nearestParameters("b", ["a", "c", "d", "e"])).toEqual(["a", "c", "d"]);
  });
});
