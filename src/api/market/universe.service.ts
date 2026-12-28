import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import BigNumber from 'bignumber.js';
import { MarketModeEnum } from 'src/constant/trading.enum';
import { UniverseSnapshot } from 'src/entities/universe-snapshot.entity';
import { Repository } from 'typeorm';
import { BinanceExchangeSymbolRaw, BinanceRestService } from './binance-rest.service';
import { CandleAggregatorService } from './candle-aggregator.service';
import { MarketSymbolInfo, UNIVERSE_TIER_LIMITS, UniverseTierName } from './market.interface';

/**
 * Danh sách Stablecoin & Fiat base đồng bộ 1:1 với BQSim (BUtils.STABLECOIN_BASE_BLACKLIST)
 * nhằm loại bỏ USDCUSDT, FDUSDUSDT, TUSDUSDT, USDTTRY... khỏi Universe giao dịch Spot.
 */
export const STABLECOIN_BASE_BLACKLIST = new Set<string>([
  'USDC',
  'FDUSD',
  'TUSD',
  'USDP',
  'USDE',
  'BUSD',
  'DAI',
  'USDS',
  'USD1',
  'BFUSD',
  'USDT',
  'PAX',
  'UST',
  'USTC',
  'PYUSD',
  'RLUSD',
  'XUSD',
  'EUR',
  'AEUR',
  'EURI',
  'GBP',
  'AUD',
  'TRY',
  'BRL',
  'ARS',
  'UAH',
  'ZAR',
  'PLN',
  'RON',
  'JPY',
  'MXN',
  'COP',
  'CZK',
  'NGN',
  'IDRT',
  'BIDR',
  'RUB',
]);

export function isValidSpotUsdtSymbol(symbol: string, excludeStablecoins = true): boolean {
  if (!symbol) return false;
  const upper = symbol.trim().toUpperCase();
  if (!upper.endsWith('USDT') || upper.length <= 4) {
    return false;
  }
  const base = upper.slice(0, -4);
  if (!/^[A-Z0-9]+$/.test(base)) {
    return false;
  }
  if (excludeStablecoins && STABLECOIN_BASE_BLACKLIST.has(base)) {
    return false;
  }
  return true;
}

export function extractDecimalsFromStep(stepStr: string | undefined, fallback: number): number {
  if (!stepStr) return fallback;
  const trimmed = stepStr.trim();
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx === -1) return 0;
  const frac = trimmed.slice(dotIdx + 1).replace(/0+$/, '');
  return frac.length;
}

export interface UniverseTierSummary {
  universeName: UniverseTierName;
  snapshotDate: string;
  marketMode: MarketModeEnum;
  minAdv: string;
  count: number;
  symbols: string[];
}

/**
 * UniverseService — Single Source of Truth cho danh sách cặp Spot USDT & các rổ TOP10..TOP100, ALL.
 *
 * Công thức khớp 1:1 với BQSim (top_liquid_univ.py):
 * - Chỉ giữ cặp Spot quoteAsset='USDT', status='TRADING', loại STABLECOIN_BASE_BLACKLIST.
 * - Tính tổng 20-day quoteVolume (nến 1d đã chốt).
 * - Lọc ngưỡng total20dQuoteVolume > minAdv * 20 (mặc định minAdv = 1,000,000 USDT/ngày).
 * - Sắp xếp giảm dần theo total20dQuoteVolume bằng BigNumber.js và cắt TOP10, TOP20, TOP30, TOP50, TOP100, ALL.
 */
@Injectable()
export class UniverseService implements OnModuleInit {
  private readonly logger = new Logger(UniverseService.name);
  private readonly LOOKBACK_DAYS = 20;
  private readonly DEFAULT_MIN_ADV = '1000000.00000000';
  private readonly CANDIDATE_PREFILTER_LIMIT = 150;
  private readonly KLINE_BATCH_CONCURRENCY = 5;

  // RAM cache cho snapshot mới nhất: key = `${marketMode}:${universeName}`
  private readonly latestSnapshots = new Map<string, UniverseSnapshot>();
  private readonly futuresTradableSymbols = new Set<string>();
  private isRefreshing = false;
  private lastExchangeSyncAt: string | null = null;
  private lastUniverseSyncAt: string | null = null;

