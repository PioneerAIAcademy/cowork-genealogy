/** On a search answer whose page was cut to fit `TOOL_RESULT_CHAR_BUDGET`: how
 *  many rows were kept and the offset for the rest. */
export interface ResultsCutNote {
  /** Rows the answer keeps, the first ones of the page. */
  shown: number;
  /** Rows the page had before the cut. */
  of: number;
  /** The `offset` that asks for the first row left out. Absent only when that
   *  offset is deeper than the tool accepts (`person_search`). */
  nextOffset?: number;
  note: string;
}
