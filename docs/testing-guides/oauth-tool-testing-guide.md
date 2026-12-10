# OAuth Login Testing Guide

This guide walks you through testing the `login`, `logout`, and
`auth_status` tools after they're built, on your own computer: the
desktop extension, or the server run locally. On the hosted connector,
`login` does not sign anyone in; it answers with the connector's sign-in
link. Follow each layer in order.
Don't skip ahead — each layer catches different problems.

## What OAuth is (30 seconds)

"OAuth" is how one app lets you log in using another app — the same way
you click **Sign in with Google** on a random website. In our case, the
tool opens FamilySearch's login page in your browser. You sign in as
yourself. FamilySearch then hands our tool a secret "token" that lets
the tool act on your behalf later — without ever seeing your password.

Three files are involved:

- `packages/engine/mcp-server/config/familysearch.json` ships with the
  server and holds the FamilySearch "app key" (called a **client
  ID**). You never type it. The tool reads it from this file.
- `~/.familysearch-mcp/tokens.json` — stores the login token after you
  sign in, so you stay logged in between runs.
- `~/.familysearch-mcp/config.json` is optional and holds per-user
  settings such as `wikiApiUrl`. It does not hold the client ID.
- The files under `~/.familysearch-mcp/` are saved with permission
  `600` (only you can read them).

## Before You Start

### 1. Make sure the server builds

```bash
cd ~/cowork-genealogy/packages/engine/mcp-server
npm run build
npm test
```

Every test should pass. If anything is red, fix it first — manual
testing on a broken build just wastes time.

### 2. Get a FamilySearch developer account

You need:

- A FamilySearch developer app registered at
  https://www.familysearch.org/developers/
- The app's **client ID** (also called "app key"). For this project
  it lives in the bundled
  `packages/engine/mcp-server/config/familysearch.json`. No argument,
  environment variable or per-user file overrides it. Ask the project
  owner if you need a different key.
- The redirect URI `http://127.0.0.1:1837/callback` registered on your
  FS app. It must match **exactly** — one wrong character and FS will
  reject the login.
- Email `devsupport@familysearch.org` and ask them to enable the
  `offline_access` scope on your dev key. Without it, sessions
  expire after 1 hour and require interactive re-login each time.
  With it, our tool transparently refreshes the access token
  (FamilySearch sessions: 8 hours idle / 24 hours absolute).

### 3. Make sure port 1837 is free

Our tool starts a tiny local web server on port 1837 to catch the
redirect from FamilySearch. If something else is already using that
port, login will fail.

Check:

```bash
lsof -i :1837 || echo "port 1837 is free"
```

If you see output showing another process, stop it or choose a
different port (which means changing the spec + redirect URI — don't
do this casually).

---

## How to Find Your Machine Paths

Several steps below need paths specific to your machine. Find them
once now and substitute throughout the rest of the guide.

### In WSL2 (your Linux terminal)

```bash
echo $HOME            # your WSL2 home, e.g. /home/yourname
whoami                # your WSL2 username
which node            # full path to node, e.g.
                      # /home/yourname/.nvm/versions/node/v20.20.2/bin/node
```

### In PowerShell (Windows)

```powershell
wsl.exe -l            # lists installed distros, e.g. "Ubuntu"
echo $env:USERNAME    # your Windows username
echo $HOME            # your Windows home, e.g. C:\Users\yourname
```

### Conventions used in this guide

- `~/cowork-genealogy` — the project location in WSL2. Substitute if
  yours is elsewhere.
- `<your-wsl-user>` — replace with output of `whoami` (WSL2).
- `<your-windows-user>` — replace with `$env:USERNAME` (PowerShell).
- `<distro>` — replace with the name from `wsl.exe -l`.
- `<node-version>` — replace with whatever version `which node`
  prints (e.g. `v20.20.2`).

---

## Layer 1: MCP Inspector

**What this tests:** Do the three tools show up? Do they behave
correctly at each stage: not logged in, dummy client ID, real client ID?

**Time needed:** 20 minutes

### Start the Inspector

1. Open a terminal in WSL2.

2. Run:

   ```bash
   cd ~/cowork-genealogy/packages/engine/mcp-server
   npx @modelcontextprotocol/inspector node build/index.js
   ```

3. A browser window opens showing MCP Inspector.

4. Look at the tools list on the left. You should see the server's whole
   tool list (`docs/catalog.md`), including `login`, `logout` and
   `auth_status`.

   If any of those three are
   missing, check that `src/tool-schemas.ts` lists them in `allToolSchemas` and `src/server.ts` has their dispatch arms.

