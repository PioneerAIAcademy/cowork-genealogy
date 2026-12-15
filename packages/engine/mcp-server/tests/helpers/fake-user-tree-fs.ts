// A fake FamilySearch for the `user_tree_*` tools' unit tests. Each behaviour
// models a line of the RESULTS header in `dev/probe-user-tree.ts` (cited as
// "probe: …"); one with no line to cite is not modelled. Install it as the global
// `fetch` (`vi.stubGlobal("fetch", fake.fetch)`).

import { SESSION_TREE_URL } from "../../src/utils/session-tree.js";

const API = "https://api.familysearch.org";
const GX = "http://gedcomx.org/";
const ATTACHMENTS_URL = "https://www.familysearch.org/service/tree/links/sources/attachments";
/** probe: the website's session service names Family Tree "PRIVATE". */
export const FAMILY_TREE = "PRIVATE";

export interface FakeTag {
  resource?: string;
  conclusionId?: string;
}

export interface FakeSourceRef {
  id: string;
  descriptionId: string;
  tags?: FakeTag[];
}

export interface FakeFact {
  id: string;
  type: string;
  date?: string;
  place?: string;
  /** The place's `description` link, when one was sent. */
  placeLink?: string;
  /** The standard place a read names (`place.normalized`), as Family Tree gives a
   *  standardized place: `person_read` then makes no lookup for it. */
  standardPlace?: string;
  /** Family Tree's mark on the one fact of a type it shows first (`primary: true`). */
  primary?: boolean;
  value?: string;
  /** The fact's own reason (`attribution.changeMessage`). */
  reason?: string;
}

export interface FakeName {
  id: string;
  given: string;
  surname: string;
  /** A name-form part of type `Prefix` or `Suffix` (probe). */
  prefix?: string;
  suffix?: string;
  /** The name type, `BirthName` when absent. */
  type?: string;
  preferred?: boolean;
  /** The name's own reason (`attribution.changeMessage`). */
  reason?: string;
}

export interface FakePerson {
  id: string;
  tree: string;
  gender: "Male" | "Female" | "Unknown";
  living?: boolean;
  names: FakeName[];
  facts?: FakeFact[];
  sources?: FakeSourceRef[];
  familyTreeId?: string;
  /** Links after the first: a merge leaves the survivor the duplicate's too (spec,
   *  "Copying and merging"). Not measured: their order; modelled after its own. */
  moreFamilyTreeIds?: string[];
}

export interface FakeCouple {
  id: string;
  person1: string;
  person2: string;
  facts?: FakeFact[];
  sources?: FakeSourceRef[];
}

/** A parent's marker on a child-and-parents record: `AdoptiveParent` and the rest. */
export interface FakeMarker {
  id: string;
  /** `BiologicalParent`, `AdoptiveParent`, `StepParent`, `FosterParent`, `GuardianParent`. */
  type: string;
}

export interface FakeCapr {
  id: string;
  child: string;
  parent1?: string;
  parent2?: string;
  parent1Facts?: FakeMarker[];
  parent2Facts?: FakeMarker[];
  sources?: FakeSourceRef[];
}

export interface FakeChange {
  updated: number;
  /** A change to a person names them in `persons`. */
  person?: string;
  removed?: boolean;
  /** A change to a couple names its people only in `relationships`, a change to a
   *  child-and-parents record only in `child-and-parents-relationships` (probe, 2026-12-10). */
  couple?: [string, string];
  parents?: { child: string; parent1?: string; parent2?: string };
}

export interface FakeRequest {
  method: string;
  url: string;
  /** The session's current tree when the request arrived. */
  current: string;
  /** The parsed JSON body, when one was sent. */
  body?: any;
  headers: Record<string, string>;
}

export interface FakeTree {
  id: string;
  name: string;
  description?: string;
  hidden: boolean;
  private: boolean;
  startingPersonId?: string;
  groupIds?: string[];
}

export interface FakeNote {
  id: string;
  subject: string;
  text: string;
}

export interface FakeOptions {
  groups?: Array<{ id: string; name: string; treeIds?: string[] }>;
  persons?: FakePerson[];
  couples?: FakeCouple[];
  caprs?: FakeCapr[];
  descriptions?: Array<{ id: string; title: string; citation?: string; about?: string }>;
  notes?: Record<string, FakeNote[]>;
  changes?: Record<string, FakeChange[]>;
  /** `source_attachments`' answer per current tree. */
  attachments?: Record<string, Record<string, unknown>>;
  /** The tree's person list page size; documented 100. */
  listPageSize?: number;
  changesPageSize?: number;
  /** A session-tree POST to this tree selects `selectInstead` (another process moved it). */
  selectInstead?: { when: string; selects: string };
  /** The bulk read answers this status (after the selection check). */
  bulkStatus?: number;
  /** Called on every request, before it is answered. */
  onRequest?: (r: FakeRequest) => void | Promise<void>;
  /**
   * Wraps every answer: return `next()` to answer as FamilySearch would, another
   * Response to answer differently, or throw to lose the answer (after `next()`,
   * the write landed; before it, it did not).
   */
  intercept?: (r: FakeRequest, next: () => Promise<Response>) => Promise<Response>;
  /** Trees that existed and were deleted: a create naming one answers 403 (measured). */
  deletedTrees?: string[];
  /** Trees beyond the groups' (`GET /platform/trees/{id}`). */
  trees?: FakeTree[];
  /** Family Tree people a read by id answers 204 for: Family Tree shows this
   *  researcher nothing of them (`readPerson` reads a 204 as living). */
  hiddenFromResearcher?: string[];
  /** A merged person's id and the survivor's: a read by id answers 301 with the
   *  survivor in `Location`, which `readPerson` follows (person-read.ts, "301: merged"). */
  mergedInto?: Record<string, string>;
  /** Ids the tree's person list names, which the bulk read leaves out of a 200: a
   *  deleted person, or one the read misses. Not measured: whether a deleted person
   *  stays on the list, and what the bulk read answers for one that does
   *  (`dev/try-user-tree.ts` checks the first live and prints the second). */
  listAlso?: string[];
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function empty(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers });
}