  constructor(
    @InjectRepository(UniverseSnapshot)
    private readonly snapshotRepo: Repository<UniverseSnapshot>,
    private readonly binanceRest: BinanceRestService,
    private readonly candleAggregator: CandleAggregatorService,
  ) {}

  onModuleInit(): void {
    // Khởi tạo nền không chặn NestJS listen port
    void this.bootstrap().catch((err) => {
      this.logger.warn(`Universe bootstrap encountered an error: ${(err as Error).message}`);
    });
  }

  /**
   * Trả về ngày UTC chuẩn YYYY-MM-DD
   */
  getUtcDateString(date = new Date()): string {
    return date.toISOString().slice(0, 10);
  }

  /**
   * Khởi động: nạp cache từ Postgres trước (nhanh <5ms), sau đó đồng bộ /exchangeInfo
   * và tính snapshot hôm nay nếu trong DB chưa có.
   */
  async bootstrap(): Promise<void> {
    await this.loadLatestSnapshotsFromDb(MarketModeEnum.SPOT);
    await this.loadLatestSnapshotsFromDb(MarketModeEnum.FUTURES);
    await this.syncExchangeSymbols();
    await this.syncFuturesExchangeSymbols();

    const today = this.getUtcDateString();
    const top30 = this.latestSnapshots.get(`${MarketModeEnum.SPOT}:TOP30`);
    if (!top30 || top30.snapshotDate !== today) {
      await this.refreshDailyUniverses(today, MarketModeEnum.SPOT);
    }
    const futTop30 = this.latestSnapshots.get(`${MarketModeEnum.FUTURES}:TOP30`);
    if (!futTop30 || futTop30.snapshotDate !== today) {
      await this.refreshDailyUniverses(today, MarketModeEnum.FUTURES);
    }
  }

  /**
   * Cron chạy hằng ngày lúc 00:00:05 UTC để chốt rổ ALL, TOP10..TOP100 mới (cả SPOT và FUTURES).
   */
  @Cron('5 0 0 * * *', { timeZone: 'UTC' })
  async handleDailyUniverseCron(): Promise<void> {
    this.logger.log('Running daily 00:00:05 UTC UniverseSnapshot refresh (SPOT + FUTURES)...');
    await this.syncExchangeSymbols();
    await this.syncFuturesExchangeSymbols();
    const today = this.getUtcDateString();
    await this.refreshDailyUniverses(today, MarketModeEnum.SPOT);
    await this.refreshDailyUniverses(today, MarketModeEnum.FUTURES);
  }

  /**
   * Đồng bộ danh sách hợp đồng USDT-M Perpetual đang giao dịch từ Binance Futures /fapi/v1/exchangeInfo
   */
  async syncFuturesExchangeSymbols(): Promise<string[]> {
    try {
      if (!this.binanceRest.fetchFuturesExchangeInfo) {
        return Array.from(this.futuresTradableSymbols);
      }
      const rawSymbols = await this.binanceRest.fetchFuturesExchangeInfo();
      const valid: string[] = [];
      for (const item of rawSymbols) {
        if (
          item.status === 'TRADING' &&
          item.quoteAsset === 'USDT' &&
          (!item.contractType || item.contractType === 'PERPETUAL') &&
          isValidSpotUsdtSymbol(item.symbol, true)
        ) {
          valid.push(item.symbol.toUpperCase());
        }
      }
      if (valid.length > 0) {
        this.futuresTradableSymbols.clear();
        for (const sym of valid) {
          this.futuresTradableSymbols.add(sym);
        }
        this.logger.log(`Synced ${valid.length} valid USDT-M Perpetual Futures symbols from /fapi/v1/exchangeInfo.`);
      }
      return valid;
    } catch (err) {
      this.logger.warn(
        `Failed to sync Binance Futures /fapi/v1/exchangeInfo, keeping current registry: ${(err as Error).message}`,
      );
      return Array.from(this.futuresTradableSymbols);
    }
  }

