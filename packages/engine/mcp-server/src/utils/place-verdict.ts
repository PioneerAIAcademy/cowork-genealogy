/**
 * The standard_place a writer stores for a fact's place (lead, 2026-10-29: the
 * place bar is about 80% right, coarser and finer answers counted right;
 * 2026-10-26: "have the engine take FamilySearch's standardization from the
 * record a tree fact cites").
 *
 * A supplied standard_place is kept when the fact has a place that is not a
 * non-place phrase and the value fits that place's text (`fitsText`; lead,
 * 2026-10-29: the place must fit the fact's own text, "yes, definitely"): it
 * is a FamilySearch standard place the text names, in no other state,
 * province or country than the text names. It is kept in FamilySearch's
 * spelling. A failed lookup keeps it as written. Otherwise the engine's own
 * answer replaces it, or none is kept, and a warning says which and why.
 *
 * The engine's own answer for a place text, which also fills a fact with none:
 * 1. FamilySearch's own standardization of the same text on the records the
 *    fact cites (`RecordStandards`, the old research writer's Lever B copy). Two
 *    different values are doubt, and doubt is no standard_place;
 * 2. otherwise the writer's own lookup, whatever the text names, unless the
 *    text is prose (`isProse`) and does not confirm it (`unconfirmedByText`).
 * A non-place phrase ("Same House") has none, and an answer naming a different
 * country than the text is dropped. A lookup that replaces a supplied value
 * must fit the text as the value had to.
 */
import {
  canonicalCountry,
  countryConsistency,
  isNonPlacePhrase,
  placeSegments,
  standardPlaceNamedInText,
} from "./place-resolver.js";
import { oneWordListPlace } from "./one-word-places.js";
import { isFsBudgetExhausted } from "./fs-budget.js";

/** A place text as the rule compares it: case, accents and spacing aside. */
export function placeTextKey(place: string): string {
  return place.trim().toLowerCase().replace(/\s+/g, " ").normalize("NFD").replace(/\p{Diacritic}/gu, "");
}

/**
 * A place text written as prose, not as a name: its first comma part, the
 * place's own name, has lowercase letters and no capital ("with his
 * daughter", "at the home of her daughter, Mrs. John Smith", "her residence,
 * Centre Street, Ashland"). A text in a script with no capitals, or of digits
 * alone, is not.
 */
export function isProse(place: string): boolean {
  const name = placeSegments(place)[0] ?? "";
  return /\p{Ll}/u.test(name) && !/\p{Lu}/u.test(name);
}

/**
 * Why the place text does not confirm `standardPlace`, or null when it does:
 * The old research writer's check on a place taken from a fact's value, the one a
 * lookup standing in for a refused value must pass to store that value
 * silently, and the one a lookup filling a prose text
 * (`isProse`) must pass, which keeps a phrase that names no place ("at
 * the home of her daughter") from taking one. Only a pair the country check
 * cannot judge is in question. When the text's last comma part names a
 * country the check knows, the standard place names none it knows. Otherwise
 * its own name, its first segment, must be one of the text's comma parts,
 * unless the text is one word, which the resolver's one-word rule judges, or
 * the standard place is the one-word list's entry for the text: neither need
 * spell the text ("Ky" is Kentucky, "W. Va." West Virginia).
 */
export function unconfirmedByText(place: string, standardPlace: string): string | null {
  if (countryConsistency(place, standardPlace) !== "unverifiable") return null;
  const parts = placeSegments(place);
  if (canonicalCountry(parts[parts.length - 1] ?? "") !== null) return "does not name the country the text names";
  const oneWord = parts.length === 1 && !/\s/.test(parts[0]);
  if (oneWord || isListAnswer(place, standardPlace)) return null;
  return standardPlaceNamedInText(place, standardPlace)
    ? null
    : "could not be confirmed, as the text names neither a country nor that place";
}

/** `standardPlace` is the one-word list's entry for `place`, case and accents
 *  aside: "Ky" is Kentucky, "W. Va." West Virginia. */
function isListAnswer(place: string, standardPlace: string): boolean {
  const listed = oneWordListPlace(place);
  return listed !== null && placeTextKey(listed) === placeTextKey(standardPlace);
}

export type PlaceAnswer =
  | { standardPlace: string; from: "record" | "lookup" }
  | {
      standardPlace: null;
      why: "not_a_place" | "records_disagree" | "not_found" | "other_country" | "unconfirmed";
      /** The answer dropped for naming another country. */
      dropped?: string;
      reason: string;
    };

/** The engine's answer for `place`, given FamilySearch's own distinct
 *  standard_places for it on the records the fact cites (`fromRecords`) and the
 *  writer's own lookup. */
export async function placeAnswer(
  place: string,
  fromRecords: readonly string[],
  lookup: () => Promise<string | null>,
): Promise<PlaceAnswer> {
  if (isNonPlacePhrase(place)) {
    return { standardPlace: null, why: "not_a_place", reason: `'${place}' names no place` };
  }
  if (fromRecords.length > 1) {
    return {
      standardPlace: null,
      why: "records_disagree",
      reason: `FamilySearch standardized it differently on the record it cites (${fromRecords.join("; ")})`,
    };
  }
  const answer =
    fromRecords[0] ??
    (await lookup().catch((err: unknown) => {
      // A spent budget is a refusal, not "no such place". Swallowing it here
      // writes the wrong cause INTO THE TREE: the fact saves with no
      // standard_place and a warning blaming the lookup. Any other error still
      // falls back, so a plain failure stays a miss.
      if (isFsBudgetExhausted(err)) throw err;
      return null;
    }));
  if (!answer) {
    return {
      standardPlace: null,
      why: "not_found",
      reason:
        placeSegments(place).length > 1
          ? "the engine's place lookup found no place for this text, or failed"
          : "the engine leaves a one-part place unstandardized unless it can tell which place it is; " +
            'write its parent jurisdictions into the place text (e.g. "Springfield, Illinois")',
    };
  }
  if (countryConsistency(place, answer) === "contradiction") {
    return {
      standardPlace: null,
      why: "other_country",
      dropped: answer,
      reason: `'${answer}' names a different country than the text`,
    };
  }
  const unconfirmed = fromRecords.length === 0 && isProse(place) ? unconfirmedByText(place, answer) : null;
  if (unconfirmed !== null) {
    return { standardPlace: null, why: "unconfirmed", reason: `the engine's place lookup answer '${answer}' ${unconfirmed}` };
  }
  return { standardPlace: answer, from: fromRecords.length === 1 ? "record" : "lookup" };
}