### Part A: Not logged in yet

First, make sure you have no leftover tokens from a previous run. Remove
only the tokens file: the same folder's `config.json` may hold settings
you want to keep, such as a matcher key.

```bash
rm -f ~/.familysearch-mcp/tokens.json
```

Now in the Inspector:

1. Click **`auth_status`** → **Call Tool**. No arguments needed.

   Expected response:
   ```json
   { "loggedIn": false, "buildId": "<engine build>" }
   ```

2. Click **`logout`** → **Call Tool**. No arguments needed.

   Expected response:
   ```json
   { "success": true, "message": "Logged out of FamilySearch. Stored tokens have been cleared." }
   ```

   This should succeed even though you were never logged in — it's
   safe to call `logout` any time.

3. Call a tool that needs FamilySearch, such as **`person_read`**,
   with a `personId` such as `KWCJ-RN4`.

   Expected response: an error that tells you what to do:
   ```
   User is not logged in to FamilySearch. Call the login tool to authenticate.
   ```

   If you see this, the error handling is working. Move on.

### Part B — Dummy client ID (test the browser launch)

Here we prove that the browser opens and the local server is listening
on port 1837, **without needing a real FS key yet**. `login` takes no
arguments, so the dummy key goes into the bundled file, on your machine
only.

1. Edit `packages/engine/mcp-server/config/familysearch.json` so it
   reads:

   ```json
   { "clientId": "test-dummy" }
   ```

   The server reads this file each time `login` runs, so you don't
   need to rebuild.

2. In the Inspector, call **`login`** with **no arguments**.

3. What you should see:
   - The call returns at once with `success: true` and a message that
     starts "FamilySearch login started. A browser tab should have
     opened for you to sign in." followed by the sign-in URL.
   - Your default browser opens a FamilySearch login page.
   - FamilySearch shows an **error** saying the client is invalid —
     **this is the success signal for this layer**. It proves the URL
     was built correctly and the browser launched.
   - Close the browser tab.
   - Calling `login` again within 5 minutes returns "A FamilySearch
     login is already in progress. Open this URL in a browser to sign
     in:" with the same URL. After the 5 minutes, or after you restart
     the Inspector, it starts a fresh login.

4. Restore the bundled file. Do this before anything else, and never
   commit the dummy key:

   ```bash
   cd ~/cowork-genealogy
   git checkout -- packages/engine/mcp-server/config/familysearch.json
   ```

### Part C — Real dev key (full end-to-end)

Make sure the bundled `config/familysearch.json` is the real one again
(Part B step 4 restored it). Wipe any tokens so we start from a clean
first-time flow:

```bash
rm -f ~/.familysearch-mcp/tokens.json
```

Restart the Inspector (stop with Ctrl+C, then re-run the command from
step 1).

1. Call **`login`** with **no arguments**.

   It returns at once, before you have signed in:

   ```json
   { "success": true, "message": "FamilySearch login started. A browser tab should have opened for you to sign in.\n\nIf no tab appeared, open this URL yourself:\n\n<authUrl>\n\nSign in, approve the authorization, then ask me to check your login status to confirm." }
   ```

2. Follow the flow:
   - Browser opens the real FamilySearch login page. If it doesn't,
     open the URL from the message yourself.
   - Sign in with your FamilySearch account.
   - FamilySearch redirects you to `http://127.0.0.1:1837/callback…`.
   - Our page shows "Login successful" and "You can close this tab
     and return to Claude."
   - The Inspector shows nothing more. The tokens are saved in the
     background.

3. Verify the session exists. This is how you confirm that the login
   worked:

   ```json
   auth_status()   // no arguments
   ```

   Expected response:
   ```json
   {
     "loggedIn": true,
     "expiresAt": "2026-04-25T…Z",
     "expiresInMinutes": 60,
     "hasRefreshToken": true,
     "buildId": "<engine build>"
   }
   ```

   - `expiresInMinutes` is roughly 60. FamilySearch issues 1-hour
     access tokens; the refresh token (8 hours idle / 24 hours
     absolute) is what extends the effective session.
   - `hasRefreshToken: true` means refresh is enabled on your app.
     If it comes back `false`, see "What failure looks like" below.
   - If it says `loggedIn: false`, the sign-in did not finish. A token
     exchange failure is only logged to the server's stderr
     ("FamilySearch token exchange failed:"). `login` never returns it.

