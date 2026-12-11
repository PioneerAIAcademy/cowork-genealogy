import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The plugin (`packages/engine/plugin/`) carries skills and nothing else: no
 * agents, no hooks, no connector. Two things keep it that way, and each is
 * pinned here: what the tree holds, and what the packager packs.
 *
 * The plugin's name is pinned too. `docs/comparison-testing-guide.md` tells a
 * tester to check that no skill of this plugin is present in a browser-arm
 * run, and it finds them by this name.
 */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const PLUGIN = "packages/engine/plugin";

function trackedPluginFiles(): string[] {
  return execFileSync("git", ["ls-files", "--", PLUGIN], { cwd: REPO_ROOT, encoding: "utf-8" })
    .split("\n")
    .filter(Boolean)
    .map((f) => f.slice(PLUGIN.length + 1));
}

describe("the plugin holds skills only", () => {
  it("tracks nothing but plugin.json and the skills folder", () => {
    const files = trackedPluginFiles();
    expect(files).toContain(".claude-plugin/plugin.json");
    const strays = files.filter((f) => f !== ".claude-plugin/plugin.json" && !f.startsWith("skills/"));
    expect(strays, `not skills: ${strays.join(", ")}`).toEqual([]);
  });

  it("packs only the plugin manifest and the skills", () => {
    const packager = readFileSync(join(REPO_ROOT, "scripts", "package-plugin.mjs"), "utf-8");
    const include = packager.match(/const INCLUDE = \[(.*?)\];/s)?.[1];
    expect(include, "package-plugin.mjs no longer declares INCLUDE").toBeDefined();
    const packed = [...include!.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(packed).toEqual([".claude-plugin", "skills"]);
  });

  it("packs no tool server beside them", () => {
    const packager = readFileSync(join(REPO_ROOT, "scripts", "package-plugin.mjs"), "utf-8");
    expect(packager).not.toMatch(/\.mcp\.json|mcpServers/);
  });

  it("is named genealogy-skills", () => {
    const plugin = JSON.parse(readFileSync(join(REPO_ROOT, PLUGIN, ".claude-plugin", "plugin.json"), "utf-8"));
    expect(plugin.name).toBe("genealogy-skills");
  });
});

/**
 * A skill's regression cases are `eval/tests/skills/<skill>/<case>/prompt.md`
 * (`docs/specs/e2e-test-spec.md` §18), outside the plugin. Nothing but the folder name
 * ties a case to its skill, so a renamed skill would leave its cases running for no
 * skill, and a new skill could ship with none.
 */
describe("skill cases", () => {
  const folders = (dir: string) =>
    readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  const skills = folders(join(REPO_ROOT, PLUGIN, "skills"));
  const casesRoot = join(REPO_ROOT, "eval", "tests", "skills");

  it("every case folder is named for a skill of the plugin", () => {
    expect(skills.length).toBeGreaterThan(0);
    const orphans = folders(casesRoot).filter((f) => !skills.includes(f));
    expect(orphans, `eval/tests/skills folders with no skill of that name: ${orphans.join(", ")}`).toEqual([]);
  });

  it("every skill has a case", () => {
    const hasCase = (skill: string) =>
      existsSync(join(casesRoot, skill)) &&
      folders(join(casesRoot, skill)).some((c) => existsSync(join(casesRoot, skill, c, "prompt.md")));
    const without = skills.filter((s) => !hasCase(s));
    expect(without, `skills with no case under eval/tests/skills/<skill>/: ${without.join(", ")}`).toEqual([]);
  });
});
