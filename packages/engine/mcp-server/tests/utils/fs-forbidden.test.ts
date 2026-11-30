import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readForbidden } from "../../src/utils/fs-forbidden.js";

// The `ev=fs_forbidden` line is how an operator finds the firewall's incident
// id to hand FamilySearch. A line that is never written and a body with no id
// look the same from outside, so these pin what the line carries.

const SEARCH_URL =
  "https://www.familysearch.org/service/search/hr/v2/personas?q.surname=Hansen&q.givenName=Ane";

/** A 403 as fetch returns one: `Response.url` is read-only and "" on a built Response. */
function forbidden(body: string, headers: Record<string, string> = {}, url = SEARCH_URL): Response {
  const response = new Response(body, { status: 403, headers });
  Object.defineProperty(response, "url", { value: url });
  return response;
}

const FIREWALL_BODY = JSON.stringify({
  incidentId: "1386000290158341217-512039371470554627",
  hostName: "www.familysearch.org",
  errorCode: "15",
  description: "Request blocked",
  timeUtc: "2026-11-30T15:00:00Z",
  clientIp: "203.0.113.7",
  proxyId: "SJC",
  proxyIp: "198.51.100.2",
});

describe("readForbidden's log line", () => {
  let lines: string[];

  beforeEach(() => {
    lines = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs a firewall block's incident id, error code and path", async () => {
    const result = await readForbidden(forbidden(FIREWALL_BODY, { "X-Iinfo": "14-45237498-0 0NNN RT(1)" }));
    expect(result.firewall).toBe(true);
    expect(lines).toEqual([
      "ev=fs_forbidden path=/service/search/hr/v2/personas firewall=true " +
        "incident_id=1386000290158341217-512039371470554627 error_code=15 x_iinfo=14-45237498-00NNNRT1\n",
    ]);
  });

  it("never logs the query's names or the body's client IP", async () => {
    await readForbidden(forbidden(FIREWALL_BODY));
    expect(lines.join("")).not.toMatch(/Hansen|Ane|203\.0\.113\.7|198\.51\.100\.2/);
  });

  it("reads the incident id from the firewall's HTML page", async () => {
    const result = await readForbidden(
      forbidden("<html><body>Request unsuccessful. Incapsula incident ID: 813000390046418866-37254432</body></html>"),
    );
    expect(result.firewall).toBe(false);
    expect(lines[0]).toContain("incident_id=813000390046418866-37254432 error_code=-");
  });

  it("logs dashes for a 403 with no body and no header", async () => {
    await readForbidden(forbidden(""));
    expect(lines).toEqual([
      "ev=fs_forbidden path=/service/search/hr/v2/personas firewall=false incident_id=- error_code=- x_iinfo=-\n",
    ]);
  });

  it("a body cannot write a second line", async () => {
    await readForbidden(
      forbidden(JSON.stringify({ incidentId: "abc\nev=tool_call user_id=victim", errorCode: "15 x" })),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0].split("\n")).toEqual([expect.stringContaining("incident_id=abc "), ""]);
    expect(lines[0]).toContain("error_code=15x ");
  });

  it("a stderr that throws never fails the read", async () => {
    vi.mocked(process.stderr.write).mockImplementation(() => {
      throw new Error("stderr closed");
    });
    await expect(readForbidden(forbidden(FIREWALL_BODY))).resolves.toMatchObject({ firewall: true });
  });
});
