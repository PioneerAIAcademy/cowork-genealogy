The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

The project is saved right after a search and before extraction: `log_001` is a
`record_search` with no plan item, and its `results/log_001.json` sidecar ships
with the scenario. `sources`, `assertions` and `questions` are empty, and the
tree holds `I1` Patrick Flynn alone, with no facts. That is the state the
fixture was built to hold.
