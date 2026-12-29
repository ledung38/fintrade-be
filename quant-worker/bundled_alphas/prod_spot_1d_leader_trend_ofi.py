"""
Production Alpha #4: prod_spot_1d_leader_trend_ofi
Mode      : SPOT_LONG_ONLY (Cash-Preserving Defensive Trend, Zero Liquidation Risk)
Universe  : TOP10 Spot USDT
Interval  : 1d
Derivatives Required: False (100% Spot OHLCV + taker-buy volume)

Economic Mechanism (Dynamic Macro-Leader Trend Quality x Defensive OFI Quality Rotation):
  Zero hardcoded ticker lists. Dynamically identifies the #1 most liquid crypto asset over
  a 90-day median quote-volume window as the structural macro risk-on anchor. Enters Spot
  only when the macro leader is above its 100-day SMA AND exhibits positive 30-day return
  signal-to-noise (t-stat >= 1.2 within a 5-day hysteresis window); otherwise holds 100% USDT
  cash to avoid crypto bear crashes. When risk-on, allocates across top-4 uptrending TOP10
  coins with healthy 14-day spot OFI, inverse-downside-variance weighted and 5-day smoothed.

Live-Parity Guarantees:
  - 100% AST-guard compliant (only math & numpy imports; zero datetime/os/dunders).
  - 100% stateless generate(di) -> identical in single-bar live sandbox & full backtest.
  - Strictly causal: all array indexing <= di - self.delay (zero look-ahead bias).
  - Always invests in >= 3 coins with max_weight=0.35 (sum=1.0) or 100% cash (sum=0.0) ->
    exact 1:1 parity between BQSim alpha_long_only and FinTrade sandbox_runner.
"""
import math
import numpy as np


