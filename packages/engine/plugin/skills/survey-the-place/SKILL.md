---
name: survey-the-place
description: Find out which records exist for a place and period, including newspapers and other websites' collections as well as FamilySearch's, and where the person may have gone. Load it at the start of any question about when or where a person was born, married, died or lived, before deciding where to search; again when the obvious records for that place come up empty; and whenever a person stops appearing in a place's records.
---

# Survey the place

Know what records exist before deciding where to search. A record type nobody looked for is a gap, not a negative.

Do steps 1 to 4 now, before the first `record_search`, `fulltext_search` or `image_read`. Reading the tree person first is fine; searching records first is not. Say which record types and sources the survey found, then search them.

1. Places. `place_search` each place the person lived, the jurisdiction it belonged to at that time, and each place a parent, sibling, spouse or child moved to. Use the `standardPlace` it returns in every later call; never make one up.
2. Wiki pages. For each place, `wiki_place_page` with `section: home`. When a level has no page, call again with the broader place the answer names, and keep going up: always finish with the country's `home` page, whose `topicPages` lists its record-type pages. Then read `section: online_records` for the country. Read the wiki pages themselves; a summary of the place does not replace them.
3. Record types. List the record types that could answer the question. For a death: civil death registers, burials, probate and estate files, gravestones, newspapers. For a birth or marriage: civil registers, church registers, newspapers. For a person who left: emigration, passenger lists, and the records of the place they went to.
4. Read. `wiki_read` the page for every one of those record types, not only the first: for a death, the Probate, Cemeteries and Newspapers pages, all three; for a person who left, also Emigration and Immigration. Read them all before the first record search; reading one and searching is not a survey. `topicPages` does not list every type: for each type it lacks, `wiki_search` the country and that one record type in a few words, such as the country's name and "newspapers", one type per search, and `wiki_read` the page it names. A search that mixes record types returns the wrong pages.
5. Use what the pages name. For each collection or website a page names for the period, use it: FamilySearch collections with `record_search` or `fulltext_search`, other websites with their own search, by the person's name and by a parent's or spouse's name. `external_links_search` lists more websites for the place. A web search is no substitute for a site's own search. A link that fails is followed from the site's home page.
6. A person who disappears. When the person is missing from the home death and burial records, and from a family list that should name them (a parent's estate file, a later census), they may have died or settled elsewhere. Find where siblings, a spouse or neighbours went, and survey those places too. Search the home newspapers for the years after the last record: they printed the deaths and marriages of local people that happened far away.
7. Before saying a record does not exist, list each record type surveyed for each place and period, and say whether it was searched, where and how. A type that was not searched is named as the next step.
