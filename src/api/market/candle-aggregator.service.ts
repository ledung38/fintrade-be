import { Injectable } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import { CandleInterval, Candlestick, MarketSymbolInfo, MarketTick } from './market.interface';

@Injectable()
export class CandleAggregatorService {
  private readonly MAX_CANDLES_HISTORY = 500;
  // Chỉ tự gom nến 1s từ luồng @trade cho biểu đồ UI siêu mượt.
  // Các khung 1m, 5m, 15m, 1h, 1d lấy trực tiếp từ Binance @kline_<interval> & REST /api/v3/klines (khớp 1:1 với backtest).
  private readonly intervals: { interval: CandleInterval; ms: number }[] = [{ interval: '1s', ms: 1000 }];

  // Lưu trữ tick giá mới nhất của từng cặp coin
  private latestTicks = new Map<string, MarketTick>();

  // Lưu trữ nến đang chạy (active rolling candle): key = `${symbol}_${interval}`
  private activeCandles = new Map<string, Candlestick>();

  // Ring buffer lưu trữ lịch sử nến 1s đã hoàn thành: key = `${symbol}_1s`
  private candleHistory = new Map<string, Candlestick[]>();

  // Snapshot L2 Orderbook từ Binance (@depth20@1000ms cho featured hoặc REST cache cho altcoin)
  private externalDepths = new Map<
    string,
    {
      symbol: string;
      bids: { price: string; quantity: string }[];
      asks: { price: string; quantity: string }[];
      timestamp: number;
    }
  >();

  // Lưu trữ Mark Price & Funding Rate live từ Binance Futures (!markPrice@arr@1s)
  private futuresMarkPrices = new Map<
    string,
    {
      symbol: string;
      markPrice: string;
      fundingRate: string;
      nextFundingTime: number;
      timestamp: number;
    }
  >();

  // Callback listeners khi có cập nhật Mark Price Futures (cho Liquidation Guard)
  private readonly futuresMarkPriceListeners: ((data: {
    symbol: string;
    markPrice: string;
    fundingRate: string;
    nextFundingTime: number;
    timestamp: number;
  }) => void)[] = [];

  // Callback listeners khi có cập nhật sổ lệnh L2 từ Binance
  private readonly externalDepthListeners: ((symbol: string) => void)[] = [];

  // Danh sách các cặp giao dịch mặc định ban đầu (sẽ được UniverseService cập nhật động từ /exchangeInfo)
  private supportedSymbols: MarketSymbolInfo[] = [
    {
      symbol: 'BTCUSDT',
      baseCurrency: 'BTC',
      quoteCurrency: 'USDT',
      priceDecimals: 2,
      quantityDecimals: 5,
    },
    {
      symbol: 'ETHUSDT',
      baseCurrency: 'ETH',
      quoteCurrency: 'USDT',
      priceDecimals: 2,
      quantityDecimals: 4,
    },
    {
      symbol: 'SOLUSDT',
      baseCurrency: 'SOL',
      quoteCurrency: 'USDT',
      priceDecimals: 2,
      quantityDecimals: 3,
    },
  ];

  // Bảng tra cứu O(1) cho danh sách symbol động toàn sàn
  private symbolMap = new Map<string, MarketSymbolInfo>(this.supportedSymbols.map((s) => [s.symbol, s]));

  // Callback listeners khi có tick từ @trade (cho Matching Engine, Centrifugo broadcast nhóm featured)
  private readonly tickListeners: ((tick: MarketTick) => void)[] = [];

  // Callback listeners khi có cập nhật giá tham chiếu từ !miniTicker@arr / @kline (dành riêng cho Matching Engine, không spam Centrifugo)
  private readonly priceUpdateListeners: ((tick: MarketTick) => void)[] = [];

  // Callback listeners khi có nến mới/đóng nến (cho Centrifugo, TradingView charts)
  private readonly candleListeners: ((candle: Candlestick, isClosed: boolean) => void)[] = [];

  /**
   * Đăng ký callback nhận luồng tick thời gian thực (@trade)
   */
  onTick(listener: (tick: MarketTick) => void): void {
    this.tickListeners.push(listener);
  }

  /**
   * Đăng ký callback nhận cập nhật giá tham chiếu toàn sàn (!miniTicker@arr & @kline)
   */
  onPriceUpdate(listener: (tick: MarketTick) => void): void {
    this.priceUpdateListeners.push(listener);
  }

  /**
   * Đăng ký callback nhận cập nhật Mark Price Futures (!markPrice@arr@1s) cho Liquidation Guard
   */
  onFuturesMarkPrice(
    listener: (data: {
      symbol: string;
      markPrice: string;
      fundingRate: string;
      nextFundingTime: number;
      timestamp: number;
    }) => void,
  ): void {
    this.futuresMarkPriceListeners.push(listener);
  }

