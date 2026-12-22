import { EntityNameConst } from 'src/constant/entity-name';
import { BotAgentStatusEnum, BotAgentVisibilityEnum } from 'src/constant/trading.enum';
import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { Admin } from './admin.entity';
import { AbstractTimeEntity } from './entity.interface';

export interface BotAgentSourceFile {
  filename: string;
  content: string;
  sha256: string;
}

export interface BotAgentComponentConfig {
  id: string;
  file: string;
  weight?: number | null;
  params?: Record<string, any>;
}

export interface BotAgentConfigJson {
  code?: string;
  name?: string;
  description?: string;
  visibility?: BotAgentVisibilityEnum;
  mode: 'SPOT_LONG_ONLY' | 'FUTURES_LONG_SHORT';
  universe: string;
  interval: string;
  maxWeight?: number;
  barrierTimeoutSec?: number;
  minBarsRequired?: number;
  requiresDerivatives?: boolean;
  components: BotAgentComponentConfig[];
}

export interface SimulationGateCheck {
  name: string;
  passed: boolean;
  actual: string | number | boolean | null;
  threshold: string | number | boolean;
  message?: string;
}

export interface BotAgentSimulationReport {
  passed: boolean;
  barsEvaluated: number;
  sharpe: number;
  totalReturnPct: number;
  maxDrawdownPct: number;
  activeRatio: number;
  avgTurnover: number;
  evalMsPerBar: number;
  astPassed: boolean;
  lookaheadPassed: boolean;
  maxLookaheadDiff?: number;
  gateChecks: SimulationGateCheck[];
  equityCurve: Array<{ timestamp: number; nav: number; roiPct: number }>;
  error?: string | null;
  simulatedAt: string;
}

export interface BotAgentModelHolding {
  quantity: string;
  avgPrice: string;
}

export interface BotAgentModelPositions {
  cashUsdt: string;
  holdings: Record<string, BotAgentModelHolding>;
  totalFeesUsdt?: string;
  lastRebalanceId?: string | null;
  updatedAt?: string;
}

@Entity(EntityNameConst.BOT_AGENT)
@Index(['status', 'visibility'])
@Index(['creatorUserId', 'status'])
export class BotAgent extends AbstractTimeEntity {
  @Column({ name: 'code', type: 'varchar', length: 80, unique: true })
  code: string;

  @Column({ name: 'name', type: 'varchar', length: 120 })
  name: string;

  @Column({ name: 'description', type: 'text', nullable: true })
  description: string | null;

  @Column({ name: 'creator_user_id', type: 'int' })
  creatorUserId: number;

  @Column({
    name: 'status',
    type: 'varchar',
    length: 24,
    default: BotAgentStatusEnum.DRAFT,
  })
  status: BotAgentStatusEnum;

  @Column({
    name: 'visibility',
    type: 'varchar',
    length: 16,
    default: BotAgentVisibilityEnum.PUBLIC,
  })
  visibility: BotAgentVisibilityEnum;

  @Column({ name: 'mode', type: 'varchar', length: 24, default: 'SPOT_LONG_ONLY' })
  mode: 'SPOT_LONG_ONLY' | 'FUTURES_LONG_SHORT';

  @Column({ name: 'universe', type: 'varchar', length: 20, default: 'TOP30' })
  universe: string;

  @Column({ name: 'candle_interval', type: 'varchar', length: 10, default: '1h' })
  candleInterval: string;

  @Column({ name: 'max_weight', type: 'numeric', precision: 10, scale: 6, default: '0.400000' })
  maxWeight: string;

  @Column({ name: 'barrier_timeout_sec', type: 'numeric', precision: 8, scale: 2, default: '3.00' })
  barrierTimeoutSec: string;

  @Column({ name: 'min_bars_required', type: 'int', default: 200 })
  minBarsRequired: number;

  @Column({ name: 'requires_derivatives', type: 'boolean', default: false })
  requiresDerivatives: boolean;

  @Column({ name: 'version', type: 'int', default: 1 })
  version: number;

  @Column({ name: 'config_json', type: 'jsonb' })
  configJson: BotAgentConfigJson;

  @Column({ name: 'source_files', type: 'jsonb' })
  sourceFiles: BotAgentSourceFile[];

  @Column({ name: 'artifact_sha256', type: 'varchar', length: 64 })
  artifactSha256: string;

  @Column({ name: 'simulation_report', type: 'jsonb', nullable: true })
  simulationReport: BotAgentSimulationReport | null;

  @Column({ name: 'simulated_at', type: 'timestamptz', nullable: true })
  simulatedAt: Date | null;

  @Column({ name: 'model_nav', type: 'numeric', precision: 28, scale: 8, default: '100.00000000' })
  modelNav: string;

  @Column({ name: 'model_positions', type: 'jsonb', default: () => `'{"cashUsdt":"100.00000000","holdings":{}}'` })
  modelPositions: BotAgentModelPositions;

  @Column({ name: 'live_roi_pct', type: 'numeric', precision: 18, scale: 6, default: '0.000000' })
  liveRoiPct: string;

  @Column({ name: 'live_max_drawdown_pct', type: 'numeric', precision: 18, scale: 6, default: '0.000000' })
  liveMaxDrawdownPct: string;

  @Column({ name: 'live_peak_nav', type: 'numeric', precision: 28, scale: 8, default: '100.00000000' })
  livePeakNav: string;

  @Column({ name: 'active_copiers_count', type: 'int', default: 0 })
  activeCopiersCount: number;

  @ManyToOne(() => Admin, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'creator_user_id' })
  creator: Admin;
}
