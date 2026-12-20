import {
  Body,
  Delete,
  Get,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ExecutionModeEnum } from 'src/constant/trading.enum';
import { ApiHandleResponse } from 'src/decorator/api.decorator';
import { IsAuthController } from 'src/decorator/auth.decorator';
import { CreateBotDto } from 'src/dto/bot-dto/create-bot.dto';
import { RequestAuth } from 'src/dto/common-request.dto';
import { BotAnalyticsService, EquityRange } from './bot-analytics.service';
import { BotService } from './bot.service';

const VALID_RANGES = new Set<EquityRange>(['24h', '7d', '30d', 'all']);

function parseRange(raw?: string): EquityRange {
  if (raw && VALID_RANGES.has(raw as EquityRange)) {
    return raw as EquityRange;
  }
  return '7d';
}

function parseExecutionMode(raw?: string): ExecutionModeEnum {
  if (
    raw === ExecutionModeEnum.BINANCE_LIVE ||
    raw === ExecutionModeEnum.BINANCE_TESTNET ||
    raw === ExecutionModeEnum.PAPER
  ) {
    return raw;
  }
  return ExecutionModeEnum.PAPER;
}

@IsAuthController(
  'bots',
  'Automated Trading Bots (Grid & External Alpha Signals)',
  true,
  false,
)
export class BotController {
  constructor(
    private readonly botService: BotService,
    private readonly botAnalyticsService: BotAnalyticsService,
  ) {}

  @Post('/')
  @ApiOperation({
    summary: 'Tạo cấu hình bot giao dịch tự động mới',
    description:
      'Hỗ trợ 3 chế độ: GRID_TRADING (Lưới giá), ALPHA_SIGNAL (1 cặp coin), và PORTFOLIO_REBALANCE (Tái cân bằng danh mục đa coin từ BQSim / Python Quant Worker)',
  })
  @ApiHandleResponse({
    summary: 'Create trading bot',
    type: Object,
    httpStatus: HttpStatus.CREATED,
  })
  async createBot(@Body() dto: CreateBotDto, @Req() req: RequestAuth) {
    const userId = req.user.userId;
    return await this.botService.createBot(userId, dto);
  }