  isFuturesTradable(symbol: string): boolean {
    if (this.futuresTradableSymbols.size === 0) return true;
    return this.futuresTradableSymbols.has(symbol.toUpperCase());
  }

  /**
   * Đồng bộ toàn bộ cặp Spot USDT hợp lệ từ Binance /api/v3/exchangeInfo
   * và cập nhật vào CandleAggregatorService để mở khóa OrderService & MatchingService.
   */
  async syncExchangeSymbols(): Promise<MarketSymbolInfo[]> {
    try {
      const rawSymbols = await this.binanceRest.fetchExchangeInfo();
      const parsed = this.parseSpotUsdtSymbols(rawSymbols);
      if (parsed.length > 0) {
        this.candleAggregator.setSupportedSymbols(parsed);
        this.lastExchangeSyncAt = new Date().toISOString();
        this.logger.log(
          `Synced ${parsed.length} valid Spot USDT symbols from Binance /exchangeInfo (stablecoins/fiat excluded).`,
        );
      }
      return parsed;
    } catch (err) {
      this.logger.warn(
        `Failed to sync Binance /exchangeInfo, keeping current symbol registry: ${(err as Error).message}`,
      );
      return this.candleAggregator.getSupportedSymbols();
    }
  }

  parseSpotUsdtSymbols(rawSymbols: BinanceExchangeSymbolRaw[]): MarketSymbolInfo[] {
    const result: MarketSymbolInfo[] = [];
    for (const item of rawSymbols) {
      if (
        item.status !== 'TRADING' ||
        item.quoteAsset !== 'USDT' ||
        item.isSpotTradingAllowed === false ||
        !isValidSpotUsdtSymbol(item.symbol, true)
      ) {
        continue;
      }

      const priceFilter = item.filters?.find((f) => f.filterType === 'PRICE_FILTER');
      const lotFilter = item.filters?.find((f) => f.filterType === 'LOT_SIZE');

      result.push({
        symbol: item.symbol.toUpperCase(),
        baseCurrency: item.baseAsset.toUpperCase(),
        quoteCurrency: item.quoteAsset.toUpperCase(),
        priceDecimals: extractDecimalsFromStep(priceFilter?.tickSize, 4),
        quantityDecimals: extractDecimalsFromStep(lotFilter?.stepSize, 4),
      });
    }
    return result;
  }

  /**
   * Tính toán thuần (pure BigNumber.js) các rổ ALL, TOP10, TOP20, TOP30, TOP50, TOP100
   * từ bản đồ { symbol -> total20dQuoteVolume }.
   */
  computeUniverseTiers(
    symbol20dQuoteVolumes: Map<string, string>,
    minAdv = this.DEFAULT_MIN_ADV,
    days = this.LOOKBACK_DAYS,
  ): Record<UniverseTierName, string[]> {
    const thresholdBN = new BigNumber(minAdv).multipliedBy(days);
    const eligible: { symbol: string; volumeBN: BigNumber }[] = [];

    for (const [symbol, volStr] of symbol20dQuoteVolumes.entries()) {
      if (!isValidSpotUsdtSymbol(symbol, true)) {
        continue;
      }
      const volBN = new BigNumber(volStr);
      if (!volBN.isFinite() || !volBN.isGreaterThan(thresholdBN)) {
        continue;
      }
      eligible.push({ symbol: symbol.toUpperCase(), volumeBN: volBN });
    }

    // Sắp xếp giảm dần theo 20d quoteVolume; hòa thì sắp theo alphabet để kết quả tất định
    eligible.sort((a, b) => {
      const cmp = b.volumeBN.comparedTo(a.volumeBN);
      if (cmp !== 0) return cmp;
      return a.symbol.localeCompare(b.symbol);
    });

    const rankedSymbols = eligible.map((e) => e.symbol);
    const result = {} as Record<UniverseTierName, string[]>;

    for (const [tier, limit] of Object.entries(UNIVERSE_TIER_LIMITS) as [UniverseTierName, number | null][]) {
      result[tier] = limit === null ? [...rankedSymbols] : rankedSymbols.slice(0, limit);
    }

    return result;
  }

