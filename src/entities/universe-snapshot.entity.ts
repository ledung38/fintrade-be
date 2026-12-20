import { EntityNameConst } from 'src/constant/entity-name';
import { MarketModeEnum } from 'src/constant/trading.enum';
import { BaseEntity, Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

@Entity(EntityNameConst.UNIVERSE_SNAPSHOT)
export class UniverseSnapshot extends BaseEntity {
  @PrimaryColumn({ name: 'universe_name', type: 'varchar', length: 32 })
  universeName: string;

  @PrimaryColumn({ name: 'snapshot_date', type: 'date' })
  snapshotDate: string;

  @PrimaryColumn({
    name: 'market_mode',
    type: 'varchar',
    length: 16,
    default: MarketModeEnum.SPOT,
  })
  marketMode: MarketModeEnum;

  @Column({ name: 'symbols', type: 'jsonb' })
  symbols: string[];

  @Column({
    name: 'min_adv',
    type: 'numeric',
    precision: 28,
    scale: 8,
    default: '1000000.00000000',
  })
  minAdv: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
