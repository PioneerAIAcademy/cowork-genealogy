// Writes to the researcher's `AI Research` tree: the tree itself (making it,
// un-hiding it), one write, and the read rule 1 of "Only the `AI Research` tree is
// written" checks before anything is sent (`checkTreePeople`, for user_tree_save and
// user_tree_note). The same read refuses a saved person's id to a tool that reads
// Family Tree (`refuseUserTreePerson`). Spec: docs/specs/user-tree-tools-spec.md,
// "Mapping to FamilySearch" and "Writes that fail". Every shape here was measured on
// production (`dev/probe-user-tree*.ts`).
//
// A write goes through `fsFetchWithTimeout`, never the retrying `fsFetch`: a second
// send of a create that landed makes a duplicate. Nothing is read to see whether a
// write landed.

import type { Principal } from "../auth/principal.js";
import { getUserTreeName, rejectedTokenMessage } from "../auth/config.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { RoutineAnswer } from "../tool-result.js";
import type { FSChildAndParentsRelationship, FSFact, FSRelationship } from "../types/person-read.js";
import type { FSTree, FSUserTreePerson } from "../types/user-tree.js";
import { fsFetchWithTimeout } from "./fs-fetch.js";
import { isFetchTimeout } from "./http.js";
import {
  AI_RESEARCH_TREE_LABEL,
  FS_API,
  FS_MEDIA,
  treeGet,
  type ResearchTree,
} from "./user-tree.js";

const GX = "http://gedcomx.org/";
/** Per-request ceiling; a request also stops at the call's deadline. */
const WRITE_TIMEOUT_MS = 30_000;
/** A 429 or a 503 with `Retry-After` is sent again at most this many times. */
const MAX_RATE_WAITS = 3;
/** Time kept back from a call's writes for building the answer. */
export const ANSWER_RESERVE_MS = 5_000;
/** `X-Reason` on every delete. */
export const DELETE_REASON = "Removed by the researcher's AI research assistant.";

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

/** The types a person has at most one of; further evidence is `<type> (alternate)`. */
export const VITAL_KINDS = ["Birth", "Christening", "Death", "Burial"] as const;
export type VitalKind = (typeof VITAL_KINDS)[number];

const STORED_BY_LOWER = new Map(STORED_FACT_TYPES.map((t) => [t.toLowerCase(), t]));

/**
 * A stored type under its own spelling (`birth` is `Birth`), an alternate under its
 * vital's (`death (alternate)` is `Death (alternate)`), else the label as sent.
 */
