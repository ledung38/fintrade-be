import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import BigNumber from 'bignumber.js';
import { CandleAggregatorService } from 'src/api/market/candle-aggregator.service';
import { KlineBackfillService } from 'src/api/market/kline-backfill.service';
import { Candlestick, KlineInterval } from 'src/api/market/market.interface';
import { OrderRabbitmqService } from 'src/api/order/order-rabbitmq.service';
import {
  ExecutionModeEnum,
  LedgerReferenceTypeEnum,
  MarketModeEnum,
  OrderSideEnum,
  PositionSideEnum,
} from 'src/constant/trading.enum';
import { Account } from 'src/entities/account.entity';
import { BotConfig } from 'src/entities/bot-config.entity';
import { BotEquitySnapshot } from 'src/entities/bot-equity-snapshot.entity';
import { BotPosition } from 'src/entities/bot-position.entity';
import { LedgerEntry } from 'src/entities/ledger-entry.entity';
import { PortfolioEquitySnapshot } from 'src/entities/portfolio-equity-snapshot.entity';
import { Trade } from 'src/entities/trade.entity';
import { In, MoreThanOrEqual, Repository } from 'typeorm';

export type EquityRange = '24h' | '7d' | '30d' | 'all';

export interface EquityPointDto {
  timestamp: number;
  equityUsdt: string;
  realizedPnl: string;
  unrealizedPnl: string;
  totalPnl: string;
  roiPct: string;
  triggerSource?: string;
}

export interface BenchmarkPointDto {
  timestamp: number;
  roiPct: string;
  price: string;
}

export interface EquityMetricsDto {
  initialCapitalUsdt: string;
  latestEquityUsdt: string;
  latestTotalPnl: string;
  latestRoiPct: string;
  twrRoiPct?: string;
  peakEquityUsdt: string;
  maxDrawdownPct: string;
  snapshotCount: number;
}

/**
 * Time-Weighted Return (TWR%) loại bỏ hoàn toàn sai lệch khi User nạp/rút tiền (Faucet/Deposit/Withdraw) giữa kỳ.
 * Formula: TWR = prod(1 + (E_t - E_{t-1} - CF_t) / E_{t-1}) - 1
 */
export function computeTimeWeightedReturnPct(series: Array<{ equityUsdt: string; netDepositsUsdt: string }>): string {
  if (series.length < 2) {
    return '0.000000';
  }
  let twrFactor = new BigNumber(1);
  for (let i = 1; i < series.length; i++) {
    const prevEq = new BigNumber(series[i - 1].equityUsdt || '0');
    const curEq = new BigNumber(series[i].equityUsdt || '0');
    const prevDep = new BigNumber(series[i - 1].netDepositsUsdt || '0');
    const curDep = new BigNumber(series[i].netDepositsUsdt || '0');
    if (prevEq.isLessThanOrEqualTo(0)) continue;

    const cashflow = curDep.minus(prevDep);
    const subReturn = curEq.minus(prevEq).minus(cashflow).dividedBy(prevEq);
    const clampedFactor = BigNumber.max(new BigNumber('0.00000001'), new BigNumber(1).plus(subReturn));
    twrFactor = twrFactor.multipliedBy(clampedFactor);
  }
  return twrFactor.minus(1).multipliedBy(100).toFixed(6);
}

export interface BotPositionAuditItem {
  symbol: string;
  replayedQuantity: string;
  storedQuantity: string;
  diffQuantity: string;
  replayedAvgEntryPrice: string;
  storedAvgEntryPrice: string;
  isConsistent: boolean;
}

export interface BotAuditResultDto {
  botId: number;
  botName: string;
  executionMode: ExecutionModeEnum;
  isConsistent: boolean;
  storedRealizedPnl: string;
  replayedRealizedPnl: string;
  diffRealizedPnl: string;
  totalFeesPaid: string;
  totalTradesAudited: number;
  positionsAudit: BotPositionAuditItem[];
  auditedAt: string;
}

export function resolveRangeStartMs(range: EquityRange, now = Date.now()): number {
  switch (range) {
    case '24h':
      return now - 24 * 60 * 60 * 1000;
    case '7d':
      return now - 7 * 24 * 60 * 60 * 1000;
    case '30d':
      return now - 30 * 24 * 60 * 60 * 1000;
    case 'all':
    default:
      return 0;
  }
}

