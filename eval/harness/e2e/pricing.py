"""Flat per-token price table + a cost estimator for abort-path e2e runs.

Issue #1484 (b): every aborted run (`_fallback_usage`) stores
`total_cost_usd: None`, so the corpus ledger reads as if the null-cost runs were
free and hides real spend, non-randomly, since every `timeout` run is among
them. The hidden figure is not pinned here because it drifts with the corpus:
`make e2e-corpus SINCE=all` (a target at the `old-server` tag) printed it live
(recorded / estimated / unrecoverable), which was this module's first use. `total_cost_usd` itself stays null: only the CLI's final result carries a run's cost
(`_fallback_usage`'s docstring). e2e-test-spec.md §8.1.2 at the `old-server` tag gives
the old stack's reason, a run spanning several models; §17.2 says what a lite log
carries. This module produces a *separately-named, clearly-
approximate* figure instead: `total_cost_usd_estimated`.

**Lead ruling (2026-08-10, issue #1484 comment):** publish an estimated cost and
print its measured error next to it. A figure that is somewhat off and labelled
so beats no figure. The label is not optional — the tail is wide.

**Why a flat sonnet-rate table, and why the 1-hour cache-write price.** The
accuracy is free to measure offline: committed runs carrying BOTH a recorded
`total_cost_usd` and a token block let `--calibrate-cost` report
estimated/recorded across them. Measured 2026-08-10: a flat table with the
5-minute cache-write price gives median 0.77x; with the 1-hour cache-write price,
median 0.90x. So `cache_creation_input_tokens` is priced at the 1-hour rate.
Anything materially worse than ~0.90x median means this table is wrong, not the
corpus — re-measure with `--calibrate-cost`, do not reword.

**Stdlib-only, no `claude_agent_sdk` import**, deliberately: `corpus_report` is
pure analysis over committed data and must not gain an SDK dependency by
importing the estimator (it cannot import a runner for the same reason).
The runners import this too, so the rates live in one place.

Rates are Claude Sonnet standard tier, US dollars per million tokens.

**Per-model rates (T1.11).** `MODEL_RATES` prices a token block at the model that
actually produced it, so a helper moved to a cheaper model shows a cheaper row.
It sits beside the flat table rather than replacing it: `estimate_cost_usd` stays
the corpus estimator and its calibration above is untouched, and
`estimate_cost_for_model` calls it for Sonnet 4.6, so a Sonnet-4.6 figure is the
flat figure by construction. Cache writes are priced at each model's 1-hour rate,
the same corpus basis as the flat table. A model not in the table prices to None,
never to the Sonnet figure: CLI 2.1.139 falls back silently for a model it does
not know, which is how some unit logs came to price Sonnet 5 at 4.6's rates.
"""

from __future__ import annotations

import re

# USD per 1M tokens (Claude Sonnet, standard tier). Cache write is the 1-hour
# ephemeral rate (see module docstring: it is what calibrates to ~0.90x).
_PER_MTOK = {
    "input_tokens": 3.00,
    "output_tokens": 15.00,
    "cache_read_input_tokens": 0.30,
    "cache_creation_input_tokens": 6.00,
}

# The token fields this table prices — also the presence test for "has a token
# block at all". A usage block carrying none of these (the 13 pre-fallback runs
# with no token counts) is unrecoverable and must estimate to None, never 0.
PRICED_FIELDS = tuple(_PER_MTOK)


# USD per 1M tokens, each model's own standard rate, cache write at the 1-hour
# rate (2x input on every tier). Source: Anthropic's published price list
# (platform.claude.com/docs/en/about-claude/pricing, read 2026-11-23); Sonnet 4.6
# and Haiku 4.5 also agree with the bundled CLI catalogs and reproduce 2,358 / 724
# unit `costUSD` entries. A cache read is 0.1x input except on Sonnet 5.5 (0.05x).
MODEL_RATES = {
    "claude-sonnet-4-6": {"input_tokens": 3.00, "output_tokens": 15.00,
                          "cache_read_input_tokens": 0.30, "cache_creation_input_tokens": 6.00},
    "claude-sonnet-5": {"input_tokens": 2.00, "output_tokens": 10.00,
                        "cache_read_input_tokens": 0.20, "cache_creation_input_tokens": 4.00},
    "claude-sonnet-5-5": {"input_tokens": 2.00, "output_tokens": 10.00,
                          "cache_read_input_tokens": 0.10, "cache_creation_input_tokens": 4.00},
    "claude-haiku-4-5": {"input_tokens": 1.00, "output_tokens": 5.00,
                         "cache_read_input_tokens": 0.10, "cache_creation_input_tokens": 2.00},
    # Up to a 100K-token prompt; a longer request bills every class at `LONG_PROMPT`.
    "claude-haiku-5-5": {"input_tokens": 0.10, "output_tokens": 0.50,
                         "cache_read_input_tokens": 0.01, "cache_creation_input_tokens": 0.20},
    "claude-opus-4-8": {"input_tokens": 5.00, "output_tokens": 25.00,
                        "cache_read_input_tokens": 0.50, "cache_creation_input_tokens": 10.00},
}

