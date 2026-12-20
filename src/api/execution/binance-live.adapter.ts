import { Injectable, Logger } from '@nestjs/common';
import axios, { AxiosError, AxiosInstance } from 'axios';
import BigNumber from 'bignumber.js';
import * as crypto from 'crypto';
import { CandleAggregatorService } from 'src/api/market/candle-aggregator.service';
import { ENV } from 'src/config/environment';
import { ExchangeEnvironmentEnum, ExecutionModeEnum, OrderStatusEnum, OrderTypeEnum } from 'src/constant/trading.enum';
import { Order } from 'src/entities/order.entity';
import {
  BinanceLiveBalanceItem,
  DecryptedExchangeCredential,
  ExecutionCancelResult,
  ExecutionFill,
  ExecutionOrderResult,
  IExecutionAdapter,
} from './execution.interface';

interface BinanceOrderFillRaw {
  price: string;
  qty: string;
  commission: string;
  commissionAsset: string;
  tradeId: number;
}

interface BinanceOrderResponseRaw {
  symbol: string;
  orderId: number;
  clientOrderId: string;
  status: string;
  origQty: string;
  executedQty: string;
  cummulativeQuoteQty: string;
  price?: string;
  fills?: BinanceOrderFillRaw[];
}

interface BinanceAccountResponseRaw {
  canTrade: boolean;
  accountType?: string;
  balances?: { asset: string; free: string; locked: string }[];
}

@Injectable()
export class BinanceLiveExecutionAdapter implements IExecutionAdapter {
  private readonly logger = new Logger(BinanceLiveExecutionAdapter.name);
  readonly supportedModes: ExecutionModeEnum[] = [ExecutionModeEnum.BINANCE_TESTNET, ExecutionModeEnum.BINANCE_LIVE];

  private readonly RECV_WINDOW_MS = 5000;
  private readonly httpClient: AxiosInstance;

  constructor(private readonly candleAggregator: CandleAggregatorService) {
    this.httpClient = axios.create({
      timeout: 10000,
    });
  }

  /**
   * Trả về REST Base URL chuẩn theo môi trường (Testnet hoặc Production)
   */
  resolveBaseUrl(environment: ExchangeEnvironmentEnum): string {
    return environment === ExchangeEnvironmentEnum.LIVE ? ENV.BINANCE.REST_URL : ENV.BINANCE.TESTNET_REST_URL;
  }

