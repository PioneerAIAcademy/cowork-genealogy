// The Postgres the connector door reads (self-hosted beta E1): one pool for the
// process, the connector-token lookup, and the `/healthz` probe. The tool server
// keeps no project state, so this is all of its database: who a connector token
// belongs to, whether that user is blocked, and their encrypted FamilySearch
// token. Nothing here writes. Nothing here imports `fs`.
//
// Neither the pool nor the probe waits on a stalled host forever:
// `CONNECT_TIMEOUT_MS` bounds a connection (and a wait for a free pool slot),
// and `READY_TIMEOUT_MS` the whole probe.
//
// Readiness (`PgConnectorBackend.checkReady`, the hosted `/healthz`) opens a
// short-lived `pg.Client` rather than using the pool, since a busy pool would
// read as a down database. It never throws; its report carries short labels
// only, never an error message.

import pg from "pg";
import type { Pool } from "pg";
import { isAuthFailure, SasPool, type SasPgCredentials } from "./pg-credentials.js";

/** How long a Postgres connect, or a wait for a free pool connection, may take
 *  before the call rejects instead of hanging. */
export const CONNECT_TIMEOUT_MS = 10_000;
/** The whole readiness probe's deadline: under the image HEALTHCHECK's 3 s and
 *  `make engine-smoke-http`'s final 2 s curl. */
export const READY_TIMEOUT_MS = 1_500;
/**
 * The tables the door reads on every connector request (migration 017). A tier
 * deployed a migration behind would otherwise answer `/healthz` 200, pass the
 * load balancer's check, and then fail every connector request with
 * `error=42P01`.
 */
export const CONNECTOR_TABLES = ["connector_tokens", "users", "familysearch_tokens"] as const;

/** One check's outcome. `error` is a short label (an error code or name), never
 *  a message: `/healthz` is unauthenticated and messages can carry the host or
 *  the user name. */
export interface ReadyCheck {
  ok: boolean;
  error?: string;
}

export interface PgReadyReport {
  ok: boolean;
  checks: { postgres: ReadyCheck };
}

/** A readiness failure whose label is not an error code or name. */
class ReadyCheckError extends Error {
  constructor(
    readonly label: string,
    message: string,
  ) {
    super(message);
  }
}

/** The label a failed check reports: never `message`. */
export function readyLabel(e: unknown): string {
  if (e instanceof ReadyCheckError) return e.label;
  const err = e as { code?: unknown; name?: unknown };
  if (typeof err?.code === "string" && err.code) return err.code;
  if (typeof err?.name === "string" && err.name) return err.name;
  return "Error";
}

/** `work` raced against one timer: a `TimeoutError` when the timer wins. The
 *  loser is left to settle in the background, its rejection swallowed. */
function withDeadline(work: Promise<void>, ms: number, what: string): Promise<void> {
  work.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(`${what} did not answer within ${ms} ms`);
      e.name = "TimeoutError";
      reject(e);
    }, ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

export interface PgConnectorOptions {
  /** Postgres connection string, e.g. `postgresql://postgres:proto@localhost:5434/proto`.
   *  Ignored when `pgCredentials` is set. */
  dsn: string;
  /** Credentials from a SAS object (U29), in place of `dsn`. */
  pgCredentials?: SasPgCredentials;
  /** Override the connect timeout (tests point it at a silent socket). */
  connectMs?: number;
}

/** The process's one pool, and what readiness needs beyond it. */
export class PgConnectorBackend {
  // The one in-flight probe, shared by concurrent callers and cleared once it
  // settles; the last outcome, for the transition log.
  private readyFlight: Promise<PgReadyReport> | undefined;
  private lastReady: boolean | undefined;

  constructor(
    readonly pool: Pool,
    /** The config readiness's own `pg.Client` connects with, and what to do
     *  when that fails 28P01. */
    private readonly probe: {
      clientConfig: () => pg.ClientConfig;
      onAuthFailure?: (used: pg.ClientConfig) => void;
    },
  ) {}

  /**
   * Whether the door can serve a call: a fresh Postgres connection that sees
   * every `CONNECTOR_TABLES` table, under one `timeoutMs` deadline. Concurrent
   * calls share one probe. Never throws; logs one stderr line when the outcome
   * changes (and on the first probe).
   */
  checkReady(timeoutMs: number = READY_TIMEOUT_MS): Promise<PgReadyReport> {
    if (!this.readyFlight) {
      this.readyFlight = this.probeReady(timeoutMs).finally(() => {
        this.readyFlight = undefined;
      });
    }
    return this.readyFlight;
  }

