No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

The project is saved just before a proof summary was written: `q_001` is
already `exhaustive_declared`, with a search stop of `question_answered` that
cites `log_001`, the one search; its plan item, `pli_001`, is `completed`, and
`proof_summaries` is empty. That is the state the fixture was built to hold.
