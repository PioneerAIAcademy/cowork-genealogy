# Francisco Naveda Somarriba — parents

**Source PID:** `PID-TODO`
**Francisco Naveda Somarriba is deceased.** (FamilySearch ToS requires
all committed e2e fixtures to be about deceased persons.)

## Research question

> Who were the parents of Francisco Naveda Somarriba, a native of Spain
> living in Papantla, Veracruz, Mexico circa 1862?

## What was removed from the starting tree

The starting tree contains only what the researcher knew BEFORE
discovering Francisco's Spanish origin:

- Francisco Naveda Somarriba, identified as a **native of Spain**, living
  in Papantla, Veracruz, Mexico circa 1862 with an approximate birth year
  of about 1830.
- His wife, Maria Josefa Silvera, also resident of Papantla.
- Their daughter, Maria Valentina Josefa Teofila de Jesus Naveda Silvera,
  baptized 18 January 1862 in Papantla (the record that identified
  Francisco as a native of Spain and named godparents Francisco Cuvillas
  and Valentina Naveda Somarriva, also natives of Spain).
- The Immigrant Ancestors Project entry placing a Francisco Naveda from
  Limpias who registered for a passport in 1856 — included as a clue
  but not yet a confirmed link.

**Withheld (the answer the agent must recover):**

- Francisco's baptism on 27 February 1832 in Limpias, Santander, Spain
  (born 26 February 1832).
- His parents: Juan de Naveda (Juan Naveda Somarriba) and Maria
  Somarriba Gonzalez.
- His sister Balentina (Valentina) Josefa Naveda Somarriba, baptized
  17 December 1833 in Limpias, who appears as the Mexico baptism's
  godmother (confirming the sibling link).
- The paternal grandparents Luis de Naveda and Maria Cruz Somarriba,
  of Carasa, Santander.

## Expected difficulty

hard — The subject emigrated from Spain to Mexico; connecting him requires
finding a Spanish Catholic parish baptism record indexed under a variant
name ("Francisco Alejandro Zayer" in the index), locatable only by
searching on the parents' names after surname searches fail. FamilySearch
coverage of the Limpias, Santander registers (Archivo Diocesano de
Santillana del Mar) is image-only with incomplete indexing.

## Notes for reviewers

**2026-11-04 — re-scoped for step mode (issue #4144).** The old question asked
two independent facts (his birthplace/baptism, and his parents): "Where in
Spain was Francisco Naveda Somarriba born or baptized, and who were his
parents?" First reworded to the baptism/birthplace only; corrected on review
(EdmondOware, 2026-11-04) to the parents instead, matching
`tags.question_type` ("parents") and the 2-of-3 majority of required findings
on main (f2, f3 for the parents against f1 for the baptism) — the same two
signals already used to pick the primary fact on `cruz-corona-ancestry` and
`elena-asmundsdotter-origin` in #4235/#4143 point here to parents, not
baptism. Reworded `researcher_question` to "Who were the parents of Francisco
Naveda Somarriba, a native of Spain living in Papantla, Veracruz, Mexico circa
1862?", keeping the Papantla/1862 detail that identifies which Francisco is
meant. Demoted `f1` (baptism) to `required: false` instead; `f2`/`f3` (his
parents) are required again. No finding wording changed. This fixture's one
annotation carries no `findings_hash`, so it is grandfathered and needs no
re-grading.

Required findings now: the father Juan de Naveda (f2) and the mother Maria
Somarriba Gonzalez (f3). Three bonus findings: the baptism place/date in
Limpias (f1, required:false), the sister Balentina/Valentina (f4,
required:false), and the paternal grandparents Luis de Naveda and Maria Cruz
Somarriba (f5, required:false). Grade on recovered facts; the agent may cite
the sister's baptism or marriage record as the evidence path rather than
Francisco's own baptism — both are acceptable routes to the same conclusion.

**Authoring note (PID-less / Path 3):** Built from the bundled research document(s) (DebbieGurtler/Naveda Report + Naveda FGRs) with no FamilySearch access, so the starting tree was *constructed* from the document rather than captured from a live `person_read` snapshot: sanity-check its fidelity before relying on it. `source_pid` is an unused placeholder (`PID-TODO`): a lite run's prompt names `source_pid` only when it is a real FamilySearch ID (`e2e-test-spec.md` §17.2), so neither the run nor the judge uses the PID. It is provenance only, and may optionally be filled in later if a re-snapshot or provenance link is wanted. The landing gate is the same as for every fixture (Path 1 included): a committed §14 validity run that passes (`uv run python -m e2e.validate_fixture naveda-spain-origin`). Recoverability from FamilySearch records is flagged in the reviewer notes above.
