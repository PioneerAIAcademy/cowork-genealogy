// Writes to the researcher's `AI Research` tree: the tree itself (finding or
// making it, un-hiding it), one write sent once, and the read rule 1 of "Only the
// `AI Research` tree is written" checks before anything is sent. Spec:
// docs/specs/user-tree-tools-spec.md, "Mapping to FamilySearch" and "Writes that
// fail". Every shape here was measured on production (`dev/probe-user-tree*.ts`).
//
// A write goes through `fsFetchWithTimeout`, never the retrying `fsFetch`: a second
// send of a create that landed makes a duplicate.

import type { Principal } from "../auth/principal.js";
import { rejectedTokenMessage } from "../auth/config.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import type { FSChildAndParentsRelationship, FSFact, FSRelationship } from "../types/person-read.js";
import type { FSTree, FSUserTreePerson, UserTreeFact } from "../types/user-tree.js";
import { fsFetchWithTimeout } from "./fs-fetch.js";
import { isFetchTimeout } from "./http.js";
import {
  AI_RESEARCH_TREE_NAME,
  FS_API,
  FS_MEDIA,
  GX_MEDIA,
  treeGet,
  type ResearchTree,
} from "./user-tree.js";

const GX = "http://gedcomx.org/";
/** Per-request ceiling; a request also stops at the call's deadline. */
const WRITE_TIMEOUT_MS = 30_000;
/** A 429 or a 503 with `Retry-After` is sent again at most this many times. */
const MAX_RATE_WAITS = 3;

// ─── Fact types ───────────────────────────────────────────────────────────

/**
 * The person fact types a user tree stores as they are (measured: those 18 were
 * stored; `Adoption`, `Baptism`, `Census`, `Will` and the rest were refused).
 */
export const STORED_FACT_TYPES: readonly string[] = [
  "Birth", "Christening", "Death", "Burial", "Cremation", "Residence", "Occupation",
  "Immigration", "Naturalization", "MilitaryService", "Religion", "Nationality",
  "Ethnicity", "Caste", "Clan", "PhysicalDescription", "BarMitzvah", "Stillbirth",
];

/** The kinds FamilySearch holds one of; a second is stored as `<kind> (alternate)`. */
export const VITAL_KINDS = ["Birth", "Christening", "Death", "Burial"] as const;
export type VitalKind = (typeof VITAL_KINDS)[number];

const STORED_BY_LOWER = new Map(STORED_FACT_TYPES.map((t) => [t.toLowerCase(), t]));

/** A stored type under its own spelling (`birth` is `Birth`), else the label as sent. */
export function canonicalFactType(type: string): string {
  const t = type.trim();
  return STORED_BY_LOWER.get(t.toLowerCase()) ?? t;
}

/**
 * A fact `type` as the tree stores it: a stored type under `http://gedcomx.org/`,
 * any other label a custom fact `data:,<label>`, percent-encoded (measured).
 */
export function userTreeFactType(type: string): string {
  const t = canonicalFactType(type);
  return STORED_BY_LOWER.has(t.toLowerCase()) ? GX + t : `data:,${encodeURIComponent(t)}`;
}

/** The label of the custom fact a second vital is stored as. */
export const alternateLabel = (kind: VitalKind): string => `${kind} (alternate)`;

const ALTERNATE_VITAL = /^(birth|christening|death|burial) \(alternate\)$/i;

/** A stored fact's type as the model writes it: `Birth`, `Will`, `Birth (alternate)`. */
export function factLabel(fsType: string | undefined): string {
  if (!fsType) return "";
  if (fsType.startsWith(GX)) return fsType.slice(GX.length);
  if (fsType.startsWith("data:,")) {
    try {
      return decodeURIComponent(fsType.slice("data:,".length));
    } catch {
      return fsType.slice("data:,".length);
    }
  }
  return fsType;
}

/** The vital an alternate stands in for (`Birth (alternate)` is `Birth`), if any. */
export function alternateKind(label: string): VitalKind | undefined {
  const m = ALTERNATE_VITAL.exec(label.trim());
  return m ? ((m[1][0].toUpperCase() + m[1].slice(1).toLowerCase()) as VitalKind) : undefined;
}

