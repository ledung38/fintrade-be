import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ExchangeCredentialService } from 'src/api/execution/exchange-credential.service';
import { OrderRabbitmqService } from 'src/api/order/order-rabbitmq.service';
import { TradeDomainEvent } from 'src/api/order/order.interface';
import { BotTypeEnum, ExecutionModeEnum, MarketModeEnum } from 'src/constant/trading.enum';
import { CreateBotDto } from 'src/dto/bot-dto/create-bot.dto';
import { BotAgent } from 'src/entities/bot-agent.entity';
import { BotConfig } from 'src/entities/bot-config.entity';
import { Repository } from 'typeorm';
import { SignalPipelineStatus } from './bot.interface';
import { BotAnalyticsService } from './bot-analytics.service';
import { EnrichedBotPosition, PortfolioRebalancerService } from './portfolio-rebalancer.service';
import { GridTradingWorker } from './workers/grid-trading.worker';

@Injectable()
export class BotService implements OnModuleInit {
  private readonly logger = new Logger(BotService.name);
  private readonly BOT_EVENT_QUEUE = 'bots.events.queue';

  constructor(
    @InjectRepository(BotConfig)
    private readonly botConfigRepo: Repository<BotConfig>,
    private readonly gridWorker: GridTradingWorker,
    private readonly rabbitmqService: OrderRabbitmqService,
    @Optional() private readonly portfolioRebalancer?: PortfolioRebalancerService,
    @Optional() private readonly credentialService?: ExchangeCredentialService,
    @Optional() private readonly botAnalytics?: BotAnalyticsService,
    @Optional()
    @InjectRepository(BotAgent)
    private readonly botAgentRepo?: Repository<BotAgent>,
  ) {}

  async onModuleInit() {
    // 1. Phục hồi các bot đang chạy khi khởi động server
    await this.restoreActiveBots();

    // 2. Đăng ký consumer lắng nghe sự kiện khớp lệnh (trade.executed) cho Grid Bot
    await this.rabbitmqService.registerEventConsumer(this.BOT_EVENT_QUEUE, 'trade.*', async (routingKey, payload) => {
      if (routingKey === 'trade.executed') {
        await this.gridWorker.handleTradeExecuted(payload as TradeDomainEvent);
      }
    });

    // 3. Đăng ký consumer lắng nghe Target Portfolio Rebalance trên queue trading.rebalance
    if (this.portfolioRebalancer && this.rabbitmqService.registerRebalanceConsumer) {
      await this.rabbitmqService.registerRebalanceConsumer((payload) =>
        this.portfolioRebalancer!.handleRebalance(payload),
      );
    }
  }

  /**
   * Khôi phục các bot đang ở trạng thái isActive = true
   */
  async restoreActiveBots(): Promise<void> {
    try {
      const activeBots = await this.botConfigRepo.find({
        where: { isActive: true },
      });

      for (const bot of activeBots) {
        if (bot.botType === BotTypeEnum.GRID_TRADING) {
          await this.gridWorker.startBot(bot);
        } else if (bot.botType === BotTypeEnum.PORTFOLIO_REBALANCE) {
          await this.portfolioRebalancer?.startBot(bot);
        } else {
          this.logger.warn(`Skipping unsupported botType [${String(bot.botType)}] for bot #${bot.id}`);
        }
      }

      this.logger.log(`Restored and activated ${activeBots.length} bots from database.`);
    } catch (err) {
      this.logger.error('Failed to restore active bots on startup:', err);
    }
  }

  /**
   * Tạo cấu hình Bot mới
   */
  async createBot(userId: number, dto: CreateBotDto): Promise<BotConfig> {
    const resolvedSymbol =
      dto.symbol?.trim().toUpperCase() ||
      (dto.botType === BotTypeEnum.PORTFOLIO_REBALANCE
        ? String(dto.parameters?.universe || 'PORTFOLIO').toUpperCase()
        : '');

    if (!resolvedSymbol) {
      throw new BadRequestException('Cặp giao dịch (symbol) là bắt buộc');
    }

    const executionMode = dto.executionMode || ExecutionModeEnum.PAPER;
    let credentialId: number | null = null;
    if (executionMode !== ExecutionModeEnum.PAPER) {
      if (!dto.credentialId) {
        throw new BadRequestException(`Bot chế độ ${executionMode} bắt buộc phải chọn Exchange API Key (credentialId)`);
      }
      if (this.credentialService) {
        const verified = await this.credentialService.getDecryptedCredential(userId, dto.credentialId, executionMode);
        credentialId = verified.id;
      } else {
        credentialId = dto.credentialId;
      }
    }

    const bot = this.botConfigRepo.create({
      userId,
      botAgentId: dto.botAgentId ?? null,
      name: dto.name,
      botType: dto.botType,
      symbol: resolvedSymbol,
      marketMode: dto.marketMode || MarketModeEnum.SPOT,
      leverage: dto.leverage || 1,
      executionMode,
      credentialId,
      netCapitalUsdt: dto.parameters?.budgetUsdt ? String(dto.parameters.budgetUsdt) : null,
      parameters: dto.parameters,
      isActive: false,
      realizedPnl: '0.00000000',
      totalTradesCount: 0,
      lastSignal: null,
      lastRunAt: null,
    });

    const savedBot = await this.botConfigRepo.save(bot);

    if (dto.autoStart) {
      return await this.startBot(userId, savedBot.id);
    }

    return savedBot;
  }

