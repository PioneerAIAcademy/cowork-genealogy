No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

The project is saved right after it was created: `research.json` holds the
project and the researcher profile, and every other section is empty. The tree
holds Ellen (`BRNN-MOM`) and Patrick Brannon (`BRNN-DAD`) as a couple, and
three children of both: James (`BRNN-CH1`, born 1892), Catherine (`BRNN-CH2`,
born 1895) and Thomas (`BRNN-CH3`, born 1904). No child has a death date. The
census counts are not in the fixture: they come in the test's message. That is
the state the fixture was built to hold.
