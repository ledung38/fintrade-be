import {
  BotTypeEnum,
  ExecutionModeEnum,
  MarketModeEnum,
  OrderSideEnum,
  OrderStatusEnum,
  OrderTypeEnum,
  PositionSideEnum,
} from 'src/constant/trading.enum';
import { Order } from 'src/entities/order.entity';

export interface OrderQueueMessage {
  orderId: number;
  userId: number;
  idempotencyKey: string;
  symbol: string;
  side: OrderSideEnum;
  type: OrderTypeEnum;
  price: string;
  quantity: string;
  lockedCurrency: string;
  requiredLockAmount: string;
  executionMode?: ExecutionModeEnum;
  credentialId?: number | null;
  enqueuedAt: number;
}

export type OrderEventRoutingKey =
  | 'order.queued'
  | 'order.pending'
  | 'order.rejected'
  | 'order.cancelled'
  | 'order.live_updated'
  | 'trade.executed';

export type BotEventRoutingKey =
  | 'bot.status'
  | 'bot.position.updated'
  | 'bot.equity.snapshot'
  | 'bot.execution'
  | 'bot.agent.updated';

export interface OrderDomainEvent {
  event: OrderEventRoutingKey;
  orderId: number;
  userId: number;
  symbol: string;
  side: OrderSideEnum;
  type: OrderTypeEnum;
  price: string;
  quantity: string;
  lockedCurrency: string;
  lockedAmount: string;
  executionMode?: ExecutionModeEnum;
  exchangeOrderId?: string | null;
  status: OrderStatusEnum;
  rejectReason?: string | null;
  timestamp: number;
}

export interface TradeDomainEvent {
  event: 'trade.executed';
  tradeId: number;
  symbol: string;
  buyOrderId: number | null;
  sellOrderId: number | null;
  buyerId: number | null;
  sellerId: number | null;
  price: string;
  quantity: string;
  quoteAmount: string;
  takerSide: OrderSideEnum;
  isSimulatedLiquidity: boolean;
  timestamp: number;
}

export interface BotStatusDomainEvent {
  event: 'bot.status';
  botId: number;
  userId: number;
  name?: string;
  botType?: BotTypeEnum;
  executionMode?: ExecutionModeEnum;
  isActive: boolean;
  lastSignal?: string | null;
  lastRunAt?: string | null;
  totalTradesCount?: number;
  realizedPnl?: string;
  timestamp: number;
}

export interface BotPositionUpdatedDomainEvent {
  event: 'bot.position.updated';
  botId: number;
  userId: number;
  symbol: string;
  marketMode: MarketModeEnum;
  positionSide: PositionSideEnum;
  quantity: string;
  avgEntryPrice: string;
  executionMode: ExecutionModeEnum;
  timestamp: number;
}

export interface BotEquitySnapshotDomainEvent {
  event: 'bot.equity.snapshot';
  botId: number;
  userId: number;
  executionMode: ExecutionModeEnum;
  initialCapitalUsdt: string;
  equityUsdt: string;
  realizedPnl: string;
  unrealizedPnl: string;
  totalPnl: string;
  roiPct: string;
  triggerSource: 'START' | 'TRADE' | 'REBALANCE' | 'CRON' | 'STOP';
  timestamp: number;
}

export interface BotExecutionDomainEvent {
  event: 'bot.execution';
  botId: number;
  userId: number;
  botName?: string;
  action: 'START' | 'STOP' | 'REBALANCE' | 'SIGNAL' | 'ORDER' | 'ERROR';
  symbol?: string;
  side?: OrderSideEnum;
  quantity?: string;
  price?: string;
  executionMode?: ExecutionModeEnum;
  summary: string;
  timestamp: number;
}

export interface BotAgentUpdatedDomainEvent {
  event: 'bot.agent.updated';
  botAgentId: number;
  userId: number;
  code: string;
  name: string;
  status: string;
  version: number;
  passed?: boolean;
  summary: string;
  timestamp: number;
}

export type AnyDomainEvent =
  | OrderDomainEvent
  | TradeDomainEvent
  | BotStatusDomainEvent
  | BotPositionUpdatedDomainEvent
  | BotEquitySnapshotDomainEvent
  | BotExecutionDomainEvent
  | BotAgentUpdatedDomainEvent;

export interface IdempotencyCacheRecord {
  status: 'PROCESSING' | 'COMPLETED';
  orderId?: number;
  order?: Order;
  updatedAt: number;
}

export type OrderQueueHandler = (message: OrderQueueMessage) => Promise<'ACK' | 'DEAD_LETTER'>;
