# Alpha testing guide

Genealogy Research gives Claude a set of tools that search FamilySearch and other
genealogy sites and read what they find. Claude does the research in an ordinary chat,
using your FamilySearch account. This guide sets it up in Claude Desktop. It takes about
ten minutes, and you install nothing but one plugin.

You need:

- **Claude Desktop**, from [claude.ai/download](https://claude.ai/download), signed in to
  your Claude account. Any plan works. On the Free plan, this must be your only custom
  connector.
- **A FamilySearch account.** It is free at
  [familysearch.org](https://www.familysearch.org).

## 1. Remove anything from an earlier test

Skip this if you have never tested Genealogy Research.

- In Claude Desktop, open **Settings**, then **Plugins**. If a plugin named **Genealogy
  Research** is listed, open it and remove it. It calls tools the server no longer has.
- In **Settings**, open **Desktop app** and click **Manage** next to Extensions. If
  **Genealogy Research** is listed there, remove it. It offers the same tools as the
  connector, and Claude would see both.

## 2. Add the connector

The connector is how Claude reaches the tools. They run on our server, so there is nothing
to install for it.

1. In Claude Desktop, open **Settings**, then **Plugins**, then **Browse plugins**. Choose
   **Add**, then **Add custom connector**.
2. Name it exactly `Genealogy Research`, and enter this URL:
   `https://malachi.taild68f1b.ts.net/mcp`. Keep the OAuth client on "Use Claude's
   published identity", and add it.
3. Connect it. A page opens in your browser. Click **Agree and sign in with
   FamilySearch**, then sign in to FamilySearch. That one connection covers Claude Desktop
   and claude.ai.
4. Back in Claude Desktop, open **Settings**, then **Plugins**, then **Genealogy
   Research**, and set each of its tool groups to **Always allow**. If you choose Always
   allow at a prompt in a chat instead, it is not saved, and Claude asks before every
   tool call.

**On a Team or Enterprise plan,** an Owner or Primary Owner of your organization adds the
connector instead, under **Organization settings**, then **Connectors**: **Add**, then
**Custom**, then **Web**. Then each person opens **Settings**, then **Plugins**, finds
Genealogy Research (tagged Custom) and chooses **Connect**.

## 3. Add the skills plugin

The plugin teaches Claude how to search records thoroughly and how to judge whether a
person or record it finds is really yours.

1. Download
   [genealogy-plugin.zip](https://github.com/PioneerAIAcademy/cowork-genealogy/releases/download/plugin-latest/genealogy-plugin.zip).
   Do not unzip it.
2. In Claude Desktop, open **Settings**, then **Plugins**. If **Genealogy Skills** is
   listed, open it and remove it, so you have only the new copy.
3. Click **Browse plugins**, then **Add**, then **Upload plugin**, and pick the
   `genealogy-plugin.zip` you downloaded.
4. Quit Claude Desktop completely and open it again. Closing the window is not enough.
   On a Mac, press ⌘Q. On Windows, right-click its icon in the system tray and choose
   **Exit**.

## 4. Check that it works

Start a new chat in Claude Desktop.

1. Click the **+** under the message box, then **Plugins**, then **Connectors**, and check
   that **Genealogy Research** is on.
2. Send: `Call auth_status and tell me whether I am signed in to FamilySearch.` The reply
   should say you are signed in.
3. Type `/` in the message box. The list should include `search-records`,
   `judge-a-match`, `resolve-conflicts`, `search-images` and `survey-the-place`.

If the reply says you are not signed in, open **Settings**, then **Plugins**, then
**Genealogy Research**, and connect it again. If the skills are missing, do step 3
again.

## Using it

Ask Claude about your family in your own words. Give it the person's FamilySearch ID if
you have one, and say what you want to find out, such as "Who were his parents?" or
"When did she die?".

- **It does not change FamilySearch's Family Tree.** Anything you want there, you change
  yourself.
- **Check what it reads.** Claude can misread handwriting. Check names, dates and numbers
  against the record before you rely on them.
- **Do not enter information about living people.** This is an alpha.
- **It keeps your research in a tree of your own.** The first time Claude saves something, it makes a tree named AI Research in your FamilySearch account and tells you. The tree is public on FamilySearch, and its living people are hidden from everyone but you. Every chat adds to it. Don't rename it: the next chat would start a new one.

**When FamilySearch signs you out,** Claude's reply gives a sign-in link. Sign in, go back
to the chat and say "continue", and the step that stopped runs again. In Claude Desktop
the link is plain text, so copy it into your browser. If Claude shows a "Reconnect a
connector" card, click **Reconnect** and approve in the browser.

## Updating the plugin

When you hear that the plugin has changed, do step 3 again. The connector updates itself.

## Sending feedback

Email the person who sent you this guide, and paste the conversation into the email. The
server does not keep your conversations, so the email is the only copy we see.
