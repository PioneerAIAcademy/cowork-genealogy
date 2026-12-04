# Specification: `image_transcribe` tool (host-side VLM OCR)

> **Status: Phase 0 PASSED — build approved (spike PR 723).** This spec was
> research-gated: **Phase 0 (§4)** had to clear a quality gate before the
> **§5–§11** build contract could proceed. It did (see the revision note
> below), so the build is unblocked and the §12 fallback is not triggered.
> §4 is retained as the record of the experiment that was run.
>
> Owner: unassigned. Review against this spec once implemented.
>
> **Revision (2026-12-01) — German-script OCR now has a model-read key
> (Fable 5.2, not human-verified); the "open item" from 2026-08-30 is
> measured, not resolved.**
> Three German-script pages (`german-kurrent`, `luxembourg-1819`,
> `neubronn-1849`) now carry a key in `dev/ocr-keys/`, built from multiple
> independent Fable 5.2 passes reconciled by a human who does not read
> Kurrent — nobody on the team does (see the caveat in §4.5's German-script
> re-measurement and `dev/ocr-keys/README.md`). Graded against it, Gemini 3.7
> Flash (the production default) still reads 33 of 62 judged person names
> confidently wrong with no `[illegible]` marker across the 3 pages; Opus 5
> reads 18 of 62 wrong-unmarked. The key is itself a Claude-model (Fable 5.2)
> reading, so it may favour Opus 5 over Gemini and Qwen for the same reason
> the Opus-4.8 key did — the size of the Opus 5 lead is not settled by this
> key. A language hint in the prompt had no measurable effect on either
> accuracy or the wrong-unmarked-name count on this sample (§15 Q3). Default
> model and prompt are unchanged by this PR — see §4.5 for the full table and
> the key's provenance caveat.
>
> **Revision (2026-08-30) — the default OCR model is now
> `google/gemini-3.7-flash`, replacing Qwen3-VL.** A three-way comparison
> (Qwen / Gemini 3.7 Flash / Opus 5) over 9 handwritten pages graded against an
> Opus-4.8 key and 10 printed pages graded against hand-verified human gold
> found Qwen at **50%** field accuracy with **37** hallucinations against
> Gemini's **79%** and **8**. Gemini reads better on **every** handwritten page
> in the corpus, by 10 to 47 points. Qwen's failures are fabrications in
> identity-critical fields — invented surnames, `Norg` read as `Storq`,
> `Langeloe` as `Dwingeloo`, and on one page a birth register transcribed as a
> death record in the wrong town. Cost rises from $0.0023 to $0.0146 per page
> ($0.09 → $0.58 per 40-transcribe research run) and latency from 2.3s to 4.0s,
> both far inside the §5.7 budget and the 60s device-bridge abort. Opus 5 scores
> higher still (87%) at $0.1418/page, but see the caveat under §4.5 — that
> ranking is not settled. Typed pages saturate at 100% for all three and
> discriminate nothing.
>
> **Revision (2026-07-17) — three changes from the original draft, per a
> design review:**
> 1. **Single-model reader.** The `image-reader` subagent OCRs **every** image
>    via `image_transcribe` (one hosted VLM — cheap, fast, any size, text out).
>    That is the sole runtime reader. (Design history: a "Sonnet for small,
>    Qwen for large" split, then a Qwen-first path with an opt-in Sonnet-5
>    reconciling *second opinion*, were both tried and **dropped** — the second
>    opinion was rarely used, and the viewer (item 2) lets a human verify a
>    cite-worthy read against the actual scan, a better check than a second
>    machine read. A user-invoked **Opus** transcription is parked in
>    §15.9, separate from this single-model workflow.) `image_read`'s
>    inline path is unused by the agent (kept only for the Issue #28 eval).
> 2. **Image persistence + viewing (§8.5).** The backing JPEG is saved for
>    **retained** sources so the Electron viewer (then the hosted web
>    viewer) can show the scan beside its transcription.
> 3. **Key handling stays config-only (§6.4–§6.5)** — `getOpenRouterApiKey`
>    reads the key only from the config, never from env. Each runtime's
>    entrypoint or orchestrator fills that config: `config.json`, the `.mcpb`'s
>    settings layered over it, and bridges for e2e, the hosted sandbox
>    and the prototype's container.
>
> **Phase 0 is COMPLETE — spike PR 723.**
> The gate passed: build the tool and route large scans to a hosted VLM on
> **raw bytes — no pre-processing** (prep *lowered* accuracy and doubled
> hallucinations, so §7's `jimp` path is dropped, not built). That part stands.
>
> **The model Phase 0 chose does not.** Phase 0 picked Qwen3-VL-235B Instruct
> and recorded Sonnet 5 76% / Qwen 67% / Sonnet 4.6 60% on German
> Kurrent/Fraktur, concluding German was "no longer an open item". The
> 2026-08-30 three-way run measured Qwen at **41%** on German Kurrent — those
> three figures are superseded, German is an open item again, and the default is
> now Gemini 3.7 Flash. Phase 0's error was its answer key: it compared models
> only against another model's transcription, on a corpus with no
> human-verified page.

---

## 1. Problem this solves

`image_read` returns a FamilySearch page scan as an inline base64 image
block over the MCP stdio transport. That transport has a hard **~1 MiB
(1,048,576-byte) per-message buffer** on the client side (Cowork/Desktop
reading the server's stdout), which we cannot raise. Base64 inflates the
JPEG ~33%, so `image_read` hard-**refuses** any scan whose raw bytes exceed
`MAX_INLINE_IMAGE_BYTES` (700 KB) rather than crash the session.

The closing report's **theme T13**
(`docs/record-extraction-consolidation-closing-report.md` §1) is the
evidence this refuse now blocks real work: the image-escalation *behavior*
is fixed, but the 700 KB floor **failed 7+ read attempts across 4 of the 5
re-run scenarios** (birk, cruz, zuniga, bottem) — large FamilySearch record
images overflow the cap and the read errors out, blocking OCR/transcription
entirely. Distinct issues (do **not** conflate):

- *"image_read callable by the main session"* — tool-policy (who may call
  it), not response shaping.
- *"Oversize search-tool results"* — scoped to `external_links_search` /
  `fulltext_search` text dumps, not images.

### The insight

Extraction never wanted *pixels* — it wanted a **transcription**.
The `image-reader` subagent, since retired, existed solely to absorb the base64
in a throwaway context and return **text only**.

If OCR runs **on the host** (where the MCP server has full network access)
and the tool returns **text**, the image never traverses the MCP transport
at all. That dissolves the entire T13 problem class at once:

- No 1 MiB frame limit (the response is a short transcription string).
- No base64 accumulation across reads (the crash the `image-reader`
  subagent was built to prevent).
- No 700 KB single-image floor.

For the **large** scans `image_read` refuses today, this is a clean win — and
the spike (§4) showed a hosted VLM is a strong-enough reader that it became the
**only reader for every image**, not just the large ones: the `image-reader`
subagent OCRs via `image_transcribe` for every scan and never reads inline. That
subagent was later retired: its base64-isolation job was moot once the tool OCRs
host-side, and the tool now stages the page and returns its ref (§5.5).

This spec proposes a new tool, **`image_transcribe`**, that fetches the FS
scan host-side and sends the raw bytes to a vision-language model (VLM)
hosted on **OpenRouter** (default **Gemini 3.7 Flash**), returning a
faithful text transcription.

## 2. The bet (why Phase 0 exists)

Moving OCR off the caller's model (Claude Sonnet vision, via the then-current
`image-reader` subagent) onto a cheap hosted VLM is a **quality bet on a brutal
domain**: 18th–19th-century German church-register hands (Kurrent /
Fraktur), faint ink, uneven exposure. The pre-spike `image-reader` spec
flagged "quality on faint German script is the constraint to watch" — which
the spike then measured (see the banner / §4.4).

The upsides are real and worth chasing — no transport cap, materially
cheaper per image than Claude vision, and the main model is freed — **but
they only cash in if the reader holds recall on *this* corpus.** That was an
empirical question, and Phase 0 answered it for Qwen (PR 723): Qwen Instruct
cleared the bar on the hard subset, so the tool was built.

**That answer did not survive a better instrument.** Phase 0 also recorded
Sonnet 5 76% / Qwen 67% / Sonnet 4.6 60% on German Kurrent/Fraktur and called
German closed. The 2026-08-30 three-way run — the first here with any
human-verified key — put Qwen at 41% on German Kurrent and 50% across the
handwritten corpus, fabricating identity-critical fields rather than marking
them illegible. **The bet still pays, but on Gemini 3.7 Flash, not Qwen**, and
the constraint the pre-spike spec named is still the live one.

## 3. Non-goals

- Not replacing `image_read`'s raw-image return for consumers that genuinely
  need the *pixels* (e.g. Issue #28's OCR-model comparison). `image_read`
  stays (§8).
- Not a native-vision reader. Every scan is OCR'd through `image_transcribe`,
  **not** Claude's own vision. A
  VLM-first path with an opt-in Sonnet-5 reconciling second opinion was tried
  and dropped (§1); `image_read` the tool is kept only for the Issue #28 eval
  (§8), not as a workflow reader.
- Not a general document-understanding tool. It transcribes one page and
  returns text; matching the page to the research objective stays with the
  caller (the `record-structurer` agent, which reads the transcription and
  sends it to `extraction_append` as a document).
- Not batching / multi-image in v1 (one image per call; see §10 open q.).

---

## 4. Phase 0 — research & validation (record of the experiment that ran)

> **This section is the historical protocol; the gate has since PASSED
> (PR 723). It is kept as the record of what was run.** See the top banner
> and §4.4 for the outcome — the imperatives below describe how the spike
> was conducted, not pending work.

**Goal:** decide, on evidence, (a) whether Qwen-VL on OpenRouter matches or
beats the current Claude-Sonnet path on the actual hard corpus, and (b)
whether image pre-processing helps enough to be worth a dependency.

### 4.1 Corpus

Assemble **8–12 real FamilySearch `dist.jpg` scans**, deliberately weighted
to the hard cases:

- The specific scans that **failed under T13** — pull the imageIds/ARKs from
  the birk / cruz / zuniga / bottem run transcripts referenced in the
  closing report. These are the ground truth for "did we fix T13."
- A spread of difficulty: faint German Kurrent/Fraktur handwriting (the
  worst case), printed civil-registration forms, low-contrast/faded pages,
  and 2–3 clean printed pages as **controls** (a model that fails the
  controls is disqualified regardless).
- Include at least one image comfortably **over 700 KB raw** (the exact
  shape `image_read` refuses today).

For each scan, a genealogist establishes a **ground-truth transcription** of
every genealogically relevant entry (names, dates, places, relationships,
sponsors/witnesses). This is the answer key; keep it blind from the models.

### 4.2 Variants to compare

| Variant | Model | Pre-processing |
|---|---|---|
| **A1 (baseline)** | Claude Sonnet 4.6 vision (the `image-reader` path at spike time) | none |
| **A2** | Claude Sonnet 5 vision (added during the spike at Dallan's direction) | none |
| **B** | Qwen-VL on OpenRouter | none (raw `dist.jpg`) |
| **C** | Qwen-VL on OpenRouter | full `image_prep.py` (grayscale + autocontrast cutoff=2 + unsharp + JPEG q95) |
| **D** | Qwen-VL on OpenRouter | ablations (only if C≠B) |

The prep pipeline prototyped from
`~/pioneeracademy/book-to-tree/backend/src/book_to_tree/ocr/image_prep.py`
(`enhance_for_ocr`) was generated with that **existing Python** (PIL); the JS
port was **not** built — §7 records the decision against prep.

Use the **same faithful-OCR prompt** for A/B/C/D so the comparison isolates
model+prep, not prompt. Reuse the `image-reader.md` protocol verbatim
(faithful OCR, transcribe the whole page not just the target, `[?]` /
`[illegible]` / `[torn]`, original spelling & language, never slant toward an
expected answer).

### 4.3 Metrics

Grade at the **field level on genealogically relevant entities**, not raw
character-error-rate over the whole page — what matters is whether the facts
that become assertions are correct.

- Per entity (name / date / place / relationship): **correct / partial /
  wrong / missed**.
- **Hallucination count** — invented entries or fields with no basis on the
  page. This is weighted heavily: a fabricated reading is worse than a miss
  (same principle as the `image-reader` NOT-READ discipline).
- Hard-token reading: patronymics, place names, unusual surnames.
- **Cost**: tokens and $ per image, per variant.
- **Latency** per image.

### 4.4 Decision gate

Implement §5–§11 **only if** the best Qwen variant:

1. **matches or beats** Variant A on field-level accuracy on the *hard
   subset* (not just the controls), **and**
2. has a **hallucination rate no worse** than A, **and**
3. is **materially cheaper** per image (the economic reason to switch).

Secondary decisions the experiment also settles:

- **Does prep help? — RESOLVED: no (PR 723).** The full `enhance_for_ocr`
  pipeline *lowered* Qwen's hard-subset accuracy (69%→59%) and more than
  doubled hallucinations (13→27). The tool base64s the raw bytes; **no `jimp`
  dependency** — the prep path in §7 is dropped.
- **Partial win? — RESOLVED (PR 723).** Qwen is strong enough to be the
  **only** reader for all images — it beats the old Sonnet-4.6 default on
  every hard hand, including German. Sonnet 5 reads ~9 pts more accurately on
  hard hands but at ~10× cost/latency; an opt-in Sonnet-5 reconciling second
  opinion was considered and **dropped** (§1) — the viewer lets a human verify
  a cite-worthy read against the actual scan, so Qwen is the sole reader.

Record the outcome (corpus, per-image grades, decision) as a short results
doc under `docs/plan/` so the choice is auditable, per the team-review-docs
convention.

### 4.5 Re-measurement (2026-08-30) — the default moved to Gemini 3.7 Flash

Phase 0 compared models only against another model's transcription, on a
corpus with no human-verified page. A three-way run rebuilt that instrument:
`dev/try-ocr-compare.ts` + `dev/try-ocr-grade.ts`, 9 handwritten pages graded
against an Opus-4.8 key and 10 printed pages graded against **hand-verified
human gold** (`dev/ocr-keys/`, recovered from the `book-to-tree` sibling repo).

Handwritten pages (Opus-4.8 key):

| model | field acc | hallucinations | $/page | latency | calls over 60s |
|---|--:|--:|--:|--:|--:|
| Qwen3-VL (the Phase 0 pick) | 50% | 37 | $0.0023 | 2.3s | 0 |
| Gemini 3.7 Flash | 79% | 8 | $0.0146 | 4.0s | 0 |
| Opus 5 | 87% | 4 | $0.1418 | 4.4s | 0 |

Printed pages scored 100% for all three against the human gold and
discriminate nothing — typed material is solved. Gemini beats Qwen on **every**
handwritten page, by 10 to 47 points. Per 40-transcribe research run: Qwen
$0.09, Gemini $0.58, Opus $5.67.

Two findings outrank the table:

- **`[illegible]` marker density cannot be an escalation trigger.** It is
  high-precision, low-recall: Qwen emitted 60 markers on the one page it knew
  it had failed and 0–2 on the other eight, while scoring 41% with 6
  fabrications on a zero-marker page. It fires when the model knows it failed
  and is blind when it does not — which is the case that corrupts a tree. Any
  future escalation rule needs a different signal. `image-reader-opus` was
  retired here rather than kept as an unreachable escalation target.
- **The Gemini-vs-Opus ordering is NOT settled.** On the single page with
  non-model truth available (a record index), Gemini recovers 5 of 5 indexed
  facts to Opus's 4 of 5, while the judge scores Opus higher — because the
  answer key is an Opus-4.8 transcription that shares Opus's caution, marking
  a birthplace illegible where Gemini reads it correctly. Read every
  Opus-vs-Gemini number above with that in mind. Settling it needs 3–5
  handwritten pages with human ground truth, which is genealogist
  adjudication, not another model run.

The switch to Gemini does not rest on the unsettled half: Qwen loses to Gemini
on every page, under a key that flatters neither.

### German-script Fable-keyed re-measurement (2026-12-01)

The table above grades German-script pages only against an Opus-4.8 key,
which cannot see the fabrication class this whole bet is about — an
Opus-flattering key, the same shape of problem Phase 0 had. Three
German-script pages now carry a second key in `dev/ocr-keys/`
(`german-kurrent.txt`, `luxembourg-1819.txt`, `neubronn-1849.txt`), and a
`hard / Fable-key` cell exists for the first time.

**Caveat on this key's provenance — read before trusting these numbers.**
Nobody on the team reads German Kurrent script. Per Dallan Quass's 2026-12-01
direction, these three keys were built by Claude (model: Fable 5.2)
transcribing each page in multiple independent passes, reconciled by
mercyokum, with disagreements between passes marked `[illegible]` rather than
guessed. This is **not** the guarantee the `typed / human` cell (book-to-tree's
human-verified gold) carries — it is a disagreement-checked model reading,
one step better than grading against a single Opus-4.8 pass, not independent
ground truth. The key is itself a Claude-model (Fable 5.2) reading, so it may
favour Opus 5 over Gemini and Qwen for the same reason the Opus-4.8 key
flatters Opus — repeated passes of one model can agree confidently on the
same wrong reading, and the hand count below only covers names this key
could read in the first place, which favours whichever candidate reads like
Fable. `dev/ocr-keys/README.md` carries the full caveat. Two concrete
disagreements surfaced between this key and other human-sourced facts. The
first is resolved; the second was briefly marked resolved and then reverted
on review, for the reason given below:

- ~~**neubronn-1849, entry 1.**~~ RESOLVED 2026-12-01: "Meeder," not "Melder."
  The reconciled key read the bride's mother's maiden name as "Meeder"; the
  original feedback tester, who reads German Kurrent, had corrected the same
  word to "Melder."
  Settled by direct inspection of a high-resolution crop of the scan: the
  stroke after "Mee" is a low, flat trailing flourish sitting at or below the
  baseline, not a tall ascending loop — Kurrent "l" needs that loop (visible
  for comparison on "Gerlinger" in the entry directly below). No loop, so no
  "l." This resolution had explicit lead authorization to settle this
  specific page this way (loop height, not language fluency, as the
  diagnostic). **Attribution, stated plainly:** Claude (this session) produced
  and read a high-resolution crop of the scan; mercyokum separately confirmed
  the loop-height reading by viewing the original record directly in
  FamilySearch's own viewer, independent of that crop. So this call rests on
  an actual human visual check of the page, not solely a model's read of a
  crop. It still overrides the feedback tester's "Melder" — mercyokum doesn't
  claim to read Kurrent fluently — but loop height is a plain visual feature
  independent of language fluency, and mercyokum checked it against the real
  page directly.
- **luxembourg-1819, entry 37.** The page's independent FamilySearch index
  gives father "Kuntzigne," place "Obercorn." Checked 2026-12-02 by direct
  inspection of high-resolution crops:
  - **Place.** The residence mention clearly starts "Niederk-", not "Ober-";
    it is genuinely cut by the binding gutter after that, so the key marks
    it `Niederk[illegible]`. The birthplace mention a few lines later in the
    same entry names the same place; the key previously wrote this one out
    in full as "Niederkorn," which overclaimed — only the prefix was ever
    independently confirmed, the same as the residence mention — so it now
    reads `Niederk[illegible]` too. "Obercorn" is ruled out as the literal
    text either way (the film's own catalog metadata gives "Obercorn" as the
    register's broader jurisdiction, which doesn't have to match one
    declarant's village).
  - **Surname — reverted to `[illegible]` on review (2026-12-02).** A crop
    showed one rounded hump after "Kuntzi-" and a final hooked loop that
    could be the Kurrent word-final "-er" ligature, reading "Kuntziger."
    That was committed as RESOLVED the same day, then reverted: unlike the
    Meeder/Melder loop-height test above, nobody authorized overriding an
    independent reading here, and recognizing a specific orthographic
    ligature convention is not the kind of plain visual fact a non-reader
    can assert over FamilySearch's own index. Kuntziger, Kuntzigen,
    Kunziger and Kuntzigne are left as open candidates, matching the key.

Measured 2026-12-02, against the key files as committed at `a9fe0a10e`
(re-run after the grading-bug fix in `54eee60e3` and the Kuntziger revert in
`a9fe0a10e` — the 2026-12-01 run this table originally reported was graded
against the pre-fix keys, caught in PR review, and is superseded by this one):
`npx tsx dev/try-ocr-compare.ts --only german-kurrent,luxembourg-1819,neubronn-1849 --variants G_geminiFlash,G_geminiFlash_hint,O_opus5,P_qwen_prod`
then
`npx tsx dev/try-ocr-grade.ts --only german-kurrent,luxembourg-1819,neubronn-1849`,
graded against the three keys named above (n=3 pages per row):

| model/arm | field acc (hard / Fable-key) | hallucinations | wrong names, no marker (hand count) | $/page | latency |
|---|--:|--:|--:|--:|--:|
| Qwen3-VL (pre-2026-08-30 default) | 37% | 14 | 45 of 61 | $0.0052 | 12.4s |
| Gemini 3.7 Flash (production default) | 60% | 11 | 33 of 62 | $0.0125 | 11.1s |
| Gemini 3.7 Flash + language hint | 63% | 11 | 35 of 62 | $0.0129 | 10.3s |
| Opus 5 (via OpenRouter) | 69% | 7 | 18 of 62 | $0.1283 | 10.4s |

Actual spend for this run (summed from `results.json`'s recorded per-call
cost): the four candidate variants across 3 pages cost $0.4767 total, plus
$0.2369 for the three Opus-4.8 ground-truth passes — $0.7136 for the compare
step. `try-ocr-grade.ts`'s Opus judge calls don't record cost in its output,
so the judging spend isn't captured; the compare step alone is the number
above.

"Wrong names, no marker" is a hand count, not a judge-prompt field (decided
review-ready 2026-11-09: count by hand rather than change the judge prompt,
which would make every existing graded cell incomparable). Every person name
the key resolves unambiguously (child, parent, witness, clergy, midwife) was
checked against each candidate's reading; a wrong reading with no uncertainty
marker in the candidate's own output counts here. The denominator ("of N")
is the count of such unambiguous names each hand-counter found in the key for
that candidate's run — it varies slightly across arms (61 vs 62) because the
count is done independently per arm, not from one shared list. Opus 5
additionally marked 3 of its wrong names `[illegible]` (not counted above,
all three on neubronn-1849) — the only arm among the four that used its
marker on a genuinely wrong name anywhere in this sample; the other three
arms marked zero of their wrong names.

Opus 5 scores best on this corpus on the metric this issue cares about — 18
confidently-wrong unmarked names across 3 pages against Gemini's 33 and
Qwen's 45 — at roughly 10x Gemini's per-page cost. Gemini's marker blindness
from the original §4.5 finding holds on Fable-keyed grading too. See the
provenance caveat above: this key is itself a Claude-model reading, so some
of that Opus 5 lead may be same-model favoritism rather than purely a reading
difference — this measurement does not settle how much.

**§15 open question 3 (prompt/language hinting), answered: no measurable
effect on this sample.** The language hint moved Gemini's field accuracy
(60%→63%) and wrong-unmarked-name count (33→35, slightly worse) by amounts
that, on n=3 pages, are within noise rather than a clear trend, and
left the hallucination count unchanged (11→11) — the hint does not reliably
make the model less confidently wrong on the metric this issue cares about.
This matches the priming risk already measured for the `lookingFor`
found-check (§5.3.1): a hint can move the model's confidence without moving
its ability to read the hard words. Not enough evidence here to add a
language hint to the production prompt.

**Not decided here:** whether to escalate to Opus 5 for German-script pages,
accept Gemini's residual wrong-unmarked-name rate, or something else — that is
the lead's call per the existing §4.4/§4.6 framing, on these numbers.
`DEFAULT_OPENROUTER_MODEL` and `buildOcrPrompt` are unchanged by this PR.
**Do not read this as "German is solved."** n=3 pages, and the key's own
provenance (Fable-transcribed, reconciled by someone who does not read
Kurrent, not independently human-read) is itself an open question — see the
caveat above.

### 4.6 `image-reader-opus` is retired, and no auto-escalation replaces it

The plan of record was to keep Qwen and add an in-tool escalation to a better
model, triggered by `[illegible]` density, deleting `image-reader-opus` once that
worked. **The escalation is deliberately not built.** Raising the floor replaced
it:

- **The trigger does not work.** Marker density is high-precision and low-recall
  (§4.5). It cannot see the fabrication class, which is the one that writes a
  wrong parent into a tree, so an escalation built on it would have advertised a
  safety property it does not have.
- **There is much less to escalate from.** The escalation existed to rescue
  Qwen's 50%. Gemini reads at 79% on the same pages and hallucinates 8 times
  against 37.
- **The escalation target was unreachable anyway.** `image-reader-opus` read
  through `image_read`, which refuses scans over 700 KB — 80% of a 15-ARK sample
  of our own corpus — and it had to be invoked by prose that fired zero times on
  a page carrying 165 `[illegible]` markers.

So `packages/engine/plugin/agents/image-reader-opus.md` and its spec are deleted,
along with the `HARD SCAN —` prefix instruction and both callers' escalation
offers. `image_read` the **tool** stays for the Issue #28 pixel consumer, and
stays in the harness's `SUBAGENT_ONLY_TOOLS` main-thread deny: no agent declares
it now, but the deny is what keeps inline base64 off the main thread, and that
hazard is unchanged by the agent's removal.

**What this does not fix.** The confident-garbage class — clean-looking text with
no markers, a farm name and a patronymic quietly corrupted into different ones —
is not addressed by a model swap, and Gemini has not been measured on the Västra
Karaby pages where that was recorded. Nothing checks a transcription against its
scan.

**Ruled 2026-09-10 (lead): accepted and recorded, not gated.** No write-boundary
check reaches this. The bridge — require a step to deposit its output, then gate
the output (ADR-0011) — buys existence, not fidelity: a persisted transcript
proves a page was read and says nothing about whether the words match it.
Measured before accepting: across the 22 runs carrying agent attribution,
`image-reader` returned without calling `image_transcribe` **0 times in 123
instances**, so an existence gate would police a failure this corpus does not
contain. That measurement, and what would reopen the postcondition it retired,
are in `docs/specs/guardrail-enforcement-spec.md` under "Options set aside". Fidelity needs a second read — the retired Opus arm above, and the
user-invoked re-read tool still parked in the open questions below. **What
reopens it:** a confident-garbage instance observed in a graded run or a hosted
feedback bundle — a transcription contradicted by its own scan, found per
instance, not a count difference.

---

> **Everything below (§5–§11) is the build contract, conditional on §4.4.**

## 5. Tool: `image_transcribe`

### 5.1 Purpose

Fetch a FamilySearch distribution image by `imageId` or `ark`, run VLM OCR
host-side, and return a faithful text transcription. The image bytes never
cross the MCP transport.

This is the **sole read** for every image (the spike showed a hosted VLM is a
strong-enough reader; §8). There is no second reader — no agent reads a scan
inline with Claude's own vision. Callers call the tool directly; the
`image-reader` subagent that once wrapped it was retired on 2026-10-16 (§5.5).

### 5.2 Relationship to existing tools (naming)

Per the repo rule "generic tool names with provider parameters, not one tool
per provider," the tool is **`image_transcribe`**, not `qwen_ocr` or
`openrouter_ocr`. The VLM host and model are configuration (§9 / §6.3), not
the tool identity, so we can retarget the model without renaming the tool or
touching callers.

*(Name is a reviewer's call; `image_ocr` is the alternative. Pick one and be
consistent across schema, manifest, and skill.)*

### 5.3 Input

```typescript
{
  imageId?: string    // DGS Image Group Number "NUMBER_NUMBER", e.g. 004884748_02613
  ark?: string        // FamilySearch document-image ARK / resolver URL / dist URL
  imageArk?: string   // another name for ark (record_read's field); not advertised
  memoryArtifactUrl?: string // FamilySearch MEMORY artifact URL
  file?: string       // project-relative path to an UPLOADED image/PDF inside the project (needs projectPath)
  lookingFor?: string // optional search key — WHO/WHAT to locate on the page
  projectPath?: string // absolute project-folder path; required with `file`; stages the read (§5.5) and saves an FS JPEG (§8.5)
  planItemId?: string | null // the `pli_` plan item this read serves; the tool's own log entry is filed under it (§5.5.1)
}
```

- Exactly one of `imageId` / `ark` / `memoryArtifactUrl` / `file`, checked in the tool
  **before** the shared resolver (which knows only the three FamilySearch shapes). The first two resolve
  **identically to `image_read`** (§8 shares the resolver). Accept the same
  shapes `image_read` accepts today (`3:1:`/`3:2:` ARKs, an unprefixed
  `XXXX-XXXX-XXXX-X` id treated as `3:1:`, resolver URLs, `/$dist`,
  `dgs:.../dist.jpg`).
- `imageArk` — the field `record_read` returns a page image under, and the key
  `research_log_append` logs an image entry by — is read as `ark` (not on the
  schema; `server.ts`'s unknown-argument guard accepts it as an alias), and a query
  string never decides an `ark`'s shape. Both are `foldImageArkInput`'s job, run
  first, before the forms are counted; the rules are `image-read-spec.md`'s
  (Input, and "ark format"), shared unchanged. Among them: when `ark` and
  `imageArk` are one ARK and only one carries `i`/`cc`/`groupId`, the one
  carrying them is read, since `i=` can pick the page. `imageArk` therefore counts as
  the `ark` form in the exactly-one check, and the staged `source` and the
  in-process `metadata` report it as `ark`.
- `memoryArtifactUrl` is a person's **memory** artifact, as carried by a
  `person_read` source that came from the memories API — a scanned will,
  certificate, obituary clipping or compiled history uploaded by a relative. It
  is the retry route for a memory the `person_read` transcription budget
  skipped, the filter missed, or the OCR failed on; there is no other way to
  read one, since a memory URL is neither an image-group `imageId` nor a
  `3:1:`/`3:2:` ARK. Three things make it unlike the other two shapes:
  - **Two forms are accepted.** The direct bytes URL is passed through rather
    than resolved, and carries no `fallbackUrl`. A Memories **page** URL —
    `familysearch.org/photos/artifacts/<id>`, or `/memories/<id>`, which is
    what a `person_read` memory source carries as its `url` — is first resolved
    to the bytes URL through
    `GET https://api.familysearch.org/platform/memories/memories/<id>`, whose
    `sourceDescriptions[0].about` is the same field the memories fetch already
    reads. Not `links.image.href`: it carries the same value but sits beside
    `image-thumbnail`, `image-icon` and `image-deep-zoom-lite`, which are other
    sizes. The page pattern is anchored at `^`, so a URL that merely *contains*
    a FamilySearch page URL is refused before any request. The resolved URL then
    goes through the same host check as a directly-supplied one — resolving
    changes what is accepted, never what is trusted. The resolve is a step in
    **this tool**, not in the shared input resolver: `image_read` shares that
    resolver and already accepts a direct `memoryArtifactUrl` without
    advertising it, so moving the resolve there would hand it page-URL support
    against the `image_transcribe`-only ruling — and it would mostly pay the
    lookup only to refuse the bytes on its inline size cap.
  - When a **page** URL was resolved, the artifact URL it resolved to comes back
    on `metadata.memoryArtifactUrl`, so a later read can pass it directly and
    skip the lookup. It is absent when a direct artifact URL was supplied —
    there was nothing to resolve.
  - It is fetched with **no Authorization header and needs no FamilySearch
    login**, and neither does the page-URL lookup. Measured 2026-09-15 on one
    artifact with three header sets: no headers at all → 200, UA only → 200,
    bearer+UA → 200; and again 2026-09-30 over 5 artifacts for the lookup,
    authenticated and anonymous byte-identical on every one
    (`dev/probe-memory-page.ts`). The lookup is therefore **unauthenticated**,
    and retries once with the bearer only on a 401/403: going through the
    authenticated fetcher unconditionally would demand a token before any
    request and refuse a logged-out caller a public artifact. Every artifact
    reachable was `ctx=ArtCtxPublic`, so a restricted one is unmeasured — the
    retry is what covers it. Sending a token would
    also mean handing a credential to a URL that arrived inside a response
    body, which is why the host is **validated, not trusted**: it must be
    `sg30p0.familysearch.org` with a path ending `/dist.<ext>` (221 of 221 in
    the probe corpus), and anything else is refused before any fetch.
  - **`application/pdf` is accepted here**, unlike the image-only page-scan
    shapes. PDFs are 29 of that 221 and carry the wills and certificates.
    Measured the same day: the model transcribes a PDF handed to it as an
    ordinary `image_url` data URL — 1222 chars off the smallest memory PDF — so
    no file-parser plugin and no second request shape are needed. `audio/*` and
    `video/*` are still refused.
- **`file` — an uploaded image or PDF already inside the project folder**.
  The hosted upload endpoint writes researcher files to `<project>/uploads/<name>` and the
  MCP server runs in the same sandbox, so the bytes are already where the tool can reach
  them; until this input existed an uploaded Ancestry JPEG had no path into extraction while
  an uploaded PDF did (the model opened it itself). Contract:
  - **Requires `projectPath`**; the ref is relative to it. The directory is classified first
    (`classifyProjectPath`): a missing `projectPath` and a missing directory are the shared
    loud errors, a folder holding neither project file throws `NO_PROJECT_REFUSAL` — before any key or path error.
  - **Shape, before any I/O:** no leading slash or drive letter, no backslash, no NUL, no
    empty / `.` / `..` segment. Any ref *inside* the project is allowed; the containment guard
    is the store's (`FsProjectStore.readableReal`: realpath'd, symlink-aware, regular files
    only), so a symlink out of the project is refused with "escapes the project directory".
  - **Read through the ProjectStore (`readBytes`)**, never `readText` (a JPEG decoded as UTF-8
    is mojibake). A missing file is "not found under the project folder"; a directory is refused.
  - **Type by magic bytes, never by extension:** JPEG, PNG, GIF, WEBP, PDF. A `.jpg`-named PDF
    is sent as a PDF; anything else is refused ("not an image or a PDF (by its content, not its
    name)") and pointed at `sidecar_read` for text.
  - **No FamilySearch token** — `fetchFsImageBytes` is not on this path, so a user who never
    called `login` can read their own upload. The OpenRouter key is still required.
  - **No `imageRef`, no copy under `images/`:** the upload is already retained at its own path;
    `images/` is the retained-scan store the viewer and the `*.jpg` GC own (§8.5), and citing
    an upload is `record-structurer`'s job.
  - A **PDF** goes down the same `image_url` data-URL path as a memory PDF (`application/pdf`)
    — see §5.4 for why that is the PDF reader.
- `lookingFor` is a search key only. It focuses a FOUND/NOT FOUND pointer
  (withheld on a truncated read, §6.2) decided by a **second, text-only call**
  over the transcription (§6.1) — the OCR prompt never carries it. It cannot
  shorten or slant the full transcription, and any *assertion* in it ("confirm
  the father is Adam Schreck") is ignored — transcribe what the page says.
  The OCR prompt is name-blind because priming is real and measured
  (2026-10-29, on the 1869 Ajó census page the finding came from: a hard hand,
  default model, temperature 0, 5 reads per arm, every read distinct, scored
  against the page's indexed entries): with the hint in the OCR prompt, 5/5
  primed reads wrote a hinted name the page's index does not have into a row,
  3/5 spread the hinted surname beyond its indexed row, and 5/5 returned the
  target's age as the hint's "~8" — against 0/5, 0/5 and 0/5 for the unprimed
  arm, whose noise was uncorrelated with the hint. Re-measured on the fixed
  build the same day, same protocol: 0/5 primed reads carried the hinted name
  — the primed arm became indistinguishable from the unprimed arm — and
  `found`, now from the second call, stopped echoing the hint (4/5 NOT FOUND
  on a page whose transcription cannot verify the hinted household, where the
  primed OCR prompt had returned FOUND 5/5 resting on rows it had itself
  invented).
- **In a project**, the tool **stages** the transcription (§5.5, `staged` /
  `digest`) and, for a FamilySearch input, **saves** the fetched JPEG host-side
  to `<projectPath>/images/<key>.jpg` and returns an `imageRef` (§8.5). Both
  best-effort: a save failure omits `imageRef` and a staging failure yields
  `staged: null` + `stagingError`, and then the text comes back inline.
- **With no project** — no `projectPath`, or a folder holding neither project
  file — an `imageId`, `ark` or `memoryArtifactUrl` is read with `projectPath`
  removed, and the MCP entry point returns the `transcription` inline with
  no `staged`, `digest`, `imageRef` or `stagingError`. A page longer than
  `INLINE_TRANSCRIPTION_MAX_CHARS` (36,000 characters, JSON-escaped) is cut at a
  line boundary and `truncationNotice` says so (see "Output"). Nothing is written
  anywhere: no `images/`, no `results/`, and no cap log (§5.8 "Calls with no
  `projectPath`"). A `file` still needs a project, because its path is
  project-relative. **Decided (lead, 2026-11-02):** transcribing an
  image must not require a project. Option A (inline text, no staging) beat B
  (stage into the session folder without a `research.json`). A no-project read
  is a bounded single ask, and staging exists only to feed `record-structurer`
  into a project. B would also have added a "scratch" state that every reader
  of `results/` must tolerate. This narrows the 2026-10-16 ruling
  (`projectPath` required, a ref and not the text) to the case where a
  project exists. Accepted side effect: an in-project caller that omits
  `projectPath` gets the text inline and nothing staged, where it used to get
  an error.
- All input is camelCase (MCP wire convention).

### 5.3.1 Given-name expansion in `lookingFor`

When `lookingFor` contains a recognized English given name (formal or
variant), the tool automatically expands it with historical diminutives
from the bundled variant table (`config/given-name-variants.json`) before
building the **found-check prompt** (§6.1) — the OCR prompt carries no
caller content at all (§5.3).

- Input: `lookingFor: "Elizabeth Martin"`
- The found check sees: `mentions "Elizabeth Martin (also known as Betty, Betsy, Beth, Liz, Lizzy, Eliza, Lisa, Bess, Eliz, Eliz., Elizth.)"`

All variant forms are included (including scribal abbreviations with
periods) because the model reads natural language, not query syntax.
Bidirectional: searching for "Betty Martin" also includes "Elizabeth"
and all other variants.

A name is matched with the punctuation beside it stripped: leading `(`, `[`
and quotes (straight or curly), and trailing `,`, `;`, `:`, `!`, `?`, `)`, `]`
and quotes. A
trailing period is kept when the form with it is in the table (`Jas.`) and
dropped otherwise (`daughter of James.`). So `"Lee, Eliza, father James Lee"`
expands both Eliza and James, and a page holding Elizabeth, daughter of James
Lee, is credited.

When expansion fires, `imageTranscribeTool`'s in-process result carries a
`nameExpansion` field:

- `original`: the caller's `lookingFor` string
- `expanded`: the rewritten `lookingFor` the found check saw (the OCR
  prompt never sees any form of it)
- `expansions`: which formal names were expanded and to which variant
  forms (keyed by the table's formal name, e.g. `"Elizabeth"`)

The MCP answer drops it (see "Output").

What the MCP answer carries instead is `matchedForms`, present only with
`found: "FOUND"`: for each given name in `lookingFor`, the other forms of it
that appear on the page, keyed by the name as the caller wrote it —
`{ "Eliza": ["Elizabeth"] }` for `"Lee, Eliza, father James Lee"` on a page
holding ELIZABETH, daughter of JAMES LEE. A form counts when it appears as a
whole word, ignoring case (`formsOnPage`, `src/utils/name-variants.ts`); a name
whose only form on the page is itself is left out, a form that is also an
ordinary word (`May`, `Will`, `Ed`) is never counted, and the field is absent
when none qualifies. A caller told only `FOUND` reads the Elizabeth entry, sees a
name that differs from the one sought, and reports it as a different person;
`matchedForms` states, from the table, that it is the same name.

This uses the same underlying name-variant tables as `get_name_variants`, without
`variantsInResults`, which has no equivalent for VLM transcription.

### 5.4 Behavior (pipeline)

1. **Acquire the bytes.** For `imageId` / `ark` / `memoryArtifactUrl`: resolve + fetch the
   FS distribution image host-side via the shared fetcher lifted from `image-read.ts` (§8),
   reusing `getValidToken(principal)` and `BROWSER_USER_AGENT` — do **not** re-implement
   token or fetch logic. A `memoryArtifactUrl` that is a **page** URL adds one prior,
   **unauthenticated** Memories lookup (§5.3) before this step; a memory artifact is then
   fetched with no token either way. For `file`: classify the project, check the ref shape, read the
   bytes through the ProjectStore, sniff the type (§5.3) — no token.
2. **Refuse an oversize payload** (§7): more than `MAX_OCR_INPUT_BYTES` (14 MiB raw) on
   **any** input source is refused before the data URL is built, with the size, the cap
   and the remedy in the message.
3. **No pre-processing** — the spike (PR 723) showed prep lowers accuracy, so
   the raw bytes go straight to OCR (no `jimp`; see §7).
4. **OCR** via OpenRouter (§6): base64 the raw bytes into a data URL, POST an
   OpenAI-compatible chat/completions request with the faithful-OCR prompt,
   read `choices[0].message.content`. **A PDF goes down this same path** as an
   `image_url` data URL with `application/pdf` — measured 2026-09-15 on memory PDFs
   (§5.3), and it is why "teach the host to read a PDF"
   needs no decoder in the three-dependency production tree: the default model's provider
   extracts the text natively embedded in a PDF **and** renders its pages for vision
   (Gemini document processing, up to 50 MB / 1000 pages), which is "text layer first,
   page-render fallback" done by the provider. Caveat: a user-configured non-Gemini
   `openRouterModel` may reject a PDF `image_url`; that surfaces as the ordinary
   "OpenRouter OCR failed: <status>" error. If that ever matters, OpenRouter's `file`
   content part with the `file-parser` plugin (engines `native`, free `cloudflare-ai`,
   paid `mistral-ocr`) is the alternative request shape — not built, because the measured
   path works with no plugin fee.
4a. **Clean the layout, losslessly** (`normalizeTranscription`,
   `src/utils/staged-compaction.ts`): trailing whitespace goes from every line; on a
   line made only of rule characters (`-`, `=`, `_`, box-drawing rules, with any
   `|`, `:`, `+` and spaces), every run of four or more of one rule character becomes
   three, except on a line of column rulings (runs with only spaces between them,
   `--------    --   --------`), which stays as it is because each run's length is
   its column's width; three or more line breaks become two. It runs in time linear
   in the page's length. No character of what the page says
   changes, and the inner column padding of a fixed-width table stays, because it is
   what places a value in its column. On wide registers the OCR pads every line to
   the table's width and draws a page-wide `====` row under the header: on the
   sampled pages that was 8% of the largest inline page and 31% of the largest
   staged page. Everything after this step (the found check, the staged element, the
   digest, the inline text, `person_read`'s memories) reads the cleaned text. The
   OCR prompt is unchanged.
5. **Found check** (with `lookingFor`, on a complete read only): one more
   OpenRouter request, **text-only** — the transcription plus the expanded
   `lookingFor` (§5.3.1), no image — whose reply's final-line marker sets
   `found` (§6.2). It runs on what is left of the OCR leg's single budget
   (§5.7) and is best-effort: a failure omits `found`, never fails the read.
   Skipped on a truncated read. It runs before staging, so the staged element
   carries its verdict.
6. **Stage** (with `projectPath`): the transcription is retained host-side through the
   search tools' channel (§5.5) and a `digest` is computed. Best-effort. For an `imageId`
   or `ark`, the staged source carries the image group's coverage place (§5.5.1), looked
   up beside steps 1–4.
7. **Return** `staged` / `digest` / `found` (see "Output") — the text only with no project or
   when staging failed. No image block.

There is **no size cap for transport reasons** — the bytes go host→OpenRouter, never back
over MCP. The only cap is the provider's request limit (§7), and the tool refuses rather than
downscales.

### 5.5 Output

**The response is a ref, not the page** (lead ruling 2026-10-16,
"sidecar-only, retire"). Across the MCP boundary (`imageTranscribeMcpTool`) the
page is staged and `transcription` is dropped from the response; the caller
triages on `found` and `digest`, reads the page with
`sidecar_read({ projectPath, ref: staged.resultsRef })` only when it needs it,
and hands `staged.resultsRef` to the `record-structurer` agent, which passes it
to `extraction_append` as `transcriptionRef`. The text comes back inline only
when `staged` is null or absent.

**One compactor shapes every leg:** `compactImageTranscribeAnswer`
(`src/utils/staged-compaction.ts`), applied at the MCP boundary to the staged
answer, the no-project answer and the staging-failed answer alike, and never
inside `imageTranscribeTool`, because person_read's memories leg calls that
function in-process and reads the whole text. It:

- drops `transcription` when `staged` is set;
- otherwise cuts an inline `transcription` whose JSON-escaped length is over
  `INLINE_TRANSCRIPTION_MAX_CHARS` (36,000) at a heading or line boundary, with
  `pageText` (`src/utils/text-page.ts`, the paging `sidecar_read` and the wiki
  tools use), and adds a sentence to `truncationNotice` giving the characters shown
  and the page's total and saying how to get the whole page. It sets no `truncated`,
  which means the OCR stopped at its cap (see "Response"), and it keeps `found`, which the
  found check decided over the whole page. A tool result over about 50,000
  characters reaches the caller as a notice with no data, and `OCR_MAX_TOKENS`
  allows a page of about 64,000;
- drops `nameExpansion` (see "Given-name expansion in `lookingFor`"), and `metadata`
  except a resolved `memoryArtifactUrl` (see "Input"). The staged element keeps the model, content type and
  size.

It is idempotent. The unit harness runs the same compiled `normalizeTranscription`,
`transcriptionDigest` and `compactImageTranscribeAnswer` on its canned responses, on
both legs.

Why: the `image-reader` agent retyped every page as output (about 1,040 output
tokens a read), and 79 of its 107 reads from 2026-09-15 to 2026-10-16 staged
nothing. It protected nothing the tool does not (ADR-0009), so it was deleted
rather than renamed.

Text only, no image block:

```typescript
{
  transcription?: string     // faithful full-page OCR — never doctored; its layout is cleaned losslessly (pipeline step 4a).
                             // Present ONLY with no project, or when staged is null (staging failed), and then
                             // cut at INLINE_TRANSCRIPTION_MAX_CHARS. imageTranscribeTool's in-process return
                             // always carries it whole.
  imageId?: string           // the FamilySearch image read, <film>_<image number> ("004971593_00933"):
                             // an imageId input as given; for an ark read in a project, the name its
                             // resolver answers (§5.5.1, the coverage place), absent when that gives none;
                             // never for a file or a memory. The page before or after is that image
                             // number minus or plus 1, zero padding kept.
  viewerUrl?: string         // FamilySearch viewer URL for the image.
                             // Present for imageId and ark inputs; absent for file and memoryArtifactUrl.
                             // DGS: https://www.familysearch.org/search/film/<dgs>?i=<n-1> (zero-indexed,
                             //   verified 2026-10-01: image 00697 of film 004528077 opens at i=696).
                             // ARK: the resolver URL, preserving i=/cc=/groupId= context params.
  truncated?: true           // present when the OCR hit its output-token cap (finish_reason or native_finish_reason marks it — §6.2); transcription is PARTIAL
  truncationNotice?: string  // tool-voiced plain sentences: present when `truncated`, and when the inline
                             // transcription was cut for delivery (that cut sets no `truncated`)
  found?: "FOUND" | "NOT FOUND"  // present only when lookingFor was set, the read was not truncated (§6.2),
                             // AND the text-only found check (§6.1) replied with a parseable marker —
                             // omitted when that second call fails (it is best-effort)
  matchedForms?: Record<string, string[]>  // only with found: "FOUND" — other forms of each sought given name on the page (§5.3.1)
  imageRef?: string          // present iff projectPath given + save succeeded (§8.5) — e.g. "images/<key>.jpg"; never for a `file` input
  staged: { resultsRef: string; returnedCount: number } | null  // the staging handle (search-result-staging-spec.md); null when staging failed
  stagingError?: string      // why `staged` is null
  digest: {                  // what a caller triages on without the full text (transcriptionDigest)
    id: string               // imageId / ark / memory URL, or `capture:<basename>` for a `file`
    chars: number            // length of the staged transcription; the e2e orchestrator matches a
                             // finalized sidecar element on id + chars
    excerpt: string          // the page's opening lines, at most 300 chars: blank lines, code fences
                             // and rule-only lines dropped, each line's runs of spaces collapsed to one
  }
  metadata?: {               // present only when a Memories page URL was resolved
    memoryArtifactUrl: string
  }
  readingNote?: string       // in a project, always: READING_NOTE (see "Index readings")
  indexReadings?: { sourceId: string; recordId: string; role: string; name: string }[]
                             // in a project, for an `ark` read whose page a held source's image_ark names
  logId?: string             // the log entry this tool wrote for the read (§5.5.1)
  logRefused?: string[]      // why that write was refused; the read still answers
}
```

`found` and `truncated` ride the top level; the digest does not repeat them.
`imageTranscribeTool`'s in-process result also carries `nameExpansion` and the
full `metadata` (`imageId?`, `ark?`, `file?`, `memoryArtifactUrl?`, `contentType`,
`model`, `sizeBytes`), which the compactor drops.

**The staged element** (one per call, `results[0]` of the envelope, snake_case — it is
persisted project state): `{ id, source: { imageId | ark | memoryArtifactUrl | file, place? },
content_type, size_bytes, model, transcription, truncated?, found?, image_ref? }`, where
`image_ref` is the `imageRef` of the scan retained under `images/`, absent whenever no
scan was retained (the save failed, the content is not an image, such as a PDF, or the
input was a `file`), and `source.place` is the image group's coverage place (§5.5.1),
absent when it was not looked up or none was found; the envelope's
`query` is the input `source` (without `place`) plus `lookingFor`. `extraction_append`'s documents mode logs it as
`image_transcribe` and finalizes it into `results/<log_id>.json` exactly as a search page;
a ref a caller already finalized with `research_log_append` is cited through that log
entry rather than logged again. `sidecar_read` reads either form back.

The transcription is the full page (every relevant entry, not just the `lookingFor`
target), original spelling/language, with `[?]` / `[illegible]` / `[torn]` marks.

#### 5.5.1 The image group's coverage place (`source.place`)

`research_append` takes a page's record country from it (lead, 2026-10-29: image records
carry their film's country; `research-append-tool-spec.md`, the place levers). Looked up
only for an `imageId` or `ark` read with `projectPath`, never for a `file` or a memory, by
`imageGroupPlace` (`src/utils/image-group.ts`, which also holds the group-id resolution and
metadata fetch `image_search` uses):

1. **The film.** An `imageId` names it (`004884748_02613` is film `004884748`), and so
   does a DGS distribution URL. An image ARK is asked once: its resolver URL with
   `Accept: application/json` answers `{ name: "007156564_00250", apid, … }`. That name
   is also the answer's `imageId`, and it is kept when a later step fails, so a group that
   refuses its place still names the page. A record that continues onto the next page, or
   began on the one before, is then read on the main thread with that `imageId`'s image
   number plus or minus 1, with no image search.
2. **The group.** `group-service/group/{film}/apid`, then `group-service/group/{apid}`,
   the metadata `image_search`'s `item` reads its place from.
3. **The place.** The trailing segments every `coverages[].place` shares: a film of one
   parish gives the parish, one of several towns in a province the province, and a film
   whose coverages end in different countries gives none.

Each request has a 10 s timeout and retry budget, and the lookup runs beside the page
fetch and the OCR (`imageGroupLookup`, one call for the name and the place, so the ARK is
asked once). The place is cached per film, and the image name per ARK, for the life of
the process. Cached: an answer (a place, a group with no coverage place, an image name
that is no image), and a 403 (a restricted group) or a 404 on any of its requests (the
ARK, `group/{film}/apid`, `group/{apid}`), as no place. Anything else is asked again
next time: a network failure, any other status (a 401 for a rejected token, a 400, a
5xx or 429), a body that is not JSON. Any failure stages no `place`, and none is ever an
error.

**Format, measured live 2026-10-29** on every film and image ARK the e2e corpus
transcribed: 144 groups (58 films named by imageIds, 86 more reached from ARKs). 142
answered and 2 were refused (403); every one that answered had a coverage place. The
place is a FamilySearch standard place with the country **last**: in all 147 of the
coverages' top-level places (`placeRepIdHierarchy[0]`, resolved by id), it is the last
segment and never the first ("San Lorenzo, Grant, New Mexico, United States"). 25 groups
list more than one coverage place, and 3 of them end in different countries (Austria and
Hungary; Slovakia, Hungary and Czechoslovakia, twice), which is why the place is the
shared one rather than `coverages[0]`. Of 117 image ARKs, 102 named their image, 11 were
refused (403) and 4 answered 400.

#### Index readings

In a project, every answer across the MCP boundary carries `readingNote`, and, when held
records sit on the page read, `indexReadings`. Added by `attachIndexReadings`
(`src/utils/index-readings.ts`) after the compactor, on the project legs of
`imageTranscribeMcpTool` only: never with no project, and never on person_read's
in-process call.

- `indexReadings`: `{ sourceId, recordId, role, name }` for each live `fact_type: "name"`
  assertion of every source whose `image_ark` names the page read, joined on
  `pageKey` (`src/utils/waiting-pages.ts`), the same key `waitingPages` uses. So a `cc=`
  query on either side still matches, and an `i=` or `groupId=` ARK matches nothing. A
  reading of the page, a machine's or the researcher's (research-append §11.9:
  `isPageReading` in `src/utils/page-disputes.ts`), is not the index and is left out:
  one that disputes an index assertion (`disputes_assertion_id`), and one that adds a
  fact the index lacks, cited under an `image_transcribe` or `user_provided` entry
  other than its source's own. A transcription that is its own source cites that
  source's entry, so it is the record and stays. A
  given name the index left blank is simply absent from `name`. Joined for an `ark` (or
  its `imageArk` alias) only: an `imageId` and a `file` name no `image_ark`.
- `readingNote` (`READING_NOTE`): the transcription is one machine reading, not a sight
  of the page, and its text is never "the name as written". Where it and the index
  differ, show both side by side, say they differ, name the line, and give `viewerUrl`.
  Call neither reading the answer or the likelier one, never call the index wrong or a
  misread, and never state a correction. A reading the researcher gives of the page ranks
  with the index: it is shown beside the transcription the same way and never corrected
  from it. A line the transcription leaves blank where the index
  has a person is a difference between the readings, never evidence the person is absent.
  A second transcription of the same page, or one
  made after declining to read it, confirms nothing; only a different record or a
  different person's reading does. Report each other record's name as that record writes
  it: it challenges the reading, so never call it a rendering, variant or split of another
  name, never call a disagreeing spelling consistent, and never drop a reading on a
  premise the project's own files contradict. The router's skill carries none of these
  rules itself; it follows the note.

Never an error: an unreadable `research.json` gives the note alone. The unit harness
calls the same compiled function on its staged canned answers (`_stage_image_transcribe`).

Why a tool and not prose: the same rules as `research/SKILL.md` lines were followed in
4 of 5 runs of `ut_research_iv1` in one round and 0 of 5 in the next, with the text
unchanged. Four of those five runs skipped the index lookup the lines asked for
(scratch 2026-11-18). In the tool result, the index is in front of the model when it
writes the reply, with no lookup to forget.

### 5.5.1 Logging — the tool logs its own read

Every read made through `imageTranscribeMcpTool` (`src/tools/image-transcribe-mcp.ts`) that stages a page in a project writes
one `research.json` `log[]` entry itself, through `research_log_append`'s own write path
(`researchLogAppend`, the same refusals and lock), with `written_by: "image_transcribe"`,
`tool: "image_transcribe"`, `stagedResultsRef` = the read's `staged.resultsRef`,
`plan_item_id` = `planItemId` (null when absent), `results_examined: 1`, and `query`
defaulted from the staged payload's echo (the image named, plus `lookingFor`). The staged
file becomes `results/<logId>.json`; `sidecar_read`, `extraction_append` and
`waitingPages` all follow a logged staged ref to it, so the `staged.resultsRef` the
caller holds keeps working.

`outcome` (`readOutcome`): `negative` on `found: "NOT FOUND"`, `positive` on `FOUND` or
when no `lookingFor` was sent, and `partial` on a truncated read or when a `lookingFor`
was sent and no `found` came back (a found check that failed is not a hit).

- **The MCP boundary only.** `person_read` and `source_screen` call
  `imageTranscribeTool` for reads of their own, which are not research-log events.
- **No ref, no entry.** A read whose staging failed (`staged: null`), a thrown read, and a
  read with no project log nothing; an `image_transcribe` entry without its ref is refused.
- **A refused write never fails the read:** the answer carries `logRefused`, as
  `record_search` carries `nilLogRefused`. A write refused with a `planItemId` (malformed,
  or on a superseded plan) is retried once under no plan item, since a refused write keeps
  its staged file: the page is still logged, and `logRefused` names why the plan item was
  dropped.
- **A later hand-log of the same page** returns this entry (`alreadyLogged`) whatever
  `outcome` or `planItemId` it names, with a warning naming each difference and any note
  it could not store (`research-log-editor-spec.md`).
- **A read, never a find or a plan item's search.** A navigation read with no
  `lookingFor` logs `positive`, so every reader that judges a plan item or a question by
  its log outcomes skips a `written_by: "image_transcribe"` entry (`isToolLoggedRead`,
  `src/utils/tool-logged-read.ts`): `questionStatus`'s pending-extraction count,
  `owedFindings`' `extract` finding, a fallback item's wait on its primary, both halves of
  the completed-plan-item check (`research_append`), `research_log_append`'s
  positive-searches-with-nothing-persisted warning, and its nil-escalation and
  `planRationale` notes. `extraction_append` cites the entry when the page is extracted.

Why the tool writes it (lead, 2026-11-23): a page the main thread transcribed and never
logged left the project with no record it was read, so agents reported it missing or read
it again. The tool's write beat filling a tool-written null
`plan_item_id` from a later agent call, which would amend the append-only rule
(`research-schema-spec.md`, "Why `log` is append-only"), and beat a prose line in
`research/SKILL.md`, because ADR-0011 puts a rule decidable from the call alone at the
write boundary.

### 5.5.2 A page already read — the stored reading is returned

In a project, a call for a page the project already holds a complete reading of does not
fetch the page and does not run the OCR. It returns that reading, and the answer carries
`reusedFrom`, the log entry that holds it (`priorImageRead`, `src/utils/prior-image-read.ts`).

- **What counts as already read:** the newest `log[]` entry with `tool: "image_transcribe"`
  and a `results_ref` whose sidecar element has this call's id and is not `truncated`. The
  id is the identifier as given (`imageId`, `ark`, a memory's resolved artifact url) or
  `capture:<basename>` for a `file`.
- **Only the identifier as given is matched.** The same page under another spelling (a bare
  ARK and its page URL with `i=`/`cc=`) is read afresh: a bare waypoint ARK can name a
  different image than its full URL does (§5.3).
- **Never reused:** a truncated reading, since a fresh read may reach the rest of the page;
  a reading whose retained scan (`image_ref`) is no longer in the project or cannot be
  rewritten, so `imageRef` never names a missing file; a `file` whose size or content type differs from the stored
  reading's, which is a replaced upload; and a read the tool never logged (§5.5.1), so
  `person_read`'s and `source_screen`'s own reads are not a source for it.
- **What still runs:** the found check, against this call's `lookingFor`, over the stored
  text. With no `lookingFor` no model is called, and an `imageId`, `ark` or memory read then
  needs no OpenRouter key; a `file` read still resolves the key before it reads the file.
- **What the answer and the log look like:** as a fresh read's. The stored text is staged
  again under this call's `query`, with the earlier read's `model`, `content_type`,
  `size_bytes`, `image_ref` and place, and the tool logs it under this call's `planItemId`
  with this call's outcome (§5.5.1). A second look at a page for another person is its own
  log entry. Its `imageId` is the input's for an `imageId` read; for an `ark` read the
  image name alone is looked up (`imageName`, sharing the ARK cache, so at most one request
  when the process has not cached it), and any failure there, a spent FamilySearch budget
  included, only leaves `imageId` out: the read itself needs no FamilySearch call. The retained scan is rewritten (`refreshSourceImage`), so the image GC's TTL
  (§8.5) restarts as it does on a fresh read.
- **The image cap (§5.8) is not consulted:** no image is fetched (the name lookup above
  fetches no image), and the cap counts distinct images.

Why (lead, 2026-11-26): in 15 tester sessions 30 of 214 reads repeated an image already
read in the session, and one census page read five times came back as five different
texts. A second machine reading of one page confirms nothing (`READING_NOTE`,
`src/utils/index-readings.ts`), so the project keeps one.

### 5.6 Errors (all LLM-actionable, thrown as `Error`)

| Condition | Message shape |
|---|---|
| None of the four inputs | `image_transcribe requires one of imageId, ark, memoryArtifactUrl, or file (…). Received keys: {each key passed, marked (empty) or (not a string) where so}.` — or `Received no keys.` |
| More than one provided | `Provide exactly one of imageId, ark, memoryArtifactUrl, or file — not X and Y.` (`imageArk` counts as `ark`) |
| `ark` and `imageArk` both given, and they do not name the same image (`image-read-spec.md`, Input) | `image_transcribe was given both ark ('…') and imageArk ('…'), which do not name the same image. imageArk is another name for ark: pass only one.` Refused before the key lookup and any fetch |
| `ark` is not a string | `image_transcribe was given an ark that is not a string (…). Pass ark as a string: the ARK (ark:/61903/3:1:...) or page URL exactly as it was given.` Refused before the key lookup and any fetch |
| `file` with no `projectPath` / a missing directory | the shared loud messages (`projectPath is required …`, `projectPath does not exist: …`); a folder holding neither project file throws `NO_PROJECT_REFUSAL` (the gate in `server.ts` refuses first) |
| `file` ref shape | absolute / drive letter / backslash / NUL / empty, `.`, `..` segment — named before any I/O; a symlink out of the project is the store's "escapes the project directory" |
| `file` missing / a directory / not an image or PDF | `'<ref>' was not found under the project folder …` / `is a directory` / `is not an image or a PDF (by its content, not its name) …` |
| Payload over `MAX_OCR_INPUT_BYTES` (any input) | `This <type> is N MiB, over the 14 MiB the OCR request can carry … It was not sent. Ask the user to re-save … or split a multi-page PDF …` (§7) |
| Bad imageId/ark | reuse `image_read`'s existing messages (§8) |
| `memoryArtifactUrl` is neither a memory artifact URL nor a Memories page URL | the shared `Unrecognized memoryArtifactUrl.` message, which names **both** accepted forms — a near-miss page URL (`http://`, a singular `/photos/artifact/`, a non-numeric id) lands here, so it must not name only the artifact form. Refused before any request |
| A Memories page lookup answers **401 to the bearer retry** | `rejectedTokenMessage(principal)`, as for an image fetch: the hosted reconnect instruction, or `login` on the desktop |
| A Memories page lookup returns any other non-200, after the 401/403 retry | `FamilySearch Memories lookup failed (<status>) for artifact <id>.` followed by `MEMORY_LOOKUP_FAILED_GUIDANCE`: ask the user to open the page URL in their own browser to confirm the memory exists and is visible to them; this tool cannot read a private memory, and reconnecting or logging in again will not change that; the model does not open the page in a browser itself, because nothing read that way is saved to the project. It does not send the agent to `login`: the bearer was already tried, and that advice matched the prototype's `REAUTH_HITS` (`apps/server/proto/turn.py`) |
| A Memories page resolves to no readable artifact | `FamilySearch returned no readable artifact for memory <id>.` Names the likely cause — a story with no attached file, or an audio memory — and directs to `person_read`'s source text instead |
| No OpenRouter key configured | LLM-instruction error directing the user to set the key in the extension's settings in Claude Desktop or as `openRouterApiKey` in `~/.familysearch-mcp/config.json` (§6.4). The tool never accepts an API key as a parameter. |
| FS image fetch **401** on a fetch that sent a bearer | `rejectedTokenMessage(principal)`: the hosted reconnect instruction (`HOSTED_REAUTH_INSTRUCTION`), or `REJECTED_TOKEN_MESSAGE` (call `login`) on the desktop. A 401 here is a rejected token, not a restricted image: restricted images answer 403, and no committed image fetch has answered 401 — `grep -rhoE "image fetch failed: 40[0-9]" eval/runlogs | sort | uniq -c` gave 403 ×46, 400 ×10, 404 ×2, 401 ×0 (2026-10-27). A memory artifact's fetch sends no bearer, so its 401 takes the non-2xx row below. If the request fell back to the bare resolver URL and that also failed, this primary 401 is reported, not the fallback's status. |
| FS image fetch **403** | `FamilySearch image fetch failed: 403 {statusText}. ` followed by one of two texts (`{statusText}` and its space are omitted when the response carries none). A page scan gets `RESTRICTED_IMAGE_GUIDANCE`: the image is **most likely** restricted for this account or location, many films are viewable only at a FamilySearch Center or affiliate library, this is not a sign-in problem that reconnecting or logging in again would change, and if other images in the same film open the refusal may be temporary, so try again later. It is hedged because FamilySearch's edge also answers 403 to a blocked or rate-limited request. A memory artifact (by flag or by URL shape) gets `RESTRICTED_MEMORY_GUIDANCE`: its file is not publicly readable and this tool cannot read it. That text names no account, because the artifact is fetched without one; memory 403s are unmeasured. Neither text may carry an anchor the prototype counts as an auth failure (`REAUTH_HITS` in `apps/server/proto/turn.py`). The bare status was read as a sign-in failure in two hosted runs: lucia-skora-parents called `login` on Center-only films and wrote that reason into its proof, and maria-stockburger-son told the researcher to log in. If the request fell back to the bare resolver URL and that also failed, this primary 403 is reported, not the fallback's status. |
| FS image fetch non-2xx | `FamilySearch image fetch failed: {status} {statusText}` (reused; `{statusText}` and its separating space are omitted when the response carries none). On a **400 or 404** for a `3:1:`/`3:2:` ark that is not a memory artifact, appends: the ark may not be a valid document-image identifier; directs to `record_read`'s `imageArk` field, and to passing the full page URL when the ark carries `i=`/`cc=`/`groupId=` context. It states that `image_search` returns image ids rather than arks. Every other status — including a memory artifact's 401 and 429 — keeps the bare message. |
| Response not an image | `Expected an image response but got content-type: {type}` (reused) |
| OpenRouter non-2xx | `OpenRouter OCR failed: {status} {statusText}` (+ body excerpt if present). A 429 or 503 gets it only once the backoff in §5.9 is spent |
| OpenRouter unreachable | friendly `Could not reach OpenRouter (...)` (mirror `wiki-search.ts`) |
| Empty/garbage OCR result (no cap) | throw rather than return a fabricated read — the caller pivots to indexes |
| Empty result **with** an output cap (`finish_reason`/`native_finish_reason` marks it) | throw too — a zero-content read has nothing to return — but the message names the cap (budget likely spent on reasoning) so the caller learns a budget bound, not an unreadable scan. Keeps the invariant that `truncated: true` never ships beside an empty `transcription` (§6.2) |

The tool **never fabricates** a transcription on failure. It throws; the
caller pivots to indexed records.

### 5.7 Timeout budget

Every network leg is bounded through `fetchWithTimeout` (`src/utils/http.ts`);
Node's `fetch` has no timeout of its own and an unbounded OCR call is what hung
a run for 605s. The legs are budgeted **separately**, and the budget covers
headers and body together:

| Leg | Constant | Budget |
|---|---|---|
| FS image download (and its fallback-URL retry) | `IMAGE_FETCH_TIMEOUT_MS` (`utils/fs-image-fetch.ts`) | 90s per attempt |
| OpenRouter OCR + found check | `OCR_TIMEOUT_MS` (`utils/ocr.ts`) | 180s for the whole leg — both calls (§6.1), their retries and waits included (§5.9); the found check runs on what the OCR read leaves |

Worst case for one `image_transcribe` is therefore 90 + 90 + 180 = **360s**,
inside the e2e harness's 600s inactivity window — and a timeout returns as a
`tool_result`, which re-arms that window.

**This 360s worst case is unreachable in Cowork.** The device bridge caps every
MCP call at 60s (a client-side ceiling this repo does not set and cannot change
from the plugin or the `.mcpb` — see `docs/architecture.md`, "Other environment
differences that bite"), so a Cowork transcription slower than a minute is
aborted long before either budget above fires. Measured 2026-09-08 over 59 live
reads, none ran past 60s (p50 18.7s, p95 42.8s, max 50.1s), so a Cowork
transcription now usually finishes inside the window — though several
transcriptions running at once still stretch the tail past it.
The 90/90/180 budgets hold only on the paths that honour them — verified over
stdio for the harnesses and the hosted
control plane; whether the desktop `.mcpb` is bridged too is unverified, so the
ceiling may apply to every Cowork session. This is a documented
environment property, not a tool defect: raising
`OCR_TIMEOUT_MS` recovers nothing there, and lowering it would lose the tail
everywhere else. A per-install `ocrTimeoutMs` override and a one-retry carve-out
in the `image-reader` agent were both weighed against this write-down and dropped
— the first recovers nothing until a config file is hand-edited, the second costs
two fresh eval suites (lead decision, 2026-08-17).

**Where 180s comes from.** Measured 2026-09-08 by timing the tool directly, one
call at a time, over 59 images drawn from the committed run logs on the current
default model (repeat with `dev/try-image-transcribe.ts`): whole call p50 18.7s,
p90 40.6s, max 50.1s, of which the download leg is p50 1.9s, max 8.0s. So 180s is not a latency budget
but a hang-catcher — 3.6x the slowest healthy read — and the run logs show what
it catches: seven calls returned `timed out after 180000ms`, all of them before
the 2026-08-30 model change.

Re-measure the same way after any change to `DEFAULT_OPENROUTER_MODEL`. **Do not
derive it from run-log `usage.timeline` gaps**: those are per SDK message, not
per tool call, and the figures they gave here (p90 79s, max 167s) were both
inflated and a model generation stale.

**A connector caller gets a tighter, single budget instead (self-hosted beta
E5).** The 90+90+180=360s worst case above describes LOCAL and the worker. A
connector-surface caller is instead held to one 180s budget
(`CONNECTOR_TRANSCRIBE_BUDGET_MS`) that starts when the tool is entered — the
Memories lookup, the fetch and the OCR all spend from it — chosen to leave
room, under Claude's measured 230s per-call timeout (measured 2026-11-08), for
the trip both ways and the staging write. Within that budget:
one download attempt only (no fallback-URL retry), at a per-attempt timeout
well under it (`CONNECTOR_FETCH_TIMEOUT_MS`, 30s — the download leg measures
p50 1.9s/max 8.0s, so this is ample headroom); the OCR then gets whatever the
budget has left, minus a fixed margin reserved for the staging write that runs
after it returns (`CONNECTOR_STAGING_MARGIN_MS`). `runOcr`/`runFoundCheck`
(`utils/ocr.ts`) stay principal-free either way — the connector clamp is
computed in `image-transcribe.ts` and passed down as an ordinary `timeoutMs`,
the same parameter `person_read`'s own ~40s memories-phase budget already uses,
and whichever cap is tighter wins. **One known, accepted gap:** when
`projectPath` and `imageId`/`ark` are given, `imageGroupPlace`'s lookup (the
staged page's coverage place) is awaited after the OCR, inside the staging
block, with its own default ~20s worst case (two sequential FamilySearch
group-service calls) not drawn from this budget — so the true worst case on
that one narrow path is "the 180s budget, plus up to ~20s of staging-time place
lookup," not a hard 180s ceiling on every path.

**An in-process caller can set a tighter whole-call budget.** The internal
`budgetMs` option (never on the MCP schema) is a budget from entry like the
connector's, for any principal: one download attempt clamped to what is left,
then the OCR on the rest; under a connector principal the tighter of the two
budgets wins. `source_screen` passes it so each page read stops at that tool's
own deadline (`source-screen-tool-spec.md`, "Time budget").

### 5.8 Image cap (hard, shared, persisted)

An agent can enter an unbounded page-by-page hunt through a browse-only image
volume — binary-searching a film for one register page, one OCR round-trip at a
time — and never leave it. One run did exactly this: 58 `image_transcribe` calls
bisecting a single image group, no give-up condition, until it burned the harness
wall-clock cap with no proof written. A per-invocation bound in an agent does
not reach it (nothing counts *across* invocations), and skill prose does not either
(over half the long hunts run in sessions that never load `search-images`). So the
bound lives on the tools.

**What it does.** `image_read`, `image_transcribe` and `volume_bisect`
share **one** count of distinct `imageId`s per **image group per project** (the
group is the digits before the underscore). When an `imageId` is new and its group
already holds `IMAGE_BROWSE_CAP` (**20**), the tool **throws** before the scan
fetch, and here before the OCR (`volume_bisect`'s `image_search` listing runs first,
because it is what names the probe's `imageId`). The error names
the group, the count, and the refused image's film-viewer link (`imageViewerUrl`),
and tells the agent to log the browse as `partial` with `research_log_append` (the
group, the pages read, what it was looking for), move to other routes, and name the
unfinished browse in its final summary with that link. It says nothing resets the
cap, neither a new agent nor a new session, in one of two variants. When the count
was read from the project's log (`persistPath` resolved), the refusal says the images
"have already been read in this project" and that "the cap is per film, per project:
every sub-volume of film <group> shares it". When the read carried no project, it says
"in this server session, because this read named no project" and that a new
agent does not reset it. The `image_read` and `image_transcribe` refusal adds that
reads in other films are not affected and that, to find one year's page in another
browse-only volume, the agent should "run `volume_bisect` first if you hold it, then
read the narrowed range", so no agent or skill body has to change; it never tells the
agent to hand back, since every agent is refused on that film. `volume_bisect`'s
refusal asks instead for the bracket reached so far. Re-reading any image already counted
never refuses and never advances the count; an image read by two tools counts once.

**Where the count lives.** `src/utils/browse-budget.ts` (`checkImageBrowseCap`
before the fetch, `recordImageBrowse` once the read succeeded, so a failed fetch
spends nothing). `image_read` and `image_transcribe` record after the fetch: an
OpenRouter failure after a good fetch does use a slot, and a retry of that image is
free because it is already counted. `volume_bisect` records after the probe's OCR,
as it always has, so a failed probe spends nothing. The count is persisted in the
project as `results/image-browse.jsonl`, one line the first time each `imageId` is read
(`{"image_group","image_id","tool","at"}`) — `.jsonl` because `results-staging.ts`
scans `results/*.json`. Beside it, an in-process count keyed
`` `${projectScope(projectPath)}\0${group}` `` (the bound store's `projectId` on the
shared-process `http.ts` entrypoint, else the normalized `projectPath`, else
`<no-project>` — so two patrons on one shared process never share a count). The
two are unioned on every check.
**Best-effort in both directions:** an absent, unreadable or garbled log, or a
failed append, falls back to the in-process count and never refuses or fails a
read on its own. A `projectPath` that is not a project counts in memory only and
writes nothing (the file store's `appendText` would otherwise create `results/` in
any folder). Calls running in parallel can overshoot by however many are in
flight; accepted, because recording at check time would charge failed fetches.

**Calls with no `projectPath`.** On `http.ts` the bound store carries an
`anchorPath` (`ProjectStore.anchorPath`), so the call is counted against that
project's log. On the file backend (desktop `.mcpb`, both harnesses, hosted E2B)
it is counted in memory under `<no-project>`, so **it does not survive a restart**.
A transcription with no project (§5.2) reads under this cap: 20
distinct images per group per server process on the file backend, and per bound
project on `http.ts`. **Decided (review-ready, 2026-11-02):** this existing count
is the no-project browse cap. Option B (a persisted count) needs the scratch folder
the lead rejected. Option C (a new per-call or per-session limit) would be a second
mechanism beside this one, for one caller.
That is 236 of the 501 `imageId` calls in the committed e2e corpus (2026-10-01),
including the largest over-cap group (`elena-asmundsdotter-origin`
`run-2026-09-18_21-35-53`, group `004514823`, 43 distinct images, none with a
`projectPath`). Within one process the cap still fires. Making `projectPath`
required was rejected: it changes an MCP parameter contract and breaks ad-hoc
no-project reads.

Because such a call cannot say which project it belongs to, its check also counts
every in-process read of that group, and a call with a `projectPath` also counts the
group's no-path reads — otherwise a subagent called without `projectPath` would get
a second 20 beside the project's. **The cost:** the desktop process outlives one
project, so a no-path read in one project can be refused for pages an earlier project
read in the same session (in memory only — a restart clears it). Accepted because the
alternative under-counts every delegated read; the refusal says "this server session"
for that case, never "this project", because it can be refusing pages another project
read.

**Per-user scope for a connector call naming no project.** A
connector request that names no `projectPath` binds an *unbound* store (no
`projectId`, and its I/O refuses), so its reads count in memory, as on the file
backend — but `checkImageBrowseCap` also takes the `Principal`, and scopes that
in-memory count to the connector caller's own id (`connectorUserId`,
`utils/user-limits.ts`) rather than to one bucket shared by every connector
patron. Two connector users calling with no project each get their own 20;
neither advances the other's count, and the refusal for this case says the
images were read "without a project under your account" rather than "in this
server session" — the old wording, kept only for the LOCAL/file-backend case
below, is misleading on a process many users share. A worker request always
carries a project (`X-Genealogy-Project-Id`), so it never reaches this scope at
all — it is counted against that project's log like any other bound call. The
LOCAL/file-backend process (the desktop `.mcpb`, both harnesses) has exactly
one user per process, so its no-project reads keep pooling as before, under
"this server session" wording — there is only ever one caller to protect from
there.

**The trade, stated.** Because the count is persisted, a legitimate 21st page in
the same project is refused **permanently** — a restart no longer resets it. The
only release valve is the viewer link the refusal carries: the researcher can page
on by hand. There is no override parameter (ADR-0011: none until a false deny is
observed; ADR-0006: a caller-supplied parameter is a request, not a constraint).

**Why the threshold is 20.** Replayed over the committed e2e corpus
(2026-10-01: 597 runs, 501 `imageId` calls across the three tools): **6 groups in
5 runs** pass 20 distinct images, for **69** distinct images refused (74 refused
calls, counting repeats). Five refused images are cited in their run's `sources[]`, all in `elena-asmundsdotter-origin`,
and none backs a correct finding: the 2026-09-01 run graded all six expected
findings false, and in the 2026-09-18 run the one refused image tied to a graded
finding (`004514823_00106`) backs f2's "partial" for the wrong father in the wrong
parish (its `.ann.json`). The corpus holds no `volume_bisect` calls, so the bisect
side is unmeasured. Re-measure before changing the constant.

**Known limitation — ARK input is not counted.** A `3:1:`/`3:2:` ARK carries no
image-group number, so a hunt driven by one never advances the count; nor do `file`
and `memoryArtifactUrl` inputs. A DGS distribution URL passed as `ark`
(`…/dgs:<imageId>/dist.jpg`) embeds its `imageId` and **is** counted. Resolving an
ARK to its group is deliberately out of scope.

**Not checked by anything:** whether the model obeys the refusal (logs `partial`,
surfaces the link), and how often production researchers are refused
(`docs/architecture.md` §9.4). The unit tests prove only that the refusal fires.

### 5.8a Concurrent-transcription cap (process-wide, off unless set)

A hosted tool server shared by many patrons can set
`GENEALOGY_MAX_TRANSCRIPTIONS` (self-hosted beta E4). While that many
transcriptions are already in flight across the **process**, a further
`image_transcribe` call is refused at once with an LLM-actionable message
naming the limit — **refused, never queued**: a queued call would hold its tool
call open for as long as the busiest transcription takes, and the agent would
get no signal to do something else meanwhile.

The slot is taken on `imageTranscribeTool` itself, so it covers every caller —
`person_read`'s memories phase included, which calls that function directly
rather than through the MCP wrapper. It is held across the whole call,
including the image download and the second OpenRouter call (`runFoundCheck`),
and released in `finally`, so a failed transcription cannot leak it.

`person_read` transcribes its memories with `OCR_CONCURRENCY = 5`, so one
`person_read` may hold up to five slots. A cap below 5 therefore degrades some
of its memories to metadata-only entries — which is its documented fail-soft
behaviour, not a failure — so set the cap at 5 or above unless that degradation
is wanted.

Unset (the `.mcpb`, the harnesses, the Fly sandbox), there is no cap and
behaviour is exactly as it was.

### 5.9 Runtime failure: one transport retry, and a backoff on 429/503

**The measurement.** Over the committed e2e corpus, 30 of 175 classifiable
`image_transcribe` calls (17.1%) were lost before reaching a model — 24 at the
transport, 6 to the timeout. The true corpus rate is unrecoverable, bounded
[7.6%, 63.2%], because the 14-day capture strip removed 219 calls; the report is
`make e2e-transcribe-failures` and every rate it prints carries its denominator.

**Why it is not a standing block.** Two probes found the path healthy minutes
after real failures — 70/70 host-to-OpenRouter POSTs with a realistic multi-MB
body, and 46/46 later the same evening on a host that had just lost ~25–50% of
calls in a ~100-minute window. IPv6 misconfiguration, path-MTU blackholing,
conntrack exhaustion and concurrency were each measured and ruled out. The
failures are **intermittent**.

**What it costs when it is not retried.** On one run, 2 of 4 calls were lost and
the agent generalised from them — *"the OCR service is network-unreachable in
this environment… All further image-reader attempts will encounter the same
block"* — abandoned the image route entirely, and concluded from an indexed
namesake, writing a false parentage into the tree. The reachability failure did
not tax that result, it **selected** it. That inference is the damage, and it is
reachable from the tool layer rather than from skill prose (ADR-0011).

**The rule.** One retry, 1s apart, on a **transport** failure only. Never on a
timeout. A timeout has already spent `OCR_TIMEOUT_MS`, so a second attempt
doubles the worst case past the budget §5.7 is sized around — the objection that
kept a retry out until now, answered by splitting on the failure shape rather
than overridden. The socket cause code must survive both attempts into the thrown
message, or the classification the code exists for is lost exactly when needed.

**Two limits of that argument, stated because neither is measured.** The
transport branch is cheaper to re-attempt only *usually*: it catches every
non-timeout fetch rejection, including a reset that arrives after the request was
sent and inference may already have been billed, which neither returns fast nor
costs nothing. Nothing in the corpus separates those cases — 0 of 30 recorded
failures carry a socket cause code — so "cheap to retry" is a reasoned default
awaiting the coded failures, not a measured property.

And the budget the argument is framed against is the wrong one for the
environment most users are in. `OCR_TIMEOUT_MS` is 180s, but Cowork's device
bridge aborts every MCP call at 60s. Every attempt after the first runs on what
is left of the call's own budget — 180s, or the lower one a caller passes — and
a pause that would use up the rest is not taken, so no retry stretches the call
past that budget; the code still never reads the bridge's 60s. At the current
default's measured 4.0s per page a second attempt is nowhere near either ceiling,
which is why the bridge is recorded rather than guarded; a slower default would
make it bite, and that is the condition to re-check on.

**429 and 503: up to two retries, backing off.** These are OpenRouter's
rate-limit and overload answers: they say to come back shortly, not that the
request was bad. In the hosted feedback of 2026-10-05 to 10-18, 2 of about 200
`image_transcribe` calls got an OpenRouter 429 while every call still ran one at
a time. Claude Code now runs read-only tools side by side (`docs/architecture.md`
§5.2), so parallel transcriptions make them likelier. The wait is the response's
`Retry-After` when it is whole seconds (`retryAfterMs` in `utils/http.ts`; an
HTTP-date is treated as absent), else 2s then 4s with up to 50% jitter so
parallel calls do not retry in step. At most two retries and 20s of waiting in
all, inside the call's budget as above. Once they are spent the call throws the
same `OpenRouter OCR failed: {status} …` error as any other non-2xx. Other 5xx
are not retried: they report a fault in this request rather than a queue, and
every attempt is a live OCR call.

**Alternatives it beat.**

- **Retry everything, including timeouts.** Rejected on the budget: 2 × 180s
  exceeds what §5.7 sizes, for the failure shape least likely to succeed on a
  second try.
- **Retry a transport failure more than once, with backoff.** Rejected as
  unmeasured. Nothing in the corpus shows a third attempt would convert anything
  a second does not, and each attempt is a live OCR call. The 429/503 backoff
  above is a separate rule: those responses ask for a wait, they do not report
  a failure.
- **Wait for the host-vs-provider classification first.** Rejected because the
  classification does not change the action. Both hypotheses are "intermittent",
  and a bounded retry is the right response to either. The classification remains
  genuinely open — 0 of 30 committed failures carry a socket code, since every
  one predates the change that surfaces it — and it is now an observability
  question, not a gate on this fix.
- **Fix it in skill prose** ("if a read fails, try once more"). Rejected per the
  lane rule: the escalation prose this spec previously shipped fired zero times
  on the page it was written for.

## 6. OpenRouter integration

### 6.1 Request

- `POST https://openrouter.ai/api/v1/chat/completions` (OpenAI-compatible).
- Headers: `Authorization: Bearer <openRouterApiKey>`, `Content-Type:
  application/json`, and OpenRouter's recommended `HTTP-Referer` /
  `X-Title` attribution headers (set to a stable app identifier).
- Body:

```jsonc
{
  "model": "<configured slug, default Gemini Flash>",
  "messages": [{
    "role": "user",
    "content": [
      { "type": "text", "text": "<faithful-OCR prompt — never carries lookingFor (see below)>" },
      { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,<...>" } }
    ]
  }],
  "temperature": 0,
  "max_tokens": 16000,                         // OCR_MAX_TOKENS — see below
  "provider": { "data_collection": "deny" }   // privacy — see §11
}
```

- `temperature: 0` — OCR is not a creative task.
- `max_tokens` (`OCR_MAX_TOKENS`, `utils/ocr.ts`, re-exported from
  `image-transcribe.ts`) is set **explicitly**.
  Setting it makes the cap ours and the truncation case (§6.2) reproducible.
  Mind the **direction**: for the current default `google/gemini-3.7-flash`
  OpenRouter reports a 65536 max-completion ceiling and the tool previously sent
  no `max_tokens`, so `16000` **lowers** the effective cap, it does not raise it.
  It is still well above a page's content — measured 2026-09-07, the largest
  transcription recovered from the committed e2e run logs is 6,443 chars (~1.6k output
  tokens), and both Gemini and the prior Qwen default have *produced gradeable
  output* at 16000 in `dev/try-ocr-compare.ts` (that script reads only
  `choices[0].message` and `usage`, so it cannot itself observe a cap). Treat the
  figure as a dated bound, not a proof: of 455 calls, 219 are excluded by the
  harness's 14-day capture strip and 126 have a recoverable transcription size,
  so it is measured over those 126 (median 1,573 chars); both models are
  represented, the current default's own 36 measured calls topping out at 4,940
  chars (~1.2k tokens); and reasoning tokens draw on this same budget (the
  current model is reasoning-capable and reasoning is not disabled), so a
  reasoning-heavy read could reach 16000 before the page is done. Re-derive by
  scanning `eval/runlogs/e2e/**` for the `full length N chars` marker — **not**
  with `make e2e-transcribe-failures`, which reports reachability, not sizes.
  A cap that binds is **visible** (`truncated`,
  §6.2), never silent.
- The OCR **prompt is baked into the tool**, not passed by the caller, and it
  carries **no caller content**: a `lookingFor` appended to it primed the read
  to return the hinted names in rows the page does not have (measurement in
  §5.3), so the pointer directive moved to a second call.
- **The found check** (with `lookingFor`, complete reads only) is a second
  request to the same endpoint: same headers, same `temperature: 0`, and the
  same `provider: { data_collection: "deny" }` (the transcription is PII).
  Text-only — one content part carrying the transcription and the expanded
  `lookingFor` (§5.3.1), no `image_url` — capped at `FOUND_CHECK_MAX_TOKENS`
  (2000: the reply is one word, but the default model is reasoning-capable and
  reasoning draws on the same output budget). It reuses the OCR transport
  (`utils/ocr.ts` `postChat`: the transport retry, the 429/503 backoff, the
  truncation detection) and runs on what is left of the OCR leg's 180s budget
  (§5.7). Measured 2026-10-29 (5 calls, default model, a 1,561-char census
  transcription → a 1,985-char prompt, OpenRouter usage accounting): latency
  2.1–8.0s (median 2.7s), 713 prompt tokens, 179–651 completion tokens (the
  reply is two words; the rest is reasoning, which is why the cap is 2000),
  billed $0.0012–$0.0030 per call. In `search-images` page-browsing terms: the
  check adds roughly a tenth of the OCR read's p50 latency per page, only on
  pages read with a `lookingFor`.

### 6.2 Response

Parse `choices[0].message.content` → `transcription`. Guard against empty
content (→ error per §5.6). Derive `found` from the SECOND, text-only call
(§6.1): the FOUND/NOT FOUND marker on its reply's final line, read exactly as
the transcription-tail marker used to be (start-of-line match, so body text
like "infant found abandoned" cannot spoof it). A reply with no parseable
marker — including one cut by its own token cap — or a found-check failure of
any kind omits `found`; never an error, since the transcription is the
primary payload.

**Output-cap truncation.** Read `choices[0].finish_reason` **and**
`choices[0].native_finish_reason`. OpenRouter is OpenAI-compatible and returns
them per choice: `"length"` on an output-token cap (**measured** — see
`dev/probe-ocr-finish-reason.ts`), and `"stop"` as the non-cap value, which is
the OpenAI-compatible contract **inferred rather than measured on a full page**,
since the probe captured no complete-page read. A capped read usually carries the
partial content it got before the cut, so without this it passes as an ordinary
success and the caller cannot tell a half-read census page from a whole one.

- Truncated when `finish_reason` **or** `native_finish_reason` matches a cap
  marker — `"length"` or `"MAX_TOKENS"`, matched **case-insensitively** — → set
  `truncated: true` and a tool-voiced `truncationNotice` (§5.5). The measured
  default (`google/gemini-3.7-flash`) normalizes its cap onto the top-level
  `finish_reason: "length"` and *also* reports `native_finish_reason:
  "MAX_TOKENS"`; the second field and the loose casing are **insurance** for a
  model (reachable via the `openRouterModel` override) that does not normalize
  or spells the marker differently — not a description of the default.
- **Content present → partial success, not an error:** the tool returns the
  lines it got and does **not** throw. **Content empty → still throws** (a
  zero-content read has nothing to return), but the error text names the cap so
  the caller learns a budget bound rather than an unreadable scan. This keeps the
  invariant that `truncated: true` never ships beside an empty `transcription`,
  and it is the case the §5.6 "empty → throw" row governs — the two are
  consistent, not contradictory.
- The `transcription` stays **verbatim**, apart from the lossless layout cleanup
  (pipeline step 4a) — the signal rides the sibling fields, never spliced into the
  OCR text (that would re-create the prose/OCR blend a truncation notice must
  never introduce). The delivery cut on an inline answer (see "Output") is signalled the
  same way, by a sentence in `truncationNotice`, and sets no `truncated`: the page
  was read whole, so `found` stands.
- **Skip the found check on a truncated read.** A target may sit below the
  cut, so a half-read page must never surface a clean `NOT FOUND` negative —
  the second call is not made at all, and `found` is absent from the response
  and the staged element alike.
- **Out of scope:** a model that stops early on its own
  (`finish_reason: "stop"` on an unfinished page — no cheap signal, a
  model-quality problem) and a transport cut mid-body (already thrown by
  `fetchWithTimeout`, §5.7).

### 6.3 Model selection

Default model slug lives in `config.ts` (a constant, overridable per-user via
`openRouterModel` on `AppConfig` for A/B testing without a rebuild). **The
LLM does not choose the model** — it is not a tool parameter. The researcher
sets the default from Phase 0 (§10 open q. on exact slug/tier).

## 6.4 Key management

An OpenRouter key is a **static, non-expiring secret** — unlike the FS OAuth
flow. Storage follows the existing per-user config convention exactly:

- Add `openRouterApiKey?: string` (and optional `openRouterModel?: string`)
  to `AppConfig` in `src/types/auth.ts`.
- Add `getOpenRouterApiKey(principal): Promise<string>` to `src/auth/config.ts` — reads
  `loadConfig(principal)`, throws the LLM-instruction error in §5.6 when absent. Add
  `getOpenRouterModel(principal)` returning the default slug when unset. **No env-var
  fallback** (repo rule). Stored in `~/.familysearch-mcp/config.json`, mode
  `0o600`. Nothing in the engine writes that file.
- The FS `login` analogy is **imperfect**: FS login is a browser OAuth
  round-trip the tool drives itself; an API key is a static paste the tool
  cannot obtain on its own. The user sets the key in the `.mcpb`'s settings
  (the **OpenRouter API key** field on the extension's **Configure** page in
  Claude Desktop, §6.5) or directly in
  `~/.familysearch-mcp/config.json` as the `openRouterApiKey` field. It
  never passes through a tool-call argument, so it never appears in the
  session transcript. `openRouterModel` is set in `config.json` only. There is no
  configuration tool: `configure_openrouter` lost its key parameter to keep keys out
  of the transcript, and was retired on 2026-09-27 with no caller. Flow: `image_transcribe` errors
  "no key" → Claude tells the user to set it in the extension's settings or in
  `config.json` → user sets it → retry.

### 6.5 Key provisioning across runtimes

**`getOpenRouterApiKey` reads the key only from the config, never from `process.env`,
in any runtime** — the same channel the MCP server uses for the FS token
(`tokens.json`) and `wikiApiUrl`. What differs per runtime is who fills that config,
and the answer splits on whether the server is a process a user installed or a process
something else starts. Where a user installed it, the config is the file they own.
Where an orchestrator starts it — the hosted sandbox, the e2e harness — that
orchestrator writes the file before the server runs. Where the server is a **container**
(the search-agent prototype's `build/http.js`), the entrypoint builds the config from its
own environment before constructing the server, because a container receives a secret
as environment and not as a file baked into an image:

| Runtime | Server runs | How `openRouterApiKey` reaches `config.json` |
|---|---|---|
| **Cowork desktop** | host (`.mcpb`) | the user enters it on the extension's Configure page in Claude Desktop (`user_config.openrouter_api_key` in `manifest.json`), which Claude Desktop passes as `GENEALOGY_OPENROUTER_API_KEY` and `src/index.ts` layers over `~/.familysearch-mcp/config.json` at start-up (`installConfigFromEnv`); or edits `config.json` directly. The extension's key wins when both are set |
| **Hosted web** | inside the E2B sandbox | Fly secret `OPENROUTER_API_KEY` → `config.py` `Settings.openrouter_api_key` → a `write_config(sandbox, {openRouterApiKey})` sibling of `fs_oauth.write_tokens`, written into the sandbox's `~/.familysearch-mcp/config.json` at session create (`sessions.py`) |
| **Search-agent prototype** | a container (`build/http.js`, the shared compose `tools` service) | compose passes the stack's `OPENROUTER_API_KEY` to the service; the entrypoint layers it and the other per-user keys `PER_USER_ENV` names over the config it starts from (`src/hosted-config-env.ts`) before building the server |
| **e2e harness** | node subprocess of the harness | the harness reads `OPENROUTER_API_KEY` from `eval/.env` and stages `openRouterApiKey` into the `~/.familysearch-mcp/config.json` the subprocess reads (consistent with e2e already depending on the developer's real `tokens.json` there) |

So in every runtime the env var is **bridged into the config** rather than consulted
when the key is needed: no tool reads a credential from the environment, and
`getOpenRouterApiKey` stays the single resolution point with a single source. That is
what the "no env-var fallback" rule protects, and it holds. What does **not** hold, and
was claimed here until 2026-09-20, is the stronger sentence that the server makes zero
`process.env` reads: `http.ts` reads the variables `PER_USER_ENV` names, `index.ts` reads
`GENEALOGY_OPENROUTER_API_KEY`, and a shipped tool
(`research-append.ts`) reads two debug-hold variables, which `http.ts` also reads
only to name them at start-up (`research-append-tool-spec.md` §11.5). The bridge is at the
**entrypoint** for a container and for the desktop extension's settings, and at the
**orchestrator** for a sandbox; all are outside the tool, which is the line that
matters. The hosted-path
`fs_oauth.write_tokens` (`TOKENS_PATH = {HOME}/.familysearch-mcp/tokens.json`,
called from `sessions.py:create_project`) is the exact pattern the
`write_config` sibling follows.

## 7. Image pre-processing — decided against (PR 723); payload cap — refuse, not downscale

**Payload cap.** `MAX_OCR_INPUT_BYTES = 14 MiB` of raw bytes, on every input source, refused
before any OpenRouter call with the size, the cap and the remedy in the message. Sized from the
only documented limit in the chain — the default model's provider: *"Inline image data limits
your total request size (text prompts, system instructions, and inline bytes) to 20MB"*
(ai.google.dev, Gemini image understanding). OpenRouter documents no request-body cap of its own.
14 MiB × 4/3 (base64) = 19.6 MB, under 20 MB with the prompt. Uploads may be 25 MiB
(`apps/server/app/sessions.py`), so a 14–25 MiB upload is the case this names; nothing in the
committed corpus shows a FamilySearch scan near the cap, so on that path the check is wiring.
The figure is Gemini's — an `openRouterModel` override changes the true limit and the cap stays
a conservative constant. **Alternative beaten:** downscaling. It needs the pre-processing this
section rejects below (measured to lower accuracy and double hallucinations), and a downscaler
worth having (`sharp`) is a native binary the `.mcpb` cannot carry. This retires the former §5.4
sentence "a pathological multi-MB scan exceeding OpenRouter's own request-body limit is an open
risk, not handled today".

**No pre-processing. No `jimp` dependency.** The spike tested the full
`enhance_for_ocr` pipeline (grayscale + autocontrast + unsharp + JPEG q95, via
PIL) against raw bytes, and it *hurt*: Qwen's hard-subset field accuracy fell
69%→59% and hallucinations more than doubled (13→27); sharpening even
*enlarged* some payloads (grayscale+sharpen+q95 > the original JPEG's
compression). The shipped tool base64s the **raw** `dist.jpg` bytes and sends
them as-is.

(The rejected design and its rationale — pure-JS `jimp`, never `sharp`, to
avoid native `.mcpb` binaries — is preserved in git history / PR 723 in case a
future corpus, e.g. faint German Kurrent, reopens the question. It is not
built now.)

## 8. Shared fetch + `image_read` disposition

- **Lift the resolve+fetch** out of `image-read.ts` into
  `src/utils/fs-image-fetch.ts`: `resolveInput` (imageId/ark → URL) and a
  `fetchFsImageBytes(url) → { bytes, contentType }` that carries the
  `getValidToken(principal)` + `BROWSER_USER_AGENT` + content-type checks. Both
  `image_read` and `image_transcribe` call it. (Two concrete callers now =
  the right time to extract, per the code-reuse rule; not premature.)
- **`image_read` stays** — its raw-image return still serves any consumer
  that needs pixels (Issue #28 OCR comparison). Its 700 KB floor and the
  accumulation caveats remain valid for *that* return type. Drop only the
  fetch duplication.
- `docs/specs/image-read-spec.md` cross-references this tool as the **sole** OCR
  path; `image_read`'s inline-base64 return stays only for the Issue #28 pixel
  consumer.

A read of a page an indexed record sits on is not kept until
`extraction_append({ attachWaitingPages: true })` copies it onto that record's source
(`research-append-tool-spec.md` §11.9). Apart from its own log entry for the read (§5.5.1), this tool
writes nothing to `research.json`.

## 8.5 Image persistence + viewing (retained sources only)

`image_transcribe` returns text, but the researcher will want to **see the
scan** behind a transcription in the Electron viewer (and later the hosted
web viewer). Persist the JPEG — but only for sources the researcher keeps,
so projects don't bloat with every scan read.

**A `file` input is never copied here and never yields `imageRef`**: the upload is
already retained at its own path inside the project, `images/` is the retained-*scan* store this
section's GC sweeps (`*.jpg`), and citing an upload on a source is `record-structurer`'s job.

**Save-by-imageId + TTL sweep (design B).** A source carries no imageId to
key a staging→finalize on, so a GC sweep replaces the finalize:
- When `projectPath` is given, `image_transcribe` saves the fetched JPEG
  directly to `<projectPath>/images/<key>.jpg` (`key` = the sanitized imageId
  or ARK label; `src/utils/image-store.ts`) and returns `imageRef` (the
  project-relative path). Best-effort — a save failure omits `imageRef` rather
  than losing the transcription. It does **not** write `research.json`.
- Every caller passes `projectPath` (the MCP schema requires it), and the
  returned `imageRef` is also staged beside the text as `image_ref`, and
  `extraction_append` writes it to the retained source's `sources[].image_filename`
  from that staged row whenever a document carries the `transcriptionRef` (the
  `record-structurer` agent's relayed `imageFilename` is only the fallback, for a
  staged row with no `image_ref`). That pairs the image with the existing
  `transcription` field (`research-schema-spec.md` §5.5).
- `research_append` runs a **best-effort, TTL-gated sweep**
  (`gcUnreferencedImages`) after each write: remove `images/*.jpg` that no
  source's `image_filename` cites **and** that are older than the TTL (24 h,
  the `results-staging` value). TTL-gating makes it race-safe — a scan just
  saved by `image_transcribe` survives until the `research_append` that cites
  it (kept) or ages out (pruned) — so only **retained** sources keep an image,
  with no orphans and no finalize hook inside `research_append`'s batch logic.

**Schema change — `sources[].image_filename`** (optional, nullable string).
A "new field" change with the full blast radius: edit `research.schema.json`
in **both** trees (`docs/specs/schemas/` and `packages/schema/schemas/`), the
prose table in `research-schema-spec.md`, the validator
(`packages/engine/mcp-server/src/validation/validator.ts`), and the
`packages/schema` TS mirror (`src/index.ts`). It is optional, so it does
**not** break `eval/fixtures/scenarios/*/research.json`. The validator only
needs `image_filename` on its source field allow-list; `images/` cleanup is
the `research_append` TTL sweep above, not a validator orphan check — unlike
`results/`, a stray `images/*.jpg` never blocks a write, it just ages out.

**Viewing — via the shared `ResearchTransport.getSourceImage` seam.** The
`viewer-ui` `SourcesSection` renders the scan beside the transcription whenever
a source has `image_filename`, lazy-loading it through an optional transport
method (absent → no scan shown). Both adapters implement it:
- **Electron:** `apps/electron/src/main` reads `images/<file>` from the connected
  project folder over a validated `project:read-image` IPC channel and returns
  a `data:` URL (`img-src data:` already in the CSP).
- **Hosted web:** the browser cannot read the sandbox filesystem, so
  `WsResearchTransport.getSourceImage` fetches
  `GET /api/sessions/{id}/image?filename=images/<key>.jpg` — a control-plane
  route (`sessions.py`) that reads the file from the session's sandbox
  (`sandbox.read_file`, same pattern as the sidecar route) with the same
  `images/<key>.jpg` validation, and streams `image/jpeg` back. (This is
  distinct from `image_proxy.py`, which is a separate, still-stubbed route for
  proxying *FamilySearch* image bytes.)

**Sequencing.** The core text-returning tool (§5–§7) ships first and is useful
on its own; image persistence + the Electron and hosted-web viewers followed.

### 8.6 Deriving `sources[].transcription_truncated` at the write boundary

The truncation of a read is known **here**, at `image_transcribe` (§6.2), but the
consumer that persists a source is not: `record-structurer`, which sends the
source to `extraction_append`, does not hold `image_transcribe`; it receives the
page as a staged ref and reads the text with `sidecar_read`, with no `truncated`
flag beside it. A model asked to set `transcription_truncated` from text can only
guess from prose — and was observed to set it while saving no transcription at
all. So the field is **derived at the write boundary, never
asserted by the agent**:

**The single invariant: nothing moves from
"partial" to "whole", in memory or in the document.** Every remaining error is
then an unneeded badge, never a false all-clear — which is what makes the
agent-supplied `image_filename` join key acceptable (a wrong-but-resolvable key
can add a `true` badge, never a false "verified whole").

- **Record (write side).** On a read that hit the cap and persisted the image,
  `image_transcribe` records it: `recordImageReadCap(projectPath, imageRef,
  truncated)` in `src/utils/image-store.ts`. It is a module-level, **add-only**
  `Set<string>` keyed `${projectId-or-projectPath}\0${imageRef}` — the imageRef
  being the same `images/<key>.jpg` string a source cites as `image_filename`
  (§8.5), and the scope being the bound store's `projectId` where it has one
  (patron isolation under the shared-process `http.ts` entrypoint), else the
  `projectPath`. Membership means verified **partial**; absence means **not
  established** (a whole read or no read). It is add-only — a whole read
  (`!truncated`) records nothing — so once an image is in the set it stays: a later
  narrower read that happens to come back uncapped cannot move it to whole, which is
  stickiness expressed by construction rather than by a guard clause. Both key
  halves arrive from an LLM relay, so the key canonicalizes each: backslashes and a
  trailing separator off `projectPath`, and (via `posix.normalize`) backslashes, a
  leading `./`, doubled `//` and interior `/./` off `imageRef` — the same folding
  the GC applies to its referenced set, so a source cited as `./images//x.jpg` still
  both joins the cap and protects its scan from the sweep. It lives in
  `image-store.ts`, not `image-transcribe.ts`, because both the writer
  (`image_transcribe`) and the reader (`research_append`) already import that
  module. Process-lifetime and never persisted (unlike the image cap's log, §5.8), and
  scoped the same way — both now key on the shared `projectScope` helper
  (`image-store.ts`): the bound store's `projectId` where it has one, else the
  normalized `projectPath` — so both isolate patrons on the shared-process entrypoint.
- **Derive (persist side).** In `research_append`'s `prepareOps`, after the
  source-reuse rewrite, every `sources` op is folded with its siblings onto the
  persisted entry to get the `image_filename` the batch actually leaves behind —
  so the reference may arrive in an earlier op, or already be persisted, and need
  not be re-sent by the op carrying the transcription. That result reads
  `sourceImageCapState(projectPath, image_filename)` and sets the field from it —
  **authoritative**, any agent-supplied value stripped first. The persisted marker
  is **`true` or absent, never `false`**: `true` is written only when the image is
  in the cap set *and* the op carries a non-empty `transcription`; every other case
  (not in the set, or no text) leaves the key deleted. On an `update` the deleted
  key is absent from the patch, so the merge keeps the persisted value: an image not
  in the cap set permits an in-place `transcription` refinement, and a persisted
  `true` **survives** such a refinement — it may then over-report (complete text
  under a `true` badge), accepted as an unneeded badge and never a false "verified
  whole" (ruling C 2026-09-21 removed the guard that had rejected the refinement).
- **Invariant.** `validate_research_schema` rejects a persisted `false` (the marker
  is `true` or absent) and rejects `transcription_truncated: true` beside an empty
  or null `transcription` — the persisted-side mirror of the tool's own guarantee
  that a zero-content capped read throws rather than returning `truncated: true`
  (§6.2).

**Known limitation — the join needs a persisted image.** Like the image
cap's ARK blind spot (§5.8), this derivation has a hole, but a *different*
one, because the key is `image_filename`, not imageId:

- A read with no `projectPath` persists no scan, so its source has no
  `image_filename` to join on — its truncation is **not** marked. (A truncated
  read is still visible in the tool response; only the persisted marker is lost.)
- The cache is process-lifetime and never persisted, so a cap recorded in one
  MCP-server process is lost if the process restarts before the `research_append`
  that cites the image.
- An **ARK** read is *not* a blind spot here: `saveSourceImage` mints an
  `image_filename` for an ARK label just as for an imageId, so it joins. This is
  the one place this mechanism reaches further than the imageId-keyed browse
  budget it is modelled on.

## 9. Wiring (standard MCP-tool checklist)

- `src/tools/image-transcribe.ts` — tool + `imageTranscribeToolSchema`.
- `src/types/image-transcribe.ts` — tool I/O + OpenRouter request/response
  types.
- Register the schema in `allToolSchemas` (`src/tool-schemas.ts`) — the
  single source of truth and the packaging-drift test's reference.
- Dispatch it in `src/server.ts`.
- Add the tool name to `manifest.json`'s `tools` array (kept in sync with
  `allToolSchemas` by `tests/packaging/manifest.test.ts`).
- Add the new per-user config keys to the config table in **CLAUDE.md**
  (§ "Secrets/config convention") and `research-schema`-adjacent docs if
  referenced.
- `dev/try-image-transcribe.ts` — one-shot live smoke test against real
  OpenRouter + a real FS image (mirrors `dev/try-image-read.ts`).
- `src/utils/ocr.ts` — the OpenRouter leg (`runOcr`, `OCR_TIMEOUT_MS`,
  `OCR_MAX_TOKENS`, `MAX_OCR_INPUT_BYTES`, `buildOcrPrompt`), shared with
  `volume_bisect`.
- `src/utils/browse-budget.ts` — the hard image cap (§5.8), shared with
  `image_read` and `volume_bisect`.

## 10. Migration (skills + subagent)

> Shipped, then superseded twice. The `record-extraction` skill named below was
> retired with the extraction rewrite, and the `image-reader` subagent was
> retired on 2026-10-16: a page scan now goes `image_transcribe` (which stages
> it and returns `staged.resultsRef`) → `record-structurer` → `extraction_append`
> (`documents`), as described in §5.5 and `record-structurer-agent-spec.md`. The
> list below is the change as it shipped.

- **`record-extraction/SKILL.md`**: keep delegating the **Image** input path
  to `@plugin:image-reader` (the subagent OCRs every scan with the hosted VLM). The
  skill's prose contract barely changes — it still receives a text
  transcription + extracted-facts list and keeps the NOT-READ→pivot-to-indexes
  behavior. Thread `projectPath` through so the subagent's `image_transcribe`
  call can stage the JPEG (§8.5). For desktop setup, when `image_transcribe`
  errors "no key" the error directs the user to the extension's settings or
  `openRouterApiKey` in `~/.familysearch-mcp/config.json`. Preserve the "reserve image transcription for facts that exist only on
  the image" guidance. (A Sonnet-5 second-opinion escalation was considered and
  **dropped** — the viewer lets a human verify a cite-worthy read against the
  scan; a user-invoked Opus transcription is parked in §15.9.)
- **`image-reader` subagent: one reader only.** Its sole reader is
  `image_transcribe` for every image; it never reads a scan inline with Claude's
  own vision. It returns **text only**, so record-extraction's contract is
  unchanged. Its one tool is `image_transcribe` (`mcp__genealogy__*`),
  `model: claude-sonnet-4-6` (relays/formats text only — the hosted VLM does the OCR),
  and `docs/specs/image-reader-agent-spec.md` is updated to match. Follow the
  **lane rule** (`docs/skill-lifecycle.md` §5): this is a tooling change
  (lane 1).
- File any deferred follow-ups (e.g. multi-image batching) as a GitHub issue in
  the same PR that defers them — `gh issue create --label developer`, see
  `CLAUDE.md` § "Work you find along the way".

## 11. Cost & privacy

- **Cost**: a hosted VLM on OpenRouter is far cheaper per image than Claude
  vision and moves OCR off the main model. Measured 2026-08-30 (§4.5): Gemini
  3.7 Flash $0.0146/page against Opus 5's $0.1418 — roughly $0.58 versus $5.67
  per 40-transcribe research run. The switch from Qwen ($0.0023/page, $0.09 per
  run) gives up ~$0.49 per run to cut hallucinations from 37 to 8.
- **Privacy**: this sends FamilySearch **record scans (PII)** to a third
  party (OpenRouter → an underlying inference provider), where FS OAuth kept
  them first-party. Mitigations to spec: set OpenRouter's
  `provider.data_collection: "deny"` (and consider pinning allowed providers)
  so prompts aren't retained for training; document the change in
  user-facing README/CLAUDE.md so it's a known, consented behavior. Confirm
  this is acceptable to Dallan before shipping — it is a policy decision, not
  just a technical one.

## 12. Fallback if Phase 0 fails — NOT TRIGGERED (Phase 0 passed, PR 723)

*Phase 0 passed, so this fallback is not used; kept as a record of the
alternatives that were considered.* If Qwen (any variant) cannot match the
Claude path on the hard corpus, do **not** ship `image_transcribe`. Fall back to keeping the then-current
`image-reader` subagent (Claude vision) and solving T13's *size* problem by
response-shaping `image_read` itself, per the earlier brainstorm:

- **A — server-side sizing:** probe whether FS DAS (`das/v2/dgs:.../dist.jpg`)
  honors a size/region/quality param (IIIF-style). If so, downscale or
  region-crop server-side with **zero** bundled dependency.
- **B — adaptive re-encode** to a byte budget with jimp (grayscale +
  quality-first, hard floor, refuse-not-mush).
- **C — two-pass region crop:** downscaled overview + full-DPI `region`
  follow-up, preserving legibility on the specific entry.

These are documented so the fallback is a known path, not a restart.

## 13. Testing

### 13.1 Phase 0 experiment
Per §4 — the quality gate. It was the most important test and it preceded
implementation; it passed (PR 723).

### 13.2 Unit tests (`tests/tools/image-transcribe.test.ts`)

Unlike `image_read` (which the mock MCP server **cannot** exercise because it
can't emit image content blocks), this
tool **returns text**, so it is fully unit-testable by mocking `fetch`.
Mirror `tests/tools/wiki-search.test.ts` (stub global `fetch`, mock the
`config.js` getters):

- **Request shape**: given a resolvable imageId, asserts the OpenRouter POST
  carries the configured model, a `data:image/jpeg;base64,...` image_url,
  `Authorization: Bearer <key>`, and `temperature: 0`.
- **Happy path**: mocked OpenRouter response → `transcription` extracted from
  `choices[0].message.content`; metadata populated (model, `sizeBytes`).
- **`lookingFor`**: the OCR request's prompt carries NO `lookingFor` text and
  no FOUND directive; a second, text-only request (no `image_url` part)
  carries the transcription and the expanded key, and `found` comes from its
  final-line marker; a second-call failure or an unparseable reply omits
  `found` with the transcription intact; no second call without `lookingFor`
  or on a truncated read; the staged element carries `found`
  (`tests/tools/image-transcribe.test.ts`, `tests/utils/ocr.test.ts`).
- **Layout cleanup**: lossless on meaningful text (every line with words survives
  byte for byte, in order; inner column padding stays), an ordinary page comes back
  byte-identical, and it is idempotent; the found check, the staged element and the
  digest all read the cleaned text (`tests/utils/staged-compaction.test.ts`,
  `tests/tools/image-transcribe.test.ts`).
- **The one compactor**: the staged and the no-project answer both carry no
  `metadata` or `nameExpansion`; an inline page over the bound is cut at a line
  boundary with a `truncationNotice`, keeps `found`, sets no `truncated`, and
  serializes to 37,000 characters or fewer from a 40,000-character page; the
  compactor is idempotent on every leg (same two files).
- **The page's name**: an `ark` read in a project returns the lookup's
  `imageId` at the top level of the compacted answer, from one `imageGroupLookup`; an
  `imageId` read returns its own; a lookup with no name gives none and still stages the
  place; a reused `ark` read names the page through `imageName` alone, and still answers,
  with no `imageId`, when that throws; a `file` read names none and looks nothing up.
  `tests/utils/image-group.test.ts`: one ARK request yields both the name and the place,
  the name survives a group 403/404 or network failure, a resolver 403/400, a non-JSON body
  or a non-image name gives none, an imageId or DGS URL needs no request, and `imageName`
  shares the ARK cache.
- **No key** → LLM-instruction error, **and `fetch` to OpenRouter is never
  called** (fail closed).
- **OpenRouter non-2xx** → clean `OpenRouter OCR failed: …`.
- **OpenRouter 429/503** → retried at most twice, honouring `Retry-After`, never
  past 20s of waiting or the call's budget, then the same error
  (`tests/utils/ocr.test.ts`, fake timers).
- **OpenRouter unreachable** (fetch rejects) → friendly error.
- **FS fetch 404 / non-image** → reuse and assert the shared-fetch errors.
- **Empty OCR content** → throws (no fabricated transcription).
- **Input validation**: neither/both of imageId/ark; bad formats (reuse
  `image_read`'s cases via the shared resolver). The no-input error names the
  keys received.
- **`imageArk`**: read as `ark` and reported back as `ark`; `ark` and `imageArk`
  naming different images, or an `ark` that is not a string, are refused before
  the key lookup; of one ARK given bare and with `i=`/`cc=`, the side carrying
  them is read; `imageArk` beside `imageId` is two forms; a query string is
  stripped from a DGS URL, and the film viewer link still built. The respelling table itself is unit-tested in
  `tests/utils/fs-image-fetch.test.ts`.

### 13.3 Image-prep unit tests — not applicable

Pre-processing was decided against (§7, PR 723), so there is no `image-prep`
module to test.

### 13.4 Missing-key message

`OPENROUTER_API_KEY_MISSING_MESSAGE` names the config file path and field, and
does not instruct Claude to receive the key via a tool (`image-transcribe.test.ts`).

### 13.5 e2e validation gate (the real T13 proof)

Re-run the T13-failing fixtures with `image_transcribe` wired into
record-extraction — including `clark-parents` and the birk/cruz/zuniga/bottem
scenarios from the closing report. The landing gate is a scored run in which:

- an image that **previously hard-refused** (>700 KB raw) now yields a
  transcription and the facts land as assertions;
- the transcription is a **genuine read** (the historical `clark-parents`
  run *fabricated* its image read — a run that merely finishes is **not**
  sufficient);
- **≥2 scans across separate calls** succeed, confirming the transport-cap /
  accumulation failure mode is gone (it should be structurally impossible now
  — the bytes never enter the transcript — but prove it end-to-end).

Record the passing scored run + `.ann.json` per the usual e2e gate.

## 14. Files to create / modify

> Shipped, then superseded. `image-reader` and its spec were retired on 2026-10-16,
> so the list below is the change list as it stood when this tool shipped.

**Create**
- `docs/specs/image-transcribe-tool-spec.md` (this doc)
- `src/tools/image-transcribe.ts`
- `src/types/image-transcribe.ts`
- `src/utils/fs-image-fetch.ts` (lifted from `image-read.ts`)
- `src/utils/image-store.ts` *(image-persistence: save + TTL-GC, §8.5)*
- `dev/try-image-transcribe.ts` — `--project <dir> --file uploads/<name>`
- `tests/tools/image-transcribe.test.ts`
- Phase 0 results write-up *(done: PR 723; the model-comparison conclusions live in §5 of this spec — Qwen 67% / Sonnet 5 76% / Sonnet 4.6 60% on hard hands, **superseded by §4.5**, and why an opt-in Sonnet-5 second opinion was dropped)*

**Modify**
- `src/types/auth.ts` — `openRouterApiKey`, `openRouterModel` on `AppConfig`
- `src/auth/config.ts` — `getOpenRouterApiKey`, `getOpenRouterModel`, default
  slug constant, missing-key message
- `src/tools/image-read.ts` — use the shared fetcher (dedupe only)
- `src/tool-schemas.ts` — register the new schema
- `src/server.ts` — dispatch it
- `manifest.json` — add the tool name
- `packages/engine/plugin/skills/record-extraction/SKILL.md` — route Image
  path to `image_transcribe`
- `docs/specs/image-read-spec.md` — cross-reference
- `CLAUDE.md` — new per-user config keys in the config table
- A GitHub issue per deferred follow-up (e.g. multi-image batching), filed in
  the same PR — see root `CLAUDE.md` § "Work you find along the way"

*Uploaded-file input, payload cap and staging:*
- `src/tools/image-transcribe.ts` — `file` input, `MAX_OCR_INPUT_BYTES`, staging + `digest`
- `src/types/image-transcribe.ts` — `file`, `staged`, `stagingError`, `digest`, `StagedTranscription`
- `src/utils/results-staging.ts` — `STAGING_SEARCH_TOOLS` beside a wider `STAGING_CAPABLE_TOOLS`
- `src/tools/record-read.ts` + `src/types/record-read.ts` — a live read with `projectPath` stages the record
- `src/tools/person-read.ts` — narrows the widened return; `src/tools/sidecar-read.ts` — `not_text` points at `image_transcribe({ file })`
- `tests/tools/{image-transcribe,record-read,no-project,research-log-append,sidecar-read}.test.ts`, `tests/utils/results-staging.test.ts`
- `eval/harness/tests/unit/test_mock_mcp.py` (parity lint compares the SEARCH sets), `eval/CLAUDE.md` (parity list)
- `docs/specs/search-result-staging-spec.md` §2 / §5 / §11, `old-server:docs/specs/sidecar-read-tool-spec.md` §7, `docs/catalog.md`

*Extracted for `volume_bisect` — behaviour unchanged, 88/88 of this tool's tests
passed unedited across the move:*
- `src/utils/ocr.ts` — the OpenRouter leg. The code moved unchanged; the
  constants' measured derivations (the 126-call `OCR_MAX_TOKENS` scan, the
  14-25 MiB upload case, the 70/70 and 46/46 transport probes) stayed in this
  spec rather than travelling with them, so read §5 here for provenance
- `src/utils/browse-budget.ts` — the browse counter, lifted whole (it became the
  hard image cap on 2026-10-01)
- `src/tools/image-transcribe.ts` — imports both; re-exports
  `OCR_MAX_TOKENS` and `MAX_OCR_INPUT_BYTES` so
  existing importers keep their paths
- `docs/specs/volume-bisect-tool-spec.md` — the second producer's contract

*Image-group place (§5.5.1):*
- `src/utils/image-group.ts` — `imageGroupPlace`, and the group-id resolution and metadata
  fetch lifted from `image-search.ts`, which imports them
- `src/tools/image-transcribe.ts` — the lookup beside the fetch, `source.place` on the staged element
- `src/types/image-transcribe.ts` — `place` on `StagedTranscription.source`
- `tests/utils/image-group.test.ts`, `tests/tools/image-transcribe.test.ts`

*Image-persistence increment (§8.5):*
- `src/tools/research-append.ts` — TTL-GC sweep of unreferenced `images/*.jpg` after each write
- `docs/specs/schemas/research.schema.json` + `packages/schema/schemas/research.schema.json` — add `sources[].image_filename`
- `packages/schema/src/index.ts` — mirror `image_filename` on the `Source` type
- `packages/engine/mcp-server/src/validation/validator.ts` — allow `image_filename` on the source field set
- `docs/specs/research-schema-spec.md` — `image_filename` prose row
- `packages/engine/plugin/agents/image-reader.md` + `.../skills/record-extraction/SKILL.md` — thread `project_path` → `imageRef` → `image_filename`

*Hosted + e2e key bridges (§6.5):*
- `apps/server/app/config.py` — `openrouter_api_key` on `Settings`
- `apps/server/app/fs_oauth.py` (+ `sessions.py`) — `write_config` sibling writing sandbox `config.json`
- `eval/harness/e2e/` setup — stage `OPENROUTER_API_KEY` from `eval/.env` into `config.json`
- `eval/Setup.bat` — write `OPENROUTER_API_KEY` into `eval/.env`

*Electron viewer (fast-follow):*
- `apps/electron/src/main` + `packages/viewer-ui` (+ `transport.ts`) — display the saved scan

**Keep + extend (not retire)**
- `packages/engine/plugin/agents/image-reader.md` — make `image_transcribe`
  the **sole** reader for every image; drop the inline `image_read`
  path; `model` stays **claude-sonnet-4-6** (the agent relays/formats text
  only — the hosted VLM does the OCR).
- `docs/specs/image-reader-agent-spec.md` — document the single-reader design.

## 15. Open questions for the researcher

1. ~~**Exact model + tier.**~~ RE-DECIDED 2026-08-30 (§4.5): `google/gemini-3.7-flash`.
   Was `qwen/qwen3-vl-235b-a22b-instruct`
   — Instruct, not Thinking; raw bytes. This is the §6.3 default.
2. ~~**Does prep help, and which steps?**~~ RESOLVED (PR 723): no — prep hurt
   accuracy and doubled hallucinations. No `jimp`.
3. ~~**Prompt/language hinting.**~~ ANSWERED 2026-12-02 (§4.5, "German-script
   Fable-keyed re-measurement"): no benefit measured on a 3-page German-script
   sample. A language hint gave Gemini a small field-accuracy bump (60%→63%)
   but did not reduce the wrong-unmarked-name count (33→35); it does not
   reliably make the model less confidently wrong. Default prompt unchanged.
4. **OpenRouter rate limits / latency / provider routing** for the chosen
   model, and whether `provider.data_collection: "deny"` narrows availability
   or raises cost.
5. **Privacy sign-off.** Is sending FS record scans to OpenRouter acceptable
   (§11)? Policy call for Dallan.
6. ~~**Partial-win handling.**~~ RESOLVED (PR 723): one model is the sole reader
   for all record types incl. German — no per-record-type split. A Sonnet-5 second
   opinion was considered and dropped (the viewer lets a human verify a
   cite-worthy read against the scan; a user-invoked Opus transcription is
   parked in §15.9 below).
7. **Batching / cost.** Worth a multi-image call later, or is one-per-call
   fine? (Kept out of v1.)
8. ~~**Fallback if OpenRouter is down** at runtime.~~ RESOLVED 2026-08-30 — see
   §5.9. Degrade to a clean NOT-READ→pivot-to-indexes still holds, but only
   after **one** bounded retry on a transport failure, or up to two on a
   429/503.
9. **User-invoked Opus transcription ("Flow 2") — parked, not requested.**
   Brainstormed alongside this spec and never asked for by a user, so it is
   recorded here rather than carried as work. The research workflow stays on
   **one default reader**; this would let a user ask Claude to transcribe *one specific*
   image with **Opus** on demand (premium, higher accuracy). Recommended shape:
   a user-only tool `image_transcribe_opus`, a thin wrapper over the same
   host-side OCR helper with the model pinned to an Opus slug **via OpenRouter**
   (so it inherits any-size + text-out + no base64 — the bytes never cross the
   MCP stdio transport), which the research skills do **not** list in
   `allowed-tools`; invoked by the main session on request or a
   `/transcribe-image` command. Present the transcription; optionally write it
   into the source's `transcription` (the tool can already persist the scan via
   `projectPath`). Ideal future UX: a "Transcribe with Opus" button in the
   viewer beside the saved scan — needs a viewer→action channel. Open impl
   detail: Opus via OpenRouter (reuses the key; may lag the latest 4.8) vs the
   Anthropic API directly (latest, needs an Anthropic-key path). Revisit only
   on a real user request.

## 16. References

- `docs/record-extraction-consolidation-closing-report.md` §1 (T13)
- `docs/specs/image-read-spec.md` (`image_read`'s inline-base64 path is used by
  no agent; it stays only for the pixel consumer, and its transport floor still
  guards that single read)
- `docs/specs/image-reader-agent-spec.md` (deleted with the subagent; its OCR
  prompt and output protocol live on in this tool's prompt)
- `~/pioneeracademy/book-to-tree/backend/src/book_to_tree/ocr/image_prep.py`
  (`enhance_for_ocr` — the prep pipeline the spike evaluated and rejected; §7)
- `src/tools/wiki-search.ts` + `tests/tools/wiki-search.test.ts` (HTTP-tool
  and mocked-`fetch` test patterns to mirror)
- `src/auth/config.ts` (`loadConfig`/`get*` — key-storage
  pattern to follow)
- `docs/skill-lifecycle.md` §5 (lane rule for the SKILL.md migration)
