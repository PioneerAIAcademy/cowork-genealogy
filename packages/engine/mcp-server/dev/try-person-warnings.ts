/**
 * Smoke-test the person_warnings tool against the live FamilySearch API.
 *
 * Usage:
 *   npx tsx dev/try-person-warnings.ts <FamilySearch personId>
 *
 * Example:
 *   npx tsx dev/try-person-warnings.ts KWCJ-RN4
 */
import { LOCAL } from "../src/auth/principal.js";
import { personWarningsTool } from "../src/tools/person-warnings.js";

const personId = process.argv[2];
if (!personId) {
  console.error("Usage: npx tsx dev/try-person-warnings.ts <FamilySearch personId>");
  process.exit(1);
}

const started = Date.now();
try {
  const result = await personWarningsTool({ personId }, LOCAL);
  console.error(`(${((Date.now() - started) / 1000).toFixed(1)}s)`);
  console.log(JSON.stringify(result, null, 2));
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Error: ${message}`);
  process.exit(1);
}
