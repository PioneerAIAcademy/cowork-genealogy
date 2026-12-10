# Contributing

Two kinds of contributions are welcome.

## First, sign the CLA

Everyone who contributes signs the
[Individual Contributor License Agreement](./CLA.md) — outside
contributors and maintainers alike. You keep the copyright in what you
write; the agreement gives the project permission to use it.

Signing means adding one file, `signatures/<your-github-login>.md` —
**in the same pull request as your contribution**, so there is no
separate signing step to wait on. Instructions are in
[CLA-SIGNERS.md](./CLA-SIGNERS.md). You do this once; later pull requests need
nothing.

If you are on the team — organization membership, repository write
access, or access to project credentials or alpha-tester data — you sign
a second agreement as well, the [Team Agreement](./TEAM-AGREEMENT.md),
covering confidentiality, API keys, and the personal data of living
people in alpha-tester feedback. It is signed during onboarding, before
your access is granted; see
[TEAM-SIGNERS.md](./TEAM-SIGNERS.md). Outside contributors do not sign it
at all.

## Skill contributions (the common case)

Most contributions will be skills, not MCP servers: genealogy method that
helps Claude do one step of the research better, for any family. Skills live in
the skills-only plugin, one folder per step of the research under
`packages/engine/plugin/skills/`.

[`docs/comparison-testing-guide.md`](./docs/comparison-testing-guide.md),
"Adding or improving a skill", says which skill a fix belongs in, how to write
it, and how to check it before you open a PR. Constraints to keep in mind:

- **A tool change comes first.** A skill is for method that no tool can supply.
- **A skill carries no network code.** Anything that needs the network is an
  MCP tool in the server, and a skill reaches it only through tool calls
  ([ADR-0001](./docs/adrs/ADR-0001-run-network-code-on-the-host.md)).
- **The description decides when it loads.** Claude reads only a skill's
  `description` when it decides whether to load the skill, so say there when it
  applies.

## MCP server contributions (rarer, higher leverage)

For sites that expose an API. The criteria mirror what makes a good
research MCP in general:

- **Read-heavy tools** — search, fetch, list. Any mutating tool needs
  an explicit confirmation prompt on the client side.
- **Provenance in results** — return the source, date retrieved, and
  a citation-ready identifier, so every fact Claude reports can be cited
  to its source.
- **No instruction-like content in results** — return data, not
  commands. If metadata could be confused for directives, mark it
  explicitly.
- **Graceful errors** — clean error structures beat timeouts.

To submit: publish your MCP server, document its tools and auth flow,
and open a PR that adds it to `packages/engine/mcp-server/` (if first-party)
or documents it (if vendor-hosted). Note which research it serves.

## Sites where an MCP server would help

Sites where an MCP server would replace the current click-capture-
analyze workflow with automated retrieval. None of these currently
expose public APIs, so a contribution might be a vendor-built MCP, a
sanctioned scraping MCP, or a future API integration:

- FindAGrave — cemetery records, currently click-capture only
- GenealogyBank — newspapers, books, documents
- Newspapers.com — historical newspapers
- MyHeritage — broad indexed records and family trees
- FindMyPast — UK and Ireland records

Today `build_external_search_url` works around the API gap: it builds a
pre-filled search for the user to open on the site. An MCP would make those
searches direct.

## Developer setup

For building from source, running tests, smoke-testing tools, and the
eval harness, see [DEVELOPMENT.md](./DEVELOPMENT.md).
