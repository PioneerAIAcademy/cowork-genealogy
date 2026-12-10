# User Tree Tools — Spec

## Overview

Five tools let the model keep what its research has found in a tree of the
researcher's own, and read it back later in the same conversation or in another
one: `user_tree_find`, `user_tree_read`, `user_tree_copy`, `user_tree_save` and
`user_tree_merge`.

The tree is a FamilySearch **user tree** named `AI Research` in the researcher's
own FamilySearch account. Each researcher has one, every conversation uses it,
and these tools read and write no other tree. It is not FamilySearch's Family
Tree, and no tool here writes to a Family Tree person.

The model reads and writes one representation, the simplified GedcomX that
`person_read` already returns (`simplified-gedcomx-spec.md`). The tools map it to
and from FamilySearch's own shapes. Nothing FamilySearch-specific (the session's
current tree, source tags, custom fact types, the living flag) appears in what
the model sends or receives.

`user_tree_find` and `user_tree_read` are built; the three writers are not. Each mapping rule below says what it rests on: **measured**
(production, 2026-12-08; the probes and their results are
`packages/engine/mcp-server/dev/probe-user-tree*.ts`), **documented**
(FamilySearch's developer documentation), **beta** (measured on beta by another
project's uploader), or **not measured**. A rule that is not measured is measured,
and its result written into the probe's header, before the part of a tool that
depends on it is built.

## What the tree holds

- **A person, relationship or fact is saved when the model would state it to the
  researcher as its conclusion.** The tools check form (a person has a name, an id
  that is named is in this tree) and never whether the evidence is enough.
- **Everything else is a note on one person:** a candidate still being weighed,
  someone ruled out and why, a search that found nothing, records that disagree,
  what to try next. A note has a title and a text, belongs to exactly one person,
  and is kept current: a note that is no longer true is changed or removed.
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
   `AI Research` tree is refused with nothing sent. This covers `persons[].id`, a
   relationship's endpoints, every removal, and `user_tree_merge`'s `keep` and
   `duplicate`. A fact, name, note or source reference is reached only through a
   person that passed, and its id must be on that same read: an id that is not is
   refused with nothing sent. A relationship named by its own id (a change, or
   `removeRelationshipIds`) is read first, and both its people must pass.
2. **Every create of a person names the `AI Research` tree in its body**
   (`personInfo: [{ "treeId": <the tree's id> }]`), which puts the person in that
   tree whatever tree the session has selected (measured with Family Tree
   selected). A create naming a tree that is deleted or does not exist is refused
   and creates nobody (measured: 403 and 400). No create depends on the
   session's current tree, and no save reads, sets or restores it. A copy
   selects the `AI Research` tree only for the bulk read that finds who is
   already copied. The field is not in FamilySearch's public documentation. No
   read checks which tree a new person landed in, and no tool deletes a person
   it has just created. A person the tool creates is added to the tree cache
   when one is held.
3. **A Family Tree id is accepted only where a tool reads:** `user_tree_copy`'s
   `familyTreeIds`, `user_tree_find`'s `familyTreeId`, `user_tree_read`'s
   `personIds`, and a person's `family_tree_id`.
4. **Lite e2e runs never reach these tools.** The runner hands the model every
   manifest tool with a copy of the operator's sign-in, so its hook denies all
   five by name (`e2e-test-spec.md` §17.3). A comparison run
   (`docs/comparison-testing-guide.md`) is Claude Desktop on the tester's own
   `.mcpb` with no hook, and nothing keeps it off these tools yet.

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

## The representation

The shapes are `person_read`'s, with the additions marked **new**. Fields inside
a person, name, fact, relationship, source or note are snake_case; tool
parameters are camelCase.

| Object | Fields |
|---|---|
| person | `id`, `gender`, `living`, `names`, `facts`, `sources`, **new** `family_tree_id`, **new** `notes` |
| name | `id`, `given`, `surname`, `prefix`, `suffix`, `type`, `preferred`, `sources` |
| fact | `id`, `type`, `date`, `place`, `standard_date`, `standard_place`, `value`, `preferred`, `sources` |
| Couple relationship | `id`, `type`, `person1`, `person2`, `facts`, `sources` |
| ParentChild relationship | `id`, `type`, `parent`, `child`, `subtype`, `sources` |
| source | `id`, `title`, `citation`, `url` |
| note (**new**) | `id`, `title`, `text`. A read gives `characters`, the length of the text, in place of `text` when the person's notes are too long to return ("Finding and reading") |

- **Ids are FamilySearch's own,** and a read returns every one of them: a save
  names a fact, name or note by its id. A ParentChild id is the child-and-parents
  record's id with `.1` or `.2` for the parent's slot.
- **`sources` on a fact or name is `[{ "ref": <source id> }]`:** the sources that
  support that fact or name. `sources` on a person or relationship lists the
  sources attached to it and tied to no one fact.
- **`living` is read-only.** The model records a death it knows of with no date as
  a `Death` fact with no date.
- **`preferred: true` marks the main one.** A person has one preferred name, and
  one main `Birth`, `Christening`, `Death` and `Burial`: the one FamilySearch
  holds as that event. Where a person has more than one name, or more than one
  fact of one of those four types, a read marks the main one `preferred: true`
  and lists it first. Where there is only one, a read carries no flag. When a
  save sends several for a person who has none, and marks none, the first sent
  is the main one.
- **`place` is written as the record gives it.** The tool keeps that text and
  adds `standard_place`; a read returns `place` only when it differs.
- **`date` is written as the record gives it** (`Mar qtr 1851`, `abt 12 Mar
  1899, probably`). The tool keeps that text, and a read returns it with
  `standard_date`, the date standardizer's reading of it, when it has one.
- **`type` is a GedcomX fact type name** (`Birth`, `Residence`) or any other
  label (`Will`). The model never writes a `data:,` type.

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
> person. Read the notes before searching: they hold candidates still being
> weighed, people ruled out and why, searches that found nothing, and what to try
> next. A fact with no source has not been checked against a record. Returns
> simplified GEDCOMX (persons, relationships, sources) as person_read does, with
> the id of every fact, name and note; relatives carry names and vital facts
> only. A person's `id` works only with the user_tree tools: give their
> `family_tree_id` to any other tool. `notRead` lists people left out because
> the answer was full: read them in another call. When a person's notes are too
> long to return, each note has `characters` in place of `text`, and `warning`
> says what to tell the researcher: read a note in full with `noteIds`. Writes
> nothing.

| Parameter | Type | Notes |
|---|---|---|
| `personIds` | string[] | Required, 1 to 5. Ids from this tree, or Family Tree ids of people copied into it. |
| `noteIds` | string[] | 1 to 3 ids of notes on the one person in `personIds`. Those notes are returned in full, and that person's other notes without `text`. |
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

### `user_tree_save`

> Add to or change the researcher's own tree. Save as you go, without asking: a
> conversation can end at any point, and what is not saved is lost. Save a person,
> relationship or fact when you would state it as your conclusion. Anything else
> goes in a note on the person it is about: a candidate still being weighed,
> someone ruled out and why, a search that found nothing, records that disagree,
> what to try next. Keep notes current: change or remove one that is no longer
> true. The tree is public on FamilySearch, with living people hidden from
> everyone but the researcher, so a note on a deceased person must not carry
> details of a living one. An entry with an `id` changes that entry, and only the
> fields sent; one without is new. A person has one preferred name and one main
> birth, christening, death and burial, marked `preferred: true` when there are
> several: send `preferred: true` on another to make it the main one. Give a new person or source a `key` so other
> entries in the same call can name it. Returns the ids assigned, what was saved,
> anything FamilySearch refused and why, and `treeCreated` with what to tell the
> researcher when this call made the tree. A save is not all-or-nothing: what was saved stays saved.

| Parameter | Type | Notes |
|---|---|---|
| `persons` | object[] | At most 5. Each: `id` or `key`; `gender`; `names` [{`id`?, `given`, `surname`, `type`?, `preferred`?, `sources`?}]; `facts` [{`id`?, `type`, `date`?, `place`?, `value`?, `preferred`?, `sources`?}]; `notes` [{`id`?, `title`, `text`}]; `family_tree_id`?; `sources`?; `remove`?. A new person needs `gender` and one name. `preferred: true` is read on a name and on a `Birth`, `Christening`, `Death` or `Burial`, and makes it the main one of its kind; with none marked and none there yet, the first sent is. A `date` and a `place` are written as the record gives them. A `value` on a birth, christening, death or burial is at most 2,000 characters. A note's `text` is at most 10,000 characters. |
| `persons[].remove` | string[] | Ids of this person's facts, alternate names and notes to remove, and of sources to take off this person. |
| `relationships` | object[] | `{type: "ParentChild", parent, child, subtype?, sources?}` or `{type: "Couple", person1, person2, facts?, sources?}`, or `{id, ...}` to change one. An endpoint is a person id or a `key` from this call. |
| `sources` | object[] | `{key, title, citation?, url?}`: a source that is not a FamilySearch record. A FamilySearch record or image is cited by its ARK in a `ref`, with no entry here. |
| `removePersonIds` | string[] | People to remove from the tree. |
| `removeRelationshipIds` | string[] | Relationships to remove. |

A `ref` in any `sources` list is a source id from this tree, a `key` from this
call's `sources`, or a FamilySearch record or image ARK.

### `user_tree_merge`

> Two people in the researcher's own tree are the same person: fold `duplicate`
> into `keep`. What `duplicate` holds and `keep` lacks is copied to `keep`; where
> they disagree, `keep`'s value stays. It cannot be undone. Returns the surviving
> id.

| Parameter | Type | Notes |
|---|---|---|
| `keep` | string | The person that survives. |
| `duplicate` | string | The person folded into it. |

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
  `groupIds`, then read the group until it names the tree. Find-or-create runs one
  caller at a time per user, under the lock a save holds for the whole call
  ("Sources and which fact each supports").
- **Un-hiding it** (measured):
  after the first person exists, read the tree and `POST` its whole object back
  with `hidden: false`, `private: false` and `startingPersonId`. A `POST` to a
  tree replaces it, so no field is left out. It cannot be hidden again (beta).
- **The session's current tree** (measured). The bulk read `?pids=`, and the
  create of a person whose body names no tree, follow the FamilySearch session's
  current tree. It is one setting per FamilySearch session, read and set by
  `GET` and `POST /platform/trees/current`; the website's own session service
  (`src/utils/session-tree.ts`) reports the same selection, naming Family Tree
  `PRIVATE` where the platform says `GLOBAL`. The tools' sign-in and a browser
  the researcher signed in to are two sessions: a tree chosen in the website's
  tree picker did not change the tools' selection, and a tree the tools selected
  did not change the website's (measured both ways, 2026-12-10). A bulk read
  selects the `AI Research` tree, reads the selection back and sends nothing
  unless it matches, runs, and selects the earlier tree again, holding
  `session-tree.ts`'s per-user lock throughout. Every tool that answers from the
  current tree takes that lock: `source_attachments` does on every call, and
  `person_ancestors` and `tree_gaps` make their reads with Family Tree selected
  ("Other tools and a saved person"). A save
  and a merge never touch the selection, and a copy touches it only for that
  read: each create names its tree (rule 2 of "Only the `AI Research` tree is
  written"), and every other write goes by id.

### People

| The model sends | FamilySearch gets | Rests on |
|---|---|---|
| a new person | `POST /platform/tree/persons` with `personInfo: [{treeId}]` naming the `AI Research` tree, `gender`, `names` (each name form with `parts`), `facts` and `living`. The id is `X-Entity-Id`. | measured |
| a changed name or fact | `POST /platform/tree/persons/{pid}` with the name or fact and its `id`. The id is kept. | measured |
| a new fact on a saved person | the same call with no `id` | measured |
| a second `Birth`, `Christening`, `Death` or `Burial` | a custom fact (`Birth (alternate)`): FamilySearch holds one of each and a second replaces the first. A read returns it with `type` `Birth`, after the main one | measured for Birth and Death |
| a `Residence` with a date and neither place nor value | not sent: FamilySearch refuses it, and in a create refuses the whole person with it. The rest of the person is saved, and the answer lists the fact as not saved, with the reason | measured |
| a fact `type` | itself when it is one of `Birth`, `Christening`, `Death`, `Burial`, `Cremation`, `Residence`, `Occupation`, `Immigration`, `Naturalization`, `MilitaryService`, `Religion`, `Nationality`, `Ethnicity`, `Caste`, `Clan`, `PhysicalDescription`, `BarMitzvah`, `Stillbirth`; any other type is a custom fact, `data:,<label>` with the label percent-encoded | measured: those 18 were stored, and `Adoption`, `Baptism`, `Census`, `Citizenship`, `Confirmation`, `Education`, `Emigration`, `LandTransaction`, `NumberOfChildren`, `NumberOfMarriages`, `Ordination`, `Probate`, `Property`, `Retirement` and `Will` were refused |
| a custom fact read back | `type` is the label, decoded | measured |
| `value` | the fact's own `value`, except on a main `Birth`, `Christening`, `Death` or `Burial`, where it is the fact's reason, `attribution: {changeMessage: <the value>}` ("A `value` on a main vital") | measured |
| `place` | `{original: <as written>, description: <places/description/<rep id> URL>}` when the place resolver names one standard place, else `{original}` alone. For a place written as one name the resolver is given the person's other places, from this save and already on the person, as `contextPlaces`, and no record country | measured |
| `date` | `{original: <the text as written>}`. FamilySearch keeps it as sent and adds its own formal and normalized date when it reads the text: `Mar qtr 1851` as March 1851, `abt 12 Mar 1899, probably` as about 12 March 1899, and nothing for `the winter after the fire` | measured |
| `family_tree_id` | a `tree-person-references` entry, `{treePerson: {resourceId}}`, on an update of the person after the create: sent in the create it is dropped without a word | measured |
| a fact or alternate name in `remove` | `DELETE /platform/tree/persons/{pid}/conclusions/{id}`, then the tags naming it are taken off the person's sources | measured for facts |
| a note in `remove` | `DELETE /platform/tree/persons/{pid}/notes/{id}` | measured |
| a source in `remove` | `DELETE /platform/tree/persons/{pid}/source-references/{reference id}` | measured |
| `removePersonIds` | `DELETE /platform/tree/persons/{pid}` | measured |

**What a write answers with** (measured). A create of a person answers with the
person's id (`X-Entity-Id`) and no body, so the tool reads the new person once,
for the ids of the names and facts it sent. An update of a person answers with
each name and fact it wrote and that one's id, and an attach with the source
reference's id. A note, a relationship and a source description each answer with
their own id. So nothing is read after a change to a person already in the tree:
the answer for that person is built from the read made before the write (rule 1
of "Only the `AI Research` tree is written") and what each write answered.

**A `value` on a main vital.** FamilySearch drops a `value` sent on a main
`Birth`, `Christening`, `Death` or `Burial`, with no error, and keeps each
fact's reason (`attribution.changeMessage`) apart from every other fact's (both
measured). So the tool keeps the `value` of a main one in its reason, and a
read returns that reason as the fact's `value`. Every other fact, an alternate
included, keeps its `value` as FamilySearch's own.
- An update of a fact that sends no reason erases it (measured for a person's
  facts; not measured for a name or for a couple's fact). So every update of a
  fact or a name, a couple's fact included, sends back the reason its read
  carried. A main one's is its `value`; any other's is one the researcher wrote
  on the website.
- In a swap the two change places in the one update: the former main one's
  reason goes out as its `value`, and the new main one's `value` as its reason
  (measured). An alternate with no `value` keeps its own reason as it becomes
  the main one; an alternate with both loses its reason to its `value`.
- A reason holds 2,000 characters, and a `value` FamilySearch keeps itself may
  be longer (both measured). So a `value` on any of the four types, main or
  alternate, is at most 2,000 characters: a longer one is refused with nothing
  sent, and so is a swap or a promotion that would make the main one of an
  alternate whose `value` is longer (one written on the website).
- A reason a researcher wrote on the website for a main one reads as its
  `value`.

**The main one of a kind.** FamilySearch holds one `Birth`, `Christening`,
`Death` and `Burial` for a person, and every other one of the kind is a custom
fact (`Birth (alternate)`). A read gives the main one and its alternates the one
`type`, lists the main one first and marks it `preferred: true`; a custom fact a
researcher named `Birth (alternate)` on the website reads the same way.
- **A save that removes the main one and adds another of its type replaces
  it.** Removals in a save are counted before its new facts are placed, so the
  new one takes the main place: it is sent in the old one's place and
  FamilySearch keeps the old id (measured). No delete is sent for that id, and
  the answer gives that id as the new fact's. No alternate is promoted.
- **`preferred: true` on an alternate** makes it the main one. The tool sends
  one update that carries both facts whole, each under its own id with the
  other's type: the main one as the alternate type first, the alternate as the
  real type second. Each fact keeps its id, its date and its place, and through
  a swap of two deaths the person stays deceased (measured for `Birth` and
  `Death`). Whole, because an update of a fact replaces it: one sent with its id
  and new type alone lost its date and place (measured). The two changes are
  never sent apart: an alternate changed to the real type while the main one
  still holds it is written over the main one, under the main one's id
  (measured). Where the person has no main one of the kind, the alternate goes
  alone and whole under the real type, and keeps its id (measured).
- **A swap FamilySearch refuses may be half done.** An update is not all or
  nothing: one refused for its second fact had already changed its first, which
  left two alternates and no main death, and the person read as living
  (measured). The tool sends nothing more. The answer reports the swap as
  refused, with FamilySearch's reason, and says the person may now have no main
  one of that kind: read them before trying again.
- **When the main one is removed, nothing replaces it and an alternate
  remains,** the first alternate becomes the main one: the tool swaps the two as
  above and then deletes the former main one, so a person with a second death is
  never left without one. Only then: an alternate on a person with no main one
  of its kind (one added on the website) is left as it is unless the call names
  it.
- **`preferred: true` on a name.** The preferred name is one fixed place:
  FamilySearch writes a name sent with `preferred: true` into the preferred
  name, which keeps its id, whatever id the name was sent with, and an update
  that sends both names with the flag moved is refused (both measured). So the
  tool first adds the former preferred name as an alternate, then sends the
  chosen name with `preferred: true`, and last deletes the old alternate. When
  the former name cannot be kept, nothing else is sent for that move, so no name
  is lost. The answer gives the preferred name's id as the chosen name's, and
  the new id of the former one. A call that moves the preferred name and also
  changes it, or sends two names with `preferred: true` for one person, is
  refused with nothing sent.
- **Tags follow the fact.** The main vital and the preferred name are tagged
  only by type (`http://gedcomx.org/Birth`, `http://gedcomx.org/Name`): a new
  tag by id is refused for them, a tag by id already on an alternate stays on it
  when it becomes the main one, and a type tag names whichever one is the main
  one (all measured). So after the main one changes, the tool rewrites each
  source reference that carries either kind of tag, once: a type tag becomes a
  `conclusionId` tag naming the former main one, or is dropped when that one was
  removed, and a `conclusionId` tag naming the new main one becomes a type tag.
  A reference whose rewrite fails is reported with the source and the fact its
  tag now names.

**Living.** FamilySearch keeps the `living` a person is created with, through
every later change to their facts but one: adding a `Death` fact makes them
deceased and removing it makes them living, and an update that sends `living`
changes nothing (all measured). A person created with `living: true`, or with no
`living` at all, is living, and a living person takes changed and custom facts, a
note, a tagged source, a living or deceased spouse, a deceased parent and a living
child (measured). It hides a living person from everyone but the owner.

A person copied from Family Tree is created with Family Tree's own `living`, and
the tool never works it out again: the rule below skips every person who has a
`family_tree_id`. Only a `Death` fact changes them, as it does anyone.

For everyone else the tool decides, and it only ever moves a person from living
to deceased. It decides for each person a save creates, each person whose facts
a save changes, and both people of each relationship a save adds.

A person is deceased when any of these holds:
- they have a `Death` or `Burial` fact;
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
- When FamilySearch refuses a relationship because a person reads as living
  (beta), the answer names the person and says a death fact or a date would clear
  it.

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
    fact. The fact's `id` is the note's id.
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
  - A change of `type` between the two kinds is a removal and an add, and the
    answer gives the new id.
- **A couple create that carries a refused fact answers 400 and still makes the
  couple**, with no facts (measured). So the tool sends a couple only the fact
  types it stores, and after any refused couple create it reads the two people's
  relationships before it sends another.
- **ParentChild** (measured): FamilySearch holds one record per child with
  `parent1` and `parent2`. A first parent creates the record
  (`childAndParentsRelationships`); a second parent of the same child who is the
  first parent's spouse in this tree, or the only other parent, is added to it by
  `POST /platform/tree/child-and-parents-relationships/{id}` with `parent2`. Any
  further parent starts a second record. A read returns one ParentChild per parent.
- **Removing a ParentChild** (measured): one parent of two is removed by `DELETE
  /platform/tree/child-and-parents-relationships/{id}/parent1` or `/parent2`. The
  only parent cannot be removed that way (400), so the record is deleted.
- A relationship is never created twice: the tool reads the person's relationships
  first, because FamilySearch stores a duplicate couple without complaint (beta).

### Sources and which fact each supports

- **A source is a FamilySearch source description** (measured): `POST
  /platform/sources/descriptions` with `titles`, `citations`, `about`. For a
  FamilySearch record or image ARK the tool fills the title and citation from the
  record and sets `about` to its URL, and one description serves every `ref` to
  that ARK in the same save. A record already attached to the person the `ref`
  is on is not attached again: the read of that person before the write is made
  with `?sourceDescriptions=true`, which adds each attached description and its
  `about` (measured), and the tool uses the one whose `about` is the record's
  URL. Nothing else looks through the tree for an earlier description: a source
  already in the tree is named by its id.
- **Attaching** (measured): a `POST` to the person with `sources:
  [{description}]`, or to `.../couple-relationships/{id}/source-references`, or
  `.../child-and-parents-relationships/{id}/source-references` (that last one
  with the FamilySearch media type).
- **`sources` on a fact or name is a tag on that attachment** (measured):

| What is supported | Tag |
|---|---|
| the preferred name, sex, birth, christening, death, burial | `{resource: "http://gedcomx.org/<Name\|Gender\|Birth\|Christening\|Death\|Burial>"}` |
| any other fact, an alternate name, a couple's marriage fact | `{conclusionId: <the fact's or name's id>}` |

- **A reference's tags are replaced as a whole** (measured), and a save sends only
  the fields that change. So the tool reads the person's source references, changes
  only the tags of the facts and names this save names, and writes each changed
  reference back. Tags it did not write, the researcher's own among them, are kept.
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
  `sources`. A save keeps the tags it ignores on a read.

### Notes

- A note (measured) is `POST /platform/tree/persons/{pid}/notes` with `subject`
  (the title) and `text`; a change is a `POST` to `.../notes/{id}`.
- A person read carries no notes: `user_tree_read` reads `.../notes` for each
  person asked for.
- A save's answer gives each note it wrote by `id` and `title`, without its
  `text`, and reads no notes to build it.

### Finding and reading

- **`user_tree_find`** lists the tree's person ids (`GET
  /platform/trees/{id}/persons`, `Accept: application/json`), reads them with the
  bulk read under the current-tree rule above, and filters in memory. The bulk
  read returns each person's names, facts and `tree-person-references` (measured),
  which is what `familyTreeId` is matched on. It answers from the tree cache when
  one is held ("The tree cache"). With
  no argument it reads `GET /platform/trees/{id}/changes`, which lists changes
  oldest first in pages and takes a `timestamp` in milliseconds to start from
  (both measured; a `timestamp` in seconds is ignored, and one written as text
  is refused).
- **`user_tree_read`** is built on `readPerson`'s fetch and conversion
  (`src/tools/person-read.ts`), which read a user-tree person as it is (measured),
  and not on `person_read`'s answer to the model, which drops fact and name ids.
  It reads no memories, keeps every id, takes the tags from the person's source
  references and the `family_tree_id` from `tree-person-references`, and adds the
  notes. It reads each person by id: the bulk read returns source references
  without their tags (measured). The tree that read names says whether an id is
  a saved person's (rule 1 of "Only the `AI Research` tree is written"), so the
  tool lists no tree to check one. An id whose read names no tree is a Family
  Tree id, and its saved copy is found the way `user_tree_find` matches
  `familyTreeId`.
- **`user_tree_read`'s answer is held to `TOOL_RESULT_CHAR_BUDGET`** (40,000
  characters, `src/constants.ts`). People are returned whole, in the order asked
  for, while they fit, and `notRead` lists the ids of the rest. The first person
  is returned whatever their size.
- **A person who alone would pass that limit is returned with their notes by
  title:** each note carries `id`, `title` and `characters`, the length of its
  text, and no `text`. This holds wherever the person stands in the order, and
  the limit is then applied to them in that form. The answer carries `warning`,
  one sentence for each such person: their name and id, the total length of
  their notes, that the notes are listed by title and one is read in full with
  `noteIds`, and to tell the researcher and offer to shorten them. The model
  shortens a note by reading it in full and saving it again under its id.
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
`probe-user-tree-save.ts tools` and `ancestry`), and what the tool does:

| Tool | FamilySearch's answer for a user-tree person's id | The tool |
|---|---|---|
| `person_ancestors`, `tree_gaps` | the people, their names and lifespans, and no facts while Family Tree is the session's current tree. `tree_gaps` would report a birth and a death as missing for each | refuses the id |
| `person_read`, `person_warnings` | in full, whichever tree the session has selected | unchanged |
| `person_quality` | refused (`FORBIDDEN`) under either selection | unchanged |
| `person_record_matches`, `person_person_matches` | no matches under either selection | unchanged |

- **`person_ancestors` and `tree_gaps` refuse a user-tree person's id.** Each
  reads the person by id, as rule 1 of "Only the `AI Research` tree is written"
  does, and when that read names a tree it sends nothing more and answers that
  the id is a person in the researcher's own tree, that this tool reads Family
  Tree, and to read the person with `user_tree_read` and pass their
  `family_tree_id` here when they have one. A read that names no tree is a
  Family Tree person. A call answered from `treeFixture` makes no such read.
- **Both make their ancestry and descendancy reads with Family Tree selected**,
  inside `withSessionTree(principal, "PRIVATE", …)`
  (`src/utils/session-tree.ts`), which holds the per-user lock, reads the
  selection, and only when another tree is selected switches to Family Tree and
  afterwards puts that tree back. `PRIVATE` is Family Tree to the session
  service the helper uses (a `POST` of `{treeId: "PRIVATE"}`, measured), as
  `{trees: [{id: "GLOBAL"}]}` is to `POST /platform/trees/current`. Under the
  lock, neither a bulk read nor one of these reads runs while the other has its
  tree selected.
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

### The tree cache

One cache for each researcher and tree holds, for every person in the tree, the
row `user_tree_find` returns. It sits behind one interface in
`src/utils/user-tree.ts` and is kept in the server's memory, so another store can
replace it. A restart empties it.

- **Keyed by the researcher's FamilySearch user id and the tree id.** One
  researcher's rows never answer another's call.
- **Filled** by the first find: the person list and the bulk read ("Finding and
  reading").
- **Kept current by the tools' own writes:** a save, a copy and a merge each
  update the rows of the people they wrote, added or removed, in a cache already
  held. A write never starts one: only a find fills it.
- **Kept current against other writers** (the website, another server): each
  find first reads `GET /platform/trees/{id}/changes` from the time of its last
  look, and re-reads only the people those changes name. Each change names the
  people it touched (measured for changes made through these calls: a fact, a
  name, a couple, a parent-child record, a note, a source reference, a removed
  fact and a removed person). Until an edit made on the website is measured
  the same way ("Not yet measured"), a cache older than 10 minutes is rebuilt
  whole.
- **Only `user_tree_find` answers from it.** Rule 1 of "Only the `AI Research`
  tree is written" and `user_tree_read` read each person afresh. A person the
  tool creates is added under rule 2.

### Copying and merging

- **`user_tree_copy`** reads each person with `readPerson`, creates the ones no
  saved person is linked to, and adds the couple relationships, each with every
  fact Family Tree holds on it (marriage, divorce, annulment and the rest), and
  the parent-child relationships Family Tree records among people now in the
  tree.
- **A living person is copied like anyone else** and created living, so
  FamilySearch hides them from everyone but the researcher. Family Tree returns
  the researcher's own living person in full (measured), and `readPerson` passes
  them on with `living: true`. A living person Family Tree does not show this
  researcher comes back from `readPerson` with an empty name and no facts: that
  person is not created, and their row says so.
- **A copied person keeps Family Tree's living status**, living or deceased: the
  copy sends the `living` that `readPerson` returns, and the living rule does not
  run on them.
- **`user_tree_merge`** (measured) reads `GET
  /platform/tree/persons/{keep}/merges/{duplicate}` and `POST`s the same path with
  the analysis' `duplicateResources` as `resourcesToCopy` and nothing to delete.
  The survivor then holds the duplicate's notes, its couple and parent-child
  relationships, and the facts the survivor lacked. Where the two disagree, and
  where both cite one source, the survivor's own fact and tags stay and the
  duplicate's are lost. The duplicate leaves the tree's person list.

### Writes that fail

- **A write is sent once.** Writes go through `fsFetchWithTimeout`, never the
  retrying `fsFetch`. On a 5xx or a lost answer the tool reads to see whether the
  write landed (the person's facts, notes, sources or relationships) and sends
  again only if it did not. When that read fails, the write is reported as
  unconfirmed and not sent again. A create of a person is the exception: it is never
  sent again. It is reported as unconfirmed, and what depends on the person is
  not sent. The reason tells the model to look with `user_tree_find` and, if the
  person is there, save the rest onto that id rather than add them again.
- **A 429, or a 503 with `Retry-After`** (beta: not processed): the tool waits as
  asked and sends again, within the call's time budget.
- **A 2xx carrying a `Warning` header is a failure** (measured for a place),
  except the warning for a place sent as text alone.
- **A save is ordered** sources, people, facts and names, relationships, tags,
  notes, removals. The answer lists what was saved, what FamilySearch refused with
  its own reason (read from the `Warning` header), and what was not sent because
  something it depends on failed.
- **A save is sized to finish inside one tool call** (60 s on the bridge): at
  most 5 people a call. A larger save is refused with nothing sent.

## Limits FamilySearch sets

| Limit | Value | Rests on |
|---|---|---|
| a note's text | 10,240 characters; a title is required | measured |
| a fact's reason (`attribution.changeMessage`), which holds the `value` of a main vital | 2,000 characters. An update whose first fact held one of 2,001 was refused and wrote nothing | measured |
| one fact twice on a person | stored once | measured |
| a `Residence` with a date and neither place nor value | refused, and in a create the whole person with it; nothing is left behind. The tool does not send one ("People") | measured |
| a `value` on a main `Birth`, `Christening`, `Death` or `Burial` | not kept: dropped with no error, on a create and on an update. An alternate of each keeps its `value` (3,000 characters were kept). The tool keeps a main one's in its reason ("People") | measured |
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
  expects no body (204) for a person it may not see.
- Whether a note with a subject and no text is stored: a couple fact of a type
  a couple does not store, with no date, place or value.
- Whether an edit made on the website, a removed relationship, a changed note
  and a merge each appear in `GET /platform/trees/{id}/changes` naming the
  people they touched, as the changes already measured do. The tree cache rests
  on it.
- `GET /platform/trees/{id}/persons` past its first page.
- How the person-taking tools not listed under "Other tools and a saved person"
  answer for a user-tree person id, and which tools besides `person_ancestors`,
  `tree_gaps`, `source_attachments` and the bulk read answer from the session's
  current tree. A Family Tree
  person's record matches answer the same under either selection (measured).
- Whether the browser in which the tools' sign-in was granted shares the tools'
  session, and with it the selection. A browser signed in apart from the tools
  does not (measured).
- Rate limiting. A write answered in about 130 ms (median of 6), so a save of 5
  people is some tens of calls.

## What adding the tools touches

Beyond each tool's own file in `src/tools/`: `allToolSchemas` in
`src/tool-schemas.ts`, the dispatch arm in `src/server.ts`, `manifest.json`'s
`tools`, the tool count pinned in `tests/packaging/manifest.test.ts`, a row in
`dev/smoke-calls.ts` (each tool an exclusion: the smoke run has no tree to write
to), `docs/catalog.md`, the tool count in `CLAUDE.md`, the lite runner's deny list
and `e2e-test-spec.md` §17.3, `source_attachments`' lock, and `person_ancestors`
and `tree_gaps` with their own specs and tests ("Other tools and a saved
person").

## Verification

- **Unit tests** run each tool against a fake FamilySearch that models what the
  probes measured: by-id writes that ignore the current tree and any tree they
  name, a create that follows it unless its body names a tree, a read by id that
  returns relatives only when asked, a create that answers with no body and an
  update that answers with the ids it wrote, a second vital replacing the first,
  a fact whose type changes in place and keeps its id, an update of a fact
  replacing it whole, a main vital keeping no `value`, each fact keeping its own
  reason until an update of it sends none, a name sent with
  `preferred: true` landing in the preferred name's id, tags replaced as a whole
  list, a tag left behind by a deleted fact, living following the death fact, the
  note limits, and a write whose answer is lost. These tests are named, and each
  fails until its rule is built:
  - a save, a removal and a merge naming a Family Tree person id, and a change or
    removal naming a Family Tree relationship id, send nothing;
  - each create of a person names the `AI Research` tree in its body, and no
    save sets the session's current tree;
  - a save that changes a person already in the tree reads that person once,
    before the write, and a save that creates a person reads them once, after;
  - a date is sent as written, and a read returns it with `standard_date`;
  - `preferred: true` on an alternate death sends one update, both facts keep
    their ids, and the person stays deceased;
  - a swap of two deaths that FamilySearch refuses sends nothing more, and its
    answer says the person may have no main death now;
  - a `value` saved on a death is read back on it, and is still on it after a
    later change to that death and after a swap with an alternate;
  - a change to a fact whose reason the researcher wrote leaves that reason on
    it;
  - a save that adds one fact with a source leaves that source's other tags, and
    a tag the tool did not write, in place;
  - a create whose answer is lost is not sent twice.
- **`person_ancestors` and `tree_gaps`** run against the same fake, whose
  ancestry and descendancy reads return facts only for people of the selected
  tree. Two more named tests, each run for both tools:
  - given a user-tree person's id, the tool sends no ancestry or descendancy
    read and its answer names `user_tree_read`;
  - given a Family Tree person's id while the `AI Research` tree is selected,
    the tool returns that person's facts and leaves the `AI Research` tree
    selected.
- **A round trip on a live tree** (`dev/try-user-tree.ts`, run by hand): through
  the tools' own find-or-create path it saves a family with sources and notes,
  reads it back, and compares names, relationships, fact types, standard dates,
  standard places, each fact's sources and each note with what was sent. It then
  removes the people and sources it created, and deletes the tree only when this
  run created it.
