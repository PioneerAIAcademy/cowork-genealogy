import { LOCAL } from "../src/auth/principal.js";
import { sourceScreenTool } from "../src/tools/source-screen.js";
import { standardizePlaces } from "../src/utils/gedcomx-convert.js";
import { matchPairs } from "../src/utils/matcher.js";
const t0 = Date.now();
const r: any = await sourceScreenTool({ personId: process.argv[2] }, LOCAL, {
  standardizePlaces: async (f) => { const a = Date.now() - t0; await standardizePlaces(f); console.log(`places ${a}→${Date.now() - t0} ms, ${f.length} facts`); },
  matchPairs: async (...args: any[]) => { const a = Date.now() - t0; try { return await (matchPairs as any)(...args); } finally { console.log(`matcher ${a}→${Date.now() - t0} ms`); } },
});
console.log(JSON.stringify(r.counts), Date.now() - t0, "ms");
for (const a of r.attachments ?? []) console.log(a.sourceId, a.verdict, a.reasons.slice(0, 2).join(" | ").slice(0, 160));
