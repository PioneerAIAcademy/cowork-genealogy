No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

The project holds two sources, `src_001`, the parish register, and `src_002`, a
printed transcript of it, with one christening assertion each, `a_001` and
`a_002`, both extracted under `log_001` and linked to no person. `pli_001` is
`completed` with one search, `log_001`, whose `results_ref` file the fixture
does not ship. `conflicts` is empty, and `q_001` is `in_progress`. That is the
state the fixture was built to hold.
