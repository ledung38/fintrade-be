import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ENV } from 'src/config/environment';
import { BinanceRestService } from './binance-rest.service';
import { CandleStoreService } from './candle-store.service';
import { Candlestick, KLINE_INTERVALS, KLINE_INTERVAL_MS, KlineInterval } from './market.interface';

/**
 * Điều phối Warm-up khi khởi động app & Vá lỗ hổng (Gap Backfill) sau mỗi lần WS reconnect.
 * - DB rỗng: gọi REST lấy 1000 nến chốt gần nhất (đủ cho EMA(100) hội tụ sai số ~2.5e-9).
 * - DB đã có dữ liệu: nạp RAM từ DB, gọi REST lấy bù các nến thiếu từ latestOpenTime + 1 tới hiện tại.
 */
@Injectable()
export class KlineBackfillService implements OnModuleInit {
  private readonly logger = new Logger(KlineBackfillService.name);

  private isRunning = false;
  private lastWarmupAt: string | null = null;
  private lastGapBackfillAt: string | null = null;
  private totalBackfilledCandles = 0;

  // Short-lived RAM cache cho truy vấn chart on-demand của ~400 altcoin & lịch sử sâu (tránh gọi lặp Binance REST)
  private readonly ON_DEMAND_CACHE_TTL_MS = 10_000;
  private readonly ON_DEMAND_CACHE_MAX_KEYS = 200;
  private readonly onDemandCache = new Map<string, { expiresAt: number; data: Candlestick[] }>();
  private readonly inFlightOnDemand = new Map<string, Promise<Candlestick[]>>();
  private readonly inFlightQuantWarmup = new Map<string, Promise<void>>();

  constructor(
    private readonly binanceRest: BinanceRestService,
    private readonly candleStore: CandleStoreService,
  ) {}

  onModuleInit(): void {
    // Chạy nền để không chặn NestJS listen port; lỗi mạng không làm crash app
    void this.warmUpAll().catch((err) => {
      this.logger.warn(`Initial kline warm-up encountered an error: ${(err as Error).message}`);
    });
  }

  getConfiguredIntervals(): KlineInterval[] {
    const valid = ENV.BINANCE.KLINE_INTERVALS.filter((i): i is KlineInterval =>
      (KLINE_INTERVALS as string[]).includes(i),
    );
    return valid.length > 0 ? valid : KLINE_INTERVALS;
  }

  /**
   * Warm-up toàn bộ các cặp coin × khung thời gian đã cấu hình.
   */
  async warmUpAll(): Promise<number> {
    if (this.isRunning) {
      return 0;
    }

    this.isRunning = true;
    let totalSaved = 0;

    try {
      const symbols = ENV.BINANCE.SYMBOLS.map((s) => s.toUpperCase());
      const intervals = this.getConfiguredIntervals();
      const warmupBars = ENV.BINANCE.KLINE_WARMUP_BARS;

      for (const symbol of symbols) {
        for (const interval of intervals) {
          try {
            const count = await this.warmUpSymbolInterval(symbol, interval, warmupBars);
            totalSaved += count;
          } catch (err) {
            this.logger.warn(`Warm-up failed for ${symbol} ${interval}: ${(err as Error).message}`);
          }
        }
      }

      this.totalBackfilledCandles += totalSaved;
      this.lastWarmupAt = new Date().toISOString();
      this.logger.log(
        `Kline warm-up completed: ${totalSaved} candles synced across ${symbols.length} symbols × ${intervals.length} intervals (REST weight=${this.binanceRest.getLastUsedWeight1m()}/6000).`,
      );
    } finally {
      this.isRunning = false;
    }

    return totalSaved;
  }

  /**
   * Vá lỗ hổng sau khi Binance WebSocket bị rớt và kết nối lại.
   */
  async backfillGapsAll(): Promise<number> {
    if (this.isRunning) {
      return 0;
    }

    this.isRunning = true;
    let totalPatched = 0;

    try {
      const symbols = ENV.BINANCE.SYMBOLS.map((s) => s.toUpperCase());
      const intervals = this.getConfiguredIntervals();

      for (const symbol of symbols) {
        for (const interval of intervals) {
          try {
            const patched = await this.warmUpSymbolInterval(symbol, interval, ENV.BINANCE.KLINE_WARMUP_BARS);
            totalPatched += patched;
          } catch (err) {
            this.logger.warn(`Gap backfill failed for ${symbol} ${interval}: ${(err as Error).message}`);
          }
        }
      }

      this.totalBackfilledCandles += totalPatched;
      this.lastGapBackfillAt = new Date().toISOString();
      if (totalPatched > 0) {
        this.logger.log(`Gap backfill after WS reconnect patched ${totalPatched} closed candles.`);
      }
    } finally {
      this.isRunning = false;
    }

    return totalPatched;
  }