  updateFuturesMarkPrice(
    symbol: string,
    markPrice: string,
    fundingRate: string,
    nextFundingTime: number,
    timestamp = Date.now(),
  ): void {
    const upper = symbol.toUpperCase();
    const record = {
      symbol: upper,
      markPrice,
      fundingRate,
      nextFundingTime,
      timestamp,
    };
    this.futuresMarkPrices.set(upper, record);
    for (const listener of this.futuresMarkPriceListeners) {
      try {
        listener(record);
      } catch {
        // Isolate listener error
      }
    }
  }

  getFuturesMarkPrice(symbol: string): {
    symbol: string;
    markPrice: string;
    fundingRate: string;
    nextFundingTime: number;
    timestamp: number;
  } | null {
    return this.futuresMarkPrices.get(symbol.toUpperCase()) || null;
  }

  /**
   * Đăng ký callback nhận nến được cập nhật hoặc đóng nến
   */
  onCandle(listener: (candle: Candlestick, isClosed: boolean) => void): void {
    this.candleListeners.push(listener);
  }

  /**
   * Tiếp nhận bản tin kline trực tiếp từ Binance WebSocket (@kline_1m, 5m, 15m, 1h, 1d)
   * để cập nhật active candle cho chart UI và phát sự kiện tới các listeners (Centrifugo).
   */
  handleExchangeKline(candle: Candlestick): void {
    const key = `${candle.symbol.toUpperCase()}_${candle.interval}`;
    if (candle.isClosed) {
      const current = this.activeCandles.get(key);
      if (current && current.openTime === candle.openTime) {
        this.activeCandles.delete(key);
      }
    } else {
      this.activeCandles.set(key, candle);
    }

    this.notifyCandleListeners(candle, candle.isClosed);
  }

  /**
   * Cập nhật giá tham chiếu từ !miniTicker@arr hoặc @kline với Monotonic Timestamp Guard:
   * - Chỉ ghi đè nếu timestamp >= giá hiện có trong latestTicks (tránh !miniTicker@arr 1s ghi đè ngược lên @trade ~50ms).
   * - Phát sự kiện qua priceUpdateListeners (không spam Centrifugo public:ticks:* 400 msg/s).
   */
  updateReferencePrice(
    symbol: string,
    price: string,
    timestamp: number,
    source: 'kline' | 'mini_ticker',
    volume = '0',
  ): boolean {
    const upperSymbol = symbol.toUpperCase();
    const existing = this.latestTicks.get(upperSymbol);
    if (existing && existing.timestamp > timestamp) {
      return false;
    }

    const tick: MarketTick = {
      symbol: upperSymbol,
      price,
      quantity: volume,
      timestamp,
      tradeId: `${source}:${timestamp}`,
      isBuyerMaker: false,
    };

    this.latestTicks.set(upperSymbol, tick);

    for (const listener of this.priceUpdateListeners) {
      try {
        listener(tick);
      } catch (err) {
        // Tránh lỗi listener ảnh hưởng tới luồng cập nhật giá
      }
    }

    return true;
  }

  /**
   * Xử lý một tick giá mới nhận được từ Binance @trade:
   * - Cập nhật latestTicks (tôn trọng Monotonic Timestamp Guard)
   * - Phát sự kiện onTick (Matching Engine, Centrifugo)
   * - Gom nến 1s in-memory cho biểu đồ realtime UI
   */
  processTick(tick: MarketTick): {
    updatedCandles: Candlestick[];
    closedCandles: Candlestick[];
  } {
    const symbol = tick.symbol.toUpperCase();
    const existing = this.latestTicks.get(symbol);
    if (!existing || tick.timestamp >= existing.timestamp) {
      this.latestTicks.set(symbol, tick);
    }

    for (const listener of this.tickListeners) {
      try {
        listener(tick);
      } catch (err) {
        // Tránh lỗi listener ảnh hưởng tới luồng gom nến
      }
    }

    const updatedCandles: Candlestick[] = [];
    const closedCandles: Candlestick[] = [];

    const tickPriceBN = new BigNumber(tick.price);
    const tickQtyBN = new BigNumber(tick.quantity);

    for (const { interval, ms } of this.intervals) {
      const key = `${symbol}_${interval}`;
      const windowOpenTime = Math.floor(tick.timestamp / ms) * ms;
      const windowCloseTime = windowOpenTime + ms;

      const currentCandle = this.activeCandles.get(key);

      if (!currentCandle || tick.timestamp >= currentCandle.closeTime) {
        if (currentCandle) {
          const closed = { ...currentCandle, isClosed: true };
          closedCandles.push(closed);
          this.archiveCandle(key, closed);
        }

        const newCandle: Candlestick = {
          symbol,
          interval,
          openTime: windowOpenTime,
          closeTime: windowCloseTime,
          open: tick.price,
          high: tick.price,
          low: tick.price,
          close: tick.price,
          volume: tickQtyBN.toFixed(8),
          tradesCount: 1,
          isClosed: false,
        };

        this.activeCandles.set(key, newCandle);
        updatedCandles.push(newCandle);
      } else {
        const highBN = BigNumber.max(currentCandle.high, tickPriceBN);
        const lowBN = BigNumber.min(currentCandle.low, tickPriceBN);
        const volumeBN = new BigNumber(currentCandle.volume).plus(tickQtyBN);

        currentCandle.high = highBN.toFixed(8);
        currentCandle.low = lowBN.toFixed(8);
        currentCandle.close = tick.price;
        currentCandle.volume = volumeBN.toFixed(8);
        currentCandle.tradesCount += 1;

        updatedCandles.push({ ...currentCandle });
      }
    }

    for (const c of closedCandles) {
      this.notifyCandleListeners(c, true);
    }

    for (const c of updatedCandles) {
      this.notifyCandleListeners(c, false);
    }

    return { updatedCandles, closedCandles };
  }

