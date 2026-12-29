from decimal import Decimal
import json
import os
import sys
import tempfile
import threading
import time
import unittest

import numpy as np

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from bar_close_barrier import BarCloseBarrier
from bqsim_adapter import (
    BQSimModuleLoader,
    PortfolioComboEngine,
    PortfolioStrategySpec,
    StrategyComponentSpec,
    apply_long_only_and_cap,
    build_panel_global_data,
    load_portfolio_strategies,
    parse_derivatives_feed_mode,
    should_sync_derivatives,
)
from candle_buffer import CandleBuffer
from derivatives_client import DerivativesCache
from signal_contract import build_rebalance_payload


def _make_candle(symbol: str, interval: str, open_time: int, close: float) -> dict:
    return {
        "symbol": symbol,
        "interval": interval,
        "openTime": open_time,
        "closeTime": open_time + 3_600_000 - 1,
        "open": f"{close * 0.99:.4f}",
        "high": f"{close * 1.01:.4f}",
        "low": f"{close * 0.98:.4f}",
        "close": f"{close:.4f}",
        "volume": "1000.0000",
        "tradesCount": 50,
        "isClosed": True,
    }


class TestBarCloseBarrier(unittest.TestCase):
    def test_triggers_immediately_when_all_universe_symbols_arrive_and_blocks_retrigger(self):
        barrier = BarCloseBarrier()
        expected = {"BTCUSDT", "ETHUSDT", "ZECUSDT"}

        self.assertIsNone(
            barrier.record_arrival("combo_v1", "1h", 1000, 1999, "BTCUSDT", expected, 3.0, now_monotonic=10.0)
        )
        self.assertIsNone(
            barrier.record_arrival("combo_v1", "1h", 1000, 1999, "ETHUSDT", expected, 3.0, now_monotonic=10.2)
        )
        trigger = barrier.record_arrival("combo_v1", "1h", 1000, 1999, "ZECUSDT", expected, 3.0, now_monotonic=10.4)
        self.assertIsNotNone(trigger)
        self.assertEqual(trigger.reason, "COMPLETE")
        self.assertEqual(trigger.arrived_symbols, expected)
        self.assertEqual(barrier.pending_count(), 0)

        # At-most-once: late/duplicate arrival MUST NOT re-trigger
        dup = barrier.record_arrival("combo_v1", "1h", 1000, 1999, "BTCUSDT", expected, 3.0, now_monotonic=11.0)
        self.assertIsNone(dup)

    def test_triggers_on_grace_timeout_with_partial_symbols(self):
        barrier = BarCloseBarrier()
        expected = {"BTCUSDT", "ETHUSDT", "ZECUSDT"}

        barrier.record_arrival("combo_v1", "1h", 2000, 2999, "BTCUSDT", expected, 3.0, now_monotonic=100.0)
        barrier.record_arrival("combo_v1", "1h", 2000, 2999, "ETHUSDT", expected, 3.0, now_monotonic=100.5)

        # Before 3.0s grace timeout -> nothing fires
        self.assertEqual(barrier.collect_timed_out(now_monotonic=102.9), [])

        # At 3.1s -> fires TIMEOUT with the 2 arrived symbols
        fired = barrier.collect_timed_out(now_monotonic=103.1)
        self.assertEqual(len(fired), 1)
        self.assertEqual(fired[0].reason, "TIMEOUT")
        self.assertEqual(fired[0].arrived_symbols, {"BTCUSDT", "ETHUSDT"})
        self.assertEqual(fired[0].expected_count, 3)

        # Late ZECUSDT arriving at 104.0s is ignored cleanly
        late = barrier.record_arrival("combo_v1", "1h", 2000, 2999, "ZECUSDT", expected, 3.0, now_monotonic=104.0)
        self.assertIsNone(late)


