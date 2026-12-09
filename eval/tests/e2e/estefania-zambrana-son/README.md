# Estefania Zambrana — additional son Ricardo (b. 1874)

**Source PID:** `9QTV-KDZ`
**Estefania Zambrana is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.) Born
not recorded in the tree; died not recorded in the tree.

## Research question

> Did Estefania Zambrana and her husband Antonio Beisaga of Cochabamba, Bolivia have a son named Ricardo, baptized 1874, in addition to their two known children (b. 1867 and 1877)?

## What was removed from the starting tree

**Nothing.** This is a *record-hint* fixture, a different genre from the
strip-based fixtures: the expected answer never appeared in the
FamilySearch tree. The starting tree is the live snapshot as-is
(captured 2026-07-24, PID `9QTV-KDZ` with relatives). Nothing was
stripped (`"genre": "record-hint"` in `fixture.json`):
`starting-tree.gedcomx.json` is the snapshot as-is (written by
`strip --none`), and `unstripped-tree.gedcomx.json` is committed
identical to it so `snapshot --check` can audit upstream drift.
`validate` enforces the equality and skips the presence mirror
(spec §3.6).

## Expected difficulty

medium — a true-match adjudication, re-derived from a direct reading of the
original baptism register; see "Notes for reviewers" below for the evidence
that decided it.

## Notes for reviewers

**Re-resolved (2026-12-09, following issue #5079 and a second read by
EdmondOware): TRUE MATCH.** Ricardo was a son of Estefania Zambrana (`9QTV-KDZ`)
and Antonio Beisaga (`9QTV-KD3`), baptized 3 April 1874 in the rectoral parish
of the cathedral of Cochabamba (FamilySearch's browse index labels the
register "Santo Domingo," but the entry text itself names the cathedral
parish). This corrects the issue #857 resolution below, which called it a
false match.

What decided it:
- **Two independent 2026-12-08 research runs** — a comparison test of the
  browser arm (no genealogy tooling at all) against the MCP arm (Genealogy
  Research tools) for issue #5079 — both read the 1874 baptism image directly
  rather than relying on the index, and both reached the same conclusion
  independently.
- **The positive tie the original resolution said was missing.** Ricardo's
  godparents, Santos Mercado and Maria Bascope, are the same pair who stood as
  godparents to the couple's daughter Tomaza twenty months later (28 Dec 1875,
  ark `71W1-TCW2`) — a reuse of godparents typical for siblings in this period
  and parish, and a match that doesn't reduce to the parents' names alone.
- **Everything else already lined up.** The family's residence at
  Calacala/Cala Cala, Ricardo's legitimacy (consistent with the parents' 1870
  marriage, ark `QL7X-YN65`), and his birth spacing between Luis (Aug 1871)
  and Tomaza (Dec 1875) were already noted in the original resolution as
  consistent — they just weren't treated as sufficient without a positive tie,
  which the godparent match supplies.

**Why the original resolution missed this.** Its own "Residual caveat" (see
below) already named the gap: the negative child search that supposedly
accounted for all the couple's children covered only the "Beisaga"/"Beizaga"
(B) spellings, never the hint's "Veizaga" (V) spelling — so "none of their
documented children is a Ricardo" was circular; the 1874 entry is itself a
record of that child, just filed under a spelling the search never checked. The
1908 Sicaya "Ricardo Beisaga" record the original resolution cites (ark
`QGJC-FX3Y`) doesn't bear on the question either way: a different Ricardo, who
would have been 34 in 1908, naming no parents of his own. The original
resolution never claimed it refuted anything, only that it was "the only
Ricardo Beisaga locatable" — which is still true and still irrelevant.