  private notifyCandleListeners(candle: Candlestick, isClosed: boolean): void {
    for (const listener of this.candleListeners) {
      try {
        listener(candle, isClosed);
      } catch (err) {
        // Tránh lỗi listener ảnh hưởng tới tiến trình
      }
    }
  }

  /**
   * Lưu nến 1s đã đóng vào Ring Buffer (giới hạn 500 nến mới nhất)
   */
  private archiveCandle(key: string, candle: Candlestick) {
    let history = this.candleHistory.get(key);
    if (!history) {
      history = [];
      this.candleHistory.set(key, history);
    }

    history.push(candle);
    if (history.length > this.MAX_CANDLES_HISTORY) {
      history.shift();
    }
  }

  /**
   * Lấy cây nến đang chạy (chưa đóng) của một (symbol, interval) cho UI chart
   */
  getActiveCandle(symbol: string, interval: CandleInterval): Candlestick | null {
    return this.activeCandles.get(`${symbol.toUpperCase()}_${interval}`) || null;
  }

  /**
   * Lấy giá và tick mới nhất của một symbol
   */
  getLatestPrice(symbol: string): MarketTick | null {
    return this.latestTicks.get(symbol.toUpperCase()) || null;
  }

  /**
   * Lấy toàn bộ giá mới nhất của các cặp tiền
   */
  getAllLatestPrices(): Record<string, MarketTick> {
    const result: Record<string, MarketTick> = {};
    for (const [sym, tick] of this.latestTicks.entries()) {
      result[sym] = tick;
    }
    return result;
  }

  /**
   * Lấy danh sách nến 1s từ RAM để vẽ biểu đồ realtime UI
   */
  getCandles(symbol: string, interval: CandleInterval = '1s', limit = 100): Candlestick[] {
    const key = `${symbol.toUpperCase()}_${interval}`;
    const history = this.candleHistory.get(key) || [];
    const active = this.activeCandles.get(key);

    const merged = active ? [...history, active] : [...history];
    const takeLimit = Math.min(Math.max(limit, 1), this.MAX_CANDLES_HISTORY);

    return merged.slice(-takeLimit);
  }

  /**
   * Cập nhật danh sách các cặp giao dịch động từ UniverseService (/api/v3/exchangeInfo)
   */
  setSupportedSymbols(symbols: MarketSymbolInfo[]): void {
    if (!symbols || symbols.length === 0) return;
    const nextMap = new Map<string, MarketSymbolInfo>();
    for (const item of symbols) {
      const upper = item.symbol.toUpperCase();
      nextMap.set(upper, {
        ...item,
        symbol: upper,
        baseCurrency: item.baseCurrency.toUpperCase(),
        quoteCurrency: item.quoteCurrency.toUpperCase(),
      });
    }
    this.symbolMap = nextMap;
    this.supportedSymbols = Array.from(nextMap.values());
  }

  /**
   * Tra cứu O(1) thông tin 1 cặp giao dịch theo symbol
   */
  getSymbolInfo(symbol: string): MarketSymbolInfo | undefined {
    return this.symbolMap.get(symbol.toUpperCase());
  }

  /**
   * Đăng ký callback nhận sự kiện cập nhật sổ lệnh L2 từ Binance (@depth20)
   */
  onExternalDepth(listener: (symbol: string) => void): void {
    this.externalDepthListeners.push(listener);
  }

  /**
   * Cập nhật snapshot sổ lệnh L2 Binance trong RAM (Display-Layer cho Merged OrderBook)
   */
  updateExternalDepth(
    symbol: string,
    bids: { price: string; quantity: string }[],
    asks: { price: string; quantity: string }[],
    timestamp = Date.now(),
  ): void {
    const upper = symbol.trim().toUpperCase();
    this.externalDepths.set(upper, {
      symbol: upper,
      bids,
      asks,
      timestamp,
    });

    for (const listener of this.externalDepthListeners) {
      try {
        listener(upper);
      } catch {
        // Tránh lỗi listener ảnh hưởng tới luồng ingestion
      }
    }
  }

  /**
   * Đọc snapshot sổ lệnh L2 Binance mới nhất trong RAM
   */
  getExternalDepth(symbol: string) {
    return this.externalDepths.get(symbol.trim().toUpperCase()) ?? null;
  }

  /**
   * Lấy danh sách các cặp tiền được hệ thống hỗ trợ
   */
  getSupportedSymbols(): MarketSymbolInfo[] {
    return this.supportedSymbols;
  }
}