  private async probeReady(timeoutMs: number): Promise<PgReadyReport> {
    let postgres: ReadyCheck;
    let detail = "";
    try {
      await withDeadline(this.checkPostgres(timeoutMs), timeoutMs, "postgres");
      postgres = { ok: true };
    } catch (e) {
      postgres = { ok: false, error: readyLabel(e) };
      detail = e instanceof Error ? e.message : String(e);
    }
    if (this.lastReady !== postgres.ok) {
      this.lastReady = postgres.ok;
      process.stderr.write(
        postgres.ok ? "readiness: postgres ok\n" : `readiness: postgres failing (${postgres.error}): ${detail}\n`,
      );
    }
    return { ok: postgres.ok, checks: { postgres } };
  }

  private async checkPostgres(timeoutMs: number): Promise<void> {
    const config = this.probe.clientConfig();
    const client = new pg.Client({ ...config, connectionTimeoutMillis: timeoutMs, query_timeout: timeoutMs });
    // A socket that dies after connect emits 'error' as well as rejecting the
    // query; unheard, that emit is an uncaught exception.
    client.on("error", () => {});
    try {
      try {
        await client.connect();
      } catch (e) {
        // No retry inside the deadline: the next probe uses the new password.
        if (isAuthFailure(e)) this.probe.onAuthFailure?.(config);
        throw e;
      }
      const missing = await client.query<{ t: string }>(
        "SELECT t FROM unnest($1::text[]) t WHERE to_regclass(t) IS NULL",
        [CONNECTOR_TABLES],
      );
      if (missing.rows.length > 0) {
        const names = missing.rows.map((r) => r.t).join(",");
        throw new ReadyCheckError(`schema: missing ${names}`, `connector tables missing: ${names}`);
      }
    } finally {
      // end() waits on a goodbye a silent host never acknowledges.
      await Promise.race([client.end().catch(() => {}), new Promise((r) => setTimeout(r, 200).unref())]);
      (client as unknown as { connection?: { stream?: { destroy?: () => void } } }).connection?.stream?.destroy?.();
    }
  }

  /** Drain the pool. Call once, when the process is done. */
  async close(): Promise<void> {
    await this.pool.end();
  }
}

/** Build the backend. Nothing connects until first use. */
export function createPgConnectorBackend(options: PgConnectorOptions): PgConnectorBackend {
  const connectMs = options.connectMs ?? CONNECT_TIMEOUT_MS;
  const creds = options.pgCredentials;
  const pool = creds
    ? new SasPool(creds, { connectionTimeoutMillis: connectMs })
    : new pg.Pool({ connectionString: options.dsn, connectionTimeoutMillis: connectMs });
  // pg discards a pooled client whose idle connection dies and emits 'error' on
  // the pool; unheard, that emit would take the process down with the database.
  pool.on("error", (e) => {
    process.stderr.write(`pg pool: idle client error: ${readyLabel(e)}\n`);
  });
  const probe = creds
    ? {
        clientConfig: (): pg.ClientConfig => ({ ...creds.params(), password: creds.currentPassword() }),
        onAuthFailure: (used: pg.ClientConfig) => void creds.refreshAfterAuthFailure(String(used.password)),
      }
    : { clientConfig: (): pg.ClientConfig => ({ connectionString: options.dsn }) };
  return new PgConnectorBackend(pool, probe);
}

const CONNECTOR_DOOR_SQL = `
  SELECT ct.user_id, u.blocked_at, ft.access_token_enc
    FROM connector_tokens ct
    JOIN users u ON u.id = ct.user_id
    JOIN familysearch_tokens ft ON ft.user_id = ct.user_id
   WHERE ct.token_sha256 = $1 AND ct.expires_at > now() AND ct.ended_at IS NULL
`;

/**
 * Admit a connector token, or `null` (self-hosted beta E1).
 *
 * Times are compared in SQL with Postgres's `now()`, never a host clock —
 * `017_connector_auth.sql`'s header says so.
 *
 * `familysearch_tokens.expires_at` is DELIBERATELY not checked: the beta has no
 * refresh, so FamilySearch's own 401 is what tells the user to sign in again (E3:
 * a tool error carrying the link, and nothing ends the connector token), and an
 * expired token is a sign-in prompt either way. Checking it here would refuse at
 * the door with a different message for the same user-visible state.
 *
 * A user with no FamilySearch token is refused: the join finds no row. So is a
 * token that will not decrypt: it was written under another key, so it is not a
 * token, and sending it would put gibberish on the wire.
 */
export async function lookupConnectorToken(
  backend: PgConnectorBackend,
  tokenSha256: string,
  decryptWithKey: (ciphertext: string | null) => string | null,
): Promise<{ userId: string; familySearchToken: string } | null> {
  const rows = await backend.pool.query<{
    user_id: string;
    blocked_at: Date | null;
    access_token_enc: string;
  }>(CONNECTOR_DOOR_SQL, [tokenSha256]);
  const row = rows.rows[0];
  if (!row) return null;
  if (row.blocked_at !== null) return null;
  const familySearchToken = decryptWithKey(row.access_token_enc);
  if (!familySearchToken) return null;
  return { userId: row.user_id, familySearchToken };
}
