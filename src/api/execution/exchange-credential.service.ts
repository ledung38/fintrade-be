import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import BigNumber from 'bignumber.js';
import { ExchangeEnvironmentEnum, ExecutionModeEnum } from 'src/constant/trading.enum';
import { CreateExchangeCredentialDto, UpdateCredentialRiskDto } from 'src/dto/execution-dto/exchange-credential.dto';
import { ExchangeCredential } from 'src/entities/exchange-credential.entity';
import { Repository } from 'typeorm';
import { BinanceFuturesExecutionAdapter, BinanceFuturesPositionItem } from './binance-futures.adapter';
import { BinanceLiveExecutionAdapter } from './binance-live.adapter';
import { CredentialCryptoService } from './credential-crypto.service';
import {
  BinanceLiveBalanceItem,
  DecryptedExchangeCredential,
  SanitizedExchangeCredential,
  VerifyCredentialResult,
} from './execution.interface';

@Injectable()
export class ExchangeCredentialService {
  private readonly LIVE_BALANCE_CACHE_TTL_MS = 10_000;
  private readonly balanceCache = new Map<
    number,
    {
      expiresAt: number;
      data: {
        credentialId: number;
        environment: ExchangeEnvironmentEnum;
        balances: BinanceLiveBalanceItem[];
        fetchedAt: string;
      };
    }
  >();
  private readonly inFlightBalanceFetches = new Map<
    number,
    Promise<{
      credentialId: number;
      environment: ExchangeEnvironmentEnum;
      balances: BinanceLiveBalanceItem[];
      fetchedAt: string;
    }>
  >();

  constructor(
    @InjectRepository(ExchangeCredential)
    private readonly credentialRepo: Repository<ExchangeCredential>,
    private readonly cryptoService: CredentialCryptoService,
    private readonly binanceLiveAdapter: BinanceLiveExecutionAdapter,
    @Optional() private readonly binanceFuturesAdapter?: BinanceFuturesExecutionAdapter,
  ) {}

  /**
   * Loại bỏ hoàn toàn ciphertext trước khi trả về client
   */
  sanitize(entity: ExchangeCredential): SanitizedExchangeCredential {
    return {
      id: entity.id,
      userId: entity.userId,
      label: entity.label,
      exchange: entity.exchange,
      environment: entity.environment,
      apiKeyMasked: entity.apiKeyMasked,
      isActive: entity.isActive,
      maxOrderNotionalUsdt: entity.maxOrderNotionalUsdt,
      killSwitchEnabled: entity.killSwitchEnabled,
      lastVerifiedAt: entity.lastVerifiedAt ? entity.lastVerifiedAt.toISOString() : null,
      createdAt: entity.createdAt.toISOString(),
      updatedAt: entity.updatedAt.toISOString(),
    };
  }

  async createCredential(userId: number, dto: CreateExchangeCredentialDto): Promise<SanitizedExchangeCredential> {
    const apiKey = dto.apiKey.trim();
    const apiSecret = dto.apiSecret.trim();
    if (apiKey.length < 8 || apiSecret.length < 8) {
      throw new BadRequestException('API Key và API Secret không hợp lệ');
    }

    const maxNotional = dto.maxOrderNotionalUsdt ? new BigNumber(dto.maxOrderNotionalUsdt).toFixed(8) : '1000.00000000';
    if (new BigNumber(maxNotional).isLessThanOrEqualTo(0)) {
      throw new BadRequestException('Hạn mức lệnh tối đa phải lớn hơn 0');
    }

    const entity = this.credentialRepo.create({
      userId,
      label: dto.label.trim(),
      exchange: 'BINANCE',
      environment: dto.environment,
      apiKeyMasked: this.cryptoService.maskApiKey(apiKey),
      apiKeyEncrypted: this.cryptoService.encrypt(apiKey),
      apiSecretEncrypted: this.cryptoService.encrypt(apiSecret),
      isActive: true,
      maxOrderNotionalUsdt: maxNotional,
      killSwitchEnabled: false,
      lastVerifiedAt: null,
    });

    const saved = await this.credentialRepo.save(entity);
    return this.sanitize(saved);
  }

