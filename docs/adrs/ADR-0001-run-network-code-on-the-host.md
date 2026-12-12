# ADR-0001: Run all network code in the MCP server, and none in a skill

> **Read before you:** add a feature that calls an external API · write a skill,
> or a script that ships inside one · wonder why a tool lives on the server
> instead of in a skill · debug a call that returns nothing with no error.

- **Status:** Accepted
- **Decided:** pre-2026-05 (reconstructed — this predates the specs directory)
- **Last updated:** 2026-12-10
- **Deciders:** Dallan Quass
- **Supersedes:** —
- **Superseded by:** —
- **Applies to:** `packages/engine/mcp-server`, `packages/engine/plugin`
- **Related:** `docs/architecture.md` §2, `CLAUDE.md` § "Architecture you must understand"

## Context

This product is almost entirely network work. Its tools query FamilySearch's
search, records, persons, places, catalog and full-text APIs; a hosted wiki
sidecar; a population-statistics service; Wikipedia; and the matcher service.

The MCP server is the one place this project's code runs with both the network
and the user's FamilySearch token: on the user's computer as the `.mcpb`, or on
the connector's tool server, whose door loads the user's stored FamilySearch
token for each call. Everything else runs in Claude, which this project does
not control. A skill (`packages/engine/plugin/skills/`) is instructions that
Claude follows wherever it runs the conversation, in Claude Desktop or at
claude.ai. The project sets neither that environment's network access nor what
it holds.

The rule began with Cowork, which ran skills inside a sandboxed Linux VM whose
egress allowlist did not work for arbitrary domains. That deployment is gone
from main (`docs/old-server.md`); the Alternatives table keeps it.

## Decision

**Every piece of code that touches the network runs in the MCP server. A skill
carries no network code: anything it ships must work with no network at all,
and it reaches a service only through an MCP tool call.** The two share no files
at runtime and communicate only through MCP tool calls: structured JSON in,
structured JSON out.

The operational test for any new feature is one question: **does this need the
network?** If yes, it is an MCP tool. If not (data processing, formatting,
templating, judgment), it can be a skill, or left to Claude.

## Alternatives considered

| Option | Why rejected | Evidence |
|---|---|---|
| **Run everything in the VM**, calling APIs from skill scripts | The egress allowlist of Cowork's VM, where skills used to run, did not work for arbitrary domains, and blocked calls failed silently rather than erroring: the worst possible failure mode for an agent that will narrate a plausible result anyway. Cowork is no longer the deployment, and the option stays rejected: a skill now runs wherever Claude runs it, an environment this project does not control, and the FamilySearch token would have to reach it | Platform constraint; `CLAUDE.md` carried the warning from the repo's first architecture notes. No dated observation of the silent failure was ever recorded |
| **Proxy traffic through a host-side relay**, keeping logic in the skill | Moves the network boundary without removing it, and buys a second protocol to version alongside MCP. MCP already *is* the channel, and a relay would be a parallel one doing the same job worse | Argued, not measured |
| **Run everything on the host**, including the judgment work | The judgment work needs the session's own context: the conversation and the user's prior answers. A host-side process has none of that, and shipping it across the boundary on every call is the "hand the LLM a large document" anti-pattern this system spent two tool families removing | See ADR-0002 (deleted from main; `docs/old-server.md`, "Deleted ADRs") and `project-context-tool-spec.md` (deleted from main earlier; at the `old-server` tag) |
| **Ship a bundled HTTP client into the VM** with a pinned allowlist | The allowlist mechanism was the thing that did not work. A client cannot fix a proxy | Platform constraint (Cowork's VM) |
| **Two artifacts, one contract**: the `.mcpb` and a Cowork plugin `.zip` of skills, agents and hooks, developed and versioned together as two halves of one contract | This ADR's own shape until main became the lite server. The plugin's agents, hooks and project tools were removed, and the tools now stand alone: Claude uses them in an ordinary chat with no plugin. The skills-only plugin that remains is optional | `docs/old-server.md` |
| **Credentials inside the runtime**: the hosted web workbench ran the MCP server inside an E2B sandbox, and its control plane wrote the FamilySearch token and an OpenRouter key under the sandbox's home | The workbench was deleted from main. Its successor, the connector, keeps the token in the tool server: the door decrypts the user's stored FamilySearch token per call, and no tool returns it | `docs/old-server.md`; `CLAUDE.md` § "Tools and skills" |

## Consequences

**Gains.** Network failures surface at a tool boundary that validates and
returns structured errors, so the model gets an actionable message instead of
silence. The FamilySearch OAuth tokens stay in the MCP server, in
`~/.familysearch-mcp/` for the `.mcpb` and in the connector's database for the
connector, and never reach a skill. And every network capability goes through a
declared, schema'd tool.

**Costs, knowingly accepted.** Two real ones:

1. **No runtime code sharing between a skill and the server.** A structure
   needed on both sides is duplicated, not imported. `CLAUDE.md` names this
   explicitly as a thing not to try.
2. **Skill scripts are stdlib-only Python.** No dependency the environment might
   lack, no pip install slowing every invocation. Today this costs nothing,
   because no skill ships a `scripts/` folder.

**Risks.** A skill script that calls out could fail in ways nobody sees, in an
environment this project does not control. Nothing in CI detects network code in
a skill script, and **the only automated guard was removed**: the
`cowork-skill-builder` subagent refused to write one, and it was deleted as
stale on 2026-08-02 (#1161). Review is now the sole check.

## Enforcement

**Partial: the architectural rule is convention; only the tool list is tested.**

> `packages/engine/mcp-server/tests/packaging/manifest.test.ts` — asserts the
> advertised tool list matches the registry.

It does not catch the actual failure: **no test detects a network call in a
skill script.** It would be a cheap lint (grep the plugin tree for `urllib`,
`requests`, `http.client`, `socket`, `fetch`) and does not exist.

## Revisit when

A skill's environment gets reliable network access that this project controls.
Even then the credential argument favours the server, because the FamilySearch
token would have to leave it.
