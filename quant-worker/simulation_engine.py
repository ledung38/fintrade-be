"""
Simulation Gate Engine for FinTrade Bot Agents (100% independent of BQSim).

Runs inside `quant-worker` whenever a user uploads a `.py` + `.json` Bot Agent bundle:
  1. Static AST Security Guard (`ast_guard`)
  2. Causal bar-by-bar backtest inside isolated subprocess sandbox (`sandbox_runner`)
  3. Automatic Look-Ahead Bias perturbation test across 3 historical checkpoints
  4. Hard Admission Gate threshold checks (Sharpe, MaxDD, Total Return, Active Ratio, Eval Speed)
"""
from dataclasses import dataclass
from datetime import datetime, timezone
import math
from typing import Any, Dict, List, Optional, Sequence

import numpy as np

from sandbox_runner import run_bundle_in_sandbox, validate_bundle_sources

EPS = 1e-12


@dataclass(frozen=True)
class SimulationGateThresholds:
    min_sharpe: float = 0.50
    max_drawdown_pct: float = 35.0
    min_active_ratio: float = 0.05
    min_return_pct: float = 0.0
    max_ms_per_bar: float = 500.0
    fee_rate: float = 0.001  # 0.1% per side


def _downsample_curve(points: List[dict], max_points: int = 150) -> List[dict]:
    if len(points) <= max_points:
        return points
    step = (len(points) - 1) / float(max_points - 1)
    idxs = sorted({int(round(i * step)) for i in range(max_points)} | {len(points) - 1})
    return [points[i] for i in idxs]


def _pick_lookahead_checkpoints(start_di: int, end_di: int) -> List[int]:
    span = end_di - start_di
    if span < 5:
        return []
    raw = [
        start_di + int(span * 0.60),
        start_di + int(span * 0.75),
        start_di + int(span * 0.85),
    ]
    return sorted({d for d in raw if start_di <= d < end_di})


