The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

`q_001` has no plan yet: the only plan, `pl_001`, belongs to `q_002`, the 1850
census question, and is `completed`. Hypothesis `h_001` is `active`, and the
proof summary `ps_001` for `q_001` is at `possible`. The project holds two
sources, `src_001` and `src_002`, both from the 1850 census. The tree is
carried over from `mid-research-flynn`: Patrick's death fact `F2` and the
parent link `R1` cite `S2` and `S3`, the 1860 census and the death certificate,
which `research.json` does not hold, and tree source `S4` is cited by nothing.
That is the state the fixture was built to hold.
