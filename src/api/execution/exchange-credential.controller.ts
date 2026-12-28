import { Body, Delete, Get, HttpStatus, Param, ParseIntPipe, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ApiHandleResponse } from 'src/decorator/api.decorator';
import { IsAuthController } from 'src/decorator/auth.decorator';
import { RequestAuth } from 'src/dto/common-request.dto';
import { CreateExchangeCredentialDto, UpdateCredentialRiskDto } from 'src/dto/execution-dto/exchange-credential.dto';
import { ExchangeCredentialService } from './exchange-credential.service';

@IsAuthController(
  'exchange/credentials',
  'Exchange API Keys & Live Risk Controls (Binance Testnet / Live)',
  true,
  false,
)
export class ExchangeCredentialController {
  constructor(private readonly credentialService: ExchangeCredentialService) {}

  @Post('/')
  @ApiOperation({
    summary: 'Thêm Binance API Key mới (mã hóa AES-256-GCM)',
    description:
      'Hỗ trợ môi trường TESTNET (testnet.binance.vision) và LIVE (api.binance.com). Secret được mã hóa và không bao giờ trả lại qua API.',
  })
  @ApiHandleResponse({
    summary: 'Create exchange credential',
    type: Object,
    httpStatus: HttpStatus.CREATED,
  })
  async create(@Req() req: RequestAuth, @Body() dto: CreateExchangeCredentialDto) {
    return await this.credentialService.createCredential(req.user.userId, dto);
  }

  @Get('/')
  @ApiOperation({
    summary: 'Liệt kê danh sách API Key đã lưu của người dùng (đã ẩn secret)',
  })
  @ApiHandleResponse({
    summary: 'List exchange credentials',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async list(@Req() req: RequestAuth) {
    return await this.credentialService.listUserCredentials(req.user.userId);
  }

  @Post('/:id/verify')
  @ApiOperation({
    summary: 'Xác minh kết nối API Key với Binance & đọc quyền Spot Trading + số dư',
  })
  @ApiHandleResponse({
    summary: 'Verify exchange credential',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async verify(@Req() req: RequestAuth, @Param('id', ParseIntPipe) id: number) {
    return await this.credentialService.verifyCredential(req.user.userId, id);
  }

  @Get('/:id/balances')
  @ApiOperation({
    summary: 'Lấy số dư ví Spot thực tế trên Binance (Testnet hoặc Live, cache 10s bảo vệ weight)',
  })
  @ApiHandleResponse({
    summary: 'Get live Binance balances',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async getBalances(
    @Req() req: RequestAuth,
    @Param('id', ParseIntPipe) id: number,
    @Query('refresh') refresh?: string,
  ) {
    return await this.credentialService.getLiveBalances(req.user.userId, id, refresh === 'true' || refresh === '1');
  }

  @Get('/:id/futures')
  @ApiOperation({
    summary: 'Lấy số dư & vị thế USDT-M Futures thực tế trên Binance (/fapi/v2/balance & /fapi/v2/positionRisk)',
  })
  @ApiHandleResponse({
    summary: 'Get live Binance USDT-M Futures balances and positions',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async getFuturesAccount(@Req() req: RequestAuth, @Param('id', ParseIntPipe) id: number) {
    return await this.credentialService.getLiveFuturesAccount(req.user.userId, id);
  }

  @Patch('/:id/risk')
  @ApiOperation({
    summary: 'Cập nhật Pre-Trade Risk Guard (Max Order Notional, Emergency Kill Switch, Active)',
  })
  @ApiHandleResponse({
    summary: 'Update risk controls',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async updateRisk(
    @Req() req: RequestAuth,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateCredentialRiskDto,
  ) {
    return await this.credentialService.updateRiskControls(req.user.userId, id, dto);
  }

  @Delete('/:id')
  @ApiOperation({
    summary: 'Xóa Exchange API Key',
  })
  @ApiHandleResponse({
    summary: 'Delete exchange credential',
    type: Object,
    httpStatus: HttpStatus.OK,
  })
  async remove(@Req() req: RequestAuth, @Param('id', ParseIntPipe) id: number) {
    await this.credentialService.deleteCredential(req.user.userId, id);
    return { success: true };
  }
}
