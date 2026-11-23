import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { allToolSchemas } from "../../src/tool-schemas.js";
import { extractList } from "./frontmatter.js";
import {
  BRIDGE_PREFIX,
  HARNESS_PREFIX,
  LOCAL_PREFIX,
  SERVER_PREFIXES,
  bareName,
} from "./tool-names.js";

// Plugin-agent `tools:` / `disallowedTools:` frontmatter must name every MCP
// tool under ALL THREE server spellings.
//
// The MCP server's name is chosen by whoever registers it, and the plugin —
// which ships into the Cowork VM — cannot control that choice:
//
//   - `.mcp.json`, the unit harness (skill_runner's `mcp_servers={"genealogy": …}`),
//     the e2e orchestrator, and the hosted web control plane all register it
//     under the key `genealogy`      → mcp__genealogy__<tool>
//   - Cowork can reach the host-installed .mcpb through a remote-device
//     bridge, which namespaces the manifest's display_name
//                                    → mcp__remote-devices__Genealogy_Research__<tool>
//   - Cowork can instead expose the bare display_name with no bridge in front
//     of it                          → mcp__Genealogy_Research__<tool>
//
// Which of the two Cowork spellings a session exposes has been observed to MOVE:
// three censuses found only the bridged spelling with the bare one absent (macOS
// and Windows on 2026-08-15, and a second Windows session via #1732 on
// 2026-08-19) — yet #1341 recorded the bare spelling live on 2026-08-04/05,
// refusing record-extractor with the bridged spelling among its unrecognized
// entries. Run mode is a per-task setting nothing
// in the plugin can see, and the exposed spelling is not stable over time, so
// both Cowork spellings are required. Missing the bare one was issue #1341:
// record-extractor was refused there, naming all 16 of its declared entries as
// unrecognized, and this test stayed green because it derived its expected
// prefixes from the two registrars we knew about.
//
// Entries are matched EXACTLY, with no prefix fallback and no inherit-on-miss.
// When every `tools:` entry misses, the runtime refuses to spawn the agent
// outright ("would be spawned with zero tools — refusing"). That is how
// #650/#698 broke all three agents in Cowork while CI stayed green: they were
// qualified against the test harness's arbitrary dict key rather than the
// product's name.
//
// **No agent ships a `disallowedTools:` block any more, and that is the
// measured position rather than an oversight.** Every deny we had was on a tool
// already absent from that agent's `tools:`, and this file used to justify them
// by claiming a deny binds under `bypassPermissions` while an omission does not.
// Probed 2026-08-30 against Claude Code 2.1.220 / SDK 0.2.128
// (`make probe-agent-binding`, reproduced twice): BOTH bind. A tool merely
// omitted from `tools:` is absent from the agent exactly as a denied one is, so
// every deny was restating the line above it. (The old claim cited issue #695
// here and in six other spots; that issue is the birkeland lane breach and says
// nothing about `bypassPermissions`, denies, or omissions.) The regression a
// deny insured against — someone later adding the tool to `tools:` — is caught
// by AGENT_PERMISSIONS below, which fails on any change to either list.
//
// The rules below still apply to a deny, because one may come back for a reason
// the omission cannot serve. If it does: it needs all three spellings, since one
// naming only some silently binds nothing wherever the server carries another
// name and unlike a missing grant a missing deny fails OPEN — and it must not
// name a tool the same agent grants, which can make the runtime refuse the agent
// outright (see "never denies a tool it also grants").
//
// Listing every spelling is the only form that resolves everywhere. A
// server-level prefix grant cannot substitute: Cowork's `remote-devices`
// namespace also carries device_bash / device_commit_files /
// project_memory_write, so `mcp__remote-devices` would hand a read-only agent
// shell access to the host.
//
// Both Cowork spellings derive from manifest.display_name, so renaming the
// extension would silently re-break production. That is what this test catches.
// What it CANNOT catch is whether a granted tool actually binds at runtime
// (#1084/#1085) — only a live Cowork session can, and only for the spelling it exposes.

const here = dirname(fileURLToPath(import.meta.url));
const mcpRoot = join(here, "..", "..");
const pluginRoot = join(mcpRoot, "..", "plugin");
const agentsDir = join(pluginRoot, "agents");
const repoRoot = join(mcpRoot, "..", "..", "..");

// Every place the MCP server is registered, and how each spells the key.
//
// The bridge prefix is derived from manifest.display_name, so renaming the
// extension fails loudly below. The OTHER prefix — `mcp__genealogy__` — had no
// such guard: it was a constant here and a claim in the comment above, while
// the actual key lives in five files across two languages. Rename it in any one
// of them and this suite stays green while that environment's agents spawn
// with zero matching tools and the runtime refuses them ("would be spawned with
// zero tools — refusing"). That is #650/#698 approached from the other side:
// those broke because the agents were qualified against the wrong key; this
// would break because a key moved out from under correctly-qualified agents.
//
// Grepping source for a dict key is brittle by nature. It is the pragmatic
// option because these sites span TypeScript, JSON and Python and mostly share
// no importable constant; the robust fix is a single shared MCP_SERVER_KEY that
// all of them read. If these patterns start missing, fix the pattern — do not
// delete the assertion.
//
// The e2e site is the one that now has that constant. Since #941 the e2e
// harness registers via `genealogy_mcp_config()` in eval/harness/e2e/
// mcp_health.py — shared by orchestrator.py and preflight.py precisely so a
// preflight cannot prove a different config than the run uses — so the key is a
// named constant there rather than a literal inside a `mcp_servers={...}`
// block, and this site reads the constant. That is the shape the paragraph
// above recommends; the remaining sites still inline it.
const SERVER_KEY_SITES: { file: string; pattern: RegExp; what: string }[] = [
  { file: ".mcp.json", pattern: /"mcpServers"\s*:\s*\{\s*"([^"]+)"/, what: "Claude Code project config" },
  {
    file: "apps/server/app/agent/real_agent.py",
    pattern: /mcp_servers\s*=\s*\{\s*"([^"]+)"/,
    what: "hosted web control plane",
  },
  {
    file: "eval/harness/e2e/mcp_health.py",
    pattern: /GENEALOGY_SERVER_NAME\s*=\s*"([^"]+)"/,
    what: "e2e harness",
  },
  {
    file: "eval/harness/harness/skill_runner.py",
    pattern: /mcp_servers\s*=\s*\{\s*"([^"]+)"/,
    what: "unit harness",
  },
  {
    file: "eval/harness/harness/mock_mcp.py",
    pattern: /create_sdk_mcp_server\(\s*name\s*=\s*"([^"]+)"/,
    what: "unit harness mock server",
  },
];

/** The server key each registration site actually uses, or null if unreadable. */
function registeredServerKey(site: (typeof SERVER_KEY_SITES)[number]): string | null {
  let text: string;
  try {
    text = readFileSync(join(repoRoot, site.file), "utf8");
  } catch {
    return null;
  }
  return site.pattern.exec(text)?.[1] ?? null;
}


