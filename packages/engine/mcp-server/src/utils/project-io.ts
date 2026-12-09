// project-io — the shared read/write layer for the MCP server's project files
// (research.json / tree.gedcomx.json and their siblings).
//
// Until the merge and research-log tools landed, the server only ever *read*
// the project files (validate_research_schema, person_warnings); the only
// writeFile calls anywhere were auth tokens. These tools are the first to
// overwrite the user's irreplaceable research, so their write primitives live
// here as independently unit-tested utils rather than being reimplemented per
// tool. Spec: the validate-project refactor spec's §10 (deleted from main; see docs/old-server.md).
//
// Nothing here touches the filesystem. Every read and write goes through the
// active `ProjectStore` (src/store/), which is the file backend on the desktop
// and in the harnesses and something else in a hosted deployment; the utils
// keep the classification, the error wording and the no-project contract, and
// the store keeps the I/O. Refs are project-relative (`results/log_001.json`),
// never absolute paths, so a caller cannot name a file outside the project.

import type { ValidationError } from "../validation/types.js";
import { getProjectStore, NoBoundProjectError } from "../store/project-store.js";
import { markFault } from "../tool-result.js";
import { ProjectEscapeError } from "../store/paths.js";
import type {
  JsonWrite,
  ProjectPathClass,
  WriteJsonBothOptions,
} from "../store/project-store.js";

export { isInsideProject, assertInsideProject, projectRelativeRef } from "../store/paths.js";
export type { ProjectPathClass } from "../store/project-store.js";

/**
 * Run `fn` while holding this project's write lock, serializing it against every
 * other `withProjectLock` call for the same project. Wrap the ENTIRE tool body —
 * from the first read to the last write — so the read-modify-write window
 * cannot interleave with another writer's (issue #1715; the race and the
 * residual are documented on `FsProjectStore`).
 *
 * NOT reentrant: a locked function must never call another locked function for
 * the same project (it would deadlock, waiting on a lock it holds). This is why
 * the two shared cores are locked and their thin wrappers are not —
 * extraction_append → researchAppend and tree_correct → executeTreeOps lock only
 * the inner function. A same-project re-acquire is rejected synchronously with a
 * message naming the key, so the trap surfaces as a thrown error rather than a
 * silent hang.
 *
 * On a database backend this is the transaction that also holds the project's
 * advisory lock, which is why the validate step runs inside it and not after.
 */
export function withProjectLock<T>(projectPath: string, fn: () => Promise<T>): Promise<T> {
  return getProjectStore().withTransaction(projectPath, fn);
}

// This server keeps no project and cannot start one. A call that names no
// projectPath runs standalone; `server.ts`'s gate refuses one whose projectPath
// holds no project (`notAProjectRefusal`) before any tool runs. The tool-level
// fallbacks below carry the same rule, so a tool called directly (a dev script, a
// unit test) refuses the same way. None of these words may name a tool this
// server does not advertise.

/** The one place that says what this server does without a project. */
export const START_PROJECT_RULE =
  "This server keeps no research project and cannot start one, so nothing from this call " +
  "was saved. A tool whose projectPath is optional runs without it.";

/** What a call whose projectPath holds no project is told by a tool itself. */
export const NO_PROJECT_REFUSAL = `No project: ${START_PROJECT_RULE}`;

/** What `server.ts`'s gate tells a call whose projectPath holds no project. */
export const notAProjectRefusal = (projectPath: unknown): string =>
  `projectPath ${JSON.stringify(projectPath)} is not a research project, so this call did not ` +
  "run and nothing was written. This server cannot start a project: send the call again " +
  "without projectPath.";

export const MISSING_PROJECT_PATH_MESSAGE = "projectPath is required";

/** The second sentence a person reads out of `classifyProjectPath`'s loud rows,
 *  and the one that takes an argument. A function rather than a constant so the
 *  single-phrasing packaging guard can hold it to the same rule as the others —
 *  `person_warnings` classifies the directory itself and would otherwise carry
 *  its own copy. */
