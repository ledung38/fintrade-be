import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { BotAgentStatusEnum, BotAgentVisibilityEnum, ExecutionModeEnum } from 'src/constant/trading.enum';
import {
  IsSwaggerBoolean,
  IsSwaggerEnum,
  IsSwaggerFinancialDecimal,
  IsSwaggerNumber,
  IsSwaggerString,
} from 'src/decorator/swagger.decorator';

export class CopyBotAgentDto {
  @IsSwaggerString(
    {
      default: 'Copy Pool 1H InvVol',
      description: 'Tên phiên copy (mặc định tự sinh từ tên Bot Agent)',
    },
    false,
  )
  @IsOptional()
  @MaxLength(100)
  name?: string;

  @IsSwaggerFinancialDecimal({
    default: '1000.00000000',
    description: 'Số vốn USDT phân bổ cho phiên Copy Trade (chuỗi số tài chính BigNumber)',
  })
  budgetUsdt: string;

  @IsSwaggerEnum(
    {
      enum: ExecutionModeEnum,
      default: ExecutionModeEnum.PAPER,
      description: 'Chế độ thực thi: PAPER, BINANCE_TESTNET hoặc BINANCE_LIVE',
    },
    false,
  )
  @IsOptional()
  executionMode?: ExecutionModeEnum;

  @IsSwaggerNumber(
    {
      default: 1,
      description: 'ID Exchange API Key (bắt buộc khi chọn BINANCE_TESTNET hoặc BINANCE_LIVE)',
    },
    false,
  )
  @IsOptional()
  @IsInt()
  @Min(1)
  credentialId?: number;

  @IsSwaggerFinancialDecimal(
    {
      default: '10.00000000',
      description: 'Giá trị lệnh tối thiểu USDT (mặc định 10 USDT)',
    },
    false,
  )
  @IsOptional()
  minNotionalUsdt?: string;

  @IsSwaggerFinancialDecimal(
    {
      default: '0.02',
      description: 'Ngưỡng deadband tỷ trọng tránh nhiễu phí (mặc định 0.02 = 2%)',
    },
    false,
  )
  @IsOptional()
  turnoverDeadbandPct?: string;

  @IsSwaggerBoolean(
    {
      default: true,
      description: 'Tự động kích hoạt phiên Copy Trade ngay sau khi tạo',
    },
    false,
  )
  @IsOptional()
  @IsBoolean()
  autoStart?: boolean;
}

export class UpdateBotAgentSettingsDto {
  @IsSwaggerEnum(
    {
      enum: BotAgentVisibilityEnum,
      default: BotAgentVisibilityEnum.PUBLIC,
      description: 'Hiển thị công khai trên chợ /bots (PUBLIC) hoặc riêng tư (PRIVATE)',
    },
    false,
  )
  @IsOptional()
  @IsEnum(BotAgentVisibilityEnum)
  visibility?: BotAgentVisibilityEnum;

  @IsSwaggerEnum(
    {
      enum: [BotAgentStatusEnum.ACTIVE, BotAgentStatusEnum.PAUSED, BotAgentStatusEnum.ARCHIVED],
      default: BotAgentStatusEnum.ACTIVE,
      description: 'Chuyển trạng thái Bot Agent (ACTIVE chỉ cho phép khi đã pass Simulation Gate)',
    },
    false,
  )
  @IsOptional()
  @IsEnum(BotAgentStatusEnum)
  status?: BotAgentStatusEnum;
}

export class ListBotAgentsQueryDto {
  @IsOptional()
  @IsString()
  mine?: string;

  @IsOptional()
  @IsString()
  interval?: string;

  @IsOptional()
  @IsString()
  universe?: string;

  @IsOptional()
  @IsString()
  sortBy?: 'liveRoiPct' | 'activeCopiersCount' | 'createdAt';
}
