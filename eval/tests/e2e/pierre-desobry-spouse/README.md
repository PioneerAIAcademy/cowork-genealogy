# Pierre Henri DESOBRY — wife Clemence Sauselle

**Source PID:** `L6L3-BB8`
**Pierre Henri DESOBRY is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) Born
Pecquencourt, Nord, France (baptized 18 September 1774); died 11 October 1849, Aniche, Nord, France.

## Research question

> Who was the wife of Pierre Henri Désobry of Pecquencourt, France?

## What was removed from the starting tree

**Nothing.** This is a *record-hint* fixture, a different genre from the
strip-based fixtures: the expected answer never appeared in the
FamilySearch tree. The starting tree is the live snapshot (captured
2026-07-24, PID `L6L3-BB8` with relatives) with one correction, see
"Corrected by hand" below. Nothing was
stripped (`"genre": "record-hint"` in `fixture.json`):
`starting-tree.gedcomx.json` is the snapshot written by
`strip --none`, so corrected, and `unstripped-tree.gedcomx.json` is committed
identical to it so `snapshot --check` can audit upstream drift.
`validate` enforces the equality and skips the presence mirror
(spec §3.6).

## Expected difficulty

medium — a confirmed true match (spouse + son); see "Notes for reviewers"
below for the corroboration that decided it.

## Notes for reviewers

**2026-11-04 — re-scoped for step mode (issue #4144).** The old question asked
two independent facts (the wife, and son Julien): "Who was the wife of Pierre
Henri Désobry of Pecquencourt, France, and did they have a son named Julien
who died in infancy in 1809?" Reworded `researcher_question` to the wife
only; demoted `f2` (son Julien) to `required: false`, so a run that recovers
it anyway still gets credit. No finding wording changed. This fixture's one
annotation carries no `findings_hash`, so it is grandfathered and needs no
re-grading.

**Resolved (issue #867): TRUE MATCH.** The hint — France, Nord, Parish and Civil Registration, 1524-1893: death registration, 8 September 1809, Pecquencourt, for the infant Julien Désobri, naming parents Pierre Henri Désobri and Clémence Sauselle — establishes **both** findings: Clémence was the wife of Pierre Henri Désobry (`L6L3-BB8`), and Julien was their son, who died in infancy in 1809 at Pecquencourt.

What confirmed it:
- **The wife, across a five-record cluster.** Clémence is recorded with surname variants **Lancelle / Sauselle / Sanselle — all the same woman** — and five records converge to confirm her as Pierre Henri's wife. This is the family's first recorded spouse in the tree.
- **Julien is a genuine son.** The 8 September 1809 Pecquencourt death registration of the infant Julien names both parents (Pierre Henri Désobri + Clémence); his 1808 birth / 1809 death fits neatly between the tree's Philibert (b. 1800) and Jean Baptiste Aimé (b. 1813), in the same parish, with no chronological strain.
- **The couple identity holds.** The record cluster links the child-bearing Pierre Henri (children 1800–1813) to Clémence consistently, so the 1809 Julien belongs to that same couple, not a namesake.

Accordingly `expected-findings.json` keeps both original findings: f1 (wife Clémence Sauselle) and f2 (son Julien, b. 1808, d. 7 Sep 1809, Pecquencourt).

**2026-08-03: corrected f2's cited record (issue #970).** Adding a real ark
surfaced a discrepancy: this fixture's own committed run log
(`eval/runlogs/e2e/pierre-desobry-spouse/run-2026-07-30_19-34-46.final-research.json`)
ran a live indexed search (four query variants, 1808-1850, collection
3216848) for Julien's death registration and found none — the run log notes
that a full-text search of the unindexed Pecquencourt register pages for
1809-1813 was not executed, so the act may simply be unindexed. What the
run did retrieve directly was his birth
registration (Act 53, 5 Sep 1808, `ark:/61903/1:1:8NW1-RP6Z`), with death
in infancy reached at **Probable** tier by inference from the absence of
any later record, not from a located death registration. This note
doesn't overturn the true-match verdict above (Julien is still confirmed
as the couple's son); it corrects what specifically is and isn't directly
documented, since "death registration, 8 Sep 1809" as a citation was not
substantiated by the actual research. f1's citation is now the real
marriage record (28 Apr 1798, `ark:/61903/1:1:8NW5-26T2`, recorded under
the "Lancelle" spelling variant) rather than the unlocated death record.

**2026-12-11 — Julien's death record located; six children and the bride's
parents added (issue #5137).** Both comparison arms (browser and MCP) found f1.
Their runs also reached records the key did not have, so they are added here,
all `required: false`; no counted finding changed. Retrieval was tool-assisted:
each record below was read with the genealogy MCP tool `record_read`.

- **f2 corrected.** The 2026-08-03 note above said Julien's death registration
  was not substantiated, because one run's indexed search did not find it. It
  is indexed: it is this fixture's own hint record (`ark:/61903/1:1:8NWY-9XPZ`
  is the father's persona; Julien's is `ark:/61903/1:1:8NWY-9X2M`) — Julien
  Désobri, died 7 Sep 1809, registered 8 Sep 1809, Pecquencourt, parents Pierre
  Henri Désobri and Clemence Sauselle. f2 now cites it and no longer infers the
  death. His birth was 4 Sep 1808; 5 Sep is the registration date
  (`ark:/61903/1:1:8NW1-RP6Z`).
- **f3–f8, six more children** of Pierre Henri and Clémence, each a
  Pecquencourt civil registration naming both parents: Natalie Joseph (b. 1 Jan
  1799), Maximilien Joseph (b. 21 Apr 1804), Augustin Joseph (b. 9 Jan 1811),
  Louis Clément (b. 16 Sep 1814), Eugénie Renée Charlotte (b. 10 Jul 1816), and
  an infant son whose given name is not indexed (death registration, 18 Jun
  1818). The mother's surname is indexed as Lancelle, Lancette, Lanselle,
  Sanselle and Laucelle.
- **f9, the bride's parents**, Louis Lancelle and Reine Florence Jaspart, from
  the 1798 marriage act, which gives her age as 21.
- **The 1753 baptism** was removed from both trees; see "Corrected by hand".

## Corrected by hand

- **Removed the 7 July 1753 baptism and its source `QGLK-TZT`**
  (`ark:/61903/1:1:8NWP-366Z`) from Pierre Henri (`L6L3-BB8`) in both
  `starting-tree.gedcomx.json` and `unstripped-tree.gedcomx.json`
  (issue #5137). It belongs to an elder brother of the same name: Ubalde
  Joseph Dezoubry and Marie Claire Chartau had three sons named Pierre
  Henri, baptised 7 Jul 1753, buried 18 Jul 1773 aged 11 days
  (`ark:/61903/1:1:8NWL-LB6Z`), and baptised 18 Sep 1774
  (`ark:/61903/1:1:8NWT-XMMM`). The groom was 24 at the 1798 marriage
  (`ark:/61903/1:1:8NW5-26T2`), so he is the 1774 son.
