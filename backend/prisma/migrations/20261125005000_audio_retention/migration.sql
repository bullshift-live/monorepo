ALTER TABLE "assistant_audio_frames"
  ADD COLUMN "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now();

UPDATE "assistant_events" AS e
SET "payload"=(e."payload"-'transcript') || '{"redacted":true}'::jsonb
FROM "assistant_sessions" s
JOIN "meetings" m ON m."id"=s."meeting_id"
JOIN "meeting_reports" r ON r."meeting_id"=m."id"
WHERE e."session_id"=s."id" AND r."status"='ready'
  AND NOT m."retain_transcript" AND e."payload" ? 'transcript';
