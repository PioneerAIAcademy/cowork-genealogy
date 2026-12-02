/**
 * Ranking of external_links_search's inline rows for one searched record type
 * (docs/specs/external-links-search-tool-spec.md, "Ranking"). Pure: the tool and
 * the eval mock (eval/harness/harness/mock_mcp.py) both run it, so the rule has one
 * definition. The mock ranks the rows its fixture holds: a fixture with no
 * `stored_rows` has no upstream record types, so it ranks on `linkText` alone.
 */

/** The recordType values with a pattern. Any other value is unknown: no reordering. */
export const RECORD_TYPE_PATTERNS: Readonly<Record<string, RegExp>> = {
  military:
    /\b(military|army|navy|marines?|muster|regiments?|soldiers?|sailors?|veterans?|pensions?|pensioners?|draft|enlist\w*|bounty|war)\b/i,
};

/** The one row shape the ranking reads. Years are numbers or numeric strings. */
export interface RankRow {
  linkText: string;
  recordTypes?: readonly string[];
  startYear?: number | string | null;
  endYear?: number | string | null;
}

export interface RankOptions {
  recordType?: unknown;
  startYear?: number;
  endYear?: number;
}

function year(y: number | string | null | undefined): number | null {
  if (y === null || y === undefined || y === "") return null;
  const n = typeof y === "number" ? y : Number.parseInt(y, 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Whether a span overlaps [startYear, endYear]. An undated span (both null)
 * overlaps everything; a one-sided span is that single year; a missing bound is
 * open.
 */
export function overlaps(
  rowStart: number | null,
  rowEnd: number | null,
  startYear?: number,
  endYear?: number,
): boolean {
  if (rowStart === null && rowEnd === null) return true;
  const lo = rowStart ?? (rowEnd as number);
  const hi = rowEnd ?? (rowStart as number);
  return lo <= (endYear ?? Infinity) && hi >= (startYear ?? -Infinity);
}

/** The pattern for a recordType, or null when the value is not a known type. */
export function recordTypePattern(recordType: unknown): RegExp | null {
  if (typeof recordType !== "string") return null;
  const key = recordType.trim().toLowerCase();
  return Object.hasOwn(RECORD_TYPE_PATTERNS, key) ? RECORD_TYPE_PATTERNS[key] : null;
}

/**
 * The order to serve `rows` in, as indices into `rows`. With a known
 * recordType, a stable sort into five tiers:
 *   1. dated, overlapping the years, matching the type;
 *   2. dated, overlapping the years;
 *   3. undated, matching the type;
 *   4. undated;
 *   5. dated, outside the years.
 * With no recordType or an unknown one, the order is unchanged.
 */
export function rankExternalLinks(rows: readonly RankRow[], opts: RankOptions = {}): number[] {
  const identity = rows.map((_, i) => i);
  const pattern = recordTypePattern(opts.recordType);
  if (pattern === null) return identity;
  const tier = (r: RankRow): number => {
    const s = year(r.startYear);
    const e = year(r.endYear);
    const matches =
      pattern.test(r.linkText ?? "") || (r.recordTypes ?? []).some((t) => pattern.test(t));
    if (s === null && e === null) return matches ? 3 : 4;
    if (!overlaps(s, e, opts.startYear, opts.endYear)) return 5;
    return matches ? 1 : 2;
  };
  const tiers = rows.map(tier);
  return identity.sort((a, b) => tiers[a] - tiers[b] || a - b);
}
