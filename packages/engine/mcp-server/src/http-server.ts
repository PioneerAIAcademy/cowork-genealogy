// Streamable HTTP entrypoint (the search-agent prototype plan's D16, deleted
// from main; see docs/old-server.md; self-hosted beta E1). A second entrypoint
// beside the stdio one (index.ts), never a replacement: the same
// createServer(principal) chain — only how the principal arrives differs, and it
// is per request, never process state.
//
// ONE door, the connector's. Every `/mcp` request carries a connector token as
// `Authorization: Bearer`; it is looked up by its sha256 through
// `lookupConnector`, and a refusal is a 401 with `WWW-Authenticate`, one body
// for every reason so a caller cannot learn which check failed. A lookup that
// throws refuses a `tools/call` with an `isError` result, so its message reaches
// the model (`refuseConnectorCall`); any other request keeps its 503. A 401 is
// always HTTP. No tool takes a project and the server keeps no project state, so
// nothing about a request names one.
//
// A connector caller's `tools/call` runs holding one of that user's
// `USER_CALL_CAP` slots (self-hosted beta E4, per user; `utils/user-limits.ts`).
// A call over the cap waits in FIFO order and is never refused; one whose client
// hangs up while waiting leaves the queue without running, and one that waited
// has its token looked up again before it runs. `initialize`, `tools/list` and
// notifications never wait.
//
// The body is read ONCE, under `MAX_BODY_BYTES`, because a JSON-RPC batch has to
// be refused before any tool runs; the parsed value is handed to the transport,
// since a consumed stream cannot be read again.
// `/healthz`, `/livez` and the protected-resource metadata are answered before
// any token check. The lookup and the readiness probe come from the caller's
// `lookupConnector` and `checkReady`: this module imports no backend, so the
// unit test supplies doubles and never loads `pg`. `/healthz` maps `checkReady`'s
// report to 200 or 503. `/livez` touches nothing, so a load balancer whose check
// gates a deploy can pass before the database exists.
import http, { type IncomingHttpHeaders, type RequestListener } from "node:http";
import { createHash } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  connectorPrincipal,
  type FamilySearchStatus,
  type Principal,
} from "./auth/principal.js";
import type { AppConfig } from "./types/auth.js";
import { allToolSchemas } from "./tool-schemas.js";
import { createServer } from "./server.js";
import { runWithUserCallSlot } from "./utils/user-limits.js";

export const MCP_PATH = "/mcp";
export const HEALTHZ_PATH = "/healthz";
export const LIVEZ_PATH = "/livez";
/** RFC 9728's protected-resource metadata for `/mcp`. Answered BEFORE the token
 *  check — it is what an unauthenticated client reads to learn where to go. */
export const PRM_PATH = `/.well-known/oauth-protected-resource${MCP_PATH}`;
/** The one scope the web tier's authorization server grants
 *  (`SCOPE`, apps/server/proto/web/connector_auth.py). The door does not check
 *  it: a connector token is admitted by its row. It is named in the metadata
 *  and the 401 because that is where a client learns what to ask for. */
export const CONNECTOR_SCOPE = "genealogy";

/** How long `/healthz` waits on `checkReady` before answering 503 itself: the
 *  backend's own 1.5 s probe deadline (READY_TIMEOUT_MS) plus 500 ms, so a
 *  probe that never settles cannot hold the answer. */
export const HEALTHZ_TIMEOUT_MS = 2_000;

/** What a readiness probe reports. The Postgres backend's report satisfies it
 *  structurally; `error` is a short label, never a message. */
export interface ReadyReport {
  ok: boolean;
  checks: Record<string, { ok: boolean; error?: string }>;
}

/** The `Authorization: Bearer <token>` token, or `""` when the header is
 *  missing or malformed. */
function bearerFromHeaders(headers: IncomingHttpHeaders): string {
  const raw = headers.authorization;
  const match = typeof raw === "string" ? /^bearer\s+(.+)$/i.exec(raw.trim()) : null;
  return match ? match[1].trim() : "";
}

