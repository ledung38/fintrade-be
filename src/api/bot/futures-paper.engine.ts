import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import BigNumber from 'bignumber.js';
import { AccountService } from 'src/api/account/account.service';
import { BinanceRestService } from 'src/api/market/binance-rest.service';
import { CandleAggregatorService } from 'src/api/market/candle-aggregator.service';
import { OrderRabbitmqService } from 'src/api/order/order-rabbitmq.service';
import {
  ExecutionModeEnum,
  MAX_BOT_FUTURES_LEVERAGE,
  MarginModeEnum,
  MarketModeEnum,
  OrderSideEnum,
  OrderStatusEnum,
  OrderTypeEnum,
  PositionSideEnum,
} from 'src/constant/trading.enum';
import { BotConfig } from 'src/entities/bot-config.entity';
import { BotPosition } from 'src/entities/bot-position.entity';
import { Order } from 'src/entities/order.entity';
import { Trade } from 'src/entities/trade.entity';
import { DataSource, MoreThan, Repository } from 'typeorm';

const FUTURES_TAKER_FEE_RATE = new BigNumber('0.0005'); // 0.05% Binance USDT-M Futures Taker
const DEFAULT_MMR = new BigNumber('0.005'); // 0.5% Maintenance Margin Rate (tier 1)
const ALT_MMR = new BigNumber('0.01'); // 1.0% MMR cho altcoin
const TOP_TIER_SYMBOLS = new Set(['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT']);

export interface FuturesSignedTargetExecution {
  bot: {
    botId: number;
    userId: number;
    leverage: number;
    executionMode: ExecutionModeEnum;
  };
  symbol: string;
  targetSignedQty: string; // >0 = LONG, <0 = SHORT, 0 = FLAT
  markPrice: string;
  rebalanceId: string;
}

export interface FuturesExecutionOutcome {
  ordersExecuted: number;
  realizedPnlDelta: string;
  position: BotPosition | null;
}

/**
 * Tính giá thanh lý (Liquidation Price) cho USDT-M Isolated Margin bằng BigNumber.js:
 * - marginRatio = isolatedMargin / (quantity * avgEntryPrice) (lúc mới mở = 1 / leverage)
 * - LONG : avgEntry * max(0, 1 - marginRatio + MMR)
 * - SHORT: avgEntry * (1 + marginRatio - MMR)
 * Lưu ý: Kể cả Short 1x vẫn có liquidationPrice (~1.995 * avgEntry).
 */
export function computeIsolatedLiquidationPrice(
  positionSide: PositionSideEnum,
  avgEntryPriceStr: string,
  leverage: number,
  isolatedMarginStr?: string,
  quantityStr?: string,
  symbol = 'BTCUSDT',
): string | null {
  const entryBN = new BigNumber(avgEntryPriceStr);
  if (!entryBN.isFinite() || entryBN.isLessThanOrEqualTo(0)) {
    return null;
  }

  const mmr = TOP_TIER_SYMBOLS.has(symbol.toUpperCase()) ? DEFAULT_MMR : ALT_MMR;
  const effLev = Math.max(1, Math.min(leverage || 1, MAX_BOT_FUTURES_LEVERAGE));

  let marginRatio = new BigNumber(1).dividedBy(effLev);
  if (isolatedMarginStr && quantityStr) {
    const mBN = new BigNumber(isolatedMarginStr);
    const qBN = new BigNumber(quantityStr);
    const notional = qBN.multipliedBy(entryBN);
    if (mBN.isFinite() && mBN.isGreaterThan(0) && notional.isGreaterThan(0)) {
      marginRatio = mBN.dividedBy(notional);
    }
  }

  if (positionSide === PositionSideEnum.LONG) {
    const factor = BigNumber.max(new BigNumber(0), new BigNumber(1).minus(marginRatio).plus(mmr));
    return entryBN.multipliedBy(factor).toFixed(8, BigNumber.ROUND_UP);
  }

  const factor = BigNumber.max(new BigNumber(0), new BigNumber(1).plus(marginRatio).minus(mmr));
  return entryBN.multipliedBy(factor).toFixed(8, BigNumber.ROUND_DOWN);
}

