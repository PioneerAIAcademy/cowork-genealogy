/**
 * Citations of paths and make targets the lite cut and the old-stack cleanup deleted, in docs
 * whose rewrite is still pending (docs/specs/volume-search-tool-spec.md, the dependency advisories,
 * docs/architecture.md and docs/specs/feedback-json-spec.md). Every other doc had its citations
 * fixed instead. Only a deletion adds an entry here; nothing else may, and that rewrite empties
 * the list.
 *
 * A citation is exempt only while its exact (file, kind, cited) triple is listed. An entry
 * whose file no longer cites it, or whose cited path, link, command or make target exists
 * again, fails doc-links.test.ts, so the list cannot become a blanket exemption. Entries carry
 * no line numbers: reflowing a listed line still passes. A second mention of an already-listed
 * path in the same file also passes — the triple is the unit, not the occurrence.
 */
export type RetiredKind = "path" | "link" | "slash" | "make";

export const RETIRED_BY_LITE_CUT: { file: string; kind: RetiredKind; cited: string }[] = [
  { file: "docs/architecture.md", kind: "path", cited: "docs/plan/research-performance-2026-07-27.md" },
  // The web workbench, apps/mcp-viewer, the Elastic Beanstalk bundles and the prototype worker.
  { file: "docs/specs/feedback-json-spec.md", kind: "path", cited: "docs/specs/feedback-case-spec.md" },
  { file: "docs/specs/feedback-json-spec.md", kind: "path", cited: "docs/specs/guardrail-enforcement-spec.md" },
  { file: "docs/dependency-security-advisories.md", kind: "path", cited: "apps/server/sandbox/requirements.txt" },
  { file: "docs/specs/volume-search-tool-spec.md", kind: "path", cited: "eval/fixtures/mcp/volume-search-*.json" },
  { file: "docs/specs/volume-search-tool-spec.md", kind: "path", cited: "eval/harness/harness/mock_mcp.py" },
  { file: "docs/specs/volume-search-tool-spec.md", kind: "path", cited: "eval/harness/tests/unit/test_mock_mcp.py" },
];

export function isRetiredByLiteCut(file: string, kind: RetiredKind, cited: string): boolean {
  return RETIRED_BY_LITE_CUT.some((e) => e.file === file && e.kind === kind && e.cited === cited);
}
