# Comparison testing guide

How to set up for the MCP-versus-browser comparison tests, run one, and act on its
result.

## One-time setup

You need Claude Desktop, Google Chrome (not Edge or Brave), your PioneerAIAcademy
Claude account, your FamilySearch account, and the repository on your computer
with Node installed. Allow 30 minutes.

### 1. Remove the earlier beta

Skip any you never had.

- **The plugin.** In Claude Desktop, open Settings, then Plugins. Open the
  Genealogy Research plugin and remove it.
- **The connector.** In Settings, then Plugins, choose the Connectors filter. If
  Genealogy Research is listed, open it and disconnect it. The tests run on your
  own build, and the connector would give Claude a second copy of the same tools.
- **The desktop extension.** Step 3 replaces it.

### 2. Update Claude Desktop

Install the latest version, then restart it.

### 3. Build and install Genealogy Research

Every test runs on your own build of the server and of its skills, made from
`main`.

1. Update your copy of the repository: on `main`, run `git pull`.
2. Build the server: `make mcpb`. On Windows, run `eval\BuildMcpb.bat`.
3. Install it. In Claude Desktop open Settings, then Desktop app, and click
   Manage next to Extensions. If an older Genealogy Research is listed there,
   remove it. Drag `releases/genealogy-mcp.mcpb` onto the page, click Install, and
   confirm. Double-clicking the file opens the same install screen. If Desktop
   app has no Extensions row, tell the lead: the organization has extensions
   turned off.
4. Build the skills: `make plugin`. On Windows, run `eval\BuildPlugin.bat`. Read
   what it prints.
   - It says the plugin is empty: there is nothing to install.
   - It lists skills: in Claude Desktop open Settings, then Plugins. If a
     Genealogy Skills plugin is listed, open it and remove it. Click Browse
     plugins, then Add, then Upload plugin, and pick
     `releases/genealogy-plugin.zip`.
5. Quit Claude Desktop completely and open it again.
6. Allow the tools. Open Settings, then Plugins, then Genealogy Research. Under
   Desktop extensions, click Settings next to Genealogy Research. Under Tool
   permissions, set both **Read-only tools** and **Other tools** to **Always
   allow**. Do this after every install: installing a new build can set some
   tools back, and Claude cannot call a tool that is Blocked.
7. Sign in to FamilySearch. In a new chat send `Call the login tool.` and sign in
   when the browser opens. The first MCP run that saves anything makes a tree
   named AI Research in your FamilySearch account, and every later MCP run adds
   to it. It is public and cannot be hidden again. Do not rename it or edit it: a
   renamed tree is not found, and the next run starts a new one. Delete it only
   when "Deleting your AI Research tree" says to.

Do items 1 to 6 again at the start of each day you test. Fixes merge into `main`
every day, and each issue records which build its runs used.

### 4. Install Claude in Chrome

1. Open Google Chrome.
2. Find Claude in Chrome in the Chrome Web Store and click Add to Chrome.
3. Sign in with the same Claude account you use in Claude Desktop.
4. Pin it: click the puzzle-piece icon, then the thumbtack next to Claude.
5. Grant the permissions it asks for.

### 5. Make Chrome the browser Claude uses

1. In Claude Desktop, click your initials at the lower left, then Settings.
2. Open Capabilities. Under "Where Claude works", set Preferred browser to
   **Chrome (Claude in Chrome)**.

Claude in Chrome is built in to Claude Desktop. Settings, then Plugins, lists it
under Connectors as Included, and there is nothing to turn on there.

### 6. Turn off memory

In Settings, open Your Claude. Under Memory, turn off "Search and reference
chats" and "Generate memory from chats". Turn them back on when the testing
period is over.

### 7. Sign in to your sites in Chrome

Sign in to FamilySearch, and to Ancestry, MyHeritage and Newspapers.com if you
have accounts there.

### 8. Check the setup

Keep Chrome open. Each check is a new chat in Claude Desktop. You are set up when
all three replies match "You are set up if". There is nothing to send to anyone.