/**
 * Tính các chỉ số Quant chuẩn (Net Profit, ROI %, Peak Equity, Max Drawdown %) bằng BigNumber.js
 */
export function computeEquityMetrics(initialCapitalUsdt: string, points: EquityPointDto[]): EquityMetricsDto {
  const initBN = new BigNumber(initialCapitalUsdt || '0');
  if (points.length === 0) {
    return {
      initialCapitalUsdt: initBN.toFixed(8),
      latestEquityUsdt: initBN.toFixed(8),
      latestTotalPnl: '0.00000000',
      latestRoiPct: '0.000000',
      peakEquityUsdt: initBN.toFixed(8),
      maxDrawdownPct: '0.000000',
      snapshotCount: 0,
    };
  }

  let peakBN = initBN.isGreaterThan(0) ? initBN : new BigNumber(points[0].equityUsdt);
  let maxDdPctBN = new BigNumber(0);

  for (const pt of points) {
    const eqBN = new BigNumber(pt.equityUsdt);
    if (eqBN.isGreaterThan(peakBN)) {
      peakBN = eqBN;
    } else if (peakBN.isGreaterThan(0)) {
      const ddPct = peakBN.minus(eqBN).dividedBy(peakBN).multipliedBy(100);
      if (ddPct.isGreaterThan(maxDdPctBN)) {
        maxDdPctBN = ddPct;
      }
    }
  }

  const last = points[points.length - 1];
  return {
    initialCapitalUsdt: initBN.toFixed(8),
    latestEquityUsdt: new BigNumber(last.equityUsdt).toFixed(8),
    latestTotalPnl: new BigNumber(last.totalPnl).toFixed(8),
    latestRoiPct: new BigNumber(last.roiPct).toFixed(6),
    peakEquityUsdt: peakBN.toFixed(8),
    maxDrawdownPct: maxDdPctBN.toFixed(6),
    snapshotCount: points.length,
  };
}

/**
 * Self-Audit Profit & Position của Bot từ bảng `trade` gốc (Source of Truth):
 * Replay toàn bộ lệnh khớp theo thứ tự thời gian bằng BigNumber.js để xác thực 100% Realized PnL và vị thế.
 */
