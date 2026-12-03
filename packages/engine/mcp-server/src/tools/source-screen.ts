// MCP tool: source_screen
// See `docs/specs/source-screen-tool-spec.md`.
//
// One verdict per attachment on a FamilySearch person. It reads the person,
// their family and every attached indexed record live, builds in memory the
// tree, assertions and persona links the checks read, and writes nothing.

import type { Principal } from "../auth/principal.js";
import { rejectedTokenMessage } from "../auth/config.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { markFault, RoutineAnswer } from "../tool-result.js";
import type { SimplifiedGedcomX, SimplifiedPerson } from "../types/gedcomx.js";
import type { MatchPair, PairScore } from "../types/matcher.js";
import type {
  PartyScore,
  SourceScreenAttachment,
  SourceScreenCheck,
  SourceScreenInput,
  SourceScreenNotScored,
  SourceScreenResponse,
  SourceScreenSignals,
  SourceScreenVerdict,
} from "../types/source-screen.js";
import { RECORD_TOKEN } from "../utils/ark.js";
import { claimPersonas, type RelationshipCitation } from "../utils/attachment-claims.js";
import {
  type AttachmentSupport,
  bareRecordId,
  factsDisagree,
  foldFactType,
  leaveOneOut,
  personaLinks,
  relationshipMatches,
  statedRelationships,
  supportOf,
  vitalAssertions,
} from "../utils/attachment-support.js";
import { fsFetch } from "../utils/fs-fetch.js";
import { matchPairs as realMatchPairs } from "../utils/matcher.js";
import { Mob } from "../utils/mob.js";
import { mapWithConcurrency } from "../utils/place-resolver.js";
import { relationshipCategory } from "../utils/relationship-category.js";
import { introducedByLink } from "../utils/persona-copy.js";
import { buildFromStagedRead, TreeBuildError } from "../utils/person-read-tree.js";
import { VITAL_EVENT, yearsOf } from "../utils/question-state.js";
import { extractRecord } from "../utils/record-extract.js";
import { recordIndexFields } from "../utils/record-index-fields.js";
import { personaFor, selectSubjectPersona } from "../utils/record-persona-select.js";
import { collectSourceRefs } from "../utils/tree-person.js";
import { preferredName } from "../utils/name-helpers.js";
import { imageTranscribeTool } from "./image-transcribe.js";
import { readPerson as realReadPerson } from "./person-read.js";
import { extractEntityId, extractImageArk, RECORD_READ_RETRY, recordReadDocument } from "./record-read.js";

export type { SourceScreenInput, SourceScreenResponse } from "../types/source-screen.js";

/** The person and family read finishes within this much of the call's entry.
 *  Measured 2026-12-02 (dev/probe-source-screen-budget.ts): 2.2–10.9 s on nine
 *  profiles. Past it the call fails: there is nothing to screen. */
export const PERSON_READ_DEADLINE_MS = 15_000;
/** Every attached record's read finishes within this much of the call's entry.
 *  Measured: 1.1–13.3 s at four at a time, after the family read. */
export const RECORD_READ_DEADLINE_MS = 28_000;
/** Record reads at once. */
export const RECORD_READ_CONCURRENCY = 4;

/** A leave-one-out score below this marks the attachment misattributed. The
 *  baseline's `DEFAULT_THRESHOLD`; reset from the planted-fixture measurement. */
export const MISATTRIBUTED_BELOW = 0.5;
/** A score from `MISATTRIBUTED_BELOW` up to this is the grey band: weak. */
export const WEAK_BELOW = 0.8;
/** The matcher call (a, c, g) finishes within this much of the call's entry. */
export const MATCHER_DEADLINE_MS = 40_000;
/** Every image read finishes within this much of the call's entry (Cowork
 *  aborts an MCP call at 60 s). */
export const OCR_DEADLINE_MS = 52_000;
/** Image reads at once: a transcription slot cap is shared with other users. */
export const OCR_CONCURRENCY = 2;

/** Whether an attachment gets the page-image read (check e): a, c or g called
 *  it misattributed, b raised any warning (an implausible one included — a wrong
 *  year in the index is what b sees first), or h names a contradiction. */
export function flaggedForImage(mis: readonly string[], soft: readonly string[], contradicts?: readonly string[]): boolean {
  return [...mis, ...soft].some((m) => m.startsWith("b:")) || mis.some((m) => /^[acg]:/.test(m)) || (contradicts?.length ?? 0) > 0;
}

export const ALL_CHECKS: readonly SourceScreenCheck[] = ["a", "b", "c", "e", "g", "h"];

