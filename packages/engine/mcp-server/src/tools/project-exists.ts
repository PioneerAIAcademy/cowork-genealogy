// project_exists — whether a folder already holds a research project, and nothing else.
//
// init-project's guard. Its answer carries nothing about the project, so an agent that
// must stop when one exists has no status to describe instead (#4848: on Haiku the
// guard's full project_context answer was summarised in 10 of 10 runs that read it).
// Spec: docs/specs/project-exists-tool-spec.md.

import { classifyProjectPath, MISSING_PROJECT_PATH_MESSAGE } from "../utils/project-io.js";
import { readBuildInfo } from "../utils/build-info.js";

export interface ProjectExistsInput {
  projectPath: string;
}

export type ProjectExistsResult =
  | { ok: true; projectExists: boolean; buildId: string }
  | { ok: false; errors: string[]; buildId: string };

export async function projectExists(input: ProjectExistsInput): Promise<ProjectExistsResult> {
  const buildId = readBuildInfo().version;
  try {
    const state = await classifyProjectPath(input?.projectPath);
    if (state === "missing_arg") return { ok: false, errors: [MISSING_PROJECT_PATH_MESSAGE], buildId };
    // A folder holding one half of a project is a broken project, still a project:
    // nothing may be created over it.
    return { ok: true, projectExists: state === "project", buildId };
  } catch (e) {
    return { ok: false, errors: [e instanceof Error ? e.message : String(e)], buildId };
  }
}

// ─── MCP schema ──────────────────────────────────────────────────────────────

export const projectExistsSchema = {
  name: "project_exists",
  description:
    "Whether projectPath already holds a research project. Returns { ok: true, projectExists } and " +
    "nothing about the project; a folder that does not exist yet is projectExists: false. Writes nothing.",
  inputSchema: {
    type: "object" as const,
    properties: {
      projectPath: {
        type: "string",
        description: "Absolute path to the folder to check.",
      },
    },
    required: ["projectPath"],
  },
};
