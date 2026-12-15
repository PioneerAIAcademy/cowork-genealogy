// CLI for the Streamable HTTP tool server: `node build/http.js [--host H] [--port P]`.
//
// One long-lived process serving every connector caller, so nothing that
// identifies a caller is process state: each `/mcp` request's
// `Authorization: Bearer <connector token>` is looked up in Postgres
// (src/http-server.ts, the connector door, E1). The server keeps no project
// state; Postgres holds only who a connector token belongs to and their
// encrypted FamilySearch token (store/pg-connector.ts).
//
// The Postgres configuration is the one process-wide thing, read from the
// environment (store/pg-env.ts): GENEALOGY_PG_DSN, or GENEALOGY_PG_SAS_OBJECT
// (U29) to read the credentials from that SAS fchDatabase object instead (both
// set is exit 2). The SAS object is resolved before listen: @fs/sas-client
// absent or an unusable object is exit 2, SAS unreachable after 3 tries is
// exit 1. A 28P01 re-reads it (pg-credentials.ts). Nothing connects before
// listen: `GET /healthz` probes Postgres (the connector tables included) per
// request and answers 503 while it is unreachable, never exiting; `GET /livez`
// probes nothing and answers 200.
//
// One process-wide limit is read here too (store/limits-env.ts, self-hosted
// beta E4), OFF unless set, so an unset environment behaves as it always has:
// GENEALOGY_FS_CALLS_PER_MINUTE, a sliding-60s FamilySearch request budget for
// the whole process. Set to anything but a whole number in range it joins the
// same invalid-value line and exit 2 above; otherwise one stderr line names it,
// or says "off". GENEALOGY_SHARED_COLLECTIONS_CACHE=true makes collections_search's
// catalog cache one for the process rather than one slot per token; unset or
// false keeps it per token, and anything but true/false is exit 2 the same way.
import { parseArgs } from "node:util";
import { LOCAL } from "./auth/principal.js";
import { loadConfig } from "./auth/config.js";
import { startHttpServer, MCP_PATH } from "./http-server.js";
import { createPgConnectorBackend, lookupConnectorToken, readyLabel } from "./store/pg-connector.js";
import { readLimitsEnv } from "./store/limits-env.js";
import { configureFsBudget } from "./utils/fs-budget.js";
import { collectionsCacheMode, configureCollectionsCache } from "./tools/collections-search.js";
import { readPgEnv } from "./store/pg-env.js";
import { loadSasClient, SasClientMissing, SasObjectInvalid, SasPgCredentials } from "./store/pg-credentials.js";
import { decrypt, DEV_FS_TOKEN_ENC_KEY } from "./auth/fernet.js";
import { configFromEnv, isPlainHttpUrl } from "./hosted-config-env.js";
import type { AppConfig } from "./types/auth.js";
import { restoreSwitchedSessionTrees } from "./utils/session-tree.js";

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "8787" },
  },
});

const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`--port must be an integer 0-65535, got ${JSON.stringify(values.port)}`);
  process.exit(2);
}