  async listUserCredentials(userId: number): Promise<SanitizedExchangeCredential[]> {
    const list = await this.credentialRepo.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
    return list.map((c) => this.sanitize(c));
  }

  async updateRiskControls(
    userId: number,
    credentialId: number,
    dto: UpdateCredentialRiskDto,
  ): Promise<SanitizedExchangeCredential> {
    const cred = await this.credentialRepo.findOne({
      where: { id: credentialId, userId },
    });
    if (!cred) {
      throw new NotFoundException('Không tìm thấy Exchange API Key');
    }

    if (dto.label !== undefined) {
      cred.label = dto.label.trim();
    }
    if (dto.maxOrderNotionalUsdt !== undefined) {
      const bn = new BigNumber(dto.maxOrderNotionalUsdt);
      if (!bn.isFinite() || bn.isLessThanOrEqualTo(0)) {
        throw new BadRequestException('Hạn mức lệnh tối đa phải lớn hơn 0');
      }
      cred.maxOrderNotionalUsdt = bn.toFixed(8);
    }
    if (dto.killSwitchEnabled !== undefined) {
      cred.killSwitchEnabled = dto.killSwitchEnabled;
    }
    if (dto.isActive !== undefined) {
      cred.isActive = dto.isActive;
    }

    const saved = await this.credentialRepo.save(cred);
    return this.sanitize(saved);
  }

  async deleteCredential(userId: number, credentialId: number): Promise<void> {
    const cred = await this.credentialRepo.findOne({
      where: { id: credentialId, userId },
    });
    if (!cred) {
      throw new NotFoundException('Không tìm thấy Exchange API Key');
    }
    await this.credentialRepo.delete({ id: cred.id });
    this.balanceCache.delete(cred.id);
  }

  /**
   * Giải mã nội bộ phục vụ BinanceLiveExecutionAdapter (KHÔNG BAO GIỜ expose qua REST API)
   */
  async getDecryptedCredential(
    userId: number,
    credentialId: number,
    expectedMode?: ExecutionModeEnum,
  ): Promise<DecryptedExchangeCredential> {
    const cred = await this.credentialRepo.findOne({
      where: { id: credentialId, userId },
    });
    if (!cred) {
      throw new NotFoundException(`Không tìm thấy Exchange API Key #${credentialId}`);
    }

    if (expectedMode && expectedMode !== ExecutionModeEnum.PAPER) {
      const requiredEnv =
        expectedMode === ExecutionModeEnum.BINANCE_LIVE
          ? ExchangeEnvironmentEnum.LIVE
          : ExchangeEnvironmentEnum.TESTNET;
      if (cred.environment !== requiredEnv) {
        throw new BadRequestException(
          `API Key "${cred.label}" thuộc môi trường ${cred.environment}, không thể dùng cho chế độ ${expectedMode}`,
        );
      }
    }

    return {
      id: cred.id,
      userId: cred.userId,
      label: cred.label,
      exchange: cred.exchange,
      environment: cred.environment,
      apiKey: this.cryptoService.decrypt(cred.apiKeyEncrypted),
      apiSecret: this.cryptoService.decrypt(cred.apiSecretEncrypted),
      isActive: cred.isActive,
      maxOrderNotionalUsdt: cred.maxOrderNotionalUsdt,
      killSwitchEnabled: cred.killSwitchEnabled,
    };
  }

