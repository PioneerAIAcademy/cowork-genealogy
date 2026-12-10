// The per-user config the HOSTED entrypoint receives as environment — the sibling of
// store/pg-env.ts, which does the same for the database. The prototype's tool server runs in
// a container, and a container receives a secret as environment, not as a file baked into
// an image. The getters still read config only (auth/config.ts): these values are put
// INTO the config an entrypoint builds, before it constructs the server.
//
// apps/server/tests/test_proto_config.py reads PER_USER_ENV out of this file and holds the
// compose `tools` service's environment to it, so a key added here reaches the service.

import type { AppConfig } from "./types/auth.js";
import { isHttpUrl } from "./utils/search-helpers.js";

/** The variable names, in the order they appear on `AppConfig`. Read as source text by the
 *  prototype's config test, so keep them literal. */
export const PER_USER_ENV = [
  "WIKI_API_URL",
  "POP_STATS_URL",
  "WEB_PUBLIC_URL",
  "MATCHER_URL",
  "MATCHER_API_KEY",
] as const;

/**
 * `base` with the per-user config the environment names layered over it.
 *
 * Only keys that are SET override: an absent or empty variable must leave whatever `base`
 * had — the mounted `config.json` for `http.js` — so that each getter's own default still
 * applies, exactly as with a sparse `config.json`.
 *
 * `WEB_PUBLIC_URL` takes a plain http(s) URL with no `#`, `?`, credentials, backslash, space
 * or control character; anything else throws, so `http.js` refuses to start.
 */
export function configFromEnv(env: NodeJS.ProcessEnv, base: AppConfig = {}): AppConfig {
  const out: AppConfig = { ...base };
  if (env.WIKI_API_URL) out.wikiApiUrl = env.WIKI_API_URL;
  if (env.POP_STATS_URL) out.popStatsUrl = env.POP_STATS_URL;
  const webPublicUrl = env.WEB_PUBLIC_URL?.trim();
  if (webPublicUrl) {
    if (!isPlainHttpUrl(webPublicUrl)) {
      throw new Error(
        "WEB_PUBLIC_URL must be an http(s) URL with no '#', '?', credentials, backslash, space or " +
          `control character, got ${JSON.stringify(env.WEB_PUBLIC_URL)}`,
      );
    }
    out.webPublicUrl = webPublicUrl;
  }
  // The matcher service needs both; one alone names no service to call.
  if (env.MATCHER_URL && env.MATCHER_API_KEY) {
    out.matcher = "service";
    out.matcherUrl = env.MATCHER_URL;
    out.matcherApiKey = env.MATCHER_API_KEY;
  }
  return out;
}

/** The sign-in link appends a path to the raw value, so a `#`, a `?` or credentials in it break or
 *  leak every link; `new URL` alone accepts `https:user:pw@host` and treats `\` as `/`. */
export function isPlainHttpUrl(raw: string): boolean {
  return (
    /^https?:\/\/[^/]/i.test(raw) &&
    !/[\\\s#?\x00-\x1f\x7f]/.test(raw) &&
    !/^https?:\/\/[^/]*@/i.test(raw) &&
    isHttpUrl(raw)
  );
}
