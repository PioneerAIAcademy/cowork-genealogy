---
name: search-images
description: Read a register's page images page by page. Load it when a record set exists only as images, and also when the answer depends on what a register does NOT hold, even if it is indexed - whether a couple had any other child, whether a person has no baptism, marriage or burial in a parish, whether a family is complete, or any conclusion that rests on an index search finding nothing. The index can miss or misread entries, and the register itself can have missing pages, damaged leaves or gaps in filming that no index search reveals.
---

# Search images

An index search that finds nothing says only what the index holds. When the answer depends on an absence, read the register itself for the window the question covers.

1. Find the thin stretches first, from the index. Call `record_search` with no name, `recordCountry` and the parish as the event's place, and the event's year range (`birthYearFrom` and `birthYearTo` for baptisms, the marriage or death range for those), one year at a time across the window. Compare `totalMatches` from year to year. A year with none, or far fewer than the years around it, marks a likely break in the register.
2. Find the volume. Take its image group from a record you already found in that register (the record's image), or call `volume_search` for the place and the years. Call `image_search` once for that group to get its image ids and count.
3. Go to each thin stretch. Read the page of an indexed entry dated just before it with `image_read`, then follow `nextImageId` page by page until the dates pass the end of the stretch. Read only these pages, and the pages at a jump in dates. Do not read the whole window: read at most 20 pages in all, and if stretches remain unread, say which.
4. On each page, note every entry for the family, by both surnames and every spelling the clerk may have used, and note every break: a jump in dates of more than a few weeks, a missing month, a damaged, faded or unreadable page, a change of volume or the end of a film. Crop when the writing is small or faint. A break is a finding.
5. Compare what you read with the index. Call `image_index` on a page when an entry you read has no indexed record, or is indexed under a different name or date. Treat a misreading in the index as an index error; cite the page image for the reading you rely on.
6. Report what the pages show:
   - every entry for the family in the window, each cited by its image id or link;
   - the pages you read and any you could not read, with the tool's error, and the year counts that sent you there;
   - each break you found, with its dates, and what it leaves open - for example, a child born in a missing month cannot be ruled out.
   State the conclusion only as far as the pages read support it. "No further child in the pages read" is a finding; "no further child" is not, while a break remains.
