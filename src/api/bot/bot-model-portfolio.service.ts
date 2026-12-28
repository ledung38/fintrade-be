import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import BigNumber from 'bignumber.js';
import { CandleAggregatorService } from 'src/api/market/candle-aggregator.service';
import { BotAgentStatusEnum } from 'src/constant/trading.enum';
import { BotAgentEquitySnapshot } from 'src/entities/bot-agent-equity-snapshot.entity';
import { BotAgent, BotAgentModelPositions } from 'src/entities/bot-agent.entity';
import { MoreThanOrEqual, Repository } from 'typeorm';
import {
  BotAnalyticsService,
  EquityMetricsDto,
  EquityPointDto,
  EquityRange,
  computeEquityMetrics,
  resolveRangeStartMs,
} from './bot-analytics.service';
import { TargetPortfolioAllocation, TargetPortfolioPayload } from './bot.interface';

const MODEL_FEE_RATE = new BigNumber('0.001'); // 0.1% chuẩn mỗi chiều khớp Spot
const MODEL_FUTURES_FEE_RATE = new BigNumber('0.0005'); // 0.05% taker Futures
const INITIAL_MODEL_NAV = new BigNumber('100.00000000');

export interface ModelRebalanceOutcome {
  nav: string;
  roiPct: string;
  peakNav: string;
  maxDrawdownPct: string;
  positions: BotAgentModelPositions;
}

/**
 * Hàm thuần (BigNumber.js) mô phỏng chuẩn xác Model Portfolio ảo (NAV khởi đầu = 100.00000000)
 * để chấm điểm Profit / ROI% / MaxDD khách quan của riêng BotAgent, hoàn toàn độc lập với nạp/rút của User.
 */
