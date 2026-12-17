/**
 * Calls user_tree_find and user_tree_read live, and prints FamilySearch's own reads
 * beside each answer so the two can be compared: the person read by id (with its
 * source tags), `.../sources`, `.../notes`, and the session's current tree after
 * each call, which must be Family Tree: the session service says `PRIVATE` and
 * GET /platform/trees/current says `GLOBAL`.
 *
 * Usage:
 *   npx tsx dev/try-user-tree-read.ts [personId ...]
 *
 * With no ids it reads the people user_tree_find lists with no arguments (at most 5).
 * Give a saved person's id and the Family Tree id it was copied from to read the
 * saved person by each. Writes nothing; a bulk read selects the AI Research tree
 * and then Family Tree. Run it signed in (`login`) to an account with an AI
 * Research tree. Exits 1 when any call left Family Tree unselected.
 */
import { LOCAL } from "../src/auth/principal.js";
import { fsFetch } from "../src/utils/fs-fetch.js";
import { FAMILY_TREE, getSessionTree } from "../src/utils/session-tree.js";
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

/** Checks, after a call, that the session is on Family Tree by both readings. */
async function familyTreeSelected(label: string): Promise<void> {
  const service = await getSessionTree(LOCAL);
  const platform = (await raw("/platform/trees/current", "application/json")) as { trees?: Array<{ id?: string }> };
  const ok = service === FAMILY_TREE && platform.trees?.[0]?.id === "GLOBAL";
  console.log(
    `\n== current tree after ${label}: service ${service}; platform ${JSON.stringify(platform)} -> ` +
      (ok ? "Family Tree selected" : "NOT Family Tree"),
  );
  if (!ok) process.exitCode = 1;
}

const show = (title: string, v: unknown): void => console.log(`\n== ${title}\n${JSON.stringify(v, null, 2)}`);

console.log(`== current tree before: service ${await getSessionTree(LOCAL)}; platform ${JSON.stringify(await raw("/platform/trees/current", "application/json"))}`);

const found = await userTreeFindTool({}, LOCAL);
show("user_tree_find {}", found);
await familyTreeSelected("user_tree_find");

const ids = process.argv.slice(2).length ? process.argv.slice(2) : found.rows.slice(0, 5).map((r) => r.id);
if (ids.length === 0) {
  console.log("\nNothing to read: the tree has no people, or there is no AI Research tree.");
  process.exit(process.exitCode ?? 0);
}

for (const id of ids) {
  const row = found.rows.find((r) => r.id === id);
  // An id user_tree_find did not list may be a Family Tree id: look it up as one.
  const input = row ? { name: row.name } : { familyTreeId: id };
  show(`user_tree_find ${JSON.stringify(input)}`, await userTreeFindTool(input, LOCAL).catch((e: Error) => e.message));
}
await familyTreeSelected("user_tree_find by name or Family Tree id");

const read = await userTreeReadTool({ personIds: ids, includeCitations: true }, LOCAL);
show(`user_tree_read ${ids.join(",")}`, read);
await familyTreeSelected("user_tree_read");

for (const id of ids) {
  show(`user_tree_read ${id} alone`, await userTreeReadTool({ personIds: [id] }, LOCAL).catch((e: Error) => e.message));
  await familyTreeSelected(`user_tree_read ${id}`);
}

for (const id of ids) {
  show(`raw person ${id}`, await raw(`/platform/tree/persons/${id}`));
  show(`raw sources ${id}`, await raw(`/platform/tree/persons/${id}/sources`));
  show(`raw notes ${id}`, await raw(`/platform/tree/persons/${id}/notes`));
}
await familyTreeSelected("the raw reads");
