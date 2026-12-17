// What user_tree_save and the tools beside it rest on, measured on PRODUCTION in
// the probe tree of `probe-user-tree.ts`: hidden, invented deceased people. Run
// `probe-user-tree.ts setup` first and `probe-user-tree.ts cleanup` after. The
// results are in that script's header, under 2026-12-10.
//
//   npx tsx dev/probe-user-tree-save.ts dates      # a date as written, with and without a formal date
//   npx tsx dev/probe-user-tree-save.ts answers    # what a create, an update, a note and an attach answer with; a source on a read
//   npx tsx dev/probe-user-tree-save.ts swap       # a main Death or Birth and its alternate changing type in place
//   npx tsx dev/probe-user-tree-save.ts swapWhole  # the same with a place and a value, and an update FamilySearch refuses
//   npx tsx dev/probe-user-tree-save.ts vitalValue # which facts keep a `value`
//   npx tsx dev/probe-user-tree-save.ts reasons    # a main vital's reason holding its value, through an update and a swap
//   npx tsx dev/probe-user-tree-save.ts names      # `preferred: true` on an alternate name
//   npx tsx dev/probe-user-tree-save.ts living     # `living` sent on an update
//   npx tsx dev/probe-user-tree-save.ts otherTree  # an update and a delete that name another tree
//   npx tsx dev/probe-user-tree-save.ts tools      # how each person-taking tool answers for a probe-tree person
//   npx tsx dev/probe-user-tree-save.ts screen     # source_screen for a probe-tree person with a source on a real record
//   npx tsx dev/probe-user-tree-save.ts ancestry <Family Tree person id>   # Family Tree is only read
//   npx tsx dev/probe-user-tree-save.ts subtype     # each parent's marker on a child-and-parents record
//   npx tsx dev/probe-user-tree-save.ts parentTag   # a source on that record tagged to one parent (after `subtype`)
//   npx tsx dev/probe-user-tree-save.ts parentSlots # DELETE .../parent1, filling the empty slot, replacing a parent
//   npx tsx dev/probe-user-tree-save.ts slotMarker  # a removed or replaced parent's marker and tagged source (after `parentTag`)
//   npx tsx dev/probe-user-tree-save.ts parentRetag # markers given to parents with none; a source's parent tags changed in place
//   npx tsx dev/probe-user-tree-save.ts residence   # a Residence with a date alone, as a custom fact
//   npx tsx dev/probe-user-tree-save.ts genderAndParts  # a changed gender; a name's prefix and suffix
//   npx tsx dev/probe-user-tree-save.ts relationshipRemovals  # a couple's fact, a couple note, a relationship's source
//   npx tsx dev/probe-user-tree-save.ts changeKinds # a removed couple, a changed note and a merge in the change list
//   npx tsx dev/probe-user-tree-save.ts nameSwap    # the preferred name's text swapped with an alternate's in one update; a new preferred name
//   npx tsx dev/probe-user-tree-save.ts deleteTwice # each kind of DELETE sent a second time
//   npx tsx dev/probe-user-tree-save.ts nameTypeSwap # the preferred name swap with the two names' types swapped too
//   npx tsx dev/probe-user-tree-save.ts noteCrossPerson # one person's note changed, then deleted, under another person's path
//   npx tsx dev/probe-user-tree-save.ts retype      # a fact's type changed in place by id, and its source's tag rewritten to follow
//
// Each phase sends its writes once: run again in the same tree, it stops before
// writing. Every create names the probe tree in its body, so the session stays
// on Family Tree. `tools`, `screen` and `ancestry` alone switch the selection, and
// end on Family Tree. `otherTree` makes a second hidden tree and deletes it before it
// returns.

import { LOCAL } from "../src/auth/principal.js";
import { personPersonMatches, personRecordMatches } from "../src/tools/match-by-id.js";
import { personAncestorsTool } from "../src/tools/person-ancestors.js";
import { personQualityTool } from "../src/tools/person-quality.js";
import { personReadTool } from "../src/tools/person-read.js";
import { personWarningsTool } from "../src/tools/person-warnings.js";
import { sourceScreenTool } from "../src/tools/source-screen.js";
import { treeGapsTool } from "../src/tools/tree-gaps.js";
import { API, GX, backToFamilyTree, call, currentTree, ensureOurs, fact, loadState, person, saveState, type State } from "./probe-user-tree.js";

const GXT = "http://gedcomx.org/";
const alternate = (kind: string) => `data:,${kind}%20(alternate)`;
const short = (id: unknown) => String(id).slice(0, 8);
const label = (type: unknown) => decodeURIComponent(String(type).replace(GXT, "").replace("data:,", "custom:"));
const say = (line: string) => console.log(`RESULT ${line}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const failed = (a: { status: number }) => a.status >= 400 || a.status === 0;
const why = (a: { status: number; warning: string | null; text: string }) => (failed(a) ? ` | ${(a.warning ?? a.text).replace(/\s+/g, " ").slice(0, 240)}` : "");

/** Mark a phase as sent, or stop: a write is never sent twice. */
function once(state: State, phase: string): void {
  const key = `save:${phase}`;
  if (state.misc[key]) throw new Error(`\`${phase}\` already sent its writes in this tree; not sending them again.`);
  state.misc[key] = true;
  saveState(state);
}

async function make(state: State, key: string, given: string, facts: unknown[], extra: Record<string, unknown> = {}, treeId = state.treeId): Promise<string> {
  const body = { personInfo: [{ treeId }], ...(person(given, "Aitestperson", "Male", facts) as object), ...extra };
  const a = await call(`person:${key}`, "POST", "/platform/tree/persons", { body: { persons: [body] } });
  if (failed(a) || !a.entityId) throw new Error(`${key} was not created: ${a.status} ${a.text.slice(0, 200)}`);
  state.persons[key] = a.entityId;
  saveState(state);
  return a.entityId;
}

const read = async (step: string, pid: string, query = ""): Promise<any> => (await call(`read:${step}`, "GET", `/platform/tree/persons/${pid}${query}`)).json?.persons?.[0];
const update = (step: string, pid: string, body: unknown, media?: string) => call(step, "POST", `/platform/tree/persons/${pid}`, { body: { persons: [body] }, ...(media ? { media } : {}) });
const ofKind = (p: any, kind: string) => JSON.stringify((p?.facts ?? []).filter((f: any) => label(f.type).includes(kind)).map((f: any) => [short(f.id), label(f.type), f.date?.original ?? null]));
const factOf = (p: any, type: string) => (p?.facts ?? []).find((f: any) => f.type === type);
const nameForm = (given: string) => [{ fullText: `${given} Aitestperson`, parts: [{ type: GXT + "Given", value: given }, { type: GXT + "Surname", value: "Aitestperson" }] }];
const namesOf = (p: any) => JSON.stringify((p?.names ?? []).map((n: any) => [short(n.id), label(n.type), n.preferred === true, n.nameForms?.[0]?.fullText]));
const retype = (f: any, type: string) => ({ id: f.id, type, date: { original: f.date?.original } });

/** What FamilySearch keeps of a date sent as written, alone and beside a formal date. */
async function dates(state: State): Promise<void> {
  once(state, "dates");
  const d = (original: string, formal?: string) => ({ original, ...(formal ? { formal } : {}) });
  const pid = await make(state, "saveDates", "Zzprobe Dates", [
    { type: GXT + "Birth", date: d("Mar qtr 1851") },
    { type: GXT + "Christening", date: d("abt 12 Mar 1899, probably") },
    { type: GXT + "Residence", value: "a", date: d("12 Mar 1851 (Old Style)") },
    { type: GXT + "Occupation", value: "a", date: d("say 1870") },
    { type: "data:,Will", value: "a", date: d("the winter after the fire") },
    { type: GXT + "Immigration", value: "a", date: d("around then", "A+1870") },
    { type: GXT + "Naturalization", value: "a", date: d("some years", "+1851/+1853") },
    { type: GXT + "MilitaryService", value: "a", date: d("the winter after the fire", "+1872") },
  ]);
  const p = await read("dates", pid);
  for (const f of p?.facts ?? []) {
    say(`${label(f.type)}: original=${JSON.stringify(f.date?.original ?? null)} formal=${f.date?.formal ?? null} normalized=${JSON.stringify(f.date?.normalized?.[0]?.value ?? null)}`);
  }
}

/** What each write answers with, and what a person read says of an attached source. */
async function answers(state: State): Promise<void> {
  once(state, "answers");
  const body = { personInfo: [{ treeId: state.treeId }], ...(person("Zzprobe Answers", "Aitestperson", "Male", [fact("Birth", "1820")]) as object) };
  const c = await call("answers-create", "POST", "/platform/tree/persons", { body: { persons: [body] } });
  say(`a person create: ${c.status}, a body of ${c.text.length} characters, X-Entity-Id ${c.entityId}, Location ${c.location}`);
  if (failed(c) || !c.entityId) throw new Error("The person was not created.");
  const pid = c.entityId;
  state.persons.saveAnswers = pid;
  saveState(state);

  const u = await update("answers-update", pid, {
    id: pid,
    facts: [fact("Occupation", "1850", undefined, "weaver"), fact("Residence", "1860", undefined, "a")],
    names: [{ type: GXT + "AlsoKnownAs", nameForms: nameForm("Zz Answers") }],
  });
  const got = u.json?.persons?.[0];
  const sent = [...(got?.facts ?? []), ...(got?.names ?? [])];
  say(`an update adding two facts and a name: ${u.status}; its body names facts ${JSON.stringify((got?.facts ?? []).map((f: any) => [short(f.id), label(f.type)]))} and names ${JSON.stringify((got?.names ?? []).map((n: any) => short(n.id)))}`);
  let p = await read("answers", pid);
  const held = new Set([...(p?.facts ?? []), ...(p?.names ?? [])].map((x: any) => x.id));
  say(`the update answered with ${sent.length} ids, and each is on the person: ${sent.length > 0 && sent.every((x: any) => held.has(x.id))}`);
  say(`a plain read holds ${(p?.facts ?? []).length} facts and names no relative: top-level persons ${(await call("answers-plain", "GET", `/platform/tree/persons/${pid}`)).json?.persons?.length}`);

  const n = await call("answers-note", "POST", `/platform/tree/persons/${pid}/notes`, { body: { persons: [{ notes: [{ subject: "Probe note", text: "Probe text." }] }] } });
  say(`a note create: ${n.status}, a body of ${n.text.length} characters, X-Entity-Id ${n.entityId}`);

  const about = "https://example.org/probe-record";
  const s = await call("answers-source", "POST", "/platform/sources/descriptions", {
    media: GX,
    body: { sourceDescriptions: [{ about, titles: [{ value: "Probe source" }], citations: [{ value: "Probe citation." }] }] },
  });
  say(`a source description create: ${s.status}, a body of ${s.text.length} characters, X-Entity-Id ${s.entityId}`);
  if (failed(s) || !s.entityId) return;
  state.sources.push(s.entityId);
  saveState(state);
  const at = await update("answers-attach", pid, { sources: [{ description: `${API}/platform/sources/descriptions/${s.entityId}` }] }, GX);
  say(`a source attach: ${at.status}; its body names the reference ${JSON.stringify((at.json?.persons?.[0]?.sources ?? []).map((r: any) => [short(r.id), String(r.description).split("/").pop()]))}`);

  const attached = (json: any) => JSON.stringify((json?.sourceDescriptions ?? []).filter((d: any) => d.id === s.entityId).map((d: any) => [d.id, d.about]));
  const plain = (await call("answers-sources-plain", "GET", `/platform/tree/persons/${pid}`)).json;
  say(`a plain read lists the reference ${JSON.stringify((plain?.persons?.[0]?.sources ?? []).map((r: any) => [short(r.id), r.descriptionId]))} and its description ${attached(plain)}`);
  const full = (await call("answers-sources-described", "GET", `/platform/tree/persons/${pid}?sourceDescriptions=true`)).json;
  say(`with ?sourceDescriptions=true the read adds its description ${attached(full)}`);
}

