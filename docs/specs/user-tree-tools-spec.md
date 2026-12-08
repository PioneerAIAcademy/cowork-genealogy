# User Tree Tools — Spec

## Overview

Five tools let the model keep what its research has found in a tree of the
researcher's own, and read it back later in the same conversation or in another
one: `user_tree_find`, `user_tree_read`, `user_tree_copy`, `user_tree_save` and
`user_tree_merge`.

The tree is a FamilySearch **user tree** named `AI Research` in the researcher's
own FamilySearch account. Each researcher has one, every conversation uses it,
and these tools read and write no other tree. It is not FamilySearch's Family
Tree, and nothing here writes to Family Tree.

The model reads and writes one representation, the simplified GedcomX that
`person_read` already returns (`simplified-gedcomx-spec.md`). The tools map it to
and from FamilySearch's own shapes. Nothing FamilySearch-specific (the session's
current tree, source tags, custom fact types, the living flag) appears in what
the model sends or receives.

No tool is built. What FamilySearch does with each call below was measured on
production on 2026-12-08; the probes and their results are
`packages/engine/mcp-server/dev/probe-user-tree*.ts`.

## What the tree holds

- **A person, relationship or fact is saved when the model would state it to the
  researcher as its conclusion.** The tools check form (an id that is named
  exists, a person has a name) and never whether the evidence is enough.
- **Everything else is a note on one person:** a candidate still being weighed,
  someone ruled out and why, a search that found nothing, records that disagree,
  what to try next. A note has a title and a text, belongs to exactly one person,
  and is kept current: a note that is no longer true is changed or removed.
- **A person copied from Family Tree keeps the id of the Family Tree person.** A
  copied fact has no source, which is how a reader tells it from a researched one.
- **The model saves as it goes, without asking.** The first save creates the
  tree, and its answer tells the model to tell the researcher that a public
  `AI Research` tree now exists in their FamilySearch account.
- **The tree is public.** FamilySearch hides its living people from everyone but
  the owner.
- **The researcher may edit the tree on FamilySearch's website.** Every tool
  reads what it did not write as ordinary data.

## The representation

The shapes are `person_read`'s, with the additions marked **new**. Fields inside
a person, name, fact, relationship, source or note are snake_case; tool
parameters are camelCase.

| Object | Fields |
|---|---|
| person | `id`, `gender`, `living`, `names`, `facts`, `sources`, **new** `family_tree_id`, **new** `notes` |
| name | `id`, `given`, `surname`, `prefix`, `suffix`, `type`, `sources`. The first is the preferred name. |
| fact | `id`, `type`, `date`, `place`, `standard_date`, `standard_place`, `value`, `sources` |
| Couple relationship | `id`, `type`, `person1`, `person2`, `facts`, `sources` |
| ParentChild relationship | `id`, `type`, `parent`, `child`, `subtype`, `sources` |
| source | `id`, `title`, `citation`, `url` |
| note (**new**) | `id`, `title`, `text` |

- **Ids are FamilySearch's own.** A person id, fact id, name id, note id, couple
  id and source id are the ids FamilySearch assigned. A ParentChild id is the
  child-and-parents record's id with `.1` or `.2` for the parent's slot.
- **`sources` on a fact or name is `[{ "ref": <source id> }]`:** the sources that
  support that fact or name. `sources` on a person or relationship lists the
  sources attached to it and tied to no one fact.
- **`living` is read-only.** The model records a death it knows of with no date as
  a `Death` fact with no date.
- **`date` and `place` are written as the record gives them.** The tool adds
  `standard_date` and `standard_place`; a read returns `date` or `place` only
  when it differs from the standard form, as `person_read` does.
- **`type` is a GedcomX fact type name** (`Birth`, `Residence`) or any other
  label (`Will`). The model never writes a `data:,` type.

## The tools

Every tool takes the caller's `Principal` and needs a FamilySearch sign-in. None
takes a `projectPath`.

### `user_tree_find`