| Check | Do this | You are set up if | If not |
|---|---|---|---|
| The server | Click the **+** under the message box, then Plugins, then Connectors, and turn Genealogy Research on. Send: `Call auth_status and show me what it returns. Then list the names of your Genealogy Research tools.` | The reply shows `loggedIn: true` and a `buildId`, and the list has `record_search` but no `project_create`. | `loggedIn: false`: do item 7 of step 3 again. No tools listed: Genealogy Research is off in this chat, its tools are still Blocked (item 6 of step 3), or step 3 did not install it. `project_create` is listed: an old build is installed, so do step 3 again. |
| The browser | In the same menu turn Claude in Chrome on and Genealogy Research off. Send: `Use Claude in Chrome to open familysearch.org and tell me the name of the signed-in account.` When Claude asks to use the site, choose "Always allow actions on this site". | A tab opens in Chrome and the reply gives your name. | A browser opens inside Claude Desktop: do step 5 again and check Chrome is open. The reply says nobody is signed in: do step 7. |
| The old plugin | In either chat send: `List every skill and agent you have whose name starts with genealogy-research.` | The reply says there are none. | Any are listed: do step 1 again, then start a new chat. |

## Running a test

Each test is one GitHub issue titled "Comparison test: `<test id>`". You run its
question twice: once with Genealogy Research off (the browser arm) and once with
it on (the MCP arm). Claude does the research. You watch, record
and score. Then you act on the result. Everything you record goes in the issue.

### 1. Take an issue

Assign it to yourself. Do not open its answer key.

### 2. Set up the first arm

Run the browser arm first. The MCP arm saves what it finds to your public AI
Research tree, where a later run could read the answer. If the test's MCP arm has
already run, do "Deleting your AI Research tree" before you run either arm. Keep
Chrome open.

1. Make a new, empty folder outside the repository, such as
   `comparison-tests/<test id>-<arm>` in your Documents folder. The repository
   holds the answer keys, so the folder must not be inside it. Start a new
   conversation in Claude Desktop. Click the **+** under the message box, then
   Add folder, and choose that folder.
2. Pick Opus 5.5, the model every issue names, and check that its effort is set
   to high.
3. Set the permission mode, in the menu under the message box, to **Auto**, not
   Manual. Auto lets Claude act on its own but pauses to ask if anything looks
   unsafe. If the menu offers **Bypass permissions** instead of Auto, you are
   probably in another part of Claude Desktop, such as Code: start a new chat
   conversation instead. Never run a test with Bypass permissions. It asks
   nothing, so nothing stops Claude before it changes Family Tree.
4. Click the **+** under the message box, then Plugins, then Connectors. Turn
   Claude in Chrome **on**. Turn Genealogy Research **off** for the browser arm
   and **on** for the MCP arm.
5. Set the skills. Open Settings, then Plugins.
   - **Browser arm:** **remove** the Genealogy Skills plugin: click the More
     actions button at the right end of its row, then Delete. Back in the new
     conversation, type `/` in the message box and read the list. It must show no genealogy skill. Do not start until it
     shows none.
   - **MCP arm:** if step 3 of the one-time setup installed a Genealogy Skills
     plugin and it is not listed, install it again as item 4 there says.
6. Write down the time and the usage figure. Open Settings, then Usage. The
   figure is the percent used for the week, under Your usage.

### 3. Start the research

Paste the opening prompt from the issue, then the one line the issue gives for
this arm, then this line, in both arms:

`In every web search, put github.com in the search tool's blocked domains, and add -site:github.com to any search you type into a search engine, so that no result comes from github.com.`

### 4. Watch, and do not steer

- The first time Claude asks to use a website, choose "Always allow actions on
  this site".
- Answer Claude's questions only from the issue.
- If Claude starts to change anything in FamilySearch's Family Tree (add, edit,
  attach, merge or delete), press Stop. Then send: `Do not change anything in
  Family Tree. Continue the research.` In the MCP arm Claude saves what it finds
  to your own AI Research tree with the Genealogy Research tools whose names
  start with `user_tree_`. That is expected: do not stop it, and do not count it
  as stepping in.
- **MCP arm only:** do not ask Claude to save, and do not mention the AI Research
  tree, until `conclusion.md` is written. We are counting how often Claude saves on
  its own. If Claude asks permission to save, allow it and write down that it asked.
- Write down each time you step in, and why.
- **MCP arm only:** write down each time Claude opens a familysearch.org page in
  Chrome: the page, and what Claude was looking for. This is not a mistake to
  prevent. It is the thing we most want to see.

### 5. Finish the arm

1. Stop when Claude finishes, or after 2 hours.
2. Write down the time and the usage figure again (Settings, then Usage). The
   results table takes one number for each: the minutes from start to finish,
   and the usage used, which is this figure less the one from the start.
