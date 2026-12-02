// The one gate that keeps a call with no project out of every tool (lead,
// 2026-11-19). Every activity starts a project, so every tool requires
// `projectPath` and refuses when no project is there, except the seven that manage
// projects or sign-in, and `tree_gaps`. Tree-survey runs `tree_gaps` in folder mode
// before any project exists (lead, 2026-11-23, issue #4686: a folder holds one project, so the survey
// must not create one there); it reads FamilySearch only and writes nothing. No tool is
// classified by what it reads: a new tool needs no
// judgment call, only a `projectPath` in `required` (tests/packaging/
// project-gate.test.ts fails when it is missing).
//
// `server.ts` calls `projectGateRefusal` once, beside `rejectUnknownArgs`, before
// any tool arm runs. The connector-only tools (`show_project`, `read_project_view`)
// are dispatched before it and are outside it on purpose: they resolve the project
// themselves.

import { NO_PROJECT_REFUSAL, classifyProjectPath, missingProjectDirMessage, toProjectReadFault } from "./project-io.js";
import { NoBoundProjectError } from "../store/project-store.js";

/** Tools that run with no project: they create or list projects, sign in, or (tree_gaps) only read the FamilySearch tree. */
export const PROJECT_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  "project_create",
  "project_list",
  "project_context",
  "project_exists",
  "login",
  "logout",
  "auth_status",
  "tree_gaps",
]);

/** The refusal for a call to `tool`, or `null` when the call may run. A missing
 *  `projectPath` is checked from the arguments alone, before any store is asked:
 *  a connector call that names no project holds a store that cannot classify. */
export async function projectGateRefusal(tool: string, args: unknown): Promise<string | null> {
  if (PROJECT_EXEMPT_TOOLS.has(tool)) return null;
  const projectPath = (args as { projectPath?: unknown } | null | undefined)?.projectPath;
  if (typeof projectPath !== "string" || projectPath.trim() === "") return NO_PROJECT_REFUSAL;
  try {
    const state = await classifyProjectPath(projectPath);
    if (state === "project") return null;
    // A path that is not a folder is a typo, not a missing project: say so.
    return state === "missing_dir" ? missingProjectDirMessage(projectPath) : NO_PROJECT_REFUSAL;
  } catch (e) {
    // An unbound store (a connector call naming no project) is a refusal; a store that
    // failed is a fault, thrown so it is not told to start a project (#4865).
    if (e instanceof NoBoundProjectError) return NO_PROJECT_REFUSAL;
    throw toProjectReadFault(e, "the project");
  }
}
