# Self-hosted remote MCP server: a limited beta

**Status:** Draft (2026-11-05). Now the lite connector's plan. The lite connector is deployed, and its acceptance run's three steps passed (issue #4963). What is open is gates 3 and 4's checks on the lite connector and the rest of what gate 2's run was to confirm (see Phase 4), the security reviews of E2, E3 and W4 (issue #4879), L1 (issue #4880) and FamilySearch's approval (P0.1). Shipped for the earlier beta: `project_list`'s desktop and worker halves (PR #3852), E1's one front door (PR #4225), S1, W1, W2 (users by FamilySearch id, 24-hour sessions with the chat off, single-use state, the redirect setting and the sign-in budget, PR #4292; Claude's authorization server and the door's 401, issue #3997, signed in live on `malachi` since 13 November), W3's viewer data, uploads, download, OpenRouter linking, the policy routes (their text is L1) and account data, E2's settings and the connector's `project_list`, E3's sign-in link and wording (issue #3995; it passed on `malachi` on 26 November with a session that had ended on its own), E4's process-wide and per-user limits, E5's direct reads (issue #4311; its live connector check is owed), the connector plugin build, the probe's reconnect flags, G5's capture wording (PR #4387), D1's stack, S2's block and delete targets, W4's plain pages (issue #4001), E5's fit for a connector (issue #3996), the MCP App's fold, first cards and case file, PR #4863's four (ranking for a connector caller, tool calls signed in at the end of `make malachi-check`, a build id that names the commit, and image reading seeded at first connect), G6's card lines (issue #4297; a card drew at a stop reached through the research skill on `malachi` on 26 November), and a refusal as an ordinary result for a connector caller (PR #4869; seen with no red box in claude.ai on 26 November). `malachi` runs the lite connector with the edge on: build `0.1.0+2026-12-13.a4787403`, deployed on 13 December from main's commit `a4787403`. The rest is listed under "Who builds what". The live sittings measured the reconnect design under "When a FamilySearch session ends" (P0.2 items 10 and 11). FamilySearch's approval, as any app on its API needs, comes before launch. **The lite connector (lead, 2026-12-01):** the beta serves the MCP-lite server (issues #4960 to #4963), added by its address with no plugin. It was deployed on 13 December, once the `old-server` tag existed; the tag holds the code `malachi` ran until then. See "The lite connector" below.

## The lite connector (lead, 2026-12-01)

The beta serves the MCP-lite server: one list of FamilySearch and reference tools, with no plugin, no skills, agents or hooks, and no stored project state (issue #4960). The `user_tree_*` tools keep the research in a tree of the researcher's own on FamilySearch, `AI Research`; no tool writes to Family Tree. A tester adds the connector by its address, `<PUBLIC_URL>/mcp`, in Claude, signs in with FamilySearch and sets Always allow. Nothing is installed. A tester who has the earlier plugin removes it, because it calls tools the server no longer has. The lite connector replaces the current one at the same address. The lead deploys it with `make malachi-deploy`, after `make malachi-backup`. It was first deployed on 13 December, once the `old-server` tag existed on origin. That tag holds the code `malachi` ran until then.

This file is the lite connector's plan. The parts that described the plugin stack it replaced are gone: the plugin, its research router and agents, the project tools, the MCP App cards and case file, and uploads. That code is at the `old-server` tag (`docs/old-server.md`). The Status line's list of what shipped, Phase 0's probe results, the Decisions table, gate 3's 2026-11-26 measurement and the timeline's past rows still name the plugin, its agents and hook, cards, projects, uploads or transcription: those are dated measurements and decisions of the earlier beta. Where anything here disagrees with this section, this section wins.

## What this is

- A limited beta of the research assistant as a remote MCP connector, for people the lead invites. They add the connector by its address in Claude and sign in with FamilySearch. Nothing is installed locally.
- Claude answers in the conversation. There is no browser viewer.
- It runs two of the three tiers in [the handoff plan](familysearch-handoff.md): the Python web tier with chat off, and the MCP tool server. There is no worker and no queue, because Claude runs in the user's own Claude app.
- The web tier serves sign-in, a few plain pages and the policies.
- It runs on the lead's server, `malachi`, in Docker, with Postgres and MinIO, reached through Tailscale Funnel.
- A demo comes first, when it is ready. The beta starts when this launches and ends when FamilySearch hosts the open beta on its platform. There are no fixed dates. When it ends, everything is deleted and nothing migrates.
- The beta's code is the handoff's code. Every remaining difference is listed under "Differences from the handoff", with its reason.
- The lead's remote-server agent builds the remote server. The team builds the rest from issues. Richard reviews every change to the handoff's code. Each change is additive and keeps the handoff's behavior as the default, except where the handoff's alignment section says.
- The lead does what needs his accounts, his server or GeneFun: FamilySearch's approval (P0.1), the sign-in redirect (P0.4), the live sittings, the policies (L1), every decision and the final deletion.

## Decisions (lead, 2026-10-25 to 2026-11-26)

These are the earlier beta's decisions, kept as dated records. Where one disagrees with the rest of this plan, the rest of the plan wins.

| Topic | Decision |
|---|---|
| Shape | Two of the handoff's tiers: the Python web tier, chat off, and the MCP tool server. No worker, queue or model gateway. |
| Host | `malachi`, in one standalone compose file, until FamilySearch hosts the open beta. |
| Database and storage | Postgres and MinIO in that compose stack, with their data under `/home/data`. |
| Data at rest | This is a beta, not production: nothing promises durability or encryption at rest, and `/home/data` is one unencrypted disk. FamilySearch tokens and OpenRouter keys are still encrypted by our code. Users are told not to store information about living people. |
| Schema | The handoff's numbered files in `apps/server/proto/sql/`, plus new numbered files for the beta's tables. One schema for both. |
| Sign-in | Claude's sign-in server lives in the web tier, on the Python MCP SDK's handlers, and shares one FamilySearch callback with browser sign-in. |
| Re-sign-in | Users sign in again when their FamilySearch session ends. Nothing refreshes a FamilySearch token on the server. |
| Tokens | One long connector token lifetime with no refresh token (lead, 2026-11-12). Sitting 2 held one for about 4 days. It lasts 30 days (lead, 2026-11-26). |
| Front door | One door on the tool server. Every caller presents our own token, and the door loads that user's stored FamilySearch token and OpenRouter key. |
| Projects | `projectPath` carries an id the server mints. The user who first writes to it owns it. |
| Testing and deploys | One server and no test server. Everyone tests their own branch in their own Claude account first: skills, agents and hooks through their own plugin on the connector, tools through the branch's `.mcpb` in a Cowork task with a folder, cards in `make viewer`'s tab. What exists only on the connector is first tried on this server, so only the lead deploys, backs up first, undoes a bad deploy by redeploying the previous commit, and deploys nothing during the demo or its rehearsals. A test server comes when an hour's breakage would hurt users the lead cannot message. Recipes: `DEVELOPMENT.md`, "Testing a change before it reaches anyone". |
| UI | MCP App cards and a case file, in one connector named exactly "Genealogy Research". |
| Surface | claude.ai and Desktop Chat are the primary surfaces, because project data lives on the server and nothing sits on the user's disk. Cowork is no longer tested. An ordinary chat runs the plugin's agents and hook, measured in P0.2 item 12; an Incognito chat runs neither, and what research it should offer is undecided. |
| Sign-up | Open (lead, 2026-12-13): anyone with the connector's address connects, and `GENEALOGY_MAX_USERS` can cap how many. Each user needs a FamilySearch account whose email no other user has. `make beta-block-user` refuses one user's cookie and connector token. |
| Web pages | Plain pages from the web tier. No SPA in the beta. |
| Uploads | Plain files, on a plain upload page: the original, plus a PDF's own text when the browser finds a text layer. Claude reads or transcribes them with existing tools. |
| Transcription | On a key the lead seeds per user with `make malachi-openrouter`. `OPENROUTER_LINKING_ENABLED` stays off, so only seeded users can transcribe. Until FamilySearch's approval is in, only the lead's own row is seeded. Users linking their own keys is kept for the open beta. There is no switch: all approvals come before launch. |
| Feedback | Users email the lead with the conversation pasted in, because the server stores only what the tools saved. `make malachi-export` pulls out their project. |
| Download | A zip of the project's files, linked from the signed-in page. |
| Retention | Everything is deleted when the beta ends, sign-ins and OpenRouter keys included. Nothing is migrated. |
| Settings | One env file on `malachi`, mode 600, outside the repo. |
| Limits | Per user, 4 calls at a time and a pause when FamilySearch answers 429. One shared FamilySearch budget and a transcription cap. A blocked user is refused at the door. |
| Plugin | None (lead, 2026-12-01). The connector is added by its address and nothing is installed. A tester who installed the earlier plugin removes it. This replaces the one-install decision of 2026-11-12. |
| Policies | A short privacy policy and terms from GeneFun, Inc., in place before the first invited user. |
| Other deployments | The desktop extension, the Fly-hosted alpha, the handoff's chat screens and Electron keep running through the demo, with fixes only and no new features. The lead decides again after it. |
| Older extensions | Not supported. The research router needs `project_list`; without it, the router says the genealogy tools are not connected and stops. |
| Client | The server stays client-neutral, so a second client can use it. |
| One server | The public connector server and the worker's tool server stay as close to identical as possible: one `createServer`, with any difference at the door or named in this plan. |

## What does not change

- The desktop extension (`.mcpb`), used by developers and genealogists.

## Architecture

Funnel sends `https://malachi.taild68f1b.ts.net/` to 127.0.0.1:8006, where an nginx edge is the only published service. `/wiki` and `/pop-stats` keep their own Funnel mappings and do not pass through the edge.

| Paths on the edge | Goes to |
|---|---|
| `/healthz` and `/api/health` (the deep checks) | A fixed 404 |
| `/mcp`, `/.well-known/oauth-protected-resource/mcp`, and `/img`, which the lite server does not serve | Tool server |
| Everything else: `/`, `/api/*`, `/auth/*`, `/.well-known/oauth-authorization-server`, `/authorize`, `/token`, the consent page, `/callback`, `/privacy`, `/terms`, `/livez` | Web tier |

**A connector tool call:**
1. **The token.** Claude sends our token to `/mcp`. The door looks up the token's sha256 in the connector token table. An unknown, expired or ended token, or a blocked user, gets 401 with `WWW-Authenticate`.
2. **The principal.** The door builds the `bearer` principal from the user's id and stored FamilySearch token, decrypted from the web tier's Fernet ciphertext.
3. **No project.** The door parses the body before the transport and refuses a batch. No tool takes a project, and the door binds no store.
4. **Dispatch.** The per-user cap applies, `createServer(principal)` dispatches, and one log line records the user, the tool and any FamilySearch status.

**Signing in.** Adding the connector sends the user through the web tier:
- the consent page names the client, links the policies and says everything is deleted when the beta ends;
- FamilySearch's PKCE flow returns to `/callback`;
- the callback admits the user, stores the FamilySearch token, and issues our code to Claude.

**When a FamilySearch session ends.** The connector stays alive:
- the door checks only our connector token, so tools that need no FamilySearch token keep working;
- a FamilySearch call answers 401, and the tool returns a message with a sign-in link, over HTTP 200;
- the user opens the link, signs in, and says "continue" in the same task. `store_grant` replaces the token, and the door reads it on the next call.

A 401 from the door itself brings up Claude's "Reconnect a connector to keep using it" card in the conversation: one click and a browser approval sign in again, and the open conversation continues (P0.2 item 11, seen in Desktop Chat). Even so, nothing answers 401 at the door because a FamilySearch session ended.

**Data.**
- **Postgres.** The web and tool tiers each use a DML-only role. `migrate` runs with the owner role and then grants that role its tables.
- **MinIO.** One bucket, on the compose network, with no published port.
- **Secrets.** Generated once into the env file and kept across deploys. Changing `FS_TOKEN_ENC_KEY` makes the door answer 401 to every user.

## Differences from the handoff

| Difference | Why |
|---|---|
| No worker, queue, model gateway or chat routes; the web tier runs with chat off. | Claude runs in the user's own Claude app and calls the tool server itself. |
| With chat off, sign-in asks for no `offline_access`, the callback stores no refresh token, and only the connector flow creates users. With chat on, all three work as today. | Nothing refreshes a FamilySearch token, and users sign up through Claude. |
| With chat off, the browser session lasts 24 hours, each sign-in consumes a single-use state record, and `/` serves a plain page. With chat on, all three stay as today. | A beta user starts from Claude, not from a web app. |
| One public tool-server path, not one reachable only from the worker. | The beta has no worker. |
| Docker compose on one server, with an nginx edge and an env file, where the handoff's platform has its own deploy, logging and secrets. | The limited beta runs on the lead's server. |
| MinIO instead of S3, with path-style addressing. | The store already takes an endpoint, and its conformance suite runs on MinIO. |
| The web tier budgets its own FamilySearch sign-in calls, off unless set. | No platform edge sits in front of it. |
| Keys seeded per user, not an operator key. | The door never hands a connector the operator's key. |
| Connector-only limits: Claude's per-call budgets, the shared FamilySearch budget, 4 calls at a time per user. | Only connector traffic shares one key and one address. |
| No token refresh. | Users sign in again when FamilySearch ends the session. |
| The final deletion, GeneFun's policies and the onboarding page. | A limited beta from GeneFun, Inc. |

## Phase 0: gates

**P0.1 Approval.** FamilySearch's approval is tracked privately and comes before launch. Give Richard the list under "Changes to the handoff's code".

**P0.2 The connector probe (issue #3529).** A dev-only server, `dev/probe-connector-server.ts`: stub tools under the real names and schemas, its own sign-in, no credentials and no store. Run it in a zellij pane on `malachi`, on the root slot, before the edge binds 8006.

| Item | Result so far |
|---|---|
| 1. Tool prefix | It comes only from the connector's name. Under "Genealogy Research", agents get their tools; under any other name they spawn with only `Read`. |
| 2. Agents and approvals | Agents work under that name, in claude.ai and Desktop Chat too. In Desktop Chat, "Always allow" chosen at a prompt does not save; set on the connector's page it does, and it reaches agents, new conversations, a Desktop restart and a reconnect. Connecting it again from the plugin's Connectors tab after deleting it resets approvals. Still to measure: whether the hook's `permissionDecision: "allow"` removes the prompt, and an org account. |
| 3. Hook | The `PreToolUse` hook fires on connector calls. |
| 4. Limits | Through Funnel, in Desktop Chat: a call times out after 230 s (120 s finished, 240 s did not). A 40,000-character result reaches the model whole; at 100,000 only a 2 KB preview does and the rest goes to a file the model reads with a shell; at 160,000 the model gets an error and the file. |
| 5. Tool delivery | Every advertised tool arrives on a fresh add. After a redeploy that changed 48 of 57 tool definitions and added 3 tools, a new chat at claude.ai listed the new tool and the new argument with the connector left in place, and no call prompted (2026-11-26, one account). An open chat was not tried. |
| 6. Sign-in | Recorded: Claude's client document, the `/authorize` and `/token` parameters, and that it accepts a grant with no refresh token. A sign-in started in one Claude account cannot finish in another (2026-11-26). The consent page's address, from a sign-in the first account started, was opened in a second browser signed in to a different Claude account and a different FamilySearch account. Our server issued a code as it must; Claude answered "Account mismatch" at `/settings/mcp/auth_mismatch`, never asked `/token`, and the first account stayed not connected. |
| 7. Folder access | `Read` cannot see the project folder. `search-images` and `search-hints` reach staged results through `sidecar_read` on the connector (2026-11-08), which asks for approval like any tool. |
| 8. Updates | On one account, removing the plugin and uploading a newer zip works (2026-11-26); which chats then run the new one was not recorded. On a second account, a Team account whose owner uploaded privately, the one-install zip 0.1.0 was removed and 0.1.1 uploaded (2026-11-26): after the removal the connector was still listed and connected, the new plugin's Connectors section showed it connected with no new sign-in, and the three group controls still read "Always allow". That account had a hand-added connector of the same name and address before the plugin, so whether a connector the plugin alone brought survives its removal is not measured. |
| 9. PDF text | Not measured: three real browser-saved Ancestry captures through pdf.js. |
| 10. Reconnect | With a live connector token and an expired FamilySearch session, the tools stay, the message and its link reach the user unchanged from the main thread, from an agent and in a new conversation, and "continue" works in the same conversation on the same token. The link is not clickable in a Desktop Chat reply, even in plain prose. Once, in Desktop 5.1231, Claude told the user to open it only if the address was their own server, partly because the stub's answers looked like a test connector. On the real server (2026-11-26, claude.ai): `auth_status` said `loggedIn: false` with the link, the user signed in at it, and the same chat then ran a record search with no new connector sign-in. On a second account, a day after its first sign-in (2026-11-27, claude.ai): a record search inside the search agent failed with a red row, the reply gave the link and asked for "continue", and after sign-in at the link "continue" ran the search in the same chat. Signing in at familysearch.org itself, not at the link, left the connector signed out; the next reply said so and gave the link again. |
| 11. Long token | Holds: a token with no refresh token worked about 4 days later, through idle days and a Desktop update, in the open conversation and a new one. Claude sends an expired token, so the door decides expiry. When a token dies, a "Reconnect a connector to keep using it" card appears in the conversation (seen in Desktop Chat, 5.1231); one click and a browser approval sign in again, and the open conversation continues with its approvals kept. With a refresh token, Claude refreshes silently, in the open conversation, in an agent and in a new one. |
| 12. Surfaces | An ordinary chat at claude.ai or in Desktop is a cloud session from its first call (`CLAUDE_CODE_ENTRYPOINT=remote_cowork`), with the account's plugins synced, so the plugin's agents spawn on the first message (3 of 3 at claude.ai) and the hook binds; no conversation moved. An Incognito chat at claude.ai is a plain chat: no shell, no `Agent` tool and no hook, and the research skill declines. Cards draw on all three and in the iPhone app, which lists the connector but shows no plugin. |
| 13. Door refusals | Measured; the MCP App record's **Door refusals** block has each cell. A 400 keeps our message. On a 403 the host replaces it everywhere, and it reads as a firewall block. On a 503 the model's path drops it, while the card's call keeps it inside the error string. The connector works afterwards with no new sign-in. So on the connector path a `tools/call` refused for someone else's project, or by a failed lookup, is a tool error carrying our message (lead, 2026-11-12); a request with no tool call keeps its 403 or 503, a 400 is unchanged, and 401 stays HTTP. |
| 14. One install | Works. Connected from the plugin's Connectors tab, the `.mcp.json` server becomes an ordinary account connector (Web, Custom): it keeps the `mcp__Genealogy_Research__` names, agents spawn and cards draw at claude.ai and in Desktop Chat, one connection covers every surface including the phone, and it has the usual connector switch, which stays off in new conversations until switched back on. claude.ai labels its card rows "Unverified" (tooltip: "Custom · Not verified by Anthropic" and the host); Desktop shows no badge, and a hand-added connector showed none at claude.ai on 2026-11-08, so the cause is not separated from a claude.ai change. After the old connector was deleted, connecting through the plugin at the same URL kept its sign-in, so the real connector's first connection must show a fresh one. |
| 15. Server instructions | They are not in the model's context before a conversation's first tool call on any surface, and it has them after that. In Incognito the host attached them to the first tool result, and the model once withheld them as embedded text. A first research message calls `project_list` first at claude.ai and in Desktop Chat; in Incognito the research request called nothing, while the plan request called `project_list` first. A rule carried in a tool's answer only reaches a model that calls that tool. |

**When each runs:** sitting 1 ran on 2026-11-08 and sitting 2 on 2026-11-12, in Claude
Desktop 4.23118 and 5.1231. Items 6, 8 and 9 run before the first invited user.

**Done when:** each item has a recorded result in a comment on issue #3529.

**P0.3 The stack on `malachi`.** See D1.

**Done when:** `make malachi-check EDGE=off REACH=1` passes on `malachi`, and by hand, from the tools container with `BROWSER_USER_AGENT`, FamilySearch's hosts answer and an invalid code posted to ident's token endpoint gets FamilySearch's `invalid_grant`, not an Imperva block.

**P0.4 The sign-in redirect.** `FS_REDIRECT_URI` (W2) names it, the public URL plus `/callback` by default. Tracked privately, as P0.1 is.

**Done when:** a FamilySearch account signs in, and FamilySearch accepts an authorize request with no scope. Both hold on `malachi` since 13 November.

## Phase 1: shared code

### The tool server (`packages/engine/mcp-server`)

**E1 One front door.** Shipped in PR #4225.

**E3 Sign-in link and wording (issue #3995).**
- **No ending step.** Nothing ends a connector token because of a FamilySearch 401.
- **The message.** A connector branch in `rejectedTokenMessage` gives a link to `<webPublicUrl>/auth/familysearch/login`, addressed to the user, with no stop order.
- **`login` and `logout`** are worded by `principal.surface`, and `login` returns the same link.
- **`auth_status`,** for connector callers, reports the account id, checks the session with a `GET /platform/users/current`, and carries `signInUrl` when the session has ended.
- **Sites that missed the message when E3 began:** `collections_search`'s bare 401, `match-by-id`'s 403 wording, and `rank_search_matches`, which rethrew a connector caller's rejected token from its attachments step.
- **Done when:** tests pin each wording, and a dead token gives the link at every site above.

**E4 Limits.**
- **Process-wide:** shipped, off unless set.
- **Per user, for connector callers:** shipped (issue #3999). 4 calls at a time, and a pause for `Retry-After` when FamilySearch answers 429. A call over the cap waits; it is not refused.
- **Blocking:** shipped. `blocked_at` is checked at the door.
- **Done when:** one user's limits leave another's untouched, a planted 429 pauses only its user, and 12 parallel calls from one user all complete, with no more than 4 running at once.

**E5 Fit for a connector (issue #3996).**
- **`image_read`** serves connector callers too (`docs/specs/image-read-spec.md`).
- **The image cap** is keyed per user, so a connector call that names no project cannot spend a film's cap for everyone.
- **`TRANSCRIPTION_ENABLED` goes,** with its plumbing and its line in the handoff's step 9.
- **Done when:** tests pin the per-user cap, and `git grep -E 'TRANSCRIPTION_ENABLED|transcriptionEnabled' -- ':!docs/plan/self-hosted-mcp-beta.md'` returns nothing.

### The web tier (`apps/server/proto/web`)

**W1 Settings for the beta.** Shipped: the chat switch, admission (open; `GENEALOGY_MAX_USERS` stays unset), `/livez`, a checked connection pool and the TLS root.

**W2 Sign-in.**
- **Users** are keyed by FamilySearch id, with a unique index. Email stays required and unique: an identity with no email, or with one another user has, is refused with a message.
- **The browser session** stays the `wb_session` cookie. With chat off it lasts 24 hours; with chat on, 30 days, as today. `/auth/logout` ends it on the server, with every other session the user holds and their connector tokens, so signing out also disconnects Claude until the user reconnects, from the Reconnect card in the conversation or under Settings → Plugins.
- **Requests:**
  - the consent POST needs a same-origin `Origin`, and a missing or null `Origin` is refused there;
  - `/token` takes no `Origin` check, because it carries no cookie and the code and the PKCE verifier authenticate it;
  - other cookie routes keep `SameSite=Lax`, as today.
- **The FamilySearch redirect URI** defaults to `<public URL>/callback`, and `FS_REDIRECT_URI` overrides it.
- **Claude's authorization server (issue #3997)** runs on the Python MCP SDK's `/authorize` and `/token` handlers (`create_auth_routes`, with `mcp` added to `proto-web`). `OAUTH_ISSUER` on the web tier turns it on, and the tier refuses to start unless that equals `PUBLIC_URL`, with FamilySearch sign-in on and chat off:
  - **Metadata:** our own, advertising client metadata documents, `none` and `S256`, with no registration or revocation endpoint. The issuer is one setting, printed byte for byte the same by both tiers' metadata.
  - **Clients:** `/authorize` checks a fixed allowlist of Claude's client documents, recorded in P0.2: one client id and its one redirect. Each entry sets `token_endpoint_auth_method` none and the advertised scope.
  - **Refresh:** no refresh token is issued, and the metadata advertises `authorization_code` only. A refresh request answers `invalid_grant`, the code that sends a client back to `/authorize`: Claude may still hold a refresh token from an earlier server at the same URL (P0.2 item 14).
  - **Consent:** the consent page names the client and its redirect host, says to continue only if the user just clicked Connect in Claude, links the policies, says everything is deleted when the beta ends, records the terms acceptance and refuses framing.
  - **Codes and tokens:** stored only as hashes, and the code is deleted when it is exchanged. One constant sets the token's lifetime.
  - **The door's 401** names the metadata and the scope, and says `error="invalid_token"` when a token was sent and refused, as the probe did.
- **One callback** serves both flows, told apart by the signed state cookie. With chat off, it consumes the single-use state record before it calls FamilySearch; with chat on, the signed state cookie alone guards it, as today. It stores the FamilySearch token, encrypted with Fernet as today. With chat off it creates a user only in the connector flow, with the terms accepted. A plain browser sign-in by an existing user replaces their FamilySearch token and leaves their connector token alone. It refuses a blocked user.
- **FamilySearch budget (issue #3992),** off unless set: the code exchange and the identity read share one small process-wide budget. A missing, mismatched or used state is refused without touching it. Past the budget, the callback answers 503 "busy, try again" with the state intact.
- **Done when:**
  - a test drives the connector flow against a fake FamilySearch, replaying the parameters P0.2 recorded: authorize, consent, callback, token, and a tool call through the tools tier;
  - a `/token` request with no `Origin` succeeds;
  - a replayed callback, a used code and a cross-site consent POST are each refused;
  - with the budget set, a callback whose state is missing, mismatched or used leaves the budget untouched;
  - the metadata carries the client-document flag and no registration endpoint, and a client off the allowlist is refused;
  - the web tier's issuer equals the tools tier's `authorization_servers[0]`, byte for byte;
  - with chat off, an existing user's plain browser sign-in replaces the FamilySearch token, leaves the connector token unchanged, and the next tool call uses the new token;
  - after `/auth/logout`, a tool call with that user's connector token gets 401 from the tools tier.
- **Owed at the first deploy, by hand,** because no test reaches Claude's own client:
  1. the consent page's Agree button answers 303 in a real browser, not 403;
  2. the first connection shows a fresh sign-in (`/authorize`, then a token), though Claude may first send a refresh token an earlier server at this URL issued;
  3. a dead token at the door brings up Claude's Reconnect card;
  4. a sign-in started in one Claude account cannot be finished in a browser signed in to another (P0.2 item 6, and launch gate 4).

**W3 Account and policy routes.** Shipped: the policy routes, and the account data with its deletion code. The earlier beta's project routes (uploads, the download and the viewer data) and OpenRouter linking are still in the tier. No tool reaches them: only W4's list of earlier projects links their downloads, and uploads and linking are off on `malachi`.

**W4 Plain pages (issue #4001).** Server-rendered pages with chat off, following `policies.py`:
- **`/`, signed out:** the onboarding steps in D4.
- **`/`, signed in:** the FamilySearch account's name, "go back to Claude and say continue", the account id and deletion code, and, only when the user has projects from the earlier beta, those projects with download links, so they can keep them.
- **OpenRouter link and unlink,** shown only when linking is on.
- **Done when:** the done-when list on issue #4001 passes.

### Schema and deletion

**S1 Schema.** Shipped: numbered files from 016.

**S2 Deleting and blocking one user.** Shipped: `make beta-block-user ACCOUNT=<id>` sets `blocked_at` and `sessions_revoked_at`. `make beta-delete-user ACCOUNT=<id> CODE=<deletion code>` refuses a wrong code, and otherwise prints what it would delete; with `CONFIRM=yes` it deletes the user's rows, objects and exports, and says that a backup already taken keeps them. Both run in the web image on `malachi` (`apps/server/proto/malachi/user_admin.py`).

## Phase 3: release and operations

**D1 The stack.** `apps/server/proto/malachi/`: a standalone compose file, nginx, an env template and `malachi.sh`.
- **Services:** postgres, minio, minio-init, migrate, web, tools and edge. Only the edge publishes, on 127.0.0.1:8006, and it starts last, because that port is public the moment it listens.
- **Data:** under `DATA_DIR`, `/home/data/genealogy-beta` on `malachi`.
- **Roles:** `dml_role.py`, in the `migrate` one-shot, creates the DML-only role.
- **DNS:** `tools` names public resolvers. The host's resolver gives the tailnet address, whose listener refuses a container, and public DNS gives the Funnel relay.
- **Off by default:** `OPENROUTER_LINKING_ENABLED` always, `UPLOADS_ENABLED`, and `OPENROUTER_SEED_AT_CONNECT`. On `malachi` seeding is on (lead, 2026-11-26) and uploads are off, because no tool reads an upload on the lite server. With seeding on, a user the connector's consent creates gets the env file's `OPENROUTER_SEED_KEY` on their row, with no `make malachi-openrouter` run.
- **Settings:** compose sets `WEB_PUBLIC_URL` from `PUBLIC_URL`. W2's redirect and budget settings, `FS_REDIRECT_URI` and `GENEALOGY_SIGNIN_CALLS_PER_MINUTE`, are in compose and the env template, unset by default. On `malachi` neither budget is set; the alpha sets no budget either (lead, 2026-11-26).
- **Make targets:** `malachi-up`, `-check`, `-logs`, `-deploy REF=<sha>`, `-backup`, `-restore-check`, `-restore`, `-export`, `-openrouter EMAIL=`, `-prune`, `-down`, `-wipe` and `-rehearsal`; `beta-block-user ACCOUNT=` and `beta-delete-user ACCOUNT= CODE= [CONFIRM=yes]`.
- **Never** run `tailscale serve reset`, `tailscale funnel --https=443 off` or `make proto-up` with defaults on `malachi`, and do not reboot it for a test: `/wiki` and `/pop-stats` are production ingress for every installed `.mcpb`.

**D2 Monitoring (issue #4867).** Before invited users: a scheduled `make malachi-check` that emails the lead, and logs that survive a redeploy. The check already ends with tool calls signed in as one user (`CHECK_EMAIL`). The per-call log line ties a call to a user. `make malachi-backup` runs by hand, before each deploy, and nothing schedules it. The limited beta does not need scheduled backups (lead, 2026-11-26); issue #4881, in the icebox, holds them for the move off `malachi`.

**Done when:** stopping `tools` emails the lead, and yesterday's `ev=tool_call` lines survive a redeploy.

**D3 Release.** `make malachi-deploy REF=<sha>` deploys one commit, after `make malachi-backup`. Web and tools come from that commit, and there is no plugin zip. Freeze tool schemas before the acceptance run. In the one redeploy measured, a new chat took the changed definitions with the connector left in place and approvals held (P0.2 item 5). After each deploy, run one record search in Claude: the signed-in calls in `make malachi-check` reach no search. The lite connector was first deployed on 13 December, once the `old-server` tag existed on origin. A rollback is `make malachi-deploy REF=<previous sha>`, and a tester who removed the plugin would need it again.

**D4 Onboarding page.** A note above the steps is for a tester of the earlier beta: remove its plugin first (Settings, then Plugins, then open the plugin and remove it), because it calls tools the server no longer has, and start a new chat.
1. In Claude, open Settings, then Plugins, then Browse plugins, choose Add, then Add custom connector. Name it `Genealogy Research` and enter the connector address, `<PUBLIC_URL>/mcp`. Keep the OAuth client on "Use Claude's published identity", the only one the server accepts. If `Genealogy Research` is already listed, keep it.
2. Connect it and sign in. That one connection covers claude.ai and Desktop.
3. In Settings, then Plugins, open `Genealogy Research` and set each of its tool groups to "Always allow" (lead, 2026-11-26). Chosen at a prompt in Desktop Chat it is not saved.

The signed-out page gives the note and these three steps, then its own sign-in link: connecting from Claude creates the account, so the page's sign-in is not a step. With no `OAUTH_ISSUER` the tier serves no connector, and step 1 says the connector address is not configured instead of giving one.

The page also says:
- **Where research runs:** an ordinary chat at claude.ai or in Claude Desktop. The server keeps no research: Claude keeps it in a tree named AI Research in the tester's own FamilySearch account.
- **Any Claude plan works:** on a Free plan the connector must be the one custom connector.
- **Living people:** do not store information about living people.
- **This is a beta:** the AI Research tree is public on FamilySearch, with its living people hidden from everyone but the tester. Don't rename it: the next chat would start a new one.
- **No desktop extension** on that Claude account: turn it off under Settings → Desktop app → Extensions on each computer, or use a second Claude account.
- **Signing in again:** when FamilySearch ends a session, the tool's message gives a sign-in link; sign in, then say "continue" and the call that failed runs again. In Desktop Chat the link is plain text and needs copying into a browser. When the connector token itself expires, Desktop Chat shows a "Reconnect a connector to keep using it" card in the conversation: click Reconnect, approve in the browser, and carry on. claude.ai and the phone were not tested.
- **Feedback:** where to email it, with the conversation pasted in.
- **Team and Enterprise plans:** an Owner or Primary Owner adds the connector under Organization settings, then Connectors (Add, then Custom, then Web). Each person then opens Settings, then Plugins, finds it and chooses Connect. Not measured on an organization account.

**L1 Policies (issue #4880, in the icebox until the lead has the text).** A short privacy policy and terms, published by GeneFun, Inc. at `/privacy` and `/terms`, accepted on the consent page.

The privacy policy covers:
- what is collected, and why;
- where it is stored: on the lead's server, with no promise of durability or encryption at rest;
- who receives it: Anthropic, OpenRouter and Google for transcription, FamilySearch, Wikipedia, and our wiki and population host;
- that the lead may read a user's project when they write in, and may turn a case into a public test with living people removed;
- that everything is deleted when the beta ends, how to ask for deletion sooner, and that a deletion does not reach a backup already taken.

The terms say:
- this is a beta, with no warranty and no promise that work survives;
- users do not store information about living people;
- what acceptable use is;
- FamilySearch's terms apply to FamilySearch content.

A public text or unit test drawn from a report names no account id or anyone who may be living, and quotes the user only as far as the fix needs.

**Done when:** neither page in `apps/server/proto/web/policies.py` says Placeholder, and neither promises durability or encryption at rest.

## Phase 4: launch gates

The first invited user waits for all of these. The target is that every gate passes during December (lead, 2026-11-26). Each gate names its issue. The gates that come last are in the icebox until the rest is done: the security reviews and the text the lead supplies.

1. **Security reviews** as each item merges: E2, E3, W2 and W4, with `/security-review` and `/review`. `/code-review ultra` runs only where one of those calls for it (lead, 2026-11-12). W2 had its `/security-review` before merge; E2, E3 and W4 are issue #4879, in the icebox until the first invited user is near.
2. **The acceptance run (issue #4963, after the lite deploy),** with a Claude account that has no plugin and any FamilySearch account, in claude.ai chat:
   1. add the connector by its address, connect it and sign in;
   2. answer a question using `record_search`, `record_read` and `image_read`;
   3. record the session and the commit (`auth_status` reports the build id, which names it).

   The run also confirms what the onboarding page says and nothing measured has settled: the Settings, then Plugins, labels; whether a connector the earlier plugin alone brought survives removing that plugin; how many tool groups the lite list shows; the OAuth client labels; the Team and Enterprise path; and whether an open chat takes the new tool list.

   The run on 14 December (issue #4963) did steps 1 to 3 in Claude Desktop, in Auto mode, on a Team plan account with no plugin. Its organization had already added the connector by its address, so the run confirmed the Team path's member side and its labels: Settings, then Plugins, listed Genealogy Research tagged Custom, from the organization, with Connect, and on the connector's Permissions tab the run set the Read-only tools group to Always allow. It checked nothing else on the list above: adding the connector through Browse plugins, the OAuth client labels, how many tool groups the lite list shows, whether a connector the earlier plugin alone brought survives removing that plugin, and whether an open chat takes the new tool list.
3. **Approvals (settled by the acceptance run in gate 2).** After "Always allow" once per tool group, a call to that tool does not prompt, in the same chat or a new one. If it prompts, launch waits for a fix. Measured (P0.2 item 2): set on the connector's page it holds; chosen at a prompt in Desktop Chat it does not save. D4 tells users to set it on the page (lead, 2026-11-26). The page has no single control: it has three group controls, Interactive, Read-only and Other. With all three set on a new account (2026-11-26), three first turns in new chats ran 47 tool calls, 42 of them in agents, with no prompt. The 14 December run did not settle it: it ran in Auto mode, where Claude may call a tool set to Needs approval without asking, as the connector's Permissions tab says, so its calls not prompting show nothing about Always allow.
4. **FamilySearch's approval** is in, and the cross-account sign-in test (P0.2 item 6) has passed, as it did on 26 November.
5. **What users rely on is done:** E3, E4's per-user limits, S2, D2 and L1. L1, with the feedback address on the pages, is issue #4880, still open. D2's issue #4867 is closed, and the rest are done. One more was due before invited users and is not a gate: routine answers shown as red errors (issue #4865, closed).

## Ending the beta

When FamilySearch hosts the open beta:
1. Tell the users, and give those with projects from the earlier beta time to download them.
2. Tell users to remove the connector, and the earlier plugin if they still have it.
3. Stop the edge, then run `make malachi-wipe CONFIRM=yes`, and delete the backups, the env file, D2's logs and any exports the lead kept.
4. Delete the emailed reports, and any public text that names a user.

## Changes to the handoff's code

Each of these is additive and keeps the handoff's behavior as the default, except where the handoff's alignment section says. Before each one, check for open PRs on the same files, keep the PR small, and ask Richard to review it. Each change also lists its new settings in the handoff plan's step 9 or 15, unset there.
- **Done:** W1; W2 and W4 in the web tier, `apps/server/proto/web/` (with chat off, sign-in asks for no `offline_access` and the callback stores no refresh token; chat on stays the default); W3's routes; E1, E3, E4's process-wide and per-user limits, and E5 in the tool server, `packages/engine/mcp-server/`; S1's schema files.
- **Dependencies,** `apps/server/pyproject.toml`, `apps/server/uv.lock` and `apps/server/proto/web/requirements.txt`: `mcp` joins `proto-web`. It brings ten packages `proto-web` lacks: `httpx-sse`, `jsonschema` with `attrs`, `jsonschema-specifications`, `referencing` and `rpds-py`, `pydantic-settings`, `pyjwt`, `sse-starlette`, and `pywin32`, pinned under a win32 marker only. Before W2 merges, Richard reviews the dependency change.

## Who builds what

The lead's remote-server agent holds the rows that name it. The team builds the rest; an issue labelled `senior` needs a senior developer. Everything likely to go wrong only live is due by the pin, so the rehearsals test it.

| Item | Issue | Who | Due |
|---|---|---|---|
| W2 Claude's authorization server | issue #3997 | remote-server agent | Merged; signed in live since 13 Nov |
| E3 Sign-in link and wording | issue #3995 | remote-server agent | Merged; passed on `malachi` 26 Nov |
| D2 Monitoring | issue #4867 | team | Before invited users; the issue is closed |
| W4 Plain pages (D4) | issue #4001 | team | Done |
| E5 Fit for a connector | issue #3996 | team | Done |
| S2 Deleting and blocking one user | issue #4000 | team, senior | Done |
| Refusals are not errors in chat | PR #4869, then issue #4865 | remote-server agent, then team | PR #4869 merged and seen live 26 Nov; issue #4865 closed |
| Security reviews of E2, E3 and W4 | issue #4879 | team, senior | Icebox until the first invited user is near |
| L1 Policy text, and the feedback address | issue #4880 | the lead supplies them | Icebox until then |
| The lite connector on `malachi`, and the acceptance run with gates 3 and 4's checks | issue #4963 | the lead deploys | Deployed 13 Dec. The run's three steps passed 14 Dec and issue #4963 is closed; gates 3 and 4's checks are still to run |

P0.2 is issue #3529.

## Timeline (proposed)

| When | Work |
|---|---|
| Sun 8 Nov | Sitting 1 |
| Thu 12 Nov | Sitting 2. A long token with no refresh, and one install, are decided; the length is the lead's call, and E3 follows from the results |
| 13 Nov | E2 and E3 merged; the stack up on `malachi` with the edge on, running the MCP App's fold. Nobody has signed in yet |
| 26 Nov | Main deployed to `malachi`. A card and the case file drew in claude.ai, a session that had ended was signed in again from the link, and a ranked record search ran. Later that day a refusal showed with no red box and the model corrected the call, and a step run through the research skill drew its card |
| 1 Dec | The lead decides the beta serves the lite connector, with no plugin |
| 13 Dec | The lite connector deployed to `malachi` |
| 14 Dec | The acceptance run's three steps passed in Claude Desktop (issue #4963) |
| When it is ready | The demo, which has no date |
| After the demo | The lead decides what happens to the alpha, Electron and the handoff's chat screens |
| When Phase 4 passes | Launch: the first invited users |

**Not cuttable:** sign-in, isolation between users, the policies, FamilySearch's approval and the connector's name.

## Risks

- **The long token.** Sitting 2 held one for about 4 days, and the tools stayed on a tool-level message. Past that is unmeasured; a refresh token on our own token works silently if it is ever needed.
- **The wrong server.** A `.mcpb` left on shares the connector's prefix, so a call can run on the desktop server, under that computer's own FamilySearch sign-in, and look right. D4 tells users to turn it off.
- **One host.** A single server, with `/wiki` and `/pop-stats` on the same machine and the same Funnel. A lost disk loses users' accounts and sign-ins, and D4 and the terms say so.
- **One account's load.** E4's per-user cap holds an account to 4 tool calls running at a time, and its calls past that wait. Each waiting call has still passed the door (up to two lookups and its body read), and nothing bounds how many wait.
- **Code moving under a rehearsal.** One pinned commit for web and tools.
- **Two languages.** Node decrypts what Python encrypts. A shared test vector pins the format, and both tiers need the same key.
