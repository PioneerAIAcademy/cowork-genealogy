The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

Every item of `pl_001`, `pli_001` to `pli_004`, is `completed`, each with one
search. The tree holds Thomas Flynn (`I2`) and Mary Doyle (`I3`) with no
relationship to Patrick (`I1`) or to each other. The marriage assertion `a_001`
is linked to both of them, and the death certificate's `a_002` to `I1`. `q_001`
is `in_progress` with no search stop. That is the state the fixture was built
to hold.
