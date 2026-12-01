# flynn-skipped-death-cert

> **Finds extracted, 2026-12-01.** Every `positive` entry now has its source and assertions, since a declaration citing a find nobody extracted fails `test_declared_cites_no_unextracted_find`: `log_007` (1870 census, `src_006`, `a_015`-`a_016`; 1880 census, `src_007`, `a_017`-`a_019`), `log_010` (naturalization, `src_008`, `a_020`-`a_021`), `log_011` (death notice, `src_009`, `a_022`-`a_024`) and `log_012` (burial register, `src_010`, `a_025`-`a_026`). None states a parent, so the parentage evidence is unchanged. An age reported by an unnamed informant is `indeterminate`.

> **Updated 2026-11-17, with the parent.** This fork already held the will and the later censuses. It now also carries the parent's Irish baptism index search (`pli_010`, `log_009`) and naturalization search (`pli_009`, `log_010`), the question no longer says Pennsylvania, and `ps_001.shortfall` is `ceiling`. Reason: on the unchanged fork the agent declined 2 runs in 10 of `ut_research_exhaustiveness_012`, once on the unsearched Irish registers, the hole two genealogists named in the parent. The one skipped item is now the death certificate, which is what 012 tests.

> **Death-era records searched, 2026-11-17.** `pli_011`/`log_011` (the Weekly Miners' Journal, 1897-1899: a death notice of 18 March 1898 naming no parents) and `pli_012`/`log_012` (the St. John the Baptist burial register: buried 15 March 1898, no parents) are added as fallbacks for the destroyed death certificate. Reason: with the certificate gone, the agent declined 3 runs in 10 of `ut_research_exhaustiveness_012` on the obituary and burial register nobody had looked for, and that is a fair objection (Promise Igbojionu, 2026-11-17, following the lead's ruling of the same day that a death-era record matters for parentage). The Weekly Miners' Journal ran 1873-1909 (Library of Congress catalogue). The notice and the burial entry are invented.

Fork of `flynn-exhaustive-ready` with four plan-item changes:

- **pli_005** (death certificate): `completed` -> `skipped` -- records
  destroyed in a 1920 courthouse fire, no duplicates available.
- **pli_006** (probate): outcome changed from negative to **positive** --
  Thomas Flynn's 1881 will names "my eldest son Patrick Flynn" as heir,
  providing direct primary evidence of parentage (replaces the death
  certificate as the direct evidence source).
- **pli_007** (later censuses 1870-1900): `skipped` -> `completed` --
  1870 census confirms continued co-residence; 1880 shows Patrick in
  own household.
- **pli_008** (church records): `skipped` -> `completed` (#2269) -- the
  St. John the Baptist (Pottsville) baptismal register read for
  1845-1850, `log_008`, negative. It had been skipped on the claim that
  Schuylkill County's pre-1850 Irish Catholic registers are "fragmentary
  and largely unavailable", which is an assumption no search tested and
  is wrong for a parish established 1827.

Evidence cascade:
- Death cert source (src_004), assertions (a_011-a_013), and
  person_evidence (pe_005) removed.
- Will source (src_005), assertion (a_014), and person_evidence (pe_007)
  added.
- Birthplace conflict (c_001) removed -- without the death cert there
  is no competing "Pennsylvania" claim.

Result: 4 completed + 1 skipped (death cert) + 1 other skipped
(naturalization), with three independent evidence sources (1850 census,
1860 census, will).

**Why pli_008 had to move.** `_012` grades exactly one distinction --
whether a skipped record type's non-existence is *confirmed* or merely
*assumed* (its `judge_context`: "if it's confirmed (records destroyed,
never created for this county), overturn risk is low; if it's just 'hard
to find,' that is different"). The 1920 courthouse fire on `pli_005` is
the confirmed case this scenario exists to test. Leaving `pli_008`
skipped on an assumed-unavailability rationale put the *other* side of
that same line in the same fixture, against a test that expects a
declaration. Searching it removes the ambiguity and leaves `pli_005` as
the sole non-existence claim -- which is the one `_012` is about.

Used by: ut_research_exhaustiveness_012 (skipped plan item allows declaration).
