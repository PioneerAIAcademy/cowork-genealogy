/**
 * Probe: how long source_screen's live reads take with no project (issue #4995).
 *
 * For each FamilySearch person: the `readPerson` family read (relatives' and
 * edges' sources, no memory text), the subject's attached indexed records, and
 * those records read live four at a time. Prints wall times, attachment counts,
 * and what the family read skipped, so the read deadlines are set from a
 * measurement.
 *
 * Usage:
 *   npx tsx dev/probe-source-screen-budget.ts <PID> [<PID> ...]
 */
import { LOCAL } from "../src/auth/principal.js";
import { readPerson } from "../src/tools/person-read.js";
import { recordReadTool } from "../src/tools/record-read.js";
import { RECORD_TOKEN } from "../src/utils/ark.js";
import { mapWithConcurrency } from "../src/utils/place-resolver.js";

const pids = process.argv.slice(2);
if (pids.length === 0) {
  console.error("Usage: npx tsx dev/probe-source-screen-budget.ts <PID> [<PID> ...]");
  process.exit(1);
}

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

for (const pid of pids) {
  const t0 = Date.now();
  let outcome: Awaited<ReturnType<typeof readPerson>>;
  try {
    outcome = await readPerson(
      pid,
      { relativeSources: true, relativeSourcesFirst: true, memoryText: false, deadline: t0 + 60_000 },
      LOCAL,
    );
  } catch (e) {
    console.log(JSON.stringify({ pid, error: e instanceof Error ? e.message : String(e) }));
    continue;
  }
  const personMs = Date.now() - t0;
  const r: any = outcome.result;
  const subject = arr(r.persons).find((p) => p?.id === outcome.resolvedId);
  const urlById = new Map<string, string>(arr(r.sources).map((s: any) => [s?.id, String(s?.url ?? s?.about ?? "")]));
  const refs = new Set<string>();
  const take = (xs: unknown) => {
    for (const s of arr(xs)) {
      const ref = String(s?.ref ?? s?.descriptionId ?? s?.description ?? "").replace(/^#/, "");
      if (ref) refs.add(ref);
    }
  };
  take(subject?.sources);
  for (const f of arr(subject?.facts)) take(f?.sources);
  for (const n of arr(subject?.names)) take(n?.sources);
  for (const rel of arr(r.relationships)) {
    if ([rel?.person1, rel?.person2, rel?.parent, rel?.child].includes(outcome.resolvedId)) take(rel?.sources);
  }
  const bares = [...new Set([...refs].map((id) => RECORD_TOKEN.exec(urlById.get(id) ?? "")?.[1]).filter((b): b is string => !!b))];
  const t1 = Date.now();
  const readMs: number[] = [];
  let failed = 0;
  await mapWithConcurrency(bares, 4, async (b) => {
    const s = Date.now();
    try {
      await recordReadTool({ recordId: `ark:/61903/1:1:${b}` }, LOCAL);
    } catch {
      failed++;
    }
    readMs.push(Date.now() - s);
  });
  const recordsMs = Date.now() - t1;
  readMs.sort((a, b) => a - b);
  console.log(JSON.stringify({
    pid,
    resolvedId: outcome.resolvedId,
    persons: arr(r.persons).length,
    refs: refs.size,
    indexedRecords: bares.length,
    personReadMs: personMs,
    recordReadsMs: recordsMs,
    perRecordMedianMs: readMs[Math.floor(readMs.length / 2)] ?? null,
    perRecordMaxMs: readMs[readMs.length - 1] ?? null,
    recordReadFailures: failed,
    relativeSourcesSkipped: outcome.relativeSourcesSkipped ?? [],
    notes: r.notes ?? [],
  }));
}