  @Get('/')
  @ApiOperation({
    summary: 'Lấy danh sách các bot của người dùng kèm PnL thống kê',
  })
  @ApiHandleResponse({
    summary: 'List user bots',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async getUserBots(@Req() req: RequestAuth) {
    const userId = req.user.userId;
    return await this.botService.getUserBots(userId);
  }

  @Get('/signals/status')
  @ApiOperation({
    summary:
      'Giám sát trạng thái & độ trễ pipeline nhận tín hiệu Alpha từ Python Quant Worker',
  })
  @ApiHandleResponse({
    summary: 'Get alpha signal consumer status',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  getSignalPipelineStatus() {
    return this.botService.getSignalPipelineStatus();
  }

  @Get('/analytics/compare')
  @ApiOperation({
    summary: 'So sánh đường cong ROI% của nhiều Bot trên cùng 1 khung thời gian',
  })
  @ApiHandleResponse({
    summary: 'Compare multiple bots ROI% equity curves',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async compareBotsEquity(
    @Query('botIds') botIdsRaw: string | undefined,
    @Query('range') rangeRaw: string | undefined,
    @Req() req: RequestAuth,
  ) {
    const userId = req.user.userId;
    const ids = (botIdsRaw || '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
    return await this.botAnalyticsService.compareBotsEquity(
      userId,
      ids,
      parseRange(rangeRaw),
    );
  }

  @Get('/analytics/personal-equity')
  @ApiOperation({
    summary:
      'Lấy đường cong Equity / PnL / ROI% cá nhân (tách riêng Paper vs Live/Testnet) kèm benchmark BTCUSDT',
  })
  @ApiHandleResponse({
    summary: 'Get personal equity history curve',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async getPersonalEquityHistory(
    @Query('range') rangeRaw: string | undefined,
    @Query('executionMode') executionModeRaw: string | undefined,
    @Query('benchmark') benchmarkRaw: string | undefined,
    @Req() req: RequestAuth,
  ) {
    const userId = req.user.userId;
    const includeBenchmark = benchmarkRaw !== 'false';
    return await this.botAnalyticsService.getPersonalEquityHistory(
      userId,
      parseRange(rangeRaw),
      parseExecutionMode(executionModeRaw),
      includeBenchmark,
    );
  }

  @Get('/:id/positions')
  @ApiOperation({
    summary: 'Lấy danh sách vị thế coin riêng của 1 bot (bot_position)',
    description:
      'Hiển thị sổ vị thế cô lập của bot kèm markPrice, giá trị USDT và Unrealized PnL tính bằng BigNumber',
  })
  @ApiHandleResponse({
    summary: 'Get isolated bot positions',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async getBotPositions(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestAuth,
  ) {
    const userId = req.user.userId;
    return await this.botService.getBotPositions(userId, id);
  }

  @Get('/:id/trades')
  @ApiOperation({
    summary: 'Lấy lịch sử khớp lệnh (trade) truy vết theo bot_id',
  })
  @ApiHandleResponse({
    summary: 'Get trades attributed to a bot',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async getBotTrades(
    @Param('id', ParseIntPipe) id: number,
    @Query('limit') limitRaw: string | undefined,
    @Req() req: RequestAuth,
  ) {
    const userId = req.user.userId;
    const parsedLimit = limitRaw ? Number(limitRaw) : 100;
    const limit = Number.isFinite(parsedLimit) ? parsedLimit : 100;
    return await this.botAnalyticsService.getBotTrades(userId, id, limit);
  }

  @Get('/:id/audit')
  @ApiOperation({
    summary:
      'Bot Self-Audit: Replay toàn bộ bảng trade gốc theo bot_id để kiểm chứng Realized PnL & vị thế bot_position',
  })
  @ApiHandleResponse({
    summary: 'Run deterministic self-audit for bot profit and positions',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async auditBotProfit(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestAuth,
  ) {
    const userId = req.user.userId;
    return await this.botAnalyticsService.auditBotProfit(userId, id);
  }

  @Get('/:id/equity-history')
  @ApiOperation({
    summary:
      'Lấy chuỗi thời gian Equity / PnL / ROI% + Metrics Quant (Max Drawdown, Peak) + Benchmark BTCUSDT cho 1 Bot',
  })
  @ApiHandleResponse({
    summary: 'Get bot equity curve history',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async getBotEquityHistory(
    @Param('id', ParseIntPipe) id: number,
    @Query('range') rangeRaw: string | undefined,
    @Query('benchmark') benchmarkRaw: string | undefined,
    @Req() req: RequestAuth,
  ) {
    const userId = req.user.userId;
    const includeBenchmark = benchmarkRaw === 'true';
    return await this.botAnalyticsService.getBotEquityHistory(
      userId,
      id,
      parseRange(rangeRaw),
      includeBenchmark,
    );
  }

  @Get('/:id')
  @ApiOperation({
    summary: 'Xem chi tiết 1 bot giao dịch',
  })
  @ApiHandleResponse({
    summary: 'Get bot detail',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async getBotById(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestAuth,
  ) {
    const userId = req.user.userId;
    return await this.botService.getBotById(userId, id);
  }

  @Patch('/:id/start')
  @ApiOperation({
    summary: 'Kích hoạt chạy bot (Start)',
    description:
      'Khởi tạo lưới lệnh chờ với Grid Bot, hoặc đăng ký lắng nghe tín hiệu trên RabbitMQ trading.signals với Alpha Signal Bot',
  })
  @ApiHandleResponse({
    summary: 'Start bot',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async startBot(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestAuth,
  ) {
    const userId = req.user.userId;
    return await this.botService.startBot(userId, id);
  }

  @Patch('/:id/stop')
  @ApiOperation({
    summary: 'Tạm dừng bot (Stop)',
    description:
      'Hủy toàn bộ lệnh đang treo (Grid) hoặc ngưng nhận tín hiệu (Alpha Signal)',
  })
  @ApiHandleResponse({
    summary: 'Stop bot',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async stopBot(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestAuth,
  ) {
    const userId = req.user.userId;
    return await this.botService.stopBot(userId, id);
  }

  @Delete('/:id')
  @ApiOperation({
    summary: 'Xóa cấu hình bot',
  })
  @ApiHandleResponse({
    summary: 'Delete bot',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async deleteBot(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestAuth,
  ) {
    const userId = req.user.userId;
    await this.botService.deleteBot(userId, id);
    return { success: true };
  }
}
