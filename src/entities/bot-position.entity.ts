import { EntityNameConst } from 'src/constant/entity-name';
import { ExecutionModeEnum, MarginModeEnum, MarketModeEnum, PositionSideEnum } from 'src/constant/trading.enum';
import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BotConfig } from './bot-config.entity';
import { AbstractTimeEntity } from './entity.interface';

@Entity(EntityNameConst.BOT_POSITION)
@Index(['botId', 'symbol', 'marketMode', 'positionSide'], { unique: true })
@Index(['botId'])
export class BotPosition extends AbstractTimeEntity {
  @Column({ name: 'bot_id', type: 'int' })
  botId: number;

  @Column({ name: 'symbol', type: 'varchar', length: 20 })
  symbol: string;

  @Column({
    name: 'market_mode',
    type: 'varchar',
    length: 16,
    default: MarketModeEnum.SPOT,
  })
  marketMode: MarketModeEnum;

  @Column({
    name: 'execution_mode',
    type: 'varchar',
    length: 24,
    default: ExecutionModeEnum.PAPER,
  })
  executionMode: ExecutionModeEnum;

  @Column({
    name: 'position_side',
    type: 'varchar',
    length: 10,
    default: PositionSideEnum.LONG,
  })
  positionSide: PositionSideEnum;

  @Column({
    name: 'quantity',
    type: 'numeric',
    precision: 28,
    scale: 8,
    default: '0.00000000',
  })
  quantity: string;

  @Column({
    name: 'avg_entry_price',
    type: 'numeric',
    precision: 28,
    scale: 8,
    default: '0.00000000',
  })
  avgEntryPrice: string;

  @Column({
    name: 'leverage',
    type: 'smallint',
    default: 1,
  })
  leverage: number;

  @Column({
    name: 'margin_mode',
    type: 'varchar',
    length: 16,
    default: MarginModeEnum.ISOLATED,
  })
  marginMode: MarginModeEnum;

  @Column({
    name: 'isolated_margin',
    type: 'numeric',
    precision: 28,
    scale: 8,
    default: '0.00000000',
  })
  isolatedMargin: string;

  @Column({
    name: 'liquidation_price',
    type: 'numeric',
    precision: 28,
    scale: 8,
    nullable: true,
  })
  liquidationPrice: string | null;

  @Column({
    name: 'unrealized_pnl',
    type: 'numeric',
    precision: 28,
    scale: 8,
    default: '0.00000000',
  })
  unrealizedPnl: string;

  @ManyToOne(() => BotConfig, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'bot_id' })
  bot: BotConfig;
}
