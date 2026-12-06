"""Authentication for the harness.

Resolution order:
  1. Skill runner — prefer the subscription. If a Claude Code
     subscription session is available (~/.claude/ exists), the skill
     runner uses it for both unit-test and e2e skill execution. The
     API key (from the shell or eval/.env via Setup.bat) is only a
     fallback for the case where no subscription is configured.

     Policy: the skill runner — the expensive layer that drives the
     full agent loop — should bill the operator's flat-rate Claude
     subscription, not the project's metered API key. The judge stays
     on the key (see below). resolve_auth still resolves the API key
     even in subscription mode and carries it on AuthConfig so the
     judge has it.

     Note: an inherited ANTHROPIC_API_KEY in the SDK subprocess would
     otherwise take precedence over the subscription session, so
     env_for_sdk actively suppresses it in subscription mode (see
     that function).

  2. Judge — always uses an ANTHROPIC_API_KEY. The Anthropic SDK (the
     judge talks to it directly, bypassing the Agent SDK) has no
     subscription path. The judge errors if no API key is available.

Both layers are resolved from a single `AuthConfig`: `skill_runner_mode`
picks the skill runner's auth path; `api_key` is set whenever a key is
available, regardless of skill_runner_mode, and is the judge's
authoritative source.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import dotenv_values


HARNESS_DIR = Path(__file__).resolve().parents[1]
EVAL_DIR = HARNESS_DIR.parent
ENV_FILE = EVAL_DIR / ".env"
SUBSCRIPTION_DIRS = [Path.home() / ".claude"]


@dataclass
class AuthConfig:
    skill_runner_mode: str  # "subscription" | "api_key"
    api_key: str | None  # API key for the judge; also used by the skill runner when skill_runner_mode == "api_key"
    detail: str  # human-readable description for logs


class AuthError(Exception):
    pass


def resolve_auth() -> AuthConfig:
    """Resolve auth for both the skill runner and the judge.

    Skill runner: prefer the subscription (~/.claude/). Fall back to the
    API key (from env or eval/.env) only when no subscription session is
    configured. Either way the API key, if present, is carried on the
    returned config for the judge.
    Judge: always uses the API key; errors at grade time if absent.

    Raises AuthError only when neither a subscription nor a key is
    available — in that case nothing can run.
    """
    api_key = _load_api_key()
    has_sub = _has_subscription()

    if has_sub:
        return AuthConfig(
            skill_runner_mode="subscription",
            # Kept for the judge even in subscription mode. None is allowed
            # (run_tests warns up front that the judge will fail when reached).
            api_key=api_key,
            detail=(
                f"skill runner: subscription auth from {SUBSCRIPTION_DIRS[0]}; "
                + (
                    f"judge: ANTHROPIC_API_KEY (length={len(api_key)})"
                    if api_key
                    else "judge: MISSING — judge will fail when reached"
                )
            ),
        )

    if api_key:
        return AuthConfig(
            skill_runner_mode="api_key",
            api_key=api_key,
            detail=(
                f"skill runner: ANTHROPIC_API_KEY (length={len(api_key)}) "
                "(fallback — no subscription session found); judge: same key"
            ),
        )

    raise AuthError(
        "No auth available. Run `claude` once to log into a subscription, "
        "or set ANTHROPIC_API_KEY in your environment or in "
        f"{ENV_FILE} (Setup.bat does this for you)."
    )


def _has_subscription() -> bool:
    for candidate in SUBSCRIPTION_DIRS:
        if candidate.is_dir():
            return True
    return False


def _load_api_key() -> str | None:
    if (key := os.environ.get("ANTHROPIC_API_KEY")):
        return key
    if ENV_FILE.exists():
        return dotenv_values(ENV_FILE).get("ANTHROPIC_API_KEY")
    return None


def verify_judge_key(api_key: str, judge_model: str) -> int | None:
    """Validate an API key with a 1-token liveness call.

    Returns the HTTP status code (401 or 403) when the key is definitively
    invalid, or ``None`` when the key is valid or when the failure is
    transient (429, 529, connection error) or unexpected (any other
    ``APIStatusError``).  Callers should abort on a non-None return and
    let the suite proceed on None.

    Import cost: ``anthropic`` is imported inside this function so the
    cost is paid only when the check actually fires, not on every CLI
    invocation.
    """
    import anthropic

    try:
        client = anthropic.Anthropic(api_key=api_key)
        client.messages.create(
            model=judge_model,
            max_tokens=1,
            messages=[{"role": "user", "content": "ping"}],
        )
    except (anthropic.AuthenticationError, anthropic.PermissionDeniedError) as e:
        # 401/403 — bad credential.
        return e.status_code
    except (
        anthropic.OverloadedError,
        anthropic.RateLimitError,
        anthropic.APIConnectionError,
    ):
        # 429/529/connection — transient Anthropic outage.  Let the suite
        # run; the judge has its own retry loop for these.
        pass
    except anthropic.APIStatusError:
        # Unexpected status (400, 404, 500, etc.) — not a key problem.
        # Let the suite proceed; the judge will surface these when it runs.
        pass
    return None


def env_for_sdk(auth: AuthConfig, *, tool_search: bool = True) -> dict[str, str]:
    """Env vars the Agent SDK subprocess should see.

    For api_key mode: explicitly inject the key (covers the case where it
    lives in eval/.env but isn't in the shell environment).

    For subscription mode: force the subprocess onto the CLI's subscription
    session by suppressing any inherited ANTHROPIC_API_KEY (set to empty
    string — the Claude Code CLI treats it as unset and falls back to its
    OAuth session). Without this a key in the operator's shell would silently
    win over the subscription.

    `ENABLE_TOOL_SEARCH` turns tool search ON, not off — the polarity is the
    opposite of what this comment claimed until issue #1110. Read off the
    installed CLI (v2.1.220, and re-checked on the harness's bundled 2.1.139):
    a truthy value (`true|1|yes|on`) selects deferred/tool-search mode,
    `auto`/`auto:N` is the adaptive variant, and only a FALSY value
    (`false|0|no|off`) selects "standard" mode, where every schema is loaded up
    front. Leaving it unset also lands on tool-search mode, so deleting the
    variable eager-loads nothing. (It is additionally forced off on a
    non-first-party `ANTHROPIC_BASE_URL`, on Vertex, and under
    `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`.) A second, per-model gate sits
    behind it: a model on the CLI's unsupported list (default `["haiku"]`,
    server-overridable) defers nothing even with the variable truthy, while its
    init `tools` list still offers ToolSearch — so that list proves "off" when
    ToolSearch is absent, never "on" when it is present.

    `tool_search=True` (the default) writes `"true"`: the harness runs WITH
    tool search — schemas deferred, discovered via ToolSearch — matching the
    hosted-web agent and the measured tool mix. `tool_search=False` writes
    `"false"`. Both harnesses expose it as `--no-tool-search`, experiment-only:
    an e2e run made with it is refused under the default run-log root and
    rejected by CI if committed there, and a unit run made with it is a
    scratch log. It also silences the #941 mid-run backstop
    (`e2e.mcp_health.tool_search_miss_streak`), which counts no-match
    ToolSearch replies and so never fires when there is no ToolSearch.

    `CLAUDE_CODE_FORK_SUBAGENT=0` matches the hosted agent (`real_agent._sdk_env`):
    no `subagent_type: "fork"`, which the SDK offers by default from CLI 2.1.302.

    `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` matches it too: auto-memory off, so a
    harness run never writes a memory file under the developer's own
    `~/.claude/projects/`. `"1"` is OFF; a falsy value means `forced_on`.

    An inherited `CLAUDE_CODE_EFFORT_LEVEL` raises: it outranks main-thread.json and
    every agent's own `effort:`, so the run would grade levels nothing ships with.
    """
    if os.environ.get("CLAUDE_CODE_EFFORT_LEVEL"):
        raise ValueError(
            "CLAUDE_CODE_EFFORT_LEVEL is set in this shell. It overrides the main thread's "
            "effort (packages/engine/old-stack-runtime/main-thread.json) and every agent's own `effort:`, "
            "so the run would not test what ships. Unset it and run again."
        )
    env = {
        "ENABLE_TOOL_SEARCH": "true" if tool_search else "false",
        "CLAUDE_CODE_FORK_SUBAGENT": "0",
        # "1" is OFF. The neighbour above is "0" on purpose; on THIS variable a
        # falsy value means forced_on (bundled CLI 2.1.308), so copying it would
        # turn auto-memory ON.
        "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
    }
    if auth.skill_runner_mode == "api_key" and auth.api_key:
        env["ANTHROPIC_API_KEY"] = auth.api_key
    else:
        env["ANTHROPIC_API_KEY"] = ""
    return env
