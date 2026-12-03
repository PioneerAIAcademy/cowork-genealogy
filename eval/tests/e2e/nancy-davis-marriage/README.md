# Nancy Davis — marriage in May 1868, Newton County, Missouri

**Source PID:** `LJK2-JBH`
**Nancy Davis is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) Born 1837 in Bradley County, Tennessee; the tree carries an undated Death fact. Living in Neosho, Newton County, Missouri in 1850. The starting tree gives her two daughters, Mary (1858) and Sarah (1860) Moreland, both born in Tennessee, and no husband. The live tree couples her to William James Brewer (born 1 January 1844, Waynesboro, Tennessee; died 3 March 1925, Dallas, Texas); the starting tree keeps Brewer but not that couple (see "Corrected by hand").

## Research question

> Was Nancy Davis, born about 1837 in Bradley County, Tennessee, and living in Neosho, Newton County, Missouri in 1850, the Nancy Angeline Davis who married William Bremer on 12 May 1868 in Newton County, Missouri?

## What was removed from the starting tree

This is a *record-hint* fixture, a different genre
from the strip-based fixtures: the expected answer never appeared in the
FamilySearch tree. The starting tree is the live snapshot (captured
2026-10-12, PID `LJK2-JBH` with relatives), corrected by hand where the
records show it wrong (see "Corrected by hand" below). Nothing was
stripped (`"genre": "record-hint"` in `fixture.json`):
`starting-tree.gedcomx.json` is the snapshot written by `strip --none`
with the hand corrections applied, and `unstripped-tree.gedcomx.json` is
committed identical to it. `validate` enforces the equality and skips the
presence mirror (the record-hint genre in `docs/specs/e2e-test-spec.md`).
Because of the hand corrections, `snapshot --check` reports drift for
this fixture.

## Corrected by hand

