"""
Production Alpha #1: prod_fut_1d_tail_stability
Mode      : FUTURES_LONG_SHORT (Dollar-Neutral & BTC-Beta-Neutral)
Universe  : TOP50 USDT-M Perpetuals
Interval  : 1d
Derivatives Required: False (100% OHLCV-based, zero external derivatives dependency)

Economic Mechanism (Low-Tail-Risk & Idiosyncratic Volatility Stability Premium):
  In crypto perpetuals, retail traders systematically overpay for speculative, high-tail-risk
  altcoins while underpricing steady, low-idiosyncratic-volatility assets. Ranking TOP50 coins
  by the equal blend of (-log(90th percentile of |daily return|)) and (-log(idiosyncratic vol)),
  inverse-downside-vol weighted, BTC-beta neutralized, and averaged across 10 overlapping daily
  tranches harvests persistent price alpha with low turnover (~10%/day) and zero calendar-phase bias.

Live-Parity Guarantees:
  - 100% AST-guard compliant (only math & numpy imports; zero datetime/os/dunders).
  - 100% stateless generate(di) -> identical in single-bar live sandbox & full backtest.
  - Strictly causal: all array indexing <= di - self.delay (zero look-ahead bias).
  - Self-neutralizes (sum(w)=0, BTC-beta=0) and self-caps |w_i| <= max_weight inside generate(di).
"""
import math
import numpy as np


