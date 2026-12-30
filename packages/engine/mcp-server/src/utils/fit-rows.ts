import { TOOL_RESULT_CHAR_BUDGET } from "../constants.js";

/**
 * `answer` cut to the first of its `rows` that keep it at or under `budget`
 * characters, as the server serializes it (`JSON.stringify`, compact).
 * `cutTo(kept)` builds the answer holding the first `kept` rows, with its note.
 * At least one row is kept, so paging on always moves, and an answer that fits
 * or has one row is returned as it is.
 */
export function fitRows<T>(
  answer: T,
  rows: readonly unknown[],
  cutTo: (kept: number) => T,
  budget: number = TOOL_RESULT_CHAR_BUDGET,
): T {
  if (rows.length <= 1 || JSON.stringify(answer).length <= budget) return answer;
  // Compact JSON serializes each row on its own, so dropping a row shortens the
  // answer by that row's length and its comma: drop from the end by that count,
  // then check the whole, since what `cutTo` writes around the rows changes too.
  const lengths = rows.map((r) => JSON.stringify(r).length + 1);
  let kept = rows.length;
  let over = JSON.stringify(cutTo(kept)).length - budget;
  while (over > 0 && kept > 1) {
    while (over > 0 && kept > 1) over -= lengths[--kept]!;
    over = JSON.stringify(cutTo(kept)).length - budget;
  }
  return cutTo(kept);
}
