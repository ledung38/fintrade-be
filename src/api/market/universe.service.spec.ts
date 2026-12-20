import { MarketModeEnum } from 'src/constant/trading.enum';
import { UniverseSnapshot } from 'src/entities/universe-snapshot.entity';
import { CandleAggregatorService } from './candle-aggregator.service';
import { extractDecimalsFromStep, isValidSpotUsdtSymbol, UniverseService } from './universe.service';

describe('UniverseService (Dynamic Spot USDT Registry & TOP10..TOP100)', () => {
  let service: UniverseService;
  let mockSnapshotRepo: any;
  let mockBinanceRest: any;
  let candleAggregator: CandleAggregatorService;

  beforeEach(() => {
    mockSnapshotRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation((data) => ({ ...data })),
      save: jest.fn().mockImplementation((entity) => Promise.resolve(entity)),
    };

    mockBinanceRest = {
      fetchExchangeInfo: jest.fn().mockResolvedValue([]),
      fetch24hrTickers: jest.fn().mockResolvedValue([]),
      fetchKlines: jest.fn().mockResolvedValue([]),
    };

    candleAggregator = new CandleAggregatorService();

    service = new UniverseService(mockSnapshotRepo, mockBinanceRest, candleAggregator);
  });

  describe('Symbol filtering & decimal extraction', () => {
    it('should accept valid Spot USDT altcoins and reject stablecoins/fiat/non-USDT pairs', () => {
      expect(isValidSpotUsdtSymbol('BTCUSDT')).toBe(true);
      expect(isValidSpotUsdtSymbol('zecusdt')).toBe(true);
      expect(isValidSpotUsdtSymbol('1000PEPEUSDT')).toBe(true);

      // Stablecoins & Fiat pairs must be excluded (aligned 1:1 with BQSim)
      expect(isValidSpotUsdtSymbol('USDCUSDT')).toBe(false);
      expect(isValidSpotUsdtSymbol('FDUSDUSDT')).toBe(false);
      expect(isValidSpotUsdtSymbol('TUSDUSDT')).toBe(false);
      expect(isValidSpotUsdtSymbol('USDTTRY')).toBe(false);
      expect(isValidSpotUsdtSymbol('USDTBRL')).toBe(false);
      expect(isValidSpotUsdtSymbol('EURUSDT')).toBe(false);
      expect(isValidSpotUsdtSymbol('BTCETH')).toBe(false);
      expect(isValidSpotUsdtSymbol('USDT')).toBe(false);
      expect(isValidSpotUsdtSymbol('')).toBe(false);
    });

    it('should extract decimals accurately from Binance tickSize / stepSize filters', () => {
      expect(extractDecimalsFromStep('0.01000000', 4)).toBe(2);
      expect(extractDecimalsFromStep('0.00001000', 4)).toBe(5);
      expect(extractDecimalsFromStep('1.00000000', 4)).toBe(0);
      expect(extractDecimalsFromStep(undefined, 4)).toBe(4);
    });

    it('should parse /exchangeInfo into valid MarketSymbolInfo list and sync to CandleAggregator', async () => {
      mockBinanceRest.fetchExchangeInfo.mockResolvedValue([
        {
          symbol: 'BTCUSDT',
          status: 'TRADING',
          baseAsset: 'BTC',
          quoteAsset: 'USDT',
          isSpotTradingAllowed: true,
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.01000000' },
            { filterType: 'LOT_SIZE', stepSize: '0.00001000' },
          ],
        },
        {
          symbol: 'ZECUSDT',
          status: 'TRADING',
          baseAsset: 'ZEC',
          quoteAsset: 'USDT',
          isSpotTradingAllowed: true,
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.01000000' },
            { filterType: 'LOT_SIZE', stepSize: '0.00100000' },
          ],
        },
        {
          symbol: 'FDUSDUSDT',
          status: 'TRADING',
          baseAsset: 'FDUSD',
          quoteAsset: 'USDT',
          isSpotTradingAllowed: true,
        },
        {
          symbol: 'DELISTEDUSDT',
          status: 'BREAK',
          baseAsset: 'DELISTED',
          quoteAsset: 'USDT',
          isSpotTradingAllowed: true,
        },
      ]);

      const synced = await service.syncExchangeSymbols();
      expect(synced.map((s) => s.symbol)).toEqual(['BTCUSDT', 'ZECUSDT']);
      expect(candleAggregator.getSymbolInfo('ZECUSDT')).toEqual({
        symbol: 'ZECUSDT',
        baseCurrency: 'ZEC',
        quoteCurrency: 'USDT',
        priceDecimals: 2,
        quantityDecimals: 3,
      });
    });
  });

  describe('computeUniverseTiers (BigNumber 20d ADV ranking)', () => {
    it('should filter by minAdv * 20, exclude stablecoins, sort descending, and slice TOP tiers', () => {
      const volMap = new Map<string, string>();
      // 12 valid symbols above threshold (minAdv 1e6 * 20 = 20,000,000)
      for (let i = 1; i <= 12; i++) {
        volMap.set(`COIN${i}USDT`, String(20_000_000 + i * 1_000_000));
      }
      // Below threshold -> must be excluded
      volMap.set('LOWVOLUSDT', '19999999.99999999');
      // Stablecoin with huge volume -> must be excluded
      volMap.set('FDUSDUSDT', '999999999999.00000000');

      const tiers = service.computeUniverseTiers(volMap, '1000000', 20);

      expect(tiers.ALL).toHaveLength(12);
      expect(tiers.ALL[0]).toBe('COIN12USDT');
      expect(tiers.ALL[11]).toBe('COIN1USDT');
      expect(tiers.ALL).not.toContain('LOWVOLUSDT');
      expect(tiers.ALL).not.toContain('FDUSDUSDT');

      expect(tiers.TOP10).toHaveLength(10);
      expect(tiers.TOP10[0]).toBe('COIN12USDT');
      expect(tiers.TOP10[9]).toBe('COIN3USDT');

      expect(tiers.TOP30).toHaveLength(12);
    });
  });

  describe('refreshDailyUniverses & getUniverse', () => {
    it('should compute 20d quoteVolume from closed 1d klines, persist all 6 tiers, and serve from RAM cache', async () => {
      mockBinanceRest.fetch24hrTickers.mockResolvedValue([
        { symbol: 'BTCUSDT', lastPrice: '95000', volume: '1000', quoteVolume: '95000000' },
        { symbol: 'ZECUSDT', lastPrice: '50', volume: '500000', quoteVolume: '25000000' },
        { symbol: 'USDCUSDT', lastPrice: '1', volume: '500000000', quoteVolume: '500000000' },
        { symbol: 'TINYUSDT', lastPrice: '0.1', volume: '1000', quoteVolume: '100' },
      ]);

      mockBinanceRest.fetchKlines.mockImplementation(async ({ symbol }) => {
        if (symbol === 'BTCUSDT') {
          return Array.from({ length: 20 }, (_, i) => ({
            symbol,
            interval: '1d',
            openTime: i * 86400_000,
            closeTime: (i + 1) * 86400_000 - 1,
            open: '95000',
            high: '96000',
            low: '94000',
            close: '95000',
            volume: '1000',
            quoteVolume: '50000000', // 20 * 50M = 1B
            tradesCount: 1000,
            isClosed: true,
          }));
        }
        if (symbol === 'ZECUSDT') {
          return Array.from({ length: 20 }, (_, i) => ({
            symbol,
            interval: '1d',
            openTime: i * 86400_000,
            closeTime: (i + 1) * 86400_000 - 1,
            open: '50',
            high: '52',
            low: '49',
            close: '50',
            volume: '40000',
            quoteVolume: '2000000', // 20 * 2M = 40M > 20M
            tradesCount: 500,
            isClosed: true,
          }));
        }
        return [
          {
            symbol,
            interval: '1d',
            openTime: 0,
            closeTime: 86399_999,
            open: '0.1',
            high: '0.1',
            low: '0.1',
            close: '0.1',
            volume: '1000',
            quoteVolume: '100',
            tradesCount: 10,
            isClosed: true,
          },
        ];
      });

      const tiers = await service.refreshDailyUniverses('2026-12-04', MarketModeEnum.SPOT);

      expect(tiers.ALL).toEqual(['BTCUSDT', 'ZECUSDT']);
      expect(tiers.TOP30).toEqual(['BTCUSDT', 'ZECUSDT']);
      // 6 tiers saved: ALL, TOP10, TOP20, TOP30, TOP50, TOP100
      expect(mockSnapshotRepo.save).toHaveBeenCalledTimes(6);

      // Should read directly from RAM cache without hitting DB
      mockSnapshotRepo.findOne.mockClear();
      const top30 = await service.getUniverse('top30', MarketModeEnum.SPOT);
      expect(top30).toEqual(
        expect.objectContaining({
          universeName: 'TOP30',
          snapshotDate: '2026-12-04',
          count: 2,
          symbols: ['BTCUSDT', 'ZECUSDT'],
        }),
      );
      expect(mockSnapshotRepo.findOne).not.toHaveBeenCalled();

      // Unknown tier returns null
      expect(await service.getUniverse('TOP999')).toBeNull();
    });

    it('should query DB when specific historical snapshotDate is requested', async () => {
      const historicalRow = {
        universeName: 'TOP10',
        snapshotDate: '2026-12-01',
        marketMode: MarketModeEnum.SPOT,
        symbols: ['BTCUSDT', 'ETHUSDT'],
        minAdv: '1000000.00000000',
      } as UniverseSnapshot;
      mockSnapshotRepo.findOne.mockResolvedValue(historicalRow);

      const res = await service.getUniverse('TOP10', MarketModeEnum.SPOT, '2026-12-01');
      expect(res?.symbols).toEqual(['BTCUSDT', 'ETHUSDT']);
      expect(mockSnapshotRepo.findOne).toHaveBeenCalledWith({
        where: {
          universeName: 'TOP10',
          marketMode: MarketModeEnum.SPOT,
          snapshotDate: '2026-12-01',
        },
      });
    });
  });
});