const agentFiles = readdirSync(agentsDir).filter((f) => f.endsWith(".md"));
const knownTools = new Set(allToolSchemas.map((s) => s.name));
const manifestTools = new Set<string>(
  (JSON.parse(readFileSync(join(mcpRoot, "manifest.json"), "utf8")).tools as { name: string }[]).map(
    (t) => t.name,
  ),
);

/** Bare tool names an agent names in BOTH `tools:` and `disallowedTools:`.
 *
 * A deny is applied BEFORE the zero-tools spawn check, so an entry in both
 * lists does not merely cancel out — it can make the runtime refuse the agent
 * outright. Measured 2026-08-30 against Claude Code 2.1.220 / agent SDK 0.2.128
 * (`make probe-agent-binding`): a probe agent granting one tool under all three
 * spellings plus `ToolSearch`, and denying that same tool, was rejected with
 *
 *   Agent 'probe-b-deny' would be spawned with zero tools — refusing.
 *   Its tools list resolved to nothing: unrecognized [ToolSearch].
 *
 * The three MCP entries are not named as unrecognized: the deny had already
 * removed them. An agent that grants exactly one tool is one entry from this
 * shape.
 *
 * No agent ships a deny today (see the header), so the per-agent arm below
 * cannot fail on the current corpus — which is why the rule is ALSO pinned
 * synthetically. A check that cannot fail reads as coverage and is worse than
 * none (`CLAUDE.md`, "A new lint must be proven to fail"); the same argument
 * and the same remedy as the denied-built-in case further down this file.
 */
function grantedAndDenied(text: string): string[] {
  const granted = new Set(extractList(text, "tools").map(bareOrBuiltin));
  return [...new Set(extractList(text, "disallowedTools").map(bareOrBuiltin))]
    .filter((t) => granted.has(t))
    .sort();
}

/** Agents allowed to spawn another agent. An agent that needs another agent's
 * work names it in its caller-facing return lines and the main thread spawns it, so every
 * spawn stays one level deep (`docs/architecture.md`, "Agent frontmatter:
 * spelled per registrar, exactly matched"). Add an agent here only with a lead
 * ruling, and only once `make probe-agent-nesting` shows the spawn binds. */
const SPAWN_ALLOWED = new Set<string>([]);

/** The agent-spawning tools an agent's `tools:` grants. Strips a trailing
 * comment and quotes, so `- Task  # why` and `- "Agent"` are still caught. */
