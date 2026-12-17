import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";

// build/http.js is one hand-written start-up sequence that no other test reads:
// which backend the connector lookup and readiness go to, and which config the
// server is handed. Importing the module runs it; the listener, the host config
// read and the Postgres backend are mocked, so nothing binds a port or opens a pool.

const captured = vi.hoisted(() => ({
  startCalls: 0,
  baseConfig: undefined as unknown,
  checkReadyOption: undefined as undefined | (() => Promise<unknown>),
  lookupOption: undefined as undefined | ((tokenSha256: string) => Promise<unknown>),
  backendCheckReady: vi.fn(async () => ({ ok: true, checks: { postgres: { ok: true } } })),
  backend: undefined as unknown,
  backendOptions: undefined as unknown,
  lookupConnectorToken: vi.fn(async (_backend: unknown, _sha: string, _decrypt: unknown) => null),
}));

vi.mock("../../src/http-server.js", () => ({
  MCP_PATH: "/mcp",
  startHttpServer: async (opts: {
    baseConfig: unknown;
    checkReady?: () => Promise<unknown>;
    lookupConnector: (tokenSha256: string) => Promise<unknown>;
  }) => {
    captured.startCalls += 1;
    captured.baseConfig = opts.baseConfig;
    captured.checkReadyOption = opts.checkReady;
    captured.lookupOption = opts.lookupConnector;
    return {
      address: () => ({ port: 8787 }),
      close: (cb?: () => void) => cb?.(),
      closeAllConnections: () => {},
    };
  },
}));

vi.mock("../../src/auth/config.js", () => ({
  loadConfig: async () => ({ treeFixture: { persons: [] }, wikiApiUrl: "http://from-the-file:8000" }),
}));

vi.mock("../../src/store/pg-connector.js", () => ({
  createPgConnectorBackend: (options: unknown) => {
    captured.backendOptions = options;
    captured.backend = { close: async () => {}, checkReady: captured.backendCheckReady };
    return captured.backend;
  },
  lookupConnectorToken: captured.lookupConnectorToken,
  readyLabel: (e: unknown) => String(e),
}));

// The per-user config a container receives as environment, not as a baked-in file.
const CONFIG_ENV: Record<string, string> = {
  MATCHER_URL: "http://matcher-from-env:8765",
  MATCHER_API_KEY: "matcher-key-from-env",
  WIKI_API_URL: "http://from-the-env:8000",
};

const STORE_ENV: Record<string, string> = {
  GENEALOGY_PG_DSN: "postgres://u:p@127.0.0.1:1/db",
};

const savedArgv = process.argv;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  // parseArgs reads process.argv; under vitest it holds the runner's own args.
  process.argv = ["node", "http.js"];
  for (const [name, value] of Object.entries({ ...STORE_ENV, ...CONFIG_ENV })) {
    savedEnv[name] = process.env[name];
    process.env[name] = value;
  }
  for (const name of ["POP_STATS_URL", "WEB_PUBLIC_URL"]) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  vi.spyOn(console, "error").mockImplementation(() => {});
  const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await import("../../src/http.js");
  } finally {
    stderrWrite.mockRestore();
  }
});

afterAll(() => {
  process.argv = savedArgv;
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.restoreAllMocks();
});

describe("the HTTP entrypoint's Postgres backend", () => {
  it("builds one backend from GENEALOGY_PG_DSN and starts the server once", () => {
    expect(captured.startCalls).toBe(1);
    expect(captured.backendOptions).toMatchObject({ dsn: "postgres://u:p@127.0.0.1:1/db" });
  });

  it("hands startHttpServer a checkReady that probes the backend", async () => {
    expect(captured.checkReadyOption).toBeTypeOf("function");
    expect(captured.backendCheckReady).not.toHaveBeenCalled();
    await expect(captured.checkReadyOption!()).resolves.toEqual({ ok: true, checks: { postgres: { ok: true } } });
    expect(captured.backendCheckReady).toHaveBeenCalledTimes(1);
  });

  it("hands startHttpServer a connector lookup over that backend, keyed by the token's sha256", async () => {
    expect(captured.lookupOption).toBeTypeOf("function");
    expect(captured.lookupConnectorToken).not.toHaveBeenCalled();
    await expect(captured.lookupOption!("ab".repeat(32))).resolves.toBeNull();
    expect(captured.lookupConnectorToken).toHaveBeenCalledTimes(1);
    const [backend, sha, decrypt] = captured.lookupConnectorToken.mock.calls[0];
    expect(backend).toBe(captured.backend);
    expect(sha).toBe("ab".repeat(32));
    expect(decrypt).toBeTypeOf("function");
  });
});

describe("the HTTP entrypoint's per-user config", () => {
  it("takes the per-user keys from the environment over the mounted file, and leaves the rest", () => {
    // One shared process serves every turn, so its settings reach it as environment.
    const config = captured.baseConfig as Record<string, unknown>;
    expect(config.matcherApiKey).toBe("matcher-key-from-env");
    expect(config.wikiApiUrl).toBe("http://from-the-env:8000");
    // The file still supplies what the environment does not name...
    expect(config.treeFixture).toEqual({ persons: [] });
    // ...and an unset variable leaves the key absent, so each getter's own default applies.
    expect("popStatsUrl" in config).toBe(false);
    expect("webPublicUrl" in config).toBe(false);
  });
});
