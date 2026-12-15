"""The web tier's own pages (#4001): ``/`` signed out (onboarding) and signed in
(the account), and the connector's consent page.

A top-level module, like ``policies.py``. No absolute links: the edge strips a path prefix (``auth.base_path()``), and ``/`` is served with its
trailing slash, so a relative ``auth/...`` resolves under the prefix.

Every interpolated value goes through ``html.escape``.

Lines that begin "Placeholder" wait on something that is not ours to supply here: the
feedback address.
"""

from __future__ import annotations

from html import escape
from typing import Literal

CONNECTOR_NAME = "Genealogy Research"
# The skills plugin, as .github/workflows/plugin-release.yml publishes it (release-links.test.ts).
PLUGIN_DOWNLOAD_URL = "https://github.com/PioneerAIAcademy/cowork-genealogy/releases/download/plugin-latest/genealogy-plugin.zip"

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

_FOOT = """<p class="note"><a href="privacy">Privacy</a> · <a href="terms">Terms</a></p>
</body>
</html>
"""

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
    what = "to see your account."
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
<li><strong>Where research runs.</strong> In an ordinary chat at claude.ai or in Claude Desktop. Claude keeps your
research in a tree named AI Research in your own FamilySearch account.</li>
<li><strong>What this server keeps.</strong> Your account (your FamilySearch email and id) and your FamilySearch
sign-in, encrypted. None of your research and none of your conversations.</li>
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
    connector_url: str | None,
) -> str:
    """The signed-in ``/``. ``connector_url`` is as for ``signed_out_page``. The setup steps
    stay on the page: sign-out also ends the connector's tokens, so "sign out to see them"
    would undo the connection."""
    # A user with no FamilySearch id (dev-login) is not shown as a FamilySearch account.
    who = (f"Signed in with the FamilySearch account {escape(email)} "
           f"(FamilySearch id <code>{escape(familysearch_id)}</code>)." if familysearch_id
           else f"Signed in as {escape(email)}.")
    return (
        _HEAD.format(title="Genealogy Research beta")
        + f"""<h1>You're signed in</h1>
<p>{who}</p>
<p><strong>Go back to Claude and say "continue".</strong></p>
<details><summary>Setup steps</summary>
{_setup_steps(connector_url)}</details>
<h2>Your account</h2>
<p>Account id: <code>{escape(account_id)}</code><br>
Deletion code: <code>{escape(deletion_code)}</code></p>
<p class="note">To have your account deleted, email the feedback address with both.
Placeholder: the feedback address has not been supplied yet. Keep the deletion code private.</p>
<p><button type="button" onclick="postAndReload('auth/logout')">Sign out</button></p>
{_POST_AND_RELOAD}"""
        + _FOOT
    )


def refused_page(message: str) -> str:
    """A page for a session the tier refuses: the reason in plain text, never the account
    data. ``message`` is escaped whole, so no caller can put markup in it."""
    return (
        _HEAD.format(title="Genealogy Research beta")
        + f"""<h1>You can't use the beta with this account</h1>
<p>{escape(message)}</p>
<p><button type="button" onclick="postAndReload('auth/logout')">Sign out</button></p>
{_POST_AND_RELOAD}"""
        + _FOOT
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
{escape(client_name)} account access to your FamilySearch sign-in.</p>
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