> Find people in the researcher's own tree: what this and earlier conversations
> saved. It is not FamilySearch's Family Tree. Call it before researching anyone,
> because an earlier conversation may already hold the person, their family and
> notes on what was tried. With no arguments it returns the people changed most
> recently. Returns up to 25 rows [{id, name, gender, birth, death,
> familyTreeId, parents, spouses}] and `truncated`. An empty answer with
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
> next. A fact with no source on a person copied from Family Tree was copied, not
> researched. Returns simplified GEDCOMX (persons, relationships, sources) as
> person_read does; relatives carry names and vital facts only. Writes nothing.

| Parameter | Type | Notes |
|---|---|---|
| `personIds` | string[] | Required, 1 to 10. Ids from this tree, or Family Tree ids of people copied into it. |
| `includeCitations` | boolean | Default false: a source carries `id`, `title` and `url`. True adds `citation`. |

### `user_tree_copy`

> Copy people from FamilySearch's Family Tree into the researcher's own tree: the
> person and the relatives your research relies on. Each copy keeps the Family
> Tree person's id, names, sex and birth, christening, death and burial facts,
> plus the Family Tree relationships among the people copied or already in the
> tree. Someone already copied is left unchanged. Returns [{familyTreeId, id,
> created}].

| Parameter | Type | Notes |
|---|---|---|
| `familyTreeIds` | string[] | Required, 1 to 20 Family Tree person ids. |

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
> fields sent; one without is new. Give a new person or source a `key` so other
> entries in the same call can name it. Returns the ids assigned, what was saved,
> anything FamilySearch refused and why, and existing people who look like the
> ones added. A save is not all-or-nothing: what was saved stays saved.

| Parameter | Type | Notes |
|---|---|---|
| `persons` | object[] | Each: `id` or `key`; `gender`; `names` [{`id`?, `given`, `surname`, `type`?, `sources`?}]; `facts` [{`id`?, `type`, `date`?, `place`?, `value`?, `sources`?}]; `family_tree_id`?; `sources`?. A new person needs `gender` and one name. |
| `relationships` | object[] | `{type: "ParentChild", parent, child, subtype?, sources?}` or `{type: "Couple", person1, person2, facts?, sources?}`, or `{id, ...}` to change one. An endpoint is a person id or a `key` from this call. |
| `notes` | object[] | `{personId, title, text}` for a new note, `{id, personId, title?, text?}` to change one. `text` is at most 10,000 characters. |
| `sources` | object[] | `{key, title, citation?, url?}`: a source that is not a FamilySearch record. A FamilySearch record or image is cited by its ARK in a `ref`, with no entry here. |
| `remove` | string[] | Ids of facts, names, notes, relationships or people to remove. |

A `ref` in any `sources` list is a source id from this tree, a `key` from this
call's `sources`, or a FamilySearch record or image ARK.

### `user_tree_merge`

> Two people in the researcher's own tree are the same person: fold `duplicate`
> into `keep`. What `duplicate` holds and `keep` lacks is copied to `keep`; where
> they disagree, `keep`'s value stays. Returns the surviving id.

| Parameter | Type | Notes |
|---|---|---|
| `keep` | string | The person that survives. |
| `duplicate` | string | The person folded into it. |

## Mapping to FamilySearch

### The tree

- **Finding it:** `GET /platform/groups`; the tree is the one in the group named
  `AI Research`. `user_tree_find` and `user_tree_read` create nothing.
- **Creating it** (first `user_tree_save` or `user_tree_copy`): `POST
  /platform/groups`, `POST /platform/trees` with `groupIds`, then read the group
  until it names the tree. After the first person exists, un-hide it: read the
  tree and `POST` its whole object back with `hidden: false`, `private: false`
  and `startingPersonId`. A `POST` to a tree replaces it, so no field is left out.
