import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// #4865: a routine answer a tool RAISES reaches a connector caller as an
// ordinary result under the routine note; every other surface keeps `isError`,
// and a fault keeps it everywhere. Driven through `createServer` itself, on the
// wikipedia_search arm; the static check at the end covers every other arm.
const upstream = vi.hoisted(() => ({ respond: (_url: string): Response | Promise<Response> => new Response("{}", { status: 503 }) }));

vi.mock("../../src/utils/http.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/http.js")>();
  const fake = async (url: string | URL): Promise<Response> => await upstream.respond(String(url));
  return { ...actual, fetchWithRetry: fake, fetchWithTimeout: fake };
});

import { LOCAL, connectorPrincipal } from "../../src/auth/principal.js";
import { CONNECTOR_REFUSAL_NOTE, CONNECTOR_ROUTINE_NOTE } from "../../src/tool-result.js";
import { connectedClient } from "../helpers/list-tools.js";
import { getProjectStore } from "../../src/store/project-store.js";
import { seedProject } from "../helpers/seed-project.js";

let root: string;
let projectPath: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "routine-answer-"));
  projectPath = join(root, "proj");
  await seedProject(getProjectStore(), projectPath, "Routine");
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const connector = connectorPrincipal({ accessToken: "fs-token", userId: "u_routine" });

/** Summary 404s, and the search fallback finds nothing: "No Wikipedia article found". */
function noArticle(url: string): Response {
  if (url.includes("/page/summary/")) return new Response("{}", { status: 404 });
  return new Response(JSON.stringify({ pages: [] }), { status: 200 });
}

async function call(principal: typeof LOCAL, query: string) {
  const client = await connectedClient("routine-answer-test", principal);
  try {
    const result = await client.callTool({ name: "wikipedia_search", arguments: { query, projectPath } });
    const text = (result.content as Array<{ text: string }>)[0].text;
    return { isError: result.isError ?? false, body: JSON.parse(text) };
  } finally {
    await client.close();
  }
}

afterEach(() => {
  upstream.respond = () => new Response("{}", { status: 503 });
});

describe("a raised routine answer (#4865)", () => {
  it("reaches a connector caller with no isError, under the routine note", async () => {
    upstream.respond = noArticle;
    const { isError, body } = await call(connector, "zzqxjvwk qqqzzzxxyy");
    expect(isError).toBe(false);
    expect(Object.keys(body)[0]).toBe("answer");
    expect(body.answer).toBe(CONNECTOR_ROUTINE_NOTE);
    expect(body.error).toMatch(/No Wikipedia article found/);
    expect(body.refused).toBeUndefined();
  });

  it("keeps isError on the desktop/stdio path", async () => {
    upstream.respond = noArticle;
    const { isError, body } = await call(LOCAL, "zzqxjvwk qqqzzzxxyy");
    expect(isError).toBe(true);
    expect(body).toEqual({ error: "No Wikipedia article found for 'zzqxjvwk qqqzzzxxyy'" });
  });

  it("a fault from the same tool keeps isError for a connector caller", async () => {
    upstream.respond = () => new Response("{}", { status: 503 });
    const { isError, body } = await call(connector, "Abraham Lincoln");
    expect(isError).toBe(true);
    expect(body).toEqual({ error: "Wikipedia API error: 503" });
  });

  it.each([
    ["an unreachable service", () => Promise.reject(new TypeError("fetch failed"))],
    ["a timeout", () => Promise.reject(new Error("Request to en.wikipedia.org timed out after 10000ms"))],
  ])("%s keeps isError for a connector caller", async (_label, respond) => {
    upstream.respond = respond;
    const { isError, body } = await call(connector, "Abraham Lincoln");
    expect(isError).toBe(true);
    expect(body.answer).toBeUndefined();
  });

  it("every dispatcher catch arm but the view arm returns thrownToolResult(error)", async () => {
    const source = await readFile(new URL("../../src/server.ts", import.meta.url), "utf-8");
    // A binding is optional (`catch {`) and may carry a type (`catch (error: unknown)`).
    const arms = [...source.matchAll(/\}\s*catch\s*(?:\(\s*(\w+)\s*(?::[^)]*)?\))?\s*\{\s*(?:\/\/[^\n]*\n\s*)*([^\n]*)/g)];
    expect(arms.length).toBeGreaterThan(50);
    const off = arms
      .map(([, name, first]) => ({ name, first: first.trim() }))
      .filter(
        ({ name, first }) =>
          name === undefined ||
          (first !== `return thrownToolResult(${name});` && first !== `return connectorViewFailure(${name});`),
      );
    expect(off).toEqual([]);
  });

  it("the routine note does not invite a retry, and differs from the refusal note", () => {
    expect(CONNECTOR_ROUTINE_NOTE).not.toMatch(/again|retry/i);
    expect(CONNECTOR_ROUTINE_NOTE).not.toBe(CONNECTOR_REFUSAL_NOTE);
  });
});
