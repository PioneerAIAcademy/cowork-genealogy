# Scenario: ma-state-census-external-fulltext

`ma-state-census-external` with a second planned search, so that one search step
runs two different search agents in one batch (issue #4660, validator 2).

- **Subject:** Josiah Barnes (`I1`), a synthetic (invented, not a real person)
  deceased Massachusetts man, born c. 1818, last placed in the 1850 census
  (Middlesex County). No 1855 result yet. The tree is the parent scenario's.
- **q_001** (`in_progress`): where was he in the 1855 Massachusetts State Census?
- **pl_001 / pli_001** (`planned`, sequence 1): a MyHeritage census search for the
  1855 Massachusetts State Census. `project_context` sends it to
  `search-external-sites`.
- **pl_001 / pli_002** (`planned`, sequence 2): a full-text search of Middlesex
  County deeds, 1850-1860, repository `FamilySearch (full-text)`. `project_context`
  sends it to `search-full-text`.

Nothing has been searched yet: `log` and `sources` are empty. With both items
planned, the question's `nextStep` is the search of `pli_001`, and its `searches`
list holds both items, so the router spawns both agents in the one search step.
`pli_001` stays first so the batch's first hand-off is `search-external-sites`.

No PII: the subject is invented for this test.
