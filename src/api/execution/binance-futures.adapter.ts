import { Injectable, Logger } from '@nestjs/common';
import axios, { AxiosError, AxiosInstance } from 'axios';
import BigNumber from 'bignumber.js';
import * as crypto from 'crypto';
import { CandleAggregatorService } from 'src/api/market/candle-aggregator.service';
import { ENV } from 'src/config/environment';
import {
  ExchangeEnvironmentEnum,
  ExecutionModeEnum,
  MAX_BOT_FUTURES_LEVERAGE,
  OrderStatusEnum,
  OrderTypeEnum,
} from 'src/constant/trading.enum';
import { Order } from 'src/entities/order.entity';
import {
  BinanceLiveBalanceItem,
  DecryptedExchangeCredential,
  ExecutionCancelResult,
  ExecutionOrderResult,
  IExecutionAdapter,
} from './execution.interface';

interface BinanceFuturesOrderResponseRaw {
  symbol: string;
  orderId: number;
  clientOrderId: string;
  status: string;
  origQty: string;
  executedQty: string;
  cumQuote?: string;
  avgPrice?: string;
  price?: string;
}

export interface BinanceFuturesPositionItem {
  symbol: string;
  positionAmt: string;
  entryPrice: string;
  markPrice: string;
  unRealizedProfit: string;
  liquidationPrice: string;
  leverage: string;
  marginType: string;
  isolatedMargin: string;
}

/**
 * BinanceFuturesExecutionAdapter — Đường ray thực thi USDT-M Perpetual Futures (Isolated Margin + One-Way Mode):
 * - Production: https://fapi.binance.com
 * - Testnet   : https://testnet.binancefuture.com
 * - Tự động set `ISOLATED` margin & `leverage` (tối đa 5x) trước khi vào lệnh, hỗ trợ `reduceOnly`,
 *   `newClientOrderId` deterministic và Timeout Recovery.
 */
@Injectable()
export class BinanceFuturesExecutionAdapter implements IExecutionAdapter {
  private readonly logger = new Logger(BinanceFuturesExecutionAdapter.name);
  readonly supportedModes: ExecutionModeEnum[] = [ExecutionModeEnum.BINANCE_TESTNET, ExecutionModeEnum.BINANCE_LIVE];

  private readonly RECV_WINDOW_MS = 5000;
  private readonly httpClient: AxiosInstance;
  // Cache (credentialId:symbol) -> leverage đã set để tránh gọi lặp /fapi/v1/leverage mỗi lệnh
  private readonly configuredLeverageCache = new Map<string, number>();

  constructor(private readonly candleAggregator: CandleAggregatorService) {
    this.httpClient = axios.create({ timeout: 10000 });
  }

  resolveBaseUrl(environment: ExchangeEnvironmentEnum): string {
    return environment === ExchangeEnvironmentEnum.LIVE
      ? ENV.BINANCE.FUTURES_REST_URL
      : ENV.BINANCE.FUTURES_TESTNET_REST_URL;
  }

