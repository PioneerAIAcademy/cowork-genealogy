The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

The project is saved after four searches and their extraction, before any
identity resolution: `log_001` to `log_003` for `pli_001` and `log_004` for
`pli_002`, each with its results in `results/`, and one source from each,
`src_001` to `src_004`. None of their five assertions, `a_001` to `a_005`, is
linked to a person. `starting-tree.gedcomx.json` holds the same persons as the
tree, `I1` to `I3`: every one of them was in the tree before this research
began. That is the state the fixture was built to hold.
