import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';
import {
  ExecutionModeEnum,
  MarketModeEnum,
  OrderSideEnum,
  OrderTypeEnum,
  PositionSideEnum,
} from 'src/constant/trading.enum';
import {
  IsSwaggerEnum,
  IsSwaggerFinancialDecimal,
  IsSwaggerNumber,
  IsSwaggerString,
} from 'src/decorator/swagger.decorator';

export class CreateOrderDto {
  @IsSwaggerString({
    default: 'BTCUSDT',
    description: 'Cặp giao dịch (BTCUSDT, ETHUSDT, SOLUSDT)',
  })
  symbol: string;

  @IsSwaggerEnum({
    enum: OrderSideEnum,
    default: OrderSideEnum.BUY,
    description: 'Chiều giao dịch (BUY hoặc SELL)',
  })
  side: OrderSideEnum;

  @IsSwaggerEnum({
    enum: OrderTypeEnum,
    default: OrderTypeEnum.LIMIT,
    description: 'Loại lệnh (LIMIT hoặc MARKET)',
  })
  type: OrderTypeEnum;

  @IsSwaggerFinancialDecimal(
    {
      default: '65000.00000000',
      description: 'Giá đặt lệnh (bắt buộc đối với lệnh LIMIT, tùy chọn với MARKET)',
    },
    false,
  )
  price?: string;

  @IsSwaggerFinancialDecimal({
    default: '0.10000000',
    description: 'Khối lượng tài sản cơ sở (ví dụ: 0.1 BTC)',
  })
  quantity: string;

  @IsSwaggerEnum(
    {
      enum: ExecutionModeEnum,
      default: ExecutionModeEnum.PAPER,
      description:
        'Chế độ thực thi: PAPER (tiền ảo nội bộ), BINANCE_TESTNET hoặc BINANCE_LIVE (gửi thẳng sang Binance)',
    },
    false,
  )
  @IsOptional()
  executionMode?: ExecutionModeEnum;

  @IsSwaggerNumber(
    {
      default: 1,
      description: 'ID của Exchange API Key (bắt buộc khi executionMode là BINANCE_TESTNET hoặc BINANCE_LIVE)',
    },
    false,
  )
  @IsOptional()
  @IsInt()
  @Min(1)
  credentialId?: number;

  @IsSwaggerNumber(
    {
      default: 1,
      description: 'ID của Bot tạo lệnh (tự động gắn để truy vết & Self-Audit profit)',
    },
    false,
  )
  @IsOptional()
  @IsInt()
  @Min(1)
  botId?: number;

  @IsOptional()
  marketMode?: MarketModeEnum;

  @IsOptional()
  positionSide?: PositionSideEnum;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  leverage?: number;

  @IsOptional()
  @IsBoolean()
  reduceOnly?: boolean;
}
