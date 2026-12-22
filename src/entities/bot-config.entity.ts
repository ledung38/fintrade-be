import { EntityNameConst } from 'src/constant/entity-name';
import { BotTypeEnum, ExecutionModeEnum, MarketModeEnum } from 'src/constant/trading.enum';
import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { Admin } from './admin.entity';
import { BotAgent } from './bot-agent.entity';
import { AbstractTimeEntity } from './entity.interface';

@Entity(EntityNameConst.BOT_CONFIG)
@Index(['userId', 'symbol', 'botType'])
@Index(['botAgentId', 'isActive'])
export class BotConfig extends AbstractTimeEntity {
  @Column({ name: 'user_id', type: 'int' })
  userId: number;

  @Column({ name: 'bot_agent_id', type: 'int', nullable: true })
  botAgentId: number | null;

  @Column({
    name: 'bot_type',
    type: 'enum',
    enum: BotTypeEnum,
  })
  botType: BotTypeEnum;

  @Column({ name: 'symbol', type: 'varchar', length: 20 })
  symbol: string;

  @Column({ name: 'name', type: 'varchar', length: 100 })
  name: string;

  @Column({ name: 'parameters', type: 'jsonb' })
  parameters: Record<string, any>;

  @Column({ name: 'is_active', type: 'boolean', default: false })
  isActive: boolean;

  @Column({
    name: 'market_mode',
    type: 'varchar',
    length: 16,
    default: MarketModeEnum.SPOT,
  })
  marketMode: MarketModeEnum;

  @Column({
    name: 'leverage',
    type: 'smallint',
    default: 1,
  })
  leverage: number;

  @Column({
    name: 'execution_mode',
    type: 'varchar',
    length: 24,
    default: ExecutionModeEnum.PAPER,
  })
  executionMode: ExecutionModeEnum;

  @Column({ name: 'credential_id', type: 'int', nullable: true })
  credentialId: number | null;

  @Column({
    name: 'net_capital_usdt',
    type: 'numeric',
    precision: 28,
    scale: 8,
    nullable: true,
  })
  netCapitalUsdt: string | null;

  @Column({
    name: 'realized_pnl',
    type: 'numeric',
    precision: 28,
    scale: 8,
    default: '0.00000000',
  })
  realizedPnl: string;

  @Column({ name: 'total_trades_count', type: 'int', default: 0 })
  totalTradesCount: number;

  @Column({ name: 'last_signal', type: 'varchar', length: 20, nullable: true })
  lastSignal: string | null;

  @Column({ name: 'last_run_at', type: 'timestamptz', nullable: true })
  lastRunAt: Date | null;

  @ManyToOne(() => Admin, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user: Admin;

  @ManyToOne(() => BotAgent, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'bot_agent_id' })
  botAgent?: BotAgent | null;
}
