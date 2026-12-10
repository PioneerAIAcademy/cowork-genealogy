// Live check for the per-user record-search budget (issue #4707, part 2).
//
// Runs N `record_search` calls in ONE process under LOCAL, so they share one
// budget, and prints per call: the whole call's time, the record-search
// request's own time once sent (after any budget wait), and the outcome
// (answered, waited then answered, or refused with the N it gave).
//
// Pass: no request takes 3 s or more once sent (FamilySearch never slowed us);
// about the first 25 answer at once; the rest wait or are refused.
//
//   npx tsx dev/try-record-search-budget.ts [calls=40] [surname=Flynn]
//
// Each call is one plain search (no place, so no place expansion): one request.
import { LOCAL } from "../src/auth/principal.js";
import { recordSearchTool } from "../src/tools/record-search.js";
import { isFsBudgetExhausted } from "../src/utils/fs-budget.js";

const calls = Number(process.argv[2] ?? 40);
const surname = process.argv[3] ?? "Flynn";
if (!Number.isInteger(calls) || calls < 1) {
  console.error("calls must be a positive whole number");
  process.exit(2);
}

// Time each record-search request on the wire, apart from any budget wait.
const realFetch = globalThis.fetch;
let lastRequestMs: number | null = null;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.includes("/service/search/hr/v2/personas")) return realFetch(input, init);
  const t0 = performance.now();
  try {
    return await realFetch(input, init);
  } finally {
    lastRequestMs = performance.now() - t0;
  }
}) as typeof fetch;

let answered = 0, waited = 0, refused = 0, failed = 0, slow = 0;
console.log("call\twhole_ms\trequest_ms\toutcome");
for (let i = 1; i <= calls; i++) {
  lastRequestMs = null;
  const t0 = performance.now();
  let outcome: string;
  try {
    // A different year range each call, so no call is a repeat of another.
    await recordSearchTool({ surname, recordCountry: "United States", birthYearFrom: 1800 + i, birthYearTo: 1800 + i, count: 1 }, LOCAL);
    const whole = performance.now() - t0;
    const req = lastRequestMs ?? whole;
    if (whole - req > 250) {
      waited++;
      outcome = "waited, answered";
    } else {
      answered++;
      outcome = "answered";
    }
    if (req >= 3000) {
      slow++;
      outcome += " SLOW";
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isFsBudgetExhausted(err)) {
      refused++;
      outcome = `refused: ${msg.match(/try again in about \d+ seconds?/)?.[0] ?? msg}`;
    } else {
      failed++;
      outcome = `FAILED: ${msg.slice(0, 160)}`;
    }
  }
  const whole = Math.round(performance.now() - t0);
  console.log(`${i}\t${whole}\t${lastRequestMs === null ? "-" : Math.round(lastRequestMs)}\t${outcome}`);
}
console.log(`\nanswered at once: ${answered}, waited then answered: ${waited}, refused: ${refused}, other failures: ${failed}`);
console.log(`requests that took 3 s or more once sent: ${slow}`);
process.exit(slow > 0 || failed > 0 ? 1 : 0);