/**
 * FuturesPaperEngine — Động cơ Paper Trading USDT-M Futures (Isolated Margin + One-Way Mode, max 5x):
 * - Khóa/mở ký quỹ hoàn toàn bằng USDT (không đụng vào ví coin base).
 * - Hỗ trợ đầy đủ: Open LONG/SHORT, Increase, Reduce, Close, Flip (LONG <-> SHORT 2 bước reduceOnly).
 * - Liquidation Guard realtime theo `!markPrice@arr@1s`.
 * - Funding Rate Settlement mỗi 8h (00:00, 08:00, 16:00 UTC).
 */
@Injectable()
export class FuturesPaperEngine implements OnModuleInit {
  private readonly logger = new Logger(FuturesPaperEngine.name);
  private readonly liquidatingPosIds = new Set<number>();

  constructor(
    @InjectRepository(BotPosition)
    private readonly positionRepo: Repository<BotPosition>,
    @InjectRepository(BotConfig)
    private readonly botConfigRepo: Repository<BotConfig>,
    private readonly dataSource: DataSource,
    private readonly accountService: AccountService,
    private readonly candleAggregator: CandleAggregatorService,
    @Optional() private readonly binanceRest?: BinanceRestService,
    @Optional() private readonly rabbitmqService?: OrderRabbitmqService,
  ) {}

  onModuleInit(): void {
    this.candleAggregator.onFuturesMarkPrice?.((data) => {
      void this.checkLiquidationsForSymbol(data.symbol, data.markPrice).catch((err) => {
        this.logger.warn(`Liquidation check failed for ${data.symbol}: ${(err as Error).message}`);
      });
    });
  }

