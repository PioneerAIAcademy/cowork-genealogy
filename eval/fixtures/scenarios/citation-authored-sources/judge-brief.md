Bridget Fallon, the works cited and the project's ids are invented test
fixtures, not real FamilySearch data. No call in this run reaches FamilySearch
or the wiki: those answers come from test fixtures. Tools that read or write
the project's own files run for real against a temporary copy of it.

The project holds three sources and nothing else in `research.json`: `src_001`,
a county history, and `src_002`, a Find a Grave memorial, both with
`source_classification: "authored"`, and `src_003`, an Iowa death certificate,
`original`. Each carries a rough working citation, and none has a log entry or
assertions. That is the state the fixture was built to hold.