4. Check that tokens were saved:

   ```bash
   ls -la ~/.familysearch-mcp/
   stat -c '%a %n' ~/.familysearch-mcp/tokens.json
   ```

   Expected:
   - `tokens.json` exists.
   - Permissions are `600`.
   - (Don't `cat` this file casually — it contains your real login
     token. Treat it like a password.)

5. Log out:

   ```json
   logout()
   ```

   Expected: success, and `~/.familysearch-mcp/tokens.json` is gone.

6. Confirm the session is cleared:

   ```json
   auth_status()   // → { "loggedIn": false, "buildId": "<engine build>" }
   ```

7. Log back in:

   ```json
   login()
   ```

   Expected: same flow as steps 1 and 2. You never type the key,
   because it comes from the bundled file.

### What success looks like (Layer 1)

- All three tools show up in the Inspector.
- A FamilySearch tool with no session says "User is not logged in to
  FamilySearch. Call the login tool to authenticate."
- `login` with a dummy key in the bundled file opens a browser.
- `login` with the real key answers "login started" at once. After you
  sign in, it writes `tokens.json` and `auth_status` shows
  `loggedIn: true`.
- `logout` wipes the session.
- Re-running `login()` with no args signs in again with the bundled
  client ID.

### What failure looks like

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| Tools missing from Inspector | the tool is missing from `allToolSchemas` (`src/tool-schemas.ts`) or has no arm in `src/server.ts` | Check both; `tests/packaging/manifest.test.ts` fails on either |
| `login` returns "Could not start the local login listener on port 1837." | Port 1837 already in use (maybe a previous stuck login) | `lsof -i :1837`, stop the offender, retry |
| Browser doesn't open | Running in a headless env; or no default browser set | The error message will give you the URL — open it manually |
| FS shows error page even with real key | Redirect URI not registered in your FS app config | Confirm `http://127.0.0.1:1837/callback` is registered *exactly* |
| `auth_status` stays `loggedIn: false` after you signed in (server stderr says "state mismatch") | Two browser tabs were racing, or you reused an old URL | Close extra tabs, call `login` again |
| `hasRefreshToken: false` | FS hasn't enabled `offline_access` on your app | Email `devsupport@familysearch.org` |

### When to move on

Move to Layer 2 when Part C works end-to-end: you can log in, see
`loggedIn: true`, log out, and log in again with no args.

---

## Layer 2: Claude Code as Client

**What this tests:** Does Claude understand *when* to call `login` and
that it needs no client ID from you?

**Time needed:** 10 minutes

### Steps

1. Open a NEW terminal window.

2. Create a test folder:

   ```bash
   mkdir -p ~/mcp-test-scratch
   cd ~/mcp-test-scratch
   ```

3. Register the server with Claude Code:

   ```bash
   claude mcp add --transport stdio genealogy-dev -- node /home/<your-wsl-user>/cowork-genealogy/packages/engine/mcp-server/build/index.js
   ```

4. Start Claude Code:

   ```bash
   claude
   ```

5. Wipe any stored tokens first so you test the first-time sign-in path:

   ```bash
   rm -f ~/.familysearch-mcp/tokens.json
   ```

6. Ask Claude to log you in:

   > "Use genealogy-dev to log me in to FamilySearch."

7. Watch for:
   - Claude picks the `login` tool (not `wikipedia_search` or
     anything else).
   - Claude passes no arguments (check the tool-call panel) and does
     not ask you for a client ID.
   - Your browser opens to FamilySearch.
   - Claude says the login has started. After you sign in, Claude
     calls `auth_status` and reports `loggedIn: true`.

8. Test status + logout in conversation:

   > "What's my FamilySearch auth status?"
   > "Now log me out of FamilySearch."
   > "Check my status again."

   Claude should call `auth_status`, `logout`, and `auth_status`
   respectively and report each result.

### What success looks like

Claude uses the right tool at the right time, passes no arguments to
`login`, and explains the results in plain language.

### What failure looks like

- Claude asks you for a client ID, or says you are logged in before you
  have signed in: the tool's description isn't clear that `login` takes
  no arguments and returns before sign-in finishes. Tweak the
  description in `src/tools/login.ts`.
- Claude calls `login` instead of `auth_status` when you ask for
  status → `auth_status`'s description is too weak.
- Claude calls `wikipedia_search` when you ask to log in → something
  is seriously wrong with the `login` tool's description.

### Troubleshooting

