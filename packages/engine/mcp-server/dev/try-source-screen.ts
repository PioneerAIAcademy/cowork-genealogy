/**
 * Smoke-test the source_screen tool against one FamilySearch person, live.
 *
 * Usage:
 *   npx tsx dev/try-source-screen.ts <personId> [--checks a,b,c,e,g,h]
 *
 * `--checks` passes the internal `checks` option (not on the MCP schema) to run
 * only those checks. Reads the person, their family and every attached record
 * from FamilySearch, calls the configured matcher and, for flagged attachments,
 * OpenRouter (needs `openRouterApiKey` in ~/.familysearch-mcp/config.json).
 * Prints the answer, then the record-read count, the matchPairs call count and
 * the matcher's wall time.
 *
 * Example:
 *   npx tsx dev/try-source-screen.ts KD96-TV2 --checks a,b,h
 */
import { LOCAL } from "../src/auth/principal.js";
import { ALL_CHECKS, sourceScreenTool } from "../src/tools/source-screen.js";
import { readRecordLive } from "../src/tools/record-read.js";
import type { SourceScreenCheck } from "../src/types/source-screen.js";
import { matchPairs } from "../src/utils/matcher.js";

const args = process.argv.slice(2);

function usage(): never {
  console.error("Usage: npx tsx dev/try-source-screen.ts <personId> [--checks a,b,c,e,g,h]");
  process.exit(1);
}

const flag = args.indexOf("--checks");
let checks: SourceScreenCheck[] | undefined;
if (flag >= 0) {
  const listed = (args[flag + 1] ?? usage()).split(",").map((c) => c.trim());
  const unknown = listed.filter((c) => !(ALL_CHECKS as readonly string[]).includes(c));
  if (unknown.length > 0 || listed.length === 0) {
    console.error(`Unknown check(s): ${unknown.join(", ") || "(none given)"}; choose from ${ALL_CHECKS.join(",")}.`);
    process.exit(1);
  }
  checks = listed as SourceScreenCheck[];
  args.splice(flag, 2);
}

const personId = args[0] ?? usage();
let recordReads = 0;
let matcherCalls = 0;
let matcherMs = 0;
let matcherPending = false;

const started = Date.now();
try {
  const result = await sourceScreenTool({ personId }, LOCAL, {
    ...(checks ? { checks } : {}),
    readRecord: (id, principal) => {
      recordReads++;
      return readRecordLive(id, principal);
    },
    matchPairs: async (pairs, principal, o) => {
      matcherCalls++;
      matcherPending = true;
      const t = Date.now();
      try {
        return await matchPairs(pairs, principal, o);
      } finally {
        matcherMs += Date.now() - t;
        matcherPending = false;
      }
    },
  });
  console.log(JSON.stringify(result, null, 2));
  console.error(
    `(${((Date.now() - started) / 1000).toFixed(1)}s; ${recordReads} record reads; ` +
      `${matcherCalls} matchPairs call${matcherCalls === 1 ? "" : "s"}, ${matcherPending ? "unfinished at its deadline" : `${(matcherMs / 1000).toFixed(1)}s`})`,
  );
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
