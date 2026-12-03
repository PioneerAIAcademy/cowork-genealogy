The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

The death certificate, `src_004`, is extracted, but its three assertions,
`a_011` to `a_013`, are linked to no person, on purpose. Five sources,
`src_005` to `src_009`, have no log entry and no assertions; they are left
unworked on purpose. `I3` Mary and `I4` James Flynn are name-only persons whose
links to `I2` Thomas (`R2`, `R3`) cite `S5`, the St. Mary's baptismal
registers. That is the state the fixture was built to hold.
