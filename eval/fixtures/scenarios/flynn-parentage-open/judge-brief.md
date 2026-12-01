The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

The scenario is `flynn-parentage-not-proved` with `q_001` set back to
`in_progress` and its search stop cleared. Every item of `pl_001`, `pli_001` to
`pli_004`, is `completed`. The two candidate fathers, Thomas (`I2`) and Michael
Flynn (`I3`), are held as two `active` hypotheses, `h_001` and `h_002`;
`conflicts` and `proof_summaries` are empty, and the tree holds no
relationships. That is the state the fixture was built to hold.