export function replayBotTradesForAudit(
  bot: Pick<BotConfig, 'id' | 'name' | 'executionMode' | 'realizedPnl'> & { marketMode?: MarketModeEnum },
  trades: Trade[],
  storedPositions: BotPosition[],
): BotAuditResultDto {
  const isFutures = bot.marketMode === MarketModeEnum.FUTURES;
  // Spot: qty >= 0; Futures One-Way: qty > 0 (LONG), qty < 0 (SHORT)
  const stateBySymbol = new Map<string, { qty: BigNumber; avgEntry: BigNumber }>();
  let realizedPnlBN = new BigNumber(0);
  let totalFeesBN = new BigNumber(0);

  const sortedTrades = [...trades].sort((a, b) => {
    const ta = new Date(a.createdAt).getTime();
    const tb = new Date(b.createdAt).getTime();
    if (ta !== tb) return ta - tb;
    return a.id - b.id;
  });

  for (const tr of sortedTrades) {
    const sym = tr.symbol.toUpperCase();
    const qtyBN = new BigNumber(tr.quantity || '0');
    const priceBN = new BigNumber(tr.price || '0');
    if (qtyBN.isLessThanOrEqualTo(0) || priceBN.isLessThanOrEqualTo(0)) {
      continue;
    }

    const cur = stateBySymbol.get(sym) || {
      qty: new BigNumber(0),
      avgEntry: new BigNumber(0),
    };

    const isBuy = tr.takerSide === OrderSideEnum.BUY;
    if (isFutures) {
      const signedDelta = isBuy ? qtyBN : qtyBN.negated();
      totalFeesBN = totalFeesBN.plus(new BigNumber(isBuy ? tr.buyerFee || '0' : tr.sellerFee || '0'));

      if (cur.qty.isZero() || cur.qty.isPositive() === signedDelta.isPositive()) {
        // Mở mới hoặc tăng cùng chiều
        const nextAbs = cur.qty.abs().plus(qtyBN);
        const nextCost = cur.qty.abs().multipliedBy(cur.avgEntry).plus(qtyBN.multipliedBy(priceBN));
        cur.qty = cur.qty.plus(signedDelta);
        cur.avgEntry = nextAbs.isGreaterThan(0) ? nextCost.dividedBy(nextAbs) : new BigNumber(0);
      } else {
        // Giảm / đóng / đảo chiều
        const closedQty = BigNumber.min(cur.qty.abs(), qtyBN);
        if (closedQty.isGreaterThan(0) && cur.avgEntry.isGreaterThan(0)) {
          const diff = cur.qty.isGreaterThan(0) ? priceBN.minus(cur.avgEntry) : cur.avgEntry.minus(priceBN);
          realizedPnlBN = realizedPnlBN.plus(diff.multipliedBy(closedQty));
        }
        const nextSigned = cur.qty.plus(signedDelta);
        if (nextSigned.isZero()) {
          cur.qty = new BigNumber(0);
          cur.avgEntry = new BigNumber(0);
        } else if (nextSigned.isPositive() !== cur.qty.isPositive()) {
          // Flip sang chiều ngược lại
          cur.qty = nextSigned;
          cur.avgEntry = priceBN;
        } else {
          cur.qty = nextSigned;
        }
      }
    } else if (isBuy) {
      const nextQty = cur.qty.plus(qtyBN);
      const nextCost = cur.qty.multipliedBy(cur.avgEntry).plus(qtyBN.multipliedBy(priceBN));
      cur.qty = nextQty;
      cur.avgEntry = nextQty.isGreaterThan(0) ? nextCost.dividedBy(nextQty) : new BigNumber(0);
      totalFeesBN = totalFeesBN.plus(new BigNumber(tr.buyerFee || '0'));
    } else {
      const matchedSellQty = BigNumber.min(cur.qty, qtyBN);
      if (matchedSellQty.isGreaterThan(0) && cur.avgEntry.isGreaterThan(0)) {
        const pnlDelta = priceBN.minus(cur.avgEntry).multipliedBy(matchedSellQty);
        realizedPnlBN = realizedPnlBN.plus(pnlDelta);
      }
      const nextQty = BigNumber.max(new BigNumber(0), cur.qty.minus(qtyBN));
      cur.qty = nextQty;
      if (nextQty.isZero()) {
        cur.avgEntry = new BigNumber(0);
      }
      totalFeesBN = totalFeesBN.plus(new BigNumber(tr.sellerFee || '0'));
    }

    stateBySymbol.set(sym, cur);
  }

  const storedMap = new Map<string, BotPosition>();
  for (const p of storedPositions) {
    const sym = p.symbol.toUpperCase();
    const existing = storedMap.get(sym);
    if (!existing || new BigNumber(p.quantity || '0').isGreaterThan(existing.quantity || '0')) {
      storedMap.set(sym, p);
    }
  }

  const allSymbols = new Set<string>([...stateBySymbol.keys(), ...storedMap.keys()]);
  const positionsAudit: BotPositionAuditItem[] = [];
  let allPosConsistent = true;
  const epsilon = new BigNumber('0.000001');

  for (const sym of Array.from(allSymbols).sort()) {
    const replayed = stateBySymbol.get(sym) || {
      qty: new BigNumber(0),
      avgEntry: new BigNumber(0),
    };
    const stored = storedMap.get(sym);
    const storedQty = new BigNumber(stored?.quantity || '0');
    const storedSignedQty =
      isFutures && stored?.positionSide === PositionSideEnum.SHORT ? storedQty.negated() : storedQty;
    const storedAvg = new BigNumber(stored?.avgEntryPrice || '0');
    const diffQty = storedSignedQty.minus(replayed.qty);
    const consistent = diffQty.abs().isLessThanOrEqualTo(epsilon);

    if (!consistent) {
      allPosConsistent = false;
    }

    // Bỏ qua symbol có cả replayed & stored đều bằng 0
    if (replayed.qty.isZero() && storedQty.isZero()) continue;

    positionsAudit.push({
      symbol: sym,
      replayedQuantity: replayed.qty.toFixed(8),
      storedQuantity: storedQty.toFixed(8),
      diffQuantity: diffQty.toFixed(8),
      replayedAvgEntryPrice: replayed.avgEntry.toFixed(8),
      storedAvgEntryPrice: storedAvg.toFixed(8),
      isConsistent: consistent,
    });
  }

  const storedRealizedBN = new BigNumber(bot.realizedPnl || '0');
  const diffRealizedBN = storedRealizedBN.minus(realizedPnlBN);
  const pnlConsistent = diffRealizedBN.abs().isLessThanOrEqualTo(new BigNumber('0.01'));

  return {
    botId: bot.id,
    botName: bot.name,
    executionMode: bot.executionMode || ExecutionModeEnum.PAPER,
    isConsistent: allPosConsistent && pnlConsistent,
    storedRealizedPnl: storedRealizedBN.toFixed(8),
    replayedRealizedPnl: realizedPnlBN.toFixed(8),
    diffRealizedPnl: diffRealizedBN.toFixed(8),
    totalFeesPaid: totalFeesBN.toFixed(8),
    totalTradesAudited: sortedTrades.length,
    positionsAudit,
    auditedAt: new Date().toISOString(),
  };
}

