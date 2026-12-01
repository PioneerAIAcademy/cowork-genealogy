# Ignacio Alvarado — infant daughter Angela, buried 1880 at El Carmen, San José

**Source PID:** `K21K-P1C`
**Ignacio Alvarado is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) No vital dates recorded in the tree; of San José, Costa Rica.

## Research question

> Did Ignacio Alvarado and Teodosia Durán of San José, Costa Rica have an infant daughter, Angela, who died and was buried in June 1880?

## What was removed from the starting tree

**Nothing.** This is a *record-hint* fixture, a different genre from the
strip-based fixtures: the expected answer never appeared in the
FamilySearch tree. The starting tree is the live snapshot (captured
2026-09-07, PID `K21K-P1C` with relatives), corrected by hand where the
records show it wrong (see "Corrected by hand" below). Nothing was
stripped (`"genre": "record-hint"` in `fixture.json`):
`starting-tree.gedcomx.json` is the snapshot written by `strip --none`
with the hand corrections applied, and `unstripped-tree.gedcomx.json` is
committed identical to it. `validate` enforces the equality and skips the
presence mirror (the record-hint genre in `docs/specs/e2e-test-spec.md`).
Because of the hand corrections, `snapshot --check` reports drift for
this fixture.

## Corrected by hand

Made 2026-11-30 (issue #4899), identically in both tree files. Both
corrections rest on the proof in "Notes for reviewers" below.

- **Removed `K21K-P18` ("Teodora Durán")**, with its Couple to Ignacio
  `K21K-P1C` (R2) and its ParentChild to María Rosa `K21K-P1H` (R4). She is
  a duplicate of Teodosia `K4JL-NPF`, created from one indexer's misreading
  of the 1889 christening image, which reads Teodosia. She carried no
  sources. No mother was written in for María Rosa in her place: nothing
  attached in the starting tree (it has no sources at all) attests one, so
  María Rosa now has her father only.
- **Removed the 1876 birth year from Teodosia `K4JL-NPF`.** It is unsourced
  and impossible: it would make her no more than three when Angela was
  baptized on 27 Mar 1879. No corrected year was written in, since nothing
  attached attests one. The birth fact's place, San José, is unsourced too
  but nothing contradicts it, so it was left in as unsettled.

The `researcher_question` names Teodosia Durán, which the records support,
so it is unchanged.

## Expected difficulty

hard — see "Notes for reviewers" below for the reviewer's read on
match strength.

## Notes for reviewers

**Resolved: the hint is a true match on the relationship, with a corrected
birth year.** The burial record is the couple's daughter, but she was born in
spring 1879, not 1880, and her surname is Alvarado — not the "Charado" the
index gives.

**What the register actually says.** The burial image behind the hint
(`ark:/61903/3:1:S3HT-63K2-3Z`, San José city burials, p. 297) carries entry
no. 814: *"En la Ciudad de San José, á veinte de Junio de mil ochocientos
ochenta, se dió sepultura Ecca. á Angela Alvarado, hija legitima de Ygnacio
Alvarado y Teodosia Duran, de año y dos meses, murió de Alfericia."* Three
things follow. The parentage is stated outright, so it is not an index
inference. *Hija legitima* means the parents were married. And *de año y dos
meses* — an age in completed years and months, so at least one year two
months and not yet one year three — places her birth between 21 March and
20 April 1879. The "1880" in the hint index
(`ark:/61903/1:1:NQ5N-RXJ`) is the indexer's, not the register's; a second
indexing of the same image (`ark:/61903/1:1:6JPG-ZB6D`) reads the year as 1879
and the surname as "Alvarado Duran". The age phrase was read off the image
rather than taken from the index, and the page supplies its own control: the
same scribe, in the same hand within a few entries, writes *"de año y seis
meses"* at no. 813 (the identical *año y … meses* construction) and *"de dos
años, seis meses"* at no. 810 and *"de dos años"* at no. 817. The two readings
that would overturn the correction are therefore both present on the page for
comparison, and neither resembles no. 814.

**The independent corroboration** is her own baptism:
`ark:/61903/1:1:NQ24-QZQ`, Angela Procesa Maria de las Piedades Alvarado Duran,
27 Mar 1879 at San Vicente Ferrer, daughter of Ygnacio Alvarado and Teodosia
Duran — a different event on a different image
(`ark:/61903/3:1:S3HY-DYZS-JNJ`). That baptism falls inside the window the
burial age defines, so the two records do not merely agree to within a month —
they agree exactly, and together they fix her birth in the week of 21–27 March
1879. She is the only Angela among the couple's children.

**The two Duráns are one woman, and the second name is an indexing error.** The
live tree (and the snapshot, before the hand correction) carries `K4JL-NPF`
(Teodosia Duran, b. 1876) and `K21K-P18`
(Teodora Durán, no dates). `K21K-P1H`'s christening of 5 Jun 1889 is indexed
twice off one image (`ark:/61903/3:1:S3HT-69BQ-SRL`), and the two indexings
disagree: `ark:/61903/1:1:NQV5-DPB` transcribes the mother as Teodora (persona
`NQV5-D5M`), `ark:/61903/1:1:6ZPT-KTZR` as Teodosia (persona `6ZPT-KTZY`). Both
confirmed live on 2026-09-16. **The image settles which is right: it reads
Teodosia.** So "Teodora" is not a variant of her name, it is one indexer's
misreading, and `K21K-P18` exists because that misreading was carried into the
tree.

**Read the image before citing either indexing.** A reader who compares only the
two indexed personas sees a genuine divergence and stops there — which is how an
earlier revision of this section came to report the opposite, that both records
read Teodosia and no divergence existed. That claim was right about the image
and wrong about the indexings, stated in terms of the indexings. Only the image
resolves the two, and neither ark has ever been retrieved by a tool call in any
committed run log for this fixture, so nothing in the corpus can settle it
either.

Two further arguments point the same way and do not depend on the spelling. The
live tree's unsourced 1876 birth year for her is impossible: it would put her at no
more than three when she bore Angela, baptized 27 Mar 1879, which is the record
this fixture's own finding rests on. And `GPH8-7RX` is a Couple with
`K4JL-NPF` — the identical wife PID `K21K-P1C` is married to — which is the
father-identity paragraph below pointing the same way.

The wider claim in the original text, that she is indexed Teodocia, Teodossia,
Teodoria, Todocia, Eudocia, Eudosia, Cerdocia and Tesdosia across this couple's
38 record personas, is **not** reinstated: nobody has opened those personas, and
the two arks above are the only ones verified. Treat it as unchecked.

Two cautions for whoever reads this next. Both PIDs carry **zero attached
sources**, confirmed live on 2026-09-16 and matching the committed snapshot, so
no provenance chain can be traced from either tree person back to an indexing.
And none of the three arks in this paragraph was ever retrieved through a tool:
they appear in no tool call in any run log ever committed for this fixture,
unlike the three arks carrying `f1`, which are all attested in
`run-2026-09-10_14-16-30.json` (a run on the old tree, deleted under issue
#4899; git history keeps it).

**The duplicate was not merged on familysearch.org**, and issue #2513 closed
Not planned rather than doing it: this product reads FamilySearch and never
writes to it. It was removed from this fixture's starting tree by hand
instead (see "Corrected by hand" above).

**The father-identity question, and why it does not weaken the match.** The
hint's father persona (`ark:/61903/1:1:NQ5N-RXV`) matches four tree persons,
and `K21K-P1C` is not the top one: FamilySearch ranks `K2BX-QFF` at confidence
5 / 0.996 and `K21K-P1C` at confidence 3 / 0.745 — which is the "confidence 3"
the sampling CSV recorded. That ranking is an artifact of a bare persona. The
burial entry gives the father a name and nothing else — no dates, no places —
so the matcher has almost nothing to score. All four candidates are duplicate
records of one man, each created from a different indexed entry and carrying
that entry's spelling: `K21K-P1C` (Ignacio Alvarado, holding María Rosa,
chr. 5 Jun 1889), `K2BX-QFF` (Ygnacio Alvarado, Maclovia, chr. 10 Mar 1891),
`K2B4-P75` (Ygnacio Albarado, Oliba Monica, chr. 5 May 1885) and `GPH8-7RX`
(Ignacio Alvarado). `GPH8-7RX` settles it: it is a Couple with **`K4JL-NPF`**,
the identical wife PID `K21K-P1C` is married to — two father records on one
wife record. Alvarado/Albarado and Ignacio/Ygnacio vary from record to record,
and the same burial image yields "Ygnacio" in one indexing (`NQ5N-RXV`) and
"Ignacio" in the other (`6JPG-ZB66`) — the same one-image, two-indexings split
as Teodosia/Teodora above, and the same caution applies: the image decides, not
the index. The link that actually carries weight runs through the tree's own child rather than the
empty father persona: `NQV5-DP1`, the father on María Rosa's 5 Jun 1889 entry,
matches `K21K-P1C` at 0.9999994, and María Rosa is `K21K-P1H`. None of these
duplicates were merged on familysearch.org, for the same reason as the Durán
pair; only `K21K-P1C` is in the starting tree.

**The live tree's 1876 birth year for her is impossible** and does not need the
duplicate to fall. The disproof is the record this finding rests on: a woman
born in 1876 is no more than three when she bears Angela, baptized 27 Mar 1879.
That instance is not a probable identification — it is the finding's own
record. Beyond it, this couple baptizes children at El Carmen in 1881, 1885,
1886, 1889, 1891, 1893 and 1895 and buries infants there in 1880 and 1884; a
woman born in 1876 is four at the first of those burials. An earlier run of
baptisms at San Vicente Ferrer, 1870–1879, is very probably the same couple —
same distinctive "de las Piedades" naming, and the parishes do not overlap in
time — but the refutation holds on the El Carmen records alone. Every date in
the snapshot was unsourced: `sources: []` at the top level and zero
attached sources on all five persons, re-confirmed against the live tree at
adjudication time.

**Review.** Adjudicated by Emruthwill (genealogist), 2026-09-10,
against the register images rather than the index: the burial page
(`ark:/61903/3:1:S3HT-63K2-3Z`, entry 814) for the age phrase and the stated
parentage, the baptism page (`ark:/61903/3:1:S3HY-DYZS-JNJ`) for the 27 Mar 1879
entry, and the christening page (`ark:/61903/3:1:S3HT-69BQ-SRL`) for the single
entry behind both `NQV5-DPB` and `6ZPT-KTZR`.

Second opinion: EdmondOware, 2026-09-12, concurs with outcome 1 — true match on
the relationship. He corrected the birth reading: "about April 1879" postdates
Angela's own 27 Mar 1879 baptism, and an age in completed years and months places
the birth between 21 March and 20 April 1879, so the baptism fixes it in the week
of 21–27 March.

**Searched and empty.** No marriage record for the couple surfaced in "Costa
Rica, registros parroquiales y diocesanos, 1595-2022" (collection `1460016`)
across 1860–1875; the *hija legitima* wording is what establishes the marriage.
No second Angela, and no record placing any other Ignacio Alvarado × Durán
couple in these two parishes in this period.

**Why `f1` changed rather than being kept as drafted.** The draft asserted
"born and buried in 1880" as one claim. The relationship and the 20 June 1880
burial are confirmed; the 1880 birth is not, so the finding states a birth in
the week of 21–27 March 1879, with the age-at-death and baptism as its
warrant. Under §3.4.2 only `link` components score, so the corrected year sits
in `details` as
an identifying detail. The `researcher_question` is unchanged — it is the hint
record's own spelling of the mother's name and stays answerable.

## Changelog

- **2026-09-07** — fixture authored as a `record-hint` draft (`e13a4f2f5`), one of
  30 drawn from `filtered-list-samples-2.csv`. `expected-findings.json` transcribed
  the hint record unverified: a burial of 20 June 1880 at El Carmen for the infant
  "Angela Charado Duran", born 1880, naming Ygnacio Alvarado and Teodosia Duran.
- **2026-09-15** — adjudicated a true match on the relationship, with the birth year
  corrected 1880 to the week of 21–27 March 1879 (#2298, PR #2412). The burial
  register states the parentage outright and gives her age as one year and two
  months, which places the birth between 21 March and 20 April 1879; her own
  baptism of 27 March 1879 falls inside that window. The DRAFT marker was removed,
  which activates `validate_fixture`'s issue-#970 ark check on
  `supporting_sources` from this point on.
- **2026-09-16** — the two-Durán proof in Notes for reviewers was sharpened, and
  the section now separates two layers it used to run together (#2513, closed
  Not planned). The two indexings of the 5 Jun 1889 christening do disagree:
  `NQV5-DPB` transcribes the mother Teodora (`NQV5-D5M`), `6ZPT-KTZR`
  transcribes her Teodosia (`6ZPT-KTZY`), both confirmed live. The **image**
  they share (`S3HT-69BQ-SRL`) reads Teodosia, so "Teodora" is one indexer's
  misreading rather than a variant of her name, and `K21K-P18` carries it
  because that misreading reached the tree. An interim revision of this entry
  reported that both records index Teodosia and that no divergence existed —
  right about the image, wrong about the indexings, and stated in terms of the
  indexings, which is what made it read as false to two reviewers. Two further
  arguments were added that do not depend on the spelling at all: the impossible
  1876 birth year and the `GPH8-7RX` couple link. The wider 38-persona spelling
  sweep remains unverified. Both PIDs carry zero attached sources. The upstream
  merge was declined: this product never writes to FamilySearch, and merging
  would put this fixture in permanent `snapshot --check` DRIFT.
- **2026-11-30** — starting tree corrected by hand (issue #4899): removed the
  duplicate `K21K-P18` with its Couple (R2) and ParentChild (R4), and removed
  Teodosia `K4JL-NPF`'s impossible 1876 birth year, in both tree files.
  A research fixture's starting tree carries no content its records show to be
  wrong. `f1`'s `mother` detail no longer describes the duplicate or the 1876
  year. The run graded on the old tree (`run-2026-09-10_14-16-30`) was deleted.
