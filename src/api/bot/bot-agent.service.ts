import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import BigNumber from 'bignumber.js';
import { createHash } from 'crypto';
import { KLINE_INTERVALS, KlineInterval } from 'src/api/market/market.interface';
import { OrderRabbitmqService } from 'src/api/order/order-rabbitmq.service';
import { ENV } from 'src/config/environment';
import {
  BotAgentStatusEnum,
  BotAgentVisibilityEnum,
  BotTypeEnum,
  ExecutionModeEnum,
  MarketModeEnum,
} from 'src/constant/trading.enum';
import { CopyBotAgentDto, ListBotAgentsQueryDto, UpdateBotAgentSettingsDto } from 'src/dto/bot-dto/bot-agent.dto';
import {
  BotAgent,
  BotAgentConfigJson,
  BotAgentSimulationReport,
  BotAgentSourceFile,
} from 'src/entities/bot-agent.entity';
import { BotConfig } from 'src/entities/bot-config.entity';
import { Repository } from 'typeorm';
import { EquityRange } from './bot-analytics.service';
import { BotModelPortfolioService } from './bot-model-portfolio.service';
import { BotService } from './bot.service';
import { PortfolioRebalancerService } from './portfolio-rebalancer.service';

const SAFE_CODE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,79}$/;
const SAFE_PY_FILENAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.py$/;
const VALID_UNIVERSES = new Set(['ALL', 'TOP10', 'TOP20', 'TOP30', 'TOP50', 'TOP100']);

// Kiểm tra nhanh sơ bộ ở tầng API (hàng rào thực thi thật nằm tại Python AST Guard + Subprocess Sandbox)
const QUICK_FORBIDDEN_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  {
    pattern: /\bimport\s+(os|sys|subprocess|socket|requests|urllib|http|shutil|ctypes|pickle|importlib)\b/,
    label: 'forbidden import',
  },
  {
    pattern: /\bfrom\s+(os|sys|subprocess|socket|requests|urllib|http|shutil|ctypes|pickle|importlib)\b/,
    label: 'forbidden from-import',
  },
  { pattern: /\b(eval|exec|compile|__import__|open)\s*\(/, label: 'forbidden builtin call' },
  { pattern: /__(subclasses|globals|builtins|bases|mro|code)__/, label: 'forbidden dunder escape' },
];

export interface UploadedRawFile {
  originalname: string;
  buffer: Buffer;
  size: number;
}

@Injectable()
export class BotAgentService implements OnModuleInit {
  private readonly logger = new Logger(BotAgentService.name);

