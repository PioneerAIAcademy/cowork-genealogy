No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

Every item of `pl_001` is closed. Two are `skipped`, each with a search logged:
`pli_004`, Alan's 1936 birth certificate (`log_004`), and `pli_010`, his 2023
death certificate (`log_012`). Neither carries a `skip_category`. `q_001` is
`in_progress` with no search stop. That is the state the fixture was built to
hold.