export interface SourceScreenOptions {
  /** The checks to run; all by default. Not on the MCP schema: the dev
   *  measurement script passes it to score a check's absence. */
  checks?: readonly SourceScreenCheck[];
  matchPairs?: typeof realMatchPairs;
  imageTranscribe?: typeof imageTranscribeTool;
  now?: () => number;
  /** The image reads' deadline from entry; `OCR_DEADLINE_MS` by default. */
  deadlineMs?: number;
  /** The matcher call's deadline from entry; `MATCHER_DEADLINE_MS` by default. */
  matcherDeadlineMs?: number;
  /** The person and family read; `readPerson` by default. */
  readPerson?: typeof realReadPerson;
  /** One attached record's live read; `readRecordLive` by default. */
  readRecord?: (recordId: string, principal: Principal) => Promise<LiveRecord>;
  /** The family read's deadline from entry; `PERSON_READ_DEADLINE_MS` by default. */
  personReadDeadlineMs?: number;
  /** The record reads' deadline from entry; `RECORD_READ_DEADLINE_MS` by default. */
  recordReadDeadlineMs?: number;
}

/** One attached record as a live read returns it. */
export interface LiveRecord {
  gedcomx: any;
  indexFields?: Record<string, any>;
  imageArk?: string;
}

/** `record-read.ts`'s `RECAPI_BASE`, which it does not export. Issue #4961 owns
 *  that file and is asked to export `readRecordLive`; this copy and the function
 *  below go when it does. */
const RECAPI_BASE = "https://sg30p0.familysearch.org/service/cds/recapi/records/persona";

/** A record's live read: `record_read`'s fetch and conversion, with the index
 *  fields the extractor needs and no staging. */
export async function readRecordLive(recordId: string, principal: Principal): Promise<LiveRecord> {
  const entityId = extractEntityId(recordId.trim());
  const res = await fsFetch(
    principal,
    `${RECAPI_BASE}/${encodeURIComponent(entityId)}.json`,
    { headers: { Accept: "application/json", "Accept-Language": "en", "User-Agent": BROWSER_USER_AGENT } },
    undefined,
    RECORD_READ_RETRY,
  );
  if (res.status === 401) throw new Error(await rejectedTokenMessage(principal));
  if (res.status === 403) throw new Error(`record ${entityId} is restricted`);
  if (res.status === 404) throw new Error(`record ${entityId} was not found`);
  if (!res.ok) throw new Error(`FamilySearch answered ${res.status} for record ${entityId}`);
  const body = await res.json();
  const gedcomx = await recordReadDocument(body);
  return { gedcomx, indexFields: recordIndexFields(body), imageArk: extractImageArk(gedcomx, entityId) };
}

export const sourceScreenToolSchema = {
  name: "source_screen",
  description:
    "Screen every source attached to one FamilySearch person and return one verdict per attachment: " +
    "misattributed, indexing_error, contradicts (naming the other attachment), weak, fine, or " +
    "not_scored with its reason. Read-only: it changes nothing and removes nothing. It reads the " +
    "person, their family and each attached indexed record from FamilySearch, scores each record " +
    "against the person minus what only that record supports, and reads the page image only for " +
    "an attachment the rules already flagged.",
  inputSchema: {
    type: "object" as const,
    properties: {
      personId: {
        type: "string",
        description: "The FamilySearch person ID whose attachments to screen (e.g. KD96-TV2).",
      },
    },
    required: ["personId"],
  },
} as const;

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const refOf = (raw: string) => (raw.startsWith("#") ? raw.slice(1) : raw);
const recordArk = (bare: string) => `ark:/61903/1:1:${bare}`;

interface Row {
  sourceId: string;
  level: "person" | "relationship";
  bare?: string;
  rels: any[];
  out: SourceScreenAttachment;
  // Set once the row is scorable.
  record?: any;
  recordBares?: Set<string>;
  personaId?: string;
  assertions?: any[];
  parties?: Array<{ personId: string; personaId: string }>;
  mis: string[];
  soft: string[];
  /** The vital events (birth, death) of the record facts b's warnings rest on. */
  bEvents?: string[];
}

function notScored(row: Row, reason: SourceScreenNotScored, sentence: string): void {
  row.out.verdict = "not_scored";
  row.out.reasons = [`${reason}: ${sentence}`];
}

function fullName(n: { given?: string; surname?: string } | undefined): string {
  return [n?.given, n?.surname].map((s) => (s ?? "").trim()).filter(Boolean).join(" ");
}

