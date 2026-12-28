import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import { BalanceTypeEnum, CurrencyEnum, LedgerDirectionEnum, LedgerReferenceTypeEnum } from 'src/constant/trading.enum';
import { AuditAccountResponse } from 'src/dto/account-dto/audit-account.dto';
import { DepositFaucetDto } from 'src/dto/account-dto/deposit-faucet.dto';
import { AccountBalanceItemResponse, GetBalancesResponse } from 'src/dto/account-dto/get-balances.dto';
import { GetLedgerDto } from 'src/dto/account-dto/get-ledger.dto';
import { PageDto, PageMetaDto } from 'src/dto/paginate.dto';
import { Account } from 'src/entities/account.entity';
import { LedgerEntry } from 'src/entities/ledger-entry.entity';
import { DataSource, EntityManager } from 'typeorm';

// Helper tạo UUID v4 đơn giản hoặc dùng crypto native
import { randomUUID } from 'crypto';

@Injectable()
export class AccountService {
  private static readonly CURRENCY_REGEX = /^[A-Z0-9]{2,20}$/;

  constructor(private readonly dataSource: DataSource) {}

  /**
   * Chuẩn hóa và xác thực mã tài sản đa coin (VD: USDT, BTC, ZEC, 1000PEPE)
   */
  normalizeCurrency(currency: string): string {
    const normalized = (currency || '').trim().toUpperCase();
    if (!AccountService.CURRENCY_REGEX.test(normalized)) {
      throw new BadRequestException(
        `Mã tài sản không hợp lệ: "${currency}". Chỉ chấp nhận 2-20 ký tự chữ/số viết hoa.`,
      );
    }
    return normalized;
  }

  /**
   * Lấy hoặc tự động khởi tạo ví tài sản (0.00000000) an toàn dưới concurrency.
   * Sử dụng INSERT ... ON CONFLICT DO NOTHING (orIgnore) tránh race condition làm abort PG transaction.
   */
  async getOrCreateAccount(userId: number, currency: string, manager: EntityManager): Promise<Account> {
    const normalizedCurrency = this.normalizeCurrency(currency);

    let account = await manager.findOne(Account, {
      where: { userId, currency: normalizedCurrency },
    });

    if (!account) {
      await manager
        .createQueryBuilder()
        .insert()
        .into(Account)
        .values({
          userId,
          currency: normalizedCurrency,
          availableBalance: '0.00000000',
          lockedBalance: '0.00000000',
        })
        .orIgnore()
        .execute();

      account = await manager.findOne(Account, {
        where: { userId, currency: normalizedCurrency },
      });

      if (!account) {
        account = manager.create(Account, {
          userId,
          currency: normalizedCurrency,
          availableBalance: '0.00000000',
          lockedBalance: '0.00000000',
        });
        account = await manager.save(Account, account);
      }
    }

    return account;
  }

  /**
   * Lấy danh sách số dư tất cả các loại tiền của người dùng
   */
  async getBalances(userId: number): Promise<GetBalancesResponse> {
    const currencies = Object.values(CurrencyEnum);

    // Đảm bảo user luôn có sẵn tài khoản cho các đồng tiền chính
    await this.dataSource.transaction(async (manager) => {
      for (const cur of currencies) {
        await this.getOrCreateAccount(userId, cur, manager);
      }
    });

    const accounts = await this.dataSource.getRepository(Account).find({
      where: { userId },
      order: { currency: 'ASC' },
    });

    const balances: AccountBalanceItemResponse[] = accounts.map((acc) => {
      const total = new BigNumber(acc.availableBalance).plus(acc.lockedBalance).toFixed(8);

      return {
        id: acc.id,
        currency: acc.currency,
        availableBalance: acc.availableBalance,
        lockedBalance: acc.lockedBalance,
        totalBalance: total,
        updatedAt: acc.updatedAt,
      };
    });

    return { balances };
  }

