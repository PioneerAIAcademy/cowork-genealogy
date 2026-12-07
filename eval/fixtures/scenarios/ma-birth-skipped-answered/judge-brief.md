No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

Every item of `pl_001` is closed. One is `skipped`: `pli_006`, Ida's 1875 birth
registration, with `skip_category: "answered"`, a recorded `skip_reason` and no
log entry. `q_001` is `in_progress` with no search stop. That is the state the
fixture was built to hold.
