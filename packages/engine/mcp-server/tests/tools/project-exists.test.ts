import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";

import { projectExists, projectExistsSchema } from "../../src/tools/project-exists.js";
import { getProjectStore } from "../../src/store/project-store.js";
import { readBuildInfo } from "../../src/utils/build-info.js";
import { seedProject } from "../helpers/seed-project.js";
import { callTool } from "../helpers/call-tool.js";
import { fileStoreOnly } from "../helpers/store-backend.js";

describe("project_exists", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "project-exists-test-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("answers projectExists: true for a project and says nothing else about it", async () => {
    await seedProject(getProjectStore(), dir, "Patrick");
    expect(await projectExists({ projectPath: dir })).toEqual({
      ok: true,
      projectExists: true,
      buildId: readBuildInfo().version,
    });
  });

  it("answers projectExists: false for an empty folder", async () => {
    expect(await projectExists({ projectPath: dir })).toMatchObject({ ok: true, projectExists: false });
  });

  it("answers projectExists: false for a folder that does not exist yet", async () => {
    expect(await projectExists({ projectPath: join(dir, "not-yet") })).toMatchObject({ ok: true, projectExists: false });
  });

  it("counts half a project as a project, so nothing is created over it", async () => {
    fileStoreOnly("plants one project file by a raw write");
    await writeFile(join(dir, "research.json"), "{}");
    expect(await projectExists({ projectPath: dir })).toMatchObject({ ok: true, projectExists: true });
  });

  it("refuses a missing projectPath", async () => {
    const result = await projectExists({ projectPath: "" });
    expect(result.ok).toBe(false);
  });

  it("is dispatched by the server with no project in the folder, past the project gate", async () => {
    const { isError, text } = await callTool("project_exists", { projectPath: dir });
    expect(isError).toBe(false);
    expect(JSON.parse(text)).toMatchObject({ ok: true, projectExists: false });
  });

  it("takes projectPath alone", () => {
    expect(Object.keys(projectExistsSchema.inputSchema.properties)).toEqual(["projectPath"]);
    expect(projectExistsSchema.inputSchema.required).toEqual(["projectPath"]);
  });
});