- **The session's current tree.** Creating a new person and the bulk read
  `?pids=` follow the FamilySearch session's current tree. Each runs inside
  `withSessionTree` (`src/utils/session-tree.ts`), which switches, runs and
  switches back, one caller at a time per user; a create also reads the current
  tree back and sends nothing unless it is the `AI Research` tree. Every other
  call names a person, relationship or source by id and needs no switch.

### People

| The model sends | FamilySearch gets |
|---|---|
| a new person | `POST /platform/tree/persons` with `gender`, `names` (each name form with `parts`), `facts` and `living`. The id is `X-Entity-Id`. |
| a changed name or fact | `POST /platform/tree/persons/{pid}` with the name or fact and its `id`. The id is kept. |
| a new fact on a saved person | the same call with no `id` |
| a second `Birth`, `Christening`, `Death` or `Burial` | a custom fact (`Birth (alternate)`): FamilySearch holds one of each and a second replaces the first |
| a fact type FamilySearch refuses as a standard type | a custom fact, `data:,<label>` with the label percent-encoded. The standard types are tried as themselves; a type refused once is sent as custom from then on. |
| a custom fact read back | `type` is the label, decoded |
| `place` | `{original: <as written>, description: <places/description/<rep id> URL>}` when the place resolver names one standard place, else `{original}` alone |
| `date` | `{original: <the standard written form>}` (`date-standardize.ts`) |
| `family_tree_id` | a `tree-person-references` entry, `{treePerson: {resourceId}}`, on the person update |
| removing a fact or an alternate name | `DELETE /platform/tree/persons/{pid}/conclusions/{id}`, then the tags naming it are taken off its sources |
| removing a person | `DELETE /platform/tree/persons/{pid}` |

**Living.** FamilySearch treats a person with no `Death` fact as living, whatever
`living` an update sends. A person is deceased when they have a death or burial
fact, or their birth is more than 110 years ago, or a relative's dates prove it
(book-to-tree's `determine_living`, with its last step reversed: a person nothing
dates stays living). A person deceased by inference alone is given a `Death` fact
with no date; a read returns that fact as it is. When FamilySearch refuses a
relationship because a person reads as living, the answer names the person and
says a death fact or a date would clear it.

### Relationships

- **Couple:** `POST /platform/tree/relationships` with `person1`, `person2` and
  the marriage facts. A fact is changed by `POST
  /platform/tree/couple-relationships/{id}` with its `id`.
- **ParentChild:** FamilySearch holds one record per child with `parent1` and
  `parent2`. A first parent creates the record (`childAndParentsRelationships`);
  a second parent of the same child who is the first parent's spouse in this tree,
  or the only other parent, is added to it by `POST
  /platform/tree/child-and-parents-relationships/{id}` with `parent2`. Any further
  parent starts a second record. A read returns one ParentChild per parent.
- **Removing one:** `DELETE` of the couple or of the child-and-parents record.
- A relationship is never created twice: the tool reads the person's relationships
  first, because FamilySearch stores a duplicate couple without complaint.

### Sources and which fact each supports

- **A source is a FamilySearch source description** (`POST
  /platform/sources/descriptions` with `titles`, `citations`, `about`). For a
  FamilySearch record or image ARK the tool fills the title and citation from the
  record and sets `about` to its URL, and reuses the description this tree
  already holds for that ARK.
- **Attaching:** a `POST` to the person with `sources: [{description}]`, or to
  `.../couple-relationships/{id}/source-references`, or
  `.../child-and-parents-relationships/{id}/source-references`.
- **`sources` on a fact or name is a tag on that attachment:**

| What is supported | Tag |
|---|---|
| the preferred name, sex, birth, christening, death, burial | `{resource: "http://gedcomx.org/<Name\|Gender\|Birth\|Christening\|Death\|Burial>"}` |
| any other fact, an alternate name, a couple's marriage fact | `{conclusionId: <the fact's or name's id>}` |

- **A reference's tags are replaced as a whole.** On a save the tool computes,
  for each source the person cites, every fact and name of that person citing it,
  and sends that list. A tag is sent only for a fact the person has.