/** A main vital and its alternate changing type by id: in one update, in two, and in the wrong order. */
async function swap(state: State): Promise<void> {
  once(state, "swap");
  const deaths = [fact("Birth", "1820"), fact("Death", "1890"), fact(alternate("Death"), "1891")];
  const pair = (p: any, kind: string) => [factOf(p, GXT + kind), factOf(p, alternate(kind))];

  const a = await make(state, "saveSwapOne", "Zzprobe Swapone", deaths);
  let p = await read("swap-one-start", a);
  let [main, alt] = pair(p, "Death");
  say(`start: living=${p?.living} deaths ${ofKind(p, "Death")}`);
  const one = await update("swap-one-update", a, { id: a, facts: [retype(main, alternate("Death")), retype(alt, GXT + "Death")] });
  p = await read("swap-one-after", a);
  say(`ONE update changing both types, the main Death first: ${one.status}${why(one)}; living=${p?.living} deaths ${ofKind(p, "Death")} lifespan=${JSON.stringify(p?.display?.lifespan)}`);

  const b = await make(state, "saveSwapTwo", "Zzprobe Swaptwo", deaths);
  p = await read("swap-two-start", b);
  [main, alt] = pair(p, "Death");
  const first = await update("swap-two-main-first", b, { id: b, facts: [retype(main, alternate("Death"))] });
  p = await read("swap-two-between", b);
  say(`TWO updates, the main Death first: ${first.status}${why(first)}; between them living=${p?.living} deaths ${ofKind(p, "Death")}`);
  const second = await update("swap-two-alternate-second", b, { id: b, facts: [retype(alt, GXT + "Death")] });
  p = await read("swap-two-after", b);
  say(`  then the alternate: ${second.status}${why(second)}; living=${p?.living} deaths ${ofKind(p, "Death")}`);

  const c = await make(state, "saveSwapWrong", "Zzprobe Swapwrong", deaths);
  p = await read("swap-wrong-start", c);
  [main, alt] = pair(p, "Death");
  const wrong = await update("swap-wrong-alternate-first", c, { id: c, facts: [retype(alt, GXT + "Death")] });
  p = await read("swap-wrong-after", c);
  say(`the ALTERNATE changed to Death while the main Death is there: ${wrong.status}${why(wrong)}; deaths ${ofKind(p, "Death")}; the 1890 death was ${short(main.id)}, the 1891 one ${short(alt.id)}`);

  const d = await make(state, "saveSwapTag", "Zzprobe Swaptag", [fact("Birth", "1820"), fact(alternate("Birth"), "1821"), fact("Death", "1890")]);
  p = await read("swap-tag-start", d);
  [main, alt] = pair(p, "Birth");
  const s = await call("swap-tag-source", "POST", "/platform/sources/descriptions", {
    media: GX,
    body: { sourceDescriptions: [{ titles: [{ value: "Probe source for a tag" }], citations: [{ value: "Probe citation." }] }] },
  });
  if (failed(s) || !s.entityId) throw new Error("The source was not created.");
  state.sources.push(s.entityId);
  saveState(state);
  const tags = (q: any) => JSON.stringify((q?.sources ?? []).map((r: any) => (r.tags ?? []).map((t: any) => (t.resource ? label(t.resource) : `id:${short(t.conclusionId)}`))));
  const at = await update("swap-tag-attach", d, { sources: [{ description: `${API}/platform/sources/descriptions/${s.entityId}`, tags: [{ conclusionId: alt.id }] }] }, GX);
  p = await read("swap-tag-attached", d);
  say(`a source tagged by id to the alternate Birth ${short(alt.id)}: ${at.status}${why(at)}; tags ${tags(p)}`);
  const births = await update("swap-tag-update", d, { id: d, facts: [retype(main, alternate("Birth")), retype(alt, GXT + "Birth")] });
  p = await read("swap-tag-after", d);
  say(`after the Births swapped in one update: ${births.status}${why(births)}; births ${ofKind(p, "Birth")}; tags ${tags(p)}`);
}

/** Which of a person's facts keep a `value`: the four main vitals, their alternates, and one other type. */
async function vitalValue(state: State): Promise<void> {
  once(state, "vitalValue");
  const kinds = ["Birth", "Christening", "Death", "Burial"];
  const shown = (p: any) => JSON.stringify((p?.facts ?? []).map((f: any) => [label(f.type), f.date?.original ?? null, f.value ?? null]));
  const pid = await make(state, "saveVitalValue", "Zzprobe Vitalvalue", [
    ...kinds.map((k, i) => fact(k, String(1820 + i * 20), "Leeds, Yorkshire, England", `a value on the ${k}`)),
    ...kinds.map((k, i) => fact(alternate(k), String(1821 + i * 20), undefined, `a value on the alternate ${k}`)),
    fact("Occupation", "1850", undefined, "weaver"),
  ]);
  let p = await read("vital-value-created", pid);
  say(`created with a value on every fact: ${shown(p)}`);
  const birth = factOf(p, GXT + "Birth");
  const u = await update("vital-value-update", pid, { id: pid, facts: [{ id: birth.id, type: GXT + "Birth", date: { original: "1820" }, value: "a value sent again in an update" }] });
  p = await read("vital-value-updated", pid);
  say(`the main Birth sent again by id with a value: ${u.status}${why(u)}; ${JSON.stringify([label(factOf(p, GXT + "Birth")?.type), factOf(p, GXT + "Birth")?.value ?? null])}`);
}

/** Whether a main vital's reason (`attribution.changeMessage`) can hold what its `value` cannot, through an update and a swap. */
async function reasons(state: State): Promise<void> {
  once(state, "reasons");
  const kinds = ["Birth", "Christening", "Death", "Burial"];
  const reasoned = (f: unknown, changeMessage: string) => ({ ...(f as object), attribution: { changeMessage } });
  const cut = (s: unknown) => (typeof s === "string" && s.length > 40 ? `${s.length} characters` : (s ?? null));
  const shown = (p: any) =>
    JSON.stringify((p?.facts ?? []).map((f: any) => [short(f.id), label(f.type), f.date?.original ?? null, cut(f.value), cut(f.attribution?.changeMessage)]));

  const pid = await make(state, "saveReasons", "Zzprobe Reasons", [
    ...kinds.map((k, i) => reasoned(fact(k, String(1820 + i * 20)), `reason on the ${k}`)),
    fact(alternate("Death"), "1861", undefined, "value on the alternate Death"),
    reasoned(fact("Occupation", "1850", undefined, "weaver"), "reason on the Occupation"),
  ]);
  let p = await read("reasons-created", pid);
  say(`created, a reason on each main vital and on the Occupation: ${shown(p)}`);

  const birth = factOf(p, GXT + "Birth");
  const burial = factOf(p, GXT + "Burial");
  const two = await update("reasons-two", pid, {
    id: pid,
    facts: [
      { id: birth.id, type: birth.type, date: { original: "1820" }, attribution: { changeMessage: "second reason on the Birth" } },
      { id: burial.id, type: burial.type, date: { original: "1880" }, attribution: { changeMessage: "second reason on the Burial" } },
    ],
  });
  p = await read("reasons-two-after", pid);
  say(`ONE update giving two main vitals a new reason each: ${two.status}${why(two)}; ${shown(p)}`);

  const job = factOf(p, GXT + "Occupation");
  const other = await update("reasons-other", pid, { id: pid, facts: [{ id: job.id, type: job.type, date: { original: "1851" }, value: "spinner" }] });
  p = await read("reasons-other-after", pid);
  say(`an update of the Occupation alone, with no reason: ${other.status}${why(other)}; ${shown(p)}`);

  const main = factOf(p, GXT + "Death");
  const alt = factOf(p, alternate("Death"));
  const swapped = await update("reasons-swap", pid, {
    id: pid,
    facts: [
      { id: main.id, type: alternate("Death"), date: { original: main.date?.original }, value: main.attribution?.changeMessage },
      { id: alt.id, type: GXT + "Death", date: { original: alt.date?.original }, attribution: { changeMessage: alt.value } },
    ],
  });
  p = await read("reasons-swap-after", pid);
  say(`ONE update swapping the Deaths, the main one's reason sent as the alternate's value and the alternate's value as the main one's reason: ${swapped.status}${why(swapped)}; living=${p?.living} ${shown(p)}`);

  const christening = factOf(p, GXT + "Christening");
  const job2 = factOf(p, GXT + "Occupation");
  const long = await update("reasons-long", pid, {
    id: pid,
    facts: [
      { id: christening.id, type: christening.type, date: { original: "1840" }, attribution: { changeMessage: "r".repeat(2001) } },
      { id: job2.id, type: job2.type, date: { original: "1852" }, value: "carder" },
    ],
  });
  p = await read("reasons-long-after", pid);
  say(`ONE update whose FIRST fact has a reason of 2,001 characters and whose second changes the Occupation: ${long.status}${why(long)}; ${shown(p)}`);

  const exact = await update("reasons-exact", pid, { id: pid, facts: [{ id: christening.id, type: christening.type, date: { original: "1840" }, attribution: { changeMessage: "r".repeat(2000) } }] });
  const big = await update("reasons-big-value", pid, { id: pid, facts: [{ type: alternate("Burial"), date: { original: "1881" }, value: "v".repeat(3000) }] });
  p = await read("reasons-limits-after", pid);
  say(`a reason of 2,000 characters on the Christening: ${exact.status}${why(exact)}; a value of 3,000 characters on a new alternate Burial: ${big.status}${why(big)}; ${shown(p)}`);
}

