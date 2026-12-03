The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

The project is saved with its searches done but no proof written: `q_001` is
`resolved` with its search stop recorded, every plan item is `completed`, and
`project.status` is `completed`, but `proof_summaries` is empty. The project
this one was copied from had a proof summary, taken out on purpose. The tree
holds `I1` Patrick and `I2` Thomas Flynn with no relationship between them.
That is the state the fixture was built to hold.
