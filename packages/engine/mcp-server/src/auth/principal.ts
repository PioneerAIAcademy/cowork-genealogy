// Principal — who a tool call acts as.
//
// Every read of a FamilySearch credential or of per-user config takes one
// explicitly. `getValidToken()` used to take no arguments and read one file
// under `os.homedir()`, so put two patrons in one process and B's refresh
// overwrites A's token, after which A silently acts as B — a successful
// response carrying the wrong person's records, not an error. A header does
// not fix that on its own: writing the header's value into the global rebuilds
// the same race behind a new front door. An explicit parameter does, because a
// call site that never establishes the principal fails to compile instead of
// working at n=1 and failing at n=2. (Not an `AsyncLocalStorage` context for
// the same reason: a site that never enters the context is indistinguishable
// from one that does.)
//
// Named `principal`, not `subject`: "subject" is the research subject
// everywhere else in this repo (`subjectId`, `subject_person_ids`).

import type { AppConfig } from "../types/auth.js";

export type Principal =
  /**
   * The desktop `.mcpb` and both eval harnesses: one user per process, tokens
   * and config in `~/.familysearch-mcp`, refresh done here. Also the hosted
   * alpha, whose control plane provisions those two files into the sandbox.
   * `overlay` is layered over `config.json` (see `localPrincipal`).
   */
  | { readonly kind: "local"; readonly overlay?: AppConfig }
  /**
   * A hosted request: the credential and the per-user config travel with the
   * request. The tool server never refreshes — the web tier owns the grant and
   * hands each turn a fresh access token — and never persists anything per user.
   */
  | {
      readonly kind: "bearer";
      readonly accessToken: string;
      readonly config: AppConfig;
      /**
       * Which door this request came through (self-hosted beta E1). REQUIRED,
       * so every construction site chooses rather than inheriting a default
       * that is wrong for half of them: E3's sign-in wording, E4b's
       * per-user limits and E5's refusals all branch on it, and each would
       * silently take the worker's branch for a connector caller.
       */
      readonly surface: BearerSurface;
      /**
       * The connector caller's `users.id`. Absent on the worker path, which
       * knows only the bearer stamped on an open turn and never which user it
       * belongs to.
       */
      readonly userId?: string;
      /**
       * Called by `fsFetch`/`fsFetchWithTimeout` with each FamilySearch
       * response status, or `"timeout"` for a request that timed out, so the
       * door can name it in its one-line-per-call log (E1). Optional and per
       * request: nothing in a tool reads it, and a principal built without one
       * records nothing.
       */
      readonly recordFamilySearchStatus?: (status: FamilySearchStatus) => void;
    };

/** What a FamilySearch request got: its HTTP status, or `"timeout"` when it
 *  timed out before answering or while its body was being read. */
export type FamilySearchStatus = number | "timeout";

/** Which front door a bearer came through. */
export type BearerSurface = "connector" | "worker";

/** The one-user-per-process principal. The stdio entrypoint passes it to every
 *  tool; tests and dev scripts pass it where a tool needs one. */
export const LOCAL: Principal = { kind: "local" };

/** The local principal with per-user values the entrypoint received at start-up
 *  layered over `config.json`: the stdio server passes what Claude Desktop's
 *  extension install dialog collected (`installConfigFromEnv`, auth/config.ts). */
export function localPrincipal(overlay: AppConfig): Principal {
  return { kind: "local", overlay };
}

/** A per-request principal for a hosted entrypoint. `config` carries the
 *  per-user tunables the desktop reads from `config.json` (wiki API URL,
 *  OpenRouter key and model); `hosted` is implied. */
export function bearerPrincipal(accessToken: string, config: AppConfig = {}): Principal {
  return { kind: "bearer", accessToken, config: { ...config, hosted: true }, surface: "worker" };
}

/**
 * A connector caller (self-hosted beta E1). `accessToken` is the user's
 * FamilySearch access token, DECRYPTED from `familysearch_tokens` — never the
 * connector token itself, which authenticates the caller to us and means
 * nothing to FamilySearch.
 */
export function connectorPrincipal(opts: {
  accessToken: string;
  userId: string;
  config?: AppConfig;
  recordFamilySearchStatus?: (status: FamilySearchStatus) => void;
}): Principal {
  return {
    kind: "bearer",
    accessToken: opts.accessToken,
    config: { ...(opts.config ?? {}), hosted: true },
    surface: "connector",
    userId: opts.userId,
    recordFamilySearchStatus: opts.recordFamilySearchStatus,
  };
}