export function canonicalFactType(type: string): string {
  const t = type.trim();
  const alt = alternateKind(t);
  if (alt !== undefined) return alternateLabel(alt);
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

/** The label of a vital's alternate, a custom fact. */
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

/** The four types that keep a `value` in the fact's reason (spec, "A `value` on a vital"). */
export function isMainVitalType(fsType: string | undefined): boolean {
  return vitalKind(factLabel(fsType)) !== undefined;
}

/** A stored fact's `value`: a vital's is its reason. */
export function storedValue(f: FSFact): string | undefined {
  const v = isMainVitalType(f.type) ? f.attribution?.changeMessage : f.value;
  return v === undefined || v === "" ? undefined : v;
}

export function vitalKind(label: string): VitalKind | undefined {
  return (VITAL_KINDS as readonly string[]).includes(label) ? (label as VitalKind) : undefined;
}

// ─── One write ────────────────────────────────────────────────────────────

export type WriteOutcome =
  /** `body`: what an update of a person answers with, each name and fact it wrote and its id.
   *  `warnings`: the `Warning` header's messages on a write that was saved. */
  | { kind: "ok"; status: number; entityId?: string; body?: PersonReadBody; warnings?: string[] }
  /** FamilySearch answered and did not take it; `reason` is its own words. */
  | { kind: "refused"; status: number; reason: string }
  /** Sent, and no answer came back that says whether it landed. */
  | { kind: "lost"; reason: string }
  /** Never sent, or not processed: the call's time ran out first, or FamilySearch
   *  asked to wait (a 429) longer than the tool waits. */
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
      // English place names in the answers, as the read tools ask for.
      const headers: Record<string, string> = { Accept: media, "Accept-Language": "en", "User-Agent": BROWSER_USER_AGENT };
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
        // Not processed (beta), so not sent: the model sends it in another call.
        return {
          kind: "notSent",
          reason:
            waits < MAX_RATE_WAITS
              ? "FamilySearch asked to wait before more changes, and waiting would have run past the call's time"
              : `FamilySearch asked to wait before more changes ${waits + 1} times in a row`,
        };
      }
      const text = await res.text().catch(() => "");
      const warning = res.headers.get("warning");
      if (res.status >= 500) return { kind: "lost", reason: reasonOf(res.status, res.statusText, warning, text) };
      if (!res.ok) return { kind: "refused", status: res.status, reason: reasonOf(res.status, res.statusText, warning, text) };
      // A 2xx is a success, with or without a Warning: the warning is passed on.
      const warnings = warningTexts(warning);
      const entityId = res.headers.get("x-entity-id") ?? res.headers.get("location")?.replace(/\/$/, "").split("/").pop();
      let body: PersonReadBody | undefined;
      try {
        body = text ? (JSON.parse(text) as PersonReadBody) : undefined;
      } catch {
        body = undefined;
      }
      return {
        kind: "ok",
        status: res.status,
        ...(entityId ? { entityId } : {}),
        ...(body ? { body } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }
  }

  /**
   * A write by id or a delete: one that makes nothing new, so a second send of one
   * that landed changes nothing. On a 5xx or a lost answer it is sent once more, with
   * no read; a 404 or 410 on a resent delete means the first one landed (measured).
   */
  async sendOnceMore(req: WriteRequest): Promise<WriteOutcome> {
    const first = await this.send(req);
    if (first.kind !== "lost") return first;
    let second: WriteOutcome;
    try {
      second = await this.send(req);
    } catch (e) {
      return { kind: "lost", reason: `${first.reason}; sending it once more failed (${e instanceof Error ? e.message : String(e)})` };
    }
    if (second.kind === "lost") return { kind: "lost", reason: `sent twice with no answer either time (${second.reason})` };
    if (second.kind === "notSent") return { kind: "lost", reason: `${first.reason}; ${second.reason.replace(/^the call /, "the call then ")}` };
    if (second.kind === "refused" && req.method === "DELETE" && (second.status === 404 || second.status === 410)) {
      return { kind: "ok", status: second.status };
    }
    return second;
  }
}

// ─── Reads ────────────────────────────────────────────────────────────────

