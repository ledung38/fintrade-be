"""
Alpha Futures 1d 20261227_39: [FUNDING_CARRY_T50] Pure_DerivativesCarry_TOP50
Economic mechanism:
  Pure funding_rate + perp_basis carry across TOP50 perpetuals (ZERO OFI, ZERO
  momentum) harvests the widest cross-sectional funding spreads in mid-cap perps
  with low turnover on a 7-day UTC calendar grid.
Futures Long/Short, 100% stateless, strictly causal (index <= di - delay).
"""
from datetime import date, datetime, timezone
import numpy as np


def _date_to_epoch_day(val):
    iv = int(val)
    if iv >= 1_000_000_000_000:
        return int(datetime.fromtimestamp(iv / 1000.0, tz=timezone.utc).timestamp() // 86400)
    y, rem = divmod(iv, 10000)
    m, day = divmod(rem, 100)
    return date(y, m, day).toordinal()


class Alpha:
    def create(self, global_data, xml_node):
        self.delay = int(xml_node.get("delay", 1))
        self.step_days = max(1, int(xml_node.get("step_days", 7)))
        self.fr_days = int(xml_node.get("fr_days", 14))
        self.basis_days = int(xml_node.get("basis_days", 14))
        self.vol_days = int(xml_node.get("vol_days", 30))
        self.fr_w = float(xml_node.get("fr_w", 0.65))

        self.dates = global_data["dates"]
        self.close = global_data["close"]
        self.ret = global_data["return"]
        self.fr = global_data["funding_rate"]
        self.basis = global_data["perp_basis"]
        self.valid = global_data["TOP50"] if "TOP50" in global_data else global_data[xml_node.get("universe", "TOP30")]

    def _snap_d(self, d_raw):
        if self.step_days <= 1:
            return d_raw
        return max(0, d_raw - (_date_to_epoch_day(self.dates[d_raw]) % self.step_days))

    def _zscore(self, vals):
        arr = np.asarray(vals, dtype=np.float64)
        std = float(np.std(arr))
        if std <= 1e-12:
            return np.zeros_like(arr)
        return np.clip((arr - float(np.mean(arr))) / std, -3.0, 3.0)

    def generate(self, di):
        d_raw = di - self.delay
        if d_raw < 2:
            return
        d = self._snap_d(d_raw)
        if d < max(self.fr_days, self.basis_days, self.vol_days) + 2:
            return

        v = self.valid[d]
        idxs, fr_l, ba_l, inv_dnvol = [], [], [], []
        for ii in range(len(self.alpha)):
            if not v[ii]:
                continue
            c = float(self.close[d, ii])
            if not np.isfinite(c) or c <= 0.0:
                continue

            fw = self.fr[d - self.fr_days + 1 : d + 1, ii]
            ff = fw[np.isfinite(fw)]
            if len(ff) < max(5, self.fr_days // 2):
                continue

            bw = self.basis[d - self.basis_days + 1 : d + 1, ii]
            bf = bw[np.isfinite(bw)]
            if len(bf) < max(5, self.basis_days // 2):
                continue

            rw = self.ret[d - self.vol_days + 1 : d + 1, ii]
            rf = rw[np.isfinite(rw)]
            if len(rf) < max(10, self.vol_days // 2):
                continue
            dn = np.where(rf < 0.0, rf * rf, 0.0)
            dn_vol = max(float(np.sqrt(np.mean(dn))), 0.005)

            idxs.append(ii)
            fr_l.append(-float(np.mean(ff)))
            ba_l.append(-float(np.mean(bf)))
            inv_dnvol.append(1.0 / dn_vol)

        if len(idxs) < 8:
            return

        scores = (self.fr_w * self._zscore(fr_l) + (1.0 - self.fr_w) * self._zscore(ba_l)) * np.asarray(inv_dnvol)
        for k, ii in enumerate(idxs):
            if np.isfinite(scores[k]):
                self.alpha[ii] = float(scores[k])
