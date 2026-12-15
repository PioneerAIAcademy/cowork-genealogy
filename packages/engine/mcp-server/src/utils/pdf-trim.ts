/**
 * Takes out of a PDF page's resources the images and forms it never draws. Some
 * producers give every page one dictionary naming the whole file's images, and
 * pdf-lib copies all a page's dictionary names.
 * Spec: docs/specs/image-read-spec.md, "A PDF Memory".
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFStream, decodePDFRawStream } from "pdf-lib";

const N = (n: string): PDFName => PDFName.of(n);

/** A name as written, its `#xx` escapes read in either case: pdf-lib reads only the upper-case ones. */
const plain = (n: string): string => n.replace(/#([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/** A stream's text, or undefined when pdf-lib cannot decode it. */
function contentText(stream: unknown): string | undefined {
  if (!(stream instanceof PDFRawStream)) return undefined;
  // pdf-lib does not undo a predictor, and gives the wrong bytes without saying so.
  const parms = stream.dict.lookup(N("DecodeParms"));
  for (const p of parms instanceof PDFArray ? parms.asArray().map((x) => stream.dict.context.lookup(x)) : [parms]) {
    const predictor = p instanceof PDFDict ? p.lookup(N("Predictor")) : undefined;
    if (predictor instanceof PDFNumber && predictor.asNumber() > 1) return undefined;
  }
  try {
    return Buffer.from(decodePDFRawStream(stream).decode()).toString("latin1");
  } catch {
    return undefined;
  }
}

/** The values of the dictionary `key` of `resources`, looked up. */
function entries(resources: PDFDict, key: string): unknown[] {
  const dict = resources.lookup(N(key));
  return dict instanceof PDFDict ? dict.keys().map((k) => dict.lookup(k)) : [];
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

/** What one dictionary's content draws from it: filled in by `follow` and `name`, then read by `trimmed`. */
class Uses {
  /** Names that content with no Resources of its own draws, which a viewer may look up in the page's. */
  readonly loose = new Set<string>();
  /** What this content draws that has Resources of its own. */
  readonly owned: Drawing[] = [];
  /** Some content could not be read, so what it draws is not known. */
  unknown = false;
  private readonly drawn = new Set<string>();
  private readonly seen = new Set<unknown>();
  private readonly forms = new Map<string, PDFStream>();

  constructor(
    private readonly resources: PDFDict,
    streams: unknown[],
    others: Drawing[] = [],
  ) {
    const xobjects = resources.lookup(N("XObject"));
    if (xobjects instanceof PDFDict) {
      for (const key of xobjects.keys()) {
        const x = xobjects.lookup(key);
        if (x instanceof PDFStream && x.dict.lookup(N("Subtype")) !== N("Image")) this.forms.set(plain(key.asString()), x);
      }
    }
    this.read(streams, false);
    for (const d of [...others, ...drawingsIn(resources)]) this.follow(d);
  }

  /** Counts `names` as drawn, with all that the forms they name draw. */
  name(names: Iterable<string>): void {
    for (const n of names) {
      if (this.drawn.has(n)) continue;
      this.drawn.add(n);
      const form = this.forms.get(n);
      if (form) this.follow({ owner: form.dict, streams: [form] });
    }
  }

  /** `resources` without the XObjects never drawn; undefined when it names no others or that is not known. */
  trimmed(): PDFDict | undefined {
    const xobjects = this.resources.lookup(N("XObject"));
    if (this.unknown || !(xobjects instanceof PDFDict)) return undefined;
    const kept = this.resources.context.obj({});
    for (const [key, value] of xobjects.entries()) if (this.drawn.has(plain(key.asString()))) kept.set(key, value);
    if (kept.keys().length === xobjects.keys().length) return undefined;
    const own = this.resources.clone(this.resources.context);
    own.set(N("XObject"), kept);
    return own;
  }

  private follow({ owner, streams }: Drawing): void {
    if (owner.lookup(N("Resources")) instanceof PDFDict) this.owned.push({ owner, streams });
    else this.read(streams, true);
  }

  private read(streams: unknown[], loose: boolean): void {
    for (const stream of streams) {
      if (this.seen.has(stream)) continue;
      this.seen.add(stream);
      const text = contentText(stream);
      if (text === undefined) {
        this.unknown = true;
        continue;
      }
      const names = new Set(Array.from(text.matchAll(/\/[^\0\t\n\f\r ()<>[\]{}/%]+/g), ([token]) => plain(token)));
      if (loose) for (const n of names) this.loose.add(n);
      this.name(names);
    }
  }
}

/**
 * Returns a function that trims one page of `doc`, by 0-based index, once. A name
 * counts as drawn wherever it appears in the page's content, or in that of a form,
 * pattern, soft mask, glyph or annotation it draws, at any depth, which has no
 * Resources of its own. One with its own has those trimmed the same way. A page that
 * draws content which cannot be read keeps all it names.
 */
export function pageTrimmer(doc: PDFDocument): (index: number) => void {
  const trimmed = new Map<PDFDict, Uses>();
  const trimOwner = ({ owner, streams }: Drawing): Uses => {
    let uses = trimmed.get(owner);
    if (!uses) {
      uses = new Uses(owner.lookup(N("Resources"), PDFDict), streams);
      trimmed.set(owner, uses);
      const own = uses.trimmed();
      if (own) owner.set(N("Resources"), own);
    }
    return uses;
  };
  const pages = new Set<number>();
  return (index) => {
    if (pages.has(index)) return;
    pages.add(index);
    const page = doc.getPage(index).node;
    const resources = doc.context.lookup(page.getInheritableAttribute(N("Resources")));
    if (!(resources instanceof PDFDict)) return;
    const contents = page.lookup(N("Contents"));
    const streams = contents instanceof PDFArray ? contents.asArray().map((c) => doc.context.lookup(c)) : [contents];
    const uses = new Uses(resources, streams.filter((s) => s !== undefined), appearances(page));
    // Grows as it is read: a name found deeper can draw another of the page's forms.
    const seen = new Set<PDFDict>();
    const queue = uses.owned;
    for (let i = 0; i < queue.length; i++) {
      if (seen.has(queue[i].owner)) continue;
      seen.add(queue[i].owner);
      const inner = trimOwner(queue[i]);
      if (inner.unknown) uses.unknown = true;
      uses.name(inner.loose);
      queue.push(...inner.owned);
    }
    const own = uses.trimmed();
    if (own) page.set(N("Resources"), own);
  };
}
