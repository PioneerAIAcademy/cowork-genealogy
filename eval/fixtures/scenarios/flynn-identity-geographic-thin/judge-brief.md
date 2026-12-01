The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

The scenario was cut down from `flynn-identity-geographic`: the 1860 census and
the 1908 death certificate were removed with their log entries, assertions,
links and tree sources, along with the birthplace conflict and the proof
summary. So the ids skip src_003, src_004, a_008 to a_013, log_004, log_005,
pe_004 and pe_005, and the tree has no S2 or S3. `pli_004` and `pli_005` are
`planned` again, and `h_001` is `active`. Two conflicts remain, `c_002` and
`c_003`, both `unresolved`, with no preferred assertion and no analysis or
rationale written yet. That is the state the fixture was built to hold.