const METHOD_NOT_ALLOWED = {
  jsonrpc: "2.0",
  error: { code: -32000, message: "Method not allowed." },
  id: null,
};

const AUTHORIZATION_UNAVAILABLE = {
  jsonrpc: "2.0",
  error: { code: -32603, message: "Authorization is unavailable." },
  id: null,
};

/** An unknown path. */
const NOT_FOUND = { error: "Not found" };

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/** A short label for a lookup that threw: its `code`, else its `name`, never
 *  its message, which may carry a connection string or a token. */
function errorLabel(error: unknown): string {
  const err = error as { code?: unknown; name?: unknown };
  return typeof err?.code === "string" ? err.code : typeof err?.name === "string" ? err.name : "Error";
}

/**
 * The largest request body the door reads.
 *
 * The body must be read before any tool runs, to refuse a batch, so a cap set
 * too low 413s real calls with every unit test green. Measured, not guessed:
 * the largest tool-call arguments in the whole run-log corpus are 53,329 bytes (an old research-writer call in
 * `young-marriage-1828`, across 46,249 calls in 927 logs). 1 MiB is ~20x that,
 * and still refuses an abusive body long before it reaches a tool.
 */
export const MAX_BODY_BYTES = 1024 * 1024;

const BODY_TOO_LARGE = {
  jsonrpc: "2.0",
  error: { code: -32600, message: `Request body is larger than ${MAX_BODY_BYTES} bytes.` },
  id: null,
};

const BATCH_NOT_SUPPORTED = {
  jsonrpc: "2.0",
  error: { code: -32600, message: "A JSON-RPC batch is not supported; send one call per request." },
  id: null,
};

const MALFORMED_BODY = {
  jsonrpc: "2.0",
  error: { code: -32700, message: "Request body is not JSON." },
  id: null,
};

/** The same body for every connector refusal, so a caller learns nothing about
 *  which check failed: no such token, expired, ended grant, blocked user, no
 *  FamilySearch token, or one that will not decrypt. */
const UNAUTHORIZED = {
  jsonrpc: "2.0",
  error: { code: -32600, message: "Not authenticated. Sign in again to reconnect." },
  id: null,
};

/**
 * What the model is told when the door refuses a connector `tools/call` because
 * a lookup failed. It goes out as a tool error, not as an HTTP 503: Claude drops
 * a 503's body, so the message never reached the researcher (issue #3529, item
 * 13, measured at claude.ai and in Desktop Chat). It says the call did not run
 * and what to do next, since a model shown only an outage guessed at a sign-in
 * problem.
 */
export const AUTHORIZATION_UNAVAILABLE_MESSAGE =
  "The server could not check this call just now, so it did not run. " +
  "This is a temporary problem on the server, not a sign-in problem. " +
  "Wait a moment and send the same call again.";

/** What `lookupConnector` returns for an admitted connector token. */
export interface ConnectorCaller {
  /** `users.id`. */
  userId: string;
  /** The DECRYPTED FamilySearch access token — never the connector token. */
  familySearchToken: string;
}

export interface ToolServerOptions {
  /** The process-wide config (~/.familysearch-mcp/config.json or the hosted
   *  equivalent) every request's bearer principal is built over. */
  baseConfig: AppConfig;
  /**
   * Look up a connector token by the lowercase hex sha256 of its value, or
   * `null` for anything not admitted (self-hosted beta E1). Injected, not
   * imported: this module loads no backend, so the unit test supplies a double
   * and never pulls in `pg`. A throw is never an admission.
   */
  lookupConnector: (tokenSha256: string) => Promise<ConnectorCaller | null>;
  /**
   * The web tier's OAuth issuer, byte for byte. The protected-resource metadata
   * and the `WWW-Authenticate: resource_metadata=` URL are built from it, NEVER
   * from the request's `Host`, which a caller controls. Absent, the metadata
   * route answers 404 and a 401 carries a bare `Bearer`.
   */
  issuer?: string;
  /** Whether the backend behind `lookupConnector` can serve a call. Absent,
   *  `/healthz` answers 200 without `checks`. */
  checkReady?: () => Promise<ReadyReport>;
}

