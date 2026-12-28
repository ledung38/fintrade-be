import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AccountModule } from 'src/api/account/account.module';
import { ExecutionModule } from 'src/api/execution/execution.module';
import { MarketModule } from 'src/api/market/market.module';
import { OrderModule } from 'src/api/order/order.module';
import { Account } from 'src/entities/account.entity';
import { BotAgentEquitySnapshot } from 'src/entities/bot-agent-equity-snapshot.entity';
import { BotAgent } from 'src/entities/bot-agent.entity';
import { BotConfig } from 'src/entities/bot-config.entity';
import { BotEquitySnapshot } from 'src/entities/bot-equity-snapshot.entity';
import { BotPosition } from 'src/entities/bot-position.entity';
import { LedgerEntry } from 'src/entities/ledger-entry.entity';
import { PortfolioEquitySnapshot } from 'src/entities/portfolio-equity-snapshot.entity';
import { Trade } from 'src/entities/trade.entity';
import { BotAgentController, BotAgentInternalController } from './bot-agent.controller';
import { BotAgentService } from './bot-agent.service';
import { BotAnalyticsService } from './bot-analytics.service';
import { BotModelPortfolioService } from './bot-model-portfolio.service';
import { BotController } from './bot.controller';
import { BotService } from './bot.service';
import { FuturesPaperEngine } from './futures-paper.engine';
import { PortfolioRebalancerService } from './portfolio-rebalancer.service';
import { GridTradingWorker } from './workers/grid-trading.worker';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      BotConfig,
      BotAgent,
      BotAgentEquitySnapshot,
      BotPosition,
      BotEquitySnapshot,
      PortfolioEquitySnapshot,
      Trade,
      Account,
      LedgerEntry,
    ]),
    AccountModule,
    OrderModule,
    MarketModule,
    ExecutionModule,
  ],
  controllers: [BotController, BotAgentInternalController, BotAgentController],
  providers: [
    BotService,
    BotAgentService,
    BotModelPortfolioService,
    BotAnalyticsService,
    FuturesPaperEngine,
    GridTradingWorker,
    PortfolioRebalancerService,
  ],
  exports: [
    BotService,
    BotAgentService,
    BotModelPortfolioService,
    BotAnalyticsService,
    FuturesPaperEngine,
    GridTradingWorker,
    PortfolioRebalancerService,
  ],
})
export class BotModule {}