function spawnGrants(text: string): string[] {
  return extractList(text, "tools")
    .map((e) => e.replace(/\s+#.*$/, "").replace(/^(["'])(.*)\1$/, "$2"))
    .filter((e) => e === "Task" || e === "Agent");
}

function overlapMessage(file: string, overlap: string[]): string {
  return (
    `${file} both grants and denies: ${overlap.join(", ")}. The deny wins and is ` +
    `applied before the spawn check, so if it strips every entry that would have ` +
    `resolved, the runtime refuses to spawn this agent at all. Drop it from one ` +
    `list — omitting a tool from tools: already keeps it out of the agent ` +
    `(measured under bypassPermissions, 2026-08-30).`
  );
}

describe("plugin agent tool names", () => {
  it("finds the plugin agents", () => {
    expect(agentFiles.length).toBeGreaterThan(0);
  });

  it("derives the bridge prefix from manifest.display_name", () => {
    // Pinned so a display_name rename fails loudly here, next to the
    // explanation, rather than as a mystery spawn failure in Cowork.
    expect(BRIDGE_PREFIX).toBe("mcp__remote-devices__Genealogy_Research__");
  });

  it("derives the bare display_name prefix from manifest.display_name", () => {
    // Same pin for the un-bridged spelling: display_name with no bridge segment,
    // which is what Cowork exposed live in #1341.
    expect(LOCAL_PREFIX).toBe("mcp__Genealogy_Research__");
  });

  it("record-structurer cannot reach the broad writer", () => {
    // The lane ADR-0006 defines, carried from record-extractor (deleted
    // 2026-09-30) to the agent that replaced it. It used to be asserted on
    // record-extractor's `disallowedTools:` block; that block is gone, because
    // the deny only ever restated the omission (see the header). So assert the
    // thing that actually binds: `research_append` is absent from `tools:`.
    //
    // This is not redundant with AGENT_PERMISSIONS below. That snapshot fails on
    // ANY change to the list and says only "the surface moved"; this one names
    // the invariant, so a reviewer reading a red suite is told which rule broke.
    const granted = extractList(
      readFileSync(join(agentsDir, "record-structurer.md"), "utf8"),
      "tools",
    ).map(bareOrBuiltin);
    expect(
      granted,
      `record-structurer must not hold the broad research_append — it writes only ` +
        `through extraction_append's documents input (ADR-0006). A tool omitted ` +
        `from tools: is absent from the agent even under bypassPermissions ` +
        `(measured 2026-08-30, \`make probe-agent-binding\`); adding it here is what ` +
        `would hand this agent every section.`,
    ).not.toContain("research_append");
  });

  describe("harness prefix vs. the keys the environments actually register", () => {
    for (const site of SERVER_KEY_SITES) {
      it(`${site.file} (${site.what}) still registers under a readable key`, () => {
        expect(
          registeredServerKey(site),
          `could not read an MCP server key out of ${site.file}. Either the file moved ` +
            `or its registration form changed; fix the pattern in SERVER_KEY_SITES rather ` +
            `than dropping the site — an unchecked site is one that can silently rename.`,
        ).not.toBeNull();
      });
    }

    it("all five environments agree on one key", () => {
      const found = SERVER_KEY_SITES.map((s) => ({ file: s.file, key: registeredServerKey(s) })).filter(
        (r): r is { file: string; key: string } => r.key !== null,
      );
      const distinct = [...new Set(found.map((r) => r.key))];
      expect(
        distinct.length,
        `the MCP server is registered under more than one key: ` +
          found.map((r) => `${r.file} → "${r.key}"`).join(", ") +
          `. Agent tools: entries name ONE harness spelling, so whichever environment ` +
          `disagrees will spawn its agents toolless.`,
      ).toBe(1);
    });

    it("HARNESS_PREFIX matches the registered key", () => {
      const key = registeredServerKey(SERVER_KEY_SITES[0]);
      expect(
        HARNESS_PREFIX,
        `agent frontmatter is qualified against "${HARNESS_PREFIX}" but the environments ` +
          `register the server as "${key}". Every agent's tools: list would miss, and the ` +
          `runtime refuses to spawn an agent whose entries all miss.`,
      ).toBe(`mcp__${key}__`);
    });
  });

  for (const file of agentFiles) {
    describe(file, () => {
      const text = readFileSync(join(agentsDir, file), "utf8");

      for (const key of ["tools", "disallowedTools"] as const) {
        const entries = extractList(text, key).filter((t) => t.startsWith("mcp__"));
        // No agent ships a disallowedTools block; restore the pre-guard behaviour
        // for empty disallowedTools so the describe is not registered at all —
        // only the tools: side carries the parser regression guard.
        if (key === "disallowedTools" && entries.length === 0) continue;

        // An agent whose AGENT_PERMISSIONS row contains no manifest MCP tool
        // holds none by design (currently none; translation was the last, until
        // #3524 gave it `research_log_append`).
        // AGENT_PERMISSIONS stores BARE names ("research_append"), so testing
        // for mcp__ prefix — as the previous version did — was always false and
        // always waived the assertion. Test manifest membership instead.
        const noMcpByDesign =
          key === "tools" &&
          !(AGENT_PERMISSIONS[file]?.tools ?? []).some((t: string) => manifestTools.has(t));

        describe(key, () => {
          it("parses at least one MCP entry", () => {
            // Guards the assertions below against passing vacuously if the
            // frontmatter parser stops matching the block-sequence form.
            if (noMcpByDesign) return;
            expect(entries.length).toBeGreaterThan(0);
          });

          if (entries.length === 0) return;

          it("uses only recognized server prefixes", () => {
            for (const entry of entries) {
              expect(
                SERVER_PREFIXES.some((p) => entry.startsWith(p)),
                `${entry} uses an unrecognized server prefix`,
              ).toBe(true);
            }
          });

          it("names only tools the server actually registers", () => {
            for (const entry of entries) {
              expect(
                knownTools.has(bareName(entry)),
                `${entry} is not in allToolSchemas`,
              ).toBe(true);
            }
          });

          it("lists every MCP tool under all three spellings", () => {
            for (const bare of new Set(entries.map(bareName))) {
              expect(entries, `missing harness spelling for ${bare}`).toContain(
                `${HARNESS_PREFIX}${bare}`,
              );
              expect(entries, `missing Cowork bridge spelling for ${bare}`).toContain(
                `${BRIDGE_PREFIX}${bare}`,
              );
              expect(
                entries,
                `missing Cowork bare-display_name spelling for ${bare} — ` +
                  (key === "disallowedTools"
                    ? `this deny binds NOTHING wherever Cowork exposes the bare spelling, ` +
                      `and unlike a missing grant it fails OPEN`
                    : `an agent whose entries all miss is refused outright wherever ` +
                      `Cowork exposes the bare spelling`),
              ).toContain(`${LOCAL_PREFIX}${bare}`);
            }
          });
        });
      }

      it("never denies a tool it also grants", () => {
        expect(grantedAndDenied(text), overlapMessage(file, grantedAndDenied(text))).toEqual([]);
      });

      it("ships no disallowedTools block", () => {
        // Not a style rule — the position the probe settled. Every deny we had
        // named a tool already absent from `tools:`, and an omission binds
        // (header). Re-adding one is allowed, but it should be a decision with
        // a reason the omission cannot serve, not a reflex; this is what makes
        // a reviewer look at it.
        expect(
          extractList(text, "disallowedTools"),
          `${file} declares disallowedTools. Denies were removed 2026-08-30 as ` +
            `restatements of the omission above them (\`make probe-agent-binding\`). ` +
            `If this one earns its place, say why in the frontmatter, give it all ` +
            `three spellings, keep it clear of tools:, and update this test.`,
        ).toEqual([]);
      });

      it("grants no agent-spawning tool unless allow-listed", () => {
        if (SPAWN_ALLOWED.has(file.replace(/\.md$/, ""))) return;
        expect(
          spawnGrants(text),
          `${file} grants an agent-spawning tool. An agent never spawns another ` +
            `agent: when a request belongs to a different agent, name that agent in ` +
            `the caller-facing return lines and let the main thread spawn it (docs/architecture.md, "Agent ` +
            `frontmatter: spelled per registrar, exactly matched"). The exception is ` +
            `SPAWN_ALLOWED in this file, which takes a lead ruling.`,
        ).toEqual([]);
      });
    });
  }
});

describe("plugin agent/skill bodies", () => {
  // The deferred-schema fallback path. Cowork defers the genealogy tool schemas
  // above a size threshold, except ALWAYS_LOAD in src/tool-schemas.ts, so
  // ToolSearch IS the load path there for every other tool — and a hardcoded
  // `select:mcp__genealogy__…` query resolves to nothing. Bodies must search by
  // bare tool name instead.
  //
  // (Both harnesses set ENABLE_TOOL_SEARCH=true, which *enables* deferral rather
  // than avoiding it — see CLAUDE.md and issue #1110. Either way this rule holds.)
  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? walk(join(dir, e.name))
        : e.name.endsWith(".md")
          ? [join(dir, e.name)]
          : [],
    );
  }

  it("never hardcodes a qualified tool name in a ToolSearch select query", () => {
    const offenders: string[] = [];
    for (const path of walk(pluginRoot)) {
      for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
        if (/select:\s*mcp__/.test(line)) offenders.push(`${path}: ${line.trim()}`);
      }
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  });
});

