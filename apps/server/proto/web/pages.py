"""The chat-off tier's own pages (#4001): ``/`` signed out (onboarding) and signed in
(account, projects and OpenRouter).

A top-level module, like ``policies.py``. No absolute links: the edge strips a path prefix (``auth.base_path()``), and ``/`` is served with its
trailing slash, so a relative ``api/...`` resolves under the prefix.

Every interpolated value goes through ``html.escape``. A project label comes from the
agent-written ``research.json``, so an unescaped label would be stored XSS on the page
that holds the deletion code.

Lines that begin "Placeholder" wait on something that is not ours to supply here: the
feedback address.
"""

from __future__ import annotations

from html import escape
from typing import Any, Literal

CONNECTOR_NAME = "Genealogy Research"
# The skills plugin, as .github/workflows/plugin-release.yml publishes it (release-links.test.ts).
PLUGIN_DOWNLOAD_URL = "https://github.com/PioneerAIAcademy/cowork-genealogy/releases/download/plugin-latest/genealogy-plugin.zip"
OPENROUTER_KEYS_URL = "https://openrouter.ai/settings/keys"

_HEAD = """<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title}</title>
<style>
body {{ font-family: system-ui, sans-serif; max-width: 42rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }}
code {{ background: #f2f2f2; padding: 0 .25rem; }}
.note {{ color: #555; }}
</style>
</head>
<body>
"""

def _foot(up: str = "") -> str:
    """The footer. ``up`` is the relative step back to the tier's root: "" on ``/``,
    "../" on ``/upload/<id>``, so the links keep the prefix the edge strips."""
    return f"""<p class="note"><a href="{up}privacy">Privacy</a> · <a href="{up}terms">Terms</a></p>
</body>
</html>
"""


_FOOT = _foot()

# POST from a page, then reload: a <form> would land the browser on the route's JSON.
# Relative URLs, so the prefix the edge strips stays on.
_POST_AND_RELOAD = """<script>
async function postAndReload(path, body, then) {
  const r = await fetch(path, {method: "POST", credentials: "same-origin",
    headers: body ? {"Content-Type": "application/json"} : {}, body: body ? JSON.stringify(body) : undefined});
  if (!r.ok) { alert("That did not work (" + r.status + "). Reload the page and try again."); return; }
  if (then) location.assign(then); else location.reload();
}
</script>
"""


def _setup_steps(connector_url: str | None) -> str:
    """The setup steps, on both pages (the plan's D4). The user adds the connector by its
    address, then uploads the skills plugin. ``connector_url`` is that address, or None when the tier
    serves no connector sign-in (no ``OAUTH_ISSUER``): it has no address of its own to give,
    since on the compose stack ``/mcp`` is on the tools port and not on this origin, so
    step 1 says so instead of guessing one. The note for an earlier tester stays outside the
    list, so the list is still the four steps."""
    name = f"<strong>{escape(CONNECTOR_NAME)}</strong>"
    if connector_url:
        naming = f"Name it {name} and enter <code>{escape(connector_url)}</code>."
    else:
        naming = f"Name it {name}. The connector address is not configured on this server."
    return f"""<p><strong>Tested the earlier beta?</strong> Remove its plugin first. In Claude, open Settings,
then Plugins. Open the {name} plugin and remove it. It calls tools this server no
longer has. Start a new chat afterwards.</p>
<ol>
<li>In Claude, open Settings, then Plugins, then Browse plugins. Choose Add, then Add custom connector. {naming} Keep the OAuth
client on "Use Claude's published identity". If {name} is already listed, keep it and go to step 2.</li>
<li>Connect it and sign in with FamilySearch. That one connection covers claude.ai and Claude Desktop.</li>
<li>In Settings, then Plugins, open {name} and set each of its tool groups to <strong>Always allow</strong>. Chosen at a
prompt in Claude Desktop it is not saved, and Claude then asks before every call.</li>
<li>Download <a href="{PLUGIN_DOWNLOAD_URL}">genealogy-plugin.zip</a>, the skills plugin, and leave it zipped. In Claude
Desktop, open Settings, then Plugins, then Browse plugins. Choose Add, then Upload plugin, and pick that file. Then quit
Claude Desktop completely and open it again.</li>
</ol>"""


