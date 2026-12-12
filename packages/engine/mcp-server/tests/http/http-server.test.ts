import { createHash } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from "vitest";
import type { Server as HttpServer } from "node:http";

// Acceptance check for D16 (items 1, 3, 4, 5) and the connector door (E1): the
// tool server over Streamable HTTP, started in-process on port 0 and driven with
// the SDK's own client transport. The token lookup is a double, so no database
// is needed; tests/http/http-server-pg.test.ts runs the door against Postgres.

// Item 4 needs to see what reaches upstream. Every tool's external call goes
// through utils/http.ts (tests/packaging/no-bare-fetch.test.ts), so mocking
// its two fetchers is enough to capture the Authorization header each
// concurrent request carried. `vi.mock` is hoisted above the imports below, so
// the server module — and every tool it pulls in — binds the mock.
const upstream = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; authorization: string | undefined }>,
  /** E4 holds a request here before it is answered. */
  hold: null as null | ((url: string) => Promise<void>),
}));

vi.mock("../../src/utils/http.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/http.js")>();
  const capture = async (url: string | URL, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    upstream.calls.push({ url: String(url), authorization: headers.get("authorization") ?? undefined });
    if (upstream.hold) await upstream.hold(String(url));
    return new Response("{}", { status: 401, statusText: "Unauthorized" });
  };
  return { ...actual, fetchWithRetry: capture, fetchWithTimeout: capture };
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  __resetUserLimitsForTests,
  __userLimitsStateForTests,
  USER_CALL_CAP,
} from "../../src/utils/user-limits.js";
import {
  HEALTHZ_TIMEOUT_MS,
  MAX_BODY_BYTES,
  connectorConfig,
  keptFamilySearchStatus,
  toolNameOf,
  PRM_PATH,
  AUTHORIZATION_UNAVAILABLE_MESSAGE,
  CONNECTOR_SCOPE,
  startHttpServer,
  type ReadyReport,
} from "../../src/http-server.js";
import { allToolSchemas } from "../../src/tool-schemas.js";
import { HOSTED_REAUTH_INSTRUCTION, getMatcherSettings } from "../../src/auth/config.js";
import { connectorPrincipal } from "../../src/auth/principal.js";
import type { AppConfig } from "../../src/types/auth.js";
import { configFromEnv } from "../../src/hosted-config-env.js";
import { CONNECTOR_REFUSAL_NOTE } from "../../src/tool-result.js";

let server: HttpServer;
let base: string;
const clients: Client[] = [];
// Every HTTP exchange the SDK client made, so item 1 can show the 405 arrived.
const exchanges: Array<{ method: string; path: string; status: number }> = [];

/**
 * A client. With no headers it presents the TEST CONNECTOR TOKEN, because a
 * request with no connector token is a 401 (E1). Pass headers to override; pass
 * {} for a genuinely anonymous client.
 */
async function connect(headers?: Record<string, string>, url: string = base): Promise<Client> {
  const client = new Client({ name: "http-server-test", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: headers ?? connectorHeaders() },
    fetch: async (url, init) => {
      const res = await fetch(url, init);
      exchanges.push({
        method: init?.method ?? "GET",
        path: new URL(String(url)).pathname,
        status: res.status,
      });
      return res;
    },
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ type: string; text?: string }>)
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("");
}

// Connector doubles (self-hosted beta E1). This module loads no backend, so
// these stand in for the Postgres lookup the entrypoint wires. Every case must
// present a token; a request with none is a 401, which is the point.
export const TEST_CONNECTOR_TOKEN = "connector-token-for-tests";
export const TEST_USER_ID = "u_test";

/** Connector tokens this double admits, each mapping to its own user AND its
 *  own decrypted FamilySearch token. Two of them, so item 4 can show the
 *  per-request principal is built from the LOOKUP, not from the header. */