/** Whether a place and a value stay with a fact whose type changes, and what a refused update of two facts leaves behind. */
async function swapWhole(state: State): Promise<void> {
  once(state, "swapWhole");
  const deaths = [
    fact("Birth", "1820"),
    fact("Death", "1890", "Leeds, Yorkshire, England", "from the parish register"),
    fact(alternate("Death"), "1891", "York, Yorkshire, England", "from the burial register"),
  ];
  const pair = (p: any) => [factOf(p, GXT + "Death"), factOf(p, alternate("Death"))];
  const whole = (f: any, type: string) => ({
    id: f.id,
    type,
    ...(f.date?.original ? { date: { original: f.date.original } } : {}),
    ...(f.place?.original ? { place: { original: f.place.original } } : {}),
    ...(f.value ? { value: f.value } : {}),
  });
  const shown = (p: any) =>
    JSON.stringify((p?.facts ?? []).filter((f: any) => label(f.type).includes("Death")).map((f: any) => [short(f.id), label(f.type), f.date?.original ?? null, f.place?.original ?? null, f.value ?? null]));

  const a = await make(state, "saveWholeSwap", "Zzprobe Wholeswap", deaths);
  let p = await read("whole-start", a);
  let [main, alt] = pair(p);
  say(`start: living=${p?.living} deaths ${shown(p)}`);
  const one = await update("whole-update", a, { id: a, facts: [whole(main, alternate("Death")), whole(alt, GXT + "Death")] });
  p = await read("whole-after", a);
  say(`ONE update, each fact sent whole under the other's type: ${one.status}${why(one)}; living=${p?.living} deaths ${shown(p)}`);

  const b = await make(state, "saveWholeBare", "Zzprobe Wholebare", deaths);
  p = await read("bare-start", b);
  [main, alt] = pair(p);
  const bare = await update("bare-update", b, { id: b, facts: [{ id: main.id, type: alternate("Death") }, { id: alt.id, type: GXT + "Death" }] });
  p = await read("bare-after", b);
  say(`ONE update, each fact sent with its id and new type only: ${bare.status}${why(bare)}; living=${p?.living} deaths ${shown(p)}`);

  const c = await make(state, "saveWholeRefused", "Zzprobe Wholerefused", deaths);
  p = await read("refused-start", c);
  [main, alt] = pair(p);
  const bad = await update("refused-update", c, {
    id: c,
    facts: [whole(main, alternate("Death")), { ...whole(alt, GXT + "Death"), date: { original: "1891", formal: "not a formal date" } }],
  });
  p = await read("refused-after", c);
  say(`ONE update whose second fact carries a malformed formal date: ${bad.status}${why(bad)}; living=${p?.living} deaths ${shown(p)}`);
  if (failed(bad)) return;

  const d = await make(state, "saveWholeRefusedType", "Zzprobe Wholerefusedtype", deaths);
  p = await read("refused-type-start", d);
  [main, alt] = pair(p);
  const worse = await update("refused-type-update", d, { id: d, facts: [whole(main, alternate("Death")), whole(alt, GXT + "NotAFactType")] });
  p = await read("refused-type-after", d);
  say(`ONE update whose second fact has a type FamilySearch does not have: ${worse.status}${why(worse)}; living=${p?.living} deaths ${shown(p)}`);
}

/** `preferred: true` sent on an alternate name, alone and beside the preferred name. */
async function names(state: State): Promise<void> {
  once(state, "names");
  const pid = await make(state, "saveNames", "Zzprobe Names", [fact("Birth", "1820")]);
  const add = await update("names-add-alternate", pid, { id: pid, names: [{ type: GXT + "AlsoKnownAs", nameForms: nameForm("Zz Names") }] });
  let p = await read("names-start", pid);
  say(`start (the alternate added: ${add.status}): ${namesOf(p)}`);
  const preferred = (p?.names ?? []).find((n: any) => n.preferred === true);
  const other = (p?.names ?? []).find((n: any) => n.preferred !== true);
  const one = await update("names-prefer-alternate", pid, { id: pid, names: [{ id: other.id, type: other.type, preferred: true, nameForms: nameForm("Zz Names") }] });
  p = await read("names-after-one", pid);
  say(`the alternate ${short(other.id)} sent by its id with preferred: true: ${one.status}${why(one)}; ${namesOf(p)}`);
  const both = await update("names-both", pid, {
    id: pid,
    names: [
      { id: preferred.id, type: GXT + "AlsoKnownAs", preferred: false, nameForms: nameForm("Zz Names") },
      { id: other.id, type: GXT + "BirthName", preferred: true, nameForms: nameForm("Zzprobe Names") },
    ],
  });
  p = await read("names-after-both", pid);
  say(`both names in one update, the preferred one sent preferred: false: ${both.status}${why(both)}; ${namesOf(p)}`);
}

/** `living` sent on an update, each way round. */
async function living(state: State): Promise<void> {
  once(state, "living");
  const status = (p: any) => `living=${p?.living} deaths ${ofKind(p, "Death")} lifespan=${JSON.stringify(p?.display?.lifespan)}`;
  const step = async (line: string, pid: string, body: unknown, media?: string) => {
    const a = await update(line, pid, body, media);
    say(`${line}: ${a.status}${why(a)}; ${status(await read(line, pid))}`);
  };

  const a = await make(state, "saveLivingDeceased", "Zzprobe Livinga", [fact("Birth", "1820"), fact("Death", "1890"), fact(alternate("Death"), "1891")]);
  let p = await read("living-a-start", a);
  say(`a deceased person with a main Death and an alternate: ${status(p)}`);
  await step("living: false in the update that changes the main Death to an alternate", a, { id: a, living: false, facts: [retype(factOf(p, GXT + "Death"), alternate("Death"))] });
  await step("living: false alone", a, { id: a, living: false });
  await step("living: false alone, GEDCOM X media type", a, { id: a, living: false }, GX);

  const b = await make(state, "saveLivingLiving", "Zzprobe Livingb", [fact("Birth", "1990")], { living: true });
  say(`a person created living: ${status(await read("living-b-start", b))}`);
  await step("living: false alone, on the living person", b, { id: b, living: false });
  await step("living: false with a new fact, on the living person", b, { id: b, living: false, facts: [fact("Occupation", "2010", undefined, "weaver")] });

  const c = await make(state, "saveLivingNoDeath", "Zzprobe Livingc", [fact("Birth", "1820")]);
  p = await read("living-c-start", c);
  say(`a person created living: false with a Birth only: ${status(p)}`);
  await step("living: true alone, on that deceased person", c, { id: c, living: true });
  await step("living: true with a new fact, on that deceased person", c, { id: c, living: true, facts: [fact("Occupation", "1850", undefined, "smith")] });
}

/** A person in the probe tree, updated and deleted by calls that name another tree. */
async function otherTree(state: State): Promise<void> {
  once(state, "otherTree");
  const name = "AI Research probe 2";
  const g = await call("other-group", "POST", "/platform/groups", { body: { groups: [{ name, description: name }] } });
  if (failed(g) || !g.entityId) throw new Error("The second group was not created.");
  state.misc.otherGroup = g.entityId;
  saveState(state);
  try {
    const t = await call("other-tree", "POST", "/platform/trees", { body: { trees: [{ name, description: name, groupIds: [g.entityId] }] } });
    if (failed(t) || !t.entityId) throw new Error("The second tree was not created.");
    const other = t.entityId;
    state.misc.otherTree = other;
    saveState(state);

    const pid = await make(state, "saveOtherTree", "Zzprobe Othertree", [fact("Birth", "1820"), fact("Death", "1890")]);
    const spare = await make(state, "saveOtherTreeSpare", "Zzprobe Spare", [fact("Birth", "1820"), fact("Death", "1890")]);
    const show = async (step: string, id: string) => {
      const r = await call(`read:${step}`, "GET", `/platform/tree/persons/${id}`);
      const p = r.json?.persons?.[0];
      return `read ${r.status}, in tree ${p?.personInfo?.[0]?.treeId === state.treeId ? "the probe tree" : p?.personInfo?.[0]?.treeId}, occupations ${JSON.stringify((p?.facts ?? []).filter((f: any) => f.value).map((f: any) => f.value))}`;
    };
    const sendUpdate = async (line: string, personInfo: unknown, value: string) => {
      const a = await update(line, pid, { id: pid, ...(personInfo ? { personInfo } : {}), facts: [fact("Occupation", "1850", undefined, value)] });
      say(`${line}: ${a.status}${why(a)}; ${await show(line, pid)}`);
    };
    await sendUpdate("an update with no tree in its body", undefined, "no-tree");
    await sendUpdate("an update whose body names the second tree", [{ treeId: other }], "second-tree");
    await sendUpdate("an update whose body names a tree nobody has", [{ treeId: "ZZZZ-ZZZZ" }], "no-such-tree");
    await sendUpdate("an update whose body names the probe tree", [{ treeId: state.treeId }], "probe-tree");
    const del = await call("other-delete", "DELETE", `/platform/tree/persons/${spare}?treeId=${other}`, { reason: "probe" });
    say(`a delete of a probe-tree person with ?treeId=<the second tree>: ${del.status}${why(del)}; the person then reads ${(await call("other-delete-read", "GET", `/platform/tree/persons/${spare}`)).status}`);
    for (const [which, id] of [["the probe tree", state.treeId], ["the second tree", other]] as const) {
      const list = await call(`other-list:${which}`, "GET", `/platform/trees/${id}/persons`, { media: "application/json" });
      say(`${which} lists ${(list.json?.entries ?? []).length} people`);
    }
  } finally {
    let status = 0;
    for (let i = 0; i < 4; i++) {
      status = (await call("other-group-delete", "DELETE", `/platform/groups/${g.entityId}`, { reason: "probe cleanup" })).status;
      if (status !== 423) break;
      await sleep(20_000);
    }
    const after = state.misc.otherTree ? (await call("other-tree-after", "GET", `/platform/trees/${String(state.misc.otherTree)}`)).status : "never made";
    say(`the second group's delete answered ${status}; the second tree then read ${after}`);
  }
}