def signed_out_page(*, sign_in: Literal["familysearch", "dev"] | None, connector_url: str | None) -> str:
    """Onboarding, the plan's D4. ``sign_in`` picks this page's own sign-in control, under
    the steps: FamilySearch when it is configured, the dev-login button locally, or neither
    (a line saying sign-in is off). Connecting from Claude creates the account, so the
    control comes after the steps. ``connector_url`` is the address step 1 gives (see
    ``_setup_steps``); it has no default, so a caller that forgets it fails rather than
    shipping a page that says the connector is not configured."""
    what = "to see your account or download your earlier work."
    if sign_in == "familysearch":
        line = f'Once you have connected, <a href="auth/familysearch/login">sign in here with FamilySearch</a> {what}'
    elif sign_in == "dev":
        line = ('Once you have connected, <button type="button" onclick="postAndReload(\'auth/dev-login\', {})">'
                f"sign in (local dev)</button> {what}" + _POST_AND_RELOAD)
    else:
        line = "Sign-in is not configured on this server."
    return (
        _HEAD.format(title="Genealogy Research beta")
        + f"""<h1>Genealogy Research beta</h1>
<h2>Get started</h2>
{_setup_steps(connector_url)}
<p>{line}</p>
<h2>Before you start</h2>
<ul>
<li><strong>Where research runs.</strong> In an ordinary chat at claude.ai or in Claude Desktop. This server keeps no
research of yours: Claude keeps it in a tree named AI Research in your own FamilySearch account.</li>
<li><strong>Any Claude plan works.</strong> On a Free plan, this must be your one custom connector.</li>
<li><strong>Living people.</strong> Do not store information about living people.</li>
<li><strong>This is a beta.</strong> Your AI Research tree is public on FamilySearch, with its living people hidden
from everyone but you. Don't rename it: the next chat would start a new one.</li>
<li><strong>No desktop extension.</strong> Turn the Genealogy Research desktop extension off on that Claude account,
under Settings → Desktop app → Extensions on each computer, or use a second Claude account.</li>
<li><strong>Signing in again.</strong> When FamilySearch ends your session, Claude's reply gives a sign-in link.
Sign in, go back to the chat and say "continue", and the step that stopped runs again. In Claude Desktop the link
is plain text, so copy it into a browser. If Claude shows a "Reconnect a connector" card, click Reconnect and
approve in the browser.</li>
<li><strong>Feedback.</strong> Email it with the conversation pasted in, because this server does not store your
conversations. Placeholder: the feedback address has not been supplied yet.</li>
<li><strong>Team and Enterprise plans.</strong> An Owner or Primary Owner adds the connector under Organization
settings, then Connectors: Add, then Custom, then Web. Each person then opens Settings, then Plugins,
finds it (tagged Custom) and chooses Connect.</li>
</ul>
"""
        + _FOOT
    )


def signed_in_page(
    *,
    email: str,
    familysearch_id: str | None,
    account_id: str,
    deletion_code: str,
    projects: list[dict[str, Any]],
    openrouter_linked: bool | None,
    connector_url: str | None,
    uploadable: frozenset[str] = frozenset(),
) -> str:
    """The signed-in ``/``. ``openrouter_linked`` None means linking is off, and the page
    shows no OpenRouter section at all. ``uploadable`` is the projects that get an Upload
    link: none with UPLOADS_ENABLED off, and only ids the upload page takes. ``projects`` are
    the ones the earlier beta stored: this server starts none, so the section shows only when
    there are some, for the Download links. ``connector_url`` is as for ``signed_out_page``.
    The setup steps stay on the page: once sign-out also ends the connector's tokens, "sign
    out to see them" would undo the connection."""
    # A user with no FamilySearch id (dev-login) is not shown as a FamilySearch account.
    who = (f"Signed in with the FamilySearch account {escape(email)} "
           f"(FamilySearch id <code>{escape(familysearch_id)}</code>)." if familysearch_id
           else f"Signed in as {escape(email)}.")
    if projects:
        items = []
        for p in projects:
            pid = escape(str(p["id"]))
            label = p.get("label")
            name = escape(label) if isinstance(label, str) and label else "<em>Untitled project</em>"
            upload = f'<a href="upload/{pid}">Upload a file</a> · ' if p["id"] in uploadable else ""
            items.append(f'<li>{name} — {upload}<a href="api/projects/{pid}/download">Download</a></li>')
        projects_section = (
            "<h2>Your earlier projects</h2>\n"
            '<p class="note">From the earlier beta. This server starts no new ones, so download what you want to keep.</p>\n'
            "<ul>\n" + "\n".join(items) + "\n</ul>\n"
        )
    else:
        projects_section = ""
    return (
        _HEAD.format(title="Genealogy Research beta")
        + f"""<h1>You're signed in</h1>
<p>{who}</p>
<p><strong>Go back to Claude and say "continue".</strong></p>
<details><summary>Setup steps</summary>
{_setup_steps(connector_url)}</details>
{projects_section}{_openrouter_section(openrouter_linked)}<h2>Your account</h2>
<p>Account id: <code>{escape(account_id)}</code><br>
Deletion code: <code>{escape(deletion_code)}</code></p>
<p class="note">To have your account and projects deleted, email the feedback address with both.
Placeholder: the feedback address has not been supplied yet. Keep the deletion code private.</p>
<p><button type="button" onclick="postAndReload('auth/logout')">Sign out</button></p>
{_POST_AND_RELOAD}"""
        + _FOOT
    )


