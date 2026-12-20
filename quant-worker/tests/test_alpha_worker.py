import os
import sys
import unittest

# Cho phép chạy test trực tiếp từ thư mục quant-worker
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from candle_buffer import CandleBuffer


def _make_candle(open_time: int, close: float, volume: float = 100.0, is_closed: bool = True) -> dict:
    return {
        "symbol": "BTCUSDT",
        "interval": "5m",
        "openTime": open_time,
        "closeTime": open_time + 300_000 - 1,
        "open": f"{close - 10:.2f}",
        "high": f"{close + 15:.2f}",
        "low": f"{close - 15:.2f}",
        "close": f"{close:.2f}",
        "volume": f"{volume:.4f}",
        "tradesCount": 42,
        "isClosed": is_closed,
    }


class TestCandleBuffer(unittest.TestCase):
    def test_dedupes_and_enforces_max_size(self):
        buf = CandleBuffer(max_size=5)
        candles = [_make_candle(1000 + i * 300_000, 60000 + i * 10) for i in range(7)]
        loaded = buf.load_initial("BTCUSDT", "5m", candles)
        self.assertEqual(loaded, 5)
        arr = buf.to_numpy("BTCUSDT", "5m")
        self.assertEqual(len(arr), 5)
        self.assertEqual(arr.open_times[0], 1000 + 2 * 300_000)
        self.assertEqual(arr.closes[-1], 60060.0)

        # Nến trùng openTime phải bị bỏ qua (trả về False)
        self.assertFalse(buf.append_closed(candles[-1]))
        # Nến chưa chốt phải bị bỏ qua
        self.assertFalse(buf.append_closed(_make_candle(999999999, 61000, is_closed=False)))
        # Nến mới đã chốt được thêm vào và đẩy nến cũ nhất ra
        self.assertTrue(buf.append_closed(_make_candle(1000 + 7 * 300_000, 60070)))
        self.assertEqual(buf.count("BTCUSDT", "5m"), 5)


if __name__ == "__main__":
    unittest.main()
