/**
 * Smoke-test for the `record_read` MCP tool against the live FamilySearch recapi.
 *
 * Usage:
 *   npx tsx dev/try-record-read.ts QVS9-DHDB
 *   npx tsx dev/try-record-read.ts "ark:/61903/1:1:QVS9-DHDB"
 *   npx tsx dev/try-record-read.ts "ark:/61903/1:2:MH6G-QW2"   (a whole record)
 */
import { LOCAL } from "../src/auth/principal.js";
import { recordReadTool } from "../src/tools/record-read.js";

const recordId = process.argv[2];
if (!recordId) {
  console.error(
    'Usage: npx tsx dev/try-record-read.ts <recordId>\n' +
      '  recordId can be a bare entity ID (e.g., QVS9-DHDB) or\n' +
      '  a persona ARK (e.g., "ark:/61903/1:1:QVS9-DHDB") or\n' +
      '  a record ARK (e.g., "ark:/61903/1:2:MH6G-QW2")',
  );
  process.exit(1);
}

const result = await recordReadTool({ recordId }, LOCAL);
console.log(JSON.stringify(result, null, 2));