  /**
   * Nạp tiền trải nghiệm sandbox (Faucet / Deposit)
   * Sử dụng Pessimistic Lock (SELECT FOR UPDATE) để chống Race Condition
   */
  async faucet(userId: number, dto: DepositFaucetDto): Promise<{ account: Account; ledgerEntry: LedgerEntry }> {
    const currency = this.normalizeCurrency(dto.currency);
    const depositAmount = new BigNumber(dto.amount);
    if (!depositAmount.isGreaterThan(0)) {
      throw new BadRequestException('Số tiền nạp phải lớn hơn 0');
    }

    const txId = randomUUID();

    return await this.dataSource.transaction(async (manager) => {
      // 1. Đảm bảo account tồn tại (tự mở ví 0.00000000 nếu coin mới)
      await this.getOrCreateAccount(userId, currency, manager);

      // 2. Lock bản ghi account bằng Pessimistic Write Lock (SELECT ... FOR UPDATE)
      const account = await manager
        .createQueryBuilder(Account, 'acc')
        .setLock('pessimistic_write')
        .where('acc.user_id = :userId AND acc.currency = :currency', {
          userId,
          currency,
        })
        .getOne();

      if (!account) {
        throw new NotFoundException('Không tìm thấy tài khoản');
      }

      // 3. Tính toán số dư mới bằng BigNumber (chống lỗi IEEE 754 float)
      const newAvailable = new BigNumber(account.availableBalance).plus(depositAmount).toFixed(8);

      account.availableBalance = newAvailable;
      await manager.save(Account, account);

      // 4. Ghi bản ghi sổ cái kép (Double-Entry Ledger)
      const ledgerEntry = manager.create(LedgerEntry, {
        accountId: account.id,
        transactionId: txId,
        referenceId: txId,
        referenceType: LedgerReferenceTypeEnum.FAUCET,
        balanceType: BalanceTypeEnum.AVAILABLE,
        direction: LedgerDirectionEnum.CREDIT,
        amount: depositAmount.toFixed(8),
        balanceAfter: newAvailable,
        note: `Sandbox faucet deposit ${depositAmount.toFixed(8)} ${currency}`,
      });

      await manager.save(LedgerEntry, ledgerEntry);

      return { account, ledgerEntry };
    });
  }

  /**
   * Khóa số dư khi đặt lệnh (Lock Balance)
   * Chuyển tiền từ available_balance sang locked_balance
   */
  async lockBalance(
    userId: number,
    currency: string,
    amount: string,
    referenceId: string,
    transactionId?: string,
    externalManager?: EntityManager,
  ): Promise<{ account: Account; ledgerEntries: LedgerEntry[] }> {
    const normalizedCurrency = this.normalizeCurrency(currency);
    const lockAmount = new BigNumber(amount);
    if (!lockAmount.isGreaterThan(0)) {
      throw new BadRequestException('Số tiền khóa phải lớn hơn 0');
    }

    const txId = transactionId || randomUUID();

    const executeLock = async (manager: EntityManager) => {
      // 1. Lock bản ghi account với SELECT FOR UPDATE
      const account = await manager
        .createQueryBuilder(Account, 'acc')
        .setLock('pessimistic_write')
        .where('acc.user_id = :userId AND acc.currency = :currency', {
          userId,
          currency: normalizedCurrency,
        })
        .getOne();

      if (!account) {
        throw new NotFoundException(`Không tìm thấy tài khoản cho đồng ${normalizedCurrency}`);
      }

      const currentAvailable = new BigNumber(account.availableBalance);
      if (currentAvailable.isLessThan(lockAmount)) {
        throw new BadRequestException(
          `Số dư khả dụng không đủ: Cần ${lockAmount.toFixed(8)} ${normalizedCurrency}, hiện có ${currentAvailable.toFixed(8)} ${normalizedCurrency}`,
        );
      }

      // 2. Chuyển tiền giữa 2 trạng thái
      const newAvailable = currentAvailable.minus(lockAmount).toFixed(8);
      const newLocked = new BigNumber(account.lockedBalance).plus(lockAmount).toFixed(8);

      account.availableBalance = newAvailable;
      account.lockedBalance = newLocked;
      await manager.save(Account, account);

      // 3. Ghi 2 bản ghi Ledger tương ứng (Cân đối Nợ/Có)
      const debitEntry = manager.create(LedgerEntry, {
        accountId: account.id,
        transactionId: txId,
        referenceId,
        referenceType: LedgerReferenceTypeEnum.ORDER_LOCK,
        balanceType: BalanceTypeEnum.AVAILABLE,
        direction: LedgerDirectionEnum.DEBIT,
        amount: lockAmount.toFixed(8),
        balanceAfter: newAvailable,
        note: `Lock balance for order ${referenceId}`,
      });

      const creditEntry = manager.create(LedgerEntry, {
        accountId: account.id,
        transactionId: txId,
        referenceId,
        referenceType: LedgerReferenceTypeEnum.ORDER_LOCK,
        balanceType: BalanceTypeEnum.LOCKED,
        direction: LedgerDirectionEnum.CREDIT,
        amount: lockAmount.toFixed(8),
        balanceAfter: newLocked,
        note: `Credit locked balance for order ${referenceId}`,
      });

      await manager.save(LedgerEntry, [debitEntry, creditEntry]);

      return { account, ledgerEntries: [debitEntry, creditEntry] };
    };

    if (externalManager) {
      return await executeLock(externalManager);
    } else {
      return await this.dataSource.transaction(executeLock);
    }
  }

