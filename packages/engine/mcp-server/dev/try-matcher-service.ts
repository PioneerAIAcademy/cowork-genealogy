/// <reference types="node" />
/**
 * Live smoke of the matcher shim against a running matcher service
 * (docs/specs/matcher-shim-spec.md). It starts no service: run one first, e.g.
 * `MATCHER_API_KEYS="$(cat <key file>)" MATCHER_PORT=8765 make -C <matcher-lab>/matcher serve`.
 *
 * Scores two records of the `flynn-record-matching` sidecars in
 * tests/fixtures/matcher (copied from the old unit-eval scenario) with
 * same_person. It prints the score, the duration, each POST's size, and the
 * model, floors and Jev's status the service answered with. Every request to
 * FamilySearch is counted, and the run fails unless there were none.
 *
 *   --bad-key  sends a wrong key: same_person must fail with the 401 message
 *   --down     the service is stopped: same_person must fail as unreachable
 *
 * The matcher settings ride a local principal's overlay; config.json is never
 * written. Nothing printed holds the key.
 *
 * Usage:
 *   npx tsx dev/try-matcher-service.ts --url http://127.0.0.1:8765 --key-file <path> [--bad-key | --down]
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localPrincipal } from "../src/auth/principal.js";
import { samePerson } from "../src/tools/same-person.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..");
const SCENARIO = join(REPO_ROOT, "packages", "engine", "mcp-server", "tests", "fixtures", "matcher", "flynn-record-matching");

interface Post {
  bytes: number;
  ms: number;
  status: number;
  model?: string;
  floors?: unknown;
  jev?: string[];
}

function args(argv: string[]): { url: string; keyFile: string; badKey: boolean; down: boolean } {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const url = value("--url");
  const keyFile = value("--key-file");
  if (!url || !keyFile) {
    console.error("usage: npx tsx dev/try-matcher-service.ts --url <base> --key-file <path> [--bad-key | --down]");
    process.exit(2);
  }
  return { url, keyFile, badKey: argv.includes("--bad-key"), down: argv.includes("--down") };
}

const opts = args(process.argv.slice(2));
const key = readFileSync(opts.keyFile, "utf8").trim();
const principal = localPrincipal({
  matcher: "service",
  matcherUrl: opts.url,
  matcherApiKey: opts.badKey ? "this-is-not-the-callers-key" : key,
});

// Every request the engine makes passes through here: FamilySearch ones are
// counted, and each /v1/score POST is measured and its answer read.
let familySearchRequests = 0;
let posts: Post[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(typeof input === "string" ? input : input?.url ?? input);
  if (/^https?:\/\/([^/]*\.)?familysearch\.org(\/|$|:)/.test(url)) familySearchRequests += 1;
  if (!url.endsWith("/v1/score")) return realFetch(input, init);
  const started = performance.now();
  const post: Post = { bytes: Buffer.byteLength(String(init?.body ?? "")), ms: 0, status: 0 };
  posts.push(post);
  const res = await realFetch(input, init);
  post.ms = Math.round(performance.now() - started);
  post.status = res.status;
  try {
    const body = (await res.clone().json()) as any;
    post.model = body?.model?.version;
    post.floors = body?.model?.cutoffs?.floors;
    post.jev = [...new Set<string>((body?.results ?? []).map((r: any) => r?.jev ?? (r?.error ? `error:${r.error.code}` : "?")))];
  } catch {
    // Not JSON: the status says what happened.
  }
  return res;
}) as typeof fetch;

function sidecarRow(dir: string, ref: string): any {
  return JSON.parse(readFileSync(join(dir, ref), "utf8")).payload.results[0];
}

let failures = 0;
function check(ok: boolean, what: string): void {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
}

async function step<T>(label: string, run: () => Promise<T>): Promise<{ value?: T; error?: Error }> {
  posts = [];
  console.log(`\n── ${label}`);
  const started = performance.now();
  try {
    const value = await run();
    console.log(`  duration ${Math.round(performance.now() - started)} ms`);
    return { value };
  } catch (e) {
    console.log(`  duration ${Math.round(performance.now() - started)} ms`);
    return { error: e instanceof Error ? e : new Error(String(e)) };
  } finally {
    for (const [i, p] of posts.entries()) {
      console.log(
        `  POST ${i + 1}: ${p.bytes} bytes, ${p.ms} ms, status ${p.status}` +
          (p.model ? `, model ${p.model}, floors ${JSON.stringify(p.floors)}, jev ${p.jev?.join("/")}` : ""),
      );
    }
  }
}

try {
  console.log(`matcher service ${opts.url}; scenario flynn-record-matching; ${opts.badKey ? "wrong key" : opts.down ? "service down" : "caller's key"}`);
  const rec1 = sidecarRow(SCENARIO, "results/log_001.json");
  const rec2 = sidecarRow(SCENARIO, "results/log_003.json");
  const explicitArm = () =>
    samePerson({ gedcomx1: rec1.gedcomx, primaryId1: rec1.primaryId, gedcomx2: rec2.gedcomx, primaryId2: rec2.primaryId }, principal);

  if (opts.badKey || opts.down) {
    const { error } = await step("same_person", explicitArm);
    console.log(`  error: ${error?.message}`);
    check(error !== undefined, "the call failed rather than scoring");
    check(
      opts.badKey ? /\(401\)/.test(error?.message ?? "") : /Could not reach the matcher service/.test(error?.message ?? ""),
      opts.badKey ? "the 401 message" : "the unreachable message",
    );
    check(!(error?.message ?? "").includes(key), "the message does not hold the key");
  } else {
    const e = await step("same_person: two 1850 census records, Patrick Flynn against Patrick Flinn", explicitArm);
    if (e.error) throw e.error;
    console.log(`  result ${JSON.stringify(e.value)}`);
    check(posts.length === 1 && Object.keys(e.value as object).join() === "score", "one POST; the answer is the score alone");
  }

  console.log(`\nrequests to FamilySearch: ${familySearchRequests}`);
  check(familySearchRequests === 0, "no request reached FamilySearch");
} finally {
  globalThis.fetch = realFetch;
}
console.log(failures === 0 ? "\nPASS" : `\nFAIL: ${failures} check(s)`);
process.exit(failures === 0 ? 0 : 1);
