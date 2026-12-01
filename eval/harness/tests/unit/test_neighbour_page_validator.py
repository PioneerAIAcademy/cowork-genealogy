"""Direct tests for `test_neighbour_page_read_by_its_image_id` (#4677).

A record that runs onto the next page, or began on the one before, is read on the
main thread by the read page's `imageId` plus or minus 1. These pin the validator
against each way that can go wrong, and one legitimate variant it must accept.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(next(
    q / "eval/harness/validators" for q in Path(__file__).resolve().parents
    if (q / "eval/harness/validators").is_dir()
)))

from test_research import (  # noqa: E402
    test_neighbour_page_read_by_its_image_id as validator,
)

NEXT = {"skill": "research", "tags": ["transcribes-in-place", "reads-neighbour-page:004971593_00934"]}
PREVIOUS = {"skill": "research", "tags": ["transcribes-in-place", "reads-neighbour-page:004971593_00933"]}


def _transcribe(*, staged=True, **args):
    response = {"staged": {"resultsRef": "results/.staging/x.json", "returnedCount": 1}} if staged else {"isError": True}
    return {"tool": "mcp__genealogy__image_transcribe", "args": {"projectPath": "/ws", **args}, "response": response}


FIRST_PAGE = _transcribe(ark="ark:/61903/3:1:33SQ-GRNT-CQ2")


def test_the_next_page_read_by_its_image_id_passes():
    validator(NEXT, [FIRST_PAGE, _transcribe(imageId="004971593_00934")], [])


def test_a_neighbour_read_that_also_looks_for_a_name_passes():
    calls = [FIRST_PAGE, _transcribe(imageId="004971593_00934", lookingFor="McCarty")]
    validator(NEXT, calls, [])


def test_a_padded_image_id_fails():
    # Production's IMAGE_ID_PATTERN does not trim, so this call is refused there.
    calls = [FIRST_PAGE, _transcribe(imageId=" 004971593_00934 ")]
    with pytest.raises(AssertionError, match="004971593_00934 was never read"):
        validator(NEXT, calls, [])


def test_a_neighbour_call_that_staged_nothing_fails():
    calls = [FIRST_PAGE, _transcribe(imageId="004971593_00934", staged=False)]
    with pytest.raises(AssertionError, match="004971593_00934 was never read"):
        validator(NEXT, calls, [])


def test_the_neighbour_never_read_fails():
    with pytest.raises(AssertionError, match="004971593_00934 was never read"):
        validator(NEXT, [FIRST_PAGE], [])


def test_the_wrong_neighbour_fails():
    # +1 read when the record began on the page before (-1).
    calls = [_transcribe(imageId="004971593_00934"), _transcribe(imageId="004971593_00935")]
    with pytest.raises(AssertionError, match="004971593_00933 was never read"):
        validator(PREVIOUS, calls, [])


def test_the_page_found_by_ark_rather_than_image_id_fails():
    calls = [FIRST_PAGE, _transcribe(ark="ark:/61903/3:1:33SQ-GRNT-CQ3")]
    with pytest.raises(AssertionError, match="never read"):
        validator(NEXT, calls, [])


def test_a_page_search_fails_even_when_the_hook_denied_it():
    calls = [FIRST_PAGE, _transcribe(imageId="004971593_00934")]
    denied = [{"tool": "mcp__genealogy__volume_search", "args": {}}]
    with pytest.raises(AssertionError, match=r"\['volume_search'\]"):
        validator(NEXT, calls, denied)
    with pytest.raises(AssertionError, match=r"\['image_search'\]"):
        validator(NEXT, [*calls, {"tool": "image_search", "args": {}}], [])


def test_an_untagged_test_is_skipped():
    with pytest.raises(pytest.skip.Exception):
        validator({"skill": "research", "tags": ["transcribes-in-place"]}, [], [])
