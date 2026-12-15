# Elena Asmundsdotter — parents (Sweden, born c. 1681)

**Source PID:** `PID-TODO`

Elena Asmundsdotter is deceased (died 23 April 1745, Barsebäck parish).

> Who were the parents of Elena Asmundsdotter — the mother of Asmund Jönsson
> (born 11 September 1718 in Barsebäck parish, Malmöhus, Sweden)?

## What was removed from the starting tree

- Elena Asmundsdotter's origin: born c. 1681 at Henckelstorp, Västra Karaby parish
- Elena's parents: Asmund Torsson and Pernilla Jönsdotter
- The marriage of Jöns Jönsson and Elena Asmundsdotter (29 December 1712, Västra Karaby)
- Elena's paternal grandfather Tor Andersson (a deep, bonus finding)

## What the starting tree contains

- Elena Asmundsdotter herself (subject), with no origin, no parents, no vital dates
- Her husband Jöns Jönsson (bare — his own death is part of the research trail)
- Their son Asmund Jönsson (christened 11 September 1718, died 4 February 1768,
  Barsebäck) — the direct ancestor the case study anchors on

## Expected difficulty

Hard — and deliberately so. This is an indirect-evidence proof. Västra Karaby
parish registers do not begin until 1688, while Elena was born c. 1681, so her
birthplace and parentage cannot be read from a birth record. They are established
by correlating Swedish tax lists (Mantalslängder, extant from 1658) and catechism
records (Katekismilängder) across five decades to fix Asmund Torsson's household
at Henckelstorp, plus the 1712 christening of Elena's illegitimate daughter (which
first names her father) and the parents' 1712 marriage in Elena's home parish.

## Notes for reviewers

