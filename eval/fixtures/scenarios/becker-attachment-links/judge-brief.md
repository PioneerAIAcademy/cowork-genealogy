No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

The project holds two census records, each read with `record_read` and logged
with no plan item: the 1900 census as `src_001`, with assertions `a_001` to
`a_034`, and the 1910 census as `src_002`, with `a_035` to `a_065`. No
assertion carries a question id. The 13 links, `pe_001` to `pe_013`, join
`a_001` to `a_006` and `a_035` to `a_041` to `I1`, and every one is an
attachment link: `speculative`, with no `match_score` and the rationale "Linked
because FamilySearch has this record attached to this person; not verified."
The other household members are linked to no one. `questions` and `timelines`
are empty. In the tree, `I1` John Becker has three sources attached at the
person level: `S1`, `S2` and `S3`, a family photograph, which was not
extracted. That is the state the fixture was built to hold.