**Ark discrepancy, resolved (verified live, 2026-12-09).** `fixture.json`'s
`hint.persona_ark` (and the original resolution below) cited the 1874 baptism
as ark `QPCP-VQHZ`. Both 2026-12-08 research runs instead transcribed and
cited it as ark `QPCP-VQHH` — independently, with no shared context. Opening
both live: `QPCP-VQHZ` resolves to Estefania Zambrana's own persona within
that same baptism record (the mother's role-index entry), and `QPCP-VQHH`
resolves to Ricardo himself. Both arks are the same underlying record; only
`QPCP-VQHH` is the child's own persona, which is what `hint.persona_ark`
should point to, so `fixture.json` has been corrected to it.

**A prior graded run predates this correction, and its annotation has been
removed.** `eval/runlogs/e2e/estefania-zambrana-son/run-2026-07-28_19-15-45`
was graded under the old (false-match) criteria — its `.ann.json` marked both
findings `true` because the agent left Ricardo unattached, which the old
fixture required. Under the corrected criteria that same outcome (Ricardo
created but never attached to either parent) would fail f1, and the
annotation's `per_finding` keys (`f1`, `f2`) no longer match this fixture's
single corrected finding (`f1`), so `validate_e2e_annotations` fails it as a
structural mismatch ("re-grade or delete"). Since re-grading is a genealogist's
blind call and not one to make retroactively from an old annotation's own
prose, the `.ann.json` was deleted (2026-12-09); the run's `final-tree`,
`final-research` and `run-*.json` files remain as historical record. That
run's own annotation — before removal — independently noted the same spelling
gap this correction is based on: "the agent... the only 'Ricardo Beisaga'
found is a father in a 1908 record with no parent link," with its proof rated
thin "partly for the residual 'Veizaga' (V) spelling coverage gap in the child
search" — the same blind spot, caught a second time. This run needs a fresh
grade under the corrected fixture (or a fresh run, if preferred).

<details>
<summary>Original resolution (issue #857), superseded 2026-12-09</summary>

**Resolved (issue #857): FALSE MATCH — the 1874 Ricardo hint is not proven to belong to this couple.** The hint — Bolivia, Catholic Church Records, 1566-2020: baptism of Ricardo, 3 April 1874, Santo Domingo, Cochabamba, naming parents "Antonio Veizaga" and "Estefania Zambrana" — should **not** be attached to the tree couple Estefania Zambrana (`9QTV-KDZ`) and Antonio Beisaga (`9QTV-KD3`) without a record that positively ties it to them.

What decided it:
- **The couple is real and well-documented.** An 1870 marriage exists (23 March 1870, San José, Cochabamba; ark `QL7X-YN65`; Antonio Beizaga b. 1845 × Estefania Zambrana b. 1848), and the couple had children across 1867–1878: Fructuosa (1867), Luis (1871), Tomaza (1875), Geronimo (1877), Maria de la o (1878). The surname is recorded variantly as Beisaga/Beizaga (betacismo), confirmed by the marriage register itself.
- **But none of their documented children is a Ricardo.** A broad indexed child search (Beisaga and Beizaga spellings) for 1865–1880 returns the five children above and no Ricardo. The only "Ricardo Beisaga" locatable is himself a *father* in a 1908 Sicaya baptism (ark `QGJC-FX3Y`) whose own parents are not named — no link to Antonio + Estefania.
- **A parent-name match alone is not proof.** The 1874 Santo Domingo baptism names parents "Antonio Veizaga" and "Estefania Zambrana," which matches — but with the couple's actual children fully accounted for and none a Ricardo, and no record positively tying the 1874 baptism to them, the additional son is not established.

**Correction to an earlier draft of this note:** a prior version claimed no marriage could be found and rested the verdict on that. That was wrong — the 1870 marriage exists (`QL7X-YN65`). The verdict stands on the corrected basis above: the couple is documented, but the specific 1874 Ricardo is not proven to be their child.

**Residual caveat (for re-derivation).** The hint spells the father "Veizaga" (V); the negative child search covered the "Beisaga"/"Beizaga" (B) spellings, so the absence of Ricardo is strong but not exhaustive of every spelling. The verdict is therefore "not proven → do not attach," not a positive disproof; attaching Ricardo would require reading the 1874 baptism (ark `QPCP-VQHZ`) and positively tying it to this documented couple. Accordingly `expected-findings.json` is a `polarity: "avoid"` guard (do not attach the 1874 Ricardo without a positive tie) paired with a `required` documented-negative-conclusion finding.

</details>