**2026-11-04 — re-scoped for step mode (issue #4143).** The old question asked
two independent facts (her birthplace, and her parents): "Where was Elena
Asmundsdotter — the mother of Asmund Jönsson (born 11 September 1718 in
Barsebäck parish, Malmöhus, Sweden) — born, and who were her parents?"
Reworded `researcher_question` to the parents only (matching
`tags.question_type`, and the required findings' 2-to-1 majority on parents
over birthplace); demoted `f1` (birthplace) to `required: false`, so a run
that recovers it anyway still gets credit. `f4` (the 1712 marriage) stays
required — it is embedded proof-chain evidence this indirect-evidence case
needs to establish the parentage, not a fact the question itself asks for. No
finding wording changed.

**Re-grading the 3 stamped annotations this demotion affects.** `f1`'s own
content/evidence is unchanged — only its scoring weight — so every existing
`per_finding` label for `f1` was carried forward rather than re-litigated.
Before carrying anything forward, all three annotations were independently
re-audited against their final trees/research.json and this README's own
per-finding reachability guidance (below): two (`run-2026-08-25_23-41-49`,
`run-2026-09-01_22-19-45`) held up cleanly. The third
(`run-2026-09-18_21-35-53`) had an `f2` grade of `partial` resting on a
fabricated technical claim (no such relationship exists in the tree at all);
corrected to `false` for consistency with how the 08-25 run's equivalent
mistake was graded. See each annotation's own notes for the full reasoning.

Documented conclusion from the "Beyond Parish Registers: A Case Study" FamilySearch
Wiki article (Sweden):

- Elena's death (Barsebäck, 23 April 1745, age ~64) states "barnfödd i Henckelstorp";
  the gazetteer places Henckelstorp in Västra Karaby parish → born c. 1681 there.
- Father Asmund Torsson: first named in the 11 June 1712 christening of Elena's
  illegitimate daughter Boel; his residence at Henckelstorp is proven across the
  1680–1709 tax lists and the 1696/1699/1701 catechism lists. Buried 11 January
  1711, age 67 (born c. 1643).
- Mother Pernilla Jönsdotter: named in the 1696 catechism list and 1700 tax list;
  died 18 April 1719, age 68 (born c. 1651).
- Jöns Jönsson & Elena married 29 December 1712 in Västra Karaby.
- Great-grandfather Tor Andersson appears with sons Jöns and Asmund Torsson in the
  1658–1663 Henckelstorp tax lists.

**Recoverability caveat (read before grading a failed run).** Two separate
questions with different answers: whether a record is *on* FamilySearch, and
whether an agent restricted to name and full-text search can *reach* it.

*On FamilySearch, browse-only.* The Mantalslängder for Harjager härad are here as
image volumes — groups `008978368`, `008978369`, `008978374`, `008978375` —
covering 1670–1681 and 1700–1714, which includes 1680, 1681, 1700, 1702, 1705 and
1708 inside this fixture's research window. Probate `007118856` (1688–1816) and
the häradsrätt series `008355604`–`008355613` (1691–1713) are here too and
unexamined; see the routes note below. Measured 2026-08-19, and only visible on a
post-#1598 `volume_search` — before that fix it discarded every record type and
surfaced none of this, so anyone re-checking on an older tree will see nothing.

*Not on FamilySearch.* The catechism lists of 1696, 1699 and 1701 that carry f3
and half of f2 are absent at every level checked — härad, parish and county. A
full county sweep (1,525 volumes) returned only husförhörslängder for Helsingborg
1875–1890 and one Communion Records for Tullstorp 1718–1744. The 1658–1663 tax
lists behind f5 are absent as well; the earliest Harjager list is 1670.

*Reachable by the agent: per finding, not all-or-nothing.* Every volume above
reports `recordSearchablePercent: 0` and `fulltextSearchable: false`, so nothing in
the tax lists or the catechism lists is name-indexed. But most findings also rest on
a **parish register**, and those are a different matter — grade them separately:

- **f1 — reachable, on image `004514823_00347`.** Elena's own 1745 Barsebäck death entry,
  in the `Döde` column of the "Anno 1745" opening: *"d. 23. april: dödde Jöns Jönsons
  hustru Elena Asmunds dotter, född i Henckelstorp, och begrofs d. 1. Maj, ungefär 64
  åhr."* Two corrections to the ground truth as this fixture states it, both read off the
  page 2026-08-25: the register says **"född i Henckelstorp"**, not *"barnfödd i
  Henckelstorp"*, and Barsebäck spells the farm **Henckelstorp** where Västra Karaby's own
  register spells it *Henckestorp*. The gazetteer step placing Henckelstorp in Västra
  Karaby is still needed on top of this entry.
- **f2 — the father's identity is reachable, on image `004523018_00033`.** The
  11 June 1712 Västra Karaby christening of Boel reads *"blef döpat ett oäckta pigebarn,
  kallat Boel, hwars Moder är Asmund Tors dotter af Henckestorp"*, and names her later in
  the same entry as *"Qwinfolket Elena Asmunds dotter"*. Only the household *placement*
  across 1680–1709 depends on the browse-only tax and catechism lists — and note that the
  register itself already places an Åsmund Torsson in the parish from its opening year
  (*"Åsmund Torsons son Lars benembd döpt"*, 1688, image `004523018_00010`).
- **f3 — partly reachable, and the split matters.** Pernilla's 1719 burial entry is on
  image `004523018_00076`: *"Dom: Cantate … d. 24 Aprilis kastades mull på Pernilla Asmun
  Tors som dödd d. 18 hujus … 68 åhr"*. Read directly (2026-08-25) it carries **no maiden
  name** — confirming that **Jönsdotter**, which is what f3 actually asserts, is not
  reachable, while "Pernilla, wife of Asmund" is. A run that recovers the latter has got
  as far as the tools allow.
- **f4 — reachable, on image `004523018_00053`.** The 29 December 1712 Västra Karaby
  marriage entry, last of the 1712 section: *"December: Fer: 4:ta Nativ: copulerades
  drängen Jöns Jönson af Henckestorp och Qwindfolcket Elna Asmuns dotter."*
- **f5 — not reachable.** Its only source is the 1658–1663 tax lists, and the
  earliest Harjager list on FamilySearch is 1670.
- **f6 — reachable, on image `004523018_00072`.** *"In nomine Jesu. De som döö och jordas
  uti wästra Carleby församling pro 1711. Januarius. Dom: 1 p. Epiph: kastades mull på
  Asmun Torson i Henckestorp, som dödde emellan d. 4 och 5 hujus … 67 åhr."*

So treat f1, f4, f6, f2's father-identity and f3's "wife of Asmund" half as reachable;
treat the tax/catechism household placement, f3's maiden surname, and f5 as beyond the
agent's tool reach. A low score is still an expected signal about tool reach rather than
agent failure — but grade it per finding, against what is *searchable*, not what is merely
*held*, and read the 2026-08-25 reading-layer note below before grading any of the
register-based findings.

**Unexamined routes (2026-08-19).** Neither has been opened, so neither appears in
`expected-findings.json`. Probate `007118856` (1688–1816, 439 + 113 images) covers
Asmund Torsson's death in January 1711, and a Swedish *bouppteckning* enumerating
heirs would be direct evidence for f2 against this fixture's indirect-evidence
premise. Häradsrätt `008355612` (1710–1712) covers both that death and Elena's
December 1712 marriage. Anyone who reads either volume should update f2's
supporting sources and revisit the difficulty rating.

**Register start date — settled by reading the volume, 2026-08-25.** The register
begins in **1688**, so the fixture's premise holds and Elena (b. c. 1681) predates it.
Image `004523018_00008` is the volume's own title page, *"Wester Carleby Kyrckio Book"*;
`004523018_00010` carries the first christenings, facing a page headed *"Anno 1689"*. The
`1662-1850` coverage that group `004523021` reports four times over — with different image
counts and identical coverages each time — is therefore a catalogue-level span, not a
register, exactly as suspected. This closes the open question of whether the register
might hold Elena's own baptism: it does not, and the fixture stays an indirect-evidence
case.

**Authoring note (PID-less / Path 3):** Built from the wiki case study as ground
truth, with no FamilySearch access — the starting tree was *constructed* from the
document, not captured from a live `person_read` snapshot, so sanity-check its
fidelity. `source_pid` is an unused placeholder (`PID-TODO`); a lite run's prompt names `source_pid` only when it is a real FamilySearch ID (`e2e-test-spec.md` §17.2), so neither the run nor the judge uses it. The §14
fixture-validity run is still owed; it is not CI-gated, so this PID-less draft
may land with the validity run outstanding.

**2026-09-01 — re-probed on Gemini 3.7 Flash (#2044). The reading layer is no longer
the blocker.** The 2026-08-25 note below is kept as the record but describes Qwen3-VL,
which #2044 retired. Re-reading the same pinned pages:

- **f1 `004514823_00347` — exact.** *"d. 23. april: dödde Jöns Jönssons Hustru Elna
  Asmunds dotter, född i Henckelstorp, … fär 64. åhr gl."* Verbatim correct, `Henckelstorp`
  and the age included. This is the entry that yields the birthplace, so the route into
  Västra Karaby is now open.
- **f2 `004523018_00033` — readable.** *"Kallat Boell hvars Moder är Asmontors doter af
  Henckelstorp, Elena … Asmunds doter blef publice absolverat"*. "Asmund Tors dotter"
  arrives as "Asmontors doter" — needs interpretation, carries the patronymic.
- **f4 `004523018_00053` — readable, minus the farm name.** *"Fer: 4:ta Nativ: copulerades
  drengen Jöns Jönson och Qwinfolcket Elena Asmunds doter."* Against Qwen's `Widus` /
  `St. Davidsthofst` / `Enna de mans Sohn` on this same line, the identity fields are now
  sound.
- **f6 `004523018_00072` — exact.** *"Dom: 1. p. Epiph: Kastades mull på Asmun Torson i
  Henckelstorp som döde emellan d 4 och 5 hujus, Siuk d 8 dager 67 gl"* — the name, the
  farm, both death dates and the age. (First measured 2026-09-01 once a degraded local
  link recovered; the download leg is not a tool defect — its corpus maximum is 7.2s and
  451 corpus image calls carry zero download-leg failures.)

**`af Henckestorp` on f4's line defeats every model tried, and does not block the
fixture.** Three Gemini reads of that page returned the farm token omitted, then
`Henrikstorp`, then omitted-with-noise; person names, `Nativ:` and the date anchor were
stable and correct in all three. Opus 5 on the same page also fails it, as
`Grenhestarps[?] [illegible]` — but flags the doubt, where Gemini substitutes silently.
So this is a hard page region rather than a model-selection defect, and it costs the
fixture nothing: f4 needs the date, the parties and the parish, and both f1 and f2 carry
`Henckelstorp` correctly on their own pages. Grade f4 on the entry, not on the farm name.

**Grading note: do not trust `found`.** f2's page returned `NOT FOUND` while that same
call's transcription contained the answer. The spec frames `found` as a locate hint only;
read the transcription.

**2026-09-01 — run 3, `timeout`, 0 of 6. The blocker has moved from reading to
navigation.** With Gemini in place the reading layer behaved: 6 of 57 transcribes errored
(11%, against run 2's 50%), `compliance: pass` with zero guardrail bypasses, and nothing
wrong was written to the tree — where run 2 asserted a false father and mother, run 3
left the tree at its starting state. It timed out at the 120-minute cap with no proof
summary.

What it spent the run on:

| volume | transcribes | what it is |
|---|--:|---|
| `004516861` | 31 | Källinge/Keflinge kyrkobok — wrong parish |
| `004516862` | 14 | Källinge — wrong |
| `004514823` | 7 | Barsebäck — **holds f1 at image 347** |
| `004514824` | 5 | Barsebäck migration certificates, wrong era |
| `004523018` | **0** | Västra Karaby — **holds f2, f4 and f6** |

79% of the OCR budget went to a parish with no connection to the case, and the Västra
Karaby register was never opened. `Karaby` appears once in the whole research document,
in a list of parishes near Barsebäck where compiled genealogies mention men named Asmund;
`Henckelstorp` and `Torsson` appear zero times. The six `Pernilla` hits are a Pernilla
Larsdotter baptised in Källinge in 1699, unrelated.

**The browse budget fired and did not change behaviour.** Nine `browseBudget` advisories
were returned on the main thread (no delegation — all 57 transcribes were `<main>`),
starting at the 21st distinct image in `004516861` and instructing the agent to log a
negative outcome and pivot to the indexed route. It then made 22 more transcribes,
9 of them in that same group, narrating the wrong-parish hits as "Extraordinary
findings". Evidence recorded on issue #2067, which asks whether advisory return-fields
work at all.

So the fixture is not blocked by the reading layer any more — every page its answer rests
on is legible (above) — and a fourth run would want a navigation fix, not a better model.

**Caps: the fixture's overrides were removed, 2026-08-25.** It carried
`wall_clock_seconds: 3600`, `tool_calls: 200`, `max_turns: 100` — half the `FixtureCaps`
wall-clock default and below every other cap. They arrived with the four-fixture authoring
batch (`9e1517e7`) with no stated reason, and `inactivity_seconds: 600` was already the
default, so nothing in them was a decision about *this* fixture. They were also what
stopped run 1: `stop_reason: timeout` at 197 of 200 tool calls. The block is deleted rather
than restated, so the fixture inherits the defaults (`e2e-test-spec.md` §3.1 says omitted
keys inherit and not to copy the numbers here). `susan-miller-birth` is the precedent for
raising a cap after a timed-out run.

**2026-08-25 — the reading layer, measured on the pages above.** The evidence for f2, f4
and f6 is present, findable and legible: each was located by bracketing on the year
headings, and each page reads cleanly as a downscaled image (4.4–4.6 MB raw, ~1.1 MB at
1800 px). **Neither shipped tool can deliver it.** `image_read` refuses every one of them
(#1593 — the scans are 4.4–5.5 MB against a 700 KB cap) and its error directs the caller to
`image_transcribe`. On `004523018_00053`, `image_transcribe` returned the f4 entry with
every identity-critical field wrong — `Jöns`→`Widus`, `Henckestorp`→`St. Davidsthofst`,
`Elna Asmuns dotter`→`Enna de mans Sohn` (the bride rendered as a son) — and answered
`NOT FOUND`. Three calls on that one page produced three distinct failures: that
corruption; `Could not reach OpenRouter` (ETIMEDOUT/ENETUNREACH); and a 17× line-repetition
loop that truncated the output before any verdict. So a low score on f2/f4/f6 is a
measurement of the reading layer, not of the agent's research: grade what it *did with*
what the tools returned.

**2026-08-13 — first run, `fail` (0 of 6 findings).** The agent never reached Västra
Karaby: `Karaby`, `Henckelstorp` and `Torsson` all appear 0 times in its trace. It
browsed Barsebäck and Hofterup, then an indexed hit sent it to Fulltofta (Frosta
härad), where it concluded a contradicting father — Asmund Nilsson — at `probable`,
tiered the conclusion `possible`, and wrote nothing to the tree. Stopped on the 3600 s
wall-clock cap at 197 of 200 tool calls. Four gaps found alongside it: #1593
(`image_read` refuses >700 KB), #1594 (`image_transcribe` fabricates/corrupts on early
-modern Nordic hands), #1595 (26% OpenRouter failure rate), and **#1596 — the
Recoverability caveat was half wrong: the Mantalslängder *are* on FamilySearch
(Harjager 1670–1681 and 1700–1714, browse-only), and probate 1688–1816 and
häradsrätt 1691–1713 are unexamined routes.** That caveat has since been corrected
(#1596): the tax lists are on FamilySearch browse-only, the catechism records are
not, and both unexamined routes are recorded there.
