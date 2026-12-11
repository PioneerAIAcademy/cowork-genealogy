import { createHash } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { Server as HttpServer } from "node:http";

// What the connector door does with a call (self-hosted beta, docs/plan/self-hosted-mcp-beta.md,
// "The lite connector"). The door admits it on the connector bearer alone: one token lookup, and the
// tool runs as that user. No tool takes a project, and the server binds nothing per request.
//
// Kept apart from http-server.test.ts, which pins the sign-in side (the 401 for no token or an
// unknown one, and a lookup that throws: its E1 tests). The first group (`auth_status`, `login`,
// `logout`) needs no network. The second is three tools: one with no network, two that reach the
// mocked upstream.

// What reaches upstream, to see which token a tool's FamilySearch request carries. Every tool's
// external call goes through utils/http.ts (tests/packaging/no-bare-fetch.test.ts), so mocking its
// two fetchers captures them all.
const upstream = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; authorization: string | undefined }>,
}));

vi.mock("../../src/utils/http.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/http.js")>();
  const capture = async (url: string | URL, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    upstream.calls.push({ url: String(url), authorization: headers.get("authorization") ?? undefined });
    return new Response("{}", { status: 401, statusText: "Unauthorized" });
  };
  return { ...actual, fetchWithRetry: capture, fetchWithTimeout: capture };
});

import { startHttpServer } from "../../src/http-server.js";
import { allToolSchemas } from "../../src/tool-schemas.js";

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

// Two users, so the case that looks at the FamilySearch request has a user and a token of its own:
// `connectorSession` (utils/session-check.ts) remembers a user's verdict for 60 s, and a second
// `auth_status` for the same user and token would never reach upstream.
const TOKEN = "no-project-connector-token";
const TOKEN_FOR_UPSTREAM = "no-project-connector-token-upstream";
const USERS: Record<string, { userId: string; familySearchToken: string }> = {
  [TOKEN]: { userId: "u_no_project", familySearchToken: "fs-no-project-token" },
  [TOKEN_FOR_UPSTREAM]: { userId: "u_no_project_upstream", familySearchToken: "fs-no-project-upstream-token" },
};
const lookupConnector = vi.fn(async (tokenSha256: string) => {
  for (const [token, who] of Object.entries(USERS)) {
    if (sha256(token) === tokenSha256) return { ...who };
  }
  return null;
});

let server: HttpServer;
let base: string;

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
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  lookupConnector.mockClear();
  upstream.calls.length = 0;
});

/** One JSON-RPC POST, presenting `token` as the connector bearer and nothing else. */
const rpc = (body: unknown, token: string) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });

let nextId = 1;
const call = (name: string, args: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id: nextId++,
  method: "tools/call",
  params: { name, arguments: args },
});

type ToolReply = { result?: { isError?: boolean; content: Array<{ type: string; text: string }> } };

describe("the connector door runs a call on the bearer alone", () => {
  it.each(["auth_status", "login", "logout"])(
    "%s runs on the connector bearer alone",
    async (tool) => {
      const res = await rpc(call(tool, {}), TOKEN);
      expect(res.status).toBe(200);
      const reply = (await res.json()) as ToolReply;
      expect(reply.result, JSON.stringify(reply)).toBeDefined();
      expect(reply.result!.isError ?? false).toBe(false);
      const text = reply.result!.content[0]!.text;
      // A connector caller's refusal is an ordinary result under a `refused` note, so the absence of
      // that note and of the gate's words is what says the tool ran. Its own answer is not pinned.
      expect(JSON.parse(text)).not.toHaveProperty("refused");
      expect(text).not.toContain("No project");
      expect(lookupConnector).toHaveBeenCalledExactlyOnceWith(sha256(TOKEN));
    },
  );

  // The first needs no network, so its own answer shows it ran. The other two reach the mocked upstream,
  // which answers 401 to everything: they fail with their own words, and that they asked at all is what
  // shows the door let them through (a refusal at the door reaches nothing). Their answer text is not
  // pinned.
  it.each([
    {
      tool: "convert_calendar",
      args: { date: { year: 1750, month: 2, day: 10 }, corrections: { osNsYear: true } },
      reachesUpstream: false,
    },
    { tool: "record_search", args: { surname: "Smoke" }, reachesUpstream: true },
    { tool: "place_search", args: { placeName: "Orwigsburg" }, reachesUpstream: true },
  ])("$tool runs: the door does not refuse it", async ({ tool, args, reachesUpstream }) => {
    const res = await rpc(call(tool, args), TOKEN);
    expect(res.status).toBe(200);
    const reply = (await res.json()) as ToolReply;
    expect(reply.result, JSON.stringify(reply)).toBeDefined();
    const text = reply.result!.content[0]!.text;
    // A connector caller's refusal is an ordinary result under a `refused` note, in the gate's words.
    expect(JSON.parse(text)).not.toHaveProperty("refused");
    expect(text).not.toContain("No project");
    if (reachesUpstream) {
      // At least one call first: "no call carries the connector token" is true of an empty list.
      expect(upstream.calls.length).toBeGreaterThanOrEqual(1);
      for (const { authorization } of upstream.calls) expect(authorization ?? "").not.toContain(TOKEN);
    } else {
      expect(reply.result!.isError ?? false).toBe(false);
      expect(JSON.parse(text)).toHaveProperty("ok", true);
    }
    expect(lookupConnector).toHaveBeenCalledExactlyOnceWith(sha256(TOKEN));
  });

  it("the tool runs as the user: its FamilySearch request carries the user's token, never the connector token", async () => {
    const res = await rpc(call("auth_status", {}), TOKEN_FOR_UPSTREAM);
    expect(res.status).toBe(200);
    await res.text();
    // At least one call first: "every call carries it" is true of an empty list.
    expect(upstream.calls.length).toBeGreaterThanOrEqual(1);
    for (const { authorization } of upstream.calls) {
      expect(authorization).toBe(`Bearer ${USERS[TOKEN_FOR_UPSTREAM]!.familySearchToken}`);
      expect(authorization).not.toContain(TOKEN_FOR_UPSTREAM);
    }
  });

  it("initialize and tools/list are admitted on the bearer", async () => {
    const initialize = await rpc(
      {
        jsonrpc: "2.0",
        id: nextId++,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "no-project-test", version: "0" } },
      },
      TOKEN,
    );
    expect(initialize.status).toBe(200);
    await initialize.text();
    const list = await rpc({ jsonrpc: "2.0", id: nextId++, method: "tools/list" }, TOKEN);
    expect(list.status).toBe(200);
    const names = ((await list.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map(
      (tool) => tool.name,
    );
    // The connector lists what every surface lists, so the list is allToolSchemas and no count is
    // written here.
    const advertised = allToolSchemas.map((tool) => tool.name);
    expect(advertised.length, "an empty list would equal an empty list").toBeGreaterThan(0);
    expect([...names].sort()).toEqual([...advertised].sort());
    // And the tools a lite session cannot do without, so the list cannot shrink on both sides at once.
    expect(names).toEqual(
      expect.arrayContaining([
        "auth_status",
        "convert_calendar",
        "record_search",
        "record_read",
        "place_search",
        "image_read",
      ]),
    );
    expect(lookupConnector).toHaveBeenCalledTimes(2);
  });

  it("a tools/call with no arguments key at all is admitted", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "auth_status" } }, TOKEN);
    expect(res.status).toBe(200);
    const reply = (await res.json()) as ToolReply;
    expect(reply.result?.isError ?? false).toBe(false);
    expect(JSON.parse(reply.result!.content[0]!.text)).toHaveProperty("loggedIn");
  });
});
