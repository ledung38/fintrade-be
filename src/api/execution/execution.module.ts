import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MarketModule } from 'src/api/market/market.module';
import { ExchangeCredential } from 'src/entities/exchange-credential.entity';
import { BinanceFuturesExecutionAdapter } from './binance-futures.adapter';
import { BinanceLiveExecutionAdapter } from './binance-live.adapter';
import { CredentialCryptoService } from './credential-crypto.service';
import { ExchangeCredentialController } from './exchange-credential.controller';
import { ExchangeCredentialService } from './exchange-credential.service';

@Module({
  imports: [TypeOrmModule.forFeature([ExchangeCredential]), MarketModule],
  controllers: [ExchangeCredentialController],
  providers: [
    CredentialCryptoService,
    BinanceLiveExecutionAdapter,
    BinanceFuturesExecutionAdapter,
    ExchangeCredentialService,
  ],
  exports: [
    CredentialCryptoService,
    BinanceLiveExecutionAdapter,
    BinanceFuturesExecutionAdapter,
    ExchangeCredentialService,
  ],
})
export class ExecutionModule {}