  /**
   * Đồng bộ một cặp (symbol, interval):
   * 1. Nạp RAM từ Postgres nếu có.
   * 2. Nếu chưa đủ warmupBars (hoặc DB rỗng) -> lấy `warmupBars` nến chốt gần nhất từ REST.
   * 3. Nếu đã đủ nhưng có khoảng trống tới hiện tại -> gọi REST phân trang lấy bù.
   */
  async warmUpSymbolInterval(
    symbol: string,
    interval: KlineInterval,
    warmupBars = ENV.BINANCE.KLINE_WARMUP_BARS,
  ): Promise<number> {
    const upperSymbol = symbol.toUpperCase();
    const loadedFromDb = await this.candleStore.loadBufferFromDb(upperSymbol, interval, warmupBars);
    const latestOpenTime = await this.candleStore.getLatestOpenTime(upperSymbol, interval);

    const now = Date.now();
    const stepMs = KLINE_INTERVAL_MS[interval];

    // Case 1: DB rỗng hoặc chưa đủ cửa sổ warm-up (ví dụ mới khởi tạo)
    if (latestOpenTime === null || loadedFromDb < warmupBars) {
      const candles = await this.binanceRest.fetchKlines({
        symbol: upperSymbol,
        interval,
        limit: warmupBars,
        closedOnly: true,
      });
      return await this.candleStore.saveClosedCandlesBatch(candles);
    }

    // Case 2: Đã có đủ nến lịch sử -> chỉ cần kiểm tra lỗ hổng từ latestOpenTime + stepMs tới hiện tại
    const nextExpectedOpenTime = latestOpenTime + stepMs;
    if (now - nextExpectedOpenTime < stepMs) {
      // Đã cập nhật tới cây nến chốt gần nhất, không có lỗ hổng
      return 0;
    }

    const missingCandles = await this.binanceRest.fetchKlinesRange(upperSymbol, interval, nextExpectedOpenTime, now);
    return await this.candleStore.saveClosedCandlesBatch(missingCandles);
  }

  /**
   * Warm-up theo nhu cầu (Demand-Driven) cho danh sách (symbols × intervals) của các Bot mới bật
   */
  async warmUpTargets(
    symbols: string[],
    intervals: KlineInterval[],
    warmupBars = ENV.BINANCE.KLINE_WARMUP_BARS,
  ): Promise<number> {
    let totalSaved = 0;
    for (const rawSym of symbols) {
      const symbol = rawSym.toUpperCase();
      for (const interval of intervals) {
        try {
          const count = await this.warmUpSymbolInterval(symbol, interval, warmupBars);
          totalSaved += count;
        } catch (err) {
          this.logger.warn(`Demand warm-up failed for ${symbol} ${interval}: ${(err as Error).message}`);
        }
      }
    }
    this.totalBackfilledCandles += totalSaved;
    return totalSaved;
  }

  /**
   * Phục vụ Quant Worker warm-up (`GET /api/market/klines`):
   * - Fast path: trả O(1) từ CandleStore (RAM -> PostgreSQL) nếu đã đủ số nến & có dữ liệu Order Flow thật.
   * - Nếu thiếu nến (altcoin TOP20/TOP30 mới đăng ký) hoặc chứa nến cũ trước migration (quoteVolume=0 & takerBuyQuoteVolume=0
   *   dù volume > 0), tự động backfill từ Binance REST (in-flight dedupe) và lưu xuống DB + RAM trước khi trả về.
   */
  async getClosedKlinesForQuant(
    symbol: string,
    interval: KlineInterval,
    limit = 1000,
    endTime?: number,
  ): Promise<Candlestick[]> {
    const upperSymbol = symbol.trim().toUpperCase();
    const maxBuffer = this.candleStore.MAX_BUFFER_SIZE ?? 1000;
    const safeLimit = Math.min(Math.max(limit, 1), maxBuffer);

    const stored = await this.candleStore.getClosedCandles(upperSymbol, interval, safeLimit, endTime);
    if (endTime !== undefined) {
      return stored;
    }

    const needsOrderFlowBackfill = stored.some(
      (c) => Number(c.volume) > 0 && Number(c.quoteVolume ?? 0) === 0 && Number(c.takerBuyQuoteVolume ?? 0) === 0,
    );
    const needsHistoryBackfill = stored.length < safeLimit;

    if (!needsHistoryBackfill && !needsOrderFlowBackfill) {
      return stored;
    }

    const lockKey = `${upperSymbol}_${interval}_${safeLimit}`;
    let pending = this.inFlightQuantWarmup.get(lockKey);
    if (!pending) {
      pending = (async () => {
        try {
          if (needsOrderFlowBackfill) {
            const candles = await this.binanceRest.fetchKlines({
              symbol: upperSymbol,
              interval,
              limit: safeLimit,
              closedOnly: true,
            });
            const saved = await this.candleStore.saveClosedCandlesBatch(candles);
            this.totalBackfilledCandles += saved;
          } else {
            const saved = await this.warmUpSymbolInterval(upperSymbol, interval, safeLimit);
            this.totalBackfilledCandles += saved;
          }
        } catch (err) {
          this.logger.warn(
            `On-demand quant klines warm-up failed for ${upperSymbol} ${interval}: ${(err as Error).message}`,
          );
        } finally {
          this.inFlightQuantWarmup.delete(lockKey);
        }
      })();
      this.inFlightQuantWarmup.set(lockKey, pending);
    }

    await pending;
    return this.candleStore.getClosedCandles(upperSymbol, interval, safeLimit);
  }

