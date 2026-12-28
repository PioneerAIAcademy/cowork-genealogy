# Catalog: the MCP tools

Every MCP tool the project ships, with what each does. For what the product
does and how to install it, start at the [README](../README.md).

The tools ship in one server: the **MCP server**
(`packages/engine/mcp-server/`), a TypeScript MCP server packaged as a Claude
Desktop Extension (`.mcpb`) and served as the `Genealogy Research` connector.
It wraps the genealogy and reference APIs as MCP tools: each call reads from
FamilySearch or another service and returns the answer, and Claude does the
reasoning. Six of them (`user_tree_*`) also keep the research in a tree of the
researcher's own, a FamilySearch user tree named `AI Research`: four write to
it, and none writes to Family Tree. An optional skills plugin is built separately (see
"Skills" below).

The old research stack (the project and writer tools, and the plugin's agents
and hooks) lives only at the `old-server` tag ([old-server.md](old-server.md)).

## MCP tools

The MCP server exposes 44 tools, the same list on every surface. One more is
built and tested but hidden (below).

### FamilySearch records and places

| Tool | Purpose | Auth |
|------|---------|------|
| `place_search` | FamilySearch place data + Wikipedia enrichment | None |
| `place_search_all` | Like `place_search`, but expands each match to every jurisdiction the place has belonged to over time — for boundary or parent-jurisdiction changes across a research period | None |
| `collections_search` | Lists FamilySearch record collections for a place (returns the derived `scope`); optional `startYear`/`endYear` filter | OAuth |
| `catalog_search` | Searches the FamilySearch **Catalog** — microfilm, books, manuscripts and finding aids — and hydrates the first hits it returns with holdings detail: where the originals are held, and an `imageGroupNumber` for `image_search`/`fulltext_search` where one was filmed. Without `keywords` the Catalog returns hits in title order (numbers first, then A–Z); `keywords` ranks them by relevance. Also opens one entry by its id or a pasted Catalog link (`catalogId`). A different index from `collections_search` | OAuth |
| `record_search` | FamilySearch historical-record search for a person; with `summary`, a free survey of how many matching records each collection and record type holds | OAuth |
| `record_read` | Fetch a FamilySearch historical record by its record-persona ARK (`1:1:`, i.e. `record_search`'s `recordId`), its bare entity ID, or its record ARK (`1:2:`, i.e. `recordArk` or a tree source's `url`); an image ARK is refused. Returns every persona on the record as compacted simplified GEDCOMX (`citation` and `recordUrl` in place of sources, no name/fact/relationship ids, large households capped with stubs and `personsOmitted`), the page's `imageArk` for `image_read` when it has one (else `imageGroupNumber` or `externalImageUrl`), `birthRanges`, the birth years each persona's stated age implies, `parentBirthplaces`, each persona's parents' birthplaces as indexed, `familyCounts`, each persona's years married, children and living children as indexed, and `sourceLocator`, the publication, roll, sheet, volume, page or registration quarter a citation names, when indexed | OAuth |
| `image_index` | Lists the records FamilySearch has indexed on one page image (its `3:1:` ARK or viewer URL), reading each record for the persona arks and names on it; capped per call with `nextOffset`, and marked unordered (`ordered: false`) because the list's order is not verified as the page's line order | OAuth |
| `person_search` | FamilySearch Family Tree search for a person — ranked candidate tree persons to pick and research (chains into `person_read`) | OAuth |
| `fulltext_search` | Full-text search of FS AI-transcribed document images — finds non-principal mentions (witnesses, neighbors, heirs) | OAuth |
| `image_search` | Counts the images in one image group (digitized volume) given its image group number and returns their ids as ranges — feeds `image_read`. With `item` / `itemImage` on a bare film number, resolves a "DGS 004528134, Item 5, Image 10" citation to its image ID. (Place + year-range volume discovery lives in `volume_search`.) | OAuth |
| `same_person` | Asks FamilySearch (or the matcher service, when `config.json`'s `matcher` is `service`) whether two records describe the same person: a 0–1 `score`. Takes two simplified-GedcomX documents (`gedcomx1`, `gedcomx2`, each a `record_read` answer passed through) and the person to compare in each (`primaryId1`, `primaryId2`). With `matchRelatives: true` it matches the two people's parents, spouses and children instead, returning a `matches` list | OAuth |
| `person_record_matches` | Historical-record matches for a tree person (accepted/pending/rejected; a pending match only at confidence 4 or 5) | OAuth |
| `record_person_matches` | Tree-person matches for a historical record persona | OAuth |
| `person_person_matches` | Possible-duplicate tree-person matches for a tree person | OAuth |
| `record_record_matches` | Other historical records describing the same individual | OAuth |
| `person_read` | FamilySearch Family Tree person data — relatives (including **siblings**, fetched via each parent) and the subject's attached sources (relatives carry only names and vital facts and no sources, and a source with a record link carries the link but no citation, which `record_read` returns), and for a non-living subject their source-style **memories** (scanned wills, certificates, obituaries) as a title and links, with no text (`image_read` shows one). When the tree has lost the subject (no spouse, child or dated death), `familySearches` lists ready `fulltext_search` queries pairing the family surname, in every spelling its siblings used, with a sister's married surname, and each parent's plain name with the family's last town (and the birth country when the family moved on). For a non-living subject, `removedFromTree` lists the relatives detached from them and the sources removed, from Family Tree's change log, each with its date and the reason given | OAuth |
| `tree_gaps` | Survey a FamilySearch tree for holes it likely has records for (parents missing before a line ends, couples with no children, gaps between births, a wife with no surname, a person with no birth date or place, a deceased adult with no spouse or death date) across up to 8 generations of ancestors and 4 of descendants; returns the holes with a search year range, place, one single-fact research `question` per hole, collection coverage (with census years and place level) and `pendingHints` (how many of FamilySearch's pending record hints are about the event the hole is missing, read from the collection title, with a census counted only if taken in the hole's window), holes with a fitting hint first, never the tree; living people never carry a hole; refuses a saved person's id (give their Family Tree id) | OAuth |
| `person_ancestors` | FamilySearch Family Tree pedigree — a person (or, when no ID is given, the logged-in user) plus up to N generations of ancestors, each tagged with its Ahnentafel (ascendancy) number; relationships are endpoint-closed, and `notes[]` reports any edge dropped for naming a person not returned; refuses a saved person's id (give their Family Tree id) | OAuth |
| `source_attachments` | Check whether source ARKs are already attached to tree persons | OAuth |
| `user_tree_find` | Find people in the researcher's own `AI Research` tree (what earlier conversations saved, not Family Tree) by name, Family Tree id, birth year or place, or with no arguments the people changed most recently: up to 25 rows with parents and spouses, `truncated`, and `treeExists: false` when nothing has been saved. Writes nothing; creates no tree | OAuth |
| `user_tree_read` | Read 1 to 5 people of the researcher's own `AI Research` tree in full, by their id or the Family Tree id they were copied from: the id of every fact, name and note, the sources that support each fact and name, the person's notes, and `family_tree_id`; a couple's facts include those saved as notes on it; relatives carry names and vital facts. Held to 40,000 characters: people left out are listed in `notRead`, a person whose notes are too long gets them by title with a `warning`, and `noteIds` reads up to 3 notes in full. Writes nothing | OAuth |
| `user_tree_copy` | Copy 1 to 5 Family Tree people into the researcher's own `AI Research` tree: names, sex and birth, christening, death and burial facts (no sources), each linked to its Family Tree id, plus the Family Tree relationships among the people copied or already in the tree; a living person is copied too, hidden from everyone but the researcher, and someone already copied is left unchanged. Makes and un-hides the tree on first use (`treeCreated`) | OAuth |
| `user_tree_save` | Add to or change the researcher's own `AI Research` tree: people, names, facts, relationships and the sources that support each, and removals. Never writes to Family Tree; refuses a Family Tree id. Makes and un-hides the tree on first use (`treeCreated`) | OAuth |
| `user_tree_note` | Open, change or delete a research note on a person in the researcher's own `AI Research` tree, a few lines at a time: one note per research question, with its conclusion, conflicts, candidates, people ruled out, searches and next steps | OAuth |
| `user_tree_merge` | Merge two people of the researcher's own `AI Research` tree who are the same person, keeping `keep`'s value where they disagree and listing the duplicate's facts not carried; it cannot be undone | OAuth |
| `volume_search` | Search FamilySearch's Records Management Service for digitized volumes (image groups) by place and year range, optionally filtered to one or more `recordTypeGroups` (selecting a group also returns the groups nested beneath it) — returns coverage metadata, `recordSearchablePercent`, and `fulltextSearchable` per volume, plus `imagesViewable: false` on a volume whose images this user cannot view online (kept, possibly viewable at a FamilySearch Center or an affiliate library), 50 volumes a page by default (`pageSize` 1–50). With `summary: true` on the first page it also counts every matching volume by record-type group (browse-only and full-text-only included) and says how many this user cannot view (`notViewable`), and the page defaults to 10 volumes. With `omitSearchable: true` it drops already-searchable volumes out of `results` into one-line entries in `searchableOmitted`, for a caller planning a browse. It also searches the same town filed under another FamilySearch place (an earlier jurisdiction within about 2 km that shares a name, or a district of the same full name at the same spot), named in `alsoSearched`, and lists up to 10 items of the page's films that the page did not return (`otherItemsOnFilm`). With `titleContains` it keeps only volumes whose title names one of the given words (case and accents ignored, a word of 6+ letters also matching one letter off), reading every matching volume, for a census catalogued at the whole country with the parish only in its title. A volume's places, dates and record types are FamilySearch's and can be wrong: check its first images | OAuth |
| `external_links_search` | FS-curated third-party genealogy URLs by place; optional year filter | None |

### FamilySearch Wiki content

| Tool | Purpose | Auth |
|------|---------|------|
| `wiki_search` | Natural-language RAG search of the FS Wiki via a separate `wiki-query-api` server; returns references (page, section, URL) by default, section text with `includeText` | None |
| `wiki_read` | Fetch a specific pre-crawled wiki markdown page | None |
| `wiki_place_page` | A FamilySearch Research Wiki page for a place — `section` is one of `home`, `getting_started`, `online_records`, `research_tips`. `home` resolves the place's own page at any level the wiki has one (country, state or province, county, parish, independent city); the other three exist only for a country or a state/province | None |

### Person checks and utilities

| Tool | Purpose | Auth |
|------|---------|------|
| `person_quality` | FamilySearch's data-quality score for a tree person, as plain-English issues in four categories. `detail: true` adds the disagreements between attached sources: the field, the differing values, and each source's link (the `url` `person_read` returns) | OAuth |
| `convert_calendar` | Convert between Julian/Gregorian, Quaker, and French Republican dates | None |
| `census_children_gap` | From a mother's 1900/1910 US census children-born and children-living counts, work out how many of her children the tree is missing and each one's exact birth window, bounded by the census days | None |
| `build_external_search_url` | Build a pre-filled search URL for a supported external genealogy site (Ancestry, MyHeritage, FindMyPast, FindAGrave, Newspapers.com, Chronicling America, a state/regional digital newspaper archive, the National Archives Catalog, Internet Archive, BillionGraves, Digitalarkivet, Portale Antenati, Library and Archives Canada, American Ancestors, the Italian Genealogy forum, Open Archieven for Dutch records, Geneteka for Polish parish registers, Last Seen (informationwanted.org) for notices placed by people seeking family separated by slavery, or the BLM General Land Office land-patent records) from structured search attributes, or a parish-page link for the Archion and Matricula church-book browse sites, including each site's access classification (free, free-but-bot-protected, or subscription) | None |

### Reference and context

| Tool | Purpose | Auth |
|------|---------|------|
| `wikipedia_search` | Wikipedia article summary lookup | None |
| `place_population` | Historical population data + indexed record counts | None |
| `place_distance` | Distance between two FamilySearch places | None |
| `image_read` | Fetch a FamilySearch page image or a Memory for Claude to read: exactly one of `imageId` (NUMBER_NUMBER, from `image_search`), `ark` (a document-image ARK, resolver URL or resolved distribution URL) or `memoryArtifactUrl` (a Memory's page or file URL, as `person_read` gives it). The whole page comes back shrunk to fit the model's image limits, with its pixel size; `crop` (fractions of the page) returns one part at the highest resolution the limits allow, with the `region` it covers. The answer names the page's own `imageId` and the `previousImageId` and `nextImageId` either side of it on the film, so an entry that runs onto the next page can be followed; `imageCount` (up to 3) returns that many pages from an `imageId` on, in order, in one answer, each smaller than a single read. A PDF Memory comes back as the PDF with its `pageCount`; one over 700,000 bytes comes back as the longest run of pages that fits, chosen with `pages` (`first`, `last`), with the `nextPage` to continue from. A text Memory (a story) comes back as its text; one too long for one answer comes back a part at a time, continued with `offset` from the `nextOffset` it gives | OAuth |
| `person_warnings` | Flags impossible or unlikely facts (death before birth, event after death, implausibly young parent) for a person and their one-hop relatives. Reads the person and their family from FamilySearch's Family Tree, for one person id or up to 50 in one call; one check looks up place coordinates online and is skipped when the lookup fails | OAuth |
| `source_screen` | One verdict per source attached to a FamilySearch person — misattributed, indexing error, contradicts another attachment, weak, fine, or not scored with its reason — Takes a FamilySearch person ID and reads the person, their family and each attached record live. Scores each record against the person minus what only that record supports, and reads the page image only for an attachment the rules already flagged. Read-only: removes nothing | OAuth |
| `get_name_variants` | Look up a given name's alternate forms (nicknames, diminutives, formal forms) from a bundled bidirectional table. Given names only | None |

### Hidden tools

Built, unit-tested and specced, but in `HIDDEN_TOOLS` (`src/tool-schemas.ts`), so no
surface lists it and a call to it is refused as an unknown tool. Taking the name out of
`HIDDEN_TOOLS` and putting its entry back in `manifest.json` restores it.

| Tool | Purpose | Auth |
|------|---------|------|
| `locality_survey` | One call surveys what records exist for a place and period: population, collections, volumes and outside links (the place and its parent below county level), the Catalog, the four wiki place pages and the vital-records page, chosen to fit one answer; each part is its own answer or an error. An optional `question` also searches the wiki for it and puts those sections first | OAuth |

### Auth (FamilySearch OAuth 2.0 + PKCE)

| Tool | Purpose |
|------|---------|
| `login` | On the `.mcpb`: spin up a local callback server, open the browser, exchange the code for tokens. On the connector: answer with the sign-in link, because the connector signs in on its own web page |
| `logout` | On the `.mcpb`: clear the stored FamilySearch tokens. On the connector: answer that signing out happens on the connector's web page |
| `auth_status` | Report current FamilySearch session state |

Claude calls these in response to the user ("log me in", "log me out", "am I
logged in?"). On the `.mcpb`, a tool that finds no live FamilySearch session
answers "Call the login tool to authenticate.", and Claude calls `login`; on the
connector, it answers with the sign-in link.

The `place_population` tool combines data from populstat (234 countries),
gapminder, and FamilySearch indexed birth records. The `wiki_search`
tool runs RAG retrieval over the FamilySearch Wiki. Both call hosted
sidecar APIs (Pop Stats and `wiki-query-api`); the compiled-in defaults point at
a developer's host, publicly reachable through Tailscale Funnel, so every install
reaches it. `wikiApiUrl` and `popStatsUrl` in `~/.familysearch-mcp/config.json`
override them (CLAUDE.md, "External service dependencies").

Tool specs live in `docs/specs/<tool>-tool-spec.md`.

## Skills

`packages/engine/plugin/` is a skills-only plugin (`make plugin`). It ships five
skills, each in `packages/engine/plugin/skills/<skill>/SKILL.md`:

| Skill | What it does |
|-------|--------------|
| **judge-a-match** | Decides whether a person or record a search, hint or tree turns up is really the research subject, or really belongs to the family, before it is accepted, dismissed or cited. |
| **resolve-conflicts** | Settles records or sources that disagree about the same fact: lists each source with who gave the information, opens each one, looks for more, counts the independent ones and explains the value it rejects, before giving one answer or saying the question is unresolved. |
| **search-images** | Reads a register's page images page by page: before reading a register's page images, naming them as a next step, or concluding without reading the pages of a register already found; when a record set exists only as images; and when a conclusion rests on what a register does not hold, which an index search cannot show. |
| **search-records** | How to search FamilySearch's indexed records for a person thoroughly, as the principal and as a parent or spouse in other people's records, and how far to vary names, places, dates and record types before saying nothing exists. |
| **survey-the-place** | Finds out which records exist for a place and period before searching, from the FamilySearch wiki pages for the country and for the state or province, including newspapers and other websites, and surveys the places a person who disappears may have gone. |

A skill is added or improved by the steps in
[comparison-testing-guide.md](comparison-testing-guide.md), "Adding or improving
a skill".