export function applyModelRebalance(
  currentPositions: BotAgentModelPositions | null | undefined,
  currentPeakNavStr: string,
  currentMaxDdPctStr: string,
  allocations: TargetPortfolioAllocation[],
  priceLookup: (symbol: string) => string | null,
  rebalanceId: string,
  mode: 'SPOT_LONG_ONLY' | 'FUTURES_LONG_SHORT' = 'SPOT_LONG_ONLY',
): ModelRebalanceOutcome {
  if (mode === 'FUTURES_LONG_SHORT') {
    return applyFuturesModelRebalance(
      currentPositions,
      currentPeakNavStr,
      currentMaxDdPctStr,
      allocations,
      priceLookup,
      rebalanceId,
    );
  }
  let cashBN = new BigNumber(currentPositions?.cashUsdt ?? '100.00000000');
  if (!cashBN.isFinite() || cashBN.isLessThan(0)) {
    cashBN = new BigNumber(0);
  }
  let totalFeesBN = new BigNumber(currentPositions?.totalFeesUsdt ?? '0');

  const holdings = new Map<string, { quantity: BigNumber; avgPrice: BigNumber }>();
  for (const [sym, h] of Object.entries(currentPositions?.holdings || {})) {
    const qty = new BigNumber(h.quantity || '0');
    const avg = new BigNumber(h.avgPrice || '0');
    if (qty.isGreaterThan(0)) {
      holdings.set(sym.toUpperCase(), { quantity: qty, avgPrice: avg });
    }
  }

  const allocMap = new Map<string, { weight: BigNumber; refPrice: BigNumber }>();
  for (const a of allocations) {
    const sym = a.symbol.trim().toUpperCase();
    const w = new BigNumber(a.weight || '0');
    const px = new BigNumber(a.refPrice || '0');
    if (w.isFinite() && w.isGreaterThan(0) && px.isFinite() && px.isGreaterThan(0)) {
      allocMap.set(sym, { weight: w, refPrice: px });
    }
  }

  const resolvePrice = (sym: string): BigNumber | null => {
    const live = priceLookup(sym);
    const liveBN = live ? new BigNumber(live) : null;
    if (liveBN && liveBN.isFinite() && liveBN.isGreaterThan(0)) return liveBN;
    const allocPx = allocMap.get(sym)?.refPrice;
    if (allocPx && allocPx.isGreaterThan(0)) return allocPx;
    const holdAvg = holdings.get(sym)?.avgPrice;
    if (holdAvg && holdAvg.isGreaterThan(0)) return holdAvg;
    return null;
  };

  // 1. Mark-to-market tổng NAV trước rebalance
  let totalNavBeforeBN = cashBN;
  for (const [sym, h] of holdings.entries()) {
    const px = resolvePrice(sym);
    if (px) {
      totalNavBeforeBN = totalNavBeforeBN.plus(h.quantity.multipliedBy(px));
    }
  }

  const allSymbols = new Set<string>([...holdings.keys(), ...allocMap.keys()]);

  // 2. SELL-FIRST: bán bớt hoặc thoát hoàn toàn các mã giảm tỷ trọng
  for (const sym of allSymbols) {
    const cur = holdings.get(sym);
    if (!cur || cur.quantity.isLessThanOrEqualTo(0)) continue;
    const px = resolvePrice(sym);
    if (!px) continue;

    const curValBN = cur.quantity.multipliedBy(px);
    const targetWeightBN = allocMap.get(sym)?.weight || new BigNumber(0);
    const targetValBN = totalNavBeforeBN.multipliedBy(targetWeightBN);

    if (targetValBN.isZero()) {
      const fee = curValBN.multipliedBy(MODEL_FEE_RATE);
      cashBN = cashBN.plus(curValBN.minus(fee));
      totalFeesBN = totalFeesBN.plus(fee);
      holdings.delete(sym);
    } else if (curValBN.isGreaterThan(targetValBN)) {
      const sellValBN = curValBN.minus(targetValBN);
      const sellQtyBN = BigNumber.min(cur.quantity, sellValBN.dividedBy(px));
      const actualProceeds = sellQtyBN.multipliedBy(px);
      const fee = actualProceeds.multipliedBy(MODEL_FEE_RATE);
      cashBN = cashBN.plus(actualProceeds.minus(fee));
      totalFeesBN = totalFeesBN.plus(fee);

      const remQty = cur.quantity.minus(sellQtyBN);
      if (remQty.isGreaterThan('0.00000001')) {
        holdings.set(sym, { quantity: remQty, avgPrice: cur.avgPrice });
      } else {
        holdings.delete(sym);
      }
    }
  }

  // 3. BUY-AFTER: mua các mã tăng tỷ trọng (giới hạn bởi cashBN khả dụng sau phí)
  for (const [sym, alloc] of allocMap.entries()) {
    const px = resolvePrice(sym);
    if (!px) continue;
    const cur = holdings.get(sym);
    const curQtyBN = cur ? cur.quantity : new BigNumber(0);
    const curValBN = curQtyBN.multipliedBy(px);
    const targetValBN = totalNavBeforeBN.multipliedBy(alloc.weight);

    if (targetValBN.isGreaterThan(curValBN) && cashBN.isGreaterThan('0.0001')) {
      const desiredBuyVal = targetValBN.minus(curValBN);
      // Bao gồm phí 0.1%: cost * (1 + fee) <= cashBN
      const maxAffordableVal = cashBN.dividedBy(new BigNumber(1).plus(MODEL_FEE_RATE));
      const buyValBN = BigNumber.min(desiredBuyVal, maxAffordableVal);
      if (buyValBN.isGreaterThan('0.0001')) {
        const fee = buyValBN.multipliedBy(MODEL_FEE_RATE);
        const buyQtyBN = buyValBN.dividedBy(px);
        cashBN = BigNumber.max(new BigNumber(0), cashBN.minus(buyValBN.plus(fee)));
        totalFeesBN = totalFeesBN.plus(fee);

        const nextQty = curQtyBN.plus(buyQtyBN);
        const nextCost = curQtyBN.multipliedBy(cur ? cur.avgPrice : 0).plus(buyValBN);
        const nextAvg = nextQty.isGreaterThan(0) ? nextCost.dividedBy(nextQty) : px;
        holdings.set(sym, { quantity: nextQty, avgPrice: nextAvg });
      }
    }
  }

  // 4. Mark-to-market NAV sau rebalance
  let finalNavBN = cashBN;
  const serializedHoldings: BotAgentModelPositions['holdings'] = {};
  for (const [sym, h] of holdings.entries()) {
    const px = resolvePrice(sym);
    if (px) {
      finalNavBN = finalNavBN.plus(h.quantity.multipliedBy(px));
    }
    serializedHoldings[sym] = {
      quantity: h.quantity.toFixed(8),
      avgPrice: h.avgPrice.toFixed(8),
    };
  }

  const prevPeakBN = new BigNumber(currentPeakNavStr || '100');
  const nextPeakBN = finalNavBN.isGreaterThan(prevPeakBN) ? finalNavBN : prevPeakBN;
  const curDdPctBN = nextPeakBN.isGreaterThan(0)
    ? nextPeakBN.minus(finalNavBN).dividedBy(nextPeakBN).multipliedBy(100)
    : new BigNumber(0);
  const prevMaxDdBN = new BigNumber(currentMaxDdPctStr || '0');
  const nextMaxDdBN = curDdPctBN.isGreaterThan(prevMaxDdBN) ? curDdPctBN : prevMaxDdBN;
  const roiPctBN = finalNavBN.minus(INITIAL_MODEL_NAV);

  return {
    nav: finalNavBN.toFixed(8),
    roiPct: roiPctBN.toFixed(6),
    peakNav: nextPeakBN.toFixed(8),
    maxDrawdownPct: nextMaxDdBN.toFixed(6),
    positions: {
      cashUsdt: cashBN.toFixed(8),
      holdings: serializedHoldings,
      totalFeesUsdt: totalFeesBN.toFixed(8),
      lastRebalanceId: rebalanceId,
      updatedAt: new Date().toISOString(),
    },
  };
}

