// materialize_facts — I/O types (spec docs/specs/tree-materialization-spec.md §4).
//
// Two op shapes, and the difference matters. The PERSONA op takes REFERENCES
// only (a persona = recordId + recordRole, plus the target personId) and reads
// the persona's assertions from research.json itself, so the LLM never
// hand-assembles a document and cannot drop the provenance chain. The
// NAMED-PARTY op (§4.6) serves a party who has no persona to reference — a
// bride named inside the groom's marriage assertion — so it necessarily takes
// one piece of caller-supplied data, her name, and nothing else: the tool
// resolves and enforces the source-ref the caller cannot drop. What is
// structural in both is the PROVENANCE, not the input shape.
//
// Parameter names are camelCase (the MCP wire boundary); the persisted tree
// stays snake_case.

/** One competing single-valued/vital fact type surfaced for conflict-resolution
 *  (materialize_facts reports; it never writes `conflicts` entries — §4.4). */
export interface ConflictSurfaced {
  personId: string;
  factType: string;
  /** Human-readable descriptors of the coexisting competing facts of this type
   *  (value, or date/place — `value` is null on event facts). */
  values: string[];
}

/** The per-persona result payload — the body of a single call's success, or
 *  one element of a batch `results`. */
export interface MaterializeFactsOpResult {
  personId: string;
  /** true when the person was minted this call (create-or-enrich). */
  created: boolean;
  /** Facts newly authored on the person this call. */
  factsAdded: number;
  /** Pre-existing facts that gained a source-ref or a merged field this call. */
  factsEnriched: number;
  /** Names newly authored on the person this call. */
  namesAdded: number;
  /** Source-refs newly attached to any fact/name this call. */
  refsAttached: number;
  /** Competing single-valued/vital facts that now coexist (§4.4). */
  conflicts_surfaced: ConflictSurfaced[];
}

