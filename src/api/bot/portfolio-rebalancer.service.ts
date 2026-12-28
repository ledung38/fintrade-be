import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import BigNumber from 'bignumber.js';
import { createHash } from 'crypto';
import { BinanceIngestionService } from 'src/api/market/binance-ingestion.service';
import { CandleAggregatorService } from 'src/api/market/candle-aggregator.service';
import { KLINE_INTERVALS, KlineInterval } from 'src/api/market/market.interface';
import { UniverseService } from 'src/api/market/universe.service';
import { OrderRabbitmqService } from 'src/api/order/order-rabbitmq.service';
import { OrderService } from 'src/api/order/order.service';
import {
  BotAgentStatusEnum,
  BotTypeEnum,
  ExecutionModeEnum,
  MarginModeEnum,
  MarketModeEnum,
  OrderSideEnum,
  OrderStatusEnum,
  OrderTypeEnum,
  PositionSideEnum,
} from 'src/constant/trading.enum';
import { BotAgent } from 'src/entities/bot-agent.entity';
import { BotConfig } from 'src/entities/bot-config.entity';
import { BotPosition } from 'src/entities/bot-position.entity';
import { Repository } from 'typeorm';
import {
  BotRuntimeState,
  PortfolioRebalanceParameters,
  RebalancePipelineStatus,
  TargetPortfolioPayload,
} from './bot.interface';
import { BotAnalyticsService } from './bot-analytics.service';
import { BotModelPortfolioService } from './bot-model-portfolio.service';
import { FuturesPaperEngine, computeIsolatedLiquidationPrice } from './futures-paper.engine';

const DEFAULT_REBALANCE_STALENESS_MS: Record<KlineInterval, number> = {
  '1m': 20_000,
  '5m': 45_000,
  '15m': 90_000,
  '1h': 180_000,
  '4h': 300_000,
  '1d': 600_000,
};

export interface RebalanceLegOrder {
  symbol: string;
  side: OrderSideEnum;
  quantity: string;
  estPrice: string;
  estNotionalUsdt: string;
  isFullExit: boolean;
}

export interface RebalancePlan {
  sellOrders: RebalanceLegOrder[];
  buyOrders: RebalanceLegOrder[];
  skippedDeadband: number;
  skippedMinNotional: number;
}

export interface EnrichedBotPosition {
  id: number;
  botId: number;
  symbol: string;
  marketMode: MarketModeEnum;
  positionSide: PositionSideEnum;
  quantity: string;
  avgEntryPrice: string;
  markPrice: string | null;
  marketValueUsdt: string | null;
  unrealizedPnl: string;
  leverage: number;
  marginMode: MarginModeEnum;
  isolatedMargin: string;
  liquidationPrice: string | null;
  updatedAt: Date;
}

/**
 * PortfolioRebalancerService â€” Äá»™ng cÆ¡ tÃ¡i cÃ¢n báº±ng danh má»¥c Ä‘a coin cho Bot PORTFOLIO_REBALANCE.
 *
 * Thay tháº¿ hoÃ n toÃ n `tradeWithPos.py` cá»§a há»‡ cÅ© vá»›i cÃ¡c chuáº©n tÃ i chÃ­nh cháº·t cháº½:
 * - ToÃ n bá»™ tÃ­nh toÃ¡n sá»‘ lÆ°á»£ng / giÃ¡ trá»‹ / giÃ¡ vá»‘n dÃ¹ng BigNumber.js (khÃ´ng float JS).
 * - CÃ´ láº­p hoÃ n toÃ n vá»‹ tháº¿ tá»«ng bot báº±ng báº£ng `bot_position` (Bot A rebalance khÃ´ng bÃ¡n nháº§m coin Bot B).
 * - Thá»±c thi báº¯t buá»™c theo thá»© tá»±: SELL-FIRST (thu USDT vá» vÃ­ kháº£ dá»¥ng) -> BUY-AFTER (mua mÃ£ má»›i).
 * - Chá»‘ng spam lá»‡nh nhá» báº±ng Min Notional (máº·c Ä‘á»‹nh 10 USDT) & Turnover Deadband (máº·c Ä‘á»‹nh 2%).
 * - Idempotency-Key xÃ¡c Ä‘á»‹nh trÆ°á»›c <= 64 kÃ½ tá»± cho tá»«ng lá»‡nh con (an toÃ n khi RabbitMQ retry/replay).
 * - Tá»± Ä‘á»™ng Ä‘á»“ng bá»™ Demand-Driven `@kline` vá»›i BinanceIngestionService khi báº­t/táº¯t bot.
 */
@Injectable()
export class PortfolioRebalancerService {
  private readonly logger = new Logger(PortfolioRebalancerService.name);

  private readonly DEFAULT_MIN_NOTIONAL = '10.00000000';
  private readonly DEFAULT_DEADBAND_PCT = '0.02';
  private readonly MAX_SEEN_CACHE = 5000;

  private readonly activeBots = new Map<number, BotRuntimeState>();
  private readonly processedKeys = new Set<string>();

  // Metrics giÃ¡m sÃ¡t pipeline rebalance
  private totalRebalancesReceived = 0;
  private totalRebalancesExecuted = 0;
  private totalSellOrdersTriggered = 0;
  private totalBuyOrdersTriggered = 0;
  private totalSkippedStale = 0;
  private totalSkippedDuplicate = 0;
  private totalSkippedDeadband = 0;
  private totalSkippedMinNotional = 0;
  private totalSkippedNoMatch = 0;
  private totalOrderErrors = 0;
  private lastRebalanceId: string | null = null;
  private lastRebalanceLatencyMs: number | null = null;
  private lastQueueLagMs: number | null = null;

  constructor(
    @InjectRepository(BotConfig)
    private readonly botConfigRepo: Repository<BotConfig>,
    @InjectRepository(BotPosition)
    private readonly botPositionRepo: Repository<BotPosition>,
    private readonly orderService: OrderService,
    private readonly candleAggregator: CandleAggregatorService,
    private readonly universeService: UniverseService,
    private readonly binanceIngestion: BinanceIngestionService,
    @Optional() private readonly botAnalytics?: BotAnalyticsService,
    @Optional() private readonly rabbitmqService?: OrderRabbitmqService,
    @Optional() private readonly modelPortfolioService?: BotModelPortfolioService,
    @Optional()
    @InjectRepository(BotAgent)
    private readonly botAgentRepo?: Repository<BotAgent>,
    @Optional() private readonly futuresPaperEngine?: FuturesPaperEngine,
  ) {}