/**
 * Mô phỏng Virtual Model Portfolio (NAV=100) cho FUTURES_LONG_SHORT (signed holdings, 0.05% fee).
 */
function applyFuturesModelRebalance(
  currentPositions: BotAgentModelPositions | null | undefined,
  currentPeakNavStr: string,
  currentMaxDdPctStr: string,
  allocations: TargetPortfolioAllocation[],
  priceLookup: (symbol: string) => string | null,
  rebalanceId: string,
): ModelRebalanceOutcome {
  let cashBN = new BigNumber(currentPositions?.cashUsdt ?? '100.00000000');
  let totalFeesBN = new BigNumber(currentPositions?.totalFeesUsdt ?? '0');

  const holdings = new Map<string, { quantity: BigNumber; avgPrice: BigNumber }>();
  for (const [sym, h] of Object.entries(currentPositions?.holdings || {})) {
    const qty = new BigNumber(h.quantity || '0');
    const avg = new BigNumber(h.avgPrice || '0');
    if (!qty.isZero()) {
      holdings.set(sym.toUpperCase(), { quantity: qty, avgPrice: avg });
    }
  }

  const allocMap = new Map<string, { weight: BigNumber; refPrice: BigNumber }>();
  for (const a of allocations) {
    const sym = a.symbol.trim().toUpperCase();
    const w = new BigNumber(a.weight || '0');
    const px = new BigNumber(a.refPrice || '0');
    if (w.isFinite() && !w.isZero() && px.isFinite() && px.isGreaterThan(0)) {
      allocMap.set(sym, { weight: w, refPrice: px });
    }
  }

  const resolvePrice = (sym: string): BigNumber | null => {
    const live = priceLookup(sym);
    const liveBN = live ? new BigNumber(live) : null;
    if (liveBN && liveBN.isFinite() && liveBN.isGreaterThan(0)) return liveBN;
    const allocPx = allocMap.get(sym)?.refPrice;
    if (allocPx && allocPx.isGreaterThan(0)) return allocPx;
    const holdAvg = holdings.get(sym)?.avgPrice;
    if (holdAvg && holdAvg.isGreaterThan(0)) return holdAvg;
    return null;
  };

  // Mark-to-market toàn bộ Unrealized PnL của vị thế Futures vào cashBN rồi đặt lại theo target weights
  let navBeforeBN = cashBN;
  for (const [sym, h] of holdings.entries()) {
    const px = resolvePrice(sym);
    if (px) {
      navBeforeBN = navBeforeBN.plus(px.minus(h.avgPrice).multipliedBy(h.quantity));
    }
  }
  navBeforeBN = BigNumber.max(new BigNumber(0), navBeforeBN);

  const allSymbols = new Set<string>([...holdings.keys(), ...allocMap.keys()]);
  let realizedPnlTotal = new BigNumber(0);
  const nextHoldings = new Map<string, { quantity: BigNumber; avgPrice: BigNumber }>();

  for (const sym of allSymbols) {
    const px = resolvePrice(sym);
    if (!px) continue;
    const cur = holdings.get(sym);
    const curQty = cur ? cur.quantity : new BigNumber(0);
    const targetWeight = allocMap.get(sym)?.weight || new BigNumber(0);
    const targetQty = navBeforeBN.multipliedBy(targetWeight).dividedBy(px);
    const deltaQty = targetQty.minus(curQty);
    const tradeNotional = deltaQty.abs().multipliedBy(px);

    if (cur && !curQty.isZero()) {
      realizedPnlTotal = realizedPnlTotal.plus(px.minus(cur.avgPrice).multipliedBy(curQty));
    }
    if (tradeNotional.isGreaterThan('0.0001')) {
      const fee = tradeNotional.multipliedBy(MODEL_FUTURES_FEE_RATE);
      totalFeesBN = totalFeesBN.plus(fee);
      realizedPnlTotal = realizedPnlTotal.minus(fee);
    }
    if (targetQty.abs().isGreaterThan('0.00000001')) {
      nextHoldings.set(sym, { quantity: targetQty, avgPrice: px });
    }
  }

  cashBN = BigNumber.max(new BigNumber(0), cashBN.plus(realizedPnlTotal));
  const finalNavBN = cashBN;

  const serializedHoldings: BotAgentModelPositions['holdings'] = {};
  for (const [sym, h] of nextHoldings.entries()) {
    serializedHoldings[sym] = {
      quantity: h.quantity.toFixed(8),
      avgPrice: h.avgPrice.toFixed(8),
    };
  }

  const prevPeakBN = new BigNumber(currentPeakNavStr || '100');
  const nextPeakBN = finalNavBN.isGreaterThan(prevPeakBN) ? finalNavBN : prevPeakBN;
  const curDdPctBN = nextPeakBN.isGreaterThan(0)
    ? nextPeakBN.minus(finalNavBN).dividedBy(nextPeakBN).multipliedBy(100)
    : new BigNumber(0);
  const prevMaxDdBN = new BigNumber(currentMaxDdPctStr || '0');
  const nextMaxDdBN = curDdPctBN.isGreaterThan(prevMaxDdBN) ? curDdPctBN : prevMaxDdBN;
  const roiPctBN = finalNavBN.minus(INITIAL_MODEL_NAV);

  return {
    nav: finalNavBN.toFixed(8),
    roiPct: roiPctBN.toFixed(6),
    peakNav: nextPeakBN.toFixed(8),
    maxDrawdownPct: nextMaxDdBN.toFixed(6),
    positions: {
      cashUsdt: cashBN.toFixed(8),
      holdings: serializedHoldings,
      totalFeesUsdt: totalFeesBN.toFixed(8),
      lastRebalanceId: rebalanceId,
      updatedAt: new Date().toISOString(),
    },
  };
}