export interface PersonReadBody {
  persons?: FSUserTreePerson[];
  relationships?: FSRelationship[];
  childAndParentsRelationships?: FSChildAndParentsRelationship[];
  /** With `?sourceDescriptions=true`: each attached description, with its `about` (measured). */
  sourceDescriptions?: Array<{ id?: string; about?: string; titles?: Array<{ value?: string }>; citations?: Array<{ value?: string }> }>;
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

/**
 * A person by id, in whichever tree holds them; null when there is no such person.
 * `sourceDescriptions` adds each attached description with its `about` (measured).
 */
export async function readTreePerson(
  principal: Principal,
  pid: string,
  deadline: number,
  opts: { sourceDescriptions?: boolean } = {},
): Promise<TreePersonRead | null> {
  const query = opts.sourceDescriptions ? "?sourceDescriptions=true" : "";
  const res = await treeGet(principal, `/platform/tree/persons/${encodeURIComponent(pid)}${query}`, FS_MEDIA, deadline);
  if (res.status === 204 || res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new Error(`FamilySearch answered ${res.status} ${res.statusText} reading person ${pid}.`);
  const text = await res.text();
  const body = (text ? JSON.parse(text) : {}) as PersonReadBody;
  const person = (body.persons ?? []).find((p) => p.id === pid) ?? body.persons?.[0];
  return person ? { person, body } : null;
}

/**
 * A couple (`GET /platform/tree/couple-relationships/{id}`) or a child-and-parents
 * record (`GET /platform/tree/child-and-parents-relationships/{id}`) by id, in
 * whichever tree holds it; null when there is none (measured: a deleted one answers
 * 410). Each carries its facts or markers with ids and its references with their
 * tags (probe-user-tree-rel.ts `personRead`).
 */
export async function readTreeRelationship(
  principal: Principal,
  kind: "couple",
  id: string,
  deadline: number,
): Promise<FSRelationship | null>;
export async function readTreeRelationship(
  principal: Principal,
  kind: "record",
  id: string,
  deadline: number,
): Promise<FSChildAndParentsRelationship | null>;
export async function readTreeRelationship(
  principal: Principal,
  kind: "couple" | "record",
  id: string,
  deadline: number,
): Promise<FSRelationship | FSChildAndParentsRelationship | null> {
  const path = kind === "couple" ? "couple-relationships" : "child-and-parents-relationships";
  const res = await treeGet(principal, `/platform/tree/${path}/${encodeURIComponent(id)}`, FS_MEDIA, deadline);
  if (res.status === 204 || res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new Error(`FamilySearch answered ${res.status} ${res.statusText} reading relationship ${id}.`);
  const text = await res.text();
  const body = (text ? JSON.parse(text) : {}) as PersonReadBody;
  const found = kind === "couple" ? body.relationships?.[0] : body.childAndParentsRelationships?.[0];
  return found ?? null;
}

// ─── Rule 1: everyone named is read, and must be in the tree ─────────────

/**
 * Reads each person a call names and refuses the call, with nothing sent, unless
 * every read names the `AI Research` tree (rule 1 of "Only the `AI Research` tree is
 * written"). `offerNew`: the tool also makes new people, so the refusal says to send
 * someone new with no id. `sourceDescriptions`: the people read with their sources'
 * descriptions. Returns each person's read.
 */
export async function checkTreePeople(
  principal: Principal,
  opts: { tool: string; tree: ResearchTree | null | undefined; pids: string[]; deadline: number; offerNew: boolean; sourceDescriptions?: Set<string> },
): Promise<Map<string, TreePersonRead>> {
  const { tool, tree, pids, deadline, offerNew } = opts;
  const refuse = (message: string): never => {
    throw new RoutineAnswer(`${tool}: ${message} Nothing was sent.`);
  };
  const reads = new Map<string, TreePersonRead>();
  if (pids.length === 0) return reads;
  if (!tree) {
    return refuse(
      `${pids.join(", ")}: the researcher has no AI Research tree yet, so no saved person has ` +
        `${pids.length === 1 ? "that id" : "those ids"}. A Family Tree person is brought in with user_tree_copy` +
        (offerNew ? "; send someone new with no id." : "."),
    );
  }
  const familyTree: string[] = [];
  const outside: string[] = [];
  for (const pid of pids) {
    const read = await readTreePerson(principal, pid, deadline, { sourceDescriptions: opts.sourceDescriptions?.has(pid) });
    if (read && read.person.id === pid && treeIdOf(read.person) === tree.treeId) reads.set(pid, read);
    else if (read && treeIdOf(read.person) === undefined) familyTree.push(pid);
    else outside.push(pid);
  }
  const why: string[] = [];
  if (familyTree.length > 0) {
    why.push(
      `${familyTree.join(", ")} ${familyTree.length === 1 ? "is a Family Tree person's id" : "are Family Tree people's ids"}, ` +
        "and a Family Tree person is never written. user_tree_find with `familyTreeId` finds the saved person " +
        "linked to one; user_tree_copy brings one into the researcher's tree.",
    );
  }
  if (outside.length > 0) {
    why.push(
      `${outside.join(", ")} ${outside.length === 1 ? "is" : "are"} not in ${AI_RESEARCH_TREE_LABEL}: only people ` +
        "saved there are changed or removed. user_tree_find lists the people saved there" +
        (offerNew ? "; send someone new with no id." : "."),
    );
  }
  if (why.length > 0) refuse(why.join(" "));
  return reads;
}

/**
 * For a tool that reads Family Tree: refuses, before anything else is sent, an id
 * whose read names a tree (a person saved in the researcher's own tree, whose
 * Family Tree reads come back without facts). A read that names no tree is a
 * Family Tree person (measured under either selection); one with no person (204,
 * 404, 410) or a 403 refuses nothing, and the tool's own read reports it.
 */
export async function refuseUserTreePerson(
  principal: Principal,
  tool: string,
  pid: string,
  deadline: number,
): Promise<void> {
  let read: TreePersonRead | null;
  try {
    read = await readTreePerson(principal, pid, deadline);
  } catch (e) {
    if (e instanceof Error && /^FamilySearch answered 403\b/.test(e.message)) return;
    throw e;
  }
  if (read && treeIdOf(read.person) !== undefined) {
    throw new RoutineAnswer(
      `${tool}: ${pid} is a person in the researcher's own tree, and ${tool} reads FamilySearch's Family Tree. ` +
        "Read the person with user_tree_read, and pass their family_tree_id here when they have one.",
    );
  }
}

// ─── The tree ─────────────────────────────────────────────────────────────

const TREE_DESCRIPTION = "What the researcher's AI research assistant found and concluded.";

/** A create of the group or the tree that got no answer: it may have landed, and is not sent again. */
export class TreeCreateLost extends Error {
  constructor(
    readonly what: string,
    reason: string,
  ) {
    super(reason);
  }
}

/** Passes on a `Warning` a 2xx to one of the tree's own writes came back with. */
export type Warn = (message: string) => void;

function passOn(o: WriteOutcome, what: string, warn: Warn | undefined): void {
  if (o.kind === "ok") for (const x of o.warnings ?? []) warn?.(`${what}: FamilySearch said "${x}".`);
}

/**
 * Makes the `AI Research` tree (in a lite e2e run, the run's own, `getUserTreeName`):
 * a group (unless `groupId` names one with no tree),
 * then a tree in it, and goes on with the id the tree's create returned (measured).
 * Throws when FamilySearch refuses either create, and `TreeCreateLost` when one got
 * no answer: it may have landed, and nothing else can be saved. A `Warning` on
 * either create goes to `warn`.
 */
export async function createResearchTree(w: TreeWriter, groupId?: string, warn?: Warn): Promise<ResearchTree> {
  const name = await getUserTreeName(w.principal);
  let gid = groupId;
  if (!gid) {
    const g = await w.send({
      method: "POST",
      path: "/platform/groups",
      body: { groups: [{ name, description: TREE_DESCRIPTION }] },
    });
    if (g.kind === "lost" || (g.kind === "ok" && !g.entityId)) {
      throw new TreeCreateLost(
        "the AI Research tree's group",
        `sent once with no answer${g.kind === "lost" ? ` (${g.reason})` : ""}, so it was not sent again; the next save or copy finds the group if it was made`,
      );
    }
    if (g.kind !== "ok") throw new Error(`FamilySearch did not make the AI Research tree's group: ${describe(g)}.`);
    passOn(g, "the AI Research tree's group", warn);
    gid = g.entityId!;
  }
  const t = await w.send({
    method: "POST",
    path: "/platform/trees",
    body: { trees: [{ name, description: TREE_DESCRIPTION, groupIds: [gid] }] },
  });
  if (t.kind === "lost" || (t.kind === "ok" && !t.entityId)) {
    throw new TreeCreateLost(
      "the AI Research tree",
      `sent once with no answer${t.kind === "lost" ? ` (${t.reason})` : ""}, so it was not sent again; the next save or copy finds it if it was made`,
    );
  }
  if (t.kind !== "ok") throw new Error(`FamilySearch did not make the AI Research tree: ${describe(t)}.`);
  passOn(t, "the AI Research tree", warn);
  return { groupId: gid, treeId: t.entityId! };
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
 * nothing). A lost answer is sent once more, with no read. Returns what went
 * wrong, if anything.
 */
export async function unhideTree(w: TreeWriter, treeId: string, startingPersonId: string, warn?: Warn): Promise<UnhideProblem | undefined> {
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
  const out = await w.sendOnceMore({
    method: "POST",
    path,
    body: { trees: [{ ...tree, id: treeId, startingPersonId: tree.startingPersonId ?? startingPersonId, hidden: false, private: false }] },
  });
  if (out.kind === "ok") {
    passOn(out, "making the AI Research tree public", warn);
    return undefined;
  }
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
