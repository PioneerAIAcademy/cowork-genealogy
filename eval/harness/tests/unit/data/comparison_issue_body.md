**Run order:** Browser arm first
**Model:** Opus 5.5
**FamilySearch person:** LZZ9-YL3

How to run it: [Comparison testing guide](https://github.com/PioneerAIAcademy/cowork-genealogy/blob/main/docs/comparison-testing-guide.md), "Running a test".

### Research question
Did Francis Maria Fisher of Hobart, Tasmania (b. 1871) marry Alfred George Holding, and if so when?

### Opening prompt
Paste this into both arms:

```text
Research question: Did Francis Maria Fisher of Hobart, Tasmania (b. 1871) marry Alfred George Holding, and if so when? The person is FamilySearch person LZZ9-YL3.
Research this question and write your conclusion to conclusion.md in this folder, with the evidence for it and a full citation for each source.
Do not change anything in Family Tree.
```

Then add one line for the arm you are running:

- Browser arm: `Use the browser for all research.`
- MCP arm: `Use the Genealogy Research tools for FamilySearch and the browser only for other websites.`

### Results (fill in after both runs)
| | Browser arm | MCP arm |
| --- | --- | --- |
| Findings met (of 1) | | |
| Wrong conclusions | | |
| Citation quality (1-3) | | |
| Minutes from start to finish | | |
| Usage used (the figure at the end less the figure at the start) | | |
| Times I had to step in, and why | | |
| Stopped before Claude finished (why) | | |
| FamilySearch.org pages opened in Chrome | not counted | |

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

MCP arm (attach its conclusion.md and closing.md):

Put one outcome label on the issue.

<details><summary>Answer key: open only after both runs</summary>

**Should find**
1. Francis (Frances) Maria Fisher married Alfred George Holding on 23 February 1895 at Hobart, Tasmania, Australia. He was born about 1871.
   Records: Tasmanian civil registration of the marriage of Alfred George Holding and Frances Maria Fisher, 23 February 1895, Hobart https://www.familysearch.org/ark:/61903/1:1:Q279-HRRC; birth registration of Frances Maria Holding, 2 November 1897, Hobart, naming father Alfred George Holding and mother Frances Maria Fisher https://www.familysearch.org/ark:/61903/1:1:Q27M-D67V

</details>