/**
 * Chuẩn hóa chuỗi nến BTCUSDT về Benchmark ROI (%) bắt đầu từ 0%
 */
export function buildBenchmarkRoiSeries(candles: Candlestick[], startMs: number): BenchmarkPointDto[] {
  const filtered = candles.filter((c) => c.openTime >= startMs).sort((a, b) => a.openTime - b.openTime);
  if (filtered.length === 0) return [];

  const basePriceBN = new BigNumber(filtered[0].close || '0');
  if (!basePriceBN.isGreaterThan(0)) return [];

  return filtered.map((c) => {
    const pxBN = new BigNumber(c.close);
    const roiPct = pxBN.minus(basePriceBN).dividedBy(basePriceBN).multipliedBy(100).toFixed(6);
    return {
      timestamp: c.openTime,
      roiPct,
      price: pxBN.toFixed(8),
    };
  });
}

@Injectable()
export class BotAnalyticsService {
  private readonly logger = new Logger(BotAnalyticsService.name);
  private isBotCronRunning = false;
  private isPortfolioCronRunning = false;

  constructor(
    @InjectRepository(BotConfig)
    private readonly botConfigRepo: Repository<BotConfig>,
    @InjectRepository(BotPosition)
    private readonly botPositionRepo: Repository<BotPosition>,
    @InjectRepository(BotEquitySnapshot)
    private readonly botSnapshotRepo: Repository<BotEquitySnapshot>,
    @InjectRepository(PortfolioEquitySnapshot)
    private readonly portfolioSnapshotRepo: Repository<PortfolioEquitySnapshot>,
    @InjectRepository(Trade)
    private readonly tradeRepo: Repository<Trade>,
    @InjectRepository(Account)
    private readonly accountRepo: Repository<Account>,
    @InjectRepository(LedgerEntry)
    private readonly ledgerRepo: Repository<LedgerEntry>,
    private readonly candleAggregator: CandleAggregatorService,
    @Optional() private readonly klineBackfill?: KlineBackfillService,
    @Optional() private readonly rabbitmqService?: OrderRabbitmqService,
  ) {}

  resolveInitialCapitalUsdt(bot: BotConfig): string {
    const p = (bot.parameters || {}) as Record<string, unknown>;
    if (p.budgetUsdt) {
      const bn = new BigNumber(String(p.budgetUsdt));
      if (bn.isFinite() && bn.isGreaterThan(0)) return bn.toFixed(8);
    }
    if (p.gridLevels && p.quantityPerGrid && p.lowerPrice && p.upperPrice) {
      const mid = new BigNumber(String(p.lowerPrice)).plus(new BigNumber(String(p.upperPrice))).dividedBy(2);
      const cap = mid
        .multipliedBy(new BigNumber(String(p.quantityPerGrid)))
        .multipliedBy(new BigNumber(String(p.gridLevels)));
      if (cap.isFinite() && cap.isGreaterThan(0)) return cap.toFixed(8);
    }
    if (p.orderQuantity) {
      const tick = this.candleAggregator.getLatestPrice(bot.symbol);
      const px = new BigNumber(tick?.price || '1000');
      const cap = px.multipliedBy(new BigNumber(String(p.orderQuantity)));
      if (cap.isFinite() && cap.isGreaterThan(0)) return cap.toFixed(8);
    }
    return '1000.00000000';
  }

