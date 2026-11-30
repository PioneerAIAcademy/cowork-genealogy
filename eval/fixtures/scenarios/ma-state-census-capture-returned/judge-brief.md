Josiah Barnes and the project's ids are invented test fixtures, not real
FamilySearch data. No call in this run reaches FamilySearch or the wiki: those
answers come from test fixtures. Tools that read or write the project's own
files run for real against a temporary copy of it.

The researcher profile lists a MyHeritage subscription. `log_001` opened a
hand-off to MyHeritage for the 1855 Massachusetts State Census, and `log_002`
closes it on the same `url_generated`, with `capture_received: true`, no
capture file, and the record page's pasted text in its `notes`. `pli_001` is
`completed`. `sources` and `assertions` are empty. That is the state the
fixture was built to hold.
