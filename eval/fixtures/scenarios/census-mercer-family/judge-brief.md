No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

The project is saved right after it was created: `research.json` holds the
project and the researcher profile, and every other section is empty. The tree
holds Margaret (`I1`) and Thomas Mercer (`I2`) as a couple, and six children of
both: Mary (`I3`, born 1889), John (`I4`, 1891), Anna (`I5`, 1893), Edward
(`I6`, 1896), Grace (`I7`, 1898) and William (`I8`, 1906). No child has a death
date. The census counts are not in the fixture: they come in the test's
message. That is the state the fixture was built to hold.