export function createFakeFamilySearch(opts: FakeOptions = {}) {
  const VITALS = new Set(["Birth", "Christening", "Death", "Burial"]);
  const state = {
    current: FAMILY_TREE,
    requests: [] as FakeRequest[],
    persons: new Map((opts.persons ?? []).map((p) => [p.id, structuredClone(p)])),
    /** People deleted by id: a read answers 410 (probe). */
    deleted: new Set<string>(),
    groups: (opts.groups ?? []).map((g) => ({ ...g, treeIds: [...(g.treeIds ?? [])] })),
    trees: new Map<string, FakeTree>(),
    notes: Object.fromEntries(Object.entries(opts.notes ?? {}).map(([k, v]) => [k, v.map((n) => ({ ...n }))])) as Record<
      string,
      FakeNote[]
    >,
    /** Source descriptions by id: those given, and those a test's save made. */
    descriptions: new Map((opts.descriptions ?? []).map((d) => [d.id, { ...d }])),
    couples: structuredClone(opts.couples ?? []) as FakeCouple[],
    caprs: structuredClone(opts.caprs ?? []) as FakeCapr[],
    /** Couples and records deleted by id: a read answers 410 (probe: "both then read 410"). */
    deletedRelationships: new Set<string>(),
    /** A merged person's id to the survivor's: those given, and each merge's duplicate. */
    mergedInto: new Map(Object.entries(opts.mergedInto ?? {})),
  };
  for (const g of state.groups) {
    for (const t of g.treeIds) state.trees.set(t, { id: t, name: g.name, hidden: false, private: false, groupIds: [g.id] });
  }
  for (const t of opts.trees ?? []) state.trees.set(t.id, { ...t });
  const deletedTrees = new Set(opts.deletedTrees ?? []);
  let serial = 0;
  const nextId = (prefix: string) => `${prefix}-${String(++serial).padStart(3, "0")}`;
  const couples = state.couples;
  const caprs = state.caprs;
  const descriptions = state.descriptions;

  const fsName = (n: FakeName) => ({
    id: n.id,
    type: `${GX}${n.type ?? "BirthName"}`,
    ...(n.preferred ? { preferred: true } : {}),
    ...(n.reason ? { attribution: { changeMessage: n.reason } } : {}),
    nameForms: [
      {
        fullText: [n.prefix, n.given, n.surname, n.suffix].filter(Boolean).join(" "),
        parts: [
          ...(n.prefix ? [{ type: `${GX}Prefix`, value: n.prefix }] : []),
          { type: `${GX}Given`, value: n.given },
          { type: `${GX}Surname`, value: n.surname },
          ...(n.suffix ? [{ type: `${GX}Suffix`, value: n.suffix }] : []),
        ],
      },
    ],
  });
  const fsFact = (f: FakeFact) => ({
    id: f.id,
    // probe: a custom fact's type is `data:,<label>`.
    type: f.type.startsWith("data:") || f.type.startsWith("http") ? f.type : `${GX}${f.type}`,
    ...(f.primary ? { primary: true } : {}),
    ...(f.date ? { date: { original: f.date } } : {}),
    ...(f.place
      ? {
          place: {
            original: f.place,
            ...(f.placeLink ? { description: f.placeLink } : {}),
            ...(f.standardPlace ? { normalized: [{ lang: "en", value: f.standardPlace }] } : {}),
          },
        }
      : {}),
    ...(f.value ? { value: f.value } : {}),
    ...(f.reason ? { attribution: { changeMessage: f.reason } } : {}),
  });
  const fsRef = (r: FakeSourceRef, withTags: boolean) => ({
    id: r.id,
    description: `${API}/platform/sources/descriptions/${r.descriptionId}`,
    descriptionId: r.descriptionId,
    ...(withTags && r.tags ? { tags: r.tags } : {}),
  });
  /** `withTags`: probe, "Tags come back on the person read"; "The bulk read returned
   *  … source references WITHOUT their tags". */
  const fsPerson = (p: FakePerson, opts: { withTags: boolean; withSources: boolean }) => ({
    id: p.id,
    living: p.living === true,
    gender: { type: `${GX}${p.gender}` },
    names: p.names.map(fsName),
    facts: (p.facts ?? []).map(fsFact),
    ...(opts.withSources && p.sources ? { sources: p.sources.map((r) => fsRef(r, opts.withTags)) } : {}),
    // probe: "A `tree-person-references` entry … came back on the person read";
    // the bulk read returned it too.
    ...(p.familyTreeId
      ? {
          "tree-person-references": [p.familyTreeId, ...(p.moreFamilyTreeIds ?? [])].map((ft, i) => ({
            id: i === 0 ? `tpr-${p.id}` : `tpr-${p.id}-${i}`,
            treePerson: { resourceId: ft },
          })),
        }
      : {}),
    // probe (2026-12-09): a user-tree person's read names their tree in
    // `personInfo`; a Family Tree person's read carries no `treeId` at all.
    ...(p.tree === FAMILY_TREE ? {} : { personInfo: [{ treeId: p.tree }] }),
    display: { name: `${p.names[0]?.given ?? ""} ${p.names[0]?.surname ?? ""}`.trim(), gender: p.gender },
  });
  /** probe-user-tree-rel.ts `personRead`: GET .../couple-relationships/{id}, and the
   *  plain read of either person, carry the couple's facts with ids and reasons and
   *  its references with their tags. */
  const fsCouple = (c: FakeCouple, withSources: boolean) => ({
    id: c.id,
    type: `${GX}Couple`,
    person1: { resource: `#${c.person1}`, resourceId: c.person1 },
    person2: { resource: `#${c.person2}`, resourceId: c.person2 },
    facts: (c.facts ?? []).map(fsFact),
    ...(withSources && c.sources ? { sources: c.sources.map((r) => fsRef(r, true)) } : {}),
  });
  const ref = (id: string) => ({ resource: `#${id}`, resourceId: id });
  const fsMarker = (m: FakeMarker) => ({ id: m.id, type: `${GX}${m.type}` });
  /** probe-user-tree-rel.ts `personRead`: a plain read of the child, the father or the
   *  mother carries the record with both parents' markers (ids and types) and its
   *  references with their tags, the same as GET .../child-and-parents-relationships/{id}. */
  const fsCapr = (c: FakeCapr) => ({
    id: c.id,
    child: ref(c.child),
    ...(c.parent1 ? { parent1: ref(c.parent1) } : {}),
    ...(c.parent2 ? { parent2: ref(c.parent2) } : {}),
    ...(c.parent1Facts?.length ? { parent1Facts: c.parent1Facts.map(fsMarker) } : {}),
    ...(c.parent2Facts?.length ? { parent2Facts: c.parent2Facts.map(fsMarker) } : {}),
    ...(c.sources?.length ? { sources: c.sources.map((r) => fsRef(r, true)) } : {}),
  });
  const fsDescription = (id: string) => {
    const d = descriptions.get(id)!;
    return {
      id: d.id,
      titles: [{ value: d.title }],
      ...(d.citation ? { citations: [{ value: d.citation }] } : {}),
      ...(d.about ? { about: d.about } : {}),
    };
  };

  /** A read by id: answers for a person of ANY tree, whatever is selected (probe:
   *  "With GLOBAL selected, all of these worked on user-tree people: a read by id").
   *  probe (`answers`, dev/probe-user-tree.ts:248-250): "A plain read by id … returns
   *  … their source references with each description's id; `?sourceDescriptions=true`
   *  adds each attached description with its `about`."
   *  Relatives' person records come only with `?relatives=true`, as on production
   *  (measured 2026-12-09 and 2026-12-10); the relationship records come always. */
  function readById(pid: string, withDescriptions: boolean, withRelatives: boolean): Response {
    if (opts.hiddenFromResearcher?.includes(pid)) return empty(204);
    const survivor = state.mergedInto.get(pid);
    if (survivor) return empty(301, { location: `${API}/platform/tree/persons/${survivor}` });
    const p = state.persons.get(pid);
    if (!p) return empty(state.deleted.has(pid) ? 410 : 404);
    const myCouples = couples.filter((c) => c.person1 === pid || c.person2 === pid);
    const myCaprs = caprs.filter((c) => c.child === pid || c.parent1 === pid || c.parent2 === pid);
    const relIds = new Set<string>();
    for (const c of myCouples) [c.person1, c.person2].forEach((x) => relIds.add(x));
    for (const c of myCaprs) [c.child, c.parent1, c.parent2].forEach((x) => x && relIds.add(x));
    relIds.delete(pid);
    const relatives = withRelatives ? [...relIds].map((id) => state.persons.get(id)).filter((x): x is FakePerson => !!x) : [];
    // probe-user-tree-rel.ts `personRead`: `sourceDescriptions` holds none of a
    // relationship's sources' descriptions, the couple's and the record's alike.
    const descIds = new Set<string>();
    for (const r of p.sources ?? []) descIds.add(r.descriptionId);
    return json({
      persons: [fsPerson(p, { withTags: true, withSources: true }), ...relatives.map((r) => fsPerson(r, { withTags: false, withSources: false }))],
      relationships: myCouples.map((c) => fsCouple(c, true)),
      childAndParentsRelationships: myCaprs.map(fsCapr),
      ...(withDescriptions ? { sourceDescriptions: [...descIds].filter((d) => descriptions.has(d)).map(fsDescription) } : {}),
    });
  }

  /** probe: "Only two calls follow the current tree: creating a NEW person, and the
   *  bulk read `?pids=` (204 with a 403 "Forbidden" warning for a person of another
   *  tree)"; "A maximum of 200 person ids are allowed." */
  function bulkRead(pids: string[]): Response {
    if (pids.length > 200) {
      return json({ errors: [{ code: 400 }] }, 400, { warning: '400 FamilySearch "A maximum of 200 person ids are allowed."' });
    }
    pids = pids.filter((id) => !opts.listAlso?.includes(id));
    const foreign = pids.filter((id) => state.persons.get(id)?.tree !== state.current);
    if (foreign.length > 0) {
      return empty(204, { warning: foreign.map((id) => `403 FamilySearch "${id} Forbidden"`).join(", ") });
    }
    if (opts.bulkStatus) return empty(opts.bulkStatus);
    const want = new Set(pids);
    const people = [...new Set(pids)].map((id) => state.persons.get(id)!);
    return json({
      persons: people.map((p) => fsPerson(p, { withTags: false, withSources: true })),
      relationships: couples.filter((c) => want.has(c.person1) || want.has(c.person2)).map((c) => fsCouple(c, false)),
      childAndParentsRelationships: caprs
        .filter((c) => want.has(c.child) || (c.parent1 && want.has(c.parent1)) || (c.parent2 && want.has(c.parent2)))
        .map(fsCapr),
    });
  }

  /** probe (`ancestry` and `tools`, dev/probe-user-tree.ts header): the ancestry and
   *  descendancy reads with `personDetails=true` return the people and their
   *  lifespans every time, and facts only for people of the selected tree. A
   *  person's display carries birth and death only then too, which is why
   *  `tree_gaps` reported a birth and a death missing for people who have them. */
  function pedigreePerson(p: FakePerson, number: Record<string, string>, details: boolean) {
    const selected = p.tree === state.current;
    const fact = (type: string) => (p.facts ?? []).find((f) => f.type === type);
    const birth = fact("Birth");
    const death = fact("Death");
    const year = (f?: FakeFact) => f?.date?.match(/\d{4}/)?.[0] ?? "";
    const lifespan = birth || death ? `${year(birth)}-${death ? year(death) : p.living ? "Living" : ""}` : undefined;
    return {
      id: p.id,
      living: p.living === true,
      gender: { type: `${GX}${p.gender}` },
      names: p.names.map(fsName),
      ...(details && selected ? { facts: (p.facts ?? []).map(fsFact) } : {}),
      display: {
        name: `${p.names[0]?.given ?? ""} ${p.names[0]?.surname ?? ""}`.trim(),
        gender: p.gender,
        ...(lifespan ? { lifespan } : {}),
        ...(selected && birth?.date ? { birthDate: birth.date } : {}),
        ...(selected && birth?.place ? { birthPlace: birth.place } : {}),
        ...(selected && death?.date ? { deathDate: death.date } : {}),
        ...(selected && death?.place ? { deathPlace: death.place } : {}),
        ...number,
      },
    };
  }

  /** GET /platform/tree/ancestry: the root, then each parent by ascendancy number
   *  (father 2n, mother 2n+1), `generations` levels up. */
  function ancestryRead(u: URL): Response {
    const root = u.searchParams.get("person") ?? "";
    const p = state.persons.get(root);
    if (!p) return empty(state.deleted.has(root) ? 410 : 404);
    const generations = Number(u.searchParams.get("generations") ?? 4);
    const details = u.searchParams.get("personDetails") === "true";
    const out = [pedigreePerson(p, { ascendancyNumber: "1" }, details)];
    let level: Array<[number, string]> = [[1, root]];
    for (let g = 0; g < generations; g++) {
      const next: Array<[number, string]> = [];
      for (const [n, id] of level) {
        const capr = caprs.find((c) => c.child === id);
        for (const [k, parent] of [[2 * n, capr?.parent1], [2 * n + 1, capr?.parent2]] as const) {
          const pp = parent ? state.persons.get(parent) : undefined;
          if (!pp) continue;
          out.push(pedigreePerson(pp, { ascendancyNumber: String(k) }, details));
          next.push([k, pp.id]);
        }
      }
      level = next;
    }
    return json({ persons: out });
  }

  /** GET /platform/tree/descendancy: the root "1", a spouse "1-S1", children "1.1",
   *  `generations` levels down. */
  function descendancyRead(u: URL): Response {
    const root = u.searchParams.get("person") ?? "";
    const p = state.persons.get(root);
    if (!p) return empty(state.deleted.has(root) ? 410 : 404);
    const generations = Number(u.searchParams.get("generations") ?? 2);
    const details = u.searchParams.get("personDetails") === "true";
    const out: unknown[] = [];
    const walk = (id: string, num: string, depth: number) => {
      const me = state.persons.get(id);
      if (!me) return;
      out.push(pedigreePerson(me, { descendancyNumber: num }, details));
      const spouses = couples.filter((c) => c.person1 === id || c.person2 === id).map((c) => (c.person1 === id ? c.person2 : c.person1));
      spouses.forEach((sid, i) => {
        const sp = state.persons.get(sid);
        if (sp) out.push(pedigreePerson(sp, { descendancyNumber: `${num}-S${i + 1}` }, details));
      });
      if (depth >= generations) return;
      caprs
        .filter((c) => c.parent1 === id || c.parent2 === id)
        .forEach((c, i) => walk(c.child, `${num}.${i + 1}`, depth + 1));
    };
    walk(root, "1", 0);
    return json({ persons: out });
  }

  // ─── Writes ─────────────────────────────────────────────────────────────

  /** probe (`vitalValue`, `reasons`): a main Birth, Christening, Death or Burial keeps
   *  no `value`; each fact keeps its own reason, and a fact sent with none has none. */
  const fakeFact = (f: any, id: string): FakeFact => {
    const type = String(f.type ?? "").startsWith(GX) ? String(f.type).slice(GX.length) : String(f.type ?? "");
    return {
      id,
      type,
      ...(f.date?.original ? { date: f.date.original } : {}),
      ...(f.place?.original ? { place: f.place.original } : {}),
      ...(f.place?.description ? { placeLink: f.place.description } : {}),
      ...(f.value && !VITALS.has(type) ? { value: f.value } : {}),
      ...(f.attribution?.changeMessage ? { reason: f.attribution.changeMessage } : {}),
    };
  };
  const fakeName = (n: any, id: string): FakeName => {
    const parts: Array<{ type?: string; value?: string }> = n.nameForms?.[0]?.parts ?? [];
    const part = (t: string) =>
      parts
        .filter((x) => x.type === `${GX}${t}`)
        .map((x) => x.value ?? "")
        .join(" ");
    return {
      id,
      given: part("Given"),
      surname: part("Surname"),
      ...(part("Prefix") ? { prefix: part("Prefix") } : {}),
      ...(part("Suffix") ? { suffix: part("Suffix") } : {}),
      ...(n.type && n.type !== `${GX}BirthName` ? { type: String(n.type).replace(GX, "") } : {}),
      ...(n.preferred ? { preferred: true } : {}),
      // probe (`reasons`): a reason is kept per conclusion, and one sent with none has none.
      ...(n.attribution?.changeMessage ? { reason: n.attribution.changeMessage } : {}),
    };
  };
  /** probe (dev/probe-user-tree.ts:140-141): the types a couple stores. */
  const COUPLE_TYPES = new Set([
    ...["Marriage", "Divorce", "Annulment", "CommonLawMarriage"].map((t) => `${GX}${t}`),
    "http://familysearch.org/v1/LivedTogether",
    "http://familysearch.org/v1/CoupleNeverHadChildren",
  ]);
  /** A couple's fact as stored: its type kept whole (a FamilySearch type has another prefix). */
  const coupleFact = (f: any, id: string): FakeFact => ({
    ...fakeFact(f, id),
    type: String(f.type).startsWith(GX) ? String(f.type).slice(GX.length) : String(f.type),
  });
  /** A reference attached (201, its id in X-Entity-Id) or sent again by its id (204,
   *  the whole tag list replaced, the id kept). */
  const putRef = (list: FakeSourceRef[], sent: any, tags: FakeTag[]): Response => {
    if (typeof sent.id === "string") {
      const had = list.find((x) => x.id === sent.id);
      if (!had) return empty(404);
      had.tags = tags;
      return empty(204);
    }
    const id = nextId("rr");
    list.push({ id, descriptionId: String(sent.description).split("/").pop()!, ...(tags.length > 0 ? { tags } : {}) });
    return empty(201, { "x-entity-id": id });
  };
  /** probe: "new fact conclusion must include required fields": a Residence with a
   *  date and neither place nor value, refused whole in a create. */
  const missingFields = (f: FakeFact) => f.type === "Residence" && !!f.date && !f.place && !f.value;
  /** probe: a place sent as text alone is stored with an "Invalid place reference" warning. */
  const placeWarning = (facts: FakeFact[]): Record<string, string> =>
    facts.some((f) => f.place && !f.placeLink) ? { warning: '299 FamilySearch "Invalid place reference"' } : {};
  const refuse = (status: number, text: string) =>
    json({ errors: [{ code: status, message: text }] }, status, { warning: `${status} FamilySearch "${text}"` });

  /** probe: a fact update by id keeps the id and replaces the fact whole, its type
   *  included (`swap`, `swapWhole`); a fact sent by id as a main vital's type while
   *  another fact holds that type is written over that one, under its id, and leaves
   *  the one sent as it was (`swap`); a second Birth with no id REPLACES the first
   *  under the same id; an identical repeat adds nothing; a Death fact makes the
   *  person deceased. Returns the id the fact is under. */
  function putFact(p: FakePerson, f: FakeFact, byId: boolean): string {
    const facts = (p.facts ??= []);
    let id = f.id;
    if (byId) {
      const holder = VITALS.has(f.type) ? facts.find((x) => x.type === f.type && x.id !== f.id) : undefined;
      if (holder) {
        id = holder.id;
        facts[facts.indexOf(holder)] = { ...f, id };
      } else {
        const i = facts.findIndex((x) => x.id === f.id);
        if (i >= 0) facts[i] = f;
        else facts.push(f);
      }
    } else if (VITALS.has(f.type) && facts.some((x) => x.type === f.type)) {
      const i = facts.findIndex((x) => x.type === f.type);
      id = facts[i].id;
      facts[i] = { ...f, id };
    } else {
      const twin = facts.find((x) => x.type === f.type && x.date === f.date && x.place === f.place && x.value === f.value);
      if (twin) id = twin.id;
      else facts.push(f);
    }
    if (f.type === "Death") p.living = false;
    return id;
  }

  /**
   * A reference's tags as FamilySearch checks them (both 400, whole update refused):
   * probe (dev/probe-user-tree.ts:92-95): tags by type were stored for Name, Gender,
   * Birth, Christening, Death and Burial, and "Any other type answered 400"; the
   * wording is `parentTag`'s (:362-363), "Failed to read request".
   * probe (:98-99): "A Birth and the preferred name by id answered 400 'invalid
   * affectedConclusionIds'"; (`parentTag`, :361-362) "A tag naming parent1's person id
   * answered 400". A tag naming an id that is no fact or name of the person, a
   * deleted fact's among them, is refused here by extension: that case is not measured.
   */
  function badTag(p: FakePerson, tags: FakeTag[]): Response | undefined {
    const types = new Set(["Name", "Gender", ...VITALS].map((t) => `${GX}${t}`));
    for (const t of tags) {
      if (t.resource !== undefined && !types.has(t.resource)) return refuse(400, "Failed to read request");
      if (t.conclusionId !== undefined) {
        const fact = (p.facts ?? []).find((f) => f.id === t.conclusionId);
        const name = p.names.find((n) => n.id === t.conclusionId);
        if ((!fact && !name) || (fact && VITALS.has(fact.type)) || name?.preferred) return refuse(400, "invalid affectedConclusionIds");
      }
    }
    return undefined;
  }

  // ─── Merging ────────────────────────────────────────────────────────────
  // probe (dev/probe-user-tree.ts:78-79, :131-135): "POST .../persons/{pid}/merges/{dpid}
  // with the analysis' duplicateResources as resourcesToCopy answered 204; the duplicate
  // left the tree's person list"; "the survivor gained the duplicate's note, its couple and
  // its child record, and the Burial fact it lacked. Conflicting facts, and a source both
  // people cited, kept the survivor's side (the duplicate's Burial tag on that source was
  // lost)." Not measured: an analysis entry's shape. Modelled as the probe reads one
  // (`r.resource ?? r.duplicateResource?.resource`, probe-user-tree-open.ts:149): a
  // `resource` URL ending in the id, with `resourceId`, and a conflict as
  // `{survivorResource, duplicateResource}`. Not measured: names; none is listed.
  const personPart = (pid: string, part: string, id: string) => ({
    resource: `${API}/platform/tree/persons/${pid}/${part}/${id}`,
    resourceId: id,
  });
  const sameFact = (a: FakeFact, b: FakeFact) => a.type === b.type && a.date === b.date && a.place === b.place && a.value === b.value;
  function mergeAnalysis(keepId: string, dupId: string): Response {
    const keep = state.persons.get(keepId);
    const dup = state.persons.get(dupId);
    if (!keep || !dup) return empty(404);
    const kept = keep.facts ?? [];
    const duplicateResources: unknown[] = [];
    const conflictingResources: unknown[] = [];
    for (const f of dup.facts ?? []) {
      // A fact both hold as one is listed nowhere (probe: one fact twice is stored once).
      if (kept.some((k) => sameFact(k, f))) continue;
      const clash = VITALS.has(f.type) ? kept.find((k) => k.type === f.type) : undefined;
      if (clash) {
        conflictingResources.push({ survivorResource: personPart(keepId, "conclusions", clash.id), duplicateResource: personPart(dupId, "conclusions", f.id) });
      } else duplicateResources.push(personPart(dupId, "conclusions", f.id));
    }
    const cited = new Set((keep.sources ?? []).map((r) => r.descriptionId));
    for (const r of dup.sources ?? []) if (!cited.has(r.descriptionId)) duplicateResources.push(personPart(dupId, "source-references", r.id));
    for (const n of state.notes[dupId] ?? []) duplicateResources.push(personPart(dupId, "notes", n.id));
    for (const c of couples) if (c.person1 === dupId || c.person2 === dupId) duplicateResources.push({ resource: `${API}/platform/tree/couple-relationships/${c.id}`, resourceId: c.id });
    for (const c of caprs) {
      if ([c.child, c.parent1, c.parent2].includes(dupId)) duplicateResources.push({ resource: `${API}/platform/tree/child-and-parents-relationships/${c.id}`, resourceId: c.id });
    }
    if (dup.familyTreeId) duplicateResources.push(personPart(dupId, "tree-person-references", `tpr-${dupId}`));
    return json({
      mergeAnalyses: [
        {
          survivorResources: kept.map((f) => personPart(keepId, "conclusions", f.id)),
          duplicateResources,
          conflictingResources,
          survivor: { resource: `${API}/platform/tree/persons/${keepId}`, resourceId: keepId },
          duplicate: { resource: `${API}/platform/tree/persons/${dupId}`, resourceId: dupId },
        },
      ],
    });
  }
  function merge(keepId: string, dupId: string, body: any): Response {
    const keep = state.persons.get(keepId);
    const dup = state.persons.get(dupId);
    if (!keep || !dup) return empty(404);
    const named = new Set<string>(
      (body?.merges?.[0]?.resourcesToCopy ?? []).map((r: any) => String(r.resourceId ?? String(r.resource ?? "").split("/").pop())),
    );
    for (const f of dup.facts ?? []) if (named.has(f.id)) (keep.facts ??= []).push({ ...f });
    for (const r of dup.sources ?? []) if (named.has(r.id)) (keep.sources ??= []).push({ ...r });
    const moved = (state.notes[dupId] ?? []).filter((n) => named.has(n.id));
    if (moved.length > 0) (state.notes[keepId] ??= []).push(...moved);
    for (const c of couples) {
      if (!named.has(c.id)) continue;
      if (c.person1 === dupId) c.person1 = keepId;
      if (c.person2 === dupId) c.person2 = keepId;
    }
    for (const c of caprs) {
      if (!named.has(c.id)) continue;
      for (const slot of ["child", "parent1", "parent2"] as const) if (c[slot] === dupId) c[slot] = keepId;
    }
    if (dup.familyTreeId && named.has(`tpr-${dupId}`)) {
      if (keep.familyTreeId) keep.moreFamilyTreeIds = [...(keep.moreFamilyTreeIds ?? []), dup.familyTreeId];
      else keep.familyTreeId = dup.familyTreeId;
    }
    state.persons.delete(dupId);
    state.mergedInto.set(dupId, keepId);
    return empty(204);
  }

  function write(u: URL, method: string, raw: string | undefined): Response {
    const path = u.pathname;
    const body = raw ? JSON.parse(raw) : undefined;
    let m: RegExpMatchArray | null;
    if (method === "POST" && path === "/platform/groups") {
      const id = nextId("GRP");
      state.groups.push({ id, name: body.groups[0].name, treeIds: [] });
      return empty(201, { "x-entity-id": id });
    }
    if (method === "POST" && path === "/platform/sources/descriptions") {
      // probe (dev/probe-user-tree.ts:90): "A source description keeps titles, citations
      // and about"; (`answers`, :246-247): "a source description create answered 201 with
      // no body, the id in X-Entity-Id".
      const d = body.sourceDescriptions[0];
      const id = nextId("SD");
      descriptions.set(id, {
        id,
        title: d.titles?.[0]?.value ?? "",
        ...(d.citations?.[0]?.value ? { citation: d.citations[0].value } : {}),
        ...(d.about ? { about: d.about } : {}),
      });
      return empty(201, { "x-entity-id": id });
    }
    if (method === "POST" && path === "/platform/trees") {
      const t = body.trees[0];
      const id = nextId("TREE");
      // probe: a new tree reads hidden: true, private: true.
      state.trees.set(id, { id, name: t.name, description: t.description, hidden: true, private: true, groupIds: t.groupIds });
      for (const gid of t.groupIds ?? []) state.groups.find((x) => x.id === gid)?.treeIds.push(id);
      return empty(201, { "x-entity-id": id });
    }
    if ((m = path.match(/^\/platform\/trees\/([^/]+)$/)) && method === "POST") {
      // probe: a POST to a tree replaces it.
      if (!state.trees.has(m[1])) return empty(404);
      state.trees.set(m[1], { ...body.trees[0], id: m[1] });
      return empty(204);
    }
    if (method === "POST" && path === "/platform/tree/persons") {
      const sent = body.persons[0];
      const named: string | undefined = sent.personInfo?.[0]?.treeId;
      // probe (inBody): a body naming a tree puts the person there whatever is
      // selected; a deleted tree's id answers 403, an id no tree has 400; a body
      // naming none follows the current tree.
      const honoured = named !== undefined;
      if (honoured && deletedTrees.has(named)) return refuse(403, "Entity is restricted by tree access");
      if (honoured && !state.trees.has(named)) return refuse(400, "Attempt to create a person in the wrong public/private space");
      const facts: FakeFact[] = (sent.facts ?? []).map((f: any) => fakeFact(f, nextId("fact")));
      if (facts.some(missingFields)) return refuse(400, "new fact conclusion must include required fields");
      const id = nextId("PNEW");
      const p: FakePerson = {
        id,
        tree: honoured ? named : state.current,
        gender: String(sent.gender?.type ?? `${GX}Unknown`).slice(GX.length) as FakePerson["gender"],
        // probe: a person created with `living: true`, or with none, reads living.
        living: sent.living !== false,
        names: (sent.names ?? []).map((n: any) => fakeName(n, nextId("name"))),
        facts: [],
      };
      for (const f of facts) putFact(p, f, false);
      // probe: `living: false` sent in a create is kept, and a person created so
      // with no Death fact is given an undated one (dev/try-user-tree.ts, 2026-12-10).
      if (sent.living === false) {
        p.living = false;
        if (!p.facts!.some((f) => f.type === "Death")) p.facts!.push({ id: nextId("fact"), type: "Death" });
      }
      // probe: a `tree-person-references` entry sent IN a create is dropped.
      state.persons.set(id, p);
      return empty(201, { "x-entity-id": id, ...placeWarning(facts) });
    }
    if ((m = path.match(/^\/platform\/tree\/persons\/([^/]+)\/merges\/([^/]+)$/)) && method === "POST") return merge(m[1], m[2], body);
    if ((m = path.match(/^\/platform\/tree\/persons\/([^/]+)$/))) {
      const p = state.persons.get(m[1]);
      if (!p) return empty(state.deleted.has(m[1]) ? 410 : 404);
      if (method === "DELETE") {
        state.persons.delete(p.id);
        state.deleted.add(p.id);
        return empty(204);
      }
      // probe: a write by id reaches the person in whichever tree holds them,
      // Family Tree included, whatever tree is selected.
      const sent = body.persons[0];
      const sourceRefs: any[] = sent.sources ?? [];
      for (const r of sourceRefs) {
        const bad = badTag(p, r.tags ?? []);
        if (bad) return bad;
        // Not measured: an unknown reference id. Modelled as a 404.
        if (typeof r.id === "string" && !(p.sources ?? []).some((x) => x.id === r.id)) return empty(404);
      }
      const facts: FakeFact[] = (sent.facts ?? []).map((f: any) => fakeFact(f, f.id ?? nextId("fact")));
      if (facts.some(missingFields)) return refuse(400, "new fact conclusion must include required fields");
      // probe (`reasons`): a reason over 2,000 characters refuses the update, and none of it is written.
      if (facts.some((f) => [...(f.reason ?? "")].length > 2_000)) return refuse(400, "code point size must be between 0 and 2000");
      const hadDeath = (p.facts ?? []).some((f) => f.type === "Death");
      // probe (`swapWhole`): an update's facts are applied in order.
      const ids: string[] = [];
      for (const [i, f] of facts.entries()) ids.push(putFact(p, f, typeof sent.facts[i].id === "string"));
      // probe (`swap`, `living`): an update that leaves no Death makes the person living.
      if (hadDeath && !(p.facts ?? []).some((x) => x.type === "Death")) p.living = true;
      const nameIds: string[] = [];
      for (const n of sent.names ?? []) {
        // probe (dev/try-user-tree.ts, 2026-12-10): a name sent with `preferred: true`
        // is written into the preferred name, which keeps its id, whatever id it was sent with.
        const current = n.preferred ? p.names.find((x) => x.preferred) : undefined;
        const name = fakeName(n, current?.id ?? n.id ?? nextId("name"));
        const i = p.names.findIndex((x) => x.id === name.id);
        if (i >= 0) p.names[i] = name;
        else p.names.push(name);
        nameIds.push(name.id);
      }
      const refIds: string[] = [];
      for (const r of sourceRefs) {
        const tags: FakeTag[] = (r.tags ?? []).map((t: FakeTag) => ({ ...t }));
        if (typeof r.id === "string") {
          // probe (dev/probe-user-tree.ts:100): "The tags sent replace the reference's
          // whole list; [] clears it"; (`retype`, :435-442): a rewrite by id answered 200
          // and kept the reference.
          const had = p.sources!.find((x) => x.id === r.id)!;
          had.tags = tags;
          refIds.push(had.id);
        } else {
          // probe (`answers`, :247-248): "A source attach answered 200 with the source
          // reference's id in its body"; (:107) "A tag by id sent in the attach call was
          // stored"; (:93) type tags were stored "in the attach call".
          const id = nextId("sr");
          (p.sources ??= []).push({ id, descriptionId: String(r.description).split("/").pop()!, ...(tags.length > 0 ? { tags } : {}) });
          refIds.push(id);
        }
      }
      if (sent.gender?.type) p.gender = String(sent.gender.type).slice(GX.length) as FakePerson["gender"];
      const link = sent["tree-person-references"]?.[0]?.treePerson?.resourceId;
      if (link) p.familyTreeId = link;
      // probe: `{living: false}` alone on an update changes nothing.
      // probe (`answers`): an update of facts or names answers 200 naming each one it
      // wrote with its id.
      if (facts.length === 0 && nameIds.length === 0 && refIds.length === 0) return empty(204, placeWarning(facts));
      const stored = (id: string) => (p.facts ?? []).find((x) => x.id === id)!;
      const ref = (id: string) => p.sources!.find((x) => x.id === id)!;
      return json(
        {
          persons: [
            {
              id: p.id,
              ...(ids.length > 0 ? { facts: ids.map((id) => fsFact(stored(id))) } : {}),
              ...(nameIds.length > 0 ? { names: nameIds.map((id) => fsName(p.names.find((x) => x.id === id)!)) } : {}),
              ...(refIds.length > 0 ? { sources: refIds.map((id) => fsRef(ref(id), false)) } : {}),
            },
          ],
        },
        200,
        placeWarning(facts),
      );
    }
    if ((m = path.match(/^\/platform\/tree\/persons\/([^/]+)\/conclusions\/([^/]+)$/)) && method === "DELETE") {
      const p = state.persons.get(m[1]);
      if (!p) return empty(404);
      // probe (dev/probe-user-tree.ts:101-102): a tag "is left behind when the fact is
      // deleted": a delete touches no source reference.
      // probe: a DELETE of an id the person does not have answers 404.
      if (!(p.facts ?? []).some((f) => f.id === m![2]) && !p.names.some((n) => n.id === m![2])) return empty(404);
      const gone = (p.facts ?? []).find((f) => f.id === m![2]);
      p.facts = (p.facts ?? []).filter((f) => f.id !== m![2]);
      p.names = p.names.filter((n) => n.id !== m![2]);
      // probe: deleting the Death fact made the person living.
      if (gone?.type === "Death") p.living = true;
      return empty(204);
    }
    if ((m = path.match(/^\/platform\/tree\/persons\/([^/]+)\/source-references\/([^/]+)$/)) && method === "DELETE") {
      // probe (`relationshipRemovals`, dev/probe-user-tree.ts:392-397): the same delete on a
      // couple and a child-and-parents record answered 204 and the reference was gone;
      // (`deleteTwice`, :419-421) "a source reference answered 404 the second time".
      const p = state.persons.get(m[1]);
      if (!p || !(p.sources ?? []).some((r) => r.id === m![2])) return empty(404);
      p.sources = p.sources!.filter((r) => r.id !== m![2]);
      return empty(204);
    }
    if ((m = path.match(/^\/platform\/tree\/persons\/([^/]+)\/tree-person-reference\/([^/]+)$/)) && method === "DELETE") {
      const p = state.persons.get(m[1]);
      if (p) delete p.familyTreeId;
      return empty(204);
    }
    if ((m = path.match(/^\/platform\/tree\/persons\/([^/]+)\/notes(?:\/([^/]+))?$/))) {
      if (!state.persons.has(m[1])) return empty(404);
      const list = (state.notes[m[1]] ??= []);
      if (method === "DELETE") {
        // probe: a note id that is not the person's is answered 404, the note left as it was.
        if (!list.some((n) => n.id === m![2])) return empty(404);
        state.notes[m[1]] = list.filter((n) => n.id !== m![2]);
        return empty(204);
      }
      const n = body.persons[0].notes[0];
      // probe: a note needs a subject (400 without) and holds 10,240 code points of text.
      if (!n.subject) return refuse(400, "subject is required");
      if ([...String(n.text ?? "")].length > 10_240) return refuse(400, "code point size must be between 0 and 10240");
      if (m[2]) {
        const i = list.findIndex((x) => x.id === m![2]);
        if (i < 0) return empty(404);
        list[i] = { id: m[2], subject: n.subject, text: n.text ?? "" };
        return empty(204);
      }
      const id = nextId("note");
      list.push({ id, subject: n.subject, text: n.text ?? "" });
      return empty(201, { "x-entity-id": id });
    }
    if (method === "POST" && path === "/platform/tree/relationships" && body.relationships) {
      // probe (dev/probe-user-tree.ts:140-153): a couple stores Marriage, Divorce,
      // Annulment, CommonLawMarriage, LivedTogether and CoupleNeverHadChildren, and
      // refuses every other type; "A couple CREATED with a custom fact answered 400 and
      // the couple was there afterwards, with no facts". A create answers 201 with the
      // id in X-Entity-Id (probe-user-tree-rel.ts log, `couple:*`).
      const r = body.relationships[0];
      const id = nextId("CPL");
      const facts: any[] = r.facts ?? [];
      const refused = facts.some((f) => !COUPLE_TYPES.has(String(f.type)));
      couples.push({
        id,
        person1: String(r.person1?.resource ?? "").replace(/^#/, "").split("/").pop()!,
        person2: String(r.person2?.resource ?? "").replace(/^#/, "").split("/").pop()!,
        facts: refused ? [] : facts.map((f) => coupleFact(f, nextId("cf"))),
      });
      return refused ? refuse(400, "Failed to read request") : empty(201, { "x-entity-id": id, location: `${API}/platform/tree/couple-relationships/${id}` });
    }
    if (method === "POST" && path === "/platform/tree/relationships" && body.childAndParentsRelationships) {
      // probe (:73-74, `subtype` :351-353): a record made with one or two parents, each
      // marker sent stored with an id; 201, the record's id in X-Entity-Id.
      const r = body.childAndParentsRelationships[0];
      const id = nextId("CAPR");
      const pid = (x: any) => (x?.resource ? String(x.resource).replace(/^#/, "").split("/").pop()! : undefined);
      const c: FakeCapr = { id, child: pid(r.child)! };
      for (const slot of ["parent1", "parent2"] as const) {
        const who = pid(r[slot]);
        if (who) c[slot] = who;
        const markers = (r[`${slot}Facts`] ?? []).map((m: any) => ({ id: nextId("mk"), type: String(m.type).replace(GX, "") }));
        if (markers.length > 0) c[`${slot}Facts`] = markers;
      }
      caprs.push(c);
      return empty(201, { "x-entity-id": id, location: `${API}/platform/tree/child-and-parents-relationships/${id}` });
    }
    if ((m = path.match(/^\/platform\/tree\/couple-relationships\/([^/]+)$/))) {
      const c = couples.find((x) => x.id === m![1]);
      if (!c) return empty(state.deletedRelationships.has(m[1]) ? 410 : 404);
      if (method === "DELETE") {
        // probe (:121): "DELETE of a couple … answered 204; both then read 410".
        couples.splice(couples.indexOf(c), 1);
        state.deletedRelationships.add(c.id);
        return empty(204);
      }
      // probe-user-tree-rel.ts `coupleChange`: a fact sent by its id under another
      // stored type answered 204 and kept its id, date and reason. probe (:140-141): a
      // second Marriage with no id was added beside the first; a refused type, 400.
      // Not measured: what an add answers; modelled as 204 with no body. Not measured
      // for a couple's fact: whether an update that sends no reason erases it; the
      // reason is kept here.
      const facts: any[] = body.relationships?.[0]?.facts ?? [];
      if (facts.some((f) => !COUPLE_TYPES.has(String(f.type)))) return refuse(400, "Failed to read request");
      for (const f of facts) {
        const list = (c.facts ??= []);
        const at = typeof f.id === "string" ? list.findIndex((x) => x.id === f.id) : -1;
        if (at >= 0) {
          const next = coupleFact(f, f.id);
          list[at] = next.reason || !list[at].reason ? next : { ...next, reason: list[at].reason };
        } else list.push(coupleFact(f, nextId("cf")));
      }
      return empty(204);
    }
    if ((m = path.match(/^\/platform\/tree\/couple-relationships\/([^/]+)\/conclusions\/([^/]+)$/)) && method === "DELETE") {
      // probe (`relationshipRemovals`, :392-397): a couple's fact deleted by id, 204.
      const c = couples.find((x) => x.id === m![1]);
      if (!c || !(c.facts ?? []).some((f) => f.id === m![2])) return empty(404);
      c.facts = c.facts!.filter((f) => f.id !== m![2]);
      return empty(204);
    }
    if ((m = path.match(/^\/platform\/tree\/couple-relationships\/([^/]+)\/notes(?:\/([^/]+))?$/))) {
      if (!couples.some((x) => x.id === m![1])) return empty(404);
      const list = (state.notes[m[1]] ??= []);
      if (method === "DELETE") {
        // probe (`relationshipRemovals`): a couple note deleted, 204.
        if (!list.some((n) => n.id === m![2])) return empty(404);
        state.notes[m[1]] = list.filter((n) => n.id !== m![2]);
        return empty(204);
      }
      const n = body.relationships?.[0]?.notes?.[0] ?? {};
      if (!n.subject) return refuse(400, "subject is required");
      // probe-user-tree-rel.ts `noteNoText`: a note with no `text` field answered 400
      // ("/note/value/text: null found, string expected"); `text: ""` answered 201 and
      // read back with no `text`.
      if (typeof n.text !== "string") return refuse(400, "validate: Schema validation failure. errors=[/note/value/text: null found, string expected]");
      if (m[2]) {
        // probe-user-tree-rel.ts `coupleChange`: POST .../notes/{id} with new text
        // answered 204; the note kept its id and took the text.
        const i = list.findIndex((x) => x.id === m![2]);
        if (i < 0) return empty(404);
        list[i] = { id: m[2], subject: n.subject, text: n.text };
        return empty(204);
      }
      // probe (`couplenotes`): 201, the note id in X-Entity-Id.
      const id = nextId("cnote");
      list.push({ id, subject: n.subject, text: n.text });
      return empty(201, { "x-entity-id": id });
    }
    if ((m = path.match(/^\/platform\/tree\/couple-relationships\/([^/]+)\/source-references(?:\/([^/]+))?$/))) {
      const c = couples.find((x) => x.id === m![1]);
      if (!c) return empty(404);
      if (method === "DELETE") {
        // probe (`relationshipRemovals`): a couple's reference deleted, 204; (`deleteTwice`) 404 after.
        if (!(c.sources ?? []).some((r) => r.id === m![2])) return empty(404);
        c.sources = c.sources!.filter((r) => r.id !== m![2]);
        return empty(204);
      }
      // probe (:90-91, :97-98): a source attached to a couple, tagged to its Marriage by
      // id. probe-user-tree-rel.ts `personRead`: the attach answered 201 with the
      // reference id in X-Entity-Id. A tag naming no fact of the couple is refused here
      // by extension of the person's (not measured on a couple).
      const sent = body.relationships?.[0]?.sources?.[0] ?? {};
      const tags: FakeTag[] = (sent.tags ?? []).map((t: FakeTag) => ({ ...t }));
      for (const t of tags) {
        if (t.resource !== undefined) return refuse(400, "Failed to read request");
        if (!(c.facts ?? []).some((f) => f.id === t.conclusionId)) return refuse(400, "invalid affectedConclusionIds");
      }
      return putRef((c.sources ??= []), sent, tags);
    }
    if ((m = path.match(/^\/platform\/tree\/child-and-parents-relationships\/([^/]+)$/))) {
      const c = caprs.find((x) => x.id === m![1]);
      if (!c) return empty(state.deletedRelationships.has(m[1]) ? 410 : 404);
      if (method === "DELETE") {
        // probe (:121-122): "DELETE of a child-and-parents record answered 204, then 410".
        caprs.splice(caprs.indexOf(c), 1);
        state.deletedRelationships.add(c.id);
        return empty(204);
      }
      const r = body.childAndParentsRelationships?.[0] ?? {};
      let added: { slot: string; id: string } | undefined;
      let addedCount = 0;
      for (const slot of ["parent1", "parent2"] as const) {
        // probe (:122): "A POST with parent2 null or empty answered 204 and changed
        // nothing"; (`parentSlots`, :364-368) a person named in an empty slot fills it,
        // and one named where another is replaces them in place; (`slotMarker`,
        // :369-374) in place, the new parent keeps the slot's markers and tagged sources.
        const who = r[slot]?.resource ? String(r[slot].resource).replace(/^#/, "").split("/").pop() : undefined;
        if (who) c[slot] = who;
        for (const mk of r[`${slot}Facts`] ?? []) {
          const list = (c[`${slot}Facts`] ??= []);
          const type = String(mk.type).replace(GX, "");
          if (typeof mk.id === "string") {
            // probe (`subtype`, :353-356): a marker sent again by its id changes in place, 204.
            const had = list.find((x) => x.id === mk.id);
            if (!had) return empty(404);
            had.type = type;
          } else {
            // probe (`subtype`, :356-357): one with no id is ADDED beside the one there.
            const id = nextId("mk");
            list.push({ id, type });
            added = { slot, id };
            addedCount++;
          }
        }
      }
      // probe-user-tree-rel.ts `coupleChange`: one marker sent with no id, alone or in
      // the POST that fills its slot, answered 201 with Location
      // .../parentN/conclusions/{marker id}. probe-user-tree-save.ts `parentRetag`
      // (:375-378): a marker sent with no id to each parent answered 204.
      if (added && addedCount === 1) {
        return empty(201, { location: `${API}/platform/tree/child-and-parents-relationships/${c.id}/${added.slot}/conclusions/${added.id}` });
      }
      return empty(204);
    }
    if ((m = path.match(/^\/platform\/tree\/child-and-parents-relationships\/([^/]+)\/(parent1|parent2)$/)) && method === "DELETE") {
      const c = caprs.find((x) => x.id === m![1]);
      if (!c) return empty(404);
      const slot = m[2] as "parent1" | "parent2";
      // probe (:119-121): "On a record with one parent it answered 400"; (`slotMarker`,
      // :369-372) the removal takes the parent's marker and leaves the references
      // tagged to it with a tag that names nothing.
      if (!c[slot] || !c[slot === "parent1" ? "parent2" : "parent1"]) return refuse(400, "a child-and-parents relationship must have a parent");
      delete c[slot];
      delete c[`${slot}Facts`];
      return empty(204);
    }
    if ((m = path.match(/^\/platform\/tree\/child-and-parents-relationships\/([^/]+)\/source-references(?:\/([^/]+))?$/))) {
      const c = caprs.find((x) => x.id === m![1]);
      if (!c) return empty(404);
      if (method === "DELETE") {
        // probe (`relationshipRemovals`): a record's reference deleted, 204.
        if (!(c.sources ?? []).some((r) => r.id === m![2])) return empty(404);
        c.sources = c.sources!.filter((r) => r.id !== m![2]);
        return empty(204);
      }
      // probe (`parentTag`, :358-363): a tag {conclusionId: <a marker's id>} is stored;
      // one naming a person id answered 400 "invalid affectedConclusionIds", one by type
      // 400 "Failed to read request". (`parentRetag`, :375-383) a reference sent again
      // by its id with a new tag list answered 204 and kept its id, the list replaced.
      // probe-user-tree-rel.ts `personRead`: a new attach answered 201, its id in X-Entity-Id.
      const sent = body.childAndParentsRelationships?.[0]?.sources?.[0] ?? {};
      const tags: FakeTag[] = (sent.tags ?? []).map((t: FakeTag) => ({ ...t }));
      const live = new Set([...(c.parent1Facts ?? []), ...(c.parent2Facts ?? [])].map((x) => x.id));
      for (const t of tags) {
        if (t.resource !== undefined) return refuse(400, "Failed to read request");
        if (!live.has(t.conclusionId!)) return refuse(400, "invalid affectedConclusionIds");
      }
      return putRef((c.sources ??= []), sent, tags);
    }
    throw new Error(`fake FamilySearch: unexpected ${method} ${u.href}`);
  }

  async function handle(url: string, method: string, body: string | undefined): Promise<Response> {
    const u = new URL(url);
    if (url === SESSION_TREE_URL) {
      if (method === "GET") return json({ treeId: state.current });
      const to = JSON.parse(body ?? "{}").treeId as string;
      state.current = opts.selectInstead && opts.selectInstead.when === to ? opts.selectInstead.selects : to;
      return empty(204);
    }
    if (url === ATTACHMENTS_URL) {
      // probe (issue #3408, session-tree.ts): this endpoint answers from the current tree.
      return json({ attachedSourcesMap: opts.attachments?.[state.current] ?? {} });
    }
    if (method !== "GET") return write(u, method, body);
    const path = u.pathname;
    if (/\/memories|\/portrait/.test(path)) throw new Error(`fake FamilySearch: memories were read (${url})`);
    if (path === "/platform/groups") {
      // probe (2026-12-09): 204 with no group; else {groups: [{description, id, name, treeIds}]}.
      return state.groups.length === 0 ? empty(204) : json({ groups: state.groups.map((g) => ({ description: g.name, ...g })) });
    }
    let m = path.match(/^\/platform\/groups\/([^/]+)$/);
    if (m) {
      const g = state.groups.find((x) => x.id === m![1]);
      if (!g) return empty(404);
      // probe (2026-12-09): GET /platform/groups/{id} added `members: []`.
      return json({ groups: [{ description: g.name, ...g, members: [] }] });
    }
    m = path.match(/^\/platform\/trees\/([^/]+)$/);
    if (m) {
      const t = state.trees.get(m[1]);
      return t ? json({ trees: [{ ...t }] }) : empty(deletedTrees.has(m[1]) ? 410 : 404);
    }
    m = path.match(/^\/platform\/trees\/([^/]+)\/persons$/);
    if (m) {
      // probe: "GET /platform/trees/{id}/persons needs Accept: application/json … and
      // returns ids only". Paging with a next link is documented (100 a page).
      const ids = [...[...state.persons.values()].filter((p) => p.tree === m![1]).map((p) => p.id), ...(opts.listAlso ?? [])];
      if (ids.length === 0) return empty(204);
      const size = opts.listPageSize ?? 100;
      const start = Number(u.searchParams.get("start") ?? 0);
      const page = ids.slice(start, start + size);
      const more = start + size < ids.length;
      return json({
        entries: page.map((id) => ({ id })),
        ...(more ? { links: { next: { href: `${API}${path}?start=${start + size}` } } } : {}),
      });
    }
    m = path.match(/^\/platform\/trees\/([^/]+)\/changes$/);
    if (m) {
      // probe (2026-12-09): entries oldest first with `updated` and
      // `content.gedcomx.persons` ids `<pid>.resulting` / `.removed`; `timestamp`
      // starts the list at that moment, inclusive; a `next` link while more remain.
      const since = Number(u.searchParams.get("timestamp") ?? 0);
      const all = (opts.changes?.[m[1]] ?? []).filter((c) => c.updated >= since).sort((a, b) => a.updated - b.updated);
      const size = opts.changesPageSize ?? 35;
      const start = Number(u.searchParams.get("cursor") ?? 0);
      const page = all.slice(start, start + size);
      const qs = new URLSearchParams(u.searchParams);
      qs.set("cursor", String(start + size));
      return json({
        entries: page.map((c) => {
          const suffix = c.removed ? "removed" : "resulting";
          const ref = (id: string | undefined) => (id ? { resource: `https://familysearch.org/ark:/61903/4:1:${id}`, resourceId: id } : undefined);
          const gedcomx = c.couple
            ? { relationships: [{ id: `RELX-001.${suffix}`, person1: ref(c.couple[0]), person2: ref(c.couple[1]) }] }
            : c.parents
              ? { "child-and-parents-relationships": [{ id: `CAPX-001.${suffix}`, child: ref(c.parents.child), parent1: ref(c.parents.parent1), parent2: ref(c.parents.parent2) }] }
              : { persons: [{ id: `${c.person}.${suffix}` }] };
          return { updated: c.updated, title: "Changed", content: { gedcomx } };
        }),
        ...(start + size < all.length ? { links: { next: { href: `${API}${path}?${qs}` } } } : {}),
      });
    }
    if (path === "/platform/tree/ancestry") return ancestryRead(u);
    if (path === "/platform/tree/descendancy") return descendancyRead(u);
    if (path === "/platform/tree/persons" && u.searchParams.has("pids")) {
      return bulkRead((u.searchParams.get("pids") ?? "").split(",").filter(Boolean));
    }
    m = path.match(/^\/platform\/tree\/persons\/([^/]+)\/merges\/([^/]+)$/);
    if (m) return mergeAnalysis(m[1], m[2]);
    m = path.match(/^\/platform\/tree\/persons\/([^/]+)\/notes$/);
    if (m) {
      // probe: "A person read carries no notes; they come from .../persons/{pid}/notes".
      const notes = state.notes[m[1]] ?? [];
      return notes.length === 0 ? empty(204) : json({ persons: [{ id: m[1], notes }] });
    }
    m = path.match(/^\/platform\/tree\/couple-relationships\/([^/]+)\/notes$/);
    if (m) {
      // probe-user-tree-checks.ts: a couple's notes read back as `relationships[0].notes`
      // ("couple notes took the GEDCOM X type").
      // probe-user-tree-rel.ts `noteNoText`: a note saved with `text: ""` reads back with no `text`.
      const notes = (state.notes[m[1]] ?? []).map((n) => (n.text === "" ? { id: n.id, subject: n.subject } : n));
      return notes.length === 0 ? empty(204) : json({ relationships: [{ id: m[1], notes }] });
    }
    m = path.match(/^\/platform\/tree\/couple-relationships\/([^/]+)$/);
    if (m) {
      // probe-user-tree-rel.ts `personRead`: the couple with its facts (ids, reasons)
      // and its references with their tags.
      const c = couples.find((x) => x.id === m![1]);
      return c ? json({ relationships: [fsCouple(c, true)] }) : empty(state.deletedRelationships.has(m[1]) ? 410 : 404);
    }
    m = path.match(/^\/platform\/tree\/child-and-parents-relationships\/([^/]+)$/);
    if (m) {
      // probe (:358-361) and probe-user-tree-rel.ts `personRead`: the record with both
      // parents' markers and its tagged references.
      const c = caprs.find((x) => x.id === m![1]);
      return c ? json({ childAndParentsRelationships: [fsCapr(c)] }) : empty(state.deletedRelationships.has(m[1]) ? 410 : 404);
    }
    m = path.match(/^\/platform\/tree\/persons\/([^/]+)$/);
    if (m) return readById(m[1], u.searchParams.get("sourceDescriptions") === "true", u.searchParams.get("relatives") === "true");
    m = path.match(/^\/platform\/sources\/descriptions\/([^/]+)$/);
    if (m) return descriptions.has(m[1]) ? json({ sourceDescriptions: [fsDescription(m[1])] }) : empty(404);
    throw new Error(`fake FamilySearch: unexpected GET ${url}`);
  }

  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init.method ?? "GET").toUpperCase();
    const raw = typeof init.body === "string" ? init.body : undefined;
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const req: FakeRequest = { method, url, current: state.current, headers, ...(raw ? { body: JSON.parse(raw) } : {}) };
    state.requests.push(req);
    await opts.onRequest?.(req);
    const next = () => handle(url, method, raw);
    const res = await (opts.intercept ? opts.intercept(req, next) : next());
    // fetch follows a 301 unless the caller asked for `redirect: "manual"`, as readPerson does.
    const location = res.headers.get("location");
    if (res.status === 301 && init.redirect !== "manual" && location) return fetch(location, { ...init, method: "GET" });
    return res;
  };

  return {
    fetch,
    state,
    /** Every request whose URL contains `part`. */
    sent: (part: string) => state.requests.filter((r) => r.url.includes(part)),
    posts: () => state.requests.filter((r) => r.method !== "GET"),
    /** Writes to FamilySearch's tree API: every non-GET but the session's tree selection. */
    writes: () => state.requests.filter((r) => r.method !== "GET" && r.url !== SESSION_TREE_URL),
  };
}

export type FakeFamilySearch = ReturnType<typeof createFakeFamilySearch>;
