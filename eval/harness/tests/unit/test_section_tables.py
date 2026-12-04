"""The harness copy of the engine's section table, pinned to it.

The harness cannot import validator.ts, so a new research.json section is added
to the copy by hand. A section missing from `SECTION_ID_PREFIX` gets no
synthesised id in a replay, which shows up as a failure nowhere else.
"""

import re
from pathlib import Path

from harness.replay import SECTION_ID_PREFIX

REPO = Path(__file__).resolve().parents[4]


def _engine_id_prefixes() -> dict[str, str]:
    source = (REPO / "packages/engine/mcp-server/src/validation/validator.ts").read_text(encoding="utf-8")
    block = source[source.index("export const ID_PREFIXES"):]
    block = block[: block.index("};")]
    table = dict(re.findall(r'^\s*"?([a-z_]+)"?\s*:\s*"([a-z]+_)"', block, re.MULTILINE))
    assert "questions" in table, "premise gone: ID_PREFIXES not found in validator.ts"
    return table


def test_replay_prefixes_are_the_engines_for_every_list_section():
    """`project` is the one object section; it gets no synthesised id."""
    engine = _engine_id_prefixes()
    engine.pop("project")
    assert SECTION_ID_PREFIX == engine


