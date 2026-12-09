// Does a person created `living: false` with no Death fact STAY deceased when a
// fact is later added, changed or removed? Run after `probe-user-tree-open.ts
// refused`, which makes the three people this reads (see probe-user-tree.ts).
//
//   npx tsx dev/probe-user-tree-living.ts
//
// `own` is separate and read-only: what Family Tree returns for the signed-in
// user's own LIVING person, raw and through `readPerson`. It prints counts and
// flags only, and writes nothing to the probe log: the person is real.
//
//   npx tsx dev/probe-user-tree-living.ts own

import { LOCAL } from "../src/auth/principal.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";
import { readPerson } from "../src/tools/person-read.js";
import { fsFetch } from "../src/utils/fs-fetch.js";
import { API, FS, call, fact, loadState } from "./probe-user-tree.js";

const GXT = "http://gedcomx.org/";

async function main(): Promise<void> {
  const state = loadState();
  const read = async (pid: string, step: string) => (await call(step, "GET", `/platform/tree/persons/${pid}`)).json?.persons?.[0];
  const say = (line: string) => console.log(`RESULT ${line}`);

  const a = state.persons["birth-only"];
  await call("add-fact", "POST", `/platform/tree/persons/${a}`, { body: { persons: [{ facts: [fact("Occupation", "1860", undefined, "Weaver")] }] } });
  let p = await read(a, "after-add");
  say(`birth-only person after an Occupation fact is added: living=${p?.living}`);
  const birth = (p?.facts ?? []).find((f: any) => f.type === GXT + "Birth");
  await call("change-fact", "POST", `/platform/tree/persons/${a}`, { body: { persons: [{ facts: [{ id: birth.id, type: birth.type, date: { original: "1833" } }] }] } });
  say(`after its Birth is changed: living=${(await read(a, "after-change"))?.living}`);
  const occ = ((await read(a, "before-delete"))?.facts ?? []).find((f: any) => f.type === GXT + "Occupation");
  await call("delete-fact", "DELETE", `/platform/tree/persons/${a}/conclusions/${occ.id}`, { reason: "probe" });
  say(`after the Occupation is deleted: living=${(await read(a, "after-delete"))?.living}`);

  const b = state.persons["burial-only"];
  const burial = ((await read(b, "burial-read"))?.facts ?? []).find((f: any) => f.type === GXT + "Burial");
  await call("delete-burial", "DELETE", `/platform/tree/persons/${b}/conclusions/${burial.id}`, { reason: "probe" });
  say(`burial-only person after its Burial is deleted: living=${(await read(b, "after-burial-delete"))?.living}`);

  const c = state.persons["no-facts"];
  await call("add-death", "POST", `/platform/tree/persons/${c}`, { body: { persons: [{ facts: [fact("Death", "1900")] }] } });
  const death = ((await read(c, "death-read"))?.facts ?? []).find((f: any) => f.type === GXT + "Death");
  await call("delete-death", "DELETE", `/platform/tree/persons/${c}/conclusions/${death.id}`, { reason: "probe" });
  say(`no-facts person after a Death is added and then deleted: living=${(await read(c, "after-death-delete"))?.living}`);
}

/** Read-only: the signed-in user's own living Family Tree person, raw and through `readPerson`. */
async function own(): Promise<void> {
  const say = (line: string) => console.log(`RESULT ${line}`);
  const headers = { Accept: FS, "User-Agent": BROWSER_USER_AGENT };
  const me = await fsFetch(LOCAL, `${API}/platform/users/current`, { headers });
  const pid: string | undefined = (await me.json())?.users?.[0]?.personId;
  if (!pid) return say(`users/current answered ${me.status} with no tree person`);
  const res = await fsFetch(LOCAL, `${API}/platform/tree/persons/${pid}?relatives=true`, { headers, redirect: "manual" });
  const body: any = res.status === 200 ? await res.json() : null;
  const persons: any[] = body?.persons ?? [];
  const self = persons.find((p) => p.id === pid);
  const named = (p: any) => Boolean(p?.names?.[0]?.nameForms?.[0]?.fullText);
  say(`raw read of the user's own person: ${res.status} living=${self?.living} named=${named(self)} facts=${(self?.facts ?? []).length}`);
  const others = persons.filter((p) => p.id !== pid);
  say(`relatives in that read: ${others.length}, living ${others.filter((p) => p.living).length}, living and named ${others.filter((p) => p.living && named(p)).length}`);
  const out = (await readPerson(pid, { relativeSources: false }, LOCAL)).result;
  const first = out.persons[0];
  say(`readPerson: living=${first?.living} named=${Boolean(first?.names?.[0]?.given || first?.names?.[0]?.surname)} facts=${(first?.facts ?? []).length} persons=${out.persons.length}`);
}

(process.argv[2] === "own" ? own() : main()).catch((e) => {
  console.error(`STOPPED: ${e instanceof Error ? e.stack : String(e)}`);
  process.exitCode = 1;
});
