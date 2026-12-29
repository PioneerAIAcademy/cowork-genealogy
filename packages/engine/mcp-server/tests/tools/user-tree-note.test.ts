import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

import { getValidToken } from "../../src/auth/refresh.js";
import { LOCAL } from "../../src/auth/principal.js";
import { userTreeNoteTool } from "../../src/tools/user-tree-note.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import type { ResearchNoteFields, UserTreeNoteResult } from "../../src/types/user-tree.js";
import { noteText, parseNote, readNotes } from "../../src/utils/research-note.js";
import { OWN_TREE_EXPECTED } from "../../src/utils/note-reminder.js";
import { LOCK_WAIT_MESSAGE, withSessionLock } from "../../src/utils/session-tree.js";
import {
  FAMILY_TREE,
  createFakeFamilySearch,
  type FakeFamilySearch,
  type FakeNote,
  type FakeOptions,
  type FakePerson,
  type FakeRequest,
} from "../helpers/fake-user-tree-fs.js";

const TREE = "9NMM-TREE";
const GROUP = { id: "9MMN-GRP", name: "AI Research", treeIds: [TREE] };
const GX_MEDIA = "application/x-gedcomx-v1+json";

const john = (): FakePerson => ({
  id: "PSAV-JOHN",
  tree: TREE,
  gender: "Male",
  names: [{ id: "n-pref", given: "John", surname: "Doe", preferred: true }],
  facts: [{ id: "f-birth", type: "Birth", date: "3 Feb 1801" }],
});
const familyTreePerson = (): FakePerson => ({
  id: "KWZZ-999",
  tree: FAMILY_TREE,
  gender: "Male",
  names: [{ id: "x-name", given: "Real", surname: "Person", preferred: true }],
});
const otherTreePerson = (): FakePerson => ({
  id: "POTH-111",
  tree: "9OTH-TREE",
  gender: "Female",
  names: [{ id: "o-name", given: "Other", surname: "Tree", preferred: true }],
});

/** A research note in the layout, as user_tree_note writes one. */
const RESEARCH: ResearchNoteFields = {
  conclusion: "Probably Omega Doe's son: the will names a son John.",
  candidates: ["Omega Doe, b. abt 1770, Boston", "Psi Doe, b. abt 1772, Salem"],
  searches: ["Boston births 1795-1805, John Doe: nothing"],
  next_steps: ["Search Suffolk probate for Omega Doe"],
};
const researchNote = (): FakeNote => ({ id: "note-r", subject: "Who were John's parents?", text: noteText(RESEARCH) });
/** A note the researcher wrote on the website. */
const ownNote = (): FakeNote => ({ id: "note-w", subject: "From Aunt May", text: "She says John came from Salem." });

let fake: FakeFamilySearch;
function install(opts: FakeOptions): FakeFamilySearch {
  fake = createFakeFamilySearch(opts);
  vi.stubGlobal("fetch", vi.fn(fake.fetch));
  return fake;
}
const base = (extra: FakeOptions = {}): FakeOptions => ({
  groups: [GROUP],
  persons: [john(), familyTreePerson(), otherTreePerson()],
  notes: { "PSAV-JOHN": [researchNote(), ownNote()] },
  ...extra,
});

const note = (input: unknown): Promise<UserTreeNoteResult> => userTreeNoteTool(input as never, LOCAL);
const pathOf = (r: FakeRequest) => new URL(r.url).pathname;
const stored = (id: string) => fake.state.notes["PSAV-JOHN"]?.find((n) => n.id === id);
const notesRead = () => fake.state.requests.filter((r) => r.method === "GET" && pathOf(r) === "/platform/tree/persons/PSAV-JOHN/notes");

