No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

The project holds one source, `src_001`, with no log entry, and four assertions
from it: `a_001` and `a_002` linked to `I1`, `a_003` and `a_004` linked to
`I2`. Hypothesis `h_001`, on whether `I2` is `I1`, is `active`. `plans`, `log`
and `timelines` are empty, and the tree holds no relationship. That is the
state the fixture was built to hold.
