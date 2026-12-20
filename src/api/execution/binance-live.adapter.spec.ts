import {
  ExchangeEnvironmentEnum,
  ExecutionModeEnum,
  OrderSideEnum,
  OrderStatusEnum,
  OrderTypeEnum,
} from 'src/constant/trading.enum';
import { Order } from 'src/entities/order.entity';
import { BinanceLiveExecutionAdapter } from './binance-live.adapter';
import { CredentialCryptoService } from './credential-crypto.service';
import { DecryptedExchangeCredential } from './execution.interface';

describe('Live Execution Layer (AES-256-GCM Crypto & BinanceLiveExecutionAdapter)', () => {
  describe('CredentialCryptoService', () => {
    const cryptoService = new CredentialCryptoService();

    it('encrypts with random IV (AES-256-GCM) and decrypts back identically', () => {
      const secret = 'binance-super-secret-key-99999';
      const c1 = cryptoService.encrypt(secret, 'test-master-key');
      const c2 = cryptoService.encrypt(secret, 'test-master-key');

      expect(c1).not.toBe(c2);
      expect(c1.startsWith('v1:')).toBe(true);
      expect(cryptoService.decrypt(c1, 'test-master-key')).toBe(secret);
      expect(cryptoService.decrypt(c2, 'test-master-key')).toBe(secret);
    });

    it('throws when ciphertext/authTag is tampered or wrong master key is used', () => {
      const enc = cryptoService.encrypt('my-secret', 'master-A');
      expect(() => cryptoService.decrypt(enc, 'master-B')).toThrow();
      expect(() => cryptoService.decrypt(`${enc}ff`, 'master-A')).toThrow();
    });

    it('masks API keys safely without exposing middle characters', () => {
      expect(cryptoService.maskApiKey('ABCDEF1234567890WXYZ')).toBe('ABCD••••WXYZ');
    });
  });

  describe('BinanceLiveExecutionAdapter', () => {
    let adapter: BinanceLiveExecutionAdapter;
    let mockAggregator: any;

    const baseCred: DecryptedExchangeCredential = {
      id: 7,
      userId: 1,
      label: 'Testnet Key',
      exchange: 'BINANCE',
      environment: ExchangeEnvironmentEnum.TESTNET,
      apiKey: 'TEST_API_KEY_1234',
      apiSecret: 'TEST_API_SECRET_5678',
      isActive: true,
      maxOrderNotionalUsdt: '2000.00000000',
      killSwitchEnabled: false,
    };

    const baseOrder = {
      id: 101,
      userId: 1,
      idempotencyKey: 'ord-abc-123456',
      symbol: 'BTCUSDT',
      side: OrderSideEnum.BUY,
      type: OrderTypeEnum.MARKET,
      price: '95000.00000000',
      quantity: '0.01567890',
      executionMode: ExecutionModeEnum.BINANCE_TESTNET,
      credentialId: 7,
    } as Order;

    beforeEach(() => {
      mockAggregator = {
        getSymbolInfo: jest.fn().mockReturnValue({
          symbol: 'BTCUSDT',
          baseCurrency: 'BTC',
          quoteCurrency: 'USDT',
          priceDecimals: 2,
          quantityDecimals: 5,
        }),
      };
      adapter = new BinanceLiveExecutionAdapter(mockAggregator);
    });

    it('normalizes long idempotency keys deterministically into <=36 char Binance clientOrderId', () => {
      const shortKey = adapter.toBinanceClientOrderId('ord-12345');
      expect(shortKey).toBe('ord-12345');

      const longKey = 'reb-bot-12-combo_spot_v1:TOP30:1h:1700000000000-BTCUSDT-BUY';
      const cid1 = adapter.toBinanceClientOrderId(longKey);
      const cid2 = adapter.toBinanceClientOrderId(longKey);
      expect(cid1).toBe(cid2);
      expect(cid1.length).toBeLessThanOrEqual(36);
      expect(cid1).toMatch(/^[A-Za-z0-9_-]{1,36}$/);
    });

    it('blocks orders when Emergency Kill Switch is active, max notional exceeded, or env mismatches', async () => {
      const killSwitchRes = await adapter.placeOrder(baseOrder, { ...baseCred, killSwitchEnabled: true }, '95000.00');
      expect(killSwitchRes.status).toBe(OrderStatusEnum.REJECTED);
      expect(killSwitchRes.rejectReason).toContain('KILL_SWITCH_ACTIVE');

      const notionalRes = await adapter.placeOrder(
        { ...baseOrder, quantity: '1.00000000' } as Order,
        baseCred,
        '95000.00',
      );
      expect(notionalRes.status).toBe(OrderStatusEnum.REJECTED);
      expect(notionalRes.rejectReason).toContain('MAX_ORDER_NOTIONAL_EXCEEDED');

      const envMismatchRes = await adapter.placeOrder(
        { ...baseOrder, executionMode: ExecutionModeEnum.BINANCE_LIVE } as Order,
        baseCred, // TESTNET key for LIVE order -> blocked!
        '95000.00',
      );
      expect(envMismatchRes.status).toBe(OrderStatusEnum.REJECTED);
      expect(envMismatchRes.rejectReason).toContain('không khớp');
    });

    it('sends signed POST /api/v3/order with ROUND_DOWN precision and parses fills & avgFillPrice', async () => {
      const postSpy = jest.spyOn((adapter as any).httpClient, 'post').mockResolvedValue({
        data: {
          symbol: 'BTCUSDT',
          orderId: 987654321,
          clientOrderId: 'ord-abc-123456',
          status: 'FILLED',
          origQty: '0.01567',
          executedQty: '0.01567',
          cummulativeQuoteQty: '1488.65000000',
          fills: [
            {
              price: '95000.00',
              qty: '0.01567',
              commission: '0.00001567',
              commissionAsset: 'BTC',
              tradeId: 555001,
            },
          ],
        },
      });

      const res = await adapter.placeOrder(baseOrder, baseCred, '95000.00');

      expect(postSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, , rawConfig] = postSpy.mock.calls[0];
      const config = rawConfig as { headers: Record<string, string> };
      expect(calledUrl).toContain('testnet.binance.vision/api/v3/order?');
      expect(calledUrl).toContain('quantity=0.01567'); // ROUND_DOWN to 5 decimals
      expect(calledUrl).toContain('newClientOrderId=ord-abc-123456');
      expect(calledUrl).toContain('signature=');
      expect(config.headers['X-MBX-APIKEY']).toBe('TEST_API_KEY_1234');

      expect(res.status).toBe(OrderStatusEnum.FILLED);
      expect(res.exchangeOrderId).toBe('987654321');
      expect(res.filledQuantity).toBe('0.01567000');
      expect(res.averageFillPrice).toBe('95000.00000000');
      expect(res.fills).toHaveLength(1);
      expect(res.fills[0].exchangeTradeId).toBe('555001');
      expect(res.fills[0].commissionAsset).toBe('BTC');
    });

    it('performs Idempotency Recovery via GET /api/v3/order when POST times out', async () => {
      jest.spyOn((adapter as any).httpClient, 'post').mockRejectedValue(new Error('ETIMEDOUT'));
      const getSpy = jest.spyOn((adapter as any).httpClient, 'get').mockResolvedValue({
        data: {
          symbol: 'BTCUSDT',
          orderId: 987654322,
          clientOrderId: 'ord-abc-123456',
          status: 'FILLED',
          origQty: '0.01567',
          executedQty: '0.01567',
          cummulativeQuoteQty: '1488.65000000',
        },
      });

      const res = await adapter.placeOrder(baseOrder, baseCred, '95000.00');

      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(getSpy.mock.calls[0][0]).toContain('origClientOrderId=ord-abc-123456');
      expect(res.status).toBe(OrderStatusEnum.FILLED);
      expect(res.exchangeOrderId).toBe('987654322');
    });
  });
});
