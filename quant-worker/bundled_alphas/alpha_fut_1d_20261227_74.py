"""
Alpha Futures 1d 20261227_74: [AMIHUD_X_BASIS_CONSENSUS] Liquidity Efficiency x Perp Basis
Economic mechanism:
  Geometric-mean consensus on TOP50 (zero funding_rate, zero OFI): pairs liquidity-adjusted
  price efficiency (return / Amihud illiquidity) with negative perp_basis discount.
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


def _zscore(vals):
    arr = np.asarray(vals, dtype=np.float64)
    std = float(np.std(arr))
    if std <= 1e-12:
        return np.zeros_like(arr)
    return np.clip((arr - float(np.mean(arr))) / std, -3.0, 3.0)


class Alpha:
    def create(self, global_data, xml_node):
        self.delay = int(xml_node.get("delay", 1))
        self.step_days = max(1, int(xml_node.get("step_days", 7)))
        self.eff_days = max(5, int(xml_node.get("eff_days", 14)))
        self.basis_days = max(3, int(xml_node.get("basis_days", 12)))
        self.vol_days = max(10, int(xml_node.get("vol_days", 30)))

        self.dates = global_data["dates"]
        self.close = global_data["close"]
        self.ret = global_data["return"]
        self.qvol = global_data["quote_volume"]
        self.pb = global_data["perp_basis"]
        self.fr = global_data["funding_rate"]
        univ = xml_node.get("universe", "TOP50")
        self.valid = global_data[univ] if univ in global_data else global_data["TOP50"]

    def _snap_d(self, d_raw):
        if self.step_days <= 1:
            return d_raw
        return max(0, d_raw - (_date_to_epoch_day(self.dates[d_raw]) % self.step_days))

    def generate(self, di):
        d_raw = di - self.delay
        if d_raw < 2:
            return
        d = self._snap_d(d_raw)
        if d < max(self.eff_days, self.basis_days, self.vol_days) + 2:
            return

        v = self.valid[d]
        idxs, eff_l, pb_l, inv_dnvol = [], [], [], []
        for ii in range(len(self.alpha)):
            if not v[ii]:
                continue
            c = float(self.close[d, ii])
            if not np.isfinite(c) or c <= 0.0:
                continue
            if not np.any(np.isfinite(self.fr[max(0, d - 4) : d + 1, ii])):
                continue
            re = self.ret[d - self.eff_days + 1 : d + 1, ii]
            qe = self.qvol[d - self.eff_days + 1 : d + 1, ii]
            ok = np.isfinite(re) & np.isfinite(qe) & (qe > 1.0)
            if int(np.sum(ok)) < max(5, self.eff_days // 2):
                continue
            bw = self.pb[d - self.basis_days + 1 : d + 1, ii]
            bf = bw[np.isfinite(bw)]
            if len(bf) < max(4, self.basis_days // 2):
                continue
            rw = self.ret[d - self.vol_days + 1 : d + 1, ii]
            rf = rw[np.isfinite(rw)]
            if len(rf) < 10:
                continue
            dn = np.where(rf < 0.0, rf * rf, 0.0)
            dn_vol = max(float(np.sqrt(np.mean(dn))), 0.005)

            eff = float(np.sum(re[ok])) * float(np.log1p(np.mean(qe[ok]) / 1e6))
            idxs.append(ii)
            eff_l.append(eff)
            pb_l.append(-float(np.mean(bf)))
            inv_dnvol.append(1.0 / dn_vol)

        if len(idxs) < 8:
            return

        z1 = _zscore(eff_l)
        z2 = _zscore(pb_l)
        prod = z1 * z2
        agree = np.where(prod > 0.0, np.sign(z1) * np.sqrt(np.maximum(prod, 0.0)), 0.0)
        if int(np.sum(agree > 0.0)) < 2 or int(np.sum(agree < 0.0)) < 2:
            return

        scores = agree * np.asarray(inv_dnvol)
        for k, ii in enumerate(idxs):
            if np.isfinite(scores[k]) and scores[k] != 0.0:
                self.alpha[ii] = float(scores[k])
