import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

/**
 * Plugin download links ↔ the release workflow.
 *
 * `.github/workflows/plugin-release.yml` uploads `ASSET` to the release tagged `TAG`, and the
 * README, the alpha testing guide and the web tier's setup page link straight to
 * `releases/download/<TAG>/<file>`. Renaming the tag or the file on one side only leaves every
 * new tester's first click on a 404, with the workflow still green.
 */

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(here, "..", "..", "..", "..", "..");
const read = (path: string) => readFileSync(join(projectRoot, path), "utf8");

const workflow = parse(read(".github/workflows/plugin-release.yml")) as {
  env: { TAG: string; ASSET: string };
};
const LINKING = ["README.md", "docs/alpha-testing-guide.md", "apps/server/proto/web/pages.py"];
const DOWNLOAD_RE =
  /https:\/\/github\.com\/PioneerAIAcademy\/cowork-genealogy\/releases\/download\/([^/\s)"<>]+)\/([^/\s)"<>]+)/gi;

describe("plugin download links", () => {
  it("the workflow publishes the plugin zip", () => {
    expect(workflow.env.TAG).toBeTruthy();
    expect(basename(workflow.env.ASSET)).toBe("genealogy-plugin.zip");
  });

  for (const path of LINKING) {
    it(`${path} links the file the workflow publishes, under its tag`, () => {
      const links = [...read(path).matchAll(DOWNLOAD_RE)];
      expect(links.length, `${path} has no release download link`).toBeGreaterThan(0);
      for (const [, tag, file] of links) {
        expect(tag, `${path} links ${file} under a tag the workflow does not publish`).toBe(workflow.env.TAG);
        expect(file).toBe(basename(workflow.env.ASSET));
      }
    });
  }
});
