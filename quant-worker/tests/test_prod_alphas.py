"""
Regression & Production Live-Parity Unit Tests for the 5 Production Alphas + Core-3 Combo
under `quant-worker/prod_alphas/`.

Verifies:
  1. Strict AST Security Guard (`ast_guard.validate_alpha_source`) & filename safety.
  2. Config JSON schema compliance matching NestJS `BotAgentService`.
  3. Isolated `python -I` subprocess sandbox execution (`sandbox_runner`).
  4. 100% Stateless single-bar execution parity (`agent_registry.evaluate_live_agent_sandboxed`).
  5. Exact weight constraints: dollar neutrality & max_weight cap for Futures; non-negative & max_weight for Spot.
  6. Strict Zero Look-Ahead Bias invariance under future perturbation (`perturb_after_di`).
"""
import json
import os
import re
import sys
import unittest
import numpy as np

QW_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if QW_DIR not in sys.path:
    sys.path.insert(0, QW_DIR)

from ast_guard import is_safe_alpha_filename, validate_alpha_source
from sandbox_runner import run_bundle_in_sandbox

PROD_DIR = os.path.join(QW_DIR, "prod_alphas")
SAFE_CODE_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{2,79}$")
PROD_BUNDLES = [
    "prod_fut_1d_tail_stability.json",
    "prod_fut_4h_ofi_amihud.json",
    "prod_fut_1d_basis_crowd_ofi.json",
    "prod_spot_1d_leader_trend_ofi.json",
    "prod_fut_1d_volume_stability.json",
    "prod_fut_1d_combo_core3.json",
]


def _make_synthetic_panel(num_bars: int = 260, num_tickers: int = 40, seed: int = 42) -> dict:
    rng = np.random.default_rng(seed)
    base_ms = 1_700_000_000_000
    dates = base_ms + np.arange(num_bars, dtype=np.int64) * 86_400_000
    tickers = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT"] + [
        f"COIN{i}USDT" for i in range(5, num_tickers)
    ]

    # Positive drifting market with cross-sectional vol & flow dispersion
    mkt = rng.normal(0.004, 0.015, size=(num_bars, 1))
    betas = np.linspace(0.7, 1.5, num_tickers)
    betas[0] = 1.0
    idio_vols = np.linspace(0.012, 0.045, num_tickers)
    idio = rng.normal(0.0, idio_vols[None, :], size=(num_bars, num_tickers))
    rets = mkt * betas[None, :] + idio
    rets[:, 0] = mkt[:, 0]
    close = 100.0 * np.cumprod(1.0 + np.clip(rets, -0.4, 0.8), axis=0)
    high = close * (1.0 + np.abs(rng.normal(0.01, 0.008, size=(num_bars, num_tickers))))
    low = close * (1.0 - np.abs(rng.normal(0.01, 0.008, size=(num_bars, num_tickers))))
    opn = close / (1.0 + np.clip(rets, -0.4, 0.8))

    vol_scales = np.geomspace(5e8, 2e6, num_tickers)
    qv = vol_scales[None, :] * np.exp(rng.normal(0.0, np.linspace(0.15, 0.85, num_tickers)[None, :], size=(num_bars, num_tickers)))
    vol = qv / np.maximum(close, 1e-6)
    ofi = np.clip(rng.normal(0.06, 0.12, size=(num_bars, num_tickers)), -0.95, 0.95)
    tbq = qv * (0.5 + 0.5 * ofi)
    tbv = vol * (0.5 + 0.5 * ofi)
    basis = rng.normal(0.0002, 0.0008, size=(num_bars, num_tickers))
    fr = rng.normal(0.0002, 0.0003, size=(num_bars, num_tickers))

    valid_all = np.ones((num_bars, num_tickers), dtype=bool)
    out = {
        "dates": dates,
        "tickers": tickers,
        "ticker_map": {t: i for i, t in enumerate(tickers)},
        "open": opn,
        "high": high,
        "low": low,
        "close": close,
        "volume": vol,
        "quote_volume": qv,
        "taker_buy_volume": tbv,
        "taker_buy_quote_volume": tbq,
        "ofi": ofi,
        "return": rets,
        "btc_beta": np.broadcast_to(betas[None, :], (num_bars, num_tickers)).copy(),
        "idiosyncratic_return": idio,
        "market_excess_return": rets - np.median(rets, axis=1, keepdims=True),
        "funding_rate": fr,
        "open_interest": np.full((num_bars, num_tickers), np.nan, dtype=np.float64),
        "perp_basis": basis,
        "perp_basis_high": basis + 0.001,
        "perp_basis_low": basis - 0.001,
        "ALL": valid_all,
        "bars_per_day": 1,
        "periods_per_year": 365,
    }
    for name, k in (("TOP10", 10), ("TOP20", 20), ("TOP30", 30), ("TOP50", 50), ("TOP100", 100)):
        mask = np.zeros((num_bars, num_tickers), dtype=bool)
        mask[:, : min(k, num_tickers)] = True
        out[name] = mask
    return out