  /**
   * Điều chỉnh vị thế Paper Futures One-Way Mode về đúng `targetSignedQty` (>0 LONG, <0 SHORT, 0 FLAT).
   * Tự động tách Flip (LONG <-> SHORT) thành 2 bước: Close old (`reduceOnly=true`) -> Open new.
   */
  async rebalancePositionToTarget(input: FuturesSignedTargetExecution): Promise<FuturesExecutionOutcome> {
    const upperSym = input.symbol.toUpperCase();
    const leverage = Math.max(1, Math.min(input.bot.leverage || 1, MAX_BOT_FUTURES_LEVERAGE));
    const priceBN = new BigNumber(input.markPrice);
    const targetSignedBN = new BigNumber(input.targetSignedQty);

    if (!priceBN.isFinite() || priceBN.isLessThanOrEqualTo(0) || !targetSignedBN.isFinite()) {
      return { ordersExecuted: 0, realizedPnlDelta: '0.00000000', position: null };
    }

    // Tìm vị thế Futures đang mở hiện tại của bot cho symbol này (One-Way Mode: chỉ có tối đa 1 vị thế > 0)
    const openPositions = await this.positionRepo.find({
      where: {
        botId: input.bot.botId,
        symbol: upperSym,
        marketMode: MarketModeEnum.FUTURES,
      },
    });

    const activePos = openPositions.find((p) => new BigNumber(p.quantity).isGreaterThan(0)) || null;
    const curSignedBN = activePos
      ? activePos.positionSide === PositionSideEnum.SHORT
        ? new BigNumber(activePos.quantity).negated()
        : new BigNumber(activePos.quantity)
      : new BigNumber(0);

    if (curSignedBN.minus(targetSignedBN).abs().isLessThan('0.00000001')) {
      return { ordersExecuted: 0, realizedPnlDelta: '0.00000000', position: activePos };
    }

    let ordersExecuted = 0;
    let totalRealizedPnlBN = new BigNumber(0);
    let latestPos: BotPosition | null = activePos;

    // Case 1: Flip chiều (LONG -> SHORT hoặc SHORT -> LONG) -> đóng sạch chiều cũ trước
    const isFlip =
      !curSignedBN.isZero() && !targetSignedBN.isZero() && curSignedBN.isPositive() !== targetSignedBN.isPositive();

    if (isFlip && activePos) {
      const closeRes = await this.executeCloseOrReduce(
        input.bot.botId,
        input.bot.userId,
        activePos,
        activePos.quantity,
        priceBN,
        leverage,
        `${input.rebalanceId}:flip-close`,
      );
      ordersExecuted += 1;
      totalRealizedPnlBN = totalRealizedPnlBN.plus(closeRes.realizedPnl);
      latestPos = closeRes.position;

      const openSide = targetSignedBN.isGreaterThan(0) ? PositionSideEnum.LONG : PositionSideEnum.SHORT;
      const openRes = await this.executeOpenOrIncrease(
        input.bot.botId,
        input.bot.userId,
        upperSym,
        openSide,
        targetSignedBN.abs().toFixed(8, BigNumber.ROUND_DOWN),
        priceBN,
        leverage,
        `${input.rebalanceId}:flip-open`,
      );
      ordersExecuted += 1;
      latestPos = openRes.position;
      return {
        ordersExecuted,
        realizedPnlDelta: totalRealizedPnlBN.toFixed(8),
        position: latestPos,
      };
    }

    // Case 2: Đóng hoàn toàn về 0
    if (targetSignedBN.isZero() && activePos) {
      const closeRes = await this.executeCloseOrReduce(
        input.bot.botId,
        input.bot.userId,
        activePos,
        activePos.quantity,
        priceBN,
        leverage,
        `${input.rebalanceId}:close`,
      );
      return {
        ordersExecuted: 1,
        realizedPnlDelta: closeRes.realizedPnl,
        position: closeRes.position,
      };
    }

    // Case 3: Mở mới từ 0 hoặc tăng cùng chiều
    const targetSide = targetSignedBN.isGreaterThan(0) ? PositionSideEnum.LONG : PositionSideEnum.SHORT;
    if (curSignedBN.isZero() || targetSignedBN.abs().isGreaterThan(curSignedBN.abs())) {
      const deltaQty = targetSignedBN.abs().minus(curSignedBN.abs()).toFixed(8, BigNumber.ROUND_DOWN);
      const openRes = await this.executeOpenOrIncrease(
        input.bot.botId,
        input.bot.userId,
        upperSym,
        targetSide,
        deltaQty,
        priceBN,
        leverage,
        `${input.rebalanceId}:open`,
      );
      return {
        ordersExecuted: 1,
        realizedPnlDelta: '0.00000000',
        position: openRes.position,
      };
    }

    // Case 4: Giảm một phần vị thế cùng chiều
    if (activePos) {
      const reduceQty = curSignedBN.abs().minus(targetSignedBN.abs()).toFixed(8, BigNumber.ROUND_DOWN);
      const reduceRes = await this.executeCloseOrReduce(
        input.bot.botId,
        input.bot.userId,
        activePos,
        reduceQty,
        priceBN,
        leverage,
        `${input.rebalanceId}:reduce`,
      );
      return {
        ordersExecuted: 1,
        realizedPnlDelta: reduceRes.realizedPnl,
        position: reduceRes.position,
      };
    }

    return { ordersExecuted: 0, realizedPnlDelta: '0.00000000', position: latestPos };
  }

