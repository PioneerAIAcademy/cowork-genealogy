/**
 * Citations of paths and make targets the lite cut and the old-stack cleanup deleted, in docs
 * whose rewrite is still pending (the live-tool specs, the e2e docs, ADR-0001, the dependency
 * advisories and docs/task-lifecycle.md). Every other doc had its citations fixed instead. Only
 * a deletion adds an entry here; nothing else may, and that rewrite empties the list.
 *
 * A citation is exempt only while its exact (file, kind, cited) triple is listed. An entry
 * whose file no longer cites it, or whose cited path, link, command or make target exists
 * again, fails doc-links.test.ts, so the list cannot become a blanket exemption. Entries carry
 * no line numbers: reflowing a listed line still passes. A second mention of an already-listed
 * path in the same file also passes — the triple is the unit, not the occurrence.
 */
export type RetiredKind = "path" | "link" | "slash" | "make";

export const RETIRED_BY_LITE_CUT: { file: string; kind: RetiredKind; cited: string }[] = [
  { file: ".claude/skills/compare-state/SKILL.md", kind: "link", cited: "../../../docs/specs/feedback-case-spec.md" },
  { file: ".claude/skills/compare-state/SKILL.md", kind: "path", cited: "docs/specs/feedback-case-spec.md" },
  { file: ".claude/skills/find-big-wins/SKILL.md", kind: "path", cited: "docs/adrs/ADR-0004-dual-spell-mcp-tool-names-in-agent-frontmatter.md" },
  { file: ".claude/skills/find-big-wins/SKILL.md", kind: "path", cited: "docs/adrs/ADR-0008-sync-schema-copies-eliminate-generate-or-lint.md" },
  { file: ".claude/skills/find-big-wins/SKILL.md", kind: "path", cited: "docs/adrs/ADR-0010-record-structural-bets-in-a-ledger.md" },
  { file: ".claude/skills/find-big-wins/SKILL.md", kind: "path", cited: "docs/diagnoses/" },
  { file: ".claude/skills/find-big-wins/SKILL.md", kind: "path", cited: "docs/e2e-run-latency-findings.md" },
  { file: ".claude/skills/find-big-wins/SKILL.md", kind: "path", cited: "docs/record-extraction-judge-audit.md" },
  { file: ".claude/skills/find-big-wins/SKILL.md", kind: "path", cited: "docs/specs/guardrail-enforcement-spec.md" },
  { file: "docs/architecture.md", kind: "path", cited: "docs/plan/research-performance-2026-07-27.md" },
  // The web workbench, apps/mcp-viewer, the Elastic Beanstalk bundles and the prototype worker.
  { file: "docs/specs/feedback-json-spec.md", kind: "path", cited: "docs/specs/feedback-case-spec.md" },
  { file: "docs/specs/feedback-json-spec.md", kind: "path", cited: "docs/specs/guardrail-enforcement-spec.md" },
  { file: "docs/adrs/ADR-0001-run-network-code-on-the-host.md", kind: "path", cited: "apps/server/app/fs_oauth.py" },
  { file: "docs/dependency-security-advisories.md", kind: "path", cited: "eval/harness/tests/unit/test_sdk_pin_matches_hosted.py" },
  { file: "docs/dependency-security-advisories.md", kind: "path", cited: "apps/server/sandbox/requirements.txt" },
  { file: "docs/e2e-testing-guide.md", kind: "path", cited: "eval/harness/e2e/orchestrator.py" },
  { file: "docs/specs/build-external-search-url-tool-spec.md", kind: "path", cited: "eval/fixtures/scenarios/mid-research-flynn/research.json" },
  { file: "docs/specs/build-external-search-url-tool-spec.md", kind: "path", cited: "docs/specs/schemas/ownership.json" },
  { file: "docs/specs/catalog-search-tool-spec.md", kind: "path", cited: "eval/fixtures/mcp/catalog-search-*.json" },
  { file: "docs/specs/catalog-search-tool-spec.md", kind: "path", cited: "eval/fixtures/mcp/" },
  { file: "docs/specs/e2e-test-spec.md", kind: "path", cited: "packages/engine/old-stack-runtime/main-thread.json" },
  { file: "docs/specs/e2e-test-spec.md", kind: "path", cited: "eval/harness/e2e/orchestrator.py" },
  { file: "docs/specs/e2e-test-spec.md", kind: "path", cited: "eval/harness/e2e/turn_loop.py" },
  { file: "docs/specs/e2e-test-spec.md", kind: "path", cited: "eval/harness/e2e/stop_checker.py" },
  { file: "docs/specs/e2e-test-spec.md", kind: "path", cited: "packages/engine/mcp-server/tests/guard-cases/unpersisted-conflict-resolution.json" },
  { file: "docs/specs/e2e-test-spec.md", kind: "path", cited: "apps/server/app/agent/real_agent.py" },
  { file: "docs/specs/fulltext-search-tool-spec.md", kind: "path", cited: "eval/harness/harness/mock_mcp.py" },
  { file: "docs/specs/record-read-tool-spec.md", kind: "path", cited: "eval/harness/harness/mock_mcp.py" },
  { file: "docs/specs/tree-gaps-tool-spec.md", kind: "path", cited: "eval/fixtures/mcp/tree-gaps-*.json" },
  { file: "docs/specs/volume-search-tool-spec.md", kind: "path", cited: "eval/fixtures/mcp/volume-search-*.json" },
  { file: "docs/specs/volume-search-tool-spec.md", kind: "path", cited: "eval/harness/harness/mock_mcp.py" },
  { file: "docs/specs/volume-search-tool-spec.md", kind: "path", cited: "eval/harness/tests/unit/test_mock_mcp.py" },
  { file: "docs/specs/wiki-page-tool-spec.md", kind: "path", cited: "eval/fixtures/mcp/" },
  { file: "docs/specs/wiki-page-tool-spec.md", kind: "path", cited: "eval/fixtures/mcp/wiki-read-*.json" },
  { file: "docs/specs/wiki-page-tool-spec.md", kind: "path", cited: "eval/fixtures/mcp/wiki-place-page-*.json" },
  { file: "docs/task-lifecycle.md", kind: "make", cited: "server" },
];

export function isRetiredByLiteCut(file: string, kind: RetiredKind, cited: string): boolean {
  return RETIRED_BY_LITE_CUT.some((e) => e.file === file && e.kind === kind && e.cited === cited);
}