  /**
   * Tính và lưu UniverseSnapshot cho ngày `snapshotDate`:
   * 1. Lấy 24hr tickers (1 request) để tiền lọc top 150 ứng viên thanh khoản cao nhất (tiết kiệm REST weight).
   * 2. Lấy 20 nến 1d đã chốt cho từng ứng viên (theo lô concurrency=5) để tính đúng 20d quoteVolume khớp BQSim.
   * 3. Upsert vào bảng universe_snapshot và cập nhật RAM cache.
   */
  async refreshDailyUniverses(
    snapshotDate = this.getUtcDateString(),
    marketMode: MarketModeEnum = MarketModeEnum.SPOT,
  ): Promise<Record<UniverseTierName, string[]>> {
    if (this.isRefreshing) {
      return this.getCachedTierMap(marketMode);
    }

    this.isRefreshing = true;
    try {
      const tickers = await this.binanceRest.fetch24hrTickers();
      const validSet = new Set(this.candleAggregator.getSupportedSymbols().map((s) => s.symbol));

      // Tiền lọc ứng viên theo 24h quoteVolume để chỉ gọi klines 1d cho nhóm thanh khoản cao
      const candidates = tickers
        .filter((t) => {
          const upper = t.symbol.toUpperCase();
          if (!isValidSpotUsdtSymbol(upper, true)) return false;
          if (marketMode === MarketModeEnum.FUTURES && this.futuresTradableSymbols.size > 0) {
            return this.futuresTradableSymbols.has(upper);
          }
          return validSet.size <= 3 || validSet.has(upper);
        })
        .map((t) => ({
          symbol: t.symbol.toUpperCase(),
          vol24hBN: new BigNumber(t.quoteVolume || '0'),
        }))
        .filter((c) => c.vol24hBN.isFinite() && c.vol24hBN.isGreaterThan(0))
        .sort((a, b) => b.vol24hBN.comparedTo(a.vol24hBN))
        .slice(0, this.CANDIDATE_PREFILTER_LIMIT);

      const volume20dMap = new Map<string, string>();

      for (let i = 0; i < candidates.length; i += this.KLINE_BATCH_CONCURRENCY) {
        const batch = candidates.slice(i, i + this.KLINE_BATCH_CONCURRENCY);
        await Promise.all(
          batch.map(async (cand) => {
            try {
              const dailyKlines = await this.binanceRest.fetchKlines({
                symbol: cand.symbol,
                interval: '1d',
                limit: this.LOOKBACK_DAYS,
                closedOnly: true,
              });

              let sumBN = new BigNumber(0);
              for (const k of dailyKlines) {
                const qv =
                  k.quoteVolume && new BigNumber(k.quoteVolume).isGreaterThan(0)
                    ? new BigNumber(k.quoteVolume)
                    : new BigNumber(k.close).multipliedBy(k.volume);
                if (qv.isFinite()) {
                  sumBN = sumBN.plus(qv);
                }
              }
              volume20dMap.set(cand.symbol, sumBN.toFixed(8));
            } catch (err) {
              this.logger.debug(`Skip 20d volume fetch for ${cand.symbol}: ${(err as Error).message}`);
            }
          }),
        );
      }

      const tiers = this.computeUniverseTiers(volume20dMap, this.DEFAULT_MIN_ADV, this.LOOKBACK_DAYS);

      for (const [tierName, symbols] of Object.entries(tiers) as [UniverseTierName, string[]][]) {
        const entity = this.snapshotRepo.create({
          universeName: tierName,
          snapshotDate,
          marketMode,
          symbols,
          minAdv: this.DEFAULT_MIN_ADV,
        });
        await this.snapshotRepo.save(entity);
        this.latestSnapshots.set(`${marketMode}:${tierName}`, entity);
      }

      this.lastUniverseSyncAt = new Date().toISOString();
      this.logger.log(
        `Saved UniverseSnapshot [${snapshotDate}][${marketMode}]: ALL=${tiers.ALL.length}, TOP30=${tiers.TOP30.length}, TOP10=${tiers.TOP10.length}`,
      );

      return tiers;
    } finally {
      this.isRefreshing = false;
    }
  }

