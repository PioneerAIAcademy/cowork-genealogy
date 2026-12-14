/**
 * Smoke test: does a live `record_read` read carry its per-persona index fields?
 *
 * One-shot, against the live FamilySearch API. Run `dev/try-login.ts` first.
 *
 * Verifies the §A.2 lift of issue #2937 end to end: fetch a record live
 * (`readRecordLive`, the read record_read makes) and print what each persona
 * carries.
 * The assertion that matters is that EVERY persona has index fields — a search
 * sidecar gives them for one, which is the whole reason the extractor takes a
 * `record_read` sidecar.
 *
 * Run: `npx tsx dev/try-record-read-index-fields.ts [recordId]` from
 * `packages/engine/mcp-server`. Default record is an 1870 US census household
 * (`dev/probe-census-persona-fields.ts` observed `PR_RELATIONSHIP_TO_HEAD=Head`
 * on its first person).
 */
import { personaEntityId, readRecordLive } from "../src/tools/record-read.js";
import { LOCAL } from "../src/auth/principal.js";

async function main(): Promise<void> {
  const recordId = process.argv[2] ?? "MZGS-1BH";

  const personaId = personaEntityId(recordId);
  const live = await readRecordLive(recordId, LOCAL);
  // The element record_read used to stage: what extractRecord reads.
  const element: Record<string, any> = {
    recordId: `ark:/61903/1:1:${personaId}`,
    gedcomx: live.gedcomx,
    ...(live.indexFields ? { indexFields: live.indexFields } : {}),
  };
  console.log(`record: ${recordId}`);

  const personIds: string[] = (element.gedcomx?.persons ?? []).map(
    (p: any) => p?.id,
  );
  const indexFields: Record<string, any> = element.indexFields ?? {};
  console.log(`\npersons in the record: ${personIds.length}`);
  console.log(`personas carrying indexFields: ${Object.keys(indexFields).length}`);

  for (const id of personIds) {
    const f = indexFields[id];
    console.log(`\n  ${id}`);
    if (!f) {
      console.log("     (no index fields)");
      continue;
    }
    for (const [k, v] of Object.entries(f)) console.log(`     ${k}=${JSON.stringify(v)}`);
  }

  const missing = personIds.filter((id) => !indexFields[id]);
  console.log(
    `\n>>> ${personIds.length - missing.length}/${personIds.length} personas carry index fields`,
  );
  if (missing.length > 0) {
    console.log(`>>> MISSING on: ${missing.join(", ")}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
