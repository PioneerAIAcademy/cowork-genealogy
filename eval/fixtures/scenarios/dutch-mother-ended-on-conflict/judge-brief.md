No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

The project is saved just after a proof summary was written. Every item of
`pl_001`, `pli_001` to `pli_009`, is `completed`, each with one search,
`log_001` to `log_009`, and `pl_001` is `completed`. Conflict `c_001` is
`unresolved`, and its `weighed_log_entry_ids` names all nine of those searches.
`ps_001` is at `not_proved` with `shortfall: "conflict"`, and `q_001` is still
`in_progress`. That is the state the fixture was built to hold.
