-- Signals carry the owner and resource group only. PostgreSQL delivers them
-- after commit and folds identical notifications within the transaction.
CREATE FUNCTION notify_workspace_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changed record;
  owner uuid;
  parent uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN changed := OLD; ELSE changed := NEW; END IF;
  CASE TG_ARGV[1]
    WHEN 'user_id' THEN parent := changed.user_id;
    WHEN 'meeting_id' THEN parent := changed.meeting_id;
    WHEN 'person_id' THEN parent := changed.person_id;
    WHEN 'thread_id' THEN parent := changed.thread_id;
    WHEN 'session_id' THEN parent := changed.session_id;
    WHEN 'userId' THEN parent := changed."userId";
    WHEN 'app_owner_id' THEN parent := changed.app_owner_id;
    WHEN 'id' THEN parent := changed.id;
    WHEN 'grant_id' THEN parent := changed.grant_id;
  END CASE;
  CASE TG_ARGV[2]
    WHEN 'meeting' THEN SELECT user_id INTO owner FROM meetings WHERE id = parent;
    WHEN 'person' THEN SELECT user_id INTO owner FROM people WHERE id = parent;
    WHEN 'telegram' THEN SELECT app_owner_id INTO owner FROM telegram_sessions WHERE id = parent;
    WHEN 'grant' THEN SELECT user_id INTO owner FROM telegram_context_cursors WHERE grant_id = parent;
    WHEN 'action' THEN SELECT c.user_id INTO owner FROM telegram_chat_action_items i
      JOIN telegram_context_cursors c USING (grant_id) WHERE i.id = parent;
    WHEN 'thread' THEN SELECT user_id INTO owner FROM memory_threads WHERE id = parent;
    ELSE owner := parent;
  END CASE;
  IF owner IS NOT NULL THEN
    PERFORM pg_notify('workspace_events', owner::text || ':' || TG_ARGV[0]);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER workspace_meetings AFTER INSERT OR UPDATE OR DELETE ON meetings
FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('meetings', 'user_id');
CREATE TRIGGER workspace_meeting_participants AFTER INSERT OR UPDATE OR DELETE ON meeting_participants
FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('meetings', 'meeting_id', 'meeting');

DO $$
DECLARE source text;
BEGIN
  FOREACH source IN ARRAY ARRAY['meeting_briefings', 'meeting_reports', 'meeting_materials',
    'meeting_mcp_sources', 'meeting_knowledge_sources', 'meeting_telegram_chats', 'calendar_publications'] LOOP
    EXECUTE format('CREATE TRIGGER workspace_meeting_data AFTER INSERT OR UPDATE OR DELETE ON %I
      FOR EACH ROW EXECUTE FUNCTION notify_workspace_change(''meeting-data'', ''meeting_id'', ''meeting'')', source);
  END LOOP;
END;
$$;

CREATE TRIGGER workspace_people AFTER INSERT OR UPDATE OR DELETE ON people
FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('people', 'user_id');
CREATE TRIGGER workspace_people_identities AFTER INSERT OR UPDATE OR DELETE ON people_identities
FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('people', 'user_id');
CREATE TRIGGER workspace_portrait AFTER INSERT OR UPDATE OF about, status OR DELETE ON person_portrait_about
FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('people-data', 'user_id');
CREATE TRIGGER workspace_telegram_portrait AFTER UPDATE OF portrait_snapshot, portrait_snapshot_person_id ON telegram_context_cursors
FOR EACH ROW WHEN ((OLD.portrait_snapshot, OLD.portrait_snapshot_person_id)
  IS DISTINCT FROM (NEW.portrait_snapshot, NEW.portrait_snapshot_person_id))
EXECUTE FUNCTION notify_workspace_change('people-data', 'user_id');
CREATE TRIGGER workspace_telegram_actions AFTER INSERT OR UPDATE OR DELETE ON telegram_chat_action_versions
FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('people-data', 'grant_id', 'grant');
CREATE TRIGGER workspace_telegram_action_overrides AFTER INSERT OR UPDATE OR DELETE ON telegram_chat_action_overrides
FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('people-data', 'id', 'action');
CREATE TRIGGER workspace_commitments AFTER INSERT OR UPDATE OR DELETE ON commitments
FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('people-data', 'person_id', 'person');
CREATE TRIGGER workspace_knowledge AFTER INSERT OR UPDATE OR DELETE ON knowledge_items
FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('knowledge', 'user_id');
CREATE TRIGGER workspace_memory_threads AFTER INSERT OR UPDATE OF title, updated_at OR DELETE ON memory_threads
FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('memory', 'user_id');
CREATE TRIGGER workspace_memory_turns AFTER INSERT OR UPDATE OR DELETE ON memory_turns
FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('memory', 'thread_id', 'thread');

CREATE TRIGGER workspace_account AFTER UPDATE OF name, email, preferences, speaker_profiles ON app_users
FOR EACH ROW WHEN ((OLD.name, OLD.email, OLD.preferences, OLD.speaker_profiles)
  IS DISTINCT FROM (NEW.name, NEW.email, NEW.preferences, NEW.speaker_profiles))
EXECUTE FUNCTION notify_workspace_change('account', 'id');
CREATE TRIGGER workspace_identity AFTER INSERT OR UPDATE OR DELETE ON auth_identities
FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('account', 'user_id');
CREATE TRIGGER workspace_notification_preferences AFTER UPDATE OF glasses_notification_preferences ON app_users
FOR EACH ROW WHEN (OLD.glasses_notification_preferences IS DISTINCT FROM NEW.glasses_notification_preferences)
EXECUTE FUNCTION notify_workspace_change('notifications', 'id');
CREATE TRIGGER workspace_personal_telegram AFTER UPDATE OF personal_telegram_enabled ON app_users
FOR EACH ROW WHEN (OLD.personal_telegram_enabled IS DISTINCT FROM NEW.personal_telegram_enabled)
EXECUTE FUNCTION notify_workspace_change('integrations', 'id');

-- Ignore provider lease, cursor and token refresh writes that do not affect the UI.
CREATE TRIGGER workspace_calendar AFTER INSERT OR UPDATE OF email, scopes, live_enabled, live_preference_set, sync_status, last_synced_at
OR DELETE ON google_connections FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('integrations', 'user_id');
CREATE TRIGGER workspace_gmail AFTER INSERT OR UPDATE OF email, revoked, "knowledgeEnabled"
OR DELETE ON "GmailMailbox" FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('integrations', 'userId');
CREATE TRIGGER workspace_notion AFTER INSERT OR UPDATE OF workspace_name, status, synced_at
OR DELETE ON notion_connections FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('integrations', 'user_id');
CREATE TRIGGER workspace_mcp AFTER INSERT OR UPDATE OF name, server_name, status, connected_at
OR DELETE ON mcp_connections FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('integrations', 'user_id');
CREATE TRIGGER workspace_telegram_connection AFTER INSERT OR UPDATE OF app_owner_id, revoked_at, telegram_user
OR DELETE ON telegram_sessions FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('integrations', 'app_owner_id');
CREATE TRIGGER workspace_telegram_chats AFTER INSERT OR DELETE ON telegram_selected_chats
FOR EACH ROW EXECUTE FUNCTION notify_workspace_change('integrations', 'session_id', 'telegram');
