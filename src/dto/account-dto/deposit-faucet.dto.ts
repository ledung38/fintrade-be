import { Matches } from 'class-validator';
import { IsSwaggerFinancialDecimal, IsSwaggerString } from 'src/decorator/swagger.decorator';

export class DepositFaucetDto {
  @IsSwaggerString({
    default: 'USDT',
    description: 'Mã tài sản cần nạp (2-20 ký tự chữ/số, VD: USDT, BTC, ETH, SOL, ZEC)',
  })
  @Matches(/^[A-Za-z0-9]{2,20}$/, {
    message: 'Mã tài sản phải gồm 2-20 ký tự chữ hoặc số',
  })
  currency: string;

  @IsSwaggerFinancialDecimal({
    default: '10000.00000000',
    description: 'Số tiền muốn nạp (định dạng string thập phân chuẩn tài chính)',
  })
  amount: string;
}
