# source_attachments Tool — Implementation Spec

## Overview

An MCP tool that checks whether sources from search results are already
attached to persons in the FamilySearch Family Tree.

Given a list of source ARKs (canonical `ark:/61903/...` form), the tool
calls the FamilySearch attachments API and returns a map showing which
sources are attached to which tree person IDs (PIDs), along with tags
indicating what information each source contains (Name, Birth, Death, etc.).

A source ARK may be **either**:

- a **record persona** ARK (contains `1:1:`) — the `recordId` field of
  `record_search` results, or
- a **document image** ARK (contains `3:1:` or `3:2:`) — the `id` field of
  `fulltext_search` results.

Both id spaces are accepted in the same `uris` list; the caller does not
need to segregate them. This is why the tool is named `source_attachments`
rather than `record_attachments` — `fulltext_search` returns image ids
(`3:1:`/`3:2:`), not record ids, so "record" would be a misnomer.

Inputs are canonical ARKs; full resolver URLs are also accepted (the tool
expands ARKs to resolver URLs internally for the API call). Output keys
mirror the exact strings the caller passed in.

Requires authentication (OAuth tokens obtained via the `login` tool).

---

## Input

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `uris` | string[] | **Yes** | List of source ARKs (canonical `ark:/61903/...`) — record personas (`1:1:`) and/or document images (`3:1:`/`3:2:`). Full resolver URLs are also accepted, with or without `www.`, and are sent in one canonical form. For a source already on a tree person, pass its `url` from `person_read`, never an ARK built from its `id` (a source-description id, not a record id). A type-prefixed id (`1:1:QK2S-4W7G`) is accepted. Any other input with no full ARK in it, such as a bare id (`QK2S-4W7G`) or a URL with no ARK, is refused before anything is sent; see Error Handling. An input that holds a full ARK anywhere, even inside another site's URL, is sent as the first ARK in it. A bare id is never given a `1:1:` prefix, because a tree PID has the same shape. |

Example (mixing a record persona and a document image in one call):

```json
{
  "uris": [
    "ark:/61903/1:1:QK2S-4W7G",
    "ark:/61903/1:1:QKRB-19LK",
    "ark:/61903/3:1:3Q9M-CSNL-S98H-M"
  ]
}
```

The ARKs come from the `recordId` field of `record_search` results
(`1:1:` record personas) or from the `id` field of `fulltext_search`
results (`3:1:`/`3:2:` document images).

---

## Output