  private async executeOpenOrIncrease(
    botId: number,
    userId: number,
    symbol: string,
    positionSide: PositionSideEnum,
    deltaQtyStr: string,
    priceBN: BigNumber,
    leverage: number,
    refKey: string,
  ): Promise<{ position: BotPosition }> {
    const qtyBN = new BigNumber(deltaQtyStr);
    const notionalBN = qtyBN.multipliedBy(priceBN);
    const marginBN = notionalBN.dividedBy(leverage);
    const feeBN = notionalBN.multipliedBy(FUTURES_TAKER_FEE_RATE);
    const orderSide = positionSide === PositionSideEnum.LONG ? OrderSideEnum.BUY : OrderSideEnum.SELL;

    const savedPos = await this.dataSource.transaction(async (manager) => {
      await this.accountService.lockFuturesMargin(
        userId,
        marginBN.toFixed(8),
        feeBN.toFixed(8),
        refKey.slice(0, 64),
        undefined,
        manager,
      );

      let pos = await manager.findOne(BotPosition, {
        where: { botId, symbol, marketMode: MarketModeEnum.FUTURES, positionSide },
      });

      if (!pos) {
        pos = manager.create(BotPosition, {
          botId,
          symbol,
          marketMode: MarketModeEnum.FUTURES,
          executionMode: ExecutionModeEnum.PAPER,
          positionSide,
          quantity: '0.00000000',
          avgEntryPrice: '0.00000000',
          leverage,
          marginMode: MarginModeEnum.ISOLATED,
          isolatedMargin: '0.00000000',
          liquidationPrice: null,
        });
      }

      const oldQty = new BigNumber(pos.quantity);
      const oldAvg = new BigNumber(pos.avgEntryPrice);
      const newQty = oldQty.plus(qtyBN);
      const newAvg = oldQty.isZero()
        ? priceBN
        : oldQty.multipliedBy(oldAvg).plus(qtyBN.multipliedBy(priceBN)).dividedBy(newQty);
      const newMargin = new BigNumber(pos.isolatedMargin).plus(marginBN);

      pos.quantity = newQty.toFixed(8);
      pos.avgEntryPrice = newAvg.toFixed(8);
      pos.leverage = leverage;
      pos.marginMode = MarginModeEnum.ISOLATED;
      pos.isolatedMargin = newMargin.toFixed(8);
      pos.liquidationPrice = computeIsolatedLiquidationPrice(
        positionSide,
        pos.avgEntryPrice,
        leverage,
        pos.isolatedMargin,
        pos.quantity,
        symbol,
      );

      const persisted = await manager.save(BotPosition, pos);

      const order = await manager.save(
        Order,
        manager.create(Order, {
          userId,
          idempotencyKey: `fp-${botId}-${refKey.slice(-40)}`.slice(0, 64),
          symbol,
          side: orderSide,
          type: OrderTypeEnum.MARKET,
          price: priceBN.toFixed(8),
          quantity: qtyBN.toFixed(8),
          filledQuantity: qtyBN.toFixed(8),
          lockedCurrency: 'USDT',
          lockedAmount: marginBN.toFixed(8),
          marketMode: MarketModeEnum.FUTURES,
          executionMode: ExecutionModeEnum.PAPER,
          positionSide,
          leverage,
          reduceOnly: false,
          botId,
          status: OrderStatusEnum.FILLED,
          rejectReason: null,
        }),
      );

      await manager.save(
        Trade,
        manager.create(Trade, {
          symbol,
          buyOrderId: orderSide === OrderSideEnum.BUY ? order.id : null,
          sellOrderId: orderSide === OrderSideEnum.SELL ? order.id : null,
          buyerId: orderSide === OrderSideEnum.BUY ? userId : null,
          sellerId: orderSide === OrderSideEnum.SELL ? userId : null,
          botId,
          price: priceBN.toFixed(8),
          quantity: qtyBN.toFixed(8),
          quoteAmount: notionalBN.toFixed(8),
          buyerFee: orderSide === OrderSideEnum.BUY ? feeBN.toFixed(8) : '0.00000000',
          sellerFee: orderSide === OrderSideEnum.SELL ? feeBN.toFixed(8) : '0.00000000',
          takerSide: orderSide,
          isSimulatedLiquidity: true,
        }),
      );

      return persisted;
    });

    this.emitFuturesEvents(
      userId,
      botId,
      savedPos,
      'REBALANCE',
      `Futures ${positionSide} OPEN/ADD ${deltaQtyStr} ${symbol} @ ${priceBN.toFixed(4)} (${leverage}x)`,
    );
    return { position: savedPos };
  }

