# OCR answer keys

Answer keys for `dev/try-ocr-compare.ts` / `dev/try-ocr-grade.ts`, used for the
`typed / human` and `hard / Fable-key` cells of the OCR model comparison.

The `holt-*` files (below) are **human-verified transcriptions**, not a model's
output. That is the whole reason the `typed / human` cell can be trusted
absolutely, because everywhere else the key is itself a model transcription.

The three German-script files (`german-kurrent`, `luxembourg-1819`,
`neubronn-1849`, added for issue #4404) are **not** human-verified in that
sense. Nobody on the team reads German Kurrent script, so — per Dallan Quass's
2026-12-01 direction — they were transcribed by Claude (model: Fable 5.2),
each page read in multiple independent passes, with disagreements between
passes marked `[illegible]` rather than resolved by guessing. mercyokum
reconciled the passes and owns these three files. Treat the `hard / Fable-key`
cell as "graded against a disagreement-checked model reading," not as
independent ground truth — it is a step up from the single-pass `hard /
opus-4-8` cell, not the same guarantee the `typed / human` cell gives. It is
also, like the `hard / opus-4-8` cell, a Claude-model reading, so a Claude
candidate (Opus 5) scoring best against it may be partly same-model
favoritism, not purely a reading difference. See "German-script pages" below
for open discrepancies this surfaced.

## Provenance

Source: the `book-to-tree` sibling repo, commit `e7d5c6a` ("Stage 0 OCR pipeline
(Qwen VL via AWS Bedrock) with page-number output"), path
`data/ocr_gold/readable/*.txt`.

`backend/src/book_to_tree/ocr/eval/runner.py:5` at that commit describes
`data/ocr_gold/` as "hand-verified gold canonical output". The `readable/` files
are a `render_readable()` rendering of the canonical gold TSVs; the TSVs
themselves are not recoverable (gitignored, and absent from every commit).

**The gold is not a copy of a model run.** Page 92's gold reads `EUNICE⁶` where
that same commit's Qwen-VL output reads `EUNICE⁵`, and the two differ
structurally elsewhere.

These files were deleted from `book-to-tree` in `ace9132` (2026-05-28) and never
restored, so this directory is the only live copy.

## What was changed on the way in

Two `render_readable` artifacts were stripped, because neither is on the page and
a model could not produce them:

1. The `═══ <ark-stem> ═══` header line — **present on 9 of the 11 files, absent
   on 2** (`holt-059`, `holt-160`). Detected per file, not assumed.
2. The two-space indent applied to every content line.

Nothing else was altered. Printed page numbers and running heads ("HOLT
FAMILY. 79") are genuine page content and are kept.

## The pages

Frederick Holt, *Holt genealogy* — printed, typeset 19th-century book pages.
Slugs are book order from `book-to-tree`'s `backend/data/image-order-ark.tsv`;
each is fetchable as `ark:/61903/3:1:<stem>` (verified 2026-08-30: these resolve
to `image/jpeg` through the same path `try-ocr-compare.ts` uses for record scans).

| slug | ARK | book order | key chars |
|---|---|---|---|
| `holt-004` | `3:1:3Q9M-CSDM-2S31-B` | 4 | 7 |
| `holt-042` | `3:1:3Q9M-CSDM-2S31-F` | 42 | 1965 |
| `holt-045` | `3:1:3Q9M-CSDM-2S31-H` | 45 | 2263 |
| `holt-058` | `3:1:3Q9M-CSDM-2S31-P` | 58 | 2530 |
| `holt-059` | `3:1:3Q9M-CSDM-2S31-V` | 59 | 2184 |
| `holt-069` | `3:1:3Q9M-CSDM-2S31-T` | 69 | 2337 |
| `holt-092` | `3:1:3Q9M-CSDM-2S31-3` | 92 | 1809 |
| `holt-098` | `3:1:3Q9M-CSDM-2S31-D` | 98 | 2189 |
| `holt-160` | `3:1:3Q9M-CSDM-2S32-3` | 160 | 1379 |
| `holt-175` | `3:1:3Q9M-CSDM-2S31-G` | 175 | 1709 |
| `holt-187` | `3:1:3Q9M-CSDM-2S31-9` | 187 | 1816 |

`holt-004` is front matter and its key is 7 characters. It is committed
deliberately rather than hand-excluded: the grader's degenerate-key guard drops
any key under 50 characters, so one rule covers both key sources. Because that
guard is applied **per key source**, a page dropped under either key is dropped
under both — otherwise the two typed cells would be averaged over different page
sets.

## German-script pages (issue #4404)

| slug | ARK / image id | key chars | provenance |
|---|---|---|---|
| `german-kurrent` | `3:1:3Q9M-CSQR-S57W` | 3839 | Fable 5.2, multiple passes reconciled by mercyokum (Dallan Quass direction, 2026-12-01) |
| `luxembourg-1819` | `3:1:3QS7-897J-Q396` | 7448 | Fable 5.2, multiple passes reconciled by mercyokum (Dallan Quass direction, 2026-12-01) |
| `neubronn-1849` | imageId `101829349_00786` | 5015 | Fable 5.2, multiple passes reconciled by mercyokum (Dallan Quass direction, 2026-12-01) |

Discrepancies these three surfaced against other human-sourced facts. The
first is resolved; the second was briefly marked resolved and then reverted
on review:

- ~~**neubronn-1849, entry 1, bride's mother's maiden name.**~~ RESOLVED
  2026-12-01: "Meeder." The reconciled reading gave "Mee" / "der." (Meeder);
  the #4337 feedback tester's own correction for this word said "Melder."
  Settled by direct inspection of a high-resolution crop: the stroke after
  "Mee" is a low trailing flourish, not a tall ascending loop, which Kurrent
  "l" requires (compare "Gerlinger" in the entry below it on the same page).
  Explicitly lead-authorized to settle this one by loop height — a plain
  visual fact, not a reading of the language.
- **luxembourg-1819, entry 37.** The independent FamilySearch index for this
  entry gives father "Kuntzigne" and place "Obercorn." Checked by direct
  high-resolution inspection: **place** — the residence mention clearly
  starts "Niederk-," ruling out "Ober-" as the literal text, so the key
  marks it `Niederk[illegible]` (the film's own catalog metadata separately
  gives "Obercorn" as the register's broader jurisdiction, which doesn't
  have to match one declarant's village). The entry's other mention of the
  same place (the birthplace) previously wrote "Niederkorn" out in full,
  overclaiming beyond what was independently confirmed — it now also reads
  `Niederk[illegible]`. **Surname — reverted to `[illegible]` on review
  (2026-12-02).** One rounded hump after "Kuntzi-" and a final hooked loop
  that could be the Kurrent word-final "-er" ligature read as "Kuntziger,"
  briefly committed as RESOLVED, then reverted: unlike the Meeder/Melder
  loop-height test, nobody authorized overriding an independent index
  reading here, and recognizing a specific orthographic convention isn't a
  plain visual fact a non-reader can assert over it. Kuntziger, Kuntzigen,
  Kunziger and Kuntzigne are left as open candidates, matching the key.
