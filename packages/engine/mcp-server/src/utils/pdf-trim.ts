/**
 * Takes out of a PDF page's resources the images and forms it never draws. Some
 * producers give every page one dictionary naming the whole file's images, and
 * pdf-lib copies all a page's dictionary names.
 * Spec: docs/specs/image-read-spec.md, "A PDF Memory".
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFStream } from "pdf-lib";
import { decodedBytes } from "./pdf-decode.js";

const N = (n: string): PDFName => PDFName.of(n);

/** Most names one PDF's pages may have read and looked up; past it, the rest keep all they name. */
export const NAME_BUDGET = 5_000_000;

/**
 * A name with its `#xx` escapes read, twice: pdf-lib reads only the upper-case ones
 * and escapes the `#` of any other, so a key can hold one inside another.
 */
function plain(n: string): string {
  const read = (s: string): string => s.replace(/#([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return read(read(n));
}

/** Every name in a content stream's text; undefined when it cannot be decoded. */
function namesIn(stream: unknown): Set<string> | undefined {
  if (!(stream instanceof PDFRawStream)) return undefined;
  // A predictor is not undone, and the bytes would be wrong without saying so.
  const parms = stream.dict.lookup(N("DecodeParms"));
  for (const p of parms instanceof PDFArray ? parms.asArray().map((x) => stream.dict.context.lookup(x)) : [parms]) {
    const predictor = p instanceof PDFDict ? p.lookup(N("Predictor")) : undefined;
    if (predictor instanceof PDFNumber && predictor.asNumber() > 1) return undefined;
  }
  let text: string;
  try {
    const bytes = decodedBytes(stream);
    text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  } catch {
    return undefined;
  }
  const written = new Set<string>();
  for (const [token] of text.matchAll(/\/[^\0\t\n\f\r ()<>[\]{}/%]+/g)) written.add(token);
  return new Set([...written].map(plain));
}

/** The values of the dictionary `key` of `dict`, looked up. */
function entries(dict: PDFDict, key: string): unknown[] {
  const inner = dict.lookup(N(key));
  return inner instanceof PDFDict ? inner.keys().map((k) => inner.lookup(k)) : [];
}

/** Content that draws, and the dictionary whose Resources it draws from. */
interface Drawing {
  owner: PDFDict;
  streams: unknown[];
}

/** The patterns, soft-mask groups and drawn-glyph fonts `resources` names. */
function drawingsIn(resources: PDFDict): Drawing[] {
  const found: Drawing[] = [];
  for (const p of entries(resources, "Pattern")) if (p instanceof PDFStream) found.push({ owner: p.dict, streams: [p] });
  for (const g of entries(resources, "ExtGState")) {
    const mask = g instanceof PDFDict ? g.lookup(N("SMask")) : undefined;
    const group = mask instanceof PDFDict ? mask.lookup(N("G")) : undefined;
    if (group instanceof PDFStream) found.push({ owner: group.dict, streams: [group] });
  }
  for (const f of entries(resources, "Font")) {
    if (f instanceof PDFDict && f.lookup(N("Subtype")) === N("Type3")) found.push({ owner: f, streams: entries(f, "CharProcs") });
  }
  return found;
}

/** The appearances of a page's annotations, each a form or a dictionary of forms by state. */
function appearances(page: PDFDict): Drawing[] {
  const annots = page.lookup(N("Annots"));
  if (!(annots instanceof PDFArray)) return [];
  const found: Drawing[] = [];
  for (let i = 0; i < annots.size(); i++) {
    const annot = annots.lookup(i);
    if (!(annot instanceof PDFDict)) continue;
    for (const a of entries(annot, "AP")) {
      for (const form of a instanceof PDFDict ? a.keys().map((k) => a.lookup(k)) : [a]) {
        if (form instanceof PDFStream) found.push({ owner: form.dict, streams: [form] });
      }
    }
  }
  return found;
}

/** One Resources dictionary a page draws from: the page's own, or that of something drawn on it. */
interface Level {
  owner: PDFDict;
  resources: PDFDict;
  /** What its XObject dictionary names. */
  xobjects: Map<string, unknown>;
  drawn: Set<string>;
}

/**
 * Returns a function that trims one page of `doc`, by 0-based index, once. A name
 * counts as drawn wherever it appears in the page's content, or in that of a form,
 * pattern, soft mask, glyph or annotation drawn on it, at any depth. Each Resources
 * dictionary met is trimmed by what is drawn from it. A name found where no Resources
 * defines it counts as drawn from every one of the page's, as a viewer looks for it in
 * the ones around. A page that draws content which cannot be read keeps all it names,
 * and so does one met once `NAME_BUDGET` is spent.
 */
export function pageTrimmer(doc: PDFDocument): (index: number) => void {
  const read = new Map<unknown, Set<string> | undefined>();
  let looked = 0;
  const names = (stream: unknown): Set<string> | undefined => {
    if (!read.has(stream)) read.set(stream, namesIn(stream));
    return read.get(stream);
  };

  /** The levels of one page, with what is drawn from each; undefined when some content cannot be read. */
  function levelsOf(page: PDFDict, resources: PDFDict, content: unknown[]): Level[] | undefined {
    if (looked > NAME_BUDGET) return undefined;
    const levels = new Map<PDFDict, Level>();
    /** The levels whose XObject dictionary names each name. */
    const naming = new Map<string, Level[]>();
    const unplaced = new Set<string>();
    const queue: Array<{ from: Level; drawing: Drawing }> = [];
    const open = (owner: PDFDict, res: PDFDict): Level => {
      const dict = res.lookup(N("XObject"));
      const xobjects = new Map(dict instanceof PDFDict ? dict.keys().map((k) => [plain(k.asString()), dict.lookup(k)]) : []);
      const level = { owner, resources: res, xobjects, drawn: new Set<string>() };
      levels.set(owner, level);
      const drawings = drawingsIn(res);
      for (const drawing of drawings) queue.push({ from: level, drawing });
      for (const n of xobjects.keys()) {
        const others = naming.get(n);
        if (others) others.push(level);
        else naming.set(n, [level]);
        if (unplaced.has(n)) draw(level, n);
      }
      looked += xobjects.size + drawings.length + 1;
      return level;
    };
    const draw = (level: Level, n: string): void => {
      if (level.drawn.has(n) || !level.xobjects.has(n)) return;
      level.drawn.add(n);
      const x = level.xobjects.get(n);
      if (x instanceof PDFStream && x.dict.lookup(N("Subtype")) !== N("Image")) queue.push({ from: level, drawing: { owner: x.dict, streams: [x] } });
    };
    const readInto = (level: Level, streams: unknown[], own: boolean): boolean => {
      for (const stream of streams) {
        const found = names(stream);
        looked += (found?.size ?? 0) + 1;
        if (!found) return false;
        for (const n of found) {
          draw(level, n);
          if ((own && level.xobjects.has(n)) || unplaced.has(n)) continue;
          unplaced.add(n);
          for (const other of naming.get(n) ?? []) draw(other, n);
        }
      }
      return true;
    };

    const top = open(page, resources);
    if (!readInto(top, content, true)) return undefined;
    for (const drawing of appearances(page)) queue.push({ from: top, drawing });
    for (let i = 0; i < queue.length; i++) {
      if (looked > NAME_BUDGET) return undefined;
      const { from, drawing } = queue[i];
      if (levels.has(drawing.owner)) continue;
      const res = drawing.owner.lookup(N("Resources"));
      const own = res instanceof PDFDict;
      if (!readInto(own ? open(drawing.owner, res) : from, drawing.streams, own)) return undefined;
    }
    return [...levels.values()];
  }

  const pages = new Set<number>();
  return (index) => {
    if (pages.has(index)) return;
    pages.add(index);
    const page = doc.getPage(index).node;
    const resources = doc.context.lookup(page.getInheritableAttribute(N("Resources")));
    if (!(resources instanceof PDFDict)) return;
    const contents = page.lookup(N("Contents"));
    const streams = contents instanceof PDFArray ? contents.asArray().map((c) => doc.context.lookup(c)) : [contents];
    for (const level of levelsOf(page, resources, streams.filter((s) => s !== undefined)) ?? []) {
      const xobjects = level.resources.lookup(N("XObject"));
      if (!(xobjects instanceof PDFDict) || level.drawn.size === level.xobjects.size) continue;
      const kept = doc.context.obj({});
      for (const [key, value] of xobjects.entries()) if (level.drawn.has(plain(key.asString()))) kept.set(key, value);
      // A copy: other pages and forms may share this dictionary.
      const own = level.resources.clone(doc.context);
      own.set(N("XObject"), kept);
      level.owner.set(N("Resources"), own);
    }
  };
}
