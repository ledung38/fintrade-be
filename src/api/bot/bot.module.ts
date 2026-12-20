import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ExecutionModule } from 'src/api/execution/execution.module';
import { MarketModule } from 'src/api/market/market.module';
import { OrderModule } from 'src/api/order/order.module';
import { Account } from 'src/entities/account.entity';
import { BotConfig } from 'src/entities/bot-config.entity';
import { BotEquitySnapshot } from 'src/entities/bot-equity-snapshot.entity';
import { BotPosition } from 'src/entities/bot-position.entity';
import { LedgerEntry } from 'src/entities/ledger-entry.entity';
import { PortfolioEquitySnapshot } from 'src/entities/portfolio-equity-snapshot.entity';
import { Trade } from 'src/entities/trade.entity';
import { BotAnalyticsService } from './bot-analytics.service';
import { BotController } from './bot.controller';
import { BotService } from './bot.service';
import { PortfolioRebalancerService } from './portfolio-rebalancer.service';
import { SignalConsumerService } from './signal-consumer.service';
import { GridTradingWorker } from './workers/grid-trading.worker';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      BotConfig,
      BotPosition,
      BotEquitySnapshot,
      PortfolioEquitySnapshot,
      Trade,
      Account,
      LedgerEntry,
    ]),
    OrderModule,
    MarketModule,
    ExecutionModule,
  ],
  controllers: [BotController],
  providers: [BotService, BotAnalyticsService, GridTradingWorker, SignalConsumerService, PortfolioRebalancerService],
  exports: [BotService, BotAnalyticsService, GridTradingWorker, SignalConsumerService, PortfolioRebalancerService],
})
export class BotModule {}
