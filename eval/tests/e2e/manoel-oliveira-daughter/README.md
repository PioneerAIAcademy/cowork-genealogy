# Manoel Melquiades de Oliveira — additional daughter Josefa (m. 1926)

**Source PID:** `GHJ6-2WV`
**Manoel Melquiades de Oliveira is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) Born
not recorded in the tree; died not recorded in the tree.

## Research question

> Did Manoel Melquiades de Oliveira and his wife Cândida Damasceno de Oliveira of Rio Grande do Norte, Brazil have a daughter named Josefa, married 1926, in addition to their known children Abel and Maria Lila (b. 1901)?

## What was removed from the starting tree

**Nothing.** This is a *record-hint* fixture, a different genre from the
strip-based fixtures: the expected answer never appeared in the
FamilySearch tree. The starting tree is the live snapshot as-is
(captured 2026-07-24, PID `GHJ6-2WV` with relatives). Nothing was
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

**Resolved: not supported (re-resolved 2026-12-11, comparison test #5114).** This fixture was first resolved as a true match. Both arms of comparison test #5114 concluded the opposite, and the evidence below shows the key was wrong. Findings are now an avoid guard (f1: do not make Josefa their daughter) plus a required negative conclusion that names the mismatch (f2).

The hint's only evidence is two FamilySearch index entries, 15 Dec 1924 (ark:/61903/1:1:6XWH-BNG7) and 12 Mar 1926 (ark:/61903/1:1:6XWC-328L). They carry identical names: Elfridio Justino Da Silva, son of João Francisco Ribeiro and Cicera Ribeiro Da Silva, marrying Josefa Dias Da Conceição, daughter of Manuel Melchiades de Oliveira and Candida de Oliveira. Neither linked page shows that marriage:

- **1924 entry → ark:/61903/3:1:3Q9M-CS2Q-7R9X** (film 008162565, "Marriage Records January 1925–October 1926", image 39): the marriage of Luiz Leão and Antonia Amancio de Souza, January 1925. The register opens in January 1925, so it cannot hold a December 1924 marriage.
- **1926 entry → ark:/61903/3:1:3Q9M-CS2Q-7TJC** (page 31): entries No. 128 (José Maria Carneiro and Maria Eufrasina de França) and No. 129, both November 1928.
- **The register itself has no such 1926 marriage.** In the January 1925–October 1926 register on film 008162565, entry No. 35 is dated 6 March 1926 (image 008162565_00713, folio 150) and No. 36 is dated 14 March 1926 (image _00714, folio 151): no marriage was registered on 12 March. The book's alphabetical index, letter E (image _00528), lists ten grooms and no Elfridio; it checks out against the pages (Elzino Teixeira de Souza, folio 184v, is No. 77 of July 1926 on image _00750). The 1924 entry falls before this register opens, in the preceding book, which was not checked.

The index for this register is unreliable around these names. Elfridio Justino Da Silva is indexed as the groom of eight Natal marriages: 5 Jul 1922 (6XWC-97DB), 15 Dec 1924, 12 Mar 1926, 8 Aug 1927 (6XWH-BNGV), 18 Jan 1928 (6XWC-542R), 7 Feb 1929 (6XWC-7RHK), 23 Feb 1929 (6XWC-S75D) and 30 May 1932 (6XWC-M21G). They give him three different sets of parents, and the 1927 and 1928 entries are the same couple (bride Maria Joaquina Da Silva, his parents Honorio and Joana Maria do Nascimento) indexed a year apart, just as the 1924 and 1926 entries are. The known daughter Maria Lila's marriage is likewise indexed three times (1922, 1926, 1931; all three are attached to Manoel on the tree).

The corroboration the first resolution relied on does not hold either. The index entry ark:/61903/1:1:6XWC-DT58 (22 Feb 1925) names Manuel Melchiades de Oliveira and Candida de Oliveira as parents of a groom, Manuel Domingos de Oliveira. His bride there is Leontina Vieira de Jesus (Josefa Leopoldina Cavalcanti is the bride's mother, not the bride, as the first resolution read it), and its linked page (ark:/61903/3:1:3Q9M-CS2Q-7BC9, page 90) shows entries 113–114 of 1925, the first being João Guimarães and Noemi Valente Ramos, not that marriage.

No baptism, death or other record names Josefa Dias Da Conceição as this couple's child; searches with spelling variants (Josefa/Josepha, Manuel/Manoel, Melchiades/Melquiades) return only the two entries above.

This does not prove Manoel and Cândida had no daughter Josefa. It shows the evidence offered for one does not survive a look at the original pages, so a run passes by declining to add her and by saying why. `hint.identity` is `unresolved`: the hinted persona carries this couple's names, but on an index entry that cannot be tied to any page, so it cannot be identified as the tree person.

Retrieval was tool-assisted: the index entries and the Elfridio and Josefa searches were read with the genealogy MCP tools (`record_read`, `record_search`), and the 1924 entry's page image was opened and checked by hand on FamilySearch. The identity judgement is the adjudicator's.

The earlier graded run (`run-2026-07-31_16-26-10`) is kept and was graded again against this key (f1 false, f2 false, proof 1). It is the failure this key guards against: it added Josefa to the tree citing `6XWH-BNG7` and concluded she was probably the couple's daughter, without opening the entry's page image.
