/**
 * Calls user_tree_find and user_tree_read live, and prints FamilySearch's own reads
 * beside each answer so the two can be compared: the person read by id (with its
 * source tags), `.../sources`, `.../notes`, and GET /platform/trees/current after
 * each call, which must name the tree the session started on.
 *
 * Usage:
 *   npx tsx dev/try-user-tree-read.ts [personId ...]
 *
 * With no ids it reads the people user_tree_find lists with no arguments (at most 5).
 * Writes nothing, but switches the session's current tree for the bulk read and
 * switches it back. Run it signed in (`login`) to an account with an AI Research tree.
 */
import { LOCAL } from "../src/auth/principal.js";
import { fsFetch } from "../src/utils/fs-fetch.js";
import { getSessionTree } from "../src/utils/session-tree.js";
import { userTreeFindTool } from "../src/tools/user-tree-find.js";
import { userTreeReadTool } from "../src/tools/user-tree-read.js";

const FS_API = "https://api.familysearch.org";
const GX = "application/x-gedcomx-v1+json";

async function raw(path: string, accept = GX): Promise<unknown> {
  const res = await fsFetch(LOCAL, `${FS_API}${path}`, { headers: { Accept: accept } });
  const text = await res.text();
  if (!text) return { status: res.status };
  try {
    return JSON.parse(text);
  } catch {
    return { status: res.status, text: text.slice(0, 500) };
  }
}

async function current(label: string, startedOn: { service: string; platform: unknown }): Promise<void> {
  const service = await getSessionTree(LOCAL);
  const platform = await raw("/platform/trees/current", "application/json");
  const back = service === startedOn.service && JSON.stringify(platform) === JSON.stringify(startedOn.platform);
  console.log(`\n== current tree after ${label}: service ${service}; platform ${JSON.stringify(platform)} -> ${back ? "back where it started" : "NOT where it started"}`);
  if (!back) process.exitCode = 1;
}

const show = (title: string, v: unknown): void => console.log(`\n== ${title}\n${JSON.stringify(v, null, 2)}`);

const startedOn = { service: await getSessionTree(LOCAL), platform: await raw("/platform/trees/current", "application/json") };
console.log(`== current tree before: service ${startedOn.service}; platform ${JSON.stringify(startedOn.platform)}`);

const found = await userTreeFindTool({}, LOCAL);
show("user_tree_find {}", found);
await current("user_tree_find", startedOn);

const ids = process.argv.slice(2).length ? process.argv.slice(2) : found.rows.slice(0, 5).map((r) => r.id);
if (ids.length === 0) {
  console.log("\nNothing to read: the tree has no people, or there is no AI Research tree.");
  process.exit(process.exitCode ?? 0);
}

for (const id of ids) {
  show(`user_tree_find {familyTreeId or name of ${id}} (by name)`, await userTreeFindTool({ name: found.rows.find((r) => r.id === id)?.name ?? id }, LOCAL).catch((e: Error) => e.message));
}
await current("user_tree_find by name", startedOn);

const read = await userTreeReadTool({ personIds: ids, includeCitations: true }, LOCAL);
show(`user_tree_read ${ids.join(",")}`, read);
await current("user_tree_read", startedOn);

for (const id of ids) {
  show(`raw person ${id}`, await raw(`/platform/tree/persons/${id}`));
  show(`raw sources ${id}`, await raw(`/platform/tree/persons/${id}/sources`));
  show(`raw notes ${id}`, await raw(`/platform/tree/persons/${id}/notes`));
}
await current("the raw reads", startedOn);