/** Alternates `mainFirst` listed under their kind's `type`, so a tag by type never names one. */
const ALTERNATES = new WeakSet<UserTreeFact>();

export const isListedAlternate = (f: UserTreeFact): boolean => ALTERNATES.has(f);

/**
 * A second `Birth`, `Christening`, `Death` or `Burial` is stored as a custom fact
 * `Birth (alternate)` (spec, "People": "The main one of a kind"). A read gives it
 * the main one's `type` and lists it after the main one, and where there is more
 * than one of a kind the main one carries `preferred: true`. An alternate with no
 * main one stays where it is, with no flag.
 */
export function mainFirst(facts: UserTreeFact[]): UserTreeFact[] {
  const mains = new Set(facts.filter((f) => alternateKind(f.type) === undefined).map((f) => f.type));
  const out: UserTreeFact[] = [];
  const listed = (f: UserTreeFact, type: string): UserTreeFact => {
    const a = { ...f, type };
    ALTERNATES.add(a);
    return a;
  };
  for (const f of facts) {
    const kind = alternateKind(f.type);
    if (kind !== undefined) {
      if (!mains.has(kind)) out.push(listed(f, kind));
      continue;
    }
    const alts = facts.filter((a) => alternateKind(a.type) === f.type);
    out.push(alts.length > 0 ? { ...f, preferred: true } : f);
    for (const a of alts) out.push(listed(a, f.type));
  }
  return out;
}

/** The four kinds whose main one keeps its `value` in its reason (spec, "A `value` on a main vital"). */
export function isMainVitalType(fsType: string | undefined): boolean {
  return vitalKind(factLabel(fsType)) !== undefined;
}

/** A stored fact's `value`: a main vital's is its reason. */
export function storedValue(f: FSFact): string | undefined {
  const v = isMainVitalType(f.type) ? f.attribution?.changeMessage : f.value;
  return v === undefined || v === "" ? undefined : v;
}

export function vitalKind(label: string): VitalKind | undefined {
  return (VITAL_KINDS as readonly string[]).includes(label) ? (label as VitalKind) : undefined;
}

// ─── One write ────────────────────────────────────────────────────────────

export type WriteOutcome =
  /** `body`: what an update of a person answers with, each name and fact it wrote and its id. */
  | { kind: "ok"; status: number; entityId?: string; confirmedByRead?: boolean; body?: PersonReadBody }
  /** FamilySearch answered and did not take it; `reason` is its own words. */
  | { kind: "refused"; status: number; reason: string }
  /** Sent, and no answer came back that says whether it landed. */
  | { kind: "lost"; reason: string }
  /** Never sent: the call's time ran out first. */
  | { kind: "notSent"; reason: string };

