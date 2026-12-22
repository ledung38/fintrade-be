import json
import logging
from typing import Optional

import pika

from config import WorkerConfig

logger = logging.getLogger(__name__)


class RabbitMqSignalPublisher:
    """
    Publisher đẩy Target Portfolio Rebalance vào queue `trading.rebalance` (durable + DLQ + persistent).
    Khai báo topology khớp 1:1 với OrderRabbitmqService của NestJS.
    """

    def __init__(self, config: WorkerConfig) -> None:
        self.config = config
        self._connection: Optional[pika.BlockingConnection] = None
        self._channel: Optional[pika.adapters.blocking_connection.BlockingChannel] = None

    def connect(self) -> None:
        params = pika.URLParameters(self.config.rabbitmq_uri)
        params.heartbeat = 30
        self._connection = pika.BlockingConnection(params)
        self._channel = self._connection.channel()

        # Portfolio Rebalance Topology (khớp 100% với NestJS OrderRabbitmqService)
        self._channel.exchange_declare(
            exchange=self.config.rabbitmq_rebalance_dlx,
            exchange_type="direct",
            durable=True,
        )
        self._channel.queue_declare(
            queue=self.config.rabbitmq_rebalance_dlq,
            durable=True,
        )
        self._channel.queue_bind(
            queue=self.config.rabbitmq_rebalance_dlq,
            exchange=self.config.rabbitmq_rebalance_dlx,
            routing_key=self.config.rabbitmq_rebalance_dlq,
        )
        self._channel.queue_declare(
            queue=self.config.rabbitmq_rebalance_queue,
            durable=True,
            arguments={
                "x-dead-letter-exchange": self.config.rabbitmq_rebalance_dlx,
                "x-dead-letter-routing-key": self.config.rabbitmq_rebalance_dlq,
            },
        )

        # Simulation Result Queue Topology (khớp 1:1 với NestJS OrderRabbitmqService)
        self._channel.exchange_declare(
            exchange=self.config.rabbitmq_simulation_result_dlx,
            exchange_type="direct",
            durable=True,
        )
        self._channel.queue_declare(
            queue=self.config.rabbitmq_simulation_result_dlq,
            durable=True,
        )
        self._channel.queue_bind(
            queue=self.config.rabbitmq_simulation_result_dlq,
            exchange=self.config.rabbitmq_simulation_result_dlx,
            routing_key=self.config.rabbitmq_simulation_result_dlq,
        )
        self._channel.queue_declare(
            queue=self.config.rabbitmq_simulation_result_queue,
            durable=True,
            arguments={
                "x-dead-letter-exchange": self.config.rabbitmq_simulation_result_dlx,
                "x-dead-letter-routing-key": self.config.rabbitmq_simulation_result_dlq,
            },
        )

        self._channel.confirm_delivery()
        logger.info(
            "RabbitMQ publisher ready on queues=[%s, %s]",
            self.config.rabbitmq_rebalance_queue,
            self.config.rabbitmq_simulation_result_queue,
        )

    def _publish_to_queue(self, queue_name: str, payload: dict, message_id: str) -> None:
        if self._channel is None or self._channel.is_closed:
            self.connect()

        body = json.dumps(payload).encode("utf-8")
        props = pika.BasicProperties(
            delivery_mode=2,  # persistent
            content_type="application/json",
            message_id=message_id,
        )
        try:
            self._channel.basic_publish(
                exchange="",
                routing_key=queue_name,
                body=body,
                properties=props,
                mandatory=True,
            )
        except (pika.exceptions.AMQPError, OSError):
            logger.warning(
                "RabbitMQ publish failed on [%s], reconnecting and retrying once...",
                queue_name,
            )
            self.connect()
            self._channel.basic_publish(
                exchange="",
                routing_key=queue_name,
                body=body,
                properties=props,
                mandatory=True,
            )

    def publish_rebalance(self, rebalance_payload: dict) -> None:
        self._publish_to_queue(
            self.config.rabbitmq_rebalance_queue,
            rebalance_payload,
            rebalance_payload["rebalanceId"],
        )

    def publish_simulation_result(self, result_payload: dict) -> None:
        msg_id = f"simres-{result_payload.get('botAgentId', 0)}-{result_payload.get('version', 1)}"
        self._publish_to_queue(
            self.config.rabbitmq_simulation_result_queue,
            result_payload,
            msg_id,
        )

    def close(self) -> None:
        if self._connection and not self._connection.is_closed:
            self._connection.close()
