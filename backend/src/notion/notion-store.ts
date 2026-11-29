import { Injectable } from "@nestjs/common";
import { createHash } from "node:crypto";
import { DatabaseService, type SqlExecutor } from "../database/database.service";
import { chunkMaterial } from "../meetings/material-chunks";

export type Job = { user_id: string; workspace_id: string; credentials: string; lease: string };
export function pageKey(workspace: string, id: string) {
  return `notion:${workspace}:${id}`;
}

export async function invalidateBriefs(tx: SqlExecutor, user: string, key?: string) {
  const params = [user, key ?? null];
  await tx.query(
    `DELETE FROM meeting_briefings WHERE meeting_id IN (
    SELECT s.meeting_id FROM meeting_knowledge_sources s JOIN knowledge_items k ON k.id=s.item_id
    JOIN knowledge_items doc ON (k.id=doc.id OR k.source_id=doc.id)
    WHERE doc.user_id=$1::uuid AND doc.origin_key LIKE 'notion:%' AND ($2::text IS NULL OR doc.origin_key=$2))`,
    params,
  );
}
export async function removeDocuments(tx: SqlExecutor, user: string, key?: string) {
  await invalidateBriefs(tx, user, key);
  const params = [user, key ?? null];
  await tx.query(
    "DELETE FROM knowledge_items WHERE user_id=$1::uuid AND origin_key LIKE 'notion:%' AND ($2::text IS NULL OR origin_key=$2)",
    params,
  );
}

@Injectable()
export class NotionStore {
  constructor(private readonly db: DatabaseService) {}

  async claim() {
    return (
      await this.db
        .query<Job>(`UPDATE notion_connections SET lease=gen_random_uuid(), due=now()+interval '2 minutes',status='syncing'
      WHERE user_id=(SELECT user_id FROM notion_connections WHERE due<=now() ORDER BY due LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING user_id, workspace_id, credentials, lease`)
    ).rows[0];
  }

  async guarded(job: Job, fn: (tx: SqlExecutor) => Promise<void>) {
    await this.db.transaction(async (tx) => {
      const lock = await tx.query(
        "SELECT user_id FROM notion_connections WHERE user_id=$1::uuid AND lease=$2::uuid FOR UPDATE",
        [job.user_id, job.lease],
      );
      if (!lock.rowCount) throw new Error("Notion synchronization superseded");
      await fn(tx);
    });
  }

  async save(job: Job, page: { id: string; title: string; edited: string }, text: string | null) {
    const key = pageKey(job.workspace_id, page.id);
    const digest = createHash("sha256")
      .update(page.title)
      .update("\0")
      .update(text ?? "")
      .digest("hex");
    const chunks = chunkMaterial(text ?? "", 20_000_000);
    await this.guarded(job, async (tx) => {
      const [item] = (
        await tx.query<{ id: string }>(
          `INSERT INTO knowledge_items(user_id,kind,title,origin_key,content_digest,notion_edited_at,status)
        VALUES ($1::uuid,'document',$2,$3,$4,$5::timestamptz,$6) ON CONFLICT (user_id,origin_key) DO UPDATE
        SET title=excluded.title,status=excluded.status,content_digest=excluded.content_digest,notion_edited_at=excluded.notion_edited_at
        RETURNING id`,
          [job.user_id, page.title, key, digest, page.edited, text === null ? "failed" : "ready"],
        )
      ).rows;
      await tx.query("DELETE FROM knowledge_passages WHERE item_id=$1::uuid", [item.id]);
      await tx.query(
        `INSERT INTO knowledge_passages(item_id,ordinal,text,location)
        SELECT $1::uuid,ordinal,content,'chars '||(start_offset+1)||'–'||end_offset FROM jsonb_to_recordset($2::jsonb)
        AS p(ordinal int,content text,start_offset int,end_offset int)`,
        [
          item.id,
          JSON.stringify(
            chunks.map((c) => ({
              ordinal: c.ordinal,
              content: c.content,
              start_offset: c.startOffset,
              end_offset: c.endOffset,
            })),
          ),
        ],
      );
      await tx.query(
        `DELETE FROM meeting_briefings WHERE meeting_id IN (SELECT s.meeting_id FROM meeting_knowledge_sources s
        JOIN knowledge_items k ON k.id=s.item_id WHERE k.id=$1::uuid OR k.source_id=$1::uuid)`,
        [item.id],
      );
    });
  }
}
