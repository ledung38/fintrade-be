from decimal import Decimal
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from agent_registry import evaluate_live_agent_sandboxed, parse_active_agents_response
from ast_guard import is_safe_alpha_filename, validate_alpha_source
from bqsim_adapter import build_panel_global_data
from candle_buffer import CandleBuffer
from sandbox_runner import run_bundle_in_sandbox
from simulation_engine import SimulationGateThresholds, run_simulation_gate


def _build_synthetic_panel(n_bars=120, trend=0.004, seed=7):
    rng = np.random.default_rng(seed)
    tickers = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "TRXUSDT", "AVAXUSDT"]
    buf = CandleBuffer(max_size=500)
    t0 = 1700000000000
    step = 86_400_000

    for idx_s, sym in enumerate(tickers):
        px = 100.0 * (idx_s + 1)
        candles = []
        for i in range(n_bars):
            ot = t0 + i * step
            # Give SOL & BTC slightly higher drift so momentum alpha captures positive Sharpe
            drift = trend * (1.3 if idx_s in (0, 2) else 0.6)
            ret = drift + float(rng.normal(0.0, 0.012))
            px = max(1.0, px * (1.0 + ret))
            candles.append(
                {
                    "symbol": sym,
                    "interval": "1d",
                    "openTime": ot,
                    "closeTime": ot + step - 1,
                    "open": f"{px * 0.995:.4f}",
                    "high": f"{px * 1.01:.4f}",
                    "low": f"{px * 0.99:.4f}",
                    "close": f"{px:.4f}",
                    "volume": "1000.0000",
                    "quoteVolume": f"{px * 1000.0:.4f}",
                    "takerBuyVolume": "600.0000",
                    "takerBuyQuoteVolume": f"{px * 600.0:.4f}",
                    "tradesCount": 100,
                    "isClosed": True,
                }
            )
        buf.load_initial(sym, "1d", candles)
    return build_panel_global_data(buf, tickers, "1d", "TOP10")


VALID_CAUSAL_ALPHA = """
import math
import numpy as np

class Alpha:
    def create(self, global_data, xml_node):
        self.lookback = int(xml_node.get("lookback", 10))
        self.close = global_data["close"]
        self.valid = global_data[xml_node.get("universe", "TOP10")]

    def generate(self, di):
        if di < self.lookback + 1:
            return
        d = di - 1
        for i in range(len(self.alpha)):
            if not self.valid[d, i]:
                continue
            c_now = float(self.close[d, i])
            c_old = float(self.close[d - self.lookback, i])
            if math.isfinite(c_now) and math.isfinite(c_old) and c_old > 0:
                mom = (c_now - c_old) / c_old
                if mom > 0:
                    self.alpha[i] = mom
"""

LOOKAHEAD_CHEAT_ALPHA = """
import numpy as np

class Alpha:
    def create(self, global_data, xml_node):
        self.close = global_data["close"]

    def generate(self, di):
        # Cheats by peeking at future bar di + 1!
        if di + 1 >= len(self.close):
            return
        for i in range(len(self.alpha)):
            if self.close[di + 1, i] > self.close[di, i]:
                self.alpha[i] = 1.0
"""


