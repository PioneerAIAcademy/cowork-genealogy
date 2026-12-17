export interface TokenStore {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

export interface LoginResult {
  success: boolean;
  message: string;
}

export interface AuthStatusResult {
  loggedIn: boolean;
  /** The engine build (`<base>+<date>.<sha>[.dirty]` or `<base>+dev`), on every branch — #2126. */
  buildId: string;
  expiresAt?: string;
  expiresInMinutes?: number;
  hasRefreshToken?: boolean;
  /** A connector caller's account id on the web tier (self-hosted beta E3). */
  accountId?: string;
  /** For a connector caller whose FamilySearch session has ended: where they sign in again. */
  signInUrl?: string;
}

export interface FSTokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  error?: string;
  error_description?: string;
}

export interface AppConfig {
  wikiApiUrl?: string;
  popStatsUrl?: string;
  /** The web tier's public origin: where a connector caller is sent to sign in
   *  to FamilySearch again (`connectorSignInUrl`, src/auth/config.ts). Unset, the
   *  message names the site instead of linking it. */
  webPublicUrl?: string;
  /** Which matcher scores `same_person` and ranking: `"familysearch"` (the default) or `"service"`. */
  matcher?: "familysearch" | "service";
  /** The matcher service's base URL; required when `matcher` is `"service"`. */
  matcherUrl?: string;
  /** This caller's bearer key for the matcher service; required when `matcher` is `"service"`. */
  matcherApiKey?: string;
  /** A starting tree (simplified GedcomX) that `person_ancestors` and every `readPerson`
   *  caller but `user_tree_read` answer from instead of Family Tree. Written only by the
   *  lite e2e runner, into a per-run settings folder; ignored for a bearer
   *  (src/utils/tree-fixture.ts). */
  treeFixture?: unknown;
  /** The name of the run's own user tree, which every `user_tree_*` tool finds and creates
   *  instead of `AI Research`. Written only by the lite e2e runner, into a per-run settings
   *  folder; ignored for a bearer (`getUserTreeName`, src/auth/config.ts). */
  userTreeName?: string;
}
