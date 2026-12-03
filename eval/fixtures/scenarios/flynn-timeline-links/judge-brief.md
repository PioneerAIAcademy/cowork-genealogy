The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

Five sources, `src_005` to `src_009`, have no log entry (`log_entry_id` is
null) and no assertions. They were added after the logged searches and are left
unworked on purpose. `I3` Mary and `I4` James Flynn are name-only persons from
earlier research, and their links to `I2` Thomas (`R2`, `R3`) cite the St.
Mary's baptismal registers (`S5`), not a census.

`I1` is also linked to `a_002`, `a_003`, `a_008`, `a_009`, `a_011` and `a_012`
(`pe_007` to `pe_012`). The timeline `t_001` belongs to hypothesis `h_001`.
`pli_006` is `in_progress`. That is the state the fixture was built to hold.