@Injectable()
export class BotModelPortfolioService {
  private readonly logger = new Logger(BotModelPortfolioService.name);

  constructor(
    @InjectRepository(BotAgent)
    private readonly botAgentRepo: Repository<BotAgent>,
    @InjectRepository(BotAgentEquitySnapshot)
    private readonly snapshotRepo: Repository<BotAgentEquitySnapshot>,
    private readonly candleAggregator: CandleAggregatorService,
    @Optional() private readonly botAnalytics?: BotAnalyticsService,
  ) {}

  /**
   * Cập nhật Virtual Model Portfolio của BotAgent khi nhận 1 đợt TargetPortfolioPayload từ quant-worker.
   */
  async onAgentRebalance(payload: TargetPortfolioPayload): Promise<void> {
    const agent = payload.botAgentId
      ? await this.botAgentRepo.findOne({ where: { id: payload.botAgentId } })
      : await this.botAgentRepo.findOne({ where: { code: payload.strategyCode } });

    if (!agent || agent.status !== BotAgentStatusEnum.ACTIVE) {
      return;
    }

    // Dedupe: không áp dụng lặp cùng 1 rebalanceId lên Model Portfolio
    if (agent.modelPositions?.lastRebalanceId === payload.rebalanceId) {
      return;
    }

    const outcome = applyModelRebalance(
      agent.modelPositions,
      agent.livePeakNav,
      agent.liveMaxDrawdownPct,
      payload.allocations,
      (sym) =>
        (payload.mode === 'FUTURES_LONG_SHORT' ? this.candleAggregator.getFuturesMarkPrice?.(sym)?.markPrice : null) ??
        this.candleAggregator.getLatestPrice(sym)?.price ??
        null,
      payload.rebalanceId,
      payload.mode,
    );

    await this.botAgentRepo.update(
      { id: agent.id },
      {
        modelNav: outcome.nav,
        modelPositions: outcome.positions,
        liveRoiPct: outcome.roiPct,
        livePeakNav: outcome.peakNav,
        liveMaxDrawdownPct: outcome.maxDrawdownPct,
      },
    );

    const peakBN = new BigNumber(outcome.peakNav);
    const navBN = new BigNumber(outcome.nav);
    const ddPctBN = peakBN.isGreaterThan(0)
      ? peakBN.minus(navBN).dividedBy(peakBN).multipliedBy(100)
      : new BigNumber(0);

    await this.snapshotRepo.save(
      this.snapshotRepo.create({
        botAgentId: agent.id,
        snapshotTime: String(Date.now()),
        nav: outcome.nav,
        roiPct: outcome.roiPct,
        drawdownPct: ddPctBN.toFixed(6),
        triggerSource: 'REBALANCE',
      }),
    );
  }

