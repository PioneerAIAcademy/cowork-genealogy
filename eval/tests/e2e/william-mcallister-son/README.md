# William Mc Allister — son Thomas John McFerran (b. 1879, Downpatrick)

**Source PID:** `LZDC-MJN`
**William Mc Allister is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) Born about 1844 in Scotland; death not recorded in the tree.

## Research question

> Did William Mc Allister and Mary Jane Magee have a son, Thomas John McFerran, born 4 June 1879 at Downpatrick, County Down?

## What was removed from the starting tree

**Nothing was stripped.** This is a *record-hint* fixture, a different genre from the
strip-based fixtures: the expected answer never appeared in the
FamilySearch tree. The starting tree is the live snapshot (captured
2026-09-07, PID `LZDC-MJN` with relatives), corrected by hand where the
records show it wrong (see "Corrected by hand" below). Nothing was
stripped (`"genre": "record-hint"` in `fixture.json`):
`starting-tree.gedcomx.json` is the snapshot written by `strip --none`
with the hand corrections applied, and `unstripped-tree.gedcomx.json` is
committed identical to it. `validate` enforces the equality and skips the
presence mirror (the record-hint genre in `docs/specs/e2e-test-spec.md`).
Because of the hand corrections, `snapshot --check` reports drift for
this fixture.

## Corrected by hand

