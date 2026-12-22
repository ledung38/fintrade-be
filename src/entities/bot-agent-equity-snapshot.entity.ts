import { EntityNameConst } from 'src/constant/entity-name';
import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BotAgent } from './bot-agent.entity';
import { AbstractTimeEntity } from './entity.interface';

@Entity(EntityNameConst.BOT_AGENT_EQUITY_SNAPSHOT)
@Index(['botAgentId', 'snapshotTime'])
export class BotAgentEquitySnapshot extends AbstractTimeEntity {
  @Column({ name: 'bot_agent_id', type: 'int' })
  botAgentId: number;

  @Column({ name: 'snapshot_time', type: 'bigint' })
  snapshotTime: string;

  @Column({ name: 'nav', type: 'numeric', precision: 28, scale: 8, default: '100.00000000' })
  nav: string;

  @Column({ name: 'roi_pct', type: 'numeric', precision: 18, scale: 6, default: '0.000000' })
  roiPct: string;

  @Column({ name: 'drawdown_pct', type: 'numeric', precision: 18, scale: 6, default: '0.000000' })
  drawdownPct: string;

  @Column({ name: 'trigger_source', type: 'varchar', length: 24, default: 'CRON' })
  triggerSource: string;

  @ManyToOne(() => BotAgent, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'bot_agent_id' })
  botAgent: BotAgent;
}
