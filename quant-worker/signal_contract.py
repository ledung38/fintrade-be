from typing import Optional


def build_rebalance_payload(
    strategy_code: str,
    mode: str,
    universe: str,
    interval: str,
    candle_open_time: int,
    candle_close_time: int,
    allocations: list,
    generated_at_ms: int,
    bot_agent_id: Optional[int] = None,
) -> dict:
    """
    Hợp đồng JSON đẩy sang RabbitMQ queue `trading.rebalance` (khớp 1:1 với TargetPortfolioPayload của NestJS).
    - allocations = [] -> thoát 100% về USDT cash.
    - Mỗi phần tử trong allocations có dạng {"symbol": "BTCUSDT", "weight": "0.35000000", "refPrice": "94200.00"}.
    """
    univ_upper = universe.strip().upper()
    payload = {
        "rebalanceId": f"{strategy_code}:{univ_upper}:{interval}:{int(candle_open_time)}",
        "strategyCode": strategy_code,
        "mode": mode,
        "universe": univ_upper,
        "interval": interval,
        "candleOpenTime": int(candle_open_time),
        "candleCloseTime": int(candle_close_time),
        "allocations": allocations,
        "generatedAt": int(generated_at_ms),
    }
    if bot_agent_id is not None:
        payload["botAgentId"] = int(bot_agent_id)
    return payload