const storeEnv = readPgEnv(process.env);
const limitsEnv = readLimitsEnv(process.env);
if (storeEnv.missing.length > 0) {
  process.stderr.write(`http: required environment not set: ${storeEnv.missing.join(", ")}\n`);
  process.exit(2);
}
// One branch for both parsers: an invalid value from either exits 2 before
// `listen`, so a mistyped limit cannot start a server that silently has none.
const invalidEnv = [...storeEnv.invalid, ...limitsEnv.invalid];
if (invalidEnv.length > 0) {
  process.stderr.write(
    `http: environment set to an invalid value: ${invalidEnv.join(", ")} ` +
      "(GENEALOGY_PG_SAS_OBJECT and GENEALOGY_PG_DSN are exclusive; " +
      "GENEALOGY_FS_CALLS_PER_MINUTE a whole number above 0; " +
      "GENEALOGY_SHARED_COLLECTIONS_CACHE true or false)\n",
  );
  process.exit(2);
}
// The one LOCAL read in this entrypoint: the process-wide config file
// (~/.familysearch-mcp/config.json — sidecar URLs, matcher settings). Every
// tool call binds a per-request bearer instead (http-server.ts).
//
// The environment overlays it (hosted-config-env.ts): a container receives its
// settings as environment. Read before the backend is built, so a bad value refuses start-up as above.
let baseConfig: AppConfig;
try {
  baseConfig = configFromEnv(process.env, await loadConfig(LOCAL));
} catch (e) {
  process.stderr.write(`http: environment set to an invalid value: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(2);
}
const { pgSasObject } = storeEnv;
if (pgSasObject) {
  let sas;
  try {
    sas = loadSasClient();
  } catch (e) {
    if (!(e instanceof SasClientMissing)) throw e;
    process.stderr.write(
      "http: GENEALOGY_PG_SAS_OBJECT is set but @fs/sas-client is not installed " +
        "(FamilySearch's build installs it; use GENEALOGY_PG_DSN elsewhere)\n",
    );
    process.exit(2);
  }
  try {
    storeEnv.backendOptions.pgCredentials = await SasPgCredentials.resolveAtStart(sas, pgSasObject);
  } catch (e) {
    if (e instanceof SasObjectInvalid) {
      process.stderr.write(`http: SAS object ${pgSasObject} unusable: ${e.message}\n`);
      process.exit(2);
    }
    process.stderr.write(`http: SAS object ${pgSasObject} unavailable (${readyLabel(e)})\n`);
    process.exit(1);
  }
}
process.stderr.write(`pg credentials: ${pgSasObject ? `SAS object ${pgSasObject}` : "environment DSN"}\n`);
// `invalid` was non-empty above and exited 2, so the value is not `null` here.
// Narrowed explicitly rather than cast: this is the point the parser's three
// states collapse to two, and it should be visible.
const fsPerMinute = limitsEnv.fsCallsPerMinute ?? undefined;
configureFsBudget({ perMinute: fsPerMinute });
process.stderr.write(
  fsPerMinute !== undefined ? `fs budget: ${fsPerMinute} calls/min\n` : "fs budget: off\n",
);
configureCollectionsCache({ shared: limitsEnv.sharedCollectionsCache === true });
process.stderr.write(`collections cache: ${collectionsCacheMode()}\n`);
// The connector door's two settings (self-hosted beta E1), read once here the
// way readPgEnv is; no getter reads process.env.
//
// FS_TOKEN_ENC_KEY falls back to the SAME development default as
// apps/server/proto/grants.py, because compose passes ${FS_TOKEN_ENC_KEY:-} to
// web and worker and all tiers must agree byte for byte -- without the fallback
// a --connector smoke on a plain `make proto-up` decrypts nothing.
const fsTokenEncKey = (process.env.FS_TOKEN_ENC_KEY ?? "").trim() || DEV_FS_TOKEN_ENC_KEY;
// The web tier's issuer, printed byte for byte. Unset, the metadata route 404s
// and a 401 carries a bare `Bearer`.
const issuer = (process.env.OAUTH_ISSUER ?? "").trim() || undefined;

// It is interpolated into a `WWW-Authenticate` header value and served as the
// metadata document, so it gets the SAME shape check WEB_PUBLIC_URL already
// has (`isPlainHttpUrl`): a control character in a header value makes
// `writeHead` throw, turning every 401 on this door into a 500 with no
// challenge at all, and a quote or comma produces a challenge clients parse
// into the wrong metadata URL.
if (issuer !== undefined && !isPlainHttpUrl(issuer)) {
  process.stderr.write(
    "http: OAUTH_ISSUER must be a plain http(s) URL with no credentials, space, " +
      "backslash, '#', '?' or control character. It is served as the " +
      "protected-resource metadata and sent in the WWW-Authenticate header.\n",
  );
  process.exit(2);
}

// The development key is public in this repository, so a real deployment
// running on it has every stored FamilySearch token encrypted under a key
// anyone can derive.
//
// "Real deployment" is NOT just an https issuer. apps/server/proto/web/auth.py
// `preflight()` refuses on `is_https() OR familysearch_enabled()`, and its
// docstring says the second disjunct exists precisely for the non-https case.
// The first version of this guard kept only the https half, which could not
// fire at all in the documented default (OAUTH_ISSUER unset) -- so the one
// configuration everyone runs was the one configuration unprotected.
//
// Loopback is a developer's own machine; any other host one of these URLs
// names is a deployment other people reach. The first version tested
// `https://` only -- case-sensitively, against a scheme that is not -- so an
// `HTTPS://` issuer, and every non-loopback `http://` one, started on the
// public key.
function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

// BOTH public URLs this tier can be given, not just the issuer. OAUTH_ISSUER
// is documented as unset by default, so a guard keyed on it alone cannot fire
// in the configuration the handoff tells an operator to deploy -- which is how
// the worst case gets through: a real key on web and worker, none on tools, no
// issuer, every connector call then decrypting to null and answering the
// deliberately-opaque 401 for every patron, forever. WEB_PUBLIC_URL is the
// other marker of a deployment people reach, and compose leaves both unset, so
// a developer's `make proto-up` is untouched. The worker refuses the default
// key outright (`grants.key_mode`, worker.py); this is the tools tier's
// nearest equivalent.
const publicUrls = [issuer, baseConfig.webPublicUrl].filter(
  (url): url is string => typeof url === "string" && url !== "",
);
const deploymentUrl = publicUrls.find((url) => !isLoopbackUrl(url));
if (fsTokenEncKey === DEV_FS_TOKEN_ENC_KEY && deploymentUrl !== undefined) {
  process.stderr.write(
    `http: FS_TOKEN_ENC_KEY is unset while this tier is configured with a ` +
      `non-loopback public URL (${deploymentUrl}), so every stored FamilySearch ` +
      `token would be encrypted under a key that is public in this repository. ` +
      `Set FS_TOKEN_ENC_KEY to the value the web and worker tiers use.\n`,
  );
  process.exit(2);
}
process.stderr.write(
  `connector door: issuer=${issuer ?? "unset"} fs-token-key=${fsTokenEncKey === DEV_FS_TOKEN_ENC_KEY ? "default" : "set"}\n`,
);

// One pool for the process.
const backend = createPgConnectorBackend(storeEnv.backendOptions);

const server = await startHttpServer({
  host: values.host as string,
  port,
  baseConfig,
  lookupConnector: (tokenSha256) =>
    lookupConnectorToken(backend, tokenSha256, (ciphertext) => decrypt(ciphertext, fsTokenEncKey)),
  issuer,
  checkReady: () => backend.checkReady(),
});

const address = server.address();
const boundPort = typeof address === "object" && address ? address.port : port;
console.error(`genealogy tool server listening on http://${values.host}:${boundPort}${MCP_PATH}`);

/** How long a shutdown waits for in-flight requests and the pool to drain
 *  before the process exits regardless. */
const SHUTDOWN_GRACE_MS = 5_000;

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  const closed = new Promise<void>((resolve) => server.close(() => resolve())).then(() =>
    backend.close().catch(() => {}),
  );
  // server.close() waits without a deadline on an in-flight body, and
  // pool.end() on a checked-out connection; give both a bounded grace, then
  // drop the sockets so `docker stop` gets a clean exit.
  const grace = new Promise<void>((resolve) =>
    setTimeout(() => {
      server.closeAllConnections();
      resolve();
    }, SHUTDOWN_GRACE_MS).unref(),
  );
  // A `user_tree_*` read stopped mid-call would leave the user's FamilySearch
  // session on the tree it selected, where every Family Tree read that follows
  // comes back without facts. Family Tree is selected once the in-flight requests
  // are done or cut off, so none of them reads on. A browser signed in apart from
  // the tools is its own session (measured 2026-12-10).
  void Promise.race([closed, grace])
    .then(() => restoreSwitchedSessionTrees().catch(() => {}))
    .then(() => process.exit(0));
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, shutdown);
}