/** `/healthz`: 200 or 503 from the report, the same body shape either way. A
 *  probe that rejects or outlives HEALTHZ_TIMEOUT_MS is a 503 with no `checks`,
 *  never a 500. */
async function handleHealthz(res: http.ServerResponse, options: ToolServerOptions): Promise<void> {
  const tools = allToolSchemas.length;
  if (!options.checkReady) {
    sendJson(res, 200, { ok: true, tools });
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), HEALTHZ_TIMEOUT_MS);
  });
  let report: ReadyReport | undefined;
  try {
    report = await Promise.race([options.checkReady(), expired]);
  } catch {
    report = undefined;
  } finally {
    clearTimeout(timer);
  }
  if (!report) {
    sendJson(res, 503, { ok: false, tools });
    return;
  }
  sendJson(res, report.ok ? 200 : 503, { ok: report.ok, tools, checks: report.checks });
}

/** The sha256 a connector token is looked up by, matching
 *  `connector_tokens.token_sha256`: lowercase hex of the UTF-8 value. */
function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

type BodyRead =
  | { kind: "ok"; value: unknown }
  | { kind: "too_large" }
  | { kind: "malformed" };

/**
 * Read the body ONCE, under the cap, and parse it.
 *
 * Once, because a stream already consumed cannot be read again — the parsed
 * value is handed to `transport.handleRequest(req, res, parsedBody)`, which the
 * SDK substitutes for its own read. Under the cap because this runs before any
 * tool.
 */
async function readBody(req: http.IncomingMessage): Promise<BodyRead> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    // Checked as it arrives, not after: the point is to stop reading, not to
    // buffer an abusive body and then complain about it.
    if (total > MAX_BODY_BYTES) return { kind: "too_large" };
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return { kind: "ok", value: undefined };
  try {
    return { kind: "ok", value: JSON.parse(text) };
  } catch {
    return { kind: "malformed" };
  }
}

/**
 * The config a connector caller acts under.
 *
 * Built from an explicit ALLOW-LIST of operator settings, never by spreading
 * `baseConfig`, so a per-user setting added to the tools tier's config never
 * reaches every patron by default.
 *
 * The line is: settings that describe the DEPLOYMENT are shared; a credential
 * that identifies a PERSON is not. `matcherApiKey` and `matcherUrl` are on the
 * shared side deliberately — they are this server's own credential to a
 * sibling service, like `wikiApiUrl`, not anything belonging to the caller.
 */
export function connectorConfig(baseConfig: AppConfig, caller: ConnectorCaller): AppConfig {
  return {
    // Deployment-level, shared by every caller.
    wikiApiUrl: baseConfig.wikiApiUrl,
    popStatsUrl: baseConfig.popStatsUrl,
    webPublicUrl: baseConfig.webPublicUrl,
    matcher: baseConfig.matcher,
    matcherUrl: baseConfig.matcherUrl,
    matcherApiKey: baseConfig.matcherApiKey,
  };
}

/** True for a `tools/call` REQUEST that names a tool: the only body that
 *  takes a user's slot. A notification (no `id`) is never answered and a call
 *  with no tool name runs no tool, so neither waits behind the user's calls. */
function isToolsCall(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const msg = body as { method?: unknown; id?: unknown; params?: unknown };
  if (msg.method !== "tools/call" || msg.id === undefined || msg.id === null) return false;
  return typeof (msg.params as { name?: unknown } | null | undefined)?.name === "string";
}

