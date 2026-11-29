The state is carved from a recorded e2e run, with its names fictionalized to
the Flynn names these fixtures use: no personal details from that run are
carried over. No call in this run reaches FamilySearch or the wiki: those
answers come from test fixtures, and the `same_person` scores for the groom's
father and mother are illustrative values chosen for these tests, not measured
ones. Tools that read or write the project's own files run for real against a
temporary copy of it.

The tree holds `I1` Thomas Flynn and `I2` Bridget Sheehy, a couple (`RT1`), and
no other person; `starting-tree.gedcomx.json` holds the same two. The project
holds one search, `log_001` for `pli_001`, with its results in
`results/log_001.json`, and its record, `src_001`, an 1887 marriage, with nine
assertions, `a_001` to `a_009`, none yet linked to a person. That is the state
the fixture was built to hold.
