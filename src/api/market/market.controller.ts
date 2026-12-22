import { Controller, Get, NotFoundException, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { MarketModeEnum } from 'src/constant/trading.enum';
import { ApiHandleResponse } from 'src/decorator/api.decorator';
import { GetCandlesDto } from 'src/dto/market-dto/get-candles.dto';
import { GetKlinesDto } from 'src/dto/market-dto/get-klines.dto';
import { GetUniverseDto } from 'src/dto/market-dto/get-universe.dto';
import { BinanceIngestionService } from './binance-ingestion.service';
import { CandleAggregatorService } from './candle-aggregator.service';
import { CandleStoreService } from './candle-store.service';
import { KlineBackfillService } from './kline-backfill.service';
import { MarketKafkaService } from './market-kafka.service';
import { KlineInterval } from './market.interface';
import { UniverseService } from './universe.service';

@ApiTags('Market Data & Streaming (Binance & Kafka)')
@Controller('market')
export class MarketController {
  constructor(
    private readonly candleAggregator: CandleAggregatorService,
    private readonly candleStore: CandleStoreService,
    private readonly klineBackfill: KlineBackfillService,
    private readonly binanceIngestion: BinanceIngestionService,
    private readonly kafkaService: MarketKafkaService,
    private readonly universeService: UniverseService,
  ) {}

  @Get('/symbols')
  @ApiOperation({
    summary: 'Danh sách các cặp giao dịch được hỗ trợ',
    description: 'Danh sách các cặp tiền (BTCUSDT, ETHUSDT, SOLUSDT) kèm quy cách thập phân',
  })
  @ApiHandleResponse({
    summary: 'Get supported symbols',
    type: Object,
  })
  getSupportedSymbols() {
    return this.candleAggregator.getSupportedSymbols();
  }

  @Get('/ticker/:symbol')
  @ApiOperation({
    summary: 'Lấy giá khớp mới nhất của một cặp giao dịch',
    description: 'Trả về thông tin tick mới nhất nhận từ Binance WebSocket',
  })
  @ApiHandleResponse({
    summary: 'Get latest ticker by symbol',
    type: Object,
  })
  getLatestTicker(@Param('symbol') symbol: string) {
    return this.candleAggregator.getLatestPrice(symbol);
  }

  @Get('/tickers')
  @ApiOperation({
    summary: 'Lấy toàn bộ giá khớp mới nhất của tất cả các cặp giao dịch',
    description: 'Bảng giá realtime tóm tắt của toàn bộ thị trường',
  })
  @ApiHandleResponse({
    summary: 'Get all latest tickers',
    type: Object,
  })
  getAllLatestTickers() {
    return this.candleAggregator.getAllLatestPrices();
  }

  @Get('/candles')
  @ApiOperation({
    summary: 'Lấy dữ liệu nến (OHLCV) để vẽ đồ thị TradingView (hỗ trợ mọi altcoin & kéo lùi lịch sử)',
    description:
      '1s lấy từ tick aggregator; 1m/5m/15m/1h/4h/1d ưu tiên CandleStore và tự động fallback Binance REST on-demand khi thiếu hoặc kéo lùi endTime',
  })
  @ApiHandleResponse({
    summary: 'Get candlesticks for charting',
    type: Object,
  })
  async getCandles(@Query() query: GetCandlesDto) {
    const interval = query.interval || '5m';
    const limit = query.limit || 100;

    if (interval === '1s') {
      const oneSec = this.candleAggregator.getCandles(query.symbol, '1s', limit);
      if (query.endTime !== undefined) {
        return oneSec.filter((c) => c.openTime <= query.endTime!);
      }
      return oneSec;
    }

    const candles = await this.klineBackfill.getChartCandles(
      query.symbol,
      interval as KlineInterval,
      limit,
      query.endTime,
    );

    // Chỉ ghép nến live đang chạy khi không phải truy vấn lịch sử sâu (`endTime`)
    if (query.endTime === undefined) {
      const active = this.candleAggregator.getActiveCandle(query.symbol, interval);
      if (active) {
        const last = candles[candles.length - 1];
        if (!last || active.openTime > last.openTime) {
          return [...candles, active].slice(-limit);
        }
        if (active.openTime === last.openTime) {
          return [...candles.slice(0, -1), active];
        }
      }
    }

    return candles;
  }

  @Get('/klines')
  @ApiOperation({
    summary: 'Lấy nến ĐÃ CHỐT (Closed Klines) chuẩn Binance cho Quant Worker warm-up',
    description:
      'Chỉ trả về nến isClosed=true (đọc O(1) từ RAM 1000 nến hoặc fallback PostgreSQL), tăng dần theo openTime, khớp 1:1 với backtest',
  })
  @ApiHandleResponse({
    summary: 'Get closed historical klines for quant warm-up',
    type: Object,
  })
  async getClosedKlines(@Query() query: GetKlinesDto) {
    return this.klineBackfill.getClosedKlinesForQuant(
      query.symbol,
      (query.interval || '5m') as KlineInterval,
      query.limit || 1000,
      query.endTime,
    );
  }

  @Get('/universe')
  @ApiOperation({
    summary: 'Lấy danh sách coin của một Universe (ALL, TOP10, TOP20, TOP30, TOP50, TOP100)',
    description:
      'Chốt mỗi ngày 00:00:05 UTC theo 20d quoteVolume (> 1M USDT/ngày, loại Stablecoin/Fiat), khớp 1:1 với BQSim',
  })
  @ApiHandleResponse({
    summary: 'Get universe snapshot by tier name',
    type: Object,
  })
  async getUniverse(@Query() query: GetUniverseDto) {
    const tierName = (query.name || 'TOP30').toUpperCase();
    const marketMode = query.marketMode || MarketModeEnum.SPOT;
    const universe = await this.universeService.getUniverse(tierName, marketMode, query.date);
    if (!universe) {
      throw new NotFoundException(
        `Không tìm thấy Universe [${tierName}] cho chế độ [${marketMode}]${query.date ? ` ngày ${query.date}` : ''}`,
      );
    }
    return universe;
  }

  @Get('/universes')
  @ApiOperation({
    summary: 'Lấy toàn bộ các rổ Universe mới nhất (ALL, TOP10..TOP100)',
    description: 'Trả về snapshot mới nhất của tất cả các rổ Universe phục vụ Quant Worker và Dashboard',
  })
  @ApiHandleResponse({
    summary: 'Get all latest universe snapshots',
    type: Object,
  })
  async getAllUniverses(@Query('marketMode') marketMode: MarketModeEnum = MarketModeEnum.SPOT) {
    return this.universeService.getAllLatestUniverses(marketMode);
  }

  @Get('/pipeline-status')
  @ApiOperation({
    summary: 'Kiểm tra trạng thái đường truyền dữ liệu (Pipeline Status)',
    description:
      'Giám sát kết nối Binance WebSocket, độ trễ kline, trạng thái warm-up/backfill, RAM buffer, Universe và Kafka Producer',
  })
  @ApiHandleResponse({
    summary: 'Get pipeline health and statistics',
    type: Object,
  })
  getPipelineStatus() {
    return {
      binanceIngestion: this.binanceIngestion.getStatus(),
      klineBackfill: this.klineBackfill.getStatus(),
      candleStore: this.candleStore.getStats(),
      kafkaPipeline: this.kafkaService.getStatus(),
      universe: this.universeService.getStatus(),
      timestamp: new Date().toISOString(),
    };
  }
}