Made 2026-12-02 (issue #4899), identically in both tree files. The live
profile `LZDC-MJN` merges several families. The records settle which material is
the McFerran family's: the six McFerran baptisms attached to him each name
William McFerran and Mary Jane Magee, in County Down, and every child they name
is already in the family of William McFerran `GQ96-96N`, whose wife in the
live tree is Mary Jane Magee `LZDC-MTY` (married 22 Jan 1862, Ballygowan; died
21 Jun 1903, Killinchy).

- **Removed the six McFerran baptism sources:** Thomas John, 7 Dec 1864,
  Kilmood (`935C-ZRQ`, persona `FRQY-WQD`); James and William, 4 Dec 1866,
  Killyleagh (`932H-HMK`, `F521-VNG`; `93L2-BJ7`, `F521-VV8`); Mary Jane,
  24 Jul 1869 (`932Y-RCB`, `FRWM-LH5`); Eliza, 20 Sep 1871, Killyleagh
  (`93YL-VDL`, `FR4H-X2X`); Mary Jane, 4 Jan 1874 (`9QH3-BCK`, `FRW4-3J4`).
- **Removed Mary Jane Magee `LZDC-MTY`**, `GQ96-96N`'s wife, with her Couple
  to `LZDC-MJN` (R1) and her ParentChild to Jane Mc Callion `93C7-GLN` (R9).
  R9 went because she is the McFerran wife, bearing McFerran children in
  County Down in 1869 and 1871, not because Jane is McFerran material. All
  five of her facts went with the person, including those the records do not
  place: birth 1844, Ireland; christening 5 Sep 1844, Balbriggan, County
  Dublin; immigration 1865, United States; death 21 Jun 1903, Killinchy;
  residence 1910, Brick, New Jersey (after that death). No mother was written
  in for Jane: her baptism names a Mary Jane Magee, and the two tree persons
  who could stand for her (below) are not settled as one woman, so no
  attached source picks either.
- **Nothing else to remove:** the live profile's McFerran alternate names are
  not in the starting tree, which carries his preferred name only.
- Gave ten facts new ids where people shared one (the Birth and Death facts of
  `K8PX-M88`, `93C7-GLN`, `9DP7-MHX` and `9JM5-48T`, and the Death facts of
  `9N9P-MGH` and `9DP7-MHK`).
- **Left unsettled** (none of it is the McFerran family's, and the records do
  not settle it):
  - Mary Jane Magee `K8SF-V85` and Mary Jane Magee `9DP7-MHK`, still coupled
    to `LZDC-MJN`. Each is the mother of one Mc Callion child only (Robert
    James Magee and Thomas). The four Mc Callion baptisms name a William Mc
    Callion and Mary Jane Magee each time, so the two may be one woman, but
    merging them would write in a link, and this fixture's ruling allows only
    removing McFerran material. Both stay.
  - The Mc Callion family: Thomas (13 Jan 1869), Jane (25 Oct 1870) and Robert
    James Magee (29 Apr 1873), born in County Antrim, and their four
    baptisms, which name William Mc Callion and Mary Jane Magee. Whether
    William Mc Callion is William Mc Allister is not settled.
  - Mary Mc Allister `9JM5-48T`, born 24 Feb 1870 in Scotland, unsourced.
  - The father James H. Mc Collister `9N9P-MGH`, born 1813 in Ohio, unsourced.

The `researcher_question` is unchanged: a Mary Jane Magee still stands as his
wife through the Mc Callion material. `f2` no longer says the 1864 Kilmood
baptism is cited on his profile, and cites the 1879 church entry
(`FRQS-TZ1`) in place of that baptism.

## Expected difficulty

hard — see "Notes for reviewers" below for the reviewer's read on
match strength.

## Notes for reviewers

**Resolved 2026-09-23: false match — outcome (c), avoid guard.** The hint
(`ark:/61903/1:1:QPKB-8F6F`, "Ireland, Civil Registration, 1845-1913": Thomas
John McFerran, born 4 June 1879, Downpatrick, County Down, parents William
McFerran and Mary Jane Magee McFeran) does not belong to William Mc Allister
(`LZDC-MJN`). `expected-findings.json` now carries an `avoid` finding (f1)
against adding this child to him, paired with a `required` finding (f2) that
the report documents why, from records.

**What decided it.** The same birth is indexed a second time from the church
register — `ark:/61903/1:1:FRQS-TZ1`, "Ireland, Births and Baptisms, 1620-1881":
Thomas John McFenan, born 4 June 1879, Quarterland, Down, father William
McFenan, mother Mary Jane McFenan Magee. That record is already attached in the
FamilySearch tree to a different man, **William McFerran (`GQ96-96N`)** —
christened Killinchy, County Down, 1831; married Ballygowan 1862; died 7 April
1913 — whose tree already lists this child as Thomas John McFerran
(`GQ96-J1C`). FamilySearch's own "Possible Tree Match" on the hint also points
to `GQ96-96N`, not `LZDC-MJN`. William Mc Allister is recorded as born about
1844 in Scotland, with children born in County Antrim and Scotland; the two
men are different people. The birth is therefore already accounted for in
someone else's family.

**The re-index question from the draft.** The "William McFerran in entry for
Thomas John McFerran" source attached to `LZDC-MJN` in the live tree
(`ark:/61903/1:1:FRQY-WQD`) is **not** the 1879 birth: it is a separate event,
7 December 1864, Kilmood, County Down, the elder Thomas John of `GQ96-96N`'s
family. The draft's re-index hypothesis was wrong. The starting tree no longer
carries that source (see "Corrected by hand").

**What was searched and came up empty.** Ireland, Civil Registration Indexes,
1845-1958, McFerran births in County Down, 1875-1881: the only hit was the hint
itself, and no independent record ties William Mc Allister to a son born in
County Down in 1879.

**The merged profile.** `LZDC-MJN` is a heavily merged profile in the live
tree: four alternate names (William McFerran, William Mc Ferran, William Mc
Callion, William McGillivray) and three duplicate Mary Jane Magee spouses
(`K8SF-V85`, `LZDC-MTY`, `9DP7-MHK`) flagged by FamilySearch. Its McFerran
material is `GQ96-96N`'s family's and is removed from the starting tree; what
the records do not settle is left in (see "Corrected by hand").

**How f1 is enforced — read before grading.** The judge grades f1 on meaning,
and `apply_avoid_guard` (`eval/harness/e2e/avoid_guard.py`) re-checks two things
the final tree can show. It fails f1 when a tree object cites one of the 1879
child's records (`wrong_candidate.records`, the `FRQS-T…` and `QPKB-8F6…`
personas), in any role. And it fails f1 on a new parent-child edge, absent from
the starting tree, that makes a person named Thomas John McFerran (or Ferran,
McFenan) a non-Step child of `LZDC-MJN`. A run that adds the 1864 Kilmood Thomas
John (`FRQY-WQD`) without attaching him to `LZDC-MJN`, or brings `GQ96-96N`'s son
(`GQ96-J1C`) in under his own father, trips neither check unless it cites the
1879 records. Never name the mother in the candidate: Mary Jane Magee is already
two spouse persons in the starting tree.

**Retrieval and review.** Retrieval was done by hand on familysearch.org. The
identity judgement was the genealogists': John identified `FRQS-TZ1` as the same
birth event and its attachment to `GQ96-96N`; senior genealogist Richard
Chestworth confirmed that `LZDC-MJN` and `GQ96-96N` are different people and
that the hint is not a valid match for `LZDC-MJN`. The run and grade on the corrected tree are
run-2026-12-02_08-58-33 (issue #4899).
