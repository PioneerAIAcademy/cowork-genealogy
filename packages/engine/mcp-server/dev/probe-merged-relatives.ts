// Reads each tree person's status by HEAD: 301 and the survivor for one merged away.
// Recorded for `removedFromTree`: on LZ7C-JLQ the three merged duplicates answer 301.
import { LOCAL } from "../src/auth/principal.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";
import { fsFetch } from "../src/utils/fs-fetch.js";
import { TREE_PERSONS_BASE, TREE_PERSON_ACCEPT, classifyTreePersonStatus, extractPersonId } from "../src/utils/tree-person-status.js";
for (const pid of process.argv.slice(2)) {
  const t = Date.now();
  const res = await fsFetch(LOCAL, `${TREE_PERSONS_BASE}/${pid}`, { method: "HEAD", redirect: "manual", headers: { Accept: TREE_PERSON_ACCEPT, "User-Agent": BROWSER_USER_AGENT } } as RequestInit);
  console.log(pid, res.status, classifyTreePersonStatus(res), extractPersonId(res.headers.get("location") ?? "") ?? "", `${Date.now() - t}ms`);
}
