No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

The project is saved just before a proof summary was written. Every item of
`pl_001`, `pli_001` to `pli_009`, is `completed`, each with one search,
`log_001` to `log_009`. Conflict `c_001` is `unresolved`, and its
`weighed_log_entry_ids` names all nine of those searches. `q_001` is
`in_progress` with no search stop, and `proof_summaries` is empty. That is the
state the fixture was built to hold.
