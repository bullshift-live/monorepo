-- Refresh membership under the updated compatibility predicate. The retired
-- binary can continue to use its indexed queue throughout a rolling release.
REINDEX INDEX CONCURRENTLY telegram_portrait_unscoped_priority;
