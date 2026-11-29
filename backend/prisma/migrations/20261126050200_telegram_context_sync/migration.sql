ALTER TABLE telegram_sessions ADD COLUMN connection_token uuid, ADD COLUMN connection_expires_at timestamptz;
CREATE TABLE telegram_context_accounts (
  user_id uuid PRIMARY KEY, provider text NOT NULL DEFAULT 'telegram' CHECK(provider='telegram'),
  available_at timestamptz NOT NULL DEFAULT now(), lease_token uuid,
  FOREIGN KEY(user_id,provider) REFERENCES auth_identities(user_id,provider) ON DELETE CASCADE
);
CREATE INDEX telegram_context_account_due ON telegram_context_accounts(available_at,user_id);

CREATE TABLE telegram_context_cursors (
  user_id uuid NOT NULL REFERENCES telegram_context_accounts ON DELETE CASCADE,
  session_id uuid NOT NULL, chat_id text NOT NULL, provider text NOT NULL DEFAULT 'telegram' CHECK(provider='telegram'),
  grant_id uuid NOT NULL DEFAULT gen_random_uuid(), high_id integer NOT NULL DEFAULT 0, before_id integer, read_older boolean NOT NULL DEFAULT false,
  checked boolean NOT NULL DEFAULT false, failures integer NOT NULL DEFAULT 0,
  access_hash text, dialog_offset jsonb, next_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,session_id,chat_id),
  FOREIGN KEY(session_id,chat_id) REFERENCES telegram_selected_chats ON DELETE CASCADE,
  FOREIGN KEY(user_id,provider,chat_id) REFERENCES people_identities(user_id,provider,external_id) ON DELETE CASCADE
);
CREATE INDEX telegram_context_chat_due ON telegram_context_cursors(user_id,next_at);
CREATE TABLE telegram_context_messages (
  user_id uuid NOT NULL, session_id uuid NOT NULL, chat_id text NOT NULL,
  message_id integer NOT NULL, sent_at timestamptz NOT NULL, outgoing boolean NOT NULL, body text NOT NULL,
  PRIMARY KEY(user_id,session_id,chat_id,message_id),
  FOREIGN KEY(user_id,session_id,chat_id) REFERENCES telegram_context_cursors ON DELETE CASCADE
);
CREATE INDEX telegram_context_text ON telegram_context_messages USING gin (to_tsvector('simple',body));

-- Grants and person links can arrive in either order, including after profile login.
CREATE FUNCTION register_telegram_context(owner_id uuid, selected_session uuid, selected_chat text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO telegram_context_accounts(user_id)
    SELECT user_id FROM auth_identities WHERE provider='telegram' AND (owner_id IS NULL OR user_id=owner_id)
    AND (selected_session IS NULL OR subject=(SELECT telegram_user->>'id' FROM telegram_sessions WHERE id=selected_session))
    ON CONFLICT DO NOTHING;
  INSERT INTO telegram_context_cursors(user_id,session_id,chat_id)
    SELECT a.user_id,s.id,g.chat_id FROM telegram_selected_chats g JOIN telegram_sessions s ON s.id=g.session_id
    JOIN auth_identities a ON a.provider='telegram' AND a.subject=s.telegram_user->>'id'
    JOIN people_identities p ON p.user_id=a.user_id AND p.provider='telegram' AND p.external_id=g.chat_id
    WHERE s.revoked_at IS NULL AND s.expires_at>now() AND g.chat_id ~ '^[1-9][0-9]*$'
      AND (owner_id IS NULL OR a.user_id=owner_id) AND (selected_session IS NULL OR s.id=selected_session)
      AND (selected_chat IS NULL OR g.chat_id=selected_chat)
    ON CONFLICT DO NOTHING;
END $$;
CREATE FUNCTION on_telegram_context_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='telegram_selected_chats' THEN
    PERFORM register_telegram_context(NULL,NEW.session_id,NEW.chat_id);
  ELSIF NEW.provider='telegram' THEN
    IF TG_TABLE_NAME='people_identities' THEN
      PERFORM register_telegram_context(NEW.user_id,NULL,NEW.external_id);
    ELSE
      PERFORM register_telegram_context(NEW.user_id,NULL,NULL);
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER telegram_context_selected AFTER INSERT ON telegram_selected_chats FOR EACH ROW EXECUTE FUNCTION on_telegram_context_grant();
CREATE TRIGGER telegram_context_linked AFTER INSERT ON people_identities FOR EACH ROW EXECUTE FUNCTION on_telegram_context_grant();
CREATE TRIGGER telegram_context_authorized AFTER INSERT OR UPDATE OF subject ON auth_identities FOR EACH ROW EXECUTE FUNCTION on_telegram_context_grant();
SELECT register_telegram_context(NULL,NULL,NULL);
