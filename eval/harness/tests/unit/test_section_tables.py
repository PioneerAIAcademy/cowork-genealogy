"""The harness's section table, pinned to research.schema.json.

A new research.json section is added to `SECTION_ID_PREFIX` by hand. A section
missing from it gets no synthesised id in a replay, which shows up as a failure
nowhere else.
"""

import json
import re
from pathlib import Path

from harness.replay import SECTION_ID_PREFIX

REPO = Path(__file__).resolve().parents[4]


def _item_schema(schema: dict, prop: dict) -> dict:
    items = prop.get("items", {})
    ref = items.get("$ref")
    return schema["$defs"][ref.split("/")[-1]] if ref else items


def _id_prefix(item: dict) -> str | None:
    pattern = item.get("properties", {}).get("id", {}).get("pattern", "")
    m = re.match(r"\^([a-z]+_)", pattern)
    return m.group(1) if m else None


def _schema_id_prefixes() -> dict[str, str]:
    schema = json.loads(
        (REPO / "docs/specs/schemas/research.schema.json").read_text(encoding="utf-8")
    )
    table: dict[str, str] = {}
    for name, prop in schema["properties"].items():
        if prop.get("type") != "array":
            continue
        item = _item_schema(schema, prop)
        prefix = _id_prefix(item)
        if prefix:
            table[name] = prefix
        for sub_name, sub in item.get("properties", {}).items():
            if sub.get("type") == "array" and name == "plans" and sub_name == "items":
                sub_prefix = _id_prefix(_item_schema(schema, sub))
                if sub_prefix:
                    table["plan_items"] = sub_prefix
    assert "questions" in table and "plan_items" in table, "premise gone: no id patterns in the schema"
    return table


def test_replay_prefixes_are_the_schemas_for_every_list_section():
    assert SECTION_ID_PREFIX == _schema_id_prefixes()