  /**
   * Chuẩn hóa Idempotency-Key sang `newClientOrderId` (tối đa 36 ký tự, `^[A-Za-z0-9_-]{1,36}$`)
   * Deterministic 100% để query/verify an toàn sau timeout mạng.
   */
  toBinanceClientOrderId(idempotencyKey: string): string {
    const cleaned = idempotencyKey.replace(/[^A-Za-z0-9_-]/g, '');
    if (cleaned.length > 0 && cleaned.length <= 36) {
      return cleaned;
    }
    const digest = crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 30);
    return `ft_${digest}`;
  }

  /**
   * Ký query string theo chuẩn HMAC-SHA256 của Binance Spot API
   */
  signQueryParams(params: Record<string, string | number>, apiSecret: string, timestamp = Date.now()): string {
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      search.append(k, String(v));
    }
    search.append('recvWindow', String(this.RECV_WINDOW_MS));
    search.append('timestamp', String(timestamp));

    const queryString = search.toString();
    const signature = crypto.createHmac('sha256', apiSecret).update(queryString).digest('hex');

    return `${queryString}&signature=${signature}`;
  }

  /**
   * Ánh xạ trạng thái lệnh của Binance về OrderStatusEnum của FinTrade
   */
  mapBinanceStatus(rawStatus: string): OrderStatusEnum {
    switch (rawStatus.toUpperCase()) {
      case 'FILLED':
        return OrderStatusEnum.FILLED;
      case 'PARTIALLY_FILLED':
        return OrderStatusEnum.PARTIALLY_FILLED;
      case 'NEW':
      case 'PENDING_NEW':
        return OrderStatusEnum.PENDING;
      case 'CANCELED':
      case 'PENDING_CANCEL':
        return OrderStatusEnum.CANCELLED;
      case 'REJECTED':
      case 'EXPIRED':
      case 'EXPIRED_IN_MATCH':
      default:
        return OrderStatusEnum.REJECTED;
    }
  }

  /**
   * Chuẩn hóa số thập phân theo precision (LOT_SIZE / PRICE_FILTER) dùng BigNumber ROUND_DOWN
   */
  formatStepDecimal(value: string, decimals: number): string {
    const rounded = new BigNumber(value).toFixed(decimals, BigNumber.ROUND_DOWN);
    // Loại bỏ số 0 dư ở cuối phần thập phân nhưng giữ nguyên số nguyên
    return rounded.includes('.') ? rounded.replace(/\.?0+$/, '') : rounded;
  }

  /**
   * Pre-Trade Risk Guard: Kiểm tra Kill Switch, trạng thái key và hạn mức lệnh tối đa (USDT)
   */
  validatePreTradeRisk(order: Order, credential: DecryptedExchangeCredential, referencePrice?: string): string | null {
    if (!credential.isActive) {
      return 'API Key đang ở trạng thái tạm ngưng (inactive)';
    }
    if (credential.killSwitchEnabled) {
      return 'KILL_SWITCH_ACTIVE: Emergency Kill Switch đang bật trên API Key này';
    }

    const expectedEnv =
      order.executionMode === ExecutionModeEnum.BINANCE_LIVE
        ? ExchangeEnvironmentEnum.LIVE
        : ExchangeEnvironmentEnum.TESTNET;
    if (credential.environment !== expectedEnv) {
      return `Môi trường API Key (${credential.environment}) không khớp với chế độ lệnh (${order.executionMode})`;
    }

    const effectivePrice = order.type === OrderTypeEnum.LIMIT ? order.price : referencePrice || order.price;
    const priceBN = new BigNumber(effectivePrice || '0');
    const qtyBN = new BigNumber(order.quantity);
    const maxNotionalBN = new BigNumber(credential.maxOrderNotionalUsdt || '0');

    if (
      priceBN.isGreaterThan(0) &&
      maxNotionalBN.isGreaterThan(0) &&
      qtyBN.multipliedBy(priceBN).isGreaterThan(maxNotionalBN)
    ) {
      return `MAX_ORDER_NOTIONAL_EXCEEDED: Giá trị lệnh (${qtyBN.multipliedBy(priceBN).toFixed(2)} USDT) vượt hạn mức (${maxNotionalBN.toFixed(2)} USDT)`;
    }

    return null;
  }

  private parseOrderResponse(raw: BinanceOrderResponseRaw, clientOrderId: string): ExecutionOrderResult {
    const executedQtyBN = new BigNumber(raw.executedQty || '0');
    const cumQuoteBN = new BigNumber(raw.cummulativeQuoteQty || '0');

    const fills: ExecutionFill[] = (raw.fills || []).map((f) => {
      const pxBN = new BigNumber(f.price);
      const qtyBN = new BigNumber(f.qty);
      return {
        exchangeTradeId: String(f.tradeId),
        price: pxBN.toFixed(8),
        quantity: qtyBN.toFixed(8),
        quoteAmount: pxBN.multipliedBy(qtyBN).toFixed(8),
        commission: new BigNumber(f.commission || '0').toFixed(8),
        commissionAsset: f.commissionAsset || 'USDT',
      };
    });

    let avgFillPrice: string | null = null;
    if (executedQtyBN.isGreaterThan(0) && cumQuoteBN.isGreaterThan(0)) {
      avgFillPrice = cumQuoteBN.dividedBy(executedQtyBN).toFixed(8);
    } else if (fills.length > 0) {
      avgFillPrice = fills[0].price;
    }

    const status = this.mapBinanceStatus(raw.status);
    return {
      status,
      exchangeOrderId: String(raw.orderId),
      exchangeClientOrderId: raw.clientOrderId || clientOrderId,
      filledQuantity: executedQtyBN.toFixed(8),
      averageFillPrice: avgFillPrice,
      fills,
      rejectReason: status === OrderStatusEnum.REJECTED ? `Binance trả trạng thái ${raw.status}` : null,
    };
  }

  private extractBinanceError(err: unknown): {
    isHttp4xx: boolean;
    message: string;
  } {
    if (axios.isAxiosError(err)) {
      const axiosErr = err as AxiosError<{ code?: number; msg?: string }>;
      const status = axiosErr.response?.status;
      const code = axiosErr.response?.data?.code;
      const msg = axiosErr.response?.data?.msg || axiosErr.message;
      const isHttp4xx = status !== undefined && status >= 400 && status < 500;
      return {
        isHttp4xx,
        message: code !== undefined ? `Binance [${code}]: ${msg}` : `Binance HTTP ${status ?? 'ERR'}: ${msg}`,
      };
    }
    return {
      isHttp4xx: false,
      message: err instanceof Error ? err.message : 'Unknown Binance error',
    };
  }

  /**
   * Gửi lệnh trực tiếp lên Binance Spot API (Testnet hoặc Live)
   * KHÔNG đi qua MatchingService nội bộ!
   */
  async placeOrder(
    order: Order,
    credential: DecryptedExchangeCredential,
    referencePrice?: string,
  ): Promise<ExecutionOrderResult> {
    const clientOrderId = this.toBinanceClientOrderId(order.idempotencyKey);

    // 1. Pre-Trade Risk Guard
    const riskError = this.validatePreTradeRisk(order, credential, referencePrice);
    if (riskError) {
      return {
        status: OrderStatusEnum.REJECTED,
        exchangeOrderId: null,
        exchangeClientOrderId: clientOrderId,
        filledQuantity: '0.00000000',
        averageFillPrice: null,
        fills: [],
        rejectReason: riskError,
      };
    }

    // 2. Chuẩn hóa precision theo LOT_SIZE / PRICE_FILTER
    const symInfo = this.candleAggregator.getSymbolInfo?.(order.symbol);
    const qtyDecimals = symInfo?.quantityDecimals ?? 5;
    const priceDecimals = symInfo?.priceDecimals ?? 2;

    const normalizedQty = this.formatStepDecimal(order.quantity, qtyDecimals);
    if (new BigNumber(normalizedQty).isLessThanOrEqualTo(0)) {
      return {
        status: OrderStatusEnum.REJECTED,
        exchangeOrderId: null,
        exchangeClientOrderId: clientOrderId,
        filledQuantity: '0.00000000',
        averageFillPrice: null,
        fills: [],
        rejectReason: `Khối lượng sau khi làm tròn (${qtyDecimals}d) bằng 0`,
      };
    }

    const params: Record<string, string | number> = {
      symbol: order.symbol.toUpperCase(),
      side: order.side,
      type: order.type,
      quantity: normalizedQty,
      newClientOrderId: clientOrderId,
      newOrderRespType: 'FULL',
    };

    if (order.type === OrderTypeEnum.LIMIT) {
      params.timeInForce = 'GTC';
      params.price = this.formatStepDecimal(order.price, priceDecimals);
    }

    const baseUrl = this.resolveBaseUrl(credential.environment);
    const signedQuery = this.signQueryParams(params, credential.apiSecret);

    try {
      const res = await this.httpClient.post<BinanceOrderResponseRaw>(`${baseUrl}/api/v3/order?${signedQuery}`, null, {
        headers: { 'X-MBX-APIKEY': credential.apiKey },
      });

      this.logger.log(
        `[BinanceLiveOrder] #${order.id} (${credential.environment}) ${order.side} ${normalizedQty} ${order.symbol} -> exchangeOrderId=${res.data.orderId} status=${res.data.status} filled=${res.data.executedQty}`,
      );
      return this.parseOrderResponse(res.data, clientOrderId);
    } catch (err) {
      const parsedErr = this.extractBinanceError(err);

      // Lỗi nghiệp vụ 4xx từ sàn (insufficient balance, LOT_SIZE, MIN_NOTIONAL...) -> REJECT sạch sẽ
      if (parsedErr.isHttp4xx) {
        this.logger.warn(`[BinanceLiveReject] Order #${order.id} (${order.symbol}): ${parsedErr.message}`);
        return {
          status: OrderStatusEnum.REJECTED,
          exchangeOrderId: null,
          exchangeClientOrderId: clientOrderId,
          filledQuantity: '0.00000000',
          averageFillPrice: null,
          fills: [],
          rejectReason: parsedErr.message.slice(0, 255),
        };
      }

      // Timeout / lỗi mạng 5xx -> Idempotency Recovery: hỏi lại Binance xem lệnh đã lên sàn chưa!
      this.logger.warn(
        `[BinanceLiveTimeout] Order #${order.id} network/5xx error (${parsedErr.message}), querying origClientOrderId=${clientOrderId}...`,
      );
      try {
        return await this.queryOrder({ ...order, exchangeClientOrderId: clientOrderId } as Order, credential);
      } catch {
        throw err;
      }
    }
  }

  /**
   * Hủy lệnh đang mở trên Binance Spot API
   */
  async cancelOrder(order: Order, credential: DecryptedExchangeCredential): Promise<ExecutionCancelResult> {
    const baseUrl = this.resolveBaseUrl(credential.environment);
    const clientOrderId = order.exchangeClientOrderId || this.toBinanceClientOrderId(order.idempotencyKey);

    const params: Record<string, string | number> = {
      symbol: order.symbol.toUpperCase(),
      ...(order.exchangeOrderId ? { orderId: order.exchangeOrderId } : { origClientOrderId: clientOrderId }),
    };

    const signedQuery = this.signQueryParams(params, credential.apiSecret);
    const res = await this.httpClient.delete<BinanceOrderResponseRaw>(`${baseUrl}/api/v3/order?${signedQuery}`, {
      headers: { 'X-MBX-APIKEY': credential.apiKey },
    });

    return {
      status: this.mapBinanceStatus(res.data.status),
      exchangeOrderId: String(res.data.orderId),
      filledQuantity: new BigNumber(res.data.executedQty || '0').toFixed(8),
    };
  }

  /**
   * Truy vấn trạng thái thực tế của lệnh trên Binance (Reconciliation / Recovery)
   */
  async queryOrder(order: Order, credential: DecryptedExchangeCredential): Promise<ExecutionOrderResult> {
    const baseUrl = this.resolveBaseUrl(credential.environment);
    const clientOrderId = order.exchangeClientOrderId || this.toBinanceClientOrderId(order.idempotencyKey);

    const params: Record<string, string | number> = {
      symbol: order.symbol.toUpperCase(),
      ...(order.exchangeOrderId ? { orderId: order.exchangeOrderId } : { origClientOrderId: clientOrderId }),
    };

    const signedQuery = this.signQueryParams(params, credential.apiSecret);
    const res = await this.httpClient.get<BinanceOrderResponseRaw>(`${baseUrl}/api/v3/order?${signedQuery}`, {
      headers: { 'X-MBX-APIKEY': credential.apiKey },
    });

    return this.parseOrderResponse(res.data, clientOrderId);
  }

  /**
   * Xác minh API Key & đọc số dư Spot thật từ Binance GET /api/v3/account
   */
  async verifyAccountAndBalances(credential: DecryptedExchangeCredential): Promise<{
    canTrade: boolean;
    accountType: string;
    balances: BinanceLiveBalanceItem[];
  }> {
    const baseUrl = this.resolveBaseUrl(credential.environment);
    const signedQuery = this.signQueryParams({}, credential.apiSecret);

    const res = await this.httpClient.get<BinanceAccountResponseRaw>(`${baseUrl}/api/v3/account?${signedQuery}`, {
      headers: { 'X-MBX-APIKEY': credential.apiKey },
    });

    const balances: BinanceLiveBalanceItem[] = [];
    for (const b of res.data?.balances || []) {
      const freeBN = new BigNumber(b.free || '0');
      const lockedBN = new BigNumber(b.locked || '0');
      const totalBN = freeBN.plus(lockedBN);
      if (totalBN.isGreaterThan(0)) {
        balances.push({
          asset: b.asset,
          free: freeBN.toFixed(8),
          locked: lockedBN.toFixed(8),
          total: totalBN.toFixed(8),
        });
      }
    }

    // Sắp xếp USDT lên đầu, sau đó theo tên tài sản
    balances.sort((a, b) => {
      if (a.asset === 'USDT') return -1;
      if (b.asset === 'USDT') return 1;
      return a.asset.localeCompare(b.asset);
    });

    return {
      canTrade: Boolean(res.data?.canTrade),
      accountType: res.data?.accountType || 'SPOT',
      balances,
    };
  }
}
