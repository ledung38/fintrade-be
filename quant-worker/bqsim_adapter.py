from dataclasses import dataclass, field
from decimal import Decimal, ROUND_DOWN
import importlib.util
import json
import logging
import math
import os
import sys
from typing import Any, Dict, List, Optional, Sequence

import numpy as np

from candle_buffer import CandleBuffer

logger = logging.getLogger(__name__)
EPS = 1e-12


@dataclass(frozen=True)
class StrategyComponentSpec:
    id: str
    processor: str
    weight: Optional[float] = None
    params: Dict[str, Any] = field(default_factory=dict)
    transforms: List[Dict[str, Any]] = field(default_factory=list)


@dataclass(frozen=True)
class PortfolioStrategySpec:
    strategy_code: str
    enabled: bool
    mode: str  # "SPOT_LONG_ONLY" | "FUTURES_LONG_SHORT"
    universe: str
    interval: str
    components: List[StrategyComponentSpec]
    max_weight: float = 1.0
    barrier_timeout_sec: float = 3.0
    min_bars_required: int = 30
    requires_derivatives: bool = False


def parse_derivatives_feed_mode(value: str) -> str:
    norm = (value or "auto").strip().lower()
    if norm in ("true", "1", "yes", "on"):
        return "true"
    if norm in ("false", "0", "no", "off"):
        return "false"
    return "auto"


def should_sync_derivatives(feed_mode: str, spec: PortfolioStrategySpec) -> bool:
    """
    Quyết định có đồng bộ Binance Futures derivatives (perp_basis, funding_rate) cho strategy này hay không:
      - "true" : luôn bật cho mọi strategy
      - "false": luôn tắt
      - "auto" : tự động bật khi strategy đặt `requiresDerivatives: true`
    """
    mode = parse_derivatives_feed_mode(feed_mode)
    if mode == "true":
        return True
    if mode == "false":
        return False
    return bool(spec.requires_derivatives)


def load_portfolio_strategies(config_path: str) -> List[PortfolioStrategySpec]:
    if not config_path or not os.path.exists(config_path):
        return []

    with open(config_path, "r", encoding="utf-8") as fh:
        raw = json.load(fh)

    specs: List[PortfolioStrategySpec] = []
    for item in raw.get("strategies", []):
        if not item.get("enabled", True):
            continue
        components = [
            StrategyComponentSpec(
                id=str(c["id"]),
                processor=str(c["processor"]),
                weight=float(c["weight"]) if c.get("weight") is not None else None,
                params=dict(c.get("params") or {}),
                transforms=list(c.get("transforms") or []),
            )
            for c in item.get("components", [])
        ]
        if not components:
            continue

        specs.append(
            PortfolioStrategySpec(
                strategy_code=str(item["strategyCode"]),
                enabled=bool(item.get("enabled", True)),
                mode=str(item.get("mode", "SPOT_LONG_ONLY")),
                universe=str(item.get("universe", "TOP30")).upper(),
                interval=str(item.get("interval", "1h")),
                components=components,
                max_weight=float(item.get("maxWeight", 1.0)),
                barrier_timeout_sec=float(item.get("barrierTimeoutSec", 3.0)),
                min_bars_required=int(item.get("minBarsRequired", 30)),
                requires_derivatives=bool(item.get("requiresDerivatives", False)),
            )
        )

    return specs


class _BuiltinMomentumAlpha:
    """
    Alpha mẫu tích hợp sẵn (không cần C-extension TA-Lib) để chạy kiểm chứng E2E:
    Tính momentum lợi nhuận trong `lookback` bar gần nhất trên các mã hợp lệ.
    """

    def create(self, global_data: dict, xml_node: dict) -> None:
        self.lookback = int(xml_node.get("lookback", 12))
        self.close = global_data["close"]
        univ_key = xml_node.get("universe", "ALL")
        self.valid = global_data[univ_key]

    def generate(self, di: int) -> None:
        if di < self.lookback:
            self.alpha[:] = 0.0
            return
        for ii in range(len(self.alpha)):
            if not self.valid[di][ii]:
                self.alpha[ii] = 0.0
                continue
            cur = float(self.close[di][ii])
            prev = float(self.close[di - self.lookback][ii])
            if math.isfinite(cur) and math.isfinite(prev) and prev > EPS:
                self.alpha[ii] = (cur - prev) / prev
            else:
                self.alpha[ii] = 0.0