  async startBot(bot: BotConfig): Promise<void> {
    const params = (bot.parameters || {}) as Partial<PortfolioRebalanceParameters>;

    if (!params.strategyCode || !params.universe || !params.candleInterval) {
      throw new Error(`Portfolio Bot #${bot.id} thiáº¿u tham sá»‘ strategyCode / universe / candleInterval`);
    }

    if (!(KLINE_INTERVALS as string[]).includes(params.candleInterval)) {
      throw new Error(`Portfolio Bot #${bot.id} sá»­ dá»¥ng interval khÃ´ng há»£p lá»‡: ${params.candleInterval}`);
    }

    const budgetBN = new BigNumber(params.budgetUsdt || '0');
    if (!budgetBN.isFinite() || !budgetBN.isGreaterThan(0)) {
      throw new Error(`Portfolio Bot #${bot.id} yÃªu cáº§u budgetUsdt > 0 (hiá»‡n táº¡i: ${params.budgetUsdt})`);
    }

    const state: BotRuntimeState = {
      botId: bot.id,
      botAgentId: bot.botAgentId ?? null,
      userId: bot.userId,
      symbol: (bot.symbol || params.universe).toUpperCase(),
      botType: BotTypeEnum.PORTFOLIO_REBALANCE,
      marketMode: bot.marketMode || MarketModeEnum.SPOT,
      leverage: bot.leverage || 1,
      executionMode: bot.executionMode || ExecutionModeEnum.PAPER,
      credentialId: bot.credentialId ?? null,
      isActive: true,
      strategyCode: params.strategyCode,
      universe: params.universe.toUpperCase(),
      candleInterval: params.candleInterval,
      budgetUsdt: budgetBN.toFixed(8),
      minNotionalUsdt: new BigNumber(params.minNotionalUsdt || this.DEFAULT_MIN_NOTIONAL).toFixed(8),
      turnoverDeadbandPct: new BigNumber(params.turnoverDeadbandPct ?? this.DEFAULT_DEADBAND_PCT).toFixed(6),
      maxStalenessMs: params.maxStalenessMs ?? DEFAULT_REBALANCE_STALENESS_MS[params.candleInterval],
    };

    this.activeBots.set(bot.id, state);
    this.logger.log(
      `Portfolio Bot #${bot.id} active: strategy=[${state.strategyCode}] universe=[${state.universe}] interval=[${state.candleInterval}] budget=[${state.budgetUsdt} USDT]`,
    );

    await this.syncDemandKlineSubscriptions();
  }

  async stopBot(botId: number): Promise<void> {
    if (this.activeBots.delete(botId)) {
      this.logger.log(`Portfolio Bot #${botId} stopped.`);
      await this.syncDemandKlineSubscriptions();
    }
  }

  /**
   * Gom há»£p nháº¥t (universe Ã— interval) cá»§a táº¥t cáº£ Portfolio Bot Ä‘ang báº­t
   * vÃ  cáº­p nháº­t Demand-Driven `@kline` cho BinanceIngestionService.
   */
  async syncDemandKlineSubscriptions(): Promise<void> {
    const targets = new Map<string, Set<KlineInterval>>();

    for (const bot of this.activeBots.values()) {
      if (!bot.universe || !bot.candleInterval) continue;
      const snapshot = await this.universeService.getUniverse(bot.universe, bot.marketMode || MarketModeEnum.SPOT);
      const symbols =
        snapshot && snapshot.symbols.length > 0
          ? snapshot.symbols
          : this.candleAggregator
              .getSupportedSymbols()
              .slice(0, 30)
              .map((s) => s.symbol);

      for (const sym of symbols) {
        let set = targets.get(sym);
        if (!set) {
          set = new Set<KlineInterval>();
          targets.set(sym, set);
        }
        set.add(bot.candleInterval);
      }
    }

    // Bá»• sung nhu cáº§u kline cho toÃ n bá»™ BotAgent Ä‘ang ACTIVE (Ä‘á»ƒ Model Portfolio luÃ´n nháº­n náº¿n Ä‘Ã³ng ká»ƒ cáº£ khi chÆ°a cÃ³ user copy)
    if (this.botAgentRepo) {
      const activeAgents = await this.botAgentRepo.find({
        where: { status: BotAgentStatusEnum.ACTIVE },
      });
      for (const agent of activeAgents) {
        if (!agent.universe || !agent.candleInterval) continue;
        if (!(KLINE_INTERVALS as string[]).includes(agent.candleInterval)) continue;
        const marketMode = agent.mode === 'FUTURES_LONG_SHORT' ? MarketModeEnum.FUTURES : MarketModeEnum.SPOT;
        const snapshot = await this.universeService.getUniverse(agent.universe, marketMode);
        const symbols =
          snapshot && snapshot.symbols.length > 0
            ? snapshot.symbols
            : this.candleAggregator
                .getSupportedSymbols()
                .slice(0, 30)
                .map((s) => s.symbol);

        for (const sym of symbols) {
          let set = targets.get(sym);
          if (!set) {
            set = new Set<KlineInterval>();
            targets.set(sym, set);
          }
          set.add(agent.candleInterval as KlineInterval);
        }
      }
    }

    await this.binanceIngestion.syncDemandKlineTargets(targets);
  }

  /**
   * Xá»­ lÃ½ TargetPortfolioPayload nháº­n tá»« RabbitMQ queue `trading.rebalance`.
   */
  async handleRebalance(payload: unknown): Promise<'ACK' | 'NACK'> {
    if (!this.isValidPayload(payload)) {
      this.logger.warn(`Malformed portfolio rebalance payload, routing to DLQ: ${JSON.stringify(payload)}`);
      return 'NACK';
    }

    const now = Date.now();
    this.totalRebalancesReceived += 1;
    this.lastRebalanceId = payload.rebalanceId;
    this.lastQueueLagMs = Math.max(0, now - payload.generatedAt);

    // Cháº¿ Ä‘á»™ Spot Long-Only: validate tá»•ng trá»ng sá»‘ <= 1 vÃ  khÃ´ng cÃ³ trá»ng sá»‘ Ã¢m
    if (payload.mode === 'SPOT_LONG_ONLY') {
      let weightSum = new BigNumber(0);
      for (const alloc of payload.allocations) {
        const w = new BigNumber(alloc.weight);
        if (!w.isFinite() || w.isLessThan(0)) {
          this.logger.warn(
            `Rejected SPOT_LONG_ONLY rebalance [${payload.rebalanceId}] due to negative/invalid weight on ${alloc.symbol}: ${alloc.weight}`,
          );
          return 'NACK';
        }
        weightSum = weightSum.plus(w);
      }
      if (weightSum.isGreaterThan('1.0001')) {
        this.logger.warn(
          `Rejected SPOT_LONG_ONLY rebalance [${payload.rebalanceId}] due to sum(weights)=${weightSum.toFixed(6)} > 1.0`,
        );
        return 'NACK';
      }
    } else if (payload.mode === 'FUTURES_LONG_SHORT') {
      let absSum = new BigNumber(0);
      for (const alloc of payload.allocations) {
        const w = new BigNumber(alloc.weight);
        if (!w.isFinite()) {
          this.logger.warn(
            `Rejected FUTURES_LONG_SHORT rebalance [${payload.rebalanceId}] due to invalid weight on ${alloc.symbol}: ${alloc.weight}`,
          );
          return 'NACK';
        }
        absSum = absSum.plus(w.abs());
      }
      if (absSum.isGreaterThan('1.0001')) {
        this.logger.warn(
          `Rejected FUTURES_LONG_SHORT rebalance [${payload.rebalanceId}] due to sum(|weights|)=${absSum.toFixed(6)} > 1.0`,
        );
        return 'NACK';
      }
    }

    // 1. Cáº­p nháº­t Virtual Model Portfolio cá»§a BotAgent (Táº§ng 1 Bot Profit - Ä‘á»™c láº­p sá»‘ lÆ°á»£ng copier)
    if (this.modelPortfolioService) {
      try {
        await this.modelPortfolioService.onAgentRebalance(payload);
      } catch (err) {
        this.logger.warn(`Model portfolio update error for [${payload.rebalanceId}]: ${(err as Error).message}`);
      }
    }

    // 2. Fan-out tá»›i toÃ n bá»™ BotSubscription Ä‘ang active (khá»›p theo botAgentId hoáº·c strategyCode + interval)
    const matchingBots = Array.from(this.activeBots.values()).filter((b) => {
      if (!b.isActive) return false;
      if (payload.botAgentId !== undefined && b.botAgentId === payload.botAgentId) {
        return true;
      }
      return b.strategyCode === payload.strategyCode && b.candleInterval === payload.interval;
    });

    if (matchingBots.length === 0) {
      this.totalSkippedNoMatch += 1;
      return 'ACK';
    }

    for (const bot of matchingBots) {
      await this.executeBotRebalance(bot, payload, now);
    }

    return 'ACK';
  }

