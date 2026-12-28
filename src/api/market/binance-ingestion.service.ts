import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ENV } from 'src/config/environment';
import { RawData, WebSocket } from 'ws';
import { CandleAggregatorService } from './candle-aggregator.service';
import { CandleStoreService } from './candle-store.service';
import { KlineBackfillService } from './kline-backfill.service';
import { MarketKafkaService } from './market-kafka.service';
import { Candlestick, KLINE_INTERVALS, KlineInterval, MarketTick } from './market.interface';
import { isValidSpotUsdtSymbol } from './universe.service';

@Injectable()
export class BinanceIngestionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BinanceIngestionService.name);
  private ws: WebSocket | null = null;
  private futuresWs: WebSocket | null = null;
  private futuresReconnectTimer: NodeJS.Timeout | null = null;
  private isDestroyed = false;
  private reconnectAttempts = 0;
  private hasConnectedOnce = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private lastMessageAt: number | null = null;
  private connectStartedAt: number | null = null;
  private staleReconnectCount = 0;

  private readonly WATCHDOG_INTERVAL_MS = 15_000;
  private readonly PING_IDLE_THRESHOLD_MS = 20_000;
  private readonly STALE_TIMEOUT_MS = 45_000;
  private readonly CONNECT_TIMEOUT_MS = 30_000;

  // Metrics giám sát pipeline & đo độ trễ thực tế (receivedAt - k.T)
  private ticksReceived = 0;
  private miniTickerBatchesReceived = 0;
  private klinesReceived = 0;
  private closedKlinesReceived = 0;
  private lastTickTimestamp: number | null = null;
  private lastKlineLatencyMs: number | null = null;
  private totalKlineLatencyMs = 0;
  private readonly MAX_STREAMS_PER_CONNECTION = 1024;
  // Demand-driven kline targets đăng ký thêm cho các Bot đang bật: symbol (UPPER) -> Set<KlineInterval>
  private readonly demandKlineTargets = new Map<string, Set<KlineInterval>>();
  private activeStreamsSignature = '';
  private connectionStatus: 'CONNECTED' | 'CONNECTING' | 'RECONNECTING' | 'DISCONNECTED' = 'DISCONNECTED';

  constructor(
    private readonly candleAggregator: CandleAggregatorService,
    private readonly candleStore: CandleStoreService,
    private readonly klineBackfill: KlineBackfillService,
    private readonly kafkaService: MarketKafkaService,
  ) {}

  onModuleInit() {
    this.connect();
    this.connectFuturesMarkPrice();
    this.startWatchdog();
  }

  onModuleDestroy() {
    this.isDestroyed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.futuresReconnectTimer) {
      clearTimeout(this.futuresReconnectTimer);
      this.futuresReconnectTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.disconnect();
    this.disconnectFuturesMarkPrice();
  }

  /**
   * Luồng nhẹ `!markPrice@arr@1s` từ Binance USDT-M Futures WS (1 gói/giây toàn sàn):
   * cấp Mark Price & Funding Rate realtime cho Paper Futures Engine và Liquidation Guard.
   */
  private connectFuturesMarkPrice(): void {
    if (this.isDestroyed || this.futuresWs) return;
    const base = ENV.BINANCE.FUTURES_WS_URL.replace(/\/+$/, '');
    const url = `${base}/!markPrice@arr@1s`;

    try {
      const ws = new WebSocket(url);
      this.futuresWs = ws;

      ws.on('open', () => {
        this.logger.log(`Connected Binance Futures MarkPrice stream: ${url}`);
      });

      ws.on('message', (raw: RawData) => {
        try {
          const parsed = JSON.parse(raw.toString());
          if (!Array.isArray(parsed)) return;
          const now = Date.now();
          for (const item of parsed) {
            if (!item || typeof item.s !== 'string' || typeof item.p !== 'string') continue;
            if (!item.s.endsWith('USDT')) continue;
            this.candleAggregator.updateFuturesMarkPrice?.(
              item.s,
              item.p,
              typeof item.r === 'string' ? item.r : '0',
              typeof item.T === 'number' ? item.T : 0,
              typeof item.E === 'number' ? item.E : now,
            );
          }
        } catch {
          // Ignore malformed frame
        }
      });

      ws.on('error', (err) => {
        this.logger.debug(`Binance Futures MarkPrice WS error: ${err.message}`);
      });

      ws.on('close', () => {
        if (this.futuresWs === ws) {
          this.futuresWs = null;
        }
        if (!this.isDestroyed) {
          if (this.futuresReconnectTimer) clearTimeout(this.futuresReconnectTimer);
          this.futuresReconnectTimer = setTimeout(() => {
            this.futuresReconnectTimer = null;
            this.connectFuturesMarkPrice();
          }, 5000);
        }
      });
    } catch (err) {
      this.logger.debug(`Failed to init Binance Futures MarkPrice WS: ${(err as Error).message}`);
    }
  }

  private disconnectFuturesMarkPrice(): void {
    if (this.futuresWs) {
      try {
        this.futuresWs.removeAllListeners();
        this.futuresWs.terminate();
      } catch {
        // Ignore
      }
      this.futuresWs = null;
    }
  }

  /**
   * Đăng ký thêm các cặp (symbol, interval) theo nhu cầu của các Bot đang hoạt động (Demand-Driven).
   * Trả về true nếu tập stream có thay đổi so với trước.
   */
  registerKlineTargets(symbols: string[], intervals: KlineInterval[]): boolean {
    let changed = false;
    for (const rawSym of symbols) {
      const upper = rawSym.trim().toUpperCase();
      if (!upper) continue;
      let set = this.demandKlineTargets.get(upper);
      if (!set) {
        set = new Set<KlineInterval>();
        this.demandKlineTargets.set(upper, set);
      }
      for (const iv of intervals) {
        if ((KLINE_INTERVALS as string[]).includes(iv) && !set.has(iv)) {
          set.add(iv);
          changed = true;
        }
      }
    }
    return changed;
  }

  /**
   * Ghi đè toàn bộ tập (symbol, interval) theo nhu cầu hiện hành của các bot đang bật.
   * Nếu tập stream thay đổi và WS đang kết nối, tự động reconnect + warm-up dữ liệu mới.
   */
  async syncDemandKlineTargets(targets: Map<string, Set<KlineInterval>>): Promise<boolean> {
    this.demandKlineTargets.clear();
    for (const [sym, intervals] of targets.entries()) {
      this.registerKlineTargets([sym], Array.from(intervals));
    }

    const nextStreams = this.buildSubscribedStreams();
    const nextSignature = nextStreams.join('/');
    if (nextSignature === this.activeStreamsSignature) {
      return false;
    }

    // Warm-up nền các cặp mới đăng ký
    const uniqueSymbols = Array.from(this.demandKlineTargets.keys());
    const uniqueIntervals = Array.from(
      new Set(Array.from(this.demandKlineTargets.values()).flatMap((s) => Array.from(s))),
    );
    if (uniqueSymbols.length > 0 && uniqueIntervals.length > 0) {
      void this.klineBackfill.warmUpTargets?.(uniqueSymbols, uniqueIntervals).catch((err) => {
        this.logger.warn(`Demand-driven kline warm-up error: ${(err as Error).message}`);
      });
    }

    if (this.ws && !this.isDestroyed) {
      this.logger.log(
        `Demand-driven kline targets changed (${nextStreams.length} streams). Reconnecting Binance WebSocket...`,
      );
      this.disconnect();
      this.connect();
    }

    return true;
  }

  /**
   * Danh sách combined streams:
   * 1. !miniTicker@arr (1 stream duy nhất cấp giá live toàn sàn ~400 cặp Spot USDT)
   * 2. @trade cho nhóm featured (BTC, ETH, SOL)
   * 3. @kline_<interval> cho hợp nhất (featured + demand-driven bot targets)
   */
  buildSubscribedStreams(): string[] {
    const featuredSymbols = ENV.BINANCE.SYMBOLS.map((s) => s.toLowerCase());
    const intervals = this.klineBackfill.getConfiguredIntervals();
    const streamSet = new Set<string>();

    // 1. Luồng giá live toàn sàn (1 gói/giây, siêu nhẹ)
    streamSet.add('!miniTicker@arr');

    // 2. Luồng @trade, @depth20@1000ms & @kline cho nhóm coin featured (UI sâu)
    for (const sym of featuredSymbols) {
      streamSet.add(`${sym}@trade`);
      streamSet.add(`${sym}@depth20@1000ms`);
      for (const interval of intervals) {
        streamSet.add(`${sym}@kline_${interval}`);
      }
    }

    // 3. Luồng @kline theo nhu cầu các Bot đang bật (Demand-Driven)
    for (const [symUpper, ivSet] of this.demandKlineTargets.entries()) {
      const symLower = symUpper.toLowerCase();
      for (const iv of ivSet) {
        streamSet.add(`${symLower}@kline_${iv}`);
      }
    }

    const streams = Array.from(streamSet);
    if (streams.length > this.MAX_STREAMS_PER_CONNECTION) {
      this.logger.warn(
        `Subscribed stream count (${streams.length}) exceeds Binance limit (${this.MAX_STREAMS_PER_CONNECTION}); truncating to ${this.MAX_STREAMS_PER_CONNECTION}.`,
      );
      return streams.slice(0, this.MAX_STREAMS_PER_CONNECTION);
    }

    return streams;
  }

  /**
   * Khởi tạo kết nối WebSocket tới Binance Combined Stream API
   */
  connect() {
    if (this.isDestroyed) return;

    const isReconnect = this.hasConnectedOnce || this.reconnectAttempts > 0;
    this.connectionStatus = isReconnect ? 'RECONNECTING' : 'CONNECTING';
    this.connectStartedAt = Date.now();

    const streams = this.buildSubscribedStreams();
    this.activeStreamsSignature = streams.join('/');
    const url = `wss://stream.binance.com:9443/stream?streams=${streams.join('/')}`;

    this.logger.log(
      `Connecting to Binance WebSocket (${streams.length} streams: trade + klines [${this.klineBackfill.getConfiguredIntervals().join(', ')}])`,
    );

    try {
      const socket = new WebSocket(url);
      this.ws = socket;

      socket.on('open', () => {
        if (this.ws !== socket) return;
        const shouldBackfillGap = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        this.connectionStatus = 'CONNECTED';
        this.reconnectAttempts = 0;
        this.lastMessageAt = Date.now();
        this.logger.log(
          `Binance WebSocket Connected! Subscribed to [${ENV.BINANCE.SYMBOLS.join(', ')}] × [${this.klineBackfill.getConfiguredIntervals().join(', ')}]`,
        );

        // Nếu vừa kết nối lại sau khi rớt mạng -> vá lỗ hổng nến bị thiếu từ REST
        if (shouldBackfillGap) {
          void this.klineBackfill.backfillGapsAll().catch((err) => {
            this.logger.warn(`Reconnect gap backfill error: ${(err as Error).message}`);
          });
        }
      });

      socket.on('message', (rawData: RawData) => {
        if (this.ws !== socket) return;
        this.lastMessageAt = Date.now();
        this.handleMessage(rawData);
      });

      socket.on('error', (error) => {
        if (this.ws !== socket) return;
        this.logger.warn(`Binance WebSocket error: ${error.message}`);
      });

      socket.on('close', (code, reason) => {
        if (this.ws !== socket) return;
        this.ws = null;
        this.connectionStatus = 'DISCONNECTED';
        this.logger.warn(
          `Binance WebSocket closed (code: ${code}, reason: ${reason.toString() || 'none'}). Reconnecting...`,
        );
        this.scheduleReconnect();
      });

      socket.on('ping', () => {
        if (this.ws !== socket) return;
        this.lastMessageAt = Date.now();
        socket.pong();
      });

      socket.on('pong', () => {
        if (this.ws !== socket) return;
        this.lastMessageAt = Date.now();
      });
    } catch (err) {
      this.logger.error('Error instantiating Binance WebSocket:', err);
      this.scheduleReconnect();
    }
  }

  /**
   * Xử lý gói tin @trade và @kline_<interval> từ Binance Combined Stream
   */
  handleMessage(rawData: RawData) {
    try {
      const parsed = JSON.parse(rawData.toString());
      const data = parsed.data ?? parsed;
      if (!data) return;

      // 0. Luồng giá live toàn sàn (!miniTicker@arr) — mảng các 24hrMiniTicker (1 gói/giây)
      if (Array.isArray(data)) {
        this.miniTickerBatchesReceived += 1;
        const fallbackTs = Date.now();
        for (const item of data) {
          if (!item || !item.s || !item.c || !isValidSpotUsdtSymbol(String(item.s), true)) {
            continue;
          }
          const ts = Number(item.E || fallbackTs);
          this.candleAggregator.updateReferencePrice?.(
            String(item.s),
            String(item.c),
            ts,
            'mini_ticker',
            String(item.v || '0'),
          );
        }
        return;
      }

      // 0.5. Luồng Partial Book Depth (@depth20@1000ms) cho nhóm coin featured
      if (
        typeof parsed.stream === 'string' &&
        parsed.stream.includes('@depth') &&
        Array.isArray(data.bids) &&
        Array.isArray(data.asks)
      ) {
        const symFromStream = parsed.stream.split('@')[0]?.toUpperCase();
        if (symFromStream) {
          const bids = (data.bids as [string, string][]).map(([price, quantity]) => ({
            price: String(price),
            quantity: String(quantity),
          }));
          const asks = (data.asks as [string, string][]).map(([price, quantity]) => ({
            price: String(price),
            quantity: String(quantity),
          }));
          this.candleAggregator.updateExternalDepth?.(symFromStream, bids, asks, Date.now());
        }
        return;
      }

      // 1. Luồng khớp lệnh trực tiếp (@trade)
      if (data.e === 'trade') {
        const tick: MarketTick = {
          symbol: data.s,
          price: data.p,
          quantity: data.q,
          timestamp: data.T || data.E,
          tradeId: data.t?.toString(),
          isBuyerMaker: !!data.m,
        };

        this.ticksReceived += 1;
        this.lastTickTimestamp = tick.timestamp;

        // Gom nến 1s cho UI + kích hoạt listeners (Matching Engine, Centrifugo)
        this.candleAggregator.processTick(tick);

        // Bắn tick vào Apache Kafka (dedicated partition by symbol)
        void this.kafkaService.sendTick(tick);
        return;
      }

      // 2. Luồng nến chính chủ từ Binance (@kline_1m, 5m, 15m, 1h, 1d)
      if (data.e === 'kline' && data.k) {
        const k = data.k;
        const interval = k.i as KlineInterval;
        if (!(KLINE_INTERVALS as string[]).includes(interval)) {
          return;
        }

        this.klinesReceived += 1;

        const candle: Candlestick = {
          symbol: String(k.s).toUpperCase(),
          interval,
          openTime: Number(k.t),
          closeTime: Number(k.T),
          open: String(k.o),
          high: String(k.h),
          low: String(k.l),
          close: String(k.c),
          volume: String(k.v),
          quoteVolume: k.q !== undefined ? String(k.q) : undefined,
          takerBuyVolume: k.V !== undefined ? String(k.V) : undefined,
          takerBuyQuoteVolume: k.Q !== undefined ? String(k.Q) : undefined,
          tradesCount: Number(k.n || 0),
          isClosed: Boolean(k.x),
        };

        // Cập nhật giá tham chiếu mới nhất (tôn trọng Monotonic Timestamp Guard)
        this.candleAggregator.updateReferencePrice?.(
          candle.symbol,
          candle.close,
          Number(data.E || candle.closeTime),
          'kline',
          candle.volume,
        );

        // Cập nhật biểu đồ realtime UI qua Centrifugo (cả nến đang chạy lẫn nến chốt)
        this.candleAggregator.handleExchangeKline(candle);

        // CHỈ đẩy Kafka & lưu trữ lâu dài khi Binance xác nhận nến đã chốt (k.x === true)
        if (candle.isClosed) {
          const latencyMs = Date.now() - candle.closeTime;
          this.closedKlinesReceived += 1;
          this.lastKlineLatencyMs = latencyMs;
          this.totalKlineLatencyMs += latencyMs;

          this.logger.debug(
            `[KlineClosed] ${candle.symbol} ${candle.interval} close=${candle.close} openTime=${candle.openTime} latency=${latencyMs}ms`,
          );

          // Hot path không chặn: đẩy Kafka ngay cho Python worker, ghi RAM + Postgres song song
          void this.kafkaService.sendCandle(candle);
          void this.candleStore.saveClosedCandle(candle);
        }
      }
    } catch (err) {
      this.logger.error('Error parsing Binance stream message:', err);
    }
  }

  /**
   * Lên lịch kết nối lại theo thuật toán Exponential Backoff: min(1000 * 2^attempts, 30000) ms
   */
  private scheduleReconnect() {
    if (this.isDestroyed) return;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }

    this.reconnectAttempts += 1;
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);

    this.logger.log(`Scheduling Binance reconnect attempt #${this.reconnectAttempts} in ${delay}ms...`);

    this.reconnectTimer = setTimeout(() => {
      this.connect();
    }, delay);
  }

  private disconnect() {
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.removeAllListeners();
        // Attach a no-op error listener: calling terminate() while in CONNECTING state
        // asynchronously emits "WebSocket was closed before the connection was established".
        // Without a listener, Node.js throws an uncaught 'error' event and crashes the process.
        socket.on('error', () => undefined);
        socket.terminate();
      } catch (err) {
        this.logger.error('Error during WebSocket disconnect:', err);
      }
    }
  }

  /**
   * Watchdog phát hiện half-open / zombie WebSocket (NAT/ISP/Binance ngắt kết nối ngầm không bắn event close).
   * - Nếu idle >= 20s: chủ động gửi WS ping để thăm dò.
   * - Nếu idle >= 45s (hoặc handshake treo >= 30s): cưỡng chế terminate() và reconnect + backfill gap.
   */
  private startWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
    }
    this.watchdogTimer = setInterval(() => {
      this.checkConnectionHealth();
    }, this.WATCHDOG_INTERVAL_MS);
    this.watchdogTimer.unref?.();
  }

  checkConnectionHealth(now = Date.now()) {
    if (this.isDestroyed || !this.ws) return;

    if (this.connectionStatus === 'CONNECTED') {
      const idleMs = now - (this.lastMessageAt ?? this.connectStartedAt ?? now);
      if (idleMs >= this.STALE_TIMEOUT_MS) {
        this.staleReconnectCount += 1;
        this.logger.warn(
          `Binance WebSocket stale for ${Math.round(idleMs / 1000)}s (no messages/pongs). Forcing reconnect (#${this.staleReconnectCount})...`,
        );
        this.connectionStatus = 'DISCONNECTED';
        this.disconnect();
        this.scheduleReconnect();
        return;
      }
      if (idleMs >= this.PING_IDLE_THRESHOLD_MS) {
        try {
          this.ws.ping();
        } catch (err) {
          this.logger.warn(`Binance WebSocket ping failed: ${(err as Error).message}`);
        }
      }
      return;
    }

    if (this.connectionStatus === 'CONNECTING' || this.connectionStatus === 'RECONNECTING') {
      const connectingMs = now - (this.connectStartedAt ?? now);
      if (connectingMs >= this.CONNECT_TIMEOUT_MS) {
        this.staleReconnectCount += 1;
        this.logger.warn(
          `Binance WebSocket handshake timed out after ${Math.round(connectingMs / 1000)}s. Forcing reconnect (#${this.staleReconnectCount})...`,
        );
        this.connectionStatus = 'DISCONNECTED';
        this.disconnect();
        this.scheduleReconnect();
      }
    }
  }

  /**
   * Lấy trạng thái hoạt động & thống kê độ trễ kline của Ingestion Service
   */
  getStatus() {
    return {
      status: this.connectionStatus,
      reconnectAttempts: this.reconnectAttempts,
      staleReconnectCount: this.staleReconnectCount,
      totalTicksReceived: this.ticksReceived,
      totalMiniTickerBatchesReceived: this.miniTickerBatchesReceived,
      totalKlinesReceived: this.klinesReceived,
      totalClosedKlinesReceived: this.closedKlinesReceived,
      lastKlineLatencyMs: this.lastKlineLatencyMs,
      avgKlineLatencyMs:
        this.closedKlinesReceived > 0 ? Math.round(this.totalKlineLatencyMs / this.closedKlinesReceived) : null,
      lastTickTimestamp: this.lastTickTimestamp,
      lastTickTime: this.lastTickTimestamp ? new Date(this.lastTickTimestamp).toISOString() : null,
      lastMessageTime: this.lastMessageAt ? new Date(this.lastMessageAt).toISOString() : null,
      subscribedSymbols: ENV.BINANCE.SYMBOLS,
      subscribedIntervals: this.klineBackfill.getConfiguredIntervals(),
      demandKlineTargetsCount: this.demandKlineTargets.size,
      totalSubscribedStreams: this.buildSubscribedStreams().length,
    };
  }
}