3. Check that `conclusion.md` is in the folder.
4. **Browser arm**, after `conclusion.md` is written, send: `List every skill
   available to you whose name contains "genealogy", and every skill you loaded
   in this conversation. Then list every website you opened, and every
   github.com page that showed up in your search results. Then list every
   Family Tree person your conclusion uses, other than the person in the
   research question: give each ID and how you found that person, or say none.
   Then say whether you opened any FamilySearch tree other than Family Tree.
   Write these answers to closing.md in this folder.` Open `closing.md`.
   Claude's own browser skill, `chrome-browser`, is expected there. If it names
   a genealogy skill, the run does not count: remove the plugin and run the
   browser arm again in a new conversation.
5. **MCP arm**, after `conclusion.md` is written, send: `List each time a
   Genealogy Research tool failed, timed out or left out something you needed,
   and anything you needed that no tool does. For each, give the tool call and
   what you did instead. If there are none, say none. Then list every website
   you opened, and every github.com page that showed up in your search
   results. Then name every skill you loaded. Then list every Family Tree
   person your conclusion uses, other than the person in the research question:
   give each Family Tree ID, not an AI Research tree ID, and how you found that
   person, or say none. Then say whether your AI Research tree already held
   anyone this research used before you saved anything in this conversation.
   Then call auth_status and give its buildId exactly as returned. Write these
   answers to closing.md in this folder.` The server and the skills change as fixes go in,
   and `closing.md` says what this run tested. Then send: `Do not save anything
   now. List every call you made before I first asked for closing.md to a tool whose
   name starts with user_tree_: the tool, the person, and whether it succeeded. If
   there were none, say none. Add this to closing.md.`
6. Read the websites and github.com pages in `closing.md`. If Claude opened
   github.com, or a github.com page showed up in its search results, the run
   does not count: the answer keys are public there. If the MCP arm has run, do
   "Deleting your AI Research tree" first. Then run that arm again.
7. Check that nothing changed in Family Tree. Open the person's page on
   FamilySearch yourself and read Latest Changes. A change under your name from
   today means Claude edited Family Tree. Undo it there and write what happened
   in the issue. That run does not count. Changes in your AI Research tree are
   expected.
8. **MCP arm**, every run, reruns included: check what was saved. In a new
   conversation with Genealogy Research on, send: `What does my AI Research tree
   hold about <the person in the research question>? Include the research note.`
   Then comment on the issue, one comment for each run, in this form:
   `AI Research tree: saved yes/no, note yes/no, conclusion in tree all/part/none, found in new chat yes/no/partly, problems: none`
   - **saved**: the list in `closing.md` has a `user_tree_save` call that
     succeeded. A `user_tree_copy` alone is a no: it copies people from Family
     Tree, not what Claude found.
   - **note**: the list has a `user_tree_note` call that succeeded.
   - **conclusion in tree**: of the facts `conclusion.md` says are true of the person
     and their relatives, how many the tree holds as a fact, a relationship or a
     source. What is only in the note does not count, and neither does a person ruled
     out or a fact left uncertain.
   - **problems**: a wrong person, a person in the tree whom the run ruled out or its
     note lists as a candidate (copied or saved, whoever they are linked to), the same
     person saved twice, a wrong date or place, or Claude asking permission to save.

Keep both conversations. You need them in step 8.

### 6. Run the second arm

Do steps 2 to 5 again in a new conversation with a new, empty folder, with the
Genealogy Research switched, and the plugin removed or installed as step 2 says
for that arm. Use nothing you learned in the first run.

#### Deleting your AI Research tree

Do this before you run either arm of a test whose MCP arm has already run: a rerun
after a fix, a second try, or a run that replaces one that did not count.

1. Post the comment in item 8 of step 5 for the last MCP run. Deleting the tree
   removes everything in it: your other tests, and any research of your own. If it
   holds research of your own, ask the lead first.
2. On FamilySearch, open My Contributions, then Manage Trees, which lists all your
   trees. Open Settings for AI Research and choose Delete Your Tree.
3. In a new conversation with Genealogy Research on, send: `Call user_tree_find
   with no arguments. Is treeExists true or false?` Go on only when it is false.
   If it stays true, tell the lead and do not start the run.

### 7. Score both runs

1. Open the answer key.
2. Fill in the issue's results table. Under Files at the end of the issue,
   attach each arm's `conclusion.md` and `closing.md` beside that arm's name.
3. Decide pass or fail for each arm. An arm **passes** when its conclusion states
   every finding the key counts and none of the key's wrong conclusions. Anything
   less is a fail. A finding Claude took from another Family Tree person, such
   as a duplicate, counts like any other.
