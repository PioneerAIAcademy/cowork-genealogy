No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

Every item of `pl_001` is closed. `pli_004`, Alan's 1936 birth certificate, and
`pli_010`, his 2023 death certificate, are `skipped`. `pli_008`, a 1936
newspaper birth announcement, has two log entries on the same `url_generated`:
`log_008`, a hand-off to Newspapers.com with `outcome: "partial"`, and
`log_009`, a later entry the agent wrote itself with `outcome: "negative"`.
Neither has a capture, and the researcher never replied. `q_001` is
`in_progress` with no search stop. That is the state the fixture was built to
hold.
