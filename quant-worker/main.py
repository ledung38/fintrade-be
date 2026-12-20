from datetime import datetime, timezone
import json
import logging
import signal
import sys
import time
from typing import Dict, Iterable, List, Set, Tuple

import requests
from kafka import KafkaConsumer

from bar_close_barrier import BarCloseBarrier, BarrierTrigger
from bqsim_adapter import (
    BQSimModuleLoader,
    PortfolioComboEngine,
    PortfolioStrategySpec,
    build_panel_global_data,
    load_portfolio_strategies,
    should_sync_derivatives,
)
from candle_buffer import CandleBuffer
from config import WorkerConfig
from derivatives_client import DerivativesCache
from signal_contract import build_rebalance_payload, build_signal_payload
from signal_publisher import RabbitMqSignalPublisher
from strategies import AlphaConfluenceStrategy, AlphaStrategy

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s - %(message)s",
)
logger = logging.getLogger("quant-worker")


def fetch_universe_symbols(
    session: requests.Session,
    config: WorkerConfig,
    universe_name: str,
    market_mode: str = "SPOT",
) -> List[str]:
    url = f"{config.fintrade_api_url}/api/market/universe"
    try:
        resp = session.get(
            url,
            params={"name": universe_name.upper(), "marketMode": market_mode},
            timeout=15,
        )
        resp.raise_for_status()
        body = resp.json()
        data = body["data"] if isinstance(body, dict) and "data" in body else body
        symbols = data.get("symbols", []) if isinstance(data, dict) else []
        cleaned = [str(s).upper() for s in symbols if s]
        if cleaned:
            logger.info(
                "Loaded Universe [%s] (%s): %d symbols from FinTrade API",
                universe_name,
                data.get("snapshotDate", "latest") if isinstance(data, dict) else "latest",
                len(cleaned),
            )
            return cleaned
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "Failed to fetch universe [%s] from %s: %s (falling back to config.symbols)",
            universe_name,
            url,
            exc,
        )
    return list(config.symbols)


def warmup_pairs_from_fintrade(
    session: requests.Session,
    config: WorkerConfig,
    buffer: CandleBuffer,
    pairs: Iterable[Tuple[str, str]],
) -> None:
    url = f"{config.fintrade_api_url}/api/market/klines"
    for symbol, interval in pairs:
        params = {
            "symbol": symbol,
            "interval": interval,
            "limit": config.warmup_bars,
        }
        try:
            resp = session.get(url, params=params, timeout=15)
            resp.raise_for_status()
            body = resp.json()
            candles = body["data"] if isinstance(body, dict) and "data" in body else body
            loaded = buffer.load_initial(symbol, interval, candles)
            logger.info(
                "Warm-up loaded %d closed candles for %s %s",
                loaded,
                symbol,
                interval,
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "Warm-up failed for %s %s from %s: %s",
                symbol,
                interval,
                url,
                exc,
            )


def _execute_portfolio_trigger(
    trigger: BarrierTrigger,
    spec: PortfolioStrategySpec,
    universe_symbols: List[str],
    buffer: CandleBuffer,
    combo_engine: PortfolioComboEngine,
    publisher: RabbitMqSignalPublisher,
    derivatives_cache: DerivativesCache = None,
) -> None:
    eval_start = time.perf_counter()
    if derivatives_cache is not None:
        derivatives_cache.sync_pairs([(sym, spec.interval) for sym in universe_symbols], limit=5)

    global_data = build_panel_global_data(
        buffer=buffer,
        tickers=universe_symbols,
        interval=spec.interval,
        universe_name=spec.universe,
        derivatives_cache=derivatives_cache,
    )
    if global_data is None:
        return

    try:
        allocations = combo_engine.evaluate_strategy(spec, global_data)
    except Exception as exc:  # noqa: BLE001
        logger.error(
            "[PortfolioEvalError] strategy=%s interval=%s: %s",
            spec.strategy_code,
            spec.interval,
            exc,
        )
        return

    now_ms = int(time.time() * 1000)
    payload = build_rebalance_payload(
        strategy_code=spec.strategy_code,
        mode=spec.mode,
        universe=spec.universe,
        interval=spec.interval,
        candle_open_time=trigger.open_time,
        candle_close_time=trigger.close_time,
        allocations=allocations,
        generated_at_ms=now_ms,
    )
    publisher.publish_rebalance(payload)
    eval_ms = (time.perf_counter() - eval_start) * 1000.0
    total_latency = now_ms - trigger.close_time

    logger.info(
        "[RebalancePublished] %s reason=%s (%d/%d symbols) allocations=%d eval=%.2fms e2eFromClose=%dms",
        payload["rebalanceId"],
        trigger.reason,
        len(trigger.arrived_symbols),
        trigger.expected_count,
        len(allocations),
        eval_ms,
        total_latency,
    )