  private async computeLiveBotPoint(
    bot: BotConfig,
    now = Date.now(),
  ): Promise<EquityPointDto & { initialCapitalUsdt: string }> {
    const initialCapitalUsdt = this.resolveInitialCapitalUsdt(bot);
    const initBN = new BigNumber(initialCapitalUsdt);
    const realizedBN = new BigNumber(bot.realizedPnl || '0');

    const positions = await this.botPositionRepo.find({
      where: { botId: bot.id },
    });

    let unrealizedBN = new BigNumber(0);
    for (const pos of positions) {
      const qtyBN = new BigNumber(pos.quantity || '0');
      if (qtyBN.isLessThanOrEqualTo(0)) continue;
      const tick = this.candleAggregator.getLatestPrice(pos.symbol);
      const markBN = tick ? new BigNumber(tick.price) : new BigNumber(pos.avgEntryPrice || '0');
      const avgBN = new BigNumber(pos.avgEntryPrice || '0');
      unrealizedBN = unrealizedBN.plus(markBN.minus(avgBN).multipliedBy(qtyBN));
    }

    const totalPnlBN = realizedBN.plus(unrealizedBN);
    const equityBN = initBN.plus(totalPnlBN);
    const roiPctBN = initBN.isGreaterThan(0) ? totalPnlBN.dividedBy(initBN).multipliedBy(100) : new BigNumber(0);

    return {
      initialCapitalUsdt,
      timestamp: now,
      equityUsdt: equityBN.toFixed(8),
      realizedPnl: realizedBN.toFixed(8),
      unrealizedPnl: unrealizedBN.toFixed(8),
      totalPnl: totalPnlBN.toFixed(8),
      roiPct: roiPctBN.toFixed(6),
    };
  }

  async captureBotSnapshot(
    bot: BotConfig,
    triggerSource: 'START' | 'TRADE' | 'REBALANCE' | 'CRON' | 'STOP' = 'CRON',
  ): Promise<BotEquitySnapshot> {
    const live = await this.computeLiveBotPoint(bot);
    const entity = this.botSnapshotRepo.create({
      botId: bot.id,
      userId: bot.userId,
      executionMode: bot.executionMode || ExecutionModeEnum.PAPER,
      snapshotTime: String(live.timestamp),
      initialCapitalUsdt: live.initialCapitalUsdt,
      equityUsdt: live.equityUsdt,
      realizedPnl: live.realizedPnl,
      unrealizedPnl: live.unrealizedPnl,
      totalPnl: live.totalPnl,
      roiPct: live.roiPct,
      triggerSource,
    });
    const saved = await this.botSnapshotRepo.save(entity);
    if (this.rabbitmqService?.publishEvent) {
      void this.rabbitmqService.publishEvent({
        event: 'bot.equity.snapshot',
        botId: bot.id,
        userId: bot.userId,
        executionMode: bot.executionMode || ExecutionModeEnum.PAPER,
        initialCapitalUsdt: live.initialCapitalUsdt,
        equityUsdt: live.equityUsdt,
        realizedPnl: live.realizedPnl,
        unrealizedPnl: live.unrealizedPnl,
        totalPnl: live.totalPnl,
        roiPct: live.roiPct,
        triggerSource,
        timestamp: live.timestamp,
      });
    }
    return saved;
  }

  async captureBotSnapshotById(
    botId: number,
    triggerSource: 'START' | 'TRADE' | 'REBALANCE' | 'CRON' | 'STOP' = 'REBALANCE',
  ): Promise<void> {
    try {
      const bot = await this.botConfigRepo.findOne({ where: { id: botId } });
      if (!bot) return;
      await this.captureBotSnapshot(bot, triggerSource);
    } catch (err) {
      this.logger.warn(`Failed to capture bot #${botId} snapshot (${triggerSource}): ${(err as Error).message}`);
    }
  }

