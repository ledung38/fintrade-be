import { IsBoolean, IsInt, IsNotEmpty, IsObject, IsOptional, Max, Min } from 'class-validator';
import { BotTypeEnum, ExecutionModeEnum, MarketModeEnum } from 'src/constant/trading.enum';
import { IsSwaggerBoolean, IsSwaggerEnum, IsSwaggerNumber, IsSwaggerString } from 'src/decorator/swagger.decorator';

export class CreateBotDto {
  @IsSwaggerString({
    default: 'Combo Spot TOP30 1h',
    description: 'Tên định danh của bot thuật toán',
  })
  @IsNotEmpty()
  name: string;

  @IsSwaggerEnum({
    enum: BotTypeEnum,
    default: BotTypeEnum.PORTFOLIO_REBALANCE,
    description: 'Loại chiến lược (GRID_TRADING hoặc PORTFOLIO_REBALANCE đa coin)',
  })
  botType: BotTypeEnum;

  @IsSwaggerString(
    {
      default: 'PORTFOLIO',
      description: 'Cặp coin giao dịch (VD: BTCUSDT với Grid; để PORTFOLIO hoặc tên Universe với PORTFOLIO_REBALANCE)',
    },
    false,
  )
  @IsOptional()
  symbol?: string;

  @IsSwaggerEnum(
    {
      enum: MarketModeEnum,
      default: MarketModeEnum.SPOT,
      description: 'Chế độ giao dịch (SPOT mặc định, dự phòng FUTURES)',
    },
    false,
  )
  @IsOptional()
  marketMode?: MarketModeEnum;

  @IsSwaggerNumber(
    {
      default: 1,
      description: 'Đòn bẩy (1 cho Spot, tối đa 5x cho Futures Isolated Margin)',
    },
    false,
  )
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  leverage?: number;

  @IsSwaggerEnum(
    {
      enum: ExecutionModeEnum,
      default: ExecutionModeEnum.PAPER,
      description: 'Chế độ thực thi: PAPER (tiền ảo nội bộ), BINANCE_TESTNET hoặc BINANCE_LIVE (tiền thật)',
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
      description: 'ID của BotAgent gốc (khi tạo phiên Copy Trade từ chợ /bots)',
    },
    false,
  )
  @IsOptional()
  @IsInt()
  @Min(1)
  botAgentId?: number;

  @IsObject()
  @IsNotEmpty()
  parameters: Record<string, any>;

  @IsSwaggerBoolean(
    {
      default: false,
      description: 'Tự động kích hoạt bot ngay sau khi tạo',
    },
    false,
  )
  @IsOptional()
  @IsBoolean()
  autoStart?: boolean;
}
