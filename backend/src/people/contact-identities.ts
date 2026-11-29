import { BadRequestException, ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { pruneTelegramHistory } from "../telegram/telegram-meeting-cleanup";
import { invalidateParticipantBriefings } from "../meetings/calendar-preparation-scope";

export function selectedChats(owner: string) {
  return Prisma.sql`SELECT g.session_id,g.chat_id FROM telegram_selected_chats g
    JOIN telegram_sessions s ON s.id=g.session_id
    JOIN app_users u ON u.id=s.app_owner_id
    JOIN auth_identities a ON a.user_id=u.id AND a.provider='telegram' AND a.subject=s.telegram_user->>'id'
    WHERE u.id=${owner}::uuid AND u.personal_telegram_enabled AND s.revoked_at IS NULL AND s.expires_at>now()`;
}

export async function saveIdentities(tx: Prisma.TransactionClient, owner: string, personId: string, data: Record<string, unknown>) {
  for (const provider of ["email", "telegram"] as const) {
    const raw = provider === "email" ? data.emails : data.telegram_chat_id;
    if (raw === undefined) continue;
    const values = provider === "email" ? raw : raw === null ? [] : [raw];
    if (!Array.isArray(values) || values.length > 50 || values.some(v => typeof v !== "string"))
      throw new BadRequestException("Invalid contact identities");
    const ids: string[] = [...new Set<string>(values.map(v => v.trim().toLowerCase()))];
    if (ids.some(id => provider === "email" ? id.length > 254 || !/^[^\s@<>;,]+@[^\s@<>;,]+$/.test(id) : !/^[1-9]\d*$/.test(id)))
      throw new BadRequestException("Invalid contact identity");
    const where = { userId: owner, personId, provider };
    const previous = await tx.personIdentity.findMany({where});
    if (previous.length === ids.length && previous.every(row => ids.includes(row.externalId))) continue;
    if (provider === "telegram" && ids.length) {
      const rows = await tx.$queryRaw<{chat_id:string}[]>`SELECT chat_id FROM (${selectedChats(owner)}) g WHERE chat_id=${ids[0]}`;
      if (!rows.length) throw new BadRequestException("Select an authorized direct chat");
    }
    await tx.personIdentity.deleteMany({where: {...where, externalId: {notIn: ids}}});
    for (const externalId of ids.filter(id => !previous.some(row => row.externalId === id))) {
      const result = await tx.personIdentity.createMany({data: [{...where,externalId}],skipDuplicates:true});
      if (!result.count) throw new ConflictException("This identity is linked to another contact");
    }
    if (provider === "telegram") await pruneTelegramHistory(tx,owner);
    await invalidateParticipantBriefings(tx,owner,personId);
  }
}