const CONNECTOR_USERS: Record<string, { userId: string; familySearchToken: string }> = {
  [TEST_CONNECTOR_TOKEN]: { userId: TEST_USER_ID, familySearchToken: "fs-access-token" },
  "connector-token-A": { userId: "u_A", familySearchToken: "fs-tok-A" },
  "connector-token-B": { userId: "u_B", familySearchToken: "fs-tok-B" },
};
const lookupConnector = vi.fn(async (tokenSha256: string) => {
  for (const [token, who] of Object.entries(CONNECTOR_USERS)) {
    if (createHash("sha256").update(token, "utf8").digest("hex") === tokenSha256) {
      return { ...who };
    }
  }
  return null;
});
/** The headers a connector request carries. */
function connectorHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${TEST_CONNECTOR_TOKEN}`, ...extra };
}

beforeAll(async () => {
  server = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    baseConfig: {},
    lookupConnector,
  });
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("server did not bind a port");
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("tool server over Streamable HTTP", () => {
  it("1. tools/list is exactly allToolSchemas, and still works after the post-initialize GET got 405", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(allToolSchemas.map((s) => s.name).sort());

    // The SDK client opens its server-push GET after `notifications/initialized`
    // is accepted (fire-and-forget), so wait for that exchange to be recorded.
    await vi.waitFor(() => {
      expect(exchanges.some((e) => e.method === "GET" && e.path === "/mcp")).toBe(true);
    });
    const gets = exchanges.filter((e) => e.method === "GET" && e.path === "/mcp");
    expect(gets.map((e) => e.status)).toEqual(gets.map(() => 405));

    const again = await client.listTools();
    expect(again.tools.length).toBe(allToolSchemas.length);
  });

  it("2b. a connector call's tools run", async () => {
    const client = await connect();
    // source_screen takes no project: it goes to FamilySearch, never to a store.
    await client.callTool({ name: "source_screen", arguments: { personId: "I1" } });

    const converted = await client.callTool({
      name: "convert_calendar",
      arguments: { date: { year: 1750, month: 2, day: 10 }, corrections: { osNsYear: true } },
    });
    expect(converted.isError ?? false).toBe(false);
    expect(JSON.parse(textOf(converted)).ok).toBe(true);
  });

  it("2c. a refusal reaches a connector caller as an ordinary result with a note", async () => {
    // In chat a result marked isError is a red error box in front of the user, and a
    // refusal is the tools working (lead, 2026-11-26).
    const connector = await connect();

    // A tool's own refusal: { ok: false, errors }.
    const write = await connector.callTool({ name: "source_screen", arguments: { personId: "" } });
    expect(write.isError ?? false).toBe(false);
    const refused = JSON.parse(textOf(write));
    expect(Object.keys(refused)[0]).toBe("refused");
    expect(refused.refused).toBe(CONNECTOR_REFUSAL_NOTE);
    expect(refused.ok).toBe(false);
    expect(refused.errors.length).toBeGreaterThan(0);

    // The dispatcher's own refusal: an argument that is not a parameter.
    const stray = await connector.callTool({ name: "auth_status", arguments: { bogus: 1 } });
    expect(stray.isError ?? false).toBe(false);
    const strayBody = JSON.parse(textOf(stray));
    expect(strayBody.refused).toBe(CONNECTOR_REFUSAL_NOTE);
    expect(strayBody.error).toContain("bogus");
  });

  it("3. a FamilySearch token the upstream refuses gets the connector's sign-in message, never the desktop's or the worker's", async () => {
    // Self-hosted beta E3: a tool error the model relays, and the connector
    // stays connected. This server has no public URL, so the message names the
    // site; the next test shows the link.
    const client = await connect();
    const result = await client.callTool({
      name: "record_read",
      arguments: { recordId: "QVS9-DHDB" },
    });
    expect(result.isError).toBe(true);
    const body = JSON.parse(textOf(result)) as { error: string };
    expect(body.error).toBe(
      "FamilySearch session not accepted. Sign in again at the Genealogy Research site, " +
        'then come back here and say "continue". Nothing is lost.',
    );
    expect(body.error).not.toBe(HOSTED_REAUTH_INSTRUCTION);
    expect(body.error).not.toContain("Call the login tool");
    expect(body.error).not.toContain("not logged in");
  });

  it("3b. with a public URL the message carries the web tier's sign-in link, and login names the same one", async () => {
    const linked = await startHttpServer({
      host: "127.0.0.1",
      port: 0,
      baseConfig: { webPublicUrl: "https://beta.example/" },
      lookupConnector,
    });
    const address = linked.address();
    if (!address || typeof address !== "object") throw new Error("server did not bind a port");
    try {
      const client = await connect(undefined, `http://127.0.0.1:${address.port}`);
      const refused = await client.callTool({
        name: "record_read",
        arguments: { recordId: "QVS9-DHDB" },
      });
      expect(refused.isError).toBe(true);
      expect((JSON.parse(textOf(refused)) as { error: string }).error).toBe(
        "FamilySearch session not accepted. Sign in again at https://beta.example/auth/familysearch/login, " +
          'then come back here and say "continue". Nothing is lost.',
      );
      // The connector is still connected: the next call on the same client runs.
      const login = await client.callTool({ name: "login", arguments: {} });
      expect(textOf(login)).toContain("https://beta.example/auth/familysearch/login");
      expect(textOf(login)).not.toContain("Reconnect button");

      const status = JSON.parse(textOf(await client.callTool({ name: "auth_status", arguments: {} })));
      expect(status).toMatchObject({
        loggedIn: false,
        accountId: TEST_USER_ID,
        signInUrl: "https://beta.example/auth/familysearch/login",
      });
    } finally {
      linked.closeAllConnections();
      await new Promise<void>((resolve) => linked.close(() => resolve()));
    }
  });

  it("4. two concurrent connector calls each reach upstream with their OWN FamilySearch token, never the connector token", async () => {
    // Was: the header's bearer reaches upstream. On the connector door the
    // header carries the CONNECTOR token, which authenticates the caller to us
    // and means nothing to FamilySearch -- the token that goes upstream is the
    // decrypted one the lookup returned. So this now proves two things at once:
    // the principal is per request, and the connector token never leaves.
    upstream.calls.length = 0;
    const [a, b] = await Promise.all([
      connect({ Authorization: "Bearer connector-token-A" }),
      connect({ Authorization: "Bearer connector-token-B" }),
    ]);
    const [ra, rb] = await Promise.all([
      a.callTool({ name: "record_read", arguments: { recordId: "QVS9-DHDB" } }),
      b.callTool({ name: "record_read", arguments: { recordId: "QVS9-DHDB" } }),
    ]);
    // The mocked upstream answers 401, which record_read reports as an error —
    // what matters is which token each request carried there.
    expect(ra.isError).toBe(true);
    expect(rb.isError).toBe(true);
    const seen = upstream.calls.map((c) => c.authorization);
    expect(seen.filter((h) => h === "Bearer fs-tok-A")).toHaveLength(1);
    expect(seen.filter((h) => h === "Bearer fs-tok-B")).toHaveLength(1);
    expect(seen).toHaveLength(2);
    // The thing that must never happen.
    expect(seen.some((h) => h?.includes("connector-token"))).toBe(false);
    for (const call of upstream.calls) {
      expect(call.url).toMatch(/familysearch\.org/);
    }
  });

  describe("E1. the connector door", () => {
    const rpc = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify(body),
      });
    const call = (name: string, args: Record<string, unknown>) => ({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    });

    it("no bearer at all is a 401 carrying WWW-Authenticate, not a 403", async () => {
      const res = await rpc(call("convert_calendar", {}));
      expect(res.status).toBe(401);
      // No issuer is configured on this server, so the challenge is bare.
      expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
      await res.text();
    });

    it("an unknown connector token is a 401 with the SAME body as no token", async () => {
      const [none, unknown] = await Promise.all([
        rpc(call("convert_calendar", {})),
        rpc(call("convert_calendar", {}), { Authorization: "Bearer nope-not-a-token" }),
      ]);
      expect(unknown.status).toBe(401);
      // One body for every reason, so a caller learns nothing about which
      // check failed -- expired, ended, blocked and undecryptable included.
      expect(await unknown.json()).toEqual(await none.json());
    });

    it.each([
      ["a string", "not-an-object"],
      ["a number", 7],
      ["a boolean", true],
    ])("arguments that are %s are not a 500", async (_label, args) => {
      const res = await rpc(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "convert_calendar", arguments: args } },
        connectorHeaders(),
      );
      expect(res.status).not.toBe(500);
      await res.text();
    });

    it("a JSON-RPC batch is refused before any tool runs", async () => {
      const res = await rpc([call("convert_calendar", {}), call("convert_calendar", {})], connectorHeaders());
      expect(res.status).toBe(400);
      expect((await res.json()).error.message).toMatch(/batch is not supported/);
    });

    it("a body over the cap is 413, and one at the largest measured real body is admitted", async () => {
      // Both directions: a cap set too low 413s real calls with every other
      // test green. The measured largest real body is 53,329 bytes.
      const overCap = await rpc(
        call("convert_calendar", { pad: "x".repeat(MAX_BODY_BYTES + 1) }),
        connectorHeaders(),
      );
      expect(overCap.status).toBe(413);
      await overCap.text();

      const realistic = await rpc(call("convert_calendar", { pad: "x".repeat(60_000) }), connectorHeaders());
      expect(realistic.status).toBe(200);
      await realistic.text();
    });

    it("serves no protected-resource metadata with no issuer configured, and the 401 is bare", async () => {
      const res = await fetch(`${base}${PRM_PATH}`);
      expect(res.status).toBe(404);
      await res.text();
      // The two agree: nothing to point at, so nothing is pointed at.
      const refused = await rpc(call("convert_calendar", {}));
      expect(refused.headers.get("WWW-Authenticate")).toBe("Bearer");
      await refused.text();
    });

    it("serves the metadata from the ISSUER, not the request's Host, and the 401 points at it", async () => {
      const issuer = "https://beta.example";
      const withIssuer = await startHttpServer({
        host: "127.0.0.1",
        port: 0,
        baseConfig: {},
        lookupConnector,
        issuer,
      });
      const addr = withIssuer.address();
      if (!addr || typeof addr !== "object") throw new Error("no port");
      const url = `http://127.0.0.1:${addr.port}`;
      try {
        const res = await fetch(`${url}${PRM_PATH}`, {
          // A forged Host must change nothing: deriving the issuer from it
          // would let a caller point clients at their own authorization server.
          headers: { Host: "evil.example" },
        });
        expect(res.status).toBe(200);
        // The shape Claude signed in against (the connector probe, issue #3529).
        expect(await res.json()).toEqual({
          resource: `${issuer}/mcp`,
          authorization_servers: [issuer],
          scopes_supported: [CONNECTOR_SCOPE],
          bearer_methods_supported: ["header"],
        });

        const post = (headers: Record<string, string>) =>
          fetch(`${url}/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
            body: JSON.stringify(call("convert_calendar", {})),
          });
        // No token: no error code (RFC 6750 3.1), and the URL the challenge
        // names is the one just served.
        const noToken = await post({});
        expect(noToken.status).toBe(401);
        expect(noToken.headers.get("WWW-Authenticate")).toBe(
          `Bearer resource_metadata="${issuer}${PRM_PATH}", scope="${CONNECTOR_SCOPE}"`,
        );
        await noToken.text();
        // A token that was sent and refused says so: this is what tells Claude
        // to offer Reconnect rather than report the server unreachable.
        const refused = await post({ Authorization: "Bearer not-a-token-this-server-issued" });
        expect(refused.status).toBe(401);
        expect(refused.headers.get("WWW-Authenticate")).toBe(
          `Bearer error="invalid_token", resource_metadata="${issuer}${PRM_PATH}", scope="${CONNECTOR_SCOPE}"`,
        );
        await refused.text();
        // An admitted token is still admitted on this server.
        const admitted = await post(connectorHeaders());
        expect(admitted.status).toBe(200);
        await admitted.text();
      } finally {
        withIssuer.closeAllConnections();
        await new Promise<void>((r) => withIssuer.close(() => r()));
      }
    });

    it("logs one line per call with the user, the tool and the FamilySearch status — and no token", async () => {
      // A recorder that is never wired and one that works produce the SAME
      // door output: an absent field. This is the only test that reads the
      // line the door actually writes.
      const lines: string[] = [];
      const write = process.stderr.write.bind(process.stderr);
      const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
        lines.push(String(chunk));
        return true;
      }) as typeof process.stderr.write);
      let line: string | undefined;
      try {
        // record_read reaches FamilySearch; the mocked upstream answers 401.
        const res = await rpc(
          call("record_read", { recordId: "QVS9-DHDB" }),
          connectorHeaders(),
        );
        await res.text();
        // The door writes this line in handleMcpPost's `finally`, which runs
        // AFTER the response is sent — so reading it straight after the body
        // is a race, and restoring the spy there loses the line entirely.
        await vi.waitFor(() => {
          line = lines.find((l) => l.startsWith("ev=tool_call"));
          expect(line, lines.join("")).toBeDefined();
        });
      } finally {
        spy.mockRestore();
        void write;
      }
      expect(line).toContain("surface=connector");
      expect(line).toContain(`user_id=${TEST_USER_ID}`);
      expect(line).toContain("tool=record_read");
      expect(line).toContain("fs_status=401");
      // Never the bearer or its hash.
      expect(line).not.toContain(TEST_CONNECTOR_TOKEN);
      expect(line).not.toContain(
        createHash("sha256").update(TEST_CONNECTOR_TOKEN, "utf8").digest("hex"),
      );
    });

    it("an admitted caller cannot forge a second audit record through the tool name", async () => {
      // The tool name is the ONLY caller-controlled field on this line, and the
      // line is newline-delimited `key=value`. The SDK types a tool name as a
      // plain string, so a newline survives parsing; unsanitized it would end
      // the real record early and append a complete second one attributed to
      // whatever user id the caller chose.
      const forged =
        'convert_calendar\nev=tool_call surface=worker user_id=victim tool=record_read fs_status=200';
      const lines: string[] = [];
      const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
        lines.push(String(chunk));
        return true;
      }) as typeof process.stderr.write);
      let written: string[] = [];
      try {
        const res = await rpc(call(forged, {}), connectorHeaders());
        await res.text();
        await vi.waitFor(() => {
          written = lines.join("").split("\n").filter((l) => l.startsWith("ev=tool_call"));
          expect(written.length, lines.join("")).toBeGreaterThan(0);
        });
      } finally {
        spy.mockRestore();
      }
      // Exactly one record, and it is not the caller's.
      expect(written).toHaveLength(1);
      expect(written[0]).toContain(`user_id=${TEST_USER_ID}`);
      expect(written[0]).not.toContain("user_id=victim");
      expect(written[0]).not.toContain("surface=worker");
    });

    it("toolNameOf keeps a real name and neutralizes anything that is not one", () => {
      expect(toolNameOf({ method: "tools/call", params: { name: "record_read" } })).toBe("record_read");
      expect(toolNameOf({ method: "initialize" })).toBe("initialize");
      expect(toolNameOf({ method: "tools/call", params: {} })).toBe("-");
      expect(toolNameOf({ method: "tools/call", params: { name: 7 } })).toBe("-");
      expect(toolNameOf(null)).toBe("-");
      // The injection shapes, on both the tool name and the bare method.
      expect(toolNameOf({ method: "tools/call", params: { name: "a\nev=tool_call" } })).not.toContain("\n");
      expect(toolNameOf({ method: "a\rb" })).not.toContain("\r");
      // Long values are capped rather than allowed to swamp the line.
      expect(toolNameOf({ method: "tools/call", params: { name: "x".repeat(500) } })).toHaveLength(64);
    });

    it("the audit line keeps the FIRST failing FamilySearch status, not the last", () => {
      // A tool makes many FamilySearch requests, concurrently, so last-write
      // -wins makes the recorded status a race. An operator reads this value to
      // see that a session has ended.
      expect(keptFamilySearchStatus(null, 200)).toBe(200);
      expect(keptFamilySearchStatus(null, 401)).toBe(401);
      // The 401 survives every later success — this is the case that regressed.
      expect(keptFamilySearchStatus(401, 200)).toBe(401);
      expect(keptFamilySearchStatus(401, 403)).toBe(401);
      // A success gives way to the first failure.
      expect(keptFamilySearchStatus(200, 401)).toBe(401);
      // Among successes the first still stands; only a failure displaces one.
      expect(keptFamilySearchStatus(200, 204)).toBe(200);
      // A timeout is a failure: it displaces a success and is never displaced.
      expect(keptFamilySearchStatus(200, "timeout")).toBe("timeout");
      expect(keptFamilySearchStatus("timeout", 200)).toBe("timeout");
      expect(keptFamilySearchStatus("timeout", 403)).toBe("timeout");
      expect(keptFamilySearchStatus(403, "timeout")).toBe(403);
    });

    it("builds a connector caller's config from the allow-list, never by spreading the base", () => {
      // A setting the tools tier holds that is not on the allow-list never reaches a patron.
      const base = {
        wikiApiUrl: "https://wiki.example",
        matcherUrl: "https://matcher.example",
        matcherApiKey: "matcher-key",
        treeFixture: { sentinel: "operator-only-sentinel" },
      } as AppConfig;
      const config = connectorConfig(base, { userId: "u_1", familySearchToken: "fs" });
      expect(JSON.stringify(config)).not.toContain("operator-only-sentinel");
      // Deployment-level settings ARE shared: this server's own credential to
      // a sibling service is not the caller's, like wikiApiUrl.
      expect(config.wikiApiUrl).toBe("https://wiki.example");
      expect(config.matcherApiKey).toBe("matcher-key");
    });

    it("leaves a connector caller on FamilySearch's matcher when the deployment names no service", async () => {
      // The config the door builds, read by the getter ranking uses. On malachi,
      // which sets no MATCHER_URL, this pair failed every ranked search.
      const caller = { userId: "u_1", familySearchToken: "fs" };
      const none = connectorPrincipal({
        accessToken: "fs",
        userId: "u_1",
        config: connectorConfig(configFromEnv({}, {}), caller),
      });
      await expect(getMatcherSettings(none)).resolves.toEqual({ backend: "familysearch" });

      const service = connectorPrincipal({
        accessToken: "fs",
        userId: "u_1",
        config: connectorConfig(
          configFromEnv({ MATCHER_URL: "https://matcher.example/", MATCHER_API_KEY: "matcher-key" }, {}),
          caller,
        ),
      });
      await expect(getMatcherSettings(service)).resolves.toEqual({
        backend: "service",
        url: "https://matcher.example",
        apiKey: "matcher-key",
      });
    });

    it("a token lookup that throws is never an admission: a tool call gets the refusal, not the tool's answer", async () => {
      lookupConnector.mockRejectedValueOnce(new Error("pool is down"));
      const res = await rpc(call("convert_calendar", { date: "1 Jan 1900" }), connectorHeaders());
      expect(res.status).toBe(200);
      const body = await res.json();
      // The refusal, not the tool's answer: the token was never checked.
      expect(body).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: AUTHORIZATION_UNAVAILABLE_MESSAGE }], isError: true },
      });
      expect(JSON.stringify(body)).not.toContain("pool is down");
    });

    it.each([
      ["initialize", { jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }],
      ["tools/list", { jsonrpc: "2.0", id: 1, method: "tools/list" }],
      ["a notification", { jsonrpc: "2.0", method: "notifications/initialized" }],
      ["a tools/call with no id", { jsonrpc: "2.0", method: "tools/call", params: { name: "convert_calendar", arguments: {} } }],
    ])("a token lookup that throws stays a 503 for %s, which has no tool result to carry a message", async (_what, body) => {
      lookupConnector.mockRejectedValueOnce(new Error("pool is down"));
      const res = await rpc(body, connectorHeaders());
      expect(res.status).toBe(503);
      const text = await res.text();
      expect(JSON.parse(text).error.message).toBe("Authorization is unavailable.");
      expect(text).not.toContain("pool is down");
    });

    it("a refused token is still a 401 over HTTP, whatever the method: that status is what offers Reconnect", async () => {
      for (const body of [call("convert_calendar", {}), { jsonrpc: "2.0", id: 1, method: "tools/list" }]) {
        const res = await rpc(body, { Authorization: "Bearer not-a-token-this-server-issued" });
        expect(res.status).toBe(401);
        expect(res.headers.get("WWW-Authenticate")).toMatch(/^Bearer/);
        await res.text();
      }
    });
  });

  it("5. /healthz is 200 with the tool count; GET (SSE accept) and DELETE on /mcp are 405 with Allow: POST", async () => {
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    const healthBody = await health.json();
    expect(healthBody).toMatchObject({ ok: true, tools: allToolSchemas.length });
    // No checkReady option: nothing was probed, so nothing is reported.
    expect(healthBody).not.toHaveProperty("checks");

    // A bare GET would get the SDK transport's 406 and prove nothing about the
    // entrypoint's guard; with the SSE accept header the transport would hold
    // a stream open, so the 405 must come from the entrypoint.
    const get = await fetch(`${base}/mcp`, { headers: { Accept: "text/event-stream" } });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    expect(await get.json()).toEqual({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    });

    const del = await fetch(`${base}/mcp`, { method: "DELETE" });
    expect(del.status).toBe(405);
    expect(del.headers.get("allow")).toBe("POST");

    const missing = await fetch(`${base}/nope`);
    expect(missing.status).toBe(404);
    const livePost = await fetch(`${base}/livez`, { method: "POST" });
    expect(livePost.status).toBe(404);
    // The page-image route went with the project store.
    const img = await fetch(`${base}/img?t=anything`);
    expect(img.status).toBe(404);
    expect(await img.json()).toEqual({ error: "Not found" });
  });

  it("5b. with checkReady, /healthz answers 200 or 503 from the report, and 503 (never 500) on a probe that rejects or never settles; /livez is 200 throughout and never probes", async () => {
    let probe: () => Promise<ReadyReport> = async () => ({ ok: true, checks: {} });
    const ready = await startHttpServer({
      host: "127.0.0.1",
      port: 0,
      baseConfig: {},
      checkReady: () => probe(),
      lookupConnector,
    });
    const address = ready.address();
    if (!address || typeof address !== "object") throw new Error("server did not bind a port");
    const url = `http://127.0.0.1:${address.port}`;
    const healthz = async (): Promise<{ status: number; body: Record<string, unknown> }> => {
      const res = await fetch(`${url}/healthz`);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const up = { ok: true };
    const down = { ok: false, error: "ECONNREFUSED" };
    try {
      probe = async () => ({ ok: true, checks: { postgres: up } });
      expect(await healthz()).toEqual({
        status: 200,
        body: { ok: true, tools: allToolSchemas.length, checks: { postgres: up } },
      });

      // A slow probe inside the deadline is still a 200.
      probe = () =>
        new Promise((resolve) => setTimeout(() => resolve({ ok: true, checks: { postgres: up } }), 300));
      expect((await healthz()).status).toBe(200);

      const checks = { postgres: down };
      probe = async () => ({ ok: false, checks });
      const r = await healthz();
      expect(r.status).toBe(503);
      expect(r.body).toEqual({ ok: false, tools: allToolSchemas.length, checks });

      // fail → ok: the next probe's answer, not a cached one.
      probe = async () => ({ ok: true, checks: { postgres: up } });
      expect((await healthz()).status).toBe(200);

      probe = async () => {
        throw new Error("postgresql://u:p@db.internal/x exploded");
      };
      const rejected = await healthz();
      expect(rejected.status).toBe(503);
      expect(rejected.body).toEqual({ ok: false, tools: allToolSchemas.length });

      // /livez never consults checkReady: 200 while the probe rejects, and while it hangs below.
      let probed = 0;
      const failingProbe = probe;
      probe = () => {
        probed += 1;
        return failingProbe();
      };
      const live = await fetch(`${url}/livez`);
      expect(live.status).toBe(200);
      expect(await live.json()).toEqual({ ok: true, tools: allToolSchemas.length });
      expect(probed).toBe(0);

      probe = () => new Promise<ReadyReport>(() => {});
      const t0 = Date.now();
      const [hung, other, liveWhileHung] = await Promise.all([
        healthz(),
        fetch(`${url}/nope`),
        fetch(`${url}/livez`),
      ]);
      // Answered at all is the property: a probe the deadline did not cut never answers
      // and hits the 10 s test timeout. Under a parallel suite the event loop lags close
      // to 3 s past the 2 s deadline, so the bound sits between the two.
      expect(Date.now() - t0).toBeLessThan(8_000);
      expect(hung.status).toBe(503);
      expect(hung.body).toEqual({ ok: false, tools: allToolSchemas.length });
      // The other routes are not held behind the probe.
      expect(other.status).toBe(404);
      expect(liveWhileHung.status).toBe(200);
    } finally {
      ready.closeAllConnections();
      await new Promise<void>((resolve) => ready.close(() => resolve()));
    }
  }, 10_000);

});

// Self-hosted beta E4, per-user half (issue #3999): at most 4 `tools/call`
// requests in flight per connector user, at the door. A call over the cap WAITS
// in FIFO order; it is never refused. Kept at the end of the file, apart from
// the cases above, because the limiter is module state shared by every request.
describe("E4. per-user limits on the connector door (#3999)", () => {
  const rpc = (body: unknown, headers: Record<string, string>, init: RequestInit = {}) =>
    fetch(`${base}/mcp`, {
      ...init,
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
    });
  const call = (name: string, args: Record<string, unknown>) => ({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  });
  const userA = { Authorization: "Bearer connector-token-A" };
  const userB = { Authorization: "Bearer connector-token-B" };
  /** A person id of its own per call, so each call's FamilySearch request is told apart. */
  const pid = (prefix: string, n: number) => `E4${prefix}-${n}`;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

  beforeEach(() => {
    __resetUserLimitsForTests();
  });
  afterEach(() => {
    upstream.hold = null;
  });

  /**
   * Every FamilySearch request for an `E4` person id is held until `open()`, then
   * 20 ms more, so calls overlap after the gate too. A request counts as inside
   * the tool while its FamilySearch request is held; `high()` is the most
   * requests that were ever inside at once. Other ids are answered at once.
   */
  function gatedReads() {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const inFlight = new Map<string, number>();
    const entered = new Set<string>();
    let high = 0;
    const insideNow = () => [...inFlight.values()].filter((count) => count > 0).length;
    upstream.hold = async (url) => {
      const id = decodeURIComponent(url).match(/E4[0-9a-z]+-\d+/)?.[0];
      if (!id) return;
      entered.add(id);
      inFlight.set(id, (inFlight.get(id) ?? 0) + 1);
      high = Math.max(high, insideNow());
      try {
        await gate;
        await new Promise((resolve) => setTimeout(resolve, 20));
      } finally {
        inFlight.set(id, inFlight.get(id)! - 1);
      }
    };
    return { open: () => open(), entered, high: () => high, insideNow };
  }

  /** User A's 12 calls, held at the gate. Resolves once every one has reached
   *  the door (the lookup runs before the slot) and had time to enter the tool
   *  if the door let it. */
  async function holdTwelve() {
    lookupConnector.mockClear();
    const gated = gatedReads();
    const ids = Array.from({ length: 12 }, (_, i) => pid("a", i));
    const answers = ids.map((personId) => rpc(call("person_read", { personId }), userA));
    await vi.waitFor(() => expect(lookupConnector).toHaveBeenCalledTimes(12));
    // Wait for the calls the door admits to reach the tool, however slow the
    // runner, then give any call it should NOT have admitted time to show up.
    await vi.waitFor(() => expect(gated.entered.size).toBeGreaterThanOrEqual(4));
    await settle();
    return { gated, answers };
  }

  /** Open the gate and read every answer, so a failed case leaves no request hanging. */
  async function release(gated: { open: () => void }, answers: Array<Promise<Response>>) {
    gated.open();
    return Promise.all(
      answers.map(async (answer) => {
        const res = await answer;
        return { status: res.status, body: await res.text() };
      }),
    );
  }

  it("12 parallel tools/call requests from one user all complete, never more than 4 running at once", async () => {
    expect(USER_CALL_CAP).toBe(4);
    const { gated, answers } = await holdTwelve();
    let done: Array<{ status: number; body: string }>;
    try {
      expect(gated.entered.size).toBe(4);
      expect(gated.insideNow()).toBe(4);
      expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 8 });
    } finally {
      done = await release(gated, answers);
    }
    for (const { status, body } of done) {
      expect(status).toBe(200);
      expect(body).toContain('"result"');
    }
    expect(gated.entered.size).toBe(12);
    expect(gated.high()).toBe(4);
    // Each call's token was looked up at the door, and the 8 that waited were
    // looked up again when their slot came.
    expect(lookupConnector).toHaveBeenCalledTimes(12 + 8);
    // Nothing running or waiting, so the user's entry is gone.
    await vi.waitFor(() => expect(__userLimitsStateForTests().users).toBe(0));
  });

  it("a second user's calls start at once while the first has 4 running and 8 waiting, and the first's tools/list is not queued", async () => {
    const { gated, answers } = await holdTwelve();
    try {
      expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 8 });
      // B's person ids are not held: these answer while A is held.
      const fromB = await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          rpc(call("person_read", { personId: `B-${i}` }), userB).then(async (res) => ({
            status: res.status,
            body: await res.text(),
          })),
        ),
      );
      for (const { status, body } of fromB) {
        expect(status).toBe(200);
        expect(body).toContain('"result"');
      }
      // A's own tools/list takes no slot, so it does not wait behind A's 8.
      const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, userA);
      expect(list.status).toBe(200);
      expect(await list.text()).toContain('"person_warnings"');
      // Nor does a tools/call that can run no tool: a notification (no id),
      // which is never answered, and a request with no tool name.
      const notification = await rpc(
        { jsonrpc: "2.0", method: "tools/call", params: { name: "person_warnings", arguments: {} } },
        userA,
      );
      expect(notification.status).toBe(202);
      await notification.text();
      const nameless = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call" }, userA);
      expect(nameless.status).toBe(200);
      expect(await nameless.text()).toContain('"error"');
      expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 8 });
      expect(gated.entered.size).toBe(4);
    } finally {
      await release(gated, answers);
    }
    await vi.waitFor(() => expect(__userLimitsStateForTests().users).toBe(0));
  });

  it("a waiting call whose client hangs up leaves the queue, never runs, and is logged as abandoned", async () => {
    lookupConnector.mockClear();
    const gated = gatedReads();
    const held = Array.from({ length: 4 }, (_, i) =>
      rpc(call("person_read", { personId: pid("c", i) }), userA),
    );
    await vi.waitFor(() => expect(lookupConnector).toHaveBeenCalledTimes(4));
    await settle();

    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const goneId = pid("c", 4);
    const client = new AbortController();
    try {
      const dropped = rpc(call("person_read", { personId: goneId }), userA, {
        signal: client.signal,
      }).catch(() => undefined);
      await vi.waitFor(() => expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 1 }));
      client.abort();
      await dropped;
      await vi.waitFor(() => expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 0 }));
      await vi.waitFor(() =>
        expect(lines.join("")).toContain("ev=tool_abandoned surface=connector user_id=u_A tool=person_read"),
      );
    } finally {
      // Still capturing while the held calls finish, so a wrongly-run abandoned
      // call would log its own ev=tool_call line here.
      await release(gated, held);
      await settle();
      spy.mockRestore();
    }
    // The four held calls finished; the abandoned one never touched its store.
    expect(gated.entered.has(goneId)).toBe(false);
    expect(gated.entered.size).toBe(4);
    const toolCalls = lines.join("").match(/ev=tool_call [^\n]*user_id=u_A tool=person_read/g) ?? [];
    expect(toolCalls).toHaveLength(4);
    await vi.waitFor(() => expect(__userLimitsStateForTests().users).toBe(0));
  });

  it("a call that waited is refused, and never runs, when its token stopped being admitted meanwhile", async () => {
    lookupConnector.mockClear();
    const gated = gatedReads();
    const held = Array.from({ length: 4 }, (_, i) =>
      rpc(call("person_read", { personId: pid("e", i) }), userA),
    );
    const blockedId = pid("e", 4);
    // The four hold their slots first, so the call below is the one that waits.
    await vi.waitFor(() => expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 0 }));
    const waiting = rpc(call("person_read", { personId: blockedId }), userA);
    try {
      await vi.waitFor(() => expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 1 }));
      // The user is blocked while the call waits: the next lookup, the waiter's
      // second one, admits nothing.
      lookupConnector.mockImplementationOnce(async () => null);
    } finally {
      await release(gated, held);
    }
    const res = await waiting;
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect((await res.json()).error.message).toBe("Not authenticated. Sign in again to reconnect.");
    expect(gated.entered.has(blockedId)).toBe(false);
    await vi.waitFor(() => expect(__userLimitsStateForTests().users).toBe(0));
  });

  it("with an issuer, that refusal says the token is dead, so the client signs in again", async () => {
    // The same path on a server that has an issuer: the shared one has none, so
    // its challenge is the bare `Bearer` whatever the door passes.
    const issuer = "https://beta.example";
    const withIssuer = await startHttpServer({
      host: "127.0.0.1", port: 0, baseConfig: {}, lookupConnector, issuer,
    });
    const addr = withIssuer.address();
    if (!addr || typeof addr !== "object") throw new Error("no port");
    const post = (personId: string) =>
      fetch(`http://127.0.0.1:${addr.port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...userA },
        body: JSON.stringify(call("person_read", { personId })),
      });
    try {
        const gated = gatedReads();
      const held = Array.from({ length: 4 }, (_, i) => post(pid("f", i)));
      // The four hold their slots first, so the call below is the one that waits.
      await vi.waitFor(() => expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 0 }));
      const waiting = post(pid("f", 4));
      try {
        await vi.waitFor(() => expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 1 }));
        lookupConnector.mockImplementationOnce(async () => null);
      } finally {
        await release(gated, held);
      }
      const res = await waiting;
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe(
        `Bearer error="invalid_token", resource_metadata="${issuer}${PRM_PATH}", scope="${CONNECTOR_SCOPE}"`,
      );
      await res.text();
      await vi.waitFor(() => expect(__userLimitsStateForTests().users).toBe(0));
    } finally {
      withIssuer.closeAllConnections();
      await new Promise<void>((r) => withIssuer.close(() => r()));
    }
  });

  it("a call that waited, whose second lookup throws, gets a tool error and never runs", async () => {
    lookupConnector.mockClear();
    const gated = gatedReads();
    const held = Array.from({ length: 4 }, (_, i) =>
      rpc(call("person_read", { personId: pid("9", i) }), userA),
    );
    const waitingId = pid("9", 4);
    // The four hold their slots first, so the call below is the one that waits.
    await vi.waitFor(() => expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 0 }));
    const waiting = rpc(call("person_read", { personId: waitingId }), userA);
    try {
      await vi.waitFor(() => expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 1 }));
      lookupConnector.mockRejectedValueOnce(new Error("pool is down"));
    } finally {
      await release(gated, held);
    }
    const res = await waiting;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: AUTHORIZATION_UNAVAILABLE_MESSAGE }], isError: true },
    });
    expect(gated.entered.has(waitingId)).toBe(false);
    await vi.waitFor(() => expect(__userLimitsStateForTests().users).toBe(0));
  });

  it("a call that waited runs with the FamilySearch token the second lookup returns", async () => {
    lookupConnector.mockClear();
    const gated = gatedReads();
    const held = Array.from({ length: 4 }, (_, i) =>
      rpc(call("person_read", { personId: pid("f", i) }), userA),
    );
    let answer!: Promise<Response>;
    try {
      await vi.waitFor(() => expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 0 }));
      // record_read reaches FamilySearch (the mocked upstream) with whatever
      // token the call's principal carries.
      answer = rpc(call("record_read", { recordId: "QVS9-WAIT" }), userA);
      await vi.waitFor(() => expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 1 }));
      // The web tier replaced the user's FamilySearch token while the call waited.
      lookupConnector.mockImplementationOnce(async () => ({
        userId: "u_A",
        familySearchToken: "fs-tok-A-replaced",
      }));
      upstream.calls.length = 0;
    } finally {
      await release(gated, held);
    }
    await (await answer).text();
    expect(upstream.calls.map((c) => c.authorization)).toContain("Bearer fs-tok-A-replaced");
    expect(upstream.calls.map((c) => c.authorization)).not.toContain("Bearer fs-tok-A");
  });

  it("a call that waited is refused, and never runs, when its token now names another user", async () => {
    lookupConnector.mockClear();
    const gated = gatedReads();
    const held = Array.from({ length: 4 }, (_, i) =>
      rpc(call("person_read", { personId: pid("9c", i) }), userA),
    );
    const otherId = pid("9c", 4);
    // The four hold their slots first, so the call below is the one that waits.
    await vi.waitFor(() => expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 0 }));
    const waiting = rpc(call("person_read", { personId: otherId }), userA);
    try {
      await vi.waitFor(() => expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 1 }));
      lookupConnector.mockImplementationOnce(async () => ({
        userId: "u_B",
        familySearchToken: "fs-tok-B",
      }));
    } finally {
      await release(gated, held);
    }
    const res = await waiting;
    expect(res.status).toBe(401);
    expect(gated.entered.has(otherId)).toBe(false);
    await vi.waitFor(() => expect(__userLimitsStateForTests().users).toBe(0));
  });

  it("a call whose client hangs up during its second lookup never runs, and is logged as abandoned", async () => {
    lookupConnector.mockClear();
    const gated = gatedReads();
    const held = Array.from({ length: 4 }, (_, i) =>
      rpc(call("person_read", { personId: pid("9d", i) }), userA),
    );
    const goneId = pid("9d", 4);
    const client = new AbortController();
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    let answerLookup!: () => void;
    let lookupStarted = false;
    try {
      const dropped = rpc(call("person_read", { personId: goneId }), userA, {
        signal: client.signal,
      }).catch(() => undefined);
      await vi.waitFor(() => expect(__userLimitsStateForTests("u_A")).toMatchObject({ running: 4, waiting: 1 }));
      // The waiter's second lookup is slow; the client leaves while it runs.
      lookupConnector.mockImplementationOnce(async () => {
        lookupStarted = true;
        await new Promise<void>((resolve) => (answerLookup = resolve));
        return { userId: "u_A", familySearchToken: "fs-tok-A" };
      });
      await release(gated, held);
      await vi.waitFor(() => expect(lookupStarted).toBe(true));
      client.abort();
      await dropped;
      // Answer the lookup only once the server has had time to see the client go.
      await settle();
      answerLookup();
      await vi.waitFor(() =>
        expect(lines.join("")).toContain("ev=tool_abandoned surface=connector user_id=u_A tool=person_read"),
      );
    } finally {
      spy.mockRestore();
    }
    expect(gated.entered.has(goneId)).toBe(false);
    await vi.waitFor(() => expect(__userLimitsStateForTests().users).toBe(0));
  });
});
