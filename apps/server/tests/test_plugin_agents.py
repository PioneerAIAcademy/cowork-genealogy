"""The hosted control plane stages plugin agents into the project — issue #939.

The plugin's agents, and with them the staging, naming, delegation and live
registration checks this file held, left main with the plugin; they are at the
`old-server` tag (`docs/old-server.md`). `real_agent.stage_plugin_agents` stays
until the hosted alpha is deleted, and with no agents directory it must stage
nothing rather than fail the session.
"""
from __future__ import annotations

from app.agent import real_agent


def test_missing_plugin_agents_dir_is_survivable(tmp_path, monkeypatch):
    monkeypatch.setattr(real_agent, "_PLUGIN_DIR", str(tmp_path / "nope"))
    assert real_agent.stage_plugin_agents(tmp_path) == []
