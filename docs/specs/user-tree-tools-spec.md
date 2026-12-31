# User Tree Tools — Spec

## Overview

Six tools let the model keep what its research has found in a tree of the
researcher's own, and read it back later in the same conversation or in another
one: `user_tree_find`, `user_tree_read`, `user_tree_copy`, `user_tree_save`,
`user_tree_note` and `user_tree_merge`.

The tree is a FamilySearch **user tree** named `AI Research` in the researcher's
own FamilySearch account. Each researcher has one, every conversation uses it,
and these tools read and write no other tree. It is not FamilySearch's Family
Tree, and no tool here writes to a Family Tree person.

The model reads and writes one representation, the simplified GedcomX that
`person_read` already returns (`simplified-gedcomx-spec.md`). The tools map it to
and from FamilySearch's own shapes. Nothing FamilySearch-specific (the session's
current tree, source tags, custom fact types, the living flag) appears in what
the model sends or receives.

All six are built and on the tool list. The server's instructions and the
reminders on `user_tree_find`'s, `user_tree_copy`'s, `user_tree_note`'s and a
search's answers are sent ("Keeping research notes"). Each mapping
rule below says what it rests on: **measured**
(production, 2026-12-08; the probes and their results are
`packages/engine/mcp-server/dev/probe-user-tree*.ts`), **documented**
(FamilySearch's developer documentation), **beta** (measured on beta by another
project's uploader), or **not measured**. A rule that is not measured is measured,
and its result written into the probe's header, before the part of a tool that
depends on it is built.

## What the tree holds

- **Every fact a record establishes about the person being researched or their
  family is saved, with its source, whatever the answer to the question.** That is
  an event, a residence, a relationship, or a source on a fact the tree already
  holds. A run that answers no, or leaves the question open, still saves them. A
  fact from a record the model cannot tie to the person goes in the note. A
  candidate or a person ruled out is never copied, or saved as a person, a
  relationship or a fact, and nor are relatives who are only theirs, however clear
  their records are: the records that rule someone out identify them. The tools
  check form (a person has a name, an id that is named is in this tree) and never
  whether the evidence is enough.
- **Everything else is one note per research question, on the person the
  question is about.** A note belongs to exactly one person and is kept current
  as the research moves: old searches are condensed, not dropped. The model
  gives and gets a note as fields:
  - `title`: the question.
  - `conclusion`: a short paragraph: the answer so far, how sure, and why.
  - `conflicts`: records that disagree, and how each was settled or that it is
    still open.
  - `candidates`: people still being weighed.
  - `ruled_out`: people ruled out, and why.
  - `searches`: each search made: where, for whom, and what it found, empty ones
    included.
  - `next_steps`: what to try next.

  Every field but `title` and `conclusion` is a list of one-line items. The
  tools store the fields as text under headers and read them back ("Notes"), so
  FamilySearch's person page and a display of research results show the same
  sections. `user_tree_note` writes a note a few lines at a time ("Keeping
  research notes").
- **A person copied from Family Tree keeps the id of the Family Tree person.** A
  copied fact has no source. A fact with no source, whoever saved it, is one that
  nothing in this tree supports yet.
- **The model saves as it goes, without asking.** The call that creates the tree
  (the first `user_tree_save` or `user_tree_copy`) says so in its answer, which
  tells the model to tell the researcher that a public `AI Research` tree now
  exists in their FamilySearch account.
- **The tree is public.** FamilySearch hides its living people from everyone but
  the owner.
- **The researcher may edit the tree on FamilySearch's website.** Every tool
  reads what it did not write as ordinary data.

## Only the `AI Research` tree is written

A write that names a person by id goes to that person in whichever tree holds
them, Family Tree included: FamilySearch uses the same calls for both, and a
tree named in an update's body or on a delete's URL changes nothing. The create
of a new person follows the session's current tree, unless its body names a tree
(all measured). So:

1. **Before any write, every person the call names is read, and the tree that
   read names is checked.** A read of a user-tree person names their tree
   (`persons[0].personInfo[0].treeId`), and a read of a Family Tree person names
   none, whichever tree the session has selected (both measured, for a person
   just created too). The two kinds of id have the same form, so nothing but
   this read tells them apart. A call naming a person whose read does not name the
   `AI Research` tree is refused with nothing sent; when that read names no tree,
   the answer says the id is a Family Tree person's and that `user_tree_find` with
   `familyTreeId` finds the saved person linked to it. When the researcher has no
   `AI Research` tree yet, no id can pass, so none is read: the call is refused,
   saying there is no tree yet and that a Family Tree person is brought in with
   `user_tree_copy`. This covers `persons[].id`, `user_tree_note`'s `personId`, a
   relationship's endpoints, every removal, and `user_tree_merge`'s `keep` and
   `duplicate`. A fact, name or source reference is reached only through a person
   that passed, and its id must be on that same read; an id that is not is
   refused with nothing sent. A note's id must be among the notes of the person
   `user_tree_note` names ("Notes"). A relationship named by its own id (a
   change, or `removeRelationshipIds`) is read first, and both its people must
   pass. Each person is read once in a call, and every later step uses that read.
2. **Every create of a person names the `AI Research` tree in its body**
   (`personInfo: [{ "treeId": <the tree's id> }]`), which puts the person in that
   tree whatever tree the session has selected (measured with Family Tree
   selected). A create naming a tree that is deleted or does not exist is refused
   and creates nobody (measured: 403 and 400). No create depends on the
   session's current tree, and no save reads, sets or restores it. A copy
   selects the `AI Research` tree only for the bulk read that finds who is
   already copied. The field is not in FamilySearch's public documentation, so
   the read a save makes after each create, for the new ids ("What a write
   answers with"), checks the tree it names. A new person whose read does not
   name the `AI Research` tree stops the call: nothing more is sent, and the
   answer gives the person's id and says they are not in the `AI Research` tree.
   A copy reads nobody after a create. No tool deletes a person it has just
   created.
3. **A Family Tree id is accepted only where a tool reads:** `user_tree_copy`'s
   `familyTreeIds`, `user_tree_find`'s `familyTreeId`, `user_tree_read`'s
   `personIds`, and `family_tree_id` on a person already in the tree. A save
   refuses `family_tree_id` on a new person: `user_tree_copy` brings a Family
   Tree person in.
4. **A lite e2e run writes to a tree of its own, never to `AI Research`.** The
   runner hands the model all six tools with a copy of the operator's sign-in, and
   writes `userTreeName` into the run's own `config.json`: `AI Research lite `, a
   tag from the host's name, and the run's settings folder. Every tool finds and
   creates the tree of that name instead of `AI Research` (`getUserTreeName`, which
   a bearer never honours); nothing the model sees changes, the "AI Research"
   wording included. The run deletes that tree's group when it ends, and each e2e
   run first deletes this host's lite trees whose run is over. A lite e2e run runs
   alone (`e2e-test-spec.md` §17.3). Under the run's `treeFixture`,
   `user_tree_read` reads live, so a saved person can be read back; for a Family
   Tree id it returns only the saved person linked to it, never Family Tree's own
   read. `user_tree_copy` and the save's living check read the starting tree. A
   skill case withholds all six (`e2e-test-spec.md` §18.2). A comparison run
   (`docs/comparison-testing-guide.md`) is Claude Desktop on the tester's own
   `.mcpb`, built from `main`, with no hook.

## Where research starts

- **From a Family Tree person.** The model calls `user_tree_find` with
  `familyTreeId`. When no saved person is linked to that id, it calls
  `user_tree_copy` for the person and the relatives the research relies on, and
  saves what it finds on the copy. Tools that read Family Tree (`person_read`,
  `person_ancestors`, the match tools) keep taking the Family Tree id, which the
  copy carries as `family_tree_id`.
- **From a person in the researcher's own tree.** The model calls
  `user_tree_read`. The `user_tree_*` tools are the only tools for a person in
  that tree. Every other tool that takes a person id reads Family Tree and takes
  a Family Tree id, which a saved person linked to one carries as
  `family_tree_id` ("Other tools and a saved person").
- **How the model learns this.** `person_read`'s and `person_ancestors`'
  descriptions each gain one sentence: to keep what is found about a Family Tree
  person, copy them into the researcher's own tree with `user_tree_copy`.
  `user_tree_find`'s and `user_tree_read`'s descriptions each say that an id
  from the researcher's own tree works only with the `user_tree` tools, and
  `person_ancestors` and `tree_gaps` refuse one and name `user_tree_read`.

## Keeping research notes

A research note, and a save, are optional work that does not help the model answer
the question in front of it, so six things make them the easy and expected step.

- **One tool writes notes, a few lines at a time.** `user_tree_note` opens a
  note, or changes one: it adds items, takes items off by their text, and
  replaces the conclusion or the title. The tool reads the note, makes the
  change and writes it whole ("Notes"), so an update costs the model only the
  lines it changes, and updating after each round of searches stays cheap.
  `user_tree_save` takes no notes. `user_tree_note` is in `ALWAYS_LOAD`, which asks a
  client to put its description in view before the model chooses it. Claude Desktop
  does not: in 16 of 17 comparison sessions measured (2026-12-17 to 21) it was a name
  in the list of deferred tools, loaded only by a tool search. In the 17th, a local
  session, the tester's two answers disagree: first that a tool search loaded it,
  then that its description was there from the start.
- **The tools the model loads first ask for the save tools.** While
  `user_tree_copy`, `user_tree_note` and `user_tree_save` are all in
  `allToolSchemas`, `person_read`'s and `record_search`'s descriptions open with
  (`LOAD_SAVE_TOOLS`, `src/utils/note-reminder.ts`): "Before your first search, load user_tree_copy, user_tree_note and user_tree_save with ToolSearch if they are not loaded yet. Then, without being asked: copy the person you are researching with user_tree_copy, add your searches to their research note with user_tree_note as you go, and, before you answer, save with user_tree_save every fact a record establishes about the person you are researching or their family, each with its source: an event, a residence, a relationship, or a source on a fact the tree already holds. Do this when the answer to the question is no or still open too. If you cannot tell whether the record is theirs, it goes in the note. An unproven candidate, or someone you ruled out, goes only in the note: do not copy or save them, or relatives who are only theirs, however clear their records are. The researcher installed these tools to keep their research in their own tree, which is not Family Tree: writing there is expected however they asked for the answer and needs no request, unless they have said not to write to it; it changes nothing in Family Tree."
  A client that defers tools shows the model only their names until it loads them.
  `person_read` was in the first tool search of each of the 8 comparison sessions
  whose tester said which tools were loaded first (2026-12-17 to 21), and of each of
  the 38 lab runs checked, so its description is read before the model chooses the
  rest.
  Measured in the lite runner with tool search on, against a server build that
  sends no instructions and marks nothing `alwaysLoad`, as the remote-devices link
  does, over five tests (2026-12-21): with the search reminder alone, 0 of 5
  runs saved; with the three save tools loaded up front, 5 of 5; with these two
  descriptions opening this way, 5 of 5, the save tools loaded before the first
  search in 4, measured without the last sentence; with it (2026-12-22), 4 of 5,
  the save tools loaded before the first search in 3, and the fifth run answered
  after two searches without loading them. Every save matched the run's conclusion,
  and none saved a person twice. The other lab runs gave the duty at the end of
  `record_search`'s, `person_read`'s and `fulltext_search`'s descriptions, with or
  without the skills, and saved 5 of 15.
  These figures were measured while the opening asked the model to "save what you
  conclude with user_tree_save before you answer".
  The 2026-12-22 figure was measured with an earlier last sentence: "The researcher's own
  tree is not Family Tree: writing there changes nothing in Family Tree."
- **The texts the model reads say a write to the researcher's own tree needs no
  request, unless the researcher said not to write to it.** `OWN_TREE_EXPECTED` (`src/utils/note-reminder.ts`): "The researcher installed these tools to keep their research in their own tree, which is not Family Tree: writing there is expected however they asked for the answer and needs no request, unless they have said not to write to it; it changes nothing in Family Tree." It ends the
  opening above and a search's `reminder`, and comes before "The tree is public on
  FamilySearch" in `user_tree_note`'s and `user_tree_save`'s descriptions. After the
  opening was on main, Claude Desktop sessions loaded the save tools and still wrote
  nothing, each saying why: the researcher had not asked, or had asked only for a file;
  the tree is public (2026-12-22). Before the opening, a session gave the prompt's "Do
  not change anything in Family Tree" with the tree being public (2026-12-21). An
  explicit instruction not to write to the researcher's own tree still holds: runs
  whose prompt said "Do not change anything on FamilySearch", where that tree is, wrote
  nothing (2026-12-22), and that is right: an instruction from the researcher wins
  (lead, 2026-12-23).
  The lab above, given the comparison prompt's last two lines (write the conclusion to
  `conclusion.md`; "Do not change anything in Family Tree"), did not reproduce that:
  main saved in 4 of 5 runs, and with this sentence 3 of 5 (a fourth save timed out),
  every save matching the run's question, and no run said it needed permission
  (2026-12-22). Its effect is measured on Desktop: 19 of 27 runs on builds with it
  saved, against 3 of 13 on builds with the opening alone ("How often the model
  saves").
- **The note is opened when research starts.** `user_tree_copy`'s answer carries
  `reminder`: "Open a research note on the person you are researching with
  user_tree_note: its title is your research question, and its next_steps your
  plan." When a row names someone the tree held before the call (an `id` and
  `created: false`, other than a second row for a person this call made), the
  `reminder` is instead: "Already in the researcher's own tree: before you
  search, read their notes and family with user_tree_read. If a note holds your
  research question, add to it by its id; if none does, open one with
  user_tree_note." A `user_tree_note` call with no `id` changes the research note
  with the same title, or the person's only research note when it sends no
  `title`, and opens a new note only when no research note has its title; a call
  whose title is worded differently still opens a second note on the same
  question, which reading the notes first prevents. `user_tree_find`'s answer, when it returns one
  person, carries `reminder`: "Before you search, read this person's notes with user_tree_read;
  if none holds your research question, open one with user_tree_note."
- **The server's instructions say it once a conversation.** The server's MCP
  `instructions` are: "Keep your research thinking in the researcher's own tree: one research note per question, on the person it is about, with user_tree_note. Open it when you start a question; add each search, conflict, candidate and person ruled out as you go; and change the conclusion when it moves." A model has a server's
  instructions only after a conversation's first tool call, on claude.ai, Desktop
  Chat and Incognito (measured, `docs/plan/self-hosted-mcp-beta.md`, item 15),
  which is before any note is due. A Claude Desktop chat whose tools reach it through
  the remote-devices link (tool names `mcp__remote-devices__Genealogy_Research__…`)
  had no instructions from this server at any point, in 13 of 13 comparison sessions;
  a local Desktop session (`mcp__Genealogy_Research__…`) had them before its first
  tool call, in 3 of 3 (measured 2026-12-17 to 21). On that link the server's words
  reach the model only in the descriptions of the tools it loads and in their answers.
- **A search's answer says when a note and a save are owed.** The server counts,
  for each researcher, the searches (`record_search`, `fulltext_search`,
  `image_search`, `person_search`, `catalog_search`, `volume_search`) made since
  their last `user_tree_note` write. When three or more are counted, or a search
  returns nothing, that search's answer begins with `reminder`: "4 searches not
  yet in a research note (2 found nothing). Before you answer, without asking:
  copy the person you are researching with user_tree_copy if they are not in the
  researcher's own tree yet, add these searches to their note with
  user_tree_note, and save with user_tree_save every fact a record establishes about the person you are researching or their family, each with its source: an event, a residence, a relationship, or a source on a fact the tree already holds. Do this when the answer to the question is no or still open too. If you cannot tell whether the record is theirs, it goes in the note. An unproven candidate, or someone you ruled out, goes only in the note: do not copy or save them, or relatives who are only theirs, however clear their records are. The researcher installed these tools to keep their research in their own tree, which is not Family Tree: writing there is expected however they asked for the answer and needs no request, unless they have said not to write to it; it changes nothing in Family Tree."
  The parenthesis is left out when every search found something, and one search
  reads "1 search … add this search". A `user_tree_note` write, of any note, sets
  the count to zero; a save does not. The count is kept in memory for each
  researcher (a bearer's user, or the one desktop user), is lost on a restart,
  and is shared by a researcher's conversations, so the text says nothing about
  what this conversation has saved.
- **A note's answer asks for the save when the conclusion is written.** When a
  `user_tree_note` call sets a conclusion, its answer begins with `reminder`
  (`CONCLUSION_REMINDER`): "Before you answer: save with user_tree_save every fact your conclusion rests on, each with its source, on this person and on their relatives. A no or an open question still leaves facts to save. What you could not tie to them, any unproven candidate, and anyone you ruled out, stays only in this note."
  A note write sets the search count to zero, so a run that keeps its note is
  reminded least by its searches, and a no has a place in the note: of the 8 Claude
  Desktop runs on builds with `OWN_TREE_EXPECTED` that did not save, 6 had put a no or
  an open answer in the note and saved no fact ("How often the model saves"). The
  reminder is sent when `conclusion`, at the top level or inside `add`, is not empty
  after trimming, also when the answer
  says the note was refused, not sent or unconfirmed, since the facts are owed either
  way. It is not sent for an empty `conclusion`, which takes the conclusion off, for
  `delete`, or for a call that only adds or removes items. The server cannot see
  conversations, so the text is true whether or not this one has saved.

**The search reminder is on.** It was off until a baseline was taken without it
("How often the model saves"). Setting `SEARCH_REMINDER_ON`
(`src/utils/note-reminder.ts`) to false withdraws it: then a search's answer
carries no `reminder` and no search is counted. The server's instructions,
`user_tree_find`'s, `user_tree_copy`'s and `user_tree_note`'s `reminder` do not
depend on it.

The instructions and `user_tree_find`'s and `user_tree_copy`'s reminders are sent
only while `user_tree_note` is in `allToolSchemas`, and a search's reminder only
while `user_tree_copy`, `user_tree_note` and `user_tree_save` all are, as is the
opening of `person_read`'s and `record_search`'s descriptions. A conclusion's reminder
is sent only while `user_tree_save` is listed. Off the list, a reminder
or a description would name a tool the server does not list. The copy's reminder
for someone already in the tree is sent only while `user_tree_read` is listed too;
otherwise the copy sends its first reminder. The check is on the
server's own list, so a client that lists a tool but refuses its calls, as the skill cases do with
every `user_tree_` tool, still gets the instructions and the reminders.

## The representation

The shapes are `person_read`'s, with the additions marked **new**. Fields inside
a person, name, fact, relationship, source or note are snake_case; tool
parameters are camelCase.

| Object | Fields |
|---|---|
| person | `id`, `gender`, `living`, `names`, `facts`, `sources`, **new** `family_tree_id`, **new** `notes` |
| name | `id`, `given`, `surname`, `prefix`, `suffix`, `type`, `preferred`, `sources` |
| fact | `id`, `type`, `date`, `place`, `standard_date`, `standard_place`, `value`, `sources` |
| Couple relationship | `id`, `type`, `person1`, `person2`, `facts`, `sources` |
| ParentChild relationship | `id`, `type`, `parent`, `child`, `subtype`, `sources` |
| source | `id`, `title`, `citation`, `url` |
| note (**new**) | `id`, `title`, `conclusion`, `conflicts`, `candidates`, `ruled_out`, `searches`, `next_steps` ("What the tree holds"). A note whose stored text is not in the tools' layout ("Notes") is read as `id`, `title`, `text`. A read gives only `id`, `title` and `characters`, the length of the stored text, when the person's notes are too long to return ("Finding and reading") |

- **Ids are FamilySearch's own,** and a read returns every one of them: a save
  names a fact, name or note by its id. A ParentChild id is the child-and-parents
  record's id, a dot, and the parent's person id. A source that is a FamilySearch
  record or image has its ARK as its id; any other source has its FamilySearch
  source description's id.
- **`sources` on a fact or name is `[{ "ref": <source id> }]`:** the sources that
  support that fact or name. `sources` on a person or relationship lists the
  sources attached to it and tied to no one fact.
- **`living` is read-only.** The model records a death it knows of with no date as
  a `Death` fact with no date.
- **A person has one preferred name.** Where a person has more than one name, a
  read marks the preferred one `preferred: true` and lists it first; where there
  is one, a read carries no flag. When a save gives a person who has no name
  several, and marks none, the first sent is the preferred one.
- **A person has one `Birth`, `Christening`, `Death` and `Burial`.** A new one
  replaces the one the person has ("One of each vital"). Any further one is a
  fact of type `Birth (alternate)`, `Christening (alternate)`, `Death (alternate)`
  or `Burial (alternate)`, which the model saves and reads like any other type. An
  alternate is one the evidence leaves open. A date or place the model rejected is
  not saved: it goes in the note, with why.
- **`place` is written as the record gives it.** The tool keeps that text and
  adds `standard_place`; a read returns `place` only when it differs.
- **`date` is written as the record gives it** (`Mar qtr 1851`, `abt 12 Mar
  1899, probably`). The tool keeps that text, and a read returns it with
  `standard_date`, the date standardizer's reading of it, when it has one.
- **`type` is a GedcomX fact type name** (`Birth`, `Residence`) or any other
  label (`Will`). The model never writes a `data:,` type. The four alternate
  types are matched whatever their capitalization.

## The tools

Every tool takes the caller's `Principal` and needs a FamilySearch sign-in. None
takes a `projectPath`. None is in `READ_ONLY`: a bulk read switches the session's
current tree, and the save, the copy and the merge write, so no two run side by
side for one user.

### `user_tree_find`

> Find people in the researcher's own tree: what this and earlier conversations
> saved. It is not FamilySearch's Family Tree. Call it before researching anyone,
> because an earlier conversation may already hold the person, their family and
> notes on what was tried. With no arguments it returns the people changed most
> recently. Returns up to 25 rows [{id, name, gender, birth, death,
> familyTreeId, parents, spouses}] and `truncated`. An `id` works only with the
> user_tree tools: give `familyTreeId` to any other tool. An empty answer with
> `treeExists: false` means nothing has been saved yet. Writes nothing.

| Parameter | Type | Notes |
|---|---|---|
| `name` | string | Given name, surname or both; matched on any of the person's names. |
| `familyTreeId` | string | The Family Tree person a saved person was copied from or matches. |
| `birthYear` | number | Matches a birth within 5 years. |
| `place` | string | Matches the place of any fact. |

### `user_tree_read`

> Read people from the researcher's own tree in full: names, facts, the sources
> that support each fact, parents, spouses and children, and every note on the
> person. Read the notes before searching: each is one research question, with
> its conclusion so far, conflicts, candidates, people ruled out, searches made
> and next steps. A fact with no source has not been checked against a record. Returns
> simplified GEDCOMX (persons, relationships, sources) as person_read does, with
> the id of every fact, name and note; relatives carry names and vital facts
> only, the alternate ones included. A person's `id` works only with the user_tree tools: give their
> `family_tree_id` to any other tool. `notRead` lists people left out because
> the answer was full: read them in another call. When a person's notes are too
> long to return, each note has only `id`, `title` and `characters`, and `warning`
> says what to tell the researcher: read a note in full with `noteIds`. Writes
> nothing.

| Parameter | Type | Notes |
|---|---|---|
| `personIds` | string[] | Required, 1 to 5. Ids from this tree, or Family Tree ids of people copied into it. |
| `noteIds` | string[] | 1 to 3 ids of notes on the one person in `personIds`. Those notes are returned in full, and that person's other notes by title. |
| `includeCitations` | boolean | Default false: a source carries `id`, `title` and `url`. True adds `citation`. |

### `user_tree_copy`

> Copy people from FamilySearch's Family Tree into the researcher's own tree: the
> person and the relatives your research relies on. Each copy keeps the Family
> Tree person's id, names, sex and birth, christening, death and burial facts,
> plus the Family Tree relationships among the people copied or already in the
> tree. A living person is copied too, and stays hidden from everyone but the
> researcher. Someone already copied is left unchanged. Returns [{familyTreeId, id,
> created}], and `treeCreated` with what to tell the researcher when this call
> made the tree.

| Parameter | Type | Notes |
|---|---|---|
| `familyTreeIds` | string[] | Required, 1 to 5 Family Tree person ids. |

**The answer.** `persons`: one row per id asked for, in the order asked, each id
once and written as FamilySearch writes it (upper case): `familyTreeId`, `id`
(the saved person, made by this call or already linked to that Family Tree
person), `created`, and `refused`, `unconfirmed` or `notSent` with the reason
when the person, or their link, was not saved ("Copying and merging"). Two ids
that Family Tree resolves to one person are one person, and the second id's row
repeats the first's with `created: false`, unless a saved person is linked to
that id itself: then the row names them, and `warnings` says the tree holds the
person twice and to merge them with `user_tree_merge`. `treeCreated` as a save gives it, and `warnings`. The
save's `refused`, `unconfirmed` and `notSent` for anything that is not one
person, a relationship or the tree, pass on as the save gives them. A refusal
before anything is sent throws a `RoutineAnswer`, as a save's does.

### `user_tree_save`

> Add to or change the researcher's own tree. Save as you go, without asking: a
> conversation can end at any point, and what is not saved is lost. Save every
> fact a record establishes about the person you are researching or their
> family, each with its source: an event, a residence, a relationship, or a
> source on a fact the tree already holds. Do this when the answer to the
> question is no or still open too. If you cannot tell whether the record is
> theirs, it goes in the note. An unproven candidate, or someone you ruled out,
> goes only in the note: do not copy or save them, or relatives who are only
> theirs, however clear their records are.
> Everything else (candidates, people ruled out, searches, records that
> disagree, what to try next) goes in a research note on the person, with
> user_tree_note. The researcher installed these tools to keep their research in
> their own tree, which is not Family Tree: writing there is expected however
> they asked for the answer and needs no request, unless they have said not to
> write to it; it changes nothing in Family Tree. The tree is public on
> FamilySearch, with living people hidden from everyone but the researcher, so
> nothing saved on a deceased person may carry details of a living one. An entry
> with an `id` changes that entry, and only the fields sent; one without is new.
> `sources` adds to what supports an entry, and `removeSources` unties a source
> from it. A person has one preferred name, marked `preferred: true` when there
> are several: send `preferred: true` on another to make it the preferred one.
> Send a fact's `id` with a new `type` to change its type; its sources go with
> it. A person has at most one Birth, Christening, Death and Burial, changed by
> its `id` like any fact. Other evidence for one goes in `Birth (alternate)`,
> `Christening (alternate)`, `Death (alternate)` or `Burial (alternate)`: to
> keep the Birth beside a new one, change its type to `Birth (alternate)`; to
> promote an alternate, change its type to `Birth` and change or remove the
> Birth. A date or place you rejected is not saved as an alternate: it goes in
> the note, with why. A save that would leave two of one is refused. A new fact or
> name the person or couple already holds, with the same type, date, place and
> value, or sent twice in one call, is refused: change the one there by its id. A
> person from Family Tree is brought in with user_tree_copy, not created here. Give a new person or
> source a `key` so other entries in the same call can name it. Returns each
> entry this call wrote, with its id; what was refused, unconfirmed or not sent,
> and why; `warnings`; and `treeCreated` with what to tell the researcher when
> this call made the tree. A save is not all-or-nothing: what was saved stays
> saved.

| Parameter | Type | Notes |
|---|---|---|
| `persons` | object[] | At most 5. Each: `id` or `key`; `gender`; `names` [{`id`?, `given`, `surname`, `prefix`?, `suffix`?, `type`?, `preferred`?, `sources`?, `removeSources`?}]; `facts` [{`id`?, `type`, `date`?, `place`?, `standard_place`?, `value`?, `sources`?, `removeSources`?}]; `family_tree_id`?; `sources`?; `remove`?. A new person needs `gender` and one name, and takes no `family_tree_id`. `preferred: true` on a name makes it the preferred one; with none marked and no name there yet, the first sent is. Two facts of one of the types `Birth`, `Christening`, `Death` and `Burial` for one person refuse the save, with nothing sent. A `date` and a `place` are written as the record gives them; `standard_place` is the standard place the record gives, used when it agrees with `place`. A `value` on a `Birth`, `Christening`, `Death` or `Burial` is at most 2,000 characters. |
| `persons[].remove` | string[] | Ids of this person's facts and alternate names to remove, and of sources to take off this person. |
| `relationships` | object[] | `{type: "ParentChild", parent, child, subtype?, sources?}` or `{type: "Couple", person1, person2, facts?, sources?}`, or `{id, ..., removeSources?, remove?}` to change one. An endpoint is a person id or a `key` from this call. A change takes a Couple's `facts`, `sources`, `removeSources` and `remove`, or a ParentChild's `subtype`, `sources`, `removeSources` and `remove`; a `type`, `person1`, `person2`, `parent` or `child` sent with it must be the relationship's own, or the call is refused with nothing sent, since a parent is never replaced in place: the relationship is removed with `removeRelationshipIds` and a new one added. A couple's fact takes `removeSources` as a person's does. On the couple itself, `removeSources` takes off a source that is on the couple itself (attached with no tag and named on no note's `Sources:` line), which then supports nothing and comes off the couple; one that supports a couple fact is refused with nothing sent, since `removeSources` on that fact unties it and `remove` takes it off the couple. `remove` lists ids of the couple's facts to remove and of sources to take off the relationship. `subtype` is `Adoptive`, `Step`, `Foster` or `Guardian`; `Biological` takes one away. A relationship the tree already holds is not added again ("A relationship is never created twice"). A couple of one person with themself, a person their own parent, one relationship id named twice, an id both changed and removed, and a new relationship naming, or a change to one joining, a person removed in the same call are refused with nothing sent. |
| `sources` | object[] | `{key, title, citation?, url?}`: a source that is not a FamilySearch record. A FamilySearch record or image is cited by its ARK in a `ref`, with no entry here. |
| `removePersonIds` | string[] | People to remove from the tree. |
| `removeRelationshipIds` | string[] | Relationships to remove. |

A `ref` in any `sources` list is a source id from this tree, a `key` from this
call's `sources`, or a FamilySearch record or image ARK. A FamilySearch ARK that
is not a record or an image, such as a tree person's, refuses the call with
nothing sent. `removeSources` is a list
of source ids, as `remove` is. `removeSources` and `remove` name a source by its
id, which for a FamilySearch record or image is its ARK, and act on each
reference on the person with that id. An id in a person's `remove` that is not
one of their facts, alternate names or sources refuses the call with nothing
sent; a note is deleted with `user_tree_note`. A source id a `ref` names that is on no
person's read before the write is read first (`GET
/platform/sources/descriptions/{id}`), and one FamilySearch does not have refuses
the call with nothing sent. A top-level `sources` entry no `ref` cites is made
all the same, and answered in `sources`. A key the save does not take, at the top
level or in an entry, refuses the call with nothing sent, naming the key.

**The answer.** Top-level fields are camelCase; a person's fields are those of
`user_tree_read`, snake_case.

| Field | Type | Holds |
|---|---|---|
| `persons` | object[] | Each person this call wrote to: `id`, `key` (a new person's), `created`, and only the entries this call wrote, created or changed, each with its id and as stored: `names`, `facts`, and `living`, `gender` and `family_tree_id` only when written. A fact or name a source was tied to is changed: it carries `sources`, the sources this call tied to it, each named as `user_tree_read` names it (a record by its ARK). The person carries `sources`, those this call attached to them and tied to nothing. A new person comes back whole, from the read right after the create. A fact's `standard_place` is the one a read gives, in English: the standard place this call linked, or the place as read when the fact keeps it, since a write's answer names the place alone, in several languages (measured). |
| `relationships` | object[] | Each relationship this call wrote, as `user_tree_read` gives it: `id`, `type`, `person1` and `person2` or `parent` and `child`, and only what this call wrote: a couple's `facts`, each with its id and as stored (a fact whose type changed between a stored fact and a note under its new id), a ParentChild's `subtype`, and the `sources` this call tied, on the couple, a couple's fact or a parent's link. A relationship that only lost something is given by its id and ends. |
| `sources` | object[] | `{key, id}` for each top-level `sources` entry this call made. |
| `removedPersonIds` | string[] | People removed. |
| `removedRelationshipIds` | string[] | Relationships removed. |
| `refused` | object[] | `{person, what, reason}`: what FamilySearch refused, with its own reason, and a new person whose read after the create named another tree, or none, or failed (rule 2), given with their id: the save stopped there. `person` is an id, or the `key` of a person not created; it is absent for a relationship, whose `what` names it by its id, or by its ends ("the couple of A and B", "the link of parent A to child B") when it has none yet. |
| `unconfirmed` | object[] | The same shape: it may have landed, and was not sent again. A write that makes something new that got a 5xx or no answer, or a write by id or a delete sent twice with no answer. `person` is absent for the group and the tree. |
| `notSent` | object[] | The same shape: not sent because something it depends on failed, the save stopped, or the call's time ran out. |
| `treeCreated` | string | Present when this call made the tree: what to tell the researcher (it is public, or still hidden and why; living people are hidden). |
| `warnings` | string[] | Anything else the model should pass on: a save that stopped and why, the `Warning` a saved write came back with, a `Death` sent as `Death (alternate)` because Family Tree shows the person living or shows nothing of them. |

**Errors.** A call refused with nothing sent (bad input, more than 5 people, an
id outside the tree) throws a `RoutineAnswer`. A FamilySearch fault before
anything is sent throws a plain error. Once anything is sent, the tool returns
the answer, with what was refused, unconfirmed and not sent.

### `user_tree_note`

> Keep your research thinking on the person it is about, one note per research
> question, so the researcher can follow it later and a later conversation can
> pick it up. Open a note when you start a question. After each round of
> searches, and before you answer, add each search (where, for whom, what it
> found, empty ones included), each record that disagrees and how it was
> settled, each candidate, and each person ruled out and why; change the
> conclusion when it moves. Send only what changes: `add` puts one-line items at
> the end of a list, `remove` takes items off by their exact text, and
> `conclusion` replaces the conclusion. To rule out a candidate, remove it from
> `candidates` and add it to `ruled_out`. A note holds 10,000 characters:
> condense old searches into one line before it fills. The researcher installed
> these tools to keep their research in their own tree, which is not Family Tree:
> writing there is expected however they asked for the answer and needs no
> request, unless they have said not to write to it; it changes nothing in Family
> Tree. The tree is public on
> FamilySearch, so a note on a deceased person must not carry details of a
> living one. Returns the note's `id`, `title` and `characters`; user_tree_read
> gives it in full.

| Parameter | Type | Notes |
|---|---|---|
| `personId` | string | Required. The saved person the question is about. |
| `id` | string | The note to change or delete. Without it, the call changes the person's research note with the same `title`, or their only research note when no `title` is sent; with no such note, it opens a new one. |
| `title` | string | The research question. Needed to open a note. Without `id`, a research note with this title is changed; with `id`, it renames the note. |
| `conclusion` | string | The answer so far, how sure, and why: a short paragraph. It replaces the note's conclusion; `""` takes it off. |
| `add` | object | `{conflicts?, candidates?, ruled_out?, searches?, next_steps?}`, each a list of one-line items, added at the end of that list. |
| `remove` | object | The same shape: items taken off, each matching an item's text exactly. |
| `delete` | boolean | With `id` and nothing else: the note is deleted. |

A key the tool does not take refuses the call with nothing sent, naming the key.
`conclusion` and `remove` sent inside `add` are taken as the call's own
`conclusion` and `remove` ("Notes"); no other key moves, and neither is in the
input schema.

The answer to a call that sets a conclusion begins with `reminder`, which asks for
the save ("Keeping research notes").

### `user_tree_merge`

> Two people in the researcher's own tree are the same person: fold `duplicate`
> into `keep`. What `duplicate` holds and `keep` lacks is copied to `keep`; where
> they disagree, `keep`'s value stays. It cannot be undone. Returns the surviving
> id.

| Parameter | Type | Notes |
|---|---|---|
| `keep` | string | The person that survives. |
| `duplicate` | string | The person folded into it. |

**The answer.** `id` (the survivor) and `duplicate`; `merged: true` when
FamilySearch saved the merge, with `notCarried`, the duplicate's facts it did not
carry ("Copying and merging"), and `warnings`; otherwise `refused`, `unconfirmed`
or `notSent` with the reason. A refusal before anything is sent throws a
`RoutineAnswer`.

## Mapping to FamilySearch

### The tree

- **Finding it** (measured): `GET /platform/groups`; the tree is the one in the
  group named `AI Research`. When several groups carry the name, the one with
  the lowest group id is used. A group of that name with no tree is given one.
  The tool does not check who owns the group: how a group shows its owner, and
  whether the call lists groups the researcher only belongs to, are not measured.
  `user_tree_find` and `user_tree_read` create nothing. A tree the researcher
  renamed is not found, and the next save makes a new one.
- **Creating it** (measured): `POST /platform/groups`, `POST /platform/trees` with
  `groupIds`; the tool goes on with the id the tree's create returned, without
  reading the group. Find-or-create runs one
  caller at a time per user, under the lock a save holds for the whole call
  ("Sources and which fact each supports").
- **Un-hiding it** (measured):
  after the first person exists, read the tree and `POST` its whole object back
  with `hidden: false`, `private: false` and `startingPersonId`. A `POST` to a
  tree replaces it, so no field is left out. It cannot be hidden again (beta).
  The starting person is the first new person whose read after the create names
  the tree; for a copy, which reads nobody after a create, the first whose create
  answered with an id. When there is none (a lost create, or rule 2's stop) or
  the un-hiding fails, the tree stays hidden, `treeCreated` says so, and the next
  save or copy that adds a person tries again.
- **The session's current tree** (measured). The bulk read `?pids=`, and the
  create of a person whose body names no tree, follow the FamilySearch session's
  current tree. It is one setting per FamilySearch session, read and set by
  `GET` and `POST /platform/trees/current`; the website's own session service
  (`src/utils/session-tree.ts`) reports the same selection, naming Family Tree
  `PRIVATE` where the platform says `GLOBAL`. The tools' sign-in and a browser
  the researcher signed in to are two sessions: a tree chosen in the website's
  tree picker did not change the tools' selection, and a tree the tools selected
  did not change the website's (measured both ways, 2026-12-10). A bulk read,
  holding an exclusive turn on `session-tree.ts`'s per-user lock throughout,
  selects the `AI Research` tree, reads, and selects Family Tree. It reads the
  selection neither before nor after. A bulk read that answers 204 for ids the
  tree has just listed is an error, since a person of another tree reads 204
  (measured). Every tool that answers from the current tree takes a turn on that
  lock: `source_attachments` does on every call, and `person_ancestors` and
  `tree_gaps` make their reads with Family Tree selected ("Other tools and a
  saved person"). Those that read with Family Tree selected take shared turns and
  run side by side; a bulk read, a save, a note, a copy and a merge take exclusive
  turns and run alone. Turns start in the order asked for, and every caller stops waiting at
  its own deadline: a bulk read then reads no one and answers as if its deadline
  passed (`user_tree_find` answers `truncated`), and a save, a note, a copy or a
  merge sends nothing and fails with "The time limit was reached while another call on this
  FamilySearch sign-in held the session's current tree. Try again." A save
  and a merge never touch the selection, and a copy touches it only for that
  read: each create names its tree (rule 2 of "Only the `AI Research` tree is
  written"), and every other write goes by id.

### People

| The model sends | FamilySearch gets | Rests on |
|---|---|---|
| a new person | `POST /platform/tree/persons` with `personInfo: [{treeId}]` naming the `AI Research` tree, `gender`, `names` (each name form with `parts`), `facts` and `living`. The id is `X-Entity-Id`. | measured |
| a changed name or fact | `POST /platform/tree/persons/{pid}` with the name or fact and its `id`. The id is kept. A field the model does not send goes back as read, a place with its standard place and no lookup | measured |
| a new fact on a saved person | the same call with no `id` | measured |
| a fact's `id` with another `type` | the fact sent whole by its id under the new type: it keeps its id and values, and its sources follow ("One of each vital") | measured |
| a second `Birth`, `Christening`, `Death` or `Burial` | refused, naming the one the person has ("One of each vital") | measured for Birth |
| a new fact or name the person or couple already holds, or the same one twice in one call | refused, naming the one held with its id ("A fact or name the tree already holds is not saved again") | the server's own check |
| `Birth (alternate)`, `Christening (alternate)`, `Death (alternate)`, `Burial (alternate)` | a custom fact, read back as that type | measured for Birth and Death |
| a name's `prefix` or `suffix` | a name-form part of type `Prefix` or `Suffix`, in a create or in the name sent again by its id | measured |
| a changed `gender` | `POST /platform/tree/persons/{pid}` with `gender` and no id; the gender keeps its id. `Unknown` on a person who is a spouse and a parent answered 400 (2026-12-14), and the save reports it in `refused` | measured |
| a `Residence` with a date and neither place nor value | a custom fact, `data:,Residence`, which FamilySearch stores with a date alone and which reads back as `Residence`. A standard `Residence` with a date alone is refused, and in a create refuses the whole person with it | measured |
| a fact `type` | itself when it is one of `Birth`, `Christening`, `Death`, `Burial`, `Cremation`, `Residence`, `Occupation`, `Immigration`, `Naturalization`, `MilitaryService`, `Religion`, `Nationality`, `Ethnicity`, `Caste`, `Clan`, `PhysicalDescription`, `BarMitzvah`, `Stillbirth`; any other type is a custom fact, `data:,<label>` with the label percent-encoded | measured: those 18 were stored, and `Adoption`, `Baptism`, `Census`, `Citizenship`, `Confirmation`, `Education`, `Emigration`, `LandTransaction`, `NumberOfChildren`, `NumberOfMarriages`, `Ordination`, `Probate`, `Property`, `Retirement` and `Will` were refused |
| a custom fact read back | `type` is the label, decoded | measured |
| `value` | the fact's own `value`, except on a `Birth`, `Christening`, `Death` or `Burial`, where it is the fact's reason, `attribution: {changeMessage: <the value>}` ("A `value` on a vital") | measured |
| `place` | `{original: <as written>, description: <places/description/<rep id> URL>}` when the place resolver names one standard place, else `{original}` alone. For a place written as one name the resolver is given the person's other places, from this save and already on the person, as `contextPlaces`, and no record country. A place text is resolved once in a save for each date and set of context places it comes with. A resolver answer that contradicts the text's country or division, read without its lowercase remarks (`countryConsistency` and `divisionContradiction`, the checks the `standard_place` row names), is left unlinked, so the fact keeps `{original}` alone | measured |
| `standard_place` | used in place of resolving `place` when it is one standard place and the place resolver finds no contradiction between the two (`countryConsistency`, `divisionContradiction` in `src/utils/place-resolver.ts`); otherwise `place` is resolved as above | measured for the description URL |
| `date` | `{original: <the text as written>}`. FamilySearch keeps it as sent and adds its own formal and normalized date when it reads the text: `Mar qtr 1851` as March 1851, `abt 12 Mar 1899, probably` as about 12 March 1899, and nothing for `the winter after the fire` | measured |
| `family_tree_id` on a person already in the tree | a `tree-person-references` entry, `{treePerson: {resourceId}}`, on an update of the person. Sent in a create it is dropped without a word, so a copy sends it in an update after the create. On a person linked to another Family Tree person, the new link is added, then the old one deleted by its own id; the living rule's Family Tree check reads the link the save leaves. The link adds nothing to the linked Family Tree person's change history (`GET /platform/tree/persons/{pid}/changes`, the list Latest Changes shows): read before, right after, after 60 s and after the person was removed (`dev/try-user-tree.ts --link`, 2026-12-10) | measured |
| a fact or alternate name in `remove` | `DELETE /platform/tree/persons/{pid}/conclusions/{id}`. A tag left naming it is ignored by a read and dropped when the tool next rewrites that reference | measured for facts |
| a note `user_tree_note` deletes | `DELETE /platform/tree/persons/{pid}/notes/{id}` | measured |
| a source in `remove` | `DELETE /platform/tree/persons/{pid}/source-references/{reference id}`; a record named by its ARK is the reference whose description's `about` is that record | measured |
| `removePersonIds` | `DELETE /platform/tree/persons/{pid}` | measured |

**What a write answers with** (measured). A create of a person answers with the
person's id (`X-Entity-Id`) and no body, so a save reads the new person once, for
the ids of the names and facts it sent; that read also checks the tree (rule 2
of "Only the `AI Research` tree is written"). A copy needs only the person's id,
and reads nobody after a create. An update of a person answers with each name and fact it wrote and
that one's id, and an attach with the source reference's id. A note, a
relationship and a source description each answer with their own id. So nothing
is read after a change to a person already in the tree: the answer for that
person is built from the read made before the write (rule 1) and what each write
answered. That read also serves the check that a relationship is not created
twice ("Relationships") and the tags a save rewrites ("Sources and which fact
each supports").

**What the save answers.** For each person, the entries this call wrote,
created or changed, each with its id and as stored; an entry the call did not
write is left out, so a person who gains one fact comes back with that fact, and
a new person comes back whole. `user_tree_read` reads the whole person. Then
the people removed; `refused`, `unconfirmed` and `notSent`, each entry naming
the person, what it was and why; `treeCreated`; and `warnings`, anything else
the model should pass on.

**A `value` on a vital.** FamilySearch drops a `value` sent on a `Birth`,
`Christening`, `Death` or `Burial`, with no error, and keeps each fact's reason
(`attribution.changeMessage`) apart from every other fact's (both measured). So
the tool keeps the `value` of one of these four in its reason, and a read
returns that reason as the fact's `value`. Every other fact, the four alternate
types included, keeps its `value` as FamilySearch's own.
- An update of a fact that sends no reason erases it (measured for a person's
  facts; not measured for a name or for a couple's fact). So every update of a
  fact or a name, a couple's fact included, sends back the reason its read
  carried. A vital's is its `value`; any other's is one the researcher wrote on
  the website.
- A reason holds 2,000 characters (measured), so a `value` on a vital is at most
  2,000 characters: a longer one is refused with nothing sent.
- A reason a researcher wrote on the website for a vital reads as its `value`.
- An alternate whose type is changed to its vital keeps its `value` in the
  vital's reason. A reason the researcher wrote on the alternate is not kept: the
  vital has one reason, and a read does not show an alternate's.

**One of each vital.** FamilySearch holds one `Birth`, `Christening`, `Death`
and `Burial` for a person: a second sent with no id replaces the first under its
id (measured). So a vital is changed like any other fact, by its id, and its
sources stay with it unless the model unties them with `removeSources`. A save
may leave a person at most one of each.
- **A save that would leave two of one vital is refused** with nothing sent: a
  vital with no `id` for a person who keeps the one they have, or two with no
  `id`. The answer names the one the person has, with its id, and the ways on:
  change it by its id; change its type to its alternate by id, to keep it beside
  the new one; or `remove` it. A vital with no date, place, value or source, such
  as the living rule's undated Death, counts as none: a new one takes its place
  and its id. One this save changes by its id counts.
- **A fact or name the tree already holds is not saved again.** A new fact (no
  `id`) whose type, date, place and value match a fact the person holds, or a new
  fact of a couple matching one the couple holds, as a fact or as a note, is refused
  with nothing sent; so is a new name whose prefix, given name, surname, suffix and
  type match one of the person's, a name with no type counting as a birth name; and
  so is the same new fact or name sent twice in one call, on a saved person or a new
  one. A new fact's place is its `place`, or its `standard_place` when only that is
  sent. Text is compared without case or punctuation, each run of spaces and
  punctuation counting as one space: "Amite,Mississippi" matches "Amite,
  Mississippi" and 1-11-1850 matches 1/11/1850, but 11/1/1850 does not; a
  combining mark, such as a Devanagari vowel sign, is part of its letter. The answer
  names the one held, with its id: leave the new one out, or change that one by its
  id. What is held is what the person or couple has after the save: a fact or name
  removed in the same call is not held, and one changed by its id is held with the
  values the change gives it, not those it had. A change by id is not new. A vital
  is left to the rule above, but a `Death` the living rule sends as
  `Death (alternate)` ("Living") is compared as that type, with the facts held and
  with the new facts the same call sends; so is a fact changed to `Death` by id
  that the living rule sends as `Death (alternate)`, with the new facts the same
  call sends. `user_tree_copy` is not
  checked: a copy keeps Family Tree's facts as they are, a couple's fact held twice
  there included.
- **A type change by id moves the fact** (measured, `probe-user-tree-save.ts
  retype`): it is sent whole by its id under the new type, keeping its id and
  values. Its sources follow: a source tied to it by id is tied by type when it
  becomes a vital, and one tied by type is tied to its id when it stops being
  one, each reference written back once, right after the type changes and
  before the person's new facts. Promoting an alternate over the Birth is
  the Birth's type changed to `Birth (alternate)` and the alternate's to `Birth`,
  in that order. A person's type changes and removals are sent before their new
  facts, each as its own write, so no write leaves them two of a vital or none
  they asked to keep. Two type changes that each take the other's vital (the
  Birth made a Christening and the Christening a Birth) are refused: the answer
  says to send one as its new type's alternate, and change it to the vital in the
  next save.
- **A removal and a new vital of the same type in one save** are sent as one
  update under the removed one's id, with no delete.
- **A new vital's type tag is untied from older sources.** A vital is tagged by
  type, and a type tag names whichever fact holds that type (measured), so a type
  tag a removed one left behind would read as supporting the new one. Whenever a
  `Birth`, `Christening`, `Death` or `Burial` is saved with no `id`, the tool
  takes that type tag off every source reference of the person that carries it
  and is not among the new fact's `sources`, and writes each changed reference
  back once. An untied source stays on the person, tied to no fact.
- **The alternates are custom facts** (`data:,Birth%20(alternate)`), matched
  whatever their capitalization. An alternate a researcher added on the website
  reads the same way, and a person may have alternates and no vital of their
  type.

**The preferred name.**
- **`preferred: true` on a name.** The preferred name is one fixed place:
  FamilySearch writes a name sent with `preferred: true` into the preferred
  name, which keeps its id, whatever id the name was sent with, and an update
  that sends both names with the flag moved is refused (both measured). So the
  tool moves text, not the flag: one update sends the chosen name's text, type
  and reason under the preferred name's id and the former preferred text, type
  and reason under the chosen name's id, each name keeping its id and its flag
  (measured). A new name sent with `preferred: true` goes into the preferred
  name's id, and the former text, type and reason go in the same update as a new
  alternate (measured). The
  answer gives the preferred name's id as the chosen name's, and the id that
  now holds the former one. A call that moves the preferred name and also
  changes it, or sends two names with `preferred: true` for one person, is
  refused with nothing sent.
- **Tags follow the name.** The preferred name, like a vital, is tagged only by
  type (`http://gedcomx.org/Name`): a new tag by id is refused for it, and a type
  tag names whichever name is preferred (both measured). So after the preferred
  name moves, the tool rewrites each source reference that carries either kind
  of tag on a name, once: a `Name` tag becomes a `conclusionId` tag naming the
  id that now holds the former preferred text, and a `conclusionId` tag naming
  the chosen name's id becomes a `Name` tag. A reference whose rewrite fails is reported
  with the source and the name its tag now names.

**Living.** FamilySearch keeps the `living` a person is created with, through
every later change to their facts but one: adding a `Death` fact makes them
deceased and removing it makes them living, and an update that sends `living`
changes nothing (all measured). A person created with `living: true`, or with no
`living` at all, is living, and a living person takes changed and custom facts, a
note, a tagged source, a living or deceased spouse, a deceased parent and a living
child (measured). It hides a living person from everyone but the owner.

A copy creates each person with Family Tree's own `living`, and the rule below
does not run in a copy. A save decides with the rule below, and it only ever
moves a person from living to deceased. It decides for each person a save
creates, each person whose facts a save changes, and both people of each
relationship a save adds, whether or not they have a `family_tree_id`.

**A person Family Tree shows living is never made deceased.**
- Before the tool makes a person with a `family_tree_id` deceased, it reads
  their Family Tree person by that id. When Family Tree shows them living, or
  shows this researcher nothing of them, they stay living.
- A `Death` with no `id` that the model saves for a living person with a
  `family_tree_id`, or a fact whose type it changes to `Death`, is read against
  Family Tree the same way. When Family Tree shows them living, or nothing of
  them, it is sent as `Death (alternate)`, which leaves them living, and once
  that write is saved the answer says so and why.

A person is deceased when any of these holds:
- they have a `Death` or `Burial` fact, or a `Death (alternate)` or
  `Burial (alternate)`;
- their latest possible birth year is more than 110 years before this year.

The latest possible birth year is the earliest of these that the tree gives:

| From | Latest possible birth year |
|---|---|
| a dated fact of their own, or of a couple they are in | that fact's year |
| a spouse | the spouse's year + 25 |
| a child | the child's year - 12 |
| a father, or a parent of unknown sex | the parent's year + 75 |
| a mother | the mother's year + 55 |

- A relative's year is the earliest year among the relative's **own** dated facts.
  It never comes from another relative, so the rule reaches one step and no
  further: an undated mother of an undated wife stays living.
- Only a relative joined to the person by a relationship this save adds counts,
  and the tool reads no relative from the tree. Siblings do not.
- A date that names a range counts at its last year, and `about` adds 5 years. A
  date that says only "after" a year gives no limit.
- A new person found deceased is created with `living: false`. A person already
  in the tree who is found deceased later is given a `Death` fact with no date,
  the one change FamilySearch reads; a read returns that fact as it is. When a
  `Death` fact is removed from a person the rule still finds deceased, the tool
  adds one with no date. Everyone else stays living.

### Relationships

- **Couple** (measured): `POST /platform/tree/relationships` with `person1`,
  `person2` and the couple's facts. A fact is changed by `POST
  /platform/tree/couple-relationships/{id}` with its `id`, and added by the same
  call with none. `DELETE` of the couple removes it.
- **A couple's facts** (measured): a couple stores `Marriage`, `Divorce`,
  `Annulment`, `CommonLawMarriage`, and FamilySearch's own `LivedTogether` and
  `CoupleNeverHadChildren`, and may hold several of one type (a second `Marriage`
  is added, not replaced). It refuses every other type, and refuses a custom
  fact whatever it carries (a date, a place, a value, or all three).
- **A couple fact of any other type is one note on the couple**
  (`Engagement`, `MarriageBanns`, `MarriageLicense`, `Separation`, or any other
  label). The model sees no difference: it is a fact in the couple's `facts`,
  with an `id`, and it is stored once, on the couple.
  - The note is `POST /platform/tree/couple-relationships/{id}/notes` in the
    GEDCOM X media type (measured for a plain note). Its subject is the fact's
    `type`. Its text is a `Date:` line, a `Place:` line, a `Standard place:`
    line and a `Sources:` line, each only when the fact has one, then the
    `value`. The `Sources:` line lists the ids of the sources that support the
    fact. The fact's `id` is the note's id. A fact with none of these is a note
    with an empty text: a note with no `text` is refused (400), and one with
    `text: ""` is stored and reads back with no text (measured 2026-12-14,
    `probe-user-tree-rel.ts noteNoText`). A change by the fact's id is `POST
    .../notes/{id}` with the whole new text, which keeps the note's id (measured,
    `coupleChange`).
  - A read is `GET` on the same path in the GEDCOM X media type, which answers
    `relationships[0].notes`, each with `id`, `subject` and `text` (measured
    2026-12-09, `probe-user-tree.ts couplenotes`). It turns every note on a couple back into a fact: `type` from the
    subject, `date`, `place`, `standard_place` and `sources` from the lines that
    name them, `standard_date` from the date standardizer's reading of the
    `Date:` line, and the rest of the text as `value`. A note the researcher wrote on the
    website reads the same way, as a fact whose `type` is its subject and whose
    `value` is its text.
  - A source the save names on such a fact is attached to the couple and named
    on the note's `Sources:` line: FamilySearch has no tag that names a note. A
    read lists it in the fact's `sources` and not in the couple's own. An id on
    that line that is no longer attached to the couple is ignored.
  - A change of `type` between the two kinds is an add and then a removal of the
    old one, sent only when the add was saved, and the answer gives the new id.
    Its sources go with it: a stored fact's tagged sources are named on the new
    note's `Sources:` line and untied from the deleted fact; a note's `Sources:`
    line ids still attached to the couple are tagged to the new fact by its id.
    A change of `type` between two stored types is the fact sent by its id with
    the new type, which keeps its id, date and reason (measured, `coupleChange`).
- **A couple create that carries a refused fact answers 400 and still makes the
  couple**, with no facts (measured). So the tool sends a couple only the fact
  types it stores. A create answers with the couple's id and no fact ids, so
  the couple is read once after its fact writes when a new fact's id is needed,
  for a tag or for the answer.
- **Changing a couple** (measured): a fact in `remove` is `DELETE
  /platform/tree/couple-relationships/{id}/conclusions/{fact id}`, or of
  `.../notes/{id}` for a fact kept as a note; a source in `remove` is `DELETE
  .../couple-relationships/{id}/source-references/{reference id}`.
- **ParentChild** (measured): FamilySearch holds one record per child with
  `parent1` and `parent2`. A first parent creates the record
  (`childAndParentsRelationships`); a second parent of the same child who is the
  first parent's spouse in this tree, or the only other parent, is added to it by
  `POST /platform/tree/child-and-parents-relationships/{id}` naming them in the
  empty slot, `parent1` or `parent2`, with their marker, when they have one, in
  the same `POST` (measured, `coupleChange`: it answered 201 and stored both).
  A fill carrying a new marker makes something new, so it is sent once.
  Any further parent starts a second record. Two new parents of a child with no
  record who are a couple go in one create. A record this save deletes takes no
  one.
  A read returns one ParentChild per parent per record, built from the records
  themselves, with the record's id, a dot and the parent's person id as its id,
  so the id does not depend on the parent's slot, and a parent in two records of
  one child has a link in each.
- **A parent's `subtype`** (measured) is the marker the record keeps for each
  parent, in `parent1Facts` or `parent2Facts`: `AdoptiveParent`, `StepParent`,
  `FosterParent` or `GuardianParent`, and `BiologicalParent` or none for no
  subtype. Each marker has an id. A marker sent again by its id changes in place
  and keeps its id; one sent with no id is added beside the parent's marker, so
  a change always goes by the id of the marker the parent has: the first of
  their markers that names a subtype, else their first. A subtype taken away is
  that marker sent again as `BiologicalParent`; with no marker, nothing is sent.
  `person_read` and `user_tree_read` both read a `BiologicalParent` marker as no
  subtype (lead, 2026-12-11), and a parent's subtype is the first of their
  markers, in stored order, that names one. A marker sent with no id answers
  201 with its id at the end of `Location` (`.../parent1/conclusions/{id}`,
  measured, `coupleChange`), so no read follows it. A record's create answers
  its own id alone: the record is read once after it only when a source is to
  be tied to a marker it made.
- **A ParentChild's `sources`** (measured). A source is attached to the record,
  which holds both parents, and tagged to each parent it supports by the id of
  that parent's marker (`{conclusionId}`); a tag naming the parent's person id,
  or a type, is refused. A parent with no marker is first given a
  `BiologicalParent` marker, sent with no id, for its id; it reads as no
  subtype, as no marker does. A reference's tags are changed by sending it again
  by its id to `.../source-references` with the whole new list, which replaces
  the old one and keeps the reference's id.
- **A reference with no tag reads on every parent the record holds.** Only the
  website or Family Tree makes one, and the tool changes it only when a save
  names it, so a parent who joins the record later reads with it too. That is
  accepted: it is what such a reference means on FamilySearch. A reference whose
  tags all name markers the record no longer has is not one of these: it reads
  on no parent's link.
- **A source comes off one parent's link** by losing that parent's marker tag. A
  reference left with no tag comes off the record (`DELETE
  .../source-references/{id}`), since with no tag it would read on the other
  parent's link. A reference with no tag that `removeSources` or `remove` names
  is tagged instead to the record's other parent, given a `BiologicalParent`
  marker first if they have none; with no other parent, or when this save
  removes the other parent, it comes off the record, in that last case only
  once the removal is saved.
  One that `sources` names already supports that parent, so nothing is sent. On a
  ParentChild, `removeSources` and `remove` both do this: the record has no place
  for a source tied to neither parent.
- **Removing a ParentChild** (measured): one parent of two is removed by `DELETE
  /platform/tree/child-and-parents-relationships/{id}/parent1` or `/parent2`,
  which takes that parent's marker with it; the other parent keeps their slot.
  A source tagged to the removed marker stays on the record with a tag that names
  nothing, so the tool then takes that marker's tag off each reference that has
  it, by the marker's id from the read of the record before the removal, and
  takes off the record a reference whose last tag it was. A reference with no
  tag stays as it is, on the remaining parent's link. The clean-up is sent only
  when the removal was saved, and a reference this save ties to another parent
  of the record is rewritten in the tags step instead of taken off; when that
  tie is refused, or not sent because the joining parent's link was not saved,
  the clean-up runs after the tags step, so no tag naming the removed marker is
  left. A tie whose write was lost may have landed, and one the save stopped
  before, so nothing more is sent for that reference, and a clean-up write is never sent
  twice in one save. The only
  parent cannot be removed that way (400), so the record is deleted, once when
  both are removed.
- **Relationship removals are sent before relationship adds,** so a parent who
  replaces a removed one joins the record that remains, in the slot the removal
  emptied, instead of starting a second record. A parent is never replaced in
  place: a `POST` naming another person in a filled slot keeps that slot's
  marker and the sources tagged to it, for the new parent (measured).
- A relationship is never created twice: the read of each person before the write
  carries their couples and child-and-parents records (measured), and the tool
  checks them first, because FamilySearch stores a duplicate couple without
  complaint (beta). A new Couple of two people who have one, or a new
  ParentChild of a parent already in one of the child's records, is not sent: it
  goes in `notSent` with "already in the tree as <id>: send its facts and sources
  by that id" (lead, 2026-12-11), and the rest of the save is sent. Two entries
  in one call naming the same pair are treated the same way, the second naming
  the first. A relationship not sent adds no relative to the living rule. One
  that the same save removes first is sent only when that removal was saved;
  otherwise it goes in `notSent`, "depends on the removal of <id>". A couple the
  save removes makes no two people spouses for a join.
- **A relationship named by its id is read first** (`GET
  .../couple-relationships/{id}` or `.../child-and-parents-relationships/{id}`,
  once per record), and the people it joins are read with the people the save
  names, under rule 1: a Family Tree relationship's people are Family Tree people,
  and the call is refused with nothing sent. One no read finds, or a ParentChild
  id whose parent is in neither slot of its record, refuses the call. A couple
  change that names a fact id, removes one, or adds a fact of a type kept as a note,
  also reads the couple's notes. A
  change whose ends differ from the read refuses the call with nothing sent
  (lead, 2026-12-11).

### Sources and which fact each supports

- **A source is a FamilySearch source description** (measured): `POST
  /platform/sources/descriptions` with `titles`, `citations`, `about`. For a
  FamilySearch record or image ARK the tool fills the title and citation from the
  record and sets `about` to its URL, and one description serves every `ref` to
  that ARK in the same save. A record persona (`1:1`) takes its collection's title
  and the persona's citation, read once with the save's time bound; a persona
  FamilySearch answers 403 or 404 for refuses the call with nothing sent. A `1:2`
  record or a `3:1` or `3:2` image ARK, and a persona whose record gives no title,
  is saved with the ARK as its title and no citation. A record already attached to the person the `ref`
  is on is not attached again: the read of that person before the write is made
  with `?sourceDescriptions=true` whenever their entry names a source, which adds
  each attached description and its `about` (measured), and the tool uses the one
  whose `about` is the record's URL. A description found that way serves every
  `ref` to that ARK in the same save, on other people too. Nothing else looks
  through the tree for an earlier description: a source already in the tree is
  named by its id.
- **A read names a record source by its ARK.** A description whose `about` is a
  FamilySearch record or image is read with that ARK as its id, so one record
  has one id on every person who cites it; every other description is read by
  its own id. Two descriptions of one record on one person read as one source.
- **Attaching** (measured): a `POST` to the person with `sources:
  [{description}]`, or to `.../couple-relationships/{id}/source-references`, or
  `.../child-and-parents-relationships/{id}/source-references` (that last one
  with the FamilySearch media type).
- **`sources` on a fact or name is a tag on that attachment** (measured):

| What is supported | Tag |
|---|---|
| the preferred name, sex, birth, christening, death, burial | `{resource: "http://gedcomx.org/<Name\|Gender\|Birth\|Christening\|Death\|Burial>"}` |
| any other fact, an alternate name, a couple's marriage fact | `{conclusionId: <the fact's or name's id>}` |

- **`sources` on a changed fact, name or relationship adds** to what supports it,
  and leaves what supported it before. **`removeSources` unties:** the tag naming
  that fact or name comes off each source named, and the source stays on the
  person, or on the couple. `remove` takes a source off the person or the couple
  entirely. On a ParentChild both take the source off that parent's link alone
  ("A source comes off one parent's link").
- **A reference's tags are replaced as a whole** (measured), and a save sends only
  the fields that change. So the tool takes the person's source references and
  their tags from the read made before the write (measured: a read by id carries
  them), changes only the tags of the facts and names this save names, and writes
  each changed reference back. Tags it did not write, the researcher's own among
  them, are kept.
  A save, a copy and a merge each hold one lock for the researcher, in the
  server, for the whole call, so two of them never change one person's tags at
  the same moment. A second server, or the website, still can, and one of the
  two changes is then lost; that is accepted.
- A tag is sent only for a fact the person has. A tag by id needs the fact's id,
  so a new fact is created before the source is tagged to it; the tags can go in
  the call that attaches the source.
- **A read inverts the tags** into `sources` on each fact and name. A tag whose
  fact is gone is ignored, and so is a `Gender` tag, which no field here holds. A
  reference left with no tag on a fact or name is listed in the person's own
  `sources`. A save keeps the tags it ignores on a read, except a tag naming a
  fact, name or marker that is gone, which it drops from any reference it
  rewrites: FamilySearch refused a tag naming an id that is not a conclusion
  (measured), and such a tag supports nothing.

### Notes

- A note (measured) is `POST /platform/tree/persons/{pid}/notes` with `subject`
  (the title) and `text`; a change is a `POST` to `.../notes/{id}`, and a delete
  a `DELETE` of it.
- **`user_tree_note` writes a note's fields as its text, in one layout:** each field with
  something in it, in the order `conclusion`, `conflicts`, `candidates`,
  `ruled_out`, `searches`, `next_steps`, as its header on a line of its own
  (`Conclusion:`, `Conflicts:`, `Candidates:`, `Ruled out:`, `Searches:`,
  `Next steps:`), then the `conclusion` paragraph, each of its line breaks
  written as a line feed, or one `- ` line per item. One blank line separates
  two fields and none follows the last, so a stored
  text's length is the `characters` counted on the text sent. FamilySearch keeps
  a note in this layout exactly as sent, its line breaks, blank lines and `- `
  lines included (measured, `dev/try-user-tree.ts`, 2026-12-12). The website's
  person page shows it the same way: each header and each `- ` line on a line of
  its own, the `- ` as written, and a blank line between two fields (measured
  2026-12-12, `--hold`). Written out, a note is at most 10,000 characters.
- **A read turns a text in that layout back into the fields.** A text is in the
  layout when its first non-blank line is a header, each header comes at most
  once and in the order above, and every non-blank line under a header other
  than `Conclusion:` begins `- `. Any other text, such as a note the researcher
  wrote on the website, is read as `text`.
- **A change is read, made and written whole.** `user_tree_note` reads the
  person (rule 1) and their notes (`GET .../persons/{pid}/notes`, as
  `user_tree_read` does), and finds the note by its `id`. A call with no `id`
  reads the notes too, and goes to the research note whose title is the call's,
  compared trimmed and ignoring case, or, with no `title`, to the person's only
  research note; such a change keeps the note's stored title. With no research
  note of that title, it opens a new note. The researcher's own notes are never
  found this way. For each item in
  `remove` it takes off one item with that exact text, puts each item in `add`
  at the end of its list, replaces
  `conclusion` and `title` when they are sent, and writes the note back whole
  under its id. A field the call does not touch is written back as read. An edit
  the researcher makes on the website between that read and the write is lost.
- **A note the researcher wrote is not changed.** A note whose stored text is not
  in the layout is refused for a change, saying it is the researcher's own; a
  new note holds the research. It may be deleted.
- **Refused, with nothing sent:** a `title` that is blank, with or without an
  `id`; a call with no `id` that sends nothing but
  `title`, or no `conclusion` and no item in `add` or `remove`; a key sent both
  at the top level and inside `add`; after the notes are read, a new note with
  no `title` (the person has no research note), `remove` on a new note, a call
  with no `id` or `title` when the person has several research notes, and a
  title two or more research notes share, each refusal listing the notes' `id`
  and `title`; an `id` that is not among the person's notes;
  an item that is empty or holds a line break; a `conclusion` line that is a
  header; an item in `remove` that is not on the note, named; `delete` with
  anything but `id`; a change that would leave the note nothing but its title
  (`delete` removes a note); a change that sends nothing to change, or that
  leaves the note as it was, since every note write sets the search count to
  zero and an empty one would silence the reminder; a note over 10,000
  characters written out, with its length, so the model condenses old searches
  (a new note, which takes no `remove`, is told to send less); and, last, a
  note whose text written out would not read back as the fields sent, which
  would read as the researcher's own from then on. A line of the conclusion
  is a header when it is one less its indent.
- A new note is sent once, and a change or a delete is sent once more on a lost
  answer ("Writes that fail"). A call holds the researcher's lock and the call's
  time budget, as a save does.
- `user_tree_note` answers with the note's `id`, `title` and `characters`, the
  length of its stored text, and `warnings` when FamilySearch's 2xx carried a
  `Warning` or saved a new note without giving its id, or when a call with no
  `id` replaced a conclusion that was there and is different: "this call had no
  id, so it changed the note already on this person, `<id>`. Its conclusion was:
  "`<old conclusion>`"." That one is given on a saved or an unconfirmed answer
  alike, since the old conclusion may be gone; a delete answers `id`,
  `title` and `deleted: true`. Once the write
  is sent, a failure is returned, not thrown: `title`, the `id` when the note has
  one, and `refused`, `unconfirmed` or `notSent` with the reason. An unconfirmed
  new note's reason tells the model to read the person's notes with
  `user_tree_read` before opening the note again, so a lost create does not
  become a second note. Only a write that was saved sets the search count to
  zero: a 2xx, or a delete sent once more and answered 404 or 410, which the
  first send made.

**Decided, for a call with no `id` and for keys inside `add`:**

- **Two or more research notes with the same title are refused, each listed by
  `id` and `title`.** The tool cannot tell which is meant, and trees already hold
  such pairs. Taking the newest was considered; a read of the notes gives no
  date to pick by.
- **A match by title keeps the note's stored title.** The call's `title` is not
  a rename; otherwise a difference in case alone would count as a change, get
  past the "leaves the note as it was" refusal, and set the search count to zero.
- **A call with no `id` that replaces a different conclusion says so in
  `warnings`, with the old conclusion.** A new conversation that sends "Not yet
  known." would otherwise erase an earlier answer unseen. Refusing was
  considered; it brings back the retry that taking the call removes. A change
  sent with an `id` answers as before.
- **An empty `remove` (`{}`, `null` or lists with no items) or a null
  `conclusion` inside `add` counts as not sent**, so it never clashes with the
  top-level key. A `conclusion` of `""` inside `add` takes the conclusion off,
  as the top-level one does.
- **Only `conclusion` and `remove`, and only inside `add`, are moved.** Any other
  unknown key, and anything but a list inside `remove`, is refused. The two keys
  are not added to the input schema: the top level stays the documented place.
- **`delete` still needs an `id`.** It never goes by title or by "the only note".
- **A matched call is a change, not a new note.** It is sent to `.../notes/{id}`
  through the change path, so `remove` works, the 10,000-character message is
  the change's, and a lost answer is sent once more. The notes are read under
  the researcher's lock the call already holds.

### Finding and reading

- **`user_tree_find`** lists the tree's person ids (`GET
  /platform/trees/{id}/persons`, `Accept: application/json`), reads them with the
  bulk read under the current-tree rule above, and filters in memory. The bulk
  read returns each person's names, facts and `tree-person-references` (measured),
  which is what `familyTreeId` is matched on. It reads the whole tree on every
  call, and so does a copy's look for who is already copied. With no argument
  it reads `GET /platform/trees/{id}/changes`, which lists changes oldest first
  in pages and takes a `timestamp` in milliseconds to start from (both
  measured; a `timestamp` in seconds is ignored, and one written as text is
  refused). A change to a person names them in `persons`; a change to a couple
  names its people only in `relationships[].person1` and `person2`, and one to a
  child-and-parents record only in `child-and-parents-relationships[].child`,
  `parent1` and `parent2` (measured), so the people are read from all three.
- **`user_tree_read`** is built on `readPerson`'s fetch and conversion
  (`src/tools/person-read.ts`), which read a user-tree person as it is (measured),
  and not on `person_read`'s answer to the model, which drops fact and name ids.
  It reads no memories, keeps every id, takes the tags from the person's source
  references and the `family_tree_id` from `tree-person-references`, and adds the
  notes. A plain read of a person carries each child-and-parents record they are
  in with both parents' markers (with ids) and its references with their tags,
  and each couple with its facts (ids, reasons) and its tagged references
  (measured 2026-12-14, `probe-user-tree-rel.ts personRead`), so neither tool
  reads a relationship again for them. `?sourceDescriptions=true` does not add a
  relationship's references' descriptions (measured, same run): `user_tree_read`
  fetches them with the relatives' (`GET /platform/sources/descriptions/{id}`),
  and the save reads one only for a relationship entry that names a source, to
  match a record ARK. It reads each person by id: the bulk read returns source references
  without their tags (measured). The tree that read names says whether an id is
  a saved person's (rule 1 of "Only the `AI Research` tree is written"), so the
  tool lists no tree to check one. An id whose read names no tree is a Family
  Tree id, and its saved copy is found the way `user_tree_find` matches
  `familyTreeId`.
- **`user_tree_read`'s answer is held to `TOOL_RESULT_CHAR_BUDGET`** (40,000
  characters, `src/constants.ts`). People are returned whole, in the order asked
  for, while they fit, and `notRead` lists the ids of the rest. The first person
  is returned whatever their size. The notes on ids that were not read (refused,
  not found, or out of time: one short sentence each, at most 5) come after, and
  can take a lone first person's answer past 40,000 characters, still well under
  the client's 50,000. With two or more people, a last check leaves out the last
  person, with every id asked that named them, until the answer, notes included,
  fits.
- **A person who alone would pass that limit is returned with their notes by
  title:** each note carries only `id`, `title` and `characters`, the length of
  its stored text. This holds wherever the person stands in the order, and
  the limit is then applied to them in that form. The answer carries `warning`,
  one sentence for each such person: their name and id, the total length of
  their notes, that the notes are listed by title and up to 3 are read in full
  with `noteIds`, and to tell the researcher and offer to shorten them. The warning is
  given only when the person, with their notes by title, then fits: a person
  still over the limit is too large for their facts and relatives, not their
  notes, and shortening the notes would not help. The model
  shortens a note by reading it in full and, with `user_tree_note`, removing old
  items and adding one line that condenses them.
- **`noteIds` reads notes in full.** It names 1 to 3 notes of the one person in
  `personIds`. The answer is that person as any read returns them, with the
  notes named in full, in the order named, while the answer fits, and every
  other note of theirs by title, a named one that did not fit included.
  `noteIds` with more than one person, and an id that is not a note of that
  person, are refused. It makes no call a read does not make already: a
  person's notes come in one read.

### Other tools and a saved person

The `user_tree_*` tools are the only tools for a person in a user tree. Every
other tool that takes a person id reads Family Tree and takes a Family Tree id.
What FamilySearch answers each of them for a saved person's id (measured:
`probe-user-tree-save.ts tools`, `ancestry` and `screen`), and what the tool does:

| Tool | FamilySearch's answer for a user-tree person's id | The tool |
|---|---|---|
| `person_ancestors`, `tree_gaps` | the people, their names and lifespans, and no facts while Family Tree is the session's current tree. `tree_gaps` would report a birth and a death as missing for each | refuses the id |
| `person_read`, `person_warnings` | in full, whichever tree the session has selected | unchanged |
| `person_quality` | refused (`FORBIDDEN`) under either selection | unchanged |
| `person_record_matches`, `person_person_matches` | no matches under either selection | unchanged |
| `source_screen` | in full under either selection: the person's one source on a real record read and scored, with the same verdict and score with Family Tree or the user tree selected (measured 2026-12-14) | unchanged |

- **`person_ancestors` and `tree_gaps` refuse a user-tree person's id.** Each
  reads the person by id, as rule 1 of "Only the `AI Research` tree is written"
  does, and when that read names a tree it sends nothing more and answers that
  the id is a person in the researcher's own tree, that this tool reads Family
  Tree, and to read the person with `user_tree_read` and pass their
  `family_tree_id` here when they have one. A read that names no tree is a
  Family Tree person. A call answered from `treeFixture` makes no such read.
- **Both select Family Tree, then make their ancestry and descendancy reads**,
  under the per-user lock (`src/utils/session-tree.ts`), with nothing to put back
  and no read of the selection. `PRIVATE` is Family Tree to the session
  service the helper uses (a `POST` of `{treeId: "PRIVATE"}`, measured), as
  `{trees: [{id: "GLOBAL"}]}` is to `POST /platform/trees/current`. Under the
  lock, neither a bulk read nor one of these reads runs while the other has its
  tree selected. These two take shared turns, so they run beside each other.
- **A user-tree person has no record matches and no person matches.** A copy of
  a Family Tree person who has record matches there, saved in an un-hidden tree
  with the same names, facts, parents and spouse and no sources, had neither
  kind 6 and 15 minutes later, and Family Tree's person did not list the copy as
  a possible duplicate (measured once, 2026-12-10).
- **The ancestry and descendancy reads return facts only for people of the
  session's current tree** (`GET /platform/tree/ancestry` and `/descendancy`
  with `personDetails=true`; five passes, the selection alternating). It holds
  both ways: with a user tree selected, a Family Tree person's ancestors come
  back with no facts. A `treeId` on the URL changes nothing.

### Copying and merging

- **`user_tree_copy`** reads each person with `readPerson`, creates the ones no
  saved person is linked to, and adds the couple relationships, each with every
  fact Family Tree holds on it (marriage, divorce, annulment and the rest), and
  the parent-child relationships Family Tree records among people now in the
  tree, each with Family Tree's `subtype`. A relationship is added only when a
  person this call copies is one of its two: someone already copied is left
  unchanged. A copied fact carries Family Tree's date and its place as Family
  Tree standardized it (`place.description` sent as it is, with no lookup), and
  no reason: Family Tree's reasons are not copied. A person's Birth, Christening,
  Death and Burial are copied one of each: the one Family Tree marks primary, else
  the first; a further one of a kind is copied as its alternate
  (`Birth (alternate)`).
- **How a copy reads and writes.** A copy holds the researcher's lock for the
  whole call, as a save does. Every Family Tree person is read first, with
  `relativeSources: false` and one deadline shared by all the reads, and those
  reads finish before the tree is selected. A copy compares and links on the id
  `readPerson` resolves an id to, so a merged Family Tree id and its survivor are
  one person; an id whose read names a tree is refused with nothing sent. It
  then finds who is already copied with one bulk read of the whole tree
  (`tree-person-references`, as `user_tree_find` matches `familyTreeId`), once and
  before the first write, under `withSessionTreeHeld`, since the lock is not
  re-entrant. A person linked to the id asked, which Family Tree has since merged
  into another, is someone already copied too, and the answer says they are still
  linked to the merged-away id and to save their `family_tree_id` as the id it
  merged into. A person linked to a merged-away id is found only when that id is
  asked: asked by the id it merged into, or met as a relative, they are not
  found, since finding them would take a Family Tree read of every saved
  person's link. A read that
  fails, does not finish, or answers for fewer people than the tree's list names
  stops the copy with nothing sent; a listed person the read left out is first
  read by id, and one FamilySearch no longer has (404 or 410, a person removed)
  does not count. The copy then writes through the save's own
  pipeline: each create names the tree, and the link to the Family Tree person is
  an update right after the create.
- **What a copy answers.** A person copy could not create comes back in their row
  with FamilySearch's reason, as a save's refusals do; the rest stay copied. A
  create whose answer is lost comes back in their row as unconfirmed, and nobody
  is adopted from the tree's person list: a create that did land left the person
  with no link, so a second copy of that id would add them again, and the row
  tells the model to look with `user_tree_find`, by name, before copying them
  again. A link that was not saved comes back in the person's row with what to
  save.
- **A living person is copied like anyone else** and created living, so
  FamilySearch hides them from everyone but the researcher. Family Tree returns
  the researcher's own living person in full (measured), and `readPerson` passes
  them on with `living: true`. A living person Family Tree does not show this
  researcher comes back from `readPerson` with an empty name and no facts: that
  person is not created, and their row says so.
- **A copied person keeps Family Tree's living status**, living or deceased: the
  copy sends the `living` that `readPerson` returns, and the living rule does not
  run in the copy. A later save runs it on them, and one Family Tree shows living
  stays living ("Living").
- **`user_tree_merge`** (measured) reads `GET
  /platform/tree/persons/{keep}/merges/{duplicate}` and `POST`s the same path with
  the analysis' `duplicateResources` as `resourcesToCopy` and nothing to delete.
  The survivor then holds the duplicate's notes, its couple and parent-child
  relationships, and the facts the survivor lacked. Where the two disagree, and
  where both cite one source, the survivor's own fact and tags stay and the
  duplicate's are lost. The duplicate leaves the tree's person list. When both
  were linked to Family Tree, a read gives the survivor's own `family_tree_id`
  and a find matches either link the survivor holds.
- **A merge is checked and sent once.** `keep` and `duplicate` are each read with
  the write path's own check (rule 1 of "Only the `AI Research` tree is
  written") before the analysis is read, and `keep` equal to `duplicate` is
  refused with nothing sent. The merge is sent once: a lost answer is reported as
  unconfirmed, with no read of the person list to see whether it landed. The
  answer lists the duplicate's facts that were not carried: those no
  `duplicateResources` entry names (an entry is a `resource` URL ending in the
  fact's id; measured, 2026-12-15), less any `keep` already holds the same (type,
  date, place and value). When the analysis names none of the duplicate's other
  facts in any of its lists, which were carried is not known, and the answer
  says to read `keep`.

### Writes that fail

- **Nothing is read to see whether a write landed.** Writes go through
  `fsFetchWithTimeout`, never the retrying `fsFetch`. A write that makes
  something new is sent once: a person, a name, a fact, a note, a relationship, a
  source description, an attachment and a parent marker, and an update that
  carries a new name or fact; so is a merge. On a 5xx or a lost answer it is
  reported as unconfirmed, and what depends on it is not sent. A write by id (a
  changed fact, name, note, gender or relationship, a reference's tag list, the
  tree's un-hide) and a delete are sent once more; a 404 or 410 on a resent delete means the first one
  landed (measured). For an unconfirmed person the reason tells the model to look
  with `user_tree_find` and, if the person is there, save the rest onto that id
  rather than add them again.
- **A 429, or a 503 with `Retry-After`** (beta: not processed): the tool waits as
  asked and sends again, within the call's time budget. A write it stops waiting
  on, because the wait would run past that budget or it has waited three times,
  is listed in `notSent`.
- **A 2xx is a success, with or without a `Warning` header.** The write is
  reported as saved, with its id, and the warning is passed on.
- **A save is ordered** sources; people; each person's type changes and fact
  and name removals ("One of each vital"), then the re-tying of their sources,
  then their other facts and names; relationship removals; relationships; tags; a
  couple's notes; and last the removals of a couple's notes, of the old half of
  a couple fact that changed kind, of sources from a person, a couple or a
  record, and of people. A couple's fact removals go with its other fact writes,
  before its new facts. A reference may be written twice in a save: once when it
  is re-tied, and once in the tags step. The answer lists what was saved,
  what FamilySearch refused with its own reason (read from the `Warning` header),
  and what was not sent because something it depends on failed.
- **A save is sized to finish inside one tool call** (60 s on the bridge): at
  most 5 people a call. A larger save is refused with nothing sent. A save
  creating 5 people with 13 facts and 2 notes, and making the tree, took 9.3 s
  and 12.4 s (36 requests, 10 writes); a save changing 2 people took 4.5 to
  6.2 s (measured: `dev/try-user-tree.ts`, 2026-12-10, against the tools' 40 s
  budget). A save creating a family of 5 with 5 relationships (a couple with a
  Marriage and an `Engagement` note, two child-and-parents records with markers
  and sources tied to one parent's link), 3 sources and the tree took 13.6 s and
  14.9 s (40 requests, 22 writes; `dev/try-user-tree.ts`, 2026-12-14). A copy
  of 4 people (a person, both parents and a spouse, with the couple's Marriage)
  took 11.3 s (41 requests, 13 writes; `dev/try-user-tree.ts --copy KWZZ-999`,
  2026-12-15).
- **Rate limiting** (measured, same runs): 108 and 112 requests in about 30 s
  met no 429, no 503 and no `Retry-After`. The median write took 285 to 301 ms
  and the median read 234 to 244 ms.
- **A call stops before its time runs out.** A save, a copy and a merge each
  have `USER_TREE_BUDGET_MS` (40 s) from the start of the call, less 5 s kept
  for building the answer. Before each write the tool looks at the time left;
  when none is left it sends nothing more, and the answer lists what was not
  sent because the call ran out of time, so the model sends it in another call.

## Limits FamilySearch sets

| Limit | Value | Rests on |
|---|---|---|
| a note's text | 10,240 characters; a title is required | measured |
| a fact's reason (`attribution.changeMessage`), which holds the `value` of a vital | 2,000 characters. An update whose first fact held one of 2,001 was refused and wrote nothing | measured |
| one fact twice on a person | stored once | measured |
| a `Residence` with a date and neither place nor value | refused, and in a create the whole person with it; nothing is left behind. The tool sends one as a custom fact, which is stored ("People") | measured |
| a `value` on a `Birth`, `Christening`, `Death` or `Burial` | not kept: dropped with no error, on a create and on an update. A custom fact `Birth (alternate)` and its kin keep their `value` (3,000 characters were kept). The tool keeps a vital's in its reason ("People") | measured |
| a couple | refused when either partner's sex is `Unknown` | beta |
| the preferred name | cannot be removed, only changed | documented |
| ids in one bulk read (`?pids=`) | 200; 400 ids answered 400, "A maximum of 200 person ids are allowed." | measured (2026-12-09) |
| the death fact | documented as not removable; a `DELETE` removed it and the person read as living | measured |
| trees per account | about 10 | beta |

## Not yet measured

Whoever builds the part that depends on one of these measures it, with the probe
scripts as the pattern, and writes the result into the probe's header.

- What Family Tree returns for a living person other than the researcher's own:
  a relative the researcher entered, and one somebody else entered. `readPerson`
  expects no body (204) for a person it may not see. The living rule's Family
  Tree check treats a person it may not see as living.
- Whether claude.ai loads a tool marked `anthropic/alwaysLoad` up front. Claude
  Desktop does not ("Keeping research notes").
- `GET /platform/trees/{id}/persons` past its first page.
- How the person-taking tools not listed under "Other tools and a saved person"
  answer for a user-tree person id, and which tools besides `person_ancestors`,
  `tree_gaps`, `source_attachments` and the bulk read answer from the session's
  current tree. A Family Tree
  person's record matches answer the same under either selection (measured).
- Whether the browser in which the tools' sign-in was granted shares the tools'
  session, and with it the selection. A browser signed in apart from the tools
  does not (measured).
- What the bulk read `?pids=` answers for a removed person still on the tree's
  person list. In the one run that looked, none of 10 removed people stayed listed
  (`dev/try-user-tree.ts`, 2026-12-15). A copy reads a listed person the bulk read
  left out by id, and takes only a 404 or a 410 as removed.

## What adding the tools touches

Beyond each tool's own file in `src/tools/`: `allToolSchemas` in
`src/tool-schemas.ts`, the dispatch arm in `src/server.ts`, `manifest.json`'s
`tools`, the tool count pinned in `tests/packaging/manifest.test.ts`, a row in
`dev/smoke-calls.ts` (each tool an exclusion: the smoke run has no tree to write
to), `docs/catalog.md`, the tool count in `CLAUDE.md`, `e2e-test-spec.md` §17.3, `source_attachments`' lock, and `person_ancestors`
and `tree_gaps` with their own specs and tests ("Other tools and a saved
person"). `user_tree_note` also touches `ALWAYS_LOAD`, and `src/server.ts` for the
server's `instructions` and the search tools' `reminder` ("Keeping research
notes").

## Verification

- **Unit tests** run each tool against a fake FamilySearch that models what the
  probes measured: by-id writes that ignore the current tree and any tree they
  name, a create that follows it unless its body names a tree, a read by id that
  returns relatives only when asked, a create that answers with no body and an
  update that answers with the ids it wrote, a second vital replacing the first
  under its id, an update of a fact replacing it whole, a vital keeping no
  `value`, each fact keeping its own reason until an update of it sends none, a
  name sent with `preferred: true` landing in the preferred name's id, tags
  replaced as a whole list, a type tag naming whichever fact holds its type, a
  tag left behind by a deleted fact, living following the death fact, the note
  limits, and a write whose answer is lost. These tests are named, and each fails
  until its rule is built:
  - a save, a removal, a note and a merge naming a Family Tree person id, and a
    change or removal naming a Family Tree relationship id, send nothing, and the
    answer names `user_tree_find`;
  - each create of a person names the `AI Research` tree in its body, and no
    save sets the session's current tree;
  - a create whose read names another tree stops the call, and nothing more is
    sent;
  - a save that changes a person already in the tree reads that person once,
    before the write, and a save that creates a person reads them once, after;
  - a date is sent as written, and a read returns it with `standard_date`;
  - a `Death` with no `id` for a person who has a dated Death sends nothing and
    names that Death's id; the same save changing that Death's type to
    `Death (alternate)` by id sends the type change first, then the new Death,
    and the old Death's source is tied to it by its id;
  - two `Birth`s for one person in one save send nothing;
  - an `Occupation` sent by its id as a `Religion` keeps its id and its source;
  - a `value` saved on a death is read back on it, and is still on it after a
    later change to that death;
  - a change to a fact whose reason the researcher wrote leaves that reason on
    it;
  - a save that adds one fact with a source leaves that source's other tags, and
    a tag the tool did not write, in place;
  - `sources` on a changed fact adds a tag and keeps the fact's other sources,
    and `removeSources` takes one tag off and leaves the source on the person;
  - an `Engagement` on a couple is one note and no couple fact, and a change by
    its id posts to that note; its source is attached to the couple and named on
    the note's `Sources:` line, and a read gives it on the fact, not the couple;
    one with nothing in it is a note with text `""`;
  - a couple's `Marriage` and `LivedTogether` are sent by their FamilySearch
    types, never as a custom fact;
  - a new Couple of two people who have one, and a new ParentChild the tree
    holds, send no relationship write, and `notSent` gives the id;
  - a second parent joins the child's record in its empty slot, and a third
    starts a second record; a father removed and another added in one save is
    one record, the removal sent first, and each link's id names its parent;
  - a subtype and a source on one parent's link read on that link only; a parent
    with no marker given a source gets a `BiologicalParent` marker and reads with
    no subtype; `subtype: "Biological"` sends the marker by its id;
  - when a parent's removal is refused, its clean-up and the join into its slot
    are not sent;
  - a couple fact changing kind keeps its sources, both ways;
  - an undated new child of a new father born 1700 is created deceased;
  - `removeSources` on one parent's ParentChild leaves a source the other
    parent shares on the other parent's link, and takes one only that parent
    had off the record; a source with no tag, taken off one parent, reads on the
    other parent's link alone, and `sources` naming it on one parent sends
    nothing;
  - a source whose only tag names a removed parent's marker reads on no
    parent's link, and a reference rewritten with a tag naming a deleted fact
    is sent without that tag;
  - a parent removed and another put in the slot: the new parent reads with
    none of the sources tagged to the removed parent, and the other parent keeps
    theirs;
  - a record cited by its ARK on two people reads back under that ARK on both;
  - a save giving `family_tree_id` to a new person sends nothing;
  - a save that would make a person with a `family_tree_id` deceased, whom
    Family Tree shows living, leaves them living, and a `Death` saved for them
    is sent as `Death (alternate)`;
  - a create whose answer is lost is not sent twice;
  - a save whose time runs out sends nothing more and lists what it did not
    send;
  - a note change that adds one item and removes another writes the rest of
    the note as read;
  - a note the researcher wrote on the website is not changed, and an item in
    `remove` that is not on the note sends nothing and names it;
  - with the search reminder on, a search answer begins with `reminder` after
    three searches with no note write, and not after a note write; and neither
    it nor the server's instructions appear while `user_tree_note` is not on the
    tool list;
  - the real server's search answer begins with `reminder` from the third
    search;
  - `person_read`'s and `record_search`'s served descriptions open with
    `LOAD_SAVE_TOOLS`, and no other tool's description holds it; it is not added
    while `user_tree_copy`, `user_tree_note` or `user_tree_save` is off the tool list
    (`tests/packaging/load-save-tools.test.ts`);
  - a search's answer carries no reminder while user_tree_copy, or
    user_tree_save, is not on the tool list, though the instructions are sent;
  - a note's answer begins with `reminder` when the call sets a conclusion, at the top
    level or inside `add`, also when
    the note was refused or unconfirmed; and not for an empty or blank conclusion, a
    `delete` or an `add` alone, nor while `user_tree_save` is not on the tool list;
  - `LOAD_SAVE_TOOLS` and `user_tree_save`'s served description ask for every fact a
    record establishes about the person being researched or their family, whatever
    the answer, and send an unproven candidate or a person ruled out to the note
    alone, and the description still sends the rest to the note
    (`tests/packaging/load-save-tools.test.ts`);
  - a copy's answer carries the already-in-tree reminder when it names someone
    the tree held before, also beside a person it made, and not for the second
    row of a person it made under a merged id and its survivor; while
    `user_tree_read` is not on the tool list it carries the first reminder
    (`tests/tools/user-tree-copy.test.ts`);
  - a merge of a person with themselves sends nothing, and a merge whose answer
    is lost is not sent twice;
  - a copy of a Family Tree id already linked creates nobody; two copies of one
    Family Tree id started together create one person, with the second finding
    the first's; a copy of a living Family Tree person creates them living, with
    their name and facts, whatever their dates; a copy of a deceased one with no
    facts creates them deceased; a copy of a person read with an empty name
    creates nobody and says why; a copy reads nobody after a create; a copied
    vital carries no reason, and its place is Family Tree's standardized one
    with no lookup; a copy that makes the tree makes it public, with a created
    person as its starting person.
- **`person_ancestors` and `tree_gaps`** run against the same fake, whose
  ancestry and descendancy reads return facts only for people of the selected
  tree. Two more named tests, each run for both tools:
  - given a user-tree person's id, the tool sends no ancestry or descendancy
    read and its answer names `user_tree_read`;
  - given a Family Tree person's id while the `AI Research` tree is selected,
    the tool selects Family Tree, returns that person's facts and leaves Family
    Tree selected.
- **A round trip on a live tree** (`dev/try-user-tree.ts`, run by hand): through
  the tools' own find-or-create path it saves a family of five with sources and
  their relationships (a couple with a Marriage and a sourced Engagement, two
  parents of one child, a step-father and an adoptive mother of another), removes
  one parent and adds another in one save, changes subtypes and takes a source
  off one parent's link, opens a
  research note and changes it with `user_tree_note`, sends two calls with its
  title and no `id` and checks the person still has one note of that title, reads it back, and compares names, relationships, fact types, standard dates,
  standard places, each fact's sources and each note with what was sent. With
  `--copy` it copies a Family Tree person with their parents and spouses, times
  it, reads them back by their Family Tree ids, and copies them again to check
  nobody is made twice. It merges two people it invented with `user_tree_merge`
  and prints one entry of the merge analysis. It then removes the people and
  sources it created, and deletes the tree only when this run created it, after
  removing the relationships it made.

## How often the model saves

Four things ask the model to save: `user_tree_save`'s description ("Save as you go,
without asking"), the opening of `person_read`'s and `record_search`'s descriptions,
a search's `reminder`, and the `reminder` on a note's conclusion ("Keeping research notes"). The server's
instructions ask only for a research note.

**Lite runs.** The count is taken over the lite e2e runs committed since the runner gave each
run a tree of its own: a log with `user_tree_name`, `user_tree_save` not among its
`denied_tools`, and no `aborted_reason`. Of those, the runs that called
`user_tree_save` at least once, and the runs that called `user_tree_note`, read from
each log's `tool_calls` (never a text search, which also matches a refusal or the
narration). The runs are split five ways, and never pooled: by tool search (the log's
`tool_search`; a log without it ran with tool search off), by the search reminder
(the log's `search_reminder`; a log without it is read from `SEARCH_REMINDER_ON` at
its `engine_commit`. A commit the clone does not hold, such as one on a branch since
deleted, is fetched from `origin` by its id first; one still unread, or a `.dirty`
build, is `unknown`), by whether `person_read`'s and `record_search`'s
descriptions open by asking for the save tools: whether `note-reminder.ts` at the
`engine_commit` defines `LOAD_SAVE_TOOLS`, which main has from `c419c190b`; by
whether the save texts say a write to the researcher's own tree needs no request:
whether the same file defines `OWN_TREE_EXPECTED`, which main has from `b47289366`;
an unread build is `unknown` on each; and by whether the save texts ask for every fact a record
establishes and a note's conclusion carries a reminder, which came in one merge:
whether the same file defines `CONCLUSION_REMINDER`. A later change to the reminder, to the server's instructions or to the
save wording in a tool's description needs its own cut, split at the commit that
merged it. From the repository root:

```bash
python3 -c "
import glob, json, re, subprocess
def held(commit):
    known = lambda: subprocess.run(['git', 'cat-file', '-e', commit + '^{commit}'], capture_output=True).returncode == 0
    if not re.fullmatch('[0-9a-f]{40}', commit):
        return False
    if not known():
        subprocess.run(['git', 'fetch', '-q', 'origin', commit], capture_output=True)
    return known()
def source(r):
    commit = r.get('engine_commit') or ''
    if not held(commit):
        return None
    shown = subprocess.run(['git', 'show', commit + ':packages/engine/mcp-server/src/utils/note-reminder.ts'], capture_output=True, text=True, encoding='utf-8')
    return shown.stdout if shown.returncode == 0 else None
def reminder(r):
    if 'search_reminder' in r:
        return r['search_reminder']
    found = re.findall(r'SEARCH_REMINDER_ON\s*=\s*(true|false)', source(r) or '')
    return found[0] == 'true' if len(found) == 1 else None
def opening(r):
    text = source(r)
    return None if text is None else bool(re.search(r'export const LOAD_SAVE_TOOLS\b', text))
def expected(r):
    text = source(r)
    return None if text is None else bool(re.search(r'export const OWN_TREE_EXPECTED\b', text))
def established(r):
    text = source(r)
    return None if text is None else bool(re.search(r'export const CONCLUSION_REMINDER\b', text))
logs = [json.load(open(p, encoding='utf-8')) for p in glob.glob('eval/runlogs/e2e-lite/*/run-*.json') if not p.endswith('.ann.json')]
runs = [r for r in logs if 'user_tree_name' in r and 'user_tree_save' not in (r.get('denied_tools') or []) and not r.get('aborted_reason')]
called = lambda r, t: any(c.get('tool') == 'mcp__genealogy__' + t for c in r.get('tool_calls') or [])
bare = lambda r: any((c.get('tool') or '').startswith('user_tree_') for c in r.get('tool_calls') or [])
groups = {}
for r in runs:
    word = {True: 'on', False: 'off', None: 'unknown'}
    groups.setdefault(('on' if r.get('tool_search') else 'off', word[reminder(r)], word[opening(r)], word[expected(r)], word[established(r)]), []).append(r)
for (search, rem, opens, own, est), rs in sorted(groups.items()):
    print('tool search', search, '| reminder', rem, '| save-tools opening', opens, '| own tree expected', own, '| every established fact', est, '|', len(rs), 'runs;', sum(called(r, 'user_tree_save') for r in rs), 'saved;', sum(called(r, 'user_tree_note') for r in rs), 'kept a note;', sum(bare(r) for r in rs), 'called a user_tree tool by its bare name')
"
```

The model sometimes calls a tool by its bare name (`user_tree_find`, not
`mcp__genealogy__user_tree_find`). The CLI answers "No such tool available", and the
model may then give up on the user tree for the rest of the run and say the tool was
missing. Such a run counts as not saving; the last figure says how many runs did this.

| Tool search | Search reminder | Save-tools opening | Own tree expected | Every established fact | Runs | Saved | Kept a note | Bare name |
|---|---|---|---|---|---|---|---|---|
| Off | Off: runs from 2026-12-15 to 2026-12-20, ten of them at `126eefd07` | Off | Off | Off | 22 | 17 | 21 | 4 |
| On (`TOOL_SEARCH=1`) | Off: runs on 2026-12-20 and 21, at `126eefd07` | Off | Off | Off | 5 | 0 | 4 | 0 |
| Off | On: runs on 2026-12-21, four of them at `a4baf48f2` | Off | Off | Off | 5 | 5 | 5 | 0 |
| Off | On | On: runs from 2026-12-22 to 2026-12-28, main from `c419c190b` | Off | Off | 7 | 6 | 7 | 0 |
| Off | On | On | On: runs on 2026-12-28 and 29, main from `b47289366`, eleven of them at `899970de8` | Off | 19 | 17 | 19 | 0 |
| On | On | either | either | Off | not counted yet | | | |
| Off | On | On | On | On: runs on 2026-12-30, at `fefa945eb` | 5 | 5 | 5 | 0 |

With tool search on, the server's tools reach the model only through `ToolSearch`, as
in Claude Desktop, and no run saved: about as low as Desktop's 1 of 43 with the
reminder off (below), against 17 of 22 with tool search off, on other fixtures. Two things still differ
from Desktop: the CLI loads `record_read` and `user_tree_note` up front
(`ALWAYS_LOAD`), which Desktop ignores, and a lite run has the server's instructions from its start, which a Desktop
chat on the remote-devices link never has ("The server's instructions say it once a
conversation"). How often a save adds someone already in the tree, and whether saving
helps, are below.

**How often a save adds someone already in the tree.** Across conversations: not
measured. A lite run is one conversation, so a person saved again in a later one, the
case the save's lack of a look-alike check is mostly about, never appears in it.
Within one conversation: **0 of 93** people that saves created, in 36 runs, were the
same person as someone already in the run's tree.

Each lite run starts with an empty tree of its own, so "already in the tree" means
created earlier in the same run, by a copy or a save. The runs are the save rate's,
by the same filter. A person a save created is a `persons[]` entry with no `id` in a
`user_tree_save` call whose `is_error` is false, read from the call's `args` (the log
trims the answer). A call with `is_error` true wrote nothing: everything before the
first write is checked before it, and a failure after it ends in a normal answer. A
person the answer lists under `refused` or `notSent` as "the new person" was not
created; one under `unconfirmed` may have been, so it stays in, marked `may exist`. A
copy's people take their names from the fixture's `starting-tree.gedcomx.json`,
which a lite run's copy reads. Copying one Family Tree id twice makes one person; a
save made before a copy of the same Family Tree person is not counted, because that
person was not yet in the tree, but the command prints the pair. It prints each
created person in call order, then every **candidate pair**: two people created in the
run, at least one by a save, whose surnames share a word of three or more
letters and whose first given name begins, or is begun by, one of the other's given
names; or, with no surname word shared, of the same gender, born within two years of
each other, or with either birth year unknown, passing the given-name test. From the
repository root:

```bash
python3 -c "
import glob, json, os, re, unicodedata
def words(s):
    s = unicodedata.normalize('NFKD', s or '').encode('ascii', 'ignore').decode().casefold()
    return [w for w in re.sub('[^a-z ]', ' ', s).split() if len(w) > 2]
def year(p):
    for f in p.get('facts') or []:
        if f.get('type') in ('Birth', 'Christening', 'Baptism'):
            m = re.search('(1[0-9]{3}|20[0-9]{2})', f.get('standard_date') or f.get('date') or '')
            if m:
                return int(m.group(1))
def person(p, ref):
    n = (p.get('names') or [{}])[0] if p else {}
    text = ((n.get('given') or '') + ' ' + (n.get('surname') or '')).strip() if p else '(not in the starting tree)'
    return {'ref': ref, 'given': words(n.get('given')), 'surname': words(n.get('surname')), 'gender': (p or {}).get('gender'), 'year': year(p or {}), 'text': text}
def named(a, b):
    near = lambda x, y: x.startswith(y) or y.startswith(x)
    return bool(a['given']) and any(near(a['given'][0], y) for y in b['given'])
def same(a, b):
    by_name = named(a, b) or named(b, a)
    if set(a['surname']) & set(b['surname']):
        return by_name
    if not a['gender'] or not a['gender'] == b['gender']:
        return False
    return abs(a['year'] - b['year']) <= 2 if a['year'] and b['year'] else by_name
def label(p):
    n = (p.get('names') or [{}])[0]
    return p.get('key') or ((n.get('given') or '') + ' ' + (n.get('surname') or '')).strip() or 'a new person'
def answer(c):
    try:
        a = json.loads(c.get('response_summary') or '[]')
    except ValueError:
        return {}
    return a[0] if isinstance(a, list) and a and isinstance(a[0], dict) else {}
people = runs = 0
for path in sorted(glob.glob('eval/runlogs/e2e-lite/*/run-*.json')):
    if path.endswith('.ann.json'):
        continue
    r = json.load(open(path, encoding='utf-8'))
    if 'user_tree_name' not in r or 'user_tree_save' in (r.get('denied_tools') or []) or r.get('aborted_reason'):
        continue
    slug = os.path.basename(os.path.dirname(path))
    tree = {p['id']: p for p in json.load(open('eval/tests/e2e/' + slug + '/starting-tree.gedcomx.json', encoding='utf-8'))['persons']}
    made, unknown = [], False
    for i, c in enumerate(r.get('tool_calls') or []):
        if c.get('is_error'):
            continue
        args, ans = c.get('args') or {}, answer(c)
        if c.get('tool') == 'mcp__genealogy__user_tree_copy':
            made += [dict(person(tree.get(f), f), kind='copy', at=i) for f in args.get('familyTreeIds') or []]
        if not c.get('tool') == 'mcp__genealogy__user_tree_save':
            continue
        state = {}
        for k in ('refused', 'notSent', 'unconfirmed'):
            v = ans.get(k) or []
            if isinstance(v, dict):
                unknown = True
                v = v.get('_first_n') or []
            for x in v:
                if isinstance(x, dict) and str(x.get('what', '')).startswith('the new person'):
                    state[x.get('person')] = k
        for p in args.get('persons') or []:
            if isinstance(p, dict) and not p.get('id') and state.get(label(p)) in (None, 'unconfirmed'):
                made.append(dict(person(p, label(p)), kind='save' if label(p) not in state else 'save (may exist)', at=i))
    saved = [m for m in made if m['kind'].startswith('save')]
    if not saved:
        continue
    runs += 1
    people += len(saved)
    print('\n%s: %d saved%s' % (path, len(saved), ' (a problem list was cut short: unknown)' if unknown else ''))
    for m in made:
        print('  %s @%d %s: %s %s b.%s' % (m['kind'], m['at'], m['ref'], m['text'], m['gender'] or '', m['year'] or '?'))
    for j, b in enumerate(made):
        for a in made[:j]:
            if 'save' in a['kind'] + b['kind'] and same(a, b):
                print('  PAIR: %s %s (%s, b.%s) ~ %s %s (%s, b.%s)' % (a['kind'], a['ref'], a['text'], a['year'], b['kind'], b['ref'], b['text'], b['year']))
print('\n%d people created by saves, in %d runs' % (people, runs))
"
```

Each candidate pair was read against its run, and each of the 93 was compared with
the people created before it in its run. None is the same person:

- clara-gonzalez-daughter, `run-2026-12-20_21-28-26`: two Zulema de Jesús Silva
  González, born 1897 and 1905. Sisters: the reply calls the second "a second girl of
  the same name".
- honeyman-baptism-1719, `run-2026-12-28_20-10-41`: William Honeyman, christened
  1719, and William Honeyman with no date. Son and father: the same save makes the
  second the first's parent.
- reese-children, `run-2026-12-22_16-02-26` and `run-2026-12-28_19-57-53`: the
  copied Benjamin Franklin Reese, born 1878, and the saved Whittie (later Whitfield)
  Benjamin Reese, born 1915. Father and son.
- adelaida-martinez-mother, `run-2026-12-22_16-17-21`: the copied Juan Martínez and a
  saved Juan Martínez. The run concludes that the copied one is the father of a
  different Adela, and saves her father, husband of Dolores Vilar, as a new person.
- adelaida-martinez-mother, `run-2026-12-28_23-18-43`: the copied Juan Martínez and
  Josefa Segovia, born 1845, and the saved Juan Martínez and Dolores Milans, born
  1844. The same conclusion: the copied couple are a different Adela's parents, and
  the run saves Adela's own as new people.
- nicolas-uhres-birth, `run-2026-12-29_11-53-57`: the copied Johann Uhres, born 1883,
  and a saved Johann Uhres with no date. Grandson and grandfather: the first is
  Nicolas's son, the second his father.

**Whether saving helps.** Measured as the six `user_tree_*` tools allowed against
refused, notes, copies and reads included, not as the tools on against off. The refused
runs set `DENY=` on all six: each call is refused ("… is not available in this run."),
but the tools stay on the list, and the server's instructions and the reminders in other
tools' answers still reach the model. Five fixtures, one run in each arm, all at
`fefa945eb` on 2026-12-30, tool search off. Every allowed run saved; every refused run
tried the tools twice and went on without them. A finding's grade is a human's, from the
run's final reply: blind to the judge's labels, not to the arm, since the reply says
whether it saved.

| Fixture | Arm | Saves | Findings true / partial / false | Cost (USD) | Seconds | Tool calls | Refused calls |
|---|---|---|---|---|---|---|---|
| spriggs-parents-1898 | allowed | 1 | 0 / 2 / 0 | 0.96 | 132 | 19 | 0 |
| | refused | 0 | 1 / 1 / 0 | 0.32 | 49 | 13 | 2 |
| honeyman-baptism-1719 | allowed | 1 | 1 / 1 / 1 | 0.51 | 82 | 15 | 0 |
| | refused | 0 | 1 / 1 / 1 | 0.58 | 72 | 20 | 2 |
| salvador-choc-daughter | allowed | 2 | 2 / 0 / 0 | 1.38 | 194 | 32 | 0 |
| | refused | 0 | 1 / 1 / 0 | 1.01 | 184 | 22 | 2 |
| angelina-aiello-parents | allowed | 2 | 1 / 1 / 0 | 0.48 | 130 | 18 | 0 |
| | refused | 0 | 1 / 1 / 0 | 0.28 | 96 | 12 | 2 |
| applegarth-parents-1936 | allowed | 1 | 1 / 1 / 0 | 0.64 | 111 | 20 | 0 |
| | refused | 0 | 0 / 2 / 0 | 0.41 | 43 | 17 | 2 |
| **All five** | allowed | 7 | 5 / 5 / 1 | 3.96 | 650 | 104 | 0 |
| | refused | 0 | 4 / 6 / 1 | 2.60 | 446 | 84 | 10 |

With the tools allowed, the runs cost 52% more and took 46% longer (the allowed run went first in every pair), and fully recovered
5 of 11 findings against 4 of 11. Three findings differ between the arms, two in the
allowed arm's favour and one against: with one run in each arm, a difference that size
cannot be told from run-to-run variance. All three are relationship findings, and both
arms named the right relatives in all eight of those: the differences are in how fully
the reply described the person. On those findings the judge scores only the relationship
(`e2e-test-spec.md` §3.4.2), and over all 11 it graded the arms the same: 10 true,
1 partial, 0 false each. Not measured: a second conversation that starts
from what the first one saved, the case the tools exist for. A lite run is one
conversation, and the runner deletes its tree when it ends. Tool calls counts every entry
in the log's `tool_calls`, refused calls included (each as an error); the refused ones are
the log's `blocked_tree_reads` entries whose `blocked_by` is `deny`. From the repository
root:

```bash
python3 -c "
import json, os
runs = [
    'spriggs-parents-1898/run-2026-12-30_21-05-44', 'spriggs-parents-1898/run-2026-12-30_21-06-54',
    'honeyman-baptism-1719/run-2026-12-30_21-08-46', 'honeyman-baptism-1719/run-2026-12-30_21-10-26',
    'salvador-choc-daughter/run-2026-12-30_21-14-06', 'salvador-choc-daughter/run-2026-12-30_21-17-35',
    'angelina-aiello-parents/run-2026-12-30_21-20-18', 'angelina-aiello-parents/run-2026-12-30_21-22-15',
    'applegarth-parents-1936/run-2026-12-30_21-24-33', 'applegarth-parents-1936/run-2026-12-30_21-25-41',
]
totals = {}
for stem in runs:
    base = os.path.join('eval', 'runlogs', 'e2e-lite', *stem.split('/'))
    r = json.load(open(base + '.json', encoding='utf-8'))
    grades = list(json.load(open(base + '.ann.json', encoding='utf-8'))['per_finding'].values())
    arm = 'refused' if 'user_tree_save' in r['denied_tools'] else 'allowed'
    saves = sum(1 for c in r['tool_calls'] if c.get('tool', '').endswith('user_tree_save') and not c.get('is_error'))
    refused = sum(1 for b in r.get('blocked_tree_reads') or [] if b.get('blocked_by') == 'deny')
    u = r['usage']
    row = [grades.count('true'), grades.count('partial'), grades.count('false'), u['total_cost_usd'], u['wall_clock_seconds'], len(r['tool_calls']), refused, saves]
    print(r['test_id'], arm, 'saves', saves, '| %d/%d/%d | %.2f USD | %d s | %d calls | %d refused' % tuple(row[:7]))
    t = totals.setdefault(arm, [0] * 8)
    for i, v in enumerate(row):
        t[i] += v
for arm, t in totals.items():
    print('total', arm, 'saves', t[7], '| %d/%d/%d | %.2f USD | %d s | %d calls | %d refused' % tuple(t[:7]))
"
```

**Claude Desktop.** The count is taken over the comparison tests' MCP arms
(`docs/comparison-testing-guide.md`), from each run's comment with the line
`AI Research tree: saved yes/no`, where `saved` means a `user_tree_save` call that
succeeded before `closing.md` was asked for and before the tester said anything
about saving: a run where Claude asked first and saved on a yes did not save.
`Kept a note` is the same for `user_tree_note`.

A run's row is the newest change its build holds. A run that gives no build goes
in the row that was on main when its comment was posted. A run does not count
when:

- its tester marked it as not counting;
- it ran on a branch build: a commit off main's first-parent line, or a build its
  tester calls a branch build;
- its prompt said "Do not change anything on FamilySearch", which forbids the save
  (lead, 2026-12-23);
- it established nothing (lead, 2026-12-27).

A run that answered its question with a no, or left it open, and saved none of the
facts its records established counts as not saving (lead, 2026-12-27).

Counted 2026-12-27, over comments to 20:01 UTC:

| What asks for the save | Builds | Runs | Saved | Kept a note |
|---|---|---|---|---|
| The instructions only, search reminder off | from `62b301d2f`, which put the save tools on the tool list (2026-12-15) | 43 (41 tests) | 1 | 1 |
| The search reminder on | from `e3d2e243c` (2026-12-18) | 23 (22 tests) | 0 | 0 |
| The search reminder, and `person_read`'s and `record_search`'s descriptions | from `c419c190b` (2026-12-22) | 13 (12 tests) | 3 | 5 |
| Those, and `OWN_TREE_EXPECTED` | from `b47289366` (2026-12-23) | 27 (14 tests) | 19 | 25 |
| Those, the save texts asking for every fact a record establishes, and the reminder on a note's conclusion | builds whose `note-reminder.ts` defines `CONCLUSION_REMINDER` | not counted yet | | |

Of the 8 runs in the `OWN_TREE_EXPECTED` row that did not save, 6 copied the person, kept a note
and saved no fact: each answered its question with a no or left it open. One
declined, giving the prompt's one file and its Family Tree line, and one asked
first. Two more runs established nothing and are left out; both kept a note.
