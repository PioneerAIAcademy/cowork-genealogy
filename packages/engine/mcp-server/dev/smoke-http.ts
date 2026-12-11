/**
 * smoke-http — drive a RUNNING Streamable HTTP tool server (build/http.js)
 * through its one door, the connector, and call every advertised tool but the
 * named exclusions, through the shared plan in dev/smoke-calls.ts. Proves the
 * connector lookup admits a seeded token, the per-request principal reached each
 * FamilySearch tool, and the public-network tools answer.
 *
 *   GENEALOGY_PG_DSN=… node build/http.js --port 8787 &
 *   npx tsx dev/smoke-http.ts [--base http://127.0.0.1:8787] [--bearer TOKEN]
 *                             [--pg-dsn DSN] [--offline-only]
 *
 * `--offline-only` runs just the SmokeStep.offline rows — no network and no
 * credentials — which is what the CI job uses. `assertCoverage` still runs over
 * the WHOLE plan, so a newly advertised tool with no row still fails.
 *
 * The caller is seeded in the Postgres the server reads (`--pg-dsn`, else
 * GENEALOGY_PG_DSN): a user, their Fernet-encrypted FamilySearch token (the
 * host's token — `--bearer`, else this host's unexpired one — or a placeholder
 * FamilySearch refuses), and a connector token for that user. The client
 * presents the connector token. No call passes a `projectPath`: the server keeps
 * no project. The user is deleted on every exit path, and its tokens go with it
 * by cascade.
 *
 * Exit 0 with one line per call; exit 1 naming every failure; exit 2 on usage.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import pg from "pg";
import { encrypt, DEV_FS_TOKEN_ENC_KEY } from "../src/auth/fernet.js";
import {
  assertCoverage,
  callViaClient,
  detectBearer,
  printHeader,
  report,
  runPlan,
  type SmokeCtx,
} from "./smoke-calls.js";

const SEED_USER_SQL = "INSERT INTO users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING";
const SEED_FS_TOKEN_SQL =
  "INSERT INTO familysearch_tokens (user_id, access_token_enc, expires_at, granted_at) " +
  "VALUES ($1, $2, now() + interval '1 hour', now()) " +
  "ON CONFLICT (user_id) DO UPDATE SET access_token_enc = EXCLUDED.access_token_enc";
const SEED_CONNECTOR_TOKEN_SQL =
  "INSERT INTO connector_tokens (token_sha256, user_id, client_id, scopes, expires_at) " +
  "VALUES ($1, $2, 'smoke', ARRAY['mcp'], now() + interval '1 hour')";
/** connector_tokens and familysearch_tokens both go with the user by CASCADE. */
const DELETE_USER_SQL = "DELETE FROM users WHERE id = $1";

const { values } = parseArgs({
  options: {
    base: { type: "string", default: "http://127.0.0.1:8787" },
    bearer: { type: "string" },
    "pg-dsn": { type: "string" },
    "offline-only": { type: "boolean", default: false },
  },
});

const pgDsn = values["pg-dsn"] || process.env.GENEALOGY_PG_DSN;
if (!pgDsn) {
  console.error(
    "smoke-http: the connector caller is seeded in Postgres, so pass --pg-dsn or set " +
      "GENEALOGY_PG_DSN to the Postgres the tool server reads (make engine-smoke-http passes it).",
  );
  process.exit(2);
}

const base = (values.base as string).replace(/\/$/, "");
const offlineOnly = values["offline-only"] === true;

const userId = `smoke-user-${randomUUID()}`;
const connectorToken = `smoke-connector-${randomBytes(32).toString("hex")}`;
const connectorTokenSha256 = createHash("sha256").update(connectorToken).digest("hex");
/** All tiers agree on this when FS_TOKEN_ENC_KEY is unset (grants.py). */
const fsTokenEncKey = (process.env.FS_TOKEN_ENC_KEY ?? "").trim() || DEV_FS_TOKEN_ENC_KEY;

