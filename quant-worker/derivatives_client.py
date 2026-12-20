"""
Lightweight Binance USDT-M Futures Derivatives client for `quant-worker` live parity.
Fetches public (no API key required):
  - GET /fapi/v1/premiumIndexKlines -> perp_basis (close), perp_basis_high, perp_basis_low
  - GET /fapi/v1/fundingRate        -> funding_rate (summed per bar)

Guarantees 1:1 alignment with `BQSim/data_loader/derivatives_loader.py`.
Gracefully fills NaN for Spot-only coins that have no USDT-M perpetual contract.
"""
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
import logging
import math
import threading
import time
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

import numpy as np
import requests
from requests.adapters import HTTPAdapter

logger = logging.getLogger(__name__)

INTERVAL_MS_MAP = {
    "1m": 60_000,
    "5m": 300_000,
    "15m": 900_000,
    "1h": 3_600_000,
    "4h": 14_400_000,
    "1d": 86_400_000,
}


class DerivativesCache:
    """
    Thread-safe in-memory cache of Futures derivatives aligned by bar openTime (UTC epoch ms):
      - `_basis[(symbol, interval)][open_time_ms] = (close, high, low)`
      - `_funding[(symbol, interval)][open_time_ms] = summed_funding_rate`
    Uses ThreadPoolExecutor + per-thread pooled requests.Session for concurrent multi-symbol sync,
    and remembers Spot-only (non-perp) symbols for `non_perp_ttl_sec` to avoid redundant HTTP 400 calls.
    """

    def __init__(
        self,
        fapi_url: str = "https://fapi.binance.com",
        max_size: int = 1000,
        non_perp_ttl_sec: float = 21600.0,
        max_workers: int = 8,
        session: Optional[requests.Session] = None,
    ) -> None:
        self.fapi_url = fapi_url.rstrip("/")
        self.max_size = max_size
        self.non_perp_ttl_sec = non_perp_ttl_sec
        self.max_workers = max(1, int(max_workers))
        self._injected_session = session
        self._thread_local = threading.local()
        self._owned_sessions: List[requests.Session] = []
        self._lock = threading.Lock()
        self._basis: Dict[Tuple[str, str], Dict[int, Tuple[float, float, float]]] = {}
        self._funding: Dict[Tuple[str, str], Dict[int, float]] = {}
        self._non_perp_until: Dict[str, float] = {}

    def _get_session(self) -> requests.Session:
        if self._injected_session is not None:
            return self._injected_session
        sess = getattr(self._thread_local, "session", None)
        if sess is None:
            sess = requests.Session()
            adapter = HTTPAdapter(pool_connections=4, pool_maxsize=4)
            sess.mount("https://", adapter)
            sess.mount("http://", adapter)
            self._thread_local.session = sess
            with self._lock:
                self._owned_sessions.append(sess)
        return sess

    def close(self) -> None:
        with self._lock:
            sessions = list(self._owned_sessions)
            self._owned_sessions.clear()
        for sess in sessions:
            try:
                sess.close()
            except Exception:  # noqa: BLE001
                pass

    def _is_non_perp(self, symbol: str) -> bool:
        with self._lock:
            expiry = self._non_perp_until.get(symbol.upper(), 0.0)
        return time.monotonic() < expiry

    def _mark_non_perp(self, symbol: str) -> None:
        with self._lock:
            self._non_perp_until[symbol.upper()] = time.monotonic() + self.non_perp_ttl_sec

    def _trim_dict(self, store: Dict[int, object]) -> None:
        if len(store) > self.max_size:
            keys = sorted(store.keys())
            for k in keys[: len(keys) - self.max_size]:
                del store[k]

    def load_basis_rows(self, symbol: str, interval: str, raw_klines: Sequence) -> int:
        """Pure ingestion helper for raw /fapi/v1/premiumIndexKlines rows."""
        sym = symbol.upper()
        step_ms = INTERVAL_MS_MAP.get(interval, 3_600_000)
        now_ms = int(time.time() * 1000)
        parsed: Dict[int, Tuple[float, float, float]] = {}
        for row in raw_klines or []:
            if not isinstance(row, (list, tuple)) or len(row) < 7:
                continue
            try:
                open_ms = (int(row[0]) // step_ms) * step_ms
                close_ms = int(row[6])
                if close_ms > now_ms:
                    continue  # skip unclosed bar to prevent look-ahead
                b_high = float(row[2])
                b_low = float(row[3])
                b_close = float(row[4])
            except (TypeError, ValueError):
                continue
            if math.isfinite(b_close):
                parsed[open_ms] = (b_close, b_high, b_low)

        if not parsed:
            return 0

        with self._lock:
            bucket = self._basis.setdefault((sym, interval), {})
            bucket.update(parsed)
            self._trim_dict(bucket)
        return len(parsed)

    def load_funding_rows(self, symbol: str, interval: str, raw_funding: Sequence) -> int:
        """Pure ingestion helper for raw /fapi/v1/fundingRate records."""
        sym = symbol.upper()
        step_ms = INTERVAL_MS_MAP.get(interval, 3_600_000)
        agg: Dict[int, float] = defaultdict(float)
        for row in raw_funding or []:
            if not isinstance(row, dict):
                continue
            try:
                ft = int(row["fundingTime"])
                rate = float(row["fundingRate"])
            except (KeyError, TypeError, ValueError):
                continue
            if math.isfinite(rate):
                bar_open = (ft // step_ms) * step_ms
                agg[bar_open] += rate

        if not agg:
            return 0

        with self._lock:
            bucket = self._funding.setdefault((sym, interval), {})
            bucket.update(agg)
            self._trim_dict(bucket)
        return len(agg)

    def sync_symbol(self, symbol: str, interval: str, limit: int = 1000) -> bool:
        """Fetch latest closed premiumIndexKlines & fundingRate for 1 (symbol, interval)."""
        sym = symbol.upper()
        if self._is_non_perp(sym):
            return False

        fapi_interval = interval if interval in INTERVAL_MS_MAP else "1h"
        eff_limit = min(max(int(limit), 2), 1000)
        sess = self._get_session()

        try:
            resp = sess.get(
                f"{self.fapi_url}/fapi/v1/premiumIndexKlines",
                params={"symbol": sym, "interval": fapi_interval, "limit": eff_limit},
                timeout=10,
            )
            if resp.status_code == 400:
                self._mark_non_perp(sym)
                return False
            resp.raise_for_status()
            self.load_basis_rows(sym, interval, resp.json())
        except Exception as exc:  # noqa: BLE001
            logger.debug("Perp basis fetch skipped for %s %s: %s", sym, interval, exc)
            return False

        try:
            step_ms = INTERVAL_MS_MAP.get(fapi_interval, 3_600_000)
            end_ms = int(time.time() * 1000)
            start_ms = end_ms - eff_limit * step_ms
            fr_resp = sess.get(
                f"{self.fapi_url}/fapi/v1/fundingRate",
                params={"symbol": sym, "startTime": start_ms, "endTime": end_ms, "limit": 1000},
                timeout=10,
            )
            if fr_resp.status_code == 200:
                self.load_funding_rows(sym, interval, fr_resp.json())
        except Exception as exc:  # noqa: BLE001
            logger.debug("Funding rate fetch skipped for %s %s: %s", sym, interval, exc)

        return True

    def sync_pairs(
        self,
        pairs: Iterable[Tuple[str, str]],
        limit: int = 1000,
        max_workers: Optional[int] = None,
    ) -> int:
        unique_pairs: List[Tuple[str, str]] = []
        seen = set()
        for sym, interval in pairs:
            key = (str(sym).upper(), str(interval))
            if key not in seen:
                seen.add(key)
                unique_pairs.append(key)

        if not unique_pairs:
            return 0

        eff_workers = max(1, int(max_workers if max_workers is not None else self.max_workers))
        if len(unique_pairs) == 1 or eff_workers == 1:
            return sum(1 for sym, iv in unique_pairs if self.sync_symbol(sym, iv, limit=limit))

        synced = 0
        pool_size = min(eff_workers, len(unique_pairs))
        with ThreadPoolExecutor(max_workers=pool_size) as executor:
            futures = {
                executor.submit(self.sync_symbol, sym, iv, limit): (sym, iv)
                for sym, iv in unique_pairs
            }
            for fut in as_completed(futures):
                sym, iv = futures[fut]
                try:
                    if fut.result():
                        synced += 1
                except Exception as exc:  # noqa: BLE001
                    logger.debug("Concurrent derivatives sync failed for %s %s: %s", sym, iv, exc)
        return synced

    def align_to_panel(
        self,
        sorted_times: Sequence[int],
        tickers: Sequence[str],
        interval: str,
    ) -> Dict[str, np.ndarray]:
        """Return aligned (T, K) float64 arrays for funding_rate, open_interest, perp_basis*."""
        num_bars = len(sorted_times)
        num_tickers = len(tickers)
        fr_arr = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
        oi_arr = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
        b_close_arr = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
        b_high_arr = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)
        b_low_arr = np.full((num_bars, num_tickers), np.nan, dtype=np.float64)

        step_ms = INTERVAL_MS_MAP.get(interval, 3_600_000)
        aligned_times = [(int(ot) // step_ms) * step_ms for ot in sorted_times]

        with self._lock:
            for j, sym in enumerate(tickers):
                u = sym.upper()
                b_map = self._basis.get((u, interval))
                if b_map:
                    for i, ot in enumerate(aligned_times):
                        rec = b_map.get(ot)
                        if rec is not None:
                            b_close_arr[i, j], b_high_arr[i, j], b_low_arr[i, j] = rec

                f_map = self._funding.get((u, interval))
                if f_map:
                    for i, ot in enumerate(aligned_times):
                        val = f_map.get(ot)
                        if val is not None:
                            fr_arr[i, j] = val

        return {
            "funding_rate": fr_arr,
            "open_interest": oi_arr,
            "perp_basis": b_close_arr,
            "perp_basis_high": b_high_arr,
            "perp_basis_low": b_low_arr,
        }