export async function sourceScreenTool(
  input: SourceScreenInput,
  principal: Principal,
  opts: SourceScreenOptions = {},
): Promise<SourceScreenResponse> {
  const now = opts.now ?? Date.now;
  const enteredAt = now();
  const deadline = enteredAt + (opts.deadlineMs ?? OCR_DEADLINE_MS);
  const matcherDeadline = enteredAt + (opts.matcherDeadlineMs ?? MATCHER_DEADLINE_MS);
  const on = new Set(opts.checks ?? ALL_CHECKS);
  const matchPairs = opts.matchPairs ?? realMatchPairs;
  const transcribe = opts.imageTranscribe ?? imageTranscribeTool;

  const personId = typeof input?.personId === "string" ? input.personId.trim() : "";
  if (personId === "") return { ok: false, errors: ["`personId` must be a non-empty FamilySearch person ID."] };
  const personDeadline = enteredAt + (opts.personReadDeadlineMs ?? PERSON_READ_DEADLINE_MS);
  const recordDeadline = enteredAt + (opts.recordReadDeadlineMs ?? RECORD_READ_DEADLINE_MS);

  // ── the person and family, read live and built into a tree in memory ──
  const read = await withDeadline(
    (opts.readPerson ?? realReadPerson)(
      personId,
      { relativeSources: true, relativeSourcesFirst: true, memoryText: false, deadline: personDeadline },
      principal,
    ),
    personDeadline - now(),
  );
  if (read === "timeout") return markFault({ ok: false, errors: [`FamilySearch did not return ${personId} in time; try again.`] });
  if ("err" in read) {
    const failed: SourceScreenResponse = { ok: false, errors: [read.err instanceof Error ? read.err.message : String(read.err)] };
    return read.err instanceof RoutineAnswer ? failed : markFault(failed);
  }
  const outcome = read.r;
  const resolvedId = outcome.resolvedId;
  if (arr(outcome.result?.persons).some((p) => p?.id === resolvedId && p?.living)) {
    return { ok: false, errors: [`${personId} is a living person; FamilySearch returns no sources for them.`] };
  }
  let built: Awaited<ReturnType<typeof buildFromStagedRead>>;
  try {
    built = await buildFromStagedRead({
      staged: { personId: resolvedId, requestedId: personId, gedcomx: outcome.result as any },
      now: new Date(now()),
    });
  } catch (e) {
    if (e instanceof TreeBuildError) return { ok: false, errors: [`FamilySearch's read of ${personId} holds no person ${resolvedId}.`] };
    throw e;
  }
  const tree = built.tree as unknown as SimplifiedGedcomX;
  const pid = built.idMap.persons[resolvedId];
  const person = arr(tree.persons).find((p) => p?.id === pid) as SimplifiedPerson;
  const fsPersonOf = new Map<string, string>([[pid, resolvedId]]);
  for (const [fs, id] of Object.entries(built.idMap.persons)) if (!fsPersonOf.has(id)) fsPersonOf.set(id, fs);
  const fsSourceOf = new Map<string, string>(Object.entries(built.idMap.sources).map(([fs, id]) => [id, fs]));
  const notes = familyReadNotes(outcome);

  // ── the attachments: the person's own refs, then their relationships' ──
  const sourceById = new Map<string, any>(arr(tree.sources).filter((s) => typeof s?.id === "string").map((s) => [s.id, s]));
  const bareOf = (sid: string): string | undefined => {
    const m = RECORD_TOKEN.exec(String(sourceById.get(sid)?.url ?? ""));
    return m ? bareRecordId(m[1]) : undefined;
  };
  const rows: Row[] = [];
  const bySid = new Map<string, Row>();
  const addRow = (sid: string, level: "person" | "relationship", rel?: any) => {
    if (sid === built.idMap.familySearchTreeSource) return;
    const held = bySid.get(sid);
    if (held) {
      if (rel && held.level === "relationship") held.rels.push(rel);
      return;
    }
    const bare = bareOf(sid);
    const row: Row = {
      sourceId: sid, level, bare, rels: rel ? [rel] : [], mis: [], soft: [],
      out: { sourceId: sid, recordId: bare ? recordArk(bare) : null, level, verdict: "fine", reasons: [], signals: {} },
    };
    rows.push(row);
    bySid.set(sid, row);
  };
  for (const raw of collectSourceRefs(person)) addRow(refOf(raw), "person");
  for (const r of arr(tree.relationships)) {
    if (![r?.person1, r?.person2, r?.parent, r?.child].includes(pid)) continue;
    for (const s of arr(r?.sources)) if (typeof s?.ref === "string") addRow(refOf(s.ref), "relationship", r);
  }

  // ── every attached record, read live; one entry per record, known by every persona ARK it carries ──
  const readRecord = opts.readRecord ?? readRecordLive;
  const wanted = [...new Set(rows.map((r) => r.bare).filter((b): b is string => !!b))];
  const reads = new Map<string, LiveRecord | "budget" | "unreadable">();
  await mapWithConcurrency(wanted, RECORD_READ_CONCURRENCY, async (b) => {
    const left = recordDeadline - now();
    if (left <= 0) {
      reads.set(b, "budget");
      return;
    }
    const out = await withDeadline(readRecord(recordArk(b), principal), left);
    reads.set(b, out === "timeout" ? "budget" : "err" in out ? "unreadable" : out.r);
  });
  interface Rec { gedcomx: any; bares: Set<string>; imageArk?: string; indexFields?: Record<string, any>; recordBare: string; sourceId: string }
  const records = new Map<string, Rec>();
  for (const row of rows) {
    const got = row.bare ? reads.get(row.bare) : undefined;
    if (!got || typeof got === "string" || records.has(row.bare!)) continue;
    const bares = new Set<string>([
      row.bare!,
      ...arr(got.gedcomx?.persons).map((p) => p?.ark).filter((x): x is string => typeof x === "string" && x !== "").map(bareRecordId),
    ]);
    const entry: Rec = { gedcomx: got.gedcomx, bares, imageArk: got.imageArk, indexFields: got.indexFields, recordBare: row.bare!, sourceId: row.sourceId };
    for (const b of bares) if (!records.has(b)) records.set(b, entry);
  }

  // ── the research object the checks read, built in memory: one source and its assertions per record ──
  const research: any = { assertions: [], sources: [], person_evidence: [] };
  const unique = [...new Set(records.values())];
  unique.forEach((rec, i) => {
    const sourceId = `src_${i + 1}`;
    research.sources.push({ id: sourceId, gedcomx_source_description_id: rec.sourceId, ...(rec.imageArk ? { image_ark: rec.imageArk } : {}) });
    const { assertions } = extractRecord(
      { recordId: recordArk(rec.recordBare), gedcomx: rec.gedcomx, indexFields: rec.indexFields },
      { logEntryId: "", questionIds: [] },
    );
    for (const a of assertions) research.assertions.push({ ...a, id: `a_${research.assertions.length + 1}`, source_id: sourceId });
  });

  // ── which tree person each persona is, from the tree's own attachments ──
  const attachers = new Map<string, Set<string>>();
  for (const p of arr(tree.persons)) {
    if (typeof p?.id !== "string") continue;
    for (const raw of collectSourceRefs(p)) {
      const b = bareOf(refOf(raw));
      if (!b) continue;
      const who = attachers.get(b) ?? new Set<string>();
      who.add(p.id);
      attachers.set(b, who);
    }
  }
  const viaRelationship = new Map<string, RelationshipCitation>();
  for (const r of arr(tree.relationships)) {
    if (![r?.person1, r?.person2, r?.parent, r?.child].includes(pid)) continue;
    for (const s of arr(r?.sources)) {
      if (typeof s?.ref !== "string") continue;
      const b = bareOf(refOf(s.ref));
      if (!b) continue;
      const seen = viaRelationship.get(b) ?? { sourceIds: new Set<string>(), rels: [] };
      seen.sourceIds.add(refOf(s.ref));
      if (!seen.rels.includes(r)) seen.rels.push(r);
      viaRelationship.set(b, seen);
    }
  }
  const claimsOf = new Map<Rec, Map<string, string>>();
  for (const rec of unique) {
    const { claims } = claimPersonas({ tree, subjectId: pid, recordIds: rec.bares, record: rec.gedcomx, attachers, viaRelationship });
    claimsOf.set(rec, claims);
    for (const [personaId, to] of claims) {
      for (const a of research.assertions) {
        if (a.record_persona_id !== personaId || !rec.bares.has(bareRecordId(a.record_id))) continue;
        research.person_evidence.push({
          id: `pe_${research.person_evidence.length + 1}`, assertion_id: a.id, person_id: to, confidence: "speculative", match_score: null,
        });
      }
    }
  }

  // ── which persona of each record is the person ──
  const links = personaLinks(research);
  const linkedTo = (bare: string, personaId: string): Set<string> => links.get(`${bare}\u0000${personaId}`) ?? new Set();
  for (const row of rows) {
    if (!row.bare) {
      notScored(row, "unindexed", "the attachment is not an indexed record (an image, a document or a link to another site).");
      continue;
    }
    const rec = records.get(row.bare);
    if (!rec) {
      if (reads.get(row.bare) === "budget") notScored(row, "budget", "the record was not read from FamilySearch in time.");
      else notScored(row, "unreadable", "the record could not be read from FamilySearch.");
      continue;
    }
    row.record = rec.gedcomx;
    row.recordBares = rec.bares;
    const ark = recordArk(row.bare);
    if (row.level === "person") {
      const p = personaFor(rec.gedcomx, ark);
      if (!p) {
        notScored(row, "reused_hint_no_persona", "no persona of the record carries the attachment's ARK.");
        continue;
      }
      if (claimsOf.get(rec)!.get(p.id) !== pid) {
        notScored(row, "ambiguous_party", "the person's own attachments cite more than one persona of the record.");
        continue;
      }
      row.personaId = p.id;
    } else {
      const entry = { ark, source_ids: [row.sourceId], level: "relationship" as const };
      const sel = selectSubjectPersona(tree as any, pid, entry, rec.gedcomx);
      if ("unscored" in sel) {
        if (sel.unscored === "record_unreadable") notScored(row, "reused_hint_no_persona", "no persona of the record carries the attachment's ARK.");
        else notScored(row, "ambiguous_party", `the person's persona cannot be chosen (${sel.unscored}).`);
        continue;
      }
      row.personaId = sel.persona_id;
      const parties: Array<{ personId: string; personaId: string }> = [];
      let unresolved: string | undefined;
      for (const r of row.rels) {
        for (const party of [r.person1, r.person2, r.parent, r.child]) {
          if (typeof party !== "string" || party === pid || parties.some((x) => x.personId === party)) continue;
          const ps = selectSubjectPersona(tree as any, party, entry, rec.gedcomx);
          if ("unscored" in ps) unresolved ??= `${party} (${ps.unscored})`;
          else parties.push({ personId: party, personaId: ps.persona_id });
        }
      }
      if (unresolved) {
        notScored(row, "ambiguous_party", `the persona of party ${unresolved} cannot be chosen.`);
        continue;
      }
      row.parties = parties;
    }
    row.out.personaId = row.personaId;
    row.assertions = research.assertions.filter(
      (a: any) => a?.record_persona_id === row.personaId && typeof a?.record_id === "string" && rec.bares.has(bareRecordId(a.record_id)),
    );
  }
  const scored = rows.filter((r) => r.out.verdict !== "not_scored");

  // ── a, c, g: one matcher call for every pair ──
  const supports = new Map<string, AttachmentSupport>();
  const supportFor = (id: string) => {
    if (!supports.has(id)) supports.set(id, supportOf(tree, research, id));
    return supports.get(id)!;
  };
  const pairs: MatchPair[] = [];
  const pairIndex = new Map<string, number>();
  const pairFor = (row: Row, treePerson: string, personaId: string): number | undefined => {
    const key = `${row.sourceId}\u0000${treePerson}\u0000${personaId}`;
    if (pairIndex.has(key)) return pairIndex.get(key);
    try {
      const loo = leaveOneOut(tree, supportFor(treePerson), row.recordBares!);
      pairs.push({
        kind: "tree_record", tree: loo, pid: treePerson, rec: row.record, personaId,
        familysearchTree: new Mob(loo, treePerson).matchSubset().gedcomx,
      });
    } catch {
      return undefined;
    }
    pairIndex.set(key, pairs.length - 1);
    return pairs.length - 1;
  };
  type Planned = Array<[{ personId: string; personaId: string }, number | undefined]>;
  const plan = new Map<Row, { a?: number; parties: Planned; others: Planned }>();
  for (const row of scored) {
    const p: { a?: number; parties: Planned; others: Planned } = { parties: [], others: [] };
    if (on.has("a")) p.a = pairFor(row, pid, row.personaId!);
    if (on.has("c")) for (const party of row.parties ?? []) p.parties.push([party, pairFor(row, party.personId, party.personaId)]);
    if (on.has("g")) {
      const seen = new Set<string>([pid, ...(row.parties ?? []).map((x) => x.personId)]);
      for (const persona of arr(row.record?.persons)) {
        if (typeof persona?.id !== "string") continue;
        for (const b of row.recordBares!) {
          for (const tp of linkedTo(b, persona.id)) {
            if (seen.has(tp)) continue;
            seen.add(tp);
            p.others.push([{ personId: tp, personaId: persona.id }, pairFor(row, tp, persona.id)]);
          }
        }
      }
    }
    plan.set(row, p);
  }
  let scores: PairScore[] = [];
  let matcherError: string | undefined;
  if (pairs.length > 0) {
    const out = await withDeadline(matchPairs(pairs, principal, { concurrency: 4, retry: false }), matcherDeadline - now());
    if (out === "timeout") matcherError = "budget";
    else if ("err" in out) matcherError = out.err instanceof Error ? out.err.message : String(out.err);
    else scores = out.r.results;
  }
  const scoreAt = (i: number | undefined): number | null => (i === undefined ? null : (scores[i]?.score ?? null));
  const whyNot = (i: number | undefined): string =>
    i === undefined ? "the pair could not be built" : (matcherError ?? scores[i]?.error?.message ?? "not scored");
  const scored1 = ([x, i]: [{ personId: string; personaId: string }, number | undefined]): PartyScore => {
    const score = scoreAt(i);
    return score === null ? { ...x, score, not_run: whyNot(i) } : { ...x, score };
  };

  // ── the per-attachment rules ──
  const treeName = fullName(preferredName(person.names));
  for (const row of scored) {
    const sig: SourceScreenSignals = row.out.signals;
    const p = plan.get(row)!;
    if (on.has("a")) {
      const s = scoreAt(p.a);
      if (s === null) sig.a = { not_run: whyNot(p.a) };
      else {
        const band = s < MISATTRIBUTED_BELOW ? "below" : s < WEAK_BELOW ? "grey" : "clear";
        sig.a = { score: s, band };
        if (band === "below") row.mis.push(`a: leave-one-out score ${s.toFixed(2)} is below ${MISATTRIBUTED_BELOW}.`);
        else if (band === "grey") row.soft.push(`a: leave-one-out score ${s.toFixed(2)} is in the grey band.`);
      }
    }
    if (on.has("b") && row.assertions!.length > 0) {
      const first = row.assertions![0];
      const loo = leaveOneOut(tree, supportFor(pid), row.recordBares!);
      const warns = introducedByLink(research, loo, first.record_id, first.record_role, pid);
      sig.b = { impossible: warns.filter((w) => w.impossible).map((w) => w.sentence), implausible: warns.filter((w) => !w.impossible).map((w) => w.sentence) };
      row.bEvents = [...new Set(warns.flatMap((w) => w.recordFactTypes.map(foldFactType)).filter((t) => t === "birth" || t === "death"))];
      for (const w of sig.b.impossible) row.mis.push(`b: ${w}`);
      for (const w of sig.b.implausible) row.soft.push(`b: ${w}`);
    }
    if (on.has("c")) {
      const parties: PartyScore[] = p.parties.map(scored1);
      const disagreements: string[] = [];
      for (const b of row.recordBares!) {
        for (const s of statedRelationships(research, links, b)) {
          if ((s.from !== pid && s.to !== pid) || relationshipCategory(s.type) === undefined) continue;
          const between = arr(tree.relationships).filter(
            (r) => [r?.person1, r?.person2, r?.parent, r?.child].includes(s.from) && [r?.person1, r?.person2, r?.parent, r?.child].includes(s.to),
          );
          if (between.length > 0 && !between.some((r) => relationshipMatches(s.type, s.from, s.to, r))) {
            disagreements.push(`the record states ${s.from} is ${s.type} of ${s.to}; the tree relates them otherwise (${s.assertionId}).`);
          }
        }
      }
      sig.c = { parties, disagreements };
      for (const x of parties) {
        if (x.score !== null && x.score < MISATTRIBUTED_BELOW) row.mis.push(`c: party ${x.personId} scores ${x.score.toFixed(2)} against persona ${x.personaId}.`);
      }
      for (const d of disagreements) row.mis.push(`c: ${d}`);
    }
    if (on.has("g")) {
      const checked: PartyScore[] = p.others.map(scored1);
      const failing = checked.filter((x) => x.score !== null && x.score < MISATTRIBUTED_BELOW);
      sig.g = { checked, failing };
      for (const x of failing) row.mis.push(`g: ${x.personId}, also linked to this record, scores ${x.score!.toFixed(2)} against persona ${x.personaId}.`);
    }
  }

  // ── h: attachments that contradict each other ──
  if (on.has("h")) {
    const vitals = new Map<Row, any[]>(scored.map((r) => [r, vitalAssertions(r.assertions ?? [])]));
    for (let i = 0; i < scored.length; i++) {
      for (let j = i + 1; j < scored.length; j++) {
        const x = scored[i], y = scored[j];
        if ([...x.recordBares!].some((b) => y.recordBares!.has(b))) continue;
        for (const event of new Set(Object.values(VITAL_EVENT))) {
          const xs = vitals.get(x)!.filter((a) => VITAL_EVENT[a.fact_type] === event);
          const ys = vitals.get(y)!.filter((a) => VITAL_EVENT[a.fact_type] === event);
          let year = false, place = false;
          for (const a of xs) for (const b of ys) {
            const d = factsDisagree(a, b);
            year ||= d.year;
            place ||= d.place;
          }
          for (const [aspect, hit] of [["year", year], ["place", place]] as const) {
            if (!hit) continue;
            const fact = `${event} ${aspect}`;
            for (const [me, other] of [[x, y], [y, x]] as const) {
              me.out.signals.h ??= { contradicts: [] };
              me.out.signals.h.contradicts.push({ sourceId: other.sourceId, fact });
            }
          }
        }
      }
    }
    // A disagreement with an attachment the rules already call misattributed is
    // that attachment's finding, not the other's: only the misattributed side
    // names it, so a wrong record does not mark every right one `contradicts`.
    const misattributed = new Set(scored.filter((r) => r.mis.length > 0).map((r) => r.sourceId));
    for (const row of scored) {
      const h = row.out.signals.h;
      if (!h) continue;
      const named = row.mis.length > 0 ? h.contradicts : h.contradicts.filter((c) => !misattributed.has(c.sourceId));
      if (named.length > 0) row.out.contradicts = [...new Set(named.map((c) => c.sourceId))];
    }
  }

  // ── e: the page image, for a disputed vital fact on a flagged attachment ──
  const flagged = scored.filter((r) => flaggedForImage(r.mis, r.soft, r.out.contradicts));
  if (on.has("e")) {
    const sourcesById = new Map<string, any>(arr(research?.sources).map((s) => [s?.id, s]));
    const reads: Array<{ row: Row; imageArk: string; lookingFor: string; fact: string }> = [];
    for (const row of flagged) {
      const disputed = disputedFact(person, row, treeName);
      if (!disputed) {
        row.out.signals.e = { not_run: "no_disputed_fact" };
        continue;
      }
      const imageArk = sourcesById.get(row.assertions?.[0]?.source_id)?.image_ark;
      if (typeof imageArk !== "string" || imageArk === "") {
        row.out.signals.e = { not_run: "no_image: the record's source has no page image" };
        continue;
      }
      reads.push({ row, imageArk, ...disputed });
    }
    await mapWithConcurrency(reads, OCR_CONCURRENCY, async ({ row, imageArk, lookingFor, fact }) => {
      const remaining = Math.floor(deadline - now());
      if (remaining <= 0) {
        row.out.signals.e = { not_run: "budget" };
        return;
      }
      const out = await withDeadline(transcribe({ ark: imageArk, lookingFor }, principal, { budgetMs: remaining }), remaining);
      if (out === "timeout") row.out.signals.e = { not_run: "budget" };
      else if ("err" in out) {
        const msg = out.err instanceof Error ? out.err.message : String(out.err);
        row.out.signals.e = { not_run: /already running .*transcription/i.test(msg) ? `slot_limit: ${msg}` : `error: ${msg}` };
      } else if (out.r.found) row.out.signals.e = { lookingFor, fact, found: out.r.found };
      else row.out.signals.e = { not_run: "no_answer: the image read gave no FOUND / NOT FOUND" };
    });
  }

  // ── verdicts ──
  for (const row of scored) {
    const e = row.out.signals.e;
    const confirmed = e && "found" in e && e.found === "FOUND";
    let verdict: SourceScreenVerdict;
    if (confirmed) verdict = "indexing_error";
    else if (row.mis.length > 0) verdict = "misattributed";
    else if ((row.out.contradicts?.length ?? 0) > 0) verdict = "contradicts";
    else if (row.soft.length > 0) verdict = "weak";
    else verdict = "fine";
    const reasons = [...row.mis, ...row.soft];
    for (const c of row.out.signals.h?.contradicts ?? []) {
      if (row.out.contradicts?.includes(c.sourceId)) reasons.push(`h: ${c.fact} disagrees with ${c.sourceId}.`);
    }
    if (e && "found" in e) {
      reasons.push(
        e.found === "FOUND"
          ? `e: the page shows "${e.lookingFor}" as the tree has it, so the index is what differs.`
          : `e: the page does not show "${e.lookingFor}"; the index stands.`,
      );
    }
    const unscored = row.out.signals.a;
    if (verdict === "fine" && unscored && "not_run" in unscored && unscored.not_run === "budget") {
      notScored(row, "budget", "the matcher did not finish in time, so the record was not scored against the person.");
      continue;
    }
    row.out.verdict = verdict;
    if (verdict === "misattributed") row.out.linkCap = "speculative";
    else if (verdict === "indexing_error") row.out.linkCap = "possible";
    row.out.reasons = reasons;
  }

  const counts: Partial<Record<SourceScreenVerdict, number>> = {};
  for (const row of rows) counts[row.out.verdict] = (counts[row.out.verdict] ?? 0) + 1;

  // ── the answer names FamilySearch ids: the tree's I and S ids mean nothing outside this call ──
  const fsId = (id: string): string => fsPersonOf.get(id) ?? fsSourceOf.get(id) ?? id;
  const fsText = (s: string): string => s.replace(/\b[IS]\d+\b/g, fsId);
  const fsParty = (x: PartyScore): PartyScore => ({ ...x, personId: fsId(x.personId) });
  const attachments = rows.map(({ out }): SourceScreenAttachment => {
    const sig = out.signals;
    return {
      ...out,
      sourceId: fsId(out.sourceId),
      reasons: out.reasons.map(fsText),
      ...(out.contradicts ? { contradicts: out.contradicts.map(fsId) } : {}),
      signals: {
        ...sig,
        ...(sig.b ? { b: { impossible: sig.b.impossible.map(fsText), implausible: sig.b.implausible.map(fsText) } } : {}),
        ...(sig.c ? { c: { parties: sig.c.parties.map(fsParty), disagreements: sig.c.disagreements.map(fsText) } } : {}),
        ...(sig.g ? { g: { checked: sig.g.checked.map(fsParty), failing: sig.g.failing.map(fsParty) } } : {}),
        ...(sig.h ? { h: { contradicts: sig.h.contradicts.map((c) => ({ ...c, sourceId: fsId(c.sourceId) })) } } : {}),
      },
    };
  });
  return { ok: true, personId: resolvedId, attachments, counts, ...(notes.length > 0 ? { notes } : {}) };
}

