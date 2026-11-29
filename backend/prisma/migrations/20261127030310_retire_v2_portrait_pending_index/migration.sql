-- Otherwise the old version's "pending" predicate would accumulate all new nonempty results.
DROP INDEX CONCURRENTLY telegram_portrait_pending_v2;
