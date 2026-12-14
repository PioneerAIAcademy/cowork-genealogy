# Genealogy Research

> **Alpha.** This project is in alpha testing. Expect bugs and rough edges, and
> expect it to change often.

Family history research with Claude, using records that are online.

It is for anyone from a first-time family historian to a certified
genealogist. It gives Claude a set of genealogy tools that search FamilySearch
and other reference sites, read what they find, and hand it back, and that keep
the research in a tree of your own on FamilySearch. Claude does the reasoning,
in an ordinary chat, using your FamilySearch account. It doesn't change
FamilySearch's Family Tree.

## What you can do

Ask Claude about your family in your own words, such as "Who were John Smith's
parents?" With these tools it can:

**Find records**

- **Search FamilySearch's records**: indexed collections, full-text documents
  (deeds, wills, probate) and digitized volumes that are not indexed.
- **Search other sites**: for Ancestry, MyHeritage, Find a Grave,
  Newspapers.com and others, it builds the search for you to open.
- **Find out where the records are** for a place and period: FamilySearch's
  collections and Catalog, digitized volumes, outside sites and the Research
  Wiki.

**Read records**

- **Read an indexed record**, with everyone named on it.
- **Read a page image or a Memory**, zooming in on part of the page to read
  small or faint handwriting.
- **Look things up**: the FamilySearch Research Wiki, Wikipedia, places and
  their history, historical populations, name variants and old calendars.

**Check the FamilySearch tree**

- **Read a person** with their family, sources and memories, or their
  ancestors.
- **Check a person's sources**: which attached sources hold an indexing error
  to correct, and which belong to someone else.
- **Check for impossible dates**: a death before a birth, a parent too young,
  an event after death.
- **Check a person's data quality**: FamilySearch's quality score for a tree
  person, with each issue it finds in plain words.
- **Compare two people**: a score of whether two records describe the same
  person, and FamilySearch's record hints and possible duplicates for a person.
- **Find gaps in a tree** that records could fill, and missing children from a
  mother's 1900 or 1910 census counts.

**Keep your research**

- **Keep it in a tree of your own**: Claude copies the people it researches
  from Family Tree into a tree named AI Research in your FamilySearch account,
  saves the facts, relationships and sources it concludes, and keeps a research
  note for each question, so a later chat picks the research up where it
  stopped. It never changes Family Tree.

## Known limits

- **It searches only online records.** Records held only in courthouses,
  archives or libraries are out of its reach, so an answer can miss evidence
  they hold.
- **It doesn't change FamilySearch's Family Tree.** Anything you want in Family
  Tree, you change there yourself.
- **Your AI Research tree is public.** FamilySearch hides its living people
  from everyone but you. Don't rename it: the next chat would start a new one.
- **Claude's reading of handwriting contains errors.** Check names, dates and
  numbers against the image before you rely on them. Old German script
  (Kurrent or Sütterlin) reads poorly.
- **Don't enter information about living people.** This is an alpha, and what
  you ask is sent to Anthropic, FamilySearch and the other services the tools
  search.

## What you need

- **Claude**: Claude Desktop for the desktop extension, or Claude Desktop or
  claude.ai for the connector.
- **A FamilySearch account** (free). Most tools need you signed in.

## Install

There are two ways to give Claude the tools. Use one, not both: they offer the
same tools under the same names.

- **The connector**, for alpha testers. The tools run on our server, and
  nothing is installed on your computer.
- **The desktop extension** (`genealogy-mcp.mcpb`), which you build from source.
  The tools run on your computer, where they can reach the internet.

Both carry the same tools, listed in [docs/catalog.md](docs/catalog.md).
A small skills plugin goes with either one: it teaches Claude how to search records
thoroughly and how to judge whether a person or record it finds is really yours.
If you installed the earlier Genealogy Research plugin, remove it first
(Settings → Plugins, then open the plugin and remove it): it calls tools the
server no longer has.

### The connector

Follow [docs/alpha-testing-guide.md](docs/alpha-testing-guide.md). In about ten
minutes it adds the connector, whose address is
`https://malachi.taild68f1b.ts.net/mcp`, and the skills plugin. You need no
invitation: any FamilySearch account can connect.

### The desktop extension

1. **Build it**, as in "Building from source" below.
2. **Install it.** Claude Desktop → **Settings** (Ctrl+, or ⌘,) → **Desktop
   app** → **Manage** next to Extensions → **Advanced settings** → **Install
   extension** → select `genealogy-mcp.mcpb` → **Install**. Claude Desktop warns
   that Anthropic hasn't verified the extension; click **Install** again to
   allow it.
