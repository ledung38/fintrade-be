import { ExchangeEnvironmentEnum, ExecutionModeEnum, OrderStatusEnum } from 'src/constant/trading.enum';
import { Order } from 'src/entities/order.entity';

export interface DecryptedExchangeCredential {
  id: number;
  userId: number;
  label: string;
  exchange: string;
  environment: ExchangeEnvironmentEnum;
  apiKey: string;
  apiSecret: string;
  isActive: boolean;
  maxOrderNotionalUsdt: string;
  killSwitchEnabled: boolean;
}

export interface SanitizedExchangeCredential {
  id: number;
  userId: number;
  label: string;
  exchange: string;
  environment: ExchangeEnvironmentEnum;
  apiKeyMasked: string;
  isActive: boolean;
  maxOrderNotionalUsdt: string;
  killSwitchEnabled: boolean;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BinanceLiveBalanceItem {
  asset: string;
  free: string;
  locked: string;
  total: string;
}

export interface VerifyCredentialResult {
  credentialId: number;
  environment: ExchangeEnvironmentEnum;
  canTrade: boolean;
  accountType: string;
  balances: BinanceLiveBalanceItem[];
  verifiedAt: string;
}

export interface ExecutionFill {
  exchangeTradeId: string;
  price: string;
  quantity: string;
  quoteAmount: string;
  commission: string;
  commissionAsset: string;
}

export interface ExecutionOrderResult {
  status: OrderStatusEnum;
  exchangeOrderId: string | null;
  exchangeClientOrderId: string;
  filledQuantity: string;
  averageFillPrice: string | null;
  fills: ExecutionFill[];
  rejectReason: string | null;
}

export interface ExecutionCancelResult {
  status: OrderStatusEnum;
  exchangeOrderId: string | null;
  filledQuantity: string;
}

export interface IExecutionAdapter {
  readonly supportedModes: ExecutionModeEnum[];
  placeOrder(
    order: Order,
    credential: DecryptedExchangeCredential,
    referencePrice?: string,
  ): Promise<ExecutionOrderResult>;
  cancelOrder(order: Order, credential: DecryptedExchangeCredential): Promise<ExecutionCancelResult>;
  queryOrder(order: Order, credential: DecryptedExchangeCredential): Promise<ExecutionOrderResult>;
}