/** Ancestry and descendancy of a probe-tree person and of a Family Tree person, under each selection in turn. */
async function ancestry(state: State, familyTreeId: string | undefined): Promise<void> {
  if (!familyTreeId) throw new Error("Give a deceased Family Tree person id with parents in Family Tree: it is only read.");
  if (!state.persons.saveAncestryChild) {
    once(state, "ancestry");
    const father = await make(state, "saveAncestryFather", "Zzprobe Ancfather", [fact("Birth", "1790"), fact("Death", "1860"), fact("Occupation", "1830", undefined, "weaver")]);
    const child = await make(state, "saveAncestryChild", "Zzprobe Ancchild", [fact("Birth", "1820"), fact("Death", "1890"), fact("Occupation", "1850", undefined, "smith")]);
    const r = await call("ancestry-parent", "POST", "/platform/tree/relationships", { body: { childAndParentsRelationships: [{ child: { resource: child }, parent1: { resource: father } }] } });
    if (failed(r)) throw new Error(`The child-and-parents record was not created: ${r.status}`);
  }
  const child = state.persons.saveAncestryChild;
  const father = state.persons.saveAncestryFather;
  const facts = async (step: string, path: string) => {
    const a = await call(step, "GET", path);
    return `${a.status} facts per person ${JSON.stringify((a.json?.persons ?? []).map((p: any) => (p.facts ?? []).length))} lifespans ${(a.json?.persons ?? []).filter((p: any) => p.display?.lifespan).length}`;
  };
  const treeOf = async (step: string, pid: string) => (await read(step, pid))?.personInfo?.[0]?.treeId ?? "none";
  try {
    for (let pass = 1; pass <= 5; pass++) {
      if (pass % 2 === 0) await ensureOurs(state);
      else await backToFamilyTree();
      const selected = (await currentTree()) === state.treeId ? "the probe tree" : "Family Tree";
      say(`pass ${pass}, ${selected} selected`);
      say(`  probe child's ancestry: ${await facts(`ancestry:probe:${pass}`, `/platform/tree/ancestry?person=${child}&generations=2&personDetails=true`)}`);
      say(`  probe father's descendancy: ${await facts(`descendancy:probe:${pass}`, `/platform/tree/descendancy?person=${father}&generations=1&personDetails=true`)}`);
      say(`  Family Tree person's ancestry: ${await facts(`ancestry:family-tree:${pass}`, `/platform/tree/ancestry?person=${familyTreeId}&generations=2&personDetails=true`)}`);
      const named = await treeOf(`tree-of:probe:${pass}`, child);
      say(`  a read by id names ${named === state.treeId ? "the probe tree" : named} for the probe child and ${await treeOf(`tree-of:family-tree:${pass}`, familyTreeId)} for the Family Tree person`);
      if (pass === 1) say(`  probe child's ancestry with &treeId=<the probe tree> on the URL: ${await facts("ancestry:probe:treeId", `/platform/tree/ancestry?person=${child}&generations=2&personDetails=true&treeId=${state.treeId}`)}`);
    }
  } finally {
    await backToFamilyTree();
  }
}

/** How each person-taking tool answers for a probe-tree person, with Family Tree selected and with the probe tree selected. */
async function tools(state: State): Promise<void> {
  if (!state.persons.saveToolsChild) {
    once(state, "tools");
    const father = await make(state, "saveToolsFather", "Zzprobe Toolfather", [fact("Birth", "1790"), fact("Death", "1860")]);
    const child = await make(state, "saveToolsChild", "Zzprobe Toolchild", [fact("Birth", "1820"), fact("Death", "1810")]);
    const r = await call("tools-parent", "POST", "/platform/tree/relationships", { body: { childAndParentsRelationships: [{ child: { resource: child }, parent1: { resource: father } }] } });
    if (failed(r)) throw new Error(`The child-and-parents record was not created: ${r.status}`);
  }
  const pid = state.persons.saveToolsChild;
  const answer = async (name: string, run: () => Promise<unknown>, show: (result: any) => string) => {
    try {
      say(`  ${name}: ${show(await run())}`);
    } catch (e) {
      say(`  ${name} threw: ${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 260)}`);
    }
  };
  const cut = (result: unknown) => JSON.stringify(result).slice(0, 260);
  try {
    for (const selected of ["Family Tree", "the probe tree"]) {
      if (selected === "Family Tree") await backToFamilyTree();
      else await ensureOurs(state);
      say(`${selected} selected`);
      await answer("person_read", () => personReadTool({ personId: pid }, LOCAL), (r) => `${(r?.persons ?? []).length} persons, ${(r?.persons?.[0]?.facts ?? []).length} facts on the first`);
      await answer("person_warnings", () => personWarningsTool({ personId: pid }, LOCAL), cut);
      await answer("person_quality", () => personQualityTool({ personId: pid }, LOCAL), cut);
      await answer("person_record_matches", () => personRecordMatches({ id: pid }, LOCAL), cut);
      await answer("person_person_matches", () => personPersonMatches({ id: pid }, LOCAL), cut);
      await answer("person_ancestors", () => personAncestorsTool({ personId: pid, generations: 2, personDetails: true }, LOCAL), (r) => `facts per person ${JSON.stringify((r?.persons ?? []).map((p: any) => (p.facts ?? []).length))}`);
      await answer("tree_gaps", () => treeGapsTool({ personId: pid, ancestorGenerations: 2, descendantGenerations: 0 }, LOCAL), (r) => `${(r?.gaps ?? []).length} gaps: ${JSON.stringify((r?.gaps ?? []).map((g: any) => g.detail))}`);
    }
  } finally {
    await backToFamilyTree();
  }
}

/** A real indexed record, the one the smoke rows read (dev/smoke-calls.ts): `source_screen` can score it. */
const SCREEN_RECORD = "https://www.familysearch.org/ark:/61903/1:1:QVS9-DHDB";

/**
 * How `source_screen` answers for a probe-tree person, deceased with a birth and
 * a death, whose one source is a real indexed record: with Family Tree selected
 * and with the probe tree selected.
 */
async function screen(state: State): Promise<void> {
  if (!state.persons.saveScreen) {
    once(state, "screen");
    const pid = await make(state, "saveScreen", "Zzprobe Screen", [fact("Birth", "1820"), fact("Death", "1890")]);
    const s = await call("screen-source", "POST", "/platform/sources/descriptions", {
      media: GX,
      body: { sourceDescriptions: [{ about: SCREEN_RECORD, titles: [{ value: "Probe record source" }], citations: [{ value: "Probe citation." }] }] },
    });
    if (failed(s) || !s.entityId) throw new Error(`The source description was not created: ${s.status}`);
    state.sources.push(s.entityId);
    saveState(state);
    const at = await update("screen-attach", pid, { sources: [{ description: `${API}/platform/sources/descriptions/${s.entityId}` }] }, GX);
    if (failed(at)) throw new Error(`The source was not attached: ${at.status}${why(at)}`);
  }
  const pid = state.persons.saveScreen;
  try {
    for (const selected of ["Family Tree", "the probe tree"]) {
      if (selected === "Family Tree") await backToFamilyTree();
      else await ensureOurs(state);
      say(`${selected} selected`);
      try {
        say(`  source_screen: ${JSON.stringify(await sourceScreenTool({ personId: pid }, LOCAL)).slice(0, 1_200)}`);
      } catch (e) {
        say(`  source_screen threw: ${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 400)}`);
      }
    }
  } finally {
    await backToFamilyTree();
  }
}

