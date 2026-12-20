import {
  BotTypeEnum,
  MarginModeEnum,
  MarketModeEnum,
  OrderSideEnum,
  OrderTypeEnum,
  PositionSideEnum,
} from 'src/constant/trading.enum';
import { BotConfig } from 'src/entities/bot-config.entity';
import { BotPosition } from 'src/entities/bot-position.entity';
import { TargetPortfolioPayload } from './bot.interface';
import { PortfolioRebalancerService } from './portfolio-rebalancer.service';

describe('PortfolioRebalancerService (Multi-Asset Portfolio Engine)', () => {
  let service: PortfolioRebalancerService;
  let mockBotConfigRepo: any;
  let mockBotPositionRepo: any;
  let mockOrderService: any;
  let mockCandleAggregator: any;
  let mockUniverseService: any;
  let mockBinanceIngestion: any;

  // In-memory store mô phỏng bảng bot_position để test cô lập theo botId
  let positionsDb: BotPosition[];

  const makeBot = (overrides: Partial<BotConfig> = {}): BotConfig =>
    ({
      id: 11,
      userId: 100,
      name: 'Combo Spot TOP30 1h',
      botType: BotTypeEnum.PORTFOLIO_REBALANCE,
      symbol: 'TOP30',
      marketMode: MarketModeEnum.SPOT,
      leverage: 1,
      isActive: true,
      parameters: {
        strategyCode: 'combo_spot_v1',
        universe: 'TOP30',
        candleInterval: '1h',
        budgetUsdt: '10000.00000000',
        minNotionalUsdt: '10.00000000',
        turnoverDeadbandPct: '0.02',
      },
      ...overrides,
    }) as unknown as BotConfig;

  const makePayload = (overrides: Partial<TargetPortfolioPayload> = {}): TargetPortfolioPayload => {
    const now = Date.now();
    return {
      rebalanceId: `combo_spot_v1:TOP30:1h:${now - 3600_000}`,
      strategyCode: 'combo_spot_v1',
      mode: 'SPOT_LONG_ONLY',
      universe: 'TOP30',
      interval: '1h',
      candleOpenTime: now - 3600_000,
      candleCloseTime: now - 1000,
      allocations: [
        { symbol: 'BTCUSDT', weight: '0.50000000', refPrice: '100000.00' },
        { symbol: 'ZECUSDT', weight: '0.50000000', refPrice: '50.00' },
      ],
      generatedAt: now - 500,
      ...overrides,
    };
  };

  beforeEach(() => {
    positionsDb = [];

    mockBotConfigRepo = {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      increment: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    mockBotPositionRepo = {
      find: jest.fn().mockImplementation(async ({ where }) => {
        return positionsDb.filter(
          (p) =>
            p.botId === where.botId &&
            (!where.marketMode || p.marketMode === where.marketMode) &&
            (!where.positionSide || p.positionSide === where.positionSide),
        );
      }),
      findOne: jest.fn().mockImplementation(async ({ where }) => {
        return (
          positionsDb.find(
            (p) =>
              p.botId === where.botId &&
              p.symbol === where.symbol &&
              p.marketMode === where.marketMode &&
              p.positionSide === where.positionSide,
          ) || null
        );
      }),
      create: jest.fn().mockImplementation((data) => ({
        id: positionsDb.length + 1,
        updatedAt: new Date(),
        ...data,
      })),
      save: jest.fn().mockImplementation(async (entity) => {
        const idx = positionsDb.findIndex(
          (p) =>
            p.botId === entity.botId &&
            p.symbol === entity.symbol &&
            p.marketMode === entity.marketMode &&
            p.positionSide === entity.positionSide,
        );
        if (idx >= 0) {
          positionsDb[idx] = { ...entity };
        } else {
          positionsDb.push({ ...entity });
        }
        return entity;
      }),
    };

    const priceBook: Record<string, string> = {
      BTCUSDT: '100000.00',
      ETHUSDT: '2000.00',
      SOLUSDT: '200.00',
      ZECUSDT: '50.00',
    };

    mockOrderService = {
      createOrder: jest.fn().mockImplementation(async (_uid, _idemKey, dto) => ({
        order: {
          id: Math.floor(Math.random() * 10000),
          symbol: dto.symbol,
          side: dto.side,
          price: priceBook[dto.symbol] || '100.00',
          quantity: dto.quantity,
        },
        idempotentReplay: false,
      })),
    };

    mockCandleAggregator = {
      getLatestPrice: jest.fn().mockImplementation((sym: string) => {
        const px = priceBook[sym.toUpperCase()];
        return px ? { symbol: sym.toUpperCase(), price: px, timestamp: Date.now() } : null;
      }),
      getSymbolInfo: jest.fn().mockImplementation((sym: string) => ({
        symbol: sym.toUpperCase(),
        baseCurrency: sym.replace('USDT', ''),
        quoteCurrency: 'USDT',
        priceDecimals: 2,
        quantityDecimals: sym === 'BTCUSDT' ? 5 : 3,
      })),
      getSupportedSymbols: jest
        .fn()
        .mockReturnValue([
          { symbol: 'BTCUSDT', baseCurrency: 'BTC', quoteCurrency: 'USDT', priceDecimals: 2, quantityDecimals: 5 },
        ]),
    };

    mockUniverseService = {
      getUniverse: jest.fn().mockResolvedValue({
        universeName: 'TOP30',
        snapshotDate: '2026-12-04',
        marketMode: MarketModeEnum.SPOT,
        minAdv: '1000000.00000000',
        count: 3,
        symbols: ['BTCUSDT', 'ETHUSDT', 'ZECUSDT'],
      }),
    };

    mockBinanceIngestion = {
      syncDemandKlineTargets: jest.fn().mockResolvedValue(true),
    };

    service = new PortfolioRebalancerService(
      mockBotConfigRepo,
      mockBotPositionRepo,
      mockOrderService,
      mockCandleAggregator,
      mockUniverseService,
      mockBinanceIngestion,
    );
  });

  describe('Payload validation & DLQ routing', () => {
    it('should NACK malformed payload to DLQ', async () => {
      expect(await service.handleRebalance({ invalid: true })).toBe('NACK');
      expect(await service.handleRebalance(null)).toBe('NACK');
    });

    it('should NACK SPOT_LONG_ONLY payload with negative weight or sum(weight) > 1', async () => {
      const negativeWeight = makePayload({
        allocations: [{ symbol: 'BTCUSDT', weight: '-0.20', refPrice: '100000' }],
      });
      expect(await service.handleRebalance(negativeWeight)).toBe('NACK');

      const overWeight = makePayload({
        allocations: [
          { symbol: 'BTCUSDT', weight: '0.70', refPrice: '100000' },
          { symbol: 'ETHUSDT', weight: '0.50', refPrice: '2000' },
        ],
      });
      expect(await service.handleRebalance(overWeight)).toBe('NACK');
    });
  });

  describe('Demand-Driven @kline subscription lifecycle', () => {
    it('should sync demand-driven kline targets when starting and stopping a portfolio bot', async () => {
      await service.startBot(makeBot());

      expect(mockBinanceIngestion.syncDemandKlineTargets).toHaveBeenCalledTimes(1);
      const passedMap = mockBinanceIngestion.syncDemandKlineTargets.mock.calls[0][0] as Map<string, Set<string>>;
      expect(Array.from(passedMap.keys())).toEqual(['BTCUSDT', 'ETHUSDT', 'ZECUSDT']);
      expect(passedMap.get('ZECUSDT')?.has('1h')).toBe(true);

      await service.stopBot(11);
      expect(mockBinanceIngestion.syncDemandKlineTargets).toHaveBeenCalledTimes(2);
      const clearedMap = mockBinanceIngestion.syncDemandKlineTargets.mock.calls[1][0] as Map<string, Set<string>>;
      expect(clearedMap.size).toBe(0);
    });
  });

  describe('Sell-First -> Buy-After & Full Exit of Dropped Coins', () => {
    it('should liquidate dropped coin (ETHUSDT) FIRST, then buy new target coins (BTCUSDT, ZECUSDT)', async () => {
      // Bot #11 đang nắm 2.0 ETH ($4,000) và 0.02 BTC ($2,000)
      positionsDb.push(
        {
          id: 1,
          botId: 11,
          symbol: 'ETHUSDT',
          marketMode: MarketModeEnum.SPOT,
          positionSide: PositionSideEnum.LONG,
          quantity: '2.00000000',
          avgEntryPrice: '1900.00000000',
          leverage: 1,
          marginMode: MarginModeEnum.ISOLATED,
          isolatedMargin: '0.00000000',
          liquidationPrice: null,
          unrealizedPnl: '0.00000000',
          updatedAt: new Date(),
        } as BotPosition,
        {
          id: 2,
          botId: 11,
          symbol: 'BTCUSDT',
          marketMode: MarketModeEnum.SPOT,
          positionSide: PositionSideEnum.LONG,
          quantity: '0.02000000',
          avgEntryPrice: '90000.00000000',
          leverage: 1,
          marginMode: MarginModeEnum.ISOLATED,
          isolatedMargin: '0.00000000',
          liquidationPrice: null,
          unrealizedPnl: '0.00000000',
          updatedAt: new Date(),
        } as BotPosition,
      );

      await service.startBot(makeBot());

      // Target mới: 50% BTC ($5,000 -> mua thêm 0.03 BTC), 50% ZEC ($5,000 -> mua mới 100 ZEC), ETH bị loại (0% -> bán hết 2.0 ETH)
      const res = await service.handleRebalance(makePayload());
      expect(res).toBe('ACK');

      expect(mockOrderService.createOrder).toHaveBeenCalledTimes(3);

      // Lệnh #1 BẮT BUỘC phải là SELL ETHUSDT (Sell-First!)
      const call0 = mockOrderService.createOrder.mock.calls[0];
      expect(call0[1].length).toBeLessThanOrEqual(64);
      expect(call0[2]).toEqual({
        symbol: 'ETHUSDT',
        side: OrderSideEnum.SELL,
        type: OrderTypeEnum.MARKET,
        quantity: '2.00000000',
        botId: 11,
      });

      // Lệnh #2 và #3 là BUY BTCUSDT (+0.03) và BUY ZECUSDT (+100)
      const buyCalls = mockOrderService.createOrder.mock.calls.slice(1).map((c) => c[2]);
      expect(buyCalls).toEqual(
        expect.arrayContaining([
          {
            symbol: 'BTCUSDT',
            side: OrderSideEnum.BUY,
            type: OrderTypeEnum.MARKET,
            quantity: '0.03000000',
            botId: 11,
          },
          {
            symbol: 'ZECUSDT',
            side: OrderSideEnum.BUY,
            type: OrderTypeEnum.MARKET,
            quantity: '100.00000000',
            botId: 11,
          },
        ]),
      );

      // Kiểm tra bot_position sau rebalance: ETH = 0, BTC = 0.05 (avgEntry = (0.02*90000 + 0.03*100000)/0.05 = 96000), ZEC = 100 @ 50
      const ethPos = positionsDb.find((p) => p.symbol === 'ETHUSDT');
      const btcPos = positionsDb.find((p) => p.symbol === 'BTCUSDT');
      const zecPos = positionsDb.find((p) => p.symbol === 'ZECUSDT');
      expect(ethPos?.quantity).toBe('0.00000000');
      expect(btcPos?.quantity).toBe('0.05000000');
      expect(btcPos?.avgEntryPrice).toBe('96000.00000000');
      expect(zecPos?.quantity).toBe('100.00000000');
      expect(zecPos?.avgEntryPrice).toBe('50.00000000');
    });

    it('should liquidate 100% positions to cash when allocations is empty []', async () => {
      positionsDb.push({
        id: 1,
        botId: 11,
        symbol: 'SOLUSDT',
        marketMode: MarketModeEnum.SPOT,
        positionSide: PositionSideEnum.LONG,
        quantity: '5.00000000',
        avgEntryPrice: '180.00000000',
        leverage: 1,
        marginMode: MarginModeEnum.ISOLATED,
        isolatedMargin: '0.00000000',
        liquidationPrice: null,
        unrealizedPnl: '0.00000000',
        updatedAt: new Date(),
      } as BotPosition);

      await service.startBot(makeBot());
      await service.handleRebalance(makePayload({ allocations: [] }));

      expect(mockOrderService.createOrder).toHaveBeenCalledTimes(1);
      expect(mockOrderService.createOrder.mock.calls[0][2]).toEqual({
        symbol: 'SOLUSDT',
        side: OrderSideEnum.SELL,
        type: OrderTypeEnum.MARKET,
        quantity: '5.00000000',
        botId: 11,
      });
      expect(positionsDb[0].quantity).toBe('0.00000000');
    });
  });

  describe('Guards: Deadband, Min Notional, Staleness, Dedup & Per-Bot Isolation', () => {
    it('should skip minor weight changes inside turnover deadband (2% of 10,000 = $200)', async () => {
      // Đang nắm 0.049 BTC = $4,900; Target 50% = $5,000 -> chênh $100 (< $200 deadband) -> BỎ QUA
      positionsDb.push({
        id: 1,
        botId: 11,
        symbol: 'BTCUSDT',
        marketMode: MarketModeEnum.SPOT,
        positionSide: PositionSideEnum.LONG,
        quantity: '0.04900000',
        avgEntryPrice: '100000.00000000',
        leverage: 1,
        marginMode: MarginModeEnum.ISOLATED,
        isolatedMargin: '0.00000000',
        liquidationPrice: null,
        unrealizedPnl: '0.00000000',
        updatedAt: new Date(),
      } as BotPosition);

      await service.startBot(makeBot());
      await service.handleRebalance(
        makePayload({
          allocations: [{ symbol: 'BTCUSDT', weight: '0.50000000', refPrice: '100000.00' }],
        }),
      );

      expect(mockOrderService.createOrder).not.toHaveBeenCalled();
      expect(service.getStatus().totalSkippedDeadband).toBe(1);
    });

    it('should ignore stale rebalance signals exceeding maxStalenessMs', async () => {
      await service.startBot(
        makeBot({
          parameters: {
            strategyCode: 'combo_spot_v1',
            universe: 'TOP30',
            candleInterval: '1h',
            budgetUsdt: '10000.00000000',
            maxStalenessMs: 5000,
          },
        }),
      );

      const stalePayload = makePayload({
        candleCloseTime: Date.now() - 30_000,
      });

      const res = await service.handleRebalance(stalePayload);
      expect(res).toBe('ACK');
      expect(mockOrderService.createOrder).not.toHaveBeenCalled();
      expect(service.getStatus().totalSkippedStale).toBe(1);
    });

    it('should isolate Bot #11 positions from Bot #22 on the same userId', async () => {
      // Cùng userId=100: Bot #11 giữ 1 ETH, Bot #22 giữ 3 ETH
      positionsDb.push(
        {
          id: 1,
          botId: 11,
          symbol: 'ETHUSDT',
          marketMode: MarketModeEnum.SPOT,
          positionSide: PositionSideEnum.LONG,
          quantity: '1.00000000',
          avgEntryPrice: '2000.00000000',
          leverage: 1,
          marginMode: MarginModeEnum.ISOLATED,
          isolatedMargin: '0.00000000',
          liquidationPrice: null,
          unrealizedPnl: '0.00000000',
          updatedAt: new Date(),
        } as BotPosition,
        {
          id: 2,
          botId: 22,
          symbol: 'ETHUSDT',
          marketMode: MarketModeEnum.SPOT,
          positionSide: PositionSideEnum.LONG,
          quantity: '3.00000000',
          avgEntryPrice: '2000.00000000',
          leverage: 1,
          marginMode: MarginModeEnum.ISOLATED,
          isolatedMargin: '0.00000000',
          liquidationPrice: null,
          unrealizedPnl: '0.00000000',
          updatedAt: new Date(),
        } as BotPosition,
      );

      await service.startBot(makeBot({ id: 11, userId: 100 }));
      // Bot #11 thoát toàn bộ về cash -> CHỈ được bán đúng 1.0 ETH của Bot #11
      await service.handleRebalance(makePayload({ allocations: [] }));

      expect(mockOrderService.createOrder).toHaveBeenCalledTimes(1);
      expect(mockOrderService.createOrder.mock.calls[0][2].quantity).toBe('1.00000000');

      // Vị thế 3.0 ETH của Bot #22 hoàn toàn nguyên vẹn!
      const bot22Pos = positionsDb.find((p) => p.botId === 22);
      expect(bot22Pos?.quantity).toBe('3.00000000');
    });

    it('should deduplicate repeated rebalanceId and generate deterministic idempotency keys <= 64 chars', async () => {
      await service.startBot(makeBot());
      const payload = makePayload({ rebalanceId: 'combo_spot_v1:TOP30:1h:9999' });

      await service.handleRebalance(payload);
      const firstCallCount = mockOrderService.createOrder.mock.calls.length;
      expect(firstCallCount).toBe(2);

      // Replay cùng rebalanceId -> bỏ qua hoàn toàn
      await service.handleRebalance(payload);
      expect(mockOrderService.createOrder).toHaveBeenCalledTimes(firstCallCount);
      expect(service.getStatus().totalSkippedDuplicate).toBe(1);

      const key1 = service.buildIdempotencyKey(11, 'long-rebalance-id-'.repeat(10), 'BTCUSDT', OrderSideEnum.BUY);
      const key2 = service.buildIdempotencyKey(11, 'long-rebalance-id-'.repeat(10), 'BTCUSDT', OrderSideEnum.BUY);
      expect(key1).toBe(key2);
      expect(key1.length).toBeLessThanOrEqual(64);
    });
  });

  describe('getBotPositions (BigNumber Mark-to-Market Valuation)', () => {
    it('should enrich open positions with live markPrice, marketValueUsdt, and unrealizedPnl', async () => {
      positionsDb.push(
        {
          id: 1,
          botId: 11,
          symbol: 'BTCUSDT',
          marketMode: MarketModeEnum.SPOT,
          positionSide: PositionSideEnum.LONG,
          quantity: '0.10000000',
          avgEntryPrice: '90000.00000000',
          leverage: 1,
          marginMode: MarginModeEnum.ISOLATED,
          isolatedMargin: '0.00000000',
          liquidationPrice: null,
          unrealizedPnl: '0.00000000',
          updatedAt: new Date(),
        } as BotPosition,
        {
          id: 2,
          botId: 11,
          symbol: 'ETHUSDT',
          marketMode: MarketModeEnum.SPOT,
          positionSide: PositionSideEnum.LONG,
          quantity: '0.00000000', // Đã đóng -> không trả ra
          avgEntryPrice: '0.00000000',
          leverage: 1,
          marginMode: MarginModeEnum.ISOLATED,
          isolatedMargin: '0.00000000',
          liquidationPrice: null,
          unrealizedPnl: '0.00000000',
          updatedAt: new Date(),
        } as BotPosition,
      );

      const enriched = await service.getBotPositions(11);
      expect(enriched).toHaveLength(1);
      expect(enriched[0].symbol).toBe('BTCUSDT');
      expect(enriched[0].markPrice).toBe('100000.00');
      expect(enriched[0].marketValueUsdt).toBe('10000.00000000');
      // (100000 - 90000) * 0.1 = +1000.00000000 USDT
      expect(enriched[0].unrealizedPnl).toBe('1000.00000000');
    });
  });
});
