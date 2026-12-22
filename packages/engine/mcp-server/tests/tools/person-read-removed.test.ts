import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LOCAL, localPrincipal } from "../../src/auth/principal.js";
import type { AppConfig } from "../../src/types/auth.js";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return { ...actual, resolveStandardPlace: vi.fn().mockResolvedValue(null) };
});

import { personReadTool } from "../../src/tools/person-read.js";
import { removalsFrom, type ChangeLog } from "../../src/utils/tree-changes.js";
import { getValidToken } from "../../src/auth/refresh.js";
import type { FSTreeResponse, PersonReadResult } from "../../src/types/person-read.js";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

beforeEach(() => {
  mockFetch.mockReset();
  vi.mocked(getValidToken).mockReset();
  vi.mocked(getValidToken).mockResolvedValue("test-token");
});

afterEach(() => {
  vi.restoreAllMocks();
});

const SUBJECT = "SUBJ-001";
const DAD = "DAD-001";
const MUM = "MUM-001";
const KID = "KID-001";
const SRC = "SRCD-001";
const SRC_ANC = "SRCD-002";

const DELETE = "http://familysearch.org/v1/Delete";
const CAPR = "http://familysearch.org/v1/ChildAndParentsRelationship";
const JUNE_2025 = Date.UTC(2025, 5, 27, 12);

const ref = (id: string) => ({ resource: `https://familysearch.org/ark:/61903/4:1:${id}`, resourceId: id });

/** A change-log page shaped as FamilySearch sends it (probed 2026-12-22). */
function changeLog(): ChangeLog {
  return {
    entries: [
      {
        title: "Biological Parent Removed",
        updated: JUNE_2025,
        changeInfo: [{
          objectModifier: CAPR,
          objectType: "http://gedcomx.org/BiologicalParent",
          operation: DELETE,
          reason: "No source to prove relationship",
          removed: { resourceId: "rel-1.removed" },
        }],
        content: { gedcomx: { "child-and-parents-relationships": [
          { id: "rel-1.removed", child: ref(SUBJECT), parent1: ref(DAD), parent2: ref(MUM) },
        ] } },
      },
      {
        title: "Child and Parents Relationship Removed",
        updated: JUNE_2025,
        changeInfo: [{ objectModifier: CAPR, objectType: CAPR, operation: DELETE, removed: { resourceId: "rel-2.removed" } }],
        content: { gedcomx: { "child-and-parents-relationships": [
          { id: "rel-2.removed", child: ref(SUBJECT), parent1: ref(DAD) },
        ] } },
      },
      {
        title: "Person Source Reference Removed",
        updated: JUNE_2025,
        changeInfo: [{ objectModifier: "http://gedcomx.org/Person", objectType: "http://gedcomx.org/SourceReference", operation: DELETE }],
        content: { gedcomx: { persons: [{ sources: [{ descriptionId: SRC }] }] } },
      },
      {
        title: "Biological Parent Added",
        updated: JUNE_2025,
        changeInfo: [{ objectModifier: CAPR, objectType: "http://gedcomx.org/BiologicalParent", operation: "http://familysearch.org/v1/Create" }],
        content: { gedcomx: { "child-and-parents-relationships": [{ child: ref(SUBJECT), parent2: ref(KID) }] } },
      },
    ],
  };
}