export const missingProjectDirMessage = (projectPath: unknown): string =>
  `projectPath does not exist: ${projectPath}`;

/**
 * Raised by `readProjectJson` when `projectPath` is a real directory holding
 * neither project file. A call through `server.ts` is refused earlier by its
 * gate, so here it is an ordinary failure for a tool called directly.
 */
export class NoProjectError extends Error {
  constructor() {
    super(NO_PROJECT_REFUSAL);
    this.name = "NoProjectError";
  }
}

/**
 * Classify `projectPath` itself — deliberately independent of any filename.
 *
 * Six of the twelve project-reading tools read `tree.gedcomx.json` FIRST, so a
 * verdict derived from the file the current read wanted would hand those six a
 * `tree.gedcomx.json not found` message in a folder that simply is not a
 * project. The state of the directory is the same question whichever file the
 * caller asked for, so it is answered here once.
 *
 * `"project"` covers both-files-present AND exactly-one-present: a folder
 * holding one half of a project is a BROKEN project, not a missing one, and
 * must stay loud — otherwise a write against a project whose `research.json`
 * was deleted is dropped with a cheerful message.
 *
 * A store that fails while classifying throws a `ProjectReadFault`, never its
 * own error, whose text can carry a database host; an unbound store's
 * `NoBoundProjectError` passes through for the caller to refuse on.
 */
export async function classifyProjectPath(projectPath: unknown): Promise<ProjectPathClass> {
  try {
    return await getProjectStore().classifyProject(projectPath);
  } catch (e) {
    if (e instanceof NoBoundProjectError) throw e;
    throw toProjectReadFault(e, "the project");
  }
}

/**
 * The project a new project at `projectPath` would end up nested inside —
 * the nearest ancestor holding `research.json` — or `null`. Only the file
 * backend has ancestors; see `FsProjectStore.findNestingAncestor` for the
 * realpath contract behind the reported path.
 */
export function findNestingAncestor(projectPath: string): Promise<string | null> {
  return getProjectStore().findNestingAncestor(projectPath);
}

/**
 * A project read that could not be answered: the store failed (an outage, a
 * permission error) or a project file is corrupt. A fault, not a refusal (#4865).
 * The message names what was read and the error `code`, never the store's own
 * text, which can carry a database host or role; the log gets only the label.
 * `code` is copied so `connectorViewFailure` can still key on it.
 */
export class ProjectReadFault extends Error {
  readonly code?: string;
  constructor(message: string, options?: { cause?: unknown; code?: string }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProjectReadFault";
    if (options?.code !== undefined) this.code = options.code;
  }
}

/** A store failure reading `what`, as a sanitized `ProjectReadFault`. */
export function toProjectReadFault(e: unknown, what: string): ProjectReadFault {
  if (e instanceof ProjectReadFault) return e;
  const raw = (e as { code?: unknown } | null)?.code;
  const code = typeof raw === "string" && raw ? raw : undefined;
  const label = code ?? (e instanceof Error && e.name ? e.name : "unknown");
  process.stderr.write(`ev=project_read_failed error=${label}\n`);
  return new ProjectReadFault(`${what} could not be read from the project store (${code ?? "unknown error"}).`, {
    cause: e,
    code,
  });
}

/** `r`, tagged a fault (`markFault`) when `e` is a `ProjectReadFault`. */
export function faultIfProjectRead<T extends object>(e: unknown, r: T): T {
  return e instanceof ProjectReadFault ? markFault(r) : r;
}

/** `readProjectJson`'s parse failure, as a type: the one failure a caller may
 *  answer by rebuilding the file (a host-written cache) rather than reporting.
 *  A corrupt project file is a fault, so it is a `ProjectReadFault`. */
export class InvalidProjectJsonError extends ProjectReadFault {}