3. **Restart Claude Desktop.** Quit it completely and reopen it. Closing the
   window isn't enough. On Windows, right-click its icon in the system tray and
   choose **Exit**; on a Mac, press ⌘Q.
4. **Allow the tools.** Open **Settings** → **Plugins** → **Genealogy
   Research**. Under Desktop extensions, click **Settings** next to Genealogy
   Research, and under Tool permissions set both **Read-only tools** and
   **Other tools** to **Always allow**. Do this after every install: installing
   a new build can set some tools back, and Claude cannot call a tool that is
   blocked.

If you also added the connector, switch it off while you use the extension.
The switch stays off in every new conversation until you turn it back on.

### The skills plugin

Download
[genealogy-plugin.zip](https://github.com/PioneerAIAcademy/cowork-genealogy/releases/download/plugin-latest/genealogy-plugin.zip),
which is rebuilt from main on every merge. Leave it zipped. In Claude Desktop,
remove any older copy of the plugin, upload the zip at Settings → Plugins →
Browse plugins → Add → Upload plugin, then quit Claude Desktop completely and
reopen it.

To try a branch's skills, build the zip yourself: `make plugin` (Windows:
`eval\BuildPlugin.bat`) writes `releases/genealogy-plugin.zip`.

### Updating

The connector is updated on the server; start a new chat to get the new tools.
For the skills plugin, download it again and upload it as in "The skills plugin"
above.

For the desktop extension, build it again and install it as in step 2 of "The
desktop extension". While the old copy is installed, Claude Desktop offers only
**Uninstall**: click it, confirm, then click **Install**. Then restart Claude
Desktop and allow the tools again (step 4).

### Building from source

To install the desktop extension, or a branch, build it yourself. You need
Git (on Windows, [GitHub Desktop](https://desktop.github.com/)) and Node.js from
<https://nodejs.org>: 22.12 or later on 22, or 24 or later (23 is refused).

1. **Get the code.** macOS/Linux:

   ```bash
   git clone https://github.com/pioneeraiacademy/cowork-genealogy
   cd cowork-genealogy
   ```

   Windows: in GitHub Desktop, choose **File → Clone Repository → URL**, paste
   `https://github.com/pioneeraiacademy/cowork-genealogy`, set **Local path**
   to `C:\src\cowork-genealogy`, and click **Clone**. Don't clone into
   Documents or Desktop: they sync to OneDrive, which breaks the build.
2. **Get npm 11.12**: the MCP server's build needs npm 11.12 or a later 11.x,
   which older Node releases do not ship. Run this once.
   On Windows, run it in Command Prompt (Start → type `cmd`), not PowerShell.
   On macOS, put `sudo` in front if it fails with a permissions error.

   ```bash
   npm install -g npm@11.12.1
   ```
3. **Build.** macOS/Linux, from the repo folder:

   ```bash
   node scripts/build-mcpb.mjs       # MCP server → releases/genealogy-mcp.mcpb
   ```

   Windows: double-click `eval\BuildMcpb.bat` in the repo folder. It runs the
   same command.

Then install `releases/genealogy-mcp.mcpb` as in "The desktop extension".

## Using it

Start an ordinary chat in Claude, with the connector or the extension on, and
ask in your own words. A FamilySearch person ID, a record or a place and period
gives it somewhere to start:

> Who were the parents of KWCJ-RN4, Patrick Flynn, born about 1845 in Ireland?

> What records survive for Schuylkill County, Pennsylvania, in the 1850s?

With the desktop extension, sign in to FamilySearch the first time a tool needs
it: ask Claude to log you in, and sign in when the browser opens. The connector
signs you in when you add it, and gives you a sign-in link when FamilySearch
ends your session.

## A note on responsibility

These tools assist your research; they don't replace it. Every record, match
and conclusion is a starting point to check against the original sources. Weighing the
evidence is your job, not the tool's, so treat what it produces as a working
draft, not a citable conclusion.

## Contributing

- [docs/architecture.md](docs/architecture.md): how the system fits together
  and where a change lands. Read it before your first PR.
- [DEVELOPMENT.md](DEVELOPMENT.md): building, testing and adding tools.
- [CONTRIBUTING.md](CONTRIBUTING.md): what contributions are welcome.
- [docs/catalog.md](docs/catalog.md): every tool.

Run `make install-hooks` once per clone (Windows: double-click
`eval\InstallHooks.bat`).

## License

Apache 2.0 — see [LICENSE](LICENSE).