  /**
   * Mở khóa số dư khi hủy lệnh (Unlock Balance)
   * Chuyển tiền từ locked_balance về available_balance
   */
  async unlockBalance(
    userId: number,
    currency: string,
    amount: string,
    referenceId: string,
    transactionId?: string,
    externalManager?: EntityManager,
  ): Promise<{ account: Account; ledgerEntries: LedgerEntry[] }> {
    const normalizedCurrency = this.normalizeCurrency(currency);
    const unlockAmount = new BigNumber(amount);
    if (!unlockAmount.isGreaterThan(0)) {
      throw new BadRequestException('Số tiền mở khóa phải lớn hơn 0');
    }

    const txId = transactionId || randomUUID();

    const executeUnlock = async (manager: EntityManager) => {
      const account = await manager
        .createQueryBuilder(Account, 'acc')
        .setLock('pessimistic_write')
        .where('acc.user_id = :userId AND acc.currency = :currency', {
          userId,
          currency: normalizedCurrency,
        })
        .getOne();

      if (!account) {
        throw new NotFoundException(`Không tìm thấy tài khoản cho đồng ${normalizedCurrency}`);
      }

      const currentLocked = new BigNumber(account.lockedBalance);
      if (currentLocked.isLessThan(unlockAmount)) {
        throw new BadRequestException(
          `Số dư đang khóa không đủ để mở khóa: Cần ${unlockAmount.toFixed(8)}, hiện có ${currentLocked.toFixed(8)}`,
        );
      }

      const newLocked = currentLocked.minus(unlockAmount).toFixed(8);
      const newAvailable = new BigNumber(account.availableBalance).plus(unlockAmount).toFixed(8);

      account.lockedBalance = newLocked;
      account.availableBalance = newAvailable;
      await manager.save(Account, account);

      const debitLocked = manager.create(LedgerEntry, {
        accountId: account.id,
        transactionId: txId,
        referenceId,
        referenceType: LedgerReferenceTypeEnum.ORDER_UNLOCK,
        balanceType: BalanceTypeEnum.LOCKED,
        direction: LedgerDirectionEnum.DEBIT,
        amount: unlockAmount.toFixed(8),
        balanceAfter: newLocked,
        note: `Unlock balance from cancelled order ${referenceId}`,
      });

      const creditAvailable = manager.create(LedgerEntry, {
        accountId: account.id,
        transactionId: txId,
        referenceId,
        referenceType: LedgerReferenceTypeEnum.ORDER_UNLOCK,
        balanceType: BalanceTypeEnum.AVAILABLE,
        direction: LedgerDirectionEnum.CREDIT,
        amount: unlockAmount.toFixed(8),
        balanceAfter: newAvailable,
        note: `Credit back to available balance from cancelled order ${referenceId}`,
      });

      await manager.save(LedgerEntry, [debitLocked, creditAvailable]);

      return { account, ledgerEntries: [debitLocked, creditAvailable] };
    };

    if (externalManager) {
      return await executeUnlock(externalManager);
    } else {
      return await this.dataSource.transaction(executeUnlock);
    }
  }

