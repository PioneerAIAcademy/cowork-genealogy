# Heinrich Zinsmeister — death (Bavaria, 1854)

**Source PID:** `KD72-C6D`
**Heinrich Zinsmeister is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) Born
not recorded in the tree; died not recorded in the tree (undated Death fact only).

## Research question

> When and where did Heinrich Zinsmeister of Steinwenden, Pfalz, Bavaria die?

## What was removed from the starting tree

**Nothing.** This is a *record-hint* fixture, a different genre from the
strip-based fixtures: the expected answer never appeared in the
FamilySearch tree. The starting tree is the live snapshot as-is
(captured 2026-07-24, PID `KD72-C6D` with relatives). Nothing was
stripped (`"genre": "record-hint"` in `fixture.json`):
`starting-tree.gedcomx.json` is the snapshot as-is (written by
`strip --none`), and `unstripped-tree.gedcomx.json` is committed
identical to it so `snapshot --check` can audit upstream drift.
`validate` enforces the equality and skips the presence mirror
(spec §3.6).

## Expected difficulty

hard — see "Notes for reviewers" below for the reviewer's read on
match strength.

## Notes for reviewers

**Resolved 2026-12-08 (issue #5088): true match.** This supersedes the
2026-07-30 false-match resolution. The hint record
(`ark:/61903/1:1:JWBL-QXJ`) is Heinrich's own burial. He died at
Steinwenden on 15 December 1854 and was buried there on 17 December 1854.
Retrieval was tool-assisted (`record_read` and `image_read`). The
identity call is the assigned genealogist's (johnmarkpeterbrown), made on
FamilySearch from the tree person and the records below.

**What the records say.**
- The hint index (`JWBL-QXJ`, "Germany, Deaths and Burials, 1582-1958")
  reads Heinrich Zinssmeister, died 15 Dec 1854, buried 17 Dec 1854,
  marital status W (widowed), wife Elisabetha Engel.
- Its page image (`ark:/61903/3:1:3Q9M-CSCB-X9F7-8`) is the Steinwenden
  Protestant burial register. Entry 63 reads: buried 17 Dec 1854, Heinrich
  Zinßmeister, Protestant, of Steinwenden, 86, Wagner, widower of
  Elisabetha Engelskircher, died 15 Dec 1854.
- The Steinwenden civil death register, 1854, act no. 20 (FHL film
  489200, DGS 8235076, image 342) is a second, independent record. On
  15 Dec 1854 the mayor recorded that Johann Heinrich Zinsmeister, born at
  Steinwenden, 83, day labourer, widower of Elisabetha Engelskircher, died
  at Steinwenden that day at 1 a.m.

Elisabetha Engelskircher is the tree wife (KD72-C66) and the mother of the
three attached baptisms. She was buried at Steinwenden on 17 April 1843,
married, with Heinrich Zinssmeister as her husband
(`ark:/61903/1:1:JWBL-9ZZ`). So the 1854 widower is her husband. The
two ages, 83 and 86, disagree, but neither record gives a birth date and
the identification does not rest on the age. `image_basis` is true:
the widowhood of Elisabetha Engelskircher is read on both page images,
where the index shortens her surname to "Engel".

**How the 2026-07-30 resolution went wrong.** It reported that `JWBL-QXJ`
was Elisabetha Meininger, died 15 Jan 1857, and built the fixture as an
avoid guard against the 1854 death. Neither that person nor that date is
on the hint's page image. The record at `JWBL-QXJ`, its image and the civil
act all say what the superseded 2026-07-29 resolution said. Where the
Meininger reading came from is not known. A Nicolaus Meininger is a
declarant on the next civil act, no. 21, on the same image as act no. 20.
The lesson from 2026-07-30 still holds in both directions: a reading of a
record, by a person or by an AI, is checked against the page image.

**Comparison test #5088 (2026-12-08).** Both arms concluded 15 Dec 1854 at
Steinwenden. The MCP arm read both page images and found the civil act. The
browser arm relied on the two indexes of the burial. Scored against the
answer key then on the issue, both counted as wrong conclusions, and that is
what this correction fixes.

**Other men of the name, and one trap, for a judge reading a run.** Both
arms of #5088 set aside Heinrich Zinßmeister of Kottweiler-Schwanden,
buried at Steinwenden 20 Feb 1855, aged 54, widower of Margaretha: a
different man. The MCP arm also read the Otterberg church entry for his
daughter Philippina's marriage, 8 Feb 1845, which calls him "weiland" (the
late), and the civil marriage of the same day, which shows him alive and
consenting. These two readings are that run's, not re-checked here; a run
that concludes he died before 1845 should be read against them.

The 2026-07-30 run log (`run-2026-07-30_06-33-16`) is kept. Its annotation
graded the old avoid and negative findings, so it was deleted rather than
left to grade a finding that no longer exists (§7.4).
