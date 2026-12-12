import { decrypt, encrypt } from "../../src/auth/fernet.js";
const TEST_ENC_KEY = "http-server-pg-test-key";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { Server as HttpServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";

// Nothing in this file reaches FamilySearch: every upstream URL answers 401, and
// each request's Authorization header is recorded, so a case can see which token
// a tool sent. `vi.mock` is hoisted above the imports, so the server and its
// tools bind this.
const upstream = vi.hoisted(() => ({ authorizations: [] as Array<string | undefined> }));

vi.mock("../../src/utils/http.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/http.js")>();
  const answer = async (_url: string | URL, init: RequestInit = {}): Promise<Response> => {
    upstream.authorizations.push(new Headers(init.headers).get("authorization") ?? undefined);
    return new Response("{}", { status: 401, statusText: "Unauthorized" });
  };
  return { ...actual, fetchWithRetry: answer, fetchWithTimeout: answer };
});

import { startHttpServer } from "../../src/http-server.js";
import {
  createPgConnectorBackend,
  lookupConnectorToken,
  type PgConnectorBackend,
} from "../../src/store/pg-connector.js";

// The connector door with the real token lookup and the real readiness probe —
// the factories build/http.js installs — against a migrated Postgres:
// `make proto-store-test` starts the compose postgres and sets PROTO_PG_DSN.
// Without it the file registers one skipped suite whose name says so.
// tests/http/http-server.test.ts proves the door's behaviour over a lookup
// double; this proves the lookup's SQL against the schema the web tier writes.

const DSN = process.env.PROTO_PG_DSN;

