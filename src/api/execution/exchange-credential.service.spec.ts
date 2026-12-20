import { ExchangeEnvironmentEnum } from 'src/constant/trading.enum';
import { CredentialCryptoService } from './credential-crypto.service';
import { ExchangeCredentialService } from './exchange-credential.service';

describe('ExchangeCredentialService (Live Balance 10s RAM Cache & Security)', () => {
  let service: ExchangeCredentialService;
  let mockRepo: any;
  let mockAdapter: any;
  const cryptoService = new CredentialCryptoService();

  beforeEach(() => {
    const encKey = cryptoService.encrypt('BINANCE_KEY_12345678');
    const encSecret = cryptoService.encrypt('BINANCE_SECRET_87654321');

    mockRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 12,
        userId: 1,
        label: 'Testnet #1',
        exchange: 'BINANCE',
        environment: ExchangeEnvironmentEnum.TESTNET,
        apiKeyMasked: 'BINA••••5678',
        apiKeyEncrypted: encKey,
        apiSecretEncrypted: encSecret,
        isActive: true,
        maxOrderNotionalUsdt: '1000.00000000',
        killSwitchEnabled: false,
        lastVerifiedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    mockAdapter = {
      verifyAccountAndBalances: jest.fn().mockResolvedValue({
        canTrade: true,
        accountType: 'SPOT',
        balances: [
          {
            asset: 'USDT',
            free: '4000.00000000',
            locked: '0.00000000',
            total: '4000.00000000',
          },
        ],
      }),
    };

    service = new ExchangeCredentialService(mockRepo, cryptoService, mockAdapter);
  });

  it('caches Binance live balances for 10s and bypasses cache when forceRefresh=true', async () => {
    const first = await service.getLiveBalances(1, 12, false);
    const second = await service.getLiveBalances(1, 12, false);

    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(mockAdapter.verifyAccountAndBalances).toHaveBeenCalledTimes(1);

    const third = await service.getLiveBalances(1, 12, true);
    expect(third.cached).toBe(false);
    expect(mockAdapter.verifyAccountAndBalances).toHaveBeenCalledTimes(2);
  });

  it('populates balance cache on verifyCredential and clears cache on deleteCredential', async () => {
    await service.verifyCredential(1, 12);
    const cachedRes = await service.getLiveBalances(1, 12, false);
    expect(cachedRes.cached).toBe(true);
    expect(mockAdapter.verifyAccountAndBalances).toHaveBeenCalledTimes(1);

    await service.deleteCredential(1, 12);
    const freshAfterDelete = await service.getLiveBalances(1, 12, false);
    expect(freshAfterDelete.cached).toBe(false);
    expect(mockAdapter.verifyAccountAndBalances).toHaveBeenCalledTimes(2);
  });
});
