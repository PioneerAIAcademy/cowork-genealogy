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
//   npx tsx dev/probe-user-tree-save.ts ancestry <Family Tree person id>   # Family Tree is only read
//
// Each phase sends its writes once: run again in the same tree, it stops before
// writing. Every create names the probe tree in its body, so the session stays
// on Family Tree. `tools` and `ancestry` alone switch the selection, and end on
// Family Tree. `otherTree` makes a second hidden tree and deletes it before it
// returns.

import { LOCAL } from "../src/auth/principal.js";
import { personPersonMatches, personRecordMatches } from "../src/tools/match-by-id.js";
import { personAncestorsTool } from "../src/tools/person-ancestors.js";
import { personQualityTool } from "../src/tools/person-quality.js";
import { personReadTool } from "../src/tools/person-read.js";
import { personWarningsTool } from "../src/tools/person-warnings.js";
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

async function main(): Promise<void> {
  const state = loadState();
  if (!state.treeId) throw new Error("No probe tree recorded: run `probe-user-tree.ts setup` first.");
  const phase = process.argv[2];
  if (phase !== "ancestry" && phase !== "tools" && (await currentTree()) !== "GLOBAL") throw new Error("Family Tree is not the session's current tree; stopping before any write.");
  if (phase === "dates") await dates(state);
  else if (phase === "tools") await tools(state);
  else if (phase === "answers") await answers(state);
  else if (phase === "swap") await swap(state);
  else if (phase === "swapWhole") await swapWhole(state);
  else if (phase === "vitalValue") await vitalValue(state);
  else if (phase === "reasons") await reasons(state);
  else if (phase === "names") await names(state);
  else if (phase === "living") await living(state);
  else if (phase === "otherTree") await otherTree(state);
  else if (phase === "ancestry") await ancestry(state, process.argv[3]);
  else throw new Error("Usage: probe-user-tree-save.ts dates|answers|swap|swapWhole|vitalValue|reasons|names|living|otherTree|tools|ancestry <Family Tree person id>");
}

main().catch((e) => {
  console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
  process.exitCode = 1;
});