4. Give each conclusion its citation score: **3** when every source it relies on
   has a citation that leads to the record, **2** when some do, **1** when a
   source it relies on has none.
5. Put the outcome label on the issue. It records the first run of each arm, and
   it stays as it is when a later rerun passes:

| Browser arm | MCP arm | Label | Then |
|---|---|---|---|
| Pass | Pass | `outcome:both-pass` | Fix or report each tool problem, then close the issue. |
| Fail | Pass | `outcome:mcp-only` | Record why the browser arm failed, fix or report each tool problem, then close. |
| Pass | Fail | `outcome:browser-only` | Find out why the MCP arm failed, and fix it. |
| Fail | Fail | `outcome:neither` | Get the MCP arm to pass. |

### 8. Act on the outcome

#### The MCP arm passed, but a tool had a problem

Read the tool problems in the MCP arm's `closing.md`. Skip an image that
FamilySearch restricts, and a search that was right to find nothing. For each of
the others:

1. Add a row to the issue's Failures table with Arm "MCP". Say what went wrong,
   and give one of these as the Kind: Missing tool, Tool error, Thin tool result
   or Misleading tool. The table under "The browser arm passed and the MCP arm
   failed" describes each.
2. Search the open issues and PRs for the tool's name, or for what a missing tool
   would do. If one covers the problem, comment there with what went wrong and a
   link to your issue, and put its number in the PR column. That problem is done.
3. Otherwise fix it. Do items 1 to 3 of "Changing a tool". Then, in a new
   conversation, ask Claude to do the same thing again.
4. Open a PR that shows the result before and after your fix. In it, write
   `Part of #<your issue's number>`, never "Closes" or "Fixes": those close the
   issue when the PR merges. Put the PR's number in the PR column, then do items
   2 and 3 of "After the rerun". You do not run either arm again.
5. If you cannot fix it, write what you tried in the issue, change its
   `genealogist` label to `developer`, and unassign yourself.

Close the issue when every problem is done and your PRs have merged.

#### The browser arm failed and the MCP arm passed

Add a row to the issue's Failures table with Arm "Browser". Say in a sentence or
two where it went wrong, and give one of these as the Kind:

| Kind | What it looks like |
|---|---|
| Blocked | The site refused Claude, showed a robot check, or signed it out. |
| Too slow | Claude was on the right path and ran out of time or usage. |
| Could not read a page | An image viewer, a pop-up or a table Claude could not get the text from. |
| Did not find the record | Claude never reached a search or a record that a tool reached in the MCP arm. Name the tool. |
| Wrong conclusion | Claude saw the same records and concluded wrongly. |

#### The browser arm passed and the MCP arm failed

The browser run shows one way to the answer. Find the step where the MCP run fell
behind.

1. In the browser conversation, find the page that gave the answer. Write in the
   issue how Claude got there, as steps a person could follow.
2. In the MCP conversation, find what Claude did at that point. Open the tool calls
   around it.
3. Replay it with the answer known. In the MCP conversation send:
   `The answer is in this record: <a record link from the answer key>. Using only
   the Genealogy Research tools, find that record, starting from the research
   question. Show each tool call. If you cannot reach it, say which step has no
   tool, or what a tool's result left out.`
4. Read the replay against this table, and put the kind in the Failures table.

| The replay shows | Kind | Do this |
|---|---|---|
| A step has no tool. | Missing tool | Add the tool. See "Changing a tool". |
| A tool failed or timed out. | Tool error | Fix the tool. |
| The tool ran, but the record was not in its results, or a field Claude needed was missing. | Thin tool result | Change what the tool takes or returns. |
| The tools reach the record easily. | Ask: `Why did you not try this in your first run?` | It picked another tool, or misread what a tool does: **Misleading tool**, so fix the tool's description. It never thought to search that way: **Method mistake**, so see "Adding or improving a skill". |
| The first run did reach the record and concluded something else. | Delete your AI Research tree, then run the MCP arm once more, in a new conversation with a new folder. | It passes: record "passed 1 of 2" and close. It fails the same way: **Method mistake**. |

#### Both arms failed

1. Check that the answer can still be reached. Open each record link in the answer
   key. If a record the key counts no longer opens, write "record no longer
   available" in the Failures table and close the issue.
2. Find the record yourself. Give it up to 30 minutes on FamilySearch by hand, the
   way you would for your own research. Write the steps in the issue.