/**
 * Refuse a CONNECTOR request for a reason that is not the caller's sign-in.
 *
 * A `tools/call` is answered 200 with an `isError` result carrying `message`,
 * so the text reaches the model and the card as any tool's error does. Anything
 * else (`initialize`, `tools/list`, a notification) has no tool result to carry
 * a message, so it keeps the HTTP status and body. Never used for a 401, which
 * must stay HTTP: that status is what makes Claude offer Reconnect.
 */
function refuseConnectorCall(
  res: http.ServerResponse,
  body: unknown,
  status: number,
  httpBody: unknown,
  message: string,
): void {
  if (!isToolsCall(body)) {
    sendJson(res, status, httpBody);
    return;
  }
  sendJson(res, 200, {
    jsonrpc: "2.0",
    id: (body as { id: string | number }).id,
    result: { content: [{ type: "text", text: message }], isError: true },
  });
}

/**
 * The tool a body names, for the log line only. `-` when it names none.
 *
 * SANITIZED, because this is the only caller-controlled field on E1's audit
 * line and that line is newline-delimited `key=value`. The SDK types a tool
 * name as a plain string, so a newline survives parsing, and an admitted
 * caller could otherwise end the real record early and append a second,
 * fully-formed `ev=tool_call` attributed to another user id. Every other field
 * on the line is server- or database-sourced.
 *
 * Anything outside a tool name's own alphabet becomes `?`, so the value stays
 * one token on one line and is never silently dropped.
 */
export function toolNameOf(body: unknown): string {
  if (typeof body !== "object" || body === null) return "-";
  const msg = body as { method?: unknown; params?: unknown };
  const named =
    msg.method === "tools/call"
      ? (msg.params as { name?: unknown } | undefined)?.name
      : msg.method;
  if (typeof named !== "string" || named === "") return "-";
  // A tool name is `[a-z_]`, and a JSON-RPC method adds `/`; cap the length so
  // a long value cannot push the rest of the line out of a log viewer.
  return named.slice(0, 64).replace(/[^A-Za-z0-9_./-]/g, "?");
}

/**
 * Which of a call's FamilySearch statuses the audit line keeps.
 *
 * The FIRST failing one, not the last written. One tool makes many
 * FamilySearch requests -- `person_read` fans out over relatives --
 * so last-write-wins would let any
 * later 200 erase a 401 from partway through, and because those requests run
 * concurrently, which status survived would be a race rather than a fact.
 * This line is how an operator sees that a user's FamilySearch session has
 * ended, so the refusal is the part worth keeping. A `"timeout"` is a failure
 * like any 4xx or 5xx.
 */
export function keptFamilySearchStatus(
  current: FamilySearchStatus | null,
  next: FamilySearchStatus,
): FamilySearchStatus {
  if (current === null) return next;
  // A failure already recorded stands; a first failure replaces a success.
  if (isFailedStatus(current)) return current;
  return isFailedStatus(next) ? next : current;
}

function isFailedStatus(status: FamilySearchStatus): boolean {
  return status === "timeout" || status >= 400;
}

/** `<issuer>/.well-known/oauth-protected-resource/mcp`, the URL a 401 names. */
function resourceMetadataUrl(issuer: string): string {
  return `${issuer.replace(/\/$/, "")}/.well-known/oauth-protected-resource${MCP_PATH}`;
}

/** 401 with `WWW-Authenticate`. With no issuer configured the challenge is a
 *  bare `Bearer`, since there is no metadata document to point at.
 *
 *  With one, it is the challenge Claude was measured against (the connector
 *  probe, issue #3529): `resource_metadata` and `scope` always, and
 *  `error="invalid_token"` only when a token was sent and refused (RFC 6750
 *  3.1: a request with no token gets no error code). That last part is what
 *  tells a client its token is dead, so it signs in again instead of treating
 *  the server as unreachable. `resource_metadata` stays first on the no-token
 *  form: `malachi.sh`'s check matches it there. */
