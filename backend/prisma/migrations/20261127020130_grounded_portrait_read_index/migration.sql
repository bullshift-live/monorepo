-- During the backfill a busy or read-only contact may have thousands of old
-- observations and zero publishable ones. Keep the profile and Live lookups
-- proportional to the refreshed subset.
CREATE INDEX CONCURRENTLY telegram_portrait_recent_v2
  ON telegram_context_messages(user_id,portrait_person_id,sent_at DESC,message_id DESC)
  WHERE portrait_source_verified AND invitation_eligible AND NOT outgoing
    AND portrait_version=2 AND portrait_facts <> '[]'::jsonb;
