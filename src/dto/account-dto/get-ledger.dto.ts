import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString, Matches } from 'class-validator';
import { BalanceTypeEnum, LedgerDirectionEnum, LedgerReferenceTypeEnum } from 'src/constant/trading.enum';
import { PageOptionsDto } from '../paginate.dto';

export class GetLedgerDto extends PageOptionsDto {
  @ApiPropertyOptional({ example: 'USDT' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9]{2,20}$/, {
    message: 'Mã tài sản phải gồm 2-20 ký tự chữ hoặc số',
  })
  currency?: string;

  @ApiPropertyOptional({ enum: BalanceTypeEnum })
  @IsOptional()
  @IsEnum(BalanceTypeEnum)
  balanceType?: BalanceTypeEnum;

  @ApiPropertyOptional({ enum: LedgerDirectionEnum })
  @IsOptional()
  @IsEnum(LedgerDirectionEnum)
  direction?: LedgerDirectionEnum;

  @ApiPropertyOptional({ enum: LedgerReferenceTypeEnum })
  @IsOptional()
  @IsEnum(LedgerReferenceTypeEnum)
  referenceType?: LedgerReferenceTypeEnum;
}

export class LedgerEntryResponse {
  id: number;
  accountId: number;
  currency: string;
  transactionId: string;
  referenceId: string;
  referenceType: LedgerReferenceTypeEnum;
  balanceType: BalanceTypeEnum;
  direction: LedgerDirectionEnum;
  amount: string;
  balanceAfter: string;
  note?: string;
  createdAt: Date;
}
