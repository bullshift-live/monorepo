import { Prisma } from "@prisma/client";

export async function pruneTelegramHistory(tx: Prisma.TransactionClient, userId: string, meetingId?: string): Promise<void> {
  await tx.$executeRaw`
    WITH removed AS (
      DELETE FROM meeting_materials material USING meetings meeting
      WHERE material.meeting_id = meeting.id AND meeting.user_id = ${userId}::uuid
        ${meetingId ? Prisma.sql`AND meeting.id = ${meetingId}::uuid` : Prisma.empty}
        AND material.origin_key LIKE 'telegram:%'
        AND NOT EXISTS (
          SELECT 1 FROM people_identities identity WHERE identity.user_id = meeting.user_id
            AND identity.provider = 'telegram'
            AND material.origin_key = 'telegram:' || identity.person_id::text || ':' || identity.external_id
            AND (identity.person_id = meeting.person_id OR EXISTS (
              SELECT 1 FROM meeting_participants p
              WHERE p.meeting_id = meeting.id AND p.person_id = identity.person_id
            ))
        )
      RETURNING material.meeting_id
    )
    DELETE FROM meeting_briefings WHERE meeting_id IN (SELECT meeting_id FROM removed)
  `;
}
