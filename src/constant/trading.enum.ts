export enum CurrencyEnum {
  USDT = 'USDT',
  BTC = 'BTC',
  ETH = 'ETH',
  SOL = 'SOL',
}

export enum BalanceTypeEnum {
  AVAILABLE = 'AVAILABLE',
  LOCKED = 'LOCKED',
}

export enum LedgerDirectionEnum {
  CREDIT = 'CREDIT', // Cộng tiền vào tài khoản (+)
  DEBIT = 'DEBIT', // Trừ tiền khỏi tài khoản (-)
}

export enum LedgerReferenceTypeEnum {
  FAUCET = 'FAUCET', // Nạp tiền trải nghiệm sandbox
  DEPOSIT = 'DEPOSIT', // Nạp tiền
  WITHDRAW = 'WITHDRAW', // Rút tiền
  ORDER_LOCK = 'ORDER_LOCK', // Khóa tiền khi đặt lệnh Limit
  ORDER_UNLOCK = 'ORDER_UNLOCK', // Hoàn tiền khi hủy lệnh
  TRADE_SETTLEMENT = 'TRADE_SETTLEMENT', // Khấu trừ/cộng tiền khi khớp lệnh
  TRADING_FEE = 'TRADING_FEE', // Phí giao dịch
  MARGIN_LOCK = 'MARGIN_LOCK', // Khóa ký quỹ USDT-M Isolated Margin (Futures)
  MARGIN_UNLOCK = 'MARGIN_UNLOCK', // Giải phóng ký quỹ USDT-M khi đóng/giảm vị thế Futures
  FUTURES_PNL_SETTLEMENT = 'FUTURES_PNL_SETTLEMENT', // Hạch toán Realized PnL USDT khi đóng vị thế Futures
  FUNDING_FEE = 'FUNDING_FEE', // Phí/Thu nhập Funding Rate định kỳ 8h (Futures)
  LIQUIDATION = 'LIQUIDATION', // Thanh lý vị thế Futures khi chạm liquidation_price
}

export const MAX_BOT_FUTURES_LEVERAGE = 5;

export enum OrderSideEnum {
  BUY = 'BUY',
  SELL = 'SELL',
}

export enum OrderTypeEnum {
  MARKET = 'MARKET',
  LIMIT = 'LIMIT',
}

export enum OrderStatusEnum {
  QUEUED = 'QUEUED',
  PENDING = 'PENDING',
  PARTIALLY_FILLED = 'PARTIALLY_FILLED',
  FILLED = 'FILLED',
  CANCELLED = 'CANCELLED',
  REJECTED = 'REJECTED',
}

export enum BotTypeEnum {
  GRID_TRADING = 'GRID_TRADING',
  PORTFOLIO_REBALANCE = 'PORTFOLIO_REBALANCE',
}

export enum MarketModeEnum {
  SPOT = 'SPOT',
  FUTURES = 'FUTURES',
}

export enum PositionSideEnum {
  LONG = 'LONG',
  SHORT = 'SHORT',
}

export enum MarginModeEnum {
  ISOLATED = 'ISOLATED',
  CROSS = 'CROSS',
}

export enum ExecutionModeEnum {
  PAPER = 'PAPER',
  BINANCE_TESTNET = 'BINANCE_TESTNET',
  BINANCE_LIVE = 'BINANCE_LIVE',
}

export enum ExchangeEnvironmentEnum {
  TESTNET = 'TESTNET',
  LIVE = 'LIVE',
}

export enum BotAgentStatusEnum {
  DRAFT = 'DRAFT',
  SIMULATING = 'SIMULATING',
  ACTIVE = 'ACTIVE',
  REJECTED = 'REJECTED',
  PAUSED = 'PAUSED',
  ARCHIVED = 'ARCHIVED',
}

export enum BotAgentVisibilityEnum {
  PUBLIC = 'PUBLIC',
  PRIVATE = 'PRIVATE',
}
