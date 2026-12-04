import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { INSTALL_OPENROUTER_KEY_ENV } from "../../src/auth/config.js";

// The real build/index.js (`pretest` builds it) with the install dialog's key in
// its environment and an empty home, so config.json and tokens.json hold nothing.
// image_transcribe reads the key before it fetches the page, and the fetch needs a
// FamilySearch session, so a read reports "not logged in" when the key reached the
// server and "no key" when it did not — no network.

const INDEX_JS = resolve(dirname(fileURLToPath(import.meta.url)), "../../build/index.js");

let home: string;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "install-key-home-"));
});

afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

async function transcribeSignedOut(key?: string): Promise<string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith("GENEALOGY_") && value !== undefined) env[name] = value;
  }
  Object.assign(env, { HOME: home, USERPROFILE: home });
  if (key !== undefined) env[INSTALL_OPENROUTER_KEY_ENV] = key;

  const client = new Client({ name: "install-key-entrypoint", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [INDEX_JS], env, stderr: "ignore" }));
  try {
    const result = await client.callTool({
      name: "image_transcribe",
      arguments: { imageId: "004884748_02613" },
    });
    return (result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
  } finally {
    await client.close();
  }
}

describe("the stdio entrypoint layers the install dialog's key over config.json", () => {
  it("passes the dialog's key to the tools", async () => {
    expect(await transcribeSignedOut("sk-or-dialog")).toMatch(/not logged in to FamilySearch/);
  }, 30_000);

  it("treats the unsubstituted placeholder as no key", async () => {
    expect(await transcribeSignedOut("${user_config.openrouter_api_key}")).toMatch(
      /No OpenRouter API key is configured/,
    );
  }, 30_000);
});
