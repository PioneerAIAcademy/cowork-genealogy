The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

The tree holds `I1` Patrick Flynn, born about 1845 in Clare, with `I2` Thomas
Flynn and `I3` Mary Doyle as his parents (`RT1`, `RT2`). The project holds one
record, read with `record_read` and logged as `log_001` with no plan item: the
Kilrush baptism, `src_001`, with three assertions, `a_001` to `a_003`, none yet
linked to a person. `starting-tree.gedcomx.json` holds the same persons as the
tree. That is the state the fixture was built to hold.
