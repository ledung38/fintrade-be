import { ExecutionModeEnum, PositionSideEnum } from 'src/constant/trading.enum';
import { BotPosition } from 'src/entities/bot-position.entity';
import { FuturesPaperEngine, computeIsolatedLiquidationPrice } from './futures-paper.engine';

describe('FuturesPaperEngine (USDT-M Isolated Margin + One-Way Mode)', () => {
  describe('computeIsolatedLiquidationPrice', () => {
    it('computes accurate liquidation price for LONG and SHORT including 1x Short', () => {
      // 1x SHORT on BTCUSDT (MMR=0.005): entry 100000 * (1 + 1 - 0.005) = 199500
      const short1x = computeIsolatedLiquidationPrice(
        PositionSideEnum.SHORT,
        '100000',
        1,
        undefined,
        undefined,
        'BTCUSDT',
      );
      expect(short1x).toBe('199500.00000000');

      // 5x SHORT on BTCUSDT (MMR=0.005): entry 100000 * (1 + 0.2 - 0.005) = 119500
      const short5x = computeIsolatedLiquidationPrice(
        PositionSideEnum.SHORT,
        '100000',
        5,
        undefined,
        undefined,
        'BTCUSDT',
      );
      expect(short5x).toBe('119500.00000000');

      // 5x LONG on BTCUSDT (MMR=0.005): entry 100000 * (1 - 0.2 + 0.005) = 80500
      const long5x = computeIsolatedLiquidationPrice(
        PositionSideEnum.LONG,
        '100000',
        5,
        undefined,
        undefined,
        'BTCUSDT',
      );
      expect(long5x).toBe('80500.00000000');
    });
  });

  describe('rebalancePositionToTarget & Liquidation Guard', () => {
    let engine: FuturesPaperEngine;
    let storedPositions: BotPosition[];
    let mockPositionRepo: any;
    let mockBotConfigRepo: any;
    let mockAccountService: any;
    let mockDataSource: any;
    let mockCandleAggregator: any;

    beforeEach(() => {
      storedPositions = [];
      let nextId = 1;

      const manager: any = {
        findOne: jest.fn().mockImplementation(async (_cls, opts) => {
          return (
            storedPositions.find(
              (p) =>
                p.botId === opts.where.botId &&
                p.symbol === opts.where.symbol &&
                p.positionSide === opts.where.positionSide,
            ) || null
          );
        }),
        create: jest.fn().mockImplementation((_cls, data) => ({ ...data })),
        save: jest.fn().mockImplementation(async (_cls, entity) => {
          if (entity.positionSide && entity.isolatedMargin !== undefined) {
            if (!entity.id) {
              entity.id = nextId++;
              storedPositions.push(entity);
            }
          }
          return { id: entity.id || 99, ...entity };
        }),
      };

      mockPositionRepo = {
        find: jest.fn().mockImplementation(async () => storedPositions.filter((p) => Number(p.quantity) > 0)),
      };
      mockBotConfigRepo = {
        findOne: jest.fn().mockResolvedValue({ id: 7, userId: 10, realizedPnl: '0.00000000' }),
        save: jest.fn().mockImplementation(async (b) => b),
      };
      mockAccountService = {
        lockFuturesMargin: jest.fn().mockResolvedValue(undefined),
        settleFuturesClose: jest.fn().mockImplementation(async (_u, _m, pnl, _f, _r, isLiq) => ({
          actualRealizedPnl: isLiq ? `-${_m}` : pnl,
        })),
        applyFuturesFunding: jest.fn().mockResolvedValue('1.25000000'),
      };
      mockDataSource = {
        transaction: jest.fn().mockImplementation(async (cb) => cb(manager)),
      };
      mockCandleAggregator = {
        onFuturesMarkPrice: jest.fn(),
        getFuturesMarkPrice: jest.fn(),
      };

      engine = new FuturesPaperEngine(
        mockPositionRepo,
        mockBotConfigRepo,
        mockDataSource,
        mockAccountService,
        mockCandleAggregator,
      );
    });

    it('opens a 5x SHORT position, flips to LONG (2-step), and triggers liquidation when mark breaches liqPrice', async () => {
      // 1. Open SHORT 0.1 BTC @ 100,000 (notional 10,000, leverage 5x -> margin 2,000 USDT)
      const openRes = await engine.rebalancePositionToTarget({
        bot: { botId: 7, userId: 10, leverage: 5, executionMode: ExecutionModeEnum.PAPER },
        symbol: 'BTCUSDT',
        targetSignedQty: '-0.10000000',
        markPrice: '100000.00',
        rebalanceId: 'reb-1',
      });

      expect(openRes.ordersExecuted).toBe(1);
      expect(mockAccountService.lockFuturesMargin).toHaveBeenCalledWith(
        10,
        '2000.00000000',
        '5.00000000',
        expect.any(String),
        undefined,
        expect.any(Object),
      );
      expect(openRes.position?.positionSide).toBe(PositionSideEnum.SHORT);
      expect(openRes.position?.liquidationPrice).toBe('119500.00000000');

      // 2. Price drops to 90,000 -> Flip SHORT to LONG +0.1 BTC (profit on SHORT = +1,000 USDT)
      const flipRes = await engine.rebalancePositionToTarget({
        bot: { botId: 7, userId: 10, leverage: 5, executionMode: ExecutionModeEnum.PAPER },
        symbol: 'BTCUSDT',
        targetSignedQty: '0.10000000',
        markPrice: '90000.00',
        rebalanceId: 'reb-2',
      });

      expect(flipRes.ordersExecuted).toBe(2);
      expect(flipRes.realizedPnlDelta).toBe('1000.00000000');
      expect(flipRes.position?.positionSide).toBe(PositionSideEnum.LONG);
      // 5x LONG @ 90,000 -> liqPrice = 90000 * 0.805 = 72450
      expect(flipRes.position?.liquidationPrice).toBe('72450.00000000');

      // 3. Mark price crashes to 72,000 <= 72,450 -> Liquidation Guard triggers
      const liqCount = await engine.checkLiquidationsForSymbol('BTCUSDT', '72000.00');
      expect(liqCount).toBe(1);
      expect(mockAccountService.settleFuturesClose).toHaveBeenLastCalledWith(
        10,
        '1800.00000000',
        expect.any(String),
        '0.00000000',
        expect.any(String),
        true,
        undefined,
        expect.any(Object),
      );
      expect(storedPositions.find((p) => p.positionSide === PositionSideEnum.LONG)?.quantity).toBe('0.00000000');
    });
  });
});