  /**
   * Thanh toán cấn trừ khi khớp lệnh (Trade Settlement)
   * Trừ tiền ký quỹ (locked) và cộng tiền nhận được (available)
   */
  async settleTrade(
    userId: number,
    spendCurrency: string,
    spendAmount: string,
    receiveCurrency: string,
    receiveAmount: string,
    referenceId: string,
    transactionId?: string,
    externalManager?: EntityManager,
  ): Promise<void> {
    const normalizedSpend = this.normalizeCurrency(spendCurrency);
    const normalizedReceive = this.normalizeCurrency(receiveCurrency);
    const txId = transactionId || randomUUID();
    const spendBN = new BigNumber(spendAmount);
    const receiveBN = new BigNumber(receiveAmount);

    const executeSettle = async (manager: EntityManager) => {
      // 1. Trừ tiền đang khóa (spendCurrency)
      const spendAccount = await manager
        .createQueryBuilder(Account, 'acc')
        .setLock('pessimistic_write')
        .where('acc.user_id = :userId AND acc.currency = :currency', {
          userId,
          currency: normalizedSpend,
        })
        .getOne();

      if (!spendAccount) {
        throw new NotFoundException(`Không tìm thấy tài khoản chi trả ${normalizedSpend}`);
      }

      const newSpendLocked = new BigNumber(spendAccount.lockedBalance).minus(spendBN).toFixed(8);

      spendAccount.lockedBalance = newSpendLocked;
      await manager.save(Account, spendAccount);

      const spendLedger = manager.create(LedgerEntry, {
        accountId: spendAccount.id,
        transactionId: txId,
        referenceId,
        referenceType: LedgerReferenceTypeEnum.TRADE_SETTLEMENT,
        balanceType: BalanceTypeEnum.LOCKED,
        direction: LedgerDirectionEnum.DEBIT,
        amount: spendBN.toFixed(8),
        balanceAfter: newSpendLocked,
        note: `Settle trade ${referenceId}: spent ${spendBN.toFixed(8)} ${normalizedSpend}`,
      });

      // 2. Cộng tiền nhận được vào available (receiveCurrency) - tự mở ví nếu là coin mới
      const receiveAccount = await this.getOrCreateAccount(userId, normalizedReceive, manager);

      const lockedReceiveAccount = await manager
        .createQueryBuilder(Account, 'acc')
        .setLock('pessimistic_write')
        .where('acc.id = :id', { id: receiveAccount.id })
        .getOne();

      const newReceiveAvailable = new BigNumber(lockedReceiveAccount.availableBalance).plus(receiveBN).toFixed(8);

      lockedReceiveAccount.availableBalance = newReceiveAvailable;
      await manager.save(Account, lockedReceiveAccount);

      const receiveLedger = manager.create(LedgerEntry, {
        accountId: lockedReceiveAccount.id,
        transactionId: txId,
        referenceId,
        referenceType: LedgerReferenceTypeEnum.TRADE_SETTLEMENT,
        balanceType: BalanceTypeEnum.AVAILABLE,
        direction: LedgerDirectionEnum.CREDIT,
        amount: receiveBN.toFixed(8),
        balanceAfter: newReceiveAvailable,
        note: `Settle trade ${referenceId}: received ${receiveBN.toFixed(8)} ${normalizedReceive}`,
      });

      await manager.save(LedgerEntry, [spendLedger, receiveLedger]);
    };

    if (externalManager) {
      await executeSettle(externalManager);
    } else {
      await this.dataSource.transaction(executeSettle);
    }
  }

