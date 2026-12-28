"""
Alpha AI 1D 20261218_39: [DERIV] DualBTCTRX_BasisExp_Deriv_NOBTC10
Economic mechanism:
  Dual-anchor derivatives positioning regime: enters when EITHER BTC OR TRX exhibits
  5d perp_basis expansion above its 30d mean (+ basis_th) while above its 150d SMA
  (NaN-safe fallback to 30d tstat > 1.0 on early IS). Allocates across non-BTC TOP10
  coins filtered by healthy funding_rate carry and non-backwardated perp_basis,
  weighted by 14d OFI / squared 20d downside semivariance.
Spot Long-Only, 100% stateless, strictly no look-ahead (all indexing <= di - delay).
"""
import math
import numpy as np


class Alpha:
    def create(self, global_data, xml_node):
        self.delay = int(xml_node.get("delay", 1))
        self.basis_long = int(xml_node.get("basis_long", 30))
        self.basis_th = float(xml_node.get("basis_th", 0.00012))
        self.basis_short = int(xml_node.get("basis_short", 5))
        self.macro_days = int(xml_node.get("macro_days", 150))
        self.fr_days = int(xml_node.get("fr_days", 14))
        self.ofi_days = int(xml_node.get("ofi_days", 14))
        self.vol_days = int(xml_node.get("vol_days", 20))
        self.fr_min = float(xml_node.get("fr_min", 0.00004))
        self.fr_max = float(xml_node.get("fr_max", 0.0009))
        self.basis_floor = float(xml_node.get("basis_floor", -0.0006))
        self.vol_floor = float(xml_node.get("vol_floor", 0.015))

        self.close = global_data["close"]
        self.ret = global_data["return"]
        self.ofi = global_data["ofi"]
        self.fr = global_data["funding_rate"]
        self.perp_basis = global_data["perp_basis"]
        self.valid10 = global_data["TOP10"]

        tickers = global_data["tickers"] if "tickers" in global_data else []
        self.btc_idx = None
        self.trx_idx = None
        for i, tk in enumerate(tickers):
            u = str(tk).upper()
            if u == "BTCUSDT":
                self.btc_idx = i
            elif u == "TRXUSDT":
                self.trx_idx = i

    def _coin_basis_active(self, d, idx):
        if idx is None:
            return False
        c_now = float(self.close[d, idx])
        if not np.isfinite(c_now) or c_now <= 0.0:
            return False
        c_mac = self.close[d - self.macro_days + 1 : d + 1, idx]
        if not np.all(np.isfinite(c_mac)) or c_now <= float(np.mean(c_mac)):
            return False

        bl_win = self.perp_basis[d - self.basis_long + 1 : d + 1, idx]
        bs_win = bl_win[-self.basis_short :]
        bl_fin = bl_win[np.isfinite(bl_win)]
        bs_fin = bs_win[np.isfinite(bs_win)]
        if len(bl_fin) >= max(5, self.basis_long // 2) and len(bs_fin) >= max(2, self.basis_short // 2):
            return float(np.mean(bs_fin)) > float(np.mean(bl_fin)) + self.basis_th
        r_win = self.ret[d - 30 + 1 : d + 1, idx]
        if not np.all(np.isfinite(r_win)):
            return False
        sd = max(float(np.std(r_win)), 1e-6)
        return (float(np.mean(r_win)) / sd) * math.sqrt(30.0) > 1.0

    def generate(self, di):
        d = di - self.delay
        min_req = max(self.macro_days, self.basis_long, self.fr_days, self.ofi_days, self.vol_days) + 2
        if d < min_req:
            return

        if not (self._coin_basis_active(d, self.btc_idx) or self._coin_basis_active(d, self.trx_idx)):
            return

        valid_row = self.valid10[d]
        n_insts = len(self.alpha)
        for ii in range(n_insts):
            if ii == self.btc_idx or not valid_row[ii]:
                continue
            r_win = self.ret[d - self.vol_days + 1 : d + 1, ii]
            r_fin = r_win[np.isfinite(r_win)]
            if len(r_fin) < max(5, self.vol_days // 2):
                continue
            vol = float(np.std(r_fin))
            if not np.isfinite(vol) or vol <= self.vol_floor:
                continue

            fr_win = self.fr[d - self.fr_days + 1 : d + 1, ii]
            fr_fin = fr_win[np.isfinite(fr_win)]
            if len(fr_fin) >= max(3, self.fr_days // 2):
                fr_mu = float(np.mean(fr_fin))
                if not (self.fr_min < fr_mu < self.fr_max):
                    continue

            b_win = self.perp_basis[d - self.basis_short + 1 : d + 1, ii]
            b_fin = b_win[np.isfinite(b_win)]
            if len(b_fin) >= max(2, self.basis_short // 2):
                if float(np.mean(b_fin)) <= self.basis_floor:
                    continue

            o_win = self.ofi[d - self.ofi_days + 1 : d + 1, ii]
            o_fin = o_win[np.isfinite(o_win)]
            o_mean = float(np.mean(o_fin)) if len(o_fin) >= 3 else 0.0

            dn = np.where(r_fin < 0.0, r_fin * r_fin, 0.0)
            dn_vol = max(float(np.sqrt(np.mean(dn))), 0.005)
            w = max(o_mean + 0.05, 0.01) / (dn_vol * dn_vol)
            if np.isfinite(w) and w > 0.0:
                self.alpha[ii] = w
