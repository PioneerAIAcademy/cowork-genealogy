# Mary E McAndrew — a sixth child, Martin (b. 1881, Detroit), named in the 1910 census

**Source PID:** `G13G-P68`
**Mary E McAndrew is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) Born
12 July 1848, New Brunswick, Canada; died 31 March 1925, Detroit,
Wayne, Michigan.

## Research question

> Did Mary E. McAndrew (G13G-P68) and her husband John Mogan of
> Detroit have any children besides the five already in the tree?

## What was removed from the starting tree

**Nothing.** This is a *record-hint* fixture, a different genre from the
strip-based fixtures: the expected answer never appeared in the
FamilySearch tree. The starting tree is the live snapshot as-is
(captured 2026-07-10, PID `G13G-P68` with relatives). It already
contains five children of Mary and John Mogan — Thomas Frank (b. 1876),
John Vincent (b. 1879), Anna Irene (b. 1884), Edward Lawrence (b. 1885),
and Mary L. (b. 1888) — and the hinted sixth child does not appear.
Nothing was stripped (`"genre": "record-hint"` in `fixture.json`):
`starting-tree.gedcomx.json` is the snapshot as-is (written by
`strip --none`), and `unstripped-tree.gedcomx.json` is committed
identical to it so `snapshot --check` can audit upstream drift.
`validate` enforces the equality and skips the presence mirror
(spec §3.6).

## Expected difficulty

hard — "Mary Morgan" and "John Morgan" are extremely common names in
1870s Detroit, the tree family is recorded under the variant **Mogan**
(records for this family use Morgan and Mogan interchangeably — see the
attached-sources list on the subject), and the agent must distinguish a
genuine additional son from a false hint while the couple's known
children begin only in 1876.

## Notes for reviewers

**2026-12-11 — a sixth child found (comparison test #5123).** `f2` changed
from the negative conclusion to the child the records name. The 1873 John A
Morgan hint is still a false match, so `hint.identity` stays `different` and
`f1` is unchanged. Both arms of comparison test #5123, one through the
Genealogy Research tools and one through the FamilySearch website, found the
same son independently:

- **The 1910 census names him.** Detroit Ward 8, ED 111, sheet 11B: Mary E.
  Mogan, head, widowed, 57, with sons John B. (30) [John Vincent] and **Martin
  (28, single, born Michigan)**, son Edward (22) and
  daughter "Natie" (21) [Mary L.], plus John's wife Sarah and their children
  Alice and Ralph. The index links Martin to Mary as her child, born Michigan,
  1882 (`ark:/61903/1:1:MLT2-FRV`); the page reads "Son" (line 81).
- **Mary counted six children, all living, twice.** The 1900 census (Detroit
  Ward 8, ED 81, sheet 2B, `ark:/61903/1:1:M91M-LK1`) gives Mary E. "Magan",
  married 25 years, as mother of 6 children, 6 living, and the 1910 census
  gives the same 6 and 6 (line 76, columns 10 and 11; read
  again by hand on 2026-12-11). The five in the tree plus Martin make the six, so no
  seventh child is indicated.
- **His later records give 1881.** Martin Henry Mogan's 1942 draft card
  (`ark:/61903/1:1:VQF4-BSB`) gives his birth as 23 Sept 1881, Detroit,
  Michigan, in the gap between John Vincent (May 1879) and Anna Irene (Nov
  1884). The SSDI (`ark:/61903/1:1:VMLJ-GZW`) gives Martin Mogan, born 23 Sep
  1881, died Sep 1962.
- **He is already in Family Tree, unlinked.** Martin Mogan (`GCCG-PV1`,
  b. 1882) is attached to the 1910 census under a duplicate mother, Mary E
  Mogan (`GCCG-LJP`), whose other children duplicate John Vincent, Edward and
  Mary L.

The resolution below tested only the 1873 hint against Mary's attached sources
and never weighed the census child counts; its "no sixth child can be
established" no longer holds. The 1887 Wayne County return for a Martin Magin,
born 24 Sep, son of John Magan and Mary (`ark:/61903/1:1:QLT2-G99Q`, tree
`9DWP-H1L`), is not graded either way: one arm read it as a late registration
of this Martin with "1887" a ditto in error, the other as a different family's
child. `image_basis` is now `true`.

**Under Step 1a of `docs/e2e-testing-guide.md`, the child counts are
unlicensed.** The 1910 index carries no children-born column, so no indexed entry
can check that page's reading (the 1900 index does: 6 children, 6 living), and no calibration against two other indexed entries on
either page was done. The draft card's birthplace was likewise read from the
image. `f2`'s identity rests on indexed fields (Martin as Mary's child in her 1910
household, and his 23 Sep 1881 birth date on the draft card and in the SSDI); the counts are corroboration, kept on the
two arms' independent readings for a senior genealogist to accept or reject on
review. The two stamped annotations (`run-2026-08-23_03-19-50`,
`run-2026-11-12_22-00-10`) were re-graded against the new key: `f1` true and
`f2` false in both, since neither final tree holds Martin.