/** What the family read could not read in time, so a missing attachment or a
 *  thinner check g is named rather than silent. */
function familyReadNotes(outcome: { result: { notes?: string[] }; relativeSourcesSkipped?: string[] }): string[] {
  const out: string[] = [];
  const skipped = outcome.relativeSourcesSkipped ?? [];
  if (skipped.length > 0) {
    out.push(
      `The sources of ${skipped.length} relative${skipped.length === 1 ? "" : "s"} (${skipped.join(", ")}) were not read in time, ` +
        "so check g and the persona links could not use them.",
    );
  }
  for (const n of outcome.result?.notes ?? []) {
    if (/source descriptions cited by relationships could not be read/.test(n)) {
      out.push(`${n.replace(/this response's relationships/, "this screen")} Those attachments are not screened.`);
    }
  }
  return out;
}

/** `p`, or "timeout" once `ms` has passed; a rejection comes back as `{ err }`. */
async function withDeadline<T>(p: Promise<T>, ms: number): Promise<{ r: T } | { err: unknown } | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), Math.max(0, ms));
  });
  const out = await Promise.race([p.then((r) => ({ r }), (err: unknown) => ({ err })), timeout]);
  clearTimeout(timer);
  return out;
}

/**
 * The vital fact an image read can settle for this attachment, and what to look
 * for: a birth or death year or place — one this row's h contradictions or b
 * warnings name, or, when a, c or g marked it misattributed, any — where this
 * record's own stated value disagrees with the tree's. Undefined when there is none — a name alone, or an index that
 * already agrees with the tree on the fact, is nothing the page can settle.
 */
function disputedFact(person: SimplifiedPerson, row: Row, treeName: string): { lookingFor: string; fact: string } | undefined {
  const named = (row.out.signals.h?.contradicts ?? []).filter((c) => row.out.contradicts?.includes(c.sourceId)).map((c) => c.fact);
  const scored = row.mis.some((m) => /^[acg]:/.test(m)) ? ["birth year", "birth place", "death year", "death place"] : [];
  const candidates = [...new Set([...named, ...(row.bEvents ?? []).map((e) => `${e} year`), ...scored])];
  for (const fact of candidates) {
    const [event, aspect] = fact.split(" ") as [string, "year" | "place"];
    const mine = (row.assertions ?? []).filter((a) => foldFactType(a?.fact_type) === event);
    for (const t of (person.facts ?? []).filter((f) => foldFactType(f.type) === event)) {
      if (!mine.some((a) => factsDisagree(t, a)[aspect])) continue;
      const value = aspect === "year" ? String(yearsOf(t)?.[0] ?? "") : String(t.place ?? "").trim();
      if (value === "") continue;
      return { fact, lookingFor: `${treeName}, ${event}${aspect === "place" ? " place" : ""} ${value}` };
    }
  }
  return undefined;
}