const bearer = await detectBearer(values.bearer);
// No tool takes a project; the plan's project fields are never sent (see `call`).
const ctx: SmokeCtx = {
  mode: bearer ? "bearer" : "no-bearer",
  projectPath: "",
  hostProjectDir: null,
  missingProjectPath: "",
  values: {},
  seedProject: async () => {},
};

/** An error's message; node's connect AggregateError has an empty one, so fall back to its code. */
function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.message || (error as NodeJS.ErrnoException).code || String(error);
}

const client = new Client({ name: "smoke-http", version: "0" });

printHeader("smoke-http", ctx, [`base=${base}`, `user=${userId}`, `offline-only=${offlineOnly}`]);

const db = new pg.Client({ connectionString: pgDsn, connectionTimeoutMillis: 10_000 });
let connected = false;
let cleaning: Promise<string | null> | null = null;

/** Delete the seeded user and close Postgres, once; the error message, or null. */
function cleanup(): Promise<string | null> {
  cleaning ??= (async () => {
    let error: string | null = null;
    // Once connected, always delete: an INSERT interrupted mid-flight may still
    // have committed, and deleting a user never inserted is a no-op.
    if (connected) {
      try {
        await db.query(DELETE_USER_SQL, [userId]);
      } catch (e) {
        error = describe(e);
      }
    }
    await db.end().catch(() => {});
    return error;
  })();
  return cleaning;
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
  process.once(signal, () => {
    void cleanup().finally(() => process.exit(code));
  });
}

let failures: string[] = [];
let calls = 0;
let stage = "seed connector caller";

try {
  await db.connect();
  connected = true;
  await db.query(SEED_USER_SQL, [userId, `${userId}@smoke.invalid`]);
  // The host's FamilySearch token when there is one, so a FamilySearch row
  // reaches upstream; otherwise a placeholder, which decrypts fine and is
  // refused by FamilySearch.
  await db.query(SEED_FS_TOKEN_SQL, [userId, encrypt(bearer || "no-familysearch-token-on-this-host", fsTokenEncKey)]);
  await db.query(SEED_CONNECTOR_TOKEN_SQL, [connectorTokenSha256, userId]);

  stage = "connect";
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${connectorToken}` } },
    }),
  );

  stage = "tools/list";
  const { tools } = await client.listTools();
  const problems = assertCoverage(tools.map((t) => t.name));
  report(
    "tools/list coverage",
    problems.length === 0,
    problems.length === 0 ? `${tools.length} tools advertised, all planned or excluded` : problems.join("; "),
  );
  if (problems.length > 0) failures.push("tools/list coverage");

  stage = "plan";
  const run = await runPlan(
    (tool, args) => {
      // The plan is shared with the stdio smoke; the connector sends no project.
      const { projectPath: _projectPath, ...rest } = args;
      return callViaClient(client, tool, rest);
    },
    ctx,
    {
      offlineOnly,
      // A FamilySearch row needs a FamilySearch token. Without one the seeded
      // token is a placeholder, so the rows that answer a bad token with
      // something other than a 401 (`image_search`'s "could not resolve",
      // `record_record_matches`'s anonymous empty result) cannot be judged.
      skip: (_tool, step) =>
        step.familySearch && ctx.mode === "no-bearer" ? "no FamilySearch token on this host" : null,
    },
  );
  calls = run.calls;
  failures = failures.concat(run.failures);
} catch (error) {
  report(stage, false, describe(error));
  failures.push(stage);
} finally {
  await client.close().catch(() => {});
  const cleanupError = await cleanup();
  if (connected) {
    report("delete seeded user", cleanupError === null, cleanupError ?? `user=${userId}`);
    if (cleanupError !== null) failures.push("delete seeded user");
  }
}

console.log(`${calls} call(s), mode=${ctx.mode}, ${failures.length} failed`);
if (failures.length > 0) {
  console.error(`failed: ${failures.join(", ")}`);
  process.exit(1);
}