  /**
   * Thuáº­t toÃ¡n thuáº§n (BigNumber.js) tÃ­nh káº¿ hoáº¡ch Sell-First -> Buy-After cho 1 Bot.
   */
  computeRebalancePlan(
    bot: BotRuntimeState,
    currentPositions: BotPosition[],
    payload: TargetPortfolioPayload,
  ): RebalancePlan {
    const budgetUsdtBN = new BigNumber(bot.budgetUsdt || '0');
    const minNotionalBN = new BigNumber(bot.minNotionalUsdt || this.DEFAULT_MIN_NOTIONAL);
    const deadbandUsdtBN = budgetUsdtBN.multipliedBy(bot.turnoverDeadbandPct || this.DEFAULT_DEADBAND_PCT);

    const posMap = new Map<string, BotPosition>();
    for (const pos of currentPositions) {
      const qtyBN = new BigNumber(pos.quantity);
      if (qtyBN.isGreaterThan(0)) {
        posMap.set(pos.symbol.toUpperCase(), pos);
      }
    }

    const allocMap = new Map<string, { weight: string; refPrice: string }>();
    for (const alloc of payload.allocations) {
      const sym = alloc.symbol.trim().toUpperCase();
      allocMap.set(sym, { weight: alloc.weight, refPrice: alloc.refPrice });
    }

    const allSymbols = new Set<string>([...posMap.keys(), ...allocMap.keys()]);
    const sellOrders: RebalanceLegOrder[] = [];
    const buyOrders: RebalanceLegOrder[] = [];
    let skippedDeadband = 0;
    let skippedMinNotional = 0;

    for (const symbol of allSymbols) {
      const pos = posMap.get(symbol);
      const alloc = allocMap.get(symbol);

      const curQtyBN = pos ? new BigNumber(pos.quantity) : new BigNumber(0);
      const targetWeightBN = alloc ? new BigNumber(alloc.weight) : new BigNumber(0);

      // Æ¯u tiÃªn giÃ¡ live má»›i nháº¥t tá»« Market Data Hub, fallback refPrice cá»§a payload
      const liveTick = this.candleAggregator.getLatestPrice(symbol);
      const priceStr = liveTick?.price || alloc?.refPrice || pos?.avgEntryPrice;
      const priceBN = new BigNumber(priceStr || '0');
      if (!priceBN.isFinite() || !priceBN.isGreaterThan(0)) {
        this.logger.warn(`[RebalanceSkipPrice] Bot #${bot.botId} missing valid price for ${symbol}, skipping.`);
        continue;
      }

      const curUsdtBN = curQtyBN.multipliedBy(priceBN);
      const targetUsdtBN = budgetUsdtBN.multipliedBy(targetWeightBN);
      const deltaUsdtBN = targetUsdtBN.minus(curUsdtBN);
      const absDeltaUsdtBN = deltaUsdtBN.abs();

      const isFullExit = targetUsdtBN.isZero() && curQtyBN.isGreaterThan(0);

      // Min Notional check (Ã¡p dá»¥ng cho cáº£ full exit náº¿u cÃ²n bá»¥i < minNotional)
      if (absDeltaUsdtBN.isLessThan(minNotionalBN)) {
        skippedMinNotional += 1;
        continue;
      }

      // Deadband check (khÃ´ng cháº·n full exit khi coin bá»‹ loáº¡i khá»i rá»• má»›i!)
      if (!isFullExit && absDeltaUsdtBN.isLessThan(deadbandUsdtBN)) {
        skippedDeadband += 1;
        continue;
      }

      const symInfo = this.candleAggregator.getSymbolInfo?.(symbol);
      const qtyDecimals = symInfo?.quantityDecimals ?? 6;

      if (deltaUsdtBN.isLessThan(0)) {
        const rawSellQty = isFullExit ? curQtyBN : BigNumber.min(curQtyBN, absDeltaUsdtBN.dividedBy(priceBN));
        const flooredQty = rawSellQty.decimalPlaces(qtyDecimals, BigNumber.ROUND_DOWN);
        if (flooredQty.isGreaterThan(0)) {
          sellOrders.push({
            symbol,
            side: OrderSideEnum.SELL,
            quantity: flooredQty.toFixed(8),
            estPrice: priceBN.toFixed(8),
            estNotionalUsdt: flooredQty.multipliedBy(priceBN).toFixed(8),
            isFullExit,
          });
        }
      } else if (deltaUsdtBN.isGreaterThan(0)) {
        const rawBuyQty = deltaUsdtBN.dividedBy(priceBN);
        const flooredQty = rawBuyQty.decimalPlaces(qtyDecimals, BigNumber.ROUND_DOWN);
        if (flooredQty.isGreaterThan(0)) {
          buyOrders.push({
            symbol,
            side: OrderSideEnum.BUY,
            quantity: flooredQty.toFixed(8),
            estPrice: priceBN.toFixed(8),
            estNotionalUsdt: flooredQty.multipliedBy(priceBN).toFixed(8),
            isFullExit: false,
          });
        }
      }
    }

    return {
      sellOrders,
      buyOrders,
      skippedDeadband,
      skippedMinNotional,
    };
  }