def run_simulation_gate(
    source_files: Dict[str, str],
    components: Sequence[dict],
    global_data: dict,
    universe: str,
    mode: str,
    max_weight: float,
    min_bars_required: int,
    thresholds: Optional[SimulationGateThresholds] = None,
    timeout_sec: float = 45.0,
) -> Dict[str, Any]:
    """
    Execute full Simulation Gate and return a JSON-serializable `BotAgentSimulationReport`.
    """
    th = thresholds or SimulationGateThresholds()
    now_iso = datetime.now(timezone.utc).isoformat()

    def _fail_report(
        error_msg: str,
        ast_passed: bool = False,
        lookahead_passed: bool = False,
        gate_checks: Optional[List[dict]] = None,
    ) -> Dict[str, Any]:
        checks = gate_checks or [
            {
                "name": "ast_security",
                "passed": ast_passed,
                "actual": ast_passed,
                "threshold": True,
                "message": error_msg if not ast_passed else "AST whitelist check passed",
            }
        ]
        return {
            "passed": False,
            "barsEvaluated": 0,
            "sharpe": 0.0,
            "totalReturnPct": 0.0,
            "maxDrawdownPct": 0.0,
            "activeRatio": 0.0,
            "avgTurnover": 0.0,
            "evalMsPerBar": 0.0,
            "astPassed": ast_passed,
            "lookaheadPassed": lookahead_passed,
            "maxLookaheadDiff": 0.0,
            "gateChecks": checks,
            "equityCurve": [],
            "error": error_msg,
            "simulatedAt": now_iso,
        }

    # 1. Static AST Security Guard
    ast_errors = validate_bundle_sources(source_files, components)
    if ast_errors:
        return _fail_report("; ".join(ast_errors[:5]), ast_passed=False)

    dates = global_data.get("dates")
    returns = global_data.get("return")
    if dates is None or returns is None or len(dates) < max(int(min_bars_required), 2) + 2:
        avail = 0 if dates is None else len(dates)
        return _fail_report(
            f"Insufficient historical bars for simulation: got {avail}, need >= {max(int(min_bars_required), 2) + 2}",
            ast_passed=True,
        )

    num_bars = len(dates)
    num_tickers = len(global_data["tickers"])
    periods_per_year = int(global_data.get("periods_per_year", 365))
    start_di = max(int(min_bars_required), 1)
    # Evaluate up to num_bars - 2 so each weight w[di] has a causal realized next-bar return ret[di + 1]
    di_list = list(range(start_di, num_bars - 1))
    if len(di_list) < 5:
        return _fail_report(
            f"Too few evaluable simulation bars ({len(di_list)} < 5)",
            ast_passed=True,
        )

    # 2. Causal Bar-by-Bar Backtest inside Isolated Sandbox
    sim_res = run_bundle_in_sandbox(
        source_files=source_files,
        components=components,
        global_data=global_data,
        universe=universe,
        mode=mode,
        max_weight=max_weight,
        di_list=di_list,
        timeout_sec=timeout_sec,
    )
    if not sim_res.ok:
        return _fail_report(sim_res.error or "Sandbox simulation execution failed", ast_passed=True)

    eval_ms_per_bar = sim_res.elapsed_ms / max(len(di_list), 1)

    # 3. Compute Equity Curve, Sharpe, MaxDD, Active Ratio, Turnover
    nav = 100.0
    peak_nav = 100.0
    max_dd_pct = 0.0
    prev_w = np.zeros((num_tickers,), dtype=np.float64)
    bar_rets: List[float] = []
    turnovers: List[float] = []
    active_bars = 0
    curve_points: List[dict] = [
        {"timestamp": int(dates[start_di]), "nav": 100.0, "roiPct": 0.0}
    ]

    for di in di_list:
        w = sim_res.weights_by_di.get(di)
        if w is None or len(w) != num_tickers:
            w = np.zeros((num_tickers,), dtype=np.float64)
        w = np.nan_to_num(w, nan=0.0, posinf=0.0, neginf=0.0)

        gross_exp = float(np.sum(np.abs(w)))
        if gross_exp > 1e-6:
            active_bars += 1

        # One-way turnover = sum(|w_t - w_{t-1}|)
        tv = float(np.sum(np.abs(w - prev_w)))
        turnovers.append(tv)

        next_ret = np.nan_to_num(returns[di + 1], nan=0.0, posinf=0.0, neginf=0.0)
        # Clip extreme bad tick anomalies defensively
        next_ret = np.clip(next_ret, -0.95, 5.0)
        gross_pnl = float(np.dot(w, next_ret))
        eff_fee_rate = 0.0005 if mode == "FUTURES_LONG_SHORT" else th.fee_rate
        fee_cost = tv * eff_fee_rate
        funding_pnl = 0.0
        if mode == "FUTURES_LONG_SHORT":
            fr_mat = global_data.get("funding_rate")
            if fr_mat is not None and di + 1 < len(fr_mat):
                fr_row = np.nan_to_num(fr_mat[di + 1], nan=0.0, posinf=0.0, neginf=0.0)
                fr_row = np.clip(fr_row, -0.05, 0.05)
                # funding_rate[di] is already the exact sum of funding settlements occurring within bar di
                # (aggregated per bar by derivatives_client.load_funding_rows -> true 1x multiplier for all intervals)
                funding_pnl = float(-np.dot(w, fr_row))
        net_ret = max(gross_pnl - fee_cost + funding_pnl, -0.99)

        nav *= 1.0 + net_ret
        if nav > peak_nav:
            peak_nav = nav
        dd_pct = ((peak_nav - nav) / peak_nav) * 100.0 if peak_nav > EPS else 0.0
        if dd_pct > max_dd_pct:
            max_dd_pct = dd_pct

        bar_rets.append(net_ret)
        prev_w = w
        curve_points.append(
            {
                "timestamp": int(dates[di + 1]),
                "nav": round(nav, 6),
                "roiPct": round((nav - 100.0), 4),
            }
        )

    ret_arr = np.asarray(bar_rets, dtype=np.float64)
    mean_r = float(np.mean(ret_arr)) if len(ret_arr) > 0 else 0.0
    std_r = float(np.std(ret_arr, ddof=1)) if len(ret_arr) > 1 else 0.0
    sharpe = (mean_r / std_r) * math.sqrt(float(periods_per_year)) if std_r > EPS else 0.0
    total_return_pct = nav - 100.0
    active_ratio = active_bars / float(len(di_list))
    avg_turnover = float(np.mean(turnovers)) if turnovers else 0.0

    # 4. Strict Look-Ahead Bias Perturbation Test
    checkpoints = _pick_lookahead_checkpoints(start_di, num_bars - 1)
    lookahead_passed = True
    max_lookahead_diff = 0.0
    lookahead_err: Optional[str] = None

    for chk_di in checkpoints:
        orig_w = sim_res.weights_by_di.get(chk_di, np.zeros((num_tickers,), dtype=np.float64))
        pert_res = run_bundle_in_sandbox(
            source_files=source_files,
            components=components,
            global_data=global_data,
            universe=universe,
            mode=mode,
            max_weight=max_weight,
            di_list=[chk_di],
            timeout_sec=15.0,
            perturb_after_di=chk_di,
        )
        if not pert_res.ok:
            lookahead_passed = False
            lookahead_err = pert_res.error or "Look-ahead check failed to run"
            break
        pert_w = pert_res.weights_by_di.get(chk_di, np.zeros((num_tickers,), dtype=np.float64))
        diff = float(np.max(np.abs(orig_w - pert_w))) if num_tickers > 0 else 0.0
        if diff > max_lookahead_diff:
            max_lookahead_diff = diff
        if diff > 1e-9:
            lookahead_passed = False
            lookahead_err = (
                f"Look-ahead bias detected at bar di={chk_di}: future perturbation changed output by {diff:.6g}"
            )
            break

    # 5. Evaluate Hard Admission Gate Criteria
    gate_checks = [
        {
            "name": "ast_security",
            "passed": True,
            "actual": True,
            "threshold": True,
            "message": "AST static security whitelist passed",
        },
        {
            "name": "lookahead_bias",
            "passed": lookahead_passed,
            "actual": round(max_lookahead_diff, 10),
            "threshold": 1e-9,
            "message": lookahead_err or "Strict causal invariance verified across future perturbations",
        },
        {
            "name": "eval_speed",
            "passed": eval_ms_per_bar <= th.max_ms_per_bar,
            "actual": round(eval_ms_per_bar, 3),
            "threshold": th.max_ms_per_bar,
            "message": f"{eval_ms_per_bar:.2f} ms/bar (limit <= {th.max_ms_per_bar:.0f} ms/bar)",
        },
        {
            "name": "active_ratio",
            "passed": active_ratio >= th.min_active_ratio,
            "actual": round(active_ratio, 4),
            "threshold": th.min_active_ratio,
            "message": f"Active {active_ratio * 100:.1f}% of bars (min >= {th.min_active_ratio * 100:.1f}%)",
        },
        {
            "name": "sharpe",
            "passed": sharpe >= th.min_sharpe,
            "actual": round(sharpe, 4),
            "threshold": th.min_sharpe,
            "message": f"Annualized Sharpe {sharpe:.3f} (min >= {th.min_sharpe:.2f})",
        },
        {
            "name": "max_drawdown",
            "passed": max_dd_pct <= th.max_drawdown_pct,
            "actual": round(max_dd_pct, 4),
            "threshold": th.max_drawdown_pct,
            "message": f"Max Drawdown {max_dd_pct:.2f}% (limit <= {th.max_drawdown_pct:.1f}%)",
        },
        {
            "name": "total_return",
            "passed": total_return_pct > th.min_return_pct,
            "actual": round(total_return_pct, 4),
            "threshold": th.min_return_pct,
            "message": f"Total Return {total_return_pct:+.2f}% (must be > {th.min_return_pct:.2f}%)",
        },
    ]

    all_passed = all(c["passed"] for c in gate_checks)
    failed_msgs = [f"{c['name']}: {c['message']}" for c in gate_checks if not c["passed"]]

    return {
        "passed": all_passed,
        "barsEvaluated": len(di_list),
        "sharpe": round(sharpe, 4),
        "totalReturnPct": round(total_return_pct, 4),
        "maxDrawdownPct": round(max_dd_pct, 4),
        "activeRatio": round(active_ratio, 4),
        "avgTurnover": round(avg_turnover, 4),
        "evalMsPerBar": round(eval_ms_per_bar, 3),
        "astPassed": True,
        "lookaheadPassed": lookahead_passed,
        "maxLookaheadDiff": round(max_lookahead_diff, 10),
        "gateChecks": gate_checks,
        "equityCurve": _downsample_curve(curve_points, max_points=150),
        "error": "; ".join(failed_msgs) if failed_msgs else None,
        "simulatedAt": now_iso,
    }