class TestPortfolioComboEngineAndAdapter(unittest.TestCase):
    def _write_temp_alpha(self, tmpdir: str, filename: str, vector_literal: str) -> str:
        path = os.path.join(tmpdir, filename)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(
                "class Alpha:\n"
                "    def create(self, global_data, xml_node):\n"
                "        self.vec = " + vector_literal + "\n"
                "    def generate(self, di):\n"
                "        for i, v in enumerate(self.vec):\n"
                "            self.alpha[i] = v\n"
            )
        return path

    def _build_buffer(self, symbols, n_bars=40):
        buf = CandleBuffer(max_size=1000)
        base_prices = {"BTCUSDT": 90000.0, "SOLUSDT": 200.0, "ZECUSDT": 50.0, "AVAXUSDT": 30.0}
        for sym in symbols:
            candles = [
                _make_candle(sym, "1h", 1700000000000 + i * 3_600_000, base_prices.get(sym, 100.0) * (1.0 + 0.001 * i))
                for i in range(n_bars)
            ]
            buf.load_initial(sym, "1h", candles)
        return buf

    def test_internal_netting_cancels_opposing_signals_and_enforces_long_only_cap(self):
        symbols = ["BTCUSDT", "SOLUSDT", "ZECUSDT"]
        buf = self._build_buffer(symbols, n_bars=35)
        gdata = build_panel_global_data(buf, symbols, "1h", "TOP30")
        self.assertIsNotNone(gdata)
        self.assertEqual(gdata["close"].shape, (35, 3))

        with tempfile.TemporaryDirectory() as tmpdir:
            # Alpha A: +1 BTC, +1 SOL, 0 ZEC  -> L1 = 2 -> (+0.5, +0.5, 0)
            # Alpha B: -1 BTC, 0 SOL, +1 ZEC  -> L1 = 2 -> (-0.5, 0, +0.5)
            # Equal 50/50 combo netting: BTC = 0.0 (triệt tiêu hoàn toàn!), SOL = +0.25, ZEC = +0.25
            a_path = self._write_temp_alpha(tmpdir, "alpha_a.py", "[1.0, 1.0, 0.0]")
            b_path = self._write_temp_alpha(tmpdir, "alpha_b.py", "[-1.0, 0.0, 1.0]")

            spec = PortfolioStrategySpec(
                strategy_code="combo_netting_test",
                enabled=True,
                mode="SPOT_LONG_ONLY",
                universe="TOP30",
                interval="1h",
                max_weight=1.0,
                min_bars_required=10,
                components=[
                    StrategyComponentSpec(id="a", processor=a_path, weight=0.5),
                    StrategyComponentSpec(id="b", processor=b_path, weight=0.5),
                ],
            )

            engine = PortfolioComboEngine(loader=BQSimModuleLoader(tmpdir))
            allocs = engine.evaluate_strategy(spec, gdata)

            alloc_map = {a["symbol"]: Decimal(a["weight"]) for a in allocs}
            self.assertNotIn("BTCUSDT", alloc_map)  # Opposing signals cancelled via Internal Netting!
            self.assertEqual(alloc_map["SOLUSDT"], Decimal("0.50000000"))
            self.assertEqual(alloc_map["ZECUSDT"], Decimal("0.50000000"))
            self.assertLessEqual(sum(alloc_map.values()), Decimal("1.00000000"))

    def test_spot_returns_empty_allocations_when_all_signals_negative_or_zero(self):
        symbols = ["BTCUSDT", "SOLUSDT"]
        buf = self._build_buffer(symbols, n_bars=20)
        gdata = build_panel_global_data(buf, symbols, "1h", "TOP30")

        with tempfile.TemporaryDirectory() as tmpdir:
            neg_path = self._write_temp_alpha(tmpdir, "alpha_neg.py", "[-1.0, -0.5]")
            spec = PortfolioStrategySpec(
                strategy_code="spot_cash_exit",
                enabled=True,
                mode="SPOT_LONG_ONLY",
                universe="TOP30",
                interval="1h",
                min_bars_required=10,
                components=[StrategyComponentSpec(id="neg", processor=neg_path, weight=1.0)],
            )
            engine = PortfolioComboEngine(loader=BQSimModuleLoader(tmpdir))
            allocs = engine.evaluate_strategy(spec, gdata)
            self.assertEqual(allocs, [])  # 100% USDT cash!

    def test_max_weight_cap_redistributes_excess_and_never_exceeds_one(self):
        # Raw weights: [0.80, 0.10, 0.10] with max_weight=0.40 -> [0.40, 0.30, 0.30]
        capped = apply_long_only_and_cap(np.array([0.80, 0.10, 0.10]), max_weight=0.40)
        self.assertAlmostEqual(capped[0], 0.40, places=6)
        self.assertAlmostEqual(capped[1], 0.30, places=6)
        self.assertAlmostEqual(capped[2], 0.30, places=6)
        self.assertAlmostEqual(float(np.sum(capped)), 1.0, places=6)

        # Only 2 positive assets with max_weight=0.40 -> [0.40, 0.40] (20% kept in USDT cash)
        capped_two = apply_long_only_and_cap(np.array([0.90, 0.10, -0.50]), max_weight=0.40)
        self.assertAlmostEqual(capped_two[0], 0.40, places=6)
        self.assertAlmostEqual(capped_two[1], 0.40, places=6)
        self.assertEqual(capped_two[2], 0.0)

    def test_futures_mode_preserves_negative_short_weights(self):
        symbols = ["BTCUSDT", "SOLUSDT"]
        buf = self._build_buffer(symbols, n_bars=20)
        gdata = build_panel_global_data(buf, symbols, "1h", "TOP30")

        with tempfile.TemporaryDirectory() as tmpdir:
            ls_path = self._write_temp_alpha(tmpdir, "alpha_ls.py", "[1.0, -1.0]")
            spec = PortfolioStrategySpec(
                strategy_code="futures_ls",
                enabled=True,
                mode="FUTURES_LONG_SHORT",
                universe="TOP30",
                interval="1h",
                min_bars_required=10,
                components=[StrategyComponentSpec(id="ls", processor=ls_path, weight=1.0)],
            )
            engine = PortfolioComboEngine(loader=BQSimModuleLoader(tmpdir))
            allocs = engine.evaluate_strategy(spec, gdata)
            alloc_map = {a["symbol"]: Decimal(a["weight"]) for a in allocs}
            self.assertEqual(alloc_map["BTCUSDT"], Decimal("0.50000000"))
            self.assertEqual(alloc_map["SOLUSDT"], Decimal("-0.50000000"))

    def test_loads_strategies_config_json_and_builds_rebalance_contract(self):
        cfg_path = os.path.abspath(
            os.path.join(os.path.dirname(__file__), "..", "strategies_config.json")
        )
        specs = load_portfolio_strategies(cfg_path)
        by_code = {s.strategy_code: s for s in specs}

        # All 11 verified production strategies enabled (5 Spot 1d legacy + 5 new prod alphas + 1 Core-3 combo);
        # smoke/demo and legacy datetime-failing Futures combos are disabled.
        expected_enabled = {
            "pool_1d_combo_invvol",
            "alpha_ai_1d_20261218_27",
            "alpha_ai_1d_20261218_39",
            "alpha_ai_20261212_168",
            "alpha_ai_20261212_25",
            "prod_fut_1d_combo_core3",
            "prod_fut_1d_tail_stability",
            "prod_fut_4h_ofi_amihud",
            "prod_fut_1d_basis_crowd_ofi",
            "prod_spot_1d_leader_trend_ofi",
            "prod_fut_1d_volume_stability",
        }
        self.assertEqual(set(by_code.keys()), expected_enabled)
        for code in by_code:
            self.assertFalse(code.startswith("smoke_test_"))

        spec_1d = by_code["pool_1d_combo_invvol"]
        self.assertEqual(spec_1d.mode, "SPOT_LONG_ONLY")
        self.assertEqual(spec_1d.universe, "TOP30")
        self.assertEqual(spec_1d.interval, "1d")
        self.assertTrue(spec_1d.requires_derivatives)
        self.assertEqual(len(spec_1d.components), 4)
        self.assertAlmostEqual(sum(c.weight for c in spec_1d.components), 1.0, places=4)

        spec_core3 = by_code["prod_fut_1d_combo_core3"]
        self.assertEqual(spec_core3.mode, "FUTURES_LONG_SHORT")
        self.assertEqual(spec_core3.universe, "TOP50")
        self.assertEqual(spec_core3.interval, "1d")
        self.assertTrue(spec_core3.requires_derivatives)
        self.assertEqual(len(spec_core3.components), 3)
        self.assertAlmostEqual(sum(c.weight for c in spec_core3.components), 1.0, places=4)

        spec_4h = by_code["prod_fut_4h_ofi_amihud"]
        self.assertEqual(spec_4h.mode, "FUTURES_LONG_SHORT")
        self.assertEqual(spec_4h.universe, "TOP30")
        self.assertEqual(spec_4h.interval, "4h")
        self.assertFalse(spec_4h.requires_derivatives)
        self.assertEqual(len(spec_4h.components), 1)

        payload = build_rebalance_payload(
            strategy_code=spec_core3.strategy_code,
            mode=spec_core3.mode,
            universe=spec_core3.universe,
            interval=spec_core3.interval,
            candle_open_time=1767657600000,
            candle_close_time=1767743999999,
            allocations=[{"symbol": "BTCUSDT", "weight": "0.12000000", "refPrice": "90000"}],
            generated_at_ms=1767744001500,
        )
        self.assertEqual(payload["rebalanceId"], "prod_fut_1d_combo_core3:TOP50:1d:1767657600000")
        self.assertEqual(payload["mode"], "FUTURES_LONG_SHORT")
        self.assertEqual(payload["universe"], "TOP50")
        self.assertEqual(payload["interval"], "1d")

    def test_production_pool_combos_execute_cleanly_against_real_bqsim_alphas(self):
        bqsim_repo = r"D:\WORKSPACE\research\BQSim"
        cfg_path = os.path.abspath(
            os.path.join(os.path.dirname(__file__), "..", "strategies_config.json")
        )
        if not os.path.exists(
            os.path.join(bqsim_repo, "research_factory", "pool", "1d", "alphas", "alpha_ai_1d_20261218_27.py")
        ):
            self.skipTest("BQSim pool alphas not found on host")

        specs = {s.strategy_code: s for s in load_portfolio_strategies(cfg_path)}
        engine = PortfolioComboEngine(loader=BQSimModuleLoader(bqsim_repo))
        tickers = [
            "BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT",
            "TRXUSDT", "ADAUSDT", "DOGEUSDT", "AVAXUSDT", "SUIUSDT",
            "LINKUSDT", "DOTUSDT", "TONUSDT", "NEARUSDT", "ATOMUSDT",
        ]
        rng = np.random.default_rng(42)

        for code, interval, step_ms in [
            ("pool_1d_combo_invvol", "1d", 86_400_000),
            ("prod_fut_1d_combo_core3", "1d", 86_400_000),
            ("prod_spot_1d_leader_trend_ofi", "1d", 86_400_000),
        ]:
            spec = specs[code]
            buf = CandleBuffer(max_size=400)
            dcache = DerivativesCache()
            n_bars = 260
            t0 = 1700000000000
            for idx_s, sym in enumerate(tickers):
                px = 100.0 * (idx_s + 1)
                candles = []
                basis_rows = []
                fr_rows = []
                for i in range(n_bars):
                    ot = t0 + i * step_ms
                    # Mild uptrend + cross-sectional vol & flow dispersion
                    ret = 0.004 + float(rng.normal(0.0, 0.015 + 0.002 * idx_s))
                    px = max(1.0, px * (1.0 + ret))
                    c = _make_candle(sym, interval, ot, px)
                    c["closeTime"] = ot + step_ms - 1
                    qv_noise = float(np.exp(rng.normal(0.0, 0.15 + 0.04 * idx_s)))
                    qv_val = 5_000_000.0 * (20 - idx_s) * qv_noise
                    c["quoteVolume"] = f"{qv_val:.4f}"
                    # Accelerating positive OFI in recent bars with cross-sectional spread
                    tb_ratio = min(0.85, max(0.25, (0.66 if i >= n_bars - 40 else 0.54) - 0.012 * idx_s))
                    c["takerBuyVolume"] = f"{1000.0 * tb_ratio:.4f}"
                    c["takerBuyQuoteVolume"] = f"{qv_val * tb_ratio:.4f}"
                    candles.append(c)
                    b_val = (0.0008 if i >= n_bars - 15 else 0.0002) + 0.0001 * (idx_s - 7)
                    basis_rows.append([ot, "0.0001", f"{b_val + 0.0002:.6f}", "-0.0001", f"{b_val:.6f}", "0", ot + step_ms - 1])
                    if i % 8 == 0 or interval == "1d":
                        fr_rows.append({"fundingTime": ot, "fundingRate": "0.00015"})
                buf.load_initial(sym, interval, candles)
                dcache.load_basis_rows(sym, interval, basis_rows)
                dcache.load_funding_rows(sym, interval, fr_rows)

            gd = build_panel_global_data(buf, tickers, interval, spec.universe, derivatives_cache=dcache)
            self.assertIsNotNone(gd)
            allocs = engine.evaluate_strategy(spec, gd)
            self.assertGreater(len(allocs), 0, f"{code} should produce non-empty allocations on bullish synthetic panel")
            abs_sum = sum(abs(Decimal(a["weight"])) for a in allocs)
            self.assertLessEqual(abs_sum, Decimal("1.00000000"))
            if spec.mode == "SPOT_LONG_ONLY":
                for a in allocs:
                    self.assertGreater(Decimal(a["weight"]), Decimal("0"))
                    self.assertLessEqual(Decimal(a["weight"]), Decimal(str(spec.max_weight)) + Decimal("0.00000001"))
            else:
                net_sum = sum(Decimal(a["weight"]) for a in allocs)
                self.assertLess(abs(net_sum), Decimal("0.001"))
                for a in allocs:
                    self.assertLessEqual(abs(Decimal(a["weight"])), Decimal(str(spec.max_weight)) + Decimal("0.00000001"))

    def test_real_bqsim_transformer_loads_cleanly_when_repo_present(self):
        bqsim_repo = r"D:\WORKSPACE\research\BQSim"
        if not os.path.exists(os.path.join(bqsim_repo, "transformers", "alpha_long_only.py")):
            self.skipTest("BQSim repo not found on host")

        loader = BQSimModuleLoader(bqsim_repo)
        TransformClass = loader.load_class("transformers/alpha_long_only.py", "Transform")
        t = TransformClass()
        t.create({}, {"max_weight": "0.40"})
        vec = np.array([10.0, -5.0, 2.0, 2.0], dtype=np.float64)
        t.transform(vec)
        self.assertEqual(vec[1], 0.0)
        self.assertAlmostEqual(vec[0], 0.40, places=6)
        self.assertAlmostEqual(float(np.sum(vec)), 1.0, places=6)

    def test_panel_global_data_computes_ofi_and_causal_btc_residual_features(self):
        rng = np.random.default_rng(123)
        n_bars = 40
        r_btc = rng.normal(0.001, 0.02, size=n_bars)
        r_sol = 1.8 * r_btc + 0.006
        r_zec = 0.6 * r_btc - 0.004

        def _series_from_rets(start_px, rets):
            pxs = [start_px]
            for r in rets[1:]:
                pxs.append(pxs[-1] * (1.0 + float(r)))
            return pxs

        prices = {
            "BTCUSDT": _series_from_rets(90000.0, r_btc),
            "SOLUSDT": _series_from_rets(200.0, r_sol),
            "ZECUSDT": _series_from_rets(50.0, r_zec),
        }
        buf = CandleBuffer(max_size=1000)
        for sym, pxs in prices.items():
            candles = []
            for i, px in enumerate(pxs):
                c = _make_candle(sym, "1d", 1700000000000 + i * 86_400_000, px)
                c["quoteVolume"] = "1000000.00000000"
                c["takerBuyVolume"] = "750.00000000"
                c["takerBuyQuoteVolume"] = "750000.00000000"  # OFI = +0.5
                candles.append(c)
            buf.load_initial(sym, "1d", candles)

        gd = build_panel_global_data(buf, ["BTCUSDT", "SOLUSDT", "ZECUSDT"], "1d", "TOP30", residual_days=20)
        self.assertIn("ofi", gd)
        self.assertIn("btc_beta", gd)
        self.assertIn("idiosyncratic_return", gd)
        self.assertIn("market_excess_return", gd)

        # OFI = (2*750k - 1M) / 1M = +0.5
        self.assertAlmostEqual(float(gd["ofi"][-1, 1]), 0.5, places=6)
        # Causal rolling beta matches 1.8 for SOL and 0.6 for ZEC; BTC beta = 1.0
        self.assertAlmostEqual(float(gd["btc_beta"][-1, 0]), 1.0, places=5)
        self.assertAlmostEqual(float(gd["btc_beta"][-1, 1]), 1.8, places=4)
        self.assertAlmostEqual(float(gd["btc_beta"][-1, 2]), 0.6, places=4)
        # Idiosyncratic return recovers +0.006 for SOL and -0.004 for ZEC
        self.assertAlmostEqual(float(gd["idiosyncratic_return"][-1, 0]), 0.0, places=6)
        self.assertAlmostEqual(float(gd["idiosyncratic_return"][-1, 1]), 0.006, places=4)
        self.assertAlmostEqual(float(gd["idiosyncratic_return"][-1, 2]), -0.004, places=4)

    def test_derivatives_cache_aligns_perp_basis_and_funding_rate_into_global_data(self):
        t0 = 1700000000000
        t1 = t0 + 3_600_000
        buf = CandleBuffer(max_size=100)
        buf.load_initial("BTCUSDT", "1h", [_make_candle("BTCUSDT", "1h", t0, 90000.0), _make_candle("BTCUSDT", "1h", t1, 90500.0)])
        buf.load_initial("SPOTONLYUSDT", "1h", [_make_candle("SPOTONLYUSDT", "1h", t0, 10.0), _make_candle("SPOTONLYUSDT", "1h", t1, 10.5)])

        dcache = DerivativesCache()
        # Closed premiumIndexKlines rows (closeTime < now)
        dcache.load_basis_rows(
            "BTCUSDT",
            "1h",
            [
                [t0, "0.0002", "0.0009", "-0.0001", "0.0005", "0", t0 + 3_599_999],
                [t1, "0.0005", "0.0012", "0.0001", "0.0010", "0", t1 + 3_599_999],
            ],
        )
        dcache.load_funding_rows("BTCUSDT", "1h", [{"fundingTime": t0, "fundingRate": "0.00015"}])

        gd = build_panel_global_data(buf, ["BTCUSDT", "SPOTONLYUSDT"], "1h", "TOP30", derivatives_cache=dcache)
        self.assertAlmostEqual(float(gd["perp_basis"][0, 0]), 0.0005, places=6)
        self.assertAlmostEqual(float(gd["perp_basis"][1, 0]), 0.0010, places=6)
        self.assertAlmostEqual(float(gd["perp_basis_high"][1, 0]), 0.0012, places=6)
        self.assertAlmostEqual(float(gd["perp_basis_low"][0, 0]), -0.0001, places=6)
        self.assertAlmostEqual(float(gd["funding_rate"][0, 0]), 0.00015, places=6)
        # Spot-only coin -> gracefully NaN
        self.assertTrue(np.isnan(gd["perp_basis"][0, 1]))

        # When derivatives_cache is None, keys still exist as NaN (never KeyError)
        gd_no_deriv = build_panel_global_data(buf, ["BTCUSDT"], "1h", "TOP30")
        self.assertIn("perp_basis", gd_no_deriv)
        self.assertIn("funding_rate", gd_no_deriv)
        self.assertTrue(np.isnan(gd_no_deriv["perp_basis"][0, 0]))

    def test_derivatives_sync_pairs_runs_concurrently_and_caches_non_perp(self):
        t0 = 1700000000000
        seen_threads = set()
        call_counts = {}
        lock = threading.Lock()

        class _FakeResponse:
            def __init__(self, status_code: int, payload):
                self.status_code = status_code
                self._payload = payload

            def raise_for_status(self):
                if self.status_code >= 400:
                    raise RuntimeError(f"HTTP {self.status_code}")

            def json(self):
                return self._payload

        class _FakeSession:
            def get(self, url, params=None, timeout=10):
                sym = params["symbol"]
                with lock:
                    seen_threads.add(threading.get_ident())
                    call_counts[(sym, url.rsplit("/", 1)[-1])] = (
                        call_counts.get((sym, url.rsplit("/", 1)[-1]), 0) + 1
                    )
                time.sleep(0.03)
                if sym == "SPOTONLYUSDT":
                    return _FakeResponse(400, {"code": -1121, "msg": "Invalid symbol."})
                if url.endswith("/premiumIndexKlines"):
                    basis = {"BTCUSDT": "0.0004", "ETHUSDT": "0.0006", "SOLUSDT": "0.0009", "AVAXUSDT": "-0.0002"}[sym]
                    return _FakeResponse(
                        200,
                        [[t0, "0.0001", basis, "-0.0003", basis, "0", t0 + 3_599_999]],
                    )
                return _FakeResponse(200, [{"fundingTime": t0, "fundingRate": "0.0001"}])

        dcache = DerivativesCache(max_workers=4, session=_FakeSession())
        pairs = [
            ("BTCUSDT", "1h"),
            ("ETHUSDT", "1h"),
            ("SOLUSDT", "1h"),
            ("AVAXUSDT", "1h"),
            ("SPOTONLYUSDT", "1h"),
            ("btcusdt", "1h"),  # duplicate (case-insensitive) should be deduped
        ]
        synced = dcache.sync_pairs(pairs, limit=5)
        self.assertEqual(synced, 4)
        self.assertGreaterEqual(len(seen_threads), 2)
        self.assertEqual(call_counts[("BTCUSDT", "premiumIndexKlines")], 1)
        self.assertEqual(call_counts[("SPOTONLYUSDT", "premiumIndexKlines")], 1)

        panel = dcache.align_to_panel([t0], ["BTCUSDT", "ETHUSDT", "SOLUSDT", "AVAXUSDT", "SPOTONLYUSDT"], "1h")
        self.assertAlmostEqual(float(panel["perp_basis"][0, 0]), 0.0004, places=6)
        self.assertAlmostEqual(float(panel["perp_basis"][0, 2]), 0.0009, places=6)
        self.assertAlmostEqual(float(panel["perp_basis"][0, 3]), -0.0002, places=6)
        self.assertAlmostEqual(float(panel["funding_rate"][0, 1]), 0.0001, places=6)
        self.assertTrue(np.isnan(panel["perp_basis"][0, 4]))

        # Second sync skips SPOTONLYUSDT immediately due to non-perp TTL cache
        dcache.sync_pairs([("SPOTONLYUSDT", "1h")], limit=5)
        self.assertEqual(call_counts[("SPOTONLYUSDT", "premiumIndexKlines")], 1)

    def test_derivatives_feed_mode_auto_true_false_and_config_flag(self):
        self.assertEqual(parse_derivatives_feed_mode("auto"), "auto")
        self.assertEqual(parse_derivatives_feed_mode(""), "auto")
        self.assertEqual(parse_derivatives_feed_mode("TRUE"), "true")
        self.assertEqual(parse_derivatives_feed_mode("false"), "false")

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg_path = os.path.join(tmpdir, "strategies.json")
            with open(cfg_path, "w", encoding="utf-8") as fh:
                json.dump(
                    {
                        "strategies": [
                            {
                                "strategyCode": "spot_plain",
                                "enabled": True,
                                "mode": "SPOT_LONG_ONLY",
                                "universe": "TOP30",
                                "interval": "1h",
                                "components": [{"id": "m", "processor": "builtin:momentum"}],
                            },
                            {
                                "strategyCode": "spot_basis_alpha",
                                "enabled": True,
                                "mode": "SPOT_LONG_ONLY",
                                "universe": "TOP30",
                                "interval": "1h",
                                "requiresDerivatives": True,
                                "components": [{"id": "b", "processor": "builtin:momentum"}],
                            },
                        ]
                    },
                    fh,
                )

            specs = load_portfolio_strategies(cfg_path)
            by_code = {s.strategy_code: s for s in specs}
            self.assertFalse(by_code["spot_plain"].requires_derivatives)
            self.assertTrue(by_code["spot_basis_alpha"].requires_derivatives)

            # mode="auto" -> only syncs strategies with requiresDerivatives=True
            self.assertFalse(should_sync_derivatives("auto", by_code["spot_plain"]))
            self.assertTrue(should_sync_derivatives("auto", by_code["spot_basis_alpha"]))

            # mode="true" -> force-enables for all
            self.assertTrue(should_sync_derivatives("true", by_code["spot_plain"]))
            self.assertTrue(should_sync_derivatives("true", by_code["spot_basis_alpha"]))

            # mode="false" -> force-disables for all
            self.assertFalse(should_sync_derivatives("false", by_code["spot_plain"]))
            self.assertFalse(should_sync_derivatives("false", by_code["spot_basis_alpha"]))


if __name__ == "__main__":
    unittest.main(verbosity=2)