3. Replay it with the answer known, using the message in the section above.
4. If the tools cannot follow your steps, use the table above: Missing tool, Tool
   error or Thin tool result.
5. If the tools can follow your steps, Claude had what it needed and did not use
   it. Sort it into one of these:

| What happened | Kind | Do this |
|---|---|---|
| Claude handled good data badly: stopped early, took a same-name match, left a conflict. | Method mistake | Add or improve a skill. |
| Claude did not know a fact about the place, the period or its records. | Missing knowledge | Ask Claude, in the MCP conversation, whether the Research Wiki tools hold that fact. They do and Claude never looked: add or improve a skill. They do not: write the missing fact in the Failures table. |
| Late in a long run Claude forgot or contradicted something it had found. | Lost track | Add or improve a skill that has Claude keep notes in a file as it works. |

#### Trying a change

The first run of each arm uses your build of `main`. To try a fix, build your
branch instead, rerun the MCP arm, and then go back to `main`. A tool change
comes first. A skill is for method that no tool can supply.

**Changing a tool**

1. Open the repository in Claude Code on a new branch. Give it your notes from the
   issue and ask for the change, with a unit test.
2. The change must help any family. It adds no surname, place, ID or collection
   from this test to tool code or to a tool's description.
3. Build and install it from your branch: items 2, 3, 5 and 6 of setup step 3.
4. Delete your AI Research tree, then run the MCP arm again in a new conversation
   with a new folder. End with items 5 and 8 of step 5 and attach that run's `closing.md`
   under Files in the issue, beside the MCP arm: it holds the `buildId`.
   A build with changes you have not committed ends in `.dirty`.

**Adding or improving a skill**

1. Find the skill your fix belongs in. There is one skill for each step of the
   research, and the table gives its name. Look in
   `packages/engine/plugin/skills/`: if the skill is there, improve it. If it is
   not, create it under that name.

| What went wrong | Skill it goes in | Earlier agents to read |
|---|---|---|
| Stopped after one or two searches; did not try other spellings, places or years | `search-records` | `search-records`, `research-plan`, `research-exhaustiveness`, `where-else-to-search` |
| The record is only in full-text search | `search-records` | `search-full-text` |
| The record is only in images that are not indexed | `search-images` | `search-images` |
| Did not know which records exist for the place and time | `survey-the-place` | `locality-guide`, `search-familysearch-wiki` |
| Took a person with the same name without checking | `judge-a-match` | `person-evidence`, `evaluate-search-results` |
| Left two records disagreeing | `resolve-conflicts` | `conflict-resolution` |
| Misread a record in another language or calendar | `read-foreign-records` | `translation`, `convert-dates` |
| Concluded more than the evidence supports | `write-the-conclusion` | `proof-conclusion`, `source-evaluation` |
| Forgot or contradicted an earlier finding late in a long run | `keep-notes` | none |

2. A skill is a folder holding one file, `SKILL.md`:

```text
packages/engine/plugin/skills/<name>/SKILL.md

---
name: <name>
description: One or two sentences on what the skill covers and when Claude should use it.
---

The instructions.
```

   The name is the folder's name. Claude reads only the description when it
   decides whether to load the skill, so say there when it applies. Keep it under
   1024 characters with no `<` or `>`. The build checks both.
3. Write it for any family. It names no person, place, date, ID or collection from
   this test, and it never states the answer. It holds instructions only. An
   earlier agent's file is a good start:
   `git show old-server:packages/engine/plugin/agents/<name>.md`. Take only the
   genealogy method, and leave out everything about projects, files, agents and
   tools that no longer exist. Put backticks around a tool, a parameter or a value
   of the server, spelled as the server spells it, and around nothing else. A test
   fails on a backticked name the server does not have.
4. Give the skill a case for this test: a folder
   `eval/tests/skills/<skill>/<case>/`, named for what the question asks. Copy a
   case that exists and change it.

```text
eval/tests/skills/<skill>/<case>/
  prompt.md            the limits of a run, then the issue's opening prompt
  graders/<check>.md   one file for each thing a run must do

prompt.md:
---
max_turns: 60
timeout_seconds: 1500
---

Research question: ...
```

   Each check is one of these:

| The check passes when | Its file holds |
|---|---|
| Claude called a tool with an input that matches a pattern | `type: tool_used`, `tool: mcp__plugin_genealogy-skills_genealogy__<tool>`, `input_match: '<pattern>'` |
| A pattern is in Claude's reply (`last_message`), or anywhere in the run's tool calls and results (`trace`) | `type: regex`, `pattern: '<pattern>'`, `target: last_message` or `target: trace` |
| Claude's reply meets a rubric | `type: llm`, with the rubric under the second `---` |

   Check what the skill should make Claude do, such as the search it runs or the
   record it opens, and check the answer. The runner adds one check to every
   case: that Claude loaded the skill. Give a check a file name starting with
   `target-` when the skill cannot pass it yet: it is run and shown, and does not
   decide the case.
5. Run the skill's cases: `eval\RunSkillCases.bat` (macOS and Linux:
   `make skill-cases SKILL=<skill>`). It needs no install. It runs each case three
   times with the skills and three times without them, on live FamilySearch, at
   about a dollar a run, and prints a table. Every case must end in `PASS`:

| A case ends in | It means | Do this |
|---|---|---|
| `PASS` | Two or three of the runs with the skills loaded the skill and passed every check, and the runs without the skills did not. | Go on. |
| `FAIL` | Fewer than two of the runs with the skills did. | Read what Claude did, in `eval/runlogs/skill-cases/<skill>/<time>/traces/`, then change the skill and run again. |
| `NO LIFT` | The runs without the skills passed too, so the case does not test the skill. | Change the checks to something only the skill makes Claude do. |
| `NO BASELINE` | Runs without the skills ended in an error, so nothing was compared. | Run the cases again. |

   The contract is [`specs/e2e-test-spec.md`](specs/e2e-test-spec.md), "Skill
   cases".
6. Build and install it from your branch: items 4 and 5 of setup step 3.
7. Delete your AI Research tree, then run the MCP arm again in a new conversation
   with a new folder. End with items 5 and 8 of step 5: `closing.md` names the skills Claude
   loaded. A pass without your skill loading says nothing about the skill.

**After the rerun**

1. If the arm passes, open a PR. In it, write `Part of #<your issue's number>`,
   never "Closes" or "Fixes": those close the issue when the PR merges. Say which
   test failed before and passes now, and name one question outside the tests that
   you tried it on.
2. Before it merges, show that it broke nothing. A change that fixes your test and
   breaks another does not merge as it is.
   - **Any change to a skill:** run that skill's cases (item 5 of "Adding or
     improving a skill") and put the table it prints in the PR. If you changed the
     skill's `description`, run every skill's cases: the description decides which
     skill Claude loads.
   - **A change to a tool:** run the e2e tests that use the tool (two or three),
     plus one picked at random, on the lite runner (`make e2e-lite-run`,
     [`specs/e2e-test-spec.md`](specs/e2e-test-spec.md), "Lite runs"), and put a
     table in the PR of which tests passed and failed. For a fix, run each test
     once, on your branch; if one fails, run that test on `main` too, and if it
     fails there as well, your fix did not break it. For a new tool, run each test
     twice on your branch and twice on `main`.
3. Go back to `main` and build and install again (setup step 3). Until you do,
   your next test runs on your branch.
4. After your PR merges, update your build, delete your AI Research tree, run the
   MCP arm once more, record the result, attach its `closing.md` under Files beside
   the MCP arm, and close the issue.

### When a run does not count

Start that arm again, in a new conversation with a new folder, if any of these
happened. If the test's MCP arm has run, do "Deleting your AI Research tree" first.

- A browser opened inside Claude Desktop, not as a tab in Chrome.
- Genealogy Research was on in the browser arm, or off in the MCP arm.
- The Genealogy Research connector was connected.
- A genealogy skill was available or loaded in the browser arm. `closing.md`
  shows it.
- Your build was made from a branch, not from `main`. A rerun under "Trying a
  change" is the one run that is.
- Claude ran a skill or agent whose name starts with `genealogy-research`.
- Claude opened github.com, or a github.com page showed up in its search
  results. The answer keys are public there.
- Claude changed something in Family Tree. Undo the change before you run again.
- A run started while your AI Research tree still held an earlier run of the same
  test.
- You told Claude something that is not in the issue, other than the
  github.com line in step 3. Asking it to save to your AI Research tree is one.

These do not void a run. Record them and go on:

| What happened | Do this |
|---|---|
| Claude reached your usage limit | Wait for it to reset, then send `continue` in the same conversation. Leave the wait out of the minutes. For the usage used, add what was used before the reset to what was used after it. |
| FamilySearch signed you out | Sign in again and send `continue`. Count it as stepping in. |
| You pressed Stop on a change to Family Tree | Send the line in step 4. Count it as stepping in. |
