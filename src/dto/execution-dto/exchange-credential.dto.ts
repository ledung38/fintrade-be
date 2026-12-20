import { IsBoolean, IsNotEmpty, IsOptional, MaxLength } from 'class-validator';
import { ExchangeEnvironmentEnum } from 'src/constant/trading.enum';
import {
  IsSwaggerBoolean,
  IsSwaggerEnum,
  IsSwaggerFinancialDecimal,
  IsSwaggerString,
} from 'src/decorator/swagger.decorator';

export class CreateExchangeCredentialDto {
  @IsSwaggerString({
    default: 'Binance Spot Testnet #1',
    description: 'Tên gợi nhớ cho API Key',
  })
  @IsNotEmpty()
  @MaxLength(80)
  label: string;

  @IsSwaggerEnum({
    enum: ExchangeEnvironmentEnum,
    default: ExchangeEnvironmentEnum.TESTNET,
    description: 'Môi trường sàn: TESTNET (testnet.binance.vision) hoặc LIVE (api.binance.com - tiền thật)',
  })
  environment: ExchangeEnvironmentEnum;

  @IsSwaggerString({
    default: 'your-binance-api-key',
    description: 'Binance API Key (khuyến nghị TẮT quyền Withdraw)',
  })
  @IsNotEmpty()
  apiKey: string;

  @IsSwaggerString({
    default: 'your-binance-api-secret',
    description: 'Binance API Secret (sẽ được mã hóa AES-256-GCM và không bao giờ trả lại qua API)',
  })
  @IsNotEmpty()
  apiSecret: string;

  @IsSwaggerFinancialDecimal(
    {
      default: '1000.00000000',
      description: 'Hạn mức tối đa mỗi lệnh theo USDT (Pre-Trade Risk Guard)',
    },
    false,
  )
  @IsOptional()
  maxOrderNotionalUsdt?: string;
}

export class UpdateCredentialRiskDto {
  @IsSwaggerString(
    {
      default: 'Binance Spot Testnet #1',
      description: 'Cập nhật tên gợi nhớ',
    },
    false,
  )
  @IsOptional()
  @MaxLength(80)
  label?: string;

  @IsSwaggerFinancialDecimal(
    {
      default: '500.00000000',
      description: 'Hạn mức tối đa mỗi lệnh (USDT)',
    },
    false,
  )
  @IsOptional()
  maxOrderNotionalUsdt?: string;

  @IsSwaggerBoolean(
    {
      default: false,
      description: 'Bật/tắt Emergency Kill Switch (khi true: chặn 100% lệnh mới gửi ra sàn)',
    },
    false,
  )
  @IsOptional()
  @IsBoolean()
  killSwitchEnabled?: boolean;

  @IsSwaggerBoolean(
    {
      default: true,
      description: 'Kích hoạt / tạm ngưng API Key',
    },
    false,
  )
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