function sendUnauthorized(
  res: http.ServerResponse,
  options: ToolServerOptions,
  tokenRefused: boolean,
): void {
  const challenge = options.issuer
    ? `Bearer ${tokenRefused ? 'error="invalid_token", ' : ""}` +
      `resource_metadata="${resourceMetadataUrl(options.issuer)}", scope="${CONNECTOR_SCOPE}"`
    : "Bearer";
  res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": challenge });
  res.end(JSON.stringify(UNAUTHORIZED));
}

async function handleMcpPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: ToolServerOptions,
): Promise<void> {
  // Read ONCE, under the cap: a batch has to be refused before any tool runs,
  // and that means parsing the body here. The parsed value is handed to the
  // transport below, which uses it instead of reading the stream again.
  const body = await readBody(req);
  if (body.kind === "too_large") {
    sendJson(res, 413, BODY_TOO_LARGE);
    return;
  }
  if (body.kind === "malformed") {
    sendJson(res, 400, MALFORMED_BODY);
    return;
  }
  if (Array.isArray(body.value)) {
    sendJson(res, 400, BATCH_NOT_SUPPORTED);
    return;
  }

  const disconnected = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) disconnected.abort();
  });

  let familySearchStatus: FamilySearchStatus | null = null;
  const recordFamilySearchStatus = (status: FamilySearchStatus): void => {
    familySearchStatus = keptFamilySearchStatus(familySearchStatus, status);
  };

  const bearer = bearerFromHeaders(req.headers);
  let caller: ConnectorCaller | null = null;
  if (bearer !== "") {
    try {
      caller = await options.lookupConnector(sha256Hex(bearer));
    } catch (error) {
      // Never an admission. The token was not checked, so the answer carries
      // nothing but the outage.
      process.stderr.write(`ev=tool_authorize_failed error=${errorLabel(error)} surface=connector\n`);
      refuseConnectorCall(res, body.value, 503, AUTHORIZATION_UNAVAILABLE, AUTHORIZATION_UNAVAILABLE_MESSAGE);
      return;
    }
  }
  if (!caller) {
    // One body for every reason: no token, expired, ended grant, blocked
    // user, no FamilySearch token, or one that will not decrypt.
    process.stderr.write("ev=tool_refused reason=no_connector_token surface=connector\n");
    sendUnauthorized(res, options, bearer !== "");
    return;
  }
  const userId = caller.userId;
  const tokenSha256 = sha256Hex(bearer);

  let principal: Principal = connectorPrincipal({
    accessToken: caller.familySearchToken,
    userId,
    config: connectorConfig(options.baseConfig, caller),
    recordFamilySearchStatus,
  });

  const run = async (): Promise<void> => {
    const server = createServer(principal);
    // Stateless: the SDK refuses to reuse a transport across requests, and one
    // Server per POST is what binds the principal to exactly this request.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      // The pre-read body, since the stream is already consumed.
      await transport.handleRequest(req, res, body.value);
    } finally {
      await server.close();
      // One line per call (E1): the user, the tool, and any FamilySearch status.
      // Never the token or its hash.
      process.stderr.write(
        `ev=tool_call surface=connector user_id=${userId} ` +
          `tool=${toolNameOf(body.value)} fs_status=${familySearchStatus ?? "-"}\n`,
      );
    }
  };

  if (!isToolsCall(body.value)) {
    await run();
    return;
  }

  /**
   * A call that waited for its slot was admitted before it queued, so look its
   * token up again before it runs. A user blocked, or a grant ended, while it
   * waited is refused exactly as at the door: S2's delete script blocks first and
   * relies on the next call being refused. The FamilySearch token and config
   * come from the fresh lookup, since the web tier may have replaced the token
   * meanwhile. False when the call was answered here.
   */
  const stillAdmitted = async (): Promise<boolean> => {
    let again: ConnectorCaller | null;
    try {
      again = await options.lookupConnector(tokenSha256);
    } catch (error) {
      process.stderr.write(`ev=tool_authorize_failed error=${errorLabel(error)} surface=connector\n`);
      refuseConnectorCall(res, body.value, 503, AUTHORIZATION_UNAVAILABLE, AUTHORIZATION_UNAVAILABLE_MESSAGE);
      return false;
    }
    if (!again || again.userId !== userId) {
      process.stderr.write("ev=tool_refused reason=no_connector_token surface=connector\n");
      // Always a token that was admitted and is now refused.
      sendUnauthorized(res, options, true);
      return false;
    }
    principal = connectorPrincipal({
      accessToken: again.familySearchToken,
      userId: again.userId,
      config: connectorConfig(options.baseConfig, again),
      recordFamilySearchStatus,
    });
    return true;
  };

  // E4, per user: the slot is released however `run` ends, a throw included.
  let hungUp = false;
  const ran = await runWithUserCallSlot(userId, disconnected.signal, async (waited) => {
    if (waited && !(await stillAdmitted())) return;
    // The client may have hung up during that second lookup.
    if (disconnected.signal.aborted) {
      hungUp = true;
      return;
    }
    await run();
  });
  if (!ran || hungUp) {
    // The client hung up while the call waited, so there is no one to answer
    // and nothing ran. One line, so the call is not missing from the log.
    process.stderr.write(
      `ev=tool_abandoned surface=connector user_id=${userId} tool=${toolNameOf(body.value)}\n`,
    );
  }
}