  async verifyCredential(userId: number, credentialId: number): Promise<VerifyCredentialResult> {
    const decrypted = await this.getDecryptedCredential(userId, credentialId);
    let accountInfo: {
      canTrade: boolean;
      accountType: string;
      balances: BinanceLiveBalanceItem[];
    };
    try {
      accountInfo = await this.binanceLiveAdapter.verifyAccountAndBalances(decrypted);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể xác minh API Key với Binance';
      throw new BadRequestException(`Xác minh API Key (${decrypted.environment}) thất bại: ${msg}`);
    }

    const verifiedAt = new Date();
    await this.credentialRepo.update({ id: credentialId }, { lastVerifiedAt: verifiedAt });

    // Cập nhật luôn RAM cache số dư cho Live Wallet View (tránh gọi trùng GET /api/v3/account)
    this.balanceCache.set(credentialId, {
      expiresAt: Date.now() + this.LIVE_BALANCE_CACHE_TTL_MS,
      data: {
        credentialId,
        environment: decrypted.environment,
        balances: accountInfo.balances,
        fetchedAt: verifiedAt.toISOString(),
      },
    });

    return {
      credentialId,
      environment: decrypted.environment,
      canTrade: accountInfo.canTrade,
      accountType: accountInfo.accountType,
      balances: accountInfo.balances,
      verifiedAt: verifiedAt.toISOString(),
    };
  }

  async getLiveBalances(
    userId: number,
    credentialId: number,
    forceRefresh = false,
  ): Promise<{
    credentialId: number;
    environment: ExchangeEnvironmentEnum;
    balances: BinanceLiveBalanceItem[];
    fetchedAt: string;
    cached: boolean;
  }> {
    // Luôn xác thực quyền sở hữu credential trước khi trả cache
    const decrypted = await this.getDecryptedCredential(userId, credentialId);

    if (!forceRefresh) {
      const cached = this.balanceCache.get(credentialId);
      if (cached && cached.expiresAt > Date.now()) {
        return { ...cached.data, cached: true };
      }
    }

    const pending = this.inFlightBalanceFetches.get(credentialId);
    if (pending) {
      const result = await pending;
      return { ...result, cached: false };
    }

    const fetchPromise = (async () => {
      try {
        const info = await this.binanceLiveAdapter.verifyAccountAndBalances(decrypted);
        const payload = {
          credentialId,
          environment: decrypted.environment,
          balances: info.balances,
          fetchedAt: new Date().toISOString(),
        };
        this.balanceCache.set(credentialId, {
          expiresAt: Date.now() + this.LIVE_BALANCE_CACHE_TTL_MS,
          data: payload,
        });
        return payload;
      } finally {
        this.inFlightBalanceFetches.delete(credentialId);
      }
    })();

    this.inFlightBalanceFetches.set(credentialId, fetchPromise);
    const fresh = await fetchPromise;
    return { ...fresh, cached: false };
  }

  /**
   * Lấy số dư & vị thế USDT-M Futures thật từ Binance (/fapi/v2/balance & /fapi/v2/positionRisk)
   */
  async getLiveFuturesAccount(
    userId: number,
    credentialId: number,
  ): Promise<{
    credentialId: number;
    environment: ExchangeEnvironmentEnum;
    balances: BinanceLiveBalanceItem[];
    positions: BinanceFuturesPositionItem[];
    fetchedAt: string;
  }> {
    if (!this.binanceFuturesAdapter) {
      throw new BadRequestException('Binance Futures Adapter chưa được kích hoạt');
    }
    const decrypted = await this.getDecryptedCredential(userId, credentialId);
    try {
      const [balances, positions] = await Promise.all([
        this.binanceFuturesAdapter.fetchFuturesBalances(decrypted),
        this.binanceFuturesAdapter.fetchFuturesPositions(decrypted),
      ]);
      return {
        credentialId,
        environment: decrypted.environment,
        balances,
        positions,
        fetchedAt: new Date().toISOString(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể đọc tài khoản Futures từ Binance';
      throw new BadRequestException(`Đọc tài khoản Binance Futures (${decrypted.environment}) thất bại: ${msg}`);
    }
  }
}