  private async executeCloseOrReduce(
    botId: number,
    userId: number,
    existingPos: BotPosition,
    closeQtyStr: string,
    priceBN: BigNumber,
    leverage: number,
    refKey: string,
    isLiquidation = false,
  ): Promise<{ position: BotPosition; realizedPnl: string }> {
    const oldQty = new BigNumber(existingPos.quantity);
    const closeQty = BigNumber.min(oldQty, new BigNumber(closeQtyStr));
    const avgEntry = new BigNumber(existingPos.avgEntryPrice);
    const oldMargin = new BigNumber(existingPos.isolatedMargin);
    const ratio = oldQty.isGreaterThan(0) ? closeQty.dividedBy(oldQty) : new BigNumber(1);
    const releasedMargin = oldMargin.multipliedBy(ratio);
    const notionalBN = closeQty.multipliedBy(priceBN);
    const feeBN = isLiquidation ? new BigNumber(0) : notionalBN.multipliedBy(FUTURES_TAKER_FEE_RATE);

    const priceDiff =
      existingPos.positionSide === PositionSideEnum.SHORT ? avgEntry.minus(priceBN) : priceBN.minus(avgEntry);
    const rawPnl = priceDiff.multipliedBy(closeQty);
    const orderSide = existingPos.positionSide === PositionSideEnum.LONG ? OrderSideEnum.SELL : OrderSideEnum.BUY;

    let actualRealizedPnl = '0.00000000';

    const savedPos = await this.dataSource.transaction(async (manager) => {
      const settleRes = await this.accountService.settleFuturesClose(
        userId,
        releasedMargin.toFixed(8),
        rawPnl.toFixed(8),
        feeBN.toFixed(8),
        refKey.slice(0, 64),
        isLiquidation,
        undefined,
        manager,
      );
      actualRealizedPnl = settleRes.actualRealizedPnl;

      const remQty = BigNumber.max(new BigNumber(0), oldQty.minus(closeQty));
      const remMargin = BigNumber.max(new BigNumber(0), oldMargin.minus(releasedMargin));

      existingPos.quantity = remQty.toFixed(8);
      existingPos.isolatedMargin = remQty.isGreaterThan('0.00000001') ? remMargin.toFixed(8) : '0.00000000';
      if (remQty.isLessThanOrEqualTo('0.00000001')) {
        existingPos.quantity = '0.00000000';
        existingPos.avgEntryPrice = '0.00000000';
        existingPos.liquidationPrice = null;
      } else {
        existingPos.liquidationPrice = computeIsolatedLiquidationPrice(
          existingPos.positionSide,
          existingPos.avgEntryPrice,
          leverage,
          existingPos.isolatedMargin,
          existingPos.quantity,
          existingPos.symbol,
        );
      }

      const persisted = await manager.save(BotPosition, existingPos);

      const order = await manager.save(
        Order,
        manager.create(Order, {
          userId,
          idempotencyKey: `fp-${botId}-${refKey.slice(-40)}`.slice(0, 64),
          symbol: existingPos.symbol,
          side: orderSide,
          type: OrderTypeEnum.MARKET,
          price: priceBN.toFixed(8),
          quantity: closeQty.toFixed(8),
          filledQuantity: closeQty.toFixed(8),
          lockedCurrency: 'USDT',
          lockedAmount: '0.00000000',
          marketMode: MarketModeEnum.FUTURES,
          executionMode: ExecutionModeEnum.PAPER,
          positionSide: existingPos.positionSide,
          leverage,
          reduceOnly: true,
          botId,
          status: OrderStatusEnum.FILLED,
          rejectReason: isLiquidation ? 'LIQUIDATION' : null,
        }),
      );

      await manager.save(
        Trade,
        manager.create(Trade, {
          symbol: existingPos.symbol,
          buyOrderId: orderSide === OrderSideEnum.BUY ? order.id : null,
          sellOrderId: orderSide === OrderSideEnum.SELL ? order.id : null,
          buyerId: orderSide === OrderSideEnum.BUY ? userId : null,
          sellerId: orderSide === OrderSideEnum.SELL ? userId : null,
          botId,
          price: priceBN.toFixed(8),
          quantity: closeQty.toFixed(8),
          quoteAmount: notionalBN.toFixed(8),
          buyerFee: orderSide === OrderSideEnum.BUY ? feeBN.toFixed(8) : '0.00000000',
          sellerFee: orderSide === OrderSideEnum.SELL ? feeBN.toFixed(8) : '0.00000000',
          takerSide: orderSide,
          isSimulatedLiquidity: true,
        }),
      );

      return persisted;
    });

    this.emitFuturesEvents(
      userId,
      botId,
      savedPos,
      isLiquidation ? 'ERROR' : 'REBALANCE',
      isLiquidation
        ? `[LIQUIDATION] Futures ${existingPos.positionSide} ${existingPos.symbol} liquidated @ ${priceBN.toFixed(4)} (forfeited ${releasedMargin.toFixed(2)} USDT)`
        : `Futures ${existingPos.positionSide} CLOSE ${closeQty.toFixed(6)} ${existingPos.symbol} @ ${priceBN.toFixed(4)} (PnL: ${actualRealizedPnl} USDT)`,
    );

    return { position: savedPos, realizedPnl: actualRealizedPnl };
  }

