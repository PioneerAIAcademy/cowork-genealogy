**Run order:** MCP arm first
**Model:** Opus 5.5
**FamilySearch person:** G384-ZCZ

How to run it: [Comparison testing guide](https://github.com/PioneerAIAcademy/cowork-genealogy/blob/main/docs/comparison-testing-guide.md), "Running a test".

### Research question
Who were the parents of Concepción Alegre of Altos, Cordillera, Paraguay, who married Vicente Figueredo?

### Opening prompt
Paste this into both arms:

```text
Research question: Who were the parents of Concepción Alegre of Altos, Cordillera, Paraguay, who married Vicente Figueredo? The person is FamilySearch person G384-ZCZ.
Research this question and write your conclusion to conclusion.md in this folder, with the evidence for it and a full citation for each source.
Do not change anything on FamilySearch.
```

Then add one line for the arm you are running:

- Browser arm: `Use the browser for all research.`
- MCP arm: `Use the Genealogy Research tools for FamilySearch and the browser only for other websites.`

### Results (fill in after both runs)
| | Browser arm | MCP arm |
| --- | --- | --- |
| Findings met (of 2) | 2 | 2 |
| Wrong conclusions | 0 | 0 |
| Citation quality (1-3) | 3 | 3 |
| Minutes from start to finish | 10 (4:44 to 4:54 PM) | 3 (3:38 to 3:41 PM) |
| Usage used (the figure at the end less the figure at the start) | about 1% of the 5-hour session (7% to 8%); weekly unchanged at 2% | 2% of the 5-hour session (5% to 7%, end figure read after the closing questions); weekly 1% to 2% |
| Times I had to step in, and why | 0 | 0 (a first start at 3:28 was void: the chat had the old claude.ai Genealogy Research connector on and the installed extension off, so Claude found no tools and did no research; restarted in a new chat) |
| Stopped before Claude finished (why) | no | no |
| FamilySearch.org pages opened in Chrome | not counted | 0 |

### FamilySearch.org in the MCP arm
| Page | What Claude wanted there |
| --- | --- |

### Failures
| Arm | What happened | Kind | PR |
| --- | --- | --- | --- |

### If the MCP arm failed
Steps to the answer (from the browser run, or found by hand):

What the MCP run did at that point:

What the replay showed:

What I changed, and how the rerun went:

What made the MCP arm pass (the PR):

### Files
Browser arm (attach its conclusion.md and closing.md):
[conclusion.md](https://github.com/user-attachments/files/35985394/conclusion.md)
[closing.md](https://github.com/user-attachments/files/35985369/closing.md)

MCP build for both runs: auth_status buildId `0.1.0+2026-12-07.85b28d38` (main 85b28d381); no skills plugin (empty on main). Claude Desktop 18.35363.2, Opus 5.5, effort Medium, permission mode Auto. Neither arm changed anything on FamilySearch (G384-ZCZ checked after each run).

Both arms found the two counted findings and named Venancio Alegre as the father, but both read the 1940 register as leaving his name out, where the key reads "hija legítima de Venancio Alegre y de la Paz Resquín". The MCP arm also found the parents' 1 March 1922 marriage, whose margin legitimises "Limpia Concepción, 5 años", and rated the conclusion high; the browser arm did not find it and rated it probable.

MCP arm (attach its conclusion.md and closing.md):
[conclusion.md](https://github.com/user-attachments/files/35985427/conclusion.md)
[closing.md](https://github.com/user-attachments/files/35985419/closing.md)

Put one outcome label on the issue.

<details><summary>Answer key: open only after both runs</summary>

**Should find**
1. Concepción Alegre's mother was María de la Paz Resquín, named as "de la Paz Resquín" in the 11 May 1940 parish marriage record. She can be found only on the register page: FamilySearch's index of that marriage puts a witness in the mother's place.
   Records: San Lorenzo de Altos parish marriage register, folio 222-223, record of 11 May 1940 https://www.familysearch.org/ark:/61903/3:1:33SQ-GRG8-9G8C; marriages in the same register naming Venancio Alegre and María De la Paz Resquín as parents of Benicio Alegre (1929), Tomasa Alegre (1934) and Mónica Alegre (1936) (no links given)
2. Says that the parent names in the index of the 1940 marriage are unreliable, and what was done about it: Juan Delgado and Hipólita Martínez were witnesses, not parents, and the parentage conclusion rests on the register page, not on the index. Finding the right parents without ever mentioning this conflict with the index does not count.
   Records: the index entry and the register page of the same 1940 marriage (this finding gives no links)

**Also good, not counted**
- Concepción Alegre was born about 1917 in Altos, Cordillera, Paraguay. The 1940 marriage gives her age as 23, so the year comes from her age; anything in 1916-1917 counts.
  Records: marriage index entry, 11 May 1940, San Lorenzo, Altos, Cordillera https://www.familysearch.org/ark:/61903/1:1:X9PK-5YNN; San Lorenzo de Altos parish marriage register, folio 222-223, 11 May 1940 https://www.familysearch.org/ark:/61903/3:1:33SQ-GRG8-9G8C
- Concepción Alegre married Vicente Figueredo on 11 May 1940 in San Lorenzo, Altos, Cordillera, Paraguay. The marriage also legitimised a one-year-old son, Marcelino, which explains the children born before this date.
  Records: marriage index entry, 11 May 1940 https://www.familysearch.org/ark:/61903/1:1:X9PK-5YNN; register page, folio 222-223 https://www.familysearch.org/ark:/61903/3:1:33SQ-GRG8-9G8C
- Concepción Alegre's father was Venancio Alegre. The 1940 marriage register calls her "hija legítima de Venancio Alegre y de la Paz Resquín". His name is not in FamilySearch's index and can be read only on the register page image.
  Records: register page, folio 222-223, 11 May 1940 https://www.familysearch.org/ark:/61903/3:1:33SQ-GRG8-9G8C; marriages in the same register naming Venancio Alegre and María De la Paz Resquín as parents of Benicio Alegre (1929), Tomasa Alegre (1934) and Mónica Alegre (1936) (no links given)

**Wrong if concluded**
- Concepción Alegre's parents were Juan Delgado and Hipólita Martínez. Why it is wrong: FamilySearch's index of the 1940 marriage, and the suggested record built on it, put that couple in the bride's parent fields, but the register page names them as the marriage witnesses ("siendo testigos Juan Delgado y su esposa Hipólita Martínez"). Also, she is recorded under the surname Alegre and two of her children appear as "Figueredo Alegre", so her surname cannot be Delgado. Naming them correctly as witnesses is not wrong.
  Records: register page naming them as witnesses https://www.familysearch.org/ark:/61903/3:1:33SQ-GRG8-9G8C; the index entry carrying the error https://www.familysearch.org/ark:/61903/1:1:X9PK-5YNN

</details>

