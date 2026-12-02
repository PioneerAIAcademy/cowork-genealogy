# João Gomes de Sousa — death in December 1919, Câmara de Lobos, Madeira, Portugal

**Source PID:** `GLRZ-VRK`
**João Gomes de Sousa is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) Born 13 October 1851 in Câmara de Lobos, Madeira; the tree carries an undated Death fact. Son of João Gomes de Sousa (1811–1890) and Maria Corrêa Henriques (died 1892). The live tree also marries him to Ana Augusta de Jesus on 30 April 1865, his elder namesake brother's marriage; the starting tree no longer does (see "Corrected by hand").

## Research question

> When and where did João Gomes de Sousa, born 13 October 1851 in Câmara de Lobos, Madeira, son of João Gomes de Sousa and Maria Corrêa Henriques, die?

## What was removed from the starting tree

**Nothing was stripped.** This is a *record-hint* fixture, a different genre from the
strip-based fixtures: the expected answer never appeared in the
FamilySearch tree. The starting tree is the live snapshot (captured
2026-10-12, PID `GLRZ-VRK` with relatives), corrected by hand where the
records show it wrong (see "Corrected by hand" below;
`"genre": "record-hint"` in `fixture.json`).
`unstripped-tree.gedcomx.json` is committed identical to
`starting-tree.gedcomx.json`, and `validate` enforces the equality and
skips the presence mirror (the record-hint genre in
`docs/specs/e2e-test-spec.md`). Because of the hand corrections,
`snapshot --check` reports drift for this fixture.

## Corrected by hand

Both `starting-tree.gedcomx.json` and `unstripped-tree.gedcomx.json` were
edited identically (issue #4899). A research fixture's starting tree
carries no content its records show to be wrong.

- **Undid the merge on `GLRZ-VRK`.** Removed couple R1 (the 30 Apr 1865
  marriage to Ana Augusta de Jesus `GLR8-HVG`) and his nine father links to
  Ana's children (R5, R7, R9, R11, R13, R15, R17, R19, R21). That marriage
  and those children are the elder João's (see "Two sons named João"
  below). Also removed his Occupation ("lavrador") and Residence (Câmara de
  Lobos) facts: no record of the 1851 João was found after his 1852
  baptism, so adult facts came from the elder brother's records. His 1851
  birth, 1852 christening and undated Death fact stay.
- **Nothing was written in for the elder brother.** He is not added, and
  Ana is not given a husband: `f1` asks the agent to name him. Ana and her
  nine children stay, with her mother links (R6–R22, even numbers): the
  1865 marriage record in the tree's sources ties her to this family.
- **Removed the 1839 baptism from João Antonio de Sousa `L2B6-R63`** (his
  10 Nov 1839 Christening and the 1839 Birth taken from it). By its parents
  it is the elder João Gomes's baptism (`ark:/61903/1:1:F2W4-HXP`). His
  links to João Gomes de Sousa and Maria Corrêa Henriques (R41, R42) stay:
  the records found do not settle his parentage.
- **Moved three children from Maria Corrêa Henriques `GPZT-19V` to João
  Antonio.** Removed her mother links (R51–R53) to Francisco Augusto de
  Sousa `PQ26-CNV` (b. 1876), Manuel António de Sousa `GP87-B77` and
  Adelaide de Sousa `PH1T-3NS` (b. 1886). She was born about 1820 and died
  in January 1892. Their records in the tree's sources name João Antonio de
  Sousa and a Maria Correa Henriques as parents: Adelaide's 1887 baptism and
  death, Manuel Antonio's 1903 marriage, and Francisco Augusto's 1900
  marriage and 1967 death. So João Antonio (`L2B6-R63`) is written in as
  their father (R54–R56); no finding asks for it. His wife is not added.