def refused_page(message: str, *, up: str = "") -> str:
    """A page for a session the tier refuses: the reason in plain text, never the account
    data. ``message`` is escaped whole, so no caller can put markup in it. ``up`` as for
    ``_foot``: "../" when served from ``/upload/<id>``, so Sign out and the footer resolve."""
    # From /upload/<id>, a reload after sign-out would send the browser round sign-in again.
    sign_out = f"postAndReload('{up}auth/logout', null, '{up}')" if up else "postAndReload('auth/logout')"
    return (
        _HEAD.format(title="Genealogy Research beta")
        + f"""<h1>You can't use the beta with this account</h1>
<p>{escape(message)}</p>
<p><button type="button" onclick="{sign_out}">Sign out</button></p>
{_POST_AND_RELOAD}"""
        + _foot(up)
    )


def consent_page(*, signed_request: str, client_name: str, redirect_host: str) -> str:
    """The connector's consent page (#3997, ``GET /connect``): who is asking, what agreeing
    gives them, and one button. A plain form, not ``postAndReload``: the answer is a redirect
    to FamilySearch, which a navigation follows and a ``fetch`` cannot. ``signed_request``
    rides back in a hidden field; it is our own signed token, escaped all the same."""
    return (
        _HEAD.format(title=f"Connect {escape(client_name)} to {CONNECTOR_NAME}")
        + f"""<h1>Connect {escape(client_name)} to {CONNECTOR_NAME}</h1>
<p><strong>{escape(client_name)}</strong> ({escape(redirect_host)}) is asking to connect to your
{CONNECTOR_NAME} account.</p>
<p><strong>Continue only if you just clicked Connect in {escape(client_name)} yourself.</strong> Connecting gives that
{escape(client_name)} account access to your FamilySearch sign-in and to your projects here.</p>
<p>Next you sign in with FamilySearch.</p>
<p class="note">This is a beta. Everything stored here is deleted when the beta ends. By continuing you agree to
the <a href="terms">Terms</a> and the <a href="privacy">Privacy policy</a>.</p>
<form method="post" action="connect">
<input type="hidden" name="request" value="{escape(signed_request, quote=True)}">
<p><button type="submit">Agree and sign in with FamilySearch</button></p>
</form>
"""
        + _FOOT
    )


def consent_refused_page(message: str) -> str:
    """The consent step's refusal: a request that is missing, altered or older than its ten
    minutes, or a POST from another site. ``message`` is escaped whole."""
    return (_HEAD.format(title="Connection not started")
            + f"<h1>This connection didn't start</h1>\n<p>{escape(message)}</p>\n" + _FOOT)


def not_found_page() -> str:
    """``/upload/<id>`` for a project that is missing or someone else's: one page for both,
    so the answer does not confirm the id exists."""
    return (_HEAD.format(title="Not found")
            + '<h1>Project not found</h1>\n<p><a href="../">Back to your projects</a></p>\n' + _foot("../"))


