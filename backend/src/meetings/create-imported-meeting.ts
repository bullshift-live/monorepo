import { NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { Preferences } from "../auth/auth.types";
import { meetingInput } from "./meeting.validation";

export async function createImportedMeeting(tx: Prisma.TransactionClient, userId: string, originKey: string,
  title: string, participantIds: string[], scheduledAt: Date | null): Promise<string> {
  const owner = await tx.appUser.findUniqueOrThrow({ where: { id: userId }, select: { preferences: true } });
  const preferences = owner.preferences as Preferences;
  const en = preferences.language === "en";
  const data = meetingInput({ language: preferences.language, hint_frequency: preferences.hint_frequency,
    hint_types: preferences.hint_types, retain_transcript: preferences.retain_transcript,
    title: title.trim().slice(0, 200) || (en ? "Meeting" : "Встреча"),
    goals: [en ? "Agree on next steps" : "Согласовать следующие шаги"], person_ids: participantIds,
    scheduled_at: scheduledAt?.toISOString() ?? null });
  if (participantIds.length && await tx.person.count({ where: { userId, id: { in: participantIds } } }) !== participantIds.length) {
    throw new NotFoundException("Meeting participant not found");
  }
  const id = randomUUID();
  const inserted = await tx.$executeRaw`
    INSERT INTO meetings(id,user_id,origin_key,title,type,person_id,goals,scheduled_at,language,hint_frequency,hint_types,retain_transcript)
    VALUES (${id}::uuid,${userId}::uuid,${originKey},${data.title},${data.type},${participantIds[0] ?? null}::uuid,
      ${JSON.stringify(data.goals)}::jsonb,${scheduledAt},${data.language},${data.hint_frequency},${JSON.stringify(data.hint_types)}::jsonb,${data.retain_transcript})
    ON CONFLICT (user_id,origin_key) DO NOTHING`;
  if (!inserted) {
    const existing = await tx.meeting.findUniqueOrThrow({ where: { userId_originKey: { userId, originKey } }, select: { id: true } });
    return existing.id;
  }
  if (participantIds.length > 1) await tx.meetingParticipant.createMany({
    data: participantIds.slice(1).map((personId, position) => ({ meetingId: id, personId, position })),
  });
  await attachDefaultMeetingSources(tx, userId, id, preferences);
  return id;
}

export async function attachDefaultMeetingSources(tx: Prisma.TransactionClient, userId: string, meetingId: string, preferences: Preferences) {
  if (!preferences.default_meeting_source_ids?.length) return;
  await tx.$executeRaw`INSERT INTO meeting_mcp_sources (meeting_id,connection_id)
    SELECT ${meetingId}::uuid,id FROM mcp_connections WHERE user_id=${userId}::uuid
    AND status='connected' AND id=ANY(${preferences.default_meeting_source_ids}::uuid[]) FOR KEY SHARE`;
}
