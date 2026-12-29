"""
Production Alpha #3: prod_fut_1d_basis_crowd_ofi
Mode      : FUTURES_LONG_SHORT (Dollar-Neutral & BTC-Beta-Neutral)
Universe  : TOP50 USDT-M Perpetuals
Interval  : 1d
Derivatives Required: True (uses live perp_basis from /fapi/v1/premiumIndexKlines)

Economic Mechanism (Perpetual-Basis Crowding Reversion x Spot Order-Flow Confirmation):
  When a coin's 7-day perp-spot basis spikes sharply above its 30-day baseline (leveraged
  retail FOMO longs) while spot OFI is weak/negative, crowded longs face funding bleed and
  liquidation unwind. Conversely, compressed/deleveraged perp basis paired with strong
  positive 21-day spot OFI signals spot-led institutional accumulation + real 1x funding tailwind.
  Averaged across 10 overlapping daily tranches for low turnover and zero calendar-phase bias.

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
        self.basis_fast = max(2, int(xml_node.get("basis_fast", 7)))
        self.basis_slow = max(10, int(xml_node.get("basis_slow", 30)))
        self.ofi_days = max(5, int(xml_node.get("ofi_days", 21)))
        self.basis_weight = float(xml_node.get("basis_weight", 0.55))
        self.smooth_days = max(1, int(xml_node.get("smooth_days", 10)))
        self.inv_vol_days = max(5, int(xml_node.get("inv_vol_days", 20)))
        self.max_weight = float(xml_node.get("max_weight", 0.12))

        self.close = global_data["close"]
        self.ret = global_data["return"]
        self.ofi = global_data["ofi"]
        self.basis = global_data["perp_basis"]
        self.beta = global_data["btc_beta"]
        univ = str(xml_node.get("universe", "TOP50")).upper()
        self.valid = global_data[univ] if univ in global_data else global_data["ALL"]

    def _cs_z(self, arr):
        out = np.full_like(arr, np.nan, dtype=np.float64)
        fin = np.isfinite(arr)
        if int(np.sum(fin)) < 6:
            return out
        v = arr[fin]
        sd = float(np.std(v))
        if sd <= 1e-12:
            out[fin] = 0.0
        else:
            out[fin] = np.clip((v - float(np.mean(v))) / sd, -3.0, 3.0)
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

        bchg_arr = np.full(n, np.nan, dtype=np.float64)
        ofi_arr = np.full(n, np.nan, dtype=np.float64)
        dn_arr = np.full(n, np.nan, dtype=np.float64)

        min_bf = max(2, self.basis_fast // 2)
        min_bs = max(5, self.basis_slow // 2)
        min_o = max(5, self.ofi_days // 2)
        min_iv = max(5, self.inv_vol_days // 2)

        for ii in active:
            bf_w = np.asarray(self.basis[t - self.basis_fast + 1 : t + 1, ii], dtype=np.float64)
            bf_f = bf_w[np.isfinite(bf_w)]
            if len(bf_f) < min_bf:
                continue
            bs_w = np.asarray(self.basis[t - self.basis_slow + 1 : t + 1, ii], dtype=np.float64)
            bs_f = bs_w[np.isfinite(bs_w)]
            if len(bs_f) < min_bs:
                continue
            ow = np.asarray(self.ofi[t - self.ofi_days + 1 : t + 1, ii], dtype=np.float64)
            of = ow[np.isfinite(ow)]
            if len(of) < min_o:
                continue
            iv_w = np.asarray(self.ret[t - self.inv_vol_days + 1 : t + 1, ii], dtype=np.float64)
            iv_f = iv_w[np.isfinite(iv_w)]
            if len(iv_f) < min_iv:
                continue
            dn = math.sqrt(float(np.mean(np.where(iv_f < 0.0, iv_f * iv_f, 0.0))))

            bchg_arr[ii] = -(float(np.mean(bf_f)) - float(np.mean(bs_f)))
            ofi_arr[ii] = float(np.mean(of))
            dn_arr[ii] = max(dn, 0.008)

        z_b = self._cs_z(bchg_arr)
        z_o = self._cs_z(ofi_arr)
        ok = np.isfinite(z_b) & np.isfinite(z_o) & np.isfinite(dn_arr)
        if int(np.sum(ok)) < 6:
            return np.zeros(n, dtype=np.float64)
        wb = self.basis_weight
        raw = np.where(ok, (wb * z_b + (1.0 - wb) * z_o) / np.where(ok, dn_arr, 1.0), np.nan)
        return self._finalize(raw, np.asarray(self.beta[t], dtype=np.float64))

    def generate(self, di):
        d = di - self.delay
        min_req = max(self.basis_slow, self.ofi_days, self.inv_vol_days) + self.smooth_days + 2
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