const FEMALE = { gender: { type: GXT + "Female" } };
const capPath = (id: string) => `/platform/tree/child-and-parents-relationships/${id}`;
const capRead = async (step: string, id: string): Promise<any> => (await call(step, "GET", capPath(id))).json?.childAndParentsRelationships?.[0];
const refOf = (r: any): string | undefined => r?.resourceId ?? (typeof r?.resource === "string" ? r.resource.replace(/^#/, "").split("/").pop() : undefined);
const descUrl = (id: string) => `${API}/platform/sources/descriptions/${id}`;
const tagsOf = (refs: any[]) => JSON.stringify(refs.map((r: any) => [String(r.descriptionId ?? r.description).split("/").pop(), (r.tags ?? []).map((t: any) => (t.resource ? label(t.resource) : `id:${short(t.conclusionId)}`))]));

async function newSource(state: State, title: string): Promise<string> {
  const s = await call(`source:${title}`, "POST", "/platform/sources/descriptions", {
    media: GX,
    body: { sourceDescriptions: [{ titles: [{ value: title }], citations: [{ value: `${title}, citation.` }] }] },
  });
  if (failed(s) || !s.entityId) throw new Error(`The source "${title}" was not created: ${s.status}`);
  state.sources.push(s.entityId);
  saveState(state);
  return s.entityId;
}

async function newRecord(state: State, key: string, body: Record<string, unknown>): Promise<string> {
  const a = await call(`capr:${key}`, "POST", "/platform/tree/relationships", { body: { childAndParentsRelationships: [body] } });
  say(`${key}: created ${a.status}${why(a)}, id ${a.entityId}`);
  if (failed(a) || !a.entityId) throw new Error(`The child-and-parents record ${key} was not created.`);
  state.parents[key] = a.entityId;
  saveState(state);
  return a.entityId;
}

/** Each parent's marker (`parent1Facts`, `parent2Facts`) on a user tree's child-and-parents record: stored, read back, changed. */
async function subtype(state: State): Promise<void> {
  once(state, "subtype");
  const father = await make(state, "subFather", "Zzprobe Subfather", [fact("Birth", "1790")]);
  const mother = await make(state, "subMother", "Zzprobe Submother", [fact("Birth", "1795")], FEMALE);
  const child = await make(state, "subChild", "Zzprobe Subchild", [fact("Birth", "1820")]);
  const who: Record<string, string> = { [father]: "father", [mother]: "mother", [child]: "child" };
  const shown = (c: any) =>
    JSON.stringify(["parent1", "parent2"].map((slot) => [slot, who[refOf(c?.[slot]) ?? ""] ?? refOf(c?.[slot]) ?? null, (c?.[`${slot}Facts`] ?? []).map((f: any) => [short(f.id), label(f.type)])]));

  const capr = await newRecord(state, "subtype", {
    child: { resource: child },
    parent1: { resource: father },
    parent2: { resource: mother },
    parent1Facts: [{ type: GXT + "AdoptiveParent" }],
    parent2Facts: [{ type: GXT + "StepParent" }],
  });
  let r = await capRead("subtype-read", capr);
  say(`created with AdoptiveParent on parent1 and StepParent on parent2, read back: ${shown(r)}`);

  const p1 = r?.parent1Facts?.[0];
  const p2 = r?.parent2Facts?.[0];
  const change = await call("subtype-change", "POST", capPath(capr), {
    body: { childAndParentsRelationships: [{ parent1Facts: [{ ...(p1?.id ? { id: p1.id } : {}), type: GXT + "FosterParent" }], parent2Facts: [{ ...(p2?.id ? { id: p2.id } : {}), type: GXT + "GuardianParent" }] }] },
  });
  r = await capRead("subtype-read-changed", capr);
  say(`each marker sent again by its id as FosterParent and GuardianParent: ${change.status}${why(change)}; ${shown(r)}`);

  const bio = await call("subtype-biological", "POST", capPath(capr), {
    body: { childAndParentsRelationships: [{ parent1Facts: [{ ...(r?.parent1Facts?.[0]?.id ? { id: r.parent1Facts[0].id } : {}), type: GXT + "BiologicalParent" }] }] },
  });
  r = await capRead("subtype-read-biological", capr);
  say(`parent1's marker sent again by its id as BiologicalParent: ${bio.status}${why(bio)}; ${shown(r)}`);

  const added = await call("subtype-add", "POST", capPath(capr), { body: { childAndParentsRelationships: [{ parent2Facts: [{ type: GXT + "AdoptiveParent" }] }] } });
  r = await capRead("subtype-read-added", capr);
  say(`a second marker on parent2, sent with no id: ${added.status}${why(added)}; ${shown(r)}`);
}

/** Whether a source on a child-and-parents record can be tagged to one parent: by the id of that parent's marker, and by the parent's person id. */
async function parentTag(state: State): Promise<void> {
  const capr = state.parents.subtype;
  if (!capr) throw new Error("Run `subtype` first: this phase tags the record it made.");
  once(state, "parentTag");
  let r = await capRead("tag-read", capr);
  const m1 = r?.parent1Facts?.[0]?.id;
  const m2 = r?.parent2Facts?.[0]?.id;
  say(`the record's markers: parent1 ${short(m1)}, parent2 ${short(m2)}`);
  const tries: Array<[string, unknown[]]> = [
    ["by the id of parent1's marker", [{ conclusionId: m1 }]],
    ["by the id of parent2's marker", [{ conclusionId: m2 }]],
    ["by parent1's person id", [{ conclusionId: refOf(r?.parent1) }]],
    ["by the type http://gedcomx.org/BiologicalParent", [{ resource: GXT + "BiologicalParent" }]],
  ];
  for (const [what, tags] of tries) {
    const sid = await newSource(state, `Probe source tagged ${what}`);
    const a = await call(`tag-attach:${what}`, "POST", `${capPath(capr)}/source-references`, { body: { childAndParentsRelationships: [{ sources: [{ description: descUrl(sid), tags }] }] } });
    say(`a source attached with a tag ${what}: ${a.status}${why(a)}`);
  }
  r = await capRead("tag-read-after", capr);
  say(`the record's references and their tags, read back: ${tagsOf(r?.sources ?? [])}`);
  const gx = await call("tag-read-sources-gx", "GET", `${capPath(capr)}/sources`, { media: GX });
  const fsr = gx.status >= 400 ? await call("tag-read-sources-fs", "GET", `${capPath(capr)}/sources`) : gx;
  say(`.../sources: ${fsr.status}; references ${tagsOf(fsr.json?.childAndParentsRelationships?.[0]?.sources ?? fsr.json?.relationships?.[0]?.sources ?? [])}`);
}

/** DELETE .../parent1 on a record with two parents; then filling the empty slot, and replacing a parent in place. */
async function parentSlots(state: State): Promise<void> {
  once(state, "parentSlots");
  const father = await make(state, "slotFather", "Zzprobe Slotfather", [fact("Birth", "1790")]);
  const mother = await make(state, "slotMother", "Zzprobe Slotmother", [fact("Birth", "1795")], FEMALE);
  const second = await make(state, "slotSecond", "Zzprobe Slotsecond", [fact("Birth", "1791")]);
  const third = await make(state, "slotThird", "Zzprobe Slotthird", [fact("Birth", "1792")]);
  const child = await make(state, "slotChild", "Zzprobe Slotchild", [fact("Birth", "1820")]);
  const who: Record<string, string> = { [father]: "father", [mother]: "mother", [second]: "second father", [third]: "third father" };
  const shown = (c: any) => `parent1 ${who[refOf(c?.parent1) ?? ""] ?? refOf(c?.parent1) ?? "none"}, parent2 ${who[refOf(c?.parent2) ?? ""] ?? refOf(c?.parent2) ?? "none"}`;

  const capr = await newRecord(state, "slots", { child: { resource: child }, parent1: { resource: father }, parent2: { resource: mother } });
  const del = await call("slots-delete-parent1", "DELETE", `${capPath(capr)}/parent1`, { reason: "probe: not the father" });
  let r = await capRead("slots-after-delete", capr);
  say(`DELETE .../parent1 on a record with the father as parent1 and the mother as parent2: ${del.status}${why(del)}; now ${shown(r)}`);

  const empty = refOf(r?.parent1) ? "parent2" : "parent1";
  const fill = await call("slots-fill", "POST", capPath(capr), { body: { childAndParentsRelationships: [{ [empty]: { resource: second } }] } });
  r = await capRead("slots-after-fill", capr);
  say(`a POST naming the second father as ${empty}, the empty slot: ${fill.status}${why(fill)}; now ${shown(r)}`);

  const fathersSlot = refOf(r?.parent1) === second ? "parent1" : "parent2";
  const replace = await call("slots-replace", "POST", capPath(capr), { body: { childAndParentsRelationships: [{ [fathersSlot]: { resource: third } }] } });
  r = await capRead("slots-after-replace", capr);
  say(`a POST naming the third father as ${fathersSlot}, where the second father is: ${replace.status}${why(replace)}; now ${shown(r)}`);
}

/** What happens to a parent's marker and the source tagged to it when that parent is removed, or replaced in place. */
async function slotMarker(state: State): Promise<void> {
  const capr = state.parents.subtype;
  if (!capr) throw new Error("Run `subtype` and `parentTag` first: this phase uses their record.");
  once(state, "slotMarker");
  const stand = await make(state, "markerStandIn", "Zzprobe Standin", [fact("Birth", "1793")]);
  const swap2 = await make(state, "markerSwap", "Zzprobe Markerswap", [fact("Birth", "1794")], FEMALE);
  const shown = (c: any) =>
    `parent1 ${short(refOf(c?.parent1)) ?? "none"} markers ${JSON.stringify((c?.parent1Facts ?? []).map((f: any) => [short(f.id), label(f.type)]))}; parent2 ${short(refOf(c?.parent2))} markers ${JSON.stringify((c?.parent2Facts ?? []).map((f: any) => [short(f.id), label(f.type)]))}; references ${tagsOf(c?.sources ?? [])}`;
  let r = await capRead("marker-start", capr);
  say(`start: ${shown(r)}`);
  const del = await call("marker-delete-parent1", "DELETE", `${capPath(capr)}/parent1`, { reason: "probe: not the father" });
  r = await capRead("marker-after-delete", capr);
  say(`DELETE .../parent1: ${del.status}${why(del)}; ${shown(r)}`);
  const fill = await call("marker-fill", "POST", capPath(capr), { body: { childAndParentsRelationships: [{ parent1: { resource: stand } }] } });
  r = await capRead("marker-after-fill", capr);
  say(`a POST naming another person (${short(stand)}) as parent1: ${fill.status}${why(fill)}; ${shown(r)}`);
  const rep = await call("marker-replace-parent2", "POST", capPath(capr), { body: { childAndParentsRelationships: [{ parent2: { resource: swap2 } }] } });
  r = await capRead("marker-after-replace", capr);
  say(`a POST naming another person (${short(swap2)}) as parent2, replacing the mother in place: ${rep.status}${why(rep)}; ${shown(r)}`);
}

/**
 * A record whose parents have no marker: each given a `BiologicalParent` marker; then
 * a reference's parent tags changed in place, by the reference's id, from both
 * parents to one and from none to one.
 */
async function parentRetag(state: State): Promise<void> {
  once(state, "parentRetag");
  const father = await make(state, "retagFather", "Zzprobe Retagfather", [fact("Birth", "1790")]);
  const mother = await make(state, "retagMother", "Zzprobe Retagmother", [fact("Birth", "1795")], FEMALE);
  const child = await make(state, "retagChild", "Zzprobe Retagchild", [fact("Birth", "1820")]);
  const capr = await newRecord(state, "retag", { child: { resource: child }, parent1: { resource: father }, parent2: { resource: mother } });
  const markers = (c: any) => JSON.stringify(["parent1Facts", "parent2Facts"].map((k) => (c?.[k] ?? []).map((f: any) => [short(f.id), label(f.type)])));
  const refs = (c: any) => JSON.stringify((c?.sources ?? []).map((r: any) => [short(r.id), String(r.descriptionId ?? r.description).split("/").pop(), (r.tags ?? []).map((t: any) => `id:${short(t.conclusionId)}`)]));
  let r = await capRead("retag-start", capr);
  say(`a record made with no markers, read back: markers ${markers(r)}`);

  const give = await call("retag-markers", "POST", capPath(capr), {
    body: { childAndParentsRelationships: [{ parent1Facts: [{ type: GXT + "BiologicalParent" }], parent2Facts: [{ type: GXT + "BiologicalParent" }] }] },
  });
  r = await capRead("retag-markers-read", capr);
  const m1 = r?.parent1Facts?.[0]?.id;
  const m2 = r?.parent2Facts?.[0]?.id;
  say(`a BiologicalParent marker sent with no id to each parent: ${give.status}${why(give)}; markers ${markers(r)} (parent1 ${short(m1)}, parent2 ${short(m2)})`);
  if (!m1 || !m2) throw new Error("The markers were not stored; stopping.");

  const both = await newSource(state, "Probe source for both parents");
  const none = await newSource(state, "Probe source tagged to no parent");
  const a1 = await call("retag-attach-both", "POST", `${capPath(capr)}/source-references`, { body: { childAndParentsRelationships: [{ sources: [{ description: descUrl(both), tags: [{ conclusionId: m1 }, { conclusionId: m2 }] }] }] } });
  const a2 = await call("retag-attach-none", "POST", `${capPath(capr)}/source-references`, { body: { childAndParentsRelationships: [{ sources: [{ description: descUrl(none) }] }] } });
  r = await capRead("retag-attached", capr);
  say(`one source attached tagged to both markers (${a1.status}${why(a1)}) and one with no tag (${a2.status}${why(a2)}): references [id, source, tags] ${refs(r)}`);
  const refFor = (c: any, sid: string) => (c?.sources ?? []).find((x: any) => String(x.descriptionId ?? x.description).split("/").pop() === sid);

  const routes: Array<[string, string]> = [
    ["POST .../source-references", `${capPath(capr)}/source-references`],
    ["POST to the record", capPath(capr)],
  ];
  const retag = async (what: string, sid: string, tags: unknown[], expect: string[]) => {
    for (const [how, path] of routes) {
      const before = refFor(await capRead(`retag-before:${what}`, capr), sid);
      if (!before?.id) throw new Error(`No reference for ${what}; stopping.`);
      const u = await call(`retag:${what}:${how}`, "POST", path, { body: { childAndParentsRelationships: [{ sources: [{ id: before.id, description: descUrl(sid), tags }] }] } });
      const c = await capRead(`retag-after:${what}:${how}`, capr);
      const after = refFor(c, sid);
      const got = (after?.tags ?? []).map((t: any) => t.conclusionId).sort();
      const ok = JSON.stringify(got) === JSON.stringify([...expect].sort());
      say(`${what}, sent by the reference's id with ${how}: ${u.status}${why(u)}; references now ${refs(c)}; ${ok ? "the tags are now the ones sent" : "the tags are NOT the ones sent"}, reference id ${after?.id === before.id ? "kept" : `changed (${short(after?.id)})`}`);
      if (ok) return;
    }
  };
  await retag("the both-parents source cut to parent2's tag", both, [{ conclusionId: m2 }], [m2]);
  await retag("the untagged source tagged to parent1", none, [{ conclusionId: m1 }], [m1]);
}

/** A Residence with a date alone, sent as a custom fact labelled `Residence`, in a create and in an update. */
async function residence(state: State): Promise<void> {
  once(state, "residence");
  const shown = (p: any) => JSON.stringify((p?.facts ?? []).map((f: any) => [label(f.type), f.date?.original ?? null, f.place?.original ?? null]));
  const body = { personInfo: [{ treeId: state.treeId }], ...(person("Zzprobe Residence", "Aitestperson", "Male", [fact("Birth", "1820"), { type: "data:,Residence", date: { original: "1850" } }]) as object) };
  const c = await call("residence-create", "POST", "/platform/tree/persons", { body: { persons: [body] } });
  say(`a create carrying data:,Residence with a date alone: ${c.status}${why(c)}, id ${c.entityId}`);
  let pid = c.entityId;
  if (pid) {
    state.persons.residenceCustom = pid;
    saveState(state);
  } else {
    pid = await make(state, "residenceCustom", "Zzprobe Residence", [fact("Birth", "1820")]);
  }
  say(`read back: ${shown(await read("residence-created", pid))}`);
  const u = await update("residence-update", pid, { id: pid, facts: [{ type: "data:,Residence", date: { original: "1860" } }] });
  say(`an update adding data:,Residence with a date alone: ${u.status}${why(u)}; ${shown(await read("residence-updated", pid))}`);
}

/** A changed gender, and a name's prefix and suffix. */
async function genderAndParts(state: State): Promise<void> {
  once(state, "genderAndParts");
  const form = (prefix: string | undefined, suffix: string | undefined) => ({
    fullText: [prefix, "Zzprobe Parts Aitestperson", suffix].filter(Boolean).join(" "),
    parts: [
      ...(prefix ? [{ type: GXT + "Prefix", value: prefix }] : []),
      { type: GXT + "Given", value: "Zzprobe Parts" },
      { type: GXT + "Surname", value: "Aitestperson" },
      ...(suffix ? [{ type: GXT + "Suffix", value: suffix }] : []),
    ],
  });
  const parts = (p: any) => JSON.stringify((p?.names ?? []).map((n: any) => [short(n.id), (n.nameForms?.[0]?.parts ?? []).map((x: any) => `${label(x.type)}=${x.value}`), n.nameForms?.[0]?.fullText]));
  const pid = await make(state, "genderParts", "Zzprobe Parts", [fact("Birth", "1820")], {
    names: [{ type: GXT + "BirthName", preferred: true, nameForms: [form("Rev.", "Jr.")] }],
  });
  let p = await read("gp-start", pid);
  say(`a name created with a Prefix and a Suffix: ${parts(p)}; gender ${label(p?.gender?.type)} (id ${short(p?.gender?.id)})`);

  const g1 = await update("gp-gender", pid, { id: pid, gender: { type: GXT + "Female" } });
  p = await read("gp-gender-after", pid);
  say(`gender sent as Female with no id: ${g1.status}${why(g1)}; gender now ${label(p?.gender?.type)} (id ${short(p?.gender?.id)})`);
  if (label(p?.gender?.type) !== "Female" && p?.gender?.id) {
    const g2 = await update("gp-gender-id", pid, { id: pid, gender: { id: p.gender.id, type: GXT + "Female" } });
    p = await read("gp-gender-id-after", pid);
    say(`gender sent as Female with its id: ${g2.status}${why(g2)}; gender now ${label(p?.gender?.type)}`);
  }

  const name = (p?.names ?? [])[0];
  const n = await update("gp-name-change", pid, { id: pid, names: [{ id: name.id, type: name.type, preferred: true, nameForms: [form(undefined, "Sr.")] }] });
  p = await read("gp-name-after", pid);
  say(`the name sent again by its id with the Prefix gone and the Suffix Sr.: ${n.status}${why(n)}; ${parts(p)}`);
}

/** Removing a couple's fact, a note on a couple, and a source from a couple and from a child-and-parents record. */
async function relationshipRemovals(state: State): Promise<void> {
  once(state, "relationshipRemovals");
  const husband = await make(state, "rmHusband", "Zzprobe Rmhusband", [fact("Birth", "1800")]);
  const wife = await make(state, "rmWife", "Zzprobe Rmwife", [fact("Birth", "1802")], FEMALE);
  const child = await make(state, "rmChild", "Zzprobe Rmchild", [fact("Birth", "1825")]);
  const c = await call("rm-couple", "POST", "/platform/tree/relationships", {
    body: { relationships: [{ type: GXT + "Couple", person1: { resource: husband }, person2: { resource: wife }, facts: [fact("Marriage", "1824"), fact("Divorce", "1830")] }] },
  });
  say(`a couple with a Marriage and a Divorce: ${c.status}${why(c)}, id ${c.entityId}`);
  if (failed(c) || !c.entityId) return;
  const crid = c.entityId;
  state.couples.removals = crid;
  saveState(state);
  const couplePath = `/platform/tree/couple-relationships/${crid}`;
  const coupleFacts = async (step: string) => ((await call(step, "GET", couplePath)).json?.relationships?.[0]?.facts ?? []) as any[];

  let facts = await coupleFacts("rm-couple-read");
  const divorce = facts.find((f) => f.type === GXT + "Divorce");
  const delFact = await call("rm-couple-fact", "DELETE", `${couplePath}/conclusions/${divorce?.id}`, { reason: "probe: not divorced" });
  facts = await coupleFacts("rm-couple-read-after-fact");
  say(`DELETE ${"..."}/couple-relationships/{id}/conclusions/{the Divorce's id}: ${delFact.status}${why(delFact)}; the couple's facts now ${JSON.stringify(facts.map((f) => label(f.type)))}`);

  const note = await call("rm-couple-note", "POST", `${couplePath}/notes`, { media: GX, body: { relationships: [{ notes: [{ subject: "Engagement", text: "Date: 1823" }] }] } });
  const delNote = await call("rm-couple-note-delete", "DELETE", `${couplePath}/notes/${note.entityId}`, { media: GX, reason: "probe: not engaged" });
  const notes = await call("rm-couple-notes-after", "GET", `${couplePath}/notes`, { media: GX });
  say(`a couple note made (${note.status}) and DELETE .../couple-relationships/{id}/notes/{its id}: ${delNote.status}${why(delNote)}; notes now ${notes.status === 204 ? 0 : (notes.json?.relationships?.[0]?.notes ?? []).length}`);

  const s1 = await newSource(state, "Probe source on a couple");
  const at = await call("rm-couple-source", "POST", `${couplePath}/source-references`, { media: GX, body: { relationships: [{ sources: [{ description: descUrl(s1) }] }] } });
  const refs = async (step: string) => (await call(step, "GET", `${couplePath}/sources`, { media: GX })).json?.relationships?.[0]?.sources ?? [];
  const before = await refs("rm-couple-sources");
  const delRef = await call("rm-couple-source-delete", "DELETE", `${couplePath}/source-references/${before[0]?.id}`, { media: GX, reason: "probe: not this couple" });
  say(`a source attached to the couple (${at.status}) and DELETE .../couple-relationships/{id}/source-references/{reference id}: ${delRef.status}${why(delRef)}; references before ${before.length}, after ${(await refs("rm-couple-sources-after")).length}`);

  const capr = await newRecord(state, "removals", { child: { resource: child }, parent1: { resource: husband }, parent2: { resource: wife } });
  const s2 = await newSource(state, "Probe source on a child-and-parents record");
  const at2 = await call("rm-capr-source", "POST", `${capPath(capr)}/source-references`, { body: { childAndParentsRelationships: [{ sources: [{ description: descUrl(s2) }] }] } });
  const capRefs = async (step: string) => ((await capRead(step, capr))?.sources ?? []) as any[];
  const cb = await capRefs("rm-capr-sources");
  const delCap = await call("rm-capr-source-delete", "DELETE", `${capPath(capr)}/source-references/${cb[0]?.id}`, { reason: "probe: not this family" });
  say(`a source attached to the record (${at2.status}) and DELETE .../child-and-parents-relationships/{id}/source-references/{reference id}: ${delCap.status}${why(delCap)}; references before ${cb.length}, after ${(await capRefs("rm-capr-sources-after")).length}`);
}

/** Whether a removed relationship, a changed note and a merge each appear in the change list, naming the people they touched. */
async function changeKinds(state: State): Promise<void> {
  once(state, "changeKinds");
  const a = await make(state, "ckA", "Zzprobe Changea", [fact("Birth", "1800")]);
  const b = await make(state, "ckB", "Zzprobe Changeb", [fact("Birth", "1802")], FEMALE);
  const keep = await make(state, "ckKeep", "Zzprobe Changedup", [fact("Birth", "1830")]);
  const dup = await make(state, "ckDup", "Zzprobe Changedup", [fact("Birth", "1830"), fact("Burial", "1900")]);
  const who: Record<string, string> = { [a]: "A", [b]: "B", [keep]: "keep", [dup]: "duplicate" };
  const c = await call("ck-couple", "POST", "/platform/tree/relationships", { body: { relationships: [{ type: GXT + "Couple", person1: { resource: a }, person2: { resource: b } }] } });
  const n = await call("ck-note", "POST", `/platform/tree/persons/${a}/notes`, { media: GX, body: { persons: [{ notes: [{ subject: "Probe note", text: "first text" }] }] } });
  if (failed(c) || !c.entityId || !n.entityId) throw new Error("The couple or the note was not made.");

  let latest = 0;
  let next: string | undefined = `/platform/trees/${state.treeId}/changes`;
  while (next) {
    const page: any = (await call("ck-changes-before", "GET", next, { media: "application/json" })).json;
    for (const e of page?.entries ?? []) latest = Math.max(latest, typeof e.updated === "number" ? e.updated : 0);
    next = page?.links?.next?.href;
  }
  await sleep(2000);

  const rm = await call("ck-couple-delete", "DELETE", `/platform/tree/couple-relationships/${c.entityId}`, { reason: "probe: not a couple" });
  const ch = await call("ck-note-change", "POST", `/platform/tree/persons/${a}/notes/${n.entityId}`, { media: GX, body: { persons: [{ notes: [{ id: n.entityId, subject: "Probe note", text: "changed text" }] }] } });
  const analysis = (await call("ck-merge-analysis", "GET", `/platform/tree/persons/${keep}/merges/${dup}`)).json?.mergeAnalyses?.[0];
  const merge = await call("ck-merge", "POST", `/platform/tree/persons/${keep}/merges/${dup}`, {
    reason: "probe: same person",
    body: { merges: [{ resourcesToDelete: [], resourcesToCopy: analysis?.duplicateResources ?? [] }] },
  });
  say(`couple removed ${rm.status}, note changed ${ch.status}, duplicate merged into keep ${merge.status}${why(merge)}`);
  await sleep(5000);

  const after = (await call("ck-changes-after", "GET", `/platform/trees/${state.treeId}/changes?timestamp=${latest + 1}`, { media: "application/json" })).json?.entries ?? [];
  say(`${after.length} changes after the last one made before these three`);
  for (const e of after) {
    const persons = [...new Set(((e.content?.gedcomx?.persons ?? []) as any[]).map((p) => String(p.id).split(".")[0]))];
    const g: any = e.content?.gedcomx ?? {};
    const joined = [
      ...((g.relationships ?? []) as any[]).flatMap((r) => [refOf(r.person1), refOf(r.person2)]),
      ...((g["child-and-parents-relationships"] ?? []) as any[]).flatMap((r) => [refOf(r.child), refOf(r.parent1), refOf(r.parent2)]),
    ].filter((id): id is string => typeof id === "string");
    const ops = (e.changeInfo ?? []).map((ci: any) => `${String(ci.operation).split("/").pop()} ${String(ci.objectType).split("/").pop()}`);
    say(`  "${e.title}": ${JSON.stringify(ops)}; persons named ${JSON.stringify(persons.map((id) => who[id] ?? id))}; people a relationship names ${JSON.stringify([...new Set(joined)].map((id) => who[id] ?? id))}; content ${JSON.stringify(Object.keys(e.content?.gedcomx ?? {}))}`);
  }
}

/**
 * The preferred name changed by text, each name under its own id with its
 * `preferred` flag as it was: two names' texts and reasons swapped in one update;
 * then a new text in the preferred name and its old text as a new alternate, in
 * one update.
 */
async function nameSwap(state: State): Promise<void> {
  once(state, "nameSwap");
  const why2 = (r: string) => ({ attribution: { changeMessage: r } });
  const pid = await make(state, "nameSwap", "Zzprobe Namea", [fact("Birth", "1820")], {
    names: [
      { type: GXT + "BirthName", preferred: true, nameForms: nameForm("Zzprobe Namea"), ...why2("reason A") },
      { type: GXT + "AlsoKnownAs", preferred: false, nameForms: nameForm("Zzprobe Nameb"), ...why2("reason B") },
    ],
  });
  const shown = (p: any) =>
    JSON.stringify((p?.names ?? []).map((n: any) => [short(n.id), label(n.type), n.preferred === true, n.nameForms?.[0]?.fullText, n.attribution?.changeMessage ?? null]));
  let p = await read("swap-names-start", pid);
  say(`start [id, type, preferred, text, reason]: ${shown(p)}`);
  const a = (p?.names ?? []).find((n: any) => n.preferred === true);
  const b = (p?.names ?? []).find((n: any) => n.preferred !== true);
  if (!a || !b) throw new Error("The two names were not made; stopping.");

  const swap = await update("swap-names", pid, {
    id: pid,
    names: [
      { id: a.id, type: a.type, preferred: true, nameForms: nameForm("Zzprobe Nameb"), ...why2("reason B") },
      { id: b.id, type: b.type, preferred: false, nameForms: nameForm("Zzprobe Namea"), ...why2("reason A") },
    ],
  });
  p = await read("swap-names-after", pid);
  say(`the two texts and reasons swapped in one update, each under its own id, flags as they were: ${swap.status}${why(swap)}; ${shown(p)}`);
  say(`the update answered with names ${JSON.stringify((swap.json?.persons?.[0]?.names ?? []).map((n: any) => short(n.id)))}`);

  const fresh = await update("swap-names-new", pid, {
    id: pid,
    names: [
      { id: a.id, type: a.type, preferred: true, nameForms: nameForm("Zzprobe Namec"), ...why2("reason C") },
      { type: GXT + "AlsoKnownAs", preferred: false, nameForms: nameForm("Zzprobe Nameb"), ...why2("reason B") },
    ],
  });
  p = await read("swap-names-new-after", pid);
  say(`a new text in the preferred name and its old text as a new alternate, in one update: ${fresh.status}${why(fresh)}; ${shown(p)}`);
}

/** Each kind of DELETE sent a second time, as a resend after a lost answer would be. */
async function deleteTwice(state: State): Promise<void> {
  once(state, "deleteTwice");
  const pid = await make(state, "deleteTwice", "Zzprobe Deltwice", [fact("Birth", "1820"), fact("Occupation", "1850", undefined, "cooper")]);
  const wife = await make(state, "deleteTwiceWife", "Zzprobe Deltwicewife", [fact("Birth", "1822")], FEMALE);
  const gone = await make(state, "deleteTwiceGone", "Zzprobe Deltwicegone", [fact("Birth", "1823")]);
  const p = await read("del-start", pid);
  const occ = (p?.facts ?? []).find((f: any) => f.type === GXT + "Occupation");
  const note = await call("del-note", "POST", `/platform/tree/persons/${pid}/notes`, { media: GX, body: { persons: [{ notes: [{ subject: "Probe note", text: "to delete twice" }] }] } });
  const sid = await newSource(state, "Probe source to delete twice");
  await update("del-attach", pid, { id: pid, sources: [{ description: descUrl(sid) }] });
  const refs = (await read("del-refs", pid))?.sources ?? [];
  const couple = await call("del-couple", "POST", "/platform/tree/relationships", { body: { relationships: [{ type: GXT + "Couple", person1: { resource: pid }, person2: { resource: wife } }] } });
  const twice = async (what: string, path: string, media?: string) => {
    const first = await call(`del-1:${what}`, "DELETE", path, { reason: "probe: delete twice", ...(media ? { media } : {}) });
    const second = await call(`del-2:${what}`, "DELETE", path, { reason: "probe: delete twice", ...(media ? { media } : {}) });
    say(`${what}: first DELETE ${first.status}${why(first)}; second ${second.status}${why(second)}`);
  };
  await twice("a fact", `/platform/tree/persons/${pid}/conclusions/${occ?.id}`);
  await twice("a note", `/platform/tree/persons/${pid}/notes/${note.entityId}`, GX);
  await twice("a source reference", `/platform/tree/persons/${pid}/source-references/${refs[0]?.id}`, GX);
  await twice("a couple", `/platform/tree/couple-relationships/${couple.entityId}`);
  await twice("a person", `/platform/tree/persons/${gone}`);
}

/** The preferred-name swap of `nameSwap`, with each name's type moved with its text. */
async function nameTypeSwap(state: State): Promise<void> {
  once(state, "nameTypeSwap");
  const why2 = (r: string) => ({ attribution: { changeMessage: r } });
  const pid = await make(state, "nameTypeSwap", "Zzprobe Brown", [fact("Birth", "1820")], {
    names: [
      { type: GXT + "BirthName", preferred: true, nameForms: nameForm("Zzprobe Brown"), ...why2("reason birth") },
      { type: GXT + "MarriedName", preferred: false, nameForms: nameForm("Zzprobe Smith"), ...why2("reason married") },
    ],
  });
  const shown = (p: any) =>
    JSON.stringify((p?.names ?? []).map((n: any) => [short(n.id), label(n.type), n.preferred === true, n.nameForms?.[0]?.fullText, n.attribution?.changeMessage ?? null]));
  let p = await read("type-swap-start", pid);
  say(`start [id, type, preferred, text, reason]: ${shown(p)}`);
  const a = (p?.names ?? []).find((n: any) => n.preferred === true);
  const b = (p?.names ?? []).find((n: any) => n.preferred !== true);
  if (!a || !b) throw new Error("The two names were not made; stopping.");
  const swap = await update("type-swap", pid, {
    id: pid,
    names: [
      { id: a.id, type: b.type, preferred: true, nameForms: nameForm("Zzprobe Smith"), ...why2("reason married") },
      { id: b.id, type: a.type, preferred: false, nameForms: nameForm("Zzprobe Brown"), ...why2("reason birth") },
    ],
  });
  p = await read("type-swap-after", pid);
  say(`text, type and reason swapped in one update, each name under its own id with its flag as it was: ${swap.status}${why(swap)}; ${shown(p)}`);
}

/** Whether a note is reached only through its own person: person A's note changed, then deleted, under person B's path. */
async function noteCrossPerson(state: State): Promise<void> {
  once(state, "noteCrossPerson");
  const a = await make(state, "noteOwner", "Zzprobe Noteowner", [fact("Birth", "1820")]);
  const b = await make(state, "noteOther", "Zzprobe Noteother", [fact("Birth", "1821")]);
  const made = await call("cross-note", "POST", `/platform/tree/persons/${a}/notes`, { media: GX, body: { persons: [{ notes: [{ subject: "A's note", text: "first text" }] }] } });
  const nid = made.entityId;
  if (!nid) throw new Error("A's note was not made; stopping.");
  const notesOf = async (step: string, pid: string) => {
    const r = await call(step, "GET", `/platform/tree/persons/${pid}/notes`, { media: GX });
    return r.status === 204 ? [] : ((r.json?.persons?.[0]?.notes ?? []) as any[]).map((n: any) => [short(n.id), n.subject, n.text]);
  };
  say(`A's note made (${made.status}), id ${short(nid)}: A's notes ${JSON.stringify(await notesOf("cross-a-start", a))}, B's ${JSON.stringify(await notesOf("cross-b-start", b))}`);
  const change = await call("cross-change", "POST", `/platform/tree/persons/${b}/notes/${nid}`, { media: GX, body: { persons: [{ notes: [{ id: nid, subject: "A's note", text: "changed under B" }] }] } });
  say(`A's note changed under B's path: ${change.status}${why(change)}; A's notes ${JSON.stringify(await notesOf("cross-a-after-change", a))}, B's ${JSON.stringify(await notesOf("cross-b-after-change", b))}`);
  const del = await call("cross-delete", "DELETE", `/platform/tree/persons/${b}/notes/${nid}`, { media: GX, reason: "probe: another person's note" });
  say(`A's note deleted under B's path: ${del.status}${why(del)}; A's notes ${JSON.stringify(await notesOf("cross-a-after-delete", a))}, B's ${JSON.stringify(await notesOf("cross-b-after-delete", b))}`);
}

/**
 * A fact's type changed in place by its id, with the source tied to it re-tied to
 * follow: an Occupation made a Religion; an alternate Birth made the Birth when
 * the person has none; a Birth made a Christening; and an alternate promoted
 * over a main Birth in separate steps, each leaving the person whole.
 */
async function retypeInPlace(state: State): Promise<void> {
  once(state, "retype");
  const whole = (f: any, type: string) => ({
    id: f.id,
    type,
    ...(f.date?.original ? { date: { original: f.date.original } } : {}),
    ...(f.value ? { value: f.value } : {}),
  });
  const factsOf = (p: any) => JSON.stringify((p?.facts ?? []).map((f: any) => [short(f.id), label(f.type), f.date?.original ?? null, f.value ?? null]));
  const refsOf = (p: any) =>
    JSON.stringify((p?.sources ?? []).map((r: any) => [String(r.descriptionId ?? r.description).split("/").pop(), (r.tags ?? []).map((t: any) => (t.resource ? label(t.resource) : `id:${short(t.conclusionId)}`))]));
  const attach = async (step: string, pid: string, title: string, tags: unknown[]) => {
    const sid = await newSource(state, title);
    const a = await update(step, pid, { id: pid, sources: [{ description: descUrl(sid), tags }] });
    if (failed(a)) say(`${step}: attach ${a.status}${why(a)}`);
    return sid;
  };
  const retie = async (step: string, pid: string, sid: string, tags: unknown[]) => {
    const p = await read(`${step}-refs`, pid);
    const ref = (p?.sources ?? []).find((r: any) => String(r.descriptionId ?? r.description).split("/").pop() === sid);
    const u = await update(step, pid, { id: pid, sources: [{ id: ref?.id, description: descUrl(sid), tags }] });
    return u;
  };
  const of = (p: any, type: string) => (p?.facts ?? []).find((f: any) => f.type === type);

  // 1. Occupation -> Religion, in place.
  const a = await make(state, "retypeOcc", "Zzprobe Retypeocc", [fact("Birth", "1820"), fact("Occupation", "1850", undefined, "cooper")]);
  let p = await read("rt-a-start", a);
  const occ = of(p, GXT + "Occupation");
  await attach("rt-a-attach", a, "Probe source for an occupation", [{ conclusionId: occ.id }]);
  p = await read("rt-a-attached", a);
  say(`a: start facts ${factsOf(p)}; sources ${refsOf(p)}`);
  const u1 = await update("rt-a-retype", a, { id: a, facts: [whole(occ, GXT + "Religion")] });
  p = await read("rt-a-after", a);
  say(`a: the Occupation sent by its id as a Religion: ${u1.status}${why(u1)}; facts ${factsOf(p)}; sources ${refsOf(p)}`);

  // 2. Birth (alternate) -> Birth when the person has no Birth.
  const b = await make(state, "retypeAlt", "Zzprobe Retypealt", [fact(alternate("Birth"), "1821")]);
  p = await read("rt-b-start", b);
  const alt = of(p, alternate("Birth"));
  const sb = await attach("rt-b-attach", b, "Probe source for an alternate birth", [{ conclusionId: alt.id }]);
  p = await read("rt-b-attached", b);
  say(`b: start facts ${factsOf(p)}; sources ${refsOf(p)}`);
  const u2 = await update("rt-b-retype", b, { id: b, facts: [whole(alt, GXT + "Birth")] });
  p = await read("rt-b-after", b);
  say(`b: the alternate sent by its id as the Birth: ${u2.status}${why(u2)}; facts ${factsOf(p)}; sources ${refsOf(p)}`);
  const t2 = await retie("rt-b-retie", b, sb, [{ resource: GXT + "Birth" }]);
  p = await read("rt-b-retied", b);
  say(`b: its source re-tied by type to the Birth: ${t2.status}${why(t2)}; sources ${refsOf(p)}`);

  // 3. Birth -> Christening when the person has no Christening.
  const c = await make(state, "retypeVital", "Zzprobe Retypevital", [fact("Birth", "1820")]);
  p = await read("rt-c-start", c);
  const birth = of(p, GXT + "Birth");
  const sc = await attach("rt-c-attach", c, "Probe source for a birth", [{ resource: GXT + "Birth" }]);
  p = await read("rt-c-attached", c);
  say(`c: start facts ${factsOf(p)}; sources ${refsOf(p)}`);
  const u3 = await update("rt-c-retype", c, { id: c, facts: [whole(birth, GXT + "Christening")] });
  p = await read("rt-c-after", c);
  say(`c: the Birth sent by its id as a Christening: ${u3.status}${why(u3)}; facts ${factsOf(p)}; sources ${refsOf(p)}`);
  const t3 = await retie("rt-c-retie", c, sc, [{ resource: GXT + "Christening" }]);
  p = await read("rt-c-retied", c);
  say(`c: its source re-tied by type to the Christening: ${t3.status}${why(t3)}; sources ${refsOf(p)}`);

  // 4. An alternate promoted over a main Birth, in four separate writes.
  const d = await make(state, "retypePromote", "Zzprobe Retypepromote", [fact("Birth", "1820"), fact(alternate("Birth"), "1821")]);
  p = await read("rt-d-start", d);
  const main = of(p, GXT + "Birth");
  const other = of(p, alternate("Birth"));
  const sMain = await attach("rt-d-attach-main", d, "Probe source for the main birth", [{ resource: GXT + "Birth" }]);
  const sAlt = await attach("rt-d-attach-alt", d, "Probe source for the alternate birth", [{ conclusionId: other.id }]);
  p = await read("rt-d-attached", d);
  say(`d: start facts ${factsOf(p)}; sources ${refsOf(p)}`);
  const s1 = await update("rt-d-demote", d, { id: d, facts: [whole(main, alternate("Birth"))] });
  p = await read("rt-d-1", d);
  say(`d step 1, the main Birth sent by its id as an alternate: ${s1.status}${why(s1)}; facts ${factsOf(p)}; sources ${refsOf(p)}`);
  const s2 = await retie("rt-d-retie-main", d, sMain, [{ conclusionId: main.id }]);
  p = await read("rt-d-2", d);
  say(`d step 2, its source re-tied to it by id: ${s2.status}${why(s2)}; sources ${refsOf(p)}`);
  const s3 = await update("rt-d-promote", d, { id: d, facts: [whole(other, GXT + "Birth")] });
  p = await read("rt-d-3", d);
  say(`d step 3, the alternate sent by its id as the Birth: ${s3.status}${why(s3)}; facts ${factsOf(p)}; sources ${refsOf(p)}`);
  const s4 = await retie("rt-d-retie-alt", d, sAlt, [{ resource: GXT + "Birth" }]);
  p = await read("rt-d-4", d);
  say(`d step 4, its source re-tied by type to the Birth: ${s4.status}${why(s4)}; facts ${factsOf(p)}; sources ${refsOf(p)}`);
}

async function main(): Promise<void> {
  const state = loadState();
  if (!state.treeId) throw new Error("No probe tree recorded: run `probe-user-tree.ts setup` first.");
  const phase = process.argv[2];
  if (phase !== "ancestry" && phase !== "tools" && (await currentTree()) !== "GLOBAL") throw new Error("Family Tree is not the session's current tree; stopping before any write.");
  if (phase === "dates") await dates(state);
  else if (phase === "tools") await tools(state);
  else if (phase === "screen") await screen(state);
  else if (phase === "answers") await answers(state);
  else if (phase === "swap") await swap(state);
  else if (phase === "swapWhole") await swapWhole(state);
  else if (phase === "vitalValue") await vitalValue(state);
  else if (phase === "reasons") await reasons(state);
  else if (phase === "names") await names(state);
  else if (phase === "living") await living(state);
  else if (phase === "otherTree") await otherTree(state);
  else if (phase === "ancestry") await ancestry(state, process.argv[3]);
  else if (phase === "subtype") await subtype(state);
  else if (phase === "parentTag") await parentTag(state);
  else if (phase === "parentSlots") await parentSlots(state);
  else if (phase === "slotMarker") await slotMarker(state);
  else if (phase === "parentRetag") await parentRetag(state);
  else if (phase === "residence") await residence(state);
  else if (phase === "genderAndParts") await genderAndParts(state);
  else if (phase === "relationshipRemovals") await relationshipRemovals(state);
  else if (phase === "changeKinds") await changeKinds(state);
  else if (phase === "nameSwap") await nameSwap(state);
  else if (phase === "deleteTwice") await deleteTwice(state);
  else if (phase === "nameTypeSwap") await nameTypeSwap(state);
  else if (phase === "noteCrossPerson") await noteCrossPerson(state);
  else if (phase === "retype") await retypeInPlace(state);
  else throw new Error("Usage: probe-user-tree-save.ts dates|answers|swap|swapWhole|vitalValue|reasons|names|living|otherTree|tools|screen|ancestry <Family Tree person id>|subtype|parentTag|parentSlots|slotMarker|parentRetag|residence|genderAndParts|relationshipRemovals|changeKinds|nameSwap|deleteTwice|nameTypeSwap|noteCrossPerson|retype");
}

main().catch((e) => {
  console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
  process.exitCode = 1;
});
