# Image Reader Tool Spec

## What it does

Fetches a FamilySearch page image (by `imageId` or `ark`) or a Memory (by
`memoryArtifactUrl`) and returns it for the caller's own model to read. A page
comes back shrunk to fit the model's image limits; an optional `crop` returns
one part of the page at the highest resolution those limits allow. A PDF Memory
comes back as the PDF, or, when it is too large for one answer, as the longest
run of its pages that fits. A text Memory (a story, `text/plain`) comes back as
its text. With `imageCount`, consecutive pages of a film come back in one
answer, in order. Any caller may use it: desktop, worker and connector.
Requires FamilySearch authentication.

## Input

```typescript
{
  imageId?: string           // An Image Group Number of the form NUMBER_NUMBER
  ark?: string               // A FamilySearch document-image ARK, resolver URL, or resolved distribution URL
  memoryArtifactUrl?: string // A Memory: its page URL or its file URL on sg30p0.familysearch.org
  crop?: { left: number; top: number; right: number; bottom: number } // fractions of the page, 0–1
  pages?: { first: number; last?: number } // a PDF Memory's pages, numbered from 1
  imageCount?: number        // with imageId: how many pages to read, from imageId on, 1–3
  offset?: number            // a text Memory's part: the 0-based character to start at
  imageArk?: string          // Another name for ark (not advertised); see below
}
```

Exactly one of `imageId`, `ark` and `memoryArtifactUrl` must be provided.

**No project state.** The tool takes no `projectPath` and saves nothing: there is
no `imageRef`. The behaviour it had before lives at the `old-server` tag.