// A plugin agent's permission surface is frozen here, per agent, as the set of
// BARE tool names it grants and denies.
//
// The assertions above check the SHAPE of each entry — that it names a real
// tool under all three server spellings. Nothing checked the CONTENT: adding a
// tool to `tools:`, or dropping one from `disallowedTools:`, was green. That is
// the change most worth seeing, because no CI job can verify what a grant
// actually binds to at runtime (only a live Cowork session can, and only for the
// spelling it exposes), and a missing deny fails OPEN — record-extractor silently
// regains the broad `research_append` rather than erroring.
//
// This does not judge whether a permission is correct. It makes a change to one
// impossible to land invisibly: the snapshot below has to be edited in the same
// commit, where a reviewer sees it as a diff instead of as one more line in a
// 50-line frontmatter block.
//
// Built-in tools that are not MCP tools (`Read`) stay bare and are pinned here
// too — a widening to `Bash` or `Write` would otherwise slip past the
// `mcp__`-only filter the assertions above use.
//
// Widening one of these is ordinary work. Editing the snapshot is how you say
// you meant it.
const AGENT_PERMISSIONS: Record<string, { tools: string[]; denies: string[] }> = {
  // gps-mentor reviews and must not write: `external_links_search` stores the
  // list it fetches, so the mentor reads the stored list instead (#2995).
  "gps-mentor.md": {
    tools: [
      "evaluation_append",
      "project_context",
      "research_query",
      "sidecar_read",
      "wiki_place_page",
      "wiki_search",
    ],
    denies: [],
  },
  // The only caller permitted to write research.json's proof_summaries; the
  // plugin PreToolUse hook denies that section to everyone else. It holds the
  // BROAD research_append, which is what the hook's caller check — not this
  // list — is doing the work of restricting.
  "proof-conclusion.md": {
    tools: [
      "merge_tree_persons",
      "merge_warnings",
      "project_context",
      "research_append",
      "research_query",
      "source_attachments",
      "tree_correct",
      "tree_edit",
      "tree_query",
    ],
    denies: [],
  },
  // Reads text and writes it through extraction_append's `documents` input,
  // which classifies in code and refuses any classification field (spec §11.7).
  // No research_log_append: extraction_append writes the log entry itself.
  // project_context (#4286): the waiting pages and each one's index, so the page
  // pass names the assertion a reading disputes without a research_query grant.
  "record-structurer.md": {
    tools: ["extraction_append", "project_context", "sidecar_read"],
    denies: [],
  },
  // The only caller permitted to set `search_stop.stopped_because` to a stop-gate value;
  // the plugin PreToolUse hook denies that claim to everyone else. Like
  // proof-conclusion it holds the BROAD research_append, and the hook's caller
  // check — not this list — is what restricts it.
  //
  // Every tree writer is denied, not just `tree_edit`. This agent writes one
  // field on one question and must never reach the tree; a deny naming one of
  // five writers fails open on the other four, silently, and no CI job sees it.
  //
  // `research_append` JOINED that set (#2472): its assertion-`update` op rewrites
  // the tree fact the assertion minted, so the broad writer this agent holds can
  // now reach `tree.gedcomx.json`. Nothing here changes, because nothing here
  // ever restricted it — the hook's caller check plus AGENT_WRITABLE_SECTIONS is
  // what keeps this agent to `questions`, and an op on `assertions` is denied
  // there before the rewrite can run. What IS worth knowing is that the hook
  // binds in Cowork and the hosted path and in NEITHER harness, so a harness run
  // is not evidence about this. The count in the sentence above is now seven.
  "research-exhaustiveness.md": {
    tools: [
      "project_context",
      "research_append",
      "research_query",
      "wiki_read",
    ],
    denies: [],
  },
  // The only caller permitted to write research.json's person_evidence; the
  // plugin PreToolUse hook denies that section to everyone else. Like
  // proof-conclusion it holds the BROAD research_append, and the hook's caller
  // check plus AGENT_WRITABLE_SECTIONS — not this list — is what keeps it to the
  // one section. The grant is the folded skill's own former allowed-tools plus
  // `person_warnings`/`person_quality`, which the monolith reached by invoking
  // the check-warnings SKILL — a route an agent does not have. Widened
  // deliberately (lead review, 2026-09-02) because the warnings pass cannot sit
  // in the routing skill: `/research` may spawn this agent directly, so no
  // plane guarantees the router runs at all. Still no `Read`: the body reaches
  // research.json through research_query. `place_search`, `place_distance` and `wiki_read`
  // were added for #2537: the identity decision measures a move outside the
  // residence cluster and reads the destination's migration page and the
  // country's naming page (ADR-0012), so those facts left the body.
  // `place_distance` alone would be a dead grant — it takes the `standardPlace`
  // only `place_search` returns. `project_context` was added for the same issue:
  // it is the only tool that lists a person's tree spouses and children, which
  // the Household check needs to name an absent spouse (ut_person_evidence_026).
  "person-evidence.md": {
    tools: [
      "materialize_facts",
      "person_warnings",
      "place_distance",
      "place_search",
      "project_context",
      "record_read",
      "research_append",
      "research_query",
      "same_person",
      "source_screen",
      "tree_edit",
      "tree_query",
      "wiki_read",
    ],
    denies: [],
  },
  // The grant is the folded skill's own former allowed-tools plus
  // `image_transcribe` and `Read`. It holds the BROAD `research_append` — unlike
  // record-structurer above, which is pinned OFF it — and nothing narrows that
  // here: this agent writes no hook-routed section, so `AGENT_WRITABLE_SECTIONS`
  // returns None for it and the hook's out-of-lane check never fires. What keeps
  // it to a plan item's `status` is its body's lane rule and this snapshot, which
  // is weaker than a hook and is stated so a reviewer weighs it rather than
  // assuming a guard exists.
  //
  // `image_transcribe` is the page reader: it OCRs host-side and returns a
  // staged ref, a digest and `found`, not the text (#2490), and `sidecar_read`
  // reads a page the agent needs by that ref. `image_read` is deliberately NOT
  // granted; it returns the page inline and a volume browse overflows the
  // transport (PR #718).
  // citation (issue #2799) holds exactly what the skill it replaced declared —
  // `research_append` and `validate_research_schema` — plus two additions with
  // a reason each. `wiki_read`: the probate-office lookup that replaced the
  // Pennsylvania office names in the body (ADR-0012, issue #2262). `Read`: the
  // skill relied on the built-in, and an agent must list it; Step 1 of the body
  // reads research.json and tree.gedcomx.json directly and rules out
  // `project_context` by name, because that projection drops every field this
  // agent works on. `research_query` is deliberately NOT granted: this agent
  // reads the two files itself, and an unneeded query tool is capability a
  // delegation can steer (docs/skill-to-agent-pair-conversion.md, section 2,
  // measured: a routing skill told in prose not to judge, but handed a query
  // tool, judged). `research_append` here is the BROAD grant; citation is held
  // off `sources` creation by the ownership manifest and by its own
  // preconditions, not by tool identity.
  "citation.md": {
    tools: [
      "project_context",
      "research_append",
      "research_query",
      "tree_query",
      "validate_research_schema",
      "wiki_read",
    ],
    denies: [],
  },

  // conflict-resolution (issue #1852) holds the six tools the skill it replaced
  // declared, plus `Read` for research.json and `research_query`, which Step 1
  // reads assertions and person_evidence with. `research_append` is the conflict
  // write, and the plugin hook routes a conflict's analytical product (a
  // resolve or a moot, or any analysis field) to this agent alone. The research-side place
  // tools its folded places guidance lists (collections, volumes, external
  // links, population, wiki place pages) are deliberately absent: it resolves
  // place names and does not search.
  "conflict-resolution.md": {
    tools: [
      "convert_calendar",
      "place_distance",
      "place_search",
      "place_search_all",
      "project_context",
      "research_append",
      "research_query",
      "wiki_read",
    ],
    denies: [],
  },

  // convert-dates (issue #2790) holds the one tool the skill it replaced
  // declared, `convert_calendar`, plus `Read` — retained though the fixed
  // Narration line no longer reads research.json (#4421); `tools:` left unchanged
  // per that ruling. `research_log_append` (#3524): inside a project it logs its
  // result as one `convert_dates` entry; that tool carries no `section`, so no
  // hook routes anything to it.
  "convert-dates.md": {
    tools: [
      "convert_calendar",
      "project_context",
      "research_log_append",
    ],
    denies: [],
  },

  // tree-edit (issue #2805) holds the seven tools the skill it replaced
  // declared, plus `Read` — retained though the fixed Narration line no longer
  // reads research.json (#4421; `tools:` left unchanged). It
  // writes the tree through `tree_edit`, `tree_correct` and
  // `merge_tree_persons`; `ownership.json` names `agent:tree-edit` on the tree
  // persons, relationships and sources rows. It holds no `research_append`, so
  // no hook routes anything to it.
  "tree-edit.md": {
    tools: [
      "merge_tree_persons",
      "person_person_matches",
      "person_record_matches",
      "place_search",
      "place_search_all",
      "project_context",
      "tree_correct",
      "tree_edit",
      "tree_query",
    ],
    denies: [],
  },

  // search-familysearch-wiki (issue #2794) holds the one tool the skill it
  // replaced declared, `wiki_search`, plus `research_log_append` (#3244 option
  // L, U20): its deliverable is one `log` entry carrying the guidance in
  // `notes`, written through the tool so it reaches the hosted ProjectStore.
  // It once held `Write` and `Read` to save a loose `.md` in the project
  // folder, which the hosted worker's read-only `/project` refused (EACCES) and
  // which no store ever saw; both are dropped, and the omission is the
  // restriction. `log` is its only ownership row (`agent:search-familysearch-wiki`).
  "search-familysearch-wiki.md": {
    tools: ["research_log_append", "wiki_search"],
    denies: [],
  },

  // timeline (issue #2797) holds the five tools the skill it replaced declared,
  // plus `Read` -- and plus `project_context` / `research_query`, which the
  // skill USED on every run without declaring. A skill's `allowed-tools` is a
  // grant, not a restriction (CLAUDE.md), so the skill held every registered
  // tool; an agent's `tools:` is an exact-match restriction, so copying one
  // into the other silently removed two. Measured: the skill called
  // `project_context` once and `research_query` two-to-five times per run to
  // read person_evidence and assertions; without them the agent read the raw
  // JSON with `Read` and mis-reported which assertions were linked
  // (ut_timeline_001, run v1_2026-10-05_11-57-10). `place_search` /
  // `place_search_all` resolve event places, `place_distance` feeds the
  // geographic-feasibility check that is this agent's own (check-warnings
  // does not do geography), `wiki_read` fetches each residence country's
  // census schedule, and `research_append` persists the one `timelines`
  // entry the hook lane allows it. Issue #3516 PR D: a person timeline is
  // `timeline_build`'s, built in code, and with nothing linked the agent runs
  // `extraction_append({ personId })` once before building again (lead, 2026-10-20).
  "timeline.md": {
    tools: [
      "extraction_append",
      "place_distance",
      "place_search",
      "place_search_all",
      "project_context",
      "research_append",
      "research_query",
      "timeline_build",
      "wiki_read",
    ],
    denies: [],
  },

  // locality-guide runs its whole survey through `locality_survey` (issue #4602),
  // which replaced the six survey tools it held, so no partial survey can be made
  // by hand. `wiki_read` and `wiki_search` stay for a page the survey left out.
  "locality-guide.md": {
    tools: [
      "locality_survey",
      "place_search",
      "place_search_all",
      "project_context",
      "research_append",
      "wiki_read",
      "wiki_search",
      "wikipedia_search",
    ],
    denies: [],
  },

  // The folded historical-context skill (issue #2800) holds the six tools that
  // skill declared, plus the built-in `Read` for research.json's
  // narration_guidance, plus `research_log_append` (#3244 option L): inside a
  // project it logs its lookups and one `historical_context` entry carrying the
  // full overview, which otherwise lived only in the chat. No `Write` and no
  // other project-state tool. No spawn tool: a request belonging to
  // locality-guide, search-records, translation, convert-dates or
  // conflict-resolution is handed BACK by name for the main thread to spawn
  // (lead ruling 2026-09-23).
  "historical-context.md": {
    tools: [
      "place_population",
      "place_search",
      "place_search_all",
      "project_context",
      "research_log_append",
      "wiki_read",
      "wiki_search",
      "wikipedia_search",
    ],
    denies: [],
  },

  // New agent (issue #3273), not a conversion, no hook route. It surveys before a
  // project exists, so it holds no `Read`, no `project_context` and no writer:
  // there is no research.json to read or write. `tree_gaps` finds the holes;
  // The pending hints and the collection coverage arrive on each hole as
  // `pendingHints` and `coverage`; the agent calls nothing else.
  "tree-survey.md": {
    tools: [
      "tree_gaps",
    ],
    denies: [],
  },

  // New agent (issue #3521), one-shot and project-free: after a FamilySearch
  // records search it lists curated external collections with prefilled links.
  // No `Read`, no `project_context` and no writer, so "writes nothing" is
  // structural. `build_external_search_url` logs only when given a `projectPath`,
  // which the body never passes.
  "where-else-to-search.md": {
    tools: [
      "place_search",
      "external_links_search",
      "build_external_search_url",
    ],
    denies: [],
  },

  // New agent (issue #3522), one spawn per full-text hit: it reads the hit with
  // `sidecar_read`, the target and its one-hop family with `project_context` and
  // `tree_query`, and writes one `hit_verdicts` row through `research_append`
  // (its hook lane). A Match is labelled, not extracted (lead, 2026-10-18), so
  // no `extraction_append`; and no `research_query` and no `Read`.
  "evaluate-search-results.md": {
    tools: [
      "project_context",
      "research_append",
      "sidecar_read",
      "tree_query",
    ],
    denies: [],
  },

  // search-hints (issue #2029) reviews FamilySearch hints. Triage reads:
  // `person_record_matches` for the pending matches, `research_query` to find a
  // hint the project already extracted, `record_read` per hint,
  // `image_transcribe` + `sidecar_read` to read the image before recommending
  // against a hint (the tool stages the page and returns its ref, #2490), `person_read`
  // and `Read` for the tree person. Record mode writes one log entry per decided
  // hint through `research_log_append`. No `research_append`, so no hook lane.
  "search-hints.md": {
    tools: [
      "image_transcribe",
      "person_read",
      "person_record_matches",
      "record_read",
      "research_append",
      "research_log_append",
      "research_query",
      "sidecar_read",
      "tree_query",
    ],
    denies: [],
  },

  // Cost-motivated conversion (issue #2243), not a hook route: the grant is the
  // deleted skill's twelve `allowed-tools`. `Read` is for tree.gedcomx.json only (the subject's facts and subjectId, which no tool returns);
  // the body forbids reading research.json and queries the plan through research_query. `research_append` writes
  // plan-item status only (a lane in guard_project_files.py, a repo requirement).
  "search-records.md": {
    tools: [
      "catalog_search",
      "extraction_append",
      "project_context",
      "record_read",
      "record_search",
      "research_append",
      "research_log_append",
      "research_query",
      "tree_query",
    ],
    denies: [],
  },
  "search-images.md": {
    tools: [
      "catalog_search",
      "image_index",
      "image_search",
      "image_transcribe",
      "project_context",
      "research_append",
      "research_log_append",
      "research_query",
      "sidecar_read",
      "volume_bisect",
      "volume_search",
    ],
    denies: [],
  },
  // Cost- and context-motivated conversion (issue #2120), not a hook route.
  // The grant is derived from what the folded body actually calls: step 1 reads
  // plans and log with research_query; step 6 reads one hit's transcript with
  // sidecar_read (#4311 — a `Read` of the staged file finds nothing on a
  // connector); and wiki_search / wiki_read are called in the pre-work block of
  // step 3. `Read` stays for folder mode.
  "search-full-text.md": {
    tools: [
      "Read",
      "fulltext_search",
      "get_name_variants",
      "project_context",
      "research_append",
      "research_log_append",
      "research_query",
      "sidecar_read",
      "source_attachments",
      "wiki_read",
      "wiki_search",
    ],
    denies: [],
  },
  // Cost- and context-motivated conversion (issue #2115), not a hook route.
  // The grant is derived from what the folded body actually CALLS, not from the
  // former skill's `allowed-tools`, which listed `research_append` alone: that
  // field is a grant and never constrained the skill, since production and the
  // unit harness both hand a skill every registered MCP tool. An agent's
  // `tools:` is exact-match restrictive, so copying that one-entry list would
  // have spawned an agent that cannot read project state — and, because one
  // entry resolves, the runtime's zero-tools refusal would NOT have fired.
  // `Read` is required for tree.gedcomx.json (persons' dates, places and
  // sources); the body forbids reading research.json with it.
  "question-selection.md": {
    tools: [
      "census_children_gap",
      "project_context",
      "research_append",
      "research_query",
      "tree_query",
    ],
    denies: [],
  },

  // The folded search-external-sites skill (issue #2802): its seven tools plus
  // `project_context`, which is how a triage invocation finds the open hand-off
  // in `awaitingUser`. `Read` opens a capture in folder mode; with an
  // `uploadUrl`, `sidecar_read` reads an upload's text and `image_transcribe` an
  // upload with none (issue #3990). No wiki tools: the parish page arrives in the
  // delegation as `baseUrl`. `catalog_search` (issue #4428) is step 2b's
  // cross-check for archion/matricula: whether FamilySearch filmed the same
  // church register, and whether that film is online.
  "search-external-sites.md": {
    tools: [
      "Read",
      "build_external_search_url",
      "catalog_search",
      "collections_search",
      "external_links_search",
      "image_transcribe",
      "place_search",
      "project_context",
      "research_append",
      "research_log_append",
      "research_query",
      "sidecar_read",
    ],
    denies: [],
  },

  // survey-surname (issue #2065) holds three MCP tools. place_search
  // resolves the state/county. record_search with projectPath stages results.
  // research_log_append logs each search page, and the household table as one
  // more `log` entry (`tool: "survey_surname"`, the table in `notes`; #3244
  // option L, issue #3414), written through the tool so it reaches the hosted
  // ProjectStore. It once held the built-in `Write` to save a loose
  // `surname-survey-*.md`, which the hosted worker's read-only `/project`
  // refused (EACCES) and no store ever saw; that grant is dropped.
  // No research_append: the log section is written via research_log_append,
  // which takes no section argument. No Read: builds from inline stubs.
  "survey-surname.md": {
    tools: [
      "place_search",
      "project_context",
      "record_search",
      "research_log_append",
    ],
    denies: [],
  },

  // The folded check-warnings skill (issue #2118). `person_quality` is absent by
  // lead ruling 2026-09-27. No `Read`: with it the agent read research.json and
  // the tree and reported what it found there instead of the tool's answer (4
  // of 39 confirmation runs, 2026-09-28); callers pass person ids. Still no
  // `Read` after issue #3260: `census_children_gap` reads the mother's children
  // from the tree itself (tree mode), and an empty folder is detected from
  // `person_warnings`' own `no_project` answer, so neither needs a file read.
  // `research_log_append` (#3524): inside a project it logs its report as one
  // `check_warnings` entry, and writes nothing else.
  "check-warnings.md": {
    tools: ["person_warnings", "census_children_gap", "research_log_append"],
    denies: [],
  },

  // The folded validate-schema skill (issue #2798) holds the one tool that skill
  // declared. No `Read`: the tool reads both project files itself, and nothing
  // in the body reads a file directly. `research_log_append` (#3524): inside a
  // project it logs its report as one `validate_schema` entry; that tool carries
  // no `section`, so no hook route.
  "validate-schema.md": {
    tools: ["validate_research_schema", "research_log_append"],
    denies: [],
  },

  // search-wikipedia (issue #2795) holds the one tool the skill it replaced
  // declared — `wikipedia_search` — plus `research_log_append` (#3244 option L,
  // U20): its deliverable is one `log` entry carrying the article summary in
  // `notes`, written through the tool so it reaches the hosted ProjectStore and
  // stays inside the graded subject, where `test_one_log_entry_appended` sees
  // it. It once held the built-in `Write` (review-ready 2026-09-24) to save a
  // loose `.md`, which the hosted worker's read-only `/project` refused (EACCES)
  // and no store ever saw; that grant is dropped.
  //
  // Nothing else is granted, and the omissions are the restriction: no `Read`
  // (the body inlines its own template rather than reading one — the skill's
  // `templates/` directory is deleted with it), and no spawn tool, because a
  // request belonging to historical-context, locality-guide or
  // search-familysearch-wiki is handed BACK by name for the main thread to
  // spawn (lead ruling 2026-09-23). `agent-tool-names.test.ts` fails a Task or
  // Agent grant outright; this comment records that the omission is deliberate
  // rather than an oversight.
  "hypothesis-tracking.md": {
    tools: [
      "project_context",
      "research_append",
      "research_query",
      "validate_research_schema",
    ],
    denies: [],
  },
  "search-wikipedia.md": {
    tools: ["research_log_append", "wikipedia_search"],
    denies: [],
  },

  // The folded source-evaluation skill (issue #2796) holds the four tools that
  // skill declared, plus `Read` for the name match against tree.gedcomx.json
  // (the fixed Narration line no longer reads research.json, #4421). `person_warnings` (issue
  // #2942) runs the impossible-date check over the project tree when it holds
  // the audited person; it reads the tree and writes nothing.
  // `research_log_append` (#3524): inside a project it logs its report as one
  // `source_evaluation` entry and writes nothing else; that tool carries no
  // `section`, so still no hook route. A request belonging to conflict-resolution,
  // check-warnings or extraction is handed back by name, so no spawn tool.
  "source-evaluation.md": {
    tools: [
      "person_quality",
      "person_read",
      "person_warnings",
      "project_context",
      "record_read",
      "research_log_append",
      "source_attachments",
      "source_screen",
    ],
    denies: [],
  },

  // translation holds `Read` for an image path outside the project and
  // `research_log_append` (#3524): inside a project it logs its translation as
  // one `translation` entry. `image_transcribe` and `sidecar_read` read a
  // project upload or staged transcription (#4311), which `Read` cannot reach on
  // a connector.
  "translation.md": {
    tools: [
      "Read",
      "image_transcribe",
      "project_context",
      "research_log_append",
      "sidecar_read",
    ],
    denies: [],
  },

  // The folded init-project skill (issue #2122) holds the tools that skill
  // declared less `place_search` (project_create standardizes places), plus
  // `Read`, which it had as the main thread: a large `person_read` result is
  // persisted to a file the agent pages through. Its `research_append` is laned
  // to `project` (which it owns), `researcher_profile` and `sources`
  // (guard_project_files.py). It reviews nothing and spawns nothing,
  // so no spawn tool. Its guard is `project_exists` (#4848), a yes or no that
  // gives a Haiku agent no project status to describe instead of handing back;
  // it holds no `project_context`, whose status it fetched anyway, and reads a
  // relative's parent and spouse slots off project_create's summary instead.
  "init-project.md": {
    tools: [
      "project_create",
      "project_exists",
      "research_append",
      "tree_edit",
    ],
    denies: [],
  },

  // The folded research-plan skill (issue #2116): the eight tools its
  // `allowed-tools` declared, plus `research_query` and `project_context`,
  // which its committed runs call to read plans, the log and the localities
  // entries though the skill never declared them. `Read` is for
  // tree.gedcomx.json (the fixed Narration line no longer reads research.json, #4421). Its `research_append` is laned to
  // `plans` and `plan_items` (guard_project_files.py). It hands searches back
  // rather than spawning them, so no spawn tool.
  "research-plan.md": {
    tools: [
      "collections_search",
      "external_links_search",
      "person_read",
      "place_search",
      "place_search_all",
      "project_context",
      "research_append",
      "research_query",
      "tree_query",
      "volume_search",
      "wiki_read",
    ],
    denies: [],
  },
};

