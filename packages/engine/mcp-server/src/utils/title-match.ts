/**
 * Whether a volume's title names one of the caller's words (volume_search's
 * `titleContains`). Case and accents are ignored, and ø, æ, œ, ß and the like
 * fold to plain letters. A multi-word term must appear as written. A
 * single-word term matches inside the title, or, when it has at least
 * FUZZY_MIN_LENGTH letters, matches a title word one letter off: a catalogue
 * title often spells a place as it was spelled then, one letter from today's
 * name.
 */

const FUZZY_MIN_LENGTH = 6;

const FOLD: Record<string, string> = {
  ø: "o",
  æ: "ae",
  œ: "oe",
  ß: "ss",
  đ: "d",
  ð: "d",
  ł: "l",
  þ: "th",
  ı: "i",
};

export function foldTitleText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[øæœßđðłþı]/g, (c) => FOLD[c] ?? c);
}

function words(folded: string): string[] {
  return folded.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** True when a and b differ by at most one insertion, deletion or substitution. */
function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** Each term folded, trimmed and with its inner spaces collapsed. */
export function prepareTitleTerms(terms: string[]): string[] {
  return terms.map((t) => foldTitleText(t).trim().replace(/\s+/g, " ")).filter(Boolean);
}

export function titleMatches(title: string | undefined, preparedTerms: string[]): boolean {
  if (!title) return false;
  const folded = foldTitleText(title).replace(/\s+/g, " ");
  let titleWords: string[] | undefined;
  for (const term of preparedTerms) {
    if (folded.includes(term)) return true;
    if (term.includes(" ") || term.length < FUZZY_MIN_LENGTH) continue;
    titleWords ??= words(folded);
    if (titleWords.some((w) => withinOneEdit(w, term))) return true;
  }
  return false;
}