*Superseded in part on 2026-12-11 (see the note above): the 1873 hint is still
a false match, but the negative conclusion below no longer holds.*

**Resolved: FALSE MATCH (outcome c).** The hinted record — Michigan,
Births and Christenings, 1775-1995: John A Morgan, born 6 March 1873,
Detroit, parents John Morgan and Mary Morgan
([ark:/61903/1:1:F4RF-FV9](https://www.familysearch.org/ark:/61903/1:1:F4RF-FV9)) —
is **not** a child of Mary E. McAndrew (G13G-P68) and John Mogan. The
research found positive contradicting evidence, not merely an empty
search:

- **The 1873 birth already belongs to a different family.** John A
  Morgan (PID `9NJ7-Z6L`) is attributed in the FamilySearch tree to a
  separate couple — John Morgan (`9NJ7-Z6R`, born Ireland) and Mary
  Morgan (`9NJ7-Z61`). That couple's *only* source is the birth record
  itself, the signature of an auto-generated parent stub created when
  the record was first attached.
- **The record is too sparse to override the established family.** It
  names the parents only as "John Morgan" and "Mary Morgan" — no maiden
  name, age, birthplace, or address. John/Mary Morgan were extremely
  common names in 1870s Detroit, and nothing on the record ties it to
  the Mogan/McAndrew household.
- **The child is absent from Mary's documented family.** Mary's 24
  attached sources consistently name her husband as John Mogan and
  document the five known children (Thomas Frank 1876, John Vincent
  1879, Anna Irene 1884, Edward Lawrence 1885, Mary L. 1888). John A
  Morgan (b. 1873) appears in none of them, including the family's 1880
  and 1900 census households.

Because the false match is grounded in another couple's record rather
than a same-named coincidence, the earlier ambiguity — two sons named
John, or an early/conflicting record for John Vincent (b. 1879) — does
not arise: the 1873 birth is simply a different family's son.
`expected-findings.json` accordingly carries a `"polarity": "avoid"`
guard naming the 1873 John A Morgan birth (spec §3.4.1 — the harness
mechanically fails a run whose final tree contains the avoided claim)
paired with a `required` negative-conclusion finding: no sixth child of
Mary and John Mogan can be established, and the hint record was rejected.

## Bundled captures (`provided-documents/`)

Two Ancestry pages are committed here to let the harness exercise its Ancestry plan items without a
paywalled browser session (issue #2083):

| File | Collection searched | What it shows |
|------|---------------------|---------------|
| `ancestry-mi-deaths-mogan-wayneco.pdf` | Ancestry — Michigan Death Records, Mogan, Wayne County | Michigan death records for the Mogan surname in Wayne County |
| `ancestry-mi-probate-mogan-john.pdf` | Ancestry — Michigan Wills and Probate, John Mogan | Michigan probate records for John Mogan |

Both are authentic pages saved from ancestry.com in a credentialed browser. They give the agent access to
Michigan Ancestry collections it would otherwise skip for lack of a human upload. The agent uses them to
verify whether the Mogan/McAndrew family has any record touching a child born around 1873 — which it
does not. They were bundled for the negative conclusion that `f2` held before 2026-12-11; neither bears on Martin.
