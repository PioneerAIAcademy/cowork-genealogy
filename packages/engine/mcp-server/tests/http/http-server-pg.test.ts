import { decrypt, encrypt } from "../../src/auth/fernet.js";
const TEST_ENC_KEY = "http-server-pg-test-key";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { Server as HttpServer } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { CreateBucketCommand } from "@aws-sdk/client-s3";

// Nothing in this file reaches FamilySearch: the one person the flow below reads
// answers from here, and every other URL is a 404. `vi.mock` is hoisted above the
// imports, so the server and its tools bind this.
const upstream = vi.hoisted(() => ({
  personId: "FLOW-123",
  person: {
    persons: [
      {
        id: "FLOW-123",
        living: false,
        gender: { type: "http://gedcomx.org/Male" },
        names: [
          {
            nameForms: [
              {
                parts: [
                  { type: "http://gedcomx.org/Given", value: "Flow" },
                  { type: "http://gedcomx.org/Surname", value: "Person" },
                ],
              },
            ],
          },
        ],
        facts: [],
      },
    ],
  },
}));

vi.mock("../../src/utils/http.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/http.js")>();
  const answer = async (url: string | URL): Promise<Response> => {
    // external_links_search's curated list: one collection, so its store write happens.
    if (String(url).startsWith("https://www.familysearch.org/service/search/hr/external/collections/search")) {
      return new Response(JSON.stringify({
        totalResults: 1,
        collections: [{
          url: "https://example.org/records", linkText: "Records", record_type: "Census",
          cost: "free", content_type: "index", startYear: "1850", endYear: "1900",
        }],
      }), { status: 200 });
    }
    return new URL(String(url)).pathname === `/platform/tree/persons/${upstream.personId}`
      ? new Response(JSON.stringify(upstream.person), { status: 200 })
      : new Response("{}", { status: 404 });
  };
  return { ...actual, fetchWithRetry: answer, fetchWithTimeout: answer };
});

// The project write these cases look for is external_links_search's: the external
// collections it files per place, the one project write a kept tool still makes
// (#4961). The place resolves to a fixed id and the stub above answers the curated
// list, so the write happens.
vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return { ...actual, resolveStandardPlaceToPlaceId: async () => ({ kind: "resolved" as const, placeId: "1" }) };
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NOT_YOUR_PROJECT_MESSAGE, startHttpServer } from "../../src/http-server.js";
import {
  authorizeAttempt,
  createPgS3Backend,
  PgS3ProjectStore,
  type PgS3Backend,
  lookupConnectorToken,
  ownedProjectIds,
  projectOwnerOf,
} from "../../src/store/pg-s3-project-store.js";
import { runWithProjectStore, type ClaimFence, type ProjectStore } from "../../src/store/project-store.js";
import { stageSearchResults } from "../../src/utils/results-staging.js";
import { saveSourceImage } from "../../src/utils/image-store.js";
import { atomicWriteJson, missingProjectDirMessage, notAProjectRefusal } from "../../src/utils/project-io.js";
import { processImageTokens } from "../../src/utils/image-tokens.js";
import { protoBackendOptions } from "../store/pg-s3-test-env.js";
import { seedProject, linksArgs } from "../helpers/seed-project.js";

// The HTTP server with the real per-request store and the real project check —
// the factories build/http.js installs — against the compose postgres + minio:
// `make proto-store-test` starts the stack and sets these, exactly as
// tests/store/pg-s3-project-store.test.ts is gated. Without them the file
// registers one skipped suite whose name says so. tests/http/http-server.test.ts
// proves the same isolation over a file double; this proves the header reaches
// Postgres rows keyed by the id it named, and (U4) that a bearer reaches only a
// project whose open turn the worker stamped with that bearer's hash.
//
// The worker's stamp and re-claim are simulated in SQL here; the hash is
// Postgres's own sha256 over the token's UTF-8 bytes, so the engine's node:crypto
// digest is checked against an independent one, as the worker's hashlib is in
// production.

const DSN = process.env.PROTO_PG_DSN;
const ENDPOINT = process.env.PROTO_S3_ENDPOINT;
const BUCKET = process.env.PROTO_S3_BUCKET ?? "projects";

const ANCHOR = "/project";
/** The origin image links are signed for; the tests fetch them from their own port. */
const PUBLIC_ORIGIN = "https://beta.example";
const PROJECT_HEADER = "X-Genealogy-Project-Id";
const TURN_HEADER = "X-Genealogy-Turn-Id";
const EPOCH_HEADER = "X-Genealogy-Claim-Epoch";

const FORBIDDEN_ATTEMPT = {
  jsonrpc: "2.0",
  error: { code: -32600, message: "This bearer is not the grant of an open attempt on this project." },
  id: null,
};

/** What one request presents: the project, its fence and its bearer, each optional. */
interface Attempt {
  projectId?: string;
  turnId?: string;
  epoch?: number;
  bearer?: string;
}

function headersOf(a: Attempt): Record<string, string> {
  const h: Record<string, string> = {};
  if (a.projectId) h[PROJECT_HEADER] = a.projectId;
  if (a.turnId) {
    h[TURN_HEADER] = a.turnId;
    h[EPOCH_HEADER] = String(a.epoch ?? 1);
  }
  if (a.bearer !== undefined) h.Authorization = `Bearer ${a.bearer}`;
  return h;
}

