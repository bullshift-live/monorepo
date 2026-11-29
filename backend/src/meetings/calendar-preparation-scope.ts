import { Prisma } from "@prisma/client";

export type CalendarBriefingScope = {
  people: string[];
  telegram: string[];
};

export function sameCalendarScope(stored: unknown, scope: CalendarBriefingScope | null) {
  if (!scope) return stored === null;
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return false;
  const previous = stored as Partial<CalendarBriefingScope>;
  return sameList(previous.people, scope.people) && sameList(previous.telegram, scope.telegram);
}

function sameList(previous: unknown, current: string[]) {
  return Array.isArray(previous) && previous.length === current.length && current.every((id,i) => id === previous[i]);
}

export async function invalidateCalendarBriefing(tx: Prisma.TransactionClient, meetingId: string) {
  await tx.meetingBriefing.deleteMany({ where: { meetingId, calendarScope: { not: Prisma.DbNull } } });
}

export async function invalidateCalendarPeople(tx: Prisma.TransactionClient, userId: string, personIds: string[]) {
  if (!personIds.length) return;
  await tx.$executeRaw`
    DELETE FROM meeting_briefings b USING meetings m
    WHERE b.meeting_id = m.id AND m.user_id = ${userId}::uuid
      AND (b.calendar_scope->'people') ?| ${personIds}::text[]
  `;
}

export async function invalidateParticipantBriefings(tx: Prisma.TransactionClient, userId: string, personId: string) {
  await tx.$executeRaw`
    DELETE FROM meeting_briefings b USING meetings m
    WHERE m.id = b.meeting_id AND m.user_id = ${userId}::uuid AND m.status = 'draft'
      AND (m.person_id = ${personId}::uuid OR EXISTS (
        SELECT 1 FROM meeting_participants mp WHERE mp.meeting_id = m.id AND mp.person_id = ${personId}::uuid
      ))
      AND (b.calendar_scope IS NULL OR (b.calendar_scope->'people') ? ${personId.toLowerCase()})
  `;
}
