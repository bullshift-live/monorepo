-- A single admission clock is shared by all backend replicas and both Telegram APIs.
CREATE TABLE telegram_api_clock (
  singleton boolean PRIMARY KEY CHECK (singleton),
  next_at timestamptz NOT NULL
);
INSERT INTO telegram_api_clock VALUES (true, 'epoch');

CREATE FUNCTION take_telegram_api_slot() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  deadline timestamptz;
BEGIN
  SELECT next_at INTO STRICT deadline FROM telegram_api_clock WHERE singleton FOR UPDATE;
  IF deadline > clock_timestamp() THEN
    PERFORM pg_sleep(greatest(0, extract(epoch FROM deadline - clock_timestamp())));
  END IF;
  UPDATE telegram_api_clock SET next_at = clock_timestamp() + interval '50 milliseconds' WHERE singleton;
END;
$$;