class BQSimModuleLoader:
    """
    Nạp động các module Alpha & Transform trực tiếp từ repo BQSim (không copy-paste logic).
    """

    def __init__(self, bqsim_path: str = "") -> None:
        self.bqsim_path = os.path.abspath(bqsim_path) if bqsim_path else ""
        self._cache: Dict[str, Any] = {}
        if self.bqsim_path and self.bqsim_path not in sys.path:
            sys.path.insert(0, self.bqsim_path)

    def _resolve_path(self, processor: str) -> str:
        if os.path.isabs(processor):
            return processor
        qw_dir = os.path.dirname(os.path.abspath(__file__))
        local_rel = os.path.abspath(os.path.join(qw_dir, processor))
        if os.path.exists(local_rel):
            return local_rel
        bundled_rel = os.path.abspath(os.path.join(qw_dir, "bundled_alphas", os.path.basename(processor)))
        if os.path.exists(bundled_rel):
            return bundled_rel
        if self.bqsim_path:
            return os.path.abspath(os.path.join(self.bqsim_path, processor))
        return os.path.abspath(processor)

    def load_class(self, processor: str, class_name: str):
        if processor == "builtin:momentum" and class_name == "Alpha":
            return _BuiltinMomentumAlpha

        full_path = self._resolve_path(processor)
        cache_key = f"{full_path}::{class_name}"
        if cache_key in self._cache:
            return self._cache[cache_key]

        if not os.path.exists(full_path):
            raise FileNotFoundError(
                f"BQSim processor not found: {full_path} (BQSIM_PATH={self.bqsim_path})"
            )

        mod_name = f"bqsim_dyn_{abs(hash(full_path))}"
        spec = importlib.util.spec_from_file_location(mod_name, full_path)
        if spec is None or spec.loader is None:
            raise ImportError(f"Cannot load module spec from {full_path}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)

        cls = getattr(module, class_name)
        self._cache[cache_key] = cls
        return cls


BARS_PER_DAY_MAP = {
    "1m": 1440,
    "5m": 288,
    "15m": 96,
    "1h": 24,
    "4h": 6,
    "1d": 1,
}


def compute_order_flow_imbalance(
    quote_volume: np.ndarray,
    taker_buy_quote_volume: np.ndarray,
    volume: np.ndarray,
    taker_buy_volume: np.ndarray,
) -> np.ndarray:
    """Order Flow Imbalance trong [-1, +1], khớp 1:1 với BQSim."""
    ofi = np.full(volume.shape, np.nan, dtype=np.float64)
    ok_q = np.isfinite(quote_volume) & np.isfinite(taker_buy_quote_volume) & (quote_volume > EPS)
    with np.errstate(divide="ignore", invalid="ignore"):
        ofi = np.where(ok_q, (2.0 * taker_buy_quote_volume - quote_volume) / np.where(ok_q, quote_volume, 1.0), ofi)

    need_fb = (~np.isfinite(ofi)) & np.isfinite(volume) & np.isfinite(taker_buy_volume) & (volume > EPS)
    with np.errstate(divide="ignore", invalid="ignore"):
        ofi = np.where(need_fb, (2.0 * taker_buy_volume - volume) / np.where(need_fb, volume, 1.0), ofi)

    return np.where(np.isfinite(ofi), np.clip(ofi, -1.0, 1.0), np.nan)


def compute_causal_residual_features(
    returns: np.ndarray,
    btc_idx: Optional[int],
    window: int,
    min_obs: int = 10,
    beta_min: float = -2.0,
    beta_max: float = 4.0,
    univ_mask: Optional[np.ndarray] = None,
):
    """
    Tính (btc_beta, idiosyncratic_return, market_excess_return) nhân quả (strictly causal),
    khớp 1:1 với BQSim/data_loader/dl_residual_return.py.
    """
    num_bars, num_tickers = returns.shape
    btc_beta = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
    idio_ret = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
    mkt_excess = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)

    eff_window = max(int(window), 2)
    eff_min_obs = max(min(int(min_obs), eff_window), 2)

    for di in range(num_bars):
        row = returns[di]
        valid_row = (np.asarray(univ_mask[di], dtype=bool) & np.isfinite(row)) if univ_mask is not None else np.isfinite(row)
        if np.any(valid_row):
            med = float(np.median(row[valid_row]))
            mkt_excess[di] = np.where(np.isfinite(row), row - med, np.nan)

        if btc_idx is None or di < eff_min_obs:
            continue

        w_start = max(0, di - eff_window)
        win_ret = returns[w_start:di]
        btc_win = win_ret[:, btc_idx]
        btc_fin = np.isfinite(btc_win)
        if int(np.sum(btc_fin)) < eff_min_obs:
            continue

        pair_ok = np.isfinite(win_ret) & btc_fin[:, None]
        counts = np.sum(pair_ok, axis=0)
        denom_cnt = np.where(counts > 0, counts, 1)

        mean_x = np.sum(np.where(pair_ok, btc_win[:, None], 0.0), axis=0) / denom_cnt
        mean_y = np.sum(np.where(pair_ok, win_ret, 0.0), axis=0) / denom_cnt

        dx = np.where(pair_ok, btc_win[:, None] - mean_x[None, :], 0.0)
        dy = np.where(pair_ok, win_ret - mean_y[None, :], 0.0)
        var_x = np.sum(dx * dx, axis=0)
        cov_xy = np.sum(dx * dy, axis=0)

        valid_beta = (counts >= eff_min_obs) & (var_x > EPS)
        with np.errstate(divide="ignore", invalid="ignore"):
            raw_beta = np.where(valid_beta, cov_xy / np.where(valid_beta, var_x, 1.0), np.nan)
        clipped_beta = np.where(np.isfinite(raw_beta), np.clip(raw_beta, beta_min, beta_max), np.nan)
        clipped_beta[btc_idx] = 1.0
        btc_beta[di] = clipped_beta

        r_btc = row[btc_idx]
        if np.isfinite(r_btc):
            resid = np.where(np.isfinite(row) & np.isfinite(clipped_beta), row - clipped_beta * r_btc, np.nan)
            resid[btc_idx] = 0.0
            idio_ret[di] = resid

    return btc_beta, idio_ret, mkt_excess


