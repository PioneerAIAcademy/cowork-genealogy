// The shipped stdio entrypoint: the .mcpb desktop extension and both eval
// harnesses fork `node build/index.js`. One desktop user per process, so every
// tool acts as the local principal — tokens and config live in
// ~/.familysearch-mcp. The dispatch chain itself is src/server.ts (createServer); the search-agent
// prototype's tool server is src/http.ts.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { LOCAL } from "./auth/principal.js";
import { createServer } from "./server.js";
import { restoreSwitchedSessionTrees } from "./utils/session-tree.js";

const server = createServer(LOCAL);
const transport = new StdioServerTransport();
await server.connect(transport);

// A server stopped mid-read would otherwise leave the tools' FamilySearch session
// on the tree a `user_tree_*` read selected, where every Family Tree read that
// follows comes back without facts; this selects Family Tree. A browser signed in
// apart from the tools is its own session (measured 2026-12-10).
let stopping = false;
const stop = (code: number) => {
  if (stopping) return;
  stopping = true;
  void restoreSwitchedSessionTrees().finally(() => process.exit(code));
};
process.once("SIGINT", () => stop(130));
process.once("SIGTERM", () => stop(143));
// Claude Desktop on Windows stops the extension by closing stdin and killing the
// process, with no signal. Restore then, without exiting: a client may close
// stdin after its last request and still read the answer, which a `user_tree_*`
// read cut short now gives as an error rather than a wrong one.
process.stdin.once("end", () => {
  void restoreSwitchedSessionTrees().catch(() => {});
});