  constructor(
    @InjectRepository(BotAgent)
    private readonly botAgentRepo: Repository<BotAgent>,
    @InjectRepository(BotConfig)
    private readonly botConfigRepo: Repository<BotConfig>,
    private readonly rabbitmqService: OrderRabbitmqService,
    private readonly botService: BotService,
    private readonly modelPortfolioService: BotModelPortfolioService,
    @Optional() private readonly portfolioRebalancer?: PortfolioRebalancerService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.rabbitmqService?.registerSimulationResultConsumer) {
      await this.rabbitmqService.registerSimulationResultConsumer((payload) => this.handleSimulationResult(payload));
    }
  }

  /**
   * Bất kỳ User/Admin nào đều có thể upload 1 file .json config + 1..10 file .py alpha.
   * Sau khi validate cấu trúc & bảo mật sơ bộ, BotAgent vào trạng thái SIMULATING và đẩy lên queue `bot.simulation`.
   */
  async uploadBotAgent(
    userId: number,
    configFile: UploadedRawFile | undefined,
    pyFiles: UploadedRawFile[],
  ): Promise<Partial<BotAgent>> {
    if (!configFile || !configFile.buffer || configFile.buffer.length === 0) {
      throw new BadRequestException('Thiếu file cấu hình .json (field: config)');
    }
    if (!pyFiles || pyFiles.length === 0) {
      throw new BadRequestException('Cần upload ít nhất 1 file thuật toán .py (field: files)');
    }
    if (pyFiles.length > ENV.BOT_AGENT.MAX_FILES_PER_AGENT) {
      throw new BadRequestException(`Tối đa ${ENV.BOT_AGENT.MAX_FILES_PER_AGENT} file .py cho mỗi Bot Agent`);
    }

    let rawConfig: BotAgentConfigJson;
    try {
      rawConfig = JSON.parse(configFile.buffer.toString('utf-8')) as BotAgentConfigJson;
    } catch {
      throw new BadRequestException('File config không phải JSON hợp lệ');
    }

    const code = String(rawConfig.code || '').trim();
    const name = String(rawConfig.name || code).trim();
    if (!SAFE_CODE_REGEX.test(code)) {
      throw new BadRequestException('Trường "code" phải dài 3-80 ký tự, chỉ gồm chữ, số, "_" hoặc "-"');
    }
    if (!name || name.length > 120) {
      throw new BadRequestException('Trường "name" không hợp lệ (1-120 ký tự)');
    }

    const mode = rawConfig.mode === 'FUTURES_LONG_SHORT' ? 'FUTURES_LONG_SHORT' : 'SPOT_LONG_ONLY';
    const universe = String(rawConfig.universe || 'TOP30')
      .trim()
      .toUpperCase();
    if (!VALID_UNIVERSES.has(universe)) {
      throw new BadRequestException(
        `Universe không hợp lệ: ${universe} (hỗ trợ: ${Array.from(VALID_UNIVERSES).join(', ')})`,
      );
    }

    const interval = String(rawConfig.interval || '1h').trim();
    if (!(KLINE_INTERVALS as string[]).includes(interval)) {
      throw new BadRequestException(`Khung thời gian (interval) không hợp lệ: ${interval}`);
    }

    if (!Array.isArray(rawConfig.components) || rawConfig.components.length === 0) {
      throw new BadRequestException('Config JSON phải có ít nhất 1 phần tử trong mảng "components"');
    }

    const maxWeightBN = new BigNumber(rawConfig.maxWeight ?? 0.4);
    if (!maxWeightBN.isFinite() || maxWeightBN.isLessThanOrEqualTo(0) || maxWeightBN.isGreaterThan(1)) {
      throw new BadRequestException('maxWeight phải nằm trong khoảng (0, 1]');
    }

    const minBarsRequired = Math.max(10, Math.min(950, Number(rawConfig.minBarsRequired ?? 200)));
    const barrierTimeoutSec = Math.max(1, Math.min(30, Number(rawConfig.barrierTimeoutSec ?? 3.0)));
    const requiresDerivatives = Boolean(rawConfig.requiresDerivatives ?? false);
    const visibility =
      rawConfig.visibility === BotAgentVisibilityEnum.PRIVATE
        ? BotAgentVisibilityEnum.PRIVATE
        : BotAgentVisibilityEnum.PUBLIC;

    // Validate từng file .py
    const sourceFiles: BotAgentSourceFile[] = [];
    const uploadedNames = new Set<string>();

    for (const file of pyFiles) {
      const fname = file.originalname.trim();
      if (!SAFE_PY_FILENAME_REGEX.test(fname)) {
        throw new BadRequestException(`Tên file không hợp lệ: "${fname}" (chỉ chấp nhận [A-Za-z0-9._-].py)`);
      }
      if (file.buffer.length === 0 || file.buffer.length > ENV.BOT_AGENT.MAX_FILE_BYTES) {
        throw new BadRequestException(
          `File "${fname}" vượt giới hạn dung lượng (1 byte .. ${ENV.BOT_AGENT.MAX_FILE_BYTES} bytes)`,
        );
      }
      if (uploadedNames.has(fname)) {
        throw new BadRequestException(`Trùng tên file "${fname}" trong gói upload`);
      }
      const content = file.buffer.toString('utf-8');
      if (!/\bclass\s+Alpha\b/.test(content)) {
        throw new BadRequestException(`File "${fname}" bắt buộc phải định nghĩa "class Alpha"`);
      }
      for (const rule of QUICK_FORBIDDEN_PATTERNS) {
        if (rule.pattern.test(content)) {
          throw new BadRequestException(`File "${fname}" bị chặn bởi kiểm tra bảo mật (${rule.label})`);
        }
      }
      uploadedNames.add(fname);
      sourceFiles.push({
        filename: fname,
        content,
        sha256: createHash('sha256').update(content).digest('hex'),
      });
    }

    // Kiểm tra mọi component trong config đều khớp file .py đã upload
    for (const comp of rawConfig.components) {
      if (!comp.id || !comp.file) {
        throw new BadRequestException('Mỗi component trong config JSON phải có "id" và "file"');
      }
      if (!uploadedNames.has(comp.file)) {
        throw new BadRequestException(`Component "${comp.id}" tham chiếu tới file "${comp.file}" chưa được upload`);
      }
    }

    const normalizedConfig: BotAgentConfigJson = {
      code,
      name,
      description: rawConfig.description || undefined,
      visibility,
      mode,
      universe,
      interval,
      maxWeight: Number(maxWeightBN.toFixed(6)),
      barrierTimeoutSec,
      minBarsRequired,
      requiresDerivatives,
      components: rawConfig.components.map((c) => ({
        id: String(c.id),
        file: String(c.file),
        weight: c.weight !== undefined && c.weight !== null ? Number(c.weight) : null,
        params: c.params || {},
      })),
    };

    const artifactSha256 = createHash('sha256')
      .update(JSON.stringify(normalizedConfig))
      .update(JSON.stringify(sourceFiles.map((f) => [f.filename, f.sha256]).sort()))
      .digest('hex');

    const existing = await this.botAgentRepo.findOne({ where: { code } });
    if (existing && existing.creatorUserId !== userId) {
      throw new ConflictException(`Mã Bot Agent "${code}" đã được người dùng khác đăng ký`);
    }

    if (!existing) {
      const userCount = await this.botAgentRepo.count({ where: { creatorUserId: userId } });
      if (userCount >= ENV.BOT_AGENT.MAX_AGENTS_PER_USER) {
        throw new BadRequestException(
          `Mỗi tài khoản chỉ được tạo tối đa ${ENV.BOT_AGENT.MAX_AGENTS_PER_USER} Bot Agent`,
        );
      }
    }

    let saved: BotAgent;
    if (existing) {
      existing.name = name;
      existing.description = rawConfig.description ?? existing.description;
      existing.visibility = visibility;
      existing.mode = mode;
      existing.universe = universe;
      existing.candleInterval = interval;
      existing.maxWeight = maxWeightBN.toFixed(6);
      existing.barrierTimeoutSec = barrierTimeoutSec.toFixed(2);
      existing.minBarsRequired = minBarsRequired;
      existing.requiresDerivatives = requiresDerivatives;
      existing.version = existing.version + 1;
      existing.configJson = normalizedConfig;
      existing.sourceFiles = sourceFiles;
      existing.artifactSha256 = artifactSha256;
      existing.status = BotAgentStatusEnum.SIMULATING;
      existing.simulationReport = null;
      saved = await this.botAgentRepo.save(existing);
    } else {
      const created = this.botAgentRepo.create({
        code,
        name,
        description: rawConfig.description ?? null,
        creatorUserId: userId,
        status: BotAgentStatusEnum.SIMULATING,
        visibility,
        mode,
        universe,
        candleInterval: interval,
        maxWeight: maxWeightBN.toFixed(6),
        barrierTimeoutSec: barrierTimeoutSec.toFixed(2),
        minBarsRequired,
        requiresDerivatives,
        version: 1,
        configJson: normalizedConfig,
        sourceFiles,
        artifactSha256,
        modelNav: '100.00000000',
        modelPositions: { cashUsdt: '100.00000000', holdings: {} },
        liveRoiPct: '0.000000',
        liveMaxDrawdownPct: '0.000000',
        livePeakNav: '100.00000000',
        activeCopiersCount: 0,
      });
      saved = await this.botAgentRepo.save(created);
    }

    await this.enqueueSimulationJob(saved);
    return this.toPublicAgentSummary(saved);
  }

  async resimulateBotAgent(userId: number, agentId: number): Promise<Partial<BotAgent>> {
    const agent = await this.botAgentRepo.findOne({ where: { id: agentId } });
    if (!agent) {
      throw new NotFoundException('Không tìm thấy Bot Agent');
    }
    if (agent.creatorUserId !== userId) {
      throw new ForbiddenException('Chỉ chủ sở hữu Bot Agent mới được chạy lại Simulation Gate');
    }

    agent.status = BotAgentStatusEnum.SIMULATING;
    agent.version += 1;
    const saved = await this.botAgentRepo.save(agent);
    await this.enqueueSimulationJob(saved);
    return this.toPublicAgentSummary(saved);
  }

  private async enqueueSimulationJob(agent: BotAgent): Promise<void> {
    const published = await this.rabbitmqService.publishSimulationJob({
      botAgentId: agent.id,
      code: agent.code,
      version: agent.version,
      mode: agent.mode,
      universe: agent.universe,
      interval: agent.candleInterval,
      maxWeight: Number(agent.maxWeight),
      minBarsRequired: agent.minBarsRequired,
      requiresDerivatives: agent.requiresDerivatives,
      components: agent.configJson.components,
      sourceFiles: agent.sourceFiles,
      thresholds: {
        minSharpe: ENV.BOT_AGENT.SIM_GATE_MIN_SHARPE,
        maxDrawdownPct: ENV.BOT_AGENT.SIM_GATE_MAX_DRAWDOWN_PCT,
        minActiveRatio: ENV.BOT_AGENT.SIM_GATE_MIN_ACTIVE_RATIO,
        minReturnPct: ENV.BOT_AGENT.SIM_GATE_MIN_RETURN_PCT,
        maxMsPerBar: ENV.BOT_AGENT.SIM_GATE_MAX_MS_PER_BAR,
      },
    });

    if (!published) {
      this.logger.warn(
        `RabbitMQ unavailable when enqueuing simulation for BotAgent #${agent.id} (${agent.code}); status stays SIMULATING until resimulated.`,
      );
    }
  }

  /**
   * Consumer nhận kết quả Simulation Gate từ queue `bot.simulation.result`.
   */
  async handleSimulationResult(rawPayload: unknown): Promise<'ACK' | 'NACK'> {
    if (!rawPayload || typeof rawPayload !== 'object') {
      return 'NACK';
    }
    const p = rawPayload as {
      botAgentId?: number;
      version?: number;
      report?: BotAgentSimulationReport;
    };
    if (!p.botAgentId || !p.report) {
      return 'NACK';
    }

    const agent = await this.botAgentRepo.findOne({ where: { id: p.botAgentId } });
    if (!agent) {
      return 'ACK';
    }
    if (p.version !== undefined && p.version !== agent.version) {
      this.logger.warn(
        `Ignoring stale simulation result for BotAgent #${agent.id} (got v${p.version}, current v${agent.version})`,
      );
      return 'ACK';
    }

    const passed = Boolean(p.report.passed);
    const nextStatus = passed ? BotAgentStatusEnum.ACTIVE : BotAgentStatusEnum.REJECTED;

    agent.status = nextStatus;
    agent.simulationReport = p.report;
    agent.simulatedAt = new Date();
    const saved = await this.botAgentRepo.save(agent);

    if (passed) {
      await this.modelPortfolioService.captureModelSnapshot(saved, 'ACTIVATE');
      await this.portfolioRebalancer?.syncDemandKlineSubscriptions();
    }

    this.logger.log(
      `[SimGateResult] BotAgent #${saved.id} (${saved.code} v${saved.version}) -> ${nextStatus} (sharpe=${p.report.sharpe}, ret=${p.report.totalReturnPct}%, dd=${p.report.maxDrawdownPct}%)`,
    );

    if (this.rabbitmqService?.publishEvent) {
      void this.rabbitmqService.publishEvent({
        event: 'bot.agent.updated',
        botAgentId: saved.id,
        userId: saved.creatorUserId,
        code: saved.code,
        name: saved.name,
        status: nextStatus,
        version: saved.version,
        passed,
        summary: passed
          ? `Bot "${saved.name}" PASSED Simulation Gate (Sharpe ${p.report.sharpe}, Return ${p.report.totalReturnPct}%) and is now ACTIVE!`
          : `Bot "${saved.name}" REJECTED by Simulation Gate: ${p.report.error || 'Did not meet thresholds'}`,
        timestamp: Date.now(),
      });
    }

    return 'ACK';
  }

  /**
   * Chợ Bot (/bots Marketplace): hiển thị tất cả Bot PUBLIC & ACTIVE + toàn bộ Bot do chính user tạo.
   */
  async listMarketplaceAgents(userId: number, query: ListBotAgentsQueryDto) {
    const qb = this.botAgentRepo
      .createQueryBuilder('a')
      .leftJoin('a.creator', 'creator')
      .addSelect(['creator.id', 'creator.username', 'creator.fullName']);

    if (query.mine === 'true') {
      qb.where('a.creator_user_id = :userId', { userId });
    } else {
      qb.where('(a.status = :activeStatus AND a.visibility = :publicVis) OR a.creator_user_id = :userId', {
        activeStatus: BotAgentStatusEnum.ACTIVE,
        publicVis: BotAgentVisibilityEnum.PUBLIC,
        userId,
      });
    }

    if (query.interval) {
      qb.andWhere('a.candle_interval = :interval', { interval: query.interval });
    }
    if (query.universe) {
      qb.andWhere('a.universe = :universe', { universe: query.universe.toUpperCase() });
    }

    if (query.sortBy === 'activeCopiersCount') {
      qb.orderBy('a.active_copiers_count', 'DESC').addOrderBy('a.live_roi_pct', 'DESC');
    } else if (query.sortBy === 'createdAt') {
      qb.orderBy('a.created_at', 'DESC');
    } else {
      qb.orderBy('a.live_roi_pct', 'DESC').addOrderBy('a.active_copiers_count', 'DESC');
    }

    const agents = await qb.getMany();
    return agents.map((a) => this.toPublicAgentSummary(a));
  }

  async getAgentDetail(userId: number, agentId: number) {
    const agent = await this.botAgentRepo.findOne({
      where: { id: agentId },
      relations: ['creator'],
    });
    if (!agent) {
      throw new NotFoundException('Không tìm thấy Bot Agent');
    }
    const isOwner = agent.creatorUserId === userId;
    if (
      !isOwner &&
      (agent.visibility !== BotAgentVisibilityEnum.PUBLIC || agent.status !== BotAgentStatusEnum.ACTIVE)
    ) {
      throw new ForbiddenException('Bot Agent này đang ở chế độ riêng tư hoặc chưa được kích hoạt');
    }

    return {
      ...this.toPublicAgentSummary(agent),
      configJson: agent.configJson,
      simulationReport: agent.simulationReport,
      modelPositions: agent.modelPositions,
      // Chỉ trả mã nguồn .py cho chính người tạo Bot
      ...(isOwner ? { sourceFiles: agent.sourceFiles } : {}),
    };
  }

  async getAgentEquityHistory(userId: number, agentId: number, range: EquityRange) {
    const agent = await this.botAgentRepo.findOne({ where: { id: agentId } });
    if (!agent) {
      throw new NotFoundException('Không tìm thấy Bot Agent');
    }
    if (
      agent.creatorUserId !== userId &&
      (agent.visibility !== BotAgentVisibilityEnum.PUBLIC || agent.status !== BotAgentStatusEnum.ACTIVE)
    ) {
      throw new ForbiddenException('Không có quyền xem lịch sử equity của Bot Agent này');
    }
    return this.modelPortfolioService.getAgentEquityHistory(agent, range);
  }

  async updateAgentSettings(userId: number, agentId: number, dto: UpdateBotAgentSettingsDto) {
    const agent = await this.botAgentRepo.findOne({ where: { id: agentId } });
    if (!agent) {
      throw new NotFoundException('Không tìm thấy Bot Agent');
    }
    if (agent.creatorUserId !== userId) {
      throw new ForbiddenException('Chỉ chủ sở hữu mới được chỉnh cài đặt Bot Agent');
    }

    if (dto.visibility) {
      agent.visibility = dto.visibility;
    }
    if (dto.status) {
      if (dto.status === BotAgentStatusEnum.ACTIVE && !agent.simulationReport?.passed) {
        throw new BadRequestException('Bot Agent chưa pass Simulation Gate, không thể chuyển sang ACTIVE');
      }
      agent.status = dto.status;
    }

    const saved = await this.botAgentRepo.save(agent);
    await this.portfolioRebalancer?.syncDemandKlineSubscriptions();
    return this.toPublicAgentSummary(saved);
  }

  /**
   * Copy Trade 1 click: bất kỳ User nào copy theo Bot Agent đã ACTIVE (của mình hoặc PUBLIC của người khác).
   */
  async copyBotAgent(userId: number, agentId: number, dto: CopyBotAgentDto): Promise<BotConfig> {
    const agent = await this.botAgentRepo.findOne({ where: { id: agentId } });
    if (!agent) {
      throw new NotFoundException('Không tìm thấy Bot Agent');
    }
    if (agent.status !== BotAgentStatusEnum.ACTIVE) {
      throw new BadRequestException(`Bot Agent "${agent.name}" hiện không ở trạng thái ACTIVE (${agent.status})`);
    }
    if (agent.visibility !== BotAgentVisibilityEnum.PUBLIC && agent.creatorUserId !== userId) {
      throw new ForbiddenException('Bot Agent này là riêng tư, không thể Copy Trade');
    }

    const budgetBN = new BigNumber(dto.budgetUsdt || '0');
    if (!budgetBN.isFinite() || !budgetBN.isGreaterThan(0)) {
      throw new BadRequestException('budgetUsdt phải là số dương hợp lệ');
    }

    const createdSub = await this.botService.createBot(userId, {
      name: dto.name?.trim() || `Copy: ${agent.name}`,
      botType: BotTypeEnum.PORTFOLIO_REBALANCE,
      botAgentId: agent.id,
      symbol: agent.universe,
      marketMode: agent.mode === 'FUTURES_LONG_SHORT' ? MarketModeEnum.FUTURES : MarketModeEnum.SPOT,
      executionMode: dto.executionMode || ExecutionModeEnum.PAPER,
      credentialId: dto.credentialId,
      autoStart: dto.autoStart ?? true,
      parameters: {
        strategyCode: agent.code,
        universe: agent.universe,
        candleInterval: agent.candleInterval as KlineInterval,
        budgetUsdt: budgetBN.toFixed(8),
        minNotionalUsdt: dto.minNotionalUsdt || '10.00000000',
        turnoverDeadbandPct: dto.turnoverDeadbandPct || '0.02',
      },
    });

    await this.refreshActiveCopiersCount(agent.id);
    return createdSub;
  }

  async refreshActiveCopiersCount(agentId: number): Promise<number> {
    const count = await this.botConfigRepo.count({
      where: { botAgentId: agentId, isActive: true },
    });
    await this.botAgentRepo.update({ id: agentId }, { activeCopiersCount: count });
    return count;
  }

  /**
   * Internal endpoint cho Python `quant-worker` tải toàn bộ BotAgent đang ACTIVE + artifact mã nguồn (zero BQSim dependency).
   */
  async getActiveAgentsForWorker() {
    const agents = await this.botAgentRepo.find({
      where: { status: BotAgentStatusEnum.ACTIVE },
      order: { id: 'ASC' },
    });

    return agents.map((a) => ({
      id: a.id,
      code: a.code,
      version: a.version,
      artifactSha256: a.artifactSha256,
      mode: a.mode,
      universe: a.universe,
      candleInterval: a.candleInterval,
      maxWeight: a.maxWeight,
      barrierTimeoutSec: a.barrierTimeoutSec,
      minBarsRequired: a.minBarsRequired,
      requiresDerivatives: a.requiresDerivatives,
      configJson: a.configJson,
      sourceFiles: a.sourceFiles,
    }));
  }

  private toPublicAgentSummary(agent: BotAgent) {
    return {
      id: agent.id,
      code: agent.code,
      name: agent.name,
      description: agent.description,
      creatorUserId: agent.creatorUserId,
      creatorUsername: agent.creator?.username ?? null,
      creatorName: agent.creator?.fullName ?? null,
      status: agent.status,
      visibility: agent.visibility,
      mode: agent.mode,
      universe: agent.universe,
      candleInterval: agent.candleInterval,
      maxWeight: agent.maxWeight,
      minBarsRequired: agent.minBarsRequired,
      requiresDerivatives: agent.requiresDerivatives,
      version: agent.version,
      artifactSha256: agent.artifactSha256,
      modelNav: agent.modelNav,
      liveRoiPct: agent.liveRoiPct,
      liveMaxDrawdownPct: agent.liveMaxDrawdownPct,
      livePeakNav: agent.livePeakNav,
      activeCopiersCount: agent.activeCopiersCount,
      simulatedAt: agent.simulatedAt,
      simulationSummary: agent.simulationReport
        ? {
            passed: agent.simulationReport.passed,
            sharpe: agent.simulationReport.sharpe,
            totalReturnPct: agent.simulationReport.totalReturnPct,
            maxDrawdownPct: agent.simulationReport.maxDrawdownPct,
            activeRatio: agent.simulationReport.activeRatio,
            lookaheadPassed: agent.simulationReport.lookaheadPassed,
            barsEvaluated: agent.simulationReport.barsEvaluated,
            error: agent.simulationReport.error ?? null,
          }
        : null,
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
    };
  }
}
