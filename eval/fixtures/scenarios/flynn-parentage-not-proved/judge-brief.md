The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

The project is saved just before a proof summary was written: `q_001` is
`exhaustive_declared`, with a search stop of `record_exhausted`, every item of
`pl_001`, `pli_001` to `pli_004`, is `completed`, and `proof_summaries` is
empty. The two candidate fathers, Thomas and Michael Flynn, are held as two
`active` hypotheses, `h_001` and `h_002`, not as a conflict: `conflicts` is
empty on purpose. The tree holds `I1` Patrick, `I2` Thomas and `I3` Michael
Flynn with no relationships between them. That is the state the fixture was
built to hold.
