BEGIN;

-- Keep old application instances writing consistently across the backfill/trigger boundary.
LOCK TABLE assistant_audio_frames IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE assistant_audio_buffers (
  session_id uuid NOT NULL REFERENCES assistant_sessions(id) ON DELETE CASCADE ON UPDATE CASCADE,
  request_id text NOT NULL,
  sample_rate integer NOT NULL,
  byte_count integer NOT NULL CHECK (byte_count >= 0),
  PRIMARY KEY (session_id, request_id, sample_rate)
);

CREATE FUNCTION assistant_frame_bytes(encoded text) RETURNS integer
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT octet_length(encoded) / 4 * 3 - CASE
    WHEN right(encoded, 2) = '==' THEN 2
    WHEN right(encoded, 1) = '=' THEN 1
    ELSE 0 END
$$;

INSERT INTO assistant_audio_buffers (session_id, request_id, sample_rate, byte_count)
SELECT session_id, request_id, sample_rate, sum(assistant_frame_bytes(audio))
FROM assistant_audio_frames GROUP BY session_id, request_id, sample_rate;

-- A commit or discard normally deletes the entire utterance in one statement.
-- Apply one delta per buffer even when that statement removes hundreds of frames.
CREATE FUNCTION account_assistant_frames() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  removed record;
  remaining integer;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    FOR removed IN SELECT session_id, request_id, sample_rate, sum(assistant_frame_bytes(audio)) AS bytes
                   FROM old_frames GROUP BY session_id, request_id, sample_rate LOOP
      UPDATE assistant_audio_buffers SET byte_count = byte_count - removed.bytes
        WHERE session_id = removed.session_id AND request_id = removed.request_id AND sample_rate = removed.sample_rate
        RETURNING byte_count INTO remaining;
      IF remaining = 0 THEN
        DELETE FROM assistant_audio_buffers WHERE session_id = removed.session_id
          AND request_id = removed.request_id AND sample_rate = removed.sample_rate;
      END IF;
    END LOOP;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO assistant_audio_buffers (session_id, request_id, sample_rate, byte_count)
      SELECT session_id, request_id, sample_rate, sum(assistant_frame_bytes(audio))
      FROM new_frames GROUP BY session_id, request_id, sample_rate
    ON CONFLICT (session_id, request_id, sample_rate) DO UPDATE
      SET byte_count = assistant_audio_buffers.byte_count + excluded.byte_count;
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER assistant_frame_insert AFTER INSERT ON assistant_audio_frames
REFERENCING NEW TABLE AS new_frames FOR EACH STATEMENT EXECUTE FUNCTION account_assistant_frames();
CREATE TRIGGER assistant_frame_delete AFTER DELETE ON assistant_audio_frames
REFERENCING OLD TABLE AS old_frames FOR EACH STATEMENT EXECUTE FUNCTION account_assistant_frames();
CREATE TRIGGER assistant_frame_update AFTER UPDATE ON assistant_audio_frames
REFERENCING OLD TABLE AS old_frames NEW TABLE AS new_frames FOR EACH STATEMENT EXECUTE FUNCTION account_assistant_frames();

COMMIT;
