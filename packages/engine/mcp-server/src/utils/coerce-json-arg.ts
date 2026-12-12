// Recover a nested object/array tool argument that the model serialized as a
// JSON *string* instead of inline JSON.
//
// LLMs occasionally emit a structured tool argument as an opaque JSON string,
// most often when the argument is large or deeply nested — a record's full
// an `ops` batch to the old research writer or tree editor can be ~25 KB, which is exactly
// the size that pushes the model toward stringifying. The MCP input schema
// declares these fields as `array`/`object`, so a string value is
// unambiguously a mis-serialization of the intended structure, not a legal
// input. Left unhandled it fails the tool's `Array.isArray` / shape checks
// ("`ops` must be a non-empty array"), and the model — seeing the rejection —
// falls back to one entry per call, exploding a single batched write into
// dozens of sequential turns (the root cause of the record-extraction eval
// wall-clock timeouts).
//
// This helper is deliberately conservative: it only touches strings, and only
// substitutes the parsed value when the string parses as JSON. A non-string
// passes through untouched, and an unparseable string is returned as-is so the
// tool's normal validation still emits the correct, specific error.
export function coerceJsonArg(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

// The reason `coerceJsonArg` swallowed, for the one caller that wants to give
// it back. A batch with a stray comma otherwise surfaces as "`ops` must be a
// non-empty array" and the model has nothing to fix. A sibling rather than a
// new return type on `coerceJsonArg`, which seven tools share.
//
// `undefined` unless `value` is a string that `JSON.parse` rejects. `offset` is
// V8's own position when its message ends with one, the length of the string
// for "Unexpected end of JSON input", and null otherwise: V8 gives no position
// in its "Unexpected token 'x', ..." message, but that message quotes the text
// around the token, so a "position N" inside the quoted text is not a position.

