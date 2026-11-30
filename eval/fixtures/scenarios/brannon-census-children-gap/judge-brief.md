No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

The project is saved right after it was created: `research.json` holds the
project and its objective, and every other section is empty. The tree holds
Ellen (`I1`) and Patrick Brannon (`I2`) as a couple, and three children: James
(`I3`, born 1892), Catherine (`I4`, born 1895) and Thomas (`I5`, born 1904).
The census counts are not in the fixture: they come in the test's message. That
is the state the fixture was built to hold.
