The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

The tree holds Thomas (`I2`) and Mary Flynn (`I3`), each linked to Patrick
(`I1`) by a ParentChild relationship (`RT1`, `RT2`), and no Couple relationship
between them. The church marriage register search, `pli_003`, is `completed`
with one search, `log_005`; its source, `src_005`, holds one marriage
assertion, `a_005`. `person_evidence` is empty, so no assertion is linked to a
person. That is the state the fixture was built to hold.
