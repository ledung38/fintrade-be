from datetime import datetime, timezone
import json
import logging
import signal
import sys
import threading
import time
from typing import Dict, Iterable, List, Optional, Set, Tuple

import pika
import requests
from kafka import KafkaConsumer

from agent_registry import (
    LiveAgentSpec,
    agent_needs_derivatives,
    evaluate_live_agent_sandboxed,
    fetch_active_bot_agents,
    registry_signature,
)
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
from signal_contract import build_rebalance_payload
from signal_publisher import RabbitMqSignalPublisher
from simulation_engine import SimulationGateThresholds, run_simulation_gate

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
            resp = session.get(url, params=params, timeout=20)
            resp.raise_for_status()
            body = resp.json()
            candles = body["data"] if isinstance(body, dict) and "data" in body else body
            loaded = buffer.load_initial(symbol, interval, candles)
            logger.info("Warm-up loaded %d closed candles for %s %s", loaded, symbol, interval)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Warm-up failed for %s %s from %s: %s", symbol, interval, url, exc)


def _execute_live_agent_trigger(
    trigger: BarrierTrigger,
    spec: LiveAgentSpec,
    universe_symbols: List[str],
    buffer: CandleBuffer,
    publisher: RabbitMqSignalPublisher,
    derivatives_cache: Optional[DerivativesCache] = None,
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
        allocations = evaluate_live_agent_sandboxed(spec, global_data)
    except Exception as exc:  # noqa: BLE001
        logger.error(
            "[AgentEvalError] agentId=%d code=%s interval=%s: %s",
            spec.agent_id,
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
        bot_agent_id=spec.agent_id,
    )
    publisher.publish_rebalance(payload)
    eval_ms = (time.perf_counter() - eval_start) * 1000.0
    total_latency = now_ms - trigger.close_time

    logger.info(
        "[RebalancePublished] agent=#%d %s reason=%s (%d/%d symbols) allocations=%d eval=%.2fms e2eFromClose=%dms",
        spec.agent_id,
        payload["rebalanceId"],
        trigger.reason,
        len(trigger.arrived_symbols),
        trigger.expected_count,
        len(allocations),
        eval_ms,
        total_latency,
    )


def _execute_legacy_trigger(
    trigger: BarrierTrigger,
    spec: PortfolioStrategySpec,
    universe_symbols: List[str],
    buffer: CandleBuffer,
    combo_engine: PortfolioComboEngine,
    publisher: RabbitMqSignalPublisher,
    derivatives_cache: Optional[DerivativesCache] = None,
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
        logger.error("[LegacyPortfolioEvalError] strategy=%s interval=%s: %s", spec.strategy_code, spec.interval, exc)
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
    logger.info(
        "[RebalancePublished:Legacy] %s reason=%s (%d/%d) allocations=%d eval=%.2fms",
        payload["rebalanceId"],
        trigger.reason,
        len(trigger.arrived_symbols),
        trigger.expected_count,
        len(allocations),
        eval_ms,
    )


def _process_simulation_job(
    job: dict,
    config: WorkerConfig,
    sim_session: requests.Session,
    sim_deriv_cache: DerivativesCache,
    result_publisher: RabbitMqSignalPublisher,
    reload_event: threading.Event,
) -> None:
    agent_id = int(job["botAgentId"])
    code = str(job.get("code", f"agent_{agent_id}"))
    version = int(job.get("version", 1))
    mode = str(job.get("mode", "SPOT_LONG_ONLY"))
    universe = str(job.get("universe", "TOP30")).upper()
    interval = str(job.get("interval", "1h"))
    max_weight = float(job.get("maxWeight", 0.4))
    min_bars = int(job.get("minBarsRequired", 200))
    requires_deriv = bool(job.get("requiresDerivatives", False))
    components = list(job.get("components") or [])
    raw_sources = job.get("sourceFiles") or []
    source_files = {
        str(sf["filename"]): str(sf["content"])
        for sf in raw_sources
        if isinstance(sf, dict) and sf.get("filename") and isinstance(sf.get("content"), str)
    }

    logger.info(
        "[SimGateStart] agent=#%d code=%s v%d universe=%s interval=%s components=%d",
        agent_id,
        code,
        version,
        universe,
        interval,
        len(components),
    )

    market_mode = "FUTURES" if mode == "FUTURES_LONG_SHORT" else "SPOT"
    tickers = fetch_universe_symbols(sim_session, config, universe, market_mode)
    sim_buffer = CandleBuffer(max_size=config.warmup_bars)
    warmup_pairs_from_fintrade(sim_session, config, sim_buffer, [(sym, interval) for sym in tickers])

    deriv_for_sim = None
    if requires_deriv or config.derivatives_feed_mode == "true":
        sim_deriv_cache.sync_pairs([(sym, interval) for sym in tickers], limit=config.warmup_bars)
        deriv_for_sim = sim_deriv_cache

    global_data = build_panel_global_data(
        buffer=sim_buffer,
        tickers=tickers,
        interval=interval,
        universe_name=universe,
        derivatives_cache=deriv_for_sim,
    )

    th_override = job.get("thresholds") or {}
    thresholds = SimulationGateThresholds(
        min_sharpe=float(th_override.get("minSharpe", config.sim_gate_min_sharpe)),
        max_drawdown_pct=float(th_override.get("maxDrawdownPct", config.sim_gate_max_drawdown_pct)),
        min_active_ratio=float(th_override.get("minActiveRatio", config.sim_gate_min_active_ratio)),
        min_return_pct=float(th_override.get("minReturnPct", config.sim_gate_min_return_pct)),
        max_ms_per_bar=float(th_override.get("maxMsPerBar", config.sim_gate_max_ms_per_bar)),
    )

    if global_data is None:
        report = {
            "passed": False,
            "barsEvaluated": 0,
            "sharpe": 0.0,
            "totalReturnPct": 0.0,
            "maxDrawdownPct": 0.0,
            "activeRatio": 0.0,
            "avgTurnover": 0.0,
            "evalMsPerBar": 0.0,
            "astPassed": True,
            "lookaheadPassed": False,
            "gateChecks": [],
            "equityCurve": [],
            "error": f"No historical candles available from FinTrade API for {universe} {interval}",
            "simulatedAt": datetime.now(timezone.utc).isoformat(),
        }
    else:
        report = run_simulation_gate(
            source_files=source_files,
            components=components,
            global_data=global_data,
            universe=universe,
            mode=mode,
            max_weight=max_weight,
            min_bars_required=min_bars,
            thresholds=thresholds,
        )

    result_publisher.publish_simulation_result(
        {
            "botAgentId": agent_id,
            "code": code,
            "version": version,
            "report": report,
        }
    )
    logger.info(
        "[SimGateDone] agent=#%d code=%s passed=%s sharpe=%.3f ret=%.2f%% dd=%.2f%% lookahead=%s",
        agent_id,
        code,
        report["passed"],
        report["sharpe"],
        report["totalReturnPct"],
        report["maxDrawdownPct"],
        report["lookaheadPassed"],
    )
    if report.get("passed"):
        reload_event.set()


def _simulation_consumer_loop(
    config: WorkerConfig,
    stop_event: threading.Event,
    reload_event: threading.Event,
) -> None:
    """Dedicated background RabbitMQ consumer thread for `bot.simulation` Admission Gate jobs."""
    sim_session = requests.Session()
    sim_deriv_cache = DerivativesCache(
        fapi_url=config.binance_fapi_url,
        max_size=config.warmup_bars,
        max_workers=config.derivatives_max_workers,
    )
    result_publisher = RabbitMqSignalPublisher(config)

    try:
        while not stop_event.is_set():
            conn: Optional[pika.BlockingConnection] = None
            try:
                params = pika.URLParameters(config.rabbitmq_uri)
                params.heartbeat = 60
                conn = pika.BlockingConnection(params)
                ch = conn.channel()

                # Topology matching NestJS OrderRabbitmqService
                ch.exchange_declare(exchange=config.rabbitmq_simulation_dlx, exchange_type="direct", durable=True)
                ch.queue_declare(queue=config.rabbitmq_simulation_dlq, durable=True)
                ch.queue_bind(
                    queue=config.rabbitmq_simulation_dlq,
                    exchange=config.rabbitmq_simulation_dlx,
                    routing_key=config.rabbitmq_simulation_dlq,
                )
                ch.queue_declare(
                    queue=config.rabbitmq_simulation_queue,
                    durable=True,
                    arguments={
                        "x-dead-letter-exchange": config.rabbitmq_simulation_dlx,
                        "x-dead-letter-routing-key": config.rabbitmq_simulation_dlq,
                    },
                )
                ch.basic_qos(prefetch_count=1)
                result_publisher.connect()
                logger.info("Simulation Gate consumer ready on queue=[%s]", config.rabbitmq_simulation_queue)

                for method, _props, body in ch.consume(
                    queue=config.rabbitmq_simulation_queue,
                    inactivity_timeout=1.0,
                    auto_ack=False,
                ):
                    if stop_event.is_set():
                        break
                    if method is None:
                        continue
                    try:
                        job = json.loads(body.decode("utf-8"))
                        _process_simulation_job(
                            job=job,
                            config=config,
                            sim_session=sim_session,
                            sim_deriv_cache=sim_deriv_cache,
                            result_publisher=result_publisher,
                            reload_event=reload_event,
                        )
                        ch.basic_ack(delivery_tag=method.delivery_tag)
                    except Exception as exc:  # noqa: BLE001
                        logger.error("[SimGateConsumerError] Routing malformed/failed job to DLQ: %s", exc)
                        ch.basic_nack(delivery_tag=method.delivery_tag, requeue=False)
            except Exception as exc:  # noqa: BLE001
                if not stop_event.is_set():
                    logger.warning("Simulation consumer connection error: %s (retrying in 5s)", exc)
                    stop_event.wait(5.0)
            finally:
                if conn and not conn.is_closed:
                    try:
                        conn.close()
                    except Exception:  # noqa: BLE001
                        pass
    finally:
        sim_deriv_cache.close()
        result_publisher.close()
        sim_session.close()


def run() -> None:
    config = WorkerConfig.from_env()
    session = requests.Session()
    buffer = CandleBuffer(max_size=config.warmup_bars)

    # Optional legacy fallback (only if explicitly enabled via LEGACY_STRATEGIES_FALLBACK=true)
    legacy_specs: List[PortfolioStrategySpec] = (
        load_portfolio_strategies(config.strategies_config_path) if config.legacy_strategies_fallback else []
    )
    legacy_by_code: Dict[str, PortfolioStrategySpec] = {s.strategy_code: s for s in legacy_specs}
    combo_engine = PortfolioComboEngine(loader=BQSimModuleLoader(bqsim_path=config.bqsim_path)) if legacy_specs else None

    active_agents: List[LiveAgentSpec] = []
    agents_by_code: Dict[str, LiveAgentSpec] = {}
    last_agent_sig: Tuple[Tuple[int, str], ...] = ()

    barrier = BarCloseBarrier()
    derivatives_cache = DerivativesCache(
        fapi_url=config.binance_fapi_url,
        max_size=config.warmup_bars,
        max_workers=config.derivatives_max_workers,
    )

    universe_cache: Dict[str, List[str]] = {}
    warmed_pairs: Set[Tuple[str, str]] = set()
    warmed_deriv_pairs: Set[Tuple[str, str]] = set()
    last_universe_date = datetime.now(timezone.utc).strftime("%Y-%m-%d")

    def _sync_agents_and_warmup(force_full_refresh: bool = False) -> Tuple[Set[str], Set[str]]:
        nonlocal active_agents, agents_by_code, last_agent_sig
        fetched = fetch_active_bot_agents(session, config.fintrade_api_url, config.fintrade_api_key)
        if fetched is not None:
            new_sig = registry_signature(fetched)
            if new_sig != last_agent_sig or force_full_refresh:
                active_agents = fetched
                agents_by_code = {a.strategy_code: a for a in active_agents}
                last_agent_sig = new_sig
                logger.info(
                    "Hot-reloaded %d active BotAgents from FinTrade API: %s",
                    len(active_agents),
                    [f"#{a.agent_id}:{a.strategy_code}({a.interval})" for a in active_agents],
                )

        if force_full_refresh:
            universe_cache.clear()
            warmed_pairs.clear()
            warmed_deriv_pairs.clear()

        needed_pairs: Set[Tuple[str, str]] = set()
        needed_deriv_pairs: Set[Tuple[str, str]] = set()

        for spec in active_agents:
            market_mode = "FUTURES" if spec.mode == "FUTURES_LONG_SHORT" else "SPOT"
            if spec.universe not in universe_cache:
                universe_cache[spec.universe] = fetch_universe_symbols(session, config, spec.universe, market_mode)
            for sym in universe_cache[spec.universe]:
                needed_pairs.add((sym, spec.interval))
                if agent_needs_derivatives(config.derivatives_feed_mode, spec):
                    needed_deriv_pairs.add((sym, spec.interval))

        for lspec in legacy_specs:
            market_mode = "FUTURES" if lspec.mode == "FUTURES_LONG_SHORT" else "SPOT"
            if lspec.universe not in universe_cache:
                universe_cache[lspec.universe] = fetch_universe_symbols(session, config, lspec.universe, market_mode)
            for sym in universe_cache[lspec.universe]:
                needed_pairs.add((sym, lspec.interval))
                if should_sync_derivatives(config.derivatives_feed_mode, lspec):
                    needed_deriv_pairs.add((sym, lspec.interval))

        new_pairs = sorted(needed_pairs - warmed_pairs)
        if new_pairs:
            warmup_pairs_from_fintrade(session, config, buffer, new_pairs)
            warmed_pairs.update(new_pairs)

        new_deriv_pairs = sorted(needed_deriv_pairs - warmed_deriv_pairs)
        if new_deriv_pairs and config.derivatives_feed_mode != "false":
            t0 = time.perf_counter()
            synced = derivatives_cache.sync_pairs(new_deriv_pairs, limit=config.warmup_bars)
            warmed_deriv_pairs.update(new_deriv_pairs)
            logger.info(
                "Warm-up synced Futures derivatives for %d/%d pairs in %.2fs (workers=%d)",
                synced,
                len(new_deriv_pairs),
                time.perf_counter() - t0,
                config.derivatives_max_workers,
            )

        return {p[0] for p in needed_pairs}, {p[1] for p in needed_pairs}

    stop_event = threading.Event()
    reload_event = threading.Event()

    sim_thread = threading.Thread(
        target=_simulation_consumer_loop,
        args=(config, stop_event, reload_event),
        name="simulation-gate-consumer",
        daemon=True,
    )
    sim_thread.start()

    watched_symbols, watched_intervals = _sync_agents_and_warmup(force_full_refresh=True)
    last_agent_poll_mono = time.monotonic()

    logger.info(
        "Starting FinTrade Quant Worker | activeAgents=%d | legacyFallback=%d | derivatives=%s",
        len(active_agents),
        len(legacy_specs),
        config.derivatives_feed_mode,
    )

    publisher = RabbitMqSignalPublisher(config)
    publisher.connect()

    consumer = KafkaConsumer(
        config.kafka_topic_candles,
        bootstrap_servers=config.kafka_brokers,
        group_id=config.kafka_group_id,
        auto_offset_reset="latest",
        enable_auto_commit=True,
        value_deserializer=lambda v: json.loads(v.decode("utf-8")),
    )

    running = True

    def _handle_shutdown(_signum, _frame):
        nonlocal running
        logger.info("Shutdown signal received, closing worker cleanly...")
        running = False
        stop_event.set()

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
            # 1. Refresh universes on UTC day rollover
            today_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d")
            if today_utc != last_universe_date:
                last_universe_date = today_utc
                logger.info("New UTC day [%s] detected -> refreshing universes & agents...", today_utc)
                watched_symbols, watched_intervals = _sync_agents_and_warmup(force_full_refresh=True)
                last_agent_poll_mono = time.monotonic()

            # 2. Periodic / event-driven hot-reload of active BotAgents
            now_mono = time.monotonic()
            if reload_event.is_set() or (now_mono - last_agent_poll_mono >= config.agent_sync_interval_sec):
                reload_event.clear()
                watched_symbols, watched_intervals = _sync_agents_and_warmup(force_full_refresh=False)
                last_agent_poll_mono = now_mono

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

                    open_time = int(candle["openTime"])
                    close_time = int(candle["closeTime"])

                    # A. Dynamic DB-backed BotAgents (sandboxed, zero BQSim dependency)
                    for spec in active_agents:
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
                            dcache = derivatives_cache if agent_needs_derivatives(config.derivatives_feed_mode, spec) else None
                            _execute_live_agent_trigger(
                                trigger=trigger,
                                spec=spec,
                                universe_symbols=univ_syms,
                                buffer=buffer,
                                publisher=publisher,
                                derivatives_cache=dcache,
                            )

                    # B. Optional legacy static fallback strategies
                    if combo_engine is not None:
                        for lspec in legacy_specs:
                            if lspec.interval != interval or lspec.strategy_code in agents_by_code:
                                continue
                            univ_syms = universe_cache.get(lspec.universe, [])
                            trigger = barrier.record_arrival(
                                strategy_code=lspec.strategy_code,
                                interval=interval,
                                open_time=open_time,
                                close_time=close_time,
                                symbol=symbol,
                                expected_symbols=set(univ_syms),
                                timeout_sec=lspec.barrier_timeout_sec or config.barrier_timeout_sec,
                            )
                            if trigger is not None:
                                dcache = derivatives_cache if should_sync_derivatives(config.derivatives_feed_mode, lspec) else None
                                _execute_legacy_trigger(
                                    trigger=trigger,
                                    spec=lspec,
                                    universe_symbols=univ_syms,
                                    buffer=buffer,
                                    combo_engine=combo_engine,
                                    publisher=publisher,
                                    derivatives_cache=dcache,
                                )

            # 3. Collect timed-out barriers
            for timed_out_trigger in barrier.collect_timed_out():
                agent_spec = agents_by_code.get(timed_out_trigger.strategy_code)
                if agent_spec is not None:
                    univ_syms = universe_cache.get(agent_spec.universe, [])
                    dcache = derivatives_cache if agent_needs_derivatives(config.derivatives_feed_mode, agent_spec) else None
                    _execute_live_agent_trigger(
                        trigger=timed_out_trigger,
                        spec=agent_spec,
                        universe_symbols=univ_syms,
                        buffer=buffer,
                        publisher=publisher,
                        derivatives_cache=dcache,
                    )
                    continue

                if combo_engine is not None:
                    lspec = legacy_by_code.get(timed_out_trigger.strategy_code)
                    if lspec is not None:
                        univ_syms = universe_cache.get(lspec.universe, [])
                        dcache = derivatives_cache if should_sync_derivatives(config.derivatives_feed_mode, lspec) else None
                        _execute_legacy_trigger(
                            trigger=timed_out_trigger,
                            spec=lspec,
                            universe_symbols=univ_syms,
                            buffer=buffer,
                            combo_engine=combo_engine,
                            publisher=publisher,
                            derivatives_cache=dcache,
                        )
    finally:
        stop_event.set()
        derivatives_cache.close()
        consumer.close()
        publisher.close()
        logger.info("Quant worker stopped cleanly.")


if __name__ == "__main__":
    try:
        run()
    except KeyboardInterrupt:
        sys.exit(0)
