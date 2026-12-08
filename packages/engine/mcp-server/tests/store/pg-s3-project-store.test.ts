import { describe, it, expect, afterAll, afterEach, beforeAll, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import pg from "pg";
import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import {
  authorizeAttempt,
  CLAIM_FENCE_SQL,
  CLAIM_PRECHECK_SQL,
  createPgS3Backend,
  MAX_DOCUMENT_BYTES,
  PgS3Backend,
  PgS3ProjectStore,
  StaleClaimError,
} from "../../src/store/pg-s3-project-store.js";
import { runProjectStoreConformance, type StoreFixture } from "./conformance.js";
import { protoBackendOptions, PROTO_S3_KEYLESS } from "./pg-s3-test-env.js";

// The Postgres/S3 backend against a live stack: `make proto-store-test` starts
// the compose postgres + minio and sets these. Without them the file registers
// one skipped suite whose name says so, so a plain `npm test` stays green and
// still shows that this backend was not exercised. The cases that need no
// stack — the projectId guard, the two timeouts, the credential chain and the
// readiness probe's failure paths — run either way.

const DSN = process.env.PROTO_PG_DSN;
const ENDPOINT = process.env.PROTO_S3_ENDPOINT;
const BUCKET = process.env.PROTO_S3_BUCKET ?? "projects";

const ANCHOR = "/project";
const MISSING = "/elsewhere";

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** One write's object key: `<projectId>/<ref>/<uuid>`. */
const objectKeyFor = (projectId: string, ref: string): RegExp =>
  new RegExp(`^${projectId}/${ref.replace(/[.]/g, "\\.")}/[0-9a-f-]{36}$`);

describe("PgS3ProjectStore without a stack", () => {
  const s3 = {
    endpoint: "http://127.0.0.1:1",
    bucket: "projects",
    accessKeyId: "x",
    secretAccessKey: "y",
    forcePathStyle: true,
  };

  // Every variable that sends the SDK default chain somewhere other than the
  // `AWS_*` key pair, cleared: this laptop's ~/.aws, a container credentials
  // URI, a web-identity token, and — unless a case asks for it — instance
  // metadata (which answers on Azure runners). Undone by vi.unstubAllEnvs().
  function isolateChain({ metadata = false } = {}): void {
    for (const name of [
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "AWS_PROFILE",
      "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
      "AWS_WEB_IDENTITY_TOKEN_FILE",
    ]) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", "/nonexistent");
    vi.stubEnv("AWS_CONFIG_FILE", "/nonexistent");
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", metadata ? undefined : "true");
  }

  const keyless = { endpoint: s3.endpoint, bucket: s3.bucket, forcePathStyle: s3.forcePathStyle };

  it("rejects a projectId that cannot be an S3 key prefix on its own", async () => {
    const backend = createPgS3Backend({ dsn: "postgresql://x:y@127.0.0.1:1/z", s3 });
    try {
      for (const bad of ["p/q", "", "..", ".", "/p", "p q", "-p", "p\u0000"]) {
        expect(
          () => new PgS3ProjectStore(backend, { projectId: bad, anchorPath: ANCHOR }),
          JSON.stringify(bad),
        ).toThrow(/S3 key prefix/);
      }
      for (const ok of ["p", randomUUID(), "proj_1.2-x", "7"]) {
        expect(() => new PgS3ProjectStore(backend, { projectId: ok, anchorPath: ANCHOR }), ok).not.toThrow();
      }
    } finally {
      await backend.close();
    }
  });

  it("lets a missing projectPath reach the tool's own loud answer, and writes nothing, before touching the database", async () => {
    const backend = createPgS3Backend({ dsn: "postgresql://x:y@127.0.0.1:1/z", s3 });
    const store = new PgS3ProjectStore(backend, { projectId: "p", anchorPath: ANCHOR });
    try {
      for (const missing of [undefined, null, "", "  ", 7]) {
        // The body runs, unlocked, so the tool's read can answer it; a write in it refuses.
        expect(await store.withTransaction(missing as never, async () => 1), String(missing)).toBe(1);
        await expect(
          store.withTransaction(missing as never, () => store.writeJson(missing as never, "research.json", {})),
        ).rejects.toThrow(/^projectPath is required$/);
        await expect(store.writeJson(missing as never, "research.json", {})).rejects.toThrow(
          /^projectPath is required$/,
        );
      }
      await expect(store.withTransaction(MISSING, async () => 1)).rejects.toThrow(/not this store's project/);
    } finally {
      await backend.close();
    }
  });

  it("exposes its projectId — the identity a process-lifetime cache keys on for patron isolation (#2457 B2)", async () => {
    // The shared-process cap isolation (truncatedImageKey) keys on the bound
    // store's `projectId`. If an isolating backend omitted the optional field it
    // would silently fall back to the shared anchor projectPath and collide, so
    // pin that PgS3 — the isolating backend — actually surfaces it.
    const backend = createPgS3Backend({ dsn: "postgresql://x:y@127.0.0.1:1/z", s3 });
    try {
      const store = new PgS3ProjectStore(backend, { projectId: "proj_alice", anchorPath: ANCHOR });
      expect(store.projectId).toBe("proj_alice");
    } finally {
      await backend.close();
    }
  });

  describe("readiness", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("fails both checks with a label, not a message, when neither store is reachable", async () => {
      const lines: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation((chunk: any) => {
        lines.push(String(chunk));
        return true;
      });
      const backend = createPgS3Backend({ dsn: "postgresql://ready-user:ready-pw@127.0.0.1:1/z", s3 });
      try {
        const report = await backend.checkReady();
        expect(report).toEqual({
          ok: false,
          checks: { postgres: { ok: false, error: "ECONNREFUSED" }, s3: { ok: false, error: "ECONNREFUSED" } },
        });
        // The first probe logs each check's state once; an unchanged second one logs nothing.
        const logged = () => lines.filter((l) => l.startsWith("readiness:"));
        expect(logged()).toHaveLength(2);
        await backend.checkReady();
        expect(logged()).toHaveLength(2);
      } finally {
        await backend.close();
      }
    });

    it("an idle-client pool error does not throw", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const backend = createPgS3Backend({ dsn: "postgresql://x:y@127.0.0.1:1/z", s3 });
      try {
        const e: NodeJS.ErrnoException = new Error("Connection terminated unexpectedly");
        e.code = "ECONNRESET";
        expect(() => backend.pool.emit("error", e)).not.toThrow();
      } finally {
        await backend.close();
      }
    });

    it("a probe client that errors after connect does not throw", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      // pg's socket-event path: connected, the query hangs, then the client
      // emits 'error' (node_modules/pg/lib/client.js _handleErrorEvent). With no
      // listener that emit is an uncaught exception, which fails the run.
      const heard: number[] = [];
      class ErroringClient extends EventEmitter {
        async connect(): Promise<void> {
          heard.push(this.listenerCount("error"));
          setImmediate(() => this.emit("error", Object.assign(new Error("socket died"), { code: "ECONNRESET" })));
        }
        query(): Promise<never> {
          return new Promise(() => {});
        }
        async end(): Promise<void> {}
      }
      // A constructor that returns its own object: `new` then yields the fake.
      vi.spyOn(pg, "Client").mockImplementation(function () {
        return new ErroringClient();
      } as any);
      const backend = createPgS3Backend({ dsn: "postgresql://x:y@127.0.0.1:1/z", s3 });
      try {
        const report = await backend.checkReady(300);
        expect(report.checks.postgres).toEqual({ ok: false, error: "TimeoutError" });
        expect(heard).toEqual([1]);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } finally {
        await backend.close();
      }
    });

    it("an S3 probe does not queue behind the process client's held sockets", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      // Smithy's default agent caps a handler at 50 sockets: hold that many
      // GETs open on the process client, and answer HeadBucket at once.
      let held = 0;
      const holding = http.createServer((req, res) => {
        if (req.method === "HEAD") {
          res.writeHead(200).end();
          return;
        }
        held++;
      });
      await new Promise<void>((resolve) => holding.listen(0, "127.0.0.1", resolve));
      const port = (holding.address() as net.AddressInfo).port;
      const backend = createPgS3Backend({
        dsn: "postgresql://x:y@127.0.0.1:1/z",
        s3: { ...s3, endpoint: `http://127.0.0.1:${port}` },
      });
      // Warm first: concurrent cold sends each build their own agent, which
      // would hide the cap.
      await backend.s3.send(new HeadBucketCommand({ Bucket: "b" }));
      const transfers = Array.from({ length: 50 }, (_, i) =>
        backend.s3.send(new GetObjectCommand({ Bucket: "b", Key: `k${i}` })).catch(() => {}),
      );
      try {
        const deadline = Date.now() + 5000;
        while (held < 50 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        expect(held).toBe(50);
        const report = await backend.checkReady();
        expect(report.checks.s3).toEqual({ ok: true });
      } finally {
        await backend.close();
        holding.closeAllConnections();
        await new Promise<void>((resolve) => holding.close(() => resolve()));
        await Promise.all(transfers);
      }
    });

    it("a failed S3 probe is not retried", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      let requests = 0;
      const unavailable = http.createServer((_req, res) => {
        requests++;
        res.writeHead(503).end();
      });
      await new Promise<void>((resolve) => unavailable.listen(0, "127.0.0.1", resolve));
      const port = (unavailable.address() as net.AddressInfo).port;
      const backend = createPgS3Backend({
        dsn: "postgresql://x:y@127.0.0.1:1/z",
        s3: { ...s3, endpoint: `http://127.0.0.1:${port}` },
      });
      try {
        const report = await backend.checkReady();
        expect(report.checks.s3.ok).toBe(false);
        // The process client's default three attempts would land inside this wait.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        expect(requests).toBe(1);
      } finally {
        await backend.close();
        unavailable.closeAllConnections();
        await new Promise<void>((resolve) => unavailable.close(() => resolve()));
      }
    });
  });

  describe("credentials", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("fails a keyless S3 call loudly and fast when no credential source exists", async () => {
      isolateChain();
      const backend = createPgS3Backend({ dsn: "postgresql://x:y@127.0.0.1:1/z", s3: keyless });
      try {
        const t0 = Date.now();
        // Credentials resolve before any socket opens, so nothing listens here.
        await expect(
          backend.s3.send(new HeadObjectCommand({ Bucket: "projects", Key: "p/x/y" })),
        ).rejects.toMatchObject({ name: "CredentialsProviderError" });
        expect(Date.now() - t0).toBeLessThan(3000);
      } finally {
        await backend.close();
      }
    }, 5000);

    it("resolves keyless credentials from the SDK default chain", async () => {
      isolateChain();
      vi.stubEnv("AWS_ACCESS_KEY_ID", "envkey");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "envsecret");
      const backend = createPgS3Backend({ dsn: "postgresql://x:y@127.0.0.1:1/z", s3: keyless });
      try {
        const creds = await backend.s3.config.credentials();
        expect(creds.accessKeyId).toBe("envkey");
      } finally {
        await backend.close();
      }
    });

    it("signs with static keys over the default chain when both are given", async () => {
      isolateChain();
      vi.stubEnv("AWS_ACCESS_KEY_ID", "envkey");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "envsecret");
      const backend = createPgS3Backend({ dsn: "postgresql://x:y@127.0.0.1:1/z", s3 });
      try {
        const creds = await backend.s3.config.credentials();
        expect(creds.accessKeyId).toBe("x");
      } finally {
        await backend.close();
      }
    });

    it("treats empty keys as absent and refuses exactly one", async () => {
      isolateChain();
      vi.stubEnv("AWS_ACCESS_KEY_ID", "envkey");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "envsecret");
      const backend = createPgS3Backend({
        dsn: "postgresql://x:y@127.0.0.1:1/z",
        s3: { ...keyless, accessKeyId: "", secretAccessKey: "" },
      });
      try {
        expect((await backend.s3.config.credentials()).accessKeyId).toBe("envkey");
      } finally {
        await backend.close();
      }
      for (const half of [{ accessKeyId: "x" }, { secretAccessKey: "y" }, { accessKeyId: "x", secretAccessKey: "" }]) {
        expect(
          () => createPgS3Backend({ dsn: "postgresql://x:y@127.0.0.1:1/z", s3: { ...keyless, ...half } }),
          JSON.stringify(half),
        ).toThrow(/set together/);
      }
    });
  });

  describe("timeouts", () => {
    // A listener that accepts every connection and never sends a byte: the
    // stalled-host shape both clients would otherwise wait on forever.
    let accepted = 0;
    const server = net.createServer((socket) => {
      accepted++;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    const sockets = new Set<net.Socket>();
    let port = 0;

    beforeAll(async () => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      port = (server.address() as net.AddressInfo).port;
    });

    afterAll(async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    function silentBackend(): PgS3Backend {
      return createPgS3Backend({
        dsn: `postgresql://postgres:x@127.0.0.1:${port}/x`,
        s3: { ...s3, endpoint: `http://127.0.0.1:${port}` },
        timeouts: { connectMs: 300, s3RequestMs: 300 },
      });
    }

    it("rejects a Postgres connection that never completes", async () => {
      const backend = silentBackend();
      try {
        const store = new PgS3ProjectStore(backend, { projectId: "p", anchorPath: ANCHOR });
        const t0 = Date.now();
        await expect(store.classifyProject(ANCHOR)).rejects.toThrow(/timeout/i);
        expect(Date.now() - t0).toBeLessThan(3000);
      } finally {
        await backend.close();
      }
    }, 5000);

    it("rejects an S3 request that never answers", async () => {
      const backend = silentBackend();
      try {
        const t0 = Date.now();
        // Straight at the client: every store method reaches Postgres before
        // S3, so this is the only way to reach the S3 timeout alone.
        await expect(
          backend.s3.send(new HeadObjectCommand({ Bucket: "projects", Key: "p/x/y" })),
        ).rejects.toMatchObject({ name: "TimeoutError" });
        // Three attempts of 300 ms plus the SDK's backoff.
        expect(Date.now() - t0).toBeLessThan(4000);
      } finally {
        await backend.close();
      }
    }, 5000);

    it("bounds a keyless S3 call whose instance-metadata lookup never answers", async () => {
      isolateChain({ metadata: true });
      vi.stubEnv("AWS_EC2_METADATA_SERVICE_ENDPOINT", `http://127.0.0.1:${port}`);
      const backend = createPgS3Backend({ dsn: "postgresql://x:y@127.0.0.1:1/z", s3: keyless });
      const acceptedBefore = accepted;
      try {
        const t0 = Date.now();
        // The SDK's 1 s metadata timeout, a v2 token request then the v1
        // fallback: about 2 s. The bound guards against a hang (the 90 s
        // request timeout, or none), so it sits far above 2 s: at 4 s it failed
        // 1 run in 10 on a CPU-saturated host, at 4.7-4.9 s.
        await expect(
          backend.s3.send(new HeadObjectCommand({ Bucket: "projects", Key: "p/x/y" })),
        ).rejects.toMatchObject({ name: "CredentialsProviderError" });
        expect(Date.now() - t0).toBeLessThan(15_000);
        // The lookup reached the silent listener, not a real metadata service.
        expect(accepted).toBeGreaterThan(acceptedBefore);
      } finally {
        await backend.close();
        vi.unstubAllEnvs();
      }
    }, 20_000);

    /** A silent backend whose own timeouts are far longer than any readiness
     *  deadline, so only the probe's race can bound it. */
    function slowSilentBackend(s3Options: Partial<typeof s3> = s3): PgS3Backend {
      return createPgS3Backend({
        dsn: `postgresql://ready-user:ready-pw@127.0.0.1:${port}/x`,
        s3: { ...s3, ...s3Options, endpoint: `http://127.0.0.1:${port}` },
        timeouts: { connectMs: 10_000, s3RequestMs: 10_000 },
      });
    }

    /** Neither label carries the DSN's user, password or host, or either key. */
    function expectNoSecrets(report: unknown): void {
      expect(JSON.stringify(report)).not.toMatch(/ready-user|ready-pw|127\.0\.0\.1|"x"|"y"/);
    }

    describe("readiness", () => {
      beforeAll(() => {
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      });
      afterAll(() => {
        vi.restoreAllMocks();
      });

      it("checkReady fails both checks within the deadline against a silent host", async () => {
        const backend = slowSilentBackend();
        try {
          const t0 = Date.now();
          const report = await backend.checkReady(300);
          // Wide of the 300 ms deadline: under a parallel suite the event loop lags
          // past a second, and a probe the deadline did not cut never returns at all.
          expect(Date.now() - t0).toBeLessThan(3_000);
          expect(report.ok).toBe(false);
          expect(report.checks.postgres.ok).toBe(false);
          expect(report.checks.s3.ok).toBe(false);
          expectNoSecrets(report);
        } finally {
          await backend.close();
        }
      });

      it("checkReady bounds a keyless probe whose instance-metadata lookup never answers", async () => {
        isolateChain({ metadata: true });
        vi.stubEnv("AWS_EC2_METADATA_SERVICE_ENDPOINT", `http://127.0.0.1:${port}`);
        const backend = slowSilentBackend({ accessKeyId: undefined, secretAccessKey: undefined });
        try {
          const t0 = Date.now();
          const report = await backend.checkReady(300);
          // Wide of the 300 ms deadline: under a parallel suite the event loop lags
          // past a second, and a probe the deadline did not cut never returns at all.
          expect(Date.now() - t0).toBeLessThan(3_000);
          expect(report.checks.postgres.ok).toBe(false);
          expect(report.checks.s3).toEqual({ ok: false, error: "TimeoutError" });
          expectNoSecrets(report);
        } finally {
          await backend.close();
          vi.unstubAllEnvs();
        }
      });

      it("concurrent probes share one flight", async () => {
        const one = slowSilentBackend();
        const three = slowSilentBackend();
        try {
          let before = accepted;
          await one.checkReady(300);
          const perProbe = accepted - before;
          expect(perProbe).toBeGreaterThan(0);

          before = accepted;
          const reports = await Promise.all([three.checkReady(300), three.checkReady(300), three.checkReady(300)]);
          expect(accepted - before).toBe(perProbe);
          expect(reports[1]).toBe(reports[0]);
          expect(reports[2]).toBe(reports[0]);
        } finally {
          await one.close();
          await three.close();
        }
      });

      it("a probe after a timed-out one runs fresh", async () => {
        const backend = slowSilentBackend();
        try {
          const first = await backend.checkReady(300);
          expect(first.checks.postgres.ok).toBe(false);
          const before = accepted;
          const t0 = Date.now();
          const second = await backend.checkReady(300);
          // Wide of the 300 ms deadline: under a parallel suite the event loop lags
          // past a second, and a probe the deadline did not cut never returns at all.
          expect(Date.now() - t0).toBeLessThan(3_000);
          expect(second).not.toBe(first);
          expect(second.ok).toBe(false);
          // A new Postgres connection reached the silent listener.
          expect(accepted).toBeGreaterThan(before);
        } finally {
          await backend.close();
        }
      });
    });
  });

  describe("claim fence", () => {
    // A recording double: one pooled client that logs every statement and
    // answers the two claim checks with a configurable rowCount, a pool whose
    // autocommit `query` answers the pre-check the same way, and an S3 client
    // that records every send. `events` interleaves all three in call order,
    // with how many clients were checked out at each S3 send.
    // The real-Postgres race (a stale commit waiting on an in-flight claim) is
    // apps/server/tests/test_proto_fencing_pg.py; this pins statement order.
    const FENCE = { turnId: "turn-1", claimEpoch: "7" };

    function recording(answers: { precheck: number; fence: number; failOn?: string }) {
      const log: string[] = [];
      const events: string[] = [];
      let checkedOut = 0;
      const answer = async (text: string) => {
        if (answers.failOn && text.startsWith(answers.failOn)) throw new Error(`injected failure on ${answers.failOn}`);
        if (text === CLAIM_PRECHECK_SQL) return { rowCount: answers.precheck, rows: [] };
        if (text === CLAIM_FENCE_SQL) return { rowCount: answers.fence, rows: [] };
        return { rowCount: 0, rows: [] };
      };
      const client = {
        query: vi.fn(async (text: string, _values?: unknown[]) => {
          log.push(text);
          events.push(`client: ${text}`);
          return answer(text);
        }),
        release: vi.fn(() => {
          checkedOut -= 1;
          events.push("release");
        }),
      };
      const pool = {
        connect: vi.fn(async () => {
          checkedOut += 1;
          events.push("connect");
          return client;
        }),
        query: vi.fn(async (text: string, _values?: unknown[]) => {
          events.push(`pool: ${text}`);
          return answer(text);
        }),
      };
      const s3 = {
        send: vi.fn(async (cmd: unknown) => {
          events.push(`s3: ${(cmd as object).constructor.name} with ${checkedOut} client(s) checked out`);
          return {};
        }),
      };
      const backend = new PgS3Backend(pool as unknown as pg.Pool, s3 as never, "projects", {
        clientConfig: () => ({ connectionString: "postgresql://x:y@127.0.0.1:1/z" }),
        s3: s3 as never,
      });
      const deleted: string[] = [];
      vi.spyOn(backend, "deleteObjects").mockImplementation(async (keys) => {
        deleted.push(...keys);
      });
      const putKeys = () =>
        s3.send.mock.calls
          .map(([cmd]) => cmd)
          .filter((cmd): cmd is PutObjectCommand => cmd instanceof PutObjectCommand)
          .map((cmd) => cmd.input.Key as string);
      return { log, events, client, pool, s3, backend, deleted, putKeys };
    }

    const isWrite = (sql: string) => /^(INSERT|UPDATE|DELETE|WITH)\b/.test(sql);
    const fenced = (r: ReturnType<typeof recording>) =>
      new PgS3ProjectStore(r.backend, { projectId: "p", anchorPath: ANCHOR, fence: FENCE });

    // The write paths whose whole body runs in one transaction: the two that
    // would autocommit and put no object (fenced() gives them one), the two
    // that already run one, and a locked tool body.
    const TX_WRITES: Array<[string, (s: PgS3ProjectStore) => Promise<unknown>]> = [
      ["writeJson(document)", (s) => s.writeJson(ANCHOR, "research.json", { a: 1 })],
      ["remove", (s) => s.remove(ANCHOR, "images/x.jpg")],
      [
        "writeJsonBoth",
        (s) =>
          s.writeJsonBoth(ANCHOR, [
            { ref: "tree.gedcomx.json", data: {} },
            { ref: "research.json", data: {} },
          ]),
      ],
      ["appendText", (s) => s.appendText(ANCHOR, "results/scores.log", "x\n")],
      ["withTransaction(writeJson)", (s) => s.withTransaction(ANCHOR, () => s.writeJson(ANCHOR, "research.json", {}))],
    ];

    // The single blob or staged writes outside a transaction: the S3 PUT runs
    // with no client held, and only a short transaction indexes it.
    const OBJECT_WRITES: Array<[string, string, (s: PgS3ProjectStore) => Promise<unknown>]> = [
      ["writeBytes(blob)", "images/x.jpg", (s) => s.writeBytes(ANCHOR, "images/x.jpg", new Uint8Array([1, 2]))],
      ["writeJson(blob)", "results/r.json", (s) => s.writeJson(ANCHOR, "results/r.json", { a: 1 })],
      [
        "writeJson(staging)",
        "results/.staging/s.json",
        (s) => s.writeJson(ANCHOR, "results/.staging/s.json", { a: 1 }),
      ],
    ];

    it.each(TX_WRITES)("%s, fence current: BEGIN → pre-check → writes → share-locked fence → COMMIT, on one client", async (_name, write) => {
      const r = recording({ precheck: 1, fence: 1 });
      await write(fenced(r));
      expect(r.pool.query).not.toHaveBeenCalled();
      expect(r.pool.connect).toHaveBeenCalledTimes(1);
      const { log } = r;
      expect(log[0]).toBe("BEGIN");
      expect(log.at(-1)).toBe("COMMIT");
      expect(log.at(-2)).toBe(CLAIM_FENCE_SQL);
      const pre = log.indexOf(CLAIM_PRECHECK_SQL);
      const writes = log.flatMap((sql, i) => (isWrite(sql) ? [i] : []));
      expect(writes.length).toBeGreaterThan(0);
      // Right after BEGIN (and the advisory lock, when the path takes one).
      expect(log.slice(1, pre).every((sql) => sql.startsWith("SELECT pg_advisory_xact_lock"))).toBe(true);
      expect(pre).toBeLessThan(writes[0]);
      // The fence comes after the LAST write: at commit, not at BEGIN.
      expect(log.indexOf(CLAIM_FENCE_SQL)).toBeGreaterThan(writes.at(-1)!);
      expect(log.filter((sql) => sql === CLAIM_FENCE_SQL)).toHaveLength(1);
      // Both checks carry the turn, the store's project and the epoch.
      for (const sql of [CLAIM_PRECHECK_SQL, CLAIM_FENCE_SQL]) {
        expect(r.client.query).toHaveBeenCalledWith(sql, ["turn-1", "p", "7"]);
      }
    });

    it.each(TX_WRITES)("%s, superseded at commit: rejects with StaleClaimError and rolls back", async (_name, write) => {
      const r = recording({ precheck: 1, fence: 0 });
      const failed = write(fenced(r));
      await expect(failed).rejects.toBeInstanceOf(StaleClaimError);
      await expect(failed).rejects.toThrow(/newer attempt \(turn turn-1: claim epoch 7 is no longer current\)/);
      expect(r.log.at(-1)).toBe("ROLLBACK");
      expect(r.log).not.toContain("COMMIT");
      expect(r.pool.query).not.toHaveBeenCalled();
      // Every object the rolled-back transaction put is deleted again.
      expect(r.deleted).toEqual(expect.arrayContaining(r.putKeys()));
    });

    it.each(TX_WRITES)("%s, superseded at the pre-check: nothing runs, nothing is put", async (_name, write) => {
      const r = recording({ precheck: 0, fence: 1 });
      await expect(write(fenced(r))).rejects.toBeInstanceOf(StaleClaimError);
      expect(r.s3.send).not.toHaveBeenCalled();
      expect(r.log.filter(isWrite)).toEqual([]);
      expect(r.log).not.toContain(CLAIM_FENCE_SQL);
      expect(r.log.at(-1)).toBe("ROLLBACK");
    });

    it.each(OBJECT_WRITES)(
      "%s, fence current: pool pre-check → PUT with no client held → BEGIN, touch, upsert, fence, COMMIT on one client",
      async (_name, ref, write) => {
        const r = recording({ precheck: 1, fence: 1 });
        await write(fenced(r));
        const [key] = r.putKeys();
        expect(r.putKeys()).toHaveLength(1);
        expect(key).toMatch(objectKeyFor("p", ref));
        // The pre-check is the pool's only query, with the turn, project and epoch.
        expect(r.pool.query).toHaveBeenCalledTimes(1);
        expect(r.pool.query).toHaveBeenCalledWith(CLAIM_PRECHECK_SQL, ["turn-1", "p", "7"]);
        // The PUT: after the pre-check, before any client is checked out.
        expect(r.events.slice(0, 3)).toEqual([
          `pool: ${CLAIM_PRECHECK_SQL}`,
          "s3: PutObjectCommand with 0 client(s) checked out",
          "connect",
        ]);
        // One short transaction on one client: no second pre-check, the fence
        // after the index upsert and right before COMMIT, then the release.
        expect(r.pool.connect).toHaveBeenCalledTimes(1);
        expect(r.log).toHaveLength(5);
        expect(r.log[0]).toBe("BEGIN");
        expect(r.log[1]).toMatch(/^INSERT INTO projects\b/);
        expect(r.log[2]).toMatch(/^WITH prev AS \(SELECT s3_key FROM (staging|blobs)\b/);
        expect(r.log[3]).toBe(CLAIM_FENCE_SQL);
        expect(r.log[4]).toBe("COMMIT");
        expect(r.client.query).toHaveBeenCalledWith(CLAIM_FENCE_SQL, ["turn-1", "p", "7"]);
        expect(r.client.query.mock.calls[2][1]).toContain(key);
        expect(r.events.at(-1)).toBe("release");
        expect(r.deleted).toEqual([]);
      },
    );

    it.each(OBJECT_WRITES)("%s, superseded at commit: rolls back and deletes the object it put", async (_name, _ref, write) => {
      const r = recording({ precheck: 1, fence: 0 });
      const failed = write(fenced(r));
      await expect(failed).rejects.toBeInstanceOf(StaleClaimError);
      await expect(failed).rejects.toThrow(/newer attempt \(turn turn-1: claim epoch 7 is no longer current\)/);
      expect(r.log.at(-1)).toBe("ROLLBACK");
      expect(r.log).not.toContain("COMMIT");
      const keys = r.putKeys();
      expect(keys).toHaveLength(1);
      expect(r.deleted).toContain(keys[0]);
    });

    it.each(OBJECT_WRITES)("%s, the index transaction fails: the object it put is deleted", async (_name, _ref, write) => {
      const r = recording({ precheck: 1, fence: 1, failOn: "BEGIN" });
      await expect(write(fenced(r))).rejects.toThrow(/injected failure on BEGIN/);
      const keys = r.putKeys();
      expect(keys).toHaveLength(1);
      expect(r.deleted).toContain(keys[0]);
    });

    it.each(OBJECT_WRITES)("%s, superseded at the pre-check: no client, nothing put", async (_name, _ref, write) => {
      const r = recording({ precheck: 0, fence: 1 });
      await expect(write(fenced(r))).rejects.toBeInstanceOf(StaleClaimError);
      expect(r.s3.send).not.toHaveBeenCalled();
      expect(r.pool.connect).not.toHaveBeenCalled();
    });

    it("a fenced writeBytes inside a transaction keeps the in-transaction path: PUT on the open client, deleted on rollback", async () => {
      const r = recording({ precheck: 1, fence: 0 });
      const store = fenced(r);
      await expect(
        store.withTransaction(ANCHOR, () => store.writeBytes(ANCHOR, "images/x.jpg", new Uint8Array([1]))),
      ).rejects.toBeInstanceOf(StaleClaimError);
      expect(r.pool.query).not.toHaveBeenCalled();
      expect(r.events).toContain("s3: PutObjectCommand with 1 client(s) checked out");
      expect(r.deleted).toEqual(r.putKeys());
    });

    it("a locked body on a store superseded at the pre-check is never invoked", async () => {
      const r = recording({ precheck: 0, fence: 1 });
      const body = vi.fn(async () => "ran");
      await expect(fenced(r).withTransaction(ANCHOR, body)).rejects.toBeInstanceOf(StaleClaimError);
      expect(body).not.toHaveBeenCalled();
    });

    it("an unfenced store's writeJson autocommits on the pool: no BEGIN, no claim check", async () => {
      const r = recording({ precheck: 0, fence: 0 });
      await new PgS3ProjectStore(r.backend, { projectId: "p", anchorPath: ANCHOR }).writeJson(ANCHOR, "research.json", {});
      expect(r.pool.connect).not.toHaveBeenCalled();
      expect(r.log).toEqual([]);
      const sqls = r.pool.query.mock.calls.map(([sql]) => sql);
      expect(sqls.some((sql) => sql.startsWith("INSERT INTO documents"))).toBe(true);
      expect(sqls.some((sql) => sql.includes("claim_epoch"))).toBe(false);
    });

    it("an unfenced store's writeBytes autocommits on the pool: PUT, then touch and upsert, no claim check", async () => {
      const r = recording({ precheck: 0, fence: 0 });
      await new PgS3ProjectStore(r.backend, { projectId: "p", anchorPath: ANCHOR }).writeBytes(
        ANCHOR,
        "images/x.jpg",
        new Uint8Array([1]),
      );
      expect(r.pool.connect).not.toHaveBeenCalled();
      expect(r.events.map((e) => e.replace(/^(pool: \S+ \S+ \S+).*$/, "$1"))).toEqual([
        "pool: INSERT INTO projects",
        "s3: PutObjectCommand with 0 client(s) checked out",
        "pool: WITH prev AS",
      ]);
    });

    it("a fenced store's reads are not fenced", async () => {
      const r = recording({ precheck: 0, fence: 0 });
      await fenced(r).exists(ANCHOR, "research.json");
      expect(r.pool.connect).not.toHaveBeenCalled();
      expect(r.pool.query).toHaveBeenCalledTimes(1);
    });
  });

  describe("authorizeAttempt (U4)", () => {
    it("rejects when the door query fails, never admits", async () => {
      const failed = Object.assign(new Error("terminating connection"), { code: "57P01" });
      const backend = { pool: { query: vi.fn(async () => { throw failed; }) } } as unknown as PgS3Backend;
      await expect(
        authorizeAttempt(backend, { projectId: "p1", fence: { turnId: randomUUID(), claimEpoch: "1" }, bearer: "tok" }),
      ).rejects.toBe(failed);
    });
  });
});

if (!DSN || !ENDPOINT) {
  describe.skip(
    "PgS3ProjectStore — skipped: PROTO_PG_DSN and PROTO_S3_ENDPOINT are not set (run `make proto-store-test`)",
    () => {
      it("needs the compose stack", () => {});
    },
  );
} else {
  const backendOptions = protoBackendOptions();
  const backend: PgS3Backend = createPgS3Backend(backendOptions);

  /** Every object key under a prefix, sorted. */
  async function keysUnder(prefix: string): Promise<string[]> {
    const listed = await backend.s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }));
    return (listed.Contents ?? []).map((o) => o.Key!).sort();
  }

  /** Every row and object the project wrote, gone. */
  async function purge(projectId: string): Promise<void> {
    for (const table of ["documents", "blobs", "staging", "projects"]) {
      await backend.pool.query(`DELETE FROM ${table} WHERE project_id = $1`, [projectId]);
    }
    const keys = (await keysUnder(`${projectId}/`)).map((Key) => ({ Key }));
    if (keys.length > 0) {
      await backend.s3.send(new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: keys } }));
    }
  }

  async function blobRow(
    projectId: string,
    key: string,
  ): Promise<{ s3_key: string; bytes: number; sha256: string }> {
    const r = await backend.pool.query("SELECT s3_key, bytes, sha256 FROM blobs WHERE project_id = $1 AND key = $2", [
      projectId,
      key,
    ]);
    expect(r.rowCount, `blobs row for ${key}`).toBe(1);
    return r.rows[0];
  }

  /** The object behind a blob ref, straight from the bucket via the index row. */
  async function readBytes(store: PgS3ProjectStore, ref: string): Promise<Uint8Array> {
    const row = await blobRow(store.projectId, ref);
    const obj = await backend.s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: row.s3_key }));
    return obj.Body!.transformToByteArray();
  }

  async function expectObjectGone(key: string): Promise<void> {
    await expect(backend.s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }))).rejects.toMatchObject({
      $metadata: { httpStatusCode: 404 },
    });
  }

  async function projectRows(projectId: string): Promise<number> {
    const r = await backend.pool.query("SELECT count(*)::int AS n FROM projects WHERE project_id = $1", [projectId]);
    return r.rows[0].n;
  }

  async function makeProject(): Promise<{ projectId: string; store: PgS3ProjectStore }> {
    const projectId = randomUUID();
    await backend.pool.query("INSERT INTO projects (project_id) VALUES ($1)", [projectId]);
    return { projectId, store: new PgS3ProjectStore(backend, { projectId, anchorPath: ANCHOR }) };
  }

  async function makeFixture(): Promise<StoreFixture> {
    const { projectId, store } = await makeProject();
    return { store, projectPath: ANCHOR, missingPath: MISSING, cleanup: () => purge(projectId) };
  }

  describe("PgS3ProjectStore", () => {
    beforeAll(async () => {
      // The compose one-shot creates the bucket; a bare stack gets it here.
      try {
        await backend.s3.send(new CreateBucketCommand({ Bucket: BUCKET }));
      } catch (e: any) {
        if (e?.name !== "BucketAlreadyOwnedByYou" && e?.name !== "BucketAlreadyExists") throw e;
      }
    });

    afterAll(async () => {
      await backend.close();
    });

    it(`signs with ${PROTO_S3_KEYLESS ? "the SDK default chain" : "static keys"} (PROTO_S3_KEYLESS)`, async () => {
      if (PROTO_S3_KEYLESS) {
        expect(backendOptions.s3).not.toHaveProperty("accessKeyId");
        expect(backendOptions.s3).not.toHaveProperty("secretAccessKey");
        expect((await backend.s3.config.credentials()).accessKeyId).toBe(process.env.AWS_ACCESS_KEY_ID);
      } else {
        expect(backendOptions.s3.accessKeyId).toBeTruthy();
        expect(backendOptions.s3.secretAccessKey).toBeTruthy();
        expect((await backend.s3.config.credentials()).accessKeyId).toBe(backendOptions.s3.accessKeyId);
      }
    });

    describe("readiness", () => {
      it("reports a healthy stack ready", async () => {
        expect(await backend.checkReady()).toEqual({ ok: true, checks: { postgres: { ok: true }, s3: { ok: true } } });
      });

      it("missing table gives 503: a database without the store tables fails the Postgres check", async () => {
        const scratch = `ready_${randomUUID().replace(/-/g, "")}`;
        await backend.pool.query(`CREATE DATABASE ${scratch}`);
        const dsn = new URL(backendOptions.dsn);
        dsn.pathname = `/${scratch}`;
        const empty = createPgS3Backend({ ...backendOptions, dsn: dsn.toString() });
        try {
          const report = await empty.checkReady();
          expect(report.ok).toBe(false);
          expect(report.checks.postgres.ok).toBe(false);
          expect(report.checks.postgres.error).toMatch(/^schema: missing /);
          expect(report.checks.postgres.error).toContain("documents");
          // The claim fence queries `turns` (U6), so readiness requires it too.
          expect(report.checks.postgres.error).toContain("turns");
          expect(report.checks.s3).toEqual({ ok: true });
        } finally {
          await empty.close();
          await backend.pool.query(`DROP DATABASE ${scratch} WITH (FORCE)`);
        }
      });

      it("saturated pool still ready: every pool connection held, the probe still answers ok", async () => {
        const held = await Promise.all(Array.from({ length: 10 }, () => backend.pool.connect()));
        try {
          expect(backend.pool.totalCount).toBe(10);
          // `.ok === true` already proves the probe beat withDeadline(READY_TIMEOUT_MS);
          // a wall-clock re-check could only add a false failure under load.
          expect((await backend.checkReady()).ok).toBe(true);
        } finally {
          for (const c of held) c.release();
        }
      });
    });

    runProjectStoreConformance("PgS3ProjectStore", makeFixture);

    describe("Postgres specifics", () => {
      /** A project per case, purged when the case ends. */
      async function withProject<T>(
        fn: (p: { projectId: string; store: PgS3ProjectStore }) => Promise<T>,
      ): Promise<T> {
        const p = await makeProject();
        try {
          return await fn(p);
        } finally {
          await purge(p.projectId);
        }
      }

      it("bumps a document's version on every rewrite", () =>
        withProject(async ({ projectId, store }) => {
          await store.writeJson(ANCHOR, "research.json", { v: 1 });
          await store.writeJson(ANCHOR, "research.json", { v: 2 });
          await store.writeJson(ANCHOR, "research.json", { v: 3 });
          const r = await backend.pool.query(
            "SELECT version, doc FROM documents WHERE project_id = $1 AND name = 'research.json'",
            [projectId],
          );
          expect(r.rows[0].version).toBe(3);
          expect(r.rows[0].doc).toEqual({ v: 3 });
        }));

      describe("the document size cap", () => {
        const emptyPad = Buffer.byteLength(JSON.stringify({ pad: "" }, null, 2));
        /** A document whose pretty text is exactly `bytes` long. */
        const ofBytes = (bytes: number) => ({ pad: "x".repeat(bytes - emptyPad) });
        const refused = /^Nothing was saved: .+ would be larger than the 16 MB a project document may hold\.$/;
        const version = async (projectId: string, name: string): Promise<number | undefined> => {
          const r = await backend.pool.query("SELECT version FROM documents WHERE project_id = $1 AND name = $2", [
            projectId,
            name,
          ]);
          return r.rows[0]?.version;
        };

        it("stores a document of exactly the cap", () =>
          withProject(async ({ store }) => {
            await store.writeJson(ANCHOR, "research.json", ofBytes(MAX_DOCUMENT_BYTES));
            const text = await store.readText(ANCHOR, "research.json");
            expect(Buffer.byteLength(text)).toBe(MAX_DOCUMENT_BYTES);
          }));

        it.each([
          ["a root document", "research.json"],
          ["a document in a folder", "evaluations/verdict.json"],
        ])("refuses %s one byte past the cap, leaving no project behind", async (_shape, ref) => {
          const projectId = randomUUID();
          const store = new PgS3ProjectStore(backend, { projectId, anchorPath: ANCHOR });
          await expect(store.writeJson(ANCHOR, ref, ofBytes(MAX_DOCUMENT_BYTES + 1))).rejects.toThrow(refused);
          expect(await projectRows(projectId)).toBe(0);
          expect(await version(projectId, ref)).toBeUndefined();
        });

        it("counts bytes, not characters", () =>
          withProject(async ({ store }) => {
            const doc = { pad: "\u00e9".repeat(MAX_DOCUMENT_BYTES / 2) };
            expect(JSON.stringify(doc, null, 2).length).toBeLessThan(MAX_DOCUMENT_BYTES);
            await expect(store.writeJson(ANCHOR, "research.json", doc)).rejects.toThrow(refused);
          }));

        it("keeps the document a refused rewrite would have replaced", () =>
          withProject(async ({ projectId, store }) => {
            await store.writeJson(ANCHOR, "research.json", { v: 1 });
            await expect(store.writeJson(ANCHOR, "research.json", ofBytes(MAX_DOCUMENT_BYTES + 1))).rejects.toThrow(
              refused,
            );
            expect(JSON.parse(await store.readText(ANCHOR, "research.json"))).toEqual({ v: 1 });
            expect(await version(projectId, "research.json")).toBe(1);
          }));

        it.each([
          ["first", [0, 1]],
          ["last", [1, 0]],
        ])("writeJsonBoth writes neither document when the %s is over the cap", (_position, order) =>
          withProject(async ({ projectId, store }) => {
            await store.writeJson(ANCHOR, "tree.gedcomx.json", { tree: "old" });
            const writes = [
              { ref: "tree.gedcomx.json", data: ofBytes(MAX_DOCUMENT_BYTES + 1) },
              { ref: "research.json", data: { research: "new" } },
            ];
            await expect(store.writeJsonBoth(ANCHOR, order.map((i) => writes[i]!))).rejects.toThrow(refused);
            expect(JSON.parse(await store.readText(ANCHOR, "tree.gedcomx.json"))).toEqual({ tree: "old" });
            expect(await version(projectId, "research.json")).toBeUndefined();
          }));

        it("leaves a staged or sidecar result alone: it is an object in S3, never loaded by a Postgres backend", () =>
          withProject(async ({ store }) => {
            const big = ofBytes(MAX_DOCUMENT_BYTES + 1);
            await store.writeJson(ANCHOR, "results/log_001.json", big);
            await store.writeJson(ANCHOR, "results/.staging/abc.json", big);
            expect(await store.exists(ANCHOR, "results/log_001.json")).toBe(true);
            expect(await store.exists(ANCHOR, "results/.staging/abc.json")).toBe(true);
          }));
      });

      /** Before each of the first `times` GETs, a second store overwrites `ref`
       *  with `v1\n`, `v2\n`…: the row moves to a new object and the old one is
       *  deleted between the reader's index lookup and its GET — the
       *  interleaving vitest-pg hit as a conformance failure on PR #3358. */
      async function raceGets<T>(projectId: string, ref: string, times: number, read: () => Promise<T>) {
        const writer = new PgS3ProjectStore(backend, { projectId, anchorPath: ANCHOR });
        const send = backend.s3.send.bind(backend.s3) as (...a: unknown[]) => Promise<unknown>;
        let raced = 0;
        const spy = vi.spyOn(backend.s3, "send").mockImplementation((async (cmd: unknown, ...rest: unknown[]) => {
          if (raced < times && cmd instanceof GetObjectCommand) {
            raced++;
            // Outside the reader's async context, or the writer would join the
            // reader's transaction rather than race it as another call does.
            const v = Buffer.from(`v${raced}\n`);
            await backend.transactions.exit(() => writer.writeBytes(ANCHOR, ref, v));
          }
          return send(cmd, ...rest);
        }) as never);
        try {
          const result = await read();
          return { result, raced };
        } finally {
          spy.mockRestore();
        }
      }

      it("an unlocked read that loses a race with an overwrite returns the new bytes, not ENOENT", () =>
        withProject(async ({ projectId, store }) => {
          const ref = "results/match-scores.jsonl";
          await store.writeBytes(ANCHOR, ref, Buffer.from("old\n"));
          const { result, raced } = await raceGets(projectId, ref, 1, () => store.readText(ANCHOR, ref));
          expect(raced).toBe(1);
          expect(result).toBe("v1\n");
        }));

      it("a read that loses the race again on each retry still follows the row", () =>
        withProject(async ({ projectId, store }) => {
          const ref = "results/match-scores.jsonl";
          await store.writeBytes(ANCHOR, ref, Buffer.from("old\n"));
          const { result, raced } = await raceGets(projectId, ref, 3, () => store.readText(ANCHOR, ref));
          expect(raced).toBe(3);
          expect(result).toBe("v3\n");
        }));

      it("an append whose read loses a race with an unlocked overwrite appends to the new bytes", () =>
        withProject(async ({ projectId, store }) => {
          const ref = "results/match-scores.jsonl";
          await store.writeBytes(ANCHOR, ref, Buffer.from("old\n"));
          const { raced } = await raceGets(projectId, ref, 1, () => store.appendText(ANCHOR, ref, "tail\n"));
          expect(raced).toBe(1);
          expect(await store.readText(ANCHOR, ref)).toBe("v1\ntail\n");
        }));

      it("a read whose object is gone under the key the row still names is ENOENT", () =>
        withProject(async ({ projectId, store }) => {
          const ref = "images/a.jpg";
          await store.writeBytes(ANCHOR, ref, new Uint8Array([1]));
          const row = await backend.pool.query("SELECT s3_key FROM blobs WHERE project_id = $1 AND key = $2", [
            projectId,
            ref,
          ]);
          await backend.s3.send(
            new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: [{ Key: row.rows[0].s3_key }] } }),
          );
          await expect(store.readBytes(ANCHOR, ref)).rejects.toMatchObject({ code: "ENOENT" });
        }));

      it("readText of a document parses back to the written value", () =>
        withProject(async ({ store }) => {
          const value = { b: [1, { c: "x" }], a: null, n: 1.5, s: "é — “quoted”" };
          await store.writeJson(ANCHOR, "tree.gedcomx.json", value);
          const text = await store.readText(ANCHOR, "tree.gedcomx.json");
          expect(JSON.parse(text)).toEqual(value);
          expect(text).toBe(JSON.stringify(JSON.parse(text), null, 2));
        }));

      it("creates the projects row on a project's first write", async () => {
        const writers: Array<[string, (s: PgS3ProjectStore) => Promise<void>]> = [
          ["writeJson", (s) => s.writeJson(ANCHOR, "research.json", {})],
          ["writeBytes", (s) => s.writeBytes(ANCHOR, "images/a.jpg", new Uint8Array([1]))],
          ["appendText", (s) => s.appendText(ANCHOR, "results/match-scores.jsonl", "{}\n")],
        ];
        for (const [name, write] of writers) {
          const projectId = randomUUID();
          const store = new PgS3ProjectStore(backend, { projectId, anchorPath: ANCHOR });
          try {
            expect(await projectRows(projectId), name).toBe(0);
            expect(await store.classifyProject(ANCHOR), name).toBe("missing_dir");
            expect(await store.projectDirState(ANCHOR), name).toBe("missing");
            await write(store);
            expect(await projectRows(projectId), name).toBe(1);
            expect(await store.projectDirState(ANCHOR), name).toBe("directory");
            expect(await store.classifyProject(ANCHOR), name).toBe(name === "writeJson" ? "project" : "no_project");
          } finally {
            await purge(projectId);
          }
        }
      });

      it("a store with an owner reads an absent row as an empty project and claims nothing", async () => {
        const projectId = randomUUID();
        const store = new PgS3ProjectStore(backend, { projectId, anchorPath: ANCHOR, ownerId: "u_no_row_needed" });
        expect(await store.classifyProject(ANCHOR)).toBe("no_project");
        expect(await store.projectDirState(ANCHOR)).toBe("directory");
        expect(await store.classifyProject(MISSING)).toBe("missing_dir");
        expect(await store.projectDirState(MISSING)).toBe("missing");
        expect(await projectRows(projectId)).toBe(0);
      });

      it("lists a staged write under results/.staging and not under results/", () =>
        withProject(async ({ projectId, store }) => {
          await store.writeJson(ANCHOR, "results/.staging/abc.json", { tool: "record_search" });
          await store.writeJson(ANCHOR, "results/log_001.json", { log_id: "log_001" });
          await store.appendText(ANCHOR, "results/match-scores.jsonl", "{}\n");
          expect((await store.list(ANCHOR, "results/.staging")).map((e) => e.name)).toEqual(["abc.json"]);
          expect((await store.list(ANCHOR, "results")).map((e) => e.name)).toEqual([
            "log_001.json",
            "match-scores.jsonl",
          ]);
          const staged = await backend.pool.query(
            "SELECT staging_id, s3_key FROM staging WHERE project_id = $1",
            [projectId],
          );
          expect(staged.rows).toEqual([
            {
              staging_id: "abc.json",
              s3_key: expect.stringMatching(objectKeyFor(projectId, "results/.staging/abc.json")),
            },
          ]);
          const blobs = await backend.pool.query("SELECT key FROM blobs WHERE project_id = $1 ORDER BY key", [
            projectId,
          ]);
          expect(blobs.rows.map((r) => r.key)).toEqual(["results/log_001.json", "results/match-scores.jsonl"]);
          // Neither table sees the other's rows, and the top-level documents are
          // in neither.
          const docs = await backend.pool.query("SELECT name FROM documents WHERE project_id = $1", [
            projectId,
          ]);
          expect(docs.rows).toEqual([]);
        }));

      it("lists documents and blobs together under a directory outside the blob roots", () =>
        withProject(async ({ store }) => {
          const before = Date.now() - 1000;
          await store.writeJson(ANCHOR, "evaluations/e1.json", { verdict: "pass" });
          await store.writeBytes(ANCHOR, "evaluations/n.txt", new Uint8Array([0x6e]));
          await store.writeJson(ANCHOR, "evaluations/nested/deeper.json", {});
          const entries = await store.list(ANCHOR, "evaluations");
          expect(entries.map((e) => e.name)).toEqual(["e1.json", "n.txt"]);
          for (const e of entries) {
            expect(typeof e.mtimeMs, e.name).toBe("number");
            expect(e.mtimeMs, e.name).toBeGreaterThanOrEqual(before);
          }
          expect((await store.list(ANCHOR, "evaluations/nested")).map((e) => e.name)).toEqual(["deeper.json"]);
        }));

      it("stores a blob's bytes, size and sha256 and reads them back", () =>
        withProject(async ({ projectId, store }) => {
          const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00]);
          await store.writeBytes(ANCHOR, "images/scan.jpg", bytes);
          const row = await blobRow(projectId, "images/scan.jpg");
          expect(row).toEqual({
            s3_key: expect.stringMatching(objectKeyFor(projectId, "images/scan.jpg")),
            bytes: 5,
            sha256: sha256(bytes),
          });
          expect(Array.from(await readBytes(store, "images/scan.jpg"))).toEqual(Array.from(bytes));
          const head = await backend.s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: row.s3_key }));
          expect(head.ContentLength).toBe(5);
        }));

      it("replaces the previous object on a rewrite and deletes it once the row points elsewhere", () =>
        withProject(async ({ projectId, store }) => {
          await store.writeBytes(ANCHOR, "images/scan.jpg", new Uint8Array([1, 2, 3]));
          const first = await blobRow(projectId, "images/scan.jpg");
          await store.writeBytes(ANCHOR, "images/scan.jpg", new Uint8Array([4, 5]));
          const second = await blobRow(projectId, "images/scan.jpg");
          expect(second.s3_key).not.toBe(first.s3_key);
          expect(second).toMatchObject({ bytes: 2, sha256: sha256(new Uint8Array([4, 5])) });
          // Exactly one object under the ref: the old one is gone, not orphaned.
          expect(await keysUnder(`${projectId}/images/scan.jpg/`)).toEqual([second.s3_key]);
          await expectObjectGone(first.s3_key);
          await store.appendText(ANCHOR, "results/match-scores.jsonl", "a\n");
          await store.appendText(ANCHOR, "results/match-scores.jsonl", "b\n");
          expect(await store.readText(ANCHOR, "results/match-scores.jsonl")).toBe("a\nb\n");
          expect(await keysUnder(`${projectId}/results/match-scores.jsonl/`)).toHaveLength(1);
        }));

      it("keeps a blob's committed bytes and hash when a rewrite inside a throwing body rolls back", () =>
        withProject(async ({ projectId, store }) => {
          await store.writeJson(ANCHOR, "results/log_1.json", { v: "old" });
          const before = await blobRow(projectId, "results/log_1.json");
          await expect(
            store.withTransaction(ANCHOR, async () => {
              await store.writeJson(ANCHOR, "results/log_1.json", { v: "NEW-UNCOMMITTED" });
              // Visible to the body's own connection…
              expect(JSON.parse(await store.readText(ANCHOR, "results/log_1.json"))).toEqual({ v: "NEW-UNCOMMITTED" });
              throw new Error("boom");
            }),
          ).rejects.toThrow("boom");
          // …and gone once the body threw: the bytes, the row, and the hash of
          // the bytes readText serves all agree with the committed write.
          const text = await store.readText(ANCHOR, "results/log_1.json");
          expect(JSON.parse(text)).toEqual({ v: "old" });
          const after = await blobRow(projectId, "results/log_1.json");
          expect(after).toEqual(before);
          expect(after.sha256).toBe(sha256(Buffer.from(text, "utf-8")));
          expect(after.bytes).toBe(Buffer.byteLength(text, "utf-8"));
          // The uncommitted object was deleted on rollback; the committed one stands alone.
          expect(await keysUnder(`${projectId}/results/log_1.json/`)).toEqual([before.s3_key]);
        }));

      it("brings a blob back intact when a remove inside a throwing body rolls back", () =>
        withProject(async ({ projectId, store }) => {
          const bytes = new Uint8Array([9, 8, 7]);
          await store.writeBytes(ANCHOR, "images/z.jpg", bytes);
          const before = await blobRow(projectId, "images/z.jpg");
          await expect(
            store.withTransaction(ANCHOR, async () => {
              await store.remove(ANCHOR, "images/z.jpg");
              expect(await store.exists(ANCHOR, "images/z.jpg")).toBe(false);
              throw new Error("boom");
            }),
          ).rejects.toThrow("boom");
          expect(await store.exists(ANCHOR, "images/z.jpg")).toBe(true);
          expect(Array.from(await readBytes(store, "images/z.jpg"))).toEqual(Array.from(bytes));
          expect(await blobRow(projectId, "images/z.jpg")).toEqual(before);
          // And a committed remove does delete the object.
          await store.withTransaction(ANCHOR, () => store.remove(ANCHOR, "images/z.jpg"));
          expect(await store.exists(ANCHOR, "images/z.jpg")).toBe(false);
          await expectObjectGone(before.s3_key);
        }));

      it("keeps two projects' refs apart", () =>
        withProject(async (a) =>
          withProject(async (b) => {
            await a.store.writeJson(ANCHOR, "research.json", { owner: "a" });
            await a.store.writeBytes(ANCHOR, "images/a.jpg", new Uint8Array([1]));
            await a.store.writeJson(ANCHOR, "results/.staging/a.json", {});
            expect(await b.store.exists(ANCHOR, "research.json")).toBe(false);
            expect(await b.store.list(ANCHOR, "images")).toEqual([]);
            expect(await b.store.list(ANCHOR, "results/.staging")).toEqual([]);
            expect(await b.store.classifyProject(ANCHOR)).toBe("no_project");
            await expect(b.store.readText(ANCHOR, "research.json")).rejects.toMatchObject({ code: "ENOENT" });
            await b.store.writeJson(ANCHOR, "research.json", { owner: "b" });
            expect(JSON.parse(await a.store.readText(ANCHOR, "research.json"))).toEqual({ owner: "a" });
            expect(JSON.parse(await b.store.readText(ANCHOR, "research.json"))).toEqual({ owner: "b" });
          }),
        ));

      it("reports a wrong projectPath as missing rather than answering for another project", () =>
        withProject(async ({ store }) => {
          await store.writeJson(ANCHOR, "research.json", {});
          expect(await store.classifyProject(MISSING)).toBe("missing_dir");
          expect(await store.projectDirState(MISSING)).toBe("missing");
          expect(await store.exists(MISSING, "research.json")).toBe(false);
          expect(await store.list(MISSING, "results")).toEqual([]);
          await expect(store.readText(MISSING, "research.json")).rejects.toMatchObject({ code: "ENOENT" });
          await expect(store.writeJson(MISSING, "research.json", {})).rejects.toThrow(/not this store's project/);
          await expect(store.withTransaction(MISSING, async () => 1)).rejects.toThrow(/not this store's project/);
        }));

      it("holds the project's advisory lock for the whole transaction", () =>
        withProject(async ({ projectId, store }) => {
          let releaseBody!: () => void;
          const bodyHeld = new Promise<void>((r) => (releaseBody = r));
          let bodyStarted!: () => void;
          const started = new Promise<void>((r) => (bodyStarted = r));
          const tx = store.withTransaction(ANCHOR, async () => {
            bodyStarted();
            await bodyHeld;
            return "done";
          });
          await started;

          const probe = await backend.pool.connect();
          try {
            await probe.query("BEGIN");
            const during = await probe.query("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok", [
              projectId,
            ]);
            expect(during.rows[0].ok).toBe(false);
            await probe.query("ROLLBACK");

            releaseBody();
            expect(await tx).toBe("done");

            await probe.query("BEGIN");
            const after = await probe.query("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok", [
              projectId,
            ]);
            expect(after.rows[0].ok).toBe(true);
            await probe.query("ROLLBACK");
          } finally {
            // On a failed assertion the probe may still be mid-transaction (and,
            // if the lock was NOT held, holding it): roll back before the client
            // goes back to the pool, or the next test's autocommit write lands in
            // this open transaction and is never committed. And let the body
            // finish, or `pool.end()` in afterAll waits on it forever.
            await probe.query("ROLLBACK").catch(() => {});
            probe.release();
            releaseBody();
            await tx.catch(() => {});
          }
        }));

      it("rolls back a writeJson made inside a transaction whose body throws", () =>
        withProject(async ({ projectId, store }) => {
          await store.writeJson(ANCHOR, "research.json", { v: "before" });
          await expect(
            store.withTransaction(ANCHOR, async () => {
              await store.writeJson(ANCHOR, "research.json", { v: "inside" });
              await store.writeJson(ANCHOR, "results/.staging/x.json", { staged: true });
              // The write is visible to the body's own connection…
              expect(JSON.parse(await store.readText(ANCHOR, "research.json"))).toEqual({ v: "inside" });
              throw new Error("boom");
            }),
          ).rejects.toThrow("boom");
          // …and gone once the body threw.
          expect(JSON.parse(await store.readText(ANCHOR, "research.json"))).toEqual({ v: "before" });
          expect(await store.exists(ANCHOR, "results/.staging/x.json")).toBe(false);
          const r = await backend.pool.query(
            "SELECT version FROM documents WHERE project_id = $1 AND name = 'research.json'",
            [projectId],
          );
          expect(r.rows[0].version).toBe(1);
          // The staged object the rolled-back body wrote is not left in the bucket.
          expect(await keysUnder(`${projectId}/results/.staging/`)).toEqual([]);
        }));

      it("rolls back instead of committing when the store's signal aborts while the body runs", () =>
        withProject(async ({ projectId }) => {
          const disconnected = new AbortController();
          const store = new PgS3ProjectStore(backend, {
            projectId,
            anchorPath: ANCHOR,
            signal: disconnected.signal,
          });
          await store.writeJson(ANCHOR, "research.json", { v: "before" });
          await expect(
            store.withTransaction(ANCHOR, async () => {
              await store.writeJson(ANCHOR, "research.json", { v: "inside" });
              await store.writeJson(ANCHOR, "results/.staging/x.json", { staged: true });
              disconnected.abort();
              return "returned";
            }),
          ).rejects.toThrow(/disconnected before this write committed/);
          expect(JSON.parse(await store.readText(ANCHOR, "research.json"))).toEqual({ v: "before" });
          expect(await store.exists(ANCHOR, "results/.staging/x.json")).toBe(false);
          expect(await keysUnder(`${projectId}/results/.staging/`)).toEqual([]);

          // A signal that never aborts commits as before.
          const kept = new PgS3ProjectStore(backend, {
            projectId,
            anchorPath: ANCHOR,
            signal: new AbortController().signal,
          });
          await kept.withTransaction(ANCHOR, async () => {
            await kept.writeJson(ANCHOR, "research.json", { v: "kept" });
          });
          expect(JSON.parse(await kept.readText(ANCHOR, "research.json"))).toEqual({ v: "kept" });
        }));

      it("commits writes made inside a transaction whose body returns", () =>
        withProject(async ({ store }) => {
          await store.withTransaction(ANCHOR, async () => {
            await store.writeJsonBoth(ANCHOR, [
              { ref: "tree.gedcomx.json", data: { tree: 1 } },
              { ref: "research.json", data: { research: 1 } },
            ]);
          });
          expect(await store.classifyProject(ANCHOR)).toBe("project");
          expect(JSON.parse(await store.readText(ANCHOR, "tree.gedcomx.json"))).toEqual({ tree: 1 });
        }));

      it("writeJsonBoth inside a body that throws writes neither", () =>
        withProject(async ({ projectId, store }) => {
          await store.writeJson(ANCHOR, "tree.gedcomx.json", { tree: "old" });
          await store.writeJson(ANCHOR, "research.json", { research: "old" });
          await expect(
            store.withTransaction(ANCHOR, async () => {
              await store.writeJsonBoth(ANCHOR, [
                { ref: "tree.gedcomx.json", data: { tree: "new" } },
                { ref: "research.json", data: { research: "new" } },
              ]);
              throw new Error("boom");
            }),
          ).rejects.toThrow("boom");
          expect(JSON.parse(await store.readText(ANCHOR, "tree.gedcomx.json"))).toEqual({ tree: "old" });
          expect(JSON.parse(await store.readText(ANCHOR, "research.json"))).toEqual({ research: "old" });
          const r = await backend.pool.query(
            "SELECT name, version FROM documents WHERE project_id = $1 ORDER BY name",
            [projectId],
          );
          expect(r.rows).toEqual([
            { name: "research.json", version: 1 },
            { name: "tree.gedcomx.json", version: 1 },
          ]);
        }));

      it("writeJsonBoth whose second upsert fails in Postgres writes neither", () =>
        withProject(async ({ projectId, store }) => {
          await store.writeJson(ANCHOR, "tree.gedcomx.json", { tree: "old2" });
          // Serialises fine; jsonb rejects the NUL at INSERT time, after the
          // first upsert has already run.
          await expect(
            store.writeJsonBoth(ANCHOR, [
              { ref: "tree.gedcomx.json", data: { tree: "new2" } },
              { ref: "research.json", data: { s: "a\u0000b" } },
            ]),
          ).rejects.toThrow(/Unicode escape/);
          const r = await backend.pool.query(
            "SELECT name, version, doc FROM documents WHERE project_id = $1 ORDER BY name",
            [projectId],
          );
          expect(r.rows).toEqual([{ name: "tree.gedcomx.json", version: 1, doc: { tree: "old2" } }]);
        }));

      it("writeJsonBoth with an unserialisable second value writes neither", () =>
        withProject(async ({ projectId, store }) => {
          await store.writeJson(ANCHOR, "tree.gedcomx.json", { tree: "old" });
          const circular: any = {};
          circular.self = circular;
          await expect(
            store.writeJsonBoth(ANCHOR, [
              { ref: "tree.gedcomx.json", data: { tree: "new" } },
              { ref: "research.json", data: circular },
            ]),
          ).rejects.toThrow();
          const r = await backend.pool.query(
            "SELECT name, version, doc FROM documents WHERE project_id = $1 ORDER BY name",
            [projectId],
          );
          expect(r.rows).toEqual([{ name: "tree.gedcomx.json", version: 1, doc: { tree: "old" } }]);
        }));

      it("removes the object with its index row and tolerates an absent one", () =>
        withProject(async ({ projectId, store }) => {
          await store.writeJson(ANCHOR, "results/.staging/x.json", {});
          const r = await backend.pool.query(
            "SELECT s3_key FROM staging WHERE project_id = $1 AND staging_id = 'x.json'",
            [projectId],
          );
          const key: string = r.rows[0].s3_key;
          await backend.s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
          await store.remove(ANCHOR, "results/.staging/x.json");
          await expectObjectGone(key);
          expect(await keysUnder(`${projectId}/`)).toEqual([]);
          await store.remove(ANCHOR, "results/.staging/x.json");
          await store.remove(ANCHOR, "images/never.jpg");
          await store.remove(ANCHOR, "research.json");
        }));
    });
  });
}
