# Context preparation queue

PostgreSQL stores jobs in `auto_preparations`. The `next_at` field sets the time of the next attempt. A timer calls `AutomaticPreparationWorker.wake()`, and the worker claims an available row with `FOR UPDATE SKIP LOCKED`. Another replica can reclaim an expired lease.

If load testing shows a need for RabbitMQ or Kafka, a consumer can call the same `wake()` method. PostgreSQL will continue to handle job claims and retries. Periodic polling provides recovery if a signal is lost or delivered more than once. Add a separate adapter and event publishing when choosing a broker.
