import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { DatabaseService, type SqlExecutor } from "../database/database.service";
import { GoogleDriveService } from "../google/google-drive.service";
import { record, stringField, uuidField } from "../common/validation";
import { documentPassages, KNOWLEDGE_BYTES, validateFile, type KnowledgeFile } from "./knowledge-file";
import { KnowledgeGbrainService } from "./knowledge-gbrain.service";

type Item = { id: string; kind: string; title: string; enabled: boolean; status: string; excerpt?: string };
type Snapshot = { id: string; content_digest: string | null };
type DriveGrant = { subject: string; origin: string; initial?: Snapshot };

async function checkIdentity(tx: SqlExecutor, userId: string, grant?: DriveGrant) {
  if (!grant) return;
  const identity = await tx.query("SELECT subject FROM auth_identities WHERE user_id=$1::uuid AND provider='google' AND subject=$2 FOR SHARE",
    [userId, grant.subject]);
  if (!identity.rowCount) throw new ConflictException("Linked Google account changed during import");
}

@Injectable()
export class KnowledgeImportService {
  constructor(private readonly db: DatabaseService, private readonly google: GoogleDriveService,
    private readonly gbrain: KnowledgeGbrainService) {}

  async drive(userId: string, input: unknown) {
    const { download, subject, fileId } = await this.google.prepareSelectedFile(userId, input, KNOWLEDGE_BYTES);
    const origin = `drive:${subject}:${fileId}`;
    const [initial] = (await this.db.query<Snapshot>(
      "SELECT id,content_digest FROM knowledge_items WHERE user_id=$1::uuid AND origin_key=$2", [userId, origin])).rows;
    return this.document(userId, await download(), { subject, origin, initial });
  }

  async document(userId: string, input?: KnowledgeFile, grant?: DriveGrant) {
    const file = validateFile(input);
    const hash = createHash("sha256").update(file.title).update("\0").update(file.buffer).digest("hex");
    const origin = grant?.origin ?? `upload:${hash}`;
    await this.db.transaction(async tx => {
      await checkIdentity(tx, userId, grant);
      await tx.query(`INSERT INTO knowledge_items (user_id,kind,title,origin_key,status)
        VALUES ($1::uuid,'document',$2,$3,'processing') ON CONFLICT (user_id,origin_key) DO NOTHING`, [userId,file.title,origin]);
    });
    // Holding the item lock through extraction lets simultaneous retries share the completed index.
    // A crashed attempt releases the lock, so the next upload can recover its processing row.
    const result = await this.db.transaction(async tx => {
      await checkIdentity(tx, userId, grant);
      const [stored] = (await tx.query<Item & Snapshot>(`SELECT id,kind,title,enabled,status,content_digest FROM knowledge_items
        WHERE user_id=$1::uuid AND origin_key=$2 FOR UPDATE`, [userId,origin])).rows;
      if (!stored) throw new NotFoundException("Document removed during import");
      const { content_digest, ...item } = stored;
      if (item.status === "ready" && (!grant || content_digest === hash)) {
        const [first] = (await tx.query<{excerpt:string}>("SELECT left(text,1200) AS excerpt FROM knowledge_passages WHERE item_id=$1::uuid ORDER BY ordinal LIMIT 1", [item.id])).rows;
        return { item: { ...item, ...first } };
      }
      if (grant && (grant.initial && grant.initial.id !== item.id || (grant.initial?.content_digest ?? null) !== content_digest)) {
        throw new ConflictException("Drive document changed during import. Choose the file again.");
      }
      let passages;
      try { passages = await documentPassages(file); }
      catch (error) {
        if (item.status !== "ready") await tx.query("UPDATE knowledge_items SET status='failed' WHERE id=$1::uuid", [item.id]);
        return { error };
      }
      if (item.status === "ready") {
        await tx.query("DELETE FROM knowledge_passages WHERE item_id=$1::uuid", [item.id]);
        await tx.query(`DELETE FROM meeting_briefings WHERE meeting_id IN (
          SELECT s.meeting_id FROM meeting_knowledge_sources s JOIN knowledge_items k ON k.id=s.item_id
          WHERE s.user_id=$1::uuid AND (s.item_id=$2::uuid OR k.source_id=$2::uuid))`, [userId, item.id]);
      }
      for (let offset = 0; offset < passages.length; offset += 256) {
        const batch = passages.slice(offset, offset + 256).map((passage, i) => ({ ...passage, ordinal: offset + i }));
        await tx.query(`INSERT INTO knowledge_passages (item_id,ordinal,text,location)
          SELECT $1::uuid, p.ordinal, p.text, p.location FROM jsonb_to_recordset($2::jsonb)
          AS p(ordinal int,text text,location text)`, [item.id,JSON.stringify(batch)]);
      }
      await tx.query("UPDATE knowledge_items SET title=$2,status='ready',content_digest=$3 WHERE id=$1::uuid", [item.id,file.title,hash]);
      return { item: { ...item, title: file.title, status: "ready", excerpt: passages[0].text } };
    });
    if ("error" in result) throw result.error;
    return result.item;
  }

  async importPage(userId: string, input: unknown) {
    const body = record(input);
    const connection = uuidField(body.connection_id, "connection_id");
    const id = stringField(body.page_id, "page_id", 4096);
    const { pages } = await this.gbrain.search(userId, connection, body.query);
    if (!pages.some(page => page.id === id)) throw new NotFoundException("Page is no longer available in these search results");
    const page = await this.gbrain.readPage(userId, connection, id);
    if (!page) throw new NotFoundException("GBrain page unavailable");
    const origin = `gbrain:${connection}:${createHash("sha256").update(id).digest("hex")}`;
    return this.db.transaction(async tx => {
      const allowed = await tx.query("SELECT id FROM mcp_connections WHERE user_id=$1::uuid AND id=$2::uuid AND status='connected' FOR SHARE", [userId,connection]);
      if (!allowed.rowCount) throw new NotFoundException("GBrain connection unavailable");
      const [item] = (await tx.query<Item>(`INSERT INTO knowledge_items (user_id,kind,title,origin_key,connection_id,page_ref)
        VALUES ($1::uuid,'gbrain',$2,$3,$4::uuid,$5) ON CONFLICT (user_id,origin_key) DO UPDATE SET title=excluded.title
        RETURNING id,kind,title,enabled,status,connection_id,page_ref`, [userId,page.title,origin,connection,id])).rows;
      return item;
    });
  }
}