def run() -> None:
    config = WorkerConfig.from_env()
    session = requests.Session()
    buffer = CandleBuffer(max_size=config.warmup_bars)

    # 1. Single-symbol Alpha Signal strategies (Pha 7)
    single_strategies: List[AlphaStrategy] = [
        AlphaConfluenceStrategy(rsi_period=config.alpha_rsi_period),
    ]

    # 2. Multi-Asset Portfolio / Combo strategies (Nhánh 2 - đọc từ strategies_config.json)
    portfolio_specs = load_portfolio_strategies(config.strategies_config_path)
    portfolio_by_code: Dict[str, PortfolioStrategySpec] = {
        s.strategy_code: s for s in portfolio_specs
    }
    bqsim_loader = BQSimModuleLoader(bqsim_path=config.bqsim_path)
    combo_engine = PortfolioComboEngine(loader=bqsim_loader)
    barrier = BarCloseBarrier()
    need_derivatives = any(
        should_sync_derivatives(config.derivatives_feed_mode, s) for s in portfolio_specs
    )
    derivatives_cache = (
        DerivativesCache(
            fapi_url=config.binance_fapi_url,
            max_size=config.warmup_bars,
            max_workers=config.derivatives_max_workers,
        )
        if need_derivatives
        else None
    )

    # 3. Nạp danh sách Universe từ NestJS API
    universe_cache: Dict[str, List[str]] = {}
    last_universe_date = datetime.now(timezone.utc).strftime("%Y-%m-%d")

    def _refresh_universes_and_warmup() -> Tuple[Set[str], Set[str]]:
        warmup_pairs: Set[Tuple[str, str]] = set()
        for sym in config.symbols:
            for iv in config.intervals:
                warmup_pairs.add((sym, iv))

        for spec in portfolio_specs:
            market_mode = "FUTURES" if spec.mode == "FUTURES_LONG_SHORT" else "SPOT"
            syms = fetch_universe_symbols(session, config, spec.universe, market_mode)
            universe_cache[spec.universe] = syms
            for sym in syms:
                warmup_pairs.add((sym, spec.interval))

        warmup_pairs_from_fintrade(session, config, buffer, sorted(warmup_pairs))
        if derivatives_cache is not None:
            portfolio_pairs = sorted(
                {
                    (sym, spec.interval)
                    for spec in portfolio_specs
                    if should_sync_derivatives(config.derivatives_feed_mode, spec)
                    for sym in universe_cache.get(spec.universe, [])
                }
            )
            if portfolio_pairs:
                t0 = time.perf_counter()
                synced_deriv = derivatives_cache.sync_pairs(portfolio_pairs, limit=config.warmup_bars)
                logger.info(
                    "Warm-up synced Futures derivatives for %d/%d pairs in %.2fs (workers=%d)",
                    synced_deriv,
                    len(portfolio_pairs),
                    time.perf_counter() - t0,
                    config.derivatives_max_workers,
                )
        all_syms = {p[0] for p in warmup_pairs}
        all_ivs = {p[1] for p in warmup_pairs}
        return all_syms, all_ivs

    logger.info(
        "Starting FinTrade Quant Worker | single=%s | portfolio=%s | derivatives=%s(active=%s) | bqsim_path=%s",
        [s.strategy_code for s in single_strategies],
        [s.strategy_code for s in portfolio_specs],
        config.derivatives_feed_mode,
        derivatives_cache is not None,
        config.bqsim_path or "(unset)",
    )

    watched_symbols, watched_intervals = _refresh_universes_and_warmup()

    # 4. Kết nối RabbitMQ publisher (cả trading.signals & trading.rebalance)
    publisher = RabbitMqSignalPublisher(config)
    publisher.connect()

    # 5. Kết nối Kafka consumer đọc nến chốt từ topic market.candles
    consumer = KafkaConsumer(
        config.kafka_topic_candles,
        bootstrap_servers=config.kafka_brokers,
        group_id=config.kafka_group_id,
        auto_offset_reset="latest",
        enable_auto_commit=True,
        value_deserializer=lambda v: json.loads(v.decode("utf-8")),
    )

    legacy_symbols = set(config.symbols)
    legacy_intervals = set(config.intervals)

    running = True

    def _handle_shutdown(_signum, _frame):
        nonlocal running
        logger.info("Shutdown signal received, closing worker cleanly...")
        running = False

    signal.signal(signal.SIGINT, _handle_shutdown)
    signal.signal(signal.SIGTERM, _handle_shutdown)

    logger.info(
        "Listening on Kafka [%s] | watchedSymbols=%d | watchedIntervals=%s",
        config.kafka_topic_candles,
        len(watched_symbols),
        sorted(watched_intervals),
    )

    try:
        while running:
            # Tự động làm mới Universe khi sang ngày UTC mới (khớp cron 00:00:05 UTC của NestJS)
            today_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d")
            if portfolio_specs and today_utc != last_universe_date:
                last_universe_date = today_utc
                logger.info("New UTC day [%s] detected -> refreshing universes...", today_utc)
                watched_symbols, watched_intervals = _refresh_universes_and_warmup()

            records = consumer.poll(timeout_ms=500)
            for _tp, messages in records.items():
                for msg in messages:
                    candle = msg.value
                    if not isinstance(candle, dict) or not candle.get("isClosed", False):
                        continue

                    symbol = str(candle.get("symbol", "")).upper()
                    interval = str(candle.get("interval", ""))
                    if symbol not in watched_symbols or interval not in watched_intervals:
                        continue

                    is_new = buffer.append_closed(candle)
                    if not is_new:
                        continue

                    # A. Nhánh Single-Symbol Alpha Signal (Pha 7)
                    if symbol in legacy_symbols and interval in legacy_intervals:
                        ohlcv = buffer.to_numpy(symbol, interval)
                        if ohlcv is not None:
                            for strategy in single_strategies:
                                eval_start = time.perf_counter()
                                action = strategy.evaluate(ohlcv)
                                eval_ms = (time.perf_counter() - eval_start) * 1000.0

                                if action in (1, -1):
                                    now_ms = int(time.time() * 1000)
                                    payload = build_signal_payload(
                                        strategy.strategy_code,
                                        candle,
                                        action,
                                        now_ms,
                                    )
                                    publisher.publish(payload)
                                    total_latency = now_ms - int(candle["closeTime"])
                                    logger.info(
                                        "[SignalPublished] %s action=%+d price=%s eval=%.2fms e2eFromClose=%dms",
                                        payload["signalId"],
                                        action,
                                        payload["refPrice"],
                                        eval_ms,
                                        total_latency,
                                    )

                    # B. Nhánh Portfolio / Combo Multi-Asset (Nhánh 2 - BarCloseBarrier)
                    open_time = int(candle["openTime"])
                    close_time = int(candle["closeTime"])
                    for spec in portfolio_specs:
                        if spec.interval != interval:
                            continue
                        univ_syms = universe_cache.get(spec.universe, [])
                        trigger = barrier.record_arrival(
                            strategy_code=spec.strategy_code,
                            interval=interval,
                            open_time=open_time,
                            close_time=close_time,
                            symbol=symbol,
                            expected_symbols=set(univ_syms),
                            timeout_sec=spec.barrier_timeout_sec or config.barrier_timeout_sec,
                        )
                        if trigger is not None:
                            spec_deriv_cache = (
                                derivatives_cache
                                if should_sync_derivatives(config.derivatives_feed_mode, spec)
                                else None
                            )
                            _execute_portfolio_trigger(
                                trigger=trigger,
                                spec=spec,
                                universe_symbols=univ_syms,
                                buffer=buffer,
                                combo_engine=combo_engine,
                                publisher=publisher,
                                derivatives_cache=spec_deriv_cache,
                            )

            # Kiểm tra các Barrier quá grace timeout (vd 3s) để chạy dù thiếu 1-2 mã trễ
            for timed_out_trigger in barrier.collect_timed_out():
                spec = portfolio_by_code.get(timed_out_trigger.strategy_code)
                if spec is None:
                    continue
                univ_syms = universe_cache.get(spec.universe, [])
                spec_deriv_cache = (
                    derivatives_cache
                    if should_sync_derivatives(config.derivatives_feed_mode, spec)
                    else None
                )
                _execute_portfolio_trigger(
                    trigger=timed_out_trigger,
                    spec=spec,
                    universe_symbols=univ_syms,
                    buffer=buffer,
                    combo_engine=combo_engine,
                    publisher=publisher,
                    derivatives_cache=spec_deriv_cache,
                )
    finally:
        if derivatives_cache is not None:
            derivatives_cache.close()
        consumer.close()
        publisher.close()
        logger.info("Quant worker stopped cleanly.")


if __name__ == "__main__":
    try:
        run()
    except KeyboardInterrupt:
        sys.exit(0)