```json
{
  "attachments": {
    "ark:/61903/1:1:QK2S-4W7G": [
      {
        "personId": "LTMX-5TM",
        "tags": ["Burial", "Death", "Gender", "Birth", "Name"]
      }
    ]
  },
  "unattached": [
    "ark:/61903/1:1:QKRB-19LK",
    "ark:/61903/1:1:QK55-GBVN"
  ]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `attachments` | object | Map of source ARK → array of attached tree persons, keyed by the exact strings the caller passed in `uris`. Only ARKs with at least one attachment appear here. |
| `attachments[].personId` | string | Tree person ID (PID) the record is attached to. |
| `attachments[].tags` | string[] | What information the record contains (e.g., `"Name"`, `"Birth"`, `"Death"`, `"Burial"`, `"Gender"`). |
| `unattached` | string[] | Input URIs that had no attachments (echoed in the form the caller passed). An ARK that names no record lands here too; nothing in the response tells the two apart. |

---

## Tool Schema

```typescript
{
  name: "source_attachments",
  description:
    "Check whether sources from search results are already attached to " +
    "persons in the FamilySearch Family Tree. Pass a list of source ARKs — " +
    "either record personas (1:1:) from record_search results, or document " +
    "images (3:1: / 3:2:) from fulltext_search results — and get back which " +
    "tree person IDs each source is attached to, plus tags indicating what " +
    "information the source contains. For a source already on a tree person, " +
    "pass that source's `url`, never an ARK built from its `id`. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      uris: {
        type: "array",
        items: { type: "string" },
        description:
          "List of source ARKs to check, in canonical form " +
          "(e.g. 'ark:/61903/1:1:QK2S-4W7G'). Each may be a record-persona " +
          "ARK (contains '1:1:', the `recordId` from record_search results) " +
          "or a document-image ARK (contains '3:1:' or '3:2:', from " +
          "fulltext_search results). Full resolver URLs are also accepted. " +
          "For a source on a tree person (from person_read), pass its `url`. " +
          "Its `id` is a source-description id, not a record id, so an ARK " +
          "built from it names a different record or none. `unattached` also " +
          "covers an ARK that names no record. A bare id with no type prefix " +
          "(e.g. 'QK2S-4W7G') is refused; pass it as a full ARK."
      }
    },
    required: ["uris"]
  }
}
```

---

## Authentication

This tool requires a valid FamilySearch access token. It must call
`getValidToken(principal)` from `src/auth/refresh.ts` — the single entry point for
all authenticated tools. Do not re-implement token plumbing.

If the user is not authenticated, `getValidToken(principal)` throws an
LLM-instruction error directing the user to call the `login` tool. The
tool function must not swallow this error.

---

## FamilySearch API Reference

### Endpoint

```
POST https://www.familysearch.org/service/tree/links/sources/attachments
```

### Headers

```
Authorization: Bearer <access_token>
Content-Type: application/json
Accept: application/json
User-Agent: <BROWSER_USER_AGENT>
```

This endpoint is on `www.familysearch.org` (not `api.familysearch.org`),
so it requires the browser-like `User-Agent` header to avoid WAF blocks.

### Request body

```json
{
  "uris": [
    "https://www.familysearch.org/ark:/61903/1:1:QK2S-4W7G",
    "https://www.familysearch.org/ark:/61903/1:1:QKRB-19LK"
  ]
}
```

### Response body

```json
{
  "attachedSourcesMap": {
    "https://www.familysearch.org/ark:/61903/1:1:QK2S-4W7G": [
      {
        "persons": [
          {
            "contributorId": "9MZN-R9X",
            "entityId": "LTMX-5TM",
            "modified": 1507265324589,
            "tags": ["Burial", "Death", "Gender", "Birth", "Name"],
            "tfEntityRefId": "dd9d8fc1-206b-4d39-9d0d-9fe9cb096ba9"
          }
        ],
        "sourceId": "9GC6-PS5"
      }
    ]
  }
}
```

**Response fields:**

- `attachedSourcesMap` — map of input ARK URLs to attachment entries
- Each entry has a `persons` array of attached tree persons
- Each person has:
  - `entityId` — the tree person ID (PID). **This is the key output.**
  - `tags` — what information the record contains
  - `contributorId` — who attached it (not returned to the agent)
  - `modified` — when it was attached (not returned to the agent)
  - `tfEntityRefId` — internal reference (not returned to the agent)
- `sourceId` — FamilySearch internal source ID (not returned to the agent)

ARKs with no attachments either do not appear in the map or map to an
empty array.

---

## Conversion: API Response → Tool Output

For each input URI:

1. Look it up in `attachedSourcesMap`.
2. If present and has entries with persons, flatten all persons across
   all entries into a single array of `{ personId, tags }`.
3. If absent or has no persons, add to the `unattached` list.

Only `entityId` (as `personId`) and `tags` are kept. All other fields
(`contributorId`, `modified`, `tfEntityRefId`, `sourceId`) are stripped.

---

## Error Handling

| Condition | Behavior |
|-----------|----------|
| Not authenticated | Let `getValidToken(principal)` throw its LLM-instruction error |
| Empty `uris` array | Throw: `"uris array must not be empty."` |
| An input no full ARK can be read from (a bare id, a URL with no ARK in it) | Throw before the session lock, naming every such input and saying a bare id must be passed as a full ARK. Nothing is sent, and a `treeId` call does not switch the session tree. Why: FamilySearch answers such an input with a `200` and a `Warning: 400 SOURCELINKS "URI invalid [...]"` header, and keys every later URI's attachments to the input before it (measured 2026-12-10), so the real record reads as unattached. A well-formed ARK that names no record is not refused; it lands in `unattached`. |
| A `200` response carrying a `Warning` header | Throw, quoting the header. Checked on every POST, so a `Warning` in a later chunk fails the call too. Same reason as the row above: the map in that response may be keyed to the wrong inputs. |
| More than 100 URIs | Chunked into 100-URI POSTs and merged; never surfaced to the caller. See the cap below. |
| 401 Unauthorized | Throw: `"FamilySearch session not accepted; call the login tool to re-authenticate."` In hosted mode, the hosted reconnect instruction (`HOSTED_REAUTH_INSTRUCTION`) instead, via `rejectedTokenMessage`, since `login` cannot open a sign-in page there. |
| 403 Forbidden (WAF) | Throw: `"FamilySearch attachments blocked by WAF. The User-Agent header was rejected."` |
| Other non-OK status | Throw: `"FamilySearch attachments API error: {status} {statusText}."` |

---

## Request cap: 100 URIs per POST

FamilySearch rejects a batch over **100** outright. Measured live 2026-09-11
with `dev/probe-attachment-batch-size.ts` over a 200-ARK pool in one session:
100 URIs returns `200`, 101 returns `400`. The service names the limit itself:

```
[400.002] LimitException: Limit Exceeded 100
  at AttachmentsServiceImpl.validateASR(AttachmentsServiceImpl.java:113)