/** Bare name for an MCP entry; non-MCP built-ins (`Read`) pass through as-is. */
function bareOrBuiltin(entry: string): string {
  return entry.startsWith("mcp__") ? bareName(entry) : entry;
}

describe("plugin agent permission surface", () => {
  it("pins every agent that ships", () => {
    // Without this, adding a NEW agent — the easiest way to introduce a broad
    // grant — adds no snapshot and the per-agent loop below simply never runs
    // for it.
    expect(
      Object.keys(AGENT_PERMISSIONS).sort(),
      "an agent was added or removed: update AGENT_PERMISSIONS to match",
    ).toEqual([...agentFiles].sort());
  });

  for (const file of agentFiles) {
    const expected = AGENT_PERMISSIONS[file];
    if (!expected) continue; // reported by the test above

    describe(file, () => {
      const text = readFileSync(join(agentsDir, file), "utf8");
      const granted = [...new Set(extractList(text, "tools").map(bareOrBuiltin))].sort();
      const denied = [...new Set(extractList(text, "disallowedTools").map(bareOrBuiltin))].sort();

      it("grants exactly the pinned tools", () => {
        expect(
          granted,
          `${file}'s tools: no longer matches AGENT_PERMISSIONS. If you meant to widen ` +
            `what this agent can call, update the snapshot in the same commit so the ` +
            `change is reviewable as a diff.`,
        ).toEqual([...expected.tools].sort());
      });

      it("denies exactly the pinned tools", () => {
        expect(
          denied,
          `${file}'s disallowedTools: no longer matches AGENT_PERMISSIONS. A deny removed ` +
            `here fails OPEN and silently — the agent regains the tool with no error ` +
            `anywhere. Update the snapshot only if that is what you intend.`,
        ).toEqual([...expected.denies].sort());
      });
    });
  }
});