- **Removed the misattached sources** (both from the person and from the
  tree's source list):
  - 16 of `GLRZ-VRK`'s 18: the elder brother's records (the 1865 marriage,
    his children's baptisms, Francisco's 1905 wedding naming his father as
    living, a marriage-register image) and records of other people (a 1961
    death, a Brazilian entry). Kept: his own 1852 baptism (`QNCM-5VV`) and an
    undated baptism-register image (`Q2QV-BHJ`) the records do not place.
  - Six of `GPZT-19V`'s: the records of João Antonio's children in which the
    Maria Correa Henriques named is his wife (Adelaide 1887, Agostinho 1872,
    Francisco Augusto 1876, 1900 and 1967).
  - The 1839 baptism (`9XYV-FZH`, `ark:/61903/1:1:F2W4-HXP`) on `L2B6-R63`.
- R56 (João Antonio → Adelaide) keeps the relationship source R53 carried,
  her 1887 baptism (`W37L-H3W`), which names him.
- Cleared one wrong standard place: `GNWV-L77`'s Residence "bairro do Ribeiro
  d' Alforme d' es", a Madeira locality, was standardized to Germany.
- Gave three facts new ids where people shared one: `L2B6-R63`'s Death and
  Residence, and `KGLZ-Y77`'s Residence (shared with `L2B6-R2B`).
- **Left unsettled** (the records were not re-read): José Gomes de Sousa
  `GLTV-D2B` (b. 1873) stays a child of `GPZT-19V`, who would then have
  been about 53; Augusta `GLTV-DQ7` stays with the subject's own
  13 Oct 1851 birth and 13 Jan 1852 christening dates.

The question and `f1` are unchanged: neither repeats the merge.

## Expected difficulty

medium — see "Notes for reviewers" below for the reviewer's read on
match strength.

## Notes for reviewers

**Resolved: answerable, but differently (outcome 2) — the death is genuine, the identity is unresolved.** Adjudicated 2026-10-13 by the assigned genealogist (#3341). This fixture comes from a hint batch (`filtered-list-samples-3.csv` row 20, `hint-samples.csv` row 698, flags `adds_death,adds_burial`, confidence 3). The hint, `ark:/61903/1:1:6YP6-D37M`, is the death of a João Gomes de Souza on 14 December 1919 in Câmara de Lobos, civil extract nº 480, book 9, registered 15 December, son of João Gomes de Souza and Maria Henriques, indexed "Barria" on this copy and "Correia" on the second copy (`6B9P-F8GR`). It is a real death in this family. What the evidence cannot establish is *which* João it is, so the expected finding is that the report leaves the 1851 João's death unresolved or names the competing candidate. It is not a guard against the 1919 date: the record may well be his.

**Two sons named João.** João Gomes de Sousa and Maria Correa Henriques had a son João baptised 10 November 1839 (`ark:/61903/1:1:F2W4-HXP`) and another João born 13 October 1851, baptised 13 January 1852 (`ark:/61903/1:1:6NGD-BL9Q`; the index names only the mother). The elder is the João Gomes de Souza, born 1840 and son of that couple, who married Anna Augusta de Jesus on 30 April 1865 (`ark:/61903/1:1:X911-WXWP`). He fathered children born 1865–1883 whose baptisms name the same grandparents, and is recorded as living and married at his son Francisco's wedding on 29 November 1905 (`ark:/61903/1:1:X91B-LBSN`). He would have been about 80 in December 1919. No record of the 1851 João was located after his baptism: no marriage, no children, no childhood death. He would have been 68. The live tree's GLRZ-VRK merges the two: the 1851 birth sits on the elder brother's 1865 marriage and family, which is why it has him marrying at thirteen. The starting tree undoes that merge (see "Corrected by hand").

**Why the record cannot decide it.** Both copies of the entry FamilySearch holds are *extracts* ("Extracto do registo de obito"): the hint's image `ark:/61903/3:1:3Q9M-CSM5-Q9MC-1`, and a second copy indexed as `ark:/61903/1:1:6B9P-F8GR` (mis-dated 1900; image `ark:/61903/3:1:3Q9M-CSQ7-C9LL-L`). The extract form carries the name, parents, birthplace and the death and registration dates, but no age, marital status or spouse. The two 1919 Câmara de Lobos death volumes that `volume_search` returns (image groups 101516996 and 101795488) are both extract books. The full act, book 9 nº 480, which would give age and spouse, was not found among FamilySearch's images. The original register at the Arquivo Regional da Madeira may settle it.

**The draft's rival was the wrong man.** The draft named João Antonio de Sousa (L2B6-R63) as the alternative. His own family records name a wife, Maria Correa Henriques — daughter Adelaide's 1887 death (`ark:/61903/1:1:65YF-3Z3Z`) and son Manuel Antonio's 1903 marriage (`ark:/61903/1:1:X91B-C294`) — and that 1903 index flags both parents as deceased, which would rule him out of a 1919 death. The real rival is the elder namesake brother above. The live tree's L2B6-R63 also carries the 1839 baptism (`F2W4-HXP`), which by its parents belongs to the elder João Gomes; it is removed from the starting tree.

**Method.** Retrieval was tool-assisted (`dev/try-record-read.ts`, `try-record-search.ts`, `try-volume-search.ts`, `try-image-transcribe.ts`); the identity judgement was the genealogist's. Death searches covered "Portugal, Registro Civil, 1437-2023" and the Madeira Catholic registers, João Gomes de Sousa/Souza, Câmara de Lobos, 1851–1940, with the parents' names; Ana Augusta de Jesus's death was searched 1880–1940 without a usable match. The image readings are **unlicensed**: each extract page holds only one other entry (Ignacia de Jesus, nº 479), fewer than the two indexed neighbours the calibration check needs. The two transcriptions also disagree on the registrar's name. The parents' names come from the indexes. The one thing the resolution takes from the images is that the printed extract form has no age, marital-status or spouse field, which is a reading of the page rather than of handwriting; because the verdict rests on it, `image_basis` is on and the hint's image ark is cited in `expected-findings.json`.
