// The safety half of the project gate: a call that NAMES a project must name one
// that exists. A call with no projectPath runs standalone, which is this server's
// contract; a projectPath that holds no project is refused before any tool runs,
// so no tool writes into a folder or a database row that is not a project.
//
// `server.ts` calls `projectGateRefusal` once, after `rejectUnknownArgs`, before
// any tool arm runs.

import { classifyProjectPath, missingProjectDirMessage, notAProjectRefusal, toProjectReadFault } from "./project-io.js";
import { NoBoundProjectError } from "../store/project-store.js";

/** Tools whose projectPath may name a folder that holds no project. `tree_gaps`
 *  reads FamilySearch only and writes nothing, and a survey runs it on a folder
 *  before any project exists there. */
export const PROJECT_GATE_EXEMPT_TOOLS: ReadonlySet<string> = new Set(["tree_gaps"]);

/** The refusal for a call to `tool`, or `null` when the call may run. A store
 *  that fails while classifying throws a `ProjectReadFault`. */
export async function projectGateRefusal(tool: string, args: unknown): Promise<string | null> {
  if (PROJECT_GATE_EXEMPT_TOOLS.has(tool)) return null;
  const projectPath = (args as { projectPath?: unknown } | null | undefined)?.projectPath;
  if (projectPath === undefined || projectPath === null) return null;
  if (typeof projectPath !== "string" || projectPath.trim() === "") return notAProjectRefusal(projectPath);
  try {
    const state = await classifyProjectPath(projectPath);
    if (state === "project") return null;
    return state === "missing_dir" ? missingProjectDirMessage(projectPath) : notAProjectRefusal(projectPath);
  } catch (e) {
    if (e instanceof NoBoundProjectError) return notAProjectRefusal(projectPath);
    throw toProjectReadFault(e, "the project");
  }
}
