The persons in this project are authored test fixtures with FamilySearch shaped
ids, not real FamilySearch profiles. No call in this run reaches FamilySearch
or the wiki: those answers come from test fixtures. Tools that read or write
the project's own files run for real against a temporary copy of it.

The project's tree and the mocked FamilySearch responses differ by design, as
in `christian-hole-quality`. The subject is `I1` in the tree, with `KD96-TV2`
in his `ark`; the mocked `person_read` for `KD96-TV2` is the FamilySearch
profile, and the tree holds facts that profile does not, among them a
Residence, `F17`, dated 1950. `KD96-TV4` carries a late Residence of its own
and `KD96-TV5` is a duplicate stub of the son; both were put there on purpose.
`research.json` holds the project record and nothing else: no questions, plans,
sources or assertions. That is the state the fixture was built to hold.
