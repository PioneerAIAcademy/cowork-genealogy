---
name: search-images
description: Read a register's page images page by page. Load it when a record set exists only as images, and also when the answer depends on what a register does NOT hold, even if it is indexed - whether a couple had any other child, whether a person has no baptism, marriage or burial in a parish, whether a family is complete, or any conclusion that rests on an index search finding nothing. The index can miss or misread entries, and the register itself can have missing pages, damaged leaves or gaps in filming that no index search reveals.
---

# Search images

An index search that finds nothing says only what the index holds. When the answer depends on an absence, read the register itself for the window the question covers.

1. Find the volume. Take its image group from a record you already found in that register (the record's image), or call `volume_search` for the place and the years. Call `image_search` once for that group to get its image ids and count.
2. Find the window. Read one page near where the first date should fall with `image_read`, look at the dates written on it, and step forward or back until you reach the start of the window. Registers run in date order, so a few reads find it.
3. Read every page in the window, in order, with `image_read`. Crop when the writing is small or faint. For each entry, note the type, date, the person and the parents or spouse. Look for the family by both surnames and every spelling the clerk may have used, not only the indexed spelling.
4. Note every break in the register as you go: a jump in dates of more than a few weeks where the parish was recording steadily, a missing month or year, a damaged, faded or unreadable page, a change of volume or the end of a film, a page out of order. A break is a finding.
5. Compare what you read with the index. Call `image_index` on a page when an entry you read has no indexed record, or is indexed under a different name or date. Treat a misreading in the index as an index error; cite the page image for the reading you rely on.
6. Report what the pages show:
   - every entry for the family in the window, each cited by its image id or link;
   - the pages you read and any you could not read, with the tool's error;
   - each break you found, with its dates, and what it leaves open - for example, a child born in a missing month cannot be ruled out.
   State the conclusion only as far as the pages read support it. "No further child in the pages read" is a finding; "no further child" is not, while a break remains.