class TestProductionAlphas(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.panel = _make_synthetic_panel(num_bars=260, num_tickers=40, seed=7)

    def _load_bundle(self, json_name: str):
        with open(os.path.join(PROD_DIR, json_name), "r", encoding="utf-8") as fh:
            cfg = json.load(fh)
        sources = {}
        for comp in cfg["components"]:
            fname = comp["file"]
            with open(os.path.join(PROD_DIR, fname), "r", encoding="utf-8") as sf:
                sources[fname] = sf.read()
        return cfg, sources

    def test_all_bundles_pass_ast_and_schema(self):
        for bname in PROD_BUNDLES:
            cfg, sources = self._load_bundle(bname)
            self.assertRegex(cfg["code"], SAFE_CODE_RE, f"Bad code in {bname}")
            self.assertGreater(float(cfg["maxWeight"]), 0.0)
            self.assertLessEqual(float(cfg["maxWeight"]), 1.0)
            self.assertGreaterEqual(int(cfg["minBarsRequired"]), 10)
            self.assertLessEqual(int(cfg["minBarsRequired"]), 950)
            for fname, src in sources.items():
                self.assertTrue(is_safe_alpha_filename(fname), f"Unsafe filename {fname}")
                res = validate_alpha_source(src, filename=fname)
                self.assertTrue(res.passed, f"AST failed on {fname}: {res.errors}")

    def test_all_bundles_stateless_causal_and_weight_valid_in_sandbox(self):
        test_di = 240
        for bname in PROD_BUNDLES:
            with self.subTest(bundle=bname):
                cfg, sources = self._load_bundle(bname)
                mode = cfg["mode"]
                univ = cfg["universe"]
                max_w = float(cfg["maxWeight"])
                comps = cfg["components"]

                # 1. Sequential vs Single-Bar Stateless Parity
                seq = run_bundle_in_sandbox(
                    source_files=sources,
                    components=comps,
                    global_data=self.panel,
                    universe=univ,
                    mode=mode,
                    max_weight=max_w,
                    di_list=[test_di - 2, test_di - 1, test_di],
                    timeout_sec=25.0,
                )
                self.assertTrue(seq.ok, f"Seq failed for {bname}: {seq.error}")

                single = run_bundle_in_sandbox(
                    source_files=sources,
                    components=comps,
                    global_data=self.panel,
                    universe=univ,
                    mode=mode,
                    max_weight=max_w,
                    di_list=[test_di],
                    timeout_sec=25.0,
                )
                self.assertTrue(single.ok, f"Single failed for {bname}: {single.error}")
                w_seq = seq.weights_by_di[test_di]
                w_one = single.weights_by_di[test_di]
                self.assertLessEqual(float(np.max(np.abs(w_seq - w_one))), 1e-12)

                # 2. Strict Look-Ahead Invariance under future perturbation
                pert = run_bundle_in_sandbox(
                    source_files=sources,
                    components=comps,
                    global_data=self.panel,
                    universe=univ,
                    mode=mode,
                    max_weight=max_w,
                    di_list=[test_di],
                    timeout_sec=25.0,
                    perturb_after_di=test_di,
                )
                self.assertTrue(pert.ok, f"Pert failed for {bname}: {pert.error}")
                w_pert = pert.weights_by_di[test_di]
                self.assertLessEqual(float(np.max(np.abs(w_one - w_pert))), 1e-12)

                # 3. Weight Constraints
                l1 = float(np.sum(np.abs(w_one)))
                self.assertLessEqual(l1, 1.0 + 1e-6)
                if l1 > 1e-6:
                    if mode == "FUTURES_LONG_SHORT":
                        self.assertAlmostEqual(float(np.sum(w_one)), 0.0, places=5)
                        if len(comps) == 1:
                            self.assertLessEqual(float(np.max(np.abs(w_one))), max_w + 1e-6)
                    else:
                        self.assertGreaterEqual(float(np.min(w_one)), -1e-12)
                        self.assertLessEqual(float(np.max(w_one)), max_w + 1e-6)


if __name__ == "__main__":
    unittest.main()