If you change the server code:

1. Rebuild: `cd ~/cowork-genealogy/packages/engine/mcp-server && npm run build`
2. In Claude Code, type `/mcp` to reconnect.
3. Try your request again.

### When to move on

Move to Layer 3a when Claude correctly drives all three tools from
natural-language prompts.

---

## Choose Your Layer 3 Order

Layers 1 and 2 are platform-agnostic — everyone runs them. Layer 3
splits by where Claude Desktop's MCP server runs, and **both sub-layers are
required**: the server has to work in WSL2 (where many devs run it)
and on native Windows (where end users install it). The only thing
that changes based on your dev environment is the order:

| Your dev environment | Run first | Then |
|----------------------|-----------|------|
| WSL2 | Layer 3a (WSL2) | Layer 3b (Native Windows) |
| Native Windows | Layer 3b (Native Windows) | Layer 3a (WSL2) |

Test your dev environment first — bugs there are faster to diagnose.
The second pass catches cross-environment issues the first pass
can't see.

---

## Layer 3a: Claude Desktop via WSL2

**What this tests:** Does the full pipeline work in Claude Desktop, talking
through the WSL2 bridge?

**Time needed:** 15 minutes

**Prerequisite:** Claude Desktop must be installed on Windows.

### How this works

Your code lives in WSL2 (Linux). Claude Desktop runs on Windows. The
config tells Claude Desktop to use `wsl.exe` to reach into WSL2 and
run your server.

```
Claude Desktop (Windows) → wsl.exe → Your server (WSL2) → FamilySearch
```

The browser step still happens on **Windows**, because that's where
Claude Desktop (and your default browser) live. So when our server
opens the auth URL, it opens in your Windows browser.

One catch: the server binds `127.0.0.1:1837` **inside WSL2**.
Windows-side Chrome/Edge can still reach it because WSL2 forwards
`127.0.0.1` between the two. If this doesn't work on your machine,
see the troubleshooting note below.

### Steps

1. Find Claude Desktop's config file on the WINDOWS side:

   Open Claude Desktop → **Settings → Desktop app**, click **Manage** next
   to **Extensions**, then **Edit config** under **Local MCP servers**.

2. Get the full path to Node in WSL2:

   ```bash
   which node
   ```

   You'll see something like
   `/home/<your-wsl-user>/.nvm/versions/node/<node-version>/bin/node`.

   **WARNING:** Node 22 has networking bugs in WSL2 that break `fetch`.
   Use Node 20:

   ```bash
   nvm install 20
   nvm use 20
   which node
   ```

3. Add your server to the config (keep any existing `mcpServers`
   entries):

   ```json
   {
     "mcpServers": {
       "genealogy-dev": {
         "command": "wsl.exe",
         "args": [
           "-d", "<distro>",
           "--cd", "/home/<your-wsl-user>/cowork-genealogy/packages/engine/mcp-server",
           "--",
           "/home/<your-wsl-user>/.nvm/versions/node/<node-version>/bin/node",
           "build/index.js"
         ]
       }
     }
   }
   ```

   Use the path you got in step 2. If your distro isn't called
   "Ubuntu", check with `wsl.exe -l` in PowerShell and replace it.

4. FULLY restart Claude Desktop:
   - Find the Claude icon in the Windows system tray (bottom-right).
   - Right-click → **Exit**.
   - Reopen Claude Desktop from the Start menu.

5. Open a new chat in Claude Desktop.

6. Wipe any stored tokens so you test the first-time sign-in path:

   ```bash
   rm -f ~/.familysearch-mcp/tokens.json
   ```

7. Test in chat:

   > "Log me in to FamilySearch."

   Follow the browser flow. Then ask:

   > "What's my auth status?"

### What success looks like

Claude calls `login`, your browser opens, you complete the FS login,
Claude reports success, and `auth_status` shows `loggedIn: true`.

### What failure looks like

- Claude doesn't see any genealogy tool → config typo or Claude
  Desktop wasn't fully restarted.
- Server-side error `ETIMEDOUT` or `fetch failed` → you're on Node 22;
  switch to Node 20.
- Browser opens to the FS URL, you sign in, but the redirect page
  hangs forever → Windows-side `127.0.0.1` isn't reaching WSL2's port
  1837. Try running the MCP server on the Windows side (Layer 3b
  catches this case anyway).

### Viewing logs

If something fails, check server logs:

1. Claude Desktop → **Settings → Desktop app → Extensions** (**Manage**) →
   under **Local MCP servers**, select the server → **View logs**.