  /**
   * Tính toán kiểm toán toàn vẹn sổ cái (Self-Audit Algorithm)
   * Chứng minh tính nhất quán số dư 100% không lệch xu nào
   */
  async auditAccount(userId: number, currency: string): Promise<AuditAccountResponse> {
    const normalizedCurrency = this.normalizeCurrency(currency);
    const account = await this.dataSource.getRepository(Account).findOne({
      where: { userId, currency: normalizedCurrency },
    });

    if (!account) {
      throw new NotFoundException('Không tìm thấy tài khoản');
    }

    // Query tổng CREDIT và DEBIT từ bảng ledger_entries
    const ledgerStats = await this.dataSource
      .getRepository(LedgerEntry)
      .createQueryBuilder('le')
      .select('le.balance_type', 'balanceType')
      .addSelect('le.direction', 'direction')
      .addSelect('SUM(le.amount)', 'totalAmount')
      .addSelect('COUNT(le.id)', 'entryCount')
      .where('le.account_id = :accountId', { accountId: account.id })
      .groupBy('le.balance_type')
      .addGroupBy('le.direction')
      .getRawMany();

    let calcAvailable = new BigNumber(0);
    let calcLocked = new BigNumber(0);
    let totalCount = 0;

    for (const stat of ledgerStats) {
      const amount = new BigNumber(stat.totalAmount || 0);
      const count = Number(stat.entryCount || 0);
      totalCount += count;

      if (stat.balanceType === BalanceTypeEnum.AVAILABLE) {
        if (stat.direction === LedgerDirectionEnum.CREDIT) {
          calcAvailable = calcAvailable.plus(amount);
        } else {
          calcAvailable = calcAvailable.minus(amount);
        }
      } else if (stat.balanceType === BalanceTypeEnum.LOCKED) {
        if (stat.direction === LedgerDirectionEnum.CREDIT) {
          calcLocked = calcLocked.plus(amount);
        } else {
          calcLocked = calcLocked.minus(amount);
        }
      }
    }

    const storedAvailable = new BigNumber(account.availableBalance);
    const storedLocked = new BigNumber(account.lockedBalance);

    const diffAvailable = storedAvailable.minus(calcAvailable);
    const diffLocked = storedLocked.minus(calcLocked);

    const isConsistent = diffAvailable.isZero() && diffLocked.isZero();

    return {
      accountId: account.id,
      userId,
      currency: normalizedCurrency,
      isConsistent,
      storedAvailableBalance: storedAvailable.toFixed(8),
      calculatedAvailableFromLedger: calcAvailable.toFixed(8),
      diffAvailable: diffAvailable.toFixed(8),
      storedLockedBalance: storedLocked.toFixed(8),
      calculatedLockedFromLedger: calcLocked.toFixed(8),
      diffLocked: diffLocked.toFixed(8),
      totalLedgerEntriesCount: totalCount,
      auditedAt: new Date(),
    };
  }

  /**
   * Lấy lịch sử sổ cái (Ledger Entries) phân trang
   */
  async getLedgerHistory(userId: number, query: GetLedgerDto): Promise<PageDto<LedgerEntry>> {
    const qb = this.dataSource
      .getRepository(LedgerEntry)
      .createQueryBuilder('le')
      .innerJoin('le.account', 'acc')
      .where('acc.user_id = :userId', { userId });

    if (query.currency) {
      qb.andWhere('acc.currency = :currency', {
        currency: this.normalizeCurrency(query.currency),
      });
    }
    if (query.balanceType) {
      qb.andWhere('le.balance_type = :balanceType', {
        balanceType: query.balanceType,
      });
    }
    if (query.direction) {
      qb.andWhere('le.direction = :direction', { direction: query.direction });
    }
    if (query.referenceType) {
      qb.andWhere('le.reference_type = :referenceType', {
        referenceType: query.referenceType,
      });
    }

    qb.orderBy('le.createdAt', query.sortBy || 'DESC')
      .skip(query.skip)
      .take(query.take);

    const [data, itemCount] = await qb.getManyAndCount();
    const pageMeta = new PageMetaDto({ pageOptionsDto: query, itemCount });

    return new PageDto(data, pageMeta);
  }