def build_panel_global_data(
    buffer: CandleBuffer,
    tickers: Sequence[str],
    interval: str,
    universe_name: str,
    residual_days: int = 20,
    derivatives_cache: Any = None,
) -> Optional[dict]:
    """
    Chuyển dữ liệu từ CandleBuffer sang ma trận 2D `global_data` đúng chuẩn 1:1 của BQSim:
    - shape (T, K): T = số cây nến đã căn chỉnh theo openTime, K = số đồng coin trong Universe.
    - Cung cấp đầy đủ: dates, tickers, ticker_map, open, high, low, close, volume, quote_volume,
      taker_buy_volume, taker_buy_quote_volume, ofi, return, btc_beta, idiosyncratic_return,
      market_excess_return, ALL, <universe_name>, bars_per_day, periods_per_year, end_sim_di.
    """
    upper_tickers = [t.upper() for t in tickers]
    if not upper_tickers:
        return None

    series_map: Dict[str, Dict[int, dict]] = {}
    all_open_times = set()

    for sym in upper_tickers:
        arr = buffer.to_numpy(sym, interval)
        if arr is None or len(arr) == 0:
            series_map[sym] = {}
            continue
        sym_rows: Dict[int, dict] = {}
        for idx in range(len(arr)):
            ot = int(arr.open_times[idx])
            all_open_times.add(ot)
            c_val = float(arr.closes[idx])
            v_val = float(arr.volumes[idx])
            qv_val = float(arr.quote_volumes[idx]) if arr.quote_volumes is not None else float("nan")
            if not math.isfinite(qv_val) or qv_val <= 0.0:
                qv_val = c_val * v_val if math.isfinite(c_val) and math.isfinite(v_val) else float("nan")
            tbv_val = float(arr.taker_buy_volumes[idx]) if arr.taker_buy_volumes is not None else float("nan")
            tbq_val = float(arr.taker_buy_quote_volumes[idx]) if arr.taker_buy_quote_volumes is not None else float("nan")
            # Bảo vệ trước dữ liệu DB cũ (pre-migration) có default 0.0 cho cả 2 cột taker_buy dù volume > 0 -> tránh OFI giả = -1.0
            if (
                math.isfinite(v_val)
                and v_val > EPS
                and math.isfinite(tbv_val)
                and tbv_val == 0.0
                and math.isfinite(tbq_val)
                and tbq_val == 0.0
            ):
                tbv_val = float("nan")
                tbq_val = float("nan")
            sym_rows[ot] = {
                "o": float(arr.opens[idx]),
                "h": float(arr.highs[idx]),
                "l": float(arr.lows[idx]),
                "c": c_val,
                "v": v_val,
                "qv": qv_val,
                "tbv": tbv_val,
                "tbq": tbq_val,
            }
        series_map[sym] = sym_rows

    if not all_open_times:
        return None

    sorted_times = sorted(all_open_times)
    num_bars = len(sorted_times)
    num_tickers = len(upper_tickers)

    opens = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
    highs = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
    lows = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
    closes = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
    volumes = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
    quote_volumes = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
    taker_buy_volumes = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
    taker_buy_quote_volumes = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
    valid = np.zeros((num_bars, num_tickers), dtype=bool)

    for j, sym in enumerate(upper_tickers):
        rows = series_map[sym]
        if not rows:
            continue
        for i, ot in enumerate(sorted_times):
            rec = rows.get(ot)
            if rec is not None:
                opens[i, j] = rec["o"]
                highs[i, j] = rec["h"]
                lows[i, j] = rec["l"]
                closes[i, j] = rec["c"]
                volumes[i, j] = rec["v"]
                quote_volumes[i, j] = rec["qv"]
                taker_buy_volumes[i, j] = rec["tbv"]
                taker_buy_quote_volumes[i, j] = rec["tbq"]
                valid[i, j] = math.isfinite(rec["c"]) and rec["c"] > 0.0

    returns = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
    if num_bars > 1:
        prev_c = closes[:-1, :]
        cur_c = closes[1:, :]
        ok = np.isfinite(prev_c) & np.isfinite(cur_c) & (prev_c > EPS)
        returns[1:, :] = np.where(ok, (cur_c - prev_c) / np.where(ok, prev_c, 1.0), np.nan)

    ofi = compute_order_flow_imbalance(
        quote_volumes, taker_buy_quote_volumes, volumes, taker_buy_volumes
    )

    bars_per_day = BARS_PER_DAY_MAP.get(interval, 1)
    ticker_map = {t: idx for idx, t in enumerate(upper_tickers)}
    btc_idx = ticker_map.get("BTCUSDT")
    res_window = residual_days * bars_per_day
    res_min_obs = max(10, min(res_window // 3, 20))
    btc_beta, idio_ret, mkt_excess = compute_causal_residual_features(
        returns=returns,
        btc_idx=btc_idx,
        window=res_window,
        min_obs=res_min_obs,
        univ_mask=valid,
    )

    if derivatives_cache is not None:
        deriv_arrays = derivatives_cache.align_to_panel(sorted_times, upper_tickers, interval)
    else:
        nan_shape = (num_bars, num_tickers)
        deriv_arrays = {
            "funding_rate": np.full(nan_shape, np.nan, dtype=np.float64),
            "open_interest": np.full(nan_shape, np.nan, dtype=np.float64),
            "perp_basis": np.full(nan_shape, np.nan, dtype=np.float64),
            "perp_basis_high": np.full(nan_shape, np.nan, dtype=np.float64),
            "perp_basis_low": np.full(nan_shape, np.nan, dtype=np.float64),
        }

    univ_upper = universe_name.strip().upper()
    global_data = {
        "dates": np.array(sorted_times, dtype=np.int64),
        "tickers": upper_tickers,
        "ticker_map": ticker_map,
        "open": opens,
        "high": highs,
        "low": lows,
        "close": closes,
        "volume": volumes,
        "quote_volume": quote_volumes,
        "taker_buy_volume": taker_buy_volumes,
        "taker_buy_quote_volume": taker_buy_quote_volumes,
        "ofi": ofi,
        "return": returns,
        "btc_beta": btc_beta,
        "idiosyncratic_return": idio_ret,
        "market_excess_return": mkt_excess,
        "funding_rate": deriv_arrays["funding_rate"],
        "open_interest": deriv_arrays["open_interest"],
        "perp_basis": deriv_arrays["perp_basis"],
        "perp_basis_high": deriv_arrays["perp_basis_high"],
        "perp_basis_low": deriv_arrays["perp_basis_low"],
        "ALL": valid,
        univ_upper: valid,
        "bars_per_day": bars_per_day,
        "periods_per_year": 365 * bars_per_day,
        "start_sim_di": num_bars - 1,
        "end_sim_di": num_bars - 1,
    }
    # Bơm thêm sub-tier masks (TOP10..TOP100) từ thứ tự thanh khoản giảm dần của `tickers`
    # để các alpha BQSim đọc đồng thời 2 tier (vd TOP30 + TOP10) chạy được không lỗi KeyError.
    for tier_name, tier_limit in (
        ("TOP10", 10),
        ("TOP20", 20),
        ("TOP30", 30),
        ("TOP50", 50),
        ("TOP100", 100),
    ):
        if tier_name not in global_data:
            tier_mask = np.zeros((num_bars, num_tickers), dtype=bool)
            k = min(tier_limit, num_tickers)
            tier_mask[:, :k] = valid[:, :k]
            global_data[tier_name] = tier_mask
    return global_data


def apply_long_only_and_cap(raw_vec: np.ndarray, max_weight: float = 1.0) -> np.ndarray:
    """
    Ép Spot Long-Only (kẹp < 0 và NaN về 0), chuẩn hóa tổng trọng số = 1.0,
    và áp dụng giới hạn `max_weight` (khớp 1:1 với BQSim/transformers/alpha_long_only.py).
    """
    out = np.zeros_like(raw_vec, dtype=np.float64)
    pos_indices: List[int] = []
    total = 0.0
    for idx, val in enumerate(raw_vec):
        v = float(val)
        if math.isfinite(v) and v > 0.0:
            out[idx] = v
            total += v
            pos_indices.append(idx)

    if total <= EPS or not pos_indices:
        return np.zeros_like(raw_vec, dtype=np.float64)

    weights = {idx: out[idx] / total for idx in pos_indices}
    cap = float(max_weight)
    if cap <= 0.0 or cap >= 1.0 - 1e-12:
        for idx, w in weights.items():
            out[idx] = w
        return out

    n_pos = len(pos_indices)
    if n_pos * cap >= 1.0 - 1e-9:
        fixed: Dict[int, float] = {}
        free = dict(weights)
        for _ in range(n_pos + 1):
            over = [idx for idx, w in free.items() if w > cap + 1e-12]
            if not over:
                break
            for idx in over:
                fixed[idx] = cap
                del free[idx]
            rem = max(1.0 - sum(fixed.values()), 0.0)
            free_sum = sum(free.values())
            if free_sum <= EPS or rem <= EPS:
                for idx in list(free.keys()):
                    free[idx] = 0.0
                break
            scale = rem / free_sum
            for idx in free:
                free[idx] *= scale
        for idx, w in fixed.items():
            out[idx] = w
        for idx, w in free.items():
            out[idx] = w
    else:
        # Không đủ số mã để giữ full 100% mà vẫn <= max_weight: giữ mỗi mã đúng cap (phần dư giữ USDT)
        for idx in pos_indices:
            out[idx] = cap

    return out


def apply_long_short_and_cap(
    raw_vec: np.ndarray,
    max_weight: float = 1.0,
    neutralize: bool = True,
) -> np.ndarray:
    """
    Ép Futures Long/Short Dollar-Neutral (sum(long) == sum(|short|) <= 0.5),
    giới hạn |w_i| <= max_weight trên mỗi đồng coin và chuẩn hóa L1 (sum(|w|) <= 1.0).
    """
    out = np.zeros_like(raw_vec, dtype=np.float64)
    idx = np.where(np.isfinite(raw_vec) & (np.abs(raw_vec) > EPS))[0]
    if len(idx) == 0:
        return out

    vals = raw_vec[idx].astype(np.float64)
    if neutralize and len(idx) >= 2:
        vals = vals - float(np.mean(vals))

    pos_mask = vals > EPS
    neg_mask = vals < -EPS
    if not np.any(pos_mask) or not np.any(neg_mask):
        if neutralize:
            return out
        l1 = float(np.sum(np.abs(vals)))
        if l1 <= EPS:
            return out
        w_all = vals / l1
        cap = float(max_weight)
        if 0.0 < cap < 1.0 - 1e-12:
            w_all = np.clip(w_all, -cap, cap)
        out[idx] = w_all
        return out

    def _cap_side(side_vals: np.ndarray, target_sum: float, cap_val: float) -> np.ndarray:
        n = len(side_vals)
        s = float(np.sum(side_vals))
        if n == 0 or s <= EPS:
            return np.zeros(n, dtype=np.float64)
        w = side_vals * (target_sum / s)
        if cap_val <= 0.0 or cap_val >= 1.0 - 1e-12:
            return w
        if n * cap_val <= target_sum + 1e-9:
            return np.full(n, cap_val, dtype=np.float64)
        fixed = np.zeros(n, dtype=bool)
        for _ in range(n + 1):
            over = (~fixed) & (w > cap_val + 1e-12)
            if not np.any(over):
                break
            w[over] = cap_val
            fixed[over] = True
            rem = max(target_sum - float(np.sum(w[fixed])), 0.0)
            free_sum = float(np.sum(w[~fixed]))
            if free_sum <= EPS or rem <= EPS:
                w[~fixed] = 0.0
                break
            w[~fixed] *= rem / free_sum
        return w

    cap = float(max_weight)
    w_pos = _cap_side(vals[pos_mask], 0.5, cap)
    w_neg = _cap_side(-vals[neg_mask], 0.5, cap)

    if neutralize:
        s_pos = float(np.sum(w_pos))
        s_neg = float(np.sum(w_neg))
        common = min(s_pos, s_neg)
        if common <= EPS:
            return out
        if s_pos > common + 1e-12:
            w_pos *= common / s_pos
        if s_neg > common + 1e-12:
            w_neg *= common / s_neg

    tot_l1 = float(np.sum(w_pos) + np.sum(w_neg))
    if tot_l1 > 1.0 + 1e-12:
        w_pos /= tot_l1
        w_neg /= tot_l1

    out[idx[pos_mask]] = w_pos
    out[idx[neg_mask]] = -w_neg
    return out


class PortfolioComboEngine:
    """
    Động cơ chạy Single Alpha & Bot Combo (Internal Netting) trên dữ liệu live:
    1. Chạy từng Alpha thành phần (import trực tiếp từ BQSim hoặc built-in).
    2. Chuẩn hóa L1 từng thành phần và cộng dồn theo trọng số Combo (Internal Netting -> tránh tự mua/bán chéo).
    3. Áp dụng Spot Long-Only + max_weight (hoặc chuẩn hóa L1 cho Futures Long/Short).
    4. Format trọng số 8 chữ số thập phân (ROUND_DOWN) bảo đảm sum(weight) <= 1.00000000.
    """

    def __init__(self, loader: BQSimModuleLoader) -> None:
        self.loader = loader

    def evaluate_strategy(
        self,
        spec: PortfolioStrategySpec,
        global_data: dict,
    ) -> List[dict]:
        tickers: List[str] = global_data["tickers"]
        num_bars = len(global_data["dates"])
        num_tickers = len(tickers)

        if num_bars < spec.min_bars_required or num_tickers == 0:
            return []

        di = num_bars - 1
        comp_weights = self._resolve_component_weights(spec.components)
        combined = np.zeros((num_tickers,), dtype=np.float64)
        has_any = False

        for comp, w in zip(spec.components, comp_weights):
            if abs(w) <= EPS:
                continue

            vec = self._run_component(comp, spec.universe, global_data, di)
            if vec is None:
                continue

            arr = np.nan_to_num(np.asarray(vec, dtype=np.float64), nan=0.0, posinf=0.0, neginf=0.0)
            l1 = float(np.sum(np.abs(arr)))
            if l1 <= EPS:
                continue

            # Internal Netting: cộng có trọng số các alpha đã chuẩn hóa L1
            combined += w * (arr / l1)
            has_any = True

        if not has_any:
            return []

        if spec.mode == "SPOT_LONG_ONLY":
            final_weights = apply_long_only_and_cap(combined, max_weight=spec.max_weight)
        else:
            # FUTURES_LONG_SHORT: Dollar-Neutral + max_weight cap + chuẩn hóa L1 (sum(|w|) <= 1.0)
            final_weights = apply_long_short_and_cap(
                combined, max_weight=spec.max_weight, neutralize=True
            )

        closes_row = global_data["close"][di]
        allocations: List[dict] = []

        for idx, sym in enumerate(tickers):
            w_val = float(final_weights[idx])
            if abs(w_val) < 1e-6:
                continue
            ref_px = float(closes_row[idx])
            if not math.isfinite(ref_px) or ref_px <= 0.0:
                continue

            # Làm tròn xuống 8 chữ số bằng Decimal để không bao giờ vượt 1.00000000
            dec_w = Decimal(str(w_val)).quantize(Decimal("0.00000001"), rounding=ROUND_DOWN)
            if dec_w == 0:
                continue

            allocations.append(
                {
                    "symbol": sym,
                    "weight": f"{dec_w:.8f}",
                    "refPrice": f"{ref_px:.8f}".rstrip("0").rstrip(".") if "." in f"{ref_px:.8f}" else str(ref_px),
                }
            )

        return allocations

    def _run_component(
        self,
        comp: StrategyComponentSpec,
        universe: str,
        global_data: dict,
        di: int,
    ) -> Optional[np.ndarray]:
        AlphaClass = self.loader.load_class(comp.processor, "Alpha")
        alp = AlphaClass()
        alp.id = comp.id
        alp.booksize = 1.0
        num_tickers = len(global_data["tickers"])
        alp.alpha = np.full((num_tickers,), np.nan, dtype=np.float64)
        alp.prev_alpha = np.zeros((num_tickers,), dtype=np.float64)

        xml_node = {"universe": universe, **{k: str(v) for k, v in comp.params.items()}}
        alp.create(global_data, xml_node)
        alp.generate(di)

        for t_cfg in comp.transforms:
            t_proc = str(t_cfg["processor"])
            TransformClass = self.loader.load_class(t_proc, "Transform")
            t_obj = TransformClass()
            t_node = {k: str(v) for k, v in t_cfg.items() if k != "processor"}
            t_obj.create(global_data, t_node)
            t_obj.transform(alp.alpha)

        return alp.alpha

    def _resolve_component_weights(
        self,
        components: Sequence[StrategyComponentSpec],
    ) -> List[float]:
        n = len(components)
        if n == 0:
            return []
        if any(c.weight is None for c in components):
            return [1.0 / n] * n
        total = sum(abs(float(c.weight or 0.0)) for c in components)
        if total <= EPS:
            return [1.0 / n] * n
        return [float(c.weight or 0.0) / total for c in components]
