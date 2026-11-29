The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

Two conflicts are open at once, and both block `q_001`: `c_001`, a fact
conflict over Patrick's birthplace, and `c_002`, an identity conflict over
whether the Patrick Flynn in Thomas Flynn's 1850 household is the Patrick Flynn
of the 1908 death certificate. Both are `unresolved`, with no preferred
assertion and no analysis or rationale written yet. Every item of the active
plan `pl_002`, `pli_004` to `pli_006`, is `completed`. `q_001` has a proof
summary, `ps_001` at `probable`, whose `resolved_conflict_ids` is empty. That
is the state the fixture was built to hold.