  /**
   * Khóa ký quỹ USDT-M Isolated Margin + trừ phí taker khi mở/tăng vị thế Paper Futures.
   * Giữ nguyên 100% tính toàn vẹn sổ cái kép (Double-Entry Ledger).
   */
  async lockFuturesMargin(
    userId: number,
    marginUsdt: string,
    feeUsdt: string,
    referenceId: string,
    transactionId?: string,
    externalManager?: EntityManager,
  ): Promise<void> {
    const marginBN = new BigNumber(marginUsdt);
    const feeBN = new BigNumber(feeUsdt);
    if (!marginBN.isFinite() || marginBN.isLessThanOrEqualTo(0)) {
      throw new BadRequestException('Số tiền ký quỹ Futures phải lớn hơn 0');
    }
    if (!feeBN.isFinite() || feeBN.isLessThan(0)) {
      throw new BadRequestException('Phí giao dịch Futures không hợp lệ');
    }

    const totalRequiredBN = marginBN.plus(feeBN);
    const txId = transactionId || randomUUID();

    const execute = async (manager: EntityManager) => {
      const usdtAccount = await this.getOrCreateAccount(userId, 'USDT', manager);
      const lockedAcc = await manager
        .createQueryBuilder(Account, 'acc')
        .setLock('pessimistic_write')
        .where('acc.id = :id', { id: usdtAccount.id })
        .getOne();

      if (!lockedAcc) {
        throw new NotFoundException('Không tìm thấy tài khoản USDT');
      }

      const curAvail = new BigNumber(lockedAcc.availableBalance);
      if (curAvail.isLessThan(totalRequiredBN)) {
        throw new BadRequestException(
          `Số dư USDT khả dụng không đủ ký quỹ Futures: cần ${totalRequiredBN.toFixed(8)}, hiện có ${curAvail.toFixed(8)}`,
        );
      }

      const afterMarginAvail = curAvail.minus(marginBN);
      const afterMarginLocked = new BigNumber(lockedAcc.lockedBalance).plus(marginBN);
      const finalAvail = afterMarginAvail.minus(feeBN);

      lockedAcc.availableBalance = finalAvail.toFixed(8);
      lockedAcc.lockedBalance = afterMarginLocked.toFixed(8);
      await manager.save(Account, lockedAcc);

      const entries: LedgerEntry[] = [
        manager.create(LedgerEntry, {
          accountId: lockedAcc.id,
          transactionId: txId,
          referenceId,
          referenceType: LedgerReferenceTypeEnum.MARGIN_LOCK,
          balanceType: BalanceTypeEnum.AVAILABLE,
          direction: LedgerDirectionEnum.DEBIT,
          amount: marginBN.toFixed(8),
          balanceAfter: afterMarginAvail.toFixed(8),
          note: `Lock Futures isolated margin ${marginBN.toFixed(8)} USDT (${referenceId})`,
        }),
        manager.create(LedgerEntry, {
          accountId: lockedAcc.id,
          transactionId: txId,
          referenceId,
          referenceType: LedgerReferenceTypeEnum.MARGIN_LOCK,
          balanceType: BalanceTypeEnum.LOCKED,
          direction: LedgerDirectionEnum.CREDIT,
          amount: marginBN.toFixed(8),
          balanceAfter: afterMarginLocked.toFixed(8),
          note: `Credit Futures isolated margin ${marginBN.toFixed(8)} USDT (${referenceId})`,
        }),
      ];

      if (feeBN.isGreaterThan(0)) {
        entries.push(
          manager.create(LedgerEntry, {
            accountId: lockedAcc.id,
            transactionId: txId,
            referenceId,
            referenceType: LedgerReferenceTypeEnum.TRADING_FEE,
            balanceType: BalanceTypeEnum.AVAILABLE,
            direction: LedgerDirectionEnum.DEBIT,
            amount: feeBN.toFixed(8),
            balanceAfter: finalAvail.toFixed(8),
            note: `Futures taker fee ${feeBN.toFixed(8)} USDT (${referenceId})`,
          }),
        );
      }

      await manager.save(LedgerEntry, entries);
    };

    if (externalManager) {
      await execute(externalManager);
    } else {
      await this.dataSource.transaction(execute);
    }
  }

