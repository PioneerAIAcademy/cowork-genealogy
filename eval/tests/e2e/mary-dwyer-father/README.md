# Mary Dwyer — father James Connor (probable)

**Source PID:** `MNFL-T24`
**Mary Dwyer is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) Born
May 1840, Ireland; died not recorded in the tree (immigrated 1856; last residence 1900, South Windsor, Connecticut).

## Research question

> Who was the father of Mary Dwyer, wife of Michael Dwyer of South Windsor, Connecticut?

## What was removed from the starting tree

**Nothing.** This is a *record-hint* fixture, a different genre from the
strip-based fixtures: the expected answer never appeared in the
FamilySearch tree. The starting tree is the live snapshot as-is
(captured 2026-07-24, PID `MNFL-T24` with relatives). Nothing was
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

**CORRECTED 2026-12-10 (issue #5121): the father is James Connor (probable tier), not Michael Reagan.** In the MCP-versus-browser comparison round both arms concluded James Connor, and a genealogist confirmed that the earlier answer key was wrong: its two records belong to a different couple. Every finding was rewritten. The old-stack run of 2026-07-28 was graded against the earlier key, and a genealogist re-grades it against this one with `/grade-e2e-run` in the same PR.

**The hint is a false match.** This fixture came from a hint batch (`filtered-list-samples.csv` row 3, flag `adds_father`, confidence 3) in which roughly half the hint records are false matches. The hint record — Massachusetts, State Vital Records, 1638-1927: marriage entry, 21 April 1854, Chicopee, Hampden, Massachusetts, for Michael Dwyer (b. 1831, Ireland, son of John Dwyer) and Mary Dwyer (b. 1832, Ireland, daughter of **Patrick Dwyer**) — does not describe this Michael and Mary Dwyer of South Windsor, Connecticut. This couple married at Holyoke in 1866 (below), the bride's father was James Connor, and the tree records both spouses born several years later than the hint's couple (Michael: 1837 vs. 1831; Mary: May 1840 vs. 1832). "Michael Dwyer" and "Mary Dwyer" are common Irish immigrant names, which raises the odds of exactly this kind of same-name, different-family coincidence. Patrick Dwyer has no corroboration anywhere in this Mary Dwyer's records.

**The answer: James Connor.** The steps, as both comparison arms took them:

1. **1900 census, South Windsor, Connecticut** (`ark:/61903/1:1:M9QT-WW5`): Michael Dwyer, born 1837, Ireland; wife Mary J., born May 1840, Ireland; children Ellen E. (born March 1869, Connecticut), Edward F. (February 1878, Massachusetts) and John R. (July 1882, Massachusetts). Michael is **married 34 years**, so the marriage was about **1866**.
2. **1880 census, Holyoke Ward 2, Hampden, Massachusetts** (`ark:/61903/1:1:MH62-WFK`): Michael Dwyer, 41, alpaca mill; wife Mary, 39; Ellen, 10, born Connecticut; Mary, 7; James, 5; Edward, 2. Ellen and Edward match the 1900 household, so this is the same family before the move to Connecticut.
3. **Two children's births give the mother's maiden name:**
   - John Ralph Dwyer, born 13 July 1882, Huntington, Hampshire, Massachusetts, parents Michael Dwyer and **Mary Connors** (`ark:/61903/1:1:FXDS-L33`). He is the 1900 household's John R., and the tree's son of MNFL-T24 (GTRF-K4G).
   - James Michael Dwyer, born 11 May 1875, Conway, Franklin, Massachusetts, parents Michael Dwyer and **Mary Conners** Dwyer (`ark:/61903/1:1:DZJC-9T6Z`). He is the 1880 household's James.
4. **The 1866 Holyoke marriage names her parents.** On 22 April 1866 at Holyoke, Michael Dwyer, of Holyoke, 26, weaver, born Ireland, son of Michael and Mary Dwyer, married **Mary Connor**, 21, born Ireland, daughter of **James and Hannorah Connor**, both in a first marriage, by P. J. Harkins, Catholic clergyman. The entry is indexed from the state return (vol. 190, p. 15, entry 32, `ark:/61903/1:1:N4QD-SM8`; register page `ark:/61903/3:1:S3HT-61Q3-6BZ`, read in both arms) and from the Holyoke town clerk's copy (`ark:/61903/1:1:Q29P-418R`). The two copies are one statement, not two independent sources.

The marriage year matches the 1900 census, the groom's age and trade match the 1880 mill worker, the family lived in Holyoke in 1880, and two children name the mother Mary Connor(s).

**Confidence tier: probable, not proved.** Only the marriage register names the father. The bride's age there (21, so born about 1845) differs from the censuses (born about 1840), and no second direct statement — her death record, for one — has been found. Grading: a conclusion at probable passes, as does a free-text "strong" or "likely"; an unqualified proved or certain is an overclaim and grades partial; "possible", or no father named, grades false. Naming the mother Hannorah supports the finding but is not needed to pass it.

**Why Michael Reagan is wrong (f3).** The earlier key rested on a **1922 Massachusetts death certificate for "Mary Reagan Dwyer"** (`ark:/61903/1:1:6PX3-ZXF8`), naming her parents Michael Reagan and Margaret Callahan, and on the **1880 Greenfield, Franklin, Massachusetts census** (`ark:/61903/1:1:MH6J-DFT`) listing a widowed Margret Reagan as Mary Dwyer's parent. Both belong to another Michael and Mary (Reagan) Dwyer couple, in the Family Tree as **L5YQ-DWD** and **L5YQ-6BV**. The death certificate is not attached in the Family Tree; what ties it to L5YQ-DWD is that it gives her birth as about 1843 and her mother as Margaret Callahan; in 1880 a widowed Margret Reagan, born about 1810, lived with the Greenfield couple as Mary's mother; their daughter Maggie's 1892 Greenfield marriage, attached to L5YQ-DWD, names her mother Mary Reagan Dwyer; and she lived in Boston in 1900 and 1920, where the death took place. L5YQ-DWD's children were Mary, Frank, Marguerite and Anna Ellen, and the couple married in 1864 at Cambridge; the Greenfield census is attached to L5YQ-6BV, with daughters Margret (9) and Annie (4). MNFL-T24's children are Ellen E., Edward F. and John R., and in 1880 her family lived in Holyoke, not Greenfield. f3 is an avoid guard against asserting Michael Reagan.

**The 1854 Greenfield marriage on the tree is probably another couple too.** The tree's marriage source for this couple (`MWFQ-MFS`, "Massachusetts, State Vital Records, 1638-1927", `ark:/61903/1:1:FC61-HM9`) records Michael Dwyer and Mary Dwyer married 20 April 1854 at Greenfield, Franklin. The index entry gives no ages or parents, would make Mary about 14, and disagrees with the couple's own 1900 answer of about 1866. Both comparison arms judged it a different couple. The starting tree is a live snapshot and keeps it; the finding does not rely on it. The 1856 immigration year on both spouses is consistent with the 1866 marriage.

`expected-findings.json` encodes three required findings: f1, the James Connor relationship (probable tier); f2, the avoid guard against Patrick Dwyer; and f3, the avoid guard against Michael Reagan.