  private async executeBotRebalance(bot: BotRuntimeState, payload: TargetPortfolioPayload, now: number): Promise<void> {
    // 1. Staleness Guard
    const maxStalenessMs = bot.maxStalenessMs ?? DEFAULT_REBALANCE_STALENESS_MS[payload.interval];
    const ageMs = now - payload.candleCloseTime;
    if (ageMs > maxStalenessMs) {
      this.totalSkippedStale += 1;
      this.logger.warn(
        `[RebalanceStale] Bot #${bot.botId} ignored stale rebalance [${payload.rebalanceId}] (age=${ageMs}ms > max=${maxStalenessMs}ms)`,
      );
      return;
    }

    // 2. Deduplication per (botId, rebalanceId)
    const dedupKey = `${bot.botId}:${payload.rebalanceId}`;
    if (this.processedKeys.has(dedupKey)) {
      this.totalSkippedDuplicate += 1;
      return;
    }

    const marketMode = bot.marketMode || MarketModeEnum.SPOT;
    const isPaperMode = !bot.executionMode || bot.executionMode === ExecutionModeEnum.PAPER;

    // NhÃ¡nh FUTURES_LONG_SHORT Paper Trading (Isolated Margin + One-Way Mode)
    if (marketMode === MarketModeEnum.FUTURES && isPaperMode && this.futuresPaperEngine) {
      await this.executeFuturesPaperRebalance(bot, payload, dedupKey);
      return;
    }

    // NhÃ¡nh FUTURES_LONG_SHORT Live Trading (Binance Futures Testnet / Production)
    if (marketMode === MarketModeEnum.FUTURES && !isPaperMode) {
      await this.executeFuturesLiveRebalance(bot, payload, dedupKey);
      return;
    }

    // Nhánh FUTURES_LONG_SHORT Live Trading (Binance Futures Testnet / Production)
    if (marketMode === MarketModeEnum.FUTURES && !isPaperMode) {
      await this.executeFuturesLiveRebalance(bot, payload, dedupKey);
      return;
    }

    const currentPositions = await this.botPositionRepo.find({
      where: {
        botId: bot.botId,
        marketMode,
        positionSide: PositionSideEnum.LONG,
      },
    });

    const plan = this.computeRebalancePlan(bot, currentPositions, payload);
    this.totalSkippedDeadband += plan.skippedDeadband;
    this.totalSkippedMinNotional += plan.skippedMinNotional;

    let executedCount = 0;

    // 3. PHASE 1: SELL-FIRST (giáº£i phÃ³ng USDT tá»« cÃ¡c mÃ£ giáº£m tá»· trá»ng hoáº·c bá»‹ loáº¡i khá»i rá»•)
    for (const leg of plan.sellOrders) {
      const ok = await this.executeLegOrder(bot, payload, leg, marketMode);
      if (ok) {
        executedCount += 1;
        this.totalSellOrdersTriggered += 1;
      }
    }

    // 4. PHASE 2: BUY-AFTER (mua cÃ¡c mÃ£ tÄƒng tá»· trá»ng / mÃ£ má»›i trong danh má»¥c)
    for (const leg of plan.buyOrders) {
      const ok = await this.executeLegOrder(bot, payload, leg, marketMode);
      if (ok) {
        executedCount += 1;
        this.totalBuyOrdersTriggered += 1;
      }
    }

    this.rememberProcessed(dedupKey);
    this.totalRebalancesExecuted += 1;
    this.lastRebalanceLatencyMs = Math.max(0, Date.now() - payload.candleCloseTime);

    await this.botConfigRepo.update(
      { id: bot.botId },
      {
        lastSignal: `REB:${plan.sellOrders.length}S/${plan.buyOrders.length}B`,
        lastRunAt: new Date(),
      },
    );

    if (executedCount > 0) {
      await this.botConfigRepo.increment({ id: bot.botId }, 'totalTradesCount', executedCount);
    }

    this.logger.log(
      `[RebalanceDone] Bot #${bot.botId} [${payload.rebalanceId}] executed ${plan.sellOrders.length} SELL -> ${plan.buyOrders.length} BUY (skippedDeadband=${plan.skippedDeadband}, skippedMinNotional=${plan.skippedMinNotional}, latency=${this.lastRebalanceLatencyMs}ms)`,
    );

    if (this.rabbitmqService?.publishEvent) {
      const ts = Date.now();
      const lastSignal = `REB:${plan.sellOrders.length}S/${plan.buyOrders.length}B`;
      void this.rabbitmqService.publishEvent({
        event: 'bot.status',
        botId: bot.botId,
        userId: bot.userId,
        botType: BotTypeEnum.PORTFOLIO_REBALANCE,
        executionMode: bot.executionMode || ExecutionModeEnum.PAPER,
        isActive: true,
        lastSignal,
        lastRunAt: new Date(ts).toISOString(),
        timestamp: ts,
      });
      void this.rabbitmqService.publishEvent({
        event: 'bot.execution',
        botId: bot.botId,
        userId: bot.userId,
        action: 'REBALANCE',
        symbol: bot.universe || bot.symbol,
        executionMode: bot.executionMode || ExecutionModeEnum.PAPER,
        summary: `Rebalance ${payload.strategyCode} (${payload.interval}): ${plan.sellOrders.length} SELL -> ${plan.buyOrders.length} BUY (${executedCount} filled)`,
        timestamp: ts,
      });
    }

    if (this.botAnalytics) {
      void this.botAnalytics.captureBotSnapshotById(bot.botId, 'REBALANCE');
    }
  }

  /**
   * Rebalance Paper Trading cho USDT-M Futures (Isolated Margin + One-Way Mode):
   * - Cho phÃ©p weight Ã¢m (SHORT) & dÆ°Æ¡ng (LONG), nhÃ¢n Ä‘Ã²n báº©y (1x..5x).
   * - ÄÃ³ng/giáº£m vá»‹ tháº¿ trÆ°á»›c (giáº£i phÃ³ng kÃ½ quá»¹ USDT) rá»“i má»›i má»Ÿ/tÄƒng vá»‹ tháº¿ má»›i.
   */
  private async executeFuturesPaperRebalance(
    bot: BotRuntimeState,
    payload: TargetPortfolioPayload,
    dedupKey: string,
  ): Promise<void> {
    if (!this.futuresPaperEngine) return;

    const leverage = Math.max(1, Math.min(bot.leverage || 1, 5));
    const budgetUsdtBN = new BigNumber(bot.budgetUsdt || '0');
    const grossCapacityBN = budgetUsdtBN.multipliedBy(leverage);
    const minNotionalBN = new BigNumber(bot.minNotionalUsdt || this.DEFAULT_MIN_NOTIONAL);
    const deadbandUsdtBN = grossCapacityBN.multipliedBy(bot.turnoverDeadbandPct || this.DEFAULT_DEADBAND_PCT);

    const openPositions = await this.botPositionRepo.find({
      where: { botId: bot.botId, marketMode: MarketModeEnum.FUTURES },
    });

    const curSignedMap = new Map<string, { signedQty: BigNumber; avgPrice: string }>();
    for (const p of openPositions) {
      const q = new BigNumber(p.quantity);
      if (q.isGreaterThan(0)) {
        const signed = p.positionSide === PositionSideEnum.SHORT ? q.negated() : q;
        curSignedMap.set(p.symbol.toUpperCase(), { signedQty: signed, avgPrice: p.avgEntryPrice });
      }
    }

    const allocMap = new Map<string, { weight: BigNumber; refPrice: string }>();
    for (const a of payload.allocations) {
      const sym = a.symbol.trim().toUpperCase();
      allocMap.set(sym, { weight: new BigNumber(a.weight || '0'), refPrice: a.refPrice });
    }

    const allSymbols = new Set<string>([...curSignedMap.keys(), ...allocMap.keys()]);
    const closeOrReduceTasks: { symbol: string; targetSignedQty: string; markPrice: string }[] = [];
    const openOrIncreaseTasks: { symbol: string; targetSignedQty: string; markPrice: string }[] = [];

    for (const sym of allSymbols) {
      const cur = curSignedMap.get(sym);
      const alloc = allocMap.get(sym);
      const curSignedBN = cur ? cur.signedQty : new BigNumber(0);
      const targetWeightBN = alloc ? alloc.weight : new BigNumber(0);

      const markObj = this.candleAggregator.getFuturesMarkPrice?.(sym);
      const liveTick = this.candleAggregator.getLatestPrice(sym);
      const priceStr = markObj?.markPrice || liveTick?.price || alloc?.refPrice || cur?.avgPrice;
      const priceBN = new BigNumber(priceStr || '0');
      if (!priceBN.isFinite() || !priceBN.isGreaterThan(0)) continue;

      const targetNotionalBN = grossCapacityBN.multipliedBy(targetWeightBN);
      const curNotionalBN = curSignedBN.multipliedBy(priceBN);
      const deltaNotionalAbs = targetNotionalBN.minus(curNotionalBN).abs();
      const isFullExit = targetWeightBN.isZero() && !curSignedBN.isZero();

      if (!isFullExit && deltaNotionalAbs.isLessThan(deadbandUsdtBN)) {
        this.totalSkippedDeadband += 1;
        continue;
      }
      if (!isFullExit && deltaNotionalAbs.isLessThan(minNotionalBN)) {
        this.totalSkippedMinNotional += 1;
        continue;
      }

      const targetSignedQty = isFullExit
        ? '0.00000000'
        : targetNotionalBN.dividedBy(priceBN).toFixed(8, BigNumber.ROUND_DOWN);

      const isReducingOrClosing =
        isFullExit ||
        (!curSignedBN.isZero() && targetNotionalBN.abs().isLessThan(curNotionalBN.abs())) ||
        (!curSignedBN.isZero() && !targetWeightBN.isZero() && curSignedBN.isPositive() !== targetWeightBN.isPositive());

      const task = { symbol: sym, targetSignedQty, markPrice: priceBN.toFixed(8) };
      if (isReducingOrClosing) {
        closeOrReduceTasks.push(task);
      } else {
        openOrIncreaseTasks.push(task);
      }
    }

    let executedCount = 0;
    let totalRealizedPnlDelta = new BigNumber(0);

    for (const task of [...closeOrReduceTasks, ...openOrIncreaseTasks]) {
      try {
        const res = await this.futuresPaperEngine.rebalancePositionToTarget({
          bot: {
            botId: bot.botId,
            userId: bot.userId,
            leverage,
            executionMode: ExecutionModeEnum.PAPER,
          },
          symbol: task.symbol,
          targetSignedQty: task.targetSignedQty,
          markPrice: task.markPrice,
          rebalanceId: payload.rebalanceId,
        });
        executedCount += res.ordersExecuted;
        totalRealizedPnlDelta = totalRealizedPnlDelta.plus(res.realizedPnlDelta);
      } catch (err) {
        this.totalOrderErrors += 1;
        this.logger.error(`[FuturesRebalanceError] Bot #${bot.botId} ${task.symbol} failed: ${(err as Error).message}`);
      }
    }

    this.rememberProcessed(dedupKey);
    this.totalRebalancesExecuted += 1;
    this.lastRebalanceLatencyMs = Math.max(0, Date.now() - payload.candleCloseTime);

    const botEntity = await this.botConfigRepo.findOne({ where: { id: bot.botId } });
    if (botEntity) {
      botEntity.lastSignal = `FUT:${closeOrReduceTasks.length}C/${openOrIncreaseTasks.length}O`;
      botEntity.lastRunAt = new Date();
      botEntity.totalTradesCount = (botEntity.totalTradesCount || 0) + executedCount;
      if (!totalRealizedPnlDelta.isZero()) {
        botEntity.realizedPnl = new BigNumber(botEntity.realizedPnl || '0').plus(totalRealizedPnlDelta).toFixed(8);
      }
      await this.botConfigRepo.save(botEntity);
    }

    if (this.botAnalytics) {
      void this.botAnalytics.captureBotSnapshotById(bot.botId, 'REBALANCE');
    }
  }

