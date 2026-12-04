// image-store — the scope key the image cap counts under (`projectScope`).
// The scan saving and the truncation set that lived here went with
// image_transcribe's project leg (#4961).

import { posix } from "node:path";
import { getProjectStore } from "../store/project-store.js";

/** The patron-isolating scope shared by the two process-lifetime caches
 *  (`seenInProcess` in utils/browse-budget.ts): the bound
 *  store's `projectId` when there is one — the patron-isolating identity under the
 *  shared-process `http.ts` entrypoint, where every request presents the SAME
 *  anchor `projectPath` (`/project`), so keying on projectPath would collide two
 *  patrons (#2457 B2, image cap #2771). getProjectStore() returns the
 *  request-bound store there — every http tool call runs inside runWithProjectStore
 *  — so record and read resolve the same projectId for one project and distinct ids
 *  across patrons. A header-less request instead binds an *unbound* store, whose
 *  projectId is undefined (not a throw), so scope falls back to the anchor
 *  projectPath; for the cap that fallback is never reached (the unbound store's I/O
 *  throws before any cap is recorded or read), but the image cap falls back to
 *  its in-process count when the unbound store refuses. `sourceImageCaps` here
 *  (OCR-truncation tracking, a lower-stakes cache than the browse cap) still pools
 *  every such request under this shared scope string, unchanged. The browse cap
 *  (`checkImageBrowseCap`, utils/browse-budget.ts) no longer does, as of issue
 *  #3996: it additionally scopes a connector caller's no-project reads by
 *  `connectorUserId(principal)` on TOP of this function's return value, so two
 *  connector patrons calling with no project no longer share a count — see that
 *  module's docstring and image-transcribe-tool-spec §5.8. On the file backend
 *  projectId is undefined — one process serves one project — so fall back to the
 *  normalized projectPath. When even that is absent (image_transcribe's own
 *  `projectPath` is optional), fall back to the `<no-project>` sentinel so a bare
 *  `?? projectPath` never stringifies `undefined` into the key. projectPath arrives
 *  raw from an LLM relay, so canonicalize it: backslashes → `/` and a trailing
 *  separator off (a Windows caller may record `C:\p` and query `C:/p/`), or the
 *  record/query symmetry is lost. */
export function projectScope(projectPath: string | undefined): string {
  return (
    getProjectStore().projectId ??
    (projectPath === undefined
      ? "<no-project>"
      : posix.normalize(projectPath.replace(/\\/g, "/")).replace(/\/+$/, ""))
  );
}