2. Look for entries tagged with `[genealogy-dev]`.

### When to move on

Move to Layer 3b once the WSL2 bridge handles a full login + status +
logout round-trip.

---

## Layer 3b: Claude Desktop via Native Windows

**What this tests:** Does the full pipeline work in Claude Desktop running
on native Windows — no WSL2 in the picture?

**Time needed:** 20–30 minutes (includes installing Node.js on
Windows if you don't have it).

**Why this matters:** Most users don't use WSL2. Their Claude Desktop
will run the server directly on Windows. That uncovers bugs WSL2
hides:

- Path separator issues (`/` vs `\`)
- File permission differences (mode `0o600` behaves differently)
- Home directory path differences (`C:\Users\you` vs `/home/you`)

### Prerequisites

Install Node.js on Windows (not WSL2):

1. Open PowerShell (not WSL2).
2. Check: `node --version`.
3. If not installed, get it from https://nodejs.org/ and install.

### Steps

1. Open PowerShell.

2. Copy the project from WSL2 to a native Windows location. The
   Windows side of the WSL bridge can't handle the symlinks in
   `node_modules`, so we copy the source (excluding build outputs)
   and rebuild on Windows.

   ```powershell
   # Substitute <distro>, <your-wsl-user>, <your-windows-user>
   robocopy \\wsl$\<distro>\home\<your-wsl-user>\cowork-genealogy `
            C:\Users\<your-windows-user>\cowork-genealogy `
            /E /XD node_modules build releases .git
   ```

   What each flag does:
   - `/E` — copy all subdirectories
   - `/XD node_modules build releases .git` — skip these dirs.
     `node_modules` is the source of the symlink breakage; `build`
     and `releases` will be regenerated; `.git` is excluded so we
     don't drag history (drop it from the exclusion if you want git
     history on the Windows copy too).

   You can pick any destination — `C:\dev\cowork-genealogy`,
   `$HOME\code\cowork-genealogy`, etc. — just be consistent in step
   4 below.

3. Install and build from PowerShell, **in the Windows copy**:

   ```powershell
   cd C:\Users\<your-windows-user>\cowork-genealogy\packages\engine\mcp-server
   npm install
   npm run build
   ```

   Watch for errors here — this is where cross-platform bugs appear.

   **PowerShell execution-policy gotcha:** if `npm install` errors
   with "running scripts is disabled on this system," run this once
   and retry:

   ```powershell
   Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
   ```

   This is Microsoft's recommended developer default. It allows
   locally-created scripts (like `npm.ps1`) to run while still
   requiring internet-downloaded scripts to be signed. Affects only
   your user; no admin needed.

4. Update Claude Desktop config for native Windows:

   ```json
   {
     "mcpServers": {
       "genealogy-native": {
         "command": "node",
         "args": ["C:\\Users\\<your-windows-user>\\cowork-genealogy\\packages\\engine\\mcp-server\\build\\index.js"]
       }
     }
   }
   ```

   Use double backslashes or forward slashes. If pointing at WSL2
   files instead:
   ```
   "\\\\wsl$\\<distro>\\home\\<your-wsl-user>\\cowork-genealogy\\packages\\engine\\mcp-server\\build\\index.js"
   ```

   **If you already have a `genealogy-dev` (WSL2) entry,** comment it
   out or remove it for this test. Tools from both servers expose
   the same names (`login`, `place_search`, etc.) and Claude can't reliably
   choose between them, which muddies the Layer 3b signal. After
   3b passes, you can re-add it for daily dev.

5. FULLY restart Claude Desktop.

6. On Windows, the tokens file lives at
   `C:\Users\<you>\.familysearch-mcp\tokens.json`. Wipe any existing:

   ```powershell
   Remove-Item -Force $HOME\.familysearch-mcp\tokens.json -ErrorAction SilentlyContinue
   ```

7. Open a new chat in Claude Desktop and test:

   > "Log me in to FamilySearch."

   Browser opens on Windows → sign in → success.

8. Verify the files on Windows:

   ```powershell
   ls $HOME\.familysearch-mcp\
   ```

   You should see `tokens.json` after a successful login.

### What success looks like

Same as Layer 3a — full login round-trip works — but now it's running
natively on Windows with no WSL2 in the path.

### What failure looks like

- `npm install` or `npm run build` errors → cross-platform code
  issues. Check for hardcoded Linux paths or shell syntax.
- File permissions error on saving `tokens.json` →
  Windows handles `mode: 0o600` differently but `fs.writeFile` should
  still succeed. If it doesn't, file an issue.
- Browser opens but FamilySearch redirects to `localhost:1837` instead
  of `127.0.0.1:1837` → the dev-console registration is wrong. Only
  `http://127.0.0.1:1837/callback` will work with this server.

### Cross-platform gotcha table

| Problem | Fix |
|---------|-----|
| Hardcoded `/` in paths | Use `path.join()` |
| Hardcoded `~` for home | Use `os.homedir()` |
| Using `npx` in config | Use `npx.cmd` on Windows |
| Shell pipelines in code | Avoid — use Node APIs instead |

### You're done when

Login, status, and logout all work in Claude Desktop on **native Windows**,
and the tokens file shows up in
`C:\Users\<you>\.familysearch-mcp\`.

---

## Extra: Manually verifying the refresh path

The refresh path (where an expired token gets renewed behind the
scenes) isn't directly callable from the MCP tools yet — it only
kicks in when an **authenticated** tool like `collections_search` calls
`getValidToken(principal)`. The unit tests cover it thoroughly. To verify it
end-to-end against the live FamilySearch token endpoint:

1. Log in successfully so `tokens.json` exists.
2. Edit the `expiresAt` field to a past timestamp (forces the access
   token to be treated as expired; the refresh token stays intact):

   ```bash
   python3 -c "import json, pathlib; p = pathlib.Path.home() / '.familysearch-mcp' / 'tokens.json'; d = json.loads(p.read_text(encoding='utf-8')); d['expiresAt'] = 0; p.write_text(json.dumps(d), encoding='utf-8')"
   ```

3. Run a one-shot call to `getValidToken`:

   ```bash
   cd ~/cowork-genealogy/packages/engine/mcp-server
   npx tsx -e 'Promise.all([import("./src/auth/refresh.js"), import("./src/auth/principal.js")]).then(([m, p]) => m.getValidToken(p.LOCAL).then(t => console.log("got:", t.slice(0,8)+"…"), e => console.error("err:", e.message)))'
   ```

4. Check `tokens.json` — `expiresAt` should now be in the future
   again, and (per FS docs) `refreshToken` will have rotated to a
   new value:

   ```bash
   python3 -c "import json, pathlib, time; d = json.loads((pathlib.Path.home() / '.familysearch-mcp' / 'tokens.json').read_text()); print(f'expiresAt: {d[\"expiresAt\"]} (in {(d[\"expiresAt\"] - time.time()*1000)/60000:.0f} min)'); print(f'refreshToken present: {bool(d.get(\"refreshToken\"))}')"
   ```

If the refresh call fails with a "re-authenticate" message or
`hasRefreshToken` is `false`, your dev app doesn't have
`offline_access` enabled — see "What failure looks like" in Layer 1.

---

## Quick Reference: Commands

| What | Command |
|------|---------|
| Build server | `cd packages/engine/mcp-server && npm run build` |
| Run tests | `cd packages/engine/mcp-server && npm test` |
| Run Inspector | `npx @modelcontextprotocol/inspector node build/index.js` |
| Check port 1837 | `lsof -i :1837` |
| Wipe stored tokens | `rm -f ~/.familysearch-mcp/tokens.json` |
| Inspect config | `cat ~/.familysearch-mcp/config.json` |
| Check file perms | `stat -c '%a %n' ~/.familysearch-mcp/*` |
| Reconnect in Claude Code | `/mcp` |
| Claude Desktop config | Settings → Desktop app → Extensions → Edit config |
| Claude Desktop logs | Settings → Desktop app → Extensions → (server) → View logs |

---

## Summary: What Each Layer Catches

| Layer | What it tests | Bugs it catches |
|-------|---------------|-----------------|
| 1 - Inspector (not logged in) | Tool registration + error UX | Missing tools, unhelpful error messages |
| 1 - Inspector (dummy key in bundled file) | Browser launch + local server | Port conflicts, browser-open failure |
| 1 - Inspector (real key) | Full OAuth round-trip | URL building, state check, token save |
| 2 - Claude Code | LLM understands the tools | Bad tool descriptions, confusing params |
| 3a - Desktop WSL2 | Full path through WSL2 | WSL2 bridge + port forwarding |
| 3b - Desktop Native | Full path on native Windows | Windows path + permission issues |

**Don't skip layers.** Each one catches bugs the others miss.
