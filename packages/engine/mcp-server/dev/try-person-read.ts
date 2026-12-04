/**
 * Smoke-test for the `person_read` MCP tool against the live FamilySearch API.
 *
 * Usage:
 *   npx tsx dev/try-person-read.ts KNDX-MKG                 # person, family, sources
 *
 * `--relatives` and `--sources` are accepted and do nothing: person_read always
 * reads both. Kept because eval/harness/e2e/author.py passes them.
 */
import { LOCAL } from "../src/auth/principal.js";
import { personReadTool } from "../src/tools/person-read.js";

const personId = process.argv[2];
if (!personId) {
  console.error(
    "Usage: npx tsx dev/try-person-read.ts <personId>  (--relatives/--sources: accepted, no-ops)",
  );
  process.exit(1);
}

const result = await personReadTool({ personId }, LOCAL);
console.log(JSON.stringify(result, null, 2));