```

Two properties of that failure make it worth stating here rather than
leaving to a caller:

- **The 400 body is an HTML error page, not JSON**, so a caller parsing the
  response gets nothing useful.
- **The count that matters is the DEDUPLICATED resolver-URL count**, which is
  what the tool sends — not the caller's input length.

So the tool chunks at the cap and merges the maps, which makes any batch size
correct by construction.

**Re-measure before raising anything that feeds this.** The cap is not in
FamilySearch's published docs; it was found by probing, and it can move.

---

## Researcher trees: the session's current tree

The endpoint takes no tree parameter. It answers from the session's **current
tree**, which defaults to the Family Tree. Probed live 2026-10-21 on a record
attached in a researcher tree:

| Request | Answer |
|---|---|
| Plain (session tree `PRIVATE`) | the Family Tree person the record is attached to |
| `?treeId=<tree>` | same: the parameter is ignored |
| `?collection=cet&treeId=<tree>` | same: ignored |
| session switched to `<tree>` | the researcher-tree person, each entry carrying `"treeId"`, plus entries attached only to a relationship (`parentChildRelationships`, no `persons`) |

The current tree is read with `GET` and set with `POST {"treeId": …}` (204) on
`/service/tree/tree-data/user/CURRENT/tree/session`.

So the tool function takes an optional third argument, `{ treeId }`. With it,
`withSessionTree` (`src/utils/session-tree.ts`) selects `treeId`, makes the call,
and then selects Family Tree (`PRIVATE`) whether the call succeeds or throws. It
never reads the selection, so there is nothing to put back: a browser signed in
apart from the tools is its own session and does not share the selection
(measured both ways, 2026-12-10, `dev/probe-user-tree.ts`). A failed closing
select is an error, never silent. A switch still in flight is recorded, and
`source-screen`'s SIGINT handlers call `restoreSwitchedSessionTrees()`, which
selects Family Tree, before exiting, so Ctrl-C does not leave the session on the
researcher tree. The selection is per session, not per request: while it is
switched, every other caller on the session sees the researcher tree. So every
call takes a turn on the per-user lock (`withSessionLock`). A call with a
`treeId` takes an exclusive turn and runs alone. A plain call selects nothing
and takes a shared turn: it runs beside the other callers that read with Family
Tree selected (`person_ancestors`, `tree_gaps`), and a plain call made while
`user_tree_find`, `user_tree_read` or `user_tree_copy` holds a bulk read waits,
and answers from Family Tree, which that read selects when it is done. A session another program
left on a user tree answers a plain call from that tree, with no error. Those three
tools' bulk read (`?pids=`) is the other caller that switches the tree, and
`user_tree_copy`, `user_tree_save`, `user_tree_note` and `user_tree_merge` hold an
exclusive turn for the whole call (`user-tree-tools-spec.md`). `src/index.ts`
and `src/http.ts` call `restoreSwitchedSessionTrees()` on shutdown. The lock is
in-process only, so two processes sharing a session can still interleave.

`treeId` is **not** in the MCP schema. An agent has no tree id to pass, and the
only caller today is `dev/source-screen.ts` (`snapshot --tree`, and the
`attachments` subcommand that re-reads an existing snapshot). An entry with no
`persons` counts the URI as `unattached`, as before.

---

## Files

### `packages/engine/mcp-server/src/types/source-attachments.ts`

```typescript
export interface SourceAttachmentsInput {
  uris: string[];
}

export interface AttachedPersonRaw {
  contributorId: string;
  entityId: string;
  modified: number;
  tags: string[];
  tfEntityRefId: string;
}

export interface AttachmentEntryRaw {
  persons: AttachedPersonRaw[];
  sourceId: string;
}

export interface SourceAttachmentsApiResponse {
  attachedSourcesMap: Record<string, AttachmentEntryRaw[]>;
}

export interface AttachedPerson {
  personId: string;
  tags: string[];
}

export interface SourceAttachmentsResult {
  attachments: Record<string, AttachedPerson[]>;
  unattached: string[];
}
```

### `packages/engine/mcp-server/src/tools/source-attachments.ts`

- `sourceAttachmentsSchema` — MCP tool schema
- `sourceAttachmentsTool(input: SourceAttachmentsInput): Promise<SourceAttachmentsResult>` — main function

### `packages/engine/mcp-server/src/index.ts`

Registered following the existing tool pattern (import, ListTools, CallTool).

---

## Smoke-test script

`packages/engine/mcp-server/dev/try-source-attachments.ts`:

```bash
cd packages/engine/mcp-server
npx tsx dev/try-source-attachments.ts "ark:/61903/1:1:QK2S-4W7G" "ark:/61903/1:1:QKRB-19LK"
```

Accepts one or more ARKs (or resolver URLs) as command-line arguments.

---

## Verification

### Automated

```bash
cd packages/engine/mcp-server && npm run build && npm test
```

### Manual Layer 1 (MCP Inspector)

```bash
npx @modelcontextprotocol/inspector node build/index.js
```

- Call `source_attachments` with known attached ARKs — returns personId + tags
- Call `source_attachments` with unknown ARKs — returns them in `unattached`
- Call `source_attachments` without logging in — returns auth error

### Manual Layer 2 (Claude Code)

- Run a `record_search` first, then ask: "Are any of these records already
  attached to tree persons?" — Claude collects the `recordId` values and
  calls `source_attachments`.
