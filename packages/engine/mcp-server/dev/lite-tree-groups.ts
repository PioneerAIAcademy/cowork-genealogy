/**
 * The lite e2e runner's user-tree cleanup (docs/specs/e2e-test-spec.md §17.3).
 *
 * Each lite e2e run writes to a user tree of its own, named in its settings folder's
 * `config.json` (`userTreeName`). Deleting a tree's group deletes the tree
 * (`DELETE /platform/groups/{id}` answered 204 and the tree then 410, measured
 * 2026-12-08, `dev/probe-user-tree.ts`). The runner calls this script with `HOME` set
 * to the run's settings folder, so it signs in with the run's own copy of the
 * operator's tokens:
 *
 *   node node_modules/tsx/dist/cli.mjs dev/lite-tree-groups.ts list <prefix>
 *   node node_modules/tsx/dist/cli.mjs dev/lite-tree-groups.ts delete <name>...
 *
 * `list` prints a JSON array of the names of every group whose name starts with
 * `<prefix>`, itself a lite run's prefix. `delete` prints a JSON object, each name
 * mapped to "deleted", "absent" or the failure. It refuses, sending nothing, any name
 * that is not a lite run's: the researcher's own `AI Research` tree is never deleted.
 * Exit 0 when every delete landed or found nothing, 1 otherwise, 2 for a refused
 * command.
 */
import { LOCAL, type Principal } from "../src/auth/principal.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";
import { fsFetchWithTimeout } from "../src/utils/fs-fetch.js";
import { FS_API, FS_MEDIA, treeGet } from "../src/utils/user-tree.js";
import type { FSGroup } from "../src/types/user-tree.js";

/** Every lite run's tree name starts with this; the runner's `LITE_TREE_PREFIX`. */
export const LITE_TREE_PREFIX = "AI Research lite ";
const DELETE_TIMEOUT_MS = 60_000;
const LIST_BUDGET_MS = 60_000;
const REASON = "Lite e2e run cleanup: the run's own test tree";

/** True for a lite run's tree name and nothing else: never `AI Research` itself. */
export function isLiteTreeName(name: string): boolean {
  return name.startsWith(LITE_TREE_PREFIX) && name.length > LITE_TREE_PREFIX.length;
}

/** The researcher's groups whose name starts with `prefix`, a lite run's prefix. */
export async function liteGroups(principal: Principal, prefix: string): Promise<Array<{ id: string; name: string }>> {
  if (!isLiteTreeName(prefix) && prefix !== LITE_TREE_PREFIX) {
    throw new Error(`refused: ${JSON.stringify(prefix)} is not a lite run's tree prefix`);
  }
  const res = await treeGet(principal, "/platform/groups", FS_MEDIA, Date.now() + LIST_BUDGET_MS);
  if (res.status === 204) return [];
  if (!res.ok) throw new Error(`FamilySearch answered ${res.status} listing the groups`);
  const body = (await res.json()) as { groups?: FSGroup[] };
  return (body.groups ?? [])
    .filter((g) => typeof g.id === "string" && typeof g.name === "string" && g.name.startsWith(prefix))
    .map((g) => ({ id: g.id!, name: g.name! }));
}

/** Deletes every group named one of `names`. Throws, sending nothing, when any name is
 *  not a lite run's. */
export async function deleteLiteGroups(principal: Principal, names: string[]): Promise<Record<string, string>> {
  const refused = names.filter((n) => !isLiteTreeName(n));
  if (names.length === 0 || refused.length > 0) {
    throw new Error(`refused: not a lite run's tree name: ${JSON.stringify(refused)}`);
  }
  const groups = await liteGroups(principal, LITE_TREE_PREFIX);
  const out: Record<string, string> = {};
  for (const name of names) {
    const matches = groups.filter((g) => g.name === name);
    if (matches.length === 0) {
      out[name] = "absent";
      continue;
    }
    const failures: string[] = [];
    for (const g of matches) {
      const res = await fsFetchWithTimeout(
        principal,
        `${FS_API}/platform/groups/${encodeURIComponent(g.id)}`,
        { method: "DELETE", headers: { Accept: FS_MEDIA, "User-Agent": BROWSER_USER_AGENT, "X-Reason": REASON } },
        DELETE_TIMEOUT_MS,
      );
      if (res.status !== 204 && res.status !== 410 && res.status !== 404) failures.push(`${g.id}: ${res.status}`);
    }
    out[name] = failures.length === 0 ? "deleted" : `failed (${failures.join(", ")})`;
  }
  return out;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "list" && rest.length === 1) {
      console.log(JSON.stringify((await liteGroups(LOCAL, rest[0])).map((g) => g.name)));
      return 0;
    }
    if (cmd === "delete" && rest.length > 0) {
      const result = await deleteLiteGroups(LOCAL, rest);
      console.log(JSON.stringify(result));
      return Object.values(result).every((v) => v === "deleted" || v === "absent") ? 0 : 1;
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`lite-tree-groups: ${message}`);
    return message.startsWith("refused:") ? 2 : 1;
  }
  console.error("usage: lite-tree-groups.ts list <prefix> | delete <name>...");
  return 2;
}

if (process.argv[1]?.endsWith("lite-tree-groups.ts")) {
  process.exitCode = await main(process.argv.slice(2));
}
