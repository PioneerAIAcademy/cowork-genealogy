"""Test isolation for the web tier's tests.

A loopback PUBLIC_URL, so a developer's shell that exports an https one cannot make the
tier's preflight refuse every app the tests build; a test of PUBLIC_URL sets its own.
"""
import os
import sys

os.environ["PUBLIC_URL"] = "http://127.0.0.1:1837"


if sys.platform == "win32":
    import asyncio  # noqa: E402

    def pytest_asyncio_loop_factories(config, item):
        """psycopg's async connection refuses Windows' default ProactorEventLoop with an
        InterfaceError before it connects, so every PgStore probe would report that
        instead of what the test set up. Production runs on Linux, where this is moot.
        A SelectorEventLoop cannot spawn subprocesses on Windows (`NotImplementedError`,
        empty message), so a test that starts a process must carry `spawns_subprocess`.
        Always return a non-empty mapping: `None` is a `UsageError`, and two entries run
        the test twice."""
        if item.get_closest_marker("spawns_subprocess"):
            return {"proactor": asyncio.ProactorEventLoop}
        return {"selector": asyncio.SelectorEventLoop}
