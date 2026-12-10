# Muck Mátyás — second son named András (b. 1881)

**Source PID:** `97M5-6H8`
**Mátyás Muck is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) Born
25 August 1844, Bikács, Tolna, Hungary; died 31 December 1921, Bikács, Tolna, Hungary.

## Research question

> Did Mátyás Muck and his first wife Erzsébet Wolf of Bikács, Tolna, Hungary have a second son named András, baptized about 1881, after their first son András died in infancy in 1873?

## What was removed from the starting tree

**Nothing.** This is a *record-hint* fixture, a different genre from the
strip-based fixtures: the expected answer never appeared in the
FamilySearch tree. The starting tree is the live snapshot as-is
(captured 2026-07-24, PID `97M5-6H8` with relatives). Nothing was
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

**Resolved: true match (2026-07-31).** This fixture came from a hint batch (`filtered-list-samples.csv` row 19, flag `adds_son`, confidence 3) in which roughly half the hint records are false matches; this one holds up, but only after resolving a genuine identity conflict and an image-navigation trap — see below. The hint record — FamilySearch derivative index ARK `1:1:VJRW-GQR` / `1:1:VJRW-GQY` (`GQR` is the father-person node within it) — points to entry #44 in "Hungary, Reformed Church Christenings, 1624-1895," a baptism naming child **András Muck**, father **Mátyás Muck** (occupation "földmíves," farmer), and mother **Erzsébet Farkas**. "Farkas" is the literal Hungarian translation of "Wolf," a specific and distinctive linguistic clue tying this entry to Erzsébet **Wolf**, Mátyás's first wife (married 1866, until her death in 1900). The entry's own handwritten date is **19 October 1881 (christened 22 October)** and its place is **Bikács**, house 37 — Mátyás Muck's own birth and death village, and the father's stated occupation (farmer) matches his profile too. The record states the family's faith as **Evangelical**, despite being cataloged in FamilySearch's "Reformed Church Christenings" collection — evidently a mixed-denomination register, not evidence of a different family. Godparents named: Spiegel Gergely & Blaser Erzsébet, and Wurm Pál (farmer) & Mart Éva. Wurm Pál and Mart Éva also stood at the 1873 baptism of the first András and the 1879 baptism of his brother Mátyás, and all three children were born at Bikács house 37.

**Corrected 2026-12-10 (comparison test #5126): the year is 1881, not 1887.** FamilySearch's derivative index gives the place as **Bogyiszló** (the entry itself says Bikács — Bogyiszló is the parish seat, of which Bikács is a filial congregation), but its year, 1881, is right. The image `ark:/61903/3:1:9392-9ZVZ-X` (image 113 of DGS 004707850) now opens straight onto the page that holds entry #44: entries 36–47, September to November. Every year cell on that page is written "188" plus a final 1 with a long looped stroke, which an earlier pass read as a 7. Three things fix the year as 1881: the same looped 1 heads every entry on the page; entry #38's death remark reads "meghalt Okt 4én 881", a death in October 1881; and the neighbouring images on the film are the 1881 marriages (images 115–116), the 1881 deaths (image 119) and the 1882 deaths (images 127–129). The index also carries the full date (EVENT_DATE "22 Oct 1881"), line 44 and image 113. Both arms of comparison test #5126 read entry #44 as 19/22 October 1881, independently.

**Identity conflict, resolved:** two automated re-reads of the image, plus a re-read of the neighboring 1873 entry for comparison, returned the father's given name as "Mihály" rather than "Mátyás," and one read mangled the surname into something closer to "Mench." This was resolved in favor of **Mátyás** by comparing letterforms against unambiguous "Mátyás" instances by the same scribe elsewhere on the same page, plus an independent instance in the couple's already-sourced 1874 baptism of daughter Éva — both matching entry #44's rendering. A same-village "Muck Mihály" household is real but is a different family. Automated OCR/image-reading passes on this record were unreliable in more than one way (identity misreads, and the image-index navigation trap above) — a careful direct read of the correctly-disambiguated image is what actually settled both.

The tree already has a son named **András Muck**, born 5 February 1873 and died 1 April 1873 (in infancy); a previously-unattached Reformed Church christening record for that same 1873 András (ARK `1:1:VJRW-KJZ`, same collection, same parents' names, same place) independently corroborates that this record set belongs to this exact family. Taken together, the family named a second son András after the one who died in infancy — the same necronym pattern documented in the committed `heinrich-dewus-children-death` fixture. `expected-findings.json`'s finding matches the original hint transcription's identification; the date (19 October 1881, christened 22 October) and place (Bikács, not Bogyiszló) are read from the entry itself.

**A look-alike couple in the same register.** Mátyás Muck and Erzsébet **Schmidt** had children baptized in Bikács from 1882 to 1895 (Rosina 1882, ARK `1:1:VJRW-J6N`, entry #40; Katalin 1884; Rosina 1886; Erzsébet 1889 and 1895; Mária 1892). They lived at house 46, and their godparents were Muck Mihály and Leidal Rosina. They are a different family: Erzsébet Wolf lived until 1900, and the subject's second marriage was to Erzsébet Stump in 1905.

*(Earlier review passes on this fixture concluded, in turn: a false match describing a father "Mátyás Misch" (a misreading this adjudication also encountered before resolving in favor of Mátyás); a true match dated 1881; and a correction to 1887 that read the looped final 1 of "1881" as a 7. The 1881 reading was restored on 2026-12-10, above.)*

**2026-12-10 — solvable.** The 2026-08-03 note here called this fixture unsolvable because the image ARK opened on a different page. It no longer does: `image_read` on the bare ARK returns the page with entry #44, and both arms of comparison test #5126 reached the answer (MCP through `record_read` then `image_read`; browser through the record page's image link).
