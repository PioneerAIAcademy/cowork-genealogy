"""Tests for harness.snapshot — normalize() and the hashes built on it.

The test vectors below pin the normalize() contract byte-for-byte.
"""

import json
from pathlib import Path


from harness.snapshot import hash_content, hash_file, normalize

REPO_ROOT = Path(__file__).resolve().parents[4]


# ---- normalize contract --------------------------------------------------


def test_normalize_json_sorts_keys_and_pretty_prints():
    raw = b'{"b": 2, "a": 1}'
    out = normalize("eval/foo.json", raw)
    assert out == '{\n  "a": 1,\n  "b": 2\n}\n'


def test_normalize_json_strips_cosmetic_test_fields():
    raw = json.dumps({
        "test": {
            "id": "ut_001",
            "name": "human-readable name",
            "description": "longer prose",
            "tags": ["foo"],
            "skill": "search-familysearch-wiki",
        },
        "input": {"user_message": "do the thing"},
    }).encode()
    out = normalize("eval/tests/unit/search-familysearch-wiki/ut_001.json", raw)
    parsed = json.loads(out)
    # Cosmetic stripped; grading-relevant kept.
    assert "name" not in parsed["test"]
    assert "description" not in parsed["test"]
    # tags is NOT cosmetic — it selects validators (issue #2694).
    assert parsed["test"]["tags"] == ["foo"]
    assert parsed["test"]["id"] == "ut_001"
    assert parsed["test"]["skill"] == "search-familysearch-wiki"


def test_tag_edit_changes_normalized_output():
    """A tag edit is substantive — it selects validators (issue #2694)."""
    base = {
        "test": {"id": "ut_001", "skill": "s", "name": "n",
                 "description": "d", "tags": ["grade:trigger"], "type": "positive"},
        "input": {"user_message": "m"},
    }
    path = "eval/tests/unit/s/ut_001.json"
    out_a = normalize(path, json.dumps(base).encode())

    edited = {**base, "test": {**base["test"], "tags": ["1850-census"]}}
    out_b = normalize(path, json.dumps(edited).encode())

    assert out_a != out_b, "tag edit must change normalized output"


def test_name_description_edit_does_not_change_normalized_output():
    """Name and description edits remain cosmetic — no hash change."""
    base = {
        "test": {"id": "ut_001", "skill": "s", "name": "original",
                 "description": "original desc", "tags": ["a"], "type": "positive"},
        "input": {"user_message": "m"},
    }
    path = "eval/tests/unit/s/ut_001.json"
    out_a = normalize(path, json.dumps(base).encode())

    edited = {**base, "test": {**base["test"], "name": "RENAMED", "description": "NEW desc"}}
    out_b = normalize(path, json.dumps(edited).encode())

    assert out_a == out_b, "name/description edit must NOT change normalized output"


def test_shared_digest_vector():
    """Both Python and TypeScript must produce this exact hash for the same input.

    The TypeScript twin of this vector is in snapshot.test.ts —
    test_shared_digest_vector / 'produces the shared digest vector'.
    """
    raw = json.dumps({
        "test": {"id": "ut_001", "skill": "s", "name": "ignored",
                 "description": "also ignored", "tags": ["grade:trigger"],
                 "type": "positive"},
        "input": {"user_message": "hello"},
    }).encode()
    normalized = normalize("eval/tests/unit/s/ut_001.json", raw)
    digest = hash_content(normalized)
    # Pinned: the TS twin asserts the same digest for the same input JSON.
    # If this value changes, update snapshot.test.ts too.
    assert digest == "a96c04ecadb2576600c24d749c867052596e518f780685017a6b1b4193178150"


def test_normalize_json_outside_tests_keeps_all_fields():
    """Cosmetic stripping is scoped to eval/tests/unit/ only."""
    raw = json.dumps({"test": {"id": "x", "name": "kept here"}}).encode()
    out = normalize("packages/engine/plugin/skills/foo/SKILL.json", raw)
    assert "kept here" in out


def test_normalize_text_crlf_to_lf():
    raw = b"line one\r\nline two\r\n"
    out = normalize("packages/engine/plugin/skills/foo/SKILL.md", raw)
    assert out == "line one\nline two\n"
    assert "\r" not in out


def test_normalize_text_ensures_trailing_newline():
    raw = b"no newline at end"
    out = normalize("packages/engine/plugin/skills/foo/SKILL.md", raw)
    assert out.endswith("\n")


def test_normalize_text_idempotent():
    raw = b"already normalized\n"
    out1 = normalize("foo.md", raw)
    out2 = normalize("foo.md", out1.encode())
    assert out1 == out2


def test_normalize_json_idempotent():
    raw = b'{"x": 1, "y": [3, 1, 2]}'
    out1 = normalize("eval/foo.json", raw)
    out2 = normalize("eval/foo.json", out1.encode())
    assert out1 == out2


def test_normalize_unknown_extension_decodes_utf8():
    raw = "plain text".encode()
    out = normalize("foo.bin", raw)
    assert out == "plain text"


def test_normalize_unknown_extension_hex_encodes_invalid_utf8():
    """Pinned with the BOM vector below: snapshot.test.ts asserts the same
    text and digest for the same bytes. If either changes, update both."""
    raw = bytes([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xFF])
    out = normalize("x.png", raw)
    assert out == "89504e470d0a1a0aff"
    assert hash_content(out) == "f5bb6f6edddd22f9c4e13127c899665a913c0bfe978d8a449264ca6656d8e5fe"


def test_normalize_unknown_extension_keeps_a_leading_bom():
    raw = b"\xef\xbb\xbfhi"
    out = normalize("x.bin", raw)
    assert out == "﻿hi"
    assert hash_content(out) == "7611e336d2b333aa772acee003373474c86cd9ce975c10d66a4b0156e8641dca"


def test_normalize_json_with_invalid_utf8_falls_back_to_text():
    """Pinned: snapshot.test.ts asserts the same text and digest for the same
    bytes. 0xE9 is Latin-1 é, not valid UTF-8, so the file normalizes as text,
    never as JSON."""
    raw = b'{"b": 1,\r\n "a": "caf\xe9"}'
    out = normalize("eval/foo.json", raw)
    assert out == '{"b": 1,\n "a": "caf\ufffd"}\n'
    assert hash_content(out) == "b2cbb5fc5697c5d9eab47f7863f37f2df5f16794555581dcc00d23db54d1eaa7"


def test_hash_content_is_sha256():
    h = hash_content("hello\n")
    # Sanity: 64 hex chars.
    assert len(h) == 64
    assert all(c in "0123456789abcdef" for c in h)


def test_hash_file_missing_returns_empty(tmp_path: Path):
    missing = tmp_path / "nope.md"
    assert hash_file("eval/nope.md", missing) == ""


def test_hash_file_matches_normalize(tmp_path: Path):
    f = tmp_path / "x.md"
    f.write_bytes(b"hi\r\n")  # Will be normalized to "hi\n"
    h = hash_file("packages/engine/plugin/skills/foo/x.md", f)
    assert h == hash_content("hi\n")


def test_expected_outcome_is_not_cosmetic():
    """`expected_outcome` decided whether the old check_runlogs.py's rule 6
    suppressed a failing test, so stripping it from the hash would let a marker
    move without staling the skill's run log. Only the marker's PROSE
    (`xfail_reason`) is a candidate for this tuple. Guarded rather than left as a
    comment because the comment cannot fail."""
    from harness.snapshot import _COSMETIC_TEST_FIELDS

    assert "expected_outcome" not in _COSMETIC_TEST_FIELDS