- **A read inverts the tags** into `sources` on each fact and name. A reference
  with no tag is listed in the person's own `sources`. A tag whose fact is gone is
  ignored. A tag the researcher made on the website reads back the same way.

### Notes

- A note is `POST /platform/tree/persons/{pid}/notes` with `subject` (the title)
  and `text`; a change is a `POST` to `.../notes/{id}`; a removal a `DELETE`.
- A person read carries no notes: `user_tree_read` reads `.../notes` for each
  person asked for.

### Finding and reading

- **`user_tree_find`** lists the tree's person ids (`GET
  /platform/trees/{id}/persons`, `Accept: application/json`), reads them with the
  bulk read inside `withSessionTree`, and filters in memory. The list is kept per
  user for the life of the process and dropped by any write to the tree. With no
  argument it reads `GET /platform/trees/{id}/changes`.
- **`user_tree_read`** reads each person with the reader `person_read` uses
  (`readPerson`), which reads a user-tree person as it is, then adds the notes
  and inverts the tags.

### Copying and merging

- **`user_tree_copy`** reads each person with `readPerson`, creates the ones no
  saved person is linked to, and adds the couple and parent-child relationships
  Family Tree records among people now in the tree.
- **`user_tree_merge`** reads `GET /platform/tree/persons/{keep}/merges/{duplicate}`
  and `POST`s the same path with the analysis' `duplicateResources` as
  `resourcesToCopy` and nothing to delete.

### Writes that fail

- **A write is sent once.** Writes go through `fsFetchWithTimeout`, never the
  retrying `fsFetch`. On a 5xx or a lost answer the tool reads to see whether the
  write landed (the person's facts, notes, sources or relationships) and sends
  again only if it did not. A create of a person has no such read, so it stops
  and reports the person as unconfirmed.
- **A 429, or a 503 with `Retry-After`, was not processed:** the tool waits as
  asked and sends again, within the tool's time budget.
- **A 2xx carrying a `Warning` header is a failure,** except the warning for a
  place sent as text alone.
- **A save is ordered** sources, people, facts and names, relationships, tags,
  notes, removals. The answer lists what was saved, what FamilySearch refused
  with its own reason (read from the `Warning` header), and what was not sent
  because something it depends on failed.

## Limits FamilySearch sets

| Limit | Value |
|---|---|
| a note's text | 10,240 characters; a title is required |
| a couple | refused when either partner's sex is `Unknown` |
| one fact twice on a person | stored once |
| the preferred name | cannot be removed, only changed |
| trees per account | about 10 |

## Not yet measured

Each is measured, and its result written into the probe's header, before the part
of a tool that depends on it is built.

- How people other than the owner see an un-hidden tree, and its living people.
- Whether the bulk read returns `tree-person-references`, which decides how
  `user_tree_find` matches `familyTreeId`, and how many ids one bulk read takes.
- Sources and tags on a child-and-parents record, and a tag by id sent in the
  call that attaches the source.
- Removing one parent from a two-parent record.
- Which standard fact types a user tree refuses, beyond the four book-to-tree
  found on beta (`Will`, `Probate`, `Education`, `Emigration`).
- What a merge does with the duplicate's notes, sources and relationships.
- Rate limiting under a save of many entries.

## Verification

- **Unit tests** run each tool against a fake FamilySearch that models what the
  probes measured: the current tree, a second vital replacing the first, tags
  replaced as a whole list, a tag left behind by a deleted fact, living following
  the death fact, the note limits, and a write whose answer is lost.
- **A round trip on a live tree** (`dev/try-user-tree.ts`, run by hand): save a
  family with sources and notes, read it back, and compare with what was sent; it
  makes its own tree and deletes it.
- **Packaging:** each tool is in `allToolSchemas`, `manifest.json` and
  `dev/smoke-calls.ts`. A smoke call that writes is an exclusion, since the smoke
  run has no tree to write to.
