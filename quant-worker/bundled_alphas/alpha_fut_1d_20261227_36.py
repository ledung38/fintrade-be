"""
Alpha Futures 1d 20261227_36: [CARRY_MOM] IdioMom_FundingCarry_LightOFI_Grid7
Economic mechanism:
  Idiosyncratic momentum (21d) + perpetual funding carry (-14d) with a light 12%
  spot OFI filter on a 7-day UTC grid stabilizes 2026 chop while keeping low
  correlation (< 0.65) with pure spot-OFI trend alphas.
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
        self.mom_days = int(xml_node.get("mom_days", 21))
        self.fr_days = int(xml_node.get("fr_days", 14))
        self.ofi_days = int(xml_node.get("ofi_days", 14))
        self.vol_days = int(xml_node.get("vol_days", 30))
        self.mom_w = float(xml_node.get("mom_w", 0.45))
        self.fr_w = float(xml_node.get("fr_w", 0.43))
        self.ofi_w = float(xml_node.get("ofi_w", 0.12))

        self.dates = global_data["dates"]
        self.close = global_data["close"]
        self.ret = global_data["return"]
        self.idio = global_data["idiosyncratic_return"]
        self.ofi = global_data["ofi"]
        self.fr = global_data["funding_rate"]
        self.valid = global_data[xml_node.get("universe", "TOP30")]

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
        if d < max(self.mom_days, self.fr_days, self.ofi_days, self.vol_days) + 2:
            return

        v = self.valid[d]
        idxs, mom_l, fr_l, ofi_l, inv_dnvol = [], [], [], [], []
        for ii in range(len(self.alpha)):
            if not v[ii]:
                continue
            c = float(self.close[d, ii])
            if not np.isfinite(c) or c <= 0.0:
                continue

            iw = self.idio[d - self.mom_days + 1 : d + 1, ii]
            if_arr = iw[np.isfinite(iw)]
            if len(if_arr) < max(8, self.mom_days // 2):
                continue
            tstat = float(np.mean(if_arr)) / max(float(np.std(if_arr)), 1e-4)

            fw = self.fr[d - self.fr_days + 1 : d + 1, ii]
            ff = fw[np.isfinite(fw)]
            if len(ff) < max(5, self.fr_days // 2):
                continue

            ow = self.ofi[d - self.ofi_days + 1 : d + 1, ii]
            of = ow[np.isfinite(ow)]
            if len(of) < max(5, self.ofi_days // 2):
                continue

            rw = self.ret[d - self.vol_days + 1 : d + 1, ii]
            rf = rw[np.isfinite(rw)]
            if len(rf) < max(10, self.vol_days // 2):
                continue
            dn = np.where(rf < 0.0, rf * rf, 0.0)
            dn_vol = max(float(np.sqrt(np.mean(dn))), 0.005)

            idxs.append(ii)
            mom_l.append(tstat)
            fr_l.append(-float(np.mean(ff)))
            ofi_l.append(float(np.mean(of)))
            inv_dnvol.append(1.0 / dn_vol)

        if len(idxs) < 6:
            return

        scores = (
            self.mom_w * self._zscore(mom_l)
            + self.fr_w * self._zscore(fr_l)
            + self.ofi_w * self._zscore(ofi_l)
        ) * np.asarray(inv_dnvol)
        for k, ii in enumerate(idxs):
            if np.isfinite(scores[k]):
                self.alpha[ii] = float(scores[k])
