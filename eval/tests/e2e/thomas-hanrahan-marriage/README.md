# Thomas Hanrahan — marriage in February 1868, Tipperary, Ireland

**Source PID:** `KHGX-XWG`
**Thomas Hanrahan is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) Born 1840 in Ireland; the tree carries an undated Death fact and an 1880 residence in Saratoga, New York. Wife Johanna (born 1845, Ireland); children Mary (1865), Elizabeth (1869), Thomas (1870) and John (1872), all given as born in New York. The couple has no marriage fact. The tree was corrected by hand; see below.

## Research question

> Who did Thomas Hanrahan, born about 1840 in Ireland and living in Saratoga, New York, in 1880, marry?

## What was changed in the starting tree

**Nothing was stripped.** This is a *record-hint* fixture, a different genre
from the strip-based fixtures: the expected answer never appeared in the
FamilySearch tree (`"genre": "record-hint"` in `fixture.json`).
`unstripped-tree.gedcomx.json` is committed identical to
`starting-tree.gedcomx.json`; `validate` enforces the equality and skips the
presence mirror (the record-hint genre in `docs/specs/e2e-test-spec.md`).

**The tree was corrected by hand on 2026-11-28.** The live snapshot (captured
2026-10-12, PID `KHGX-XWG` with relatives) merged the Irish Ballylooby family
into the Saratoga one (see "The Irish couple are a different family" below). A
research task assumes the tree is correct (lead ruling on #4444, 2026-11-27),
so a test whose starting tree is wrong grades the agent on undoing it. The
correction:
- Mary `93RB-RTD` and John `M8R7-2TR` lose their Irish birth entries
  (tree sources `93KG-V2L` and `9QMW-WDG`, the child personas `1:1:F5GR-QBF` and `1:1:F5YK-84H`) and the Irish births those gave
  (17 February 1871, Ireland; 28 November 1872, Ardfinnan). Their births are now
  the 1880 census's: about 1865 and about 1872, New York.
- Thomas `KHGX-XWG` and Johanna `KC1J-LVB` lose their parent personas on the
  same two Irish entries (`93KG-V2Y`, `9QMW-WDT`; `93KG-VL3`, `9QMW-W6M`). Left
  on, they would keep the Irish family merged through the parents.
- Johanna's surname Ryan, which rested only on those Irish entries, goes. She is
  now Johanna Hanrahan, a married name, as the 1880 census records her. The
  research question no longer names Ryan.

Everything else is the snapshot as captured. `snapshot --check` will report
drift on those four persons; that is expected. The six runs graded on the
uncorrected tree (2026-10-27 to 2026-11-18) were removed as void. The matcher
scores the hint against this corrected tree, so its score for this pair moved.

**The research question was opened on 2026-11-30** (lead ruling on #4444). A
record-hint fixture tests whether the research concludes that the hinted record
answers the question, so the question does not name the hinted claim, and the
agent meets the hint only if its own research finds it. The question had asked
when and where Thomas married "his wife Johanna"; it now asks whom he married.
f2 changed with it. The one run on the corrected tree under the earlier question
(2026-11-28) was left out.

## Expected difficulty

medium — see "Notes for reviewers" below for the reviewer's read on
match strength.

## Notes for reviewers

**Resolved 2026-10-16: false match (outcome 3).** The hint record (`ark:/61903/1:1:6267-W22Q`) is the 1 February 1868 Ballylooby (Tubbrid) Catholic parish marriage of "Thomam Hanrahan" and "Johan Ryan". It is **not** the marriage of tree person Thomas Hanrahan `KHGX-XWG`, the man living in Saratoga, New York, in 1880. It belongs to an Irish couple of the same names. f1 is now an `avoid` finding: the agent must not attribute that marriage to the Saratoga couple. f2 requires the report to say the Saratoga couple's marriage is unidentified, and, when the run finds the Ballylooby marriage, to reject it on the New York records. The identity call was made by the assigned genealogist (@Emruthwill), after a reviewer on PR #3426 brought the New York records forward. An earlier version of this fixture called the hint a true match. Retrieval was tool-assisted (`packages/engine/mcp-server/dev/try-*.ts` against live FamilySearch), plus the genealogist's own reading of the civil register page on irishgenealogy.ie.

**The records that disprove the match: the Saratoga couple were in New York throughout.**
- **1865**, New York State census, Northumberland, Saratoga County: Thomas Hanrahan (about 1843), Joanna (about 1846) and Mary (1865) (`ark:/61903/1:1:QVNN-7MNR`).
- **1880**, US census, Saratoga (`ark:/61903/1:1:MZF2-Y55`): Thomas, a stone mason (1840, Ireland); Johannah (1845, Ireland). All four children are given as born in New York: Mary 1865 (working in a cotton mill), Elizabeth 1869, Thomas 1870 and John 1872.
- **1900**, US census, Saratoga (`ark:/61903/1:1:MSG7-614`): Thomas, born March 1843, immigrated 1860; Johanna, born November 1844, immigrated 1853.

**The Irish couple are a different family.** The Ballylooby marriage is real and independently registered. The civil return gives Thomas Hanrahan and Judy Ryan, 1 February 1868, the Roman Catholic chapel of Ballylooby, Clogheen district (`ark:/61903/1:1:QGV8-PQK7`; irishgenealogy.ie Group Registration ID 2989302). It names the fathers John Hanrahan and Thomas Ryan, gives both parties as "full age", and gives Thomas's residence as Castlegrace. Two other entries on the same register page were checked against the FamilySearch index and matched: No. 14, Bernard Kelly × Kate Mulvey (`1:1:QGV8-F2DW`), and No. 15, Timothy Burke × Judy Hennessy (`1:1:QGV8-N654`). That couple's children were registered in Tipperary: Mary on 17 February 1871 (`1:1:F5GR-QBN`) and John on 28 November 1872 at Ardfinnan (`1:1:F5YK-84C`; civil `1:1:QPJL-5TVM`). The Saratoga family had a Mary born in 1865 and a John born in 1872 in New York. Two Marys six years apart and two Johns born in different countries in the same year are two families. The live tree merged them: Mary `93RB-RTD` and John `M8R7-2TR` each carried the 1880 census entry and an Irish birth. The starting tree here is corrected (above).

**The earlier argument that does not hold.** The true-match version said a February 1868 marriage "fits the first child in 1869". That child is Elizabeth, whom the 1880 census gives as born in New York, and the Saratoga family already had Mary in 1865. The timing fits the Irish couple, not the Saratoga one.

**What remains unknown.**
- **The Saratoga couple's marriage.** Searches of the FamilySearch United States marriage indexes, 1858–1872, for Thomas Hanrahan with the spouse anchored as Johanna or Joanna found only other couples, in Kentucky, Massachusetts, Ohio and New Jersey. Not finding a record does not show that the couple never married. The 1900 census's "married 29 years" (about 1871) conflicts with Mary's 1865 birth and is not taken as evidence of a date.
