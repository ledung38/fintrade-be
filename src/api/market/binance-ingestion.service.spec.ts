import { EventEmitter } from 'events';
import { BinanceIngestionService } from './binance-ingestion.service';

describe('BinanceIngestionService (@trade & @kline_<interval> Combined Stream)', () => {
  let service: BinanceIngestionService;
  let mockAggregator: any;
  let mockStore: any;
  let mockBackfill: any;
  let mockKafka: any;

  beforeEach(() => {
    mockAggregator = {
      processTick: jest.fn().mockReturnValue({ updatedCandles: [], closedCandles: [] }),
      handleExchangeKline: jest.fn(),
      updateReferencePrice: jest.fn().mockReturnValue(true),
      updateExternalDepth: jest.fn(),
    };
    mockStore = {
      saveClosedCandle: jest.fn().mockResolvedValue(true),
    };
    mockBackfill = {
      getConfiguredIntervals: jest.fn().mockReturnValue(['1m', '5m', '15m', '1h', '1d']),
      backfillGapsAll: jest.fn().mockResolvedValue(0),
      warmUpTargets: jest.fn().mockResolvedValue(0),
    };
    mockKafka = {
      sendTick: jest.fn().mockResolvedValue(undefined),
      sendCandle: jest.fn().mockResolvedValue(undefined),
    };

    service = new BinanceIngestionService(mockAggregator, mockStore, mockBackfill, mockKafka);
  });

  it('should subscribe to !miniTicker@arr, @trade, and all configured @kline intervals for each symbol', () => {
    const streams = service.buildSubscribedStreams();
    expect(streams).toContain('!miniTicker@arr');
    expect(streams).toContain('btcusdt@trade');
    expect(streams).toContain('btcusdt@depth20@1000ms');
    expect(streams).toContain('btcusdt@kline_1m');
    expect(streams).toContain('btcusdt@kline_5m');
    expect(streams).toContain('btcusdt@kline_15m');
    expect(streams).toContain('btcusdt@kline_1h');
    expect(streams).toContain('btcusdt@kline_1d');
  });

  it('should support demand-driven kline target registration without duplicate streams', () => {
    const changed = service.registerKlineTargets(['ZECUSDT', 'AVAXUSDT'], ['1h', '4h']);
    expect(changed).toBe(true);
    const streams = service.buildSubscribedStreams();
    expect(streams).toContain('zecusdt@kline_1h');
    expect(streams).toContain('zecusdt@kline_4h');
    expect(streams).toContain('avaxusdt@kline_1h');
    expect(streams).not.toContain('zecusdt@trade');
    // Re-registering same targets returns false
    expect(service.registerKlineTargets(['zecusdt'], ['1h'])).toBe(false);
  });

  it('should parse !miniTicker@arr payload and update reference prices only for valid Spot USDT symbols', () => {
    const ts = Date.now();
    const msg = JSON.stringify({
      stream: '!miniTicker@arr',
      data: [
        { e: '24hrMiniTicker', E: ts, s: 'ZECUSDT', c: '48.25', v: '12345' },
        { e: '24hrMiniTicker', E: ts, s: 'USDCUSDT', c: '1.0001', v: '999999' },
        { e: '24hrMiniTicker', E: ts, s: 'USDTTRY', c: '34.50', v: '999999' },
      ],
    });

    service.handleMessage(Buffer.from(msg));

    expect(mockAggregator.updateReferencePrice).toHaveBeenCalledTimes(1);
    expect(mockAggregator.updateReferencePrice).toHaveBeenCalledWith('ZECUSDT', '48.25', ts, 'mini_ticker', '12345');
    expect(service.getStatus().totalMiniTickerBatchesReceived).toBe(1);
  });

  it('should parse @depth20@1000ms payload and update external L2 depth snapshot', () => {
    const msg = JSON.stringify({
      stream: 'btcusdt@depth20@1000ms',
      data: {
        lastUpdateId: 123456,
        bids: [['95000.00', '1.25']],
        asks: [['95010.00', '2.50']],
      },
    });

    service.handleMessage(Buffer.from(msg));

    expect(mockAggregator.updateExternalDepth).toHaveBeenCalledWith(
      'BTCUSDT',
      [{ price: '95000.00', quantity: '1.25' }],
      [{ price: '95010.00', quantity: '2.50' }],
      expect.any(Number),
    );
  });

  it('should ignore Kafka/DB persistence when kline is still open (k.x = false)', () => {
    const msg = JSON.stringify({
      stream: 'btcusdt@kline_5m',
      data: {
        e: 'kline',
        k: {
          t: 1700000100000,
          T: 1700000399999,
          s: 'BTCUSDT',
          i: '5m',
          o: '65000.00',
          h: '65100.00',
          l: '64900.00',
          c: '65050.00',
          v: '12.34',
          n: 120,
          x: false,
        },
      },
    });

    service.handleMessage(Buffer.from(msg));

    expect(mockAggregator.handleExchangeKline).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: 'BTCUSDT', interval: '5m', isClosed: false }),
    );
    expect(mockKafka.sendCandle).not.toHaveBeenCalled();
    expect(mockStore.saveClosedCandle).not.toHaveBeenCalled();
  });

  it('should publish to Kafka, persist to CandleStore, and record latency when kline closes (k.x = true)', () => {
    const closeTime = Date.now() - 450;
    const msg = JSON.stringify({
      stream: 'btcusdt@kline_5m',
      data: {
        e: 'kline',
        k: {
          t: closeTime - 299_999,
          T: closeTime,
          s: 'BTCUSDT',
          i: '5m',
          o: '65000.00',
          h: '65200.00',
          l: '64950.00',
          c: '65180.00',
          v: '55.00',
          q: '3584900.00',
          V: '33.00',
          Q: '2150940.00',
          n: 300,
          x: true,
        },
      },
    });

    service.handleMessage(Buffer.from(msg));

    expect(mockKafka.sendCandle).toHaveBeenCalledWith(
      expect.objectContaining({
        symbol: 'BTCUSDT',
        interval: '5m',
        close: '65180.00',
        quoteVolume: '3584900.00',
        takerBuyVolume: '33.00',
        takerBuyQuoteVolume: '2150940.00',
        isClosed: true,
      }),
    );
    expect(mockStore.saveClosedCandle).toHaveBeenCalledTimes(1);

    const status = service.getStatus();
    expect(status.totalClosedKlinesReceived).toBe(1);
    expect(status.lastKlineLatencyMs).toBeGreaterThanOrEqual(400);
  });

  it('should not throw unhandled error event when disconnecting a CONNECTING WebSocket', () => {
    const fakeWs = new EventEmitter() as EventEmitter & { terminate: jest.Mock };
    fakeWs.terminate = jest.fn(() => {
      // Simulate ws library emitting error when terminate() is called before handshake finishes
      fakeWs.emit('error', new Error('WebSocket was closed before the connection was established'));
    });

    (service as any).ws = fakeWs;

    expect(() => (service as any).disconnect()).not.toThrow();
    expect(fakeWs.terminate).toHaveBeenCalledTimes(1);
    expect((service as any).ws).toBeNull();
  });

  it('should force reconnect when CONNECTED WebSocket goes stale (half-open TCP)', () => {
    const fakeWs = new EventEmitter() as EventEmitter & { terminate: jest.Mock; ping: jest.Mock };
    fakeWs.terminate = jest.fn();
    fakeWs.ping = jest.fn();

    const now = 1_800_000_000_000;
    (service as any).ws = fakeWs;
    (service as any).connectionStatus = 'CONNECTED';
    (service as any).lastMessageAt = now - 50_000;
    const scheduleSpy = jest.spyOn(service as any, 'scheduleReconnect').mockImplementation(() => undefined);

    service.checkConnectionHealth(now);

    expect(fakeWs.terminate).toHaveBeenCalledTimes(1);
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
    expect(service.getStatus().staleReconnectCount).toBe(1);
    expect(service.getStatus().status).toBe('DISCONNECTED');
  });

  it('should send ping when CONNECTED WebSocket is idle between 20s and 45s without reconnecting', () => {
    const fakeWs = new EventEmitter() as EventEmitter & { terminate: jest.Mock; ping: jest.Mock };
    fakeWs.terminate = jest.fn();
    fakeWs.ping = jest.fn();

    const now = 1_800_000_000_000;
    (service as any).ws = fakeWs;
    (service as any).connectionStatus = 'CONNECTED';
    (service as any).lastMessageAt = now - 25_000;
    const scheduleSpy = jest.spyOn(service as any, 'scheduleReconnect').mockImplementation(() => undefined);

    service.checkConnectionHealth(now);

    expect(fakeWs.ping).toHaveBeenCalledTimes(1);
    expect(fakeWs.terminate).not.toHaveBeenCalled();
    expect(scheduleSpy).not.toHaveBeenCalled();
  });

  it('should force reconnect when WebSocket handshake hangs for >= 30s', () => {
    const fakeWs = new EventEmitter() as EventEmitter & { terminate: jest.Mock };
    fakeWs.terminate = jest.fn();

    const now = 1_800_000_000_000;
    (service as any).ws = fakeWs;
    (service as any).connectionStatus = 'CONNECTING';
    (service as any).connectStartedAt = now - 35_000;
    const scheduleSpy = jest.spyOn(service as any, 'scheduleReconnect').mockImplementation(() => undefined);

    service.checkConnectionHealth(now);

    expect(fakeWs.terminate).toHaveBeenCalledTimes(1);
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
    expect(service.getStatus().staleReconnectCount).toBe(1);
  });
});
