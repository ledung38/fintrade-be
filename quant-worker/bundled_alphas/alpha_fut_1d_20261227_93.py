"""
Alpha Futures 1d 20261227_93: [VOL_ACTIVITY_SWITCH] Market Volume Activity Regime Switch
Economic mechanism:
  Uses aggregate TOP50 quote-volume activity (7d vs 35d total market volume) to switch:
  - Active/expanding volume: trades idiosyncratic momentum + spot OFI.
  - Quiet/contracting volume: harvests negative funding + negative perp_basis carry.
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
        self.v_fast = max(3, int(xml_node.get("v_fast", 7)))
        self.v_slow = max(15, int(xml_node.get("v_slow", 35)))
        self.sig_days = max(5, int(xml_node.get("sig_days", 14)))
        self.fr_days = max(3, int(xml_node.get("fr_days", 12)))

        self.dates = global_data["dates"]
        self.close = global_data["close"]
        self.ret = global_data["return"]
        self.qvol = global_data["quote_volume"]
        self.idio = global_data["idiosyncratic_return"]
        self.ofi = global_data["ofi"]
        self.fr = global_data["funding_rate"]
        self.pb = global_data["perp_basis"]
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
        if d < max(self.v_slow, self.sig_days, self.fr_days, 30) + 2:
            return

        v = self.valid[d]
        u_cols = np.where(np.asarray(v, dtype=bool))[0]
        if len(u_cols) < 8:
            return
        qv_slow = self.qvol[d - self.v_slow + 1 : d + 1][:, u_cols]
        qv_fast = qv_slow[-self.v_fast :]
        with np.errstate(all="ignore"):
            mf = float(np.nanmean(qv_fast))
            ms = float(np.nanmean(qv_slow))
        if not np.isfinite(mf) or not np.isfinite(ms) or ms <= 0.0:
            return
        high_activity = mf > ms

        idxs, s1_l, s2_l, inv_dnvol = [], [], [], []
        for ii in u_cols:
            c = float(self.close[d, ii])
            if not np.isfinite(c) or c <= 0.0:
                continue
            if not np.any(np.isfinite(self.fr[max(0, d - 4) : d + 1, ii])):
                continue
            rw = self.ret[d - 29 : d + 1, ii]
            rf = rw[np.isfinite(rw)]
            if len(rf) < 10:
                continue
            dn = np.where(rf < 0.0, rf * rf, 0.0)
            dn_vol = max(float(np.sqrt(np.mean(dn))), 0.005)

            if high_activity:
                iw = self.idio[d - self.sig_days + 1 : d + 1, ii]
                ifi = iw[np.isfinite(iw)]
                ow = self.ofi[d - self.sig_days + 1 : d + 1, ii]
                of = ow[np.isfinite(ow)]
                if len(ifi) < max(5, self.sig_days // 2) or len(of) < max(5, self.sig_days // 2):
                    continue
                v1 = float(np.sum(ifi))
                v2 = float(np.mean(of))
            else:
                fw = self.fr[d - self.fr_days + 1 : d + 1, ii]
                ff = fw[np.isfinite(fw)]
                bw = self.pb[d - self.fr_days + 1 : d + 1, ii]
                bf = bw[np.isfinite(bw)]
                if len(ff) < max(4, self.fr_days // 2) or len(bf) < max(4, self.fr_days // 2):
                    continue
                v1 = -float(np.mean(ff))
                v2 = -float(np.mean(bf))

            idxs.append(int(ii))
            s1_l.append(v1)
            s2_l.append(v2)
            inv_dnvol.append(1.0 / dn_vol)

        if len(idxs) < 8:
            return

        scores = (0.55 * _zscore(s1_l) + 0.45 * _zscore(s2_l)) * np.asarray(inv_dnvol)
        for k, ii in enumerate(idxs):
            if np.isfinite(scores[k]):
                self.alpha[ii] = float(scores[k])
