"""
Dynamic Bot Agent Registry & Sandboxed Live Evaluator for `quant-worker`.

Decouples `quant-worker` completely from the external `BQSim` repo at runtime:
  - Fetches active `BotAgent` records (config + .py source bundles) from NestJS Internal API:
    `GET /api/bot-agents/internal/active` (Header: `X-Api-Key`).
  - Supports zero-downtime hot-reload by comparing `(agent_id, artifact_sha256)` signatures.
  - Executes every live agent inside `sandbox_runner.run_bundle_in_sandbox()` with Decimal(ROUND_DOWN)
    weight formatting ensuring `sum(weight) <= 1.00000000`.
"""
from dataclasses import dataclass
from decimal import Decimal, ROUND_DOWN
import logging
import math
from typing import Dict, List, Optional, Tuple

import requests

from bqsim_adapter import parse_derivatives_feed_mode
from sandbox_runner import run_bundle_in_sandbox

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class LiveAgentSpec:
    agent_id: int
    strategy_code: str
    version: int
    artifact_sha256: str
    mode: str  # "SPOT_LONG_ONLY" | "FUTURES_LONG_SHORT"
    universe: str
    interval: str
    max_weight: float
    barrier_timeout_sec: float
    min_bars_required: int
    requires_derivatives: bool
    components: List[dict]
    source_files: Dict[str, str]


def agent_needs_derivatives(feed_mode: str, spec: LiveAgentSpec) -> bool:
    mode = parse_derivatives_feed_mode(feed_mode)
    if mode == "true":
        return True
    if mode == "false":
        return False
    return bool(spec.requires_derivatives)


def parse_active_agents_response(body: object) -> List[LiveAgentSpec]:
    items = body["data"] if isinstance(body, dict) and "data" in body else body
    if not isinstance(items, list):
        return []

    specs: List[LiveAgentSpec] = []
    for raw in items:
        if not isinstance(raw, dict):
            continue
        cfg = raw.get("configJson") or {}
        src_list = raw.get("sourceFiles") or []
        source_map: Dict[str, str] = {}
        for sf in src_list:
            if isinstance(sf, dict) and sf.get("filename") and isinstance(sf.get("content"), str):
                source_map[str(sf["filename"])] = sf["content"]

        components = list(cfg.get("components") or [])
        if not components or not source_map:
            continue

        specs.append(
            LiveAgentSpec(
                agent_id=int(raw["id"]),
                strategy_code=str(raw["code"]),
                version=int(raw.get("version", 1)),
                artifact_sha256=str(raw.get("artifactSha256", "")),
                mode=str(raw.get("mode", cfg.get("mode", "SPOT_LONG_ONLY"))),
                universe=str(raw.get("universe", cfg.get("universe", "TOP30"))).upper(),
                interval=str(raw.get("candleInterval", cfg.get("interval", "1h"))),
                max_weight=float(raw.get("maxWeight", cfg.get("maxWeight", 0.4))),
                barrier_timeout_sec=float(raw.get("barrierTimeoutSec", cfg.get("barrierTimeoutSec", 3.0))),
                min_bars_required=int(raw.get("minBarsRequired", cfg.get("minBarsRequired", 200))),
                requires_derivatives=bool(raw.get("requiresDerivatives", cfg.get("requiresDerivatives", False))),
                components=components,
                source_files=source_map,
            )
        )
    return specs


def fetch_active_bot_agents(
    session: requests.Session,
    fintrade_api_url: str,
    api_key: str,
    timeout: float = 15.0,
) -> Optional[List[LiveAgentSpec]]:
    """
    Fetch active BotAgent bundles from NestJS API.
    Returns `None` on network/HTTP error (so caller preserves last known good registry),
    or `List[LiveAgentSpec]` on HTTP 200.
    """
    url = f"{fintrade_api_url.rstrip('/')}/api/bot-agents/internal/active"
    headers = {"X-Api-Key": api_key} if api_key else {}
    try:
        resp = session.get(url, headers=headers, timeout=timeout)
        resp.raise_for_status()
        return parse_active_agents_response(resp.json())
    except Exception as exc:  # noqa: BLE001
        logger.warning("Failed to fetch active BotAgents from %s: %s", url, exc)
        return None


def registry_signature(specs: List[LiveAgentSpec]) -> Tuple[Tuple[int, str], ...]:
    return tuple(sorted((s.agent_id, s.artifact_sha256) for s in specs))


def evaluate_live_agent_sandboxed(
    spec: LiveAgentSpec,
    global_data: dict,
    timeout_sec: float = 12.0,
) -> List[dict]:
    """
    Evaluate 1 active BotAgent at the latest closed bar (`di = num_bars - 1`) inside isolated sandbox.
    Returns FinTrade `allocations` list with 8-decimal ROUND_DOWN weights (`sum <= 1.00000000`).
    """
    tickers: List[str] = global_data["tickers"]
    num_bars = len(global_data["dates"])
    num_tickers = len(tickers)

    if num_bars < spec.min_bars_required or num_tickers == 0:
        return []

    di = num_bars - 1
    res = run_bundle_in_sandbox(
        source_files=spec.source_files,
        components=spec.components,
        global_data=global_data,
        universe=spec.universe,
        mode=spec.mode,
        max_weight=spec.max_weight,
        di_list=[di],
        timeout_sec=timeout_sec,
        max_cpu_sec=10,
    )
    if not res.ok:
        raise RuntimeError(res.error or "Sandboxed live agent evaluation failed")

    final_weights = res.weights_by_di.get(di)
    if final_weights is None or len(final_weights) != num_tickers:
        return []

    closes_row = global_data["close"][di]
    allocations: List[dict] = []

    for idx, sym in enumerate(tickers):
        w_val = float(final_weights[idx])
        if not math.isfinite(w_val) or abs(w_val) < 1e-6:
            continue
        ref_px = float(closes_row[idx])
        if not math.isfinite(ref_px) or ref_px <= 0.0:
            continue

        dec_w = Decimal(str(w_val)).quantize(Decimal("0.00000001"), rounding=ROUND_DOWN)
        if dec_w == 0:
            continue

        px_str = f"{ref_px:.8f}"
        allocations.append(
            {
                "symbol": sym,
                "weight": f"{dec_w:.8f}",
                "refPrice": px_str.rstrip("0").rstrip(".") if "." in px_str else px_str,
            }
        )

    return allocations