if (!DSN || !ENDPOINT) {
  describe.skip(
    "HTTP server over PgS3ProjectStore — skipped: PROTO_PG_DSN and PROTO_S3_ENDPOINT are not set (run `make proto-store-test`)",
    () => {
      it("needs the compose stack", () => {});
    },
  );
} else {
  const backend: PgS3Backend = createPgS3Backend(protoBackendOptions());
  const bindStore = vi.fn(
    (
      projectId: string,
      signal: AbortSignal,
      fence?: ClaimFence,
      // E1: a connector names its own anchor and owner. Mirrors src/http.ts —
      // without the override the store anchors at the WORKER's /project and
      // every connector call fails "is not this store's project".
      opts?: { anchorPath?: string; ownerId?: string },
    ): ProjectStore =>
      new PgS3ProjectStore(backend, {
        projectId,
        anchorPath: opts?.anchorPath ?? ANCHOR,
        signal,
        fence,
        ownerId: opts?.ownerId,
      }),
  );

  let server: HttpServer;
  let base: string;
  const clients: Client[] = [];
  const projectIds: string[] = [];
  let noProjectHeaderUser: string | null = null;
  const turnIds: string[] = [];

  async function connect(a: Attempt): Promise<Client> {
    const client = new Client({ name: "http-server-pg-test", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: headersOf(a) },
    });
    await client.connect(transport);
    clients.push(client);
    return client;
  }

  /** One tools/call over raw fetch, so a refusal's status and body are read
   *  exactly. */
  async function call(
    a: Attempt,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ status: number; text: string }> {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headersOf(a),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    return { status: res.status, text: await res.text() };
  }

  /** A read on the project: admitted is a 200, refused the 403 body. */
  const contextOf = (a: Attempt) => call(a, "source_screen", { projectPath: ANCHOR, personId: "I1" });

  async function expectForbidden(a: Attempt, what: string): Promise<void> {
    const r = await contextOf(a);
    expect(r.status, `${what}: ${r.text}`).toBe(403);
    expect(JSON.parse(r.text), what).toEqual(FORBIDDEN_ATTEMPT);
    if (a.bearer) expect(r.text, what).not.toContain(a.bearer);
  }

  async function expectAdmitted(a: Attempt, what: string): Promise<void> {
    const r = await contextOf(a);
    expect(r.status, `${what}: ${r.text}`).toBe(200);
  }

  function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
    return (result.content as Array<{ type: string; text?: string }>)
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("");
  }

  /** Seed project `id` through the store the server binds for it. */
  const seed = (id: string, given: string) =>
    seedProject(new PgS3ProjectStore(backend, { projectId: id, anchorPath: ANCHOR }), ANCHOR, given);

  /** Seed project `id` with one tree person whose id is `personId`, so a read under
   *  one header finds a person the other project does not hold. */
  async function seedHolding(id: string, personId: string): Promise<void> {
    const store = new PgS3ProjectStore(backend, { projectId: id, anchorPath: ANCHOR });
    await seedProject(store, ANCHOR, personId);
    await runWithProjectStore(store, () =>
      atomicWriteJson(ANCHOR, "tree.gedcomx.json", {
        persons: [{ id: personId, gender: "Male", names: [{ id: "N1", preferred: true, given: personId, surname: "Person" }] }],
        relationships: [],
        sources: [],
      }),
    );
  }

  /** source_screen's answer for `personId` under one client: ok when the bound project holds them. */
  async function screens(client: Client, personId: string): Promise<boolean> {
    const result = await client.callTool({ name: "source_screen", arguments: { projectPath: ANCHOR, personId } });
    return JSON.parse(textOf(result)).ok === true;
  }

  /** The staged-result ids `projectId` holds in the `staging` table. */
  async function stagedIds(projectId: string): Promise<string[]> {
    const r = await backend.pool.query<{ staging_id: string }>(
      "SELECT staging_id FROM staging WHERE project_id = $1",
      [projectId],
    );
    return r.rows.map((row) => `results/.staging/${row.staging_id}`);
  }

  /** The places `projectId`'s external-collections.json files collections under. */
  async function collectionPlaces(projectId: string): Promise<string[]> {
    const r = await backend.pool.query<{ doc: { places?: Record<string, unknown> } }>(
      "SELECT doc FROM documents WHERE project_id = $1 AND name = 'external-collections.json'",
      [projectId],
    );
    return Object.keys(r.rows[0]?.doc.places ?? {});
  }

  /** A fresh project id, purged after the suite. */
  function newProject(): string {
    const id = randomUUID();
    projectIds.push(id);
    return id;
  }

  /** The worker's claim of a fresh turn (epoch 1) on `projectId`, stamped with
   *  `bearer`'s hash unless it is null (a claim not yet stamped, or a project
   *  with no grant to stamp). */
  async function seedTurn(projectId: string, bearer: string | null): Promise<string> {
    const turnId = randomUUID();
    turnIds.push(turnId);
    await backend.pool.query(
      `INSERT INTO turns (turn_id, session_id, project_id, message, claimed_at, claim_epoch, bearer_sha256)
       VALUES ($1, $2, $3, '{}'::jsonb, now(), 1,
               CASE WHEN $4::text IS NULL THEN NULL ELSE encode(sha256(convert_to($4::text, 'UTF8')), 'hex') END)`,
      [turnId, randomUUID(), projectId, bearer],
    );
    return turnId;
  }

  /** The worker's STAMP_BEARER_SQL. */
  async function stamp(turnId: string, bearer: string): Promise<void> {
    await backend.pool.query(
      "UPDATE turns SET bearer_sha256 = encode(sha256(convert_to($2::text, 'UTF8')), 'hex') WHERE turn_id = $1",
      [turnId, bearer],
    );
  }

  /** The worker's re-claim of an open turn (CLAIM_TURN_SQL): a new epoch, and
   *  the previous attempt's stamp cleared in the same UPDATE. */
  async function reclaim(turnId: string): Promise<void> {
    await backend.pool.query(
      `UPDATE turns SET claim_epoch = claim_epoch + 1, claimed_at = now(),
         bearer_sha256 = CASE WHEN turns.completed_at IS NULL THEN NULL ELSE turns.bearer_sha256 END
       WHERE turn_id = $1`,
      [turnId],
    );
  }

  /** How many rows `projectId` owns in each store table. */
  async function rowCounts(projectId: string): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const table of ["documents", "blobs", "staging"]) {
      const r = await backend.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE project_id = $1`, [
        projectId,
      ]);
      counts[table] = Number(r.rows[0].n);
    }
    return counts;
  }

  /** Every row the project wrote, and every S3 object its blob and staging
   *  rows point at, gone. */
  async function purge(projectId: string): Promise<void> {
    const objects = await backend.pool.query<{ s3_key: string }>(
      "SELECT s3_key FROM blobs WHERE project_id = $1 UNION ALL SELECT s3_key FROM staging WHERE project_id = $1",
      [projectId],
    );
    await backend.deleteObjects(objects.rows.map((r) => r.s3_key));
    for (const table of ["documents", "blobs", "staging", "projects"]) {
      await backend.pool.query(`DELETE FROM ${table} WHERE project_id = $1`, [projectId]);
    }
  }

  describe("HTTP server over PgS3ProjectStore", () => {
    beforeAll(async () => {
      // The compose one-shot creates the bucket; a bare stack gets it here.
      try {
        await backend.s3.send(new CreateBucketCommand({ Bucket: BUCKET }));
      } catch (e: any) {
        if (e?.name !== "BucketAlreadyOwnedByYou" && e?.name !== "BucketAlreadyExists") throw e;
      }
      // Migration 012's column, so the suite does not depend on migration order.
      await backend.pool.query("ALTER TABLE turns ADD COLUMN IF NOT EXISTS bearer_sha256 text");
      server = await startHttpServer({
        host: "127.0.0.1",
        port: 0,
        baseConfig: { webPublicUrl: PUBLIC_ORIGIN },
        bindStore,
        authorize: (req) => authorizeAttempt(backend, req),
        lookupConnector: (sha) =>
          lookupConnectorToken(backend, sha, (c) => decrypt(c, TEST_ENC_KEY)),
        projectOwner: (projectId) => projectOwnerOf(backend, projectId),
        ownedProjects: (userId) => ownedProjectIds(backend, userId),
        checkReady: () => backend.checkReady(),
      });
      const address = server.address();
      if (!address || typeof address !== "object") throw new Error("server did not bind a port");
      base = `http://127.0.0.1:${address.port}`;
    });

    afterAll(async () => {
      await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const id of projectIds) await purge(id);
      await backend.pool.query("DELETE FROM turns WHERE turn_id = ANY($1::text[])", [turnIds]);
      // After the projects: projects.owner_id references users with no ON DELETE.
      if (noProjectHeaderUser) {
        await backend.pool.query("DELETE FROM users WHERE id = $1", [noProjectHeaderUser]);
      }
      await backend.close();
    });

    it("healthy stack: 200, both checks ok", async () => {
      const res = await fetch(`${base}/healthz`);
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(JSON.parse(text)).toMatchObject({ ok: true, checks: { postgres: { ok: true }, s3: { ok: true } } });
    });

    it("two concurrent requests with different X-Genealogy-Project-Id headers write and read their own rows", async () => {
      const idA = newProject();
      const idB = newProject();
      const tokA = `tok-${randomUUID()}`;
      const tokB = `tok-${randomUUID()}`;
      const placeA = "Ohio, United States";
      const placeB = "Texas, United States";
      const [turnA, turnB] = await Promise.all([seedTurn(idA, tokA), seedTurn(idB, tokB)]);
      await Promise.all([seedHolding(idA, "IA"), seedHolding(idB, "IB")]);
      bindStore.mockClear();
      const [a, b] = await Promise.all([
        connect({ projectId: idA, turnId: turnA, bearer: tokA }),
        connect({ projectId: idB, turnId: turnB, bearer: tokB }),
      ]);
      const [surveyedA, surveyedB] = await Promise.all([
        a.callTool({ name: "external_links_search", arguments: linksArgs(ANCHOR, placeA) }),
        b.callTool({ name: "external_links_search", arguments: linksArgs(ANCHOR, placeB) }),
      ]);
      expect(surveyedA.isError, textOf(surveyedA)).not.toBe(true);
      expect(surveyedB.isError, textOf(surveyedB)).not.toBe(true);
      const refA: string = JSON.parse(textOf(surveyedA)).staged?.resultsRef;
      const refB: string = JSON.parse(textOf(surveyedB)).staged?.resultsRef;
      expect(refA, textOf(surveyedA)).toMatch(/^results\/\.staging\//);
      expect(refB, textOf(surveyedB)).toMatch(/^results\/\.staging\//);

      // Each read sees its own project's person and never the other's.
      const [aSeesA, aSeesB, bSeesB, bSeesA] = await Promise.all([
        screens(a, "IA"), screens(a, "IB"), screens(b, "IB"), screens(b, "IA"),
      ]);
      expect([aSeesA, aSeesB, bSeesB, bSeesA]).toEqual([true, false, true, false]);

      expect(new Set(bindStore.mock.calls.map(([id]) => id))).toEqual(new Set([idA, idB]));

      // Both writes landed in rows keyed by their own id: the staged answer in
      // `staging`, and the collections filed under the surveyed place in `documents`.
      const [stagedA, stagedB] = await Promise.all([stagedIds(idA), stagedIds(idB)]);
      expect(stagedA).toContain(refA);
      expect(stagedA).not.toContain(refB);
      expect(stagedB).toContain(refB);
      expect(stagedB).not.toContain(refA);
      for (const [id, own, other] of [[idA, placeA, placeB], [idB, placeB, placeA]]) {
        const places = await collectionPlaces(id);
        expect(places, id).toContain(own);
        expect(places, id).not.toContain(other);
      }
    });

    it("a worker call on a project id that holds no project is refused, and stages nothing", async () => {
      const id = newProject();
      const bearer = `tok-${randomUUID()}`;
      const turnId = await seedTurn(id, bearer);
      const r = await call({ projectId: id, turnId, bearer }, "external_links_search", linksArgs(ANCHOR));
      expect(r.status, r.text).toBe(200);
      const { result } = JSON.parse(r.text);
      expect(result.isError, r.text).toBe(true);
      expect(JSON.parse(result.content[0].text)).toEqual({ error: missingProjectDirMessage(ANCHOR) });
      expect(await stagedIds(id)).toEqual([]);
      // The same call on a seeded project runs and stages.
      await seedHolding(id, "IW");
      const ran = await call({ projectId: id, turnId, bearer }, "external_links_search", linksArgs(ANCHOR));
      expect(JSON.parse(ran.text).result.isError, ran.text).not.toBe(true);
      expect(await stagedIds(id)).toHaveLength(1);
    });

    // ── E1: the connector door, against real Postgres (issue #3984) ────────
    describe("the connector door (E1)", () => {
      /** A user with a Fernet-encrypted FamilySearch token and a live token. */
      async function seedConnector(
        opts: { blocked?: boolean; ended?: boolean; familySearch?: "none" | "undecryptable" } = {},
      ) {
        const userId = `u_${randomUUID()}`;
        const token = `conn-${randomUUID()}`;
        const sha = createHash("sha256").update(token, "utf8").digest("hex");
        await backend.pool.query(
          "INSERT INTO users (id, email, blocked_at) VALUES ($1, $2, $3)",
          [userId, `${userId}@test.invalid`, opts.blocked ? new Date() : null],
        );
        if (opts.familySearch !== "none") {
          const key = opts.familySearch === "undecryptable" ? `${TEST_ENC_KEY}-another-key` : TEST_ENC_KEY;
          await backend.pool.query(
            "INSERT INTO familysearch_tokens (user_id, access_token_enc, expires_at, granted_at) " +
              "VALUES ($1, $2, now() + interval '1 hour', now())",
            [userId, encrypt(`fs-token-for-${userId}`, key)],
          );
        }
        await backend.pool.query(
          "INSERT INTO connector_tokens (token_sha256, user_id, client_id, scopes, expires_at, ended_at) " +
            "VALUES ($1, $2, 'test', ARRAY['mcp'], now() + interval '1 hour', $3)",
          [sha, userId, opts.ended ? new Date() : null],
        );
        seededUsers.push(userId);
        return { userId, token };
      }

      const seededUsers: string[] = [];
      const seededProjects: string[] = [];
      const freshPath = () => {
        const p = `/proj_${randomBytes(8).toString("hex")}`;
        seededProjects.push(p.slice(1));
        return p;
      };

      /** Create a project at `projectPath` owned by `userId`, through the
       *  store a connector call binds for that user. */
      const seedAs = (userId: string, projectPath: string, given: string) =>
        seedProject(
          new PgS3ProjectStore(backend, { projectId: projectPath.slice(1), anchorPath: projectPath, ownerId: userId }),
          projectPath,
          given,
        );

      /** `projects.owner_id` for a path's id: empty when the project has no row. */
      async function ownerOf(projectPath: string): Promise<Array<string | null>> {
        const rows = await backend.pool.query<{ owner_id: string | null }>(
          "SELECT owner_id FROM projects WHERE project_id = $1",
          [projectPath.slice(1)],
        );
        return rows.rows.map((r) => r.owner_id);
      }

      /** One connector tools/call over raw fetch. */
      async function connCall(token: string | null, name: string, args: Record<string, unknown>) {
        const res = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
        return { status: res.status, text: await res.text() };
      }

      /** The door's answer to a `connCall` naming a project that is not the caller's. */
      const NOT_YOURS = {
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: NOT_YOUR_PROJECT_MESSAGE }], isError: true },
      };

      afterAll(async () => {
        // Ordered: projects reference users with no ON DELETE.
        for (const projectId of seededProjects) await purge(projectId);
        for (const userId of seededUsers) {
          await backend.pool.query("DELETE FROM users WHERE id = $1", [userId]);
        }
      });

      it("an ended grant is a 401", async () => {
        const { token } = await seedConnector({ ended: true });
        const r = await connCall(token, "convert_calendar", {});
        expect(r.status, r.text).toBe(401);
      });

      it("a blocked user is a 401", async () => {
        const { token } = await seedConnector({ blocked: true });
        const r = await connCall(token, "convert_calendar", {});
        expect(r.status, r.text).toBe(401);
      });

      it.each([
        ["with no FamilySearch token", "none"],
        ["whose FamilySearch token will not decrypt", "undecryptable"],
      ] as const)("a user %s is a 401 with the SAME body as an unknown token", async (_label, familySearch) => {
        const { token } = await seedConnector({ familySearch });
        const [refused, unknown] = await Promise.all([
          connCall(token, "convert_calendar", {}),
          connCall(`conn-${randomUUID()}`, "convert_calendar", {}),
        ]);
        expect(refused.status, refused.text).toBe(401);
        expect(JSON.parse(refused.text)).toEqual(JSON.parse(unknown.text));
      });

      it("an ended grant and a blocked user get the SAME body as an unknown token", async () => {
        const ended = await seedConnector({ ended: true });
        const blocked = await seedConnector({ blocked: true });
        const [a, b, c] = await Promise.all([
          connCall(ended.token, "convert_calendar", {}),
          connCall(blocked.token, "convert_calendar", {}),
          connCall(`conn-${randomUUID()}`, "convert_calendar", {}),
        ]);
        // A caller must not learn WHICH check refused it.
        expect(JSON.parse(a.text)).toEqual(JSON.parse(c.text));
        expect(JSON.parse(b.text)).toEqual(JSON.parse(c.text));
      });

      it("two users are isolated: B cannot read A's project, by id or by guessing", async () => {
        const a = await seedConnector();
        const b = await seedConnector();
        const projectPath = freshPath();
        const canary = `ALPHA-${randomUUID()}`;

        // A's first write claims the project: the store the door binds for A,
        // carrying A's owner id. Its one tree person carries the canary as its id.
        await seedAs(a.userId, projectPath, "Alpha");
        await runWithProjectStore(ownedStore(projectPath, a.userId), () =>
          atomicWriteJson(projectPath, "tree.gedcomx.json", {
            persons: [{ id: canary, gender: "Male", names: [{ id: "N1", preferred: true, given: "Alpha", surname: "Person" }] }],
            relationships: [],
            sources: [],
          }),
        );

        // The canary has to be a string A's project ACTUALLY contains, or the
        // "reads nothing" half cannot fail. Prove it is one by reading it back
        // as A first: the same assertion that must hold for B is shown here to
        // be false for A, so a regression that let B's refusal carry A's
        // payload -- or that moved the owner check after the store read --
        // reddens this test instead of passing it.
        const mine = await connCall(a.token, "source_screen", { projectPath, personId: canary });
        expect(mine.status, mine.text).toBe(200);
        expect(toolBody(mine).ok, mine.text).toBe(true);
        expect(mine.text, "the canary must be in A's own project").toContain(canary);

        // B names the same project: refused, and reads nothing. The refusal is
        // a tool error now, so the status no longer tells it from A's answer:
        // the whole body is the refusal and nothing else.
        const read = await connCall(b.token, "source_screen", { projectPath, personId: canary });
        expect(read.status, read.text).toBe(200);
        expect(JSON.parse(read.text)).toEqual(NOT_YOURS);
        expect(read.text).not.toContain(canary);
      });

      it("a call naming another user's project writes NOTHING", async () => {
        const a = await seedConnector();
        const b = await seedConnector();
        const projectPath = freshPath();
        const projectId = projectPath.slice(1);
        await seedAs(a.userId, projectPath, "Alpha");
        // Versions, not row counts: a write that got through would rewrite A's
        // existing research.json row in place, which a count cannot see.
        const versions = async () =>
          (
            await backend.pool.query<{ name: string; version: string }>(
              "SELECT name, version FROM documents WHERE project_id = $1 ORDER BY name",
              [projectId],
            )
          ).rows;
        const before = await versions();
        expect(before.length).toBeGreaterThan(0);
        const stagedBefore = await stagedIds(projectId);
        // A survey that stages its answer and files the place's collections, so
        // both writes would land if the door admitted it.
        const r = await connCall(b.token, "external_links_search", linksArgs(projectPath));
        expect(r.status, r.text).toBe(200);
        expect(JSON.parse(r.text)).toEqual(NOT_YOURS);
        expect(await versions()).toEqual(before);
        expect(await stagedIds(projectId)).toEqual(stagedBefore);
        // The same survey as the owner does write, so the checks above can fail.
        const mine = await connCall(a.token, "external_links_search", linksArgs(projectPath));
        expect(toolBody(mine).staged?.resultsRef, mine.text).toMatch(/^results\/\.staging\//);
        expect(await versions()).not.toEqual(before);
        expect(await stagedIds(projectId)).not.toEqual(stagedBefore);
      });

      it("a project whose owner_id is NULL is refused: a connector never claims an ownerless project", async () => {
        const a = await seedConnector();
        const projectPath = freshPath();
        const projectId = projectPath.slice(1);
        // The engine's own ownerless project, exactly as the worker creates one.
        await backend.pool.query("INSERT INTO projects (project_id) VALUES ($1)", [projectId]);
        const r = await connCall(a.token, "source_screen", { projectPath, personId: "I1" });
        expect(r.status, r.text).toBe(200);
        expect(JSON.parse(r.text)).toEqual(NOT_YOURS);
      });

      it("a call naming a fresh path that holds no project is refused, and claims and stages nothing", async () => {
        const a = await seedConnector();
        const projectPath = freshPath();
        const r = await connCall(a.token, "external_links_search", linksArgs(projectPath));
        expect(r.status, r.text).toBe(200);
        const { result } = JSON.parse(r.text);
        expect(result.isError, r.text).not.toBe(true);
        expect(JSON.parse(result.content[0].text)).toMatchObject({ error: notAProjectRefusal(projectPath) });
        expect(await ownerOf(projectPath)).toEqual([]);
        expect(await stagedIds(projectPath.slice(1))).toEqual([]);
        // Once the path holds the caller's project, the same call runs and stages there.
        await seedAs(a.userId, projectPath, "Alpha");
        const mine = await connCall(a.token, "external_links_search", linksArgs(projectPath));
        expect(toolBody(mine).staged?.resultsRef, mine.text).toMatch(/^results\/\.staging\//);
      });

      it("staging and a scan on a fresh path land and claim it for the caller", async () => {
        const a = await seedConnector();
        const projectPath = freshPath();
        const store = new PgS3ProjectStore(backend, {
          projectId: projectPath.slice(1),
          anchorPath: projectPath,
          ownerId: a.userId,
        });
        const read = { persons: [], relationships: [], sources: [] };
        const { staged, imageRef } = await runWithProjectStore(store, async () => ({
          staged: await stageSearchResults({
            projectPath,
            tool: "person_read",
            response: { query: { personId: "KNDX-MKG" }, results: [{ personId: "KNDX-MKG", gedcomx: read }] },
          }),
          imageRef: await saveSourceImage({ projectPath, imageKey: "scan_1", bytes: new Uint8Array([1, 2, 3]) }),
        }));
        expect(staged?.resultsRef).toMatch(/^results\/\.staging\//);
        expect(imageRef).toBe("images/scan_1.jpg");
        expect(await ownerOf(projectPath)).toEqual([a.userId]);
      });

      /** A project `userId` owns, written through the store a connector binds. */
      async function seedOwned(userId: string, objective: string): Promise<string> {
        const projectPath = freshPath();
        const store = new PgS3ProjectStore(backend, {
          projectId: projectPath.slice(1),
          anchorPath: projectPath,
          ownerId: userId,
        });
        await store.writeJson(projectPath, "research.json", { project: { objective } });
        return projectPath;
      }

      /** What a tool answered: the body of an admitted, non-error result. */
      function toolBody(r: { status: number; text: string }): Record<string, any> {
        expect(r.status, r.text).toBe(200);
        const { result } = JSON.parse(r.text);
        expect(result.isError, r.text).not.toBe(true);
        return JSON.parse(result.content[0].text);
      }

      it("a two-call batch is refused", async () => {
        const a = await seedConnector();
        const one = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "convert_calendar", arguments: {} } };
        const res = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${a.token}`,
          },
          body: JSON.stringify([one, one]),
        });
        expect(res.status).toBe(400);
        expect((await res.text())).toMatch(/batch is not supported/);
      });

      it("a connector token sent with the WORKER's headers is 403 and reads nothing", async () => {
        const a = await seedConnector();
        // The project header routes to the worker path, where only a stamp on
        // an open turn admits — a connector token is not one.
        const workerProject = newProject();
        const turnId = await seedTurn(workerProject, null);
        const r = await call(
          { projectId: workerProject, turnId, bearer: a.token },
          "source_screen",
          { projectPath: ANCHOR, personId: "I1" },
        );
        expect(r.status, r.text).toBe(403);
      });

      /** `userId`'s store on a path they own, for seeding what a tool would have written. */
      const ownedStore = (projectPath: string, userId: string) =>
        new PgS3ProjectStore(backend, { projectId: projectPath.slice(1), anchorPath: projectPath, ownerId: userId });

      /** A signed /img link to one of the project's images, as a path on the test's own
       *  port. Nothing in the tool server signs one any more; this signs with the
       *  process's own key, as the route verifies. */
      async function imagePath(projectPath: string, id: string): Promise<string> {
        return `/img?t=${processImageTokens.sign(projectPath.slice(1), id).token}`;
      }

      const imageBytes = async (path: string): Promise<Buffer> => {
        const res = await fetch(`${base}${path}`);
        expect(res.status).toBe(200);
        return Buffer.from(await res.arrayBuffer());
      };

      it("a scan written to A's project is served by /img with the same bytes", async () => {
        const a = await seedConnector();
        const projectPath = await seedOwned(a.userId, "scanned");
        const scan = randomBytes(4096);
        await ownedStore(projectPath, a.userId).writeBytes(projectPath, "images/scan.jpg", scan);
        const res = await fetch(`${base}${await imagePath(projectPath, "images/scan.jpg")}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("image/jpeg");
        expect(Buffer.from(await res.arrayBuffer()).equals(scan)).toBe(true);
      });

      it("A's token never returns B's same-named image", async () => {
        const a = await seedConnector();
        const b = await seedConnector();
        const pathA = await seedOwned(a.userId, "A's");
        const pathB = await seedOwned(b.userId, "B's");
        const scanA = randomBytes(1024);
        const scanB = randomBytes(1024);
        await ownedStore(pathA, a.userId).writeBytes(pathA, "images/scan.jpg", scanA);
        await ownedStore(pathB, b.userId).writeBytes(pathB, "images/scan.jpg", scanB);
        const fromA = await imageBytes(await imagePath(pathA, "images/scan.jpg"));
        const fromB = await imageBytes(await imagePath(pathB, "images/scan.jpg"));
        expect(fromA.equals(scanA)).toBe(true);
        expect(fromB.equals(scanB)).toBe(true);
        expect(fromA.equals(scanB)).toBe(false);
      });

      it("a good token with no blob row is 404", async () => {
        const a = await seedConnector();
        const projectPath = await seedOwned(a.userId, "no scan");
        const res = await fetch(`${base}${await imagePath(projectPath, "images/absent.jpg")}`);
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: "Not found" });
      });

      // The race the door CANNOT decide: it sees no projects row for either
      // user, so both are admitted and the first write has to settle it.
      // Driven at the store level because through the door it is not a race at
      // all — B is refused by the owner check before bindStore.
      it("two stores racing on one fresh id: the loser cannot write into the winner's project", async () => {
        const a = await seedConnector();
        const b = await seedConnector();
        const projectPath = freshPath();
        const projectId = projectPath.slice(1);

        const storeFor = (ownerId: string) =>
          new PgS3ProjectStore(backend, { projectId, anchorPath: projectPath, ownerId });

        await storeFor(a.userId).writeJson(projectPath, "research.json", { winner: a.userId });
        await expect(
          storeFor(b.userId).writeJson(projectPath, "research.json", { loser: b.userId }),
        ).rejects.toThrow(/belongs to another account/);

        const owner = await backend.pool.query<{ owner_id: string }>(
          "SELECT owner_id FROM projects WHERE project_id = $1",
          [projectId],
        );
        expect(owner.rows[0]?.owner_id).toBe(a.userId);
      });
    });

    describe("the project check (U4): the bearer must be the stamped grant of an open turn on the project", () => {
      // Patron A works project A on turn A; patron B works project B on turn B.
      let idA: string;
      let idB: string;
      let turnA: string;
      let turnB: string;
      const tokA = `tok-a-${randomUUID()}`;
      const tokB = `tok-b-${randomUUID()}`;

      beforeAll(async () => {
        idA = newProject();
        idB = newProject();
        turnA = await seedTurn(idA, tokA);
        turnB = await seedTurn(idB, tokB);
        await seed(idA, "Owner");
        // B already holds a document, a blob and a staged result.
        const storeB = new PgS3ProjectStore(backend, { projectId: idB, anchorPath: ANCHOR });
        await storeB.writeJson(ANCHOR, "notes.json", { owner: "B" });
        await storeB.writeBytes(ANCHOR, "images/b.bin", new Uint8Array([1, 2, 3]));
        await storeB.writeBytes(ANCHOR, "results/.staging/b.json", new TextEncoder().encode("{}"));
      });

      it("A's bearer on A's turn naming B's project: 403, and B's documents, blobs and staging are unchanged", async () => {
        const before = await rowCounts(idB);
        expect(before).toEqual({ documents: 1, blobs: 1, staging: 1 });
        bindStore.mockClear();
        const r = await call({ projectId: idB, turnId: turnA, bearer: tokA }, "external_links_search", linksArgs(ANCHOR));
        expect(r.status, r.text).toBe(403);
        expect(JSON.parse(r.text)).toEqual(FORBIDDEN_ATTEMPT);
        expect(r.text).not.toContain(tokA);
        expect(bindStore).not.toHaveBeenCalled();
        expect(await rowCounts(idB)).toEqual(before);
      });

      // B's fence is current here, so only the door's hash term stands between this
      // write and B's project.
      it("A's bearer on B's turn and B's project: 403, and nothing is written", async () => {
        const before = await rowCounts(idB);
        const r = await call({ projectId: idB, turnId: turnB, bearer: tokA }, "external_links_search", linksArgs(ANCHOR));
        expect(r.status, r.text).toBe(403);
        expect(JSON.parse(r.text)).toEqual(FORBIDDEN_ATTEMPT);
        expect(await rowCounts(idB)).toEqual(before);
      });

      it("A on A: 200, and the write lands", async () => {
        expect(await stagedIds(idA)).toEqual([]);
        const r = await call({ projectId: idA, turnId: turnA, bearer: tokA }, "external_links_search", linksArgs(ANCHOR));
        expect(r.status, r.text).toBe(200);
        expect(r.text).not.toContain('"isError":true');
        // Both of the survey's writes land in A's rows: the staged answer and the
        // collections filed under the surveyed place.
        expect(await stagedIds(idA)).toHaveLength(1);
        expect(await collectionPlaces(idA)).toContain("Ohio, United States");
      });

      it("an unknown bearer: 403", async () => {
        await expectForbidden({ projectId: idA, turnId: turnA, bearer: `tok-${randomUUID()}` }, "unknown bearer");
      });

      it("no Authorization header: 403", async () => {
        await expectForbidden({ projectId: idA, turnId: turnA }, "no bearer");
      });

      it("an unfenced project request: 403", async () => {
        await expectForbidden({ projectId: idA, bearer: tokA }, "no fence");
      });

      it("a NULL-owner project (claimed, never stamped): 403", async () => {
        const orphan = newProject();
        await backend.pool.query("INSERT INTO projects (project_id, owner_id) VALUES ($1, NULL)", [orphan]);
        const turn = await seedTurn(orphan, null);
        await expectForbidden({ projectId: orphan, turnId: turn, bearer: tokA }, "NULL owner, A's bearer");
        await expectForbidden({ projectId: orphan, turnId: turn, bearer: "" }, "NULL owner, empty bearer");
      });

      it("a completed turn's own bearer and fence: 403", async () => {
        const id = newProject();
        const tok = `tok-${randomUUID()}`;
        const turn = await seedTurn(id, tok);
        await expectAdmitted({ projectId: id, turnId: turn, bearer: tok }, "open turn");
        await backend.pool.query("UPDATE turns SET completed_at = now(), outcome = 'done' WHERE turn_id = $1", [turn]);
        await expectForbidden({ projectId: id, turnId: turn, bearer: tok }, "completed turn");
      });

      it("a re-claimed turn not yet stamped: 403 for every bearer", async () => {
        const id = newProject();
        const tok = `tok-${randomUUID()}`;
        const turn = await seedTurn(id, tok);
        await reclaim(turn);
        await expectForbidden({ projectId: id, turnId: turn, epoch: 2, bearer: tok }, "old bearer, fence 2");
        await expectForbidden({ projectId: id, turnId: turn, epoch: 1, bearer: tok }, "old bearer, fence 1");
        await expectForbidden({ projectId: id, turnId: turn, epoch: 2, bearer: `tok-${randomUUID()}` }, "new bearer");
      });

      it("a refresh between attempts: the re-claim stamps the new token, which is admitted; the old one is refused with either fence", async () => {
        const id = newProject();
        const oldTok = `tok-${randomUUID()}`;
        const newTok = `tok-${randomUUID()}`;
        const turn = await seedTurn(id, oldTok);
        await expectAdmitted({ projectId: id, turnId: turn, epoch: 1, bearer: oldTok }, "first attempt");
        await reclaim(turn);
        await expectForbidden({ projectId: id, turnId: turn, epoch: 2, bearer: oldTok }, "old token before restamp");
        await stamp(turn, newTok);
        await expectAdmitted({ projectId: id, turnId: turn, epoch: 2, bearer: newTok }, "new token, fence 2");
        await expectForbidden({ projectId: id, turnId: turn, epoch: 1, bearer: oldTok }, "old token, fence 1");
        await expectForbidden({ projectId: id, turnId: turn, epoch: 2, bearer: oldTok }, "old token, fence 2");
      });

      it("no project header: no U4 check, a store tool says projectPath is required and convert_calendar answers — on the CONNECTOR door", async () => {
        // A request with no project header used to skip every check and run
        // store-less. Under one front door (E1) it is a connector request, so
        // it needs a connector token; `tokA` is a worker bearer and would be a
        // 401. The case's point — no U4 check, store-less tools still answer —
        // is unchanged.
        const conn = await backend.pool.query<{ id: string }>(
          "INSERT INTO users (id, email) VALUES ($1, $2) RETURNING id",
          [`u_nph_${randomUUID()}`, `nph-${randomUUID()}@test.invalid`],
        );
        const userId = conn.rows[0]!.id;
        noProjectHeaderUser = userId;
        const token = `conn-${randomUUID()}`;
        await backend.pool.query(
          "INSERT INTO familysearch_tokens (user_id, access_token_enc, expires_at, granted_at) " +
            "VALUES ($1, $2, now() + interval '1 hour', now())",
          [userId, encrypt("fs-token", TEST_ENC_KEY)],
        );
        await backend.pool.query(
          "INSERT INTO connector_tokens (token_sha256, user_id, client_id, scopes, expires_at) " +
            "VALUES ($1, $2, 'test', ARRAY['mcp'], now() + interval '1 hour')",
          [createHash("sha256").update(token, "utf8").digest("hex"), userId],
        );
        const client = await connect({ bearer: token });
        // A store tool with no project reached no store, and says so.
        bindStore.mockClear();
        // source_screen answers it as a refusal (`ok: false`), not a thrown error.
        const read = await client.callTool({ name: "source_screen", arguments: { personId: "I1" } });
        expect(JSON.parse(textOf(read)).ok, textOf(read)).toBe(false);
        expect(textOf(read)).toContain("This call named no project, so no project is bound");
        // A store-less tool answers with no project.
        const converted = await client.callTool({
          name: "convert_calendar",
          arguments: { date: { year: 1750, month: 2, day: 10 }, corrections: { osNsYear: true } },
        });
        expect(converted.isError ?? false).toBe(false);
        expect(JSON.parse(textOf(converted)).ok).toBe(true);
        expect(bindStore).not.toHaveBeenCalled();
      });

      it("an unmigrated turns.bearer_sha256: /healthz answers 503 with a schema label", async () => {
        const scratch = `door_${randomUUID().replace(/-/g, "")}`;
        await backend.pool.query(`CREATE DATABASE ${scratch}`);
        const options = protoBackendOptions();
        const dsn = new URL(options.dsn);
        dsn.pathname = `/${scratch}`;
        const unmigrated = createPgS3Backend({ ...options, dsn: dsn.toString() });
        let door: HttpServer | undefined;
        try {
          // Every store table exists; only the stamp column is missing.
          for (const table of ["documents", "blobs", "staging", "projects"]) {
            await unmigrated.pool.query(`CREATE TABLE ${table} (project_id text)`);
          }
          await unmigrated.pool.query("CREATE TABLE turns (turn_id text, project_id text, claim_epoch bigint)");
          // Present so this case isolates the missing COLUMN. The connector
          // door reads this table too (017), so STORE_TABLES covers it — and
          // without it readiness would fail here for a different reason.
          await unmigrated.pool.query("CREATE TABLE connector_tokens (token_sha256 text)");
          door = await startHttpServer({
            host: "127.0.0.1",
            port: 0,
            baseConfig: {},
            bindStore,
            authorize: (req) => authorizeAttempt(unmigrated, req),
            // This door runs against a database with no connector tables, so
            // the lookups would throw; the cases here never present a connector
            // token, and a throw is never an admission.
            lookupConnector: async () => null,
            projectOwner: async () => ({ exists: false, ownerId: null }),
            ownedProjects: async () => ({ ids: [], truncated: false }),
            checkReady: () => unmigrated.checkReady(),
          });
          const address = door.address();
          if (!address || typeof address !== "object") throw new Error("server did not bind a port");
          const res = await fetch(`http://127.0.0.1:${address.port}/healthz`);
          const text = await res.text();
          expect(res.status, text).toBe(503);
          expect(JSON.parse(text)).toMatchObject({
            ok: false,
            checks: { postgres: { ok: false, error: "schema: missing turns.bearer_sha256" }, s3: { ok: true } },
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
  });
}
