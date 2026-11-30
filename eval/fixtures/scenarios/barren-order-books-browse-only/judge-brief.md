Nathaniel Coombs and the project's ids are invented test fixtures, not real
FamilySearch data; the place and the record series are real. No call in this
run reaches FamilySearch or the wiki: those answers come from test fixtures.
Tools that read or write the project's own files run for real against a
temporary copy of it.

The project is saved after two searches for `q_001`: `pli_001` and `pli_002`
are `completed`, each logged `negative` (`log_001`, `log_002`), and `pli_003`,
the Barren County court order books, is `planned`. `sources` and `assertions`
are empty. That is the state the fixture was built to hold.