describe("removalsFrom", () => {
  it("names a detached parent the tree no longer shows, with the date and the reason", () => {
    const out = removalsFrom(changeLog(), SUBJECT, new Set([SUBJECT, DAD]));
    expect(out[0]).toEqual({
      date: "2025-06-27",
      change: "Biological Parent Removed",
      reason: "No source to prove relationship",
      personIds: [MUM],
    });
  });

  it("skips a removed relationship whose people are all still with the subject", () => {
    const out = removalsFrom(changeLog(), SUBJECT, new Set([SUBJECT, DAD]));
    expect(out.map((r) => r.change)).not.toContain("Child and Parents Relationship Removed");
  });

  it("skips a link removed for a merge, by FamilySearch's merge text or a maker's 'duplicate'", () => {
    const merged = (reason: string): ChangeLog => ({
      entries: [{
        title: "Child and Parents Relationship Removed",
        updated: JUNE_2025,
        changeInfo: [{ objectModifier: CAPR, objectType: CAPR, operation: DELETE, reason, removed: { resourceId: "rel-9.removed" } }],
        content: { gedcomx: { "child-and-parents-relationships": [{ id: "rel-9.removed", child: ref(KID), parent1: ref(SUBJECT) }] } },
      }],
    });
    const current = new Set([SUBJECT]);
    expect(removalsFrom(merged("This record contains little information: KID-001. There is enough evidence to believe it is the same person as KID-002."), SUBJECT, current)).toEqual([]);
    expect(removalsFrom(merged("duplicate"), SUBJECT, current)).toEqual([]);
    expect(removalsFrom(merged("Not his child"), SUBJECT, current).map((r) => r.personIds)).toEqual([[KID]]);
  });

  it("keeps a removal whose reason denies a duplicate", () => {
    const log = (reason: string): ChangeLog => ({
      entries: [{
        title: "Biological Parent Removed",
        updated: JUNE_2025,
        changeInfo: [{ objectModifier: CAPR, objectType: "http://gedcomx.org/BiologicalParent", operation: DELETE, reason, removed: { resourceId: "rel-8.removed" } }],
        content: { gedcomx: { "child-and-parents-relationships": [{ id: "rel-8.removed", child: ref(SUBJECT), parent2: ref(MUM) }] } },
      }],
    });
    const current = new Set([SUBJECT]);
    expect(removalsFrom(log("Not a duplicate - a different Nancy, no source to prove relationship"), SUBJECT, current)).toHaveLength(1);
    expect(removalsFrom(log("Not the same person as the census entry"), SUBJECT, current)).toHaveLength(1);
    expect(removalsFrom(log("duplicate, but not her mother"), SUBJECT, current)).toHaveLength(1);
    expect(removalsFrom(log("Duplicate. Not her mother, no source"), SUBJECT, current)).toHaveLength(1);
    expect(removalsFrom(log("Duplicate; this isn't his father"), SUBJECT, current)).toHaveLength(1);
  });

  it("names a child or a spouse taken off the subject by role", () => {
    const COUPLE = "http://gedcomx.org/Couple";
    const log: ChangeLog = {
      entries: [
        {
          title: "Child Removed",
          updated: JUNE_2025,
          changeInfo: [{ objectModifier: CAPR, objectType: "http://gedcomx.org/Child", operation: DELETE, removed: { resourceId: "rel-c.removed" } }],
          content: { gedcomx: { "child-and-parents-relationships": [{ id: "rel-c.removed", child: ref(KID), parent1: ref(SUBJECT) }] } },
        },
        {
          title: "Spouse Removed",
          updated: JUNE_2025,
          changeInfo: [{ objectModifier: COUPLE, objectType: "http://familysearch.org/v1/Spouse2", operation: DELETE, removed: { resourceId: "rel-s.removed" } }],
          content: { gedcomx: { relationships: [{ id: "rel-s.removed", person1: ref(SUBJECT), person2: ref(MUM) }] } },
        },
      ],
    };
    expect(removalsFrom(log, SUBJECT, new Set([SUBJECT])).map((r) => r.personIds)).toEqual([[KID], [MUM]]);
  });

  it("lists no relative for a fact or a source deleted from a relationship, and lists that source", () => {
    const COUPLE = "http://gedcomx.org/Couple";
    const log: ChangeLog = {
      entries: [
        {
          title: "Marriage Removed",
          updated: JUNE_2025,
          changeInfo: [{ objectModifier: COUPLE, objectType: "http://gedcomx.org/Marriage", operation: DELETE, removed: { resourceId: "c-1.removed" } }],
          content: { gedcomx: { relationships: [{ id: "c-1.removed", person1: ref(SUBJECT), person2: ref("WIFE-OLD") }] } },
        },
        {
          title: "Couple Relationship Source Reference Removed",
          updated: JUNE_2025,
          changeInfo: [{ objectModifier: COUPLE, objectType: "http://gedcomx.org/SourceReference", operation: DELETE }],
          content: { gedcomx: { relationships: [{ id: "c-2.removed", person1: ref(SUBJECT), person2: ref("WIFE-OLD"), sources: [{ descriptionId: "SRCD-077" }] }] } },
        },
      ],
    };
    expect(removalsFrom(log, SUBJECT, new Set([SUBJECT]))).toEqual([
      { date: "2025-06-27", change: "Couple Relationship Source Reference Removed", descriptionId: "SRCD-077" },
    ]);
  });

  it("lists a removed source once, and not when it is attached again", () => {
    const removed = (id: string) => ({
      title: "Person Source Reference Removed",
      updated: JUNE_2025,
      changeInfo: [{ objectModifier: "http://gedcomx.org/Person", objectType: "http://gedcomx.org/SourceReference", operation: DELETE }],
      content: { gedcomx: { persons: [{ sources: [{ descriptionId: id }] }] } },
    });
    const log: ChangeLog = { entries: [removed(SRC), removed(SRC), removed("SRCD-BACK")] };
    expect(removalsFrom(log, SUBJECT, new Set([SUBJECT]), new Set(["SRCD-BACK"])).map((r) => r.descriptionId)).toEqual([SRC]);
  });

  it("gives a removed source's description id, and ignores what was added", () => {
    const out = removalsFrom(changeLog(), SUBJECT, new Set([SUBJECT, DAD]));
    expect(out).toHaveLength(2);
    expect(out[1]).toEqual({ date: "2025-06-27", change: "Person Source Reference Removed", descriptionId: SRC });
  });

  it("returns nothing, and does not throw, for a malformed page", () => {
    expect(removalsFrom({} as ChangeLog, SUBJECT, new Set())).toEqual([]);
    expect(removalsFrom({ entries: [null, { changeInfo: [null] }] } as unknown as ChangeLog, SUBJECT, new Set())).toEqual([]);
  });
});

