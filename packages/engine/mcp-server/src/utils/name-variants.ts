import { bundledDataPath, readBundledText } from "./bundled-data.js";
import { normalizeString } from "./string-similarity.js";

export const GIVEN_NAME_VARIANTS_PATH = bundledDataPath("given-name-variants.json");

/** The table behind get_name_variants (issue #2325). */
export const NAME_VARIANTS_GIVEN_PATH = bundledDataPath("name-variants-given.json");

interface VariantEntry {
  form: string;
  attested?: boolean;
  source?: string;
}

interface FormalEntry {
  period?: string;
  region?: string;
  source?: string;
  variants: VariantEntry[];
}

interface VariantTable {
  _meta: Record<string, unknown>;
  [lang: string]: Record<string, FormalEntry> | Record<string, unknown>;
}

interface NameFamily {
  formal: string;
  allForms: string[];
}

interface LoadedTable {
  // Bidirectional lookup: normalized name → NameFamily (formal name + all forms).
  map: Map<string, NameFamily>;
  // Why the table could not be used, or null. Only `strict` lookups see it.
  error: string | null;
}

// One lazily built table per path, module-level cached.
const tables = new Map<string, LoadedTable>();

function buildTable(tablePath: string): LoadedTable {
  const map = new Map<string, NameFamily>();

  let raw: string;
  try {
    raw = readBundledText(tablePath);
  } catch {
    return { map, error: `name-variant table is missing or unreadable: ${tablePath}` };
  }

  let table: VariantTable;
  try {
    table = JSON.parse(raw);
  } catch {
    return { map, error: `name-variant table has invalid JSON syntax: ${tablePath}` };
  }

  const en = table.en as Record<string, FormalEntry> | undefined;
  if (!en || typeof en !== "object" || Array.isArray(en)) {
    return { map, error: `name-variant table has no "en" object: ${tablePath}` };
  }

  // Collect families, merging entries that share variant forms (e.g.
  // Catherine/Katherine both list Kate → they form one merged family).
  // Build in two passes:
  //   1. Collect raw families from table entries.
  //   2. Merge families that share any form, then register every form.

  const rawFamilies: { formal: string; forms: Set<string> }[] = [];
  for (const [formal, entry] of Object.entries(en)) {
    if (!Array.isArray(entry?.variants)) {
      return { map, error: `name-variant table entry "${formal}" has no variants array: ${tablePath}` };
    }
    const forms = new Set<string>();
    forms.add(formal);
    for (const v of entry.variants) {
      forms.add(v.form);
    }
    rawFamilies.push({ formal, forms });
  }

  // Merge families that share any form (e.g. Catherine and Katherine).
  // Simple union-find: iterate and merge until stable.
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < rawFamilies.length; i++) {
      for (let j = i + 1; j < rawFamilies.length; j++) {
        let overlap = false;
        for (const f of rawFamilies[j].forms) {
          if (rawFamilies[i].forms.has(f)) {
            overlap = true;
            break;
          }
        }
        if (overlap) {
          for (const f of rawFamilies[j].forms) {
            rawFamilies[i].forms.add(f);
          }
          // Keep the first formal name as the family's formal name
          rawFamilies.splice(j, 1);
          merged = true;
          break;
        }
      }
      if (merged) break;
    }
  }

  // Register every form in every merged family.
  for (const family of rawFamilies) {
    const allForms = [...family.forms];
    const entry: NameFamily = { formal: family.formal, allForms };
    for (const form of allForms) {
      map.set(normalizeString(form), entry);
    }
  }

  return { map, error: null };
}

// Cached only once fully built, so a failed build never leaves a partial map.
function ensureLoaded(tablePath: string): LoadedTable {
  let loaded = tables.get(tablePath);
  if (!loaded) {
    loaded = buildTable(tablePath);
    tables.set(tablePath, loaded);
  }
  return loaded;
}

/** Test-only reset — the cache is module-level and persists across `it()` blocks. */
export function __clearVariantCacheForTests(): void {
  tables.clear();
  nicknameTables.clear();
}

/**
 * Bidirectional lookup: given any name (formal or variant), returns the
 * family of equivalent names, or null if not in the table. Case- and
 * diacritic-insensitive. A table that cannot be loaded degrades to null for
 * every name — unless `strict`, which throws instead.
 */
export function lookupNameFamily(
  name: string,
  tablePath: string = GIVEN_NAME_VARIANTS_PATH,
  opts: { strict?: boolean } = {}
): NameFamily | null {
  const { map, error } = ensureLoaded(tablePath);
  if (error && opts.strict) throw new Error(error);
  return map.get(normalizeString(name)) ?? null;
}

interface NicknameTable {
  _meta: Record<string, unknown>;
  groups: string[][];
}

interface LoadedNicknameTable {
  // normalized name -> every other name sharing a group with it, in the
  // table's own spelling, deduped, first-seen order. NOT transitive: two
  // names never merge just because each shares a group with some third name.
  map: Map<string, string[]>;
  error: string | null;
}

// Separate cache: this table has no "formal name" concept (fully symmetric
// groups), so it does not fit LoadedTable/NameFamily above.
const nicknameTables = new Map<string, LoadedNicknameTable>();

function buildNicknameTable(tablePath: string): LoadedNicknameTable {
  const map = new Map<string, string[]>();

  let raw: string;
  try {
    raw = readBundledText(tablePath);
  } catch {
    return { map, error: `name-variant table is missing or unreadable: ${tablePath}` };
  }

  let table: NicknameTable;
  try {
    table = JSON.parse(raw);
  } catch {
    return { map, error: `name-variant table has invalid JSON syntax: ${tablePath}` };
  }

  if (!Array.isArray(table.groups)) {
    return { map, error: `name-variant table has no "groups" array: ${tablePath}` };
  }

  for (const group of table.groups) {
    if (!Array.isArray(group) || group.some((n) => typeof n !== "string" || n.length === 0)) {
      return { map, error: `name-variant table has a malformed group: ${tablePath}` };
    }
    for (const name of group) {
      const key = normalizeString(name);
      let variants = map.get(key);
      if (!variants) {
        variants = [];
        map.set(key, variants);
      }
      for (const other of group) {
        if (normalizeString(other) === key) continue;
        if (!variants.some((v) => normalizeString(v) === normalizeString(other))) {
          variants.push(other);
        }
      }
    }
  }

  return { map, error: null };
}

function ensureNicknameTableLoaded(tablePath: string): LoadedNicknameTable {
  let loaded = nicknameTables.get(tablePath);
  if (!loaded) {
    loaded = buildNicknameTable(tablePath);
    nicknameTables.set(tablePath, loaded);
  }
  return loaded;
}

/**
 * Row-co-occurrence lookup for `get_name_variants` (issue #2325): every name
 * sharing a group with `name` in the table, unioned across every group it
 * appears in, own form excluded. NOT transitive — two names sharing no group
 * are never related, even if each relates to some third name. A table that
 * cannot be loaded degrades to `[]` for every name — unless `strict`, which
 * throws instead.
 */
export function lookupNameVariants(
  name: string,
  tablePath: string = NAME_VARIANTS_GIVEN_PATH,
  opts: { strict?: boolean } = {}
): string[] {
  const { map, error } = ensureNicknameTableLoaded(tablePath);
  if (error && opts.strict) throw new Error(error);
  return map.get(normalizeString(name)) ?? [];
}
