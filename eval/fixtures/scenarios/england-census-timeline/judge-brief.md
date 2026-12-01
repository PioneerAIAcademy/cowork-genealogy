No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

The project holds one source, `src_001`, with no log entry, and four assertions
from it, `a_001` to `a_004`, all linked to `I1`. `plans`, `log` and `timelines`
are empty. The scenario is kept small on purpose: one person, four facts. That
is the state the fixture was built to hold.
