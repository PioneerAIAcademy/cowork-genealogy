"""harness.gate_tags: which tags gate which validators (#3691 item 2)."""

from __future__ import annotations

import ast
from pathlib import Path

from harness.gate_tags import _gate_tags_in, file_gate_tags, validator_gate_tags

VALIDATORS_DIR = Path(__file__).resolve().parents[2] / "validators"

SOURCE = '''
import pytest

def _requires_trap(test):
    if "trap" not in (test.get("tags") or []):
        pytest.skip("no trap")

def test_plain(test):
    if "plain" not in test.get("tags", []):
        pytest.skip("x")

def test_compound(test):
    if test.get("type") != "positive" and "compound" not in test.get("tags", []):
        pytest.skip("x")

def test_exclusion(test):
    if "excluded" in test.get("tags", []):
        pytest.skip("x")

def test_ungated(test):
    assert True

def test_returns_instead_of_skipping(test):
    if "not-a-gate" not in test.get("tags", []):
        return

def test_via_helper(test):
    _requires_trap(test)

def report_only(test):
    if "reported" not in test.get("tags", []):
        pytest.skip("x")
'''


def test_per_validator_map():
    assert validator_gate_tags(SOURCE) == {
        "test_plain": {"plain"},
        "test_compound": {"compound"},
        "test_exclusion": set(),
        "test_ungated": set(),
        "test_returns_instead_of_skipping": set(),
        "test_via_helper": {"trap"},
    }


def test_file_view_counts_every_gate_including_report_functions():
    assert file_gate_tags(SOURCE) == {"plain", "compound", "trap", "reported"}


def test_star_import_resolves_through_the_sibling_callback():
    sibling = {"shared": 'import pytest\ndef test_shared(test):\n    if "s" not in test.get("tags", []):\n        pytest.skip("x")\n'}
    source = "from shared import *\nfrom missing import *\ndef test_local(test):\n    pass\n"
    assert validator_gate_tags(source, sibling=sibling.get) == {
        "test_shared": {"s"},
        "test_local": set(),
    }


def test_unparseable_or_absent_source_is_empty():
    assert validator_gate_tags("def (") == {}
    assert validator_gate_tags(None) == {}
    assert file_gate_tags("def (") == set()
    assert file_gate_tags(None) == set()


