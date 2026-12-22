import {
  Body,
  Controller,
  Get,
  Headers,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { timingSafeEqual } from 'crypto';
import { ENV } from 'src/config/environment';
import { ApiHandleResponse } from 'src/decorator/api.decorator';
import { IsAuthController } from 'src/decorator/auth.decorator';
import { CopyBotAgentDto, ListBotAgentsQueryDto, UpdateBotAgentSettingsDto } from 'src/dto/bot-dto/bot-agent.dto';
import { RequestAuth } from 'src/dto/common-request.dto';
import { EquityRange } from './bot-analytics.service';
import { BotAgentService, UploadedRawFile } from './bot-agent.service';

const VALID_RANGES = new Set<EquityRange>(['24h', '7d', '30d', 'all']);

function parseRange(raw?: string): EquityRange {
  return raw && VALID_RANGES.has(raw as EquityRange) ? (raw as EquityRange) : '30d';
}

function isValidApiKey(provided: string | undefined): boolean {
  if (!provided || !ENV.API_KEY) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(ENV.API_KEY);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

@IsAuthController('bot-agents', 'Bot Agents Marketplace, Upload & Copy-Trading', true, false)
export class BotAgentController {
  constructor(private readonly botAgentService: BotAgentService) {}

  @Post('/upload')
  @ApiOperation({
    summary: 'Upload Bot Agent (.json config + 1..10 file .py alpha) và tự động chạy Simulation Gate',
    description:
      'Mọi người dùng đã đăng nhập đều có thể đăng ký Bot Agent. Hệ thống sẽ chạy AST Security Guard + Subprocess Sandbox + Look-Ahead Test + Hard Gate Thresholds; chỉ khi PASS mới chuyển sang ACTIVE.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiHandleResponse({
    summary: 'Upload bot agent bundle for simulation gate',
    type: Object,
    httpStatus: HttpStatus.CREATED,
  })
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'config', maxCount: 1 },
        { name: 'files', maxCount: 10 },
      ],
      {
        limits: {
          fileSize: ENV.BOT_AGENT.MAX_FILE_BYTES,
          files: 11,
        },
      },
    ),
  )
  async uploadBotAgent(
    @UploadedFiles()
    uploaded: {
      config?: UploadedRawFile[];
      files?: UploadedRawFile[];
    },
    @Req() req: RequestAuth,
  ) {
    return this.botAgentService.uploadBotAgent(req.user.userId, uploaded?.config?.[0], uploaded?.files || []);
  }

  @Post('/:id/resimulate')
  @ApiOperation({ summary: 'Chạy lại Simulation Gate cho Bot Agent của bạn' })
  @ApiHandleResponse({ summary: 'Re-run simulation gate', type: Object, httpStatus: HttpStatus.OK })
  async resimulate(@Param('id', ParseIntPipe) id: number, @Req() req: RequestAuth) {
    return this.botAgentService.resimulateBotAgent(req.user.userId, id);
  }

  @Get('/')
  @ApiOperation({
    summary: 'Danh sách chợ Bot Agents (/bots): toàn bộ Bot PUBLIC & ACTIVE + Bot của chính bạn',
  })
  @ApiHandleResponse({ summary: 'List marketplace bot agents', type: Object, httpStatus: HttpStatus.OK })
  async listAgents(@Query() query: ListBotAgentsQueryDto, @Req() req: RequestAuth) {
    return this.botAgentService.listMarketplaceAgents(req.user.userId, query);
  }

  @Get('/:id')
  @ApiOperation({ summary: 'Xem chi tiết Bot Agent, kết quả Simulation Gate & Live Model NAV' })
  @ApiHandleResponse({ summary: 'Get bot agent detail', type: Object, httpStatus: HttpStatus.OK })
  async getAgentDetail(@Param('id', ParseIntPipe) id: number, @Req() req: RequestAuth) {
    return this.botAgentService.getAgentDetail(req.user.userId, id);
  }

  @Get('/:id/equity-history')
  @ApiOperation({ summary: 'Đường cong Live Model NAV / ROI% / Drawdown% của Bot Agent' })
  @ApiHandleResponse({ summary: 'Get bot agent live equity history', type: Object, httpStatus: HttpStatus.OK })
  async getAgentEquityHistory(
    @Param('id', ParseIntPipe) id: number,
    @Query('range') range: string | undefined,
    @Req() req: RequestAuth,
  ) {
    return this.botAgentService.getAgentEquityHistory(req.user.userId, id, parseRange(range));
  }

  @Patch('/:id/settings')
  @ApiOperation({ summary: 'Cập nhật hiển thị (PUBLIC/PRIVATE) hoặc tạm dừng/kích hoạt lại Bot Agent' })
  @ApiHandleResponse({ summary: 'Update bot agent visibility/status', type: Object, httpStatus: HttpStatus.OK })
  async updateSettings(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateBotAgentSettingsDto,
    @Req() req: RequestAuth,
  ) {
    return this.botAgentService.updateAgentSettings(req.user.userId, id, dto);
  }

  @Post('/:id/copy')
  @ApiOperation({
    summary: 'Copy Trade 1 click theo một Bot Agent đang ACTIVE',
    description:
      'Tạo và kích hoạt một phiên BotSubscription (bot_config) riêng gắn với ví & chế độ thực thi (PAPER/TESTNET/LIVE) của người copy.',
  })
  @ApiHandleResponse({ summary: 'Copy trade a bot agent', type: Object, httpStatus: HttpStatus.CREATED })
  async copyBotAgent(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CopyBotAgentDto,
    @Req() req: RequestAuth,
  ) {
    return this.botAgentService.copyBotAgent(req.user.userId, id, dto);
  }
}

@ApiTags('Internal Quant Worker Sync')
@Controller('bot-agents/internal')
export class BotAgentInternalController {
  constructor(private readonly botAgentService: BotAgentService) {}

  @Get('/active')
  @ApiOperation({
    summary: 'Internal API cho Python quant-worker tải danh sách BotAgent đang ACTIVE kèm mã nguồn (.py + .json)',
  })
  @ApiHandleResponse({ summary: 'Get active bot agents for quant worker', type: Object, httpStatus: HttpStatus.OK })
  async getActiveAgentsForWorker(@Headers('x-api-key') apiKey: string | undefined) {
    if (!isValidApiKey(apiKey)) {
      throw new UnauthorizedException('Invalid X-Api-Key for internal quant-worker endpoint');
    }
    return this.botAgentService.getActiveAgentsForWorker();
  }
}
