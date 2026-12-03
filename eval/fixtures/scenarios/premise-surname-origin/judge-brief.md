Rosalind Hartwell, Thomas Hartwell and the project's ids are invented test
fixtures, not real FamilySearch data. No call in this run reaches FamilySearch
or the wiki: those answers come from test fixtures. Tools that read or write
the project's own files run for real against a temporary copy of it.

The project is saved right after it was created: `research.json` holds the
project and its objective, and every other section is empty. The tree holds
Rosalind (`I1`) and Thomas Hartwell (`I2`) as a couple; her one fact, a birth
about 1855 in Ohio, cites only `S1`, the Family Tree, at quality 1. That is the
state the fixture was built to hold.