**`imageArk` is read as `ark`.** It is the field `record_read` returns a page
image under, so it is the name callers carry forward. `foldImageArkInput`
(`src/utils/fs-image-fetch.ts`) folds it into `ark` before anything else reads
the input — the resolver and the viewer link both see `ark`. When both are
given and would fetch the same URL (one image in another spelling), `ark` is
used. When they are one ARK and only one side carries `i`/`cc`/`groupId` (a
bare `ark` beside `record_read`'s `ark:/61903/3:1:…?cc=2363041`), the side
carrying them is used, whichever key it came in on: on a multi-image waypoint
ARK `i=` picks the page, so the bare side could read another image. Two that
both carry those params and differ, and any other pair, are refused before any
fetch, and so is an `ark` that is not a string. An empty `imageArk` is not
folded, so the no-input error names it. It is accepted without being advertised
on the schema: `server.ts`'s unknown-argument guard lists it as an accepted
alias for this tool (`ACCEPTED_ALIASES`, `src/utils/unknown-args.ts`).

**`memoryArtifactUrl`** takes either a Memories page URL
(`https://www.familysearch.org/photos/artifacts/<id>` or `/memories/<id>`, the
form `person_read`'s memory sources give) or the artifact's file URL on
`sg30p0.familysearch.org`. A page URL is looked up first
(`resolveMemoryArtifactUrl`, `src/utils/memories.ts`) to the file it names; the
host check (`MEMORY_ARTIFACT_PATTERN`) then runs on that file URL. The file is
fetched with no bearer.

**`crop`** names the part of the page to return, each side a fraction of the
page's width or height, read off the full-page image the caller was sent:
`left < right`, `top < bottom`, all from 0 to 1. To zoom inside a crop, the
caller maps its fractions through that crop's `region`; they are always of the
whole page. A malformed crop is refused
before any fetch. See "Shrinking and cropping" below.

**`pages`** names the pages of a PDF Memory to return: `first`, a whole number
from 1, and optionally `last`, a whole number no smaller than `first`. Malformed
`pages` are refused before any fetch; `pages` on anything that turns out not to
be a PDF is refused once the file's type is known. See "A PDF Memory" below.

**`imageCount`** reads that many pages of the film in one answer, from
`imageId` on, in order. See "Pages in order" below.

**`offset`** names where a text Memory's part starts: a 0-based character
offset (UTF-16 code units), a whole number from 0, the `nextOffset` of the part
before. One that is not a whole number from 0 (a string, a fraction, a negative)
is refused before any fetch (`requireWholeNumber`, `src/utils/text-page.ts`);
`offset` on anything that turns out not to be a text Memory is refused once the
file's type is known.

### imageId format

An `imageId` is an Image Group Number of the form `NUMBER_NUMBER` — an
image group number, an underscore, and an image sequence number (e.g.
`004884748_02613`). It matches `/^\d+_\d+$/`. An `imageId` returned by
`image_search` feeds this tool directly.

The tool builds the distribution-image URL internally:

```
https://familysearch.org/das/v2/dgs:{imageId}/dist.jpg
```

The caller never constructs the URL.

### ark format

`ark` is for callers that only have a document-image reference code,
not an `imageId` — e.g. `fulltext_search`'s `id` field (a `3:1:`/
`3:2:` document-image ARK).

Accepted forms:

- A canonical document-image ARK (`ark:/61903/3:1:...` / `3:2:...`) or
  a bare type-prefixed id (`3:1:...` / `3:2:...`) — normalized via
  `src/utils/ark.ts`'s `toArk` and expanded to the full resolver URL on
  `familysearch.org` (`https://familysearch.org/ark:/61903/...`), which is
  then fetched directly.
- A full resolver URL for one of the above. It is fetched from
  `familysearch.org` whichever host it names, with its `i`/`cc`/`groupId`
  forwarded (below).
- An **unprefixed** id of exactly the shape `XXXX-XXXX-XXXX-X` (uppercase
  letters and digits, trimmed), treated as `3:1:` and resolved like any other
  `3:1:` ARK. It exists because a delegating agent dropped the prefix from a
  pasted viewer URL in an alpha-feedback run. The shape is the only one
  accepted without a prefix. On `main` at `3cdfcb6a9`, 161 distinct prefixed ids of
  that shape are `3:1:` and 1 is `3:2:` (a test value), counted with
  `git grep -hoE "[0-9]:[0-9]:[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]\b" -- packages/engine docs eval | sort -u | cut -c1-4 | uniq -c`.
  Shorter ids collide with `1:1:` persona ids (`XXXX-XXX`, `XXXX-XXXX`) and `4:1:`
  tree ids (`XXXX-XXX`). The rule lives in `fs-image-fetch.ts`, not `ark.ts`'s
  `toArk`, which every ARK consumer shares. **Measured 2026-09-28 by the issue's
  review probe** on `3QS7-89Q6-89S6-Y`: the resolver ignores `i=` and `groupId`
  (four query forms return byte-identical images), and the `3:2:` form returns 400.
  On another login the same page returns 403 in every form, so the page is
  access-restricted per account.
- An already-resolved DeepZoomCloud ARK URL (ending in `/$dist`) or DGS
  distribution URL (`dgs:.../dist.jpg`), passed through unchanged —
  the pre-existing shapes from before `imageId` was introduced.

**A query string never decides the shape.** `record_read`'s `imageArk` carries
one (`ark:/61903/3:1:3Q9M-C9PT-V9Q2-2?cc=2363041`), and callers append one to
the other spellings as readily. Before the resolver runs,
`foldImageArkInput` respells only the forms a `?…` or `#…` suffix would
otherwise get refused as `Unrecognized ark`:

| `ark` as given | Read as |
|---|---|
| a `/$dist` or `dgs:…/dist.jpg` URL with a query | the same URL, query stripped |
| a bare `3:1:`/`3:2:` id with a query | its canonical `ark:/61903/…` ARK, query kept |
| an unprefixed `XXXX-XXXX-XXXX-X` id with a query | `ark:/61903/3:1:…`, query kept |
| a canonical ARK or resolver URL, with or without a query | unchanged |

The query is kept on an ARK because the resolver reads it the same way for
every spelling: only `i`/`cc`/`groupId` are forwarded, on the first attempt,
with the bare resolver URL as the fallback (below); anything else is dropped. A
spelling that was already accepted is never rewritten, so its saved-image key
(`images/<key>.jpg`) does not change.

**Verified against a live session (2026-07-07):** fetching a `3:1:`/
`3:2:` ARK's resolver URL redirects straight to the image bytes
(confirmed: `image_read({ ark: "ark:/61903/3:1:3Q9M-CSBN-T9CV-F" })`
returned a 418,782-byte `image/jpeg`).

**The fetch host is `familysearch.org`, never `www.familysearch.org`.**
Measured 2026-12-12 on four ARKs (three `3:1:`, one `3:2:`): on
`www.familysearch.org` the resolver answered 200 with a 6,421-byte
`text/html` bot check ("Pardon Our Interruption") in place of the image, with
or without a `Range` header, and its JSON form answered 403. On
`familysearch.org` the same ARKs redirected to the image (206 to a range
request), and with `i`/`cc`/`groupId` too. One `www` request in that session
did return the image, so the failure is intermittent. `imageId` already
fetched from `familysearch.org`. The viewer link a person opens
(`viewerUrl`) stays on `www`. Other FamilySearch ARK types
(e.g. a `1:2:` record ARK) do not resolve this way — their resolver
returns an HTML shell, not the image — so `ark` only accepts `3:1:`/
`3:2:` document-image ARKs; other ARK types are rejected with
`"Unrecognized ark"` rather than silently attempted.

**Downloading the bytes (2026-12-10).** The resolver now redirects to a
signed link on FamilySearch's image storage, which was measured sending a
full-size page scan at about 40 KB/s per connection: a 2.1 MB page took 55 s
and a 4.45 MB page 118 s in one stream. So the read is split into byte ranges:

1. The first request carries `Range: bytes=0-65535`
   (`IMAGE_FIRST_PART_BYTES`). It follows the redirect, and fetch drops the
   bearer on that cross-origin hop.
2. A `206` answer gives the file's total size in `Content-Range`. The rest is
   fetched from the redirected URL in at most `IMAGE_PARALLEL_PARTS` (6)
   simultaneous ranges of at least `IMAGE_MIN_PART_BYTES` (256 KB). Each is
   tried up to `IMAGE_PART_ATTEMPTS` (4) times, with a pause before each retry
   that starts at `IMAGE_PART_RETRY_PAUSE_MS` (0.5 s) and doubles (1 s, 2 s);
   a pause that would reach the deadline is not taken, and the part fails.
   Two tries back to back failed a 1910 census page on "fetch failed" with most
   of the budget left, and the same read worked when repeated (2026-12-11). A part on a FamilySearch host gets the caller's credential; a part on
   any other host gets none, since its URL is already signed.
3. The parts are joined and the total length checked, so the bytes are the
   same as a single download's. A `200` answer (the server ignored the range)
   is the whole file, read as before; a `416` is asked once more without a
   range.

The whole read, every attempt, part and the fallback URL included, has one
deadline, `IMAGE_FETCH_BUDGET_MS` (80 s), under the 90 s the call had before.
Measured on the two slow pages above with 6 parts: `image_read` returned them
in 24 s and 44 s, starting the process and shrinking the page included.

**Not every `3:1:`/`3:2:` ARK is self-sufficient.** Some are waypoints
into a multi-image film/register rather than a single page, and the
bare resolver redirect can land on an arbitrary image within that
group instead of the one the caller means — **observed live
(2026-08-03)**: a bare ARK for a multi-image entry returned a no-match
search page rather than the document, though the same ARK returned
`200` on later checks (08-05/07/10) — the resolver's behavior here is
not stable — while the browser's page URL for the same document carried `i=`
(image index), `cc=` (collection id), and `groupId=` (image group id)
query parameters that were required to reach the correct page. When
the caller's `ark` is a full URL carrying any of `i`/`cc`/`groupId`,
`arkToImageUrl` (`src/utils/fs-image-fetch.ts`) forwards them onto the
expanded resolver URL rather than discarding them — callers that only
have the bare ARK (no browser/citation URL) get the pre-existing
best-effort behavior, which may resolve to the wrong image for a
multi-image document. The tool's `ark` description tells callers to
pass the full URL when one is available, precisely to avoid this trap.

**Is there an autonomous route to the correct page?**
An autonomous run holds only what the tools give it for such a record —
the `1:1:` index ARK, `record_read`'s `sources[]`, and the bare `3:1:`
image ARK — never the browser page URL with its `i=`/`cc=`/`groupId=`.
**Investigated live (2026-08-07, re-verified 2026-08-10): the route exists
— the bare ARK's own resolver metadata names a clean `imageId` for the correct
page — and since 2026-12-10 `image_read` reports it (last bullet).**

- Fetching the bare ARK's resolver URL (`ark:/61903/3:1:9392-9ZVZ-X`) with
  `Accept: application/json` (rather than `image/*`, which returns bytes)
  exposes structured metadata — `npx tsx dev/probe-image-read-ark-resolver.ts
  ark:/61903/3:1:9392-9ZVZ-X` returned
  `{"name":"004707850_00113","apid":"TH-1-18040-16514-50",
  "link":[…{"rel":"parents"}…]}`. `name` is a clean
  `{imageGroupNumber}_{sequence}` `imageId`, directly usable by `image_read`
  / `image_search`.
- That `imageId` is the **correct** page, not an arbitrary one:
  reading `004707850_00113` shows the 1887 baptism-register
  spread containing the target entry (#44, 19 Oct 1887). The `i=`/`cc=`/
  `groupId=` values a browser URL carries are a *different* ID system (image
  index and collection/group ids), not the DGS `{group}_{sequence}` that
  names one image — so the two values differing is *expected*, not a mismatch.
  The JSON `name` route needs no browser URL; the bare-ARK **byte** path still
  needs the `i=`/`cc=`/`groupId=` forwarding `arkToImageUrl` does (above), so
  this is not licence to drop it. (Verified on this one reproduction ARK — a
  strong data point, not a proof for every multi-image ARK.)
- **The resolver is not stable over time.** The 2026-08-03 observation above
  (bare ARK → no-match page) did not reproduce on 08-05/07/10, when the same
  ARK returned `200` — but *which image those bytes were was not checked*. The
  fixture's own notes and a scored run show the bare-ARK bytes landing on the
  wrong (1881) page, which is exactly why the byte path needs the
  `i=`/`cc=`/`groupId=` forwarding above. The JSON `name` is the more reliable
  signal because it names the image explicitly rather than depending on redirect
  behavior.
- **`image_read` surfaces the JSON route (since 2026-12-10).** It asks
  the ARK's resolver URL for JSON after the bytes are in hand and reports the
  `name` as `imageId`: see "The pages before and after" below. `record_read`
  still carries only the bare `3:1:` ARK, and `image_search` and `volume_search`
  take no ARK.

### The pages before and after

A register entry often starts at the foot of one page and ends at the top of
the next. The metadata therefore names the page's own place on its film and
the places either side of it:

- `imageId`: the page's image id, `{imageGroupNumber}_{sequence}`.
- `nextImageId`, `previousImageId`: the sequence raised and lowered by one, at
  its own width (`004995614_00099` → `004995614_00100`). Passing one as
  `imageId` reads that page. The first image of a film (sequence 1 or 0) has no
  `previousImageId`.

Where the id comes from:

| Input | `imageId` is |
|---|---|
| `imageId` | the id given: no request |
| a `dgs:<id>/dist.jpg` URL | the id in the URL: no request |
| a `3:1:`/`3:2:` ARK, in any spelling | looked up (below) |
| a `/$dist` URL, a Memory | absent |

**The lookup.** After the image is fetched, one more GET of the URL that
served it (the fallback URL when the fallback did), with
`Accept: application/json`, through `fsFetchWithTimeout` with a 10 s budget
(`lookUpImageId`, `src/utils/fs-image-fetch.ts`). FamilySearch answers with the
stored image's `name`, `apid` and `childCount`. The id is reported only when
all of these hold:

- the URL asked is a document-image ARK's resolver URL on `familysearch.org`
  (the request carries the user's token, so no other host is asked);
- the answer is 2xx JSON, `name` has the image-id shape, and `childCount` is
  not above 0 (a node with children is a folder of images);
- **`apid` is a non-empty string and one whole segment of the path the bytes
  finally came from.** FamilySearch redirects the image request to the stored
  image, `…/<apid>/dist.jpg`, and the response's own `url` is that address. This
  ties the id to the bytes: when the resolver serves another page than the one
  its JSON names (the 1881-for-1887 case above), or the redirect stops naming
  an `apid`, no id is reported, and none is better than a wrong one.

The lookup never fails a read. Any other answer, a network failure or a
timeout leaves the three fields out, and the image comes back as it would
have. Its cost is one more FamilySearch request per read by ARK, crops
included. On the connector it passes the same pause gate as every FamilySearch
call, a 429 on it pauses the user, and a failed lookup after a good image shows
as the call's FamilySearch status in the operator's log line
(`keptFamilySearchStatus`, `src/http-server.ts`), though the tool call
succeeded.

The neighbours are places on the film, not checked against it: checking would
cost a listing of the whole film on every read. One that does not exist answers
404, and the message says so (Errors).

**Measured 2026-12-10** with `dev/probe-image-read-neighbours.ts`, on six URLs:
`ark:/61903/3:1:33S7-9R5N-9TMG`, `ark:/61903/3:1:939F-V1S1-K5`,
`ark:/61903/3:1:3Q9M-C9PT-V9Q2-2?cc=2363041`, and `ark:/61903/3:1:9392-9ZVZ-X`
bare, with `?i=112&cc=1858355&groupId=1858355` and with `?i=999…`. All six
answered 200 `application/json` in 0.4 to 1.4 s with a `name` of image-id shape
and `childCount: 0`. In all six the bytes came from `…/<apid>/dist.jpg` with the
JSON's `apid`, and their SHA-256 equalled that of `dgs:<name>/dist.jpg`. In all
six the ids one later and one earlier opened. `004995614_02062`, the page after
the first ARK, begins with the rest of the marriage entry that the first page
breaks off in. `004995614_09999` and `004995614_00000` both answered 404. A
malformed ARK answered 400 and a `3:2:` ARK that does not exist 404, neither
with a `name`.

Those six were asked on `www`. **Measured again 2026-12-12 on
`familysearch.org`**, the host the bytes now come from: the JSON form of
`ark:/61903/3:1:9392-9ZVZ-X` answered 200 `application/json` with `name`
`004707850_00113`, while `www` answered the same request 403. Through
`dev/try-image-read.ts` on the built tool, four ARKs each came back with their
id: `3:1:9392-9ZVZ-X` as `004707850_00113`, `3:1:9392-9ZVH-Q` as
`004707850_00124`, `3:1:33S7-9THX-39` as `005036481_00081` and
`3:2:77TJ-PXCN` as `004768004_00286`.

Before this, a route existed only by accident: `image_index` returns a
`sortKey` per indexed persona that contains the film and image number
(`000000000_004995614_02061_…`). It is not documented as the page's number, it
costs a call that reads every record on the page, and a page with no indexed
record has none (`image_index` on `ark:/61903/3:1:939F-V1S1-K5`, a page
`fulltext_search` returns, lists no persona).

Fetching requires a valid FamilySearch bearer token.

### Pages in order

`imageCount`, a whole number from 1 to `MAX_IMAGE_COUNT` (3), reads `imageId`
and the pages after it on its film in one answer, so a caller working through a
register in order makes a third of the calls. Page *k* is `imageId`'s
sequence raised by *k* − 1, the same arithmetic as `nextImageId`. The tool
keeps nothing between calls: the caller reads on from the last page's
`nextImageId`.

- **Input.** Only with `imageId`, and not with `crop`, `pages` or `offset`; each is
  refused before any fetch. `imageCount` 1, or none, is a read of one page.
- **Answer.** Each page's image block followed by its own metadata block, the
  same fields a read of that page alone returns (`imageId`, `previousImageId`,
  `nextImageId`, `imageArk`, `viewerUrl` and the rest), in film order.
- **Size.** The pages share one answer's `MAX_INLINE_IMAGE_BYTES`: each page is
  shaped under `floor(MAX_INLINE_IMAGE_BYTES / imageCount)` bytes, 233,333 for
  three, so the answer is never larger than a single read's. A page is smaller
  and coarser than when read alone; `crop` on a single read gives its writing
  at full resolution.
- **A page that cannot be read.** The pages are fetched side by side. When the
  first fails, its error is thrown as soon as it comes, as for a single read.
  When a later one fails, a text block
  `{"notRead": "<imageId>", "previousImageId": …, "nextImageId": …, "reason": "<the error's message>"}`
  stands in its place and the pages after it still follow. The last page's
  `nextImageId`, in its metadata or in its `notRead` block, is always past the
  pages asked for. A 404 past the film's end lands here.

**Why three.** Measured 2026-12-21 through `dev/try-image-read.ts` on films
007768678 (landscape two-page openings) and 004107645 (portrait pages): a
whole page read alone is 317–663 KB (422–884 KB of base64). Shaped to a third
of the cap, the 13 pages measured came to 199–231 KB each, about 1,600 × 1,200
pixels for an opening and 975 × 1,545 for a portrait page. The names, dates and
entry numbers in the margins stay readable; at a quarter of the cap (175 KB,
about 1,350 × 1,010) the body text starts to blur. Two live reads of three
pages, from `007768678_00327` and `004107645_00319`, came to 616 KB and
656 KB together (822 and 875 KB of base64), under a single read's cap; each
took 14–15 s. The cap matters for the lite runner too: the CLI stops a session
whose output passes 64 MiB (`subprocess stdout exceeded 67108864 bytes`), and
a search-images case run on 2026-12-20 reached it after 53 pages read one at a
time, at a median 667 KB of base64 each. The output carries every image twice, so
those 53 pages were 106 images in it. At three to an answer, a page cost 261–301 KB of base64 in those two reads,
so the same budget holds more than twice the pages. Under search-images' limit
of 80 pages, the longest widow case run of 2026-12-22 read 72 pages and its
output came to 47.3 MiB.

### The page's image ARK

A page read by `imageId` comes back with `imageArk`, its persistent image ARK
(`ark:/61903/3:1:…`), the reference to cite, and `viewerUrl` becomes that ARK's
resolver URL in place of the film viewer link (`search/film/<dgs>?i=<n-1>`),
which names a place in a viewer rather than the image. Read by `ark`, no lookup
is made and nothing changes.

**The lookup** (`lookUpFilmImageArk`, `src/utils/film-image-ark.ts`) starts
beside the image read. Once the image is in hand the read waits for it at most
`IMAGE_ARK_WAIT_MS` (1.5 s) more, and past that answers without `imageArk`; the
lookup runs on and keeps its answer for the next read of the page. An image id
is read as film and place with leading zeros dropped (`bareFilm`,
`src/utils/ark.ts`), and the film is sent as nine digits:

1. The film's listing: `POST https://www.familysearch.org/search/filmdatainfo/film-data`
   with `{"type":"film-data","args":{"dgsNum":"<film>","state":{},"locale":"en"}}`,
   the film viewer's own call, through `fsFetchWithTimeout` with a 10 s budget.
   It answers `images`, one `https://familysearch.org/ark:/61903/3:1:<id>/image.xml`
   per image in film order, and `dgsNum`. Measured 2026-12-17: 100 KB for a
   film of 1,504 images, in 0.5 to 1 s; it answers the same with or without a
   bearer, and refuses a non-browser user agent (403). A film that does not
   exist answers 404.
2. The candidate is `images[sequence - 1]`, moved back by the shift the film's
   last found page had (step 4), and kept within the listing. Measured 2026-12-17
   on four films at the first, middle and last image: every candidate whose
   resolver answered named that image id; two answered 403 ("Access to artifact
   denied").
3. **It is checked.** The candidate is asked for JSON at its resolver URL on
   `familysearch.org` (`fetchImageNode`, the request `lookUpImageId` makes), and
   is returned only when the `name` it answers is the same film and place as
   the `imageId` read.
4. **A gap is stepped over.** A film whose image numbering has a gap shifts every
   later place back by the number of missing images, and shortens the listing by
   as many. When the candidate's `name` is another place on the same film, the
   next candidate is the entry moved by the difference: a name one place too high
   means the entry one place earlier. At most `CANDIDATES_CHECKED` (3) entries are
   checked for one page, and none twice; a name on another film or not an image
   id, a step that leaves the listing, or no match within three leaves `imageArk`
   out. A found page's shift (its place less its entry's) is kept per film, for
   the 16 films last asked, so the next page after the same gap is found on its
   first check. Each check is one more request after the listing, so the first
   read of a page after a gap can outlast `IMAGE_ARK_WAIT_MS` and come back
   without `imageArk`; the next read of it has the answer. Measured 2026-12-20 on
   DGS 4107645, whose image 00260 is missing: before this step, `004107645_00100`
   came back with its `imageArk` and `004107645_00261`, `_00508`, `_00511` and
   `_00938` without one; with it, all five come back with theirs.

The listing is kept per film, process-wide, for the 16 films last asked
(`FILM_LISTINGS_KEPT`), oldest out first: it holds only ARK ids, the same for
every user. Reads of one film at the same time share one listing request. Only
a whole listing is kept: an answer that is not 2xx JSON, names another film,
has no images, or holds an entry with no image ARK (which would shift the later
places) is not used and is asked again next time. Each page's checked answer is
kept too, for the 512 pages last asked (`PAGE_ANSWERS_KEPT`): the ARK, or none
when no entry checked for it names it.
So a second read of a page, a crop included, asks nothing. A failed request,
listing or resolver, is not kept. Any failure, timeout or mismatch leaves
`imageArk` out and the film viewer link in, and never fails the read.

## Shrinking and cropping

The model reading the image shrinks anything past its limits itself, and the
MCP transport caps a single response near 1 MiB. The tool does both fits
before sending, in `src/utils/image-fit.ts`, synchronously:

1. **Limits.** Opus 5.5 reads at most 2,576 px on the long edge
   (`MAX_LONG_EDGE`) and 4,784 visual tokens (`MAX_VISUAL_TOKENS`), where a
   token is a 28×28 patch: ⌈w/28⌉ × ⌈h/28⌉. `fitToLimits` returns the largest
   size within both, never enlarging. A 4302×4556 census page fits to about
   1858×1968; a full-width household strip fits to 2576 px wide.
2. **Crop.** The crop is widened by 5% of its own width and height on each side
   (`CROP_PAD`) and clamped to the page, then mapped to whole pixels. The
   returned `region` is that widened box, so the caller knows exactly what part
   of the page it holds.
3. **Resample.** The region is area-averaged down to the fitted size; a
   transparent PNG is flattened onto white.
4. **Encode.** JPEG at quality 85, then 80, 75, 70 and 60, until the bytes are at
   most `MAX_INLINE_IMAGE_BYTES` (700,000, ~933 KB of base64); if quality 60 is
   still over, the image is scaled by 0.85 and the qualities tried again.

A JPEG or PNG that already fits both limits and the byte cap, with no crop, is
returned as fetched. JPEG is decoded with `jpeg-js` (at most 100 megapixels and
1 GB of memory; a scan past either is refused) and PNG with `pngjs`; both are
pure JavaScript, so the `.mcpb` stays cross-platform. A JPEG whose Adobe marker says it
stores RGB, with no JFIF marker, is read as RGB, which `jpeg-js` alone does not do. Another image type
(GIF, WebP) is returned as fetched when it fits the byte cap and no crop is
asked, and refused otherwise.

**Memory.** Decoding the 4302×4556 page holds about 300 MB. With no `await`
between decode and encode, one process holds one decoded page at a time:
8 concurrent calls on that page peaked at 312 MB rss, as one did
(`dev/probe-image-read-memory.ts`, 2026-12-06). Each call blocks the event loop
for about 1–2 s on a typical census page, and up to about 3 s on a very large,
busy page (6000×7500 synthetic, 2026-12-06). A page of a PDF Memory whose scan must
be shrunk blocks it longer: see "Time" below.

**A PDF Memory** is returned as an embedded resource (`type: "resource"`, `blob`
base64, `mimeType: "application/pdf"`). `readPdfPages` (`src/utils/pdf-pages.ts`)
decides what goes in it, with `pdf-lib`, which copies pages with their images
undecoded:

1. **The whole file**, when it is at most `MAX_INLINE_IMAGE_BYTES` and no `pages`
   are asked, with its `pageCount`.
2. **Otherwise the longest run of pages that fits the cap**, from `pages.first`
   (default 1) to `pages.last` (default its last page; a `last` past the end is
   read as the end), as a new PDF. `pages` gives the run returned, and `nextPage`
   the page after it when the run stopped short of `last`: the caller passes it as
   `pages.first` to go on. As a cut grows with each page it holds, the run is found
   by trying 2, 4, 8 … pages until one is over the cap or reaches `last`, then
   halving between the last that fitted and that one. The resource's `uri` carries
   `#pages={first}-{last}`. Before any cut, every annotation's references to a page
   (`/P`, `/Dest`, any action with a `/D`, removed whole) and every page's article beads (`/B`)
   are taken out: `pdf-lib` follows each one and copies the page it names, so a
   contents page linking every chapter would carry them all. Each page about to be
   copied also loses the images and forms it never draws (`src/utils/pdf-trim.ts`):
   some producers give every page one `XObject` dictionary naming the whole file's
   images, and `pdf-lib` copies all it names. A name counts as drawn wherever it appears
   in the page's content or in that of a form it draws, a tiling pattern, soft mask or
   Type 3 glyph its `Resources` name, or an annotation's appearance, at any depth. Each
   `Resources` dictionary met is trimmed by what is drawn from it, and a name found
   where no `Resources` defines it counts as drawn from every one of the page's, as
   viewers look for it in the ones around. When the content of the page, or of anything
   drawn on it, cannot be read (a filter `pdf-lib` does not decode, a predictor,
   damaged or cut-off data, or past the decode budget below), the page keeps all it names, and so does a page met once
   `NAME_BUDGET` (5,000,000) names have been read and looked up. Only pages put in a tried cut
   are read.
3. **A cut over the cap is made smaller in steps**, each only when the last left it
   over: first the embedded programs (`FontFile`, `FontFile2`, `FontFile3`) of
   its simple fonts that are not symbolic (`TrueType`, `Type1`, `MMType1`, the
   descriptor's Symbolic flag clear) are left out (`fontsLeftOut`), and a viewer
   draws that text in a stand-in font. A symbolic or composite font keeps its
   program, without which its glyphs are lost, and so does a simple font that shares
   one with it. Then, for a one-page cut only, its JPEG images (one `DCTDecode` filter,
   8 bits, `DeviceRGB`, `DeviceGray` or an `ICCBased` profile of 1 or 3 components,
   no `Decode` but the default (0 1 for each component), no colour-key `Mask` array, not
   another image's `SMask`) are
   re-encoded with `shrinkJpeg` into what is left of the cap, each its share by
   size: fitted to the model's limits first, then by the encoding steps of "Shrinking
   and cropping" (`imagesShrunk`; a grey image comes back RGB, and a profile gives way
   to `DeviceRGB`, its bytes left out once nothing uses it). When leaving the profiles out
   is enough, the images keep their bytes and take the device space of as many components. A JPEG that stores RGB rather
   than YCbCr, by its Adobe marker (a JFIF one does not count here, as in PDF viewers) or else its
   `DecodeParms`' `ColorTransform`, is read as RGB. Up to three tries, each from the original images.
4. A one-page cut still over the cap is refused, naming the page and its size. A
   PDF that `pdf-lib` cannot load, that is encrypted or that has no page tree is
   returned whole when it fits and no `pages` are asked, without `pageCount`, and
   refused otherwise. A crop of a PDF is refused.

**What a PDF decodes to** is limited, as a few megabytes of Flate can hold
gigabytes and `pdf-lib` decodes without a limit. `src/utils/pdf-decode.ts` stops
`pdf-lib`'s own decoders at `DECODE_BUDGET` (32,000,000) bytes in all for one PDF: its
object streams, then the content read for what it draws, each filter's output counted
whether or not the stream decodes. Past it while loading, the PDF is one that cannot be
split; past it later, the pages not yet read keep all they name. A cross-reference
stream is given to `pdf-lib` without its entries, which it never uses and would
otherwise make one object each for, up to whatever number the stream claims.

**Junk between a PDF's objects.** `pdf-lib` skips it by trying an object header at
every byte, and each try can read a whole run of whitespace, so junk costs the
square of its length (80,000 spaces after a stray word: 32 s) and an exception per
byte. `src/utils/pdf-pages.ts` replaces that one loop
(`PDFParser.prototype.skipJibberish`) with the same matching without exceptions,
counting the bytes its tries read; past `JUNK_READ_BUDGET` (16,000,000) in one
parse it gives up, and the PDF is one that cannot be split. A well-formed PDF reads
none.

Measured on the 39-page, 8.3 MB "Ulmer Family File" Memory (250011541,
`dev/probe-pdf-memory-pages.ts`, 2026-12-15): an Acrobat header and footer on
every page embed a 508,743-byte TrueType font, so every one-page cut was at least
516,951 bytes and 13 of the 39 were over the cap. With the font left out, 37 of 39
fit, and the two left, of two JPEG layers each, need their images shrunk.
Following `nextPage` from page 1 with `dev/try-image-read.ts --walk` read all 39
pages in 16 calls, 8.5 to 19.6 s each over two walks (most of it the 8.3 MB fetch), every cut at
most 684,058 bytes; pages 23 and 38 came back with `imagesShrunk: 2`.

**Time.** Shrinking a page's scan decodes and encodes it with `jpeg-js` and blocks the
event loop while it does: 3.4 s for a synthetic 2550×3300 scan, 4.4 s for 3400×4400 and
8.5 s for 5100×6600 (15 MB), each returned at 1683×2178; 3.4 and 3.6 s for the Ulmer
file's pages 23 and 38. A page that needs no shrinking took 0.2 s there, and one page of
20 scans that share one dictionary about 0.1 s (one developer machine, 2026-12-15, the
fetch not included).

**Many images in one conversation.** Each image stays in the caller's
conversation and is resent every turn. An e2e run once crashed after 17 reads
(~5.4 MB of base64 in all) with no single image near the cap; the byte cap
bounds one response, not the sum.

## Output

Two content blocks:

1. **Image block** (`type: "image"`) — base64 bytes and MIME type
   (`image/jpeg` whenever the tool re-encoded). For a PDF Memory, a
   **resource block** instead (see above). For a text Memory, a **text block**
   instead: the story's words, decoded in the `charset` the response's
   Content-Type names, else (or when `TextDecoder` does not know that label) as
   UTF-8. A story is often a
   relative's typed-out clippings and obituaries. Live (2026-12-21): the memory
   "James Henry Amend Newspaper Clippings and Obit" (`photos/artifacts/118444222`)
   is a 1,904-byte `dist.txt` served `text/plain`, and image_read refused it
   before this. A story too long for one answer comes back a part at a time,
   cut by `pageText` (`src/utils/text-page.ts`, as `wiki_read` cuts a page) so
   that the whole answer, both blocks JSON-serialized, stays within
   `TOOL_RESULT_CHAR_BUDGET`: the part's JSON-escaped text gets that budget less
   the rest of the answer, with the metadata at its largest. A part ends at a heading
   or a line break past its midpoint when there is one, and never splits a surrogate pair.
   A text Memory's metadata is `url`, `mimeType` and `sizeBytes`, plus `totalChars`,
   `offset`, `truncated` and `nextOffset` when the story did not fit or `offset`
   was given. Walking `nextOffset` until `truncated` is false returns the whole
   story. One that fits, asked for without `offset`, carries no paging fields.

2. **Metadata block** (`type: "text"`) — JSON:

```typescript
{
  url: string          // The URL fetched (for a Memories page URL, the file it named)
  viewerUrl?: string   // FamilySearch viewer URL. Present for imageId and ark; absent for a Memory.
                       // imageId with imageArk found: imageArk's resolver URL on www.familysearch.org.
                       // DGS otherwise: https://www.familysearch.org/search/film/<dgs>?i=<n-1> (zero-indexed).
                       // ARK: the resolver URL, preserving i=/cc=/groupId= context params.
  imageArk?: string    // imageId input only: the page's persistent image ARK, ark:/61903/3:1:...
                       // ("The page's image ARK"). Absent when it could not be found and checked.
  mimeType: string     // Of the returned bytes
  sizeBytes: number    // Of the returned bytes
  pageWidth?: number   // The page's own pixel size (JPEG and PNG)
  pageHeight?: number
  width?: number       // The returned image's pixel size
  height?: number
  region?: { left, top, right, bottom } // The part of the page returned, as fractions (3 places)
  imageId?: string     // The page's own image id on its film ("The pages before and after").
                       // Absent for a Memory and a /$dist URL, and for an ARK whose id
                       // could not be tied to the bytes returned.
  previousImageId?: string // The image ids either side of it; pass one as imageId to read
  nextImageId?: string     // that page. No previousImageId for a film's first image.
  pageCount?: number   // A PDF's page count, when pdf-lib could read it
  pages?: { first, last } // The PDF pages returned, when not the whole file
  nextPage?: number    // The page after the returned run, when it stopped short of pages.last
  fontsLeftOut?: true  // The returned PDF leaves out its simple fonts' programs
  imagesShrunk?: number // How many of its JPEG images were re-encoded smaller
  totalChars?: number  // A text Memory in parts: the story's length in UTF-16 code units
  offset?: number      // Where this part starts
  truncated?: boolean  // More of the story follows
  nextOffset?: number  // Present only when truncated: pass it as offset for the next part
}
```

With `imageCount` above 1, the two blocks come once per page, in film order,
and a page that could not be read has a `notRead` block in its place ("Pages in
order").

## Errors

| Condition | Message |
|-----------|---------|
| Not logged in | "Not authenticated. Call the login tool first." |
| More than one of imageId, ark and memoryArtifactUrl provided | "Provide exactly one of imageId, ark, or memoryArtifactUrl." (`imageArk` counts as `ark`) |
| None of them provided | "image_read requires one of imageId, ark, or memoryArtifactUrl. Received keys: {each key passed, marked `(empty)` or `(not a string)` where so}." — or "Received no keys." |
| `ark` and `imageArk` both given, and they do not name the same image (see Input) | "image_read was given both ark ('{ark}') and imageArk ('{imageArk}'), which do not name the same image. imageArk is another name for ark: pass only one." — thrown before any fetch |
| `ark` is not a string | "image_read was given an ark that is not a string ({null, a number, an array, …}). Pass ark as a string: the ARK (ark:/61903/3:1:...) or page URL exactly as it was given." — thrown before any fetch, with or without `imageArk` |
| Invalid imageId format | "Unrecognized imageId. Expected an Image Group Number of the form NUMBER_NUMBER (e.g. 004884748_02613)." |
| Invalid ark format | "Unrecognized ark. Expected a FamilySearch document-image ARK (ark:/61903/3:1:... or 3:2:..., a bare 3:1:.../3:2:... id, an unprefixed XXXX-XXXX-XXXX-X id (treated as 3:1:), or a resolver URL for one), a DeepZoomCloud ARK URL (ending in /$dist), or a DGS distribution URL (dgs:.../dist.jpg). Pass the FamilySearch page URL or ARK exactly as the user gave it, including its 3:1:/3:2: prefix; do not build an imageId from a groupId or an i= index." |
| `imageCount` not a whole number from 1 to 3 | "imageCount needs a whole number from 1 to 3. Received {imageCount}." — before any fetch |
| `imageCount` above 1 without `imageId` | "imageCount reads pages along a film, so it needs imageId. Ask without imageCount, or by imageId." — before any fetch |
| `imageCount` above 1 on an `imageId` whose sequence cannot be stepped (past a safe integer) | "imageId {imageId} has no image id after it to read on to. Ask without imageCount." — before any fetch |
| `imageCount` above 1 with `crop`, `pages` or `offset` | "imageCount reads whole pages and cannot be used with crop, pages or offset. Ask without one of them." — before any fetch |
| Malformed crop | "crop needs left, top, right and bottom, each a fraction of the page from 0 to 1, with left < right and top < bottom. Received {crop}." — before any fetch |
| A Memories page lookup fails, or names no file | The `resolveMemoryArtifactUrl` messages (`src/utils/memories.ts`) |
| FamilySearch returns **401** on a fetch that sent a bearer | `rejectedTokenMessage(principal)`: the hosted reconnect instruction (`HOSTED_REAUTH_INSTRUCTION`), or `REJECTED_TOKEN_MESSAGE` (call `login`) on the desktop. A 401 here is a rejected token, not a restricted image: restricted images answer 403. A memory artifact's fetch sends no bearer, so its 401 takes the non-2xx row below. If the request fell back to the bare resolver URL and that also failed, this primary 401 is reported, not the fallback's status. |
| FamilySearch returns **403** | `FamilySearch image fetch failed: 403 {statusText}. ` followed by one of two texts. A page scan gets `RESTRICTED_IMAGE_GUIDANCE`: the image is **most likely** restricted for this account or location, many films are viewable only at a FamilySearch Center or affiliate library, this is not a sign-in problem that reconnecting or logging in again would change, if other images in the same film open the refusal may be temporary, a refusal of that image says nothing about other films, so images on other films, such as a parish register, may still open, and another site may index or show this image's register, so call `external_links_search` for the place, then `build_external_search_url` for its sites. A memory artifact gets `RESTRICTED_MEMORY_GUIDANCE`: its file is not publicly readable and this tool cannot read it. Neither text may read as a sign-in failure: no "Call the login tool", "Reconnect FamilySearch", "unauthorized" or "401". |
| FamilySearch returns **404** for an image id (an `imageId`, or a `dgs:` URL) | "FamilySearch image fetch failed: 404 {statusText}. No image {imageId}: it may be before the first image of film {film}, after its last, or in a gap. image_search with imageGroupNumber {film} gives the film's image ids." A `nextImageId` past a film's end lands here. |
| FamilySearch returns non-2xx | "FamilySearch image fetch failed: {status} {statusText}". On a **400 or 404** for a `3:1:`/`3:2:` ark that is not a memory artifact, appends: the ark may not be a valid document-image identifier; directs to `record_read`'s `imageArk` field, and to passing the full page URL when the ark carries `i=`/`cc=`/`groupId=` context. |
| The read does not finish inside `IMAGE_FETCH_BUDGET_MS` (80 s, every attempt and part included) | "Reading the FamilySearch image {ark or URL} ran out of time after {N} s: FamilySearch's image storage sent it too slowly. {R of its T bytes had arrived. / R bytes had arrived. / No part of it had arrived.} The image is not missing or restricted; try image_read again later." |
| A part of a ranged download fails `IMAGE_PART_ATTEMPTS` times, or until the next pause would reach the deadline, or comes back the wrong length that often | "FamilySearch image fetch failed: bytes {start} to {end} of the image could not be read ({status and content-range, a byte count, or the transport error})." |
| Response is not an image (a PDF or text is accepted for a Memory) | "Expected an image response but got content-type: {type}"; for a Memory, "Expected an image, PDF or text response …" |
| The image cannot be decoded, or is past the decode limits | "The image {label} could not be read ({w}×{h} pixels): {decoder message}" |
| A type other than JPEG or PNG, over the byte cap | "The image {label} is {type} and {N} MB, too large to return: only JPEG and PNG images are shrunk, and the limit for others is {cap} KB." With `imageCount` above 1 it adds: "That limit is for one page of several read together; read this page alone, without imageCount, where it is 700 KB." |
| A crop of a PDF, of a text Memory, or of a type other than JPEG or PNG | "… which cannot be cropped. Ask without crop." |
| Malformed `pages` | "pages needs first, a page number from 1, and optionally last, a page number no smaller than first. Received {pages}." — before any fetch |
| `pages` on an image that is not a PDF | "{label} is {type}, not a PDF: pages is only for a PDF Memory. Ask without pages." |
| `offset` not a whole number from 0 | "offset must be a whole number ≥ 0 (got {value}). Send it as a number, not a string." — before any fetch |
| `offset` on anything but a text Memory | "{label} is {type}, not a text Memory: offset is only for a text Memory. Ask without offset." |
| `pages.first` past the PDF's last page | "{label} has {N} pages; pages.first {first} is past its last page." |
| One page over the byte cap even with its fonts left out and its JPEG images shrunk | "Page {n} of {label} is {N} KB even with its fonts left out and its JPEG images shrunk, too large to return (the limit is 700 KB). Open it at {url}." |
| A PDF that cannot be split, over the byte cap or with `pages` | "{label} is a PDF of {size} that could not be split into pages ({why}). Open it at {url}." — {size} in KB under 1 MB, else MB to one place; {why} is "it is encrypted", "it has no page tree", "it decompresses to more than can be read", "it holds more junk between its objects than can be skipped", or "pdf-lib: {its message}" |

## Auth

Uses `fsFetch(principal, …)` from `src/utils/fs-fetch.ts`, which takes the token
from `getValidToken(principal)` and passes it as `Authorization: Bearer {token}`.
A memory artifact's file is fetched with no bearer. Do not re-implement token
logic.

## What NOT to return

- Do not return the preservation image — those are multi-gigabyte TIFFs.
  The `dist.jpg` path is the distribution copy.
- Do not cache images — they are per-user and potentially large.
