import { NotFoundException } from '@nestjs/common';
import { Candlestick } from 'src/api/market/market.interface';
import { BotTypeEnum, ExecutionModeEnum, LedgerReferenceTypeEnum, OrderSideEnum } from 'src/constant/trading.enum';
import { BotConfig } from 'src/entities/bot-config.entity';
import { BotPosition } from 'src/entities/bot-position.entity';
import { Trade } from 'src/entities/trade.entity';
import {
  BotAnalyticsService,
  buildBenchmarkRoiSeries,
  computeEquityMetrics,
  EquityPointDto,
  replayBotTradesForAudit,
  resolveRangeStartMs,
} from './bot-analytics.service';

describe('BotAnalyticsService & Pure Quant Analytics Helpers', () => {
  describe('computeEquityMetrics', () => {
    it('returns baseline zero metrics when snapshot list is empty', () => {
      const m = computeEquityMetrics('10000', []);
      expect(m.initialCapitalUsdt).toBe('10000.00000000');
      expect(m.latestEquityUsdt).toBe('10000.00000000');
      expect(m.latestTotalPnl).toBe('0.00000000');
      expect(m.latestRoiPct).toBe('0.000000');
      expect(m.peakEquityUsdt).toBe('10000.00000000');
      expect(m.maxDrawdownPct).toBe('0.000000');
      expect(m.snapshotCount).toBe(0);
    });

    it('calculates exact Peak Equity and Max Drawdown % using BigNumber (10000 -> 12000 -> 9600 -> 11000 = 20.000000%)', () => {
      const points: EquityPointDto[] = [
        {
          timestamp: 1_000,
          equityUsdt: '10000.00000000',
          realizedPnl: '0.00000000',
          unrealizedPnl: '0.00000000',
          totalPnl: '0.00000000',
          roiPct: '0.000000',
        },
        {
          timestamp: 2_000,
          equityUsdt: '12000.00000000',
          realizedPnl: '2000.00000000',
          unrealizedPnl: '0.00000000',
          totalPnl: '2000.00000000',
          roiPct: '20.000000',
        },
        {
          timestamp: 3_000,
          equityUsdt: '9600.00000000',
          realizedPnl: '2000.00000000',
          unrealizedPnl: '-2400.00000000',
          totalPnl: '-400.00000000',
          roiPct: '-4.000000',
        },
        {
          timestamp: 4_000,
          equityUsdt: '11000.00000000',
          realizedPnl: '1000.00000000',
          unrealizedPnl: '0.00000000',
          totalPnl: '1000.00000000',
          roiPct: '10.000000',
        },
      ];

      const m = computeEquityMetrics('10000', points);
      expect(m.peakEquityUsdt).toBe('12000.00000000');
      expect(m.maxDrawdownPct).toBe('20.000000');
      expect(m.latestEquityUsdt).toBe('11000.00000000');
      expect(m.latestTotalPnl).toBe('1000.00000000');
      expect(m.latestRoiPct).toBe('10.000000');
      expect(m.snapshotCount).toBe(4);
    });
  });

  describe('replayBotTradesForAudit', () => {
    const baseBot = {
      id: 42,
      name: 'Alpha6 Spot Top10',
      executionMode: ExecutionModeEnum.PAPER,
      realizedPnl: '6000.00000000',
    };

    const makeTrade = (partial: Partial<Trade>): Trade =>
      ({
        id: 1,
        symbol: 'BTCUSDT',
        price: '60000.00000000',
        quantity: '1.00000000',
        buyerFee: '0.00000000',
        sellerFee: '0.00000000',
        takerSide: OrderSideEnum.BUY,
        botId: 42,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        ...partial,
      }) as Trade;

    it('replays multi-trade BUY/SELL with weighted avg entry and confirms CONSISTENT when matching bot_position & realizedPnl', () => {
      const trades: Trade[] = [
        makeTrade({
          id: 1,
          takerSide: OrderSideEnum.BUY,
          price: '60000.00000000',
          quantity: '1.00000000',
          buyerFee: '6.00000000',
          createdAt: new Date('2026-01-01T01:00:00Z'),
        }),
        makeTrade({
          id: 2,
          takerSide: OrderSideEnum.BUY,
          price: '64000.00000000',
          quantity: '1.00000000',
          buyerFee: '6.40000000',
          createdAt: new Date('2026-01-01T02:00:00Z'),
        }),
        // Avg entry = 62000; Sell 1 @ 68000 -> realizedPnL = +6000, remaining qty = 1 @ 62000
        makeTrade({
          id: 3,
          takerSide: OrderSideEnum.SELL,
          price: '68000.00000000',
          quantity: '1.00000000',
          sellerFee: '6.80000000',
          createdAt: new Date('2026-01-01T03:00:00Z'),
        }),
      ];

      const storedPositions = [
        {
          botId: 42,
          symbol: 'BTCUSDT',
          quantity: '1.00000000',
          avgEntryPrice: '62000.00000000',
        } as BotPosition,
      ];

      const audit = replayBotTradesForAudit(baseBot, trades, storedPositions);
      expect(audit.isConsistent).toBe(true);
      expect(audit.replayedRealizedPnl).toBe('6000.00000000');
      expect(audit.diffRealizedPnl).toBe('0.00000000');
      expect(audit.totalFeesPaid).toBe('19.20000000');
      expect(audit.totalTradesAudited).toBe(3);
      expect(audit.positionsAudit).toHaveLength(1);
      expect(audit.positionsAudit[0]).toMatchObject({
        symbol: 'BTCUSDT',
        replayedQuantity: '1.00000000',
        storedQuantity: '1.00000000',
        diffQuantity: '0.00000000',
        replayedAvgEntryPrice: '62000.00000000',
        isConsistent: true,
      });
    });

    it('detects DRIFT when stored bot_position quantity or realizedPnl disagrees with replayed trades', () => {
      const trades: Trade[] = [
        makeTrade({
          id: 10,
          takerSide: OrderSideEnum.BUY,
          symbol: 'ETHUSDT',
          price: '3000.00000000',
          quantity: '2.00000000',
        }),
      ];

      const driftedPositions = [
        {
          botId: 42,
          symbol: 'ETHUSDT',
          quantity: '1.50000000',
          avgEntryPrice: '3000.00000000',
        } as BotPosition,
      ];

      const audit = replayBotTradesForAudit({ ...baseBot, realizedPnl: '250.00000000' }, trades, driftedPositions);
      expect(audit.isConsistent).toBe(false);
      expect(audit.replayedRealizedPnl).toBe('0.00000000');
      expect(audit.diffRealizedPnl).toBe('250.00000000');
      expect(audit.positionsAudit[0].isConsistent).toBe(false);
      expect(audit.positionsAudit[0].diffQuantity).toBe('-0.50000000');
    });
  });

  describe('buildBenchmarkRoiSeries & resolveRangeStartMs', () => {
    it('normalizes BTCUSDT candles to ROI% starting at 0.000000%', () => {
      const candles: Candlestick[] = [
        {
          symbol: 'BTCUSDT',
          interval: '1h',
          openTime: 100,
          closeTime: 200,
          open: '50000',
          high: '51000',
          low: '49500',
          close: '50000',
          volume: '10',
          quoteVolume: '500000',
          tradesCount: 10,
          isClosed: true,
        },
        {
          symbol: 'BTCUSDT',
          interval: '1h',
          openTime: 1_000,
          closeTime: 2_000,
          open: '60000',
          high: '61000',
          low: '59500',
          close: '60000',
          volume: '12',
          quoteVolume: '720000',
          tradesCount: 15,
          isClosed: true,
        },
        {
          symbol: 'BTCUSDT',
          interval: '1h',
          openTime: 2_000,
          closeTime: 3_000,
          open: '60000',
          high: '66500',
          low: '60000',
          close: '66000',
          volume: '15',
          quoteVolume: '990000',
          tradesCount: 20,
          isClosed: true,
        },
      ];

      const series = buildBenchmarkRoiSeries(candles, 1_000);
      expect(series).toHaveLength(2);
      expect(series[0]).toEqual({
        timestamp: 1_000,
        roiPct: '0.000000',
        price: '60000.00000000',
      });
      expect(series[1]).toEqual({
        timestamp: 2_000,
        roiPct: '10.000000',
        price: '66000.00000000',
      });
    });

    it('resolves range timestamps accurately', () => {
      const now = 10_000_000_000;
      expect(resolveRangeStartMs('24h', now)).toBe(now - 24 * 3600 * 1000);
      expect(resolveRangeStartMs('7d', now)).toBe(now - 7 * 24 * 3600 * 1000);
      expect(resolveRangeStartMs('30d', now)).toBe(now - 30 * 24 * 3600 * 1000);
      expect(resolveRangeStartMs('all', now)).toBe(0);
    });
  });

  describe('BotAnalyticsService methods', () => {
    const createService = () => {
      const botConfigRepo = {
        findOne: jest.fn(),
        find: jest.fn(),
      };
      const botPositionRepo = {
        find: jest.fn().mockResolvedValue([]),
      };
      const botSnapshotRepo = {
        create: jest.fn((x) => x),
        save: jest.fn(async (x) => ({ id: 1, ...x })),
        find: jest.fn().mockResolvedValue([]),
      };
      const portfolioSnapshotRepo = {
        create: jest.fn((x) => x),
        save: jest.fn(async (x) => ({ id: 1, ...x })),
        find: jest.fn().mockResolvedValue([]),
      };
      const tradeRepo = {
        find: jest.fn().mockResolvedValue([]),
      };
      const accountRepo = {
        find: jest.fn().mockResolvedValue([]),
        createQueryBuilder: jest.fn(),
      };
      const ledgerRepo = {
        find: jest.fn().mockResolvedValue([]),
      };
      const candleAggregator = {
        getLatestPrice: jest.fn().mockReturnValue({ price: '65000.00000000' }),
      };
      const klineBackfill = {
        getChartCandles: jest.fn().mockResolvedValue([]),
      };

      const service = new BotAnalyticsService(
        botConfigRepo as never,
        botPositionRepo as never,
        botSnapshotRepo as never,
        portfolioSnapshotRepo as never,
        tradeRepo as never,
        accountRepo as never,
        ledgerRepo as never,
        candleAggregator as never,
        klineBackfill as never,
      );

      return {
        service,
        botConfigRepo,
        botPositionRepo,
        botSnapshotRepo,
        portfolioSnapshotRepo,
        tradeRepo,
        accountRepo,
        ledgerRepo,
        candleAggregator,
      };
    };

    it('throws NotFoundException when auditing a bot that does not belong to user', async () => {
      const { service, botConfigRepo } = createService();
      botConfigRepo.findOne.mockResolvedValue(null);
      await expect(service.auditBotProfit(1, 999)).rejects.toThrow(NotFoundException);
    });

    it('appends live Mark-to-Market equity point when querying bot equity history', async () => {
      const { service, botConfigRepo, botPositionRepo, botSnapshotRepo } = createService();

      const mockBot = {
        id: 7,
        userId: 1,
        name: 'Portfolio Alpha',
        botType: BotTypeEnum.PORTFOLIO_REBALANCE,
        executionMode: ExecutionModeEnum.PAPER,
        realizedPnl: '500.00000000',
        parameters: { budgetUsdt: '10000' },
      } as unknown as BotConfig;

      botConfigRepo.findOne.mockResolvedValue(mockBot);
      botSnapshotRepo.find.mockResolvedValue([
        {
          snapshotTime: String(Date.now() - 60_000),
          initialCapitalUsdt: '10000.00000000',
          equityUsdt: '10200.00000000',
          realizedPnl: '200.00000000',
          unrealizedPnl: '0.00000000',
          totalPnl: '200.00000000',
          roiPct: '2.000000',
          triggerSource: 'START',
        },
      ]);
      botPositionRepo.find.mockResolvedValue([
        {
          botId: 7,
          symbol: 'BTCUSDT',
          quantity: '0.10000000',
          avgEntryPrice: '60000.00000000',
        },
      ]);

      // Mark price = 65000 -> unrealized = (65000 - 60000) * 0.1 = +500
      // Total PnL = 500 realized + 500 unrealized = +1000 -> Equity = 11000 (ROI +10%)
      const res = await service.getBotEquityHistory(1, 7, '7d', false);
      expect(res.points).toHaveLength(2);
      expect(res.points[1].triggerSource).toBe('LIVE');
      expect(res.points[1].equityUsdt).toBe('11000.00000000');
      expect(res.points[1].totalPnl).toBe('1000.00000000');
      expect(res.points[1].roiPct).toBe('10.000000');
      expect(res.metrics.latestRoiPct).toBe('10.000000');
    });

    it('computes live personal Paper Equity vs Net Deposits accurately', async () => {
      const { service, accountRepo, ledgerRepo } = createService();

      accountRepo.find.mockResolvedValue([
        {
          id: 1,
          userId: 1,
          currency: 'USDT',
          availableBalance: '6000.00000000',
          lockedBalance: '0.00000000',
        },
        {
          id: 2,
          userId: 1,
          currency: 'BTC',
          availableBalance: '0.10000000',
          lockedBalance: '0.00000000',
        },
      ]);
      ledgerRepo.find.mockResolvedValue([
        {
          accountId: 1,
          referenceType: LedgerReferenceTypeEnum.FAUCET,
          amount: '10000.00000000',
        },
      ]);

      // Total Equity = 6000 USDT + 0.1 * 65000 = 12500 USDT; Net deposits = 10000 -> PnL +2500 (+25%)
      const res = await service.getPersonalEquityHistory(1, '7d', ExecutionModeEnum.PAPER, false);
      expect(res.points).toHaveLength(1);
      expect(res.points[0].equityUsdt).toBe('12500.00000000');
      expect(res.points[0].totalPnl).toBe('2500.00000000');
      expect(res.points[0].roiPct).toBe('25.000000');
    });
  });
});