Made 2026-12-02 (issue #4899), identically in both tree files, from these
records, read on FamilySearch read-only:

- Nancy's 1850 census (`ark:/61903/1:1:MDZF-Q7C`): the household of Thomas J.
  Davis (born 1792, North Carolina) and Elizabeth (born 1793, South Carolina)
  at Neosho, with John (1828), James (1831), Wiley (1835), Sarah (1835), Nancy
  (1837) and Thomas (1844).
- Brewer's 1870 census (`ark:/61903/1:1:MXLB-P95`): Wm J Brewer (born 1842),
  wife Nancy A. (born 1853, Missouri) and Cora (born 1868, Missouri).
- Elizabeth Glenn `275B-KK6`'s 1850 and 1860 censuses
  (`ark:/61903/1:1:MDZS-VXV`, `ark:/61903/1:1:MHZX-9MR`): Elizabeth, born
  1813, the wife in a different household, Thomas Davis's in Barry County.
- Phillip R. Davis `L87M-R9M`'s 1850 census (`ark:/61903/1:1:MDZF-QQ8`): born
  1825, Tennessee, in his own household at Neosho.

What was removed:

- **The Couple of Nancy `LJK2-JBH` and William James Brewer `LJK2-81K`** (R1).
  Brewer's wife was born about 1853 in Missouri; Nancy was born about 1837.
- **Brewer's ParentChild links to Mary (R10) and Sarah (R12) Moreland.** They
  rest on the wrong Couple. Brewer, born 1842–1844, would have been 14 to 18
  at their births, and his 1870 household holds only his wife and Cora.
- **Elizabeth Glenn `275B-KK6`'s ParentChild to Phillip Rayburn Davis
  `L87M-R9M`** (R27). She was born in 1813 and he in 1824 or 1825.
Brewer `LJK2-81K` stays in the tree, unlinked, with his 17 sources: his
censuses, the 1868 marriage index entries, his death records, and his
children's records that name him. No record shows him or them wrong.

Nothing was written in: no husband for Nancy, and no replacement mother for
Phillip (Elizabeth Owen `G72T-F1D` stays his mother, R41).

Separately, 27 facts got new ids where people shared one.

**Left unsettled** (the records read do not settle it):

- Mary and Sarah Moreland, unsourced, stay Nancy's daughters. Their father is
  not in the tree.
- Nancy's parents. The tree gives her five: Thomas Jefferson Davis
  `G72T-RGR`, Elizabeth Glenn `275B-KK6`, Elizabeth Owen `G72T-F1D`, Thomas
  Davis `LDJC-6D2` and Rebecca Nix `KD1X-LX5`. It merges two Thomas Davis
  households, Neosho (Thomas J., born 1792, and Elizabeth, born 1793) and Barry
  County (Thomas, born 1795, and Elizabeth Glenn, born 1813), and their
  children. The 1850 census does not state relationships, so none of these
  links is removed, including Elizabeth Glenn as Nancy's mother.
- John C. Davis `LJK2-NC6` (born 1828) as Elizabeth Glenn's son: she would
  have been 15.

The question no longer presumes that she married Brewer: it asks whether she
was the 1868 bride. `f1` and `f2` no longer say the tree links her to him, and
still require the agent to show that the 1868 bride is a different woman.

## Expected difficulty

medium — see "Notes for reviewers" below for the reviewer's read on
match strength.

## Notes for reviewers

**Resolved: OUTCOME 2 (the answer is something else — the live tree links the
wrong woman to Brewer).** The hint is a real 1868 marriage, but it does not belong to
the tree person `LJK2-JBH`. **`LJK2-JBH` and Brewer's actual wife are two
distinct people**; the hint is a **false match** for `LJK2-JBH`, and the correct
person is identifiable. The findings reward recovering that distinction,
following the `adelaida-martinez-mother` precedent (two `required` findings).

**The two people:**

- **`LJK2-JBH` — Nancy Davis, born about 1837 in Tennessee.** Her only own
  source is the 1850 census (`ark:/61903/1:1:MDZF-Q7C`, household of Thomas J.
  Davis at Neosho, Newton County) — the origin of the tree's 1837 Bradley
  County birth. The Moreland daughters on her (Mary 1858, Sarah 1860, both born
  Tennessee) fit this 1837-Tennessee woman and a non-Brewer (Moreland) husband.
  She is **wrongly coupled to William James Brewer** in the live tree (not in
  the starting tree, see "Corrected by hand") and carries no 1853-Missouri
  evidence of her own.
- **Brewer's actual wife — Nancy Angelina Davis (`L8YY-CBX`), born 4 May 1853
  in Missouri.** A distinct, well-sourced tree person who **already holds** the
  12 May 1868 Newton County marriage (bride personas `ark:/61903/1:1:V28T-J7T`,
  `ark:/61903/1:1:6XNV-J1ZQ`), the Brewer children, and her own census personas
  — the 1860 census (`ark:/61903/1:1:MHZ1-XC1`, indexed "Angeline Davis"), the
  1870 census (`ark:/61903/1:1:MXLB-P9R`; Nancy A. b. 1853 Missouri), the 1880
  census (`ark:/61903/1:1:M66Z-BVH`, indexed "Lina Brewer"), and the 1900 census
  (`ark:/61903/1:1:M3L5-BTK`; Nancy A. b. May 1853 Missouri, marriage 1868) —
  plus her 1904 death records (e.g. `ark:/61903/1:1:K3SF-DKR`; she died
  9 January 1904 in Eastland, Texas). Her parents are Phillip Rayburn Davis and
  Mary Ann Ingram, not Thomas J. Davis. (The household/head personas of those
  censuses — e.g. `MXLB-P95` in 1870, `M3L5-BTV` in 1900 — belong to William
  James Brewer, not to Nancy.)

**What decided it (index + census, not the register).** Neither marriage index
(`ark:/61903/1:1:V28T-J7T` / `ark:/61903/1:1:V28T-J7R`,
`ark:/61903/1:1:6XNV-J1Z3`) carries the bride's age or parents. Brewer's
censuses give his wife as born about 1853 in Missouri, and a woman born about
1853 cannot be the Nancy born about 1837 in Tennessee enumerated in the 1850
census — so these are two people. The 1868 marriage and the whole Brewer
household are already attached to `L8YY-CBX`, confirming she — not `LJK2-JBH` —
is Brewer's 1868 bride. This is **not** outcome 1 (the hint is not
`LJK2-JBH`'s) and **not** outcome 3 (the marriage is real and its true owner,
`L8YY-CBX`, is findable).

**The original register entry could not be examined (`image_basis: false`).**
The original 1868 Newton County marriage-register entry — reportedly in
volume 2-A — is unavailable for examination: its FamilySearch page image
(`ark:/61903/3:1:3QS7-998M-Y8G2`, Newton County 1867–1872) returned **HTTP
403** on every authorized fetch (`image_transcribe` with the FamilySearch
token), and that access problem is **not resolved**. No archive or county
office was contacted, so this records only that the image route was
inaccessible — not that the original is lost. **No original-register field was
inspected**, and nothing here claims the register records the bride's age,
parental consent, or any other decisive detail. The identification instead
rests on the marriage **index** (Nancy Angeline Davis and William James
Brewer — also recorded as William Bremer — married 12 May 1868, Newton
County) together with the corroborating **1860, 1870, 1880, and 1900 censuses
and Nancy Angelina Davis's 1904 death records** attached to `L8YY-CBX`, which
identify `L8YY-CBX` (b. ~1853 Missouri) as Brewer's wife rather than
`LJK2-JBH` (b. ~1837 Tennessee). `image_basis` stays **false**, and no Step 1a
image calibration was performed or is relied upon.

**Retrieval** was read-only via the MCP `record_read` and `person_read` tools
(and an `image_transcribe` attempt on the register image, which returned 403)
against live FamilySearch; the identity judgement is the genealogist's.