class TestBotAgentSecurityAndSimulationGate(unittest.TestCase):
    def test_ast_guard_blocks_all_rce_and_escape_vectors(self):
        attacks = [
            ("os_import.py", "import os\nclass Alpha:\n  def create(self,g,x): pass\n  def generate(self,d): os.system('id')"),
            ("subprocess_from.py", "from subprocess import Popen\nclass Alpha:\n  def create(self,g,x): pass\n  def generate(self,d): pass"),
            ("requests_net.py", "import requests\nclass Alpha:\n  def create(self,g,x): pass\n  def generate(self,d): pass"),
            ("dunder_escape.py", "class Alpha:\n  def create(self,g,x): self.x = ().__class__.__bases__[0].__subclasses__()\n  def generate(self,d): pass"),
            ("open_file.py", "class Alpha:\n  def create(self,g,x): open('/etc/passwd')\n  def generate(self,d): pass"),
            ("eval_call.py", "class Alpha:\n  def create(self,g,x): eval('1+1')\n  def generate(self,d): pass"),
            ("getattr_bypass.py", "class Alpha:\n  def create(self,g,x): getattr(g, 'keys')\n  def generate(self,d): pass"),
            ("missing_class.py", "import numpy as np\ndef helper(): return 1"),
        ]
        for fname, src in attacks:
            res = validate_alpha_source(src, filename=fname)
            self.assertFalse(res.passed, f"AST guard MUST block {fname}")
            self.assertGreater(len(res.errors), 0)

        self.assertFalse(is_safe_alpha_filename("../evil.py"))
        self.assertFalse(is_safe_alpha_filename("dir/evil.py"))
        self.assertFalse(is_safe_alpha_filename("evil.sh"))
        self.assertTrue(is_safe_alpha_filename("alpha_ai_1d_20261218_27.py"))

    def test_ast_guard_accepts_all_8_real_bqsim_pool_alphas(self):
        bqsim_pool = r"D:\WORKSPACE\research\BQSim\research_factory\pool"
        if not os.path.exists(bqsim_pool):
            self.skipTest("BQSim repo not found on host")

        checked = 0
        for tf in ("1d", "1h"):
            folder = os.path.join(bqsim_pool, tf, "alphas")
            for fname in os.listdir(folder):
                if not fname.endswith(".py"):
                    continue
                with open(os.path.join(folder, fname), "r", encoding="utf-8") as fh:
                    src = fh.read()
                res = validate_alpha_source(src, filename=fname)
                self.assertTrue(res.passed, f"Real pool alpha {fname} failed AST guard: {res.errors}")
                checked += 1
        self.assertGreaterEqual(checked, 8)

    def test_sandbox_enforces_hard_timeout_on_infinite_loop(self):
        gd = _build_synthetic_panel(n_bars=40)
        inf_alpha = """
class Alpha:
    def create(self, global_data, xml_node):
        pass
    def generate(self, di):
        while True:
            pass
"""
        res = run_bundle_in_sandbox(
            source_files={"loop.py": inf_alpha},
            components=[{"id": "loop", "file": "loop.py", "weight": 1.0, "params": {}}],
            global_data=gd,
            universe="TOP10",
            mode="SPOT_LONG_ONLY",
            max_weight=0.4,
            di_list=[20],
            timeout_sec=1.5,
            max_cpu_sec=2,
        )
        self.assertFalse(res.ok)
        self.assertIn("timed out", (res.error or "").lower())

    def test_simulation_gate_passes_good_causal_alpha_and_rejects_lookahead_cheater(self):
        gd = _build_synthetic_panel(n_bars=120, trend=0.005, seed=11)
        th = SimulationGateThresholds(
            min_sharpe=0.5,
            max_drawdown_pct=35.0,
            min_active_ratio=0.05,
            min_return_pct=0.0,
            max_ms_per_bar=500.0,
        )

        # 1. Valid causal momentum alpha -> PASSES all hard gates
        pass_report = run_simulation_gate(
            source_files={"mom.py": VALID_CAUSAL_ALPHA},
            components=[{"id": "mom", "file": "mom.py", "weight": 1.0, "params": {"lookback": "10"}}],
            global_data=gd,
            universe="TOP10",
            mode="SPOT_LONG_ONLY",
            max_weight=0.4,
            min_bars_required=20,
            thresholds=th,
        )
        self.assertTrue(pass_report["passed"], f"Expected PASS, got: {pass_report.get('error')}")
        self.assertTrue(pass_report["astPassed"])
        self.assertTrue(pass_report["lookaheadPassed"])
        self.assertLessEqual(pass_report["maxLookaheadDiff"], 1e-9)
        self.assertGreater(pass_report["sharpe"], 0.5)
        self.assertGreater(len(pass_report["equityCurve"]), 10)

        # 2. Look-ahead cheater -> REJECTED even though its fake Sharpe is huge!
        cheat_report = run_simulation_gate(
            source_files={"cheat.py": LOOKAHEAD_CHEAT_ALPHA},
            components=[{"id": "cheat", "file": "cheat.py", "weight": 1.0, "params": {}}],
            global_data=gd,
            universe="TOP10",
            mode="SPOT_LONG_ONLY",
            max_weight=0.4,
            min_bars_required=20,
            thresholds=th,
        )
        self.assertFalse(cheat_report["passed"])
        self.assertFalse(cheat_report["lookaheadPassed"])
        self.assertIn("lookahead", (cheat_report["error"] or "").lower())

        # 3. Inactive / zero-allocation alpha -> REJECTED by active_ratio & sharpe hard gates
        dead_alpha = """
class Alpha:
    def create(self, global_data, xml_node):
        pass
    def generate(self, di):
        return
"""
        dead_report = run_simulation_gate(
            source_files={"dead.py": dead_alpha},
            components=[{"id": "dead", "file": "dead.py", "weight": 1.0, "params": {}}],
            global_data=gd,
            universe="TOP10",
            mode="SPOT_LONG_ONLY",
            max_weight=0.4,
            min_bars_required=20,
            thresholds=th,
        )
        self.assertFalse(dead_report["passed"])
        self.assertEqual(dead_report["activeRatio"], 0.0)

    def test_dynamic_agent_registry_parses_and_evaluates_live_in_sandbox(self):
        gd = _build_synthetic_panel(n_bars=50, trend=0.005, seed=9)
        api_body = {
            "data": [
                {
                    "id": 42,
                    "code": "user_mom_1d",
                    "version": 1,
                    "artifactSha256": "abc123",
                    "mode": "SPOT_LONG_ONLY",
                    "universe": "TOP10",
                    "candleInterval": "1d",
                    "maxWeight": "0.400000",
                    "barrierTimeoutSec": "3.00",
                    "minBarsRequired": 20,
                    "requiresDerivatives": False,
                    "configJson": {
                        "components": [
                            {"id": "mom", "file": "mom.py", "weight": 1.0, "params": {"lookback": "10"}}
                        ]
                    },
                    "sourceFiles": [{"filename": "mom.py", "content": VALID_CAUSAL_ALPHA}],
                }
            ]
        }

        specs = parse_active_agents_response(api_body)
        self.assertEqual(len(specs), 1)
        self.assertEqual(specs[0].agent_id, 42)
        allocs = evaluate_live_agent_sandboxed(specs[0], gd)
        self.assertGreater(len(allocs), 0)
        total_w = sum(Decimal(a["weight"]) for a in allocs)
        self.assertLessEqual(total_w, Decimal("1.00000000"))
        for a in allocs:
            self.assertLessEqual(Decimal(a["weight"]), Decimal("0.40000000"))

    def test_sandbox_futures_enforces_dollar_neutrality_and_max_weight_cap(self):
        gd = _build_synthetic_panel(n_bars=40, trend=0.002, seed=13)
        # Deliberately biased & uncapped raw alpha: [10.0, 2.0, 1.0, 0.5, 0.5] -> all positive raw scores!
        raw_alpha = """
class Alpha:
    def create(self, global_data, xml_node):
        pass
    def generate(self, di):
        vals = [10.0, 2.0, 1.0, 0.5, 0.5]
        for i, v in enumerate(vals[:len(self.alpha)]):
            self.alpha[i] = v
"""
        res = run_bundle_in_sandbox(
            source_files={"biased.py": raw_alpha},
            components=[{"id": "biased", "file": "biased.py", "weight": 1.0, "params": {}}],
            global_data=gd,
            universe="TOP10",
            mode="FUTURES_LONG_SHORT",
            max_weight=0.25,
            di_list=[30],
            timeout_sec=15.0,
        )
        self.assertTrue(res.ok, f"Sandbox failed: {res.error}")
        w = res.weights_by_di[30]
        # Must be exact dollar-neutral, capped at max_weight=0.25, and L1 <= 1.0
        self.assertAlmostEqual(float(np.sum(w)), 0.0, places=6)
        self.assertLessEqual(float(np.max(np.abs(w))), 0.25 + 1e-6)
        self.assertLessEqual(float(np.sum(np.abs(w))), 1.0 + 1e-6)
        self.assertGreater(float(np.sum(np.abs(w))), 0.4)

    def test_futures_simulation_uses_true_1x_funding_without_bar_multiplier_bug(self):
        # Zero price movement + constant funding_rate = +0.0010 on ticker 0 (SHORT -0.5) and 0.0 on ticker 1 (LONG +0.5).
        # True 1x funding PnL per bar = -(-0.5 * 0.0010) = +0.0005/bar (regardless of bars_per_day = 1 or 6!).
        # With the old buggy (3.0 / bars_per_day), 1d would falsely earn 3x (+0.0015/bar) and 4h would earn 0.5x (+0.00025/bar).
        fixed_ls = """
class Alpha:
    def create(self, global_data, xml_node):
        pass
    def generate(self, di):
        self.alpha[0] = -1.0
        self.alpha[1] = 1.0
"""
        for bars_per_day in (1, 6):
            gd = _build_synthetic_panel(n_bars=30, trend=0.0, seed=19)
            gd["return"][:] = 0.0
            gd["funding_rate"][:] = 0.0
            gd["funding_rate"][:, 0] = 0.0010  # Positive funding on shorted coin 0
            gd["bars_per_day"] = bars_per_day
            gd["periods_per_year"] = 365 * bars_per_day

            report = run_simulation_gate(
                source_files={"fixed_ls.py": fixed_ls},
                components=[{"id": "fixed_ls", "file": "fixed_ls.py", "weight": 1.0, "params": {}}],
                global_data=gd,
                universe="TOP10",
                mode="FUTURES_LONG_SHORT",
                max_weight=0.50,
                min_bars_required=10,
                thresholds=SimulationGateThresholds(min_sharpe=-10.0, min_return_pct=-99.0),
            )
            self.assertEqual(report["barsEvaluated"], 19)
            # First bar pays initial entry fee (1.0 * 0.0005 = 0.0005), every bar earns +0.0005 funding (zero TVR after bar 1).
            # Expected net NAV = 100 * (1 + 0.0) * (1 + 0.0005)^18 = 100.9038% -> totalReturnPct ~= +0.9038%
            # (Buggy 3x on 1d would give ~+2.79% and buggy 0.5x on 4h would give ~+0.42%!)
            expected_ret_pct = ((1.0005 ** 18) - 1.0) * 100.0
            self.assertAlmostEqual(
                report["totalReturnPct"],
                expected_ret_pct,
                places=2,
                msg=f"Funding must be exact 1x for bars_per_day={bars_per_day}",
            )


if __name__ == "__main__":
    unittest.main(verbosity=2)