// A built-in (non-MCP) tool named in an agent BODY must be a tool that agent can
// actually call — i.e. it is GRANTED in the agent's `tools:` frontmatter
// (issue #1635).
//
// `disallowedTools:` is NOT a second source of permission. A deny binds even
// under `bypassPermissions` (CLAUDE.md § "Dual-spelled tool names"), so a body
// naming a denied built-in is the same defect as naming an ungranted one —
// billed on every invocation, never executable. No agent denies a built-in
// today, so this flags nothing in the current corpus; the synthetic case below
// is what holds the rule, since a corpus with no instance cannot.
//
// `check_rubric_tool_drift.py` already does the MCP-name side of this for agent
// bodies and is CI-wired, but its vocabulary is the .mcpb manifest's MCP tool
// names, so a BUILT-IN named in a body — `ToolSearch`, `Glob`, `Bash` — is
// checked by nothing, and the closest check is warn-only. The defect that proved
// the gap: record-extractor.md instructed the agent to recover a deferred
// persistence tool "via ToolSearch", a built-in it does not hold and its
// MCP-only `tools:` list cannot carry — billed on every invocation of the
// most-invoked agent, never executable, and green in CI.
//
// Vocabulary is built-in names that are NOT ordinary English, so a bare mention
// is a real tool reference. `Read` / `Write` / `Edit` / `Task` are EXCLUDED —
// they are verbs in these bodies ("Read exactly ONE image per invocation",
// "Write the narrative markdown") — mirroring COMMON_WORD_EXEMPTIONS in
// check_rubric_tool_drift.py. Bare occurrences are matched, not only backticked
// ones: the motivating defect carries no backticks. No "imperative context"
// classifier — measured at 7a30786b this vocabulary matched exactly one line
// across all six bodies, so a plain mention rule is already precise and a
// classifier would only ever fit the one defect it was written against.
//
// Scope is agent bodies only. `skills/*/SKILL.md` is out: `allowed-tools` is a
// grant not a restriction, the main thread holds every tool, and the two skill
// bodies naming ToolSearch are correct.
const BUILTIN_TOOL_VOCAB = [
  "ToolSearch",
  "Glob",
  "Grep",
  "Bash",
  "WebFetch",
  "WebSearch",
  "NotebookEdit",
  "TodoWrite",
  "SlashCommand",
  "AskUserQuestion",
  "MultiEdit",
] as const;

