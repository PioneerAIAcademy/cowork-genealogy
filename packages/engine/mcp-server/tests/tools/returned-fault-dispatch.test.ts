import { describe, it, expect, vi, afterEach } from "vitest";

// #4865 PR 2: a fault a tool RETURNS as `{ ok: false }` (a FamilySearch 5xx)
// reaches a connector caller with `isError` and no `refused` note. Driven
// through `createServer`. No kept tool reads a project (#4961, #4995).
const upstream = vi.hoisted(() => ({ respond: (_url: string): Response | Promise<Response> => new Response("{}", { status: 503 }) }));

vi.mock("../../src/utils/http.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/http.js")>();
  const fake = async (url: string | URL): Promise<Response> => await upstream.respond(String(url));
  return { ...actual, fetchWithRetry: fake, fetchWithTimeout: fake };
});

import { LOCAL, connectorPrincipal } from "../../src/auth/principal.js";
import { connectedClient } from "../helpers/list-tools.js";

afterEach(() => {
  upstream.respond = () => new Response("{}", { status: 503 });
});

const connector = connectorPrincipal({ accessToken: "fs-token", userId: "u_fault" });

async function call(principal: typeof LOCAL, name: string, args: Record<string, unknown>) {
  const client = await connectedClient("returned-fault-test", principal);
  try {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0].text;
    return { isError: result.isError ?? false, text, body: JSON.parse(text) };
  } finally {
    await client.close();
  }
}

describe("a FamilySearch fault on source_screen", () => {
  it("is an error on the connector, not a refusal", async () => {
    const { isError, body } = await call(connector, "source_screen", { personId: "KWCB-8ZQ" });
    expect(isError).toBe(true);
    expect(body.refused).toBeUndefined();
    expect(body.ok).toBe(false);
  });
});
