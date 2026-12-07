export const PROOF_TIER_RANK = new Map<string, number>([
  ["disproved", 0],
  ["not_proved", 1],
  ["possible", 2],
  ["probable", 3],
  ["proved", 4],
]);

/** How sure a link of a record to a tree person is, weakest last. */
export const PERSON_EVIDENCE_CONFIDENCE: ReadonlySet<string> = new Set(["confident", "probable", "speculative"]);
