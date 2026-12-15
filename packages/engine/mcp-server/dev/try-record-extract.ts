/**
 * Smoke test: run the code extractor over a live FamilySearch record.
 *
 * One-shot, against the live API. Run `dev/try-login.ts` first.
 *
 * Fetches the record live (`readRecordLive`, the read record_read makes) and
 * runs `extractRecord` over it — the rule
 * the old extraction writer's recordIds mode applies. Prints the detected record type,
 * the roles assigned, every assertion, and anything that fell to a defaulted
 * classification.
 *
 * Run: `npx tsx dev/try-record-extract.ts [recordId]` from
 * `packages/engine/mcp-server`. Default is an 1870 US census household — no
 * relationship column, so it exercises the positional rule and the
 * no-relationship-assertion guard together.
 */
import { personaEntityId, readRecordLive } from "../src/tools/record-read.js";
import { LOCAL } from "../src/auth/principal.js";
import { extractRecord, type ExtractDocument } from "../src/utils/record-extract.js";

async function main(): Promise<void> {
  const recordId = process.argv[2] ?? "MZGS-1BH";

  const personaId = personaEntityId(recordId);
  const live = await readRecordLive(recordId, LOCAL);
  // The element record_read used to stage: what extractRecord reads.
  const element: ExtractDocument = {
    recordId: `ark:/61903/1:1:${personaId}`,
    gedcomx: live.gedcomx,
    ...(live.indexFields ? { indexFields: live.indexFields } : {}),
  };

  const out = extractRecord(element, {
    logEntryId: "l_001",
    questionIds: ["q_001"],
  });

  console.log(`record:      ${recordId}`);
  console.log(`recordType:  ${out.recordType}`);
  if (out.censusStatesRelationships !== undefined) {
    console.log(`statesRels:  ${out.censusStatesRelationships}`);
  }
  console.log(`assertions:  ${out.assertions.length}`);

  const byRole = new Map<string, number>();
  for (const a of out.assertions) {
    byRole.set(a.record_role, (byRole.get(a.record_role) ?? 0) + 1);
  }
  console.log(`\nroles assigned:`);
  for (const [r, n] of byRole) console.log(`   ${String(n).padStart(3)}  ${r}`);

  console.log(`\nassertions:`);
  for (const a of out.assertions) {
    const bits = [
      a.date ? `date=${a.date}` : "",
      a.place ? `place=${a.place}` : "",
    ].filter(Boolean).join(" ");
    console.log(
      `   ${a.record_role.padEnd(20)} ${a.fact_type.padEnd(12)} ` +
        `${JSON.stringify(a.value).padEnd(28)} ${a.record_basis.padEnd(8)} ` +
        `${a.informant_proximity}/${a.information_quality} ${bits}`,
    );
  }

  const rels = out.assertions.filter((a) => a.fact_type === "relationship");
  console.log(`\nrelationship assertions: ${rels.length}`);

  console.log(`\ndefaulted classifications: ${out.defaultedClassifications.length}`);
  for (const d of out.defaultedClassifications) console.log(`   - ${d}`);
  console.log(`\nnotes: ${out.notes.length}`);
  for (const n of out.notes) console.log(`   - ${n}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
