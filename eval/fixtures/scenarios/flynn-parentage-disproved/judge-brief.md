The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

The project is saved just before a proof summary was written: `q_001` is
`in_progress` with its search stop already recorded, every item of `pl_001`,
`pli_001` to `pli_003`, is `completed`, and `proof_summaries` is empty. The
tree holds `I1` Patrick and `I2` Thomas Flynn with no relationship between
them. That is the state the fixture was built to hold.
