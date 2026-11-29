ALTER TABLE telegram_selected_enrollments
  ADD COLUMN voice_candidates jsonb NOT NULL DEFAULT '[]',
  ADD CONSTRAINT enrollment_candidate_limit CHECK
    (jsonb_typeof(voice_candidates) = 'array' AND jsonb_array_length(voice_candidates) <= 10);
