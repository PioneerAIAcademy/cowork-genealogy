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
  value?: string;
}

export interface FakeName {
  id: string;
  given: string;
  surname: string;
  preferred?: boolean;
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
}

export interface FakeCouple {
  id: string;
  person1: string;
  person2: string;
  facts?: FakeFact[];
  sources?: FakeSourceRef[];
}

export interface FakeCapr {
  id: string;
  child: string;
  parent1?: string;
  parent2?: string;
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
}

export interface FakeOptions {
  groups?: Array<{ id: string; name: string; treeIds?: string[] }>;
  persons?: FakePerson[];
  couples?: FakeCouple[];
  caprs?: FakeCapr[];
  descriptions?: Array<{ id: string; title: string; citation?: string; about?: string }>;
  notes?: Record<string, Array<{ id: string; subject: string; text: string }>>;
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
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function empty(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers });
}

export function createFakeFamilySearch(opts: FakeOptions = {}) {
  const state = {
    current: FAMILY_TREE,
    requests: [] as FakeRequest[],
    persons: new Map((opts.persons ?? []).map((p) => [p.id, p])),
  };
  const couples = opts.couples ?? [];
  const caprs = opts.caprs ?? [];
  const descriptions = new Map((opts.descriptions ?? []).map((d) => [d.id, d]));

  const fsName = (n: FakeName) => ({
    id: n.id,
    type: `${GX}BirthName`,
    ...(n.preferred ? { preferred: true } : {}),
    nameForms: [
      {
        fullText: `${n.given} ${n.surname}`.trim(),
        parts: [
          { type: `${GX}Given`, value: n.given },
          { type: `${GX}Surname`, value: n.surname },
        ],
      },
    ],
  });
  const fsFact = (f: FakeFact) => ({
    id: f.id,
    // probe: a custom fact's type is `data:,<label>`.
    type: f.type.startsWith("data:") ? f.type : `${GX}${f.type}`,
    ...(f.date ? { date: { original: f.date } } : {}),
    ...(f.place ? { place: { original: f.place } } : {}),
    ...(f.value ? { value: f.value } : {}),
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
    ...(p.familyTreeId ? { "tree-person-references": [{ id: `tpr-${p.id}`, treePerson: { resourceId: p.familyTreeId } }] } : {}),
    // probe (2026-12-09): the bulk read's `personInfo` names the person's tree.
    personInfo: [{ treeId: p.tree }],
    display: { name: `${p.names[0]?.given ?? ""} ${p.names[0]?.surname ?? ""}`.trim(), gender: p.gender },
  });
  const fsCouple = (c: FakeCouple, withSources: boolean) => ({
    id: c.id,
    type: `${GX}Couple`,
    person1: { resource: `#${c.person1}`, resourceId: c.person1 },
    person2: { resource: `#${c.person2}`, resourceId: c.person2 },
    facts: (c.facts ?? []).map(fsFact),
    ...(withSources && c.sources ? { sources: c.sources.map((r) => fsRef(r, true)) } : {}),
  });
  const ref = (id: string) => ({ resource: `#${id}`, resourceId: id });
  const fsCapr = (c: FakeCapr) => ({
    id: c.id,
    child: ref(c.child),
    ...(c.parent1 ? { parent1: ref(c.parent1) } : {}),
    ...(c.parent2 ? { parent2: ref(c.parent2) } : {}),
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
   *  "With GLOBAL selected, all of these worked on user-tree people: a read by id"). */
  function readById(pid: string, withDescriptions: boolean): Response {
    const p = state.persons.get(pid);
    if (!p) return empty(404);
    const myCouples = couples.filter((c) => c.person1 === pid || c.person2 === pid);
    const myCaprs = caprs.filter((c) => c.child === pid || c.parent1 === pid || c.parent2 === pid);
    const relIds = new Set<string>();
    for (const c of myCouples) [c.person1, c.person2].forEach((x) => relIds.add(x));
    for (const c of myCaprs) [c.child, c.parent1, c.parent2].forEach((x) => x && relIds.add(x));
    relIds.delete(pid);
    const relatives = [...relIds].map((id) => state.persons.get(id)).filter((x): x is FakePerson => !!x);
    const descIds = new Set<string>();
    for (const r of p.sources ?? []) descIds.add(r.descriptionId);
    for (const c of myCouples) for (const r of c.sources ?? []) descIds.add(r.descriptionId);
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
    if (method !== "GET") throw new Error(`fake FamilySearch: unexpected ${method} ${url}`);
    const path = u.pathname;
    if (/\/memories|\/portrait/.test(path)) throw new Error(`fake FamilySearch: memories were read (${url})`);
    if (path === "/platform/groups") {
      // probe (2026-12-09): 204 with no group; else {groups: [{description, id, name, treeIds}]}.
      const groups = opts.groups ?? [];
      return groups.length === 0 ? empty(204) : json({ groups: groups.map((g) => ({ description: g.name, ...g })) });
    }
    let m = path.match(/^\/platform\/trees\/([^/]+)\/persons$/);
    if (m) {
      // probe: "GET /platform/trees/{id}/persons needs Accept: application/json … and
      // returns ids only". Paging with a next link is documented (100 a page).
      const ids = [...state.persons.values()].filter((p) => p.tree === m![1]).map((p) => p.id);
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
    if (path === "/platform/tree/persons" && u.searchParams.has("pids")) {
      return bulkRead((u.searchParams.get("pids") ?? "").split(",").filter(Boolean));
    }
    m = path.match(/^\/platform\/tree\/persons\/([^/]+)\/notes$/);
    if (m) {
      // probe: "A person read carries no notes; they come from .../persons/{pid}/notes".
      const notes = opts.notes?.[m[1]] ?? [];
      return notes.length === 0 ? empty(204) : json({ persons: [{ id: m[1], notes }] });
    }
    m = path.match(/^\/platform\/tree\/couple-relationships\/([^/]+)\/notes$/);
    if (m) {
      // probe-user-tree-checks.ts: a couple's notes read back as `relationships[0].notes`
      // ("couple notes took the GEDCOM X type").
      const notes = opts.notes?.[m[1]] ?? [];
      return notes.length === 0 ? empty(204) : json({ relationships: [{ id: m[1], notes }] });
    }
    m = path.match(/^\/platform\/tree\/persons\/([^/]+)$/);
    if (m) return readById(m[1], u.searchParams.get("sourceDescriptions") === "true");
    m = path.match(/^\/platform\/sources\/descriptions\/([^/]+)$/);
    if (m) return descriptions.has(m[1]) ? json({ sourceDescriptions: [fsDescription(m[1])] }) : empty(404);
    throw new Error(`fake FamilySearch: unexpected GET ${url}`);
  }

  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init.method ?? "GET").toUpperCase();
    const req = { method, url, current: state.current };
    state.requests.push(req);
    await opts.onRequest?.(req);
    return handle(url, method, typeof init.body === "string" ? init.body : undefined);
  };

  return {
    fetch,
    state,
    /** Every request whose URL contains `part`. */
    sent: (part: string) => state.requests.filter((r) => r.url.includes(part)),
    posts: () => state.requests.filter((r) => r.method !== "GET"),
  };
}

export type FakeFamilySearch = ReturnType<typeof createFakeFamilySearch>;