/** 1-based line where frontmatter closes, or 0 if none. Scan the BODY only —
 *  a granted built-in legitimately appears in the `tools:` block above. */
function agentBodyStart(lines: string[]): number {
  if (lines[0]?.trim() !== "---") return 0;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") return i + 1;
  }
  return 0; // unterminated — treat the whole file as body rather than skip it
}

// Built-in body mentions that existed when this lint landed, keyed on
// (agent file, trimmed line text) — never a line number; these files move by
// dozens of lines a week (the reasoning is spelled out in no-issue-refs.test.ts).
// This is not an escape hatch for an inconvenient lint: a new mention gets the
// tool granted or the line removed, not a row here.
const BUILTIN_BODY_ALLOWLIST: { file: string; word: string; text: string; reason: string }[] = [
];

interface BuiltinHit {
  file: string;
  lineNo: number;
  word: string;
  text: string;
}

/** Split from the disk read so the non-vacuity guard below can drive the real
 *  scanner over a synthetic body. Testing the vocabulary in isolation would not
 *  cover `agentBodyStart`, the held-set, or the match wiring. */
function builtinHitsInText(file: string, text: string): BuiltinHit[] {
  // `tools:` ONLY. A deny is not a grant — it binds even under
  // `bypassPermissions` — so a body naming a DENIED built-in is the same defect
  // as naming an ungranted one, and must flag too.
  const held = new Set(extractList(text, "tools").map(bareOrBuiltin));
  const lines = text.split(/\r?\n/);
  const hits: BuiltinHit[] = [];
  for (let i = agentBodyStart(lines); i < lines.length; i++) {
    for (const word of BUILTIN_TOOL_VOCAB) {
      if (held.has(word)) continue; // the agent holds it — a body mention is fine
      if (new RegExp(`\\b${word}\\b`).test(lines[i])) {
        hits.push({ file, lineNo: i + 1, word, text: lines[i].trim() });
      }
    }
  }
  return hits;
}