  /**
   * Phục vụ biểu đồ Chart (GET /api/market/candles) cho MỌI cặp coin & kéo lùi lịch sử vô hạn:
   * - Ưu tiên đọc từ CandleStore (RAM Ring Buffer -> PostgreSQL).
   * - Nếu thiếu dữ liệu (altcoin chưa có Bot bật, hoặc kéo lùi sâu hơn 1000 nến qua `endTime`)
   *   -> tự động gọi Binance REST on-demand (có in-flight dedupe + short RAM cache 10s, không ghi rác DB).
   */
  async getChartCandles(
    symbol: string,
    interval: KlineInterval,
    limit = 200,
    endTime?: number,
  ): Promise<Candlestick[]> {
    const upperSymbol = symbol.trim().toUpperCase();
    const safeLimit = Math.min(Math.max(limit, 1), 1000);

    // 1. Đọc từ CandleStore nội bộ (RAM -> PostgreSQL)
    const stored = await this.candleStore.getClosedCandles(upperSymbol, interval, safeLimit, endTime);

    // Fast path: kho nội bộ đã đáp ứng đủ số nến yêu cầu
    if (stored.length >= safeLimit) {
      return stored;
    }

    // 2. Fallback On-Demand gọi Binance REST (cache 10s + dedupe in-flight)
    const cacheKey = `${upperSymbol}_${interval}_${safeLimit}_${endTime ?? 'latest'}`;
    const cached = this.onDemandCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }

    const pending = this.inFlightOnDemand.get(cacheKey);
    if (pending) {
      return pending;
    }

    const fetchPromise = (async (): Promise<Candlestick[]> => {
      try {
        const fetched = await this.binanceRest.fetchKlines({
          symbol: upperSymbol,
          interval,
          limit: safeLimit,
          ...(endTime !== undefined ? { endTime } : {}),
          // Với kéo lùi quá khứ (`endTime`) chỉ lấy nến chốt; với trang hiện tại lấy kèm cây nến đang chạy
          closedOnly: endTime !== undefined,
        });

        // Gộp + dedupe theo openTime giữa stored & fetched (ưu tiên bản mới từ Binance)
        const byOpenTime = new Map<number, Candlestick>();
        for (const c of stored) {
          byOpenTime.set(c.openTime, c);
        }
        for (const c of fetched) {
          if (endTime !== undefined && c.openTime > endTime) continue;
          byOpenTime.set(c.openTime, c);
        }

        const merged = Array.from(byOpenTime.values())
          .sort((a, b) => a.openTime - b.openTime)
          .slice(-safeLimit);

        // Chặn phình RAM cache (FIFO eviction khi vượt 200 keys)
        if (this.onDemandCache.size >= this.ON_DEMAND_CACHE_MAX_KEYS) {
          const oldestKey = this.onDemandCache.keys().next().value;
          if (oldestKey !== undefined) {
            this.onDemandCache.delete(oldestKey);
          }
        }
        this.onDemandCache.set(cacheKey, {
          expiresAt: Date.now() + this.ON_DEMAND_CACHE_TTL_MS,
          data: merged,
        });

        return merged;
      } catch (err) {
        this.logger.warn(
          `On-demand kline fetch failed for ${upperSymbol} ${interval} (endTime=${endTime ?? 'latest'}): ${(err as Error).message}`,
        );
        return stored;
      } finally {
        this.inFlightOnDemand.delete(cacheKey);
      }
    })();

    this.inFlightOnDemand.set(cacheKey, fetchPromise);
    return fetchPromise;
  }

  getStatus() {
    return {
      isRunning: this.isRunning,
      lastWarmupAt: this.lastWarmupAt,
      lastGapBackfillAt: this.lastGapBackfillAt,
      totalBackfilledCandles: this.totalBackfilledCandles,
      configuredIntervals: this.getConfiguredIntervals(),
      warmupBars: ENV.BINANCE.KLINE_WARMUP_BARS,
      binanceRestUsedWeight1m: this.binanceRest.getLastUsedWeight1m(),
    };
  }
}
