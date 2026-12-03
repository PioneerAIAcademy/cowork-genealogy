# Katalin, wife of István Banyári — additional son János (b. 1844)

**Source PID:** `LDSJ-SXL`
**Katalin is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) Born
not recorded in the tree; died not recorded in the tree.

## Research question

> Did István Banyári of Kľak, Nová Baňa, Slovakia and his wife Katalin have a son named János, baptized 1 September 1844?

## What was removed from the starting tree

**Nothing was stripped.** This is a *record-hint* fixture, a different genre from the
strip-based fixtures: the expected answer never appeared in the
FamilySearch tree. The starting tree is the live snapshot (captured
2026-07-24, PID `LDSJ-SXL` with relatives), corrected by hand where the
records show it wrong (see "Corrected by hand" below;
`"genre": "record-hint"` in `fixture.json`).
`unstripped-tree.gedcomx.json` is committed identical to
`starting-tree.gedcomx.json`, and `validate` enforces the equality and
skips the presence mirror (spec §3.6).

## Corrected by hand

Both `starting-tree.gedcomx.json` and `unstripped-tree.gedcomx.json` were
edited identically (issue #4899). A research fixture's starting tree
carries no content its records show to be wrong.

- **Removed the surname "Horák" from `LDSJ-SXL`.** It has no source, and
  no Banyári baptism found in the parish names a mother Horák (see "Notes
  for reviewers"). She is now "Katalin" with no surname. Neither Liskovics
  nor Szeget is written in: neither is confirmed as her name.
- **Removed her second husband, István Banyári `GGC7-K79`, and the son
  `GGCQ-1B6` (István Banyári, born 1938 at Mohol, died Dunaújváros)**, with
  their Couple (R1) and ParentChild links (R5, R6). A woman bearing a son
  in 1846 cannot be the mother of one born in 1938. `GGC7-K79` carries no
  dates and no source; in the tree he is that 1938 son's father, so his
  couple with her is the same error (issue #4899 lists both). Nothing in
  the tree sources either man.
- Kept: her husband István Banyári `LDSJ-SX2`, their son István `LDSJ-SXK`
  (christened 15 Apr 1846), and those links.
- The question no longer names "Katalin Horák", in `fixture.json` and
  `starting-research.json`. `f1`–`f3` no longer name her as Horák or
  reason from that surname: `f2` and `f3` now rest on the two baptisms
  naming different mothers (Liskovics in 1844, Szeget in 1846).

- Gave `LDSJ-SX2`'s empty Death fact a new id: it shared
  `ddb21ddf-0042-4808-af3c-5b2e94e08922` with Katalin's.
- **`f1` is `required: false`** (genealogist ruling). The 1844 baptism (János,
  mother Liskovics) and the 1846 baptism (István, mother Szeget) give István
  Banyári's wife two different maiden surnames, which leaves open two István
  Banyári couples in the parish, so linking János to `LDSJ-SX2` specifically
  is an inference, not a record; it is the same doubt that keeps Katalin
  unconfirmed under `f3`. The 1853 baptism is recorded here only by its
  mother (Elisabetha Szeged); its father's name was not needed for the call.

The fixture's slug, `katalin-horak-son`, is unchanged. Because of the hand
corrections, `snapshot --check` reports drift for this fixture.

## Expected difficulty

hard — see "Notes for reviewers" below for the reviewer's read on
match strength.

## Notes for reviewers

These notes were written against the snapshot, which named her "Katalin Horák"; that surname is now removed from the starting tree (see "Corrected by hand").

**Resolved: answerable, but differently.** The baptism event in the hint is real and well-evidenced — this is not a false match on the event itself. What's wrong is narrower and more specific: the tree's claim that **Katalin Horák** is the mother.

**The event (well-evidenced):** János Banyári, baptized 1 September 1844, Kľak, Nová Baňa, exact match on name, date, and place, father named as István Banyári. This part of the hint should be encoded as a father-child relationship (István Banyári → János) at Probable tier.

**The mother (not proved — likely a tree error, not a false match on János himself):** the baptismal record names the mother as Katalin (Káti) Liskovics, not Horák. Rather than stopping there, a live debugging run (see below) checked further and found the tree's own already-accepted son, István (christened 1846, already in the tree as `LDSJ-SXK`), has his own baptismal record — and *it* names the mother as **Katalin Szeget**, a third name. A further parish search turned up yet a third Banyári-family baptism (1853) naming a fourth mother, Elisabetha Szeged. Across every actual primary record found for a Banyári family in this parish and era, **no record anywhere names a mother "Horák."** The tree's "Katalin Horák" is unsourced compiled data, and the more likely explanation is that it is simply incorrect — not that the 1844 hint belongs to some unrelated coincidental family.

Two alternative explanations for the name mismatch were considered and set aside before reaching this conclusion:
- **Could "Káti" be a diminutive of "Katalin"?** Plausibly yes (a standard Hungarian short form) — but this only resolves the given name; the surname question is untouched by it.
- **Could "Horák" be a middle name, with "Liskovics" the real surname?** Doesn't fit 1840s Hungarian/Slovak Catholic church-record naming (one given name, one surname, no middle-name category).

No independent record (e.g., the couple's marriage, which would give Katalin's true maiden name) was found — several search variants for the marriage came back nil, and the marriage register itself is not indexed (though it is a viewable, digitized collection — see below). No birth date exists anywhere for either possible mother to help disambiguate by age.

**Do not resolve the discrepancy by substitution.** Neither "Liskovics" nor "Szeget" is independently confirmed as Katalin's real name — the unsourced "Horák" surname is removed from the starting tree, and she is not renamed to either alternative without further evidence.

**A tool limitation, not an archival gap.** The FamilySearch collection here is index-and-images — the original register pages (and the unindexed marriage register) are viewable by a human; a debugging run's blocked conclusion was only because its automated OCR reader had no API key configured, not because the pages are inaccessible. A manual page-by-page browse of the digitized Kľak parish register, or a run with OCR access, could still resolve which name (if either found so far) is Katalin's real one — that is the concrete next step, not a dead end.