  /**
   * Nạp snapshot mới nhất của từng tier từ PostgreSQL vào RAM cache
   */
  async loadLatestSnapshotsFromDb(marketMode: MarketModeEnum = MarketModeEnum.SPOT): Promise<void> {
    const tierNames = Object.keys(UNIVERSE_TIER_LIMITS) as UniverseTierName[];
    for (const tierName of tierNames) {
      const latest = await this.snapshotRepo.findOne({
        where: { universeName: tierName, marketMode },
        order: { snapshotDate: 'DESC' },
      });
      if (latest) {
        this.latestSnapshots.set(`${marketMode}:${tierName}`, latest);
      }
    }
  }

  /**
   * Lấy 1 Universe cụ thể (mặc định mới nhất trong RAM/DB; nếu truyền snapshotDate sẽ truy vấn đúng ngày đó)
   */
  async getUniverse(
    name: string,
    marketMode: MarketModeEnum = MarketModeEnum.SPOT,
    snapshotDate?: string,
  ): Promise<UniverseTierSummary | null> {
    const normalizedName = name.trim().toUpperCase() as UniverseTierName;
    if (!(normalizedName in UNIVERSE_TIER_LIMITS)) {
      return null;
    }

    if (snapshotDate) {
      const row = await this.snapshotRepo.findOne({
        where: {
          universeName: normalizedName,
          marketMode,
          snapshotDate,
        },
      });
      return row ? this.toSummary(row) : null;
    }

    const cached = this.latestSnapshots.get(`${marketMode}:${normalizedName}`);
    if (cached) {
      return this.toSummary(cached);
    }

    const row = await this.snapshotRepo.findOne({
      where: { universeName: normalizedName, marketMode },
      order: { snapshotDate: 'DESC' },
    });
    if (!row) return null;

    this.latestSnapshots.set(`${marketMode}:${normalizedName}`, row);
    return this.toSummary(row);
  }

  /**
   * Lấy toàn bộ các rổ Universe mới nhất (ALL, TOP10..TOP100)
   */
  async getAllLatestUniverses(
    marketMode: MarketModeEnum = MarketModeEnum.SPOT,
  ): Promise<Record<string, UniverseTierSummary>> {
    const result: Record<string, UniverseTierSummary> = {};
    const tierNames = Object.keys(UNIVERSE_TIER_LIMITS) as UniverseTierName[];

    for (const tierName of tierNames) {
      const summary = await this.getUniverse(tierName, marketMode);
      if (summary) {
        result[tierName] = summary;
      }
    }
    return result;
  }

  private getCachedTierMap(marketMode: MarketModeEnum): Record<UniverseTierName, string[]> {
    const out = {} as Record<UniverseTierName, string[]>;
    for (const tier of Object.keys(UNIVERSE_TIER_LIMITS) as UniverseTierName[]) {
      out[tier] = this.latestSnapshots.get(`${marketMode}:${tier}`)?.symbols || [];
    }
    return out;
  }

  private toSummary(row: UniverseSnapshot): UniverseTierSummary {
    return {
      universeName: row.universeName as UniverseTierName,
      snapshotDate: row.snapshotDate,
      marketMode: row.marketMode,
      minAdv: row.minAdv,
      count: row.symbols?.length || 0,
      symbols: row.symbols || [],
    };
  }

  getStatus() {
    const tiers: Record<string, { snapshotDate: string; count: number }> = {};
    for (const [key, snap] of this.latestSnapshots.entries()) {
      tiers[key] = {
        snapshotDate: snap.snapshotDate,
        count: snap.symbols?.length || 0,
      };
    }

    return {
      isRefreshing: this.isRefreshing,
      supportedSymbolsCount: this.candleAggregator.getSupportedSymbols().length,
      lastExchangeSyncAt: this.lastExchangeSyncAt,
      lastUniverseSyncAt: this.lastUniverseSyncAt,
      tiers,
    };
  }
}
