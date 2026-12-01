No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

The project is saved as it stands right after it was created, with an objective
that names no person: `questions`, `plans`, `log`, `sources` and `assertions`
are empty, and so is the tree. The records each test extracts are unrelated to
one another on purpose. That is the state the fixture was built to hold.