async function route(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: ToolServerOptions,
): Promise<void> {
  const { pathname } = new URL(req.url ?? "/", "http://localhost");
  if (pathname === HEALTHZ_PATH && req.method === "GET") {
    await handleHealthz(res, options);
    return;
  }
  if (pathname === PRM_PATH && req.method === "GET") {
    // Built from the configured issuer, NEVER from the request's Host, which a
    // caller controls — a forged Host here would point clients at an
    // attacker's authorization server. Unset, there is no document to serve
    // and the 401 carries a bare `Bearer` to match.
    if (!options.issuer) {
      sendJson(res, 404, NOT_FOUND);
      return;
    }
    const issuer = options.issuer.replace(/\/$/, "");
    sendJson(res, 200, {
      resource: `${issuer}${MCP_PATH}`,
      authorization_servers: [issuer],
      scopes_supported: [CONNECTOR_SCOPE],
      bearer_methods_supported: ["header"],
    });
    return;
  }
  if (pathname === LIVEZ_PATH && req.method === "GET") {
    sendJson(res, 200, { ok: true, tools: allToolSchemas.length });
    return;
  }
  if (pathname !== MCP_PATH) {
    sendJson(res, 404, NOT_FOUND);
    return;
  }
  if (req.method !== "POST") {
    // Answered here, before any transport exists: in stateless mode the SDK
    // would hold a GET + text/event-stream open as an SSE stream pinned to a
    // per-request Server, and answer DELETE with 200.
    res.writeHead(405, { Allow: "POST", "Content-Type": "application/json" });
    res.end(JSON.stringify(METHOD_NOT_ALLOWED));
    return;
  }
  await handleMcpPost(req, res, options);
}

/** The node:http request listener: `/healthz`, `/livez` (GET only), `/mcp` (POST only), 404 elsewhere. */
export function createToolServer(options: ToolServerOptions): RequestListener {
  return (req, res) => {
    route(req, res, options).catch((error: unknown) => {
      console.error("tool server request failed:", error instanceof Error ? error.message : error);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendJson(res, 500, { error: "Internal server error" });
    });
  };
}

export interface StartHttpServerOptions extends ToolServerOptions {
  host: string;
  port: number;
}

/** Resolves once listening; `port: 0` binds a free port (read it from `address()`). */
export function startHttpServer(options: StartHttpServerOptions): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(
      createToolServer({
        baseConfig: options.baseConfig,
        lookupConnector: options.lookupConnector,
        issuer: options.issuer,
        checkReady: options.checkReady,
      }),
    );
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