export interface WriteRequest {
  method: "POST" | "DELETE";
  /** Under `https://api.familysearch.org`. */
  path: string;
  body?: unknown;
  /** Default the FamilySearch type; notes take the GEDCOM X type (measured). */
  media?: string;
  /** `X-Reason`, kept by FamilySearch with the change. */
  reason?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The messages a `Warning` header carries: `400 FamilySearch "text"`, comma-joined. */
export function warningTexts(header: string | null): string[] {
  if (!header) return [];
  const quoted = [...header.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
  return quoted.length > 0 ? quoted : [header];
}

/** The one warning a stored write may carry: a place sent as text alone (measured). */
const PLACE_TEXT_WARNING = /invalid place reference/i;

function reasonOf(status: number, statusText: string, warning: string | null, body: string): string {
  const texts = warningTexts(warning);
  if (texts.length > 0) return texts.join("; ");
  try {
    const parsed = JSON.parse(body) as { errors?: Array<{ message?: string; label?: string }> };
    const msgs = (parsed.errors ?? []).map((e) => e.message ?? e.label).filter((m): m is string => !!m);
    if (msgs.length > 0) return msgs.join("; ");
  } catch {
    // not JSON
  }
  return `FamilySearch answered ${status}${statusText ? ` ${statusText}` : ""}`;
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const secs = Number(header);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

/** A fetch that failed with no answer: it may or may not have landed. */
function isLostAnswer(e: unknown): boolean {
  return isFetchTimeout(e) || e instanceof TypeError;
}

/**
 * Sends the save's writes, each once, inside the call's deadline. `sent` turns true
 * at the first write put on the wire: from then on a fault ends the save with an
 * answer, never a thrown error (`src/tool-result.ts`).
 */
export class TreeWriter {
  sent = false;
  /** Every write sent, in order, for the answer's timing note and the tests. */
  readonly log: string[] = [];

  constructor(
    readonly principal: Principal,
    readonly deadline: number,
  ) {}

  timeLeft(): number {
    return this.deadline - Date.now();
  }

  async send(req: WriteRequest): Promise<WriteOutcome> {
    const media = req.media ?? FS_MEDIA;
    for (let waits = 0; ; waits++) {
      const left = this.deadline - Date.now();
      if (left <= 0) return { kind: "notSent", reason: "the call ran out of time before it was sent" };
      const headers: Record<string, string> = { Accept: media, "User-Agent": BROWSER_USER_AGENT };
      if (req.body !== undefined) headers["Content-Type"] = media;
      if (req.reason) headers["X-Reason"] = req.reason;
      this.sent = true;
      this.log.push(`${req.method} ${req.path}`);
      let res: Response;
      try {
        res = await fsFetchWithTimeout(
          this.principal,
          FS_API + req.path,
          { method: req.method, headers, ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}) },
          Math.min(left, WRITE_TIMEOUT_MS),
        );
      } catch (e) {
        if (isLostAnswer(e)) return { kind: "lost", reason: e instanceof Error ? e.message : String(e) };
        throw e;
      }
      if (res.status === 401) throw new Error(await rejectedTokenMessage(this.principal));
      const retryAfter = res.headers.get("retry-after");
      // A 429, or a 503 with Retry-After, was not processed (beta): wait as asked
      // and send again, inside the call's time.
      if (res.status === 429 || (res.status === 503 && retryAfter !== null)) {
        const wait = retryAfterMs(retryAfter) ?? 2_000;
        if (waits < MAX_RATE_WAITS && Date.now() + wait < this.deadline - 1_000) {
          await res.text().catch(() => "");
          await sleep(wait);
          continue;
        }
        return {
          kind: "refused",
          status: res.status,
          reason: "FamilySearch asked to wait before more changes, and the call's time ran out first",
        };
      }
      const text = await res.text().catch(() => "");
      const warning = res.headers.get("warning");
      if (res.status >= 500) return { kind: "lost", reason: reasonOf(res.status, res.statusText, warning, text) };
      if (!res.ok) return { kind: "refused", status: res.status, reason: reasonOf(res.status, res.statusText, warning, text) };
      // A 2xx carrying a Warning is a failure (measured for a place), except the
      // warning for a place sent as text alone.
      const warnings = warningTexts(warning).filter((w) => !PLACE_TEXT_WARNING.test(w));
      if (warnings.length > 0) return { kind: "refused", status: res.status, reason: warnings.join("; ") };
      const entityId = res.headers.get("x-entity-id") ?? res.headers.get("location")?.replace(/\/$/, "").split("/").pop();
      let body: PersonReadBody | undefined;
      try {
        body = text ? (JSON.parse(text) as PersonReadBody) : undefined;
      } catch {
        body = undefined;
      }
      return { kind: "ok", status: res.status, ...(entityId ? { entityId } : {}), ...(body ? { body } : {}) };
    }
  }

  /**
   * A write that is not a create of a person. On a 5xx or a lost answer, `landed`
   * reads whether it took, and the write is sent again only when it did not.
   */
  async sendChecked(req: WriteRequest, landed: () => Promise<boolean>): Promise<WriteOutcome> {
    const first = await this.send(req);
    if (first.kind !== "lost") return first;
    let took: boolean;
    try {
      took = await landed();
    } catch (e) {
      // It may have landed: it is not sent again, and the answer says so.
      return {
        kind: "lost",
        reason: `${first.reason}; the read that checks whether it landed failed (${e instanceof Error ? e.message : String(e)}), so it was not sent again`,
      };
    }
    if (took) return { kind: "ok", status: 0, confirmedByRead: true };
    let second: WriteOutcome;
    try {
      second = await this.send(req);
    } catch (e) {
      return {
        kind: "lost",
        reason: `${first.reason}; a read showed it had not landed, and sending it again failed (${e instanceof Error ? e.message : String(e)})`,
      };
    }
    if (second.kind === "lost") return { kind: "lost", reason: `sent twice with no answer either time, so it may not be saved (${second.reason})` };
    // The first one went out: a write that could not be sent again is unconfirmed.
    if (second.kind === "notSent") {
      return { kind: "lost", reason: `${first.reason}; a read showed it had not landed, and ${second.reason.replace(/^the call /, "the call then ")}` };
    }
    return second;
  }
}

// ─── Reads ────────────────────────────────────────────────────────────────

export interface PersonReadBody {
  persons?: FSUserTreePerson[];
  relationships?: FSRelationship[];
  childAndParentsRelationships?: FSChildAndParentsRelationship[];
}

export interface TreePersonRead {
  person: FSUserTreePerson;
  body: PersonReadBody;
}

/** The tree a person's read names: `personInfo[0].treeId`, none for Family Tree (measured). */
export function treeIdOf(person: FSUserTreePerson | undefined): string | undefined {
  const id = person?.personInfo?.[0]?.treeId;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/** A person by id, in whichever tree holds them; null when there is no such person. */
export async function readTreePerson(principal: Principal, pid: string, deadline: number): Promise<TreePersonRead | null> {
  const res = await treeGet(principal, `/platform/tree/persons/${encodeURIComponent(pid)}`, FS_MEDIA, deadline);
  if (res.status === 204 || res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new Error(`FamilySearch answered ${res.status} ${res.statusText} reading person ${pid}.`);
  const text = await res.text();
  const body = (text ? JSON.parse(text) : {}) as PersonReadBody;
  const person = (body.persons ?? []).find((p) => p.id === pid) ?? body.persons?.[0];
  return person ? { person, body } : null;
}

export interface FSNote {
  id: string;
  subject: string;
  text: string;
}

/** The notes on a person (a person read carries none). */
export async function readPersonNotes(principal: Principal, pid: string, deadline: number): Promise<FSNote[]> {
  const res = await treeGet(principal, `/platform/tree/persons/${encodeURIComponent(pid)}/notes`, GX_MEDIA, deadline);
  if (res.status === 204 || res.status === 404 || res.status === 410) return [];
  if (!res.ok) throw new Error(`FamilySearch answered ${res.status} ${res.statusText} reading the notes on ${pid}.`);
  const body = (await res.json()) as { persons?: Array<{ notes?: Array<{ id?: string; subject?: string; text?: string }> }> };
  return (body.persons?.[0]?.notes ?? [])
    .filter((n) => typeof n.id === "string")
    .map((n) => ({ id: n.id!, subject: n.subject ?? "", text: n.text ?? "" }));
}

// ─── The tree ─────────────────────────────────────────────────────────────

const TREE_DESCRIPTION = "What the researcher's AI research assistant found and concluded.";

/** Waits between reads of a new group, until it names its new tree. */
const LINK_WAITS_MS = [250, 500, 1_000, 2_000, 2_500, 2_500];

/** A create of the group or the tree that got no answer: it may have landed, and is not sent again. */
export class TreeCreateLost extends Error {
  constructor(
    readonly what: string,
    reason: string,
  ) {
    super(reason);
  }
}

/**
 * Makes the `AI Research` tree: a group (unless `groupId` names one with no tree),
 * then a tree in it, then reads the group until it names the tree (measured).
 * Throws when FamilySearch refuses either create, and `TreeCreateLost` when one got
 * no answer and the group does not show it: nothing else can be saved.
 */
export async function createResearchTree(w: TreeWriter, groupId?: string): Promise<ResearchTree & { linked: boolean }> {
  let gid = groupId;
  if (!gid) {
    const g = await w.send({
      method: "POST",
      path: "/platform/groups",
      body: { groups: [{ name: AI_RESEARCH_TREE_NAME, description: TREE_DESCRIPTION }] },
    });
    if (g.kind === "lost" || (g.kind === "ok" && !g.entityId)) {
      throw new TreeCreateLost(
        "the AI Research tree's group",
        `sent once with no answer${g.kind === "lost" ? ` (${g.reason})` : ""}, so it was not sent again; the next save finds the group if it was made`,
      );
    }
    if (g.kind !== "ok") throw new Error(`FamilySearch did not make the AI Research tree's group: ${describe(g)}.`);
    gid = g.entityId!;
  }
  const t = await w.send({
    method: "POST",
    path: "/platform/trees",
    body: { trees: [{ name: AI_RESEARCH_TREE_NAME, description: TREE_DESCRIPTION, groupIds: [gid] }] },
  });
  if (t.kind === "lost" || (t.kind === "ok" && !t.entityId)) {
    // It may have landed: the group names it once it has.
    const found = await groupTree(w, gid, undefined);
    if (found) return { groupId: gid, treeId: found, linked: true };
    throw new TreeCreateLost(
      "the AI Research tree",
      `sent once with no answer${t.kind === "lost" ? ` (${t.reason})` : ""}, and the group did not list a tree afterwards, so it was not sent again; the next save finds it if it was made`,
    );
  }
  if (t.kind !== "ok") throw new Error(`FamilySearch did not make the AI Research tree: ${describe(t)}.`);
  const treeId = t.entityId!;
  const linked = (await groupTree(w, gid, treeId)) !== undefined;
  return { groupId: gid, treeId, linked };
}

/**
 * Reads the group until it names `treeId` (or, with none given, any tree), within
 * the waits and the call's time. A read that fails counts as not listed yet.
 */
async function groupTree(w: TreeWriter, gid: string, treeId: string | undefined): Promise<string | undefined> {
  for (const wait of [0, ...LINK_WAITS_MS]) {
    if (wait > 0) {
      if (w.timeLeft() < wait + 5_000) break;
      await sleep(wait);
    }
    try {
      const res = await treeGet(w.principal, `/platform/groups/${encodeURIComponent(gid)}`, FS_MEDIA, w.deadline);
      if (res.ok && res.status !== 204) {
        const body = (await res.json()) as { groups?: Array<{ treeIds?: string[] }> };
        const ids = (body.groups?.[0]?.treeIds ?? []).filter((id) => typeof id === "string" && id !== "");
        const hit = treeId === undefined ? ids[0] : ids.find((id) => id === treeId);
        if (hit) return hit;
      }
    } catch {
      // Not listed yet, as far as this read can tell: read again after the next wait.
    }
  }
  return undefined;
}

/** Why a tree is not known to be public: `mayBePublic` when the write that makes it so went out with no answer. */
export interface UnhideProblem {
  reason: string;
  mayBePublic: boolean;
}

/**
 * Un-hides the tree once a person is in it: read it, and `POST` its whole object
 * back with `hidden: false`, `private: false` and `startingPersonId` (a `POST`
 * replaces the tree, so no field is left out, and sending it again changes
 * nothing). A lost answer is checked by reading the tree. Returns what went
 * wrong, if anything.
 */
export async function unhideTree(w: TreeWriter, treeId: string, startingPersonId: string): Promise<UnhideProblem | undefined> {
  const path = `/platform/trees/${encodeURIComponent(treeId)}`;
  const read = async (): Promise<FSTree | string> => {
    const res = await treeGet(w.principal, path, FS_MEDIA, w.deadline);
    if (!res.ok || res.status === 204) return `FamilySearch answered ${res.status} reading the tree`;
    return ((await res.json()) as { trees?: FSTree[] }).trees?.[0] ?? "FamilySearch returned no tree";
  };
  const isPublic = (t: FSTree) => t.hidden === false && t.private === false;
  const tree = await read();
  if (typeof tree === "string") return { reason: tree, mayBePublic: false };
  if (isPublic(tree)) return undefined;
  const out = await w.sendChecked(
    { method: "POST", path, body: { trees: [{ ...tree, id: treeId, startingPersonId: tree.startingPersonId ?? startingPersonId, hidden: false, private: false }] } },
    async () => {
      const now = await read();
      if (typeof now === "string") throw new Error(now);
      return isPublic(now);
    },
  );
  if (out.kind === "ok") return undefined;
  return { reason: describe(out), mayBePublic: out.kind === "lost" };
}

export function describe(o: WriteOutcome): string {
  switch (o.kind) {
    case "ok":
      return "saved";
    case "refused":
      return o.reason;
    case "lost":
      return `no answer came back (${o.reason})`;
    case "notSent":
      return o.reason;
  }
}
