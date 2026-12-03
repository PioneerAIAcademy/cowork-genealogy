The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

The scenario is `mid-research-flynn` with one more search: `log_006`, a
`negative` `record_search` of the 1870 census with no plan item. Five sources,
`src_005` to `src_009`, have no log entry (`log_entry_id` is null) and no
assertions; they are left unworked on purpose. `I3` Mary and `I4` James Flynn
are name-only persons from earlier research, and their links to `I2` Thomas
(`R2`, `R3`) cite the St. Mary's baptismal registers (`S5`), not a census. That
is the state the fixture was built to hold.