  toBinanceClientOrderId(idempotencyKey: string): string {
    const cleaned = idempotencyKey.replace(/[^A-Za-z0-9_-]/g, '');
    if (cleaned.length > 0 && cleaned.length <= 36) {
      return cleaned;
    }
    const digest = crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 30);
    return `ftf_${digest}`;
  }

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

  validatePreTradeRisk(
    order: Pick<Order, 'symbol' | 'side' | 'type' | 'price' | 'quantity' | 'executionMode' | 'leverage'>,
    credential: DecryptedExchangeCredential,
    referencePrice?: string,
  ): string | null {
    if (!credential.isActive) {
      return 'Exchange API Key đang bị tạm khóa (inactive)';
    }
    if (credential.killSwitchEnabled) {
      return `KILL_SWITCH_ACTIVE: Exchange API Key "${credential.label}" đã bật nút dừng khẩn cấp`;
    }
    const lev = order.leverage || 1;
    if (lev < 1 || lev > MAX_BOT_FUTURES_LEVERAGE) {
      return `Đòn bẩy Futures vượt quá giới hạn an toàn (1x – ${MAX_BOT_FUTURES_LEVERAGE}x)`;
    }

    const expectedEnv =
      order.executionMode === ExecutionModeEnum.BINANCE_LIVE
        ? ExchangeEnvironmentEnum.LIVE
        : ExchangeEnvironmentEnum.TESTNET;
    if (credential.environment !== expectedEnv) {
      return `Sai môi trường API Key: lệnh yêu cầu ${expectedEnv} nhưng key là ${credential.environment}`;
    }

    const maxNotionalBN = new BigNumber(credential.maxOrderNotionalUsdt || '0');
    if (maxNotionalBN.isGreaterThan(0)) {
      const pxStr = referencePrice || order.price;
      const pxBN = new BigNumber(pxStr || '0');
      const qtyBN = new BigNumber(order.quantity || '0');
      if (pxBN.isGreaterThan(0) && qtyBN.isGreaterThan(0)) {
        const notionalBN = pxBN.multipliedBy(qtyBN);
        if (notionalBN.isGreaterThan(maxNotionalBN)) {
          return `MAX_NOTIONAL_EXCEEDED: Giá trị lệnh Futures (~${notionalBN.toFixed(2)} USDT) vượt trần cho phép (${maxNotionalBN.toFixed(2)} USDT)`;
        }
      }
    }

    return null;
  }

  private async ensureIsolatedAndLeverage(
    symbol: string,
    leverage: number,
    credential: DecryptedExchangeCredential,
  ): Promise<void> {
    const effLev = Math.max(1, Math.min(leverage || 1, MAX_BOT_FUTURES_LEVERAGE));
    const cacheKey = `${credential.id}:${symbol.toUpperCase()}`;
    if (this.configuredLeverageCache.get(cacheKey) === effLev) {
      return;
    }

    const baseUrl = this.resolveBaseUrl(credential.environment);
    const headers = { 'X-MBX-APIKEY': credential.apiKey };

    // 1. Set marginType = ISOLATED (bỏ qua mã lỗi -4046 nếu đã là ISOLATED)
    try {
      const qsMargin = this.signQueryParams(
        { symbol: symbol.toUpperCase(), marginType: 'ISOLATED' },
        credential.apiSecret,
      );
      await this.httpClient.post(`${baseUrl}/fapi/v1/marginType?${qsMargin}`, null, { headers });
    } catch (err) {
      const code = (err as AxiosError<{ code?: number }>).response?.data?.code;
      if (code !== -4046) {
        this.logger.warn(`Set ISOLATED margin warning on ${symbol}: ${(err as Error).message}`);
      }
    }

    // 2. Set leverage (1x..5x)
    const qsLev = this.signQueryParams({ symbol: symbol.toUpperCase(), leverage: effLev }, credential.apiSecret);
    await this.httpClient.post(`${baseUrl}/fapi/v1/leverage?${qsLev}`, null, { headers });
    this.configuredLeverageCache.set(cacheKey, effLev);
  }

  private mapStatus(raw: string): OrderStatusEnum {
    switch (raw) {
      case 'FILLED':
        return OrderStatusEnum.FILLED;
      case 'PARTIALLY_FILLED':
        return OrderStatusEnum.PARTIALLY_FILLED;
      case 'NEW':
        return OrderStatusEnum.PENDING;
      case 'CANCELED':
      case 'EXPIRED':
        return OrderStatusEnum.CANCELLED;
      default:
        return OrderStatusEnum.REJECTED;
    }
  }

  private formatQuantity(symbol: string, qtyStr: string): string {
    const symInfo = this.candleAggregator.getSymbolInfo?.(symbol.toUpperCase());
    const decimals = symInfo?.quantityDecimals ?? 3;
    const formatted = new BigNumber(qtyStr).toFixed(decimals, BigNumber.ROUND_DOWN);
    return formatted.includes('.') ? formatted.replace(/\.?0+$/, '') : formatted;
  }

  async placeOrder(
    order: Order,
    credential: DecryptedExchangeCredential,
    referencePrice?: string,
  ): Promise<ExecutionOrderResult> {
    const clientOrderId = this.toBinanceClientOrderId(order.idempotencyKey);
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

    const upperSym = order.symbol.toUpperCase();
    const baseUrl = this.resolveBaseUrl(credential.environment);

    try {
      await this.ensureIsolatedAndLeverage(upperSym, order.leverage || 1, credential);

      const params: Record<string, string | number> = {
        symbol: upperSym,
        side: order.side,
        type: order.type,
        quantity: this.formatQuantity(upperSym, order.quantity),
        newClientOrderId: clientOrderId,
        newOrderRespType: 'RESULT',
      };
      if (order.reduceOnly) {
        params.reduceOnly = 'true';
      }
      if (order.type === OrderTypeEnum.LIMIT) {
        params.timeInForce = 'GTC';
        params.price = new BigNumber(order.price).toFixed(4, BigNumber.ROUND_DOWN);
      }

      const signedQs = this.signQueryParams(params, credential.apiSecret);
      const resp = await this.httpClient.post<BinanceFuturesOrderResponseRaw>(
        `${baseUrl}/fapi/v1/order?${signedQs}`,
        null,
        { headers: { 'X-MBX-APIKEY': credential.apiKey } },
      );

      const data = resp.data;
      const filledQty = new BigNumber(data.executedQty || '0').toFixed(8);
      const avgPx =
        data.avgPrice && new BigNumber(data.avgPrice).isGreaterThan(0)
          ? new BigNumber(data.avgPrice).toFixed(8)
          : referencePrice || order.price;
      const quoteAmt =
        data.cumQuote && new BigNumber(data.cumQuote).isGreaterThan(0)
          ? new BigNumber(data.cumQuote).toFixed(8)
          : new BigNumber(filledQty).multipliedBy(avgPx).toFixed(8);

      return {
        status: this.mapStatus(data.status),
        exchangeOrderId: String(data.orderId),
        exchangeClientOrderId: data.clientOrderId || clientOrderId,
        filledQuantity: filledQty,
        averageFillPrice: avgPx,
        fills: new BigNumber(filledQty).isGreaterThan(0)
          ? [
              {
                exchangeTradeId: `fut-${data.orderId}`,
                price: avgPx,
                quantity: filledQty,
                quoteAmount: quoteAmt,
                commission: new BigNumber(quoteAmt).multipliedBy('0.0005').toFixed(8),
                commissionAsset: 'USDT',
              },
            ]
          : [],
        rejectReason: null,
      };
    } catch (err) {
      const axiosErr = err as AxiosError<{ code?: number; msg?: string }>;
      const status = axiosErr.response?.status;
      const msg = axiosErr.response?.data?.msg || axiosErr.message;

      // Timeout / 5xx Recovery qua origClientOrderId
      if (!status || status >= 500) {
        try {
          return await this.queryOrder({ ...order, exchangeClientOrderId: clientOrderId } as Order, credential);
        } catch {
          // Fall through to rejected
        }
      }

      this.logger.error(`[BinanceFuturesOrderError] #${order.id} ${upperSym}: ${msg}`);
      return {
        status: OrderStatusEnum.REJECTED,
        exchangeOrderId: null,
        exchangeClientOrderId: clientOrderId,
        filledQuantity: '0.00000000',
        averageFillPrice: null,
        fills: [],
        rejectReason: `Binance Futures API error: ${msg}`,
      };
    }
  }

  async queryOrder(order: Order, credential: DecryptedExchangeCredential): Promise<ExecutionOrderResult> {
    const baseUrl = this.resolveBaseUrl(credential.environment);
    const clientOrderId = order.exchangeClientOrderId || this.toBinanceClientOrderId(order.idempotencyKey);
    const params: Record<string, string | number> = {
      symbol: order.symbol.toUpperCase(),
      ...(order.exchangeOrderId ? { orderId: order.exchangeOrderId } : { origClientOrderId: clientOrderId }),
    };
    const signedQs = this.signQueryParams(params, credential.apiSecret);
    const resp = await this.httpClient.get<BinanceFuturesOrderResponseRaw>(`${baseUrl}/fapi/v1/order?${signedQs}`, {
      headers: { 'X-MBX-APIKEY': credential.apiKey },
    });

    const data = resp.data;
    return {
      status: this.mapStatus(data.status),
      exchangeOrderId: String(data.orderId),
      exchangeClientOrderId: data.clientOrderId || clientOrderId,
      filledQuantity: new BigNumber(data.executedQty || '0').toFixed(8),
      averageFillPrice:
        data.avgPrice && new BigNumber(data.avgPrice).isGreaterThan(0)
          ? new BigNumber(data.avgPrice).toFixed(8)
          : order.averageFillPrice || null,
      fills: [],
      rejectReason: null,
    };
  }

  async cancelOrder(order: Order, credential: DecryptedExchangeCredential): Promise<ExecutionCancelResult> {
    const baseUrl = this.resolveBaseUrl(credential.environment);
    const clientOrderId = order.exchangeClientOrderId || this.toBinanceClientOrderId(order.idempotencyKey);
    const params: Record<string, string | number> = {
      symbol: order.symbol.toUpperCase(),
      ...(order.exchangeOrderId ? { orderId: order.exchangeOrderId } : { origClientOrderId: clientOrderId }),
    };
    const signedQs = this.signQueryParams(params, credential.apiSecret);
    const resp = await this.httpClient.delete<BinanceFuturesOrderResponseRaw>(`${baseUrl}/fapi/v1/order?${signedQs}`, {
      headers: { 'X-MBX-APIKEY': credential.apiKey },
    });

    return {
      status: this.mapStatus(resp.data.status),
      exchangeOrderId: String(resp.data.orderId),
      filledQuantity: new BigNumber(resp.data.executedQty || '0').toFixed(8),
    };
  }

  async fetchFuturesBalances(credential: DecryptedExchangeCredential): Promise<BinanceLiveBalanceItem[]> {
    const baseUrl = this.resolveBaseUrl(credential.environment);
    const signedQs = this.signQueryParams({}, credential.apiSecret);
    const resp = await this.httpClient.get<{ asset: string; balance: string; availableBalance: string }[]>(
      `${baseUrl}/fapi/v2/balance?${signedQs}`,
      {
        headers: { 'X-MBX-APIKEY': credential.apiKey },
      },
    );
    return (resp.data || [])
      .map((item) => {
        const totalBN = new BigNumber(item.balance || '0');
        const freeBN = new BigNumber(item.availableBalance || '0');
        const lockedBN = BigNumber.max(new BigNumber(0), totalBN.minus(freeBN));
        return {
          asset: item.asset,
          free: freeBN.toFixed(8),
          locked: lockedBN.toFixed(8),
          total: totalBN.toFixed(8),
        };
      })
      .filter((b) => new BigNumber(b.total).isGreaterThan(0));
  }

  async fetchFuturesPositions(credential: DecryptedExchangeCredential): Promise<BinanceFuturesPositionItem[]> {
    const baseUrl = this.resolveBaseUrl(credential.environment);
    const signedQs = this.signQueryParams({}, credential.apiSecret);
    const resp = await this.httpClient.get<BinanceFuturesPositionItem[]>(
      `${baseUrl}/fapi/v2/positionRisk?${signedQs}`,
      { headers: { 'X-MBX-APIKEY': credential.apiKey } },
    );
    return (resp.data || []).filter((p) => !new BigNumber(p.positionAmt || '0').isZero());
  }
}