  /**
   * Quyết toán đóng/giảm/thanh lý vị thế Paper Futures Isolated Margin:
   * - Giải phóng `releasedMarginUsdt` từ LOCKED.
   * - Nếu là LIQUIDATION: tịch thu toàn bộ `releasedMarginUsdt` (lỗ tối đa = ký quỹ cô lập, không âm ví USDT).
   * - Nếu đóng bình thường: hoàn `releasedMarginUsdt` về AVAILABLE, cộng/trừ `realizedPnlUsdt` & `feeUsdt` (kẹp không âm).
   */
  async settleFuturesClose(
    userId: number,
    releasedMarginUsdt: string,
    realizedPnlUsdt: string,
    feeUsdt: string,
    referenceId: string,
    isLiquidation = false,
    transactionId?: string,
    externalManager?: EntityManager,
  ): Promise<{ actualRealizedPnl: string }> {
    const releasedBN = new BigNumber(releasedMarginUsdt);
    const rawPnlBN = new BigNumber(realizedPnlUsdt);
    const feeBN = new BigNumber(feeUsdt);
    const txId = transactionId || randomUUID();

    let actualRealizedPnl = rawPnlBN.toFixed(8);

    const execute = async (manager: EntityManager) => {
      const usdtAccount = await this.getOrCreateAccount(userId, 'USDT', manager);
      const lockedAcc = await manager
        .createQueryBuilder(Account, 'acc')
        .setLock('pessimistic_write')
        .where('acc.id = :id', { id: usdtAccount.id })
        .getOne();

      if (!lockedAcc) {
        throw new NotFoundException('Không tìm thấy tài khoản USDT');
      }

      const curLocked = new BigNumber(lockedAcc.lockedBalance);
      const effectiveRelease = BigNumber.min(curLocked, BigNumber.max(releasedBN, 0));
      let runningLocked = curLocked;
      let runningAvail = new BigNumber(lockedAcc.availableBalance);
      const entries: LedgerEntry[] = [];

      if (isLiquidation) {
        if (effectiveRelease.isGreaterThan(0)) {
          runningLocked = runningLocked.minus(effectiveRelease);
          entries.push(
            manager.create(LedgerEntry, {
              accountId: lockedAcc.id,
              transactionId: txId,
              referenceId,
              referenceType: LedgerReferenceTypeEnum.LIQUIDATION,
              balanceType: BalanceTypeEnum.LOCKED,
              direction: LedgerDirectionEnum.DEBIT,
              amount: effectiveRelease.toFixed(8),
              balanceAfter: runningLocked.toFixed(8),
              note: `Futures isolated liquidation forfeited ${effectiveRelease.toFixed(8)} USDT (${referenceId})`,
            }),
          );
        }
        actualRealizedPnl = effectiveRelease.negated().toFixed(8);
      } else {
        if (effectiveRelease.isGreaterThan(0)) {
          runningLocked = runningLocked.minus(effectiveRelease);
          entries.push(
            manager.create(LedgerEntry, {
              accountId: lockedAcc.id,
              transactionId: txId,
              referenceId,
              referenceType: LedgerReferenceTypeEnum.MARGIN_UNLOCK,
              balanceType: BalanceTypeEnum.LOCKED,
              direction: LedgerDirectionEnum.DEBIT,
              amount: effectiveRelease.toFixed(8),
              balanceAfter: runningLocked.toFixed(8),
              note: `Unlock Futures isolated margin ${effectiveRelease.toFixed(8)} USDT (${referenceId})`,
            }),
          );
          runningAvail = runningAvail.plus(effectiveRelease);
          entries.push(
            manager.create(LedgerEntry, {
              accountId: lockedAcc.id,
              transactionId: txId,
              referenceId,
              referenceType: LedgerReferenceTypeEnum.MARGIN_UNLOCK,
              balanceType: BalanceTypeEnum.AVAILABLE,
              direction: LedgerDirectionEnum.CREDIT,
              amount: effectiveRelease.toFixed(8),
              balanceAfter: runningAvail.toFixed(8),
              note: `Return Futures isolated margin ${effectiveRelease.toFixed(8)} USDT (${referenceId})`,
            }),
          );
        }

        // Kẹp lỗ tối đa trong Isolated mode = effectiveRelease để không âm ví USDT
        const clampedPnl = rawPnlBN.isLessThan(effectiveRelease.negated()) ? effectiveRelease.negated() : rawPnlBN;
        actualRealizedPnl = clampedPnl.toFixed(8);

        if (clampedPnl.isGreaterThan(0)) {
          runningAvail = runningAvail.plus(clampedPnl);
          entries.push(
            manager.create(LedgerEntry, {
              accountId: lockedAcc.id,
              transactionId: txId,
              referenceId,
              referenceType: LedgerReferenceTypeEnum.FUTURES_PNL_SETTLEMENT,
              balanceType: BalanceTypeEnum.AVAILABLE,
              direction: LedgerDirectionEnum.CREDIT,
              amount: clampedPnl.toFixed(8),
              balanceAfter: runningAvail.toFixed(8),
              note: `Futures realized profit +${clampedPnl.toFixed(8)} USDT (${referenceId})`,
            }),
          );
        } else if (clampedPnl.isLessThan(0)) {
          const lossAbs = BigNumber.min(runningAvail, clampedPnl.abs());
          if (lossAbs.isGreaterThan(0)) {
            runningAvail = runningAvail.minus(lossAbs);
            entries.push(
              manager.create(LedgerEntry, {
                accountId: lockedAcc.id,
                transactionId: txId,
                referenceId,
                referenceType: LedgerReferenceTypeEnum.FUTURES_PNL_SETTLEMENT,
                balanceType: BalanceTypeEnum.AVAILABLE,
                direction: LedgerDirectionEnum.DEBIT,
                amount: lossAbs.toFixed(8),
                balanceAfter: runningAvail.toFixed(8),
                note: `Futures realized loss -${lossAbs.toFixed(8)} USDT (${referenceId})`,
              }),
            );
          }
        }

        if (feeBN.isGreaterThan(0) && runningAvail.isGreaterThan(0)) {
          const effectiveFee = BigNumber.min(runningAvail, feeBN);
          runningAvail = runningAvail.minus(effectiveFee);
          entries.push(
            manager.create(LedgerEntry, {
              accountId: lockedAcc.id,
              transactionId: txId,
              referenceId,
              referenceType: LedgerReferenceTypeEnum.TRADING_FEE,
              balanceType: BalanceTypeEnum.AVAILABLE,
              direction: LedgerDirectionEnum.DEBIT,
              amount: effectiveFee.toFixed(8),
              balanceAfter: runningAvail.toFixed(8),
              note: `Futures close taker fee ${effectiveFee.toFixed(8)} USDT (${referenceId})`,
            }),
          );
        }
      }

      lockedAcc.lockedBalance = runningLocked.toFixed(8);
      lockedAcc.availableBalance = runningAvail.toFixed(8);
      await manager.save(Account, lockedAcc);
      if (entries.length > 0) {
        await manager.save(LedgerEntry, entries);
      }
    };

    if (externalManager) {
      await execute(externalManager);
    } else {
      await this.dataSource.transaction(execute);
    }

    return { actualRealizedPnl };
  }

