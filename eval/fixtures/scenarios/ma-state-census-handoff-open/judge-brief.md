Josiah Barnes and the project's ids are invented test fixtures, not real
FamilySearch data. No call in this run reaches FamilySearch or the wiki: those
answers come from test fixtures. Tools that read or write the project's own
files run for real against a temporary copy of it.

The researcher profile lists a MyHeritage subscription. `log_001` is an open
hand-off to MyHeritage for the 1855 Massachusetts State Census: an
`external_site` entry with `outcome: "partial"` and `capture_received: false`.
`pli_001` is `in_progress`, and `sources` and `assertions` are empty. That is
the state the fixture was built to hold.