# The upload page's script. pdf.js reads the text layer in the browser; the file and its
# text go to POST /api/projects/{id}/files in one request, with an upload progress bar.
# Every message is set with textContent, never innerHTML.
_UPLOAD_SCRIPT = r"""<script type="module">
const form = document.getElementById("upload");
const input = document.getElementById("file");
const button = document.getElementById("send");
const bar = document.getElementById("progress");
const status = document.getElementById("status");
const project = form.dataset.project;

function say(text, error) {
  status.textContent = text;
  status.className = error ? "error" : "";
}

// --- text layer: start (tests/test_pdfjs_vendored.py runs this block under Node) ---
// The vendored version (static/pdfjs/README.md), in both URLs, so after an upgrade a
// cached old file is never paired with a new one: pdf.js refuses a mismatched worker.
const PDFJS_VERSION = "6.4.299";
const PDFJS_DIR = new URL("../pdfjs/", location.href);
let pdfjsLib = null;

// Loaded on the first PDF only, so a pdf.js that fails to load never blocks an image. A
// failure here is marked notLoaded: the file may be fine, and the patron is told so.
async function loadPdfjs() {
  if (pdfjsLib === null) {
    try {
      const lib = await import(new URL(`pdf.min.mjs?v=${PDFJS_VERSION}`, PDFJS_DIR).href);
      lib.GlobalWorkerOptions.workerSrc = new URL(`pdf.worker.min.mjs?v=${PDFJS_VERSION}`, PDFJS_DIR).href;
      pdfjsLib = lib;
    } catch (err) {
      throw Object.assign(new Error("pdf.js did not load"), { cause: err, notLoaded: true });
    }
  }
  return pdfjsLib;
}

// One line per pdf.js line (item.hasEOL), so a register's rows stay rows: name, age and
// place keep to the line they share in the record. Items join with nothing between them:
// pdf.js starts an item at every font change, even mid-word ("J" bold, "ohn"), and adds
// its own space item where the glyphs leave a gap.
function pageText(items) {
  return items
    .map((item) => item.str + (item.hasEOL ? "\n" : ""))
    .join("")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line)
    .join("\n");
}

// The text layer, one block per page under a "--- Page N ---" marker, or "" when the PDF
// has none (a scan). A file that is not a PDF has no text layer to read. A PDF is known
// by its first bytes, as the upload route knows it (project_blobs.sniff), not by its name
// or type. Throws when pdf.js cannot load or read the file; the caller decides what to
// tell the patron.
async function textLayer(file) {
  const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  if (String.fromCharCode(...head) !== "%PDF-") return "";
  const lib = await loadPdfjs();
  // A CID font with no /ToUnicode table (common in CJK PDFs) needs the predefined CMap
  // named by its /Encoding; without cMapUrl, pdf.js cannot resolve one and the text comes
  // back empty or garbled. cMapPacked is already pdf.js's default; named for clarity.
  const cMapUrl = new URL("cmaps/", PDFJS_DIR).href;
  // pdf.js 6 cleans up through the loading task: the document has no destroy().
  const task = lib.getDocument({
    data: new Uint8Array(await file.arrayBuffer()), verbosity: 0, cMapUrl, cMapPacked: true,
  });
  try {
    const doc = await task.promise;
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      say(`Reading the PDF's text: page ${n} of ${doc.numPages}…`);
      pages.push(pageText((await (await doc.getPage(n)).getTextContent()).items));
    }
    if (!pages.some((page) => page)) return "";
    return pages.map((page, i) => `--- Page ${i + 1} ---\n${page}`).join("\n\n");
  } finally {
    await task.destroy();
  }
}
// --- text layer: end ---

// UPLOAD_MAX_BYTES in project_blobs.py: refused here before the file is read or sent.
const MAX_BYTES = 26214400;

function send(file, text) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `../api/projects/${project}/files`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        bar.value = Math.round((e.loaded / e.total) * 100);
        say(`Uploading… ${bar.value}%`);
      }
    };
    xhr.onload = () => resolve(xhr);
    // Every way the request can end settles the promise, so the button never stays disabled.
    xhr.onerror = xhr.onabort = xhr.ontimeout = () => resolve(null);
    const body = new FormData();
    body.append("file", file);
    if (text) body.append("text", text);
    xhr.send(body);
  });
}

// The upload route's refusals (POST /api/projects/{id}/files), in the patron's words.
const TOO_BIG = "The file is too large. A file and its text together must be under 25 MB.";
const REFUSED = {
  401: "Your sign-in has ended. Reload this page to sign in again.",
  403: "This account can no longer use the beta. Reload this page to see why.",
  404: "This project was not found, or uploads are turned off.",
  413: TOO_BIG,
  415: "TIFF and HEIC images are not accepted. Save the page as JPEG or PNG and upload that.",
  422: "This PDF has more than one page and no text in it, so it looks like a scan. Upload its pages one at a time, as separate files.",
  503: "Uploads are not available right now. Try again later.",
};
// A 422 after pdf.js could not load or read the file is not a scan: say what happened.
const NOT_LOADED = "The PDF reader did not load, so this PDF's text could not be read here, and a PDF of several pages needs its text. Reload the page and try again.";
const UNREADABLE = "This PDF's text could not be read here (it may be password-protected or damaged), and a PDF of several pages needs its text. Save it again as a PDF without a password, or upload its pages one at a time.";

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = input.files[0];
  if (!file) { say("Choose a file first.", true); return; }
  if (file.size > MAX_BYTES) { say(TOO_BIG, true); return; }
  button.disabled = true;
  let text = "";
  let failed = null;  // "load" (pdf.js did not load) or "read" (it could not read the file)
  try {
    text = await textLayer(file);
  } catch (err) {
    // Sent with no text layer, and the route decides. Logged, so it is not silent.
    console.error("Reading the PDF's text failed:", err);
    failed = err && err.notLoaded ? "load" : "read";
  }
  bar.value = 0;
  bar.hidden = false;
  say("Uploading…");
  const xhr = await send(file, text);
  bar.hidden = true;
  button.disabled = false;
  if (xhr === null) { say("The upload did not reach the server. Check your connection and try again.", true); return; }
  let body = {};
  try { body = JSON.parse(xhr.responseText); } catch (err) { body = {}; }
  if (xhr.status === 200) {
    say(`Uploaded ${body.path}` + (body.textPath ? ", with its text layer."
      : failed === "load" ? ". The PDF reader did not load, so no text layer was saved."
      : failed === "read" ? ". Its text could not be read here, so no text layer was saved." : ". No text layer was found in it."));
    form.reset();
  } else if (xhr.status === 429) {
    const wait = xhr.getResponseHeader("Retry-After");
    say(`Other uploads are in progress. Try again${wait ? ` in ${wait} seconds` : " shortly"}.`, true);
  } else if (xhr.status === 422 && failed) {
    say(failed === "load" ? NOT_LOADED : UNREADABLE, true);
  } else if (REFUSED[xhr.status]) {
    say(REFUSED[xhr.status], true);
  } else {
    say(`The upload failed (${xhr.status}${body.detail ? `: ${body.detail}` : ""}).`, true);
  }
});
</script>
"""