  /**
   * Cron nhẹ mỗi 5 phút: chụp Mark-to-Market Equity cho các Bot đang chạy
   */
  @Cron('0 */5 * * * *', { timeZone: 'UTC' })
  async captureActiveBotsSnapshotsCron(): Promise<number> {
    if (this.isBotCronRunning) return 0;
    this.isBotCronRunning = true;
    let count = 0;

    try {
      const activeBots = await this.botConfigRepo.find({
        where: { isActive: true },
      });
      for (const bot of activeBots) {
        try {
          await this.captureBotSnapshot(bot, 'CRON');
          count += 1;
        } catch (err) {
          this.logger.warn(`Cron snapshot error for bot #${bot.id}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.isBotCronRunning = false;
    }

    return count;
  }

  /**
   * Tính Equity hiện tại của ví Paper cho 1 user (Cash USDT + Coin * MarkPrice vs Net Deposits)
   */
  private async computeLivePaperPortfolioPoint(
    userId: number,
    now = Date.now(),
  ): Promise<{
    timestamp: number;
    totalEquityUsdt: string;
    netDepositsUsdt: string;
    totalPnlUsdt: string;
    roiPct: string;
  }> {
    const accounts = await this.accountRepo.find({ where: { userId } });
    let totalEquityBN = new BigNumber(0);

    for (const acc of accounts) {
      const totalBalBN = new BigNumber(acc.availableBalance || '0').plus(new BigNumber(acc.lockedBalance || '0'));
      if (totalBalBN.isLessThanOrEqualTo(0)) continue;
      if (acc.currency === 'USDT') {
        totalEquityBN = totalEquityBN.plus(totalBalBN);
      } else {
        const tick = this.candleAggregator.getLatestPrice(`${acc.currency}USDT`);
        if (tick?.price) {
          totalEquityBN = totalEquityBN.plus(totalBalBN.multipliedBy(new BigNumber(tick.price)));
        }
      }
    }

    // Tính tổng vốn ròng nạp (FAUCET + DEPOSIT - WITHDRAW quy USDT theo giá hiện tại hoặc 1:1 USDT)
    const accountIds = accounts.map((a) => a.id);
    const currencyByAccId = new Map(accounts.map((a) => [a.id, a.currency]));
    let netDepositsBN = new BigNumber(0);

    if (accountIds.length > 0) {
      const fundingEntries = await this.ledgerRepo.find({
        where: {
          accountId: In(accountIds),
          referenceType: In([
            LedgerReferenceTypeEnum.FAUCET,
            LedgerReferenceTypeEnum.DEPOSIT,
            LedgerReferenceTypeEnum.WITHDRAW,
          ]),
        },
      });

      for (const entry of fundingEntries) {
        const cur = currencyByAccId.get(entry.accountId) || 'USDT';
        const amtBN = new BigNumber(entry.amount || '0');
        let usdtValBN = amtBN;
        if (cur !== 'USDT') {
          const tick = this.candleAggregator.getLatestPrice(`${cur}USDT`);
          usdtValBN = tick?.price ? amtBN.multipliedBy(new BigNumber(tick.price)) : new BigNumber(0);
        }

        if (entry.referenceType === LedgerReferenceTypeEnum.WITHDRAW) {
          netDepositsBN = netDepositsBN.minus(usdtValBN);
        } else {
          netDepositsBN = netDepositsBN.plus(usdtValBN);
        }
      }
    }

    const totalPnlBN = netDepositsBN.isGreaterThan(0) ? totalEquityBN.minus(netDepositsBN) : new BigNumber(0);
    const roiPctBN = netDepositsBN.isGreaterThan(0)
      ? totalPnlBN.dividedBy(netDepositsBN).multipliedBy(100)
      : new BigNumber(0);

    return {
      timestamp: now,
      totalEquityUsdt: totalEquityBN.toFixed(8),
      netDepositsUsdt: netDepositsBN.toFixed(8),
      totalPnlUsdt: totalPnlBN.toFixed(8),
      roiPct: roiPctBN.toFixed(6),
    };
  }

  /**
   * Cron mỗi 5 phút: chụp Personal Paper Equity Snapshot cho mọi user có tài khoản
   */
  @Cron('30 */5 * * * *', { timeZone: 'UTC' })
  async capturePaperPortfolioSnapshotsCron(): Promise<number> {
    if (this.isPortfolioCronRunning) return 0;
    this.isPortfolioCronRunning = true;
    let count = 0;

    try {
      const rawUsers = await this.accountRepo
        .createQueryBuilder('a')
        .select('DISTINCT a.user_id', 'userId')
        .getRawMany<{ userId: number }>();

      for (const row of rawUsers) {
        try {
          const live = await this.computeLivePaperPortfolioPoint(Number(row.userId));
          if (new BigNumber(live.totalEquityUsdt).isLessThanOrEqualTo(0)) {
            continue;
          }
          const snap = this.portfolioSnapshotRepo.create({
            userId: Number(row.userId),
            executionMode: ExecutionModeEnum.PAPER,
            credentialId: null,
            snapshotTime: String(live.timestamp),
            totalEquityUsdt: live.totalEquityUsdt,
            netDepositsUsdt: live.netDepositsUsdt,
            totalPnlUsdt: live.totalPnlUsdt,
            roiPct: live.roiPct,
          });
          await this.portfolioSnapshotRepo.save(snap);
          count += 1;
        } catch (err) {
          this.logger.warn(`Portfolio snapshot failed for user #${row.userId}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.isPortfolioCronRunning = false;
    }

    return count;
  }

  /**
   * Lấy lịch sử Trade truy vết theo bot_id
   */
  async getBotTrades(userId: number, botId: number, limit = 100): Promise<Trade[]> {
    const bot = await this.botConfigRepo.findOne({
      where: { id: botId, userId },
    });
    if (!bot) {
      throw new NotFoundException('Không tìm thấy bot giao dịch');
    }

    return await this.tradeRepo.find({
      where: { botId },
      order: { createdAt: 'DESC' },
      take: Math.min(Math.max(limit, 1), 500),
    });
  }

  /**
   * Self-Audit profit & vị thế của Bot bằng cách replay bảng `trade` gốc
   */
  async auditBotProfit(userId: number, botId: number): Promise<BotAuditResultDto> {
    const bot = await this.botConfigRepo.findOne({
      where: { id: botId, userId },
    });
    if (!bot) {
      throw new NotFoundException('Không tìm thấy bot giao dịch');
    }

    const [trades, storedPositions] = await Promise.all([
      this.tradeRepo.find({
        where: { botId },
        order: { createdAt: 'ASC', id: 'ASC' },
      }),
      this.botPositionRepo.find({
        where: { botId },
      }),
    ]);

    return replayBotTradesForAudit(bot, trades, storedPositions);
  }

  private async fetchBtcBenchmark(range: EquityRange, startMs: number): Promise<BenchmarkPointDto[]> {
    if (!this.klineBackfill) return [];
    try {
      const interval: KlineInterval = range === '24h' ? '15m' : range === '7d' ? '1h' : '4h';
      const limit = range === '24h' ? 96 : range === '7d' ? 168 : 200;
      const candles = await this.klineBackfill.getChartCandles('BTCUSDT', interval, limit);
      return buildBenchmarkRoiSeries(candles, startMs);
    } catch {
      return [];
    }
  }

  /**
   * Lấy đường cong Equity / PnL / ROI% + Metrics Quant + Benchmark BTCUSDT cho 1 Bot
   */
  async getBotEquityHistory(userId: number, botId: number, range: EquityRange = '7d', includeBenchmark = false) {
    const bot = await this.botConfigRepo.findOne({
      where: { id: botId, userId },
    });
    if (!bot) {
      throw new NotFoundException('Không tìm thấy bot giao dịch');
    }

    const startMs = resolveRangeStartMs(range);
    const rows = await this.botSnapshotRepo.find({
      where: {
        botId,
        ...(startMs > 0 ? { snapshotTime: MoreThanOrEqual(String(startMs)) } : {}),
      },
      order: { snapshotTime: 'ASC' },
      take: 1500,
    });

    const points: EquityPointDto[] = rows.map((r) => ({
      timestamp: Number(r.snapshotTime),
      equityUsdt: r.equityUsdt,
      realizedPnl: r.realizedPnl,
      unrealizedPnl: r.unrealizedPnl,
      totalPnl: r.totalPnl,
      roiPct: r.roiPct,
      triggerSource: r.triggerSource,
    }));

    // Ghép điểm live hiện tại vào cuối chuỗi để đường chart phản ánh tức thì
    const livePoint = await this.computeLiveBotPoint(bot);
    if (points.length === 0 || livePoint.timestamp - points[points.length - 1].timestamp > 5000) {
      points.push({
        timestamp: livePoint.timestamp,
        equityUsdt: livePoint.equityUsdt,
        realizedPnl: livePoint.realizedPnl,
        unrealizedPnl: livePoint.unrealizedPnl,
        totalPnl: livePoint.totalPnl,
        roiPct: livePoint.roiPct,
        triggerSource: 'LIVE',
      });
    }

    const initialCapitalUsdt = rows[0]?.initialCapitalUsdt || livePoint.initialCapitalUsdt;
    const metrics = computeEquityMetrics(initialCapitalUsdt, points);

    const benchStart = points[0]?.timestamp ?? startMs;
    const benchmark = includeBenchmark ? await this.fetchBtcBenchmark(range, benchStart) : [];

    return {
      botId: bot.id,
      botName: bot.name,
      botType: bot.botType,
      executionMode: bot.executionMode || ExecutionModeEnum.PAPER,
      range,
      points,
      benchmark,
      metrics,
    };
  }

  /**
   * So sánh ROI% của nhiều Bot trên cùng 1 khung thời gian
   */
  async compareBotsEquity(userId: number, botIds: number[], range: EquityRange = '7d') {
    const uniqueIds = Array.from(new Set(botIds)).slice(0, 6);
    const series = [];

    for (const id of uniqueIds) {
      try {
        const hist = await this.getBotEquityHistory(userId, id, range, false);
        series.push({
          botId: hist.botId,
          botName: hist.botName,
          executionMode: hist.executionMode,
          metrics: hist.metrics,
          points: hist.points,
        });
      } catch {
        // Bỏ qua botId không tồn tại hoặc không thuộc user
      }
    }

    return {
      range,
      series,
    };
  }

  /**
   * Đường cong Equity / PnL cá nhân (tách riêng PAPER vs LIVE/TESTNET) + Benchmark BTCUSDT
   */
  async getPersonalEquityHistory(
    userId: number,
    range: EquityRange = '7d',
    executionMode: ExecutionModeEnum = ExecutionModeEnum.PAPER,
    includeBenchmark = true,
  ) {
    const startMs = resolveRangeStartMs(range);
    const rows = await this.portfolioSnapshotRepo.find({
      where: {
        userId,
        executionMode,
        ...(startMs > 0 ? { snapshotTime: MoreThanOrEqual(String(startMs)) } : {}),
      },
      order: { snapshotTime: 'ASC' },
      take: 1500,
    });

    const points: EquityPointDto[] = rows.map((r) => ({
      timestamp: Number(r.snapshotTime),
      equityUsdt: r.totalEquityUsdt,
      realizedPnl: r.totalPnlUsdt,
      unrealizedPnl: '0.00000000',
      totalPnl: r.totalPnlUsdt,
      roiPct: r.roiPct,
      triggerSource: 'CRON',
    }));

    let initialCapitalUsdt = rows[0]?.netDepositsUsdt || '0.00000000';
    const twrSeries = rows.map((r) => ({
      equityUsdt: r.totalEquityUsdt,
      netDepositsUsdt: r.netDepositsUsdt,
    }));

    if (executionMode === ExecutionModeEnum.PAPER) {
      const live = await this.computeLivePaperPortfolioPoint(userId);
      if (new BigNumber(initialCapitalUsdt).isLessThanOrEqualTo(0)) {
        initialCapitalUsdt = live.netDepositsUsdt;
      }
      if (points.length === 0 || live.timestamp - points[points.length - 1].timestamp > 5000) {
        points.push({
          timestamp: live.timestamp,
          equityUsdt: live.totalEquityUsdt,
          realizedPnl: live.totalPnlUsdt,
          unrealizedPnl: '0.00000000',
          totalPnl: live.totalPnlUsdt,
          roiPct: live.roiPct,
          triggerSource: 'LIVE',
        });
        twrSeries.push({
          equityUsdt: live.totalEquityUsdt,
          netDepositsUsdt: live.netDepositsUsdt,
        });
      }
    }

    const metrics: EquityMetricsDto = {
      ...computeEquityMetrics(initialCapitalUsdt, points),
      twrRoiPct: computeTimeWeightedReturnPct(twrSeries),
    };
    const benchStart = points[0]?.timestamp ?? startMs;
    const benchmark = includeBenchmark ? await this.fetchBtcBenchmark(range, benchStart) : [];

    return {
      userId,
      executionMode,
      range,
      points,
      benchmark,
      metrics,
    };
  }
}