  /**
   * Lấy danh sách Bot của người dùng
   */
  async getUserBots(userId: number): Promise<BotConfig[]> {
    return this.botConfigRepo.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Lấy chi tiết 1 bot
   */
  async getBotById(userId: number, botId: number): Promise<BotConfig> {
    const bot = await this.botConfigRepo.findOne({
      where: { id: botId, userId },
    });

    if (!bot) {
      throw new NotFoundException('Không tìm thấy bot giao dịch');
    }

    return bot;
  }

  /**
   * Kích hoạt chạy bot (Start)
   */
  async startBot(userId: number, botId: number): Promise<BotConfig> {
    const bot = await this.getBotById(userId, botId);

    if (bot.isActive) {
      throw new BadRequestException('Bot đã và đang hoạt động');
    }

    if (bot.botType === BotTypeEnum.GRID_TRADING) {
      await this.gridWorker.startBot(bot);
    } else if (bot.botType === BotTypeEnum.PORTFOLIO_REBALANCE) {
      await this.portfolioRebalancer?.startBot(bot);
    } else {
      throw new BadRequestException(`Loại bot không được hỗ trợ: ${String(bot.botType)}`);
    }

    bot.isActive = true;
    bot.lastRunAt = new Date();
    const saved = await this.botConfigRepo.save(bot);
    await this.syncAgentCopiersCount(saved.botAgentId);
    if (this.botAnalytics) {
      void this.botAnalytics.captureBotSnapshot(saved, 'START').catch((err) => {
        this.logger.warn(`Failed to capture START snapshot for bot #${saved.id}: ${(err as Error).message}`);
      });
    }
    this.emitBotLifecycleEvents(saved, 'START');
    return saved;
  }

  /**
   * Tạm dừng bot (Stop)
   */
  async stopBot(userId: number, botId: number): Promise<BotConfig> {
    const bot = await this.getBotById(userId, botId);

    if (!bot.isActive) {
      return bot;
    }

    if (bot.botType === BotTypeEnum.GRID_TRADING) {
      await this.gridWorker.stopBot(bot.id);
    } else if (bot.botType === BotTypeEnum.PORTFOLIO_REBALANCE) {
      await this.portfolioRebalancer?.stopBot(bot.id);
    }

    bot.isActive = false;
    const saved = await this.botConfigRepo.save(bot);
    await this.syncAgentCopiersCount(saved.botAgentId);
    if (this.botAnalytics) {
      void this.botAnalytics.captureBotSnapshot(saved, 'STOP').catch((err) => {
        this.logger.warn(`Failed to capture STOP snapshot for bot #${saved.id}: ${(err as Error).message}`);
      });
    }
    this.emitBotLifecycleEvents(saved, 'STOP');
    return saved;
  }

  private emitBotLifecycleEvents(bot: BotConfig, action: 'START' | 'STOP'): void {
    if (!this.rabbitmqService?.publishEvent) return;
    const now = Date.now();
    void this.rabbitmqService.publishEvent({
      event: 'bot.status',
      botId: bot.id,
      userId: bot.userId,
      name: bot.name,
      botType: bot.botType,
      executionMode: bot.executionMode || ExecutionModeEnum.PAPER,
      isActive: bot.isActive,
      lastSignal: bot.lastSignal,
      lastRunAt: bot.lastRunAt ? bot.lastRunAt.toISOString() : null,
      totalTradesCount: bot.totalTradesCount,
      realizedPnl: bot.realizedPnl,
      timestamp: now,
    });
    void this.rabbitmqService.publishEvent({
      event: 'bot.execution',
      botId: bot.id,
      userId: bot.userId,
      botName: bot.name,
      action,
      symbol: bot.symbol,
      executionMode: bot.executionMode || ExecutionModeEnum.PAPER,
      summary:
        action === 'START' ? `Bot "${bot.name}" started (${bot.botType} • ${bot.symbol})` : `Bot "${bot.name}" stopped`,
      timestamp: now,
    });
  }

  /**
   * Xóa cấu hình bot
   */
  async deleteBot(userId: number, botId: number): Promise<void> {
    const bot = await this.getBotById(userId, botId);
    if (bot.isActive) {
      await this.stopBot(userId, botId);
    }
    await this.botConfigRepo.delete({ id: botId });
    await this.syncAgentCopiersCount(bot.botAgentId);
  }

  private async syncAgentCopiersCount(botAgentId: number | null | undefined): Promise<void> {
    if (!botAgentId || !this.botAgentRepo) return;
    try {
      const count = await this.botConfigRepo.count({ where: { botAgentId, isActive: true } });
      await this.botAgentRepo.update({ id: botAgentId }, { activeCopiersCount: count });
    } catch (err) {
      this.logger.warn(`Failed to sync activeCopiersCount for BotAgent #${botAgentId}: ${(err as Error).message}`);
    }
  }

  /**
   * Lấy danh sách vị thế tách biệt (`bot_position`) kèm giá mark & Unrealized PnL của 1 bot
   */
  async getBotPositions(userId: number, botId: number): Promise<EnrichedBotPosition[]> {
    await this.getBotById(userId, botId);
    if (!this.portfolioRebalancer) {
      return [];
    }
    return await this.portfolioRebalancer.getBotPositions(botId);
  }

  /**
   * Thống kê pipeline nhận portfolio rebalance từ Python quant-worker
   */
  getSignalPipelineStatus(): SignalPipelineStatus {
    return {
      rebalance: this.portfolioRebalancer?.getStatus(),
    };
  }
}