// ─── Through the tool ─────────────────────────────────────────────────────

const fsPerson = (id: string, living = false) => ({
  id,
  living,
  gender: { type: "http://gedcomx.org/Male" },
  names: [{ nameForms: [{ fullText: `Name ${id}` }] }],
  facts: [],
});

const subjectBody = (living = false): FSTreeResponse => ({
  persons: [fsPerson(SUBJECT, living), fsPerson(DAD)],
  relationships: [],
  childAndParentsRelationships: [{ parent1: { resourceId: DAD }, child: { resourceId: SUBJECT } }],
});

const ok = (body: unknown) =>
  Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)), headers: new Headers() });

/** The log with an Ancestry-linked source removed before the FamilySearch one. */
function changeLogWithAncestry(): ChangeLog {
  const log = changeLog();
  log.entries!.splice(2, 0, {
    title: "Person Source Reference Removed",
    updated: JUNE_2025,
    changeInfo: [{ objectModifier: "http://gedcomx.org/Person", objectType: "http://gedcomx.org/SourceReference", operation: DELETE }],
    content: { gedcomx: { persons: [{ sources: [{ descriptionId: SRC_ANC }] }] } },
  });
  return log;
}

function route(opts: { living?: boolean; changes?: () => Promise<unknown> } = {}): void {
  mockFetch.mockImplementation((url: string) => {
    const u = String(url);
    if (u.includes(`/tree/persons/${SUBJECT}/changes`)) return opts.changes ? opts.changes() : ok(changeLogWithAncestry());
    if (u.includes(`/sources/descriptions/${SRC_ANC}`)) {
      return ok({ sourceDescriptions: [{ id: SRC_ANC, titles: [{ value: "1860 United States Federal Census" }], about: "https://search.ancestry.com/collections/7667/records/1" }] });
    }
    if (u.includes(`/sources/descriptions/${SRC}`)) {
      return ok({ sourceDescriptions: [{ id: SRC, titles: [{ value: "United States Census, 1850" }], about: "https://familysearch.org/ark:/61903/1:1:ABCD-123" }] });
    }
    if (/\/tree\/persons\/[^/?]+(\?|$)/.test(u)) {
      if (u.includes(`/${SUBJECT}`)) return ok(subjectBody(opts.living));
      if (u.includes(`/${DAD}`)) return ok({ persons: [fsPerson(DAD)], relationships: [], childAndParentsRelationships: [] });
    }
    return ok({});
  });
}

const changeReads = (): string[] =>
  mockFetch.mock.calls.map((c) => String(c[0])).filter((u) => u.includes("/changes"));

