import os
from dataclasses import dataclass
from typing import List

from dotenv import load_dotenv

from bqsim_adapter import parse_derivatives_feed_mode

load_dotenv()


def _split_csv(value: str) -> List[str]:
    return [item.strip() for item in value.split(",") if item.strip()]


@dataclass(frozen=True)
class WorkerConfig:
    fintrade_api_url: str
    fintrade_api_key: str
    kafka_brokers: List[str]
    kafka_topic_candles: str
    kafka_group_id: str
    rabbitmq_uri: str
    rabbitmq_rebalance_queue: str
    rabbitmq_rebalance_dlx: str
    rabbitmq_rebalance_dlq: str
    rabbitmq_simulation_queue: str
    rabbitmq_simulation_dlx: str
    rabbitmq_simulation_dlq: str
    rabbitmq_simulation_result_queue: str
    rabbitmq_simulation_result_dlx: str
    rabbitmq_simulation_result_dlq: str
    symbols: List[str]
    intervals: List[str]
    warmup_bars: int
    bqsim_path: str
    strategies_config_path: str
    legacy_strategies_fallback: bool
    agent_sync_interval_sec: float
    barrier_timeout_sec: float
    derivatives_feed_mode: str
    derivatives_max_workers: int
    binance_fapi_url: str
    sim_gate_min_sharpe: float
    sim_gate_max_drawdown_pct: float
    sim_gate_min_active_ratio: float
    sim_gate_min_return_pct: float
    sim_gate_max_ms_per_bar: float

    @classmethod
    def from_env(cls) -> "WorkerConfig":
        default_config = os.path.join(os.path.dirname(__file__), "strategies_config.json")
        return cls(
            fintrade_api_url=os.getenv("FINTRADE_API_URL", "http://localhost:8000").rstrip("/"),
            fintrade_api_key=os.getenv("FINTRADE_API_KEY", os.getenv("API_KEY", "default-api-key-change-me")),
            kafka_brokers=_split_csv(os.getenv("KAFKA_BROKERS", "localhost:9092")),
            kafka_topic_candles=os.getenv("KAFKA_TOPIC_CANDLES", "market.candles"),
            kafka_group_id=os.getenv("KAFKA_GROUP_ID", "fintrade-quant-worker"),
            rabbitmq_uri=os.getenv("RABBITMQ_URI", "amqp://guest:guest@localhost:5672"),
            rabbitmq_rebalance_queue=os.getenv("RABBITMQ_REBALANCE_QUEUE", "trading.rebalance"),
            rabbitmq_rebalance_dlx=os.getenv("RABBITMQ_REBALANCE_DLX", "rebalance.dlx"),
            rabbitmq_rebalance_dlq=os.getenv("RABBITMQ_REBALANCE_DLQ", "trading.rebalance.dlq"),
            rabbitmq_simulation_queue=os.getenv("RABBITMQ_SIMULATION_QUEUE", "bot.simulation"),
            rabbitmq_simulation_dlx=os.getenv("RABBITMQ_SIMULATION_DLX", "simulation.dlx"),
            rabbitmq_simulation_dlq=os.getenv("RABBITMQ_SIMULATION_DLQ", "bot.simulation.dlq"),
            rabbitmq_simulation_result_queue=os.getenv("RABBITMQ_SIMULATION_RESULT_QUEUE", "bot.simulation.result"),
            rabbitmq_simulation_result_dlx=os.getenv("RABBITMQ_SIMULATION_RESULT_DLX", "simulation.result.dlx"),
            rabbitmq_simulation_result_dlq=os.getenv("RABBITMQ_SIMULATION_RESULT_DLQ", "bot.simulation.result.dlq"),
            symbols=[s.upper() for s in _split_csv(os.getenv("SYMBOLS", "BTCUSDT,ETHUSDT,SOLUSDT"))],
            intervals=_split_csv(os.getenv("INTERVALS", "1m,5m,15m,1h,4h,1d")),
            warmup_bars=int(os.getenv("WARMUP_BARS", "1000")),
            bqsim_path=os.getenv("BQSIM_PATH", ""),
            strategies_config_path=os.getenv("STRATEGIES_CONFIG_PATH", default_config),
            legacy_strategies_fallback=os.getenv("LEGACY_STRATEGIES_FALLBACK", "false").strip().lower() == "true",
            agent_sync_interval_sec=max(5.0, float(os.getenv("AGENT_SYNC_INTERVAL_SEC", "30.0"))),
            barrier_timeout_sec=float(os.getenv("BARRIER_TIMEOUT_SEC", "3.0")),
            derivatives_feed_mode=parse_derivatives_feed_mode(os.getenv("ENABLE_DERIVATIVES_FEED", "auto")),
            derivatives_max_workers=max(1, int(os.getenv("DERIVATIVES_MAX_WORKERS", "8"))),
            binance_fapi_url=os.getenv("BINANCE_FAPI_URL", "https://fapi.binance.com").rstrip("/"),
            sim_gate_min_sharpe=float(os.getenv("SIM_GATE_MIN_SHARPE", "0.5")),
            sim_gate_max_drawdown_pct=float(os.getenv("SIM_GATE_MAX_DRAWDOWN_PCT", "35.0")),
            sim_gate_min_active_ratio=float(os.getenv("SIM_GATE_MIN_ACTIVE_RATIO", "0.05")),
            sim_gate_min_return_pct=float(os.getenv("SIM_GATE_MIN_RETURN_PCT", "0.0")),
            sim_gate_max_ms_per_bar=float(os.getenv("SIM_GATE_MAX_MS_PER_BAR", "500.0")),
        )