beforeEach(() => {
  vi.mocked(getValidToken).mockReset();
  vi.mocked(getValidToken).mockResolvedValue("test-token");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ─── The layout ───────────────────────────────────────────────────────────

describe("research note round trip", () => {
  it("writes every field under its header, in order, with one blank line between and none after", () => {
    const fields: ResearchNoteFields = {
      conclusion: "Probably Omega's son.",
      conflicts: ["1850 census gives age 48, the baptism 1801: settled for the baptism"],
      candidates: ["Omega Doe"],
      ruled_out: ["Sigma Doe: died 1790"],
      searches: ["Boston births 1795-1805: nothing"],
      next_steps: ["Suffolk probate"],
    };
    expect(noteText(fields)).toBe(
      "Conclusion:\nProbably Omega's son.\n\nConflicts:\n- 1850 census gives age 48, the baptism 1801: settled for the baptism\n\n" +
        "Candidates:\n- Omega Doe\n\nRuled out:\n- Sigma Doe: died 1790\n\nSearches:\n- Boston births 1795-1805: nothing\n\n" +
        "Next steps:\n- Suffolk probate",
    );
  });

  it.each([
    ["every field", { conclusion: "C.", conflicts: ["a"], candidates: ["b", "c"], ruled_out: ["d"], searches: ["e"], next_steps: ["f"] }],
    ["only a conclusion", { conclusion: "Not yet known." }],
    ["only searches", { searches: ["Boston births: nothing", "Salem births: nothing"] }],
    ["a conclusion of several lines, one blank", { conclusion: "First line.\nSecond line.\n\nA new paragraph.", next_steps: ["x"] }],
  ] as Array<[string, ResearchNoteFields]>)("%s reads back as the same fields", async (_label, fields) => {
    expect(parseNote(noteText(fields))).toEqual(fields);
    install(base({ notes: { "PSAV-JOHN": [{ id: "note-1", subject: "Q", text: noteText(fields) }] } }));
    expect(await readNotes(LOCAL, "PSAV-JOHN", Date.now() + 10_000)).toEqual([{ id: "note-1", title: "Q", ...fields }]);
  });

  it("reads a text with Windows line breaks and trailing spaces after a header", () => {
    expect(parseNote("Conclusion:  \r\nYes.\r\n\r\nSearches:\r\n- one\r\n- two  ")).toEqual({ conclusion: "Yes.", searches: ["one", "two"] });
  });
});

describe("a note not in the layout reads as text", () => {
  it.each([
    ["headers out of order", "Searches:\n- a\n\nConclusion:\nx"],
    ["a header twice", "Searches:\n- a\n\nSearches:\n- b"],
    ["a list line without `- `", "Searches:\nBoston births: nothing"],
    ["prose before the first header", "Notes from Aunt May\n\nConclusion:\nx"],
    ["plain prose", "Two candidate fathers; Sigma ruled out."],
    ["no text", ""],
  ])("%s", async (_label, text) => {
    expect(parseNote(text)).toBeNull();
    install(base({ notes: { "PSAV-JOHN": [{ id: "note-1", subject: "Q", text }] } }));
    expect(await readNotes(LOCAL, "PSAV-JOHN", Date.now() + 10_000)).toEqual([{ id: "note-1", title: "Q", text }]);
  });
});

// ─── Opening and changing ─────────────────────────────────────────────────

describe("opening a note", () => {
  it("a new note reads the person's notes once, is sent once in the GEDCOM X type, and answers its id, title and characters", async () => {
    install(base());
    const out = await note({
      personId: "PSAV-JOHN",
      title: "Where did John die?",
      conclusion: "Not yet known.",
      add: { searches: ["Boston deaths 1860-1880, John Doe: nothing"], next_steps: ["Search Salem deaths"] },
    });
    const text = "Conclusion:\nNot yet known.\n\nSearches:\n- Boston deaths 1860-1880, John Doe: nothing\n\nNext steps:\n- Search Salem deaths";
    const writes = fake.writes();
    expect(writes.map((w) => `${w.method} ${pathOf(w)}`)).toEqual(["POST /platform/tree/persons/PSAV-JOHN/notes"]);
    expect(writes[0].headers["content-type"]).toBe(GX_MEDIA);
    expect(writes[0].body).toEqual({ persons: [{ notes: [{ subject: "Where did John die?", text }] }] });
    const made = fake.state.notes["PSAV-JOHN"].at(-1)!;
    expect(made).toEqual({ id: made.id, subject: "Where did John die?", text });
    expect(out).toEqual({ id: made.id, title: "Where did John die?", characters: [...text].length });
    expect(notesRead()).toHaveLength(1);
    // Rule 1: the person was read before the write.
    const reqs = fake.state.requests;
    const personRead = reqs.findIndex((r) => r.method === "GET" && pathOf(r) === "/platform/tree/persons/PSAV-JOHN");
    expect(personRead).toBeGreaterThanOrEqual(0);
    expect(personRead).toBeLessThan(reqs.indexOf(writes[0]));
  });

  it("a new note with only items needs no conclusion", async () => {
    install(base());
    const out = await note({ personId: "PSAV-JOHN", title: "Q", add: { candidates: ["Omega Doe"] } });
    expect(stored(out.id!)?.text).toBe("Candidates:\n- Omega Doe");
  });
});

describe("changing a note", () => {
  it("a note change that adds one item and removes another writes the rest of the note as read", async () => {
    install(base());
    const out = await note({
      personId: "PSAV-JOHN",
      id: "note-r",
      add: { searches: ["Suffolk probate, Omega Doe: will of 1830 names a son John"] },
      remove: { next_steps: ["Search Suffolk probate for Omega Doe"] },
    });
    const text = noteText({
      conclusion: RESEARCH.conclusion,
      candidates: RESEARCH.candidates,
      searches: [...RESEARCH.searches!, "Suffolk probate, Omega Doe: will of 1830 names a son John"],
    });
    const writes = fake.writes();
    expect(writes.map((w) => `${w.method} ${pathOf(w)}`)).toEqual(["POST /platform/tree/persons/PSAV-JOHN/notes/note-r"]);
    expect(writes[0].headers["content-type"]).toBe(GX_MEDIA);
    expect(writes[0].body).toEqual({ persons: [{ notes: [{ id: "note-r", subject: "Who were John's parents?", text }] }] });
    expect(stored("note-r")).toEqual({ id: "note-r", subject: "Who were John's parents?", text });
    expect(stored("note-w")).toEqual(ownNote());
    expect(notesRead()).toHaveLength(1);
    expect(out).toEqual({ id: "note-r", title: "Who were John's parents?", characters: [...text].length });
  });

  it("rules out a candidate: off candidates, onto ruled_out", async () => {
    install(base());
    await note({
      personId: "PSAV-JOHN",
      id: "note-r",
      remove: { candidates: ["Psi Doe, b. abt 1772, Salem"] },
      add: { ruled_out: ["Psi Doe: in Salem all of 1800-1802, by the tax lists"] },
    });
    const [read] = (await readNotes(LOCAL, "PSAV-JOHN", Date.now() + 10_000)).filter((n) => n.id === "note-r");
    expect(read.candidates).toEqual(["Omega Doe, b. abt 1770, Boston"]);
    expect(read.ruled_out).toEqual(["Psi Doe: in Salem all of 1800-1802, by the tax lists"]);
  });

  it("a conclusion replaces the one there, \"\" takes it off, and a title renames the note", async () => {
    install(base());
    await note({ personId: "PSAV-JOHN", id: "note-r", conclusion: "Omega Doe's son: proved by the will." });
    expect(parseNote(stored("note-r")!.text)?.conclusion).toBe("Omega Doe's son: proved by the will.");
    await note({ personId: "PSAV-JOHN", id: "note-r", conclusion: "", title: "John Doe's parents" });
    expect(stored("note-r")!.subject).toBe("John Doe's parents");
    expect(parseNote(stored("note-r")!.text)).toEqual({ candidates: RESEARCH.candidates, searches: RESEARCH.searches, next_steps: RESEARCH.next_steps });
  });

  it("a remove item takes off one item with that exact text", async () => {
    install(base({ notes: { "PSAV-JOHN": [{ id: "note-1", subject: "Q", text: noteText({ searches: ["same", "same", "other"] }) }] } }));
    await note({ personId: "PSAV-JOHN", id: "note-1", remove: { searches: ["same"] } });
    expect(parseNote(stored("note-1")!.text)).toEqual({ searches: ["same", "other"] });
  });
});

// ─── What Claude sends inside `add` ───────────────────────────────────────

describe("`conclusion` and `remove` sent inside `add`", () => {
  const writesTo = () => fake.writes().map((w) => `${w.method} ${pathOf(w)}`);

  it("`remove` inside `add` takes the item off, as the call's `remove`", async () => {
    install(base());
    await note({ personId: "PSAV-JOHN", id: "note-r", add: { searches: ["z"], remove: { next_steps: RESEARCH.next_steps } } });
    expect(writesTo()).toEqual(["POST /platform/tree/persons/PSAV-JOHN/notes/note-r"]);
    expect(parseNote(stored("note-r")!.text)).toEqual({
      conclusion: RESEARCH.conclusion,
      candidates: RESEARCH.candidates,
      searches: [...RESEARCH.searches!, "z"],
    });
  });

  it("`conclusion` inside `add` replaces the conclusion, and `\"\"` there takes it off", async () => {
    install(base());
    await note({ personId: "PSAV-JOHN", id: "note-r", add: { conclusion: "Omega Doe's son.", searches: ["z"] } });
    expect(parseNote(stored("note-r")!.text)?.conclusion).toBe("Omega Doe's son.");
    await note({ personId: "PSAV-JOHN", id: "note-r", add: { conclusion: "" } });
    expect(parseNote(stored("note-r")!.text)).toEqual({
      candidates: RESEARCH.candidates,
      searches: [...RESEARCH.searches!, "z"],
      next_steps: RESEARCH.next_steps,
    });
    expect(writesTo()).toEqual(["POST /platform/tree/persons/PSAV-JOHN/notes/note-r", "POST /platform/tree/persons/PSAV-JOHN/notes/note-r"]);
  });

  it.each([
    ["an empty `remove` inside `add`", { add: { searches: ["z"], remove: {} }, remove: { next_steps: RESEARCH.next_steps } }, { conclusion: RESEARCH.conclusion }],
    ["a null `remove` inside `add`", { add: { searches: ["z"], remove: null }, remove: { next_steps: RESEARCH.next_steps } }, { conclusion: RESEARCH.conclusion }],
    ["a null `conclusion` inside `add`", { add: { searches: ["z"], conclusion: null }, remove: { next_steps: RESEARCH.next_steps }, conclusion: "New." }, { conclusion: "New." }],
  ])("%s is not sent, so it does not clash with the top-level key", async (_label, rest, expected) => {
    install(base());
    await note({ personId: "PSAV-JOHN", id: "note-r", ...rest });
    expect(writesTo()).toEqual(["POST /platform/tree/persons/PSAV-JOHN/notes/note-r"]);
    expect(parseNote(stored("note-r")!.text)).toEqual({
      ...expected,
      candidates: RESEARCH.candidates,
      searches: [...RESEARCH.searches!, "z"],
    });
  });
});

// ─── A call with no `id` ──────────────────────────────────────────────────

describe("a call with no `id`", () => {
  const writesTo = () => fake.writes().map((w) => `${w.method} ${pathOf(w)}`);
  const secondResearch = (subject: string): FakeNote => ({ id: "note-r2", subject, text: noteText({ conclusion: "Not yet known." }) });

  it("goes to the research note with the same title, case and spaces aside, and changes it under its id", async () => {
    install(base());
    const out = await note({ personId: "PSAV-JOHN", title: "  who were JOHN'S parents? ", add: { searches: ["z"] } });
    expect(writesTo()).toEqual(["POST /platform/tree/persons/PSAV-JOHN/notes/note-r"]);
    expect(fake.state.notes["PSAV-JOHN"]).toHaveLength(2);
    const text = noteText({ ...RESEARCH, searches: [...RESEARCH.searches!, "z"] });
    expect(stored("note-r")).toEqual({ id: "note-r", subject: "Who were John's parents?", text });
    expect(stored("note-w")).toEqual(ownNote());
    expect(out).toEqual({ id: "note-r", title: "Who were John's parents?", characters: [...text].length });
  });

  it("by a title that differs only in case, changing nothing else, is refused as leaving the note as it was", async () => {
    install(base());
    const err = await note({ personId: "PSAV-JOHN", title: "  WHO WERE JOHN'S PARENTS? ", conclusion: RESEARCH.conclusion }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toMatch(/leaves note note-r as it was/);
    expect(notesRead()).toHaveLength(1);
    expect(fake.writes()).toEqual([]);
  });

  it("with no title, changes the person's only research note, leaving the researcher's own alone", async () => {
    install(base());
    const out = await note({ personId: "PSAV-JOHN", add: { searches: ["z"] } });
    expect(writesTo()).toEqual(["POST /platform/tree/persons/PSAV-JOHN/notes/note-r"]);
    expect(out.id).toBe("note-r");
    expect(stored("note-w")).toEqual(ownNote());
  });

  it.each([
    ["with no title, and two research notes", { add: { searches: ["z"] } }, "Where did John die?"],
    ["by a title two research notes share", { title: "Who were John's parents?", add: { searches: ["z"] } }, "who were john's parents?"],
  ])("%s, is refused, listing each note's id and title", async (_label, rest, secondTitle) => {
    install(base({ notes: { "PSAV-JOHN": [researchNote(), secondResearch(secondTitle), ownNote()] } }));
    const err = await note({ personId: "PSAV-JOHN", ...rest }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toContain(`note-r ("Who were John's parents?")`);
    expect(err.message).toContain(`note-r2 ("${secondTitle}")`);
    expect(err.message).not.toContain("note-w");
    expect(err.message).toMatch(/Nothing was sent\.$/);
    expect(fake.writes()).toEqual([]);
  });

  it("with no title and no research note on the person, is refused: a new note needs a title", async () => {
    install(base({ notes: { "PSAV-JOHN": [ownNote()] } }));
    const err = await note({ personId: "PSAV-JOHN", conclusion: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toMatch(/a new note needs a `title`.*Nothing was sent\.$/s);
    expect(fake.writes()).toEqual([]);
  });

  it("with `remove` and a title no note has, is refused: a new note has nothing to take off", async () => {
    install(base());
    const err = await note({ personId: "PSAV-JOHN", title: "Q", conclusion: "x", remove: { searches: ["a"] } }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toMatch(/`remove` on a new note.*Nothing was sent\.$/s);
    expect(fake.writes()).toEqual([]);
  });

  it("by a title only the researcher's own note has, opens a new note", async () => {
    install(base());
    const out = await note({ personId: "PSAV-JOHN", title: "From Aunt May", conclusion: "x" });
    expect(writesTo()).toEqual(["POST /platform/tree/persons/PSAV-JOHN/notes"]);
    expect(fake.state.notes["PSAV-JOHN"]).toHaveLength(3);
    expect(stored("note-w")).toEqual(ownNote());
    expect(out.id).not.toBe("note-w");
  });

  it("warns with the old conclusion when it replaces a different one, and a call with an id does not", async () => {
    install(base());
    const out = await note({ personId: "PSAV-JOHN", title: "Who were John's parents?", conclusion: "Not yet known." });
    expect(out.warnings).toEqual([
      `this call had no id, so it changed the note already on this person, note-r. Its conclusion was: "${RESEARCH.conclusion}".`,
    ]);
    install(base());
    const byId = await note({ personId: "PSAV-JOHN", id: "note-r", conclusion: "Not yet known." });
    expect(byId).not.toHaveProperty("warnings");
    install(base({ notes: { "PSAV-JOHN": [{ id: "note-1", subject: "Q", text: noteText({ searches: ["a"] }) }] } }));
    const noneBefore = await note({ personId: "PSAV-JOHN", title: "Q", conclusion: "x" });
    expect(noneBefore.id).toBe("note-1");
    expect(noneBefore).not.toHaveProperty("warnings");
  });

  it("a lost answer on a call that went to a note by its title is sent once more", async () => {
    let lost = false;
    install(
      base({
        intercept: async (r, next) => {
          if (!lost && r.method === "POST" && pathOf(r).endsWith("/notes/note-r")) {
            lost = true;
            await next();
            throw new TypeError("fetch failed");
          }
          return next();
        },
      }),
    );
    const out = await note({ personId: "PSAV-JOHN", title: "Who were John's parents?", add: { searches: ["z"] } });
    expect(writesTo()).toEqual(["POST /platform/tree/persons/PSAV-JOHN/notes/note-r", "POST /platform/tree/persons/PSAV-JOHN/notes/note-r"]);
    expect(out).toMatchObject({ id: "note-r", characters: expect.any(Number) });
    expect(fake.state.notes["PSAV-JOHN"]).toHaveLength(2);
  });

  it("over 10,000 characters, a call that went to a note by its title is told to condense, as a change is", async () => {
    install(base());
    const items = Array.from({ length: 101 }, (_, i) => `${"x".repeat(95)} ${i}`);
    const err = await note({ personId: "PSAV-JOHN", title: "Who were John's parents?", add: { searches: items } }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toMatch(/condense old searches into one line/);
    expect(fake.writes()).toEqual([]);
  });
});

// ─── Refusals ─────────────────────────────────────────────────────────────

describe("research note refusals", () => {
  it("a note the researcher wrote on the website is not changed, and an item in `remove` that is not on the note sends nothing and names it", async () => {
    install(base());
    const own = await note({ personId: "PSAV-JOHN", id: "note-w", add: { searches: ["x"] } }).catch((e) => e);
    expect(own).toBeInstanceOf(RoutineAnswer);
    expect(own.message).toMatch(/note-w \("From Aunt May"\) is the researcher's own.*Open a new note.*Nothing was sent\.$/s);
    const missing = await note({
      personId: "PSAV-JOHN",
      id: "note-r",
      add: { searches: ["y"] },
      remove: { searches: ["Boston births: nothing"], candidates: ["Omega Doe, b. abt 1770, Boston", "Zeta Doe"] },
    }).catch((e) => e);
    expect(missing).toBeInstanceOf(RoutineAnswer);
    expect(missing.message).toMatch(/not on note note-r: candidates: "Zeta Doe"; searches: "Boston births: nothing"\./);
    expect(fake.writes()).toEqual([]);
    expect(stored("note-w")).toEqual(ownNote());
    expect(stored("note-r")).toEqual(researchNote());
  });

  it("a note naming a Family Tree person id sends nothing and names `user_tree_find`", async () => {
    install(base());
    const err = await note({ personId: "KWZZ-999", title: "Q", conclusion: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toMatch(/^user_tree_note: KWZZ-999 is a Family Tree person's id.*user_tree_find with `familyTreeId`.*Nothing was sent\.$/s);
    expect(fake.writes()).toEqual([]);
  });

  it("a person of another tree, or of none, is refused with no offer to send someone new", async () => {
    install(base());
    for (const pid of ["POTH-111", "PZZZ-000"]) {
      const err = await note({ personId: pid, title: "Q", conclusion: "x" }).catch((e) => e);
      expect(err).toBeInstanceOf(RoutineAnswer);
      expect(err.message).toBe(
        `user_tree_note: ${pid} is not in the researcher's AI Research tree: only people saved there are changed or ` +
          "removed. user_tree_find lists the people saved there. Nothing was sent.",
      );
    }
    expect(fake.writes()).toEqual([]);
  });

  it("with no AI Research tree, a note is refused and no tree is made", async () => {
    install({ persons: [john()] });
    const err = await note({ personId: "PSAV-JOHN", title: "Q", conclusion: "x" }).catch((e) => e);
    expect(err.message).toBe(
      "user_tree_note: PSAV-JOHN: the researcher has no AI Research tree yet, so no saved person has that id. " +
        "A Family Tree person is brought in with user_tree_copy. Nothing was sent.",
    );
    expect(fake.writes()).toEqual([]);
  });

  it.each([
    ["a key the tool does not take, named", { personId: "PSAV-JOHN", title: "Q", text: "x" }, /`text`: this tool does not take it/],
    ["a list a note does not have, named", { personId: "PSAV-JOHN", title: "Q", add: { sources: ["x"] } }, /`add\.sources`: a note has no list `sources`/],
    ["no personId", { title: "Q", conclusion: "x" }, /`personId` is required/],
    ["delete with anything but id", { personId: "PSAV-JOHN", id: "note-r", delete: true, title: "Q" }, /`delete` takes the note's `id` and nothing else.*`title`/],
    ["delete without id", { personId: "PSAV-JOHN", delete: true }, /`delete` needs the note's `id`/],
    ["a new note with nothing but a title", { personId: "PSAV-JOHN", title: "Q" }, /needs a `conclusion` or an item in `add`/],
    ["a new note with a blank conclusion and no items", { personId: "PSAV-JOHN", title: "Q", conclusion: "  ", add: {} }, /needs a `conclusion` or an item in `add`/],
    ["an empty title on a change", { personId: "PSAV-JOHN", id: "note-r", title: " " }, /`title` must not be empty/],
    ["an empty title with no id", { personId: "PSAV-JOHN", title: "   ", add: { searches: ["Salem deaths: nothing"] } }, /`title` must not be empty/],
    ["an empty item", { personId: "PSAV-JOHN", id: "note-r", add: { searches: ["ok", "  "] } }, /`add\.searches\[1\]` is empty/],
    ["an item holding a line break", { personId: "PSAV-JOHN", id: "note-r", add: { searches: ["one\ntwo"] } }, /`add\.searches\[0\]` holds a line break/],
    ["an item that is not text", { personId: "PSAV-JOHN", id: "note-r", add: { searches: [3] } }, /`add\.searches\[0\]` must be text/],
    ["a conclusion line that is a header", { personId: "PSAV-JOHN", id: "note-r", conclusion: "Probably.\nSearches:" }, /`conclusion` has a line "Searches:"/],
    ["a header indented on a new note's first line", { personId: "PSAV-JOHN", title: "Q", conclusion: "  Next steps:\nnone yet", add: { searches: ["a"] } }, /`conclusion` has a line "Next steps:"/],
    ["a header indented with a tab", { personId: "PSAV-JOHN", id: "note-r", conclusion: "\tSearches:\nstill open" }, /`conclusion` has a line "Searches:"/],
    ["a header after a lone carriage return", { personId: "PSAV-JOHN", id: "note-r", conclusion: "Probably.\rCandidates:\rnone" }, /`conclusion` has a line "Candidates:"/],
    ["a header after a Unicode line separator", { personId: "PSAV-JOHN", id: "note-r", conclusion: "Probably.\u2028Searches:" }, /`conclusion` has a line "Searches:"/],
    ["a header behind a byte-order mark", { personId: "PSAV-JOHN", id: "note-r", conclusion: "\uFEFFSearches:\nx" }, /`conclusion` has a line "Searches:"/],
    ["an item holding a Unicode line separator", { personId: "PSAV-JOHN", id: "note-r", add: { searches: ["one\u2029two"] } }, /`add\.searches\[0\]` holds a line break/],
    ["a change with nothing to change", { personId: "PSAV-JOHN", id: "note-r" }, /nothing to change/],
    ["a conclusion sent at the top level and inside add", { personId: "PSAV-JOHN", id: "note-r", conclusion: "a", add: { conclusion: "b" } }, /`conclusion` is sent both at the top level and inside `add`/],
    ["a remove sent at the top level and inside add", { personId: "PSAV-JOHN", id: "note-r", remove: { searches: ["a"] }, add: { remove: { searches: ["b"] } } }, /`remove` is sent both at the top level and inside `add`/],
    ["a remove inside add that is a list", { personId: "PSAV-JOHN", id: "note-r", add: { remove: ["a"] } }, /`add\.remove` must be an object of lists/],
    ["a remove inside add holding something but a list", { personId: "PSAV-JOHN", id: "note-r", add: { remove: { searches: "a" } } }, /`add\.remove\.searches` must be a list of one-line items/],
    ["a conclusion inside add that is not text", { personId: "PSAV-JOHN", id: "note-r", add: { conclusion: 3 } }, /`add\.conclusion` must be text/],
    ["a header in a conclusion inside add", { personId: "PSAV-JOHN", id: "note-r", add: { conclusion: "x\nSearches:" } }, /`conclusion` has a line "Searches:"/],
    ["a conclusion inside remove", { personId: "PSAV-JOHN", id: "note-r", remove: { conclusion: "x" } }, /`remove\.conclusion`: a note has no list/],
  ])("%s is refused before anything is read", async (_label, input, message) => {
    install(base());
    const err = await note(input).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toMatch(message);
    expect(err.message).toMatch(/Nothing was sent\.$/);
    expect(fake.state.requests).toEqual([]);
  });

  it.each([
    ["a change", { add: { searches: ["x"] } }],
    ["a delete", { delete: true }],
  ])("an id that is not among the person's notes is refused with nothing sent (%s)", async (_label, rest) => {
    install(base());
    const err = await note({ personId: "PSAV-JOHN", id: "note-zz", ...rest }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toMatch(/note-zz is not a note on PSAV-JOHN/);
    expect(fake.writes()).toEqual([]);
  });

  it.each([
    ["the same title", { title: "Who were John's parents?" }],
    ["the same conclusion", { conclusion: RESEARCH.conclusion }],
    ["the last item taken off and put back", { remove: { next_steps: RESEARCH.next_steps }, add: { next_steps: RESEARCH.next_steps } }],
  ])("a change that leaves the note as it was is refused (%s)", async (_label, rest) => {
    install(base());
    const err = await note({ personId: "PSAV-JOHN", id: "note-r", ...rest }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toMatch(/leaves note note-r as it was/);
    expect(fake.writes()).toEqual([]);
  });

  it("a change that would leave only the title is refused, pointing at delete", async () => {
    install(base({ notes: { "PSAV-JOHN": [{ id: "note-1", subject: "Q", text: noteText({ searches: ["a"] }) }] } }));
    const err = await note({ personId: "PSAV-JOHN", id: "note-1", remove: { searches: ["a"] } }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toMatch(/nothing but its title: send `delete: true`/);
    expect(fake.writes()).toEqual([]);
  });

  it("a note over 10,000 characters written out is refused with its length", async () => {
    install(base());
    const items = Array.from({ length: 101 }, (_, i) => `${"x".repeat(95)} ${i}`);
    const err = await note({ personId: "PSAV-JOHN", title: "Q", add: { searches: items } }).catch((e) => e);
    const length = [...noteText({ searches: items })].length;
    expect(length).toBeGreaterThan(10_000);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toContain(`would be ${length} characters written out, and a note holds 10000`);
    // A new note cannot take `remove`, so it is told to send less, not to condense.
    expect(err.message).toMatch(/send fewer or shorter items/);
    expect(err.message).not.toMatch(/remove/);
    const grow = await note({ personId: "PSAV-JOHN", id: "note-r", add: { searches: items } }).catch((e) => e);
    expect(grow).toBeInstanceOf(RoutineAnswer);
    expect(grow.message).toMatch(/condense old searches into one line/);
    expect(fake.writes()).toEqual([]);
  });
});

// ─── Deleting ─────────────────────────────────────────────────────────────

describe("deleting a note", () => {
  it.each([
    ["a research note", "note-r", "Who were John's parents?"],
    ["the researcher's own note", "note-w", "From Aunt May"],
  ])("deletes %s by id with a reason, and answers deleted", async (_label, id, title) => {
    install(base());
    const out = await note({ personId: "PSAV-JOHN", id, delete: true });
    const writes = fake.writes();
    expect(writes.map((w) => `${w.method} ${pathOf(w)}`)).toEqual([`DELETE /platform/tree/persons/PSAV-JOHN/notes/${id}`]);
    expect(writes[0].headers["x-reason"]).toBeTruthy();
    expect(stored(id)).toBeUndefined();
    expect(out).toEqual({ id, title, deleted: true });
  });
});

// ─── Writes that fail ─────────────────────────────────────────────────────

describe("a note write that fails", () => {
  const loseFirst = (match: (r: FakeRequest) => boolean): FakeOptions["intercept"] => {
    let lost = false;
    return async (r, next) => {
      if (!lost && match(r)) {
        lost = true;
        await next();
        throw new TypeError("fetch failed");
      }
      return next();
    };
  };

  it("a lost answer on a change is sent once more, and the answer is the note", async () => {
    install(base({ intercept: loseFirst((r) => r.method === "POST" && pathOf(r).endsWith("/notes/note-r")) }));
    const out = await note({ personId: "PSAV-JOHN", id: "note-r", add: { searches: ["z"] } });
    expect(fake.writes()).toHaveLength(2);
    expect(out).toMatchObject({ id: "note-r", characters: expect.any(Number) });
    expect(parseNote(stored("note-r")!.text)?.searches).toEqual([...RESEARCH.searches!, "z"]);
  });

  it("a lost answer on a new note is not sent again, and its reason says to read the notes with user_tree_read", async () => {
    install(base({ intercept: loseFirst((r) => r.method === "POST" && pathOf(r).endsWith("/notes")) }));
    const out = await note({ personId: "PSAV-JOHN", title: "Q", conclusion: "x" });
    expect(fake.writes()).toHaveLength(1);
    expect(out).toEqual({ title: "Q", unconfirmed: expect.stringMatching(/^sent once with no answer .*it may have been saved\. Read the person's notes with user_tree_read before opening this note again/) });
  });

  it("FamilySearch's refusal is returned with its reason, not thrown", async () => {
    install(
      base({
        intercept: async (r, next) =>
          r.method === "POST" ? new Response(null, { status: 400, headers: { warning: '400 FamilySearch "subject is too long"' } }) : next(),
      }),
    );
    const out = await note({ personId: "PSAV-JOHN", id: "note-r", add: { searches: ["z"] } });
    expect(out).toEqual({ id: "note-r", title: "Who were John's parents?", refused: "subject is too long" });
  });

  it("a saved write's Warning is passed on in warnings", async () => {
    install(
      base({
        intercept: async (r, next) => {
          const res = await next();
          if (r.method !== "POST") return res;
          const headers = new Headers(res.headers);
          headers.set("warning", '299 FamilySearch "text was trimmed"');
          return new Response(res.body, { status: res.status, headers });
        },
      }),
    );
    const out = await note({ personId: "PSAV-JOHN", id: "note-r", add: { searches: ["z"] } });
    expect(out.warnings).toEqual(['the note "Who were John\'s parents?": FamilySearch said "text was trimmed".']);
  });
});

// ─── The reminders and the server's instructions ──────────────────────────

describe("the search count, the reminders and the server's instructions", () => {
  // Each half loads the server afresh with the tool list mocked, never the real one, so
  // both halves test the gate whatever the real list holds; and with the search
  // reminder mocked on, so they do not depend on `SEARCH_REMINDER_ON` either. A tool's
  // name, `"user_tree_copy"` or `"user_tree_save"`, also leaves that tool off the list,
  // with user_tree_note on it. `"real"` mocks neither. The search tools answer from these
  // totals.
  const totals = { record: 5, fulltext: 7 };
  const ESTABLISHED =
    "every fact a record establishes about the person you are researching or their family, each with its source: an " +
    "event, a residence, a relationship, or a source on a fact the tree already holds. Do this when the answer to " +
    "the question is no or still open too. If you cannot tell whether the record is theirs, it goes in the note. " +
    "An unproven candidate, or someone you ruled out, goes only in the note: do not copy or save them, or " +
    "relatives who are only theirs, however clear their records are.";

  async function serverWith(on: boolean | "user_tree_copy" | "user_tree_save" | "real") {
    vi.resetModules();
    if (on !== "real") {
      vi.doMock("../../src/tool-schemas.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("../../src/tool-schemas.js")>();
        const { userTreeNoteSchema } = await import("../../src/tools/user-tree-note.js");
        const others = actual.allToolSchemas.filter(
          (s) => s.name !== "user_tree_note" && s.name !== on,
        );
        return { ...actual, allToolSchemas: on ? [...others, userTreeNoteSchema] : others };
      });
      vi.doMock("../../src/utils/note-reminder.js", async (importOriginal) => ({
        ...(await importOriginal<typeof import("../../src/utils/note-reminder.js")>()),
        SEARCH_REMINDER_ON: true,
      }));
    }
    vi.doMock("../../src/tools/record-search.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../src/tools/record-search.js")>()),
      // The server calls recordSearchAnswer, which picks the search or the survey.
      recordSearchAnswer: vi.fn(async () => ({ totalMatches: totals.record, returned: 0, offset: 0, hasMore: false, results: [] })),
    }));
    vi.doMock("../../src/tools/fulltext-search.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../src/tools/fulltext-search.js")>()),
      fulltextSearchTool: vi.fn(async () => ({ query: {}, totalResults: totals.fulltext, returned: 0, offset: 0, hasMore: false, results: [] })),
    }));
    const { callTool } = await import("../helpers/call-tool.js");
    const { connectedClient } = await import("../helpers/list-tools.js");
    const { userTreeNoteTool: noteAfterReset } = await import("../../src/tools/user-tree-note.js");
    const { NOTE_INSTRUCTIONS, FIND_REMINDER } = await import("../../src/utils/note-reminder.js");
    const refresh = await import("../../src/auth/refresh.js");
    vi.mocked(refresh.getValidToken).mockResolvedValue("test-token");
    const search = async (tool: "record_search" | "fulltext_search", found: boolean) => {
      if (tool === "record_search") totals.record = found ? 5 : 0;
      else totals.fulltext = found ? 7 : 0;
      const out = await callTool(tool, tool === "record_search" ? { surname: "Doe" } : { keywords: "John Doe" });
      expect(out.isError).toBe(false);
      return JSON.parse(out.text) as Record<string, unknown>;
    };
    const instructions = async () => {
      const client = await connectedClient("note-test");
      try {
        return client.getInstructions();
      } finally {
        await client.close();
      }
    };
    return {
      callTool,
      search,
      instructions,
      note: (input: unknown) => noteAfterReset(input as never, LOCAL),
      NOTE_INSTRUCTIONS,
      FIND_REMINDER,
    };
  }

  afterEach(() => {
    vi.doUnmock("../../src/tool-schemas.js");
    vi.doUnmock("../../src/utils/note-reminder.js");
    vi.doUnmock("../../src/tools/record-search.js");
    vi.doUnmock("../../src/tools/fulltext-search.js");
    vi.resetModules();
  });

  it("a search answer begins with `reminder` after three searches with no note write, and not after a note write; and neither it nor the server's instructions appear while `user_tree_note` is not on the tool list", async () => {
    install(base());
    const on = await serverWith(true);
    expect(await on.instructions()).toBe(on.NOTE_INSTRUCTIONS);
    expect(await on.search("record_search", true)).not.toHaveProperty("reminder");
    expect(await on.search("fulltext_search", true)).not.toHaveProperty("reminder");
    const third = await on.search("record_search", true);
    expect(Object.keys(third)[0]).toBe("reminder");
    expect(third.reminder).toBe(
      "3 searches not yet in a research note. Before you answer, without asking: copy the person you are researching " +
        "with user_tree_copy if they are not in the researcher's own tree yet, add these searches to their note with " +
        "user_tree_note, and save with user_tree_save " +
        ESTABLISHED +
        " " +
        OWN_TREE_EXPECTED,
    );
    expect(third.totalMatches).toBe(5);
    expect((await on.search("fulltext_search", false)).reminder).toBe(
      "4 searches not yet in a research note (1 found nothing). Before you answer, without asking: copy the person you " +
        "are researching with user_tree_copy if they are not in the researcher's own tree yet, add these searches to " +
        "their note with user_tree_note, and save with user_tree_save " +
        ESTABLISHED +
        " " +
        OWN_TREE_EXPECTED,
    );
    await on.note({ personId: "PSAV-JOHN", id: "note-r", add: { searches: ["Boston deaths: nothing"] } });
    expect(await on.search("record_search", true)).not.toHaveProperty("reminder");
    expect(await on.search("record_search", true)).not.toHaveProperty("reminder");
    // A search that finds nothing is owed a note at once.
    install(base());
    await on.note({ personId: "PSAV-JOHN", id: "note-r", add: { searches: ["Salem deaths: nothing"] } });
    expect((await on.search("record_search", false)).reminder).toBe(
      "1 search not yet in a research note (1 found nothing). Before you answer, without asking: copy the person you " +
        "are researching with user_tree_copy if they are not in the researcher's own tree yet, add this search to " +
        "their note with user_tree_note, and save with user_tree_save " +
        ESTABLISHED +
        " " +
        OWN_TREE_EXPECTED,
    );

    const off = await serverWith(false);
    expect(await off.instructions()).toBeUndefined();
    for (let i = 0; i < 4; i++) expect(await off.search("record_search", i % 2 === 0)).not.toHaveProperty("reminder");
  });

  it("the real server's search answer begins with `reminder` from the third search", async () => {
    install(base());
    const real = await serverWith("real");
    expect(await real.instructions()).toBe(real.NOTE_INSTRUCTIONS);
    expect(await real.search("record_search", true)).not.toHaveProperty("reminder");
    expect(await real.search("fulltext_search", true)).not.toHaveProperty("reminder");
    const third = await real.search("record_search", true);
    expect(Object.keys(third)[0]).toBe("reminder");
    expect(third.reminder).toBe(
      "3 searches not yet in a research note. Before you answer, without asking: copy the person you are researching " +
        "with user_tree_copy if they are not in the researcher's own tree yet, add these searches to their note with " +
        "user_tree_note, and save with user_tree_save " +
        ESTABLISHED +
        " " +
        OWN_TREE_EXPECTED,
    );
    await real.note({ personId: "PSAV-JOHN", id: "note-r", add: { searches: ["Boston deaths: nothing"] } });
    expect(await real.search("record_search", true)).not.toHaveProperty("reminder");
  });

  it.each(["user_tree_copy", "user_tree_save"] as const)(
    "a search's answer carries no reminder while %s is not on the tool list, though the instructions are sent",
    async (missing) => {
      install(base());
      const without = await serverWith(missing);
      expect(await without.instructions()).toBe(without.NOTE_INSTRUCTIONS);
      for (let i = 0; i < 4; i++) expect(await without.search("record_search", i % 2 === 0)).not.toHaveProperty("reminder");
    },
  );

  const CONCLUDED =
    "Before you answer: save with user_tree_save every fact your conclusion rests on, each with its source, on this " +
    "person and on their relatives. A no or an open question still leaves facts to save. What you could not tie to " +
    "them, any unproven candidate, and anyone you ruled out, stays only in this note.";
  const noteThrough = async (server: Awaited<ReturnType<typeof serverWith>>, input: Record<string, unknown>) => {
    const out = await server.callTool("user_tree_note", { personId: "PSAV-JOHN", ...input });
    expect(out.isError, out.text).toBe(false);
    return JSON.parse(out.text) as Record<string, unknown>;
  };

  it.each([
    ["a new note", { title: "Was Anna his daughter?", conclusion: "No: her baptism names another father." }],
    ["a change", { id: "note-r", conclusion: "Still open." }],
    ["a change that also adds items", { id: "note-r", conclusion: "Still open.", add: { searches: ["Salem: nothing"] } }],
    ["a conclusion inside `add`", { id: "note-r", add: { conclusion: "Still open.", searches: ["Salem: nothing"] } }],
    ["one inside `add` beside a null at the top level", { id: "note-r", conclusion: null, add: { conclusion: "Still open." } }],
  ])("user_tree_note's answer begins with `reminder` when the call sets a conclusion: %s", async (_what, input) => {
    install(base());
    const out = await noteThrough(await serverWith("real"), input);
    expect(Object.keys(out)[0]).toBe("reminder");
    expect(out.reminder).toBe(CONCLUDED);
    expect(out.id).toBeTruthy();
  });

  it.each([
    ["an empty conclusion, which takes it off", { id: "note-r", conclusion: "" }],
    ["a blank conclusion", { id: "note-r", conclusion: " \n " }],
    ["a null conclusion", { id: "note-r", conclusion: null, add: { searches: ["Salem: nothing"] } }],
    ["an empty conclusion inside `add`", { id: "note-r", add: { conclusion: "", searches: ["Salem: nothing"] } }],
    ["a null conclusion inside `add`", { id: "note-r", add: { conclusion: null, searches: ["Salem: nothing"] } }],
    ["a delete", { id: "note-r", delete: true }],
    ["an add alone", { id: "note-r", add: { searches: ["Salem: nothing"] } }],
  ])("user_tree_note's answer carries no reminder for %s", async (_what, input) => {
    install(base());
    const out = await noteThrough(await serverWith("real"), input);
    expect(out.id).toBe("note-r");
    expect(out).not.toHaveProperty("reminder");
  });

  it("user_tree_note's answer carries no reminder while user_tree_save is not on the tool list, and does while only user_tree_copy is not", async () => {
    install(base());
    expect(await noteThrough(await serverWith("user_tree_save"), { id: "note-r", conclusion: "No." })).not.toHaveProperty("reminder");
    install(base());
    expect((await noteThrough(await serverWith("user_tree_copy"), { id: "note-r", conclusion: "No." })).reminder).toBe(CONCLUDED);
  });

  it.each([
    ["refused", async () => new Response(null, { status: 400, headers: { warning: '400 FamilySearch "no"' } })],
    ["unconfirmed", async () => Promise.reject(new TypeError("fetch failed"))],
  ])("user_tree_note's answer carries the conclusion's reminder when the note was %s", async (outcome, fail) => {
    install(base({ intercept: async (r, next) => (r.method === "POST" && pathOf(r).endsWith("/notes") ? fail() : next()) }));
    const out = await noteThrough(await serverWith("real"), { title: "Q", conclusion: "No." });
    expect(out).toHaveProperty(outcome);
    expect(out.reminder).toBe(CONCLUDED);
  });

  it("each researcher has a count of their own", async () => {
    install(base());
    await serverWith(true);
    const { noteSearchReminder, resetNoteCount } = await import("../../src/utils/note-reminder.js");
    const { connectorPrincipal } = await import("../../src/auth/principal.js");
    const ann = connectorPrincipal({ accessToken: "fs-token-a", userId: "user-a" });
    const bob = connectorPrincipal({ accessToken: "fs-token-b", userId: "user-b" });
    const found = () => ({ content: [{ type: "text" as const, text: JSON.stringify({ totalMatches: 2 }) }] });
    const hasReminder = (e: { content: Array<{ text: string }> }) => "reminder" in JSON.parse(e.content[0].text);
    for (let i = 0; i < 2; i++) noteSearchReminder(ann, "record_search", found());
    expect(hasReminder(noteSearchReminder(bob, "record_search", found()) as never)).toBe(false);
    expect(hasReminder(noteSearchReminder(LOCAL, "record_search", found()) as never)).toBe(false);
    expect(hasReminder(noteSearchReminder(ann, "record_search", found()) as never)).toBe(true);
    resetNoteCount(bob);
    expect(hasReminder(noteSearchReminder(ann, "record_search", found()) as never)).toBe(true);
  });

  it("an answer that is an error is not counted and gets no reminder", async () => {
    install(base());
    const on = await serverWith(true);
    await on.search("record_search", true);
    await on.search("record_search", true);
    const refused = await on.callTool("record_search", { surname: "Doe", notAParameter: 1 });
    expect(refused.isError).toBe(true);
    expect(refused.text).not.toMatch(/reminder/);
    expect(await on.search("record_search", true)).toHaveProperty("reminder");
  });

  it("user_tree_find's answer begins with `reminder` when it returns one person, only while the tool is on the list", async () => {
    const twoDoes = base({ persons: [john(), { ...john(), id: "PSAV-JANE", names: [{ id: "j", given: "Jane", surname: "Doe", preferred: true }] }] });
    install(base());
    const on = await serverWith(true);
    const one = JSON.parse((await on.callTool("user_tree_find", { name: "John Doe" })).text);
    expect(Object.keys(one)[0]).toBe("reminder");
    expect(one.reminder).toBe(on.FIND_REMINDER);
    expect(one.rows).toHaveLength(1);
    install(twoDoes);
    const two = JSON.parse((await on.callTool("user_tree_find", { name: "Doe" })).text);
    expect(two.rows).toHaveLength(2);
    expect(two).not.toHaveProperty("reminder");

    install(base());
    const off = await serverWith(false);
    const offOne = JSON.parse((await off.callTool("user_tree_find", { name: "John Doe" })).text);
    expect(offOne.rows).toHaveLength(1);
    expect(offOne).not.toHaveProperty("reminder");
  });
});

// ─── Waiting for the session-tree lock ─────────────────────────────────────

describe("waiting for the session-tree lock", () => {
  it("a wait past the call's deadline rejects with the lock message and sends nothing", async () => {
    install(base());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let release!: () => void;
    const held = withSessionLock(LOCAL, () => new Promise<void>((r) => (release = r)));
    try {
      let outcome = "pending";
      void note({ personId: "PSAV-JOHN", title: "Q", add: { candidates: ["Omega Doe"] } }).then(
        () => (outcome = "resolved"),
        (e: Error) => (outcome = e.message),
      );
      await vi.advanceTimersByTimeAsync(39_000);
      expect(outcome).toBe("pending");
      expect(fake.state.requests).toEqual([]);
      // Read without awaiting the call: a call that never stops must not hang the test.
      await vi.advanceTimersByTimeAsync(1_001);
      expect(outcome).toBe(LOCK_WAIT_MESSAGE);
      expect(fake.state.requests).toEqual([]);
    } finally {
      release();
      await held;
      vi.useRealTimers();
    }
  });
});