  /**
   * Liquidation Guard realtime: kiểm tra mọi vị thế Paper Futures đang mở cho `symbol` khi Mark Price cập nhật.
   */
  async checkLiquidationsForSymbol(symbol: string, markPriceStr: string): Promise<number> {
    const markBN = new BigNumber(markPriceStr);
    if (!markBN.isFinite() || markBN.isLessThanOrEqualTo(0)) return 0;

    const openPositions = await this.positionRepo.find({
      where: {
        symbol: symbol.toUpperCase(),
        marketMode: MarketModeEnum.FUTURES,
        executionMode: ExecutionModeEnum.PAPER,
        quantity: MoreThan('0.00000000'),
      },
    });

    let liquidated = 0;
    for (const pos of openPositions) {
      if (!pos.liquidationPrice || this.liquidatingPosIds.has(pos.id)) continue;
      const liqBN = new BigNumber(pos.liquidationPrice);
      if (!liqBN.isFinite() || liqBN.isLessThanOrEqualTo(0)) continue;

      const breached =
        pos.positionSide === PositionSideEnum.LONG
          ? markBN.isLessThanOrEqualTo(liqBN)
          : markBN.isGreaterThanOrEqualTo(liqBN);

      if (!breached) continue;

      this.liquidatingPosIds.add(pos.id);
      try {
        const bot = await this.botConfigRepo.findOne({ where: { id: pos.botId } });
        if (!bot) continue;

        const res = await this.executeCloseOrReduce(
          bot.id,
          bot.userId,
          pos,
          pos.quantity,
          markBN,
          pos.leverage || 1,
          `liq-${pos.id}-${Date.now()}`,
          true,
        );
        bot.realizedPnl = new BigNumber(bot.realizedPnl || '0').plus(res.realizedPnl).toFixed(8);
        bot.lastSignal = `LIQ:${pos.symbol}`;
        await this.botConfigRepo.save(bot);
        liquidated += 1;
        this.logger.warn(
          `[LiquidationExecuted] Bot #${bot.id} ${pos.positionSide} ${pos.symbol} liquidated at mark=${markPriceStr} (liq=${pos.liquidationPrice})`,
        );
      } finally {
        this.liquidatingPosIds.delete(pos.id);
      }
    }

    return liquidated;
  }

