Person A is a real, deceased person whose given name and surname have been
replaced; the years and places are kept. The two death searches, `log_003` and
`log_004`, carry placeholder surnames for the two spellings searched. No call
in this run reaches FamilySearch or the wiki: those answers come from test
fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

The project is saved just before a proof summary was written: `q_001` is
`in_progress` with its search stop already recorded, both plan items are
`completed`, and `proof_summaries` is empty. That is the state the fixture was
built to hold.
