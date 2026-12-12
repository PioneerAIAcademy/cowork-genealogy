// record-persona — the assertion → person projection, and the assertion → tree-fact
// mapping it shares with `materialize_facts`.
//
// Lifted out of `src/tools/materialize-facts.ts` by lead ruling 2026-09-11
// (issue #1731): "`materialize_facts` already performs this mapping — lift it
// into `src/utils/` and give it a second consumer in step 1's project-relative
// `same_person`." The mapping below is a VERBATIM move; `materialize-facts.ts`
// now imports it. The projection at the bottom is the new second consumer.
//
// Why a util and not a cross-tool import: `same_person` needs this, and a
// `utils/` → `tools/` import is against CLAUDE.md's no-util→tool rule.
//
// Spec: docs/specs/same-person-tool-spec.md ("The record side").

import type {
  SimplifiedFact,
} from "../types/gedcomx.js";

// ─── fact_type → tree fact type (honors the #711 structured-fact model) ───────
//
// An event's place/date are ATTRIBUTES of the one event fact, not their own fact
// types — extraction already folds birthplace/birth-date into a single `birth`
// assertion (research-append canonicalization), so here we only PascalCase the
// canonical event type and let date/place/value ride along as attributes. The
// value is null for event facts (below), which is why fact identity keys on
// `factsEquivalent` + `value`, never `(type, value)`.

/** Assertion fact_types handled as NON-facts: names, gender, and the ones this
 *  tool deliberately does not materialize (relationship edges are the old tree editor
 *  add_relationship's job, §4.5; `age` is indirect evidence feeding a birth-year
 *  inference, not a standalone tree fact; `marriage` is a Couple-relationship
 *  event — per tree-edit.ts's own convention, "a Marriage/Divorce fact lives
 *  on the Couple, never duplicated onto each spouse" — so it can never be a
 *  correct PERSON-level write, structurally, not just usually. A caller
 *  wanting the marriage's date/place on the tree writes it via the old tree editor
 *  `add_relationship`'s Couple `facts`, sourced with the same assertion via
 *  `sourceAssertionId`). Guards the exact mistake ut_person_evidence_022
 *  regression-tests: a `marriage` assertion on an already-existing spouse's
 *  persona getting materialized straight onto that person, leaving the
 *  relationship itself factless.
 *
 *  Skipped here means "not a fact for THIS persona" — it never meant the other
 *  party the assertion names has nowhere to go. That party is minted by the
 *  named-party arm below (§4.6), which writes her a sourced NAME — plus that
 *  persona's own facts where the record gives her a persona it never names AND
 *  the assertion's `related_person_role` corroborates the role — so the Couple
 *  event stays on the edge where it belongs. */
export const NAME_TYPES: ReadonlySet<string> = new Set(["name"]);
export const GENDER_TYPES: ReadonlySet<string> = new Set(["gender", "sex"]);
export const SKIP_TYPES: ReadonlySet<string> = new Set([
  "relationship",
  "age",
  "marriage",
  // `parentage`/`parentchild` join for the reason the comment above gives for
  // `marriage`: they establish a link between TWO parties, so they can never be
  // a correct person-level write, and the shared
  // RELATIONSHIP_ESTABLISHING_TYPES now says so on the sourcing side. Leaving
  // them out made the tool treat one fact_type two ways — a two-party link when
  // sourcing an edge, a person-level fact when materializing a persona. No tree
  // in the corpus carries a Parentage-like person fact, so nothing depended on
  // the old behaviour.
  "parentage",
  "parentchild",
]);

/** Couple-relationship event types, broken out so tree-forget.ts can import
 *  the set and sweep all of them without maintaining a parallel list. */
export const COUPLE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "Marriage", "Divorce", "Annulment", "Engagement", "MarriageBanns", "Separation",
]);

/** Fold a `fact_type` to its comparison key: lowercased, non-alphanumerics
 *  stripped. `fact_type` is an OPEN enum with no pattern, so one event reaches
 *  us spelled several ways — `marriage_bann`, `marriage banns` and
 *  `MarriageBanns` are the same event — and matching the raw string catches
 *  only whichever spelling someone happened to write down. Lifted out of
 *  `research-append.ts`, whose five call sites all folded `fact_type` with this
 *  exact rule; it lives here because this file owns the fact-type vocabulary
 *  and a util may not import from a tool. */