if (!DSN) {
  describe.skip(
    "the connector door over Postgres — skipped: PROTO_PG_DSN is not set (run `make proto-store-test`)",
    () => {
      it("needs a migrated Postgres", () => {});
    },
  );
} else {
  const backend: PgConnectorBackend = createPgConnectorBackend({ dsn: DSN });
  let server: HttpServer;
  let base: string;
  const seededUsers: string[] = [];

  /** A user with a Fernet-encrypted FamilySearch token and a live connector token. */
  async function seedConnector(
    opts: { blocked?: boolean; ended?: boolean; familySearch?: "none" | "undecryptable" } = {},
  ) {
    const userId = `u_${randomUUID()}`;
    const token = `conn-${randomUUID()}`;
    const sha = createHash("sha256").update(token, "utf8").digest("hex");
    await backend.pool.query("INSERT INTO users (id, email, blocked_at) VALUES ($1, $2, $3)", [
      userId,
      `${userId}@test.invalid`,
      opts.blocked ? new Date() : null,
    ]);
    seededUsers.push(userId);
    const familySearchToken = `fs-token-for-${userId}`;
    if (opts.familySearch !== "none") {
      const key = opts.familySearch === "undecryptable" ? `${TEST_ENC_KEY}-another-key` : TEST_ENC_KEY;
      await backend.pool.query(
        "INSERT INTO familysearch_tokens (user_id, access_token_enc, expires_at, granted_at) " +
          "VALUES ($1, $2, now() + interval '1 hour', now())",
        [userId, encrypt(familySearchToken, key)],
      );
    }
    await backend.pool.query(
      "INSERT INTO connector_tokens (token_sha256, user_id, client_id, scopes, expires_at, ended_at) " +
        "VALUES ($1, $2, 'test', ARRAY['mcp'], now() + interval '1 hour', $3)",
      [sha, userId, opts.ended ? new Date() : null],
    );
    return { userId, token, familySearchToken };
  }

  /** One JSON-RPC POST over raw fetch, so a refusal's status and body are read exactly. */
  async function rpc(token: string | null, body: unknown) {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  }

  const call = (name: string, args: Record<string, unknown>) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const convert = (token: string | null) =>
    rpc(token, call("convert_calendar", { date: { year: 1750, month: 2, day: 10 }, corrections: { osNsYear: true } }));

  describe("the connector door over Postgres (E1)", () => {
    beforeAll(async () => {
      server = await startHttpServer({
        host: "127.0.0.1",
        port: 0,
        baseConfig: {},
        lookupConnector: (sha) => lookupConnectorToken(backend, sha, (c) => decrypt(c, TEST_ENC_KEY)),
        checkReady: () => backend.checkReady(),
      });
      const address = server.address();
      if (!address || typeof address !== "object") throw new Error("server did not bind a port");
      base = `http://127.0.0.1:${address.port}`;
    });

    afterAll(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      // connector_tokens and familysearch_tokens go by CASCADE.
      for (const userId of seededUsers) {
        await backend.pool.query("DELETE FROM users WHERE id = $1", [userId]);
      }
      await backend.close();
    });

    it("healthy database: /healthz 200, postgres ok", async () => {
      const res = await fetch(`${base}/healthz`);
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(JSON.parse(text)).toMatchObject({ ok: true, checks: { postgres: { ok: true } } });
    });

    it("an admitted token runs the tool, and FamilySearch gets the user's decrypted token, never the connector token", async () => {
      const a = await seedConnector();
      const converted = await convert(a.token);
      expect(converted.status, converted.text).toBe(200);
      const { result } = JSON.parse(converted.text);
      expect(result.isError ?? false, converted.text).toBe(false);
      expect(JSON.parse(result.content[0].text).ok).toBe(true);

      upstream.authorizations.length = 0;
      const read = await rpc(a.token, call("record_read", { recordId: "QVS9-DHDB" }));
      expect(read.status, read.text).toBe(200);
      // At least one request first: "every request carries it" is true of an empty list.
      expect(upstream.authorizations.length).toBeGreaterThan(0);
      for (const authorization of upstream.authorizations) {
        expect(authorization).toBe(`Bearer ${a.familySearchToken}`);
      }
    });

    it("an ended grant is a 401", async () => {
      const { token } = await seedConnector({ ended: true });
      const r = await convert(token);
      expect(r.status, r.text).toBe(401);
    });

    it("a blocked user is a 401", async () => {
      const { token } = await seedConnector({ blocked: true });
      const r = await convert(token);
      expect(r.status, r.text).toBe(401);
    });

    it.each([
      ["with no FamilySearch token", "none"],
      ["whose FamilySearch token will not decrypt", "undecryptable"],
    ] as const)("a user %s is a 401 with the SAME body as an unknown token", async (_label, familySearch) => {
      const { token } = await seedConnector({ familySearch });
      const [refused, unknown] = await Promise.all([convert(token), convert(`conn-${randomUUID()}`)]);
      expect(refused.status, refused.text).toBe(401);
      expect(JSON.parse(refused.text)).toEqual(JSON.parse(unknown.text));
    });

    it("an ended grant and a blocked user get the SAME body as an unknown token", async () => {
      const ended = await seedConnector({ ended: true });
      const blocked = await seedConnector({ blocked: true });
      const [a, b, c] = await Promise.all([convert(ended.token), convert(blocked.token), convert(`conn-${randomUUID()}`)]);
      // A caller must not learn WHICH check refused it.
      expect(JSON.parse(a.text)).toEqual(JSON.parse(c.text));
      expect(JSON.parse(b.text)).toEqual(JSON.parse(c.text));
    });

    it("a two-call batch is refused", async () => {
      const a = await seedConnector();
      const one = call("convert_calendar", {});
      const r = await rpc(a.token, [one, one]);
      expect(r.status).toBe(400);
      expect(r.text).toMatch(/batch is not supported/);
    });

    it("a database missing a connector table: /healthz answers 503 with a schema label", async () => {
      const scratch = `door_${randomUUID().replace(/-/g, "")}`;
      await backend.pool.query(`CREATE DATABASE ${scratch}`);
      const dsn = new URL(DSN);
      dsn.pathname = `/${scratch}`;
      const unmigrated = createPgConnectorBackend({ dsn: dsn.toString() });
      let door: HttpServer | undefined;
      try {
        // Two of the three tables, so the label names exactly the missing one.
        await unmigrated.pool.query("CREATE TABLE users (id text)");
        await unmigrated.pool.query("CREATE TABLE familysearch_tokens (user_id text)");
        door = await startHttpServer({
          host: "127.0.0.1",
          port: 0,
          baseConfig: {},
          // The lookup would throw on this database; no case presents a token.
          lookupConnector: async () => null,
          checkReady: () => unmigrated.checkReady(),
        });
        const address = door.address();
        if (!address || typeof address !== "object") throw new Error("server did not bind a port");
        const res = await fetch(`http://127.0.0.1:${address.port}/healthz`);
        const text = await res.text();
        expect(res.status, text).toBe(503);
        expect(JSON.parse(text)).toMatchObject({
          ok: false,
          checks: { postgres: { ok: false, error: "schema: missing connector_tokens" } },
        });
      } finally {
        if (door) {
          door.closeAllConnections();
          await new Promise<void>((resolve) => door!.close(() => resolve()));
        }
        await unmigrated.close();
        await backend.pool.query(`DROP DATABASE ${scratch} WITH (FORCE)`);
      }
    });
  });
}