/**
 * Read and parse one of the project's JSON documents.
 *
 * Throws:
 *   - `NoProjectError` — the directory exists and holds neither project file.
 *     Re-raise this class unchanged; it is an answer, not a failure.
 *   - a plain Error with `projectPath is required`, `projectPath does not
 *     exist: <path>`, or `<filename> not found in projectPath` (a refusal).
 *   - `ProjectReadFault` — the store failed, or the file is not valid JSON
 *     (`InvalidProjectJsonError`). A caller that returns `{ ok: false }` tags it
 *     with `faultIfProjectRead`.
 *   - `NoBoundProjectError` / `ProjectEscapeError`, unchanged (refusals).
 *
 * Every project-file read goes through this helper. The caller maps its plain
 * Error onto its own result shape (typically `{ ok: false, errors }` via a
 * tool-specific error class wrapper — see tree-forget.ts for the pattern).
 */
export async function readProjectJson(projectPath: string, filename: string): Promise<any> {
  let state: ProjectPathClass;
  try {
    state = await classifyProjectPath(projectPath);
  } catch (e) {
    // A connector call that names no project holds a store that cannot classify: a refusal.
    if (e instanceof NoBoundProjectError || e instanceof ProjectEscapeError) throw e;
    throw toProjectReadFault(e, "the project");
  }
  switch (state) {
    case "missing_arg":
      throw new Error(MISSING_PROJECT_PATH_MESSAGE);
    case "missing_dir":
      throw new Error(missingProjectDirMessage(projectPath));
    case "no_project":
      throw new NoProjectError();
  }
  let text: string;
  try {
    text = await getProjectStore().readText(projectPath, filename);
  } catch (e) {
    // The store refused a file that EXISTS but resolves outside the project (a
    // symlinked research.json). Reporting that as "not found" would be false.
    if (e instanceof ProjectEscapeError) throw e;
    if ((e as { code?: unknown } | null)?.code === "ENOENT") throw new Error(`${filename} not found in projectPath`);
    throw toProjectReadFault(e, filename);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidProjectJsonError(`${filename} is not valid JSON`);
  }
}

/** Format validator issues as flat strings for the tool's error/warning lists. */
export function formatIssues(issues: ValidationError[]): string[] {
  return issues.map((e) => (e.path ? `${e.path}: ${e.message}` : e.message));
}

/**
 * True if `ref` exists in the project. Exposed because the restore-file
 * semantics in `tree_forget` turn on "already there?" rather than on an
 * overwrite.
 */
export function fileExists(projectPath: string, ref: string): Promise<boolean> {
  return getProjectStore().exists(projectPath, ref);
}

/**
 * Atomically write `obj` as JSON at the project-relative `ref`: a reader never
 * observes a partially written document (temp-write + rename on the file
 * backend). Creates missing parent directories.
 */
export function atomicWriteJson(projectPath: string, ref: string, obj: unknown): Promise<void> {
  return getProjectStore().writeJson(projectPath, ref, obj);
}

export type AtomicWrite = JsonWrite;

export type AtomicWriteBothOptions = WriteJsonBothOptions;

/**
 * Write two (or more) JSON documents both-or-neither, committed in the order
 * given (the merge tools pass [tree, research]). On the file backend two
 * renames are NOT truly atomic on POSIX — a crash between them leaves the
 * earlier file new and the later one old — but writing all temps up front (so
 * a write/serialize failure aborts before any rename) and renaming
 * back-to-back shrinks the inconsistency window to microseconds, with
 * validate-on-next-open as the backstop.
 *
 * Spec: the validate-project refactor spec's §10 (deleted from main; see docs/old-server.md).
 */
export function atomicWriteBoth(
  projectPath: string,
  writes: AtomicWrite[],
  options?: AtomicWriteBothOptions,
): Promise<void> {
  return getProjectStore().writeJsonBoth(projectPath, writes, options);
}
