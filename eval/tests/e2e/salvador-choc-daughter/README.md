# Salvador Choc — a daughter, Antonia, baptised in 1877 at San Pedro Carchá, Guatemala

**Source PID:** `MGDD-CB5`
**Salvador Choc is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) The hint batch lists this person under PID `9CB3-PVT`, which FamilySearch now resolves to `MGDD-CB5`. The tree carries an undated Death fact and no birth. Son of Salvador and Candelaria Cal. He has three wives in the tree. Petrona Ba (christened 1867) married him at San Pedro Carchá on 9 August 1871, and the marriage entries and Victoriano's 1888 birth registration index her as Petrona Choc. Petrona Xol (christened 1842) is the mother of Dominga, christened at San Pedro Carchá on 13 December 1875. Inocenta Choc is the mother of Pedro, whose death was registered in 1881. The tree's children are a tangle: Catarina, born 1838, sits as both his daughter and Petrona Ba's mother, and Candelaria, christened 1870, is linked to two mothers. No Antonia is attached.

## Research question

> What children did Salvador Choc of San Pedro Carchá, Alta Verapaz, Guatemala, and his wife Petrona Ba (also recorded as Petrona Choc), who married there on 9 August 1871, have in the 1870s?

## What was removed from the starting tree

**Nothing.** This is a *record-hint* fixture, a different genre from the
strip-based fixtures: the expected answer never appeared in the
FamilySearch tree. The starting tree is the live snapshot as-is
(captured 2026-10-20, PID `MGDD-CB5` with relatives). Nothing was
stripped (`"genre": "record-hint"` in `fixture.json`):
`starting-tree.gedcomx.json` is the snapshot as-is (written by
`strip --none`), and `unstripped-tree.gedcomx.json` is committed
identical to it so `snapshot --check` can audit upstream drift.
`validate` enforces the equality and skips the presence mirror
(the record-hint genre in `docs/specs/e2e-test-spec.md`).

## Expected difficulty

hard — see "Notes for reviewers" below for the reviewer's read on
match strength.

## Notes for reviewers

**Resolved 2026-10-31 (issue #3636): the hint is a true match.** The baptism register page image confirms Antonia is a genuine daughter of Salvador Choc and Petrona Choc. `expected-findings.json` records the image-verified birth date (15 August 1877) and baptism date (29 October 1877); the FamilySearch index's "1581" birth year is an indexing error.

**Retrieval and image reading.** The index entry was retrieved via `dev/try-record-read.ts` (`ark:/61903/1:1:XS7R-WRSY`). The page image (`ark:/61903/3:1:3QHJ-M745-8H2G`, image 149 of 407 in the San Pedro Carchá June 1877–August 1878 register) was read by hand on familysearch.org. The identity judgement is the genealogist's.

**The indexing error.** The FamilySearch index keys the birth year as "1581". The baptism date (29 October 1877) and parents (Salvador Choc and Petrona Choc) are consistent across the index and the image, confirming the birth year of "1581" is an indexing error for 1877 (1581 is also the first year cited in the collection title).

**The identity question.** The concern was whether this could be a different Salvador Choc married to a different Petrona Choc — the name is common in San Pedro Carchá. The discriminating evidence: (1) the mother on the image is "Petrona Choc", matching the name under which the 9 August 1871 marriage entries and Victoriano's 1888 birth registration index her; (2) an 1877 birth sits squarely within the couple's 1871–1888 documented reproductive span; (3) none of Salvador's nine children in the starting tree is an Antonia (the nine are Catarina, Candelaria Choc Xol, Candelaria, Dominga, Victoriano, two Pedros, Juan and Salvador Choc Xol), so this is not a re-index of anything already attached. Petrona Xol (MGDD-Z43) is excluded as the mother: the 1875 baptism entry for Dominga names her mother under her own surname "Petrona Mª Xol", not "Petrona Choc". The godparents (Manuel Tiul, Mª Santos) do not match those on Dominga's 1875 baptism (Andrés and Vicenta), so they give no link to Petrona Xol.

**A second child: Pedro, 1873 (added 2026-12-14, comparison test #5143).** Both arms of the comparison run found a son the key did not list, and both read his entry on the page image. The baptism register image (`ark:/61903/3:1:3QHN-L7WV-93WY`, image 343 of 401) reads: on 13 October 1873 the cura baptised Pedro, born "el veinticinco de Ju…", h. l. of **Salvador Choc and Petrona Choc**, godparents Manuel Tiul and Seferina Chub, signed Rafael J. Echeverría. The month is cut off at the binding, so the page gives June or July; finding f2 records both. The mother's surname is written "Choc" in the same hand as the father's, not Coc or Xol. Two indexes carry the entry: `ark:/61903/1:1:FL7S-B8V` (Guatemala, Baptisms, 1730-1917, both parents Choc) and `ark:/61903/1:1:X9CV-ZQ6R` (Catholic Church Records, birth misindexed as "1525"). Retrieval was tool-assisted (`dev/try-record-read.ts`); the image was read by the genealogist on familysearch.org. Pedro is not attached in the starting tree: its two Pedros are linked to Inocenta Choc (`GG1G-XRK`), and `GG1P-M4T` died in 1881 with his mother registered as Inocente Choc, so neither is identified with this child. Supporting the grouping, the entry just above Pedro's on the same page baptises Tomás, son of Victoriano Choc (the 1871 bride's father's name) and Dolores Bó, with godparents Manuel Tiul and Mª Santos Tec, the pair who later sponsored Antonia.

**Findings.** Linking Antonia (f1) and Pedro (f2) to GG1G-697 (Petrona Ba / Petrona Choc, the 9 August 1871 bride) is accepted; linking either to MGDD-Z43 (Petrona Xol) is wrong. There is no avoid guard.

**Age note on GG1G-697.** GG1G-697 carries a christening date of 14 July 1867, which would make her 10 years old at Antonia's birth in 1877; the profile is likely conflated with a younger Petrona Baa. Naming GG1G-697 as the mother makes this note more needed, not less: an agent that links Antonia to that profile will meet the age problem.

**Image reading licensed (calibration).** Because the date and parentage readings rested on the page image, two other indexed entries on the same image were read and compared to the FamilySearch index: (1) **Mª Santos Cual**, daughter of Domingo Cual and Albina Cual; and (2) **Catalina Quim**, daughter of Santiago Quim and Mª Santos Caes. Both matched the index on child name, father, mother, so the reading of the target entry is licensed for birth date and parentage (`image_basis: true`).
