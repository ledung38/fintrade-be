"""
Alpha Futures 1d 20261227_70: [OFI_X_CARRY_INTERACT] Geometric-Mean OFI x Carry Consensus
Economic mechanism:
  Non-linear consensus filter on TOP50: only takes positions when spot OFI buying pressure
  and derivatives negative-funding carry agree in sign, weighted by geometric mean magnitude
  sqrt(|z_ofi * z_neg_fr|). Zeroes out conflicting signals to reduce whipsaw and correlation.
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
        self.step_days = max(1, int(xml_node.get("step_days", 6)))
        self.ofi_days = max(4, int(xml_node.get("ofi_days", 20)))
        self.fr_days = max(3, int(xml_node.get("fr_days", 14)))
        self.vol_days = max(10, int(xml_node.get("vol_days", 30)))

        self.dates = global_data["dates"]
        self.close = global_data["close"]
        self.ret = global_data["return"]
        self.ofi = global_data["ofi"]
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
        if d < max(self.ofi_days, self.fr_days, self.vol_days) + 2:
            return

        v = self.valid[d]
        idxs, ofi_l, fr_l, inv_dnvol = [], [], [], []
        for ii in range(len(self.alpha)):
            if not v[ii]:
                continue
            c = float(self.close[d, ii])
            if not np.isfinite(c) or c <= 0.0:
                continue
            ow = self.ofi[d - self.ofi_days + 1 : d + 1, ii]
            of = ow[np.isfinite(ow)]
            if len(of) < max(5, self.ofi_days // 2):
                continue
            fw = self.fr[d - self.fr_days + 1 : d + 1, ii]
            ff = fw[np.isfinite(fw)]
            if len(ff) < max(4, self.fr_days // 2):
                continue
            rw = self.ret[d - self.vol_days + 1 : d + 1, ii]
            rf = rw[np.isfinite(rw)]
            if len(rf) < 10:
                continue
            dn = np.where(rf < 0.0, rf * rf, 0.0)
            dn_vol = max(float(np.sqrt(np.mean(dn))), 0.005)

            idxs.append(ii)
            ofi_l.append(float(np.mean(of)))
            fr_l.append(-float(np.mean(ff)))
            inv_dnvol.append(1.0 / dn_vol)

        if len(idxs) < 8:
            return

        zo = _zscore(ofi_l)
        zf = _zscore(fr_l)
        prod = zo * zf
        agree = np.where(prod > 0.0, np.sign(zo) * np.sqrt(np.maximum(prod, 0.0)), 0.0)
        if int(np.sum(agree > 0.0)) < 2 or int(np.sum(agree < 0.0)) < 2:
            return

        scores = agree * np.asarray(inv_dnvol)
        for k, ii in enumerate(idxs):
            if np.isfinite(scores[k]) and scores[k] != 0.0:
                self.alpha[ii] = float(scores[k])
