import { Prisma } from "@prisma/client";

// Queries using this predicate alias the invitation as s. Mutations lock the authority rows until commit.
export function suggestionAccess(lock = false, sessionId?: string | null) {
  const share = lock ? Prisma.sql`FOR SHARE` : Prisma.empty;
  return Prisma.sql`(
    EXISTS (SELECT 1 FROM telegram_business_connections b
      JOIN auth_identities a ON a.provider='telegram' AND a.subject=b.telegram_subject
      JOIN app_users u ON u.id=a.user_id
      WHERE b.id=s.connection_id AND b.enabled AND a.user_id=s.user_id AND (
        (u.personal_telegram_enabled IS NULL AND b.id NOT LIKE 'personal:%') OR
        (u.personal_telegram_enabled AND EXISTS (SELECT 1 FROM telegram_sessions ts
          JOIN telegram_selected_chats selected ON selected.session_id=ts.id
          WHERE ts.app_owner_id=u.id AND ts.revoked_at IS NULL AND ts.expires_at>clock_timestamp()
            AND selected.chat_id=s.chat_id AND (b.id NOT LIKE 'personal:%' OR EXISTS (
              SELECT 1 FROM telegram_personal_invitation_cursors pc WHERE pc.session_id=ts.id AND pc.chat_id=s.chat_id
                AND b.id='personal:' || pc.grant_id::text
                ${sessionId ? Prisma.sql`AND ts.id=${sessionId}::uuid` : Prisma.empty} ${share})) ${share}))) ${share})
    OR EXISTS (SELECT 1 FROM telegram_context_cursors g
      JOIN telegram_sessions t ON t.id=g.session_id
      JOIN auth_identities a ON a.user_id=g.user_id AND a.provider='telegram' AND a.subject=t.telegram_user->>'id'
      JOIN app_users u ON u.id=g.user_id
      WHERE (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND t.app_owner_id=u.id))
        AND g.grant_id=s.personal_grant_id AND g.user_id=s.user_id AND g.chat_id=s.chat_id
        AND t.revoked_at IS NULL AND t.expires_at>clock_timestamp()
        ${sessionId ? Prisma.sql`AND t.id=${sessionId}::uuid` : Prisma.empty} ${share})
  )`;
}
