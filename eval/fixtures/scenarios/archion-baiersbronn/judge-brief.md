Katharina Seeger and the project's ids are invented test fixtures, not real
FamilySearch data; the Archion parish page is real. No call in this run reaches
FamilySearch or the wiki: those answers come from test fixtures. Tools that
read or write the project's own files run for real against a temporary copy of
it.

The project is saved before its first search: `pl_001` holds one item,
`pli_001`, planned against Archion, and `log`, `sources` and `assertions` are
empty. The locality entry `loc_001` is short and hand-built for this scenario:
its one quirk carries the Archion parish page, and it is not the full wiki
text. That is the state the fixture was built to hold.