class Alpha:
    def create(self, global_data, xml_node):
        self.delay = max(1, int(xml_node.get("delay", 1)))
        self.tstat_days = max(10, int(xml_node.get("tstat_days", 30)))
        self.tstat_th = float(xml_node.get("tstat_th", 1.2))
        self.macro_days = max(30, int(xml_node.get("macro_days", 100)))
        self.hold_days = max(1, int(xml_node.get("hold_days", 5)))
        self.smooth_days = max(1, int(xml_node.get("smooth_days", 5)))
        self.coin_sma_days = max(10, int(xml_node.get("coin_sma_days", 25)))
        self.vol_days = max(15, int(xml_node.get("vol_days", 45)))
        self.ofi_days = max(5, int(xml_node.get("ofi_days", 14)))
        self.top_k = max(3, int(xml_node.get("top_k", 4)))
        self.max_weight = float(xml_node.get("max_weight", 0.35))

        self.close = global_data["close"]
        self.ret = global_data["return"]
        self.qv = global_data["quote_volume"]
        self.ofi = global_data["ofi"]
        univ = str(xml_node.get("universe", "TOP10")).upper()
        self.valid = global_data[univ] if univ in global_data else global_data["TOP10"]

    def _finalize_spot(self, raw):
        out = np.zeros(len(raw), dtype=np.float64)
        idx = np.where(np.isfinite(raw) & (raw > 1e-12))[0]
        if len(idx) < 3:
            return out
        vals = raw[idx].astype(np.float64)
        s = float(np.sum(vals))
        if s <= 1e-12:
            return out
        w = vals / s
        cap = self.max_weight
        n = len(idx)
        if cap < 1.0 - 1e-12 and n * cap >= 1.0 - 1e-9:
            fixed = np.zeros(n, dtype=bool)
            for _ in range(n + 1):
                over = (~fixed) & (w > cap + 1e-12)
                if not np.any(over):
                    break
                w[over] = cap
                fixed[over] = True
                rem = max(1.0 - float(np.sum(w[fixed])), 0.0)
                free_sum = float(np.sum(w[~fixed]))
                if free_sum <= 1e-12 or rem <= 1e-12:
                    w[~fixed] = 0.0
                    break
                w[~fixed] *= rem / free_sum
        out[idx] = w
        return out

    def _find_leader(self, t):
        v = np.asarray(self.valid[t], dtype=bool)
        idxs = np.where(v)[0]
        best_ii = -1
        best_q = -1.0
        for ii in idxs:
            qw = np.asarray(self.qv[t - 89 : t + 1, ii], dtype=np.float64)
            qf = qw[np.isfinite(qw)]
            if len(qf) < 30:
                continue
            mq = float(np.median(qf))
            if mq > best_q:
                best_q = mq
                best_ii = int(ii)
        return best_ii

    def _day_weights(self, t):
        n = len(self.alpha)
        ldr = self._find_leader(t)
        if ldr < 0:
            return np.zeros(n, dtype=np.float64)

        regime_on = False
        for k in range(self.hold_days):
            tk = t - k
            cw = np.asarray(self.close[tk - self.macro_days + 1 : tk + 1, ldr], dtype=np.float64)
            rw = np.asarray(self.ret[tk - self.tstat_days + 1 : tk + 1, ldr], dtype=np.float64)
            if not (np.all(np.isfinite(cw)) and np.all(np.isfinite(rw))):
                continue
            if float(cw[-1]) <= float(np.mean(cw)):
                continue
            sd = max(float(np.std(rw)), 1e-6)
            tstat = (float(np.mean(rw)) / sd) * math.sqrt(float(self.tstat_days))
            if tstat >= self.tstat_th:
                regime_on = True
                break

        if not regime_on:
            return np.zeros(n, dtype=np.float64)

        v = np.asarray(self.valid[t], dtype=bool)
        cands = []
        win_c = max(self.coin_sma_days, self.vol_days)
        for ii in np.where(v)[0]:
            cw = np.asarray(self.close[t - win_c : t + 1, ii], dtype=np.float64)
            if not np.all(np.isfinite(cw)) or np.any(cw <= 0.0):
                continue
            if float(cw[-1]) <= float(np.mean(cw[-self.coin_sma_days :])):
                continue
            rw = np.asarray(self.ret[t - self.vol_days + 1 : t + 1, ii], dtype=np.float64)
            rf = rw[np.isfinite(rw)]
            if len(rf) < max(10, self.vol_days // 2):
                continue
            if float(np.std(rf)) < 0.008:
                continue
            dn = max(math.sqrt(float(np.mean(np.where(rf < 0.0, rf * rf, 0.0)))), 0.008)
            qw = np.asarray(self.qv[t - 29 : t + 1, ii], dtype=np.float64)
            qf = qw[np.isfinite(qw)]
            if len(qf) < 10:
                continue
            q30 = float(np.mean(qf))
            if q30 <= 0.0:
                continue
            ow = np.asarray(self.ofi[t - self.ofi_days + 1 : t + 1, ii], dtype=np.float64)
            of = ow[np.isfinite(ow)]
            o_mu = float(np.mean(of)) if len(of) >= 5 else 0.0
            if o_mu < -0.02:
                continue
            score = (math.log1p(q30 / 1e6) * max(o_mu + 0.05, 0.01)) / dn
            cands.append((score, int(ii), 1.0 / (dn * dn)))

        if len(cands) < 3:
            return np.zeros(n, dtype=np.float64)
        cands.sort(key=lambda x: x[0], reverse=True)
        raw = np.zeros(n, dtype=np.float64)
        for _, ii, w in cands[: self.top_k]:
            raw[ii] = w
        return self._finalize_spot(raw)

    def generate(self, di):
        d = di - self.delay
        min_req = max(self.macro_days + self.hold_days, 90, self.vol_days) + self.smooth_days + 3
        if d < min_req:
            return

        cur = self._day_weights(d)
        if float(np.sum(cur)) <= 1e-9:
            return

        if self.smooth_days <= 1:
            final_w = cur
        else:
            acc = cur.copy()
            cnt = 1
            for s in range(1, self.smooth_days):
                prev = self._day_weights(d - s)
                if float(np.sum(prev)) > 1e-9:
                    acc += prev
                    cnt += 1
            final_w = self._finalize_spot(acc / float(cnt))

        for ii in range(len(self.alpha)):
            if final_w[ii] > 1e-12:
                self.alpha[ii] = float(final_w[ii])