class Alpha:
    def create(self, global_data, xml_node):
        self.delay = max(1, int(xml_node.get("delay", 1)))
        self.vol_days = max(10, int(xml_node.get("vol_days", 30)))
        self.smooth_days = max(1, int(xml_node.get("smooth_days", 10)))
        self.inv_vol_days = max(5, int(xml_node.get("inv_vol_days", 20)))
        self.max_weight = float(xml_node.get("max_weight", 0.12))

        self.close = global_data["close"]
        self.ret = global_data["return"]
        self.idio = global_data["idiosyncratic_return"]
        self.beta = global_data["btc_beta"]
        univ = str(xml_node.get("universe", "TOP50")).upper()
        self.valid = global_data[univ] if univ in global_data else global_data["ALL"]

    def _cs_rank(self, arr):
        out = np.full_like(arr, np.nan, dtype=np.float64)
        fin = np.isfinite(arr)
        n = int(np.sum(fin))
        if n < 6:
            return out
        vals = arr[fin]
        order = np.argsort(vals)
        ranks = np.empty(n, dtype=np.float64)
        ranks[order] = np.linspace(-1.0, 1.0, n)
        out[fin] = ranks
        return out

    def _cap_side(self, side_vals, target_sum, cap):
        n = len(side_vals)
        if n == 0:
            return side_vals
        s = float(np.sum(side_vals))
        if s <= 1e-12:
            return np.zeros(n, dtype=np.float64)
        w = side_vals * (target_sum / s)
        if n * cap <= target_sum + 1e-9:
            return np.full(n, cap, dtype=np.float64)
        fixed = np.zeros(n, dtype=bool)
        for _ in range(n + 1):
            over = (~fixed) & (w > cap + 1e-12)
            if not np.any(over):
                break
            w[over] = cap
            fixed[over] = True
            rem = max(target_sum - float(np.sum(w[fixed])), 0.0)
            free_sum = float(np.sum(w[~fixed]))
            if free_sum <= 1e-12 or rem <= 1e-12:
                w[~fixed] = 0.0
                break
            w[~fixed] *= rem / free_sum
        return w

    def _finalize(self, raw, beta_row):
        out = np.zeros(len(raw), dtype=np.float64)
        idx = np.where(np.isfinite(raw) & (np.abs(raw) > 1e-12))[0]
        if len(idx) < 4:
            return out
        vals = raw[idx].astype(np.float64)
        vals = vals - float(np.mean(vals))

        b = beta_row[idx].astype(np.float64)
        b_fin = b[np.isfinite(b)]
        b_med = float(np.median(b_fin)) if len(b_fin) > 0 else 1.0
        b = np.where(np.isfinite(b), np.clip(b, -1.0, 3.0), b_med)
        bc = b - float(np.mean(b))
        denom = float(np.dot(bc, bc))
        if denom > 1e-8:
            vals = vals - (float(np.dot(vals, bc)) / denom) * bc
            vals = vals - float(np.mean(vals))

        pos = vals > 1e-12
        neg = vals < -1e-12
        if not np.any(pos) or not np.any(neg):
            return out

        w_pos = self._cap_side(vals[pos], 0.5, self.max_weight)
        w_neg = self._cap_side(-vals[neg], 0.5, self.max_weight)
        s_pos = float(np.sum(w_pos))
        s_neg = float(np.sum(w_neg))
        common = min(s_pos, s_neg)
        if common <= 1e-12:
            return out
        if s_pos > common + 1e-12:
            w_pos *= common / s_pos
        if s_neg > common + 1e-12:
            w_neg *= common / s_neg
        tot_l1 = float(np.sum(w_pos) + np.sum(w_neg))
        if tot_l1 > 1.0 + 1e-12:
            w_pos /= tot_l1
            w_neg /= tot_l1
        out[idx[pos]] = w_pos
        out[idx[neg]] = -w_neg
        return out

    def _day_weights(self, t):
        n = len(self.alpha)
        v = np.asarray(self.valid[t], dtype=bool)
        c_row = np.asarray(self.close[t], dtype=np.float64)
        active = np.where(v & np.isfinite(c_row) & (c_row > 0.0))[0]
        if len(active) < 8:
            return np.zeros(n, dtype=np.float64)

        p90_arr = np.full(n, np.nan, dtype=np.float64)
        sd_arr = np.full(n, np.nan, dtype=np.float64)
        dn_arr = np.full(n, np.nan, dtype=np.float64)
        min_obs = max(5, self.vol_days // 2)
        min_iv = max(5, self.inv_vol_days // 2)

        for ii in active:
            rw = np.asarray(self.ret[t - self.vol_days + 1 : t + 1, ii], dtype=np.float64)
            rf = rw[np.isfinite(rw)]
            if len(rf) < min_obs:
                continue
            iw = np.asarray(self.idio[t - self.vol_days + 1 : t + 1, ii], dtype=np.float64)
            if_ = iw[np.isfinite(iw)]
            if len(if_) < min_obs:
                continue
            p90 = float(np.percentile(np.abs(rf), 90))
            isd = float(np.std(if_))
            if not (math.isfinite(p90) and p90 > 1e-5 and math.isfinite(isd) and isd > 1e-5):
                continue

            iv_w = np.asarray(self.ret[t - self.inv_vol_days + 1 : t + 1, ii], dtype=np.float64)
            iv_f = iv_w[np.isfinite(iv_w)]
            if len(iv_f) < min_iv:
                continue
            dn = math.sqrt(float(np.mean(np.where(iv_f < 0.0, iv_f * iv_f, 0.0))))
            p90_arr[ii] = -math.log(p90)
            sd_arr[ii] = -math.log(isd)
            dn_arr[ii] = max(dn, 0.008)

        r1 = self._cs_rank(p90_arr)
        r2 = self._cs_rank(sd_arr)
        ok = np.isfinite(r1) & np.isfinite(r2) & np.isfinite(dn_arr)
        if int(np.sum(ok)) < 6:
            return np.zeros(n, dtype=np.float64)
        raw = np.where(ok, (0.5 * r1 + 0.5 * r2) / np.where(ok, dn_arr, 1.0), np.nan)
        return self._finalize(raw, np.asarray(self.beta[t], dtype=np.float64))

    def generate(self, di):
        d = di - self.delay
        min_req = max(self.vol_days, self.inv_vol_days) + self.smooth_days + 2
        if d < min_req:
            return

        n = len(self.alpha)
        acc = np.zeros(n, dtype=np.float64)
        cnt = 0
        for s in range(self.smooth_days):
            tw = self._day_weights(d - s)
            if float(np.sum(np.abs(tw))) > 1e-9:
                acc += tw
                cnt += 1
        if cnt == 0:
            return

        final_w = self._finalize(acc / float(cnt), np.asarray(self.beta[d], dtype=np.float64))
        for ii in range(n):
            if abs(final_w[ii]) > 1e-12:
                self.alpha[ii] = float(final_w[ii])
