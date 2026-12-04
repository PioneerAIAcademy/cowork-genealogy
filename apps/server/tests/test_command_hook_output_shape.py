"""A COMMAND hook must spell the stop key `continue`, not `continue_`.

Both spellings look right and only one works, per context, and getting it wrong
fails SILENTLY: the CLI sees an unrecognised key, drops the stop, and the hook
reads as one with no opinion. There is no error and no log line.

  * An SDK **callback** returns a dict that `claude_agent_sdk`'s
    `_convert_hook_output_for_cli` rewrites (`_internal/query.py:62-74`,
    `continue_` -> `continue`). So the prototype's `_halt`
    (`proto/worker/options.py:392`) spelling it `continue_` is CORRECT.
  * A **command** hook prints JSON to stdout and the CLI reads it directly.
    No SDK is in that path, so `continue_` is never renamed and the stop is
    silently lost.

Caught on a hand-install of the phase-0 Cowork probe (2026-10-19), which had the
callback spelling in a command hook. Had it run, item 9 would have measured a
plain deny, found the turn did not end, and recorded "a halt cannot end a Cowork
turn" -- a false negative about the one question the probe exists to answer, and
the exact shape its own VOID gate was built to prevent.

The command-hook direction went with the plugin's hooks.json, which left main
with the plugin; the callback that legitimately uses `continue_` must keep it.
"""
from __future__ import annotations

from pathlib import Path


SERVER = Path(__file__).resolve().parents[1]


def test_the_prototype_callback_keeps_the_callback_spelling():
    """The other direction. `_halt` is a CALLBACK and `continue_` is right there;
    'fixing' it to `continue` would break the prototype's only turn-ender."""
    src = (SERVER / "proto" / "worker" / "options.py").read_text(encoding="utf-8")
    assert '"continue_": False' in src, (
        "proto/worker/options.py no longer emits `continue_`. That spelling is "
        "CORRECT in an SDK callback, which _halt is: the SDK renames it to "
        "`continue` for the CLI. Changing it to `continue` would send a key the "
        "SDK does not rename and the CLI does not expect."
    )