  /**
   * Rebalance LIVE Trading cho USDT-M Futures (Binance Futures Testnet / Production):
   * - Gá»­i lá»‡nh qua OrderService -> BinanceFuturesExecutionAdapter (/fapi/v1/order, ISOLATED, leverage <= 5x).
   * - TÃ¡ch Flip (LONG <-> SHORT) thÃ nh 2 bÆ°á»›c tuáº§n tá»± (reduceOnly=true Ä‘Ã³ng chiá»u cÅ© -> má»Ÿ chiá»u má»›i).
   * - Chá» káº¿t quáº£ khá»›p tháº­t (waitForLiveOrderCompletion) rá»“i cáº­p nháº­t bot_position theo sá»‘ khá»›p thá»±c táº¿.
   */
  private async executeFuturesLiveRebalance(
    bot: BotRuntimeState,
    payload: TargetPortfolioPayload,
    dedupKey: string,
  ): Promise<void> {
    const leverage = Math.max(1, Math.min(bot.leverage || 1, 5));
    const budgetUsdtBN = new BigNumber(bot.budgetUsdt || '0');
    const grossCapacityBN = budgetUsdtBN.multipliedBy(leverage);
    const minNotionalBN = new BigNumber(bot.minNotionalUsdt || this.DEFAULT_MIN_NOTIONAL);
    const deadbandUsdtBN = grossCapacityBN.multipliedBy(bot.turnoverDeadbandPct || this.DEFAULT_DEADBAND_PCT);

    const openPositions = await this.botPositionRepo.find({
      where: { botId: bot.botId, marketMode: MarketModeEnum.FUTURES },
    });

    const posBySym = new Map<string, BotPosition>();
    for (const p of openPositions) {
      if (new BigNumber(p.quantity).isGreaterThan(0)) {
        posBySym.set(p.symbol.toUpperCase(), p);
      }
    }

    const allocMap = new Map<string, { weight: BigNumber; refPrice: string }>();
    for (const a of payload.allocations) {
      const sym = a.symbol.trim().toUpperCase();
      allocMap.set(sym, { weight: new BigNumber(a.weight || '0'), refPrice: a.refPrice });
    }

    const allSymbols = new Set<string>([...posBySym.keys(), ...allocMap.keys()]);
    type LiveFutTask = {
      symbol: string;
      curPos: BotPosition | null;
      curSignedBN: BigNumber;
      targetSignedBN: BigNumber;
      priceBN: BigNumber;
      isReducingOrClosing: boolean;
    };
    const closeTasks: LiveFutTask[] = [];
    const openTasks: LiveFutTask[] = [];

    for (const sym of allSymbols) {
      const curPos = posBySym.get(sym) || null;
      const alloc = allocMap.get(sym);
      const curSignedBN = curPos
        ? curPos.positionSide === PositionSideEnum.SHORT
          ? new BigNumber(curPos.quantity).negated()
          : new BigNumber(curPos.quantity)
        : new BigNumber(0);
      const targetWeightBN = alloc ? alloc.weight : new BigNumber(0);

      const markObj = this.candleAggregator.getFuturesMarkPrice?.(sym);
      const liveTick = this.candleAggregator.getLatestPrice(sym);
      const priceStr = markObj?.markPrice || liveTick?.price || alloc?.refPrice || curPos?.avgEntryPrice;
      const priceBN = new BigNumber(priceStr || '0');
      if (!priceBN.isFinite() || !priceBN.isGreaterThan(0)) continue;

      const targetNotionalBN = grossCapacityBN.multipliedBy(targetWeightBN);
      const curNotionalBN = curSignedBN.multipliedBy(priceBN);
      const deltaNotionalAbs = targetNotionalBN.minus(curNotionalBN).abs();
      const isFullExit = targetWeightBN.isZero() && !curSignedBN.isZero();

      if (!isFullExit && deltaNotionalAbs.isLessThan(deadbandUsdtBN)) {
        this.totalSkippedDeadband += 1;
        continue;
      }
      if (!isFullExit && deltaNotionalAbs.isLessThan(minNotionalBN)) {
        this.totalSkippedMinNotional += 1;
        continue;
      }

      const targetSignedBN = isFullExit
        ? new BigNumber(0)
        : new BigNumber(targetNotionalBN.dividedBy(priceBN).toFixed(8, BigNumber.ROUND_DOWN));
      const isReducingOrClosing =
        isFullExit ||
        (!curSignedBN.isZero() && targetNotionalBN.abs().isLessThan(curNotionalBN.abs())) ||
        (!curSignedBN.isZero() && !targetWeightBN.isZero() && curSignedBN.isPositive() !== targetWeightBN.isPositive());

      const task: LiveFutTask = { symbol: sym, curPos, curSignedBN, targetSignedBN, priceBN, isReducingOrClosing };
      if (isReducingOrClosing) {
        closeTasks.push(task);
      } else {
        openTasks.push(task);
      }
    }

    let executedCount = 0;

    const sendLiveFuturesOrder = async (
      sym: string,
      side: OrderSideEnum,
      positionSide: PositionSideEnum,
      qtyStr: string,
      reduceOnly: boolean,
      tag: string,
      priceFallback: string,
    ): Promise<{ filledQty: string; execPrice: string } | null> => {
      const idemKey = this.buildIdempotencyKey(bot.botId, `${payload.rebalanceId}:${tag}`, sym, side);
      const res = await this.orderService.createOrder(bot.userId, idemKey, {
        symbol: sym,
        side,
        type: OrderTypeEnum.MARKET,
        quantity: qtyStr,
        botId: bot.botId,
        marketMode: MarketModeEnum.FUTURES,
        positionSide,
        leverage,
        reduceOnly,
        executionMode: bot.executionMode,
        credentialId: bot.credentialId ?? undefined,
      });
      if (res.idempotentReplay) {
        this.totalSkippedDuplicate += 1;
        return null;
      }
      if (res.order?.id && this.orderService.waitForLiveOrderCompletion) {
        const finalOrder = await this.orderService.waitForLiveOrderCompletion(res.order.id, 8000);
        if (
          !finalOrder ||
          finalOrder.status === OrderStatusEnum.REJECTED ||
          finalOrder.status === OrderStatusEnum.CANCELLED ||
          new BigNumber(finalOrder.filledQuantity || '0').isLessThanOrEqualTo(0)
        ) {
          this.totalOrderErrors += 1;
          return null;
        }
        return {
          filledQty: finalOrder.filledQuantity,
          execPrice: finalOrder.averageFillPrice || finalOrder.price || priceFallback,
        };
      }
      return { filledQty: qtyStr, execPrice: res.order?.price || priceFallback };
    };

    const upsertLiveFuturesPosition = async (
      sym: string,
      positionSide: PositionSideEnum,
      isClosing: boolean,
      filledQtyStr: string,
      execPriceStr: string,
    ) => {
      let pos = await this.botPositionRepo.findOne({
        where: { botId: bot.botId, symbol: sym, marketMode: MarketModeEnum.FUTURES, positionSide },
      });
      if (!pos) {
        pos = this.botPositionRepo.create({
          botId: bot.botId,
          symbol: sym,
          marketMode: MarketModeEnum.FUTURES,
          executionMode: bot.executionMode || ExecutionModeEnum.BINANCE_TESTNET,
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
      const fillQty = new BigNumber(filledQtyStr);
      const fillPx = new BigNumber(execPriceStr);

      if (isClosing) {
        const remQty = BigNumber.max(new BigNumber(0), oldQty.minus(fillQty));
        pos.quantity = remQty.isGreaterThan('0.00000001') ? remQty.toFixed(8) : '0.00000000';
        pos.isolatedMargin = remQty.isGreaterThan('0.00000001')
          ? remQty.multipliedBy(oldAvg).dividedBy(leverage).toFixed(8)
          : '0.00000000';
        if (remQty.isLessThanOrEqualTo('0.00000001')) {
          pos.avgEntryPrice = '0.00000000';
          pos.liquidationPrice = null;
        } else {
          pos.liquidationPrice = computeIsolatedLiquidationPrice(
            positionSide,
            pos.avgEntryPrice,
            leverage,
            pos.isolatedMargin,
            pos.quantity,
            sym,
          );
        }
      } else {
        const newQty = oldQty.plus(fillQty);
        const newAvg = oldQty.isZero()
          ? fillPx
          : oldQty.multipliedBy(oldAvg).plus(fillQty.multipliedBy(fillPx)).dividedBy(newQty);
        pos.quantity = newQty.toFixed(8);
        pos.avgEntryPrice = newAvg.toFixed(8);
        pos.leverage = leverage;
        pos.isolatedMargin = newQty.multipliedBy(newAvg).dividedBy(leverage).toFixed(8);
        pos.liquidationPrice = computeIsolatedLiquidationPrice(
          positionSide,
          pos.avgEntryPrice,
          leverage,
          pos.isolatedMargin,
          pos.quantity,
          sym,
        );
      }
      await this.botPositionRepo.save(pos);
    };

    for (const task of [...closeTasks, ...openTasks]) {
      try {
        const isFlip =
          !task.curSignedBN.isZero() &&
          !task.targetSignedBN.isZero() &&
          task.curSignedBN.isPositive() !== task.targetSignedBN.isPositive();

        if (isFlip && task.curPos) {
          const closeSide = task.curPos.positionSide === PositionSideEnum.LONG ? OrderSideEnum.SELL : OrderSideEnum.BUY;
          const closed = await sendLiveFuturesOrder(
            task.symbol,
            closeSide,
            task.curPos.positionSide,
            task.curPos.quantity,
            true,
            'flip-close',
            task.priceBN.toFixed(8),
          );
          if (closed) {
            executedCount += 1;
            await upsertLiveFuturesPosition(
              task.symbol,
              task.curPos.positionSide,
              true,
              closed.filledQty,
              closed.execPrice,
            );
          }
          const newSide = task.targetSignedBN.isGreaterThan(0) ? PositionSideEnum.LONG : PositionSideEnum.SHORT;
          const openOrderSide = newSide === PositionSideEnum.LONG ? OrderSideEnum.BUY : OrderSideEnum.SELL;
          const opened = await sendLiveFuturesOrder(
            task.symbol,
            openOrderSide,
            newSide,
            task.targetSignedBN.abs().toFixed(8, BigNumber.ROUND_DOWN),
            false,
            'flip-open',
            task.priceBN.toFixed(8),
          );
          if (opened) {
            executedCount += 1;
            await upsertLiveFuturesPosition(task.symbol, newSide, false, opened.filledQty, opened.execPrice);
          }
        } else if (task.targetSignedBN.isZero() && task.curPos) {
          const closeSide = task.curPos.positionSide === PositionSideEnum.LONG ? OrderSideEnum.SELL : OrderSideEnum.BUY;
          const closed = await sendLiveFuturesOrder(
            task.symbol,
            closeSide,
            task.curPos.positionSide,
            task.curPos.quantity,
            true,
            'close',
            task.priceBN.toFixed(8),
          );
          if (closed) {
            executedCount += 1;
            await upsertLiveFuturesPosition(
              task.symbol,
              task.curPos.positionSide,
              true,
              closed.filledQty,
              closed.execPrice,
            );
          }
        } else if (task.curSignedBN.isZero() || task.targetSignedBN.abs().isGreaterThan(task.curSignedBN.abs())) {
          const targetSide = task.targetSignedBN.isGreaterThan(0) ? PositionSideEnum.LONG : PositionSideEnum.SHORT;
          const openOrderSide = targetSide === PositionSideEnum.LONG ? OrderSideEnum.BUY : OrderSideEnum.SELL;
          const deltaQty = task.targetSignedBN.abs().minus(task.curSignedBN.abs()).toFixed(8, BigNumber.ROUND_DOWN);
          const opened = await sendLiveFuturesOrder(
            task.symbol,
            openOrderSide,
            targetSide,
            deltaQty,
            false,
            'open',
            task.priceBN.toFixed(8),
          );
          if (opened) {
            executedCount += 1;
            await upsertLiveFuturesPosition(task.symbol, targetSide, false, opened.filledQty, opened.execPrice);
          }
        } else if (task.curPos) {
          const reduceSide =
            task.curPos.positionSide === PositionSideEnum.LONG ? OrderSideEnum.SELL : OrderSideEnum.BUY;
          const reduceQty = task.curSignedBN.abs().minus(task.targetSignedBN.abs()).toFixed(8, BigNumber.ROUND_DOWN);
          const reduced = await sendLiveFuturesOrder(
            task.symbol,
            reduceSide,
            task.curPos.positionSide,
            reduceQty,
            true,
            'reduce',
            task.priceBN.toFixed(8),
          );
          if (reduced) {
            executedCount += 1;
            await upsertLiveFuturesPosition(
              task.symbol,
              task.curPos.positionSide,
              true,
              reduced.filledQty,
              reduced.execPrice,
            );
          }
        }
      } catch (err) {
        this.totalOrderErrors += 1;
        this.logger.error(
          `[FuturesLiveRebalanceError] Bot #${bot.botId} ${task.symbol} failed: ${(err as Error).message}`,
        );
      }
    }

    this.rememberProcessed(dedupKey);
    this.totalRebalancesExecuted += 1;
    this.lastRebalanceLatencyMs = Math.max(0, Date.now() - payload.candleCloseTime);

    await this.botConfigRepo.update(
      { id: bot.botId },
      {
        lastSignal: `FUT-LIVE:${closeTasks.length}C/${openTasks.length}O`,
        lastRunAt: new Date(),
      },
    );
    if (executedCount > 0) {
      await this.botConfigRepo.increment({ id: bot.botId }, 'totalTradesCount', executedCount);
    }
    if (this.botAnalytics) {
      void this.botAnalytics.captureBotSnapshotById(bot.botId, 'REBALANCE');
    }
  }

  private async executeLegOrder(
    bot: BotRuntimeState,
    payload: TargetPortfolioPayload,
    leg: RebalanceLegOrder,
    marketMode: MarketModeEnum,
  ): Promise<boolean> {
    const idempotencyKey = this.buildIdempotencyKey(bot.botId, payload.rebalanceId, leg.symbol, leg.side);

    const isLiveMode = bot.executionMode && bot.executionMode !== ExecutionModeEnum.PAPER;

    try {
      const res = await this.orderService.createOrder(bot.userId, idempotencyKey, {
        symbol: leg.symbol,
        side: leg.side,
        type: OrderTypeEnum.MARKET,
        quantity: leg.quantity,
        botId: bot.botId,
        ...(isLiveMode
          ? {
              executionMode: bot.executionMode,
              credentialId: bot.credentialId ?? undefined,
            }
          : {}),
      });

      if (res.idempotentReplay) {
        this.totalSkippedDuplicate += 1;
        return false;
      }

      let filledQty = leg.quantity;
      let execPrice = res.order?.price || leg.estPrice;

      // á»ž cháº¿ Ä‘á»™ LIVE (Binance Testnet/Production):
      // Báº¯t buá»™c chá» káº¿t quáº£ khá»›p tháº­t tá»« Binance (Ä‘áº£m báº£o Sell-First vá» USDT trÆ°á»›c khi Buy-After)
      // vÃ  chá»‰ cáº­p nháº­t bot_position theo sá»‘ khá»›p THá»°C Táº¾ (trÃ¡nh Position Drift!).
      if (isLiveMode && res.order?.id && this.orderService.waitForLiveOrderCompletion) {
        const finalOrder = await this.orderService.waitForLiveOrderCompletion(res.order.id, 8000);
        if (
          !finalOrder ||
          finalOrder.status === OrderStatusEnum.REJECTED ||
          finalOrder.status === OrderStatusEnum.CANCELLED ||
          new BigNumber(finalOrder.filledQuantity || '0').isLessThanOrEqualTo(0)
        ) {
          this.totalOrderErrors += 1;
          this.logger.warn(
            `[LiveRebalanceNotFilled] Bot #${bot.botId} ${leg.side} ${leg.symbol} ended with status=${finalOrder?.status ?? 'UNKNOWN'} reason=${finalOrder?.rejectReason ?? 'none'}`,
          );
          return false;
        }
        filledQty = finalOrder.filledQuantity;
        execPrice = finalOrder.averageFillPrice || finalOrder.price || leg.estPrice;
      }

      const updatedPos = await this.applyPositionDelta(
        bot.botId,
        leg.symbol,
        marketMode,
        leg.side,
        filledQty,
        execPrice,
        leg.isFullExit,
        bot.executionMode || ExecutionModeEnum.PAPER,
      );

      if (this.rabbitmqService?.publishEvent) {
        const ts = Date.now();
        void this.rabbitmqService.publishEvent({
          event: 'bot.position.updated',
          botId: bot.botId,
          userId: bot.userId,
          symbol: updatedPos.symbol,
          marketMode: updatedPos.marketMode,
          positionSide: updatedPos.positionSide,
          quantity: updatedPos.quantity,
          avgEntryPrice: updatedPos.avgEntryPrice,
          executionMode: updatedPos.executionMode || bot.executionMode || ExecutionModeEnum.PAPER,
          timestamp: ts,
        });
        void this.rabbitmqService.publishEvent({
          event: 'bot.execution',
          botId: bot.botId,
          userId: bot.userId,
          action: 'ORDER',
          symbol: leg.symbol,
          side: leg.side,
          quantity: filledQty,
          price: execPrice,
          executionMode: bot.executionMode || ExecutionModeEnum.PAPER,
          summary: `${leg.side} ${filledQty} ${leg.symbol} @ ${execPrice}${leg.isFullExit ? ' (FULL EXIT)' : ''}`,
          timestamp: ts,
        });
      }

      return true;
    } catch (err) {
      this.totalOrderErrors += 1;
      this.logger.error(
        `[RebalanceOrderError] Bot #${bot.botId} failed ${leg.side} ${leg.quantity} ${leg.symbol} for [${payload.rebalanceId}]: ${(err as Error).message}`,
      );
      if (this.rabbitmqService?.publishEvent) {
        void this.rabbitmqService.publishEvent({
          event: 'bot.execution',
          botId: bot.botId,
          userId: bot.userId,
          action: 'ERROR',
          symbol: leg.symbol,
          side: leg.side,
          quantity: leg.quantity,
          executionMode: bot.executionMode || ExecutionModeEnum.PAPER,
          summary: `Order failed (${leg.side} ${leg.symbol}): ${(err as Error).message}`,
          timestamp: Date.now(),
        });
      }
      return false;
    }
  }

  /**
   * Cáº­p nháº­t sá»• vá»‹ tháº¿ riÃªng `bot_position` sau má»—i lá»‡nh SELL / BUY báº±ng BigNumber.js.
   */
  async applyPositionDelta(
    botId: number,
    symbol: string,
    marketMode: MarketModeEnum,
    side: OrderSideEnum,
    deltaQtyStr: string,
    execPriceStr: string,
    isFullExit = false,
    executionMode: ExecutionModeEnum = ExecutionModeEnum.PAPER,
  ): Promise<BotPosition> {
    const upperSym = symbol.toUpperCase();
    const deltaQtyBN = new BigNumber(deltaQtyStr);
    const execPriceBN = new BigNumber(execPriceStr);

    let pos = await this.botPositionRepo.findOne({
      where: {
        botId,
        symbol: upperSym,
        marketMode,
        positionSide: PositionSideEnum.LONG,
      },
    });

    if (!pos) {
      pos = this.botPositionRepo.create({
        botId,
        symbol: upperSym,
        marketMode,
        executionMode,
        positionSide: PositionSideEnum.LONG,
        quantity: '0.00000000',
        avgEntryPrice: '0.00000000',
        leverage: 1,
        marginMode: MarginModeEnum.ISOLATED,
        isolatedMargin: '0.00000000',
        liquidationPrice: null,
        unrealizedPnl: '0.00000000',
      });
    }

    const oldQtyBN = new BigNumber(pos.quantity);
    const oldAvgBN = new BigNumber(pos.avgEntryPrice);

    if (side === OrderSideEnum.BUY) {
      const newQtyBN = oldQtyBN.plus(deltaQtyBN);
      const totalCostBN = oldQtyBN.multipliedBy(oldAvgBN).plus(deltaQtyBN.multipliedBy(execPriceBN));
      const newAvgBN = newQtyBN.isGreaterThan(0) ? totalCostBN.dividedBy(newQtyBN) : new BigNumber(0);

      pos.quantity = newQtyBN.toFixed(8);
      pos.avgEntryPrice = newAvgBN.toFixed(8);
    } else {
      const remainingBN = isFullExit ? new BigNumber(0) : BigNumber.max(new BigNumber(0), oldQtyBN.minus(deltaQtyBN));
      pos.quantity = remainingBN.toFixed(8);
      if (remainingBN.isZero()) {
        pos.avgEntryPrice = '0.00000000';
      }
    }

    return await this.botPositionRepo.save(pos);
  }

  /**
   * Tráº£ vá» danh sÃ¡ch vá»‹ tháº¿ hiá»‡n táº¡i cá»§a 1 bot kÃ¨m giÃ¡ thá»‹ trÆ°á»ng & Unrealized PnL tÃ­nh báº±ng BigNumber.js.
   */
  async getBotPositions(botId: number): Promise<EnrichedBotPosition[]> {
    const positions = await this.botPositionRepo.find({
      where: { botId },
      order: { symbol: 'ASC' },
    });

    return positions
      .filter((p) => new BigNumber(p.quantity).isGreaterThan(0))
      .map((p) => {
        const qtyBN = new BigNumber(p.quantity);
        const avgBN = new BigNumber(p.avgEntryPrice);
        const tick = this.candleAggregator.getLatestPrice(p.symbol);
        const markPrice = tick?.price || null;

        let marketValueUsdt: string | null = null;
        let unrealizedPnl = p.unrealizedPnl || '0.00000000';

        if (markPrice) {
          const markBN = new BigNumber(markPrice);
          marketValueUsdt = qtyBN.multipliedBy(markBN).toFixed(8);
          const diffBN = p.positionSide === PositionSideEnum.SHORT ? avgBN.minus(markBN) : markBN.minus(avgBN);
          unrealizedPnl = diffBN.multipliedBy(qtyBN).toFixed(8);
        }

        return {
          id: p.id,
          botId: p.botId,
          symbol: p.symbol,
          marketMode: p.marketMode,
          positionSide: p.positionSide,
          quantity: p.quantity,
          avgEntryPrice: p.avgEntryPrice,
          markPrice,
          marketValueUsdt,
          unrealizedPnl,
          leverage: p.leverage,
          marginMode: p.marginMode,
          isolatedMargin: p.isolatedMargin,
          liquidationPrice: p.liquidationPrice,
          updatedAt: p.updatedAt,
        };
      });
  }

  /**
   * Táº¡o Idempotency-Key xÃ¡c Ä‘á»‹nh trÆ°á»›c <= 64 kÃ½ tá»± (dáº¡ng `reb-<botId>-<32_hex_chars>`)
   */
  buildIdempotencyKey(botId: number, rebalanceId: string, symbol: string, side: OrderSideEnum): string {
    const digest = createHash('sha256')
      .update(`${botId}:${rebalanceId}:${symbol.toUpperCase()}:${side}`)
      .digest('hex')
      .slice(0, 32);
    return `reb-${botId}-${digest}`;
  }

  private isValidPayload(raw: unknown): raw is TargetPortfolioPayload {
    if (!raw || typeof raw !== 'object') return false;
    const p = raw as Record<string, unknown>;
    if (
      typeof p.rebalanceId !== 'string' ||
      p.rebalanceId.length === 0 ||
      typeof p.strategyCode !== 'string' ||
      p.strategyCode.length === 0 ||
      (p.mode !== 'SPOT_LONG_ONLY' && p.mode !== 'FUTURES_LONG_SHORT') ||
      typeof p.universe !== 'string' ||
      typeof p.interval !== 'string' ||
      !(KLINE_INTERVALS as string[]).includes(p.interval) ||
      typeof p.candleOpenTime !== 'number' ||
      typeof p.candleCloseTime !== 'number' ||
      typeof p.generatedAt !== 'number' ||
      !Array.isArray(p.allocations)
    ) {
      return false;
    }

    for (const item of p.allocations) {
      if (!item || typeof item !== 'object') return false;
      const a = item as Record<string, unknown>;
      if (
        typeof a.symbol !== 'string' ||
        a.symbol.trim().length === 0 ||
        typeof a.weight !== 'string' ||
        typeof a.refPrice !== 'string'
      ) {
        return false;
      }
      const wBN = new BigNumber(a.weight);
      const pxBN = new BigNumber(a.refPrice);
      if (!wBN.isFinite() || !pxBN.isFinite() || !pxBN.isGreaterThan(0)) {
        return false;
      }
    }

    return true;
  }

  private rememberProcessed(key: string): void {
    this.processedKeys.add(key);
    if (this.processedKeys.size > this.MAX_SEEN_CACHE) {
      const oldest = this.processedKeys.values().next().value;
      if (oldest) this.processedKeys.delete(oldest);
    }
  }

  getStatus(): RebalancePipelineStatus {
    return {
      activePortfolioBots: this.activeBots.size,
      totalRebalancesReceived: this.totalRebalancesReceived,
      totalRebalancesExecuted: this.totalRebalancesExecuted,
      totalSellOrdersTriggered: this.totalSellOrdersTriggered,
      totalBuyOrdersTriggered: this.totalBuyOrdersTriggered,
      totalSkippedStale: this.totalSkippedStale,
      totalSkippedDuplicate: this.totalSkippedDuplicate,
      totalSkippedDeadband: this.totalSkippedDeadband,
      totalSkippedMinNotional: this.totalSkippedMinNotional,
      totalSkippedNoMatch: this.totalSkippedNoMatch,
      totalOrderErrors: this.totalOrderErrors,
      lastRebalanceId: this.lastRebalanceId,
      lastRebalanceLatencyMs: this.lastRebalanceLatencyMs,
      lastQueueLagMs: this.lastQueueLagMs,
    };
  }
}
