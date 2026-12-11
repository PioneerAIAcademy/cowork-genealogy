import type { Principal } from "../auth/principal.js";
import { loadTokens, isExpired } from "../auth/tokenManager.js";
import type { AuthStatusResult } from "../types/auth.js";
import { readBuildInfo } from "../utils/build-info.js";
import { connectorSignInUrl } from "../auth/config.js";
import { connectorSession } from "../utils/session-check.js";
import { getValidToken } from "../auth/refresh.js";

export type AuthStatusToolInput = Record<string, never>;

export async function authStatusTool(
  _input: AuthStatusToolInput,
  principal: Principal
): Promise<AuthStatusResult> {
  // On every branch, so a tester can read which build answered even with no
  // session and no project (#2126).
  const buildId = readBuildInfo().version;
  // A bearer principal carries its credential with the request; the web tier
  // that issued it knows the expiry, this server does not.
  if (principal.kind === "bearer" && principal.surface === "connector") {
    // A connector caller's FamilySearch token is stored on the web tier, so this
    // asks FamilySearch whether it is still accepted (E3). Nothing learned (an
    // outage, a spent budget) reads as before: logged in while a token is held.
    const ended = (await connectorSession(principal)) === "ended";
    const signInUrl = ended ? connectorSignInUrl(principal) : undefined;
    return {
      loggedIn: !ended && principal.accessToken.length > 0,
      buildId,
      ...(principal.userId ? { accountId: principal.userId } : {}),
      ...(signInUrl ? { signInUrl } : {}),
    };
  }
  if (principal.kind === "bearer") {
    return { loggedIn: principal.accessToken.length > 0, buildId };
  }
  let tokens = await loadTokens();
  if (!tokens) {
    return { loggedIn: false, buildId };
  }

  let expired = isExpired(tokens);
  if (expired && typeof tokens.refreshToken === "string") {
    // Every other tool renews an expired token through getValidToken, so ask it
    // here too: otherwise this says "logged out" while the next tool call works.
    try {
      await getValidToken(principal);
      const renewed = await loadTokens();
      if (renewed) {
        tokens = renewed;
        expired = isExpired(renewed);
      }
    } catch {
      // The refresh failed: the expired answer below is the true one.
    }
  }

  const expiresAt = new Date(tokens.expiresAt).toISOString();
  const hasRefreshToken = typeof tokens.refreshToken === "string";

  if (expired) {
    return { loggedIn: false, expiresAt, hasRefreshToken, buildId };
  }

  const expiresInMinutes = Math.max(
    0,
    Math.round((tokens.expiresAt - Date.now()) / 60_000)
  );
  return { loggedIn: true, expiresAt, expiresInMinutes, hasRefreshToken, buildId };
}

export const authStatusToolSchema = {
  name: "auth_status",
  description:
    "Report whether a valid FamilySearch session exists, when it expires (ISO 8601), " +
    "how many minutes remain, and whether a refresh token is available. An expired " +
    "access token is renewed first when a refresh token allows it, as every other tool does. Also returns " +
    "buildId, the engine build (version+date.sha). " +
    "signInUrl, when present, is where the user signs in to FamilySearch again.",
  inputSchema: {
    type: "object",
    properties: {},
  },
};