_DATE_SUFFIX = re.compile(r"-\d{8}$")

# A 5-minute cache write bills at 1.25x the model's input rate; `MODEL_RATES`
# carries the 1-hour write. The hosted path writes 5-minute entries (`cache_window`).
CACHE_WRITE_5M_INPUT_MULTIPLE = 1.25

# model -> (prompt tokens, multiple): one request whose prompt (input + cache read +
# cache write) is over the threshold bills every token class at the multiple. Only a
# single request can be priced this way, so `estimate_message_cost` applies it and
# `estimate_cost_for_model`, which prices a sum of requests, cannot; a subagent's
# sum adds it from `long_prompt_usage` (`agent_spend_report.price_helper`).
LONG_PROMPT = {"claude-haiku-5-5": (100_000, 5.0)}


def long_prompt_multiple(model: str | None, prompt_tokens: int) -> float:
    """The multiple one request of `prompt_tokens` bills at on `model`: 1.0 below its
    threshold or on a model with none."""
    if not isinstance(model, str):
        return 1.0
    threshold, multiple = LONG_PROMPT.get(canonical_model(model), (None, 1.0))
    return multiple if threshold is not None and prompt_tokens > threshold else 1.0


def canonical_model(model: str) -> str:
    """`claude-haiku-4-5-20251001` -> `claude-haiku-4-5`: transcripts carry the
    dated id, the price list the undated one. Anything else passes through."""
    return _DATE_SUFFIX.sub("", model)


def estimate_cost_for_model(usage_tokens: dict | None, model: str | None) -> float | None:
    """Dollar estimate at `model`'s own rate, or None when unrecoverable.

    None for the same "no positive token count" rule as `estimate_cost_usd`, and
    None for a model the table does not know — never the Sonnet figure, which
    would hide exactly the saving (or cost) this exists to show.
    """
    if not isinstance(model, str):
        return None
    key = canonical_model(model)
    if key == "claude-sonnet-4-6":
        return estimate_cost_usd(usage_tokens)
    rates = MODEL_RATES.get(key)
    if rates is None or estimate_cost_usd(usage_tokens) is None:
        return None
    return sum(
        (raw if isinstance((raw := usage_tokens.get(field)), int) else 0) * per_mtok / 1_000_000
        for field, per_mtok in rates.items()
    )


def estimate_message_cost(usage: dict | None, model: str | None) -> float | None:
    """One transcript message at `model`'s rate, its cache writes priced by TTL.

    A message's `usage.cache_creation.ephemeral_1h_input_tokens` bill at the
    1-hour write rate and the rest of `cache_creation_input_tokens` at the
    5-minute rate, so a message with no split prices every write at 5 minutes.
    None under `estimate_cost_for_model`'s rules: an unknown model, or no
    positive token count.
    """
    if estimate_cost_for_model(usage, model) is None:
        return None
    rates = MODEL_RATES[canonical_model(model)]

    def tokens(field: str) -> int:
        raw = usage.get(field)
        return raw if isinstance(raw, int) else 0

    split = usage.get("cache_creation")
    raw_1h = split.get("ephemeral_1h_input_tokens") if isinstance(split, dict) else None
    writes = tokens("cache_creation_input_tokens")
    one_hour = min(writes, raw_1h) if isinstance(raw_1h, int) and raw_1h > 0 else 0
    prompt = tokens("input_tokens") + tokens("cache_read_input_tokens") + writes
    return long_prompt_multiple(model, prompt) * (
        tokens("input_tokens") * rates["input_tokens"]
        + tokens("output_tokens") * rates["output_tokens"]
        + tokens("cache_read_input_tokens") * rates["cache_read_input_tokens"]
        + one_hour * rates["cache_creation_input_tokens"]
        + (writes - one_hour) * rates["input_tokens"] * CACHE_WRITE_5M_INPUT_MULTIPLE
    ) / 1_000_000


def estimate_cost_usd(usage_tokens: dict | None) -> float | None:
    """Flat-rate dollar estimate over a token block, or None when unrecoverable.

    `usage_tokens` is the inner token dict — the `usage["usage"]` block, shaped
    like `_USAGE_FIELDS` (`input_tokens`, `output_tokens`,
    `cache_read_input_tokens`, `cache_creation_input_tokens`). Returns None when
    that block is absent, non-dict, or carries NO POSITIVE token count — a run
    that recorded no usable token signal (an abort that captured no assistant
    message zero-fills every field). A null is honest there; a 0.0 would read as
    a free run and re-introduce exactly the hidden-spend defect this fixes, and it
    would understate a run that did spend input/cache tokens before it went
    silent. A missing individual field counts as 0 tokens.
    """
    if not isinstance(usage_tokens, dict):
        return None
    counts = {
        field: (raw if isinstance((raw := usage_tokens.get(field)), int) else 0)
        for field in _PER_MTOK
    }
    if sum(counts.values()) <= 0:
        return None
    return sum(counts[field] * per_mtok / 1_000_000 for field, per_mtok in _PER_MTOK.items())
