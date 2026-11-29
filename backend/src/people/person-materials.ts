import { BadRequestException, NotFoundException } from "@nestjs/common";
import { uuidField } from "../common/validation";
import type { DatabaseService } from "../database/database.service";

type Material = {
  id: string; kind: string; title: string; filename: string | null;
  meeting_id: string | null; meeting_title: string | null;
};

function pageNumber(value: unknown, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new BadRequestException("Invalid materials page");
  return number;
}

export async function readPersonMaterials(db: DatabaseService, userId: string, id: string, offset?: string, limit?: string) {
  const personId = uuidField(id, "person_id");
  const skip = pageNumber(offset, 0, 0, 2147483647);
  const take = pageNumber(limit, 25, 1, 100);
  const person = await db.person.findFirst({ where: { userId, id: personId }, select: { id: true } });
  if (!person) throw new NotFoundException("Person not found");

  const rows = await db.$queryRaw<Material[]>`
    WITH roster AS (
      SELECT m.id, m.title FROM meetings m WHERE m.user_id=${userId}::uuid AND (
        m.person_id=${personId}::uuid OR EXISTS (
          SELECT 1 FROM meeting_participants mp WHERE mp.meeting_id=m.id AND mp.person_id=${personId}::uuid))
    ), entries AS (
      SELECT id, source_id FROM knowledge_items
      WHERE user_id=${userId}::uuid AND person_id=${personId}::uuid AND kind IN ('rule','decision')
    ), library_ids AS (
      SELECT id FROM entries
      UNION SELECT source_id FROM entries WHERE source_id IS NOT NULL
      UNION SELECT s.item_id FROM roster r JOIN meeting_knowledge_sources s ON s.meeting_id=r.id
        JOIN knowledge_items k ON k.id=s.item_id AND k.user_id=s.user_id
        WHERE s.user_id=${userId}::uuid AND k.kind IN ('document','gbrain')
    ), materials AS (
      SELECT f.id, f.type AS kind, f.title, f.filename, r.id AS meeting_id, r.title AS meeting_title, f.created_at
      FROM roster r JOIN meeting_materials f ON f.meeting_id=r.id
      WHERE f.origin_key IS NULL OR f.origin_key NOT LIKE 'telegram:%' OR EXISTS (
        SELECT 1 FROM telegram_portrait_grants g WHERE g.grant_id=f.telegram_grant_id AND g.user_id=${userId}::uuid
          AND g.person_id=${personId}::uuid AND f.origin_key='telegram:'||g.person_id::text||':'||g.chat_id)
      UNION ALL SELECT k.id, k.kind, k.title, NULL, NULL, NULL, k.created_at FROM library_ids l
        JOIN knowledge_items k ON k.id=l.id AND k.user_id=${userId}::uuid
    )
    SELECT id, kind, title, filename, meeting_id, meeting_title FROM materials
    ORDER BY created_at DESC, id, kind LIMIT ${take + 1} OFFSET ${skip}`;
  return { offset: skip, items: rows.slice(0, take), next_offset: rows.length > take ? skip + take : null };
}