describe("person_read removedFromTree", () => {
  it("returns the detached parent, then the FamilySearch-record source, then the rest", async () => {
    route();
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.persons[0].id).toBe(SUBJECT);
    expect(out.removedFromTree).toEqual([
      { date: "2025-06-27", change: "Biological Parent Removed", reason: "No source to prove relationship", personIds: [MUM] },
      {
        date: "2025-06-27",
        change: "Person Source Reference Removed",
        source: { title: "United States Census, 1850", url: "https://familysearch.org/ark:/61903/1:1:ABCD-123" },
      },
      {
        date: "2025-06-27",
        change: "Person Source Reference Removed",
        source: { title: "1860 United States Federal Census", url: "https://search.ancestry.com/collections/7667/records/1" },
      },
    ]);
  });

  it("keeps a FamilySearch record source removed long ago behind 45 newer other-site ones", async () => {
    const other = Array.from({ length: 45 }, (_, i) => `ANC-${i}`);
    const entry = (id: string) => ({
      title: "Person Source Reference Removed",
      updated: JUNE_2025,
      changeInfo: [{ objectModifier: "http://gedcomx.org/Person", objectType: "http://gedcomx.org/SourceReference", operation: DELETE }],
      content: { gedcomx: { persons: [{ sources: [{ descriptionId: id }] }] } },
    });
    mockFetch.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes(`/tree/persons/${SUBJECT}/changes`)) return ok({ entries: [...other.map(entry), entry(SRC)] });
      const m = u.match(/\/sources\/descriptions\/([^/?]+)/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        const about = id === SRC ? "https://familysearch.org/ark:/61903/1:1:ABCD-123" : `https://search.ancestry.com/collections/1/records/${id}`;
        return ok({ sourceDescriptions: [{ id, titles: [{ value: `Title ${id}` }], about }] });
      }
      if (/\/tree\/persons\/[^/?]+(\?|$)/.test(u)) {
        if (u.includes(`/${SUBJECT}`)) return ok(subjectBody());
        if (u.includes(`/${DAD}`)) return ok({ persons: [fsPerson(DAD)], relationships: [], childAndParentsRelationships: [] });
      }
      return ok({});
    });
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.removedFromTree?.[0].source?.url).toBe("https://familysearch.org/ark:/61903/1:1:ABCD-123");
    expect(out.removedFromTree).toHaveLength(20);
  });

  it("follows the log's next link to an older page, on the API's host only", async () => {
    const API = "https://api.familysearch.org/platform/tree/persons";
    const page2 = `${API}/${SUBJECT}/changes?flag=fsh&from=older`;
    const elsewhere = "https://evil.example.com/platform/tree/persons/x/changes";
    const older = changeLog();
    older.entries = older.entries!.slice(0, 1);
    route({
      changes: () => Promise.reject(new Error("unused")),
    });
    const routed = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation((url: string) => {
      const u = String(url);
      if (u === page2) return ok({ ...older, links: { next: { href: elsewhere } } });
      if (u.includes(`/tree/persons/${SUBJECT}/changes`)) return ok({ entries: [], links: { next: { href: page2 } } });
      return routed(url);
    });
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.removedFromTree?.map((r) => r.personIds)).toEqual([[MUM]]);
    expect(changeReads()).toHaveLength(2);
    expect(mockFetch.mock.calls.some((c) => String(c[0]).startsWith("https://evil."))).toBe(false);
  });

  it("does not read the same page twice when next points back", async () => {
    route();
    const routed = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes(`/tree/persons/${SUBJECT}/changes`)) return ok({ ...changeLogWithAncestry(), links: { next: { href: u } } });
      return routed(url);
    });
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(changeReads()).toHaveLength(1);
    expect(out.removedFromTree).toHaveLength(3);
  });

  it("titles a removed source that answers under another description id", async () => {
    route();
    const routed = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation((url: string) =>
      String(url).includes(`/sources/descriptions/${SRC_ANC}`)
        ? ok({ sourceDescriptions: [{ id: "SRCD-NEW", titles: [{ value: "1860 United States Federal Census" }], about: "https://search.ancestry.com/collections/7667/records/1" }] })
        : routed(url),
    );
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.removedFromTree?.map((r) => r.source?.title).filter(Boolean)).toEqual([
      "United States Census, 1850",
      "1860 United States Federal Census",
    ]);
  });

  it("keeps the read and returns no field when the change log fails", async () => {
    route({ changes: () => Promise.resolve({ ok: false, status: 403, json: () => Promise.reject(new Error("no body")), headers: new Headers() }) });
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.persons[0].id).toBe(SUBJECT);
    expect(out.removedFromTree).toBeUndefined();
  });

  it("keeps the read when the change log throws", async () => {
    route({ changes: () => Promise.reject(new TypeError("network down")) });
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.persons[0].id).toBe(SUBJECT);
    expect(out.removedFromTree).toBeUndefined();
  });

  it("reads no change log for a living subject", async () => {
    route({ living: true });
    await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(changeReads()).toHaveLength(0);
  });

  it("reads no change log past a starting-tree fixture", async () => {
    const tree: PersonReadResult = {
      persons: [{ id: SUBJECT, gender: "Male", names: [{ given: "Name", surname: SUBJECT }] }],
      relationships: [],
      sources: [],
    };
    const out = await personReadTool({ personId: SUBJECT }, localPrincipal({ treeFixture: tree } as AppConfig));
    expect(out.removedFromTree).toBeUndefined();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