export function factTypeKey(raw: unknown): string {
  return String(raw ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Couple events as folded keys. A couple event belongs on the Couple
 *  relationship's `facts[]`, never on a person, so none of these may
 *  materialize onto a persona.
 *
 *  Only `marriage` was skipped before, and matching was on the raw lowercased
 *  string, so every other spelling wrote a person-level fact. Three live e2e
 *  runs did exactly that, each with a different separator shape:
 *  `marriage_intention` (esther-leroux-marriage), `marriage_bann`
 *  (sebastiano-mingazzini-son) and `marriage_date` (ferber-marriage). No
 *  fixture carries any of them, which is why nothing caught it. */
export const COUPLE_EVENT_FACT_KEYS: ReadonlySet<string> = new Set([
  ...[...COUPLE_EVENT_TYPES].map(factTypeKey),
  "marriagebann", "banns", "bann",
  "marriageintention", "marriageintent",
  "marriagelicense", "marriagelicence",
  "marriagedate",
]);

/** Whether this `fact_type` names a couple event, in any spelling. */
export function isCoupleEventFactType(raw: unknown): boolean {
  return COUPLE_EVENT_FACT_KEYS.has(factTypeKey(raw));
}

/** Tree fact types whose `value` is null (events + place/duration attributes) —
 *  the qualifier `value` field is meaningful only for value-bearing types
 *  (Occupation, Race, Religion, Nationality, …). Exported so
 *  tests/packaging/tree-forget-sweep-drift.test.ts (#1549) can cross-reference
 *  its couple-event members against tree-forget.ts's swept set without
 *  re-declaring this list. */
export const EVENT_TREE_TYPES: ReadonlySet<string> = new Set([
  "Birth", "Death", "Christening", "Burial", "Baptism", "Cremation",
  ...COUPLE_EVENT_TYPES,
  "Residence", "Census", "MunicipalCensus", "Immigration", "Emigration",
  "Naturalization", "Will", "Probate", "Adoption",
]);

/** PascalCase a canonical snake_case fact_type into its tree type spelling:
 *  `birth` → `Birth`, `cause_of_death` → `CauseOfDeath`. Guarantees the
 *  uppercase-initial the tree schema requires. */
export function toTreeFactType(factType: string): string {
  return factType
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("");
}

/** The value when it is a string with non-space content, else undefined.
 *  Returns the value UNTRIMMED — the trim decides emptiness, it does not
 *  normalize the result. Exported because the old research writer's rewrite has to
 *  compare a fact and an assertion the same way this reads them; a second copy
 *  there was a verbatim duplicate. */
export function factText(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/** Normalize a record/persona gender value to the tree enum, else undefined. */
export function normGender(v: unknown): "Male" | "Female" | "Unknown" | undefined {
  const g = String(v ?? "").trim().toLowerCase();
  if (g === "male" || g === "m") return "Male";
  if (g === "female" || g === "f") return "Female";
  if (g === "unknown" || g === "u") return "Unknown";
  return undefined;
}

// ─── build the tree-fact / tree-name candidate from an assertion ──────────────

export interface FactCandidate {
  type: string;
  date?: string;
  place?: string;
  standard_place?: string;
  value?: string;
}

export function factCandidate(assertion: any): FactCandidate {
  const type = toTreeFactType(String(assertion.fact_type));
  const cand: FactCandidate = { type };
  // Driven by `assertionFactAttr` rather than repeating its rules, so minting a
  // fact and later rewriting one cannot disagree about which assertion field
  // becomes which fact field. A second copy here is how the two would drift:
  // the rewrite's whole purpose is to keep a fact matching what minted it.
  for (const attr of ASSERTION_FACT_ATTRS) {
    const action = assertionFactAttr(assertion, attr, type);
    if (action !== null && "set" in action) cand[attr] = action.set;
    // `clear` and `malformed` both mean "nothing to mint here", which is what
    // the pre-shared `str()` call did for both. Minting is unchanged.
  }
  return cand;
}

/**
 * The tree-fact attributes an assertion supplies — the mirrored set a later
 * assertion correction rewrites on the fact it minted (#2472).
 *
 * Deliberately NOT `standard_date`: an assertion has no such field (the
 * research schema stops at `date`), so there is nothing to mirror. And not
 * `fact_type`: retyping an assertion is a re-classification, not an attribute
 * correction, and rewriting a fact's `type` under it would silently change what
 * the fact claims.
 *
 * Two near-neighbours, deliberately separate. `FACT_STRING_FIELDS`
 * (`tools/tree-edit.ts`) is the five fields a tree fact types as strings,
 * and the tree schema adds `assertion_id`. This set is the four an ASSERTION can
 * supply, a different question with a different answer, so it is derived from
 * neither. The differences, if they ever need to agree, are `standard_date`
 * (no assertion has one) and `assertion_id` (not an assertion field at all).
 */
export const ASSERTION_FACT_ATTRS = ["date", "place", "standard_place", "value"] as const;
export type AssertionFactAttr = (typeof ASSERTION_FACT_ATTRS)[number];

/**
 * What a rewrite should do to one tree-fact attribute, given the assertion the
 * fact was minted from and the fact's own tree type.
 *
 * The single source of that mapping: `factCandidate` below is driven by this
 * function rather than repeating it, so minting a fact and later rewriting one
 * cannot disagree about which assertion field becomes which fact field. `tree-forget.ts` already imports from this module and
 * `research-append.ts` already imports `treeDiff` from a sibling tool, so the
 * cross-tool import is the established shape here rather than a new util.
 *
 *   - `null`  — materialize would never have written this attribute, so leave
 *     whatever is there alone. Exactly one case: `value` on an event type,
 *     which `factCandidate` excludes (#711). An assertion's `value` is a prose
 *     sentence ("Immigrated to Canada, 1924; destination Odessa…"), and writing
 *     that into an Immigration fact's `value` is a fresh defect, not a fix.
 *   - `{ clear: true }` — the assertion asserts nothing here (null, absent or
 *     blank). Delete the key rather than writing `null`: the tree schema types
 *     these `string`, with no null branch, so assigning one makes the fact
 *     invalid.
 *   - `{ malformed: true }` — the assertion holds a NON-STRING here. Distinct
 *     from `clear` on purpose: "withdrawn" and "malformed" are different claims,
 *     and conflating them deletes tree data on a typo. Nothing type-checks an
 *     assertion's `value`, so a `value: 1924` reaches here and must not be read as "the researcher
 *     withdrew this". The caller leaves the fact alone and says so.
 *   - `{ set }` — the assertion's value, to write.
 */
export function assertionFactAttr(
  assertion: any,
  attr: AssertionFactAttr,
  treeFactType: string | undefined,
): { set: string } | { clear: true } | { malformed: true } | null {
  if (attr === "value" && EVENT_TREE_TYPES.has(String(treeFactType ?? ""))) return null;
  const raw = assertion?.[attr];
  if (raw === null || raw === undefined) return { clear: true };
  if (typeof raw !== "string") return { malformed: true };
  // A blank or whitespace-only string reads as "withdrawn" exactly as `null`
  // does — but it is also the likelier typo, so the caller WARNS on every clear
  // rather than trying to tell the two apart here. Deleting tree data is a
  // destructive edit whatever prompted it, and none of them should be silent.
  return raw.trim() === "" ? { clear: true } : { set: raw };
}

/** A SimplifiedFact view of a candidate for factsEquivalent(). */
export function candAsFact(cand: FactCandidate): SimplifiedFact {
  const f: SimplifiedFact = { type: cand.type };
  if (cand.date !== undefined) f.date = cand.date;
  if (cand.place !== undefined) f.place = cand.place;
  if (cand.standard_place !== undefined) f.standard_place = cand.standard_place;
  if (cand.value !== undefined) f.value = cand.value;
  return f;
}

/** Surname particles kept with the surname they precede (`St. Clair`, `Van Buren`),
 *  matched case-insensitively with any trailing period dropped. Each is a surname
 *  part more often than a first name in book-to-tree's books (#4378, 2026-11-13). */
const SURNAME_PARTICLES = new Set([
  "st", "ste", "saint", "mc", "mac", "van", "von", "de", "du", "le", "la", "fitz", "ten", "ter",
  "di", "op", "des", "del", "vander", "vande", "vanden", "ap", "ver", "zum", "dem", "san", "santa", "verch",
]);

/** A one-letter token, with or without its period: an initial ("F.", "L"). */
export function isInitialToken(token: string): boolean {
  return /^\p{Script=Latin}\.?$/u.test(token.normalize("NFC"));
}

const isParticle = (token: string) => SURNAME_PARTICLES.has(token.replace(/\.$/, "").toLowerCase());

/** Given/surname from a name assertion — its structured_value when present, else
 *  parsed from `value`: the surname is the last token plus every particle token
 *  directly before it, always leaving one given token. A last token that is an
 *  initial, and follows no particle, is not a surname: "Benjamin F." is all
 *  given, with a blank surname; "Maria de la O" keeps "de la O". Both parts are always returned
 *  (empty string, not undefined) so the minted name satisfies the tree schema's
 *  present-and-string given/surname requirement. `type` is the structured
 *  value's own word (`birth`, `married`…), absent when it states none. */
export function nameParts(assertion: any): { given: string; surname: string; type?: string } {
  const sv = assertion.structured_value;
  if (sv && typeof sv === "object" && !Array.isArray(sv)) {
    const given = typeof sv.given === "string" ? sv.given : "";
    const surname = typeof sv.surname === "string" ? sv.surname : "";
    if (given || surname) return { given, surname, ...(typeof sv.type === "string" ? { type: sv.type } : {}) };
  }
  const tokens = String(assertion.value ?? "").trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { given: "", surname: "" };
  const last = tokens.length - 1;
  if (last === 0 || (isInitialToken(tokens[last]) && !isParticle(tokens[last - 1]))) return { given: tokens.join(" "), surname: "" };
  let start = last;
  while (start > 1 && isParticle(tokens[start - 1])) start--;
  return { given: tokens.slice(0, start).join(" "), surname: tokens.slice(start).join(" ") };
}

// ─── the record-side persona projection (issue #1731 step 1) ─────────────────
//
// Group a record's assertions by `record_role` and project each group into one
// record person, so a record with no fetchable GedcomX — an image-transcribed
// register page, a PDF, an external site, a search whose sidecar was not
// retained — is still scorable by `same_person`. Lead ruling 2026-09-11: the
// record side is DERIVED ON DEMAND, never stored and never built by the agent
// (a mis-shaped `persons[]` yields a bad score rather than an error).
//
// This is the FALLBACK route. `same_person` prefers the record's real GedcomX
// via `record_read` (sidecar or live), because a real persona carries parties
// the assertions never mention — the second party of a marriage assertion, most
// of all. See the tool spec for the route order and why it is that way.