  /**
   * Chụp Mark-to-Market snapshot cho 1 BotAgent (dùng lúc ACTIVATE hoặc Cron định kỳ).
   */
  async captureModelSnapshot(agent: BotAgent, triggerSource: 'ACTIVATE' | 'CRON' = 'CRON'): Promise<void> {
    const cashBN = new BigNumber(agent.modelPositions?.cashUsdt ?? '100.00000000');
    let navBN = cashBN;
    for (const [sym, h] of Object.entries(agent.modelPositions?.holdings || {})) {
      const qtyBN = new BigNumber(h.quantity || '0');
      if (qtyBN.isLessThanOrEqualTo(0)) continue;
      const tick = this.candleAggregator.getLatestPrice(sym);
      const pxBN = new BigNumber(tick?.price || h.avgPrice || '0');
      if (pxBN.isFinite() && pxBN.isGreaterThan(0)) {
        navBN = navBN.plus(qtyBN.multipliedBy(pxBN));
      }
    }

    const prevPeakBN = new BigNumber(agent.livePeakNav || '100');
    const peakBN = navBN.isGreaterThan(prevPeakBN) ? navBN : prevPeakBN;
    const ddPctBN = peakBN.isGreaterThan(0)
      ? peakBN.minus(navBN).dividedBy(peakBN).multipliedBy(100)
      : new BigNumber(0);
    const prevMaxDdBN = new BigNumber(agent.liveMaxDrawdownPct || '0');
    const maxDdBN = ddPctBN.isGreaterThan(prevMaxDdBN) ? ddPctBN : prevMaxDdBN;
    const roiPctBN = navBN.minus(INITIAL_MODEL_NAV);

    await this.botAgentRepo.update(
      { id: agent.id },
      {
        modelNav: navBN.toFixed(8),
        liveRoiPct: roiPctBN.toFixed(6),
        livePeakNav: peakBN.toFixed(8),
        liveMaxDrawdownPct: maxDdBN.toFixed(6),
      },
    );

    await this.snapshotRepo.save(
      this.snapshotRepo.create({
        botAgentId: agent.id,
        snapshotTime: String(Date.now()),
        nav: navBN.toFixed(8),
        roiPct: roiPctBN.toFixed(6),
        drawdownPct: ddPctBN.toFixed(6),
        triggerSource,
      }),
    );
  }

  @Cron('*/15 * * * *')
  async captureAllActiveAgentsCron(): Promise<void> {
    try {
      const activeAgents = await this.botAgentRepo.find({
        where: { status: BotAgentStatusEnum.ACTIVE },
      });
      for (const agent of activeAgents) {
        await this.captureModelSnapshot(agent, 'CRON');
      }
    } catch (err) {
      this.logger.warn(`BotAgent model snapshot cron failed: ${(err as Error).message}`);
    }
  }

  async getAgentEquityHistory(
    agent: BotAgent,
    range: EquityRange,
  ): Promise<{
    botAgentId: number;
    code: string;
    name: string;
    range: EquityRange;
    metrics: EquityMetricsDto;
    points: Array<{ timestamp: number; nav: string; roiPct: string; drawdownPct: string; triggerSource: string }>;
  }> {
    const startMs = resolveRangeStartMs(range);
    const rows = await this.snapshotRepo.find({
      where: {
        botAgentId: agent.id,
        ...(startMs > 0 ? { snapshotTime: MoreThanOrEqual(String(startMs)) } : {}),
      },
      order: { snapshotTime: 'ASC' },
      take: 2000,
    });

    const points = rows.map((r) => ({
      timestamp: Number(r.snapshotTime),
      nav: r.nav,
      roiPct: r.roiPct,
      drawdownPct: r.drawdownPct,
      triggerSource: r.triggerSource,
    }));

    const equityPoints: EquityPointDto[] = points.map((p) => {
      const pnl = new BigNumber(p.nav).minus(INITIAL_MODEL_NAV).toFixed(8);
      return {
        timestamp: p.timestamp,
        equityUsdt: p.nav,
        realizedPnl: '0.00000000',
        unrealizedPnl: pnl,
        totalPnl: pnl,
        roiPct: p.roiPct,
        triggerSource: p.triggerSource,
      };
    });

    return {
      botAgentId: agent.id,
      code: agent.code,
      name: agent.name,
      range,
      metrics: computeEquityMetrics(INITIAL_MODEL_NAV.toFixed(8), equityPoints),
      points,
    };
  }
}