  /**
   * Hạch toán Funding Rate định kỳ 8h cho vị thế Paper Futures vào ví USDT (CREDIT nếu nhận, DEBIT nếu trả).
   */
  async applyFuturesFunding(
    userId: number,
    signedFundingUsdt: string,
    referenceId: string,
    transactionId?: string,
    externalManager?: EntityManager,
  ): Promise<string> {
    const fundingBN = new BigNumber(signedFundingUsdt);
    if (!fundingBN.isFinite() || fundingBN.isZero()) {
      return '0.00000000';
    }
    const txId = transactionId || randomUUID();
    let appliedStr = '0.00000000';

    const execute = async (manager: EntityManager) => {
      const usdtAccount = await this.getOrCreateAccount(userId, 'USDT', manager);
      const lockedAcc = await manager
        .createQueryBuilder(Account, 'acc')
        .setLock('pessimistic_write')
        .where('acc.id = :id', { id: usdtAccount.id })
        .getOne();
      if (!lockedAcc) return;

      const curAvail = new BigNumber(lockedAcc.availableBalance);
      if (fundingBN.isGreaterThan(0)) {
        const nextAvail = curAvail.plus(fundingBN);
        lockedAcc.availableBalance = nextAvail.toFixed(8);
        await manager.save(Account, lockedAcc);
        await manager.save(
          LedgerEntry,
          manager.create(LedgerEntry, {
            accountId: lockedAcc.id,
            transactionId: txId,
            referenceId,
            referenceType: LedgerReferenceTypeEnum.FUNDING_FEE,
            balanceType: BalanceTypeEnum.AVAILABLE,
            direction: LedgerDirectionEnum.CREDIT,
            amount: fundingBN.toFixed(8),
            balanceAfter: nextAvail.toFixed(8),
            note: `Futures funding received +${fundingBN.toFixed(8)} USDT (${referenceId})`,
          }),
        );
        appliedStr = fundingBN.toFixed(8);
      } else {
        const debitAmt = BigNumber.min(curAvail, fundingBN.abs());
        if (debitAmt.isGreaterThan(0)) {
          const nextAvail = curAvail.minus(debitAmt);
          lockedAcc.availableBalance = nextAvail.toFixed(8);
          await manager.save(Account, lockedAcc);
          await manager.save(
            LedgerEntry,
            manager.create(LedgerEntry, {
              accountId: lockedAcc.id,
              transactionId: txId,
              referenceId,
              referenceType: LedgerReferenceTypeEnum.FUNDING_FEE,
              balanceType: BalanceTypeEnum.AVAILABLE,
              direction: LedgerDirectionEnum.DEBIT,
              amount: debitAmt.toFixed(8),
              balanceAfter: nextAvail.toFixed(8),
              note: `Futures funding paid -${debitAmt.toFixed(8)} USDT (${referenceId})`,
            }),
          );
          appliedStr = debitAmt.negated().toFixed(8);
        }
      }
    };

    if (externalManager) {
      await execute(externalManager);
    } else {
      await this.dataSource.transaction(execute);
    }

    return appliedStr;
  }
}