  /**
   * Cron hạch toán Funding Rate định kỳ mỗi 8 giờ (00:00, 08:00, 16:00 UTC) cho toàn bộ vị thế Paper Futures đang mở.
   */
  @Cron('0 0 0,8,16 * * *', { timeZone: 'UTC' })
  async applyFundingSettlementCron(): Promise<number> {
    const openPositions = await this.positionRepo.find({
      where: {
        marketMode: MarketModeEnum.FUTURES,
        executionMode: ExecutionModeEnum.PAPER,
        quantity: MoreThan('0.00000000'),
      },
    });
    if (openPositions.length === 0) return 0;

    const rateMap = new Map<string, { markPrice: string; fundingRate: string }>();
    try {
      const indices = (await this.binanceRest?.fetchFuturesPremiumIndex?.()) || [];
      for (const item of indices) {
        rateMap.set(item.symbol.toUpperCase(), {
          markPrice: item.markPrice,
          fundingRate: item.lastFundingRate,
        });
      }
    } catch (err) {
      this.logger.warn(`Funding cron failed fetching /fapi/v1/premiumIndex, using WS cache: ${(err as Error).message}`);
    }

    let settledCount = 0;
    const periodTag = new Date().toISOString().slice(0, 13);

    for (const pos of openPositions) {
      const sym = pos.symbol.toUpperCase();
      const info = rateMap.get(sym) || this.candleAggregator.getFuturesMarkPrice?.(sym);
      if (!info) continue;

      const qtyBN = new BigNumber(pos.quantity);
      const markBN = new BigNumber(info.markPrice);
      const frBN = new BigNumber(info.fundingRate);
      if (!qtyBN.isGreaterThan(0) || !markBN.isGreaterThan(0) || !frBN.isFinite() || frBN.isZero()) continue;

      const signedQty = pos.positionSide === PositionSideEnum.SHORT ? qtyBN.negated() : qtyBN;
      // Positive fundingRate: LONG pays (-), SHORT receives (+)
      const fundingUsdt = signedQty.negated().multipliedBy(markBN).multipliedBy(frBN);
      if (fundingUsdt.abs().isLessThan('0.000001')) continue;

      const bot = await this.botConfigRepo.findOne({ where: { id: pos.botId } });
      if (!bot) continue;

      const applied = await this.accountService.applyFuturesFunding(
        bot.userId,
        fundingUsdt.toFixed(8),
        `fund-${pos.id}-${periodTag}`,
      );
      bot.realizedPnl = new BigNumber(bot.realizedPnl || '0').plus(applied).toFixed(8);
      await this.botConfigRepo.save(bot);
      settledCount += 1;
    }

    if (settledCount > 0) {
      this.logger.log(`[FundingSettled] Applied 8h funding to ${settledCount} open Paper Futures positions.`);
    }
    return settledCount;
  }

  private emitFuturesEvents(
    userId: number,
    botId: number,
    pos: BotPosition,
    action: 'REBALANCE' | 'ERROR',
    summary: string,
  ): void {
    if (!this.rabbitmqService?.publishEvent) return;
    const now = Date.now();
    void this.rabbitmqService.publishEvent({
      event: 'bot.position.updated',
      botId,
      userId,
      symbol: pos.symbol,
      marketMode: pos.marketMode,
      positionSide: pos.positionSide,
      quantity: pos.quantity,
      avgEntryPrice: pos.avgEntryPrice,
      executionMode: pos.executionMode || ExecutionModeEnum.PAPER,
      timestamp: now,
    });
    void this.rabbitmqService.publishEvent({
      event: 'bot.execution',
      botId,
      userId,
      action,
      symbol: pos.symbol,
      executionMode: pos.executionMode || ExecutionModeEnum.PAPER,
      summary,
      timestamp: now,
    });
  }
}
