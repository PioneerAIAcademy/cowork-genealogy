// Live probe of FamilySearch User Trees on PRODUCTION, with the signed-in user's
// own account: what a private research tree can hold and which calls work.
//
//   npx tsx dev/probe-user-tree.ts setup     # account check, group, tree
//   npx tsx dev/probe-user-tree.ts setup "AI Research"   # the same, under the name the tools find
//   npx tsx dev/probe-user-tree.ts groups    # READ-ONLY: every field the groups list returns
//   npx tsx dev/probe-user-tree.ts bulk      # READ-ONLY: how many ids one bulk read takes
//   npx tsx dev/probe-user-tree.ts changes   # READ-ONLY: the change list, with and without a timestamp
//   npx tsx dev/probe-user-tree.ts people    # invented deceased people, family, note, source
//   npx tsx dev/probe-user-tree.ts couplenotes  # a couple with two notes, read raw and by user_tree_read
//   npx tsx dev/probe-user-tree.ts cleanup   # sources, group and tree deleted; session back on Family Tree
//
// It WRITES. Every person it creates is invented and deceased, in one tree named
// "AI Research probe" that is never un-hidden, and `cleanup` deletes all of it.
// A person create lands in the session's CURRENT tree, so `ensureOurs` sets the
// tree and reads it back before every create. Writes are never retried: a second
// send of a create that landed makes a duplicate.
//
// State (the ids created) and the request log are `probe-user-tree-*.out.json`
// beside this script, which git ignores: the log holds live account data.
// Sibling scripts: `probe-user-tree-checks.ts` (what can be changed),
// `probe-user-tree-tags.ts` (source tags), `probe-user-tree-open.ts` (the
// follow-up items), `probe-user-tree-living.ts` (the living flag),
// `probe-user-tree-save.ts` (what a save and the other person tools rest on),
// `probe-user-tree-review.ts` (a public tree to look at on the website). Spec: docs/specs/user-tree-tools-spec.md.
//
// RESULTS — production, 2026-12-08, the engine's own app key and a user's own
// sign-in on an account with no user trees. Two trees were made and deleted.
//
// Trees and the session's current tree
// - GET /platform/groups answered 204 on an account with no group. Read once on
//   another account, by hand and not by these scripts, it listed 10 groups, each
//   with a `name` and one id in `treeIds`. Its other fields are not recorded.
// - POST /platform/groups then POST /platform/trees ({name, groupIds}) made a
//   tree that reads hidden: true, private: true, ownerAccess "CompanyApps".
// - POST /platform/trees/{id} with the tree's own object plus hidden: false,
//   private: false and a startingPersonId un-hid it; allAccess still read "None".
// - Only two calls follow the current tree: creating a NEW person, and the bulk
//   read `?pids=` (204 with a 403 "Forbidden" warning for a person of another
//   tree). With GLOBAL selected, all of these worked on user-tree people: a read
//   by id, adding a fact, adding a note, creating a couple, ancestry, the tree's
//   person list and change history. With the user tree selected, a Family Tree
//   read by id and a Family Tree search worked.
// - GET and POST /platform/trees/current read and set the selection. The
//   website's session service (src/utils/session-tree.ts) reported the same
//   selection: the tree's id after the platform call selected it, and "PRIVATE"
//   where the platform said "GLOBAL".
// - GET /platform/trees/{id}/persons needs Accept: application/json (406 for
//   the two FamilySearch media types) and returns ids only.
// - `person_read` (personReadTool) read a user-tree person as it is.
// - DELETE /platform/groups/{id} answered 204 and the tree then 410; its people
//   answered 200 for some seconds and 403 "restricted by tree access" after.
//
// People, facts, names
// - A person create returns its id in X-Entity-Id. Fact and name ids are UUIDs.
// - A fact update by id keeps the id. A second Birth with no id REPLACES the
//   first under the same id. A repeat of an identical Residence answered 200 and
//   added nothing. Standard `Occupation` and custom `data:,Will` were stored.
// - DELETE .../conclusions/{id} answered 204 with or without X-Reason.
// - `living` follows the Death fact: deleting it made the person living,
//   `{living: false}` alone on an update changed nothing, and a Death fact with
//   no date or place made the person deceased.
// - A fact's `attribution.changeMessage` is kept per fact (two facts in one
//   call each kept their own), at create and at update, on names and on a
//   couple's marriage fact; 2,000 code points at most; an update that sends
//   none erases it; a merge kept it.
// - A place sent as text alone is stored with a "Invalid place reference"
//   warning; sent as {original, description: <.../platform/places/description/
//   <rep id>>} it is stored standardized with no warning, and `original` may
//   differ from the standard name.
//
// Relationships
// - A child-and-parents record with one parent was created, and a POST to it
//   with {parent2: {resource: <id>}} added the second.
// - Notes on a child-and-parents record need the FamilySearch media type (the
//   GEDCOM X type answered 415); couple notes took the GEDCOM X type.
// - DELETE of a couple and of a person answered 204; both then read 410.
// - POST .../persons/{pid}/merges/{dpid} with the analysis' duplicateResources
//   as resourcesToCopy answered 204; the duplicate left the tree's person list.
// - A `tree-person-references` entry ({treePerson: {resourceId: <Family Tree
//   id>}}) was stored on a person update, came back on the person read, put
//   nothing on the Family Tree person, and was deleted by its own id.
//
// Notes
// - A note needs a subject (400 without) and holds 10,240 code points of text
//   (400 beyond). Update by id answered 204 and kept the id; delete answered 204.
// - A person read carries no notes; they come from .../persons/{pid}/notes.
//
// Sources and tags
// - A source description keeps titles, citations and about; attaching it is a
//   POST to the person (or to .../couple-relationships/{id}/source-references).
// - Tags by TYPE were stored for Name, Gender, Birth, Christening, Death and
//   Burial (http://gedcomx.org/...), in the attach call or on an update of the
//   reference, with or without such a fact on the person. Any other type
//   answered 400.
// - Tags by ID ({conclusionId: <id>}, no `resource`) were stored for a
//   Residence, an Occupation, a custom fact, an alternate name, and a couple's
//   Marriage fact. A Birth and the preferred name by id answered 400 "invalid
//   affectedConclusionIds".
// - The tags sent replace the reference's whole list; [] clears it. Tags come
//   back on the person read. A tag survives an update of its fact and is left
//   behind when the fact is deleted.
// - A tag made on the website for a Residence read back as {conclusionId}.
// - On 13 real Family Tree people, 220 source references carried only the six
//   type tags.
//
// Follow-up, same day (`probe-user-tree-open.ts`)
// - A `tree-person-references` entry sent IN a person create answered 201 and
//   stored nothing; on an update it is stored (above).
// - A person create whose Residence had a date and neither place nor value was
//   refused whole (400, "new fact conclusion must include required fields"); the
//   person id its error named then read 404.
// - The tree's person list showed a new person at the first look, 0.8 s after
//   the create answered.
// - A tag by id sent in the attach call was stored.
// - The bulk read returned names, facts with ids, `tree-person-references` and
//   relationships, and source references WITHOUT their tags.
// - A source was attached to a child-and-parents record (201, FamilySearch media
//   type) and read back from .../sources.
// - DELETE .../child-and-parents-relationships/{id}/parent2 removed one parent
//   of two (204). On a record with one parent it answered 400, as did /mother.
//   A POST with parent2 null or empty answered 204 and changed nothing.
// - DELETE of a child-and-parents record answered 204, then 410.
// - Standard fact types stored: BarMitzvah, Caste, Christening, Clan, Cremation,
//   Ethnicity, Immigration, MilitaryService, Nationality, Naturalization,
//   Occupation, PhysicalDescription, Religion, Residence, Stillbirth, and
//   http://familysearch.org/v1/LifeSketch. Refused (400): Adoption, Baptism,
//   Census, Citizenship, Confirmation, Education, Emigration, LandTransaction,
//   NumberOfChildren, NumberOfMarriages, Ordination, Probate, Property,
//   Retirement, Will.
// - A merge copying the analysis' duplicateResources: the survivor gained the
//   duplicate's note, its couple and its child record, and the Burial fact it
//   lacked. Conflicting facts, and a source both people cited, kept the
//   survivor's side (the duplicate's Burial tag on that source was lost). The
//   duplicate left the tree's person list.
// - GET /platform/trees/{id}/changes listed changes oldest first, with a next
//   link.
// - A Family Tree person's record matches answered 200 with either tree selected.
// - Six timed writes took a median of 132 ms.
// - A couple stored Marriage, Divorce, Annulment, CommonLawMarriage, and
//   http://familysearch.org/v1/LivedTogether and .../CoupleNeverHadChildren. It
//   refused (400) Engagement, MarriageBanns, MarriageContract, MarriageLicense,
//   MarriageNotice, Separation, DivorceFiling, DomesticPartnership, CivilUnion,
//   NumberOfChildren, and a custom fact (data:,Engagement). A second Marriage
//   with no id was added beside the first.
// - A couple refused (400, "Failed to read request") a custom fact in every
//   shape sent: Engagement with a date, a value, a date and value, a date and
//   place, and all three; Marriage%20Settlement; Banns; Separation; and the
//   GEDCOM X type. The same fact on a person answered 200. A couple CREATED with
//   a custom fact answered 400 and the couple was there afterwards, with no
//   facts (`probe-user-tree-open.ts coupleCustom`; the read after it was first
//   run by hand).
// - A person created with `living: true`, and one created with no `living`,
//   read living. The living person took a changed fact, a custom fact, a note
//   and a source tagged to Birth, and still read living. Two living people as a
//   couple, a living child of a deceased parent and a living child of two
//   living parents each answered 201 (`probe-user-tree-living.ts write`).
// - Each person fact type above was sent once, with a date and a value, and
//   read back from the person.
// - `living: false` sent in a create was kept with a Birth only, a Burial only
//   and no facts at all (`probe-user-tree-open.ts refused`), and stayed false
//   when a fact was added, changed or deleted and when the Burial was deleted
//   (`probe-user-tree-living.ts`). A Death fact added and then deleted left the
//   person living.
// - Family Tree returned the signed-in user's own LIVING person in full: 200,
//   `living: true`, a name and a fact, and `readPerson` passed them on
//   (`probe-user-tree-living.ts own`, read-only). The account has no relatives
//   in Family Tree, so a living relative was not read.
// - A read of a user-tree person names their tree:
//   `persons[0].personInfo[0].treeId`, in both media types. A read of a Family
//   Tree person carries no `treeId`. The `collection` link is the same generic
//   one on both and names no tree (`probe-user-tree-changes.ts`).
// - GET /platform/trees/{id}/changes?timestamp=<epoch ms> returned only the
//   changes after it (9 of 29). The same number in seconds returned all 29, ISO
//   text answered 400, and `from=` answered 500. An entry's `updated` is epoch
//   ms. Each of these made one entry naming the people it touched (a couple
//   made two, one for its Marriage): a fact added, a name changed, a couple
//   created (both people), a child-and-parents record created (child and
//   parent), a note added, a source reference added, a fact deleted, a person
//   deleted. Not sent: a website edit, a relationship removed, a note changed,
//   a merge.
// - A person created in the probe tree and read at once (100 ms later) already
//   carried the tree's id. A person created with Family Tree selected carried
//   no `treeId`, at once and again later; DELETE of that person answered 204
//   and they then read 410 (`probe-user-tree-changes.ts familyTree`, the one
//   step that writes to Family Tree: one invented deceased person, deleted).
// - A create whose body carries `personInfo: [{treeId: <probe tree>}]`, sent
//   with Family Tree selected, answered 201 and the person's read named the
//   probe tree; a second did the same, both were in the tree's person list, and
//   the selected tree was still GLOBAL afterwards. With the probe tree
//   selected, a body naming a deleted tree's id answered 403 ("Entity is
//   restricted by tree access"), and one naming an id no tree has, or text
//   that is no id, answered 400 ("Attempt to create a person in the wrong
//   public/private space"); none created a person, and the selection did not
//   move (`probe-user-tree-changes.ts inBody`). The field is not in
//   FamilySearch's public documentation.
// - The note limit (10,240) and the reason limit (2,000) are FamilySearch's own
//   numbers, from its error text ("code point size must be between 0 and …"),
//   not the sizes these scripts sent.
//
// For the read tools, production, 2026-12-09, a second account with no group
// before `setup "AI Research"` (issue #5174)
// - GET /platform/groups answered 204 with no group. With one group it answered
//   200, {groups: [{description, id, name, treeIds}]}: no owner, no members, no
//   access field. GET /platform/groups/{id} added `members: []`. So the find
//   goes by `name` and the lowest `id`, and reads the tree id from `treeIds`.
// - The bulk read `?pids=` answered 200 for 3, 10, 25, 50, 100 and 200 ids (the
//   tree's 3 people repeated; each came back once) and 400 for 400 ids: "A
//   maximum of 200 person ids are allowed."
// - GET /platform/trees/{id}/changes (Accept: application/json) answered 200
//   with `entries` oldest first and a `next` link after 35 of 36 changes. Each
//   entry has `updated` (epoch ms), `title`, and `changeInfo` [{objectType,
//   operation, objectModifier, resulting: {resourceId}}]; `content.gedcomx`
//   names what changed: `persons` ids `<pid>.resulting`, `.previous`, or
//   `.removed` for a deleted fact (whose `resulting` is absent), and
//   `relationships` or `child-and-parents-relationships` for those. A person's
//   fact, name, source reference and note changes all name the person there.
// - `?timestamp=<epoch ms>` answered the changes from that moment on,
//   inclusive, oldest first, and with no `next` link when they fit one page.
//   `?count=2` was ignored.
// - Inside `withSessionTree(LOCAL, <tree id>, …)` (src/utils/session-tree.ts,
//   the website's session service) GET /platform/trees/current also named the
//   tree, and the bulk read of its 3 people answered 200 with all 3. After it,
//   the service read PRIVATE and the platform GLOBAL again, and the same bulk
//   read answered 204 with a "<pid> Forbidden" 403 warning for each person.
// - The bulk read's `personInfo[].treeId` named the tree each person is in.
// - `couplenotes`: two notes POSTed to .../couple-relationships/{id}/notes in the
//   GEDCOM X type (201 each, the note id in X-Entity-Id) read back with GET in
//   the GEDCOM X type as `relationships[0].notes`, each with `id`, `subject` and
//   `text` (line breaks kept). user_tree_read returned both as couple facts.
// - The source tags of `probe-user-tree-tags.ts byId` read back with a
//   {conclusionId} left on the deleted Occupation (as on 2026-12-08).
//
// For the save, production, 2026-12-10 (`probe-user-tree-save.ts`, one phase per
// item; six trees made and deleted, and one more inside `otherTree`)
// - `dates`: FamilySearch keeps `date.original` exactly as sent and adds its own
//   `formal` and `normalized` when it reads the text: "Mar qtr 1851" +1851-03
//   "March 1851"; "abt 12 Mar 1899, probably" A+1899-03-12 "about 12 March
//   1899"; "12 Mar 1851 (Old Style)" +1851-03-12; "say 1870" +1870 "1870";
//   "the winter after the fire" neither. A `formal` sent beside `original` is
//   kept whatever the text says: A+1870 "about 1870", +1851/+1853 "from 1851 to
//   1853", and +1872 beside "the winter after the fire".
// - `answers`: a person create answered 201 with no body, the id in X-Entity-Id
//   and Location. An update adding two facts and a name answered 200 with a
//   body naming each of the three with its id, all on the person when read. A
//   note create and a source description create answered 201 with no body, the
//   id in X-Entity-Id. A source attach answered 200 with the source reference's
//   id in its body. A plain read by id of a person with no relatives returns
//   that one person, and their source references with each description's id;
//   `?sourceDescriptions=true` adds each attached description with its `about`.
// - `swap`: a fact's TYPE changes in place by id. One update carrying both
//   changes, the main Death to `data:,Death%20(alternate)` first and the
//   alternate to Death second, answered 200: each id kept its own date and the
//   person read deceased straight after. The same two changes as two updates,
//   the main one first, also kept the ids, and the person read `living: true`
//   between them. The alternate changed to Death while the main Death was still
//   there overwrote the main Death's date under the main one's id and left the
//   alternate as it was. A {conclusionId} tag on an alternate Birth was still on
//   that fact, under the same id, after the two Births swapped in one update.
// - `swapWhole`: a main Death and its alternate, each with a date and a place,
//   swapped in one update that sent each whole under the other's type: 200, and
//   each id kept its date and place. The same update sending each fact's id and
//   new type alone answered 200 and left both with no date and no place: an
//   update of a fact replaces it. An update whose first fact was the main Death
//   as the alternate type and whose second carried a formal date that does not
//   parse answered 400 ("cannot parse formal date") AND had changed the first:
//   two alternates, no main Death, and the person read `living: true`.
// - `vitalValue`: a `value` sent on a main Birth, Christening, Death and Burial
//   in a create was gone on the read, with no error, and so was one sent on the
//   main Birth in an update (200). The alternate of each kept its `value`, and
//   so did an Occupation. In `swapWhole` the alternate Death's `value` was gone
//   once it was the main Death.
// - `reasons`: a main Birth, Christening, Death and Burial created with a
//   reason (`attribution.changeMessage`) each kept its own, and one update
//   giving two of them a new reason each changed those two and no other. An
//   update of the Occupation alone, with no reason, erased the Occupation's
//   reason and left the vitals' alone. One update swapping the Deaths, the main
//   one sent as the alternate type with its reason as `value` and the alternate
//   as Death with its `value` as the reason, answered 200: each id kept its
//   date, the new main Death read the text as its reason and the new alternate
//   as its `value`. An update whose first fact had a reason of 2,001 characters
//   and whose second changed the Occupation answered 400 ("code point size must
//   be between 0 and 2000") and wrote neither. A reason of 2,000 was kept, and
//   so was a `value` of 3,000 characters on an alternate Burial.
// - `names`: an alternate name sent by its id with `preferred: true` was
//   written into the preferred name, whose id stayed and whose own text was
//   lost; the alternate stayed as it was. Both names in one update, the
//   preferred one sent `preferred: false`, answered 400 ("person preferred name
//   must be populated").
// - `living`: `living` sent on an update changed nothing, either way: `false`
//   alone, in the GEDCOM X type, with a new fact, and in the update that changed
//   the main Death to an alternate (the person then read living); `true` alone
//   and with a new fact on a deceased person. A person created `living: false`
//   with a Birth only read back with a Death fact that has no date, and
//   lifespan "1820-Deceased".
// - `otherTree`: an update whose body named a second tree, one naming a tree id
//   nobody has, one naming the probe tree and one naming none each answered 200
//   and wrote its fact to the person in the probe tree. DELETE
//   .../persons/{pid}?treeId=<the second tree> deleted the probe-tree person
//   (204, then 410). Not sent to a Family Tree person.
// - `tools`: for a probe-tree person, the same with Family Tree selected and
//   with the probe tree selected: `person_read` and `person_warnings` answered
//   in full (3 warnings on a death before birth); `person_quality` threw "No
//   quality scores found … FORBIDDEN"; `person_record_matches` and
//   `person_person_matches` answered 0 matches. Differing by selection:
//   `person_ancestors` returned 0 facts per person with Family Tree selected
//   and 2 with the probe tree selected, and `tree_gaps` reported 7 gaps and 5,
//   the 7 including a missing birth and death for people who have them.
// - `ancestry`: five passes, the selection alternating. GET
//   /platform/tree/ancestry and /descendancy with personDetails=true returned
//   the people and their lifespans every time, and facts only for people of the
//   selected tree: the probe child's ancestry 0 and 0 facts with Family Tree
//   selected and 3 and 3 with the probe tree selected; a Family Tree person's
//   ancestry 7, 11, 7, 10, 6, 4, 3 and 6 facts with Family Tree selected and 0
//   for all eight with the probe tree selected. `&treeId=` on the URL changed
//   nothing. A read by id named the probe tree for the probe child and no tree
//   for the Family Tree person under either selection.
// - `screen` (2026-12-14, `probe-user-tree-save.ts screen`): a probe-tree person,
//   deceased with a birth and a death, with one source whose `about` is a real
//   indexed record (ark:/61903/1:1:QVS9-DHDB). `source_screen` answered the same
//   with Family Tree selected and with the probe tree selected: `ok: true`, the
//   one attachment read and scored (`misattributed`, leave-one-out score 0.0000012,
//   `linkCap: "speculative"`: the record is not this invented person),
//   `counts: {misattributed: 1}`. It answers a saved person in full, so it is not
//   refused.
// - Run once by hand on the lead's say, and kept in no script because it
//   un-hides a tree and copies a real person: a deceased Family Tree person
//   with record matches was copied with their parents and spouse, no sources,
//   into a probe tree that was then un-hidden. 6 and 15 minutes later all four
//   copies had 0 record matches and 0 person matches under either selection,
//   GET /platform/tree/persons/{copy}/matches answered 204, and the Family Tree
//   person did not list the copy as a duplicate. The tree was then deleted.
// - Run once by hand on the lead's say, and kept in no script because it
//   un-hides a tree and needs a browser: a probe tree of one invented person
//   was un-hidden, and a browser was signed in to familysearch.org as the same
//   user, apart from the tools' sign-in. Choosing the probe tree in the
//   website's tree picker, which opens its Tree page with `?treeId=`, set the
//   website's own session service to the probe tree, where it stayed in a new
//   tab; read with the tools' token meanwhile, GET /platform/trees/current
//   still answered GLOBAL and the session service PRIVATE, and a Family Tree
//   person's ancestry came back with facts (54 on 8 people). The other way,
//   POST /platform/trees/current naming the probe tree with the tools' token
//   answered 204 and set both of the tools' readings to it (the same ancestry
//   read then returned 8 people and 0 facts), while the website's own session
//   service still read PRIVATE and its Tree page showed Family Tree. The
//   selection is per session, and the two sign-ins are two sessions. Not
//   measured: the browser in which the tools' sign-in was itself granted. The
//   tree was then deleted.
// - Putting the tools' session back on Family Tree, from a hidden probe tree
//   selected each time (a sixth tree, made and deleted): POST
//   /platform/trees/current with {trees: [{id: "GLOBAL"}]} answered 204, and
//   POST to the website's session service with {treeId: "PRIVATE"}
//   (`setSessionTree`) did the same. After either, the platform read GLOBAL
//   and the session service PRIVATE. A tree selected by one route read as
//   selected by the other.
//
// For relationships and sources, production, 2026-12-10 (`probe-user-tree-save.ts`,
// one phase per item; one hidden tree made and deleted)
// - `subtype`: a child-and-parents record created with parent1Facts
//   [AdoptiveParent] and parent2Facts [StepParent] answered 201 and read back
//   with both markers, each with an id. Each marker sent again by its id as
//   FosterParent and GuardianParent answered 204 and kept its id; parent1's sent
//   again by its id as BiologicalParent did the same. A marker sent with no id
//   on parent2 answered 201 and was ADDED beside the one there: parent2 then had
//   two markers.
// - `parentTag`: a source attached to that record with the tag
//   {conclusionId: <parent1's marker id>} answered 201, and one tagged to
//   parent2's marker the same; each read back with its own tag, from the record
//   and from .../sources. A tag naming parent1's person id answered 400
//   ("invalid affectedConclusionIds"), and one by the type
//   http://gedcomx.org/BiologicalParent 400 ("Failed to read request").
// - `parentSlots`: DELETE .../parent1 on a record with a father as parent1 and a
//   mother as parent2 answered 204; the mother stayed parent2 and parent1 was
//   empty. A POST to the record naming another person as parent1 filled the
//   empty slot (204), and a POST naming a third person as parent1, where the
//   second was, replaced the second in place (204).
// - `slotMarker`: DELETE .../parent1 took parent1's marker with it, but the
//   source tagged to that marker stayed on the record with its tag, which now
//   named nothing; a person then put in parent1 had no marker. A POST naming
//   another person as parent2, where the mother was, kept parent2's two markers
//   and the source tagged to one of them: in place, the new parent took the old
//   one's subtype and tagged sources.
// - `parentRetag`: on a record made with no markers, a BiologicalParent marker
//   sent with no id to each parent answered 204 and read back, one per parent,
//   each with an id. A source attached tagged to both markers answered 201 and
//   read back with both tags. A reference sent again by its id to
//   .../source-references with the tag of parent2's marker alone answered 204
//   and read back with that tag alone, the same reference id; a reference with
//   no tag, sent again by its id with the tag of parent1's marker, answered 204
//   and read back with it, the same reference id.
// - `residence`: a person created with a custom fact data:,Residence carrying a
//   date and nothing else answered 201 and read back with it; an update adding
//   another answered 200. (A standard Residence with a date alone is refused:
//   2026-12-08.)
// - `genderAndParts`: a name created with Prefix "Rev." and Suffix "Jr." parts
//   read back with both, in that order. The name sent again by its id with no
//   Prefix and Suffix "Sr." answered 200 and read back with exactly those parts.
//   A person's gender sent as Female with no id answered 200 and changed, keeping
//   the gender's id.
// - `relationshipRemovals`: DELETE .../couple-relationships/{id}/conclusions/
//   {the Divorce's id} answered 204 and left the Marriage; DELETE
//   .../couple-relationships/{id}/notes/{id} answered 204 and the couple had no
//   notes; DELETE .../couple-relationships/{id}/source-references/{reference id}
//   and the same on a child-and-parents record each answered 204 and the
//   reference was gone.
// - `changeKinds`: after the last change made before them, a couple removed, a
//   person's note changed and a merge made five entries: "Couple Relationship
//   Removed", "Person Note Changed" (naming the person in `persons`), "Person
//   Merged" (naming both people), "Person Removed" (the duplicate) and "Burial
//   Added" (the fact the merge copied to the survivor). Every change to a couple
//   or a child-and-parents record seen in the tree, its creation and removal
//   included, named no one in `persons`: a couple's people were in
//   `relationships[].person1` and `person2`, a record's in
//   `child-and-parents-relationships[].child`, `parent1` and `parent2` (the
//   `.previous` entry of a parent removed still naming them). A couple note
//   added or removed named only the couple's id.
// - `nameSwap` (second run, same day, its own hidden tree, deleted): a person
//   with a preferred BirthName "Namea" (reason A) and an AlsoKnownAs "Nameb"
//   (reason B). ONE update sending "Nameb" and reason B under the preferred
//   name's id and "Namea" and reason A under the alternate's, each with its own
//   type and its preferred flag as it was, answered 200: the preferred name kept
//   its id and flag and read "Nameb" with reason B, the alternate kept its id and
//   read "Namea" with reason A. The update answered with both ids. A second
//   update sending "Namec" (reason C) under the preferred name's id and "Nameb"
//   as a new AlsoKnownAs with no id answered 200: three names, the preferred one
//   "Namec" under its own id, the new alternate "Nameb" under a new id.
// - `deleteTwice` (same run): each DELETE sent a second time after a 204. A
//   person's fact, a note and a source reference answered 404 the second time;
//   a couple and a person answered 410.
// - `nameTypeSwap` (fourth run, its own hidden tree, deleted): a preferred
//   BirthName "Brown" and a MarriedName "Smith". ONE update sending "Smith",
//   MarriedName and its reason under the preferred name's id, and "Brown",
//   BirthName and its reason under the other's, each with its flag as it was,
//   answered 200: each id kept its flag and took the type, text and reason sent.
// - `noteCrossPerson` (same run): person A's note, sent as a change under person
//   B's path (POST .../persons/{B}/notes/{A's note id}), answered 404 and left
//   the note as it was; a DELETE under B's path answered 404 and left it too.
// - `retype` (fifth run, its own hidden tree, deleted): a fact's type changed in
//   place by its id. An Occupation (1850, "cooper") sent by its id as a Religion
//   answered 200, kept its id, date and value, and its source, tied to it by id,
//   stayed tied with no rewrite. A `Birth (alternate)` sent by its id as the
//   Birth, on a person with no Birth, answered 200 and kept its id; its source's
//   tie by id, rewritten as a tie by type `Birth`, answered 200. A Birth sent by
//   its id as a Christening answered 200 and kept its id; its source's type tie,
//   rewritten from `Birth` to `Christening`, answered 200. On a person with a
//   Birth (1820, source tied by type) and a `Birth (alternate)` (1821, source
//   tied by id), four separate writes each answered 200 and left the person with
//   at most one Birth: the Birth sent by its id as an alternate; its source
//   re-tied to its id; the alternate sent by its id as the Birth; its source
//   re-tied by type. Each id kept its own date and source.
//
// Not measured: a read of a living Family Tree person other than the user's own,
// what GET /platform/groups lists for a group the user does not own, the tree
// limit, and rate limiting.

import { readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { LOCAL } from "../src/auth/principal.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";
import { fsFetch, fsFetchWithTimeout } from "../src/utils/fs-fetch.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const STATE_PATH = join(HERE, "probe-user-tree-state.out.json");
export const LOG_PATH = join(HERE, "probe-user-tree-log.out.json");

export const API = "https://api.familysearch.org";
export const FS = "application/x-fs-v1+json";
export const GX = "application/x-gedcomx-v1+json";
export const TREE_NAME = "AI Research probe";
const GXT = "http://gedcomx.org/";
const PAUSE_MS = 700;

export interface State {
  groupId?: string;
  treeId?: string;
  persons: Record<string, string>;
  couples: Record<string, string>;
  parents: Record<string, string>;
  sources: string[];
  notes: Record<string, string>;
  misc: Record<string, unknown>;
}

export function loadState(): State {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, "utf-8")) as State;
  return { persons: {}, couples: {}, parents: {}, sources: [], notes: {}, misc: {} };
}

export function saveState(state: State): void {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf-8");
}

export interface Answer {
  status: number;
  warning: string | null;
  entityId: string | null;
  location: string | null;
  json: any;
  text: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One request, logged. GETs may retry; anything else is sent exactly once. */
export async function call(
  step: string,
  method: string,
  path: string,
  opts: { body?: unknown; media?: string; reason?: string; raw?: boolean } = {},
): Promise<Answer> {
  const media = opts.media ?? FS;
  const headers: Record<string, string> = { Accept: media, "User-Agent": BROWSER_USER_AGENT };
  if (opts.body !== undefined) headers["Content-Type"] = media;
  if (opts.reason) headers["X-Reason"] = opts.reason;
  const init: RequestInit = { method, headers };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  const url = path.startsWith("http") ? path : API + path;

  let answer: Answer;
  try {
    const res = method === "GET" ? await fsFetch(LOCAL, url, init) : await fsFetchWithTimeout(LOCAL, url, init, 60_000);
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    answer = {
      status: res.status,
      warning: res.headers.get("warning"),
      entityId: res.headers.get("x-entity-id"),
      location: res.headers.get("location"),
      json,
      text,
    };
  } catch (e) {
    answer = { status: 0, warning: null, entityId: null, location: null, json: null, text: e instanceof Error ? e.message : String(e) };
  }

  const sentChars = opts.body === undefined ? 0 : JSON.stringify(opts.body).length;
  appendFileSync(
    LOG_PATH,
    JSON.stringify({
      at: new Date().toISOString(),
      step,
      method,
      path,
      media,
      sent: sentChars > 4000 ? `<${sentChars} chars>` : opts.body ?? null,
      status: answer.status,
      warning: answer.warning,
      entityId: answer.entityId,
      location: answer.location,
      answer: answer.text.length > 6000 ? answer.text.slice(0, 6000) + `…<${answer.text.length} chars>` : answer.text,
    }) + "\n",
    "utf-8",
  );
  const short = answer.text.replace(/\s+/g, " ").slice(0, 160);
  console.log(
    `[${step}] ${method} ${path.replace(API, "")} -> ${answer.status}` +
      (answer.entityId ? ` id=${answer.entityId}` : "") +
      (answer.warning ? ` WARNING=${answer.warning}` : "") +
      (answer.status >= 400 || answer.status === 0 ? ` | ${short}` : ""),
  );
  await sleep(PAUSE_MS);
  return answer;
}

export async function currentTree(): Promise<string | undefined> {
  const a = await call("current-tree", "GET", "/platform/trees/current");
  return a.json?.trees?.[0]?.id;
}

/** Select our tree and confirm FamilySearch agrees, or throw before anything is created. */
export async function ensureOurs(state: State): Promise<void> {
  if (!state.treeId) throw new Error("No probe tree recorded: run `setup` first.");
  const set = await call("select-tree", "POST", "/platform/trees/current", { body: { trees: [{ id: state.treeId }] } });
  if (set.status >= 400 || set.status === 0) throw new Error(`Could not select the probe tree: ${set.status}`);
  const got = await currentTree();
  if (got !== state.treeId) {
    throw new Error(`Current tree is ${got}, not ${state.treeId}: refusing to create anything.`);
  }
}

export async function backToFamilyTree(): Promise<void> {
  await call("select-global", "POST", "/platform/trees/current", { body: { trees: [{ id: "GLOBAL" }] } });
  console.log(`current tree is now ${await currentTree()}`);
}

export function person(given: string, surname: string, sex: "Male" | "Female", facts: unknown[]): unknown {
  return {
    living: false,
    gender: { type: GXT + sex },
    names: [
      {
        type: GXT + "BirthName",
        preferred: true,
        nameForms: [
          {
            fullText: `${given} ${surname}`,
            parts: [
              { type: GXT + "Given", value: given },
              { type: GXT + "Surname", value: surname },
            ],
          },
        ],
      },
    ],
    facts,
  };
}

export const fact = (type: string, date?: string, place?: string, value?: string): unknown => ({
  type: type.startsWith("data:") ? type : GXT + type,
  ...(date ? { date: { original: date } } : {}),
  ...(place ? { place: { original: place } } : {}),
  ...(value ? { value } : {}),
});

async function createPerson(state: State, key: string, body: unknown): Promise<string | undefined> {
  if (state.persons[key]) return state.persons[key];
  await ensureOurs(state);
  const a = await call(`person:${key}`, "POST", "/platform/tree/persons", { body: { persons: [body] } });
  const id = a.entityId ?? a.location?.replace(/\/$/, "").split("/").pop();
  if (a.status < 400 && a.status !== 0 && id) {
    state.persons[key] = id;
    saveState(state);
  }
  return id ?? undefined;
}

async function setup(): Promise<void> {
  const state = loadState();
  const treeName = process.argv[3] || TREE_NAME;
  const me = await call("who", "GET", "/platform/users/current");
  const user = me.json?.users?.[0];
  console.log(`signed in as: ${user?.displayName ?? "?"} (${user?.id ?? "?"}), person ${user?.personId ?? "?"}`);
  console.log(`current tree: ${await currentTree()}`);
  const groups = await call("groups", "GET", "/platform/groups");
  console.log(`groups before: ${groups.status === 204 ? 0 : (groups.json?.groups ?? []).length}`);

  if (!state.groupId) {
    const g = await call("create-group", "POST", "/platform/groups", {
      body: { groups: [{ name: treeName, description: treeName }] },
    });
    if (g.status >= 400 || !g.entityId) throw new Error("Group not created; stopping.");
    state.groupId = g.entityId;
    saveState(state);
  }
  if (!state.treeId) {
    const t = await call("create-tree", "POST", "/platform/trees", {
      body: { trees: [{ name: treeName, description: treeName, groupIds: [state.groupId] }] },
    });
    if (t.status >= 400 || !t.entityId) throw new Error("Tree not created; stopping.");
    state.treeId = t.entityId;
    saveState(state);
  }
  let linked = false;
  for (let i = 0; i < 8 && !linked; i++) {
    const g = await call("group-read", "GET", `/platform/groups/${state.groupId}`);
    linked = (g.json?.groups?.[0]?.treeIds ?? []).includes(state.treeId);
    if (!linked) await sleep(2500);
  }
  console.log(`tree ${state.treeId} linked to group ${state.groupId}: ${linked}`);
  const tree = await call("tree-read", "GET", `/platform/trees/${state.treeId}`);
  console.log(`tree as created: ${JSON.stringify(tree.json?.trees?.[0] ?? null)}`);
  if (!linked) throw new Error("The tree never linked to its group: run `cleanup` and start again.");
  await listGroups();
}

/** READ-ONLY: the groups list, every field of every entry. */
async function listGroups(): Promise<void> {
  const list = await call("groups-list", "GET", "/platform/groups");
  console.log(`groups list: ${list.status}; top-level keys ${Object.keys(list.json ?? {}).join(",")}`);
  for (const g of list.json?.groups ?? []) {
    console.log(`  group: ${JSON.stringify(g)}`);
  }
  const state = loadState();
  if (state.groupId) {
    const one = await call("group-one", "GET", `/platform/groups/${state.groupId}`);
    console.log(`one group read: ${JSON.stringify(one.json?.groups?.[0] ?? null)}`);
  }
  if (state.treeId) {
    const tree = await call("tree-one", "GET", `/platform/trees/${state.treeId}`);
    console.log(`the tree: ${JSON.stringify(tree.json?.trees?.[0] ?? null)}`);
  }
}

/** READ-ONLY: the bulk read with N ids, the tree's own ids repeated, under the tree selected. */
async function bulk(): Promise<void> {
  const state = loadState();
  const own = Object.values(state.persons);
  if (own.length === 0) throw new Error("No people recorded: run a phase that creates some first.");
  await ensureOurs(state);
  try {
    for (const n of [own.length, 10, 25, 50, 100, 200, 400]) {
      const ids = Array.from({ length: n }, (_, i) => own[i % own.length]);
      const a = await call(`bulk-${n}`, "GET", `/platform/tree/persons?pids=${ids.join(",")}`);
      console.log(`bulk read of ${n} ids (${new Set(ids).size} distinct): ${a.status}; persons ${(a.json?.persons ?? []).length}${a.warning ? `; warning ${a.warning.slice(0, 160)}` : ""}`);
    }
  } finally {
    await backToFamilyTree();
  }
}

/** The father linked to a Family Tree person (`tree-person-references`), for `dev/try-user-tree-read.ts`. */
async function link(): Promise<void> {
  const state = loadState();
  const father = state.persons.father;
  if (!father) throw new Error("No father recorded: run `probe-user-tree-review.ts build` first.");
  const ftPerson = process.argv[3] || "KNDX-MKG";
  await call("link", "POST", `/platform/tree/persons/${father}`, {
    body: { persons: [{ id: father, "tree-person-references": [{ treePerson: { resourceId: ftPerson } }] }] },
  });
  const p = (await call("link-read", "GET", `/platform/tree/persons/${father}`)).json?.persons?.[0];
  console.log(`father ${father} links: ${JSON.stringify((p?.["tree-person-references"] ?? []).map((r: any) => r.treePerson?.resourceId))}`);
}

/** READ-ONLY: the tree's change list, its first page, its next link, and a timestamp. */
async function changes(): Promise<void> {
  const state = loadState();
  if (!state.treeId) throw new Error("No probe tree recorded: run `setup` first.");
  const base = `/platform/trees/${state.treeId}/changes`;
  const first = await call("changes", "GET", base, { media: "application/json" });
  const entries = (first.json?.entries ?? []) as any[];
  const stamp = (e: any) => e?.updated ?? e?.published ?? null;
  console.log(`changes: ${first.status}; ${entries.length} entries; keys ${JSON.stringify(Object.keys(entries[0] ?? {}))}; links ${JSON.stringify(Object.keys(first.json?.links ?? {}))}`);
  console.log(`first entry: ${JSON.stringify(entries[0] ?? null).slice(0, 800)}`);
  console.log(`stamps: ${JSON.stringify(entries.map(stamp))}`);
  const tail = (u: unknown) => (u ? String(u).split("/").pop() : undefined);
  for (const e of entries) {
    const info = (e.changeInfo ?? []).map((c: any) => [tail(c.objectType), tail(c.operation), tail(c.objectModifier), c.resulting?.resourceId ?? null]);
    const gx = e.content?.gedcomx ?? {};
    const shape = Object.fromEntries(Object.entries(gx).map(([k, v]) => [k, Array.isArray(v) ? v.map((x: any) => x.id) : typeof v]));
    console.log(`  ${e.updated} ${e.title} ${JSON.stringify(info)} ${JSON.stringify(shape)}`);
  }
  if (entries.length > 1) {
    const mid = stamp(entries[Math.floor(entries.length / 2)]);
    for (const [step, q] of [["changes-ts", `?timestamp=${mid}`], ["changes-count", "?count=2"]] as const) {
      const a = await call(step, "GET", base + q, { media: "application/json" });
      console.log(`${step} ${q}: ${a.status}; stamps ${JSON.stringify(((a.json?.entries ?? []) as any[]).map(stamp))}; links ${JSON.stringify(Object.keys(a.json?.links ?? {}))}`);
    }
  }
}

async function people(): Promise<void> {
  const state = loadState();
  await ensureOurs(state);

  const father = await createPerson(
    state,
    "father",
    person("Zzprobe Alpha", "Aitestperson", "Male", [
      fact("Birth", "3 Feb 1801", "Boston, Suffolk, Massachusetts, United States"),
      fact("Death", "1870", "Boston, Suffolk, Massachusetts, United States"),
      fact("Residence", "1850", "Boston, Suffolk, Massachusetts, United States"),
      fact("data:,Will", "12 Mar 1869", "Boston, Suffolk, Massachusetts, United States", "left the farm to his son"),
    ]),
  );
  const mother = await createPerson(
    state,
    "mother",
    person("Zzprobe Beta", "Aitestperson", "Female", [fact("Birth", "1805"), fact("Death", "1880")]),
  );
  const child = await createPerson(
    state,
    "child",
    person("Zzprobe Gamma", "Aitestperson", "Male", [fact("Birth", "1830"), fact("Death", "1899")]),
  );
  await createPerson(
    state,
    "duplicate",
    person("Zzprobe Alpha", "Aitestperson", "Male", [
      fact("Birth", "1801", "Boston, Massachusetts"),
      fact("Burial", "1870", "Boston, Massachusetts"),
    ]),
  );
  await createPerson(state, "spare", person("Zzprobe Delta", "Aitestperson", "Female", [fact("Birth", "1832")]));
  console.log(`people: ${JSON.stringify(state.persons)}`);
  if (!father || !mother || !child) throw new Error("A person was not created; stopping before relationships.");

  // Where did they land? Each read is by id, then the tree's own list, then a bulk read.
  const one = await call("read-father", "GET", `/platform/tree/persons/${father}`);
  const p = one.json?.persons?.[0];
  console.log(`father reads back: living=${p?.living} facts=${JSON.stringify((p?.facts ?? []).map((f: any) => [f.id, f.type, f.date?.original, f.date?.formal, f.place?.original, f.value]))}`);
  console.log(`father identifiers: ${JSON.stringify(p?.identifiers ?? null)} links: ${Object.keys(p?.links ?? {}).join(",")}`);
  await call("tree-persons-fs", "GET", `/platform/trees/${state.treeId}/persons`);
  await call("tree-persons-gx", "GET", `/platform/trees/${state.treeId}/persons`, { media: GX });
  await call("tree-persons-json", "GET", `/platform/trees/${state.treeId}/persons`, { media: "application/json" });
  const bulk = await call("bulk-read", "GET", `/platform/tree/persons?pids=${Object.values(state.persons).join(",")}`);
  console.log(`bulk read persons: ${(bulk.json?.persons ?? []).length}; top-level keys: ${Object.keys(bulk.json ?? {}).join(",")}`);

  if (!state.couples.parents) {
    const c = await call("couple", "POST", "/platform/tree/relationships", {
      body: {
        relationships: [
          {
            type: GXT + "Couple",
            person1: { resource: father },
            person2: { resource: mother },
            facts: [fact("Marriage", "1828", "Boston, Suffolk, Massachusetts, United States")],
          },
        ],
      },
    });
    if (c.status < 400 && c.entityId) state.couples.parents = c.entityId;
    saveState(state);
  }
  if (!state.parents.child) {
    const r = await call("child-one-parent", "POST", "/platform/tree/relationships", {
      body: { childAndParentsRelationships: [{ child: { resource: child }, parent1: { resource: father } }] },
    });
    if (r.status < 400 && r.entityId) state.parents.child = r.entityId;
    saveState(state);
  }

  if (!state.notes.father) {
    const n = await call("note", "POST", `/platform/tree/persons/${father}/notes`, {
      media: GX,
      body: { persons: [{ notes: [{ subject: "Parents: candidates", text: "Probe note. Two candidate fathers; one ruled out." }] }] },
    });
    const listed = await call("notes-read", "GET", `/platform/tree/persons/${father}/notes`, { media: GX });
    const notes = listed.json?.persons?.[0]?.notes ?? [];
    console.log(`notes read back: ${JSON.stringify(notes)}`);
    const id = n.entityId ?? notes[0]?.id;
    if (id) state.notes.father = id;
    saveState(state);
  }

  if (state.sources.length === 0) {
    const s = await call("source-create", "POST", "/platform/sources/descriptions", {
      media: GX,
      body: {
        sourceDescriptions: [
          {
            about: "https://www.familysearch.org/ark:/61903/1:1:QVS9-DHDB",
            titles: [{ value: "Probe source: a census record" }],
            citations: [{ value: "Probe citation text, 1850 census, Boston." }],
          },
        ],
      },
    });
    if (s.status < 400 && s.entityId) {
      state.sources.push(s.entityId);
      saveState(state);
      await call("source-attach", "POST", `/platform/tree/persons/${father}`, {
        media: GX,
        body: { persons: [{ sources: [{ description: `${API}/platform/sources/descriptions/${s.entityId}` }] }] },
      });
      const back = await call("sources-read", "GET", `/platform/tree/persons/${father}/sources`, { media: GX });
      console.log(`sources on father: ${JSON.stringify((back.json?.sourceDescriptions ?? []).map((d: any) => [d.id, d.about, d.titles?.[0]?.value, d.citations?.[0]?.value]))}`);
      console.log(`source refs on father: ${JSON.stringify(back.json?.persons?.[0]?.sources ?? null)}`);
    }
  }
  await backToFamilyTree();
}

async function cleanup(): Promise<void> {
  const state = loadState();
  for (const sid of state.sources) {
    await call("source-delete", "DELETE", `/platform/sources/descriptions/${sid}`, { media: GX, reason: "probe cleanup" });
  }
  if (state.groupId) {
    let status = 0;
    for (let i = 0; i < 4; i++) {
      status = (await call("group-delete", "DELETE", `/platform/groups/${state.groupId}`, { reason: "probe cleanup" })).status;
      if (status !== 423) break;
      await sleep(20_000);
    }
    console.log(`group delete answered ${status}`);
  }
  if (state.treeId) {
    const t = await call("tree-after", "GET", `/platform/trees/${state.treeId}`);
    if (t.status !== 410 && t.status !== 404) {
      await call("tree-delete", "DELETE", `/platform/trees/${state.treeId}`, { reason: "probe cleanup" });
      await call("tree-after-2", "GET", `/platform/trees/${state.treeId}`);
    }
  }
  for (const [key, pid] of Object.entries(state.persons)) {
    const p = await call(`person-after:${key}`, "GET", `/platform/tree/persons/${pid}`);
    console.log(`person ${key} ${pid} after cleanup: ${p.status}`);
  }
  await backToFamilyTree();
  const groups = await call("groups-after", "GET", "/platform/groups");
  console.log(`groups after: ${groups.status === 204 ? 0 : (groups.json?.groups ?? []).length}`);
}

/** READ-ONLY, a minute after `cleanup`: are the people, the tree and the group really gone? */
async function after(): Promise<void> {
  const state = loadState();
  for (const [key, pid] of Object.entries(state.persons)) {
    const a = await call(`after:${key}`, "GET", `/platform/tree/persons/${pid}`);
    const p = a.json?.persons?.[0];
    console.log(`${key} ${pid}: ${a.status}${p ? ` name=${p.display?.name} facts=${(p.facts ?? []).length}` : ""}`);
  }
  if (state.treeId) await call("after:tree", "GET", `/platform/trees/${state.treeId}`);
  if (state.treeId) await call("after:tree-list", "GET", `/platform/trees/${state.treeId}/persons`, { media: "application/json" });
  const groups = await call("after:groups", "GET", "/platform/groups");
  console.log(`groups: ${groups.status === 204 ? 0 : (groups.json?.groups ?? []).length}; current tree: ${await currentTree()}`);
}

/**
 * A couple whose other facts are notes (spec, "Relationships"): two people, a couple
 * with a Marriage, an Engagement note in the save's layout and a plain note; the
 * notes read back raw, then through user_tree_read.
 */
async function coupleNotes(): Promise<void> {
  const state = loadState();
  try {
    const husband = await createPerson(state, "husband", person("Zzprobe Eta", "Aitestperson", "Male", [fact("Birth", "1800")]));
    const wife = await createPerson(state, "wife", person("Zzprobe Theta", "Aitestperson", "Female", [fact("Birth", "1804")]));
    if (!husband || !wife) throw new Error("People not created; stopping.");
    if (!state.couples.notes) {
      const c = await call("couple", "POST", "/platform/tree/relationships", {
        body: {
          relationships: [
            {
              type: GXT + "Couple",
              person1: { resource: husband },
              person2: { resource: wife },
              facts: [fact("Marriage", "1828", "Boston, Suffolk, Massachusetts, United States")],
            },
          ],
        },
      });
      if (c.status >= 400 || !c.entityId) throw new Error(`Couple not created (${c.status}); stopping.`);
      state.couples.notes = c.entityId;
      saveState(state);
    }
    const crid = state.couples.notes;
    const notes = [
      { key: "engagement", subject: "Engagement", text: "Date: 1827\nPlace: Salem\nStandard place: Salem, Essex, Massachusetts, United States\nAnnounced in church" },
      { key: "plain", subject: "Separation", text: "Lived apart after 1850, per the 1850 census." },
    ];
    for (const n of notes) {
      if (state.notes[n.key]) continue;
      const a = await call(`couple-note:${n.key}`, "POST", `/platform/tree/couple-relationships/${crid}/notes`, {
        media: GX,
        body: { relationships: [{ notes: [{ subject: n.subject, text: n.text }] }] },
      });
      if (a.status < 400 && a.entityId) state.notes[n.key] = a.entityId;
      saveState(state);
    }
    const read = await call("couple-notes-read", "GET", `/platform/tree/couple-relationships/${crid}/notes`, { media: GX });
    console.log(`couple notes read: ${read.status}; top-level keys ${Object.keys(read.json ?? {}).join(",")}`);
    console.log(JSON.stringify(read.json?.relationships?.map((r: any) => ({ id: r.id, notes: r.notes })) ?? read.json, null, 2));
  } finally {
    await backToFamilyTree();
  }
  const { userTreeReadTool } = await import("../src/tools/user-tree-read.js");
  const out = await userTreeReadTool({ personIds: [state.persons.husband] }, LOCAL);
  console.log(`user_tree_read couple: ${JSON.stringify(out.relationships.find((r) => r.type === "Couple"), null, 2)}`);
  console.log(`current tree after the read: ${await currentTree()}`);
}

const PHASES: Record<string, () => Promise<void>> = {
  setup,
  groups: listGroups,
  bulk,
  changes,
  link,
  people,
  couplenotes: coupleNotes,
  cleanup,
  after,
};

async function main(): Promise<void> {
  const phase = process.argv[2] ?? "";
  const run = PHASES[phase];
  if (!run) {
    console.error(`Usage: probe-user-tree.ts ${Object.keys(PHASES).join("|")}`);
    process.exitCode = 2;
    return;
  }
  try {
    await run();
  } catch (e) {
    console.error(`STOPPED: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && process.argv[1].endsWith("probe-user-tree.ts")) void main();