function builtinHitsInAgent(file: string): BuiltinHit[] {
  return builtinHitsInText(file, readFileSync(join(agentsDir, file), "utf8"));
}

const allBuiltinHits = agentFiles.flatMap(builtinHitsInAgent);

function isAllowedBuiltinHit(h: BuiltinHit): boolean {
  // Keyed on `word` as well as file+text: one line can name two built-ins, and
  // without this a row excusing the first silently excuses the second too.
  return BUILTIN_BODY_ALLOWLIST.some(
    (a) => a.file === h.file && a.text === h.text && a.word === h.word,
  );
}

describe("plugin agent bodies name no built-in tool the agent cannot call", () => {
  it("the grant/deny overlap rule still detects an overlap", () => {
    // Same anti-silent-zero argument as the canary below, and it bites harder
    // here: no agent ships a deny at all now, so the per-agent arm has NOTHING
    // to fail on and would report coverage it does not have. Drives the real
    // `grantedAndDenied` over a synthetic frontmatter so the parse, the
    // bare-name mapping and the set intersection are all covered.
    const head = ["---", "name: probe", "tools:", "  - mcp__genealogy__record_read"];
    const clean = [...head, "---", "", "body"].join("\n");
    const overlapping = [
      ...head,
      "disallowedTools:",
      "  - mcp__Genealogy_Research__record_read",
      "---",
      "",
      "body",
    ].join("\n");

    expect(grantedAndDenied(clean), "a deny-free agent must not report an overlap").toEqual([]);
    expect(
      grantedAndDenied(overlapping),
      "the overlap rule no longer fires — the per-agent arm passes vacuously, and " +
        "nothing would catch a deny that makes the runtime refuse an agent",
    ).toEqual(["record_read"]);
  });

  it("the scanner still detects a built-in mention", () => {
    // The anti-silent-zero guard that OUTLIVES the allow-list, which is now
    // empty — nothing in the corpus exercises the scanner, so this is the only
    // thing proving it fires. Measured before this guard: with the row removed AND
    // BUILTIN_TOOL_VOCAB emptied, the whole file passed 75/75 — green, zero
    // coverage. Drives the REAL scanner over a synthetic body, so it covers the
    // vocabulary, the word-boundary regex, `agentBodyStart` and the held-set
    // together; asserting on the vocabulary alone would miss the wiring.
    // Corpus-independent on purpose, so no agent-body edit can retire it.
    const probe = [
      "---",
      "name: probe",
      "tools:",
      "  - mcp__genealogy__record_read",
      "---",
      "",
      "If a persistence tool shows as deferred, load it via ToolSearch.",
    ].join("\n");
    expect(
      builtinHitsInText("probe.md", probe).map((h) => h.word),
      "the built-in scanner no longer detects an ungranted body mention — every " +
        "offenders check below would pass vacuously",
    ).toContain("ToolSearch");

    // The other direction: a GRANTED built-in must not be flagged, or the lint
    // would fire on every legitimate mention and get muted.
    const granted = probe.replace(
      "  - mcp__genealogy__record_read",
      "  - mcp__genealogy__record_read\n  - ToolSearch",
    );
    expect(builtinHitsInText("probe.md", granted).map((h) => h.word)).not.toContain("ToolSearch");

    // A DENIED built-in must flag: a deny binds even under `bypassPermissions`,
    // so the agent cannot call it and the prose is unexecutable either way. No
    // agent denies a built-in today, so nothing in the corpus exercises this —
    // which is exactly why it is pinned synthetically rather than left to a
    // future body edit to discover.
    const denied = probe.replace(
      "---\n\nIf a persistence tool",
      "disallowedTools:\n  - ToolSearch\n---\n\nIf a persistence tool",
    );
    expect(
      builtinHitsInText("probe.md", denied).map((h) => h.word),
      "a body naming a DENIED built-in is no longer flagged — a deny is not a grant",
    ).toContain("ToolSearch");
  });

  it("scans a non-empty body in every agent", () => {
    // The anti-silent-zero guard, and it must NOT be `agentFiles.length > 0`:
    // that only repeats "finds the plugin agents" above and proves nothing about
    // the body scanner. A frontmatter-boundary bug that made agentBodyStart
    // return past end-of-file would scan zero lines, every offenders check would
    // pass vacuously, and CI would stay green — the exact failure mode this lint
    // exists to catch, reproduced in the lint itself. Assert real body lines were
    // available to scan, independent of the allow-list, which is now empty.
    for (const file of agentFiles) {
      const lines = readFileSync(join(agentsDir, file), "utf8").split(/\r?\n/);
      expect(
        lines.length - agentBodyStart(lines),
        `${file}: no body below the frontmatter for the built-in lint to scan`,
      ).toBeGreaterThan(0);
    }
  });

  it("names no built-in tool the agent's tools: does not grant", () => {
    const offenders = allBuiltinHits
      .filter((h) => !isAllowedBuiltinHit(h))
      .map(
        (h) =>
          `${h.file}:${h.lineNo} names built-in ${h.word}, which its tools: does not ` +
          `grant (a deny is not a grant) — ${h.text}`,
      );
    expect(
      offenders,
      "an agent body instructs the agent to use a built-in tool its tools: does not grant " +
        "(a deny is not a grant — it binds even under bypassPermissions). It is billed on " +
        "every invocation and can never execute. Grant the tool in tools:, remove the " +
        "mention, or add a reasoned allow-list entry if pre-existing.",
    ).toEqual([]);
  });

  describe("allow-list entries are still needed", () => {
    // Vitest fails a suite that registers no test ("No test found in suite"),
    // so an empty allow-list needs a placeholder to hold the block open. It
    // disappears the moment a row is added, which is when the per-row checks
    // below start registering — the two are mutually exclusive by construction.
    if (BUILTIN_BODY_ALLOWLIST.length === 0) {
      it("the allow-list is empty, so there is nothing to re-check", () => {
        expect(BUILTIN_BODY_ALLOWLIST).toHaveLength(0);
      });
    }

    for (const { file, word, text, reason } of BUILTIN_BODY_ALLOWLIST) {
      it(`${file} still contains its allowed line (${reason})`, () => {
        const stillMatches = allBuiltinHits.some(
          (h) => h.file === file && h.text === text && h.word === word,
        );
        expect(
          stillMatches,
          `allow-list entry for ${file} no longer matches any body line — the prose was ` +
            "removed or reworded (or the tool was granted), so delete the stale entry",
        ).toBe(true);
      });
    }
  });
});