def upload_page(*, project_id: str, label: str | None) -> str:
    """``/upload/<id>`` for the project's owner: choose a file, pdf.js reads a PDF's text
    layer in the browser, and both go to the upload route with a progress bar. Served at
    ``/upload/<id>`` (no trailing slash), so every link and import steps up with "../"."""
    name = escape(label) if isinstance(label, str) and label else "<em>Untitled project</em>"
    return (
        _HEAD.format(title="Upload a file")
        .replace("</style>", "progress { width: 100%; }\n.error { color: #b00020; }\n</style>")
        + f"""<h1>Upload a file</h1>
<p>To the project {name}.</p>
<p class="note">A PDF's text is read here in your browser and saved beside the file, so the research agent can
read it. A PDF of several pages with no text (a scan) is refused: upload its pages one at a time.
JPEG and PNG images are accepted; TIFF and HEIC are not.</p>
<form id="upload" data-project="{escape(project_id)}">
<p><input type="file" id="file" name="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"></p>
<p><button type="submit" id="send">Upload</button></p>
<progress id="progress" max="100" value="0" hidden></progress>
<p id="status" role="status" aria-live="polite"></p>
</form>
<p><a href="../">Back to your projects</a></p>
{_UPLOAD_SCRIPT}"""
        + _foot("../")
    )


def _openrouter_section(linked: bool | None) -> str:
    if linked is None:
        return ""
    keys = f'<a href="{OPENROUTER_KEYS_URL}">OpenRouter\'s key settings</a>'
    if linked:
        body = f"""<p>Your OpenRouter account is linked.</p>
<p><strong>The linked key has no spending limit.</strong> Set one in {keys}.</p>
<p><button type="button" onclick="postAndReload('openrouter/unlink')">Unlink</button>
<span class="note">Unlinking forgets the key here only. Delete it in {keys} when you are done.</span></p>"""
    else:
        body = f"""<p><a href="openrouter/link">Link your OpenRouter account</a>.</p>
<p class="note">OpenRouter creates the key with no spending limit. After linking, set one in {keys},
and delete the key there when you are done.</p>"""
    return f"<h2>OpenRouter</h2>\n{body}\n"
