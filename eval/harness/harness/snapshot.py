"""Content normalization and hashing for the e2e provenance and blind-bundle digests.

`normalize(path, content) → str` produces byte-identical canonical text on Windows,
macOS and Linux, so a digest taken on one machine matches the same files on another:
JSON is parsed and re-emitted with sorted keys, text has CRLF folded to LF and a
trailing newline. `e2e/provenance.py` (the fixture's `findings_hash`) and
`e2e/blind_bundle.py` (the annotation's `blind_bundle_digest`) hash with it. The
run-log snapshot this module used to build went with the unit harness; it is at the
`old-server` tag (docs/old-server.md).
"""

from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
from typing import Any


# Stripped from a test JSON before hashing: prose a human reads, which cannot
# change how the test is graded. `expected_outcome` is deliberately NOT here and
# must not be added (issue #2684) — it decided whether the old check_runlogs.py's
# rule 6 suppressed a failing test, so changing it changes grading, and a skill whose
# marker moved owes a re-run. Only the marker's PROSE (`xfail_reason`) is a
# candidate for this tuple; that is a separate card.
# `tags` was removed from this tuple for the same reason (issue #2694): it
# selects validators and changes outcome computation, so it is grading input,
# not decoration.
_COSMETIC_TEST_FIELDS = ("name", "description")


_JSON_EXTS = {".json"}


_TEXT_EXTS = {
    ".md",
    ".txt",
    ".yaml",
    ".yml",
    ".py",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".css",
    ".html",
    ".sh",
    ".toml",
}


def normalize(repo_relative_path: str, content: bytes) -> str:
    """Return canonical text for `content` interpreted as the named file.

    Rules:
      - `.json`: parse and re-emit with `sort_keys=True, indent=2`, trailing
        newline. Test JSONs (under `eval/tests/unit/`) also strip the
        cosmetic top-level `test.{name,description}` fields so typo
        fixes there don't invalidate the active-state check.
      - Text-ish extensions: CRLF -> LF, ensure trailing newline.
      - Other extensions: best-effort UTF-8 decode; falls back to hex.
    """
    ext = _ext_of(repo_relative_path)

    if ext in _JSON_EXTS:
        try:
            obj = json.loads(content.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return _normalize_text(content)
        if _is_test_json_path(repo_relative_path) and isinstance(obj, dict):
            obj = _strip_cosmetic_test_fields(obj)
        text = json.dumps(obj, sort_keys=True, indent=2, ensure_ascii=False)
        if not text.endswith("\n"):
            text += "\n"
        return text

    if ext in _TEXT_EXTS:
        return _normalize_text(content)

    try:
        return content.decode("utf-8")
    except UnicodeDecodeError:
        return content.hex()


def hash_content(text: str) -> str:
    """SHA-256 hex digest of normalized text. Inputs come from `normalize()`."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def hash_file(repo_relative_path: str, abs_path: Path) -> str:
    """Hash a file's contents after normalization. Empty hash if missing."""
    if not abs_path.exists():
        return ""
    return hash_content(normalize(repo_relative_path, abs_path.read_bytes()))


def _ext_of(path: str) -> str:
    if "." not in path:
        return ""
    return "." + path.rsplit(".", 1)[-1].lower()


def _is_test_json_path(repo_rel: str) -> bool:
    return repo_rel.startswith("eval/tests/unit/") and repo_rel.endswith(".json")


def _strip_cosmetic_test_fields(test_raw: dict[str, Any]) -> dict[str, Any]:
    out = copy.deepcopy(test_raw)
    test_block = out.get("test")
    if isinstance(test_block, dict):
        for field in _COSMETIC_TEST_FIELDS:
            test_block.pop(field, None)
    return out


def _normalize_text(content: bytes) -> str:
    text = content.decode("utf-8", errors="replace")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if text and not text.endswith("\n"):
        text += "\n"
    return text

